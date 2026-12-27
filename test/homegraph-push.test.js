// Verify the private push pipeline: account wiring, registration and MCS receiver lifecycle.
// Fixture setup remains local to the contract it supports.
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { importSource } from './helpers/import-source.js';
import { getProtoRoot } from '../src/protobuf.js';
import { Buffer } from 'node:buffer';
import { DATA_SOURCE } from '../src/consts.js';

// homegraph push fixtures and contracts.
{
  // Fabricated MCS peers exercise account ownership, bounded framing and lifecycle.

  let boundary =
    'data:text/javascript,' +
    encodeURIComponent('export const runtime = {}; export default {connect(options) { return runtime.connect(options); }}');
  let timers =
    'data:text/javascript,' +
    encodeURIComponent(
      'import timers from "node:timers"; ' +
        'export function setTimeout(...args) { return timers.setTimeout(...args); } ' +
        'export function clearTimeout(...args) { return timers.clearTimeout(...args); }',
    );
  let { runtime } = await import(boundary);
  let promiseTimers =
    'data:text/javascript,' +
    encodeURIComponent(
      'import timers from "node:timers/promises"; export function setTimeout(...args) { return timers.setTimeout(...args); }',
    );
  let location = new URL('../src/api/homegraphpush.js', import.meta.url);
  let source = (await readFile(location, 'utf8'))
    .replace('from \'node:tls\'', 'from ' + JSON.stringify(boundary))
    .replace('from \'node:timers\'', 'from ' + JSON.stringify(timers))
    .replace('from \'node:timers/promises\'', 'from ' + JSON.stringify(promiseTimers));
  let { default: GoogleHomePush } = await importSource(location, source);
  let mcs = getProtoRoot(fileURLToPath(new URL('../src/protobuf/googlehome/mcs.proto', import.meta.url)));
  let foyer = getProtoRoot(fileURLToPath(new URL('../src/protobuf/googlehome/foyer.proto', import.meta.url)));
  let credentials = { uuid: 'account', androidId: '18446744073709551614', securityToken: '18446744073709551613' };
  let state = {
    uuid: { value: 'device' },
    category: [
      {
        name: 'temperatureSetting',
        traits: [
          { name: 'mode', value: { text: 'cool' } },
          { name: 'setpoint', value: { number: 24.5 } },
        ],
      },
    ],
  };
  let settle = async () => {
    for (let n = 0; n < 5; n++) {
      await setImmediate();
    }
  };
  function frame(tag, name, value = {}, version = false) {
    let type = mcs.lookupType('mcs_proto.' + name);
    return Buffer.concat([Buffer.from(version === true ? [40, tag] : [tag]), type.encodeDelimited(type.fromObject(value)).finish()]);
  }
  function push(value = state, overrides = {}) {
    let type = foyer.lookupType('google.internal.home.foyer.v1.RealtimeMessage');
    return frame(8, 'DataMessageStanza', {
      from: '498579633514',
      category: 'com.google.android.apps.chromecast.app',
      appData: [
        {
          key: 'gcm_realtime_message_proto',
          value: Buffer.from(
            type
              .encode(
                type.fromObject({
                  event: value.thermostatStatus === undefined ? { deviceState: value } : { thermostatState: value.thermostatStatus },
                }),
              )
              .finish(),
          ).toString('base64'),
        },
      ],
      ...overrides,
    });
  }
  function setup(context, options = {}) {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let flow = { sockets: [], data: [], refreshes: [], logs: [] };
    runtime.connect = (options) => {
      let socket = new EventEmitter();
      socket.options = options;
      socket.write = context.mock.fn();
      socket.destroy = context.mock.fn(() => socket.emit('close'));
      socket.setKeepAlive = context.mock.fn();
      flow.sockets.push(socket);
      return socket;
    };
    flow.transport = { command: context.mock.fn(async () => ({ status: 0, data: [{}] })), release: context.mock.fn() };
    flow.client = new GoogleHomePush({
      uuid: 'account',
      transport: flow.transport,
      register: async () => credentials,
      onData: (value, current) => flow.data.push({ value, current }),
      onRefresh: (current) => flow.refreshes.push(current),
      log: { debug: (message) => flow.logs.push(message) },
      ...options,
    });
    context.after(() => flow.client.disconnect());
    flow.start = async (ids = ['device']) => {
      let pending = flow.client.connect(ids);
      await settle();
      let socket = flow.sockets.at(-1);
      socket.emit('secureConnect');
      socket.emit('data', frame(3, 'LoginResponse', { id: 'fixture' }, true));
      await pending;
      return socket;
    };
    return flow;
  }

  test('push enrolls its own receiver before MCS login without an account callback', async (t) => {
    let requests = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
      requests.push(url);
      if (url.endsWith('/installations') === true) {
        return Response.json({ refreshToken: 'fixture-fis-refresh', authToken: { token: 'fixture-fis', expiresIn: '3600s' } });
      }
      if (url.endsWith('/checkin') === true) {
        let bytes = Buffer.alloc(18);
        bytes[0] = 57;
        bytes.writeBigUInt64LE(BigInt(credentials.androidId), 1);
        bytes[9] = 65;
        bytes.writeBigUInt64LE(BigInt(credentials.securityToken), 10);
        return new Response(bytes);
      }
      return new Response(url.endsWith('/register3') === true ? 'token=fixture-gcm-token' : '');
    });
    let flow = setup(t, {
      register: undefined,
      account: { name: 'Fixture', refreshToken: 'fixture-sso', oauth2: 'fixture-oauth', authorised: true },
    });
    let socket = await flow.start();
    assert.equal(requests.length, 4);
    assert.equal(requests.at(-1), 'https://notifications-pa.googleapis.com/v1/storetarget');
    socket.emit('data', push());
    await settle();
    assert.equal(flow.data.length, 1);
    // Replacing the subscription reuses this receiver's in-memory enrollment.
    await flow.start();
    assert.equal(requests.length, 5);
    assert.equal(socket.destroy.mock.callCount(), 1);
  });

  test('push uses native Foyer subscription and secure MCS; scalar shape matches GetTraits', async (t) => {
    let flow = setup(t);
    let socket = await flow.start();
    assert.deepEqual(socket.options, { host: 'mtalk.google.com', port: 5228, servername: 'mtalk.google.com', rejectUnauthorized: true });
    let login = mcs.lookupType('mcs_proto.LoginRequest').decodeDelimited(socket.write.mock.calls[0].arguments[0].subarray(2));
    assert.equal(login.user, credentials.androidId);
    assert.equal(login.authToken, credentials.securityToken);
    assert.equal(login.deviceId, 'android-fffffffffffffffe');
    let call = flow.transport.command.mock.calls[0].arguments;
    assert.equal(call[1], 'UsersService');
    assert.equal(call[2], 'AppSubscriptionUpdate');
    assert.deepEqual(call[3].subscriptionEntities.deviceWithTraitsArray, [{ hgsDeviceId: 'device' }]);
    // Resolve and encode the actual schema used by GrpcTransport, not just a mock name.
    let method = foyer.lookupService('google.internal.home.foyer.v1.UsersService').methods.AppSubscriptionUpdate;
    method.resolve();
    assert.equal(
      method.resolvedRequestType.decode(method.resolvedRequestType.encode(method.resolvedRequestType.fromObject(call[3])).finish()).ttl
        .seconds,
      120,
    );
    // Independently assembled wire fixture: request field 3 -> entities field 1.
    let homeRequest = method.resolvedRequestType.decode(Buffer.from('1a060a04686f6d65', 'hex'));
    assert.equal(homeRequest.subscriptionEntities.structureId, 'home');
    socket.emit('data', push());
    await settle();
    assert.equal(flow.data[0].value.category[0].traits[0].value.text, 'cool');
    assert.equal(flow.data[0].value.category[0].traits[1].value.number, 24.5);
    assert.equal(flow.data[0].current(), true);
    assert.equal(socket.write.mock.calls.at(-1).arguments[0][0], 7);
    t.mock.timers.tick(90000);
    await settle();
    assert.equal(flow.transport.command.mock.callCount(), 2);
    flow.client.disconnect();
    assert.equal(flow.data[0].current(), false);
    assert.equal(flow.transport.release.mock.callCount(), 0);
  });

  test('typed thermostat MCS events share the queue, subscription ownership and retirement checks', async (t) => {
    let flow = setup(t);
    let socket = await flow.start();
    let status = { deviceId: 'device', mode: 2, coolSetpointC: { value: 25.5 }, ambientHumidityPercent: { value: 55 } };
    socket.emit('data', push({ thermostatStatus: status }));
    socket.emit('data', push({ thermostatStatus: { deviceId: 'foreign', mode: 1 } }));
    socket.emit('data', push({ thermostatStatus: { mode: 1 } }));
    await settle();
    assert.equal(flow.data.length, 1);
    assert.deepEqual(flow.data[0].value, { thermostatStatus: status });
    assert.equal(flow.data[0].current(), true);
    assert.equal(flow.transport.command.mock.callCount(), 1, 'typed delivery does not issue status reads');
    flow.client.disconnect();
    assert.equal(flow.data[0].current(), false);
    socket.emit('data', push({ thermostatStatus: status }));
    await settle();
    assert.equal(flow.data.length, 1);
  });

  test('fragmented frames, empty chunks and multi-byte lengths wait for complete payloads', async (t) => {
    let flow = setup(t);
    let pending = flow.client.connect(['device']);
    await settle();
    let socket = flow.sockets[0];
    socket.emit('data', Buffer.alloc(0));
    let login = frame(3, 'LoginResponse', { id: 'fixture' }, true);
    for (let byte of login) {
      socket.emit('data', Buffer.from([byte]));
    }
    await pending;
    let message = push({ ...state, category: [{ name: 'x'.repeat(200), traits: [] }] });
    for (let byte of message) {
      socket.emit('data', Buffer.from([byte]));
    }
    await settle();
    assert.equal(flow.data.length, 1);
    socket.emit('data', frame(0, 'HeartbeatPing'));
    assert.equal(socket.write.mock.calls.at(-1).arguments[0][0], 1);
  });

  test('optional notification diagnostics retain field numbers without payload values or foreign senders', async (t) => {
    let summaries = [];
    let flow = setup(t, { onNotification: (summary) => summaries.push(summary) });
    let socket = await flow.start();
    socket.emit('data', push(state));
    socket.emit('data', push(state, { from: 'foreign' }));
    socket.emit(
      'data',
      push(state, { appData: [{ key: 'gcm_realtime_message_proto', value: Buffer.from('0a046202087b', 'hex').toString('base64') }] }),
    );
    socket.emit(
      'data',
      push(state, {
        appData: [
          { key: 'casp', value: 'FABRICATED_PRIVATE_NOTIFICATION' },
          { key: 'FABRICATED_PRIVATE_KEY', value: 'FABRICATED_SECRET' },
        ],
      }),
    );
    socket.emit('data', push(state, { appData: [{ key: 'gcm_notification_proto', value: 'FABRICATED_PRIVATE_NOTIFICATION' }] }));
    await settle();
    assert.deepEqual(summaries, [
      {
        payloadKinds: ['gcm_realtime_message_proto'],
        unknownPayloadKeys: 0,
        eventFields: [2],
      },
      {
        payloadKinds: ['gcm_realtime_message_proto'],
        unknownPayloadKeys: 0,
        eventFields: [12],
      },
      { payloadKinds: ['casp'], unknownPayloadKeys: 1, eventFields: [] },
      {
        payloadKinds: ['gcm_notification_proto'],
        unknownPayloadKeys: 0,
        eventFields: [],
      },
    ]);
    assert.equal(JSON.stringify(summaries).includes('FABRICATED_'), false);
    assert.equal(flow.data.length, 1);
  });

  test('failing diagnostic consumers cannot interrupt normal push delivery', async (t) => {
    let flow = setup(t, {
      onNotification: () => {
        throw new Error('FABRICATED_PRIVATE_ERROR');
      },
    });
    let socket = await flow.start();
    socket.emit('data', push(state));
    await settle();
    assert.equal(flow.data.length, 1);
    assert.equal(socket.destroy.mock.callCount(), 0);
    assert.equal(JSON.stringify(flow.logs).includes('FABRICATED_PRIVATE_ERROR'), false);
  });

  test('repeated invalidations share one queued marker while state transitions remain ordered', async (t) => {
    let blocked = false;
    let resolve = undefined;
    let refreshes = 0;
    let flow = setup(t, {
      onRefresh: () => {
        refreshes++;
        if (blocked === true) {
          return new Promise((done) => {
            resolve = done;
          });
        }
      },
    });
    let socket = await flow.start();
    blocked = true;
    let invalidation = () =>
      socket.emit(
        'data',
        push(state, { appData: [{ key: 'gcm_realtime_message_proto', value: Buffer.from('0a021a00', 'hex').toString('base64') }] }),
      );
    for (let index = 0; index < 100; index++) {
      invalidation();
    }
    for (let mode of ['heat', 'off', 'cool']) {
      socket.emit(
        'data',
        push({ ...state, category: [{ name: 'temperatureSetting', traits: [{ name: 'mode', value: { text: mode } }] }] }),
      );
    }
    assert.equal(refreshes, 2, 'startup plus one blocked callback');
    assert.equal(socket.destroy.mock.callCount(), 0);
    blocked = false;
    resolve();
    await settle();
    assert.equal(refreshes, 3, 'one retained invalidation follows the in-flight callback');
    assert.deepEqual(
      flow.data.map((entry) => entry.value.category[0].traits[0].value.text),
      ['heat', 'off', 'cool'],
    );
  });

  test('receiver filters foreign senders, packages and devices; handles invalidations and alternate state field', async (t) => {
    let flow = setup(t);
    let socket = await flow.start();
    socket.emit('data', push(state, { from: 'foreign' }));
    socket.emit('data', push(state, { category: 'foreign' }));
    socket.emit('data', push({ ...state, uuid: { value: 'foreign' } }));
    socket.emit('data', push(state, { appData: [] }));
    let type = foyer.lookupType('google.internal.home.foyer.v1.RealtimeMessage');
    let notify = (event) =>
      socket.emit(
        'data',
        push(state, {
          appData: [
            { key: 'gcm_realtime_message_proto', value: Buffer.from(type.encode(type.fromObject({ event })).finish()).toString('base64') },
          ],
        }),
      );
    notify({ deviceStateUpdatedEvent: state });
    notify({ refreshHomeGraph: Buffer.from([8, 1]) });
    socket.emit('data', push(state, { appData: [{ key: 'gcm_realtime_message_proto', value: '' }] }));
    await settle();
    assert.equal(flow.data.length, 1);
    assert.equal(flow.refreshes.length, 2);
  });

  test('reconnect retires stale sockets and retries failed registrations with bounded backoff', async (t) => {
    let calls = 0;
    let flow = setup(t, {
      register: async () => {
        calls++;
        if (calls > 1 && calls < 6) {
          throw new Error('secret-token');
        }
        return credentials;
      },
    });
    let socket = await flow.start();
    socket.emit('error', new Error('secret-token'));
    await settle();
    assert.equal(socket.destroy.mock.callCount(), 1);
    for (let delay of [5000, 10000, 20000, 40000]) {
      t.mock.timers.tick(delay);
      await settle();
    }
    t.mock.timers.tick(60000);
    await settle();
    let replacement = flow.sockets.at(-1);
    assert.notEqual(replacement, socket);
    socket.emit('secureConnect');
    socket.emit('data', push());
    socket.emit('error', new Error('stale'));
    socket.emit('close');
    replacement.emit('secureConnect');
    replacement.emit('data', frame(3, 'LoginResponse', { id: '' }, true));
    await settle();
    replacement.emit('data', push());
    await settle();
    assert.equal(flow.data.length, 1);
    assert.equal(flow.refreshes.length, 2);
    assert.equal(
      flow.logs.some((line) => line.includes('secret')),
      false,
    );
    flow.client.disconnect();
    t.mock.timers.tick(600000);
    await settle();
    assert.equal(flow.sockets.length, 2);
  });

  test('heartbeat requires an acknowledgement and reconnects on timeout', async (t) => {
    let flow = setup(t);
    let socket = await flow.start();
    t.mock.timers.tick(90000);
    await settle();
    t.mock.timers.tick(60000);
    await settle();
    assert.equal(socket.write.mock.calls.at(-1).arguments[0][0], 0);
    socket.emit('data', frame(1, 'HeartbeatAck'));
    t.mock.timers.tick(30000);
    await settle();
    assert.equal(socket.destroy.mock.callCount(), 0);
    t.mock.timers.tick(120000);
    await settle();
    t.mock.timers.tick(30000);
    await settle();
    assert.equal(socket.destroy.mock.callCount(), 1);
  });

  for (let [name, bytes] of [
    ['version', Buffer.from([1])],
    ['oversized frame', Buffer.from([40, 8, 255, 255, 255, 127])],
    ['oversized buffer', Buffer.alloc(2 * 1024 * 1024 + 1)],
    ['invalid varint', Buffer.from([40, 8, 128, 128, 128, 128, 128])],
    ['login error', frame(3, 'LoginResponse', { id: '', error: { code: 7, message: 'secret' } }, true)],
  ]) {
    test('rejects ' + name + ' without leaking private errors', async (t) => {
      let flow = setup(t);
      let pending = flow.client.connect(['device']);
      let rejected = assert.rejects(pending, /^Error: Google Home push connection failed$/);
      await settle();
      flow.sockets[0].emit('data', bytes);
      await rejected;
      t.mock.timers.tick(60000);
      await settle();
      assert.equal(flow.sockets.length, 2, 'startup failure retries inside the receiver');
      flow.client.disconnect();
      t.mock.timers.tick(60000);
      await settle();
      assert.equal(flow.sockets.length, 2);
    });
  }

  test('login timeout and explicit stop reject pending connection and abort registration', async (t) => {
    let signal = undefined;
    let flow = setup(t, {
      register: async (value) => {
        signal = value;
        return credentials;
      },
    });
    let pending = flow.client.connect(['device']);
    let rejected = assert.rejects(pending, /connection failed/);
    await settle();
    t.mock.timers.tick(20000);
    await rejected;
    assert.equal(signal.aborted, true);
    pending = flow.client.connect(['device']);
    rejected = assert.rejects(pending, /connection failed/);
    await settle();
    flow.client.disconnect();
    await rejected;
  });

  test('superseded registration cannot open a socket or stop a newer connection', async (t) => {
    let complete = undefined;
    let count = 0;
    let flow = setup(t, {
      register: async () => {
        if (count++ === 0) {
          return new Promise((resolve) => {
            complete = resolve;
          });
        }
        return credentials;
      },
    });
    let pending = flow.client.connect(['device']);
    let rejected = assert.rejects(pending, /connection failed/);
    await settle();
    await flow.start();
    complete(credentials);
    await rejected;
    flow.sockets[0].emit('data', push());
    await settle();
    assert.equal(flow.data.length, 1);
  });

  for (let value of [
    undefined,
    { ...credentials, uuid: 'other' },
    { ...credentials, androidId: 123 },
    { ...credentials, securityToken: '18446744073709551616' },
    { ...credentials, androidId: '0' },
  ]) {
    test('rejects invalid or foreign registration before networking: ' + JSON.stringify(value), async (t) => {
      let flow = setup(t, { register: async () => value });
      await assert.rejects(flow.client.connect(['device']), /connection failed/);
      assert.equal(flow.sockets.length, 0);
    });
  }
  for (let ids of [null, [], [''], [1], ['x'.repeat(257)], Array(501).fill('device')]) {
    test(
      'rejects invalid target lists: ' +
        (Array.isArray(ids) === true ? 'length=' + ids.length + ' first=' + inspect(ids[0]).slice(0, 25) : inspect(ids)),
      async (t) => {
        let flow = setup(t);
        await assert.rejects(flow.client.connect(ids), /discovered device IDs/);
      },
    );
  }

  test('initial subscription failure is sanitized and closes the failed socket', async (t) => {
    let flow = setup(t);
    flow.transport.command.mock.mockImplementation(async () => ({ status: 7, message: 'secret' }));
    await assert.rejects(flow.start(), /connection failed/);
    assert.equal(flow.sockets[0].destroy.mock.callCount(), 1);
    assert.equal(flow.logs.includes('Google Home push startup failed; retrying'), true);
    assert.equal(flow.logs.includes('Google Home push disconnected; reconnecting'), false);
  });

  test('only an established push receiver reports a disconnect', async (t) => {
    let flow = setup(t);
    let socket = await flow.start();
    socket.emit('close');
    assert.equal(flow.logs.includes('Google Home push disconnected; reconnecting'), true);
    assert.equal(flow.logs.includes('Google Home push startup failed; retrying'), false);
  });

  test('subscription replies from a stopped connection are ignored', async (t) => {
    let finish = undefined;
    let flow = setup(t);
    flow.transport.command.mock.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    let pending = flow.start();
    await settle();
    let rejected = assert.rejects(pending, /connection failed/);
    flow.client.disconnect();
    finish({ status: 0, data: [{ initialDeviceStatesArray: [state] }] });
    await rejected;
    assert.equal(flow.data.length, 0);
    assert.equal(flow.refreshes.length, 0);
  });

  test('initial subscription states use the same delivery and account filter', async (t) => {
    let flow = setup(t);
    flow.transport.command.mock.mockImplementation(async () => ({ status: 0, data: [{ initialDeviceStatesArray: [state] }] }));
    await flow.start();
    await settle();
    assert.equal(flow.data.length, 1);
    flow.transport.command.mock.mockImplementation(async () => {
      throw new Error('secret');
    });
    t.mock.timers.tick(90000);
    await settle();
    assert.equal(flow.sockets[0].destroy.mock.callCount(), 1);
  });

  for (let tag of [3, 4, 10]) {
    test('duplicate login or server termination triggers reconnect: ' + tag, async (t) => {
      let flow = setup(t);
      let socket = await flow.start();
      socket.emit('data', tag === 3 ? frame(3, 'LoginResponse', { id: '' }) : Buffer.from([tag, 0]));
      assert.equal(socket.destroy.mock.callCount(), 1);
    });
  }

  test('consumer rejection and queue overflow request recovery without unbounded delivery', async (t) => {
    let finish = undefined;
    let flow = setup(t, {
      onData: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    let socket = await flow.start();
    socket.emit('data', Buffer.concat(Array.from({ length: 66 }, () => push())));
    assert.equal(socket.destroy.mock.callCount(), 1);
    finish();
    await settle();
    flow.client.disconnect();
    t.mock.timers.reset();
    flow = setup(t, {
      onData: async () => {
        throw new Error('private');
      },
    });
    socket = await flow.start();
    socket.emit('data', push());
    await settle();
    assert.equal(socket.destroy.mock.callCount(), 1);
  });

  test('socket write exceptions and blocked output reconnect safely', async (t) => {
    let flow = setup(t);
    let socket = await flow.start();
    socket.write.mock.mockImplementation(() => {
      throw new Error('private');
    });
    socket.emit('data', frame(0, 'HeartbeatPing'));
    assert.equal(socket.destroy.mock.callCount(), 1);
    flow.client.disconnect();
    t.mock.timers.reset();
    flow = setup(t);
    socket = await flow.start();
    socket.writableLength = 1024 * 1024 + 1;
    t.mock.timers.tick(150000);
    await settle();
    assert.equal(socket.destroy.mock.callCount(), 1);
  });

  test('consumer refusal triggers recovery and missing optional callbacks are supported', async (t) => {
    let flow = setup(t, { onData: () => false });
    let socket = await flow.start();
    socket.emit('data', push());
    await settle();
    assert.equal(socket.destroy.mock.callCount(), 1);
    flow.client.disconnect();
    t.mock.timers.reset();
    flow = setup(t, { onRefresh: undefined, onData: undefined, log: undefined });
    socket = await flow.start();
    socket.emit('data', push());
    await settle();
    assert.equal(socket.destroy.mock.callCount(), 0);
  });

  test('reference wire fixture decodes text, temperature and boolean without the extracted codec', () => {
    // Fabricated device/state, encoded independently using the recovered wire schema.
    let bytes = Buffer.from(
      '0a5712550a080a0664657669636512490a1274656d706572617475726553657474696e67' +
        '120e0a046d6f646512061a04636f6f6c12150a08736574706f696e741209110000000000803840120c0a066f6e6c696e6512022001',
      'hex',
    );
    let result = foyer.lookupType('google.internal.home.foyer.v1.RealtimeMessage').decode(bytes).event.deviceState;
    assert.equal(result.uuid.value, 'device');
    assert.equal(result.category[0].traits[0].value.text, 'cool');
    assert.equal(result.category[0].traits[1].value.number, 24.5);
    assert.equal(result.category[0].traits[2].value.boolean, true);
  });

  test('receiver reports delivery health and ignores unrelated event envelopes', async (t) => {
    let health = [];
    let flow = setup(t, { onStatus: (ready) => health.push(ready) });
    let socket = await flow.start();
    assert.deepEqual(health, [true]);
    let type = foyer.lookupType('google.internal.home.foyer.v1.RealtimeMessage');
    let event = (value) =>
      socket.emit(
        'data',
        push(state, {
          appData: [
            {
              key: 'gcm_realtime_message_proto',
              value: Buffer.from(type.encode(type.fromObject({ event: value })).finish()).toString('base64'),
            },
          ],
        }),
      );
    // Unsupported event fields must not be mistaken for generic trait changes.
    for (let hex of ['0a046202087b', '0a023a00']) {
      socket.emit(
        'data',
        push(state, { appData: [{ key: 'gcm_realtime_message_proto', value: Buffer.from(hex, 'hex').toString('base64') }] }),
      );
    }
    await settle();
    assert.equal(flow.refreshes.length, 1);
    // Unknown envelopes preserve delivery health without emitting device state.
    assert.equal(flow.data.length, 0);
    event({ refreshDeviceState: Buffer.from([8, 1]) });
    await settle();
    assert.equal(flow.refreshes.length, 2);
    // An explicitly present empty invalidation differs from an absent bytes field.
    socket.emit(
      'data',
      push(state, { appData: [{ key: 'gcm_realtime_message_proto', value: Buffer.from('0a021a00', 'hex').toString('base64') }] }),
    );
    await settle();
    assert.equal(flow.refreshes.length, 3);
    socket.emit('error', new Error('private'));
    assert.deepEqual(health, [true, false]);
    flow.client.disconnect();
  });

  test('socket closure during initial subscription rejects startup and preserves receiver recovery', async (context) => {
    let statuses = [];
    let flow = setup(context, { onStatus: (ready) => statuses.push(ready) });
    let reply = Promise.withResolvers();
    flow.transport.command.mock.mockImplementationOnce(() => reply.promise);
    let pending = flow.start();
    let rejected = assert.rejects(pending, /^Error: Google Home push connection failed$/);
    await settle();
    flow.sockets[0].emit('close');
    reply.resolve({ status: 0, data: [{ initialDeviceStatesArray: [state] }] });
    await rejected;
    assert.deepEqual(statuses, [false]);
    assert.equal(flow.data.length, 0);
    assert.equal(flow.refreshes.length, 0);
    let socket = await flow.start();
    socket.emit('data', push());
    await settle();
    assert.equal(flow.data.length, 1);
    assert.deepEqual(statuses, [false, false, true]);
  });

  test('a late subscription cannot report successful startup or disconnect its replacement', async (context) => {
    let flow = setup(context);
    let reply = Promise.withResolvers();
    flow.transport.command.mock.mockImplementationOnce(() => reply.promise);
    let first = flow.start();
    let rejected = assert.rejects(first, /connection failed/);
    await settle();
    let replacement = await flow.start();
    reply.resolve({ status: 0, data: [{ initialDeviceStatesArray: [state] }] });
    await rejected;
    assert.equal(replacement.destroy.mock.callCount(), 0);
    assert.equal(flow.data.length, 0);
    replacement.emit('data', push());
    await settle();
    assert.equal(flow.data.length, 1);
    assert.equal(flow.data[0].current(), true);
  });

  test('complete incoming frames avoid concatenation; fragmented frames still join their pending bytes', async (context) => {
    let flow = setup(context);
    let socket = await flow.start();
    let ack = frame(1, 'HeartbeatAck');
    let concat = context.mock.method(Buffer, 'concat');
    socket.emit('data', ack);
    assert.equal(concat.mock.callCount(), 0);
    socket.emit('data', ack.subarray(0, 1));
    assert.equal(concat.mock.callCount(), 0);
    socket.emit('data', ack.subarray(1));
    assert.equal(concat.mock.callCount(), 1);
    socket.emit('data', ack);
    assert.equal(concat.mock.callCount(), 1);
    assert.equal(socket.destroy.mock.callCount(), 0);
  });

  test('initial registration failure retries in the same receiver with bounded backoff and cancels on stop', async (t) => {
    let attempts = 0;
    let flow = setup(t, {
      register: async () => {
        attempts += 1;
        if (attempts <= 2) {
          throw new Error('fixture-private-registration');
        }
        return credentials;
      },
    });
    await assert.rejects(flow.client.connect(['device']), /connection failed/);
    assert.equal(attempts, 1);
    t.mock.timers.tick(4999);
    await settle();
    assert.equal(attempts, 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(attempts, 2);
    t.mock.timers.tick(9999);
    await settle();
    assert.equal(attempts, 2);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(attempts, 3);
    assert.equal(flow.sockets.length, 1);
    let socket = flow.sockets[0];
    socket.emit('secureConnect');
    socket.emit('data', frame(3, 'LoginResponse', {}, true));
    await settle();
    socket.emit('data', push());
    await settle();
    assert.equal(flow.data.length, 1);
    flow.client.disconnect();
    t.mock.timers.tick(60000);
    await settle();
    assert.equal(attempts, 3);
    assert.equal(socket.destroy.mock.callCount(), 1);
  });
}

// homegraph registration fixtures and contracts.
{
  // Verify account-bound push registration, in-memory reuse and exact 64-bit
  // credentials using fabricated network replies; no Google endpoints are contacted.

  let { default: Registration } = await importSource(new URL('../src/api/homegraphpush.js', import.meta.url));
  let proto = getProtoRoot(fileURLToPath(new URL('../src/protobuf/googlehome/push.proto', import.meta.url)));
  let checkinBytes = Buffer.alloc(18);
  checkinBytes[0] = 57;
  checkinBytes.writeBigUInt64LE(18446744073709551614n, 1);
  checkinBytes[9] = 65;
  checkinBytes.writeBigUInt64LE(18446744073709551613n, 10);
  let checkin = { androidId: '18446744073709551614', securityToken: '18446744073709551613' };
  let install = { refreshToken: 'fixture-fis-refresh', authToken: { token: 'fixture-fis-token', expiresIn: '3600s' } };

  async function setup(t) {
    let account = { name: 'Fixture', refreshToken: 'fixture-sso-secret', authorised: true, oauth2: 'fixture-oauth' };
    let requests = [];
    let flow = { account, requests };
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      requests.push({ url, options });
      if (flow.respond !== undefined) {
        let response = await flow.respond(url, options);
        if (response !== undefined) {
          return response;
        }
      }
      if (url.endsWith('/installations') === true) {
        return Response.json(install);
      }
      if (url.endsWith('/authTokens:generate') === true) {
        return Response.json(install.authToken);
      }
      if (url.endsWith('/checkin') === true) {
        return new Response(checkinBytes);
      }
      if (url.endsWith('/register3') === true) {
        return new Response('token=fixture-gcm-token');
      }
      assert.equal(url, 'https://notifications-pa.googleapis.com/v1/storetarget');
      return new Response(null, { status: 204 });
    });
    flow.options = { uuid: 'account', account };
    flow.registration = new Registration(flow.options);
    flow.signal = new AbortController().signal;
    return flow;
  }

  test('registration installs once, preserves uint64 identities, and rebinds after OAuth refresh', async (t) => {
    let flow = await setup(t);
    assert.deepEqual(await flow.registration.register(flow.signal), { uuid: 'account', ...checkin });
    assert.equal(flow.requests.length, 4);
    assert.deepEqual(
      flow.requests.map((request) => new URL(request.url).pathname.split('/').at(-1)),
      ['checkin', 'installations', 'register3', 'storetarget'],
    );
    let request = proto.lookupType('homebridge.nest.push.CheckinRequest').decode(flow.requests[0].options.body);
    assert.equal(Object.hasOwn(request, 'fragment'), true, 'version 3 requires the first fragment to be sent, even when zero');
    assert.equal(request.fragment, 0);
    assert.deepEqual(
      proto.lookupType('homebridge.nest.push.CheckinRequest').encode({ fragment: 0 }).finish(),
      Buffer.from('a00100', 'hex'),
      'fixed wire field 20 must distinguish an explicit zero from absence',
    );
    assert.equal(Object.hasOwn(request, 'androidId'), true);
    assert.equal(Object.hasOwn(request, 'userSerialNumber'), true);
    assert.equal(Object.hasOwn(request.checkin, 'lastCheckinMs'), true);
    assert.equal(request.checkin.build.hardware, 'tokay');
    assert.equal(request.checkin.build.model, 'Pixel 9');
    assert.equal(request.checkin.build.sdkVersion, 36);
    assert.equal(request.checkin.build.fingerprint, 'google/tokay/tokay:16/BP2A.250705.008/13578956:user/release-keys');
    assert.equal(request.otaCert.length, 0, 'do not advertise the former Nexus OTA certificate');
    assert.equal(request.version, 3);
    assert.match(JSON.parse(flow.requests[1].options.body).fid, /^[cdef][A-Za-z0-9_-]{21}$/);
    assert.match(
      flow.requests[1].options.headers['User-Agent'],
      /Android 16; en_US; Pixel 9; Build\/BP2A.250705.008; Cronet\/155.0.8059.16/,
    );
    assert.equal(flow.requests[1].options.headers['X-Android-Package'], 'com.google.android.apps.chromecast.app');
    assert.equal(flow.requests[1].options.headers['X-Android-Cert'], '24BB24C05E47E0AEFA68A58A766179D9B613A600');
    assert.equal(JSON.parse(flow.requests[1].options.body).appId, '1:498579633514:android:c533a2ef520ccec9');
    let gcm = new URLSearchParams(flow.requests[2].options.body);
    assert.equal(gcm.get('device'), checkin.androidId);
    assert.equal(flow.requests[2].options.headers.Authorization, 'AidLogin ' + checkin.androidId + ':' + checkin.securityToken);
    let target = flow.requests[3];
    assert.equal(target.options.body.includes(Buffer.from('18feffffffffffffffff01', 'hex')), true, 'uint64 must remain exact');
    assert.equal(target.options.headers.Authorization, 'Bearer fixture-oauth');
    let client = proto.lookupType('homebridge.nest.push.StoreTargetRequest').decode(target.options.body).deviceInfo.deviceAndChannelData;
    assert.equal(client.deviceName, request.checkin.build.model);
    assert.equal(client.fullDeviceName, client.deviceName);
    assert.equal(client.deviceVendor, request.checkin.build.manufacturer);
    assert.equal(client.field7, request.checkin.build.sdkVersion);
    assert.equal(client.field4, '16');
    assert.equal(proto.lookupType('homebridge.nest.push.StoreTargetRequest').decode(target.options.body).deviceInfo.timeZone, 'GMT');
    assert.equal(Object.hasOwn(client, 'countryCode'), false);
    assert.equal(client.field5, 'BP2A.250705.008');
    assert.equal(client.appVersion, '4.41.28.1');
    assert.equal(client.appVersionCode, '30596140');
    assert.equal(gcm.get('X-osv'), String(client.field7));
    assert.equal(gcm.get('X-app_ver_name'), client.appVersion);
    assert.equal(gcm.get('X-app_ver'), client.appVersionCode);
    assert.equal(gcm.get('app_ver'), client.appVersionCode);
    assert.equal(gcm.get('target_ver'), '36');
    assert.equal(gcm.get('X-gmsv'), gcm.get('gcm_ver'));
    assert.equal(gcm.get('gcm_ver'), flow.requests[2].options.headers.gcm_ver);
    assert.equal(gcm.get('X-cliv'), 'fcm-25.1.2_1p');
    assert.equal(gcm.has('X-Firebase-Client'), false, 'no fabricated Android heartbeat telemetry');
    assert.equal(gcm.has('info'), false, 'no opaque identifier copied from another installation');
    assert.equal(JSON.parse(flow.requests[1].options.body).sdkVersion, 'a:19.1.1_1p');
    assert.equal(target.options.headers['User-Agent'], flow.requests[1].options.headers['User-Agent']);
    assert.match(target.options.headers['User-Agent'], new RegExp('/' + client.appVersionCode + ' '));
    assert.equal(flow.requests[2].options.headers['User-Agent'], 'Android-GCM/1.5 (Pixel 9 BP2A.250705.008)');
    for (let { options } of flow.requests) {
      assert.equal(options.redirect, 'error');
    }
    assert.deepEqual(await flow.registration.register(flow.signal), { uuid: 'account', ...checkin });
    assert.equal(flow.requests.length, 5);
    flow.account.oauth2 = 'replacement-oauth';
    assert.deepEqual(await flow.registration.register(flow.signal), { uuid: 'account', ...checkin });
    assert.equal(flow.requests.at(-1).options.headers.Authorization, 'Bearer replacement-oauth');
    let restored = new Registration(flow.options);
    await restored.register(flow.signal);
    assert.equal(flow.requests.length, 10, 'a new receiver repeats enrollment instead of restoring disk state');
    assert.notEqual(JSON.parse(flow.requests[1].options.body).fid, JSON.parse(flow.requests[7].options.body).fid);
  });

  test('same-account replacement receivers reuse private enrollment and rebind with current OAuth', async (t) => {
    let flow = await setup(t);
    let enrollmentState = { uuid: 'account' };
    let first = new Registration({ ...flow.options, enrollmentState });
    assert.deepEqual(await first.register(flow.signal), { uuid: 'account', ...checkin });
    assert.equal(flow.requests.length, 4);
    first.disconnect();
    flow.account.oauth2 = 'replacement-oauth';
    let replacement = new Registration({ ...flow.options, enrollmentState });
    assert.deepEqual(await replacement.register(flow.signal), { uuid: 'account', ...checkin });
    assert.equal(flow.requests.length, 5, 'replacement only binds the existing enrollment to the current account token');
    assert.equal(flow.requests.at(-1).url, 'https://notifications-pa.googleapis.com/v1/storetarget');
    assert.equal(flow.requests.at(-1).options.headers.Authorization, 'Bearer replacement-oauth');
    assert.throws(() => new Registration({ ...flow.options, uuid: 'another-account', enrollmentState }), /belongs to a different account/);
    assert.equal(flow.requests.length, 5);
  });

  test('cancelled enrollment cannot install a late credential into its replacement holder', async (t) => {
    let flow = await setup(t);
    let enrollmentState = { uuid: 'account' };
    let first = new Registration({ ...flow.options, enrollmentState });
    let controller = new AbortController();
    let pending = Promise.withResolvers();
    flow.respond = (url) => (url.endsWith('/installations') === true ? pending.promise : undefined);
    let rejected = assert.rejects(first.register(controller.signal), /registration failed/);
    await setImmediate();
    controller.abort();
    pending.resolve(Response.json(install));
    await rejected;
    assert.equal(enrollmentState.state.fis, undefined);
    assert.deepEqual(enrollmentState.state.checkin, checkin);
    assert.equal(flow.requests.length, 2);
  });

  test('transient phone registration error retries the same enrollment before binding a receiver', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let flow = await setup(t);
    let attempts = 0;
    flow.respond = (url) => {
      if (url.endsWith('/register3') === true && ++attempts === 1) {
        return new Response('Error=PHONE_REGISTRATION_ERROR');
      }
    };
    let pending = flow.registration.register(flow.signal);
    for (let n = 0; n < 8; n++) {
      await setImmediate();
    }
    assert.equal(attempts, 1);
    assert.equal(
      flow.requests.some((request) => request.url.endsWith('/storetarget') === true),
      false,
    );
    t.mock.timers.tick(4999);
    await setImmediate();
    assert.equal(attempts, 1);
    t.mock.timers.tick(1);
    assert.deepEqual(await pending, { uuid: 'account', ...checkin });
    assert.equal(attempts, 2);
    assert.equal(flow.requests.filter((request) => request.url.endsWith('/installations') === true).length, 1);
    assert.equal(flow.requests.filter((request) => request.url.endsWith('/checkin') === true).length, 1);
    let attemptsMade = flow.requests.filter((request) => request.url.endsWith('/register3') === true);
    assert.equal(attemptsMade[0].options.body, attemptsMade[1].options.body);
    assert.equal(flow.requests.at(-1).url, 'https://notifications-pa.googleapis.com/v1/storetarget');
  });

  for (let stopped of ['aborted', 'retired token', 'persistent error']) {
    test('phone registration wait stays bounded and account-scoped: ' + stopped, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let flow = await setup(t);
      let controller = new AbortController();
      flow.respond = (url) => (url.endsWith('/register3') === true ? new Response('Error=PHONE_REGISTRATION_ERROR') : undefined);
      let rejected = assert.rejects(flow.registration.register(controller.signal), /^Error: Google Home push registration failed$/);
      for (let n = 0; n < 8; n++) {
        await setImmediate();
      }
      if (stopped === 'aborted') {
        controller.abort();
      } else if (stopped === 'retired token') {
        flow.account.oauth2 = 'fixture-replacement';
      }
      t.mock.timers.tick(5000);
      await rejected;
      assert.equal(
        flow.requests.filter((request) => request.url.endsWith('/register3') === true).length,
        stopped === 'persistent error' ? 2 : 1,
      );
      assert.equal(
        flow.requests.some((request) => request.url.endsWith('/storetarget') === true),
        false,
      );
      t.mock.timers.tick(60000);
      await setImmediate();
      assert.equal(
        flow.requests.filter((request) => request.url.endsWith('/register3') === true).length,
        stopped === 'persistent error' ? 2 : 1,
      );
    });
  }

  test('expired Firebase installation credentials renew without repeating checkin or GCM enrollment', async (t) => {
    let flow = await setup(t);
    await flow.registration.register(flow.signal);
    let sdkVersion = JSON.parse(flow.requests[1].options.body).sdkVersion;
    let now = Date.now();
    t.mock.method(Date, 'now', () => now + 3600000);
    flow.requests.length = 0;
    await flow.registration.register(flow.signal);
    assert.equal(flow.requests.length, 2);
    assert.equal(flow.requests[0].url.endsWith('/authTokens:generate'), true);
    assert.equal(flow.requests[0].options.headers.Authorization, 'FIS_v2 fixture-fis-refresh');
    assert.equal(JSON.parse(flow.requests[0].options.body).installation.sdkVersion, sdkVersion);
  });

  for (let [stage, status, reset] of [
    ['authTokens:generate', 401, true],
    ['authTokens:generate', 404, true],
    ['authTokens:generate', 403, false],
    ['authTokens:generate', 429, false],
    ['authTokens:generate', 503, false],
    ['storetarget', 401, false],
  ]) {
    test('only rejected Firebase renewals invalidate restored enrollment: ' + stage + ' ' + status, async (t) => {
      let flow = await setup(t);
      let fid = 'c' + 'a'.repeat(21);
      let fisExpires = Date.now() + (stage === 'storetarget' ? 3600000 : -1);
      let state = Registration.restoreEnrollment({ fid, checkin, fis: install, fisExpires, gcmToken: 'fixture-route' });
      let holder = { uuid: 'account', state };
      let changes = [];
      let logs = [];
      let receiver = new Registration({
        ...flow.options,
        enrollmentState: holder,
        onEnrollment: (value) => changes.push(value),
        log: { debug: (...args) => logs.push(args) },
      });
      flow.respond = (url) => url.endsWith('/' + stage) === true ? new Response('private-error', { status }) : undefined;
      await assert.rejects(receiver.register(flow.signal), /^Error: Google Home push registration failed$/);
      assert.equal(holder.state, reset === true ? undefined : state);
      assert.deepEqual(changes, reset === true ? [undefined] : []);
      assert.doesNotMatch(JSON.stringify(logs), /private-error|fixture-|authTokens:generate/);

      flow.respond = undefined;
      flow.requests.length = 0;
      await receiver.register(flow.signal);
      let expected = stage === 'storetarget' ? ['storetarget'] : ['authTokens:generate', 'storetarget'];
      assert.deepEqual(
        flow.requests.map(({ url }) => url.split('/').at(-1)),
        reset === true ? ['checkin', 'installations', 'register3', 'storetarget'] : expected,
      );
      assert.equal(holder.state.fid !== fid, reset);
    });
  }

  test('a late Firebase rejection cannot clear enrollment after account token replacement', async (t) => {
    let flow = await setup(t);
    let state = { fid: 'c' + 'a'.repeat(21), checkin, fis: install, fisExpires: Date.now() - 1 };
    let holder = { uuid: 'account', state };
    let changed = t.mock.fn();
    let receiver = new Registration({ ...flow.options, enrollmentState: holder, onEnrollment: changed });
    flow.respond = () => {
      flow.account.oauth2 = 'replacement-oauth';
      return new Response('private-error', { status: 401 });
    };
    await assert.rejects(receiver.register(flow.signal), /registration failed/);
    assert.equal(holder.state, state);
    assert.equal(changed.mock.callCount(), 0);
  });

  for (let stage of ['installations', 'checkin', 'register3', 'storetarget']) {
    test('registration failures are private and retryable by the push owner: ' + stage, async (t) => {
      let flow = await setup(t);
      flow.respond = (url) =>
        url.endsWith('/' + stage) === true ? new Response('fixture-private-response-secret', { status: 403 }) : undefined;
      await assert.rejects(flow.registration.register(flow.signal), /^Error: Google Home push registration failed$/);
      flow.respond = undefined;
      assert.deepEqual(await flow.registration.register(flow.signal), { uuid: 'account', ...checkin });
    });
  }

  for (let [stage, label, response] of [
    ['installations', 'missing fields', () => Response.json({})],
    ['installations', 'invalid expiry', () => Response.json({ ...install, authToken: { token: 'private', expiresIn: 'invalid' } })],
    ['checkin', 'truncated field', () => new Response(Buffer.from([57, 1]))],
    ['checkin', 'empty response', () => new Response(Buffer.alloc(0))],
    ['checkin', 'missing credentials', () => new Response(Buffer.from([8, 1]))],
    ['register3', 'backend error', () => new Response('Error=private-secret')],
    ['register3', 'token newline', () => new Response('token=bad\nvalue')],
    ['installations', 'oversized response', () => new Response(Buffer.alloc(1024 * 1024 + 1))],
  ]) {
    test('malformed or oversized registration reply is rejected: ' + stage + '/' + label, async (t) => {
      let flow = await setup(t);
      flow.respond = (url) => (url.endsWith('/' + stage) === true ? response() : undefined);
      await assert.rejects(flow.registration.register(flow.signal), /^Error: Google Home push registration failed$/);
    });
  }

  for (let retired of ['aborted', 'unauthorised', 'replaced']) {
    test('late registration cannot bind a retired account: ' + retired, async (t) => {
      let flow = await setup(t);
      let controller = new AbortController();
      flow.respond = (url) => {
        if (url.endsWith('/installations') === true) {
          if (retired === 'aborted') {
            controller.abort();
          } else if (retired === 'unauthorised') {
            flow.account.authorised = false;
          } else {
            flow.account.oauth2 = 'new-oauth';
          }
          return Response.json(install);
        }
      };
      await assert.rejects(flow.registration.register(controller.signal), /Google Home push registration failed/);
      assert.equal(flow.requests.length, 2);
    });
  }

  test('already aborted or unavailable sessions cannot start registration', async (t) => {
    let flow = await setup(t);
    await assert.rejects(flow.registration.register(AbortSignal.abort()), /Google Home push registration failed/);
    flow.account.oauth2 = undefined;
    await assert.rejects(flow.registration.register(flow.signal), /Google Home push registration failed/);
    assert.equal(flow.requests.length, 0);
  });

  test('restored enrollment skips provisioning and still binds the current authorised account', async (context) => {
    let flow = await setup(context);
    let snapshots = [];
    let holder = { uuid: 'account' };
    let first = new Registration({
      ...flow.options,
      enrollmentState: holder,
      onEnrollment: (state) => snapshots.push(Registration.restoreEnrollment(state)),
    });
    await first.register(flow.signal);
    assert.equal(snapshots.length, 4);
    assert.deepEqual(Object.keys(snapshots[0]), ['fid']);
    assert.deepEqual(Object.keys(snapshots[1]), ['fid', 'checkin']);
    assert.deepEqual(Object.keys(snapshots[2]), ['fid', 'checkin', 'fis', 'fisExpires']);
    let disk = JSON.parse(JSON.stringify({ version: 1, state: snapshots[3] }));
    let restored = { uuid: 'restarted-account', state: Registration.restoreEnrollment(disk.state) };
    flow.requests.length = 0;
    flow.account.oauth2 = 'fabricated-current-oauth';
    let changed = context.mock.fn();
    let next = new Registration({ ...flow.options, uuid: restored.uuid, enrollmentState: restored, onEnrollment: changed });
    assert.deepEqual(await next.register(flow.signal), { uuid: restored.uuid, ...checkin });
    assert.equal(flow.requests.length, 1);
    assert.equal(flow.requests[0].url, 'https://notifications-pa.googleapis.com/v1/storetarget');
    assert.equal(flow.requests[0].options.headers.Authorization, 'Bearer fabricated-current-oauth');
    assert.equal(changed.mock.callCount(), 0);
    restored.state.fisExpires = Date.now() - 1;
    await next.register(flow.signal);
    assert.equal(flow.requests.length, 3);
    assert.equal(flow.requests[1].url.endsWith('/authTokens:generate'), true);
    assert.equal(changed.mock.callCount(), 1);
    flow.requests.length = 0;
    let partial = new Registration({ ...flow.options, enrollmentState: { uuid: 'account', state: snapshots[1] } });
    await partial.register(flow.signal);
    assert.equal(flow.requests.length, 3);
    assert.equal(flow.requests[0].url.endsWith('/installations'), true, 'saved check-in is not repeated');
  });

  test('enrollment restoration imports only bounded protocol fields and rejects malformed credentials', () => {
    let state = { fid: 'c' + 'a'.repeat(21), checkin, fis: install, fisExpires: Date.now() - 1, gcmToken: 'fixture-route' };
    let restored = Registration.restoreEnrollment({ ...state, uuid: 'old-runtime', oauth2: 'must-not-import' });
    assert.deepEqual(restored, state);
    assert.notEqual(restored.checkin, checkin);
    assert.notEqual(restored.fis.authToken, install.authToken);
    let cyclic = { ...state };
    cyclic.loop = cyclic;
    for (let value of [
      undefined,
      null,
      [],
      {},
      cyclic,
      { ...state, fid: 123 },
      { ...state, fid: '../invalid' },
      { ...state, extra: 'x'.repeat(65536) },
      ...[undefined, '0', '18446744073709551616', 123].map((androidId) => ({ ...state, checkin: { ...checkin, androidId } })),
      { ...state, checkin: undefined },
      { ...state, fis: { ...install, refreshToken: '' } },
      { ...state, fis: { ...install, authToken: { token: 'bad\nheader', expiresIn: '3600s' } } },
      { ...state, fis: { ...install, authToken: { token: 'fixture', expiresIn: 3600 } } },
      { ...state, fis: { ...install, authToken: { token: 'fixture', expiresIn: 'invalid' } } },
      { ...state, fisExpires: Infinity },
      { ...state, fisExpires: 0 },
      { ...state, fis: undefined },
      { ...state, gcmToken: 'invalid route' },
    ]) {
      assert.equal(Registration.restoreEnrollment(value), undefined);
    }
  });
}

// accounts push fixtures and contracts.
{
  // Verify the account factory passes its session to HomeGraph;
  // the push receiver owns registration without an Accounts callback.

  let boundary =
    'data:text/javascript,' +
    encodeURIComponent('export default class { constructor(options) { this.options = options; } disconnect() {} }');
  let location = new URL('../src/accounts/accounts.js', import.meta.url);
  let source = (await readFile(location, 'utf8'))
    .replace('from \'../api/homegraph.js\'', 'from ' + JSON.stringify(boundary))
    .replace('from \'../api/protobuf.js\'', 'from ' + JSON.stringify(boundary));
  let { default: Accounts } = await importSource(location, source);
  let { default: GoogleHomePush } = await importSource(new URL('../src/api/homegraphpush.js', import.meta.url));

  test('Google Home account factory wires private registration while other account types stay on protobuf', async (t) => {
    let accounts = Accounts.fromConfig({
      accounts: [
        { name: 'Home', type: 'googlehome', refreshToken: 'fixture-sso-token' },
        { name: 'Google', type: 'google', issueToken: 'https://accounts.google.com/token', cookie: 'fixture-cookie' },
        { name: 'Nest', type: 'nest', access_token: 'fixture-nest-token' },
      ],
    });
    t.after(() => accounts.shutdown());
    let [uuid, account] = [...accounts.entries()][0];
    let options = account.homegraphAPI.options;
    assert.equal(options.registerPush, undefined);
    assert.equal(Object.hasOwn(options, 'storagePath'), false);
    assert.equal(options.session, account.session);
    assert.equal(account.sources.get(DATA_SOURCE.PROTOBUF).api, account.googleProtobufAPI);
    assert.equal(account.sources.get(DATA_SOURCE.HOMEGRAPH).api, account.homegraphAPI);
    assert.equal(account.sources.get(DATA_SOURCE.HOMEGRAPH).priority > account.sources.get(DATA_SOURCE.PROTOBUF).priority, true);
    assert.equal(typeof accounts.keys, 'undefined', 'reconciliation must use the registry entries interface');
    assert.equal(options.uuid, uuid);
    account.authorised = true;
    account.oauth2 = 'fixture-home-oauth';
    let requests = [];
    let bytes = Buffer.alloc(18);
    bytes[0] = 57;
    bytes.writeBigUInt64LE(1n, 1);
    bytes[9] = 65;
    bytes.writeBigUInt64LE(2n, 10);
    t.mock.method(globalThis, 'fetch', async (url, settings) => {
      requests.push({ url, settings });
      if (url.endsWith('/installations') === true) {
        return Response.json({ refreshToken: 'fixture-fis-refresh', authToken: { token: 'fixture-fis', expiresIn: '3600s' } });
      }
      if (url.endsWith('/checkin') === true) {
        return new Response(bytes);
      }
      return new Response(url.endsWith('/register3') === true ? 'token=fixture-gcm-token' : '');
    });
    assert.deepEqual(await new GoogleHomePush({ uuid, account: options.session.account }).register(new AbortController().signal), {
      uuid,
      androidId: '1',
      securityToken: '2',
    });
    assert.equal(requests.at(-1).settings.headers.Authorization, 'Bearer fixture-home-oauth');
    for (let [, other] of [...accounts.entries()].slice(1)) {
      assert.equal(other.homegraphAPI.options.registerPush, undefined);
      assert.equal(other.googleProtobufAPI.options.registerPush, undefined);
    }
  });

  test('temporary discovery mode reaches both account-owned clients without changing source selection', (context) => {
    let manager = Accounts.fromConfig(
      {
        accounts: [
          { name: 'Home', type: 'googlehome', refreshToken: 'fabricated-refresh', useHomeGraph: true },
          { name: 'Google', type: 'google', issueToken: 'https://accounts.google.com/token', cookie: 'fabricated-cookie' },
        ],
      },
      { discoveryOnly: true },
    );
    context.after(() => manager.shutdown());
    let entries = [...manager.entries()].map(([, account]) => account);
    assert.equal(entries[0].primarySource, DATA_SOURCE.HOMEGRAPH);
    assert.equal(entries[1].primarySource, DATA_SOURCE.PROTOBUF);
    for (let account of entries) {
      for (let source of account.sources.values()) {
        assert.equal(source.api.options.discoveryOnly, true);
      }
    }
  });

  test('push storage keys survive runtime UUID changes and stay isolated by connection settings', (context) => {
    let storage = {};
    let base = { name: 'Home', type: 'googlehome', refreshToken: 'fabricated-refresh', useHomeGraph: true };
    let create = (entry, extra = {}) => {
      let manager = Accounts.fromConfig({ accounts: [entry] }, { storage, ...extra });
      context.after(() => manager.shutdown());
      return [...manager.entries()][0][1];
    };
    let first = create(base);
    let next = create({ ...base, name: 'Renamed' });
    let options = first.homegraphAPI.options;
    assert.equal(options.pushStorage.store, storage);
    assert.equal(options.pushStorage.key, next.homegraphAPI.options.pushStorage.key);
    assert.notEqual(options.uuid, next.homegraphAPI.options.uuid);
    assert.match(options.pushStorage.key, /^homebridge-nest-accfactory\.push\.[a-f0-9]{64}\.json$/u);
    assert.equal(first.googleProtobufAPI.options.pushStorage, undefined);
    for (let entry of [
      { ...base, fieldTest: true },
      { ...base, refreshToken: 'fabricated-other' },
      { ...base, deviceId: '11111111-2222-3333-4444-555555555555' },
    ]) {
      assert.notEqual(create(entry).homegraphAPI.options.pushStorage.key, options.pushStorage.key);
    }
    assert.equal(create({ ...base, useHomeGraph: false }).homegraphAPI.options.pushStorage, undefined);
    assert.equal(create(base, { discoveryOnly: true }).homegraphAPI.options.pushStorage, undefined);
    assert.equal(options.pushStorage.key.includes(base.refreshToken), false);
  });
}
