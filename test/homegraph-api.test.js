// Exercise native Foyer ingestion and commands through a fabricated, account-scoped boundary.
import assert from 'node:assert/strict';
import GrpcTransport from '../src/api/grpctransport.js';
import { createSupportDump } from '../src/supportdump.js';
import { getResourceKey } from '../src/utils.js';
import { format } from 'node:util';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { importSource } from './helpers/import-source.js';
import {
  ACCOUNT_TYPE,
  DATA_SOURCE,
  GOOGLE_HOME_CLIENT_ENVIRONMENT,
  GOOGLE_HOME_APP_VERSION,
  GOOGLE_HOME_FOYER_ENDPOINTS,
  GOOGLE_HOME_PREFERENCE_PAGE,
  GOOGLE_HOME_PREFERENCE_ITEM,
} from '../src/consts.js';

let boundary =
  'data:text/javascript,' +
  encodeURIComponent('export const runtime = {}; export default class { constructor(options) { return runtime.create(options); } }');
let timers =
  'data:text/javascript,' +
  encodeURIComponent(
    'import timers from "node:timers"; export function setTimeout(...args) { return timers.setTimeout(...args); } ' +
      'export function clearTimeout(...args) { return timers.clearTimeout(...args); }',
  );
let pushBoundary =
  'data:text/javascript,' +
  encodeURIComponent(
    'export const kind = \'push\'; export const runtime = {}; ' +
      'export default class { constructor(options) { return runtime.create(options); } ' +
      'static restoreEnrollment(state) { return runtime.restoreEnrollment(state); } }',
  );
let { runtime: pushRuntime } = await import(pushBoundary);
let { default: GoogleHomePush } = await importSource(new URL('../src/api/homegraphpush.js', import.meta.url));
pushRuntime.restoreEnrollment = GoogleHomePush.restoreEnrollment;
let { runtime, default: MockTransport } = await import(boundary);
MockTransport.STATUS = GrpcTransport.STATUS;
let location = new URL('../src/api/homegraph.js', import.meta.url);
let source = (await readFile(location, 'utf8'))
  .replace('from \'./grpctransport.js\'', 'from ' + JSON.stringify(boundary))
  .replace('from \'./homegraphpush.js\'', 'from ' + JSON.stringify(pushBoundary))
  .replace('from \'node:timers\'', 'from ' + JSON.stringify(timers));
let { default: HomeGraphAPI } = await importSource(location, source);
let device = (id, type) => ({
  id: { googleUuid: id, thirdPartyId: { idType: 'nest-home-assistant-prod', id: 'private-' + id } },
  displayName: id,
  type: 'action.devices.types.' + type,
});
let graph = {
  homes: [
    { uuid: 'home', name: 'Fixture', devices: [device('thermostat', 'THERMOSTAT'), device('sensor', 'SENSOR'), device('lock', 'LOCK')] },
  ],
};
let category = (name, traits) => ({ name, traits: Object.entries(traits).map(([name, value]) => ({ name, value })) });
let temperatureTraits = () => ({
  ...category('temperatureSetting', {
    mode: { text: 'cool' },
    thermostatTemperatureSetpointLowC: { number: 19 },
    thermostatTemperatureSetpointHighC: { number: 24 },
    activeThermostatTemperatureSensors: { array: { values: [{ text: 'sensor' }] } },
    knownThermostatTemperatureSensors: {
      array: { values: [{ properties: { properties: [{ name: 'sensorId', value: { text: 'sensor' } }] } }] },
    },
  }),
  attributes: {
    properties: [
      {
        name: 'availableThermostatModes',
        value: { array: { values: ['heat', 'cool', 'heatcool', 'off', 'eco'].map((text) => ({ text })) } },
      },
    ],
  },
});

// Fabricated preference links exercise partial humidity writes without live account data.
async function humiditySetup(context, parameters = {}) {
  let flow = setup(context);
  await flow.client.connect();
  let query = new URLSearchParams({
    type: 'humidifier',
    enabled: 'true',
    humidity_level: '35',
    quiet_time_supported: 'true',
    humidifier_quiet_time_enabled: 'true',
    humidifier_quiet_time_start: '80100',
    humidifier_quiet_time_end: '21605',
    ...parameters,
  });
  flow.preferences = { item: { subitems: [{ itemRef: { id: 441 }, appLink: 'googlehome://settings/humidity?' + query }] } };
  let transport = flow.transports[0];
  let command = transport.command;
  transport.command = context.mock.fn((...args) =>
    args[2] === 'GetUserPreferences' ? Promise.resolve({ status: 0, data: [structuredClone(flow.preferences)] }) : command(...args),
  );
  return flow;
}

// Expected thermostat command envelope; individual cases specify only intended changes.
let temperatureRequest = (traits) => ({
  request: [
    {
      deviceId: { uuid: 'thermostat', internalId: { source: 'nest-home-assistant-prod' } },
      categories: [category('temperatureSetting', traits)],
    },
  ],
});

function setup(context, options = {}) {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let flow = { pushes: [], transports: [], graph: structuredClone(graph), traits: undefined };
  flow.traits = [
    { uuid: { value: 'thermostat' }, category: [temperatureTraits(), category('fanSettings', { fanTimerEndTimestampSec: { number: 0 } })] },
    { uuid: { value: 'sensor' }, category: [] },
    { uuid: { value: 'lock' }, category: [category('lockUnlock', { isLocked: { boolean: true } })] },
  ];
  runtime.create = (options) => {
    let transport = {
      options,
      release: context.mock.fn(),
      command: context.mock.fn(async (prefix, service, method) => ({
        status: 0,
        data: [
          structuredClone(
            method === 'GetHomeGraph'
              ? flow.graph
              : method === 'GetTraits'
                ? { device: flow.traits }
                : method === 'GetUserPreferences'
                  ? (flow.preferences ?? { item: { name: 'Technical Information' } })
                  : {},
          ),
        ],
      })),
    };
    flow.transports.push(transport);
    return transport;
  };
  pushRuntime.create = (options) => {
    let push = {
      options,
      connect: context.mock.fn(async (ids) => {
        push.ids = ids;
        options.onStatus(true);
      }),
      disconnect: context.mock.fn(() => options.onStatus(false)),
    };
    flow.pushes.push(push);
    return push;
  };
  let session = new EventEmitter();
  session.account = { authorised: true, fieldTest: options.fieldTest === true, oauth2: 'oauth-fixture' };
  session.connect = context.mock.fn(async () => true);
  flow.session = session;
  flow.client = new HomeGraphAPI({ session, uuid: 'account', poll: false, ...options });
  context.after(() => flow.client.disconnect());
  return flow;
}

for (let fieldTest of [false, true]) {
  test('connect reads graph/traits once and uses owning session OAuth: fieldTest=' + fieldTest, async (context) => {
    let batches = [];
    let flow = setup(context, { fieldTest, onData: (batch) => batches.push(batch) });
    assert.equal(await flow.client.connect(), true);
    assert.equal(await flow.client.connect(), true);
    let transport = flow.transports[0];
    assert.equal(transport.options.requestTimeout, 15000);
    assert.equal(flow.transports.length, 1);
    assert.equal(
      transport.options.endpointHost,
      fieldTest === true ? GOOGLE_HOME_FOYER_ENDPOINTS.FIELD_TEST : GOOGLE_HOME_FOYER_ENDPOINTS.PRODUCTION,
    );
    assert.equal(transport.options.getAuthHeader(), 'Bearer oauth-fixture');
    assert.equal(transport.options.origin, 'https://home.google.com');
    assert.equal(Buffer.from(transport.options.foyerEnvironment, 'base64').toString('hex'), '0801120b1209342e34312e32382e31');
    assert.equal(transport.command.mock.callCount(), 2);
    assert.equal(flow.client.resources.size, 3);
    assert.equal(flow.client.homes.size, 1);
    assert.equal(batches[0].source, DATA_SOURCE.HOMEGRAPH);
    assert.equal(batches[0].changes.length, 4);
    assert.equal(batches[0].isCurrent(), true);
    assert.equal(transport.command.mock.calls[0].arguments[3].deviceTypesToUnhideArray.length, 5);
    let result = await flow.client.get();
    assert.deepEqual(result.value, flow.graph);
    result.value.homes[0].name = 'caller-change';
    assert.equal((await flow.client.get()).value.homes[0].name, 'Fixture');
    let traits = await flow.client.get('thermostat', 'traits');
    traits.length = 0;
    assert.equal(flow.client.resources.get('thermostat').traits.length, 2);
    assert.equal(await flow.client.get('sensor', 'missing'), undefined);
  });
}

test('direct OAuth provider works without a Nest login and reads renewed credentials', async (context) => {
  let token = 'external-oauth';
  let flow = setup(context, { session: undefined, getAccessToken: () => token });
  await flow.client.connect();
  let headers = flow.transports[0].options.getAuthHeader;
  assert.equal(headers(), 'Bearer external-oauth');
  token = 'renewed-oauth';
  await flow.client.refresh();
  assert.equal(headers(), 'Bearer renewed-oauth');
  token = undefined;
  assert.equal(headers(), '');
});

for (let reason of ['missing session', 'denied login', 'unauthorised', 'missing OAuth', 'empty OAuth']) {
  test('refuses unavailable credentials: ' + reason, async (context) => {
    let flow = setup(context, reason === 'missing session' ? { session: undefined } : {});
    if (reason === 'denied login') {
      flow.session.connect = async () => false;
    }
    if (reason === 'unauthorised') {
      flow.session.account.authorised = false;
    }
    if (reason === 'missing OAuth') {
      delete flow.session.account.oauth2;
    }
    if (reason === 'empty OAuth') {
      flow.session.account.oauth2 = ' ';
    }
    await assert.rejects(flow.client.connect(), /authenticate|Google OAuth/);
    assert.equal(flow.transports.length, 0);
  });
}

test('identical reads suppress updates, volatile credentials do not generate changes, and removals are source scoped', async (context) => {
  let batches = [];
  let flow = setup(context, { onData: (batch) => batches.push(batch) });
  await flow.client.connect();
  flow.graph.responseTimestamp = 'new timestamp';
  flow.graph.homes[0].devices[0].localAuthToken = 'private-local-token';
  await flow.client.refresh();
  assert.equal(batches.length, 1);
  flow.traits[0].category[0].traits[0].value.text = 'heat';
  await flow.client.refresh();
  assert.equal(batches.length, 2);
  assert.deepEqual([...batches[1].changes[0].fields], ['temperatureSetting.mode']);
  assert.deepEqual(batches[1].changes[0].value, { 'temperatureSetting.mode': { text: 'heat' } });
  assert.equal(flow.client.resources.get('thermostat').value.googleHome !== undefined, true);
  assert.equal(JSON.stringify(batches).includes('private-local-token'), false);
  flow.graph.homes[0].devices.pop();
  flow.traits.pop();
  await flow.client.refresh();
  assert.deepEqual(batches[2].changes, [{ resourceId: 'lock', kind: 'DEVICE', remove: true, notify: true }]);
  flow.graph.homes = [];
  await flow.client.refresh();
  assert.equal(flow.client.resources.size, 0);
  assert.equal(flow.client.homes.size, 0);
});

for (let result of ['rejected', 'thrown']) {
  test('consumer failure retains the committed snapshot and retries delivery: ' + result, async (context) => {
    let reject = false;
    let flow = setup(context, {
      onData: () => {
        if (reject === true) {
          if (result === 'thrown') {
            throw new Error('fixture consumer failure');
          }
          return false;
        }
      },
    });
    await flow.client.connect();
    let previous = flow.client.resources;
    reject = true;
    flow.graph.homes[0].devices[0].displayName = 'Changed';
    await assert.rejects(flow.client.refresh());
    assert.equal(flow.client.resources, previous);
    reject = false;
    await flow.client.refresh();
    assert.equal(flow.client.resources.get('thermostat').value.googleHome.displayName, 'Changed');
  });
}

for (let failure of ['status', 'throw', 'missing', 'malformed', 'foreign', 'duplicate']) {
  test('failed or mismatched refresh retains previous state and sanitises failures: ' + failure, async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    let previous = flow.client.resources;
    let transport = flow.transports[0];
    let original = transport.command;
    transport.command = async (...args) => {
      if (failure === 'status') {
        return { status: 7, message: 'Bearer private-token' };
      }
      if (failure === 'throw') {
        throw new Error('Bearer private-token');
      }
      if (failure === 'missing') {
        return { status: 0, data: [] };
      }
      if (args[2] === 'GetTraits') {
        let states = structuredClone(flow.traits);
        if (failure === 'malformed') {
          states = {};
        }
        if (failure === 'foreign') {
          states[0].uuid.value = 'foreign-account-device';
        }
        if (failure === 'duplicate') {
          states[1] = states[0];
        }
        return { status: 0, data: [{ device: states }] };
      }
      return original(...args);
    };
    await assert.rejects(flow.client.refresh(), (error) => {
      assert.equal(String(error).includes('private-token'), false);
      return true;
    });
    assert.equal(flow.client.resources, previous);
    assert.equal(flow.session.account.authorised, true);
  });
}

for (let retire of ['disconnect', 'logout', 'token replacement']) {
  test('pending graph completion cannot commit after ' + retire, async (context) => {
    let token = 'original-oauth';
    let flow = setup(context, { getAccessToken: () => token });
    await flow.client.connect();
    let previous = flow.client.resources;
    let reply = Promise.withResolvers();
    flow.transports[0].command = () => reply.promise;
    let first = flow.client.refresh();
    let second = flow.client.refresh();
    await setImmediate();
    if (retire === 'disconnect') {
      flow.client.disconnect();
    }
    if (retire === 'logout') {
      flow.session.account.authorised = false;
    }
    if (retire === 'token replacement') {
      token = 'replacement-oauth';
    }
    reply.resolve({ status: 0, data: [flow.graph] });
    await Promise.all([first, second]);
    assert.equal(flow.client.resources, previous);
  });
}

test('session refresh resumes an active client but explicit disconnect prevents restart', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  flow.session.emit('disconnect', true);
  flow.session.account.oauth2 = 'replacement';
  flow.session.emit('authorised');
  await setImmediate();
  assert.equal(flow.transports.length, 2);
  assert.equal(flow.transports[0].release.mock.callCount(), 1);
  assert.equal(flow.transports[1].options.getAuthHeader(), 'Bearer replacement');
  flow.client.disconnect();
  flow.session.emit('authorised');
  await setImmediate();
  assert.equal(flow.transports.length, 2);
});

test('initial login credential replacement does not cancel connect', async (context) => {
  let flow = setup(context);
  flow.session.connect = async () => {
    flow.session.emit('disconnect', true);
    return true;
  };
  assert.equal(await flow.client.connect(), true);
});

test('disconnect during login cannot create a late transport', async (context) => {
  let flow = setup(context);
  let login = Promise.withResolvers();
  flow.session.connect = () => login.promise;
  let pending = flow.client.connect();
  flow.client.disconnect();
  login.resolve(true);
  assert.equal(await pending, false);
  assert.equal(flow.transports.length, 0);
  await assert.rejects(flow.client.refresh(), /disconnected/);
});

test('two-second polling is sequential, backs off failures and stops on disconnect', async (context) => {
  let flow = setup(context, { poll: true });
  await flow.client.connect();
  let transport = flow.transports[0];
  let reply = Promise.withResolvers();
  transport.command = context.mock.fn(() => reply.promise);
  context.mock.timers.tick(2000);
  await setImmediate();
  assert.equal(transport.command.mock.callCount(), 1);
  context.mock.timers.tick(20000);
  await setImmediate();
  assert.equal(transport.command.mock.callCount(), 1);
  reply.resolve({ status: 14, message: 'private' });
  await setImmediate();
  context.mock.timers.tick(4999);
  assert.equal(transport.command.mock.callCount(), 1);
  context.mock.timers.tick(1);
  await setImmediate();
  assert.equal(transport.command.mock.callCount(), 2);
  flow.client.disconnect();
  context.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(transport.command.mock.callCount(), 2);
});

test('weather GET publishes normalized readings for its own home without changing devices', async (context) => {
  let batches = [];
  let flow = setup(context, { onData: (batch) => batches.push(batch) });
  flow.graph.homes[0].address = { coordinates: { latitude: 0, longitude: 0 } };
  await flow.client.connect();
  let transport = flow.transports[0];
  let reply = { weather: { temperatureC: { value: 0 }, description: 'Cloudy' }, airQuality: { index: 0, description: 'Good' } };
  transport.command.mock.mockImplementation(async () => ({ status: 0, data: [reply] }));
  let before = batches.length;
  let resources = structuredClone(flow.client.resources);
  let expected = { current_temperature: 0, condition: 'Cloudy' };
  assert.deepEqual(await flow.client.get('home', 'location_weather'), expected);
  assert.deepEqual(transport.command.mock.calls.at(-1).arguments.slice(0, 4), [
    'google.internal.home.foyer.v1.',
    'StructuresService',
    'GetOutdoorWeatherInfo',
    { structureId: 'home', latitude: 0, longitude: 0 },
  ]);
  assert.equal(batches.length, before + 1);
  assert.deepEqual(flow.client.homes.get('home').weather, expected);
  assert.deepEqual(batches.at(-1).changes[0].value.home.weather, expected);
  assert.deepEqual(flow.client.resources, resources);
  assert.deepEqual(await flow.client.get('home', 'location_weather'), expected);
  assert.equal(batches.length, before + 1, 'Unchanged weather must not publish another delta');
});

test('weather GET skips unknown homes, invalid locations and unavailable credentials without network work', async (context) => {
  let flow = setup(context);
  assert.equal(await flow.client.get('home', 'location_weather'), undefined);
  assert.equal(flow.transports.length, 0);
  await flow.client.connect();
  let transport = flow.transports[0];
  let calls = transport.command.mock.callCount();
  for (let id of ['foreign-home', 'thermostat']) {
    assert.equal(await flow.client.get(id, 'location_weather'), undefined);
  }
  for (let coordinates of [
    undefined,
    {},
    { latitude: '1', longitude: 2 },
    { latitude: 1, longitude: NaN },
    { latitude: 91, longitude: 2 },
    { latitude: 1, longitude: -181 },
  ]) {
    flow.client.homes.get('home').address = { coordinates };
    assert.equal(await flow.client.get('home', 'location_weather'), undefined);
  }
  flow.client.homes.get('home').address = { coordinates: { latitude: 1, longitude: 2 } };
  flow.session.account.authorised = false;
  assert.equal(await flow.client.get('home', 'location_weather'), undefined);
  assert.equal(transport.command.mock.callCount(), calls);
});

test('weather GET reports sanitized RPC failures', async (context) => {
  let flow = setup(context);
  flow.graph.homes[0].address = { coordinates: { latitude: 1, longitude: 2 } };
  await flow.client.connect();
  flow.transports[0].command.mock.mockImplementation(async () => ({ status: 7, message: 'Bearer fixture-secret', data: [] }));
  await assert.rejects(flow.client.get('home', 'location_weather'), {
    message: 'HomeGraph GetOutdoorWeatherInfo request failed',
    status: 7,
  });
});

for (let retired of ['removed', 'moved', 'token', 'connection']) {
  test('weather GET discards a reply after its target is retired: ' + retired, async (context) => {
    let flow = setup(context);
    flow.graph.homes[0].address = { coordinates: { latitude: 1, longitude: 2 } };
    await flow.client.connect();
    let reply = Promise.withResolvers();
    flow.transports[0].command.mock.mockImplementation(() => reply.promise);
    let pending = flow.client.get('home', 'location_weather');
    if (retired === 'removed') {
      flow.client.homes.delete('home');
    } else if (retired === 'moved') {
      flow.client.homes.get('home').address.coordinates.latitude = 3;
    } else if (retired === 'token') {
      flow.session.account.oauth2 = 'replacement-fixture';
    } else {
      flow.client.disconnect();
    }
    reply.resolve({ status: 0, data: [{ weather: { temperatureC: { value: 25 } } }] });
    assert.equal(await pending, undefined);
  });
}

test('cached device queries cannot discover or address an unrelated device', async (context) => {
  let flow = setup(context);
  await assert.rejects(flow.client.get('unknown', 'traits'), /discovered device/);
  assert.equal(flow.transports.length, 0);
  await flow.client.connect();
  await assert.rejects(flow.client.get('unknown', 'traits'), /discovered device/);
});

for (let [id, values, method, expected] of [
  [
    'lock',
    { bolt_lock: true },
    'UpdateTraits',
    {
      request: [
        {
          deviceId: { uuid: 'lock', internalId: { source: 'nest-home-assistant-prod' } },
          categories: [category('lockUnlock', { isLocked: { boolean: true } })],
        },
      ],
    },
  ],
  [
    'lock',
    { bolt_lock: false },
    'UpdateTraits',
    {
      request: [
        {
          deviceId: { uuid: 'lock', internalId: { source: 'nest-home-assistant-prod' } },
          categories: [category('lockUnlock', { isLocked: { boolean: false } })],
        },
      ],
    },
  ],
  ['thermostat', { active_sensor: true }, 'UpdateTraits', undefined],
  ['sensor', { active_sensor: true }, 'UpdateTraits', undefined],
  ['sensor', { active_sensor: false }, 'UpdateTraits', undefined],
  [
    'thermostat',
    { hvac_mode: 'heat', target_temperature: 21 },
    'UpdateTraits',
    temperatureRequest({ thermostatTemperatureSetpoint: { number: 21 } }),
  ],
  [
    'thermostat',
    { hvac_mode: 'range', target_temperature_low: 18, target_temperature_high: 25 },
    'UpdateTraits',
    {
      request: [
        {
          deviceId: { uuid: 'thermostat', internalId: { source: 'nest-home-assistant-prod' } },
          categories: [
            category('temperatureSetting', {
              thermostatTemperatureSetpointLow: { number: 18 },
              thermostatTemperatureSetpointHigh: { number: 25 },
            }),
          ],
        },
      ],
    },
  ],
  [
    'thermostat',
    { target_temperature_high: 24.5 },
    'UpdateTraits',
    temperatureRequest({ thermostatTemperatureSetpoint: { number: 24.5 } }),
  ],
  ['thermostat', { eco_mode: 'manual' }, 'UpdateTraits', temperatureRequest({ mode: { text: 'eco' } })],
  ['thermostat', { eco_mode: 'off' }, 'UpdateTraits', temperatureRequest({ mode: { text: 'cool' } })],
  ['thermostat', { eco_mode: 'off', hvac_mode: 'heat' }, 'UpdateTraits', temperatureRequest({ mode: { text: 'heat' } })],
  [
    'thermostat',
    { hot_water_boost_active: { state: true } },
    'UpdateHotWaterBoost',
    { deviceId: 'thermostat', duration: { seconds: 1800 } },
  ],
  [
    'thermostat',
    { hot_water_boost_active: { state: true, time: 1800 } },
    'UpdateHotWaterBoost',
    { deviceId: 'thermostat', duration: { seconds: 1800 } },
  ],
  [
    'thermostat',
    { hot_water_boost_active: { state: true, time: 3600 } },
    'UpdateHotWaterBoost',
    { deviceId: 'thermostat', duration: { seconds: 3600 } },
  ],
  [
    'thermostat',
    { hot_water_boost_active: { state: true, time: 7200 } },
    'UpdateHotWaterBoost',
    { deviceId: 'thermostat', duration: { seconds: 7200 } },
  ],
  [
    'thermostat',
    { hot_water_boost_active: { state: false, time: 3600 } },
    'UpdateHotWaterBoost',
    { deviceId: 'thermostat', duration: { seconds: 0 } },
  ],
  ['thermostat', { fan_state: true }, 'UpdateThermostatFanMode', { deviceId: 'thermostat', duration: { seconds: 900 } }],
  [
    'thermostat',
    { fan_state: true, fan_duration: 1800, fan_timer_speed: 1 },
    'UpdateThermostatFanMode',
    { deviceId: 'thermostat', duration: { seconds: 1800 } },
  ],
  [
    'thermostat',
    { fan_state: false, fan_timer_speed: 0 },
    'UpdateThermostatFanMode',
    { deviceId: 'thermostat', duration: { seconds: 0 } },
  ],
]) {
  test('known SET maps ' + id + ': ' + JSON.stringify(values), async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    let before = structuredClone(flow.client.resources);
    await flow.client.set(id, values);
    let call = flow.transports[0].command.mock.calls.at(-1).arguments;
    assert.equal(call[2], method);
    if (expected !== undefined) {
      assert.deepEqual(call[3], expected);
    }
    if (Object.hasOwn(values, 'active_sensor') === true) {
      let request = call[3].request[0];
      assert.equal(request.deviceId.uuid, 'thermostat');
      assert.deepEqual(request.categories[0].traits[0].value.array.values, [
        { text: id === 'sensor' && values.active_sensor === true ? 'sensor' : 'thermostat' },
      ]);
    }
    assert.deepEqual(flow.client.resources, before);
  });
}

// Google Home 4.41.28.1 restores field 33 when its Eco button is turned off:
// targetTemperatureSetPointType uses 0=Off, 1=Heat, 2=Cool and 3=Heat/Cool.
for (let cached of [true, false]) {
  for (let [setpointType, restored] of [
    [0, 'off'],
    [1, 'heat'],
    [2, 'cool'],
    [3, 'heatcool'],
    [undefined, 'off'],
  ]) {
    test('HomeGraph Eco Off restores the reported normal mode: ' + setpointType + ', cached=' + cached, async (context) => {
      let flow = setup(context);
      flow.traits[0].category[0].traits.find((trait) => trait.name === 'mode').value.text = 'eco';
      await flow.client.connect();
      let status = {
        deviceId: 'thermostat',
        mode: 5,
        ...(setpointType === undefined ? {} : { targetTemperatureSetPointType: setpointType }),
      };
      if (cached === true) {
        // This is an accepted typed snapshot, including the default-zero case.
        flow.client.resources.get('thermostat').value.thermostatStatus = structuredClone(status);
      }
      let before = structuredClone(flow.client.resources);
      let transport = flow.transports[0];
      let original = transport.command;
      transport.command = context.mock.fn((...args) =>
        args[2] === 'GetThermostatStatus' ? { status: 0, data: [{ thermostatStatus: structuredClone(status) }] } : original(...args),
      );
      await flow.client.set('thermostat', { eco_mode: 'off' });
      assert.deepEqual(
        transport.command.mock.calls.map((call) => call.arguments.slice(1, 3)),
        [...(cached === true ? [] : [['EnergyService', 'GetThermostatStatus']]), ['HomeControlService', 'UpdateTraits']],
      );
      assert.deepEqual(transport.command.mock.calls.at(-1).arguments[3], temperatureRequest({ mode: { text: restored } }));
      assert.deepEqual(flow.client.resources, before, 'Only ingestion may change the observed cache');
    });
  }
}

for (let reason of ['token', 'identity', 'disconnect']) {
  test('HomeGraph Eco Off cannot use cached status after retirement: ' + reason, async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    flow.client.resources.get('thermostat').value.thermostatStatus = {
      deviceId: 'thermostat',
      mode: 5,
      targetTemperatureSetPointType: 2,
    };
    let transport = flow.transports[0];
    let count = transport.command.mock.callCount();
    let pending = flow.client.set('thermostat', { eco_mode: 'off' });
    // Request building yields before dispatch; retirement must still prevent the write.
    if (reason === 'token') {
      flow.session.account.oauth2 = 'replacement-fixture';
    } else if (reason === 'identity') {
      let replacement = structuredClone(flow.client.resources.get('thermostat'));
      replacement.device.id.thirdPartyId.id = 'replacement-device';
      flow.client.resources.set('thermostat', replacement);
    } else {
      flow.client.disconnect();
    }
    await assert.rejects(pending, AggregateError);
    assert.equal(transport.command.mock.callCount(), count);
  });
}

test('HomeGraph Eco Off rejects an unsupported cached normal mode without guessing', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  flow.client.resources.get('thermostat').value.thermostatStatus = {
    deviceId: 'thermostat',
    mode: 5,
    targetTemperatureSetPointType: 99,
  };
  let transport = flow.transports[0];
  let count = transport.command.mock.callCount();
  await assert.rejects(flow.client.set('thermostat', { eco_mode: 'off' }), AggregateError);
  assert.equal(transport.command.mock.callCount(), count);
});

test('HomeGraph Eco Off retains a normal mode reported while the status read is in flight', async (context) => {
  let flow = setup(context);
  flow.traits[0].category[0].traits.find((trait) => trait.name === 'mode').value.text = 'eco';
  await flow.client.connect();
  let transport = flow.transports[0];
  let original = transport.command;
  transport.command = context.mock.fn((...args) =>
    args[2] === 'GetThermostatStatus'
      ? { status: 0, data: [{ thermostatStatus: { deviceId: 'thermostat', mode: 2, targetTemperatureSetPointType: 1 } }] }
      : original(...args),
  );
  await flow.client.set('thermostat', { eco_mode: 'off', target_temperature: 23 });
  assert.deepEqual(
    transport.command.mock.calls.slice(1).map((call) => call.arguments[3]),
    [temperatureRequest({ mode: { text: 'cool' } }), temperatureRequest({ thermostatTemperatureSetpoint: { number: 23 } })],
  );
});

for (let failure of ['read', 'write', 'device', 'unknown mode', 'unknown target', 'malformed target', 'token', 'identity', 'disconnect']) {
  test('HomeGraph Eco Off rejects failed or retired work: ' + failure, async (context) => {
    let flow = setup(context);
    flow.traits[0].category[0].traits.find((trait) => trait.name === 'mode').value.text = 'eco';
    await flow.client.connect();
    let transport = flow.transports[0];
    transport.command = context.mock.fn(async (...args) => {
      if (args[2] !== 'GetThermostatStatus') {
        return { status: 7, data: [] };
      }
      if (failure === 'token') {
        flow.session.account.oauth2 = 'replacement-fixture';
      } else if (failure === 'identity') {
        let replacement = structuredClone(flow.client.resources.get('thermostat'));
        replacement.device.id.thirdPartyId.id = 'replacement-device';
        flow.client.resources.set('thermostat', replacement);
      } else if (failure === 'disconnect') {
        flow.client.disconnect();
      }
      return {
        status: failure === 'read' ? 7 : 0,
        data: [
          {
            thermostatStatus: {
              deviceId: failure === 'device' ? 'another-device' : 'thermostat',
              mode: failure === 'unknown mode' ? 99 : 5,
              targetTemperatureSetPointType: failure === 'unknown target' ? 99 : failure === 'malformed target' ? '2' : 2,
            },
          },
        ],
      };
    });
    await assert.rejects(flow.client.set('thermostat', { eco_mode: 'off', target_temperature: 22 }), AggregateError);
    assert.equal(transport.command.mock.callCount(), failure === 'write' ? 2 : 1);
  });
}

for (let [id, values] of [
  ['foreign', { bolt_lock: true }],
  ['lock', { bolt_lock: 'true' }],
  ['lock', { auto_relock_duration: 60 }],
  ['sensor', { bolt_lock: true }],
  ['thermostat', { active_sensor: false }],
  ['sensor', { active_sensor: 1 }],
  ['thermostat', { hvac_mode: 'invalid' }],
  ['thermostat', { hvac_mode: 'auto' }],
  ['sensor', { hvac_mode: 'heat' }],
  ['thermostat', { eco_mode: 'invalid' }],
  ['thermostat', { target_temperature: NaN }],
  ['thermostat', { target_temperature: 100 }],
  ['thermostat', { target_temperature_low: 20 }],
  ['sensor', { hot_water_boost_active: { state: true, time: 1800 } }],
  ['thermostat', { hot_water_boost_active: null }],
  ['thermostat', { hot_water_boost_active: true }],
  ['thermostat', { hot_water_boost_active: { state: 'on' } }],
  ['thermostat', { hot_water_boost_active: { state: true, time: -1 } }],
  ['thermostat', { hot_water_boost_active: { state: true, time: NaN } }],
  ['thermostat', { hot_water_boost_active: { state: true, time: 900 } }],
  ['thermostat', { hot_water_boost_active: { state: true, time: 7201 } }],
  ['thermostat', { fan_state: 'on' }],
  ['thermostat', { fan_state: true, fan_duration: 2 }],
  ['thermostat', { fan_state: true, fan_timer_speed: 5 }],
  ['thermostat', { fan_duration: 900 }],
  ['thermostat', { unknown: true }],
]) {
  test('invalid SET sends no command: ' + id + ' ' + JSON.stringify(values), async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    let transport = flow.transports[0];
    let count = transport.command.mock.callCount();
    await assert.rejects(flow.client.set(id, values));
    assert.equal(transport.command.mock.callCount(), count);
  });
}

for (let response of [
  { status: 7, message: 'secret-backend' },
  { status: 0, data: [null] },
  { status: 0, data: [{ device: 'bad' }] },
  { status: 0, data: [{ device: [{ uuid: { value: 'foreign' } }] }] },
  {
    status: 0,
    data: [{ device: [{ uuid: { value: 'lock' }, category: [category('deviceStatus', { challenge: { text: 'secret-backend' } })] }] }],
  },
]) {
  test('SET rejects backend failures and challenges without disclosing backend details ' + JSON.stringify(response), async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    flow.transports[0].command = async () => response;
    await assert.rejects(
      flow.client.set('lock', { bolt_lock: false }),
      (error) => error instanceof AggregateError && error.message.includes('secret-backend') === false,
    );
  });
}

for (let [status, reason] of [
  [8, 'resource limit reached (8)'],
  [4, 'request timed out (4)'],
  [7, 'permission denied (7)'],
  [3, 'invalid argument (3)'],
  [0, 'missing response data'],
]) {
  test('Google Home cooling write reports ' + reason + ' without retrying or exposing backend details', async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    let before = structuredClone(flow.client.resources);
    let transport = flow.transports[0];
    transport.command = context.mock.fn(async () => ({ status, data: [], message: 'secret-backend', code: 'secret-code' }));
    await assert.rejects(flow.client.set('thermostat', { target_temperature_high: 24.5 }), (error) => {
      assert.equal(error instanceof AggregateError, true);
      assert.equal(error.errors[0].status, status);
      assert.equal(error.message, 'One or more Google Home API settings failed: HomeGraph UpdateTraits request failed - ' + reason);
      return true;
    });
    assert.equal(transport.command.mock.callCount(), 1);
    assert.deepEqual(transport.command.mock.calls[0].arguments[3], temperatureRequest({ thermostatTemperatureSetpoint: { number: 24.5 } }));
    assert.deepEqual(flow.client.resources, before);
  });
}

test('failed mode change prevents dependent temperatures while independent commands continue', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  let transport = flow.transports[0];
  transport.command = context.mock.fn(async (prefix, service, method) => ({
    status: method === 'UpdateTraits' ? 7 : 0,
    data: [{}],
  }));
  await assert.rejects(flow.client.set('thermostat', { hvac_mode: 'heat', target_temperature: 21, fan_state: true }), AggregateError);
  assert.deepEqual(
    transport.command.mock.calls.map((call) => call.arguments[2]),
    ['UpdateTraits', 'UpdateThermostatFanMode'],
  );
});

test('SET cannot report success after disconnect or token replacement', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  let reply = Promise.withResolvers();
  flow.transports[0].command = () => reply.promise;
  let pending = flow.client.set('lock', { bolt_lock: false });
  flow.client.disconnect();
  reply.resolve({ status: 0, data: [{}] });
  await assert.rejects(pending, AggregateError);
  await assert.rejects(flow.client.set('lock', { bolt_lock: false }), /command transport is unavailable/);
});

for (let reason of ['homes', 'unassigned', 'home-id', 'duplicate-home', 'device-id', 'conflicting-home', 'limit']) {
  test('invalid graph preserves previous cache: ' + reason, async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    let before = flow.client.resources;
    if (reason === 'homes') {
      flow.graph.homes = {};
    }
    if (reason === 'unassigned') {
      flow.graph.unassignedDevices = {};
    }
    if (reason === 'home-id') {
      flow.graph.homes[0].uuid = '';
    }
    if (reason === 'duplicate-home') {
      flow.graph.homes.push(structuredClone(flow.graph.homes[0]));
    }
    if (reason === 'device-id') {
      delete flow.graph.homes[0].devices[0].id.googleUuid;
    }
    if (reason === 'conflicting-home') {
      flow.graph.homes.push({ uuid: 'foreign', devices: [device('sensor', 'SENSOR')] });
    }
    if (reason === 'limit') {
      flow.graph.unassignedDevices = Array.from({ length: 501 }, (_, index) => device('extra-' + index, 'SENSOR'));
    }
    await assert.rejects(flow.client.refresh());
    assert.equal(flow.client.resources, before);
  });
}

test('room duplicates are merged and unassigned devices retain no fabricated home', async (context) => {
  let flow = setup(context);
  flow.graph.homes[0].rooms = [{ uuid: 'room', devices: [device('sensor', 'SENSOR')] }];
  flow.graph.unassignedDevices = [device('extra', 'OTHER')];
  flow.traits.push({ uuid: { value: 'extra' }, category: [] });
  await flow.client.connect();
  assert.equal(flow.client.resources.size, 4);
  assert.equal(flow.client.resources.get('sensor').roomId, 'room');
  assert.equal(flow.client.resources.get('extra').structureId, undefined);
  assert.equal(flow.client.resources.get('extra').metadata.type, undefined);
});

for (let reason of [
  'missing-list',
  'foreign-home',
  'ambiguous-parent',
  'missing-source',
  'missing-selected',
  'not-selected',
  'thermostat-list',
  'thermostat-source',
]) {
  test('sensor selection respects capability and thermostat ownership: ' + reason, async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    let parent = flow.client.resources.get('thermostat');
    let traits = parent.traits[0].traits;
    let known = traits.find((trait) => trait.name === 'knownThermostatTemperatureSensors');
    let active = traits.find((trait) => trait.name === 'activeThermostatTemperatureSensors');
    if (reason === 'missing-list') {
      known.value = {};
    }
    if (reason === 'foreign-home') {
      parent.structureId = 'foreign';
    }
    if (reason === 'ambiguous-parent') {
      let other = structuredClone(parent);
      other.id = 'other';
      flow.client.resources.set('other', other);
    }
    if (reason === 'missing-source' || reason === 'thermostat-source') {
      delete parent.device.id.thirdPartyId;
    }
    if (reason === 'missing-selected' || reason === 'thermostat-list') {
      active.value = {};
    }
    if (reason === 'not-selected') {
      active.value.array.values = [{ text: 'thermostat' }];
    }
    let count = flow.transports[0].command.mock.callCount();
    await assert.rejects(
      flow.client.set(reason.startsWith('thermostat') === true ? 'thermostat' : 'sensor', {
        active_sensor: reason === 'not-selected' ? false : true,
      }),
    );
    assert.equal(flow.transports[0].command.mock.callCount(), count);
  });
}

for (let mode of ['heat', 'cool', 'range', 'off', 'eco']) {
  test('mode writes send only the requested mode property: ' + mode, async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    let before = structuredClone(flow.client.resources);
    await flow.client.set('thermostat', { hvac_mode: mode });
    let call = flow.transports[0].command.mock.calls.at(-1).arguments;
    assert.equal(call[1], 'HomeControlService');
    assert.equal(call[2], 'UpdateTraits');
    assert.deepEqual(call[3], temperatureRequest({ mode: { text: mode === 'range' ? 'heatcool' : mode } }));
    assert.deepEqual(flow.client.resources, before);
  });
}

for (let [mode, key] of [
  ['heat', 'target_temperature_low'],
  ['cool', 'target_temperature_high'],
]) {
  test('single setpoints omit cached mode after a separate mode write: ' + mode, async (context) => {
    let flow = setup(context);
    flow.traits[0].category[0].traits.find((trait) => trait.name === 'mode').value.text = mode;
    await flow.client.connect();
    let before = structuredClone(flow.client.resources);
    let transport = flow.transports[0];
    let start = transport.command.mock.callCount();
    await flow.client.set('thermostat', { hvac_mode: mode === 'heat' ? 'cool' : 'heat' });
    // Telemetry still contains the old mode. The generic setpoint must not send it back.
    await flow.client.set('thermostat', { target_temperature: 22 });
    await flow.client.set('thermostat', { [key]: 23 });
    let calls = transport.command.mock.calls.slice(start);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[1].arguments[3], temperatureRequest({ thermostatTemperatureSetpoint: { number: 22 } }));
    assert.deepEqual(calls[2].arguments[3], temperatureRequest({ thermostatTemperatureSetpoint: { number: 23 } }));
    assert.deepEqual(flow.client.resources, before);
  });
}

for (let values of [{ hvac_mode: 'heat' }, { target_temperature: 22 }]) {
  test('thermostat trait writes require the device provider source: ' + JSON.stringify(values), async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    delete flow.client.resources.get('thermostat').device.id.thirdPartyId;
    let transport = flow.transports[0];
    let start = transport.command.mock.callCount();
    await assert.rejects(flow.client.set('thermostat', values), AggregateError);
    assert.equal(transport.command.mock.callCount(), start);
  });
}

for (let [mode, values, expected] of [
  ['heat', { target_temperature: 20 }, { thermostatTemperatureSetpoint: { number: 68 } }],
  ['cool', { target_temperature_high: 25 }, { thermostatTemperatureSetpoint: { number: 77 } }],
  ['heatcool', { target_temperature_low: 20 }, { thermostatTemperatureSetpointLow: { number: 68 } }],
  ['heatcool', { target_temperature_high: 25 }, { thermostatTemperatureSetpointHigh: { number: 77 } }],
  [
    'heatcool',
    { target_temperature_low: 20, target_temperature_high: 25 },
    {
      thermostatTemperatureSetpointLow: { number: 68 },
      thermostatTemperatureSetpointHigh: { number: 77 },
    },
  ],
]) {
  test('generic setpoints preserve a Fahrenheit thermostat unit: ' + mode + '/' + JSON.stringify(values), async (context) => {
    let flow = setup(context);
    let category = flow.traits[0].category[0];
    category.traits.find((trait) => trait.name === 'mode').value.text = mode;
    category.attributes.properties.push({ name: 'temperatureUnit', value: { text: 'F' } });
    await flow.client.connect();
    let before = structuredClone(flow.client.resources);
    await flow.client.set('thermostat', values);
    let call = flow.transports[0].command.mock.calls.at(-1).arguments;
    assert.deepEqual(call[3], temperatureRequest(expected));
    assert.deepEqual(flow.client.resources, before);
  });
}

for (let highFirst of [false, true]) {
  test('range writes omit stale companions before telemetry arrives: highFirst=' + highFirst, async (context) => {
    let flow = setup(context);
    flow.traits[0].category[0].traits.find((trait) => trait.name === 'mode').value.text = 'heatcool';
    await flow.client.connect();
    let before = structuredClone(flow.client.resources);
    let transport = flow.transports[0];
    let start = transport.command.mock.callCount();
    let changes = [
      ['target_temperature_low', 'thermostatTemperatureSetpointLow', 20],
      ['target_temperature_high', 'thermostatTemperatureSetpointHigh', 25],
    ];
    if (highFirst === true) {
      changes.reverse();
    }
    for (let [key, , value] of changes) {
      await flow.client.set('thermostat', { [key]: value });
    }
    let calls = transport.command.mock.calls.slice(start);
    assert.equal(calls.length, 2);
    for (let [index, [, name, value]] of changes.entries()) {
      assert.equal(calls[index].arguments[1], 'HomeControlService');
      assert.equal(calls[index].arguments[2], 'UpdateTraits');
      assert.deepEqual(calls[index].arguments[3], {
        request: [
          {
            deviceId: { uuid: 'thermostat', internalId: { source: 'nest-home-assistant-prod' } },
            categories: [category('temperatureSetting', { [name]: { number: value } })],
          },
        ],
      });
    }
    assert.deepEqual(flow.client.resources, before);
  });

  test('paired range writes send both requested fields once: highFirst=' + highFirst, async (context) => {
    let flow = setup(context);
    flow.traits[0].category[0].traits.find((trait) => trait.name === 'mode').value.text = 'heatcool';
    await flow.client.connect();
    let transport = flow.transports[0];
    let start = transport.command.mock.callCount();
    await flow.client.set(
      'thermostat',
      highFirst === true
        ? { target_temperature_high: 25, target_temperature_low: 20 }
        : { target_temperature_low: 20, target_temperature_high: 25 },
    );
    assert.equal(transport.command.mock.callCount() - start, 1);
    let call = transport.command.mock.calls.at(-1).arguments;
    assert.equal(call[2], 'UpdateTraits');
    assert.deepEqual(call[3].request[0].categories, [
      category('temperatureSetting', {
        thermostatTemperatureSetpointLow: { number: 20 },
        thermostatTemperatureSetpointHigh: { number: 25 },
      }),
    ]);
  });
}

for (let failure of ['source', 'status', 'device-error']) {
  test('range trait writes reject unavailable routing or backend failure: ' + failure, async (context) => {
    let flow = setup(context);
    flow.traits[0].category[0].traits.find((trait) => trait.name === 'mode').value.text = 'heatcool';
    await flow.client.connect();
    let transport = flow.transports[0];
    if (failure === 'source') {
      delete flow.client.resources.get('thermostat').device.id.thirdPartyId;
    } else {
      transport.command = context.mock.fn(async () =>
        failure === 'status'
          ? { status: 7, data: [] }
          : {
              status: 0,
              data: [
                {
                  device: [{ uuid: { value: 'thermostat' }, category: [category('deviceStatus', { error: { text: 'invalidArgument' } })] }],
                },
              ],
            },
      );
    }
    let before = structuredClone(flow.client.resources);
    let start = transport.command.mock.callCount();
    await assert.rejects(flow.client.set('thermostat', { target_temperature_high: 25 }), AggregateError);
    assert.equal(transport.command.mock.callCount() - start, failure === 'source' ? 0 : 1);
    assert.deepEqual(flow.client.resources, before);
  });
}

for (let [mode, values, accepted] of [
  ['heatcool', { target_temperature: 21 }, false],
  ['heatcool', { target_temperature_low: 26 }, false],
  ['heatcool', { target_temperature_high: 26 }, true],
  ['heatcool', { target_temperature_low: 18 }, true],
  ['heat', { target_temperature_low: 21 }, true],
  ['heat', { target_temperature_high: 21 }, false],
  ['off', { target_temperature: 21 }, false],
]) {
  test('temperature writes use reported range and operating mode ' + mode + JSON.stringify(values), async (context) => {
    let flow = setup(context);
    let category = flow.traits[0].category[0];
    category.traits.find((trait) => trait.name === 'mode').value.text = mode;
    category.attributes.properties.push(
      {
        name: 'thermostatTemperatureRange',
        value: {
          properties: {
            properties: [
              { name: 'minThresholdCelsius', value: { number: 10 } },
              { name: 'maxThresholdCelsius', value: { number: 30 } },
            ],
          },
        },
      },
      { name: 'bufferRangeCelsius', value: { number: 2 } },
    );
    await flow.client.connect();
    if (accepted === true) {
      await flow.client.set('thermostat', values);
    } else {
      await assert.rejects(flow.client.set('thermostat', values));
    }
  });
}

for (let reason of ['token', 'identity', 'throw']) {
  test('pending commands reject retired work: ' + reason, async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    let reply = Promise.withResolvers();
    flow.transports[0].command = () => reply.promise;
    let pending = flow.client.set('sensor', { active_sensor: true });
    // Retire the target while its RPC is pending, after asynchronous request building.
    await setImmediate();
    if (reason === 'token') {
      flow.session.account.oauth2 = 'replacement-token';
    }
    if (reason === 'identity') {
      let replacement = structuredClone(flow.client.resources.get('thermostat'));
      replacement.device.id.thirdPartyId.id = 'replacement-provider';
      flow.client.resources.set('thermostat', replacement);
    }
    if (reason === 'throw') {
      flow.client.disconnect();
      reply.reject(new Error('secret-network'));
    } else {
      reply.resolve({ status: 0, data: [{}] });
    }
    await assert.rejects(pending, AggregateError);
  });
}

test('successful device reply accepts empty or null error markers', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  flow.transports[0].command = async () => ({
    status: 0,
    data: [
      { device: [{ uuid: { value: 'lock' }, category: [category('deviceStatus', { error: { text: '' }, challenge: { nullValue: 0 } })] }] },
    ],
  });
  await flow.client.set('lock', { bolt_lock: true });
});

test('a failed resumed connection is logged without leaking credentials', async (context) => {
  let logs = [];
  let flow = setup(context, { log: { debug: (message) => logs.push(message) } });
  await flow.client.connect();
  flow.session.emit('disconnect', true);
  flow.session.connect = async () => false;
  flow.session.emit('authorised');
  await setImmediate();
  assert.deepEqual(logs, ['Unable to resume HomeGraph API']);
});

for (let values of [undefined, null, [], true, 'setting']) {
  test('SET parameter validation matches protobuf for ' + JSON.stringify(values), async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    let count = flow.transports[0].command.mock.callCount();
    await assert.rejects(flow.client.set('lock', values), /SET requires valid parameters/);
    assert.equal(flow.transports[0].command.mock.callCount(), count);
  });
}

test('humidity target writes preserve enabled state without sending unrelated settings or publishing links', async (context) => {
  let flow = await humiditySetup(context);
  let before = structuredClone(flow.client.resources.get('thermostat'));
  await flow.client.set('thermostat', { target_humidity_humidifier: 40 });
  let calls = flow.transports[0].command.mock.calls.map((call) => call.arguments.slice(1));
  assert.deepEqual(calls, [
    [
      'UsersService',
      'GetUserPreferences',
      {
        structureId: 'home',
        pageCode: [18],
        uuid: { value: 'thermostat' },
        clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT,
      },
      {},
    ],
    [
      'EnergyService',
      'SetHumidity',
      {
        hgsDeviceId: 'thermostat',
        humidityControlEnabled: true,
        humidityControlValue: 40,
        humidityType: 'HUMIDITY_TYPE_HUMIDIFIER',
      },
      {},
    ],
  ]);
  assert.deepEqual(flow.client.resources.get('thermostat'), before);
});

for (let type of ['humidifier', 'dehumidifier']) {
  test('HomeGraph combines ' + type + ' state and target into one RPC and preserves explicit disable', async (context) => {
    let flow = await humiditySetup(context, { type, humidity_level: '55' });
    await flow.client.set('thermostat', { ['target_humidity_' + type]: 50, [type + '_enabled']: false });
    let writes = flow.transports[0].command.mock.calls.filter((call) => call.arguments[2] === 'SetHumidity');
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].arguments[3], {
      hgsDeviceId: 'thermostat',
      humidityControlEnabled: false,
      humidityControlValue: 50,
      humidityType: type === 'humidifier' ? 'HUMIDITY_TYPE_HUMIDIFIER' : 'HUMIDITY_TYPE_DEHUMIDIFIER',
    });
    await flow.client.set('thermostat', { [type + '_enabled']: true, ['target_humidity_' + type]: undefined });
    let request = flow.transports[0].command.mock.calls.at(-1).arguments[3];
    assert.equal(request.humidityControlValue, 55);
    assert.equal(request.humidityControlEnabled, true);
  });
}

test('humidity changes retain disabled state and permit dehumidifier targets above 60 percent', async (context) => {
  let flow = await humiditySetup(context, { type: 'dehumidifier', enabled: 'false', humidity_level: '65' });
  await flow.client.set('thermostat', { target_humidity_dehumidifier: 75 });
  let request = flow.transports[0].command.mock.calls.at(-1).arguments[3];
  assert.equal(request.humidityControlValue, 75);
  assert.equal(request.humidityControlEnabled, false);
});

for (let values of [
  { humidifier_state: true },
  { dehumidifier_state: false },
  { humidifier_enabled: 1 },
  { target_humidity_humidifier: null },
  { target_humidity_humidifier: undefined },
  { target_humidity_humidifier: '40' },
  { target_humidity_humidifier: NaN },
  { target_humidity_humidifier: Infinity },
  { target_humidity_humidifier: -1 },
  { target_humidity_humidifier: 101 },
]) {
  test('invalid humidity input is rejected before network work: ' + String(Object.values(values)[0]), async (context) => {
    let flow = await humiditySetup(context);
    await assert.rejects(flow.client.set('thermostat', values), AggregateError);
    assert.equal(flow.transports[0].command.mock.callCount(), 0);
  });
}

for (let parameters of [
  { type: 'none' },
  { type: 'dehumidifier' },
  { enabled: 'unknown' },
  { humidity_level: '' },
  { humidity_level: 'null' },
  { humidity_level: '5' },
  { humidity_level: '61' },
]) {
  test('unavailable or invalid humidity preferences block writes: ' + JSON.stringify(parameters), async (context) => {
    let flow = await humiditySetup(context, parameters);
    await assert.rejects(flow.client.set('thermostat', { humidifier_enabled: true }), AggregateError);
    assert.equal(flow.transports[0].command.mock.callCount(), 1);
  });
}

test('humidity writes ignore unrelated quiet-time preferences', async (context) => {
  let flow = await humiditySetup(context, {
    humidifier_quiet_time_enabled: 'unknown',
    humidifier_quiet_time_start: '86400',
    humidifier_quiet_time_end: '-1',
  });
  await flow.client.set('thermostat', { humidifier_enabled: true });
  assert.deepEqual(flow.transports[0].command.mock.calls.at(-1).arguments[3], {
    hgsDeviceId: 'thermostat',
    humidityControlEnabled: true,
    humidityControlValue: 35,
    humidityType: 'HUMIDITY_TYPE_HUMIDIFIER',
  });
});

for (let reason of ['missing', 'malformed', 'duplicate', 'oversized', 'foreign', 'limit']) {
  test('humidity preference parsing fails safely: ' + reason, async (context) => {
    let flow = await humiditySetup(context);
    let item = flow.preferences.item.subitems[0];
    if (reason === 'missing') {
      flow.preferences = {};
    }
    if (reason === 'malformed') {
      item.appLink = 'invalid fixture-secret';
    }
    if (reason === 'duplicate') {
      flow.preferences.item.subitems.push(structuredClone(item));
    }
    if (reason === 'oversized') {
      item.appLink = 'x'.repeat(8193);
    }
    if (reason === 'foreign') {
      item.itemRef.associatedId = { value: 'foreign-device' };
    }
    if (reason === 'limit') {
      item.subitems = Array.from({ length: 4097 }, () => ({}));
    }
    await assert.rejects(flow.client.set('thermostat', { humidifier_enabled: true }), (error) => {
      assert.equal(error instanceof AggregateError, true);
      assert.equal(error.message.includes('fixture-secret'), false);
      return true;
    });
    assert.equal(flow.transports[0].command.mock.callCount(), 1);
  });
}

for (let reason of ['token', 'identity', 'home', 'removed', 'connection']) {
  test('a retired humidity preference read cannot send a command: ' + reason, async (context) => {
    let flow = await humiditySetup(context);
    let reply = Promise.withResolvers();
    let transport = flow.transports[0];
    transport.command = context.mock.fn(() => reply.promise);
    let pending = flow.client.set('thermostat', { humidifier_enabled: false });
    if (reason === 'token') {
      flow.session.account.oauth2 = 'replacement-fixture';
    }
    if (reason === 'identity' || reason === 'home') {
      let replacement = structuredClone(flow.client.resources.get('thermostat'));
      if (reason === 'identity') {
        replacement.device.id.thirdPartyId.id = 'replacement-device';
      } else {
        replacement.structureId = 'foreign-home';
      }
      flow.client.resources.set('thermostat', replacement);
    }
    if (reason === 'removed') {
      flow.client.resources.delete('thermostat');
    }
    if (reason === 'connection') {
      flow.client.disconnect();
    }
    reply.resolve({ status: 0, data: [flow.preferences] });
    await assert.rejects(pending, AggregateError);
    assert.equal(transport.command.mock.callCount(), 1);
  });
}

test('humidity writes support devices without quiet times and reject unsupported controls or targets', async (context) => {
  let flow = await humiditySetup(context);
  flow.preferences.item.subitems[0].appLink =
    'googlehome://settings/humidity?type=humidifier&enabled=true&humidity_level=35&quiet_time_supported=false';
  await flow.client.set('thermostat', { target_humidity_humidifier: 45 });
  assert.equal(Object.hasOwn(flow.transports[0].command.mock.calls.at(-1).arguments[3], 'quietTimesEnabled'), false);
  for (let [values, reads] of [
    [{ target_humidity_humidifier: 61 }, 1],
    [{ humidifier_enabled: true, dehumidifier_enabled: false }, 0],
    [{ target_humidity_humidifier: 40, target_humidity_dehumidifier: 50 }, 0],
  ]) {
    let count = flow.transports[0].command.mock.callCount();
    await assert.rejects(flow.client.set('thermostat', values), AggregateError);
    assert.equal(flow.transports[0].command.mock.callCount(), count + reads);
  }
});

test('humidity commands reject unrelated devices and propagate backend rejection', async (context) => {
  let flow = await humiditySetup(context);
  await assert.rejects(flow.client.set('sensor', { humidifier_enabled: true }), AggregateError);
  assert.equal(flow.transports[0].command.mock.callCount(), 0);
  let command = flow.transports[0].command;
  flow.transports[0].command = (...args) =>
    args[2] === 'SetHumidity' ? Promise.resolve({ status: 7, data: [], message: 'Bearer fixture-secret' }) : command(...args);
  await assert.rejects(flow.client.set('thermostat', { humidifier_enabled: false }), (error) => {
    assert.equal(error instanceof AggregateError, true);
    assert.equal(error.message.includes('fixture-secret'), false);
    return true;
  });
});

test('SET accepts empty and null-prototype setting objects like protobuf', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  let transport = flow.transports[0];
  let count = transport.command.mock.callCount();
  assert.equal(await flow.client.set('lock', {}), undefined);
  assert.equal(transport.command.mock.callCount(), count);
  let values = Object.create(null);
  values.bolt_lock = false;
  await flow.client.set('lock', values);
  assert.equal(transport.command.mock.callCount(), count + 1);
});

test('SET requires discovery before sending commands even with a valid OAuth token', async (context) => {
  let flow = setup(context);
  // Retained cache entries do not substitute for this connection's initial trait read.
  flow.client.resources.set('lock', { source: DATA_SOURCE.HOMEGRAPH });
  await assert.rejects(flow.client.set('lock', { bolt_lock: false }), /command transport is unavailable/);
  assert.equal(flow.transports.length, 0);
});

const snapshotJpeg = Buffer.from([255, 216, 255, 224, 0, 1, 255, 217]);
async function cameraSetup(
  context,
  { legacy = false, url = undefined, token = undefined, missing = false, type = 'CAMERA', registerPush = undefined } = {},
) {
  let flow = setup(context, { ...(token === undefined ? {} : { getAccessToken: token }), registerPush });
  let camera = device('camera', type);
  camera.otherIds = { otherThirdPartyId: [{ idType: 'PHX', id: 'DEVICE_CAMERA' }] };
  flow.graph.homes[0].devices.push(camera);
  flow.url =
    url ??
    (legacy === true
      ? 'https://nexusapi-us1.camera.home.nest.com/resources/DEVICE_CAMERA/live_image?thumbnail_id=fixture'
      : 'https://nest-camera-media.googleapis.com/download/thumbnails/activity-zone/prod/devices/DEVICE_CAMERA/id/fixture');
  flow.traits.push({
    uuid: { value: 'camera' },
    category:
      missing === true
        ? []
        : [
            category('cameraStream', {
              cameraStreamLiveViewImage: { properties: { properties: [{ name: 'imageUrl', value: { text: flow.url } }] } },
            }),
          ],
  });
  flow.fetch = context.mock.method(
    globalThis,
    'fetch',
    async () => new Response(snapshotJpeg, { headers: { 'content-type': 'image/jpeg' } }),
  );
  await flow.client.connect();
  await flushPush();
  flow.olive = { response: { token: 'private-olive-fixture', validity: { seconds: 3600 } } };
  flow.transports[0].command.mock.mockImplementation(async (_prefix, _service, method) =>
    method === 'UpdateTraits' ? { status: 12, data: [] } : { status: 0, data: [flow.olive] },
  );
  return flow;
}

test('a camera capture limit reuses the image for one minute without blocking thermostat writes', async (context) => {
  let flow = await cameraSetup(context);
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  let command = flow.transports[0].command;
  command.mock.mockImplementation(async (_prefix, _service, _method, values) =>
    values.request[0].categories[0].name === 'cameraStream' ? { status: 8 } : { status: 0, data: [{}] },
  );
  let start = command.mock.callCount();
  assert.deepEqual(await flow.client.get('camera', 'camera_snapshot'), snapshotJpeg);
  now += 59000;
  assert.deepEqual(await flow.client.get('camera', 'camera_snapshot'), snapshotJpeg);
  assert.equal(command.mock.callCount(), start + 1);
  await flow.client.set('thermostat', { hvac_mode: 'heat' });
  assert.equal(command.mock.callCount(), start + 2);
  now += 1000;
  assert.deepEqual(await flow.client.get('camera', 'camera_snapshot'), snapshotJpeg);
  assert.equal(command.mock.callCount(), start + 3);
});

test('HomeGraph camera_snapshot downloads the device image using its current OAuth without changing the cache', async (context) => {
  let flow = await cameraSetup(context);
  let callsBefore = flow.transports[0].command.mock.callCount();
  let before = structuredClone(flow.client.resources.get('camera'));
  assert.deepEqual(await flow.client.get('camera', 'camera_snapshot'), snapshotJpeg);
  let [url, options] = flow.fetch.mock.calls[0].arguments;
  assert.equal(url, flow.url);
  assert.equal(options.headers.Authorization, 'Bearer oauth-fixture');
  assert.equal(options.headers.Origin, 'https://home.google.com');
  assert.equal(options.redirect, 'error');
  assert.equal(options.signal.aborted, true);
  assert.deepEqual(flow.client.resources.get('camera'), before);
  assert.equal(flow.transports[0].command.mock.callCount(), callsBefore + 1);
});

for (let live of ['missing', 'empty', 'available']) {
  test('snapshot uses the supplied placeholder only without a live URL: ' + live, async (context) => {
    let flow = await cameraSetup(context);
    let traits = flow.client.resources.get('camera').value.traits[0].traits;
    if (live === 'missing') {
      traits.splice(0, 1);
    } else if (live === 'empty') {
      traits[0].value.properties.properties[0].value.text = '';
    }
    let placeholder = 'https://nest-camera-media.googleapis.com/download/thumbnails/placeholder/prod/devices/DEVICE_CAMERA';
    traits.push({
      name: 'cameraStreamPlaceholderImage',
      value: {
        properties: { properties: [{ name: 'imageUrl', value: { text: placeholder } }] },
      },
    });
    let before = structuredClone(flow.client.resources.get('camera'));
    assert.deepEqual(await flow.client.get('camera', 'camera_snapshot'), snapshotJpeg);
    assert.equal(flow.fetch.mock.calls[0].arguments[0], live === 'available' ? flow.url : placeholder);
    assert.equal(flow.fetch.mock.calls[0].arguments[1].headers.Authorization, 'Bearer oauth-fixture');
    assert.deepEqual(flow.client.resources.get('camera'), before);
  });
}

for (let placeholder of [
  'https://nest-camera-media.googleapis.com/download/thumbnails/placeholder/prod/devices/OTHER_CAMERA',
  'https://evil.invalid/download/thumbnails/placeholder/prod/devices/DEVICE_CAMERA',
  'https://nest-camera-media.googleapis.com/download/thumbnails/placeholder/prod/devices/DEVICE_CAMERA/extra',
]) {
  test('snapshot fallback preserves host and device checks: ' + placeholder, async (context) => {
    let flow = await cameraSetup(context, { missing: true });
    flow.client.resources.get('camera').value.traits.push(
      category('cameraStream', {
        cameraStreamPlaceholderImage: { properties: { properties: [{ name: 'imageUrl', value: { text: placeholder } }] } },
      }),
    );
    await assert.rejects(flow.client.get('camera', 'camera_snapshot'), /HomeGraph camera snapshot request failed/);
    assert.equal(flow.fetch.mock.callCount(), 0);
  });
}

test('legacy snapshot requests use cached Foyer Olive credentials and renew expired credentials', async (context) => {
  let flow = await cameraSetup(context, { legacy: true });
  let callsBefore = flow.transports[0].command.mock.callCount();
  assert.deepEqual(await flow.client.get('camera', 'camera_snapshot'), snapshotJpeg);
  assert.deepEqual(await flow.client.get('camera', 'camera_snapshot'), snapshotJpeg);
  assert.equal(flow.transports[0].command.mock.calls.filter((call) => call.arguments[2] === 'GetOliveToken').length, 1);
  let rpc = flow.transports[0].command.mock.calls[callsBefore + 1].arguments;
  assert.equal(rpc[1], 'ClientOliveTokenService');
  assert.equal(rpc[2], 'GetOliveToken');
  assert.equal(flow.fetch.mock.calls[0].arguments[1].headers.Authorization, 'Basic private-olive-fixture');
  // Replacing OAuth retires the cached secondary credential even within the same connection.
  flow.session.account.oauth2 = 'new-oauth';
  flow.olive.response.validity.seconds = 1;
  await flow.client.get('camera', 'camera_snapshot');
  await flow.client.get('camera', 'camera_snapshot');
  assert.equal(flow.transports[0].command.mock.calls.filter((call) => call.arguments[2] === 'GetOliveToken').length, 3);
});

for (let url of [
  'http://nest-camera-media.googleapis.com/download/thumbnails/activity-zone/prod/devices/DEVICE_CAMERA/id/x',
  'https://nest-camera-media.googleapis.com.evil.invalid/download/thumbnails/activity-zone/prod/devices/DEVICE_CAMERA/id/x',
  'https://nest-camera-media.googleapis.com:444/download/thumbnails/activity-zone/prod/devices/DEVICE_CAMERA/id/x',
  'https://secret@nest-camera-media.googleapis.com/download/thumbnails/activity-zone/prod/devices/DEVICE_CAMERA/id/x',
  'https://nest-camera-media.googleapis.com/download/thumbnails/activity-zone/prod/devices/OTHER_CAMERA/id/x',
  'https://nest-camera-media.googleapis.com/download/thumbnails/activity-zone/prod/devices/DEVICE_CAMERA/id/x#secret',
  'https://nexusapi-us1.camera.home.nest.com/resources/OTHER_CAMERA/live_image',
  'https://nest-camera-media.googleapis.com/unsupported',
  'not-a-url',
]) {
  test('snapshot rejects untrusted host, path or identity: ' + url.replace('secret', 'fixture'), async (context) => {
    let flow = await cameraSetup(context, { url });
    await assert.rejects(flow.client.get('camera', 'camera_snapshot'), /^Error: HomeGraph camera snapshot request failed$/);
    assert.equal(flow.fetch.mock.callCount(), 0);
  });
}

for (let options of [{ missing: true }, { type: 'THERMOSTAT' }, { type: 'DOORBELL', missing: true }]) {
  test('missing or unsupported snapshots return undefined: ' + JSON.stringify(options), async (context) => {
    let flow = await cameraSetup(context, options);
    assert.equal(await flow.client.get('camera', 'camera_snapshot'), undefined);
    assert.equal(flow.fetch.mock.callCount(), 0);
  });
}

test('third-party cameras cannot use this account OAuth snapshot route', async (context) => {
  let flow = await cameraSetup(context);
  flow.client.resources.get('camera').value.googleHome.id.thirdPartyId.idType = 'other-provider';
  assert.equal(await flow.client.get('camera', 'camera_snapshot'), undefined);
  assert.equal(flow.fetch.mock.callCount(), 0);
});

for (let body of [Buffer.alloc(0), Buffer.from('<html>private</html>')]) {
  test('snapshot rejects empty or non-JPEG image bodies: bytes=' + body.length, async (context) => {
    let flow = await cameraSetup(context);
    flow.fetch.mock.mockImplementation(async () => new Response(body));
    assert.equal(await flow.client.get('camera', 'camera_snapshot'), undefined);
  });
}

for (let declared of [true, false]) {
  test('snapshot download bounds both advertised and streamed body size: declared=' + declared, async (context) => {
    let flow = await cameraSetup(context);
    flow.fetch.mock.mockImplementation(
      async () =>
        new Response(declared === true ? snapshotJpeg : Buffer.alloc(8 * 1024 * 1024 + 1), {
          headers: declared === true ? { 'content-length': String(8 * 1024 * 1024 + 1) } : {},
        }),
    );
    await assert.rejects(flow.client.get('camera', 'camera_snapshot'), /HomeGraph camera snapshot request failed/);
  });
}

for (let value of [
  {},
  { response: { token: '', validity: { seconds: 3600 } } },
  { response: { token: 'secret', validity: { seconds: 0 } } },
]) {
  test('legacy image credentials must be usable and remain private: ' + JSON.stringify(value), async (context) => {
    let flow = await cameraSetup(context, { legacy: true });
    flow.olive = value;
    await assert.rejects(flow.client.get('camera', 'camera_snapshot'), /^Error: HomeGraph camera snapshot request failed$/);
    assert.equal(flow.fetch.mock.callCount(), 0);
  });
}

test('oversized snapshot HTTP error bodies are cancelled and remain private', async (context) => {
  let cancelled = false;
  let flow = await cameraSetup(context);
  flow.fetch.mock.mockImplementation(
    async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(Buffer.alloc(1024 * 1024, 'fixture-private-error'));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 400 },
      ),
  );
  await assert.rejects(flow.client.get('camera', 'camera_snapshot'), /^Error: HomeGraph camera snapshot request failed$/);
  await setImmediate();
  assert.equal(cancelled, true);
  assert.equal(flow.fetch.mock.callCount(), 1);
});

test('snapshot failures redact HTTP response details and image URLs', async (context) => {
  let flow = await cameraSetup(context);
  flow.fetch.mock.mockImplementation(async () => {
    throw new Error('private-url?token=private-oauth');
  });
  await assert.rejects(flow.client.get('camera', 'camera_snapshot'), /^Error: HomeGraph camera snapshot request failed$/);
});

for (let reason of ['disconnect', 'timeout']) {
  test('pending image requests are cancelled on ' + reason, async (context) => {
    let flow = await cameraSetup(context);
    let signal = undefined;
    flow.fetch.mock.mockImplementation((_url, options) => {
      signal = options.signal;
      return new Promise(() => {});
    });
    let pending = flow.client.get('camera', 'camera_snapshot');
    let rejected = assert.rejects(pending, /HomeGraph camera snapshot request failed/);
    await setImmediate();
    if (reason === 'disconnect') {
      flow.client.disconnect();
    } else {
      context.mock.timers.tick(7000);
    }
    await rejected;
    assert.equal(signal.aborted, true);
  });
}

for (let reason of ['oauth', 'removed', 'alias', 'connection']) {
  test('late image replies cannot affect a replaced account/device: ' + reason, async (context) => {
    let flow = await cameraSetup(context);
    let finish = undefined;
    flow.fetch.mock.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    let pending = flow.client.get('camera', 'camera_snapshot');
    await setImmediate();
    if (reason === 'oauth') {
      flow.session.account.oauth2 = 'replacement';
    }
    if (reason === 'removed') {
      flow.client.resources.delete('camera');
    }
    if (reason === 'alias') {
      flow.client.resources.get('camera').value.googleHome.otherIds = undefined;
    }
    if (reason === 'connection') {
      flow.client.disconnect();
    }
    let rejected = reason === 'connection' ? assert.rejects(pending, /snapshot request failed/) : undefined;
    finish(new Response(snapshotJpeg));
    if (rejected !== undefined) {
      await rejected;
    } else {
      assert.equal(await pending, undefined);
    }
  });
}

test('retired Olive replies do not start image downloads or cache credentials', async (context) => {
  let flow = await cameraSetup(context, { legacy: true });
  let finish = undefined;
  flow.transports[0].command.mock.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  let pending = flow.client.get('camera', 'camera_snapshot');
  await setImmediate();
  flow.session.account.oauth2 = 'replacement';
  finish({ status: 0, data: [flow.olive] });
  assert.equal(await pending, undefined);
  assert.equal(flow.fetch.mock.callCount(), 0);
});

const pushRegistration = async () => ({ uuid: 'account', androidId: '123', securityToken: '456' });

async function typedThermostat(context, options = {}) {
  let batches = [];
  let flow = setup(context, { registerPush: pushRegistration, onData: (batch) => batches.push(batch), ...options });
  flow.batches = batches;
  flow.status = {
    deviceId: 'thermostat',
    mode: 1,
    availableModes: [1, 2, 3, 4, 5],
    temperatureScale: 1,
    ambientTemperatureC: { value: 21 },
    ambientHumidityPercent: { value: 45.5 },
    heatSetpointC: { value: 20 },
    heating: true,
  };
  flow.graph.homes[0].devices[0].hardware = { model: 'Nest Thermostat E' };
  let create = runtime.create;
  runtime.create = (options) => {
    let transport = create(options);
    let command = transport.command;
    transport.command = context.mock.fn((...args) => {
      if (args[2] === 'GetUserPreferences') {
        return { status: 0, data: [{ item: { itemRef: { id: 238 }, subtitle: 'Serial no.: TYPED123' } }] };
      }
      if (args[2] === 'GetThermostatStatus') {
        return { status: 0, data: [{ thermostatStatus: structuredClone(flow.status) }] };
      }
      return command(...args);
    });
    return transport;
  };
  await flow.client.connect();
  return flow;
}

test('page 247 includes scoped temperature selections in support dumps without separate logging', async (context) => {
  let logs = [];
  let flow = await typedThermostat(context, { log: { debug: (...args) => logs.push(format(...args)) } });
  let transport = flow.transports[0];
  assert.equal(transport.command.mock.calls.some(({ arguments: args }) => args[3]?.pageCode?.includes(247)), false);
  let original = transport.command;
  let requests = [];
  let item = {
    itemRef: { id: 2355, associatedId: { value: 'thermostat' } },
    name: 'SECRET',
    subitems: [
      { itemRef: { id: 2356 }, selected: { state: 2 } },
      { itemRef: { id: 2357 }, appLink: 'googlehome://SECRET', selected: { text: 'SECRET' } },
      {
        itemRef: { id: 2358 },
        selected: { number: 0 },
        subitems: [
          { itemRef: { id: 2359 }, selected: { number: 0 }, name: '50 °C' },
          { itemRef: { id: 2359 }, selected: { number: 2 }, subtitle: '52,5°C' },
          { itemRef: { id: 2359 }, selected: { number: 7 }, name: 'SECRET 60°C' },
          { itemRef: { id: 2359, associatedId: { value: 'other' } }, selected: { number: 8 }, subtitle: '65°C' },
        ],
      },
      { itemRef: { id: 2359 }, selected: { number: 0 }, name: '60°C' },
      { itemRef: { id: 2358, associatedId: { value: 'other' } }, selected: { number: 999 } },
      { itemRef: { id: 999 }, selected: { number: 999 } },
      { itemRef: { id: 999, associatedId: { value: 'other' } }, subitems: [{ itemRef: { id: 2358 }, selected: { number: 998 } }] },
    ],
  };
  flow.status.hotWater = { hotWaterState: 3 };
  transport.command = (...args) => {
    if (args[2] === 'GetUserPreferences' && args[3].pageCode[0] === 247) {
      requests.push(args.slice(1, 4));
      return { status: 0, data: [{ item: [item] }] };
    }
    return original(...args);
  };
  flow.pushes[0].options.onRefresh(() => true);
  context.mock.timers.tick(250);
  await flow.client.refresh();
  await flow.client.refresh();
  assert.deepEqual(requests, [
    ['UsersService', 'GetUserPreferences', {
      structureId: 'home', pageCode: [247], uuid: { value: 'thermostat' }, clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT,
    }],
  ]);
  let preferences = flow.client.resources.get('thermostat').value.hotWaterPreferences;
  assert.deepEqual(preferences, {
    selection: 0,
    markers: [{ number: 0, temperatureLabel: '50 °C' }, { number: 2, temperatureLabel: '52,5°C' }, { number: 7 }],
  });
  let changes = flow.batches.flatMap((batch) => batch.changes).filter((change) => change.fields.has('hotWaterPreferences'));
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].value.hotWaterPreferences, preferences);
  assert.equal(logs.some((line) => line.includes('hot-water') || line.includes('50 °C')), false);
  let lines = [];
  let dump = createSupportDump({ info: (...args) => lines.push(format(...args)) });
  let id = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'thermostat');
  dump({ [id]: { connection: 'account', source: DATA_SOURCE.HOMEGRAPH, value: changes[0].value } }, 'account');
  assert.match(lines.join(' '), /hotWaterPreferences.*50 °C.*52,5°C/);
  assert.equal(lines.join(' ').includes('SECRET'), false);
  await flow.pushes[0].options.onData({ thermostatStatus: { deviceId: 'thermostat', mode: 1 } }, () => true);
  assert.equal(flow.client.resources.get('thermostat').value.hotWaterPreferences, undefined);
  assert.equal(JSON.stringify([logs, flow.batches, flow.client.resources.get('thermostat').value]).includes('SECRET'), false);
});

for (let layout of ['page roots', 'nested section']) {
  test('hot-water markers retain their order without inferring a target in ' + layout, async (context) => {
    let flow = await typedThermostat(context);
    flow.status.hotWater = { hotWaterState: 2 };
    let transport = flow.transports[0];
    let original = transport.command;
    let item = [
      { itemRef: { id: 2358 }, selected: { number: 1 } },
      { itemRef: { id: 2359 }, name: '122°F' },
      { itemRef: { id: 2359 }, selected: { text: '131°F' } },
      { subitems: [{ itemRef: { id: 2359 }, name: '140°F' }] },
    ];
    if (layout === 'nested section') {
      item = [{ subitems: item }];
    }
    transport.command = (...args) =>
      args[2] === 'GetUserPreferences' && args[3].pageCode[0] === 247 ? { status: 0, data: [{ item }] } : original(...args);
    flow.pushes[0].options.onRefresh(() => true);
    context.mock.timers.tick(250);
    await flushPush();
    assert.deepEqual(flow.client.resources.get('thermostat').value.hotWaterPreferences, {
      selection: 1,
      markers: [{ temperatureLabel: '122°F' }, { temperatureLabel: '131°F' }],
    });
  });
}

for (let hotWater of [{}, { hotWaterState: 0 }, { hotWaterState: 90 }]) {
  test('page 247 only requires the hot-water block ' + JSON.stringify(hotWater), async (context) => {
    let flow = await typedThermostat(context);
    flow.status.hotWater = hotWater;
    flow.pushes[0].options.onRefresh(() => true);
    context.mock.timers.tick(250);
    await flushPush();
    let reads = flow.transports[0].command.mock.calls.filter((call) => call.arguments[3]?.pageCode?.[0] === 247);
    assert.equal(reads.length, 1);
  });
}

for (let scenario of ['denied', 'foreign', 'retired', 'oversized']) {
  test('optional hot-water diagnostics leave thermostat state intact when ' + scenario, async (context) => {
    let logs = [];
    let flow = await typedThermostat(context, {
      log: { debug: (...args) => logs.push(format(...args)) },
    });
    flow.status.hotWater = { hotWaterState: 5 };
    let transport = flow.transports[0];
    let original = transport.command;
    let reads = 0;
    transport.command = (...args) => {
      if (args[2] !== 'GetUserPreferences' || args[3].pageCode[0] !== 247) {
        return original(...args);
      }
      reads++;
      if (scenario === 'denied') {
        return { status: 7, message: 'SECRET' };
      }
      if (scenario === 'retired') {
        flow.session.account.oauth2 = 'replacement';
      }
      let owner = scenario === 'foreign' ? 'other' : 'thermostat';
      let subitems = Array.from({ length: 129 }, () => ({ itemRef: { id: 2359 }, selected: { number: 77 } }));
      return { status: 0, data: [{ item: { itemRef: { id: 2355, associatedId: { value: owner } }, subitems } }] };
    };
    flow.pushes[0].options.onRefresh(() => true);
    context.mock.timers.tick(250);
    await flushPush();
    assert.equal(reads, 1);
    assert.equal(logs.some((line) => line.includes('page 247') || line.includes('SECRET')), false);
    let preferences = flow.client.resources.get('thermostat').value.hotWaterPreferences;
    if (scenario === 'oversized') {
      assert.equal(preferences.markers.length, 128);
      assert.equal(preferences.truncated, true);
    } else {
      assert.equal(preferences, undefined);
    }
    let status = flow.client.resources.get('thermostat').value.thermostatStatus;
    assert.deepEqual(status.hotWater, scenario === 'retired' ? undefined : flow.status.hotWater);
  });
}

test('explicit thermostat modes each send one dedicated command without a status read', async (context) => {
  let flow = await typedThermostat(context);
  let command = flow.transports[0].command;
  for (let [mode, expected] of [
    ['cool', 'THERMOSTAT_MODE_COOL'],
    ['range', 'THERMOSTAT_MODE_RANGE'],
    ['off', 'THERMOSTAT_MODE_OFF'],
    ['heat', 'THERMOSTAT_MODE_HEAT'],
  ]) {
    let start = command.mock.callCount();
    await flow.client.set('thermostat', { hvac_mode: mode });
    assert.equal(command.mock.callCount(), start + 1);
    assert.deepEqual(command.mock.calls.at(-1).arguments.slice(1, 4), [
      'EnergyService',
      'UpdateThermostatMode',
      { deviceId: 'thermostat', mode: expected, hvacActor: 'HVAC_ACTOR_IOS' },
    ]);
  }
});

test('a rejected thermostat mode blocks dependent targets without retrying', async (context) => {
  let flow = await typedThermostat(context);
  let transport = flow.transports[0];
  transport.command = context.mock.fn(async () => ({ status: 8 }));
  await assert.rejects(flow.client.set('thermostat', { hvac_mode: 'cool', target_temperature_high: 24 }), /resource limit reached/);
  assert.equal(transport.command.mock.callCount(), 1);
  assert.equal(transport.command.mock.calls[0].arguments[2], 'UpdateThermostatMode');
});

test('single Heat target sends one write without a status read or retry', async (context) => {
  let flow = await typedThermostat(context);
  let transport = flow.transports[0];
  transport.command = context.mock.fn(async () => ({ status: 8 }));
  await assert.rejects(flow.client.set('thermostat', { target_temperature_low: 21 }), /resource limit reached/);
  assert.equal(transport.command.mock.callCount(), 1);
  assert.deepEqual(transport.command.mock.calls[0].arguments.slice(1, 4), [
    'EnergyService',
    'UpdateTargetTemperature',
    { deviceId: 'thermostat', mode: 'THERMOSTAT_MODE_HEAT', temperature: { value: 21 }, hvacActor: 'HVAC_ACTOR_IOS' },
  ]);
});

test('a newer cached mode prevents a stale single target write before dispatch', async (context) => {
  let flow = await typedThermostat(context);
  let command = flow.transports[0].command;
  let start = command.mock.callCount();
  let pending = flow.client.set('thermostat', { target_temperature_low: 21 });
  // Replace the observed snapshot between request construction and dispatch.
  flow.client.resources.get('thermostat').value.thermostatStatus = { ...flow.status, mode: 2 };
  await assert.rejects(pending, /precondition changed/);
  assert.equal(command.mock.callCount(), start);
});

test('HomeGraph reconciliation recovers missed thermostat temperature and cooling updates without another status read', async (context) => {
  let flow = await typedThermostat(context, { poll: true });
  let push = flow.pushes[0].options;
  let snapshot = { deviceId: 'thermostat', mode: 2, ambientTemperatureC: { value: 25 }, coolSetpointC: { value: 25 }, cooling: true };
  await push.onData({ thermostatStatus: snapshot }, () => true);
  flow.traits[0].category = [
    category('temperatureSetting', {
      ambientAirTemperatureC: { number: 24.5 },
      activeThermostatMode: { text: 'none' },
      thermostatTemperatureSetpointC: { number: 23 },
    }),
  ];
  context.mock.timers.tick(30000);
  await flushPush();
  let change = flow.batches.at(-1).changes.find((entry) => entry.resourceId === 'thermostat');
  assert.deepEqual(change.value['temperatureSetting.ambientAirTemperatureC'], { number: 24.5 });
  assert.deepEqual(change.value['temperatureSetting.activeThermostatMode'], { text: 'none' });
  let status = flow.client.resources.get('thermostat').value.thermostatStatus;
  assert.equal(status.coolSetpointC.value, 25);
  assert.equal(flow.transports[0].command.mock.calls.filter((call) => call.arguments[2] === 'GetThermostatStatus').length, 1);

  // An omitted thermostat or an error-only reply must not replay the previous readings over a newer push.
  await push.onData({ thermostatStatus: snapshot }, () => true);
  flow.traits[0].category = [category('deviceStatus', { error: { text: 'offline' } })];
  await flow.client.refresh();
  flow.traits.shift();
  await flow.client.refresh();
  assert.deepEqual(flow.client.resources.get('thermostat').value.thermostatStatus, snapshot);
});

test('typed thermostat baseline and pushes publish one canonical view without another polling loop', async (context) => {
  let flow = await typedThermostat(context);
  let changed = flow.batches[0].changes.find((change) => change.resourceId === 'thermostat').value;
  assert.deepEqual(changed['temperatureSetting.mode'], { text: 'heat' });
  assert.deepEqual(changed['temperatureSetting.ambientAirHumidity'], { number: 0.455 });
  assert.deepEqual(changed['temperatureSetting.activeThermostatMode'], { text: 'heat' });
  let transport = flow.transports[0];
  let count = () => transport.command.mock.calls.filter((call) => call.arguments[2] === 'GetThermostatStatus').length;
  assert.equal(count(), 1);
  await flow.client.refresh();
  assert.equal(count(), 1, 'routine graph reconciliation does not poll status');
  let status = {
    deviceId: 'thermostat',
    mode: 2,
    availableModes: [1, 2, 3, 4, 5],
    temperatureScale: 2,
    ambientTemperatureC: { value: 22 },
    ambientHumidityPercent: {},
    coolSetpointC: { value: 25 },
    displayInfo: { headerMessage: 'SECRET_NAME', errorLearnMoreLinkUrl: 'https://private.invalid?token=SECRET' },
    currentAtomProto: 'SECRET_BYTES',
    hotWater: { hotWaterState: 6 },
    associatedHeatLink: { deviceId: 'PRIVATE_LINK' },
  };
  await flow.pushes[0].options.onData({ thermostatStatus: status }, () => true);
  changed = flow.batches.at(-1).changes[0].value;
  assert.deepEqual(changed['temperatureSetting.mode'], { text: 'cool' });
  assert.deepEqual(changed['temperatureSetting.thermostatTemperatureSetpointC'], { number: 25 });
  assert.deepEqual(changed['temperatureSetting.ambientAirHumidity'], { number: 0 });
  assert.deepEqual(changed['temperatureSetting.activeThermostatMode'], { text: 'none' }, 'omitted proto3 activity flags are false');
  assert.equal(changed['temperatureSetting.thermostatTemperatureSetpointLowC'], undefined);
  assert.equal(JSON.stringify(flow.client.resources.get('thermostat').value).includes('SECRET'), false);
  assert.deepEqual(flow.client.resources.get('thermostat').value.thermostatStatus.hotWater, { hotWaterState: 6 });
  let notifications = flow.batches.length;
  await flow.pushes[0].options.onData({ thermostatStatus: status }, () => true);
  assert.equal(flow.batches.length, notifications, 'duplicate snapshots do not repeat device updates');
  assert.equal(count(), 1);
  let start = transport.command.mock.callCount();
  await flow.client.set('thermostat', { target_temperature: 25.5 });
  assert.equal(transport.command.mock.callCount(), start + 1);
  assert.deepEqual(transport.command.mock.calls.at(-1).arguments.slice(1, 4), [
    'EnergyService',
    'UpdateTargetTemperature',
    { deviceId: 'thermostat', mode: 'THERMOSTAT_MODE_COOL', temperature: { value: 25.5 }, hvacActor: 'HVAC_ACTOR_IOS' },
  ]);
  await flow.pushes[0].options.onData({ thermostatStatus: { deviceId: 'thermostat', mode: 4 } }, () => true);
  changed = flow.batches.at(-1).changes[0].value;
  assert.deepEqual(changed['temperatureSetting.mode'], { text: 'off' });
  assert.equal(changed['temperatureSetting.thermostatTemperatureSetpointC'], undefined);
  assert.equal(changed['temperatureSetting.thermostatTemperatureSetpointHighC'], undefined);
  await assert.rejects(flow.client.set('thermostat', { target_temperature: 23 }), AggregateError);
});

for (let order of ['activity only', 'snapshot first', 'activity first']) {
  test('thermostat activity and full pushes retain arrival order during a baseline read: ' + order, async (context) => {
    let flow = await typedThermostat(context);
    let pending = Promise.withResolvers();
    let transport = flow.transports[0];
    let original = transport.command;
    transport.command = (...args) => (args[2] === 'GetThermostatStatus' ? pending.promise : original(...args));
    let push = flow.pushes[0].options;
    push.onRefresh(() => true);
    context.mock.timers.tick(250);
    await flushPush();
    let snapshot = { thermostatStatus: { deviceId: 'thermostat', mode: 2, cooling: true, coolSetpointC: { value: 22 } } };
    let idle = {
      uuid: { value: 'thermostat' },
      category: [{ name: 'temperatureSetting', traits: [{ name: 'activeThermostatMode', value: { text: 'none' } }] }],
    };
    if (order === 'snapshot first') {
      await push.onData(snapshot, () => true);
    }
    await push.onData(idle, () => true);
    if (order === 'activity first') {
      await push.onData(snapshot, () => true);
    }
    pending.resolve({ status: 0, data: [{ thermostatStatus: { ...flow.status, heatSetpointC: { value: 19 } } }] });
    await flow.client.refresh();
    let status = flow.client.resources.get('thermostat').value.thermostatStatus;
    assert.equal(status.heating === true, false);
    assert.equal(status.cooling === true, order === 'activity first');
    assert.equal(status.coolSetpointC?.value ?? status.heatSetpointC.value, order === 'activity only' ? 19 : 22);
  });
}

test('partial temperature pushes respect the reported mode and preserve the other threshold', async (context) => {
  let flow = await typedThermostat(context);
  let push = (values) => flow.pushes[0].options.onData(pushed('thermostat', 'temperatureSetting', values), () => true);
  let status = () => flow.client.resources.get('thermostat').value.thermostatStatus;
  await push({ thermostatTemperatureSetpointC: { number: 21 } });
  assert.equal(status().heatSetpointC.value, 21);
  await push({ mode: { text: 'cool' }, thermostatTemperatureSetpointC: { number: 25 } });
  await push({ ambientAirTemperatureC: { number: -9999 }, thermostatTemperatureSetpointC: { number: 999 } });
  assert.equal(status().heatSetpointC.value, 21);
  assert.equal(status().ambientTemperatureC.value, 21);
  await flow.pushes[0].options.onData({ thermostatStatus: { ...flow.status, mode: 3, coolSetpointC: { value: 25 } } }, () => true);
  await push({ thermostatTemperatureSetpointLowC: { number: 19 } });
  assert.equal(status().heatSetpointC.value, 19);
  assert.equal(status().coolSetpointC.value, 25);
  await push({ thermostatTemperatureSetpointHighC: { number: 24 } });
  assert.equal(status().heatSetpointC.value, 19);
  assert.equal(status().coolSetpointC.value, 24);
});

test('typed thermostat push accepted during a baseline read wins the late RPC reply', async (context) => {
  let flow = await typedThermostat(context);
  let pending = Promise.withResolvers();
  let transport = flow.transports[0];
  let original = transport.command;
  transport.command = (...args) => (args[2] === 'GetThermostatStatus' ? pending.promise : original(...args));
  flow.pushes[0].options.onRefresh(() => true);
  context.mock.timers.tick(250);
  await flushPush();
  await flow.pushes[0].options.onData({ thermostatStatus: { deviceId: 'thermostat', mode: 2, coolSetpointC: { value: 26 } } }, () => true);
  pending.resolve({ status: 0, data: [{ thermostatStatus: { deviceId: 'thermostat', mode: 1, heatSetpointC: { value: 19 } } }] });
  await flow.client.refresh();
  assert.equal(flow.client.resources.get('thermostat').value.thermostatStatus.mode, 2);
  assert.equal(flow.client.resources.get('thermostat').value.thermostatStatus.coolSetpointC.value, 26);
});

test('typed Eco limits, wrapper defaults and unknown modes do not revive stale trait targets', async (context) => {
  let flow = await typedThermostat(context);
  let push = flow.pushes[0];
  await push.options.onData(
    {
      thermostatStatus: {
        deviceId: 'thermostat',
        mode: 5,
        ambientTemperatureC: {},
        heatSetpointC: { value: 20 },
        coolSetpointC: { value: 25 },
        ecoSetpoints: { heatSetpointC: { value: 15 }, coolSetpointC: { value: -9999 } },
      },
    },
    () => true,
  );
  let changed = flow.batches.at(-1).changes[0].value;
  assert.deepEqual(changed['temperatureSetting.mode'], { text: 'eco' });
  assert.deepEqual(changed['temperatureSetting.ambientAirTemperatureC'], { number: 0 });
  assert.deepEqual(changed['temperatureSetting.thermostatTemperatureSetpointLowC'], { number: 15 });
  assert.equal(changed['temperatureSetting.thermostatTemperatureSetpointHighC'], undefined);
  assert.equal(changed['temperatureSetting.ambientAirHumidity'], undefined);
  await push.options.onData({ thermostatStatus: { deviceId: 'thermostat', mode: 99 } }, () => true);
  changed = flow.batches.at(-1).changes[0].value;
  assert.equal(changed['temperatureSetting.mode'], undefined);
  assert.equal(changed['temperatureSetting.activeThermostatMode'], undefined);
  assert.equal(changed['temperatureSetting.thermostatTemperatureSetpointLowC'], undefined);
  await assert.rejects(flow.client.set('thermostat', { target_temperature: 23 }), AggregateError);
});

for (let failure of ['unsupported', 'wrong device', 'retired session']) {
  test('typed thermostat baseline preserves accepted state on ' + failure, async (context) => {
    let flow = await typedThermostat(context);
    let before = structuredClone(flow.client.resources.get('thermostat').value);
    let pending = Promise.withResolvers();
    let transport = flow.transports[0];
    let original = transport.command;
    transport.command = (...args) => (args[2] === 'GetThermostatStatus' ? pending.promise : original(...args));
    flow.pushes[0].options.onRefresh(() => true);
    context.mock.timers.tick(250);
    await flushPush();
    if (failure === 'retired session') {
      flow.client.disconnect();
    }
    pending.resolve(
      failure === 'unsupported'
        ? { status: 12 }
        : {
            status: 0,
            data: [
              {
                thermostatStatus: {
                  deviceId: failure === 'wrong device' ? 'foreign' : 'thermostat',
                  mode: 4,
                },
              },
            ],
          },
    );
    if (failure === 'retired session') {
      await flushPush();
    } else {
      await flow.client.refresh();
    }
    assert.deepEqual(flow.client.resources.get('thermostat').value, before);
  });
}

test('typed snapshots survive ordinary reads, fall back to traits while push is down and refresh after reconnect', async (context) => {
  let flow = await typedThermostat(context);
  let push = flow.pushes[0];
  await push.options.onData({ thermostatStatus: { deviceId: 'thermostat', mode: 4 } }, () => true);
  await flow.client.refresh();
  assert.equal(flow.client.resources.get('thermostat').value.thermostatStatus.mode, 4);
  push.options.onStatus(false);
  await flow.client.refresh();
  assert.equal(flow.client.resources.get('thermostat').value.thermostatStatus, undefined);
  assert.deepEqual(flow.batches.at(-1).changes[0].value['temperatureSetting.mode'], { text: 'cool' });
  push.options.onStatus(true);
  push.options.onRefresh(() => true);
  context.mock.timers.tick(250);
  await flow.client.refresh();
  assert.equal(flow.client.resources.get('thermostat').value.thermostatStatus.mode, 1);
});

for (let invalid of ['other device', 'other type', 'too many modes', 'bad modes', 'bad mode', 'retired callback', 'owner replacement']) {
  test('typed thermostat ingestion rejects invalid or superseded input: ' + invalid, async (context) => {
    let flow = await typedThermostat(context);
    let push = flow.pushes[0];
    let state = { deviceId: 'thermostat', mode: 2, coolSetpointC: { value: 25 } };
    if (invalid === 'other device') {
      state.deviceId = 'foreign';
    }
    if (invalid === 'other type') {
      state.deviceId = 'lock';
    }
    if (invalid === 'too many modes') {
      state.availableModes = Array(33).fill(1);
    }
    if (invalid === 'bad modes') {
      state.availableModes = ['heat'];
    }
    if (invalid === 'bad mode') {
      state.mode = 'cool';
    }
    if (invalid === 'owner replacement') {
      flow.client.resources.get('thermostat').device.id.thirdPartyId.id = 'replacement';
    }
    let before = structuredClone(flow.client.resources.get('thermostat').value);
    let run = () => push.options.onData({ thermostatStatus: state }, () => invalid !== 'retired callback');
    if (['other device', 'retired callback'].includes(invalid) === true) {
      await run();
    } else {
      await assert.rejects(run(), /Invalid thermostat push/);
    }
    assert.deepEqual(flow.client.resources.get('thermostat').value, before);
    if (invalid === 'owner replacement') {
      flow.graph.homes[0].devices[0].id.thirdPartyId.id = 'replacement';
      await flow.client.refresh();
      assert.equal(push.disconnect.mock.callCount(), 1, 'ownership changes retire the old receiver even when UUIDs are unchanged');
      assert.equal(await push.options.onData({ thermostatStatus: state }, () => true), false);
    }
  });
}

test('settings discovery reads thermostat status once and skips hot water preferences without hot water', async (context) => {
  let flow = await typedThermostat(context, { discoveryOnly: true });
  let calls = flow.transports[0].command.mock.calls;
  assert.equal(calls.filter((call) => call.arguments[2] === 'GetThermostatStatus').length, 1);
  assert.equal(calls.some((call) => call.arguments[3]?.pageCode?.includes(247)), false);
});
const pushed = (id, name, values) => ({ uuid: { value: id }, category: [category(name, values)] });
const traitValue = (client, id, name, key) =>
  client.resources
    .get(id)
    .traits.find((item) => item.name === name)
    ?.traits.find((item) => item.name === key)?.value;
const flushPush = async () => {
  for (let index = 0; index < 8; index++) {
    await setImmediate();
  }
};

function captureCategory(url, timestamp) {
  return category('cameraStream', {
    cameraStreamLiveViewImage: {
      properties: {
        properties: [
          { name: 'imageUrl', value: { text: url } },
          { name: 'timestampSeconds', value: { number: timestamp } },
        ],
      },
    },
  });
}

for (let overlapping of [false, true]) {
  test('snapshot accepts fresh push before the capture command completes; overlapping=' + overlapping, async (context) => {
    let flow = await cameraSetup(context, { registerPush: pushRegistration });
    let captureReply = undefined;
    flow.transports[0].command.mock.mockImplementation(async (_prefix, _service, method, values) => {
      assert.equal(method, 'UpdateTraits');
      assert.deepEqual(values.request[0].deviceId, { uuid: 'camera', internalId: { source: 'nest-home-assistant-prod' } });
      assert.deepEqual(values.request[0].categories[0].traits, [{ name: 'cameraStreamLiveViewImage', value: { boolean: true } }]);
      return new Promise((resolve) => {
        captureReply = resolve;
      });
    });
    let pending = flow.client.get('camera', 'camera_snapshot');
    await flushPush();
    let firstReply = captureReply;
    let second = overlapping === true ? flow.client.get('camera', 'camera_snapshot') : undefined;
    await flushPush();
    let url = flow.url.replace('/fixture', '/fresh');
    await flow.pushes[0].options.onData({ uuid: { value: 'camera' }, category: [captureCategory(url, 100)] }, () => true);
    firstReply({ status: 0, data: [{}] });
    if (overlapping === true) {
      captureReply({ status: 0, data: [{}] });
    }
    assert.deepEqual(await pending, snapshotJpeg);
    if (second !== undefined) {
      assert.deepEqual(await second, snapshotJpeg);
    }
    assert.equal(
      flow.fetch.mock.calls.every((call) => call.arguments[0] === url),
      true,
    );
  });
}

for (let matching of [true, false]) {
  test('snapshot uses a targeted trait read when capture push is absent; matching device=' + matching, async (context) => {
    let flow = await cameraSetup(context);
    let url = flow.url.replace('/fixture', '/captured');
    let before = structuredClone(flow.client.resources.get('camera'));
    flow.transports[0].command.mock.mockImplementation(async (_prefix, _service, method, values) => {
      if (method === 'UpdateTraits') {
        return { status: 0, data: [{}] };
      }
      assert.equal(method, 'GetTraits');
      assert.deepEqual(values.deviceIds, [{ uuid: 'camera' }]);
      return {
        status: 0,
        data: [{ device: [{ uuid: { value: matching === true ? 'camera' : 'other' }, category: [captureCategory(url, 100)] }] }],
      };
    });
    let pending = flow.client.get('camera', 'camera_snapshot');
    await flushPush();
    context.mock.timers.tick(2000);
    assert.deepEqual(await pending, snapshotJpeg);
    assert.equal(flow.fetch.mock.calls[0].arguments[0], matching === true ? url : flow.url);
    assert.deepEqual(flow.client.resources.get('camera'), before, 'request-local read does not bypass ingestion');
  });
}

test('disconnect retires a snapshot waiting for the capture push without downloading', async (context) => {
  let flow = await cameraSetup(context);
  flow.transports[0].command.mock.mockImplementation(async () => ({ status: 0, data: [{}] }));
  let pending = flow.client.get('camera', 'camera_snapshot');
  let rejected = assert.rejects(pending, /snapshot request failed/);
  await flushPush();
  flow.client.disconnect();
  await rejected;
  await flushPush();
  assert.equal(flow.fetch.mock.callCount(), 0);
});

test('HomeGraph starts push after discovery and uses the same account transport and source pipeline', async (context) => {
  let batches = [];
  let flow = setup(context, { registerPush: pushRegistration, onData: (batch) => batches.push(batch) });
  await flow.client.connect();
  let push = flow.pushes[0];
  assert.equal(flow.pushes.length, 1);
  assert.deepEqual(push.ids, ['thermostat', 'sensor', 'lock']);
  assert.equal(push.options.transport, flow.transports[0]);
  assert.deepEqual(await push.options.register(new AbortController().signal), await pushRegistration());
  await push.options.onData(pushed('thermostat', 'temperatureSetting', { mode: { text: 'heat' } }), () => true);
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'heat');
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'thermostatTemperatureSetpointHighC').number, 24);
  assert.deepEqual([...batches[1].changes[0].fields], ['temperatureSetting.mode']);
  assert.equal(batches[1].changes[0].resourceId, 'thermostat');
  assert.equal(batches[1].source, DATA_SOURCE.HOMEGRAPH);
  let count = batches.length;
  await push.options.onData(pushed('thermostat', 'temperatureSetting', { mode: { text: 'heat' } }), () => true);
  assert.equal(batches.length, count);
  assert.equal(flow.client.resources.get('thermostat').traits[0].attributes.properties[0].name, 'availableThermostatModes');
  assert.equal(JSON.stringify(batches).includes('securityToken'), false);
});

test('production Google Home accounts start their own receiver without registration callbacks', async (context) => {
  let flow = setup(context, { storagePath: '/fixture/private-storage' });
  flow.session.account.type = ACCOUNT_TYPE.GOOGLE_HOME;
  flow.session.account.useHomeGraph = true;
  await flow.client.connect();
  assert.equal(flow.pushes.length, 1);
  assert.equal(flow.pushes[0].options.register, undefined);
  assert.equal(flow.pushes[0].options.account, flow.session.account);
  assert.equal(Object.hasOwn(flow.pushes[0].options, 'storagePath'), false);
  assert.equal(flow.pushes[0].options.transport, flow.transports[0]);
});

test('partial push adds categories and replaces complete trait values without deleting omitted fields', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  await flow.client.connect();
  let push = flow.pushes[0];
  await Promise.all([
    push.options.onData(pushed('sensor', 'temperatureSetting', { ambientAirTemperatureC: { number: 22.5 } }), () => true),
    push.options.onData(
      pushed('thermostat', 'temperatureSetting', { activeThermostatTemperatureSensors: { array: { values: [{ text: 'replacement' }] } } }),
      () => true,
    ),
    push.options.onData(pushed('thermostat', 'temperatureSetting', { optional: { nullValue: 0 } }), () => true),
  ]);
  assert.equal(traitValue(flow.client, 'sensor', 'temperatureSetting', 'ambientAirTemperatureC').number, 22.5);
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'cool');
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'optional').nullValue, 0);
  assert.deepEqual(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'activeThermostatTemperatureSensors').array.values, [
    { text: 'replacement' },
  ]);
  assert.equal(await push.options.onData(pushed('foreign', 'temperatureSetting', { mode: { text: 'heat' } }), () => true), true);
  assert.equal(flow.client.resources.has('foreign'), false);
});

test('push commits during an in-flight poll and its deltas survive reconciliation', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  await flow.client.connect();
  let finish = undefined;
  let entered = Promise.withResolvers();
  flow.traits[0].category.push(category('newPollCategory', { value: { boolean: true } }));
  flow.transports[0].command.mock.mockImplementation(async (_p, _s, method) => {
    if (method === 'GetTraits') {
      entered.resolve();
      return new Promise((resolve) => {
        finish = resolve;
      });
    }
    return { status: 0, data: [flow.graph] };
  });
  let read = flow.client.refresh();
  await entered.promise;
  await flow.pushes[0].options.onData(pushed('thermostat', 'temperatureSetting', { mode: { text: 'heat' } }), () => true);
  await flow.pushes[0].options.onData(pushed('sensor', 'temperatureSetting', { ambientAirTemperatureC: { number: 21 } }), () => true);
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'heat');
  finish({ status: 0, data: [{ device: flow.traits }] });
  await read;
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'heat');
  assert.equal(traitValue(flow.client, 'thermostat', 'newPollCategory', 'value').boolean, true);
  assert.equal(traitValue(flow.client, 'sensor', 'temperatureSetting', 'ambientAirTemperatureC').number, 21);
});

for (let refusal of ['false', 'reject']) {
  test('rejected push commits retain cache and do not block later delivery: ' + refusal, async (context) => {
    let fail = false;
    let flow = setup(context, {
      registerPush: pushRegistration,
      onData: () => {
        if (fail === true) {
          if (refusal === 'reject') {
            throw new Error('private');
          }
          return false;
        }
      },
    });
    await flow.client.connect();
    fail = true;
    await assert.rejects(flow.pushes[0].options.onData(pushed('thermostat', 'temperatureSetting', { mode: { text: 'heat' } }), () => true));
    assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'cool');
    fail = false;
    await flow.pushes[0].options.onData(pushed('thermostat', 'temperatureSetting', { mode: { text: 'heat' } }), () => true);
    assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'heat');
  });
}

test('retiring push during a pending consumer prevents a late cache commit', async (context) => {
  let finish = undefined;
  let entered = Promise.withResolvers();
  let batches = [];
  let flow = setup(context, {
    registerPush: pushRegistration,
    onData: (batch) => {
      batches.push(batch);
      if (batches.length === 2) {
        entered.resolve();
        return new Promise((resolve) => {
          finish = resolve;
        });
      }
    },
  });
  await flow.client.connect();
  let push = flow.pushes[0];
  let pending = push.options.onData(pushed('thermostat', 'temperatureSetting', { mode: { text: 'heat' } }), () => true);
  await entered.promise;
  flow.client.disconnect();
  finish(true);
  assert.equal(await pending, false);
  assert.equal(batches[1].isCurrent(), false);
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'cool');
  assert.equal(push.disconnect.mock.callCount(), 1);
});

test('healthy push slows reconciliation to 30s; receiver failure restores 2s polling', async (context) => {
  let flow = setup(context, { poll: true, registerPush: pushRegistration });
  await flow.client.connect();
  let push = flow.pushes[0];
  let transport = flow.transports[0];
  context.mock.timers.tick(29999);
  await flushPush();
  assert.equal(transport.command.mock.callCount(), 2);
  context.mock.timers.tick(1);
  await flushPush();
  assert.equal(transport.command.mock.callCount(), 4);
  assert.equal(flow.pushes.length, 1);
  push.options.onStatus(false);
  context.mock.timers.tick(2000);
  await flushPush();
  assert.equal(transport.command.mock.callCount(), 6);
  assert.equal(flow.pushes.length, 1, 'MCS owns established reconnects');
  push.options.onStatus(true);
  context.mock.timers.tick(2000);
  await flushPush();
  assert.equal(transport.command.mock.callCount(), 6);
  flow.client.disconnect();
  let calls = transport.command.mock.callCount();
  push.options.onStatus(false);
  push.options.onRefresh(() => true);
  context.mock.timers.tick(60000);
  await flushPush();
  assert.equal(transport.command.mock.callCount(), calls);
});

test('push reconfigures for discovery and rejects callbacks from removed subscriptions', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  await flow.client.connect();
  let old = flow.pushes[0];
  flow.graph.homes[0].devices = [device('sensor', 'SENSOR')];
  flow.traits = [flow.traits[1]];
  await flow.client.refresh();
  assert.equal(flow.pushes.length, 2);
  assert.equal(old.disconnect.mock.callCount(), 1);
  assert.deepEqual(flow.pushes[1].ids, ['sensor']);
  assert.equal(flow.pushes[1].options.enrollmentState, old.options.enrollmentState);
  assert.equal(await old.options.onData(pushed('thermostat', 'temperatureSetting', { mode: { text: 'heat' } }), () => true), false);
  assert.equal(flow.client.resources.has('thermostat'), false);
  flow.graph.homes[0].devices = [];
  flow.traits = [];
  await flow.client.refresh();
  assert.equal(flow.pushes[1].disconnect.mock.callCount(), 1);
  assert.equal(flow.pushes.length, 2);
});

test('token replacement retires the old push source and registers the current account', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  await flow.client.connect();
  let old = flow.pushes[0];
  flow.session.account.oauth2 = 'replacement';
  assert.equal(await old.options.onData(pushed('thermostat', 'temperatureSetting', { mode: { text: 'heat' } }), () => true), false);
  await flow.client.refresh();
  assert.equal(flow.pushes.length, 2);
  assert.equal(old.disconnect.mock.callCount(), 1);
  assert.equal(flow.pushes[1].options.enrollmentState, old.options.enrollmentState);
});

test('session refresh retains enrollment while explicit disconnect and logout retire it', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  await flow.client.connect();
  let first = flow.pushes[0];
  let enrollment = first.options.enrollmentState;
  assert.equal(enrollment.uuid, 'account');
  flow.session.emit('disconnect', true);
  flow.session.account.oauth2 = 'replacement';
  flow.session.emit('authorised');
  await flushPush();
  assert.equal(flow.pushes.length, 2);
  assert.equal(flow.pushes[1].options.enrollmentState, enrollment);
  assert.equal(first.disconnect.mock.callCount(), 1);
  assert.equal(await first.options.onData(pushed('thermostat', 'temperatureSetting', { mode: { text: 'heat' } }), () => true), false);
  flow.client.disconnect();
  await flow.client.connect();
  assert.notEqual(flow.pushes.at(-1).options.enrollmentState, enrollment);
  let previous = flow.pushes.at(-1).options.enrollmentState;
  flow.session.emit('disconnect', false);
  flow.session.emit('authorised');
  await flushPush();
  assert.notEqual(flow.pushes.at(-1).options.enrollmentState, previous);
});

test('initial push failure preserves polling without creating a second retry owner', async (context) => {
  let logs = [];
  let flow = setup(context, { poll: true, registerPush: pushRegistration, log: { debug: (text) => logs.push(text) } });
  let create = pushRuntime.create;
  pushRuntime.create = (options) => {
    let push = create(options);
    if (flow.pushes.length === 1) {
      push.connect.mock.mockImplementation(async () => {
        options.onStatus(false);
        throw new Error('PRIVATE-CREDENTIAL');
      });
    }
    return push;
  };
  assert.equal(await flow.client.connect(), true);
  assert.equal(flow.client.resources.size, 3);
  context.mock.timers.tick(2000);
  await flushPush();
  assert.equal(flow.pushes.length, 1, 'fallback reads must not retry registration early');
  context.mock.timers.tick(3000);
  await flushPush();
  assert.equal(flow.pushes.length, 1, 'the receiver owns registration retries');
  assert.equal(flow.pushes[0].connect.mock.callCount(), 1);
  assert.match(logs.join('\n'), /polling retained/);
  assert.doesNotMatch(logs.join('\n'), /PRIVATE-CREDENTIAL/);
});

test('invalidation coalesces with an in-flight refresh and failure remains diagnostic only', async (context) => {
  let logs = [];
  let flow = setup(context, { registerPush: pushRegistration, log: { debug: (text) => logs.push(text) } });
  await flow.client.connect();
  let push = flow.pushes[0];
  let read = context.mock.method(flow.client, 'refresh', async () => {
    throw new Error('PRIVATE');
  });
  push.options.onRefresh(() => false);
  assert.equal(read.mock.callCount(), 0);
  push.options.onRefresh(() => true);
  context.mock.timers.tick(250);
  await flushPush();
  assert.equal(read.mock.callCount(), 1);
  assert.equal(
    logs.some((text) => /push reconciliation failed/.test(text)),
    true,
  );
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE/);
});

for (let categories of [
  undefined,
  {},
  Array(129).fill({}),
  [{ name: '' }],
  [{ name: 'x', traits: {} }],
  [{ name: 'x', traits: [{ name: '' }] }],
  [{ name: 'x', traits: [{ name: 'x' }] }],
]) {
  test('malformed push state cannot change the cache: ' + JSON.stringify(categories)?.slice(0, 50), async (context) => {
    let flow = setup(context, { registerPush: pushRegistration });
    await flow.client.connect();
    let before = structuredClone(flow.client.resources.get('sensor'));
    await assert.rejects(flow.pushes[0].options.onData({ uuid: { value: 'sensor' }, category: categories }, () => true));
    assert.deepEqual(flow.client.resources.get('sensor'), before);
  });
}

test('merged category and trait limits remain bounded across partial pushes', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  await flow.client.connect();
  let push = flow.pushes[0];
  let resource = flow.client.resources.get('sensor');
  resource.traits = Array.from({ length: 128 }, (_, index) => ({ name: 'category' + index, traits: [] }));
  resource.value.traits = resource.traits;
  await assert.rejects(
    push.options.onData(pushed('sensor', 'extra', {}), () => true),
    /category limit/,
  );
  resource.traits = [
    { name: 'x', traits: Array.from({ length: 1024 }, (_, index) => ({ name: 'trait' + index, value: { number: index } })) },
  ];
  resource.value.traits = resource.traits;
  await assert.rejects(
    push.options.onData(pushed('sensor', 'x', { extra: { boolean: true } }), () => true),
    /trait limit/,
  );
});

test('replayed older camera image references cannot replace the current snapshot URL', async (context) => {
  let flow = await cameraSetup(context, { registerPush: pushRegistration });
  let resource = flow.client.resources.get('camera');
  resource.traits[0].traits[0].value.properties.properties.push({ name: 'timestampSeconds', value: { number: 100 } });
  let image = (seconds, url) =>
    pushed('camera', 'cameraStream', {
      cameraStreamLiveViewImage: {
        properties: {
          properties: [
            { name: 'imageUrl', value: { text: url } },
            { name: 'timestampSeconds', value: { number: seconds } },
          ],
        },
      },
    });
  await flow.pushes[0].options.onData(image(90, 'https://old.invalid'), () => true);
  let current = traitValue(flow.client, 'camera', 'cameraStream', 'cameraStreamLiveViewImage');
  assert.equal(current.properties.properties[0].value.text, flow.url);
  await flow.pushes[0].options.onData(image(110, 'https://new.invalid'), () => true);
  current = traitValue(flow.client, 'camera', 'cameraStream', 'cameraStreamLiveViewImage');
  assert.equal(current.properties.properties[0].value.text, 'https://new.invalid');
});

test('pending push startup coalesces across refreshes and cannot survive disconnect', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  let finish = undefined;
  let create = pushRuntime.create;
  pushRuntime.create = (options) => {
    let push = create(options);
    push.connect.mock.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    return push;
  };
  let start = flow.client.connect();
  await flushPush();
  let refresh = flow.client.refresh();
  await flushPush();
  assert.equal(flow.pushes.length, 1);
  flow.client.disconnect();
  finish();
  assert.equal(await start, false);
  await refresh;
  assert.equal(flow.pushes[0].disconnect.mock.callCount(), 1);
});

test('a queued commit recovers when the preceding consumer rejects', async (context) => {
  let entered = Promise.withResolvers();
  let finish = undefined;
  let calls = 0;
  let flow = setup(context, {
    registerPush: pushRegistration,
    onData: async () => {
      if (++calls === 2) {
        entered.resolve();
        await new Promise((resolve) => {
          finish = resolve;
        });
        throw new Error('consumer refused');
      }
    },
  });
  await flow.client.connect();
  let push = flow.pushes[0];
  let first = push.options.onData(pushed('thermostat', 'temperatureSetting', { mode: { text: 'heat' } }), () => true);
  let rejected = assert.rejects(first, /consumer refused/);
  await entered.promise;
  let second = push.options.onData(pushed('sensor', 'temperatureSetting', { ambientAirTemperatureC: { number: 21 } }), () => true);
  finish();
  await rejected;
  assert.equal(await second, true);
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'cool');
  assert.equal(traitValue(flow.client, 'sensor', 'temperatureSetting', 'ambientAirTemperatureC').number, 21);
});

test('HomeGraph keeps a home and device with the same native ID distinct across pushes, polls and removals', async (context) => {
  let batches = [];
  let flow = setup(context, { registerPush: pushRegistration, onData: (batch) => batches.push(batch) });
  let home = flow.graph.homes[0];
  home.uuid = 'thermostat';
  await flow.client.connect();
  let shared = batches[0].changes.filter((change) => change.resourceId === home.uuid);
  assert.deepEqual(shared.map((change) => change.kind), ['STRUCTURE', 'DEVICE']);
  assert.equal(shared[0].home.values.homegraph_home_uuid, getResourceKey('account', DATA_SOURCE.HOMEGRAPH, home.uuid, 'STRUCTURE'));
  assert.equal(shared[1].value.structureId, home.uuid);

  await flow.pushes[0].options.onData(pushed('thermostat', 'temperatureSetting', { mode: { text: 'heat' } }), () => true);
  assert.equal(batches[1].discoveryComplete, false);
  assert.equal(batches[1].changes.length, 1);
  assert.equal(batches[1].changes[0].kind, 'DEVICE');
  assert.equal(batches[1].changes[0].resourceId, home.uuid);
  assert.deepEqual(batches[1].changes[0].value, { 'temperatureSetting.mode': { text: 'heat' } });

  home.name = 'Renamed';
  home.devices.shift();
  flow.traits.shift();
  await flow.client.refresh();
  assert.equal(batches[2].changes.length, 2);
  assert.equal(batches[2].changes[0].kind, 'STRUCTURE');
  assert.equal(batches[2].changes[0].home.name, 'Renamed');
  assert.deepEqual(batches[2].changes[1], { resourceId: home.uuid, kind: 'DEVICE', remove: true, notify: true });
  assert.equal(flow.client.homes.has(home.uuid), true);
  assert.equal(flow.client.resources.has(home.uuid), false);

  flow.graph.homes = [];
  await flow.client.refresh();
  assert.deepEqual(batches[3].changes[0], { resourceId: home.uuid, kind: 'STRUCTURE', remove: true, notify: true });
});

test('full polling reads produce named trait deltas and ignore array reordering', async (context) => {
  let batches = [];
  let flow = setup(context, { onData: (batch) => batches.push(batch) });
  await flow.client.connect();
  let first = batches[0].changes.find((change) => change.resourceId === 'thermostat');
  assert.deepEqual(first.value['temperatureSetting.mode'], { text: 'cool' });
  assert.deepEqual(first.value['fanSettings.fanTimerEndTimestampSec'], { number: 0 });
  assert.equal(first.value['attributes.temperatureSetting.availableThermostatModes'] !== undefined, true);
  flow.traits[0].category[0].traits[0].value = { text: 'heat' };
  await flow.client.refresh();
  let delta = batches[1].changes[0];
  assert.deepEqual([...delta.fields], ['temperatureSetting.mode']);
  assert.deepEqual(delta.value, { 'temperatureSetting.mode': { text: 'heat' } });
  assert.equal(flow.client.resources.get('thermostat').traits.length, 2);
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'thermostatTemperatureSetpointHighC').number, 24);
  flow.traits[0].category.reverse();
  flow.traits[0].category.forEach((entry) => entry.traits.reverse());
  await flow.client.refresh();
  assert.equal(batches.length, 2);
  // Removed buckets are explicitly cleared once; unchanged siblings are omitted.
  flow.traits[0].category = [category('fanSettings', { fanTimerEndTimestampSec: { number: 0 } })];
  await flow.client.refresh();
  let removed = batches[2].changes[0];
  assert.equal(removed.fields.has('temperatureSetting.mode'), true);
  assert.equal(Object.hasOwn(removed.value, 'temperatureSetting.mode'), true);
  assert.equal(removed.value['temperatureSetting.mode'], undefined);
  assert.equal(removed.fields.has('fanSettings.fanTimerEndTimestampSec'), false);
  await flow.client.refresh();
  assert.equal(batches.length, 3);
});

for (let error of ['function_not_supported', 'other_failure']) {
  test('error-only reads preserve state and reconcile recovery: ' + error, async (context) => {
    let batches = [];
    let flow = setup(context, { onData: (batch) => batches.push(batch) });
    await flow.client.connect();
    flow.traits[0].category = [category('deviceStatus', { error: { text: error } })];
    flow.traits[1].category = [category('temperatureSetting', { ambientAirTemperatureC: { number: 21.5 } })];
    await flow.client.refresh();
    let failed = batches[1].changes.find((change) => change.resourceId === 'thermostat');
    assert.deepEqual(failed.value, { 'deviceStatus.error': { text: error } });
    assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'cool');
    assert.equal(traitValue(flow.client, 'thermostat', 'fanSettings', 'fanTimerEndTimestampSec').number, 0);
    assert.equal(traitValue(flow.client, 'sensor', 'temperatureSetting', 'ambientAirTemperatureC').number, 21.5);
    await flow.client.refresh();
    assert.equal(batches.length, 2, 'repeated failures must not emit unchanged state');
    flow.traits[0].category = [category('fanSettings', { fanTimerEndTimestampSec: { number: 0 } })];
    await flow.client.refresh();
    let recovered = batches[2].changes[0];
    assert.equal(recovered.fields.has('deviceStatus.error'), true);
    assert.equal(recovered.value['deviceStatus.error'], undefined);
    assert.equal(recovered.fields.has('temperatureSetting.mode'), true, 'successful reads still remove absent traits');
    assert.equal(recovered.fields.has('fanSettings.fanTimerEndTimestampSec'), false);
    assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode'), undefined);
  });
}

for (let value of [{ text: '' }, { nullValue: 0 }]) {
  test('cleared device errors do not prevent full reconciliation: ' + JSON.stringify(value), async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    flow.traits[0].category = [category('deviceStatus', { error: value })];
    await flow.client.refresh();
    assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode'), undefined);
  });
}

for (let [name, categories] of [
  ['challenge', [category('deviceStatus', { challenge: { text: 'function_not_supported' } })]],
  ['status data', [category('deviceStatus', { error: { text: 'function_not_supported' }, online: { boolean: false } })]],
  [
    'device data',
    [
      category('deviceStatus', { error: { text: 'function_not_supported' } }),
      category('temperatureSetting', { ambientAirTemperatureC: { number: 21.5 } }),
    ],
  ],
]) {
  test('error-only exception does not apply to ' + name, async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    flow.traits[0].category = categories;
    await flow.client.refresh();
    assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode'), undefined);
  });
}

test('failed reads cannot inherit cached traits from a replaced device identity', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  flow.graph.homes[0].devices[0].id.thirdPartyId.id = 'replacement-provider';
  flow.traits[0].category = [category('deviceStatus', { error: { text: 'function_not_supported' } })];
  await flow.client.refresh();
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode'), undefined);
  assert.equal(traitValue(flow.client, 'thermostat', 'deviceStatus', 'error').text, 'function_not_supported');
});

for (let initialDetails of [false, true]) {
  test('unspecified online details do not oscillate between push and polling; initial=' + initialDetails, async (context) => {
    let batches = [];
    let flow = setup(context, { registerPush: pushRegistration, onData: (batch) => batches.push(batch) });
    let status = { online: { boolean: true } };
    if (initialDetails === true) {
      status.onlineStateDetails = { text: 'stateUnspecified' };
    }
    flow.traits[1].category = [category('deviceStatus', status)];
    await flow.client.connect();
    let first = batches[0].changes.find((change) => change.resourceId === 'sensor');
    assert.equal(first.fields.has('deviceStatus.onlineStateDetails'), false);
    await flow.pushes[0].options.onData(pushed('sensor', 'deviceStatus', { onlineStateDetails: { text: 'stateUnspecified' } }), () => true);
    flow.traits[1].category = [category('deviceStatus', { online: { boolean: true } })];
    await flow.client.refresh();
    assert.equal(batches.length, 1, 'default detail acquisition/removal must not produce changes');
    await flow.pushes[0].options.onData(
      pushed('sensor', 'deviceStatus', { online: { boolean: false }, onlineStateDetails: { text: 'fixtureOfflineReason' } }),
      () => true,
    );
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[1].changes[0].value, {
      'deviceStatus.online': { boolean: false },
      'deviceStatus.onlineStateDetails': { text: 'fixtureOfflineReason' },
    });
    await flow.pushes[0].options.onData(
      pushed('sensor', 'deviceStatus', { online: { boolean: true }, onlineStateDetails: { text: 'stateUnspecified' } }),
      () => true,
    );
    assert.deepEqual(batches[2].changes[0].value, {
      'deviceStatus.online': { boolean: true },
      'deviceStatus.onlineStateDetails': undefined,
    });
    await flow.client.refresh();
    assert.equal(batches.length, 3, 'clearing a real reason is delivered once');
  });
}

test('rejected polling deltas are retried against the last accepted trait state', async (context) => {
  let batches = [];
  let reject = false;
  let flow = setup(context, {
    onData: (batch) => {
      batches.push(batch);
      return reject === false;
    },
  });
  await flow.client.connect();
  flow.traits[0].category[0].traits[0].value = { text: 'off' };
  reject = true;
  await assert.rejects(flow.client.refresh());
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'cool');
  reject = false;
  await flow.client.refresh();
  assert.deepEqual(batches[2].changes[0].value, batches[1].changes[0].value);
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'off');
});

test('HomeGraph attributes are independent buckets and property order does not produce deltas', async (context) => {
  let batches = [];
  let flow = setup(context, { onData: (batch) => batches.push(batch) });
  let properties = flow.traits[0].category[0].attributes.properties;
  properties.push({ name: 'supported', value: { boolean: true } }, { name: 'level', value: { number: 3 } });
  await flow.client.connect();
  let initial = batches[0].changes.find((change) => change.resourceId === 'thermostat');
  assert.deepEqual(initial.value['attributes.temperatureSetting.supported'], { boolean: true });
  assert.deepEqual(initial.value['attributes.temperatureSetting.level'], { number: 3 });
  assert.equal(Object.hasOwn(initial.value, 'attributes.temperatureSetting'), false);
  properties.reverse();
  await flow.client.refresh();
  assert.equal(batches.length, 1);
  properties.find((property) => property.name === 'level').value.number = 4;
  await flow.client.refresh();
  assert.deepEqual(batches[1].changes[0].value, { 'attributes.temperatureSetting.level': { number: 4 } });
  assert.deepEqual([...batches[1].changes[0].fields], ['attributes.temperatureSetting.level']);
  assert.equal(flow.client.resources.get('thermostat').traits[0].attributes.properties.length, 3);
  properties.splice(
    properties.findIndex((property) => property.name === 'level'),
    1,
  );
  await flow.client.refresh();
  assert.equal(Object.hasOwn(batches[2].changes[0].value, 'attributes.temperatureSetting.level'), true);
  assert.equal(batches[2].changes[0].value['attributes.temperatureSetting.level'], undefined);
});

for (let [id, values] of [
  ['thermostat', { hvac_mode: 'heat' }],
  ['sensor', { active_sensor: true }],
  ['lock', { bolt_lock: false }],
]) {
  test('unchanged polling preserves a pending command and its routing records: ' + id, async (context) => {
    let batches = [];
    let flow = setup(context, { onData: (batch) => batches.push(batch) });
    await flow.client.connect();
    let transport = flow.transports[0];
    let original = transport.command;
    let reply = Promise.withResolvers();
    transport.command = (...args) => (['GetHomeGraph', 'GetTraits'].includes(args[2]) === true ? original(...args) : reply.promise);
    let before = new Map(flow.client.resources);
    let pending = flow.client.set(id, values);
    await flow.client.refresh();
    assert.equal(batches.length, 1);
    for (let [uuid, resource] of before) {
      assert.equal(flow.client.resources.get(uuid), resource);
    }
    reply.resolve({ status: 0, data: [{}] });
    await pending;
  });
}

test('polling still invalidates a command when its provider identity changes', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  let transport = flow.transports[0];
  let original = transport.command;
  let reply = Promise.withResolvers();
  transport.command = (...args) => (['GetHomeGraph', 'GetTraits'].includes(args[2]) === true ? original(...args) : reply.promise);
  let pending = flow.client.set('thermostat', { hvac_mode: 'heat' });
  let rejected = assert.rejects(pending, AggregateError);
  flow.graph.homes[0].devices[0].id.thirdPartyId.id = 'replacement-provider-device';
  await flow.client.refresh();
  reply.resolve({ status: 0, data: [{}] });
  await rejected;
});

test('push compares only its device and retains untouched categories without mutating accepted state', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  await flow.client.connect();
  let before = flow.client.resources.get('thermostat');
  let original = structuredClone(before);
  let unrelated = flow.client.resources.get('lock');
  let unrelatedValue = unrelated.value;
  let reads = 0;
  Object.defineProperty(unrelated, 'value', {
    get() {
      reads++;
      return unrelatedValue;
    },
    configurable: true,
  });
  let state = pushed('thermostat', 'temperatureSetting', { mode: { text: 'heat' } });
  await flow.pushes[0].options.onData(state, () => true);
  assert.equal(reads, 0, 'a thermostat push must not flatten or compare lock buckets');
  let after = flow.client.resources.get('thermostat');
  assert.notEqual(after.traits[0], before.traits[0]);
  assert.equal(after.traits[1], before.traits[1], 'untouched fan category is retained');
  assert.equal(after.traits[0].traits[1], before.traits[0].traits[1], 'untouched setpoint is retained');
  assert.deepEqual(before, original, 'the previously accepted resource was not mutated');
  state.category[0].traits[0].value.text = 'off';
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'heat');
});

test('HomeGraph home notifications resolve configured home identity through the shared System contract', async (context) => {
  let batches = [];
  let flow = setup(context, { onData: (batch) => batches.push(batch) });
  flow.graph.homes[0].traits = [
    { name: 'home.platform.traits.AreaPresenceStateTrait', fields: { presenceState: { stringValue: 'PRESENCE_STATE_OCCUPIED' } } },
  ];
  await flow.client.connect();
  let home = batches[0].changes.find((change) => change.kind === 'STRUCTURE');
  assert.deepEqual(home.home, {
    name: 'Fixture',
    values: { homegraph_home_uuid: getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'home', 'STRUCTURE') },
  });
  flow.graph.homes[0].traits[0].fields.presenceState.stringValue = 'PRESENCE_STATE_VACANT';
  await flow.client.refresh();
  assert.equal(batches[1].changes.length, 1);
  assert.deepEqual([...batches[1].changes[0].fields], ['home']);
  assert.equal(batches[1].changes[0].value.home.traits[0].fields.presenceState.stringValue, 'PRESENCE_STATE_VACANT');
});

function sensorPreferences(context, response, options) {
  let flow = setup(context, options);
  flow.graph.homes[0].devices[1].hardware = { manufacturer: 'NEST', model: 'Nest Temperature Sensor' };
  let create = runtime.create;
  runtime.create = (options) => {
    let transport = create(options);
    let original = transport.command;
    transport.command = context.mock.fn((...args) => (args[2] === 'GetUserPreferences' ? response(...args) : original(...args)));
    return transport;
  };
  return flow;
}

for (let itemId of [238, 1360]) {
  for (let [label, serialSeparator, modelSeparator] of [
    ['Serial no.', ':', ':'],
    ['Serial number', '：', '：'],
    ['Serial Number', '：', ':'],
    ['Serial no.', ' : ', ' ： '],
  ]) {
    test('technical identity punctuation: ' + JSON.stringify([itemId, label, serialSeparator, modelSeparator]), async (context) => {
      let flow = sensorPreferences(context, async () => ({
        status: 0,
        data: [
          {
            item: {
              itemRef: { id: itemId },
              subtitle: 'Model' + modelSeparator + ' NEST_PROTECT_2_LINE.9<br/>' + label + serialSeparator + ' protectfixture123 ',
            },
          },
        ],
      }));
      await flow.client.connect();
      await flushPush();
      assert.deepEqual(flow.client.resources.get('sensor').value.technicalInformation, {
        serialNumber: 'PROTECTFIXTURE123',
        model: 'NEST_PROTECT_2_LINE.9',
      });
    });
  }
}

test('sensor technical identity is read once, published without opaque settings, and scoped to its provider', async (context) => {
  let reads = [];
  let flow = sensorPreferences(context, async (...args) => {
    reads.push(args);
    return {
      status: 0,
      data: [
        {
          item: {
            subitems: [
              {
                itemRef: { id: 238 },
                subtitle: 'Device ID: hidden<br/>Serial no.: 22AATEST123<br/>Battery state: High',
                appLink: 'private-settings-link',
              },
            ],
          },
        },
      ],
    };
  });
  await flow.client.connect();
  await flushPush();
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0][3], {
    structureId: 'home',
    pageCode: [172],
    uuid: { value: 'sensor' },
    clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT,
  });
  assert.deepEqual(flow.client.resources.get('sensor').value.technicalInformation, { serialNumber: '22AATEST123' });
  assert.equal(JSON.stringify(flow.client.resources.get('sensor').value).includes('private-settings-link'), false);
  await flow.client.refresh();
  await flushPush();
  assert.equal(reads.length, 1);
  flow.graph.homes[0].devices[1].id.thirdPartyId.id = 'replacement-provider';
  await flow.client.refresh();
  await flushPush();
  assert.equal(reads.length, 2);
});

test('identity failures report only device type, page and numeric status for each preference read', async (context) => {
  let debug = context.mock.fn();
  let flow = sensorPreferences(
    context,
    async (prefix, service, method, request) => ({
      status: request.pageCode[0] === 172 ? 3 : 5,
      message: 'private-backend-token',
    }),
    { log: { debug } },
  );
  flow.graph.homes[0].devices[0].hardware = { model: 'Nest Learning Thermostat (3rd gen)' };
  await flow.client.connect();
  await flushPush();
  await flow.client.refresh();
  await flushPush();
  assert.deepEqual(debug.mock.calls.map((call) => format(...call.arguments)).sort(), [
    'HomeGraph technical information unavailable for TemperatureSensor (page 172, gRPC status 3); retrying later',
    'HomeGraph technical information unavailable for Thermostat (page 18, gRPC status 5); retrying later',
  ]);
});

test('identity failures without a gRPC status keep transport details private', async (context) => {
  let debug = context.mock.fn();
  let flow = sensorPreferences(
    context,
    async () => {
      throw new Error('private-transport-token');
    },
    { log: { debug } },
  );
  await flow.client.connect();
  await flushPush();
  assert.deepEqual(
    debug.mock.calls.map((call) => format(...call.arguments)),
    ['HomeGraph technical information unavailable for TemperatureSensor (page 172, gRPC status unknown); retrying later'],
  );
});

test('technical information failures back off independently while normal discovery continues', async (context) => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  let reads = 0;
  let flow = sensorPreferences(context, async () => {
    reads++;
    return reads === 1
      ? { status: 7, message: 'private backend' }
      : { status: 0, data: [{ item: { itemRef: { id: 1360 }, subtitle: 'Serial number: 22AARETRY123' } }] };
  });
  await flow.client.connect();
  await flushPush();
  assert.equal(flow.client.resources.size, 3);
  assert.equal(flow.client.resources.get('sensor').value.technicalInformation, undefined);
  await flow.client.refresh();
  await flushPush();
  assert.equal(reads, 1);
  now += 60000;
  context.mock.timers.tick(60000);
  await flow.client.refresh();
  await flushPush();
  assert.equal(reads, 2);
  assert.equal(flow.client.resources.get('sensor').value.technicalInformation.serialNumber, '22AARETRY123');
});

for (let item of [
  undefined,
  {},
  { itemRef: { id: 238 }, subtitle: 'No serial information' },
  { itemRef: { id: 238 }, subtitle: 'Serial Number： https://private.invalid/serial' },
  { itemRef: { id: 238 }, subtitle: 'Serial Number： ＰＲＯＴＥＣＴ１２３' },
  { itemRef: { id: 999 }, subtitle: 'Serial no.: WRONG' },
  { itemRef: { id: 238, associatedId: { value: 'foreign-device' } }, subtitle: 'Serial no.: WRONG' },
  { itemRef: { id: 238 }, subtitle: 'x'.repeat(65537) },
  { subitems: Array.from({ length: 4097 }, () => ({})) },
]) {
  test(
    'unrecognised sensor preferences leave identity unknown without blocking discovery: ' + String(JSON.stringify(item)).slice(0, 70),
    async (context) => {
      let flow = sensorPreferences(context, async () => ({ status: 0, data: [{ item }] }));
      await flow.client.connect();
      await flushPush();
      assert.equal(flow.client.resources.size, 3);
      assert.equal(flow.client.resources.get('sensor').value.technicalInformation, undefined);
    },
  );
}

test('retired technical-information requests cannot commit sensor identities', async (context) => {
  let reply = Promise.withResolvers();
  let flow = sensorPreferences(context, () => reply.promise);
  let pending = flow.client.connect();
  await flushPush();
  flow.client.disconnect();
  reply.resolve({ status: 0, data: [{ item: { itemRef: { id: 238 }, subtitle: 'Serial no.: 22AALATE123' } }] });
  assert.equal(await pending, false);
  await flushPush();
  assert.equal(flow.client.resources.size, 0);
});

test('removed sensors discard technical-info retry bookkeeping before a later rediscovery', async (context) => {
  let reads = 0;
  let flow = sensorPreferences(context, async () => {
    reads++;
    return { status: 7 };
  });
  await flow.client.connect();
  await flushPush();
  let sensor = flow.graph.homes[0].devices.splice(1, 1)[0];
  let state = flow.traits.splice(1, 1)[0];
  await flow.client.refresh();
  await flushPush();
  flow.graph.homes[0].devices.push(sensor);
  flow.traits.push(state);
  await flow.client.refresh();
  await flushPush();
  assert.equal(reads, 2);
});

test('thermostat discovery reads page 18 physical identity and caches only the serial', async (context) => {
  let reads = [];
  let flow = sensorPreferences(context, async (...args) => {
    reads.push(args[3]);
    return {
      status: 0,
      data: [
        {
          item: {
            itemRef: { associatedId: { value: args[3].uuid.value } },
            subitems: [
              {
                itemRef: { id: 238 },
                subtitle: 'Model: Nest Thermostat E<br/>Serial no.: THERMO123<br/>Battery voltage: 3.91 V<br/>IP: private',
              },
            ],
          },
        },
      ],
    };
  });
  flow.graph.homes[0].devices[0].hardware = { manufacturer: 'NEST', model: 'Nest Thermostat E' };
  delete flow.graph.homes[0].devices[1].hardware;
  await flow.client.connect();
  await flushPush();
  assert.deepEqual(
    reads,
    [18].map((page) => ({
      structureId: 'home',
      pageCode: [page],
      uuid: { value: 'thermostat' },
      clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT,
    })),
  );
  assert.deepEqual(flow.client.resources.get('thermostat').value.technicalInformation, { serialNumber: 'THERMO123' });
  await flow.client.refresh();
  await flushPush();
  assert.equal(reads.length, 1);
});

for (let heading of [false, true]) {
  test('thermostat page 18 retains a wireless Heat Link identity without another resource: heading=' + heading, async (context) => {
    let reads = 0;
    let flow = sensorPreferences(context, async () => {
      reads++;
      return {
        status: 0,
        data: [
          {
            item: {
              itemRef: { associatedId: { value: 'thermostat' } },
              subitems: [
                {
                  subitems: [
                    { itemRef: { id: 238 }, subtitle: 'Model: NEST_THERMOSTAT_3_DISPLAY_WITH_HEAT_LINK.7<br/>Serial no.: THERMO123' },
                    ...(heading === true ? [{ name: 'Heat Link' }] : []),
                    {
                      subtitle:
                        'Connection: Wired and wireless<br/>Model: Amber-2.5<br/>Serial no.: HEATLINK123<br/>Software version: 2.1.2-1',
                      appLink: 'googlehome://settings?token=PRIVATE',
                    },
                  ],
                },
              ],
            },
          },
        ],
      };
    });
    flow.graph.homes[0].devices[0].hardware = { model: 'Nest Learning Thermostat (3rd gen)', softwareVersion: '6.5-14' };
    delete flow.graph.homes[0].devices[1].hardware;
    await flow.client.connect();
    let resource = flow.client.resources.get('thermostat');
    assert.deepEqual(resource.value.technicalInformation, {
      serialNumber: 'THERMO123',
      model: 'NEST_THERMOSTAT_3_DISPLAY_WITH_HEAT_LINK.7',
    });
    assert.deepEqual(resource.value.heatLinkInformation, { serialNumber: 'HEATLINK123', model: 'Amber-2.5', softwareVersion: '2.1.2-1' });
    assert.equal(flow.client.resources.size, 3, 'Heat Link identity remains attached to the actual thermostat resource');
    assert.equal(JSON.stringify(resource.value).includes('PRIVATE'), false);
    assert.equal(JSON.stringify(resource.value).includes('Connection:'), false);
    await flow.client.refresh();
    assert.equal(reads, 1, 'ordinary reconciliation reuses accepted identity without more preference probes');
    assert.equal(flow.client.resources.get('thermostat').value.heatLinkInformation.serialNumber, 'HEATLINK123');
    // A replacement device cannot inherit the previous physical Heat Link.
    flow.graph.homes[0].devices[0].id.thirdPartyId.id = 'replacement';
    await flow.client.refresh();
    assert.equal(reads, 2);
  });
}

for (let invalid of [
  'wired only',
  'missing serial',
  'same serial',
  'other model',
  'other device',
  'foreign page',
  'foreign technical item',
  'referenced sibling',
  'foreign sibling',
  'unrelated subtitle',
  'oversized subtitle',
  'nested block',
  'separate section',
  'missing thermostat serial',
]) {
  test('thermostat discovery rejects an unverified paired Heat Link: ' + invalid, async (context) => {
    let info = { itemRef: { id: 238 }, subtitle: 'Model: NEST_THERMOSTAT_3_DISPLAY_WITH_HEAT_LINK.7<br/>Serial no.: THERMO123' };
    let link = {
      subtitle: 'Connection: Wired and wireless<br/>Model: Amber-2.5<br/>Serial no.: HEATLINK123<br/>Software version: 2.1.2-1',
    };
    let item = { itemRef: { associatedId: { value: 'thermostat' } }, subitems: [info, { name: 'Heat Link' }, link] };
    if (invalid === 'wired only') {
      link.subtitle = 'Connection: Wired<br/>Model: <br/>Serial no.: <br/>Software version: ';
    }
    if (invalid === 'missing serial') {
      link.subtitle = link.subtitle.replace('HEATLINK123', '');
    }
    if (invalid === 'same serial') {
      link.subtitle = link.subtitle.replace('HEATLINK123', 'THERMO123');
    }
    if (invalid === 'other model') {
      info.subtitle = info.subtitle.replace('WITH_HEAT_LINK', 'US');
    }
    if (invalid === 'foreign page') {
      item.itemRef.associatedId.value = 'foreign-device';
    }
    if (invalid === 'foreign technical item') {
      info.itemRef.associatedId = { value: 'foreign-device' };
    }
    if (invalid === 'referenced sibling') {
      link.itemRef = { id: 1360 };
    }
    if (invalid === 'foreign sibling') {
      link.itemRef = { associatedId: { value: 'foreign-device' } };
    }
    if (invalid === 'unrelated subtitle') {
      item.subitems.splice(2, 0, { subtitle: 'Serial no.: UNRELATED123' });
    }
    if (invalid === 'oversized subtitle') {
      link.subtitle += 'x'.repeat(65536);
    }
    if (invalid === 'nested block') {
      item.subitems[2] = { subitems: [link] };
    }
    if (invalid === 'separate section') {
      item.subitems = [{ subitems: [info] }, { subitems: [link] }];
    }
    if (invalid === 'missing thermostat serial') {
      info.subtitle = info.subtitle.replace('THERMO123', '');
    }
    let flow = sensorPreferences(context, async () => ({ status: 0, data: [{ item }] }));
    // The same text on a non-thermostat settings page is not a paired identity.
    let target = invalid === 'other device' ? 'sensor' : 'thermostat';
    if (target === 'thermostat') {
      flow.graph.homes[0].devices[0].hardware = { model: 'Nest Learning Thermostat (3rd gen)' };
      delete flow.graph.homes[0].devices[1].hardware;
    } else {
      item.itemRef.associatedId.value = 'sensor';
    }
    await flow.client.connect();
    assert.equal(flow.client.resources.get(target).value.heatLinkInformation, undefined);
  });
}

test('Protect discovery reads page 25 serial and technical model without exposing settings', async (context) => {
  let reads = [];
  let flow = sensorPreferences(context, async (...args) => {
    reads.push(args[3]);
    return {
      status: 0,
      data: [
        {
          item: {
            itemRef: { id: 238, associatedId: { value: 'protect' } },
            subtitle: 'Model: NEST_PROTECT_2_LINE.9<br/>Serial no.: 06PROTECTTEST<br/>IP: private-address',
          },
        },
      ],
    };
  });
  delete flow.graph.homes[0].devices[1].hardware;
  flow.graph.homes[0].devices.push({ ...device('protect', 'SMOKE_DETECTOR'), hardware: { model: 'Nest Protect' } });
  flow.traits.push({ uuid: { value: 'protect' }, category: [] });
  await flow.client.connect();
  await flushPush();
  assert.deepEqual(reads, [
    { structureId: 'home', pageCode: [25], uuid: { value: 'protect' }, clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT },
    { structureId: 'home', pageCode: [198], uuid: { value: 'protect' }, clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT },
  ]);
  assert.deepEqual(flow.client.resources.get('protect').value.technicalInformation, {
    serialNumber: '06PROTECTTEST',
    model: 'NEST_PROTECT_2_LINE.9',
  });
  await flow.client.refresh();
  await flushPush();
  assert.equal(reads.length, 2);
  assert.equal(JSON.stringify(flow.client.resources.get('protect').value).includes('private-address'), false);
});

test('lock discovery probes page 178 once when it has no explicit auto-lock choices', async (context) => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  let reads = [];
  let flow = sensorPreferences(context, async (...args) => {
    reads.push(args[3]);
    return {
      status: 0,
      data: [
        { item: { itemRef: { id: 238, associatedId: { value: 'lock' } }, subtitle: 'Serial no.: LOCKTEST123<br/>IP: private-address' } },
      ],
    };
  });
  delete flow.graph.homes[0].devices[1].hardware;
  flow.graph.homes[0].devices[2].hardware = { model: 'Nest x Yale Lock' };
  await flow.client.connect();
  await flushPush();
  assert.deepEqual(reads, [
    { structureId: 'home', pageCode: [11], uuid: { value: 'lock' }, clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT },
    { structureId: 'home', pageCode: [178], uuid: { value: 'lock' }, clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT },
  ]);
  assert.deepEqual(flow.client.resources.get('lock').value.technicalInformation, { serialNumber: 'LOCKTEST123' });
  assert.equal(JSON.stringify(flow.client.resources.get('lock').value).includes('private-address'), false);
  now += 120000;
  await flow.client.refresh();
  await flushPush();
  assert.equal(reads.length, 2);
});

test('rejected lock refresh retries the selection without rereading unrelated preference pages', async (context) => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  let reads = [];
  let reject = false;
  let enabled = false;
  let flow = sensorPreferences(
    context,
    async (prefix, service, method, request) => {
      let page = request.pageCode[0];
      reads.push(page);
      let item = { itemRef: { id: 238 }, subtitle: 'Serial no.: LOCKTEST123' };
      if (page === 178) {
        item = {
          itemRef: { id: 1946, associatedId: { value: 'lock' } },
          subitems: [
            { itemRef: { id: 1947 }, selected: { state: enabled === true ? 2 : 1 } },
            { itemRef: { id: 1951 }, selected: { state: enabled === true ? 1 : 2 } },
          ],
        };
      } else if (page === 198) {
        item = { itemRef: { id: 2101 }, selected: { state: 1 } };
      }
      return { status: 0, data: [{ item }] };
    },
    { onData: () => reject === false },
  );
  delete flow.graph.homes[0].devices[1].hardware;
  flow.graph.homes[0].devices[2].hardware = { model: 'Nest x Yale Lock' };
  flow.graph.homes[0].devices.push(device('protect', 'SMOKE_DETECTOR'));
  flow.traits.push({ uuid: { value: 'protect' }, category: [] });
  await flow.client.connect();
  assert.deepEqual(reads.toSorted((a, b) => a - b), [11, 178, 198]);
  reads.length = 0;
  now += 60000;
  enabled = true;
  reject = true;
  await assert.rejects(flow.client.refresh());
  assert.deepEqual(flow.client.resources.get('lock').value.lockSettings, { autoRelockSeconds: 0, maxAutoRelockDurationSeconds: 30 });
  reject = false;
  await flow.client.refresh();
  assert.deepEqual(reads, [178, 178]);
  assert.deepEqual(flow.client.resources.get('lock').value.lockSettings, { autoRelockSeconds: 30, maxAutoRelockDurationSeconds: 30 });
  assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 1 });
});

test('HomeGraph lock timeout accepts only one owned, explicit time choice and retains no page text', async (context) => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  let reads = 0;
  let group = (selected, choices = [1947, 1951, 1952, 1953, 1954]) => ({
    itemRef: { id: 1946, associatedId: { value: 'lock' } },
    subitems: choices.map((id) => ({
      itemRef: { id },
      name: 'private label',
      selected: { state: id === selected ? 1 : 2 },
    })),
  });
  let item = group(1947);
  let flow = sensorPreferences(context, async (prefix, service, method, request) => {
    if (request.pageCode[0] === 11) {
      return { status: 0, data: [{ item: { itemRef: { id: 238 }, subtitle: 'Serial no.: LOCKTEST123' } }] };
    }
    reads++;
    return typeof item === 'number' ? { status: item } : { status: 0, data: [{ item }] };
  });
  delete flow.graph.homes[0].devices[1].hardware;
  flow.graph.homes[0].devices[2].hardware = { model: 'Nest x Yale Lock' };
  await flow.client.connect();
  await flushPush();
  let settings = () => flow.client.resources.get('lock').value.lockSettings;
  assert.deepEqual(settings(), { autoRelockSeconds: 0, maxAutoRelockDurationSeconds: 600 });
  await flow.client.refresh();
  assert.equal(reads, 1);
  for (let [id, seconds] of [
    [1951, 30],
    [1952, 120],
    [1953, 300],
    [1954, 600],
  ]) {
    now += 60000;
    item = group(id);
    await flow.client.refresh();
    assert.deepEqual(settings(), { autoRelockSeconds: seconds, maxAutoRelockDurationSeconds: 600 });
  }
  // The longest choice can disappear while the current setting remains unchanged.
  for (let [choices, maximum] of [
    [[1953, 1947, 1951], 300],
    [[1947, 1952, 1951], 120],
  ]) {
    now += 60000;
    item = group(1951, choices);
    await flow.client.refresh();
    assert.deepEqual(settings(), { autoRelockSeconds: 30, maxAutoRelockDurationSeconds: maximum });
  }
  item = 14;
  now += 60000;
  await flow.client.refresh();
  assert.deepEqual(settings(), { autoRelockSeconds: 30, maxAutoRelockDurationSeconds: 120 });
  let command = flow.transports[0].command;
  let calls = command.mock.callCount();
  await assert.rejects(flow.client.set('lock', { auto_relock_duration: 120 }), /unsupported/);
  assert.equal(command.mock.callCount(), calls);
  let changedChoice = (choice) => {
    let invalid = group(1947);
    Object.assign(invalid.subitems[1], choice);
    return invalid;
  };
  for (let invalid of [
    [group(1947), group(1952)],
    group(0),
    { ...group(1947), itemRef: { id: 1946, associatedId: { value: 'foreign' } } },
    { ...group(1947), itemRef: { id: 1946 } },
    { ...group(1947), subitems: [group(1947).subitems[0]] },
    changedChoice({ selected: { state: 1 } }),
    changedChoice({ itemRef: { id: 1951, associatedId: { value: 'foreign' } } }),
    changedChoice({ selected: { number: 2 } }),
    changedChoice({ itemRef: { id: 1947 } }),
    changedChoice({ itemRef: { id: 1955 } }),
  ]) {
    item = invalid;
    now += 60000;
    await flow.client.refresh();
    assert.deepEqual(settings(), {});
  }
  item = group(1951);
  now += 60000;
  await flow.client.refresh();
  assert.deepEqual(settings(), { autoRelockSeconds: 30, maxAutoRelockDurationSeconds: 600 });
  item = 7;
  now += 60000;
  await flow.client.refresh();
  assert.equal(settings(), undefined);
  let deniedReads = reads;
  now += 120000;
  await flow.client.refresh();
  assert.equal(reads, deniedReads);
  // A new physical identity at the same routing UUID must get its own probe.
  flow.graph.homes[0].devices[2].id.thirdPartyId.id = 'replacement';
  item = group(1947);
  await flow.client.refresh();
  assert.deepEqual(settings(), { autoRelockSeconds: 0, maxAutoRelockDurationSeconds: 600 });
});

test('camera discovery reads physical serial and technical model from page 25', async (context) => {
  let reads = [];
  let flow = sensorPreferences(context, async (...args) => {
    reads.push(args[3]);
    return {
      status: 0,
      data: [
        {
          item: {
            itemRef: { id: 238, associatedId: { value: 'camera' } },
            subtitle: 'Model: NEST_CAM_OUTDOOR.0<br/>Serial no.: CAMERATEST123<br/>IP: private-address',
          },
        },
      ],
    };
  });
  delete flow.graph.homes[0].devices[1].hardware;
  flow.graph.homes[0].devices.push({ ...device('camera', 'CAMERA'), hardware: { model: 'Nest Cam Outdoor' } });
  flow.traits.push({ uuid: { value: 'camera' }, category: [] });
  await flow.client.connect();
  await flushPush();
  assert.deepEqual(reads, [
    { structureId: 'home', pageCode: [25], uuid: { value: 'camera' }, clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT },
    { structureId: 'home', pageCode: [49], uuid: { value: 'camera' }, clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT },
    { structureId: 'home', pageCode: [50], uuid: { value: 'camera' }, clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT },
  ]);
  assert.deepEqual(flow.client.resources.get('camera').value.technicalInformation, {
    serialNumber: 'CAMERATEST123',
    model: 'NEST_CAM_OUTDOOR.0',
  });
  assert.equal(JSON.stringify(flow.client.resources.get('camera').value).includes('private-address'), false);
});

// Repeated preference roots retain their individual device ownership.
function cameraVolumePreferences(context, kind = 'CAMERA', options) {
  let flow = setup(context, options);
  flow.graph.homes[0].devices.push(device('camera', kind));
  flow.traits.push({ uuid: { value: 'camera' }, category: [] });
  flow.preferences = {
    item: [
      {
        itemRef: { associatedId: { value: 'camera' } },
        subitems: [{ itemRef: { id: 238 }, subtitle: 'Serial no.: CAMERATEST123' }],
      },
      {
        itemRef: { associatedId: { value: 'camera' } },
        subitems: [
          {
            itemRef: { id: 915 },
            selected: { number: 4 },
            subitems: [
              { itemRef: { id: 983 }, selected: { number: 1 } },
              { itemRef: { id: 984 }, selected: { number: 5 } },
            ],
          },
        ],
      },
    ],
  };
  return flow;
}

for (let kind of ['CAMERA', 'DOORBELL']) {
  test('camera volume uses a one-time audio preference read without another refresh: ' + kind, async (context) => {
    let now = 1000;
    context.mock.method(Date, 'now', () => now);
    let flow = cameraVolumePreferences(context, kind);
    await flow.client.connect();
    let readCalls = () => flow.transports[0].command.mock.calls.filter((call) => call.arguments[2] === 'GetUserPreferences');
    assert.deepEqual(
      readCalls().map((call) => call.arguments[3]),
      [
        { structureId: 'home', pageCode: [25], uuid: { value: 'camera' }, clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT },
        { structureId: 'home', pageCode: [49], uuid: { value: 'camera' }, clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT },
        { structureId: 'home', pageCode: [50], uuid: { value: 'camera' }, clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT },
      ],
    );
    assert.deepEqual(flow.client.resources.get('camera').value.cameraSettings, { speakerVolume: 80 });
    assert.deepEqual(flow.client.resources.get('camera').value.technicalInformation, { serialNumber: 'CAMERATEST123' });
    flow.preferences.item[1].subitems[0].selected.number = 3;
    now += 120000;
    await flow.client.refresh();
    assert.equal(readCalls().length, 3);
    assert.deepEqual(flow.client.resources.get('camera').value.cameraSettings, { speakerVolume: 80 });
  });
}

for (let reason of [
  'missing',
  'zero',
  'above-range',
  'fractional',
  'string',
  'state',
  'conflicting-oneof',
  'foreign-item',
  'foreign-ancestor',
  'duplicate',
  'unsupported-scale',
  'duplicate-bound',
  'conflicting-bound',
  'oversized',
]) {
  test('camera volume remains unknown without valid scoped selection and scale: ' + reason, async (context) => {
    let flow = cameraVolumePreferences(context);
    let audio = flow.preferences.item[1];
    let volume = audio.subitems[0];
    if (reason === 'missing') {
      delete volume.selected;
    }
    if (reason === 'zero') {
      volume.selected.number = 0;
    }
    if (reason === 'above-range') {
      volume.selected.number = 6;
    }
    if (reason === 'fractional') {
      volume.selected.number = 2.5;
    }
    if (reason === 'string') {
      volume.selected.number = '4';
    }
    if (reason === 'state') {
      volume.selected = { state: 4 };
    }
    if (reason === 'conflicting-oneof') {
      volume.selected.state = 1;
    }
    if (reason === 'foreign-item') {
      volume.itemRef.associatedId = { value: 'other-camera' };
    }
    if (reason === 'foreign-ancestor') {
      audio.subitems = [{ itemRef: { associatedId: { value: 'other-camera' } }, subitems: [volume] }];
    }
    if (reason === 'duplicate') {
      audio.subitems.push(structuredClone(volume));
    }
    if (reason === 'unsupported-scale') {
      volume.subitems[1].selected.number = 100;
    }
    if (reason === 'duplicate-bound') {
      volume.subitems.push(structuredClone(volume.subitems[0]));
    }
    if (reason === 'conflicting-bound') {
      volume.subitems[0].selected.state = 1;
    }
    if (reason === 'oversized') {
      volume.subitems = Array.from({ length: 4096 }, () => ({}));
    }
    await flow.client.connect();
    assert.equal(flow.client.resources.get('camera').value.cameraSettings?.speakerVolume, undefined);
    if (reason !== 'oversized') {
      assert.equal(flow.client.resources.get('camera').value.technicalInformation.serialNumber, 'CAMERATEST123');
    }
  });
}

test('rejected camera audio page preserves identity and waits for reconnection', async (context) => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  let flow = cameraVolumePreferences(context);
  let create = runtime.create;
  runtime.create = (options) => {
    let transport = create(options);
    let command = transport.command;
    transport.command = context.mock.fn((...args) =>
      args[2] === 'GetUserPreferences' && args[3].pageCode[0] === 49
        ? { status: 3, data: [], message: 'fabricated-private-value' }
        : command(...args),
    );
    return transport;
  };
  await flow.client.connect();
  assert.equal(flow.client.resources.get('camera').value.technicalInformation.serialNumber, 'CAMERATEST123');
  assert.equal(flow.client.resources.get('camera').value.cameraSettings, undefined);
  now += 120000;
  await flow.client.refresh();
  assert.equal(
    flow.transports[0].command.mock.calls.filter(
      (call) => call.arguments[2] === 'GetUserPreferences' && call.arguments[3].pageCode[0] !== 50,
    ).length,
    2,
  );
  assert.equal(JSON.stringify(flow.client.resources.get('camera').value).includes('fabricated-private-value'), false);
  flow.client.disconnect();
  runtime.create = create;
  await flow.client.connect();
  assert.equal(flow.client.resources.get('camera').value.cameraSettings.speakerVolume, 80);
});

test('a replacement camera identity gets its own audio baseline', async (context) => {
  let flow = cameraVolumePreferences(context);
  await flow.client.connect();
  assert.equal(flow.client.resources.get('camera').value.cameraSettings.speakerVolume, 80);
  flow.graph.homes[0].devices.at(-1).id.thirdPartyId.id = 'replacement';
  flow.preferences.item[1].subitems[0].selected.number = 3;
  await flow.client.refresh();
  assert.equal(flow.client.resources.get('camera').value.cameraSettings.speakerVolume, 60);
  assert.equal(
    flow.transports[0].command.mock.calls.filter(
      (call) => call.arguments[2] === 'GetUserPreferences' && call.arguments[3].pageCode[0] !== 50,
    ).length,
    4,
  );
});

test('a retired camera audio read cannot publish its old account baseline', async (context) => {
  let flow = cameraVolumePreferences(context);
  let deferred = Promise.withResolvers();
  let create = runtime.create;
  runtime.create = (options) => {
    let transport = create(options);
    let command = transport.command;
    transport.command = context.mock.fn((...args) =>
      args[2] === 'GetUserPreferences' && args[3].pageCode[0] === 49 ? deferred.promise : command(...args),
    );
    return transport;
  };
  let connecting = flow.client.connect();
  await flushPush();
  assert.equal(flow.transports[0].command.mock.calls.at(-1).arguments[3].pageCode[0], 49);
  flow.session.account.oauth2 = 'replacement-token-fixture';
  deferred.resolve({ status: 0, data: [structuredClone(flow.preferences)] });
  await connecting;
  assert.equal(flow.client.resources.has('camera'), false);
});

test('humidity commands find settings across repeated preference page roots', async (context) => {
  let flow = await humiditySetup(context);
  flow.preferences.item = [{ itemRef: { associatedId: { value: 'thermostat' } } }, flow.preferences.item];
  await flow.client.set('thermostat', { target_humidity_humidifier: 40 });
  assert.equal(flow.transports[0].command.mock.calls.at(-1).arguments[3].humidityControlValue, 40);
});

test('Protect settings retain the owning root across repeated preference pages', async (context) => {
  let flow = setup(context);
  flow.graph.homes[0].devices.push(device('protect', 'SMOKE_DETECTOR'));
  flow.traits.push({ uuid: { value: 'protect' }, category: [] });
  flow.preferences = {
    item: [
      { itemRef: { associatedId: { value: 'protect' } } },
      { itemRef: { associatedId: { value: 'protect' } }, subitems: [{ itemRef: { id: 2101 }, selected: { state: 1 } }] },
    ],
  };
  await flow.client.connect();
  assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 1 });
});

for (let invalid of ['duplicate-roots', 'foreign-ancestor', 'late-limit']) {
  test('shared preference indexing rejects ambiguous or incomplete Protect data: ' + invalid, async (context) => {
    let flow = setup(context);
    flow.graph.homes[0].devices.push(device('protect', 'SMOKE_DETECTOR'));
    flow.traits.push({ uuid: { value: 'protect' }, category: [] });
    let setting = { itemRef: { id: 2101 }, selected: { state: 1 } };
    let root = { itemRef: { associatedId: { value: 'protect' } }, subitems: [setting] };
    flow.preferences = { item: [root] };
    if (invalid === 'duplicate-roots') {
      flow.preferences.item.push(structuredClone(root));
    }
    if (invalid === 'foreign-ancestor') {
      root.subitems = [{ itemRef: { associatedId: { value: 'other-device' } }, subitems: [setting] }];
    }
    if (invalid === 'late-limit') {
      root.subitems.push({ subitems: Array.from({ length: 4096 }, () => ({})) });
    }
    await flow.client.connect();
    assert.equal(flow.client.resources.get('protect').value.protectSettings?.nightlyPromise, undefined);
  });
}

test('preference root boundaries cannot pair another root with a thermostat Heat Link', async (context) => {
  let flow = setup(context);
  flow.graph.homes[0].devices[0].hardware = { model: 'Nest Learning Thermostat (3rd gen)' };
  flow.preferences = {
    item: [
      {
        itemRef: { associatedId: { value: 'thermostat' } },
        subitems: [{ itemRef: { id: 238 }, subtitle: 'Model: NEST_THERMOSTAT_3_DISPLAY_WITH_HEAT_LINK.7<br/>Serial no.: THERMO123' }],
      },
      {
        itemRef: { associatedId: { value: 'thermostat' } },
        subitems: [{ subtitle: 'Connection: Wired and wireless<br/>Model: Amber-2.5<br/>Serial no.: HEATLINK123' }],
      },
    ],
  };
  await flow.client.connect();
  let value = flow.client.resources.get('thermostat').value;
  assert.equal(value.technicalInformation.serialNumber, 'THERMO123');
  assert.equal(value.heatLinkInformation, undefined);
});

test('a foreign preference root cannot contribute camera volume or identity', async (context) => {
  let flow = cameraVolumePreferences(context);
  flow.preferences.item[1].itemRef.associatedId.value = 'other-camera';
  await flow.client.connect();
  let value = flow.client.resources.get('camera').value;
  assert.equal(value.cameraSettings?.speakerVolume, undefined);
  assert.equal(value.technicalInformation, undefined);
});

test('discovery-only camera reads do not request optional audio settings', async (context) => {
  let flow = setup(context, { discoveryOnly: true });
  flow.graph.homes[0].devices.push(device('camera', 'CAMERA'));
  flow.traits.push({ uuid: { value: 'camera' }, category: [] });
  await flow.client.connect();
  let reads = flow.transports[0].command.mock.calls.filter((call) => call.arguments[2] === 'GetUserPreferences');
  assert.deepEqual(
    reads.map((call) => call.arguments[3].pageCode),
    [[25]],
  );
});

async function cameraEventSetup(context) {
  context.mock.method(Date, 'now', () => flow.now);
  let flow = setup(context);
  flow.now = 1700000000000;
  flow.graph.homes[0].devices.push(device('camera', 'CAMERA'), device('bell', 'DOORBELL'));
  flow.traits.push({ uuid: { value: 'camera' }, category: [] }, { uuid: { value: 'bell' }, category: [] });
  await flow.client.connect();
  await flushPush();
  flow.time = (offset) => ({ seconds: String((flow.now + offset) / 1000) });
  flow.track = (id = 'track', overrides = {}) => ({
    trackId: id,
    startTime: flow.time(-6000),
    endTime: flow.time(-1000),
    eventTypes: ['EVENT_TYPE_MOTION', 'EVENT_TYPE_MOTION', 'EVENT_TYPE_DOORBELL'],
    activityZones: [{ zoneId: 'zone-1' }],
    ...overrides,
  });
  flow.period = (tracks, variant = 'recorded') => ({ [variant]: { session: { sessionId: 'session', tracks } } });
  flow.timelines = {
    camera: { periods: [flow.period([flow.track()])] },
    bell: { periods: [flow.period([flow.track('bell-track', { eventTypes: ['EVENT_TYPE_DOORBELL'] })])] },
  };
  let transport = flow.transports[0];
  let original = transport.command;
  transport.command = context.mock.fn(async (...args) =>
    args[2] === 'ListTimelinePeriods'
      ? { status: 0, data: [structuredClone(flow.timelines[args[3].request.deviceId])] }
      : original(...args),
  );
  flow.eventCalls = () => transport.command.mock.calls.map((call) => call.arguments);
  return flow;
}

test('camera history keeps new track labels without turning session summaries into doorbell presses', async (context) => {
  let flow = await cameraEventSetup(context);
  let period = flow.period([flow.track('alarm', { eventTypes: ['EVENT_TYPE_SIREN', 'EVENT_TYPE_RECORDING_CO_ALARM', 127] })]);
  period.recorded.session.eventTypes = ['EVENT_TYPE_DOORBELL'];
  period.recorded.session.startTime = flow.time(-7000);
  period.recorded.session.endTime = flow.time(0);
  flow.timelines.bell.periods = [period];
  let events = await flow.client.get('bell', 'camera_events');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].types, ['siren', 'recording-co-alarm']);
  assert.equal(events[0].start_time, flow.now - 6000);
});

test('camera event GET uses one camera-scoped timeline RPC and returns the protobuf event contract', async (context) => {
  let flow = await cameraEventSetup(context);
  let [camera, bell] = await Promise.all([flow.client.get('camera', 'camera_events'), flow.client.get('bell', 'camera_events')]);
  assert.deepEqual(camera, [
    {
      id: 'track',
      playback_time: flow.now - 6000,
      start_time: flow.now - 6000,
      end_time: flow.now - 1000,
      types: ['motion', 'doorbell'],
      zone_ids: ['zone-1'],
    },
  ]);
  assert.deepEqual(
    bell.map((event) => event.id),
    ['bell-track'],
  );
  assert.equal(flow.eventCalls().length, 2);
  for (let [index, id] of ['camera', 'bell'].entries()) {
    let call = flow.eventCalls()[index];
    assert.deepEqual(call.slice(0, 3), ['google.internal.home.foyer.v1.', 'CameraService', 'ListTimelinePeriods']);
    assert.deepEqual(call[3], {
      request: { deviceId: id, startTime: { seconds: flow.now / 1000 - 60 }, endTime: { seconds: flow.now / 1000 } },
      field2: 1,
      strongRead: true,
    });
    assert.deepEqual(call[4], { retry: 1, timeout: 4000 });
  }
  camera[0].types.push('caller-mutation');
  assert.deepEqual((await flow.client.get('camera', 'camera_events'))[0].types, ['motion', 'doorbell']);
  assert.equal(flow.eventCalls().length, 3, 'completed reads must not be reused');
  await assert.rejects(flow.client.get('foreign-camera', 'camera_events'), /discovered device/);
  assert.equal(flow.eventCalls().length, 3);
});

test('an invalid press timestamp is ignored until the timeline supplies a valid press', async (context) => {
  let flow = await cameraEventSetup(context);
  let track = flow.timelines.bell.periods[0].recorded.session.tracks[0];
  let read = () => flow.client.get('bell', 'camera_events');
  track.startTime.nanos = 1000000000;
  assert.deepEqual(await read(), []);
  flow.now += 2000;
  track.startTime.nanos = 0;
  assert.equal((await read())[0].id, 'bell-track');
});

test('removing a doorbell retires its pending timeline without interrupting the other camera', async (context) => {
  let flow = await cameraEventSetup(context);
  let transport = flow.transports[0];
  let original = transport.command;
  let pending = Promise.withResolvers();
  transport.command = (...args) => args[2] === 'ListTimelinePeriods' ? pending.promise : original(...args);
  let read = flow.client.get('bell', 'camera_events');
  await setImmediate();
  flow.graph.homes[0].devices.pop();
  flow.traits.pop();
  await flow.client.refresh();
  await flushPush();
  pending.resolve({ status: 0, data: [flow.timelines.bell] });
  assert.deepEqual(await read, []);
  await assert.rejects(flow.client.get('bell', 'camera_events'), /discovered device/);
  transport.command = original;
  assert.equal((await flow.client.get('camera', 'camera_events'))[0].id, 'track');
});

test('independent camera polls find a late second press even when the first press is still on the timeline', async (context) => {
  let flow = await cameraEventSetup(context);
  flow.timelines.camera.periods = [];
  let poll = () => Promise.all(['camera', 'bell'].map((id) => flow.client.get(id, 'camera_events')));
  let [idle, first] = await poll();
  assert.deepEqual(idle, []);
  assert.deepEqual(first.map((event) => event.id), ['bell-track']);
  flow.now += 2000;
  assert.deepEqual(await poll(), [idle, first]);

  flow.now += 2000;
  flow.timelines.bell.periods[0].recorded.session.tracks.push(
    flow.track('bell-track', { eventTypes: ['EVENT_TYPE_DOORBELL'], startTime: flow.time(-500), endTime: flow.time(0) }),
  );
  let [camera, presses] = await poll();
  assert.deepEqual(camera, []);
  assert.deepEqual(presses.map((event) => event.start_time), [flow.now - 500, first[0].start_time]);
  assert.deepEqual(
    flow.eventCalls().map((call) => [call[2], call[3].request.deviceId]),
    Array(3).fill([['ListTimelinePeriods', 'camera'], ['ListTimelinePeriods', 'bell']]).flat(),
  );
});

test('timeline preserves separate doorbell presses with a reused track ID and merges revisions of the same press', async (context) => {
  let flow = await cameraEventSetup(context);
  let press = (start, end) =>
    flow.track('shared', { eventTypes: ['EVENT_TYPE_DOORBELL'], startTime: flow.time(start), endTime: flow.time(end) });
  flow.timelines.bell.periods = [flow.period([press(-2000, -1000), press(-5000, -5000)]), flow.period([press(-5000, -3000)], 'noVideo')];
  let events = await flow.client.get('bell', 'camera_events');
  assert.deepEqual(
    events.map(({ start_time, end_time }) => [start_time - flow.now, end_time - flow.now]),
    [
      [-2000, -1000],
      [-5000, -3000],
    ],
  );
});

test('non-doorbell track revisions still coalesce by ID when their start moves', async (context) => {
  let flow = await cameraEventSetup(context);
  let motion = (start, end) =>
    flow.track('shared', { eventTypes: ['EVENT_TYPE_MOTION'], startTime: flow.time(start), endTime: flow.time(end) });
  flow.timelines.camera.periods = [flow.period([motion(-5000, -3000), motion(-6000, -1000)])];
  let events = await flow.client.get('camera', 'camera_events');
  assert.deepEqual(
    events.map((event) => event.end_time),
    [flow.now - 1000],
  );
});

test('same-camera timeline reads coalesce while an RPC is pending', async (context) => {
  let flow = await cameraEventSetup(context);
  let transport = flow.transports[0];
  let pending = Promise.withResolvers();
  transport.command = context.mock.fn(async () => pending.promise);
  let first = flow.client.get('camera', 'camera_events');
  flow.now += 5000;
  let second = flow.client.get('camera', 'camera_events');
  assert.equal(transport.command.mock.callCount(), 1);
  pending.resolve({ status: 0, data: [flow.timelines.camera] });
  assert.deepEqual(await first, await second);
});

test('completed HomeGraph history reads are fetched again without advancing the polling clock', async (context) => {
  let flow = await cameraEventSetup(context);
  let first = await flow.client.get('camera', 'camera_events');
  flow.timelines.camera.periods[0].recorded.session.tracks[0].endTime = flow.time(0);
  let second = await flow.client.get('camera', 'camera_events');
  assert.equal(flow.eventCalls().length, 2);
  assert.equal(first[0].end_time, flow.now - 1000);
  assert.equal(second[0].end_time, flow.now);
});

for (let completion of ['success', 'failure']) {
  test('an old HomeGraph history ' + completion + ' cannot clear its pending replacement', async (context) => {
    let flow = await cameraEventSetup(context);
    let old = Promise.withResolvers();
    let replacement = Promise.withResolvers();
    let calls = 0;
    let transport = flow.transports[0];
    transport.command = context.mock.fn(() => (++calls === 1 ? old.promise : replacement.promise));
    let previous = flow.client.get('camera', 'camera_events');
    flow.client.resources.get('camera').value.googleHome.id.thirdPartyId.id = 'replacement';
    let current = flow.client.get('camera', 'camera_events');
    if (completion === 'success') {
      old.resolve({ status: 0, data: [flow.timelines.camera] });
    } else {
      old.reject(new Error('Retired session failure'));
    }
    assert.deepEqual(await previous, []);
    let overlapping = flow.client.get('camera', 'camera_events');
    assert.equal(transport.command.mock.callCount(), 2);
    replacement.resolve({ status: 0, data: [flow.timelines.camera] });
    let [left, right] = await Promise.all([current, overlapping]);
    assert.equal(left.length, 1);
    assert.deepEqual(left, right);
    left[0].types.push('caller-mutation');
    assert.deepEqual(right[0].types, ['motion', 'doorbell']);
  });
}

test('timeline normalization handles all period variants and excludes invalid, expired and duplicate tracks', async (context) => {
  let flow = await cameraEventSetup(context);
  flow.timelines.camera.periods = [
    {},
    flow.period([
      flow.track('track'),
      flow.track('track', { endTime: flow.time(-3000) }),
      flow.track(''),
      flow.track('x'.repeat(513)),
      flow.track('expired', { startTime: flow.time(-25000), endTime: flow.time(-16000) }),
      flow.track('future', { startTime: flow.time(20000), endTime: flow.time(21000) }),
      flow.track('bad-end', { endTime: flow.time(-9000) }),
      flow.track('bad-start', { startTime: { seconds: 'invalid' } }),
      flow.track('negative', { startTime: { seconds: '-1' } }),
      flow.track('unknown', { eventTypes: [200, 'EVENT_TYPE_UNSPECIFIED'] }),
    ]),
    flow.period(
      [
        flow.track('missing-end', {
          endTime: undefined,
          activityZones: undefined,
          eventTypes: ['EVENT_TYPE_FACE_FAMILIAR', 'EVENT_TYPE_FACE_UNFAMILIAR', 'EVENT_TYPE_MOVING_VEHICLE', 'EVENT_TYPE_ANIMAL_OTHER'],
        }),
      ],
      'noVideo',
    ),
    flow.period(
      [
        flow.track('newer', {
          startTime: flow.time(-2000),
          activityZones: [{ zoneId: '' }, {}, { zoneId: 'x'.repeat(129) }],
        }),
      ],
      'unknown',
    ),
  ];
  let events = await flow.client.get('camera', 'camera_events');
  assert.deepEqual(
    events.map((event) => event.id),
    ['newer', 'track', 'missing-end'],
  );
  assert.equal(events.find((event) => event.id === 'track').end_time, flow.now - 1000);
  assert.deepEqual(events.find((event) => event.id === 'missing-end').types, ['face', 'unfamiliar-face', 'vehicle', 'animal']);
  assert.deepEqual(events[0].zone_ids, []);
  assert.equal(
    events.some((event) => Object.hasOwn(event, 'source')),
    false,
  );
});

test('unexpected timeline errors stay sanitized and failed reads can be retried', async (context) => {
  let flow = await cameraEventSetup(context);
  let transport = flow.transports[0];
  let base = transport.command;
  let fail = true;
  transport.command = context.mock.fn(async (...args) => (fail === true ? { status: 7, message: 'private-token-url' } : base(...args)));
  await assert.rejects(
    flow.client.get('camera', 'camera_events'),
    (error) => error.message === 'HomeGraph ListTimelinePeriods request failed' && error.status === 7,
  );
  fail = false;
  assert.equal((await flow.client.get('camera', 'camera_events')).length, 1);
});

test('timeline deadlines return no events without retrying or retaining the failed read', async (context) => {
  let flow = await cameraEventSetup(context);
  let transport = flow.transports[0];
  let base = transport.command;
  transport.command = context.mock.fn(async () => ({ status: 4, code: 'REQUEST_TIMEOUT' }));
  assert.deepEqual(await flow.client.get('camera', 'camera_events'), []);
  assert.equal(transport.command.mock.callCount(), 1);
  assert.deepEqual(transport.command.mock.calls[0].arguments[4], { retry: 1, timeout: 4000 });
  transport.command = base;
  assert.equal((await flow.client.get('camera', 'camera_events')).length, 1);
});

for (let retirement of ['disconnect', 'token', 'move', 'identity', 'remove']) {
  test('late timeline replies cannot survive ' + retirement, async (context) => {
    let flow = await cameraEventSetup(context);
    let transport = flow.transports[0];
    let pending = Promise.withResolvers();
    transport.command = async () => pending.promise;
    let read = flow.client.get('camera', 'camera_events');
    await setImmediate();
    if (retirement === 'disconnect') {
      flow.client.disconnect();
    }
    if (retirement === 'token') {
      flow.session.account.oauth2 = 'replacement';
    }
    if (retirement === 'move') {
      flow.client.resources.get('camera').structureId = 'another-home';
    }
    if (retirement === 'identity') {
      flow.client.resources.get('camera').value.googleHome.id.thirdPartyId.id = 'another-device';
    }
    if (retirement === 'remove') {
      flow.client.resources.delete('camera');
    }
    pending.resolve({ status: 0, data: [flow.timelines.camera] });
    assert.deepEqual(await read, []);
  });
}

test('timeline reads filter expired events and reject removed, unassigned or non-camera resources', async (context) => {
  let flow = await cameraEventSetup(context);
  await flow.client.get('camera', 'camera_events');
  flow.now += 20000;
  assert.deepEqual(await flow.client.get('camera', 'camera_events'), []);
  flow.timelines.camera = { periods: [] };
  flow.now += 2000;
  assert.deepEqual(await flow.client.get('camera', 'camera_events'), []);
  assert.deepEqual(await flow.client.get('thermostat', 'camera_events'), []);
  flow.client.resources.get('camera').structureId = undefined;
  assert.deepEqual(await flow.client.get('camera', 'camera_events'), []);
  flow.graph.homes = [];
  await flow.client.refresh();
  await flushPush();
  await assert.rejects(flow.client.get('camera', 'camera_events'), /discovered device/);
});

test('a replacement camera cannot accept an old in-flight timeline reply', async (context) => {
  let flow = await cameraEventSetup(context);
  let transport = flow.transports[0];
  let base = transport.command;
  let old = Promise.withResolvers();
  let first = true;
  transport.command = context.mock.fn(async (...args) => {
    if (first === true) {
      first = false;
      return old.promise;
    }
    return base(...args);
  });
  let pending = flow.client.get('camera', 'camera_events');
  await setImmediate();
  flow.client.resources.get('camera').value.googleHome.id.thirdPartyId.id = 'replacement';
  flow.timelines.camera.periods[0].recorded.session.tracks[0].endTime = flow.time(0);
  let newer = await flow.client.get('camera', 'camera_events');
  old.resolve({ status: 0, data: [{ periods: [] }] });
  assert.deepEqual(await pending, []);
  assert.equal(newer[0].end_time, flow.now);
  assert.deepEqual(await flow.client.get('camera', 'camera_events'), newer);
  assert.equal(transport.command.mock.callCount(), 3);
});

function floodlightSetup(context, options = {}) {
  let flow = setup(context, options);
  flow.graph.homes[0].devices.push(device('camera', 'CAMERA'), device('light', 'LIGHT'));
  flow.traits.push(
    { uuid: { value: 'camera' }, category: [] },
    {
      uuid: { value: 'light' },
      category: [category('onOff', { onOff: { boolean: false } }), category('brightness', { brightness: { number: 50 } })],
    },
  );
  flow.preferences = {
    item: {
      itemRef: { associatedId: { value: 'camera' } },
      subitems: [
        { itemRef: { id: 1118, associatedId: { value: 'light' } }, appLink: 'private-settings-link' },
        { itemRef: { id: 238 }, subtitle: 'Serial no.: FLOODLIGHT<br/>Model: NEST_CAM.0' },
      ],
    },
  };
  let create = runtime.create;
  runtime.create = (options) => {
    let transport = create(options);
    let command = transport.command;
    transport.command = context.mock.fn((...args) =>
      args[2] === 'GetUserPreferences' ? Promise.resolve({ status: 0, data: [structuredClone(flow.preferences)] }) : command(...args),
    );
    return transport;
  };
  return flow;
}

test('camera preferences retain only the associated floodlight ID and reuse it with cached technical identity', async (context) => {
  let batches = [];
  let flow = floodlightSetup(context, { onData: (batch) => batches.push(batch) });
  await flow.client.connect();
  await flushPush();
  let camera = batches.at(-1).changes.find((change) => change.resourceId === 'camera');
  assert.equal(camera.value.floodlightId, 'light');
  assert.equal(camera.value.technicalInformation.serialNumber, 'FLOODLIGHT');
  assert.equal(JSON.stringify(camera.value).includes('private-settings-link'), false);
  await flow.client.refresh();
  await flushPush();
  assert.deepEqual(
    flow.transports[0].command.mock.calls
      .filter((call) => call.arguments[2] === 'GetUserPreferences')
      .map((call) => call.arguments[3].pageCode),
    [[25], [49], [50]],
  );
  assert.equal(flow.client.resources.get('camera').value.floodlightId, 'light');
  assert.equal(batches.length, 1);
});

for (let [key, value, name, scalar] of [
  ['light_enabled', true, 'onOff', { boolean: true }],
  ['light_enabled', false, 'onOff', { boolean: false }],
  ['light_brightness', 0, 'brightness', { number: 0 }],
  ['light_brightness', 37, 'brightness', { number: 37 }],
  ['light_brightness', 100, 'brightness', { number: 100 }],
]) {
  test('HomeGraph sends ' + key + '=' + value + ' to the associated light, preserving observed state', async (context) => {
    let flow = floodlightSetup(context);
    await flow.client.connect();
    await flushPush();
    let camera = flow.client.resources.get('camera');
    let light = flow.client.resources.get('light');
    let before = structuredClone(light);
    await flow.client.set('camera', { [key]: value });
    let call = flow.transports[0].command.mock.calls.find((call) => call.arguments[2] === 'UpdateTraits').arguments;
    assert.deepEqual(call.slice(1, 4), [
      'HomeControlService',
      'UpdateTraits',
      {
        request: [
          {
            deviceId: { uuid: 'light', internalId: { source: 'nest-home-assistant-prod' } },
            categories: [{ name, traits: [{ name, value: scalar }] }],
          },
        ],
      },
    ]);
    assert.equal(flow.client.resources.get('camera'), camera);
    assert.deepEqual(light, before);
  });
}

for (let invalid of ['unlinked', 'missing', 'home', 'provider', 'camera', 'trait', 'unavailable-home']) {
  test('HomeGraph rejects an unverified floodlight control target: ' + invalid, async (context) => {
    let flow = floodlightSetup(context);
    await flow.client.connect();
    await flushPush();
    let light = flow.client.resources.get('light');
    let camera = flow.client.resources.get('camera');
    if (invalid === 'unlinked') {
      delete camera.value.floodlightId;
    }
    if (invalid === 'missing') {
      flow.client.resources.delete('light');
    }
    if (invalid === 'home') {
      light.structureId = 'other';
    }
    if (invalid === 'provider') {
      light.device.id.thirdPartyId.idType = 'third-party';
    }
    if (invalid === 'camera') {
      light.device.type = 'action.devices.types.CAMERA';
    }
    if (invalid === 'trait') {
      light.traits = [];
    }
    if (invalid === 'unavailable-home') {
      camera.structureId = undefined;
    }
    await assert.rejects(flow.client.set('camera', { light_enabled: true }), AggregateError);
    assert.equal(
      flow.transports[0].command.mock.calls.some((call) => call.arguments[2] === 'UpdateTraits'),
      false,
    );
  });
}

for (let [key, value] of [
  ['light_enabled', 1],
  ['light_enabled', 'true'],
  ['light_enabled', null],
  ['light_brightness', '50'],
  ['light_brightness', -1],
  ['light_brightness', 101],
  ['light_brightness', NaN],
  ['light_brightness', Infinity],
]) {
  test('HomeGraph rejects malformed light settings: ' + key + '=' + String(value), async (context) => {
    let flow = floodlightSetup(context);
    await flow.client.connect();
    await flushPush();
    await assert.rejects(flow.client.set('camera', { [key]: value }), AggregateError);
    assert.equal(
      flow.transports[0].command.mock.calls.some((call) => call.arguments[2] === 'UpdateTraits'),
      false,
    );
  });
}

for (let failure of ['challenge', 'error', 'wrong-device', 'transport', 'replaced-light', 'replaced-camera']) {
  test('HomeGraph floodlight command cannot report success after ' + failure, async (context) => {
    let flow = floodlightSetup(context);
    await flow.client.connect();
    await flushPush();
    let command = flow.transports[0].command;
    flow.transports[0].command = context.mock.fn(async (...args) => {
      if (args[2] !== 'UpdateTraits') {
        return command(...args);
      }
      if (failure === 'transport') {
        return { status: 7, data: [] };
      }
      if (failure === 'replaced-light') {
        let replacement = structuredClone(flow.client.resources.get('light'));
        replacement.device.id.thirdPartyId.id = 'new-light-provider';
        flow.client.resources.set('light', replacement);
      }
      if (failure === 'replaced-camera') {
        let replacement = structuredClone(flow.client.resources.get('camera'));
        replacement.device.id.thirdPartyId.id = 'new-camera-provider';
        flow.client.resources.set('camera', replacement);
      }
      return {
        status: 0,
        data: [
          {
            device: [
              {
                uuid: { value: failure === 'wrong-device' ? 'camera' : 'light' },
                category: ['challenge', 'error'].includes(failure)
                  ? [category('deviceStatus', { [failure]: { text: 'fixture-rejection' } })]
                  : [],
              },
            ],
          },
        ],
      };
    });
    await assert.rejects(flow.client.set('camera', { light_brightness: 40 }), AggregateError);
  });
}

for (let source of ['push', 'poll']) {
  test('HomeGraph doorbell publishes camera off/on deltas through ' + source, async (context) => {
    let batches = [];
    let flow = setup(context, { onData: (batch) => batches.push(batch), registerPush: pushRegistration });
    flow.graph.homes[0].devices.push(device('hello', 'DOORBELL'));
    let state = { uuid: { value: 'hello' }, category: [category('onOff', { onOff: { boolean: true } })] };
    flow.traits.push(state);
    await flow.client.connect();
    await flushPush();
    for (let enabled of [false, true]) {
      state.category = [category('onOff', { onOff: { boolean: enabled } })];
      if (source === 'push') {
        await flow.pushes[0].options.onData(structuredClone(state), () => true);
      } else {
        await flow.client.refresh();
      }
      let changes = batches.at(-1).changes;
      assert.equal(changes.length, 1);
      assert.equal(changes[0].resourceId, 'hello');
      assert.deepEqual(changes[0].value, { 'onOff.onOff': { boolean: enabled } });
    }
  });
}

test('HomeGraph floodlight push remains a child-only state delta for the existing mapping pipeline', async (context) => {
  let batches = [];
  let flow = floodlightSetup(context, { onData: (batch) => batches.push(batch), registerPush: async () => ({}) });
  await flow.client.connect();
  await flushPush();
  await flow.pushes[0].options.onData(
    {
      uuid: { value: 'light' },
      category: [category('onOff', { onOff: { boolean: true } })],
    },
    () => true,
  );
  let last = batches.at(-1);
  assert.equal(last.changes.length, 1);
  assert.equal(last.changes[0].resourceId, 'light');
  assert.deepEqual(last.changes[0].value, { 'onOff.onOff': { boolean: true } });
  assert.equal(flow.client.resources.get('camera').value.floodlightId, 'light');
});

for (let selfEcho of [false, true]) {
  test('pending SET accepts telemetry or its own state echo for the same device: selfEcho=' + selfEcho, async (context) => {
    let flow = setup(context, { registerPush: pushRegistration });
    await flow.client.connect();
    let reply = Promise.withResolvers();
    flow.transports[0].command.mock.mockImplementation(() => reply.promise);
    let pending = flow.client.set('thermostat', { target_temperature_high: 24.5 });
    await flow.pushes[0].options.onData(
      pushed(
        'thermostat',
        'temperatureSetting',
        selfEcho === true ? { thermostatTemperatureSetpointHighC: { number: 24.5 } } : { ambientAirTemperatureC: { number: 22.5 } },
      ),
      () => true,
    );
    reply.resolve({ status: 0, data: [{}] });
    await pending;
  });
}

test('sensor deselection accepts its successful push echo without losing parent ownership checks', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  await flow.client.connect();
  let reply = Promise.withResolvers();
  flow.transports[0].command.mock.mockImplementation(() => reply.promise);
  let pending = flow.client.set('sensor', { active_sensor: false });
  await flow.pushes[0].options.onData(
    pushed('thermostat', 'temperatureSetting', {
      activeThermostatTemperatureSensors: { array: { values: [{ text: 'thermostat' }] } },
    }),
    () => true,
  );
  reply.resolve({ status: 0, data: [{}] });
  await pending;
});

test('a full poll preserves a newer image while still removing other absent traits', async (context) => {
  let flow = await cameraSetup(context, { registerPush: pushRegistration });
  let newer = flow.url.replace('/fixture', '/newer');
  await flow.pushes[0].options.onData(
    { uuid: { value: 'camera' }, category: [captureCategory(newer, 200), category('transient', { temporary: { boolean: true } })] },
    () => true,
  );
  flow.transports[0].command.mock.mockImplementation(async (_prefix, _service, method) => ({
    status: 0,
    data: [
      method === 'GetHomeGraph'
        ? flow.graph
        : {
            device: flow.traits.map((state) =>
              state.uuid.value === 'camera' ? { uuid: { value: 'camera' }, category: [captureCategory(flow.url, 100)] } : state,
            ),
          },
    ],
  }));
  await flow.client.refresh();
  let properties = traitValue(flow.client, 'camera', 'cameraStream', 'cameraStreamLiveViewImage').properties.properties;
  assert.equal(properties.find((property) => property.name === 'timestampSeconds').value.number, 200);
  assert.equal(properties.find((property) => property.name === 'imageUrl').value.text, newer);
  assert.equal(traitValue(flow.client, 'camera', 'transient', 'temporary'), undefined);
});

test('initial discovery publishes identity and traits together without a later metadata-only change', async (context) => {
  let response = Promise.withResolvers();
  let batches = [];
  let flow = setup(context, { registerPush: pushRegistration, onData: (batch) => batches.push(batch) });
  flow.graph.homes[0].devices[1].hardware = { model: 'Nest Temperature Sensor' };
  let create = runtime.create;
  runtime.create = (options) => {
    let transport = create(options);
    let command = transport.command;
    transport.command = context.mock.fn((...args) => (args[2] === 'GetUserPreferences' ? response.promise : command(...args)));
    return transport;
  };
  let connect = flow.client.connect();
  await flushPush();
  assert.equal(batches.length, 0, 'discovery must not publish an incomplete identity baseline');
  response.resolve({ status: 0, data: [{ item: { itemRef: { id: 238 }, subtitle: 'Serial no.: FIXTURE123' } }] });
  assert.equal(await connect, true);
  assert.equal(batches.length, 1);
  let sensor = batches[0].changes.find((change) => change.resourceId === 'sensor');
  assert.deepEqual(sensor.value.technicalInformation, { serialNumber: 'FIXTURE123' });
  assert.equal(sensor.fields.has('googleHome'), true);
  await flow.client.refresh();
  assert.equal(batches.length, 1, 'unchanged reconciliation must not emit identity again');
  assert.equal(flow.transports[0].command.mock.calls.filter((call) => call.arguments[2] === 'GetUserPreferences').length, 1);
});

test('accepted metadata is reused while push telemetry survives a concurrent discovery read', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  await flow.client.connect();
  let transport = flow.transports[0];
  let command = transport.command;
  let preference = Promise.withResolvers();
  transport.command = context.mock.fn((...args) => (args[2] === 'GetUserPreferences' ? preference.promise : command(...args)));
  flow.graph.homes[0].devices[1].hardware = { model: 'Nest Temperature Sensor' };
  let refresh = flow.client.refresh();
  await flushPush();
  await flow.pushes[0].options.onData(pushed('sensor', 'temperatureSetting', { ambientAirTemperatureC: { number: 22.5 } }), () => true);
  preference.resolve({ status: 0, data: [{ item: { itemRef: { id: 238 }, subtitle: 'Serial no.: OVERLAP123' } }] });
  await refresh;
  assert.equal(flow.client.resources.get('sensor').value.technicalInformation.serialNumber, 'OVERLAP123');
  assert.equal(traitValue(flow.client, 'sensor', 'temperatureSetting', 'ambientAirTemperatureC').number, 22.5);
  await flow.client.refresh();
  assert.equal(transport.command.mock.calls.filter((call) => call.arguments[2] === 'GetUserPreferences').length, 1);
});

for (let type of ['CAMERA', 'DOORBELL']) {
  for (let enabled of [true, false]) {
    test('HomeGraph camera power sends an explicit wrapped boolean: ' + type + ' enabled=' + enabled, async (context) => {
      let flow = setup(context);
      flow.graph.homes[0].devices.push(device('camera', type));
      flow.traits.push({ uuid: { value: 'camera' }, category: [category('onOff', { onOff: { boolean: !enabled } })] });
      await flow.client.connect();
      let before = structuredClone(flow.client.resources.get('camera'));
      await flow.client.set('camera', { streaming_enabled: enabled });
      let calls = flow.transports[0].command.mock.calls.filter((call) => call.arguments[2] === 'UpdateCameraProperty');
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].arguments.slice(1, 4), [
        'CameraService',
        'UpdateCameraProperty',
        { hgsDeviceId: 'camera', properties: { streamingEnabled: { value: enabled } } },
      ]);
      assert.deepEqual(flow.client.resources.get('camera'), before, 'only observed updates change the cache');
    });
  }
}

test('HomeGraph filters linked devices before identity checks, limits and trait reads', async (context) => {
  let flow = setup(context);
  let linked = Array.from({ length: 1100 }, (_, index) => ({
    ...device('linked-' + index, 'THERMOSTAT'),
    id: { googleUuid: 'linked-' + index, thirdPartyId: { idType: 'home-assistant', id: 'linked-' + index } },
  }));
  flow.graph.homes[0].devices.unshift(...linked);
  flow.graph.homes[0].rooms = [{ uuid: 'room', devices: linked }];
  flow.graph.unassignedDevices = [{ type: 'action.devices.types.TV', id: { thirdPartyId: { idType: 'cast', id: 'cast-id' } } }];
  await flow.client.connect();
  assert.deepEqual([...flow.client.resources.keys()], ['thermostat', 'sensor', 'lock']);
  let reads = flow.transports[0].command.mock.calls.filter((call) => call.arguments[2] === 'GetTraits');
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0].arguments[3].deviceIds, [{ uuid: 'thermostat' }, { uuid: 'sensor' }, { uuid: 'lock' }]);
  await assert.rejects(flow.client.set('linked-0', { hvac_mode: 'heat' }));
});

for (let invalid of ['value', 'type', 'provider', 'missing-trait', 'transport', 'replacement']) {
  test('HomeGraph camera power rejects ' + invalid, async (context) => {
    let flow = setup(context);
    let camera = device('camera', invalid === 'type' ? 'LIGHT' : 'CAMERA');
    if (invalid === 'provider') {
      camera.id.thirdPartyId.idType = 'other-provider';
    }
    flow.graph.homes[0].devices.push(camera);
    if (invalid !== 'provider') {
      flow.traits.push({
        uuid: { value: 'camera' },
        category: invalid === 'missing-trait' ? [] : [category('onOff', { onOff: { boolean: true } })],
      });
    }
    await flow.client.connect();
    let command = flow.transports[0].command;
    command.mock.mockImplementation(async (_prefix, _service, method) => {
      assert.equal(method, 'UpdateCameraProperty');
      if (invalid === 'replacement') {
        let replacement = structuredClone(flow.client.resources.get('camera'));
        replacement.device.id.thirdPartyId.id = 'replacement-camera';
        flow.client.resources.set('camera', replacement);
      }
      return invalid === 'transport' ? { status: 7, data: [] } : { status: 0, data: [{}] };
    });
    let count = command.mock.callCount();
    await assert.rejects(
      flow.client.set('camera', { streaming_enabled: invalid === 'value' ? 'false' : false }),
      invalid === 'provider' ? /available authorised device account/ : AggregateError,
    );
    assert.equal(command.mock.callCount() - count, ['transport', 'replacement'].includes(invalid) === true ? 1 : 0);
  });
}

test('HomeGraph seeds weather at discovery, retains it through reconciliation and refreshes when the location moves', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  let transport = flow.transports[0];
  let weatherCalls = 0;
  transport.command.mock.mockImplementation(async (prefix, service, method) => {
    if (method === 'GetOutdoorWeatherInfo') {
      weatherCalls++;
      return { status: 0, data: [{ weather: { temperatureC: {}, description: 'Cloudy' } }] };
    }
    return { status: 0, data: [structuredClone(method === 'GetHomeGraph' ? flow.graph : { device: flow.traits })] };
  });
  flow.graph.homes[0].address = { coordinates: { latitude: 1, longitude: 2 } };
  await flow.client.refresh();
  assert.deepEqual(flow.client.homes.get('home').weather, { current_temperature: 0, condition: 'Cloudy' });
  assert.equal(weatherCalls, 1);
  await flow.client.refresh();
  assert.equal(weatherCalls, 1, 'Graph reconciliation must not poll weather repeatedly');
  flow.graph.homes[0].address.coordinates.latitude = 3;
  await flow.client.refresh();
  assert.equal(weatherCalls, 2);
  assert.equal(transport.command.mock.calls.findLast((call) => call.arguments[2] === 'GetOutdoorWeatherInfo').arguments[3].latitude, 3);
});

test('a weather failure leaves HomeGraph discovery usable and retries on the next read', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  let transport = flow.transports[0];
  transport.command.mock.mockImplementation(async (prefix, service, method) =>
    method === 'GetOutdoorWeatherInfo'
      ? { status: 7, data: [] }
      : { status: 0, data: [structuredClone(method === 'GetHomeGraph' ? flow.graph : { device: flow.traits })] },
  );
  flow.graph.homes[0].address = { coordinates: { latitude: 1, longitude: 2 } };
  await flow.client.refresh();
  assert.equal(flow.client.resources.size, 3);
  assert.equal(flow.client.homes.get('home').weather, undefined);
  let calls = transport.command.mock.calls.filter((call) => call.arguments[2] === 'GetOutdoorWeatherInfo').length;
  await flow.client.refresh();
  assert.equal(transport.command.mock.calls.filter((call) => call.arguments[2] === 'GetOutdoorWeatherInfo').length, calls + 1);
});

for (let model of ['Heat Link E', 'HEAT_LINK', 'Nest Heat-Link', 'HeatLink']) {
  test('Heat Link discovery reads its own technical identity and retains its thermostat reference: ' + model, async (context) => {
    let reads = [];
    let flow = sensorPreferences(context, async (...args) => {
      reads.push(args);
      return {
        status: 0,
        data: [
          {
            item: {
              itemRef: { associatedId: { value: 'sensor' } },
              subitems: [
                { itemRef: { id: 238 }, subtitle: 'Serial number: HEATLINK123<br/>Software: 1.2.3', appLink: 'private-settings-link' },
              ],
            },
          },
        ],
      };
    });
    flow.graph.homes[0].devices[1].hardware = { model, softwareVersion: '1.2.3' };
    flow.graph.homes[0].devices[1].parentDevice = { googleUuid: 'thermostat' };
    await flow.client.connect();
    await flushPush();
    let resource = flow.client.resources.get('sensor');
    assert.equal(resource.metadata.type, 'Heatlink');
    assert.equal(resource.value.googleHome.hardware.softwareVersion, '1.2.3');
    assert.deepEqual(resource.value.googleHome.parentDevice, { googleUuid: 'thermostat' });
    assert.deepEqual(resource.value.technicalInformation, { serialNumber: 'HEATLINK123' });
    assert.equal(reads.length, 1);
    assert.deepEqual(reads[0][3], {
      structureId: 'home',
      pageCode: [25],
      uuid: { value: 'sensor' },
      clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT,
    });
    assert.equal(JSON.stringify(resource.value).includes('private-settings-link'), false);
  });
}

for (let variant of ['display name only', 'different device type', 'different provider']) {
  test('Heat Link discovery requires Nest SENSOR hardware identity: ' + variant, async (context) => {
    let reads = [];
    let flow = sensorPreferences(context, async (...args) => {
      reads.push(args);
      return { status: 0, data: [] };
    });
    let device = flow.graph.homes[0].devices[1];
    device.displayName = 'Heat Link';
    device.hardware = { model: variant === 'display name only' ? 'Unidentified sensor' : 'Heat Link E' };
    if (variant === 'different device type') {
      device.type = 'action.devices.types.LIGHT';
    }
    if (variant === 'different provider') {
      device.id.thirdPartyId.idType = 'third-party';
      flow.traits = flow.traits.filter((state) => state.uuid.value !== 'sensor');
    }
    await flow.client.connect();
    await flushPush();
    assert.notEqual(flow.client.resources.get('sensor')?.metadata.type, 'Heatlink');
    assert.equal(reads.length, 0, 'a display name or unrelated device must not trigger Heat Link identity reads');
  });
}

test('ordinary HomeGraph reads and writes retain the transport single-attempt default', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  let transport = flow.transports[0];
  for (let call of transport.command.mock.calls) {
    assert.deepEqual(call.arguments[4], call.arguments[2] === 'GetHomeGraph' ? { timeout: 30000 } : {});
  }
  await flow.client.set('lock', { bolt_lock: true });
  assert.deepEqual(transport.command.mock.calls.at(-1).arguments[4], {});
  transport.command = context.mock.fn(async () => ({ status: 14 }));
  await assert.rejects(flow.client.refresh(), /GetHomeGraph request failed/);
  assert.equal(transport.command.mock.callCount(), 1);
  assert.deepEqual(transport.command.mock.calls[0].arguments[4], { timeout: 30000 });
});

for (let ready of [false, true]) {
  test('push status preserves discovery retry deadline and backoff: ready=' + ready, async (context) => {
    let flow = setup(context, { poll: true, registerPush: pushRegistration });
    await flow.client.connect();
    let push = flow.pushes[0];
    push.options.onStatus(ready !== true);
    let transport = flow.transports[0];
    transport.command = context.mock.fn(async () => ({ status: 14 }));
    await assert.rejects(flow.client.refresh(), /GetHomeGraph request failed/);
    await assert.rejects(flow.client.refresh(), /GetHomeGraph request failed/);
    assert.equal(transport.command.mock.callCount(), 2);

    context.mock.timers.tick(3000);
    push.options.onStatus(ready);
    context.mock.timers.tick(6999);
    await flushPush();
    assert.equal(transport.command.mock.callCount(), 2, 'push status must not shorten or replace the ten-second deadline');
    context.mock.timers.tick(1);
    await flushPush();
    assert.equal(transport.command.mock.callCount(), 3, 'the original retry deadline remains active');

    context.mock.timers.tick(19999);
    await flushPush();
    assert.equal(transport.command.mock.callCount(), 3);
    context.mock.timers.tick(1);
    await flushPush();
    assert.equal(transport.command.mock.callCount(), 4, 'the next failure continues the twenty-second backoff');
  });
}

for (let useHomeGraph of [undefined, false]) {
  test('Nest-scoped Google Home accounts do not register a HomeGraph push receiver: ' + String(useHomeGraph), async (context) => {
    let flow = setup(context, { storagePath: '/fixture/private-storage' });
    flow.session.account.type = ACCOUNT_TYPE.GOOGLE_HOME;
    flow.session.account.useHomeGraph = useHomeGraph;
    await flow.client.connect();
    assert.equal(flow.pushes.length, 0);
  });
}

test('empty full discovery publishes its completion once per connection without ordinary unchanged notifications', async (context) => {
  let batches = [];
  let flow = setup(context, { onData: (batch) => batches.push(batch) });
  flow.graph = { homes: [], unassignedDevices: [] };
  flow.traits = [];
  await flow.client.connect();
  assert.equal(batches.length, 1);
  assert.equal(batches[0].discoveryComplete, true);
  assert.deepEqual(batches[0].changes, []);
  await flow.client.refresh();
  assert.equal(batches.length, 1);
  flow.client.disconnect();
  await flow.client.connect();
  assert.equal(batches.length, 2);
  assert.equal(batches[1].discoveryComplete, true);
});

test('identity-only discovery skips weather, push registration and polling', async (context) => {
  let flow = setup(context, { discoveryOnly: true, poll: true });
  flow.session.account.type = ACCOUNT_TYPE.GOOGLE_HOME;
  flow.session.account.useHomeGraph = true;
  flow.graph.homes[0].address = { coordinates: { latitude: 1, longitude: 2 } };
  await flow.client.connect();
  assert.equal(flow.client.resources.size, 3);
  assert.equal(flow.pushes.length, 0);
  assert.equal(
    flow.transports[0].command.mock.calls.some((call) => call.arguments[2] === 'GetOutdoorWeatherInfo'),
    false,
  );
  let calls = flow.transports[0].command.mock.callCount();
  context.mock.timers.tick(600000);
  await setImmediate();
  assert.equal(flow.transports[0].command.mock.callCount(), calls);
});

test('HomeGraph retains hardware revisions in discovery metadata and publishes revision changes', async (context) => {
  let batches = [];
  let flow = setup(context, { onData: (batch) => batches.push(batch) });
  flow.graph.homes[0].devices[0].hardware = { manufacturer: 'Nest', hardwareVersion: 'REV2', softwareVersion: '1.2.3' };
  await flow.client.connect();
  assert.deepEqual(flow.client.resources.get('thermostat').value.googleHome.hardware, {
    manufacturer: 'Nest',
    hardwareVersion: 'REV2',
    softwareVersion: '1.2.3',
  });
  assert.equal(batches[0].changes.find((change) => change.resourceId === 'thermostat').value.googleHome.hardware.hardwareVersion, 'REV2');
  assert.equal(flow.transports[0].command.mock.calls.filter((call) => call.arguments[2] === 'GetUserPreferences').length, 0);
  flow.graph.homes[0].devices[0].hardware.hardwareVersion = 'REV3';
  await flow.client.refresh();
  assert.equal(batches[1].changes.find((change) => change.resourceId === 'thermostat').value.googleHome.hardware.hardwareVersion, 'REV3');
  assert.equal(flow.client.resources.get('thermostat').value.googleHome.hardware.softwareVersion, '1.2.3');
});

// Fabricated thermostat preferences exercise the initial humidity baseline, not equipment activity.
for (let [type, enabled, target] of [
  ['humidifier', true, 35],
  ['dehumidifier', false, 65],
  ['none', undefined, undefined],
]) {
  test('thermostat discovery retains validated humidity settings: ' + type, async (context) => {
    let reads = [];
    let flow = sensorPreferences(context, async (...args) => {
      reads.push(args[3].pageCode[0]);
      return {
        status: 0,
        data: [
          {
            item: {
              itemRef: { associatedId: { value: 'thermostat' } },
              subitems: [
                { itemRef: { id: 238 }, subtitle: 'Serial no.: HUMIDITYFIXTURE' },
                {
                  itemRef: { id: 441 },
                  appLink:
                    'googlehome://settings/humidity?' +
                    new URLSearchParams({ type, enabled: String(enabled), humidity_level: String(target), private: 'fixture-secret' }),
                },
              ],
            },
          },
        ],
      };
    });
    flow.graph.homes[0].devices[0].hardware = { model: 'Nest Thermostat E' };
    delete flow.graph.homes[0].devices[1].hardware;
    await flow.client.connect();
    let resource = flow.client.resources.get('thermostat');
    assert.deepEqual(resource.value.humiditySettings, type === 'none' ? { type } : { type, enabled, target });
    assert.equal(JSON.stringify(resource.value).includes('fixture-secret'), false);
    assert.equal(Object.hasOwn(resource.value.humiditySettings, 'active'), false);
    await flow.client.refresh();
    assert.deepEqual(reads, [18], 'ordinary refresh must not add a humidity preference polling loop');
    assert.deepEqual(flow.client.resources.get('thermostat').value.humiditySettings, resource.value.humiditySettings);
  });
}
for (let invalid of ['malformed', 'foreign page', 'foreign item', 'duplicate', 'invalid target', 'failure', 'stale token']) {
  test('humidity discovery retains the thermostat when preferences are ' + invalid, async (context) => {
    let flow = sensorPreferences(context, async () => {
      let entry = { itemRef: { id: 441 }, appLink: 'googlehome://humidity?type=humidifier&enabled=true&humidity_level=35' };
      let item = { subitems: [{ itemRef: { id: 238 }, subtitle: 'Serial no.: HUMIDITYFIXTURE' }, entry] };
      if (invalid === 'malformed') {
        entry.appLink = 'fixture-secret';
      }
      if (invalid === 'foreign page') {
        item.itemRef = { associatedId: { value: 'foreign' } };
      }
      if (invalid === 'foreign item') {
        entry.itemRef.associatedId = { value: 'foreign' };
      }
      if (invalid === 'duplicate') {
        item.subitems.push(structuredClone(entry));
      }
      if (invalid === 'invalid target') {
        entry.appLink += '0';
      }
      if (invalid === 'failure') {
        return { status: 14, data: [], message: 'fixture-secret' };
      }
      if (invalid === 'stale token') {
        flow.session.account.oauth2 = 'replacement';
      }
      return { status: 0, data: [{ item }] };
    });
    flow.graph.homes[0].devices[0].hardware = { model: 'Nest Thermostat E' };
    delete flow.graph.homes[0].devices[1].hardware;
    await flow.client.connect();
    if (invalid === 'stale token') {
      assert.equal(flow.client.resources.size, 0, 'superseded discovery must not commit');
    } else {
      let technical = flow.client.resources.get('thermostat').value.technicalInformation;
      assert.equal(technical?.serialNumber, ['foreign page', 'failure'].includes(invalid) === true ? undefined : 'HUMIDITYFIXTURE');
      assert.equal(flow.client.resources.get('thermostat').value.humiditySettings, undefined);
    }
  });
}

// Preference captures establish Nightly Promise states 1=On and 2=Off, independently of brightness.
test('Protect preferences collect once per connection without polling or exposing page text', async (context) => {
  let now = 1000000;
  context.mock.method(Date, 'now', () => now);
  let flow = setup(context);
  flow.graph.homes[0].devices.push(device('protect', 'SMOKE_DETECTOR'));
  flow.traits.push({ uuid: { value: 'protect' }, category: [] });
  flow.preferences = {
    item: {
      itemRef: { associatedId: { value: 'protect' } },
      subitems: [
        {
          itemRef: { id: 2101 },
          selected: { state: 1 },
          subtitle: 'PRIVATE_PAGE_TEXT',
          appLink: 'https://example.test/?token=FABRICATED_TOKEN',
        },
        { itemRef: { id: 2099 }, selected: { state: 2 } },
      ],
    },
  };
  assert.equal(await flow.client.connect(), true);
  let readCalls = () => flow.transports[0].command.mock.calls.filter((call) => call.arguments[2] === 'GetUserPreferences');
  assert.equal(readCalls().length, 1);
  assert.deepEqual(readCalls()[0].arguments[3], {
    structureId: 'home',
    uuid: { value: 'protect' },
    pageCode: [198],
    clientContext: GOOGLE_HOME_CLIENT_ENVIRONMENT,
  });
  assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 1 });
  assert.equal(JSON.stringify(flow.client.resources.get('protect').value).includes('PRIVATE_PAGE_TEXT'), false);
  assert.equal(JSON.stringify(flow.client.resources.get('protect').value).includes('FABRICATED_TOKEN'), false);
  flow.preferences.item.subitems[0].selected.state = 2;
  now += 29999;
  await flow.client.refresh();
  assert.equal(readCalls().length, 1);
  assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 1 });
  for (let state of [2, 1, 99]) {
    now += 30000;
    flow.preferences.item.subitems[0].selected.state = state;
    await flow.client.refresh();
    assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 1 });
  }
  assert.equal(readCalls().length, 1);
});

for (let kind of ['foreign-root', 'foreign-item', 'duplicate', 'oversized']) {
  test('Protect preference collection rejects invalid or ambiguous data: ' + kind, async (context) => {
    let flow = setup(context);
    flow.graph.homes[0].devices.push(device('protect', 'SMOKE_DETECTOR'));
    flow.traits.push({ uuid: { value: 'protect' }, category: [] });
    let item = { itemRef: { id: 2101 }, selected: { state: 2 } };
    flow.preferences = { item: { subitems: [item] } };
    if (kind === 'foreign-root') {
      flow.preferences.item.itemRef = { associatedId: { value: 'other-account-device' } };
    }
    if (kind === 'foreign-item') {
      item.itemRef.associatedId = { value: 'other-account-device' };
    }
    if (kind === 'duplicate') {
      flow.preferences.item.subitems.push(structuredClone(item));
    }
    if (kind === 'oversized') {
      flow.preferences.item.subitems = Array.from({ length: 4096 }, () => ({ itemRef: { id: 2100 } }));
    }
    await flow.client.connect();
    assert.equal(flow.client.resources.get('protect').value.protectSettings?.nightlyPromise, undefined);
    let transport = flow.transports[0];
    let calls = transport.command.mock.callCount();
    await assert.rejects(flow.client.set('protect', { ntp_green_led_enable: false }));
    assert.equal(transport.command.mock.callCount(), calls);
    await flow.client.refresh();
    assert.equal(transport.command.mock.calls.filter((call) => call.arguments[2] === 'GetUserPreferences').length, 1);
  });
}

test('superseded OAuth cannot apply a late Protect preference response', async (context) => {
  let now = 1000000;
  context.mock.method(Date, 'now', () => now);
  let flow = setup(context);
  flow.graph.homes[0].devices.push(device('protect', 'SMOKE_DETECTOR'));
  flow.traits.push({ uuid: { value: 'protect' }, category: [] });
  flow.preferences = { item: { itemRef: { id: 2101 }, selected: { state: 1 } } };
  await flow.client.connect();
  let resolve = undefined;
  let transport = flow.transports[0];
  let command = transport.command;
  transport.command = context.mock.fn((...args) =>
    args[2] === 'SetUserPreferences'
      ? new Promise((done) => {
          resolve = done;
        })
      : command(...args),
  );
  now += 30000;
  let pending = flow.client.set('protect', { ntp_green_led_enable: false });
  let rejected = assert.rejects(pending);
  await setImmediate();
  assert.equal(typeof resolve, 'function');
  flow.session.account.oauth2 = 'replacement-oauth-fixture';
  resolve({ status: 0, data: [{ item: { itemRef: { id: 2101 }, selected: { state: 2 } } }] });
  await rejected;
  assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 1 });
});

test('Nightly Promise uses the normal SET handler without rereads or cached-state changes', async (context) => {
  let batches = [];
  let flow = setup(context, { onData: (batch) => batches.push(batch) });
  flow.graph.homes[0].devices.push(device('protect', 'SMOKE_DETECTOR'));
  flow.traits.push({ uuid: { value: 'protect' }, category: [] });
  flow.preferences = { item: { itemRef: { id: 2101 }, selected: { state: 1 }, subtitle: 'PRIVATE_PAGE_TEXT' } };
  await flow.client.connect();
  let transport = flow.transports[0];
  let calls = transport.command.mock.callCount();
  let before = structuredClone(flow.client.resources.get('protect').value);
  let notifications = batches.length;
  for (let value of [false, true]) {
    await flow.client.set('protect', { ntp_green_led_enable: value });
    let write = transport.command.mock.calls.at(-1).arguments;
    assert.equal(write[1], 'UsersService');
    assert.equal(write[2], 'SetUserPreferences');
    assert.deepEqual(write[3], {
      clientContext: {
        platform: 1,
        android: { appVersion: GOOGLE_HOME_APP_VERSION },
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      structureId: 'home',
      pageCode: 198,
      deviceId: { uuid: 'protect' },
      updates: [{ itemRef: { id: 2101 }, selected: { state: value === true ? 1 : 2 } }],
    });
    assert.deepEqual(flow.client.resources.get('protect').value, before);
  }
  assert.equal(transport.command.mock.callCount(), calls + 2);
  assert.equal(batches.length, notifications);
  assert.equal(JSON.stringify(batches).includes('PRIVATE_PAGE_TEXT'), false);
  let command = transport.command;
  transport.command = context.mock.fn((...args) =>
    args[2] === 'SetUserPreferences' ? Promise.resolve({ status: 7, data: [] }) : command(...args),
  );
  await assert.rejects(flow.client.set('protect', { ntp_green_led_enable: false }));
  assert.deepEqual(flow.client.resources.get('protect').value, before);
});

test('Nightly Promise rejects invalid values and non-Protect targets before network writes', async (context) => {
  let flow = setup(context);
  flow.graph.homes[0].devices.push(device('protect', 'SMOKE_DETECTOR'));
  flow.traits.push({ uuid: { value: 'protect' }, category: [] });
  await flow.client.connect();
  let calls = flow.transports[0].command.mock.callCount();
  for (let value of [0, 1, 'true', null]) {
    await assert.rejects(flow.client.set('protect', { ntp_green_led_enable: value }));
  }
  await assert.rejects(flow.client.set('thermostat', { ntp_green_led_enable: true }));
  assert.equal(flow.transports[0].command.mock.callCount(), calls);
});

test('Protect modes bursts coalesce one owned preference read and publish the resulting selection', async (context) => {
  let batches = [];
  let flow = setup(context, { registerPush: pushRegistration, onData: (batch) => batches.push(batch) });
  flow.graph.homes[0].devices.push(device('protect', 'SMOKE_DETECTOR'), device('protect2', 'SMOKE_DETECTOR'));
  flow.traits.push({ uuid: { value: 'protect' }, category: [] }, { uuid: { value: 'protect2' }, category: [] });
  flow.preferences = { item: { itemRef: { id: 2101 }, selected: { state: 1 } } };
  await flow.client.connect();
  let push = flow.pushes.at(-1);
  let transport = flow.transports[0];
  let preferences = () => transport.command.mock.calls.filter((call) => call.arguments[2] === 'GetUserPreferences');
  assert.equal(preferences().length, 2);
  let mode = (id) => pushed(id, 'modes', { currentModeSetting: { text: 'Medium' } });
  flow.preferences.item.selected.state = 2;
  await push.options.onData(mode('protect'), () => true);
  context.mock.timers.tick(100);
  await push.options.onData(mode('protect'), () => true);
  context.mock.timers.tick(100);
  await push.options.onData(mode('protect'), () => true);
  context.mock.timers.tick(249);
  await flushPush();
  assert.equal(preferences().length, 2);
  context.mock.timers.tick(1);
  await flushPush();
  assert.equal(preferences().length, 3);
  assert.equal(preferences().at(-1).arguments[3].uuid.value, 'protect');
  assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 2 });
  assert.deepEqual(flow.client.resources.get('protect2').value.protectSettings, { nightlyPromise: 1 });
  assert.equal(
    batches.some((batch) =>
      batch.changes.some(
        (change) =>
          change.resourceId === 'protect' &&
          change.fields?.has('protectSettings') === true &&
          change.value.protectSettings?.nightlyPromise === 2,
      ),
    ),
    true,
  );
  await flow.client.refresh();
  context.mock.timers.tick(1000);
  await flushPush();
  assert.equal(preferences().length, 3, 'ordinary reconciliation does not poll preferences');
  await push.options.onData(pushed('protect', 'deviceStatus', { online: { boolean: true } }), () => true);
  await push.options.onData(mode('thermostat'), () => true);
  context.mock.timers.tick(250);
  await flushPush();
  assert.equal(preferences().length, 3);
});

test('Protect pushes during an in-flight preference read request one follow-up without losing the latest state', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  flow.graph.homes[0].devices.push(device('protect', 'SMOKE_DETECTOR'));
  flow.traits.push({ uuid: { value: 'protect' }, category: [] });
  flow.preferences = { item: { itemRef: { id: 2101 }, selected: { state: 1 } } };
  await flow.client.connect();
  let transport = flow.transports[0];
  let command = transport.command;
  let resolve = undefined;
  let reads = 0;
  transport.command = context.mock.fn((...args) => {
    if (args[2] === 'GetUserPreferences' && reads++ === 0) {
      return new Promise((done) => {
        resolve = done;
      });
    }
    return command(...args);
  });
  let push = flow.pushes.at(-1);
  let mode = pushed('protect', 'modes', { currentModeSetting: { text: 'Medium' } });
  await push.options.onData(mode, () => true);
  context.mock.timers.tick(250);
  await flushPush();
  assert.equal(typeof resolve, 'function');
  await push.options.onData(mode, () => true);
  await push.options.onData(mode, () => true);
  context.mock.timers.tick(500);
  assert.equal(reads, 1);
  resolve({ status: 0, data: [{ item: { itemRef: { id: 2101 }, selected: { state: 2 } } }] });
  await flushPush();
  assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 2 });
  context.mock.timers.tick(250);
  await flushPush();
  assert.equal(reads, 2);
  assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 1 });
});

for (let stage of ['queued', 'in-flight']) {
  test('disconnect retires ' + stage + ' Protect preference work', async (context) => {
    let flow = setup(context, { registerPush: pushRegistration });
    flow.graph.homes[0].devices.push(device('protect', 'SMOKE_DETECTOR'));
    flow.traits.push({ uuid: { value: 'protect' }, category: [] });
    flow.preferences = { item: { itemRef: { id: 2101 }, selected: { state: 1 } } };
    await flow.client.connect();
    let transport = flow.transports[0];
    let command = transport.command;
    let resolve = undefined;
    let reads = 0;
    transport.command = context.mock.fn((...args) =>
      args[2] === 'GetUserPreferences'
        ? new Promise((done) => {
            reads++;
            resolve = done;
          })
        : command(...args),
    );
    await flow.pushes.at(-1).options.onData(pushed('protect', 'modes', {}), () => true);
    if (stage === 'in-flight') {
      context.mock.timers.tick(250);
      await flushPush();
    }
    flow.client.disconnect();
    if (resolve !== undefined) {
      resolve({ status: 0, data: [{ item: { itemRef: { id: 2101 }, selected: { state: 2 } } }] });
    }
    context.mock.timers.tick(1000);
    await flushPush();
    assert.equal(reads, stage === 'queued' ? 0 : 1);
    assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 1 });
  });
}

test('Protect preference updates accepted during reconciliation survive the older full snapshot', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  flow.graph.homes[0].devices.push(device('protect', 'SMOKE_DETECTOR'));
  flow.traits.push({ uuid: { value: 'protect' }, category: [] });
  flow.preferences = { item: { itemRef: { id: 2101 }, selected: { state: 1 } } };
  await flow.client.connect();
  flow.graph.homes[0].devices[1].hardware = { model: 'Nest Temperature Sensor' };
  let transport = flow.transports[0];
  let command = transport.command;
  let resolve = undefined;
  transport.command = context.mock.fn((...args) =>
    args[2] === 'GetUserPreferences' && args[3].pageCode[0] === 172
      ? new Promise((done) => {
          resolve = done;
        })
      : command(...args),
  );
  let refresh = flow.client.refresh();
  await flushPush();
  assert.equal(typeof resolve, 'function');
  flow.preferences.item.selected.state = 2;
  await flow.pushes.at(-1).options.onData(pushed('protect', 'modes', {}), () => true);
  context.mock.timers.tick(250);
  await flushPush();
  assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 2 });
  resolve({ status: 0, data: [{ item: { itemRef: { id: 238, associatedId: { value: 'sensor' } }, subtitle: 'Serial no.: SENSORTEST' } }] });
  await refresh;
  assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 2 });
});

test('transient Protect push failures retain state and reconcile after one minute despite more pushes', async (context) => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  let flow = setup(context, { registerPush: pushRegistration });
  flow.graph.homes[0].devices.push(device('protect', 'SMOKE_DETECTOR'));
  flow.traits.push({ uuid: { value: 'protect' }, category: [] });
  flow.preferences = { item: { itemRef: { id: 2101 }, selected: { state: 1 } } };
  await flow.client.connect();
  let transport = flow.transports[0];
  let command = transport.command;
  let failed = true;
  let reads = 0;
  transport.command = context.mock.fn((...args) => {
    if (args[2] === 'GetUserPreferences') {
      reads++;
      if (failed === true) {
        return Promise.resolve({ status: 14, data: [] });
      }
    }
    return command(...args);
  });
  let modes = pushed('protect', 'modes', {});
  await flow.pushes.at(-1).options.onData(modes, () => true);
  context.mock.timers.tick(250);
  await flushPush();
  assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 1 });
  now += 59999;
  failed = false;
  flow.preferences.item.selected.state = 2;
  await flow.pushes.at(-1).options.onData(modes, () => true);
  context.mock.timers.tick(250);
  await flushPush();
  await flow.client.refresh();
  assert.equal(reads, 1);
  now++;
  await flow.client.refresh();
  assert.equal(reads, 2);
  assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 2 });
});

test('generic push invalidation bursts trigger one delayed full refresh', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  await flow.client.connect();
  let push = flow.pushes.at(-1);
  let reads = () => flow.transports[0].command.mock.calls.filter((call) => call.arguments[2] === 'GetHomeGraph').length;
  for (let index = 0; index < 3; index++) {
    push.options.onRefresh(() => true);
    context.mock.timers.tick(50);
  }
  context.mock.timers.tick(199);
  await flushPush();
  assert.equal(reads(), 1);
  context.mock.timers.tick(1);
  await flushPush();
  assert.equal(reads(), 2);
  context.mock.timers.tick(10000);
  await flushPush();
  assert.equal(reads(), 2);
});

test('generic push refreshes retain one follow-up when invalidated during a read', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  await flow.client.connect();
  let transport = flow.transports[0];
  let command = transport.command;
  let resolve = undefined;
  let reads = 0;
  transport.command = context.mock.fn((...args) => {
    if (args[2] === 'GetHomeGraph' && reads++ === 0) {
      return new Promise((done) => {
        resolve = done;
      });
    }
    return command(...args);
  });
  let push = flow.pushes.at(-1);
  push.options.onRefresh(() => true);
  context.mock.timers.tick(250);
  await flushPush();
  assert.equal(reads, 1);
  for (let index = 0; index < 3; index++) {
    push.options.onRefresh(() => true);
  }
  resolve({ status: 0, data: [structuredClone(flow.graph)] });
  await flushPush();
  context.mock.timers.tick(250);
  await flushPush();
  assert.equal(reads, 2);
});

test('a generic invalidation during existing discovery reads again after that older snapshot', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  await flow.client.connect();
  let transport = flow.transports[0];
  let command = transport.command;
  let resolve = undefined;
  let reads = 0;
  transport.command = context.mock.fn((...args) => {
    if (args[2] === 'GetHomeGraph' && reads++ === 0) {
      return new Promise((done) => {
        resolve = done;
      });
    }
    return command(...args);
  });
  let pending = flow.client.refresh();
  await flushPush();
  flow.pushes.at(-1).options.onRefresh(() => true);
  context.mock.timers.tick(250);
  await flushPush();
  assert.equal(reads, 1);
  resolve({ status: 0, data: [structuredClone(flow.graph)] });
  await pending;
  await flushPush();
  assert.equal(reads, 2);
});

for (let retired of ['disconnect', 'token', 'receiver']) {
  test('queued generic push refresh is discarded after ' + retired, async (context) => {
    let flow = setup(context, { registerPush: pushRegistration });
    await flow.client.connect();
    let push = flow.pushes.at(-1);
    let live = true;
    push.options.onRefresh(() => live);
    if (retired === 'disconnect') {
      flow.client.disconnect();
    }
    if (retired === 'token') {
      flow.session.account.oauth2 = 'replacement-token';
    }
    if (retired === 'receiver') {
      live = false;
    }
    let calls = flow.transports[0].command.mock.callCount();
    context.mock.timers.tick(250);
    await flushPush();
    assert.equal(flow.transports[0].command.mock.callCount(), calls);
  });
}

// Device-scoped temperature-unit requests using the verified Foyer options.
for (let [unit, selected, cleared] of [
  ['C', 275, 276],
  ['f', 276, 275],
]) {
  test('temperature units send one device preference command: ' + unit, async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    let before = structuredClone(flow.client.resources.get('thermostat'));
    let offset = flow.transports[0].command.mock.callCount();
    await flow.client.set('thermostat', { temperature_scale: unit });
    let calls = flow.transports[0].command.mock.calls.slice(offset).map((call) => call.arguments);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(1, 4), [
      'UsersService',
      'SetUserPreferences',
      {
        clientContext: { platform: 1, android: { appVersion: '4.41.28.1' }, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
        structureId: 'home',
        pageCode: 18,
        deviceId: { uuid: 'thermostat' },
        updates: [
          { itemRef: { id: selected }, selected: { state: 1 } },
          { itemRef: { id: cleared }, selected: { state: 2 } },
        ],
      },
    ]);
    assert.deepEqual(flow.client.resources.get('thermostat'), before);
  });
}

test('temperature units reject invalid values and non-thermostat targets without network requests', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  let count = flow.transports[0].command.mock.callCount();
  for (let value of [undefined, null, true, 1, '', 'K']) {
    await assert.rejects(flow.client.set('thermostat', { temperature_scale: value }), AggregateError);
  }
  await assert.rejects(flow.client.set('sensor', { temperature_scale: 'F' }), AggregateError);
  assert.equal(flow.transports[0].command.mock.callCount(), count);
});

for (let result of ['rejected', 'retired']) {
  test('temperature units reject ' + result + ' replies', async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    flow.transports[0].command = context.mock.fn(async () => {
      if (result === 'retired') {
        flow.session.account.oauth2 = 'replacement';
      }
      return { status: result === 'rejected' ? 3 : 0, data: [{}], message: 'FABRICATED_SECRET' };
    });
    await assert.rejects(flow.client.set('thermostat', { temperature_scale: 'F' }), (error) => {
      assert.equal(error.message.includes('FABRICATED_SECRET'), false);
      return error instanceof AggregateError;
    });
    assert.equal(flow.transports[0].command.mock.callCount(), 1);
  });
}

for (let unit of ['C', 'F']) {
  test('combined unit/setpoint writes change units last: ' + unit, async (context) => {
    let flow = setup(context);
    flow.traits[0].category[0].attributes.properties.push({ name: 'temperatureUnit', value: { text: unit } });
    await flow.client.connect();
    let offset = flow.transports[0].command.mock.callCount();
    await flow.client.set('thermostat', { temperature_scale: unit === 'C' ? 'F' : 'C', target_temperature: 25 });
    let calls = flow.transports[0].command.mock.calls.slice(offset).map((call) => call.arguments);
    assert.deepEqual(
      calls.map((call) => call[2]),
      ['UpdateTraits', 'SetUserPreferences'],
    );
    assert.deepEqual(calls[0][3], temperatureRequest({ thermostatTemperatureSetpoint: { number: unit === 'F' ? 77 : 25 } }));
  });
}

// Camera discovery is owned by the account, independently of individual media consumers.
test('camera lookups share one Protobuf-account graph request and retain IDs without starting discovery', async (context) => {
  let flow = setup(context);
  flow.graph = {
    homes: [
      {
        uuid: 'home',
        devices: ['one', 'two'].map((name) => ({
          ...device(name, 'CAMERA'),
          otherIds: {
            otherThirdPartyId: [
              { idType: 'PHX', id: 'DEVICE_' + name },
              { idType: 'CAMERA', id: 'quartz.' + name },
            ],
          },
        })),
      },
    ],
  };
  let [one, two] = await Promise.all([flow.client.getCameraIds('DEVICE_one'), flow.client.getCameraIds('DEVICE_two')]);
  assert.deepEqual(one, { googleDeviceId: 'one', streamingDeviceId: 'DEVICE_one', legacyDeviceId: 'one' });
  assert.deepEqual(two, { googleDeviceId: 'two', streamingDeviceId: 'DEVICE_two', legacyDeviceId: 'two' });
  assert.deepEqual(await flow.client.getCameraIds('one'), one);
  one.googleDeviceId = 'caller-mutation';
  assert.equal((await flow.client.getCameraIds('one')).googleDeviceId, 'one');
  assert.equal(flow.transports.length, 1);
  assert.deepEqual(
    flow.transports[0].command.mock.calls.map((call) => call.arguments[2]),
    ['GetHomeGraph'],
  );
  assert.equal(flow.transports[0].options.uuid, 'account');
  assert.deepEqual(flow.transports[0].command.mock.calls[0].arguments[4], { retry: 2, timeout: 30000 });
  assert.equal(flow.pushes.length, 0);
  assert.equal(flow.session.connect.mock.callCount(), 0);
  assert.equal(flow.client.resources.size, 0);
  flow.client.disconnect();
  assert.equal(flow.transports[0].release.mock.callCount(), 1);
});

test('HomeGraph camera lookups reuse committed discovery with no additional graph request', async (context) => {
  let flow = setup(context);
  flow.graph.homes[0].devices.push({
    ...device('camera', 'CAMERA'),
    otherIds: { otherThirdPartyId: [{ idType: 'PHX', id: 'DEVICE_CAMERA' }] },
  });
  flow.traits.push({ uuid: { value: 'camera' }, category: [] });
  await flow.client.connect();
  let reads = flow.transports[0].command.mock.calls.length;
  assert.deepEqual(await flow.client.get('camera', 'camera_ids'), {
    googleDeviceId: 'camera',
    streamingDeviceId: 'DEVICE_CAMERA',
    legacyDeviceId: undefined,
  });
  assert.equal(flow.transports.length, 1);
  assert.equal(flow.transports[0].command.mock.calls.length, reads);
});

for (let retire of ['refresh', 'disconnect', 'field-test']) {
  test('retired camera ID requests cannot replace current account data: ' + retire, async (context) => {
    let flow = setup(context);
    flow.graph = {
      homes: [{ devices: [{ ...device('camera', 'CAMERA'), otherIds: { otherThirdPartyId: [{ idType: 'PHX', id: 'DEVICE_CAMERA' }] } }] }],
    };
    let create = runtime.create;
    let pending = Promise.withResolvers();
    runtime.create = (options) => {
      let transport = create(options);
      if (flow.transports.length === 1) {
        transport.command = context.mock.fn(() => pending.promise);
      }
      return transport;
    };
    let previous = flow.client.getCameraIds('DEVICE_CAMERA');
    let transport = flow.transports[0];
    if (retire === 'refresh') {
      flow.session.emit('disconnect', true);
      flow.session.account.oauth2 = 'replacement-token';
    } else if (retire === 'disconnect') {
      flow.client.disconnect();
    } else {
      flow.session.account.fieldTest = true;
    }
    let current = await flow.client.getCameraIds('DEVICE_CAMERA');
    assert.equal(current.googleDeviceId, 'camera');
    pending.resolve({ status: 0, data: [{ homes: [{ devices: [device('wrong-camera', 'CAMERA')] }] }] });
    assert.equal(await previous, undefined);
    assert.equal((await flow.client.getCameraIds('DEVICE_CAMERA')).googleDeviceId, 'camera');
    assert.equal(transport.release.mock.callCount(), 1);
    assert.equal(transport.options.getAuthHeader(), '');
    assert.equal(flow.pushes.length, 0);
  });
}

test('failed camera discovery retries without leaking credentials or retaining a rejected promise', async (context) => {
  let flow = setup(context);
  flow.graph.homes[0].devices = [device('camera', 'CAMERA')];
  let create = runtime.create;
  let attempts = 0;
  runtime.create = (options) => {
    let transport = create(options);
    let command = transport.command;
    transport.command = context.mock.fn((...args) => {
      return ++attempts === 1 ? Promise.reject(new Error('Bearer fabricated-secret')) : command(...args);
    });
    return transport;
  };
  await assert.rejects(flow.client.getCameraIds('camera'), (error) => {
    assert.equal(error.message, 'Camera identity discovery failed');
    assert.equal(String(error).includes('fabricated-secret'), false);
    return true;
  });
  assert.equal((await flow.client.getCameraIds('camera')).googleDeviceId, 'camera');
  assert.equal(attempts, 2);
  flow.session.account.authorised = false;
  assert.equal(await flow.client.getCameraIds('camera'), undefined);
});

test('a camera GET during HomeGraph startup waits for committed discovery without another graph request', async (context) => {
  let pending = undefined;
  let flow = setup(context, {
    onData: () => {
      pending ??= flow.client.get('camera', 'camera_ids');
    },
  });
  flow.graph.homes[0].devices.push({
    ...device('camera', 'CAMERA'),
    otherIds: { otherThirdPartyId: [{ idType: 'PHX', id: 'DEVICE_CAMERA' }] },
  });
  flow.traits.push({ uuid: { value: 'camera' }, category: [] });
  await flow.client.connect();
  assert.equal((await pending).streamingDeviceId, 'DEVICE_CAMERA');
  assert.equal(flow.transports.length, 1);
  assert.equal(flow.transports[0].command.mock.calls.filter((call) => call.arguments[2] === 'GetHomeGraph').length, 1);
});

test('lightweight camera lookup is isolated across configured accounts', async (context) => {
  let flow = setup(context);
  flow.graph = {
    homes: [{ devices: [{ ...device('first', 'CAMERA'), otherIds: { otherThirdPartyId: [{ idType: 'PHX', id: 'DEVICE_CAMERA' }] } }] }],
  };
  assert.equal((await flow.client.getCameraIds('DEVICE_CAMERA')).googleDeviceId, 'first');
  let session = new EventEmitter();
  session.account = { authorised: true, oauth2: 'other-account-oauth' };
  let second = new HomeGraphAPI({ session, uuid: 'second-account' });
  context.after(() => second.disconnect());
  flow.graph.homes[0].devices[0].id.googleUuid = 'second';
  assert.equal((await second.getCameraIds('DEVICE_CAMERA')).googleDeviceId, 'second');
  assert.equal((await flow.client.getCameraIds('DEVICE_CAMERA')).googleDeviceId, 'first');
  assert.equal(flow.transports[1].options.uuid, 'second-account');
  assert.equal(flow.transports[1].options.getAuthHeader(), 'Bearer other-account-oauth');
});

test('Protobuf-account discovery caches Quartz-only mappings as well as WebRTC IDs', async (context) => {
  let flow = setup(context);
  flow.graph = {
    unassignedDevices: [
      {
        otherIds: {
          otherThirdPartyId: [
            { idType: 'PHX', id: 'DEVICE_QUARTZ' },
            { idType: 'CAMERA', id: 'quartz.original' },
          ],
        },
      },
    ],
  };
  for (let i = 0; i < 2; i++) {
    assert.equal((await flow.client.getCameraIds('DEVICE_QUARTZ')).legacyDeviceId, 'original');
  }
  assert.equal(flow.transports[0].command.mock.callCount(), 1);
});

test('missing camera IDs reuse a fresh graph and refresh after bounded backoff', async (context) => {
  let now = 100000;
  context.mock.method(Date, 'now', () => now);
  let flow = setup(context);
  flow.graph.homes[0].devices = [device('known', 'CAMERA')];
  assert.equal((await flow.client.getCameraIds('known')).googleDeviceId, 'known');
  let transport = flow.transports[0];
  assert.deepEqual(await flow.client.getCameraIds('missing'), {});
  assert.deepEqual(await flow.client.getCameraIds('another-missing'), {});
  assert.equal(transport.command.mock.callCount(), 1);
  flow.graph.homes[0].devices.push(device('missing', 'CAMERA'));
  now += 4999;
  assert.deepEqual(await flow.client.getCameraIds('missing'), {});
  assert.equal(transport.command.mock.callCount(), 1);
  now++;
  let results = await Promise.all([flow.client.getCameraIds('missing'), flow.client.getCameraIds('another-missing')]);
  assert.equal(results[0].googleDeviceId, 'missing');
  assert.deepEqual(results[1], {});
  assert.equal(transport.command.mock.callCount(), 2);
  assert.equal((await flow.client.getCameraIds('known')).googleDeviceId, 'known');
  assert.equal(transport.command.mock.callCount(), 2);
});

test('failed initial Protect preferences retry with backoff and stop polling after success', async (context) => {
  let now = 100000;
  context.mock.method(Date, 'now', () => now);
  let flow = setup(context);
  flow.graph.homes[0].devices = [device('protect', 'SMOKE_DETECTOR')];
  flow.traits = [{ uuid: { value: 'protect' }, category: [] }];
  let create = runtime.create;
  let reads = 0;
  runtime.create = (options) => {
    let transport = create(options);
    let command = transport.command;
    transport.command = context.mock.fn((...args) => {
      if (args[2] === 'GetUserPreferences' && args[3].pageCode[0] === 198) {
        reads++;
        if (reads < 3) {
          return Promise.reject(new Error('fabricated transient failure'));
        }
        return Promise.resolve({
          status: 0,
          data: [{ item: { subitems: [{ itemRef: { id: 2101, associatedId: { value: 'protect' } }, selected: { state: 1 } }] } }],
        });
      }
      return command(...args);
    });
    return transport;
  };
  await flow.client.connect();
  assert.equal(reads, 1);
  await flow.client.refresh();
  assert.equal(reads, 1);
  now += 59999;
  await flow.client.refresh();
  assert.equal(reads, 1);
  now++;
  await flow.client.refresh();
  assert.equal(reads, 2);
  await flow.client.refresh();
  assert.equal(reads, 2);
  now += 60000;
  await flow.client.refresh();
  assert.equal(reads, 3);
  assert.deepEqual(flow.client.resources.get('protect').value.protectSettings, { nightlyPromise: 1 });
  now += 120000;
  await flow.client.refresh();
  assert.equal(reads, 3);
});

test('a failed graph refresh retains known cameras and rate-limits further missing-ID retries', async (context) => {
  let now = 100000;
  context.mock.method(Date, 'now', () => now);
  let flow = setup(context);
  flow.graph.homes[0].devices = [device('known', 'CAMERA')];
  await flow.client.getCameraIds('known');
  let transport = flow.transports[0];
  let command = transport.command;
  transport.command = context.mock.fn(async () => {
    throw new Error('fabricated failure');
  });
  now += 5000;
  await assert.rejects(flow.client.getCameraIds('missing'), /Camera identity discovery failed/);
  assert.equal((await flow.client.getCameraIds('known')).googleDeviceId, 'known');
  assert.deepEqual(await flow.client.getCameraIds('missing'), {});
  assert.equal(transport.command.mock.callCount(), 1);
  flow.graph.homes[0].devices.push(device('missing', 'CAMERA'));
  transport.command = command;
  now += 5000;
  assert.equal((await flow.client.getCameraIds('missing')).googleDeviceId, 'missing');
});

// Reuse the API boundary for identity vectors instead of exporting its private index builder.
async function cameraIds(flow, inventory, resourceId) {
  flow.client.disconnect();
  flow.graph = inventory ?? {};
  return (await flow.client.getCameraIds(resourceId)) ?? {};
}

function cameraGraph(devices) {
  return { data: [{ homes: [{ devices }] }] };
}
function cameraDevice(id, aliases) {
  return {
    id: { googleUuid: id, thirdPartyId: { idType: 'nest-home-assistant-prod', id: 'private-' + id } },
    type: 'action.devices.types.CAMERA',
    otherIds: { otherThirdPartyId: aliases },
  };
}

for (let location of ['room', 'unassigned']) {
  for (let sourceId of ['google-match', 'DEVICE_MATCH']) {
    test('Foyer resolves a ' + location + ' camera using ' + sourceId, async (context) => {
      let flow = setup(context);
      let cameras = [
        cameraDevice('other-google', [{ id: 'DEVICE_OTHER' }, { idType: 'CAMERA', id: 'quartz.wrong' }]),
        cameraDevice('google-match', [{ id: 'DEVICE_MATCH' }, { idType: 'CAMERA', id: 'quartz.original' }]),
      ];
      let response = {
        data: [
          location === 'room' ? { homes: [{ devices: [], rooms: [{ devices: cameras }] }] } : { homes: [], unassignedDevices: cameras },
        ],
      };
      let before = structuredClone(response);
      assert.deepEqual(await cameraIds(flow, response?.data?.[0], sourceId), {
        googleDeviceId: 'google-match',
        legacyDeviceId: 'original',
        streamingDeviceId: sourceId === 'DEVICE_MATCH' ? 'DEVICE_MATCH' : undefined,
      });
      assert.deepEqual(response, before);
    });
  }
}

test('Foyer finds both HomeGraph cameras when devices are nested only inside rooms', async (context) => {
  let flow = setup(context);
  let response = {
    data: [
      {
        homes: [
          {
            rooms: [
              { devices: [cameraDevice('camera-one', [{ idType: 'CAMERA', id: 'quartz.one' }])] },
              { devices: [cameraDevice('camera-two', [{ idType: 'CAMERA', id: 'quartz.two' }])] },
            ],
          },
        ],
      },
    ],
  };
  assert.deepEqual(await cameraIds(flow, response?.data?.[0], 'camera-one'), {
    googleDeviceId: 'camera-one',
    legacyDeviceId: 'one',
    streamingDeviceId: undefined,
  });
  assert.deepEqual(await cameraIds(flow, response?.data?.[0], 'camera-two'), {
    googleDeviceId: 'camera-two',
    legacyDeviceId: 'two',
    streamingDeviceId: undefined,
  });
});

for (let resourceId of [undefined, null, '', '   ', 42]) {
  test('Foyer rejects an absent camera identity before lookup: ' + JSON.stringify(resourceId), async (context) => {
    let flow = setup(context);
    assert.deepEqual(await cameraIds(flow, undefined, resourceId), {});
  });
}

test('Foyer resolves both IDs from the same device in a single bounded request', async (context) => {
  let flow = setup(context);
  let response = cameraGraph([
    cameraDevice('other-google', [
      { idType: 'PHX', id: 'DEVICE_OTHER' },
      { idType: 'CAMERA', id: 'quartz.wrong' },
    ]),
    cameraDevice('google-match', [
      { idType: 'PHX', id: 'DEVICE_MATCH' },
      { idType: 'CAMERA', id: 'quartz.original' },
    ]),
  ]);
  let before = structuredClone(response);
  assert.deepEqual(await cameraIds(flow, response?.data?.[0], 'DEVICE_MATCH'), {
    googleDeviceId: 'google-match',
    legacyDeviceId: 'original',
    streamingDeviceId: 'DEVICE_MATCH',
  });
  assert.deepEqual(response, before);
  assert.equal(new URL(GOOGLE_HOME_FOYER_ENDPOINTS.PRODUCTION).protocol, 'https:');
  assert.equal(new URL(GOOGLE_HOME_FOYER_ENDPOINTS.FIELD_TEST).protocol, 'https:');
});

for (let aliases of [
  [{ id: 'DEVICE_MATCH' }],
  [{ id: 'DEVICE_MATCH' }, null, { idType: 'CAMERA' }],
  [{ id: 'DEVICE_MATCH' }, { idType: 'CAMERA', id: 42 }],
  [{ id: 'DEVICE_MATCH' }, { idType: 'CAMERA', id: 'quartz.' }],
  [{ id: 'DEVICE_MATCH' }, { idType: 'CAMERA', id: 'DEVICE_OTHER' }],
  [{ id: 'DEVICE_MATCH' }, { idType: 'PHX', id: 'quartz.wrong-type' }],
]) {
  test('Foyer retains a WebRTC UUID without a valid Quartz alias: ' + JSON.stringify(aliases), async (context) => {
    let flow = setup(context);
    assert.deepEqual(await cameraIds(flow, cameraGraph([cameraDevice('google-only', aliases)]).data[0], 'DEVICE_MATCH'), {
      googleDeviceId: 'google-only',
      legacyDeviceId: undefined,
      streamingDeviceId: 'DEVICE_MATCH',
    });
  });
}

test('Foyer resolves a Quartz-only device without requiring a Google UUID', async (context) => {
  let flow = setup(context);
  let response = cameraGraph([
    {
      otherIds: {
        otherThirdPartyId: [
          { idType: 'PHX', id: 'DEVICE_MATCH' },
          { idType: 'CAMERA', id: 'quartz.original' },
        ],
      },
    },
  ]);
  assert.deepEqual(await cameraIds(flow, response?.data?.[0], 'DEVICE_MATCH'), {
    googleDeviceId: undefined,
    legacyDeviceId: 'original',
    streamingDeviceId: 'DEVICE_MATCH',
  });
});

for (let response of [
  undefined,
  {},
  { data: [] },
  { data: [{}] },
  { data: [{ homes: [null, {}] }] },
  cameraGraph([null, {}, { otherIds: {} }]),
  cameraGraph([cameraDevice('other', [{ id: 'DEVICE_OTHER' }])]),
]) {
  test('Foyer returns no IDs for an unmatched or incomplete graph: ' + JSON.stringify(response), async (context) => {
    let flow = setup(context);
    assert.deepEqual(await cameraIds(flow, response?.data?.[0], 'DEVICE_MATCH'), {});
  });
}

for (let native of [false, true]) {
  test('Foyer resolves native IDs or aliases and keeps Quartz IDs on the matched device: native=' + native, async (context) => {
    let flow = setup(context);
    let id = 'ba370022-d5a3-4839-943c-45dd4b5377aa';
    let key = native === true ? id : 'DEVICE_MATCH';
    let response = cameraGraph([
      cameraDevice('different-device', [{ idType: 'CAMERA', id: 'quartz.other' }]),
      cameraDevice(id, [
        { idType: 'PHX', id: 'DEVICE_MATCH' },
        { idType: 'CAMERA', id: 'quartz.correct' },
      ]),
    ]);
    assert.deepEqual(await cameraIds(flow, response?.data?.[0], key), {
      googleDeviceId: id,
      legacyDeviceId: 'correct',
      streamingDeviceId: 'DEVICE_MATCH',
    });
    assert.deepEqual(await cameraIds(flow, cameraGraph([cameraDevice('foreign-device', [])]).data[0], key), {});
  });
}

for (let primary of [false, true]) {
  test('Foyer resolves the PHX stream ID from the matched camera: primary=' + primary, async (context) => {
    let flow = setup(context);
    let camera = cameraDevice('google-target', primary === true ? [] : [{ idType: 'PHX', id: 'DEVICE_TARGET' }]);
    if (primary === true) {
      camera.id.thirdPartyId = { idType: 'nest-home-assistant-prod', id: 'DEVICE_TARGET' };
    }
    let response = cameraGraph([cameraDevice('google-other', [{ idType: 'PHX', id: 'DEVICE_OTHER' }]), camera]);
    for (let input of ['google-target', 'DEVICE_TARGET']) {
      assert.deepEqual(await cameraIds(flow, response.data[0], input), {
        googleDeviceId: 'google-target',
        streamingDeviceId: 'DEVICE_TARGET',
        legacyDeviceId: undefined,
      });
    }
  });
}

test('camera matching ignores foreign providers and non-camera Nest devices sharing an alias', async (context) => {
  let flow = setup(context);
  let camera = cameraDevice('nest-camera', [{ idType: 'PHX', id: 'DEVICE_TARGET' }]);
  let foreign = cameraDevice('foreign-camera', [{ idType: 'PHX', id: 'DEVICE_TARGET' }]);
  foreign.id.thirdPartyId.idType = 'external-provider';
  let thermostat = cameraDevice('thermostat', [{ idType: 'PHX', id: 'DEVICE_TARGET' }]);
  thermostat.type = 'action.devices.types.THERMOSTAT';
  for (let devices of [
    [foreign, thermostat, camera],
    [camera, thermostat, foreign],
  ]) {
    assert.equal((await cameraIds(flow, cameraGraph(devices).data[0], 'DEVICE_TARGET')).googleDeviceId, 'nest-camera');
  }
  assert.deepEqual(await cameraIds(flow, cameraGraph([foreign, thermostat]).data[0], 'DEVICE_TARGET'), {});
  camera.otherIds.otherThirdPartyId.push({ idType: 'external-provider', id: 'DEVICE_FOREIGN_ALIAS' });
  assert.deepEqual(await cameraIds(flow, cameraGraph([camera]).data[0], 'DEVICE_FOREIGN_ALIAS'), {});
});

test('conflicting camera alias matches fail closed while identical repeated records remain valid', async (context) => {
  let flow = setup(context);
  let camera = cameraDevice('first', [{ idType: 'PHX', id: 'DEVICE_SHARED' }]);
  let other = cameraDevice('second', [{ idType: 'PHX', id: 'DEVICE_SHARED' }]);
  for (let devices of [
    [camera, other],
    [other, camera],
  ]) {
    assert.deepEqual(await cameraIds(flow, cameraGraph(devices).data[0], 'DEVICE_SHARED'), {});
  }
  let repeated = structuredClone(camera);
  assert.equal(
    (await cameraIds(flow, { homes: [{ devices: [camera], rooms: [{ devices: [repeated] }] }] }, 'DEVICE_SHARED')).googleDeviceId,
    'first',
  );
});

for (let provider of [undefined, null, 42, '', 'unrecognised-provider', 'PHX', 'CAMERA']) {
  test('partial legacy camera records require a recognized Nest identity: ' + JSON.stringify(provider), async (context) => {
    let flow = setup(context);
    let camera = {
      id: { googleUuid: 'legacy-camera' },
      otherIds: {
        otherThirdPartyId: [
          { idType: 'PHX', id: 'DEVICE_LEGACY' },
          { idType: 'CAMERA', id: 'quartz.original' },
        ],
      },
    };
    if (provider !== undefined) {
      camera.id.thirdPartyId = { idType: provider, id: 'DEVICE_LEGACY' };
    }
    let result = await cameraIds(flow, cameraGraph([camera]).data[0], 'DEVICE_LEGACY');
    assert.deepEqual(
      result,
      [undefined, 'PHX', 'CAMERA'].includes(provider) === true
        ? {
            googleDeviceId: 'legacy-camera',
            streamingDeviceId: 'DEVICE_LEGACY',
            legacyDeviceId: 'original',
          }
        : {},
    );
  });
}

test('repeated camera records can fill missing aliases without being treated as conflicting devices', async (context) => {
  let flow = setup(context);
  let full = cameraDevice('camera', [
    { idType: 'PHX', id: 'DEVICE_CAMERA' },
    { idType: 'CAMERA', id: 'quartz.original' },
  ]);
  let partial = structuredClone(full);
  partial.otherIds.otherThirdPartyId.pop();
  for (let devices of [
    [full, partial],
    [partial, full],
  ]) {
    assert.deepEqual(await cameraIds(flow, cameraGraph(devices).data[0], 'DEVICE_CAMERA'), {
      googleDeviceId: 'camera',
      streamingDeviceId: 'DEVICE_CAMERA',
      legacyDeviceId: 'original',
    });
  }
});

test('camera IDs retain a validated snapshot and reject an ambiguous alias after later duplicates', async (context) => {
  let flow = setup(context);
  let first = cameraDevice('first', [{ idType: 'PHX', id: 'DEVICE_SHARED' }]);
  let second = cameraDevice('second', [{ idType: 'PHX', id: 'DEVICE_SHARED' }]);
  flow.graph = cameraGraph([first, second, structuredClone(first)]).data[0];
  assert.deepEqual(await flow.client.getCameraIds('DEVICE_SHARED'), {});
  assert.equal((await flow.client.getCameraIds('first')).googleDeviceId, 'first');
  assert.equal((await flow.client.getCameraIds('second')).googleDeviceId, 'second');
  flow.graph.homes = undefined;
  first.id.googleUuid = 'replacement';
  assert.equal((await flow.client.getCameraIds('first')).googleDeviceId, 'first');
  flow.client.disconnect();
  assert.deepEqual(await flow.client.getCameraIds('first'), {});
});

for (let phase of ['identity', 'protect', 'status']) {
  for (let retire of ['none', 'disconnect', 'token']) {
    test('metadata reads stay bounded and scoped: ' + phase + ', ' + retire, async (context) => {
      let batches = [];
      let flow = setup(context, { onData: (batch) => batches.push(batch) });
      flow.graph.homes[0].devices = Array.from({ length: 7 }, (_, index) => ({
        ...device('device-' + index, phase === 'protect' ? 'SMOKE_DETECTOR' : 'THERMOSTAT'),
        hardware: { model: phase === 'protect' ? 'Nest Protect' : 'Nest Thermostat E' },
      }));
      flow.traits = flow.graph.homes[0].devices.map((device) => ({ uuid: { value: device.id.googleUuid }, category: [] }));
      let waiting = [];
      let started = [];
      let active = 0;
      let maximum = 0;
      let create = runtime.create;
      runtime.create = (options) => {
        let transport = create(options);
        let command = transport.command;
        transport.command = context.mock.fn((...args) => {
          let [, , method, values] = args;
          let kind =
            method === 'GetThermostatStatus'
              ? 'status'
              : method === 'GetUserPreferences'
                ? values.pageCode[0] === GOOGLE_HOME_PREFERENCE_PAGE.PROTECT_SETTINGS
                  ? 'protect'
                  : 'identity'
                : undefined;
          if (kind === undefined) {
            return command(...args);
          }
          let id = values.deviceId ?? values.uuid.value;
          let response = {
            status: 0,
            data: [
              kind === 'status'
                ? { thermostatStatus: { deviceId: id, mode: 1 } }
                : {
                    item: {
                      itemRef: {
                        id:
                          kind === 'protect'
                            ? GOOGLE_HOME_PREFERENCE_ITEM.PROTECT_NIGHTLY_PROMISE
                            : GOOGLE_HOME_PREFERENCE_ITEM.TECHNICAL_INFORMATION,
                      },
                      subtitle: 'Serial no.: SERIAL' + id.replaceAll('-', ''),
                      selected: { state: 1 },
                    },
                  },
            ],
          };
          if (kind !== phase) {
            return response;
          }
          let pending = Promise.withResolvers();
          waiting.push({ ...pending, response: id === 'device-2' ? { status: 13 } : response });
          started.push(id);
          active++;
          maximum = Math.max(maximum, active);
          return pending.promise.finally(() => {
            active--;
          });
        });
        return transport;
      };
      let connecting = flow.client.connect();
      await flushPush();
      assert.equal(started.length, 4, 'four reads start before any reply');
      assert.equal(batches.length, 0, 'partial discovery is not published');
      if (retire === 'disconnect') {
        flow.client.disconnect();
      } else if (retire === 'token') {
        flow.session.account.oauth2 = 'replacement-fixture';
      }
      // Complete out of order; each completed read may admit only one more device.
      while (waiting.length > 0) {
        let pending = waiting.pop();
        pending.resolve(pending.response);
        await flushPush();
        assert.ok(active <= 4);
      }
      let connected = await connecting;
      if (retire !== 'token') {
        assert.equal(connected, retire === 'none');
      }
      assert.equal(maximum, 4);
      assert.equal(started.length, retire === 'none' ? 7 : 4);
      assert.equal(new Set(started).size, started.length);
      assert.equal(batches.length, retire === 'none' ? 1 : 0);
      assert.equal(flow.client.resources.size, retire === 'none' ? 7 : 0);
      if (retire === 'none' && phase === 'protect') {
        assert.equal(flow.client.resources.get('device-2').value.protectSettings, undefined);
        assert.equal(flow.client.resources.get('device-6').value.protectSettings.nightlyPromise, 1);
      }
      if (retire === 'none' && phase !== 'protect') {
        let field = phase === 'identity' ? 'technicalInformation' : 'thermostatStatus';
        assert.equal(flow.client.resources.get('device-2').value[field], undefined);
        assert.ok(flow.client.resources.get('device-6').value[field] !== undefined);
      }
    });
  }
}

// Regression coverage for identity changes between discovery, push and command steps.
test('old trait push cannot overwrite a replacement discovery result', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  await flow.client.connect();
  let old = flow.pushes[0];
  flow.graph.homes[0].devices[0].id.thirdPartyId.id = 'replacement-provider-id';
  let entered = Promise.withResolvers();
  let finish = Promise.withResolvers();
  let transport = flow.transports[0];
  let command = transport.command;
  transport.command = context.mock.fn((...args) => {
    if (args[2] === 'GetTraits') {
      entered.resolve();
      return finish.promise;
    }
    return command(...args);
  });
  let refresh = flow.client.refresh();
  await entered.promise;
  await old.options.onData(pushed('thermostat', 'temperatureSetting', { mode: { text: 'heat' } }), () => true);
  finish.resolve({ status: 0, data: [{ device: structuredClone(flow.traits) }] });
  await refresh;
  assert.equal(flow.client.resources.get('thermostat').device.id.thirdPartyId.id, 'replacement-provider-id');
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'cool');
});

test('camera replacement retires its old trait push receiver', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  flow.graph.homes[0].devices.push(device('camera', 'CAMERA'));
  flow.traits.push({ uuid: { value: 'camera' }, category: [category('deviceStatus', { online: { boolean: true } })] });
  await flow.client.connect();
  let old = flow.pushes[0];
  flow.graph.homes[0].devices.at(-1).id.thirdPartyId.id = 'replacement-provider-id';
  await flow.client.refresh();
  let accepted = await old.options.onData(pushed('camera', 'deviceStatus', { online: { boolean: false } }), () => true);
  assert.equal(accepted, false);
  assert.equal(traitValue(flow.client, 'camera', 'deviceStatus', 'online').boolean, true);
});

test('turning off an old active sensor cannot clear a newer selection', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  let pending = flow.client.set('sensor', { active_sensor: false });
  let parent = structuredClone(flow.client.resources.get('thermostat'));
  parent.traits[0].traits.find((trait) => trait.name === 'activeThermostatTemperatureSensors').value.array.values = [
    { text: 'newly-selected-sensor' },
  ];
  flow.client.resources.set('thermostat', parent);
  await assert.rejects(pending);
});

test('sensor-off accepts its own updated selection before the command acknowledgement', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  let transport = flow.transports[0];
  let command = transport.command;
  transport.command = context.mock.fn((...args) => {
    if (args[2] === 'UpdateTraits') {
      let parent = structuredClone(flow.client.resources.get('thermostat'));
      parent.traits[0].traits.find((trait) => trait.name === 'activeThermostatTemperatureSensors').value.array.values = [
        { text: 'thermostat' },
      ];
      flow.client.resources.set('thermostat', parent);
    }
    return command(...args);
  });
  await flow.client.set('sensor', { active_sensor: false });
  assert.equal(transport.command.mock.calls.filter((call) => call.arguments[2] === 'UpdateTraits').length, 1);
});

test('a trait push cannot change a replacement record before receiver resubscription', async (context) => {
  let flow = setup(context, { registerPush: pushRegistration });
  await flow.client.connect();
  let replacement = structuredClone(flow.client.resources.get('lock'));
  replacement.device.id.thirdPartyId.id = 'replacement-lock';
  flow.client.resources.set('lock', replacement);
  await assert.rejects(
    flow.pushes[0].options.onData(pushed('lock', 'lockUnlock', { isLocked: { boolean: false } }), () => true),
    /Invalid device push/,
  );
  assert.equal(traitValue(flow.client, 'lock', 'lockUnlock', 'isLocked').boolean, true);
});

for (let change of ['home', 'type']) {
  test('camera trait subscriptions retire on device ' + change + ' changes', async (context) => {
    let flow = setup(context, { registerPush: pushRegistration });
    flow.graph.homes[0].devices.push(device('camera', 'CAMERA'));
    flow.traits.push({ uuid: { value: 'camera' }, category: [category('deviceStatus', { online: { boolean: true } })] });
    await flow.client.connect();
    let old = flow.pushes[0];
    if (change === 'home') {
      let camera = flow.graph.homes[0].devices.pop();
      flow.graph.homes.push({ uuid: 'other-home', devices: [camera] });
    } else {
      flow.graph.homes[0].devices.at(-1).type = 'action.devices.types.DOORBELL';
    }
    await flow.client.refresh();
    assert.equal(old.disconnect.mock.callCount(), 1);
    assert.equal(await old.options.onData(pushed('camera', 'deviceStatus', { online: { boolean: false } }), () => true), false);
    assert.equal(traitValue(flow.client, 'camera', 'deviceStatus', 'online').boolean, true);
  });
}

test('a multi-setting write stays bound to its original device identity', async (context) => {
  let flow = setup(context);
  await flow.client.connect();
  let transport = flow.transports[0];
  let command = transport.command;
  let writes = 0;
  transport.command = context.mock.fn((...args) => {
    if (args[2] === 'UpdateTraits' && ++writes === 1) {
      queueMicrotask(() =>
        queueMicrotask(() => {
          let replacement = structuredClone(flow.client.resources.get('thermostat'));
          replacement.device.id.thirdPartyId.id = 'replacement-provider-id';
          flow.client.resources.set('thermostat', replacement);
        }),
      );
      return Promise.resolve({ status: 0, data: [{}] });
    }
    return command(...args);
  });
  let failure = undefined;
  try {
    await flow.client.set('thermostat', { hvac_mode: 'heat', target_temperature: 22 });
  } catch (error) {
    failure = error;
  }
  assert.equal(writes, 1);
  assert.equal(failure instanceof AggregateError, true);
});

test('a missing trait record in another home allows discovery and later push updates without inventing online state', async (context) => {
  let batches = [];
  let flow = setup(context, { registerPush: pushRegistration, onData: (batch) => batches.push(batch) });
  flow.graph.homes.push({ uuid: 'secondary', devices: [device('other', 'SENSOR')] });
  await flow.client.connect();
  assert.equal(flow.client.homes.size, 2);
  assert.equal(flow.client.resources.size, 4);
  assert.equal(flow.transports[0].command.mock.callCount(), 2);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].discoveryComplete, true);
  let other = batches[0].changes.find((change) => change.resourceId === 'other');
  assert.equal(Object.hasOwn(other.value, 'deviceStatus.online'), false);
  assert.deepEqual(flow.client.resources.get('other').traits, []);
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'cool');
  await flow.pushes[0].options.onData(pushed('other', 'deviceStatus', { online: { boolean: true } }), () => true);
  assert.deepEqual(batches[1].changes[0].value['deviceStatus.online'], { boolean: true });
});

test('an omitted device retains state while healthy changes and graph removals reconcile immediately', async (context) => {
  let batches = [];
  let flow = setup(context, { onData: (batch) => batches.push(batch) });
  flow.traits[1].category = [
    category('temperatureSetting', { ambientAirTemperatureC: { number: 19 } }),
    category('deviceStatus', { online: { boolean: true } }),
  ];
  await flow.client.connect();
  flow.graph.homes[0].devices = flow.graph.homes[0].devices.filter((entry) => entry.id.googleUuid !== 'lock');
  flow.traits = [pushed('thermostat', 'temperatureSetting', { mode: { text: 'heat' } })];
  await flow.client.refresh();
  assert.equal(traitValue(flow.client, 'thermostat', 'temperatureSetting', 'mode').text, 'heat');
  assert.equal(flow.client.resources.has('lock'), false);
  assert.equal(batches[1].changes.some((change) => change.resourceId === 'lock' && change.remove === true), true);
  assert.equal(batches[1].changes.some((change) => change.resourceId === 'sensor'), false);
  assert.equal(traitValue(flow.client, 'sensor', 'temperatureSetting', 'ambientAirTemperatureC').number, 19);
  assert.equal(traitValue(flow.client, 'sensor', 'deviceStatus', 'online').boolean, true);

  flow.traits.push(pushed('sensor', 'deviceStatus', { online: { boolean: false } }));
  await flow.client.refresh();
  assert.equal(traitValue(flow.client, 'sensor', 'deviceStatus', 'online').boolean, false);
  flow.traits = [];
  await flow.client.refresh();
  assert.equal(traitValue(flow.client, 'sensor', 'deviceStatus', 'online').boolean, false);
  assert.equal(batches.length, 3);
  flow.traits.push(pushed('sensor', 'temperatureSetting', { ambientAirTemperatureC: { number: 20 } }));
  await flow.client.refresh();
  assert.equal(traitValue(flow.client, 'sensor', 'temperatureSetting', 'ambientAirTemperatureC').number, 20);
  assert.equal(traitValue(flow.client, 'sensor', 'deviceStatus', 'online'), undefined);
});

for (let change of ['home', 'provider identity', 'type']) {
  test('an omitted trait record cannot transfer previous state after a change of ' + change, async (context) => {
    let flow = setup(context);
    await flow.client.connect();
    let home = flow.graph.homes[0];
    if (change === 'home') {
      flow.graph.homes.push({ uuid: 'secondary', devices: [home.devices.shift()] });
    } else if (change === 'provider identity') {
      home.devices[0].id.thirdPartyId.id = 'replacement';
    } else {
      home.devices[0].type = 'action.devices.types.SENSOR';
    }
    flow.traits.shift();
    await flow.client.refresh();
    assert.deepEqual(flow.client.resources.get('thermostat').traits, []);
    assert.deepEqual(flow.client.resources.get('thermostat').value.traits, []);
  });
}

test('camera API does not expose snapshot credentials as streaming tokens', async (context) => {
  let flow = await cameraSetup(context, { legacy: true });
  assert.equal(await flow.client.get('camera', 'camera_olive_token'), undefined);
});

function cameraVideoPreferences(context, kind = 'CAMERA', options) {
  let flow = cameraVolumePreferences(context, kind, options);
  flow.preferences.item.push({
    itemRef: { associatedId: { value: 'camera' } },
    subitems: [517, 518, 519, 843, 844, 845].map((id) => ({
      itemRef: { id }, selected: { state: [517, 844].includes(id) === true ? 1 : 2 },
    })),
  });
  return flow;
}

for (let [choice, quality] of [[800, 'premium'], [801, 'optimised'], [1850, 'low'], [0, undefined]]) {
  test('HomeGraph reads Nest Hello quality from the video page for selection ' + choice, async (context) => {
    let flow = cameraVideoPreferences(context, 'DOORBELL');
    flow.preferences.item.at(-1).subitems.push(...[800, 801, 1850].map((id) => ({
      itemRef: { id }, selected: { state: id === choice || choice === 0 ? 1 : 2 },
    })));
    await flow.client.connect();
    assert.equal(flow.client.resources.get('camera').value.cameraVideoSettings.media_quality, quality);
  });
}

for (let kind of ['CAMERA', 'DOORBELL']) {
  test('identical status bursts refresh only the video page and publish only changed settings: ' + kind, async (context) => {
    let batches = [];
    let flow = cameraVideoPreferences(context, kind, { registerPush: pushRegistration, onData: (batch) => batches.push(batch) });
    let status = pushed('camera', 'deviceStatus', { online: { boolean: true } });
    flow.traits.at(-1).category = structuredClone(status.category);
    await flow.client.connect();
    let push = flow.pushes.at(-1).options;
    let calls = flow.transports[0].command.mock;
    calls.resetCalls();
    batches.length = 0;
    await push.onData(pushed('camera', 'modes', {}), () => true);
    context.mock.timers.tick(250);
    await flushPush();
    assert.equal(calls.callCount(), 0);
    batches.length = 0;

    for (let choice of flow.preferences.item.at(-1).subitems) {
      choice.selected.state = [519, 843].includes(choice.itemRef.id) === true ? 1 : 2;
    }
    await push.onData(status, () => true);
    context.mock.timers.tick(100);
    await push.onData(status, () => true);
    context.mock.timers.tick(249);
    await flushPush();
    assert.equal(calls.callCount(), 0);
    context.mock.timers.tick(1);
    await flushPush();
    assert.equal(calls.callCount(), 1);
    let [, service, method, request] = calls.calls[0].arguments;
    assert.equal(service, 'UsersService');
    assert.equal(method, 'GetUserPreferences');
    assert.deepEqual(request.pageCode, [50]);
    assert.equal(request.uuid.value, 'camera');
    assert.equal(request.structureId, flow.graph.homes[0].uuid);
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0].changes[0].value, { cameraVideoSettings: { night_vision_mode: 'off', status_led_brightness: 'auto' } });

    await push.onData(status, () => true);
    context.mock.timers.tick(250);
    await flushPush();
    assert.equal(calls.callCount(), 2);
    assert.equal(batches.length, 1);
    await flow.client.set('camera', { night_vision_mode: 'on' });
    assert.equal(calls.calls.at(-1).arguments[2], 'SetUserPreferences');
  });
}

test('video refresh ignores empty or foreign pages and coalesces overlapping reads', async (context) => {
  let flow = cameraVideoPreferences(context, 'CAMERA', { registerPush: pushRegistration });
  await flow.client.connect();
  let push = flow.pushes.at(-1).options;
  let status = pushed('camera', 'deviceStatus', {});
  let transport = flow.transports[0];
  let gate = Promise.withResolvers();
  let replies = [
    { status: 0, data: [{ item: [] }] },
    { status: 0, data: [{ item: [{ itemRef: { associatedId: { value: 'foreign' }, id: 517 } }] }] },
    gate.promise,
    { status: 0, data: [flow.preferences] },
  ];
  transport.command = context.mock.fn(async () => replies.shift());
  let settings = () => flow.client.resources.get('camera').value.cameraVideoSettings;
  for (let i = 0; i < 3; i++) {
    await push.onData(status, () => true);
    context.mock.timers.tick(250);
    await flushPush();
    assert.equal(settings().night_vision_mode, 'auto');
  }
  await push.onData(status, () => true);
  await push.onData(status, () => true);
  context.mock.timers.tick(500);
  assert.equal(transport.command.mock.callCount(), 3);
  gate.resolve({ status: 0, data: [structuredClone(flow.preferences)] });
  await flushPush();
  let items = flow.preferences.item.at(-1).subitems;
  items[0].selected.state = 2;
  items[1].selected.state = 1;
  context.mock.timers.tick(250);
  await flushPush();
  assert.equal(settings().night_vision_mode, 'on');
  assert.equal(transport.command.mock.callCount(), 4);
});

test('a camera page accepted during discovery survives the older snapshot', async (context) => {
  let flow = cameraVideoPreferences(context, 'CAMERA', { registerPush: pushRegistration });
  await flow.client.connect();
  flow.graph.homes[0].devices[1].hardware = { model: 'Nest Temperature Sensor' };
  let transport = flow.transports[0];
  let command = transport.command;
  let gate = Promise.withResolvers();
  transport.command = context.mock.fn((...args) =>
    args[2] === 'GetUserPreferences' && args[3].pageCode[0] === 172 ? gate.promise : command(...args),
  );
  let refresh = flow.client.refresh();
  await flushPush();
  assert.deepEqual(transport.command.mock.calls.at(-1).arguments[3].pageCode, [172]);
  let items = flow.preferences.item.at(-1).subitems;
  items[0].selected.state = 2;
  items[2].selected.state = 1;
  await flow.pushes.at(-1).options.onData(pushed('camera', 'deviceStatus', {}), () => true);
  context.mock.timers.tick(250);
  await flushPush();
  assert.equal(flow.client.resources.get('camera').value.cameraVideoSettings.night_vision_mode, 'off');
  gate.resolve({ status: 0, data: [{ item: { itemRef: { id: 238, associatedId: { value: 'sensor' } }, subtitle: 'Serial no.: SENSORTEST' } }] });
  await refresh;
  assert.equal(flow.client.resources.get('camera').value.cameraVideoSettings.night_vision_mode, 'off');
});

test('a late page response cannot follow a camera UUID to another provider identity', async (context) => {
  let flow = cameraVideoPreferences(context, 'CAMERA', { registerPush: pushRegistration });
  await flow.client.connect();
  let transport = flow.transports[0];
  let command = transport.command;
  let gate = Promise.withResolvers();
  transport.command = context.mock.fn(() => gate.promise);
  await flow.pushes.at(-1).options.onData(pushed('camera', 'deviceStatus', {}), () => true);
  context.mock.timers.tick(250);
  await flushPush();
  assert.deepEqual(transport.command.mock.calls[0].arguments[3].pageCode, [50]);
  transport.command = command;
  let late = structuredClone(flow.preferences);
  flow.graph.homes[0].devices.at(-1).id.thirdPartyId.id = 'replacement';
  let items = flow.preferences.item.at(-1).subitems;
  items[0].selected.state = 2;
  items[2].selected.state = 1;
  await flow.client.refresh();
  gate.resolve({ status: 0, data: [late] });
  await flushPush();
  assert.equal(flow.client.resources.get('camera').value.cameraVideoSettings.night_vision_mode, 'off');
});

test('preference push reads share four slots across devices and discard retired waiting work', async (context) => {
  let flow = cameraVideoPreferences(context, 'CAMERA', { registerPush: pushRegistration });
  for (let i = 0; i < 5; i++) {
    flow.graph.homes[0].devices.push(device('protect' + i, 'SMOKE_DETECTOR'));
    flow.traits.push({ uuid: { value: 'protect' + i }, category: [] });
  }
  await flow.client.connect();
  let push = flow.pushes.at(-1).options;
  let transport = flow.transports[0];
  let gate = Promise.withResolvers();
  transport.command = context.mock.fn(async () => gate.promise);
  let current = true;
  for (let i = 0; i < 5; i++) {
    await push.onData(pushed('protect' + i, 'modes', {}), () => i !== 4 || current === true);
  }
  await push.onData(pushed('camera', 'deviceStatus', {}), () => true);
  context.mock.timers.tick(250);
  await flushPush();
  let pages = () => transport.command.mock.calls.map((call) => call.arguments[3].pageCode[0]);
  assert.deepEqual(pages(), [198, 198, 198, 198]);
  current = false;
  gate.resolve({ status: 0, data: [flow.preferences] });
  await flushPush();
  assert.deepEqual(pages(), [198, 198, 198, 198, 50]);
});

for (let kind of ['CAMERA', 'DOORBELL']) {
  test('HomeGraph camera video settings read once and write exclusive device-scoped choices: ' + kind, async (context) => {
    let flow = cameraVideoPreferences(context, kind);
    await flow.client.connect();
    let resource = flow.client.resources.get('camera');
    assert.deepEqual(resource.value.cameraVideoSettings, { night_vision_mode: 'auto', status_led_brightness: 'low' });
    let reads = () => flow.transports[0].command.mock.calls.filter((call) => call.arguments[2] === 'GetUserPreferences');
    let count = reads().length;
    await flow.client.refresh();
    assert.equal(reads().length, count);
    for (let [key, choices] of [
      ['night_vision_mode', { auto: 517, on: 518, off: 519 }],
      ['status_led_brightness', { auto: 843, low: 844, high: 845 }],
    ]) {
      for (let value of Object.keys(choices)) {
        await flow.client.set('camera', { [key]: value });
        let call = flow.transports[0].command.mock.calls.at(-1).arguments;
        assert.equal(call[1], 'UsersService');
        assert.equal(call[2], 'SetUserPreferences');
        assert.deepEqual(call[3], {
          clientContext: { platform: 1, android: { appVersion: GOOGLE_HOME_CLIENT_ENVIRONMENT.androidClientInfo.appReleaseVersion },
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
          structureId: 'home', pageCode: 50, deviceId: { uuid: 'camera' },
          updates: Object.entries(choices).map(([choice, id]) => ({ itemRef: { id }, selected: { state: choice === value ? 1 : 2 } })),
        });
      }
      for (let value of [true, 1, 'unknown', null]) {
        await assert.rejects(flow.client.set('camera', { [key]: value }), /unsupported/);
      }
      await assert.rejects(flow.client.set('thermostat', { [key]: 'auto' }), /unsupported/);
    }
    // An acknowledgement is not an observed state update.
    assert.deepEqual(flow.client.resources.get('camera').value.cameraVideoSettings, resource.value.cameraVideoSettings);
    assert.equal(reads().length, count);
  });
}

for (let reason of ['missing', 'duplicate', 'owner', 'item-owner', 'root-owner', 'unknown', 'none-selected', 'two-selected']) {
  test('HomeGraph rejects ambiguous camera video choices: ' + reason, async (context) => {
    let flow = cameraVideoPreferences(context);
    let root = flow.preferences.item.at(-1);
    let choice = root.subitems[0];
    if (reason === 'missing') {
      root.subitems.shift();
    }
    if (reason === 'duplicate') {
      root.subitems.push(structuredClone(choice));
    }
    if (reason === 'owner') {
      root.itemRef.associatedId.value = 'other';
      // No unrelated top-level identity record: this exercises ancestor ownership.
      flow.preferences.item = [{ subitems: [root] }];
    }
    if (reason === 'item-owner') {
      choice.itemRef.associatedId = { value: 'other' };
    }
    if (reason === 'root-owner') {
      root.itemRef.associatedId.value = 'other';
    }
    if (reason === 'unknown') {
      choice.selected = { number: 1 };
    }
    if (reason === 'none-selected') {
      choice.selected.state = 2;
    }
    if (reason === 'two-selected') {
      root.subitems[1].selected.state = 1;
    }
    await flow.client.connect();
    assert.equal(flow.client.resources.get('camera').value.cameraVideoSettings.night_vision_mode, undefined);
    await assert.rejects(flow.client.set('camera', { night_vision_mode: 'on' }), /unsupported/);
  });
}

test('camera audio and video retry transient failures independently without extra updates or polling after recovery', async (context) => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  let batches = [];
  let flow = cameraVideoPreferences(context, 'CAMERA', { onData: (batch) => batches.push(batch) });
  let reads = [];
  let failures = { 49: 1, 50: 2 };
  let create = runtime.create;
  runtime.create = (options) => {
    let transport = create(options);
    let command = transport.command;
    transport.command = context.mock.fn((...args) => {
      if (args[2] === 'GetUserPreferences') {
        let page = args[3].pageCode[0];
        reads.push(page);
        if (failures[page] > 0) {
          failures[page]--;
          return { status: 14, data: [] };
        }
      }
      return command(...args);
    });
    return transport;
  };
  await flow.client.connect();
  assert.deepEqual(reads, [25, 49, 50]);
  await assert.rejects(flow.client.set('camera', { status_led_brightness: 'auto' }), /unsupported/);
  now += 59999;
  await flow.client.refresh();
  assert.deepEqual(reads, [25, 49, 50]);
  now++;
  await flow.client.refresh();
  assert.deepEqual(reads, [25, 49, 50, 49, 50]);
  assert.equal(flow.client.resources.get('camera').value.cameraSettings.speakerVolume, 80);
  assert.equal(flow.client.resources.get('camera').value.cameraVideoSettings, undefined);
  now += 59999;
  await flow.client.refresh();
  assert.equal(batches.length, 2);
  assert.equal(reads.length, 5);
  now++;
  await flow.client.refresh();
  assert.equal(flow.client.resources.get('camera').value.cameraVideoSettings.night_vision_mode, 'auto');
  now += 120000;
  await flow.client.refresh();
  assert.deepEqual(reads, [25, 49, 50, 49, 50, 50]);
  assert.equal(batches.length, 3);
});

test('denied camera video page stops both push and scheduled reads until the device is replaced', async (context) => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  let flow = cameraVideoPreferences(context, 'CAMERA', { registerPush: pushRegistration });
  await flow.client.connect();
  let transport = flow.transports[0];
  let command = transport.command;
  let reads = 0;
  transport.command = context.mock.fn((...args) => {
    if (args[2] === 'GetUserPreferences' && args[3].pageCode[0] === 50 && ++reads === 1) {
      return { status: 12, data: [] };
    }
    return command(...args);
  });
  for (let i = 0; i < 2; i++) {
    await flow.pushes.at(-1).options.onData(pushed('camera', 'deviceStatus', {}), () => true);
    context.mock.timers.tick(250);
    await flushPush();
    now += 120000;
    await flow.client.refresh();
  }
  assert.equal(reads, 1);
  assert.equal(flow.client.resources.get('camera').value.cameraVideoSettings, undefined);
  await assert.rejects(flow.client.set('camera', { status_led_brightness: 'auto' }), /unsupported/);
  flow.graph.homes[0].devices.at(-1).id.thirdPartyId.id = 'replacement';
  await flow.client.refresh();
  assert.equal(reads, 2);
  assert.equal(flow.client.resources.get('camera').value.cameraVideoSettings.night_vision_mode, 'auto');
});

test('replacement camera identity reads new video settings and rejects failed writes', async (context) => {
  let flow = cameraVideoPreferences(context);
  await flow.client.connect();
  flow.graph.homes[0].devices.at(-1).id.thirdPartyId.id = 'replacement';
  let items = flow.preferences.item.at(-1).subitems;
  items[0].selected.state = 2;
  items[2].selected.state = 1;
  await flow.client.refresh();
  assert.equal(flow.client.resources.get('camera').value.cameraVideoSettings.night_vision_mode, 'off');
  let transport = flow.transports[0];
  let command = transport.command;
  transport.command = context.mock.fn((...args) => args[2] === 'SetUserPreferences'
    ? Promise.resolve({ status: 7, data: [] }) : command(...args));
  await assert.rejects(flow.client.set('camera', { night_vision_mode: 'on' }), /permission denied/);
  assert.equal(flow.client.resources.get('camera').value.cameraVideoSettings.night_vision_mode, 'off');
});

test('retired camera video read cannot publish settings after disconnect', async (context) => {
  let flow = cameraVideoPreferences(context);
  let deferred = Promise.withResolvers();
  let started = false;
  let create = runtime.create;
  runtime.create = (options) => {
    let transport = create(options);
    let command = transport.command;
    transport.command = context.mock.fn((...args) => {
      if (args[2] === 'GetUserPreferences' && args[3].pageCode[0] === 50) {
        started = true;
        return deferred.promise;
      }
      return command(...args);
    });
    return transport;
  };
  let pending = flow.client.connect();
  for (let attempt = 0; attempt < 20 && started === false; attempt++) {
    await setImmediate();
  }
  assert.equal(started, true);
  flow.client.disconnect();
  deferred.resolve({ status: 0, data: [flow.preferences] });
  await pending;
  assert.equal(flow.client.resources.has('camera'), false);
});

const STORED_PUSH_ENROLLMENT = {
  fid: 'c' + 'a'.repeat(21),
  checkin: { androidId: '18446744073709551614', securityToken: '18446744073709551613' },
  fis: { refreshToken: 'fabricated-fis-refresh', authToken: { token: 'fabricated-fis-auth', expiresIn: '3600s' } },
  fisExpires: Date.now() + 3600000,
  gcmToken: 'fabricated-gcm-route',
};

test('retryable authentication failures retain restored push enrollment until logout', async (context) => {
  let store = {
    getItem: context.mock.fn(() => ({ version: 1, state: STORED_PUSH_ENROLLMENT })),
    setItemSync: context.mock.fn(),
    removeItemSync: context.mock.fn(),
  };
  let flow = setup(context, { pushStorage: { store, key: 'fixture' }, registerPush: pushRegistration });
  let retry = () => {
    flow.session.account.authorised = false;
    flow.session.account.allowRetry = true;
    flow.session.emit('disconnect', false);
    flow.session.emit('disconnect', true);
    flow.session.account.authorised = true;
  };
  retry();
  await flow.client.connect();
  let first = flow.pushes[0];
  assert.deepEqual(first.options.enrollmentState.state, STORED_PUSH_ENROLLMENT);
  retry();
  flow.session.emit('authorised');
  await flushPush();
  assert.equal(first.disconnect.mock.callCount(), 1);
  assert.equal(flow.pushes[1].options.enrollmentState, first.options.enrollmentState);
  flow.session.account.allowRetry = false;
  flow.session.emit('disconnect', false);
  flow.session.emit('authorised');
  await flushPush();
  assert.equal(flow.pushes[2].options.enrollmentState.state, undefined);
  assert.equal(store.getItem.mock.callCount(), 1);
  assert.equal(store.setItemSync.mock.callCount(), 0);
  assert.equal(store.removeItemSync.mock.callCount(), 0);
});

test('push enrollment survives API restart without persisting runtime identity or account OAuth', async (context) => {
  let records = new Map();
  let store = {
    getItem: context.mock.fn((key) => structuredClone(records.get(key))),
    setItemSync: context.mock.fn((key, value) => records.set(key, structuredClone(value))),
    removeItemSync: context.mock.fn((key) => records.delete(key)),
  };
  let pushStorage = { store, key: 'fixture-push-enrollment' };
  let flow = setup(context, { pushStorage, registerPush: pushRegistration });
  await flow.client.connect();
  let first = flow.pushes[0];
  let state = { ...structuredClone(STORED_PUSH_ENROLLMENT), uuid: 'old-runtime', oauth2: 'fabricated-private-oauth' };
  first.options.onEnrollment(state);
  state.fis.authToken.token = 'changed-in-memory';
  assert.deepEqual(records.get(pushStorage.key), { version: 1, state: STORED_PUSH_ENROLLMENT });
  flow.client.disconnect();
  first.options.onEnrollment(state);
  assert.equal(store.setItemSync.mock.callCount(), 1, 'late completion after shutdown cannot save');
  let restarted = new HomeGraphAPI({
    uuid: 'new-runtime',
    session: flow.session,
    poll: false,
    pushStorage,
    registerPush: pushRegistration,
  });
  context.after(() => restarted.disconnect());
  await restarted.connect();
  let next = flow.pushes.at(-1);
  assert.equal(next.options.enrollmentState.uuid, 'new-runtime');
  assert.deepEqual(next.options.enrollmentState.state, STORED_PUSH_ENROLLMENT);
  flow.session.emit('disconnect', true);
  flow.session.emit('authorised');
  await flushPush();
  let current = flow.pushes.at(-1);
  next.options.onEnrollment(state);
  next.options.onEnrollment(undefined);
  assert.equal(store.removeItemSync.mock.callCount(), 0, 'superseded receiver cannot remove enrollment');
  assert.equal(store.setItemSync.mock.callCount(), 1, 'superseded receiver cannot save');
  current.options.onEnrollment(undefined);
  assert.equal(records.has(pushStorage.key), false);
  assert.equal(store.removeItemSync.mock.callCount(), 1);
  current.options.onEnrollment(STORED_PUSH_ENROLLMENT);
  assert.deepEqual(records.get(pushStorage.key), { version: 1, state: STORED_PUSH_ENROLLMENT });
  assert.equal(store.setItemSync.mock.callCount(), 2);
  assert.equal(store.getItem.mock.callCount(), 2, 'refresh retains memory without rereading disk');
});

for (let mode of ['read-error', 'version', 'invalid-state', 'write-error', 'remove-error']) {
  test('push enrollment storage failures preserve the receiver and keep errors private: ' + mode, async (context) => {
    let logs = [];
    let saved = undefined;
    let failWrite = mode === 'write-error';
    let store = {
      getItem() {
        if (mode === 'read-error') {
          throw new Error('fabricated-private-storage-error');
        }
        return { version: mode === 'version' ? 99 : 1, state: mode === 'invalid-state' ? {} : STORED_PUSH_ENROLLMENT };
      },
      removeItemSync() {
        throw new Error('fabricated-private-storage-error');
      },
      setItemSync(_key, value) {
        if (failWrite === true) {
          throw new Error('fabricated-private-storage-error');
        }
        saved = value;
      },
    };
    let flow = setup(context, {
      pushStorage: { store, key: 'fixture-push-enrollment' },
      registerPush: pushRegistration,
      log: { debug: (...args) => logs.push(args) },
    });
    await flow.client.connect();
    assert.equal(flow.pushes.length, 1);
    if (mode === 'remove-error') {
      assert.doesNotThrow(() => flow.pushes[0].options.onEnrollment(undefined));
    } else if (mode !== 'write-error') {
      assert.equal(flow.pushes[0].options.enrollmentState.state, undefined);
    }
    assert.doesNotThrow(() => flow.pushes[0].options.onEnrollment(STORED_PUSH_ENROLLMENT));
    failWrite = false;
    flow.pushes[0].options.onEnrollment({ fid: STORED_PUSH_ENROLLMENT.fid });
    assert.deepEqual(saved, { version: 1, state: { fid: STORED_PUSH_ENROLLMENT.fid } });
    flow.pushes[0].options.onEnrollment({ fid: 'invalid' });
    assert.deepEqual(saved, { version: 1, state: { fid: STORED_PUSH_ENROLLMENT.fid } });
    assert.equal(JSON.stringify(logs).includes('fabricated-private'), false);
  });
}
