// Verify account-scoped Foyer headers, connection pooling and reference ownership.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import http2 from 'node:http2';
import { importSource } from './helpers/import-source.js';

let { createFoyerTransport } = await importSource(new URL('../src/api/homegraph.js', import.meta.url));
import { GOOGLE_HOME_FOYER_PREFIX, GOOGLE_HOME_FOYER_ENDPOINTS, GOOGLE_HOME_REFERER, GOOGLE_HOME_USER_AGENT } from '../src/consts.js';

for (let fieldTest of [false, true]) {
  test('Foyer lookup and signalling send browser headers: fieldTest=' + fieldTest, async (context) => {
    let requests = [];
    let hosts = [];
    let sessions = [];
    context.mock.method(http2, 'connect', (host) => {
      hosts.push(host);
      let session = new EventEmitter();
      sessions.push(session);
      session.ping = () => {};
      session.destroy = () => {
        session.destroyed = true;
        session.emit('close');
      };
      session.request = (headers) => {
        requests.push(headers);
        let request = new EventEmitter();
        request.cork = request.uncork = request.write = () => {};
        request.close = request.destroy = () => {
          request.closed = true;
          request.emit('close');
        };
        request.end = () =>
          queueMicrotask(() => {
            request.emit('response', { ':status': 200, 'content-type': 'application/grpc' });
            request.emit('trailers', { 'grpc-status': '0' });
            request.close();
          });
        return request;
      };
      return session;
    });
    let transport = createFoyerTransport({ uuid: 'ACCOUNT_FIXTURE_HEADERS', fieldTest, getAuthHeader: () => 'Bearer fabricated-oauth' });
    context.after(() => transport.release());
    await transport.command(GOOGLE_HOME_FOYER_PREFIX, 'StructuresService', 'GetHomeGraph', {});
    let result = await transport.command(GOOGLE_HOME_FOYER_PREFIX, 'CameraService', 'JoinStream', {});
    assert.equal(result.status, 0);
    assert.deepEqual(hosts, [fieldTest === true ? GOOGLE_HOME_FOYER_ENDPOINTS.FIELD_TEST : GOOGLE_HOME_FOYER_ENDPOINTS.PRODUCTION]);
    assert.equal(requests.length, 2);
    assert.equal(requests[0][':path'].endsWith('/GetHomeGraph'), true);
    assert.equal(requests[1][':path'].endsWith('/JoinStream'), true);
    for (let headers of requests) {
      assert.equal(headers.referer, 'https://home.google.com');
      assert.equal(headers.referer, GOOGLE_HOME_REFERER);
      assert.equal(headers.origin, GOOGLE_HOME_REFERER);
      assert.equal(headers.origin, headers.referer);
      assert.equal(headers['user-agent'], GOOGLE_HOME_USER_AGENT);
      assert.match(headers['user-agent'], /Version\/27\.2 Safari\/605\.1\.15$/);
      assert.equal(headers.authorization, 'Bearer fabricated-oauth');
      assert.equal(Buffer.from(headers['foyer-gha-environment'], 'base64').toString('hex'), '0801120b1209342e34312e32382e31');
    }
    let second = createFoyerTransport({ uuid: 'ACCOUNT_FIXTURE_HEADERS', fieldTest, getAuthHeader: () => 'Bearer fabricated-oauth' });
    let other = createFoyerTransport({ uuid: 'ANOTHER_ACCOUNT', fieldTest, getAuthHeader: () => 'Bearer other-account-oauth' });
    context.after(() => {
      second.release();
      other.release();
    });
    assert.notEqual(second, transport);
    await second.command(GOOGLE_HOME_FOYER_PREFIX, 'CameraService', 'JoinStream', {});
    assert.equal(sessions.length, 1, 'camera and lookup clients share the account connection');
    transport.release();
    assert.notEqual(sessions[0].destroyed, true, 'one camera cannot close another reference');
    await other.command(GOOGLE_HOME_FOYER_PREFIX, 'CameraService', 'JoinStream', {});
    assert.equal(sessions.length, 2, 'another account has an independent connection');
    second.release();
    assert.equal(sessions[0].destroyed, true);
    assert.notEqual(sessions[1].destroyed, true);
  });
}
