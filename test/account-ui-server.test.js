// The settings server checks authentication through the shared quiet helper only.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { importSource } from './helpers/import-source.js';

const boundary = new URL('./helpers/ui-server-boundary.js', import.meta.url).href;
const fake = await import(boundary);
const location = new URL('../homebridge-ui/server.js', import.meta.url);
const source = (await readFile(location, 'utf8'))
  .replace('\'@homebridge/plugin-ui-utils\'', JSON.stringify(boundary))
  .replace('\'node:timers\'', JSON.stringify(boundary))
  .replace('\'../dist/accountsession.js\'', JSON.stringify(boundary))
  .replace(
    '\'../dist/accounts.js\'',
    JSON.stringify('data:text/javascript,' + encodeURIComponent('export { Accounts as default } from ' + JSON.stringify(boundary))),
  )
  .replace('\'../dist/devices.js\'', JSON.stringify(boundary))
  .replace('\'../dist/utils.js\'', JSON.stringify(new URL('../src/utils.js', import.meta.url).href));
await importSource(location, source);
const check = fake.server.routes.get('/accounts/test');
function setup() {
  fake.runtime.calls.length = 0;
  fake.runtime.fail = false;
  fake.runtime.pending = undefined;
  fake.runtime.status = 'success';
}
test('settings server exposes account checks and bounded discovery through the account registry', () => {
  assert.deepEqual([...fake.server.routes.keys()], ['/accounts/test', '/devices/discover']);
  assert.doesNotMatch(source, /GoogleProtobufAPI|HomeGraphAPI/);
});
for (let type of ['google', 'nest', 'googlehome']) {
  for (let status of ['success', 'failed', 'timeout']) {
    test(type + ' connection check returns only its status: ' + status, async () => {
      setup();
      fake.runtime.status = status;
      let account =
        type === 'google'
          ? { type, issueToken: 'https://accounts.google.com/token', cookie: 'private-cookie', fieldTest: true }
          : type === 'googlehome'
            ? { type, refreshToken: 'private-sso-token', deviceId: '11111111-2222-3333-4444-555555555555', fieldTest: false }
            : { type, access_token: 'private-token', fieldTest: false };
      assert.deepEqual(await check(account), { status });
      assert.deepEqual(fake.runtime.calls, [account]);
    });
  }
}
test('backend exceptions stay out of IPC replies and release the check lock', async () => {
  setup();
  fake.runtime.fail = true;
  let result = await check({ type: 'nest', access_token: 'private-token' });
  assert.deepEqual(result, { status: 'failed' });
  assert.doesNotMatch(JSON.stringify(result), /private-/);
  fake.runtime.fail = false;
  assert.deepEqual(await check({ type: 'nest', access_token: 'private-token' }), { status: 'success' });
});
test('overlapping checks do not start another login and the lock is released on completion', async () => {
  setup();
  let pending = Promise.withResolvers();
  fake.runtime.pending = pending.promise;
  let first = check({ type: 'nest', access_token: 'private-token' });
  await assert.rejects(check({ type: 'nest', access_token: 'private-token' }), /already in progress/);
  assert.equal(fake.runtime.calls.length, 1);
  pending.resolve('timeout');
  assert.deepEqual(await first, { status: 'timeout' });
  fake.runtime.pending = undefined;
  assert.deepEqual(await check({ type: 'nest', access_token: 'private-token' }), { status: 'success' });
});

const discover = fake.server.routes.get('/devices/discover');
function discoveryFixture(context, count = 1) {
  let closed = 0;
  let stopped = 0;
  const entries = new Map(
    Array.from({ length: count }, (_, index) => {
      const uuid = 'account-' + index;
      return [
        uuid,
        {
          primarySource: 'Fixture',
          session: {
            disconnect: () => {
              closed += 1;
            },
          },
          sources: new Map([
            [
              'Fixture',
              {
                priority: 0,
                api: {
                  connect: async () => {
                    await fake.runtime.start?.(uuid);
                  },
                  disconnect: () => {
                    stopped += 1;
                  },
                },
              },
            ],
          ]),
        },
      ];
    }),
  );
  const shutdown = context.mock.fn();
  fake.runtime.manager = { size: entries.size, entries: () => entries.entries(), get: (uuid) => entries.get(uuid), shutdown };
  const send = (uuid, changes, complete = false, isCurrent = () => true, source = 'Fixture') =>
    fake.runtime.options.onData(uuid, { source, changes, discoveryComplete: complete, isCurrent });
  return {
    entries,
    send,
    shutdown,
    get closed() {
      return closed;
    },
    get stopped() {
      return stopped;
    },
  };
}
const identityChange = (serial = 'SERIAL', name = 'Camera') => ({
  resourceId: 'device',
  kind: 'DEVICE',
  value: { identity: { serialNumber: serial, name, type: 'Camera' }, secret: 'private-token' },
});

for (const complete of [true, false]) {
  test('discovery merges identities, projects private data and closes sessions: complete=' + complete, async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const fixture = discoveryFixture(context, 2);
    fixture.entries.get('account-1').sources.get('Fixture').priority = 1;
    fake.runtime.start = async (uuid) => {
      fixture.send(uuid, [identityChange('SERIAL', uuid)], complete);
      fixture.send(uuid, [identityChange('FOREIGN')], complete, () => true, 'OtherSource');
      fixture.send(uuid, [identityChange('STALE')], complete, () => false);
    };
    const result = discover({ accounts: [{ name: 'First' }, { name: 'Second' }] });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fake.runtime.options.discoveryOnly, true);
    context.mock.timers.tick(complete === true ? 0 : 3000);
    const reply = await result;
    assert.equal(reply.status, complete === true ? 'success' : 'partial');
    assert.deepEqual(reply.devices, [{ serialNumber: 'SERIAL', name: 'account-1', type: 'Camera' }]);
    assert.doesNotMatch(JSON.stringify(reply), /private-|FOREIGN|STALE|secret/);
    assert.equal(fixture.closed, 2);
    assert.equal(fixture.stopped, 2);
    assert.equal(fixture.shutdown.mock.callCount(), 1);
    assert.equal(fixture.send('account-0', [identityChange('LATE')]), false);
  });
}

test('discovery deadline releases the lock and closes a silent account', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = discoveryFixture(context);
  fake.runtime.start = undefined;
  const pending = discover({ accounts: [] });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(discover({ accounts: [] }), /already in progress/);
  context.mock.timers.tick(20000);
  assert.deepEqual(await pending, { status: 'timeout', devices: [], homes: [] });
  assert.equal(fixture.closed, 1);
  fake.runtime.manager.size = 0;
  assert.deepEqual(await discover({ accounts: [] }), { status: 'failed', devices: [], homes: [] });
});

test('discovery failures and invalid inputs never expose credentials', async (context) => {
  const fixture = discoveryFixture(context);
  fake.runtime.start = async () => {
    throw new Error('private-token');
  };
  assert.deepEqual(await discover({ accounts: [] }), { status: 'failed', devices: [], homes: [] });
  assert.equal(fixture.closed, 1);
  for (const payload of [undefined, {}, { accounts: Array(21).fill({}) }]) {
    assert.deepEqual(await discover(payload), { status: 'failed', devices: [], homes: [] });
  }
});

test('empty streamed discovery is partial rather than an authentication failure', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = discoveryFixture(context);
  fake.runtime.start = async (uuid) => fixture.send(uuid, []);
  const result = discover({ accounts: [] });
  await new Promise((resolve) => setImmediate(resolve));
  context.mock.timers.tick(3000);
  assert.deepEqual(await result, { status: 'partial', devices: [], homes: [] });
});

test('shared discovery projects home names, merges matching names and honours removal and stale batches', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = discoveryFixture(context, 2);
  const home = (resourceId, name) => ({
    resourceId,
    kind: 'STRUCTURE',
    value: { secret: 'private-token', address: 'private-address' },
    home: { name, values: { protobuf_home_uuid: 'private-route' } },
  });
  fake.runtime.start = async (uuid) => {
    fixture.send(uuid, [home('home', uuid === 'account-0' ? ' Lawson ' : 'lawson'), home('removed', 'Removed')]);
    fixture.send(uuid, [{ resourceId: 'removed', kind: 'STRUCTURE', remove: true }]);
    fixture.send(uuid, [home('stale', 'Stale')], true, () => false);
    fixture.send(uuid, [{ resourceId: 'home', kind: 'STRUCTURE', value: { extra: true } }], true);
  };
  const pending = discover({ accounts: [] });
  await new Promise((resolve) => setImmediate(resolve));
  context.mock.timers.tick(0);
  assert.deepEqual(await pending, { status: 'success', devices: [], homes: [{ name: 'Lawson' }] });
  assert.equal(fixture.closed, 2);
});
