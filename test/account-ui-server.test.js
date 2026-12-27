// Verify settings-server account/discovery routes and real FFmpeg worker results.
// Fixture setup remains local to the contract it supports.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { importSource } from './helpers/import-source.js';
let { default: HKSV3 } = await importSource(new URL('../src/camera/hksv3.js', import.meta.url));
import hap from './helpers/homebridge-hap.js';
import { Worker } from 'node:worker_threads';

// account ui server fixtures and contracts.
{
  // Settings checks share bounded discovery at startup and use authentication-only checks on demand.

  let boundary = new URL('./helpers/ui-server-boundary.js', import.meta.url).href;
  let fake = await import(boundary);
  let location = new URL('../homebridge-ui/server.js', import.meta.url);
  let source = (await readFile(location, 'utf8'))
    .replace('\'../dist/plugins/camera.js\'', JSON.stringify(new URL('../src/plugins/camera.js', import.meta.url).href))
    .replace('\'@homebridge/plugin-ui-utils\'', JSON.stringify(boundary))
    .replace('\'node:timers\'', JSON.stringify(boundary))
    .replace('\'node:worker_threads\'', JSON.stringify(boundary))
    .replace('\'../dist/camera/ffmpeg.js\'', JSON.stringify(new URL('../src/camera/ffmpeg.js', import.meta.url).href))
    .replace('\'../dist/accounts/accountsession.js\'', JSON.stringify(boundary))
    .replace(
      '\'../dist/accounts/accounts.js\'',
      JSON.stringify('data:text/javascript,' + encodeURIComponent('export { Accounts as default } from ' + JSON.stringify(boundary))),
    )
    .replace('\'../dist/devices.js\'', JSON.stringify(boundary))
    .replace('\'../dist/utils.js\'', JSON.stringify(new URL('../src/utils.js', import.meta.url).href));
  await importSource(location, source);
  let check = fake.server.routes.get('/accounts/test');
  let inventory = fake.server.routes.get('/accounts/discover');
  function setup() {
    fake.runtime.calls.length = 0;
    fake.runtime.fail = false;
    fake.runtime.pending = undefined;
    fake.runtime.status = 'success';
  }
  test('settings server exposes account checks and bounded discovery through the account registry', () => {
    assert.deepEqual([...fake.server.routes.keys()], ['/accounts/test', '/accounts/discover', '/ffmpeg/check', '/camera/supportsHKSV3']);
    assert.equal(fake.server.routes.get('/camera/supportsHKSV3')(), HKSV3.isSupported(hap));
    assert.doesNotMatch(source, /GoogleProtobufAPI|HomeGraphAPI/);
  });

  test('HKSV3 detection follows the UI host and falls back to a separate Homebridge plugin directory', async (t) => {
    let previous = { UIX_BASE_PATH: process.env.UIX_BASE_PATH, UIX_CUSTOM_PLUGIN_PATH: process.env.UIX_CUSTOM_PLUGIN_PATH };
    let host = await mkdtemp(join(tmpdir(), 'nest-ui-host-'));
    t.after(async () => {
      for (let [key, value] of Object.entries(previous)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      await rm(host, { recursive: true, force: true });
    });
    let modules = join(host, 'plugins', 'node_modules');
    let bridge = join(modules, 'homebridge');
    let nested = join(bridge, 'node_modules', '@homebridge', 'hap-nodejs');
    await mkdir(nested, { recursive: true });
    await writeFile(join(bridge, 'index.js'), '');
    await writeFile(join(nested, 'index.js'), [
      'module.exports = {',
      '  HAPLibraryVersion: () => "2.4.0",',
      '  CameraVideoQuality: { HIGH: 0 }, CameraSensorIntent: { MAIN: 0 },',
      '  CameraController: class { updateSourceState() {} },',
      '  Service: { CameraBufferManagement: class {}, CameraClientCertificateManagement: class {}, CameraKeyManagement: class {} }',
      '};',
    ].join('\n'));
    let supports = fake.server.routes.get('/camera/supportsHKSV3');
    process.env.UIX_BASE_PATH = join(modules, 'homebridge-config-ui-x');
    delete process.env.UIX_CUSTOM_PLUGIN_PATH;
    assert.equal(supports(), true);

    // Docker can install the UI separately from Homebridge and its nested HAP.
    let separate = join(host, 'ui', 'node_modules');
    process.env.UIX_BASE_PATH = join(separate, 'homebridge-config-ui-x');
    process.env.UIX_CUSTOM_PLUGIN_PATH = modules;
    assert.equal(supports(), true);

    let legacy = join(host, 'legacy', 'node_modules', 'homebridge');
    let legacyHap = join(legacy, 'node_modules', '@homebridge', 'hap-nodejs');
    await mkdir(legacyHap, { recursive: true });
    await writeFile(join(legacy, 'index.js'), '');
    await writeFile(join(legacyHap, 'index.js'), 'module.exports = {};');
    process.env.UIX_BASE_PATH = join(host, 'legacy', 'node_modules', 'homebridge-config-ui-x');
    assert.equal(supports(), false);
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
  test('the account test route stays authentication-only even with a legacy discovery flag', async () => {
    setup();
    let payload = { type: 'nest', name: 'Home', access_token: 'fabricated-token', discover: true };
    assert.deepEqual(await check(payload), { status: 'success' });
    assert.equal(fake.runtime.calls.length, 1);
  });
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
    await assert.rejects(inventory({ type: 'nest', name: 'Home', access_token: 'fabricated-token' }), /already in progress/);
    assert.equal(fake.runtime.calls.length, 1);
    pending.resolve('timeout');
    assert.deepEqual(await first, { status: 'timeout' });
    fake.runtime.pending = undefined;
    assert.deepEqual(await check({ type: 'nest', access_token: 'private-token' }), { status: 'success' });
  });

  let discover = (deviceOverrides) => inventory({ name: 'Home', type: 'nest', access_token: 'private-token', deviceOverrides });
  function discoveryFixture(context) {
    let closed = 0;
    let stopped = 0;
    let uuid = 'account-0';
    let entries = new Map([
      [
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
      ],
    ]);
    let shutdown = context.mock.fn();
    fake.runtime.manager = { size: entries.size, entries: () => entries.entries(), get: (uuid) => entries.get(uuid), shutdown };
    let send = (uuid, changes, complete = false, isCurrent = () => true, source = 'Fixture') =>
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
  let identityChange = (serial = 'SERIAL', name = 'Camera') => ({
    resourceId: 'device',
    kind: 'DEVICE',
    value: { identity: { serialNumber: serial, name, type: 'Camera' }, secret: 'private-token' },
  });

  for (let complete of [true, false]) {
    test('discovery projects identities and closes the session: complete=' + complete, async (context) => {
      context.mock.timers.enable({ apis: ['setTimeout'] });
      let fixture = discoveryFixture(context);
      fake.runtime.start = async (uuid) => {
        let change = identityChange('SERIAL', uuid);
        change.value.identity.model = 'Cam (1st gen, indoor)';
        change.value.identity.softwareVersion = '1.2.3';
        fixture.send(uuid, [change], complete);
        assert.equal(fixture.send('other-account', [identityChange('FOREIGN')]), false);
        fixture.send(uuid, [identityChange('FOREIGN')], complete, () => true, 'OtherSource');
        fixture.send(uuid, [identityChange('STALE')], complete, () => false);
      };
      let deviceOverrides = [{ serialNumber: 'PARENT123', heatLinkSerialNumber: 'LINK123', heatLinkSoftwareVersion: '2.1.2' }];
      let result = discover(deviceOverrides);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(fake.runtime.options.discoveryOnly, true);
      context.mock.timers.tick(complete === true ? 0 : 3000);
      let reply = await result;
      assert.equal(reply.discoveryStatus, complete === true ? 'success' : 'partial');
      assert.deepEqual(fake.runtime.identityConfig.devices, deviceOverrides);
      assert.deepEqual(reply.devices, [
        {
          serialNumber: 'SERIAL',
          name: 'account-0',
          type: 'Camera',
          model: 'Cam (1st gen, indoor)',
          softwareVersion: '1.2.3',
        },
      ]);
      assert.doesNotMatch(JSON.stringify(reply), /private-|FOREIGN|STALE|secret/);
      assert.equal(fixture.closed, 1);
      assert.equal(fixture.stopped, 1);
      assert.equal(fixture.shutdown.mock.callCount(), 1);
      assert.equal(fixture.send('account-0', [identityChange('LATE')]), false);
    });
  }

  test('discovery deadline releases the slot and closes a silent account', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let fixture = discoveryFixture(context);
    fake.runtime.start = undefined;
    let pending = discover();
    await new Promise((resolve) => setImmediate(resolve));
    context.mock.timers.tick(20000);
    assert.equal(fixture.closed, 0, 'discovery remains active beyond the old deadline');
    context.mock.timers.tick(25000);
    assert.deepEqual(await pending, {
      status: 'timeout',
      discoveryStatus: 'timeout',
      streamed: false,
      priority: 0,
      devices: [],
      homes: [],
    });
    assert.equal(fixture.closed, 1);
    fake.runtime.manager.size = 0;
    assert.deepEqual(await discover(), {
      status: 'failed',
      discoveryStatus: 'failed',
      streamed: false,
      priority: 0,
      devices: [],
      homes: [],
    });
  });

  test('discovery failures never expose credentials', async (context) => {
    let fixture = discoveryFixture(context);
    fake.runtime.start = async () => {
      throw new Error('private-token');
    };
    assert.deepEqual(await discover(), {
      status: 'failed',
      discoveryStatus: 'failed',
      streamed: false,
      priority: 0,
      devices: [],
      homes: [],
    });
    assert.equal(fixture.closed, 1);
  });

  test('empty streamed discovery is partial rather than an authentication failure', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let fixture = discoveryFixture(context);
    fake.runtime.start = async (uuid) => fixture.send(uuid, []);
    let result = discover();
    await new Promise((resolve) => setImmediate(resolve));
    context.mock.timers.tick(3000);
    assert.deepEqual(await result, { status: 'failed', discoveryStatus: 'partial', streamed: true, priority: 0, devices: [], homes: [] });
  });

  test('discovery defers quiet settlement across slow pending batches before completing', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let fixture = discoveryFixture(context);
    let settled = false;
    fake.runtime.start = async (uuid) =>
      fake.runtime.options.onData(uuid, {
        source: 'Fixture',
        changes: [],
        discoveryPending: true,
        isCurrent: () => true,
      });
    let result = discover().then((reply) => {
      settled = true;
      return reply;
    });
    await new Promise((resolve) => setImmediate(resolve));
    context.mock.timers.tick(4000);
    assert.equal(settled, false);

    await fake.runtime.options.onData('account-0', {
      source: 'Fixture',
      changes: [{ ...identityChange('SER-1', 'Cam One'), resourceId: 'device-1' }],
      discoveryPending: true,
      isCurrent: () => true,
    });
    context.mock.timers.tick(6000);
    assert.equal(settled, false);

    await fake.runtime.options.onData('account-0', {
      source: 'Fixture',
      changes: [{ ...identityChange('SER-2', 'Cam Two'), resourceId: 'device-2' }],
      discoveryComplete: true,
      isCurrent: () => true,
    });
    assert.equal(settled, false);
    context.mock.timers.tick(0);
    let reply = await result;
    assert.equal(settled, true);
    assert.deepEqual(reply, {
      status: 'failed',
      discoveryStatus: 'success',
      streamed: false,
      priority: 0,
      devices: [
        { serialNumber: 'SER-1', name: 'Cam One', type: 'Camera' },
        { serialNumber: 'SER-2', name: 'Cam Two', type: 'Camera' },
      ],
      homes: [],
    });
    assert.equal(fixture.closed, 1);
  });

  test('stalled discoveryPending stream still settles as partial at the 45-second hard deadline', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let fixture = discoveryFixture(context);
    let settled = false;
    fake.runtime.start = async (uuid) =>
      fake.runtime.options.onData(uuid, {
        source: 'Fixture',
        changes: [{ ...identityChange('SER-PARTIAL', 'Cam Partial'), resourceId: 'device-partial' }],
        discoveryPending: true,
        isCurrent: () => true,
      });
    let result = discover().then((reply) => {
      settled = true;
      return reply;
    });
    await new Promise((resolve) => setImmediate(resolve));
    context.mock.timers.tick(10000);
    assert.equal(settled, false);
    context.mock.timers.tick(34999);
    assert.equal(settled, false);
    context.mock.timers.tick(1);
    let reply = await result;
    assert.deepEqual(reply, {
      status: 'timeout',
      discoveryStatus: 'partial',
      streamed: false,
      priority: 0,
      devices: [{ serialNumber: 'SER-PARTIAL', name: 'Cam Partial', type: 'Camera' }],
      homes: [],
    });
    assert.equal(fixture.closed, 1);
    assert.equal(fixture.stopped, 1);
  });

  test('completed discovery keeps success settlement when an identity-changing batch arrives before the timer fires', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let fixture = discoveryFixture(context);
    let settled = false;
    fake.runtime.start = async (uuid) => {
      await fake.runtime.options.onData(uuid, {
        source: 'Fixture',
        changes: [{ ...identityChange('SER-1', 'Cam One'), resourceId: 'device-1' }],
        discoveryComplete: true,
        isCurrent: () => true,
      });
      await fake.runtime.options.onData(uuid, {
        source: 'Fixture',
        changes: [{ ...identityChange('SER-2', 'Cam Two'), resourceId: 'device-2' }],
        discoveryComplete: false,
        isCurrent: () => true,
      });
    };
    let result = discover().then((reply) => {
      settled = true;
      return reply;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    context.mock.timers.tick(0);
    let reply = await result;
    assert.equal(settled, true);
    assert.deepEqual(reply, {
      status: 'failed',
      discoveryStatus: 'success',
      streamed: false,
      priority: 0,
      devices: [
        { serialNumber: 'SER-1', name: 'Cam One', type: 'Camera' },
        { serialNumber: 'SER-2', name: 'Cam Two', type: 'Camera' },
      ],
      homes: [],
    });
    assert.equal(fixture.closed, 1);
  });

  test('superseded completed subscription cannot finish discovery on behalf of its replacement', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let fixture = discoveryFixture(context);
    let settled = false;
    let firstCurrent = true;
    fake.runtime.start = async (uuid) => {
      await fake.runtime.options.onData(uuid, {
        source: 'Fixture',
        changes: [{ ...identityChange('SER-1', 'Cam One'), resourceId: 'device-1' }],
        discoveryComplete: true,
        isCurrent: () => firstCurrent,
      });
      firstCurrent = false;
    };
    let result = discover().then((reply) => {
      settled = true;
      return reply;
    });
    await new Promise((resolve) => setImmediate(resolve));
    context.mock.timers.tick(0);
    assert.equal(settled, false);

    await fake.runtime.options.onData('account-0', {
      source: 'Fixture',
      changes: [{ ...identityChange('SER-2', 'Cam Two'), resourceId: 'device-2' }],
      discoveryComplete: false,
      isCurrent: () => true,
    });
    context.mock.timers.tick(2999);
    assert.equal(settled, false);
    context.mock.timers.tick(1);
    let reply = await result;
    assert.equal(settled, true);
    assert.deepEqual(reply, {
      status: 'failed',
      discoveryStatus: 'partial',
      streamed: true,
      priority: 0,
      devices: [
        { serialNumber: 'SER-1', name: 'Cam One', type: 'Camera' },
        { serialNumber: 'SER-2', name: 'Cam Two', type: 'Camera' },
      ],
      homes: [],
    });
    assert.equal(fixture.closed, 1);
  });

  test('shared discovery projects home names and honours removal and stale batches', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let fixture = discoveryFixture(context);
    let home = (resourceId, name) => ({
      resourceId,
      kind: 'STRUCTURE',
      value: { secret: 'private-token', address: 'private-address' },
      home: { name, values: { protobuf_home_uuid: 'private-route' } },
    });
    fake.runtime.start = async (uuid) => {
      fixture.send(uuid, [home('home', ' Lawson '), home('removed', 'Removed')]);
      fixture.send(uuid, [{ resourceId: 'removed', kind: 'STRUCTURE', remove: true }]);
      fixture.send(uuid, [home('stale', 'Stale')], true, () => false);
      fixture.send(uuid, [{ resourceId: 'home', kind: 'STRUCTURE', value: { extra: true } }], true);
    };
    let pending = discover();
    await new Promise((resolve) => setImmediate(resolve));
    context.mock.timers.tick(0);
    assert.deepEqual(await pending, {
      status: 'failed',
      discoveryStatus: 'success',
      streamed: false,
      priority: 0,
      devices: [],
      homes: [{ name: 'Lawson' }],
    });
    assert.equal(fixture.closed, 1);
  });

  test('stream previews wait for each home, coalesce changes and leave unassigned devices to the final reply', async (context) => {
    setup();
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let fixture = discoveryFixture(context);
    let checkId = '1234567890abcdef'.repeat(2);
    let events = [];
    fake.server.pushEvent = (event, data) => events.push({ event, data });
    context.after(() => {
      delete fake.server.pushEvent;
    });
    fake.runtime.start = async () => {};
    let pending = inventory({ type: 'nest', name: 'Home', access_token: 'private-token', checkId });
    await new Promise((resolve) => setImmediate(resolve));
    let send = (...changes) => fixture.send('account-0', changes);
    let camera = identityChange();
    camera.value.identity.homeName = 'Lawson';
    let home = (name) => ({
      resourceId: name,
      kind: 'STRUCTURE',
      value: { address: 'private-address' },
      home: { name, values: { protobuf_home_uuid: 'private-route' } },
    });
    send(camera, { ...identityChange('OTHER'), resourceId: 'unassigned' });
    context.mock.timers.tick(100);
    assert.deepEqual(events, []);
    send(home('Sydney'));
    context.mock.timers.tick(100);
    assert.deepEqual(events, [
      { event: 'account-progress', data: { checkId, stage: 'inventory', homes: [{ name: 'Sydney' }], devices: [], priority: 0 } },
    ]);
    send(home('Lawson'));
    send({ ...camera, value: { identity: { ...camera.value.identity, name: 'Front' } } });
    context.mock.timers.tick(100);
    assert.equal(events.length, 2);
    assert.deepEqual(events[1].data.devices, [{ serialNumber: 'SERIAL', name: 'Front', type: 'Camera', homeName: 'Lawson' }]);
    assert.doesNotMatch(JSON.stringify(events), /private-|secret|OTHER/);
    send({ resourceId: 'device', kind: 'DEVICE', remove: true });
    context.mock.timers.tick(100);
    assert.deepEqual(events[2].data.devices, []);
    assert.equal(fixture.closed, 0);
    context.mock.timers.tick(2900);
    assert.deepEqual(
      (await pending).devices.map((device) => device.serialNumber),
      ['OTHER'],
    );
    assert.equal(fixture.closed, 1);
  });

  test('authorisation sends only the check ID while streamed discovery is still pending', async (context) => {
    setup();
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let fixture = discoveryFixture(context);
    let checkId = '0123456789abcdef'.repeat(2);
    let events = [];
    fake.server.pushEvent = (...args) => events.push(args);
    context.after(() => {
      delete fake.server.pushEvent;
    });
    fake.runtime.start = async (uuid) => {
      let account = fixture.entries.get(uuid);
      account.authorised = true;
      fake.runtime.options.onAuthorised(uuid, account);
      fixture.send(uuid, [identityChange()]);
    };
    let pending = inventory({ name: 'Startup', type: 'nest', access_token: 'private-token', checkId });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, [['account-progress', { checkId, stage: 'authorised' }]]);
    assert.equal(fixture.closed, 0);
    context.mock.timers.tick(3000);
    assert.equal((await pending).discoveryStatus, 'partial');
    assert.equal(fixture.closed, 1);
  });

  for (let outcome of ['empty', 'devices', 'partial', 'inventory-failure', 'timeout', 'auth-failure']) {
    test('startup shares one session for verification and discovery: ' + outcome, async (context) => {
      setup();
      context.mock.timers.enable({ apis: ['setTimeout'] });
      let fixture = discoveryFixture(context);
      let account = fixture.entries.get('account-0');
      account.sources.get('Fixture').priority = 1;
      let disconnect = account.session.disconnect;
      account.session.disconnect = () => {
        account.authorised = false;
        disconnect();
      };
      fake.runtime.start = async (uuid) => {
        account.authorised = outcome !== 'auth-failure' && outcome !== 'timeout';
        if (outcome === 'inventory-failure' || outcome === 'auth-failure') {
          throw new Error('private-token');
        }
        if (outcome !== 'timeout') {
          fixture.send(uuid, outcome === 'empty' ? [] : [identityChange()], outcome !== 'partial');
        }
      };
      let pending = inventory({ name: 'Startup', type: 'nest', access_token: 'private-token' });
      await new Promise((resolve) => setImmediate(resolve));
      context.mock.timers.tick(outcome === 'timeout' ? 45000 : outcome === 'partial' ? 3000 : 0);
      let reply = await pending;
      assert.equal(reply.status, outcome === 'timeout' ? 'timeout' : outcome === 'auth-failure' ? 'failed' : 'success');
      assert.equal(
        reply.discoveryStatus,
        ['inventory-failure', 'auth-failure'].includes(outcome) === true
          ? 'failed'
          : outcome === 'timeout'
            ? 'timeout'
            : outcome === 'partial'
              ? 'partial'
              : 'success',
      );
      assert.equal(reply.devices.length, ['devices', 'partial'].includes(outcome) === true ? 1 : 0);
      assert.equal(reply.streamed, outcome === 'partial');
      assert.equal(reply.priority, 1);
      assert.equal(fake.runtime.calls.length, 0, 'no separate authentication-only session');
      assert.equal(fixture.closed, 1);
      assert.equal(fixture.stopped, 1);
      assert.equal(fixture.shutdown.mock.callCount(), 1);
      assert.doesNotMatch(JSON.stringify(reply), /private-|secret/);
      assert.equal(fixture.send('account-0', [identityChange('LATE')]), false);
    });
  }

  for (let empty of [false, true]) {
    test('empty discovery heartbeats do not extend the three-second partial snapshot wait: initialEmpty=' + empty, async (context) => {
      context.mock.timers.enable({ apis: ['setTimeout'] });
      let fixture = discoveryFixture(context);
      fake.runtime.start = async (uuid) => fixture.send(uuid, empty === true ? [] : [identityChange()]);
      let pending = discover();
      await new Promise((resolve) => setImmediate(resolve));
      for (let elapsed = 0; elapsed < 3; elapsed += 1) {
        context.mock.timers.tick(1000);
        fixture.send('account-0', []);
      }
      let reply = await pending;
      assert.equal(reply.discoveryStatus, 'partial');
      assert.equal(reply.devices.length, empty === true ? 0 : 1);
      assert.equal(fixture.closed, 1);
      assert.equal(fixture.stopped, 1);
    });
  }

  test('new discovery identities still extend the quiet interval and are retained', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let fixture = discoveryFixture(context);
    fake.runtime.start = async (uuid) => fixture.send(uuid, [identityChange('FIRST')]);
    let finished = false;
    let pending = discover().then((reply) => {
      finished = true;
      return reply;
    });
    await new Promise((resolve) => setImmediate(resolve));
    context.mock.timers.tick(2000);
    fixture.send('account-0', [{ ...identityChange('SECOND'), resourceId: 'second-device' }]);
    context.mock.timers.tick(1000);
    fixture.send('account-0', []);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finished, false, 'a new identity keeps the snapshot open');
    context.mock.timers.tick(2000);
    assert.deepEqual(
      (await pending).devices.map((device) => device.serialNumber),
      ['FIRST', 'SECOND'],
    );
  });

  test('parallel startup checks are capped, return fast accounts independently and retire only their own sessions', async (context) => {
    setup();
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let runs = new Map();
    fake.runtime.createManager = (config, options) => {
      let name = config.accounts[0].name;
      let run = { closed: 0, stopped: 0, shutdown: 0, options };
      let account = {
        authorised: true,
        primarySource: 'Fixture',
        session: {
          disconnect: () => {
            run.closed += 1;
            account.authorised = false;
          },
        },
        sources: new Map([
          [
            'Fixture',
            {
              priority: 0,
              api: {
                connect: async () => {},
                disconnect: () => {
                  run.stopped += 1;
                },
              },
            },
          ],
        ]),
      };
      runs.set(name, run);
      return {
        size: 1,
        entries: () => [[name, account]].values(),
        get: (uuid) => (uuid === name ? account : undefined),
        shutdown: () => {
          run.shutdown += 1;
        },
      };
    };
    context.after(() => {
      fake.runtime.createManager = undefined;
    });
    let payload = (name) => ({ name, type: 'nest', access_token: 'fabricated-' + name });
    let slow = inventory(payload('Slow'));
    let fast = inventory(payload('Fast'));
    let silent = inventory(payload('Silent'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runs.size, 3);
    await assert.rejects(inventory(payload('Excess')), /already in progress/);
    await assert.rejects(check({ type: 'nest', access_token: 'fabricated-manual' }), /already in progress/);
    let send = (name, changes) =>
      runs.get(name).options.onData(name, {
        source: 'Fixture',
        changes,
        discoveryComplete: true,
        isCurrent: () => runs.get(name).closed === 0,
      });
    send('Fast', [identityChange('FAST')]);
    context.mock.timers.tick(0);
    assert.deepEqual(
      (await fast).devices.map((device) => device.serialNumber),
      ['FAST'],
    );
    assert.equal(runs.get('Slow').closed, 0, 'fast completion leaves the slow account connected');
    let replacement = inventory(payload('Replacement'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runs.size, 4, 'completed checks release a slot');
    send('Replacement', [identityChange('REPLACEMENT')]);
    context.mock.timers.tick(0);
    assert.deepEqual(
      (await replacement).devices.map((device) => device.serialNumber),
      ['REPLACEMENT'],
    );
    context.mock.timers.tick(45000);
    await Promise.all([slow, silent]);
    for (let run of runs.values()) {
      assert.equal(run.closed, 1);
      assert.equal(run.stopped, 1);
      assert.equal(run.shutdown, 1);
    }
    assert.equal(send('Fast', [identityChange('LATE')]), false);
    assert.deepEqual(await check({ type: 'nest', access_token: 'fabricated-manual' }), { status: 'success' });
  });

  for (let repeated of ['activity', 'same-identity', 'home-metadata']) {
    test('operational updates do not restart discovery after identity settles: ' + repeated, async (context) => {
      context.mock.timers.enable({ apis: ['setTimeout'] });
      let fixture = discoveryFixture(context);
      fake.runtime.start = async (uuid) => {
        fixture.send(uuid, [
          identityChange(),
          {
            resourceId: 'home',
            kind: 'STRUCTURE',
            value: {},
            home: { name: 'Lawson', values: { secret: 'private-route' } },
          },
        ]);
      };
      let pending = discover();
      await new Promise((resolve) => setImmediate(resolve));
      for (let elapsed = 0; elapsed < 2; elapsed += 1) {
        context.mock.timers.tick(1000);
        fixture.send('account-0', [
          repeated === 'activity'
            ? { resourceId: 'device', kind: 'DEVICE', value: { activity: elapsed, temperature: 20 + elapsed } }
            : repeated === 'same-identity'
              ? identityChange()
              : {
                  resourceId: 'home',
                  kind: 'STRUCTURE',
                  home: { name: 'Lawson', values: { secret: 'private-new-route' } },
                  value: { temperature: elapsed },
                },
        ]);
      }
      context.mock.timers.tick(1000);
      let result = await pending;
      assert.equal(result.discoveryStatus, 'partial');
      assert.deepEqual(result.devices, [{ serialNumber: 'SERIAL', name: 'Camera', type: 'Camera' }]);
      assert.deepEqual(result.homes, [{ name: 'Lawson' }]);
      assert.equal(fixture.closed, 1, 'finishes after three seconds rather than waiting for the 45-second deadline');
      assert.doesNotMatch(JSON.stringify(result), /private-|activity|temperature|secret/);
    });
  }

  for (let change of ['rename', 'remove', 'new-resource', 'home-name', 'home-association']) {
    test('inventory changes keep discovery open for late identity data: ' + change, async (context) => {
      context.mock.timers.enable({ apis: ['setTimeout'] });
      let fixture = discoveryFixture(context);
      fake.runtime.start = async (uuid) => fixture.send(uuid, [identityChange()]);
      let finished = false;
      let pending = discover().then((reply) => {
        finished = true;
        return reply;
      });
      await new Promise((resolve) => setImmediate(resolve));
      context.mock.timers.tick(2000);
      fixture.send('account-0', [
        change === 'rename'
          ? identityChange('SERIAL', 'Renamed')
          : change === 'remove'
            ? { resourceId: 'device', kind: 'DEVICE', remove: true }
            : change === 'new-resource'
              ? { resourceId: 'late', kind: 'DEVICE', value: { temperature: 21 } }
              : change === 'home-name'
                ? { resourceId: 'home', kind: 'STRUCTURE', value: {}, home: { name: 'New home' } }
                : {
                    ...identityChange(),
                    value: { identity: { serialNumber: 'SERIAL', name: 'Camera', type: 'Camera', homeName: 'New home' } },
                  },
      ]);
      context.mock.timers.tick(1000);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(finished, false);
      if (change === 'new-resource') {
        fixture.send('account-0', [{ ...identityChange('LATE', 'Late device'), resourceId: 'late' }]);
      }
      context.mock.timers.tick(3000);
      let result = await pending;
      assert.equal(result.discoveryStatus, 'partial');
      if (change === 'rename') {
        assert.equal(result.devices[0].name, 'Renamed');
      }
      if (change === 'remove') {
        assert.equal(result.devices.length, 0);
      }
      if (change === 'new-resource') {
        assert.equal(
          result.devices.some((device) => device.serialNumber === 'LATE'),
          true,
        );
      }
      if (change === 'home-name') {
        assert.deepEqual(result.homes, [{ name: 'New home' }]);
      }
      if (change === 'home-association') {
        assert.equal(result.devices[0].homeName, 'New home');
      }
    });
  }

  let ffmpegCheck = fake.server.routes.get('/ffmpeg/check');
  function ffmpegSetup() {
    fake.runtime.workers = [];
    fake.runtime.workerPending = false;
    fake.runtime.workerTimeout = false;
    fake.runtime.workerThrow = false;
    fake.runtime.workerResult = { status: 'ready', version: '8.0', hardware: false, missing: [], requiredVersion: '8.0' };
  }

  test('FFmpeg check validates path input before starting a worker', async () => {
    ffmpegSetup();
    for (let payload of [
      undefined,
      null,
      [],
      { path: 42 },
      { path: 'x'.repeat(4097) },
      { path: 'ffmpeg\0-private' },
      { path: 'ffmpeg\n-version' },
    ]) {
      await assert.rejects(ffmpegCheck(payload), /Invalid FFmpeg path/);
    }
    assert.equal(fake.runtime.workers.length, 0);
    assert.deepEqual(await ffmpegCheck({ path: '' }), fake.runtime.workerResult);
    assert.equal(fake.runtime.workers[0].options.workerData.path, undefined);
    assert.equal(fake.runtime.workers[0].terminated, true);
  });

  test('FFmpeg checks pass paths as data and coalesce only the active matching request', async () => {
    ffmpegSetup();
    fake.runtime.workerPending = true;
    let path = '/fixture; do-not-execute/ffmpeg';
    let first = ffmpegCheck({ path: ' ' + path + ' ' });
    let second = ffmpegCheck({ path });
    assert.equal(fake.runtime.workers.length, 1);
    assert.equal(fake.runtime.workers[0].options.workerData.path, path);
    await assert.rejects(ffmpegCheck({ path: '/different/ffmpeg' }), /already in progress/);
    fake.runtime.workers[0].emit('message', fake.runtime.workerResult);
    assert.deepEqual(await first, fake.runtime.workerResult);
    assert.deepEqual(await second, fake.runtime.workerResult);
    assert.equal(fake.runtime.workers[0].terminated, true);
    fake.runtime.workerPending = false;
    await ffmpegCheck({ path });
    assert.equal(fake.runtime.workers.length, 2, 'an explicit retry rechecks current executable and hardware availability');
  });

  for (let event of ['error', 'exit', 'timeout']) {
    test('FFmpeg check cleans up after ' + event + ' and permits retry without exposing errors', async () => {
      ffmpegSetup();
      fake.runtime.workerPending = true;
      fake.runtime.workerTimeout = event === 'timeout';
      let pending = ffmpegCheck({ path: '' });
      if (event !== 'timeout') {
        fake.runtime.workers[0].emit(event, event === 'error' ? new Error('private-process-stderr') : 1);
      }
      assert.deepEqual(await pending, { status: event === 'timeout' ? 'timeout' : 'failed' });
      assert.equal(fake.runtime.workers[0].terminated, true);
      fake.runtime.workerPending = false;
      fake.runtime.workerTimeout = false;
      assert.deepEqual(await ffmpegCheck({}), fake.runtime.workerResult);
    });
  }
}

// ffmpeg ui worker fixtures and contracts.
{
  // Validate the self-contained server worker with the real FFmpeg capability parser.

  // Result parsing is independent of path normalization. Exercise every outcome
  // once, then retain the Windows forms and the previously misclassified errors.
  for (let [pathCase, pathStyle, executable, scenario, expectedStatus] of [
    ...[
      ['ready', 'ready'],
      ['hardware-failure', 'ready'],
      ['missing', 'unsupported'],
      ['missing-h264', 'unsupported'],
      ['old', 'unsupported'],
      ['unavailable', 'unavailable'],
      ['exception', 'failed'],
    ].map(([scenario, status]) => ['native', 'native', '/fixture; literal path/ffmpeg', scenario, status]),
    ['Windows root-relative', 'win32', '/fixture; literal path/ffmpeg', 'ready', 'ready'],
    ['Windows root-relative', 'win32', '/fixture; literal path/ffmpeg', 'missing', 'unsupported'],
    ['Windows root-relative', 'win32', '/fixture; literal path/ffmpeg', 'exception', 'failed'],
    ['Windows drive-qualified', 'win32', 'D:\\fixture; literal path\\ffmpeg', 'ready', 'ready'],
  ]) {
    test('FFmpeg UI worker returns bounded, runtime-compatible results: ' + pathCase + '/' + scenario, async (context) => {
      let worker = new Worker(new URL('./helpers/ffmpeg-ui-worker.js', import.meta.url), {
        workerData: { ffmpegCheck: true, scenario, pathStyle, path: executable },
      });
      context.after(() => worker.terminate());
      let result = await new Promise((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.once('exit', (code) => reject(new Error('No worker reply, exit=' + code)));
      });
      assert.equal(result.status, expectedStatus);
      if (result.status === 'ready') {
        assert.equal(result.version, '8.1.3');
        assert.equal(result.hardware, scenario === 'ready');
      } else {
        assert.equal(result.hardware, undefined);
      }
      if (scenario === 'missing') {
        assert.deepEqual(result.missing, ['libfdk_aac encoder']);
      }
      if (scenario === 'missing-h264') {
        assert.deepEqual(result.missing, ['h264 decoder']);
      }
      if (scenario === 'old') {
        assert.equal(result.version, '7.1');
        assert.equal(result.requiredVersion, '8.0');
      }
      assert.doesNotMatch(JSON.stringify(result), /private-|literal path/);
    });
  }
}
