// Verify protobuf weather discovery and cached trait reconciliation without starting Homebridge or fetching forecasts.
import assert from 'node:assert/strict';
import { importSource } from './helpers/import-source.js';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { DATA_SOURCE, DEVICE_TYPE, NESTLABS_MAC_PREFIX } from '../src/consts.js';
import { crc24, getResourceKey } from '../src/utils.js';

let location = new URL('../src/plugins/weather.js', import.meta.url);
let parent = 'data:text/javascript,' + encodeURIComponent('export default class { static makeValidHKName(name) { return name; } }');
let source = (await readFile(location, 'utf8')).replace(/from '([^']+)'/g, (match, specifier) => {
  return 'from ' + JSON.stringify(specifier === '../HomeKitDevice.js' ? parent : new URL(specifier, location).href);
});
let { default: NestWeather, processRawData } = await importSource(location, source);
let config = { options: {}, homes: [{ protobuf_home_uuid: 'STRUCTURE_HOME', weather: true, elevation: 50 }] };
let serial = NESTLABS_MAC_PREFIX + crc24(DEVICE_TYPE.WEATHER.toUpperCase() + ':FOYER-HOME').toUpperCase();
let traits = {
  structure_info: { rtsStructureId: 'structure.home', hgId: { value: 'foyer-home' }, name: 'Home' },
  structure_location: { city: { value: 'Sydney' }, state: { value: 'NSW' } },
  weather: { current_temperature: 20, current_humidity: 60, condition: 'Clear', postal_code: '2000', country_code: 'AU' },
};

test('weather ignores REST structures and uses Google Home identity regardless of source arrival order', () => {
  let rest = ['structure.home', { source: 'Nest', value: { name: 'Home', weather: traits.weather } }];
  let google = ['STRUCTURE_HOME', { kind: 'STRUCTURE', source: DATA_SOURCE.PROTOBUF, value: traits }];
  assert.deepEqual(processRawData(undefined, Object.fromEntries([rest]), config), {});
  for (let entries of [
    [rest, google],
    [google, rest],
  ]) {
    let devices = processRawData(undefined, Object.fromEntries(entries), config);
    assert.deepEqual(Object.keys(devices), [serial]);
    assert.equal(devices[serial].full, true);
    assert.equal(devices[serial].data.excluded, false);
    assert.equal(devices[serial].data.elevation, 50);
    assert.equal(devices[serial].data.nest_google_device_uuid, 'STRUCTURE_HOME');
  }
});

for (let order of [
  ['structure_info', 'structure_location', 'weather'],
  ['structure_location', 'weather', 'structure_info'],
  ['weather', 'structure_info', 'structure_location'],
]) {
  test('weather initialises from separately arriving traits: ' + order.join(', '), () => {
    let raw = { STRUCTURE_HOME: { kind: 'STRUCTURE', source: DATA_SOURCE.PROTOBUF, value: {} } };
    let devices = undefined;
    for (let field of order) {
      raw.STRUCTURE_HOME.value[field] = traits[field];
      devices = processRawData(undefined, raw, config, undefined, new Map([['STRUCTURE_HOME', { fields: new Set([field]) }]]));
    }
    assert.equal(devices[serial].full, true);
    assert.equal(devices[serial].data.description, 'Sydney - NSW');
    assert.equal(devices[serial].data.current_temperature, 20);
    assert.equal(devices[serial].data.current_humidity, 60);
    raw.STRUCTURE_HOME.value.weather = { ...traits.weather, current_temperature: 23 };
    devices = processRawData(undefined, raw, config, undefined, new Map([['STRUCTURE_HOME', { fields: new Set(['weather']) }]]));
    assert.equal(devices[serial].full, true);
    assert.equal(devices[serial].data.current_temperature, 23);
    assert.deepEqual(
      processRawData(undefined, raw, config, undefined, new Map([['STRUCTURE_HOME', { fields: new Set(['structure_mode']) }]])),
      {},
    );
  });
}

test('weather resolves timezone-only changes from its own home and clears unusable zones', () => {
  let raw = {
    STRUCTURE_HOME: { kind: 'STRUCTURE', source: DATA_SOURCE.PROTOBUF, value: structuredClone(traits) },
    STRUCTURE_OTHER: {
      kind: 'STRUCTURE',
      source: DATA_SOURCE.PROTOBUF,
      value: {
        ...structuredClone(traits),
        structure_info: { rtsStructureId: 'structure.other', hgId: { value: 'other-home' } },
        time_zone: { timezoneName: 'Europe/London' },
      },
    },
  };
  assert.equal(processRawData(undefined, raw, config)[serial].data.timezone, null);
  for (let label of ['time_zone', 'home_timezone']) {
    for (let [reported, expected] of [
      [{ value: 'Australia/Sydney' }, 'Australia/Sydney'],
      ['America/Phoenix', 'America/Phoenix'],
      [{ value: 'Not/AZone' }, null],
      [{ value: '' }, null],
      [{ value: '+05:00' }, null],
      [null, null],
    ]) {
      raw.STRUCTURE_HOME.value[label] = { timezoneName: reported };
      let devices = processRawData(undefined, raw, config, undefined, new Map([['STRUCTURE_HOME', { fields: new Set([label]) }]]));
      assert.equal(devices[serial].full, true);
      assert.equal(devices[serial].data.timezone, expected);
      assert.equal(devices[serial].data.current_temperature, 20);
    }
    delete raw.STRUCTURE_HOME.value[label];
  }
  let devices = processRawData(undefined, raw, config);
  let other = Object.values(devices).find((device) => device.data.nest_google_home_uuid === 'STRUCTURE_OTHER');
  assert.equal(other.data.timezone, 'Europe/London');
  assert.equal(devices[serial].data.timezone, null);
  raw.STRUCTURE_HOME.value.time_zone = {};
  devices = processRawData(undefined, raw, config, undefined, new Map([['STRUCTURE_HOME', { fields: new Set(['time_zone']) }]]));
  assert.equal(devices[serial].data.timezone, null);
});

test('weather does not choose arbitrarily between conflicting home timezone traits', () => {
  let raw = {
    STRUCTURE_HOME: {
      kind: 'STRUCTURE',
      source: DATA_SOURCE.PROTOBUF,
      value: {
        ...structuredClone(traits),
        time_zone: { timezoneName: { value: 'Australia/Sydney' } },
        other_timezone: { timezoneName: 'America/Phoenix' },
      },
    },
  };
  assert.equal(processRawData(undefined, raw, config)[serial].data.timezone, null);
});

test('HomeGraph weather discovers temperature and conditions without inventing humidity or AQI', () => {
  let id = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'home', 'STRUCTURE');
  let raw = {
    [id]: {
      kind: 'STRUCTURE',
      source: DATA_SOURCE.HOMEGRAPH,
      connection: 'account',
      value: {
        home: { uuid: 'home', name: 'Home', address: { timezone: 'Australia/Sydney' } },
      },
    },
  };
  let configuration = { options: { eveHistory: true }, homes: [{ homegraph_home_uuid: id, weather: true, elevation: 75 }] };
  let devices = processRawData(undefined, raw, configuration);
  assert.equal(Object.values(devices)[0].full, false);
  raw[id].value.home.weather = { current_temperature: 0, condition: 'Cloudy' };
  devices = processRawData(undefined, raw, configuration, undefined, new Map([[id, { fields: new Set(['home']) }]]));
  let mapped = Object.values(devices)[0];
  assert.equal(mapped.full, true);
  assert.equal(mapped.data.current_temperature, 0);
  assert.equal(mapped.data.condition, 'Cloudy');
  assert.equal(mapped.data.current_humidity, undefined);
  assert.equal(mapped.data.airQuality, undefined);
  assert.equal(mapped.data.excluded, false);
  assert.equal(mapped.data.eveHistory, true);
  assert.equal(mapped.data.elevation, 75);
  assert.equal(mapped.data.nest_google_home_uuid, id);
  assert.equal(mapped.data.serialNumber, NESTLABS_MAC_PREFIX + crc24('WEATHER:HOME').toUpperCase());
  assert.notEqual(mapped.data.serialNumber, serial);
  configuration.homes[0].weather = false;
  assert.equal(Object.values(processRawData(undefined, raw, configuration))[0].data.excluded, true);
  assert.deepEqual(processRawData(undefined, raw, configuration, undefined, new Map()), {});
});

for (let humidity of [undefined, 60]) {
  test('weather services reflect available readings and preserve service subtypes: humidity=' + humidity, async () => {
    let weather = new NestWeather();
    weather.deviceData = { current_temperature: 25, condition: 'Cloudy', current_humidity: humidity, nest_google_device_uuid: 'home' };
    weather.hap = {
      Service: { TemperatureSensor: 'temperature', HumiditySensor: 'humidity', Battery: 'battery' },
      Characteristic: {
        CurrentTemperature: 'temperature',
        CurrentRelativeHumidity: 'humidity',
        Condition: 'condition',
        WindSpeed: 'wind',
        BatteryLevel: 'battery',
        StatusLowBattery: { BATTERY_LEVEL_NORMAL: 0 },
        ChargingState: { NOT_CHARGEABLE: 2 },
      },
    };
    let services = [];
    let removed = [];
    weather.removeService = (type, subtype) => removed.push([type, subtype]);
    let readings = [];
    weather.addService = (type, name, subtype) => {
      let service = {
        type,
        subtype,
        testCharacteristic: () => true,
        updateCharacteristic: (characteristic, value) => readings.push({ type, characteristic, value }),
      };
      services.push(service);
      return service;
    };
    let characteristics = [];
    weather.addCharacteristic = (service, type) => characteristics.push(type);
    weather.removeCharacteristic = () => {};
    weather.addTimer = () => {};
    weather.history = () => {};
    weather.onAdd();
    assert.deepEqual(removed, humidity === undefined ? [['humidity', 1]] : []);
    assert.deepEqual(
      services.map((service) => service.type),
      humidity === undefined ? ['temperature', 'battery'] : ['temperature', 'humidity', 'battery'],
    );
    assert.equal(
      services.every((service) => service.subtype === 1),
      true,
    );
    assert.deepEqual(characteristics, ['condition']);
    weather.onUpdate(weather.deviceData);
    assert.equal(readings.find((reading) => reading.type === 'temperature' && reading.characteristic === 'temperature').value, 25);
    assert.equal(
      readings.some((reading) => reading.value === undefined),
      false,
    );
    weather.get = async () => ({ location_weather: { current_temperature: 26, condition: 'Sunny' } });
    let updated = undefined;
    weather.update = (values) => {
      updated = values;
    };
    await weather.onTimer({ timer: 'weather' });
    assert.deepEqual(updated, { current_temperature: 26, condition: 'Sunny' });
  });
}

for (let readings of [
  { forecast: 'Fine', station: 'Sydney', condition: 'Clear', wind_direction: 'N', wind_speed: 0, sunrise: 0, sunset: 1730000000 },
  {},
  { forecast: null, station: '', condition: '  ', wind_direction: 1, wind_speed: NaN, sunrise: Infinity, sunset: 'invalid' },
]) {
  test('weather setup reconciles cached optional characteristics from supplied readings: ' + JSON.stringify(readings), () => {
    let weather = new NestWeather();
    let optional = ['ForecastDay', 'ObservationStation', 'Condition', 'WindDirection', 'WindSpeed', 'SunriseTime', 'SunsetTime'];
    let cachedTemperature = { characteristics: new Set(optional) };
    let cachedHumidity = {};
    let services = new Map([
      ['temperature', cachedTemperature],
      ['humidity', cachedHumidity],
      ['pressure', {}],
      ['history', {}],
    ]);
    weather.hap = {
      Service: {
        TemperatureSensor: 'temperature',
        HumiditySensor: 'humidity',
        Battery: 'battery',
        EveAirPressureSensor: 'pressure',
        EveHomeHistory: 'history',
      },
      Characteristic: Object.fromEntries(optional.map((name) => [name, name])),
    };
    weather.deviceData = { current_temperature: 20, current_humidity: 60, elevation: 50, ...readings };
    weather.addService = (type, name, subtype) => {
      assert.equal(subtype, 1);
      if (services.has(type) === false) {
        services.set(type, {});
      }
      return services.get(type);
    };
    weather.removeService = (type) => services.delete(type);
    weather.addCharacteristic = (service, type) => service.characteristics.add(type);
    weather.removeCharacteristic = (service, type) => service.characteristics.delete(type);
    weather.postSetupDetail = () => {};
    weather.addTimer = () => {};
    weather.onAdd();
    assert.equal(weather.temperatureService, cachedTemperature);
    assert.equal(weather.humidityService, cachedHumidity);
    assert.equal(weather.airPressureService, services.get('pressure'));
    assert.equal(services.has('pressure'), true);
    assert.equal(services.has('history'), true);
    assert.deepEqual([...cachedTemperature.characteristics], readings.forecast === 'Fine' ? optional : []);
  });
}

test('HomeGraph weather prefers city and state with home-name fallback and stable serial identity', () => {
  let id = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'home', 'STRUCTURE');
  let raw = {
    [id]: {
      kind: 'STRUCTURE',
      source: DATA_SOURCE.HOMEGRAPH,
      connection: 'account',
      value: { home: { uuid: 'home', name: 'Lawson', weather: { current_temperature: 20 } } },
    },
  };
  let configuration = { options: {}, homes: [{ homegraph_home_uuid: id, weather: true }] };
  for (let [addressComponents, expected] of [
    [{ city: ' Lawson ', state: ' ACT ' }, 'Lawson - ACT'],
    [{ city: 'Lawson' }, 'Lawson'],
    [{ city: ' ', state: 'ACT' }, 'Lawson'],
    [{ city: 'Lawson', state: 123 }, 'Lawson'],
    [undefined, 'Lawson'],
  ]) {
    raw[id].value.home.address = { addressComponents };
    let result = Object.values(processRawData(undefined, raw, configuration))[0];
    assert.equal(result.full, true);
    assert.equal(result.data.description, expected);
    assert.equal(result.data.serialNumber, NESTLABS_MAC_PREFIX + crc24('WEATHER:HOME').toUpperCase());
  }
});

for (let source of [DATA_SOURCE.PROTOBUF, DATA_SOURCE.HOMEGRAPH]) {
  test('weather opt-in remains independent of common device inclusion: ' + source, () => {
    let homegraph = source === DATA_SOURCE.HOMEGRAPH;
    let id = homegraph === true ? getResourceKey('account', source, 'home', 'STRUCTURE') : 'STRUCTURE_HOME';
    let raw = {
      [id]: {
        kind: 'STRUCTURE',
        source,
        connection: 'account',
        value:
          homegraph === true
            ? { home: { uuid: 'home', name: 'Home', weather: { current_temperature: 20, condition: 'Clear' } } }
            : structuredClone(traits),
      },
    };
    let configuration = {
      options: { exclude: true, eveHistory: true },
      homes: [{ [homegraph === true ? 'homegraph_home_uuid' : 'protobuf_home_uuid']: id, weather: true, elevation: 75 }],
    };
    let initial = Object.values(processRawData(undefined, raw, configuration))[0].data;
    configuration.devices = [{ serialNumber: initial.serialNumber, exclude: false, eveHistory: false }];
    for (let enabled of [false, true]) {
      configuration.homes[0].weather = enabled;
      let mapped = Object.values(processRawData(undefined, raw, configuration))[0];
      assert.equal(mapped.full, true);
      assert.equal(mapped.data.excluded, enabled !== true);
      assert.equal(mapped.data.eveHistory, false);
      assert.equal(mapped.data.elevation, 75);
    }
  });
}
