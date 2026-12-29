// Verify camera cleanup uses managed FFmpeg completion without Homebridge, media backends or network sockets.
// Code version 2026.12.28
import assert from 'node:assert/strict';
import { importSource } from './helpers/import-source.js';
import { Buffer } from 'node:buffer';
import child_process from 'node:child_process';
import dgram from 'node:dgram';
import { channel } from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { format } from 'node:util';
let { default: HKSV } = await importSource(new URL('../src/camera/hksv.js', import.meta.url));
let { default: HKSV3 } = await importSource(new URL('../src/camera/hksv3.js', import.meta.url));
import FFmpeg from '../src/camera/ffmpeg.js';
import hap from './helpers/homebridge-hap.js';
import { processConfig } from '../src/config.js';
import { DATA_SOURCE } from '../src/consts.js';
import { UDPPorts } from '../src/utils.js';
import MediaMuxer from '../src/camera/mediamuxer.js';
import HomeKitDevice from '../src/HomeKitDevice/HomeKitDevice.js';
let { default: Streamer } = await importSource(new URL('../src/camera/streamer.js', import.meta.url));
let { default: WebRTC } = await importSource(new URL('../src/camera/webrtc.js', import.meta.url));

// Replace runtime boundaries while exercising the complete camera implementation and real FFmpeg manager.
let baseModule =
  'data:text/javascript,' +
  encodeURIComponent(
    'import { EventEmitter } from "node:events"; export default class extends EventEmitter {' +
      'constructor(accessory, api, data) {' +
      ' super(); this.hap = api.hap; this.deviceData = data; this.uuid = data.serialNumber; this.log = data.log;' +
      ' }' +
      'addTimer() {} removeTimer() {} postSetupDetail() {} static makeValidHKName(name) { return name; } }',
  );
let replacements = {
  '../HomeKitDevice.js': baseModule,
};
let location = new URL('../src/plugins/camera.js', import.meta.url);
let source = await readFile(location, 'utf8');
source = source.replace(/from '([^']+)'/g, (match, specifier) => {
  let target = replacements[specifier] ?? (specifier.startsWith('.') === true ? new URL(specifier, location).href : specifier);
  return 'from ' + JSON.stringify(target);
});
let { default: Camera, processRawData } = await importSource(location, source);

test('camera fallback images cache existing JPEG buffers without caching missing files', async (t) => {
  t.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Mock probe') }));
  let warnings = [];
  let log = {
    warn: (...args) => warnings.push(args),
    info() {},
    debug() {},
  };
  let minimalHap = { H264Profile: {}, H264Level: {}, VideoCodecType: { H264: 0 }, SRTPCryptoSuites: { NONE: 0 } };
  let exists = t.mock.method(fs, 'existsSync', () => false);
  let missingCamera = new Camera(undefined, { hap: minimalHap }, { serialNumber: 'CACHE-MISSING', description: 'Missing Cam', log });
  assert.equal(warnings.length, 3);
  for (let warning of warnings) {
    assert.match(warning[0], /^Failed to load .* image resource/);
  }
  exists.mock.restore();

  let readFileSync = fs.readFileSync;
  let resourceReads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).endsWith('.jpg') === true) {
      resourceReads++;
    }
    return readFileSync.call(fs, file, ...args);
  });

  let first = new Camera(undefined, { hap: minimalHap }, { serialNumber: 'CACHE-1', description: 'Cam One', log });
  let second = new Camera(undefined, { hap: minimalHap }, { serialNumber: 'CACHE-2', description: 'Cam Two', log });
  assert.equal(resourceReads, 3);
  assert.equal(warnings.length, 3);

  for (let [flags, expectedState] of [
    [{ streaming_protocols: [], online: true, streaming_enabled: true }, 'transfer'],
    [{ streaming_protocols: ['PROTOCOL_WEBRTC'], online: false, streaming_enabled: true }, 'offline'],
    [{ streaming_protocols: ['PROTOCOL_WEBRTC'], online: true, streaming_enabled: false }, 'off'],
  ]) {
    for (let instance of [first, second]) {
      instance.deviceData = { ...instance.deviceData, ...flags };
      let delivered = undefined;
      await instance.handleSnapshotRequest({}, (error, buffer) => {
        assert.equal(error, null, expectedState + ' fallback should succeed');
        delivered = buffer;
      });
      assert.ok(Buffer.isBuffer(delivered) === true && delivered.length > 3);
      assert.deepEqual([...delivered.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    }
  }
  void missingCamera;
});

test('HKSV3 detection requires both modern streaming and recording services on the supplied HAP instance', () => {
  assert.equal(Camera.supportsHKSV3(undefined), false);
  let host = {
    CameraVideoQuality: { HIGH: 0 },
    CameraSensorIntent: { MAIN: 0 },
    CameraController: { prototype: { updateSourceState() {} } },
    Service: { CameraBufferManagement: class {}, CameraClientCertificateManagement: class {}, CameraKeyManagement: class {} },
  };
  assert.equal(Camera.supportsHKSV3(host), false);
  host.HAPLibraryVersion = () => {
    throw new Error('Version unavailable');
  };
  assert.equal(Camera.supportsHKSV3(host), false);
  for (let version of ['unknown', '2.3.1', '2.4.0-beta.26', '2.4.0-beta.27', '2.4.0-beta.100', '2.4.0-rc.1']) {
    host.HAPLibraryVersion = () => version;
    assert.equal(Camera.supportsHKSV3(host), false, version);
  }
  for (let version of ['2.4.0', '2.4.0+build.1', '2.4.1', '2.5.0-beta.1', '2.10.0']) {
    host.HAPLibraryVersion = () => version;
    assert.equal(Camera.supportsHKSV3(host), true, version);
  }
  delete host.Service.CameraKeyManagement;
  assert.equal(Camera.supportsHKSV3(host), false);
});

test('Protobuf cameras default to two live viewers and forward configured counts independently of HKSV', (t) => {
  t.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Mock probe') }));
  let log = { warn() {}, info() {}, debug() {} };
  let hap = { H264Profile: {}, H264Level: {}, VideoCodecType: { H264: 0 }, SRTPCryptoSuites: { NONE: 0 } };
  let source = DATA_SOURCE.PROTOBUF;
  let resource = 'DEVICE_CAMERA';
  let value = {
    device_identity: { serialNumber: 'CAMERA', softwareVersion: '1.0.0' },
    device_info: { typeName: 'google.resource.SpencerResource', pairerId: { resourceId: 'STRUCTURE_HOME' } },
    configuration_done: { deviceReady: true },
    streaming_protocol: { supportedProtocols: ['PROTOCOL_WEBRTC'] },
    label: { label: 'Camera' },
    microphone_settings: {},
    speaker_volume: {},
    observation_trigger_capabilities: {},
    liveness: {},
    recording_toggle: {},
  };
  let raw = { [resource]: { kind: 'DEVICE', source, value }, STRUCTURE_HOME: { value: {} } };
  let changed = new Map([[resource, { fields: new Set(Object.keys(value)) }]]);
  let settings = {
    options: { ffmpeg: { valid: true, hwaccel: true, debug: true }, ffmpegHWAccel: true, ffmpegTranscode: true },
    devices: [{ serialNumber: 'CAMERA', ffmpegDebug: false, ffmpegHWAccel: false, ffmpegTranscode: false }],
  };
  for (let value of [true, false, 'true', undefined]) {
    settings.devices[0].modernCamera = value;
    assert.equal(processRawData(log, raw, settings, undefined, changed).CAMERA.data.modernCamera, value === true);
  }
  settings.options.modernCamera = true;
  delete settings.devices[0].modernCamera;
  assert.equal(processRawData(log, raw, settings, undefined, changed).CAMERA.data.modernCamera, true);
  settings.devices[0].modernCamera = false;
  assert.equal(processRawData(log, raw, settings, undefined, changed).CAMERA.data.modernCamera, false);
  let video = processRawData(log, raw, settings, undefined, changed).CAMERA.data.ffmpeg;
  assert.equal(video.debug, false);
  assert.equal(video.hwaccel, false);
  assert.equal(video.transcode, false);
  delete settings.options.ffmpegHWAccel;
  delete settings.devices[0].ffmpegHWAccel;
  let readHardware = () => processRawData(log, raw, settings, undefined, changed).CAMERA.data.ffmpeg.hwaccel;
  assert.equal(readHardware(), false);
  settings.devices[0].modernCamera = true;
  assert.equal(readHardware(), true);
  settings.options.ffmpegHWAccel = false;
  assert.equal(readHardware(), false);
  settings.devices[0].ffmpegHWAccel = true;
  assert.equal(readHardware(), true);
  for (let maxStreams of [undefined, 1, 2, 3, 4]) {
    for (let hksv of [false, true]) {
      let config = processConfig({ options: { maxStreams, hksv }, devices: [{ serialNumber: 'CAMERA', hksv }] }, log, {});
      let result = processRawData(log, raw, config, undefined, changed).CAMERA;
      assert.equal(result?.full, true, source + ' fixture must produce a complete camera');
      assert.equal(result.data.maxStreams, maxStreams ?? 2);
      assert.equal(result.data.motionCooldown, 30);
      let camera = new Camera(undefined, { hap }, result.data);
      assert.equal(new HKSV(camera).controllerOptions.cameraStreamCount, maxStreams ?? 2);
    }
  }
  for (let [motionCooldown, expected] of [
    [0, 0],
    [60, 60],
    ['45s', 45],
  ]) {
    let config = processConfig({ devices: [{ serialNumber: 'CAMERA', motionCooldown }] }, log, {});
    assert.equal(processRawData(log, raw, config, undefined, changed).CAMERA.data.motionCooldown, expected);
  }
  for (let [maxStreams, expected] of [
    [1, 1],
    [2, 2],
    [3, 3],
    [4, 4],
    ['2', 2],
    [undefined, 3],
    [0, 3],
    [5, 3],
    [1.5, 3],
    [NaN, 3],
    [true, 3],
    [null, 3],
    [{}, 3],
  ]) {
    let config = processConfig({ options: { maxStreams: 3 }, devices: [{ serialNumber: 'CAMERA', maxStreams }] }, log, {});
    let result = processRawData(log, raw, config, undefined, changed).CAMERA;
    assert.equal(result.data.maxStreams, expected);
    let camera = new Camera(undefined, { hap }, result.data);
    assert.equal(new HKSV(camera).controllerOptions.cameraStreamCount, expected);
  }
  // Protobuf ratios must not invent a value when metadata is absent or invalid.
  for (let [width, height, expected] of [
    [4, 3, 4 / 3],
    [16, 9, 16 / 9],
    [0, 3, undefined],
    [4, 0, undefined],
    [-4, 3, undefined],
  ]) {
    value.aspect_ratio = { widthRelative: width, heightRelative: height };
    let config = processConfig({}, log, {});
    let fields = new Set(['aspect_ratio']);
    let result = processRawData(log, raw, config, undefined, new Map([[resource, { fields }]])).CAMERA;
    assert.equal(result.data.aspect_ratio, expected);
  }
  delete value.aspect_ratio;
  assert.equal(processRawData(log, raw, processConfig({}, log, {})).CAMERA.data.aspect_ratio, undefined);
});

function setup(t) {
  t.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Mock probe') }));
  let processes = [];
  t.mock.method(child_process, 'spawn', (binary, args, options) => {
    let child = new EventEmitter();
    child.args = args;
    child.stdio = options.stdio.map(() => new PassThrough());
    [child.stdin, child.stdout, child.stderr] = child.stdio;
    child.kill = t.mock.fn(() => {
      child.stdout.end();
      if (child.deferClose !== true) {
        queueMicrotask(() => child.emit('close', 0, 'SIGKILL'));
      }
      return true;
    });
    child.on('close', () => child.stdout.end());
    processes.push(child);
    return child;
  });
  let port = 10000;
  let sockets = [];
  t.mock.method(dgram, 'createSocket', () => {
    let socket = new EventEmitter();
    let reserved = port++;
    socket.bind = (options, callback) => callback?.();
    socket.address = () => ({ port: reserved });
    socket.close = t.mock.fn((callback) => callback?.());
    socket.send = t.mock.fn();
    sockets.push(socket);
    return socket;
  });
  let camera = new Camera(
    undefined,
    {
      hap: {
        Characteristic: { MotionDetected: 'motion' },
        StreamRequestTypes: { START: 'start', STOP: 'stop', RECONFIGURE: 'reconfigure' },
        CameraController: { generateSynchronisationSource: () => 42 },
        SRTPCryptoSuites: ['AES_CM_128_HMAC_SHA1_80'],
        H264Profile: { HIGH: 2, MAIN: 1 },
        H264Level: { LEVEL4_0: 2, LEVEL3_2: 1 },
        HDSProtocolSpecificErrorReason: { NORMAL: 0 },
      },
    },
    {
      serialNumber: 'camera',
      description: 'Camera',
      online: true,
      streaming_enabled: true,
      audio_enabled: false,
      ffmpeg: { binary: 'ffmpeg', valid: true },
    },
  );
  let handles = [];
  t.mock.method(camera.ffmpeg, 'start', (options) => {
    let handle = FFmpeg.prototype.start.call(camera.ffmpeg, options);
    handles.push(handle);
    return handle;
  });
  camera.video = new HKSV(camera);
  camera.streamer = {};
  camera.controller = { forceStopStreamingSession: t.mock.fn() };
  camera.log = { error: t.mock.fn() };
  let video = new PassThrough();
  // The output boundary owns processes now. Keep these accessory tests isolated
  // from sockets while executing the real FFmpeg command builder and MP4 reader.
  let message = undefined;
  let outputs = [];
  Object.defineProperty(camera, 'message', {
    configurable: true,
    get: () => message,
    set: (handler) => {
      let wrapped = async (...args) => {
        let [, action, request] = args;
        let result = await handler(...args);
        if (action !== Streamer.MESSAGE_TYPE.START_LIVE && action !== Streamer.MESSAGE_TYPE.START_RECORD) {
          return result;
        }
        if (result === undefined) {
          return result;
        }
        let owned = [];
        let closed = false;
        let output = {
          ...result,
          stopped: false,
          stop: async () => {
            if (closed === true) {
              return;
            }
            closed = true;
            output.stopped = true;
            for (let handle of owned) {
              handle.stop('SIGKILL');
            }
            request.options.onClose?.();
          },
          start: (manager, requirements) => {
            let settings = { ...requirements, id: request.sessionID, input: result.input, ports: result.ports, talkback: result.talkback };
            if (action === Streamer.MESSAGE_TYPE.START_RECORD) {
              owned = [manager.startRecording(settings)];
            } else if (requirements.tier !== undefined) {
              owned = [manager.startTier(settings)];
            } else {
              owned = manager.startLive(settings);
            }
            output.fragments = () => manager.fragments(owned[0], request.options.signal);
            for (let handle of owned) {
              handle.finished.then((result) => {
                if (result.expected !== true && closed === false) {
                  let error = result.error ?? new Error('FFmpeg exited unexpectedly');
                  error.message += ' ' + handle.diagnosticLines.join(' | ');
                  request.options.onClose?.(error, result.error?.code ?? 'FFmpeg stopped unexpectedly');
                  output.stop();
                }
              });
            }
          },
        };
        request.options.signal?.addEventListener('abort', () => output.stop(), { once: true });
        outputs.push(output);
        return output;
      };
      wrapped.mock = handler.mock;
      message = wrapped;
    },
  });
  camera.message = t.mock.fn(async () => ({
    video,
    ports: { audioControl: 21001, talkback: 21002 },
    input: { leadSeconds: 10, attach() {} },
  }));
  let crypto = { port: 1234, srtpCryptoSuite: 0, srtp_key: Buffer.alloc(16), srtp_salt: Buffer.alloc(14) };
  let prepare = {
    sessionID: 'one',
    targetAddress: '127.0.0.1',
    sourceAddress: '127.0.0.1',
    addressVersion: 'ipv4',
    video: crypto,
    audio: crypto,
  };
  let start = { sessionID: 'one', type: 'start', video: { pt: 99, mtu: 1378 }, audio: {} };
  t.after(async () => {
    for (let child of processes) {
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    }
    await camera.onShutdown();
  });
  return { camera, processes, handles, prepare, start, video, sockets, outputs };
}

test('the H.264 delegate uses the shared camera snapshot handler', async (t) => {
  let { camera } = setup(t);
  let callback = t.mock.fn();
  let request = { width: 320, height: 240 };
  let handler = t.mock.method(camera, 'handleSnapshotRequest', () => {});
  await camera.video.handleSnapshotRequest(request, callback);
  assert.deepEqual(handler.mock.calls[0].arguments, [request, callback]);
});

test('HKSV3 routes brief tier outages to debug and preserves other HAP problem levels until shutdown', (t) => {
  let { camera } = setup(t);
  camera.controller = new EventEmitter();
  camera.accessory = { UUID: 'front-door' };
  camera.motionService = { optionalCharacteristics: [], addOptionalCharacteristic: t.mock.fn(), updateCharacteristic: t.mock.fn() };
  camera.log = { debug: t.mock.fn(), warn: t.mock.fn(), error: t.mock.fn() };
  let dispose = t.mock.fn();
  camera.hap.onCameraProblem = t.mock.fn(() => ({ [Symbol.dispose]: dispose }));
  let video = new HKSV3(camera);
  video.configureController();
  let [uuid, report] = camera.hap.onCameraProblem.mock.calls[0].arguments;
  assert.equal(uuid, 'front-door');
  for (let kind of ['tier-stalled', 'tier-resumed', 'stream-failed', 'upload-failed']) {
    report({ kind, level: kind === 'upload-failed' ? 'error' : 'warning', sentence: kind });
  }
  assert.deepEqual(camera.log.debug.mock.calls.map((call) => call.arguments.at(-1)), ['tier-stalled', 'tier-resumed']);
  assert.deepEqual(camera.log.warn.mock.calls[0].arguments, ['[%s] %s', camera.deviceData.description, 'stream-failed']);
  assert.deepEqual(camera.log.error.mock.calls[0].arguments, ['[%s] %s', camera.deviceData.description, 'upload-failed']);
  let original = camera.controller;
  camera.controller = new EventEmitter();
  video.shutdown();
  video.shutdown();
  assert.deepEqual(original.eventNames(), []);
  assert.equal(dispose.mock.callCount(), 1);
});

test('HKSV3 reports only finalised uploads for its own accessory until shutdown', (t) => {
  let { camera } = setup(t);
  camera.controller = new EventEmitter();
  camera.accessory = { UUID: 'front-door' };
  camera.motionService = { optionalCharacteristics: [], updateCharacteristic: t.mock.fn() };
  let messages = [];
  let debug = [];
  camera.log = { info: (...args) => messages.push(format(...args)), debug: (...args) => debug.push(format(...args)) };
  let video = new HKSV3(camera);
  t.after(() => video.shutdown());
  video.configureController();
  let uploads = channel('HAP-NodeJS:Camera:CMAFRecording');
  let clip = {
    accessoryUUID: 'front-door', kind: 'clip-finalized', seconds: 32.123, segments: 8, clipID: 'private', sentence: 'private',
  };
  camera.controller.emit('recording-ended', { outcome: 'ended', segments: 8 });
  assert.deepEqual(debug, ['Recording session ended for "Camera"']);
  uploads.publish({ ...clip, accessoryUUID: 'back-door' });
  uploads.publish({ ...clip, accessoryUUID: undefined });
  uploads.publish({ ...clip, kind: 'clip-finalizing' });
  uploads.publish({ ...clip, kind: 'clip-failed' });
  uploads.publish({ ...clip, segments: 'private' });
  assert.deepEqual(messages, []);
  uploads.publish(clip);
  assert.deepEqual(messages, ['Recording uploaded for "Camera" (32.1 seconds)']);
  assert.equal(debug[1], 'HKSV3 clip upload completed for "Camera" (32.1 seconds, 8 segments)');
  video.shutdown();
  uploads.publish(clip);
  assert.equal(messages.length, 1);
  assert.equal(debug.length, 2);
});

test('HKSV3 handles overlapping views and releases only its own controller listeners', async (t) => {
  let { camera } = setup(t);
  camera.video = new HKSV3(camera);
  camera.controller = new EventEmitter();
  camera.controller.updateMotionDetected = t.mock.fn();
  let other = t.mock.fn();
  camera.controller.on('live-view-started', other);
  camera.hap.Characteristic.MotionEnabled = class {
    static UUID = 'motion-enabled';
  };
  camera.hap.Characteristic.ContributingSensors = class {
    static UUID = 'sensors';
  };
  camera.motionService = {
    optionalCharacteristics: [{ UUID: 'motion-enabled' }],
    addOptionalCharacteristic: t.mock.fn(),
    updateCharacteristic: t.mock.fn(),
  };
  camera.controller.motionService = camera.motionService;
  camera.log = { info: t.mock.fn(), debug: t.mock.fn(), warn: t.mock.fn() };
  let messages = [];
  camera.streamer = { hasActiveStreams: () => false, onMessage: async (type) => messages.push(type) };
  camera.video.configureController();
  assert.equal(camera.motionService.addOptionalCharacteristic.mock.callCount(), 1);
  assert.equal(camera.motionService.addOptionalCharacteristic.mock.calls[0].arguments[0], camera.hap.Characteristic.ContributingSensors);
  let local = { where: 'home', sessionIdentifier: 'local', tierId: 1 };
  let remote = { where: 'away', sessionIdentifier: 'remote' };
  camera.controller.emit('live-view-started', remote);
  camera.controller.emit('live-view-started', local);
  camera.controller.emit('live-view-ended', remote);
  assert.deepEqual(camera.log.debug.mock.calls.map((call) => format(...call.arguments)), [
    'HomeKit live view for "Camera" (away, WebRTC answer accepted)',
    'HomeKit live view for "Camera" (home, RTP, high tier)',
  ]);
  camera.log.debug.mock.resetCalls();
  assert.deepEqual(messages, [Streamer.MESSAGE_TYPE.START_BUFFER]);
  camera.controller.emit('live-view-ended', local);
  assert.deepEqual(messages, [Streamer.MESSAGE_TYPE.START_BUFFER, Streamer.MESSAGE_TYPE.STOP_BUFFER]);
  assert.equal(camera.log.info.mock.callCount(), 2);
  camera.controller.emit('recording-started');
  for (let outcome of ['failed', 'gap', 'ended', 'cancelled']) {
    camera.controller.emit('recording-ended', { outcome, segments: 1 });
  }
  assert.equal(camera.log.warn.mock.callCount(), 2);
  assert.equal(camera.log.info.mock.callCount(), 2);
  assert.equal(camera.log.debug.mock.callCount(), 3);
  camera.controller.emit('snapshot-refused', { cause: 'disabled' });
  assert.equal(camera.log.debug.mock.callCount(), 4);
  await camera.onShutdown();
  assert.deepEqual(camera.controller.updateMotionDetected.mock.calls[0].arguments, [false]);
  assert.deepEqual(camera.controller.eventNames(), ['live-view-started']);
  assert.deepEqual(camera.controller.listeners('live-view-started'), [other]);
});

test('modern tiers share the existing camera source and release only their own output', async (t) => {
  let { camera, handles, outputs } = setup(t);
  camera.streamer.onMessage = camera.message.bind(camera, Streamer.MESSAGE);
  camera.controller.updateMotionDetected = t.mock.fn();
  camera.video = new HKSV3(camera);
  assert.equal(camera.video.controllerOptions, undefined);
  Object.assign(camera.hap, {
    Service: { CameraBufferManagement: class {}, CameraClientCertificateManagement: class {}, CameraKeyManagement: class {} },
    HAPLibraryVersion: () => '2.4.0',
    CameraVideoQuality: { HIGHEST: 1, HIGH: 2, MEDIUM: 3, LOW: 4 },
    CameraSensorIntent: { MAIN: 1 },
    CameraController: { prototype: { updateSourceState() {} } },
    uuid: hap.uuid,
  });
  Object.assign(camera.deviceData, { maxStreams: 3, aspect_ratio: 4 / 3, has_microphone: true });
  let supported = new Set(['libopus']);
  t.mock.method(camera.ffmpeg, 'supportsEncoder', (name) => supported.has(name));
  assert.equal(camera.video.controllerOptions, undefined);
  supported.add('libx265');
  camera.deviceData.streaming_protocols = ['PROTOCOL_NEXUSTALK'];
  camera.video = new HKSV3(camera);
  assert.equal(camera.video.controllerOptions, undefined);
  camera.deviceData.has_speaker = true;
  assert.equal(camera.video.controllerOptions, undefined);
  camera.deviceData.has_speaker = false;
  camera.deviceData.streaming_protocols = ['PROTOCOL_NEXUSTALK', 'PROTOCOL_WEBRTC'];
  for (let [ratio, high, medium, low] of [
    [16 / 9, [1920, 1080], [1280, 720], [640, 360]],
    [4 / 3, [1600, 1200], [1440, 1080], [320, 240]],
    [3 / 4, [1200, 1600], [960, 1280], [480, 640]],
    [9 / 16, [1080, 1920], [720, 1280], [360, 640]],
    [1, [1440, 1440], [1080, 1080], [480, 480]],
  ]) {
    camera.deviceData.aspect_ratio = ratio;
    let sensor = new HKSV3(camera).controllerOptions.cameraCapabilities.videoSensors[0];
    assert.deepEqual(sensor.dimensions, { width: high[0], height: high[1] });
    assert.deepEqual(
      sensor.tiers.map((tier) => [tier.width, tier.height, tier.frameRate, tier.bitrate, tier.use]),
      [
        [...high, 30, 1700, 'both'],
        [...medium, 30, 760, 'view'],
        [...low, 15, 180, 'view'],
      ],
    );
  }
  camera.deviceData.aspect_ratio = 4 / 3;
  camera.video = new HKSV3(camera);
  let { streaming, recording, videoSensors, snapshot, webrtc } = camera.video.controllerOptions.cameraCapabilities;
  assert.equal(streaming.maxSessions, undefined);
  assert.equal(webrtc, undefined);
  assert.equal(recording.prebuffer, 4000);
  assert.equal(streaming.delegate.talkbackStarted, undefined);
  Object.assign(camera.deviceData, { has_speaker: true, streaming_protocols: ['PROTOCOL_WEBRTC'] });
  let sink = { write: t.mock.fn(), close: t.mock.fn() };
  camera.streamer.startOpusTalkback = t.mock.fn(() => sink);
  let talker = { defer: t.mock.fn() };
  assert.equal(camera.video.controllerOptions.cameraCapabilities.streaming.delegate.talkbackStarted(talker), sink);
  assert.equal(talker.defer.mock.calls[0].arguments[0], sink.close);
  let jpeg = Buffer.from('picture');
  camera.streamer.captureFrame = () => undefined;
  camera.get = t.mock.fn(async () => ({ camera_snapshot: jpeg }));
  await assert.rejects(snapshot({}, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(camera.get.mock.callCount(), 0);
  assert.equal(await snapshot({}), jpeg);
  assert.equal(camera.get.mock.callCount(), 1);
  let releases = [];
  let tier = { ...videoSensors[0].tiers[2], sound: true };
  let stream = { tier, reason: 'view', defer: (fn) => releases.push(fn), write: t.mock.fn(), fail: t.mock.fn() };
  let start = streaming.delegate.tierDemandStarted;
  camera.deviceData.ffmpeg.debug = true;
  camera.log.debug = t.mock.fn();
  assert.equal(start(stream, new AbortController().signal), undefined);
  await setImmediate();
  let command = camera.log.debug.mock.calls.find((call) => call.arguments[1] === 'video tier 3');
  assert.match(format(...command.arguments), /^FFmpeg video tier 3 for "Camera": .*libx265/);
  assert.match(command.arguments[3], /-probesize 32 .*?-g 15 .*?-frag_duration 66666 /);
  assert.doesNotMatch(command.arguments[3], /rtsp:|12345/);
  assert.equal(
    format(...camera.log.debug.mock.calls.at(-1).arguments),
    'Started HomeKit low tier for "Camera" (view, libx265)',
  );
  camera.deviceData.ffmpeg.debug = false;
  camera.log.debug.mock.resetCalls();
  assert.equal(start(stream, new AbortController().signal), undefined);
  await setImmediate();
  assert.notEqual(camera.message.mock.calls[0].arguments[2].sessionID, camera.message.mock.calls[1].arguments[2].sessionID);
  handles[1].stdout.emit('data', jpeg);
  assert.equal(stream.write.mock.calls[0].arguments[0], jpeg);
  await releases[0]();
  assert.equal(outputs[0].stopped, true);
  assert.equal(outputs[1].stopped, false);
  assert.equal(camera.log.debug.mock.callCount(), 0);
  camera.message.mock.calls[1].arguments[2].options.onClose(new Error('rtsp://private-token'), 'FFmpeg exited with code 28');
  assert.equal(camera.log.debug.mock.callCount(), 0);
  assert.deepEqual(stream.fail.mock.calls[0].arguments, ['FFmpeg exited with code 28']);
  camera.deviceData.ffmpeg.debug = true;
  stream.statistics = t.mock.fn();
  await releases[1]();
  assert.equal(stream.statistics.mock.callCount(), 0);
  assert.equal(format(...camera.log.debug.mock.calls.at(-1).arguments), 'Stopped HomeKit low tier for "Camera"');
  let cancelled = new AbortController();
  cancelled.abort();
  start(stream, cancelled.signal);
  assert.equal(camera.message.mock.callCount(), 2);
  let pending = Promise.withResolvers();
  camera.message.mock.mockImplementationOnce(() => pending.promise);
  start(stream, new AbortController().signal);
  releases.at(-1)();
  assert.equal(camera.message.mock.calls.at(-1).arguments[2].options.signal.aborted, true);
  pending.resolve({ input: {} });
  await setImmediate();
  assert.equal(outputs[2].stopped, true);
  assert.equal(handles.length, 2);
  assert.equal(stream.fail.mock.callCount(), 1);
  camera.ffmpeg.start.mock.mockImplementationOnce(() => {
    throw new Error('rtsp://private-token');
  });
  start(stream, new AbortController().signal);
  await setImmediate();
  assert.equal(outputs.at(-1).stopped, true);
  assert.equal(stream.fail.mock.callCount(), 2);
  assert.doesNotMatch(JSON.stringify(camera.log.debug.mock.calls.map((call) => call.arguments)), /private-token/);
  releases.at(-1)();
  let replacement = Promise.withResolvers();
  camera.message.mock.mockImplementationOnce(() => replacement.promise);
  start(stream, new AbortController().signal);
  camera.streamer = {};
  replacement.resolve({ input: {} });
  await setImmediate();
  assert.equal(outputs[4].stopped, true);
  assert.equal(handles.length, 2);
  assert.equal(stream.fail.mock.callCount(), 3);
  camera.streamer = undefined;
  start(stream, new AbortController().signal);
  await setImmediate();
  assert.deepEqual(stream.fail.mock.calls.at(-1).arguments, ['Camera tier failed to start']);
});

test('stream preparation leaves mapped source addresses and local address selection to HAP', async (t) => {
  let { camera, prepare } = setup(t);
  prepare.sourceAddress = '::ffff:127.0.0.1';
  let callback = t.mock.fn();
  await camera.video.prepareStream(prepare, callback);
  assert.equal(callback.mock.callCount(), 1);
  let [error, response] = callback.mock.calls[0].arguments;
  assert.ifError(error);
  assert.equal(prepare.sourceAddress, '::ffff:127.0.0.1');
  assert.deepEqual(Object.keys(response).sort(), ['audio', 'video']);
  assert.ok(response.audio.port > 0);
  assert.ok(response.video.port > 0);
});

for (let action of ['stop', 'shutdown', 'replacement', 'replacement with late allocation failure']) {
  test('pending live port allocation cannot reclaim the session after ' + action, async (context) => {
    let { camera, prepare, start, processes } = setup(context);
    let pending = Promise.withResolvers();
    let ports = [31001, pending.promise, 31003, 31004];
    let released = [];
    context.mock.method(UDPPorts, 'allocate', () => ports.shift());
    context.mock.method(UDPPorts, 'release', (port) => {
      if (port !== undefined) {
        released.push(port);
      }
    });
    let callback = context.mock.fn();
    let preparing = camera.video.prepareStream(prepare, callback);
    await setImmediate();
    assert.equal(ports.length, 2);

    if (action === 'stop') {
      await camera.video.handleStreamRequest({ type: 'stop', sessionID: prepare.sessionID });
    } else if (action === 'shutdown') {
      await camera.onShutdown();
      let late = context.mock.fn();
      await camera.video.prepareStream(prepare, late);
      assert.match(late.mock.calls[0].arguments[0].message, /shutting down/);
      assert.equal(ports.length, 2);
    } else {
      await camera.video.prepareStream({ ...prepare, video: { ...prepare.video, port: 4567 } }, (error) => assert.ifError(error));
    }
    assert.deepEqual(released, [31001]);
    if (action === 'replacement with late allocation failure') {
      pending.reject(new Error('Failed port allocation'));
    } else {
      pending.resolve(31002);
    }
    await preparing;
    assert.equal(callback.mock.callCount(), 1);
    assert.ok(callback.mock.calls[0].arguments[0] instanceof Error);
    assert.equal(callback.mock.calls[0].arguments[1], undefined);
    assert.deepEqual(released, action === 'replacement with late allocation failure' ? [31001] : [31001, 31002]);

    let started = context.mock.fn();
    await camera.video.handleStreamRequest(start, started);
    if (action === 'stop' || action === 'shutdown') {
      assert.match(started.mock.calls[0].arguments[0].message, /not prepared/);
      assert.equal(processes.length, 0);
    } else {
      assert.ifError(started.mock.calls[0].arguments[0]);
      assert.ok(processes[0].args.some((arg) => String(arg).startsWith('srtp://127.0.0.1:4567?')));
      await camera.video.handleStreamRequest({ type: 'stop', sessionID: prepare.sessionID });
      assert.deepEqual(released.slice(-2), [31003, 31004]);
    }
  });
}

test('STOP during the first live port allocation prevents further preparation', async (context) => {
  let { camera, prepare, start } = setup(context);
  let pending = Promise.withResolvers();
  let allocate = context.mock.method(UDPPorts, 'allocate', () => pending.promise);
  let release = context.mock.method(UDPPorts, 'release');
  let callback = context.mock.fn();
  let preparing = camera.video.prepareStream(prepare, callback);
  let early = context.mock.fn();
  await camera.video.handleStreamRequest(start, early);
  assert.match(early.mock.calls[0].arguments[0].message, /not prepared/);
  await camera.video.handleStreamRequest({ type: 'stop', sessionID: prepare.sessionID });
  pending.resolve(31001);
  await preparing;
  assert.ok(callback.mock.calls[0].arguments[0] instanceof Error);
  assert.equal(allocate.mock.callCount(), 1);
  assert.equal(release.mock.calls.filter((call) => call.arguments[0] === 31001).length, 1);
  assert.equal(camera.message.mock.callCount(), 0);
});

test('live START logs the requested mode without session or SRTP details', async (t) => {
  let { camera, prepare, start } = setup(t);
  camera.log.debug = t.mock.fn();
  let info = [];
  camera.log.info = (...args) => info.push(format(...args));
  Object.assign(start.video, { width: 320, height: 240, fps: 15 });
  await camera.video.prepareStream(prepare, () => {});
  assert.equal(camera.log.debug.mock.callCount(), 0);
  await camera.video.handleStreamRequest(start, () => {});
  assert.equal(camera.log.debug.mock.calls.some((call) => call.arguments[0].includes('FFmpeg')), false);
  let requests = camera.log.debug.mock.calls.filter((call) => call.arguments[0].startsWith('HomeKit requested live video') === true);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].arguments, ['HomeKit requested live video %dx%d @ %d fps for "%s"', 320, 240, 15, 'Camera']);
  await camera.video.handleStreamRequest({ sessionID: start.sessionID, type: 'stop' });
  assert.deepEqual(info, ['Starting live stream from "Camera"', 'Live stream stopped on "Camera"']);
});

test('video diagnostics redact viewer addresses, RTSP paths and SRTP key material', async (t) => {
  let { camera, prepare, start } = setup(t);
  camera.deviceData.ffmpeg.debug = true;
  camera.log.debug = t.mock.fn();
  prepare.video.srtp_key.fill(0x61);
  await camera.video.prepareStream(prepare, () => {});
  assert.deepEqual(camera.log.debug.mock.calls[0].arguments, ['Prepared HomeKit live video for "%s"', 'Camera']);
  await camera.video.handleStreamRequest(start, () => {});
  let command = camera.log.debug.mock.calls.find((call) => call.arguments[1] === 'live streaming');
  assert.match(command.arguments[3], /-srtp_out_params \*\*REDACTED\*\*/);
  assert.doesNotMatch(command.arguments[3], /rtsp:|srtp:|127\.0\.0\.1|12345|YWFhYWFh/);
});

test('HKSV logs only the selected mode and camera name and stays quiet on reset', (t) => {
  let { camera } = setup(t);
  camera.log.debug = t.mock.fn();
  camera.video.updateRecordingConfiguration({ videoCodec: { resolution: [1280, 720, 30], parameters: { bitRate: 2000 } } });
  camera.video.updateRecordingConfiguration(undefined);
  assert.equal(camera.log.debug.mock.callCount(), 1);
  assert.deepEqual(camera.log.debug.mock.calls[0].arguments, [
    'HomeKit selected HKSV recording %dx%d @ %d fps for "%s"',
    1280,
    720,
    30,
    'Camera',
  ]);
});

test('camera cleans up live source and HomeKit on failed FFmpeg spawn', async (t) => {
  let { camera, handles, processes, prepare, start } = setup(t);
  await camera.video.prepareStream(prepare, () => {});
  await camera.video.handleStreamRequest(start, () => {});
  processes[0].emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
  processes[0].emit('close', -2, null);
  await setImmediate();
  assert.equal(
    handles.every((handle) => handle.active === false),
    true,
  );
  assert.equal(camera.controller.forceStopStreamingSession.mock.callCount(), 1);
  await Promise.all(handles.map((handle) => handle.finished));
  assert.equal(
    handles.every((handle) => handle.active === false),
    true,
  );
  assert.equal(
    camera.log.error.mock.calls.some((call) => call.arguments.some((value) => String(value).includes('ENOENT'))),
    true,
  );
});

test('an unrequested successful live process exit also releases camera resources', async (t) => {
  let { camera, handles, processes, prepare, start } = setup(t);
  await camera.video.prepareStream(prepare, () => {});
  await camera.video.handleStreamRequest(start, () => {});
  processes[0].emit('exit', 0, null);
  processes[0].emit('close', 0, null);
  await setImmediate();
  assert.equal(camera.controller.forceStopStreamingSession.mock.callCount(), 1);
  assert.equal(
    handles.every((handle) => handle.active === false),
    true,
  );
});

for (let ratio of [4 / 3, 16 / 9, 3 / 4, 9 / 16, 1, undefined]) {
  test('HomeKit accepts live and recording capabilities for aspect ratio ' + ratio, (context) => {
    let { camera } = setup(context);
    camera.hap = hap;
    camera.deviceData.aspect_ratio = ratio;
    let setupDetail = context.mock.method(camera, 'postSetupDetail');
    let options = new HKSV(camera).controllerOptions;
    assert.equal(setupDetail.mock.callCount(), 0, 'Controller options must not emit setup details');
    assert.deepEqual(options.streamingOptions.video.codec.profiles, [hap.H264Profile.BASELINE, hap.H264Profile.MAIN, hap.H264Profile.HIGH]);
    assert.deepEqual(options.recording.options.video.parameters.profiles, [hap.H264Profile.BASELINE, hap.H264Profile.MAIN]);
    assert.ok(options.streamingOptions.video.codec.levels.includes(hap.H264Level.LEVEL4_0));
    let controller = new hap.CameraController(options);
    assert.ok(controller.constructServices().cameraEventRecordingManagement);
  });
}

test('late completion after requested stop cannot tear down a replacement live session', async (t) => {
  let { camera, handles, processes, prepare, start } = setup(t);
  await camera.video.prepareStream(prepare, () => {});
  await camera.video.handleStreamRequest(start, () => {});
  await camera.video.handleStreamRequest({ sessionID: 'one', type: 'stop' }, () => {});
  await camera.video.prepareStream(prepare, () => {});
  await camera.video.handleStreamRequest(start, () => {});
  processes[0].emit('exit', null, 'SIGKILL');
  processes[0].emit('close', null, 'SIGKILL');
  await setImmediate();
  assert.equal(handles.at(-1).active, true);
  assert.equal(processes[1].kill.mock.callCount(), 0);
  assert.equal(camera.controller.forceStopStreamingSession.mock.callCount(), 1);
  assert.equal(camera.log.error.mock.callCount(), 0);
});

test('recording close during RTP preparation releases a late source without spawning FFmpeg', async (t) => {
  let { camera, handles, processes, video } = setup(t);
  camera.video.updateRecordingConfiguration({
    videoCodec: {
      parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 },
      resolution: [1280, 720, 30],
    },
  });
  let ready = Promise.withResolvers();
  camera.message = t.mock.fn((type, message) => (message === Streamer.MESSAGE_TYPE.START_RECORD ? ready.promise : Promise.resolve()));
  let next = camera.video.handleRecordingStreamRequest('recording').next();
  await camera.video.closeRecordingStream('recording', 0);
  assert.equal(processes.length, 0);
  ready.resolve({ video, ports: { audioControl: 21001, talkback: 21002 }, input: { leadSeconds: 10, attach() {} } });
  assert.equal((await next).done, true);
  assert.equal(
    camera.message.mock.calls.some((call) => call.arguments[1] === Streamer.MESSAGE_TYPE.STOP_RECORD),
    true,
  );
  await Promise.all(handles.map((handle) => handle.finished));
  assert.equal(
    handles.every((handle) => handle.active === false),
    true,
  );
});

test('replacement created during failure cleanup survives the awaited source shutdown', async (t) => {
  let { camera, handles, processes, prepare, start, video } = setup(t);
  await camera.video.prepareStream(prepare, () => {});
  await camera.video.handleStreamRequest(start, () => {});
  let stopped = Promise.withResolvers();
  camera.message = t.mock.fn((type, message) =>
    message === Streamer.MESSAGE_TYPE.STOP_LIVE
      ? stopped.promise
      : Promise.resolve({
          video,
          ports: { audioControl: 21001, talkback: 21002 },
          input: { leadSeconds: 10, attach() {} },
        }),
  );
  processes[0].emit('exit', 1, null);
  processes[0].emit('close', 1, null);
  await camera.video.prepareStream(prepare, () => {});
  await camera.video.handleStreamRequest(start, () => {});
  stopped.resolve();
  await setImmediate();
  assert.equal(handles.at(-1).active, true);
  assert.equal(processes[1].kill.mock.callCount(), 0);
  assert.equal(camera.controller.forceStopStreamingSession.mock.callCount(), 0);
});

test('camera shutdown waits for its FFmpeg process to close', async (t) => {
  let { camera, handles, processes, prepare, start } = setup(t);
  camera.streamer.stopEverything = async () => {};
  await camera.video.prepareStream(prepare, () => {});
  await camera.video.handleStreamRequest(start, () => {});
  processes[0].deferClose = true;
  let settled = false;
  let shutdown = camera.onShutdown().then(() => {
    settled = true;
  });
  await setImmediate();
  assert.equal(settled, false);
  processes[0].emit('exit', null, 'SIGKILL');
  processes[0].emit('close', null, 'SIGKILL');
  await shutdown;
  assert.equal(settled, true);
  await Promise.all(handles.map((handle) => handle.finished));
  assert.equal(
    handles.every((handle) => handle.active === false),
    true,
  );
});

// Exercise both command builders with the same validated encoder options; keep media and process boundaries mocked.
for (let codec of ['libx264', 'h264_nvenc', 'h264_qsv', 'h264_vaapi', 'h264_v4l2m2m', 'h264_videotoolbox']) {
  test('live and HKSV encoding arguments match validated ' + codec + ' settings', async (t) => {
    let { camera, processes, prepare, start } = setup(t);
    let encoding = {
      codec,
      inputArguments:
        codec === 'h264_vaapi'
          ? ['-vaapi_device', '/dev/dri/renderD129']
          : codec === 'h264_qsv'
            ? ['-qsv_device', '/dev/dri/renderD129']
            : [],
      filter: codec === 'h264_vaapi' ? 'format=nv12,hwupload' : codec === 'h264_qsv' ? 'format=nv12' : 'format=yuv420p',
      preset: codec === 'h264_nvenc' ? 'p4' : ['libx264', 'h264_qsv'].includes(codec) === true ? 'veryfast' : undefined,
      outputArguments: {
        libx264: ['-preset', 'veryfast', '-bf', '0'],
        h264_nvenc: ['-preset', 'p4', '-bf', '0', '-tune', 'll', '-zerolatency', '1'],
        h264_qsv: ['-preset', 'veryfast', '-bf', '0'],
        h264_vaapi: [],
        h264_v4l2m2m: ['-bf:v', '0'],
        h264_videotoolbox: ['-realtime', 'true'],
      }[codec],
    };
    t.mock.method(camera.ffmpeg, 'getVideoEncoderOptions', (format, hardware) => {
      assert.equal(format, 'h264');
      assert.equal(hardware, true);
      return encoding;
    });
    camera.deviceData.ffmpeg = { hwaccel: true, transcode: true };
    start.video = { ...start.video, width: 320, height: 240, fps: 15, profile: camera.hap.H264Profile.HIGH, level: 1, max_bit_rate: 180 };
    await camera.video.prepareStream(prepare, () => {});
    await camera.video.handleStreamRequest(start, () => {});
    camera.video.updateRecordingConfiguration({
      videoCodec: { parameters: { profile: 1, level: 1, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 24] },
    });
    let recording = camera.video.handleRecordingStreamRequest('recording');
    let pending = recording.next();
    await setImmediate();
    for (let [index, child] of processes.entries()) {
      let args = child.args;
      assert.equal(args[args.indexOf('-codec:v') + 1], codec);
      // HomeKit's selected rate must not force the source onto a fixed frame clock.
      assert.equal(args[args.indexOf('-fps_mode') + 1], 'passthrough');
      assert.equal(args.includes('-r:v'), false);
      assert.equal(args[args.indexOf('-enc_time_base:v') + 1], '1:90000');
      if (index === 0) {
        assert.equal(args[args.indexOf('-b:v') + 1], '180k');
        assert.equal(args[args.indexOf('-maxrate') + 1], '180k');
        assert.equal(args[args.indexOf('-bufsize') + 1], '360k');
        assert.match(args[args.indexOf('-filter:v') + 1], /^select=.*\*15\).*?,scale=/);
      }
      assert.equal(
        args[args.indexOf('-filter:v') + 1].replace(/^select=.*?,scale=/, 'scale='),
        (index === 0
          ? 'scale=w=320:h=240:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=320:240:(ow-iw)/2:(oh-ih)/2,setsar=1,'
          : 'scale=w=min(iw\\,1280):h=min(ih\\,720):flags=bilinear:force_original_aspect_ratio=decrease:force_divisible_by=2,' +
            'pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,') + encoding.filter,
      );
      if (encoding.inputArguments.length > 0) {
        let position = args.indexOf(encoding.inputArguments[0]);
        assert.ok(position >= 0 && position < args.indexOf('-i'));
        assert.equal(args[position + 1], '/dev/dri/renderD129');
      }
      if (encoding.preset !== undefined) {
        assert.equal(args[args.indexOf('-preset') + 1], encoding.preset);
      } else {
        assert.equal(args.includes('-preset'), false);
      }
      let profiles = codec === 'h264_v4l2m2m' ? ['100', '77'] : ['high', 'main'];
      assert.equal(args[args.indexOf('-profile:v') + 1], profiles[index]);
      if (encoding.outputArguments.length > 0) {
        let position = args.indexOf(encoding.outputArguments[0]);
        assert.ok(position > args.indexOf('-i'));
        assert.deepEqual(args.slice(position, position + encoding.outputArguments.length), encoding.outputArguments);
      }
      assert.equal(args.includes('-level:v'), codec !== 'h264_v4l2m2m');
      assert.equal(args.includes('-threads:v'), codec === 'libx264');
      assert.equal(args.includes('-num_capture_buffers'), codec === 'h264_v4l2m2m' && index === 1);
    }
    assert.equal(processes.length, 2);
    await camera.video.closeRecordingStream('recording');
    assert.equal((await pending).done, true);
  });
}

for (let [protocol, codec, missing] of [
  ['PROTOCOL_WEBRTC', 'opus', 'libopus'],
]) {
  test('legacy ' + codec + ' talkback stays unavailable at setup and live START without ' + missing, async (context) => {
    let { camera, processes, prepare, start } = setup(context);
    Object.assign(camera.deviceData, { audio_enabled: true, has_microphone: true, has_speaker: true, streaming_protocols: [protocol] });
    context.mock.method(camera.ffmpeg, 'supportsEncoder', (name) => name !== missing);
    context.mock.method(camera.ffmpeg, 'supportsDecoder', () => missing !== 'decoder');
    let original = camera.hap;
    camera.hap = hap;
    assert.equal(new HKSV(camera).controllerOptions.streamingOptions.audio.twoWayAudio, false);
    camera.hap = original;
    camera.hap.AudioStreamingCodecType = { AAC_ELD: 'aac' };
    start.audio = { pt: 110, codec: 'aac', max_bit_rate: 24, packet_time: 20, sample_rate: 16, channel: 1 };
    await camera.video.prepareStream(prepare, () => {});
    await camera.video.handleStreamRequest(start, () => {});
    let options = camera.message.mock.calls[0].arguments[2].options;
    assert.equal(options.includeAudio, true);
    assert.equal(options.talkback, undefined);
    assert.equal(processes.length, 1);
    await camera.video.handleStreamRequest({ sessionID: 'one', type: 'stop' });
  });
}

test('muted live view maps the negotiated audio track without requesting talkback', async (context) => {
  let { camera, processes, prepare, start } = setup(context);
  Object.assign(camera.deviceData, { audio_enabled: false, has_microphone: true, has_speaker: true });
  camera.hap.AudioStreamingCodecType = { AAC_ELD: 'aac' };
  context.mock.method(camera.ffmpeg, 'supportsEncoder', () => true);
  context.mock.method(camera.ffmpeg, 'supportsDecoder', () => true);
  start.audio = { pt: 110, codec: 'aac', max_bit_rate: 24, packet_time: 20, sample_rate: 16, channel: 1 };
  await camera.video.prepareStream(prepare, () => {});
  await camera.video.handleStreamRequest(start, () => {});
  let options = camera.message.mock.calls[0].arguments[2].options;
  assert.equal(options.includeAudio, true);
  assert.equal(options.talkback, undefined);
  assert.equal(processes.length, 1);
  assert.ok(processes[0].args.includes('0:a:0'));
  await camera.video.handleStreamRequest({ sessionID: 'one', type: 'stop' });
});

for (let codec of ['opus']) {
  test('camera talkback ' + codec + ' supplies routing settings and wires encoded audio through managed processes', async (context) => {
    let { camera, handles, processes, sockets, prepare, start, video } = setup(context);
    camera.deviceData.audio_enabled = true;
    camera.deviceData.has_speaker = true;
    camera.deviceData.has_microphone = true;
    camera.hap.AudioStreamingCodecType = { AAC_ELD: 'aac', OPUS: 'opus' };
    context.mock.method(camera.ffmpeg, 'supportsEncoder', () => true);
    context.mock.method(camera.ffmpeg, 'supportsDecoder', (decoder) => decoder === 'libfdk_aac');
    let audio = new PassThrough();
    let talkback = new PassThrough();
    camera.message = context.mock.fn(async () => ({
      video,
      audio,
      talkback,
      ports: { audioControl: 21001, talkback: 21002 },
      input: { leadSeconds: 10, attach() {} },
    }));
    start.audio = { pt: 110, codec: 'aac', max_bit_rate: 24, packet_time: 20, sample_rate: 16, channel: 1 };
    await camera.video.prepareStream(prepare, () => {});
    await camera.video.handleStreamRequest(start, () => {});
    assert.equal(processes.length, 2);
    assert.equal(processes[1].args.includes('libopus'), true);
    let talkbackArgs = processes[1].args;
    let timeoutOption = talkbackArgs.indexOf('-listen_timeout');
    assert.ok(timeoutOption > talkbackArgs.indexOf('sdp') && timeoutOption < talkbackArgs.indexOf('-i'));
    assert.equal(talkbackArgs[timeoutOption + 1], '0');
    assert.equal(processes[0].args.includes('-listen_timeout'), false);
    let settings = camera.message.mock.calls[0].arguments[2].options.talkback;
    assert.deepEqual(Object.keys(settings).sort(), ['payloadType', 'port']);
    assert.equal(settings.payloadType, 110);
    assert.equal(typeof settings.port, 'number');
    assert.match(processes[0].args.at(-1), /localrtcpport=21001/);
    assert.match(camera.ffmpeg.start.mock.calls[1].arguments[0].input, /m=audio 21002 /);
    // Camera owns only its video RTCP listener; return-audio sockets belong to Streamer.
    assert.equal(sockets.filter((socket) => socket.listenerCount('message') > 0).length, 1);
    let received = [];
    talkback.on('data', (data) => received.push(data));
    processes[1].stdout.write(Buffer.from([1, 2, 3]));
    assert.deepEqual(received, [Buffer.from([1, 2, 3])]);
    await camera.video.handleStreamRequest({ sessionID: 'one', type: 'stop' });
    assert.equal(handles.at(-1).active, false);
    assert.deepEqual(processes[1].kill.mock.calls[0].arguments, ['SIGKILL']);
  });
}

test('camera RTCP feedback resets its watchdog and expiry follows the normal stop path', async (context) => {
  let { camera, sockets, prepare, start } = setup(context);
  let timers = [];
  camera.addTimer = (...args) => timers.push(args);
  await camera.video.prepareStream(prepare, () => {});
  await camera.video.handleStreamRequest(start);
  assert.equal(timers.at(-1)[0], 'live-rtcp-one');
  assert.equal(timers.at(-1)[1].delay, 30000);
  let socket = sockets.at(-1);
  socket.emit('message', Buffer.alloc(0));
  socket.emit('message', Buffer.from([0, 200, 0, 0]));
  assert.equal(timers.length, 1);
  socket.emit('message', Buffer.from([0x80, 201, 0, 0]));
  assert.equal(timers.at(-1)[1].reset, true);
  assert.equal(timers.at(-1)[1].delay, 10000);
  socket.emit('error', new Error('Fixture RTCP listener failure'));
  await camera.video.handleStreamRequest({ sessionID: 'one', type: 'reconfigure' });
  await camera.onTimer({ timer: timers[0][0], ...timers[0][1].message });
  assert.equal(camera.controller.forceStopStreamingSession.mock.callCount(), 0);
  await camera.video.prepareStream(prepare, () => {});
  await camera.video.handleStreamRequest(start);
  await camera.onTimer({ timer: timers[1][0], ...timers[1][1].message });
  assert.equal(camera.controller.forceStopStreamingSession.mock.callCount(), 0);
  await camera.onTimer({ timer: timers.at(-1)[0], ...timers.at(-1)[1].message });
  assert.equal(camera.controller.forceStopStreamingSession.mock.callCount(), 1);
});

for (let replacement of [false, true]) {
  test('standard HomeKit retires pending outputs when the source disappears, replacement=' + replacement, async (context) => {
    let { camera, processes, prepare, start, outputs } = setup(context);
    await camera.video.prepareStream(prepare, () => {});
    camera.hap = {
      ...camera.hap,
      HDSProtocolError: hap.HDSProtocolError,
      HDSProtocolSpecificErrorReason: hap.HDSProtocolSpecificErrorReason,
    };
    camera.video.updateRecordingConfiguration({
      videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
    });
    let pending = Promise.withResolvers();
    camera.message = context.mock.fn(() => pending.promise);
    let live = camera.video.handleStreamRequest(start);
    let recording = camera.video.handleRecordingStreamRequest('pending').next();
    camera.streamer = replacement === true ? {} : undefined;
    pending.resolve(replacement === true ? {} : undefined);
    let cancelled = hap.HDSProtocolSpecificErrorReason.CANCELLED;
    await Promise.all([
      assert.rejects(live, /Camera streamer unavailable/),
      assert.rejects(recording, (error) => error instanceof hap.HDSProtocolError && error.reason === cancelled),
    ]);
    await camera.video.closeRecordingStream('pending', cancelled);
    assert.equal(camera.message.mock.callCount(), 2);
    assert.equal(processes.length, 0);
    assert.equal(outputs.length, replacement === true ? 2 : 0);
    assert.ok(outputs.every((output) => output.stopped === true));
  });
}

function mp4Box(type, payload = Buffer.alloc(0)) {
  let header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length + 8);
  header.write(type, 4);
  return Buffer.concat([header, payload]);
}
test('HKSV yields fragmented MP4 initialisation before media and stops a waiting generator on close', async (context) => {
  let { camera, handles, processes } = setup(context);
  let info = [];
  camera.log.info = (...args) => info.push(format(...args));
  camera.video.updateRecordingConfiguration({
    videoCodec: {
      parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 },
      resolution: [1280, 720, 30],
    },
  });
  let debug = [];
  camera.log.debug = (...args) => debug.push(format(...args));
  let recording = camera.video.handleRecordingStreamRequest('clip');
  let initial = recording.next();
  await setImmediate();
  assert.deepEqual(info, []);
  assert.ok(debug.includes('Started recording from "Camera" without audio'));
  let filter = processes[0].args[processes[0].args.indexOf('-filter:v') + 1];
  assert.ok(filter.startsWith('scale=w=min(iw\\,1280):h=min(ih\\,720):'));
  let init = Buffer.concat([mp4Box('ftyp', Buffer.from([1])), mp4Box('moov', mp4Box('free', Buffer.from([2])))]);
  processes[0].stdout.write(init.subarray(0, 3));
  processes[0].stdout.write(init.subarray(3));
  assert.deepEqual((await initial).value, { data: init, isLast: false });
  let next = recording.next();
  let media = Buffer.concat([mp4Box('moof', Buffer.from([3])), mp4Box('mdat', Buffer.from([4, 5]))]);
  processes[0].stdout.write(media);
  assert.deepEqual((await next).value, { data: media, isLast: false });
  let pending = recording.next();
  await camera.video.closeRecordingStream('clip', camera.hap.HDSProtocolSpecificErrorReason.NORMAL);
  assert.deepEqual(info, ['Recording completed for "Camera"']);
  assert.equal((await pending).done, true);
  assert.equal(handles[0].active, false);
  processes[0].emit('exit', 0, null);
  processes[0].emit('close', 0, null);
  await Promise.all(handles.map((handle) => handle.finished));
  assert.equal(
    handles.every((handle) => handle.active === false),
    true,
  );
});
test('HKSV declines a request without motion and records the next event on the same stream ID', async (context) => {
  let { camera, processes } = setup(context);
  camera.hap = hap;
  camera.motionService = new hap.Service.MotionSensor();
  camera.motionService.updateCharacteristic(hap.Characteristic.MotionDetected, false);
  camera.log.warn = context.mock.fn();
  camera.video.updateRecordingConfiguration({
    videoCodec: {
      parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 },
      resolution: [1280, 720, 30],
    },
  });
  let cancelled = hap.HDSProtocolSpecificErrorReason.CANCELLED;
  await assert.rejects(camera.video.handleRecordingStreamRequest(1).next(), (error) =>
    error instanceof hap.HDSProtocolError && error.reason === cancelled,
  );
  await camera.video.closeRecordingStream(1, cancelled);
  assert.equal(camera.log.warn.mock.callCount(), 0);
  assert.equal(camera.message.mock.callCount(), 0);
  assert.equal(processes.length, 0);

  camera.motionService.updateCharacteristic(hap.Characteristic.MotionDetected, true);
  let recording = camera.video.handleRecordingStreamRequest(1);
  let initial = recording.next();
  await setImmediate();
  let init = Buffer.concat([mp4Box('ftyp', Buffer.from([1])), mp4Box('moov', mp4Box('free', Buffer.from([2])))]);
  processes[0].stdout.write(init);
  assert.deepEqual((await initial).value, { data: init, isLast: false });
  await camera.video.closeRecordingStream(1, cancelled);
  assert.equal(camera.log.warn.mock.callCount(), 1);
  assert.equal((await recording.next()).done, true);
});

for (let unavailable of ['ffmpeg', 'source', 'configuration']) {
  test('HKSV declines recording without ' + unavailable, async (context) => {
    let { camera, processes } = setup(context);
    if (unavailable === 'ffmpeg') {
      camera.ffmpeg = undefined;
    }
    if (unavailable === 'source') {
      camera.streamer = undefined;
    }
    assert.equal((await camera.video.handleRecordingStreamRequest('unavailable').next()).done, true);
    assert.equal(processes.length, 0);
  });
}

for (let action of ['stop', 'replace']) {
  test('live source completing after ' + action + ' cannot start an obsolete FFmpeg process', async (context) => {
    let { camera, handles, processes, prepare, start, video } = setup(context);
    await camera.video.prepareStream(prepare, () => {});
    let ready = Promise.withResolvers();
    camera.message = context.mock.fn((type, message) => (message === Streamer.MESSAGE_TYPE.START_LIVE ? ready.promise : Promise.resolve()));
    let callback = context.mock.fn();
    let starting = camera.video.handleStreamRequest(start, callback);
    if (action === 'stop') {
      await camera.video.handleStreamRequest({ sessionID: 'one', type: 'stop' });
    } else {
      await camera.video.prepareStream(prepare, () => {});
    }
    let stops = camera.message.mock.calls.filter((call) => call.arguments[1] === Streamer.MESSAGE_TYPE.STOP_LIVE).length;
    ready.resolve({ video, ports: { audioControl: 21001, talkback: 21002 }, input: { leadSeconds: 10, attach() {} } });
    await starting;
    assert.equal(processes.length, 0);
    assert.equal(callback.mock.callCount(), 1);
    assert.equal(
      camera.message.mock.calls.filter((call) => call.arguments[1] === Streamer.MESSAGE_TYPE.STOP_LIVE).length,
      stops,
      'late startup releases its exact output without a second broad stop request',
    );
    if (action === 'replace') {
      camera.message = context.mock.fn(async () => ({
        video,
        ports: { audioControl: 21001, talkback: 21002 },
        input: { leadSeconds: 10, attach() {} },
      }));
      await camera.video.handleStreamRequest(start);
      assert.equal(handles.at(-1).active, true);
    }
  });
}
for (let unavailable of ['streamer', 'ffmpeg', 'session']) {
  test('live startup without ' + unavailable + ' fails without acquiring a source', async (context) => {
    let { camera, processes, prepare, start } = setup(context);
    camera.log.debug = context.mock.fn();
    if (unavailable !== 'session') {
      await camera.video.prepareStream(prepare, () => {});
    }
    if (unavailable === 'streamer') {
      camera.streamer = undefined;
    }
    if (unavailable === 'ffmpeg') {
      camera.ffmpeg = undefined;
    }
    let callback = context.mock.fn();
    await camera.video.handleStreamRequest(start, callback);
    assert.equal(callback.mock.callCount(), 1);
    assert.ok(callback.mock.calls[0].arguments[0] instanceof Error);
    await camera.video.handleStreamRequest(start, callback);
    assert.match(callback.mock.calls[1].arguments[0].message, /not prepared/);
    assert.deepEqual(camera.log.debug.mock.calls.at(-1).arguments, [
      'HomeKit requested live video without a prepared session for "%s"',
      'Camera',
    ]);
    assert.equal(camera.message.mock.callCount(), 0);
    assert.equal(processes.length, 0);
  });
}

for (let completion of ['error', 'exit', 'clean-exit']) {
  test('unexpected talkback ' + completion + ' releases the live source, peer process and sockets', async (context) => {
    let { camera, handles, processes, sockets, prepare, start, video } = setup(context);
    Object.assign(camera.deviceData, { audio_enabled: true, has_speaker: true, has_microphone: true });
    camera.hap.AudioStreamingCodecType = { AAC_ELD: 'aac', OPUS: 'opus' };
    context.mock.method(camera.ffmpeg, 'supportsEncoder', () => true);
    camera.message = context.mock.fn(async () => ({
      video,
      audio: new PassThrough(),
      talkback: new PassThrough(),
      ports: { audioControl: 21001, talkback: 21002 },
      input: { leadSeconds: 10, attach() {} },
    }));
    start.audio = { pt: 110, codec: 'opus', max_bit_rate: 24, packet_time: 20, sample_rate: 24, channel: 1 };
    await camera.video.prepareStream(prepare, () => {});
    await camera.video.handleStreamRequest(start);
    processes[1].stderr.write('rtsp://127.0.0.1/private-token -srtp_out_params private-key\n');
    if (completion === 'error') {
      processes[1].emit('error', new Error('Fixture talkback failed'));
    } else {
      processes[1].emit('exit', completion === 'clean-exit' ? 0 : 1, null);
    }
    processes[1].emit('close', completion === 'clean-exit' ? 0 : 1, null);
    await setImmediate();
    assert.equal(camera.log.error.mock.calls.at(-1).arguments.at(-1), 'FFmpeg stopped unexpectedly');
    assert.doesNotMatch(JSON.stringify(camera.log.error.mock.calls), /private-token|private-key/);
    assert.equal(camera.controller.forceStopStreamingSession.mock.callCount(), 1);
    assert.equal(camera.controller.forceStopStreamingSession.mock.callCount(), 1);
    assert.equal(processes[0].kill.mock.callCount(), 1);
    assert.equal(handles.at(-1).active, false);
    assert.equal(sockets.filter((socket) => socket.listenerCount('message') > 0).length, 0);
  });
}
test('replaced HKSV generators finish without following another process sharing their session key', async (context) => {
  let { camera, processes, video } = setup(context);
  camera.video.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  let recording = camera.video.handleRecordingStreamRequest('reused-clip');
  let waiting = recording.next();
  await setImmediate();
  let replacement = camera.ffmpeg.start({ id: 'record:reused-clip', args: [] });
  processes[1].emit('spawn');
  assert.equal(video.listenerCount('data'), 0);
  processes[0].emit('exit', null, 'SIGTERM');
  processes[0].emit('close', null, 'SIGTERM');
  assert.equal((await waiting).done, true);
  assert.equal(replacement.active, true);
  assert.equal(processes[1].kill.mock.callCount(), 0);
  processes[1].emit('exit', 0, null);
  processes[1].emit('close', 0, null);
  await replacement.finished;
});
test('unexpected HKSV completion wakes a waiting generator and releases the recording source', async (context) => {
  let { camera, handles, processes } = setup(context);
  camera.video.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  let recording = camera.video.handleRecordingStreamRequest('failed-clip');
  let waiting = recording.next();
  await setImmediate();
  processes[0].stderr.write('rtsp://127.0.0.1/private-recording\n');
  processes[0].emit('exit', 1, null);
  processes[0].emit('close', 1, null);
  assert.equal((await waiting).done, true);
  assert.equal(camera.log.error.mock.calls.at(-1).arguments.at(-1), 'FFmpeg stopped unexpectedly');
  assert.doesNotMatch(JSON.stringify(camera.log.error.mock.calls), /private-recording/);
  assert.equal(camera.message.mock.calls.filter((call) => call.arguments[1] === Streamer.MESSAGE_TYPE.STOP_RECORD).length, 0);
  await Promise.all(handles.map((handle) => handle.finished));
  assert.equal(
    handles.every((handle) => handle.active === false),
    true,
  );
});

test('HKSV RTP acquisition failure releases its source without spawning FFmpeg', async (context) => {
  let { camera, processes } = setup(context);
  camera.video.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  let error = new Error('Recording source failed');
  camera.message = context.mock.fn(async (type, message) => {
    if (message === Streamer.MESSAGE_TYPE.START_RECORD) {
      throw error;
    }
  });
  await assert.rejects(camera.video.handleRecordingStreamRequest('source-failure').next(), (caught) => caught === error);
  assert.equal(processes.length, 0);
  assert.equal(camera.message.mock.calls.filter((call) => call.arguments[1] === Streamer.MESSAGE_TYPE.STOP_RECORD).length, 0);
});

test('late recording completion cannot stop a replacement created during source teardown', async (context) => {
  let { camera, processes, handles, video } = setup(context);
  camera.video.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  let first = camera.video.handleRecordingStreamRequest('reused');
  let firstNext = first.next();
  await setImmediate();
  let stopping = Promise.withResolvers();
  camera.message = context.mock.fn((type, message) =>
    message === Streamer.MESSAGE_TYPE.STOP_RECORD
      ? stopping.promise
      : Promise.resolve({
          video,
          ports: { audioControl: 21001, talkback: 21002 },
          input: { leadSeconds: 10, attach() {} },
        }),
  );
  processes[0].emit('exit', 1, null);
  processes[0].emit('close', 1, null);
  assert.equal((await firstNext).done, true);
  let replacement = camera.video.handleRecordingStreamRequest('reused');
  let replacementNext = replacement.next();
  await setImmediate();
  stopping.resolve();
  await setImmediate();
  assert.equal(handles[1].active, true);
  assert.equal(processes[1].kill.mock.callCount(), 0);
  await camera.video.closeRecordingStream('reused', 0);
  assert.equal((await replacementNext).done, true);
  processes[1].emit('exit', null, 'SIGKILL');
  processes[1].emit('close', null, 'SIGKILL');
  await handles[1].finished;
});

for (let sourceCodec of ['opus']) {
  for (let codec of ['aac', 'opus']) {
    test('NUT ' + sourceCodec + ' live input maps both tracks and preserves the ' + codec + ' HomeKit encoder', async (context) => {
      let { camera, handles, processes, prepare, start } = setup(context);
      camera.deviceData.audio_enabled = true;
      camera.hap.AudioStreamingCodecType = { AAC_ELD: 'aac', OPUS: 'opus' };
      start.audio = { pt: 110, codec, max_bit_rate: 24, packet_time: 20, sample_rate: 16, channel: 1 };
      camera.message = context.mock.fn(async () => ({
        video: null,
        audio: null,
        talkback: null,
        ports: { audioControl: 21001, talkback: 21002 },
        input: { leadSeconds: 10, attach() {} },
      }));
      await camera.video.prepareStream(prepare, () => {});
      await camera.video.handleStreamRequest(start, () => {});
      let args = processes[0].args;
      assert.equal(args[args.indexOf('-fflags') + 1], '+discardcorrupt+genpts');
      assert.equal(args.includes('-copyts'), true);
      assert.equal(args.includes('-probesize'), sourceCodec === 'opus');
      assert.equal(args[args.indexOf('-analyzeduration') + 1], '200000');
      assert.equal(args[args.indexOf('-i') - 1], 'nut');
      assert.equal(args[args.indexOf('-i') + 1], 'pipe:0');
      assert.equal(args.includes('0:a:0'), true);
      assert.equal(args.includes('1:a:0'), false);
      assert.equal(args.includes('-use_wallclock_as_timestamps'), false);
      assert.equal(args.includes('pipe:3'), false);
      assert.equal(args.includes('pipe:0'), true);
      assert.equal(args.includes(codec === 'aac' ? 'libfdk_aac' : 'libopus'), true);
      assert.equal(args.includes('-filter:a'), false);
      assert.equal(args[args.indexOf('-ar') + 1], '16000');
      assert.equal(args[args.indexOf('-ac') + 1], '1');
      assert.equal(camera.ffmpeg.start.mock.calls[0].arguments[0].input, undefined);
      await camera.video.handleStreamRequest({ sessionID: 'one', type: 'stop' });
      assert.equal(
        handles.every((handle) => handle.active === false),
        true,
      );
    });
  }
}

for (let sourceCodec of ['opus']) {
  test('HKSV ' + sourceCodec + ' source uses NUT input and preserves recording transcoding', async (context) => {
    let { camera, processes } = setup(context);
    camera.deviceData.audio_enabled = true;
    camera.hap.Characteristic.RecordingAudioActive = { ENABLE: 1 };
    camera.controller.recordingManagement = {
      recordingManagementService: { getCharacteristic: () => ({ value: 1 }) },
    };
    camera.video.updateRecordingConfiguration({
      videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
    });
    let recording = camera.video.handleRecordingStreamRequest('native-audio');
    let waiting = recording.next();
    await setImmediate();
    let args = processes[0].args;
    assert.equal(args[args.indexOf('-i') - 1], 'nut');
    assert.equal(args.includes('s16le'), false);
    assert.equal(args.includes('pipe:3'), false);
    assert.equal(args.includes('0:a:0'), true);
    assert.equal(args.includes('-copyts'), true);
    assert.equal(args.includes('aac_low'), true);
    assert.equal(args.includes('-probesize'), sourceCodec === 'opus');
    assert.equal(args[args.indexOf('-analyzeduration') + 1], '200000');
    assert.equal(args[args.indexOf('-filter:a') + 1], 'aresample=first_pts=0');
    assert.equal(args[args.indexOf('-ar') + 1], '16000');
    assert.equal(args[args.indexOf('-ac') + 1], '1');
    assert.equal(args[args.indexOf('-codec:v') + 1], 'libx264');
    assert.equal(args[args.indexOf('-fps_mode') + 1], 'passthrough');
    assert.equal(args[args.indexOf('-enc_time_base:v') + 1], '1:90000');
    assert.equal(args[args.indexOf('-g:v') + 1], '120');
    assert.equal(args.includes('frag_keyframe+empty_moov+default_base_moof'), true);
    assert.equal(args.includes('pipe:0'), true);
    assert.equal(args[args.indexOf('-fflags') + 1], sourceCodec === 'aac' ? '+discardcorrupt+genpts' : '+discardcorrupt+genpts+nofillin');
    await camera.video.closeRecordingStream('native-audio');
    await waiting;
  });
}

test('late RTP preparation cannot stop a replacement recording with the same id', async (context) => {
  let { camera, handles } = setup(context);
  camera.video.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  let ready = Promise.withResolvers();
  let starts = 0;
  camera.message = context.mock.fn(async (type, message) => {
    if (message === Streamer.MESSAGE_TYPE.START_RECORD) {
      if (starts++ === 0) {
        return ready.promise;
      }
      return { ports: { audioControl: 21001, talkback: 21002 }, input: { leadSeconds: 10, attach() {} } };
    }
  });
  let first = camera.video.handleRecordingStreamRequest('pending').next();
  await camera.video.closeRecordingStream('pending', 0);
  let second = camera.video.handleRecordingStreamRequest('pending').next();
  await setImmediate();
  ready.resolve({ ports: { audioControl: 21001, talkback: 21002 }, input: { leadSeconds: 10, attach() {} } });
  assert.equal((await first).done, true);
  assert.equal(handles.length, 1);
  assert.equal(handles[0].active, true);
  assert.equal(camera.message.mock.calls.filter((call) => call.arguments[1] === Streamer.MESSAGE_TYPE.STOP_RECORD).length, 1);
  await camera.video.closeRecordingStream('pending', 0);
  assert.equal((await second).done, true);
});

test('recording process creation failure releases the prepared RTP output', async (context) => {
  let { camera } = setup(context);
  camera.video.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  context.mock.method(camera.ffmpeg, 'start', () => {
    throw new Error('Spawn failed');
  });
  await assert.rejects(camera.video.handleRecordingStreamRequest('spawn-failure').next(), /Spawn failed/);
  assert.equal(camera.message.mock.calls.filter((call) => call.arguments[1] === Streamer.MESSAGE_TYPE.STOP_RECORD).length, 0);
});

test('HomeKit withdrawing live permission during preparation prevents FFmpeg startup', async (context) => {
  let { camera, processes, prepare, start } = setup(context);
  await camera.video.prepareStream(prepare, () => {});
  let pending = Promise.withResolvers();
  camera.message = context.mock.fn(() => pending.promise);
  let live = camera.video.handleStreamRequest(start);
  camera.controller.streamingAllowed = false;
  pending.resolve({ ports: {}, input: {} });
  await assert.rejects(live, /streaming was disabled/);
  assert.equal(processes.length, 0);
});

for (let action of ['closeRecordingStream', 'onShutdown', 'HAP abort']) {
  test('pending recording retired by ' + action + ' cannot start FFmpeg after RTP preparation', async (context) => {
    let { camera, processes } = setup(context);
    camera.video.updateRecordingConfiguration({
      videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
    });
    let ready = Promise.withResolvers();
    camera.message = context.mock.fn((type, message) =>
      message === Streamer.MESSAGE_TYPE.START_RECORD ? ready.promise : Promise.resolve(),
    );
    let hub = new AbortController();
    let waiting = camera.video.handleRecordingStreamRequest('pending', hub.signal).next();
    if (action === 'HAP abort') {
      hub.abort();
      assert.equal(camera.message.mock.calls[0].arguments[2].options.signal.aborted, true);
      assert.equal((await camera.video.handleRecordingStreamRequest('cancelled', hub.signal).next()).done, true);
      assert.equal(camera.message.mock.callCount(), 1);
    } else if (action === 'onShutdown') {
      await camera.onShutdown();
    } else {
      await camera.video.closeRecordingStream('pending', 0);
    }
    ready.resolve({ ports: { audioControl: 21001, talkback: 21002 }, input: { leadSeconds: 10, attach() {} } });
    assert.equal((await waiting).done, true);
    assert.equal(processes.length, 0);
    assert.equal(
      camera.message.mock.calls.some((call) => call.arguments[1] === Streamer.MESSAGE_TYPE.STOP_RECORD),
      action === 'closeRecordingStream',
    );
  });
}

test('failed retired RTP preparation leaves a pending same-id recording replacement owned', async (context) => {
  let { camera, handles } = setup(context);
  camera.video.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  let oldSource = Promise.withResolvers();
  let newSource = Promise.withResolvers();
  let starts = 0;
  camera.message = context.mock.fn((type, message) =>
    message === Streamer.MESSAGE_TYPE.START_RECORD ? (starts++ === 0 ? oldSource.promise : newSource.promise) : Promise.resolve(),
  );
  let first = camera.video.handleRecordingStreamRequest('reused').next();
  await camera.video.closeRecordingStream('reused', 0);
  let second = camera.video.handleRecordingStreamRequest('reused').next();
  let failed = assert.rejects(first, /Retired source failed/);
  oldSource.reject(new Error('Retired source failed'));
  await failed;
  assert.equal(camera.message.mock.calls.filter((call) => call.arguments[1] === Streamer.MESSAGE_TYPE.STOP_RECORD).length, 1);
  newSource.resolve({ ports: { audioControl: 21001, talkback: 21002 }, input: { leadSeconds: 10, attach() {} } });
  await setImmediate();
  assert.equal(handles.length, 1);
  assert.equal(handles[0].active, true);
  await camera.video.closeRecordingStream('reused', 0);
  assert.equal((await second).done, true);
});

test('old FFmpeg completion cannot retire a same-id recording still preparing RTP', async (context) => {
  let { camera, processes, handles } = setup(context);
  camera.video.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  let first = camera.video.handleRecordingStreamRequest('reused').next();
  await setImmediate();
  let ready = Promise.withResolvers();
  camera.message = context.mock.fn((type, message) => (message === Streamer.MESSAGE_TYPE.START_RECORD ? ready.promise : Promise.resolve()));
  let second = camera.video.handleRecordingStreamRequest('reused').next();
  processes[0].emit('exit', 1, null);
  processes[0].emit('close', 1, null);
  assert.equal((await first).done, true);
  assert.equal(camera.message.mock.calls.filter((call) => call.arguments[1] === Streamer.MESSAGE_TYPE.STOP_RECORD).length, 0);
  ready.resolve({ ports: { audioControl: 21001, talkback: 21002 }, input: { leadSeconds: 10, attach() {} } });
  await setImmediate();
  assert.equal(handles.length, 2);
  assert.equal(handles[1].active, true);
  await camera.video.closeRecordingStream('reused', 0);
  assert.equal((await second).done, true);
});

test('Camera and MediaMuxer avoid conflicting UDP port selections', async (context) => {
  let { camera, prepare } = setup(context);
  let prepared = undefined;
  await camera.video.prepareStream(prepare, (error, response) => {
    prepared = response;
  });
  let createSocket = dgram.createSocket;
  let nextPort = prepared.video.port;
  context.mock.method(dgram, 'createSocket', () => {
    let socket = createSocket();
    if (nextPort !== undefined) {
      let port = nextPort;
      nextPort = undefined;
      socket.address = () => ({ port });
    }
    return socket;
  });
  let muxer = new MediaMuxer({ audioControl: true });
  context.after(() => muxer.close());
  await muxer.prepare();
  assert.notEqual(muxer.ports.audioControl, prepared.video.port);
  assert.notEqual(muxer.ports.audioControl, prepared.audio.port);
  await camera.onShutdown();
  nextPort = prepared.video.port;
  let reused = await UDPPorts.allocate();
  assert.equal(reused, prepared.video.port);
  UDPPorts.release(reused);
});

test('failed Camera preparation releases a port already selected before reporting the error', async (context) => {
  let { camera, prepare } = setup(context);
  camera.log.debug = context.mock.fn();
  let createSocket = dgram.createSocket;
  let count = 0;
  let firstPort = undefined;
  let failure = new Error('Fixture second allocation failure');
  context.mock.method(dgram, 'createSocket', () => {
    let socket = createSocket();
    if (count++ === 0) {
      firstPort = socket.address().port;
    } else if (count === 2) {
      socket.bind = () => {
        throw failure;
      };
    }
    return socket;
  });
  let callback = context.mock.fn();
  await camera.video.prepareStream(prepare, callback);
  assert.equal(callback.mock.calls[0].arguments[0], failure);
  assert.deepEqual(camera.log.debug.mock.calls[0].arguments, ['Failed to reserve live video ports for "%s"', 'Camera']);
  context.mock.method(dgram, 'createSocket', () => {
    let socket = createSocket();
    socket.address = () => ({ port: firstPort });
    return socket;
  });
  let reused = await UDPPorts.allocate();
  assert.equal(reused, firstPort);
  UDPPorts.release(reused);
});

// Use the real dispatcher and streamers to catch retained listeners after replacement.
test('camera routes commands only to its current streamer after transport replacement', async (t) => {
  HomeKitDevice.PLUGIN_NAME = 'camera-routing-test';
  class Receiver extends HomeKitDevice {
    onMessage(...args) {
      return Camera.prototype.onMessage.call(this, ...args);
    }
  }
  let data = {
    serialNumber: 'camera-routing',
    description: 'Camera',
    manufacturer: 'Nest',
    model: 'Camera',
    softwareVersion: '1.0',
    online: true,
    streaming_enabled: true,
  };
  let camera = new Receiver(undefined, { hap, version: 2.5, on() {} }, data);
  let firstTransport = new WebRTC();
  let secondTransport = new WebRTC();
  for (let transport of [firstTransport, secondTransport]) {
    transport.open = t.mock.fn(async () => transport.setState(WebRTC.STATE.CONNECTING));
    transport.close = t.mock.fn(async () => transport.setState(WebRTC.STATE.CLOSED));
    transport.shutdown = t.mock.fn(async () => {});
  }
  let first = new Streamer(camera.uuid, data, { webrtc: firstTransport });
  camera.streamer = first;
  t.after(async () => {
    await first.stopEverything();
    await camera.streamer?.stopEverything();
    await camera.remove();
  });
  await camera.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.START_BUFFER);
  assert.equal(first.isBuffering(), true);
  await first.stopEverything();
  camera.streamer = new Streamer(camera.uuid, data, { webrtc: secondTransport });
  firstTransport.open.mock.resetCalls();
  await camera.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.START_BUFFER);
  assert.equal(first.isBuffering(), false);
  assert.equal(firstTransport.open.mock.callCount(), 0);
  assert.equal(camera.streamer.isBuffering(), true);
  assert.equal(secondTransport.open.mock.callCount(), 1);
  await camera.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.STOP_BUFFER);
  assert.equal(camera.streamer.isBuffering(), false);
});

test('muting a Protobuf microphone preserves advertised talkback capability', (context) => {
  context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('fabricated probe') }));
  context.mock.method(FFmpeg.prototype, 'supportsEncoder', () => true);
  context.mock.method(FFmpeg.prototype, 'supportsDecoder', (decoder) => decoder === 'libfdk_aac');
  let log = { warn() {}, info() {}, debug() {} };
  let results = [];
  for (let enabled of [false, true]) {
    let value = {
      device_identity: { serialNumber: 'REVIEWCAM', softwareVersion: '1.0.0' },
      device_info: { typeName: 'google.resource.SpencerResource', pairerId: { resourceId: 'STRUCTURE_HOME' } },
      configuration_done: { deviceReady: true },
      streaming_protocol: { supportedProtocols: ['PROTOCOL_WEBRTC'] },
      label: { label: 'Camera' },
      microphone_settings: { enableMicrophone: enabled },
      speaker_volume: { volume: 50 },
      observation_trigger_capabilities: {},
      liveness: {},
      recording_toggle: {},
    };
    let raw = { DEVICE_CAMERA: { kind: 'DEVICE', source: DATA_SOURCE.PROTOBUF, value }, STRUCTURE_HOME: { value: {} } };
    let changed = new Map([['DEVICE_CAMERA', { fields: new Set(Object.keys(value)) }]]);
    let config = processConfig({}, log, {});
    let result = processRawData(log, raw, config, undefined, changed).REVIEWCAM;
    assert.equal(result.full, true);
    result.data.ffmpeg = { valid: true, binary: '/fabricated/ffmpeg' };
    let camera = new Camera(undefined, { hap }, result.data);
    results.push({
      enabled,
      hasMicrophone: result.data.has_microphone,
      twoWayAudio: new HKSV(camera).controllerOptions.streamingOptions.audio.twoWayAudio,
    });
  }
  assert.deepEqual(results, [
    { enabled: false, hasMicrophone: true, twoWayAudio: true },
    { enabled: true, hasMicrophone: true, twoWayAudio: true },
  ]);
});

test('legacy live view always encodes an HEVC source as H264', async (context) => {
  let { camera, processes, prepare, start } = setup(context);
  camera.deviceData.ffmpeg.transcode = false;
  camera.streamer.videoCodec = 'h264';
  camera.message.mock.mockImplementation(async () => {
    camera.streamer.videoCodec = 'h265';
    return { ports: {}, input: { leadSeconds: 10, attach() {} } };
  });
  start.video = { ...start.video, width: 320, height: 240, fps: 15, max_bit_rate: 180 };
  await camera.video.prepareStream(prepare, () => {});
  await camera.video.handleStreamRequest(start, () => {});
  let args = processes[0].args;
  assert.equal(args[args.indexOf('-codec:v') + 1], 'libx264');
});
