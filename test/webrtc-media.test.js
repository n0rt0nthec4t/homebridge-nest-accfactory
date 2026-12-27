import { importSource } from './helpers/import-source.js';
// Verify transport lifecycle, media health, metadata and bounded RTP jitter release without network I/O.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Buffer } from 'node:buffer';
import H264 from '../src/camera/h264.js';
import { sequenceParameterSet } from './helpers/h264-fixtures.js';

let { default: WebRTC } = await importSource(new URL('../src/camera/webrtc.js', import.meta.url));

test('two audio gaps before confirmation retain the original arrival offset', () => {
  let transport = new WebRTC();
  let clock = {};
  assert.equal(transport.audioClockAdjustment(clock, 0, 0, 0), 0);
  assert.equal(transport.audioClockAdjustment(clock, 20, 500, 500), 0);
  assert.equal(transport.audioClockAdjustment(clock, 40, 1000, 1000), 0);
  assert.equal(transport.audioClockAdjustment(clock, 200, 1160, 1160), 960);
});

for (let failure of ['reject', 'throw']) {
  test('consumer ' + failure + ' invalidates video references until an accepted keyframe, independently of audio', () => {
    let accepted = [];
    let reject = false;
    let transport = new WebRTC({
      consumer: {
        media(frame) {
          if (reject === true && frame.type === 'video') {
            if (failure === 'throw') {
              throw new Error('fixture');
            }
            return false;
          }
          accepted.push(frame.type);
        },
      },
    });
    let send = (keyFrame) =>
      transport.emitMedia({ type: 'video', codec: 'h264', keyFrame, nals: [Buffer.of(keyFrame ? 0x65 : 0x41, 0x81)] });
    assert.equal(send(true), true);
    reject = true;
    assert.equal(send(false), false);
    assert.equal(send(true), false);
    assert.equal(transport.emitMedia({ type: 'audio', codec: 'opus', data: Buffer.of(1) }), true);
    reject = false;
    assert.equal(send(false), false);
    assert.equal(send(true), true);
    assert.equal(send(false), true);
    assert.deepEqual(accepted, ['video', 'audio', 'video', 'video']);
  });
}

test('reconnect during a consumer callback cannot restore stale video readiness or statistics', () => {
  let transport = new WebRTC({ consumer: { media: () => transport.setState(WebRTC.STATE.RECONNECTING) } });
  assert.equal(transport.emitMedia({ type: 'video', keyFrame: true, nals: [Buffer.of(0x65, 1)] }), false);
  assert.equal(transport.decoderReady, false);
  assert.equal(transport.stats.media.videoFrames, 0);
});

test('reconnecting invalidates the accepted picture of the previous session', () => {
  let transport = new WebRTC();
  transport.emitMedia({ type: 'video', keyFrame: true, nals: [Buffer.of(0x65, 1)] });
  assert.equal(transport.decoderReady, true);
  transport.setState(WebRTC.STATE.RECONNECTING);
  assert.equal(transport.decoderReady, false);
});

test('transport lifecycle publishes each state once and resets session-learned metadata on reconnect', () => {
  let states = [];
  let transport = new WebRTC({ consumer: { active: () => true, state: (...args) => states.push(args) } });
  assert.equal(transport.setState('invalid'), false);
  for (let state of Object.values(WebRTC.STATE)) {
    let previous = transport.state;
    assert.equal(transport.setState(state, { reason: 'fixture' }), true);
    assert.equal(transport.state, state);
    assert.deepEqual(states.at(-1), [state, 'fixture', previous]);
    assert.equal(transport.setState(state), false);
  }
  assert.equal(states.length, 6);
  assert.equal(transport.stats.lifecycle.reconnectReasons.fixture, 1);
});
test('transport metadata is learned from SPS and source timing without duplicate complete-shape logs', (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 100000 });
  let frames = [];
  let logs = [];
  let transport = new WebRTC({ consumer: { media: (frame) => frames.push(frame) }, log: { debug: (...args) => logs.push(args) } });
  transport.video.codec = 'h264';
  let data = Buffer.concat([
    H264.NALUS.START_CODE,
    sequenceParameterSet({ widthMbs: 40, heightMbs: 23, crop: [0, 0, 0, 4] }),
    H264.NALUS.START_CODE,
    Buffer.from([0x65, 1]),
  ]);
  for (let index = 0; index <= 20; index++) {
    transport.emitMedia({ type: 'VIDEO', data, timestamp: 100000 + index * 40, keyFrame: index === 0 });
    context.mock.timers.tick(40);
  }
  assert.equal(transport.video.width, 640);
  assert.equal(transport.video.height, 360);
  assert.equal(Math.round(transport.video.fps), 25);
  assert.deepEqual(Object.keys(frames[0]).sort(), [
    'bytes',
    'codec',
    'config',
    'keyFrame',
    'nals',
    'timestamp',
    'type',
  ]);
  assert.equal(logs.length, 1);
  let nals = [sequenceParameterSet({ widthMbs: 80, heightMbs: 45 }), Buffer.of(0x65, 1)];
  transport.emitMedia({ type: 'video', timestamp: 101000, nals, keyFrame: true });
  assert.equal(logs.length, 2);
  context.mock.timers.tick(30000);
  for (let index = 1; index <= 20; index++) {
    transport.emitMedia({ type: 'video', timestamp: 101000 + index * 1000 / 15, nals, keyFrame: false });
  }
  assert.equal(logs.length, 3);
});
test('encoded audio derives bitrate and gap counters from emitted frames', (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 100000 });
  let frames = [];
  let transport = new WebRTC({ consumer: { media: (frame) => frames.push(frame) } });
  Object.assign(transport.audio, { codec: 'opus', sampleRate: 48000, channels: 2 });
  transport.emitMedia({ type: 'audio', data: Buffer.alloc(80), timestamp: 100000 });
  context.mock.timers.tick(200);
  transport.emitMedia({ type: 'audio', data: Buffer.alloc(80), timestamp: 100200 });
  assert.equal(transport.audio.bitrate, undefined, 'bitrate estimation waits for a full sampling window');
  context.mock.timers.tick(800);
  transport.emitMedia({ type: 'audio', data: Buffer.alloc(80), timestamp: 101000 });
  assert.equal(transport.audio.bitrate, 1920);
  assert.deepEqual(Object.keys(frames[0]).sort(), ['bytes', 'codec', 'data', 'keyFrame', 'samples', 'timestamp', 'type']);
  assert.equal(transport.stats.media.maxAudioGapMs, 800);
  assert.equal(transport.stats.media.largeAudioGaps, 2);
});
test('transport initializes diagnostic counters and contains failing consumer callbacks', async () => {
  let logs = [];
  let transport = new WebRTC({
    consumer: {
      media: () => {
        throw new Error('Fixture consumer failure');
      },
    },
    log: { debug: (...args) => logs.push(args) },
  });
  assert.deepEqual(transport.stats.media.videoDrops, {});
  assert.equal(transport.stats.media.keyframeRequests, 0);
  for (let invalid of [null, {}, { type: 'invalid', data: Buffer.from([1]) }, { type: 'audio', data: Buffer.alloc(0) }]) {
    transport.emitMedia(invalid);
  }
  transport.emitMedia({ type: 'audio', data: Buffer.of(248, 255, 254) });
  assert.equal(logs.length, 1);
  assert.equal(logs.every(([message]) => message.includes('failed')), true);
});

test('transport normalization preserves fractional source time and canonical codec metadata', () => {
  let frames = [];
  let transport = new WebRTC({ consumer: { media: (frame) => frames.push(frame) } });
  Object.assign(transport.audio, { codec: 'OPUS', sampleRate: 48000, channels: 1 });
  let data = Buffer.from([1]);
  let timestamps = Array.from({ length: 4 }, (_, index) => 100000 + (index * 1024 * 1000) / 48000);
  for (let timestamp of timestamps) {
    transport.emitMedia({ type: 'AUDIO', codec: '', data, timestamp });
  }
  assert.deepEqual(
    frames.map((frame) => frame.timestamp),
    timestamps,
  );
  assert.equal(
    frames.every((frame) => frame.type === 'audio' && frame.codec === 'opus' && frame.data === data),
    true,
  );
});

test('Opus packet timing reads 48 kHz samples and masks padding and VBR flags', () => {
  assert.equal(WebRTC.opusPacketSamples(Buffer.of(0x18)), 2880);
  assert.equal(WebRTC.opusPacketSamples(Buffer.of(0x69)), 1920);
  assert.equal(WebRTC.opusPacketSamples(Buffer.of(0x82)), 240);
  assert.equal(WebRTC.opusPacketSamples(Buffer.of(0x83, 0xf0)), 5760);
  for (let invalid of [undefined, Buffer.alloc(0), Buffer.of(0x83), Buffer.of(0x83, 0xc0), Buffer.of(0x83, 49)]) {
    assert.equal(WebRTC.opusPacketSamples(invalid), undefined);
  }
});

test('WebRTC derives Opus duration from the packet and rejects oversized audio before retention', () => {
  let frames = [];
  let transport = new WebRTC({ consumer: { media: (frame) => frames.push(frame) } });
  for (let data of [Buffer.of(0x82), Buffer.of(0x83, 0xf0), Buffer.of(0x83), Buffer.alloc(4 * 1024 * 1024 + 1)]) {
    transport.emitMedia({ type: 'audio', data, samples: 960 });
  }
  assert.deepEqual(frames.map((frame) => frame.samples), [240, 5760, undefined]);
  assert.equal(transport.stats.media.audioFrames, 3);
});

test('transport drops unresolved codecs and normalizes missing timing before emission', (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 100000 });
  let frames = [];
  let transport = new WebRTC({ consumer: { media: (frame) => frames.push(frame) } });
  let data = Buffer.from([0xf8, 0xff, 0xfe]);
  transport.audio.codec = undefined;
  transport.emitMedia({ type: 'audio', data });
  assert.deepEqual(frames, []);
  assert.equal(transport.stats.media.audioFrames, 0);
  transport.audio.codec = ' OPUS ';
  transport.emitMedia({ type: 'AUDIO', data, timestamp: NaN });
  transport.emitMedia({ type: 'audio', data, timestamp: 0.25 });
  assert.equal(frames[0].codec, 'opus');
  assert.equal(frames[0].timestamp, 100000);
  assert.equal(frames[1].timestamp, 0.25);
});

test('media statistics initialise and reset independently for each source', () => {
  let first = new WebRTC();
  let second = new WebRTC();
  let initial = structuredClone(second.stats.media);
  first.emitMedia({ type: 'audio', data: Buffer.of(0xf8, 0xff, 0xfe) });
  assert.equal(first.stats.media.audioFrames, 1);
  assert.deepEqual(second.stats.media, initial);
  first.setState(WebRTC.STATE.CONNECTING);
  assert.deepEqual(first.stats.media, initial);
  assert.notEqual(first.stats.media, second.stats.media);
  assert.notEqual(first.stats.media.videoDrops, second.stats.media.videoDrops);
});

test('slim frames retain source metadata learning and declared bitrate on the transport', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  let frames = [];
  let transport = new WebRTC({ consumer: { media: (frame) => frames.push(frame) } });
  Object.assign(transport.video, { codec: 'h264', width: 320, height: 240, bitrate: 2000000 });
  let data = Buffer.concat([
    H264.NALUS.START_CODE,
    sequenceParameterSet({ widthMbs: 80, heightMbs: 45 }),
    H264.NALUS.START_CODE,
    Buffer.of(0x68, 2),
    H264.NALUS.START_CODE,
    Buffer.from([0x65, 1]),
  ]);
  transport.emitMedia({ type: 'video', data, keyFrame: true, timestamp: 100000 });
  assert.equal(transport.video.width, 1280);
  assert.equal(transport.video.height, 720);
  t.mock.timers.tick(2000);
  transport.emitMedia({ type: 'video', data, keyFrame: true, timestamp: 102000 });
  assert.equal(transport.video.bitrate, 2000000);
  assert.deepEqual(
    frames[0].nals,
    H264.getNALUnits(data).map((nal) => nal.data),
  );
  assert.equal(frames[0].startNals, frames[0].nals);
  assert.deepEqual(Object.keys(frames[0]).sort(), [
    'bytes',
    'codec',
    'config',
    'keyFrame',
    'nals',
    'startNals',
    'timestamp',
    'type',
  ]);
});

test('inferred FPS waits for a startup sample instead of logging the first sparse interval', (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 100000 });
  let frames = [];
  let logs = [];
  let transport = new WebRTC({ consumer: { media: (frame) => frames.push(frame) }, log: { debug: (...args) => logs.push(args) } });
  transport.video.codec = 'h264';
  let nals = [sequenceParameterSet({ widthMbs: 80, heightMbs: 45 }), Buffer.from([0x65, 1])];
  let timestamps = [100000, 100000 + 1000 / 3];
  for (let index = 1; index <= 19; index++) {
    timestamps.push(100000 + 1000 / 3 + (index * 1000) / 30);
  }
  for (let [index, timestamp] of timestamps.entries()) {
    transport.emitMedia({ type: 'video', timestamp, nals, keyFrame: true });
    if (index < 20) {
      assert.equal(logs.length, 0);
      assert.equal(transport.video.fps, undefined);
    }
  }
  assert.equal(logs.length, 1);
  assert.equal(logs[0][2], '1280x720 @ 30fps');
  assert.deepEqual(
    frames.map((frame) => frame.timestamp),
    timestamps,
    'FPS reporting must not retime source frames',
  );
  transport.setState(WebRTC.STATE.RECONNECTING);
  logs.length = 0;
  transport.emitMedia({ type: 'video', timestamp: 200000, nals, keyFrame: true });
  transport.emitMedia({ type: 'video', timestamp: 200040, nals, keyFrame: true });
  assert.equal(logs.length, 0);
  assert.equal(transport.video.fps, undefined, 'a replacement source must collect its own startup sample');
});

test('source FPS ignores brief gaps and follows sustained cadence changes', (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 100000 });
  let logs = [];
  let transport = new WebRTC({ log: { debug: (...args) => logs.push(args[2]) } });
  transport.video.codec = 'h264';
  let nals = [sequenceParameterSet({ widthMbs: 80, heightMbs: 45 }), Buffer.from([0x65, 1])];
  let send = (timestamp) => transport.emitMedia({ type: 'video', timestamp, nals, keyFrame: true });
  for (let index = 0; index <= 20; index++) {
    send(100000 + (index - 20) * 1000 / 30);
  }
  context.mock.timers.tick(30000);
  send(100200);
  assert.equal(Math.round(transport.video.fps), 30);
  for (let index = 1; index <= 54; index++) {
    send(100200 + index * 1000 / 30);
  }
  assert.equal(transport.video.fps, 30);
  assert.deepEqual(logs, ['1280x720 @ 30fps']);

  // A real rate change must be learned even when all frames arrive in a burst.
  for (let index = 1; index <= 30; index++) {
    send(102000 + index * 1000 / 15);
  }
  assert.equal(transport.video.fps, 15);
  assert.deepEqual(logs, ['1280x720 @ 30fps', '1280x720 @ 15fps']);

  // A source interruption must not count as time spent producing frames.
  send(110000);
  assert.equal(transport.video.fps, 15);
  for (let index = 1; index <= 60; index++) {
    send(110000 + index * 1000 / 30);
  }
  assert.equal(transport.video.fps, 30);
});

test('source FPS preserves fractional cadence through startup gaps and resolution changes', () => {
  let frames = [];
  let transport = new WebRTC({ consumer: { media: (frame) => frames.push(frame) } });
  transport.video.codec = 'h264';
  let timestamps = [];
  let timestamp = 100000;
  for (let widthMbs of [40, 120, 160]) {
    let nals = [sequenceParameterSet({ widthMbs, heightMbs: Math.ceil(widthMbs * 9 / 16) }), Buffer.of(0x65, 1)];
    for (let index = 0; index < 20; index++) {
      timestamp += (index === 4 || index === 13 ? 3 : 1) * 1001 / 30;
      timestamps.push(timestamp);
      transport.emitMedia({ type: 'video', timestamp, nals, keyFrame: true });
    }
    if (widthMbs !== 40) {
      assert.ok(Math.abs(transport.video.fps - 30000 / 1001) < 0.001);
    }
  }
  assert.deepEqual(frames.map((frame) => frame.timestamp), timestamps);

  let nals = [sequenceParameterSet({ widthMbs: 160, heightMbs: 90 }), Buffer.of(0x65, 1)];
  for (let index = 0; index <= 20; index++) {
    transport.emitMedia({ type: 'video', timestamp: 200000 + index * 1000 / 60, nals, keyFrame: true });
  }
  assert.equal(transport.video.fps, 60);
});

test('ordinary camera logs keep source format and recovery without routine session details', () => {
  let logs = [];
  let transport = new WebRTC({
    uuid: 'private-device',
    description: 'Front Door',
    log: { debug: (...args) => logs.push(args) },
  });
  for (let state of [WebRTC.STATE.CONNECTING, WebRTC.STATE.CONNECTED, WebRTC.STATE.READY]) {
    transport.setState(state, { sessionId: 'private-session' });
  }
  let nals = [sequenceParameterSet({ widthMbs: 72, heightMbs: 54 }), Buffer.of(0x65, 1)];
  for (let index = 0; index <= 20; index++) {
    transport.emitMedia({ type: 'video', timestamp: 100000 + index * 1000 / 30, nals, keyFrame: index === 0 });
  }
  transport.setState(WebRTC.STATE.RECONNECTING, { reason: 'timeout' });
  assert.deepEqual(logs.map((line) => line.slice(1)), [
    ['is', '1152x864 @ 30fps', 'Front Door'],
    ['reconnecting', 'Front Door', ' (timeout)'],
  ]);
  transport.ffmpegDebug = true;
  transport.setState(WebRTC.STATE.CONNECTED, { sessionId: 'private-session' });
  assert.equal(logs.length, 3);
  assert.doesNotMatch(JSON.stringify(logs), /private-/);
});

test('frame-only H264 declarations match the default RTP endpoint and reject malformed or conflicting media', () => {
  let frames = [];
  let transport = new WebRTC({ consumer: { media: (frame) => frames.push(frame) } });
  let picture = Buffer.of(0x65, 1);
  transport.emitMedia({ type: 'video', codec: 'H264', nals: [picture], keyFrame: true });
  transport.emitMedia({ type: 'video', codec: 'h265', nals: [Buffer.of(38, 1, 0xaa)] });
  for (let nal of [null, Buffer.alloc(0), Buffer.of(0xff), Buffer.of(28, 1)]) {
    transport.emitMedia({ type: 'video', codec: 'h264', nals: [nal] });
  }
  transport.emitMedia({ type: 'video', codec: 'h264', nals: [picture], codecConfig: { sps: 'invalid' } });
  assert.equal(frames.length, 1);
  assert.equal(frames[0].codec, 'h264');
  assert.equal(frames[0].nals[0], picture);
});

test('decoder configuration stays with the originating transport and resets on reconnect', () => {
  let frames = [];
  let first = new WebRTC({ consumer: { media: (frame) => frames.push(frame) } });
  let second = new WebRTC({ consumer: { media: (frame) => frames.push(frame) } });
  let picture = Buffer.of(0x65, 1);
  let sps = sequenceParameterSet({ widthMbs: 40, heightMbs: 23 });
  let send = (source, ...nals) => source.emitMedia({ type: 'video', codec: 'h264', nals, keyFrame: true });
  send(first, sps, Buffer.of(0x68, 1), picture);
  send(second, picture);
  send(first, picture);
  first.video.codec = 'h265';
  first.emitMedia({ type: 'video', nals: [Buffer.of(38, 1, 0xaa)] });
  assert.equal(frames.length, 3, 'changing the codec requires a new transport generation');
  first.video.codec = 'h264';
  first.setState(WebRTC.STATE.RECONNECTING);
  send(first, picture);
  assert.equal(frames[0].config.sps, sps);
  assert.equal(frames[1].config, undefined);
  assert.equal(frames[2].config, frames[0].config);
  assert.equal(frames[3].config, undefined);
});

test('H264 bitrate follows larger pictures and starts fresh after reconnect', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  let transport = new WebRTC();
  for (let size of [100, 100, 1000]) {
    let nals = [sequenceParameterSet({ widthMbs: 40, heightMbs: 23 }), Buffer.of(0x68, 2), Buffer.alloc(size, 0x65)];
    assert.equal(transport.emitMedia({ type: 'video', nals, keyFrame: true }), true);
    t.mock.timers.tick(1000);
  }
  assert.ok(transport.video.bitrate > 4800);
  transport.setState(WebRTC.STATE.RECONNECTING);
  assert.equal(transport.video.bitrate, undefined);
});
