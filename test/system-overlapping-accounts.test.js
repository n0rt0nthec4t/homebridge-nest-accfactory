// Overlapping account fixtures follow real mapping, cache commits and accessory
// routing. Cloud replies and transports are fabricated; no Google requests run.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DATA_SOURCE, DEVICE_TYPE } from '../src/consts.js';
import { getResourceKey } from '../src/utils.js';
import { config, fixtures, home } from './helpers/discovery-fixtures.js';
import { platformHarness } from './helpers/platform-harness.js';
import { importSource } from './helpers/import-source.js';

let { processRawData: mapCamera } = await importSource(new URL('../src/plugins/camera.js', import.meta.url));
let { processRawData: mapThermostat } = await importSource(new URL('../src/plugins/thermostat.js', import.meta.url));
let camera = fixtures.find((entry) => entry.name === 'camera');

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
      cameraAuth: { token: 'fabricated-other-camera' },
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
    assert.equal(flow.device.deviceData.apiAccess.token, flow.accounts.get(first).cameraAuth.token);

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
    assert.equal(flow.device.deviceData.apiAccess.token, flow.accounts.get(second).cameraAuth.token);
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

test('System uses registered source policy without interpreting protocol names', async (context) => {
  let selected = 'DEVICE_TEST';
  let flow = await platformHarness(context, {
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
  });
  let accessory = flow.device.accessory;
  let api = { get: context.mock.fn(async () => 'registered-reading'), set: context.mock.fn(async () => {}) };
  flow.connection.sources.set('FixtureSource', { api, priority: 2 });
  selected = getResourceKey('account', 'FixtureSource', 'native', 'DEVICE');
  await flow.sendBatch({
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
  });
  assert.equal(flow.device.deviceData.nest_google_device_uuid, selected);
  assert.equal(flow.device.accessory, accessory);
  assert.equal((await flow.device.get({ uuid: selected, sample: true })).sample, 'registered-reading');
  await flow.device.set({ uuid: selected, sample: false });
  assert.deepEqual(api.set.mock.calls[0].arguments, ['native', { sample: false }]);
  selected = 'DEVICE_TEST';
  await flow.send('DEVICE_TEST', { fixture: { late: true } });
  assert.notEqual(
    flow.device.deviceData.nest_google_device_uuid,
    getResourceKey('account', DATA_SOURCE.PROTOBUF, 'DEVICE_TEST'),
    'a lower-priority source cannot displace the selected owner',
  );
});
