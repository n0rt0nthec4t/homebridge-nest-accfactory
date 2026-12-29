// Verify platform ingestion, accessory lifecycle, account ownership and fallback.
// Fixture setup remains local to the contract it supports.
import { getResourceKey } from '../src/utils.js';
import { resolveDeviceOptions } from '../src/config.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { DATA_SOURCE, DEVICE_TYPE } from '../src/consts.js';
import { platformHarness } from './helpers/platform-harness.js';
import { runtime } from './helpers/platform-runtime.js';
import hap from './helpers/homebridge-hap.js';
import HomeKitDevice from '../src/HomeKitDevice/HomeKitDevice.js';
import { fixtures, config, home } from './helpers/discovery-fixtures.js';
import { importSource } from './helpers/import-source.js';

// system fixtures and contracts.
{
  // Exercise account ownership, source selection and diagnostics through the real platform lifecycle.
  // Network and device mapping remain fixture boundaries; System and the protobuf client retain their source bodies.

  let data = {
    serialNumber: 'FIXTURE',
    manufacturer: 'Nest',
    model: 'Fixture',
    softwareVersion: '1',
    description: 'Fixture',
    excluded: false,
  };

  for (let type of [DEVICE_TYPE.CAMERA, DEVICE_TYPE.DOORBELL, DEVICE_TYPE.FLOODLIGHT, DEVICE_TYPE.THERMOSTAT]) {
    test(type + ' authorisation and refresh update only owned camera-family credentials', async (context) => {
      let flow = await platformHarness(context, {
        type,
        map: (raw) =>
          Object.fromEntries(
            Object.keys(raw)
              .filter((id) => id.startsWith('DEVICE_'))
              .map((id) => [
                id,
                {
                  full: true,
                  data: { ...data, serialNumber: id, nest_google_device_uuid: id },
                },
              ]),
          ),
      });
      let other = {
        ...flow.connection,
        googleProtobufAPI: undefined,
        dataQueue: Promise.resolve(),
        grpcTransport: { ...flow.connection.grpcTransport },
        oauth2: 'other-token',
      };
      flow.accounts.set('other', other);
      await flow.authorise('other', other);
      await flow.send('DEVICE_OTHER', { fixture: {} });
      assert.equal(runtime.devices.length, 2);
      for (let wasAuthorised of [false, true]) {
        for (let [owner, account] of flow.accounts) {
          runtime.messages.length = 0;
          account.oauth2 = owner + '-refreshed-' + wasAuthorised;
          await flow.authorise(owner, account, { wasAuthorised });
          assert.equal(runtime.messages.length, type === DEVICE_TYPE.THERMOSTAT ? 0 : 1);
          if (type !== DEVICE_TYPE.THERMOSTAT) {
            assert.equal(
              runtime.messages[0].nest_google_device_uuid,
              getResourceKey(owner, DATA_SOURCE.PROTOBUF, owner === 'account' ? 'DEVICE_TEST' : 'DEVICE_OTHER'),
            );
            assert.deepEqual(runtime.messages[0].apiAccess, {
              oauth2: account.oauth2,
              fieldTest: false,
              accountUUID: owner,
              resourceId: owner === 'account' ? 'DEVICE_TEST' : 'DEVICE_OTHER',
            });
          }
        }
      }
      assert.equal(flow.registered.length, 2);
    });
  }

  test('camera credential refresh follows the resource owner across protobuf resource switches', async (context) => {
    let selected = 'DEVICE_OLD';
    let flow = await platformHarness(context, {
      source: DATA_SOURCE.PROTOBUF,
      id: selected,
      type: DEVICE_TYPE.CAMERA,
      map: (raw) => (raw[selected] === undefined ? {} : { FIXTURE: { full: true, data: { ...data, nest_google_device_uuid: selected } } }),
    });
    let accessory = flow.device.accessory;
    let other = {
      ...flow.connection,
      googleProtobufAPI: undefined,
      dataQueue: Promise.resolve(),
      grpcTransport: { ...flow.connection.grpcTransport },
      oauth2: 'google-token',
    };
    flow.accounts.set('other', other);
    await flow.authorise('other', other);
    let previous = ['DEVICE_OLD', 'account'];
    for (let [resource, owner] of [
      ['DEVICE_OLD', 'account'],
      ['DEVICE_GOOGLE', 'other'],
      ['DEVICE_OLD', 'account'],
    ]) {
      selected = resource;
      await flow.sendBatch(
        {
          source: DATA_SOURCE.PROTOBUF,
          isCurrent: () => true,
          changes: [{ resourceId: resource, value: { fixture: { selected: resource } }, fields: new Set(['fixture']) }],
        },
        owner,
      );
      if (previous[1] !== owner) {
        await flow.sendBatch(
          { source: DATA_SOURCE.PROTOBUF, isCurrent: () => true, changes: [{ resourceId: previous[0], remove: true, notify: true }] },
          previous[1],
        );
      }
      previous = [resource, owner];
      assert.equal(flow.device.deviceData.nest_google_device_uuid, getResourceKey(owner, DATA_SOURCE.PROTOBUF, resource));
      for (let [id, account] of flow.accounts) {
        runtime.messages.length = 0;
        account.oauth2 = id + '-refreshed-' + resource;
        await flow.authorise(id, account, { wasAuthorised: true });
        assert.equal(runtime.messages.length, owner === id ? 1 : 0);
        if (owner === id) {
          assert.deepEqual(flow.device.deviceData.apiAccess, {
            accountUUID: id,
            resourceId: resource,
            oauth2: account.oauth2,
            fieldTest: false,
          });
        }
      }
    }
    assert.equal(flow.device.accessory, accessory);
    assert.equal(flow.registered.length, 1);
  });

  test('credential refresh skips a tracked camera after its selected resource disappears', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let flow = await platformHarness(context, {
      source: DATA_SOURCE.PROTOBUF,
      id: 'DEVICE_OLD',
      type: DEVICE_TYPE.CAMERA,
    });
    await flow.consume({ resourceMetas: [{ resourceId: 'DEVICE_OLD', status: 'REMOVED' }] });
    assert.equal(flow.raw['DEVICE_OLD'], undefined);
    runtime.messages.length = 0;
    await flow.authorise('account', flow.connection, { wasAuthorised: true });
    assert.deepEqual(runtime.messages, []);
    assert.equal(flow.registered.length, 1);
  });

  test('disabled support dumps do not traverse diagnostic payloads during device updates', async (context) => {
    let flow = await platformHarness(context);
    let reads = 0;
    let diagnostics = {
      get secret() {
        reads++;
        throw new Error('Diagnostic payload read');
      },
    };
    // Deliver directly at Observe's network callback: cloning the fixture itself would read the getter.
    await flow.consume({
      traitStates: [
        { traitId: { resourceId: 'DEVICE_TEST', traitLabel: 'fixture' }, stateTypes: ['ACCEPTED'], patch: { values: { diagnostics } } },
      ],
    });
    await setImmediate();
    assert.equal(reads, 0);
    assert.equal(flow.raw.DEVICE_TEST.value.fixture.diagnostics, diagnostics);
    assert.equal(flow.registered.length, 1);
  });

  test('enabled support dumps redact secrets without changing raw or accessory data', async (context) => {
    let flow = await platformHarness(context, {
      config: { supportDump: true },
      value: { fixture: { access_token: 'Private Account Token', serial_number: 'PRIVATE_SERIAL0001', temperature: 20 } },
    });
    let lines = flow.logs.map((entry) => entry.slice(1).join(' ')).join('\n');
    assert.equal(lines.includes('Private Account Token'), false);
    assert.equal(lines.includes('PRIVATE_SERIAL0001'), false);
    assert.equal(lines.includes('**REDACTED_'), true);
    assert.equal(flow.raw.DEVICE_TEST.value.fixture.access_token, 'Private Account Token');
    assert.equal(flow.device.deviceData.nest_google_device_uuid, getResourceKey('account', DATA_SOURCE.PROTOBUF, 'DEVICE_TEST'));
  });

  for (let source of [DATA_SOURCE.HOMEGRAPH, DATA_SOURCE.PROTOBUF]) {
    test('support dumps retain unmapped device updates without a HomeKit accessory: ' + source, async (context) => {
      let flow = await platformHarness(context, { config: { supportDump: true }, map: () => ({}) });
      let nativeId = source === DATA_SOURCE.HOMEGRAPH ? '06974417-97e5-4e9a-b016-3454ed3c58b0' : 'DEVICE_UNMAPPED';
      let id = source === DATA_SOURCE.HOMEGRAPH ? getResourceKey('account', source, nativeId) : nativeId;
      let field = source === DATA_SOURCE.HOMEGRAPH ? 'unmappedDiagnostic.motionEnabled' : 'unmapped_diagnostic';
      let first = { [field]: { boolean: true }, retainedValue: { number: 21.25 } };
      flow.logs.length = 0;
      await flow.sendBatch({
        source,
        isCurrent: () => true,
        changes: [{ resourceId: nativeId, value: first, fields: new Set(Object.keys(first)) }],
      });
      assert.equal(flow.device, undefined);
      assert.deepEqual(flow.registered, []);
      assert.deepEqual(flow.raw[id].value, first);
      let initial = flow.logs.map((entry) => entry.slice(1).join(' ')).join('\n');
      assert.match(initial, /unmappedDiagnostic|unmapped_diagnostic/);
      assert.equal(initial.includes(nativeId), false);
      assert.match(initial, /21.25/);
      flow.logs.length = 0;
      await flow.sendBatch({
        source,
        isCurrent: () => true,
        changes: [{ resourceId: nativeId, value: { [field]: { boolean: false } }, fields: new Set([field]) }],
      });
      let changed = flow.logs.map((entry) => entry.slice(1).join(' ')).join('\n');
      assert.match(changed, /unmappedDiagnostic|unmapped_diagnostic/);
      assert.equal(changed.includes(nativeId), false);
      assert.match(changed, /false/);
      assert.equal(changed.includes('retainedValue'), false, 'unchanged sibling fields are not dumped again');
      assert.equal(flow.raw[id].value.retainedValue.number, 21.25);
      assert.equal(flow.raw[id].value[field].boolean, false);
      assert.deepEqual(flow.registered, []);
    });
  }
}

// system ingestion fixtures and contracts.
{
  // Exercise protobuf Observe restarts through the real platform cache and lifecycle.

  for (let status of [16]) {
    test('Observe terminal authentication status ' + status + ' invalidates the account', async (context) => {
      context.mock.timers.enable({ apis: ['setTimeout'] });
      let flow = await platformHarness(context);
      flow.pending.resolve({ status });
      await setImmediate();
      assert.equal(flow.connection.authorised, false);
      context.mock.timers.tick(60000);
      await setImmediate();
      assert.equal(flow.observations.length, 1);
    });
  }
  test('Observe transient failures back off to the retry cap', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let flow = await platformHarness(context);
    flow.pending.resolve({ status: 14 });
    await setImmediate();
    for (let delay of [5000, 10000, 20000, 40000, 60000]) {
      let before = flow.observations.length;
      context.mock.timers.tick(delay - 1);
      await setImmediate();
      assert.equal(flow.observations.length, before);
      context.mock.timers.tick(1);
      await setImmediate();
      assert.equal(flow.observations.length, before + 1);
    }
  });

  test('Observe permission denial keeps the account and uses failure backoff', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let flow = await platformHarness(context);
    flow.pending.resolve({ status: 7 });
    await setImmediate();
    assert.equal(flow.connection.authorised, true);
    context.mock.timers.tick(4999);
    await setImmediate();
    assert.equal(flow.observations.length, 1);
    context.mock.timers.tick(1);
    await setImmediate();
    assert.equal(flow.observations.length, 2);
    assert.equal(
      flow.logs.some((entry) => entry[0] === 'unauthorised'),
      false,
    );
  });
  for (let status of [0, 16]) {
    test('retired Observe completion ' + status + ' cannot restart ingestion or invalidate refreshed credentials', async (context) => {
      context.mock.timers.enable({ apis: ['setTimeout'] });
      let flow = await platformHarness(context);
      let replacement = Promise.withResolvers();
      flow.connection.grpcTransport = {
        ...flow.connection.grpcTransport,
        observe: (...args) => {
          flow.observations.push(args);
          return replacement.promise;
        },
      };
      await flow.authorise('account', flow.connection, { wasAuthorised: true });
      flow.pending.resolve({ status });
      await setImmediate();
      assert.equal(flow.connection.authorised, true);
      context.mock.timers.tick(60000);
      await setImmediate();
      assert.equal(flow.observations.length, 2);
      replacement.resolve({ status: 0 });
    });
  }

  test('credential refresh resumes Observe updates without restarting Nest subscriptions or replacing accessories', async (context) => {
    let flow = await platformHarness(context);
    let oldCallback = flow.consume;
    let subscriptions = flow.requests.filter((request) => String(request[1]).includes('/app_launch') === true).length;
    let replacement = Promise.withResolvers();
    flow.connection.grpcTransport = {
      ...flow.connection.grpcTransport,
      observe: (...args) => {
        flow.observations.push(args);
        return replacement.promise;
      },
    };
    await flow.authorise('account', flow.connection, { wasAuthorised: true });
    assert.equal(flow.observations.length, 2);
    assert.equal(flow.requests.filter((request) => String(request[1]).includes('/app_launch') === true).length, subscriptions);
    let currentCallback = flow.observations.at(-1).at(-1);
    let message = (value) => ({
      traitStates: [
        { traitId: { resourceId: 'DEVICE_TEST', traitLabel: 'fixture' }, stateTypes: ['ACCEPTED'], patch: { values: { value } } },
      ],
    });
    await currentCallback(message('fresh'));
    let accessory = flow.device.accessory;
    await oldCallback(message('stale'));
    await oldCallback({ resourceMetas: [{ resourceId: 'DEVICE_TEST', status: 'REMOVED' }] });
    assert.equal(flow.raw.DEVICE_TEST.value.fixture.value, 'fresh');
    assert.equal(flow.device.accessory, accessory);
    assert.deepEqual(flow.removed, []);
    replacement.resolve({ status: 0 });
  });

  for (let status of [0, 14]) {
    test('credential refresh cancels the pending Observe retry after status ' + status, async (context) => {
      context.mock.timers.enable({ apis: ['setTimeout'] });
      let flow = await platformHarness(context, { type: DEVICE_TYPE.CAMERA });
      flow.pending.resolve({ status });
      await setImmediate();
      let replacement = Promise.withResolvers();
      flow.connection.grpcTransport = {
        ...flow.connection.grpcTransport,
        observe: (...args) => {
          flow.observations.push(args);
          return replacement.promise;
        },
      };
      let refresh = flow.authorise('account', flow.connection, { wasAuthorised: true });
      // The old retry must not fire while camera credential updates are pending.
      context.mock.timers.tick(60000);
      await refresh;
      assert.equal(flow.observations.length, 2);
      context.mock.timers.tick(60000);
      await setImmediate();
      assert.equal(flow.observations.length, 2);
      replacement.resolve({ status: 0 });
    });
  }

  test('slow accessory delivery coalesces state notifications while every source patch still commits', async (context) => {
    let flow = await platformHarness(context, {
      value: { fixture: { state: 0 } },
      map: (raw) => ({
        FIXTURE: {
          full: true,
          data: {
            serialNumber: 'FIXTURE',
            manufacturer: 'Nest',
            model: 'Fixture',
            softwareVersion: '1.0.0',
            description: 'Fixture',
            nest_google_device_uuid: 'DEVICE_TEST',
            excluded: false,
            state: raw.DEVICE_TEST.value.fixture.state,
          },
        },
      }),
    });
    let entered = Promise.withResolvers();
    let release = Promise.withResolvers();
    let delivered = [];
    let accessory = flow.device.accessory;
    context.mock.method(flow.device, 'onUpdate', async (data) => {
      delivered.push(data.state);
      if (data.state === 1) {
        entered.resolve();
        await release.promise;
      }
    });
    await flow.send('DEVICE_TEST', { fixture: { state: 1 } });
    await entered.promise;
    context.after(() => release.resolve());
    for (let state = 2; state <= 20; state++) {
      await flow.send('DEVICE_TEST', { fixture: { state } });
      assert.equal(flow.connection.googleProtobufAPI.resources.get('DEVICE_TEST').value.fixture.state, state);
    }
    assert.deepEqual(delivered, [1]);
    release.resolve();
    await setImmediate();
    assert.deepEqual(delivered, [1, 20]);
    assert.equal(flow.device.deviceData.state, 20);
    assert.equal(flow.device.accessory, accessory);
  });

  test('resource removal during initial ADD cannot leave a newly published stale accessory', async (context) => {
    let entered = Promise.withResolvers();
    let release = Promise.withResolvers();
    let flow = await platformHarness(context, {
      onAdd: async () => {
        entered.resolve();
        await release.promise;
      },
    });
    await entered.promise;
    context.after(() => release.resolve());
    await flow.consume({ resourceMetas: [{ resourceId: 'DEVICE_TEST', status: 'REMOVED' }] });
    assert.equal(flow.connection.googleProtobufAPI.resources.has('DEVICE_TEST'), false);
    release.resolve();
    await setImmediate();
    assert.equal(flow.removed.length, 1);
    assert.equal(flow.removed[0], flow.registered[0]);
  });

  test('identity-only protobuf ingestion skips weather enrichment', async (context) => {
    let flow = await platformHarness(context, { discoveryOnly: true });
    await flow.send('STRUCTURE_HOME', {
      structure_location: {
        postalCode: { value: '2000' },
        countryCode: { value: 'AU' },
      },
    });
    assert.equal(flow.requests.length, 0);
  });
}

// system lifecycle fixtures and contracts.
{
  // Drive discovery decisions, cached identity and account/source ownership through the public platform lifecycle.

  let { processRawData: mapLock } = await importSource(new URL('../src/plugins/lock.js', import.meta.url));

  test('startup enforces the complete minimum Node.js version', async (context) => {
    let { default: Platform } = await importSource(new URL('../src/system.js', import.meta.url));
    let original = Object.getOwnPropertyDescriptor(process.versions, 'node');
    context.after(() => Object.defineProperty(process.versions, 'node', original));
    for (let [version, supported] of [
      ['20.99.0', false],
      ['22.13.0', false],
      ['22.19.99', false],
      ['22.20.0', true],
      ['22.20.1', true],
      ['22.100.0', true],
      ['24.0.0', true],
      ['26.0.0', true],
    ]) {
      Object.defineProperty(process.versions, 'node', { ...original, value: version });
      let errors = [];
      let events = [];
      new Platform({ error: (...args) => errors.push(args) }, {}, { on: (event) => events.push(event) });
      assert.equal(events.includes('didFinishLaunching'), supported, version);
      assert.equal(errors.length, supported === true ? 0 : 1, version);
      if (supported === false) {
        assert.deepEqual(errors[0].slice(1), [version, '22.20.0']);
      }
    }
  });

  let data = {
    serialNumber: 'FIXTURE',
    manufacturer: 'Nest',
    model: 'Fixture',
    softwareVersion: '1.0.0',
    description: 'Fixture',
    nest_google_device_uuid: 'DEVICE_TEST',
    excluded: false,
  };

  test('platform waits for a full mapping then delivers partial updates to the same accessory', async (context) => {
    let full = false;
    let flow = await platformHarness(context, {
      map: (raw) => ({ FIXTURE: { full, data: { ...data, reading: raw.DEVICE_TEST?.value.fixture?.reading } } }),
    });
    assert.equal(flow.registered.length, 0);
    full = true;
    await flow.send('DEVICE_TEST', { fixture: { reading: 1 } });
    assert.equal(flow.registered.length, 1);
    let accessory = flow.device.accessory;
    full = false;
    await flow.send('DEVICE_TEST', { fixture: { reading: 2 } });
    assert.equal(flow.device.deviceData.reading, 2);
    assert.equal(flow.device.accessory, accessory);
    assert.equal(flow.registered.length, 1);
  });
  for (let type of [DEVICE_TYPE.CAMERA, DEVICE_TYPE.WEATHER]) {
    test('excluded cached ' + type + ' is unregistered once without creating a device', async (context) => {
      let uuid = HomeKitDevice.generateUUID('platform-harness', { version: 2.7, hap }, 'FIXTURE');
      let cached = new hap.Accessory('Excluded', uuid);
      let flow = await platformHarness(context, {
        type,
        cachedAccessories: [cached],
        map: () => ({ FIXTURE: { full: true, data: { ...data, excluded: true } } }),
      });
      assert.equal(flow.device, undefined);
      assert.deepEqual(flow.registered, []);
      assert.deepEqual(flow.removed, [cached]);
      await flow.send('DEVICE_TEST', { fixture: { updated: true } });
      assert.deepEqual(flow.removed, [cached]);
      assert.equal(
        flow.logs.filter((entry) => entry[0] === 'warn' && String(entry[1]).includes('disabled in the configuration')).length,
        type === DEVICE_TYPE.WEATHER ? 0 : 1,
      );
    });
  }

  for (let type of [DEVICE_TYPE.CAMERA, DEVICE_TYPE.DOORBELL, DEVICE_TYPE.FLOODLIGHT]) {
    test(type + ' account refresh changes credentials only for its selected resource owner', async (context) => {
      let flow = await platformHarness(context, { type });
      let before = structuredClone(flow.device.deviceData.apiAccess);
      assert.deepEqual(before, { accountUUID: 'account', resourceId: 'DEVICE_TEST', oauth2: 'fixture-oauth', fieldTest: false });
      let other = { ...flow.connection, oauth2: 'other-account-token' };
      flow.accounts.set('other', other);
      await flow.authorise('other', other, { wasAuthorised: true });
      assert.deepEqual(flow.device.deviceData.apiAccess, before);
      flow.connection.oauth2 = 'refreshed-owner-token';
      flow.connection.fieldTest = true;
      await flow.authorise('account', flow.connection, { wasAuthorised: true });
      assert.deepEqual(flow.device.deviceData.apiAccess, {
        oauth2: flow.connection.oauth2,
        fieldTest: true,
        accountUUID: 'account',
        resourceId: 'DEVICE_TEST',
      });
      assert.equal(flow.registered.length, 1);
    });
  }
  for (let result of [null, undefined, { INVALID: { full: true, data: null } }, { INVALID: { full: true, data: [] } }]) {
    test('invalid mapper output cannot create an accessory: ' + JSON.stringify(result), async (context) => {
      let flow = await platformHarness(context, { map: () => result });
      assert.equal(flow.device, undefined);
      assert.deepEqual(flow.registered, []);
    });
  }
  test('a failed device mapper is reported and later data can recover without restarting the platform', async (context) => {
    let broken = true;
    let flow = await platformHarness(context, {
      map: () => {
        if (broken === true) {
          throw new Error('Fixture mapper failed');
        }
        return { FIXTURE: { full: true, data: { ...data } } };
      },
    });
    assert.equal(flow.registered.length, 0);
    assert.equal(
      flow.logs.some((entry) => entry[0] === 'warn' && String(entry[3]).includes('Fixture mapper failed')),
      true,
    );
    broken = false;
    await flow.send('DEVICE_TEST', { fixture: { retry: true } });
    assert.equal(flow.registered.length, 1);
  });

  for (let debug of [true, false]) {
    test('startup runtime diagnostics respect configuration debug=' + debug, async (context) => {
      let flow = await platformHarness(context, { config: { debug } });
      for (let label of ['System:', 'CPU:', 'Memory:', 'Node.js:']) {
        let messages = flow.logs.filter((entry) => String(entry[1]).includes(label));
        assert.equal(messages.length, debug === true ? 1 : 0, label);
        if (debug === true) {
          assert.equal(messages[0][0], 'info', 'configuration debug must work without Homebridge debug mode');
        }
      }
    });
  }

  for (let type of [DEVICE_TYPE.CAMERA, DEVICE_TYPE.DOORBELL, DEVICE_TYPE.FLOODLIGHT, DEVICE_TYPE.THERMOSTAT]) {
    test(type + ' protobuf resource replacement preserves accessory and service identity', async (context) => {
      let selected = 'DEVICE_TEST';
      let flow = await platformHarness(context, {
        type,
        map: (raw) =>
          raw[selected] === undefined
            ? {}
            : {
                FIXTURE: { full: true, data: { ...data, nest_google_device_uuid: selected } },
              },
      });
      let accessory = flow.device.accessory;
      let uuid = accessory.UUID;
      let services = accessory.services.map((service) => [service.UUID, service.subtype]);
      selected = 'DEVICE_REPLACEMENT';
      await flow.send(selected, { fixture: { replacement: true } });
      assert.equal(flow.device.accessory, accessory);
      assert.equal(accessory.UUID, uuid);
      assert.deepEqual(
        accessory.services.map((service) => [service.UUID, service.subtype]),
        services,
      );
      assert.equal(flow.device.deviceData.nest_google_device_uuid, getResourceKey('account', DATA_SOURCE.PROTOBUF, selected));
      assert.equal(flow.registered.length, 1);
    });
  }

  for (let source of [DATA_SOURCE.PROTOBUF, DATA_SOURCE.HOMEGRAPH]) {
    test('System delivers accepted ' + source + ' deltas after discovery without replacing the accessory', async (context) => {
      let selected = 'DEVICE_TEST';
      let flow = await platformHarness(context, {
        map: (raw) => ({
          FIXTURE: { full: true, data: { ...data, nest_google_device_uuid: selected, reading: raw[selected]?.value.fixture?.reading } },
        }),
      });
      selected = source === DATA_SOURCE.HOMEGRAPH ? getResourceKey('account', source, 'DEVICE_TEST') : selected;
      let accessory = flow.device.accessory;
      for (let reading of ['cooling', 'off']) {
        await flow.sendBatch({
          source,
          isCurrent: () => true,
          changes: [{ resourceId: 'DEVICE_TEST', value: { fixture: { reading } }, fields: new Set(['fixture']) }],
        });
        assert.equal(flow.raw[selected].source, source);
        assert.equal(flow.device.deviceData.reading, reading);
        assert.equal(flow.device.accessory, accessory);
      }
      assert.equal(flow.registered.length, 1);
      await flow.sendBatch({
        source,
        isCurrent: () => false,
        changes: [{ resourceId: 'DEVICE_TEST', value: { fixture: { reading: 'stale' } }, fields: new Set(['fixture']) }],
      });
      assert.equal(flow.device.deviceData.reading, 'off');
    });
  }

  test('only shutdown suppresses the pending camera snapshot failure', async (context) => {
    let flow = await platformHarness(context, {
      type: DEVICE_TYPE.CAMERA,
      map: () => ({ FIXTURE: { full: true, data: { ...data, nest_google_device_uuid: 'DEVICE_TEST' } } }),
    });
    let pending = Promise.withResolvers();
    let started = Promise.withResolvers();
    context.mock.method(flow.connection.googleProtobufAPI, 'get', () => {
      started.resolve();
      return pending.promise;
    });
    for (let shutdown of [false, true]) {
      let request = flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true });
      await started.promise;
      let stopping = shutdown === true ? flow.shutdown() : undefined;
      pending.reject(new Error('fixture snapshot error'));
      await stopping;
      assert.equal((await request).camera_snapshot, undefined);
      assert.equal(flow.logs.some((line) => line.includes('fixture snapshot error')), shutdown === false);
      flow.logs.length = 0;
      started = Promise.withResolvers();
      pending = Promise.withResolvers();
    }
  });

  test('HomeGraph native IDs are scoped by account/source/kind and routed without cache keys', async (context) => {
    let selected = 'DEVICE_TEST';
    let flow = await platformHarness(context, {
      type: DEVICE_TYPE.CAMERA,
      map: (raw) => (raw[selected] === undefined ? {} : { FIXTURE: { full: true, data: { ...data, nest_google_device_uuid: selected } } }),
    });
    let accessory = flow.device.accessory;
    let services = accessory.services.map((service) => [service.UUID, service.subtype]);
    let homegraph = { get: context.mock.fn(async () => 'reading'), set: context.mock.fn(async () => {}) };
    flow.connection.homegraphAPI = homegraph;
    flow.accounts.set('other', { authorised: true, homegraphAPI: { set: context.mock.fn() } });
    let nativeId = 'DEVICE_TEST';
    let primary = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, nativeId);
    let foreign = getResourceKey('other', DATA_SOURCE.HOMEGRAPH, nativeId);
    let home = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, nativeId, 'STRUCTURE');
    let batch = (kind = 'DEVICE') => ({
      source: DATA_SOURCE.HOMEGRAPH,
      isCurrent: () => true,
      changes: [{ resourceId: nativeId, kind, value: { fixture: { active: true } }, fields: new Set(['fixture']) }],
    });
    selected = primary;
    await flow.sendBatch(batch());
    await flow.sendBatch(batch(), 'other');
    await flow.sendBatch(batch('STRUCTURE'));
    assert.equal(flow.raw.DEVICE_TEST.source, DATA_SOURCE.PROTOBUF);
    assert.equal(flow.raw.DEVICE_TEST.kind, 'DEVICE');
    assert.equal(flow.raw[primary].kind, 'DEVICE');
    assert.equal(flow.raw[home].kind, 'STRUCTURE');
    assert.equal(flow.raw[primary].connection, 'account');
    assert.equal(flow.raw[foreign], undefined, 'another account is absent from the selected mapping view');
    assert.equal(flow.raw[home].source, DATA_SOURCE.HOMEGRAPH);
    assert.equal(flow.raw[primary].resourceId, nativeId);
    assert.equal(flow.device.deviceData.apiAccess.resourceId, nativeId);
    assert.equal(flow.device.accessory, accessory);
    assert.equal(flow.registered.length, 1);
    assert.deepEqual(
      accessory.services.map((service) => [service.UUID, service.subtype]),
      services,
    );
    await flow.device.set({ uuid: primary, streaming_enabled: false });
    assert.deepEqual(homegraph.set.mock.calls[0].arguments, [nativeId, { streaming_enabled: false }]);
    assert.deepEqual(await flow.device.get({ uuid: primary, camera_snapshot: true }), { uuid: primary, camera_snapshot: 'reading' });
    assert.equal(homegraph.get.mock.calls[0].arguments[0], nativeId);
    let ids = { googleDeviceId: 'fixture-google', streamingDeviceId: nativeId };
    homegraph.get.mock.mockImplementationOnce(async () => ids);
    let access = flow.device.deviceData.apiAccess;
    assert.deepEqual(await flow.device.read({ uuid: primary, camera_ids: true }, access), { uuid: primary, camera_ids: ids });
    assert.deepEqual(homegraph.get.mock.calls[1].arguments, [nativeId, 'camera_ids', undefined]);
    assert.equal(await flow.device.read({ uuid: foreign, camera_ids: true }, access), undefined);
    assert.equal(homegraph.get.mock.callCount(), 2);
    await assert.rejects(flow.device.set({ uuid: foreign, streaming_enabled: false }), /authorised device account/);
    await flow.sendBatch(
      {
        source: DATA_SOURCE.HOMEGRAPH,
        isCurrent: () => true,
        changes: [{ resourceId: nativeId, kind: 'DEVICE', remove: true, notify: true }],
      },
      'other',
    );
    assert.equal(flow.raw[foreign], undefined);
    assert.equal((await flow.device.get({ uuid: primary, camera_snapshot: true })).camera_snapshot, 'reading');
    assert.equal(flow.removed.length, 0);
  });

  for (let fallback of ['complete', 'partial', 'absent']) {
    test('selected HomeGraph lock removal reconciles ' + fallback + ' protobuf fallback', async (context) => {
      let protobuf = structuredClone(fixtures.find((entry) => entry.name === 'lock').value);
      protobuf.device_identity.serialNumber = 'LOCKTEST';
      let flow = await platformHarness(context, {
        type: DEVICE_TYPE.LOCK,
        value: protobuf,
        map: (raw, changed) => mapLock(undefined, raw, { options: {} }, undefined, changed),
        onAdd: (device) => device.addService(hap.Service.LockMechanism, '', 1),
      });
      await flow.send('STRUCTURE_HOME', { fixture: {} });
      let accessory = flow.device.accessory;
      let service = accessory.getService(hap.Service.LockMechanism);
      let device = {
        structureId: 'home',
        technicalInformation: { serialNumber: 'LOCKTEST' },
        googleHome: {
          id: { googleUuid: 'lock', thirdPartyId: { idType: 'nest-home-assistant-prod' } },
          type: 'action.devices.types.LOCK',
          displayName: 'Front Door',
          hardware: { softwareVersion: '1.2.3' },
        },
        'deviceStatus.online': { boolean: true },
        'lockUnlock.isLocked': { boolean: true },
        'charging.capacityRemainingPercentage': { number: 80 },
      };
      await flow.sendBatch({
        source: DATA_SOURCE.HOMEGRAPH,
        isCurrent: () => true,
        changes: [
          { resourceId: 'home', kind: 'STRUCTURE', value: { home: { uuid: 'home', name: 'Test' } }, fields: new Set(['home']) },
          { resourceId: 'lock', kind: 'DEVICE', value: device, fields: new Set(Object.keys(device)) },
        ],
      });
      assert.equal(flow.device.deviceData.nest_google_device_uuid, getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'lock'));
      if (fallback === 'partial') {
        delete flow.raw.DEVICE_TEST.value.battery_power_source;
      } else if (fallback === 'absent') {
        await flow.sendBatch({
          source: DATA_SOURCE.PROTOBUF,
          isCurrent: () => true,
          changes: [{ resourceId: 'DEVICE_TEST', remove: true, notify: false }],
        });
      }
      let set = context.mock.method(flow.connection.googleProtobufAPI, 'set', async () => {});
      await flow.sendBatch({
        source: DATA_SOURCE.HOMEGRAPH,
        isCurrent: () => true,
        changes: [{ resourceId: 'lock', kind: 'DEVICE', remove: true, notify: true }],
      });
      assert.equal(flow.registered.length, 1);
      if (fallback === 'complete') {
        assert.equal(flow.removed.length, 0);
        assert.equal(flow.device.accessory, accessory);
        assert.equal(accessory.getService(hap.Service.LockMechanism), service);
        assert.equal(flow.device.deviceData.nest_google_device_uuid, getResourceKey('account', DATA_SOURCE.PROTOBUF, 'DEVICE_TEST'));
        await flow.device.set({ uuid: 'DEVICE_TEST', bolt_lock: false });
        assert.deepEqual(set.mock.calls[0].arguments, ['DEVICE_TEST', { bolt_lock: false }]);
      } else {
        assert.deepEqual(flow.removed, [accessory]);
        assert.equal(set.mock.callCount(), 0);
      }
    });
  }

  for (let restored of [false, true]) {
    test('coalesced removal survives pending delivery; restored=' + restored, async (context) => {
      let flow = await platformHarness(context, {
        map: (raw) =>
          raw.DEVICE_TEST === undefined
            ? {}
            : {
                FIXTURE: { full: true, data: { ...data, reading: raw.DEVICE_TEST.value.fixture?.reading } },
              },
      });
      let accessory = flow.device.accessory;
      let release = Promise.withResolvers();
      let started = Promise.withResolvers();
      let original = HomeKitDevice.message;
      let blocked = true;
      context.after(() => release.resolve());
      context.mock.method(HomeKitDevice, 'message', async (...args) => {
        if (args[1] === HomeKitDevice.UPDATE && blocked === true) {
          blocked = false;
          started.resolve();
          await release.promise;
        }
        return original.apply(HomeKitDevice, args);
      });
      await flow.send('DEVICE_TEST', { fixture: { reading: 'busy' } });
      await started.promise;
      await flow.sendBatch({
        source: DATA_SOURCE.PROTOBUF,
        isCurrent: () => true,
        changes: [{ resourceId: 'DEVICE_TEST', remove: true, notify: true }],
      });
      // Another queued batch must not discard the removal marker for this resource.
      await flow.sendBatch({
        source: DATA_SOURCE.PROTOBUF,
        isCurrent: () => true,
        changes: [
          restored === true
            ? { resourceId: 'DEVICE_TEST', value: { fixture: { reading: 'restored' } }, fields: new Set(['fixture']) }
            : { resourceId: 'DEVICE_TEST', remove: true, notify: false },
        ],
      });
      assert.equal(flow.removed.length, 0, 'removal belongs to the existing delivery worker');
      release.resolve();
      await setImmediate();
      await setImmediate();
      assert.equal(flow.registered.length, 1);
      if (restored === true) {
        assert.equal(flow.removed.length, 0);
        assert.equal(flow.device.accessory, accessory);
        assert.equal(flow.device.deviceData.reading, 'restored');
      } else {
        assert.deepEqual(flow.removed, [accessory]);
      }
    });
  }

  for (let [type, removedSource] of [
    [DEVICE_TYPE.CAMERA, DATA_SOURCE.PROTOBUF],
    [DEVICE_TYPE.THERMOSTAT, DATA_SOURCE.HOMEGRAPH],
  ]) {
    test('cached ' + type + ' keeps its services when ' + removedSource + ' disappears', async (context) => {
      let uuid = HomeKitDevice.generateUUID('platform-harness', { version: 2.7, hap }, 'FIXTURE');
      let cached = new hap.Accessory('Cached fixture', uuid);
      let serviceType = type === DEVICE_TYPE.CAMERA ? hap.Service.MotionSensor : hap.Service.Thermostat;
      let service = cached.addService(serviceType, '', 1);
      let homegraphId = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'alternate');
      let flow = await platformHarness(context, {
        type,
        cachedAccessories: [cached],
        onAdd: (device) => device.addService(serviceType, '', 1),
        map: (raw, changed) => {
          let preferred = removedSource === DATA_SOURCE.PROTOBUF ? 'DEVICE_TEST' : homegraphId;
          let fallback = preferred === 'DEVICE_TEST' ? homegraphId : 'DEVICE_TEST';
          let selected = raw[preferred] === undefined ? fallback : preferred;
          return raw[selected] === undefined || (changed instanceof Map && changed.has(selected) === false)
            ? {}
            : { FIXTURE: { full: true, data: { ...data, nest_google_device_uuid: selected } } };
        },
      });
      let homegraph = { set: context.mock.fn(async () => {}) };
      flow.connection.homegraphAPI = homegraph;
      await flow.sendBatch({
        source: DATA_SOURCE.HOMEGRAPH,
        isCurrent: () => true,
        changes: [{ resourceId: 'alternate', kind: 'DEVICE', value: { fixture: {} }, fields: new Set(['fixture']) }],
      });
      let services = cached.services.map((item) => [item.UUID, item.subtype]);
      await flow.sendBatch({
        source: removedSource,
        isCurrent: () => true,
        changes: [
          { resourceId: removedSource === DATA_SOURCE.PROTOBUF ? 'DEVICE_TEST' : 'alternate', kind: 'DEVICE', remove: true, notify: true },
        ],
      });
      assert.equal(flow.device.accessory, cached);
      assert.equal(cached.UUID, uuid);
      assert.equal(cached.getService(serviceType), service);
      assert.deepEqual(
        cached.services.map((item) => [item.UUID, item.subtype]),
        services,
      );
      assert.equal(flow.removed.length, 0);
      assert.equal(flow.registered.length, 0, 'the cached accessory must not be registered again');
      if (removedSource === DATA_SOURCE.PROTOBUF) {
        assert.equal(flow.device.deviceData.nest_google_device_uuid, homegraphId);
        assert.equal(flow.device.deviceData.apiAccess.resourceId, 'alternate');
        await flow.device.set({ uuid: homegraphId, streaming_enabled: true });
        assert.deepEqual(homegraph.set.mock.calls[0].arguments, ['alternate', { streaming_enabled: true }]);
      } else {
        assert.equal(flow.device.deviceData.nest_google_device_uuid, getResourceKey('account', DATA_SOURCE.PROTOBUF, 'DEVICE_TEST'));
      }
    });
  }

  test('camera registration reads refreshed credentials after asynchronous ADD', async (context) => {
    let entered = Promise.withResolvers();
    let release = Promise.withResolvers();
    context.after(() => release.resolve());
    let flow = await platformHarness(context, {
      type: DEVICE_TYPE.CAMERA,
      onAdd: async () => {
        entered.resolve();
        await release.promise;
      },
    });
    await entered.promise;
    flow.connection.oauth2 = 'fabricated-refreshed-during-add';
    await flow.authorise('account', flow.connection, { wasAuthorised: true });
    release.resolve();
    await setImmediate();
    assert.deepEqual(flow.device.deviceData.apiAccess, {
      oauth2: 'fabricated-refreshed-during-add',
      fieldTest: false,
      accountUUID: 'account',
      resourceId: 'DEVICE_TEST',
    });
    assert.equal(flow.registered.length, 1);
    assert.equal(flow.removed.length, 0);
  });
}

// system overlapping accounts fixtures and contracts.
{
  // Overlapping account fixtures follow real mapping, cache commits and accessory
  // routing. Cloud replies and transports are fabricated; no Google requests run.

  let { processRawData: mapCamera } = await importSource(new URL('../src/plugins/camera.js', import.meta.url));
  let { processRawData: mapThermostat } = await importSource(new URL('../src/plugins/thermostat.js', import.meta.url));
  let camera = fixtures.find((entry) => entry.name === 'camera');

  test('NexusTalk cameras are skipped silently across accounts and become eligible after transfer', async (t) => {
    let flow = await platformHarness(t, {
      type: DEVICE_TYPE.CAMERA,
      value: {},
      map: (raw, changed, options, context) => mapCamera(undefined, raw, config, DEVICE_TYPE.CAMERA, changed, context),
    });
    await flow.send('STRUCTURE_HOME', structuredClone(home.value));
    let value = structuredClone(camera.value);
    value.streaming_protocol = { supportedProtocols: ['PROTOCOL_NEXUSTALK'] };
    await flow.send('DEVICE_TEST', value);
    await flow.send('DEVICE_TEST', value);
    flow.accounts.set('other', { name: 'Other', authorised: true, googleProtobufAPI: { disconnect() {} } });
    await flow.sendBatch({
      source: DATA_SOURCE.PROTOBUF,
      isCurrent: () => true,
      changes: [
        { resourceId: 'STRUCTURE_HOME', value: home.value, fields: new Set(Object.keys(home.value)) },
        { resourceId: 'DEVICE_SHARED', value, fields: new Set(Object.keys(value)) },
      ],
    }, 'other');
    assert.equal(flow.device, undefined);
    assert.equal(flow.logs.some(([level, message]) => level === 'warn' && message.includes('Transfer camera')), false);
    await flow.send('DEVICE_TEST', { streaming_protocol: { supportedProtocols: ['PROTOCOL_WEBRTC'] } });
    assert.ok(flow.device);
  });

  for (let first of ['account', 'other']) {
    test('overlapping protobuf cameras retain owner and fail over without changing accessory: first=' + first, async (context) => {
      let views = new Map();
      let flow = await platformHarness(context, {
        type: DEVICE_TYPE.CAMERA,
        value: {},
        map: (raw, changed) => {
          let owner = raw.DEVICE_TEST?.connection;
          if (owner !== undefined) {
            views.set(owner, structuredClone(raw));
          }
          return mapCamera(undefined, raw, config, DEVICE_TYPE.CAMERA, changed);
        },
      });
      let second = first === 'account' ? 'other' : 'account';
      flow.accounts.set('other', {
        name: 'Other',
        authorised: true,
        oauth2: 'fabricated-other-camera',
        googleProtobufAPI: { get: context.mock.fn(async () => 'other-image'), set: context.mock.fn(async () => {}), disconnect() {} },
      });
      let get = context.mock.method(flow.connection.googleProtobufAPI, 'get', async () => 'account-image');
      let set = context.mock.method(flow.connection.googleProtobufAPI, 'set', async () => {});
      let send = (owner, resourceId, value) =>
        flow.sendBatch(
          { source: DATA_SOURCE.PROTOBUF, isCurrent: () => true, changes: [{ resourceId, value, fields: new Set(Object.keys(value)) }] },
          owner,
        );
      let remove = (owner) =>
        flow.sendBatch(
          { source: DATA_SOURCE.PROTOBUF, isCurrent: () => true, changes: [{ resourceId: 'DEVICE_TEST', remove: true, notify: true }] },
          owner,
        );
      for (let owner of [first, second]) {
        await send(owner, 'STRUCTURE_HOME', structuredClone(home.value));
      }
      await send(first, 'DEVICE_TEST', structuredClone(camera.value));
      let accessory = flow.device.accessory;
      let services = accessory.services.map((service) => [service.UUID, service.subtype]);
      let selected = getResourceKey(first, DATA_SOURCE.PROTOBUF, 'DEVICE_TEST');
      assert.equal(flow.device.deviceData.nest_google_device_uuid, selected);

      // An incomplete duplicate must not inherit the first account's identity or traits.
      await send(second, 'DEVICE_TEST', { microphone_settings: { enableMicrophone: false } });
      assert.equal(views.get(second).DEVICE_TEST.value.device_identity, undefined);
      assert.equal(flow.device.deviceData.nest_google_device_uuid, selected);
      await send(second, 'DEVICE_TEST', { ...structuredClone(camera.value), microphone_settings: { enableMicrophone: false } });
      assert.equal(views.get(first).DEVICE_TEST.value.microphone_settings.enableMicrophone, true);
      assert.equal(flow.device.deviceData.nest_google_device_uuid, selected);
      assert.equal(flow.device.deviceData.apiAccess.resourceId, 'DEVICE_TEST');
      assert.equal(flow.device.deviceData.apiAccess.oauth2, flow.accounts.get(first).oauth2);

      // Explicitly scoped foreign targets are rejected even though both accounts know this ID.
      await assert.rejects(
        flow.device.set({ uuid: getResourceKey(second, DATA_SOURCE.PROTOBUF, 'DEVICE_TEST'), streaming_enabled: false }),
        /authorised device account/,
      );
      assert.equal(
        await flow.device.get({ uuid: getResourceKey(second, DATA_SOURCE.PROTOBUF, 'DEVICE_TEST'), camera_snapshot: true }),
        undefined,
      );
      await flow.device.set({ uuid: selected, streaming_enabled: false });
      let primaryAPI = flow.accounts.get(first).googleProtobufAPI;
      assert.deepEqual(primaryAPI.set.mock.calls.at(-1).arguments, ['DEVICE_TEST', { streaming_enabled: false }]);

      // Removing the unused duplicate cannot delete or republish the selected accessory.
      await remove(second);
      assert.equal(flow.device.deviceData.nest_google_device_uuid, selected);
      assert.equal(flow.removed.length, 0);
      await send(second, 'DEVICE_TEST', { ...structuredClone(camera.value), microphone_settings: { enableMicrophone: false } });
      await remove(first);
      assert.equal(flow.device.accessory, accessory);
      assert.equal(flow.registered.length, 1);
      assert.equal(flow.removed.length, 0);
      assert.deepEqual(
        accessory.services.map((service) => [service.UUID, service.subtype]),
        services,
      );
      assert.equal(flow.device.deviceData.nest_google_device_uuid, getResourceKey(second, DATA_SOURCE.PROTOBUF, 'DEVICE_TEST'));
      assert.equal(flow.device.deviceData.apiAccess.oauth2, flow.accounts.get(second).oauth2);
      assert.equal((await flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true })).camera_snapshot, second + '-image');
      let fallbackAPI = flow.accounts.get(second).googleProtobufAPI;
      assert.deepEqual(fallbackAPI.get.mock.calls.at(-1).arguments, ['DEVICE_TEST', 'camera_snapshot', undefined]);

      // Reappearance of the former owner does not steal the surviving owner's route.
      await send(first, 'DEVICE_TEST', structuredClone(camera.value));
      assert.equal(flow.device.deviceData.nest_google_device_uuid, getResourceKey(second, DATA_SOURCE.PROTOBUF, 'DEVICE_TEST'));
      assert.equal(set.mock.callCount() + flow.accounts.get('other').googleProtobufAPI.set.mock.callCount(), 1);
      assert.equal(get.mock.callCount() + flow.accounts.get('other').googleProtobufAPI.get.mock.callCount(), 1);
    });
  }

  test('protobuf thermostat cannot borrow its home or sensor readings from another account', async (context) => {
    let thermostat = structuredClone(fixtures.find((entry) => entry.name === 'thermostat').value);
    let views = new Map();
    let flow = await platformHarness(context, {
      type: DEVICE_TYPE.THERMOSTAT,
      value: {},
      map: (raw, changed) => {
        if (raw.DEVICE_TEST !== undefined) {
          views.set(raw.DEVICE_TEST.connection, structuredClone(raw));
        }
        return mapThermostat(undefined, raw, config, DEVICE_TYPE.THERMOSTAT, changed);
      },
    });
    flow.accounts.set('other', { name: 'Other', authorised: true });
    await flow.sendBatch(
      {
        source: DATA_SOURCE.PROTOBUF,
        isCurrent: () => true,
        changes: [
          { resourceId: 'STRUCTURE_HOME', value: structuredClone(home.value), fields: new Set(Object.keys(home.value)) },
          { resourceId: 'DEVICE_SENSOR', value: { currentTemperature: { value: 99 } }, fields: new Set(['currentTemperature']) },
        ],
      },
      'other',
    );
    thermostat.remote_comfort_sensing_settings = { associatedRcsSensors: [{ deviceId: { resourceId: 'DEVICE_SENSOR' } }] };
    await flow.send('DEVICE_TEST', thermostat);
    assert.equal(flow.device, undefined, 'another account cannot satisfy the required parent relationship');
    await flow.send('STRUCTURE_HOME', structuredClone(home.value));
    assert.equal(flow.registered.length, 1);
    assert.equal(views.get('account').DEVICE_SENSOR, undefined);
    assert.equal(views.get('account').STRUCTURE_HOME.connection, 'account');
    assert.equal(flow.device.deviceData.current_temperature, 21);
  });

  test('same-named homes retain independent account bindings without mutating configuration', async (context) => {
    let configurations = new Map();
    let flow = await platformHarness(context, {
      value: {},
      map: (raw, changed, settings) => {
        for (let value of Object.values(raw)) {
          configurations.set(value.connection, structuredClone(settings));
        }
        return {};
      },
    });
    flow.accounts.set('other', { name: 'Other', authorised: true });
    flow.platform.config.homes = [{ name: 'Home', exclude: true, elevation: 600 }];
    let configured = structuredClone(flow.platform.config.homes);
    for (let [owner, resourceId] of [
      ['account', 'STRUCTURE_A'],
      ['other', 'STRUCTURE_B'],
    ]) {
      await flow.sendBatch(
        {
          source: DATA_SOURCE.PROTOBUF,
          isCurrent: () => true,
          changes: [
            {
              resourceId,
              value: { structure_info: { name: 'Home' } },
              fields: new Set(['structure_info']),
              home: { name: 'Home', values: { protobuf_home_uuid: resourceId } },
            },
          ],
        },
        owner,
      );
    }
    assert.equal(configurations.get('account').homes[0].protobuf_home_uuid, 'STRUCTURE_A');
    assert.equal(configurations.get('other').homes[0].protobuf_home_uuid, 'STRUCTURE_B');
    assert.equal(configurations.get('account').homes[0].exclude, true);
    assert.equal(configurations.get('other').homes[0].elevation, 600);
    assert.deepEqual(flow.platform.config.homes, configured);
    await flow.sendBatch({
      source: DATA_SOURCE.PROTOBUF,
      isCurrent: () => true,
      changes: [
        {
          resourceId: 'STRUCTURE_A',
          value: { structure_mode: { structureMode: 'STRUCTURE_MODE_HOME' } },
          fields: new Set(['structure_mode']),
        },
      ],
    });
    assert.equal(configurations.get('account').homes[0].protobuf_home_uuid, 'STRUCTURE_A', 'partial updates retain home identity');
    assert.deepEqual(flow.platform.config.homes, configured);
  });

  for (let source of [DATA_SOURCE.PROTOBUF, DATA_SOURCE.HOMEGRAPH]) {
    for (let reverse of [false, true]) {
      test('same-named homes share one override within an account: ' + source + ', reverse=' + reverse, async (context) => {
        let settings = undefined;
        let flow = await platformHarness(context, {
          map: (raw, changed, config) => {
            settings = config;
            return {};
          },
        });
        flow.platform.config.homes = [{ name: 'Home', exclude: true }];
        flow.platform.config.devices = [{ serialNumber: 'INCLUDED', exclude: false }];
        let changes = ['A', 'B'].map((id) => {
          let resourceId = source === DATA_SOURCE.PROTOBUF ? 'STRUCTURE_' + id : id;
          return {
            resourceId,
            kind: 'STRUCTURE',
            value: {},
            fields: new Set([source === DATA_SOURCE.PROTOBUF ? 'structure_info' : 'home']),
            home: {
              name: id === 'A' ? ' home ' : 'HOME',
              values: source === DATA_SOURCE.PROTOBUF ? { protobuf_home_uuid: resourceId } : {},
            },
          };
        });
        if (reverse === true) {
          changes.reverse();
        }
        for (let change of changes) {
          await flow.sendBatch({ source, isCurrent: () => true, changes: [change] });
        }
        let ids = changes.map(({ resourceId }) =>
          source === DATA_SOURCE.PROTOBUF ? resourceId : getResourceKey('account', source, resourceId, 'STRUCTURE'),
        );
        for (let homeId of ids) {
          assert.equal(resolveDeviceOptions(settings, { nest_google_home_uuid: homeId }).excluded, true, homeId);
          assert.equal(resolveDeviceOptions(settings, { nest_google_home_uuid: homeId, serialNumber: 'INCLUDED' }).excluded, false);
        }
        await flow.sendBatch({
          source,
          isCurrent: () => true,
          changes: [{ resourceId: changes[0].resourceId, kind: 'STRUCTURE', remove: true, notify: true }],
        });
        assert.equal(resolveDeviceOptions(settings, { nest_google_home_uuid: ids[0] }).homeOptions, undefined);
        assert.equal(resolveDeviceOptions(settings, { nest_google_home_uuid: ids[1] }).excluded, true);
        assert.deepEqual(flow.platform.config.homes, [{ name: 'Home', exclude: true }]);
      });
    }

    for (let declared of [true, false]) {
      test(
        'accessory routes require both a declared relationship and the selected source: source=' + source + ', declared=' + declared,
        async (context) => {
          let target = source === DATA_SOURCE.PROTOBUF ? 'DEVICE_RELATED' : getResourceKey('account', source, 'related');
          let flow = await platformHarness(context, { relatedResources: declared === true ? [target] : [] });
          let ownSet = context.mock.method(flow.connection.googleProtobufAPI, 'set', async () => {});
          let ownGet = context.mock.method(flow.connection.googleProtobufAPI, 'get', async () => 'reading');
          let foreign = { get: context.mock.fn(async () => 'foreign'), set: context.mock.fn(async () => {}) };
          flow.connection.homegraphAPI = foreign;
          await flow.sendBatch({
            source,
            isCurrent: () => true,
            changes: [
              {
                resourceId: source === DATA_SOURCE.PROTOBUF ? target : 'related',
                value: {},
                fields: new Set(['fixture']),
              },
            ],
          });
          if (source === DATA_SOURCE.PROTOBUF && declared === true) {
            await flow.device.set({ uuid: target, temperature_scale: 'F' });
            assert.equal((await flow.device.get({ uuid: target, sample: true })).sample, 'reading');
            assert.equal(ownSet.mock.callCount(), 1);
            assert.equal(ownGet.mock.callCount(), 1);
          } else {
            await assert.rejects(flow.device.set({ uuid: target, temperature_scale: 'F' }), /authorised device account/);
            assert.equal(await flow.device.get({ uuid: target, sample: true }), undefined);
            assert.equal(ownSet.mock.callCount(), 0);
            assert.equal(ownGet.mock.callCount(), 0);
          }
          assert.equal(foreign.get.mock.callCount(), 0);
          assert.equal(foreign.set.mock.callCount(), 0);
        },
      );
    }
  }

  for (let sameAccount of [true, false]) {
    test('mapper source changes preserve cross-account policy: sameAccount=' + sameAccount, async (context) => {
      let selected = 'DEVICE_TEST';
      let full = true;
      let flow = await platformHarness(context, {
        type: DEVICE_TYPE.CAMERA,
        map: (raw) =>
          raw[selected] === undefined
            ? {}
            : {
                FIXTURE: {
                  full,
                  data: {
                    serialNumber: 'FIXTURE',
                    manufacturer: 'Nest',
                    model: 'Fixture',
                    softwareVersion: '1',
                    description: 'Fixture',
                    excluded: false,
                    nest_google_device_uuid: selected,
                  },
                },
              },
      });
      let accessory = flow.device.accessory;
      let services = accessory.services.map((service) => [service.UUID, service.subtype]);
      let api = { get: context.mock.fn(async () => 'registered-reading'), set: context.mock.fn(async () => {}) };
      let owner = sameAccount === true ? 'account' : 'other';
      if (sameAccount === false) {
        flow.accounts.set(owner, { name: 'Other', authorised: true, oauth2: 'fabricated-other' });
      }
      flow.accounts.get(owner).sources.set('FixtureSource', { api, priority: 2 });
      selected = getResourceKey(owner, 'FixtureSource', 'native', 'DEVICE');
      await flow.sendBatch(
        {
          source: 'FixtureSource',
          isCurrent: () => true,
          changes: [
            {
              resourceId: 'native',
              kind: 'DEVICE',
              value: {},
              fields: new Set(['fixture']),
            },
          ],
        },
        owner,
      );
      assert.equal(flow.device.deviceData.nest_google_device_uuid, selected);
      assert.equal(flow.device.accessory, accessory);
      assert.equal((await flow.device.get({ uuid: selected, sample: true })).sample, 'registered-reading');
      await flow.device.set({ uuid: selected, sample: false });
      assert.deepEqual(api.set.mock.calls[0].arguments, ['native', { sample: false }]);
      let previous = selected;
      selected = 'DEVICE_TEST';
      full = false;
      await flow.send('DEVICE_TEST', { fixture: { partial: true } });
      assert.equal(flow.device.deviceData.nest_google_device_uuid, previous, 'partial mappings cannot replace the selected resource');
      full = true;
      await flow.send('DEVICE_TEST', { fixture: { late: true } });
      let expected = sameAccount === true ? getResourceKey('account', DATA_SOURCE.PROTOBUF, 'DEVICE_TEST') : previous;
      assert.equal(flow.device.deviceData.nest_google_device_uuid, expected);
      assert.equal(flow.device.accessory, accessory);
      assert.deepEqual(
        accessory.services.map((service) => [service.UUID, service.subtype]),
        services,
      );
      assert.equal(flow.registered.length, 1);
      assert.equal(flow.removed.length, 0);
      assert.equal(flow.device.deviceData.apiAccess.oauth2, flow.accounts.get(owner).oauth2);
      assert.equal(flow.device.deviceData.apiAccess.resourceId, sameAccount === true ? 'DEVICE_TEST' : 'native');
      let protobuf = flow.connection.googleProtobufAPI;
      let get = context.mock.method(protobuf, 'get', async () => 'protobuf-reading');
      let set = context.mock.method(protobuf, 'set', async () => {});
      await flow.device.set({ uuid: expected, sample: true });
      assert.equal(
        (await flow.device.get({ uuid: expected, sample: true })).sample,
        sameAccount === true ? 'protobuf-reading' : 'registered-reading',
      );
      assert.equal(set.mock.callCount(), sameAccount === true ? 1 : 0);
      assert.equal(get.mock.callCount(), sameAccount === true ? 1 : 0);
      if (sameAccount === true) {
        assert.deepEqual(set.mock.calls[0].arguments, ['DEVICE_TEST', { sample: true }]);
        await assert.rejects(flow.device.set({ uuid: previous, sample: false }), /authorised device account/);
        assert.equal(api.set.mock.callCount(), 1, 'retired source routes cannot receive commands');
      }
    });
  }
}

test('camera IDs bypass a pending snapshot and reject stale account reads', async (context) => {
  let flow = await platformHarness(context, { type: DEVICE_TYPE.CAMERA });
  let uuid = flow.device.deviceData.nest_google_device_uuid;
  let snapshot = Promise.withResolvers();
  let entered = Promise.withResolvers();
  let ids = { googleDeviceId: 'fixture-google', streamingDeviceId: 'DEVICE_TEST' };
  let get = context.mock.method(flow.connection.googleProtobufAPI, 'get', async (id, key) => {
    if (key === 'camera_snapshot') {
      entered.resolve();
      return snapshot.promise;
    }
    return ids;
  });
  let capture = flow.device.get({ uuid, camera_snapshot: true });
  await entered.promise;
  let access = flow.device.deviceData.apiAccess;
  let lookup = flow.device.read({ uuid, camera_ids: true }, access);
  try {
    await setImmediate();
    assert.deepEqual(get.mock.calls.map((call) => call.arguments[1]), ['camera_snapshot', 'camera_ids']);
    assert.deepEqual(await lookup, { uuid, camera_ids: ids });
  } finally {
    snapshot.resolve('image');
    await capture;
  }

  assert.equal(await flow.device.read({ uuid: 'other', camera_ids: true }, access), undefined);
  assert.equal(get.mock.callCount(), 2);

  for (let change of [{ authorised: false }, { oauth2: 'fixture-refreshed' }]) {
    let pending = Promise.withResolvers();
    get.mock.mockImplementationOnce(() => pending.promise);
    let stale = flow.device.read({ uuid, camera_ids: true }, access);
    Object.assign(flow.connection, change);
    pending.resolve(ids);
    assert.equal(await stale, undefined);
    assert.equal(await flow.device.read({ uuid, camera_ids: true }, access), undefined);
    flow.connection.authorised = true;
  }
  assert.equal(get.mock.callCount(), 4);
});

// Camera setup starts buffering during ADD's forced UPDATE, before publication finishes.
test('camera identity GETs are routed during ADD and its initial UPDATE', async (context) => {
  let entered = Promise.withResolvers();
  let release = Promise.withResolvers();
  context.after(() => release.resolve());
  let duringAdd = undefined;
  let duringUpdate = undefined;
  let flow = await platformHarness(context, {
    type: DEVICE_TYPE.CAMERA,
    onAdd: async (device) => {
      entered.resolve();
      await release.promise;
      let query = () => device.get({ uuid: device.deviceData.nest_google_device_uuid, camera_ids: true });
      duringAdd = await query();
      HomeKitDevice.message(device.uuid, HomeKitDevice.UPDATE, async () => {
        duringUpdate = await query();
      });
    },
  });
  await entered.promise;
  let ids = { googleDeviceId: 'fixture-google', streamingDeviceId: 'DEVICE_TEST' };
  let get = context.mock.method(flow.connection.googleProtobufAPI, 'get', async () => ids);
  release.resolve();
  await setImmediate();
  assert.deepEqual(duringAdd?.camera_ids, ids);
  assert.deepEqual(duringUpdate?.camera_ids, ids);
  assert.ok(get.mock.calls.length >= 2);
  assert.deepEqual(get.mock.calls[0].arguments, ['DEVICE_TEST', 'camera_ids', undefined]);
  assert.equal(flow.registered.length, 1);
  assert.equal(flow.removed.length, 0);
});

for (let cached of [false, true]) {
  test('failed ADD retries the same instance and preserves services: cached=' + cached, async (context) => {
    let attempts = 0;
    let accessory = new hap.Accessory('Cached', HomeKitDevice.generateUUID(HomeKitDevice.PLUGIN_NAME, { hap }, 'FIXTURE'));
    let flow = await platformHarness(context, {
      cachedAccessories: cached === true ? [accessory] : [],
      onAdd: (device) => {
        device.addService(hap.Service.MotionSensor, '', 1);
        if (++attempts === 1) {
          throw new Error('fabricated transient setup failure');
        }
      },
    });
    let original = flow.device;
    let originalAccessory = original.accessory;
    let service = originalAccessory.getService(hap.Service.MotionSensor);
    let set = context.mock.method(flow.connection.googleProtobufAPI, 'set', async () => {});
    let setting = { uuid: flow.device.deviceData.nest_google_device_uuid, streaming_enabled: false };
    await assert.rejects(flow.device.set(setting), /available authorised device account/);
    assert.equal(set.mock.callCount(), 0);
    await flow.send('DEVICE_TEST', { fixture: { changed: true } });
    await flow.device.set(setting);
    assert.equal(set.mock.callCount(), 1);
    assert.equal(attempts, 2);
    assert.equal(runtime.devices.length, 1);
    assert.equal(flow.device, original);
    assert.equal(flow.device.accessory, originalAccessory);
    assert.equal(flow.device.accessory.getService(hap.Service.MotionSensor), service);
    assert.equal(flow.registered.length, cached === true ? 0 : 1);
    assert.equal(flow.removed.length, 0);
    assert.equal(
      flow.logs.some((entry) => entry.some((value) => String(value).includes('Device UUID is already registered'))),
      false,
    );
  });
}

test('removal retires a pending failed setup and permits rediscovery', async (context) => {
  let attempts = 0;
  let flow = await platformHarness(context, {
    onAdd: () => {
      if (++attempts === 1) {
        throw new Error('fabricated ADD failure');
      }
    },
  });
  await flow.consume({ resourceMetas: [{ resourceId: 'DEVICE_TEST', status: 'REMOVED' }] });
  await setImmediate();
  assert.equal(flow.removed.length, 1);
  await flow.send('DEVICE_TEST', { fixture: { returned: true } });
  assert.equal(attempts, 2);
  assert.equal(runtime.devices.length, 2);
});

test('failed camera setup reads refreshed credentials on retry without queueing updates into ADD', async (context) => {
  let attempts = 0;
  let flow = await platformHarness(context, {
    type: DEVICE_TYPE.CAMERA,
    onAdd: () => {
      if (++attempts === 1) {
        throw new Error('fabricated setup failure');
      }
    },
  });
  let instance = flow.device;
  runtime.messages.length = 0;
  flow.connection.oauth2 = 'refreshed-during-failed-setup';
  await flow.authorise('account', flow.connection, { wasAuthorised: true });
  assert.equal(runtime.messages.length, 0);
  await flow.send('DEVICE_TEST', { fixture: { retry: true } });
  assert.equal(flow.device, instance);
  assert.equal(attempts, 2);
  assert.equal(instance.deviceData.apiAccess.oauth2, 'refreshed-during-failed-setup');
  assert.equal(flow.registered.length, 1);
});

for (let owner of ['account', 'other']) {
  test('failed setup follows a newly selected source through one record: owner=' + owner, async (context) => {
    let selected = 'DEVICE_TEST';
    let attempts = 0;
    let reading = undefined;
    let flow = await platformHarness(context, {
      type: DEVICE_TYPE.CAMERA,
      map: (raw) =>
        raw[selected] === undefined
          ? {}
          : {
              FIXTURE: {
                full: true,
                data: {
                  serialNumber: 'FIXTURE',
                  manufacturer: 'Nest',
                  model: 'Fixture',
                  softwareVersion: '1',
                  description: 'Fixture',
                  excluded: false,
                  nest_google_device_uuid: selected,
                },
              },
            },
      onAdd: async (device) => {
        if (++attempts === 1) {
          throw new Error('fabricated setup failure');
        }
        reading = await device.get({ uuid: device.deviceData.nest_google_device_uuid, sample: true });
      },
    });
    let instance = flow.device;
    let originalId = instance.deviceData.nest_google_device_uuid;
    if (owner === 'other') {
      flow.accounts.set(owner, { name: 'Other', authorised: true, oauth2: 'other-fixture' });
    }
    let api = { get: context.mock.fn(async () => 'new-source'), set: context.mock.fn(async () => {}) };
    flow.accounts.get(owner).sources.set('FixtureSource', { api, priority: 2 });
    selected = getResourceKey(owner, 'FixtureSource', 'native', 'DEVICE');
    await flow.sendBatch(
      {
        source: 'FixtureSource',
        isCurrent: () => true,
        changes: [{ resourceId: 'native', kind: 'DEVICE', value: {}, fields: new Set(['fixture']) }],
      },
      owner,
    );
    assert.equal(attempts, 2);
    assert.equal(flow.device, instance);
    assert.equal(reading.sample, 'new-source');
    assert.deepEqual(api.get.mock.calls[0].arguments, ['native', 'sample', undefined]);
    await instance.set({ uuid: selected, sample: false });
    assert.equal(api.set.mock.callCount(), 1);
    assert.equal(await instance.get({ uuid: originalId, sample: true }), undefined);
    await assert.rejects(instance.set({ uuid: originalId, sample: true }), /available authorised device account/);
    assert.equal(flow.registered.length, 1);
    assert.equal(flow.removed.length, 0);
  });
}
