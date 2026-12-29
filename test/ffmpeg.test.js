// Verify FFmpeg hardware discovery, capability queries, diagnostics, and session lifecycle.
// Code version 2026.12.29
import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import timers from 'node:timers';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import FFmpeg from '../src/camera/ffmpeg.js';

const spawnProcess = child_process.spawn;
const processes = new WeakMap();
const processFor = (handle) => processes.get(handle);

test('hardware selection requires encoded output and preserves Pi encoder-node discovery', async (t) => {
  let cases = [
    { name: 'encoder at video11 without video0', nodes: { video11: 'bcm2835-codec-encode' }, codec: 'h264_v4l2m2m' },
    { name: 'renumbered encoder', nodes: { video31: 'bcm2835-codec-encode' }, codec: 'h264_v4l2m2m' },
    { name: 'camera and decoder only', nodes: { video0: 'unicam', video10: 'bcm2835-codec-decode' } },
    { name: 'image encoder only', nodes: { video0: 'bcm2835-codec-encode_image' } },
    { name: 'encoder inaccessible', nodes: { video11: 'bcm2835-codec-encode' }, denied: true },
    { name: 'missing sysfs on Pi', nodes: {}, missingSysfs: true },
    { name: 'missing compiled encoder', nodes: { video11: 'bcm2835-codec-encode' }, compiled: false },
    { name: 'generic Linux encoder metadata', nodes: { video31: 'generic-encoder' }, model: 'Generic', codec: 'h264_v4l2m2m' },
    { name: 'generic camera is not encoder evidence', nodes: { video0: 'generic-camera' }, model: 'Generic' },
    { name: 'missing model still identifies an encoder', nodes: { video31: 'generic-encoder' }, model: null, codec: 'h264_v4l2m2m' },
    { name: 'Pi DRM never outranks the encoder', nodes: { video11: 'bcm2835-codec-encode' }, drm: true, codec: 'h264_v4l2m2m' },
    { name: 'Pi DRM alone does not enable acceleration', nodes: {}, drm: true },
    { name: 'generic DRM does not prove NVIDIA or QSV encoding', nodes: {}, drm: true, model: 'Generic', codec: 'h264_vaapi' },
    { name: 'NVIDIA driver produces encoded output', nodes: {}, drm: true, model: 'Generic', codec: 'h264_nvenc' },
    { name: 'driver encode failure keeps software available', nodes: { video11: 'bcm2835-codec-encode' }, failure: true },
  ];
  for (let scenario of cases) {
    await t.test(scenario.name, (t) => {
      t.mock.method(os, 'platform', () => 'linux');
      t.mock.method(fs, 'readFileSync', (file) => {
        if (file === '/sys/firmware/devicetree/base/model' && scenario.model !== null) {
          return scenario.model ?? 'Raspberry Pi 4 Model B';
        }
        let device = /^\/sys\/class\/video4linux\/(video\d+)\/name$/.exec(file)?.[1];
        if (device in scenario.nodes) {
          return scenario.nodes[device];
        }
        throw new Error('Missing metadata');
      });
      t.mock.method(fs, 'readdirSync', (file) => {
        if (file === '/dev/dri') {
          return scenario.drm === true ? ['card0', 'renderD129'] : [];
        }
        assert.equal(file, '/sys/class/video4linux');
        if (scenario.missingSysfs === true) {
          throw new Error('Missing sysfs');
        }
        return Object.keys(scenario.nodes);
      });
      t.mock.method(fs, 'accessSync', (file, mode) => {
        assert.equal(mode, fs.constants.R_OK | fs.constants.W_OK);
        if (scenario.denied === true || (file.startsWith('/dev/dri/') === false && !(file.slice(5) in scenario.nodes))) {
          throw new Error('Device unavailable');
        }
      });
      let probe = t.mock.method(child_process, 'spawnSync', (binary, args, options) => {
        if (args[0] === '-version') {
          return { status: 0, stdout: 'ffmpeg version 8.0 ' };
        }
        if (args[0] === '-encoders') {
          return {
            status: 0,
            stdout:
              ' V..... libx264' +
              (scenario.compiled === false
                ? ''
                : '\n V..... h264_v4l2m2m' + (scenario.drm === true ? '\n V..... h264_nvenc\n V..... h264_qsv\n V..... h264_vaapi' : '')),
          };
        }
        if (args.includes('-frames:v') === true) {
          assert.ok(options.timeout > 0 && options.timeout <= 2000);
          assert.equal(options.killSignal, 'SIGKILL');
          let codec = args[args.indexOf('-codec:v') + 1];
          return { status: scenario.failure === true || codec !== scenario.codec ? 1 : 0, stdout: Buffer.from([0, 0, 0, 1, 0x67]) };
        }
        return { status: 0, stdout: '' };
      });
      let binary = 'ffmpeg-' + scenario.name.replace(/ /g, '-');
      let ffmpeg = new FFmpeg(binary);
      assert.equal(ffmpeg.getVideoEncoderOptions('h264', true).codec, scenario.codec ?? 'libx264');
      assert.equal(ffmpeg.supportsHardwareEncoder('h264'), scenario.codec !== undefined);
      assert.equal(ffmpeg.supportsEncoder('libx264'), true);
      assert.equal(ffmpeg.getVideoEncoderOptions('h264').codec, 'libx264');
      let original = ffmpeg.getVideoEncoderOptions('h264', true);
      assert.deepEqual(
        original.outputArguments,
        {
          libx264: ['-preset', 'veryfast', '-bf', '0'],
          h264_v4l2m2m: ['-bf:v', '0'],
          h264_vaapi: [],
          h264_nvenc: ['-preset', 'p4', '-bf', '0', '-tune', 'll', '-zerolatency', '1'],
        }[original.codec],
      );
      assert.deepEqual(ffmpeg.getVideoEncoderOptions('h264').outputArguments, ['-preset', 'veryfast', '-bf', '0']);
      let changed = ffmpeg.getVideoEncoderOptions('h264', true);
      changed.codec = 'changed';
      changed.filter = 'changed';
      changed.preset = 'changed';
      changed.inputArguments.push('changed');
      changed.outputArguments.push('changed');
      assert.deepEqual(ffmpeg.getVideoEncoderOptions('h264', true), original, 'Callers cannot mutate the selected configuration');
      if (scenario.codec === 'h264_vaapi') {
        let encoding = ffmpeg.getVideoEncoderOptions('h264', true);
        assert.deepEqual(encoding.inputArguments, ['-vaapi_device', '/dev/dri/renderD129']);
        assert.equal(encoding.filter, 'format=nv12,hwupload');
        encoding.inputArguments.push('mutated');
        assert.equal(ffmpeg.getVideoEncoderOptions('h264', true).inputArguments.length, 2);
      }
      if (scenario.codec === undefined) {
        assert.equal(ffmpeg.getVideoEncoderOptions('h264', true).codec, 'libx264');
      }
      let calls = probe.mock.callCount();
      let repeated = new FFmpeg(binary);
      assert.equal(repeated.supportsHardwareEncoder('h264'), scenario.codec !== undefined);
      assert.deepEqual(repeated.getVideoEncoderOptions('h264', true), original, 'Returned options cannot mutate another camera manager');
      assert.equal(probe.mock.callCount(), calls + 6, 'Camera managers must reuse hardware validation');
    });
  }
});

for (let platform of ['darwin', 'win32']) {
  for (let outcome of ['success', 'driver failure', 'timeout', 'empty output']) {
    test(platform + ' hardware validation: ' + outcome, (t) => {
      t.mock.method(os, 'platform', () => platform);
      let codec = platform === 'darwin' ? 'h264_videotoolbox' : 'h264_qsv';
      t.mock.method(child_process, 'spawnSync', (binary, args) => {
        if (args[0] === '-version') {
          return { status: 0, stdout: 'ffmpeg version 8.0 ' };
        }
        if (args[0] === '-encoders') {
          return { status: 0, stdout: ' V..... libx264\n V..... ' + codec };
        }
        if (args.includes('-frames:v') === true) {
          return {
            status: outcome === 'driver failure' ? 1 : 0,
            error: outcome === 'timeout' ? new Error('ETIMEDOUT') : undefined,
            stdout: outcome === 'empty output' ? Buffer.alloc(0) : Buffer.from([0, 0, 0, 1, 0x67]),
          };
        }
        return { status: 0, stdout: '' };
      });
      let ffmpeg = new FFmpeg('ffmpeg-' + platform + '-' + outcome.replace(/ /g, '-'));
      assert.equal(ffmpeg.supportsHardwareEncoder('h264'), outcome === 'success');
      assert.equal(ffmpeg.getVideoEncoderOptions('h264', true).codec, outcome === 'success' ? codec : 'libx264');
      let output = ffmpeg.getVideoEncoderOptions('h264', true).outputArguments;
      if (outcome !== 'success') {
        assert.deepEqual(output, ['-preset', 'veryfast', '-bf', '0']);
      } else if (platform === 'darwin') {
        assert.deepEqual(output, ['-realtime', 'true']);
      } else {
        assert.deepEqual(output, ['-preset', 'veryfast', '-bf', '0', '-async_depth', '1']);
      }
    });
  }
}

test('hardware validation cache is invalidated when the executable changes', (t) => {
  t.mock.method(os, 'platform', () => 'darwin');
  let revision = 1;
  t.mock.method(fs, 'existsSync', () => true);
  t.mock.method(fs, 'statSync', () => ({ isDirectory: () => false, size: revision, mtimeMs: revision, ino: 1 }));
  let validations = 0;
  t.mock.method(child_process, 'spawnSync', (binary, args) => {
    if (args[0] === '-version') {
      return { status: 0, stdout: 'ffmpeg version 8.0 ' };
    }
    if (args[0] === '-encoders') {
      return { status: 0, stdout: ' V..... libx264\n V..... h264_videotoolbox' };
    }
    if (args.includes('-frames:v') === true) {
      validations++;
      return { status: revision === 1 ? 0 : 1, stdout: Buffer.from([0, 0, 0, 1, 0x67]) };
    }
    return { status: 0, stdout: '' };
  });
  assert.equal(new FFmpeg('/fixture/cache-revision/ffmpeg').supportsHardwareEncoder('h264'), true);
  assert.equal(new FFmpeg('/fixture/cache-revision/ffmpeg').supportsHardwareEncoder('h264'), true);
  assert.equal(validations, 1);
  revision = 2;
  assert.equal(new FFmpeg('/fixture/cache-revision/ffmpeg').supportsHardwareEncoder('h264'), false);
  assert.equal(new FFmpeg('/fixture/cache-revision/ffmpeg').getVideoEncoderOptions('h264', true).codec, 'libx264');
  assert.equal(validations, 2);
});

test('hardware validation stops at the total deadline and caches the software fallback', (t) => {
  t.mock.method(os, 'platform', () => 'linux');
  t.mock.method(fs, 'readFileSync', () => 'Generic');
  t.mock.method(fs, 'readdirSync', (file) => (file === '/dev/dri' ? ['renderD128'] : []));
  t.mock.method(fs, 'accessSync', () => {});
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  let codecs = [];
  t.mock.method(child_process, 'spawnSync', (binary, args, options) => {
    if (args[0] === '-version') {
      return { status: 0, stdout: 'ffmpeg version 8.0 ' };
    }
    if (args[0] === '-encoders') {
      return { status: 0, stdout: ' V..... libx264\n V..... h264_nvenc\n V..... h264_qsv\n V..... h264_vaapi' };
    }
    if (args.includes('-frames:v') === true) {
      codecs.push(args[args.indexOf('-codec:v') + 1]);
      assert.equal(options.timeout, 2000);
      elapsed += options.timeout;
      return { status: null, error: new Error('ETIMEDOUT'), stdout: Buffer.alloc(0) };
    }
    return { status: 0, stdout: '' };
  });
  assert.equal(new FFmpeg('ffmpeg-total-deadline').supportsHardwareEncoder('h264'), false);
  assert.equal(new FFmpeg('ffmpeg-total-deadline').getVideoEncoderOptions('h264', true).codec, 'libx264');
  assert.deepEqual(codecs, ['h264_nvenc', 'h264_qsv']);
  assert.equal(elapsed, 4000);
});

// Mock binary probing and child processes so diagnostics tests do not depend on installed FFmpeg.
function createMockFFmpeg(t) {
  t.mock.method(child_process, 'spawnSync', (binary, args) => ({
    status: 0,
    stdout: {
      '-version': 'ffmpeg version 8.0 ',
      '-encoders': ' V..... libx264\n A..... libopus',
      '-decoders': ' A..... libspeex',
      '-demuxers': ' D nut\n D sdp\n D matroska,webm',
      '-protocols': 'Supported file protocols:\nInput:\n  tcp\n  pipe\n  udp\n  rtp\nOutput:\n  pipe\n  udp\n  rtp\n  srtp',
      '-muxers': ' E mp4\n E matroska,webm',
    }[args[0]],
  }));
  let children = [];
  let spawn = t.mock.method(child_process, 'spawn', (binary, args, options) => {
    let child = new EventEmitter();
    child.stdio = options.stdio.map(() => new PassThrough());
    [child.stdin, child.stdout, child.stderr] = child.stdio;
    child.kill = t.mock.fn(() => true);
    children.push(child);
    return child;
  });
  let ffmpeg = new FFmpeg('ffmpeg-test-mock');
  t.mock.method(ffmpeg, 'start', (options) => {
    let handle = FFmpeg.prototype.start.call(ffmpeg, options);
    processes.set(handle, spawn.mock.calls.at(-1).result);
    return handle;
  });
  return { ffmpeg, children, spawn };
}

test('mock managers do not seed capabilities for FFmpeg installed on PATH', (context) => {
  let binary = capabilityBinary(context);
  if (path.basename(binary) !== 'ffmpeg') {
    binary = path.join(path.dirname(binary), 'ffmpeg');
    fs.writeFileSync(binary, 'fixture', { mode: 0o755 });
  }
  let originalPath = process.env.PATH;
  context.after(() => {
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
  });
  process.env.PATH = path.dirname(binary);
  createMockFFmpeg(context);
  let probe = context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Unavailable') }));
  let ffmpeg = new FFmpeg('ffmpeg');
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(ffmpeg.supportsEncoder('libx264'), false);
});

test('live SRTP brackets IPv6 destinations and rejects invalid transcode settings before spawning', (context) => {
  let { ffmpeg } = createMockFFmpeg(context);
  let start = context.mock.method(ffmpeg, 'start', () => ({ finished: Promise.resolve() }));
  let video = { profile: 'baseline', level: '3.1', width: 320, height: 240, fps: 15, bitRate: 180, payloadType: 99, mtu: 1378 };
  let settings = {
    input: { leadSeconds: 10, attach() {} },
    ports: { audioControl: 12345 },
    audio: { codec: 'aac-eld', sampleRate: 16000, bitRate: 24, channels: 1, payloadType: 110 },
    target: {
      address: '2001:db8::1', videoPort: 12346, audioPort: 12347, videoSRTP: Buffer.alloc(30), audioSRTP: Buffer.alloc(30),
      videoSSRC: 1, audioSSRC: 2, videoSuite: 'AES_CM_128_HMAC_SHA1_80', audioSuite: 'AES_CM_128_HMAC_SHA1_80',
    },
    video,
    transcode: true,
  };
  for (let invalid of [{ width: '320,invalid' }, { height: 241 }, { fps: 0 }, { bitRate: -1 }]) {
    assert.throws(() => ffmpeg.startLive({ ...settings, video: { ...video, ...invalid } }), RangeError);
  }
  assert.throws(() => ffmpeg.startLive({ ...settings, target: { address: 'invalid/path' } }), TypeError);
  assert.equal(start.mock.callCount(), 0);
  ffmpeg.startLive(settings);
  let args = start.mock.calls[0].arguments[0].args;
  assert.deepEqual(args.filter((arg) => typeof arg === 'string' && arg.startsWith('srtp://')), [
    'srtp://[2001:db8::1]:12346?rtcpport=12346&pkt_size=1378',
    'srtp://[2001:db8::1]:12347?rtcpport=12347&localrtcpport=12345&pkt_size=188',
  ]);
});

test('NUT probe limits follow the source across live and recording outputs', (context) => {
  let { ffmpeg } = createMockFFmpeg(context);
  let start = context.mock.method(ffmpeg, 'start', () => ({ finished: Promise.resolve() }));
  let encoders = context.mock.method(ffmpeg, 'getVideoEncoderOptions');
  let settings = {
    id: 'probe',
    input: { leadSeconds: 3, attach() {} },
    ports: {},
    video: { width: 1280, height: 720, fps: 30, bitRate: 800, payloadType: 99, mtu: 1378 },
    target: { address: '127.0.0.1', videoPort: 12346, videoSRTP: Buffer.alloc(30) },
  };
  ffmpeg.startLive({ ...settings, hardware: true, transcode: false });
  assert.equal(encoders.mock.callCount(), 0);
  for (let sourceAudio of ['opus', undefined]) {
    start.mock.resetCalls();
    for (let transcode of [false, true]) {
      ffmpeg.startLive({ ...settings, sourceAudio, transcode });
    }
    for (let includeAudio of [false, true]) {
      ffmpeg.startRecording({ ...settings, sourceAudio, includeAudio });
      assert.equal(start.mock.calls.at(-1).arguments[0].args.includes('0:a:0'), includeAudio);
    }
    for (let call of start.mock.calls) {
      let { args } = call.arguments[0];
      let copy = args.includes('copy');
      assert.equal(args.includes('-bsf:v'), false);
      assert.equal(args[args.indexOf('-fflags') + 1].includes('nofillin'), copy === false && sourceAudio !== 'aac');
      let input = args.slice(0, args.indexOf('-i'));
      assert.equal(input[input.indexOf('-itsoffset') + 1], '-3');
      assert.equal(input.includes('-probesize'), sourceAudio !== 'aac');
      if (sourceAudio !== 'aac') {
        assert.equal(input[input.indexOf('-probesize') + 1], '32');
      }
      assert.equal(input[input.indexOf('-analyzeduration') + 1], '200000');
    }
  }
});

test('HomeKit AAC-ELD block length applies only to live AAC-ELD encoding', (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let commands = [];
  t.mock.method(ffmpeg, 'start', ({ args }) => {
    commands.push(args);
    return { finished: Promise.resolve() };
  });
  let video = {
    profile: 'baseline',
    level: '3.1',
    width: 1280,
    height: 720,
    fps: 30,
    iFrameInterval: 4000,
    bitRate: 200,
    payloadType: 99,
    mtu: 1378,
  };
  for (let codec of ['aac-eld', 'opus']) {
    ffmpeg.startLive({
      id: codec,
      input: { leadSeconds: 10, attach() {} },
      ports: { audioControl: 12345 },
      sourceAudio: 'opus',
      video,
      audio: { codec, sampleRate: 16000, bitRate: 24, channels: 1, payloadType: 110, packetTime: 20 },
      target: { address: '127.0.0.1', videoPort: 12346, audioPort: 12347, videoSRTP: Buffer.alloc(30), audioSRTP: Buffer.alloc(30) },
    });
  }
  ffmpeg.startRecording({ id: 'recording', input: { leadSeconds: 10, attach() {} }, video, sourceAudio: 'opus' });
  assert.equal(commands[0][commands[0].indexOf('-frame_length') + 1], '480');
  assert.equal(commands[1].includes('-frame_length'), false);
  assert.equal(commands[1][commands[1].indexOf('-frame_duration') + 1], '20');
  assert.equal(commands[0].includes('-max_interleave_delta'), false);
  assert.equal(commands[1].includes('-max_interleave_delta'), false);
  assert.deepEqual(commands[2].slice(-5), ['-max_interleave_delta', '500000', '-f', 'mp4', 'pipe:1']);
  assert.equal(commands[2].includes('-frame_length'), false);
  assert.equal(commands[2][commands[2].indexOf('-profile:a') + 1], 'aac_low');
  assert.equal(commands[2][commands[2].indexOf('-force_key_frames:v') + 1], 'expr:gte(t+1/90000,n_forced*4)');
  assert.equal(commands[2][commands[2].indexOf('-enc_time_base:v') + 1], '1:90000');
  assert.equal(commands[2][commands[2].indexOf('-fps_mode') + 1], 'passthrough');
  assert.equal(commands[2][commands[2].indexOf('-movflags') + 1], 'frag_keyframe+empty_moov+default_base_moof');
  assert.equal(
    commands[2][commands[2].indexOf('-filter:v') + 1],
    'scale=w=min(iw\\,1280):h=min(ih\\,720):flags=bilinear:force_original_aspect_ratio=decrease:force_divisible_by=2,' +
      'pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p',
  );
  assert.equal(commands[0].includes('-force_key_frames:v'), false);
  assert.equal(commands[1].includes('-force_key_frames:v'), false);
});

test('capability queries distinguish encoders, decoders and muxers including format aliases', (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  assert.equal(ffmpeg.supportsEncoder('libx264'), true);
  assert.equal(ffmpeg.supportsEncoder('libspeex'), false);
  assert.equal(ffmpeg.supportsDecoder('libspeex'), true);
  assert.equal(ffmpeg.supportsDecoder('libx264'), false);
  for (let muxer of ['mp4', 'matroska', 'webm']) {
    assert.equal(ffmpeg.supportsMuxer(muxer), true);
    assert.equal(ffmpeg.hasMinimumSupport({ muxers: [muxer] }), true);
  }
  assert.equal(ffmpeg.hasMinimumSupport({ muxers: ['missing'] }), false);
  for (let name of ['missing', '', undefined]) {
    assert.equal(ffmpeg.supportsEncoder(name), false);
    assert.equal(ffmpeg.supportsDecoder(name), false);
    assert.equal(ffmpeg.supportsMuxer(name), false);
  }
});

test('minimum transport support distinguishes demuxers, aliases and protocol directions', (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  for (let demuxer of ['nut', 'sdp', 'matroska', 'webm']) {
    assert.equal(ffmpeg.supportsDemuxer(demuxer), true);
    assert.equal(ffmpeg.hasMinimumSupport({ demuxers: [demuxer] }), true);
  }
  assert.equal(ffmpeg.supportsProtocol('tcp', 'input'), true);
  assert.equal(ffmpeg.supportsProtocol('tcp', 'output'), false);
  assert.equal(ffmpeg.supportsProtocol('srtp', 'input'), false);
  assert.equal(ffmpeg.supportsProtocol('srtp', 'output'), true);
  assert.equal(ffmpeg.hasMinimumSupport({ inputProtocols: ['tcp'], outputProtocols: ['srtp'] }), true);
  assert.equal(ffmpeg.hasMinimumSupport({ inputProtocols: ['srtp'] }), false);
  assert.equal(ffmpeg.hasMinimumSupport({ outputProtocols: ['tcp'] }), false);
  assert.equal(ffmpeg.hasMinimumSupport({ demuxers: ['missing'] }), false);
  for (let missing of ['', undefined, 'missing']) {
    assert.equal(ffmpeg.supportsDemuxer(missing), false);
    assert.equal(ffmpeg.supportsProtocol(missing), false);
  }
});

test('capability queries return false when the binary probe fails', (t) => {
  t.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Unavailable') }));
  let ffmpeg = new FFmpeg('ffmpeg-test-probe-failure');
  assert.equal(ffmpeg.supportsEncoder('libx264'), false);
  assert.equal(ffmpeg.supportsDecoder('libspeex'), false);
  assert.equal(ffmpeg.supportsMuxer('mp4'), false);
  assert.equal(ffmpeg.supportsDemuxer('nut'), false);
  assert.equal(ffmpeg.supportsProtocol('tcp'), false);
});

test('session diagnostics join split lines and UTF-8 while preserving raw callbacks', (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let callback = t.mock.fn();
  let session = ffmpeg.start({ id: 'camera:one:live', args: ['-version'], onStderr: callback });
  let first = Buffer.from('  first\r\n\nsecond ');
  let unicode = Buffer.from('café');
  processFor(session).stderr.emit('data', first);
  processFor(session).stderr.emit('data', unicode.subarray(0, unicode.length - 1));
  processFor(session).stderr.emit('data', unicode.subarray(unicode.length - 1));
  assert.deepEqual(session.diagnosticLines, ['first', 'second café']);
  processFor(session).stderr.emit('data', Buffer.from('\nthird'));
  assert.deepEqual(session.diagnosticLines, ['first', 'second café', 'third']);
  session.diagnosticLines.push('external mutation');
  assert.deepEqual(session.diagnosticLines, ['first', 'second café', 'third']);
  assert.equal(callback.mock.calls[0].arguments[0], first);
  assert.equal(callback.mock.callCount(), 4);
});

test('session diagnostics retain only 20 lines and bound unterminated output', (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let session = ffmpeg.start({ id: 'camera:one:default', args: [] });
  processFor(session).stderr.emit('data', Buffer.from(Array.from({ length: 100 }, (_, i) => 'line ' + i).join('\n')));
  assert.deepEqual(
    session.diagnosticLines,
    Array.from({ length: 20 }, (_, i) => 'line ' + (80 + i)),
  );
  processFor(session).stderr.emit('data', Buffer.from('\n' + 'x'.repeat(100000)));
  assert.deepEqual(session.diagnosticLines, ['x'.repeat(16384)]);
});

test('session diagnostics survive exit, remain isolated on replacement and drain trailing stderr', (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let first = ffmpeg.start({ id: 'camera:one:live', args: [] });
  processFor(first).stderr.emit('data', Buffer.from('first failure\n'));
  let second = ffmpeg.start({ id: 'camera:one:live', args: [] });
  processFor(second).stderr.emit('data', Buffer.from('second session\n'));
  processFor(first).emit('exit', 1, null);
  processFor(first).emit('close', 1, null);
  assert.equal(second.active, true);
  assert.deepEqual(first.diagnosticLines, ['first failure']);
  assert.deepEqual(second.diagnosticLines, ['second session']);
  processFor(second).emit('exit', 1, null);
  assert.equal(second.active, false);
  processFor(second).stderr.emit('data', Buffer.from('final pipe output'));
  processFor(second).stderr.emit('end');
  processFor(second).emit('close', 1, null);
  assert.deepEqual(second.diagnosticLines, ['second session', 'final pipe output']);
  assert.deepEqual(first.diagnosticLines, ['first failure']);
});

test('startup failures are retained even when stderr is empty', (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let callback = t.mock.fn();
  let session = ffmpeg.start({ id: 'camera:one:record', args: [], onStderr: callback });
  processFor(session).emit('error', new Error('ENOENT'));
  processFor(session).emit('close', -2, null);
  assert.equal(session.active, false);
  assert.deepEqual(session.diagnosticLines, ['Failed to start ffmpeg session "camera:one:record". Error was "ENOENT"']);
  assert.equal(callback.mock.calls[0].arguments[0], session.diagnosticLines[0]);
});

// Lifecycle assertions use process events and controlled timers instead of timing-sensitive sleeps.
test('session state and completion distinguish spawn, exit and fully drained pipes', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let session = ffmpeg.start({ id: 'camera:one:default', args: [] });
  let complete = t.mock.fn();
  ffmpeg.once(FFmpeg.SESSION_EVENT.COMPLETE, complete);
  assert.equal(session.state, FFmpeg.SESSION_STATE.STARTING);
  processFor(session).emit('spawn');
  assert.equal(session.state, FFmpeg.SESSION_STATE.RUNNING);
  let settled = false;
  session.finished.then(() => {
    settled = true;
  });
  processFor(session).emit('exit', 0, null);
  await Promise.resolve();
  assert.equal(session.state, FFmpeg.SESSION_STATE.EXITED);
  assert.equal(settled, false);
  assert.equal(session.active, false);
  processFor(session).stderr.emit('data', Buffer.from('final diagnostics'));
  processFor(session).emit('close', 0, null);
  let result = await session.finished;
  assert.deepEqual(result, { state: 'exited', code: 0, signal: null, error: undefined, expected: false });
  assert.deepEqual(session.diagnosticLines, ['final diagnostics']);
  assert.equal(complete.mock.callCount(), 1);
  assert.equal(complete.mock.calls[0].arguments[0], session);
  assert.equal(complete.mock.calls[0].arguments[1], result);
  assert.deepEqual(await ffmpeg.shutdown(), []);
});

test('startup failure and unexpected termination report one failed completion', async (t) => {
  for (let startupFailure of [true, false]) {
    await t.test(startupFailure === true ? 'failed spawn' : 'unexpected signal', async (t) => {
      let { ffmpeg } = createMockFFmpeg(t);
      let session = ffmpeg.start({ id: 'camera:one:default', args: [] });
      let complete = t.mock.fn();
      ffmpeg.on(FFmpeg.SESSION_EVENT.COMPLETE, complete);
      let error = startupFailure === true ? new Error('ENOENT') : undefined;
      if (startupFailure === true) {
        processFor(session).emit('error', error);
      } else {
        processFor(session).emit('spawn');
        processFor(session).emit('exit', null, 'SIGKILL');
      }
      assert.equal(session.state, FFmpeg.SESSION_STATE.FAILED);
      assert.equal(complete.mock.callCount(), 0);
      processFor(session).emit('close', startupFailure === true ? -2 : null, startupFailure === true ? null : 'SIGKILL');
      let result = await session.finished;
      assert.equal(result.state, FFmpeg.SESSION_STATE.FAILED);
      assert.equal(result.error, error);
      assert.equal(result.expected, false);
      assert.equal(complete.mock.callCount(), 1);
      assert.deepEqual(await ffmpeg.shutdown(), []);
    });
  }
});

test('graceful shutdown escalates once and stays awaitable until close', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let scheduled = undefined;
  t.mock.method(timers, 'setTimeout', (callback, delay) => {
    assert.equal(delay, 2000);
    scheduled = callback;
    return 123;
  });
  let clear = t.mock.method(timers, 'clearTimeout', () => {});
  let session = ffmpeg.start({ id: 'camera:one:default', args: [] });
  processFor(session).emit('spawn');
  let finished = session.stop();
  assert.equal(finished, session.finished);
  assert.equal(session.state, FFmpeg.SESSION_STATE.STOPPING);
  assert.equal(session.active, false);
  assert.equal(session.stop(), finished);
  assert.equal(processFor(session).kill.mock.callCount(), 1);
  scheduled();
  assert.deepEqual(
    processFor(session).kill.mock.calls.map((call) => call.arguments[0]),
    ['SIGTERM', 'SIGKILL'],
  );
  processFor(session).emit('exit', null, 'SIGKILL');
  processFor(session).emit('close', null, 'SIGKILL');
  assert.equal((await finished).expected, true);
  assert.equal(session.state, FFmpeg.SESSION_STATE.EXITED);
  assert.equal(session.stop(), finished);
  assert.equal(processFor(session).kill.mock.callCount(), 2);
  assert.equal(
    clear.mock.calls.some((call) => call.arguments[0] === 123),
    true,
  );
});

test('stop before spawn remains stopping and explicit SIGKILL cancels graceful escalation', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  t.mock.method(timers, 'setTimeout', () => 123);
  let clear = t.mock.method(timers, 'clearTimeout', () => {});
  let session = ffmpeg.start({ id: 'camera:one:default', args: [] });
  assert.throws(() => session.stop('SIGTERM', -1), RangeError);
  assert.equal(session.state, FFmpeg.SESSION_STATE.STARTING);
  session.stop();
  processFor(session).emit('spawn');
  assert.equal(session.state, FFmpeg.SESSION_STATE.STOPPING);
  let finished = session.stop('SIGKILL');
  assert.equal(
    clear.mock.calls.some((call) => call.arguments[0] === 123),
    true,
  );
  processFor(session).emit('exit', null, 'SIGKILL');
  processFor(session).emit('close', null, 'SIGKILL');
  assert.equal((await finished).expected, true);
});

test('device shutdown awaits replacements and other session types without affecting another device', async (t) => {
  let { ffmpeg, children } = createMockFFmpeg(t);
  t.mock.method(timers, 'setTimeout', () => 123);
  t.mock.method(timers, 'clearTimeout', () => {});
  let first = ffmpeg.start({ id: 'camera:one:live', args: [] });
  let second = ffmpeg.start({ id: 'camera:one:live', args: [] });
  processFor(second).emit('spawn');
  let record = ffmpeg.start({ id: 'camera:two:record', args: [] });
  let otherManager = new FFmpeg(ffmpeg.binary);
  let other = otherManager.start({ id: 'one:live', args: [] });
  processes.set(other, children.at(-1));
  assert.equal(first.state, FFmpeg.SESSION_STATE.STOPPING);
  let settled = false;
  let shutdown = ffmpeg.shutdown().then(() => {
    settled = true;
  });
  for (let session of [first, record]) {
    processFor(session).emit('exit', null, 'SIGKILL');
    processFor(session).emit('close', null, 'SIGKILL');
  }
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(other.state, FFmpeg.SESSION_STATE.STARTING);
  assert.equal(processFor(other).kill.mock.callCount(), 0);
  processFor(second).emit('exit', null, 'SIGKILL');
  processFor(second).emit('close', null, 'SIGKILL');
  await shutdown;
  assert.equal(settled, true);
  processFor(other).emit('exit', 0, null);
  processFor(other).emit('close', 0, null);
  assert.equal((await ffmpeg.shutdown()).length, 3);
});

test(
  'real child processes confirm failed-spawn completion and forced shutdown',
  { timeout: 5000, skip: os.platform() === 'win32' },
  async (t) => {
    let { ffmpeg, spawn } = createMockFFmpeg(t);
    spawn.mock.mockImplementation((binary, args, options) => spawnProcess(args[0], args.slice(1), options));
    let failed = ffmpeg.start({ id: 'camera:missing:default', args: ['/missing-ffmpeg-lifecycle-binary'] });
    let failure = await failed.finished;
    assert.equal(failure.state, FFmpeg.SESSION_STATE.FAILED);
    assert.equal(failure.error.code, 'ENOENT');
    assert.equal(failure.expected, false);

    // The child explicitly ignores SIGTERM; stdout confirms its handler is installed before shutdown.
    let running = ffmpeg.start({
      id: 'camera:running:default',
      args: [process.execPath, '-e', 'process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 1000);'],
    });
    t.after(() => running.stop('SIGKILL'));
    await new Promise((resolve) => running.stdout.once('data', resolve));
    assert.equal(running.state, FFmpeg.SESSION_STATE.RUNNING);
    let graceTimer = t.mock.method(timers, 'setTimeout', timers.setTimeout);
    assert.throws(() => running.stop('INVALID_SIGNAL'), { code: 'ERR_UNKNOWN_SIGNAL' });
    assert.equal(graceTimer.mock.callCount(), 0);
    assert.equal(running.state, FFmpeg.SESSION_STATE.RUNNING);
    let completion = await running.stop('SIGTERM', 10);
    assert.equal(completion.state, FFmpeg.SESSION_STATE.EXITED);
    assert.equal(completion.expected, true);
    assert.equal(completion.signal, 'SIGKILL');
    assert.deepEqual(await ffmpeg.shutdown(), []);
  },
);

test('session events publish changed states before STARTED and COMPLETE without duplicate transitions', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let session = ffmpeg.start({ id: 'camera:events:default', args: [] });
  let events = [];
  ffmpeg.on(FFmpeg.SESSION_EVENT.STATE_CHANGED, (handle, change) => {
    assert.equal(handle, session);
    assert.equal(session.state, change.state);
    events.push(change);
  });
  ffmpeg.on(FFmpeg.SESSION_EVENT.STARTED, (started) => {
    assert.equal(started, session);
    events.push('started');
  });
  ffmpeg.on(FFmpeg.SESSION_EVENT.COMPLETE, (handle) => {
    assert.equal(handle, session);
    events.push('complete');
  });
  processFor(session).emit('spawn');
  session.stop('SIGKILL');
  session.stop('SIGKILL');
  processFor(session).emit('exit', null, 'SIGKILL');
  processFor(session).emit('close', null, 'SIGKILL');
  await session.finished;
  assert.deepEqual(events, [
    { state: FFmpeg.SESSION_STATE.RUNNING, previousState: FFmpeg.SESSION_STATE.STARTING },
    'started',
    { state: FFmpeg.SESSION_STATE.STOPPING, previousState: FFmpeg.SESSION_STATE.RUNNING },
    { state: FFmpeg.SESSION_STATE.EXITED, previousState: FFmpeg.SESSION_STATE.STOPPING },
    'complete',
  ]);
});

test('failed and cancelled startups do not emit STARTED', async (t) => {
  for (let failed of [true, false]) {
    await t.test(failed === true ? 'failed startup' : 'cancelled startup', async (t) => {
      let { ffmpeg } = createMockFFmpeg(t);
      let session = ffmpeg.start({ id: 'camera:events:default', args: [] });
      let started = t.mock.fn();
      let changes = [];
      ffmpeg.on(FFmpeg.SESSION_EVENT.STARTED, started);
      ffmpeg.on(FFmpeg.SESSION_EVENT.STATE_CHANGED, (handle, change) => changes.push(change));
      if (failed === true) {
        processFor(session).emit('error', new Error('ENOENT'));
        assert.equal(session.diagnosticLines.length, 1);
        processFor(session).emit('close', -2, null);
        assert.deepEqual(changes, [{ state: FFmpeg.SESSION_STATE.FAILED, previousState: FFmpeg.SESSION_STATE.STARTING }]);
      } else {
        session.stop('SIGKILL');
        processFor(session).emit('spawn');
        processFor(session).emit('exit', null, 'SIGKILL');
        processFor(session).emit('close', null, 'SIGKILL');
        assert.deepEqual(changes, [
          { state: FFmpeg.SESSION_STATE.STOPPING, previousState: FFmpeg.SESSION_STATE.STARTING },
          { state: FFmpeg.SESSION_STATE.EXITED, previousState: FFmpeg.SESSION_STATE.STOPPING },
        ]);
      }
      await session.finished;
      assert.equal(started.mock.callCount(), 0);
    });
  }
});

test('state listeners can force a graceful stop without leaving an escalation timer armed', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  t.mock.method(timers, 'setTimeout', () => 123);
  let clear = t.mock.method(timers, 'clearTimeout', () => {});
  let session = ffmpeg.start({ id: 'camera:events:default', args: [] });
  ffmpeg.on(FFmpeg.SESSION_EVENT.STATE_CHANGED, (handle, { state }) => {
    if (state === FFmpeg.SESSION_STATE.STOPPING) {
      session.stop('SIGKILL');
    }
  });
  session.stop();
  assert.deepEqual(
    processFor(session).kill.mock.calls.map((call) => call.arguments[0]),
    ['SIGTERM', 'SIGKILL'],
  );
  assert.equal(
    clear.mock.calls.some((call) => call.arguments[0] === 123),
    true,
  );
  processFor(session).emit('exit', null, 'SIGKILL');
  processFor(session).emit('close', null, 'SIGKILL');
  await session.finished;
});

test('processes default to only stdin, stdout and stderr', (t) => {
  let { ffmpeg, spawn } = createMockFFmpeg(t);
  let session = ffmpeg.start();
  assert.deepEqual(spawn.mock.calls[0].arguments[2].stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(processFor(session).stdio.length, 3);
  assert.equal(session.active, true);
});

test('synchronously rejected replacement arguments leave the running session intact', (t) => {
  let { ffmpeg, spawn } = createMockFFmpeg(t);
  let original = ffmpeg.start({ id: 'camera:one:default', args: [] });
  processFor(original).emit('spawn');
  spawn.mock.mockImplementation((...args) => spawnProcess(...args));
  assert.throws(() => ffmpeg.start({ id: 'camera:one:default', args: ['\0'] }), { code: 'ERR_INVALID_ARG_VALUE' });
  assert.equal(original.state, FFmpeg.SESSION_STATE.RUNNING);
  assert.equal(processFor(original).kill.mock.callCount(), 0);
  assert.equal(original.active, true);
});

test('asynchronous replacement startup failure leaves the running session intact', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let original = ffmpeg.start({ id: 'camera:one:default', args: [] });
  processFor(original).emit('spawn');
  let replacement = ffmpeg.start({ id: 'camera:one:default', args: [] });
  processFor(replacement).emit('error', new Error('ENOENT'));
  processFor(replacement).emit('close', -2, null);
  assert.equal((await replacement.finished).state, FFmpeg.SESSION_STATE.FAILED);
  assert.equal(original.state, FFmpeg.SESSION_STATE.RUNNING);
  assert.equal(processFor(original).kill.mock.callCount(), 0);
  assert.equal(original.active, true);
});

test('older replacement startup cannot stop a newer pending request', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  t.mock.method(timers, 'setTimeout', () => 123);
  t.mock.method(timers, 'clearTimeout', () => {});
  let original = ffmpeg.start({ id: 'camera:one:default', args: [] });
  processFor(original).emit('spawn');
  let older = ffmpeg.start({ id: 'camera:one:default', args: [] });
  let newer = ffmpeg.start({ id: 'camera:one:default', args: [] });
  processFor(older).emit('spawn');
  assert.equal(original.state, FFmpeg.SESSION_STATE.STOPPING);
  assert.equal(newer.state, FFmpeg.SESSION_STATE.STARTING);
  assert.equal(processFor(newer).kill.mock.callCount(), 0);
  processFor(newer).emit('spawn');
  assert.equal(older.state, FFmpeg.SESSION_STATE.STOPPING);
  assert.equal(newer.state, FFmpeg.SESSION_STATE.RUNNING);
  let stopped = ffmpeg.shutdown();
  for (let session of [original, older, newer]) {
    processFor(session).emit('exit', null, 'SIGKILL');
    processFor(session).emit('close', null, 'SIGKILL');
  }
  await stopped;
});

test('EPIPE stays silent while other pipe errors reach diagnostics and completion', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let callback = t.mock.fn();
  let session = ffmpeg.start({ id: 'camera:one:live', args: [], onStderr: callback });
  processFor(session).emit('spawn');
  for (let pipe of processFor(session).stdio) {
    pipe.emit('error', Object.assign(new Error('Broken pipe'), { code: 'EPIPE' }));
  }
  assert.equal(callback.mock.callCount(), 0);
  assert.deepEqual(session.diagnosticLines, []);
  let error = Object.assign(new Error('I/O failure'), { code: 'EIO' });
  processFor(session).stdio[0].emit('error', error);
  assert.equal(callback.mock.callCount(), 1);
  assert.deepEqual(session.diagnosticLines, ['Error on ffmpeg session "camera:one:live" pipe 0. Error was "I/O failure"']);
  assert.equal(callback.mock.calls[0].arguments[0], session.diagnosticLines[0]);
  // A pipe error does not mean the child exited; teardown must still be able to signal it.
  assert.equal(session.state, FFmpeg.SESSION_STATE.RUNNING);
  processFor(session).emit('exit', 0, null);
  processFor(session).emit('close', 0, null);
  let result = await session.finished;
  assert.equal(result.state, FFmpeg.SESSION_STATE.FAILED);
  assert.equal(result.error, error);
  assert.equal(result.expected, false);
});

test('unsuccessful signals leave the session active and do not schedule forced termination', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let schedule = t.mock.method(timers, 'setTimeout', () => 123);
  let session = ffmpeg.start({ id: 'camera:one:default', args: [] });
  processFor(session).emit('spawn');
  t.mock.method(processFor(session), 'kill', () => false);
  assert.equal(session.stop(), session.finished);
  assert.equal(schedule.mock.callCount(), 0);
  assert.equal(session.state, FFmpeg.SESSION_STATE.RUNNING);
  processFor(session).emit('exit', 1, null);
  processFor(session).emit('close', 1, null);
  assert.equal((await session.finished).expected, false);
});

test('inaccessible DRM metadata disables QSV without failing construction or software support', (t) => {
  createMockFFmpeg(t);
  t.mock.method(os, 'platform', () => 'linux');
  t.mock.method(fs, 'existsSync', (file) => file.startsWith('/dev/dri'));
  t.mock.method(fs, 'readdirSync', () => {
    throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
  });
  t.mock.method(fs, 'readFileSync', () => 'Generic board');
  t.mock.method(child_process, 'spawnSync', (binary, args) => ({
    status: 0,
    stdout: args[0] === '-version' ? 'ffmpeg version 8.0 ' : args[0] === '-encoders' ? ' V..... libx264\n V..... h264_qsv' : '',
  }));
  let ffmpeg = new FFmpeg('ffmpeg-test-drm-metadata');
  assert.equal(ffmpeg.hasMinimumSupport({ encoders: ['libx264'] }), true);
  assert.equal(ffmpeg.supportsHardwareEncoder('h264'), false);
  assert.equal(ffmpeg.getVideoEncoderOptions('hevc'), undefined);
  assert.equal(ffmpeg.getVideoEncoderOptions('unknown', true), undefined);
  assert.throws(() => ffmpeg.startTier({ onData() {} }), /Invalid HEVC encoder/);
});

for (let platform of ['darwin', 'linux', 'win32']) {
  for (let location of ['directory', 'executable', 'home directory']) {
    test('binary resolution uses the configured ' + location + ' on ' + platform, (context) => {
      context.mock.method(os, 'platform', () => platform);
      context.mock.method(os, 'homedir', () => path.resolve('/fixture/home'));
      let name = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
      let input = location === 'home directory' ? '~/media-tools' : location === 'directory' ? '/fixture/tools///' : '/fixture/bin/' + name;
      let directory = path.resolve(location === 'home directory' ? '/fixture/home/media-tools' : '/fixture/tools');
      let expected = location === 'executable' ? path.resolve('/fixture/bin/' + name) : path.join(directory, name);
      context.mock.method(fs, 'existsSync', (file) => file === directory || file === expected);
      context.mock.method(fs, 'statSync', (file) => ({ isDirectory: () => file === directory }));
      let probes = context.mock.method(child_process, 'spawnSync', () => ({ status: 0, stdout: 'ffmpeg version 7.1 ' }));
      let ffmpeg = new FFmpeg(input);
      assert.equal(ffmpeg.binary, expected);
      assert.equal(ffmpeg.version, '7.1');
      assert.equal(
        probes.mock.calls.every((call) => call.arguments[0] === expected),
        true,
      );
    });
  }
}

for (let [platform, existing] of [
  ['darwin', '/opt/homebrew/bin/ffmpeg'],
  ['linux', '/usr/bin/ffmpeg'],
  ['win32', 'C:\\ffmpeg\\bin'],
]) {
  test('default binary discovery selects an existing installation on ' + platform, (context) => {
    context.mock.method(os, 'platform', () => platform);
    let expected = platform === 'win32' ? path.join(existing, 'ffmpeg.exe') : path.normalize(existing);
    context.mock.method(fs, 'existsSync', (file) => file === expected);
    let probe = context.mock.method(child_process, 'spawnSync', () => ({ status: 0, stdout: 'ffmpeg version 8.0 ' }));
    let ffmpeg = new FFmpeg();
    assert.equal(ffmpeg.binary, expected);
    assert.equal(ffmpeg.version, '8.0');
    assert.equal(probe.mock.calls[0].arguments[0], expected);
  });
}

for (let platform of ['darwin', 'win32']) {
  test('default binary discovery uses PATH when no installation is found on ' + platform, (context) => {
    context.mock.method(os, 'platform', () => platform);
    context.mock.method(fs, 'existsSync', () => false);
    let probe = context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Fixture PATH executable unavailable') }));
    let ffmpeg = new FFmpeg();
    assert.equal(ffmpeg.binary, platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    assert.equal(ffmpeg.version, undefined);
    assert.equal(probe.mock.callCount(), 1);
  });
}

test('missing explicit executable skips probes and cannot advertise required codec support', (context) => {
  context.mock.method(fs, 'existsSync', () => false);
  let probe = context.mock.method(child_process, 'spawnSync', () => assert.fail('missing binary must not be executed'));
  let ffmpeg = new FFmpeg('/fixture/missing/ffmpeg');
  assert.equal(ffmpeg.version, undefined);
  assert.equal(ffmpeg.hasMinimumSupport(), false);
  assert.equal(ffmpeg.supportsHardwareEncoder('h264'), false);
  assert.equal(probe.mock.callCount(), 0);
});

for (let result of [
  { status: 1, stdout: 'ffmpeg version 8.0 ' },
  { status: 0, stdout: null },
  { status: 0, stdout: 'unrecognised version' },
]) {
  test('unusable version probe cannot establish minimum support: ' + JSON.stringify(result), (context) => {
    context.mock.method(child_process, 'spawnSync', () => result);
    let ffmpeg = new FFmpeg('fixture-invalid-version');
    assert.equal(ffmpeg.version, undefined);
    assert.equal(ffmpeg.hasMinimumSupport({ encoders: ['libx264'] }), false);
    assert.equal(ffmpeg.supportsHardwareEncoder('h264'), false);
  });
}

for (let command of ['-encoders', '-decoders', '-muxers', '-demuxers', '-protocols']) {
  for (let result of [{ error: new Error('Fixture feature probe failed') }, { status: 1 }, { status: 0, stdout: null }]) {
    test('failed ' + command + ' query isolates unavailable features: ' + String(result.status ?? result.error.message), (context) => {
      context.mock.method(child_process, 'spawnSync', (binary, args) =>
        args[0] === command
          ? result
          : {
              status: 0,
              stdout: {
                '-version': 'ffmpeg version 8.0 ',
                '-encoders': ' V..... libx264',
                '-decoders': ' A..... libspeex',
                '-demuxers': ' D nut\n D sdp\n D matroska,webm',
                '-protocols': 'Supported file protocols:\nInput:\n  tcp\n  pipe\n  udp\n  rtp\nOutput:\n  pipe\n  udp\n  rtp\n  srtp',
                '-muxers': ' E mp4',
              }[args[0]],
            },
      );
      let ffmpeg = new FFmpeg('fixture-feature-query');
      assert.equal(ffmpeg.version, '8.0');
      assert.equal(ffmpeg.supportsEncoder('libx264'), command !== '-encoders');
      assert.equal(ffmpeg.supportsDecoder('libspeex'), command !== '-decoders');
      assert.equal(ffmpeg.supportsMuxer('mp4'), command !== '-muxers');
      assert.equal(ffmpeg.supportsDemuxer('nut'), command !== '-demuxers');
      assert.equal(ffmpeg.supportsProtocol('tcp', 'input'), command !== '-protocols');
      assert.equal(ffmpeg.supportsHardwareEncoder('h264'), false);
    });
  }
}

test('process completion cancels scheduled forced termination', async (context) => {
  let { ffmpeg } = createMockFFmpeg(context);
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let session = ffmpeg.start({ id: 'camera:timer-race:default', args: [] });
  processFor(session).emit('spawn');
  session.stop();
  processFor(session).emit('exit', 0, null);
  processFor(session).emit('close', 0, null);
  context.mock.timers.tick(2000);
  assert.equal(processFor(session).kill.mock.callCount(), 1);
  assert.equal((await session.finished).expected, true);
  assert.deepEqual(await ffmpeg.shutdown(), []);
});

test('hardware discovery rejects inaccessible render nodes and malformed video entries', (context) => {
  context.mock.method(os, 'platform', () => 'linux');
  context.mock.method(fs, 'readFileSync', (file) => {
    if (file === '/sys/firmware/devicetree/base/model') {
      return 'Generic board';
    }
    assert.equal(file, '/sys/class/video4linux/video31/name');
    return 'camera capture';
  });
  context.mock.method(fs, 'readdirSync', (file) =>
    file === '/dev/dri' ? ['card0', 'renderD128', 'renderD129'] : ['not-a-video-node', 'video31'],
  );
  context.mock.method(fs, 'accessSync', (file) => {
    if (file === '/dev/dri/renderD128') {
      throw Object.assign(new Error('Fixture permission denied'), { code: 'EACCES' });
    }
    assert.equal(file, '/dev/dri/renderD129');
  });
  let devices = [];
  context.mock.method(child_process, 'spawnSync', (binary, args) => {
    if (args.includes('-frames:v') === true) {
      devices.push(args[args.indexOf('-qsv_device') + 1]);
      return { status: 1, stdout: '' };
    }
    return {
      status: 0,
      stdout:
        args[0] === '-version'
          ? 'ffmpeg version 8.0 '
          : args[0] === '-encoders'
            ? ' V..... libx264\n V..... h264_qsv\n V..... h264_v4l2m2m'
            : '',
    };
  });
  let ffmpeg = new FFmpeg('fixture-rejected-hardware-nodes');
  assert.equal(ffmpeg.supportsHardwareEncoder('h264'), false);
  assert.deepEqual(devices, ['/dev/dri/renderD129']);
  assert.equal(ffmpeg.getVideoEncoderOptions('h264', true).codec, 'libx264');
});

test('bounded hardware probe cache evicts old binaries while reusing recent validation', (context) => {
  context.mock.method(os, 'platform', () => 'darwin');
  context.mock.method(fs, 'statSync', () => {
    throw new Error('Fixture bare command has no resolved metadata');
  });
  let validations = new Map();
  context.mock.method(child_process, 'spawnSync', (binary, args) => {
    if (args.includes('-frames:v') === true) {
      validations.set(binary, (validations.get(binary) ?? 0) + 1);
      return { status: 0, stdout: Buffer.from([0, 0, 0, 1, 0x67]) };
    }
    return {
      status: 0,
      stdout: args[0] === '-version' ? 'ffmpeg version 8.0 ' : args[0] === '-encoders' ? ' V..... libx264\n V..... h264_videotoolbox' : '',
    };
  });
  for (let index = 0; index < 33; index++) {
    assert.equal(new FFmpeg('fixture-cache-capacity-' + index).supportsHardwareEncoder('h264'), true);
  }
  assert.equal(new FFmpeg('fixture-cache-capacity-32').supportsHardwareEncoder('h264'), true);
  assert.equal(validations.get('fixture-cache-capacity-32'), 1);
  assert.equal(new FFmpeg('fixture-cache-capacity-0').supportsHardwareEncoder('h264'), true);
  assert.equal(validations.get('fixture-cache-capacity-0'), 2);
});

test('build configuration flags do not establish available codecs', (context) => {
  context.mock.method(child_process, 'spawnSync', (binary, args) => ({
    status: 0,
    stdout: args[0] === '-version' ? 'ffmpeg version 8.0 --enable-libx264 --enable-shared' : '',
  }));
  let ffmpeg = new FFmpeg('fixture-build-flags');
  assert.equal(ffmpeg.supportsEncoder('libx264'), false);
  assert.equal(ffmpeg.hasMinimumSupport({ encoders: ['libx264'] }), false);
});

test('stopping one process preserves a shared talkback destination and replacement', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let talkback = new PassThrough();
  let first = ffmpeg.start({ id: 'talk', input: 'first SDP', output: talkback });
  let replacement = ffmpeg.start({ id: 'talk', input: 'replacement SDP', output: talkback });
  // Verify each writer independently; read() need not coalesce buffered chunks.
  first.stdout.write('first');
  assert.equal(talkback.read().toString(), 'first');
  replacement.stdout.write('replacement');
  assert.equal(talkback.read().toString(), 'replacement');
  let finished = first.stop('SIGKILL');
  first.stdout.write('stopped');
  replacement.stdout.write('still connected');
  assert.equal(talkback.read().toString(), 'still connected');
  assert.equal(first.stdout.listenerCount('data'), 0);
  assert.equal(replacement.stdout.listenerCount('data'), 1);
  assert.equal(talkback.destroyed, false);
  assert.equal(talkback.writableEnded, false);
  processFor(first).emit('exit', null, 'SIGKILL');
  processFor(first).emit('close', null, 'SIGKILL');
  await finished;
  replacement.stdout.write('after old close');
  assert.equal(talkback.read().toString(), 'after old close');
  processFor(replacement).emit('exit', 0, null);
  processFor(replacement).emit('close', 0, null);
  assert.equal(talkback.listenerCount('unpipe'), 0);
  assert.deepEqual(await ffmpeg.shutdown(), []);
});

test('natural process exit drains final output before completion', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let sink = new PassThrough();
  let session = ffmpeg.start({ output: sink });
  processFor(session).emit('spawn');
  processFor(session).emit('exit', 0, null);
  assert.equal(session.active, false);
  session.stdout.write('final encoded bytes');
  assert.equal(sink.read().toString(), 'final encoded bytes');
  processFor(session).emit('close', 0, null);
  await session.finished;
  assert.equal(session.stdout.listenerCount('data'), 0);
  assert.equal(sink.listenerCount('unpipe'), 0);
  assert.equal(sink.destroyed, false);
  assert.equal(sink.writableEnded, false);
});

test('failed output attachment unpipes and terminates its process as a failure', async (t) => {
  let { ffmpeg, spawn } = createMockFFmpeg(t);
  let sink = new PassThrough();
  let failure = new Error('Fixture pipe setup failed');
  spawn.mock.mockImplementation((binary, args, options) => {
    let child = new EventEmitter();
    child.stdio = options.stdio.map(() => new PassThrough());
    [child.stdin, child.stdout, child.stderr] = child.stdio;
    child.kill = t.mock.fn(() => true);
    t.mock.method(child.stdout, 'pipe', (destination) => {
      PassThrough.prototype.pipe.call(child.stdout, destination);
      throw failure;
    });
    return child;
  });
  let session = ffmpeg.start({ output: sink });
  let child = spawn.mock.calls[0].result;
  assert.equal(child.stdout.listenerCount('data'), 0);
  assert.equal(sink.listenerCount('unpipe'), 0);
  assert.equal(sink.destroyed, false);
  assert.equal(sink.writableEnded, false);
  assert.equal(session.active, false);
  assert.deepEqual(child.kill.mock.calls[0].arguments, ['SIGKILL']);
  child.emit('exit', null, 'SIGKILL');
  child.emit('close', null, 'SIGKILL');
  let result = await session.finished;
  assert.equal(result.error, failure);
  assert.equal(result.expected, false);
  assert.equal(result.state, FFmpeg.SESSION_STATE.FAILED);
});

test('rejected stop signals preserve output until the process actually closes', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let sink = new PassThrough();
  let session = ffmpeg.start({ output: sink });
  t.mock.method(processFor(session), 'kill', () => false);
  assert.equal(session.stop(), session.finished);
  assert.equal(session.active, true);
  session.stdout.write('still connected');
  assert.equal(sink.read().toString(), 'still connected');
  processFor(session).emit('error', new Error('Fixture spawn failed'));
  assert.equal(session.active, false);
  processFor(session).emit('close', -2, null);
  assert.equal(session.stdout.listenerCount('data'), 0);
  await session.finished;
});

test('forced shutdown is idempotent after explicit or timed escalation', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (let escalate of [true, false]) {
    let session = ffmpeg.start({ id: 'camera' + ':' + String(escalate) + ':' + 'default', args: [] });
    processFor(session).emit('spawn');
    if (escalate === true) {
      session.stop('SIGTERM', 10);
      t.mock.timers.tick(10);
    } else {
      session.stop('SIGKILL');
    }
    let signals = processFor(session).kill.mock.calls.map((call) => call.arguments[0]);
    assert.deepEqual(signals, escalate === true ? ['SIGTERM', 'SIGKILL'] : ['SIGKILL']);
    assert.equal(session.stop('SIGKILL'), session.finished);
    assert.equal(session.stop(), session.finished);
    assert.equal(processFor(session).kill.mock.callCount(), signals.length);
    processFor(session).emit('exit', null, 'SIGKILL');
    processFor(session).emit('close', null, 'SIGKILL');
    await session.finished;
  }
});

test('capability probes have a forced timeout and isolate timed-out feature queries', (t) => {
  createMockFFmpeg(t);
  let commands = [];
  t.mock.method(child_process, 'spawnSync', (binary, args, options) => {
    assert.equal(options.timeout, 2000);
    assert.equal(options.killSignal, 'SIGKILL');
    commands.push(args[0]);
    return args[0] === '-version'
      ? { status: 0, stdout: 'ffmpeg version 8.0 ' }
      : { error: Object.assign(new Error('Fixture probe timed out'), { code: 'ETIMEDOUT' }), status: null, stdout: null };
  });
  let ffmpeg = new FFmpeg('fixture-probe-timeout');
  assert.deepEqual(commands, ['-version', '-encoders', '-decoders', '-muxers', '-demuxers', '-protocols']);
  assert.equal(ffmpeg.version, '8.0');
  assert.equal(ffmpeg.supportsEncoder('libx264'), false);
  assert.equal(ffmpeg.supportsDecoder('libspeex'), false);
  assert.equal(ffmpeg.supportsMuxer('mp4'), false);
});

test('invalid finite input or output stops its process as an unexpected setup failure', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  for (let options of [{ input: {} }, { output: {} }]) {
    let session = ffmpeg.start(options);
    assert.equal(session.active, false);
    assert.deepEqual(processFor(session).kill.mock.calls[0].arguments, ['SIGKILL']);
    processFor(session).emit('exit', null, 'SIGKILL');
    processFor(session).emit('close', null, 'SIGKILL');
    let result = await session.finished;
    assert.equal(result.error instanceof TypeError, true);
    assert.equal(result.expected, false);
    assert.equal(result.state, FFmpeg.SESSION_STATE.FAILED);
  }
});

test('shutdown shares completion and prevents starts from reentrant callbacks and later callers', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let session = ffmpeg.start();
  let reentrant = undefined;
  assert.equal(
    ffmpeg.on(FFmpeg.SESSION_EVENT.STATE_CHANGED, (handle, { state }) => {
      if (state === FFmpeg.SESSION_STATE.STOPPING) {
        reentrant = ffmpeg.shutdown();
        assert.throws(() => ffmpeg.start(), /shut down/);
      }
    }),
    ffmpeg,
  );
  let shutdown = ffmpeg.shutdown();
  assert.equal(reentrant, shutdown);
  assert.equal(ffmpeg.shutdown(), shutdown);
  processFor(session).emit('exit', null, 'SIGKILL');
  processFor(session).emit('close', null, 'SIGKILL');
  assert.deepEqual(await shutdown, [await session.finished]);
  assert.equal(ffmpeg.shutdown(), shutdown);
  assert.throws(() => ffmpeg.start(), /shut down/);
});

test('start delivers finite SDP inputs and exposes no registry or raw process control', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  for (let input of ['v=0\r\n', Buffer.from('v=0\r\n')]) {
    let session = ffmpeg.start({ input });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(processFor(session).stdin.read().toString(), 'v=0\r\n');
    assert.equal(processFor(session).stdin.writableEnded, true);
    for (let property of ['process', 'key', 'stdin', 'stdio', 'kill', 'pipeInput', 'pipeOutput']) {
      assert.equal(session[property], undefined);
    }
    processFor(session).emit('exit', 0, null);
    processFor(session).emit('close', 0, null);
    await session.finished;
  }
  for (let method of ['createSession', 'hasSession', 'listSessions', 'killSession', 'killAllSessions']) {
    assert.equal(ffmpeg[method], undefined);
  }
});

test('independent starts do not replace each other', async (t) => {
  let { ffmpeg } = createMockFFmpeg(t);
  let first = ffmpeg.start();
  let second = ffmpeg.start();
  processFor(first).emit('spawn');
  processFor(second).emit('spawn');
  assert.equal(processFor(first).kill.mock.callCount(), 0);
  assert.equal(processFor(second).kill.mock.callCount(), 0);
  for (let session of [first, second]) {
    processFor(session).emit('exit', 0, null);
    processFor(session).emit('close', 0, null);
    await session.finished;
  }
});

function capabilityBinary(context) {
  let directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-capabilities-'));
  let binary = path.join(directory, os.platform() === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  fs.writeFileSync(binary, 'fixture', { mode: 0o755 });
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return binary;
}

function capabilityProbe(binary, args) {
  return {
    status: 0,
    stdout: {
      '-version': 'ffmpeg version 8.0 --enable-libx264',
      '-encoders': ' V..... libx264',
      '-decoders': ' V..... h264',
      '-demuxers': ' D nut\n D sdp\n D matroska,webm',
      '-protocols': 'Supported file protocols:\nInput:\n  tcp\n  pipe\n  udp\n  rtp\nOutput:\n  pipe\n  udp\n  rtp\n  srtp',
      '-muxers': ' E mp4',
    }[args[0]],
  };
}

test('camera managers share successful private capability discovery', (context) => {
  let binary = capabilityBinary(context);
  let probes = context.mock.method(child_process, 'spawnSync', capabilityProbe);
  let first = new FFmpeg(binary);
  let second = new FFmpeg(binary);
  assert.equal(probes.mock.callCount(), 6);
  for (let manager of [first, second]) {
    assert.equal(manager.version, '8.0');
    assert.equal(manager.supportsEncoder('libx264'), true);
    assert.equal(manager.supportsDecoder('h264'), true);
    assert.equal(manager.supportsMuxer('mp4'), true);
    assert.equal(manager.supportsDemuxer('nut'), true);
    assert.equal(manager.supportsProtocol('tcp'), true);
    assert.equal(manager.features, undefined);
  }
  new FFmpeg(binary);
  assert.equal(probes.mock.callCount(), 6);
});

test('capability discovery separates executables and invalidates replaced files', (context) => {
  let first = capabilityBinary(context);
  let second = capabilityBinary(context);
  let probes = context.mock.method(child_process, 'spawnSync', capabilityProbe);
  new FFmpeg(first);
  new FFmpeg(second);
  assert.equal(probes.mock.callCount(), 12);
  fs.writeFileSync(first, 'replaced fixture executable');
  new FFmpeg(first);
  assert.equal(probes.mock.callCount(), 18);
  new FFmpeg(first);
  new FFmpeg(second);
  assert.equal(probes.mock.callCount(), 18);
});

for (let failedCommand of ['-version', '-encoders', '-demuxers', '-protocols']) {
  test('failed discovery remains retryable: ' + failedCommand, (context) => {
    let binary = capabilityBinary(context);
    let fail = true;
    let probes = context.mock.method(child_process, 'spawnSync', (binary, args) =>
      fail === true && args[0] === failedCommand ? { status: 1, stdout: null } : capabilityProbe(binary, args),
    );
    new FFmpeg(binary);
    fail = false;
    let recovered = new FFmpeg(binary);
    assert.equal(recovered.supportsEncoder('libx264'), true);
    assert.equal(probes.mock.callCount(), failedCommand === '-version' ? 7 : 12);
    let count = probes.mock.callCount();
    new FFmpeg(binary);
    assert.equal(probes.mock.callCount(), count);
  });
}

test('capability cache follows PATH changes', (context) => {
  let first = capabilityBinary(context);
  let second = capabilityBinary(context);
  let originalPath = process.env.PATH;
  context.after(() => {
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
  });
  let probes = context.mock.method(child_process, 'spawnSync', capabilityProbe);
  process.env.PATH = path.dirname(first);
  new FFmpeg(path.basename(first));
  assert.equal(probes.mock.callCount(), 6);
  process.env.PATH = path.dirname(second);
  new FFmpeg(path.basename(second));
  assert.equal(probes.mock.callCount(), 12);
});

test('capability cache skips nonexecutable PATH shadow files', (context) => {
  let shadow = capabilityBinary(context);
  let first = capabilityBinary(context);
  let access = fs.accessSync;
  // Windows has no Unix executable-bit check. Inject an inaccessible candidate
  // so rejection and fallback are verified on every supported platform.
  context.mock.method(fs, 'accessSync', (file, mode) => {
    if (file === shadow) {
      throw Object.assign(new Error('Fixture inaccessible executable'), { code: 'EACCES' });
    }
    return access(file, mode);
  });
  let originalPath = process.env.PATH;
  context.after(() => {
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
  });
  let probes = context.mock.method(child_process, 'spawnSync', capabilityProbe);
  process.env.PATH = path.dirname(shadow) + path.delimiter + path.dirname(first);
  new FFmpeg(path.basename(first));
  fs.writeFileSync(shadow, 'changed inaccessible shadow');
  new FFmpeg(path.basename(first));
  assert.equal(probes.mock.callCount(), 6);
});

test('capability cache stays bounded across distinct executable paths', (context) => {
  let binaries = Array.from({ length: 33 }, () => capabilityBinary(context));
  let probes = context.mock.method(child_process, 'spawnSync', capabilityProbe);
  for (let binary of binaries) {
    new FFmpeg(binary);
  }
  assert.equal(probes.mock.callCount(), 198);
  new FFmpeg(binaries.at(-1));
  assert.equal(probes.mock.callCount(), 198);
  new FFmpeg(binaries[0]);
  assert.equal(probes.mock.callCount(), 204);
});

function fragmentBox(type, payload = Buffer.alloc(0), extended = false) {
  let header = Buffer.alloc(extended === true ? 16 : 8);
  header.writeUInt32BE(extended === true ? 1 : header.length + payload.length);
  header.write(type, 4);
  if (extended === true) {
    header.writeBigUInt64BE(BigInt(header.length + payload.length), 8);
  }
  return Buffer.concat([header, payload]);
}

function recordingInitialization(
  codec = 'mp4a',
  extended = false,
  groups = Buffer.alloc(0),
  edits = Buffer.alloc(0),
  fragmented = true,
  offsets = Buffer.alloc(0),
) {
  let description = Buffer.alloc(8);
  description.writeUInt32BE(1, 4);
  let table = fragmentBox(
    'stbl',
    Buffer.concat([fragmentBox('stsd', Buffer.concat([description, fragmentBox(codec, Buffer.alloc(28))])), groups, offsets]),
    extended,
  );
  let audio = fragmentBox(
    'trak',
    Buffer.concat([fragmentBox('tkhd', Buffer.alloc(20)), edits, fragmentBox('mdia', fragmentBox('minf', table))]),
    extended,
  );
  // A video track and unrelated metadata must survive without audio edits.
  let video = fragmentBox('trak', fragmentBox('mdia', fragmentBox('minf', fragmentBox('stbl', fragmentBox('free')))));
  return Buffer.concat([
    fragmentBox('ftyp'),
    fragmentBox('moov', Buffer.concat([video, audio, ...(fragmented === true ? [fragmentBox('mvex')] : [])]), extended),
  ]);
}

for (let extended of [false, true]) {
  test('recording AAC correction changes only initialization; extended boxes=' + extended, async () => {
    let group = Buffer.alloc(50);
    group.writeUInt32BE(30);
    group.write('sgpd', 4);
    group.writeUInt32BE(2 << 24, 8);
    group.write('roll', 12);
    group.writeUInt32BE(2, 16);
    group.writeUInt32BE(1, 20); // Default group for future fragment samples.
    group.writeUInt32BE(1, 24);
    group.writeInt16BE(-1, 28);
    group.writeUInt32BE(20, 30);
    group.write('sbgp', 34);
    group.write('roll', 42); // Empty explicit mapping, with the sgpd default.
    let edit = Buffer.alloc(20);
    edit.writeUInt32BE(1, 4);
    edit.writeUInt16BE(1, 16); // Zero media time, unit playback rate.
    let edits = fragmentBox('edts', fragmentBox('elst', edit));
    let init = recordingInitialization('mp4a', extended);
    let expected = recordingInitialization('mp4a', extended, group, edits);
    let media = Buffer.concat([fragmentBox('moof', Buffer.from([1, 2])), fragmentBox('mdat', Buffer.from('mp4a sgpd elst'))]);
    let stdout = new PassThrough();
    stdout.end(Buffer.concat([init, media, media]));
    let segments = [];
    for await (let data of FFmpeg.prototype.fragments({ stdout })) {
      segments.push(data);
    }
    assert.deepEqual(segments, [expected, media, media]);
    assert.equal(init.includes(Buffer.from('sgpd')), false, 'Input bytes were mutated');
  });
}

for (let codec of ['avc1', 'Opus']) {
  test('recording initialization leaves ' + codec + ' sample descriptions unchanged', async () => {
    let stdout = new PassThrough();
    let init = recordingInitialization(codec);
    stdout.end(init);
    let reader = FFmpeg.prototype.fragments({ stdout });
    assert.deepEqual((await reader.next()).value, init);
    assert.equal((await reader.next()).done, true);
  });
}

for (let type of ['sgpd', 'sbgp']) {
  for (let grouping of ['seig', 'sap ']) {
    test('recording initialization preserves unrelated ' + type + ' ' + grouping + ' metadata', async () => {
      let group = fragmentBox(type, Buffer.concat([Buffer.alloc(4), Buffer.from(grouping), Buffer.alloc(4)]));
      let init = recordingInitialization('mp4a', false, group);
      let stdout = new PassThrough();
      stdout.end(init);
      let reader = FFmpeg.prototype.fragments({ stdout });
      let { value } = await reader.next();
      assert.equal(value.length, init.length + 86);
      assert.equal(value.includes(group), true);
      assert.equal(value.indexOf(group), value.lastIndexOf(group));
    });
  }
}

for (let type of ['stco', 'co64']) {
  test('recording initialization accepts empty ' + type + ' offsets', async () => {
    let offsets = fragmentBox(type, Buffer.alloc(8));
    let init = recordingInitialization('mp4a', false, Buffer.alloc(0), Buffer.alloc(0), true, offsets);
    let stdout = new PassThrough();
    stdout.end(init);
    let reader = FFmpeg.prototype.fragments({ stdout });
    let { value } = await reader.next();
    assert.equal(value.length, init.length + 86);
    assert.equal(value.includes(offsets), true);
  });
}

for (let [label, init] of [
  ['existing audio edit', recordingInitialization('mp4a', false, Buffer.alloc(0), fragmentBox('edts'))],
  ...['sgpd', 'sbgp'].flatMap((type) =>
    ['roll', 'prol'].map((group) => [
      'existing ' + type + ' ' + group,
      recordingInitialization('mp4a', false, fragmentBox(type, Buffer.concat([Buffer.alloc(4), Buffer.from(group)]))),
    ]),
  ),
  ['truncated audio group', recordingInitialization('mp4a', false, fragmentBox('sgpd'))],
  ['nonfragmented AAC', recordingInitialization('mp4a', false, Buffer.alloc(0), Buffer.alloc(0), false)],
  ...['stco', 'co64'].flatMap((type) => [
    ['truncated ' + type, recordingInitialization('mp4a', false, Buffer.alloc(0), Buffer.alloc(0), true, fragmentBox(type))],
    [
      'populated ' + type,
      recordingInitialization(
        'mp4a',
        false,
        Buffer.alloc(0),
        Buffer.alloc(0),
        true,
        fragmentBox(type, Buffer.concat([Buffer.from('0000000000000001', 'hex'), Buffer.alloc(type === 'stco' ? 4 : 8)])),
      ),
    ],
  ]),
  ['truncated nested header', fragmentBox('moov', Buffer.from([1]))],
  ['zero nested box size', fragmentBox('moov', Buffer.from('0000000066726565', 'hex'))],
  ['nested size beyond parent', fragmentBox('moov', Buffer.from('0000001066726565', 'hex'))],
  ['truncated extended child', fragmentBox('moov', Buffer.from('0000000166726565', 'hex'))],
  ['unsafe extended child', fragmentBox('moov', Buffer.from('0000000166726565ffffffffffffffff', 'hex'))],
  ['excessive depth', Array.from({ length: 7 }).reduce((child) => fragmentBox('moov', child), fragmentBox('free'))],
  ['excessive boxes', fragmentBox('moov', Buffer.concat(Array.from({ length: 4096 }, () => fragmentBox('free'))))],
]) {
  test('recording initialization rejects ' + label, async () => {
    let stdout = new PassThrough();
    stdout.end(init);
    await assert.rejects(async () => {
      for await (let segment of FFmpeg.prototype.fragments({ stdout })) {
        assert.fail('Unexpected corrected initialization: ' + segment.length);
      }
    }, /recording|AAC/i);
  });
}

test('MP4 reader joins split and extended headers, drains exited stdout and ignores the complete seek trailer', async () => {
  let init = Buffer.concat([fragmentBox('ftyp'), fragmentBox('moov', fragmentBox('free', Buffer.from([1])), true)]);
  let media = Buffer.concat([fragmentBox('moof'), fragmentBox('mdat', Buffer.from([2, 3]))]);
  let input = Buffer.concat([init, media, fragmentBox('mfra')]);
  let stdout = new PassThrough();
  let reader = FFmpeg.prototype.fragments({ stdout, active: false });
  let received = (async () => {
    let values = [];
    for await (let data of reader) {
      values.push(data);
    }
    return values;
  })();
  for (let byte of input) {
    stdout.write(Buffer.from([byte]));
  }
  stdout.end();
  assert.deepEqual(await received, [init, media]);
});

for (let [label, data] of [
  ['partial header', Buffer.from([0, 0, 0])],
  ['partial body', fragmentBox('mdat', Buffer.from([1, 2])).subarray(0, 9)],
  ['missing initialization', fragmentBox('ftyp')],
  ['zero sized box', Buffer.from([0, 0, 0, 0, 109, 100, 97, 116])],
  ['short header', Buffer.from([0, 0, 0, 7, 109, 100, 97, 116])],
  ['oversized box', Buffer.from([2, 0, 0, 1, 109, 100, 97, 116])],
  ['unsafe extended size', Buffer.from([0, 0, 0, 1, 109, 100, 97, 116, 255, 255, 255, 255, 255, 255, 255, 255])],
]) {
  test('MP4 reader rejects ' + label + ' without an unbounded queue', async () => {
    let stdout = new PassThrough();
    stdout.end(data);
    await assert.rejects(async () => {
      for await (let fragment of FFmpeg.prototype.fragments({ stdout })) {
        assert.fail('Unexpected fragment: ' + fragment.length);
      }
    }, /MP4/);
  });
}

test('MP4 readable stops pulling fragments while its consumer is paused', async () => {
  let stdout = new PassThrough({ highWaterMark: 16 });
  let reader = FFmpeg.prototype.fragments({ stdout });
  stdout.write(fragmentBox('moov'));
  assert.deepEqual((await reader.next()).value, fragmentBox('moov'));
  assert.equal(stdout.write(fragmentBox('mdat', Buffer.alloc(128))), false);
  assert.equal(stdout.writableNeedDrain, true);
  assert.equal((await reader.next()).value.length, 136);
  stdout.end();
  assert.equal((await reader.next()).done, true);
});

test('requested recording cancellation discards an incomplete final box without reporting corrupt MP4', async () => {
  let stdout = new PassThrough();
  let controller = new AbortController();
  let reader = FFmpeg.prototype.fragments({ stdout }, controller.signal);
  let pending = reader.next();
  stdout.write(fragmentBox('mdat', Buffer.alloc(100)).subarray(0, 12));
  controller.abort();
  stdout.end();
  assert.equal((await pending).done, true);
});

function conversionOutput(picture) {
  return Buffer.concat([
    Buffer.from('--ffmpeg\r\nContent-type: image/jpeg\r\nContent-length: ' + picture.length + '\r\n\r\n'),
    picture,
    Buffer.from('\r\n--ffmpeg\r\n'),
  ]);
}

function closeConversion(child, code = 0, signal = null) {
  child.stdout.end();
  child.emit('exit', code, signal);
  child.emit('close', code, signal);
}

test('H264 conversion returns the last decoded JPEG through the configured process manager', async (t) => {
  let { ffmpeg, children, spawn } = createMockFFmpeg(t);
  let conversion = ffmpeg.convertToJpeg(Buffer.from([0, 0, 0, 1, 0x65, 1]));
  let child = children[0];
  child.emit('spawn');
  let first = Buffer.from([255, 216, 1, 255, 217]);
  let last = Buffer.from([255, 216, 2, 255, 217]);
  let output = Buffer.concat([conversionOutput(first), conversionOutput(last)]);
  // Exercise headers, image bytes and framing split across arbitrary pipe chunks.
  for (let byte of output) {
    child.stdout.write(Buffer.from([byte]));
    await new Promise((resolve) => setImmediate(resolve));
  }
  closeConversion(child);
  assert.deepEqual(await conversion, last);
  let [binary, args, options] = spawn.mock.calls[0].arguments;
  assert.equal(binary, ffmpeg.binary);
  assert.equal(args.includes('-frames:v'), false, 'conversion must not stop at the older first picture');
  assert.equal(args[args.indexOf('-f') + 1], 'h264');
  assert.equal(args.includes('mpjpeg'), true);
  assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(options.shell, undefined);
  assert.deepEqual(await ffmpeg.shutdown(), []);
});

test('H264 conversion rejects invalid input and already cancelled requests without spawning', async (t) => {
  let { ffmpeg, children } = createMockFFmpeg(t);
  for (let data of [undefined, 'camera', Buffer.alloc(0), Buffer.alloc(8 * 1024 * 1024 + 1)]) {
    await assert.rejects(ffmpeg.convertToJpeg(data), TypeError);
  }
  for (let options of [{ format: 'http' }, { width: '640', height: 480 }, { width: 4097, height: 480 }, { width: 0 }, { height: -2 }]) {
    await assert.rejects(ffmpeg.convertToJpeg(Buffer.from([1]), options), TypeError);
  }
  let controller = new AbortController();
  controller.abort();
  await assert.rejects(ffmpeg.convertToJpeg(Buffer.from([1]), { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(children.length, 0);
});

for (let failure of [
  'empty',
  'truncated',
  'exit',
  'startup',
  'invalid-jpeg',
  'oversized-frame',
  'oversized-header',
  'malformed-header',
  'output-limit',
]) {
  test('H264 conversion rejects ' + failure + ' without affecting another FFmpeg output', async (t) => {
    let { ffmpeg, children } = createMockFFmpeg(t);
    let healthy = ffmpeg.start({ id: 'recording' });
    children[0].emit('spawn');
    let conversion = ffmpeg.convertToJpeg(Buffer.from([1]));
    let rejected = assert.rejects(conversion);
    let child = children[1];
    child.kill.mock.mockImplementation((signal) => {
      queueMicrotask(() => closeConversion(child, null, signal));
      return true;
    });
    child.emit('spawn');
    let picture = Buffer.from([255, 216, 1, 255, 217]);
    if (failure === 'startup') {
      child.emit('error', Object.assign(new Error('fabricated startup failure'), { code: 'ENOENT' }));
      closeConversion(child, -2);
    } else if (failure === 'exit') {
      child.stdout.write(conversionOutput(picture));
      closeConversion(child, 1);
    } else if (failure === 'empty') {
      closeConversion(child);
    } else if (failure === 'truncated') {
      child.stdout.write(conversionOutput(picture).subarray(0, -16));
      closeConversion(child);
    } else if (failure === 'invalid-jpeg') {
      child.stdout.write(conversionOutput(Buffer.from('invalid')));
    } else if (failure === 'oversized-frame') {
      child.stdout.write('--ffmpeg\r\nContent-length: 8388609\r\n\r\n');
    } else if (failure === 'oversized-header') {
      child.stdout.write(Buffer.alloc(1025, 65));
    } else if (failure === 'malformed-header') {
      child.stdout.write('--ffmpeg\r\nContent-length: invalid\r\n\r\n');
    } else {
      child.stdout.write(Buffer.alloc(64 * 1024 * 1024 + 1));
    }
    await rejected;
    assert.equal(healthy.active, true);
    assert.equal(children[0].kill.mock.callCount(), 0);
    closeConversion(children[0]);
    await healthy.finished;
  });
}

for (let reason of ['timeout', 'abort', 'shutdown']) {
  test('H264 conversion retires its process on ' + reason, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let { ffmpeg, children } = createMockFFmpeg(t);
    let controller = new AbortController();
    let conversion = ffmpeg.convertToJpeg(Buffer.from([1]), { signal: controller.signal });
    let rejected = assert.rejects(
      conversion,
      reason === 'shutdown' ? /conversion failed/ : new RegExp(reason === 'abort' ? 'cancelled' : 'timed out'),
    );
    let child = children[0];
    child.emit('spawn');
    child.kill.mock.mockImplementation((signal) => {
      queueMicrotask(() => closeConversion(child, null, signal));
      return true;
    });
    if (reason === 'timeout') {
      t.mock.timers.tick(2000);
    } else if (reason === 'abort') {
      controller.abort();
    } else {
      await ffmpeg.shutdown('SIGKILL');
    }
    await rejected;
    assert.equal(child.kill.mock.callCount(), 1);
    assert.equal((await ffmpeg.shutdown()).length, reason === 'shutdown' ? 1 : 0);
  });
}

test('H264 and HEVC software encoders share capacity until the owning processes close', async (context) => {
  let { ffmpeg, children, spawn } = createMockFFmpeg(context);
  let other = new FFmpeg('other-camera');
  let capacity = 6;
  context.mock.method(os, 'availableParallelism', () => capacity);
  context.mock.method(other, 'supportsEncoder', (name) => name === 'libx265');
  let settings = {
    id: 'fixture',
    input: { leadSeconds: 10, attach() {} },
    video: { profile: 'baseline', level: '4.0', width: 1920, height: 1080, fps: 30, iFrameInterval: 4000, bitRate: 800 },
    target: { address: '127.0.0.1', videoPort: 12346, videoSRTP: Buffer.alloc(30) },
  };
  let check = (handle, threads) => {
    let args = spawn.mock.calls.at(-1).arguments[1];
    let index = args.indexOf('-threads:v');
    if (threads === 0) {
      assert.equal(index, -1);
    } else {
      assert.ok(index > args.indexOf('-i'));
      assert.equal(args[index + 1], String(threads));
    }
    let child = children.at(-1);
    return async () => {
      child.emit('close', 0, null);
      await handle.finished;
    };
  };
  let copy = check(ffmpeg.startLive(settings)[0], 0);
  assert.equal(spawn.mock.calls.at(-1).arguments[1].includes('-enc_time_base:v'), false);
  spawn.mock.mockImplementationOnce(() => {
    throw new Error('spawn failed');
  });
  assert.throws(() => ffmpeg.startRecording(settings), /spawn failed/);
  let recording = check(ffmpeg.startRecording(settings), 3);
  let original = children.at(-1);
  original.emit('spawn');
  let high = other.startTier({ ...settings, tier: { id: 1, height: 1080, width: 1440, frameRate: 30, bitrate: 1700 }, onData() {} });
  let highChild = children.at(-1);
  let args = spawn.mock.calls.at(-1).arguments[1];
  assert.match(args[args.indexOf('-x265-params') + 1], /^pools=3:/);
  high.stop('SIGKILL');
  let live = check(ffmpeg.startLive({ ...settings, transcode: true })[0], 1);
  highChild.emit('close', null, 'SIGKILL');
  await high.finished;
  let replacement = check(ffmpeg.startRecording(settings), 2);
  children.at(-1).emit('spawn');
  assert.equal(original.kill.mock.callCount(), 1);
  await Promise.all([copy(), recording(), live(), replacement()]);
  for (let [cpus, threads] of [[1, 1], [4, 2], [6, 3], [10, 5]]) {
    capacity = cpus;
    let close = check(ffmpeg.startLive({ ...settings, transcode: true })[0], threads);
    await close();
  }
});

test('software HEVC shares extra workers across tiers and cameras until each encoder closes', async (context) => {
  let { ffmpeg, children, spawn } = createMockFFmpeg(context);
  let other = new FFmpeg('second-camera');
  let capacity = 6;
  context.mock.method(os, 'availableParallelism', () => capacity);
  context.mock.method(FFmpeg.prototype, 'supportsEncoder', (name) => name === 'libx265');
  let start = (manager, id) => {
    let handle = manager.startTier({
      input: { leadSeconds: 10, attach() {} },
      sourceAudio: 'opus',
      tier: { id, width: 1152, height: 864, frameRate: 30, bitrate: 1400 },
      onData() {},
    });
    let args = spawn.mock.calls.at(-1).arguments[1];
    let params = args[args.indexOf('-x265-params') + 1];
    let child = children.at(-1);
    return {
      params,
      close: async () => {
        child.emit('close', 0, null);
        await handle.finished;
      },
    };
  };

  for (let [cpus, pools] of [[1, [1, 1, 1]], [3, [1, 1, 1]], [4, [2, 1, 1]], [6, [3, 2, 1]], [8, [4, 3, 1]]]) {
    capacity = cpus;
    let tiers = [1, 2, 3].map((id) => start(ffmpeg, id));
    for (let [index, workers] of pools.entries()) {
      let expected = workers === 1 ? 'pools=none:frame-threads=1:wpp=0' : 'pools=' + workers + ':frame-threads=1:wpp=1';
      assert.equal(tiers[index].params, expected + ':fps=30:open-gop=0:scenecut=0:keyint=30:min-keyint=30');
    }
    let concurrent = start(other, 1);
    assert.match(concurrent.params, /^pools=none:/);
    await concurrent.close();
    await Promise.all(tiers.map((tier) => tier.close()));
  }

  capacity = 32;
  let capped = start(ffmpeg, 1);
  assert.match(capped.params, /^pools=14:/);
  await capped.close();

  capacity = 6;
  spawn.mock.mockImplementationOnce(() => {
    throw new Error('spawn failed');
  });
  assert.throws(() => start(ffmpeg, 1), /spawn failed/);
  let retry = start(other, 1);
  assert.match(retry.params, /^pools=3:/);
  await retry.close();
});

test('HEVC requires a working VideoToolbox encoder and caches successful and failed probes', (t) => {
  t.mock.method(os, 'platform', () => 'darwin');
  let probes = 0;
  t.mock.method(child_process, 'spawnSync', (binary, args, options) => {
    if (args.includes('hevc_videotoolbox') === true) {
      probes++;
      assert.equal(args[args.indexOf('-allow_sw') + 1], '0');
      assert.ok(options.timeout > 0);
      return { status: 0, stdout: Buffer.alloc(binary.endsWith('unavailable') ? 0 : 10) };
    }
    return { status: 0, stdout: '' };
  });
  for (let [name, expected] of [
    ['available', 'hevc_videotoolbox'],
    ['unavailable', 'libx265'],
  ]) {
    let manager = new FFmpeg('ffmpeg-hevc-' + name);
    t.mock.method(manager, 'supportsEncoder', () => true);
    assert.equal(manager.getVideoEncoderOptions('hevc')?.codec, 'libx265');
    assert.equal(manager.getVideoEncoderOptions('hevc', true)?.codec, expected);
    assert.equal(manager.getVideoEncoderOptions('hevc', true)?.codec, expected);
  }
  assert.equal(probes, 2);
});

for (let [platform, encoder, filter, device] of [
  ['darwin', 'hevc_videotoolbox', 'format=yuv420p'],
  ['linux', 'hevc_nvenc', 'format=yuv420p'],
  ['win32', 'hevc_qsv', 'format=nv12'],
  ['linux', 'hevc_qsv', 'format=nv12', '-qsv_device'],
  ['linux', 'hevc_vaapi', 'format=nv12,hwupload', '-vaapi_device'],
  ['linux', 'libx265', 'format=yuv420p'],
]) {
  test('HEVC tiers select independently of H264 on ' + platform + ' with ' + encoder, (t) => {
    t.mock.method(os, 'platform', () => platform);
    t.mock.method(fs, 'readFileSync', () => 'Generic');
    t.mock.method(fs, 'readdirSync', (dir) => (dir === '/dev/dri' ? ['renderD128'] : []));
    t.mock.method(fs, 'accessSync', () => {});
    let probes = [];
    t.mock.method(child_process, 'spawnSync', (binary, args) => {
      if (args.includes('-frames:v') === true) {
        probes.push(args);
        return { status: 0, stdout: Buffer.from([1]) };
      }
      return { status: 0, stdout: '' };
    });
    let ffmpeg = new FFmpeg('ffmpeg-tier-' + platform + encoder);
    t.mock.method(ffmpeg, 'supportsEncoder', (name) => name === encoder || name === 'libx265');
    let start = t.mock.method(ffmpeg, 'start', () => ({ stdout: new PassThrough(), finished: Promise.resolve() }));
    assert.equal(ffmpeg.supportsHardwareEncoder('h264'), false);
    assert.equal(ffmpeg.getVideoEncoderOptions('hevc')?.codec, 'libx265');
    assert.equal(probes.length, 0);
    assert.equal(ffmpeg.getVideoEncoderOptions('hevc', true)?.codec, encoder);
    assert.equal(ffmpeg.supportsHardwareEncoder('hevc'), encoder !== 'libx265');
    assert.equal(probes.length, encoder === 'libx265' ? 0 : 1);
    let changed = ffmpeg.getVideoEncoderOptions('hevc', true);
    changed.inputArguments.push('changed');
    changed.outputArguments.push('changed');
    assert.throws(() => ffmpeg.startTier({ hardware: true }), TypeError);
    assert.equal(start.mock.callCount(), 0);
    for (let sound of [false, true]) {
      let onCommand = t.mock.fn();
      ffmpeg.startTier({
        hardware: true,
        onCommand,
        input: { leadSeconds: 10, attach() {} },
        sourceAudio: 'opus',
        onData() {},
        tier: { id: 3, width: 320, height: 240, frameRate: 15, bitrate: 180, peakBitrate: 190, sound },
      });
      let { args } = start.mock.calls.at(-1).arguments[0];
      assert.deepEqual(onCommand.mock.calls[0].arguments, ['video tier 3', args]);
      assert.equal(args[args.indexOf('-tag:v') + 1], encoder === 'hevc_vaapi' ? 'hev1' : 'hvc1');
      assert.equal(args.includes('-probesize'), true);
      assert.equal(args[args.indexOf('-analyzeduration') + 1], '200000');
      assert.equal(args[args.indexOf('-g') + 1], '15');
      assert.deepEqual(args.slice(-5), ['-max_interleave_delta', '500000', '-f', 'mp4', 'pipe:1']);
      assert.equal(args[args.indexOf('-frag_duration') + 1], '66666');
      assert.equal(args.includes('-stats_mux_pre:v'), false);
      if (sound === true) {
        assert.equal(args[args.indexOf('-ar') + 1], '48000');
      }
      let videoFilter = args[args.indexOf('-filter:v') + 1];
      if (encoder === 'hevc_vaapi') {
        assert.ok(videoFilter.endsWith(
          'scale=w=320:h=240:force_original_aspect_ratio=decrease:force_divisible_by=2,' +
          'pad=320:240:(ow-iw)/2:(oh-ih)/2,setsar=1,format=nv12,hwupload',
        ));
      } else {
        assert.ok(videoFilter.includes('scale=w=min(iw\\,320):h=min(ih\\,240)'));
        assert.doesNotMatch(videoFilter, /pad=/);
      }
      assert.ok(videoFilter.endsWith(',' + filter));
      assert.doesNotMatch(videoFilter, /fps=/);
      assert.equal(args[args.indexOf('-fps_mode') + 1], 'passthrough');
      assert.equal(args[args.indexOf('-enc_time_base:v') + 1], '1:90000');
      assert.equal(args[args.indexOf('-force_key_frames:v') + 1], 'expr:gte(t+1/90000,n_forced)');
      if (encoder === 'hevc_qsv') {
        for (let command of [probes[0], args]) {
          assert.ok(command.indexOf('-async_depth') > command.indexOf(encoder));
          assert.equal(command[command.indexOf('-async_depth') + 1], '1');
        }
      } else {
        assert.equal(args.includes('-async_depth'), false);
      }
      if (device !== undefined) {
        for (let command of [probes[0], args]) {
          assert.ok(command.indexOf(device) >= 0 && command.indexOf(device) < command.indexOf('-i'));
          assert.equal(command[command.indexOf(device) + 1], '/dev/dri/renderD128');
        }
      }
      assert.equal(args.includes(encoder), true);
      assert.equal(args.includes('changed'), false);
      assert.equal(args.includes('libopus'), sound);
      assert.equal(args.includes('0:a:0'), sound);
      assert.equal(args.includes('-srtp_out_params'), false);
      assert.equal(args[args.indexOf('-bufsize') + 1], '190k');
      assert.equal(args.includes('-forced-idr'), encoder === 'libx265');
      assert.equal(args.includes('-x265-params'), encoder === 'libx265');
      if (encoder === 'libx265') {
        assert.equal(args[args.indexOf('-preset') + 1], 'veryfast');
        assert.equal(args[args.indexOf('-tune') + 1], 'zerolatency');
        assert.match(args[args.indexOf('-x265-params') + 1], /:fps=15:open-gop=0:scenecut=0:keyint=15:min-keyint=15/);
      }
      assert.equal(args[args.indexOf('-maxrate') + 1], '190k');
      assert.equal(args[args.indexOf('-write_prft') + 1], 'wallclock');
      let tracks = args.flatMap((arg, index) => arg === '-map' ? [args[index + 1]] : []);
      assert.deepEqual(tracks, sound === true ? ['0:a:0', '0:v:0'] : ['0:v:0']);
      assert.deepEqual(args.slice(-3), ['-f', 'mp4', 'pipe:1']);
    }
  });
}

test('WebRTC talkback rejects unsupported codecs', async (t) => {
  let { ffmpeg, children } = createMockFFmpeg(t);
  assert.equal(ffmpeg.supportsTalkback('opus'), true);
  assert.equal(ffmpeg.supportsTalkback('speex'), false);
  assert.throws(() => ffmpeg.startTalkback({ audio: { codec: 'speex' } }), /Unsupported/);
  assert.equal(children.length, 0);
});

test('unavailable hardware encoders are checked once per format', (context) => {
  let binary = capabilityBinary(context);
  context.mock.method(child_process, 'spawnSync', capabilityProbe);
  let manager = new FFmpeg(binary);
  let stat = context.mock.method(fs, 'statSync');
  for (let format of ['h264', 'hevc', 'h264', 'hevc']) {
    assert.equal(manager.supportsHardwareEncoder(format), false);
  }
  assert.equal(stat.mock.calls.filter((call) => call.arguments[0] === binary).length, 2);
});

test('software-only FFmpeg sessions skip hardware validation until requested', (t) => {
  t.mock.method(os, 'platform', () => 'darwin');
  let binary = capabilityBinary(t);
  let attempts = 0;
  t.mock.method(child_process, 'spawnSync', (name, args) => {
    if (args.includes('h264_videotoolbox') === true) {
      attempts++;
      return { status: 0, stdout: Buffer.of(1) };
    }
    let info = capabilityProbe(name, args);
    if (args[0] === '-encoders') {
      info.stdout += '\n V..... h264_videotoolbox';
    }
    return info;
  });
  let manager = new FFmpeg(binary);
  assert.equal(manager.getVideoEncoderOptions('h264', false).codec, 'libx264');
  assert.equal(attempts, 0);
  assert.equal(manager.getVideoEncoderOptions('h264', true).codec, 'h264_videotoolbox');
  assert.equal(manager.supportsHardwareEncoder('h264'), true);
  assert.equal(attempts, 1);
});

test('video progress rescales video timestamps across split pipe writes', (t) => {
  let { ffmpeg, spawn } = createMockFFmpeg(t);
  t.mock.method(FFmpeg.prototype, 'supportsEncoder', (name) => name === 'libx265');
  let counts = [];
  let session = ffmpeg.startTier({
    input: { leadSeconds: 10, attach() {} },
    sourceAudio: 'opus',
    tier: { id: 1, width: 1920, height: 1080, frameRate: 30, bitrate: 1700 },
    onData() {},
    onVideoProgress: (frames, pts) => counts.push([frames, pts]),
  });
  let args = spawn.mock.calls.at(-1).arguments[1];
  let index = args.indexOf('-stats_mux_pre:v');
  assert.ok(index > args.indexOf('-i'));
  assert.deepEqual(args.slice(index, index + 4), ['-stats_mux_pre:v', 'pipe:3', '-stats_mux_pre_fmt:v', '{pts},{tb}']);
  let pipe = processFor(session).stdio[3];
  pipe.write('12,1/');
  pipe.write('90000\r\ninvalid\n12,1/0\n-2,1');
  pipe.write('/1000\n0,1/90000\n');
  assert.deepEqual(counts, [[1, 12], [2, -180], [3, 0]]);
});
