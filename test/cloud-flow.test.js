// Follow Google Observe -> cache -> mapper -> accessory -> HAP, and HomeKit SET -> cloud -> commit.
// Only account authorisation and remote gRPC are replaced; platform and device code stay file-backed.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import hap from './helpers/homebridge-hap.js';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { ACCOUNT_TYPE, DATA_SOURCE } from '../src/consts.js';
import { importSource } from './helpers/import-source.js';
import HomeKitDevice from '../src/HomeKitDevice/HomeKitDevice.js';
let transportModule =
  'data:text/javascript,' +
  encodeURIComponent(
    'export const runtime = {}; export default class Transport { static STATUS = { UNAUTHENTICATED: 16 };' +
      'constructor() { return runtime.transport; } }',
  );
let { runtime: grpcRuntime } = await import(transportModule);
let googleLocation = new URL('../src/api/protobuf.js', import.meta.url);
let googleSource = (await readFile(googleLocation, 'utf8')).replace(
  'from \'./grpctransport.js\'',
  'from ' + JSON.stringify(transportModule),
);
let { default: GoogleProtobufAPI } = await importSource(googleLocation, googleSource);
let pushModule =
  'data:text/javascript,' +
  encodeURIComponent(
    'export const runtime = {}; export default class { constructor(options) { runtime.options = options; } ' +
      'async connect() { runtime.options.onStatus(true); } disconnect() {} }',
  );
let { runtime: pushRuntime } = await import(pushModule);
let homegraphLocation = new URL('../src/api/homegraph.js', import.meta.url);
let homegraphSource = (await readFile(homegraphLocation, 'utf8'))
  .replace('from \'./grpctransport.js\'', 'from ' + JSON.stringify(transportModule))
  .replace('from \'./homegraphpush.js\'', 'from ' + JSON.stringify(pushModule));
let { default: HomeGraphAPI } = await importSource(homegraphLocation, homegraphSource);

let { default: Platform } = await importSource(new URL('../src/system.js', import.meta.url));
let { default: Accounts } = await importSource(new URL('../src/accounts/accounts.js', import.meta.url));
let { default: HeatLink } = await importSource(new URL('../src/plugins/heatlink.js', import.meta.url));
let { default: Thermostat } = await importSource(new URL('../src/plugins/thermostat.js', import.meta.url));
HomeKitDevice.PLUGIN_NAME = 'cloud-flow-test';
HomeKitDevice.PLATFORM_NAME = 'CloudFlow';
let nextSerial = 0;
let success = () => ({ status: 0, data: [{ traitOperations: [{ progress: 'COMPLETE', status: { code: 0 } }] }] });
function trait(resourceId, traitLabel, values, state = 'ACCEPTED') {
  return { traitId: { resourceId, traitLabel }, stateTypes: [state], patch: { values: structuredClone(values) } };
}
async function setup(context, options = {}, homegraph = false, withHeatLink = false) {
  let serialNumber = (homegraph === true ? 'FLOWHG' : 'FLOW-') + nextSerial++;
  // Keep unexpected HTTP requests isolated; device state arrives through Observe.
  if (globalThis.fetch.mock === undefined) {
    context.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ objects: [] })));
  }
  let callbacks = new Map();
  let registered = [];
  let removed = [];
  let commands = [];
  let consume = undefined;
  let auth = undefined;
  let device = undefined;
  let heatLinkDevice = undefined;
  let pending = Promise.withResolvers();
  let connection = {
    name: 'Test',
    referer: 'home.invalid',
    restAPIHost: 'rest.invalid',
    token: 'fixture-token',
    userID: 'fixture-user',
    type: homegraph === true ? ACCOUNT_TYPE.GOOGLE_HOME : ACCOUNT_TYPE.GOOGLE,
    useHomeGraph: homegraph === true,
    oauth2: homegraph === true ? 'fixture-oauth' : undefined,
    authorised: true,
    grpcTransport: {
      release() {},
      observe: (...args) => {
        consume = args.at(-1);
        return pending.promise;
      },
      command: async (...args) => {
        commands.push(args);
        if (homegraph === true) {
          let method = args[2];
          if (method === 'GetHomeGraph') {
            return {
              status: 0,
              data: [
                {
                  homes: [
                    {
                      uuid: 'home',
                      name: 'Home',
                      devices: [
                        {
                          id: { googleUuid: 'thermostat', thirdPartyId: { idType: 'nest-home-assistant-prod' } },
                          type: 'action.devices.types.THERMOSTAT',
                          displayName: 'Kitchen',
                          hardware: {
                            model: withHeatLink === true ? 'Nest Learning Thermostat (3rd gen)' : 'Nest Thermostat E',
                            softwareVersion: '6.5-14',
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
            };
          }
          if (method === 'GetTraits') {
            return {
              status: 0,
              data: [
                {
                  device: [
                    {
                      uuid: { value: 'thermostat' },
                      category: [
                        { name: 'deviceStatus', traits: [{ name: 'online', value: { boolean: true } }] },
                        {
                          name: 'temperatureSetting',
                          traits: [{ name: 'mode', value: { text: 'heat' } }],
                          attributes: {
                            properties: [
                              {
                                name: 'availableThermostatModes',
                                value: { array: { values: ['heat', 'cool', 'heatcool', 'off', 'eco'].map((text) => ({ text })) } },
                              },
                              { name: 'temperatureUnit', value: { text: 'C' } },
                            ],
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
            };
          }
          if (method === 'GetUserPreferences') {
            return {
              status: 0,
              data: [
                {
                  item: {
                    subitems: [
                      {
                        itemRef: { id: 238 },
                        subtitle:
                          'Serial no.: ' +
                          serialNumber +
                          (withHeatLink === true ? '<br/>Model: NEST_THERMOSTAT_3_DISPLAY_WITH_HEAT_LINK.7' : ''),
                      },
                      ...(withHeatLink === true
                        ? [
                            {
                              subtitle:
                                'Connection: Wired and wireless<br/>Model: Amber-2.5<br/>' +
                                'Serial no.: HEATLINKFIXTURE<br/>Software version: 2.1.2-1',
                            },
                          ]
                        : []),
                    ],
                  },
                },
              ],
            };
          }
          if (method === 'GetThermostatStatus') {
            return {
              status: 0,
              data: [
                {
                  thermostatStatus: {
                    deviceId: 'thermostat',
                    mode: 1,
                    availableModes: [1, 2, 3, 4, 5],
                    temperatureScale: 1,
                    ambientTemperatureC: { value: 21 },
                    ambientHumidityPercent: { value: 45 },
                    heatSetpointC: { value: 20 },
                    ...(withHeatLink === true ? { hotWater: { hotWaterState: 3, boostTimerEnd: {} } } : {}),
                  },
                },
              ],
            };
          }
          return { status: 0, data: [{}] };
        }
        return success();
      },
    },
  };
  let accounts = new Map([['account', connection]]);
  accounts.keys = undefined;
  accounts.start = () => {};
  accounts.shutdown = () => {
    connection.googleProtobufAPI?.disconnect();
    connection.homegraphAPI?.disconnect();
    connection.authorised = false;
    pending.resolve({ status: 0 });
  };
  context.mock.method(Accounts, 'fromConfig', (config, supplied) => {
    connection.dataQueue = Promise.resolve();
    auth = async (uuid, account) => {
      let options = {
        uuid,
        log: supplied.log,
        session: {
          account,
          connect: async () => account.authorised,
          on() {},
          markUnauthorised: () => {
            account.authorised = false;
            account.googleProtobufAPI.disconnect();
          },
        },
        onData: (batch) => {
          let run = account.dataQueue.then(() => (batch.isCurrent() === true ? supplied.onData(uuid, batch) : undefined));
          account.dataQueue = run.catch(() => {});
          return run;
        },
      };
      grpcRuntime.transport = account.grpcTransport;
      account.googleProtobufAPI = new GoogleProtobufAPI(options);
      account.homegraphAPI = homegraph === true ? new HomeGraphAPI(options) : undefined;
      account.sources =
        homegraph === true
          ? new Map([[DATA_SOURCE.HOMEGRAPH, { api: account.homegraphAPI, priority: 1 }]])
          : new Map([[DATA_SOURCE.PROTOBUF, { api: account.googleProtobufAPI, priority: 0 }]]);
      await supplied.onAuthorised(uuid, account);
      if (homegraph === true) {
        await account.homegraphAPI.connect();
        consume = (state) => pushRuntime.options.onData(state, () => true);
      } else {
        await account.googleProtobufAPI.connect();
      }
    };
    return accounts;
  });
  let original = Thermostat.prototype.onUpdate;
  // Cloud ingestion can finish before the thermostat's external module loads.
  // Its first update runs only after accessory setup has completed.
  let thermostatReady = Promise.withResolvers();
  context.mock.method(Thermostat.prototype, 'onUpdate', function (data) {
    let first = device === undefined;
    device = this;
    let update = original.call(this, data);
    if (first === true) {
      thermostatReady.resolve(update);
    }
    return update;
  });
  if (withHeatLink === true) {
    let originalLinkUpdate = HeatLink.prototype.onUpdate;
    context.mock.method(HeatLink.prototype, 'onUpdate', function (data) {
      heatLinkDevice = this;
      return originalLinkUpdate.call(this, data);
    });
  }
  let api = {
    version: 2.7,
    hap,
    platformAccessory: hap.Accessory,
    on: (event, callback) => {
      let handlers = callbacks.get(event) ?? [];
      handlers.push(callback);
      callbacks.set(event, handlers);
    },
    registerPlatformAccessories: (plugin, platform, accessories) => registered.push(...accessories),
    unregisterPlatformAccessories: (plugin, platform, accessories) => removed.push(...accessories),
    updatePlatformAccessories() {},
  };
  let diagnostics = [];
  let log = Object.fromEntries(['debug', 'info', 'warn', 'error', 'success'].map((level) => [level, (...args) => diagnostics.push(args)]));
  let platform = new Platform(log, { options: { eveHistory: false }, ...options }, api);
  context.after(async () => {
    if (device !== undefined) {
      await device.remove();
    }
    if (heatLinkDevice !== undefined) {
      await heatLinkDevice.remove();
    }
    for (let callback of callbacks.get('shutdown') ?? []) {
      await callback();
    }
  });
  for (let callback of callbacks.get('didFinishLaunching')) {
    await callback();
  }
  await auth('account', connection);
  assert.equal(typeof consume, 'function', JSON.stringify(diagnostics));
  let values = {
    device_identity: { serialNumber, softwareVersion: '1.0.0' },
    device_info: { typeName: 'nest.resource.NestLearningThermostat3Resource', pairerId: { resourceId: 'STRUCTURE_HOME' } },
    configuration_done: { deviceReady: true },
    label: { label: 'Kitchen' },
    display_settings: { temperatureScale: 'TEMPERATURE_SCALE_C' },
    liveness: { status: 'LIVENESS_DEVICE_STATUS_ONLINE' },
    hvac_equipment_capabilities: { hasStage1Heat: true, hasStage1Cool: true },
    current_temperature: { temperatureValue: { temperature: { value: 21 } } },
    target_temperature_settings: {
      enabled: { value: true },
      targetTemperature: { setpointType: 'SET_POINT_TYPE_HEAT', heatingTarget: { value: 20 }, coolingTarget: { value: 24 } },
    },
    eco_mode_state: { ecoMode: 'ECO_MODE_INACTIVE' },
    battery_voltage: { batteryValue: { batteryVoltage: { value: 3.9 } } },
    current_humidity: { humidityValue: { humidity: { value: 45 } } },
  };
  if (homegraph !== true) {
    await consume({ traitStates: [trait('STRUCTURE_HOME', 'structure_info', { name: 'Home' })] });
  }
  return {
    platform,
    values,
    connection,
    registered,
    removed,
    commands,
    send: async (traits) => {
      await consume(homegraph === true ? traits : { traitStates: traits });
      await setImmediate();
    },
    consume,
    thermostatReady: thermostatReady.promise,
    get device() {
      return device;
    },
    get heatLink() {
      return heatLinkDevice;
    },
  };
}

// Redacted before/boost/cancel status shape supplied by no1knows in issue #363.
test('HomeGraph wireless Heat Link follows status snapshots and routes boost writes to its thermostat', async (context) => {
  let flow = await setup(context, { options: { logHotWaterEvents: true } }, true, true);
  await setImmediate();
  let link = flow.heatLink;
  assert.notEqual(link, undefined);
  let events = [];
  link.log = { info: (...args) => events.push(args) };
  let C = hap.Characteristic;
  let service = link.switchService;
  assert.notEqual(service, undefined);
  assert.equal(link.thermostatService, undefined, 'boost status does not imply water-temperature control');
  assert.equal(link.deviceData.serialNumber, 'HEATLINKFIXTURE');
  assert.equal(link.deviceData.softwareVersion, '2.1.2');
  assert.equal(link.deviceData.has_hot_water_control, true);
  assert.equal(link.deviceData.has_hot_water_temperature, false);
  assert.equal(link.deviceData.hot_water_active, false, 'initial Idle state reports no hot-water heating');
  let identity = [link.accessory.UUID, service.UUID, service.subtype];
  let control = service.getCharacteristic(C.On);
  assert.equal(await control.handleGetRequest(), false);
  for (let [hotWater, active] of [
    [{ hotWaterState: 3, boostTimerEnd: { seconds: '1796631557', nanos: 594784000 } }, true],
    [{ hotWaterState: 6, boostTimerEnd: { seconds: '1796631557', nanos: 594784000 } }, true],
    [{ hotWaterState: 6, boostTimerEnd: {} }, false],
    [{ hotWaterState: 3, boostTimerEnd: {} }, false],
  ]) {
    await flow.send({ thermostatStatus: { deviceId: 'thermostat', mode: 4, availableModes: [1, 4, 5], temperatureScale: 1, hotWater } });
    assert.equal(control.value, active);
    assert.equal(await control.handleGetRequest(), active);
    assert.equal(link.switchService, service);
    assert.deepEqual([link.accessory.UUID, service.UUID, service.subtype], identity);
  }
  let offset = flow.commands.length;
  await control.handleSetRequest(true);
  assert.equal(await control.handleGetRequest(), true);
  for (let state of [3, 6]) {
    await flow.send({
      thermostatStatus: {
        deviceId: 'thermostat',
        temperatureScale: 1,
        hotWater: {
          hotWaterState: state,
          boostTimerEnd: { seconds: '1796631557', nanos: 594784000 },
        },
      },
    });
    assert.equal(control.value, true, 'timer-first start snapshots must not bounce the accepted switch off');
    assert.equal(await control.handleGetRequest(), true);
  }
  await control.handleSetRequest(false);
  assert.equal(await control.handleGetRequest(), false);
  for (let state of [6, 3]) {
    await flow.send({
      thermostatStatus: {
        deviceId: 'thermostat',
        temperatureScale: 1,
        hotWater: {
          hotWaterState: state,
          boostTimerEnd: {},
        },
      },
    });
    assert.equal(control.value, false, 'timer-first cancel snapshots must not bounce the accepted switch on');
    assert.equal(await control.handleGetRequest(), false);
  }
  assert.equal(events.filter((entry) => entry[0] === '%s on "%s" changed to "%s"').length, 2);
  assert.equal(events.filter((entry) => entry[0] === 'HomeKit requested hot-water boost "%s" on "%s"').length, 2);
  let writes = flow.commands.slice(offset);
  assert.equal(writes.length, 2);
  assert.deepEqual(
    writes.map((args) => args.slice(1, 4)),
    [
      ['EnergyService', 'UpdateHotWaterBoost', { deviceId: 'thermostat', duration: { seconds: 1800 } }],
      ['EnergyService', 'UpdateHotWaterBoost', { deviceId: 'thermostat', duration: { seconds: 0 } }],
    ],
  );
  flow.connection.grpcTransport.command = async () => ({ status: 7, data: [] });
  await assert.rejects(control.handleSetRequest(true));
  assert.equal(await control.handleGetRequest(), false, 'rejected writes retain the last accepted state');
});
for (let [setpointType, mode, restored] of [
  [0, 4, 'off'],
  [1, 1, 'heat'],
  [2, 2, 'cool'],
  [3, 3, 'heatcool'],
]) {
  test('HomeGraph Eco characteristic exits Eco and reconciles the restored mode: ' + restored, async (context) => {
    let flow = await setup(context, {}, true);
    await setImmediate();
    let device = flow.device;
    let C = hap.Characteristic;
    let control = device.thermostatService.getCharacteristic(C.EcoMode);
    let identity = [device.accessory.UUID, device.thermostatService.UUID, device.thermostatService.subtype];
    let status = {
      deviceId: 'thermostat',
      mode: 5,
      availableModes: [1, 2, 3, 4, 5],
      targetTemperatureSetPointType: setpointType,
      ecoSetpoints: {},
    };
    await flow.send({ thermostatStatus: status });
    assert.equal(
      flow.connection.homegraphAPI.resources.get('thermostat').value.thermostatStatus.targetTemperatureSetPointType,
      setpointType,
    );
    assert.equal(control.value, true, 'Eco is active even when both Eco temperature limits are disabled');
    assert.equal(await control.handleGetRequest(), true);
    let offset = flow.commands.length;
    await control.handleSetRequest(false);
    assert.deepEqual(
      flow.commands.slice(offset).map((args) => args[2]),
      ['UpdateTraits'],
    );
    assert.deepEqual(flow.commands.at(-1)[3].request[0].categories[0].traits, [{ name: 'mode', value: { text: restored } }]);
    assert.equal(await control.handleGetRequest(), false);
    await flow.send({ thermostatStatus: { ...status, mode, heatSetpointC: { value: 20 }, coolSetpointC: { value: 24 } } });
    assert.equal(device.deviceData.eco_mode, 'off');
    assert.equal(device.deviceData.hvac_mode, restored === 'heatcool' ? 'range' : restored);
    assert.equal(control.value, false);
    assert.deepEqual([device.accessory.UUID, device.thermostatService.UUID, device.thermostatService.subtype], identity);
    await flow.send({ thermostatStatus: status });
    flow.connection.grpcTransport.command = async () => ({ status: 7, data: [] });
    await assert.rejects(control.handleSetRequest(false));
    assert.equal(await control.handleGetRequest(), true, 'Rejected writes preserve the reported Eco state');
  });
}

async function externalCooling(context) {
  let file = new URL('../src/plugins/daikinsystem.mjs', import.meta.url);
  await importSource(file);
  let calls = [];
  let unit = { pow: '0', mode: '3', stemp: '22', shum: '0', f_rate: 'A', f_dir: '3' };
  context.mock.method(globalThis, 'fetch', async (url) => {
    let request = new URL(url);
    if (request.hostname !== 'unit.invalid') {
      return new Response(JSON.stringify({ objects: [] }));
    }
    if (request.pathname === '/aircon/get_control_info') {
      return new Response('ret=OK,' + new URLSearchParams(unit).toString().replaceAll('&', ','));
    }
    Object.assign(unit, Object.fromEntries(request.searchParams));
    calls.push(unit.pow === '0' ? 'off' : Number(unit.stemp));
    return new Response('ret=OK');
  });
  return { calls, unit, external: '"' + fileURLToPath(file) + '" http://unit.invalid modes=cool,off' };
}

test('Protobuf reconciles startup and manual power changes on the next thermostat update', async (context) => {
  let { calls, unit, external } = await externalCooling(context);
  let flow = await setup(context, { devices: [{ serialNumber: 'FLOW-' + nextSerial, external }] });
  let target = flow.values.target_temperature_settings.targetTemperature;
  target.setpointType = 'SET_POINT_TYPE_COOL';
  target.coolingTarget.value = 22;
  flow.values.hvac_control = { hvacState: { coolStage1Active: true } };
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  await flow.thermostatReady;
  assert.deepEqual(calls, [22]);
  unit.pow = '0';
  await flow.send([trait('DEVICE_THERMOSTAT', 'current_temperature', { temperatureValue: { temperature: { value: 25.5 } } })]);
  assert.deepEqual(calls, [22, 22]);
});

test('Protobuf waits for confirmed idle before powering off a unit running during restart', async (context) => {
  let { calls, unit, external } = await externalCooling(context);
  unit.pow = '1';
  let flow = await setup(context, { devices: [{ serialNumber: 'FLOW-' + nextSerial, external }] });
  delete flow.values.hvac_control;
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  await flow.thermostatReady;
  assert.deepEqual(calls, []);
  await flow.send([trait('DEVICE_THERMOSTAT', 'hvac_control', { hvacState: {} }, 'CONFIRMED')]);
  assert.deepEqual(calls, ['off']);
});

test('Protobuf stops external cooling on an idle HVAC report after raising the HomeKit target', async (context) => {
  let { calls, external } = await externalCooling(context);
  let flow = await setup(context, { devices: [{ serialNumber: 'FLOW-' + nextSerial, external }] });
  let settings = flow.values.target_temperature_settings;
  settings.targetTemperature.setpointType = 'SET_POINT_TYPE_COOL';
  settings.targetTemperature.coolingTarget.value = 22;
  flow.values.current_temperature.temperatureValue.temperature.value = 24;
  flow.values.hvac_control = { hvacState: {} };
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  await flow.thermostatReady;
  let C = hap.Characteristic;
  let service = flow.device.thermostatService;
  let control = (hvacState) => trait('DEVICE_THERMOSTAT', 'hvac_control', { hvacState }, 'CONFIRMED');
  await flow.send([control({ coolStage1Active: true })]);
  assert.deepEqual(calls, [22]);
  await service.getCharacteristic(C.TargetTemperature).handleSetRequest(26);
  assert.equal(flow.commands.at(-1)[2], 'BatchUpdateState');
  await flow.send([trait('DEVICE_THERMOSTAT', 'current_temperature', { temperatureValue: { temperature: { value: 24.5 } } })]);
  assert.deepEqual(calls, [22]);
  assert.equal(await service.getCharacteristic(C.TargetTemperature).handleGetRequest(), 26);
  settings.targetTemperature.coolingTarget.value = 26;
  await flow.send([trait('DEVICE_THERMOSTAT', 'target_temperature_settings', settings)]);
  assert.equal(service.getCharacteristic(C.CurrentHeatingCoolingState).value, C.CurrentHeatingCoolingState.COOL);
  assert.deepEqual(calls, [22, 26]);
  await flow.send([control({})]);
  assert.deepEqual(calls, [22, 26, 'off']);
  assert.equal(service.getCharacteristic(C.CurrentHeatingCoolingState).value, C.CurrentHeatingCoolingState.OFF);
  assert.equal(service.getCharacteristic(C.TargetHeatingCoolingState).value, C.TargetHeatingCoolingState.COOL);
  await flow.send([control({ coolStage1Active: false })]);
  assert.deepEqual(calls, [22, 26, 'off']);
});

for (let [mode, characteristic, requested, later] of [
  [2, hap.Characteristic.TargetTemperature, 24.5, 25],
  [3, hap.Characteristic.CoolingThresholdTemperature, 24.5, 25],
  [3, hap.Characteristic.HeatingThresholdTemperature, 19.5, 18],
  [
    2,
    hap.Characteristic.TargetHeatingCoolingState,
    hap.Characteristic.TargetHeatingCoolingState.HEAT,
    hap.Characteristic.TargetHeatingCoolingState.COOL,
  ],
]) {
  test('HomeGraph ambient updates preserve a HomeKit write to ' + characteristic.name, async (context) => {
    let { calls, external } = await externalCooling(context);
    let devices = [{ serialNumber: 'FLOWHG' + nextSerial, external, logThermostatEvents: true }];
    let flow = await setup(context, { devices }, true);
    await flow.thermostatReady;
    let C = hap.Characteristic;
    let service = flow.device.thermostatService;
    let status = {
      deviceId: 'thermostat',
      mode,
      availableModes: [1, 2, 3, 4, 5],
      ambientTemperatureC: { value: 23 },
      heatSetpointC: { value: 19 },
      coolSetpointC: { value: 24 },
      cooling: true,
    };
    await flow.send({ thermostatStatus: status });
    assert.deepEqual(calls, [24]);
    let events = [];
    flow.device.log = { info: (...args) => events.push(args), debug() {} };
    let target = service.getCharacteristic(characteristic);
    await target.handleSetRequest(requested);
    let count = flow.commands.length;
    await flow.send({ thermostatStatus: { ...status, ambientTemperatureC: { value: 23.5 } } });
    assert.equal(service.getCharacteristic(C.CurrentTemperature).value, 23.5);
    assert.deepEqual(calls, [24], 'the old target must not be sent to the external module again');
    assert.equal(target.value, requested);
    assert.equal(await target.handleGetRequest(), requested);
    assert.equal(events.length, 1);
    if (characteristic === C.TargetHeatingCoolingState) {
      status.mode = 1;
    } else if (characteristic === C.HeatingThresholdTemperature) {
      status.heatSetpointC.value = requested;
    } else {
      status.coolSetpointC.value = requested;
    }
    await flow.send({ thermostatStatus: status });
    await flow.send({ thermostatStatus: { ...status, cooling: false } });
    let coolingTarget = characteristic === C.TargetTemperature || characteristic === C.CoolingThresholdTemperature;
    assert.deepEqual(calls, coolingTarget === true ? [24, requested, 'off'] : [24, 'off']);
    assert.equal(flow.commands.length, count);
    assert.equal(await target.handleGetRequest(), requested);
    // Later genuine changes at the thermostat still reach HomeKit.
    await flow.send({ thermostatStatus: { ...status, mode, heatSetpointC: { value: 18 }, coolSetpointC: { value: 25 } } });
    assert.equal(await target.handleGetRequest(), later);
  });
}

test('HomeGraph temperature traits update Kitchen and the external module after a typed snapshot', async (context) => {
  let { calls, external } = await externalCooling(context);
  let flow = await setup(context, { devices: [{ serialNumber: 'FLOWHG' + nextSerial, external }] }, true);
  await flow.thermostatReady;
  let C = hap.Characteristic;
  let service = flow.device.thermostatService;
  await flow.send({
    thermostatStatus: {
      deviceId: 'thermostat',
      mode: 2,
      ambientTemperatureC: { value: 24.5 },
      coolSetpointC: { value: 24.5 },
    },
  });
  let push = (values) =>
    flow.send({
      uuid: { value: 'thermostat' },
      category: [{ name: 'temperatureSetting', traits: Object.entries(values).map(([name, value]) => ({ name, value })) }],
    });
  await push({
    ambientAirTemperatureC: { number: 25 },
    thermostatTemperatureSetpointC: { number: 24 },
    activeThermostatMode: { text: 'cool' },
  });
  assert.equal(service.getCharacteristic(C.CurrentTemperature).value, 25);
  assert.equal(service.getCharacteristic(C.TargetTemperature).value, 24);
  assert.equal(service.getCharacteristic(C.CurrentHeatingCoolingState).value, C.CurrentHeatingCoolingState.COOL);
  assert.deepEqual(calls, [24]);
  await service.getCharacteristic(C.TargetTemperature).handleSetRequest(23);
  await push({ ambientAirTemperatureC: { number: 25.5 } });
  assert.deepEqual(calls, [24]);
  await push({ thermostatTemperatureSetpointC: { number: 23 } });
  await push({ thermostatTemperatureSetpointC: { number: 23 } });
  assert.deepEqual(calls, [24, 23]);
});

test('HomeGraph idle push stops external cooling even when the last thermostat snapshot was cooling', async (context) => {
  let { calls, external } = await externalCooling(context);
  let flow = await setup(context, { devices: [{ serialNumber: 'FLOWHG' + nextSerial, external }] }, true);
  await flow.thermostatReady;
  let C = hap.Characteristic;
  let service = flow.device.thermostatService;
  let status = {
    deviceId: 'thermostat',
    mode: 2,
    availableModes: [1, 2, 3, 4, 5],
    ambientTemperatureC: { value: 24 },
    coolSetpointC: { value: 22 },
    cooling: true,
  };
  await flow.send({ thermostatStatus: status });
  assert.deepEqual(calls, [22]);
  await service.getCharacteristic(C.TargetTemperature).handleSetRequest(26);
  assert.deepEqual(calls, [22], 'a requested setpoint alone cannot confirm idle');
  let idle = {
    uuid: { value: 'thermostat' },
    category: [{ name: 'temperatureSetting', traits: [{ name: 'activeThermostatMode', value: { text: 'none' } }] }],
  };
  await flow.send(idle);
  assert.deepEqual(calls, [22, 'off']);
  assert.equal(service.getCharacteristic(C.CurrentHeatingCoolingState).value, C.CurrentHeatingCoolingState.OFF);
  assert.equal(service.getCharacteristic(C.TargetHeatingCoolingState).value, C.TargetHeatingCoolingState.COOL);
  await flow.send(idle);
  await flow.connection.homegraphAPI.refresh();
  await setImmediate();
  assert.deepEqual(calls, [22, 'off']);
  await flow.send({ thermostatStatus: status });
  assert.deepEqual(calls, [22, 'off', 22]);
});

test('HomeGraph typed snapshots follow API cache, System and real HAP while preserving thermostat identity', async (context) => {
  let flow = await setup(context, {}, true);
  await setImmediate();
  let C = hap.Characteristic;
  let device = flow.device;
  assert.notEqual(device, undefined);
  let service = device.thermostatService;
  let identity = [device.accessory.UUID, service.UUID, service.subtype];
  assert.equal(service.getCharacteristic(C.TargetTemperature).value, 20);
  for (let temperature of [25, 25.5, 25]) {
    await flow.send({
      thermostatStatus: {
        deviceId: 'thermostat',
        mode: 2,
        availableModes: [1, 2, 3, 4, 5],
        temperatureScale: 1,
        ambientTemperatureC: { value: 23.84 },
        ambientHumidityPercent: { value: 55.1 },
        coolSetpointC: { value: temperature },
      },
    });
    assert.equal(service.getCharacteristic(C.TargetHeatingCoolingState).value, C.TargetHeatingCoolingState.COOL);
    assert.equal(await service.getCharacteristic(C.TargetTemperature).handleGetRequest(), temperature);
    assert.equal(service.getCharacteristic(C.CurrentRelativeHumidity).value, 55);
    assert.equal(service.getCharacteristic(C.CurrentHeatingCoolingState).value, C.CurrentHeatingCoolingState.OFF);
  }
  await service.getCharacteristic(C.TargetTemperature).handleSetRequest(26);
  assert.deepEqual(flow.commands.at(-1).slice(1, 4), [
    'EnergyService',
    'UpdateTargetTemperature',
    { deviceId: 'thermostat', mode: 'THERMOSTAT_MODE_COOL', temperature: { value: 26 }, hvacActor: 'HVAC_ACTOR_IOS' },
  ]);
  await flow.send({
    thermostatStatus: {
      deviceId: 'thermostat',
      mode: 4,
      temperatureScale: 1,
      ambientTemperatureC: { value: 23.84 },
      ambientHumidityPercent: { value: 55.1 },
    },
  });
  assert.equal(service.getCharacteristic(C.TargetHeatingCoolingState).value, C.TargetHeatingCoolingState.OFF);
  assert.equal(Number.isFinite(await service.getCharacteristic(C.TargetTemperature).handleGetRequest()), true);
  assert.deepEqual([device.accessory.UUID, service.UUID, service.subtype], identity);
  assert.equal(flow.registered.length, 1);
  assert.equal(flow.removed.length, 0);
});

test('thermostat event logs distinguish HomeKit requests and cloud reports without repeating matching command echoes', async (context) => {
  let flow = await setup(context, { devices: [{ serialNumber: 'LOGGING-ECHO-TEST', logThermostatEvents: true }] });
  flow.values.device_identity.serialNumber = 'LOGGING-ECHO-TEST';
  await flow.send(Object.entries(flow.values).map(([label, value]) => trait('DEVICE_THERMOSTAT', label, value)));
  let entries = [];
  flow.device.log = { info: (...args) => entries.push(args), debug() {}, warn() {} };
  const C = hap.Characteristic;
  let service = flow.device.thermostatService;
  let settings = structuredClone(flow.values.target_temperature_settings);
  await service.getCharacteristic(C.TargetHeatingCoolingState).handleSetRequest(C.TargetHeatingCoolingState.COOL);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0], ['HomeKit requested "%s" mode on "%s"', 'Cool', flow.device.deviceData.description]);
  settings.targetTemperature.setpointType = 'SET_POINT_TYPE_COOL';
  await flow.send([trait('DEVICE_THERMOSTAT', 'target_temperature_settings', settings)]);
  assert.equal(entries.length, 1, 'matching mode echo is silent');
  await service.getCharacteristic(C.TargetTemperature).handleSetRequest(25);
  assert.equal(entries.length, 2);
  assert.match(entries[1][0], /^HomeKit requested /);
  settings.targetTemperature.coolingTarget.value = 25;
  await flow.send([trait('DEVICE_THERMOSTAT', 'target_temperature_settings', settings)]);
  assert.equal(entries.length, 2, 'matching target echo is silent');
  await service.getCharacteristic(C.TargetTemperature).handleSetRequest(25);
  assert.equal(entries.length, 2, 'accepting an unchanged target is silent');
  settings.targetTemperature.setpointType = 'SET_POINT_TYPE_HEAT';
  settings.targetTemperature.heatingTarget.value = 21;
  await flow.send([trait('DEVICE_THERMOSTAT', 'target_temperature_settings', settings)]);
  assert.equal(entries.length, 4);
  assert.equal(
    entries.slice(2).every((entry) => entry[0].includes(' was set on ') || entry[0].includes(' was changed to ')),
    true,
  );
  await flow.send([trait('DEVICE_THERMOSTAT', 'target_temperature_settings', settings)]);
  assert.equal(entries.length, 4, 'unchanged backend snapshots are silent');
  flow.connection.grpcTransport.command = async () => ({ status: 13, data: [] });
  await assert.rejects(service.getCharacteristic(C.TargetTemperature).handleSetRequest(22));
  assert.equal(entries.length, 4, 'rejected commands are not logged as changes');
});

for (let control of ['humidifier', 'dehumidifier']) {
  test('generic ' + control + ' targets follow Observe and HomeKit writes without fabricating equipment activity', async (context) => {
    let flow = await setup(context);
    Object.assign(flow.values, {
      hvac_equipment_capabilities: {
        [control === 'humidifier' ? 'hasHumidifier' : 'hasDehumidifier']: true,
        hasStage1Heat: true,
        hasStage1Cool: true,
      },
      humidity_control_settings: {
        targetHumidity: { value: 50, enabled: true },
        [control + 'TargetHumidity']: {},
        quietEndSecondsInDay: 18000,
      },
      hvac_control: { hvacState: {} },
    });
    await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
    let C = hap.Characteristic;
    let service = flow.device.humidifierDehumidifierService;
    let identity = [flow.device.accessory.UUID, service.UUID, service.subtype];
    let target = service.getCharacteristic(
      C[control === 'humidifier' ? 'RelativeHumidityHumidifierThreshold' : 'RelativeHumidityDehumidifierThreshold'],
    );
    let active = service.getCharacteristic(C.Active);
    let activity = service.getCharacteristic(C.CurrentHumidifierDehumidifierState);
    assert.equal(await target.handleGetRequest(), 50);
    assert.equal(await active.handleGetRequest(), C.Active.ACTIVE);
    assert.equal(await activity.handleGetRequest(), C.CurrentHumidifierDehumidifierState.IDLE);
    for (let value of [55, 50]) {
      await flow.send([
        trait('DEVICE_THERMOSTAT', 'humidity_control_settings', {
          ...flow.values.humidity_control_settings,
          targetHumidity: { value, enabled: true },
        }),
      ]);
      assert.equal(target.value, value);
      assert.equal(await target.handleGetRequest(), value);
    }
    for (let running of [true, false]) {
      await flow.send([trait('DEVICE_THERMOSTAT', 'hvac_control', { hvacState: { [control + 'Active']: running } })]);
      assert.equal(await active.handleGetRequest(), C.Active.ACTIVE);
      assert.equal(
        await activity.handleGetRequest(),
        running === true
          ? C.CurrentHumidifierDehumidifierState[control === 'humidifier' ? 'HUMIDIFYING' : 'DEHUMIDIFYING']
          : C.CurrentHumidifierDehumidifierState.IDLE,
      );
    }
    await target.handleSetRequest(55);
    let update = flow.commands.at(-1)[3].batchUpdateStateRequest[0];
    assert.deepEqual(update.stateMask.paths, ['target_humidity.value']);
    assert.deepEqual(update.state.value.targetHumidity, { enabled: true, value: 55 });
    assert.equal(update.state.value.quietEndSecondsInDay, 18000);
    let count = flow.commands.length;
    await active.handleSetRequest(C.Active.INACTIVE);
    assert.equal(flow.commands.length, count + 1, 'enable change must not resend the target');
    update = flow.commands.at(-1)[3].batchUpdateStateRequest[0];
    assert.deepEqual(update.stateMask.paths, ['target_humidity.enabled']);
    assert.equal(update.state.value.targetHumidity.enabled, false);
    assert.equal(flow.device.deviceData[control + '_enabled'], false);
    assert.equal(flow.device.deviceData[control + '_state'], false);
    assert.equal(await active.handleGetRequest(), C.Active.INACTIVE);
    await active.handleSetRequest(C.Active.ACTIVE);
    assert.equal(flow.device.deviceData[control + '_enabled'], true);
    assert.equal(flow.device.deviceData[control + '_state'], false, 'accepted enable must not fabricate running equipment');
    assert.equal(await activity.handleGetRequest(), C.CurrentHumidifierDehumidifierState.IDLE);
    assert.deepEqual([flow.device.accessory.UUID, service.UUID, service.subtype], identity);
    assert.equal(flow.device.humidifierDehumidifierService, service);
    flow.connection.grpcTransport.command = async () => ({ status: 7 });
    await assert.rejects(active.handleSetRequest(C.Active.INACTIVE));
    assert.equal(await active.handleGetRequest(), C.Active.ACTIVE);
  });
}
test('dual humidity settings keep enabled modes separate from equipment activity', async (context) => {
  let flow = await setup(context);
  Object.assign(flow.values, {
    hvac_equipment_capabilities: { hasHumidifier: true, hasDehumidifier: true, hasStage1Heat: true, hasStage1Cool: true },
    humidity_control_settings: {
      humidifierTargetHumidity: { value: 40, enabled: false },
      dehumidifierTargetHumidity: { value: 60, enabled: true },
    },
    hvac_control: { hvacState: {} },
  });
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  let C = hap.Characteristic;
  let service = flow.device.humidifierDehumidifierService;
  let mode = service.getCharacteristic(C.TargetHumidifierDehumidifierState);
  let activity = service.getCharacteristic(C.CurrentHumidifierDehumidifierState);
  assert.equal(await mode.handleGetRequest(), C.TargetHumidifierDehumidifierState.DEHUMIDIFIER);
  assert.equal(await activity.handleGetRequest(), C.CurrentHumidifierDehumidifierState.IDLE);
  for (let [humidifier, dehumidifier, expected] of [
    [true, false, C.TargetHumidifierDehumidifierState.HUMIDIFIER],
    [true, true, C.TargetHumidifierDehumidifierState.HUMIDIFIER_OR_DEHUMIDIFIER],
  ]) {
    await flow.send([
      trait('DEVICE_THERMOSTAT', 'humidity_control_settings', {
        humidifierTargetHumidity: { value: 40, enabled: humidifier },
        dehumidifierTargetHumidity: { value: 60, enabled: dehumidifier },
      }),
    ]);
    assert.equal(mode.value, expected);
    assert.equal(await mode.handleGetRequest(), expected);
    assert.equal(await activity.handleGetRequest(), C.CurrentHumidifierDehumidifierState.IDLE);
  }
  await mode.handleSetRequest(C.TargetHumidifierDehumidifierState.DEHUMIDIFIER);
  assert.equal(flow.device.deviceData.humidifier_enabled, false);
  assert.equal(flow.device.deviceData.dehumidifier_enabled, true);
  assert.equal(flow.device.deviceData.humidifier_state, false);
  assert.equal(flow.device.deviceData.dehumidifier_state, false);
  assert.deepEqual(
    flow.commands.map((entry) => entry[3].batchUpdateStateRequest[0].stateMask.paths),
    [['humidifier_target_humidity.enabled'], ['dehumidifier_target_humidity.enabled']],
  );
});
test('HomeKit temperature source writes target the parent and Observe updates both accessories', async (context) => {
  let flow = await setup(context);
  let settings = {
    rcsControlMode: 'RCS_CONTROL_MODE_SCHEDULE',
    associatedRcsSensors: [{ deviceId: { resourceId: 'DEVICE_SENSOR' } }],
    activeRcsSelection: { rcsSourceType: 'RCS_SOURCE_TYPE_BACKPLATE' },
  };
  flow.values.remote_comfort_sensing_settings = settings;
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  let thermostat = flow.device;
  await flow.send([
    trait('DEVICE_SENSOR', 'device_identity', { serialNumber: 'SOURCE_SENSOR', productIdDescription: { literal: 'KRX' } }),
    trait('DEVICE_SENSOR', 'device_info', { typeName: 'nest.resource.NestKryptoniteResource', pairerId: { resourceId: 'STRUCTURE_HOME' } }),
    trait('DEVICE_SENSOR', 'current_temperature', { temperatureValue: { temperature: { value: 19 } } }),
    trait('DEVICE_SENSOR', 'battery', { assessedVoltage: { value: 3 } }),
    trait('DEVICE_SENSOR', 'last_updated_beacon', { lastBeaconTime: { seconds: String(Math.floor(Date.now() / 1000)) } }),
  ]);
  let sensor = flow.registered.find((accessory) => accessory.getService(hap.Service.TemperatureSensor) !== undefined);
  assert.notEqual(sensor, undefined);
  let remoteControl = sensor.getService(hap.Service.TemperatureSensor).getCharacteristic(hap.Characteristic.ActiveTemperatureSensor);
  let internalControl = thermostat.thermostatService.getCharacteristic(hap.Characteristic.ActiveTemperatureSensor);
  assert.equal(internalControl.value, true);
  assert.equal(remoteControl.value, false);
  await remoteControl.handleSetRequest(true);
  let update = flow.commands.at(-1)[3].batchUpdateStateRequest[0];
  assert.equal(update.traitRequest.resourceId, 'DEVICE_THERMOSTAT');
  assert.equal(update.state.value.rcsControlMode, 'RCS_CONTROL_MODE_SCHEDULE_OVERRIDE');
  await flow.send([trait('DEVICE_THERMOSTAT', 'remote_comfort_sensing_settings', update.state.value)]);
  assert.equal(internalControl.value, false);
  assert.equal(remoteControl.value, true);
  assert.equal(await internalControl.handleGetRequest(), false);
  assert.equal(await remoteControl.handleGetRequest(), true);
  await internalControl.handleSetRequest(true);
  update = flow.commands.at(-1)[3].batchUpdateStateRequest[0];
  assert.equal(update.traitRequest.resourceId, 'DEVICE_THERMOSTAT');
  assert.equal(update.state.value.rcsControlMode, 'RCS_CONTROL_MODE_HOLD');
  assert.deepEqual(update.state.value.activeRcsSelection, { rcsSourceType: 'RCS_SOURCE_TYPE_BACKPLATE' });
  await flow.send([trait('DEVICE_THERMOSTAT', 'remote_comfort_sensing_settings', update.state.value)]);
  assert.equal(internalControl.value, true);
  assert.equal(remoteControl.value, false);
  await remoteControl.handleSetRequest(false);
  assert.equal(flow.commands.length, 2, 'unselected Off and Observe updates must not send commands');
  flow.connection.grpcTransport.command = async () => ({ status: 14 });
  // This harness retains the supplied transport object, so a rejected command reaches the real HAP error boundary.
  await assert.rejects(remoteControl.handleSetRequest(true));
  assert.equal(await remoteControl.handleGetRequest(), false);
});

test('split Observe traits create one thermostat, publish remote Off, then remove the same accessory', async (context) => {
  let flow = await setup(context);
  for (let [label, values] of Object.entries(flow.values)) {
    await flow.send([trait('DEVICE_THERMOSTAT', label, values)]);
  }
  assert.equal(flow.registered.length, 1);
  assert.equal(flow.device.deviceData.serialNumber, flow.values.device_identity.serialNumber);
  let accessory = flow.device.accessory;
  let target = flow.device.thermostatService.getCharacteristic(hap.Characteristic.TargetHeatingCoolingState);
  assert.equal(target.value, hap.Characteristic.TargetHeatingCoolingState.HEAT);
  await flow.send([
    trait('DEVICE_THERMOSTAT', 'target_temperature_settings', {
      ...flow.values.target_temperature_settings,
      enabled: { value: false },
    }),
  ]);
  assert.equal(target.value, hap.Characteristic.TargetHeatingCoolingState.OFF);
  assert.equal(flow.device.deviceData.can_heat, true);
  assert.equal(flow.device.deviceData.can_cool, true);
  assert.equal(flow.device.accessory, accessory);
  assert.deepEqual(flow.commands, []);
  await flow.consume({ resourceMetas: [{ resourceId: 'DEVICE_THERMOSTAT', status: 'REMOVED' }] });
  assert.deepEqual(flow.removed, [accessory]);
});

test('accepted Observe state wins over confirmed state regardless of arrival order', async (context) => {
  let flow = await setup(context);
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  for (let reverse of [true, false]) {
    let states = [
      trait('DEVICE_THERMOSTAT', 'current_temperature', { temperatureValue: { temperature: { value: 19 } } }, 'CONFIRMED'),
      trait('DEVICE_THERMOSTAT', 'current_temperature', { temperatureValue: { temperature: { value: 23 } } }),
    ];
    await flow.send(reverse === true ? states.reverse() : states);
    assert.equal(flow.device.deviceData.current_temperature, 23);
    assert.equal(flow.device.thermostatService.getCharacteristic(hap.Characteristic.CurrentTemperature).value, 23);
  }
  assert.equal(flow.registered.length, 1);
});

test('HomeKit SET completes the real command route and rejects failed cloud writes without committing data', async (context) => {
  let flow = await setup(context);
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  await flow.device.set({ uuid: 'DEVICE_THERMOSTAT', temperature_scale: 'F' });
  assert.equal(flow.device.deviceData.temperature_scale, 'F');
  assert.equal(flow.commands.length, 1);
  assert.equal(flow.commands[0][2], 'BatchUpdateState');
  assert.equal(flow.commands[0][3].batchUpdateStateRequest[0].traitRequest.resourceId, 'DEVICE_THERMOSTAT');
  flow.connection.grpcTransport.command = async () => ({ status: 14 });
  await assert.rejects(flow.device.set({ uuid: 'DEVICE_THERMOSTAT', temperature_scale: 'C' }), AggregateError);
  assert.equal(flow.device.deviceData.temperature_scale, 'F');
  flow.connection.grpcTransport.command = async () => success();
  await flow.device.set({ uuid: 'DEVICE_THERMOSTAT', temperature_scale: 'C' });
  assert.equal(flow.device.deviceData.temperature_scale, 'C');
  await setImmediate();
  assert.equal(flow.registered.length, 1);
});

for (let mode of ['ECO_MODE_MANUAL_ECO', 'ECO_MODE_AUTO_ECO']) {
  test('Eco with disabled limits publishes Off and restores Cool after Observe: ' + mode, async (context) => {
    let flow = await setup(context);
    flow.values.target_temperature_settings.targetTemperature.setpointType = 'SET_POINT_TYPE_COOL';
    flow.values.target_temperature_settings.targetTemperature.heatingTarget.value = 19;
    flow.values.target_temperature_settings.targetTemperature.coolingTarget.value = 25;
    flow.values.eco_mode_settings = {
      ecoTemperatureHeat: { enabled: false, value: { value: 4.5 } },
      ecoTemperatureCool: { enabled: false, value: { value: 24.5 } },
    };
    await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
    let service = flow.device.thermostatService;
    let target = service.getCharacteristic(hap.Characteristic.TargetHeatingCoolingState);
    let eco = service.getCharacteristic(hap.Characteristic.EcoMode);
    let warnings = [];
    flow.device.accessory.on('characteristic-warning', (warning) => warnings.push(warning));
    assert.equal(target.value, hap.Characteristic.TargetHeatingCoolingState.COOL);

    // Eco state alone changes: normal mode stays cached and must not mask Eco Off.
    await flow.send([trait('DEVICE_THERMOSTAT', 'eco_mode_state', { ecoMode: mode })]);
    assert.equal(target.value, hap.Characteristic.TargetHeatingCoolingState.OFF);
    assert.equal(await target.handleGetRequest(), hap.Characteristic.TargetHeatingCoolingState.OFF);
    assert.equal(await eco.handleGetRequest(), true);
    assert.equal(flow.device.deviceData.target_temperature_low, 19);
    assert.equal(flow.device.deviceData.target_temperature_high, 25);
    assert.equal(await service.getCharacteristic(hap.Characteristic.TargetTemperature).handleGetRequest(), 25);
    assert.deepEqual(
      flow.connection.googleProtobufAPI.resources.get('DEVICE_THERMOSTAT').value.target_temperature_settings,
      flow.values.target_temperature_settings,
    );

    // Only the enabled cooling side may replace its normal target. Disabling it
    // again must restore the normal target without a fresh normal-settings trait.
    await flow.send([
      trait('DEVICE_THERMOSTAT', 'eco_mode_settings', {
        ...flow.values.eco_mode_settings,
        ecoTemperatureCool: { enabled: true, value: { value: 24.5 } },
      }),
    ]);
    assert.equal(target.value, hap.Characteristic.TargetHeatingCoolingState.COOL);
    assert.equal(flow.device.deviceData.target_temperature_low, 19);
    assert.equal(flow.device.deviceData.target_temperature_high, 24.5);
    assert.equal(await service.getCharacteristic(hap.Characteristic.TargetTemperature).handleGetRequest(), 24.5);
    await flow.send([trait('DEVICE_THERMOSTAT', 'eco_mode_settings', flow.values.eco_mode_settings)]);
    assert.equal(target.value, hap.Characteristic.TargetHeatingCoolingState.OFF);
    assert.equal(flow.device.deviceData.target_temperature_low, 19);
    assert.equal(flow.device.deviceData.target_temperature_high, 25);

    await flow.send([trait('DEVICE_THERMOSTAT', 'eco_mode_state', { ecoMode: 'ECO_MODE_INACTIVE' })]);
    assert.equal(target.value, hap.Characteristic.TargetHeatingCoolingState.COOL);
    assert.equal(await target.handleGetRequest(), hap.Characteristic.TargetHeatingCoolingState.COOL);
    assert.equal(await eco.handleGetRequest(), false);
    assert.equal(flow.device.thermostatService, service);
    assert.deepEqual(warnings, [], 'Disabled Eco limits must not produce out-of-range HomeKit values');
    assert.deepEqual(flow.commands, [], 'State mapping must not send commands to leave Eco or change settings');
  });
}

test('Eco translation waits for its Observe trait and normalises reported states', async (context) => {
  let flow = await setup(context);
  delete flow.values.eco_mode_state;
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  // An absent dependency is omitted; only a received Eco trait can supply a mapped state.
  assert.equal(Object.hasOwn(flow.device.deviceData, 'eco_mode'), false);
  let control = flow.device.thermostatService.getCharacteristic(hap.Characteristic.EcoMode);
  assert.equal(await control.handleGetRequest(), false);
  for (let [mode, expected] of [
    ['ECO_MODE_INACTIVE', 'off'],
    ['ECO_MODE_MANUAL_ECO', 'manual'],
    ['ECO_MODE_AUTO_ECO', 'auto'],
    [null, 'unknown'],
    ['ECO_MODE_UNSPECIFIED', 'unknown'],
    ['ECO_MODE_UNKNOWN', 'unknown'],
    ['ECO_MODE_INACTIVE', 'off'],
  ]) {
    await flow.send([trait('DEVICE_THERMOSTAT', 'eco_mode_state', { ecoMode: mode })]);
    assert.equal(flow.device.deviceData.eco_mode, expected);
    assert.equal(control.value, expected === 'manual' || expected === 'auto');
    assert.equal(await control.handleGetRequest(), expected === 'manual' || expected === 'auto');
    // A temperature-only patch must preserve the last reported Eco state and characteristic.
    await flow.send([trait('DEVICE_THERMOSTAT', 'current_temperature', { temperatureValue: { temperature: { value: 22 } } })]);
    assert.equal(flow.device.deviceData.eco_mode, expected);
    assert.equal(control.value, expected === 'manual' || expected === 'auto');
  }
  assert.deepEqual(flow.commands, []);
});

test('Eco characteristic writes use the existing command path and publish accepted state', async (context) => {
  let flow = await setup(context, { devices: [{ serialNumber: 'ECO-LOGGING-WRITES', logThermostatEvents: true }] });
  flow.values.device_identity.serialNumber = 'ECO-LOGGING-WRITES';
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  let control = flow.device.thermostatService.getCharacteristic(hap.Characteristic.EcoMode);
  let info = context.mock.method(flow.device.log, 'info');
  let notifications = [];
  control.on('change', (change) => notifications.push(change.newValue));
  assert.equal(await control.handleGetRequest(), false);
  for (let [value, mode] of [
    [1, 'manual'],
    [0, 'off'],
  ]) {
    await control.handleSetRequest(value, {});
    assert.equal(flow.device.deviceData.eco_mode, mode);
    assert.equal(await control.handleGetRequest(), value === 1);
    assert.equal(flow.commands.at(-1)[3].resourceRequest.resourceId, 'DEVICE_THERMOSTAT');
    assert.equal(
      flow.commands.at(-1)[3].resourceCommands[0].command.value.ecoMode,
      value === 1 ? 'ECO_MODE_MANUAL_ECO' : 'ECO_MODE_INACTIVE',
    );
  }
  await flow.send([trait('DEVICE_THERMOSTAT', 'eco_mode_state', { ecoMode: 'ECO_MODE_AUTO_ECO' })]);
  assert.equal(await control.handleGetRequest(), true);
  await control.handleSetRequest(false);
  assert.equal(flow.device.deviceData.eco_mode, 'off');
  assert.equal(await control.handleGetRequest(), false);
  assert.equal(flow.commands.length, 3, 'Observe changes must not echo commands');
  assert.deepEqual(notifications, [true, false, true, false]);
  await flow.send([trait('DEVICE_THERMOSTAT', 'eco_mode_state', { ecoMode: 'ECO_MODE_AUTO_ECO' })]);
  await control.handleSetRequest(true);
  assert.equal(flow.device.deviceData.eco_mode, 'manual', 'On explicitly selects manual Eco even when automatic Eco is active');
  assert.equal(await control.handleGetRequest(), true);
  assert.equal(flow.commands.at(-1)[3].resourceCommands[0].command.value.ecoMode, 'ECO_MODE_MANUAL_ECO');
  assert.equal(flow.commands.length, 4);
  assert.equal(flow.device.deviceData.target_temperature_low, 20);
  assert.equal(flow.device.deviceData.target_temperature_high, 24);
  assert.deepEqual(
    info.mock.calls.map((call) => call.arguments),
    ['On', 'Off', 'Off', 'On'].map((state) => ['HomeKit requested Eco mode "%s" on "%s"', state, flow.device.deviceData.description]),
  );
});

test('Eco characteristic waits for command acceptance and reports failures without changing state', async (context) => {
  let flow = await setup(context, { devices: [{ serialNumber: 'ECO-LOGGING-ACCEPTANCE', logThermostatEvents: true }] });
  flow.values.device_identity.serialNumber = 'ECO-LOGGING-ACCEPTANCE';
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  let control = flow.device.thermostatService.getCharacteristic(hap.Characteristic.EcoMode);
  let info = context.mock.method(flow.device.log, 'info');
  let command = flow.connection.grpcTransport.command;
  let started = Promise.withResolvers();
  let response = Promise.withResolvers();
  flow.connection.grpcTransport.command = () => {
    started.resolve();
    return response.promise;
  };
  let rejected = assert.rejects(control.handleSetRequest(true), (error) => error === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  await started.promise;
  assert.equal(flow.device.deviceData.eco_mode, 'off');
  assert.equal(control.value, false);
  assert.equal(info.mock.callCount(), 0, 'Pending commands must not log success');
  response.resolve({ status: 4 });
  await rejected;
  assert.equal(flow.device.deviceData.eco_mode, 'off');
  assert.equal(control.value, false);
  assert.equal(await control.handleGetRequest(), false, 'A failed write must not hide known device state');
  assert.equal(info.mock.callCount(), 0, 'Failed On commands must not log success');
  flow.connection.grpcTransport.command = command;
  await control.handleSetRequest(true);
  assert.equal(await control.handleGetRequest(), true);
  assert.equal(info.mock.callCount(), 1);
  flow.connection.grpcTransport.command = async () => ({
    status: 0,
    data: [{ traitOperations: [{ progress: 'COMPLETE', status: { code: 7 } }] }],
  });
  await assert.rejects(control.handleSetRequest(false), (error) => error === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  assert.equal(flow.device.deviceData.eco_mode, 'manual');
  assert.equal(control.value, true);
  assert.equal(await control.handleGetRequest(), true, 'A rejected command must not poison subsequent reads');
  assert.equal(info.mock.callCount(), 1, 'Rejected Off commands must not log success');
  await flow.send([trait('DEVICE_THERMOSTAT', 'eco_mode_state', { ecoMode: 'ECO_MODE_INACTIVE' })]);
  assert.equal(await control.handleGetRequest(), false);
});

test('Eco characteristic uses thermostat fault status and preserves known state', async (context) => {
  let flow = await setup(context);
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  let control = flow.device.thermostatService.getCharacteristic(hap.Characteristic.EcoMode);
  let fault = flow.device.thermostatService.getCharacteristic(hap.Characteristic.StatusFault);
  let attempts = 0;
  flow.connection.grpcTransport.command = async () => {
    attempts++;
    return { status: 14 };
  };
  for (let data of [
    { online: false, removed_from_base: false, eco_mode: 'manual' },
    { online: true, removed_from_base: true, eco_mode: 'manual' },
    { online: true, removed_from_base: false, eco_mode: 'unknown' },
  ]) {
    await flow.device.update(data);
    assert.equal(
      fault.value,
      data.online === true && data.removed_from_base === false
        ? hap.Characteristic.StatusFault.NO_FAULT
        : hap.Characteristic.StatusFault.GENERAL_FAULT,
    );
    assert.equal(control.value, data.eco_mode === 'manual');
    assert.equal(await control.handleGetRequest(), data.eco_mode === 'manual');
    await assert.rejects(control.handleSetRequest(false), (error) => error === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    assert.equal(await control.handleGetRequest(), data.eco_mode === 'manual', 'Cloud failures must not hide the current Eco state');
    await flow.device.update({ online: true, removed_from_base: false, eco_mode: 'auto' });
    assert.equal(await control.handleGetRequest(), true);
    assert.equal(fault.value, hap.Characteristic.StatusFault.NO_FAULT);
  }
  assert.equal(attempts, 3, 'Writes must use the existing command path rather than an Eco-specific availability gate');
});

test('Eco characteristic normalises state casing for notifications and reads', async (context) => {
  let flow = await setup(context);
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  let control = flow.device.thermostatService.getCharacteristic(hap.Characteristic.EcoMode);
  let notifications = [];
  control.on('change', (change) => notifications.push(change.newValue));
  for (let mode of ['manual', 'auto', 'off', 'MANUAL', 'AUTO', 'OFF', 'mAnUaL', 'aUtO', 'oFf']) {
    await flow.device.update({ eco_mode: mode });
    assert.equal(control.value, mode.toUpperCase() !== 'OFF');
    assert.equal(await control.handleGetRequest(), mode.toUpperCase() !== 'OFF');
  }
  assert.deepEqual(notifications, [true, true, false, true, true, false, true, true, false]);
  assert.deepEqual(flow.commands, []);
});

test('Eco commands target one thermostat, commit accepted state and reconcile Observe updates', async (context) => {
  let flow = await setup(context);
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  let control = flow.device.thermostatService.getCharacteristic(hap.Characteristic.EcoMode);
  for (let [value, mode] of [
    ['manual', 'ECO_MODE_MANUAL_ECO'],
    ['auto', 'ECO_MODE_AUTO_ECO'],
    ['off', 'ECO_MODE_INACTIVE'],
    ['MANUAL', 'ECO_MODE_MANUAL_ECO'],
    ['AUTO', 'ECO_MODE_AUTO_ECO'],
    ['OFF', 'ECO_MODE_INACTIVE'],
    ['mAnUaL', 'ECO_MODE_MANUAL_ECO'],
    ['aUtO', 'ECO_MODE_AUTO_ECO'],
    ['oFf', 'ECO_MODE_INACTIVE'],
  ]) {
    await flow.device.set({ uuid: 'DEVICE_THERMOSTAT', eco_mode: value });
    let [namespace, api, method, request] = flow.commands.at(-1);
    assert.deepEqual([namespace, api, method], ['nestlabs.gateway.v1.', 'ResourceApi', 'SendCommand']);
    assert.equal(request.resourceRequest.resourceId, 'DEVICE_THERMOSTAT');
    assert.equal(request.resourceCommands.length, 1);
    let command = request.resourceCommands[0];
    assert.equal(command.traitLabel, 'eco_mode_state');
    assert.equal(command.command.type_url, 'type.nestlabs.com/nest.trait.hvac.EcoModeStateTrait.EcoModeChangeRequest');
    assert.equal(command.command.value.ecoMode, mode);
    assert.equal(command.command.value.setAll, false);
    assert.equal(command.command.value.ecoModeActor.method, 'HVAC_ACTOR_METHOD_IOS');
    assert.equal(command.command.value.ecoModeActor.originator.resourceId, 'DEVICE_THERMOSTAT');
    assert.equal(flow.device.deviceData.eco_mode, value, 'Accepted SET commits the requested value, matching HVAC mode');
    assert.equal(await control.handleGetRequest(), mode !== 'ECO_MODE_INACTIVE');
    await flow.send([trait('DEVICE_THERMOSTAT', 'eco_mode_state', { ecoMode: mode })]);
    assert.equal(flow.device.deviceData.eco_mode, value.toLowerCase(), 'Observe restores canonical lowercase state');
    assert.equal(control.value, mode !== 'ECO_MODE_INACTIVE');
    assert.equal(await control.handleGetRequest(), mode !== 'ECO_MODE_INACTIVE');
  }
  await flow.send([trait('DEVICE_THERMOSTAT', 'eco_mode_state', { ecoMode: 'ECO_MODE_AUTO_ECO' })]);
  await flow.device.set({ uuid: 'DEVICE_THERMOSTAT', eco_mode: 'off' });
  assert.equal(flow.commands.at(-1)[3].resourceCommands[0].command.value.ecoMode, 'ECO_MODE_INACTIVE');
  assert.equal(flow.device.deviceData.eco_mode, 'off');
  await flow.send([trait('DEVICE_THERMOSTAT', 'eco_mode_state', { ecoMode: 'ECO_MODE_AUTO_ECO' })]);
  assert.equal(flow.device.deviceData.eco_mode, 'auto', 'Observe overrides the optimistic state');
  assert.equal(flow.commands.length, 10, 'Observe changes must not send commands');
  assert.equal(flow.device.deviceData.target_temperature_low, 20);
  assert.equal(flow.device.deviceData.target_temperature_high, 24);
});

test('Eco command failures preserve state and allow a subsequent command', async (context) => {
  let flow = await setup(context);
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  let command = flow.connection.grpcTransport.command;
  for (let response of [
    { status: 14 },
    { status: 0, data: [] },
    { status: 0, data: [{ traitOperations: [{ progress: 'PENDING' }] }] },
    { status: 0, data: [{ traitOperations: [{ progress: 'COMPLETE', status: { code: 7 } }] }] },
  ]) {
    flow.connection.grpcTransport.command = async () => response;
    await assert.rejects(flow.device.set({ uuid: 'DEVICE_THERMOSTAT', eco_mode: 'manual' }), AggregateError);
    assert.equal(flow.device.deviceData.eco_mode, 'off');
  }
  flow.connection.grpcTransport.command = command;
  await flow.device.set({ uuid: 'DEVICE_THERMOSTAT', eco_mode: 'manual' });
  assert.equal(flow.commands.length, 1);
  assert.equal(flow.device.deviceData.eco_mode, 'manual');
  await flow.send([trait('DEVICE_THERMOSTAT', 'eco_mode_state', { ecoMode: 'ECO_MODE_INACTIVE' })]);
  assert.equal(flow.device.deviceData.eco_mode, 'off');
});

for (let value of ['unknown', true, 'ECO_MODE_AUTO_ECO']) {
  test('invalid Eco SET preserves existing accessory state: ' + value, async (context) => {
    let flow = await setup(context);
    await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
    await assert.rejects(flow.device.set({ uuid: 'DEVICE_THERMOSTAT', eco_mode: value }), AggregateError);
    assert.equal(flow.device.deviceData.eco_mode, 'off');
    assert.deepEqual(flow.commands, []);
  });
}

for (let ecoMode of ['ECO_MODE_MANUAL_ECO', 'ECO_MODE_AUTO_ECO']) {
  for (let [heat, cool, type, key, mode] of [
    [true, false, hap.Characteristic.TargetTemperature, 'target_temperature_low', 'heat'],
    [false, true, hap.Characteristic.TargetTemperature, 'target_temperature_high', 'cool'],
    [true, true, hap.Characteristic.HeatingThresholdTemperature, 'target_temperature_low', 'range'],
    [true, true, hap.Characteristic.CoolingThresholdTemperature, 'target_temperature_high', 'range'],
  ]) {
    test(
      'Google Eco target requests normal settings without changing saved limits: ' + ecoMode + '/' + key + '/' + mode,
      async (context) => {
        let flow = await setup(context);
        flow.values.eco_mode_state = { ecoMode };
        flow.values.eco_mode_settings = {
          ecoTemperatureHeat: { enabled: heat, value: { value: 17 } },
          ecoTemperatureCool: { enabled: cool, value: { value: 28 } },
        };
        flow.values.target_temperature_settings.targetTemperature.setpointType =
          mode === 'heat' ? 'SET_POINT_TYPE_COOL' : 'SET_POINT_TYPE_HEAT';
        await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
        let control = flow.device.thermostatService.getCharacteristic(type);
        await control.handleSetRequest(23);
        assert.equal(flow.commands.length, 3);
        assert.equal(flow.commands[0][3].resourceCommands[0].traitLabel, 'eco_mode_state');
        let normalSettings = flow.commands[1][3].batchUpdateStateRequest[0].state.value;
        assert.equal(normalSettings.targetTemperature.setpointType, 'SET_POINT_TYPE_' + mode.toUpperCase());
        let target = flow.commands[2][3].batchUpdateStateRequest[0];
        assert.equal(target.traitRequest.traitLabel, 'target_temperature_settings');
        assert.equal(target.state.value.targetTemperature.setpointType, 'SET_POINT_TYPE_' + mode.toUpperCase());
        assert.equal(target.state.value.targetTemperature[key === 'target_temperature_low' ? 'heatingTarget' : 'coolingTarget'].value, 23);
        assert.deepEqual(
          flow.connection.googleProtobufAPI.resources.get('DEVICE_THERMOSTAT').value.eco_mode_settings,
          flow.values.eco_mode_settings,
        );
        assert.equal(
          flow.connection.googleProtobufAPI.resources.get('DEVICE_THERMOSTAT').value.eco_mode_state.ecoMode,
          ecoMode,
          'An accepted SET does not replace the authoritative source cache',
        );
        await flow.send([
          trait('DEVICE_THERMOSTAT', 'eco_mode_state', { ecoMode: 'ECO_MODE_INACTIVE' }),
          trait('DEVICE_THERMOSTAT', 'target_temperature_settings', target.state.value),
        ]);
        assert.equal(await control.handleGetRequest(), 23);
      },
    );
  }
}

for (let ecoMode of ['ECO_MODE_MANUAL_ECO', 'ECO_MODE_AUTO_ECO']) {
  for (let modeFirst of [false, true]) {
    test('HomeKit Off exits Eco Cool with split source updates: ' + ecoMode + '/' + modeFirst, async (context) => {
      let flow = await setup(context);
      flow.values.eco_mode_state = { ecoMode };
      flow.values.eco_mode_settings = {
        ecoTemperatureHeat: { enabled: false, value: { value: 17 } },
        ecoTemperatureCool: { enabled: true, value: { value: 28 } },
      };
      flow.values.target_temperature_settings.targetTemperature.setpointType = 'SET_POINT_TYPE_COOL';
      await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
      let control = flow.device.thermostatService.getCharacteristic(hap.Characteristic.TargetHeatingCoolingState);
      assert.equal(await control.handleGetRequest(), hap.Characteristic.TargetHeatingCoolingState.COOL);
      await control.handleSetRequest(hap.Characteristic.TargetHeatingCoolingState.OFF);
      assert.equal(flow.commands.length, 2);
      assert.equal(flow.commands[0][3].resourceCommands[0].command.value.ecoMode, 'ECO_MODE_INACTIVE');
      let normal = flow.commands[1][3].batchUpdateStateRequest[0].state.value;
      assert.equal(normal.enabled.value, false);
      assert.equal(control.value, hap.Characteristic.TargetHeatingCoolingState.OFF);
      assert.equal(await control.handleGetRequest(), hap.Characteristic.TargetHeatingCoolingState.OFF);
      // Google reports Eco and normal mode independently; exercise both arrival orders.
      let updates = [
        trait('DEVICE_THERMOSTAT', 'eco_mode_state', { ecoMode: 'ECO_MODE_INACTIVE' }),
        trait('DEVICE_THERMOSTAT', 'target_temperature_settings', { ...normal, enabled: {} }),
      ];
      if (modeFirst === true) {
        updates.reverse();
      }
      for (let update of updates) {
        await flow.send([update]);
      }
      assert.equal(flow.device.deviceData.eco_mode, 'off');
      assert.equal(flow.device.deviceData.hvac_mode, 'off');
      assert.equal(control.value, hap.Characteristic.TargetHeatingCoolingState.OFF);
      assert.equal(await control.handleGetRequest(), hap.Characteristic.TargetHeatingCoolingState.OFF);
    });
  }
}

for (let [initial, requested] of [
  ['HEAT', hap.Characteristic.TargetHeatingCoolingState.COOL],
  ['COOL', hap.Characteristic.TargetHeatingCoolingState.HEAT],
]) {
  test('temperature after accepted mode change rejects stale source mode and recovers: ' + initial, async (context) => {
    let flow = await setup(context);
    flow.values.target_temperature_settings.targetTemperature.setpointType = 'SET_POINT_TYPE_' + initial;
    await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
    let mode = flow.device.thermostatService.getCharacteristic(hap.Characteristic.TargetHeatingCoolingState);
    let target = flow.device.thermostatService.getCharacteristic(hap.Characteristic.TargetTemperature);
    await mode.handleSetRequest(requested);
    let previous = await target.handleGetRequest();
    await assert.rejects(target.handleSetRequest(23), (error) => error === hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
    assert.equal(target.statusCode, hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
    assert.equal(target.value, previous);
    assert.equal(flow.commands.length, 1, 'The conflicting temperature is rejected before any cloud command');
    assert.equal(await target.handleGetRequest(), previous);
    assert.equal(target.statusCode, hap.HAPStatus.SUCCESS);
    await flow.send([
      trait('DEVICE_THERMOSTAT', 'target_temperature_settings', flow.commands[0][3].batchUpdateStateRequest[0].state.value),
    ]);
    await target.handleSetRequest(23);
    assert.equal(flow.commands.length, 2);
    assert.equal(target.statusCode, hap.HAPStatus.SUCCESS);
    assert.equal(target.value, 23);
  });
}

for (let [initial, requested, heat, cool] of [
  ['COOL', hap.Characteristic.TargetHeatingCoolingState.HEAT, false, true],
  ['COOL', hap.Characteristic.TargetHeatingCoolingState.HEAT, false, false],
  ['HEAT', hap.Characteristic.TargetHeatingCoolingState.COOL, true, false],
  ['COOL', hap.Characteristic.TargetHeatingCoolingState.OFF, false, true],
]) {
  test('originating HomeKit controller receives final mode after Eco exit: ' + initial + '/' + requested + '/' + cool, async (context) => {
    let flow = await setup(context);
    flow.values.target_temperature_settings.targetTemperature.setpointType = 'SET_POINT_TYPE_' + initial;
    flow.values.eco_mode_state = { ecoMode: 'ECO_MODE_MANUAL_ECO' };
    flow.values.eco_mode_settings = {
      ecoTemperatureHeat: { enabled: heat, value: { value: 17 } },
      ecoTemperatureCool: { enabled: cool, value: { value: 28 } },
    };
    await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
    let mode = flow.device.thermostatService.getCharacteristic(hap.Characteristic.TargetHeatingCoolingState);
    let connection = {};
    let notifications = [];
    mode.on('change', (change) => {
      if (change.originator !== connection && (change.reason === 'event' || change.oldValue !== change.newValue)) {
        notifications.push(change.newValue);
      }
    });
    let command = flow.connection.grpcTransport.command;
    let started = Promise.withResolvers();
    let released = Promise.withResolvers();
    context.mock.method(flow.connection.grpcTransport, 'command', async (...args) => {
      let result = await command(...args);
      if (flow.commands.length === 1) {
        started.resolve();
        await released.promise;
      }
      return result;
    });
    let request = mode.handleSetRequest(requested, connection);
    await started.promise;
    await flow.send([trait('DEVICE_THERMOSTAT', 'eco_mode_state', { ecoMode: 'ECO_MODE_INACTIVE' })]);
    released.resolve();
    await request;
    await flow.send([
      trait('DEVICE_THERMOSTAT', 'target_temperature_settings', flow.commands[1][3].batchUpdateStateRequest[0].state.value),
    ]);
    assert.equal(mode.value, requested);
    assert.equal(await mode.handleGetRequest(), requested);
    assert.equal(notifications.at(-1), requested);
  });
}

// Model only the remote mask application. All HAP handlers, device lifecycle,
// System routing, protobuf request construction and Observe delivery remain real.
async function rangeWriteFlow(context) {
  let flow = await setup(context);
  flow.values.target_temperature_settings.targetTemperature.setpointType = 'SET_POINT_TYPE_RANGE';
  await flow.send(Object.entries(flow.values).map(([label, values]) => trait('DEVICE_THERMOSTAT', label, values)));
  let cloud = structuredClone(flow.values.target_temperature_settings);
  let snapshots = [];
  let backend = { rejectNext: false, afterWrite: undefined };
  let fields = {
    'target_temperature.heating_target': 'heatingTarget',
    'target_temperature.cooling_target': 'coolingTarget',
    'target_temperature.current_actor_info': 'currentActorInfo',
  };
  let command = flow.connection.grpcTransport.command;
  flow.connection.grpcTransport.command = async (...args) => {
    let response = await command(...args);
    if (backend.rejectNext === true) {
      backend.rejectNext = false;
      return { status: 0, data: [{ traitOperations: [{ progress: 'COMPLETE', status: { code: 13 } }] }] };
    }
    let update = args[3].batchUpdateStateRequest[0];
    assert.equal(update.traitRequest.resourceId, 'DEVICE_THERMOSTAT');
    assert.equal(update.traitRequest.traitLabel, 'target_temperature_settings');
    if (update.stateMask === undefined) {
      // Negative-control runs use the original whole-trait replacement behaviour.
      Object.assign(cloud, structuredClone(update.state.value));
    } else {
      assert.ok(update.stateMask.paths.length > 0);
      for (let path of update.stateMask.paths) {
        assert.equal(Object.hasOwn(fields, path), true, 'Unexpected range-write mask: ' + path);
        cloud.targetTemperature[fields[path]] = structuredClone(update.state.value.targetTemperature[fields[path]]);
      }
    }
    snapshots.push(structuredClone(cloud));
    await backend.afterWrite?.();
    return response;
  };
  return {
    ...flow,
    cloud,
    snapshots,
    backend,
    service: flow.device.thermostatService,
    echo: (value) => flow.send([trait('DEVICE_THERMOSTAT', 'target_temperature_settings', value)]),
  };
}

for (let reverse of [false, true]) {
  test('HomeKit Auto range preserves both writes before Observe and reconciles delayed echoes, reverse=' + reverse, async (context) => {
    let flow = await rangeWriteFlow(context);
    let writes = [
      [hap.Characteristic.CoolingThresholdTemperature, 26],
      [hap.Characteristic.HeatingThresholdTemperature, 19],
    ];
    if (reverse === true) {
      writes.reverse();
    }
    for (let [characteristic, value] of writes) {
      await flow.service.getCharacteristic(characteristic).handleSetRequest(value);
      await setImmediate();
    }
    assert.equal(flow.cloud.targetTemperature.heatingTarget.value, 19);
    assert.equal(flow.cloud.targetTemperature.coolingTarget.value, 26);
    let source = flow.connection.googleProtobufAPI.resources.get('DEVICE_THERMOSTAT').value.target_temperature_settings;
    assert.equal(source.targetTemperature.heatingTarget.value, 20);
    assert.equal(source.targetTemperature.coolingTarget.value, 24);
    // Deliver the first command's older echo after the second has completed.
    await flow.echo(flow.snapshots[0]);
    await flow.echo(flow.snapshots[1]);
    assert.equal(await flow.service.getCharacteristic(hap.Characteristic.HeatingThresholdTemperature).handleGetRequest(), 19);
    assert.equal(await flow.service.getCharacteristic(hap.Characteristic.CoolingThresholdTemperature).handleGetRequest(), 26);
    assert.equal(flow.commands.length, 2, 'Observe reconciliation must not issue replacement commands');
  });

  test('overlapping HomeKit Auto writes remain serialized and preserve both targets, reverse=' + reverse, async (context) => {
    let flow = await rangeWriteFlow(context);
    let started = Promise.withResolvers();
    let released = Promise.withResolvers();
    flow.backend.afterWrite = async () => {
      if (flow.snapshots.length === 1) {
        started.resolve();
        await released.promise;
      }
    };
    let writes = [
      [hap.Characteristic.CoolingThresholdTemperature, 26],
      [hap.Characteristic.HeatingThresholdTemperature, 19],
    ];
    if (reverse === true) {
      writes.reverse();
    }
    let first = flow.service.getCharacteristic(writes[0][0]).handleSetRequest(writes[0][1]);
    await started.promise;
    let second = flow.service.getCharacteristic(writes[1][0]).handleSetRequest(writes[1][1]);
    await setImmediate();
    let beforeRelease = flow.commands.length;
    released.resolve();
    await Promise.all([first, second]);
    assert.equal(beforeRelease, 1);
    assert.equal(flow.commands.length, 2);
    assert.equal(flow.cloud.targetTemperature.heatingTarget.value, 19);
    assert.equal(flow.cloud.targetTemperature.coolingTarget.value, 26);
  });
}

for (let [firstCharacteristic, firstValue, externalField, externalValue, secondCharacteristic, secondValue] of [
  [hap.Characteristic.CoolingThresholdTemperature, 26, 'coolingTarget', 23, hap.Characteristic.HeatingThresholdTemperature, 19],
  [hap.Characteristic.CoolingThresholdTemperature, 26, 'coolingTarget', 24, hap.Characteristic.HeatingThresholdTemperature, 19],
  [hap.Characteristic.HeatingThresholdTemperature, 19, 'heatingTarget', 18, hap.Characteristic.CoolingThresholdTemperature, 26],
  [hap.Characteristic.HeatingThresholdTemperature, 19, 'heatingTarget', 20, hap.Characteristic.CoolingThresholdTemperature, 26],
]) {
  test('HomeKit range write preserves an unobserved dial/app change: ' + externalField + '=' + externalValue, async (context) => {
    let flow = await rangeWriteFlow(context);
    await flow.service.getCharacteristic(firstCharacteristic).handleSetRequest(firstValue);
    // The device changes independently; intentionally do not deliver Observe yet.
    flow.cloud.targetTemperature[externalField].value = externalValue;
    await flow.service.getCharacteristic(secondCharacteristic).handleSetRequest(secondValue);
    assert.equal(flow.cloud.targetTemperature[externalField].value, externalValue);
    let changed = externalField === 'coolingTarget' ? 'heatingTarget' : 'coolingTarget';
    assert.equal(flow.cloud.targetTemperature[changed].value, secondValue);
    await flow.echo(flow.cloud);
    assert.equal(await flow.service.getCharacteristic(firstCharacteristic).handleGetRequest(), externalValue);
    assert.equal(await flow.service.getCharacteristic(secondCharacteristic).handleGetRequest(), secondValue);
    assert.equal(flow.commands.length, 2);
  });
}

test('rejected HomeKit cooling write cannot contaminate a later accepted heating write', async (context) => {
  let flow = await rangeWriteFlow(context);
  flow.backend.rejectNext = true;
  await assert.rejects(flow.service.getCharacteristic(hap.Characteristic.CoolingThresholdTemperature).handleSetRequest(26));
  assert.equal(flow.cloud.targetTemperature.coolingTarget.value, 24);
  assert.equal(flow.service.getCharacteristic(hap.Characteristic.CoolingThresholdTemperature).value, 24);
  await flow.service.getCharacteristic(hap.Characteristic.HeatingThresholdTemperature).handleSetRequest(19);
  assert.equal(flow.cloud.targetTemperature.coolingTarget.value, 24);
  assert.equal(flow.cloud.targetTemperature.heatingTarget.value, 19);
  await flow.echo(flow.cloud);
  assert.equal(await flow.service.getCharacteristic(hap.Characteristic.CoolingThresholdTemperature).handleGetRequest(), 24);
});
