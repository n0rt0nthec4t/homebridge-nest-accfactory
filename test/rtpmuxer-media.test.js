// Optional real FFmpeg receiver checks. Set FFMPEG_TEST_BINARY to an 8.0+ binary.
// Synthetic source media verifies timing and decoding, not camera/HomeKit hardware.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import tls from 'node:tls';
import { performance } from 'node:perf_hooks';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { H265Packetizer } from 'werift';
import { OggParser } from 'werift/nonstandard';
import HKSV from '../src/camera/hksv.js';
import H264 from '../src/camera/h264.js';
import H265 from '../src/camera/h265.js';
import RTPMuxer from '../src/camera/rtpmuxer.js';
import FFmpeg from '../src/camera/ffmpeg.js';
import StreamTransport from '../src/camera/streamtransport.js';
import { UDPPorts } from '../src/utils.js';
import hap from './helpers/homebridge-hap.js';
import { importSource } from './helpers/import-source.js';
import { nexusPacket, nexusSocket } from './helpers/nexustalk-fixtures.js';

let { default: Streamer } = await importSource(new URL('../src/camera/streamer.js', import.meta.url));
let { default: NexusTalk } = await importSource(new URL('../src/camera/nexustalk.js', import.meta.url));
let { default: WebRTC } = await importSource(new URL('../src/camera/webrtc.js', import.meta.url));

let { default: Camera } = await importSource(new URL('../src/plugins/camera.js', import.meta.url));
let { default: HomeKitDevice } = await importSource(new URL('../src/HomeKitDevice/HomeKitDevice.js', import.meta.url));

const binary = process.env.FFMPEG_TEST_BINARY;
const hardwareH264 = process.env.FFMPEG_TEST_H264_HARDWARE === 'true';
let videoByInput = new Map();
let aac = undefined;
let markerAAC = new Map();
// A complete 20 ms Opus silence packet lets FFmpeg verify native decoding/timing
// without installing a separate JavaScript codec library to generate test media.
let opusSilence = Buffer.from([0xf8, 0xff, 0xfe]);

for (let [sourceAudio, includeAudio] of [
  ['opus', false],
  ['opus', true],
  ['aac', false],
  ['aac', true],
]) {
  test(
    'HKSV delegate delivers MP4 fragments from ' + sourceAudio + ' with recording audio ' + includeAudio,
    {
      skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false,
      timeout: 16000,
    },
    async (context) => {
      let transport = new StreamTransport();
      Object.assign(transport.audio, { codec: sourceAudio, sampleRate: 48000, channels: 1 });
      transport.open = async () => transport.setState(StreamTransport.STATE.READY);
      transport.close = async () => transport.setState(StreamTransport.STATE.CLOSED);
      let deviceData = {
        online: true,
        streaming_enabled: true,
        audio_enabled: true,
        has_microphone: true,
        ffmpeg: { hwaccel: hardwareH264 },
      };
      let streamer = new Streamer('record-audio', deviceData, { transport });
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
      let recording = delegate.handleRecordingStreamRequest(1);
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
      let audio = sourceAudio === 'aac' ? aacFrames() : [opusSilence];
      let audioInterval = sourceAudio === 'aac' ? 1024 / 48 : 20;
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
          break;
        }
      }
      assert.equal(chunks.length, 3);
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
  [NexusTalk, 'aac'],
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
          { transport },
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
      input: { url: 'rtsp://127.0.0.1/fixture' },
      includeAudio: false,
      sourceVideo: { width: 320, height: 180 },
      video: { profile: 'baseline', level: '3.1', width: 1280, height: 720, fps: 15, iFrameInterval: 4000, bitRate: 200 },
    });
    // Keep the production output arguments; substitute a deterministic elementary-stream input for RTSP.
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
        input: { url: 'rtsp://127.0.0.1/fixture' },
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

for (let [
  reordered,
  requestOffset = 0,
  sourceClockOffset = 0,
  arriveDuringStart = false,
  audioOffset = 40,
  viaNexus = false,
  openingAudioDelta = 0,
  lateBufferedAudio = false,
] of [
    [false],
    [true],
    [false, 100],
    [false, 100, -1000],
    [false, 100, 1000],
    [true, 100],
    [true, 100, -1000],
    [false, 2499.999],
    [false, 2500],
    [false, 2500.001],
    [false, 66.667],
    [true, 1999.999],
    [true, 2000],
    [true, 2000.001],
    [true, 133.334],
    [true, 200.001],
    [false, 100, -3000],
    [true, 100, -3000],
    [false, 100, 0, true],
    [true, 100, 0, true],
    [false, 100, 0, false, 1.322021484375],
    [true, 100, 0, false, 1.322021484375],
    [false, 100, 0, false, -40],
    [true, 100, 0, false, -40],
    [false, 100, 0, false, 2336],
    [false, 100, 0, false, 1.322021484375, true],
    [true, 100, 0, false, 1.322021484375, true],
    [true, 2000.001, 0, false, -40, true],
    [false, 100, 0, true, 40, true],
    [false, 100, 0, false, 35, true, 1024],
    [true, 2000.001, 0, false, 51, true, 3072],
    [false, 100, 0, false, -40, true, -1024],
    [false, 100, 0, false, 40, false, 0, true],
  ]) {
  test(
    'Streamer HKSV prebuffer preserves flash/tone alignment; B-frames=' +
      reordered +
      ' requestOffset=' +
      requestOffset +
      ' sourceClockOffset=' +
      sourceClockOffset +
      ' newArrivals=' +
      arriveDuringStart +
      ' audioOffset=' +
      audioOffset +
      ' NexusTalk=' +
      viaNexus +
      ' openingAudioDelta=' +
      openingAudioDelta +
      ' lateBufferedAudio=' +
      lateBufferedAudio,
    { skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false, timeout: 15000 },
    async (context) => {
      let controller = new AbortController();
      let reading = undefined;
      let sockets = [];
      let transport = undefined;
      if (viaNexus === true) {
        context.mock.method(tls, 'connect', (settings, handshake) => {
          let socket = nexusSocket(settings, handshake);
          sockets.push(socket);
          return socket;
        });
        transport = new NexusTalk({ uuid: 'camera.test', host: 'camera.example', apiAccess: { token: 'fixture-token' } });
      } else {
        transport = new StreamTransport();
        Object.assign(transport.audio, { codec: 'aac', sampleRate: 48000, channels: 1 });
        transport.open = async () => transport.setState(StreamTransport.STATE.READY);
        transport.close = async () => transport.setState(StreamTransport.STATE.CLOSED);
      }
      let streamer = new Streamer(
        'prebuffer-marker-' + reordered + '-' + requestOffset + '-' + sourceClockOffset,
        { online: true, streaming_enabled: true, audio_enabled: true },
        { transport, bufferDuration: 15000 },
      );
      context.after(async () => {
        controller.abort();
        await streamer.stopEverything();
        await reading;
        for (let socket of sockets) {
          socket.emit('close');
        }
      });
      let buffering = streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
      if (viaNexus === true) {
        let deadline = performance.now() + 2000;
        while (sockets.length === 0 && performance.now() < deadline) {
          await delay(1);
        }
        assert.equal(sockets.length, 1, 'NexusTalk did not acquire its TLS socket');
        sockets[0].handshake();
      }
      await buffering;
      let source = reordered === true ? bFrameVideo(true, 75).units : videoFrames({ markerFrame: 70 });
      // Supply enough trailing video to close the complete fragment containing
      // the marker before normal HomeKit cancellation discards the partial tail.
      let events = [...source, ...source.slice(0, 60)].map((data, index) => ({
        type: 'video',
        codec: 'h264',
        data,
        keyFrame: H264.getNALUnits(data).some((nal) => nal.type === 5),
        timestamp:
          reordered === true
            ? index < source.length
              ? bFrameVideo(true, 75).times[index]
              : 6000 + bFrameVideo(true, 75).times[index - source.length]
            : index >= source.length
              ? 6000 + (index - source.length) * 75
              : index < 20
                ? index * 100
                : index < 60
                  ? 2000 + (index - 20) * 50
                  : 4000 + (index - 60) * 100,
      }));
      // Place markers at five source seconds, after the IDR selected by cuts
      // immediately beyond the earlier keyframe. Original four-second fixtures
      // remain available to the independent receiver tests below.
      let audio = aacFrames(true, 5);
      for (let [index, data] of [...audio, ...audio.slice(0, 140)].entries()) {
        let timestamp = audioOffset + (index * 1024 * 1000) / 48000;
        // Keep seek cases continuous, matching the reported zero-gap session.
        // The original cases separately exercise short missing audio stretches.
        if (requestOffset > 0 || timestamp < 500 || timestamp >= 3500 || timestamp % 500 >= 40) {
          events.push({ type: 'audio', codec: 'aac', timestamp, data });
        }
      }
      let watermark = {};
      for (let event of events) {
        watermark[event.type] = Math.max(watermark[event.type] ?? -Infinity, event.timestamp);
        event.deliverAt = watermark[event.type];
      }
      events.sort((left, right) => left.deliverAt - right.deliverAt);
      let epoch = 1700000000000;
      let previousTicks = { video: 0, audio: 0 };
      let firstNexusAudio = true;
      if (viaNexus === true) {
        sockets[0].emit('data', nexusPacket(200));
        sockets[0].emit(
          'data',
          nexusPacket(202, 'PlaybackBegin', {
            sessionId: 7,
            channels: [
              { channelId: 1, codec: 'H264', sampleRate: 90000, startTime: (epoch + sourceClockOffset) / 1000 },
              { channelId: 2, codec: 'AAC', sampleRate: 48000, startTime: (epoch + sourceClockOffset + audioOffset) / 1000 },
            ],
          }),
        );
      }
      let deliver = (event) => {
        if (viaNexus === true) {
          // Exercise the production protobuf parser and signed tick conversion,
          // including negative B-frame deltas and independent channel anchors.
          let ticks = event.type === 'video' ? Math.round(event.timestamp * 90) : Math.round((event.timestamp - audioOffset) * 48);
          let delta = ticks - previousTicks[event.type];
          if (event.type === 'audio' && firstNexusAudio === true) {
            delta += openingAudioDelta;
            firstNexusAudio = false;
          }
          sockets[0].emit(
            'data',
            nexusPacket(204, 'PlaybackPacket', {
              sessionId: 7,
              channelId: event.type === 'video' ? 1 : 2,
              timestampDelta: delta,
              payload: event.data,
            }),
          );
          previousTicks[event.type] = ticks;
        } else {
          transport.emitMedia({ ...event, timestamp: epoch + sourceClockOffset + event.timestamp });
        }
      };
      // Replay the original arrival cadence independently of the camera's PTS origin.
      let arrivalOrigin = performance.now() - 6000;
      let arrival = arrivalOrigin;
      let clock = context.mock.method(performance, 'now', () => arrival);
      for (let event of events.filter(
        (event) =>
          (arriveDuringStart === false || event.deliverAt < 1500) &&
          (lateBufferedAudio === false || event.type === 'video' || event.deliverAt < 1500),
      )) {
        arrival = arrivalOrigin + event.deliverAt;
        deliver(event);
      }
      clock.mock.restore();

      let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, {
        sessionID: 'prebuffer-marker',
        options: { includeAudio: true, recordTime: arrivalOrigin + requestOffset, signal: controller.signal },
      });
      let manager = new FFmpeg(binary);
      let handle = undefined;
      let startRecording = manager.startRecording.bind(manager);
      context.mock.method(manager, 'startRecording', (settings) => {
        handle = startRecording(settings);
        return handle;
      });
      let firstVideo = Promise.withResolvers();
      let firstVideoTime = undefined;
      let writeVideo = RTPMuxer.prototype.writeVideo;
      context.mock.method(RTPMuxer.prototype, 'writeVideo', function (...args) {
        firstVideoTime ??= args[1];
        let result = writeVideo.apply(this, args);
        firstVideo.resolve();
        return result;
      });
      output.start(manager, {
        sourceAudio: 'aac',
        video: {
          profile: 'baseline',
          level: '3.1',
          width: 160,
          height: 90,
          fps: 30,
          iFrameInterval: 2000,
          bitRate: 200,
        },
      });
      if (arriveDuringStart === true) {
        // The next IDR and marker arrive after the prebuffer boundary was
        // captured and FFmpeg started. Exercise startup together with new media.
        for (let event of events.filter((event) => event.deliverAt >= 1500)) {
          deliver(event);
        }
      }
      if (lateBufferedAudio === true) {
        // The video cut has already been written when earlier source audio
        // arrives. Its PTS must still be excluded from the recording window.
        await firstVideo.promise;
        for (let event of events.filter((event) => event.type === 'audio' && event.deliverAt >= 1500)) {
          deliver(event);
        }
      }
      let chunks = [];
      reading = (async () => {
        for await (let fragment of output.fragments()) {
          chunks.push(fragment);
        }
      })();
      let deadline = performance.now() + 6000;
      let inspected = 0;
      let markersReady = false;
      while (markersReady === false && handle.active === true && performance.now() < deadline) {
        await delay(10);
        if (chunks.length < 2 || chunks.length === inspected) {
          continue;
        }
        inspected = chunks.length;
        // Scene changes and late cuts change fragment lengths. Wait for both
        // actual markers instead of assuming a fragment count means six seconds.
        let probe = spawnSync(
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
            '-vf',
            'scale=1:1,format=gray',
            '-f',
            'rawvideo',
            'pipe:3',
          ],
          { input: Buffer.concat(chunks), stdio: ['pipe', 'pipe', 'pipe', 'pipe'], timeout: 2000, maxBuffer: 1024 * 1024 },
        );
        assert.equal(probe.status, 0, probe.stderr?.toString());
        let toneReady = false;
        for (let offset = 0; offset + 2 <= probe.stdout.length; offset += 2) {
          if (Math.abs(probe.stdout.readInt16LE(offset)) > 1000) {
            toneReady = true;
            break;
          }
        }
        markersReady = toneReady === true && probe.output[3].some((value) => value > 200);
      }
      assert.equal(markersReady, true, 'The selected recording did not deliver both markers: ' + handle.diagnosticLines.join('\n'));
      let availableIDRs = events.filter(
        (event) => event.type === 'video' && event.keyFrame === true && (arriveDuringStart === false || event.deliverAt < 1500),
      );
      // NexusTalk completes each picture when the next video timestamp arrives.
      let expectedIDR = availableIDRs.filter((event) => {
        let completed = viaNexus === true
          ? events.find((next) => next.type === 'video' && next.deliverAt > event.deliverAt)
          : event;
        return completed?.deliverAt <= requestOffset;
      }).at(-1) ?? availableIDRs[0];
      assert.equal(firstVideoTime, epoch + sourceClockOffset + expectedIDR.timestamp, 'Recording lost its preceding retained IDR');
      context.diagnostic('Selected source IDR=' + (firstVideoTime - epoch) + 'ms; requested=' + requestOffset + 'ms');
      controller.abort();
      await output.stop();
      await reading;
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
        { input: Buffer.concat(chunks), stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'], timeout: 5000, maxBuffer: 1024 * 1024 },
      );
      assert.equal(decoded.status, 0, decoded.stderr?.toString());
      let videoCRC = decoded.output[3].toString();
      let edit = chunks[0].indexOf(Buffer.from('elst'));
      assert.ok(edit >= 0, 'Recording initialization should explicitly declare the audio edit');
      assert.equal(chunks[0].readInt32BE(edit + 16), 0, 'The audio edit must preserve common-clock startup timing');
      let base = /^#tb 0: (\d+)\/(\d+)$/m.exec(videoCRC);
      let videoPTS = videoCRC.split('\n').filter((line) => line.startsWith('0,') === true);
      assert.ok(videoPTS.length > 0, 'The selected recording has no decoded video');
      let videoStart = (Number(videoPTS[0].split(',')[2]) * Number(base[1])) / Number(base[2]);
      let audioCRC = decoded.output[5].toString();
      let audioBase = /^#tb 0: (\d+)\/(\d+)$/m.exec(audioCRC);
      let firstAudio = audioCRC.split('\n').find((line) => line.startsWith('0,') === true);
      let audioStart = (Number(firstAudio.split(',')[2]) * Number(audioBase[1])) / Number(audioBase[2]);
      context.diagnostic('Decoded starts: video=' + videoStart + ' audio=' + audioStart);
      if (requestOffset === 0 && sourceClockOffset === 0) {
        assert.ok(Math.abs(videoStart) < 1 / 30, 'The decoded video lost its source start: ' + videoStart);
      }
      context.diagnostic('PCM duration=' + decoded.stdout.length / 32000 + '; fragments=' + chunks.length);
      let onset = undefined;
      for (let offset = 0; offset + 2 <= decoded.stdout.length; offset += 2) {
        if (Math.abs(decoded.stdout.readInt16LE(offset)) > 1000) {
          onset = offset / 32000;
          break;
        }
      }
      context.diagnostic('Decoded prebuffer tone starts at ' + onset + ' seconds');
      // Seek can discard the original IDR and its audio, or select a different
      // window when the camera clock differs from wall time. Compare actual
      // flash/tone content after that selection, not just the first output PTS.
      let flashIndex = decoded.output[4].findIndex((value) => value > 200);
      assert.ok(flashIndex >= 0, 'The selected recording lost the video flash');
      let flashTime = (Number(videoPTS[flashIndex].split(',')[2]) * Number(base[1])) / Number(base[2]);
      let difference = onset + audioStart - flashTime;
      context.diagnostic('Selected recording tone/flash difference=' + difference);
      // The generated ADTS fixture includes one 1024-sample AAC priming block.
      // Allow one former target-frame interval for codec priming and marker placement.
      let expectedDifference = audioOffset / 1000 + 1024 / 48000;
      assert.ok(Math.abs(difference - expectedDifference) < 1 / 30, 'Recording selection changed A/V alignment: ' + difference);
    },
  );
}

for (let scenario of [
  { name: '15 to 30 to 15 fps', rates: [15, 30, 15], cycles: 1, sampleRate: 48000, audioOffset: 0, speed: 4 },
  { name: '187 second 17 to 19 fps', rates: [17, 19, 18], cycles: 14, sampleRate: 16000, audioOffset: 160, speed: 8 },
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
  { name: '80 second real-time 17 to 19 fps', rates: [17, 19, 18], cycles: 6, sampleRate: 16000, audioOffset: 160, speed: 1 },
  { name: 'comparison current', rates: [17, 19, 18], cycles: 14, sampleRate: 16000, audioOffset: 160, speed: 16, mode: 'current' },
  {
    name: 'comparison filtered passthrough',
    rates: [17, 19, 18],
    cycles: 14,
    sampleRate: 16000,
    audioOffset: 160,
    speed: 16,
    mode: 'filtered',
  },
  {
    name: 'comparison source passthrough',
    rates: [17, 19, 18],
    cycles: 14,
    sampleRate: 16000,
    audioOffset: 160,
    speed: 16,
    mode: 'source',
  },
  {
    name: 'comparison long source passthrough precise timed keys',
    rates: [17, 19, 18],
    cycles: 51,
    sampleRate: 16000,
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
  { name: '681 second 17 to 19 fps', rates: [17, 19, 18], cycles: 51, sampleRate: 16000, audioOffset: 160, speed: 16 },
]) {
  test(
    'HKSV recording preserves repeated flash/tone markers across ' + scenario.name + ' input',
    { skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false, timeout: 120000 },
    async (context) => {
      let audioCodec = scenario.audioCodec ?? 'aac';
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
          audioCodec === 'opus' ? 'libopus' : 'aac',
          ...(audioCodec === 'opus' ? ['-frame_duration', '20'] : []),
          '-b:a',
          '64k',
          '-ac',
          '1',
          '-f',
          audioCodec === 'opus' ? 'opus' : 'adts',
          'pipe:1',
        ],
        { timeout: 10000, maxBuffer: 16 * 1024 * 1024 },
      );
      assert.equal(encoded.status, 0, encoded.stderr?.toString());
      let audio = [];
      let sourcePriming = 1024;
      if (audioCodec === 'opus') {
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
      }
      for (let offset = 0; audioCodec === 'aac' && offset < encoded.stdout.length;) {
        let data = encoded.stdout;
        let size = ((data[offset + 3] & 3) << 11) | (data[offset + 4] << 3) | (data[offset + 5] >> 5);
        assert.ok(size > 7 && offset + size <= data.length, 'Invalid generated AAC frame');
        audio.push(data.subarray(offset, offset + size));
        offset += size;
      }
      for (let [index, data] of audio.entries()) {
        events.push({
          type: 'audio',
          data,
          timestamp: (audioCodec === 'opus' ? index * 20 : (index * 1024 * 1000) / scenario.sampleRate) + scenario.audioOffset,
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
        // scheduler still owns prebuffer replay, live pacing and RTP reports.
        context.mock.method(Date, 'now', () => epoch + sourceNow);
        context.mock.method(performance, 'now', () => sourceNow);
        transport = new StreamTransport();
        Object.assign(transport.audio, { codec: audioCodec, sampleRate: scenario.sampleRate, channels: 1 });
        transport.open = async () => transport.setState(StreamTransport.STATE.READY);
        transport.close = async () => transport.setState(StreamTransport.STATE.CLOSED);
        streamer = new Streamer('opus-recording-markers', { online: true, streaming_enabled: true, audio_enabled: true }, { transport });
        context.after(() => streamer.stopEverything());
        let prepare = RTPMuxer.prototype.prepare;
        context.mock.method(RTPMuxer.prototype, 'prepare', function (...args) {
          output = this;
          return prepare.apply(this, args);
        });
        for (let type of ['audio', 'video']) {
          let method = type === 'audio' ? 'writeAudio' : 'writeVideo';
          let write = RTPMuxer.prototype[method];
          context.mock.method(RTPMuxer.prototype, method, function (...args) {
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
        output = new RTPMuxer({ audio: { codec: audioCodec, sampleRate: scenario.sampleRate, channels: 1 } });
        if (audioCodec === 'aac') {
          output.configureAudio(audio[0]);
        }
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
        input: output.input,
        sourceAudio: audioCodec,
        video: {
          profile: 'baseline',
          level: '3.1',
          width: 160,
          height: 90,
          fps: 30,
          iFrameInterval: audioCodec === 'opus' ? 4000 : 2000,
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
          output.writeAudio(event.data, event.timestamp);
        }
        output.tick();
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

function aacFrames(markers = false, markerTime = 4) {
  let cached = markers === true ? markerAAC.get(markerTime) : aac;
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
      markers === true
        ? 'aevalsrc=0.125*sin(2*PI*440*t)*between(t\\,' + markerTime + '\\,' + (markerTime + 1) + '):s=48000'
        : 'sine=frequency=440:sample_rate=48000',
      '-frames:a',
      '280',
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-ac',
      '1',
      '-f',
      'adts',
      'pipe:1',
    ],
    { timeout: 10000, maxBuffer: 2 * 1024 * 1024 },
  );
  assert.equal(encoded.status, 0, encoded.stderr?.toString());
  let packets = [];
  for (let offset = 0; offset < encoded.stdout.length;) {
    let data = encoded.stdout;
    let size = ((data[offset + 3] & 3) << 11) | (data[offset + 4] << 3) | (data[offset + 5] >> 5);
    assert.equal(size > 7 && offset + size <= data.length, true);
    packets.push(data.subarray(offset, offset + size));
    offset += size;
  }
  assert.equal(packets.length >= 280, true);
  // The AAC encoder can emit a priming packet in addition to the requested frames.
  packets = packets.slice(0, 280);
  if (markers === true) {
    markerAAC.set(markerTime, packets);
  } else {
    aac = packets;
  }
  return packets;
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
  ['aac', 0],
  ['aac', 0, false, false, '127.0.0.1', 30, true],
  ['aac', 0, false, true],
  ['aac', 3000],
  ['aac', 3000, false, true],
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
      let talkbackPort = await UDPPorts.allocate(family);
      context.after(() => UDPPorts.release(talkbackPort));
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
      let encodedAAC = sourceAudio === 'aac' ? aacFrames() : undefined;
      let output = new RTPMuxer({
        audio: { codec: sourceAudio, sampleRate: 48000, channels: encodedAAC === undefined ? 2 : 1 },
        audioControl: true,
        family,
      });
      context.after(() => output.close());
      if (encodedAAC !== undefined) {
        output.configureAudio(encodedAAC[0]);
      }
      await output.prepare();
      let manager = new FFmpeg(binary);
      if (hardwareH264 === true && transcode === true) {
        assert.equal(manager.supportsHardwareEncoder('h264'), true);
      }
      let warnings = '';
      let [handle, returnAudio] = manager.startLive({
        onStderr(data) {
          warnings += data.toString();
        },
        id: 'homekit-audio-test',
        hardware: hardwareH264,
        input: output.input,
        ports: { ...output.ports, talkback: talkbackPort },
        talkback,
        talkbackCodec: sourceAudio === 'aac' ? 'speex' : 'opus',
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
      assert.equal(output.blocked('video'), false, 'FFmpeg never completed PLAY');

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
      for (let index = 0; index < (encodedAAC?.length ?? 300); index++) {
        events.push({
          type: 'audio',
          data: encodedAAC?.[index] ?? opusSilence,
          timestamp: index * (encodedAAC === undefined ? 20 : 1024 / 48),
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
        } else {
          output.writeAudio(event.data, event.timestamp);
        }
        output.tick();
      }
      await output.close();
      let result = await finished;
      await delay(50);
      assert.equal(result.code, 0, handle.diagnosticLines.join('\n'));
      assert.equal(warnings.includes('Timestamps are unset in a packet for stream 0'), false);
      context.diagnostic('First video packet after PLAY at 4x input speed: ' + Math.round(firstPacket - started) + ' ms');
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

for (let [rate, codec, audioCodec, audioOffset = 40, lateTrack, reordered = false, audioGap = false, commonOffset = 0] of [
  [4, 'hksv', 'aac', 1.322021484375, undefined, false, false, 4436.01123046875],
  [4, 'hksv', 'aac', 40, undefined, false, 'repeated'],
  [1, 'hksv', 'aac', 40, undefined, false, 'repeated'],
  [4, 'hksv', 'aac', 40, undefined, false, true],
  [4, 'hksv', 'opus', 40, undefined, false, true],
  [4, 'rawvideo', 'aac', 40, undefined, true],
  [4, 'copy', 'aac', 40, undefined, true],
  [4, 'hksv', 'aac', 40, undefined, true],
  [4, 'rawvideo', 'opus'],
  [1, 'rawvideo', 'opus'],
  [4, 'copy', 'opus'],
  [1, 'copy', 'aac'],
  [4, 'copy', 'aac'],
  [4, 'hksv', 'opus'],
  [4, 'hksv', 'aac'],
  [4, 'hksv', 'aac', 2336],
  [4, 'copy', 'opus', -40, 'audio'],
  [4, 'copy', 'opus', 40, 'video'],
  [4, 'hksv', 'opus', -40, 'audio'],
  [4, 'hksv', 'opus', 40, 'video'],
]) {
  test(
    (codec === 'hksv'
      ? 'FFmpeg ' + audioCodec + ' RTP input produces decodable VFR H264/AAC fragmented MP4 at delivery rate ' + rate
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
      (audioGap === true ? ' with a one-second source audio gap' : '') +
      (audioGap === 'repeated' ? ' with repeated short source audio gaps and a timed tone' : '') +
      (commonOffset > 0 ? ' with a ' + commonOffset + ' ms shared startup offset' : ''),
    { skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false, timeout: 20000 },
    async (context) => {
      let video = reordered === true ? bFrameVideo().units : videoFrames({ markerFrame: commonOffset > 0 ? 60 : undefined });
      let encodedAAC = audioCodec === 'aac' ? aacFrames(audioGap === 'repeated' || commonOffset > 0) : undefined;
      let output = new RTPMuxer({ audio: { codec: audioCodec, sampleRate: 48000, channels: encodedAAC === undefined ? 2 : 1 } });
      if (encodedAAC !== undefined) {
        output.configureAudio(encodedAAC[0]);
      }
      await output.prepare();
      if (commonOffset > 0) {
        // Match an epoch established from retained media before the decoder-safe
        // starting IDR. Both tracks retain the time skipped during keyframe recovery.
        output.setSourceEpoch(0);
      }
      context.after(() => output.close());
      let manager = codec === 'hksv' ? new FFmpeg(binary) : undefined;
      let managed = manager?.startRecording({
        id: 'media-test',
        input: output.input,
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
              audioCodec === 'aac' ? '+genpts' : '+genpts+nofillin',
              '-flags',
              'low_delay',
              '-copyts',
              '-rtsp_transport',
              'tcp',
              '-analyzeduration',
              '500000',
              '-i',
              output.input.url,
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
      let audioOnset = undefined;
      let videoMarkerIndex = undefined;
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
      assert.equal(output.blocked('video'), false, 'FFmpeg never completed PLAY: ' + stderr);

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
      if (encodedAAC !== undefined) {
        for (let index = 0; index < encodedAAC.length; index++) {
          events.push({ type: 'audio', data: encodedAAC[index], timestamp: audioOffset + (index * 1024 * 1000) / 48000 });
        }
      } else {
        for (let timestamp = audioOffset; timestamp < 6000; timestamp += 20) {
          events.push({ type: 'audio', data: opusSilence, timestamp });
        }
      }
      // Missing audio must leave its source-time hole in the saved recording;
      // concatenating the remaining samples makes all later sounds play early.
      if (audioGap !== false) {
        for (let index = events.length - 1; index >= 0; index--) {
          let event = events[index];
          if (
            event.type === 'audio' &&
            (audioGap === true
              ? event.timestamp >= 2000 && event.timestamp < 3000
              : event.timestamp >= 500 && event.timestamp < 3500 && event.timestamp % 500 < 40)
          ) {
            events.splice(index, 1);
          }
        }
      }
      // Delay one track's delivery without changing its source clock. Its first
      // frame then arrives after the other track established a later RTP epoch.
      let deliveryTime = {};
      for (let event of events) {
        event.timestamp += commonOffset;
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
          output.writeAudio(event.data, event.timestamp);
        }
        output.tick();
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
        if (commonOffset > 0) {
          // A late shared start can produce repeated startup pictures. Measure
          // the actual black-to-white marker, rather than assuming the first
          // displayed frame marks the start of source motion.
          let marker = spawnSync(
            binary,
            [
              '-hide_banner',
              '-loglevel',
              'error',
              '-i',
              'pipe:0',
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
              'pipe:1',
            ],
            { input: file, timeout: 10000, maxBuffer: 1024 * 1024 },
          );
          assert.equal(marker.status, 0, marker.stderr?.toString());
          videoMarkerIndex = marker.stdout.findIndex((value) => value > 200);
          assert.ok(videoMarkerIndex >= 0, 'The video flash marker is missing');
        }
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
        if (audioOffset > 1000 || (audioGap !== false && audioCodec === 'aac') || commonOffset > 0) {
          // Measure actual decoded tone placement, not just playable tracks or
          // equal start timestamps: fragmented MP4 can hide a lost audio offset.
          let pcm = spawnSync(
            binary,
            ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-map', '0:a:0', '-ar', '16000', '-ac', '1', '-f', 's16le', 'pipe:1'],
            { input: file, timeout: 10000, maxBuffer: 4 * 1024 * 1024 },
          );
          assert.equal(pcm.status, 0, pcm.stderr?.toString());
          if (audioGap === true) {
            let peak = (start, end) => {
              let value = 0;
              for (let sample = Math.round(start * 16000); sample < Math.round(end * 16000); sample++) {
                value = Math.max(value, Math.abs(pcm.stdout.readInt16LE(sample * 2)));
              }
              return value;
            };
            assert.ok(peak(1.3, 1.6) > 1000, 'Tone before the source gap is missing');
            assert.ok(peak(2.3, 2.6) < 100, 'Source audio gap was collapsed instead of retained as silence');
            assert.ok(peak(3.3, 3.6) > 1000, 'Tone after the source gap is missing');
          }
          for (let offset = 0; offset + 2 <= pcm.stdout.length; offset += 2) {
            if (Math.abs(pcm.stdout.readInt16LE(offset)) > 1000) {
              audioOnset = offset / (2 * 16000);
              break;
            }
          }
        }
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
        if (commonOffset > 0) {
          let markerOffset = audioOnset + decoded[1][0] - decoded[0][videoMarkerIndex];
          context.diagnostic('Decoded audio/flash marker offset=' + markerOffset + ' seconds');
          assert.ok(Math.abs(markerOffset - audioOffset / 1000) < 0.05, 'Startup offset separated the A/V markers: ' + markerOffset);
        }
        if (audioGap === 'repeated') {
          // Edit-list-free MP4 extends the first video sample to carry AAC
          // startup delay. Compare matching source times rather than treating
          // that first sample as the origin of every later video timestamp.
          let markerIndex = events.filter((event) => event.type === 'video').findIndex((event) => event.timestamp >= commonOffset + 4000);
          assert.ok(markerIndex >= 0, 'The four-second source video frame is missing');
          let relativeOnset = audioOnset + decoded[1][0] - decoded[0][markerIndex];
          context.diagnostic('Tone offset from the four-second video frame=' + relativeOnset);
          // The generated ADTS fixture retains one source AAC priming block.
          assert.ok(
            Math.abs(relativeOnset - audioOffset / 1000 - 1024 / 48000) < 0.05,
            'The four-second tone moved relative to video: ' + relativeOnset,
          );
        }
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
        if (audioOffset > 1000) {
          assert.equal(typeof audioOnset, 'number');
          assert.ok(
            Math.abs(audioOnset - decoded[0][0] - audioOffset / 1000) < 0.15,
            'Lost source audio offset: tone=' + audioOnset + ' video=' + decoded[0][0],
          );
        }
        assert.equal(decoded[1].length > 70, true);
        assert.equal(decoded[0].at(-1) > 5.5 && decoded[1].at(-1) > 5.5, true);
        return;
      }
      assert.equal(decoded[0].length >= 70, true, 'Too few decoded video frames: ' + decoded[0].length);
      assert.equal(decoded[1].length > 200, true, 'Too few decoded audio packets: ' + decoded[1].length);
      // FFmpeg can synthesize zero PTS for the first copied H264 frame when
      // audio started first and video begins before the shared epoch. Check the
      // established offset from the next video frame as well as ongoing timing;
      // this receiver bootstrap behaviour is separate from rejecting the track.
      // The RTP H264 parser may leave the first copied picture's PTS unset
      // while learning B-frame delay. Decoded output must still start at zero;
      // validate all established copy timestamps against the encoder's PTS.
      let missingFirstPTS = reordered === true && codec === 'copy' && decoded[0][0] === -(2 ** 63) / 90000;
      let videoStart =
        missingFirstPTS === true
          ? decoded[0][1] - bFrameVideo().times[1] / 1000
          : lateTrack === 'video'
            ? decoded[0][1] - 0.1
            : decoded[0][0];
      assert.equal(
        Math.abs(decoded[1][0] - videoStart - audioOffset / 1000) < 0.003,
        true,
        'Lost A/V offset: video=' + videoStart + ' audio=' + decoded[1][0],
      );
      if (reordered === true) {
        assert.equal(decoded[0].length, 90, 'all B-frames and references must survive');
        if (codec === 'copy') {
          assert.deepEqual(
            decoded[0].slice(missingFirstPTS === true ? 1 : 0).map((time) => Math.round((time - videoStart) * 90000)),
            bFrameVideo()
              .times.slice(missingFirstPTS === true ? 1 : 0)
              .map((time) => Math.round(time * 90)),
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

for (let [sourceAudio, tier, inputSize, expectedSize, sourceVideo = 'h264'] of [
  ['opus', { id: 1, width: 1600, height: 1200, bitrate: 1700, frameRate: 30 }, '1152x864', '1152x864'],
  ['opus', { id: 1, width: 1200, height: 1600, bitrate: 1700, frameRate: 30 }, '480x640', '480x640'],
  ['opus', { id: 1, width: 1440, height: 1440, bitrate: 1700, frameRate: 30 }, '720x720', '720x720'],
  ['opus', { id: 3, width: 480, height: 480, bitrate: 180, frameRate: 15 }, '720x720', '480x480'],
  ['opus', { id: 3, width: 320, height: 240, bitrate: 180, frameRate: 15 }, '640x480', '320x240'],
  ['aac', { id: 3, width: 320, height: 240, bitrate: 180, frameRate: 15 }, '160x90', '160x90'],
  ['opus', { id: 3, width: 320, height: 240, bitrate: 180, frameRate: 15 }, '1920x1080', '320x180', 'h265'],
]) {
  test(
    'modern HEVC tier ' + tier.id + ' at ' + tier.width + 'x' + tier.height + ' carries decodable video and Opus from ' +
      sourceAudio + ' and ' + sourceVideo,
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
      let transport = new StreamTransport();
      Object.assign(transport.audio, { codec: sourceAudio, sampleRate: 48000, channels: 1 });
      transport.video.codec = 'h264';
      transport.video.codecPending = sourceVideo === 'h265';
      transport.open = async () => transport.setState(StreamTransport.STATE.READY);
      transport.close = async () => transport.setState(StreamTransport.STATE.CLOSED);
      let debug = inputSize === '1152x864';
      let device = { online: true, streaming_enabled: true, audio_enabled: true };
      let streamer = new Streamer('modern-media', device, { transport, ffmpegDebug: debug });
      context.after(async () => {
        await streamer.stopEverything();
        await manager.shutdown();
      });
      let frames = sourceVideo === 'h265'
        ? [await readFile(new URL('../src/res/Nest_camera_off.h265', import.meta.url))]
        : videoFrames({ size: inputSize });
      let audio = sourceAudio === 'aac' ? aacFrames() : undefined;
      let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'tier', options: { includeAudio: true } });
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
        // Allow FFmpeg to ask for SDP before the first primary RTP packet selects HEVC.
        await delay(250);
        transport.video.codec = sourceVideo;
        transport.video.codecPending = false;
        transport.consumer.videoCodec(sourceVideo);
      }
      let now = Date.now();
      let sample = 0;
      let step = audio === undefined ? 20 : 1024 / 48;
      // Change cadence without dropping any H.264 reference frames. Low tiers must also cap 30 fps input.
      let elapsed = 0;
      for (let i = 0; elapsed < 5000 && handle.active === true; i++) {
        await delay(Math.max(0, now + elapsed - Date.now()));
        let data = sourceVideo === 'h265' ? frames[0] : frames[i % 60];
        let keyFrame = sourceVideo === 'h265' || i % 30 === 0;
        // Alternate 1 ms early frames at 30 fps, including after the slower sections.
        let early = i < 30 ? i % 2 : i >= 55 ? (i - 55) % 2 : 0;
        transport.emitMedia({ type: 'video', codec: sourceVideo, data, keyFrame, timestamp: now + elapsed - early });
        while (sample * step <= elapsed) {
          transport.emitMedia({ type: 'audio', codec: sourceAudio, data: audio?.[sample] ?? opusSilence, timestamp: now + sample * step });
          sample++;
        }
        elapsed += 1000 / (i < 30 ? 30 : i < 45 ? 15 : i < 55 ? 10 : 30);
      }
      assert.equal(handle.active, true, handle.diagnosticLines.join(' '));
      let bytes = Buffer.concat(chunks);
      assert.ok(bytes.includes('hvc1') && bytes.includes('Opus') && bytes.includes('prft'), handle.diagnosticLines.join(' '));
      let decoded = spawnSync(
        binary,
        [
          '-v', 'info', '-xerror', '-i', 'pipe:0', '-map', '0:v', '-map', '0:a', '-vf', 'showinfo',
          '-fps_mode', 'passthrough', '-f', 'framemd5', 'pipe:1',
        ],
        { input: bytes, timeout: 5000 },
      );
      assert.equal(decoded.status, 0, decoded.stderr.toString());
      assert.ok(decoded.stdout.toString().includes('#dimensions 0: ' + expectedSize));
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
    let transport = new StreamTransport();
    Object.assign(transport.audio, { codec: 'opus', sampleRate: 48000, channels: 1 });
    transport.open = t.mock.fn(async () => transport.setState(StreamTransport.STATE.READY));
    transport.close = async () => transport.setState(StreamTransport.STATE.CLOSED);
    camera.streamer = new Streamer('test', data, { transport });
    camera.controller.updateSourceState('available');
    t.after(() => camera.remove());
    // HAP's internal tier table stands in for remote HomeKit clients. No accessory is published.
    let table = [...camera.controller.tierTables.values()][0];
    let start = t.mock.method(camera.ffmpeg, 'startTier');
    let failures = 0;
    let received = [0, 0, 0, 0];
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
          take() {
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
        transport.setState(StreamTransport.STATE.RECONNECTING);
        transport.setState(StreamTransport.STATE.READY);
      }
    }

    assert.ok(received.slice(1).every((count, index) => count > beforeReconnect[index + 1]));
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
    assert.deepEqual([keyframe.width, keyframe.height], [1152, 864]);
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

for (let duration of [20, 40]) {
  test('modern Opus talkback delivers decodable Speex from ' + duration + ' ms packets', {
    skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false,
    timeout: 10000,
  }, async (context) => {
    let manager = new FFmpeg(binary);
    assert.equal(manager.supportsTalkback('opus', 'speex'), true);
    let transport = new NexusTalk({ uuid: 'talkback-test' });
    let streamer = new Streamer('talkback-test', { online: true, streaming_enabled: true, audio_enabled: true }, { transport });
    context.after(async () => {
      await streamer.stopEverything();
      await manager.shutdown();
    });
    let packets = [];
    context.mock.method(transport, 'doSendAudio', (packet) => packets.push(packet));
    transport.setState(StreamTransport.STATE.READY);
    let ogg = [];
    context.mock.method(manager, 'start', (options) => {
      let handle = FFmpeg.prototype.start.call(manager, options);
      handle.stdout.on('data', (chunk) => ogg.push(chunk));
      return handle;
    });
    let source = spawnSync(binary, [
      '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.8', '-c:a', 'libopus',
      '-b:a', '16k', '-frame_duration', String(duration), '-f', 'ogg', 'pipe:1',
    ], { timeout: 3000 });
    assert.equal(source.status, 0, source.stderr.toString());
    let audio = new OggParser().read(source.stdout).exportSegments().slice(2);
    let sink = streamer.startOpusTalkback(manager);
    for (let [index, frame] of audio.entries()) {
      let header = Buffer.alloc(12);
      header[0] = 128;
      header[1] = 110;
      header.writeUInt16BE(index, 2);
      header.writeUInt32BE(index * duration * 48, 4);
      sink.write(Buffer.concat([header, frame]));
      await delay(duration);
    }
    await delay(100);
    sink.close();
    assert.equal(packets.pop()?.length, 0);
    assert.ok(packets.length >= 6, 'Speex packets must arrive while the speaker is active');
    let encoded = Buffer.concat(ogg);
    // The converter requests one packet per page. A single Speex packet can span several 255-byte segments.
    let pages = new OggParser().read(encoded).pages.slice(2);
    assert.deepEqual(packets, pages.map((page) => Buffer.concat(page.segments)));
    let decoded = spawnSync(binary, ['-v', 'error', '-f', 'ogg', '-i', 'pipe:0', '-f', 's16le', 'pipe:1'], {
      input: encoded, timeout: 3000,
    });
    assert.equal(decoded.status, 0, decoded.stderr.toString());
    assert.ok(decoded.stdout.length >= 16000 && decoded.stdout.some((byte) => byte !== 0));
  });
}

for (let videoCodec of ['h264', 'h265']) {
  test('modern audio-first RTSP supplies nominal FPS and preserves variable ' + videoCodec + ' copy timing', {
    skip: binary === undefined ? 'Set FFMPEG_TEST_BINARY for real media checks' : false,
    timeout: 10000,
  }, async (context) => {
    let ready = Promise.withResolvers();
    let output = new RTPMuxer({
      videoCodec, videoFrameRate: 30, audio: { codec: 'opus', sampleRate: 48000, channels: 1 }, onReady: ready.resolve,
    });
    context.after(() => output.close());
    await output.prepare();
    let frames = videoCodec === 'h264' ? videoFrames() : [await readFile(new URL('../src/res/Nest_camera_off.h265', import.meta.url))];
    let child = spawn(binary, [
      '-hide_banner', '-nostats', '-probesize', '32', '-analyzeduration', '200000', '-copyts',
      '-fflags', '+discardcorrupt+genpts+nofillin', '-rtsp_transport', 'tcp', '-i', output.input.url,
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
    await Promise.race([ready.promise, closed]);
    assert.equal(output.blocked('video'), false);
    // Opus alone exhausts the small probing budget before FFmpeg sees an SPS.
    for (let time = 0; time < 300; time += 20) {
      output.writeAudio(opusSilence, time);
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
    // Exclude the initial packet, whose PTS may be absent during RTSP startup.
    assert.deepEqual(pts.slice(1).map((time) => time - pts[1]), times.slice(1).map((time) => (time - times[1]) * 90));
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
  let packets = [];
  let output = new RTPMuxer({
    videoCodec: 'h265',
    writePacket: (data, metadata) => {
      if (metadata.kind === 'rtp') {
        packets.push(data);
      }
    },
  });
  context.after(() => output.close());
  let state = {};
  let received = [];
  let frame = [];
  let timestamp = 0;
  for (let unit of units) {
    frame.push(H265.NALUS.START_CODE, unit.data);
    if (unit.type >= 32) {
      continue;
    }
    output.writeVideo(Buffer.concat(frame), timestamp / 90);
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
  let decoded = [];
  let fragments = {};
  for (let packet of packets) {
    let payload = packet.subarray(12);
    if (payload[0] >> 1 === H265.NALUS.TYPES.FU) {
      let result = H265.acceptFu(fragments, payload, { sequenceNumber: packet.readUInt16BE(2), rtpTimestamp: packet.readUInt32BE(4) });
      assert.equal(result.ok, true);
      if (result.complete === true) {
        decoded.push(result.data);
      }
    } else {
      decoded.push(payload);
    }
  }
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
