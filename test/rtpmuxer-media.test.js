// Optional real FFmpeg receiver checks. Set FFMPEG_TEST_BINARY to an 8.0+ binary.
// Synthetic source media verifies timing and decoding, not camera/HomeKit hardware.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import { performance } from 'node:perf_hooks';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { H265Packetizer } from 'werift';
let { default: HKSV } = await importSource(new URL('../src/camera/hksv.js', import.meta.url));
import H264 from '../src/camera/h264.js';
import H265 from '../src/camera/h265.js';
import MediaMuxer from '../src/camera/mediamuxer.js';
import FFmpeg from '../src/camera/ffmpeg.js';

import { UDPPorts } from '../src/utils.js';
import hap from './helpers/homebridge-hap.js';
import { importSource } from './helpers/import-source.js';

let { default: Streamer } = await importSource(new URL('../src/camera/streamer.js', import.meta.url));
let { default: WebRTC } = await importSource(new URL('../src/camera/webrtc.js', import.meta.url));

let { default: Camera } = await importSource(new URL('../src/plugins/camera.js', import.meta.url));
let { default: HomeKitDevice } = await importSource(new URL('../src/HomeKitDevice/HomeKitDevice.js', import.meta.url));

const binary = process.env.FFMPEG_TEST_BINARY;
const hardwareH264 = process.env.FFMPEG_TEST_H264_HARDWARE === 'true';
let videoByInput = new Map();
// A complete 20 ms Opus silence packet lets FFmpeg verify native decoding/timing
// without installing a separate JavaScript codec library to generate test media.
let opusSilence = Buffer.from([0xf8, 0xff, 0xfe]);

for (let [sourceAudio, includeAudio] of [
  ['opus', false],
  ['opus', true],
]) {
  test(
    'HKSV delegate delivers MP4 fragments from ' + sourceAudio + ' with recording audio ' + includeAudio,
    {
      skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false,
      timeout: 16000,
    },
    async (context) => {
      let transport = new WebRTC();
      Object.assign(transport.audio, { codec: sourceAudio, sampleRate: 48000, channels: 1 });
      transport.open = async () => transport.setState(WebRTC.STATE.READY);
      transport.close = async () => transport.setState(WebRTC.STATE.CLOSED);
      let deviceData = {
        online: true,
        streaming_enabled: true,
        audio_enabled: true,
        has_microphone: true,
        ffmpeg: { hwaccel: hardwareH264 },
      };
      let streamer = new Streamer('record-audio', deviceData, { webrtc: transport });
      let ffmpeg = new FFmpeg(binary);
      if (hardwareH264 === true) {
        assert.equal(ffmpeg.supportsHardwareEncoder('h264'), true);
      }
      let service = new hap.Service.CameraRecordingManagement();
      service.updateCharacteristic(hap.Characteristic.RecordingAudioActive, includeAudio === true ? 1 : 0);
      let delegate = new HKSV({
        hap,
        deviceData,
        streamer,
        ffmpeg,
        controller: { recordingManagement: { recordingManagementService: service } },
        message: (target, type, message) => streamer.onMessage(type, message),
        logCommand() {},
      });
      delegate.updateRecordingConfiguration({
        videoCodec: {
          resolution: [1600, 1200, 30],
          parameters: { profile: hap.H264Profile.BASELINE, level: hap.H264Level.LEVEL4_0, bitRate: 800, iFrameInterval: 4000 },
        },
      });
      let hub = new AbortController();
      let recording = delegate.handleRecordingStreamRequest(1, hub.signal);
      let timer = undefined;
      context.after(async () => {
        clearInterval(timer);
        await delegate.closeRecordingStream(1, hap.HDSProtocolSpecificErrorReason.NORMAL);
        await recording.return();
        await streamer.stopEverything();
        await ffmpeg.shutdown();
      });
      await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
      let frames = videoFrames();
      // Keep the source microphone active even when HomeKit requests video only.
      let audio = [opusSilence];
      let audioInterval = 20;
      let packet = 0;
      let epoch = Date.now() - 5500;
      let index = 0;
      let feed = () => {
        while (epoch + index * 100 <= Date.now()) {
          for (let i = 0; i < 3; i++) {
            let frame = (index * 3 + i) % 60;
            transport.emitMedia({
              type: 'video',
              codec: 'h264',
              keyFrame: frame % 30 === 0,
              data: frames[frame],
              timestamp: epoch + index * 100 + (i * 1000) / 30,
            });
          }
          while (packet * audioInterval < (index + 1) * 100) {
            transport.emitMedia({
              type: 'audio',
              codec: sourceAudio,
              data: audio[packet % audio.length],
              timestamp: epoch + packet * audioInterval,
            });
            packet++;
          }
          index++;
        }
      };
      feed();
      timer = setInterval(feed, 100);
      let start = performance.now();
      let chunks = [];
      for await (let { data } of recording) {
        context.diagnostic('fragment ' + chunks.length + ' at ' + Math.round(performance.now() - start) + ' ms, bytes ' + data.length);
        chunks.push(data);
        if (chunks.length === 3) {
          if (includeAudio === false) {
            break;
          }
          // HAP cancels before calling closeRecordingStream. No further
          // fragment may escape, even if FFmpeg has already buffered it.
          hub.abort();
        }
        assert.ok(chunks.length <= 3);
      }
      assert.equal(chunks.length, 3);
      assert.equal(streamer.isBuffering(), true);
      // The visual sample entry must describe the 160x90 source, even though
      // the delegate received a 1600x1200 selection. Skip the ftyp brands.
      let avc = chunks[0].indexOf('avc1', chunks[0].readUInt32BE(0));
      assert.ok(avc >= 0);
      assert.deepEqual([chunks[0].readUInt16BE(avc + 28), chunks[0].readUInt16BE(avc + 30)], [160, 90]);
      assert.equal(chunks[0].includes(Buffer.from('mp4a')), includeAudio);
      for (let fragment of chunks.slice(1)) {
        assert.equal(fragment.toString('ascii', 4, 8), 'moof');
        assert.equal(fragment.toString('ascii', fragment.readUInt32BE(0) + 4, fragment.readUInt32BE(0) + 8), 'mdat');
      }
      let decoded = spawnSync(binary, ['-v', 'error', '-xerror', '-i', 'pipe:0', '-f', 'null', '-'], {
        input: Buffer.concat(chunks),
        timeout: 5000,
      });
      assert.equal(decoded.status, 0, decoded.stderr?.toString());
    },
  );
}

for (let [Transport, sourceAudio] of [
  [WebRTC, 'opus'],
]) {
  for (let state of [{ streaming_enabled: false }, { online: false }]) {
    test(
      Transport.name + ' fallback reaches HomeKit SRTP video and audio: ' + JSON.stringify(state),
      { skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false, timeout: 12000 },
      async (context) => {
        let transport = new Transport({ uuid: 'fallback-fixture' });
        let open = context.mock.method(transport, 'open', async () => {
          throw new Error('Unavailable camera must not connect');
        });
        let streamer = new Streamer(
          'fallback-wire-' + JSON.stringify(state),
          { online: true, streaming_enabled: true, audio_enabled: true, ...state },
          { webrtc: transport },
        );
        let manager = new FFmpeg(binary);
        let handle = undefined;
        context.mock.method(manager, 'start', (settings) => {
          handle = FFmpeg.prototype.start.call(manager, settings);
          return handle;
        });
        let video = new Set();
        let audio = new Set();
        let receiverPort = await UDPPorts.allocate();
        let decoder = spawn(binary, [
          '-hide_banner',
          '-loglevel',
          'error',
          '-protocol_whitelist',
          'pipe,udp,rtp,crypto',
          '-analyzeduration',
          '200000',
          '-probesize',
          '32768',
          '-f',
          'sdp',
          '-i',
          'pipe:0',
          '-an',
          '-frames:v',
          '3',
          '-vf',
          'scale=16:16',
          '-pix_fmt',
          'gray',
          '-f',
          'rawvideo',
          'pipe:1',
        ]);
        let decodedBytes = 0;
        let decoderErrors = '';
        let decoded = once(decoder, 'close');
        decoder.stdout.on('data', (data) => {
          decodedBytes += data.length;
        });
        decoder.stderr.on('data', (data) => {
          decoderErrors = (decoderErrors + data.toString()).slice(-32768);
        });
        decoder.stdin.end(
          [
            'v=0',
            'o=- 0 0 IN IP4 127.0.0.1',
            's=Fallback test',
            'c=IN IP4 127.0.0.1',
            't=0 0',
            'm=video ' + receiverPort + ' RTP/SAVP 99',
            'a=rtpmap:99 H264/90000',
            'a=fmtp:99 packetization-mode=1',
            'a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:' + Buffer.alloc(30, 1).toString('base64'),
            '',
          ].join('\r\n'),
        );
        let sinks = [dgram.createSocket('udp4'), dgram.createSocket('udp4')];
        context.after(async () => {
          await streamer.stopEverything();
          await manager.shutdown();
          decoder.kill('SIGKILL');
          await decoded;
          UDPPorts.release(receiverPort);
          for (let socket of sinks) {
            socket.close();
          }
        });
        for (let [index, socket] of sinks.entries()) {
          socket.bind(0, '127.0.0.1');
          await once(socket, 'listening');
          socket.on('message', (packet) => {
            if (packet.length >= 12 && packet[0] >> 6 === 2 && (packet[1] & 0x7f) === (index === 0 ? 99 : 110)) {
              (index === 0 ? video : audio).add(packet.readUInt32BE(4));
              if (index === 0 && decoder.exitCode === null) {
                socket.send(packet, receiverPort, '127.0.0.1');
              }
            }
          });
        }
        let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'fallback', options: { includeAudio: true } });
        output.start(manager, {
          video: { payloadType: 99, mtu: 1378 },
          audio: { codec: 'aac-eld', sampleRate: 16000, bitRate: 24, channels: 1, payloadType: 110, packetTime: 20 },
          sourceAudio,
          target: {
            address: '127.0.0.1',
            videoPort: sinks[0].address().port,
            audioPort: sinks[1].address().port,
            videoSSRC: 1,
            audioSSRC: 2,
            videoSuite: 'AES_CM_128_HMAC_SHA1_80',
            audioSuite: 'AES_CM_128_HMAC_SHA1_80',
            videoSRTP: Buffer.alloc(30, 1),
            audioSRTP: Buffer.alloc(30, 2),
          },
        });
        let deadline = performance.now() + 5000;
        while ((decodedBytes < 768 || audio.size < 3) && handle.active === true && performance.now() < deadline) {
          await delay(20);
        }
        assert.equal(open.mock.callCount(), 0);
        assert.ok(video.size >= 3, 'No playable fallback video: ' + handle.diagnosticLines.join('\n'));
        assert.ok(audio.size >= 3, 'No fallback audio: ' + handle.diagnosticLines.join('\n'));
        assert.equal(decodedBytes, 768, 'Fallback video did not decrypt and decode: ' + decoderErrors);
      },
    );
  }
}

test(
  'HKSV recording keeps the initial native canvas across larger and smaller source pictures',
  { skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false },
  (context) => {
    let sources = [
      [320, 180],
      [640, 360],
      [160, 120],
    ].map(([width, height]) => {
      let source = spawnSync(
        binary,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=white:size=' + width + 'x' + height + ':rate=15',
          '-frames:v',
          '6',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-x264-params',
          'repeat-headers=1:keyint=6:scenecut=0',
          '-f',
          'h264',
          'pipe:1',
        ],
        { timeout: 10000, maxBuffer: 1024 * 1024 },
      );
      assert.equal(source.status, 0, source.stderr?.toString());
      return source.stdout;
    });
    let manager = new FFmpeg(binary);
    let args = undefined;
    context.mock.method(manager, 'start', (settings) => {
      args = settings.args;
      return { finished: Promise.resolve() };
    });
    manager.startRecording({
      id: 'resolution-change',
      input: { leadSeconds: 10, attach() {} },
      includeAudio: false,
      sourceVideo: { width: 320, height: 180 },
      video: { profile: 'baseline', level: '3.1', width: 1280, height: 720, fps: 15, iFrameInterval: 4000, bitRate: 200 },
    });
    // Keep the production output arguments; substitute a deterministic elementary-stream input for NUT.
    let encoded = spawnSync(
      binary,
      ['-hide_banner', '-loglevel', 'error', '-f', 'h264', '-r', '15', '-i', 'pipe:0', ...args.slice(args.indexOf('-i') + 2)],
      { input: Buffer.concat(sources), timeout: 10000, maxBuffer: 4 * 1024 * 1024 },
    );
    assert.equal(encoded.status, 0, encoded.stderr?.toString());
    let decoded = spawnSync(
      binary,
      [
        '-hide_banner',
        '-loglevel',
        'info',
        '-i',
        'pipe:0',
        '-vf',
        'showinfo',
        '-pix_fmt',
        'gray',
        '-fps_mode',
        'passthrough',
        '-f',
        'rawvideo',
        'pipe:1',
      ],
      { input: encoded.stdout, timeout: 10000, maxBuffer: 4 * 1024 * 1024 },
    );
    assert.equal(decoded.status, 0, decoded.stderr?.toString());
    let dimensions = [...decoded.stderr.toString().matchAll(/ s:(\d+x\d+)/g)].map((match) => match[1]);
    assert.equal(dimensions.length, 18);
    assert.deepEqual([...new Set(dimensions)], ['320x180']);
    assert.equal(decoded.stdout.length, 18 * 320 * 180);
    // The larger picture scales down. The smaller picture stays centred at 160x120.
    let first = decoded.stdout.subarray(0, 320 * 180);
    let last = decoded.stdout.subarray(-320 * 180);
    assert.ok(first[90 * 320 + 4] > 220);
    assert.ok(decoded.stdout[8 * 320 * 180 + 90 * 320 + 4] > 220);
    assert.ok(last[90 * 320 + 4] < 24);
    assert.ok(last[90 * 320 + 70] < 24);
    assert.ok(last[90 * 320 + 90] > 220);
    assert.ok(last[90 * 320 + 160] > 220);
    assert.ok(last[90 * 320 + 315] < 24);
  },
);

for (let [boundary, expected] of [
  [359998, 360002],
  [359999, 359999],
  [360000, 360000],
  [360001, 360001],
]) {
  test(
    'HKSV timed keyframe tolerates one clock tick at boundary ' + boundary,
    { skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false },
    (context) => {
      let manager = new FFmpeg(binary);
      let args = undefined;
      context.mock.method(manager, 'start', (settings) => {
        args = settings.args;
        return { finished: Promise.resolve() };
      });
      manager.startRecording({
        id: 'keyframe-boundary',
        input: { leadSeconds: 10, attach() {} },
        includeAudio: false,
        video: {
          profile: 'baseline',
          level: '3.1',
          width: 64,
          height: 64,
          fps: 30,
          iFrameInterval: 4000,
          bitRate: 200,
        },
      });
      let output = args.slice(args.indexOf('-i') + 2);
      let filter = output.indexOf('-filter:v') + 1;
      output[filter] = 'settb=1/90000,setpts=if(eq(N\\,0)\\,0\\,if(eq(N\\,1)\\,' + boundary + '\\,360002)),' + output[filter];
      let encoded = spawnSync(
        binary,
        ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:size=64x64:rate=15', '-frames:v', '3', ...output],
        { timeout: 10000, maxBuffer: 1024 * 1024 },
      );
      assert.equal(encoded.status, 0, encoded.stderr?.toString());
      let decoded = spawnSync(
        binary,
        [
          '-hide_banner',
          '-loglevel',
          'info',
          '-skip_frame',
          'nokey',
          '-i',
          'pipe:0',
          '-vf',
          'showinfo',
          '-fps_mode',
          'passthrough',
          '-f',
          'null',
          '-',
        ],
        { input: encoded.stdout, timeout: 10000, maxBuffer: 1024 * 1024 },
      );
      assert.equal(decoded.status, 0, decoded.stderr?.toString());
      let times = [...decoded.stderr.toString().matchAll(/pts:\s*(\d+).*iskey:1/g)].map((match) => Number(match[1]));
      // The two-tick-early case must wait for the next available frame (360002).
      assert.deepEqual(times, [0, expected]);
    },
  );
}

for (let scenario of [
  { name: '15 to 30 to 15 fps', rates: [15, 30, 15], cycles: 1, sampleRate: 48000, audioOffset: 0, speed: 4 },
  {
    name: '187 second WebRTC Opus 17 to 19 fps',
    rates: [17, 19, 18],
    cycles: 14,
    sampleRate: 48000,
    audioOffset: 40,
    speed: 8,
    audioCodec: 'opus',
  },
  {
    name: 'Opus through Streamer pre-roll and paced output',
    rates: [17, 19, 18],
    cycles: 3,
    sampleRate: 48000,
    audioOffset: 40,
    speed: 8,
    audioCodec: 'opus',
    throughStreamer: true,
  },
  { name: '80 second real-time 17 to 19 fps', rates: [17, 19, 18], cycles: 6, sampleRate: 48000, audioOffset: 160, speed: 1 },
  { name: 'comparison current', rates: [17, 19, 18], cycles: 14, sampleRate: 48000, audioOffset: 160, speed: 16, mode: 'current' },
  {
    name: 'comparison filtered passthrough',
    rates: [17, 19, 18],
    cycles: 14,
    sampleRate: 48000,
    audioOffset: 160,
    speed: 16,
    mode: 'filtered',
  },
  {
    name: 'comparison source passthrough',
    rates: [17, 19, 18],
    cycles: 14,
    sampleRate: 48000,
    audioOffset: 160,
    speed: 16,
    mode: 'source',
  },
  {
    name: 'comparison long source passthrough precise timed keys',
    rates: [17, 19, 18],
    cycles: 51,
    sampleRate: 48000,
    audioOffset: 160,
    speed: 16,
    mode: 'precise',
  },
  { name: 'comparison 48k current', rates: [15, 10, 15], cycles: 10, sampleRate: 48000, audioOffset: 10, speed: 16, mode: 'current' },
  {
    name: 'comparison 48k precise passthrough',
    rates: [15, 10, 15],
    cycles: 10,
    sampleRate: 48000,
    audioOffset: 10,
    speed: 16,
    mode: 'precise',
  },
  { name: '681 second 17 to 19 fps', rates: [17, 19, 18], cycles: 51, sampleRate: 48000, audioOffset: 160, speed: 16 },
]) {
  test(
    'HKSV recording preserves repeated flash/tone markers across ' + scenario.name + ' input',
    { skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false, timeout: 120000 },
    async (context) => {
      let audioCodec = 'opus';
      let source = videoFrames({ markerFrame: 15 });
      let markerTimes = [];
      let duration = 0;
      let events = [];
      // Repeat complete IDR-led segments with a flash at frame 15. Marker spacing
      // changes with source fps, independently of recording frame-rate conversion.
      for (let cycle = 0; cycle < scenario.cycles; cycle++) {
        for (let fps of scenario.rates) {
          markerTimes.push(duration + 15 / fps);
          for (let [index, data] of source.entries()) {
            events.push({ type: 'video', data, timestamp: (duration + index / fps) * 1000 });
          }
          duration += source.length / fps;
        }
      }
      let encoded = spawnSync(
        binary,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'aevalsrc=0.125*sin(2*PI*440*t)*(' +
            markerTimes
              .slice(0, scenario.rates.length)
              .map((time) => 'between(mod(t\\,' + duration / scenario.cycles + ')\\,' + time + '\\,' + (time + 0.2) + ')')
              .join('+') +
            '):s=' +
            scenario.sampleRate,
          '-t',
          String(duration),
          '-c:a',
          'libopus',
          '-frame_duration', '20',
          '-b:a',
          '64k',
          '-ac',
          '1',
          '-f',
          'opus',
          'pipe:1',
        ],
        { timeout: 10000, maxBuffer: 16 * 1024 * 1024 },
      );
      assert.equal(encoded.status, 0, encoded.stderr?.toString());
      let audio = [];
      let sourcePriming = 1024;
      // Ogg lacing preserves complete Opus packets, including packets split
      // across pages. RTP has no Ogg pre-skip field, so retain that known
      // source-encoder delay when checking the decoded content markers.
      let parts = [];
      for (let offset = 0; offset < encoded.stdout.length;) {
        let data = encoded.stdout;
        assert.equal(data.toString('ascii', offset, offset + 4), 'OggS');
        let segments = data[offset + 26];
        let payload = offset + 27 + segments;
        for (let index = 0; index < segments; index++) {
          let size = data[offset + 27 + index];
          parts.push(data.subarray(payload, payload + size));
          payload += size;
          if (size < 255) {
            let packet = Buffer.concat(parts);
            parts = [];
            if (packet.toString('ascii', 0, 8) === 'OpusHead') {
              sourcePriming = packet.readUInt16LE(10);
            } else if (packet.toString('ascii', 0, 8) !== 'OpusTags') {
              audio.push(packet);
            }
          }
        }
        offset = payload;
      }
      assert.equal(parts.length, 0, 'Incomplete generated Opus packet');
      for (let [index, data] of audio.entries()) {
        events.push({
          type: 'audio',
          data,
          timestamp: index * 20 + scenario.audioOffset,
        });
      }
      events.sort((left, right) => left.timestamp - right.timestamp);
      let output = undefined;
      let recording = undefined;
      let controller = new AbortController();
      let streamer = undefined;
      let transport = undefined;
      // Keep the harness deadlines on real time during accelerated playback.
      let realNow = performance.now.bind(performance);
      let sourceNow = 4000;
      let epoch = 1700000000000;
      let writes = { audio: 0, video: 0 };
      let deliver = (event) =>
        transport.emitMedia({
          type: event.type,
          codec: event.type === 'video' ? 'h264' : audioCodec,
          keyFrame: event.type === 'video' && H264.getNALUnits(event.data).some((nal) => nal.type === 5),
          data: event.data,
          timestamp: epoch + event.timestamp,
        });
      if (scenario.throughStreamer === true) {
        // Advance one shared test clock with source delivery. The production
        // scheduler still owns prebuffer replay, live pacing.
        context.mock.method(Date, 'now', () => epoch + sourceNow);
        context.mock.method(performance, 'now', () => sourceNow);
        transport = new WebRTC();
        Object.assign(transport.audio, { codec: audioCodec, sampleRate: scenario.sampleRate, channels: 1 });
        transport.open = async () => transport.setState(WebRTC.STATE.READY);
        transport.close = async () => transport.setState(WebRTC.STATE.CLOSED);
        streamer = new Streamer(
          'opus-recording-markers',
          { online: true, streaming_enabled: true, audio_enabled: true },
          { webrtc: transport },
        );
        context.after(() => streamer.stopEverything());
        let prepare = MediaMuxer.prototype.prepare;
        context.mock.method(MediaMuxer.prototype, 'prepare', function (...args) {
          output = this;
          return prepare.apply(this, args);
        });
        for (let type of ['audio', 'video']) {
          let method = type === 'audio' ? 'writeAudio' : 'writeVideo';
          let write = MediaMuxer.prototype[method];
          context.mock.method(MediaMuxer.prototype, method, function (...args) {
            let result = write.apply(this, args);
            writes[type]++;
            return result;
          });
        }
        await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
        for (let event of events.filter((event) => event.timestamp < 4000)) {
          deliver(event);
        }
        recording = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, {
          sessionID: 'opus-markers',
          options: { includeAudio: true, signal: controller.signal },
        });
      } else {
        output = new MediaMuxer({ audio: { codec: audioCodec, sampleRate: scenario.sampleRate, channels: 1 } });
        await output.prepare();
      }
      context.after(() => output.close());
      let manager = new FFmpeg(binary);
      if (scenario.mode !== undefined) {
        // Change only the recording video arguments for this comparison; audio
        // and the production command builder remain identical across variants.
        let start = manager.start.bind(manager);
        context.mock.method(manager, 'start', (settings) => {
          let args = [...settings.args];
          // Retain explicit controls for the former CFR path and imprecise VFR.
          if (scenario.mode !== 'precise') {
            for (let option of ['-force_key_frames:v', '-enc_time_base:v']) {
              args.splice(args.indexOf(option), 2);
            }
          }
          if (scenario.mode === 'current' || scenario.mode === 'filtered') {
            let filterIndex = args.indexOf('-filter:v') + 1;
            args[filterIndex] = 'fps=fps=30,' + args[filterIndex];
          }
          if (scenario.mode === 'current') {
            args[args.indexOf('-fps_mode') + 1] = 'cfr';
          }
          return start({ ...settings, args });
        });
      }
      let settings = {
        id: 'fps-transition',
        input: output,
        sourceAudio: audioCodec,
        video: {
          profile: 'baseline',
          level: '3.1',
          width: 160,
          height: 90,
          fps: 30,
          iFrameInterval: 4000,
          bitRate: 200,
        },
      };
      let handle = undefined;
      if (recording !== undefined) {
        let startRecording = manager.startRecording.bind(manager);
        context.mock.method(manager, 'startRecording', (requirements) => {
          handle = startRecording(requirements);
          return handle;
        });
        recording.start(manager, settings);
      } else {
        handle = manager.startRecording(settings);
      }
      context.after(() => handle.stop('SIGKILL'));
      let chunks = [];
      let reading = (async () => {
        for await (let fragment of recording === undefined ? manager.fragments(handle) : recording.fragments()) {
          chunks.push(fragment);
        }
      })();
      let deadline = realNow() + 5000;
      while (output.blocked('video') === true && handle.active === true && realNow() < deadline) {
        await delay(5);
      }
      assert.equal(output.blocked('video'), false, handle.diagnosticLines.join('\n'));
      let started = realNow();
      let deliveryDeadline = started + (duration * 1000) / scenario.speed + 10000;
      for (let event of events) {
        if (scenario.throughStreamer === true && event.timestamp < 4000) {
          continue;
        }
        let due = started + (event.timestamp - (scenario.throughStreamer === true ? 4000 : 0)) / scenario.speed;
        if (due > realNow()) {
          await delay(Math.max(0, due - realNow()));
        }
        while (output.blocked(event.type) === true && handle.active === true && realNow() < deliveryDeadline) {
          await delay(5);
        }
        assert.equal(handle.active, true, handle.diagnosticLines.join('\n'));
        if (scenario.throughStreamer === true) {
          sourceNow = event.timestamp;
          deliver(event);
        } else if (event.type === 'video') {
          output.writeVideo(event.data, event.timestamp);
        } else {
          output.writeAudio({ data: event.data, samples: WebRTC.opusPacketSamples(event.data) }, event.timestamp);
        }
      }
      if (scenario.throughStreamer === true) {
        sourceNow += 1000;
        let expectedVideo = events.filter((event) => event.type === 'video').length;
        let expectedAudio = events.length - expectedVideo;
        while ((writes.video < expectedVideo || writes.audio < expectedAudio) && realNow() < deliveryDeadline) {
          await delay(5);
          // Streamer may yield mid-batch. Its next deadline still uses the mocked source clock.
          sourceNow += 5;
        }
        assert.deepEqual(writes, { audio: expectedAudio, video: expectedVideo }, 'Streamer lost retained or paced media');
      }
      while (output.queuedBytes() > 0 && realNow() < deliveryDeadline) {
        await delay(5);
      }
      if (scenario.throughStreamer === true) {
        // Exercise normal HomeKit cancellation, retaining only complete
        // fragments already delivered before the encoder is killed.
        await delay(100);
        controller.abort();
        await recording.stop();
      } else {
        await output.close();
      }
      let result = await handle.finished;
      await reading;
      if (scenario.throughStreamer === true) {
        assert.equal(result.expected, true);
      } else {
        assert.equal(result.code, 0, handle.diagnosticLines.join('\n'));
      }
      let decoded = spawnSync(
        binary,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          'pipe:0',
          '-map',
          '0:a:0',
          '-ar',
          '16000',
          '-ac',
          '1',
          '-f',
          's16le',
          'pipe:1',
          '-map',
          '0:v:0',
          '-f',
          'framecrc',
          '-fps_mode:v',
          'passthrough',
          '-enc_time_base:v',
          '1:90000',
          'pipe:3',
          '-map',
          '0:v:0',
          '-vf',
          'scale=1:1,format=gray',
          '-f',
          'rawvideo',
          '-fps_mode:v',
          'passthrough',
          '-enc_time_base:v',
          '1:90000',
          'pipe:4',
          '-map',
          '0:a:0',
          '-f',
          'framecrc',
          'pipe:5',
        ],
        {
          input: Buffer.concat(chunks),
          stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
          timeout: 30000,
          maxBuffer: 64 * 1024 * 1024,
        },
      );
      assert.equal(decoded.status, 0, decoded.stderr?.toString());
      let videoCRC = decoded.output[3].toString();
      let videoBase = /^#tb 0: (\d+)\/(\d+)$/m.exec(videoCRC);
      let videoPTS = videoCRC
        .split('\n')
        .filter((line) => line.startsWith('0,') === true)
        .map((line) => (Number(line.split(',')[2]) * Number(videoBase[1])) / Number(videoBase[2]));
      let variableRate = scenario.mode !== 'current' && scenario.mode !== 'filtered';
      // Edit-list-free output carries libfdk_aac priming in the common startup
      // clock. The first video sample stays anchored at zero and is extended.
      let videoClockShift = 2048 / 16000;
      if (scenario.throughStreamer === true) {
        // HKSV keeps completed fragments and intentionally omits the tail.
        assert.ok(
          duration - videoPTS.at(-1) < settings.video.iFrameInterval / 1000 + 1,
          'Recording lost more than its incomplete final fragment',
        );
        markerTimes = markerTimes.filter((time) => time + 0.2 + videoClockShift < videoPTS.at(-1));
      } else {
        assert.ok(Math.abs(videoPTS.at(-1) - videoClockShift - duration) < 0.15, 'Recording lost video presentation duration');
      }
      if (variableRate === true) {
        if (scenario.throughStreamer !== true) {
          assert.equal(
            videoPTS.length,
            source.length * scenario.rates.length * scenario.cycles,
            'Passthrough changed the source frame count',
          );
        }
      } else {
        assert.ok(videoPTS.length >= Math.floor(duration * 30) - 3, 'Recording lost video duration across a rate transition');
      }
      for (let index = 1; index < videoPTS.length; index++) {
        assert.ok(videoPTS[index] > videoPTS[index - 1], 'Video presentation timestamps did not advance');
        if (variableRate === false) {
          assert.ok(
            Math.abs(videoPTS[index] - videoPTS[index - 1] - (index === 1 ? videoClockShift : 0) - 1 / 30) < 0.00002,
            'Recording is not continuous 30 fps',
          );
        }
      }
      if (scenario.mode === 'precise' || scenario.mode === undefined) {
        let sourceVideo = events.filter((event) => event.type === 'video');
        for (let [index, frame] of sourceVideo.slice(0, videoPTS.length).entries()) {
          assert.ok(
            Math.abs(videoPTS[index] - frame.timestamp / 1000 - (index === 0 ? 0 : videoClockShift)) <= 2 / 90000,
            'Passthrough changed a source presentation timestamp',
          );
        }
      }
      if (scenario.mode !== 'source') {
        let keyframes = spawnSync(
          binary,
          [
            '-hide_banner',
            '-loglevel',
            'info',
            '-i',
            'pipe:0',
            '-map',
            '0:v:0',
            '-vf',
            'select=eq(key\\,1),showinfo',
            '-fps_mode',
            'passthrough',
            '-f',
            'null',
            '-',
          ],
          { input: Buffer.concat(chunks), timeout: 30000, maxBuffer: 4 * 1024 * 1024 },
        );
        assert.equal(keyframes.status, 0, keyframes.stderr?.toString());
        let times = [...keyframes.stderr.toString().matchAll(/pts_time:([\d.]+).*iskey:1/g)].map((match) => Number(match[1]));
        assert.ok(times.length > 1, 'No encoded keyframe intervals available');
        let maxKeyframeGap = Math.max(...times.slice(1).map((time, index) => time - times[index]));
        context.diagnostic('Video frames=' + videoPTS.length + '; maximum keyframe gap=' + maxKeyframeGap.toFixed(6) + 's');
        if (scenario.mode === 'precise' || scenario.mode === undefined) {
          let interval = settings.video.iFrameInterval / 1000;
          assert.ok(
            times[1] - times[0] <= interval + videoClockShift + 1 / 17 + 0.001,
            'Startup keyframe interval exceeded priming allowance',
          );
          let laterGaps = times.slice(2).map((time, index) => time - times[index + 1]);
          assert.ok(
            Math.max(0, ...laterGaps) <= interval + 1 / 17 + 0.001,
            'Timed keyframes exceeded the requested interval by more than one source frame',
          );
        }
      }
      // The software encoder can soften a white marker to uniform mid-grey.
      // Detect its transition from black rather than treating that as a new flash.
      assert.equal(decoded.output[4].length, videoPTS.length, 'Marker pixels and presentation timestamps have different frame counts');
      let flashes = [];
      for (let index = 0; index < decoded.output[4].length; index++) {
        if (decoded.output[4][index] > 128 && (index === 0 || decoded.output[4][index - 1] <= 128)) {
          flashes.push(videoPTS[index]);
        }
      }
      let audioCRC = decoded.output[5].toString();
      let audioBase = /^#tb 0: (\d+)\/(\d+)$/m.exec(audioCRC);
      let audioFrames = audioCRC
        .split('\n')
        .filter((line) => line.startsWith('0,') === true)
        .map((line) => line.split(',').map(Number));
      assert.ok(audioFrames.length > 0, 'Recording has no decoded audio timestamps');
      // PCM sample positions locate tones only if the decoded audio clock is
      // continuous. Check every frame so timestamp gaps cannot hide behind PCM.
      for (let index = 1; index < audioFrames.length; index++) {
        assert.equal(
          audioFrames[index][2],
          audioFrames[index - 1][2] + audioFrames[index - 1][3],
          'Decoded audio timestamp gap or overlap',
        );
      }
      let audioTimeBase = Number(audioBase[1]) / Number(audioBase[2]);
      let audioStart = audioFrames[0][2] * audioTimeBase;
      let audioDuration = (audioFrames.at(-1)[2] + audioFrames.at(-1)[3] - audioFrames[0][2]) * audioTimeBase;
      assert.ok(
        Math.abs(audioDuration - decoded.stdout.length / 32000) < 1 / 16000,
        'Decoded audio clock differs from its sample duration',
      );
      let tones = [];
      for (let offset = 0; offset + 2 <= decoded.stdout.length; offset += 2) {
        let time = audioStart + offset / 32000;
        if (Math.abs(decoded.stdout.readInt16LE(offset)) > 1000 && (tones.length === 0 || time - tones.at(-1) > 0.5)) {
          tones.push(time);
        }
      }
      assert.equal(flashes.length, markerTimes.length, 'Missing a video marker before, during or after the transitions');
      assert.equal(tones.length, markerTimes.length, 'Missing an audio marker before, during or after the transitions');
      let offsets = tones.map((time, index) => time - flashes[index]);
      let timingTolerance = scenario.mode === 'source' ? 1 / Math.min(...scenario.rates) : 1 / 30;
      for (let [index, offset] of offsets.entries()) {
        assert.ok(
          Math.abs(flashes[index] - markerTimes[index] - videoClockShift) <= timingTolerance,
          'Video marker moved at a rate transition',
        );
        // Source encoder priming is content delay, separate from MP4 startup timing.
        assert.ok(
          Math.abs(offset - scenario.audioOffset / 1000 - sourcePriming / scenario.sampleRate) < timingTolerance,
          'A/V alignment changed: ' + offsets.join(', '),
        );
      }
      assert.ok(Math.max(...offsets) - Math.min(...offsets) < timingTolerance, 'A/V offset accumulated across rate transitions');
      context.diagnostic(
        'Duration=' +
          duration.toFixed(3) +
          's; markers=' +
          offsets.length +
          '; first/last offset=' +
          offsets[0].toFixed(6) +
          '/' +
          offsets.at(-1).toFixed(6) +
          's; offset range=' +
          (Math.max(...offsets) - Math.min(...offsets)).toFixed(6) +
          's',
      );
    },
  );
}

function videoFrames({ markerFrame, size = '160x90' } = {}) {
  let input = markerFrame !== undefined
    ? 'color=c=black:size=' + size + ':rate=30,drawbox=color=white:t=fill:enable=gte(n\\,' + markerFrame + ')'
    : 'testsrc2=size=' + size + ':rate=30';
  let cached = videoByInput.get(input);
  if (cached !== undefined) {
    return cached;
  }
  let encoded = spawnSync(
    binary,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      input,
      '-frames:v',
      '80',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-tune',
      'zerolatency',
      '-x264-params',
      'aud=1:repeat-headers=1:keyint=30:scenecut=0:bframes=0',
      '-f',
      'h264',
      'pipe:1',
    ],
    { timeout: 10000, maxBuffer: 8 * 1024 * 1024 },
  );
  assert.equal(encoded.status, 0, encoded.stderr?.toString());
  let units = [];
  let parts = [];
  for (let nal of H264.getNALUnits(encoded.stdout)) {
    if (nal.type === 9 && parts.length > 0) {
      units.push(Buffer.concat(parts));
      parts = [];
    }
    parts.push(H264.NALUS.START_CODE, nal.data);
  }
  if (parts.length > 0) {
    units.push(Buffer.concat(parts));
  }
  assert.equal(units.length, 80);
  videoByInput.set(input, units);
  return units;
}

let reorderedVideo = undefined;
let reorderedMarkerVideo = new Map();
function bFrameVideo(markers = false, markerFrame = 60) {
  let cached = markers === true ? reorderedMarkerVideo.get(markerFrame) : reorderedVideo;
  if (cached !== undefined) {
    return cached;
  }
  // Tee one encoder run to payload bytes and packet PTS, so fixtures have real
  // reference/B/B dependencies and cannot accidentally assign decode time as PTS.
  let encoded = spawnSync(
    binary,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      markers === true
        ? 'color=c=black:size=160x90:rate=15,drawbox=color=white:t=fill:enable=gte(n\\,' + markerFrame + ')'
        : 'testsrc2=size=160x90:rate=15',
      '-frames:v',
      '90',
      '-map',
      '0:v:0',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-x264-params',
      'aud=1:repeat-headers=1:keyint=30:scenecut=0:bframes=2:b-adapt=0:b-pyramid=none',
      '-f',
      'tee',
      '[f=h264]pipe:1|[f=framecrc]pipe:3',
    ],
    { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], timeout: 10000, maxBuffer: 8 * 1024 * 1024 },
  );
  assert.equal(encoded.status, 0, encoded.stderr?.toString());
  let times = encoded.output[3]
    .toString()
    .split('\n')
    .filter((line) => /^0,/.test(line) === true)
    .map((line) => (Number(line.split(',')[2]) * 1000) / 15);
  let units = [];
  let parts = [];
  for (let nal of H264.getNALUnits(encoded.stdout)) {
    if (nal.type === 9 && parts.length > 0) {
      units.push(Buffer.concat(parts));
      parts = [];
    }
    parts.push(H264.NALUS.START_CODE, nal.data);
  }
  if (parts.length > 0) {
    units.push(Buffer.concat(parts));
  }
  assert.equal(units.length, 90);
  assert.equal(times.length, units.length);
  assert.equal(
    times.some((time, index) => index > 0 && time < times[index - 1]),
    true,
  );
  let result = { units, times };
  if (markers === true) {
    reorderedMarkerVideo.set(markerFrame, result);
  } else {
    reorderedVideo = result;
  }
  return result;
}

for (let [sourceAudio, videoDelay, variableRate = false, transcode = false, address = '127.0.0.1', fps = 30, reordered = false] of [
  ['opus', 0],
  ['opus', 0, false, true, '::1', 15],
  ['opus', 800],
  ['opus', 3000],
  ['opus', 4000],
  ['opus', 0, true],
  ['opus', 0, false, true],
  ['opus', 0, true, true],
  ['opus', 3000, false, true],
]) {
  test(
    'HomeKit live AAC-ELD and talkback: ' + sourceAudio + ', video delay=' + videoDelay + ' ms, variable rate=' + variableRate +
      (reordered === true ? ', reordered H264' : '') +
      (transcode === true ? ', H264 transcoding' : '') + (address === '::1' ? ', IPv6' : ''),
    { skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false, timeout: 15000 },
    async (context) => {
      let timestamps = [];
      let firstPacket = undefined;
      let videoTimestamps = new Set();
      let talkback = new PassThrough();
      let talkbackBytes = 0;
      talkback.on('data', (data) => {
        talkbackBytes += data.length;
      });
      let family = address === '::1' ? 'udp6' : 'udp4';
      let talkbackPort = await UDPPorts.allocate(family, 2);
      context.after(() => UDPPorts.release(talkbackPort, 2));
      let videoSink = dgram.createSocket(family);
      let audioSink = dgram.createSocket(family);
      for (let socket of [videoSink, audioSink]) {
        socket.bind(0, address);
        await once(socket, 'listening');
        context.after(() => socket.close());
      }

      // SRTP leaves the RTP header readable. Inspect actual wire timestamps
      // without retaining payloads or needing HomeKit's decryption machinery.
      videoSink.on('message', (packet) => {
        if (packet.length >= 12 && packet[0] >> 6 === 2 && (packet[1] & 0x7f) === 99) {
          firstPacket ??= performance.now();
          videoTimestamps.add(packet.readUInt32BE(4));
        }
      });
      audioSink.on('message', (packet) => {
        if (packet.length >= 12 && packet[0] >> 6 === 2 && (packet[1] & 0x7f) === 110) {
          // Loop the encrypted audio back as a synthetic HomeKit microphone.
          audioSink.send(packet, talkbackPort, address);
          // An encoded block can span packets at HomeKit's small audio MTU.
          let timestamp = packet.readUInt32BE(4);
          if (timestamp !== timestamps.at(-1)) {
            timestamps.push(timestamp);
          }
        }
      });

      let video = reordered === true ? bFrameVideo().units : videoFrames();
      let output = new MediaMuxer({
        audio: { codec: sourceAudio, sampleRate: 48000, channels: 2 },
        audioControl: true,
        family,
      });
      context.after(() => output.close());
      await output.prepare();
      let manager = new FFmpeg(binary);
      if (hardwareH264 === true && transcode === true) {
        assert.equal(manager.supportsHardwareEncoder('h264'), true);
      }
      let warnings = '';
      let submitted = new Set();
      let reported = [];
      let [handle, returnAudio] = manager.startLive({
        onVideoProgress: (frames, pts) => reported.push(pts),
        onStderr(data) {
          warnings += data.toString();
        },
        id: 'homekit-audio-test',
        hardware: hardwareH264,
        input: output,
        ports: { ...output.ports, talkback: talkbackPort },
        talkback,
        sourceAudio,
        transcode,
        video: { width: 320, height: 240, fps, payloadType: 99, mtu: 1378, profile: 'baseline', level: '3.1', bitRate: 500 },
        audio: { codec: 'aac-eld', sampleRate: 16000, bitRate: 24, channels: 1, payloadType: 110, packetTime: 20 },
        target: {
          address,
          videoPort: videoSink.address().port,
          audioPort: audioSink.address().port,
          videoSSRC: 1,
          audioSSRC: 2,
          videoSuite: 'AES_CM_128_HMAC_SHA1_80',
          audioSuite: 'AES_CM_128_HMAC_SHA1_80',
          videoSRTP: Buffer.alloc(30, 1),
          audioSRTP: Buffer.alloc(30, 2),
        },
      });
      context.after(async () => {
        handle.stop('SIGKILL');
        returnAudio.stop('SIGKILL');
        await handle.finished;
        await returnAudio.finished;
      });
      let stopped = false;
      let finished = handle.finished.then((result) => {
        stopped = true;
        return result;
      });
      let deadline = performance.now() + 5000;
      while (output.blocked('video') === true && stopped !== true && performance.now() < deadline) {
        await delay(5);
      }
      assert.equal(output.blocked('video'), false, 'FFmpeg input unavailable');

      let videoTimes = reordered === true ? bFrameVideo().times : video.map((_, index) => {
        let timestamp =
          variableRate === true
            ? index < 20
              ? index * 100
              : index < 60
                ? 2000 + (index - 20) * 50
                : 4000 + (index - 60) * 100
            : index * 75;
        // The Watch profile must keep every other frame even when a due frame is 1 ms early.
        if (fps === 15) {
          return index * 1000 / 30 - (index % 4 === 2 ? 1 : 0);
        }
        // Resume copy mid-GOP after a pause while Opus continues.
        if (variableRate === true && transcode === false && index >= 25) {
          timestamp += 3600;
        }
        return videoDelay + timestamp;
      });
      // Schedule B-frames in decode order while sending their original presentation times.
      let events = video.map((data, index) => ({
        type: 'video', data, timestamp: videoTimes[index], due: reordered === true ? index * 1000 / 15 : videoTimes[index],
      }));
      for (let index = 0; index < 300; index++) {
        events.push({
          type: 'audio',
          data: opusSilence,
          timestamp: index * 20,
        });
      }
      events.sort((left, right) => (left.due ?? left.timestamp) - (right.due ?? right.timestamp));
      let started = performance.now();
      for (let event of events) {
        let due = started + (event.due ?? event.timestamp) / 4;
        if (due > performance.now()) {
          await delay(Math.max(1, due - performance.now()));
        }
        assert.equal(stopped, false, 'FFmpeg exited before source completion');
        if (event.type === 'video') {
          output.writeVideo(event.data, event.timestamp);
          submitted.add(output.videoPts);
        } else {
          output.writeAudio({ data: event.data, samples: WebRTC.opusPacketSamples(event.data) }, event.timestamp);
        }
      }
      await output.close();
      let result = await finished;
      assert.ok(reported.length > 0, warnings);
      assert.ok(reported.every((pts) => transcode === true ? submitted.has(pts) : pts === undefined), JSON.stringify(reported));
      await delay(50);
      assert.equal(result.code, 0, handle.diagnosticLines.join('\n'));
      assert.equal(warnings.includes('Timestamps are unset in a packet for stream 0'), false);
      context.diagnostic('First video packet after input start at 4x input speed: ' + Math.round(firstPacket - started) + ' ms');
      let expectedTimes = fps === 15 ? videoTimes.filter((_, index) => index % 2 === 0) : videoTimes;
      assert.equal(videoTimestamps.size, expectedTimes.length, 'Live output must honour the negotiated frame rate');
      let videoClock = [...videoTimestamps];
      // A delayed video track can start without a presentation time. Its
      // first decode time cannot recover the original offset relative to audio.
      for (let index = videoDelay === 0 && transcode === false ? 1 : 2; index < videoClock.length; index++) {
        let expected = Math.round((expectedTimes[index] - expectedTimes[index - 1]) * 90);
        assert.equal((videoClock[index] - videoClock[index - 1]) >>> 0, expected >>> 0);
      }
      assert.equal(timestamps.length > 100, true, 'Too few live audio packets to verify the clock');
      let intervals = new Set(timestamps.slice(1).map((timestamp, index) => (timestamp - timestamps[index]) >>> 0));
      assert.deepEqual([...intervals], [480]);
      deadline = performance.now() + 3000;
      while (talkbackBytes === 0 && returnAudio.active === true && performance.now() < deadline) {
        await delay(10);
      }
      assert.equal(talkbackBytes > 0, true, returnAudio.diagnosticLines.join('\n'));
      assert.equal(returnAudio.active, true, 'Idle talkback must keep waiting for microphone audio');
      await returnAudio.stop('SIGKILL');
      assert.equal(talkback.destroyed, false);
      assert.equal(talkback.writableEnded, false);
    },
  );
}

for (let [rate, codec, audioCodec, audioOffset = 40, lateTrack, reordered = false, audioGap = false] of [
  [4, 'hksv', 'opus', 40, undefined, false, true],
  [4, 'hksv', 'opus', 40, undefined, true],
  [4, 'copy', 'opus', 40, undefined, true],
  [4, 'rawvideo', 'opus', 40, undefined, true],
  [4, 'rawvideo', 'opus'],
  [1, 'rawvideo', 'opus'],
  [4, 'copy', 'opus'],
  [4, 'hksv', 'opus'],
  [4, 'copy', 'opus', -40, 'audio'],
  [4, 'copy', 'opus', 40, 'video'],
  [4, 'hksv', 'opus', -40, 'audio'],
  [4, 'hksv', 'opus', 40, 'video'],
]) {
  test(
    (codec === 'hksv'
      ? 'FFmpeg ' + audioCodec + ' NUT input produces decodable VFR H264/AAC fragmented MP4 at delivery rate ' + rate
      : 'FFmpeg ' +
        codec +
        '/' +
        audioCodec +
        ' preserves ' +
        (reordered === true ? 'reordered' : 'VFR') +
        ' A/V with a ' +
        audioOffset +
        ' ms source offset at delivery rate ' +
        rate) +
      (reordered === true ? ' with B-frames in decode order' : '') +
      (lateTrack === undefined ? '' : ' with late first ' + lateTrack) +
      (audioOffset > 1000 ? ' with source audio offset ' + audioOffset + ' ms' : '') +
      (audioGap === true ? ' with a one-second source audio gap' : ''),
    { skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false, timeout: 20000 },
    async (context) => {
      let video = reordered === true ? bFrameVideo().units : videoFrames();
      let output = new MediaMuxer({ audio: { codec: audioCodec, sampleRate: 48000, channels: 2 } });
      await output.prepare();
      context.after(() => output.close());
      let manager = codec === 'hksv' ? new FFmpeg(binary) : undefined;
      let managed = manager?.startRecording({
        id: 'media-test',
        input: output,
        sourceAudio: audioCodec,
        video: {
          profile: 'baseline',
          level: '3.1',
          width: 160,
          height: 90,
          fps: 30,
          iFrameInterval: 4000,
          bitRate: 200,
        },
      });
      let child =
        managed === undefined
          ? spawn(binary, [
              '-hide_banner',
              '-loglevel',
              'warning',
              '-fflags',
              // Match the production NUT input flags for copied and decoded pictures.
              codec === 'copy' ? '+discardcorrupt+genpts' : '+discardcorrupt+genpts+nofillin',
              '-flags',
              'low_delay',
              '-copyts',
              '-itsoffset', String(-output.leadSeconds), '-f', 'nut',
              '-analyzeduration',
              '500000',
              '-i',
              'pipe:0',
              '-map',
              '0:v:0',
              '-map',
              '0:a:0',
              '-fps_mode:v',
              'passthrough',
              '-c:v',
              codec,
              '-enc_time_base:v',
              '1:90000',
              '-c:a',
              'pcm_s16le',
              '-f',
              'framecrc',
              'pipe:1',
            ])
          : { stdout: managed.stdout, kill: () => managed.stop('SIGKILL') };
      context.after(() => child.kill('SIGKILL'));
      let stdout = '';
      let mp4 = [];
      let stderr = '';
      let stopped = false;
      context.after(() => {
        if (stopped !== true) {
          context.diagnostic('FFmpeg did not finish. stderr=' + stderr.slice(-4000) + ' stdout=' + stdout.slice(-2000));
        }
      });
      let fragments =
        managed === undefined
          ? undefined
          : (async () => {
              for await (let fragment of manager.fragments(managed)) {
                mp4.push(fragment);
              }
            })();
      if (managed === undefined) {
        output.attach(child.stdin);
        child.stdout.on('data', (data) => {
          stdout += data.toString();
        });
        child.stderr.on('data', (data) => {
          stderr += data.toString();
        });
      }
      let finished = (
        managed === undefined
          ? once(child, 'close').then(([code]) => code)
          : managed.finished.then((result) => {
              stderr = managed.diagnosticLines.join('\n');
              return result.code;
            })
      ).then((code) => {
        stopped = true;
        return code;
      });

      let deadline = performance.now() + 5000;
      while (output.blocked('video') === true && stopped !== true && performance.now() < deadline) {
        await delay(5);
      }
      assert.equal(output.blocked('video'), false, 'FFmpeg input unavailable: ' + stderr);

      let events = video.map((data, index) => ({
        type: 'video',
        data,
        timestamp:
          reordered === true
            ? bFrameVideo().times[index]
            : index < 20
              ? index * 100
              : index < 60
                ? 2000 + (index - 20) * 50
                : 4000 + (index - 60) * 100,
      }));
      for (let timestamp = audioOffset; timestamp < 6000; timestamp += 20) {
        events.push({ type: 'audio', data: opusSilence, timestamp });
      }
      // Preserve missing audio intervals so later sounds do not play early.
      if (audioGap === true) {
        for (let index = events.length - 1; index >= 0; index--) {
          let event = events[index];
          if (event.type === 'audio' && event.timestamp >= 2000 && event.timestamp < 3000) {
            events.splice(index, 1);
          }
        }
      }
      // Delay one track's delivery without changing its source clock. Its first
      // frame then arrives after the other track established a later media epoch.
      let deliveryTime = {};
      for (let event of events) {
        deliveryTime[event.type] = Math.max(deliveryTime[event.type] ?? -Infinity, event.timestamp);
        event.deliverAt = deliveryTime[event.type] + (event.type === lateTrack ? 120 : 0);
      }
      events.sort((left, right) => left.deliverAt - right.deliverAt || (left.type === right.type ? 0 : left.type === 'video' ? -1 : 1));
      let started = performance.now();
      for (let event of events) {
        let due = started + event.deliverAt / rate;
        if (due > performance.now()) {
          await delay(Math.max(1, due - performance.now()));
        }
        while (output.blocked(event.type) === true && stopped !== true && performance.now() - started < 12000) {
          await delay(5);
        }
        if (stopped === true) {
          break;
        }
        if (event.type === 'video') {
          output.writeVideo(event.data, event.timestamp);
        } else {
          output.writeAudio({ data: event.data, samples: WebRTC.opusPacketSamples(event.data) }, event.timestamp);
        }
      }
      while (output.queuedBytes() > 0) {
        await delay(5);
      }
      await delay(50);
      await output.close();
      let code = await finished;
      await fragments;
      assert.equal(code, 0, stderr);
      assert.doesNotMatch(stderr, /non.monoton|Invalid data|corrupt/i);

      if (codec === 'hksv') {
        let file = Buffer.concat(mp4);
        let boxes = [];
        for (let offset = 0; offset < file.length;) {
          let size = file.readUInt32BE(offset);
          assert.equal(size >= 8 && offset + size <= file.length, true);
          boxes.push(file.toString('ascii', offset + 4, offset + 8));
          offset += size;
        }
        assert.equal(boxes.includes('moov'), true);
        assert.equal(boxes.filter((name) => name === 'moof').length >= 2, true);
        assert.equal(boxes.filter((name) => name === 'moof').length, boxes.filter((name) => name === 'mdat').length);
        let decoded = spawnSync(
          binary,
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-i',
            'pipe:0',
            '-map',
            '0:v:0',
            '-map',
            '0:a:0',
            '-fps_mode:v',
            'passthrough',
            '-enc_time_base:v',
            '1:90000',
            '-f',
            'framecrc',
            'pipe:1',
          ],
          { input: file, timeout: 10000, maxBuffer: 4 * 1024 * 1024 },
        );
        assert.equal(decoded.status, 0, decoded.stderr?.toString());
        stdout = decoded.stdout.toString();
      }

      let bases = new Map();
      let decoded = [[], []];
      for (let line of stdout.split('\n')) {
        let base = /^#tb (\d+): (\d+)\/(\d+)$/.exec(line);
        if (base !== null) {
          bases.set(Number(base[1]), Number(base[2]) / Number(base[3]));
        } else if (/^\d+,/.test(line) === true) {
          let fields = line.split(',').map((field) => field.trim());
          decoded[Number(fields[0])].push(Number(fields[2]) * bases.get(Number(fields[0])));
        }
      }
      context.diagnostic(
        'Decoded video frames=' +
          decoded[0].length +
          ', video range=' +
          decoded[0][0] +
          '..' +
          decoded[0].at(-1) +
          ', audio range=' +
          decoded[1][0] +
          '..' +
          decoded[1].at(-1),
      );
      if (codec === 'hksv') {
        assert.equal(decoded[0].length, video.length, 'Recording changed the source frame count');
        if (reordered === true) {
          // Without edit lists, the first video sample begins at zero and
          // later samples include the 2048-sample output AAC startup delay.
          let sourceTimes = bFrameVideo()
            .times.slice()
            .sort((left, right) => left - right);
          assert.deepEqual(
            decoded[0].map((time) => Math.round(time * 90000)),
            sourceTimes.map((time, index) => (index === 0 ? 0 : Math.round((time / 1000 + 2048 / 16000) * 90000))),
          );
        }
        assert.equal(decoded[1].length > 70, true);
        assert.equal(decoded[0].at(-1) > 5.5 && decoded[1].at(-1) > 5.5, true);
        return;
      }
      assert.equal(decoded[0].length >= 70, true, 'Too few decoded video frames: ' + decoded[0].length);
      assert.equal(decoded[1].length > 200, true, 'Too few decoded audio packets: ' + decoded[1].length);
      // The pipe supplies an explicit PTS even for a late or reordered first picture.
      let videoStart = decoded[0][0];
      assert.equal(
        Math.abs(decoded[1][0] - videoStart - audioOffset / 1000) < 0.003,
        true,
        'Lost A/V offset: video=' + videoStart + ' audio=' + decoded[1][0],
      );
      if (reordered === true) {
        assert.equal(decoded[0].length, 90, 'all B-frames and references must survive');
        if (codec === 'copy') {
          assert.deepEqual(
            decoded[0].map((time) => Math.round((time - videoStart) * 90000)),
            bFrameVideo().times.map((time) => Math.round(time * 90)),
          );
        } else {
          assert.deepEqual(
            decoded[0].map((time) => Math.round(time * 90000)),
            Array.from({ length: 90 }, (_, index) => index * 6000),
          );
        }
      }
      if (lateTrack !== undefined) {
        let sourceVideo = events.filter((event) => event.type === 'video');
        for (let index = 1; index < decoded[0].length; index++) {
          assert.equal(Math.abs(decoded[0][index] - videoStart - sourceVideo[index].timestamp / 1000) < 0.003, true);
        }
      }
      let deltas = decoded[0].slice(1).map((time, index) => time - decoded[0][index]);
      for (let duration of reordered === true ? [1 / 15] : [0.05, 0.1]) {
        assert.equal(
          deltas.some((delta) => Math.abs(delta - duration) < 0.002),
          true,
          'Lost VFR interval ' + duration,
        );
      }
    },
  );
}

for (let [sourceAudio, tier, inputSize, expectedSize, sourceVideo = 'h264', upgrade] of [
  ['opus', { id: 1, width: 1920, height: 1080, bitrate: 1700, frameRate: 30 }, '640x360', '1920x1080', 'h264', '1920x1080'],
  ['opus', { id: 1, width: 1600, height: 1200, bitrate: 1700, frameRate: 30 }, '1152x864', '1152x864'],
  ['opus', { id: 1, width: 1200, height: 1600, bitrate: 1700, frameRate: 30 }, '480x640', '480x640'],
  ['opus', { id: 1, width: 1440, height: 1440, bitrate: 1700, frameRate: 30 }, '720x720', '720x720'],
  ['opus', { id: 3, width: 480, height: 480, bitrate: 180, frameRate: 15 }, '720x720', '480x480'],
  ['opus', { id: 3, width: 320, height: 240, bitrate: 180, frameRate: 15 }, '640x480', '320x240'],
  ['opus', { id: 3, width: 320, height: 240, bitrate: 180, frameRate: 15 }, '1920x1080', '320x180', 'h265'],
]) {
  test(
    'modern HEVC tier ' + tier.id + ' at ' + tier.width + 'x' + tier.height + ' carries decodable video and Opus from ' +
      sourceAudio + ' and ' + sourceVideo + (upgrade === undefined ? '' : ' with late HD'),
    {
      skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false,
      timeout: 15000,
    },
    async (context) => {
      let manager = new FFmpeg(binary);
      let hardware = process.env.FFMPEG_TEST_HEVC_HARDWARE === 'true';
      let encoder = manager.getVideoEncoderOptions('hevc', hardware)?.codec;
      if (hardware === true) {
        assert.equal(manager.supportsHardwareEncoder('hevc'), true);
        assert.notEqual(encoder, 'libx265');
      }
      if (encoder === undefined) {
        return context.skip('No HEVC encoder');
      }
      let transport = new WebRTC();
      Object.assign(transport.audio, { codec: sourceAudio, sampleRate: 48000, channels: 1 });
      transport.video.codec = 'h264';
      transport.video.codecPending = sourceVideo === 'h265';
      transport.open = async () => transport.setState(WebRTC.STATE.READY);
      transport.close = async () => transport.setState(WebRTC.STATE.CLOSED);
      let debug = inputSize === '1152x864';
      let device = { online: true, streaming_enabled: true, audio_enabled: true };
      let summary = undefined;
      let log = {
        info() {}, warn() {}, error() {}, success() {},
        debug(message, ...args) {
          if (message.startsWith('Media stream summary')) {
            summary = args.at(-1);
          }
        },
      };
      let streamer = new Streamer('modern-media', device, { webrtc: transport, ffmpegDebug: debug, log });
      context.after(async () => {
        await streamer.stopEverything();
        await manager.shutdown();
      });
      let frames = sourceVideo === 'h265'
        ? [await readFile(new URL('../src/res/Nest_camera_off.h265', import.meta.url))]
        : videoFrames({ size: inputSize });
      let upgraded = upgrade === undefined ? undefined : videoFrames({ size: upgrade, markerFrame: 0 });
      let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
        sessionID: 'tier', options: { includeAudio: true, tier, waitForReady: 2000 },
      });
      let chunks = [];
      let handle = undefined;
      context.mock.method(manager, 'start', (options) => {
        handle = FFmpeg.prototype.start.call(manager, options);
        return handle;
      });
      output.start(manager, {
        tier: { ...tier, sound: true },
        hardware,
        sourceAudio,
        onData: (chunk) => chunks.push(chunk),
      });
      if (transport.video.codecPending === true) {
        // Start FFmpeg before the first primary RTP packet selects HEVC.
        await delay(250);
        transport.video.codec = sourceVideo;
        transport.video.codecPending = false;
        transport.consumer.videoCodec(sourceVideo);
      }
      let now = Date.now();
      let sample = 0;
      let step = 20;
      // Change cadence without dropping any H.264 reference frames. Low tiers must also cap 30 fps input.
      let elapsed = 0;
      for (let i = 0; elapsed < 5000 && handle.active === true; i++) {
        await delay(Math.max(0, now + elapsed - Date.now()));
        // The first three seconds contain 30 + 15 + 10 pictures. Switch at an IDR after the preview wait expires.
        if (i === 55 && upgraded !== undefined) {
          frames = upgraded;
        }
        let index = upgraded !== undefined && i >= 55 ? i - 55 : i;
        let data = sourceVideo === 'h265' ? frames[0] : frames[index % 60];
        let keyFrame = sourceVideo === 'h265' || index % 30 === 0;
        // Alternate 1 ms early frames at 30 fps, including after the slower sections.
        let early = i < 30 ? i % 2 : i >= 55 ? (i - 55) % 2 : 0;
        transport.emitMedia({ type: 'video', codec: sourceVideo, data, keyFrame, timestamp: now + elapsed - early });
        while (sample * step <= elapsed) {
          transport.emitMedia({ type: 'audio', codec: sourceAudio, data: opusSilence, timestamp: now + sample * step });
          sample++;
        }
        elapsed += 1000 / (i < 30 ? 30 : i < 45 ? 15 : i < 55 ? 10 : 30);
      }
      assert.equal(handle.active, true, handle.diagnosticLines.join(' '));
      let bytes = Buffer.concat(chunks);
      let tag = encoder === 'hevc_vaapi' ? 'hev1' : 'hvc1';
      assert.ok(bytes.includes(tag) && bytes.includes('Opus') && bytes.includes('prft'), handle.diagnosticLines.join(' '));
      // The first track supplies the producer clock even when the video cadence changes.
      assert.ok(bytes.indexOf('Opus') < bytes.indexOf(tag));
      assert.equal(bytes.readUInt32BE(bytes.indexOf('prft') + 8), 1);
      let decoded = spawnSync(
        binary,
        [
          '-v', 'info', '-xerror', '-i', 'pipe:0', '-map', '0:v', '-map', '0:a', '-vf', 'showinfo',
          '-fps_mode', 'passthrough', '-f', 'framemd5', 'pipe:1',
        ],
        { input: bytes, timeout: 5000 },
      );
      assert.equal(decoded.status, 0, decoded.stderr.toString());
      let size = encoder === 'hevc_vaapi' ? tier.width + 'x' + tier.height : expectedSize;
      assert.ok(decoded.stdout.toString().includes('#dimensions 0: ' + size));
      if (upgraded !== undefined) {
        assert.match(decoded.stderr.toString(), /mean:\[235 128 128\]/, 'The white HD picture must reach the decoder');
      }
      assert.match(decoded.stdout.toString(), /^0,\s+/m);
      assert.match(decoded.stdout.toString(), /^1,\s+/m);
      let pictures = [...decoded.stderr.toString().matchAll(/pts_time:([\d.]+).*iskey:(\d)/g)];
      let times = pictures.map((match) => Number(match[1]) - Number(pictures[0][1]));
      let keys = times.filter((time, index) => pictures[index][2] === '1');
      for (let [second, fps] of [tier.frameRate, 15, 10, tier.frameRate].entries()) {
        let timestamps = times.filter((time) => time >= second - 0.001 && time < second + 0.999);
        assert.equal(timestamps.length, fps, JSON.stringify(times));
        assert.ok(timestamps.every((time, index) => Math.abs(time - second - index / fps) < 0.01), JSON.stringify(times));
        assert.ok(keys.some((time) => Math.abs(time - second) < 0.01), JSON.stringify(keys));
      }
      await output.stop();
      if (debug === true) {
        assert.ok(summary.matchedVideoFrames >= 60, JSON.stringify(summary));
      }
    },
  );
}

test('snapshot sizing decodes H264 and resizes the resulting JPEG', {
  skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false,
}, async (context) => {
  let manager = new FFmpeg(binary);
  context.after(() => manager.shutdown());
  let picture = await manager.convertToJpeg(videoFrames()[0], { width: 320, height: 240 });
  assert.deepEqual(jpegSize(picture), [320, 240]);
  let resized = await manager.convertToJpeg(picture, { format: 'mjpeg', width: 161, height: 91 });
  assert.deepEqual(jpegSize(resized), [161, 91]);
});

function jpegSize(picture) {
  let marker = picture.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(marker >= 0);
  return [picture.readUInt16BE(marker + 7), picture.readUInt16BE(marker + 5)];
}

test(
  'modern HAP shares a tier between viewers and a transport across tiers',
  {
    skip:
      binary === undefined || Camera.supportsHKSV3(hap) === false ? 'Requires the modern HAP camera API and FFMPEG_TEST_BINARY' : false,
    timeout: 15000,
  },
  async (t) => {
    let oldName = HomeKitDevice.PLUGIN_NAME;
    HomeKitDevice.PLUGIN_NAME = 'nest-synthetic';
    t.after(() => {
      HomeKitDevice.PLUGIN_NAME = oldName;
    });
    let hardware = process.env.FFMPEG_TEST_HEVC_HARDWARE === 'true';
    let data = {
      manufacturer: 'Nest',
      softwareVersion: '1.0.0',
      nest_google_device_uuid: 'TEST123',
      serialNumber: 'TEST123',
      description: 'Synthetic',
      model: 'Nest Hello',
      media_quality: 'optimised',
      type: Camera.TYPE,
      online: true,
      streaming_enabled: true,
      audio_enabled: true,
      has_speaker: true,
      has_microphone: true,
      streaming_protocols: ['PROTOCOL_WEBRTC'],
      modernCamera: true,
      maxStreams: 3,
      aspect_ratio: 4 / 3,
      ffmpeg: { valid: true, binary, hwaccel: hardware },
    };
    let camera = new Camera(undefined, { version: 2.7, hap }, data);
    camera.accessory = new hap.Accessory('Simulated', hap.uuid.generate(data.serialNumber));
    if (hardware === true) {
      assert.equal(camera.ffmpeg.supportsHardwareEncoder('hevc'), true);
    } else if (camera.ffmpeg.getVideoEncoderOptions('hevc')?.codec === undefined) {
      return t.skip('No software HEVC encoder');
    }
    camera.onAdd();
    let transport = new WebRTC();
    Object.assign(transport.audio, { codec: 'opus', sampleRate: 48000, channels: 1 });
    transport.open = t.mock.fn(async () => transport.setState(WebRTC.STATE.READY));
    transport.close = async () => transport.setState(WebRTC.STATE.CLOSED);
    camera.streamer = new Streamer('test', data, { webrtc: transport });
    camera.controller.updateSourceState('available');
    t.after(() => camera.remove());
    // HAP's internal tier table stands in for remote HomeKit clients. No accessory is published.
    let table = [...camera.controller.tierTables.values()][0];
    let start = t.mock.method(camera.ffmpeg, 'startTier');
    let failures = 0;
    let received = [0, 0, 0, 0];
    let openingTimes = [];
    let beforeReconnect = undefined;
    let holds = [3, 3, 1, 1].map((id, i) =>
      table.joinFrames(
        table.videoTiers.get(id),
        i === 3 ? 'audio' : 'video',
        {
          tierFailed() {
            failures++;
          },
        },
        {
          take(frame) {
            if (i === 2 && openingTimes.length < 2) {
              openingTimes.push(frame.time);
            }
            received[i]++;
          },
        },
      ),
    );
    // The medium viewer leaves before the source opens. Its encoder must never start.
    let transient = table.joinFrames(
      table.videoTiers.get(2),
      'video',
      {
        tierFailed() {
          failures++;
        },
      },
      { take() {} },
    );
    transient.release();
    let answers = await Promise.all(holds.map((h) => h.answer()));
    assert.deepEqual(answers, Array(4).fill('started'));
    // A new medium demand after cancellation must get its own encoder.
    let mediumFrames = 0;
    let medium = table.joinFrames(
      table.videoTiers.get(2),
      'video',
      { tierFailed: () => failures++ },
      { take: () => mediumFrames++ },
    );
    assert.equal(await medium.answer(), 'started');
    let beforeRelease = undefined;
    let frames = videoFrames({ size: '1152x864' });
    // Google can send several seconds of Opus while the first picture is pending.
    for (let offset = 2300; offset > 0; offset -= 20) {
      transport.emitMedia({ type: 'audio', codec: 'opus', data: opusSilence, timestamp: Date.now() - offset });
    }
    let now = Date.now();
    let sample = 0;
    for (let i = 0; i < 150; i++) {
      await delay(Math.max(0, now + (i * 1000) / 30 - Date.now()));
      transport.emitMedia({ type: 'video', codec: 'h264', data: frames[i % 60], keyFrame: i % 30 === 0, timestamp: now + (i * 1000) / 30 });
      while (sample * 20 <= (i * 1000) / 30) {
        transport.emitMedia({ type: 'audio', codec: 'opus', data: opusSilence, timestamp: now + sample++ * 20 });
      }
      if (i === 120) {
        beforeRelease = [...received];
        holds[1].release();
        medium.release();
      }
      if (i === 85) {
        holds[0].release();
        beforeReconnect = [...received];
        camera.controller.updateSourceState('recovering');
        transport.setState(WebRTC.STATE.RECONNECTING);
        transport.setState(WebRTC.STATE.READY);
      }
    }

    assert.ok(received.slice(1).every((count, index) => count > beforeReconnect[index + 1]));
    assert.equal(openingTimes.length, 2);
    assert.ok(openingTimes[1] - openingTimes[0] < 100000, 'first two high-tier pictures should be less than 100 ms apart');
    assert.ok(mediumFrames > 0);
    assert.ok(received[2] > beforeRelease[2]);
    assert.equal(received[1], beforeRelease[1]);
    assert.equal(start.mock.callCount(), 3);
    for (let call of start.mock.calls) {
      assert.equal(call.result.active, call.arguments[0].tier.id === 1);
    }
    let keyframe = camera.controller.latestKeyframe();
    assert.ok(keyframe?.movie.length > 0);
    let high = start.mock.calls.find((call) => call.arguments[0].tier.id === 1).arguments[0].tier;
    assert.deepEqual([high.width, high.height, high.bitrate, high.peakBitrate], [1600, 1200, 1700, 1800]);
    let vaapi = camera.ffmpeg.getVideoEncoderOptions('hevc', hardware)?.codec === 'hevc_vaapi';
    assert.deepEqual([keyframe.width, keyframe.height], vaapi === true ? [1600, 1200] : [1152, 864]);
    let convert = t.mock.method(camera.ffmpeg, 'convertToJpeg');
    let snapshot = camera.video.controllerOptions.cameraCapabilities.snapshot;
    let picture = await snapshot({ keyframe, width: 320, height: 240 });
    assert.deepEqual(jpegSize(picture), [320, 240]);
    assert.equal(convert.mock.callCount(), 1);
    assert.equal(convert.mock.calls[0].arguments[1].format, 'mov');
    for (let h of holds) {
      h.release();
    }
    await Promise.all(holds.map((h) => h.ended()));
    for (let call of start.mock.calls) {
      assert.equal((await call.result.finished).expected, true);
    }
    assert.equal(transport.open.mock.callCount(), 1);
    assert.ok(received.every((x) => x > 0) && received[1] > received[0]);
    assert.equal(failures, 0);
    assert.equal(camera.streamer.isStreaming(), false);
  },
);

for (let videoCodec of ['h264', 'h265']) {
  test('modern audio-first NUT supplies nominal FPS and preserves variable ' + videoCodec + ' copy timing', {
    skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false,
    timeout: 10000,
  }, async (context) => {
    let ready = Promise.withResolvers();
    let output = new MediaMuxer({
      videoCodec, videoFrameRate: 30, audio: { codec: 'opus', sampleRate: 48000, channels: 1 }, onReady: ready.resolve,
    });
    context.after(() => output.close());
    await output.prepare();
    let frames = videoCodec === 'h264' ? videoFrames() : [await readFile(new URL('../src/res/Nest_camera_off.h265', import.meta.url))];
    let child = spawn(binary, [
      '-hide_banner', '-nostats', '-probesize', '32', '-analyzeduration', '200000', '-copyts',
      '-fflags', '+discardcorrupt+genpts+nofillin', '-itsoffset', String(-output.leadSeconds), '-f', 'nut', '-i', 'pipe:0',
      '-map', '0:v', '-c:v', 'copy', '-frames:v', '6', '-f', 'framecrc', 'pipe:1',
      '-map', '0:v', '-vf', 'showinfo', '-fps_mode', 'passthrough', '-frames:v', '6', '-f', 'null', '-',
    ]);
    context.after(() => child.kill());
    let closed = once(child, 'close');
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    output.attach(child.stdin);
    await Promise.race([ready.promise, closed]);
    assert.equal(output.blocked('video'), false);
    // Opus alone exhausts the small probing budget before FFmpeg sees an SPS.
    for (let time = 0; time < 300; time += 20) {
      output.writeAudio({ data: opusSilence, samples: 960 }, time);
    }
    let times = [300, 333, 400, 500, 533, 600];
    for (let index = 0; index < 30; index++) {
      if (child.exitCode !== null || output.blocked('video') === true) {
        break;
      }
      output.writeVideo(frames[index % frames.length], times[index] ?? 600 + (index - 5) * 33);
      await delay(10);
    }
    await output.close();
    assert.equal((await closed)[0], 0);
    assert.equal(stderr.match(/frame_rate: (\d+\/\d+)/)?.[1], '30/1');
    assert.match(stdout, /#tb 0: 1\/90000/);
    let pts = stdout.split('\n').filter((line) => line.startsWith('0,')).map((line) => Number(line.split(',')[2]));
    assert.deepEqual(pts, times.map((time) => time * 90));
  });
}

test('modern HEVC 2K frames survive RTP packetisation and reassembly', {
  skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false,
}, async (context) => {
  let encoded = spawnSync(binary, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=2560x1440:rate=30', '-frames:v', '4',
    '-c:v', 'libx265', '-preset', 'ultrafast', '-tune', 'zerolatency', '-x265-params', 'pools=none:log-level=error',
    '-f', 'hevc', 'pipe:1',
  ], { timeout: 15000, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(encoded.status, 0, encoded.stderr.toString());
  let units = H265.getNALUnits(encoded.stdout);
  let sps = H265.getSPSInfo(units.find((unit) => unit.type === H265.NALUS.TYPES.SPS).data);
  assert.deepEqual([sps.width, sps.height], [2560, 1440]);

  // This single-slice fixture ends each access unit with its picture NAL.
  let sender = new H265Packetizer({ maxPayloadSize: 1200, sequenceNumber: 65530 });
  let output = new MediaMuxer({ videoCodec: 'h265' });
  let child = spawn(binary, ['-v', 'error', '-f', 'nut', '-i', 'pipe:0', '-c:v', 'copy', '-f', 'hevc', 'pipe:1']);
  let closed = once(child, 'close');
  let chunks = [];
  child.stdout.on('data', (chunk) => chunks.push(chunk));
  context.after(() => child.kill());
  output.attach(child.stdin);
  let state = {};
  let received = [];
  let frame = [];
  let timestamp = 0;
  for (let unit of units) {
    frame.push(H265.NALUS.START_CODE, unit.data);
    if (unit.type >= 32) {
      continue;
    }
    if (output.blocked() === true) {
      await once(child.stdin, 'drain');
    }
    output.writeVideo(Buffer.concat(frame), timestamp / 90, sps);
    for (let { header, payload } of sender.packetize(Buffer.concat(frame), timestamp)) {
      let type = payload[0] >> 1;
      if (type === H265.NALUS.TYPES.FU) {
        let result = H265.acceptFu(state, payload, { sequenceNumber: header.sequenceNumber, rtpTimestamp: header.timestamp });
        assert.equal(result.ok, true);
        if (result.complete === true) {
          received.push(result.data);
        }
      } else if (type === H265.NALUS.TYPES.AP) {
        received.push(...H265.getAggregationUnits(payload).map((nal) => nal.data));
      } else {
        received.push(payload);
      }
    }
    frame = [];
    timestamp += 3000;
  }
  assert.deepEqual(received, units.map((unit) => unit.data));
  await output.close();
  assert.equal((await closed)[0], 0);
  let decoded = H265.getNALUnits(Buffer.concat(chunks)).map((nal) => nal.data);
  assert.deepEqual(decoded, received);
  let manager = new FFmpeg(binary);
  context.after(() => manager.shutdown());
  let picture = await manager.convertToJpeg(encoded.stdout, { format: 'hevc', width: 320, height: 180 });
  assert.deepEqual(jpegSize(picture), [320, 180]);
  let checksums = (input) => {
    let result = spawnSync(binary, ['-v', 'error', '-xerror', '-f', 'hevc', '-i', 'pipe:0', '-f', 'framecrc', 'pipe:1'], {
      input, timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr.toString());
    return result.stdout.toString().split('\n').filter((line) => line.startsWith('0,'));
  };
  let original = checksums(encoded.stdout);
  assert.equal(original.length, 4);
  assert.deepEqual(checksums(Buffer.concat(decoded.flatMap((nal) => [H265.NALUS.START_CODE, nal]))), original);
});
