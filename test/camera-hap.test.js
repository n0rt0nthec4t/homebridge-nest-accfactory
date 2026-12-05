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
import Streamer from '../src/plugins/camera/streamer.js';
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
      'export let latest; export default class extends StreamTransport {' +
      'constructor(...args) { super(...args); latest = this; }' +
      'async doOpen() { this.setState(StreamTransport.STATE.READY); }' +
      'async doClose() { this.setState(StreamTransport.STATE.CLOSED); } }',
  );
let sourceTransport = await import(transport);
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

// Exercise the advertised controller options for every camera-family plugin.
for (let name of ['camera', 'doorbell', 'floodlight']) {
  for (let aspectRatio of [16 / 9, 4 / 3, 3 / 4]) {
    test(name + ' advertises the live ladder for aspect ratio ' + aspectRatio + ' without changing recording sizes', async (context) => {
      let { device } = await setup(context, name, { aspect_ratio: aspectRatio });
      let options = device.generateControllerOptions();
      let expectedSizes =
        aspectRatio === 16 / 9
          ? [
              [2560, 1440],
              [2134, 1200],
              [1920, 1080],
              [1706, 960],
              [1536, 864],
              [1366, 768],
              [1280, 720],
              [960, 540],
              [854, 480],
              [682, 384],
              [640, 360],
              [426, 240],
              [320, 180],
            ]
          : aspectRatio === 4 / 3
            ? [
                [1920, 1440],
                [1600, 1200],
                [1440, 1080],
                [1280, 960],
                [1152, 864],
                [1024, 768],
                [960, 720],
                [720, 540],
                [640, 480],
                [512, 384],
                [480, 360],
                [320, 240],
                [240, 180],
              ]
            : [
                [960, 1280],
                [768, 1024],
                [480, 640],
                [360, 480],
                [240, 320],
              ];
      if (aspectRatio === 3 / 4) {
        expectedSizes.push([320, 240]);
      }
      let expectedLive = expectedSizes.flatMap(([width, height]) => [
        [width, height, 30],
        [width, height, 15],
      ]);
      if (aspectRatio === 16 / 9) {
        expectedLive.push([320, 240, 15]);
      }
      assert.deepEqual(options.streamingOptions.video.resolutions, expectedLive);

      // Recording keeps its original generated ladder and bounds, without the
      // landscape Watch size being added to portrait recording capabilities.
      let expectedRecording = [1080, 960, 864, 768, 720, 540, 480, 384, 360, 240, 180].map((height) => [
        Math.round((height * aspectRatio) / 2) * 2,
        height,
        30,
      ]);
      assert.deepEqual(options.recording.options.video.resolutions, expectedRecording);
    });
  }
}

for (let aspectRatio of [undefined, 0, NaN, Infinity, 100]) {
  test('invalid or unusable aspect ratio ' + aspectRatio + ' retains the widescreen fallback', async (context) => {
    let { device } = await setup(context, 'camera', { aspect_ratio: aspectRatio });
    let options = device.generateControllerOptions();
    device.deviceData.aspect_ratio = 16 / 9;
    let fallback = device.generateControllerOptions();
    assert.deepEqual(options.streamingOptions.video.resolutions, fallback.streamingOptions.video.resolutions);
    assert.deepEqual(options.recording.options.video.resolutions, fallback.recording.options.video.resolutions);
  });
}

test('other valid camera aspect ratios retain generated live sizes', async (context) => {
  let { device } = await setup(context, 'camera', { aspect_ratio: 1 });
  let options = device.generateControllerOptions();
  let sizes = [1440, 1200, 1080, 960, 864, 768, 720, 540, 480, 384, 360, 240, 180];
  assert.deepEqual(options.streamingOptions.video.resolutions, [
    ...sizes.flatMap((size) => [
      [size, size, 30],
      [size, size, 15],
    ]),
    [320, 240, 15],
  ]);
});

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
    let info = context.mock.fn();
    device.log = { info, warn() {}, debug() {} };
    assert.equal(controller instanceof (name === 'doorbell' ? hap.DoorbellController : hap.CameraController), true);
    assert.notEqual(controller.recordingManagement, undefined);
    let service = controller.recordingManagement.operatingModeService;
    await device.update({ streaming_enabled: false, audio_enabled: false, events: [] });
    assert.equal(service.getCharacteristic(C.HomeKitCameraActive).value, C.HomeKitCameraActive.ON);
    assert.equal(controller.rtpStreamManagementDisabledThroughOperatingMode(), false);
    let upstream = context.mock.method(device, 'get', async () => {
      throw new Error('Off camera must not request a snapshot');
    });
    let expected = await requestSnapshot(device);
    assert.deepEqual(await controller.handleSnapshotRequest(480, 640, name), expected.snapshot);
    assert.equal(upstream.mock.callCount(), 0);
    assert.equal(device.streamer.videoEnabled, false);
    assert.deepEqual(info.mock.calls.map((call) => call.arguments), [['Camera on "%s" was turned %s', name, 'off']]);
    await device.update({ streaming_enabled: false, battery_level: 79 });
    assert.equal(info.mock.callCount(), 1, 'unchanged power state must not repeat the log');
    assert.equal(controller.microphoneService.getCharacteristic(C.Mute).value, true);
    await device.update({ streaming_enabled: true, audio_enabled: true });
    assert.equal(service.getCharacteristic(C.HomeKitCameraActive).value, C.HomeKitCameraActive.ON);
    assert.equal(controller.rtpStreamManagementDisabledThroughOperatingMode(), false);
    assert.deepEqual(info.mock.calls.at(-1).arguments, ['Camera on "%s" was turned %s', name, 'on']);
    assert.equal(controller.microphoneService.getCharacteristic(C.Mute).value, false);
    assert.equal(device.controller, controller);
    assert.equal(device.accessory, accessory);
    assert.deepEqual(flow.writes, []);
    await device.remove();
    assert.equal(device.controller, undefined);
    assert.equal(device.streamer, undefined);
  });
}
for (let [label, unavailable] of [
  ['off', { streaming_enabled: false }],
  ['offline', { online: false }],
]) {
  test('Google camera ' + label + ' closes the source and returns a local snapshot through HAP', async (context) => {
    let { device } = await setup(context, 'doorbell');
    await device.update({}, { force: true });
    let transport = sourceTransport.latest;
    let open = context.mock.method(transport, 'open');
    let close = context.mock.method(transport, 'close');
    let upstream = context.mock.method(device, 'get', async () => {
      throw new Error('Unavailable camera must use a local image');
    });
    device.controller.recordingManagement.recordingManagementService.updateCharacteristic(C.Active, C.Active.ACTIVE);
    await device.updateRecordingActive(true);
    assert.equal(transport.ready, true);
    await device.update(unavailable);
    assert.equal(close.mock.callCount(), 1);
    assert.equal(transport.closed, true);
    assert.equal(device.streamer.captureFrame(), undefined);
    let expected = await requestSnapshot(device);
    assert.deepEqual(await device.controller.handleSnapshotRequest(480, 640, 'doorbell'), expected.snapshot);
    assert.equal(upstream.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 1, 'requesting a local snapshot must not reopen the source');
    await device.update({ streaming_enabled: true, online: true });
    assert.equal(transport.ready, true);
    assert.equal(open.mock.callCount(), 2);
  });
}

test('HomeKit Off survives Google power changes and still blocks snapshots and streaming', async (context) => {
  let { device, writes } = await setup(context);
  device.set = HomeKitDevice.prototype.set;
  HomeKitDevice.message(device.uuid, HomeKitDevice.SET, async (values) => writes.push(values));
  let active = device.controller.recordingManagement.operatingModeService.getCharacteristic(C.HomeKitCameraActive);
  await active.handleSetRequest(C.HomeKitCameraActive.OFF);
  assert.equal(device.streamer.videoEnabled, false);
  for (let enabled of [false, true]) {
    await device.update({ streaming_enabled: enabled });
    assert.equal(active.value, C.HomeKitCameraActive.OFF);
    assert.equal(device.controller.rtpStreamManagementDisabledThroughOperatingMode(), true);
    await assert.rejects(
      device.controller.handleSnapshotRequest(480, 640, 'camera'),
      (error) => error === hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
    );
  }
  assert.equal(writes.length, 1, 'Google updates must not issue device commands');
});

test('HomeKit can re-enable a Google-disabled camera without waiting for a changed cloud echo', async (context) => {
  let { device, writes } = await setup(context);
  await device.update({}, { force: true });
  device.set = HomeKitDevice.prototype.set;
  HomeKitDevice.message(device.uuid, HomeKitDevice.SET, async (values) => writes.push(values));
  let transport = sourceTransport.latest;
  let open = context.mock.method(transport, 'open');
  await device.updateRecordingActive(true);
  await device.update({ streaming_enabled: false });
  let active = device.controller.recordingManagement.operatingModeService.getCharacteristic(C.HomeKitCameraActive);
  // HomeKit may send ON again when moving between viewing/recording modes.
  await active.handleSetRequest(C.HomeKitCameraActive.ON);
  assert.equal(device.deviceData.streaming_enabled, true);
  assert.equal(device.streamer.videoEnabled, true);
  assert.equal(transport.ready, true);
  assert.deepEqual(writes, [{ uuid: 'DEVICE_CAMERA', streaming_enabled: true }]);
  await device.update({ streaming_enabled: true });
  assert.equal(open.mock.callCount(), 2, 'an identical cloud echo must not reconnect the source');
});

test('Google camera off clears motion and stops an active HKSV recording', async (context) => {
  let { device } = await setup(context);
  await device.update({ events: [{ start_time: 100, end_time: 101, types: ['motion'] }] });
  device.updateRecordingConfiguration({
    videoCodec: {
      parameters: { profile: hap.H264Profile.MAIN, level: 0, bitRate: 300, iFrameInterval: 4000 }, resolution: [1280, 720, 30],
    },
  });
  let stopped = Promise.withResolvers();
  let signal = undefined;
  let start = context.mock.fn();
  let stop = context.mock.fn(async () => stopped.resolve());
  let original = device.streamer.onMessage.bind(device.streamer);
  context.mock.method(device.streamer, 'onMessage', (type, request) => {
    if (type === Streamer.MESSAGE_TYPE.START_RECORD) {
      signal = request.options.signal;
      signal.addEventListener('abort', () => stopped.resolve(), { once: true });
      return {
        start, stop,
        fragments: async function* () {
          await stopped.promise;
        },
      };
    }
    return original(type, request);
  });
  let generator = device.handleRecordingStreamRequest('off-recording');
  let next = generator.next();
  await setImmediate();
  assert.equal(signal.aborted, false);
  await device.update({ streaming_enabled: false });
  assert.equal(signal.aborted, true);
  assert.equal(device.motionService.getCharacteristic(C.MotionDetected).value, false);
  assert.equal((await next).done, true);
  assert.equal(start.mock.callCount(), 1);
  assert.ok(stop.mock.callCount() > 0);
  assert.equal((await device.handleRecordingStreamRequest('still-off').next()).done, true);
});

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
    let result = undefined;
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
  let primary = undefined;
  let legacyMotion = undefined;
  let legacyMode = undefined;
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
    let existing = undefined;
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

test('motion debug logs describe accepted continuations without initial timing or replay noise', async (context) => {
  let { device } = await setup(context);
  let debug = context.mock.fn();
  let info = context.mock.fn();
  device.log = { debug, info };
  device.deviceData.logMotionEvents = true;
  let event = { id: 'fixture-motion', start_time: 1700000000000, end_time: 1700000002000, types: ['motion', 'person'] };
  await device.update({ events: [event] });
  assert.equal(debug.mock.callCount(), 0);
  assert.deepEqual(info.mock.calls[0].arguments, ['Motion detected in "%s"', device.deviceData.description]);
  await device.update({ events: [event] });
  assert.equal(debug.mock.callCount(), 0);
  event = { ...event, end_time: event.end_time + 1000 };
  await device.update({ events: [event] });
  assert.equal(debug.mock.callCount(), 1);
  assert.deepEqual(debug.mock.calls[0].arguments, ['Continued motion detected in "%s"', device.deviceData.description]);
  assert.equal(info.mock.callCount(), 1);
  await device.update({ events: [event] });
  assert.equal(debug.mock.callCount(), 1);
  await device.message(HomeKitDevice.TIMER, { timer: TIMERS.MOTION_COOLDOWN.name });
  await device.update({ events: [{ ...event, end_time: event.end_time + 1000 }] });
  assert.equal(debug.mock.callCount(), 1, 'expired episodes remain suppressed even when their reported end advances');
});

async function requestSnapshot(device) {
  let result = undefined;
  let calls = 0;
  await device.handleSnapshotRequest({}, (error, snapshot) => {
    calls++;
    result = { error, snapshot };
  });
  assert.equal(calls, 1, 'every snapshot request completes its callback exactly once');
  return result;
}

for (let name of ['camera', 'doorbell', 'floodlight']) {
  for (let protocol of ['PROTOCOL_WEBRTC', 'PROTOCOL_NEXUSTALK']) {
    test(name + ' prefers retained video snapshots for ' + protocol, async (context) => {
      let { device } = await setup(context, name, { streaming_protocols: [protocol] });
      await classes.camera.prototype.onUpdate.call(device, device.deviceData);
      let data = Buffer.from([0, 0, 0, 1, 0x65, 1]);
      let image = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]);
      let capture = context.mock.method(device.streamer, 'captureFrame', () => ({ data, isCurrent: () => true }));
      let convert = context.mock.method(device.ffmpeg, 'convertH264ToJpeg', async (bytes) => {
        assert.equal(bytes, data);
        return image;
      });
      let upstream = context.mock.method(device, 'get', async () => {
        throw new Error('Unexpected API snapshot');
      });
      let result = await requestSnapshot(device);
      assert.equal(result.error, null);
      assert.equal(result.snapshot, image);
      assert.equal(capture.mock.callCount(), 1);
      assert.equal(convert.mock.callCount(), 1);
      assert.equal(upstream.mock.callCount(), 0);
    });
  }
}

for (let failure of ['unavailable', 'capture-error', 'decode-error', 'empty', 'not-buffer', 'stale']) {
  test('snapshot uses the existing API after retained video is ' + failure, async (context) => {
    let { device } = await setup(context);
    await classes.camera.prototype.onUpdate.call(device, device.deviceData);
    let image = Buffer.from([0xff, 0xd8, 2, 0xff, 0xd9]);
    context.mock.method(device.streamer, 'captureFrame', () => {
      if (failure === 'capture-error') {
        throw new Error('Fixture capture failure');
      }
      return failure === 'unavailable' ? undefined : { data: Buffer.from([1]), isCurrent: () => failure !== 'stale' };
    });
    let convert = context.mock.method(device.ffmpeg, 'convertH264ToJpeg', async () => {
      if (failure === 'decode-error') {
        throw new Error('Fixture decode failure');
      }
      return failure === 'empty' ? Buffer.alloc(0) : failure === 'not-buffer' ? {} : image;
    });
    let upstream = context.mock.method(device, 'get', async (values) => {
      assert.deepEqual(values, { uuid: device.deviceData.nest_google_device_uuid, camera_snapshot: true });
      return { camera_snapshot: image };
    });
    let result = await requestSnapshot(device);
    assert.equal(result.error, null);
    assert.equal(result.snapshot, image);
    assert.equal(upstream.mock.callCount(), 1);
    assert.equal(convert.mock.callCount(), ['unavailable', 'capture-error'].includes(failure) === true ? 0 : 1);
  });
}

test('snapshot uses the API without allocating a capture when no FFmpeg instance exists', async (context) => {
  let { device } = await setup(context, 'camera', { ffmpeg: {} });
  await classes.camera.prototype.onUpdate.call(device, device.deviceData);
  let capture = context.mock.method(device.streamer, 'captureFrame', () => {
    throw new Error('Unexpected capture');
  });
  let image = Buffer.from([0xff, 0xd8, 2, 0xff, 0xd9]);
  context.mock.method(device, 'get', async () => ({ camera_snapshot: image }));
  assert.equal((await requestSnapshot(device)).snapshot, image);
  assert.equal(capture.mock.callCount(), 0);
});

test('a source replacement retires conversion without starting API work on the replacement route', async (context) => {
  let { device } = await setup(context);
  await classes.camera.prototype.onUpdate.call(device, device.deviceData);
  let pending = Promise.withResolvers();
  context.mock.method(device.streamer, 'captureFrame', () => ({ data: Buffer.from([1]), isCurrent: () => true }));
  context.mock.method(device.ffmpeg, 'convertH264ToJpeg', async () => pending.promise);
  let image = Buffer.from([0xff, 0xd8, 2, 0xff, 0xd9]);
  let upstream = context.mock.method(device, 'get', async () => ({ camera_snapshot: image }));
  let request = requestSnapshot(device);
  await device.update({ streaming_protocols: ['PROTOCOL_NEXUSTALK'], nest_google_device_uuid: 'REPLACEMENT_CAMERA' });
  pending.resolve(Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]));
  assert.match((await request).error.message, /Unable to obtain/);
  assert.equal(upstream.mock.callCount(), 0);
  assert.equal((await requestSnapshot(device)).snapshot, image);
  assert.equal(upstream.mock.calls[0].arguments[0].uuid, 'REPLACEMENT_CAMERA');
});

for (let data of [{ streaming_enabled: false }, { online: false }, { migrating: true }]) {
  test('a snapshot availability change during conversion uses the existing resource image: ' + JSON.stringify(data), async (context) => {
    let { device } = await setup(context);
    await classes.camera.prototype.onUpdate.call(device, device.deviceData);
    let pending = Promise.withResolvers();
    context.mock.method(device.streamer, 'captureFrame', () => ({ data: Buffer.from([1]), isCurrent: () => true }));
    context.mock.method(device.ffmpeg, 'convertH264ToJpeg', async () => pending.promise);
    let upstream = context.mock.method(device, 'get', async () => {
      throw new Error('Unexpected API snapshot');
    });
    let request = requestSnapshot(device);
    await device.update(data);
    let image = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]);
    pending.resolve(image);
    let result = await request;
    assert.equal(result.error, null);
    assert.notDeepEqual(result.snapshot, image);
    assert.ok(result.snapshot.length > 0);
    assert.equal(upstream.mock.callCount(), 0);
  });
}

for (let action of ['shutdown', 'remove']) {
  test('a late converted snapshot cannot restart API work after ' + action, async (context) => {
    let { device } = await setup(context);
    await classes.camera.prototype.onUpdate.call(device, device.deviceData);
    let pending = Promise.withResolvers();
    let current = true;
    context.mock.method(device.streamer, 'captureFrame', () => ({ data: Buffer.from([1]), isCurrent: () => current }));
    context.mock.method(device.ffmpeg, 'convertH264ToJpeg', async () => pending.promise);
    let requests = 0;
    await HomeKitDevice.message(device.uuid, HomeKitDevice.GET, async () => {
      requests++;
      throw new Error('Unexpected API snapshot');
    });
    let request = requestSnapshot(device);
    await device[action]();
    current = false;
    pending.resolve(Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]));
    let result = await request;
    assert.match(result.error.message, /Unable to obtain/);
    assert.equal(result.snapshot, undefined);
    assert.equal(requests, 0);
  });
}

test('API snapshot failure completes the callback and a stale API route cannot return an image', async (context) => {
  let { device } = await setup(context);
  await classes.camera.prototype.onUpdate.call(device, device.deviceData);
  context.mock.method(device, 'get', async () => {
    throw new Error('Fixture API failure');
  });
  assert.match((await requestSnapshot(device)).error.message, /Unable to obtain/);
  let pending = Promise.withResolvers();
  device.get.mock.mockImplementation(async () => pending.promise);
  let request = requestSnapshot(device);
  await device.update({ nest_google_device_uuid: 'REPLACEMENT_CAMERA' });
  pending.resolve({ camera_snapshot: Buffer.from([0xff, 0xd8, 2, 0xff, 0xd9]) });
  assert.match((await request).error.message, /Unable to obtain/);
});

for (let name of ['camera', 'doorbell', 'floodlight']) {
  for (let protocol of ['PROTOCOL_WEBRTC', 'PROTOCOL_NEXUSTALK']) {
    test(name + ' shares overlapping video conversions and keeps later snapshots fresh for ' + protocol, async (context) => {
      let { device } = await setup(context, name, { streaming_protocols: [protocol] });
      await classes.camera.prototype.onUpdate.call(device, device.deviceData);
      let pending = Promise.withResolvers();
      let image = Buffer.from([0xff, 0xd8, 3, 0xff, 0xd9]);
      let capture = context.mock.method(device.streamer, 'captureFrame', () => ({ data: Buffer.from([1]), isCurrent: () => true }));
      let convert = context.mock.method(device.ffmpeg, 'convertH264ToJpeg', () => pending.promise);
      let upstream = context.mock.method(device, 'get', async () => {
        throw new Error('Unexpected API snapshot');
      });
      let requests = [requestSnapshot(device), requestSnapshot(device), requestSnapshot(device)];
      assert.equal(capture.mock.callCount(), 1);
      assert.equal(convert.mock.callCount(), 1);
      pending.resolve(image);
      for (let result of await Promise.all(requests)) {
        assert.equal(result.error, null);
        assert.equal(result.snapshot, image);
      }
      pending = Promise.withResolvers();
      let next = requestSnapshot(device);
      assert.equal(convert.mock.callCount(), 2);
      let fresh = Buffer.from([0xff, 0xd8, 4, 0xff, 0xd9]);
      pending.resolve(fresh);
      assert.equal((await next).snapshot, fresh);
      assert.equal(upstream.mock.callCount(), 0);
    });
  }
}

test('overlapping failed conversions share one API fallback', async (context) => {
  let { device } = await setup(context);
  await classes.camera.prototype.onUpdate.call(device, device.deviceData);
  let conversion = Promise.withResolvers();
  let api = Promise.withResolvers();
  context.mock.method(device.streamer, 'captureFrame', () => ({ data: Buffer.from([1]), isCurrent: () => true }));
  let convert = context.mock.method(device.ffmpeg, 'convertH264ToJpeg', () => conversion.promise);
  let upstream = context.mock.method(device, 'get', () => api.promise);
  let requests = [requestSnapshot(device), requestSnapshot(device)];
  conversion.reject(new Error('Fixture decoder failure'));
  await setImmediate();
  requests.push(requestSnapshot(device));
  assert.equal(convert.mock.callCount(), 1);
  assert.equal(upstream.mock.callCount(), 1);
  let image = Buffer.from([0xff, 0xd8, 5, 0xff, 0xd9]);
  api.resolve({ camera_snapshot: image });
  for (let result of await Promise.all(requests)) {
    assert.equal(result.error, null);
    assert.equal(result.snapshot, image);
  }
});

test('overlapping API failures complete all callbacks and permit a fresh retry', async (context) => {
  let { device } = await setup(context);
  let pending = Promise.withResolvers();
  let upstream = context.mock.method(device, 'get', () => pending.promise);
  let requests = [requestSnapshot(device), requestSnapshot(device)];
  assert.equal(upstream.mock.callCount(), 1);
  pending.reject(new Error('Fixture API failure'));
  for (let result of await Promise.all(requests)) {
    assert.match(result.error.message, /Unable to obtain/);
    assert.equal(result.snapshot, undefined);
  }
  pending = Promise.withResolvers();
  let retry = requestSnapshot(device);
  assert.equal(upstream.mock.callCount(), 2);
  let image = Buffer.from([0xff, 0xd8, 6, 0xff, 0xd9]);
  pending.resolve({ camera_snapshot: image });
  assert.equal((await retry).snapshot, image);
});

test('an old route response cannot deliver its image or clear the replacement shared request', async (context) => {
  let { device } = await setup(context);
  let old = Promise.withResolvers();
  let replacement = Promise.withResolvers();
  let upstream = context.mock.method(device, 'get', (request) => (request.uuid === 'DEVICE_CAMERA' ? old.promise : replacement.promise));
  let previous = [requestSnapshot(device), requestSnapshot(device)];
  await device.update({ nest_google_device_uuid: 'REPLACEMENT_CAMERA' });
  let current = [requestSnapshot(device)];
  old.resolve({ camera_snapshot: Buffer.from([0xff, 0xd8, 7, 0xff, 0xd9]) });
  for (let result of await Promise.all(previous)) {
    assert.match(result.error.message, /Unable to obtain/);
    assert.equal(result.snapshot, undefined);
  }
  current.push(requestSnapshot(device));
  assert.equal(upstream.mock.callCount(), 2);
  let image = Buffer.from([0xff, 0xd8, 8, 0xff, 0xd9]);
  replacement.resolve({ camera_snapshot: image });
  for (let result of await Promise.all(current)) {
    assert.equal(result.snapshot, image);
  }
});

for (let source of ['stream', 'API']) {
  for (let data of [{ streaming_enabled: false }, { online: false }, { migrating: true }]) {
    test(source + ' snapshot sharing retires across availability cycles: ' + JSON.stringify(data), async (context) => {
      let { device } = await setup(context);
      await classes.camera.prototype.onUpdate.call(device, device.deviceData);
      let pending = Promise.withResolvers();
      if (source === 'stream') {
        context.mock.method(device.streamer, 'captureFrame', () => ({ data: Buffer.from([1]), isCurrent: () => true }));
        context.mock.method(device.ffmpeg, 'convertH264ToJpeg', () => pending.promise);
      }
      let upstream = context.mock.method(device, 'get', () =>
        source === 'API' ? pending.promise : Promise.reject(new Error('Unexpected fallback')),
      );
      let requests = [requestSnapshot(device), requestSnapshot(device)];
      await device.update(data);
      await device.update({ streaming_enabled: true, online: true, migrating: false });
      let image = Buffer.from([0xff, 0xd8, 9, 0xff, 0xd9]);
      pending.resolve(source === 'stream' ? image : { camera_snapshot: image });
      for (let result of await Promise.all(requests)) {
        assert.match(result.error.message, /Unable to obtain/);
        assert.equal(result.snapshot, undefined);
      }
      assert.equal(upstream.mock.callCount(), source === 'API' ? 1 : 0);
    });
  }
}

for (let data of [{ streaming_enabled: false }, { online: false }, { migrating: true }]) {
  test('shared API rejection still returns camera-state images: ' + JSON.stringify(data), async (context) => {
    let { device } = await setup(context);
    let pending = Promise.withResolvers();
    context.mock.method(device, 'get', () => pending.promise);
    let requests = [requestSnapshot(device), requestSnapshot(device)];
    await device.update(data);
    pending.reject(new Error('Fixture API failure after state change'));
    for (let result of await Promise.all(requests)) {
      assert.equal(result.error, null);
      assert.ok(result.snapshot.length > 0);
    }
  });
}

for (let action of ['onShutdown', 'onRemove']) {
  for (let source of ['stream', 'API']) {
    test(action + ' retires shared ' + source + ' work and blocks new snapshot acquisition', async (context) => {
      let { device } = await setup(context);
      await classes.camera.prototype.onUpdate.call(device, device.deviceData);
      let pending = Promise.withResolvers();
      if (source === 'stream') {
        context.mock.method(device.streamer, 'captureFrame', () => ({ data: Buffer.from([1]), isCurrent: () => true }));
        context.mock.method(device.ffmpeg, 'convertH264ToJpeg', () => pending.promise);
      }
      let upstream = context.mock.method(device, 'get', () => pending.promise);
      let requests = [requestSnapshot(device), requestSnapshot(device)];
      let teardown = device[action]();
      assert.match((await requestSnapshot(device)).error.message, /Unable to obtain/);
      await teardown;
      let image = Buffer.from([0xff, 0xd8, 10, 0xff, 0xd9]);
      pending.resolve(source === 'stream' ? image : { camera_snapshot: image });
      for (let result of await Promise.all(requests)) {
        assert.match(result.error.message, /Unable to obtain/);
        assert.equal(result.snapshot, undefined);
      }
      assert.equal(upstream.mock.callCount(), source === 'API' ? 1 : 0);
    });
  }
}

test('shutdown during shared API promise handoff cannot deliver a retired image', async (context) => {
  let { device } = await setup(context);
  let pending = Promise.withResolvers();
  context.mock.method(device, 'get', () => pending.promise);
  let requests = [requestSnapshot(device), requestSnapshot(device)];
  pending.resolve({ camera_snapshot: Buffer.from([0xff, 0xd8, 11, 0xff, 0xd9]) });
  // The shared reader can finish first; delivery must still observe retirement.
  await Promise.resolve();
  await device.onShutdown();
  for (let result of await Promise.all(requests)) {
    assert.match(result.error.message, /Unable to obtain/);
    assert.equal(result.snapshot, undefined);
  }
});

test('shared stream snapshots recheck freshness during promise handoff', async (context) => {
  let { device } = await setup(context);
  await classes.camera.prototype.onUpdate.call(device, device.deviceData);
  let pending = Promise.withResolvers();
  let current = true;
  context.mock.method(device.streamer, 'captureFrame', () => ({ data: Buffer.from([1]), isCurrent: () => current }));
  context.mock.method(device.ffmpeg, 'convertH264ToJpeg', () => pending.promise);
  let requests = [requestSnapshot(device), requestSnapshot(device)];
  pending.resolve(Buffer.from([0xff, 0xd8, 12, 0xff, 0xd9]));
  await Promise.resolve();
  current = false;
  for (let result of await Promise.all(requests)) {
    assert.match(result.error.message, /Unable to obtain/);
    assert.equal(result.snapshot, undefined);
  }
});

test('snapshot sharing stays scoped to each camera', async (context) => {
  let first = (await setup(context)).device;
  let second = (await setup(context)).device;
  let firstRead = Promise.withResolvers();
  let secondRead = Promise.withResolvers();
  context.mock.method(first, 'get', () => firstRead.promise);
  context.mock.method(second, 'get', () => secondRead.promise);
  let requests = [requestSnapshot(first), requestSnapshot(second)];
  let firstImage = Buffer.from([0xff, 0xd8, 13, 0xff, 0xd9]);
  let secondImage = Buffer.from([0xff, 0xd8, 14, 0xff, 0xd9]);
  firstRead.resolve({ camera_snapshot: firstImage });
  secondRead.resolve({ camera_snapshot: secondImage });
  let results = await Promise.all(requests);
  assert.equal(results[0].snapshot, firstImage);
  assert.equal(results[1].snapshot, secondImage);
});
