// Exercise concurrent RPC deadlines and connection replacement over real local HTTP/2.
// The peer and credentials are fabricated; these checks do not contact Google.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import http2 from 'node:http2';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import GrpcTransport from '../src/api/grpctransport.js';

const prefix = 'nestlabs.gateway.v1.';

async function setup(context, respond) {
  let sessions = [];
  let streams = [];
  let server = http2.createServer();
  server.on('session', (session) => {
    sessions.push(session);
    // One test deliberately terminates the session with in-flight requests.
    session.on('error', () => {});
  });
  server.on('stream', (stream) => {
    streams.push(stream);
    stream.on('error', () => {});
    stream.resume();
    respond(stream, streams.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let transport = new GrpcTransport({
    protoPath: fileURLToPath(new URL('../src/protobuf/root.proto', import.meta.url)),
    endpointHost: 'http://127.0.0.1:' + server.address().port,
    getAuthHeader: () => 'fixture',
    requestTimeout: 5000,
  });
  context.after(async () => {
    transport.release();
    for (let session of sessions) {
      session.destroy();
    }
    await new Promise((resolve) => server.close(resolve));
  });
  return { transport, sessions, streams };
}

function reply(stream) {
  stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
  stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
  stream.end(Buffer.alloc(5));
}

test('a stalled RPC does not block another RPC or retire a healthy HTTP/2 session', { timeout: 10000 }, async (context) => {
  let started = Promise.withResolvers();
  let flow = await setup(context, (stream, index) => {
    if (index === 1) {
      started.resolve();
    } else {
      reply(stream);
    }
  });
  let stalled = flow.transport.command(prefix, 'ResourceApi', 'SendCommand', {}, { timeout: 1000 });
  await started.promise;
  assert.equal((await flow.transport.command(prefix, 'ResourceApi', 'SendCommand', {})).status, 0);
  assert.equal((await stalled).code, 'REQUEST_TIMEOUT');
  assert.equal((await flow.transport.command(prefix, 'ResourceApi', 'SendCommand', {})).status, 0);
  assert.equal(flow.sessions.length, 1);
  assert.equal(flow.sessions[0].destroyed, false);
});

test('a disconnected HTTP/2 session settles concurrent RPCs and the next RPC reconnects', { timeout: 10000 }, async (context) => {
  let started = Promise.withResolvers();
  let healthy = false;
  let flow = await setup(context, (stream, index) => {
    if (healthy === true) {
      reply(stream);
    } else if (index === 3) {
      started.resolve();
    }
  });
  let pending = Array.from({ length: 3 }, () => flow.transport.command(prefix, 'ResourceApi', 'SendCommand', {}));
  await started.promise;
  flow.sessions[0].destroy(new Error('Fixture connection failure'));
  for (let result of await Promise.all(pending)) {
    assert.notEqual(result.status, 0);
  }
  healthy = true;
  assert.equal((await flow.transport.command(prefix, 'ResourceApi', 'SendCommand', {})).status, 0);
  assert.equal(flow.sessions.length, 2);
});

test('headers-only errors retain their status and leave the pooled connection usable', { timeout: 10000 }, async (context) => {
  let flow = await setup(context, (stream, index) => {
    if (index === 1) {
      stream.respond(
        { ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '5', 'grpc-message': 'Not Found' },
        { endStream: true },
      );
    } else {
      reply(stream);
    }
  });
  let result = await flow.transport.command(prefix, 'ResourceApi', 'SendCommand', {});
  assert.equal(result.status, GrpcTransport.STATUS.NOT_FOUND);
  assert.equal(result.code, 'GRPC_STATUS_5');
  assert.equal(result.message, 'Not Found');
  assert.equal((await flow.transport.command(prefix, 'ResourceApi', 'SendCommand', {})).status, 0);
  assert.equal(flow.sessions.length, 1);
});
