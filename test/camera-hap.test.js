// Exercise camera-family setup, characteristic controls, upstream state and removal with real HAP controllers.
// Protocol transports and FFmpeg probes are isolated; source lifecycle and Streamer remain real.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import childProcess from 'node:child_process';
import { readFile } from 'node:fs/promises';
import hap from './helpers/homebridge-hap.js';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import HomeKitDevice from '../src/HomeKitDevice/HomeKitDevice.js';
import HomeKitHistory from '../src/HomeKitHistory/HomeKitHistory.js';
import FFmpeg from '../src/plugins/camera/ffmpeg.js';
import { DATA_SOURCE, DEVICE_TYPE, TIMERS } from '../src/consts.js';
import { processConfig } from '../src/config.js';
import { importSource } from './helpers/import-source.js';

let C = hap.Characteristic;
let indicatorUsesEnum = new C.CameraOperatingModeIndicator().props.format === hap.Formats.UINT8;
let transport =
  'data:text/javascript,' +
  encodeURIComponent(
    'import StreamTransport from ' +
      JSON.stringify(new URL('../src/plugins/camera/streamtransport.js', import.meta.url).href) +
      ';' +
      'export default class extends StreamTransport {' +
      'async doOpen() { this.setState(StreamTransport.STATE.READY); }' +
      'async doClose() { this.setState(StreamTransport.STATE.CLOSED); } }',
  );
let location = new URL('../src/plugins/camera.js', import.meta.url);
let source = (await readFile(location, 'utf8')).replace(
  /from '(\.\/camera\/(?:webrtc|nexustalk)\.js)'/g,
  () => 'from ' + JSON.stringify(transport),
);
let cameraModule = await importSource(location, source);
let classes = { camera: cameraModule.default };
for (let name of ['doorbell', 'floodlight']) {
  classes[name] = (await importSource(new URL('../src/plugins/' + name + '.js', import.meta.url))).default;
}
HomeKitDevice.PLUGIN_NAME = 'camera-hap-test';
let serial = 0;
async function setup(context, name = 'camera', data = {}, prepareAccessory = undefined, lifecycle = false) {
  context.mock.method(childProcess, 'spawnSync', () => ({ error: new Error('Fixture probe unavailable') }));
  context.mock.method(FFmpeg.prototype, 'supportsEncoder', () => true);
  let device = new classes[name](
    undefined,
    { version: 2.7, hap },
    {
      serialNumber: 'CAMERA-HAP-' + serial++,
      softwareVersion: '1.0.0',
      manufacturer: 'Nest',
      model: 'Camera (battery)',
      description: name,
      type: classes[name].TYPE,
      nest_google_device_uuid: 'DEVICE_CAMERA',
      online: true,
      streaming_enabled: true,
      audio_enabled: true,
      maxStreams: 2,
      battery_level: 80,
      motionCooldown: 30,
      doorbellCooldown: 5,
      has_motion_detection: true,
      has_microphone: true,
      has_speaker: true,
      speaker_volume: 50,
      has_statusled: true,
      statusled_brightness: 0,
      has_irled: true,
      irled_enabled: true,
      has_video_flip: true,
      video_flipped: false,
      has_light: name === 'floodlight',
      light_enabled: false,
      light_brightness: 50,
      events: [],
      streaming_protocols: ['PROTOCOL_WEBRTC'],
      ffmpeg: { valid: true, binary: 'fixture', hwaccel: false, transcode: false },
      ...data,
    },
  );
  device.accessory = new hap.Accessory(name, hap.uuid.generate(device.deviceData.serialNumber));
  prepareAccessory?.(device.accessory);
  let writes = [];
  device.set = async (values) => {
    writes.push(values);
  };
  context.after(() => device.remove());
  if (lifecycle === true) {
    await device.add({ enableHistory: device.deviceData.eveHistory === true });
  } else {
    // Exercise the same base/subclass hook sequence without publishing an accessory.
    await classes.camera.prototype.onAdd.call(device);
    if (name !== 'camera') {
      await device.onAdd();
    }
    await device.update({});
  }
  return { device, writes };
}

for (let typeName of ['nest.resource.NestHelloResource', 'google.resource.GreenQuartzResource', 'google.resource.VenusResource']) {
  for (let chime of [undefined, {}, { chimeEnabled: false }, { chimeType: 'MECHANICAL', chimeEnabled: false }]) {
    test(typeName + ' retains doorbell discovery, controller and rings with chime=' + JSON.stringify(chime), async (context) => {
      let raw = {
        DEVICE_DOORBELL: {
          source: DATA_SOURCE.PROTOBUF,
          value: {
            device_info: { typeName, pairerId: { resourceId: 'STRUCTURE_HOME' } },
            device_identity: { serialNumber: 'HELLO', softwareVersion: '1.0.0' },
            label: { label: 'Front Door' },
            streaming_protocol: { supportedProtocols: ['PROTOCOL_NEXUSTALK'], directHost: { value: 'camera.invalid' } },
            doorbell_indoor_chime_settings: chime,
            liveness: { status: 'LIVENESS_DEVICE_STATUS_ONLINE' },
            microphone_settings: {},
            speaker_volume: {},
            observation_trigger_capabilities: {},
            recording_toggle: { currentCameraState: 'CAMERA_ON' },
          },
        },
        STRUCTURE_HOME: { value: {} },
      };
      // Dedicated doorbell identity must not depend on optional readiness or chime traits.
      for (let ready of [undefined, true]) {
        raw.DEVICE_DOORBELL.value.configuration_done = { deviceReady: ready };
        assert.equal(cameraModule.identifyDevice(raw, 'DEVICE_DOORBELL', DEVICE_TYPE.DOORBELL)?.type, DEVICE_TYPE.DOORBELL);
        assert.equal(cameraModule.identifyDevice(raw, 'DEVICE_DOORBELL', DEVICE_TYPE.CAMERA), undefined);
        let mapped = cameraModule.processRawData(undefined, raw, processConfig({}, {}, {}), DEVICE_TYPE.DOORBELL).HELLO;
        assert.equal(mapped?.full, true);
        assert.equal(mapped.data.type, DEVICE_TYPE.DOORBELL);
        assert.equal(mapped.data.serialNumber, 'HELLO');
        assert.deepEqual(cameraModule.processRawData(undefined, raw, processConfig({}, {}, {}), DEVICE_TYPE.CAMERA), {});
      }
      let mapped = cameraModule.processRawData(undefined, raw, processConfig({}, {}, {}), DEVICE_TYPE.DOORBELL).HELLO.data;
      let { device } = await setup(context, 'doorbell', {
        ...mapped,
        ffmpeg: { valid: true, binary: 'fixture', hwaccel: false, transcode: false },
      });
      assert.equal(device.controller instanceof hap.DoorbellController, true);
      assert.notEqual(device.controller.recordingManagement, undefined);
      let presses = [];
      device.controller.doorbellService.getCharacteristic(C.ProgrammableSwitchEvent).on('change', (event) => presses.push(event.newValue));
      await device.update({ events: [{ types: ['doorbell'], start_time: Date.now() }] });
      assert.deepEqual(presses, [C.ProgrammableSwitchEvent.SINGLE_PRESS]);
    });
  }
}
test('ordinary cameras retain camera classification without chime traits', () => {
  let raw = {
    DEVICE_CAMERA: {
      source: DATA_SOURCE.PROTOBUF,
      value: {
        device_info: { typeName: 'google.resource.SpencerResource' },
        device_identity: { serialNumber: 'SPENCER' },
      },
    },
  };
  assert.equal(cameraModule.identifyDevice(raw, 'DEVICE_CAMERA').type, DEVICE_TYPE.CAMERA);
  raw.DEVICE_CAMERA.value.configuration_done = { deviceReady: true };
  assert.equal(cameraModule.identifyDevice(raw, 'DEVICE_CAMERA').type, DEVICE_TYPE.CAMERA);
});
for (let name of ['camera', 'doorbell', 'floodlight']) {
  test(name + ' creates real HKSV services and reflects upstream software-off and recovery', async (context) => {
    let flow = await setup(context, name);
    let device = flow.device;
    let accessory = device.accessory;
    let controller = device.controller;
    assert.equal(controller instanceof (name === 'doorbell' ? hap.DoorbellController : hap.CameraController), true);
    assert.notEqual(controller.recordingManagement, undefined);
    let service = controller.recordingManagement.operatingModeService;
    await device.update({ streaming_enabled: false, audio_enabled: false, events: [] });
    assert.equal(service.getCharacteristic(C.HomeKitCameraActive).value, C.HomeKitCameraActive.OFF);
    assert.equal(controller.microphoneService.getCharacteristic(C.Mute).value, true);
    await device.update({ streaming_enabled: true, audio_enabled: true });
    assert.equal(service.getCharacteristic(C.HomeKitCameraActive).value, C.HomeKitCameraActive.ON);
    assert.equal(controller.microphoneService.getCharacteristic(C.Mute).value, false);
    assert.equal(device.controller, controller);
    assert.equal(device.accessory, accessory);
    assert.deepEqual(flow.writes, []);
    await device.remove();
    assert.equal(device.controller, undefined);
    assert.equal(device.streamer, undefined);
  });
}
for (let [label, type, value, expected] of [
  ['status LED off', C.CameraOperatingModeIndicator, indicatorUsesEnum === true ? 0 : false, { statusled_brightness: 1 }],
  ['night vision off', C.NightVision, false, { irled_enabled: false }],
  ['camera off', C.HomeKitCameraActive, 0, { streaming_enabled: false }],
]) {
  test('camera HomeKit control: ' + label, async (context) => {
    let flow = await setup(context);
    let service = flow.device.controller.recordingManagement.operatingModeService;
    await service.getCharacteristic(type).handleSetRequest(value);
    assert.deepEqual(flow.writes, [{ uuid: 'DEVICE_CAMERA', ...expected }]);
  });
}
test('camera recording audio control forwards enable/disable to the device', async (context) => {
  let flow = await setup(context);
  let service = flow.device.controller.recordingManagement.recordingManagementService;
  assert.equal(await service.getCharacteristic(C.RecordingAudioActive).handleGetRequest(), C.RecordingAudioActive.ENABLE);
  await service.getCharacteristic(C.RecordingAudioActive).handleSetRequest(C.RecordingAudioActive.DISABLE);
  assert.deepEqual(flow.writes, [{ uuid: 'DEVICE_CAMERA', audio_enabled: false }]);
});
for (let [type, requested, settings] of [
  [C.CameraOperatingModeIndicator, indicatorUsesEnum === true ? 0 : false, { statusled_brightness: 1 }],
  [C.NightVision, false, { irled_enabled: false }],
  [C.HomeKitCameraActive, C.HomeKitCameraActive.OFF, { streaming_enabled: false }],
  [C.RecordingAudioActive, C.RecordingAudioActive.DISABLE, { audio_enabled: false }],
]) {
  for (let accepted of [false, true]) {
    test('camera HAP waits for ' + type.name + ', accepted=' + accepted, async (context) => {
      let flow = await setup(context);
      let service =
        type === C.RecordingAudioActive
          ? flow.device.controller.recordingManagement.recordingManagementService
          : flow.device.controller.recordingManagement.operatingModeService;
      let characteristic = service.getCharacteristic(type);
      let before = characteristic.value;
      let info = context.mock.fn();
      flow.device.log = { info, warn() {}, debug() {} };
      flow.device.set = HomeKitDevice.prototype.set;
      let pending = Promise.withResolvers();
      let started = Promise.withResolvers();
      HomeKitDevice.message(flow.device.uuid, HomeKitDevice.SET, async (values) => {
        flow.writes.push(values);
        started.resolve();
        await pending.promise;
      });
      let settled = false;
      let result = characteristic.handleSetRequest(requested).then(
        () => {
          settled = true;
        },
        (error) => {
          settled = true;
          return error;
        },
      );
      await started.promise;
      await setImmediate();
      let observed = { settled, value: characteristic.value, logs: info.mock.calls.length };
      if (accepted === true) {
        pending.resolve();
      } else {
        pending.reject(new Error('Fixture cloud rejection'));
      }
      assert.equal(observed.settled, false);
      assert.equal(observed.value, before);
      assert.equal(observed.logs, 0);
      assert.deepEqual(flow.writes, [{ uuid: 'DEVICE_CAMERA', ...settings }]);
      if (accepted === true) {
        assert.equal(await result, undefined);
      } else {
        assert.equal(await result, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        assert.equal(characteristic.value, before);
        assert.equal(info.mock.calls.length, 0);
        pending = Promise.withResolvers();
        pending.resolve();
        await characteristic.handleSetRequest(requested);
      }
      assert.equal(characteristic.value, requested);
      assert.equal(characteristic.statusCode, hap.HAPStatus.SUCCESS);
      assert.equal(info.mock.calls.length, 1);
      assert.equal(flow.device.accessory.services.includes(service), true);
    });
  }
}

test('camera status LED accepts boolean and numeric HAP controls', async (context) => {
  let flow = await setup(context);
  let characteristic = flow.device.controller.recordingManagement.operatingModeService.getCharacteristic(C.CameraOperatingModeIndicator);
  flow.device.set = HomeKitDevice.prototype.set;
  HomeKitDevice.message(flow.device.uuid, HomeKitDevice.SET, async (values) => {
    flow.writes.push(values);
  });
  for (let [requested, brightness] of [
    [0, 1],
    [1, 0],
    [false, 1],
    [true, 0],
  ]) {
    await characteristic.handleSetRequest(requested);
    assert.equal(flow.device.deviceData.statusled_brightness, brightness);
  }
  assert.deepEqual(
    flow.writes,
    [1, 0, 1, 0].map((brightness) => ({ uuid: 'DEVICE_CAMERA', statusled_brightness: brightness })),
  );
});

test('consecutive night-vision writes retain boolean state before cloud reconciliation', async (context) => {
  let flow = await setup(context);
  let characteristic = flow.device.controller.recordingManagement.operatingModeService.getCharacteristic(C.NightVision);
  flow.device.set = HomeKitDevice.prototype.set;
  HomeKitDevice.message(flow.device.uuid, HomeKitDevice.SET, async (values) => {
    flow.writes.push(values);
  });

  // No upstream UPDATE occurs between writes: successful SET commits must preserve
  // the boolean used by the next toggle and by HomeKit reads.
  for (let enabled of [false, true, false]) {
    await characteristic.handleSetRequest(enabled);
    assert.equal(flow.device.deviceData.irled_enabled, enabled);
    assert.equal(await characteristic.handleGetRequest(), enabled);
    await characteristic.handleSetRequest(enabled);
  }
  assert.deepEqual(
    flow.writes,
    [false, true, false].map((enabled) => ({ uuid: 'DEVICE_CAMERA', irled_enabled: enabled })),
  );
});

for (let name of ['camera', 'doorbell', 'floodlight']) {
  for (let [source, start] of [
    ['Nest', 1700000000],
    ['Google', 1700000000000],
  ]) {
    test(name + ' ignores replayed ' + source + ' motion history but accepts advancing and new events', async (context) => {
      let { device } = await setup(context, name);
      let history = context.mock.method(device, 'history', () => {});
      let timers = context.mock.method(device, 'addTimer');
      let resets = () => timers.mock.calls.filter((call) => call.arguments[0] === TIMERS.MOTION_COOLDOWN.name).length;
      let motion = device.motionService.getCharacteristic(C.MotionDetected);
      let event = { id: 'motion-1', start_time: start, end_time: start + 2, types: ['motion'] };
      await device.update({ events: [event] });
      assert.equal(motion.value, true);
      assert.equal(resets(), 1);
      await device.update({ battery_level: 79 });
      await device.update({ events: [{ ...event, zone_ids: [2] }] });
      await device.update({ events: [] });
      await device.update({ events: [event] });
      assert.equal(resets(), 1, 'unchanged history must not extend the cooldown, including after an empty poll');
      assert.equal(history.mock.callCount(), 1);
      event = { ...event, end_time: start + 4 };
      await device.update({ events: [event] });
      assert.equal(resets(), 2, 'an advancing end time is genuine continuation');
      await device.update({ events: [{ ...event, end_time: start + 3 }] });
      assert.equal(resets(), 2, 'older event revisions must not rewind progress');
      await device.message(HomeKitDevice.TIMER, { timer: TIMERS.MOTION_COOLDOWN.name });
      assert.equal(motion.value, false);
      await device.update({ events: [event], battery_level: 78 });
      assert.equal(motion.value, false, 'replayed history must not rearm expired motion');
      assert.equal(resets(), 2);
      await device.update({ events: [{ ...event, id: 'motion-2' }] });
      assert.equal(motion.value, false, 'a different ID at the same motion time must not rearm it');
      await device.update({ events: [{ ...event, id: 'delayed-motion', end_time: start + 3 }] });
      assert.equal(motion.value, false, 'a delayed older event must not rearm it');
      await device.update({ events: [{ ...event, id: 'motion-1', end_time: start + 5 }] });
      assert.equal(motion.value, false, 'an advancing end must not rearm the expired episode');
      assert.equal(resets(), 2);
      await device.update({ events: [{ ...event, id: 'motion-2', start_time: start + 5, end_time: start + 6 }] });
      assert.equal(motion.value, true, 'a newer episode must still start the cooldown');
      assert.equal(resets(), 3);
    });
  }
}

test('camera motion uses available timestamps and ignores events without usable times', async (context) => {
  let { device } = await setup(context);
  let timers = context.mock.method(device, 'addTimer');
  let motion = device.motionService.getCharacteristic(C.MotionDetected);
  await device.update({ events: [{ types: ['motion'] }, { id: 'invalid-time', start_time: NaN, end_time: Infinity, types: ['motion'] }] });
  assert.equal(motion.value, false);
  let event = { start_time: 100, end_time: 101, types: ['motion'] };
  await device.update({ events: [event] });
  assert.equal(motion.value, true);
  await device.update({ events: [{ ...event, zone_ids: [2] }] });
  await device.update({ events: [{ ...event, end_time: 102 }] });
  await device.update({ events: [{ start_time: 103, end_time: 0, types: ['motion'] }] });
  await device.update({ events: [{ end_time: 104, types: ['motion'] }] });
  assert.equal(timers.mock.calls.filter((call) => call.arguments[0] === TIMERS.MOTION_COOLDOWN.name).length, 4);
});

test('camera motion watermark survives source changes between epoch seconds and milliseconds', async (context) => {
  let { device } = await setup(context, 'camera', { nest_google_device_uuid: 'quartz.CAMERA' });
  let motion = device.motionService.getCharacteristic(C.MotionDetected);
  let start = 1700000000;
  await device.update({ events: [{ start_time: start, end_time: start + 1, types: ['motion'] }] });
  assert.equal(motion.value, true);
  await device.message(HomeKitDevice.TIMER, { timer: TIMERS.MOTION_COOLDOWN.name });
  await device.update({ nest_google_device_uuid: 'DEVICE_CAMERA' });
  assert.equal(motion.value, false, 'retained history must not rearm motion when the source changes');
  await device.update({ events: [{ start_time: start * 1000, end_time: (start + 2) * 1000, types: ['motion'] }] });
  assert.equal(motion.value, false, 'a revised end in another source does not create a new episode');
  await device.update({ events: [{ start_time: (start + 3) * 1000, end_time: (start + 4) * 1000, types: ['motion'] }] });
  assert.equal(motion.value, true);
  await device.message(HomeKitDevice.TIMER, { timer: TIMERS.MOTION_COOLDOWN.name });
  await device.update({ nest_google_device_uuid: 'quartz.CAMERA' });
  assert.equal(motion.value, false);
  await device.update({ events: [{ start_time: start + 3, end_time: start + 5, types: ['motion'] }] });
  assert.equal(motion.value, false, 'returning to seconds must retain the handled episode');
  await device.update({ events: [{ start_time: start + 6, end_time: start + 7, types: ['motion'] }] });
  assert.equal(motion.value, true, 'returning to seconds must still accept a newer episode');
});

test('motion events, cooldown and shutdown retain the same HomeKit service', async (context) => {
  let flow = await setup(context);
  let device = flow.device;
  let service = device.motionService;
  let event = { id: 'motion-1', start_time: 100, end_time: 101, types: ['motion'] };
  await device.update({ events: [event] });
  assert.equal(service.getCharacteristic(C.MotionDetected).value, true);
  await device.update({ events: [] });
  assert.equal(service.getCharacteristic(C.MotionDetected).value, true, 'empty history must not end active motion early');
  await device.onTimer({ timer: TIMERS.MOTION_COOLDOWN.name });
  assert.equal(service.getCharacteristic(C.MotionDetected).value, false);
  await device.update({ events: [event] });
  assert.equal(service.getCharacteristic(C.MotionDetected).value, false);
  await device.update({ events: [{ ...event, id: 'motion-2', start_time: 102, end_time: 103 }] });
  assert.equal(service.getCharacteristic(C.MotionDetected).value, true);
  await device.onTimer({ timer: TIMERS.MOTION_COOLDOWN.name });
  assert.equal(service.getCharacteristic(C.MotionDetected).value, false);
  await device.update({ events: [{ ...event, id: 'motion-3', start_time: 104, end_time: 105 }] });
  await device.onShutdown();
  assert.equal(service.getCharacteristic(C.MotionDetected).value, false);
  assert.equal(device.motionService, service);
});
for (let [label, data] of [
  ['not battery powered', { model: 'Camera' }],
  ['no optional controls', { has_statusled: false, has_irled: false, has_video_flip: false, has_microphone: false, has_speaker: false }],
  ['no FFmpeg', { ffmpeg: {} }],
  ['protocol unavailable', { streaming_protocols: [] }],
  ['NexusTalk', { streaming_protocols: ['PROTOCOL_NEXUSTALK'] }],
  ['migration', { migrating: true }],
]) {
  test('camera capability setup: ' + label, async (context) => {
    let flow = await setup(context, 'camera', data);
    let device = flow.device;
    assert.notEqual(device.controller, undefined);
    if (label === 'not battery powered') {
      assert.equal(device.batteryService, undefined);
    }
    if (label === 'no FFmpeg') {
      assert.equal(device.controller.recordingManagement, undefined);
    }
    if (label === 'protocol unavailable' || label === 'migration') {
      assert.equal(device.streamer, undefined);
    }
    assert.deepEqual(flow.writes, []);
  });
}
test('camera protocol replacement and migration preserve controller identity', async (context) => {
  let flow = await setup(context);
  let device = flow.device;
  let controller = device.controller;
  await device.update({ streaming_protocols: ['PROTOCOL_NEXUSTALK'] });
  assert.equal(device.controller, controller);
  await device.update({ migrating: true });
  assert.equal(device.streamer, undefined);
  await device.update({ migrating: false, streaming_protocols: ['PROTOCOL_WEBRTC'] });
  assert.notEqual(device.streamer, undefined);
  assert.equal(device.controller, controller);
});

for (let [label, data, available] of [
  ['online', {}, true],
  ['offline', { online: false }, true],
  ['software off', { streaming_enabled: false }, true],
  ['migration', { migrating: true }, true],
  ['missing upstream image', {}, false],
]) {
  test('camera snapshot callback: ' + label, async (context) => {
    let flow = await setup(context, 'camera', data);
    let image = Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9]);
    let requests = [];
    flow.device.get = async (values) => {
      requests.push(values);
      return { camera_snapshot: available === true ? image : undefined };
    };
    let result;
    await flow.device.handleSnapshotRequest({}, (error, snapshot) => {
      result = { error, snapshot };
    });
    if (available === true) {
      assert.equal(result.error, null);
      assert.equal(Buffer.isBuffer(result.snapshot), true);
      assert.ok(result.snapshot.length > 0);
    } else {
      assert.match(result.error.message, /Unable to obtain/);
      assert.equal(result.snapshot, undefined);
    }
    assert.equal(requests.length, label === 'online' || label === 'missing upstream image' ? 1 : 0);
    if (label === 'online') {
      assert.equal(result.snapshot, image);
    }
  });
}
test('HKSV active changes start and stop the real retained buffer without recreating its controller', async (context) => {
  let flow = await setup(context);
  let controller = flow.device.controller;
  await flow.device.update({ speaker_volume: 51 });
  assert.notEqual(flow.device.streamer, undefined);
  await flow.device.updateRecordingActive(true);
  assert.equal(flow.device.streamer.isBuffering(), true);
  await flow.device.updateRecordingActive(true);
  assert.equal(flow.device.controller, controller);
  await flow.device.updateRecordingActive(false);
  assert.equal(flow.device.streamer.isBuffering(), false);
});

test('cached camera cleanup retains the primary motion service and replaces obsolete services', async (context) => {
  let primary;
  let legacyMotion;
  let legacyMode;
  let flow = await setup(context, 'camera', {}, (accessory) => {
    primary = accessory.addService(hap.Service.MotionSensor, 'Primary', 1);
    legacyMotion = accessory.addService(hap.Service.MotionSensor, 'Legacy', 2);
    legacyMode = accessory.addService(hap.Service.CameraOperatingMode, 'Old mode');
    accessory.context = { hksv: false };
  });
  assert.equal(flow.device.motionService, primary);
  assert.equal(flow.device.accessory.services.includes(legacyMotion), false);
  assert.equal(flow.device.accessory.services.includes(legacyMode), false);
  assert.equal(flow.device.accessory.services.filter((service) => service.UUID === hap.Service.MotionSensor.UUID).length, 1);
});
for (let active of [false, true]) {
  test('camera offline/online notifications restore motion and HKSV prebuffer only when active=' + active, async (context) => {
    let flow = await setup(context);
    let device = flow.device;
    await device.update({ events: [{ id: 'before-offline', start_time: 100, end_time: 101, types: ['motion'] }], speaker_volume: 51 });
    let management = device.controller.recordingManagement.recordingManagementService;
    management.updateCharacteristic(C.Active, active === true ? C.Active.ACTIVE : C.Active.INACTIVE);
    await device.updateRecordingActive(true);
    assert.equal(device.streamer.isBuffering(), true);
    await device.onMessage(HomeKitDevice.OFFLINE, {});
    assert.equal(device.motionService.getCharacteristic(C.MotionDetected).value, false);
    assert.equal(device.motionService.getCharacteristic(C.StatusActive).value, false);
    assert.equal(device.streamer.isBuffering(), false);
    await device.onMessage(HomeKitDevice.ONLINE, {});
    assert.equal(device.motionService.getCharacteristic(C.StatusActive).value, true);
    assert.equal(device.streamer.isBuffering(), active);
  });
}
for (let enabled of [false, true]) {
  test('camera optional control getters and matching writes: enabled=' + enabled, async (context) => {
    let flow = await setup(context, 'camera', {
      statusled_brightness: enabled === true ? 0 : 1,
      irled_enabled: enabled,
      streaming_enabled: enabled,
      video_flipped: enabled,
      audio_enabled: enabled,
    });
    let operating = flow.device.controller.recordingManagement.operatingModeService;
    for (let [type, expected] of [
      [C.CameraOperatingModeIndicator, indicatorUsesEnum === true ? Number(enabled) : enabled],
      [C.NightVision, enabled],
      [C.ImageRotation, enabled === true ? 180 : 0],
    ]) {
      assert.equal(await operating.getCharacteristic(type).handleGetRequest(), expected);
    }
    await operating
      .getCharacteristic(C.CameraOperatingModeIndicator)
      .handleSetRequest(indicatorUsesEnum === true ? Number(enabled) : enabled);
    await operating.getCharacteristic(C.NightVision).handleSetRequest(enabled);
    await operating.getCharacteristic(C.HomeKitCameraActive).handleSetRequest(enabled === true ? 1 : 0);
    let recording = flow.device.controller.recordingManagement.recordingManagementService;
    await recording.getCharacteristic(C.RecordingAudioActive).handleSetRequest(enabled === true ? 1 : 0);
    assert.deepEqual(flow.writes, []);
  });
}
for (let events of [undefined, {}, [{ id: 'poll-motion', start_time: 100, end_time: 101, types: ['motion'] }]]) {
  test('camera event polling publishes ' + (Array.isArray(events) === true ? 'motion' : 'an empty event list'), async (context) => {
    let flow = await setup(context);
    let requests = [];
    flow.device.get = async (request) => {
      requests.push(request);
      return { camera_events: events };
    };
    await flow.device.onTimer({ timer: TIMERS.CAMERA_EVENTS.name });
    await setImmediate();
    assert.deepEqual(requests, [{ uuid: 'DEVICE_CAMERA', camera_events: true }]);
    assert.deepEqual(flow.device.deviceData.events, Array.isArray(events) === true ? events : []);
    assert.equal(flow.device.motionService.getCharacteristic(C.MotionDetected).value, Array.isArray(events));
  });
}
test('camera battery transitions distinguish charging and preserve the same service', async (context) => {
  let flow = await setup(context);
  let service = flow.device.batteryService;
  for (let [battery, charging, low] of [
    [10, false, true],
    [11, true, false],
    [100, true, false],
    [0, false, true],
    [10, false, true],
  ]) {
    await flow.device.update({ battery_level: battery });
    assert.equal(service.getCharacteristic(C.BatteryLevel).value, battery);
    assert.equal(
      service.getCharacteristic(C.ChargingState).value,
      charging === true ? C.ChargingState.CHARGING : C.ChargingState.NOT_CHARGING,
    );
    assert.equal(
      service.getCharacteristic(C.StatusLowBattery).value,
      low === true ? C.StatusLowBattery.BATTERY_LEVEL_LOW : C.StatusLowBattery.BATTERY_LEVEL_NORMAL,
    );
    assert.equal(flow.device.batteryService, service);
  }
});

test('camera timer dispatch polls through GET and commits motion through the lifecycle queue', { timeout: 2000 }, async (context) => {
  let { device } = await setup(context);
  let polled = Promise.withResolvers();
  let queries = [];
  let events = [{ id: 'timer-motion', start_time: 100, end_time: 101, types: ['motion'] }];
  await HomeKitDevice.message(device.uuid, HomeKitDevice.GET, async (query) => {
    queries.push(query);
    polled.resolve();
    return { camera_events: events };
  });
  // Reset the timer registered by the actual Camera setup, retaining its real
  // TIMER handler, GET routing, UPDATE queue and HAP motion service.
  assert.equal(device.hasTimer(TIMERS.CAMERA_EVENTS.name), true);
  device.addTimer(TIMERS.CAMERA_EVENTS.name, { delay: 1, reset: true });
  await polled.promise;
  await device.message('polling-complete');
  assert.deepEqual(queries, [{ uuid: 'DEVICE_CAMERA', camera_events: true }]);
  assert.deepEqual(device.deviceData.events, events);
  assert.equal(device.motionService.getCharacteristic(C.MotionDetected).value, true);
});

for (let name of ['camera', 'doorbell', 'floodlight']) {
  test(name + ' does not repeat an old vehicle track after cooldown, metadata updates or reconnection', async (context) => {
    let { device } = await setup(context, name);
    let service = device.motionService;
    let motion = service.getCharacteristic(C.MotionDetected);
    let event = { id: 'retained-vehicle', start_time: 1700000000000, end_time: 1700000001000, types: ['motion', 'vehicle'] };
    await device.update({ events: [event] });
    assert.equal(motion.value, true);
    await device.message(HomeKitDevice.TIMER, { timer: TIMERS.MOTION_COOLDOWN.name });
    await device.update({ battery_level: 75, events: [{ ...event, end_time: 1700000035000 }] });
    assert.equal(motion.value, false);
    await device.message(HomeKitDevice.OFFLINE);
    await device.message(HomeKitDevice.ONLINE);
    await device.update({ events: [{ ...event, end_time: 1700000060000 }] });
    assert.equal(motion.value, false);
    await device.update({ events: [{ ...event, id: 'new-vehicle', start_time: 1700000061000, end_time: 1700000062000 }] });
    assert.equal(motion.value, true);
    assert.equal(device.motionService, service);
  });
}

// Real ADD must link Eve history after camera/controller setup, including cached
// services; source selection must not change the motion service's UUID/subtype.
for (const cached of [false, true]) {
  test('HomeGraph camera keeps Eve motion history through the full ADD lifecycle: cached=' + cached, async (context) => {
    const previousHistory = HomeKitDevice.EVEHOME;
    const previousPlatform = HomeKitDevice.PLATFORM_NAME;
    HomeKitDevice.EVEHOME = HomeKitHistory;
    HomeKitDevice.PLATFORM_NAME = 'camera-hap-test';
    context.after(() => {
      HomeKitDevice.EVEHOME = previousHistory;
      HomeKitDevice.PLATFORM_NAME = previousPlatform;
    });
    let existing;
    const { device } = await setup(
      context,
      'camera',
      { eveHistory: true, apiAccess: { resourceId: 'google-camera' } },
      cached === true
        ? (accessory) => {
            existing = accessory.addService(hap.Service.MotionSensor, '', 1);
          }
        : undefined,
      true,
    );
    assert.equal(device.motionService?.UUID, hap.Service.MotionSensor.UUID);
    assert.equal(device.motionService?.subtype, 1);
    if (cached === true) {
      assert.equal(device.motionService, existing);
    }
    assert.equal(device.historyService?.EveHome?.evetype, 'motion');
    assert.equal(device.motionService.testCharacteristic(C.EveMotionSensitivity), true);
    assert.equal(
      device.accessory.services.some((service) => service.UUID === hap.Service.EveHomeHistory.UUID),
      true,
    );
  });
}

test('motion diagnostics retain source timestamps and poll delay without logging replayed events', async (context) => {
  let { device } = await setup(context);
  let debug = context.mock.fn();
  device.log = { debug };
  let now = 1700000015000;
  context.mock.method(Date, 'now', () => now);
  let event = { id: 'fixture-motion', start_time: 1700000000000, end_time: 1700000002000, types: ['motion', 'person'] };
  await device.update({ events: [event] });
  let timings = () => debug.mock.calls.filter((call) => call.arguments[0].startsWith('Motion event timing'));
  assert.equal(timings().length, 1);
  assert.deepEqual(timings()[0].arguments.slice(2), [event.start_time, event.end_time, now, 15000, false]);
  await device.update({ events: [event] });
  assert.equal(timings().length, 1);
  now += 2000;
  event = { ...event, end_time: event.end_time + 1000 };
  await device.update({ events: [event] });
  assert.equal(timings().length, 2);
  assert.deepEqual(timings()[1].arguments.slice(2), [event.start_time, event.end_time, now, 17000, true]);
  await device.message(HomeKitDevice.TIMER, { timer: TIMERS.MOTION_COOLDOWN.name });
  await device.update({ events: [{ ...event, end_time: event.end_time + 1000 }] });
  assert.equal(timings().length, 2, 'expired episodes remain suppressed even when their reported end advances');
});

for (const [name, ratio, supported] of [
  ['doorbell', 3 / 4, true],
  ['doorbell', 4 / 3, false],
  ['doorbell', 1, false],
  ['doorbell', undefined, false],
  ['camera', 3 / 4, false],
]) {
  test(name + ' with aspect ratio ' + ratio + ' advertises the expected recording modes', async (context) => {
    const { device } = await setup(context, name, { aspect_ratio: ratio });
    const { resolutions } = device.generateControllerOptions().recording.options.video;
    assert.equal(
      resolutions.some(([width, height, fps]) => width === 1280 && height === 720 && fps === 24),
      supported,
    );
    assert.ok(resolutions.every(([, , fps]) => fps === 30 || (supported && fps === 24)));
    assert.ok(resolutions.some(([, , fps]) => fps === 30));
  });
}

test('an existing beta.9 recording selection needs renegotiation when adding 720p24', async (context) => {
  const { device } = await setup(context, 'doorbell', { aspect_ratio: 3 / 4 });
  const current = device.controller.recordingManagement;
  const oldOptions = device.generateControllerOptions();
  oldOptions.recording.options.video.resolutions = oldOptions.recording.options.video.resolutions.filter(([, , fps]) => fps !== 24);
  oldOptions.recording.delegate = {
    updateRecordingConfiguration() {},
    updateRecordingActive() {},
  };
  const oldController = new hap.DoorbellController(oldOptions);
  const oldAccessory = new hap.Accessory('Beta 9 fixture', hap.uuid.generate('beta-9-recording-selection'));
  oldAccessory.configureController(oldController);
  const old = oldController.recordingManagement;

  // Selected recording TLV with fMP4, H.264 Main and mono AAC-LC.
  const tlv = (...entries) =>
    Buffer.concat(
      entries.map(([type, value]) => {
        const bytes = Buffer.isBuffer(value) ? value : Buffer.from([value]);
        return Buffer.concat([Buffer.from([type, bytes.length]), bytes]);
      }),
    );
  const integer = (value, bytes = 4) => {
    const result = Buffer.alloc(bytes);
    if (bytes === 8) {
      result.writeBigUInt64LE(BigInt(value));
    } else {
      result.writeUIntLE(value, 0, bytes);
    }
    return result;
  };
  const selection = ([width, height, fps]) =>
    tlv(
      [1, tlv([1, integer(4000)], [2, integer(1, 8)], [3, tlv([1, 0], [2, tlv([1, integer(4000)])])])],
      [
        2,
        tlv(
          [1, 0],
          [2, tlv([1, 1], [2, 0], [3, integer(1200)], [4, integer(4000)])],
          [3, tlv([1, integer(width, 2)], [2, integer(height, 2)], [3, fps])],
        ),
      ],
      [3, tlv([1, 0], [2, tlv([1, 1], [2, 0], [3, 1], [4, integer(16)])])],
    ).toString('base64');

  const selected = C.SelectedCameraRecordingConfiguration;
  const oldSelection = selection([810, 1080, 30]);
  await old.recordingManagementService.getCharacteristic(selected).handleSetRequest(oldSelection);
  const stored = old.serialize();
  assert.deepEqual(old.selectedConfiguration.parsed.videoCodec.resolution, [810, 1080, 30]);
  assert.equal(stored.selectedConfiguration, oldSelection);
  assert.notEqual(stored.configurationHash.hash, current.serialize().configurationHash.hash);
  current.deserialize(stored);
  assert.equal(current.serialize().selectedConfiguration, undefined);
  assert.equal(current.serialize().homeKitCameraActive, stored.homeKitCameraActive);
  assert.equal(current.serialize().recordingAudioActive, stored.recordingAudioActive);

  const newSelection = selection([1280, 720, 24]);
  await current.recordingManagementService.getCharacteristic(selected).handleSetRequest(newSelection);
  const renegotiated = current.serialize();
  assert.equal(renegotiated.selectedConfiguration, newSelection);
  current.deserialize(renegotiated);
  assert.deepEqual(current.selectedConfiguration.parsed.videoCodec.resolution, [1280, 720, 24]);
});
