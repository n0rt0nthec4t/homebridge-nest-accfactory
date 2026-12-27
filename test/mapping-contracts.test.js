// Verify cross-device mapper contracts, configuration precedence and incremental discovery.
// Fixture setup remains local to the contract it supports.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DATA_SOURCE, DEVICE_TYPE } from '../src/consts.js';
import { config, fixtures, retiredCameras, retiredProtect, home } from './helpers/discovery-fixtures.js';
import { importSource } from './helpers/import-source.js';
import { getProtoType } from '../src/protobuf.js';
import { fileURLToPath } from 'node:url';

// mapping contracts fixtures and contracts.
{
  // Verify mapper contracts and exclusion precedence across all supported discovery fixtures and data sources.

  let modules = {};
  for (let name of new Set(fixtures.map((fixture) => fixture.name))) {
    modules[name] = await importSource(new URL('../src/plugins/' + name + '.js', import.meta.url));
  }
  function setup(fixture, overrides = {}) {
    let id = fixture.id ?? 'DEVICE_TEST';
    let parents = structuredClone(fixture.parents ?? { STRUCTURE_HOME: { kind: 'STRUCTURE', source: DATA_SOURCE.PROTOBUF, value: {} } });
    let raw = {
      ...parents,
      [id]: {
        kind: fixture.kind ?? 'DEVICE',
        source: fixture.source ?? DATA_SOURCE.PROTOBUF,
        value: { ...structuredClone(fixture.value), ...overrides },
      },
    };
    let options = structuredClone(config);
    let run = (type = fixture.type) => modules[fixture.name].processRawData(undefined, raw, options, type);
    return { id, raw, options, run };
  }
  for (let fixture of fixtures) {
    let label = fixture.name + ' / ' + (fixture.source ?? DATA_SOURCE.PROTOBUF);
    test('protobuf mapper does not accept HomeGraph state: ' + fixture.name, () => {
      let flow = setup(fixture);
      flow.raw[flow.id].source = DATA_SOURCE.HOMEGRAPH;
      let before = structuredClone([flow.raw, flow.options]);
      assert.deepEqual(flow.run(), {});
      assert.deepEqual([flow.raw, flow.options], before);
    });
    test('mapper preserves cloud/configuration inputs: ' + label, () => {
      let flow = setup(fixture);
      let before = structuredClone([flow.raw, flow.options]);
      let result = Object.values(flow.run())[0];
      assert.equal(result.full, true);
      assert.equal(result.data.nest_google_device_uuid, flow.id);
      assert.deepEqual([flow.raw, flow.options], before);
      if (['lock', 'homeaway'].includes(fixture.name) === false) {
        assert.deepEqual(flow.run('Unsupported device type'), {});
      }
    });
    for (let [plugin, home, device, expected] of [
      [false, undefined, undefined, false],
      [true, undefined, undefined, true],
      [true, false, undefined, false],
      [false, true, undefined, true],
      [true, true, false, false],
      [false, false, true, true],
      [true, false, true, true],
    ]) {
      test('exclusion precedence: ' + label + ', plugin=' + plugin + ', home=' + home + ', device=' + device, () => {
        let flow = setup(fixture);
        let initial = Object.values(flow.run())[0].data;
        flow.options.options.exclude = plugin;
        flow.options.homes = [{ protobuf_home_uuid: initial.nest_google_home_uuid, exclude: home }];
        flow.options.devices = [{ serialNumber: initial.serialNumber.toLowerCase(), exclude: device, eveHistory: false }];
        let mapped = Object.values(flow.run())[0].data;
        assert.equal(mapped.excluded, expected);
        assert.equal(mapped.eveHistory, false);
      });
    }
    if (fixture.name !== 'homeaway') {
      test('unready Google resource is not discovered: ' + label, () => {
        let flow = setup(fixture, { configuration_done: { deviceReady: false } });
        assert.deepEqual(flow.run(), {});
      });
    }
    test('invalid mapper containers are rejected: ' + label, () => {
      let mapper = modules[fixture.name].processRawData;
      for (let invalid of [undefined, null, [], 'invalid']) {
        assert.equal(mapper(undefined, invalid, config), undefined);
        assert.equal(mapper(undefined, {}, invalid), undefined);
      }
    });
  }

  for (let level of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    test('floodlight decoded brightness level ' + level + ' remains a HomeKit percentage', () => {
      let schema = fileURLToPath(new URL('../src/protobuf/root.proto', import.meta.url));
      let type = getProtoType(schema, 'google.trait.product.camera.FloodlightSettingsTrait');
      let decoded = type.decode(Buffer.from([0x08, level])).toJSON();
      let flow = setup(
        fixtures.find((fixture) => fixture.name === 'floodlight'),
        { floodlight_settings: decoded },
      );
      assert.equal(Object.values(flow.run())[0].data.light_brightness, level * 10);
    });
  }
  for (let value of [undefined, null, 7, 'BRIGHTNESS_LEVEL_UNSPECIFIED', 'BRIGHTNESS_LEVEL_11']) {
    test('floodlight unknown brightness is not substituted: ' + value, () => {
      let flow = setup(
        fixtures.find((fixture) => fixture.name === 'floodlight'),
        {
          floodlight_settings: { brightnessLevel: value },
        },
      );
      assert.equal(Object.values(flow.run())[0].data.light_brightness, undefined);
    });
  }
  for (let state of ['FLOODLIGHT_STATE_ALIVE', 'FLOODLIGHT_STATE_NOT_DETECTED', 'FLOODLIGHT_STATE_COMMUNICATION_ERROR']) {
    for (let enabled of [false, true]) {
      test('floodlight uses physical LED state independently of connectivity ' + state + ': ' + enabled, () => {
        let flow = setup(
          fixtures.find((fixture) => fixture.name === 'floodlight'),
          {
            floodlight_state: {
              state,
              physicalLedState: enabled === true ? 'FLOODLIGHT_TRIGGER_STATE_ON' : 'FLOODLIGHT_TRIGGER_STATE_OFF',
            },
          },
        );
        assert.equal(Object.values(flow.run())[0].data.light_enabled, enabled);
      });
    }
  }

  let thermostat = fixtures.find((fixture) => fixture.name === 'thermostat');
  for (let [number, label, maximum] of [
    [0, undefined, undefined],
    [1, 'FAN_TOTAL_STAGES_STAGE1', 1],
    [2, 'FAN_TOTAL_STAGES_STAGE2', 2],
    [3, 'FAN_TOTAL_STAGES_STAGE3', 3],
    [4, 'FAN_TOTAL_STAGES_NONE', undefined],
    [99, 99, undefined],
  ]) {
    test('thermostat fan capability wire value ' + number + ' maps stages without changing timer speed', () => {
      let schema = fileURLToPath(new URL('../src/protobuf/root.proto', import.meta.url));
      let type = getProtoType(schema, 'nest.trait.hvac.FanControlCapabilitiesTrait');
      let decoded = type.decode(Buffer.from([0x08, number])).toJSON();
      assert.equal(decoded.maxAvailableSpeed, label);
      let flow = setup(thermostat, {
        fan_control_capabilities: decoded,
        fan_control_settings: { timerSpeed: 'FAN_SPEED_SETTING_STAGE2' },
      });
      let data = Object.values(flow.run())[0].data;
      assert.equal(data.has_fan, maximum !== undefined);
      assert.equal(data.fan_max_speed, maximum);
      assert.equal(data.fan_timer_speed, 2);
    });
  }

  test('protobuf thermostat event logging defaults off and respects its device override', () => {
    let flow = setup(thermostat);
    assert.equal(Object.values(flow.run())[0].data.logThermostatEvents, false);
    for (let [global, override, expected] of [
      [false, undefined, false],
      [true, undefined, true],
      [true, false, false],
      [false, true, true],
    ]) {
      flow.options.options.logThermostatEvents = global;
      flow.options.devices = override === undefined ? [] : [{ serialNumber: 'test', logThermostatEvents: override }];
      assert.equal(Object.values(flow.run())[0].data.logThermostatEvents, expected);
    }
  });

  for (let [mode, heat, cool, expectedMode, expectedTarget] of [
    ['HEAT', false, false, 'heat', 20],
    ['COOL', false, false, 'cool', 26],
    ['RANGE', false, false, 'range', 23],
    ['HEAT', true, false, 'ecoheat', 17],
    ['COOL', false, true, 'ecocool', 28],
    ['RANGE', true, true, 'ecorange', 22.5],
  ]) {
    test('thermostat raw traits normalise ' + expectedMode + ' targets and capabilities', () => {
      let flow = setup(thermostat, {
        hvac_equipment_capabilities: {
          hasStage2Heat: true,
          hasStage3Cool: true,
          hasHumidifier: true,
          hasDehumidifier: true,
          hasAirFilter: true,
        },
        eco_mode_state: { ecoMode: heat === true || cool === true ? 'ECO_MODE_MANUAL_ECO' : 'ECO_MODE_INACTIVE' },
        eco_mode_settings: {
          ecoTemperatureHeat: { enabled: heat, value: { value: 17 } },
          ecoTemperatureCool: { enabled: cool, value: { value: 28 } },
        },
        target_temperature_settings: {
          enabled: { value: true },
          targetTemperature: {
            setpointType: 'SET_POINT_TYPE_' + mode,
            heatingTarget: { value: 20 },
            coolingTarget: { value: 26 },
          },
        },
        fan_control_capabilities: { maxAvailableSpeed: 'FAN_TOTAL_STAGES_STAGE3' },
        fan_control_settings: { timerSpeed: 'FAN_SPEED_SETTING_STAGE2', timerEnd: { seconds: '100' }, timerDuration: { seconds: '1800' } },
        humidity_control_settings: { humidifierTargetHumidity: { value: 45 }, dehumidifierTargetHumidity: { value: 60 } },
        hvac_control: { hvacState: { heatStage2Active: true, humidifierActive: true, dehumidifierActive: false } },
        filter_reminder: { filterReplacementNeeded: { value: true } },
        temperature_lock_settings: { enabled: true, pinHash: 'fixture-hash' },
        structure_mode: { structureMode: 'STRUCTURE_MODE_VACATION' },
        leaf: { active: true },
        heat_schedule_settings: {
          type: 'SET_POINT_SCHEDULE_TYPE_HEAT',
          setpoints: {
            morning: { dayOfWeek: 'DAY_OF_WEEK_MONDAY', secondsInDay: '21600', heatingTarget: { value: 20 }, coolingTarget: { value: 26 } },
          },
        },
      });
      let data = Object.values(flow.run())[0].data;
      assert.partialDeepStrictEqual(data, {
        hvac_mode: expectedMode,
        target_temperature: expectedTarget,
        can_heat: true,
        can_cool: true,
        has_fan: true,
        fan_max_speed: 3,
        fan_timer_speed: 2,
        fan_state: true,
        has_humidifier: true,
        has_dehumidifier: true,
        has_air_filter: true,
        filter_replacement_needed: true,
        temperature_lock: true,
        vacation_mode: true,
        leaf: true,
        hvac_state: 'heating',
      });
      if (mode === 'HEAT') {
        assert.equal(data.schedules[0][0].time, 21600);
      }
    });
  }
  for (let [type, expected] of [
    ['nest.resource.NestLearningThermostat3Resource', 'Learning Thermostat (3rd gen)'],
    ['nest.resource.NestLearningThermostat3v2Resource', 'Learning Thermostat (3rd gen)'],
    ['nest.resource.NestAmber2DisplayResource', 'Learning Thermostat (3rd gen)'],
    ['google.resource.GoogleBismuth1Resource', 'Learning Thermostat (4th gen)'],
    ['nest.resource.NestOnyxResource', 'Thermostat E (1st gen)'],
    ['nest.resource.NestAgateDisplayResource', 'Thermostat E (1st gen)'],
    ['google.resource.GoogleZirconium1Resource', 'Thermostat (2020)'],
  ]) {
    test('thermostat resource model ' + type, () => {
      let rechargeable = type !== 'google.resource.GoogleZirconium1Resource';
      let flow = setup(thermostat, {
        device_info: { ...thermostat.value.device_info, typeName: type },
        battery_voltage: { batteryValue: { batteryVoltage: { value: rechargeable === true ? 3.8 : 3.05 } } },
      });
      let data = Object.values(flow.run(DEVICE_TYPE.THERMOSTAT))[0].data;
      assert.equal(modules.thermostat.identifyDevice(flow.raw, flow.id).model, expected);
      assert.equal(data.model, expected);
      assert.equal(data.battery_rechargeable, rechargeable);
      assert.equal(data.battery_level, 50);
    });
  }

  for (let type of [
    'nest.resource.NestLearningThermostat1Resource',
    'nest.resource.NestLearningThermostat2Resource',
    'nest.resource.NestAmber1DisplayResource',
  ]) {
    test('retired thermostat resource is not discovered: ' + type, () => {
      let flow = setup(thermostat, { device_info: { ...thermostat.value.device_info, typeName: type } });
      assert.deepEqual(flow.run(), {});
      assert.equal(modules.thermostat.identifyDevice(flow.raw, flow.id), undefined);
    });
  }

  let protectGoogle = fixtures.find((fixture) => fixture.name === 'protect');

  test('Protect preserves the reported replacement timestamp from Google protobuf', () => {
    let timestamp = Date.UTC(2030, 9, 25) / 1000;
    let google = setup(protectGoogle, { legacy_protect_device_settings: { replaceByDate: { seconds: String(timestamp) } } });

    assert.equal(Object.values(google.run())[0].data.replacement_date, timestamp);
  });

  for (let generation of [1, 2]) {
    for (let wired of [true, false]) {
      test('Protect model identification from protobuf: generation=' + generation + ', wired=' + wired, () => {
        let google = setup(protectGoogle, {
          device_info: {
            ...protectGoogle.value.device_info,
            typeName: 'nest.resource.NestProtect' + generation + (wired === true ? 'Line' : 'Battery') + 'PoweredResource',
          },
          wall_power: { present: wired, status: wired === true ? 'POWER_SOURCE_STATUS_ACTIVE' : 'POWER_SOURCE_STATUS_INACTIVE' },
        });

        let data = Object.values(google.run())[0].data;
        assert.equal(
          data.model,
          'Protect (' + generation + (generation === 1 ? 'st' : 'nd') + ' gen, ' + (wired === true ? 'wired' : 'battery') + ')',
        );
        assert.equal(data.wired_or_battery, wired === false);
        assert.equal(data.line_power_present, wired);
      });
    }
  }
  for (let [bank0, bank1, expected] of [
    [4.5, 5.4, 0],
    [5.4, 4.95, 50],
    [undefined, 5.4, 100],
    [4.95, undefined, 50],
    [0, 'bad', null],
  ]) {
    test('Protect voltage banks normalise battery percentage: ' + bank0 + '/' + bank1, () => {
      let flow = setup(protectGoogle, {
        battery_voltage_bank0: { batteryValue: { batteryVoltage: { value: bank0 } } },
        battery_voltage_bank1: { batteryValue: { batteryVoltage: { value: bank1 } } },
      });
      assert.equal(Object.values(flow.run())[0].data.battery_level, expected);
    });
  }
  for (let smoke of [false, true]) {
    for (let co of [false, true]) {
      test('Protect independent alarm, hush and self-test mapping: smoke=' + smoke + ', CO=' + co, () => {
        let google = setup(protectGoogle, {
          safety_alarm_smoke: {
            alarmState: smoke === true ? 'ALARM_STATE_ALARM' : 'ALARM_STATE_IDLE',
            silenceState: smoke === true ? 'SILENCE_STATE_SILENCED' : 'SILENCE_STATE_DISALLOWED',
          },
          safety_alarm_co: {
            alarmState: co === true ? 'ALARM_STATE_ALARM' : 'ALARM_STATE_IDLE',
            silenceState: co === true ? 'SILENCE_STATE_SILENCED' : 'SILENCE_STATE_DISALLOWED',
          },
          temperature: {
            faultInformation: { type: smoke === true ? 'TEMPERATURE_FAULT_TYPE_OUT_OF_NORMAL_RANGE' : 'TEMPERATURE_FAULT_TYPE_NONE' },
          },
          self_test: { lastMstEnd: { seconds: '100' } },
          legacy_structure_self_test: { mstInProgress: smoke, astInProgress: co },
          night_time_promise_settings: { greenLedEnabled: true },
          safety_structure_settings: { structureHushKey: 'fixture-hush-key' },
          legacy_protect_device_info: { autoAway: false },
        });

        let data = Object.values(google.run())[0].data;
        assert.partialDeepStrictEqual(data, {
          smoke_status: smoke,
          co_status: co,
          heat_status: smoke,
          hushed_state: smoke === true || co === true,
          latest_alarm_test: 100,
          self_test_in_progress: smoke === true || co === true,
          ntp_green_led_enable: true,
          topaz_hush_key: 'fixture-hush-key',
        });
      });
    }
  }
  for (let [smoke, co, expected] of [
    ['SILENCE_STATE_ALLOWED', 'SILENCE_STATE_DISALLOWED', false],
    ['SILENCE_STATE_UNSPECIFIED', 'SILENCE_STATE_ALLOWED', undefined],
    ['SILENCE_STATE_DISALLOWED', undefined, undefined],
    [undefined, 'SILENCE_STATE_SILENCED', true],
    ['SILENCE_STATE_SILENCED', 'SILENCE_STATE_UNSPECIFIED', true],
  ]) {
    test('Protect protobuf hush state with smoke=' + smoke + ', CO=' + co, () => {
      let google = setup(protectGoogle, {
        safety_alarm_smoke: { alarmState: 'ALARM_STATE_ALARM', silenceState: smoke },
        safety_alarm_co: { alarmState: 'ALARM_STATE_ALARM', silenceState: co },
      });
      let data = Object.values(google.run())[0].data;
      assert.equal(data.hushed_state, expected);
      assert.equal(data.smoke_status, true);
      assert.equal(data.co_status, true);
    });
  }
  for (let list of ['criticalDevices', 'warningDevices']) {
    for (let [failure, field] of [
      ['FAILURE_TYPE_SMOKE', 'smoke_test_passed'],
      ['FAILURE_TYPE_TEMP', 'heat_test_passed'],
      ['FAILURE_TYPE_CO', 'co_test_passed'],
    ]) {
      test('Protect safety summary ' + list + ' overrides healthy sensor traits for ' + failure, () => {
        let flow = setup(protectGoogle, {
          smoke: {},
          temperature: {},
          carbon_monoxide: {},
          safety_summary: { [list]: [{ failures: [failure] }] },
        });
        let data = Object.values(flow.run())[0].data;
        for (let name of ['smoke_test_passed', 'heat_test_passed', 'co_test_passed']) {
          assert.equal(data[name], name !== field);
        }
      });
    }
  }
  for (let passed of [false, true]) {
    test('Protect sensor fault reports map from protobuf: passed=' + passed, () => {
      let google = setup(protectGoogle, {
        smoke: {
          infraredLedFault: { type: passed === true ? 'SMOKE_FAULT_TYPE_NONE' : 'SMOKE_FAULT_TYPE_FAILURE' },
          blueLedFault: { type: 'SMOKE_FAULT_TYPE_NONE' },
        },
        temperature: { faultInformation: { type: passed === true ? 'TEMPERATURE_FAULT_TYPE_NONE' : 'TEMPERATURE_FAULT_TYPE_FAILURE' } },
        carbon_monoxide: { faultInformation: { type: passed === true ? 'CO_FAULT_TYPE_NONE' : 'CO_FAULT_TYPE_FAILURE' } },
      });

      let data = Object.values(google.run())[0].data;
      assert.partialDeepStrictEqual(data, { smoke_test_passed: passed, heat_test_passed: passed, co_test_passed: passed });
    });
  }

  for (let [indicator, expected] of [
    ['BATTERY_REPLACEMENT_INDICATOR_NOT_AT_ALL', false],
    ['BATTERY_REPLACEMENT_INDICATOR_SOON', true],
    ['BATTERY_REPLACEMENT_INDICATOR_IMMEDIATELY', true],
    ['BATTERY_REPLACEMENT_INDICATOR_UNSPECIFIED', undefined],
    ['UNKNOWN', undefined],
    [undefined, undefined],
  ]) {
    test('Protect replacement indicator supplies independent battery health: ' + indicator, () => {
      let flow = setup(protectGoogle, {
        battery: { present: true, replacementIndicator: indicator },
        battery_voltage_bank0: {},
        battery_voltage_bank1: {},
        wall_power: { present: true, status: 'POWER_SOURCE_STATUS_ACTIVE' },
      });
      let data = Object.values(flow.run())[0].data;
      assert.equal(data.battery_low, expected);
      assert.equal(data.battery_level, null);
    });
  }

  test('Protect battery-powered dump retains voltage percentage and explicit healthy replacement status', () => {
    let flow = setup(protectGoogle, {
      battery: {
        present: true,
        condition: 'POWER_SOURCE_CONDITION_NOMINAL',
        replacementIndicator: 'BATTERY_REPLACEMENT_INDICATOR_NOT_AT_ALL',
      },
      battery_voltage_bank0: { batteryValue: { batteryVoltage: { value: 4.732107639312744 } } },
      battery_voltage_bank1: { batteryValue: { batteryVoltage: { value: 4.745050430297852 } } },
    });
    let data = Object.values(flow.run())[0].data;
    assert.equal(data.battery_level, 26);
    assert.equal(data.battery_low, false);
  });

  test('Protect ignores retired Nest REST data without changing it', () => {
    let flow = setup(retiredProtect);
    let before = structuredClone(flow.raw);
    assert.deepEqual(flow.run(), {});
    assert.deepEqual(flow.raw, before);
  });

  // Legacy Quartz models expose NexusTalk host information without deviceReady.
  // Exercise discovery only: no camera session or media process starts in these tests.
  for (let typeName of [
    'nest.resource.NestCamIndoorResource',
    'nest.resource.NestCamOutdoorResource',
    'nest.resource.NestCamIQResource',
    'nest.resource.NestCamIQOutdoorResource',
    'nest.resource.NestHelloResource',
    'google.resource.GoogleNewmanResource',
  ]) {
    for (let readiness of [undefined, {}, { deviceReady: true }]) {
      test('unmigrated Quartz camera requires transfer: ' + typeName + ', readiness=' + JSON.stringify(readiness), () => {
        let doorbell = typeName === 'nest.resource.NestHelloResource';
        let fixture = fixtures.find((entry) => entry.name === (doorbell === true ? 'doorbell' : 'camera'));
        let flow = setup(fixture, {
          device_info: { ...fixture.value.device_info, typeName, className: 'rquartz' },
          configuration_done: readiness,
          streaming_protocol: {
            supportedProtocols: ['PROTOCOL_NEXUSTALK', 'PROTOCOL_RTSP', 'PROTOCOL_HLS'],
            nexustalkConnectionParameters: { streamHost: 'camera.invalid' },
          },
        });
        let before = structuredClone(flow.raw);
        assert.deepEqual(Object.values(flow.run()), []);
        assert.deepEqual(flow.raw, before, 'Discovery must not fabricate deviceReady');
      });
    }
  }
  let legacyCamera = fixtures.find((entry) => entry.name === 'camera');
  test('auxiliary hosts do not make a camera eligible for WebRTC', () => {
    let flow = setup(legacyCamera, {
      configuration_done: { deviceReady: true },
      streaming_protocol: {
        supportedProtocols: ['PROTOCOL_NEXUSTALK'],
        nexustalkConnectionParameters: { streamHost: 'camera.invalid', oculusHost: 'oculus.invalid', castingHost: 'cast.invalid' },
        dashManifestBaseUrl: { streamHost: 'https://camera.invalid/dash' },
        hlsMasterPlaylistBaseUrl: { streamHost: 'https://camera.invalid/hls' },
      },
    });
    assert.deepEqual(Object.values(flow.run()), []);
  });

  for (let [label, overrides] of [
    ['explicitly unready', { configuration_done: { deviceReady: false } }],
    ['invalid readiness', { configuration_done: { deviceReady: null } }],
    ['missing host', { streaming_protocol: { supportedProtocols: ['PROTOCOL_NEXUSTALK'] } }],
    [
      'empty host',
      { streaming_protocol: { supportedProtocols: ['PROTOCOL_NEXUSTALK'], nexustalkConnectionParameters: { streamHost: ' ' } } },
    ],
    [
      'RTSP only',
      { streaming_protocol: { supportedProtocols: ['PROTOCOL_RTSP'], nexustalkConnectionParameters: { streamHost: 'camera.invalid' } } },
    ],
    [
      'WebRTC only',
      { streaming_protocol: { supportedProtocols: ['PROTOCOL_WEBRTC'], nexustalkConnectionParameters: { streamHost: 'camera.invalid' } } },
    ],
    [
      'mixed WebRTC and NexusTalk',
      {
        streaming_protocol: {
          supportedProtocols: ['PROTOCOL_WEBRTC', 'PROTOCOL_NEXUSTALK'],
          nexustalkConnectionParameters: { streamHost: 'camera.invalid' },
        },
      },
    ],
    ['unknown camera type', { device_info: { ...legacyCamera.value.device_info, typeName: 'unknown.resource.Camera' } }],
  ]) {
    test('legacy readiness exception rejects ' + label, () => {
      let flow = setup(legacyCamera, {
        device_info: { ...legacyCamera.value.device_info, typeName: 'nest.resource.NestCamIndoorResource' },
        configuration_done: {},
        streaming_protocol: { supportedProtocols: ['PROTOCOL_NEXUSTALK'], nexustalkConnectionParameters: { streamHost: 'camera.invalid' } },
        ...overrides,
      });
      assert.deepEqual(flow.run(), {});
    });
  }
  test('migrated Quartz discovery waits for required identity and parent but permits an offline camera', () => {
    let flow = setup(legacyCamera, {
      device_info: { ...legacyCamera.value.device_info, typeName: 'nest.resource.NestCamIndoorResource' },
      liveness: { status: 'LIVENESS_DEVICE_STATUS_OFFLINE' },
      configuration_done: { deviceReady: true },
      streaming_protocol: { supportedProtocols: ['PROTOCOL_WEBRTC'] },
    });
    let result = Object.values(flow.run())[0];
    assert.equal(result.full, true);
    assert.equal(result.data.online, false);
    flow.raw[flow.id].value.device_identity.softwareVersion = undefined;
    assert.equal(Object.values(flow.run())[0].full, false);
    delete flow.raw[flow.id].value.device_identity.serialNumber;
    assert.deepEqual(flow.run(), {});
    delete flow.raw.STRUCTURE_HOME;
    assert.deepEqual(flow.run(), {});
  });

  for (let fixture of retiredCameras) {
    test(fixture.name + ' ignores retired Nest REST camera data and updates', () => {
      let flow = setup(fixture);
      let before = structuredClone([flow.raw, flow.options]);
      assert.deepEqual(flow.run(), {});
      for (let id of [flow.id, 'where.home', 'structure.home']) {
        assert.deepEqual(
          modules[fixture.name].processRawData(
            undefined,
            flow.raw,
            flow.options,
            fixture.type,
            new Map([[id, { fields: new Set(['streaming_state']) }]]),
          ),
          {},
        );
      }
      assert.deepEqual([flow.raw, flow.options], before);
    });
  }
}

// discovery fixtures and contracts.
{
  // Verify cached discovery across split cloud messages, late parents and unrelated updates without media or network I/O.

  let modules = new Map();
  for (let name of ['camera', 'doorbell', 'floodlight', 'thermostat', 'heatlink', 'protect', 'homeaway', 'lock']) {
    modules.set(name, await importSource(new URL('../src/plugins/' + name + '.js', import.meta.url)));
  }

  function setup(fixture) {
    let id = fixture.id ?? 'DEVICE_TEST';
    let parents = structuredClone(fixture.parents ?? { STRUCTURE_HOME: home });
    let raw = {
      ...parents,
      [id]: { kind: fixture.kind ?? 'DEVICE', source: fixture.source ?? DATA_SOURCE.PROTOBUF, value: structuredClone(fixture.value) },
    };
    let run = (changed) =>
      modules.get(fixture.name).processRawData({ error: (...args) => assert.fail(args.join(' ')) }, raw, config, fixture.type, changed);
    let delta = (key, fields = []) => new Map([[key, { fields: new Set(fields) }]]);
    return { id, raw, parents, run, delta };
  }

  for (let fixture of fixtures) {
    let label = fixture.name + ' / ' + (fixture.source ?? DATA_SOURCE.PROTOBUF);
    for (let reverse of [false, true]) {
      test('discovery combines separately arriving cached fields: ' + label + ', reversed=' + reverse, () => {
        let flow = setup(fixture);
        let expected = flow.run(flow.delta(flow.id, Object.keys(fixture.value)));
        assert.equal(Object.values(expected)[0]?.full, true, 'complete fixture must be discoverable');
        flow.raw[flow.id].value = {};
        let fields = Object.entries(fixture.value);
        if (reverse === true) {
          fields.reverse();
        }
        let result = undefined;
        for (let [key, value] of fields) {
          flow.raw[flow.id].value[key] = structuredClone(value);
          result = flow.run(flow.delta(flow.id, [key]));
        }
        assert.deepEqual(result, expected);
      });
    }

    test('discovery ignores unrelated and empty deltas: ' + label, () => {
      let flow = setup(fixture);
      assert.deepEqual(flow.run(new Map()), {});
      assert.deepEqual(flow.run(flow.delta('DEVICE_OTHER', ['liveness'])), {});
    });

    if (fixture.name !== 'homeaway') {
      test('late parent data unlocks cached discovery: ' + label, () => {
        let flow = setup(fixture);
        let expected = flow.run(flow.delta(flow.id, Object.keys(fixture.value)));
        for (let key of Object.keys(flow.parents)) {
          delete flow.raw[key];
        }
        assert.deepEqual(flow.run(flow.delta(flow.id, Object.keys(fixture.value))), {});
        let result = undefined;
        for (let [key, value] of Object.entries(flow.parents)) {
          flow.raw[key] = value;
          result = flow.run(flow.delta(key, Object.keys(value.value)));
        }
        assert.deepEqual(result, expected);
      });

      test('parent-only naming changes update the same identity: ' + label, () => {
        let flow = setup(fixture);
        let initial = flow.run(flow.delta(flow.id, Object.keys(fixture.value)));
        let key = 'STRUCTURE_HOME';
        flow.raw[key].value.located_annotations.predefinedWheres.room.label.literal = 'Hallway';
        let updated = flow.run(flow.delta(key, ['located_annotations']));
        assert.deepEqual(Object.keys(updated), Object.keys(initial));
        assert.equal(Object.values(updated)[0].data.description, 'Device - Hallway');
      });
    }
  }
}
