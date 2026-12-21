// Verify camera mapping, real HAP services, snapshots and HomeKit privacy/recording state.
// Fixture setup remains local to the contract it supports.
import assert from 'node:assert/strict';
import { format, inspect } from 'node:util';
import { Buffer } from 'node:buffer';
import childProcess from 'node:child_process';
import { readFile } from 'node:fs/promises';
import hap from './helpers/homebridge-hap.js';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import HomeKitDevice from '../src/HomeKitDevice/HomeKitDevice.js';
import HomeKitHistory from '../src/HomeKitHistory/HomeKitHistory.js';
import HKSV from '../src/camera/hksv.js';
import HKSV3 from '../src/camera/hksv3.js';
import FFmpeg from '../src/camera/ffmpeg.js';
import Streamer from '../src/camera/streamer.js';
import { DATA_SOURCE, DEVICE_TYPE, TIMERS } from '../src/consts.js';
import { processConfig } from '../src/config.js';
import { importSource } from './helpers/import-source.js';
import { getResourceKey } from '../src/utils.js';
import { fixtures } from './helpers/discovery-fixtures.js';

// camera hap fixtures and contracts.
{
  // Exercise camera-family setup, characteristic controls, upstream state and removal with real HAP controllers.
  // Protocol transports and FFmpeg probes are isolated; source lifecycle and Streamer remain real.

  let C = hap.Characteristic;
  let transport =
    'data:text/javascript,' +
    encodeURIComponent(
      'import StreamTransport from ' +
        JSON.stringify(new URL('../src/camera/streamtransport.js', import.meta.url).href) +
        ';' +
        'export let latest; export default class extends StreamTransport {' +
        'constructor(...args) { super(...args); this.talkback.codec = this.constructor.TALKBACK_CODEC;' +
        'this.allowHEVC = args[0].allowHEVC; this.resolveOliveToken = args[0].resolveOliveToken; latest = this; }' +
        'async doOpen() { this.setState(StreamTransport.STATE.READY); }' +
        'async doClose() { this.setState(StreamTransport.STATE.CLOSED); } }',
    );
  let sourceTransport = await import(transport);
  let location = new URL('../src/plugins/camera.js', import.meta.url);
  let source = (await readFile(location, 'utf8')).replace(
    /from '(\.\.\/camera\/(?:webrtc|nexustalk)\.js)'/g,
    (match, specifier) => {
      let codec = specifier.includes('nexustalk') === true ? 'speex' : 'opus';
      let fixture =
        'import Base from ' + JSON.stringify(transport) + '; export default class extends Base { static TALKBACK_CODEC="' + codec + '"; }';
      return 'from ' + JSON.stringify('data:text/javascript,' + encodeURIComponent(fixture));
    },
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
    context.mock.method(FFmpeg.prototype, 'supportsDecoder', (codec) => codec === 'libfdk_aac' || codec === 'opus');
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
        video_rotation: 0,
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
    device.accessory = prepareAccessory?.(device.accessory, device) ?? device.accessory;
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
      // ADD forces an initial UPDATE even when no device fields changed.
      await device.message(HomeKitDevice.UPDATE, {}, { force: true });
    }
    return { device, writes };
  }

  for (let name of ['camera', 'doorbell', 'floodlight']) {
    test(name + ' retries ADD without replacing its controller or HAP services', async (context) => {
      let previousPlatform = HomeKitDevice.PLATFORM_NAME;
      HomeKitDevice.PLATFORM_NAME = 'camera-hap-test';
      context.after(() => {
        HomeKitDevice.PLATFORM_NAME = previousPlatform;
      });
      let { device } = await setup(context, name);
      let controller = device.controller;
      let services = [...device.accessory.services];
      let update = device.onUpdate.bind(device);
      let fail = true;
      context.mock.method(device, 'onUpdate', async (...args) => {
        if (fail === true) {
          fail = false;
          throw new Error('fabricated initial UPDATE failure');
        }
        return await update(...args);
      });
      await assert.rejects(device.add({ enableHistory: false }), /fabricated initial UPDATE failure/);
      assert.equal(await device.add({ enableHistory: false }), true);
      assert.equal(device.controller, controller);
      for (let service of services) {
        assert.ok(device.accessory.services.includes(service));
      }
    });
  }

  for (let [modernCamera, decoder, demuxer] of [[false, true, true], [true, false, true], [true, true, false], [true, true, true]]) {
    test('WebRTC HEVC offer for modernCamera=' + modernCamera + ', decoder=' + decoder + ', demuxer=' + demuxer, async (context) => {
      let { device } = await setup(context, 'camera', { modernCamera }, (accessory, camera) => {
        context.mock.method(camera.ffmpeg, 'supportsDecoder', (codec) => codec !== 'hevc' || decoder === true);
        context.mock.method(camera.ffmpeg, 'supportsDemuxer', (format) => format !== 'hevc' || demuxer === true);
        return accessory;
      });
      assert.equal(device.video instanceof HKSV3, modernCamera === true && HKSV3.isSupported(hap) === true);
      assert.equal(sourceTransport.latest.allowHEVC, device.video instanceof HKSV3 && decoder === true && demuxer === true);
    });
  }

  test('HKSV3 tiers match HAP resolution classes and bitrate limits', {
    skip: HKSV3.isSupported(hap) === false,
  }, async (context) => {
    // Meet both session minimums in this fixture so strict validation isolates the tier settings.
    let { device } = await setup(context, 'doorbell', { modernCamera: true, maxStreams: 6 });
    for (let ratio of [16 / 9, 4 / 3, 3 / 4, 9 / 16, 1]) {
      device.deviceData.aspect_ratio = ratio;
      let options = new HKSV3(device).controllerOptions;
      options.cameraCapabilities.strict = true;
      let controller = new hap.DoorbellController(options);
      // HAP assigns the class maximum as the peak, or the target bitrate for an unlisted size.
      let tiers = controller.streaming.tiers[0].tiers;
      assert.deepEqual([...tiers.values()].map((tier) => tier.peakBitrate), [1800, 800, 190]);
      for (let quality of ['optimised', 'low']) {
        device.deviceData.media_quality = quality;
        let reduced = new HKSV3(device).controllerOptions;
        reduced.cameraCapabilities.strict = true;
        let sensor = reduced.cameraCapabilities.videoSensors[0];
        assert.deepEqual(sensor.dimensions, options.cameraCapabilities.videoSensors[0].dimensions);
        let highPeak = ratio === 4 / 3 ? (quality === 'optimised' ? 1800 : 190) : 800;
        assert.equal(sensor.tiers[0].height === sensor.dimensions.height, highPeak === 1800);
        assert.ok(sensor.tiers[0].height <= sensor.dimensions.height);
        let reducedTiers = new hap.DoorbellController(reduced).streaming.tiers[0].tiers;
        assert.deepEqual([...reducedTiers.values()].map((tier) => tier.peakBitrate), [highPeak, 190, 190]);
        assert.deepEqual(sensor.tiers.map((tier) => tier.frameRate), [30, 30, 15]);
        assert.ok(sensor.tiers.every((tier) => tier.width % 2 === 0 && tier.height % 2 === 0));
        assert.ok(sensor.tiers[1].bitrate > sensor.tiers[2].bitrate);
      }
      delete device.deviceData.media_quality;
    }
  });

  for (let name of ['camera', 'doorbell', 'floodlight']) {
    test(name + ' opts into modern services only on a capable HAP host', async (context) => {
      let { device } = await setup(context, name, { modernCamera: true, aspect_ratio: 4 / 3 });
      let identity = device.accessory.UUID;
      assert.ok(device.video instanceof (HKSV3.isSupported(hap) === false ? HKSV : HKSV3));
      if (HKSV3.isSupported(hap) === false) {
        assertSingleVideoFragments(device);
        return;
      }
      assert.ok(device.accessory.getService(hap.Service.CameraMultiTierRTPStreamManagement));
      assert.ok(device.accessory.getService(hap.Service.CameraWebRTCStreamManagement));
      assert.ok(device.accessory.getService(hap.Service.CameraRecordingManagement));
      assert.equal(device.accessory.getService(hap.Service.CameraRTPStreamManagement), undefined);
      if (name === 'doorbell') {
        assert.ok(device.accessory.getService(hap.Service.Doorbell));
        device.controller.ringDoorbell();
      }
      let state = context.mock.method(device.controller, 'updateSourceState');
      await device.update({ streaming_enabled: false });
      assert.equal(state.mock.calls.at(-1).arguments[0], 'away');
      await device.update({ streaming_enabled: true });
      assert.equal(state.mock.calls.at(-1).arguments[0], 'available');
      assert.equal(device.streamer.isBuffering(), false);
      assert.equal(device.accessory.UUID, identity);
    });
  }

  for (let protocol of ['PROTOCOL_WEBRTC', 'PROTOCOL_NEXUSTALK']) {
    test('camera setup reports the active video mode once for ' + protocol, async (context) => {
      let details = [];
      let battery = protocol === 'PROTOCOL_WEBRTC';
      let data = { modernCamera: true, streaming_protocols: [protocol], model: battery === true ? 'Camera (battery)' : 'Camera' };
      await setup(context, 'camera', data, (accessory, camera) => {
        context.mock.method(camera, 'postSetupDetail', (message) => details.push(message));
        return accessory;
      });
      let modern = protocol === 'PROTOCOL_WEBRTC' && classes.camera.supportsHKSV3(hap) === true;
      let expected = 'HomeKit Secure Video' + (modern === true ? ' 3' : '') + (battery === true ? ' (on battery)' : '');
      assert.deepEqual(details.filter((line) => line.includes('HomeKit')), [expected]);
      assert.deepEqual(details.filter((line) => line === 'Two-way audio'), ['Two-way audio']);
      assert.equal(details.at(-1), expected);
    });
  }

  for (let [protocols, speaker, microphone, expected] of [
    [['PROTOCOL_NEXUSTALK'], true, true, false],
    [['PROTOCOL_NEXUSTALK', 'PROTOCOL_WEBRTC'], true, true, true],
    [['PROTOCOL_WEBRTC'], false, true, false],
    [['PROTOCOL_WEBRTC'], true, false, false],
  ]) {
    test('talkback without Speex for ' + protocols.join('/') + ' speaker=' + speaker + ' mic=' + microphone, async (context) => {
      let details = [];
      let data = { streaming_protocols: protocols, has_speaker: speaker, has_microphone: microphone };
      await setup(context, 'camera', data, (accessory, camera) => {
        context.mock.method(camera.ffmpeg, 'supportsEncoder', (codec) => codec !== 'libspeex');
        context.mock.method(camera, 'postSetupDetail', (message) => details.push(message));
        return accessory;
      });
      assert.equal(details.includes('Two-way audio'), expected);
    });
  }

  for (let accelerated of [true, false]) {
    test('setup reports hardware acceleration only for the active encoder, available=' + accelerated, async (context) => {
      let details = [];
      let modern = classes.camera.supportsHKSV3(hap);
      let format = modern === true ? 'hevc' : 'h264';
      context.mock.method(FFmpeg.prototype, 'supportsHardwareEncoder', (name) => name === format && accelerated);
      context.mock.method(FFmpeg.prototype, 'getVideoEncoderOptions', () => ({ codec: 'fixture' }));
      let data = { modernCamera: true, ffmpeg: { valid: true, binary: 'fixture', hwaccel: true } };
      await setup(context, 'doorbell', data, (accessory, camera) => {
        context.mock.method(camera, 'postSetupDetail', (message) => details.push(message));
        return accessory;
      });
      assert.equal(details.includes('Hardware video acceleration'), accelerated);
    });
  }

  for (let name of ['camera', 'doorbell', 'floodlight']) {
    test(name + ' modern controls apply one device command across both operating services', {
      skip: HKSV3.isSupported(hap) === false,
    }, async (context) => {
      let { device, writes } = await setup(context, name, {
        modernCamera: true, status_led_brightness: 'low', night_vision_mode: 'auto',
      });
      let global = device.accessory.getService(hap.Service.CameraGlobalOperatingMode);
      let operating = device.controller.recordingManagement.operatingModeService;
      let indicator = global.getCharacteristic(C.CameraOperatingModeIndicator);
      assert.equal(Boolean(indicator.value), false);
      await indicator.handleSetRequest(C.CameraOperatingModeIndicator.ENABLE, {});
      assert.deepEqual(writes, [{ uuid: 'DEVICE_CAMERA', status_led_brightness: 'auto' }]);
      assert.equal(Boolean(operating.getCharacteristic(C.CameraOperatingModeIndicator).value), true);
      assert.equal(global.testCharacteristic(C.NightVision), true);
      await global.getCharacteristic(C.NightVision).handleSetRequest(false, {});
      await global.getCharacteristic(C.HomeKitCameraActive).handleSetRequest(C.HomeKitCameraActive.OFF, {});
      assert.deepEqual(writes.slice(1), [
        { uuid: 'DEVICE_CAMERA', night_vision_mode: 'off' },
        { uuid: 'DEVICE_CAMERA', streaming_enabled: false },
      ]);
      assert.equal(operating.getCharacteristic(C.HomeKitCameraActive).value, C.HomeKitCameraActive.OFF);
      await device.update({ status_led_brightness: 'auto', night_vision_mode: 'off' });
      await operating.getCharacteristic(C.NightVision).handleSetRequest(true, {});
      assert.equal(global.getCharacteristic(C.NightVision).value, true);
      assert.equal(writes.length, 4);
      device.set = async () => {
        throw new Error('fixture command failed');
      };
      await assert.rejects(indicator.handleSetRequest(C.CameraOperatingModeIndicator.DISABLE, {}));
      assert.equal(Boolean(operating.getCharacteristic(C.CameraOperatingModeIndicator).value), true);
      device.controller.emit('operating-mode-change', { field: 'nightVision', reason: 'restore', value: true });
      assert.equal(global.getCharacteristic(C.NightVision).value, false);
      assert.equal(operating.getCharacteristic(C.HomeKitCameraActive).value, C.HomeKitCameraActive.OFF);
      assert.equal(writes.length, 4);
    });
  }

  for (let protocol of ['PROTOCOL_WEBRTC', 'PROTOCOL_NEXUSTALK']) {
    test('modern recovery follows only the current active source over ' + protocol, {
      skip: HKSV3.isSupported(hap) === false,
    }, async (context) => {
      let { device } = await setup(context, 'camera', { modernCamera: true, has_speaker: false, streaming_protocols: [protocol] });
      let transport = sourceTransport.latest;
      let states = transport.constructor.STATE;
      let notify = context.mock.method(device.controller, 'updateSourceState');
      transport.setState(states.RECONNECTING);
      assert.equal(notify.mock.callCount(), 0);
      transport.setState(states.READY);
      context.mock.method(device.streamer, 'isStreaming', () => true);
      transport.setState(states.RECONNECTING);
      assert.deepEqual(notify.mock.calls[0].arguments, ['recovering']);
      transport.setState(states.READY);
      await device.update({ streaming_enabled: false });
      assert.deepEqual(notify.mock.calls.at(-1).arguments, ['away']);
      transport.setState(states.RECONNECTING);
      assert.deepEqual(notify.mock.calls.at(-1).arguments, ['away']);
      await device.update({ streaming_enabled: true, streaming_protocols: ['PROTOCOL_WEBRTC', 'PROTOCOL_NEXUSTALK'] });
      assert.notEqual(sourceTransport.latest, transport);
      notify.mock.resetCalls();
      transport.setState(states.READY);
      transport.setState(states.RECONNECTING);
      assert.equal(notify.mock.callCount(), 0);
    });
  }

  test('an outgoing source cannot bring HKSV3 back while HAP is releasing its tiers', {
    skip: HKSV3.isSupported(hap) === false,
  }, async (context) => {
    let { device } = await setup(context, 'camera', { modernCamera: true, has_speaker: false });
    let transport = sourceTransport.latest;
    let states = transport.constructor.STATE;
    transport.setState(states.READY);
    context.mock.method(device.streamer, 'isStreaming', () => true);
    let update = device.controller.updateSourceState.bind(device.controller);
    let notify = context.mock.method(device.controller, 'updateSourceState', (state) => {
      update(state);
      if (state === 'away') {
        transport.setState(states.RECONNECTING);
      }
    });
    await device.update({ streaming_protocols: ['PROTOCOL_NEXUSTALK'] });
    assert.deepEqual(notify.mock.calls.map((call) => call.arguments[0]), ['away', 'available']);
    assert.notEqual(sourceTransport.latest, transport);
  });

  test('a remote HKSV3 view acquires an idle source before tier demand and releases it after the last viewer', {
    skip: HKSV3.isSupported(hap) === false,
  }, async (context) => {
    let { device } = await setup(context, 'doorbell', { modernCamera: true });
    let source = device.streamer;
    let remote = { where: 'away', sessionIdentifier: 'remote' };
    let local = { where: 'home', sessionIdentifier: 'local', tierId: 1 };
    assert.equal(source.hasActiveStreams(), false);
    device.controller.emit('live-view-started', remote);
    assert.equal(source.isBuffering(), true);
    await setImmediate();
    assert.equal(sourceTransport.latest.ready, true);
    device.controller.emit('live-view-started', local);
    device.controller.emit('live-view-ended', remote);
    assert.equal(source.isBuffering(), true);
    device.controller.emit('live-view-ended', local);
    await setImmediate();
    assert.equal(source.hasActiveStreams(), false);
    assert.equal(sourceTransport.latest.closed, true);

    await source.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
    device.controller.emit('live-view-started', remote);
    device.controller.emit('live-view-ended', remote);
    assert.equal(source.isBuffering(), true);
    await source.onMessage(Streamer.MESSAGE_TYPE.STOP_BUFFER);

    // An unsuccessful early open must not hold the source after dismissal.
    context.mock.method(sourceTransport.latest, 'open', async () => false, { times: 1 });
    device.controller.emit('live-view-started', remote);
    await setImmediate();
    device.controller.emit('live-view-ended', remote);
    await setImmediate();
    assert.equal(source.hasActiveStreams(), false);
    device.controller.emit('live-view-started', remote);
    await setImmediate();
    assert.equal(sourceTransport.latest.ready, true);
    device.controller.emit('live-view-ended', remote);
    await setImmediate();
    assert.equal(source.hasActiveStreams(), false);
  });

  test('remote HKSV3 tier requests reach the same idle source without waiting for another tier', {
    skip: HKSV3.isSupported(hap) === false,
  }, async (context) => {
    let { device } = await setup(context, 'doorbell', { modernCamera: true });
    let { streaming, videoSensors } = device.video.controllerOptions.cameraCapabilities;
    let remote = { where: 'away', sessionIdentifier: 'remote' };
    device.controller.emit('live-view-started', remote);
    await setImmediate();
    let pending = Promise.withResolvers();
    let requests = [];
    let releases = [];
    let fail = context.mock.fn();
    let source = context.mock.method(device.streamer, 'onMessage', (action, request) => {
      assert.equal(action, Streamer.MESSAGE_TYPE.START_LIVE);
      requests.push(request);
      return pending.promise;
    });
    for (let tier of videoSensors[0].tiers) {
      streaming.delegate.tierDemandStarted({ tier, defer: (fn) => releases.push(fn), fail }, new AbortController().signal);
    }
    await setImmediate();
    assert.equal(requests.length, 3);
    assert.equal(new Set(requests.map((request) => request.sessionID)).size, 3);
    assert.ok(requests.every((request) => request.options.startupBufferMs === 1000));
    for (let release of releases) {
      release();
    }
    pending.resolve(undefined);
    await setImmediate();
    assert.equal(fail.mock.callCount(), 0);
    source.mock.restore();
    device.controller.emit('live-view-ended', remote);
    await setImmediate();
    assert.equal(device.streamer.hasActiveStreams(), false);
  });

  test('motion stays on the accessory sensor when the controller has no recording delegate', async (context) => {
    let { device } = await setup(context, 'camera', { ffmpeg: { valid: false } });
    assert.equal(device.controller.recordingManagement, undefined);
    let report = context.mock.fn();
    device.controller.updateMotionDetected = report;
    let motion = device.motionService.getCharacteristic(C.MotionDetected);
    await device.update({ events: [{ start_time: Date.now(), types: ['motion'] }] });
    assert.equal(motion.value, true);
    await device.message(HomeKitDevice.TIMER, { timer: TIMERS.MOTION_COOLDOWN.name });
    assert.equal(motion.value, false);
    assert.equal(report.mock.callCount(), 0);
  });

  test('HKSV3 honours Motion Enabled through the controller and clears motion after cooldown', {
    skip: HKSV3.isSupported(hap) === false,
  }, async (context) => {
    let { device } = await setup(context, 'doorbell', { modernCamera: true });
    let report = context.mock.method(device.controller, 'updateMotionDetected');
    let motion = device.motionService.getCharacteristic(C.MotionDetected);
    let enabled = device.motionService.getCharacteristic(C.MotionEnabled);
    let now = Date.now();
    await enabled.handleSetRequest(false, {});
    await device.update({ events: [{ start_time: now, types: ['motion'] }] });
    assert.equal(motion.value, false);
    assert.deepEqual(report.mock.calls.at(-1).arguments, [true]);
    await enabled.handleSetRequest(true, {});
    await device.update({ events: [{ start_time: now + 1, types: ['motion'] }] });
    assert.equal(motion.value, true);
    await device.message(HomeKitDevice.TIMER, { timer: TIMERS.MOTION_COOLDOWN.name });
    assert.deepEqual(report.mock.calls.at(-1).arguments, [false]);
    assert.equal(motion.value, false);
  });

  test('HKSV3 snapshots use fresh tier pictures and fall back to retained H.264 or HEVC', {
    skip: HKSV3.isSupported(hap) === false,
  }, async (context) => {
    let { device } = await setup(context, 'camera', { modernCamera: true });
    let snapshot = device.video.controllerOptions.cameraCapabilities.snapshot;
    let movie = Buffer.from('tier');
    let data = Buffer.from('retained');
    let capture = context.mock.method(device.streamer, 'captureFrame', () => ({ data, format: 'h264', isCurrent: () => true }));
    context.mock.method(device.ffmpeg, 'supportsDecoder', () => true);
    context.mock.method(device.ffmpeg, 'supportsDemuxer', () => true);
    let convert = context.mock.method(device.ffmpeg, 'convertToJpeg', async (bytes) => bytes);
    let size = { width: 320, height: 240 };
    let request = { ...size, keyframe: { age: 100, movie } };
    assert.equal(await snapshot(request), movie);
    assert.deepEqual(convert.mock.calls[0].arguments, [movie, { format: 'mov', ...size }]);
    assert.equal(capture.mock.callCount(), 0);
    assert.equal(await snapshot({ ...size, keyframe: { age: 3000, movie } }), data);
    assert.deepEqual(convert.mock.calls[1].arguments, [data, { format: 'h264', ...size }]);
    capture.mock.mockImplementationOnce(() => ({ data, format: 'hevc', isCurrent: () => true }));
    convert.mock.mockImplementationOnce(async () => {
      throw new Error('bad picture');
    });
    assert.equal(await snapshot(request), data);
    assert.equal(capture.mock.callCount(), 2);
    assert.deepEqual(convert.mock.calls[3].arguments, [data, { format: 'hevc', ...size }]);
  });

  for (let modernCamera of [false, true]) {
    test((modernCamera === true ? 'HKSV3' : 'HKSV') + ' shows the offline image during snapshot outages and retries on the next request', {
      skip: modernCamera === true && HKSV3.isSupported(hap) === false,
    }, async (context) => {
      let { device } = await setup(context, 'doorbell', { modernCamera });
      let image = Buffer.from('fresh');
      let get = context.mock.method(device, 'get', async ({ uuid }) => ({ uuid, camera_snapshot: undefined }));
      let snapshot = modernCamera === true
        ? () => device.video.controllerOptions.cameraCapabilities.snapshot({})
        : async () => {
          let result = await requestSnapshot(device);
          assert.equal(result.error, null);
          return result.snapshot;
        };
      let offline = await snapshot();
      assert.equal(offline.readUInt16BE(), 0xffd8);
      assert.deepEqual(await snapshot(), offline);
      get.mock.mockImplementation(async ({ uuid }) => ({ uuid, camera_snapshot: image }));
      assert.equal(await snapshot(), image);
      assert.equal(get.mock.callCount(), 3);
    });
  }

  test('concurrent API snapshots share one read and one conversion per size', async (context) => {
    let { device } = await setup(context);
    let image = Buffer.from('original');
    let get = context.mock.method(device, 'get', async () => ({ camera_snapshot: image }));
    context.mock.method(device.ffmpeg, 'supportsDecoder', () => true);
    let convert = context.mock.method(device.ffmpeg, 'convertToJpeg', async (bytes, { format, width }) => {
      assert.equal(bytes, image);
      assert.equal(format, 'mjpeg');
      return Buffer.from(String(width));
    });
    let pictures = await Promise.all([320, 640, 320].map((width) => device.handleSnapshotRequest({ width, height: 240 })));
    assert.deepEqual(pictures.map((picture) => picture.toString()), ['320', '640', '320']);
    assert.equal(get.mock.callCount(), 1);
    assert.equal(convert.mock.callCount(), 2);
  });

  test('cancelling one resized snapshot leaves a second viewer on the same conversion', async (context) => {
    let { device } = await setup(context);
    let pending = Promise.withResolvers();
    let viewer = new AbortController();
    context.mock.method(device, 'get', async () => ({ camera_snapshot: Buffer.from('original') }));
    context.mock.method(device.ffmpeg, 'supportsDecoder', () => true);
    let convert = context.mock.method(device.ffmpeg, 'convertToJpeg', () => pending.promise);
    let size = { width: 640, height: 480 };
    let first = device.handleSnapshotRequest(size, undefined, viewer.signal);
    let second = device.handleSnapshotRequest(size);
    await setImmediate();
    assert.equal(convert.mock.callCount(), 1);
    viewer.abort();
    await assert.rejects(first, { name: 'AbortError' });
    let resized = Buffer.from('resized');
    pending.resolve(resized);
    assert.equal(await second, resized);
  });

  test('a failed JPEG resize preserves the original image but a retired read cannot deliver it', async (context) => {
    let { device } = await setup(context);
    let image = Buffer.from('original');
    let pending = Promise.withResolvers();
    context.mock.method(device, 'get', async () => ({ camera_snapshot: image }));
    context.mock.method(device.ffmpeg, 'supportsDecoder', () => true);
    let convert = context.mock.method(device.ffmpeg, 'convertToJpeg', () => pending.promise);
    convert.mock.mockImplementationOnce(async () => {
      throw new Error('resize failed');
    });
    let size = { width: 640, height: 480 };
    assert.equal(await device.handleSnapshotRequest(size), image);
    let result = device.handleSnapshotRequest(size);
    await setImmediate();
    await device.update({ nest_google_device_uuid: 'NEW_CAMERA' });
    pending.resolve(image);
    await assert.rejects(result, /Unable to obtain/);
  });

  test('modern live view logs and snapshot cancellation respect individual viewers', {
    skip: HKSV3.isSupported(hap) === false,
  }, async (context) => {
    let { device } = await setup(context, 'camera', { modernCamera: true });
    let debug = context.mock.fn();
    let info = [];
    let warnings = [];
    device.log = { debug, info: (...args) => info.push(format(...args)), warn: (...args) => warnings.push(format(...args)) };
    device.controller.emit('live-view-started', { where: 'home', tierId: 2, sessionIdentifier: 'private' });
    device.controller.emit('live-view-started', { where: 'away', sessionIdentifier: 'remote' });
    device.controller.emit('live-view-ended', { where: 'away', sessionIdentifier: 'remote' });
    assert.deepEqual(info, ['Starting live stream from "camera"']);
    assert.deepEqual(debug.mock.calls.map((call) => format(...call.arguments)), [
      'HomeKit live view for "camera" (home, RTP, medium tier)',
      'HomeKit live view for "camera" (away, WebRTC answer accepted)',
    ]);
    device.controller.emit('live-view-ended', { where: 'home', tierId: 2, sessionIdentifier: 'private' });
    device.controller.emit('live-view-started', { where: 'away', sessionIdentifier: 'remote' });
    device.controller.emit('live-view-ended', { where: 'away', sessionIdentifier: 'remote' });
    device.controller.emit('recording-started', { tierIds: [1], sensorUUID: 'private' });
    for (let outcome of ['ended', 'cancelled', 'gap', 'failed']) {
      device.controller.emit('recording-ended', { outcome, segments: 3, sensorUUID: 'private' });
    }
    assert.deepEqual(info, [
      'Starting live stream from "camera"',
      'Live stream stopped on "camera"',
      'Starting live stream from "camera"',
      'Live stream stopped on "camera"',
      'Started recording from "camera"',
      'Recording session ended for "camera"',
      'Recording stopped for "camera"',
    ]);
    assert.deepEqual(warnings, ['Recording interrupted for "camera" due to a gap in the video', 'Recording failed for "camera"']);
    assert.doesNotMatch(JSON.stringify(debug.mock.calls.map((call) => call.arguments)), /private/);
    device.controller.emit('snapshot-refused', { cause: 'switched-off' });
    assert.deepEqual(debug.mock.calls.at(-1).arguments.slice(1), ['camera', 'switched-off']);
    let snapshot = device.video.controllerOptions.cameraCapabilities.snapshot;
    let pending = Promise.withResolvers();
    let get = context.mock.method(device, 'get', () => pending.promise);
    let viewer = new AbortController();
    let first = snapshot({}, viewer.signal);
    let second = snapshot({});
    viewer.abort();
    await assert.rejects(first, { name: 'AbortError' });
    let image = Buffer.from('shared');
    pending.resolve({ camera_snapshot: image });
    assert.equal(await second, image);
    assert.equal(get.mock.callCount(), 1);
    pending = Promise.withResolvers();
    pending.resolve({});
    await assert.rejects(snapshot({}), /Unable to obtain/);
    pending = Promise.withResolvers();
    let last = snapshot({});
    let shutdown = device.onShutdown();
    pending.resolve({ camera_snapshot: image });
    let offline = await last;
    assert.equal(offline.readUInt16BE(), 0xffd8);
    await shutdown;
  });

  test('NexusTalk can use modern video when FFmpeg can convert Opus to Speex', async (context) => {
    context.mock.method(FFmpeg.prototype, 'supportsMuxer', (format) => format === 'ogg');
    context.mock.method(FFmpeg.prototype, 'supportsDemuxer', (format) => format === 'ogg');
    let { device } = await setup(context, 'doorbell', { modernCamera: true, streaming_protocols: ['PROTOCOL_NEXUSTALK'] });
    let modern = classes.camera.supportsHKSV3(hap);
    assert.equal(device.accessory.getService(hap.Service.CameraRTPStreamManagement) === undefined, modern);
    assert.ok(device.accessory.getService(hap.Service.CameraRecordingManagement));
    if (modern === true) {
      assert.ok(device.accessory.getService(hap.Service.CameraMultiTierRTPStreamManagement));
      assert.equal(typeof device.video.controllerOptions.cameraCapabilities.streaming.delegate.talkbackStarted, 'function');
    }
  });

  test('NexusTalk retains H.264 when the talkback converter is unavailable', async (context) => {
    let probe = context.mock.method(FFmpeg.prototype, 'getVideoEncoderOptions', () => ({ codec: 'libx265' }));
    let { device } = await setup(context, 'doorbell', { modernCamera: true, streaming_protocols: ['PROTOCOL_NEXUSTALK'] });
    assert.equal(probe.mock.callCount(), 0);
    assertSingleVideoFragments(device);
    assert.ok(device.accessory.getService(hap.Service.CameraRTPStreamManagement));
    assert.ok(device.accessory.getService(hap.Service.CameraRecordingManagement));
    assert.ok(device.accessory.getService(hap.Service.Speaker));
  });

  for (let modernCamera of [undefined, false, true]) {
    test('H.264 remains available without an HEVC encoder with modernCamera=' + modernCamera, async (context) => {
      let probe = context.mock.method(FFmpeg.prototype, 'getVideoEncoderOptions', () => undefined);
      let { device } = await setup(context, 'doorbell', { modernCamera, aspect_ratio: 4 / 3 });
      assert.ok(device.video instanceof HKSV);
      assert.equal(probe.mock.callCount(), modernCamera === true && classes.camera.supportsHKSV3(hap) === true ? 1 : 0);
      assertSingleVideoFragments(device);
      assert.ok(device.accessory.getService(hap.Service.Doorbell));
      assert.ok(device.accessory.getService(hap.Service.CameraRecordingManagement));
    });
  }

  if (HKSV3.isSupported(hap) === true) {
    for (let cache of ['legacy', 'current', 'disabled']) {
      test('HKSV3 restores a ' + cache + ' motion sensor without characteristic warnings', async (context) => {
        let warnings = [];
        let sensor = undefined;
        let types = [C.MotionEnabled, C.ContributingSensors];
        let { device } = await setup(context, 'doorbell', { modernCamera: true }, (accessory) => {
          let motion = accessory.addService(hap.Service.MotionSensor, '', 1);
          if (cache === 'disabled') {
            motion.updateCharacteristic(C.MotionEnabled, false);
          }
          let saved = hap.Accessory.serialize(accessory);
          if (cache === 'legacy') {
            // HAP 2.3 saved the optional list before these two types existed.
            let service = saved.services.find((entry) => entry.UUID === motion.UUID);
            service.optionalCharacteristics = service.optionalCharacteristics.filter(
              (item) => types.every((type) => type.UUID !== item.UUID),
            );
          }
          let restored = hap.Accessory.deserialize(saved);
          sensor = restored.getServiceById(hap.Service.MotionSensor, 1);
          sensor.on('characteristic-warning', (warning) => warnings.push(warning.characteristic.displayName));
          return restored;
        });
        assert.equal(device.motionService, sensor);
        assert.deepEqual(warnings, []);
        for (let type of types) {
          assert.equal(sensor.optionalCharacteristics.filter((item) => item.UUID === type.UUID).length, 1);
          assert.equal(sensor.testCharacteristic(type), true);
        }
        assert.equal(sensor.getCharacteristic(C.MotionEnabled).value, cache !== 'disabled');
      });
    }

    for (let modernCamera of [true, false]) {
      test('cached doorbell switches camera services with modernCamera=' + modernCamera, async (context) => {
        let cached = undefined;
        let { device } = await setup(context, 'doorbell', { modernCamera }, (accessory, camera) => {
          let options = modernCamera === true ? new HKSV(camera).controllerOptions : new HKSV3(camera).controllerOptions;
          accessory.configureController(new hap.DoorbellController(options));
          let restored = hap.Accessory.deserialize(hap.Accessory.serialize(accessory));
          cached = { uuid: restored.UUID, doorbell: restored.getService(hap.Service.Doorbell) };
          return restored;
        });
        assert.equal(device.accessory.UUID, cached.uuid);
        assert.equal(device.accessory.getService(hap.Service.Doorbell), cached.doorbell);
        assert.equal(device.accessory.getService(hap.Service.CameraMultiTierRTPStreamManagement) !== undefined, modernCamera);
        assert.equal(device.accessory.getService(hap.Service.CameraRTPStreamManagement) === undefined, modernCamera);
        let active = device.controller.recordingManagement.operatingModeService.getCharacteristic(C.HomeKitCameraActive);
        await active.handleSetRequest(C.HomeKitCameraActive.OFF);
        await device.update({ streaming_enabled: false });
        await device.update({ streaming_enabled: true });
        assert.equal(device.controller.streamingAllowed, false);
        assert.equal(device.controller.recordingAllowed, false);
      });
    }
  }

  function assertSingleVideoFragments(device) {
    for (let [service, characteristic] of [
      [hap.Service.CameraRTPStreamManagement, C.SupportedVideoStreamConfiguration],
      [hap.Service.CameraRecordingManagement, C.SupportedVideoRecordingConfiguration],
    ]) {
      let encoded = Buffer.from(device.accessory.getService(service).getCharacteristic(characteristic).value, 'base64');
      // The outer TLV8 header gives the type and the length of the first codec fragment.
      assert.equal(encoded[0], 1);
      assert.equal(encoded[1], encoded.length - 2, characteristic.name + ' must fit in one TLV8 fragment');
    }
  }

  // Exercise the advertised controller options for every camera-family plugin.
  for (let name of ['camera', 'doorbell', 'floodlight']) {
    for (let [ratio, live, recording] of [
      [16 / 9, ['2560x1440', '1920x1080', '1280x720', '960x540', '640x360', '320x180'], ['1920x1080', '1280x720', '960x540']],
      [
        4 / 3,
        ['1920x1440', '1600x1200', '1440x1080', '1280x960', '1152x864', '1024x768', '960x720', '640x480', '512x384', '480x360', '320x240'],
        ['1600x1200', '1280x960', '960x720'],
      ],
      [3 / 4, ['960x1280', '768x1024', '480x640', '360x480', '240x320', '320x240'], ['960x1280', '768x1024', '480x640', '1280x720']],
      [9 / 16, ['1080x1920', '720x1280', '540x960', '360x640', '180x320'], ['1080x1920', '720x1280', '540x960']],
      [1, ['1440x1440', '1080x1080', '720x720', '540x540', '480x480', '320x320'], ['1440x1440', '1080x1080', '720x720']],
    ]) {
      test(name + ' advertises live and HKSV modes for aspect ratio ' + ratio, async (context) => {
        let { device } = await setup(context, name, { aspect_ratio: ratio });
        let options = device.video.controllerOptions;
        let modes = (sizes) => sizes.map((size) => [...size.split('x').map(Number), 30]);
        assertSingleVideoFragments(device);
        let expectedLive = modes(live);
        expectedLive.push([320, 240, 15]);
        assert.deepEqual(options.streamingOptions.video.resolutions, expectedLive);
        assert.deepEqual(options.recording.options.video.resolutions, modes(recording));
      });
    }
  }

  // Synthetic HAP recording selections at the previous 30 fps maxima for these two aspect ratios.
  for (let [name, ratio, resolution, selected] of [
    [
      'doorbell', 4 / 3, [1600, 1200, 30],
      'AR0BBKAPAAACCAEAAAAAAAAAAwsBAQACBgEEoA8AAAIkAQEAAhIBAQECAQIDBNwFAAAEBKAPAAADCwECQAYCArAEAwEeAxQBAQACDwEBAQIBAAMBAQQEIAAAAA==',
    ],
    [
      'camera', 16 / 9, [1920, 1080, 30],
      'AR0BBKAPAAACCAEAAAAAAAAAAwsBAQACBgEEoA8AAAIkAQEAAhIBAQECAQIDBNwFAAAEBKAPAAADCwECgAcCAjgEAwEeAxQBAQACDwEBAQIBAAMBAQQEIAAAAA==',
    ],
  ]) {
    test('inferred quality preserves the cached HKSV selection and live modes for ' + name, async (context) => {
      let previous = await setup(context, name, { aspect_ratio: ratio });
      let management = previous.device.controller.recordingManagement;
      await management.recordingManagementService.getCharacteristic(C.SelectedCameraRecordingConfiguration).handleSetRequest(selected);
      let saved = management.serialize();
      let { device } = await setup(context, name, { aspect_ratio: ratio, media_quality: 'optimised', media_quality_inferred: true });
      assert.deepEqual(
        device.video.controllerOptions.streamingOptions.video.resolutions,
        previous.device.video.controllerOptions.streamingOptions.video.resolutions,
      );
      let replay = context.mock.method(device.video, 'updateRecordingConfiguration');
      device.controller.recordingManagement.deserialize(saved);
      assert.deepEqual(replay.mock.calls.at(-1).arguments[0].videoCodec.resolution, resolution);
      if (HKSV3.isSupported(hap) === true) {
        let sensor = new HKSV3(device).controllerOptions.cameraCapabilities.videoSensors[0];
        assert.equal(sensor.tiers[0].height, ratio === 4 / 3 ? 1200 : 720);
      }
    });
  }

  test('Optimised widescreen cameras offer 720p for live and recording with the Watch mode intact', async (context) => {
    let { device } = await setup(context, 'camera', { aspect_ratio: 16 / 9, media_quality: 'optimised' });
    let options = device.video.controllerOptions;
    assert.deepEqual(options.streamingOptions.video.resolutions[0], [1280, 720, 30]);
    assert.deepEqual(options.streamingOptions.video.resolutions.at(-1), [320, 240, 15]);
    assert.deepEqual(options.recording.options.video.resolutions, [[1280, 720, 30], [960, 540, 30]]);
    device.deviceData.media_quality = 'unknown';
    assert.equal(device.video.controllerOptions.streamingOptions.video.resolutions[0][0], 1280);
    assert.equal(new HKSV(device).controllerOptions.streamingOptions.video.resolutions[0][0], 2560);
  });

  for (let [media_quality, height] of [['premium', 1200], ['optimised', 864], ['low', 384]]) {
    test('Camera quality caps legacy live and recording modes at ' + height, async (context) => {
      let { device } = await setup(context, 'doorbell', { aspect_ratio: 4 / 3, media_quality });
      let options = device.video.controllerOptions;
      assertSingleVideoFragments(device);
      for (let modes of [options.streamingOptions.video.resolutions, options.recording.options.video.resolutions]) {
        assert.deepEqual(modes[0], [height * 4 / 3, height, 30]);
        assert.ok(modes.every((mode) => mode[1] <= height));
      }
      assert.deepEqual(options.streamingOptions.video.resolutions.at(-1), [320, 240, 15]);
    });
  }

  for (let [media_quality, high, medium, rates] of [
    ['premium', [1600, 1200], [1440, 1080], [1700, 760, 180]],
    ['optimised', [1600, 1200], [640, 480], [1700, 180, 120]],
    ['low', [640, 480], [480, 360], [190, 150, 120]],
  ]) {
    test('4:3 HKSV3 uses HAP sizes at ' + media_quality, { skip: HKSV3.isSupported(hap) === false }, async (context) => {
      let { device } = await setup(context, 'doorbell', { modernCamera: true, aspect_ratio: 4 / 3, media_quality });
      let sensor = device.video.controllerOptions.cameraCapabilities.videoSensors[0];
      assert.deepEqual(sensor.dimensions, { width: 1600, height: 1200 });
      assert.deepEqual(sensor.tiers.map((tier) => [tier.width, tier.height, tier.bitrate, tier.use]), [
        [...high, rates[0], 'both'],
        [...medium, rates[1], 'view'],
        [320, 240, rates[2], 'view'],
      ]);
    });
  }

  for (let aspectRatio of [undefined, 0, NaN, Infinity, 100]) {
    test('invalid or unusable aspect ratio ' + aspectRatio + ' retains the widescreen fallback', async (context) => {
      let { device } = await setup(context, 'camera', { aspect_ratio: aspectRatio });
      let options = device.video.controllerOptions;
      assertSingleVideoFragments(device);
      device.deviceData.aspect_ratio = 16 / 9;
      let fallback = new HKSV(device).controllerOptions;
      assert.deepEqual(options.streamingOptions.video.resolutions, fallback.streamingOptions.video.resolutions);
      assert.deepEqual(options.recording.options.video.resolutions, fallback.recording.options.video.resolutions);
    });
  }

  test('portrait HKSV discards a stale selection and persists a replacement across restart', async (context) => {
    let { device } = await setup(context, 'doorbell', { aspect_ratio: 3 / 4 });
    let management = device.controller.recordingManagement;
    let previous = management.serialize();
    // Synthetic HAP TLV8 writes: motion, four-second fragments, H.264 Main and mono AAC-LC.
    // Model a cached 1280x720@24 selection from a different set of supported modes.
    previous.configurationHash.hash = 'obsolete';
    previous.selectedConfiguration =
      'AR0BBKAPAAACCAEAAAAAAAAAAwsBAQACBgEEoA8AAAIkAQEAAhIBAQECAQIDBNwFAAAEBKAPAAADCwECAAUCAtACAwEYAxQBAQACDwEBAQIBAAMBAQQEIAAAAA==';
    management.deserialize(previous);
    assert.equal(management.serialize().selectedConfiguration, undefined);

    // Simulate the hub selecting the landscape compatibility mode on this pairing.
    let selected =
      'AR0BBKAPAAACCAEAAAAAAAAAAwsBAQACBgEEoA8AAAIkAQEAAhIBAQECAQIDBNwFAAAEBKAPAAADCwECAAUCAtACAwEeAxQBAQACDwEBAQIBAAMBAQQEIAAAAA==';
    let update = context.mock.method(device.video, 'updateRecordingConfiguration');
    await management.recordingManagementService.getCharacteristic(C.SelectedCameraRecordingConfiguration).handleSetRequest(selected);
    assert.deepEqual(update.mock.calls.at(-1).arguments[0].videoCodec.resolution, [1280, 720, 30]);
    let saved = management.serialize();
    assert.equal(saved.selectedConfiguration, selected);
    let restarted = await setup(context, 'doorbell', { aspect_ratio: 3 / 4 });
    let replay = context.mock.method(restarted.device.video, 'updateRecordingConfiguration');
    restarted.device.controller.recordingManagement.deserialize(saved);
    assert.deepEqual(replay.mock.calls.at(-1).arguments[0].videoCodec.resolution, [1280, 720, 30]);
  });

  test('unlisted aspect ratios retain proportional even dimensions', async (context) => {
    let { device } = await setup(context, 'camera', { aspect_ratio: 5 / 4 });
    let options = device.video.controllerOptions;
    assertSingleVideoFragments(device);
    assert.equal(options.streamingOptions.video.resolutions.length, 14);
    assert.deepEqual(options.streamingOptions.video.resolutions.at(-1), [320, 240, 15]);
    assert.deepEqual(options.streamingOptions.video.resolutions[0], [1800, 1440, 30]);
    assert.deepEqual(options.recording.options.video.resolutions[0], [1500, 1200, 30]);
  });

  for (let typeName of ['nest.resource.NestHelloResource', 'google.resource.GreenQuartzResource', 'google.resource.VenusResource']) {
    for (let chime of [undefined, {}, { chimeEnabled: false }, { chimeType: 'MECHANICAL', chimeEnabled: false }]) {
      test(typeName + ' retains doorbell discovery, controller and rings with chime=' + JSON.stringify(chime), async (context) => {
        let raw = {
          DEVICE_DOORBELL: {
            kind: 'DEVICE',
            source: DATA_SOURCE.PROTOBUF,
            value: {
              device_info: { typeName, pairerId: { resourceId: 'STRUCTURE_HOME' } },
              device_identity: { serialNumber: 'HELLO', softwareVersion: '1.0.0' },
              label: { label: 'Front Door' },
              streaming_protocol: {
                supportedProtocols: ['PROTOCOL_NEXUSTALK'],
                nexustalkConnectionParameters: { streamHost: 'camera.invalid' },
              },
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
        device.controller.doorbellService
          .getCharacteristic(C.ProgrammableSwitchEvent)
          .on('change', (event) => presses.push(event.newValue));
        await device.update({ events: [{ types: ['doorbell'], start_time: Date.now() }] });
        assert.deepEqual(presses, [C.ProgrammableSwitchEvent.SINGLE_PRESS]);
      });
    }
  }
  test('ordinary cameras retain camera classification without chime traits', () => {
    let raw = {
      DEVICE_CAMERA: {
        kind: 'DEVICE',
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
      assert.equal(controller.streamManagements[0].streamingIsDisabled(), false);
      let upstream = context.mock.method(device, 'get', async () => {
        throw new Error('Off camera must not request a snapshot');
      });
      let expected = await requestSnapshot(device);
      assert.deepEqual(await controller.handleSnapshotRequest(480, 640, name), expected.snapshot);
      assert.equal(upstream.mock.callCount(), 0);
      assert.equal(device.streamer.videoEnabled, false);
      assert.deepEqual(
        info.mock.calls.map((call) => call.arguments),
        [['Camera on "%s" was turned %s', name, 'off']],
      );
      await device.update({ streaming_enabled: false, battery_level: 79 });
      assert.equal(info.mock.callCount(), 1, 'unchanged power state must not repeat the log');
      assert.equal(controller.microphoneService.getCharacteristic(C.Mute).value, true);
      await device.update({ streaming_enabled: true, audio_enabled: true });
      assert.equal(service.getCharacteristic(C.HomeKitCameraActive).value, C.HomeKitCameraActive.ON);
      assert.equal(controller.streamManagements[0].streamingIsDisabled(), false);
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
      await device.video.updateRecordingActive(true);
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
    for (let enabled of [false, true]) {
      await device.update({ streaming_enabled: enabled });
      assert.equal(active.value, C.HomeKitCameraActive.OFF);
      assert.equal(device.controller.streamManagements[0].streamingIsDisabled(), true);
      await assert.rejects(
        device.controller.handleSnapshotRequest(480, 640, 'camera'),
        (error) => error === hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE,
      );
    }
    assert.equal(writes.length, 1, 'Google updates must not issue device commands');
  });

  test('HomeKit can request camera power on after Google disables it', async (context) => {
    let { device, writes } = await setup(context);
    device.set = HomeKitDevice.prototype.set;
    HomeKitDevice.message(device.uuid, HomeKitDevice.SET, async (values) => writes.push(values));
    await device.update({ streaming_enabled: false });
    let active = device.controller.recordingManagement.operatingModeService.getCharacteristic(C.HomeKitCameraActive);
    // HomeKit may send ON again when moving between viewing/recording modes.
    await active.handleSetRequest(C.HomeKitCameraActive.ON);
    assert.equal(device.deviceData.streaming_enabled, true);
    assert.equal(active.value, C.HomeKitCameraActive.ON);
    assert.equal(device.controller.streamManagements[0].streamingIsDisabled(), false);
    assert.deepEqual(writes, [{ uuid: 'DEVICE_CAMERA', streaming_enabled: true }]);
    await active.handleSetRequest(C.HomeKitCameraActive.ON);
    assert.equal(writes.length, 1, 'a repeated accepted power request must not send another command');
  });

  test('camera history reads finish before queued HomeKit power writes are dispatched', { timeout: 5000 }, async (context) => {
    let { device, writes } = await setup(context);
    device.set = HomeKitDevice.prototype.set;
    HomeKitDevice.message(device.uuid, HomeKitDevice.SET, async (values) => writes.push(values));
    let entered = Promise.withResolvers();
    let response = Promise.withResolvers();
    context.mock.method(device, 'get', async () => {
      entered.resolve();
      return response.promise;
    });
    let polling = device.message(HomeKitDevice.TIMER, { timer: TIMERS.CAMERA_EVENTS.name });
    await entered.promise;
    let active = device.controller.recordingManagement.operatingModeService.getCharacteristic(C.HomeKitCameraActive);
    let write = active.handleSetRequest(C.HomeKitCameraActive.OFF);
    await setImmediate();
    let writesDuringRead = writes.length;
    response.resolve({ camera_events: [] });
    await Promise.all([polling, write]);
    assert.equal(writesDuringRead, 0);
    assert.deepEqual(writes, [{ uuid: 'DEVICE_CAMERA', streaming_enabled: false }]);
    assert.equal(active.value, C.HomeKitCameraActive.OFF);
  });

  test('Google camera off clears motion and stops an active HKSV recording', async (context) => {
    let { device } = await setup(context);
    await device.update({ events: [{ start_time: 100, end_time: 101, types: ['motion'] }] });
    device.video.updateRecordingConfiguration({
      videoCodec: {
        parameters: { profile: hap.H264Profile.MAIN, level: 0, bitRate: 300, iFrameInterval: 4000 },
        resolution: [1280, 720, 30],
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
          start,
          stop,
          fragments: async function* () {
            await stopped.promise;
          },
        };
      }
      return original(type, request);
    });
    let generator = device.video.handleRecordingStreamRequest('off-recording');
    let next = generator.next();
    await setImmediate();
    assert.equal(signal.aborted, false);
    await device.update({ streaming_enabled: false });
    assert.equal(signal.aborted, true);
    assert.equal(device.motionService.getCharacteristic(C.MotionDetected).value, false);
    assert.equal((await next).done, true);
    assert.equal(start.mock.callCount(), 1);
    assert.ok(stop.mock.callCount() > 0);
    assert.equal((await device.video.handleRecordingStreamRequest('still-off').next()).done, true);
  });

  test('camera HomeKit control: camera off', async (context) => {
    let flow = await setup(context);
    let service = flow.device.controller.recordingManagement.operatingModeService;
    await service.getCharacteristic(C.HomeKitCameraActive).handleSetRequest(C.HomeKitCameraActive.OFF);
    assert.deepEqual(flow.writes, [{ uuid: 'DEVICE_CAMERA', streaming_enabled: false }]);
  });
  for (let name of ['camera', 'doorbell', 'floodlight']) {
    for (let protocol of ['PROTOCOL_WEBRTC', 'PROTOCOL_NEXUSTALK']) {
      test(name + ' keeps HKSV audio independent of cloud microphone updates: ' + protocol, async (context) => {
        let flow = await setup(context, name, { streaming_protocols: [protocol] });
        let device = flow.device;
        let recording = device.controller.recordingManagement.recordingManagementService.getCharacteristic(C.RecordingAudioActive);
        await device.update({ speaker_volume: 51 });
        await device.video.updateRecordingActive(true);
        for (let enabled of [true, false]) {
          await recording.handleSetRequest(enabled === true ? C.RecordingAudioActive.ENABLE : C.RecordingAudioActive.DISABLE);
          // Repeated writes must not change the source or retire unrelated streams.
          await recording.handleSetRequest(recording.value);
          for (let microphone of [false, true]) {
            await device.update({ audio_enabled: microphone });
            assert.equal(
              await recording.handleGetRequest(),
              enabled === true ? C.RecordingAudioActive.ENABLE : C.RecordingAudioActive.DISABLE,
            );
            assert.equal(device.streamer.audioEnabled, microphone);
            assert.equal(device.controller.microphoneService.getCharacteristic(C.Mute).value, microphone === false);
            assert.equal(device.controller.speakerService.getCharacteristic(C.Mute).value, microphone === false);
            assert.equal(device.streamer.isBuffering(), true);
          }
        }
        assert.deepEqual(flow.writes, []);
      });
    }
  }

  for (let enabled of [true, false]) {
    test('cached HKSV audio choice survives HAP restoration and cloud updates: ' + enabled, async (context) => {
      let state = undefined;
      let characteristic = undefined;
      let flow = await setup(context, 'camera', {}, (accessory, device) => {
        let controller = new hap.CameraController(new HKSV(device).controllerOptions);
        accessory.configureController(controller);
        controller.recordingManagement.recordingManagementService.updateCharacteristic(
          C.RecordingAudioActive,
          enabled === true ? C.RecordingAudioActive.ENABLE : C.RecordingAudioActive.DISABLE,
        );
        state = controller.recordingManagement.serialize();
        let restored = hap.Accessory.deserialize(hap.Accessory.serialize(accessory));
        characteristic = restored.getService(hap.Service.CameraRecordingManagement).getCharacteristic(C.RecordingAudioActive);
        return restored;
      });
      flow.device.controller.recordingManagement.deserialize(state);
      for (let microphone of [false, true]) {
        await flow.device.update({ audio_enabled: microphone });
        assert.equal(
          flow.device.controller.recordingManagement.recordingManagementService.getCharacteristic(C.RecordingAudioActive),
          characteristic,
        );
        assert.equal(
          await characteristic.handleGetRequest(),
          enabled === true ? C.RecordingAudioActive.ENABLE : C.RecordingAudioActive.DISABLE,
        );
      }
      assert.deepEqual(flow.writes, []);
    });
  }

  for (let microphone of [false, true]) {
    for (let enabled of [false, true]) {
      test('HKSV audio track follows HomeKit independently of microphone mute: ' + microphone + '/' + enabled, async (context) => {
        let flow = await setup(context, 'camera', { audio_enabled: microphone });
        let device = flow.device;
        await device.update({ speaker_volume: 51 });
        sourceTransport.latest.audio.codec = 'opus';
        let audio = device.controller.recordingManagement.recordingManagementService.getCharacteristic(C.RecordingAudioActive);
        await audio.handleSetRequest(enabled === true ? C.RecordingAudioActive.ENABLE : C.RecordingAudioActive.DISABLE);
        device.motionService.updateCharacteristic(C.MotionDetected, true);
        device.video.updateRecordingConfiguration({ videoCodec: { parameters: {}, resolution: [320, 240, 15] } });
        let start = context.mock.fn();
        let stop = context.mock.fn(async () => {});
        let original = device.streamer.onMessage.bind(device.streamer);
        let options = undefined;
        context.mock.method(device.streamer, 'onMessage', async (type, request) => {
          if (type === Streamer.MESSAGE_TYPE.START_RECORD) {
            options = request.options;
            return {
              start,
              stop,
              fragments: async function* () {
                yield Buffer.from('fixture fragment');
              },
            };
          }
          return original(type, request);
        });
        let generator = device.video.handleRecordingStreamRequest('audio-matrix');
        assert.equal((await generator.next()).done, false);
        assert.equal(options.includeAudio, enabled);
        assert.equal(start.mock.calls[0].arguments[1].includeAudio, options.includeAudio);
        await generator.return();
        assert.equal(options.signal.aborted, true);
        assert.deepEqual(flow.writes, []);
      });
    }
  }

  test('disabling HKSV audio retires the active recording before a pending fragment can escape', async (context) => {
    let flow = await setup(context);
    let device = flow.device;
    await device.update({ speaker_volume: 51 });
    let audio = device.controller.recordingManagement.recordingManagementService.getCharacteristic(C.RecordingAudioActive);
    await audio.handleSetRequest(C.RecordingAudioActive.ENABLE);
    device.motionService.updateCharacteristic(C.MotionDetected, true);
    device.video.updateRecordingConfiguration({ videoCodec: { parameters: {}, resolution: [320, 240, 15] } });
    let pending = Promise.withResolvers();
    let signal = undefined;
    let original = device.streamer.onMessage.bind(device.streamer);
    context.mock.method(device.streamer, 'onMessage', async (type, request) => {
      if (type === Streamer.MESSAGE_TYPE.START_RECORD) {
        signal = request.options.signal;
        return {
          start() {},
          stop: async () => pending.resolve(Buffer.from('queued audio fragment')),
          fragments: async function* () {
            yield await pending.promise;
          },
        };
      }
      return original(type, request);
    });
    let generator = device.video.handleRecordingStreamRequest('audio-disable');
    let next = generator.next();
    await setImmediate();
    assert.equal(signal.aborted, false);
    await audio.handleSetRequest(C.RecordingAudioActive.DISABLE);
    assert.equal(signal.aborted, true);
    assert.equal((await next).done, true);
    assert.equal(device.deviceData.audio_enabled, true);
    assert.equal(device.streamer.audioEnabled, true);
    assert.equal(device.controller.microphoneService.getCharacteristic(C.Mute).value, false);
    assert.deepEqual(flow.writes, []);
  });

  for (let [type, requested, settings] of [[C.HomeKitCameraActive, C.HomeKitCameraActive.OFF, { streaming_enabled: false }]]) {
    for (let accepted of [false, true]) {
      test('camera HAP waits for ' + type.name + ', accepted=' + accepted, async (context) => {
        let flow = await setup(context);
        let service = flow.device.controller.recordingManagement.operatingModeService;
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
        let unit = start < 1e12 ? 1000 : 1;
        let now = (start + 2) * unit;
        context.mock.method(Date, 'now', () => now);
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
        now += 2 * unit;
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
    await device.update({
      events: [{ types: ['motion'] }, { id: 'invalid-time', start_time: NaN, end_time: Infinity, types: ['motion'] }],
    });
    assert.equal(motion.value, false);
    let now = 101000;
    context.mock.method(Date, 'now', () => now);
    let event = { start_time: 100, end_time: 101, types: ['motion'] };
    await device.update({ events: [event] });
    assert.equal(motion.value, true);
    await device.update({ events: [{ ...event, zone_ids: [2] }] });
    now += 1000;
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

  for (let name of ['camera', 'doorbell', 'floodlight']) {
    test(name + ' reports and logs motion without FFmpeg', async (context) => {
      let { device } = await setup(context, name, { ffmpeg: {}, logMotionEvents: true });
      let info = context.mock.fn();
      device.log = { info };
      assert.equal(device.controller.recordingManagement, undefined);
      let motion = device.motionService.getCharacteristic(C.MotionDetected);
      let events = [{ start_time: 1700000000000, types: ['motion'] }];
      await device.update({ events });
      assert.equal(motion.value, true);
      assert.deepEqual(info.mock.calls[0].arguments, ['Motion detected at "%s"', name]);
      await device.message(HomeKitDevice.TIMER, { timer: TIMERS.MOTION_COOLDOWN.name });
      await device.update({ events });
      assert.equal(motion.value, false);
      assert.equal(info.mock.callCount(), 1);
    });
  }

  test('HomeKit camera privacy still suppresses motion and logging when the source is online', async (context) => {
    let { device } = await setup(context, 'camera', { logMotionEvents: true });
    let info = context.mock.fn();
    device.log = { info };
    device.controller.recordingManagement.operatingModeService.updateCharacteristic(C.HomeKitCameraActive, C.HomeKitCameraActive.OFF);
    await device.update({ events: [{ start_time: 1700000000, types: ['motion'] }] });
    assert.equal(device.motionService.getCharacteristic(C.MotionDetected).value, false);
    assert.equal(info.mock.callCount(), 0);
  });

  for (let modernCamera of [false, true]) {
    test((modernCamera === true ? 'HKSV3' : 'HKSV') + ' records one motion end across power loss, offline and a late timer', {
      skip: modernCamera === true && HKSV3.isSupported(hap) === false,
    }, async (context) => {
      let { device } = await setup(context, 'camera', { modernCamera });
      let history = context.mock.method(device, 'history');
      let states = () => history.mock.calls.map((call) => call.arguments[1].status);
      let event = { start_time: Date.now(), types: ['motion'] };
      await device.update({ events: [event] });
      await device.update({ streaming_enabled: false });
      await device.message(HomeKitDevice.OFFLINE);
      await device.message(HomeKitDevice.TIMER, { timer: TIMERS.MOTION_COOLDOWN.name });
      assert.deepEqual(states(), [1, 0]);
      assert.equal(device.hasTimer(TIMERS.MOTION_COOLDOWN.name), false);

      await device.message(HomeKitDevice.ONLINE);
      await device.update({ streaming_enabled: true });
      assert.deepEqual(states(), [1, 0]);
      await device.update({ events: [{ ...event, start_time: Math.max(event.start_time, Date.now()) + 1 }] });
      assert.deepEqual(states(), [1, 0, 1]);
    });
  }

  test('queued motion expiry cannot clear a later hold', async (context) => {
    let { device } = await setup(context);
    let timers = context.mock.method(device, 'addTimer');
    let timer = TIMERS.MOTION_COOLDOWN.name;
    let motion = device.motionService.getCharacteristic(C.MotionDetected);
    let event = { start_time: Date.now(), types: ['motion'] };
    await device.update({ events: [event] });
    let first = timers.mock.calls.find((call) => call.arguments[0] === timer).arguments[1].message;
    await device.update({ events: [{ ...event, start_time: event.start_time + 1 }] });
    let second = timers.mock.calls.findLast((call) => call.arguments[0] === timer).arguments[1].message;
    await device.message(HomeKitDevice.TIMER, { timer, ...first });
    assert.equal(motion.value, true);
    assert.equal(device.hasTimer(timer), true);
    await device.message(HomeKitDevice.TIMER, { timer, ...second });
    assert.equal(motion.value, false);
    assert.equal(device.hasTimer(timer), false);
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
    ['no optional controls', { video_rotation: null, has_microphone: false, has_speaker: false }],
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
  for (let modernCamera of [false, true]) {
    test((modernCamera === true ? 'HKSV3' : 'HKSV') + ' clears motion during migration and accepts the next episode', {
      skip: modernCamera === true && HKSV3.isSupported(hap) === false,
    }, async (context) => {
      let { device } = await setup(context, 'doorbell', { modernCamera });
      let motion = device.motionService.getCharacteristic(C.MotionDetected);
      let controller = device.controller;
      let event = { start_time: Date.now(), types: ['motion'] };
      await device.update({ events: [event] });
      assert.equal(motion.value, true);
      assert.equal(device.hasTimer(TIMERS.MOTION_COOLDOWN.name), true);

      await device.update({ migrating: true, streaming_protocols: ['PROTOCOL_NEXUSTALK'], battery_level: 78 });
      assert.equal(device.streamer, undefined);
      assert.equal(device.batteryService.getCharacteristic(C.BatteryLevel).value, 78);
      assert.equal(motion.value, false);
      assert.equal(device.hasTimer(TIMERS.MOTION_COOLDOWN.name), false);

      await device.update({ migrating: false, streaming_protocols: ['PROTOCOL_WEBRTC'] });
      assert.equal(device.controller, controller);
      assert.equal(motion.value, false);
      await device.update({ events: [{ ...event, start_time: Math.max(event.start_time, Date.now()) + 1 }] });
      assert.equal(motion.value, true);
    });
  }

  test('a simultaneous migration and protocol change retires one source and restores the legacy buffer once', async (context) => {
    let { device } = await setup(context, 'doorbell');
    let controller = device.controller;
    let service = controller.recordingManagement.recordingManagementService;
    service.updateCharacteristic(C.Active, C.Active.ACTIVE);
    await device.video.updateRecordingActive(true);
    let original = device.streamer;
    let stop = context.mock.method(original, 'stopEverything');
    await device.update({ migrating: true, streaming_protocols: ['PROTOCOL_NEXUSTALK'] });
    assert.equal(stop.mock.callCount(), 1);
    assert.equal(device.streamer, undefined);
    await device.update({ migrating: false });
    assert.equal(device.controller, controller);
    assert.notEqual(device.streamer, original);
    assert.equal(device.streamer.isBuffering(), true);
    let open = context.mock.method(sourceTransport.latest, 'open');
    await device.onMessage(HomeKitDevice.ONLINE, {});
    assert.equal(open.mock.callCount(), 0);
    await device.onShutdown();
    assert.equal(device.streamer.isBuffering(), false);
  });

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
  for (let microphone of [true, false, undefined]) {
    test('speaker volume remains a reading with microphone enabled=' + microphone, async (context) => {
      let flow = await setup(context, 'camera', { audio_enabled: microphone });
      await flow.device.update({ speaker_volume: 80 });
      let service = flow.device.controller.speakerService;
      assert.equal(service.getCharacteristic(C.Volume).value, 80);
      assert.equal(service.getCharacteristic(C.Mute).value, microphone === false);
      for (let invalid of [null, '60', -1, 101, NaN, Infinity]) {
        await flow.device.update({ speaker_volume: invalid });
        assert.equal(service.getCharacteristic(C.Volume).value, 80);
      }
      assert.deepEqual(flow.writes, []);
    });
  }

  test('HKSV active changes start and stop the real retained buffer without recreating its controller', async (context) => {
    let flow = await setup(context);
    let controller = flow.device.controller;
    await flow.device.update({ speaker_volume: 51 });
    assert.notEqual(flow.device.streamer, undefined);
    await flow.device.video.updateRecordingActive(true);
    assert.equal(flow.device.streamer.isBuffering(), true);
    await flow.device.video.updateRecordingActive(true);
    assert.equal(flow.device.controller, controller);
    await flow.device.video.updateRecordingActive(false);
    assert.equal(flow.device.streamer.isBuffering(), false);
  });

  for (let name of ['camera', 'doorbell', 'floodlight']) {
    test(name + ' reuses the cached status LED indicator while preserving controller services', async (context) => {
      let cached = undefined;
      let flow = await setup(context, name, { status_led_brightness: 'auto' }, (accessory, device) => {
        let controller =
          name === 'doorbell'
            ? new hap.DoorbellController(new HKSV(device).controllerOptions)
            : new hap.CameraController(new HKSV(device).controllerOptions);
        accessory.configureController(controller);
        let operating = controller.recordingManagement.operatingModeService;
        operating.addCharacteristic(C.CameraOperatingModeIndicator);
        // Restore the serialized accessory through HAP's real controller cache path.
        let restored = hap.Accessory.deserialize(hap.Accessory.serialize(accessory));
        // The old preference can outlive a successful upgrade to controller-managed recording.
        restored.context = { hksv: false, unrelated: 'retained' };
        cached = { uuid: restored.UUID, services: [...restored.services] };
        cached.operating = restored.services.find((service) => service.UUID === hap.Service.CameraOperatingMode.UUID);
        cached.indicator = cached.operating.getCharacteristic(C.CameraOperatingModeIndicator);
        return restored;
      });
      let operating = flow.device.controller.recordingManagement.operatingModeService;
      assert.equal(flow.device.accessory.UUID, cached.uuid);
      assert.equal(operating, cached.operating);
      assert.equal(flow.device.accessory.services.includes(cached.operating), true);
      assert.equal(flow.device.accessory.context.hksv, undefined);
      assert.equal(flow.device.accessory.context.unrelated, 'retained');
      assert.equal(operating.getCharacteristic(C.CameraOperatingModeIndicator), cached.indicator);
      for (let service of cached.services) {
        assert.equal(flow.device.accessory.services.includes(service), true);
      }
      assert.equal(operating.testCharacteristic(C.CameraOperatingModeIndicator), true);
      assert.equal(operating.testCharacteristic(C.HomeKitCameraActive), true);
      await flow.device.update({ online: true });
      assert.equal(operating.testCharacteristic(C.CameraOperatingModeIndicator), true);
      assert.deepEqual(flow.writes, []);
    });
  }

  for (let subtype of [undefined, 1]) {
    test('cached camera retires the standalone operating mode with subtype ' + subtype, async (context) => {
      let primary = undefined;
      let legacyMotion = undefined;
      let legacyMode = undefined;
      let { device } = await setup(context, 'camera', {}, (accessory) => {
        primary = accessory.addService(hap.Service.MotionSensor, 'Primary', 1);
        legacyMotion = accessory.addService(hap.Service.MotionSensor, 'Legacy', 2);
        legacyMode = accessory.addService(hap.Service.CameraOperatingMode, 'Old mode', subtype);
        accessory.context = { hksv: false };
      });
      assert.equal(device.motionService, primary);
      assert.equal(device.accessory.context.hksv, undefined);
      assert.equal(device.accessory.services.includes(legacyMotion), false);
      assert.equal(device.accessory.services.includes(legacyMode), false);
      assert.equal(
        device.accessory.getService(hap.Service.CameraOperatingMode),
        device.controller.recordingManagement.operatingModeService,
      );
    });
  }

  for (let active of [false, true]) {
    test('camera offline/online notifications restore motion and HKSV prebuffer only when active=' + active, async (context) => {
      let flow = await setup(context);
      let device = flow.device;
      await device.update({ events: [{ id: 'before-offline', start_time: 100, end_time: 101, types: ['motion'] }], speaker_volume: 51 });
      let management = device.controller.recordingManagement.recordingManagementService;
      management.updateCharacteristic(C.Active, active === true ? C.Active.ACTIVE : C.Active.INACTIVE);
      await device.video.updateRecordingActive(true);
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
  for (let name of ['camera', 'doorbell', 'floodlight']) {
    test(name + ' keeps rotation in device state without exposing a HomeKit control', async (context) => {
      let { device, writes } = await setup(context, name, { video_rotation: 0 });
      let controller = device.controller;
      let operating = controller.recordingManagement.operatingModeService;
      assert.equal(operating.testCharacteristic(C.ImageRotation), false);
      await device.update({ video_rotation: 180 });
      assert.equal(device.deviceData.video_rotation, 180);
      assert.equal(operating.testCharacteristic(C.ImageRotation), false);
      assert.equal(device.controller, controller);
      assert.deepEqual(writes, []);
    });
  }

  for (let name of ['camera', 'doorbell', 'floodlight']) {
    for (let mode of ['auto', 'on', 'off']) {
      test(name + ' Night Vision reads ' + mode + ' and writes Auto or Off', async (context) => {
        let { device, writes } = await setup(context, name, { night_vision_mode: mode });
        let operating = device.controller.recordingManagement.operatingModeService;
        let night = operating.getCharacteristic(C.NightVision);
        assert.equal(await night.handleGetRequest(), mode !== 'off');
        await night.handleSetRequest(true);
        assert.deepEqual(writes, mode === 'auto' ? [] : [{ uuid: 'DEVICE_CAMERA', night_vision_mode: 'auto' }]);
        writes.length = 0;
        await night.handleSetRequest(false);
        assert.deepEqual(writes, mode === 'off' ? [] : [{ uuid: 'DEVICE_CAMERA', night_vision_mode: 'off' }]);
        await device.update({ night_vision_mode: mode === 'off' ? 'on' : 'off' });
        assert.equal(operating.getCharacteristic(C.NightVision), night);
        assert.equal(night.value, mode === 'off');
        device.set = async () => {
          throw new Error('fabricated night vision rejection');
        };
        await assert.rejects(night.handleSetRequest(mode !== 'off'));
        assert.equal(device.deviceData.night_vision_mode, mode === 'off' ? 'on' : 'off');
      });
    }
  }

  for (let name of ['camera', 'doorbell', 'floodlight']) {
    for (let brightness of ['auto', 'low', 'high']) {
      test(name + ' status LED reads ' + brightness + ' and writes Auto or Low', async (context) => {
        let { device, writes } = await setup(context, name, { status_led_brightness: brightness });
        let operating = device.controller.recordingManagement.operatingModeService;
        let indicator = operating.getCharacteristic(C.CameraOperatingModeIndicator);
        let enabled = indicator.props.format === hap.Formats.BOOL ? true : C.CameraOperatingModeIndicator.ENABLE;
        let disabled = indicator.props.format === hap.Formats.BOOL ? false : C.CameraOperatingModeIndicator.DISABLE;
        assert.equal(await indicator.handleGetRequest(), brightness === 'low' ? disabled : enabled);
        await indicator.handleSetRequest(enabled, {});
        assert.deepEqual(writes, brightness === 'auto' ? [] : [{ uuid: 'DEVICE_CAMERA', status_led_brightness: 'auto' }]);
        writes.length = 0;
        await indicator.handleSetRequest(disabled, {});
        assert.deepEqual(writes, brightness === 'low' ? [] : [{ uuid: 'DEVICE_CAMERA', status_led_brightness: 'low' }]);
        await device.update({ status_led_brightness: brightness === 'low' ? 'auto' : 'low' });
        assert.equal(operating.getCharacteristic(C.CameraOperatingModeIndicator), indicator);
        assert.equal(indicator.value, brightness === 'low' ? enabled : disabled);
        device.set = async () => {
          throw new Error('fabricated LED write rejection');
        };
        await assert.rejects(indicator.handleSetRequest(brightness === 'low' ? disabled : enabled, {}));
        assert.equal(device.deviceData.status_led_brightness, brightness === 'low' ? 'auto' : 'low');
      });
    }
  }

  test('night vision and LED logs follow successful changes without logging no-ops or rejected writes', async (context) => {
    let { device } = await setup(context, 'camera', { status_led_brightness: 'low', night_vision_mode: 'off' });
    let logs = [];
    device.log = { info: (...args) => logs.push(args) };
    let operating = device.controller.recordingManagement.operatingModeService;
    let night = operating.getCharacteristic(C.NightVision);
    let led = operating.getCharacteristic(C.CameraOperatingModeIndicator);
    await night.handleSetRequest(false);
    await led.handleSetRequest(C.CameraOperatingModeIndicator.DISABLE);
    assert.deepEqual(logs, []);
    await night.handleSetRequest(true);
    await led.handleSetRequest(C.CameraOperatingModeIndicator.ENABLE);
    assert.deepEqual(logs, [
      ['Night vision on "%s" was turned %s', 'camera', 'on'],
      ['Status LED on "%s" was turned %s', 'camera', 'on'],
    ]);
    await device.update({ night_vision_mode: 'auto', status_led_brightness: 'auto' });
    await night.handleSetRequest(false);
    await led.handleSetRequest(C.CameraOperatingModeIndicator.DISABLE);
    assert.deepEqual(logs.slice(2), [
      ['Night vision on "%s" was turned %s', 'camera', 'off'],
      ['Status LED on "%s" was turned %s', 'camera', 'off'],
    ]);
    device.set = async () => {
      throw new Error('fabricated rejected control');
    };
    await assert.rejects(night.handleSetRequest(false));
    await assert.rejects(led.handleSetRequest(C.CameraOperatingModeIndicator.DISABLE));
    assert.equal(logs.length, 4);
  });

  test('cached rotation characteristic is removed while retaining accessory, service and Night Vision identities', async (context) => {
    let cached = undefined;
    let { device } = await setup(context, 'camera', { video_rotation: 180, night_vision_mode: 'auto' }, (accessory, camera) => {
      accessory.configureController(new hap.CameraController(new HKSV(camera).controllerOptions));
      let operating = accessory.services.find((service) => service.UUID === hap.Service.CameraOperatingMode.UUID);
      operating.addCharacteristic(C.ImageRotation);
      operating.addCharacteristic(C.NightVision);
      let restored = hap.Accessory.deserialize(hap.Accessory.serialize(accessory));
      let service = restored.services.find((entry) => entry.UUID === hap.Service.CameraOperatingMode.UUID);
      cached = {
        uuid: restored.UUID,
        service,
        rotation: service.getCharacteristic(C.ImageRotation),
        night: service.getCharacteristic(C.NightVision),
      };
      return restored;
    });
    assert.equal(device.accessory.UUID, cached.uuid);
    assert.equal(device.controller.recordingManagement.operatingModeService, cached.service);
    assert.equal(cached.service.testCharacteristic(C.ImageRotation), false);
    assert.equal(cached.service.characteristics.includes(cached.rotation), false);
    assert.equal(cached.service.getCharacteristic(C.NightVision), cached.night);
    assert.equal(await cached.night.handleGetRequest(), true);
  });

  for (let enabled of [false, true]) {
    test('camera optional control getters and matching writes: enabled=' + enabled, async (context) => {
      let flow = await setup(context, 'camera', {
        streaming_enabled: enabled,
        video_rotation: enabled === true ? 180 : 0,
        audio_enabled: enabled,
      });
      let operating = flow.device.controller.recordingManagement.operatingModeService;
      assert.equal(operating.testCharacteristic(C.ImageRotation), false);
      await operating.getCharacteristic(C.HomeKitCameraActive).handleSetRequest(enabled === true ? 1 : 0);
      let recording = flow.device.controller.recordingManagement.recordingManagementService;
      await recording.getCharacteristic(C.RecordingAudioActive).handleSetRequest(enabled === true ? 1 : 0);
      assert.deepEqual(flow.writes, []);
    });
  }
  for (let events of [undefined, {}, [{ id: 'poll-motion', start_time: 100, end_time: 101, types: ['motion'] }]]) {
    test('camera event polling handles ' + inspect(events, { breakLength: Infinity }), async (context) => {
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
  for (let name of ['camera', 'doorbell']) {
    test(name + ' prefers reported charging and resumes estimation when the flag disappears', async (context) => {
      let { device } = await setup(context, name);
      let state = device.batteryService.getCharacteristic(C.ChargingState);
      await device.update({ battery_charging: true });
      assert.equal(state.value, C.ChargingState.CHARGING);
      await device.update({ events: [], audio_enabled: false });
      assert.equal(state.value, C.ChargingState.CHARGING);
      await device.update({ battery_charging: false, battery_level: 81 });
      assert.equal(state.value, C.ChargingState.NOT_CHARGING);
      await device.update({ battery_charging: null, battery_level: 82 });
      assert.equal(state.value, C.ChargingState.CHARGING);
      await device.update({ audio_enabled: true });
      assert.equal(state.value, C.ChargingState.CHARGING);
      await device.update({ battery_level: 81 });
      assert.equal(state.value, C.ChargingState.NOT_CHARGING);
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

  for (let online of [true, false]) {
    test('camera update and direct tier demand release the device queue, online=' + online, { timeout: 3000 }, async (context) => {
      let { device } = await setup(context, 'camera', { modernCamera: true, apiAccess: { oauth2: 'fixture', accountUUID: 'account' } });
      let snapshot = Promise.withResolvers();
      await HomeKitDevice.message(device.uuid, HomeKitDevice.GET, async (query) => {
        if (query.camera_snapshot === true) {
          await snapshot.promise;
          return {};
        }
        if (query.camera_ids === true) {
          return { camera_ids: { googleDeviceId: 'google-camera', streamingDeviceId: 'DEVICE_CAMERA' } };
        }
        return { camera_events: [] };
      });

      // HKSV3 requests media directly while a device update is queued ahead of the camera ID read.
      let capture = device.get({ camera_snapshot: true });
      let update = device.message(HomeKitDevice.UPDATE, { online }, { force: true });
      let opening = device.streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
      await setImmediate();
      snapshot.resolve();
      await Promise.all([capture, update, opening]);
      assert.equal(sourceTransport.latest.ready, online);
      assert.deepEqual(await device.get({ camera_events: true }), { camera_events: [] });
      await device.message(HomeKitDevice.SHUTDOWN);
      assert.equal(sourceTransport.latest.closed, true);
    });
  }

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
  for (let cached of [false, true]) {
    test('HomeGraph camera keeps Eve motion history through the full ADD lifecycle: cached=' + cached, async (context) => {
      let previousHistory = HomeKitDevice.EVEHOME;
      let previousPlatform = HomeKitDevice.PLATFORM_NAME;
      HomeKitDevice.EVEHOME = HomeKitHistory;
      HomeKitDevice.PLATFORM_NAME = 'camera-hap-test';
      context.after(() => {
        HomeKitDevice.EVEHOME = previousHistory;
        HomeKitDevice.PLATFORM_NAME = previousPlatform;
      });
      let existing = undefined;
      let { device } = await setup(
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

  for (let name of ['camera', 'doorbell', 'floodlight']) {
    test(name + ' distinguishes HomeGraph end revisions from a new detection during cooldown', async (context) => {
      let { device } = await setup(context, name, {
        apiAccess: { accountUUID: 'account', resourceId: 'front' },
        nest_google_device_uuid: getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'front'),
        logMotionEvents: true,
      });
      let now = 1797227403000;
      context.mock.method(Date, 'now', () => now);
      let timer = context.mock.method(device, 'addTimer');
      let delays = () =>
        timer.mock.calls.filter((call) => call.arguments[0] === TIMERS.MOTION_COOLDOWN.name).map((call) => call.arguments[1].delay);
      let info = context.mock.fn();
      let debug = context.mock.fn();
      device.log = { info, debug };
      // The first Front Door event began at 16:57:59.418. Its final end arrived at 16:58:07.
      let event = { id: 'first', start_time: 1797227399418, end_time: 1797227401000, types: ['motion'] };
      await device.update({ events: [event] });
      assert.deepEqual(delays(), [30000]);
      now += 4000;
      await device.update({ events: [{ ...event, end_time: 1797227403485 }] });
      assert.equal(debug.mock.callCount(), 0);
      assert.deepEqual(delays(), [30000, 26485]);
      now += 8000;
      let second = { ...event, start_time: 1797227411485, end_time: 1797227414752 };
      await device.update({ events: [second, event] });
      assert.equal(info.mock.callCount(), 1);
      assert.equal(debug.mock.callCount(), 1);
      assert.deepEqual(debug.mock.calls[0].arguments, ['New motion detected during cooldown at "%s"', name]);
      assert.deepEqual(delays(), [30000, 26485, 30000]);
      // A late correction ending before the current hold began adds no time.
      now += 2000;
      await device.update({ events: [{ ...second, end_time: 1797227414900 }] });
      assert.deepEqual(delays(), [30000, 26485, 30000]);
      // A long track can still hold the sensor active beyond the initial cooldown.
      now += 25000;
      await device.update({ events: [{ ...second, end_time: now - 1000 }] });
      assert.deepEqual(delays(), [30000, 26485, 30000, 29000]);
      assert.equal(debug.mock.callCount(), 1);
      await device.message(HomeKitDevice.TIMER, { timer: TIMERS.MOTION_COOLDOWN.name });
      await device.update({ events: [{ ...second, end_time: now }] });
      assert.equal(device.motionService.getCharacteristic(C.MotionDetected).value, false);
    });
  }

  test('Protobuf motion revisions extend the hold only through the reported end', async (context) => {
    let { device } = await setup(context, 'camera', { logMotionEvents: true });
    let motion = device.motionService.getCharacteristic(C.MotionDetected);
    let history = context.mock.method(device, 'history', () => {});
    let debug = context.mock.fn();
    let info = context.mock.fn();
    device.log = { debug, info };
    let start = 1797227400000;
    let now = start;
    context.mock.method(Date, 'now', () => now);
    let timer = context.mock.method(device, 'addTimer');
    let event = { id: 'track', start_time: start, end_time: start, types: ['motion'] };
    await device.update({ events: [event] });
    now += 5000;
    await device.update({ events: [{ ...event, end_time: start + 1000 }] });
    now += 5000;
    await device.update({ events: [{ ...event, end_time: start + 1000 }] });
    assert.deepEqual(
      timer.mock.calls.filter((call) => call.arguments[0] === TIMERS.MOTION_COOLDOWN.name).map((call) => call.arguments[1].delay),
      [30000, 26000],
    );
    assert.equal(debug.mock.callCount(), 0);
    assert.equal(info.mock.callCount(), 1);
    assert.equal(history.mock.callCount(), 1);
    assert.equal(motion.value, true);
    await device.message(HomeKitDevice.TIMER, { timer: TIMERS.MOTION_COOLDOWN.name });
    assert.equal(motion.value, false);
    assert.equal(history.mock.callCount(), 2);
    await device.update({ events: [{ ...event, end_time: start + 2000 }] });
    assert.equal(motion.value, false);
  });

  test('zero cooldown clears motion on the next timer tick', async (context) => {
    let { device } = await setup(context, 'camera', { motionCooldown: 0 });
    let motion = device.motionService.getCharacteristic(C.MotionDetected);
    let timer = context.mock.method(device, 'addTimer');
    await device.update({ events: [{ start_time: Date.now(), types: ['motion'] }] });
    assert.equal(motion.value, true);
    let reset = timer.mock.calls.find((call) => call.arguments[0] === TIMERS.MOTION_COOLDOWN.name);
    assert.equal(reset.arguments[1].delay, 1);
    assert.equal(reset.result, true);
    await device.message(HomeKitDevice.TIMER, { timer: TIMERS.MOTION_COOLDOWN.name });
    assert.equal(motion.value, false);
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
        let convert = context.mock.method(device.ffmpeg, 'convertToJpeg', async (bytes) => {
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
      let convert = context.mock.method(device.ffmpeg, 'convertToJpeg', async () => {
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
    context.mock.method(device.ffmpeg, 'convertToJpeg', async () => pending.promise);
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
      context.mock.method(device.ffmpeg, 'convertToJpeg', async () => pending.promise);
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
      context.mock.method(device.ffmpeg, 'convertToJpeg', async () => pending.promise);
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
        let convert = context.mock.method(device.ffmpeg, 'convertToJpeg', () => pending.promise);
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
    let convert = context.mock.method(device.ffmpeg, 'convertToJpeg', () => conversion.promise);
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
          context.mock.method(device.ffmpeg, 'convertToJpeg', () => pending.promise);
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
          context.mock.method(device.ffmpeg, 'convertToJpeg', () => pending.promise);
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
    context.mock.method(device.ffmpeg, 'convertToJpeg', () => pending.promise);
    let requests = [requestSnapshot(device), requestSnapshot(device)];
    pending.resolve(Buffer.from([0xff, 0xd8, 12, 0xff, 0xd9]));
    await Promise.resolve();
    current = false;
    for (let result of await Promise.all(requests)) {
      assert.match(result.error.message, /Unable to obtain/);
      assert.equal(result.snapshot, undefined);
    }
  });

  test('only NexusTalk requests Olive credentials through the selected camera route', async (context) => {
    for (let protocol of ['PROTOCOL_NEXUSTALK', 'PROTOCOL_WEBRTC']) {
      let { device } = await setup(context, 'camera', { streaming_protocols: [protocol] });
      await classes.camera.prototype.onUpdate.call(device, device.deviceData);
      let resolve = sourceTransport.latest.resolveOliveToken;
      if (protocol === 'PROTOCOL_WEBRTC') {
        assert.equal(resolve, undefined);
        continue;
      }
      device.get = async (query) => {
        assert.deepEqual(query, { uuid: 'DEVICE_CAMERA', camera_olive_token: { rejectedId: 'old-id' } });
        return { camera_olive_token: { id: 'fresh', token: 'fixture' } };
      };
      assert.equal((await resolve('old-id')).id, 'fresh');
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

  for (let name of ['camera', 'floodlight', 'doorbell']) {
    test(name + ' gates camera_events polling while keeping timer and accessory identity intact', async (context) => {
      let { device } = await setup(context, name);
      let accessory = device.accessory;
      let controller = device.controller;
      let motionService = device.motionService;
      let motion = motionService.getCharacteristic(C.MotionDetected);
      let active = controller.recordingManagement.operatingModeService.getCharacteristic(C.HomeKitCameraActive);
      let calls = 0;
      let nextEvents = [];
      let rings = name === 'doorbell' ? context.mock.method(controller, 'ringDoorbell') : undefined;
      context.mock.method(device, 'get', async (request) => {
        if (request?.camera_events === true) {
          calls += 1;
          return { camera_events: nextEvents };
        }
        return undefined;
      });

      assert.equal(device.hasTimer(TIMERS.CAMERA_EVENTS.name), true);
      await device.message(HomeKitDevice.TIMER, { timer: TIMERS.CAMERA_EVENTS.name });
      assert.equal(calls, 1);

      // Offline and migrating skip polling on all camera types.
      await device.update({ online: false });
      await device.message(HomeKitDevice.TIMER, { timer: TIMERS.CAMERA_EVENTS.name });
      assert.equal(calls, 1);
      assert.equal(device.hasTimer(TIMERS.CAMERA_EVENTS.name), true);

      await device.update({ online: true });

      await device.update({ migrating: true });
      await device.message(HomeKitDevice.TIMER, { timer: TIMERS.CAMERA_EVENTS.name });
      assert.equal(calls, 1);
      await device.update({ migrating: false });

      // Video off pauses camera/floodlight polling; doorbells still poll for rings with motion suppressed.
      let now = Date.now();
      await device.update({ streaming_enabled: false });
      nextEvents = [{ start_time: now, end_time: now + 500, types: name === 'doorbell' ? ['doorbell', 'motion'] : ['motion'] }];
      await device.message(HomeKitDevice.TIMER, { timer: TIMERS.CAMERA_EVENTS.name });
      if (name === 'doorbell') {
        assert.equal(calls, 2);
        assert.equal(rings.mock.callCount(), 1);
      } else {
        assert.equal(calls, 1);
      }
      assert.equal(motion.value, false);
      assert.equal(device.hasTimer(TIMERS.MOTION_COOLDOWN.name), false);

      await device.update({ streaming_enabled: true });
      await device.message(HomeKitDevice.TIMER, { timer: TIMERS.DOORBELL_COOLDOWN.name });
      await active.handleSetRequest(C.HomeKitCameraActive.OFF);
      assert.equal(active.value, C.HomeKitCameraActive.OFF);
      nextEvents = [{ start_time: now + 5000, end_time: now + 5500, types: name === 'doorbell' ? ['doorbell'] : ['motion'] }];
      let beforeActiveOff = calls;
      await device.message(HomeKitDevice.TIMER, { timer: TIMERS.CAMERA_EVENTS.name });
      if (name === 'doorbell') {
        assert.equal(calls, beforeActiveOff + 1);
        assert.equal(rings.mock.callCount(), 2);
      } else {
        assert.equal(calls, beforeActiveOff);
      }
      assert.equal(motion.value, false);
      assert.equal(device.hasTimer(TIMERS.CAMERA_EVENTS.name), true);
      assert.equal(device.accessory, accessory);
      assert.equal(device.controller, controller);
      assert.equal(device.motionService, motionService);
    });
  }

  for (let name of ['camera', 'floodlight', 'doorbell']) {
    test(name + ' clears active motion on pause and suppresses stale pre-resume events', async (context) => {
      let { device } = await setup(context, name);
      let motion = device.motionService.getCharacteristic(C.MotionDetected);
      let active = device.controller.recordingManagement.operatingModeService.getCharacteristic(C.HomeKitCameraActive);
      let nextEvents = [];
      let rings = name === 'doorbell' ? context.mock.method(device.controller, 'ringDoorbell') : undefined;
      context.mock.method(device, 'get', async (request) => (request?.camera_events === true ? { camera_events: nextEvents } : undefined));

      // Pause/clear via streaming_enabled, online, migrating and HomeKitCameraActive.
      let eventCursor = Date.now();
      for (let mode of ['streaming', 'online', 'migrating', 'active']) {
        eventCursor = Math.max(eventCursor + 1000, Date.now() + 100);
        let seedStart = eventCursor;
        nextEvents = [{ start_time: seedStart, end_time: seedStart + 500, types: ['motion'] }];
        await device.message(HomeKitDevice.TIMER, { timer: TIMERS.CAMERA_EVENTS.name });
        assert.equal(motion.value, true);
        assert.equal(device.hasTimer(TIMERS.MOTION_COOLDOWN.name), true);

        if (mode === 'streaming') {
          await device.update({ streaming_enabled: false });
        } else if (mode === 'online') {
          await device.update({ online: false });
        } else if (mode === 'migrating') {
          await device.update({ migrating: true });
        } else {
          await active.handleSetRequest(C.HomeKitCameraActive.OFF);
        }
        assert.equal(motion.value, false);
        assert.equal(device.hasTimer(TIMERS.MOTION_COOLDOWN.name), false);

        let pausedAt = Date.now();
        if (name === 'doorbell' && mode === 'streaming') {
          nextEvents = [{ start_time: pausedAt, end_time: pausedAt + 200, types: ['doorbell', 'motion'] }];
          await device.message(HomeKitDevice.TIMER, { timer: TIMERS.CAMERA_EVENTS.name });
          assert.equal(rings.mock.callCount(), 1);
          assert.equal(motion.value, false);
        }

        if (mode === 'streaming') {
          await device.update({ streaming_enabled: true });
        } else if (mode === 'online') {
          await device.update({ online: true });
        } else if (mode === 'migrating') {
          await device.update({ migrating: false });
        } else {
          await active.handleSetRequest(C.HomeKitCameraActive.ON);
        }

        let resumeAt = Date.now();
        // Both pre-resume and spanning-resume episodes must not replay motion.
        nextEvents = [
          { start_time: resumeAt - 10000, end_time: resumeAt - 9000, types: ['motion'] },
          { start_time: resumeAt - 5000, end_time: resumeAt + 1000, types: ['motion'] },
          ...(name === 'doorbell' && mode === 'streaming'
            ? [{ start_time: pausedAt, end_time: pausedAt + 200, types: ['doorbell', 'motion'] }]
            : []),
        ];
        await device.message(HomeKitDevice.TIMER, { timer: TIMERS.CAMERA_EVENTS.name });
        assert.equal(motion.value, false);
        assert.equal(device.hasTimer(TIMERS.MOTION_COOLDOWN.name), false);

        // Fresh post-resume motion still triggers normally.
        eventCursor = Math.max(eventCursor, resumeAt) + 2000;
        nextEvents = [{ start_time: eventCursor, end_time: eventCursor + 500, types: ['motion'] }];
        await device.message(HomeKitDevice.TIMER, { timer: TIMERS.CAMERA_EVENTS.name });
        assert.equal(motion.value, true);
      }
    });
  }

  test('CameraGlobalOperatingMode gates polling, clears motion and recovers after failed OFF write', async (context) => {
    let { device } = await setup(context, 'camera');
    let globalType = { UUID: 'synthetic-camera-global-operating-mode' };
    let globalValue = C.HomeKitCameraActive.ON;
    let globalService = {
      testCharacteristic: (type) => type === C.HomeKitCameraActive,
      getCharacteristic: (type) => (type === C.HomeKitCameraActive ? { value: globalValue } : undefined),
    };
    device.hap = { ...device.hap, Service: { ...device.hap.Service, CameraGlobalOperatingMode: globalType } };
    let originalGetService = device.accessory.getService.bind(device.accessory);
    device.accessory.getService = (type) => (type === globalType ? globalService : originalGetService(type));
    let motion = device.motionService.getCharacteristic(C.MotionDetected);
    let active = device.controller.recordingManagement.operatingModeService.getCharacteristic(C.HomeKitCameraActive);
    let calls = 0;
    let now = Date.now();
    context.mock.method(device, 'get', async (request) => {
      if (request?.camera_events === true) {
        calls += 1;
        return { camera_events: [{ start_time: now, end_time: now + 500, types: ['motion'] }] };
      }
      return undefined;
    });

    await device.message(HomeKitDevice.TIMER, { timer: TIMERS.CAMERA_EVENTS.name });
    assert.equal(calls, 1);
    assert.equal(motion.value, true);

    globalValue = C.HomeKitCameraActive.OFF;
    await device.message(HomeKitDevice.TIMER, { timer: TIMERS.CAMERA_EVENTS.name });
    assert.equal(calls, 1);
    assert.equal(motion.value, false);
    assert.equal(device.hasTimer(TIMERS.MOTION_COOLDOWN.name), false);

    // Failed OFF write unwinds pendingCameraOff so polling remains eligible.
    globalValue = C.HomeKitCameraActive.ON;
    now += 5000;
    let originalSet = device.set;
    device.set = async () => {
      throw new Error('fixture OFF write failed');
    };
    await assert.rejects(active.handleSetRequest(C.HomeKitCameraActive.OFF));
    device.set = originalSet;
    await device.message(HomeKitDevice.TIMER, { timer: TIMERS.CAMERA_EVENTS.name });
    assert.equal(calls, 2);
    assert.equal(motion.value, true);
  });

  test('HKSV3 operating-mode-change for homeKitCameraActive clears active motion', {
    skip: HKSV3.isSupported(hap) === false,
  }, async (context) => {
    let { device } = await setup(context, 'camera', { modernCamera: true });
    let global = device.accessory.getService(hap.Service.CameraGlobalOperatingMode);
    let motion = device.motionService.getCharacteristic(C.MotionDetected);
    await device.update({ events: [{ start_time: Date.now(), types: ['motion'] }] });
    assert.equal(motion.value, true);
    global.updateCharacteristic(C.HomeKitCameraActive, C.HomeKitCameraActive.OFF);
    device.controller.emit('operating-mode-change', { field: 'homeKitCameraActive', reason: 'restore', value: false });
    assert.equal(motion.value, false);
    assert.equal(device.hasTimer(TIMERS.MOTION_COOLDOWN.name), false);
  });

  for (let name of ['camera', 'floodlight', 'doorbell']) {
    test(name + ' suppresses motion from late in-flight camera_events responses', async (context) => {
      let { device } = await setup(context, name);
      let uuid = device.deviceData.nest_google_device_uuid;
      let motion = device.motionService.getCharacteristic(C.MotionDetected);
      let active = device.controller.recordingManagement.operatingModeService.getCharacteristic(C.HomeKitCameraActive);
      let rings = name === 'doorbell' ? context.mock.method(device.controller, 'ringDoorbell') : undefined;
      let nextDoorbellTime = Date.now() - 2000;
      let pulses = [];
      let reason = '';
      let onChange = (event) => {
        if (event.newValue === true) {
          pulses.push(reason);
        }
      };
      motion.on('change', onChange);

      try {
        for (let step of ['online-false', 'migrating', 'streaming-off', 'active-off', 'route-change', 'bounce', 'shutdown']) {
          reason = step;
          let stepEntered = Promise.withResolvers();
          let stepPending = Promise.withResolvers();
          let stepGet = context.mock.method(device, 'get', async () => {
            stepEntered.resolve();
            return stepPending.promise;
          });
          let stepPoll = classes.camera.prototype.onTimer.call(device, { timer: TIMERS.CAMERA_EVENTS.name });
          await stepEntered.promise;
          let bounceTime = 0;
          if (step === 'online-false') {
            await device.update({ online: false });
          } else if (step === 'migrating') {
            await device.update({ migrating: true });
          } else if (step === 'streaming-off') {
            await device.update({ streaming_enabled: false });
          } else if (step === 'active-off') {
            await active.handleSetRequest(C.HomeKitCameraActive.OFF);
          } else if (step === 'route-change') {
            await device.update({ nest_google_device_uuid: uuid + '_REPLACED' });
          } else if (step === 'bounce') {
            await device.update({ streaming_enabled: false });
            bounceTime = Date.now();
            await device.update({ streaming_enabled: true });
          } else {
            await device.onShutdown();
          }
          let stepNow = Date.now();
          let doorbellPaused = name === 'doorbell' && (step === 'streaming-off' || step === 'active-off');
          let startTime = stepNow + 3000;
          if (step === 'bounce') {
            startTime = bounceTime;
          } else if (doorbellPaused === true) {
            startTime = nextDoorbellTime;
            nextDoorbellTime += 1000;
          }
          let types = doorbellPaused === true ? ['doorbell', 'motion'] : ['motion'];
          stepPending.resolve({ camera_events: [{ start_time: startTime, end_time: startTime + 1000, types }] });
          await stepPoll;
          stepGet.mock.restore();
          assert.equal(motion.value, false, 'late response must not trigger motion after ' + step);
          if (name === 'doorbell' && step === 'streaming-off') {
            assert.equal(rings.mock.callCount(), 1);
            await device.message(HomeKitDevice.TIMER, { timer: TIMERS.DOORBELL_COOLDOWN.name });
          } else if (name === 'doorbell' && step === 'active-off') {
            assert.equal(rings.mock.callCount(), 2);
          }
          if (step === 'online-false') {
            await device.update({ online: true });
          } else if (step === 'migrating') {
            await device.update({ migrating: false });
          } else if (step === 'streaming-off') {
            await device.update({ streaming_enabled: true });
          } else if (step === 'active-off') {
            await active.handleSetRequest(C.HomeKitCameraActive.ON);
            await device.update({ streaming_enabled: true });
          } else if (step === 'route-change') {
            await device.update({ nest_google_device_uuid: uuid });
          }
        }
        assert.deepEqual(pulses, [], 'suppressed late responses must not emit transient MotionDetected true pulses');
      } finally {
        motion.removeListener('change', onChange);
      }
    });
  }
}

// camera homegraph fixtures and contracts.
{
  // Translate captured camera buckets independently of media transport and events.

  let { processRawData } = await importSource(new URL('../src/plugins/camera.js', import.meta.url));
  let doorbell = await importSource(new URL('../src/plugins/doorbell.js', import.meta.url));
  let config = { options: { ffmpeg: {} }, homes: [], devices: [] };
  function fixture(legacy = false) {
    return {
      [getResourceKey('account', 'HomeGraph', 'home', 'STRUCTURE')]: {
        kind: 'STRUCTURE',
        source: DATA_SOURCE.HOMEGRAPH,
        connection: 'account',
        value: { home: { uuid: 'home', name: 'Home', rooms: [{ uuid: 'room', name: 'Outside' }] } },
      },
      [getResourceKey('account', 'HomeGraph', 'camera')]: {
        kind: 'DEVICE',
        source: DATA_SOURCE.HOMEGRAPH,
        connection: 'account',
        value: {
          structureId: 'home',
          roomId: 'room',
          technicalInformation: { serialNumber: 'CAMERA', model: legacy === true ? 'NEST_HELLO.0' : 'NEST_CAM_OUTDOOR.0' },
          googleHome: {
            id: { googleUuid: 'camera', thirdPartyId: { idType: 'nest-home-assistant-prod' } },
            type: legacy === true ? 'action.devices.types.DOORBELL' : 'action.devices.types.CAMERA',
            displayName: 'Outside',
            hardware: {
              model: legacy === true ? 'Nest Doorbell' : 'Nest Cam Outdoor',
              softwareVersion: legacy === true ? '4110055' : 'nestcamoutdoor-user 1 OPENMASTER 14120018 release-keys',
            },
            traits: ['action.devices.traits.CameraStream', 'action.devices.traits.MotionDetection'],
          },
          'deviceStatus.online': { boolean: true },
          'onOff.onOff': { boolean: true },
          'cameraStream.audioCommunicationType': { text: legacy === true ? 'FDX' : 'HDX' },
          'attributes.cameraStream.cameraStreamSupportedProtocols': {
            array: { values: (legacy === true ? ['nexustalk', 'rtsp', 'hls'] : ['webrtc', 'mpegdash']).map((text) => ({ text })) },
          },
          'attributes.cameraStream.aspectRatio': {
            properties: {
              properties: [
                { name: 'width', value: { number: legacy === true ? 4 : 16 } },
                { name: 'height', value: { number: legacy === true ? 3 : 9 } },
              ],
            },
          },
          'cameraStream.streamHost': {
            properties: {
              properties: [
                { name: 'nexustalk', value: { text: 'nttrap-us1.dropcam.com' } },
                { name: 'hlsmaster', value: { text: 'https://nest-camera-frontend.googleapis.com/hlsplaylist/example' } },
                { name: 'mpegdash', value: { text: 'https://nest-camera-frontend.googleapis.com/dashmanifest/example' } },
              ],
            },
          },
          'cameraStream.preMigration': {
            properties: { properties: [{ name: 'cameraStreamSupportedProtocols', value: { array: { values: [{ text: 'nexustalk' }] } } }] },
          },
          'migration.legacyCameraMigrationStatus': { text: legacy === true ? 'unknown' : 'succeeded' },
        },
      },
    };
  }
  function map(raw, changed, type) {
    return processRawData(undefined, raw, config, type, changed)?.CAMERA;
  }

  test('Camera quality maps Protobuf preferences independently of the model', () => {
    let value = structuredClone(fixtures.find((entry) => entry.name === 'camera').value);
    let raw = { DEVICE_PROTO: { kind: 'DEVICE', source: DATA_SOURCE.PROTOBUF, value }, STRUCTURE_HOME: { value: {} } };
    value.device_identity.serialNumber = 'CAMERA';
    value.media_quality_settings = { mediaQuality: 'MEDIA_QUALITY_HIGH' };
    assert.equal(map(raw).data.media_quality, 'premium');
    value.media_quality_settings.mediaQuality = 'MEDIA_QUALITY_BANDWIDTH_LOW';
    assert.equal(map(raw).data.media_quality, 'low');
    value.media_quality_settings.mediaQuality = 'MEDIA_QUALITY_LOW_OR_MEDIUM';
    assert.equal(map(raw).data.media_quality, undefined);
    let changed = new Map([['DEVICE_PROTO', { fields: new Set(['recording_encoder_settings']) }]]);
    value.recording_encoder_settings = { recordingQuality: 'RECORDING_QUALITY_MEDIUM' };
    assert.equal(map(raw).data.media_quality, 'optimised');
    assert.equal(map(raw).data.media_quality_inferred, true);
    assert.equal(map(raw, changed).data.media_quality, 'optimised');
    for (let [mediaQuality, expected] of [
      ['MEDIA_QUALITY_HIGH', 'premium'],
      ['MEDIA_QUALITY_BANDWIDTH_LOW', 'low'],
      ['MEDIA_QUALITY_UNSPECIFIED', undefined],
    ]) {
      value.media_quality_settings.mediaQuality = mediaQuality;
      assert.equal(map(raw).data.media_quality, expected);
    }
    value.media_quality_settings.mediaQuality = 'MEDIA_QUALITY_LOW_OR_MEDIUM';
    for (let recordingQuality of ['RECORDING_QUALITY_LOW', 'RECORDING_QUALITY_MEDIUM_HIGH', 'RECORDING_QUALITY_HIGH', undefined]) {
      value.recording_encoder_settings = { recordingQuality };
      assert.equal(map(raw, changed).data.media_quality, undefined);
    }
  });

  test('HomeGraph speaker volume maps validated percentages and partial updates', () => {
    let raw = fixture();
    let id = getResourceKey('account', 'HomeGraph', 'camera');
    assert.equal(map(raw).data.speaker_volume, undefined);
    raw[id].value.cameraSettings = { speakerVolume: 80 };
    assert.equal(map(raw).data.speaker_volume, 80);
    raw[id].value.cameraSettings.speakerVolume = 60;
    assert.equal(map(raw, new Map([[id, { fields: new Set(['cameraSettings']) }]])).data.speaker_volume, 60);
    for (let invalid of [undefined, null, '80', -1, 101, NaN, Infinity]) {
      raw[id].value.cameraSettings.speakerVolume = invalid;
      assert.equal(map(raw).data.speaker_volume, undefined);
    }
  });

  test('HomeGraph cameras do not substitute the plugin version for missing firmware', () => {
    let raw = fixture();
    for (let value of [undefined, '', '   ']) {
      raw[getResourceKey('account', 'HomeGraph', 'camera')].value.googleHome.hardware.softwareVersion = value;
      assert.equal(map(raw).data.softwareVersion, undefined);
    }
  });

  for (let legacy of [false, true]) {
    test(
      'captured ' +
        (legacy === true ? 'NexusTalk doorbell' : 'migrated WebRTC camera') +
        ' translates known fields and keeps missing settings unknown',
      () => {
        let raw = fixture(legacy);
        let before = structuredClone(raw);
        let result = map(raw);
        assert.equal(result.full, false);
        assert.equal(result.data.serialNumber, 'CAMERA');
        assert.equal(result.data.type, legacy === true ? DEVICE_TYPE.DOORBELL : DEVICE_TYPE.CAMERA);
        assert.equal(result.data.model, legacy === true ? 'Nest Doorbell' : 'Cam Outdoor (1st gen, wired)');
        assert.deepEqual(
          result.data.streaming_protocols,
          legacy === true ? ['PROTOCOL_NEXUSTALK'] : ['PROTOCOL_WEBRTC', 'PROTOCOL_MPEGDASH'],
        );
        assert.equal(result.data.aspect_ratio, legacy === true ? 4 / 3 : 16 / 9);
        assert.equal(result.data.online, true);
        assert.equal(result.data.streaming_enabled, true);
        assert.equal(result.data.has_microphone, true);
        assert.equal(result.data.has_speaker, true);
        assert.equal(result.data.has_motion_detection, true);
        assert.equal(result.data.audio_enabled, undefined);
        assert.equal(result.data.motion_detection_enabled, undefined);
        assert.equal(result.data.events, undefined);
        assert.equal(result.data.apiAccess, undefined);
        assert.equal(result.data.source, undefined);
        assert.equal(result.data.nexustalk_host, 'nttrap-us1.dropcam.com');
        assert.equal(result.data.hls_url, 'https://nest-camera-frontend.googleapis.com/hlsplaylist/example');
        assert.equal(result.data.migrating, legacy === true ? undefined : false);
        assert.deepEqual(raw, before);
        if (legacy === true) {
          assert.equal(doorbell.processRawData(undefined, raw, config, DEVICE_TYPE.DOORBELL).CAMERA.full, false);
          assert.equal(map(raw, undefined, DEVICE_TYPE.CAMERA), undefined);
        }
      },
    );
  }

  test('camera partial deltas translate cached state and scoped home naming', () => {
    let raw = fixture();
    raw[getResourceKey('account', 'HomeGraph', 'camera')].value['onOff.onOff'].boolean = false;
    raw[getResourceKey('account', 'HomeGraph', 'camera')].value['deviceStatus.online'].boolean = false;
    let result = map(
      raw,
      new Map([[getResourceKey('account', 'HomeGraph', 'camera'), { fields: new Set(['onOff.onOff', 'deviceStatus.online']) }]]),
    );
    assert.equal(result.data.streaming_enabled, false);
    assert.equal(result.data.online, false);
    raw[getResourceKey('account', 'HomeGraph', 'home', 'STRUCTURE')].value.home.rooms[0].name = 'Garden';
    assert.equal(
      map(raw, new Map([[getResourceKey('account', 'HomeGraph', 'home', 'STRUCTURE'), {}]])).data.description,
      'Outside - Garden',
    );
    assert.equal(map(raw, new Map([['other-device', {}]])), undefined);
    raw[getResourceKey('account', 'HomeGraph', 'home', 'STRUCTURE')].connection = 'other';
    assert.equal(map(raw), undefined);
  });

  test('HomeGraph Nest Hello power deltas turn the existing doorbell off and back on', () => {
    let raw = fixture(true);
    let id = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'camera');
    let changed = new Map([[id, { fields: new Set(['onOff.onOff']) }]]);
    for (let enabled of [false, true]) {
      raw[id].value['onOff.onOff'] = { boolean: enabled };
      let result = doorbell.processRawData(undefined, raw, config, DEVICE_TYPE.DOORBELL, changed).CAMERA;
      assert.equal(result.data.streaming_enabled, enabled);
      assert.equal(result.data.nest_google_device_uuid, id);
      assert.equal(result.data.online, true, 'software-off must preserve the cached online state');
    }
  });

  for (let [prefix, expected] of [
    ['quartz-user', 'Cam Indoor (1st gen)'],
    ['venus-user', 'Doorbell (2nd gen, wired)'],
    ['nq-user', 'Cam (2nd gen, battery)'],
    ['gq-user', 'Doorbell (2nd gen, battery)'],
    ['spencer-user', 'Cam (2nd gen, wired)'],
    ['bla4-user', 'Cam Outdoor (2nd gen, wired)'],
    ['2rs4-user', 'Doorbell (3rd gen, wired)'],
    ['linosa-user', 'Nest Cam Outdoor'],
    ['rhodes-user', 'Nest Cam Outdoor'],
    ['ustica-user', 'Cam Indoor (3rd gen, wired)'],
    ['rquartz-user', 'Doorbell (1st gen, wired)'],
    ['unknown-user', 'Nest Cam Outdoor'],
  ]) {
    test('camera firmware model prefix ' + prefix, () => {
      let raw = fixture();
      delete raw[getResourceKey('account', 'HomeGraph', 'camera')].value.technicalInformation.model;
      raw[getResourceKey('account', 'HomeGraph', 'camera')].value.googleHome.hardware.softwareVersion = prefix + ' 1 release';
      assert.equal(map(raw).data.model, expected);
    });
  }

  test('HomeGraph charging accepts only booleans and clears unavailable readings on full updates', () => {
    let raw = fixture();
    let id = getResourceKey('account', 'HomeGraph', 'camera');
    let value = raw[id].value;
    value['audioSettings.microphoneEnabled'] = { boolean: true };
    value['charging.capacityRemainingPercentage'] = { number: 66 };
    assert.equal(map(raw).full, true);
    assert.equal(map(raw).data.battery_charging, null);
    for (let flag of [true, false, 'false', 1, null]) {
      value['charging.isCharging'] = { boolean: flag };
      let result = map(raw, new Map([[id, { fields: new Set(['charging.isCharging']) }]]));
      assert.equal(result.data.battery_charging, typeof flag === 'boolean' ? flag : null);
    }
  });

  for (let [key, modes] of [
    ['media_quality', ['premium', 'optimised', 'low']],
    ['night_vision_mode', ['auto', 'on', 'off']],
    ['status_led_brightness', ['auto', 'low', 'high']],
  ]) {
    test('HomeGraph camera translates ' + key + ' without changing HAP semantics', () => {
      let raw = fixture();
      let id = getResourceKey('account', 'HomeGraph', 'camera');
      assert.equal(map(raw).data[key], undefined);
      for (let mode of modes) {
        raw[id].value.cameraVideoSettings = { [key]: mode };
        assert.equal(map(raw).data[key], mode);
        if (key === 'media_quality') {
          assert.equal(map(raw).data.media_quality_inferred, false);
        }
        assert.equal(map(raw, new Map([[id, { fields: new Set(['cameraVideoSettings']) }]])).data[key], mode);
      }
    });
  }

  for (let trait of ['rechargeable_battery_power_source', 'rechargeable_battery_power_source_extension']) {
    test('Protobuf camera maps reported charging on snapshots and Observe deltas: ' + trait, () => {
      let raw = {
        DEVICE_PROTO: {
          kind: 'DEVICE',
          source: DATA_SOURCE.PROTOBUF,
          value: structuredClone(fixtures.find((entry) => entry.name === 'camera').value),
        },
        STRUCTURE_HOME: { value: {} },
      };
      let value = raw.DEVICE_PROTO.value;
      value.device_identity.serialNumber = 'CAMERA';
      assert.equal(map(raw).data.battery_charging, null);
      for (let [wrapper, expected] of [[{ value: true }, true], [{ value: false }, false], [{}, false]]) {
        value[trait] = { chargingState: { isCharging: wrapper } };
        let before = structuredClone(raw);
        assert.equal(map(raw).data.battery_charging, expected);
        assert.equal(map(raw, new Map([['DEVICE_PROTO', { fields: new Set([trait]) }]])).data.battery_charging, expected);
        assert.deepEqual(raw, before);
      }
      for (let wrapper of [undefined, null, true, [], { value: 1 }, { value: 'false' }, { value: null }]) {
        value[trait] = { chargingState: { isCharging: wrapper } };
        assert.equal(map(raw).data.battery_charging, null);
      }
      value.rechargeable_battery_power_source_extension = { chargingState: { isCharging: { value: true } } };
      value.rechargeable_battery_power_source = { chargingState: { isCharging: { value: false } } };
      assert.equal(map(raw).data.battery_charging, false);
      value.rechargeable_battery_power_source = {};
      assert.equal(map(raw).data.battery_charging, true);
      delete value.rechargeable_battery_power_source_extension;
      assert.equal(map(raw).data.battery_charging, null);
    });
  }

  for (let trait of ['battery_power_source', 'rechargeable_battery_power_source', 'rechargeable_battery_power_source_extension']) {
    test('Protobuf camera maps battery levels on snapshots and Observe deltas: ' + trait, () => {
      let raw = {
        DEVICE_PROTO: {
          kind: 'DEVICE',
          source: DATA_SOURCE.PROTOBUF,
          value: structuredClone(fixtures.find((entry) => entry.name === 'camera').value),
        },
        STRUCTURE_HOME: { value: {} },
      };
      let value = raw.DEVICE_PROTO.value;
      value.device_identity.serialNumber = 'CAMERA';
      delete value.battery_power_source;
      assert.equal(map(raw).data.battery_level, undefined);
      for (let [wrapper, expected] of [[{ value: 0 }, 0], [{ value: 0.456 }, 46], [{ value: 1 }, 100], [{}, 0]]) {
        value[trait] = { remaining: { remainingPercent: wrapper } };
        let before = structuredClone(raw);
        assert.equal(map(raw).data.battery_level, expected);
        assert.equal(map(raw, new Map([['DEVICE_PROTO', { fields: new Set([trait]) }]])).data.battery_level, expected);
        assert.deepEqual(raw, before);
      }
      for (let wrapper of [undefined, null, 0, [], { value: '0.8' }, { value: null },
        { value: -0.1 }, { value: 1.1 }, { value: NaN }, { value: Infinity }]) {
        value[trait] = { remaining: { remainingPercent: wrapper } };
        assert.equal(map(raw).data.battery_level, undefined);
      }
      value.rechargeable_battery_power_source_extension = { remaining: { remainingPercent: { value: 0.7 } } };
      value.rechargeable_battery_power_source = { remaining: { remainingPercent: { value: 0.6 } } };
      value.battery_power_source = { remaining: { remainingPercent: {} } };
      assert.equal(map(raw).data.battery_level, 0);
      delete value.battery_power_source;
      assert.equal(map(raw).data.battery_level, 60);
      value.rechargeable_battery_power_source = { remaining: { remainingPercent: { value: 'bad' } } };
      assert.equal(map(raw).data.battery_level, 70);
      delete value.rechargeable_battery_power_source_extension;
      assert.equal(map(raw).data.battery_level, undefined);
    });
  }

  for (let [trait, field, output, prefix, modes] of [
    ['rotate_image_settings', 'rotateImageDegrees', 'video_rotation', 'ROTATE_IMAGE_DEGREES_', [0, 180]],
    ['night_vision_settings', 'nightVisionMode', 'night_vision_mode', 'NIGHT_VISION_MODE_', ['auto', 'on', 'off']],
    ['status_led_settings', 'statusLedBrightnessLevel', 'status_led_brightness', 'STATUS_LED_BRIGHTNESS_LEVEL_', ['auto', 'low', 'high']],
  ]) {
    test('Protobuf camera translates ' + trait + ' on snapshots and Observe deltas', () => {
      let raw = {
        DEVICE_PROTO: {
          kind: 'DEVICE',
          source: DATA_SOURCE.PROTOBUF,
          value: structuredClone(fixtures.find((entry) => entry.name === 'camera').value),
        },
        STRUCTURE_HOME: { value: {} },
      };
      raw.DEVICE_PROTO.value.device_identity.serialNumber = 'CAMERA';
      let value = raw.DEVICE_PROTO.value;
      assert.equal(map(raw).data[output], undefined);
      for (let mode of modes) {
        value[trait] = { [field]: prefix + String(mode).toUpperCase() };
        let before = structuredClone(raw);
        assert.equal(map(raw).data[output], mode);
        assert.equal(map(raw, new Map([['DEVICE_PROTO', { fields: new Set([trait]) }]])).data[output], mode);
        assert.deepEqual(raw, before);
      }
      for (let unknown of [undefined, null, 0, 99, prefix + 'UNSPECIFIED', prefix + 'FUTURE', 'auto']) {
        value[trait] = { [field]: unknown };
        assert.equal(map(raw).data[output], undefined);
      }
    });
  }

  test('camera scalar limits and protocol fallback preserve unknown values', () => {
    let raw = fixture();
    let value = raw[getResourceKey('account', 'HomeGraph', 'camera')].value;
    value['audioSettings.microphoneEnabled'] = { boolean: false };
    value['charging.capacityRemainingPercentage'] = { number: 48.5 };
    assert.equal(map(raw).data.audio_enabled, false);
    assert.equal(map(raw).data.battery_level, 49);
    value['charging.capacityRemainingPercentage'] = { number: Infinity };
    value['charging.descriptiveCapacityRemaining'] = { text: 'low' };
    assert.equal(map(raw).data.battery_level, 10);
    value['attributes.cameraStream.aspectRatio'].properties.properties[1].value.number = 0;
    assert.equal(map(raw).data.aspect_ratio, undefined);
    delete value['attributes.cameraStream.cameraStreamSupportedProtocols'];
    value.attributes = { fields: { cameraStreamSupportedProtocols: { listValue: { values: [{ stringValue: 'webrtc' }] } } } };
    assert.deepEqual(map(raw).data.streaming_protocols, ['PROTOCOL_WEBRTC']);
    delete value.attributes;
    assert.equal(map(raw).data.streaming_protocols, undefined);
  });

  for (let changed of [
    undefined,
    getResourceKey('account', 'HomeGraph', 'camera'),
    getResourceKey('account', 'HomeGraph', 'home', 'STRUCTURE'),
    'DEVICE_PROTO',
  ]) {
    test('camera field preference retains HomeGraph routing and fills missing fields from protobuf: ' + changed, () => {
      let raw = fixture();
      raw.DEVICE_PROTO = {
        kind: 'DEVICE',
        source: DATA_SOURCE.PROTOBUF,
        value: structuredClone(fixtures.find((entry) => entry.name === 'camera').value),
      };
      raw.DEVICE_PROTO.value.device_identity.serialNumber = 'CAMERA';
      raw.STRUCTURE_HOME = { value: {} };
      let result = map(raw, changed === undefined ? undefined : new Map([[changed, {}]]));
      assert.equal(result.full, true);
      assert.equal(result.data.motionCooldown, 30);
      assert.equal(result.data.nest_google_device_uuid, getResourceKey('account', 'HomeGraph', 'camera'));
    });
  }

  test('HomeGraph doorbell Quiet Time deltas use the shared camera mapper without inventing chime settings', () => {
    let raw = fixture(true);
    let value = raw[getResourceKey('account', 'HomeGraph', 'camera')].value;
    let future = Math.floor(Date.now() / 1000) + 600;
    value['quietTime.quietTimeEnabled'] = { boolean: true };
    value['quietTime.endTime'] = { number: future };
    let before = structuredClone(raw);
    let result = doorbell.processRawData(undefined, raw, config, DEVICE_TYPE.DOORBELL)?.CAMERA;
    assert.equal(result.data.quiet_time_ends, future);
    assert.equal(result.data.has_indoor_chime, undefined);
    assert.equal(result.data.indoor_chime_enabled, undefined);
    assert.equal(result.full, false);
    assert.deepEqual(raw, before);
    value['quietTime.quietTimeEnabled'].boolean = false;
    result = doorbell.processRawData(
      undefined,
      raw,
      config,
      DEVICE_TYPE.DOORBELL,
      new Map([[getResourceKey('account', 'HomeGraph', 'camera'), { fields: new Set(['quietTime.quietTimeEnabled']) }]]),
    )?.CAMERA;
    assert.equal(result.data.quiet_time_ends, 0);
    assert.equal(result.data.type, DEVICE_TYPE.DOORBELL);
    assert.equal(value['quietTime.endTime'].number, future);
  });

  for (let legacy of [false, true]) {
    test('HomeGraph event types provide motion and doorbell capabilities without implying enabled state: ' + legacy, () => {
      let raw = fixture(legacy);
      let value = raw[getResourceKey('account', 'HomeGraph', 'camera')].value;
      value.googleHome.traits = ['action.devices.traits.CameraStream'];
      value['entitlement.triggerCapabilities'] = {
        array: { values: (legacy === true ? ['motionSeen', 'doorbell'] : ['motionSeen']).map((text) => ({ text })) },
      };
      let before = structuredClone(raw);
      let result = map(raw);
      assert.equal(result.data.has_motion_detection, true);
      assert.equal(result.data.type, legacy === true ? DEVICE_TYPE.DOORBELL : DEVICE_TYPE.CAMERA);
      assert.equal(result.data.motion_detection_enabled, undefined);
      assert.equal(result.data.serialNumber, 'CAMERA');
      assert.deepEqual(raw, before);
      value['entitlement.triggerCapabilities'].array.values = [{ text: 'soundHeard' }, { text: 'personSeen' }];
      result = map(
        raw,
        new Map([[getResourceKey('account', 'HomeGraph', 'camera'), { fields: new Set(['entitlement.triggerCapabilities']) }]]),
      );
      assert.equal(result.data.has_motion_detection, false);
      assert.equal(result.data.type, legacy === true ? DEVICE_TYPE.DOORBELL : DEVICE_TYPE.CAMERA);
    });
  }

  test('HomeGraph doorbell event capability classifies cameras without adding unrelated capability fields', () => {
    let raw = fixture();
    let value = raw[getResourceKey('account', 'HomeGraph', 'camera')].value;
    value['entitlement.triggerCapabilities'] = { array: { values: [{ text: 'doorbell' }] } };
    let result = map(raw);
    assert.equal(result.data.type, DEVICE_TYPE.DOORBELL);
    assert.equal(result.data.has_motion_detection, false);
    assert.equal(result.data.has_sound_detection, undefined);
    assert.equal(result.data.has_person_detection, undefined);
    // Without a supplied capability list the existing advertised-trait fallback applies.
    for (let invalid of [undefined, { array: { values: {} } }]) {
      value['entitlement.triggerCapabilities'] = invalid;
      assert.equal(map(raw).data.has_motion_detection, true);
      assert.equal(map(raw).data.type, DEVICE_TYPE.CAMERA);
    }
    value['entitlement.triggerCapabilities'] = { array: { values: [] } };
    assert.equal(map(raw).data.has_motion_detection, false);
  });

  let floodlight = await importSource(new URL('../src/plugins/floodlight.js', import.meta.url));
  function floodlightFixture() {
    let raw = fixture();
    raw[getResourceKey('account', 'HomeGraph', 'camera')].value.floodlightId = 'light';
    raw[getResourceKey('account', 'HomeGraph', 'light')] = {
      connection: 'account',
      kind: 'DEVICE',
      source: DATA_SOURCE.HOMEGRAPH,
      value: {
        structureId: 'home',
        googleHome: {
          id: { googleUuid: 'light', thirdPartyId: { idType: 'nest-home-assistant-prod', id: 'private-light' } },
          type: 'action.devices.types.LIGHT',
        },
        'onOff.onOff': { boolean: false },
        'brightness.brightness': { number: 37 },
      },
    };
    return raw;
  }

  for (let [power, brightness] of [
    [false, 0],
    [true, 37],
    [true, 100],
  ]) {
    test('HomeGraph floodlight maps its linked light without protobuf brightness scaling: ' + power + '/' + brightness, () => {
      let raw = floodlightFixture();
      raw[getResourceKey('account', 'HomeGraph', 'light')].value['onOff.onOff'].boolean = power;
      raw[getResourceKey('account', 'HomeGraph', 'light')].value['brightness.brightness'].number = brightness;
      let before = structuredClone(raw);
      let data = floodlight.processRawData(undefined, raw, config, DEVICE_TYPE.FLOODLIGHT)?.CAMERA.data;
      assert.equal(data.type, DEVICE_TYPE.FLOODLIGHT);
      assert.equal(data.serialNumber, 'CAMERA');
      assert.equal(data.nest_google_device_uuid, getResourceKey('account', 'HomeGraph', 'camera'));
      assert.equal(data.has_light, true);
      assert.equal(data.light_enabled, power);
      assert.equal(data.light_brightness, brightness);
      assert.equal(data.floodlightId, undefined);
      assert.equal(data.source, undefined);
      assert.deepEqual(raw, before);
    });
  }

  test('HomeGraph child-only floodlight deltas re-evaluate the owning camera and retain the other light field', () => {
    let raw = floodlightFixture();
    raw[getResourceKey('account', 'HomeGraph', 'light')].value['onOff.onOff'].boolean = true;
    let changed = new Map([[getResourceKey('account', 'HomeGraph', 'light'), { fields: new Set(['onOff.onOff']) }]]);
    let result = floodlight.processRawData(undefined, raw, config, DEVICE_TYPE.FLOODLIGHT, changed)?.CAMERA;
    assert.equal(result.data.light_enabled, true);
    assert.equal(result.data.light_brightness, 37);
    assert.deepEqual(floodlight.processRawData(undefined, raw, config, DEVICE_TYPE.FLOODLIGHT, new Map([['unrelated', {}]])), {});
  });

  for (let invalid of ['unlinked', 'missing', 'account', 'home', 'provider', 'camera']) {
    test('HomeGraph floodlight does not map an unverified light: ' + invalid, () => {
      let raw = floodlightFixture();
      let light = raw[getResourceKey('account', 'HomeGraph', 'light')];
      if (invalid === 'unlinked') {
        delete raw[getResourceKey('account', 'HomeGraph', 'camera')].value.floodlightId;
      }
      if (invalid === 'missing') {
        delete raw[getResourceKey('account', 'HomeGraph', 'light')];
      }
      if (invalid === 'account') {
        light.connection = 'other';
      }
      if (invalid === 'home') {
        light.value.structureId = 'other';
      }
      if (invalid === 'provider') {
        light.value.googleHome.id.thirdPartyId.idType = 'third-party';
      }
      if (invalid === 'camera') {
        light.value.googleHome.type = 'action.devices.types.CAMERA';
      }
      assert.deepEqual(floodlight.processRawData(undefined, raw, config, DEVICE_TYPE.FLOODLIGHT), {});
    });
  }

  for (let brightness of [undefined, null, '50', -1, 101, NaN, Infinity]) {
    test('HomeGraph floodlight preserves unknown or malformed brightness: ' + String(brightness), () => {
      let raw = floodlightFixture();
      raw[getResourceKey('account', 'HomeGraph', 'light')].value['brightness.brightness'] = { number: brightness };
      assert.equal(floodlight.processRawData(undefined, raw, config, DEVICE_TYPE.FLOODLIGHT)?.CAMERA.data.light_brightness, undefined);
    });
  }

  test('HomeGraph floodlight fills missing camera fields from protobuf and retains native light scaling', () => {
    let raw = floodlightFixture();
    raw.DEVICE_PROTO = {
      kind: 'DEVICE',
      source: DATA_SOURCE.PROTOBUF,
      value: structuredClone(fixtures.find((entry) => entry.name === 'floodlight').value),
    };
    raw.DEVICE_PROTO.value.device_identity.serialNumber = 'CAMERA';
    raw.STRUCTURE_HOME = { value: {} };
    let changed = new Map([[getResourceKey('account', 'HomeGraph', 'light'), { fields: new Set(['brightness.brightness']) }]]);
    let result = floodlight.processRawData(undefined, raw, config, DEVICE_TYPE.FLOODLIGHT, changed)?.CAMERA;
    assert.equal(result.full, true);
    assert.equal(result.data.nest_google_device_uuid, getResourceKey('account', 'HomeGraph', 'camera'));
    assert.equal(result.data.serialNumber, 'CAMERA');
    assert.equal(result.data.light_brightness, 37);
  });

  test('an unresolved floodlight association cannot reclassify an existing floodlight as a generic camera', () => {
    let raw = floodlightFixture();
    delete raw[getResourceKey('account', 'HomeGraph', 'light')];
    let result = map(raw);
    assert.equal(result.full, false);
    assert.equal(result.data.type, undefined);
  });

  for (let [resource, expected] of [
    ['google.resource.GreenQuartzResource', 'Doorbell (2nd gen, battery)'],
    ['google.resource.UsticaResource', 'Cam Indoor (3rd gen, wired)'],
    ['google.resource.SpencerResource', 'Cam (2nd gen, wired)'],
    ['google.resource.VenusResource', 'Doorbell (2nd gen, wired)'],
    ['google.resource.RhodesResource', 'Doorbell (3rd gen, wired)'],
    ['nest.resource.NestCamOutdoorResource', 'Cam Outdoor (1st gen, wired)'],
    ['google.resource.LinosaResource', 'Cam Outdoor (2nd gen, wired)'],
    ['nest.resource.NestCamIndoorResource', 'Cam Indoor (1st gen)'],
    ['nest.resource.NestCamIQResource', 'Cam IQ Indoor (1st gen)'],
    ['nest.resource.NestCamIQOutdoorResource', 'Cam IQ Outdoor (1st gen, wired)'],
    ['nest.resource.NestHelloResource', 'Doorbell (1st gen, wired)'],
    ['google.resource.GoogleNewmanResource', 'Max Hub (1st gen, wired)'],
  ]) {
    test('protobuf camera model lookup preserves ' + resource, () => {
      let value = structuredClone(fixtures.find((entry) => entry.name === 'camera').value);
      value.device_info.typeName = resource;
      let raw = { DEVICE_PROTO: { kind: 'DEVICE', source: DATA_SOURCE.PROTOBUF, value }, STRUCTURE_HOME: { value: {} } };
      assert.equal(processRawData(undefined, raw, config)?.TEST.data.model, expected);
    });
  }

  for (let linked of [true, false]) {
    test('protobuf camera model distinguishes the related floodlight service: ' + linked, () => {
      let value = structuredClone(fixtures.find((entry) => entry.name === 'floodlight').value);
      if (linked === false) {
        delete value.related_resources;
      }
      let raw = { DEVICE_PROTO: { kind: 'DEVICE', source: DATA_SOURCE.PROTOBUF, value }, STRUCTURE_HOME: { value: {} } };
      assert.equal(
        processRawData(undefined, raw, config)?.TEST.data.model,
        linked === true ? 'Cam with Floodlight (1st gen, wired)' : 'Cam (2nd gen, battery)',
      );
    });
  }

  test('migrated Nest Hello model resolves from its captured firmware prefix', () => {
    let raw = fixture(true);
    delete raw[getResourceKey('account', 'HomeGraph', 'camera')].value.technicalInformation.model;
    raw[getResourceKey('account', 'HomeGraph', 'camera')].value.googleHome.hardware.softwareVersion =
      'rquartz-user 1 OPENMASTER 517480023 release-keys stable-channel stable-channel';
    assert.equal(map(raw).data.model, 'Doorbell (1st gen, wired)');
  });

  test('HomeGraph floodlight model uses the verified light association despite a shared camera firmware family', () => {
    let raw = floodlightFixture();
    raw[getResourceKey('account', 'HomeGraph', 'camera')].value.googleHome.hardware.softwareVersion = 'nq-user 1 release';
    let changed = new Map([[getResourceKey('account', 'HomeGraph', 'light'), { fields: new Set(['googleHome']) }]]);
    assert.equal(
      floodlight.processRawData(undefined, raw, config, DEVICE_TYPE.FLOODLIGHT, changed)?.CAMERA.data.model,
      'Cam with Floodlight (1st gen, wired)',
    );
  });

  test('unknown firmware names cannot resolve inherited object properties as camera models', () => {
    let raw = fixture();
    delete raw[getResourceKey('account', 'HomeGraph', 'camera')].value.technicalInformation.model;
    for (let prefix of ['__proto__', 'constructor']) {
      raw[getResourceKey('account', 'HomeGraph', 'camera')].value.googleHome.hardware.softwareVersion = prefix;
      assert.equal(map(raw).data.model, 'Nest Cam Outdoor');
    }
  });

  for (let reverse of [false, true]) {
    test('camera field preference is independent of source order and preserves false, zero and related identities: ' + reverse, () => {
      let raw = fixture();
      let id = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'camera');
      raw[id].value.technicalInformation.serialNumber = ' camera ';
      raw[id].value['deviceStatus.online'].boolean = false;
      raw[id].value['onOff.onOff'].boolean = false;
      raw[id].value['charging.capacityRemainingPercentage'] = { number: 0 };
      raw.DEVICE_PROTO = {
        kind: 'DEVICE',
        source: DATA_SOURCE.PROTOBUF,
        connection: 'protobuf-account',
        value: structuredClone(fixtures.find((entry) => entry.name === 'camera').value),
      };
      raw.DEVICE_PROTO.value.device_identity.serialNumber = 'CAMERA';
      raw.DEVICE_PROTO.value.speaker_volume = { volume: 40 };
      raw[id].value.cameraSettings = { speakerVolume: 80 };
      raw.STRUCTURE_HOME = { value: {} };
      if (reverse === true) {
        raw = Object.fromEntries(Object.entries(raw).reverse());
      }
      let before = structuredClone(raw);
      for (let changed of [id, 'DEVICE_PROTO', getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'home', 'STRUCTURE')]) {
        let result = map(raw, new Map([[changed, {}]]));
        assert.equal(result.full, true);
        assert.equal(result.data.serialNumber, 'CAMERA');
        assert.equal(result.data.online, false);
        assert.equal(result.data.streaming_enabled, false);
        assert.equal(result.data.battery_level, 0);
        assert.equal(result.data.audio_enabled, true, 'missing preferred field uses the translator fallback');
        assert.equal(result.data.speaker_volume, 80);
        assert.equal(result.data.nest_google_device_uuid, id);
        assert.equal(result.data.nest_google_home_uuid, getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'home', 'STRUCTURE'));
      }
      assert.deepEqual(raw, before);
      delete raw[id].value.cameraSettings;
      assert.equal(map(raw, new Map([['DEVICE_PROTO', {}]])).data.speaker_volume, 40);
      delete raw[id].value['deviceStatus.online'];
      assert.equal(map(raw, new Map([['DEVICE_PROTO', {}]])).data.online, true);
      delete raw[getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'home', 'STRUCTURE')];
      assert.equal(
        map(raw, new Map([[getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'home', 'STRUCTURE'), {}]])).data.nest_google_device_uuid,
        'DEVICE_PROTO',
      );
    });
  }

  test('camera mapping honours a field-map preference override rather than source-pass order', () => {
    let raw = fixture();
    raw.DEVICE_PROTO = {
      kind: 'DEVICE',
      source: DATA_SOURCE.PROTOBUF,
      value: structuredClone(fixtures.find((entry) => entry.name === 'camera').value),
    };
    raw.DEVICE_PROTO.value.device_identity.serialNumber = 'CAMERA';
    raw.STRUCTURE_HOME = { value: {} };
    raw[getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'camera')].value['deviceStatus.online'].boolean = false;
    let result = processRawData(undefined, raw, config, undefined, undefined, {
      online: {
        required: true,
        prefer: 'google',
        google: { fields: ['liveness'], translate: ({ raw }) => raw.value.liveness.status === 'LIVENESS_DEVICE_STATUS_ONLINE' },
        googlehome: { fields: ['deviceStatus.online'], translate: ({ raw }) => raw.value['deviceStatus.online'].boolean },
      },
    }).CAMERA;
    assert.equal(result.data.online, true);
    assert.equal(result.data.nest_google_device_uuid, getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'camera'));
  });

  // A source may classify this serial differently. Keep its operational fallback
  // until field-map preference has selected the combined device's final type.
  test('doorbell identification retains protobuf camera fallback before combined classification', () => {
    let raw = fixture(true);
    let key = getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'camera');
    raw.STRUCTURE_HOME = { kind: 'STRUCTURE', source: DATA_SOURCE.PROTOBUF, value: {} };
    raw.DEVICE_PROTO = {
      kind: 'DEVICE',
      source: DATA_SOURCE.PROTOBUF,
      value: structuredClone(fixtures.find((entry) => entry.name === 'camera').value),
    };
    raw.DEVICE_PROTO.value.device_identity.serialNumber = 'CAMERA';
    delete raw[key].value['attributes.cameraStream.cameraStreamSupportedProtocols'];
    let result = doorbell.processRawData(undefined, raw, config, DEVICE_TYPE.DOORBELL).CAMERA;
    assert.equal(result.full, true);
    assert.equal(result.data.type, DEVICE_TYPE.DOORBELL);
    assert.equal(result.data.serialNumber, 'CAMERA');
    assert.deepEqual(result.data.streaming_protocols, ['PROTOCOL_WEBRTC']);
  });

  test('camera FFmpeg overrides take precedence independently and respect encoder availability', () => {
    for (let legacy of [false, true]) {
      let raw = fixture(legacy);
      raw[getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'camera')].value['audioSettings.microphoneEnabled'] = { boolean: true };
      let options = { ffmpeg: { valid: true, hwaccel: true, debug: true }, ffmpegHWAccel: true, ffmpegTranscode: true };
      let device = { serialNumber: 'camera' };
      let read = () => processRawData(undefined, raw, { options, devices: [device] }).CAMERA.data.ffmpeg;
      assert.deepEqual(read(), { binary: undefined, valid: true, debug: true, hwaccel: true, transcode: true });
      device.ffmpegTranscode = false;
      assert.deepEqual(read(), { binary: undefined, valid: true, debug: true, hwaccel: true, transcode: false });
      device.ffmpegHWAccel = false;
      device.ffmpegDebug = false;
      assert.deepEqual(read(), { binary: undefined, valid: true, debug: false, hwaccel: false, transcode: false });
      options.ffmpeg.debug = options.ffmpegHWAccel = options.ffmpegTranscode = false;
      device.ffmpegDebug = device.ffmpegHWAccel = device.ffmpegTranscode = true;
      assert.deepEqual(read(), { binary: undefined, valid: true, debug: true, hwaccel: true, transcode: true });
      options.ffmpeg.hwaccel = false;
      assert.equal(read().hwaccel, false);
      options.modernCamera = true;
      assert.equal(read().hwaccel, true);
      delete device.ffmpegHWAccel;
      assert.equal(read().hwaccel, false);
      delete options.ffmpegHWAccel;
      assert.equal(read().hwaccel, true);
      device.ffmpegHWAccel = false;
      assert.equal(read().hwaccel, false);
      delete device.ffmpegHWAccel;
      device.modernCamera = false;
      assert.equal(read().hwaccel, false);
      assert.equal(read().transcode, true);
      options.ffmpeg.valid = false;
      options.ffmpeg.hwaccel = true;
      assert.equal(read().hwaccel, false);
      assert.equal(read().transcode, false);
    }
  });

  test('HomeGraph cameras and doorbells honour the device live-view limit with global fallback', () => {
    for (let legacy of [false, true]) {
      let raw = fixture(legacy);
      raw[getResourceKey('account', DATA_SOURCE.HOMEGRAPH, 'camera')].value['audioSettings.microphoneEnabled'] = { boolean: true };
      let settings = { options: { ffmpeg: {}, maxStreams: 3 }, devices: [{ serialNumber: 'camera', maxStreams: 1 }] };
      assert.equal(processRawData(undefined, raw, settings).CAMERA.data.maxStreams, 1);
      assert.equal(processRawData(undefined, raw, settings).CAMERA.data.modernCamera, false);
      settings.devices[0].modernCamera = true;
      assert.equal(processRawData(undefined, raw, settings).CAMERA.data.modernCamera, true);
      settings.devices[0].maxStreams = 4;
      assert.equal(processRawData(undefined, raw, settings).CAMERA.data.maxStreams, 4);
      settings.devices[0].maxStreams = 5;
      assert.equal(processRawData(undefined, raw, settings).CAMERA.data.maxStreams, 3);
      delete settings.devices[0].maxStreams;
      assert.equal(processRawData(undefined, raw, settings).CAMERA.data.maxStreams, 3);
    }
  });
}
