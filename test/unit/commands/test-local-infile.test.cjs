'use strict';

const { EventEmitter } = require('node:events');
const { PassThrough, Readable } = require('node:stream');
const process = require('node:process');
const { assert } = require('poku');

const Query = require('../../../lib/commands/query.js');
const Execute = require('../../../lib/commands/execute.js');
const ClientConstants = require('../../../lib/constants/client.js');
const Packets = require('../../../lib/packets/index.js');
const ServerStatus = require('../../../lib/constants/server_status.js');

class FakeConnection extends EventEmitter {
  constructor(config) {
    super();
    this.packets = [];
    this.stream = new EventEmitter();
    this.clientEncoding = 'utf8';
    this.serverEncoding = 'utf8';
    // Needed to parse the server's OK packet in infileOk().
    this._handshakePacket = { capabilityFlags: ClientConstants.PROTOCOL_41 };
    this.config = {
      clientFlags: ClientConstants.LOCAL_FILES,
      ...config,
    };
  }

  writePacket(packet) {
    this.packets.push(packet);
  }
}

function payload(packet) {
  return packet.buffer.slice(packet.start + 4, packet.end).toString();
}

function isEof(packet) {
  return packet.length() === 4;
}

function load(options, connection = new FakeConnection(), path = 'x.csv') {
  const query = new Query(
    { sql: "LOAD DATA LOCAL INFILE 'x.csv' INTO TABLE t", ...options },
    () => {}
  );
  const next = query._streamLocalInfile(connection, path);
  assert.equal(next, query.infileOk);
  return { query, connection };
}

// Buffer chunks from a factory stream are forwarded as-is.
{
  const stream = new PassThrough();
  const { connection } = load({ infileStreamFactory: () => stream });
  stream.write('1,2,3\n');
  stream.write('4,5');
  stream.end(',6\n');
  assert.equal(payload(connection.packets[0]), '1,2,3\n');
  assert.equal(payload(connection.packets[1]), '4,5');
  assert.equal(payload(connection.packets[2]), ',6\n');
  process.nextTick(() => {
    assert.equal(connection.packets.length, 4);
    assert.ok(isEof(connection.packets[3]));
  });
}

// Readable.from() emits string chunks; these used to crash with
// "data.copy is not a function". Multi-byte characters must be sent as bytes.
{
  const { connection } = load({
    infileStreamFactory: () => Readable.from(['31,From Memory\n', '32,Café\n']),
  });
  setImmediate(() => {
    assert.equal(payload(connection.packets[0]), '31,From Memory\n');
    assert.equal(payload(connection.packets[1]), '32,Café\n');
    assert.equal(
      connection.packets[1].length() - 4,
      Buffer.byteLength('32,Café\n')
    );
    assert.ok(isEof(connection.packets[2]));
    assert.equal(connection.packets.length, 3);
  });
}

// Empty chunks are skipped instead of being sent as a premature EOF packet.
{
  const stream = new PassThrough({ objectMode: true });
  const { connection } = load({ infileStreamFactory: () => stream });
  stream.write('');
  stream.write('after-empty\n');
  stream.end();
  assert.equal(connection.packets.length, 1);
  assert.equal(payload(connection.packets[0]), 'after-empty\n');
  process.nextTick(() => {
    assert.equal(connection.packets.length, 2);
    assert.ok(isEof(connection.packets[1]));
  });
}

// Uint8Array chunks (not Buffers) are accepted, including views with an offset.
{
  const stream = new PassThrough({ objectMode: true });
  const { connection } = load({ infileStreamFactory: () => stream });
  stream.write(new TextEncoder().encode('41,Uint8\n'));
  const backing = new TextEncoder().encode('xx42,Offset\nyy');
  stream.write(new Uint8Array(backing.buffer, 2, backing.length - 4));
  stream.end();
  assert.equal(payload(connection.packets[0]), '41,Uint8\n');
  assert.equal(payload(connection.packets[1]), '42,Offset\n');
  process.nextTick(() => {
    assert.equal(connection.packets.length, 3);
    assert.ok(isEof(connection.packets[2]));
  });
}

// Other chunk types fail the load with one EOF and destroy the stream.
{
  const stream = new PassThrough({ objectMode: true });
  const { query, connection } = load({ infileStreamFactory: () => stream });
  stream.write(42);
  assert.equal(
    query._localStreamError.message,
    'LOCAL INFILE stream must emit Buffer, Uint8Array, ArrayBuffer or string chunks'
  );
  assert.equal(connection.packets.length, 1);
  assert.ok(isEof(connection.packets[0]));
  assert.equal(stream.destroyed, true);
  assert.equal(stream.listenerCount('data'), 0);
}

// An error after end is ignored: EOF was sent, so the server commits the rows
// and reporting a failure could make callers retry and insert duplicates.
{
  const stream = new PassThrough();
  const { query, connection } = load({ infileStreamFactory: () => stream });
  stream.emit('end');
  stream.emit('error', new Error('late failure'));
  assert.equal(connection.packets.length, 1);
  assert.equal(query._localStreamError, undefined);
}

// Only the first stream error is reported, with one EOF.
{
  const stream = new PassThrough();
  const { query, connection } = load({ infileStreamFactory: () => stream });
  stream.emit('error', new Error('first'));
  stream.emit('error', new Error('second'));
  assert.equal(connection.packets.length, 1);
  assert.equal(query._localStreamError.message, 'first');
}

// _unpipeStream also removes the connection error listener.
{
  const stream = new PassThrough();
  const { query, connection } = load({ infileStreamFactory: () => stream });
  assert.equal(connection.listenerCount('error'), 1);
  query._unpipeStream();
  assert.equal(connection.listenerCount('error'), 0);
  assert.equal(stream.listenerCount('data'), 0);
}

// Falls back to the connection-level factory and passes the requested path.
{
  let seenPath;
  let stream;
  const connection = new FakeConnection({
    infileStreamFactory(path) {
      seenPath = path;
      stream = new PassThrough();
      return stream;
    },
  });
  load({}, connection, 'requested.csv');
  stream.end('7,fallback\n');
  assert.equal(seenPath, 'requested.csv');
  assert.equal(payload(connection.packets[0]), '7,fallback\n');
}

// An explicit null per-query factory opts out of the connection factory.
{
  let called = false;
  const connection = new FakeConnection({
    infileStreamFactory() {
      called = true;
      return new PassThrough();
    },
  });
  const { query } = load({ infileStreamFactory: null }, connection);
  assert.equal(called, false);
  assert.equal(
    query._localStreamError.message,
    'Server requested local file x.csv for LOAD DATA LOCAL INFILE, but no infileStreamFactory option was provided.'
  );
  assert.equal(connection.packets.length, 1);
}

// With LOCAL_FILES cleared (flags: '-LOCAL_FILES') the client refuses the
// upload even if the server asks, and never calls the factory.
{
  const connection = new FakeConnection({ clientFlags: 0 });
  const { query } = load(
    {
      infileStreamFactory() {
        throw new Error('factory must not run when LOCAL_FILES is off');
      },
    },
    connection,
    '/etc/passwd'
  );
  assert.equal(query._localStreamError.code, 'ER_CLIENT_LOCAL_FILES_DISABLED');
  assert.equal(query._localStreamError.errno, undefined);
  assert.equal(connection.packets.length, 1);
  assert.ok(isEof(connection.packets[0]));
}

// Execute waits for the server OK after the upload (infileOk), like Query.
{
  const stream = new PassThrough();
  const execute = new Execute(
    {
      statement: { id: 1 },
      sql: "LOAD DATA LOCAL INFILE 'a.csv' INTO TABLE t",
      values: [],
      infileStreamFactory: () => stream,
    },
    () => {}
  );
  const next = execute._streamLocalInfile(new FakeConnection(), 'a.csv');
  assert.equal(typeof next, 'function');
  assert.equal(next, Query.prototype.infileOk);
  execute._unpipeStream();
}

// With a query timeout, a failed upload must call the callback exactly once:
// the timer is cleared when the stream error is reported, and if the timer
// already fired, the later server OK does not complete the query again.
function okPacket() {
  const packet = Packets.OK.toPacket({ affectedRows: 0 }, 'utf8');
  packet.offset = packet.start + 4;
  return packet;
}

function loadWithTimeout(options, connection, timeout) {
  const calls = [];
  const query = new Query(
    { sql: "LOAD DATA LOCAL INFILE 'x.csv' INTO TABLE t", timeout, ...options },
    (err) => calls.push(err)
  );
  query._setTimeout(); // what start() does
  query._streamLocalInfile(connection, 'x.csv');
  return { query, calls };
}

// LOCAL_FILES refusal, then server OK: one callback, no timeout afterwards.
{
  const connection = new FakeConnection({ clientFlags: 0 });
  const { query, calls } = loadWithTimeout({}, connection, 20);
  query.infileOk(okPacket(), connection);
  assert.equal(query.queryTimeout, null);
  setTimeout(() => {
    assert.equal(calls.length, 1, 'callback must run once');
    assert.equal(calls[0].code, 'ER_CLIENT_LOCAL_FILES_DISABLED');
  }, 60);
}

// Invalid chunk, then server OK: one callback, no timeout afterwards.
{
  const stream = new PassThrough({ objectMode: true });
  const connection = new FakeConnection();
  const { query, calls } = loadWithTimeout(
    { infileStreamFactory: () => stream },
    connection,
    20
  );
  stream.write(42);
  query.infileOk(okPacket(), connection);
  setTimeout(() => {
    assert.equal(calls.length, 1, 'callback must run once');
    assert.equal(
      calls[0].message,
      'LOCAL INFILE stream must emit Buffer, Uint8Array, ArrayBuffer or string chunks'
    );
  }, 60);
}

// Timeout fires before the server OK: the late OK must not call back again.
{
  const connection = new FakeConnection({ clientFlags: 0 });
  const { query, calls } = loadWithTimeout({}, connection, 10);
  setTimeout(() => {
    assert.equal(calls.length, 1);
    assert.equal(calls[0].code, 'PROTOCOL_SEQUENCE_TIMEOUT');
    query.infileOk(okPacket(), connection);
    assert.equal(calls.length, 1, 'late server OK must not call back again');
  }, 40);
}

// A throwing factory fails only this load (one EOF), not the connection.
{
  const { query, connection } = load({
    infileStreamFactory(path) {
      throw new Error(`unexpected path ${path}`);
    },
  });
  assert.equal(query._localStreamError.message, 'unexpected path x.csv');
  assert.equal(connection.packets.length, 1);
  assert.ok(isEof(connection.packets[0]));
}

// An async factory (returns a Promise) fails the load with a clear message.
{
  const { query, connection } = load({
    infileStreamFactory: async () => new PassThrough(),
  });
  assert.equal(
    query._localStreamError.message,
    'infileStreamFactory must return a Readable stream synchronously, not a Promise'
  );
  assert.equal(connection.packets.length, 1);
  assert.ok(isEof(connection.packets[0]));
}

// Other non-stream return values fail the load too.
{
  const { query, connection } = load({ infileStreamFactory: () => 'a,b\n' });
  assert.equal(
    query._localStreamError.message,
    'infileStreamFactory must return a Readable stream'
  );
  assert.equal(connection.packets.length, 1);
}

// A stream destroyed without an error emits only 'close': send EOF and fail.
{
  const stream = new PassThrough();
  const { query, connection } = load({ infileStreamFactory: () => stream });
  stream.write('1,2\n');
  stream.destroy();
  setImmediate(() => {
    assert.equal(connection.packets.length, 2);
    assert.ok(isEof(connection.packets[1]));
    assert.equal(
      query._localStreamError.message,
      'LOCAL INFILE stream was closed before it ended'
    );
  });
}

// A normal end followed by close sends a single EOF and no error.
{
  const stream = new PassThrough();
  const { query, connection } = load({ infileStreamFactory: () => stream });
  stream.end('1,2\n');
  setImmediate(() => {
    assert.equal(connection.packets.length, 2);
    assert.ok(isEof(connection.packets[1]));
    assert.equal(query._localStreamError, undefined);
  });
}

// ArrayBuffer chunks are accepted.
{
  const stream = new PassThrough({ objectMode: true });
  const { connection } = load({ infileStreamFactory: () => stream });
  const bytes = new TextEncoder().encode('51,ArrayBuffer\n');
  stream.write(bytes.buffer.slice(bytes.byteOffset, bytes.byteLength));
  assert.equal(payload(connection.packets[0]), '51,ArrayBuffer\n');
}

// On failure the callback is deferred (a throw in it must not reach packet
// handling) and all stream/socket listeners are removed.
{
  const stream = new PassThrough();
  const connection = new FakeConnection();
  const calls = [];
  const query = new Query(
    {
      sql: "LOAD DATA LOCAL INFILE 'x.csv' INTO TABLE t",
      infileStreamFactory: () => stream,
    },
    (err) => calls.push(err)
  );
  query._streamLocalInfile(connection, 'x.csv');
  stream.emit('error', new Error('boom'));
  assert.equal(query.infileOk(okPacket(), connection), null);
  assert.equal(calls.length, 0, 'callback must be deferred');
  assert.equal(connection.stream.listenerCount('pause'), 0);
  assert.equal(connection.stream.listenerCount('drain'), 0);
  assert.equal(connection.listenerCount('error'), 0);
  assert.equal(stream.listenerCount('data'), 0);
  process.nextTick(() => {
    assert.equal(calls.length, 1);
    assert.equal(calls[0].message, 'boom');
  });
}

// Multi-statement: after a failed upload the remaining result sets are still
// read, and the error is reported once at the end.
{
  const connection = new FakeConnection({ clientFlags: 0 });
  const calls = [];
  const query = new Query(
    { sql: "LOAD DATA LOCAL INFILE 'x.csv' INTO TABLE t; DO 1" },
    (err, rows) => calls.push([err, rows])
  );
  query._streamLocalInfile(connection, 'x.csv');
  const first = Packets.OK.toPacket(
    { affectedRows: 0, serverStatus: ServerStatus.SERVER_MORE_RESULTS_EXISTS },
    'utf8'
  );
  first.offset = first.start + 4;
  assert.equal(query.infileOk(first, connection), query.resultsetHeader);
  assert.equal(query.resultsetHeader(okPacket(), connection), null);
  process.nextTick(() => {
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0].code, 'ER_CLIENT_LOCAL_FILES_DISABLED');
    assert.equal(calls[0][1].length, 2);
  });
}

// A row parser / typeCast failure is reported through the callback (deferred)
// instead of throwing inside packet handling, which would destroy the
// connection. Applies to Query and Execute (they share row()).
for (const Command of [Query, Execute]) {
  const calls = [];
  const command = new Command({ sql: 'SELECT 1' }, (err, rows) =>
    calls.push([err, rows])
  );
  command._fields = [[]];
  command._rows = [[]];
  command._resultIndex = 0;
  command._rowParser = {
    next() {
      throw new Error('typeCast failed');
    },
  };
  const rowPacket = { isEOF: () => false };
  assert.equal(command.row(rowPacket, new FakeConnection()), null);
  assert.equal(calls.length, 0, 'callback must be deferred');
  process.nextTick(() => {
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0].message, 'typeCast failed');
  });
}

// An async factory's Promise is settled by the driver: a resolved stream is
// destroyed (no leaked file descriptor) and a rejection is swallowed (no
// unhandledRejection).
{
  const resolved = new PassThrough();
  load({ infileStreamFactory: () => Promise.resolve(resolved) });
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  load({
    infileStreamFactory: () => Promise.reject(new Error('async failure')),
  });
  setTimeout(() => {
    process.removeListener('unhandledRejection', onUnhandled);
    assert.ok(resolved.destroyed, 'resolved stream must be destroyed');
    assert.equal(unhandled.length, 0);
  }, 10);
}
