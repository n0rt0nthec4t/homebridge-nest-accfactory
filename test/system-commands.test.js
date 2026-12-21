// Verify platform command/query routing, cloud outcomes and snapshot deadlines.
// Fixture setup remains local to the contract it supports.
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import test from 'node:test';
import { DATA_SOURCE } from '../src/consts.js';
import { importSource } from './helpers/import-source.js';
import { platformHarness } from './helpers/platform-harness.js';
import GrpcTransport from '../src/api/grpctransport.js';
import { Buffer } from 'node:buffer';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { getProtoType } from '../src/protobuf.js';
import { getResourceKey } from '../src/utils.js';
import { fetchWrapper } from '../src/fetchWrapper/fetchWrapper.js';

// system commands fixtures and contracts.
{
  // Verify platform GET/SET routing, command payloads and accepted/rejected state through public lifecycle boundaries.

  let { default: HomeGraphAPI } = await importSource(new URL('../src/api/homegraph.js', import.meta.url));

  let traits = {
    eco_mode_state: { ecoMode: 'ECO_MODE_INACTIVE' },
    target_temperature_settings: {
      enabled: { value: true },
      targetTemperature: {
        setpointType: 'SET_POINT_TYPE_RANGE',
        heatingTarget: { value: 20 },
        coolingTarget: { value: 24 },
      },
    },
    display_settings: { retained: 'display' },
    temperature_lock_settings: {},
    fan_control_settings: { timerSpeed: 'FAN_SPEED_SETTING_STAGE2' },
    hvac_equipment_capabilities: { hasHotWaterControl: true, hasHotWaterTemperature: true, hasHumidifier: true, hasDehumidifier: true },
    hot_water_settings: { temperature: { value: 55 } },
    humidity_control_settings: {},
    related_resources: {
      relatedResources: {
        light: {
          resourceTypeName: { resourceName: 'google.resource.AzizResource' },
          resourceId: { resourceId: 'SERVICE_LIGHT' },
        },
      },
    },
    device_info: { typeName: 'google.resource.SpencerResource', pairerId: { resourceId: 'STRUCTURE_HOME' } },
  };
  for (let [values, label, expected] of [
    [{ hvac_mode: 'off' }, 'target_temperature_settings', { enabled: { value: false } }],
    [{ hvac_mode: 'heat' }, 'target_temperature_settings', { enabled: { value: true } }],
    [{ target_temperature_low: 21 }, 'target_temperature_settings', { targetTemperature: { heatingTarget: { value: 21 } } }],
    [{ target_temperature_high: 26 }, 'target_temperature_settings', { targetTemperature: { coolingTarget: { value: 26 } } }],
    [{ temperature_scale: 'f' }, 'display_settings', { temperatureScale: 'TEMPERATURE_SCALE_F', retained: 'display' }],
    [{ temperature_scale: 'C' }, 'display_settings', { temperatureScale: 'TEMPERATURE_SCALE_C' }],
    [{ temperature_lock: true }, 'temperature_lock_settings', { enabled: true }],
    [{ temperature_lock: false }, 'temperature_lock_settings', { enabled: false }],
    [
      { fan_state: false, fan_duration: 60, fan_timer_speed: 0 },
      'fan_control_settings',
      { timerEnd: { seconds: 0, nanos: 0 }, timerSpeed: 'FAN_SPEED_SETTING_STAGE2' },
    ],
    [{ fan_timer_speed: 3 }, 'fan_control_settings', { timerSpeed: 'FAN_SPEED_SETTING_STAGE3' }],
    [{ streaming_enabled: true }, 'recording_toggle_settings', { targetCameraState: 'CAMERA_ON', changeModeReason: 2 }],
    [{ streaming_enabled: false }, 'recording_toggle_settings', { targetCameraState: 'CAMERA_OFF' }],
    [{ audio_enabled: true }, 'microphone_settings', { enableMicrophone: true }],
    [{ audio_enabled: false }, 'microphone_settings', { enableMicrophone: false }],
    [{ light_brightness: 70 }, 'floodlight_settings', { brightnessLevel: 7 }],
    [{ hot_water_boost_active: { state: false } }, 'hot_water_settings', { boostTimerEnd: { seconds: 0, nanos: 0 } }],
    [{ hot_water_temperature: 60 }, 'hot_water_settings', { temperature: { value: 60 } }],
    [{ auto_relock_duration: 120 }, 'bolt_lock_settings', { autoRelockDuration: { seconds: 120 } }],
    [{ humidifier_enabled: true }, 'humidity_control_settings', { humidifierTargetHumidity: { enabled: true } }],
    [{ dehumidifier_enabled: false }, 'humidity_control_settings', { dehumidifierTargetHumidity: { enabled: false } }],
    [{ target_humidity_humidifier: 40 }, 'humidity_control_settings', { humidifierTargetHumidity: { value: 40 } }],
    [{ target_humidity_dehumidifier: 65 }, 'humidity_control_settings', { dehumidifierTargetHumidity: { value: 65 } }],
  ]) {
    test('platform SET ' + JSON.stringify(values) + ' updates ' + label, async (context) => {
      let flow = await platformHarness(context, { value: traits });
      let before = structuredClone(flow.raw.DEVICE_TEST.value);
      await flow.device.set({ uuid: 'DEVICE_TEST', ...values });
      assert.equal(flow.commands.length, 1);
      let [namespace, service, method, request] = flow.commands[0];
      assert.deepEqual([namespace, service, method], ['nestlabs.gateway.v1.', 'TraitBatchApi', 'BatchUpdateState']);
      let update = request.batchUpdateStateRequest[0];
      assert.equal(update.traitRequest.resourceId, 'DEVICE_TEST');
      assert.equal(update.traitRequest.traitLabel, label);
      assert.partialDeepStrictEqual(update.state.value, expected);
      assert.deepEqual(flow.raw.DEVICE_TEST.value, before, 'commands must not mutate the Observe cache');
    });
  }
  for (let percentage of [0, 10, 50, 70, 100]) {
    test('protobuf floodlight brightness masks its brightness field and preserves trigger settings: ' + percentage, async (context) => {
      let original = {
        brightnessLevel: 'BRIGHTNESS_LEVEL_5',
        recordingTrigger: 'RECORDING_TRIGGER_ON',
        pirSensitivity: 'PIR_SENSITIVITY_HIGH',
      };
      let flow = await platformHarness(context, { value: { floodlight_settings: original } });
      await flow.device.set({ uuid: 'DEVICE_TEST', light_brightness: percentage });
      let update = flow.commands[0][3].batchUpdateStateRequest[0];
      assert.deepEqual(update.stateMask.paths, ['brightness_level']);
      assert.deepEqual(update.state.value, { ...original, brightnessLevel: percentage / 10 });
      let schema = fileURLToPath(new URL('../src/protobuf/root.proto', import.meta.url));
      let type = getProtoType(schema, 'google.trait.product.camera.FloodlightSettingsTrait');
      let wire = type.encode(type.fromObject(update.state.value)).finish();
      assert.equal(type.decode(wire).brightnessLevel, percentage / 10);
      assert.deepEqual(flow.raw.DEVICE_TEST.value.floodlight_settings, original);
    });
  }

  for (let [key, trait, field, type, prefix, mask, modes] of [
    [
      'video_rotation',
      'rotate_image_settings',
      'rotateImageDegrees',
      'RotateImageSettingsTrait',
      'ROTATE_IMAGE_DEGREES_',
      'rotate_image_degrees',
      [0, 180],
    ],
    [
      'night_vision_mode',
      'night_vision_settings',
      'nightVisionMode',
      'NightVisionSettingsTrait',
      'NIGHT_VISION_MODE_',
      'night_vision_mode',
      ['auto', 'on', 'off'],
    ],
    [
      'status_led_brightness',
      'status_led_settings',
      'statusLedBrightnessLevel',
      'StatusLEDSettingsTrait',
      'STATUS_LED_BRIGHTNESS_LEVEL_',
      'status_led_brightness_level',
      ['auto', 'low', 'high'],
    ],
  ]) {
    for (let mode of modes) {
      test('protobuf camera ' + key + ' writes mask only its field: ' + mode, async (context) => {
        let original = { [field]: prefix + (key === 'video_rotation' ? '0' : 'AUTO') };
        let flow = await platformHarness(context, { value: { [trait]: original } });
        flow.device.deviceData[key] = modes[0];
        await flow.device.set({ uuid: 'DEVICE_TEST', [key]: mode });
        assert.equal(flow.commands.length, 1);
        let [namespace, service, method, request] = flow.commands[0];
        assert.deepEqual([namespace, service, method], ['nestlabs.gateway.v1.', 'TraitBatchApi', 'BatchUpdateState']);
        let update = request.batchUpdateStateRequest[0];
        assert.equal(update.traitRequest.resourceId, 'DEVICE_TEST');
        assert.equal(update.traitRequest.traitLabel, trait);
        assert.equal(update.state.type_url, 'type.nestlabs.com/nest.trait.product.camera.' + type);
        assert.deepEqual(update.stateMask.paths, [mask]);
        assert.deepEqual(update.state.value, { [field]: prefix + String(mode).toUpperCase() });
        assert.deepEqual(flow.raw.DEVICE_TEST.value[trait], original);
        assert.equal(flow.device.deviceData[key], mode);
      });
    }

    test('protobuf ' + key + ' rejects invalid values and absent traits without writing', async (context) => {
      let flow = await platformHarness(context, { value: { [trait]: {} } });
      for (let value of [undefined, null, true, 1, 90, 270, '180', '0', 'AUTO', 'invalid', {}, []]) {
        await assert.rejects(flow.device.set({ uuid: 'DEVICE_TEST', [key]: value }), AggregateError);
      }
      await flow.send('DEVICE_OTHER', { fixture: {} });
      await assert.rejects(flow.connection.googleProtobufAPI.set('DEVICE_OTHER', { [key]: modes[1] }), AggregateError);
      assert.deepEqual(flow.commands, []);
    });

    test('rejected protobuf ' + key + ' write preserves state and a later attempt can succeed', async (context) => {
      let original = { [field]: prefix + (key === 'video_rotation' ? '0' : 'AUTO') };
      let flow = await platformHarness(context, { value: { [trait]: original } });
      flow.device.deviceData[key] = modes[0];
      let command = flow.connection.grpcTransport.command;
      flow.connection.grpcTransport.command = async () => ({
        status: 0,
        data: [{ traitOperations: [{ progress: 'COMPLETE', status: { code: 7 } }] }],
      });
      await assert.rejects(flow.device.set({ uuid: 'DEVICE_TEST', [key]: modes[1] }), AggregateError);
      assert.equal(flow.device.deviceData[key], modes[0]);
      assert.deepEqual(flow.raw.DEVICE_TEST.value[trait], original);
      flow.connection.grpcTransport.command = command;
      await flow.device.set({ uuid: 'DEVICE_TEST', [key]: modes[1] });
      assert.equal(flow.device.deviceData[key], modes[1]);
      assert.deepEqual(flow.raw.DEVICE_TEST.value[trait], original);
    });
  }

  for (let enabled of [true, false]) {
    test('protobuf Nightly Promise LED writes preserve brightness: ' + enabled, async (context) => {
      let original = { greenLedEnabled: enabled === false, greenLedBrightness: 'NIGHT_TIME_PROMISE_BRIGHTNESS_HIGH' };
      let flow = await platformHarness(context, { value: { night_time_promise_settings: original } });
      flow.device.deviceData.ntp_green_led_enable = enabled === false;
      await flow.device.set({ uuid: 'DEVICE_TEST', ntp_green_led_enable: enabled });
      assert.equal(flow.commands.length, 1);
      let [namespace, service, method, request] = flow.commands[0];
      assert.deepEqual([namespace, service, method], ['nestlabs.gateway.v1.', 'TraitBatchApi', 'BatchUpdateState']);
      let update = request.batchUpdateStateRequest[0];
      assert.equal(update.traitRequest.resourceId, 'DEVICE_TEST');
      assert.equal(update.traitRequest.traitLabel, 'night_time_promise_settings');
      assert.equal(update.state.type_url, 'type.nestlabs.com/nest.trait.product.protect.NightTimePromiseSettingsTrait');
      assert.deepEqual(update.stateMask.paths, ['green_led_enabled']);
      assert.deepEqual(update.state.value, { ...original, greenLedEnabled: enabled });
      assert.deepEqual(flow.raw.DEVICE_TEST.value.night_time_promise_settings, original);
      assert.equal(flow.device.deviceData.ntp_green_led_enable, enabled);
    });
  }

  test('protobuf Nightly Promise accepts a present empty trait and rejects unsupported devices or non-boolean values', async (context) => {
    let flow = await platformHarness(context, { value: { night_time_promise_settings: {} } });
    await flow.device.set({ uuid: 'DEVICE_TEST', ntp_green_led_enable: true });
    assert.equal(flow.commands[0][3].batchUpdateStateRequest[0].state.value.greenLedEnabled, true);
    await assert.rejects(flow.device.set({ uuid: 'DEVICE_TEST', ntp_green_led_enable: 1 }), AggregateError);
    await flow.send('DEVICE_OTHER', { fixture: {} });
    await assert.rejects(flow.connection.googleProtobufAPI.set('DEVICE_OTHER', { ntp_green_led_enable: false }), AggregateError);
    assert.equal(flow.commands.length, 1);
  });

  test('rejected protobuf Nightly Promise writes retain observed and local state', async (context) => {
    let original = { greenLedEnabled: true, greenLedBrightness: 'NIGHT_TIME_PROMISE_BRIGHTNESS_LOW' };
    let flow = await platformHarness(context, { value: { night_time_promise_settings: original } });
    flow.device.deviceData.ntp_green_led_enable = true;
    let writes = 0;
    flow.connection.grpcTransport.command = async () => {
      writes++;
      return { status: 0, data: [{ traitOperations: [{ progress: 'COMPLETE', status: { code: 7 } }] }] };
    };
    await assert.rejects(flow.device.set({ uuid: 'DEVICE_TEST', ntp_green_led_enable: false }), AggregateError);
    assert.equal(writes, 1);
    assert.equal(flow.device.deviceData.ntp_green_led_enable, true);
    assert.deepEqual(flow.raw.DEVICE_TEST.value.night_time_promise_settings, original);
  });

  for (let [values, label, resource, expected] of [
    [{ bolt_lock: true }, 'bolt_lock', 'DEVICE_TEST', { state: 'BOLT_STATE_EXTENDED' }],
    [{ bolt_lock: false }, 'bolt_lock', 'DEVICE_TEST', { state: 'BOLT_STATE_RETRACTED' }],
    [{ light_enabled: true }, 'on_off', 'SERVICE_LIGHT', { on: true }],
    [{ light_enabled: false }, 'on_off', 'SERVICE_LIGHT', { on: false }],
    [{ vacation_mode: true }, 'structure_mode', 'STRUCTURE_HOME', { structureMode: 'STRUCTURE_MODE_VACATION' }],
    [{ vacation_mode: false }, 'structure_mode', 'STRUCTURE_HOME', { structureMode: 'STRUCTURE_MODE_HOME' }],
  ]) {
    test('platform SET ' + JSON.stringify(values) + ' commands ' + resource, async (context) => {
      let flow = await platformHarness(context, { value: traits });
      await flow.device.set({ uuid: 'DEVICE_TEST', ...values });
      let request = flow.commands[0][3];
      assert.equal(flow.commands[0][2], 'SendCommand');
      assert.equal(request.resourceRequest.resourceId, resource);
      assert.equal(request.resourceCommands[0].traitLabel, label);
      assert.partialDeepStrictEqual(request.resourceCommands[0].command.value, expected);
    });
  }
  for (let enabled of [true, false]) {
    test('platform sensor selection routes to parent, selected=' + enabled, async (context) => {
      let flow = await platformHarness(context, { value: { device_identity: { serialNumber: 'SENSOR' } } });
      await flow.send('DEVICE_PARENT', {
        remote_comfort_sensing_settings: {
          retained: true,
          associatedRcsSensors: [{ deviceId: { resourceId: 'DEVICE_TEST' } }],
          activeRcsSelection: { activeRcsSensor: { resourceId: 'DEVICE_TEST' } },
        },
      });
      await flow.device.set({ uuid: 'DEVICE_TEST', active_sensor: enabled });
      let request = flow.commands[0][3].batchUpdateStateRequest[0];
      assert.equal(request.traitRequest.resourceId, 'DEVICE_PARENT');
      assert.deepEqual(
        request.state.value.activeRcsSelection,
        enabled === true
          ? { rcsSourceType: 'RCS_SOURCE_TYPE_SINGLE_SENSOR', activeRcsSensor: { resourceId: 'DEVICE_TEST' } }
          : { rcsSourceType: 'RCS_SOURCE_TYPE_BACKPLATE' },
      );
    });
  }

  for (let [heat, cool, key] of [
    [true, false, 'target_temperature', 22, 27],
    [false, true, 'target_temperature', 17, 22],
    [true, true, 'target_temperature_low', 22, 27],
    [true, true, 'target_temperature_high', 17, 22],
  ]) {
    test('direct Eco temperature SET rejects ' + key + ', heat=' + heat + ', cool=' + cool, async (context) => {
      let flow = await platformHarness(context, {
        value: {
          ...traits,
          eco_mode_state: { ecoMode: 'ECO_MODE_MANUAL_ECO' },
          eco_mode_settings: {
            ecoTemperatureHeat: { enabled: heat, value: { value: 17 } },
            ecoTemperatureCool: { enabled: cool, value: { value: 27 } },
          },
        },
      });
      let before = structuredClone(flow.raw.DEVICE_TEST.value);
      await assert.rejects(
        flow.device.set({ uuid: 'DEVICE_TEST', [key]: 22 }),
        (error) => error instanceof AggregateError && error.errors[0].code === 'ERR_ECO_TEMPERATURE_READ_ONLY',
      );
      assert.deepEqual(flow.commands, []);
      assert.deepEqual(flow.raw.DEVICE_TEST.value, before);
      await flow.send('DEVICE_TEST', { eco_mode_state: { ecoMode: 'ECO_MODE_INACTIVE' } });
      await flow.device.set({ uuid: 'DEVICE_TEST', [key]: 22 });
      assert.equal(flow.commands[0][3].batchUpdateStateRequest[0].traitRequest.traitLabel, 'target_temperature_settings');
    });
  }
  for (let [values, label, seconds] of [
    [{ fan_state: true, fan_duration: 60, fan_timer_speed: 3 }, 'fan_control_settings', 60],
    [{ hot_water_boost_active: { state: true, time: 120 } }, 'hot_water_settings', 120],
    [{ hot_water_boost_active: { state: true } }, 'hot_water_settings', 1800],
  ]) {
    test('timed command derives protobuf time consistently: ' + JSON.stringify(values), async (context) => {
      context.mock.timers.enable({ apis: ['Date'], now: 100123 });
      let flow = await platformHarness(context, { value: traits });
      await flow.device.set({ uuid: 'DEVICE_TEST', ...values });
      let update = flow.commands[0][3].batchUpdateStateRequest[0];
      assert.equal(update.traitRequest.traitLabel, label);
      let timestamp = update.state.value.timerEnd ?? update.state.value.boostTimerEnd;
      assert.deepEqual(timestamp, { seconds: 100 + seconds, nanos: 123000000 });
    });
  }
  for (let value of [undefined, null, true, false, 0, 1, 'unknown', 'ECO_MODE_MANUAL_ECO', 'INVALID', '__proto__', 'constructor']) {
    test('Eco command rejects unsupported mode: ' + value, async (context) => {
      let flow = await platformHarness(context, { value: traits });
      await assert.rejects(flow.device.set({ uuid: 'DEVICE_TEST', eco_mode: value }), AggregateError);
      assert.deepEqual(flow.commands, []);
    });
  }
  for (let ecoMode of [undefined, null, 'ECO_MODE_UNSPECIFIED', 'ECO_MODE_UNKNOWN']) {
    test('Eco command can request a valid mode before recognised Observe state: ' + ecoMode, async (context) => {
      let flow = await platformHarness(context, { value: { eco_mode_state: { ecoMode } } });
      await flow.device.set({ uuid: 'DEVICE_TEST', eco_mode: 'manual' });
      assert.equal(flow.commands.length, 1);
      assert.equal(flow.commands[0][3].resourceCommands[0].command.value.ecoMode, 'ECO_MODE_MANUAL_ECO');
      assert.equal(flow.raw.DEVICE_TEST.value.eco_mode_state.ecoMode, ecoMode, 'SET leaves the raw Observe cache unchanged');
    });
  }

  for (let key of [
    'hvac_mode',
    'temperature_scale',
    'temperature_lock',
    'streaming_enabled',
    'audio_enabled',
    'light_enabled',
    'bolt_lock',
    'vacation_mode',
    'humidifier_enabled',
    'dehumidifier_enabled',
    'active_sensor',
  ]) {
    test('unsupported value cannot silently succeed for ' + key, async (context) => {
      let flow = await platformHarness(context, { value: traits });
      await assert.rejects(flow.device.set({ uuid: 'DEVICE_TEST', [key]: 'invalid' }), AggregateError);
      assert.deepEqual(flow.commands, []);
    });
  }
  for (let key of [
    'target_temperature',
    'target_temperature_low',
    'target_temperature_high',
    'fan_timer_speed',
    'light_brightness',
    'hot_water_temperature',
    'auto_relock_duration',
    'target_humidity_humidifier',
    'target_humidity_dehumidifier',
  ]) {
    for (let value of [null, true, '', ' ', [], {}, Infinity, 'invalid']) {
      test('numeric SET rejects nonnumeric input for ' + key + ': ' + inspect(value), async (context) => {
        let flow = await platformHarness(context, { value: traits });
        await assert.rejects(flow.device.set({ uuid: 'DEVICE_TEST', [key]: value }), AggregateError);
        assert.deepEqual(flow.commands, []);
      });
    }
  }
  for (let [values, raw] of [
    [{ softwareVersion: 'changed' }, traits],
    [{ statusled_brightness: 1 }, traits],
    [{ irled_enabled: true }, traits],
    [{ active_sensor: true }, traits],
    [{ light_enabled: true }, { ...traits, related_resources: {} }],
    [{ vacation_mode: true }, { ...traits, device_info: {} }],
    [{ hot_water_boost_active: { state: true } }, { ...traits, hvac_equipment_capabilities: {} }],
    [{ hot_water_temperature: 60 }, { ...traits, hvac_equipment_capabilities: {} }],
    [{ humidifier_enabled: true }, { ...traits, hvac_equipment_capabilities: {} }],
    [{ dehumidifier_enabled: true }, { ...traits, hvac_equipment_capabilities: {} }],
    [{ target_humidity_humidifier: 50 }, { ...traits, hvac_equipment_capabilities: {} }],
    [{ target_humidity_dehumidifier: 50 }, { ...traits, hvac_equipment_capabilities: {} }],
  ]) {
    test('unavailable setting rejects without a command: ' + JSON.stringify(values), async (context) => {
      let flow = await platformHarness(context, { value: raw });
      let before = structuredClone(flow.device.deviceData);
      await assert.rejects(flow.device.set({ uuid: 'DEVICE_TEST', ...values }), AggregateError);
      assert.deepEqual(flow.commands, []);
      assert.deepEqual(flow.device.deviceData, before);
    });
  }
  for (let values of [
    { fan_duration: 60 },
    { fan_state: true },
    { fan_state: true, fan_duration: null },
    { fan_duration: -1, fan_state: true },
    { fan_state: true, fan_duration: 60, fan_timer_speed: 'invalid' },
    { fan_timer_speed: 4, fan_duration: 60, fan_state: true },
    { fan_timer_speed: 1.5 },
    { light_brightness: 101 },
    { auto_relock_duration: -1 },
    { humidifier_state: true },
    { dehumidifier_state: false },
    { target_humidity_humidifier: 101 },
    { target_humidity_dehumidifier: -1 },
    { hot_water_boost_active: null },
    { hot_water_boost_active: {} },
    { hot_water_boost_active: { state: 'on' } },
    { hot_water_boost_active: { state: true, time: 'invalid' } },
    { hot_water_boost_active: { state: true, time: -1 } },
  ]) {
    test('invalid compound or out-of-range SET rejects: ' + JSON.stringify(values), async (context) => {
      let flow = await platformHarness(context, { value: traits });
      await assert.rejects(flow.device.set({ uuid: 'DEVICE_TEST', ...values }), AggregateError);
      assert.deepEqual(flow.commands, []);
    });
  }
  for (let values of [
    { fan_duration: 60, fan_timer_speed: 3, fan_state: true },
    { fan_timer_speed: 3, fan_state: true, fan_duration: 60 },
    { fan_state: true, fan_duration: '60', fan_timer_speed: '3' },
  ]) {
    test('fan companion fields remain valid in any order: ' + JSON.stringify(values), async (context) => {
      context.mock.timers.enable({ apis: ['Date'], now: 100000 });
      let flow = await platformHarness(context, { value: traits });
      await flow.device.set({ uuid: 'DEVICE_TEST', ...values });
      assert.equal(flow.commands.length, 1);
      let state = flow.commands[0][3].batchUpdateStateRequest[0].state.value;
      assert.equal(state.timerEnd.seconds, 160);
      assert.equal(state.timerSpeed, 'FAN_SPEED_SETTING_STAGE3');
    });
  }

  test('a rejected field prevents local SET commit while other valid fields are still attempted', async (context) => {
    let flow = await platformHarness(context, { value: traits });
    flow.device.deviceData.hvac_mode = 'heat';
    flow.device.deviceData.temperature_scale = 'C';
    await assert.rejects(flow.device.set({ uuid: 'DEVICE_TEST', hvac_mode: 'invalid', temperature_scale: 'F' }), AggregateError);
    assert.equal(flow.commands.length, 1);
    assert.equal(flow.device.deviceData.hvac_mode, 'heat');
    assert.equal(flow.device.deviceData.temperature_scale, 'C');
  });

  for (let [key, state] of [
    ['target_temperature_high', { target_temperature_settings: { targetTemperature: { setpointType: 'SET_POINT_TYPE_HEAT' } } }],
    ['target_temperature_low', { target_temperature_settings: { targetTemperature: { setpointType: 'SET_POINT_TYPE_COOL' } } }],
    ['target_temperature', { target_temperature_settings: { targetTemperature: { setpointType: 'SET_POINT_TYPE_UNSPECIFIED' } } }],
    [
      'target_temperature_high',
      { eco_mode_state: { ecoMode: 'ECO_MODE_MANUAL_ECO' }, eco_mode_settings: { ecoTemperatureHeat: { enabled: true } } },
    ],
    [
      'target_temperature_low',
      { eco_mode_state: { ecoMode: 'ECO_MODE_MANUAL_ECO' }, eco_mode_settings: { ecoTemperatureCool: { enabled: true } } },
    ],
    [
      'target_temperature',
      {
        eco_mode_state: { ecoMode: 'ECO_MODE_MANUAL_ECO' },
        eco_mode_settings: { ecoTemperatureHeat: { enabled: true }, ecoTemperatureCool: { enabled: true } },
      },
    ],
  ]) {
    test('temperature SET rejects an unavailable target: ' + key + ' ' + JSON.stringify(state), async (context) => {
      let flow = await platformHarness(context, { value: { ...traits, ...state } });
      await assert.rejects(flow.device.set({ uuid: 'DEVICE_TEST', [key]: 22 }), AggregateError);
      assert.deepEqual(flow.commands, []);
    });
  }
  for (let [values, label, expected] of [
    [
      { target_temperature: '21.5' },
      'target_temperature_settings',
      { targetTemperature: { heatingTarget: { value: 21.5 }, coolingTarget: { value: 21.5 } } },
    ],
    [{ auto_relock_duration: '120' }, 'bolt_lock_settings', { autoRelockDuration: { seconds: 120 } }],
    [{ hot_water_temperature: '60' }, 'hot_water_settings', { temperature: { value: 60 } }],
  ]) {
    test('valid numeric-string SET remains supported: ' + JSON.stringify(values), async (context) => {
      let flow = await platformHarness(context, { value: traits });
      await flow.device.set({ uuid: 'DEVICE_TEST', ...values });
      assert.equal(flow.commands.length, 1);
      let update = flow.commands[0][3].batchUpdateStateRequest[0];
      assert.equal(update.traitRequest.traitLabel, label);
      assert.partialDeepStrictEqual(update.state.value, expected);
    });
  }

  for (let source of [DATA_SOURCE.PROTOBUF, DATA_SOURCE.HOMEGRAPH]) {
    test('System dispatches GET and SET to the selected source: ' + source, async (context) => {
      let flow = await platformHarness(context);
      let protobuf = {
        get: context.mock.method(flow.connection.googleProtobufAPI, 'get', async () => 'protobuf-reading'),
        set: context.mock.method(flow.connection.googleProtobufAPI, 'set', async () => undefined),
      };
      let homegraph = {
        get: context.mock.fn(async () => 'homegraph-reading'),
        set: context.mock.fn(async () => undefined),
      };
      flow.connection.homegraphAPI = homegraph;
      flow.raw.DEVICE_TEST.source = source;
      let values = { uuid: 'DEVICE_TEST', target_temperature: 21 };
      await flow.device.set(values);
      assert.deepEqual(values, { uuid: 'DEVICE_TEST', target_temperature: 21 });
      let selected = source === DATA_SOURCE.PROTOBUF ? protobuf : homegraph;
      let other = source === DATA_SOURCE.PROTOBUF ? homegraph : protobuf;
      assert.deepEqual(selected.set.mock.calls[0].arguments, ['DEVICE_TEST', { target_temperature: 21 }]);
      let result = await flow.device.get({ uuid: 'DEVICE_TEST', sample: { selector: 1 }, second: true });
      assert.equal(result.sample, source === DATA_SOURCE.PROTOBUF ? 'protobuf-reading' : 'homegraph-reading');
      assert.deepEqual(
        selected.get.mock.calls.map((call) => call.arguments),
        [
          ['DEVICE_TEST', 'sample', { selector: 1 }],
          ['DEVICE_TEST', 'second', undefined],
        ],
      );
      assert.equal(other.get.mock.callCount(), 0);
      assert.equal(other.set.mock.callCount(), 0);
    });
  }

  test('System rejects unknown source operations instead of falling back to protobuf', async (context) => {
    let flow = await platformHarness(context);
    flow.raw.DEVICE_TEST.source = 'unknown';
    let get = context.mock.method(flow.connection.googleProtobufAPI, 'get', () => assert.fail('Unexpected protobuf fallback'));
    let set = context.mock.method(flow.connection.googleProtobufAPI, 'set', () => assert.fail('Unexpected protobuf fallback'));
    await assert.rejects(flow.device.set({ uuid: 'DEVICE_TEST', target_temperature: 21 }), /SET is not supported/);
    assert.deepEqual(await flow.device.get({ uuid: 'DEVICE_TEST', sample: true }), { uuid: 'DEVICE_TEST', sample: undefined });
    assert.equal(get.mock.callCount(), 0);
    assert.equal(set.mock.callCount(), 0);
    assert.equal(
      flow.logs.some((entry) => String(entry.at(-1)).includes('GET is not supported')),
      true,
    );
  });

  test('HomeGraph device requests cannot trigger account discovery or protobuf fallback', async (context) => {
    let flow = await platformHarness(context);
    flow.raw.DEVICE_TEST.source = DATA_SOURCE.HOMEGRAPH;
    flow.connection.homegraphAPI = new HomeGraphAPI();
    context.mock.method(flow.connection.homegraphAPI, 'connect', () => assert.fail('Device GET triggered discovery'));
    context.mock.method(flow.connection.googleProtobufAPI, 'get', () => assert.fail('Unexpected protobuf fallback'));
    context.mock.method(flow.connection.googleProtobufAPI, 'set', () => assert.fail('Unexpected protobuf fallback'));
    await assert.rejects(
      flow.device.set({ uuid: 'DEVICE_TEST', target_temperature: 21 }),
      /SET requires valid parameters and an authorised device account/,
    );
    assert.deepEqual(await flow.device.get({ uuid: 'DEVICE_TEST', sample: true }), { uuid: 'DEVICE_TEST', sample: undefined });
    assert.equal(
      flow.logs.some((entry) => String(entry.at(-1)).includes('HomeGraph device GET requires a discovered device')),
      true,
    );
  });

  for (let sameAccount of [true, false]) {
    test('related resource access stays within the accessory account: sameAccount=' + sameAccount, async (context) => {
      let flow = await platformHarness(context, { relatedResources: ['DEVICE_RELATED'] });
      let get = context.mock.method(flow.connection.googleProtobufAPI, 'get', async () => 'owned-reading');
      let set = context.mock.method(flow.connection.googleProtobufAPI, 'set', async () => undefined);
      let other = {
        get: context.mock.fn(() => assert.fail('Cross-account read')),
        set: context.mock.fn(() => assert.fail('Cross-account write')),
        disconnect() {},
      };
      flow.accounts.set('other-account', { authorised: true, googleProtobufAPI: other });
      await flow.sendBatch(
        {
          source: DATA_SOURCE.PROTOBUF,
          isCurrent: () => true,
          changes: [{ resourceId: 'DEVICE_RELATED', value: {}, fields: new Set(['fixture']) }],
        },
        sameAccount === true ? 'account' : 'other-account',
      );
      if (sameAccount === true) {
        await flow.device.set({ uuid: 'DEVICE_RELATED', target_temperature: 21 });
        assert.equal((await flow.device.get({ uuid: 'DEVICE_RELATED', sample: true })).sample, 'owned-reading');
        assert.equal(get.mock.callCount(), 1);
        assert.equal(set.mock.callCount(), 1);
      } else {
        await assert.rejects(flow.device.set({ uuid: 'DEVICE_RELATED', target_temperature: 21 }), /authorised device account/);
        assert.equal(await flow.device.get({ uuid: 'DEVICE_RELATED', sample: true }), undefined);
        assert.equal(get.mock.callCount(), 0);
        assert.equal(set.mock.callCount(), 0);
      }
      assert.equal(other.get.mock.callCount(), 0);
      assert.equal(other.set.mock.callCount(), 0);
    });
  }

  test('System camera_events GET reaches the HomeGraph timeline pipeline without protobuf fallback', async (context) => {
    let flow = await platformHarness(context);
    let now = Math.floor(Date.now() / 1000);
    let calls = [];
    context.mock.method(GrpcTransport.prototype, 'command', async (_prefix, _service, method) => {
      calls.push(method);
      let data = {};
      if (method === 'GetHomeGraph') {
        data = {
          homes: [
            {
              uuid: 'home',
              devices: [
                {
                  id: { googleUuid: 'DEVICE_TEST', thirdPartyId: { idType: 'nest-home-assistant-prod', id: 'camera' } },
                  type: 'action.devices.types.CAMERA',
                },
              ],
            },
          ],
        };
      }
      if (method === 'GetTraits') {
        data = { device: [{ uuid: { value: 'DEVICE_TEST' }, category: [] }] };
      }
      if (method === 'ListTimelinePeriods') {
        data = {
          periods: [
            {
              recorded: {
                session: {
                  sessionId: 's',
                  tracks: [
                    {
                      trackId: 't',
                      startTime: { seconds: now - 1 },
                      endTime: { seconds: now },
                      eventTypes: ['EVENT_TYPE_MOTION', 'EVENT_TYPE_DOORBELL'],
                    },
                  ],
                },
              },
            },
          ],
        };
      }
      return { status: 0, data: [data] };
    });
    let api = new HomeGraphAPI({ uuid: 'account', getAccessToken: () => 'fabricated-oauth', poll: false });
    context.after(() => api.disconnect());
    await api.connect();
    flow.connection.homegraphAPI = api;
    flow.raw.DEVICE_TEST.source = DATA_SOURCE.HOMEGRAPH;
    context.mock.method(flow.connection.googleProtobufAPI, 'get', () => assert.fail('Unexpected protobuf fallback'));
    let result = await flow.device.get({ uuid: 'DEVICE_TEST', camera_events: true });
    assert.deepEqual(result.camera_events, [
      {
        id: 't',
        playback_time: (now - 1) * 1000,
        start_time: (now - 1) * 1000,
        end_time: now * 1000,
        types: ['motion', 'doorbell'],
        zone_ids: [],
      },
    ]);
    assert.equal(calls.filter((method) => method === 'ListTimelinePeriods').length, 1);
  });

  // Command outcomes and committed state. This fixture supplies controlled cloud replies.
  async function setup(context, source, response, options = {}) {
    let id = options.id ?? 'DEVICE_TEST';
    let writes = [];
    let flow = await platformHarness(context, {
      source,
      id,
      value: options.value ?? { display_settings: {}, temperature_lock_settings: {} },
      fetch: async (...args) => {
        writes.push(args);
        let data = typeof response === 'function' ? await response(...args) : response;
        return { json: async () => data };
      },
      map: () => ({
        FIXTURE: {
          full: true,
          data: {
            serialNumber: 'FIXTURE',
            manufacturer: 'Nest',
            model: 'Fixture',
            softwareVersion: '1',
            description: 'SET fixture',
            nest_google_device_uuid: id,
            excluded: false,
            ...options.initial,
          },
        },
      }),
    });
    flow.connection.grpcTransport.command = async (...args) => {
      writes.push(args);
      return typeof response === 'function' ? response(...args) : response;
    };
    return { ...flow, id, writes };
  }

  for (let command of [false, true]) {
    for (let response of [
      { status: 14, data: [] },
      { status: 14, data: [{ traitOperations: [{ progress: 'COMPLETE' }] }] },
      { status: 0, data: [] },
      { status: 0, data: [{ traitOperations: [{ progress: 'PENDING' }] }] },
      { status: 0, data: [{ traitOperations: [{ progress: 'COMPLETE', status: { code: 7 } }] }] },
    ]) {
      test(
        'Google SET rejects unsuccessful ' + (command === true ? 'command' : 'update') + ': ' + JSON.stringify(response),
        async (context) => {
          let initial = command === true ? { bolt_lock: false } : { temperature_scale: 'C' };
          let requested = command === true ? { bolt_lock: true } : { temperature_scale: 'F' };
          let flow = await setup(context, DATA_SOURCE.PROTOBUF, response, { initial });
          await assert.rejects(flow.device.set({ uuid: flow.id, ...requested }), AggregateError);
          assert.equal(flow.writes.length, 1);
          for (let [key, value] of Object.entries(initial)) {
            assert.equal(flow.device.deviceData[key], value);
          }
        },
      );
    }
  }

  for (let kind of ['humidifier', 'dehumidifier']) {
    for (let reversed of [false, true]) {
      test('paired Google ' + kind + ' settings preserve both changes; reversed=' + reversed, async (context) => {
        let trait = kind + 'TargetHumidity';
        let flow = await setup(
          context,
          DATA_SOURCE.PROTOBUF,
          { status: 0, data: [{ traitOperations: [{ progress: 'COMPLETE' }] }] },
          {
            value: {
              hvac_equipment_capabilities: { [kind === 'humidifier' ? 'hasHumidifier' : 'hasDehumidifier']: true },
              humidity_control_settings: { [trait]: { enabled: false, value: 40 } },
            },
          },
        );
        let fields = [
          [kind + '_enabled', true],
          ['target_humidity_' + kind, 45],
        ];
        await flow.device.set({ uuid: flow.id, ...Object.fromEntries(reversed === true ? fields.reverse() : fields) });
        let sent = flow.writes.at(-1)[3].batchUpdateStateRequest[0].state.value;
        assert.deepEqual(sent[trait], { enabled: true, value: 45 });
        assert.deepEqual(flow.raw[flow.id].value.humidity_control_settings[trait], { enabled: false, value: 40 });
      });
    }
  }

  test('rejected Google trait changes do not leak into a later setting in the same request', async (context) => {
    let attempts = 0;
    let flow = await setup(
      context,
      DATA_SOURCE.PROTOBUF,
      () => ({
        status: attempts++ === 0 ? 14 : 0,
        data: [{ traitOperations: [{ progress: 'COMPLETE' }] }],
      }),
      {
        value: {
          hvac_equipment_capabilities: { hasHumidifier: true },
          humidity_control_settings: { humidifierTargetHumidity: { enabled: false, value: 40 } },
        },
      },
    );
    await assert.rejects(flow.device.set({ uuid: flow.id, humidifier_enabled: true, target_humidity_humidifier: 45 }), AggregateError);
    assert.equal(flow.writes.length, 2);
    assert.deepEqual(flow.writes.at(-1)[3].batchUpdateStateRequest[0].state.value.humidifierTargetHumidity, { enabled: false, value: 45 });
  });

  test('mixed Google outcomes attempt remaining fields and reject the whole local commit', async (context) => {
    let attempts = 0;
    let flow = await setup(
      context,
      DATA_SOURCE.PROTOBUF,
      () => ({
        status: attempts++ === 0 ? 14 : 0,
        data: [{ traitOperations: [{ progress: 'COMPLETE' }] }],
      }),
      { initial: { temperature_scale: 'C', temperature_lock: false } },
    );
    await assert.rejects(flow.device.set({ uuid: flow.id, temperature_scale: 'F', temperature_lock: true }), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 1);
      return true;
    });
    assert.equal(attempts, 2);
    assert.equal(flow.device.deviceData.temperature_scale, 'C');
    assert.equal(flow.device.deviceData.temperature_lock, false);
  });

  for (let code of [undefined, 0]) {
    test('successful Google SET commits and accepts omitted protobuf zero status: ' + code, async (context) => {
      let flow = await setup(
        context,
        DATA_SOURCE.PROTOBUF,
        {
          status: 0,
          data: [{ traitOperations: [{ progress: 'COMPLETE', status: { code } }] }],
        },
        { initial: { temperature_scale: 'C' } },
      );
      await flow.device.set({ uuid: flow.id, temperature_scale: 'F' });
      assert.equal(flow.device.deviceData.temperature_scale, 'F');
    });
  }

  for (let reason of ['missing resource', 'missing connection', 'unauthorised connection', 'missing transport']) {
    test('unavailable connection or transport rejects SET: ' + reason, async (context) => {
      let flow = await setup(context, DATA_SOURCE.PROTOBUF, {});
      if (reason === 'missing resource') {
        await flow.sendBatch({
          source: DATA_SOURCE.PROTOBUF,
          isCurrent: () => true,
          changes: [{ resourceId: flow.id, remove: true, notify: false }],
        });
      } else if (reason === 'missing connection') {
        flow.accounts.delete('account');
      } else if (reason === 'unauthorised connection') {
        flow.connection.authorised = false;
      } else {
        flow.connection.googleProtobufAPI.disconnect();
      }
      await assert.rejects(flow.device.set({ uuid: flow.id, temperature_scale: 'F' }));
      assert.equal(flow.writes.length, 0);
    });
  }

  test('System removes HomeKit routing before ' + DATA_SOURCE.PROTOBUF + ' SET without mutating the request', async (context) => {
    let flow = await setup(context, DATA_SOURCE.PROTOBUF, {});
    let api = flow.connection.googleProtobufAPI;
    let send = context.mock.method(api, 'set', async () => undefined);
    let values = { uuid: flow.id, temperature_scale: 'F' };
    await flow.device.set(values);
    assert.deepEqual(send.mock.calls[0].arguments, [flow.id, { temperature_scale: 'F' }]);
    assert.deepEqual(values, { uuid: flow.id, temperature_scale: 'F' });
  });

  for (let failedStage of [0, 1]) {
    test('compound thermostat write stops dependent fields after failure: ' + DATA_SOURCE.PROTOBUF + '/' + failedStage, async (context) => {
      let attempt = 0;
      let id = 'DEVICE_TEST';
      let value = {
        eco_mode_state: { ecoMode: 'ECO_MODE_MANUAL_ECO' },
        display_settings: {},
        target_temperature_settings: {
          enabled: { value: true },
          targetTemperature: { setpointType: 'SET_POINT_TYPE_HEAT', heatingTarget: { value: 19 }, coolingTarget: { value: 25 } },
        },
      };
      let flow = await setup(
        context,
        DATA_SOURCE.PROTOBUF,
        () => {
          let failed = attempt++ === failedStage;
          return {
            status: failed === true ? 4 : 0,
            data: [{ traitOperations: [{ progress: 'COMPLETE', status: { code: 0 } }] }],
          };
        },
        { id, value },
      );

      // Property order must not send mode before Eco Off. Independent display
      // units still get their existing partial-success attempt after a failure.
      await assert.rejects(
        flow.device.set({
          uuid: id,
          hvac_mode: 'cool',
          target_temperature_high: 26,
          eco_mode: 'off',
          temperature_scale: 'F',
        }),
        AggregateError,
      );
      assert.equal(flow.writes.length, failedStage === 0 ? 2 : 3);

      assert.equal(flow.writes[0][2], 'SendCommand');
      assert.equal(flow.writes[0][3].resourceCommands[0].traitLabel, 'eco_mode_state');
      assert.equal(flow.writes.at(-1)[3].batchUpdateStateRequest[0].traitRequest.traitLabel, 'display_settings');
    });
  }
}

// system queries fixtures and contracts.
{
  // Follow real GET dispatch to weather, camera history and snapshot request paths with deterministic cloud responses.

  const SNAPSHOT_URL = 'https://nest-camera-media.googleapis.com/download/thumbnails/fixture/account/devices/DEVICE_TEST/id/';

  for (let failure of ['HTTP', 'transport', 'unknown code']) {
    test('protobuf snapshot withholds signed URLs and remote errors: ' + failure, async (context) => {
      let secret = 'fixture-private-snapshot-value';
      let flow = await platformHarness(context, {
        value: {
          device_info: { typeName: 'google.resource.SpencerResource' },
          upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'capture?signature=' + secret },
        },
        // Exercise the real HTTP error wrapper as well as the API logging boundary.
        fetch: (method, url, options) =>
          fetchWrapper(method, url, options, undefined, {
            fetch: async () => {
              if (failure === 'HTTP') {
                return new Response(secret, { status: 403, statusText: secret });
              }
              throw Object.assign(new Error(secret), { code: failure === 'transport' ? 'ECONNRESET' : secret });
            },
            delay: async () => {},
          }),
      });
      flow.connection.grpcTransport.command = async () => ({ status: 14 });
      assert.equal((await flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true })).camera_snapshot, undefined);
      assert.equal(JSON.stringify(flow.logs).includes(secret), false);
      let diagnostic = flow.logs.find((entry) => entry[1].includes('Snapshot fetch failed'));
      assert.equal(diagnostic.at(-1), failure === 'HTTP' ? 403 : 'unavailable');
    });
  }

  for (let failure of ['AbortError', 'TimeoutError', 'ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT']) {
    test('protobuf snapshot suppresses expected cancellation or timeout: ' + failure, async (context) => {
      let flow = await platformHarness(context, {
        value: {
          device_info: { typeName: 'google.resource.SpencerResource' },
          upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'capture' },
        },
        fetch: async () => {
          throw Object.assign(new Error('fixture-private-timeout'), { name: failure, cause: { code: failure } });
        },
      });
      flow.connection.grpcTransport.command = async () => ({ status: 14 });
      assert.equal((await flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true })).camera_snapshot, undefined);
      assert.equal(JSON.stringify(flow.logs).includes('Snapshot fetch failed'), false);
      assert.equal(JSON.stringify(flow.logs).includes('fixture-private-timeout'), false);
    });
  }

  for (let source of [DATA_SOURCE.PROTOBUF, DATA_SOURCE.HOMEGRAPH]) {
    test('query failure logs the native device ID for ' + source, async (context) => {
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
      let nativeId = source === DATA_SOURCE.HOMEGRAPH ? 'camera-fixture' : 'DEVICE_TEST';
      let routingId = getResourceKey('account', source, nativeId);
      selected = source === DATA_SOURCE.HOMEGRAPH ? routingId : nativeId;
      await flow.sendBatch({
        source,
        isCurrent: () => true,
        changes: [{ resourceId: nativeId, value: { fixture: {} }, fields: new Set(['fixture']) }],
      });
      let reject = async () => {
        throw new Error('Fixture query failure');
      };
      if (source === DATA_SOURCE.HOMEGRAPH) {
        flow.connection.homegraphAPI = { get: reject };
      } else {
        context.mock.method(flow.connection.googleProtobufAPI, 'get', reject);
      }
      await flow.device.get({ uuid: routingId, camera_events: true });
      assert.deepEqual(flow.logs.at(-1).slice(2), ['Camera events', nativeId, 'Fixture query failure']);
    });
  }

  let weather = {
    now: {
      current_temperature: 21.2,
      current_humidity: 45,
      conditions: 'Sunny',
      wind_direction: 'N',
      current_wind: 12,
      sunrise: 100,
      sunset: 200,
    },
    forecast: { daily: [{ conditions: 'Cloudy' }] },
    display_city: 'Fixture City',
  };

  test(
    'platform routes weather query parameters for ' + DATA_SOURCE.PROTOBUF + ' resources through the protobuf client',
    async (context) => {
      let id = 'STRUCTURE_HOME';
      let flow = await platformHarness(context, {
        source: DATA_SOURCE.PROTOBUF,
        id,
        value: { fixture: {} },
        fetch: async () => ({ json: async () => weather }),
      });
      let result = await flow.device.get({ uuid: id, location_weather: { location: { postal_code: '2000', country_code: 'AU' } } });
      assert.equal(result.location_weather.current_temperature, weather.now.current_temperature);
      assert.equal(result.location_weather.postal_code, '2000');
      assert.equal(new URL(flow.requests.at(-1)[1]).pathname, '/api/0.1/weather/forecast/2000,AU');
      assert.equal(flow.raw[id].value.weather, undefined, 'Query parameters must not change the committed resource');
    },
  );

  for (let [label, response, expected] of [
    [
      'complete',
      weather,
      { current_temperature: 21.2, current_humidity: 45, condition: 'Sunny', station: 'Fixture City', forecast: 'Cloudy' },
    ],
    ['API error', { error: 'Unavailable' }, undefined],
    ['missing fields', { now: {} }, undefined],
  ]) {
    test('platform weather GET: ' + label, async (context) => {
      let flow = await platformHarness(context, {
        value: { weather: { postal_code: '2000', country_code: 'AU' } },
        fetch: async () => ({ json: async () => response }),
      });
      let result = await flow.device.get({ uuid: 'DEVICE_TEST', location_weather: true });
      if (expected === undefined) {
        assert.equal(result.location_weather, undefined);
      } else {
        assert.partialDeepStrictEqual(result.location_weather, expected);
      }
      assert.equal(new URL(flow.requests.at(-1)[1]).pathname, '/api/0.1/weather/forecast/2000,AU');
    });
  }
  for (let [label, override] of [
    ['missing token', { token: '' }],
    ['unauthorised', { authorised: false }],
  ]) {
    test('weather GET skips unavailable account: ' + label, async (context) => {
      let flow = await platformHarness(context, { value: { weather: { postal_code: '2000', country_code: 'AU' } } });
      Object.assign(flow.connection, override);
      let before = flow.requests.length;
      assert.equal((await flow.device.get({ uuid: 'DEVICE_TEST', location_weather: true })).location_weather, undefined);
      assert.equal(flow.requests.length, before);
    });
  }
  for (let [label, response] of [
    ['deadline', { status: 4 }],
    ['request timeout', { code: 'REQUEST_TIMEOUT' }],
    ['no response', {}],
    ['incomplete', { data: [{ traitOperations: [{ progress: 'PENDING' }] }] }],
    ['complete without events', { data: [{ traitOperations: [{ progress: 'COMPLETE' }] }] }],
  ]) {
    test('Google camera history returns an empty list for ' + label, async (context) => {
      let flow = await platformHarness(context);
      flow.connection.grpcTransport.command = async () => response;
      assert.deepEqual((await flow.device.get({ uuid: 'DEVICE_TEST', camera_events: true })).camera_events, []);
    });
  }
  test('Google camera history normalises timestamps, zones and event enums and orders newest first', async (context) => {
    let flow = await platformHarness(context);
    flow.connection.grpcTransport.command = async () => ({
      data: [
        {
          traitOperations: [
            {
              progress: 'COMPLETE',
              event: {
                event: {
                  sessions: [
                    {
                      eventTracks: [
                        {
                          trackId: 'older',
                          startTime: { seconds: '10', nanos: '500000000' },
                          endTime: { seconds: '11', nanos: '0' },
                          zones: [{ zoneId: '2' }, { zoneId: '4' }, { colour: 'ACTIVITY_ZONE_COLOUR_BLUE' }],
                          eventType: ['EVENT_TYPE_PERSON', 'EVENT_TYPE_FUTURE_TYPE', 'OTHER', 99],
                        },
                        { trackId: 'newer', startTime: { seconds: '20', nanos: '0' }, endTime: { seconds: '21', nanos: '0' } },
                      ],
                    },
                  ],
                },
              },
            },
          ],
        },
      ],
    });
    let events = (await flow.device.get({ uuid: 'DEVICE_TEST', camera_events: true })).camera_events;
    assert.deepEqual(events, [
      { id: 'newer', start_time: 20000, playback_time: 20000, end_time: 21000, zone_ids: [], types: [] },
      { id: 'older', start_time: 10500, playback_time: 10500, end_time: 11000, zone_ids: [2, 4], types: ['person', 'future-type'] },
    ]);
  });

  for (let url of [
    SNAPSHOT_URL + 'capture?signature=fixture-signed-value',
    'https://nest-camera-media.googleapis.com/download/thumbnails/fixture/account/devices/DEVICE_TEST',
    'https://nexusapi-us1.camera.home.nest.com/resources/DEVICE_TEST/live_image',
    'https://nexusapi-eu1.camera.home.ft.nest.com/resources/DEVICE_TEST/live_image',
  ]) {
    test('protobuf snapshot accepts an owned image reference: ' + new URL(url).hostname + new URL(url).pathname, async (context) => {
      let image = Buffer.from([5, 6, 7]);
      let flow = await platformHarness(context, {
        value: {
          device_info: { typeName: 'google.resource.SpencerResource' },
          upload_live_image: { liveImageUrl: url },
        },
        fetch: async () => new Response(image),
      });
      flow.connection.grpcTransport.command = async () => ({ status: 14 });
      assert.deepEqual((await flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true })).camera_snapshot, image);
      assert.equal(flow.requests.length, 1);
      assert.equal(flow.requests[0][1], url);
      assert.equal(flow.requests[0][2].headers.Authorization, 'Basic fixture-token');
      assert.equal(flow.requests[0][2].redirect, 'error', 'redirects must not carry the snapshot request to another destination');
    });
  }

  for (let [label, url] of [
    ['HTTP', SNAPSHOT_URL.replace('https:', 'http:') + 'capture'],
    ['unrelated host', 'https://image.invalid/resources/DEVICE_TEST/live_image'],
    ['host suffix', 'https://nexusapi-us1.camera.home.nest.com.untrusted.invalid/resources/DEVICE_TEST/live_image'],
    ['username', SNAPSHOT_URL.replace('https://', 'https://fixture@') + 'capture'],
    ['password', SNAPSHOT_URL.replace('https://', 'https://fixture:secret@') + 'capture'],
    ['port', SNAPSHOT_URL.replace('.com/', '.com:8443/') + 'capture'],
    ['fragment', SNAPSHOT_URL + 'capture#fragment'],
    ['foreign media camera', SNAPSHOT_URL.replace('DEVICE_TEST', 'DEVICE_OTHER') + 'capture'],
    ['foreign legacy camera', 'https://nexusapi-us1.camera.home.nest.com/resources/DEVICE_OTHER/live_image'],
    ['encoded device ID', SNAPSHOT_URL.replace('DEVICE_TEST', 'DEVICE%5fTEST') + 'capture'],
    ['unexpected media path', 'https://nest-camera-media.googleapis.com/resources/DEVICE_TEST/live_image'],
    ['unexpected legacy path', 'https://nexusapi-us1.camera.home.nest.com/resources/DEVICE_TEST/other_image'],
    ['malformed URL', 'not a URL'],
    ['non-string URL', { private: 'fixture' }],
  ]) {
    test('protobuf snapshot rejects ' + label + ' before sending credentials', async (context) => {
      let flow = await platformHarness(context, {
        value: {
          device_info: { typeName: 'google.resource.SpencerResource' },
          upload_live_image: { liveImageUrl: url },
        },
        fetch: async () => assert.fail('Untrusted image destination reached HTTP'),
      });
      flow.connection.grpcTransport.command = async () => ({ status: 14 });
      assert.equal((await flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true })).camera_snapshot, undefined);
      assert.equal(flow.requests.length, 0);
      assert.equal(JSON.stringify(flow.logs).includes('Untrusted snapshot image reference'), true);
    });
  }

  for (let [label, url] of [
    ['cached URL', SNAPSHOT_URL + 'old.jpg'],
    ['no URL', ''],
  ]) {
    test('Google snapshot falls back to ' + label + ' after rejected refresh', async (context) => {
      let image = Buffer.from([5, 6, 7]);
      let flow = await platformHarness(context, {
        value: {
          device_info: { typeName: 'google.resource.SpencerResource' },
          upload_live_image: { liveImageUrl: url },
        },
        fetch: async () => new Response(image),
      });
      flow.connection.grpcTransport.command = async () => ({ status: 14 });
      let result = (await flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true })).camera_snapshot;
      assert.deepEqual(result, url === '' ? undefined : image);
    });
  }
  test('Google snapshot observes a fresh image, clears its waiter and fetches the new URL', async (context) => {
    let flow = await platformHarness(context, {
      value: {
        device_info: { typeName: 'google.resource.SpencerResource' },
        upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'old.jpg' },
      },
      fetch: async () => new Response(Buffer.from([9])),
    });
    let delivered = undefined;
    flow.connection.grpcTransport.command = async () => {
      delivered = flow.send('DEVICE_TEST', { upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'new.jpg' } });
      return { status: 0, data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: { status: 'STATUS_SUCCESSFUL' } } }] }] };
    };
    assert.deepEqual((await flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true })).camera_snapshot, Buffer.from([9]));
    await delivered;
    assert.equal(flow.requests.at(-1)[1], SNAPSHOT_URL + 'new.jpg');
  });
  for (let [label, status, recover, expectedUploads] of [
    ['recovers after HTTP 400', 400, true, 2],
    ['stops after a second HTTP 400', 400, false, 2],
    ['does not refresh after HTTP 403', 403, false, 1],
    ['does not refresh after HTTP 404', 404, false, 1],
  ]) {
    test('Google snapshot fresh-upload retry ' + label, async (context) => {
      let uploads = 0;
      let downloads = [];
      let image = Buffer.from([9]);
      let flow = await platformHarness(context, {
        value: { device_info: { typeName: 'google.resource.SpencerResource' } },
        fetch: async (method, url) => {
          downloads.push(url);
          if (recover === true && downloads.length === 2) {
            return new Response(image);
          }
          throw Object.assign(new Error('Fixture image URL failure'), { status });
        },
      });
      flow.connection.grpcTransport.command = async () => {
        uploads++;
        await flow.send('DEVICE_TEST', { upload_live_image: { liveImageUrl: SNAPSHOT_URL + uploads + '.jpg' } });
        return { data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: { status: 'STATUS_SUCCESSFUL' } } }] }] };
      };
      assert.deepEqual(
        (await flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true })).camera_snapshot,
        recover === true ? image : undefined,
      );
      assert.equal(uploads, expectedUploads);
      assert.deepEqual(
        downloads,
        Array.from({ length: expectedUploads }, (_, index) => SNAPSHOT_URL + (index + 1) + '.jpg'),
      );
    });
  }

  test('Google snapshot skips a fresh-upload retry when only download time remains', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
    let uploads = 0;
    let flow = await platformHarness(context, {
      value: { device_info: { typeName: 'google.resource.SpencerResource' } },
      fetch: async () => {
        // The failed first download has already consumed most of the request budget.
        context.mock.timers.tick(6000);
        throw Object.assign(new Error('Fixture expired image URL'), { status: 400 });
      },
    });
    let success = { data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: { status: 'STATUS_SUCCESSFUL' } } }] }] };
    flow.connection.grpcTransport.command = async () => {
      uploads++;
      await flow.send('DEVICE_TEST', { upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'first.jpg' } });
      return success;
    };
    let request = flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true });
    assert.equal((await request).camera_snapshot, undefined);
    assert.equal(uploads, 1);
  });

  test('snapshot command rejection cleans its waiter and GET degrades safely', async (context) => {
    let flow = await platformHarness(context, { value: { device_info: { typeName: 'google.resource.SpencerResource' } } });
    flow.connection.grpcTransport.command = async () => {
      throw new Error('Fixture command failure');
    };
    assert.equal((await flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true })).camera_snapshot, undefined);
    await flow.sendBatch({
      source: DATA_SOURCE.PROTOBUF,
      isCurrent: () => true,
      changes: [{ resourceId: 'DEVICE_TEST', remove: true, notify: false }],
    });
    assert.equal(await flow.device.get({ uuid: 'DEVICE_TEST', unknown: true }), undefined);
  });

  test('Google snapshot times out its Observe wait and fetches the previously available image', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
    let flow = await platformHarness(context, {
      value: {
        device_info: { typeName: 'google.resource.SpencerResource' },
        upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'cached.jpg' },
      },
      fetch: async () => new Response(Buffer.from([4])),
    });
    let started = Promise.withResolvers();
    flow.connection.grpcTransport.command = async () => {
      started.resolve();
      return { data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: { status: 'STATUS_SUCCESSFUL' } } }] }] };
    };
    let request = flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true });
    await started.promise;
    let replayed = flow.send('DEVICE_TEST', { upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'cached.jpg' } });
    await setImmediate();
    context.mock.timers.tick(3000);
    assert.deepEqual((await request).camera_snapshot, Buffer.from([4]));
    await replayed;
    assert.equal(
      flow.logs.some((args) => String(args[1]).includes('using the last available image')),
      false,
    );
  });

  test('Google snapshot shortens the Observe wait after a slow successful command', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
    let downloadedAt = undefined;
    let flow = await platformHarness(context, {
      value: {
        device_info: { typeName: 'google.resource.SpencerResource' },
        upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'cached.jpg' },
      },
      fetch: async () => {
        downloadedAt = Date.now();
        return new Response(Buffer.from([6]));
      },
    });
    let command = Promise.withResolvers();
    flow.connection.grpcTransport.command = () => command.promise;
    let request = flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true });
    await setImmediate();
    context.mock.timers.tick(3500);
    command.resolve({ data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: { status: 'STATUS_SUCCESSFUL' } } }] }] });
    await setImmediate();
    context.mock.timers.tick(499);
    assert.equal(downloadedAt, undefined);
    context.mock.timers.tick(1);
    assert.deepEqual((await request).camera_snapshot, Buffer.from([6]));
    assert.equal(downloadedAt, 104000);
  });

  test('Google snapshot reserves download time after the command timeout', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
    let flow = await platformHarness(context, {
      value: {
        device_info: { typeName: 'google.resource.SpencerResource' },
        upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'cached.jpg' },
      },
      fetch: async () => new Response(Buffer.from([7])),
    });
    let pending = Promise.withResolvers();
    let started = Promise.withResolvers();
    flow.connection.grpcTransport.command = (...args) => {
      assert.equal(args[4].timeout, 4000);
      started.resolve();
      return pending.promise;
    };
    let request = flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true });
    await started.promise;
    context.mock.timers.tick(4000);
    pending.resolve({ status: 4, code: 'REQUEST_TIMEOUT' });
    assert.deepEqual((await request).camera_snapshot, Buffer.from([7]));
  });

  test('overall snapshot timeout lets HomeKit continue when a cloud command never settles', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
    let flow = await platformHarness(context, {
      value: {
        device_info: { typeName: 'google.resource.SpencerResource' },
        upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'cached.jpg' },
      },
    });
    let pending = Promise.withResolvers();
    let started = Promise.withResolvers();
    flow.connection.grpcTransport.command = () => {
      started.resolve();
      return pending.promise;
    };
    let request = flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true });
    await started.promise;
    context.mock.timers.tick(7000);
    assert.equal((await request).camera_snapshot, undefined);
    let requests = flow.requests.length;
    // A late successful reply must not start another Observe wait or fetch a discarded image.
    pending.resolve({
      status: 0,
      data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: { status: 'STATUS_SUCCESSFUL' } } }] }],
    });
    await setImmediate();
    context.mock.timers.tick(3000);
    await setImmediate();
    assert.equal(flow.requests.length, requests);
  });

  test('snapshot expiry removes only its own waiter while an overlapping request completes', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
    let flow = await platformHarness(context, {
      value: { device_info: { typeName: 'google.resource.SpencerResource' } },
      fetch: async () => new Response(Buffer.from([8])),
    });
    let commands = [];
    flow.connection.grpcTransport.command = (...args) => {
      assert.equal(args[4].timeout, 4000);
      let command = Promise.withResolvers();
      commands.push(command);
      return command.promise;
    };
    // Exercise the account client directly: HomeKitDevice serialises GETs for one accessory.
    let first = flow.connection.googleProtobufAPI.get('DEVICE_TEST', 'camera_snapshot').catch(() => undefined);
    await setImmediate();
    context.mock.timers.tick(1000);
    let second = flow.connection.googleProtobufAPI.get('DEVICE_TEST', 'camera_snapshot');
    await setImmediate();
    context.mock.timers.tick(3000);
    commands[0].resolve({ status: 4, code: 'REQUEST_TIMEOUT' });
    assert.equal(await first, undefined);
    context.mock.timers.tick(500);
    await flow.send('DEVICE_TEST', { upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'fresh.jpg' } });
    let success = { status: 0, data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: { status: 'STATUS_SUCCESSFUL' } } }] }] };
    commands[1].resolve(success);
    assert.deepEqual(await second, Buffer.from([8]));
    let requests = flow.requests.length;
    commands[0].resolve(success);
    await setImmediate();
    assert.equal(flow.requests.length, requests);
  });

  test('overall snapshot deadline aborts an in-flight HTTP image fetch', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
    let started = Promise.withResolvers();
    let signal = undefined;
    let flow = await platformHarness(context, {
      value: {
        device_info: { typeName: 'google.resource.SpencerResource' },
        upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'cached.jpg' },
      },
      fetch: async (method, url, options) => {
        signal = options.signal;
        started.resolve();
        return await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      },
    });
    flow.connection.grpcTransport.command = async () => ({ status: 14 });
    let request = flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true });
    await started.promise;
    assert.equal(signal.aborted, false);
    context.mock.timers.tick(7000);
    assert.equal((await request).camera_snapshot, undefined);
    assert.equal(signal.aborted, true);
    await setImmediate();
    assert.equal(
      flow.logs.some((args) => String(args[1]).includes('did not provide a usable snapshot URL')),
      false,
    );
  });

  // Match the transport's decode().toJSON() boundary, which serialises int64 seconds as strings.
  let imageTrait = getProtoType(
    fileURLToPath(new URL('../src/protobuf/root.proto', import.meta.url)),
    'nest.trait.product.camera.UploadLiveImageTrait',
  );

  for (let [label, before, fresh] of [
    [
      'new timestamp at the same URL',
      { liveImageUrl: SNAPSHOT_URL + 'old.jpg', timestamp: { seconds: 100, nanos: 100 } },
      { liveImageUrl: SNAPSHOT_URL + 'old.jpg', timestamp: { seconds: 100, nanos: 101 } },
    ],
    [
      'new timestamp and URL',
      { liveImageUrl: SNAPSHOT_URL + 'old.jpg', timestamp: { seconds: 100, nanos: 100 } },
      { liveImageUrl: SNAPSHOT_URL + 'new.jpg', timestamp: { seconds: 101 } },
    ],
    [
      'new seconds across a digit boundary at the same URL',
      { liveImageUrl: SNAPSHOT_URL + 'old.jpg', timestamp: { seconds: 9 } },
      { liveImageUrl: SNAPSHOT_URL + 'old.jpg', timestamp: { seconds: 10 } },
    ],
    ['changed URL without timestamps', { liveImageUrl: SNAPSHOT_URL + 'old.jpg' }, { liveImageUrl: SNAPSHOT_URL + 'new.jpg' }],
  ]) {
    for (let decoded of [false, true]) {
      test('Google snapshot ignores stale Observe updates until ' + label + ', protobuf JSON=' + decoded, async (context) => {
        let encodeImage = (image) =>
          decoded === true ? imageTrait.decode(imageTrait.encode(imageTrait.fromObject(image)).finish()).toJSON() : image;
        let initial = encodeImage(before);
        if (decoded === true && initial.timestamp !== undefined) {
          assert.equal(typeof initial.timestamp.seconds, 'string');
        }
        context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
        let image = Buffer.from([8]);
        let flow = await platformHarness(context, {
          value: { device_info: { typeName: 'google.resource.SpencerResource' }, upload_live_image: initial },
          fetch: async () => new Response(image),
        });
        let started = Promise.withResolvers();
        flow.connection.grpcTransport.command = async () => {
          started.resolve();
          return { status: 0, data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: { status: 'STATUS_SUCCESSFUL' } } }] }] };
        };
        let request = flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true });
        await started.promise;
        let fetches = flow.requests.length;
        let delivered = [];
        let stale = [before, { liveImageUrl: '', timestamp: { seconds: 102 } }];
        if (before.timestamp !== undefined) {
          stale.push(
            { liveImageUrl: SNAPSHOT_URL + 'replayed.jpg', timestamp: before.timestamp },
            { liveImageUrl: SNAPSHOT_URL + 'older.jpg', timestamp: { seconds: Number(before.timestamp.seconds) - 1 } },
          );
        }
        for (let update of stale) {
          delivered.push(flow.send('DEVICE_TEST', { upload_live_image: encodeImage(update) }));
          await setImmediate();
          assert.equal(flow.requests.length, fetches, 'Do not fetch the cached image while a fresh update can still arrive');
        }
        delivered.push(flow.send('DEVICE_TEST', { upload_live_image: encodeImage(fresh) }));
        assert.deepEqual((await request).camera_snapshot, image);
        await Promise.all(delivered);
        assert.equal(flow.requests.at(-1)[1], fresh.liveImageUrl);
      });
    }
  }

  test('connection cleanup can release a snapshot freshness waiter without an image update', async (context) => {
    let image = Buffer.from([3]);
    let flow = await platformHarness(context, {
      value: {
        device_info: { typeName: 'google.resource.SpencerResource' },
        upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'cached.jpg', timestamp: { seconds: 100 } },
      },
      fetch: async () => new Response(image),
    });
    let started = Promise.withResolvers();
    flow.connection.grpcTransport.command = async () => {
      started.resolve();
      return { status: 0, data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: { status: 'STATUS_SUCCESSFUL' } } }] }] };
    };
    let request = flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true });
    await started.promise;
    flow.connection.googleProtobufAPI.disconnect();
    assert.deepEqual((await request).camera_snapshot, image);
  });

  test('Google snapshot fetches its accepted image even if a later cache update replays an old URL', async (context) => {
    let flow = await platformHarness(context, {
      value: {
        device_info: { typeName: 'google.resource.SpencerResource' },
        upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'old.jpg', timestamp: { seconds: 1 } },
      },
      fetch: async () => new Response(Buffer.from([9])),
    });
    flow.connection.grpcTransport.command = async () => {
      await flow.send('DEVICE_TEST', {
        upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'new.jpg', timestamp: { seconds: 2 } },
      });
      await flow.send('DEVICE_TEST', {
        upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'old.jpg', timestamp: { seconds: 1 } },
      });
      return { data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: { status: 'STATUS_SUCCESSFUL' } } }] }] };
    };
    assert.deepEqual((await flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true })).camera_snapshot, Buffer.from([9]));
    assert.equal(flow.requests.at(-1)[1], SNAPSHOT_URL + 'new.jpg');
  });

  test('protobuf source enriches its structure before publication and refreshes weather location', async (context) => {
    let location = { postalCode: { value: '2000' }, countryCode: { value: 'AU' } };
    let flow = await platformHarness(context, {
      id: 'STRUCTURE_HOME',
      value: { structure_location: location },
      fetch: async () => ({ json: async () => weather }),
    });
    assert.deepEqual(flow.raw.STRUCTURE_HOME.value.structure_location, location);
    assert.deepEqual(
      flow.connection.googleProtobufAPI.resources.get('STRUCTURE_HOME').value.weather,
      flow.raw.STRUCTURE_HOME.value.weather,
      'the source owns the enriched forecast',
    );
    assert.partialDeepStrictEqual(flow.raw.STRUCTURE_HOME.value.weather, {
      postal_code: '2000',
      country_code: 'AU',
      current_temperature: 21.2,
    });
    let forecasts = () => flow.requests.filter((request) => String(request[1]).includes('/weather/forecast/') === true);
    assert.equal(forecasts().length, 1);
    assert.equal(forecasts()[0][2].headers.Authorization, 'Basic fixture-token');
    await flow.send('STRUCTURE_HOME', { fixture: { unrelated: true } });
    assert.equal(forecasts().length, 1, 'unrelated traits do not request another forecast');
    await flow.send('STRUCTURE_HOME', {
      structure_location: { postalCode: { value: '3000' }, countryCode: { value: 'AU' } },
    });
    assert.equal(flow.raw.STRUCTURE_HOME.value.weather.postal_code, '3000');
    assert.equal(new URL(forecasts().at(-1)[1]).pathname, '/api/0.1/weather/forecast/3000,AU');
    let result = await flow.device.get({ uuid: 'STRUCTURE_HOME', location_weather: true });
    assert.equal(result.location_weather.postal_code, '3000');
  });

  for (let [label, id, location] of [
    ['missing postal code', 'STRUCTURE_HOME', { countryCode: { value: 'AU' } }],
    ['blank country code', 'STRUCTURE_HOME', { postalCode: { value: '2000' }, countryCode: { value: ' ' } }],
    ['device location', 'DEVICE_TEST', { postalCode: { value: '2000' }, countryCode: { value: 'AU' } }],
  ]) {
    test('System commits Google location without a weather request for ' + label, async (context) => {
      let flow = await platformHarness(context, { id, value: { structure_location: location } });
      assert.deepEqual(flow.raw[id].value.structure_location, location);
      assert.equal(flow.raw[id].value.weather, undefined);
      assert.equal(
        flow.requests.some((request) => String(request[1]).includes('/weather/forecast/') === true),
        false,
      );
    });
  }

  test('a retired Observe batch cannot commit location or weather after its REST query completes', async (context) => {
    let pending = Promise.withResolvers();
    let flow = await platformHarness(context, {
      id: 'STRUCTURE_HOME',
      value: { fixture: { current: true } },
      fetch: () => pending.promise,
    });
    let update = flow.send('STRUCTURE_HOME', {
      structure_location: { postalCode: { value: '2000' }, countryCode: { value: 'AU' } },
    });
    await setImmediate();
    assert.equal(
      flow.requests.some((request) => String(request[1]).includes('/weather/forecast/') === true),
      true,
    );
    flow.connection.googleProtobufAPI.disconnect();
    pending.resolve({ json: async () => weather });
    await update;
    assert.deepEqual(flow.raw.STRUCTURE_HOME.value, { fixture: { current: true } });
  });

  test('Google camera event types use Nest-compatible kebab-case names', async (context) => {
    let flow = await platformHarness(context);
    flow.connection.grpcTransport.command = async () => ({
      status: 0,
      data: [
        {
          traitOperations: [
            {
              progress: 'COMPLETE',
              event: {
                event: {
                  sessions: [
                    {
                      eventTracks: [
                        {
                          startTime: { seconds: 100, nanos: 0 },
                          endTime: { seconds: 101, nanos: 0 },
                          trackId: 'event-id',
                          eventType: [
                            'EVENT_TYPE_MOTION',
                            'EVENT_TYPE_FACE_UNFAMILIAR',
                            'EVENT_TYPE_PERSON_TALKING',
                            'EVENT_TYPE_DOG_BARKING',
                            'EVENT_TYPE_MOVING_VEHICLE',
                            'EVENT_TYPE_PACKAGE_DELIVERED',
                            'EVENT_TYPE_PACKAGE_RETRIEVED',
                            'EVENT_TYPE_PACKAGE_IN_TRANSIT',
                            'EVENT_TYPE_FUTURE_EVENT_TYPE',
                            'NOT_AN_EVENT',
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            },
          ],
        },
      ],
    });
    let events = (await flow.device.get({ uuid: 'DEVICE_TEST', camera_events: true })).camera_events;
    assert.deepEqual(events[0].types, [
      'motion',
      'unfamiliar-face',
      'person-talking',
      'dog-barking',
      'vehicle',
      'package-delivered',
      'package-retrieved',
      'package-in-transit',
      'future-event-type',
    ]);
  });

  test(
    'platform quietly skips unavailable-account queries and resumes polling after recovery: ' + DATA_SOURCE.PROTOBUF,
    async (context) => {
      let id = 'DEVICE_TEST';
      let flow = await platformHarness(context, {
        source: DATA_SOURCE.PROTOBUF,
        id,
        fetch: async () => ({ json: async () => [] }),
      });
      let googleGet = context.mock.method(flow.connection.googleProtobufAPI, 'get');
      let requests = flow.requests.length;
      let commands = flow.commands.length;
      let logs = flow.logs.length;
      flow.connection.authorised = false;
      for (let poll = 0; poll < 3; poll++) {
        let result = await flow.device.get({ uuid: id, camera_events: true, camera_snapshot: true, location_weather: true });
        assert.deepEqual(result, { uuid: id, camera_events: undefined, camera_snapshot: undefined, location_weather: undefined });
      }
      assert.equal(googleGet.mock.calls.length, 0);
      assert.equal(flow.requests.length, requests);
      assert.equal(flow.commands.length, commands);
      assert.equal(flow.logs.length, logs);

      flow.connection.authorised = true;
      assert.deepEqual((await flow.device.get({ uuid: id, camera_events: true })).camera_events, []);
      let selectedGet = googleGet;
      assert.equal(selectedGet.mock.calls.length, 1, 'The next poll must resume without recreating the accessory or API');
      assert.equal(flow.registered.length, 1);
      selectedGet.mock.mockImplementation(async () => {
        throw new Error('Unexpected query failure');
      });
      assert.equal((await flow.device.get({ uuid: id, camera_events: true })).camera_events, undefined);
      assert.equal(flow.logs.at(-1).at(-1), 'Unexpected query failure', 'Unexpected authorised failures must remain visible');
    },
  );

  for (let declared of [true, false]) {
    test('protobuf snapshot rejects oversized image bytes: declared=' + declared, async (context) => {
      let cancelled = false;
      let chunks = declared === true ? [] : [new Uint8Array(8 * 1024 * 1024), new Uint8Array([1])];
      let body = new ReadableStream({
        pull(controller) {
          if (chunks.length > 0) {
            controller.enqueue(chunks.shift());
          }
        },
        cancel() {
          cancelled = true;
        },
      });
      let flow = await platformHarness(context, {
        value: {
          device_info: { typeName: 'google.resource.SpencerResource' },
          upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'cached.jpg' },
        },
        // Exercise the shared byte limit rather than replacing fetchWrapper itself.
        fetch: (method, url, options, data) =>
          fetchWrapper(method, url, options, data, {
            fetch: async () => new Response(body, { headers: { 'content-length': declared === true ? '8388609' : '1' } }),
          }),
      });
      flow.connection.grpcTransport.command = async () => ({ status: 14 });
      assert.equal((await flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true })).camera_snapshot, undefined);
      assert.equal(cancelled, true);
      assert.equal(flow.requests.length, 1);
      assert.equal(
        flow.logs.some((args) => args.some((value) => String(value).includes('Snapshot exceeds image size limit'))),
        true,
      );
    });
  }

  test('oversized HTTP 400 snapshot errors cancel the body without requesting another upload', async (context) => {
    let cancelled = false;
    let uploads = 0;
    let chunks = [new Uint8Array(8 * 1024 * 1024), Buffer.from('fixture-private-error')];
    let flow = await platformHarness(context, {
      value: {
        device_info: { typeName: 'google.resource.SpencerResource' },
        upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'cached.jpg' },
      },
      fetch: (method, url, options, data) =>
        fetchWrapper(method, url, options, data, {
          fetch: async () =>
            new Response(
              new ReadableStream({
                pull(controller) {
                  if (chunks.length > 0) {
                    controller.enqueue(chunks.shift());
                  }
                },
                cancel() {
                  cancelled = true;
                },
              }),
              { status: 400 },
            ),
        }),
    });
    flow.connection.grpcTransport.command = async () => {
      uploads++;
      return { status: 14 };
    };
    assert.equal((await flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true })).camera_snapshot, undefined);
    await setImmediate();
    assert.equal(cancelled, true);
    assert.equal(uploads, 1);
    assert.equal(flow.requests.length, 1);
    assert.equal(JSON.stringify(flow.logs).includes('fixture-private-error'), false);
    assert.equal(JSON.stringify(flow.logs).includes('Snapshot exceeds image size limit'), true);
  });

  for (let size of [0, 8 * 1024 * 1024]) {
    test('protobuf snapshot handles the size boundary: bytes=' + size, async (context) => {
      let flow = await platformHarness(context, {
        value: {
          device_info: { typeName: 'google.resource.SpencerResource' },
          upload_live_image: { liveImageUrl: SNAPSHOT_URL + 'cached.jpg' },
        },
        fetch: async () => new Response(Buffer.alloc(size)),
      });
      flow.connection.grpcTransport.command = async () => ({ status: 14 });
      let image = (await flow.device.get({ uuid: 'DEVICE_TEST', camera_snapshot: true })).camera_snapshot;
      assert.equal(size === 0 ? image : image.length, size === 0 ? undefined : size);
    });
  }
}
