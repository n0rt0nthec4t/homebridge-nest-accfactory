// Verify camera cleanup uses managed FFmpeg completion without Homebridge, media backends or network sockets.
// Code version 2026.12.18
import assert from 'node:assert/strict';
import { importSource } from './helpers/import-source.js';
import { Buffer } from 'node:buffer';
import child_process from 'node:child_process';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { URL } from 'node:url';
import FFmpeg from '../src/plugins/camera/ffmpeg.js';
import hap from './helpers/homebridge-hap.js';
import { processConfig } from '../src/config.js';
import { DATA_SOURCE } from '../src/consts.js';
import { UDPPorts } from '../src/utils.js';
import RTPMuxer from '../src/plugins/camera/rtpmuxer.js';
import HomeKitDevice from '../src/HomeKitDevice/HomeKitDevice.js';
import Streamer from '../src/plugins/camera/streamer.js';
import StreamTransport from '../src/plugins/camera/streamtransport.js';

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
let streamModule =
  'data:text/javascript,' +
  encodeURIComponent(
    'export default class { static MESSAGE = "streamer"; ' +
      'static MESSAGE_TYPE = { START_LIVE: "start_live", STOP_LIVE: "stop_live",' +
      'START_RECORD: "start_record", STOP_RECORD: "stop_record", START_BUFFER: "start-buffer", STOP_BUFFER: "stop-buffer" };' +
      'static CODEC_TYPE = { AAC: "aac", SPEEX: "speex", OPUS: "opus" }; }',
  );
let replacements = {
  '../HomeKitDevice.js': baseModule,
  './camera/streamer.js': streamModule,
  './camera/nexustalk.js': 'data:text/javascript,export default class { static TALKBACK_CODEC = "speex"; }',
  './camera/webrtc.js': 'data:text/javascript,export default class { static TALKBACK_CODEC = "opus"; }',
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
    [{ migrating: true, online: true, streaming_enabled: true }, 'transfer'],
    [{ migrating: false, online: false, streaming_enabled: true }, 'offline'],
    [{ migrating: false, online: true, streaming_enabled: false }, 'off'],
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
  assert.equal(Camera.supportsHKSV3(host), true);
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
  for (let maxStreams of [undefined, 1, 2, 3, 4]) {
    for (let hksv of [false, true]) {
      let config = processConfig({ options: { maxStreams, hksv }, devices: [{ serialNumber: 'CAMERA', hksv }] }, log, {});
      let result = processRawData(log, raw, config, undefined, changed).CAMERA;
      assert.equal(result?.full, true, source + ' fixture must produce a complete camera');
      assert.equal(result.data.maxStreams, maxStreams ?? 2);
      assert.equal(result.data.motionCooldown, 30);
      let camera = new Camera(undefined, { hap }, result.data);
      assert.equal(camera.generateControllerOptions().cameraStreamCount, maxStreams ?? 2);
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
    assert.equal(camera.generateControllerOptions().cameraStreamCount, expected);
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
  camera.streamer = { codecs: {} };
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
        if (action !== 'start_live' && action !== 'start_record') {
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
            if (action === 'start_record') {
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
                  request.options.onClose?.(error);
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
    input: { type: 'rtp', url: 'rtsp://127.0.0.1:12345/record' },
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

test('modern tiers share the existing camera source and release only their own output', async (t) => {
  let { camera, handles, outputs } = setup(t);
  assert.equal(camera.generateHKSV3ControllerOptions(), undefined);
  Object.assign(camera.hap, {
    Service: { CameraBufferManagement: class {}, CameraClientCertificateManagement: class {}, CameraKeyManagement: class {} },
    CameraVideoQuality: { HIGH: 1, MEDIUM: 2, LOW: 3 },
    CameraSensorIntent: { MAIN: 1 },
    CameraController: { prototype: { updateSourceState() {} } },
    uuid: hap.uuid,
  });
  Object.assign(camera.deviceData, { maxStreams: 3, aspect_ratio: 4 / 3, has_microphone: true });
  let supported = new Set(['libopus']);
  t.mock.method(camera.ffmpeg, 'supportsEncoder', (name) => supported.has(name));
  assert.equal(camera.generateHKSV3ControllerOptions(), undefined);
  supported.add('libx265');
  camera.deviceData.streaming_protocols = ['PROTOCOL_NEXUSTALK'];
  assert.equal(camera.generateHKSV3ControllerOptions().cameraCapabilities.streaming.delegate.talkbackStarted, undefined);
  camera.deviceData.has_speaker = true;
  assert.equal(camera.generateHKSV3ControllerOptions(), undefined);
  camera.deviceData.has_speaker = false;
  camera.deviceData.streaming_protocols = ['PROTOCOL_NEXUSTALK', 'PROTOCOL_WEBRTC'];
  let { streaming, recording, videoSensors, snapshot } = camera.generateHKSV3ControllerOptions().cameraCapabilities;
  assert.equal(streaming.maxSessions, 3);
  assert.equal(recording.prebuffer, 4000);
  assert.deepEqual(
    videoSensors[0].tiers.map((tier) => [tier.width, tier.height, tier.frameRate, tier.use]),
    [
      [1152, 864, 30, 'both'],
      [960, 720, 30, 'view'],
      [320, 240, 15, 'view'],
    ],
  );
  assert.equal(streaming.delegate.talkbackStarted, undefined);
  Object.assign(camera.deviceData, { has_speaker: true, streaming_protocols: ['PROTOCOL_WEBRTC'] });
  let sink = { write: t.mock.fn(), close: t.mock.fn() };
  camera.streamer.startOpusTalkback = t.mock.fn(() => sink);
  let talker = { defer: t.mock.fn() };
  assert.equal(camera.generateHKSV3ControllerOptions().cameraCapabilities.streaming.delegate.talkbackStarted(talker), sink);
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
  let command = camera.log.debug.mock.calls.find((call) => call.arguments[1] === 'HEVC tier');
  assert.match(command.arguments[3], /libx265/);
  assert.doesNotMatch(command.arguments[3], /rtsp:|12345/);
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
  assert.deepEqual(camera.log.debug.mock.calls.map((call) => call.arguments.slice(1)), [
    [3, 'view', 320, 240, 15, 'Camera', 'libx265'],
    [3, 'Camera'],
  ]);
  camera.message.mock.calls[1].arguments[2].options.onClose(new Error('hidden'));
  assert.deepEqual(stream.fail.mock.calls[0].arguments, ['Camera tier ended unexpectedly']);
  await releases[1]();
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
  camera.streamer = undefined;
  start(stream, new AbortController().signal);
  await setImmediate();
  assert.deepEqual(stream.fail.mock.calls.at(-1).arguments, ['Camera tier failed to start']);
});

test('stream preparation leaves mapped source addresses and local address selection to HAP', async (t) => {
  let { camera, prepare } = setup(t);
  prepare.sourceAddress = '::ffff:127.0.0.1';
  let callback = t.mock.fn();
  await camera.prepareStream(prepare, callback);
  assert.equal(callback.mock.callCount(), 1);
  let [error, response] = callback.mock.calls[0].arguments;
  assert.ifError(error);
  assert.equal(prepare.sourceAddress, '::ffff:127.0.0.1');
  assert.deepEqual(Object.keys(response).sort(), ['audio', 'video']);
  assert.ok(response.audio.port > 0);
  assert.ok(response.video.port > 0);
});

test('live START logs the requested mode without session or SRTP details', async (t) => {
  let { camera, prepare, start } = setup(t);
  camera.log.debug = t.mock.fn();
  Object.assign(start.video, { width: 320, height: 240, fps: 15 });
  await camera.handleStreamRequest(start, () => {});
  await camera.prepareStream(prepare, () => {});
  assert.equal(camera.log.debug.mock.callCount(), 0);
  await camera.handleStreamRequest(start, () => {});
  assert.equal(camera.log.debug.mock.calls.some((call) => call.arguments[0].includes('FFmpeg')), false);
  let requests = camera.log.debug.mock.calls.filter((call) => call.arguments[0].startsWith('HomeKit requested live video') === true);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].arguments, ['HomeKit requested live video %dx%d @ %d fps for "%s"', 320, 240, 15, 'Camera']);
});

test('video diagnostics redact viewer addresses, RTSP paths and SRTP key material', async (t) => {
  let { camera, prepare, start } = setup(t);
  camera.deviceData.ffmpeg.debug = true;
  camera.log.debug = t.mock.fn();
  prepare.video.srtp_key.fill(0x61);
  await camera.prepareStream(prepare, () => {});
  await camera.handleStreamRequest(start, () => {});
  let command = camera.log.debug.mock.calls.find((call) => call.arguments[1] === 'live streaming');
  assert.match(command.arguments[3], /-srtp_out_params \*\*REDACTED\*\*/);
  assert.doesNotMatch(command.arguments[3], /rtsp:|srtp:|127\.0\.0\.1|12345|YWFhYWFh/);
});

test('HKSV logs only the selected mode and camera name and stays quiet on reset', (t) => {
  let { camera } = setup(t);
  camera.log.debug = t.mock.fn();
  camera.updateRecordingConfiguration({ videoCodec: { resolution: [1280, 720, 30], parameters: { bitRate: 2000 } } });
  camera.updateRecordingConfiguration(undefined);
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
  await camera.prepareStream(prepare, () => {});
  await camera.handleStreamRequest(start, () => {});
  processes[0].emit('error', new Error('ENOENT'));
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
  await camera.prepareStream(prepare, () => {});
  await camera.handleStreamRequest(start, () => {});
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
    let options = camera.generateControllerOptions();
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
  await camera.prepareStream(prepare, () => {});
  await camera.handleStreamRequest(start, () => {});
  await camera.handleStreamRequest({ sessionID: 'one', type: 'stop' }, () => {});
  await camera.prepareStream(prepare, () => {});
  await camera.handleStreamRequest(start, () => {});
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
  camera.updateRecordingConfiguration({
    videoCodec: {
      parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 },
      resolution: [1280, 720, 30],
    },
  });
  let ready = Promise.withResolvers();
  camera.message = t.mock.fn((type, message) => (message === 'start_record' ? ready.promise : Promise.resolve()));
  let next = camera.handleRecordingStreamRequest('recording').next();
  await camera.closeRecordingStream('recording', 0);
  assert.equal(processes.length, 0);
  ready.resolve({ video, ports: { audioControl: 21001, talkback: 21002 }, input: { type: 'rtp', url: 'rtsp://127.0.0.1:12345/record' } });
  assert.equal((await next).done, true);
  assert.equal(
    camera.message.mock.calls.some((call) => call.arguments[1] === 'stop_record'),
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
  await camera.prepareStream(prepare, () => {});
  await camera.handleStreamRequest(start, () => {});
  let stopped = Promise.withResolvers();
  camera.message = t.mock.fn((type, message) =>
    message === 'stop_live'
      ? stopped.promise
      : Promise.resolve({
          video,
          ports: { audioControl: 21001, talkback: 21002 },
          input: { type: 'rtp', url: 'rtsp://127.0.0.1:12345/record' },
        }),
  );
  processes[0].emit('exit', 1, null);
  processes[0].emit('close', 1, null);
  await camera.prepareStream(prepare, () => {});
  await camera.handleStreamRequest(start, () => {});
  stopped.resolve();
  await setImmediate();
  assert.equal(handles.at(-1).active, true);
  assert.equal(processes[1].kill.mock.callCount(), 0);
  assert.equal(camera.controller.forceStopStreamingSession.mock.callCount(), 0);
});

test('camera shutdown waits for its FFmpeg process to close', async (t) => {
  let { camera, handles, processes, prepare, start } = setup(t);
  camera.streamer.stopEverything = async () => {};
  await camera.prepareStream(prepare, () => {});
  await camera.handleStreamRequest(start, () => {});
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
    start.video = { ...start.video, profile: camera.hap.H264Profile.HIGH, level: 1, max_bit_rate: 2000 };
    await camera.prepareStream(prepare, () => {});
    await camera.handleStreamRequest(start, () => {});
    camera.updateRecordingConfiguration({
      videoCodec: { parameters: { profile: 1, level: 1, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 24] },
    });
    let recording = camera.handleRecordingStreamRequest('recording');
    let pending = recording.next();
    await setImmediate();
    for (let [index, child] of processes.entries()) {
      let args = child.args;
      assert.equal(args[args.indexOf('-codec:v') + 1], codec);
      // HomeKit's selected rate must not force the source onto a fixed frame clock.
      assert.equal(args[args.indexOf('-fps_mode') + 1], 'passthrough');
      assert.equal(args.includes('-r:v'), false);
      assert.equal(
        args[args.indexOf('-filter:v') + 1],
        (index === 0
          ? ''
          : 'scale=w=1280:h=720:flags=bilinear:force_original_aspect_ratio=decrease:force_divisible_by=2,' +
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
      assert.equal(args.includes('-num_capture_buffers'), codec === 'h264_v4l2m2m' && index === 1);
    }
    assert.equal(processes.length, 2);
    await camera.closeRecordingStream('recording');
    assert.equal((await pending).done, true);
  });
}

for (let [protocol, codec, missing] of [
  ['PROTOCOL_NEXUSTALK', 'speex', 'libspeex'],
  ['PROTOCOL_WEBRTC', 'opus', 'libopus'],
  ['PROTOCOL_NEXUSTALK', 'speex', 'decoder'],
]) {
  test('legacy ' + codec + ' talkback stays unavailable at setup and live START without ' + missing, async (context) => {
    let { camera, processes, prepare, start } = setup(context);
    Object.assign(camera.deviceData, { audio_enabled: true, has_microphone: true, has_speaker: true, streaming_protocols: [protocol] });
    camera.streamer.codecs = { audio: codec === 'opus' ? 'opus' : 'aac', talkback: codec };
    context.mock.method(camera.ffmpeg, 'supportsEncoder', (name) => name !== missing);
    context.mock.method(camera.ffmpeg, 'supportsDecoder', () => missing !== 'decoder');
    let original = camera.hap;
    camera.hap = hap;
    assert.equal(camera.generateControllerOptions().streamingOptions.audio.twoWayAudio, false);
    camera.hap = original;
    camera.hap.AudioStreamingCodecType = { AAC_ELD: 'aac' };
    start.audio = { pt: 110, codec: 'aac', max_bit_rate: 24, packet_time: 20, sample_rate: 16, channel: 1 };
    await camera.prepareStream(prepare, () => {});
    await camera.handleStreamRequest(start, () => {});
    let options = camera.message.mock.calls[0].arguments[2].options;
    assert.equal(options.includeAudio, true);
    assert.equal(options.talkback, undefined);
    assert.equal(processes.length, 1);
    await camera.handleStreamRequest({ sessionID: 'one', type: 'stop' });
  });
}

test('muted live view maps the negotiated audio track without requesting talkback', async (context) => {
  let { camera, processes, prepare, start } = setup(context);
  Object.assign(camera.deviceData, { audio_enabled: false, has_microphone: true, has_speaker: true });
  camera.streamer.codecs = { audio: 'opus', talkback: 'opus' };
  camera.hap.AudioStreamingCodecType = { AAC_ELD: 'aac' };
  context.mock.method(camera.ffmpeg, 'supportsEncoder', () => true);
  context.mock.method(camera.ffmpeg, 'supportsDecoder', () => true);
  start.audio = { pt: 110, codec: 'aac', max_bit_rate: 24, packet_time: 20, sample_rate: 16, channel: 1 };
  await camera.prepareStream(prepare, () => {});
  await camera.handleStreamRequest(start, () => {});
  let options = camera.message.mock.calls[0].arguments[2].options;
  assert.equal(options.includeAudio, true);
  assert.equal(options.talkback, undefined);
  assert.equal(processes.length, 1);
  assert.ok(processes[0].args.includes('0:a:0'));
  await camera.handleStreamRequest({ sessionID: 'one', type: 'stop' });
});

for (let codec of ['opus', 'speex']) {
  test('camera talkback ' + codec + ' supplies routing settings and wires encoded audio through managed processes', async (context) => {
    let { camera, handles, processes, sockets, prepare, start, video } = setup(context);
    camera.deviceData.audio_enabled = true;
    camera.deviceData.has_speaker = true;
    camera.deviceData.has_microphone = true;
    camera.streamer.codecs = { audio: 'aac', talkback: codec };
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
      input: { type: 'rtp', url: 'rtsp://127.0.0.1:12345/live' },
    }));
    start.audio = { pt: 110, codec: 'aac', max_bit_rate: 24, packet_time: 20, sample_rate: 16, channel: 1 };
    await camera.prepareStream(prepare, () => {});
    await camera.handleStreamRequest(start, () => {});
    assert.equal(processes.length, 2);
    assert.equal(processes[1].args.includes(codec === 'opus' ? 'libopus' : 'libspeex'), true);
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
    await camera.handleStreamRequest({ sessionID: 'one', type: 'stop' });
    assert.equal(handles.at(-1).active, false);
    assert.deepEqual(processes[1].kill.mock.calls[0].arguments, ['SIGKILL']);
  });
}

test('camera RTCP feedback resets its watchdog and expiry follows the normal stop path', async (context) => {
  let { camera, sockets, prepare, start } = setup(context);
  let timers = [];
  camera.addTimer = (...args) => timers.push(args);
  await camera.prepareStream(prepare, () => {});
  await camera.handleStreamRequest(start);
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
  await camera.handleStreamRequest({ sessionID: 'one', type: 'reconfigure' });
  await camera.onTimer({ timer: 'live-rtcp-one', sessionID: 'one' });
  assert.equal(camera.controller.forceStopStreamingSession.mock.callCount(), 1);
});

function mp4Box(type, payload = Buffer.alloc(0)) {
  let header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length + 8);
  header.write(type, 4);
  return Buffer.concat([header, payload]);
}
test('HKSV yields fragmented MP4 initialisation before media and stops a waiting generator on close', async (context) => {
  let { camera, handles, processes } = setup(context);
  camera.updateRecordingConfiguration({
    videoCodec: {
      parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 },
      resolution: [1280, 720, 30],
    },
  });
  let recording = camera.handleRecordingStreamRequest('clip');
  let initial = recording.next();
  await setImmediate();
  assert.match(processes[0].args[processes[0].args.indexOf('-filter:v') + 1], /^scale=w=1280:h=720:/);
  let init = Buffer.concat([mp4Box('ftyp', Buffer.from([1])), mp4Box('moov', mp4Box('free', Buffer.from([2])))]);
  processes[0].stdout.write(init.subarray(0, 3));
  processes[0].stdout.write(init.subarray(3));
  assert.deepEqual((await initial).value, { data: init, isLast: false });
  let next = recording.next();
  let media = Buffer.concat([mp4Box('moof', Buffer.from([3])), mp4Box('mdat', Buffer.from([4, 5]))]);
  processes[0].stdout.write(media);
  assert.deepEqual((await next).value, { data: media, isLast: false });
  let pending = recording.next();
  await camera.closeRecordingStream('clip', camera.hap.HDSProtocolSpecificErrorReason.NORMAL);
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
for (let unavailable of ['ffmpeg', 'source', 'configuration', 'motion']) {
  test('HKSV declines recording without ' + unavailable, async (context) => {
    let { camera, processes } = setup(context);
    if (unavailable === 'ffmpeg') {
      camera.ffmpeg = undefined;
    }
    if (unavailable === 'source') {
      camera.streamer = undefined;
    }
    if (unavailable === 'motion') {
      camera.motionService = { getCharacteristic: () => ({ value: false }), updateCharacteristic() {} };
    }
    assert.equal((await camera.handleRecordingStreamRequest('unavailable').next()).done, true);
    assert.equal(processes.length, 0);
  });
}

for (let action of ['stop', 'replace']) {
  test('live source completing after ' + action + ' cannot start an obsolete FFmpeg process', async (context) => {
    let { camera, handles, processes, prepare, start, video } = setup(context);
    await camera.prepareStream(prepare, () => {});
    let ready = Promise.withResolvers();
    camera.message = context.mock.fn((type, message) => (message === 'start_live' ? ready.promise : Promise.resolve()));
    let callback = context.mock.fn();
    let starting = camera.handleStreamRequest(start, callback);
    if (action === 'stop') {
      await camera.handleStreamRequest({ sessionID: 'one', type: 'stop' });
    } else {
      await camera.prepareStream(prepare, () => {});
    }
    let stops = camera.message.mock.calls.filter((call) => call.arguments[1] === 'stop_live').length;
    ready.resolve({ video, ports: { audioControl: 21001, talkback: 21002 }, input: { type: 'rtp', url: 'rtsp://127.0.0.1:12345/record' } });
    await starting;
    assert.equal(processes.length, 0);
    assert.equal(callback.mock.callCount(), 1);
    assert.equal(
      camera.message.mock.calls.filter((call) => call.arguments[1] === 'stop_live').length,
      stops,
      'late startup releases its exact output without a second broad stop request',
    );
    if (action === 'replace') {
      camera.message = context.mock.fn(async () => ({
        video,
        ports: { audioControl: 21001, talkback: 21002 },
        input: { type: 'rtp', url: 'rtsp://127.0.0.1:12345/record' },
      }));
      await camera.handleStreamRequest(start);
      assert.equal(handles.at(-1).active, true);
    }
  });
}
for (let unavailable of ['streamer', 'ffmpeg', 'session']) {
  test('live startup without ' + unavailable + ' acknowledges without acquiring a source', async (context) => {
    let { camera, processes, prepare, start } = setup(context);
    if (unavailable !== 'session') {
      await camera.prepareStream(prepare, () => {});
    }
    if (unavailable === 'streamer') {
      camera.streamer = undefined;
    }
    if (unavailable === 'ffmpeg') {
      camera.ffmpeg = undefined;
    }
    let callback = context.mock.fn();
    await camera.handleStreamRequest(start, callback);
    assert.equal(callback.mock.callCount(), 1);
    assert.equal(camera.message.mock.callCount(), 0);
    assert.equal(processes.length, 0);
  });
}

for (let completion of ['error', 'exit', 'clean-exit']) {
  test('unexpected talkback ' + completion + ' releases the live source, peer process and sockets', async (context) => {
    let { camera, handles, processes, sockets, prepare, start, video } = setup(context);
    Object.assign(camera.deviceData, { audio_enabled: true, has_speaker: true, has_microphone: true });
    camera.streamer.codecs = { audio: 'aac', talkback: 'opus' };
    camera.hap.AudioStreamingCodecType = { AAC_ELD: 'aac', OPUS: 'opus' };
    context.mock.method(camera.ffmpeg, 'supportsEncoder', () => true);
    camera.message = context.mock.fn(async () => ({
      video,
      audio: new PassThrough(),
      talkback: new PassThrough(),
      ports: { audioControl: 21001, talkback: 21002 },
      input: { type: 'rtp', url: 'rtsp://127.0.0.1:12345/live' },
    }));
    start.audio = { pt: 110, codec: 'opus', max_bit_rate: 24, packet_time: 20, sample_rate: 24, channel: 1 };
    await camera.prepareStream(prepare, () => {});
    await camera.handleStreamRequest(start);
    processes[1].stderr.write('Fixture talkback final diagnostic\n');
    if (completion === 'error') {
      processes[1].emit('error', new Error('Fixture talkback failed'));
    } else {
      processes[1].emit('exit', completion === 'clean-exit' ? 0 : 1, null);
    }
    processes[1].emit('close', completion === 'clean-exit' ? 0 : 1, null);
    await setImmediate();
    assert.equal(
      camera.log.error.mock.calls.some((call) => String(call.arguments.at(-1)).includes('Fixture talkback final diagnostic') === true),
      true,
    );
    assert.equal(camera.controller.forceStopStreamingSession.mock.callCount(), 1);
    assert.equal(camera.controller.forceStopStreamingSession.mock.callCount(), 1);
    assert.equal(processes[0].kill.mock.callCount(), 1);
    assert.equal(handles.at(-1).active, false);
    assert.equal(sockets.filter((socket) => socket.listenerCount('message') > 0).length, 0);
  });
}
test('replaced HKSV generators finish without following another process sharing their session key', async (context) => {
  let { camera, processes, video } = setup(context);
  camera.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  let recording = camera.handleRecordingStreamRequest('reused-clip');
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
  camera.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  let recording = camera.handleRecordingStreamRequest('failed-clip');
  let waiting = recording.next();
  await setImmediate();
  processes[0].emit('exit', 1, null);
  processes[0].emit('close', 1, null);
  assert.equal((await waiting).done, true);
  assert.equal(camera.message.mock.calls.filter((call) => call.arguments[1] === 'stop_record').length, 0);
  await Promise.all(handles.map((handle) => handle.finished));
  assert.equal(
    handles.every((handle) => handle.active === false),
    true,
  );
});

test('HKSV RTP acquisition failure releases its source without spawning FFmpeg', async (context) => {
  let { camera, processes } = setup(context);
  camera.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  let error = new Error('Recording source failed');
  camera.message = context.mock.fn(async (type, message) => {
    if (message === 'start_record') {
      throw error;
    }
  });
  await assert.rejects(camera.handleRecordingStreamRequest('source-failure').next(), (caught) => caught === error);
  assert.equal(processes.length, 0);
  assert.equal(camera.message.mock.calls.filter((call) => call.arguments[1] === 'stop_record').length, 0);
});

test('late recording completion cannot stop a replacement created during source teardown', async (context) => {
  let { camera, processes, handles, video } = setup(context);
  camera.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  let first = camera.handleRecordingStreamRequest('reused');
  let firstNext = first.next();
  await setImmediate();
  let stopping = Promise.withResolvers();
  camera.message = context.mock.fn((type, message) =>
    message === 'stop_record'
      ? stopping.promise
      : Promise.resolve({
          video,
          ports: { audioControl: 21001, talkback: 21002 },
          input: { type: 'rtp', url: 'rtsp://127.0.0.1:12345/record' },
        }),
  );
  processes[0].emit('exit', 1, null);
  processes[0].emit('close', 1, null);
  assert.equal((await firstNext).done, true);
  let replacement = camera.handleRecordingStreamRequest('reused');
  let replacementNext = replacement.next();
  await setImmediate();
  stopping.resolve();
  await setImmediate();
  assert.equal(handles[1].active, true);
  assert.equal(processes[1].kill.mock.callCount(), 0);
  await camera.closeRecordingStream('reused', 0);
  assert.equal((await replacementNext).done, true);
  processes[1].emit('exit', null, 'SIGKILL');
  processes[1].emit('close', null, 'SIGKILL');
  await handles[1].finished;
});

for (let sourceCodec of ['opus', 'aac']) {
  for (let codec of ['aac', 'opus']) {
    test('RTP ' + sourceCodec + ' live input maps both tracks and preserves the ' + codec + ' HomeKit encoder', async (context) => {
      let { camera, handles, processes, prepare, start } = setup(context);
      camera.deviceData.audio_enabled = true;
      camera.streamer.codecs = { audio: sourceCodec };
      camera.hap.AudioStreamingCodecType = { AAC_ELD: 'aac', OPUS: 'opus' };
      start.audio = { pt: 110, codec, max_bit_rate: 24, packet_time: 20, sample_rate: 16, channel: 1 };
      camera.message = context.mock.fn(async () => ({
        video: null,
        audio: null,
        talkback: null,
        ports: { audioControl: 21001, talkback: 21002 },
        input: { type: 'rtp', url: 'rtsp://127.0.0.1:12345/owned-session' },
      }));
      await camera.prepareStream(prepare, () => {});
      await camera.handleStreamRequest(start, () => {});
      let args = processes[0].args;
      assert.equal(args[args.indexOf('-fflags') + 1], sourceCodec === 'aac' ? '+discardcorrupt+genpts' : '+discardcorrupt+genpts+nofillin');
      assert.equal(args.includes('-copyts'), true);
      assert.equal(args.includes('-analyzeduration'), sourceCodec === 'opus');
      assert.equal(args[args.indexOf('-rtsp_transport') + 1], 'tcp');
      assert.equal(args[args.indexOf('-i') + 1], 'rtsp://127.0.0.1:12345/owned-session');
      assert.equal(args.includes('0:a:0'), true);
      assert.equal(args.includes('1:a:0'), false);
      assert.equal(args.includes('-use_wallclock_as_timestamps'), false);
      assert.equal(args.includes('pipe:3'), false);
      assert.equal(args.includes('pipe:0'), false);
      assert.equal(args.includes(codec === 'aac' ? 'libfdk_aac' : 'libopus'), true);
      assert.equal(args.includes('-filter:a'), false);
      assert.equal(args[args.indexOf('-ar') + 1], '16000');
      assert.equal(args[args.indexOf('-ac') + 1], '1');
      assert.equal(camera.ffmpeg.start.mock.calls[0].arguments[0].input, undefined);
      await camera.handleStreamRequest({ sessionID: 'one', type: 'stop' });
      assert.equal(
        handles.every((handle) => handle.active === false),
        true,
      );
    });
  }
}

for (let sourceCodec of ['opus', 'aac']) {
  test('HKSV ' + sourceCodec + ' source uses RTP input and preserves recording transcoding', async (context) => {
    let { camera, processes } = setup(context);
    camera.deviceData.audio_enabled = true;
    camera.streamer.codecs = { audio: sourceCodec };
    camera.hap.Characteristic.RecordingAudioActive = { ENABLE: 1 };
    camera.controller.recordingManagement = {
      recordingManagementService: { getCharacteristic: () => ({ value: 1 }) },
    };
    camera.updateRecordingConfiguration({
      videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
    });
    let recording = camera.handleRecordingStreamRequest('native-audio');
    let waiting = recording.next();
    await setImmediate();
    let args = processes[0].args;
    assert.equal(args[args.indexOf('-rtsp_transport') + 1], 'tcp');
    assert.equal(args.includes('s16le'), false);
    assert.equal(args.includes('pipe:3'), false);
    assert.equal(args.includes('0:a:0'), true);
    assert.equal(args.includes('-copyts'), true);
    assert.equal(args.includes('aac_low'), true);
    assert.equal(args.includes('-analyzeduration'), false);
    assert.equal(args[args.indexOf('-filter:a') + 1], 'aresample=first_pts=0');
    assert.equal(args[args.indexOf('-ar') + 1], '16000');
    assert.equal(args[args.indexOf('-ac') + 1], '1');
    assert.equal(args[args.indexOf('-codec:v') + 1], 'libx264');
    assert.equal(args[args.indexOf('-fps_mode') + 1], 'passthrough');
    assert.equal(args[args.indexOf('-enc_time_base:v') + 1], '1:90000');
    assert.equal(args[args.indexOf('-g:v') + 1], '120');
    assert.equal(args.includes('frag_keyframe+empty_moov+default_base_moof'), true);
    assert.equal(args.includes('pipe:0'), false);
    assert.equal(args[args.indexOf('-fflags') + 1], sourceCodec === 'aac' ? '+discardcorrupt+genpts' : '+discardcorrupt+genpts+nofillin');
    await camera.closeRecordingStream('native-audio');
    await waiting;
  });
}

test('late RTP preparation cannot stop a replacement recording with the same id', async (context) => {
  let { camera, handles } = setup(context);
  camera.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  let ready = Promise.withResolvers();
  let starts = 0;
  camera.message = context.mock.fn(async (type, message) => {
    if (message === 'start_record') {
      if (starts++ === 0) {
        return ready.promise;
      }
      return { ports: { audioControl: 21001, talkback: 21002 }, input: { type: 'rtp', url: 'rtsp://127.0.0.1:12345/replacement' } };
    }
  });
  let first = camera.handleRecordingStreamRequest('pending').next();
  await camera.closeRecordingStream('pending', 0);
  let second = camera.handleRecordingStreamRequest('pending').next();
  await setImmediate();
  ready.resolve({ ports: { audioControl: 21001, talkback: 21002 }, input: { type: 'rtp', url: 'rtsp://127.0.0.1:12345/old' } });
  assert.equal((await first).done, true);
  assert.equal(handles.length, 1);
  assert.equal(handles[0].active, true);
  assert.equal(camera.message.mock.calls.filter((call) => call.arguments[1] === 'stop_record').length, 1);
  await camera.closeRecordingStream('pending', 0);
  assert.equal((await second).done, true);
});

test('recording process creation failure releases the prepared RTP output', async (context) => {
  let { camera } = setup(context);
  camera.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  context.mock.method(camera.ffmpeg, 'start', () => {
    throw new Error('Spawn failed');
  });
  await assert.rejects(camera.handleRecordingStreamRequest('spawn-failure').next(), /Spawn failed/);
  assert.equal(camera.message.mock.calls.filter((call) => call.arguments[1] === 'stop_record').length, 0);
});

for (let action of ['closeRecordingStream', 'onShutdown']) {
  test('pending recording retired by ' + action + ' cannot start FFmpeg after RTP preparation', async (context) => {
    let { camera, processes } = setup(context);
    camera.updateRecordingConfiguration({
      videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
    });
    let ready = Promise.withResolvers();
    camera.message = context.mock.fn((type, message) => (message === 'start_record' ? ready.promise : Promise.resolve()));
    let waiting = camera.handleRecordingStreamRequest('pending').next();
    await camera[action]('pending', 0);
    ready.resolve({ ports: { audioControl: 21001, talkback: 21002 }, input: { type: 'rtp', url: 'rtsp://127.0.0.1:12345/retired' } });
    assert.equal((await waiting).done, true);
    assert.equal(processes.length, 0);
    assert.equal(
      camera.message.mock.calls.some((call) => call.arguments[1] === 'stop_record'),
      action === 'closeRecordingStream',
    );
  });
}

test('failed retired RTP preparation leaves a pending same-id recording replacement owned', async (context) => {
  let { camera, handles } = setup(context);
  camera.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  let oldSource = Promise.withResolvers();
  let newSource = Promise.withResolvers();
  let starts = 0;
  camera.message = context.mock.fn((type, message) =>
    message === 'start_record' ? (starts++ === 0 ? oldSource.promise : newSource.promise) : Promise.resolve(),
  );
  let first = camera.handleRecordingStreamRequest('reused').next();
  await camera.closeRecordingStream('reused', 0);
  let second = camera.handleRecordingStreamRequest('reused').next();
  let failed = assert.rejects(first, /Retired source failed/);
  oldSource.reject(new Error('Retired source failed'));
  await failed;
  assert.equal(camera.message.mock.calls.filter((call) => call.arguments[1] === 'stop_record').length, 1);
  newSource.resolve({ ports: { audioControl: 21001, talkback: 21002 }, input: { type: 'rtp', url: 'rtsp://127.0.0.1:12345/replacement' } });
  await setImmediate();
  assert.equal(handles.length, 1);
  assert.equal(handles[0].active, true);
  await camera.closeRecordingStream('reused', 0);
  assert.equal((await second).done, true);
});

test('old FFmpeg completion cannot retire a same-id recording still preparing RTP', async (context) => {
  let { camera, processes, handles } = setup(context);
  camera.updateRecordingConfiguration({
    videoCodec: { parameters: { profile: 0, level: 0, iFrameInterval: 4000, bitRate: 2000 }, resolution: [1280, 720, 30] },
  });
  let first = camera.handleRecordingStreamRequest('reused').next();
  await setImmediate();
  let ready = Promise.withResolvers();
  camera.message = context.mock.fn((type, message) => (message === 'start_record' ? ready.promise : Promise.resolve()));
  let second = camera.handleRecordingStreamRequest('reused').next();
  processes[0].emit('exit', 1, null);
  processes[0].emit('close', 1, null);
  assert.equal((await first).done, true);
  assert.equal(camera.message.mock.calls.filter((call) => call.arguments[1] === 'stop_record').length, 0);
  ready.resolve({ ports: { audioControl: 21001, talkback: 21002 }, input: { type: 'rtp', url: 'rtsp://127.0.0.1:12345/replacement' } });
  await setImmediate();
  assert.equal(handles.length, 2);
  assert.equal(handles[1].active, true);
  await camera.closeRecordingStream('reused', 0);
  assert.equal((await second).done, true);
});

test('Camera and RTPMuxer avoid conflicting UDP port selections', async (context) => {
  let { camera, prepare } = setup(context);
  let prepared = undefined;
  await camera.prepareStream(prepare, (error, response) => {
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
  let muxer = new RTPMuxer({ audioControl: true, writePacket: () => true });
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
  await camera.prepareStream(prepare, callback);
  assert.equal(callback.mock.calls[0].arguments[0], failure);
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
  let firstTransport = new StreamTransport();
  let secondTransport = new StreamTransport();
  for (let transport of [firstTransport, secondTransport]) {
    transport.open = t.mock.fn(async () => transport.setState(StreamTransport.STATE.CONNECTING));
    transport.close = t.mock.fn(async () => transport.setState(StreamTransport.STATE.CLOSED));
    transport.shutdown = t.mock.fn(async () => {});
  }
  let first = new Streamer(camera.uuid, data, { transport: firstTransport });
  camera.streamer = first;
  t.after(async () => {
    await first.stopEverything();
    await camera.streamer?.stopEverything();
    await camera.remove();
  });
  await camera.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.START_BUFFER);
  assert.equal(first.isBuffering(), true);
  await first.stopEverything();
  camera.streamer = new Streamer(camera.uuid, data, { transport: secondTransport });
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
      twoWayAudio: camera.generateControllerOptions().streamingOptions.audio.twoWayAudio,
    });
  }
  assert.deepEqual(results, [
    { enabled: false, hasMicrophone: true, twoWayAudio: true },
    { enabled: true, hasMicrophone: true, twoWayAudio: true },
  ]);
});
