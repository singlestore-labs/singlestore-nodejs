'use strict';

const process = require('process');
const Timers = require('timers');

const Readable = require('stream').Readable;

const Command = require('./command.js');
const Packets = require('../packets/index.js');
const getTextParser = require('../parsers/text_parser.js');
const staticParser = require('../parsers/static_text_parser.js');
const ServerStatus = require('../constants/server_status.js');
const ClientConstants = require('../constants/client.js');

const EmptyPacket = new Packets.Packet(0, Buffer.allocUnsafe(4), 0, 4);

// http://dev.mysql.com/doc/internals/en/com-query.html
class Query extends Command {
  constructor(options, callback) {
    super();
    this.sql = options.sql;
    this.values = options.values;
    this._queryOptions = options;
    this.namedPlaceholders = options.namedPlaceholders || false;
    this.onResult = callback;
    this.timeout = options.timeout;
    this.queryTimeout = null;
    this._fieldCount = 0;
    this._rowParser = null;
    this._fields = [];
    this._rows = [];
    this._receivedFieldsCount = 0;
    this._resultIndex = 0;
    this._localStream = null;
    this._unpipeStream = function () {};
    this._streamFactory = options.infileStreamFactory;
    this._connection = null;
  }

  then() {
    const err =
      "You have tried to call .then(), .catch(), or invoked await on the result of query that is not a promise, which is a programming error. Try calling con.promise().query(), or require('mysql2/promise') instead of 'mysql2' for a promise-compatible version of the query interface. To learn how to use async/await or Promises check out documentation at https://sidorares.github.io/node-mysql2/docs#using-promise-wrapper, or the mysql2 documentation at https://sidorares.github.io/node-mysql2/docs/documentation/promise-wrapper";
    // eslint-disable-next-line
    console.log(err);
    throw new Error(err);
  }

  /* eslint no-unused-vars: ["error", { "argsIgnorePattern": "^_" }] */
  start(_packet, connection) {
    if (connection.config.debug) {
      // eslint-disable-next-line
      console.log('        Sending query command: %s', this.sql);
    }
    this._connection = connection;
    this.options = Object.assign({}, connection.config, this._queryOptions);
    this._setTimeout();

    const cmdPacket = new Packets.Query(
      this.sql,
      connection.config.charsetNumber
    );
    connection.writePacket(cmdPacket.toPacket(1));
    return Query.prototype.resultsetHeader;
  }

  done() {
    this._unpipeStream();
    // if all ready timeout, return null directly
    if (this.timeout && !this.queryTimeout) {
      return null;
    }
    // else clear timer
    if (this.queryTimeout) {
      Timers.clearTimeout(this.queryTimeout);
      this.queryTimeout = null;
    }
    let rows, fields;
    if (this._resultIndex === 0) {
      rows = this._rows[0];
      fields = this._fields[0];
    } else {
      rows = this._rows;
      fields = this._fields;
    }
    if (this._localStreamError) {
      // A LOAD DATA LOCAL INFILE upload failed. All result sets have been
      // consumed (multi-statement queries included), so report it now.
      const err = this._localStreamError;
      if (this.onResult) {
        // Deferred like the success path, so a throw in the callback is not
        // caught by packet handling and treated as a fatal connection error.
        process.nextTick(() => {
          this.onResult(err, rows);
        });
      } else {
        this.emit('error', err);
      }
      return null;
    }
    if (this.onResult) {
      if (fields) {
        process.nextTick(() => {
          this.onResult(null, rows, fields);
        });
      } else {
        process.nextTick(() => {
          this.onResult(null, rows);
        });
      }
    }
    return null;
  }

  doneInsert(rs) {
    // A local infile error is reported by done(), after any remaining result
    // sets (SERVER_MORE_RESULTS_EXISTS) are read, so the connection stays in
    // sync with the server.
    this._rows.push(rs);
    this._fields.push(void 0);
    this.emit('fields', void 0);
    this.emit('result', rs);
    if (rs.serverStatus & ServerStatus.SERVER_MORE_RESULTS_EXISTS) {
      this._resultIndex++;
      return this.resultsetHeader;
    }
    return this.done();
  }

  resultsetHeader(packet, connection) {
    const rs = new Packets.ResultSetHeader(packet, connection);
    this._fieldCount = rs.fieldCount;
    if (connection.config.debug) {
      // eslint-disable-next-line
      console.log(
        `        Resultset header received, expecting ${rs.fieldCount} column definition packets`
      );
    }
    if (this._fieldCount === 0) {
      return this.doneInsert(rs);
    }
    if (this._fieldCount === null) {
      return this._streamLocalInfile(connection, rs.infileName);
    }
    this._receivedFieldsCount = 0;
    this._rows.push([]);
    this._fields.push([]);
    return this.readField;
  }

  _streamLocalInfile(connection, path) {
    const config = connection.config || {};
    // Refuse on the client too: the server may request a file even when
    // LOCAL_FILES was not advertised (e.g. flags: '-LOCAL_FILES').
    if (
      config.clientFlags !== undefined &&
      (config.clientFlags & ClientConstants.LOCAL_FILES) === 0
    ) {
      const err = new Error(
        'LOAD DATA LOCAL INFILE is disabled on this connection (LOCAL_FILES flag is not set)'
      );
      // Client-side error: like other client errors it has a code but no errno.
      // SingleStore normally refuses before requesting the file (errno 1148),
      // so this only guards against a server that requests a file anyway.
      err.code = 'ER_CLIENT_LOCAL_FILES_DISABLED';
      err.sql = this.sql;
      return this._failLocalInfile(connection, err);
    }

    const factory =
      this._streamFactory === undefined
        ? config.infileStreamFactory
        : this._streamFactory;
    let localStream = null;
    if (factory) {
      try {
        localStream = factory(path);
      } catch (err) {
        // e.g. the factory rejects an unexpected path. Fail only this load;
        // throwing here would be treated as a fatal connection error.
        return this._failLocalInfile(connection, err);
      }
    }

    if (!localStream) {
      return this._failLocalInfile(
        connection,
        new Error(
          `Server requested local file ${path} for LOAD DATA LOCAL INFILE, but no infileStreamFactory option was provided.`
        )
      );
    }

    if (
      typeof localStream.on !== 'function' ||
      typeof localStream.pause !== 'function' ||
      typeof localStream.resume !== 'function'
    ) {
      const isPromise = typeof localStream.then === 'function';
      if (isPromise) {
        // Settle the Promise we are not going to use: swallow a later
        // rejection (no unhandledRejection) and destroy a resolved stream so
        // its file descriptor is not leaked.
        Promise.resolve(localStream).then(
          (stream) => {
            if (stream && typeof stream.destroy === 'function') {
              stream.destroy();
            }
          },
          () => {}
        );
      }
      return this._failLocalInfile(
        connection,
        new TypeError(
          isPromise
            ? 'infileStreamFactory must return a Readable stream synchronously, not a Promise'
            : 'infileStreamFactory must return a Readable stream'
        )
      );
    }
    this._localStream = localStream;

    // The server expects exactly one empty packet to terminate the upload.
    let infileEofSent = false;
    const sendInfileEof = () => {
      if (!infileEofSent) {
        infileEofSent = true;
        connection.writePacket(EmptyPacket);
      }
    };

    const onConnectionError = () => {
      this._unpipeStream();
    };
    const onDrain = () => {
      this._localStream.resume();
    };
    const onPause = () => {
      this._localStream.pause();
    };
    const onData = (data) => {
      let chunk = null;
      if (Buffer.isBuffer(data)) {
        chunk = data;
      } else if (typeof data === 'string') {
        // Readable.from(['a,b\n']) and other object-mode streams emit strings.
        // Strings are encoded as UTF-8, which is what SingleStore expects for
        // LOAD DATA input (it ignores the statement's CHARACTER SET clause).
        chunk = Buffer.from(data, 'utf8');
      } else if (ArrayBuffer.isView(data)) {
        // Uint8Array (e.g. from web streams), other typed arrays, DataView.
        chunk = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      } else if (data instanceof ArrayBuffer) {
        // Some web-stream adapters emit plain ArrayBuffers.
        chunk = Buffer.from(data);
      }
      if (!chunk) {
        this._localStreamError = new TypeError(
          'LOCAL INFILE stream must emit Buffer, Uint8Array, ArrayBuffer or string chunks'
        );
        const localStream = this._localStream;
        this._unpipeStream();
        localStream.on('error', () => {});
        localStream.destroy();
        sendInfileEof();
        return;
      }
      if (chunk.length === 0) {
        return;
      }
      // Packets need the 4-byte header in front of the payload in one buffer.
      const dataWithHeader = Buffer.allocUnsafe(chunk.length + 4);
      chunk.copy(dataWithHeader, 4);
      connection.writePacket(
        new Packets.Packet(0, dataWithHeader, 0, dataWithHeader.length)
      );
    };
    const onEnd = () => {
      connection.removeListener('error', onConnectionError);
      sendInfileEof();
    };
    const onError = (err) => {
      // Ignore errors after the upload was terminated: once EOF is sent the
      // server commits the rows, so reporting a failure (e.g. a cleanup error
      // after 'end') could make callers retry and insert duplicates.
      if (this._localStreamError || infileEofSent) {
        return;
      }
      this._localStreamError = err;
      connection.removeListener('error', onConnectionError);
      sendInfileEof();
    };
    const onClose = () => {
      // A stream destroyed without an error (e.g. via AbortSignal) emits only
      // 'close'. Terminate the upload so the server doesn't wait forever.
      if (infileEofSent) {
        return;
      }
      if (!this._localStreamError) {
        this._localStreamError = new Error(
          'LOCAL INFILE stream was closed before it ended'
        );
      }
      connection.removeListener('error', onConnectionError);
      sendInfileEof();
    };
    this._unpipeStream = () => {
      connection.stream.removeListener('pause', onPause);
      connection.stream.removeListener('drain', onDrain);
      connection.removeListener('error', onConnectionError);
      this._localStream.removeListener('data', onData);
      this._localStream.removeListener('end', onEnd);
      this._localStream.removeListener('error', onError);
      this._localStream.removeListener('close', onClose);
    };
    connection.stream.on('pause', onPause);
    connection.stream.on('drain', onDrain);
    this._localStream.on('data', onData);
    this._localStream.on('end', onEnd);
    this._localStream.on('error', onError);
    this._localStream.on('close', onClose);
    connection.once('error', onConnectionError);
    return this.infileOk;
  }

  // Fails the LOAD DATA LOCAL INFILE without uploading anything: the server
  // still needs the empty packet that ends the upload, then sends its OK.
  _failLocalInfile(connection, err) {
    this._localStreamError = err;
    connection.writePacket(EmptyPacket);
    return this.infileOk;
  }

  readField(packet, connection) {
    this._receivedFieldsCount++;
    // Often there is much more data in the column definition than in the row itself
    // If you set manually _fields[0] to array of ColumnDefinition's (from previous call)
    // you can 'cache' result of parsing. Field packets still received, but ignored in that case
    // this is the reason _receivedFieldsCount exist (otherwise we could just use current length of fields array)
    if (this._fields[this._resultIndex].length !== this._fieldCount) {
      const field = new Packets.ColumnDefinition(
        packet,
        connection.clientEncoding
      );
      this._fields[this._resultIndex].push(field);
      if (connection.config.debug) {
        /* eslint-disable no-console */
        console.log('        Column definition:');
        console.log(`          name: ${field.name}`);
        console.log(`          type: ${field.columnType}`);
        console.log(`         flags: ${field.flags}`);
        /* eslint-enable no-console */
      }
    }
    // last field received
    if (this._receivedFieldsCount === this._fieldCount) {
      const fields = this._fields[this._resultIndex];
      this.emit('fields', fields);
      if (this.options.disableEval) {
        this._rowParser = staticParser(fields, this.options, connection.config);
      } else {
        this._rowParser = new (getTextParser(
          fields,
          this.options,
          connection.config
        ))(fields);
      }
      return Query.prototype.fieldsEOF;
    }
    return Query.prototype.readField;
  }

  fieldsEOF(packet, connection) {
    // check EOF
    if (!packet.isEOF()) {
      return connection.protocolError('Expected EOF packet');
    }
    return this.row;
  }

  /* eslint no-unused-vars: ["error", { "argsIgnorePattern": "^_" }] */
  row(packet, _connection) {
    if (packet.isEOF()) {
      const status = packet.eofStatusFlags();
      const moreResults = status & ServerStatus.SERVER_MORE_RESULTS_EXISTS;
      if (moreResults) {
        this._resultIndex++;
        return Query.prototype.resultsetHeader;
      }
      return this.done();
    }
    let row;
    try {
      row = this._rowParser.next(
        packet,
        this._fields[this._resultIndex],
        this.options
      );
    } catch (err) {
      // A row parser / typeCast failure. done() reports the error stored here
      // (deferred, like the success path) and removes any infile listeners.
      this._localStreamError = err;
      return this.done();
    }
    if (this.onResult) {
      this._rows[this._resultIndex].push(row);
    } else {
      this.emit('result', row, this._resultIndex);
    }
    return Query.prototype.row;
  }

  infileOk(packet, connection) {
    const rs = new Packets.ResultSetHeader(packet, connection);
    return this.doneInsert(rs);
  }

  stream(options) {
    options = options || {};
    options.objectMode = true;
    const stream = new Readable(options);
    stream._read = () => {
      this._connection && this._connection.resume();
    };
    this.on('result', (row, resultSetIndex) => {
      if (!stream.push(row)) {
        this._connection.pause();
      }
      stream.emit('result', row, resultSetIndex); // replicate old emitter
    });
    this.on('error', (err) => {
      stream.emit('error', err); // Pass on any errors
    });
    this.on('end', () => {
      stream.push(null); // pushing null, indicating EOF
    });
    this.on('fields', (fields) => {
      stream.emit('fields', fields); // replicate old emitter
    });
    stream.on('end', () => {
      stream.emit('close');
    });
    return stream;
  }

  _setTimeout() {
    if (this.timeout) {
      const timeoutHandler = this._handleTimeoutError.bind(this);
      this.queryTimeout = Timers.setTimeout(timeoutHandler, this.timeout);
    }
  }

  _handleTimeoutError() {
    if (this.queryTimeout) {
      Timers.clearTimeout(this.queryTimeout);
      this.queryTimeout = null;
    }

    const err = new Error('Query inactivity timeout');
    err.errorno = 'PROTOCOL_SEQUENCE_TIMEOUT';
    err.code = 'PROTOCOL_SEQUENCE_TIMEOUT';
    err.syscall = 'query';

    if (this.onResult) {
      this.onResult(err);
    } else {
      this.emit('error', err);
    }
  }
}

Query.prototype.catch = Query.prototype.then;

module.exports = Query;
