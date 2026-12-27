// Verify platform bootstrap, plugin registry and early device-identity discovery.
// Fixture setup remains local to the contract it supports.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import hap, { PlatformAccessory } from './helpers/homebridge-hap.js';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { importSource } from './helpers/import-source.js';
import HomeKitDevice from '../src/HomeKitDevice/HomeKitDevice.js';
import { DEVICE_TYPE, DEVICE_CATEGORY_MAP, DATA_SOURCE, NESTLABS_MAC_PREFIX } from '../src/consts.js';
import { fixtures, config, home } from './helpers/discovery-fixtures.js';
import { getResourceKey, crc24 } from '../src/utils.js';
import { createMappingContext } from '../src/translator.js';

// platform fixtures and contracts.
{
  // Exercise registration, device discovery and cache/shutdown boundaries using the real platform modules.
  // Temporary plugin fixtures isolate invalid modules without changing the production registry.

  let { default: registerPlatform } = await importSource(new URL('../src/index.js', import.meta.url));
  let { loadDeviceModules, getDeviceHKCategory } = await importSource(new URL('../src/devices.js', import.meta.url));
  let { default: Platform } = await importSource(new URL('../src/system.js', import.meta.url));
  let log = { debug() {}, info() {}, warn() {}, error() {}, success() {} };

  for (let api of [undefined, null, {}, { registerPlatform: true }]) {
    test('entry rejects invalid Homebridge registration API: ' + JSON.stringify(api), () => {
      assert.throws(() => registerPlatform(api), /Invalid Homebridge API object/);
    });
  }
  test('entry registers the real platform and shared Eve metadata', () => {
    let calls = [];
    registerPlatform({ registerPlatform: (...args) => calls.push(args) });
    assert.deepEqual(calls, [['NestAccfactory', Platform]]);
    assert.equal(HomeKitDevice.PLUGIN_NAME, 'homebridge-nest-accfactory');
    assert.equal(typeof HomeKitDevice.EVEHOME, 'function');
  });

  test('registry loads every supported device family and only device subclasses', async () => {
    let registry = await loadDeviceModules(log, 'plugins');
    let expected = Object.values(DEVICE_TYPE)
      .filter((type) => type !== DEVICE_TYPE.ALARM)
      .sort();
    assert.deepEqual([...registry.keys()].sort(), expected);
    for (let [type, entry] of registry) {
      assert.equal(HomeKitDevice.prototype.isPrototypeOf(entry.class.prototype), true, type);
      assert.equal(typeof entry.processRawData, 'function', type);
      assert.equal(getDeviceHKCategory(type), DEVICE_CATEGORY_MAP[type] ?? 1);
    }
    assert.equal(getDeviceHKCategory('unknown'), hap.Categories.OTHER);
  });

  test('registry skips invalid and failing modules while keeping deterministic first registration', async (context) => {
    let directory = await mkdtemp(path.join(tmpdir(), 'nest-registry-'));
    context.after(() => rm(directory, { recursive: true, force: true }));
    let base = new URL('../src/HomeKitDevice/HomeKitDevice.js', import.meta.url).href;
    let preamble = 'import HomeKitDevice from ' + JSON.stringify(base) + ';\n';
    for (let [name, source] of [
      [
        '01-valid.js',
        preamble +
          'export default class extends HomeKitDevice { static TYPE = "fixture"; static VERSION = "test"; }\n' +
          'export function processRawData() { return "mapped"; }',
      ],
      [
        '02-duplicate.js',
        preamble + 'export default class extends HomeKitDevice { static TYPE = "fixture"; static VERSION = "duplicate"; }',
      ],
      ['03-missing.js', preamble + 'export default class extends HomeKitDevice { static TYPE = ""; }'],
      ['04-unrelated.js', 'export default class {}; export const ignored = 1;'],
      ['05-failure.js', 'throw new Error("Fixture import failure");'],
      ['06-not-code.txt', 'This is not a JavaScript module'],
    ]) {
      await writeFile(path.join(directory, name), source);
    }
    // A Windows temp directory may be on a different drive, making relative()
    // return an absolute path. The loader accepts either form.
    for (let pluginDir of [directory, path.relative(fileURLToPath(new URL('../src/', import.meta.url)), directory)]) {
      let warnings = [];
      let registry = await loadDeviceModules({ ...log, warn: (...args) => warnings.push(args) }, pluginDir);
      assert.deepEqual([...registry.keys()], ['fixture']);
      assert.equal(registry.get('fixture').class.VERSION, 'test');
      assert.equal(registry.get('fixture').processRawData(), 'mapped');
      assert.equal(warnings.length, 2);
      assert.equal(warnings[0][1], '03-missing.js');
      assert.equal(warnings[1][1], '05-failure.js');
      await assert.rejects(loadDeviceModules(log, path.join(directory, 'missing')), /ENOENT/);
    }
  });

  test('shutdown during device module loading prevents account creation and session startup', async (context) => {
    let { default: Accounts } = await importSource(new URL('../src/accounts/accounts.js', import.meta.url));
    let start = context.mock.fn();
    let create = context.mock.method(Accounts, 'fromConfig', () => ({ size: 1, entries: () => [['fixture']], start }));
    let callbacks = new Map();
    new Platform(log, {}, { on: (event, handler) => callbacks.set(event, handler) });

    let startup = callbacks.get('didFinishLaunching')();
    await callbacks.get('shutdown')();
    await startup;

    assert.equal(create.mock.callCount(), 0);
    assert.equal(start.mock.callCount(), 0);
  });

  for (let fail of [false, true]) {
    test('platform supplies HAP storage to accounts and tolerates unavailable storage: ' + fail, async (context) => {
      let { default: Accounts } = await importSource(new URL('../src/accounts/accounts.js', import.meta.url));
      let callbacks = new Map();
      let storage = {};
      let logs = [];
      let create = context.mock.method(Accounts, 'fromConfig', () => ({
        size: 1,
        entries: () => [['fixture']],
        start() {},
        shutdown() {},
      }));
      new Platform(
        { ...log, debug: (...args) => logs.push(args) },
        {},
        {
          hap: {
            HAPStorage: {
              storage() {
                if (fail === true) {
                  throw new Error('fabricated-private-storage-error');
                }
                return storage;
              },
            },
          },
          on: (event, handler) => callbacks.set(event, handler),
        },
      );
      context.after(() => callbacks.get('shutdown')());
      await callbacks.get('didFinishLaunching')();
      assert.equal(create.mock.calls[0].arguments[1].storage, fail === true ? undefined : storage);
      assert.equal(JSON.stringify(logs).includes('fabricated-private'), false);
    });
  }

  test('platform restores valid cached identity, removes stale cache and shuts down without accounts', async (context) => {
    let callbacks = new Map();
    let removed = [];
    let errors = [];
    let api = {
      hap,
      on: (event, handler) => callbacks.set(event, handler),
      unregisterPlatformAccessories: (...args) => removed.push(args),
    };
    let platform = new Platform({ ...log, error: (...args) => errors.push(args) }, {}, api);
    context.after(() => callbacks.get('shutdown')());
    let accessory = new hap.Accessory('Cached sensor', hap.uuid.generate('platform-cache'));
    platform.configureAccessory(accessory);
    assert.equal(platform.cachedAccessories[0], accessory);
    let stale = { displayName: 'Stale', getService() {} };
    platform.configureAccessory(stale);
    assert.deepEqual(removed, [['homebridge-nest-accfactory', 'NestAccfactory', [stale]]]);
    assert.deepEqual(platform.cachedAccessories, [accessory]);
    await callbacks.get('didFinishLaunching')();
    assert.equal(
      errors.some((entry) => entry[0].includes('No active accounts')),
      true,
    );
    await callbacks.get('shutdown')();
    assert.deepEqual(platform.cachedAccessories, []);
    await callbacks.get('shutdown')();
  });
}

// device identities fixtures and contracts.
{
  // Physical identity discovery reuses plugin field maps without sessions, accessories or media.

  let { buildDeviceIdentity, discoverDevices, loadDeviceModules } = await importSource(new URL('../src/devices.js', import.meta.url));
  let modules = new Map();
  for (let name of ['camera', 'doorbell', 'floodlight', 'thermostat', 'protect', 'lock', 'tempsensor', 'heatlink']) {
    let module = await importSource(new URL('../src/plugins/' + name + '.js', import.meta.url));
    modules.set(module.default.TYPE, module);
  }

  for (let fixture of fixtures.filter((entry) => modules.has(entry.type) === true)) {
    test('protobuf identity matches the operational mapper: ' + fixture.name, () => {
      let raw = {
        STRUCTURE_HOME: structuredClone(home),
        DEVICE_TEST: { kind: 'DEVICE', source: DATA_SOURCE.PROTOBUF, value: structuredClone(fixture.value) },
      };
      let module = modules.get(fixture.type);
      let expected = Object.values(module.processRawData(undefined, raw, config, fixture.type))[0].data;
      let before = structuredClone(raw);
      assert.deepEqual(module.identifyDevice(raw, 'DEVICE_TEST', fixture.type), {
        serialNumber: expected.serialNumber,
        name: expected.description,
        type: expected.type,
        model: expected.model,
        softwareVersion: expected.softwareVersion,
        ...([DEVICE_TYPE.CAMERA, DEVICE_TYPE.DOORBELL, DEVICE_TYPE.FLOODLIGHT].includes(fixture.type)
          ? { capabilities: { webrtc: true } }
          : {}),
        ...(fixture.type === DEVICE_TYPE.HEATLINK
          ? { capabilities: { hotWaterBoost: expected.has_hot_water_control, hotWaterTemperature: expected.has_hot_water_temperature } }
          : {}),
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
      for (let key of ['OTHER', undefined, 12]) {
        assert.equal(module.identifyDevice(raw, key, fixture.type), undefined);
      }
      // Even a native-looking alias cannot override the declared resource kind.
      raw.DEVICE_TEST.kind = 'STRUCTURE';
      assert.equal(module.identifyDevice(raw, 'DEVICE_TEST', fixture.type), undefined);
      delete raw.DEVICE_TEST.kind;
      assert.equal(module.identifyDevice(raw, 'DEVICE_TEST', fixture.type), undefined);
      raw.DEVICE_TEST.kind = 'DEVICE';
      raw.DEVICE_TEST.source = 'Unsupported';
      assert.equal(module.identifyDevice(raw, 'DEVICE_TEST', fixture.type), undefined);
    });
  }

  for (let [type, cloudType, model] of [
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
      let key = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'device');
      let lightKey = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'light');
      let raw = {
        [getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'home', 'STRUCTURE')]: {
          connection: 'account',
          kind: 'STRUCTURE',
          source: DATA_SOURCE.HOMEGRAPH,
          value: { home: { uuid: 'home', rooms: [{ uuid: 'room', name: 'Kitchen' }] } },
        },
        [key]: {
          connection: 'account',
          kind: 'DEVICE',
          source: DATA_SOURCE.HOMEGRAPH,
          value: {
            structureId: 'home',
            roomId: 'room',
            technicalInformation: {
              serialNumber: ' serial ',
              ...(type === DEVICE_TYPE.PROTECT ? { model: 'NEST_PROTECT_2_BATTERY.0' } : {}),
            },
            googleHome: {
              type: 'action.devices.types.' + cloudType,
              displayName: 'Device',
              hardware: { model, softwareVersion: '5.0rc38' },
              id: { thirdPartyId: { idType: 'nest-home-assistant-prod' } },
            },
            ...(type === DEVICE_TYPE.FLOODLIGHT ? { floodlightId: 'light' } : {}),
          },
        },
        [lightKey]: {
          connection: 'account',
          kind: 'DEVICE',
          source: DATA_SOURCE.HOMEGRAPH,
          value: {
            structureId: 'home',
            googleHome: { type: 'action.devices.types.LIGHT', id: { thirdPartyId: { idType: 'nest-home-assistant-prod' } } },
          },
        },
      };
      let before = structuredClone(raw);
      let module = modules.get(type);
      let expected = {
        serialNumber: 'SERIAL',
        name: 'Device - Kitchen',
        type,
        model:
          type === DEVICE_TYPE.LOCK
            ? 'x Yale Lock'
            : type === DEVICE_TYPE.PROTECT
              ? 'Protect (2nd gen, battery)'
              : type === DEVICE_TYPE.TEMPSENSOR
                ? 'Temperature Sensor'
                : type === DEVICE_TYPE.FLOODLIGHT
                  ? 'Cam with Floodlight (1st gen, wired)'
                  : type === DEVICE_TYPE.HEATLINK
                    ? 'Heat Link for Thermostat E (1st gen, EU/UK)'
                    : model,
        softwareVersion: '5.0.38',
      };
      assert.deepEqual(module.identifyDevice(raw, key, type), expected);
      assert.deepEqual(raw, before);
      let entries = discoverDevices(raw, new Map([[type, module]]));
      assert.deepEqual(entries, [expected]);
      let homeKey = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'home', 'STRUCTURE');
      raw[homeKey].home = { name: 'Lawson', values: { private: 'not projected' } };
      assert.deepEqual(discoverDevices(raw, new Map([[type, module]])), [{ ...expected, homeName: 'Lawson' }]);
      delete raw[homeKey].home;
      for (let serial of [undefined, '', 12]) {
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
      let partial = module.processRawData(undefined, raw, config, type);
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
    let raw = {
      DEVICE_SENSOR: {
        kind: 'DEVICE',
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
      model: 'Temperature Sensor (unknown)',
    });
  });

  test('identity projection retains serial candidates without names and skips operational resolvers', () => {
    let map = {
      serialNumber: { google: { translate: () => ' serial ' } },
      description: { google: { translate: () => ' Device ' } },
      operational: { required: true, google: { translate: () => assert.fail('operational resolver called') } },
    };
    let context = createMappingContext({}, 'DEVICE_TEST', { google: {} });
    assert.deepEqual(buildDeviceIdentity(map, context, 'Camera'), { serialNumber: 'SERIAL', name: 'Device', type: 'Camera' });
    assert.equal(buildDeviceIdentity({ ...map, serialNumber: {} }, context, 'Camera'), undefined);
    assert.deepEqual(buildDeviceIdentity({ ...map, description: {} }, context, 'Camera'), {
      serialNumber: 'SERIAL',
      name: undefined,
      type: 'Camera',
    });
    assert.equal(buildDeviceIdentity(map, context, undefined), undefined);
    let metadataMap = {
      ...map,
      model: { google: { translate: ({ raw }) => raw.model } },
      softwareVersion: { google: { translate: ({ raw }) => raw.softwareVersion } },
    };
    for (let invalid of [undefined, null, '', '   ', 12, {}, []]) {
      let invalidContext = createMappingContext({}, 'DEVICE_TEST', { google: { model: invalid, softwareVersion: invalid } });
      assert.deepEqual(buildDeviceIdentity(metadataMap, invalidContext, 'Camera'), {
        serialNumber: 'SERIAL',
        name: 'Device',
        type: 'Camera',
      });
    }
    assert.deepEqual(
      buildDeviceIdentity(
        metadataMap,
        createMappingContext({}, 'DEVICE_TEST', { google: { model: ' Full model ', softwareVersion: ' 1.2.3 ' } }),
        'Camera',
      ),
      { serialNumber: 'SERIAL', name: 'Device', type: 'Camera', model: 'Full model', softwareVersion: '1.2.3' },
    );
  });

  test('registry collects isolated views and deduplicates physical serials using account source policy', () => {
    let fixture = fixtures.find((entry) => entry.name === 'lock');
    let raw = {};
    for (let account of ['first', 'second']) {
      raw[getResourceKey(account, DATA_SOURCE.PROTOBUF, 'device')] = {
        connection: account,
        kind: 'DEVICE',
        source: DATA_SOURCE.PROTOBUF,
        mappingId: 'DEVICE_LOCK',
        value: { ...structuredClone(fixture.value), label: { label: account } },
      };
      raw[getResourceKey(account, DATA_SOURCE.PROTOBUF, 'home', 'STRUCTURE')] = {
        connection: account,
        kind: 'STRUCTURE',
        source: DATA_SOURCE.PROTOBUF,
        mappingId: 'STRUCTURE_HOME',
        value: structuredClone(home.value),
      };
    }
    raw[getResourceKey('first', DATA_SOURCE.HOMEGRAPH, 'lock')] = {
      connection: 'first',
      kind: 'DEVICE',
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
      kind: 'STRUCTURE',
      source: DATA_SOURCE.HOMEGRAPH,
      home: { name: 'Foreign home' },
      value: { home: { uuid: 'home', rooms: [{ uuid: 'room', name: 'Foreign' }] } },
    };
    let registry = new Map([[DEVICE_TYPE.LOCK, modules.get(DEVICE_TYPE.LOCK)]]);
    let before = structuredClone(raw);
    let accounts = new Map([['first', { sources: new Map([[DATA_SOURCE.HOMEGRAPH, { priority: 5 }]]) }]]);
    assert.deepEqual(discoverDevices(raw, registry, accounts), [
      { serialNumber: 'TEST', name: 'Preferred', type: DEVICE_TYPE.LOCK, model: 'x Yale Lock' },
    ]);
    assert.deepEqual(raw, before);
    assert.equal(discoverDevices(raw, registry)[0].name, 'first - Kitchen');
  });

  test('malformed snapshots and plugin failures do not expose raw data or prevent other identities', () => {
    for (let invalid of [null, undefined, [], 12]) {
      assert.deepEqual(discoverDevices(invalid, modules), []);
    }
    assert.deepEqual(discoverDevices({}, undefined), []);
    let registry = new Map([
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
    let raw = {
      invalid: { source: DATA_SOURCE.PROTOBUF, value: null },
      missing: {},
      DEVICE_LOCK: {
        kind: 'DEVICE',
        source: DATA_SOURCE.PROTOBUF,
        value: structuredClone(fixtures.find((entry) => entry.name === 'lock').value),
      },
    };
    let logs = [];
    assert.equal(discoverDevices(raw, registry, undefined, { warn: (...args) => logs.push(args) }).length, 1);
    assert.equal(JSON.stringify(logs).includes('fabricated-secret'), false);
    let identity = {
      serialNumber: 'TEST',
      name: 'Device',
      type: DEVICE_TYPE.LOCK,
      model: ' Full model ',
      softwareVersion: ' 1.2.3 ',
      capabilities: { lock: true, unlock: false, token: 'fabricated-secret', raw: { value: true } },
      secret: 'fabricated-secret',
    };
    let metadataRegistry = new Map([[DEVICE_TYPE.LOCK, { identifyDevice: () => identity }]]);
    assert.deepEqual(discoverDevices(raw, metadataRegistry), [
      {
        serialNumber: 'TEST',
        name: 'Device',
        type: DEVICE_TYPE.LOCK,
        model: 'Full model',
        softwareVersion: '1.2.3',
        capabilities: { lock: true, unlock: false },
      },
    ]);
    identity.capabilities = [true];
    identity.model = {};
    identity.softwareVersion = 123;
    assert.deepEqual(discoverDevices(raw, metadataRegistry), [{ serialNumber: 'TEST', name: 'Device', type: DEVICE_TYPE.LOCK }]);
  });

  test('module loading exposes identity functions without constructing accessories', async () => {
    let registry = await loadDeviceModules(undefined, 'plugins');
    for (let type of modules.keys()) {
      assert.equal(typeof registry.get(type)?.identifyDevice, 'function');
    }
  });

  test('temperature sensor identity also accepts an explicit thermostat association without a type name', () => {
    let raw = {
      DEVICE_SENSOR: {
        kind: 'DEVICE',
        source: DATA_SOURCE.PROTOBUF,
        connection: 'account',
        value: {
          device_identity: { serialNumber: 'sensor' },
          label: { label: 'Bedroom' },
        },
      },
      DEVICE_PARENT: {
        kind: 'DEVICE',
        source: DATA_SOURCE.PROTOBUF,
        connection: 'account',
        value: {
          device_info: { typeName: 'nest.resource.NestLearningThermostat3Resource' },
          remote_comfort_sensing_settings: { associatedRcsSensors: [{ deviceId: { resourceId: 'DEVICE_SENSOR' } }] },
        },
      },
    };
    let module = modules.get(DEVICE_TYPE.TEMPSENSOR);
    assert.equal(module.identifyDevice(raw, 'DEVICE_SENSOR').serialNumber, 'SENSOR');
    raw.DEVICE_PARENT.connection = 'foreign';
    assert.equal(module.identifyDevice(raw, 'DEVICE_SENSOR'), undefined);
  });

  test('floodlight family waits for missing type evidence rather than publishing an ambiguous identity', () => {
    let module = modules.get(DEVICE_TYPE.CAMERA);
    let raw = {
      DEVICE_CAMERA: {
        kind: 'DEVICE',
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
    let raw = {
      badAlias: { source: DATA_SOURCE.PROTOBUF, mappingId: 1, value: {} },
      badValue: { source: DATA_SOURCE.PROTOBUF, value: [] },
      DEVICE_BAD: { source: DATA_SOURCE.PROTOBUF, value: {} },
    };
    for (let identity of [
      undefined,
      {},
      { serialNumber: 'X', name: '', type: DEVICE_TYPE.LOCK },
      { serialNumber: 'X', name: 'Name', type: 'other' },
    ]) {
      assert.deepEqual(discoverDevices(raw, new Map([[DEVICE_TYPE.LOCK, { identifyDevice: () => identity }]])), []);
    }
  });

  for (let name of ['weather', 'homeaway']) {
    let module = await importSource(new URL('../src/plugins/' + name + '.js', import.meta.url));
    let type = module.default.TYPE;
    test('cached virtual home binds once and survives restart and source switches: ' + name, async (context) => {
      let originalSerial = NESTLABS_MAC_PREFIX + crc24(type.toUpperCase() + ':OLD-NEST-HOME').toUpperCase();
      let originalUUID = HomeKitDevice.generateUUID(HomeKitDevice.PLUGIN_NAME, { hap }, originalSerial);
      let accessory = new PlatformAccessory('Existing home', originalUUID);
      accessory._associatedPlugin = HomeKitDevice.PLUGIN_NAME;
      accessory._associatedPlatform = HomeKitDevice.PLATFORM_NAME;
      accessory.context = { otherPluginData: { retained: true } };
      accessory.getService(hap.Service.AccessoryInformation).updateCharacteristic(hap.Characteristic.SerialNumber, originalSerial);
      let serviceType = name === 'homeaway' ? hap.Service.OccupancySensor : hap.Service.TemperatureSensor;
      let service = accessory.addService(serviceType, '', 1);
      let registrations = [];
      let updates = [];
      let api = {
        version: 2.7,
        hap,
        registerPlatformAccessories: (...args) => registrations.push(args),
        unregisterPlatformAccessories: (...args) => registrations.push(args),
        updatePlatformAccessories: (...args) => updates.push(args),
      };
      let identityContext = { cachedAccessories: [accessory], api };
      let raw = {
        STRUCTURE_HOME: {
          kind: 'STRUCTURE',
          source: DATA_SOURCE.PROTOBUF,
          value: {
            structure_info: { rtsStructureId: 'old-nest-home', hgId: { value: 'google-home' }, name: 'Home' },
            structure_mode: { structureMode: 'STRUCTURE_MODE_HOME' },
            weather: { current_temperature: 20 },
          },
        },
      };
      let configuration = {
        options: { exclude: true, eveHistory: true },
        devices: [{ serialNumber: originalSerial, exclude: false, eveHistory: false }],
        homes: [{ protobuf_home_uuid: 'STRUCTURE_HOME', weather: true }],
      };
      let mapped = module.processRawData(undefined, raw, configuration, type, undefined, identityContext);
      assert.deepEqual(Object.keys(mapped), [originalSerial]);
      assert.equal(mapped[originalSerial].full, true);
      assert.equal(mapped[originalSerial].data.excluded, false);
      assert.equal(mapped[originalSerial].data.eveHistory, false);
      let device = new module.default(identityContext.cachedAccessories, api, mapped[originalSerial].data);
      context.after(() => device.shutdown());
      await device.add({ enableHistory: false });
      assert.equal(device.accessory, accessory);
      assert.equal(device.uuid, originalUUID);
      assert.equal(accessory.getServiceById(serviceType, 1), service);
      assert.deepEqual(accessory.context.NestVirtualHome, { homeGraphId: 'GOOGLE-HOME', serialNumber: originalSerial, type });
      assert.deepEqual(accessory.context.otherPluginData, { retained: true });
      assert.equal(updates.length > 0, true);
      assert.deepEqual(registrations, []);
      let serialized = JSON.parse(JSON.stringify(PlatformAccessory.serialize(accessory)));
      await device.shutdown();
      let restored = PlatformAccessory.deserialize(serialized);
      restored._associatedPlatform = HomeKitDevice.PLATFORM_NAME;
      identityContext.cachedAccessories = [restored];
      let graphId = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'google-home', 'STRUCTURE');
      let graph = {
        [graphId]: {
          kind: 'STRUCTURE',
          source: DATA_SOURCE.HOMEGRAPH,
          value: {
            home: {
              uuid: 'google-home',
              name: 'Home',
              weather: { current_temperature: 19 },
              traits: [
                {
                  name: 'home.platform.traits.AreaPresenceStateTrait',
                  fields: {
                    presenceState: { stringValue: 'PRESENCE_STATE_VACANT' },
                  },
                },
              ],
            },
          },
        },
      };
      configuration.homes.push({ homegraph_home_uuid: graphId, weather: true });
      // Both source records may be present before ADD has persisted the binding.
      let mixedContext = { api, cachedAccessories: [{ UUID: originalUUID }] };
      assert.deepEqual(Object.keys(module.processRawData(undefined, { ...graph, ...raw }, configuration, type, undefined, mixedContext)), [
        originalSerial,
      ]);
      let switched = module.processRawData(undefined, graph, configuration, type, undefined, identityContext);
      assert.deepEqual(Object.keys(switched), [originalSerial]);
      assert.equal(switched[originalSerial].full, true);
      assert.equal(switched[originalSerial].data.excluded, false);
      device = new module.default(identityContext.cachedAccessories, api, switched[originalSerial].data);
      await device.add({ enableHistory: false });
      assert.equal(device.accessory, restored);
      assert.equal(device.uuid, originalUUID);
      assert.equal(restored.getServiceById(serviceType, 1).UUID, service.UUID);
      assert.equal(restored.getServiceById(serviceType, 1).subtype, service.subtype);
      delete raw.STRUCTURE_HOME.value.structure_info.rtsStructureId;
      let returned = module.processRawData(undefined, raw, configuration, type, undefined, identityContext);
      assert.deepEqual(Object.keys(returned), [originalSerial]);
      await device.update(returned[originalSerial].data);
      assert.equal(device.uuid, originalUUID);
      assert.equal(restored.context.NestVirtualHome.homeGraphId, 'GOOGLE-HOME');
      assert.deepEqual(registrations, []);
    });

    test('virtual home migration rejects another home or type and prefers an existing canonical cache: ' + name, () => {
      let originalSerial = NESTLABS_MAC_PREFIX + crc24(type.toUpperCase() + ':OLD-NEST-HOME').toUpperCase();
      let raw = {
        STRUCTURE_HOME: {
          kind: 'STRUCTURE',
          source: DATA_SOURCE.PROTOBUF,
          value: {
            structure_info: { rtsStructureId: 'old-nest-home', hgId: { value: 'google-home' }, name: 'Home' },
          },
        },
      };
      let canonical = module.identifyDevice(raw, 'STRUCTURE_HOME').serialNumber;
      let cached = { UUID: HomeKitDevice.generateUUID(HomeKitDevice.PLUGIN_NAME, { hap }, originalSerial) };
      let identityContext = { api: { hap }, cachedAccessories: [cached] };
      for (let binding of [
        { type, serialNumber: originalSerial, homeGraphId: 'ANOTHER-HOME' },
        { type: 'another-type', serialNumber: originalSerial, homeGraphId: 'GOOGLE-HOME' },
        { type, serialNumber: 'wrong-serial', homeGraphId: 'GOOGLE-HOME' },
      ]) {
        cached.context = { NestVirtualHome: binding };
        assert.deepEqual(Object.keys(module.processRawData(undefined, raw, { options: {} }, type, undefined, identityContext)), [
          canonical,
        ]);
      }
      delete cached.context;
      identityContext.cachedAccessories.push({ UUID: HomeKitDevice.generateUUID(HomeKitDevice.PLUGIN_NAME, { hap }, canonical) });
      assert.deepEqual(Object.keys(module.processRawData(undefined, raw, { options: {} }, type, undefined, identityContext)), [canonical]);
      identityContext.cachedAccessories = [cached, { ...cached }];
      let errors = [];
      assert.deepEqual(
        module.processRawData({ error: (...args) => errors.push(args) }, raw, { options: {} }, type, undefined, identityContext),
        {},
      );
      assert.equal(errors.length, 1);
    });

    test('virtual home identity and HomeKit UUID match across sources: ' + name, () => {
      let protobuf = {
        STRUCTURE_HOME: {
          kind: 'STRUCTURE',
          source: DATA_SOURCE.PROTOBUF,
          value: { structure_info: { rtsStructureId: 'legacy-home', hgId: { value: ' foyer-home ' }, name: 'Home' } },
        },
      };
      let key = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'foyer-home', 'STRUCTURE');
      let graph = { [key]: { kind: 'STRUCTURE', source: DATA_SOURCE.HOMEGRAPH, value: { home: { uuid: 'foyer-home', name: 'Home' } } } };
      let original = module.identifyDevice(protobuf, 'STRUCTURE_HOME');
      let switched = module.identifyDevice(graph, key);
      assert.equal(original.serialNumber, switched.serialNumber);
      assert.equal(
        HomeKitDevice.generateUUID('NestAccfactory', { hap }, original.serialNumber),
        HomeKitDevice.generateUUID('NestAccfactory', { hap }, switched.serialNumber),
      );
      protobuf.STRUCTURE_HOME.value.structure_info.rtsStructureId = 'different-legacy-home';
      assert.equal(module.identifyDevice(protobuf, 'STRUCTURE_HOME').serialNumber, original.serialNumber);
      for (let invalid of [undefined, null, {}, { value: '' }, { value: '   ' }, { value: 123 }, 'foyer-home']) {
        protobuf.STRUCTURE_HOME.value.structure_info.hgId = invalid;
        assert.equal(module.identifyDevice(protobuf, 'STRUCTURE_HOME'), undefined);
        assert.deepEqual(module.processRawData(undefined, protobuf, { options: {} }), {});
      }
    });
    for (let source of [DATA_SOURCE.PROTOBUF, DATA_SOURCE.HOMEGRAPH]) {
      test('home-derived identity retains runtime serial without operational readings: ' + name + ' / ' + source, () => {
        let key = source === DATA_SOURCE.PROTOBUF ? 'STRUCTURE_HOME' : getResourceKey('account', source, 'home', 'STRUCTURE');
        let raw = {
          [key]: {
            kind: 'STRUCTURE',
            source,
            connection: 'account',
            value:
              source === DATA_SOURCE.PROTOBUF
                ? {
                    structure_info: { rtsStructureId: 'structure.home', hgId: { value: 'foyer-home' }, name: 'Home' },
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
        let full = Object.values(module.processRawData(undefined, raw, config, type))[0];
        assert.equal(full.full, true);
        if (name === 'homeaway') {
          assert.equal(full.data.logHomeAwayEvents, true, 'missing option preserves existing logging');
          for (let enabled of [undefined, false, true]) {
            let options = {
              ...config,
              options: { ...config.options, logHomeAwayEvents: false },
              devices: [{ serialNumber: full.data.serialNumber, logHomeAwayEvents: false }],
              homes: [
                { name: 'Foreign home', protobuf_home_uuid: 'FOREIGN', homegraph_home_uuid: 'FOREIGN', logHomeAwayEvents: false },
                {
                  name: 'Home',
                  [source === DATA_SOURCE.PROTOBUF ? 'protobuf_home_uuid' : 'homegraph_home_uuid']: key,
                  ...(enabled === undefined ? {} : { logHomeAwayEvents: enabled }),
                },
              ],
            };
            let mapped = Object.values(module.processRawData(undefined, raw, options, type))[0];
            assert.equal(mapped.data.logHomeAwayEvents, enabled !== false, 'only the matched home controls logging');
          }
        }
        let expected = {
          serialNumber: full.data.serialNumber,
          name: full.data.description,
          type,
          model: full.data.model,
          softwareVersion: full.data.softwareVersion,
        };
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
        let before = structuredClone(raw);
        assert.deepEqual(module.identifyDevice(raw, key), expected);
        assert.deepEqual(discoverDevices(raw, new Map([[type, module]])), [expected]);
        let partial = module.processRawData(undefined, raw, config, type)[expected.serialNumber];
        assert.equal(partial.data.serialNumber, expected.serialNumber);
        assert.equal(partial.full, false);
        assert.deepEqual(raw, before);
        assert.equal(module.identifyDevice(raw, key, 'Unsupported'), undefined);
        assert.equal(module.identifyDevice(raw, 'DEVICE_HOME'), undefined);
        raw[key].source = 'Unsupported';
        assert.equal(module.identifyDevice(raw, key), undefined);
        raw[key].source = source;
        if (source === DATA_SOURCE.PROTOBUF) {
          delete raw[key].value.structure_info.hgId;
        } else {
          delete raw[key].value.home.uuid;
        }
        assert.equal(module.identifyDevice(raw, key), undefined);
        assert.deepEqual(module.processRawData(undefined, raw, config, type), {});
      });
    }
  }

  test('one home provides distinct Weather and Home/Away discovery entries through the registry', async () => {
    let registry = await loadDeviceModules(undefined, 'plugins');
    let raw = {
      STRUCTURE_HOME: {
        kind: 'STRUCTURE',
        source: DATA_SOURCE.PROTOBUF,
        value: {
          structure_info: { rtsStructureId: 'structure.home', hgId: { value: 'foyer-home' }, name: 'Home' },
        },
      },
    };
    let entries = discoverDevices(raw, registry);
    assert.deepEqual(new Set(entries.map((entry) => entry.type)), new Set([DEVICE_TYPE.WEATHER, DEVICE_TYPE.HOMEAWAY]));
    assert.equal(new Set(entries.map((entry) => entry.serialNumber)).size, 2);
    assert.equal(
      entries.every((entry) => entry.name === 'Home'),
      true,
    );
  });

  function protobufSensorHomeFixture() {
    return {
      STRUCTURE_HOME: { kind: 'STRUCTURE', source: DATA_SOURCE.PROTOBUF, connection: 'account', value: {}, home: { name: 'Lawson' } },
      DEVICE_PARENT: {
        kind: 'DEVICE',
        source: DATA_SOURCE.PROTOBUF,
        connection: 'account',
        value: {
          device_info: { typeName: 'nest.resource.NestLearningThermostat3Resource', pairerId: { resourceId: 'STRUCTURE_HOME' } },
          remote_comfort_sensing_settings: { associatedRcsSensors: [{ deviceId: { resourceId: 'DEVICE_SENSOR' } }] },
        },
      },
      DEVICE_SENSOR: {
        kind: 'DEVICE',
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

  for (let relation of ['thermostat', 'direct', 'untyped', 'parent-pairer-missing']) {
    test('protobuf sensor discovery resolves its home before operational traits: ' + relation, () => {
      let raw = protobufSensorHomeFixture();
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
      let before = structuredClone(raw);
      let registry = new Map([[DEVICE_TYPE.TEMPSENSOR, modules.get(DEVICE_TYPE.TEMPSENSOR)]]);
      assert.deepEqual(discoverDevices(raw, registry), [
        {
          serialNumber: 'SENSOR',
          name: 'Bedroom',
          type: DEVICE_TYPE.TEMPSENSOR,
          model: 'Temperature Sensor (unknown)',
          homeName: 'Lawson',
        },
      ]);
      assert.deepEqual(raw, before);
      assert.equal(raw.DEVICE_PARENT?.value.configuration_done, undefined);
      assert.equal(raw.DEVICE_SENSOR.value.current_temperature, undefined);
    });
  }

  for (let foreign of [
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
      let raw = protobufSensorHomeFixture();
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
    let raw = protobufSensorHomeFixture();
    raw.DEVICE_OTHER_PARENT = structuredClone(raw.DEVICE_PARENT);
    assert.equal(modules.get(DEVICE_TYPE.TEMPSENSOR).identifyDevice(raw, 'DEVICE_SENSOR').homeName, 'Lawson');
  });

  test('scoped sensor identity moves under its home when parent and structure metadata arrive', () => {
    let fixture = protobufSensorHomeFixture();
    let registry = new Map([[DEVICE_TYPE.TEMPSENSOR, modules.get(DEVICE_TYPE.TEMPSENSOR)]]);
    let raw = {};
    let add = (key, resource, account = 'account') => {
      raw[getResourceKey(account, resource.source, key, resource.kind)] = {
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
      { serialNumber: 'SENSOR', name: 'Bedroom', type: DEVICE_TYPE.TEMPSENSOR, model: 'Temperature Sensor (unknown)', homeName: 'Lawson' },
    ]);
  });
}
