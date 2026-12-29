// Verify thermostat, Heat Link and temperature-sensor mappings across supported APIs.
// Fixture setup remains local to the contract it supports.
import { getResourceKey } from '../src/utils.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { importSource } from './helpers/import-source.js';
import { DATA_SOURCE, DEVICE_TYPE, LOW_BATTERY_LEVEL, PROTOBUF_RESOURCES } from '../src/consts.js';
import { readFile } from 'node:fs/promises';
import HomeKitDevice from '../src/HomeKitDevice/HomeKitDevice.js';
import hap from './helpers/homebridge-hap.js';

// Redacted shape from CMJM86's third-generation thermostat in issue #359.
// The Nest app changed targetHumidity 50 -> 55 -> 50 while the specific target stayed empty.
{
  let { processRawData } = await importSource(new URL('../src/plugins/thermostat.js', import.meta.url));
  for (let [label, settings, capabilities, expected, enabled] of [
    ['reported target', { targetHumidity: { value: 50, enabled: true }, humidifierTargetHumidity: {} }, { hasHumidifier: true }, 50, true],
    [
      'specific target wins',
      { targetHumidity: { value: 50, enabled: true }, humidifierTargetHumidity: { value: 45, enabled: false } },
      { hasHumidifier: true },
      45,
      false,
    ],
    ['generic zero and omitted false', { targetHumidity: { value: 0 }, humidifierTargetHumidity: {} }, { hasHumidifier: true }, 0, false],
    [
      'dual equipment is ambiguous',
      { targetHumidity: { value: 50, enabled: true }, humidifierTargetHumidity: {} },
      { hasHumidifier: true, hasDehumidifier: true },
      undefined,
      undefined,
    ],
    ['dehumidifier only', { targetHumidity: { value: 50, enabled: true } }, { hasDehumidifier: true }, undefined, undefined],
    ['missing targets', {}, { hasHumidifier: true }, undefined, undefined],
    ['null target', { targetHumidity: { value: null, enabled: true } }, { hasHumidifier: true }, undefined, undefined],
    ['invalid target', { targetHumidity: { value: 101, enabled: true } }, { hasHumidifier: true }, undefined, undefined],
  ]) {
    test('protobuf humidifier mapping: ' + label, () => {
      let raw = {
        DEVICE_TEST: {
          kind: 'DEVICE',
          source: DATA_SOURCE.PROTOBUF,
          value: {
            device_identity: { serialNumber: 'HUMIDITY_FIXTURE' },
            configuration_done: { deviceReady: true },
            device_info: { typeName: 'nest.resource.NestLearningThermostat3Resource', pairerId: { resourceId: 'STRUCTURE_HOME' } },
            hvac_equipment_capabilities: capabilities,
            humidity_control_settings: settings,
            hvac_control: { hvacState: {} },
          },
        },
        STRUCTURE_HOME: { kind: 'STRUCTURE', source: DATA_SOURCE.PROTOBUF, value: {} },
      };
      let before = structuredClone(raw);
      let data = processRawData(undefined, raw, { options: {} }).HUMIDITY_FIXTURE.data;
      assert.equal(data.target_humidity_humidifier, expected);
      assert.equal(data.humidifier_enabled, enabled);
      assert.equal(data.humidifier_state, false, 'enabled does not imply equipment running');
      assert.deepEqual(raw, before);
      if (label === 'reported target') {
        for (let target of [55, 50]) {
          settings.targetHumidity.value = target;
          let changes = new Map([['DEVICE_TEST', { fields: new Set(['humidity_control_settings']) }]]);
          data = processRawData(undefined, raw, { options: {} }, undefined, changes).HUMIDITY_FIXTURE.data;
          assert.equal(data.target_humidity_humidifier, target);
          assert.equal(data.humidifier_enabled, true);
        }
      }
    });
  }
}
// Single-control generic targets and independent dual-control targets share the same normalised contract.
{
  let { processRawData } = await importSource(new URL('../src/plugins/thermostat.js', import.meta.url));
  for (let [settings, capabilities, expected] of [
    [
      { targetHumidity: { value: 60, enabled: true }, dehumidifierTargetHumidity: {} },
      { hasDehumidifier: true },
      [undefined, undefined, 60, true],
    ],
    [{ targetHumidity: { value: 60 } }, { hasDehumidifier: true }, [undefined, undefined, 60, false]],
    [
      { targetHumidity: { value: 60, enabled: true } },
      { hasHumidifier: true, hasDehumidifier: true },
      [undefined, undefined, undefined, undefined],
    ],
    [{ targetHumidity: { value: null, enabled: true } }, { hasDehumidifier: true }, [undefined, undefined, undefined, undefined]],
    [
      { dehumidifierTargetHumidity: { value: 101, enabled: true } },
      { hasDehumidifier: true },
      [undefined, undefined, undefined, undefined],
    ],
    [
      {
        targetHumidity: { value: 50, enabled: true },
        humidifierTargetHumidity: { value: 40, enabled: false },
        dehumidifierTargetHumidity: { value: 60, enabled: true },
      },
      { hasHumidifier: true, hasDehumidifier: true },
      [40, false, 60, true],
    ],
  ]) {
    test('protobuf humidity control selection: ' + JSON.stringify(settings) + JSON.stringify(capabilities), () => {
      let raw = {
        DEVICE_TEST: {
          kind: 'DEVICE',
          source: DATA_SOURCE.PROTOBUF,
          value: {
            device_identity: { serialNumber: 'HUMIDITY_FIXTURE' },
            configuration_done: { deviceReady: true },
            device_info: { typeName: 'nest.resource.NestLearningThermostat3Resource', pairerId: { resourceId: 'STRUCTURE_HOME' } },
            hvac_equipment_capabilities: capabilities,
            humidity_control_settings: settings,
            hvac_control: { hvacState: {} },
          },
        },
        STRUCTURE_HOME: { kind: 'STRUCTURE', source: DATA_SOURCE.PROTOBUF, value: {} },
      };
      let before = structuredClone(raw);
      let data = processRawData(undefined, raw, { options: {} }).HUMIDITY_FIXTURE.data;
      assert.deepEqual(
        [data.target_humidity_humidifier, data.humidifier_enabled, data.target_humidity_dehumidifier, data.dehumidifier_enabled],
        expected,
      );
      assert.equal(data.humidifier_state, false);
      assert.equal(data.dehumidifier_state, false);
      assert.deepEqual(raw, before);
    });
  }
}
// thermostat fixtures and contracts.
{
  // Verify source preference and effective operating modes using the file-backed thermostat mapper.

  let { processRawData } = await importSource(new URL('../src/plugins/thermostat.js', import.meta.url));

  for (let eco of ['manual', 'auto']) {
    for (let normalMode of ['off', 'heat', 'cool', 'range']) {
      test('Eco with both limits disabled maps to Off: ' + DATA_SOURCE.PROTOBUF + '/' + eco + '/' + normalMode, () => {
        let id = 'DEVICE_GOOGLE';
        let value = {
          device_identity: { serialNumber: 'SERIAL' },
          configuration_done: { deviceReady: true },
          device_info: { typeName: 'nest.resource.NestLearningThermostat3Resource', pairerId: { resourceId: 'STRUCTURE_HOME' } },
          eco_mode_state: { ecoMode: eco === 'manual' ? 'ECO_MODE_MANUAL_ECO' : 'ECO_MODE_AUTO_ECO' },
          eco_mode_settings: {
            ecoTemperatureHeat: { enabled: false, value: { value: 4.5 } },
            ecoTemperatureCool: { enabled: false, value: { value: 24.5 } },
          },
          target_temperature_settings: {
            enabled: { value: normalMode !== 'off' },
            targetTemperature: {
              setpointType: 'SET_POINT_TYPE_' + (normalMode === 'off' ? 'heat' : normalMode).toUpperCase(),
              heatingTarget: { value: 19 },
              coolingTarget: { value: 25 },
            },
          },
        };
        let raw = {
          [id]: { kind: 'DEVICE', source: DATA_SOURCE.PROTOBUF, value },
          STRUCTURE_HOME: { value: {} },
        };
        let field = 'eco_mode_state';
        let changed = new Map([[id, { fields: new Set([field]) }]]);
        let before = structuredClone(raw);
        let mapped = processRawData(undefined, raw, { options: {} }, undefined, changed).SERIAL.data;
        assert.equal(mapped.hvac_mode, 'off');
        assert.equal(mapped.eco_mode, eco);
        assert.equal(mapped.target_temperature_low, 19);
        assert.equal(mapped.target_temperature_high, 25);
        assert.deepEqual(raw, before, 'Presentation must not change the source mode needed after Eco');

        // Changing only enable flags must replace only that side's mapped target.
        for (let [heatEnabled, coolEnabled, low, high] of [
          [true, false, 4.5, 25],
          [false, true, 19, 24.5],
          [true, true, 4.5, 24.5],
          [false, false, 19, 25],
        ]) {
          value.eco_mode_settings.ecoTemperatureHeat.enabled = heatEnabled;
          value.eco_mode_settings.ecoTemperatureCool.enabled = coolEnabled;

          let flagsChanged = new Map([
            [
              id,
              {
                fields: new Set(['eco_mode_settings']),
              },
            ],
          ]);
          mapped = processRawData(undefined, raw, { options: {} }, undefined, flagsChanged).SERIAL.data;
          assert.equal(mapped.target_temperature_low, low);
          assert.equal(mapped.target_temperature_high, high);
        }

        // Missing settings do not confirm that both Eco sides are disabled.

        delete value.eco_mode_settings.ecoTemperatureHeat.enabled;

        mapped = processRawData(undefined, raw, { options: {} }, undefined, changed).SERIAL.data;
        assert.equal(mapped.hvac_mode, normalMode);

        value.eco_mode_settings.ecoTemperatureHeat.enabled = false;
        value.eco_mode_state.ecoMode = 'ECO_MODE_UNSPECIFIED';

        mapped = processRawData(undefined, raw, { options: {} }, undefined, changed).SERIAL.data;
        assert.equal(mapped.hvac_mode, normalMode);
        assert.equal(mapped.eco_mode, 'unknown');

        value.eco_mode_state.ecoMode = 'ECO_MODE_INACTIVE';

        mapped = processRawData(undefined, raw, { options: {} }, undefined, changed).SERIAL.data;
        assert.equal(mapped.hvac_mode, normalMode);
        assert.equal(mapped.eco_mode, 'off');
        assert.equal(mapped.target_temperature_low, 19);
        assert.equal(mapped.target_temperature_high, 25);
      });
    }
  }

  for (let firstSource of ['Nest', DATA_SOURCE.PROTOBUF]) {
    test('thermostat mapper ignores retired REST arriving first from ' + firstSource, () => {
      let nest = ['device.nest', { source: 'Nest', value: { serial_number: 'SERIAL', backplate_temperature: 19 } }];
      let google = [
        'DEVICE_GOOGLE',
        {
          kind: 'DEVICE',
          source: DATA_SOURCE.PROTOBUF,
          value: {
            device_identity: { serialNumber: 'SERIAL' },
            device_info: { typeName: 'nest.resource.NestLearningThermostat3Resource', pairerId: { resourceId: 'STRUCTURE_HOME' } },
            configuration_done: { deviceReady: true },
            current_temperature: { temperatureValue: { temperature: { value: 21 } } },
          },
        },
      ];
      let raw = {
        ...Object.fromEntries(firstSource === 'Nest' ? [nest, google] : [google, nest]),
        'track.SERIAL': { value: {} },
        'shared.SERIAL': { value: {} },
        'link.SERIAL': { value: { structure: 'structure.home' } },
        'where.home': { value: {} },
        STRUCTURE_HOME: { value: {} },
      };
      let mapped = processRawData(
        undefined,
        raw,
        { options: {} },
        undefined,
        new Map([['DEVICE_GOOGLE', { fields: new Set(['current_temperature']) }]]),
      );
      assert.equal(mapped.SERIAL.full, false);
      assert.equal(mapped.SERIAL.data.nest_google_device_uuid, 'DEVICE_GOOGLE');
      assert.equal(mapped.SERIAL.data.current_temperature, 21);
      assert.deepEqual(
        processRawData(
          undefined,
          raw,
          { options: {} },
          undefined,
          new Map([['device.nest', { fields: new Set(['backplate_temperature']) }]]),
        ),
        {},
      );
      delete raw.DEVICE_GOOGLE;
      assert.deepEqual(
        processRawData(
          undefined,
          raw,
          { options: {} },
          undefined,
          new Map([['device.nest', { fields: new Set(['backplate_temperature']) }]]),
        ),
        {},
      );
    });
  }

  // Fabricated equivalents of the captured Foyer scalar buckets, with physical
  // identity supplied by the device's Technical Information page.
  function homeGraphThermostat(mode = 'cool') {
    return {
      [getResourceKey('account', 'HomeGraph', 'home', 'STRUCTURE')]: {
        kind: 'STRUCTURE',
        source: DATA_SOURCE.HOMEGRAPH,
        connection: 'account',
        value: { home: { uuid: 'home', name: 'Home', rooms: [{ uuid: 'room', name: 'Kitchen' }] } },
      },
      [getResourceKey('account', 'HomeGraph', 'thermostat')]: {
        kind: 'DEVICE',
        source: DATA_SOURCE.HOMEGRAPH,
        connection: 'account',
        value: {
          structureId: 'home',
          roomId: 'room',
          technicalInformation: { serialNumber: 'THERMOSTAT' },
          googleHome: {
            id: { googleUuid: 'thermostat', thirdPartyId: { idType: 'nest-home-assistant-prod' } },
            type: 'action.devices.types.THERMOSTAT',
            displayName: 'Kitchen',
            hardware: { model: 'Nest Thermostat E', softwareVersion: '6.5-14' },
          },
          'deviceStatus.online': { boolean: true },
          'temperatureSetting.mode': { text: mode },
          'temperatureSetting.activeThermostatMode': { text: 'none' },
          'temperatureSetting.ambientAirTemperatureC': { number: 22.5 },
          'temperatureSetting.backplateAmbientAirTemperatureC': { number: 22 },
          'temperatureSetting.ambientAirHumidity': { number: 0.533 },
          'temperatureSetting.thermostatTemperatureSetpointC': { number: 24.5 },
          'attributes.temperatureSetting.availableThermostatModes': {
            array: { values: ['heat', 'cool', 'heatcool', 'eco', 'off'].map((text) => ({ text })) },
          },
          'attributes.temperatureSetting.temperatureUnit': { text: 'C' },
          'attributes.fanSpeed.availableFanSpeeds': {
            properties: {
              properties: [
                {
                  name: 'speeds',
                  value: {
                    array: {
                      values: ['OFF', 'S1'].map((text) => ({ properties: { properties: [{ name: 'speed_name', value: { text } }] } })),
                    },
                  },
                },
              ],
            },
          },
          'fanSpeed.currentFanSpeedSetting': { text: 'OFF' },
          'fanSettings.fanTimerEndTimestampSec': { number: 0 },
        },
      },
    };
  }

  for (let type of ['humidifier', 'dehumidifier', 'none', undefined]) {
    test('HomeGraph humidity discovery maps the configured control: ' + type, () => {
      let raw = homeGraphThermostat();
      let settings = type === undefined ? {} : type === 'none' ? { type } : { type, enabled: true, target: 55 };
      raw[getResourceKey('account', 'HomeGraph', 'thermostat')].value.humiditySettings = settings;
      let data = mappedHomeGraph(raw).data;
      assert.equal(data.has_humidifier, type === undefined ? undefined : type === 'humidifier');
      assert.equal(data.has_dehumidifier, type === undefined ? undefined : type === 'dehumidifier');
      assert.equal(data.humidifier_enabled, type === 'humidifier' ? true : undefined);
      assert.equal(data.dehumidifier_enabled, type === 'dehumidifier' ? true : undefined);
      assert.equal(data.target_humidity_humidifier, type === 'humidifier' ? 55 : undefined);
      assert.equal(data.target_humidity_dehumidifier, type === 'dehumidifier' ? 55 : undefined);
      assert.notEqual(data.humidifier_state, true);
      assert.notEqual(data.dehumidifier_state, true);
    });
  }
  test('HomeGraph thermostat firmware must be device reported', () => {
    let raw = homeGraphThermostat('cool');
    delete raw[getResourceKey('account', 'HomeGraph', 'thermostat')].value.googleHome.hardware.softwareVersion;
    let result = mappedHomeGraph(raw);
    assert.equal(result.data.softwareVersion, undefined);
    assert.equal(result.full, false);
  });

  // Product families from no1knows's EU capture and the local Thermostat E
  // capture; numeric suffixes within the EU family retain one product name.
  for (let [model, expected] of [
    // HomeGraph technical model identifiers reported in issue #402.
    ['NEST_THERMOSTAT_DISPLAY_3.7', 'Learning Thermostat (3rd gen)'],
    ['NEST_THERMOSTAT_DISPLAY_3', 'Learning Thermostat (3rd gen)'],
    ['NEST_LEARNING_THERMOSTAT_4.8', 'Learning Thermostat (4th gen)'],
    ['NEST_LEARNING_THERMOSTAT_4', 'Learning Thermostat (4th gen)'],
    ['NEST_THERMOSTAT_3_DISPLAY_WITH_HEAT_LINK.4', 'Learning Thermostat (3rd gen, EU/UK)'],
    ['NEST_THERMOSTAT_3_DISPLAY_WITH_HEAT_LINK.6', 'Learning Thermostat (3rd gen, EU/UK)'],
    ['NEST_THERMOSTAT_3_DISPLAY_WITH_HEAT_LINK.7', 'Learning Thermostat (3rd gen, EU/UK)'],
    ['NEST_THERMOSTAT_E_DISPLAY.8', 'Thermostat E (1st gen)'],
    ['NEST_THERMOSTAT_E_DISPLAY', 'Thermostat E (1st gen)'],
    ['NEST_THERMOSTAT_3_DISPLAY_WITH_HEAT_LINK', 'Learning Thermostat (3rd gen, EU/UK)'],
  ]) {
    test('HomeGraph thermostat technical model names the captured product: ' + model, () => {
      let raw = homeGraphThermostat();
      let id = getResourceKey('account', 'HomeGraph', 'thermostat');
      raw[id].value.technicalInformation.model = model;
      raw[id].value.googleHome.hardware.model = 'Thermostat';
      let result = mappedHomeGraph(raw);
      assert.equal(result.data.model, expected);
      assert.equal(result.data.battery_rechargeable, true);
      assert.equal(result.data.serialNumber, 'THERMOSTAT');
      assert.equal(result.data.nest_google_device_uuid, id);
      let changed = new Map([[id, { fields: new Set(['technicalInformation']) }]]);
      assert.equal(mappedHomeGraph(raw, changed).data.model, expected);
    });
  }

  test('HomeGraph third-generation thermostat model does not require a Heat Link suffix', () => {
    for (let model of ['NEST_THERMOSTAT_3_DISPLAY', 'NEST_THERMOSTAT_3_DISPLAY.7']) {
      let raw = homeGraphThermostat();
      raw[getResourceKey('account', 'HomeGraph', 'thermostat')].value.technicalInformation.model = model;
      assert.equal(mappedHomeGraph(raw).data.model, 'Learning Thermostat (3rd gen)');
    }
  });

  test('unrecognised or missing HomeGraph technical model keeps the reported hardware name', () => {
    for (let model of [
      undefined,
      'NEST_FUTURE_THERMOSTAT.1',
      'NEST_THERMOSTAT_2_DISPLAY.7',
      'NEST_THERMOSTAT_E_DISPLAY_OTHER.8',
      'NEST_THERMOSTAT_3_DISPLAY_OTHER.8',
      'NEST_THERMOSTAT_DISPLAY_30.7',
      'NEST_LEARNING_THERMOSTAT_40.8',
      'NEST_THERMOSTAT_3_DISPLAY_WITH_HEAT_LINK_OTHER.8',
      'NEST_THERMOSTAT_30_DISPLAY_WITH_HEAT_LINK.7',
    ]) {
      let raw = homeGraphThermostat();
      let id = getResourceKey('account', 'HomeGraph', 'thermostat');
      raw[id].value.technicalInformation.model = model;
      raw[id].value.googleHome.hardware.model = 'Future reported thermostat';
      assert.equal(mappedHomeGraph(raw).data.model, 'Future reported thermostat');
    }
  });

  function mappedHomeGraph(raw, changed) {
    return processRawData(
      undefined,
      raw,
      { options: {}, homes: [{ homegraph_home_uuid: getResourceKey('account', 'HomeGraph', 'home', 'STRUCTURE'), exclude: true }] },
      undefined,
      changed,
    )?.THERMOSTAT;
  }

  test('HomeGraph leaves missing built-in temperature undefined and accepts later readings', () => {
    let raw = homeGraphThermostat();
    let key = getResourceKey('account', 'HomeGraph', 'thermostat');
    let result = mappedHomeGraph(raw);
    assert.equal(result.full, true);
    assert.equal(result.data.backplate_temperature, 22);
    delete raw[key].value['temperatureSetting.backplateAmbientAirTemperatureC'];
    result = mappedHomeGraph(raw);
    assert.equal(result.full, true);
    assert.equal(result.data.backplate_temperature, undefined);
    raw[key].value['temperatureSetting.backplateAmbientAirTemperatureC'] = { number: 21.5 };
    assert.equal(mappedHomeGraph(raw).data.backplate_temperature, 21.5);
    raw[key].value['temperatureSetting.ambientAirTemperatureC'] = { number: 19 };
    result = mappedHomeGraph(raw, new Map([[key, { fields: new Set(['temperatureSetting.ambientAirTemperatureC']) }]]));
    assert.equal(result.data.current_temperature, 19);
    assert.equal(result.data.backplate_temperature, 21.5);
  });

  test('HomeGraph thermostat maps Cool 24.5, humidity, fan and stable physical identity', () => {
    let raw = homeGraphThermostat();
    let before = structuredClone(raw);
    let result = mappedHomeGraph(raw);
    assert.equal(result.full, true);
    assert.equal(result.data.serialNumber, 'THERMOSTAT');
    assert.equal(result.data.hvac_mode, 'cool');
    assert.equal(result.data.target_temperature, 24.5);
    assert.equal(result.data.target_temperature_high, 24.5);
    assert.equal(result.data.current_temperature, 22.5);
    assert.equal(result.data.current_humidity, 53);
    assert.equal(result.data.temperature_scale, 'C');
    assert.equal(result.data.can_heat, true);
    assert.equal(result.data.can_cool, true);
    assert.equal(result.data.has_fan, true);
    assert.equal(result.data.fan_max_speed, 1);
    assert.equal(result.data.fan_state, false);
    assert.equal(result.data.fan_duration, 900);
    assert.equal(result.data.excluded, true);
    assert.equal(result.data.battery_level, undefined);
    assert.equal(result.data.source, undefined);
    assert.equal(result.data.googleHome, undefined);
    assert.equal(result.data.logThermostatEvents, false);
    for (let [global, override, expected] of [
      [false, undefined, false],
      [true, undefined, true],
      [true, false, false],
      [false, true, true],
    ]) {
      let mapped = processRawData(undefined, raw, {
        options: { logThermostatEvents: global },
        devices: override === undefined ? [] : [{ serialNumber: 'thermostat', logThermostatEvents: override }],
      });
      assert.equal(mapped.THERMOSTAT.data.logThermostatEvents, expected);
    }
    assert.deepEqual(raw, before);
  });

  for (let [mode, low, high, expected, target] of [
    ['heat', undefined, undefined, 'heat', 24.5],
    ['heatcool', 19, 25, 'range', 22],
    ['eco', 19, 25, 'ecorange', 22],
    ['eco', 19, undefined, 'ecoheat', 19],
    ['eco', undefined, 25, 'ecocool', 25],
    ['eco', undefined, undefined, 'off', undefined],
    ['off', undefined, undefined, 'off', undefined],
    ['on', 19, 25, 'range', 22],
    ['unrecognised', undefined, undefined, undefined, undefined],
  ]) {
    test('HomeGraph thermostat effective mode ' + mode + '/' + low + '/' + high, () => {
      let raw = homeGraphThermostat(mode);
      let value = raw[getResourceKey('account', 'HomeGraph', 'thermostat')].value;
      if (mode !== 'heat') {
        delete value['temperatureSetting.thermostatTemperatureSetpointC'];
      }
      if (low !== undefined) {
        value['temperatureSetting.thermostatTemperatureSetpointLowC'] = { number: low };
      }
      if (high !== undefined) {
        value['temperatureSetting.thermostatTemperatureSetpointHighC'] = { number: high };
      }
      let result = mappedHomeGraph(raw).data;
      assert.equal(result.hvac_mode, expected);
      assert.equal(result.target_temperature, target);
      assert.equal(result.target_temperature_low, mode === 'heat' ? 24.5 : low);
      assert.equal(result.target_temperature_high, high);
    });
  }

  test('HomeGraph selected sensor follows only explicitly linked same-account/home temperatures', () => {
    let raw = homeGraphThermostat();
    let value = raw[getResourceKey('account', 'HomeGraph', 'thermostat')].value;
    value['temperatureSetting.knownThermostatTemperatureSensors'] = {
      array: { values: [{ properties: { properties: [{ name: 'sensorId', value: { text: 'sensor' } }] } }] },
    };
    value['temperatureSetting.activeThermostatTemperatureSensors'] = { array: { values: [{ text: 'sensor' }] } };
    raw[getResourceKey('account', 'HomeGraph', 'sensor')] = {
      kind: 'DEVICE',
      source: DATA_SOURCE.HOMEGRAPH,
      connection: 'account',
      value: {
        structureId: 'home',
        googleHome: { id: { googleUuid: 'sensor' } },
        'temperatureSetting.ambientAirTemperatureC': { number: 18.5 },
      },
    };
    let changed = new Map([[getResourceKey('account', 'HomeGraph', 'sensor'), {}]]);
    let mapped = mappedHomeGraph(raw, changed).data;
    assert.equal(mapped.current_temperature, 18.5);
    assert.equal(mapped.active_rcs_sensor, getResourceKey('account', 'HomeGraph', 'sensor'));
    assert.deepEqual(mapped.linked_rcs_sensors, [getResourceKey('account', 'HomeGraph', 'sensor')]);
    raw[getResourceKey('account', 'HomeGraph', 'sensor')].connection = 'other';
    assert.equal(mappedHomeGraph(raw).data.current_temperature, 22.5);
    raw[getResourceKey('account', 'HomeGraph', 'sensor')].connection = 'account';
    raw[getResourceKey('account', 'HomeGraph', 'sensor')].value.structureId = 'other';
    assert.equal(mappedHomeGraph(raw).data.current_temperature, 22.5);
    value['temperatureSetting.activeThermostatTemperatureSensors'] = { array: { values: [{ text: 'thermostat' }] } };
    assert.equal(mappedHomeGraph(raw).data.active_rcs_sensor, '');
  });

  test('HomeGraph thermostat battery capability uses technical identity before the hardware name', () => {
    let raw = homeGraphThermostat();
    let value = raw[getResourceKey('account', 'HomeGraph', 'thermostat')].value;
    value.googleHome.hardware.model = 'Nest Thermostat';
    assert.equal(mappedHomeGraph(raw).data.battery_rechargeable, false);
    value.technicalInformation.model = 'NEST_THERMOSTAT_E_DISPLAY.8';
    assert.equal(mappedHomeGraph(raw).data.battery_rechargeable, true);
    value.technicalInformation.model = 'unknown';
    value.googleHome.hardware.model = 'Thermostat';
    assert.equal(mappedHomeGraph(raw).data.battery_rechargeable, null);
  });

  test('HomeGraph thermostat charging accepts only boolean readings independently of battery level', () => {
    let raw = homeGraphThermostat();
    let id = getResourceKey('account', 'HomeGraph', 'thermostat');
    let value = raw[id].value;
    assert.equal(mappedHomeGraph(raw).data.battery_charging, null);
    for (let flag of [true, false, 'false', 1, null]) {
      value['charging.isCharging'] = { boolean: flag };
      let result = mappedHomeGraph(raw, new Map([[id, { fields: new Set(['charging.isCharging']) }]]));
      assert.equal(result.data.battery_charging, typeof flag === 'boolean' ? flag : null);
    }
  });

  test('HomeGraph thermostat missing identity stays partial and invalid values stay unknown', () => {
    let raw = homeGraphThermostat();
    let value = raw[getResourceKey('account', 'HomeGraph', 'thermostat')].value;
    delete value.technicalInformation;
    assert.equal(mappedHomeGraph(raw), undefined);
    value.technicalInformation = { serialNumber: 'THERMOSTAT' };
    delete value['attributes.temperatureSetting.temperatureUnit'];
    value['temperatureSetting.ambientAirHumidity'] = { number: 2 };
    value['temperatureSetting.thermostatTemperatureSetpointC'] = { number: NaN };
    value['charging.capacityRemainingPercentage'] = { number: 85 };
    assert.equal(mappedHomeGraph(raw).data.temperature_scale, 'C');
    assert.equal(mappedHomeGraph(raw).data.target_temperature, undefined);
    assert.equal(mappedHomeGraph(raw).data.current_humidity, undefined);
    assert.equal(mappedHomeGraph(raw).data.battery_level, 85);
    value['charging.capacityRemainingPercentage'] = { number: 101 };
    value['charging.descriptiveCapacityRemaining'] = { text: 'medium' };
    assert.equal(mappedHomeGraph(raw).data.battery_level, 50);
  });

  for (let order of ['protobuf-first', 'homegraph-first']) {
    test('complete HomeGraph thermostat wins source selection: ' + order, () => {
      let homeGraph = homeGraphThermostat();
      let protobuf = {
        DEVICE_PROTO: {
          kind: 'DEVICE',
          source: DATA_SOURCE.PROTOBUF,
          value: {
            device_identity: { serialNumber: 'THERMOSTAT', softwareVersion: '1.0' },
            device_info: { typeName: 'nest.resource.NestLearningThermostat3Resource', pairerId: { resourceId: 'STRUCTURE_PROTO' } },
            configuration_done: { deviceReady: true },
            label: { label: 'Thermostat' },
            current_temperature: { temperatureValue: { temperature: { value: 18 } } },
          },
        },
        STRUCTURE_PROTO: { value: {} },
      };
      let raw = order === 'protobuf-first' ? { ...protobuf, ...homeGraph } : { ...homeGraph, ...protobuf };
      assert.equal(mappedHomeGraph(raw).full, true);
      assert.equal(mappedHomeGraph(raw).data.nest_google_device_uuid, getResourceKey('account', 'HomeGraph', 'thermostat'));
      assert.equal(
        mappedHomeGraph(raw, new Map([['DEVICE_PROTO', {}]])).data.nest_google_device_uuid,
        getResourceKey('account', 'HomeGraph', 'thermostat'),
      );
      let preferred = raw[getResourceKey('account', 'HomeGraph', 'thermostat')].value;
      preferred.googleHome.hardware.model = 'Nest Thermostat';
      assert.equal(mappedHomeGraph(raw).data.battery_rechargeable, true);
      preferred['deviceStatus.online'].boolean = false;
      preferred['temperatureSetting.ambientAirTemperatureC'].number = 0;
      raw.DEVICE_PROTO.value.remote_comfort_sensing_settings = {
        activeRcsSelection: { activeRcsSensor: { resourceId: 'DEVICE_PROTO_SENSOR' } },
        associatedRcsSensors: [{ deviceId: { resourceId: 'DEVICE_PROTO_SENSOR' } }],
      };
      let combined = mappedHomeGraph(raw, new Map([['DEVICE_PROTO', {}]])).data;
      assert.equal(combined.online, false);
      assert.equal(combined.current_temperature, 0);
      assert.equal(combined.active_rcs_sensor, undefined, 'do not borrow a sensor ID from the other API');
      assert.equal(combined.linked_rcs_sensors, undefined);
      delete preferred.googleHome.hardware.softwareVersion;
      delete preferred['temperatureSetting.ambientAirTemperatureC'];
      combined = mappedHomeGraph(raw, new Map([['DEVICE_PROTO', {}]])).data;
      assert.equal(combined.softwareVersion, '1.0.0');
      assert.equal(combined.current_temperature, 18);
      assert.equal(combined.nest_google_device_uuid, getResourceKey('account', 'HomeGraph', 'thermostat'));
      delete raw[getResourceKey('account', 'HomeGraph', 'thermostat')].value.technicalInformation;
      assert.equal(mappedHomeGraph(raw).data.nest_google_device_uuid, 'DEVICE_PROTO');
    });
  }

  test('HomeGraph thermostat reports fan activity, HVAC activity, Fahrenheit and ignores unrelated batches', () => {
    let raw = homeGraphThermostat();
    let value = raw[getResourceKey('account', 'HomeGraph', 'thermostat')].value;
    value['attributes.temperatureSetting.temperatureUnit'] = { text: 'F' };
    value['fanSettings.fanTimerEndTimestampSec'] = { number: Date.now() / 1000 + 900 };
    value['fanSpeed.currentFanSpeedSetting'] = { text: 'S1' };
    for (let [reported, expected] of [
      ['heat', 'heating'],
      ['cool', 'cooling'],
      ['unknown', undefined],
    ]) {
      value['temperatureSetting.activeThermostatMode'] = { text: reported };
      let mapped = mappedHomeGraph(raw).data;
      assert.equal(mapped.hvac_state, expected);
      assert.equal(mapped.temperature_scale, 'F');
      assert.equal(mapped.fan_state, true);
      assert.equal(mapped.fan_timer_speed, 1);
    }
    assert.equal(mappedHomeGraph(raw, new Map([['unrelated', {}]])), undefined);
  });
}

// tempsensor fixtures and contracts.
{
  // Exercise HomeGraph sensor mapping through the normal field map, with physical
  // identities and fabricated account/home relationships. No network or HomeKit setup.

  let location = new URL('../src/plugins/tempsensor.js', import.meta.url);
  let parent = 'data:text/javascript,' + encodeURIComponent('export default class { static makeValidHKName(name) { return name; } }');
  let source = (await readFile(location, 'utf8')).replace('from \'../HomeKitDevice.js\'', 'from ' + JSON.stringify(parent));
  let { default: NestTemperatureSensor, identifyDevice, processRawData } = await importSource(location, source);
  let sensorId = getResourceKey('account', 'HomeGraph', 'sensor');
  let parentId = getResourceKey('account', 'HomeGraph', 'parent');
  let homeId = getResourceKey('account', 'HomeGraph', 'home', 'STRUCTURE');
  function fixture() {
    return {
      [homeId]: {
        kind: 'STRUCTURE',
        source: DATA_SOURCE.HOMEGRAPH,
        connection: 'account',
        value: { home: { uuid: 'home', rooms: [{ uuid: 'room', name: 'Bedroom' }] } },
      },
      [sensorId]: {
        kind: 'DEVICE',
        source: DATA_SOURCE.HOMEGRAPH,
        connection: 'account',
        value: {
          googleHome: {
            id: { googleUuid: 'sensor', thirdPartyId: { idType: 'nest-home-assistant-prod' } },
            type: 'action.devices.types.SENSOR',
            displayName: 'Bedroom',
            names: { name: 'Bedroom', nicknames: ['Bedroom(Main)'], defaultNames: ['Bedroom', 'Temp Sensor'] },
            hardware: { model: 'Nest Temperature Sensor' },
          },
          technicalInformation: { serialNumber: '22AA_FIXTURE' },
          structureId: 'home',
          roomId: 'room',
          'temperatureSetting.ambientAirTemperatureC': { number: 22.21 },
          'charging.descriptiveCapacityRemaining': { text: 'high' },
          'deviceStatus.online': { boolean: true },
        },
      },
      [parentId]: {
        kind: 'DEVICE',
        source: DATA_SOURCE.HOMEGRAPH,
        connection: 'account',
        value: {
          googleHome: {
            id: { googleUuid: 'parent', thirdPartyId: { idType: 'nest-home-assistant-prod' } },
            type: 'action.devices.types.THERMOSTAT',
          },
          structureId: 'home',
          'temperatureSetting.knownThermostatTemperatureSensors': {
            array: { values: [{ properties: { properties: [{ name: 'sensorId', value: { text: 'sensor' } }] } }] },
          },
          'temperatureSetting.activeThermostatTemperatureSensors': { array: { values: [{ text: 'sensor' }] } },
        },
      },
    };
  }

  test('sensor unlink follows its selected thermostat even in a mixed home or after removal', () => {
    let raw = fixture();
    let context = { selectedThermostat: (serial, id) => serial === '22AA_FIXTURE' && id === sensorId ? parentId : undefined };
    let read = () => processRawData(undefined, raw, { options: {} }, undefined, undefined, context)['22AA_FIXTURE'].data;
    let trait = 'temperatureSetting.knownThermostatTemperatureSensors';
    raw.OTHER = structuredClone(raw[parentId]);
    delete raw.OTHER.value[trait];
    assert.equal(read().associated_thermostat, parentId);
    delete raw[parentId].value[trait];
    assert.equal(read().associated_thermostat, undefined);
    raw[parentId].value[trait] = { array: { values: [] } };
    assert.equal(read().associated_thermostat, null);
    delete raw.OTHER;
    delete raw[parentId];
    assert.equal(read().associated_thermostat, null);
    assert.equal(read().active_sensor, null);
  });

  for (let id of [parentId, sensorId]) {
    for (let structureId of ['other', undefined]) {
      test('HomeGraph clears the sensor link when ' + id + ' moves to ' + (structureId ?? 'unassigned'), () => {
        let raw = fixture();
        let context = { selectedThermostat: () => parentId };
        let changed = new Map([[id, { fields: new Set(['structureId']) }]]);
        raw[id].value.structureId = structureId;
        let result = processRawData(undefined, raw, { options: {} }, undefined, changed, context);
        assert.equal(result['22AA_FIXTURE']?.data.associated_thermostat, null);
        assert.equal(result['22AA_FIXTURE'].data.active_sensor, null);
      });
    }
  }

  test('HomeGraph sensor discovery and updates recognise only the captured first-generation model', () => {
    let raw = fixture();
    let changed = new Map([[sensorId, { fields: new Set(['technicalInformation']) }]]);
    for (let [model, expected] of [
      ['NEST_TEMPERATURE_SENSOR.0', 'Temperature Sensor (1st gen)'],
      ['NEST_TEMPERATURE_SENSOR.1', 'Temperature Sensor'],
      [undefined, 'Temperature Sensor'],
    ]) {
      raw[sensorId].value.technicalInformation.model = model;
      assert.equal(identifyDevice(raw, sensorId).model, expected);
      let data = processRawData(undefined, raw, { options: {} }, undefined, changed)['22AA_FIXTURE'].data;
      assert.equal(data.model, expected);
      assert.equal(data.nest_google_device_uuid, sensorId);
    }
  });

  test('HomeGraph sensors retain physical identity, use shared names and apply normal configuration', () => {
    let raw = fixture();
    let config = { options: { eveHistory: true }, homes: [{ homegraph_home_uuid: homeId, exclude: true }] };
    let result = processRawData(undefined, raw, config)['22AA_FIXTURE'];
    assert.equal(result.full, true);
    assert.equal(result.data.type, DEVICE_TYPE.TEMPSENSOR);
    assert.equal(result.data.description, 'Bedroom - Main');
    assert.equal(result.data.model, 'Temperature Sensor');
    assert.equal(result.data.softwareVersion, NestTemperatureSensor.VERSION);
    assert.equal(result.data.nest_google_device_uuid, sensorId);
    assert.equal(result.data.nest_google_home_uuid, homeId);
    assert.equal(result.data.associated_thermostat, parentId);
    assert.equal(result.data.active_sensor, true);
    assert.equal(result.data.current_temperature, 22);
    assert.equal(result.data.battery_level, 75);
    assert.equal(result.data.online, true);
    assert.equal(result.data.excluded, true);
    assert.equal(result.data.eveHistory, true);
    assert.equal(Object.hasOwn(result.data, 'source'), false);
    assert.equal(Object.hasOwn(result.data, 'dataSource'), false);
    config.devices = [{ serialNumber: '22AA_FIXTURE', exclude: false, eveHistory: false }];
    let overridden = processRawData(undefined, raw, config)['22AA_FIXTURE'].data;
    assert.equal(overridden.excluded, false);
    assert.equal(overridden.eveHistory, false);
    assert.deepEqual(processRawData(undefined, raw, config, DEVICE_TYPE.LOCK), {});
  });

  for (let [capacity, expected] of [
    ['full', 100],
    ['high', 75],
    ['medium', 50],
    ['low', LOW_BATTERY_LEVEL],
    ['critically_low', Math.floor(LOW_BATTERY_LEVEL / 2)],
  ]) {
    test('reported HomeGraph battery category maps to the established coarse estimate: ' + capacity, () => {
      let raw = fixture();
      raw[sensorId].value['charging.descriptiveCapacityRemaining'].text = capacity;
      assert.equal(processRawData(undefined, raw, { options: {} })['22AA_FIXTURE'].data.battery_level, expected);
    });
  }

  for (let invalid of ['serial', 'temperature', 'battery', 'online']) {
    test('incomplete HomeGraph sensor data does not create an accessory: ' + invalid, () => {
      let raw = fixture();
      if (invalid === 'serial') {
        delete raw[sensorId].value.technicalInformation;
      }
      if (invalid === 'temperature') {
        raw[sensorId].value['temperatureSetting.ambientAirTemperatureC'].number = null;
      }
      if (invalid === 'battery') {
        raw[sensorId].value['charging.descriptiveCapacityRemaining'].text = '__proto__';
      }
      if (invalid === 'online') {
        raw[sensorId].value['deviceStatus.online'].boolean = 'true';
      }
      assert.deepEqual(processRawData(undefined, raw, { options: {} }), {});
    });
  }

  test('parent-only and home-only changes update cached sensors without changing identity', () => {
    let raw = fixture();
    raw[parentId].value['temperatureSetting.activeThermostatTemperatureSensors'].array.values = [{ text: 'parent' }];
    let changed = new Map([[parentId, { fields: new Set(['temperatureSetting.activeThermostatTemperatureSensors']) }]]);
    assert.equal(processRawData(undefined, raw, { options: {} }, undefined, changed)['22AA_FIXTURE'].data.active_sensor, false);
    raw[homeId].value.home.rooms[0].name = 'Guest Room';
    changed = new Map([[homeId, { fields: new Set(['home']) }]]);
    assert.equal(
      processRawData(undefined, raw, { options: {} }, undefined, changed)['22AA_FIXTURE'].data.description,
      'Bedroom - Main - Guest Room',
    );
    assert.deepEqual(processRawData(undefined, raw, { options: {} }, undefined, new Map([['OTHER', { fields: new Set() }]])), {});
  });

  for (let invalid of ['account', 'home', 'provider', 'ambiguous', 'unknown selection']) {
    test('sensor selection is tied to an explicit thermostat in the same account/home: ' + invalid, () => {
      let raw = fixture();
      if (invalid === 'account') {
        raw[parentId].connection = 'other';
      }
      if (invalid === 'home') {
        raw[parentId].value.structureId = 'other';
      }
      if (invalid === 'provider') {
        raw[parentId].value.googleHome.id.thirdPartyId.idType = 'third-party';
      }
      if (invalid === 'ambiguous') {
        raw.OTHER_PARENT = structuredClone(raw[parentId]);
      }
      if (invalid === 'unknown selection') {
        delete raw[parentId].value['temperatureSetting.activeThermostatTemperatureSensors'];
      }
      let data = processRawData(undefined, raw, { options: {} })['22AA_FIXTURE'].data;
      assert.equal(data.active_sensor, undefined);
      assert.equal(data.associated_thermostat, invalid === 'unknown selection' ? parentId : undefined);
    });
  }

  for (let reverse of [false, true]) {
    test('sensor field preference, scoped relationships and protobuf-only updates: reverse=' + reverse, () => {
      let raw = fixture();
      raw.STRUCTURE_PROTO = { kind: 'STRUCTURE', source: DATA_SOURCE.PROTOBUF, connection: 'proto-account', value: {} };
      raw.DEVICE_PROTO_PARENT = {
        kind: 'DEVICE',
        source: DATA_SOURCE.PROTOBUF,
        connection: 'proto-account',
        value: {
          device_info: { typeName: PROTOBUF_RESOURCES.THERMOSTAT[0], pairerId: { resourceId: 'STRUCTURE_PROTO' } },
          configuration_done: { deviceReady: true },
          remote_comfort_sensing_settings: { associatedRcsSensors: [{ deviceId: { resourceId: 'DEVICE_PROTO_SENSOR' } }] },
        },
      };
      raw.DEVICE_PROTO_SENSOR = {
        kind: 'DEVICE',
        source: DATA_SOURCE.PROTOBUF,
        connection: 'proto-account',
        value: {
          device_identity: { serialNumber: '22AA_FIXTURE' },
          device_info: { pairerId: { resourceId: 'STRUCTURE_PROTO' } },
          label: { label: 'Protobuf Sensor' },
          battery: { assessedVoltage: { value: 3.1 } },
          current_temperature: { temperatureValue: { temperature: { value: 19 } } },
          last_updated_beacon: { lastBeaconTime: { seconds: Math.floor(Date.now() / 1000) } },
        },
      };
      if (reverse === true) {
        raw = Object.fromEntries(Object.entries(raw).reverse());
      }
      let changed = new Map([['DEVICE_PROTO_SENSOR', { fields: new Set(['current_temperature']) }]]);
      let result = processRawData(undefined, raw, { options: {} }, undefined, changed);
      assert.deepEqual(Object.keys(result), ['22AA_FIXTURE']);
      assert.equal(result['22AA_FIXTURE'].data.nest_google_device_uuid, sensorId);
      assert.equal(result['22AA_FIXTURE'].data.current_temperature, 22);
      assert.equal(result['22AA_FIXTURE'].data.softwareVersion, NestTemperatureSensor.VERSION);
      raw.DEVICE_PROTO_PARENT.value.remote_comfort_sensing_settings.activeRcsSelection = {
        activeRcsSensor: { resourceId: 'DEVICE_PROTO_SENSOR' },
      };
      raw[sensorId].value['temperatureSetting.ambientAirTemperatureC'].number = 0;
      raw[sensorId].value['deviceStatus.online'].boolean = false;
      delete raw[parentId].value['temperatureSetting.knownThermostatTemperatureSensors'];
      result = processRawData(undefined, raw, { options: {} }, undefined, changed);
      assert.equal(result['22AA_FIXTURE'].data.current_temperature, 0);
      assert.equal(result['22AA_FIXTURE'].data.online, false);
      assert.equal(result['22AA_FIXTURE'].data.associated_thermostat, undefined);
      assert.equal(result['22AA_FIXTURE'].data.active_sensor, undefined);
      delete raw[sensorId].value['temperatureSetting.ambientAirTemperatureC'];
      result = processRawData(undefined, raw, { options: {} }, undefined, changed);
      assert.equal(result['22AA_FIXTURE'].data.nest_google_device_uuid, sensorId);
      assert.equal(result['22AA_FIXTURE'].data.current_temperature, 19);
      delete raw[sensorId].value.technicalInformation;
      result = processRawData(undefined, raw, { options: {} }, undefined, changed);
      assert.equal(result['22AA_FIXTURE'].data.nest_google_device_uuid, 'DEVICE_PROTO_SENSOR');
      assert.equal(result['22AA_FIXTURE'].data.current_temperature, 19);
      assert.equal(result['22AA_FIXTURE'].data.softwareVersion, NestTemperatureSensor.VERSION);
    });
  }
}

// protobuf hvac fixtures and contracts.
{
  // Verify protobuf HVAC discovery, controls, related-state updates and rejection of retired REST data.

  let { processRawData: heatlink } = await importSource(new URL('../src/plugins/heatlink.js', import.meta.url));
  let { processRawData: tempsensor } = await importSource(new URL('../src/plugins/tempsensor.js', import.meta.url));

  function rawData() {
    return {
      STRUCTURE_HOME: { kind: 'STRUCTURE', source: DATA_SOURCE.PROTOBUF, value: {} },
      DEVICE_THERMOSTAT: {
        kind: 'DEVICE',
        source: DATA_SOURCE.PROTOBUF,
        value: {
          device_info: { typeName: 'nest.resource.NestLearningThermostat3Resource', pairerId: { resourceId: 'STRUCTURE_HOME' } },
          configuration_done: { deviceReady: true },
          heat_link: {
            heatLinkSerialNumber: { value: 'HEATLINK_SERIAL' },
            heatLinkModel: { value: 'Amber-2' },
            heatLinkSwVersion: { value: '1.2.3' },
          },
          heat_link_settings: { heatConnectionType: 'HEAT_LINK_CONNECTION_TYPE_OPENTHERM' },
          display_settings: { temperatureScale: 'TEMPERATURE_SCALE_C' },
          liveness: { status: 'LIVENESS_DEVICE_STATUS_ONLINE' },
          hvac_equipment_capabilities: { hasHotWaterControl: true, hasHotWaterTemperature: true },
          hot_water_settings: { boostTimerEnd: { seconds: '0' }, temperature: { value: 55 } },
          hot_water_trait: { boilerActive: false, temperature: { value: 50 } },
          label: { label: 'Kitchen' },
          remote_comfort_sensing_settings: {
            associatedRcsSensors: [{ deviceId: { resourceId: 'DEVICE_SENSOR' } }],
            activeRcsSelection: { activeRcsSensor: { resourceId: 'DEVICE_SENSOR' } },
          },
        },
      },
      DEVICE_SENSOR: {
        kind: 'DEVICE',
        source: DATA_SOURCE.PROTOBUF,
        value: {
          device_identity: { serialNumber: 'SENSOR_SERIAL', productIdDescription: { literal: 'KRX' } },
          device_info: { typeName: 'nest.resource.NestKryptoniteResource', pairerId: { resourceId: 'STRUCTURE_HOME' } },
          label: { label: 'Bedroom' },
          battery: { assessedVoltage: { value: 3 } },
          current_temperature: { temperatureValue: { temperature: { value: 21 } } },
          last_updated_beacon: { lastBeaconTime: { seconds: String(Math.floor(Date.now() / 1000)) } },
        },
      },
      'device.LEGACY': {
        source: 'Nest',
        value: { serial_number: 'LEGACY', heat_link_serial_number: 'LEGACY_HEATLINK' },
      },
      'rcs_settings.LEGACY': { value: { associated_rcs_sensors: ['kryptonite.LEGACY_SENSOR'] } },
      'kryptonite.LEGACY_SENSOR': { source: 'Nest', value: { serial_number: 'LEGACY_SENSOR' } },
    };
  }

  test('Heat Link compares effective limits after applying defaults and rounding', () => {
    for (let [hotwaterMinTemp, hotwaterMaxTemp, minimum, maximum] of [
      ['20', '75', 20, 75],
      [45.3, 80, 45.5, 80],
      [65, 40, 30, 70],
      [45, 45, 30, 70],
      [45.1, 45.2, 30, 70],
      [70, undefined, 30, 70],
      [undefined, '25', 30, 70],
      ['', 65, 30, 65],
      [false, null, 30, 70],
    ]) {
      let devices = [{ serialNumber: 'HEATLINK_SERIAL', hotwaterMinTemp, hotwaterMaxTemp }];
      let data = heatlink(undefined, rawData(), { options: {}, devices }).HEATLINK_SERIAL.data;
      assert.deepEqual([data.hotwaterMinTemp, data.hotwaterMaxTemp], [minimum, maximum], JSON.stringify(devices));
    }
  });

  test('Heat Link uses protobuf thermostat identity and supports hot-water-only deltas', () => {
    let raw = rawData();
    let fields = new Set([...Object.keys(raw.DEVICE_THERMOSTAT.value), 'located_annotations']);
    let result = heatlink(undefined, raw, { options: {} }, undefined, new Map([['DEVICE_THERMOSTAT', { fields }]]));
    assert.deepEqual(Object.keys(result), ['HEATLINK_SERIAL']);
    assert.equal(result.HEATLINK_SERIAL.full, true);
    assert.equal(result.HEATLINK_SERIAL.data.associated_thermostat, 'DEVICE_THERMOSTAT');
    assert.equal(result.HEATLINK_SERIAL.data.hot_water_temperature, 55);
    raw.DEVICE_THERMOSTAT.value.hot_water_settings.boostTimerEnd.seconds = '12345';
    result = heatlink(
      undefined,
      raw,
      { options: {} },
      undefined,
      new Map([['DEVICE_THERMOSTAT', { fields: new Set(['hot_water_settings']) }]]),
    );
    assert.equal(result.HEATLINK_SERIAL.full, true, 'hot-water-only updates reuse cached thermostat traits');
    assert.equal(result.HEATLINK_SERIAL.data.hot_water_boost_active, true);
    delete raw.DEVICE_THERMOSTAT;
    assert.deepEqual(
      heatlink(undefined, raw, { options: {} }, undefined, new Map([['device.LEGACY', { fields: new Set(['heat_link_serial_number']) }]])),
      {},
    );
  });

  test('Heat Link retains independent protobuf hot-water settings through trait-only updates', () => {
    let raw = rawData();
    let value = raw.DEVICE_THERMOSTAT.value;
    value.hot_water_trait.controlActive = true;
    value.hot_water_settings.mode = 'HOT_WATER_MODE_SCHEDULE';
    value.hot_water_settings.boostTimerEnd = { seconds: '12345' };
    let data = heatlink(undefined, raw, { options: {} }).HEATLINK_SERIAL.data;
    assert.equal(data.hot_water_control_active, true);
    assert.equal(data.hot_water_active, false, 'control activity does not establish boiler activity');
    assert.equal(data.hot_water_mode, 'schedule');
    assert.equal(data.hot_water_boost_active, true);

    // Default false scalars and zero seconds are omitted by protobuf JSON.
    delete value.hot_water_trait.controlActive;
    value.hot_water_settings.mode = 'HOT_WATER_MODE_OFF';
    value.hot_water_settings.boostTimerEnd = {};
    data = heatlink(
      undefined,
      raw,
      { options: {} },
      undefined,
      new Map([['DEVICE_THERMOSTAT', { fields: new Set(['hot_water_settings', 'hot_water_trait']) }]]),
    ).HEATLINK_SERIAL.data;
    assert.equal(data.hot_water_control_active, false);
    assert.equal(data.hot_water_mode, 'off');
    assert.equal(data.hot_water_boost_active, false);
  });

  test('Heat Link does not invent missing or invalid protobuf hot-water status', () => {
    let raw = rawData();
    let value = raw.DEVICE_THERMOSTAT.value;
    for (let mode of [undefined, 'HOT_WATER_MODE_UNSPECIFIED', 'HOT_WATER_MODE_FUTURE', '__proto__']) {
      value.hot_water_settings.mode = mode;
      assert.equal(heatlink(undefined, raw, { options: {} }).HEATLINK_SERIAL.data.hot_water_mode, undefined);
    }
    value.hot_water_settings.boostTimerEnd = { seconds: 253402300799, nanos: 999999999 };
    assert.equal(heatlink(undefined, raw, { options: {} }).HEATLINK_SERIAL.data.hot_water_boost_active, true);
    for (let seconds of [-1, 'invalid', '', null, true, 1.5, '1.5', '1e2', '0x10', 253402300800, '9007199254740992', [1]]) {
      value.hot_water_settings.boostTimerEnd = { seconds };
      assert.equal(heatlink(undefined, raw, { options: {} }).HEATLINK_SERIAL.data.hot_water_boost_active, false);
    }
    value.hot_water_trait.controlActive = 'true';
    let data = heatlink(undefined, raw, { options: {} }).HEATLINK_SERIAL.data;
    assert.equal(data.hot_water_control_active, undefined);
    delete value.hot_water_trait;
    delete value.hot_water_settings;
    data = heatlink(undefined, raw, { options: {} }).HEATLINK_SERIAL.data;
    assert.equal(data.hot_water_control_active, undefined);
    assert.equal(data.hot_water_mode, undefined);
    assert.equal(data.hot_water_boost_active, undefined);
  });

  test('temperature sensors use protobuf identities and react to parent-only selection and sensor-only temperature changes', () => {
    let raw = rawData();
    let result = tempsensor(
      undefined,
      raw,
      { options: {} },
      undefined,
      new Map([['DEVICE_SENSOR', { fields: new Set(['current_temperature']) }]]),
    );
    assert.deepEqual(Object.keys(result), ['SENSOR_SERIAL']);
    assert.equal(result.SENSOR_SERIAL.full, true);
    assert.equal(result.SENSOR_SERIAL.data.active_sensor, true);
    assert.equal(result.SENSOR_SERIAL.data.associated_thermostat, 'DEVICE_THERMOSTAT');
    raw.DEVICE_THERMOSTAT.value.remote_comfort_sensing_settings.activeRcsSelection = { rcsSourceType: 'RCS_SOURCE_TYPE_BACKPLATE' };
    result = tempsensor(
      undefined,
      raw,
      { options: {} },
      undefined,
      new Map([['DEVICE_THERMOSTAT', { fields: new Set(['remote_comfort_sensing_settings']) }]]),
    );
    assert.equal(result.SENSOR_SERIAL.data.active_sensor, false);
    raw.DEVICE_SENSOR.value.current_temperature.temperatureValue.temperature.value = 23;
    result = tempsensor(
      undefined,
      raw,
      { options: {} },
      undefined,
      new Map([['DEVICE_SENSOR', { fields: new Set(['current_temperature']) }]]),
    );
    assert.equal(result.SENSOR_SERIAL.data.current_temperature, 23);
    delete raw.DEVICE_THERMOSTAT;
    assert.deepEqual(tempsensor(undefined, raw, { options: {} }), {});
  });

  for (let [product, model] of [
    ['KR1', 'Temperature Sensor (1st gen)'],
    ['KRX', 'Temperature Sensor (2nd gen)'],
    ['UNKNOWN', 'Temperature Sensor (unknown)'],
  ]) {
    test('protobuf sensor model identity: ' + product, () => {
      let raw = rawData();
      raw.DEVICE_SENSOR.value.device_identity.productIdDescription.literal = product;
      assert.equal(tempsensor(undefined, raw, { options: {} }).SENSOR_SERIAL.data.model, model);
    });
  }
  for (let [age, online] of [
    [0, true],
    [14399, true],
    [14400, false],
    [14401, false],
  ]) {
    test('protobuf sensor beacon age ' + age + ' controls availability independently of temperature', (context) => {
      context.mock.timers.enable({ apis: ['Date'], now: 2000000000000 });
      let raw = rawData();
      raw.DEVICE_SENSOR.value.last_updated_beacon.lastBeaconTime.seconds = String(2000000000 - age);
      let data = tempsensor(undefined, raw, { options: {} }).SENSOR_SERIAL.data;
      assert.equal(data.online, online);
      assert.equal(data.current_temperature, 21);
    });
  }
  for (let [voltage, expected] of [
    [2.4, 0],
    [2.5, 0],
    [2.85, 50],
    [3.2, 100],
    [3.5, 100],
  ]) {
    test('protobuf sensor voltage bounds: ' + voltage, () => {
      let raw = rawData();
      raw.DEVICE_SENSOR.value.battery.assessedVoltage.value = voltage;
      assert.equal(tempsensor(undefined, raw, { options: {} }).SENSOR_SERIAL.data.battery_level, expected);
    });
  }
  for (let field of ['battery', 'current_temperature', 'device_identity']) {
    test('protobuf sensor waits for usable required ' + field, () => {
      let raw = rawData();
      delete raw.DEVICE_SENSOR.value[field];
      assert.deepEqual(tempsensor(undefined, raw, { options: {} }), {});
    });
  }
  for (let [plugin, home, device, excluded] of [
    [false, undefined, undefined, false],
    [true, undefined, undefined, true],
    [true, false, undefined, false],
    [false, true, undefined, true],
    [true, true, false, false],
    [false, false, true, true],
  ]) {
    test('protobuf sensor exclusion precedence: ' + plugin + '/' + home + '/' + device, () => {
      let raw = rawData();
      let data = tempsensor(undefined, raw, {
        options: { exclude: plugin, eveHistory: false },
        homes: [{ protobuf_home_uuid: 'structure_home', exclude: home }],
        devices: [{ serialNumber: 'sensor_serial', exclude: device, eveHistory: true }],
      }).SENSOR_SERIAL.data;
      assert.equal(data.excluded, excluded);
      assert.equal(data.eveHistory, true);
    });
  }
  for (let association of [null, {}, { deviceId: { resourceId: '' } }, { deviceId: { resourceId: 'MISSING' } }]) {
    test('protobuf sensor ignores invalid parent association ' + JSON.stringify(association), () => {
      let raw = rawData();
      raw.DEVICE_THERMOSTAT.value.remote_comfort_sensing_settings.associatedRcsSensors = [association];
      assert.deepEqual(tempsensor(undefined, raw, { options: {} }), {});
    });
  }

  let { processRawData: thermostat } = await importSource(new URL('../src/plugins/thermostat.js', import.meta.url));

  function nestData() {
    let source = 'Nest';
    return {
      'structure.HOME': { source, value: { name: 'Home' } },
      'where.HOME': { source, value: { wheres: [{ where_id: 'room', name: 'Kitchen' }] } },
      'device.LEGACY': {
        source,
        value: {
          serial_number: 'LEGACY',
          current_version: '1.2.3',
          where_id: 'room',
          backplate_temperature: 21,
          battery_level: 3.8,
          temperature_scale: 'C',
          heat_link_serial_number: 'HEATLINK_SERIAL',
          heat_link_model: 'Amber-2',
          heat_link_sw_version: '1.2.3',
          has_hot_water_control: true,
          has_hot_water_temperature: true,
          hot_water_temperature: 55,
          hot_water_active: false,
          hot_water_boost_time_to_end: 0,
          current_water_temperature: 50,
          has_fan: true,
          fan_capabilities: 'stage3',
          fan_timer_speed: 'stage1',
          fan_timer_timeout: 0,
          has_humidifier: true,
          has_dehumidifier: true,
          target_humidity: 45,
          current_humidity: 40,
          away_temperature_low_enabled: true,
          away_temperature_high_enabled: true,
          away_temperature_low: 12,
          away_temperature_high: 28,
          eco: { mode: 'schedule' },
        },
      },
      'shared.LEGACY': {
        source,
        value: {
          can_heat: true,
          can_cool: true,
          target_temperature_type: 'heat',
          target_temperature: 20,
          target_temperature_low: 20,
          target_temperature_high: 24,
          hvac_heater_state: true,
        },
      },
      'track.LEGACY': { source, value: { online: true } },
      'link.LEGACY': { source, value: { structure: 'structure.HOME' } },
      'rcs_settings.LEGACY': {
        source,
        value: {
          associated_rcs_sensors: ['kryptonite.SENSOR_SERIAL'],
          active_rcs_sensors: ['kryptonite.SENSOR_SERIAL'],
        },
      },
      'kryptonite.SENSOR_SERIAL': {
        source,
        value: {
          serial_number: 'SENSOR_SERIAL',
          structure_id: 'HOME',
          where_id: 'room',
          model: 'KR1',
          current_temperature: 19,
          battery_level: 80,
          last_updated_at: Math.floor(Date.now() / 1000),
        },
      },
      'schedule.LEGACY': { source, value: { schedule_mode: 'heat', days: {} } },
    };
  }

  test('thermostat, sensor and Heat Link reject complete retired REST resources', () => {
    let raw = nestData();
    let before = structuredClone(raw);
    for (let mapper of [thermostat, tempsensor, heatlink]) {
      assert.deepEqual(mapper(undefined, raw, { options: {} }), {});
    }
    assert.deepEqual(raw, before);
  });

  for (let [id, changes, mapper] of [
    ['shared.LEGACY', { target_temperature_low: 23 }, thermostat],
    ['track.LEGACY', { online: false }, thermostat],
    ['kryptonite.SENSOR_SERIAL', { current_temperature: 17 }, thermostat],
    ['rcs_settings.LEGACY', { active_rcs_sensors: [] }, tempsensor],
    ['device.LEGACY', { hot_water_temperature: 60 }, heatlink],
    ['where.HOME', { wheres: [{ where_id: 'room', name: 'Bedroom' }] }, thermostat],
  ]) {
    test('retired REST related update ' + id + ' is ignored', () => {
      let raw = nestData();
      Object.assign(raw[id].value, changes);
      let result = mapper(undefined, raw, { options: {} }, undefined, new Map([[id, { fields: new Set(Object.keys(changes)) }]]));
      assert.deepEqual(result, {});
    });
  }

  for (let reverse of [false, true]) {
    test('protobuf ignores retired REST regardless of resource order; reverse=' + reverse, () => {
      let google = rawData();
      delete google['device.LEGACY'];
      delete google['rcs_settings.LEGACY'];
      delete google['kryptonite.LEGACY_SENSOR'];
      google.DEVICE_THERMOSTAT.value.device_identity = { serialNumber: 'LEGACY', softwareVersion: '1.2.3' };
      let raw = reverse === true ? { ...google, ...nestData() } : { ...nestData(), ...google };
      for (let [mapper, serial, id] of [
        [thermostat, 'LEGACY', 'DEVICE_THERMOSTAT'],
        [tempsensor, 'SENSOR_SERIAL', 'DEVICE_SENSOR'],
        [heatlink, 'HEATLINK_SERIAL', 'DEVICE_THERMOSTAT'],
      ]) {
        assert.equal(mapper(undefined, raw, { options: {} })[serial]?.data.nest_google_device_uuid, id);
        for (let changed of ['device.LEGACY', 'rcs_settings.LEGACY', 'where.HOME', 'kryptonite.SENSOR_SERIAL']) {
          let result = mapper(
            undefined,
            raw,
            { options: {} },
            undefined,
            new Map([[changed, { fields: new Set(Object.keys(raw[changed].value)) }]]),
          );
          assert.deepEqual(result, {}, 'REST delta ' + changed + ' must not trigger protobuf reconciliation');
        }
      }
    });
  }

  test('unready protobuf does not fall back to retired REST thermostat, sensor or Heat Link state', () => {
    let raw = { ...rawData(), ...nestData() };
    raw.DEVICE_THERMOSTAT.value.configuration_done.deviceReady = false;
    for (let mapper of [thermostat, tempsensor, heatlink]) {
      let result = mapper(undefined, raw, { options: {} });
      assert.deepEqual(result, {});
    }
  });

  function homegraphHeatlink() {
    let home = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'home', 'STRUCTURE');
    let parent = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'thermostat');
    let device = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'heatlink');
    return {
      home,
      parent,
      device,
      raw: {
        [home]: {
          connection: 'account',
          kind: 'STRUCTURE',
          source: DATA_SOURCE.HOMEGRAPH,
          value: { home: { uuid: 'home', name: 'Home' } },
        },
        [parent]: {
          connection: 'account',
          kind: 'DEVICE',
          source: DATA_SOURCE.HOMEGRAPH,
          value: {
            structureId: 'home',
            googleHome: {
              id: { googleUuid: 'thermostat', thirdPartyId: { idType: 'nest-home-assistant-prod' } },
              type: 'action.devices.types.THERMOSTAT',
            },
            'attributes.temperatureSetting.temperatureUnit': { text: 'C' },
          },
        },
        [device]: {
          connection: 'account',
          kind: 'DEVICE',
          source: DATA_SOURCE.HOMEGRAPH,
          value: {
            structureId: 'home',
            googleHome: {
              id: { googleUuid: 'heatlink', thirdPartyId: { idType: 'nest-home-assistant-prod' } },
              type: 'action.devices.types.SENSOR',
              displayName: 'Heat Link',
              hardware: { model: 'Heat Link E', softwareVersion: '1.2.3' },
              parentDevice: { googleUuid: 'thermostat' },
            },
            technicalInformation: { serialNumber: 'HEATLINK_SERIAL' },
            'deviceStatus.online': { boolean: false },
          },
        },
      },
    };
  }

  function thermostatPairedHeatlink() {
    let cloud = homegraphHeatlink();
    delete cloud.raw[cloud.device];
    let value = cloud.raw[cloud.parent].value;
    value.googleHome.displayName = 'Kitchen';
    value.googleHome.hardware = { model: 'Nest Learning Thermostat (3rd gen)', softwareVersion: '6.5-14' };
    value.technicalInformation = { serialNumber: 'THERMOSTAT_SERIAL', model: 'NEST_THERMOSTAT_3_DISPLAY_WITH_HEAT_LINK.7' };
    value.heatLinkInformation = { serialNumber: 'HEATLINK_SERIAL', model: 'Amber-2.5', softwareVersion: '2.1.2-1' };
    value['deviceStatus.online'] = { boolean: true };
    return cloud;
  }

  for (let source of ['protobuf', 'homegraph']) {
    test('Heat Link identity overrides agree in discovery and runtime: ' + source, async () => {
      let { discoverDevices } = await importSource(new URL('../src/devices.js', import.meta.url));
      let module = await importSource(new URL('../src/plugins/heatlink.js', import.meta.url));
      let cloud = thermostatPairedHeatlink();
      let raw = source === 'protobuf' ? rawData() : cloud.raw;
      let key = source === 'protobuf' ? 'DEVICE_THERMOSTAT' : cloud.parent;
      let value = raw[key].value;
      if (source === 'protobuf') {
        value.device_identity = { serialNumber: 'PARENT123' };
        delete value.heat_link;
        delete value.heat_link_settings;
      } else {
        value.technicalInformation.serialNumber = 'PARENT123';
        delete value.heatLinkInformation;
        value.thermostatStatus = { deviceId: 'thermostat', hotWater: { hotWaterState: 3, boostTimerEnd: {} } };
      }
      let config = {
        options: {},
        devices: [
          { serialNumber: 'PARENT123', heatLinkSerialNumber: 'LINK123', heatLinkSoftwareVersion: '2.1.2-1' },
          { serialNumber: 'LINK123', hotwaterBoostTime: '60m' },
        ],
      };
      let before = structuredClone(raw);
      let inventory = discoverDevices(raw, new Map([[DEVICE_TYPE.HEATLINK, module]]), undefined, undefined, config);
      assert.equal(inventory.length, 1);
      assert.equal(inventory[0].serialNumber, 'LINK123');
      assert.equal(inventory[0].softwareVersion, '2.1.2');
      assert.equal(inventory[0].model, 'Heat Link for Learning Thermostat (3rd gen, EU/UK)');
      let mapped = heatlink(undefined, raw, config).LINK123;
      assert.equal(mapped.full, true);
      assert.equal(mapped.data.serialNumber, inventory[0].serialNumber);
      assert.equal(mapped.data.softwareVersion, inventory[0].softwareVersion);
      assert.equal(mapped.data.model, inventory[0].model);
      assert.equal(mapped.data.hotwaterBoostTime, 3600, 'control options still belong to the child override');
      assert.equal(mapped.data.associated_thermostat, key);
      assert.deepEqual(raw, before, 'fallback metadata never modifies source data');
      if (source === 'protobuf') {
        value.heat_link = { heatLinkSerialNumber: { value: 'LINK123' }, heatLinkSwVersion: { value: '3.4.5' } };
      } else {
        value.heatLinkInformation = { serialNumber: 'LINK123', softwareVersion: '3.4.5' };
      }
      let reported = heatlink(undefined, raw, config).LINK123.data;
      assert.equal(reported.softwareVersion, '3.4.5', 'reported firmware takes precedence');
      assert.equal(
        HomeKitDevice.generateUUID('NestAccfactory', { hap }, reported.serialNumber),
        HomeKitDevice.generateUUID('NestAccfactory', { hap }, mapped.data.serialNumber),
      );
      if (source === 'protobuf') {
        value.heat_link.heatLinkSerialNumber.value = 'REPORTED123';
      } else {
        value.heatLinkInformation.serialNumber = 'REPORTED123';
      }
      assert.deepEqual(Object.keys(heatlink(undefined, raw, config)), ['REPORTED123'], 'reported serial takes precedence');
    });
  }

  for (let source of ['protobuf', 'homegraph']) {
    for (let family of ['thermostat E', 'unknown']) {
      test('Heat Link source translation supplies model family fallback: ' + source + '/' + family, () => {
        let cloud = thermostatPairedHeatlink();
        let raw = source === 'protobuf' ? rawData() : cloud.raw;
        if (source === 'protobuf') {
          raw.DEVICE_THERMOSTAT.value.device_identity = { serialNumber: 'PARENT123' };
          raw.DEVICE_THERMOSTAT.value.device_info.typeName =
            family === 'thermostat E' ? 'nest.resource.NestAgateDisplayResource' : 'google.resource.GoogleZirconium1Resource';
          delete raw.DEVICE_THERMOSTAT.value.heat_link;
        } else {
          raw[cloud.parent].value.technicalInformation = {
            serialNumber: 'PARENT123',
            model: family === 'thermostat E' ? 'NEST_THERMOSTAT_E_DISPLAY.1' : 'UNKNOWN',
          };
          delete raw[cloud.parent].value.heatLinkInformation;
        }
        let config = { devices: [{ serialNumber: 'PARENT123', heatLinkSerialNumber: 'LINK123', heatLinkSoftwareVersion: '1.2.3' }] };
        let mapped = heatlink(undefined, raw, config).LINK123;
        assert.equal(mapped.data.model, family === 'thermostat E' ? 'Heat Link for Thermostat E (1st gen, EU/UK)' : 'Heat Link');
      });
    }
  }

  for (let reverse of [false, true]) {
    test('reported Heat Link metadata takes precedence over another source fallback: ' + reverse, () => {
      let cloud = thermostatPairedHeatlink();
      let raw = { ...rawData(), ...cloud.raw };
      delete raw[cloud.parent].value.heatLinkInformation.model;
      delete raw[cloud.parent].value.heatLinkInformation.softwareVersion;
      raw.DEVICE_THERMOSTAT.value.heat_link.heatLinkModel.value = 'Agate';
      let config = { devices: [{ serialNumber: 'THERMOSTAT_SERIAL', heatLinkSoftwareVersion: '9.9.9' }] };
      if (reverse === true) {
        raw = Object.fromEntries(Object.entries(raw).reverse());
      }
      let mapped = heatlink(undefined, raw, config).HEATLINK_SERIAL.data;
      assert.equal(mapped.model, 'Heat Link for Thermostat E (1st gen, EU/UK)');
      assert.equal(mapped.softwareVersion, '1.2.3');
    });
  }

  for (let reverse of [false, true]) {
    test('partial Heat Link sources retain metadata fallbacks regardless of arrival order: ' + reverse, () => {
      let cloud = homegraphHeatlink();
      let raw = { ...rawData(), ...cloud.raw };
      raw.DEVICE_THERMOSTAT.value.device_identity = { serialNumber: 'PARENT123' };
      delete raw.DEVICE_THERMOSTAT.value.heat_link.heatLinkSwVersion;
      delete cloud.raw[cloud.device].value.googleHome.hardware.softwareVersion;
      // Only protobuf can associate this thermostat override with the child.
      let config = { options: {}, devices: [{ serialNumber: 'PARENT123', heatLinkSoftwareVersion: '3.2.1' }] };
      if (reverse === true) {
        raw = Object.fromEntries(Object.entries(raw).reverse());
      }
      let mapped = heatlink(undefined, raw, config).HEATLINK_SERIAL;
      assert.equal(mapped.full, true);
      assert.equal(mapped.data.softwareVersion, '3.2.1');
      assert.equal(mapped.data.nest_google_device_uuid, 'DEVICE_THERMOSTAT');
    });
  }

  for (let invalid of ['parent serial', 'blank parent', 'duplicate assignment', 'invalid serial', 'invalid firmware']) {
    test('Heat Link discovery rejects unsafe unprocessed overrides: ' + invalid, async () => {
      let { identifyDevice } = await importSource(new URL('../src/plugins/heatlink.js', import.meta.url));
      let cloud = thermostatPairedHeatlink();
      let value = cloud.raw[cloud.parent].value;
      value.technicalInformation.serialNumber = 'PARENT123';
      delete value.heatLinkInformation;
      let override = { serialNumber: 'PARENT123', heatLinkSerialNumber: 'LINK123', heatLinkSoftwareVersion: '2.1.2' };
      let config = { devices: [override] };
      if (invalid === 'blank parent') {
        value.technicalInformation.serialNumber = '';
        override.serialNumber = '';
      }
      if (invalid === 'parent serial') {
        override.heatLinkSerialNumber = 'PARENT123';
      }
      if (invalid === 'invalid serial') {
        override.heatLinkSerialNumber = '../invalid';
      }
      if (invalid === 'invalid firmware') {
        override.heatLinkSoftwareVersion = 'invalid';
      }
      if (invalid === 'duplicate assignment') {
        config.devices.push({ serialNumber: 'OTHER123', heatLinkSerialNumber: 'LINK123' });
      }
      let identity = identifyDevice(cloud.raw, cloud.parent, DEVICE_TYPE.HEATLINK, config);
      if (invalid === 'invalid firmware') {
        assert.equal(identity.serialNumber, 'LINK123');
        assert.equal(identity.softwareVersion, undefined);
      } else {
        assert.equal(identity, undefined);
      }
    });
  }

  for (let [model, expected] of [
    ['Amber-2.5', 'Heat Link for Learning Thermostat (3rd gen, EU/UK)'],
    ['Amber-1.0', 'Heat Link for Learning Thermostat (2nd gen, EU/UK)'],
    ['Agate', 'Heat Link for Thermostat E (1st gen, EU/UK)'],
    [' Heat Link E ', 'Heat Link for Thermostat E (1st gen, EU/UK)'],
    ['Heat Link for Learning Thermostat (3rd gen, EU/UK)', 'Heat Link for Learning Thermostat (3rd gen, EU/UK)'],
    ['Heat Link for Learning Thermostat (2nd gen, EU/UK)', 'Heat Link for Learning Thermostat (2nd gen, EU/UK)'],
    ['Heat Link for Thermostat E (1st gen, EU/UK)', 'Heat Link for Thermostat E (1st gen, EU/UK)'],
    ['Heat Link', 'Heat Link'],
    ['Heat Link New', 'Heat Link (unknown - Heat Link New)'],
  ]) {
    test('Heat Link model names agree across sources and discovery: ' + model, async () => {
      let { discoverDevices } = await importSource(new URL('../src/devices.js', import.meta.url));
      let module = await importSource(new URL('../src/plugins/heatlink.js', import.meta.url));
      let cloud = /heat[ _-]?link/i.test(model) === true ? homegraphHeatlink() : thermostatPairedHeatlink();
      let protobuf = rawData();
      protobuf.DEVICE_THERMOSTAT.value.heat_link.heatLinkModel.value = model;
      if (cloud.raw[cloud.device] !== undefined) {
        cloud.raw[cloud.device].value.googleHome.hardware.model = model;
      } else {
        cloud.raw[cloud.parent].value.heatLinkInformation.model = model;
      }
      for (let raw of [protobuf, cloud.raw]) {
        let before = structuredClone(raw);
        assert.equal(heatlink(undefined, raw, { options: {} }).HEATLINK_SERIAL.data.model, expected);
        assert.equal(discoverDevices(raw, new Map([[DEVICE_TYPE.HEATLINK, module]]))[0].model, expected);
        assert.deepEqual(raw, before);
      }
    });
  }

  for (let [global, override, expected] of [
    [undefined, undefined, false],
    [true, undefined, true],
    [true, false, false],
    [false, true, true],
    [false, false, false],
  ]) {
    test('Heat Link event logging inherits globally with a child override: ' + global + '/' + override, () => {
      let cloud = thermostatPairedHeatlink();
      cloud.raw[cloud.parent].value.thermostatStatus = { deviceId: 'thermostat', hotWater: { hotWaterState: 3, boostTimerEnd: {} } };
      for (let raw of [rawData(), cloud.raw]) {
        let devices = [{ serialNumber: 'THERMOSTAT_SERIAL', logHotWaterEvents: true }];
        if (override !== undefined) {
          devices.push({ serialNumber: 'HEATLINK_SERIAL', logHotWaterEvents: override });
        }
        let result = heatlink(undefined, raw, { options: { logHotWaterEvents: global }, devices }).HEATLINK_SERIAL;
        assert.equal(result.full, true);
        assert.equal(result.data.logHotWaterEvents, expected);
      }
    });
  }

  for (let standalone of [false, true]) {
    test('HomeGraph Heat Link hot-water status maps boost transitions: standalone=' + standalone, () => {
      let cloud = standalone === true ? homegraphHeatlink() : thermostatPairedHeatlink();
      let before = structuredClone(cloud.raw);
      for (let [hotWater, expected] of [
        [{ hotWaterState: 3, boostTimerEnd: {}, nextTransitionTime: { seconds: '1796702400' } }, false],
        [
          { hotWaterState: 6, boostTimerEnd: { seconds: '1796631557', nanos: 594784000 }, nextTransitionTime: { seconds: '1796702400' } },
          true,
        ],
        [{ hotWaterState: 3, boostTimerEnd: {}, nextTransitionTime: { seconds: '1796702400' } }, false],
      ]) {
        cloud.raw[cloud.parent].value.thermostatStatus = { deviceId: 'thermostat', hotWater };
        let changes = new Map([[cloud.parent, { fields: new Set(['thermostatStatus']) }]]);
        let mapped = heatlink(undefined, cloud.raw, { options: {} }, undefined, changes).HEATLINK_SERIAL;
        assert.equal(mapped.full, true);
        assert.equal(mapped.data.has_hot_water_control, true);
        assert.equal(mapped.data.has_hot_water_temperature, false);
        assert.equal(mapped.data.hot_water_boost_active, expected);
        assert.equal(mapped.data.hot_water_active, hotWater.hotWaterState === 3 ? false : undefined);
        assert.equal(mapped.data.current_water_temperature, undefined);
        assert.equal(mapped.data.associated_thermostat, cloud.parent);
      }
      delete cloud.raw[cloud.parent].value.thermostatStatus;
      assert.deepEqual(cloud.raw, before);
    });
  }
  for (let state of [1, 2, 3, 4, 5, 6]) {
    for (let boost of [false, true]) {
      test('HomeGraph boost timer takes precedence over a lagging state: ' + state + '/' + boost, () => {
        let cloud = thermostatPairedHeatlink();
        cloud.raw[cloud.parent].value.thermostatStatus = {
          deviceId: 'thermostat',
          hotWater: { hotWaterState: state, boostTimerEnd: boost === true ? { seconds: '1796631557' } : {} },
        };
        let mapped = heatlink(undefined, cloud.raw, { options: {} }).HEATLINK_SERIAL;
        assert.equal(mapped.full, true);
        assert.equal(mapped.data.has_hot_water_control, true);
        assert.equal(mapped.data.hot_water_boost_active, boost);
        assert.equal(mapped.data.hot_water_active, state === 5 ? true : [2, 3, 4].includes(state) === true ? false : undefined);
      });
    }
  }
  for (let timer of [
    undefined,
    null,
    { seconds: '253402300800' },
    { seconds: 1, nanos: -1 },
    { seconds: 1, nanos: 1000000000 },
    ...['invalid', -1, 1.5, null, true, false, '', ' ', '1e2', '9007199254740992', [1]].map((seconds) => ({ seconds })),
  ]) {
    test('invalid HomeGraph boost timestamp stays unavailable: ' + JSON.stringify(timer), () => {
      let cloud = thermostatPairedHeatlink();
      cloud.raw[cloud.parent].value.thermostatStatus = { deviceId: 'thermostat', hotWater: { hotWaterState: 6, boostTimerEnd: timer } };
      let mapped = heatlink(undefined, cloud.raw, { options: {} }).HEATLINK_SERIAL;
      assert.equal(mapped.full, false);
      assert.equal(mapped.data.hot_water_boost_active, undefined);
    });
  }
  for (let hotWater of [{}, { hotWaterState: 0 }, { hotWaterState: 7 }, { hotWaterState: '6' }]) {
    test('invalid HomeGraph hot-water status cannot create a boost control: ' + JSON.stringify(hotWater), () => {
      let cloud = thermostatPairedHeatlink();
      cloud.raw[cloud.parent].value.thermostatStatus = { deviceId: 'thermostat', hotWater };
      assert.equal(heatlink(undefined, cloud.raw, { options: {} }).HEATLINK_SERIAL.full, false);
    });
  }
  test('HomeGraph status without hot-water configuration does not expose boost control', () => {
    let cloud = thermostatPairedHeatlink();
    cloud.raw[cloud.parent].value.thermostatStatus = { deviceId: 'thermostat' };
    let mapped = heatlink(undefined, cloud.raw, { options: {} }).HEATLINK_SERIAL;
    assert.equal(mapped.full, true);
    assert.equal(mapped.data.has_hot_water_control, false);
    assert.equal(mapped.data.hot_water_boost_active, false);
  });
  test('HomeGraph discovery lists thermostat-derived wireless Heat Links separately using their own physical identity', async () => {
    let { discoverDevices } = await importSource(new URL('../src/devices.js', import.meta.url));
    let thermostatModule = await importSource(new URL('../src/plugins/thermostat.js', import.meta.url));
    let heatlinkModule = await importSource(new URL('../src/plugins/heatlink.js', import.meta.url));
    let cloud = thermostatPairedHeatlink();
    let before = structuredClone(cloud.raw);
    let modules = new Map([
      [DEVICE_TYPE.THERMOSTAT, thermostatModule],
      [DEVICE_TYPE.HEATLINK, heatlinkModule],
    ]);
    let discovered = discoverDevices(cloud.raw, modules);
    assert.equal(discovered.length, 2);
    let parent = discovered.find((device) => device.type === DEVICE_TYPE.THERMOSTAT);
    let link = discovered.find((device) => device.type === DEVICE_TYPE.HEATLINK);
    assert.equal(parent.serialNumber, 'THERMOSTAT_SERIAL');
    assert.equal(link.serialNumber, 'HEATLINK_SERIAL');
    assert.equal(link.name, 'Kitchen');
    assert.equal(link.model, 'Heat Link for Learning Thermostat (3rd gen, EU/UK)');
    assert.equal(link.softwareVersion, '2.1.2');
    let legacy = heatlink(undefined, rawData(), { options: {} }).HEATLINK_SERIAL.data;
    assert.equal(
      HomeKitDevice.generateUUID('NestAccfactory', { hap }, link.serialNumber),
      HomeKitDevice.generateUUID('NestAccfactory', { hap }, legacy.serialNumber),
    );
    assert.notEqual(
      HomeKitDevice.generateUUID('NestAccfactory', { hap }, link.serialNumber),
      HomeKitDevice.generateUUID('NestAccfactory', { hap }, parent.serialNumber),
    );
    assert.deepEqual(cloud.raw, before);
    let partial = heatlink(undefined, cloud.raw, { options: {} }).HEATLINK_SERIAL;
    assert.equal(partial.full, false, 'metadata discovery alone cannot enable unverified HomeKit controls');
    assert.equal(partial.data.associated_thermostat, cloud.parent);
    assert.equal(partial.data.nest_google_device_uuid, cloud.parent);
    assert.equal(partial.data.temperature_scale, 'C');
    assert.equal(partial.data.has_hot_water_control, undefined);
  });

  for (let invalid of ['no metadata', 'no serial', 'thermostat serial', 'provider', 'home account', 'firmware']) {
    test('thermostat-derived Heat Link metadata retains identity and scope boundaries: ' + invalid, () => {
      let cloud = thermostatPairedHeatlink();
      let value = cloud.raw[cloud.parent].value;
      if (invalid === 'no metadata') {
        delete value.heatLinkInformation;
      }
      if (invalid === 'no serial') {
        value.heatLinkInformation.serialNumber = '';
      }
      if (invalid === 'thermostat serial') {
        value.heatLinkInformation.serialNumber = value.technicalInformation.serialNumber;
      }
      if (invalid === 'provider') {
        value.googleHome.id.thirdPartyId.idType = 'third-party';
      }
      if (invalid === 'home account') {
        cloud.raw[cloud.home].connection = 'other-account';
      }
      if (invalid === 'firmware') {
        delete value.heatLinkInformation.softwareVersion;
      }
      let mapped = heatlink(undefined, cloud.raw, { options: {} });
      if (invalid === 'firmware') {
        assert.equal(mapped.HEATLINK_SERIAL.full, false);
        assert.equal(mapped.HEATLINK_SERIAL.data.softwareVersion, undefined, 'thermostat firmware cannot stand in for Heat Link firmware');
      } else {
        assert.deepEqual(mapped, {});
      }
    });
  }

  for (let boiler of [false, true]) {
    test('HomeGraph boosting preserves protobuf boiler activity fallback: ' + boiler, () => {
      let cloud = homegraphHeatlink();
      let raw = { ...rawData(), ...cloud.raw };
      raw.DEVICE_THERMOSTAT.value.hot_water_trait.boilerActive = boiler;
      for (let [state, expected] of [
        [6, boiler],
        [5, true],
        [3, false],
      ]) {
        raw[cloud.parent].value.thermostatStatus = { deviceId: 'thermostat', hotWater: { hotWaterState: state, boostTimerEnd: {} } };
        let mapped = heatlink(undefined, raw, { options: {} }).HEATLINK_SERIAL;
        assert.equal(mapped.data.hot_water_active, expected);
        assert.equal(mapped.data.associated_thermostat, 'DEVICE_THERMOSTAT');
      }
    });
  }

  for (let reverse of [false, true]) {
    test('Heat Link retains Protobuf temperature and HomeGraph boost in either order: ' + reverse, async () => {
      let { discoverDevices } = await importSource(new URL('../src/devices.js', import.meta.url));
      let module = await importSource(new URL('../src/plugins/heatlink.js', import.meta.url));
      let cloud = thermostatPairedHeatlink();
      let raw = { ...rawData(), ...cloud.raw };
      raw.DEVICE_THERMOSTAT.value.hvac_equipment_capabilities.hasHotWaterControl = false;
      raw[cloud.parent].value.thermostatStatus = { deviceId: 'thermostat', hotWater: { hotWaterState: 3 } };
      if (reverse === true) {
        raw = Object.fromEntries(Object.entries(raw).reverse());
      }
      let mapped = heatlink(undefined, raw, { options: {} }).HEATLINK_SERIAL.data;
      assert.equal(mapped.has_hot_water_temperature, true);
      assert.equal(mapped.has_hot_water_control, true);
      assert.equal(mapped.associated_thermostat, 'DEVICE_THERMOSTAT');
      let accounts = new Map([['account', { sources: new Map([[DATA_SOURCE.HOMEGRAPH, { priority: 1 }]]) }]]);
      let devices = discoverDevices(raw, new Map([[DEVICE_TYPE.HEATLINK, module]]), accounts);
      assert.equal(devices.length, 1);
      assert.deepEqual(devices[0].capabilities, { hotWaterBoost: true, hotWaterTemperature: true });
    });

    test('paired HomeGraph Heat Link metadata deduplicates against protobuf and retains command routing: reverse=' + reverse, () => {
      let cloud = thermostatPairedHeatlink();
      let raw = { ...rawData(), ...cloud.raw };
      raw.DEVICE_THERMOSTAT.value.hot_water_trait.controlActive = true;
      raw.DEVICE_THERMOSTAT.value.hot_water_settings.mode = 'HOT_WATER_MODE_SCHEDULE';
      raw.DEVICE_THERMOSTAT.value.hot_water_settings.boostTimerEnd = { seconds: '12345' };
      if (reverse === true) {
        raw = Object.fromEntries(Object.entries(raw).reverse());
      }
      let changed = new Map([[cloud.parent, { fields: new Set(['heatLinkInformation']) }]]);
      let result = heatlink(undefined, raw, { options: {} }, undefined, changed);
      assert.deepEqual(Object.keys(result), ['HEATLINK_SERIAL']);
      assert.equal(result.HEATLINK_SERIAL.full, true);
      assert.equal(result.HEATLINK_SERIAL.data.nest_google_device_uuid, 'DEVICE_THERMOSTAT');
      assert.equal(result.HEATLINK_SERIAL.data.associated_thermostat, 'DEVICE_THERMOSTAT');
      assert.equal(result.HEATLINK_SERIAL.data.model, 'Heat Link for Learning Thermostat (3rd gen, EU/UK)');
      assert.equal(result.HEATLINK_SERIAL.data.softwareVersion, '2.1.2');
      assert.equal(result.HEATLINK_SERIAL.data.hot_water_temperature, 55);
      assert.equal(result.HEATLINK_SERIAL.data.hot_water_control_active, true);
      assert.equal(result.HEATLINK_SERIAL.data.hot_water_mode, 'schedule');
      assert.equal(result.HEATLINK_SERIAL.data.hot_water_boost_active, true);
      delete raw[cloud.parent].value.heatLinkInformation.softwareVersion;
      assert.equal(heatlink(undefined, raw, { options: {} }, undefined, changed).HEATLINK_SERIAL.data.softwareVersion, '1.2.3');
    });
  }

  test('HomeGraph Heat Link identity stays partial until controls are verified, without inventing readings', () => {
    let { raw, home, parent, device } = homegraphHeatlink();
    let result = heatlink(undefined, raw, { options: {} }).HEATLINK_SERIAL;
    assert.equal(result.full, false);
    assert.equal(result.data.serialNumber, 'HEATLINK_SERIAL');
    assert.equal(result.data.model, 'Heat Link for Thermostat E (1st gen, EU/UK)');
    assert.equal(result.data.softwareVersion, '1.2.3');
    assert.equal(result.data.nest_google_device_uuid, device);
    assert.equal(result.data.nest_google_home_uuid, home);
    assert.equal(result.data.associated_thermostat, parent);
    assert.equal(result.data.online, false);
    assert.equal(result.data.temperature_scale, 'C');
    for (let key of [
      'has_hot_water_control',
      'has_hot_water_temperature',
      'hot_water_boost_active',
      'current_water_temperature',
      'hot_water_temperature',
      'source',
      'dataSource',
    ]) {
      assert.equal(result.data[key], undefined, key);
    }
    assert.deepEqual(tempsensor(undefined, raw, { options: {} }), {});
    raw[parent].value['attributes.temperatureSetting.temperatureUnit'].text = 'F';
    let changed = new Map([[parent, { fields: new Set(['attributes.temperatureSetting.temperatureUnit']) }]]);
    assert.equal(heatlink(undefined, raw, { options: {} }, undefined, changed).HEATLINK_SERIAL.data.temperature_scale, 'F');
    assert.deepEqual(heatlink(undefined, raw, { options: {} }, undefined, new Map()), {});
    delete raw[device].value.technicalInformation;
    assert.deepEqual(heatlink(undefined, raw, { options: {} }), {});
  });

  for (let invalid of [
    'parent account',
    'parent home',
    'parent provider',
    'parent type',
    'home account',
    'device provider',
    'missing firmware',
  ]) {
    test('HomeGraph Heat Link retains unknown identity/association safely: ' + invalid, () => {
      let { raw, home, parent, device } = homegraphHeatlink();
      if (invalid === 'parent account') {
        raw[parent].connection = 'other-account';
      }
      if (invalid === 'parent home') {
        raw[parent].value.structureId = 'other-home';
      }
      if (invalid === 'parent provider') {
        raw[parent].value.googleHome.id.thirdPartyId.idType = 'third-party';
      }
      if (invalid === 'parent type') {
        raw[parent].value.googleHome.type = 'action.devices.types.LOCK';
      }
      if (invalid === 'home account') {
        raw[home].connection = 'other-account';
      }
      if (invalid === 'device provider') {
        raw[device].value.googleHome.id.thirdPartyId.idType = 'third-party';
      }
      if (invalid === 'missing firmware') {
        delete raw[device].value.googleHome.hardware.softwareVersion;
      }
      let result = heatlink(undefined, raw, { options: {} }).HEATLINK_SERIAL;
      if (['home account', 'device provider'].includes(invalid) === true) {
        assert.equal(result, undefined);
      } else {
        assert.equal(result.full, false);
        assert.equal(result.data[invalid === 'missing firmware' ? 'softwareVersion' : 'associated_thermostat'], undefined);
      }
    });
  }

  for (let reverse of [false, true]) {
    test('partial HomeGraph Heat Link updates preserve protobuf control routing: reverse=' + reverse, () => {
      let cloud = homegraphHeatlink();
      let raw = { ...rawData(), ...cloud.raw };
      if (reverse === true) {
        raw = Object.fromEntries(Object.entries(raw).reverse());
      }
      let changed = new Map([[cloud.device, { fields: new Set(['technicalInformation', 'googleHome']) }]]);
      let result = heatlink(undefined, raw, { options: {} }, undefined, changed).HEATLINK_SERIAL;
      assert.equal(result.full, true);
      assert.equal(result.data.nest_google_device_uuid, 'DEVICE_THERMOSTAT');
      assert.equal(result.data.associated_thermostat, 'DEVICE_THERMOSTAT');
      assert.equal(result.data.nest_google_home_uuid, 'STRUCTURE_HOME');
      assert.equal(result.data.has_hot_water_temperature, true);
      assert.equal(result.data.hot_water_temperature, 55);
      assert.equal(result.data.serialNumber, 'HEATLINK_SERIAL');
      delete raw[cloud.device].value.googleHome.hardware.softwareVersion;
      assert.equal(heatlink(undefined, raw, { options: {} }, undefined, changed).HEATLINK_SERIAL.data.softwareVersion, '1.2.3');
      assert.deepEqual(heatlink(undefined, raw, { options: {} }, 'Lock'), {});
    });
  }
}

// Built-in temperature from Protobuf: a missing reading leaves the previous value available to HomeKit.
{
  let { processRawData } = await importSource(new URL('../src/plugins/thermostat.js', import.meta.url));
  test('protobuf leaves missing built-in temperature undefined and accepts later readings', () => {
    let value = {
      device_identity: { serialNumber: 'BACKPLATE_FIXTURE', softwareVersion: '6.2.3' },
      configuration_done: { deviceReady: true },
      device_info: { typeName: 'nest.resource.NestLearningThermostat3Resource', pairerId: { resourceId: 'STRUCTURE_HOME' } },
      display_settings: { temperatureScale: 'TEMPERATURE_SCALE_C' },
      liveness: { status: 'LIVENESS_DEVICE_STATUS_ONLINE' },
      label: { label: 'Kitchen' },
      current_temperature: { temperatureValue: { temperature: { value: 19 } } },
      backplate_temperature: { temperatureValue: { temperature: { value: 21 } } },
    };
    let raw = {
      DEVICE_TEST: { kind: 'DEVICE', source: DATA_SOURCE.PROTOBUF, value },
      STRUCTURE_HOME: { kind: 'STRUCTURE', source: DATA_SOURCE.PROTOBUF, value: {} },
    };
    let mapped = (changes) => processRawData(undefined, raw, { options: {} }, undefined, changes).BACKPLATE_FIXTURE;
    assert.equal(mapped().full, true);
    assert.equal(mapped().data.backplate_temperature, 21);
    delete value.backplate_temperature;
    assert.equal(mapped().full, true);
    assert.equal(mapped().data.backplate_temperature, undefined);
    value.backplate_temperature = { temperatureValue: { temperature: { value: 20.5 } } };
    assert.equal(mapped().data.backplate_temperature, 20.5);
    value.current_temperature = { temperatureValue: { temperature: { value: 18 } } };
    let result = mapped(new Map([['DEVICE_TEST', { fields: new Set(['current_temperature']) }]]));
    assert.equal(result.data.current_temperature, 18);
    assert.equal(result.data.backplate_temperature, 20.5);
  });
}
