// GrpcTransport
// Part of homebridge-nest-accfactory
//
// Encodes protobuf requests and incrementally decodes uncompressed gRPC frames
// over HTTP/2, including unary/streaming responses, deadlines, trailers and cleanup.
// Authentication is read dynamically through getAuthHeader().
//
// Pooled sessions use endpoint + logical connection UUID, or endpoint + auth identity
// when no UUID is supplied. Different logical connections must remain isolated;
// keepalive and release manage the lifetime of each shared HTTP/2 session.
//
// Code version 2026.12.21
// Mark Hulskamp
'use strict';

// Define node.js modules
import EventEmitter from 'node:events';
import http2 from 'node:http2';
import { Buffer } from 'node:buffer';
import { setInterval, clearInterval, setTimeout, clearTimeout } from 'node:timers';
import crypto from 'node:crypto';

// Define our modules
import { getProtoRoot } from '../protobuf.js';

// GrpcTransport class definition
export default class GrpcTransport {
  // Static pool of HTTP/2 sessions.
  // Sessions are keyed so that:
  // - the same logical connection can reuse an existing connection
  // - different auth identities to the same host do not accidentally share one
  //
  // sessionKey => {
  //   session: ClientHttp2Session,
  //   pingTimer: Timeout,
  //   refCount: number,
  //   endpointHost: string
  // }
  static #sessionPool = new Map();

  static STATUS = {
    OK: 0,
    CANCELLED: 1,
    UNKNOWN: 2,
    INVALID_ARGUMENT: 3,
    DEADLINE_EXCEEDED: 4,
    NOT_FOUND: 5,
    ALREADY_EXISTS: 6,
    PERMISSION_DENIED: 7,
    RESOURCE_EXHAUSTED: 8,
    FAILED_PRECONDITION: 9,
    ABORTED: 10,
    OUT_OF_RANGE: 11,
    UNIMPLEMENTED: 12,
    INTERNAL: 13,
    UNAVAILABLE: 14,
    DATA_LOSS: 15,
    UNAUTHENTICATED: 16,
  };

  log = undefined;

  // Internal data only for this class
  #protobufRoot = undefined;
  #session = undefined;
  #sessionKey = '';
  #attachedSessionKey = '';

  #endpointHost = '';
  #userAgent = '';
  #referer = '';
  #origin = '';
  #foyerEnvironment = '';
  #requestTimeout = 15000;

  #bufferInitial = 8 * 1024;
  #bufferMax = 10 * 1024 * 1024;
  #pingInterval = 60000;

  #uuid = '';
  #getAuthHeader = undefined;

  constructor(options = {}) {
    // Configure transport instance for one gRPC endpoint + protobuf schema.
    // Protobuf schema is loaded once here and reused for all later requests.
    this.log = options?.log;
    this.#userAgent = typeof options?.userAgent === 'string' ? options.userAgent : '';
    this.#referer = typeof options?.referer === 'string' ? options.referer : '';
    this.#origin = typeof options?.origin === 'string' ? options.origin : '';
    this.#foyerEnvironment = typeof options?.foyerEnvironment === 'string' ? options.foyerEnvironment : '';
    this.#getAuthHeader = typeof options?.getAuthHeader === 'function' ? options.getAuthHeader : undefined;
    this.#uuid = typeof options?.uuid === 'string' ? options.uuid.trim() : '';

    let endpointHost = options?.endpointHost ?? options?.apiHost;

    if (typeof endpointHost === 'object' && endpointHost !== null && typeof endpointHost.origin === 'string') {
      this.#endpointHost = endpointHost.origin;
    }

    if (typeof endpointHost === 'string' && endpointHost.trim() !== '') {
      try {
        let endpointUrl = new globalThis.URL(endpointHost);
        this.#endpointHost = endpointUrl.origin;
      } catch {
        // Empty
      }
    }

    if (typeof options?.requestTimeout === 'number' && options.requestTimeout > 0) {
      this.#requestTimeout = options.requestTimeout;
    }

    if (typeof options?.bufferInitial === 'number' && options.bufferInitial > 0) {
      this.#bufferInitial = options.bufferInitial;
    }

    if (typeof options?.bufferMax === 'number' && options.bufferMax > 0) {
      this.#bufferMax = options.bufferMax;
    }

    if (typeof options?.pingInterval === 'number' && options.pingInterval > 0) {
      this.#pingInterval = options.pingInterval;
    }

    // Build an initial session key.
    // For uuid-based pooling this is stable for the life of the instance.
    // For auth-based pooling this may be refreshed before each request.
    this.#sessionKey = this.#buildSessionKey();

    // Load protobuf schema once via the shared protobuf helper.
    // Session creation is lazy and happens on first request.
    this.#protobufRoot = getProtoRoot(options?.protoPath, this.log);
  }

  release() {
    let pool = GrpcTransport.#sessionPool;
    let attachedSessionKey = this.#attachedSessionKey;
    let entry = pool.get(attachedSessionKey);

    // Nothing attached for this instance
    if (attachedSessionKey === '') {
      return;
    }

    // Only decrement if this instance still points at the
    // currently pooled session for this key.
    if (entry !== undefined && entry.session === this.#session) {
      entry.refCount--;

      if (entry.refCount <= 0) {
        clearInterval(entry.pingTimer);

        try {
          entry.session.destroy();
        } catch {
          // Empty
        }

        pool.delete(attachedSessionKey);
        this.log?.debug?.('Destroyed pooled gRPC session for "%s"', entry.endpointHost);
      }
    }

    this.#session = undefined;
    this.#attachedSessionKey = '';
  }

  #buildSessionKey() {
    let authHeader = '';
    let authHash = '';

    // If a logical connection uuid is supplied, prefer that.
    // This gives stable pooling per configured connection/account.
    if (this.#uuid !== '') {
      return this.#endpointHost + '|' + this.#uuid;
    }

    // Otherwise build a stable pool key from endpoint + auth identity.
    // Use a hash of the auth header so we do not store raw credentials in the pool key.
    if (typeof this.#getAuthHeader === 'function') {
      try {
        authHeader = this.#getAuthHeader();
      } catch {
        authHeader = '';
      }
    }

    if (typeof authHeader === 'string' && authHeader.trim() !== '') {
      authHash = crypto.createHash('sha256').update(authHeader).digest('hex');
    }

    return this.#endpointHost + '|' + authHash;
  }

  #buildGrpcFrame(payload) {
    // Build one gRPC wire-format frame:
    // [0]     = compression flag (0 = uncompressed)
    // [1..4]  = payload size (uint32 big-endian)
    // [5..n]  = protobuf-encoded payload
    let frame = Buffer.allocUnsafe(5 + payload.length);

    frame.writeUInt8(0, 0);
    frame.writeUInt32BE(payload.length, 1);
    payload.copy(frame, 5);

    return frame;
  }

  #encodeAnyValues(object) {
    if (typeof object !== 'object' || object === null) {
      return;
    }

    // Protobuf Any:
    // If the caller supplied a plain JS object for value, encode it into bytes
    // using the concrete type referenced by type_url.
    if (typeof object.type_url === 'string' && object.value !== undefined && Buffer.isBuffer(object.value) === false) {
      let typeName = object.type_url.split('/')[1];

      if (typeof typeName === 'string' && typeName !== '') {
        let anyType = this.#protobufRoot?.lookup?.(typeName);

        if (anyType !== null && anyType !== undefined) {
          object.value = anyType.encode(anyType.fromObject(object.value)).finish();
        }
      }
    }

    for (let key in object) {
      if (object[key] !== undefined) {
        this.#encodeAnyValues(object[key]);
      }
    }
  }

  #ensureSession() {
    let pool = GrpcTransport.#sessionPool;
    let sessionKey = this.#sessionKey;
    let entry = pool.get(sessionKey);
    let session = undefined;

    // Reuse pooled HTTP/2 session if it is still valid.
    if (entry === undefined || entry.session.destroyed === true || entry.session.closed === true) {
      session = http2.connect(this.#endpointHost);

      entry = {
        session: session,
        pingTimer: undefined,
        refCount: 0,
        endpointHost: this.#endpointHost,
      };

      let pingInFlight = false;

      // Attach lifecycle handlers once for the pooled session.
      entry.pingTimer = setInterval(() => {
        if (session.destroyed === true || session.closed === true || session.connecting === true || pingInFlight === true) {
          return;
        }

        // One probe owns its deadline and close listener. A late callback must not
        // complete twice or destroy a session that has already been retired.
        pingInFlight = true;
        let pending = true;
        let timer = undefined;
        let cancelTimeout = () => {
          pending = false;
          pingInFlight = false;
          clearTimeout(timer);
          session.off('close', cancelTimeout);
        };
        session.once('close', cancelTimeout);

        // Bound acknowledgement time so an unresponsive session is retired by
        // its existing error/close handlers and diagnostics.
        timer = setTimeout(() => {
          cancelTimeout();
          if (session.destroyed === true || session.closed === true) {
            return;
          }
          session.destroy(new Error('gRPC keepalive acknowledgement timed out'));
        }, 15000);

        try {
          session.ping((error) => {
            if (pending === false) {
              return;
            }
            cancelTimeout();
            if (session.destroyed === true || session.closed === true) {
              return;
            }
            if (error !== null && error !== undefined) {
              session.destroy(error);
            }
          });
        } catch (error) {
          cancelTimeout();
          session.destroy(error);
        }
      }, this.#pingInterval);

      session.on('connect', () => {
        this.log?.debug?.('Connection established to gRPC endpoint "%s"', entry.endpointHost);
      });

      session.on('goaway', (code, lastStreamId, data) => {
        // Peer shutdown reasons distinguish keepalive policy from an unresponsive
        // connection. Never log arbitrary peer debug data, which may be private.
        this.log?.debug?.(
          'gRPC peer GOAWAY for "%s": code=%s lastStreamId=%s reason="%s"',
          entry.endpointHost,
          Number.isInteger(code) === true ? code : 'unknown',
          Number.isInteger(lastStreamId) === true ? lastStreamId : 'unknown',
          Buffer.isBuffer(data) === true && data.equals(Buffer.from('too_many_pings')) === true ? 'too_many_pings' : 'unspecified',
        );
      });

      session.on('error', (error) => {
        this.log?.debug?.('gRPC connection error for "%s": %s', entry.endpointHost, String(error));

        clearInterval(entry.pingTimer);
        entry.pingTimer = undefined;

        if (pool.get(sessionKey)?.session === session) {
          pool.delete(sessionKey);
        }

        try {
          session.destroy();
        } catch {
          // Empty
        }
      });

      session.on('close', () => {
        clearInterval(entry.pingTimer);
        entry.pingTimer = undefined;

        if (pool.get(sessionKey)?.session === session) {
          pool.delete(sessionKey);
        }

        this.log?.debug?.('Connection closed to gRPC endpoint "%s"', entry.endpointHost);
      });

      pool.set(sessionKey, entry);
    }

    // Attach this transport instance to the pooled session once.
    // If the same key now points to a different pooled session,
    // treat it as a fresh attach.
    if (this.#attachedSessionKey !== sessionKey || this.#session !== entry.session) {
      if (this.#attachedSessionKey !== '') {
        this.release();
      }

      entry.refCount++;
      this.#attachedSessionKey = sessionKey;
    }

    this.#session = entry.session;
  }

  async #executeStream(messagePrefix, service, command, values, onFrame, options = {}) {
    // Core gRPC transport:
    // - validate inputs
    // - resolve protobuf types
    // - open HTTP/2 request stream
    // - send framed protobuf request
    // - parse framed protobuf response messages
    //
    // Calls onFrame(decoded) once per complete response frame.
    // Resolves with { status, message }.
    //
    // timeout > 0:
    // - adds grpc-timeout header
    // - applies local client-side timeout
    //
    // timeout === 0:
    // - no grpc-timeout header
    // - intended for long-lived observe streams
    let buffer = Buffer.allocUnsafe(this.#bufferInitial);
    let bufferOffset = 0;
    let readOffset = 0;
    let result = { status: undefined, message: '', code: undefined, error: undefined };
    let isTerminal = false;
    let frameCount = 0;
    let httpStatus = undefined;
    let httpContentType = '';
    let authHeader = this.#getAuthHeader?.();
    let request = undefined;
    let requestTimeout = undefined;
    let timeout = Number.isFinite(Number(options?.timeout)) && Number(options.timeout) > 0 ? Number(options.timeout) : 0;
    let isObserveStream = timeout === 0;
    let errorCode = undefined;
    let errorName = '';
    let grpcStatus = undefined;
    let grpcMessage = '';

    // Validate request parameters before doing any transport work.
    if (
      typeof messagePrefix !== 'string' ||
      messagePrefix === '' ||
      typeof service !== 'string' ||
      service === '' ||
      typeof command !== 'string' ||
      command === '' ||
      typeof values !== 'object' ||
      values === null
    ) {
      result.status = GrpcTransport.STATUS.INVALID_ARGUMENT;
      result.message = 'Invalid gRPC request parameters';
      result.code = 'INVALID_ARGUMENT';
      return result;
    }

    if (this.#protobufRoot === undefined) {
      result.status = GrpcTransport.STATUS.INTERNAL;
      result.message = 'gRPC protobuf support is unavailable';
      result.code = 'PROTOBUF_UNAVAILABLE';
      return result;
    }

    if (typeof authHeader !== 'string' || authHeader.trim() === '') {
      result.status = GrpcTransport.STATUS.UNAUTHENTICATED;
      result.message = 'Authorization header is unavailable';
      result.code = 'AUTH_UNAVAILABLE';
      return result;
    }

    // Refresh session key from current auth state just before request execution.
    // This matters when auth-based pooling is used and the token changes over time.
    this.#sessionKey = this.#buildSessionKey();

    // Resolve protobuf request/response types for the target method.
    let RequestType = undefined;
    let ResponseType = undefined;

    try {
      RequestType = this.#protobufRoot.lookup(messagePrefix + command + 'Request');
      ResponseType = this.#protobufRoot.lookup(messagePrefix + command + 'Response');
    } catch (error) {
      result.status = GrpcTransport.STATUS.INTERNAL;
      result.message = 'Failed to lookup gRPC protobuf types';
      result.code = 'PROTO_LOOKUP_FAILED';
      result.error = String(error?.message || error);
      return result;
    }

    if (RequestType === null || RequestType === undefined || ResponseType === null || ResponseType === undefined) {
      result.status = GrpcTransport.STATUS.INTERNAL;
      result.message = 'gRPC protobuf types are unavailable';
      result.code = 'PROTO_TYPE_UNAVAILABLE';
      return result;
    }

    try {
      // Prepare the complete payload before opening a request that would need cleanup on encoding failure.
      let requestValues = structuredClone(values);
      this.#encodeAnyValues(requestValues);
      let encodedData = RequestType.encode(RequestType.fromObject(requestValues)).finish();
      let frame = this.#buildGrpcFrame(encodedData);

      this.#ensureSession();

      // Create one HTTP/2 request stream for the requested gRPC method.
      // Path format: /<messagePrefix><service>/<command>
      //
      // grpc-timeout header is only added for unary requests.
      // Observe streams are intentionally long-lived and omit it.
      let requestHeaders = {
        ':method': 'POST',
        ':path': '/' + messagePrefix + service + '/' + command,
        authorization: authHeader,
        'content-type': 'application/grpc',
        'user-agent': this.#userAgent,
        te: 'trailers',
        'request-id': crypto.randomUUID(),
      };

      // Browser-facing services supply referer/origin headers; native gateway clients omit them.
      if (this.#referer !== '') {
        requestHeaders.referer = this.#referer;
      }
      if (this.#origin !== '') {
        requestHeaders.origin = this.#origin;
      }

      // Foyer clients supply encoded release context; Nest gateway clients omit it.
      if (this.#foyerEnvironment !== '') {
        requestHeaders['foyer-gha-environment'] = this.#foyerEnvironment;
      }

      if (timeout > 0) {
        requestHeaders['grpc-timeout'] = Math.ceil(timeout / 1000) + 'S';
      }

      request = this.#session.request(requestHeaders);

      request.on('response', (headers) => {
        httpStatus = Number(headers?.[':status']);
        httpContentType = String(headers?.['content-type'] || '');

        // Reject non-gRPC HTTP responses early.
        // This commonly catches endpoint/proxy mismatches before we try to parse frames.
        if (
          isTerminal === false &&
          (Number.isFinite(httpStatus) !== true ||
            httpStatus !== 200 ||
            httpContentType.toLowerCase().includes('application/grpc') !== true)
        ) {
          isTerminal = true;
          result.status = GrpcTransport.STATUS.UNAVAILABLE;
          result.message = 'Non-gRPC HTTP response';
          result.code = 'HTTP_RESPONSE_INVALID';
          result.error = 'status=' + String(httpStatus) + ' content-type=' + httpContentType;

          try {
            request.close();
          } catch {
            // Empty
          }
        }
      });

      request.on('data', (data) => {
        let headerSize = 5;
        let newSize = 0;
        let newBuffer = undefined;
        let compressed = 0;
        let dataSize = 0;
        let decoded = undefined;

        // Data arrives as one or more framed gRPC messages:
        // 5-byte header + protobuf payload
        if (Buffer.isBuffer(data) !== true || data.length === 0 || isTerminal === true) {
          return;
        }

        // Hard cap memory growth for malformed or unexpectedly large responses.
        if (bufferOffset + data.length > this.#bufferMax) {
          result.status = GrpcTransport.STATUS.RESOURCE_EXHAUSTED;
          result.message = 'gRPC response exceeds maximum buffer size';
          result.code = 'BUFFER_LIMIT_EXCEEDED';
          isTerminal = true;

          try {
            request.close();
          } catch {
            // Empty
          }
          return;
        }

        // The cap was checked above. Grow enough for this chunk even if it needs more than one doubling.
        if (bufferOffset + data.length > buffer.length) {
          newSize = Math.min(Math.max(buffer.length * 2, bufferOffset + data.length), this.#bufferMax);
          newBuffer = Buffer.allocUnsafe(newSize);

          if (bufferOffset > readOffset) {
            buffer.copy(newBuffer, 0, readOffset, bufferOffset);
            bufferOffset -= readOffset;
            readOffset = 0;
          } else {
            bufferOffset = 0;
            readOffset = 0;
          }

          buffer = newBuffer;
        }

        data.copy(buffer, bufferOffset);
        bufferOffset += data.length;

        // Parse as many complete gRPC frames as are currently buffered.
        while (bufferOffset - readOffset >= headerSize) {
          compressed = buffer.readUInt8(readOffset);
          dataSize = buffer.readUInt32BE(readOffset + 1);

          // Only uncompressed gRPC frames are supported by this transport.
          if (compressed !== 0) {
            result.status = GrpcTransport.STATUS.UNIMPLEMENTED;
            result.message = 'Unsupported gRPC compressed response';
            result.code = 'GRPC_COMPRESSED_RESPONSE';
            isTerminal = true;

            try {
              request.close();
            } catch {
              // Empty
            }
            return;
          }

          if (dataSize > this.#bufferMax) {
            result.status = GrpcTransport.STATUS.RESOURCE_EXHAUSTED;
            result.message = 'gRPC response exceeds maximum buffer size';
            result.code = 'BUFFER_LIMIT_EXCEEDED';
            isTerminal = true;

            try {
              request.close();
            } catch {
              // Empty
            }
            return;
          }

          // Incomplete frame, wait for more bytes.
          if (bufferOffset - readOffset < headerSize + dataSize) {
            break;
          }

          try {
            decoded = ResponseType.decode(buffer.subarray(readOffset + headerSize, readOffset + headerSize + dataSize)).toJSON();
          } catch (error) {
            // Decode failure means the current response stream can no longer be trusted.
            // Abort this request, but do not tear down the pooled HTTP/2 session unless
            // the underlying transport itself later fails.
            result.status = GrpcTransport.STATUS.INTERNAL;
            result.message = 'Failed decoding gRPC response';
            result.code = 'GRPC_DECODE_FAILED';
            result.error = String(error?.message || error);
            isTerminal = true;

            try {
              request.close();
            } catch {
              // Empty
            }
            return;
          }

          try {
            // onFrame must stay non-blocking here.
            // observe() serialises async callback execution separately.
            onFrame(decoded);
            frameCount++;
          } catch (error) {
            // Response handler failure means the current request stream can no longer be trusted.
            // Abort this request, but do not tear down the pooled HTTP/2 session unless
            // the underlying transport itself later fails.
            result.status = GrpcTransport.STATUS.INTERNAL;
            result.message = 'gRPC response handler failed';
            result.code = 'GRPC_HANDLER_FAILED';
            result.error = String(error?.message || error);
            isTerminal = true;

            try {
              request.close();
            } catch {
              // Empty
            }
            return;
          }

          readOffset += headerSize + dataSize;
        }

        // Compact fully or partially consumed buffer contents to keep memory bounded.
        if (readOffset > 0) {
          if (readOffset === bufferOffset) {
            bufferOffset = 0;
            readOffset = 0;
            return;
          }

          buffer.copy(buffer, 0, readOffset, bufferOffset);
          bufferOffset -= readOffset;
          readOffset = 0;
        }
      });

      for (let event of ['response', 'trailers']) {
        request.on(event, (headers) => {
          // Immediate gRPC failures may end in the initial HEADERS frame.
          // Keep local parsing and HTTP failures authoritative.
          if (isTerminal === true) {
            return;
          }

          if (Number.isFinite(Number(headers?.['grpc-status'])) === true) {
            grpcStatus = Number(headers['grpc-status']);
            result.status = grpcStatus;
          }

          if (typeof headers?.['grpc-message'] === 'string') {
            grpcMessage = headers['grpc-message'];
            result.message = grpcMessage;
          }

          if (grpcStatus !== undefined && grpcStatus !== GrpcTransport.STATUS.OK) {
            result.code = 'GRPC_STATUS_' + String(grpcStatus);
          }
        });
      }

      request.on('error', (error) => {
        if (isTerminal === true) {
          return;
        }

        isTerminal = true;

        errorCode = error?.code ?? error?.cause?.code;
        errorName = error?.name ?? error?.cause?.name ?? '';

        if (
          errorName === 'AbortError' ||
          errorName === 'TimeoutError' ||
          errorCode === 'UND_ERR_HEADERS_TIMEOUT' ||
          errorCode === 'UND_ERR_CONNECT_TIMEOUT'
        ) {
          result.status = GrpcTransport.STATUS.DEADLINE_EXCEEDED;
          result.message = 'gRPC request timed out';
          result.code = typeof errorCode === 'string' && errorCode !== '' ? errorCode : 'REQUEST_TIMEOUT';
        } else {
          result.status = GrpcTransport.STATUS.UNAVAILABLE;
          result.message = 'gRPC transport error';
          result.code = typeof errorCode === 'string' && errorCode !== '' ? errorCode : 'TRANSPORT_ERROR';
        }

        result.error = String(error?.message || error);
      });

      request.cork();
      try {
        request.write(frame);
      } finally {
        request.uncork();
      }

      // End outbound request body.
      // The response stream may continue delivering frames afterward.
      request.end();

      // Local client-side timeout for unary requests.
      if (timeout > 0) {
        requestTimeout = setTimeout(() => {
          if (isTerminal === true) {
            return;
          }

          result.status = GrpcTransport.STATUS.DEADLINE_EXCEEDED;
          result.message = 'gRPC request timed out';
          result.code = 'REQUEST_TIMEOUT';
          isTerminal = true;

          try {
            request.close();
          } catch {
            // Empty
          }
        }, timeout);
      }

      request.on('close', () => {
        let messageLower = typeof result.message === 'string' ? result.message.toLowerCase() : '';

        clearTimeout(requestTimeout);
        requestTimeout = undefined;

        let expectedObserveEnd =
          isObserveStream === true &&
          (result.status === GrpcTransport.STATUS.OK ||
            result.status === GrpcTransport.STATUS.CANCELLED ||
            (result.status === GrpcTransport.STATUS.DEADLINE_EXCEEDED &&
              (messageLower.includes('context timed out') === true ||
                messageLower.includes('deadline') === true ||
                messageLower.includes('timeout') === true)));

        if (result.status !== undefined && result.status !== GrpcTransport.STATUS.OK && expectedObserveEnd !== true) {
          let errorText = typeof result.error === 'string' && result.error !== '' ? ' error="' + result.error + '"' : '';
          this.log?.debug?.(
            'gRPC stream closed for "%s/%s" with status=%s code="%s" message="%s"%s frames=%d httpStatus=%s',
            service,
            command,
            result.status,
            result.code,
            result.message,
            errorText,
            frameCount,
            Number.isFinite(httpStatus) === true ? httpStatus : 'none',
          );
        }
      });

      // Wait for the response stream to fully finish before returning final status.
      await EventEmitter.once(request, 'close');
    } catch (error) {
      // Catch unexpected higher-level failures.
      // The pooled session remains available unless the underlying HTTP/2 session itself fails.
      errorCode = error?.code ?? error?.cause?.code;
      errorName = error?.name ?? error?.cause?.name ?? '';

      if (
        errorName === 'AbortError' ||
        errorName === 'TimeoutError' ||
        errorCode === 'UND_ERR_HEADERS_TIMEOUT' ||
        errorCode === 'UND_ERR_CONNECT_TIMEOUT'
      ) {
        result.status = GrpcTransport.STATUS.DEADLINE_EXCEEDED;
        result.message = 'gRPC request timed out';
        result.code = typeof errorCode === 'string' && errorCode !== '' ? errorCode : 'REQUEST_TIMEOUT';
      } else {
        result.status = GrpcTransport.STATUS.UNAVAILABLE;
        result.message = 'gRPC transport error';
        result.code = typeof errorCode === 'string' && errorCode !== '' ? errorCode : 'TRANSPORT_ERROR';
      }

      result.error = String(error?.message || error);
    } finally {
      // Request cleanup must also run after write/errors; leave the shared HTTP/2 session reusable.
      isTerminal = true;
      clearTimeout(requestTimeout);
      try {
        request?.destroy();
      } catch {
        // Empty
      }
    }

    // Normalise expected observe shutdowns so callers do not treat them as hard errors.
    if (
      isObserveStream === true &&
      (result.status === GrpcTransport.STATUS.OK ||
        result.status === GrpcTransport.STATUS.CANCELLED ||
        (result.status === GrpcTransport.STATUS.DEADLINE_EXCEEDED &&
          typeof result.message === 'string' &&
          (result.message.toLowerCase().includes('context timed out') === true ||
            result.message.toLowerCase().includes('deadline') === true ||
            result.message.toLowerCase().includes('timeout') === true)))
    ) {
      result.status = GrpcTransport.STATUS.OK;
      result.message = '';
      result.code = undefined;
      result.error = undefined;
    }

    // Ensure callers always receive an explicit status.
    if (typeof result.status !== 'number') {
      result.status = GrpcTransport.STATUS.UNKNOWN;
      result.message = result.message || 'Unknown gRPC result';
      result.code = result.code || 'UNKNOWN';
    }

    return result;
  }

  async command(messagePrefix, service, command, values, options = {}) {
    // Unary gRPC request.
    // Collects all response frames and returns { status, message, data }.
    let retry = Number.isFinite(Number(options.retry)) && Number(options.retry) > 0 ? Number(options.retry) : 1;
    let retryCount = Number.isFinite(Number(options._retryCount)) ? Number(options._retryCount) : 0;
    let data = [];
    let result = await this.#executeStream(messagePrefix, service, command, values, (message) => data.push(message), {
      ...options,
      timeout: Number.isFinite(Number(options.timeout)) && Number(options.timeout) > 0 ? Number(options.timeout) : this.#requestTimeout,
    });

    if (
      retry > 1 &&
      (result?.status === GrpcTransport.STATUS.DEADLINE_EXCEEDED ||
        result?.status === GrpcTransport.STATUS.RESOURCE_EXHAUSTED ||
        result?.status === GrpcTransport.STATUS.INTERNAL ||
        result?.status === GrpcTransport.STATUS.UNAVAILABLE)
    ) {
      let delay = 500 * Math.pow(2, retryCount);
      await new Promise((resolve) => setTimeout(resolve, delay));

      return this.command(messagePrefix, service, command, values, {
        ...options,
        retry: retry - 1,
        _retryCount: retryCount + 1,
      });
    }

    return {
      ...result,
      data: data,
    };
  }

  async observe(messagePrefix, service, command, values, onMessage, options = {}) {
    // Server-streaming gRPC request.
    // Calls onMessage(decoded) once per response frame.
    //
    // Message callbacks are serialised so callers do not need to handle
    // concurrent onMessage execution.
    let retry = Number.isFinite(Number(options.retry)) && Number(options.retry) > 0 ? Number(options.retry) : 1;
    let retryCount = Number.isFinite(Number(options._retryCount)) ? Number(options._retryCount) : 0;
    let messageChain = Promise.resolve();
    let handlerError = undefined;

    let queueMessage = (message) => {
      messageChain = messageChain.then(async () => {
        try {
          await onMessage?.(message);
        } catch (error) {
          // Do not abort the active observe stream here.
          // Handler failures are reported when the stream exits naturally.
          handlerError = error;
          this.log?.debug?.('gRPC observe callback error for "%s/%s": %s', service, command, String(error));
        }
      });
    };

    let result = await this.#executeStream(messagePrefix, service, command, values, queueMessage, options);

    await messageChain;

    if (handlerError !== undefined) {
      return {
        status: GrpcTransport.STATUS.INTERNAL,
        message: 'gRPC observe callback failed',
        code: 'GRPC_HANDLER_FAILED',
        error: String(handlerError?.message || handlerError),
      };
    }

    if (
      retry > 1 &&
      (result?.status === GrpcTransport.STATUS.DEADLINE_EXCEEDED ||
        result?.status === GrpcTransport.STATUS.RESOURCE_EXHAUSTED ||
        result?.status === GrpcTransport.STATUS.INTERNAL ||
        result?.status === GrpcTransport.STATUS.UNAVAILABLE)
    ) {
      let delay = 500 * Math.pow(2, retryCount);
      await new Promise((resolve) => setTimeout(resolve, delay));

      return this.observe(messagePrefix, service, command, values, onMessage, {
        ...options,
        retry: retry - 1,
        _retryCount: retryCount + 1,
      });
    }

    return result;
  }
}
