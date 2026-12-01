// Physical identity discovery reuses plugin field maps without sessions, accessories or media.
import assert from 'node:assert/strict';
import test from 'node:test';
import { importSource } from './helpers/import-source.js';
import { fixtures, config, home } from './helpers/discovery-fixtures.js';
import { DATA_SOURCE, DEVICE_TYPE } from '../src/consts.js';
import { getResourceKey } from '../src/utils.js';
import { createMappingContext } from '../src/translator.js';

const { buildDeviceIdentity, discoverDevices, loadDeviceModules } = await importSource(new URL('../src/devices.js', import.meta.url));
const modules = new Map();
for (const name of ['camera', 'doorbell', 'floodlight', 'thermostat', 'protect', 'lock', 'tempsensor', 'heatlink']) {
  const module = await importSource(new URL('../src/plugins/' + name + '.js', import.meta.url));
  modules.set(module.default.TYPE, module);
}

for (const fixture of fixtures.filter((entry) => modules.has(entry.type) === true)) {
  test('protobuf identity matches the operational mapper: ' + fixture.name, () => {
    const raw = {
      STRUCTURE_HOME: structuredClone(home),
      DEVICE_TEST: { source: DATA_SOURCE.PROTOBUF, value: structuredClone(fixture.value) },
    };
    const module = modules.get(fixture.type);
    const expected = Object.values(module.processRawData(undefined, raw, config, fixture.type))[0].data;
    const before = structuredClone(raw);
    assert.deepEqual(module.identifyDevice(raw, 'DEVICE_TEST', fixture.type), {
      serialNumber: expected.serialNumber,
      name: expected.description,
      type: expected.type,
    });
    assert.deepEqual(raw, before);
    raw.STRUCTURE_HOME.home = { name: ' Lawson ', values: { private: 'not projected' } };
    assert.equal(module.identifyDevice(raw, 'DEVICE_TEST', fixture.type).homeName, 'Lawson');
    assert.equal(discoverDevices(raw, new Map([[fixture.type, module]]))[0].homeName, 'Lawson');
    delete raw.STRUCTURE_HOME.home;
    // Offline/unready devices still have identities. No media capabilities are needed.
    delete raw.DEVICE_TEST.value.streaming_protocol;
    delete raw.DEVICE_TEST.value.configuration_done;
    assert.equal(module.identifyDevice(raw, 'DEVICE_TEST', fixture.type).serialNumber, expected.serialNumber);
    assert.equal(module.identifyDevice(raw, 'DEVICE_TEST', 'Unsupported'), undefined);
    for (const key of ['OTHER', undefined, 12]) {
      assert.equal(module.identifyDevice(raw, key, fixture.type), undefined);
    }
    raw.DEVICE_TEST.source = 'Unsupported';
    assert.equal(module.identifyDevice(raw, 'DEVICE_TEST', fixture.type), undefined);
  });
}

for (const [type, cloudType, model] of [
  [DEVICE_TYPE.CAMERA, 'CAMERA', 'Nest Cam'],
  [DEVICE_TYPE.DOORBELL, 'DOORBELL', 'Nest Doorbell'],
  [DEVICE_TYPE.FLOODLIGHT, 'CAMERA', 'Nest Cam with Floodlight'],
  [DEVICE_TYPE.THERMOSTAT, 'THERMOSTAT', 'Nest Thermostat'],
  [DEVICE_TYPE.PROTECT, 'SMOKE_DETECTOR', 'Nest Protect'],
  [DEVICE_TYPE.LOCK, 'LOCK', 'Nest x Yale Lock'],
  [DEVICE_TYPE.TEMPSENSOR, 'SENSOR', 'Nest Temperature Sensor'],
  [DEVICE_TYPE.HEATLINK, 'SENSOR', 'Heat Link E'],
]) {
  test('HomeGraph physical identity without operational traits: ' + type, () => {
    const key = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'device');
    const lightKey = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'light');
    const raw = {
      [getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'home', 'STRUCTURE')]: {
        connection: 'account',
        source: DATA_SOURCE.HOMEGRAPH,
        value: { home: { uuid: 'home', rooms: [{ uuid: 'room', name: 'Kitchen' }] } },
      },
      [key]: {
        connection: 'account',
        source: DATA_SOURCE.HOMEGRAPH,
        value: {
          structureId: 'home',
          roomId: 'room',
          technicalInformation: { serialNumber: ' serial ' },
          googleHome: {
            type: 'action.devices.types.' + cloudType,
            displayName: 'Device',
            hardware: { model },
            id: { thirdPartyId: { idType: 'nest-home-assistant-prod' } },
          },
          ...(type === DEVICE_TYPE.FLOODLIGHT ? { floodlightId: 'light' } : {}),
        },
      },
      [lightKey]: {
        connection: 'account',
        source: DATA_SOURCE.HOMEGRAPH,
        value: {
          structureId: 'home',
          googleHome: { type: 'action.devices.types.LIGHT', id: { thirdPartyId: { idType: 'nest-home-assistant-prod' } } },
        },
      },
    };
    const before = structuredClone(raw);
    const module = modules.get(type);
    assert.deepEqual(module.identifyDevice(raw, key, type), { serialNumber: 'SERIAL', name: 'Device - Kitchen', type });
    assert.deepEqual(raw, before);
    const entries = discoverDevices(raw, new Map([[type, module]]));
    assert.deepEqual(entries, [{ serialNumber: 'SERIAL', name: 'Device - Kitchen', type }]);
    const homeKey = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'home', 'STRUCTURE');
    raw[homeKey].home = { name: 'Lawson', values: { private: 'not projected' } };
    assert.deepEqual(discoverDevices(raw, new Map([[type, module]])), [
      { serialNumber: 'SERIAL', name: 'Device - Kitchen', type, homeName: 'Lawson' },
    ]);
    delete raw[homeKey].home;
    for (const serial of [undefined, '', 12]) {
      raw[key].value.technicalInformation.serialNumber = serial;
      assert.equal(module.identifyDevice(raw, key, type), undefined);
    }
    raw[key].value.technicalInformation.serialNumber = 'SERIAL';

    // A malformed name must not erase the runtime's serial candidate. The
    // discovery list remains strict and excludes identities without usable names.
    raw[key].value.googleHome.names = { nicknames: 12 };
    assert.equal(module.identifyDevice(raw, key, type).serialNumber, 'SERIAL');
    assert.equal(module.identifyDevice(raw, key, type).name, undefined);
    assert.deepEqual(discoverDevices(raw, new Map([[type, module]])), []);
    const partial = module.processRawData(undefined, raw, config, type);
    if (type !== DEVICE_TYPE.TEMPSENSOR) {
      assert.equal(partial.SERIAL.data.serialNumber, 'SERIAL');
      assert.equal(partial.SERIAL.full, false);
    } else {
      assert.deepEqual(partial, {}, 'temperature sensors still require their operational fields');
    }
    delete raw[key].value.googleHome.names;
    raw[key].value.googleHome.id.thirdPartyId.idType = 'other-provider';
    assert.equal(module.identifyDevice(raw, key, type), undefined);
    if (type === DEVICE_TYPE.HEATLINK || type === DEVICE_TYPE.TEMPSENSOR) {
      raw[key].value.googleHome.id.thirdPartyId.idType = 'nest-provider';
      raw[key].value.googleHome.hardware.model = 'Unrelated sensor';
      assert.equal(module.identifyDevice(raw, key, type), undefined);
    }
  });
}

test('protobuf temperature sensor identity does not require a ready thermostat or current temperature', () => {
  const raw = {
    DEVICE_SENSOR: {
      source: DATA_SOURCE.PROTOBUF,
      value: {
        device_info: { typeName: 'nest.resource.NestKryptoniteResource' },
        device_identity: { serialNumber: 'sensor' },
        label: { label: 'Bedroom sensor' },
      },
    },
  };
  assert.deepEqual(modules.get(DEVICE_TYPE.TEMPSENSOR).identifyDevice(raw, 'DEVICE_SENSOR'), {
    serialNumber: 'SENSOR',
    name: 'Bedroom sensor',
    type: DEVICE_TYPE.TEMPSENSOR,
  });
});

test('identity projection retains serial candidates without names and skips operational resolvers', () => {
  const map = {
    serialNumber: { google: { translate: () => ' serial ' } },
    description: { google: { translate: () => ' Device ' } },
    operational: { required: true, google: { translate: () => assert.fail('operational resolver called') } },
  };
  const context = createMappingContext({}, 'DEVICE_TEST', { google: {} });
  assert.deepEqual(buildDeviceIdentity(map, context, 'Camera'), { serialNumber: 'SERIAL', name: 'Device', type: 'Camera' });
  assert.equal(buildDeviceIdentity({ ...map, serialNumber: {} }, context, 'Camera'), undefined);
  assert.deepEqual(buildDeviceIdentity({ ...map, description: {} }, context, 'Camera'), {
    serialNumber: 'SERIAL',
    name: undefined,
    type: 'Camera',
  });
  assert.equal(buildDeviceIdentity(map, context, undefined), undefined);
});

test('registry collects isolated views and deduplicates physical serials using account source policy', () => {
  const fixture = fixtures.find((entry) => entry.name === 'lock');
  const raw = {};
  for (const account of ['first', 'second']) {
    raw[getResourceKey(account, DATA_SOURCE.PROTOBUF, 'device')] = {
      connection: account,
      source: DATA_SOURCE.PROTOBUF,
      mappingId: 'DEVICE_LOCK',
      value: { ...structuredClone(fixture.value), label: { label: account } },
    };
    raw[getResourceKey(account, DATA_SOURCE.PROTOBUF, 'home', 'STRUCTURE')] = {
      connection: account,
      source: DATA_SOURCE.PROTOBUF,
      mappingId: 'STRUCTURE_HOME',
      value: structuredClone(home.value),
    };
  }
  raw[getResourceKey('first', DATA_SOURCE.HOMEGRAPH, 'lock')] = {
    connection: 'first',
    source: DATA_SOURCE.HOMEGRAPH,
    value: {
      structureId: 'home',
      roomId: 'room',
      technicalInformation: { serialNumber: 'TEST' },
      googleHome: { type: 'action.devices.types.LOCK', displayName: 'Preferred', id: { thirdPartyId: { idType: 'nest-provider' } } },
    },
  };
  // This room belongs to another account and cannot influence the preferred name.
  raw[getResourceKey('second', DATA_SOURCE.HOMEGRAPH, 'home', 'STRUCTURE')] = {
    connection: 'second',
    source: DATA_SOURCE.HOMEGRAPH,
    home: { name: 'Foreign home' },
    value: { home: { uuid: 'home', rooms: [{ uuid: 'room', name: 'Foreign' }] } },
  };
  const registry = new Map([[DEVICE_TYPE.LOCK, modules.get(DEVICE_TYPE.LOCK)]]);
  const before = structuredClone(raw);
  const accounts = new Map([['first', { sources: new Map([[DATA_SOURCE.HOMEGRAPH, { priority: 5 }]]) }]]);
  assert.deepEqual(discoverDevices(raw, registry, accounts), [{ serialNumber: 'TEST', name: 'Preferred', type: DEVICE_TYPE.LOCK }]);
  assert.deepEqual(raw, before);
  assert.equal(discoverDevices(raw, registry)[0].name, 'first - Kitchen');
});

test('malformed snapshots and plugin failures do not expose raw data or prevent other identities', () => {
  for (const invalid of [null, undefined, [], 12]) {
    assert.deepEqual(discoverDevices(invalid, modules), []);
  }
  assert.deepEqual(discoverDevices({}, undefined), []);
  const registry = new Map([
    ['Ignored', {}],
    [
      'Broken',
      {
        identifyDevice() {
          throw new Error('fabricated-secret');
        },
      },
    ],
    [DEVICE_TYPE.LOCK, modules.get(DEVICE_TYPE.LOCK)],
  ]);
  const raw = {
    invalid: { source: DATA_SOURCE.PROTOBUF, value: null },
    missing: {},
    DEVICE_LOCK: { source: DATA_SOURCE.PROTOBUF, value: structuredClone(fixtures.find((entry) => entry.name === 'lock').value) },
  };
  const logs = [];
  assert.equal(discoverDevices(raw, registry, undefined, { warn: (...args) => logs.push(args) }).length, 1);
  assert.equal(JSON.stringify(logs).includes('fabricated-secret'), false);
});

test('module loading exposes identity functions without constructing accessories', async () => {
  const registry = await loadDeviceModules(undefined, 'plugins');
  for (const type of modules.keys()) {
    assert.equal(typeof registry.get(type)?.identifyDevice, 'function');
  }
});

test('temperature sensor identity also accepts an explicit thermostat association without a type name', () => {
  const raw = {
    DEVICE_SENSOR: {
      source: DATA_SOURCE.PROTOBUF,
      connection: 'account',
      value: {
        device_identity: { serialNumber: 'sensor' },
        label: { label: 'Bedroom' },
      },
    },
    DEVICE_PARENT: {
      source: DATA_SOURCE.PROTOBUF,
      connection: 'account',
      value: {
        device_info: { typeName: 'nest.resource.NestLearningThermostat3Resource' },
        remote_comfort_sensing_settings: { associatedRcsSensors: [{ deviceId: { resourceId: 'DEVICE_SENSOR' } }] },
      },
    },
  };
  const module = modules.get(DEVICE_TYPE.TEMPSENSOR);
  assert.equal(module.identifyDevice(raw, 'DEVICE_SENSOR').serialNumber, 'SENSOR');
  raw.DEVICE_PARENT.connection = 'foreign';
  assert.equal(module.identifyDevice(raw, 'DEVICE_SENSOR'), undefined);
});

test('floodlight family waits for missing type evidence rather than publishing an ambiguous identity', () => {
  const module = modules.get(DEVICE_TYPE.CAMERA);
  const raw = {
    DEVICE_CAMERA: {
      source: DATA_SOURCE.PROTOBUF,
      value: {
        device_info: { typeName: 'google.resource.NeonQuartzResource' },
        device_identity: { serialNumber: 'CAMERA' },
        label: { label: 'Camera' },
      },
    },
  };
  assert.equal(module.identifyDevice(raw, 'DEVICE_CAMERA').serialNumber, 'CAMERA');
  assert.equal(module.identifyDevice(raw, 'DEVICE_CAMERA', DEVICE_TYPE.CAMERA), undefined);
  assert.deepEqual(discoverDevices(raw, new Map([[DEVICE_TYPE.CAMERA, module]])), []);
});

test('collector ignores malformed aliases, values and plugin identity results', () => {
  const raw = {
    badAlias: { source: DATA_SOURCE.PROTOBUF, mappingId: 1, value: {} },
    badValue: { source: DATA_SOURCE.PROTOBUF, value: [] },
    DEVICE_BAD: { source: DATA_SOURCE.PROTOBUF, value: {} },
  };
  for (const identity of [
    undefined,
    {},
    { serialNumber: 'X', name: '', type: DEVICE_TYPE.LOCK },
    { serialNumber: 'X', name: 'Name', type: 'other' },
  ]) {
    assert.deepEqual(discoverDevices(raw, new Map([[DEVICE_TYPE.LOCK, { identifyDevice: () => identity }]])), []);
  }
});

for (const name of ['weather', 'homeaway']) {
  const module = await importSource(new URL('../src/plugins/' + name + '.js', import.meta.url));
  const type = module.default.TYPE;
  for (const source of [DATA_SOURCE.PROTOBUF, DATA_SOURCE.HOMEGRAPH]) {
    test('home-derived identity retains runtime serial without operational readings: ' + name + ' / ' + source, () => {
      const key = source === DATA_SOURCE.PROTOBUF ? 'STRUCTURE_HOME' : getResourceKey('account', source, 'home', 'STRUCTURE');
      const raw = {
        [key]: {
          source,
          connection: 'account',
          value:
            source === DATA_SOURCE.PROTOBUF
              ? {
                  structure_info: { rtsStructureId: 'structure.home', name: 'Home' },
                  structure_location: { city: { value: 'City' }, state: { value: 'State' } },
                  weather: { current_temperature: 20 },
                  structure_mode: { structureMode: 'STRUCTURE_MODE_HOME' },
                }
              : {
                  home: {
                    uuid: 'home',
                    name: 'Home',
                    weather: { current_temperature: 20 },
                    address: { addressComponents: { city: 'City', state: 'State' } },
                    traits: [
                      {
                        name: 'home.platform.traits.AreaPresenceStateTrait',
                        fields: {
                          presenceState: { stringValue: 'PRESENCE_STATE_OCCUPIED' },
                        },
                      },
                    ],
                  },
                },
        },
      };
      const full = Object.values(module.processRawData(undefined, raw, config, type))[0];
      assert.equal(full.full, true);
      const expected = { serialNumber: full.data.serialNumber, name: full.data.description, type };
      assert.deepEqual(module.identifyDevice(raw, key), expected);
      assert.equal(expected.name, 'City - State');
      raw[key].home = { name: 'Home' };
      assert.deepEqual(discoverDevices(raw, new Map([[type, module]])), [{ ...expected, homeName: 'Home' }]);
      delete raw[key].home;

      delete raw[key].value.weather;
      delete raw[key].value.structure_mode;
      if (source === DATA_SOURCE.HOMEGRAPH) {
        delete raw[key].value.home.weather;
        delete raw[key].value.home.traits;
      }
      const before = structuredClone(raw);
      assert.deepEqual(module.identifyDevice(raw, key), expected);
      assert.deepEqual(discoverDevices(raw, new Map([[type, module]])), [expected]);
      const partial = module.processRawData(undefined, raw, config, type)[expected.serialNumber];
      assert.equal(partial.data.serialNumber, expected.serialNumber);
      assert.equal(partial.full, false);
      assert.deepEqual(raw, before);
      assert.equal(module.identifyDevice(raw, key, 'Unsupported'), undefined);
      assert.equal(module.identifyDevice(raw, 'DEVICE_HOME'), undefined);
      raw[key].source = 'Unsupported';
      assert.equal(module.identifyDevice(raw, key), undefined);
      raw[key].source = source;
      if (source === DATA_SOURCE.PROTOBUF) {
        delete raw[key].value.structure_info.rtsStructureId;
      } else {
        delete raw[key].value.home.uuid;
      }
      assert.equal(module.identifyDevice(raw, key), undefined);
      assert.deepEqual(module.processRawData(undefined, raw, config, type), {});
    });
  }
}

test('one home provides distinct Weather and Home/Away discovery entries through the registry', async () => {
  const registry = await loadDeviceModules(undefined, 'plugins');
  const raw = {
    STRUCTURE_HOME: {
      source: DATA_SOURCE.PROTOBUF,
      value: {
        structure_info: { rtsStructureId: 'structure.home', name: 'Home' },
      },
    },
  };
  const entries = discoverDevices(raw, registry);
  assert.deepEqual(new Set(entries.map((entry) => entry.type)), new Set([DEVICE_TYPE.WEATHER, DEVICE_TYPE.HOMEAWAY]));
  assert.equal(new Set(entries.map((entry) => entry.serialNumber)).size, 2);
  assert.equal(
    entries.every((entry) => entry.name === 'Home'),
    true,
  );
});

function protobufSensorHomeFixture() {
  return {
    STRUCTURE_HOME: { source: DATA_SOURCE.PROTOBUF, connection: 'account', value: {}, home: { name: 'Lawson' } },
    DEVICE_PARENT: {
      source: DATA_SOURCE.PROTOBUF,
      connection: 'account',
      value: {
        device_info: { typeName: 'nest.resource.NestLearningThermostat3Resource', pairerId: { resourceId: 'STRUCTURE_HOME' } },
        remote_comfort_sensing_settings: { associatedRcsSensors: [{ deviceId: { resourceId: 'DEVICE_SENSOR' } }] },
      },
    },
    DEVICE_SENSOR: {
      source: DATA_SOURCE.PROTOBUF,
      connection: 'account',
      value: {
        device_info: { typeName: 'nest.resource.NestKryptoniteResource' },
        device_identity: { serialNumber: 'sensor' },
        label: { label: 'Bedroom' },
      },
    },
  };
}

for (const relation of ['thermostat', 'direct', 'untyped', 'parent-pairer-missing']) {
  test('protobuf sensor discovery resolves its home before operational traits: ' + relation, () => {
    const raw = protobufSensorHomeFixture();
    if (relation === 'direct') {
      delete raw.DEVICE_PARENT;
    }
    if (relation === 'untyped') {
      delete raw.DEVICE_SENSOR.value.device_info.typeName;
    }
    if (relation === 'parent-pairer-missing') {
      delete raw.DEVICE_PARENT.value.device_info.pairerId;
    }
    if (relation === 'direct' || relation === 'parent-pairer-missing') {
      raw.DEVICE_SENSOR.value.device_info.pairerId = { resourceId: 'STRUCTURE_HOME' };
    }
    const before = structuredClone(raw);
    const registry = new Map([[DEVICE_TYPE.TEMPSENSOR, modules.get(DEVICE_TYPE.TEMPSENSOR)]]);
    assert.deepEqual(discoverDevices(raw, registry), [
      { serialNumber: 'SENSOR', name: 'Bedroom', type: DEVICE_TYPE.TEMPSENSOR, homeName: 'Lawson' },
    ]);
    assert.deepEqual(raw, before);
    assert.equal(raw.DEVICE_PARENT?.value.configuration_done, undefined);
    assert.equal(raw.DEVICE_SENSOR.value.current_temperature, undefined);
  });
}

for (const foreign of [
  'parent-account',
  'parent-source',
  'home-account',
  'home-source',
  'direct-home-account',
  'direct-home-source',
  'ambiguous-home',
  'unresolved-second-home',
  'malformed-association',
]) {
  test('protobuf sensor discovery never guesses a foreign or ambiguous home: ' + foreign, () => {
    const raw = protobufSensorHomeFixture();
    if (foreign.startsWith('direct-') === true) {
      delete raw.DEVICE_PARENT;
      raw.DEVICE_SENSOR.value.device_info.pairerId = { resourceId: 'STRUCTURE_HOME' };
      if (foreign === 'direct-home-account') {
        raw.STRUCTURE_HOME.connection = 'foreign';
      } else {
        raw.STRUCTURE_HOME.source = DATA_SOURCE.HOMEGRAPH;
      }
    }
    if (foreign === 'malformed-association') {
      raw.DEVICE_PARENT.value.remote_comfort_sensing_settings.associatedRcsSensors = {};
    }
    if (foreign === 'parent-account') {
      raw.DEVICE_PARENT.connection = 'foreign';
    }
    if (foreign === 'parent-source') {
      raw.DEVICE_PARENT.source = DATA_SOURCE.HOMEGRAPH;
    }
    if (foreign === 'home-account') {
      raw.STRUCTURE_HOME.connection = 'foreign';
    }
    if (foreign === 'home-source') {
      raw.STRUCTURE_HOME.source = DATA_SOURCE.HOMEGRAPH;
    }
    if (foreign === 'ambiguous-home' || foreign === 'unresolved-second-home') {
      raw.DEVICE_OTHER_PARENT = structuredClone(raw.DEVICE_PARENT);
      raw.DEVICE_OTHER_PARENT.value.device_info.pairerId.resourceId = 'STRUCTURE_OTHER';
      raw.DEVICE_SENSOR.value.device_info.pairerId = { resourceId: 'STRUCTURE_HOME' };
      if (foreign === 'ambiguous-home') {
        raw.STRUCTURE_OTHER = { ...structuredClone(raw.STRUCTURE_HOME), home: { name: 'Other' } };
      }
    }
    assert.equal(modules.get(DEVICE_TYPE.TEMPSENSOR).identifyDevice(raw, 'DEVICE_SENSOR').homeName, undefined);
  });
}

test('protobuf sensor discovery accepts multiple associated thermostats in one home', () => {
  const raw = protobufSensorHomeFixture();
  raw.DEVICE_OTHER_PARENT = structuredClone(raw.DEVICE_PARENT);
  assert.equal(modules.get(DEVICE_TYPE.TEMPSENSOR).identifyDevice(raw, 'DEVICE_SENSOR').homeName, 'Lawson');
});

test('scoped sensor identity moves under its home when parent and structure metadata arrive', () => {
  const fixture = protobufSensorHomeFixture();
  const registry = new Map([[DEVICE_TYPE.TEMPSENSOR, modules.get(DEVICE_TYPE.TEMPSENSOR)]]);
  const raw = {};
  const add = (key, resource, account = 'account') => {
    raw[getResourceKey(account, resource.source, key, key.startsWith('STRUCTURE_') === true ? 'STRUCTURE' : 'DEVICE')] = {
      ...structuredClone(resource),
      connection: account,
      mappingId: key,
    };
  };
  add('DEVICE_SENSOR', fixture.DEVICE_SENSOR);
  add('STRUCTURE_HOME', { ...fixture.STRUCTURE_HOME, home: { name: 'Foreign home' } }, 'foreign');
  assert.equal(discoverDevices(raw, registry)[0].homeName, undefined);
  add('DEVICE_PARENT', fixture.DEVICE_PARENT);
  assert.equal(discoverDevices(raw, registry)[0].homeName, undefined, 'a foreign structure cannot satisfy the relationship');
  add('STRUCTURE_HOME', fixture.STRUCTURE_HOME);
  assert.deepEqual(discoverDevices(raw, registry), [
    { serialNumber: 'SENSOR', name: 'Bedroom', type: DEVICE_TYPE.TEMPSENSOR, homeName: 'Lawson' },
  ]);
});
