// Test the shared source/output lifecycle with real Streamer and an injected transport; no sockets or FFmpeg.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { importSource } from './helpers/import-source.js';
let { default: WebRTC } = await importSource(new URL('../src/camera/webrtc.js', import.meta.url));
import { sequenceParameterSet } from './helpers/h264-fixtures.js';
import H264 from '../src/camera/h264.js';
import H265 from '../src/camera/h265.js';
import MediaMuxer from '../src/camera/mediamuxer.js';
import MediaTimeline from '../src/camera/mediatimeline.js';

// Forward timer calls to Node's per-test fake clock while preserving the production source bytes.
let location = new URL('../src/camera/streamer.js', import.meta.url);
let timers =
  'data:text/javascript,' +
  encodeURIComponent(
    'import timers from "node:timers";' +
      'export function setInterval(...args) { return timers.setInterval(...args); }' +
      'export function clearInterval(...args) { return timers.clearInterval(...args); }' +
      'export function setTimeout(...args) { return timers.setTimeout(...args); }' +
      'export function clearTimeout(...args) { return timers.clearTimeout(...args); }',
  );
// Capture FFmpeg input without changing the production media clocks.
let muxerModule =
  'data:text/javascript,' +
  encodeURIComponent(
    'import MediaMuxer from ' +
      JSON.stringify(new URL('../src/camera/mediamuxer.js', import.meta.url).href) +
      ';import NutSink from ' + JSON.stringify(new URL('./helpers/nut-sink.js', import.meta.url).href) +
      ';export let hooks = { instances: [], prepare: undefined, close: undefined, send: undefined };' +
      'export default class extends MediaMuxer {' +
      'packets = []; sink = new NutSink();' +
      'constructor(settings) { super({ ...settings, audioControl: false, talkback: undefined });' +
      'this.settings = settings; hooks.instances.push(this); this.attach(this.sink);' +
      'this.sink.receive = frame => hooks.receive(this, frame); }' +
      'resume() { this.sink.writableNeedDrain = false; this.sink.emit("drain"); }' +
      'prepare() { return hooks.prepare?.(this) ?? super.prepare(); }' +
      'close() { let done = super.close(); return hooks.close?.(this, done) ?? done; }' +
      '}',
  );
let { hooks } = await import(muxerModule);
let splitVideo = H264.getNALUnits;
hooks.receive = (muxer, frame) => {
  let units = frame.track === 'video' ? splitVideo(frame.data).map((nal) => nal.data) : [frame.data];
  let accepted = true;
  for (let [index, data] of units.entries()) {
    let packet = { data, track: frame.track, timestamp: frame.timestamp, last: index === units.length - 1 };
    muxer.packets.push(packet);
    if (hooks.send?.(muxer, data, packet) === false) {
      accepted = false;
    }
  }
  return accepted;
};
let source = (await readFile(location, 'utf8'))
  .replace('from \'node:timers\'', 'from ' + JSON.stringify(timers))
  .replace('from \'./mediamuxer.js\'', 'from ' + JSON.stringify(muxerModule));
let { default: Streamer } = await importSource(location, source);
let nextID = 0;
class Transport extends WebRTC {
  calls = [];
  async open(signal, cameraIds) {
    this.calls.push(['open', signal, cameraIds]);
    this.setState(WebRTC.STATE.READY);
  }

  async close() {
    this.calls.push(['close']);
    this.setState(WebRTC.STATE.CLOSED);
  }

  async shutdown() {
    await super.shutdown();
    this.calls.push(['shutdown']);
  }

  update = async (options) => {
    this.calls.push(['update', options]);
    this.uuid = options.apiAccess?.resourceId ?? options.uuid ?? this.uuid;
  };
}
function setup(context, data = {}, options = {}, videoCodec = 'h264') {
  if (performance.now.mock === undefined) {
    context.mock.method(performance, 'now', () => Date.now());
  }
  hooks.instances = [];
  hooks.prepare = undefined;
  hooks.close = undefined;
  hooks.send = undefined;
  let transport = new Transport({ uuid: data.apiAccess?.resourceId ?? data.nest_google_device_uuid ?? 'DEVICE_CAMERA' });
  transport.video.codecPending = videoCodec === 'pending';
  transport.video.codec = transport.video.codecPending === true ? 'h264' : videoCodec;
  Object.assign(transport.audio, { codec: 'opus', sampleRate: 48000, channels: 2 });
  let streamer = new Streamer(
    'streamer-test-' + nextID++,
    {
      description: 'Camera',
      online: true,
      streaming_enabled: true,
      audio_enabled: true,
      nest_google_device_uuid: 'DEVICE_CAMERA',
      ...data,
    },
    { webrtc: transport, ...options },
  );
  context.after(() => streamer.stopEverything());
  return { streamer, transport };
}

// Step the fake clock so relative playout deadlines see elapsed scheduler ticks,
// rather than every interval callback observing the end of a large time jump.
function advance(context, milliseconds) {
  for (let elapsed = 0; elapsed < milliseconds; elapsed += 10) {
    context.mock.timers.tick(Math.min(10, milliseconds - elapsed));
  }
}

let keyframe = Buffer.from([0, 0, 0, 1, 0x65, 1]);
function addVideo(transport, timestamp = 100000, keyFrame = true) {
  return transport.emitMedia({
    type: 'video',
    codec: 'h264',
    timestamp,
    data: keyFrame === true ? keyframe : Buffer.from([0, 0, 0, 1, 0x61, 2]),
    keyFrame,
    codecConfig: keyFrame === true ? { sps: Buffer.from([0x67, 0x42]), pps: Buffer.from([0x68, 1]) } : undefined,
  });
}
function media(muxer, track = 'video') {
  return muxer.packets.filter((packet) => packet.track === track);
}

test('fallback video resources share parsed NALs without caching missing files or changing shared frames', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let warnings = [];
  let log = { info() {}, success() {}, warn: (...args) => warnings.push(args), error() {}, debug() {} };
  let exists = context.mock.method(fs, 'existsSync', () => false);
  setup(context, {}, { log });
  setup(context, {}, { log });
  assert.equal(warnings.length, 4, 'each streamer warns for every missing file');
  for (let warning of warnings) {
    assert.match(warning[0], /^Failed to load .* video resource/);
  }
  exists.mock.restore();

  let readFileSync = fs.readFileSync;
  let resourceReads = 0;
  context.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).endsWith('.h264') === true) {
      resourceReads++;
    }
    return readFileSync.call(fs, file, ...args);
  });
  let parse = context.mock.method(H264, 'getNALUnits');
  let { streamer: first } = setup(context, { online: false }, { log });
  let { streamer: second } = setup(context, { online: false }, { log });
  assert.equal(resourceReads, 2);
  assert.equal(parse.mock.callCount(), 2, 'parse each bundled frame only once');
  assert.equal(warnings.length, 4, 'previous misses must not prevent later loads');
  let originals = parse.mock.calls.map(({ result }) => result.map(({ data }) => Buffer.from(data)));

  let writes = context.mock.method(MediaMuxer.prototype, 'writeVideo');
  for (let streamer of [first, second]) {
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live' });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'record' });
  }
  for (let [index, flags] of [
    [0, { online: false, videoEnabled: true }],
    [1, { online: true, videoEnabled: false }],
  ]) {
    Object.assign(first, flags);
    Object.assign(second, flags);
    let start = writes.mock.callCount();
    let counts = hooks.instances.map((muxer) => media(muxer).length);
    advance(context, 100);
    let frames = writes.mock.calls.slice(start).map(({ arguments: args }) => args[0]);
    assert.ok(frames.length >= 4, 'both live and recording outputs receive fallback frames');
    for (let frame of frames) {
      assert.equal(frame, frames[0], 'all outputs share the parsed NAL array');
      assert.deepEqual(frame, originals[index], 'packetization preserves the original NAL bytes');
    }
    for (let [output, muxer] of hooks.instances.entries()) {
      let packets = media(muxer).slice(counts[output]);
      let types = packets.map(({ data }) => data[0] & 31);
      assert.ok(types.includes(7) === true && types.includes(8) === true, 'each output retains SPS and PPS');
    }
  }
  assert.equal(resourceReads, 2);
  assert.equal(parse.mock.callCount(), 2);
});

for (let [label, data] of [
  ['offline', { online: false }],
  ['disabled', { streaming_enabled: false }],
]) {
  test(label + ' output prepares RTP without opening an unavailable source', async (context) => {
    let { streamer, transport } = setup(context, data);
    let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live' });
    assert.deepEqual(Object.keys(output).sort(), ['fragments', 'start', 'stop']);
    assert.equal(typeof output.start, 'function');
    assert.equal(hooks.instances[0].sink.writable, true);
    assert.deepEqual(transport.calls, []);
    await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'live' });
    assert.equal(hooks.instances[0].closed, true);
  });
}
test('live and recording own independent RTP clocks while sharing one source', async (context) => {
  let { streamer, transport } = setup(context);
  let live = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live', options: { includeAudio: true } });
  let record = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'record' });
  assert.notEqual(live, record);
  assert.notEqual(hooks.instances[0], hooks.instances[1]);
  assert.equal(transport.calls.filter(([type]) => type === 'open').length, 1);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'live' });
  assert.equal(hooks.instances[0].closed, true);
  assert.equal(hooks.instances[1].closed, false);
  assert.equal(
    transport.calls.some(([type]) => type === 'close'),
    false,
  );
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_RECORD, { sessionID: 'record' });
  assert.equal(hooks.instances[1].closed, true);
  assert.equal(transport.calls.at(-1)[0], 'close');
});
test('duplicate starts reuse delivery and talkback, while conflicting types are rejected', async (context) => {
  let { streamer } = setup(context);
  let first = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same', options: { includeAudio: true } });
  let second = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
  assert.equal(first, second);
  assert.equal(hooks.instances.length, 1);
  assert.equal(await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'same' }), undefined);
});
test('only one recording consumer is created across different request ids', async (context) => {
  let { streamer } = setup(context);
  let first = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'first' });
  let second = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'second' });
  assert.equal(first, second);
  assert.equal(hooks.instances.length, 1);
});
for (let type of [Streamer.MESSAGE_TYPE.START_LIVE, Streamer.MESSAGE_TYPE.START_RECORD]) {
  test(type + ' waits for IDR and packetizes cached SPS/PPS with the bootstrap timestamp', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let { streamer, transport } = setup(context);
    await streamer.onMessage(type, { sessionID: 'decoder' });
    addVideo(transport, 100000, false);
    advance(context, 300);
    assert.deepEqual(media(hooks.instances[0]), []);
    addVideo(transport, 100300);
    advance(context, 500);
    let packets = media(hooks.instances[0]);
    assert.deepEqual(
      packets.map(({ data }) => data[0] & 31),
      [7, 8, 5],
    );
    assert.equal(new Set(packets.map(({ timestamp }) => timestamp)).size, 1);
    assert.equal(packets.at(-1).last, true);
    await streamer.stopEverything();
    let count = packets.length;
    advance(context, 1000);
    assert.equal(media(hooks.instances[0]).length, count);
  });
}
test('recording reads retained prebuffer while a later live view starts at the live edge', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context, {}, { bufferDuration: 8000 });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER, { options: {} });
  addVideo(transport, 100000);
  addVideo(transport, 100100, false);
  advance(context, 300);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'clip', options: { recordTime: 100000 } });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live' });
  advance(context, 500);
  assert.equal(media(hooks.instances[0]).length, 4);
  assert.deepEqual(media(hooks.instances[1]), []);
  addVideo(transport, 100800);
  advance(context, 500);
  assert.equal(media(hooks.instances[1]).length, 3);
});
test('a new Modern tier waits for fresh video and matching audio despite early buffering', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context, {}, { bufferDuration: 8000 });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  addVideo(transport, 100000);
  advance(context, 833);
  addVideo(transport, 100833, false);
  let request = context.mock.method(transport, 'requestKeyframe');
  let options = { tier: { id: 2, width: 1280, height: 720 }, includeAudio: true };
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'remote', options });
  let muxer = hooks.instances[0];
  transport.emitMedia({ type: 'audio', codec: 'opus', timestamp: 100840, data: Buffer.from([0xf8, 0xff, 0xfe]) });
  addVideo(transport, 100866, false);
  advance(context, 167);
  assert.deepEqual(muxer.packets, []);
  assert.equal(request.mock.callCount(), 1);

  addVideo(transport, 101000);
  transport.emitMedia({ type: 'audio', codec: 'opus', timestamp: 101000, data: Buffer.from([0xf8, 0xff, 0xfe]) });
  advance(context, 50);
  assert.equal(media(muxer).length, 3, 'SPS, PPS and the fresh IDR');
  assert.equal(media(muxer, 'audio').length, 1);
});

test('recording keeps preceding IDR and its audio in the pre-roll window', async (context) => {
  context.mock.method(performance, 'now', () => Date.now());
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context, {}, { bufferDuration: 8000 });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER, { options: {} });
  addVideo(transport, 100000);
  addVideo(transport, 100100, false);
  advance(context, 200);
  addVideo(transport, 100200);
  addVideo(transport, 100300, false);
  for (let timestamp of [100120, 100220, 100320]) {
    transport.emitMedia({ type: 'audio', codec: 'opus', timestamp, data: Buffer.from([0xf8, 0xff, 0xfe]) });
  }
  advance(context, 500);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, {
    sessionID: 'clip',
    options: { recordTime: 100100, includeAudio: true },
  });
  advance(context, 500);
  let packets = hooks.instances[0].packets;
  // Retain the earlier IDR and audio rather than shortening the requested pre-roll.
  assert.equal(media(hooks.instances[0], 'audio').length, 3);
  assert.deepEqual(
    packets.map(({ track }) => track),
    ['video', 'video', 'video', 'video', 'audio', 'video', 'audio', 'video', 'audio'],
  );
});

for (let [requested, selected, frames] of [
  [undefined, 100000, 4],
  [99900, 100000, 4],
  [100000, 100000, 4],
  [100100, 100000, 4],
  [100200, 100200, 2],
  [100201, 100200, 2],
  [101000, 100200, 2],
]) {
  test('recording selects retained IDR for requested time ' + requested, async (context) => {
    context.mock.method(performance, 'now', () => Date.now());
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let { streamer, transport } = setup(context, {}, { bufferDuration: 8000, ffmpegDebug: true });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
    addVideo(transport, 100000);
    addVideo(transport, 100100, false);
    advance(context, 200);
    addVideo(transport, 100200);
    addVideo(transport, 100300, false);
    for (let timestamp of [100020, 100120, 100220, 100320]) {
      transport.emitMedia({ type: 'audio', timestamp, data: Buffer.from([0xf8, 0xff, 0xfe]) });
    }
    let written = [];
    let writeVideo = MediaMuxer.prototype.writeVideo;
    context.mock.method(MediaMuxer.prototype, 'writeVideo', function (data, timestamp, bootstrap) {
      written.push(timestamp);
      return writeVideo.call(this, data, timestamp, bootstrap);
    });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, {
      sessionID: 'preceding-idr',
      options: { recordTime: requested, includeAudio: true },
    });
    advance(context, 500);
    assert.equal(written[0], selected);
    assert.equal(written.length, frames);
    let muxer = hooks.instances[0];
    assert.equal(media(muxer, 'audio').length, frames);
    assert.ok(Math.abs(media(muxer, 'audio')[0].timestamp / 48 - media(muxer)[0].timestamp / 90 - 20) < 0.001);
  });
}

for (let codec of ['opus']) {
  for (let lateAudio of [false, true]) {
    test('recording excludes pre-IDR ' + codec + ' regardless of arrival order: late=' + lateAudio, async (context) => {
      context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
      let { streamer, transport } = setup(context, {}, { bufferDuration: 8000, ffmpegDebug: true });
      transport.audio.codec = codec;
      let payload = Buffer.from([0xf8, 0xff, 0xfe]);
      await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
      addVideo(transport, 104100, false);
      addVideo(transport, 106000);
      addVideo(transport, 106200, false);
      let audio = (timestamp) => transport.emitMedia({ type: 'audio', timestamp, data: payload });
      audio(104000);
      if (lateAudio === false) {
        audio(105000);
        audio(106020);
      }
      await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, {
        sessionID: 'late-preroll',
        options: { recordTime: 104100, includeAudio: true },
      });
      advance(context, 400);
      let muxer = hooks.instances[0];
      if (lateAudio === true) {
        audio(105000);
        audio(106020);
        advance(context, 500);
      }
      assert.equal(media(muxer, 'audio').length, 1, 'late pre-IDR audio must be discarded just like buffered pre-IDR audio');
      assert.ok(Math.abs(media(muxer, 'audio')[0].timestamp / 48 - media(muxer)[0].timestamp / 90 - 20) < 0.001);
      context.diagnostic('Selected IDR is 1900ms after the requested cut; accepted audio must remain 20ms after that IDR');
    });
  }
}

for (let codec of ['opus']) {
  for (let [expire, videoDelay, phase = 'prepare'] of [
    [false, 0],
    [false, 200],
    [true, 0],
    [true, 200],
    [true, 0, 'before-first-write'],
    [true, 0, 'after-first-write'],
  ]) {
    test(
      'recording acquisition preserves A/V after new arrivals; codec=' +
        codec +
        ' expiry=' +
        expire +
        ' videoDelay=' +
        videoDelay +
        ' phase=' +
        phase,
      async (context) => {
        context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
        let { streamer, transport } = setup(context, {}, { bufferDuration: 2000, ffmpegDebug: true });
        transport.audio.codec = codec;
        let frameDuration = 20;
        let audio = Buffer.from([0xf8, 0xff, 0xfe]);
        await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
        let events = [];
        for (let group = 0; group < (expire === true ? 6 : 2); group++) {
          // Reference/B/B decode order has different PTS and delivery order.
          for (let offset of [0, 200, 66, 133, 400, 266, 333, 600, 466, 533, 800, 666, 733]) {
            events.push({ type: 'video', timestamp: 100000 + group * 1000 + offset, keyFrame: offset === 0, group });
          }
        }
        for (let index = 0; index * frameDuration < (expire === true ? 6000 : 2000); index++) {
          events.push({ type: 'audio', timestamp: 100000 + index * frameDuration });
        }
        let watermark = {};
        for (let event of events) {
          watermark[event.type] = Math.max(watermark[event.type] ?? -Infinity, event.timestamp);
          event.arrival = watermark[event.type] + (event.type === 'video' ? videoDelay : 0);
        }
        events.sort((left, right) => left.arrival - right.arrival);
        let arrival = 100000;
        context.mock.method(performance, 'now', () => arrival + Date.now() - 100000);
        let emit = (event) => {
          arrival = event.arrival;
          if (event.type === 'video') {
            transport.emitMedia({
              type: 'video',
              codec: 'h264',
              timestamp: event.timestamp,
              keyFrame: event.keyFrame,
              data: Buffer.from([0, 0, 0, 1, event.keyFrame === true ? 0x65 : 0x61, event.group + 1]),
              codecConfig: event.keyFrame === true ? { sps: Buffer.from([0x67, 0x42]), pps: Buffer.from([0x68, 1]) } : undefined,
            });
          } else {
            transport.emitMedia({ type: 'audio', timestamp: event.timestamp, data: audio });
          }
        };
        for (let event of events.filter((event) => event.arrival < 101000)) {
          emit(event);
        }
        let prepared = Promise.withResolvers();
        let release = Promise.withResolvers();
        hooks.prepare = async () => {
          prepared.resolve();
          await release.promise;
        };
        let starting = streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, {
          sessionID: 'acquiring',
          options: { recordTime: phase === 'after-first-write' ? 100000 : 100100, includeAudio: true },
        });
        await prepared.promise;
        let muxer = hooks.instances[0];
        let blocked = false;
        if (phase !== 'prepare') {
          release.resolve();
          await starting;
          if (phase === 'after-first-write') {
            advance(context, 400);
            assert.ok(media(muxer, 'audio').length > 0);
          }
          let original = muxer.blocked.bind(muxer);
          context.mock.method(muxer, 'blocked', (track) => blocked === true || original(track));
          blocked = true;
        }
        let audioBefore = media(muxer, 'audio').length;
        let videoBefore = media(muxer).length;
        // The timeline can move or evict the requested start while preparation
        // is pending. Retain original track timestamps through the new IDR.
        for (let event of events.filter((event) => event.arrival >= 101000)) {
          emit(event);
        }
        release.resolve();
        await starting;
        if (blocked === true) {
          advance(context, 1000);
          blocked = false;
          muxer.resume('video');
          muxer.resume('audio');
        }
        advance(context, phase === 'prepare' ? 1000 : 6500);
        let firstIDR = media(muxer)
          .slice(videoBefore)
          .find(({ data }) => (data[0] & 31) === 5);
        let firstVideoTime = expire === true ? 104000 : 100000;
        assert.equal(firstIDR.data[1], expire === true ? 5 : 1, 'recording must recover at the expected retained keyframe');
        let expectedAudio = events.filter((event) => event.type === 'audio' && event.timestamp >= firstVideoTime);
        let packets = media(muxer, 'audio');
        let relativeStart = packets[audioBefore].timestamp / 48 - firstIDR.timestamp / 90;
        assert.ok(Math.abs(relativeStart - (expectedAudio[0].timestamp - firstVideoTime)) < 0.001, 'acquisition shifted the track starts');
        assert.equal(packets.length, audioBefore + expectedAudio.length);
        let intervals = packets.slice(1).map((packet, index) => packet.timestamp - packets[index].timestamp);
        assert.equal(intervals.filter((ticks) => ticks > frameDuration * 48).length, audioBefore > 0 ? 1 : 0);
        assert.ok(intervals.every((ticks) => ticks >= frameDuration * 48));
        assert.equal(muxer.closed, false);
      },
    );
  }
}

test('VFR source intervals survive accelerated retained recording playback', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context, {}, { bufferDuration: 8000 });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER, { options: {} });
  addVideo(transport, 100000);
  addVideo(transport, 100100, false);
  addVideo(transport, 100150, false);
  advance(context, 2000);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'clip', options: { recordTime: 100000 } });
  advance(context, 500);
  let timestamps = media(hooks.instances[0])
    .filter(({ last }) => last === true)
    .map(({ timestamp }) => timestamp);
  assert.deepEqual(
    timestamps.slice(1).map((value, index) => (value - timestamps[index]) >>> 0),
    [9000, 4500],
  );
});
test('native Opus stays compressed for simultaneous live and recording consumers', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  Object.assign(transport.audio, { codec: 'opus', sampleRate: 48000, channels: 2 });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live', options: { includeAudio: true } });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'record', options: { includeAudio: true } });
  addVideo(transport);
  advance(context, 10);
  let payload = Buffer.from([0xf8, 0xff, 0xfe]);
  transport.emitMedia({ type: 'audio', codec: 'opus', timestamp: 100020, data: payload });
  advance(context, 500);
  for (let muxer of hooks.instances) {
    assert.deepEqual(media(muxer, 'audio')[0].data, payload);
  }
});
test('a blocked viewer finishes its current access unit without stalling another RTP viewer', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'slow' });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'fast' });
  let slow = hooks.instances[0];
  hooks.send = (muxer) => (muxer === slow ? false : true);
  addVideo(transport);
  addVideo(transport, 100100, false);
  advance(context, 1000);
  assert.equal(media(slow).length, 3);
  assert.equal(media(hooks.instances[1]).length, 4);
  advance(context, 1000);
  assert.equal(media(slow).length, 3);
  hooks.send = undefined;
  slow.resume('video');
  advance(context, 500);
  assert.equal(media(slow).length, 4);
});
test('a failed RTP sink retires only its own viewer', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'bad' });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'good' });
  hooks.send = (muxer) => {
    if (muxer === hooks.instances[0]) {
      throw new Error('Receiver failed');
    }
    return true;
  };
  addVideo(transport);
  advance(context, 1000);
  assert.equal(hooks.instances[0].closed, true);
  assert.equal(hooks.instances[1].closed, false);
  assert.equal(media(hooks.instances[1]).length, 3);
  assert.equal(streamer.isLiveStreaming(), true);
  assert.equal(
    transport.calls.some(([type]) => type === 'close'),
    false,
  );
});
for (let [label, data] of [
  ['offline', { online: false }],
  ['disabled', { streaming_enabled: false }],
]) {
  test(label + ' fallback uses HEVC parameter sets for an HEVC source', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let { streamer } = setup(context, data, {}, 'h265');
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'fallback' });
    advance(context, 100);
    assert.deepEqual(media(hooks.instances[0]).slice(0, 3).map(({ data }) => data[0] >> 1), [32, 33, 34]);
  });

  test(label + ' fallback emits H264 RTP with bounded delivery', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let { streamer } = setup(context, data);
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'fallback' });
    advance(context, 100);
    assert.equal(media(hooks.instances[0]).length > 0, true);
    let types = media(hooks.instances[0]).map(({ data }) => data[0] & 31);
    assert.equal(types.includes(7), true, 'fallback must preserve its SPS');
    assert.equal(types.includes(8), true, 'fallback must preserve its PPS');
    let muxer = hooks.instances[0];
    hooks.send = () => false;
    advance(context, 50);
    let count = media(muxer).length;
    advance(context, 100);
    assert.equal(media(muxer).length, count);
  });
}
test('a late HEVC selection binds shared live outputs and supplies matching snapshots and offline frames', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context, {}, {}, 'pending');
  let opening = Promise.withResolvers();
  context.after(() => opening.resolve());
  transport.open = async () => {
    transport.setState(WebRTC.STATE.CONNECTING);
    await opening.promise;
  };
  let starts = ['first', 'second'].map((sessionID) =>
    streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID, options: { waitForReady: 2000 } }),
  );
  await setImmediate();
  advance(context, 2000);
  await Promise.all(starts);
  assert.equal(hooks.instances.length, 2);
  assert.ok(hooks.instances.every((muxer) => muxer.blocked('video') === true));
  opening.resolve();
  await setImmediate();
  transport.video.codec = 'h265';
  transport.video.codecPending = false;
  transport.consumer.videoCodec('h265');
  transport.setState(WebRTC.STATE.READY);
  let source = await readFile(new URL('../src/res/Nest_camera_off.h265', import.meta.url));
  let headers = H265.getNALUnits(source).filter((unit) => unit.type >= 32 && unit.type <= 34).map((unit) => unit.data);
  transport.emitMedia({ type: 'video', nals: [...headers, Buffer.of(38, 1, 0xaa)], timestamp: 102000 });
  assert.equal(streamer.captureFrame().format, 'hevc');
  advance(context, 500);
  for (let muxer of hooks.instances) {
    assert.deepEqual(media(muxer).map(({ data }) => data[0] >> 1), [32, 33, 34, 19]);
  }
  await streamer.onUpdate({ online: false });
  advance(context, 100);
  for (let muxer of hooks.instances) {
    assert.deepEqual(media(muxer).slice(4, 7).map(({ data }) => data[0] >> 1), [32, 33, 34]);
  }
});

test('codec changes retire incompatible receivers while same-codec reconnects preserve them', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context, {}, {}, 'pending');
  let closed = context.mock.fn();
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  let start = () => streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'tier', options: { onClose: closed } });
  let first = await start();
  for (let codec of ['h265', 'h265', 'h264']) {
    transport.setState(WebRTC.STATE.CONNECTING);
    transport.video.codec = codec;
    transport.video.codecPending = false;
    transport.consumer.videoCodec(codec);
    transport.setState(WebRTC.STATE.READY);
    await setImmediate();
    assert.equal(hooks.instances[0].closed, codec === 'h264');
  }
  assert.equal(closed.mock.callCount(), 1);
  assert.equal(closed.mock.calls[0].arguments[1], 'video codec changed');
  await start();
  await first.stop();
  addVideo(transport);
  advance(context, 500);
  assert.deepEqual(media(hooks.instances[1]).map(({ data }) => data[0] & 31), [7, 8, 5]);
});

test('a pending video receiver can start fallback before any source RTP', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer } = setup(context, {}, {}, 'pending');
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'tier' });
  assert.equal(hooks.instances[0].blocked('video'), true);
  await streamer.onUpdate({ streaming_enabled: false });
  advance(context, 100);
  assert.deepEqual(media(hooks.instances[0]).slice(0, 2).map(({ data }) => data[0] & 31), [7, 8]);
});

test('talkback still forwards bytes and sends its end marker after inactivity', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  let sent = [];
  transport.sendAudio = async (data) => sent.push([...data]);
  let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
    sessionID: 'talk',
    options: { includeAudio: true, talkback: { port: 12001, payloadType: 110 } },
  });
  let startLive = context.mock.fn(() => []);
  output.start({ startLive }, {});
  let settings = startLive.mock.calls[0].arguments[0];
  assert.equal(settings.input, hooks.instances[0]);
  assert.equal(settings.ports, hooks.instances[0].ports);
  settings.talkback.write(Buffer.from([1, 2]));
  await streamer.onUpdate({ audio_enabled: false });
  settings.talkback.write(Buffer.from([3, 4]));
  advance(context, 1000);
  assert.deepEqual(sent, [[1, 2], []]);
  await streamer.stopEverything();
  advance(context, 2000);
  assert.deepEqual(sent, [[1, 2], []]);
});
for (let shutdown of [false, true]) {
  test('pending RTP preparation is cancelled by ' + (shutdown === true ? 'shutdown' : 'STOP'), async (context) => {
    let { streamer } = setup(context);
    let ready = Promise.withResolvers();
    hooks.prepare = () => ready.promise;
    let starting = streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
    await setImmediate();
    let old = hooks.instances[0];
    await (shutdown === true ? streamer.stopEverything() : streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'same' }));
    assert.equal(old.closed, true);
    hooks.prepare = undefined;
    let replacement = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
    ready.resolve();
    assert.equal(await starting, undefined);
    assert.equal(typeof replacement.start, 'function');
    assert.notEqual(hooks.instances[1], old);
    assert.equal(hooks.instances[1].closed, false);
  });
}
test('duplicate pending starts share one RTP preparation', async (context) => {
  let { streamer } = setup(context);
  let ready = Promise.withResolvers();
  hooks.prepare = () => ready.promise;
  let first = streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
  let second = streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
  await setImmediate();
  assert.equal(hooks.instances.length, 1);
  ready.resolve();
  assert.equal(await first, await second);
});
test('RTP preparation failure releases an unused source and allows retry', async (context) => {
  let { streamer, transport } = setup(context);
  hooks.prepare = () => Promise.reject(new Error('Bind failed'));
  await assert.rejects(streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live' }), /Bind failed/);
  assert.equal(hooks.instances[0].closed, true);
  assert.equal(transport.state, WebRTC.STATE.CLOSED);
  hooks.prepare = undefined;
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live' });
  assert.equal(hooks.instances[1].closed, false);
});
test('concurrent viewer stops close their shared source once even when sockets finish in reverse order', async (context) => {
  let { streamer, transport } = setup(context);
  let first = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'first' });
  let last = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'last' });
  let delayed = Promise.withResolvers();
  hooks.close = (muxer, done) => muxer === hooks.instances[0] ? delayed.promise : done;
  let stopping = first.stop();
  await last.stop();
  delayed.resolve();
  await stopping;
  assert.equal(transport.calls.filter(([action]) => action === 'close').length, 1);
});

test('live and recording starts share the pending camera identity lookup and open one source', async (context) => {
  let pending = Promise.withResolvers();
  let resolveCameraIds = context.mock.fn(() => pending.promise);
  let { streamer, transport } = setup(context, { apiAccess: { oauth2: 'fixture-oauth' } }, { resolveCameraIds });
  let live = streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live' });
  let record = streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'record' });
  await setImmediate();
  let refresh = streamer.onUpdate({ online: true });
  await setImmediate();
  pending.resolve({ googleDeviceId: 'camera' });
  await Promise.all([live, record, refresh]);
  assert.equal(resolveCameraIds.mock.callCount(), 1);
  assert.equal(transport.calls.filter(([action]) => action === 'open').length, 1);
  assert.equal(hooks.instances.length, 2);
});

test('a failed shared lookup releases both viewers and allows a new attempt', async (context) => {
  let pending = Promise.withResolvers();
  let resolveCameraIds = context.mock.fn(() => pending.promise);
  let { streamer, transport } = setup(context, { apiAccess: { oauth2: 'fixture-oauth' } }, { resolveCameraIds });
  let starts = ['first', 'second'].map((sessionID) => streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID }));
  await setImmediate();
  pending.reject(new Error('Lookup failed'));
  await Promise.all(starts.map((start) => assert.rejects(start, /Lookup failed/)));
  assert.equal(resolveCameraIds.mock.callCount(), 1);
  assert.equal(streamer.hasActiveStreams(), false);
  assert.equal(transport.calls.filter(([action]) => action === 'close').length, 1);

  pending = Promise.withResolvers();
  pending.resolve({ googleDeviceId: 'camera' });
  let retry = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'first' });
  assert.equal(resolveCameraIds.mock.callCount(), 2);
  await retry.stop();
});

test('asynchronous socket closure cannot retire a same-id replacement', async (context) => {
  let { streamer, transport } = setup(context);
  let finished = Promise.withResolvers();
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
  let old = hooks.instances[0];
  hooks.close = (muxer, done) => (muxer === old ? finished.promise : done);
  let stopping = streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'same' });
  await setImmediate();
  assert.equal(old.closed, true);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
  finished.resolve();
  await stopping;
  assert.equal(hooks.instances[1].closed, false);
  assert.equal(
    transport.calls.some(([type]) => type === 'close'),
    false,
  );
});
test('shutdown waits for RTP resource closure and retires transport ownership', async (context) => {
  let { streamer, transport } = setup(context);
  let finished = Promise.withResolvers();
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live' });
  hooks.close = () => finished.promise;
  let done = false;
  let stopping = streamer.stopEverything().then(() => {
    done = true;
  });
  await setImmediate();
  assert.equal(done, false);
  assert.equal(hooks.instances[0].closed, true);
  assert.equal(
    transport.calls.some(([type]) => type === 'shutdown'),
    true,
  );
  finished.resolve();
  await stopping;
  assert.equal(done, true);
});

test('shutdown waits for a pending source open before close and transport shutdown', async (context) => {
  let { streamer, transport } = setup(context);
  let pending = Promise.withResolvers();
  transport.open = async () => {
    transport.calls.push(['open']);
    await pending.promise;
    transport.setState(WebRTC.STATE.READY);
  };
  let starting = streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  await setImmediate();
  let stopping = streamer.stopEverything();
  await setImmediate();
  assert.deepEqual(transport.calls, [['open']]);
  pending.resolve();
  await starting;
  await stopping;
  assert.deepEqual(transport.calls, [['open'], ['close'], ['shutdown']]);
});

test('a failed source open is surfaced and does not poison later lifecycle work', async (context) => {
  let { streamer, transport } = setup(context);
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let failure = new Error('Source unavailable');
  transport.open = async () => {
    throw failure;
  };
  await assert.rejects(streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER), (error) => error === failure);
  transport.open = Transport.prototype.open;
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  assert.equal(transport.calls.length, 0);
  context.mock.timers.tick(0);
  await setImmediate();
  assert.equal(transport.calls.at(-1)[0], 'open');
  await streamer.stopEverything();
  assert.equal(transport.calls.at(-1)[0], 'shutdown');
});

test('offline recovery preserves the existing RTP endpoint and source identity updates', async (context) => {
  let { streamer, transport } = setup(context);
  let live = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
  await streamer.onUpdate({ online: false });
  assert.equal(transport.calls.at(-1)[0], 'close');
  assert.equal(hooks.instances[0].closed, false);
  await streamer.onUpdate({ online: true });
  assert.equal(transport.calls.at(-1)[0], 'open');
  let recovered = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
  assert.equal(recovered, live);
  await streamer.onUpdate({ nest_google_device_uuid: 'DEVICE_REPLACEMENT' });
  assert.equal(streamer.nest_google_device_uuid, 'DEVICE_REPLACEMENT');
  assert.equal(hooks.instances.length, 1);
});
test('stopping retained buffering does not retire an active RTP viewer', async (context) => {
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER, { options: {} });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live' });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_BUFFER);
  assert.equal(hooks.instances[0].closed, false);
  assert.equal(streamer.isLiveStreaming(), true);
  assert.equal(
    transport.calls.some(([type]) => type === 'close'),
    false,
  );
});
test('each output takes a bounded nominal rate from the source at startup', async (context) => {
  let { streamer, transport } = setup(context);
  for (let [fps, expected] of [[undefined, 30], [14.9, 15], [60, 30], [0, 30]]) {
    transport.video.fps = fps;
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'fps-' + fps });
    assert.equal(hooks.instances.at(-1).settings.videoFrameRate, expected);
  }
});
test('repeated and backwards source times are discarded without moving later presentation time', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  transport.video.fps = 25;
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live' });
  for (let timestamp of [100000, 100000, 99900, 100120]) {
    addVideo(transport, timestamp);
  }
  advance(context, 1000);
  let timestamps = media(hooks.instances[0])
    .filter(({ last }) => last === true)
    .map(({ timestamp }) => timestamp);
  assert.equal(timestamps.length, 2);
  assert.equal((timestamps[1] - timestamps[0]) >>> 0, 10800);
});
test('pending stop diagnostics cannot remove a same-id RTP replacement', async (context) => {
  let { streamer } = setup(context);
  let ready = Promise.withResolvers();
  hooks.close = (muxer) => (muxer === hooks.instances[0] ? ready.promise : undefined);
  streamer.ffmpegDebug = true;
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
  let stopping = streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'same' });
  await setImmediate();
  assert.equal(hooks.instances[0].closed, true);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
  ready.resolve();
  await stopping;
  assert.equal(hooks.instances[1].closed, false);
  assert.equal(streamer.isLiveStreaming(), true);
});

test('Streamer retains a bounded byte window under sustained overload without rejecting current media', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let warnings = [];
  let info = [];
  let { streamer, transport } = setup(
    context,
    {},
    {
      ffmpegDebug: true,
      log: {
        debug: (...args) => info.push(args),
        error() {},
        success() {},
        warn: (...args) => warnings.push(args),
        info() {},
      },
    },
  );
  transport.video.codec = 'h264';
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'overloaded' });
  let data = Buffer.alloc(600 * 1024, 1);
  for (let index = 0; index < 8300; index++) {
    transport.emitMedia({ type: 'video', timestamp: 100000 + index, data, keyFrame: true });
  }
  assert.equal(warnings.length, 0);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'overloaded' });
  assert.equal(info.find((entry) => entry[0].startsWith('Media stream summary'))[4].retainedItems, 54);
});

test('Streamer retries a rejected online transition while keeping the original output', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100000 });
  let { streamer, transport } = setup(context);
  let live = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'retained' });
  await streamer.onUpdate({ online: false });
  let open = context.mock.method(transport, 'open');
  open.mock.mockImplementationOnce(async () => false);
  await streamer.onUpdate({ online: true });
  assert.equal(transport.state, WebRTC.STATE.CLOSED);
  assert.equal(streamer.isLiveStreaming(), true);
  context.mock.timers.tick(0);
  await setImmediate();
  assert.equal(open.mock.callCount(), 2);
  assert.equal(transport.state, WebRTC.STATE.READY);
  assert.equal(hooks.instances.length, 1);
  await live.stop();
});

test('Streamer resets retry delay only after sustained video on the same connection', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  let open = context.mock.method(transport, 'open');
  let reconnect = async (delay) => {
    let attempts = open.mock.callCount();
    transport.setState(WebRTC.STATE.RECONNECTING);
    transport.setState(WebRTC.STATE.CLOSED);
    if (delay > 0) {
      context.mock.timers.tick(delay - 1);
      await setImmediate();
      assert.equal(open.mock.callCount(), attempts);
    }
    context.mock.timers.tick(delay > 0 ? 1 : 0);
    await setImmediate();
    assert.equal(open.mock.callCount(), attempts + 1);
    addVideo(transport, Date.now());
  };

  await reconnect(0);
  for (let second = 1; second <= 14; second++) {
    context.mock.timers.tick(1000);
    addVideo(transport, Date.now(), false);
  }
  await reconnect(1000);
  context.mock.timers.tick(15000);
  addVideo(transport, Date.now());
  await reconnect(2000);
  for (let second = 1; second <= 15; second++) {
    context.mock.timers.tick(1000);
    addVideo(transport, Date.now(), false);
  }
  await reconnect(0);
  transport.setState(WebRTC.STATE.RECONNECTING);
  transport.setState(WebRTC.STATE.CLOSED);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_BUFFER);
  context.mock.timers.tick(30000);
  await setImmediate();
  assert.equal(open.mock.callCount(), 4);
});

test('Streamer bounds backoff during repeated startup failures', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER, { options: { quality: 'high' } });
  let attempts = [];
  transport.open = async (options) => {
    assert.ok(options instanceof AbortSignal);
    attempts.push(Date.now());
    transport.setState(WebRTC.STATE.CONNECTING);
    transport.setState(WebRTC.STATE.CLOSED);
    return false;
  };
  transport.setState(WebRTC.STATE.RECONNECTING);
  context.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(attempts.length, 0, 'wait for the failed peer to close');
  transport.setState(WebRTC.STATE.CLOSED);
  transport.setState(WebRTC.STATE.CLOSED);
  for (let delay of [0, 1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    let before = attempts.length;
    context.mock.timers.tick(delay);
    await setImmediate();
    assert.equal(attempts.length, before + 1);
    assert.equal(attempts.at(-1), Date.now());
    await streamer.onUpdate({ online: true });
    assert.equal(attempts.length, before + 1, 'device updates cannot bypass backoff');
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
    assert.equal(attempts.length, before + 1, 'buffer demand cannot bypass backoff');
  }
  await streamer.stopEverything();
  context.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(attempts.length, 8);
});

test('Streamer discards an old redirect and pending recovery identity after account replacement', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100000 });
  let pending = Promise.withResolvers();
  let calls = 0;
  let { streamer, transport } = setup(
    context,
    { apiAccess: { oauth2: 'first', accountUUID: 'first' } },
    { resolveCameraIds: async () => (++calls === 2 ? pending.promise : { googleDeviceId: 'current' }) },
  );
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  transport.setState(WebRTC.STATE.RECONNECTING);
  transport.setState(WebRTC.STATE.CLOSED);
  context.mock.timers.tick(0);
  await setImmediate();
  assert.equal(calls, 2);
  await streamer.onUpdate({ apiAccess: { oauth2: 'second', accountUUID: 'second' } });
  pending.resolve({ googleDeviceId: 'obsolete' });
  await setImmediate();
  context.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(calls, 3);
  assert.equal(transport.calls.filter(([action]) => action === 'open').length, 2);
  assert.equal(transport.calls.some(([, , ids]) => ids?.googleDeviceId === 'obsolete'), false);
});

test('reconnecting excludes viewer settings from the live output', async (context) => {
  let { streamer, transport } = setup(context);
  let live = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
    sessionID: 'temporary',
    options: {
      quality: 'high',
      signal: new AbortController().signal,
      onClose: context.mock.fn(),
      includeAudio: true,
      talkback: { port: 12001, payloadType: 110 },
    },
  });
  await streamer.onUpdate({ online: false });
  await streamer.onUpdate({ online: true });
  let opens = transport.calls.filter(([kind]) => kind === 'open');
  assert.equal(opens.length, 2);
  assert.ok(opens.every(([, signal]) => signal instanceof AbortSignal));
  assert.notEqual(opens[0][1], opens[1][1]);
  await live.stop();
});

test('source lifecycle clears stale host overrides and returns explicit close completion', async (context) => {
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER, { options: { host: 'old.invalid', quality: 'high' } });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_BUFFER);
  assert.equal(transport.state, WebRTC.STATE.CLOSED);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER, { options: { quality: 'low' } });
  let opens = transport.calls.filter(([kind]) => kind === 'open');
  assert.equal(opens.length, 2);
  assert.ok(opens.every(([, signal]) => signal instanceof AbortSignal));
  assert.notEqual(opens[0][1], opens[1][1]);
});

for (let exit of ['ready', 'closed', 'reconnecting', 'timeout']) {
  test('source readiness wait returns stream handles on ' + exit, async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let { streamer, transport } = setup(context);
    transport.open = async () => transport.setState(WebRTC.STATE.CONNECTING);
    let settled = false;
    let starting = streamer
      .onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
        sessionID: 'wait',
        options: { waitForReady: 100 },
      })
      .then((output) => {
        settled = true;
        return output;
      });
    await setImmediate();
    assert.equal(settled, false);
    if (exit !== 'timeout') {
      transport.setState(WebRTC.STATE[exit.toUpperCase()]);
    }
    advance(context, exit === 'timeout' ? 100 : 25);
    let output = await starting;
    assert.equal(typeof output.start, 'function');
    assert.equal(hooks.instances[0].sink.writable, true);
    assert.equal(streamer.isLiveStreaming(), true);
  });
}

for (let diagnostics of [false, true]) {
  test('audio write delays stay quiet during playback, diagnostics enabled: ' + diagnostics, async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let logs = [];
    let { streamer, transport } = setup(
      context,
      {},
      {
        ffmpegDebug: diagnostics,
        log: {
          debug: (...args) => logs.push(args),
          info() {},
          warn() {},
          error() {},
          success() {},
        },
      },
    );
    transport.video.codec = 'h264';

    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'gaps', options: { includeAudio: true } });
    for (let index = 0; index < 5; index++) {
      transport.emitMedia({ type: 'audio', timestamp: 100000 + index * 200, data: Buffer.from([0xf8, 0xff, 0xfe]) });
      advance(context, 200);
    }
    assert.equal(logs.filter((entry) => entry[0].includes('source audio gap')).length, 0);
    assert.equal(logs.filter((entry) => entry[0].includes('output audio write gap')).length, 0);
  });
}

for (let config of ['both', 'SPS', 'PPS']) {
  test('RTP bootstrap keeps exactly one copy of each parameter set: ' + config, async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let { streamer, transport } = setup(context);
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'sets' });
    let sps = Buffer.from([0x67, 1]);
    let pps = Buffer.from([0x68, 2]);
    let prefix = Buffer.from([0, 0, 0, 1]);
    let hasSPS = config !== 'PPS';
    let hasPPS = config !== 'SPS';
    let idr = Buffer.from([0x65, 3]);
    let accessUnit = Buffer.concat([...(hasSPS === true ? [prefix, sps] : []), ...(hasPPS === true ? [prefix, pps] : []), prefix, idr]);
    transport.emitMedia({ type: 'video', timestamp: 100000, keyFrame: true, data: accessUnit, codecConfig: { sps, pps, hasSPS, hasPPS } });
    advance(context, 310);
    let packets = media(hooks.instances[0]).map(({ data }) => data);
    assert.equal(packets.filter((data) => data.equals(sps)).length, 1);
    assert.equal(packets.filter((data) => data.equals(pps)).length, 1);
    assert.deepEqual(packets, [sps, pps, idr]);
  });
}
test('reconnect resets decoder startup without replacing the RTP endpoint', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let onReconnecting = context.mock.fn();
  let { streamer, transport } = setup(context, {}, { onReconnecting });
  let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'recovery' });
  addVideo(transport);
  advance(context, 310);
  let count = media(hooks.instances[0]).length;
  transport.setState(WebRTC.STATE.RECONNECTING);
  transport.setState(WebRTC.STATE.READY);
  assert.equal(onReconnecting.mock.callCount(), 1);
  assert.equal(onReconnecting.mock.calls[0].arguments[0], streamer);
  addVideo(transport, 100300, false);
  advance(context, 200);
  assert.equal(media(hooks.instances[0]).length, count);
  addVideo(transport, 100500);
  advance(context, 310);
  assert.equal(media(hooks.instances[0]).length, count + 3);
  assert.equal(await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'recovery' }), output);
});

for (let codec of ['opus']) {
  test('Muted ' + codec + ' starts silent live and HKSV tracks, rejects queued audio and resumes in place', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let { streamer, transport } = setup(context, { audio_enabled: false });
    let blank = Buffer.from([0xf8, 0xff, 0xfe]);
    Object.assign(transport.audio, { codec, blank, channels: 2, sampleRate: 48000 });
    let send = (time, byte) => {
      let data = Buffer.from([0xf8, byte]);
      transport.emitMedia({ type: 'audio', timestamp: time, data });
    };
    let payloads = (muxer) => media(muxer, 'audio').map((packet) => packet.data);
    let live = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live', options: { includeAudio: true } });
    let startLive = context.mock.fn(() => []);
    live.start({ startLive }, {});
    assert.equal(startLive.mock.calls[0].arguments[0].talkback, null);
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'clip', options: { includeAudio: true } });
    addVideo(transport);
    addVideo(transport, 100100, false);
    advance(context, 450);
    for (let muxer of hooks.instances) {
      assert.ok(payloads(muxer).length >= 4);
      assert.ok(payloads(muxer).every((data) => data.equals(blank)));
    }
    send(100120, 1);
    await streamer.onUpdate({ audio_enabled: true });
    send(100080, 2);
    send(100200, 3);
    addVideo(transport, 100200, false);
    advance(context, 100);
    send(100400, 4);
    await streamer.onUpdate({ audio_enabled: false });
    send(100500, 5);
    addVideo(transport, 100600, false);
    advance(context, 500);
    await streamer.onUpdate({ audio_enabled: true });
    send(100550, 6);
    send(100700, 7);
    addVideo(transport, 100700, false);
    advance(context, 500);
    assert.equal(hooks.instances.length, 2);
    for (let muxer of hooks.instances) {
      let real = payloads(muxer).filter((data) => data.length === 2);
      assert.deepEqual(real, [Buffer.from([0xf8, 3]), Buffer.from([0xf8, 7])]);
      assert.ok(media(muxer).length >= 5);
    }
  });
}

for (let recovery of ['reconnect', 'eviction']) {
  test('HKSV resets microphone playout after ' + recovery, async (context) => {
    context.mock.method(performance, 'now', () => Date.now());
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let { streamer, transport } = setup(context, {}, { bufferDuration: 2000 });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'clip', options: { includeAudio: true } });
    let muxer = hooks.instances[0];
    let payload = Buffer.from([0xf8, 1]);
    let sendAudio = (timestamp) => transport.emitMedia({ type: 'audio', codec: 'opus', timestamp, data: payload });
    addVideo(transport);
    sendAudio(100000);
    advance(context, 500);
    addVideo(transport, 100500);
    advance(context, 350);
    let before = media(muxer, 'audio').length;
    assert.equal(before, 25);

    if (recovery === 'reconnect') {
      transport.setState(WebRTC.STATE.RECONNECTING);
      transport.setState(WebRTC.STATE.READY);
      addVideo(transport, 0);
      sendAudio(0);
    } else {
      // Evict the blocked frame. The first retained delta cannot start a recording.
      let blocked = context.mock.method(muxer, 'blocked', () => true);
      addVideo(transport, 100900, false);
      advance(context, 500);
      addVideo(transport, 101500, false);
      addVideo(transport, 103000);
      advance(context, 2000);
      blocked.mock.restore();
      addVideo(transport, 103100, false);
      advance(context, 500);
      assert.equal(media(muxer, 'audio').length, before + 5);
      sendAudio(103100);
    }
    advance(context, 500);
    assert.deepEqual(media(muxer, 'audio').at(-1).data, payload);
    assert.equal(hooks.instances.length, 1);
  });
}

for (let delay of [100, 500]) {
  test('Live and HKSV preserve continuous Opus arriving ' + delay + ' ms behind video', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let { streamer, transport } = setup(context);
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live', options: { includeAudio: true } });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'clip', options: { includeAudio: true } });
    let payload = Buffer.from([0xf8, 1]);
    for (let elapsed = 0; elapsed < 5000; elapsed += 20) {
      if (elapsed % 40 === 0) {
        addVideo(transport, 100000 + elapsed, elapsed % 1000 === 0);
      }
      if (elapsed >= delay) {
        transport.emitMedia({ type: 'audio', codec: 'opus', timestamp: 100000 + elapsed - delay, data: payload });
      }
      advance(context, 20);
    }
    advance(context, 600);
    for (let muxer of hooks.instances) {
      let packets = media(muxer, 'audio');
      assert.equal(packets.length, (5000 - delay) / 20);
      assert.ok(packets.every((packet) => packet.data.equals(payload)));
    }
  });
}

test('Live and HKSV carry Opus silence during a microphone pause and resume on the same connection', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context, {}, { bufferDuration: 8000 });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live', options: { includeAudio: true } });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'clip', options: { includeAudio: true } });
  let payload = Buffer.from([0xf8, 1]);
  addVideo(transport);
  transport.emitMedia({ type: 'audio', codec: 'opus', timestamp: 100000, data: payload });
  for (let elapsed = 100; elapsed <= 15000; elapsed += 100) {
    advance(context, 100);
    addVideo(transport, 100000 + elapsed, elapsed % 1000 === 0);
  }
  for (let muxer of hooks.instances) {
    assert.deepEqual(media(muxer, 'audio').at(-1).data, Buffer.of(248, 255, 254));
  }
  transport.emitMedia({ type: 'audio', codec: 'opus', timestamp: 115000, data: payload });
  advance(context, 600);
  assert.equal(hooks.instances.length, 2);
  for (let muxer of hooks.instances) {
    let packets = media(muxer, 'audio');
    assert.equal(packets.length, 751);
    assert.deepEqual(packets.at(-1).data, payload);
    for (let index = 1; index < packets.length; index++) {
      assert.equal((packets[index].timestamp - packets[index - 1].timestamp) >>> 0, 960);
    }
  }
});

test('HKSV starts silence at its IDR and retains late audio for the next recording', async (context) => {
  context.mock.method(performance, 'now', () => Date.now());
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context, {}, { bufferDuration: 8000 });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'video', options: { includeAudio: false } });
  let sendAudio = (timestamp) => transport.emitMedia({ type: 'audio', codec: 'opus', timestamp, data: Buffer.from([0xf8, 1]) });
  addVideo(transport);
  sendAudio(100000);
  for (let elapsed = 100; elapsed <= 2000; elapsed += 100) {
    advance(context, 100);
    addVideo(transport, 100000 + elapsed, elapsed % 1000 === 0);
  }
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'clip', options: { includeAudio: true, recordTime: 101000 } });
  advance(context, 500);
  sendAudio(101500);
  advance(context, 100);
  assert.equal(media(hooks.instances[0], 'audio').length, 0);
  let packets = media(hooks.instances[1], 'audio');
  assert.equal(packets.length, 50);
  assert.ok(packets.every((packet) => packet.data.equals(Buffer.of(248, 255, 254))));

  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_RECORD, { sessionID: 'clip' });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'next', options: { includeAudio: true, recordTime: 101000 } });
  advance(context, 100);
  let replay = media(hooks.instances[2], 'audio');
  assert.equal(replay.length, 1);
  assert.deepEqual(replay[0].data, Buffer.from([0xf8, 1]));
});

test('fractional video frame intervals retain their 90 kHz RTP clock spacing', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'video-clock' });
  for (let index = 0; index < 5; index++) {
    addVideo(transport, 100000 + (index * 1001 * 1000) / 30000, index === 0);
  }
  advance(context, 1000);
  let timestamps = media(hooks.instances[0])
    .filter(({ last }) => last === true)
    .map(({ timestamp }) => timestamp);
  assert.equal(timestamps.length, 5);
  assert.deepEqual(
    timestamps.slice(1).map((value, index) => (value - timestamps[index]) >>> 0),
    [3003, 3003, 3003, 3003],
  );
});

test('preparing outputs hold source demand without reporting active playback or receiving media', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  let ready = Promise.withResolvers();
  hooks.prepare = () => ready.promise;
  let starting = streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'preparing' });
  await setImmediate();
  assert.equal(streamer.hasActiveStreams(), true);
  assert.equal(transport.consumer.active(), true);
  assert.equal(streamer.isStreaming(), false);
  assert.equal(streamer.isLiveStreaming(), false);
  assert.equal(streamer.isRecording(), false);
  addVideo(transport);
  advance(context, 500);
  assert.deepEqual(media(hooks.instances[0]), []);
  ready.resolve();
  await starting;
  assert.equal(streamer.isLiveStreaming(), true);
  addVideo(transport, 100500);
  advance(context, 500);
  assert.equal(media(hooks.instances[0]).length, 3);
});

test('different recording ids share one pending recording record', async (context) => {
  let { streamer, transport } = setup(context);
  let ready = Promise.withResolvers();
  hooks.prepare = () => ready.promise;
  let first = streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'first' });
  let second = streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'second' });
  await setImmediate();
  assert.equal(hooks.instances.length, 1);
  assert.equal(streamer.isRecording(), false);
  assert.equal(transport.consumer.active(), true);
  ready.resolve();
  assert.equal(await first, await second);
  assert.equal(streamer.isRecording(), true);
});

test('stopping buffering preserves a preparing recording and its retained prebuffer', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  addVideo(transport);
  let ready = Promise.withResolvers();
  hooks.prepare = () => ready.promise;
  let starting = streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'preparing', options: { recordTime: 100000 } });
  await setImmediate();
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_BUFFER);
  assert.equal(streamer.isBuffering(), false);
  assert.equal(
    transport.calls.some(([type]) => type === 'close'),
    false,
  );
  assert.equal(streamer.hasActiveStreams(), true);
  ready.resolve();
  await starting;
  advance(context, 500);
  assert.equal(media(hooks.instances[0]).length, 3);
});

test('failed old preparation cannot remove or close a same-id replacement', async (context) => {
  let { streamer } = setup(context);
  let ready = Promise.withResolvers();
  hooks.prepare = () => ready.promise;
  let starting = streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
  let rejected = assert.rejects(starting, /Old bind failed/);
  await setImmediate();
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'same' });
  hooks.prepare = undefined;
  let replacement = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
  ready.reject(new Error('Old bind failed'));
  await rejected;
  assert.equal(hooks.instances[0].closed, true);
  assert.equal(hooks.instances[1].closed, false);
  assert.equal(await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' }), replacement);
});

test('source acquisition failure removes its preparing record and permits retry', async (context) => {
  let { streamer, transport } = setup(context);
  let fail = true;
  transport.open = async () => {
    if (fail === true) {
      fail = false;
      throw new Error('Source failed');
    }
    transport.setState(WebRTC.STATE.READY);
  };
  await assert.rejects(streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'retry' }), /Source failed/);
  assert.equal(streamer.hasActiveStreams(), false);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'retry' });
  assert.equal(streamer.isLiveStreaming(), true);
});

test('an active viewer continues while another output is preparing', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'active' });
  let ready = Promise.withResolvers();
  hooks.prepare = () => ready.promise;
  let preparing = streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'pending' });
  await setImmediate();
  addVideo(transport);
  advance(context, 500);
  assert.equal(media(hooks.instances[0]).length, 3);
  assert.deepEqual(media(hooks.instances[1]), []);
  assert.equal(streamer.isRecording(), false);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'active' });
  assert.equal(streamer.hasActiveStreams(), true);
  assert.equal(
    transport.calls.some(([type]) => type === 'close'),
    false,
  );
  ready.resolve();
  await preparing;
  assert.equal(streamer.isRecording(), true);
});

test('source frames arriving during acquisition configure the preparing output safely', async (context) => {
  let { streamer, transport } = setup(context);
  transport.open = async () => {
    assert.equal(transport.consumer.active(), true);
    transport.setState(WebRTC.STATE.CONNECTING);
    addVideo(transport);
    transport.emitMedia({ type: 'audio', timestamp: 100020, data: Buffer.of(248, 255, 254) });
    transport.setState(WebRTC.STATE.READY);
  };
  let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'startup', options: { includeAudio: true } });
  assert.equal(typeof output.start, 'function');
  assert.equal(hooks.instances[0].sink.writable, true);
  assert.equal(hooks.instances[0].hasAudio, true);
  assert.equal(streamer.isLiveStreaming(), true);
});

for (let firstTrack of ['video', 'audio']) {
  test(
    'late first ' + (firstTrack === 'video' ? 'audio' : 'video') + ' with earlier source time keeps live output and buffering running',
    async (context) => {
      context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
      let { streamer, transport } = setup(context);
      await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
      await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live', options: { includeAudio: true } });
      let write = (track, timestamp) => {
        if (track === 'video') {
          addVideo(transport, timestamp);
        } else {
          transport.emitMedia({ type: 'audio', timestamp, data: Buffer.from([0xf8, 0xff, 0xfe]) });
        }
      };
      write(firstTrack, 100040);
      advance(context, 310);
      let muxer = hooks.instances[0];
      assert.ok(media(muxer, firstTrack).length > 0);
      let lateTrack = firstTrack === 'video' ? 'audio' : 'video';
      write(lateTrack, 100000);
      advance(context, 100);
      assert.equal(streamer.isLiveStreaming(), true);
      assert.equal(streamer.isBuffering(), true);
      assert.equal(media(muxer, lateTrack).length > 0, true);
      assert.equal(
        transport.calls.some(([type]) => type === 'close'),
        false,
      );
    },
  );
}

for (let type of [Streamer.STREAM_TYPE.LIVE, Streamer.STREAM_TYPE.RECORD]) {
  test('regular ' + type + ' arrivals preserve fixed delivery pacing and RTP intervals', async (context) => {
    context.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 100000 });
    let { streamer, transport } = setup(context);
    await streamer.onMessage(type === Streamer.STREAM_TYPE.LIVE ? Streamer.MESSAGE_TYPE.START_LIVE : Streamer.MESSAGE_TYPE.START_RECORD, {
      sessionID: 'fixed-pacing',
    });
    for (let index = 0; index < 12; index++) {
      addVideo(transport, Date.now(), index === 0);
      advance(context, 40);
    }

    let muxer = hooks.instances[0];
    advance(context, 310);
    let before = media(muxer).length;
    // A future source frame must still wait after regular arrivals. Repeated
    // deadline adjustments used to make live delivery progressively earlier.
    let futureTime = Date.now() + 500;
    addVideo(transport, futureTime, false);
    advance(context, 10);
    assert.equal(media(muxer).length, before);
    advance(context, 810);
    assert.equal(media(muxer).length, before + 1);
    let times = media(muxer)
      .filter(({ last }) => last === true)
      .map(({ timestamp }) => timestamp);
    assert.deepEqual(
      times.slice(1).map((time, index) => (time - times[index]) >>> 0),
      [...Array(11).fill(3600), (futureTime - 100440) * 90],
    );
  });
}

for (let diagnostics of [false, true]) {
  test('video-only diagnostics avoid extra queue reads; enabled=' + diagnostics, async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let logs = [];
    let { streamer, transport } = setup(
      context,
      {},
      { ffmpegDebug: diagnostics, log: { debug: (...args) => logs.push(args), error() {}, success() {}, warn() {}, info() {} } },
    );
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'queue-diagnostics' });
    let muxer = hooks.instances[0];
    let queued = 0;
    let query = context.mock.method(muxer, 'queuedBytes', () => queued);
    hooks.send = (output, data) => {
      queued += data.length;
      return true;
    };
    addVideo(transport);
    advance(context, 310);
    assert.equal(queued > 0, true);
    // The access-unit reservation queries once regardless of diagnostics.
    assert.equal(query.mock.callCount(), 1);
    await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'queue-diagnostics' });
    assert.equal(logs.some((entry) => entry[0].startsWith('Started %s stream')), diagnostics);
    let summary = logs.find((entry) => entry[0].startsWith('Media stream summary'));
    assert.equal(summary?.[4].videoFrames, diagnostics === true ? 1 : undefined);
  });
}

for (let diagnostics of [false, true]) {
  test('audio timing emits one stop summary per live/record output only when enabled=' + diagnostics, async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let logs = [];
    let { streamer, transport } = setup(
      context,
      {},
      {
        ffmpegDebug: diagnostics,
        supportDump: diagnostics !== true,
        log: {
          debug: (...args) => logs.push(args),
          info: () => assert.fail('Media summaries must use debug logging'),
          warn() {},
          error() {},
          success() {},
        },
      },
    );
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live-timing', options: { includeAudio: true } });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'record-timing', options: { includeAudio: true } });
    addVideo(transport);
    for (let timestamp of [100000, 100020, 100160, 100170]) {
      transport.emitMedia({ type: 'audio', timestamp, data: Buffer.from([0xf8, 0xff, 0xfe]) });
      advance(context, 40);
    }
    advance(context, 500);
    let summaries = () => logs.filter((entry) => entry[0].startsWith('Media stream summary'));
    assert.equal(summaries().length, 0);
    await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'live-timing' });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_RECORD, { sessionID: 'record-timing' });
    assert.equal(summaries().length, diagnostics === true ? 2 : 0);
    assert.equal(logs.some(([line]) => /^Media (timing|source|delivery)/.test(line)), false);
    for (let entry of summaries()) {
      assert.equal(entry[4].videoFrames, 1);
      assert.equal(entry[4].audioFrames, 4);
      assert.equal(entry[4].maxAudioGapMs, 120);
    }
    // Duplicate stops never produce another summary or reset another receiver's counters.
    await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'live-timing' });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_RECORD, { sessionID: 'record-timing' });
    assert.equal(summaries().length, diagnostics === true ? 2 : 0);
  });
}

test('close summaries await the exact FFmpeg process while a same-id replacement remains active', async (context) => {
  let logs = [];
  let { streamer } = setup(
    context,
    {},
    {
      ffmpegDebug: true,
      log: { debug: (...args) => logs.push(args), info() {}, error() {}, warn() {}, success() {} },
    },
  );
  let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same-summary' });
  let finished = Promise.withResolvers();
  let handle = { diagnosticLines: [], finished: finished.promise, stop() {} };
  output.start({ startLive: () => [handle] }, {});
  let stopping = output.stop();
  try {
    await setImmediate();
    assert.equal(logs.filter((entry) => entry[0].startsWith('Media stream summary')).length, 0);
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same-summary' });
  } finally {
    finished.resolve({ expected: true, state: 'exited', code: null, signal: 'SIGKILL' });
    await stopping;
  }
  let summaries = logs.filter((entry) => entry[0].startsWith('Media stream summary'));
  assert.equal(summaries.length, 1);
  assert.deepEqual(summaries[0][4].ffmpeg, [{ expected: true, state: 'exited', code: null, signal: 'SIGKILL' }]);
  assert.equal(hooks.instances[1].closed, false);
  assert.equal(streamer.isLiveStreaming(), true);
});

test('fixed live playout spaces 200 ms audio batches without changing RTP timing', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });

  let { streamer, transport } = setup(context);
  let writes = [];
  hooks.send = (muxer, data, metadata) => {
    if (metadata.track === 'audio') {
      writes.push({ at: Date.now(), timestamp: metadata.timestamp });
    }
    return true;
  };
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'batched', options: { includeAudio: true } });
  addVideo(transport);
  let audio = (timestamp) => transport.emitMedia({ type: 'audio', timestamp, data: Buffer.from([0xf8, 0xff, 0xfe]) });
  audio(100000);
  advance(context, 200);
  assert.equal(writes.length, 0, 'normal delivery retains fixed playout headroom');
  for (let batch = 0; batch < 5; batch++) {
    for (let index = 1; index <= 10; index++) {
      audio(100000 + batch * 200 + index * 20);
    }
    advance(context, 200);
  }
  advance(context, 500);
  assert.equal(writes.length, 51);
  assert.equal(writes[0].at, 100310);
  for (let index = 1; index < writes.length; index++) {
    assert.equal(writes[index].at - writes[index - 1].at, 20);
    assert.equal((writes[index].timestamp - writes[index - 1].timestamp) >>> 0, 960);
  }
});

test('recording replay stops at its captured startup boundary while new arrivals wait for playout', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context, {}, { bufferDuration: 8000 });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  for (let index = 0; index < 50; index++) {
    if (index % 10 === 0) {
      addVideo(transport, 100000 + index * 20, index === 0);
    }
    transport.emitMedia({ type: 'audio', timestamp: 100000 + index * 20, data: Buffer.from([0xf8, 0xff, 0xfe]) });
  }
  advance(context, 1000);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, {
    sessionID: 'boundary',
    options: { recordTime: 100000, includeAudio: true },
  });
  let muxer = hooks.instances[0];
  // These frames arrive after START_RECORD and must not join the replay range.
  addVideo(transport, 101000, false);
  transport.emitMedia({ type: 'audio', timestamp: 101000, data: Buffer.from([0xf8, 0xff, 0xfe]) });
  advance(context, 10);
  assert.equal(media(muxer, 'audio').length > 0, true);
  assert.equal(media(muxer, 'audio').length < 50, true, 'the shared work limit bounds retained replay');
  advance(context, 290);
  assert.equal(media(muxer, 'audio').length, 50);
  assert.equal(media(muxer).filter(({ last }) => last === true).length, 5);
  advance(context, 40);
  let audio = media(muxer, 'audio');
  assert.equal(audio.length, 51);
  assert.equal((audio.at(-1).timestamp - audio.at(-2).timestamp) >>> 0, 960);
  assert.equal(media(muxer).filter(({ last }) => last === true).length, 6);
});

test('a delayed first video frame cannot anchor playout behind newer retained audio', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'late-keyframe', options: { includeAudio: true } });
  transport.setState(WebRTC.STATE.CONNECTED);
  for (let index = 0; index <= 150; index++) {
    transport.emitMedia({ type: 'audio', timestamp: 100000 + index * 20, data: Buffer.from([0xf8, 0xff, 0xfe]) });
    advance(context, 20);
  }
  // The IDR completes now, but its source time describes its first RTP packet.
  // Arrival order therefore differs from the shared source timeline's head.
  addVideo(transport, 100000);
  transport.setState(WebRTC.STATE.READY);
  advance(context, 400);
  assert.equal(media(hooks.instances[0], 'audio').length, 151, 'startup backlog must not become several seconds of playout latency');
});

test('a video timestamp fault keeps both track clocks intact and waits for a keyframe', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'timestamp-fault', options: { includeAudio: true } });
  assert.equal(addVideo(transport, 100000), true);
  assert.equal(addVideo(transport, 100000, false), false);
  assert.equal(addVideo(transport, 100020, false), false);
  assert.equal(addVideo(transport, 100040), true);
  for (let timestamp of [100000, 100000, 99900, 100040]) {
    transport.emitMedia({ type: 'audio', timestamp, data: Buffer.from([0xf8, 0xff, 0xfe]) });
  }
  advance(context, 600);
  let video = media(hooks.instances[0])
    .filter(({ last }) => last === true)
    .map(({ timestamp }) => timestamp);
  let audio = media(hooks.instances[0], 'audio').map(({ timestamp }) => timestamp);
  assert.equal(video.length, 2);
  assert.equal(audio.length, 2);
  assert.equal((video[1] - video[0]) >>> 0, 3600);
  assert.equal((audio[1] - audio[0]) >>> 0, 1920);
  assert.equal(transport.stats.media.videoDrops['timestamp-recovery'], 1);
});

for (let mode of ['buffer', 'live']) {
  test('source arrival pauses do not produce recurring logs during ' + mode, async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let logs = [];
    let { streamer, transport } = setup(
      context,
      {},
      {
        bufferDuration: 8000,
        ffmpegDebug: true,
        log: { debug: (...args) => logs.push(args), info() {}, warn() {}, error() {}, success() {} },
      },
    );
    await streamer.onMessage(mode === 'buffer' ? Streamer.MESSAGE_TYPE.START_BUFFER : Streamer.MESSAGE_TYPE.START_LIVE, {
      sessionID: 'arrival-gap',
      options: { includeAudio: true },
    });
    addVideo(transport);
    let audio = { type: 'audio', data: Buffer.from([0xf8, 0xff, 0xfe]) };
    assert.equal(transport.emitMedia({ ...audio, timestamp: Date.now() }), true);
    advance(context, 200);
    assert.equal(transport.emitMedia({ ...audio, timestamp: Date.now() }), true);
    assert.equal(logs.filter((entry) => entry[0].includes('source audio gap')).length, 0);
  });
}

test('the stop summary retains audio gap statistics without individual write warnings', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let logs = [];
  let { streamer, transport } = setup(
    context,
    {},
    {
      ffmpegDebug: true,
      log: { debug: (...args) => logs.push(args), info: (...args) => logs.push(args), warn() {}, error() {}, success() {} },
    },
  );
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'gap-statistics', options: { includeAudio: true } });
  transport.emitMedia({ type: 'audio', timestamp: 100000, data: Buffer.from([0xf8, 0xff, 0xfe]) });
  advance(context, 310);
  for (let [timestamp, elapsed] of [
    [100100, 100],
    [100350, 250],
    [100850, 500],
    [101450, 600],
  ]) {
    transport.emitMedia({ type: 'audio', timestamp, data: Buffer.from([0xf8, 0xff, 0xfe]) });
    advance(context, elapsed);
  }
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'gap-statistics' });
  assert.equal(media(hooks.instances[0], 'audio').length, 5);
  assert.equal(logs.some((entry) => entry[0].includes('output audio write gap')), false);
  let summary = logs.find((entry) => entry[0].startsWith('Media stream summary'))[4];
  assert.equal(summary.maxAudioGapMs, 580);
  assert.equal(summary.firstAudioMs, 310);
  assert.equal(summary.maxAudioWriteGapMs, 600);
});

test('a delayed drain can stall audio writes without skipping RTP samples', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  let logs = [];
  let { streamer, transport } = setup(context, {}, {
    ffmpegDebug: true,
    log: { debug: (...args) => logs.push(args), info() {}, warn() {}, error() {}, success() {} },
  });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'drain', options: { includeAudio: true } });
  let muxer = hooks.instances[0];
  hooks.send = () => false;
  for (let timestamp of [100000, 100020, 100040]) {
    transport.emitMedia({ type: 'audio', timestamp, data: Buffer.from([0xf8, 0xff, 0xfe]) });
  }
  advance(context, 750);
  assert.equal(media(muxer, 'audio').length, 1);
  hooks.send = () => true;
  muxer.resume('audio');
  advance(context, 10);
  assert.equal(media(muxer, 'audio').length, 3);
  advance(context, 31000);
  transport.emitMedia({ type: 'audio', timestamp: 100060, data: Buffer.from([0xf8, 0xff, 0xfe]) });
  advance(context, 20);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'drain' });
  let summary = logs.find((entry) => entry[0].startsWith('Media stream summary'))[4];
  assert.equal(summary.maxAudioGapMs, 0);
  assert.ok(summary.maxAudioWriteGapMs > 30000);
  assert.equal(summary.backpressureStops, 1);
});

test('only standard live audio outputs pass optional talkback routing to their muxer', async (context) => {
  let { streamer } = setup(context);
  // Hold preparation at the injected boundary so this checks settings without binding sockets.
  hooks.prepare = async () => {};
  let talkback = { port: 12001, payloadType: 110 };
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'talk', options: { includeAudio: true, talkback } });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'record', options: { includeAudio: true, talkback } });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'silent', options: { includeAudio: false, talkback } });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
    sessionID: 'tier',
    options: { includeAudio: true, tier: { width: 1280, height: 720, sound: true } },
  });
  assert.equal(hooks.instances[3].settings.audioControl, false);
  assert.equal(hooks.instances[3].settings.audio.codec, 'opus');
  assert.equal(hooks.instances[0].settings.audioControl, true);
  assert.equal(hooks.instances[1].settings.audioControl, false);
  assert.equal(hooks.instances[2].settings.audioControl, false);
  assert.equal(hooks.instances[0].settings.talkback, talkback);
  assert.equal(hooks.instances[1].settings.talkback, undefined);
  assert.equal(hooks.instances[2].settings.talkback, undefined);
});

for (let sharedSource of [false, true]) {
  test('each ' + (sharedSource === true ? 'output' : 'camera') + ' receives a fresh monotonic work budget', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let first = setup(context);
    let second = sharedSource === true ? first : setup(context);
    await first.streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'first' });
    await second.streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'second' });
    let firstMuxer = hooks.instances[0];
    let secondMuxer = hooks.instances[1];
    // An idle third reader has a future deadline. It must not give the
    // busy reader a second turn in this dispatch.
    let idle = setup(context);
    await idle.streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'idle' });
    context.mock.timers.tick(0);
    let work = 0;
    // Packetization consumes the same monotonic clock as the production budget.
    // One complete first access unit exhausts its turn; the next receiver must
    // still get a fresh budget in this same scheduler callback.
    context.mock.method(performance, 'now', () => Date.now() + work);
    hooks.send = (muxer) => {
      if (muxer === firstMuxer) {
        work += 6;
      }
      return true;
    };
    for (let index = 0; index < 100; index++) {
      addVideo(first.transport, 100000 + index * 40);
      if (sharedSource !== true) {
        addVideo(second.transport, 100000 + index * 40);
      }
    }
    context.mock.timers.tick(0);
    let firstFrames = media(firstMuxer).filter(({ last }) => last === true);
    let secondFrames = media(secondMuxer).filter(({ last }) => last === true);
    assert.equal(firstFrames.length, 1, 'an exhausted budget yields after the complete access unit');
    assert.ok(secondFrames.length > 1, 'the next receiver must progress within the same callback');
  });
}

test('a blocked output cannot pin retention or starve a healthy output', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'blocked' });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'healthy' });
  let blocked = hooks.instances[0];
  let healthy = hooks.instances[1];
  hooks.send = (muxer) => muxer !== blocked;
  let add = MediaTimeline.prototype.add;
  let rejected = 0;
  context.mock.method(MediaTimeline.prototype, 'add', function (item) {
    let result = add.call(this, item);
    if (result === undefined) {
      rejected++;
    }
    return result;
  });
  addVideo(transport, 100000);
  advance(context, 310);
  for (let index = 1; index < 8220; index++) {
    addVideo(transport, 100000 + index * 40);
    advance(context, 40);
  }
  let before = media(healthy).length;
  for (let index = 8220; index < 8230; index++) {
    addVideo(transport, 100000 + index * 40);
    advance(context, 40);
  }
  context.diagnostic(JSON.stringify({ rejected, healthyPacketsBefore: before, healthyPacketsAfter: media(healthy).length }));
  assert.equal(rejected, 0);
  assert.equal(media(healthy).length > before, true);
  assert.equal(healthy.closed, false);
});

test('one source feeds recording and live readers independently while another viewer waits for drain', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  let paused = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'paused' });
  let live = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live' });
  let recording = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'record' });
  let [slow, fast, clip] = hooks.instances;
  let pictures = (receiver) => media(receiver).filter(({ last }) => last === true).length;
  hooks.send = (receiver) => receiver !== slow;

  addVideo(transport, 100000);
  advance(context, 320);
  for (let index = 1; index <= 8; index++) {
    addVideo(transport, 100000 + index * 40, false);
    advance(context, 40);
  }
  assert.deepEqual([slow, fast, clip].map(pictures), [1, 9, 9]);
  await live.stop();
  hooks.send = undefined;
  slow.resume('video');
  advance(context, 200);
  assert.equal(pictures(slow), 9);
  addVideo(transport, 100840, false);
  advance(context, 320);
  assert.deepEqual([slow, fast, clip].map(pictures), [10, 9, 10]);
  await paused.stop();
  assert.equal(transport.state, WebRTC.STATE.READY);
  await recording.stop();
  assert.deepEqual(transport.calls.map(([action]) => action), ['open', 'close']);
});

test('shared frames are parsed once and unchanged SPS metadata is reused across outputs', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  for (let sessionID of ['one', 'two', 'three']) {
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID });
  }
  let parse = H264.getNALUnits;
  let scans = context.mock.method(H264, 'getNALUnits', (data) => parse(data));
  let info = context.mock.method(H264, 'getSPSInfo', () => ({ width: 1280, height: 720 }));
  let data = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0, 0, 0, 1, 0x68, 1, 0, 0, 0, 1, 0x65, 1]);
  for (let index = 0; index < 10; index++) {
    transport.emitMedia({ type: 'video', codec: 'h264', timestamp: 100000 + index * 100, keyFrame: true, data });
    advance(context, 100);
  }
  advance(context, 310);
  context.diagnostic(JSON.stringify({ frames: 10, outputs: 3, annexBScans: scans.mock.callCount(), spsParses: info.mock.callCount() }));
  assert.equal(scans.mock.callCount(), 10);
  assert.equal(info.mock.callCount(), 1);
});

test('source timestamp reset keeps live and recording outputs on a continuous RTP axis', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let errors = [];
  let { streamer, transport } = setup(
    context,
    {},
    {
      log: {
        debug() {},
        info() {},
        warn() {},
        success() {},
        error: (...args) => errors.push(args),
      },
    },
  );
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'one' });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'record' });
  addVideo(transport, 100000);
  advance(context, 310);
  transport.setState(WebRTC.STATE.RECONNECTING);
  transport.setState(WebRTC.STATE.READY);
  addVideo(transport, 99900);
  advance(context, 400);
  await setImmediate();
  context.diagnostic(
    JSON.stringify({ schedulerErrors: errors.length, liveClosed: hooks.instances[0].closed, recordingClosed: hooks.instances[1].closed }),
  );
  assert.equal(errors.length, 0);
  assert.equal(hooks.instances[0].closed, false);
  assert.equal(hooks.instances[1].closed, false);
});

test('retained IDRs bootstrap with their own configuration and update it at the next IDR', async (context) => {
  context.mock.method(performance, 'now', () => Date.now());
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  let oldSPS = Buffer.from([0x67, 0x42]);
  let oldPPS = Buffer.from([0x68, 1]);
  let newSPS = Buffer.from([0x67, 0x64]);
  let newPPS = Buffer.from([0x68, 2]);
  let oldIDR = Buffer.from([0, 0, 0, 1, 0x65, 0x11]);
  let newIDR = Buffer.from([0, 0, 0, 1, 0x65, 0x22]);
  transport.emitMedia({
    type: 'video',
    timestamp: 100000,
    keyFrame: true,
    data: oldIDR,
    codecConfig: { sps: oldSPS, pps: oldPPS, hasSPS: false, hasPPS: false },
  });
  advance(context, 100);
  transport.emitMedia({
    type: 'video',
    timestamp: 100100,
    keyFrame: true,
    data: newIDR,
    codecConfig: { sps: newSPS, pps: newPPS, hasSPS: false, hasPPS: false },
  });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'config', options: { recordTime: 100000 } });
  advance(context, 10);
  let payloads = media(hooks.instances[0]).map((packet) => packet.data);
  context.diagnostic(JSON.stringify({ firstNALs: payloads.slice(0, 3).map((data) => data.toString('hex')) }));
  assert.deepEqual(payloads[0], oldSPS);
  assert.deepEqual(payloads[1], oldPPS);
  assert.deepEqual(payloads[2], oldIDR.subarray(4));
  assert.deepEqual(payloads.slice(3), [newSPS, newPPS, newIDR.subarray(4)]);
});

test('one receiver failure retires its FFmpeg process without stopping concurrent live or recording outputs', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });

  let { streamer, transport } = setup(context);
  let closed = [];
  let failed = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
    sessionID: 'bad',
    options: { onClose: (error) => closed.push(error) },
  });
  let healthy = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'good' });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'clip' });
  let completion = Promise.withResolvers();
  let process = { diagnosticLines: ['Fixture receiver failure'], finished: completion.promise, stop: context.mock.fn() };
  failed.start({ startLive: () => [process] }, {});
  assert.throws(() => failed.start({}, {}), /already started/);
  completion.resolve({ expected: false, code: 1 });
  await setImmediate();
  assert.equal(hooks.instances[0].closed, true);
  assert.equal(hooks.instances[1].closed, false);
  assert.equal(hooks.instances[2].closed, false);
  assert.equal(closed.length, 1);
  assert.match(closed[0].message, /Fixture receiver failure/);
  assert.equal(process.stop.mock.callCount(), 1);
  addVideo(transport, 100000);
  advance(context, 310);
  assert.equal(media(hooks.instances[1]).length, 3);
  await failed.stop();
  assert.equal(hooks.instances[1].closed, false);
  await healthy.stop();
  assert.equal(streamer.isRecording(), true);
});

test('talkback failure reports a safe bind reason and retires the companion live process', async (context) => {
  let { streamer } = setup(context);
  let closed = context.mock.fn();
  let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'duplex', options: { onClose: closed } });
  let live = Promise.withResolvers();
  let stop = context.mock.fn(() => live.resolve({ expected: true }));
  let talkback = {
    diagnosticLines: [
      'srtp://private-host -srtp_out_params fake-key',
      '[udp @ 0x123] bind failed: Address already in use',
      'Error opening input: Invalid data found when processing input',
    ],
    finished: Promise.resolve({ expected: false, code: 183 }),
    stop() {},
  };
  output.start({ startLive: () => [{ finished: live.promise, stop }, talkback] }, {});
  await setImmediate();
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(closed.mock.callCount(), 1);
  assert.equal(closed.mock.calls[0].arguments[1], 'FFmpeg talkback exited with code 183 (Address already in use)');
});

for (let [message, description] of [
  ['Unknown encoder \'fake-key\'', 'Encoder unavailable'],
  ['srtp://private-host: Invalid argument', 'Invalid argument'],
]) {
  test('recording reports only the known FFmpeg reason for ' + description, async (context) => {
    let { streamer } = setup(context);
    let closed = context.mock.fn();
    let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'clip', options: { onClose: closed } });
    let handle = { diagnosticLines: [message], finished: Promise.resolve({ expected: false, code: 234 }), stop() {} };
    output.start({ startRecording: () => handle }, {});
    await setImmediate();
    assert.equal(closed.mock.calls[0].arguments[1], 'FFmpeg recording exited with code 234 (' + description + ')');
  });
}

test('tier release and receiver failure retire only their own encoder, even with late process exits', async (context) => {
  let { streamer } = setup(context);
  let tiers = [];
  for (let id of [1, 2, 3]) {
    let controller = new AbortController();
    let closed = context.mock.fn();
    let completion = Promise.withResolvers();
    let handle = {
      finished: completion.promise,
      diagnosticLines: ['rtsp://private-token'],
      stop: context.mock.fn(() => completion.resolve({ expected: true })),
    };
    let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
      sessionID: 'tier-' + id,
      options: { signal: controller.signal, onClose: closed },
    });
    output.start({ startTier: () => handle }, { tier: { id } });
    tiers.push({ controller, closed, completion, handle, output });
  }
  let [high, medium, low] = tiers;
  low.controller.abort();
  hooks.instances[2].settings.onClose(new Error('Late socket failure'));
  low.completion.resolve({ expected: false, code: 1 });
  hooks.instances[1].settings.onClose(new Error('private-token'));
  medium.completion.resolve({ expected: false, code: 1 });
  await setImmediate();
  assert.equal(low.closed.mock.callCount(), 1);
  assert.equal(low.closed.mock.calls[0].arguments[0], undefined);
  assert.equal(medium.closed.mock.callCount(), 1);
  assert.equal(medium.closed.mock.calls[0].arguments[1], 'Media input failed');
  assert.equal(high.closed.mock.callCount(), 0);
  assert.equal(high.handle.stop.mock.callCount(), 0);
  high.completion.resolve({ expected: false, code: 28 });
  await setImmediate();
  assert.equal(high.closed.mock.callCount(), 1);
  assert.equal(high.closed.mock.calls[0].arguments[1], 'FFmpeg video tier exited with code 28');
  for (let tier of tiers) {
    await tier.output.stop();
    assert.equal(tier.handle.stop.mock.callCount(), 1);
  }
});

test('abort during endpoint preparation closes only that owner and leaves a replacement running', async (context) => {
  let { streamer } = setup(context);
  let ready = Promise.withResolvers();
  let controller = new AbortController();
  hooks.prepare = () => ready.promise;
  let starting = streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same', options: { signal: controller.signal } });
  await setImmediate();
  controller.abort();
  await setImmediate();
  assert.equal(hooks.instances[0].closed, true);
  hooks.prepare = undefined;
  let replacement = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
  ready.resolve();
  assert.equal(await starting, undefined);
  assert.equal(hooks.instances[1].closed, false);
  await replacement.stop();
});

test('an already aborted output never acquires a source or endpoint', async (context) => {
  let { streamer, transport } = setup(context);
  let controller = new AbortController();
  controller.abort();
  assert.equal(
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'cancelled', options: { signal: controller.signal } }),
    undefined,
  );
  assert.equal(hooks.instances.length, 0);
  assert.equal(
    transport.calls.some(([kind]) => kind === 'open'),
    false,
  );
});

test('repeated output stops await source teardown and an old handle cannot stop its replacement', async (context) => {
  let { streamer, transport } = setup(context);
  let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
  let retired = Promise.withResolvers();
  transport.close = async () => {
    await retired.promise;
    transport.setState(WebRTC.STATE.CLOSED);
  };
  let first = output.stop();
  let secondDone = false;
  let second = output.stop().then(() => {
    secondDone = true;
  });
  await setImmediate();
  assert.equal(secondDone, false);
  retired.resolve();
  await Promise.all([first, second]);
  let replacement = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' });
  await output.stop();
  assert.equal(hooks.instances[1].closed, false);
  await replacement.stop();
});

test('recording output delegates fragment reading to its manager and owns the process through shutdown', async (context) => {
  let { streamer } = setup(context);
  let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'record' });
  let done = Promise.withResolvers();
  let process = { finished: done.promise, diagnosticLines: [], stop: context.mock.fn(() => done.resolve({ expected: true })) };
  let bytes = Buffer.from([1, 2]);
  let manager = {
    startRecording: context.mock.fn(() => process),
    fragments: async function* (handle) {
      assert.equal(handle, process);
      yield bytes;
    },
  };
  output.start(manager, { includeAudio: false });
  let received = [];
  for await (let fragment of output.fragments()) {
    received.push(fragment);
  }
  assert.deepEqual(received, [bytes]);
  assert.equal(manager.startRecording.mock.calls[0].arguments[0].id, 'record');
  await streamer.stopEverything();
  assert.equal(process.stop.mock.callCount(), 1);
  assert.throws(() => output.start(manager, {}), /closed/);
});

test('blocked delivery waits for drain notification instead of repeatedly polling an overdue frame', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'backpressure' });
  let muxer = hooks.instances[0];
  hooks.send = () => false;
  addVideo(transport, 100000);
  addVideo(transport, 100040);
  advance(context, 350);
  let count = media(muxer).length;
  let blocked = context.mock.method(muxer, 'blocked');
  for (let i = 1; i <= 10; i++) {
    addVideo(transport, 100300 + i * 50, false);
    advance(context, 50);
  }
  assert.equal(blocked.mock.callCount() < 5, true);
  assert.equal(media(muxer).length, count);
  hooks.send = () => true;
  muxer.resume('video');
  advance(context, 10);
  assert.equal(media(muxer).length, count + 1);
});

test('recording and live readers share retained Opus payloads and source durations', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  let writes = context.mock.method(MediaMuxer.prototype, 'writeAudio');
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  addVideo(transport);
  let payload = Buffer.from([0xf8, 0xff, 0xfe]);
  transport.emitMedia({ type: 'audio', timestamp: 100040, data: payload });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'record', options: { includeAudio: true } });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live1', options: { includeAudio: true } });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live2', options: { includeAudio: true } });
  let next = Buffer.of(0x18);
  transport.emitMedia({ type: 'audio', timestamp: 100100, data: next });
  transport.emitMedia({ type: 'audio', timestamp: 100100, data: Buffer.of(1) });
  advance(context, 1000);
  assert.deepEqual(hooks.instances.map((muxer) => media(muxer, 'audio').length), [2, 1, 1]);
  let frames = writes.mock.calls.map((call) => call.arguments[0]);
  assert.equal(frames.find((frame) => frame.data === payload).samples, 960);
  let shared = frames.filter((frame) => frame.data === next);
  assert.equal(shared.length, 3);
  assert.equal(new Set(shared).size, 1);
  assert.equal(shared[0].samples, 2880);
});

test('offline viewers share Opus silence without parsing it per delivery', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer } = setup(context, { online: false });
  let writes = context.mock.method(MediaMuxer.prototype, 'writeAudio');
  for (let sessionID of ['one', 'two']) {
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID, options: { includeAudio: true } });
  }
  advance(context, 200);
  let frames = writes.mock.calls.map((call) => call.arguments[0]);
  assert.equal(new Set(frames).size, 1);
  assert.equal(frames[0].samples, 960);
  assert.ok(media(hooks.instances[0], 'audio').length > 1);
  assert.equal(media(hooks.instances[0], 'audio').length, media(hooks.instances[1], 'audio').length);
});

for (let fps of [15, 30]) {
  for (let stallRecording of [false, true]) {
    test(
      'two existing live views retain video cadence when recording starts at ' + fps + 'fps; stalled=' + stallRecording,
      async (context) => {
        context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
        let { streamer, transport } = setup(context, {}, { bufferDuration: 8000 });
        await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER, { options: {} });
        await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'wifi', options: { includeAudio: true } });
        await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'cellular', options: { includeAudio: true } });
        let live = hooks.instances.slice();
        let recording = undefined;
        let blocked = false;
        let work = 0;
        // Charge recording packetization against the real per-output work budget.
        // The fake wall clock measures scheduling only, not CPU/encoder throughput.
        context.mock.method(performance, 'now', () => Date.now() + work);
        let deliveries = new Map(live.map((muxer) => [muxer, []]));
        hooks.send = (muxer, data, metadata) => {
          if (muxer === recording) {
            work += 0.1;
          }
          if (metadata.track === 'video' && metadata.last === true) {
            deliveries.get(muxer)?.push({ time: Date.now(), timestamp: metadata.timestamp });
          }
          return true;
        };
        let audio = Buffer.of(248, 255, 254);
        let videoIndex = 0;
        let nextVideo = 100000;
        let nextAudio = 100000;
        for (let elapsed = 0; elapsed < 16000; elapsed += 10) {
          if (elapsed === 8000) {
            await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, {
              sessionID: 'hksv',
              options: { includeAudio: true, recordTime: 100000 },
            });
            recording = hooks.instances[2];
            blocked = stallRecording;
            let original = recording.blocked.bind(recording);
            context.mock.method(recording, 'blocked', (track) => blocked === true || original(track));
          }
          if (elapsed === 10000 && blocked === true) {
            blocked = false;
            recording.settings.onReady();
          }
          if (elapsed === 13000) {
            await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_RECORD, { sessionID: 'hksv' });
          }
          let now = 100000 + elapsed;
          while (nextVideo <= now) {
            let key = videoIndex++ % fps === 0;
            let nal = Buffer.alloc(key === true ? 100000 : 8000, 0x55);
            nal[0] = key === true ? 0x65 : 0x61;
            transport.emitMedia({
              type: 'video',
              codec: 'h264',
              timestamp: nextVideo,
              keyFrame: key,
              data: Buffer.concat([Buffer.from([0, 0, 0, 1]), nal]),
              codecConfig: key === true ? { sps: Buffer.from([0x67, 0x42]), pps: Buffer.from([0x68, 1]) } : undefined,
            });
            nextVideo += 1000 / fps;
          }
          while (nextAudio <= now) {
            transport.emitMedia({ type: 'audio', codec: 'opus', timestamp: nextAudio, data: audio });
            nextAudio += 20;
          }
          advance(context, 10);
        }
        advance(context, 1000);
        let summaries = [];
        for (let muxer of live) {
          let frames = deliveries.get(muxer);
          assert.equal(frames.length, videoIndex, 'recording must not drop live video frames');
          let gaps = frames.slice(1).map((frame, index) => frame.time - frames[index].time);
          let maxGapMs = Math.max(...gaps);
          assert.ok(maxGapMs <= Math.ceil(1000 / fps) + 20, 'live cadence changed: ' + maxGapMs);
          assert.equal(new Set(frames.map((frame) => frame.timestamp)).size, frames.length);
          assert.ok(media(muxer, 'audio').length > 0);
          summaries.push({ frames: frames.length, maxGapMs });
        }
        assert.ok(media(recording).length > 0, 'recording must also make progress');
        assert.equal(transport.calls.filter(([type]) => type === 'open').length, 1, 'recording must reuse the source');
        context.diagnostic(JSON.stringify({ fps, stallRecording, live: summaries, recordingPackets: media(recording).length }));
      },
    );
  }
}

test('a synchronous drain during delivery advances only that receiver’s next wake-up', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  let { streamer } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'first' });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'second' });
  let [first, second] = hooks.instances;
  let firstTicks = context.mock.method(first, 'blocked');
  let secondTicks = context.mock.method(second, 'blocked', () => first.settings.onReady());
  context.mock.timers.tick(0);
  assert.equal(firstTicks.mock.callCount(), 1);
  advance(context, 1);
  assert.equal(firstTicks.mock.callCount(), 2);
  assert.equal(secondTicks.mock.callCount(), 1);
});

test('delivered frames do not request a redundant 1 ms scheduler wakeup', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live' });
  addVideo(transport, 100000);
  addVideo(transport, 100100, false);
  let muxer = hooks.instances[0];
  let ticks = context.mock.method(muxer, 'blocked');
  advance(context, 210);
  assert.equal(media(muxer).length, 3);
  let count = ticks.mock.callCount();
  // Adding more pictures behind the pending one cannot bring its deadline forward.
  addVideo(transport, 100200, false);
  advance(context, 1);
  assert.equal(ticks.mock.callCount(), count, 'next frame is due in 100 ms, not 1 ms');
  advance(context, 99);
  assert.equal(media(muxer).length, 4);
});

test('a synchronous receiver wake during delivery yields until the next turn', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  let { streamer } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'wake' });
  let muxer = hooks.instances[0];
  let tick = context.mock.method(muxer, 'blocked');
  tick.mock.mockImplementationOnce(() => muxer.settings.onReady());
  context.mock.timers.tick(0);
  assert.equal(tick.mock.callCount(), 1);
  context.mock.timers.tick(1);
  assert.equal(tick.mock.callCount(), 2);
});

test('later camera delivery work does not postpone an earlier camera absolute deadline', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let first = setup(context);
  let second = setup(context);
  let clock = Date.now;
  let work = 0;
  context.mock.method(Date, 'now', () => clock() + work);
  await first.streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'first' });
  let firstMuxer = hooks.instances[0];
  addVideo(first.transport, 100000);
  context.mock.timers.tick(0);
  addVideo(first.transport, 100100, false);
  advance(context, 50);
  await second.streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'second' });
  let secondMuxer = hooks.instances[1];
  let firstFrames = [];
  hooks.send = (muxer, data, metadata) => {
    if (metadata.track === 'video') {
      if (muxer === secondMuxer) {
        work += 5;
      } else if (muxer === firstMuxer && metadata.last === true) {
        firstFrames.push(Date.now());
      }
    }
    return true;
  };
  addVideo(second.transport, 100050);
  for (let elapsed = 0; elapsed < 450; elapsed++) {
    context.mock.timers.tick(1);
  }
  assert.equal(work, 15, 'later camera packetization should consume the simulated processing time');
  assert.deepEqual(firstFrames, [100300, 100400]);
});

test('stale explicit recording STOP preserves the replacement and an omitted ID still stops it', async (context) => {
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'old' });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_RECORD, { sessionID: 'old' });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'replacement' });
  let current = hooks.instances.at(-1);
  let closes = transport.calls.filter(([type]) => type === 'close').length;
  for (let sessionID of ['old', 'unknown', '', null]) {
    await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_RECORD, { sessionID });
    assert.equal(current.closed, false);
    assert.equal(streamer.isStreaming(), true);
    assert.equal(transport.calls.filter(([type]) => type === 'close').length, closes);
  }
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_RECORD);
  assert.equal(current.closed, true);
  assert.equal(streamer.isStreaming(), false);
});

for (let prebuffer of [false, true]) {
  test('decode-order video with backwards PTS survives live and recording playback; prebuffer=' + prebuffer, async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let { streamer, transport } = setup(context, {}, { bufferDuration: 8000 });
    if (prebuffer === true) {
      await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
    } else {
      await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'b-live', options: { includeAudio: true } });
      await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'b-record', options: { includeAudio: true } });
    }
    // Reproduce the reporter's first keyframe followed by two earlier B-frames,
    // then repeating reference/B/B groups. Keep each access unit in decode order.
    let timestamps = [];
    for (let group = 0; group < 50; group++) {
      let reference = 100000 + group * 200;
      timestamps.push(reference, reference - 400 / 3, reference - 200 / 3);
    }
    for (let [index, timestamp] of timestamps.entries()) {
      addVideo(transport, timestamp, index % 60 === 0);
      transport.emitMedia({ type: 'audio', timestamp: 100000 + (index * 200) / 3, data: Buffer.from([0xf8, 0xff, 0xfe]) });
      advance(context, 200 / 3);
      if (prebuffer === true && index === 14) {
        await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, {
          sessionID: 'b-record',
          options: { includeAudio: true, recordTime: 100000 },
        });
      }
    }
    advance(context, 1000);
    for (let muxer of hooks.instances) {
      let video = media(muxer)
        .filter(({ last }) => last === true);
      assert.equal(video.length, 150, 'every reference and B-frame must reach this receiver');
      let origin = video[0].timestamp;
      assert.deepEqual(
        video.map((packet) => (packet.timestamp - origin) | 0),
        timestamps.map((timestamp) => Math.round((timestamp - timestamps[0]) * 90)),
      );
      assert.equal(media(muxer, 'audio').length, 150);
      assert.equal(muxer.closed, false);
    }
    assert.deepEqual(transport.stats.media.videoDrops, {});
  });
}

for (let evicted of [false, true]) {
  test('B-frame recovery preserves previous PTS and highest source time after eviction=' + evicted, async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let logs = [];
    let log = { debug: (...args) => logs.push(args), info() {}, warn() {}, error() {}, success() {} };
    let { streamer, transport } = setup(context, {}, { bufferDuration: 8000, ffmpegDebug: true, log });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'recovery' });
    addVideo(transport, 100200);
    addVideo(transport, 100066, false);
    addVideo(transport, 100133, false);
    advance(context, 600);
    if (evicted === true) {
      // Expire the complete video track using newer audio. Timestamp validation
      // must keep its history even when no previous video item remains retained.
      transport.emitMedia({ type: 'audio', timestamp: 110000, data: Buffer.from([0xf8, 0xff, 0xfe]) });
    }
    assert.equal(addVideo(transport, 100133, false), false); // Duplicate B-frame, below the scheduling watermark.
    assert.equal(addVideo(transport, 100166), false); // IDR newer than the last B-frame but older than the reference.
    addVideo(transport, 110200, false); // Recovery still requires a valid IDR.
    addVideo(transport, 110400);
    advance(context, 11000);
    assert.equal(transport.stats.media.videoDrops['non-increasing-timestamp'], undefined);
    assert.equal(transport.stats.media.videoDrops['timestamp-recovery'], 1);
    let frames = media(hooks.instances[0]).filter(({ last }) => last === true);
    assert.equal(frames.length, 4);
    assert.equal(hooks.instances[0].closed, false);

    await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'recovery' });
    assert.equal(logs.find(([message]) => message.startsWith('Media stream summary'))[4].sourceTimestampDrops, 2);
  });
}

for (let source of ['Protobuf', 'HomeGraph']) {
  test('stream diagnostics use native device IDs for ' + source + ' across source updates', async (context) => {
    let logs = [];
    let routingId = 'DEVICE_' + JSON.stringify(['fabricated-account', source, 'native-camera']);
    let { streamer, transport } = setup(
      context,
      { nest_google_device_uuid: routingId, apiAccess: { resourceId: 'native-camera' } },
      { ffmpegDebug: true, log: { debug: (...args) => logs.push(args), info() {}, warn() {}, error() {}, success() {} } },
    );

    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'native-log' });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_RECORD, { sessionID: 'native-log' });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_BUFFER);
    for (let prefix of [
      'Started buffering',
      'Stopped buffering',
      'Started %s stream',
      'Media stream summary',
    ]) {
      let entry = logs.find((args) => args[0].startsWith(prefix));
      assert.ok(entry, prefix);
      assert.ok(entry.includes('native-camera'), prefix);
    }
    assert.equal(JSON.stringify(logs).includes('fabricated-account'), false);

    logs.length = 0;
    await streamer.onUpdate({ nest_google_device_uuid: routingId, apiAccess: { resourceId: 'replacement-camera' } });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
    assert.equal(logs.find((args) => args[0].startsWith('Started buffering'))[1], 'replacement-camera');
    assert.equal(transport.calls.findLast((call) => call[0] === 'update')[1].apiAccess.resourceId, 'replacement-camera');
    assert.equal(streamer.nest_google_device_uuid, routingId);
  });
}

test('camera cache routing IDs stay separate from native transport IDs across credential updates', async (context) => {
  let { streamer, transport } = setup(context);
  let routingId = 'DEVICE_["account","HomeGraph","native-camera"]';
  await streamer.onUpdate({ nest_google_device_uuid: routingId, apiAccess: { oauth2: 'fabricated', resourceId: 'native-camera' } });
  assert.equal(streamer.nest_google_device_uuid, routingId);
  assert.equal(transport.calls.findLast((call) => call[0] === 'update')[1].apiAccess.resourceId, 'native-camera');
  await streamer.onUpdate({ apiAccess: { oauth2: 'replacement', resourceId: 'native-camera' } });
  assert.equal(transport.calls.findLast((call) => call[0] === 'update')[1].apiAccess.resourceId, 'native-camera');
});

// A cold cloud negotiation can exceed HomeKit's handler deadline. The live
// readiness budget bounds that wait while the source and local receiver retain
// independent ownership; recording still waits for its source.
for (let type of [Streamer.MESSAGE_TYPE.START_LIVE, Streamer.MESSAGE_TYPE.START_RECORD]) {
  test('source acquisition readiness budget applies only to live view: ' + type, async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let pending = Promise.withResolvers();
    context.after(() => pending.resolve());
    let { streamer, transport } = setup(context);
    transport.open = async () => {
      transport.setState(WebRTC.STATE.CONNECTING);
      await pending.promise;
      transport.setState(WebRTC.STATE.READY);
    };
    let returned = false;
    let starting = streamer.onMessage(type, { sessionID: 'cold', options: { waitForReady: 2000 } }).then((output) => {
      returned = true;
      return output;
    });
    await setImmediate();
    advance(context, 1990);
    await setImmediate();
    assert.equal(returned, false);
    advance(context, 10);
    await setImmediate();
    assert.equal(returned, type === Streamer.MESSAGE_TYPE.START_LIVE);
    if (type === Streamer.MESSAGE_TYPE.START_LIVE) {
      let output = await starting;
      let startLive = context.mock.fn(() => []);
      output.start({ startLive }, {});
      assert.equal(startLive.mock.callCount(), 1, 'local FFmpeg setup must not wait for cloud negotiation');
      assert.deepEqual(media(hooks.instances[0]), [], 'source is still negotiating');
    }
    pending.resolve();
    await starting;
    await setImmediate();
    addVideo(transport, Date.now());
    advance(context, 400);
    assert.equal(media(hooks.instances[0]).length, 3, 'delivery still starts with SPS, PPS and a keyframe');
    assert.equal(hooks.instances[0].closed, false);
  });
}

test('live readiness wakes on the first picture without waiting for a polling interval', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  transport.open = async () => transport.setState(WebRTC.STATE.CONNECTED);
  let start = streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'waiting', options: { waitForReady: 2000 } });
  await setImmediate();
  assert.equal(hooks.instances.length, 1);
  transport.setState(WebRTC.STATE.READY);
  assert.equal(typeof (await start).start, 'function');
});

test('cancelling a viewer still waiting for its first picture releases START immediately', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  transport.open = async () => transport.setState(WebRTC.STATE.CONNECTED);
  let controller = new AbortController();
  let start = streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
    sessionID: 'cancel',
    options: { waitForReady: 2000, signal: controller.signal },
  });
  await setImmediate();
  assert.equal(streamer.isLiveStreaming(), true);
  controller.abort();
  assert.equal(await start, undefined);
  assert.equal(streamer.hasActiveStreams(), false);
  assert.equal(hooks.instances[0].closed, true);
});

test('source acquisition failure within the live readiness budget rejects START', async (context) => {
  let { streamer, transport } = setup(context);
  transport.open = async () => {
    throw new Error('Fixture acquisition failure');
  };
  await assert.rejects(
    streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'early-failure', options: { waitForReady: 2000 } }),
    /Fixture acquisition failure/,
  );
  assert.equal(streamer.hasActiveStreams(), false);
  assert.equal(hooks.instances.length, 0);
});

test('source acquisition failure after live readiness expires stops the receiver and FFmpeg once', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let pending = Promise.withResolvers();
  context.after(() => pending.resolve());
  let { streamer, transport } = setup(context);
  transport.open = async () => {
    transport.setState(WebRTC.STATE.CONNECTING);
    await pending.promise;
  };
  let closed = context.mock.fn();
  let starting = streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
    sessionID: 'late-failure',
    options: { waitForReady: 2000, onClose: closed },
  });
  await setImmediate();
  advance(context, 2000);
  let output = await starting;
  let finished = Promise.withResolvers();
  let process = { diagnosticLines: [], finished: finished.promise, stop: context.mock.fn(() => finished.resolve({ expected: true })) };
  output.start({ startLive: () => [process] }, {});
  let failure = new Error('Fixture late source failure');
  pending.reject(failure);
  await setImmediate();
  assert.equal(closed.mock.callCount(), 1);
  assert.equal(closed.mock.calls[0].arguments[0], failure);
  assert.equal(process.stop.mock.callCount(), 1);
  assert.equal(hooks.instances[0].closed, true);
  assert.equal(streamer.hasActiveStreams(), false);
  await output.stop();
  assert.equal(closed.mock.callCount(), 1);
});

for (let action of ['stop', 'shutdown', 'replace']) {
  test('late acquisition failure cannot affect a live output after ' + action, async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let pending = Promise.withResolvers();
    context.after(() => pending.resolve());
    let { streamer, transport } = setup(context);
    let count = 0;
    transport.open = async () => {
      if (count++ === 0) {
        transport.setState(WebRTC.STATE.CONNECTING);
        await pending.promise;
      }
      transport.setState(WebRTC.STATE.READY);
    };
    let closed = context.mock.fn();
    let starting = streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
      sessionID: 'same',
      options: { waitForReady: 2000, onClose: closed },
    });
    await setImmediate();
    advance(context, 2000);
    await starting;
    let stopping =
      action === 'shutdown' ? streamer.stopEverything() : streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'same' });
    await setImmediate();
    let replacement = undefined;
    let replacementClosed = context.mock.fn();
    if (action === 'replace') {
      let replacing = streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
        sessionID: 'same',
        options: { waitForReady: 2000, onClose: replacementClosed },
      });
      await setImmediate();
      advance(context, 2000);
      replacement = await replacing;
    }
    pending.reject(new Error('Retired source failure'));
    await stopping;
    await setImmediate();
    assert.equal(closed.mock.callCount(), 1);
    assert.equal(closed.mock.calls[0].arguments[0], undefined);
    if (action === 'replace') {
      assert.equal(replacementClosed.mock.callCount(), 0);
      assert.equal(hooks.instances[1].closed, false);
      assert.equal(await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'same' }), replacement);
      assert.equal(streamer.isLiveStreaming(), true);
    }
  });
}

for (let failure of ['exception', 'closed']) {
  test('contained transport ' + failure + ' after the live deadline still retires its output', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let pending = Promise.withResolvers();
    context.after(() => pending.resolve());
    let { streamer, transport } = setup(context);
    transport.open = async () => {
      transport.setState(WebRTC.STATE.CONNECTING);
      await pending.promise;
      if (failure === 'exception') {
        throw new Error('Fixture protocol failure');
      }
      transport.setState(WebRTC.STATE.CLOSED, { reason: 'offer-rejected' });
    };
    let closed = context.mock.fn();
    let starting = streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
      sessionID: 'contained',
      options: { waitForReady: 2000, onClose: closed },
    });
    await setImmediate();
    advance(context, 2000);
    await starting;
    pending.resolve();
    await setImmediate();
    assert.equal(closed.mock.callCount(), 1);
    let expected = failure === 'exception' ? /Fixture protocol failure/ : /Camera source connection failed/;
    assert.match(closed.mock.calls[0].arguments[0].message, expected);
    assert.equal(hooks.instances[0].closed, true);
    assert.equal(streamer.hasActiveStreams(), false);
  });
}

test('frame capture reads a detached decode range from the newest retained IDR without acquiring or consuming media', async (context) => {
  context.mock.method(performance, 'now', () => 1000);
  let { streamer, transport } = setup(context);
  assert.equal(streamer.captureFrame(), undefined);
  assert.deepEqual(transport.calls, []);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  addVideo(transport, 100000);
  addVideo(transport, 100040, false);
  let sps = Buffer.from([0x67, 0x64]);
  let pps = Buffer.from([0x68, 2]);
  transport.emitMedia({ type: 'video', timestamp: 100080, keyFrame: true, nals: [sps, pps, Buffer.from([0x65, 3])] });
  addVideo(transport, 100200, false);
  addVideo(transport, 100120, false); // Decode order may differ from presentation order.
  let calls = transport.calls.slice();
  let capture = streamer.captureFrame();
  assert.equal(capture.timestamp, 100200);
  assert.equal(capture.isCurrent(), true);
  assert.deepEqual(
    H264.getNALUnits(capture.data).map((nal) => nal.type),
    [7, 8, 5, 1, 1],
  );
  assert.deepEqual(capture.data, streamer.captureFrame().data, 'reading capture does not consume retention');
  capture.data.fill(0);
  assert.equal(streamer.captureFrame().data[4], 0x67, 'callers cannot modify retained video or decoder configuration');
  assert.deepEqual(transport.calls, calls);
  assert.equal(hooks.instances.length, 0, 'capturing buffered video does not create a playback output');
});

test('frame capture freshness uses arrival time and expires previously returned captures', async (context) => {
  let now = 1000;
  context.mock.method(performance, 'now', () => now);
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  addVideo(transport, 9000000000);
  let capture = streamer.captureFrame();
  assert.equal(capture.isCurrent(), true);
  now += 2001;
  assert.equal(streamer.captureFrame(), undefined);
  assert.equal(capture.isCurrent(), false);
  addVideo(transport, 9000000040, false);
  assert.equal(streamer.captureFrame().isCurrent(), true, 'a recent delta can use its older retained IDR');
});

for (let state of ['offline', 'disabled', 'reconnect', 'stop']) {
  test('frame capture rejects media retired by ' + state, async (context) => {
    context.mock.method(performance, 'now', () => 1000);
    let { streamer, transport } = setup(context);
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
    addVideo(transport);
    let capture = streamer.captureFrame();
    if (state === 'stop') {
      await streamer.stopEverything();
    } else if (state === 'reconnect') {
      transport.setState(WebRTC.STATE.RECONNECTING);
      await setImmediate();
      transport.setState(WebRTC.STATE.READY);
      await setImmediate();
    } else {
      await streamer.onUpdate(state === 'offline' ? { online: false } : { streaming_enabled: false });
    }
    assert.equal(capture.isCurrent(), false);
    assert.equal(streamer.captureFrame(), undefined);
    if (state === 'reconnect') {
      addVideo(transport, 200000);
      assert.equal(streamer.captureFrame().isCurrent(), true);
      assert.equal(capture.isCurrent(), false, 'replacement media must not revive an older capture');
    }
  });
}

test('frame capture declines missing IDRs, missing configuration, recovery and configuration changes within a GOP', async (context) => {
  context.mock.method(performance, 'now', () => 1000);
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  addVideo(transport, 100000, false);
  assert.equal(streamer.captureFrame(), undefined);
  transport.emitMedia({ type: 'video', timestamp: 100040, keyFrame: true, nals: [Buffer.from([0x65, 1])] });
  assert.equal(streamer.captureFrame(), undefined);
  addVideo(transport, 100080);
  let capture = streamer.captureFrame();
  assert.equal(capture.isCurrent(), true);
  addVideo(transport, 100080, false);
  assert.equal(streamer.captureFrame(), undefined);
  assert.equal(capture.isCurrent(), false);
  addVideo(transport, 100120);
  transport.emitMedia({
    type: 'video',
    timestamp: 100160,
    keyFrame: false,
    nals: [Buffer.from([0x61, 1])],
    codecConfig: { pps: Buffer.from([0x68, 9]) },
  });
  assert.equal(streamer.captureFrame(), undefined);
});

test('frame capture declines an evicted keyframe and bounds encoded allocation', async (context) => {
  let now = 1000;
  context.mock.method(performance, 'now', () => now);
  let { streamer, transport } = setup(context, {}, { bufferDuration: 2000 });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  addVideo(transport, 100000);
  now += 3000;
  addVideo(transport, 103000, false);
  assert.equal(streamer.captureFrame(), undefined, 'a fresh delta is not independently decodable');
  let large = Buffer.alloc(8 * 1024 * 1024, 1);
  large[0] = 0x65;
  transport.emitMedia({ type: 'video', timestamp: 103040, keyFrame: true, nals: [large] });
  assert.equal(streamer.captureFrame(), undefined, 'the size bound includes Annex-B framing');
});

for (let type of ['live', 'record']) {
  test('frame capture leaves an active ' + type + ' output and source ownership unchanged', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });

    let { streamer, transport } = setup(context);
    await streamer.onMessage(type === 'live' ? Streamer.MESSAGE_TYPE.START_LIVE : Streamer.MESSAGE_TYPE.START_RECORD, {
      sessionID: 'capture-owner',
    });
    addVideo(transport, 100000);
    let capture = streamer.captureFrame();
    let calls = transport.calls.slice();
    addVideo(transport, 100040, false);
    advance(context, 400);
    assert.equal(capture.isCurrent(), true);
    assert.deepEqual(transport.calls, calls);
    assert.equal(hooks.instances.length, 1);
    assert.notEqual(hooks.instances[0].closed, true);
    assert.equal(media(hooks.instances[0]).length > 0, true, 'the existing output continues consuming video');
    let latest = streamer.captureFrame();
    transport.emitMedia({ type: 'video', codec: 'h265', timestamp: 100080, keyFrame: true, nals: [Buffer.from([38, 1, 0xaa])] });
    assert.deepEqual(streamer.captureFrame().data, latest.data, 'a mismatched frame cannot replace valid H264 video');
  });
}

for (let missingMedia of [false, true]) {
  test('two viewers distinguish delayed source audio from missing media: missing=' + missingMedia, async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let logs = [];
    let { streamer, transport } = setup(
      context,
      {},
      {
        ffmpegDebug: true,
        log: { debug: (...args) => logs.push(args), info() {}, warn() {}, error() {}, success() {} },
      },
    );
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'first', options: { includeAudio: true } });
    for (let index = 0; index < 30; index++) {
      if (index === 20) {
        await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'second', options: { includeAudio: true } });
      }
      addVideo(transport, Date.now(), index === 0 || index === 20);
      transport.emitMedia({ type: 'audio', timestamp: Date.now(), data: Buffer.from([0xf8, 0xff, 0xfe]) });
      advance(context, 20);
    }
    // A wall-clock pause alone must not create holes in encoded source time.
    // A source RTP timestamp jump instead leaves the same hole for both viewers.
    advance(context, 1680);
    for (let index = 0; index < 5; index++) {
      let timestamp = 100600 + index * 20 + (missingMedia === true ? 1680 : 0);
      addVideo(transport, timestamp, index === 0);
      transport.emitMedia({ type: 'audio', timestamp, data: Buffer.from([0xf8, 0xff, 0xfe]) });
      advance(context, 20);
    }
    advance(context, 400);
    await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'second' });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'first' });
    let summaries = logs.filter((entry) => entry[0].startsWith('Media stream summary'));
    assert.equal(summaries.length, 2);
    for (let entry of summaries) {
      assert.equal(entry[4].maxAudioGapMs, missingMedia === true ? 1680 : 0);
      assert.ok(entry[4].maxAudioWriteGapMs > 1000);
      assert.equal(entry[4].skippedVideoFrames, 0);
    }
    assert.deepEqual(summaries.map((entry) => [entry[2], entry[4].audioFrames]), [['second', 15], ['first', 35]]);
  });
}

test('a new live output requests a keyframe from the shared ready source', async (context) => {
  let { streamer, transport } = setup(context);
  transport.requestKeyframe = context.mock.fn();
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'recording' });
  assert.equal(transport.requestKeyframe.mock.callCount(), 0);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'viewer' });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'viewer' });
  assert.equal(transport.requestKeyframe.mock.callCount(), 1);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'another viewer' });
  assert.equal(transport.requestKeyframe.mock.callCount(), 2);
});

test('joining a live source delivers a decodable frame before the next scheduled keyframe', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'existing' });
  addVideo(transport, Date.now());
  advance(context, 400);
  assert.equal(media(hooks.instances[0]).length, 3);
  let joinAt = Date.now();
  transport.requestKeyframe = context.mock.fn(() => {
    setTimeout(() => addVideo(transport, Date.now()), 50);
  });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'joining' });
  addVideo(transport, joinAt + 20, false);
  advance(context, 40);
  assert.deepEqual(media(hooks.instances[1]), [], 'delta frames cannot start the second viewer');
  advance(context, 360);
  assert.equal(media(hooks.instances[1]).length, 3, 'SPS, PPS and an IDR arrive before the next scheduled keyframe');
  assert.deepEqual(
    transport.calls.map(([action]) => action),
    ['open'],
  );
});

// Discovery stays account-owned; Streamer only waits for the current acquisition's IDs.
test('Streamer resolves camera IDs through its selected resource before opening the transport', async (context) => {
  let ids = { googleDeviceId: 'google-camera', streamingDeviceId: 'DEVICE_CAMERA', legacyDeviceId: 'quartz-camera' };
  let resolve = context.mock.fn(async () => ids);
  let apiAccess = { oauth2: 'fixture-oauth', accountUUID: 'account', resourceId: 'DEVICE_CAMERA' };
  let flow = setup(context, { nest_google_device_uuid: 'scoped-camera', apiAccess }, { resolveCameraIds: resolve });
  let update = context.mock.method(flow.transport, 'update', () => {});
  await flow.streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  assert.deepEqual(resolve.mock.calls[0].arguments, ['scoped-camera', apiAccess]);
  assert.equal(update.mock.callCount(), 0);
  assert.deepEqual(flow.transport.calls[0][2], ids);
  assert.equal(flow.transport.calls.filter(([type]) => type === 'open').length, 1);
});

test('stopping one Streamer during shared lookup cannot open a retired acquisition', async (context) => {
  let pending = Promise.withResolvers();
  let calls = 0;
  let ids = { googleDeviceId: 'google-camera', streamingDeviceId: 'DEVICE_CAMERA' };
  let flow = setup(
    context,
    { apiAccess: { oauth2: 'fixture-oauth' } },
    { resolveCameraIds: () => (++calls === 1 ? pending.promise : Promise.resolve(ids)) },
  );
  let opening = flow.streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  await setImmediate();
  let stopping = flow.streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_BUFFER);
  pending.resolve(ids);
  await Promise.all([opening, stopping]);
  assert.equal(
    flow.transport.calls.some(([type]) => type === 'open'),
    false,
  );
  await flow.streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  assert.equal(flow.transport.calls.filter(([type]) => type === 'open').length, 1);
});

test('shutdown can finish before a camera ID lookup and a late result cannot replace the next source', async (context) => {
  let pending = Promise.withResolvers();
  let calls = 0;
  let flow = setup(
    context,
    { apiAccess: { oauth2: 'fixture-oauth' } },
    { resolveCameraIds: () => (++calls === 1 ? pending.promise : Promise.resolve({ googleDeviceId: 'current' })) },
  );
  let opening = flow.streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  await setImmediate();
  assert.equal(calls, 1);
  await flow.streamer.stopEverything();
  await flow.streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  pending.resolve({ googleDeviceId: 'retired' });
  await opening;
  let opens = flow.transport.calls.filter(([action]) => action === 'open');
  assert.deepEqual(opens.map(([, , ids]) => ids), [{ googleDeviceId: 'current' }]);
});

test('a start during account replacement cannot install IDs from the retiring device', async (context) => {
  let { streamer, transport } = setup(
    context,
    { apiAccess: { oauth2: 'fixture', accountUUID: 'old' } },
    { resolveCameraIds: async (uuid) => ({ googleDeviceId: uuid }) },
  );
  let changing = streamer.onUpdate({ nest_google_device_uuid: 'replacement', apiAccess: { oauth2: 'fixture', accountUUID: 'new' } });
  let starting = streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  await Promise.all([changing, starting]);
  let opens = transport.calls.filter(([action]) => action === 'open');
  assert.deepEqual(opens.map(([, , ids]) => ids), [{ googleDeviceId: 'replacement' }]);
});

test('Streamer discards old credential lookup results and retries acquisition with refreshed credentials', async (context) => {
  let pending = Promise.withResolvers();
  let calls = 0;
  let flow = setup(
    context,
    { apiAccess: { oauth2: 'previous' } },
    { resolveCameraIds: () => (++calls === 1 ? pending.promise : Promise.resolve({ googleDeviceId: 'current' })) },
  );
  let opening = flow.streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  await setImmediate();
  let refreshing = flow.streamer.onUpdate({ apiAccess: { oauth2: 'current' } });
  pending.resolve({ googleDeviceId: 'obsolete' });
  await Promise.all([opening, refreshing]);
  let opens = flow.transport.calls.filter(([action]) => action === 'open');
  assert.deepEqual(opens.map(([, , ids]) => ids), [{ googleDeviceId: 'current' }]);
});

test('Streamer fails closed when the selected account cannot supply camera identity', async (context) => {
  let flow = setup(context, { apiAccess: { oauth2: 'fixture-oauth' } }, { resolveCameraIds: async () => undefined });
  await assert.rejects(flow.streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER), /Camera identity unavailable/);
  assert.equal(
    flow.transport.calls.some(([type]) => type === 'open'),
    false,
  );
});

test('Streamer closes the old account before replacing transport credentials and IDs', async (context) => {
  let flow = setup(
    context,
    { apiAccess: { accountUUID: 'first', oauth2: 'first', fieldTest: false } },
    { resolveCameraIds: async () => ({ googleDeviceId: 'camera' }) },
  );
  await flow.streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  let update = context.mock.method(flow.transport, 'update', (options) => flow.transport.calls.push(['update', options]));
  await flow.streamer.onUpdate({ apiAccess: { accountUUID: 'second', oauth2: 'second', fieldTest: true } });
  let close = flow.transport.calls.findIndex(([type]) => type === 'close');
  let replacement = flow.transport.calls.findIndex(([type, options]) => type === 'update' && options.apiAccess?.accountUUID === 'second');
  assert.equal(close < replacement, true);
  assert.equal(update.mock.calls[0].arguments[0].apiAccess.accountUUID, 'second');
});

function opusPacket(time, id = 0xff) {
  let bytes = Buffer.alloc(15);
  bytes[0] = 128;
  bytes[1] = 110;
  bytes.writeUInt32BE(time, 4);
  bytes.set([0xf8, id, 0xfe], 12);
  return bytes;
}

test('modern talkback plays a burst in order across a timestamp jump and cancels pending audio on close', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  context.mock.method(performance, 'now', () => Date.now());
  let { streamer, transport } = setup(context);
  let sent = [];
  transport.sendAudio = async (data, samples) => sent.push([data[1], samples]);
  await transport.open();
  let sink = streamer.startOpusTalkback();
  sink.write(opusPacket(0, 1));
  let longer = opusPacket(1920, 2);
  longer[12] = 0xf9; // Two 20 ms frames before the RTP clock jumps.
  sink.write(longer);
  sink.write(opusPacket(16320, 3));
  sink.write(opusPacket(18240, 4));
  advance(context, 39);
  assert.deepEqual(sent, [[1, 960]]);
  advance(context, 1);
  advance(context, 39);
  assert.deepEqual(sent, [[1, 960], [2, 1920]]);
  advance(context, 1);
  assert.deepEqual(sent[2], [3, 960]);
  sink.close();
  advance(context, 1200);
  assert.deepEqual(sent.map(([id]) => id), [1, 2, 3, undefined]);
});

test('modern talkback paces remote Opus and retires only its speaker on mute or release', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  let sent = [];
  transport.sendAudio = async (data) => sent.push([...data]);
  await transport.open();
  let first = streamer.startOpusTalkback();
  let second = streamer.startOpusTalkback();
  first.write(Buffer.alloc(2));
  first.write(Buffer.alloc(15, 0x9f));
  first.write(opusPacket(0));
  first.write(opusPacket(0));
  first.write(opusPacket(1920));
  second.write(opusPacket(0));
  assert.equal(sent.length, 1);
  advance(context, 50);
  assert.deepEqual(sent, [
    [248, 255, 254],
    [248, 255, 254],
  ]);
  first.write(opusPacket(3840));
  await streamer.onUpdate({ audio_enabled: false });
  advance(context, 100);
  assert.deepEqual(sent.slice(2), [[]]);
  await streamer.onUpdate({ audio_enabled: true });
  second.write(opusPacket(0));
  first.close();
  first.write(opusPacket(4800));
  assert.equal(sent.length, 4);
  advance(context, 1200);
  second.close();
  assert.deepEqual(sent.slice(3), [[248, 255, 254], []]);
});


for (let type of [Streamer.MESSAGE_TYPE.START_LIVE, Streamer.MESSAGE_TYPE.START_RECORD]) {
  test(type + ' joins HEVC at a clean picture with matching headers and skips leading RASL', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let { streamer, transport } = setup(context, {}, {}, 'h265');
    await streamer.onMessage(type, { sessionID: 'hevc' });
    let source = await readFile(new URL('../src/res/Nest_camera_off.h265', import.meta.url));
    let headers = H265.getNALUnits(source).filter((unit) => unit.type >= 32 && unit.type <= 34).map((unit) => unit.data);
    transport.emitMedia({ type: 'video', nals: headers, timestamp: 100000 });
    let emit = (time, nal) => transport.emitMedia({ type: 'video', nals: [Buffer.from([nal << 1, 1, 0xe0])], timestamp: time });
    emit(100010, 1);
    assert.equal(streamer.captureFrame(), undefined);
    emit(100100, 21);
    emit(100060, 8);
    emit(100140, 1);
    let capture = streamer.captureFrame();
    assert.equal(capture.format, 'hevc');
    assert.deepEqual(H265.getNALUnits(capture.data).map((unit) => unit.type), [32, 33, 34, 21, 1]);
    advance(context, 500);
    assert.deepEqual(media(hooks.instances[0]).map(({ data }) => data[0] >> 1), [32, 33, 34, 21, 1]);
  });
}

test('reconnect includes earlier audio arriving inside the playout window in the shared RTP epoch', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(t);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'epoch', options: { includeAudio: true } });
  let audio = (timestamp) => transport.emitMedia({ type: 'audio', codec: 'opus', timestamp, data: Buffer.of(0xf8, 0xff, 0xfe) });
  let muxer = hooks.instances[0];
  addVideo(transport, 100000);
  audio(100000);
  advance(t, 400);
  transport.setState(WebRTC.STATE.RECONNECTING);
  transport.setState(WebRTC.STATE.READY);
  addVideo(transport, 100040);
  advance(t, 10);
  audio(99980);
  advance(t, 500);
  await setImmediate();
  assert.equal(muxer.closed, false);
  let ticks = (track) => {
    let packets = media(muxer, track);
    return (packets.at(-1).timestamp - packets[0].timestamp) >>> 0;
  };
  assert.equal(ticks('audio'), 960);
  assert.equal(ticks('video'), 7200);
});

test('late Opus across reconnect cannot overlap the previous receiver clock or retire live video', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(t);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live', options: { includeAudio: true } });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'clip', options: { includeAudio: true } });
  let audio = (timestamp) => transport.emitMedia({ type: 'audio', codec: 'opus', timestamp, data: Buffer.of(0xf8, 0xff, 0xfe) });
  addVideo(transport);
  audio(100000);
  advance(t, 400);
  transport.setState(WebRTC.STATE.RECONNECTING);
  transport.setState(WebRTC.STATE.READY);
  addVideo(transport, 100040);
  advance(t, 350);
  // The new video epoch is committed. The first two packets start before the previous 20 ms packet ends.
  for (let timestamp of [99980, 100010, 100020, 100040]) {
    audio(timestamp);
  }
  addVideo(transport, 100080, false);
  advance(t, 400);
  await setImmediate();
  for (let [index, muxer] of hooks.instances.entries()) {
    assert.equal(muxer.closed, false);
    assert.equal(media(muxer).length, 7);
    let packets = media(muxer, 'audio');
    let ticks = packets.map(({ timestamp }) => (timestamp - packets[0].timestamp) >>> 0);
    assert.deepEqual(ticks, index === 0 ? [0, 960, 1920] : [0, 1920]);
  }
});


for (let duration of [1500, 3000]) {
  test('live video catches up independently of current audio and recording, delay=' + duration, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });

    let { streamer, transport } = setup(t);
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'live', options: { includeAudio: true } });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'clip', options: { includeAudio: true } });
    let [live, clip] = hooks.instances;
    let audio = (timestamp) => transport.emitMedia({ type: 'audio', codec: 'opus', timestamp, data: Buffer.of(0xf8, 0xff, 0xfe) });
    addVideo(transport);
    audio(100000);
    advance(t, 400);
    for (let index = 1; index <= duration / 20; index++) {
      audio(100000 + index * 20);
      advance(t, 20);
    }
    let times = [];
    hooks.send = (muxer, data, metadata) => {
      if (muxer === live && metadata.track === 'video' && metadata.last === true) {
        times.push(Date.now());
      }
      return true;
    };
    for (let index = 1; index <= duration * 30 / 1000; index++) {
      addVideo(transport, 100000 + index * 1000 / 30, index % 30 === 0);
    }
    audio(100020 + duration);
    advance(t, 100);
    assert.ok(times.length > 0 && times.length <= 10);
    assert.equal(media(live, 'audio').length, duration / 20 + 2);
    assert.equal(media(clip).length, duration * 30 / 1000 + 3);
    advance(t, 1000);
    // A newer IDR in the burst must not erase motion while audio is current.
    let frames = duration * 30 / 1000;
    assert.equal(times.length, frames);
    assert.ok(times.at(-1) - times[0] >= (frames - 1) * 8);
    assert.equal(media(live, 'audio').length, duration / 20 + 2);
    for (let muxer of [live, clip]) {
      let packets = media(muxer).filter(({ last }) => last === true);
      assert.equal(packets.length, frames + 1);
      for (let [index, packet] of packets.entries()) {
        assert.equal((packet.timestamp - packets[0].timestamp) >>> 0, index * 3000);
      }
    }
  });
}

test('overlapping camera owners with the same UUID keep independent delivery deadlines', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  let transport = new Transport();
  let first = new Streamer('streamer-test-' + nextID, { online: true, streaming_enabled: true }, { webrtc: transport });
  context.after(() => first.stopEverything());
  let second = setup(context);
  await first.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'view' });
  await second.streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'view' });
  addVideo(transport);
  addVideo(second.transport);
  advance(context, 400);
  for (let muxer of hooks.instances) {
    assert.equal(media(muxer).length, 3);
  }
});

test('a receiver drain wakes only its owner and a late drain cannot wake its replacement', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  let first = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'view' });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'record' });
  addVideo(transport);
  advance(context, 400);
  let [view, recording] = hooks.instances;
  let ticks = context.mock.method(recording, 'blocked');
  view.resume('video');
  advance(context, 10);
  assert.equal(ticks.mock.callCount(), 0);
  await first.stop();
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'view' });
  advance(context, 10);
  let replacement = context.mock.method(hooks.instances[2], 'blocked');
  view.settings.onReady();
  view.settings.onClose(new Error('retired receiver'));
  assert.throws(() => first.start({}, {}), /closed/);
  advance(context, 10);
  assert.equal(replacement.mock.callCount(), 0);
  assert.equal(hooks.instances[2].closed, false);
  assert.equal(recording.closed, false);
});

test('a late shutdown cannot unregister a new Streamer with the same device UUID', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let retired = new Streamer('streamer-test-' + nextID, {}, { webrtc: new Transport() });
  let { streamer, transport } = setup(t);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'replacement' });
  addVideo(transport);
  advance(t, 400);
  let muxer = hooks.instances[0];
  let before = media(muxer).length;
  await retired.stopEverything();
  addVideo(transport, 100400);
  advance(t, 500);
  assert.ok(media(muxer).length > before);
});

test('a lost source reference prevents snapshot and live bootstrap until the replacement keyframe', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  addVideo(transport);
  assert.ok(streamer.captureFrame());
  assert.equal(addVideo(transport), false, 'duplicate picture invalidates decoder continuity');
  assert.equal(streamer.captureFrame(), undefined);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'joining' });
  assert.equal(addVideo(transport, 100040, false), false);
  advance(context, 400);
  assert.equal(media(hooks.instances[0]).length, 0);
  addVideo(transport, 100400);
  advance(context, 400);
  assert.ok(streamer.captureFrame());
  assert.equal(media(hooks.instances[0]).length, 3);
});

test('pre-roll follows retained keyframe indexes without scanning intervening deltas', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context, {}, { bufferDuration: 8000 });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  for (let index = 0; index < 240; index++) {
    addVideo(transport, Date.now(), index % 30 === 0);
    advance(context, 33);
  }
  let reads = context.mock.method(MediaTimeline.prototype, 'get');
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'clip', options: { recordTime: Date.now() - 4000 } });
  let indexes = reads.mock.calls.filter((call) => call.arguments[0] === 'video').map((call) => call.arguments[1]);
  assert.deepEqual(indexes, [210, 180, 150, 120, 90]);
  advance(context, 100);
  assert.ok(media(hooks.instances[0]).length > 0);
});

test('live startup does not search the retained video for a starting picture', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  addVideo(transport);
  for (let index = 1; index <= 30; index++) {
    addVideo(transport, 100000 + index * 30, false);
  }
  let reads = context.mock.method(MediaTimeline.prototype, 'get');
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'viewer' });
  assert.equal(reads.mock.calls.filter((call) => call.arguments[0] === 'video').length, 0);
  advance(context, 400);
  assert.equal(media(hooks.instances[0]).length, 0);
});

test('a busy camera does not poll an idle camera before its own delivery deadline', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let idle = setup(context);
  let busy = setup(context);
  await idle.streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'idle' });
  await busy.streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'busy' });
  let ticks = context.mock.method(hooks.instances[0], 'blocked');
  advance(context, 10);
  let initial = ticks.mock.callCount();
  for (let index = 0; index < 15; index++) {
    addVideo(busy.transport, Date.now(), index === 0);
    advance(context, 40);
  }
  assert.ok(media(hooks.instances[1]).length > 0);
  assert.equal(ticks.mock.callCount(), initial);
  addVideo(idle.transport, Date.now());
  advance(context, 350);
  assert.equal(media(hooks.instances[0]).length, 3);
});

test('READY wakes a retained first picture without needing a second packet', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'viewer' });
  transport.setState(WebRTC.STATE.RECONNECTING);
  addVideo(transport);
  advance(context, 50);
  assert.equal(media(hooks.instances[0]).length, 0);
  transport.setState(WebRTC.STATE.READY);
  advance(context, 320);
  assert.equal(media(hooks.instances[0]).length, 3);
});

test('live startup waits for a fresh keyframe when the retained index has expired', async (context) => {
  context.mock.method(performance, 'now', () => Date.now());
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context, {}, { bufferDuration: 2000 });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  addVideo(transport);
  advance(context, 3000);
  addVideo(transport, 103000, false);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'viewer' });
  advance(context, 400);
  assert.equal(media(hooks.instances[0]).length, 0);
  addVideo(transport, 103040);
  advance(context, 400);
  assert.equal(media(hooks.instances[0]).length, 3);
});

test('tier timing matches only submitted pictures, including out-of-order FFmpeg reports', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
  let logs = [];
  let { streamer, transport } = setup(t, {}, {
    ffmpegDebug: true,
    log: { info() {}, warn() {}, error() {}, success() {}, debug: (...args) => logs.push(args) },
  });
  let tier = { id: 1, width: 1280, height: 720 };
  let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'tier-1', options: { tier } });
  let done = Promise.withResolvers();
  let startTier = t.mock.fn(() => ({ finished: done.promise, stop: () => done.resolve({ expected: true }) }));
  output.start({ startTier }, { tier });
  let { onVideoProgress } = startTier.mock.calls[0].arguments[0];
  addVideo(transport);
  advance(t, 10);
  transport.emitMedia({
    type: 'video', codec: 'h264', data: Buffer.from([0, 0, 0, 1, 0x61, 2]), timestamp: 100040, relativeArrivalMs: 1200,
  });
  addVideo(transport, 100080, false);
  advance(t, 100);
  onVideoProgress(1, 3599);
  onVideoProgress(2, 7200);
  onVideoProgress(3, 3600);
  onVideoProgress(4, 3600);
  transport.setState(WebRTC.STATE.RECONNECTING);
  transport.setState(WebRTC.STATE.READY);
  onVideoProgress(5, 0); // A delayed report from the previous source must no longer match.
  await output.stop();
  let summary = logs.find(([message]) => message.startsWith('Media stream summary'))[4];
  assert.equal(summary.matchedVideoFrames, 2);
  assert.equal(summary.maxVideoBacklogMs, 40);
  let timing = logs.find(([message]) => message.startsWith('Video timing'))[2];
  assert.equal(timing.relativeArrivalMs, 1200);
  assert.equal(timing.backlogMs, 40);
  assert.equal(timing.queueMs + timing.ffmpegMs, 100);
  assert.equal(summary.maxFfmpegMs, timing.ffmpegMs);
});

test('tier debug mode passes media straight through without a packet monitor', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
  let logs = [];
  let { streamer } = setup(context, {}, {
    ffmpegDebug: true,
    log: { info() {}, warn() {}, error() {}, success() {}, debug: (...args) => logs.push(args) },
  });
  let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'tier-1' });
  let done = Promise.withResolvers();
  let startTier = context.mock.fn(() => ({ finished: done.promise, stop: () => done.resolve({ expected: true }) }));
  let onData = context.mock.fn();
  output.start({ startTier }, { tier: { id: 1 }, onData });
  let settings = startTier.mock.calls[0].arguments[0];
  assert.equal(settings.onVideoPacket, undefined);
  assert.equal(settings.onData, onData);
  settings.onVideoProgress(10);
  advance(context, 1000);
  settings.onVideoProgress(10);
  advance(context, 1100);
  settings.onVideoProgress(15);
  await output.stop();
  let summary = logs.find((entry) => entry[0].startsWith('Media stream summary'))[4];
  assert.equal(summary.ffmpegSampledFrames, 15);
  assert.equal(summary.maxProgressGapMs, 2100);
  assert.equal(summary.videoProgressGaps, 1);
  assert.equal(logs.filter(([message]) => message.startsWith('FFmpeg video progress resumed')).length, 1);
});

test('initial buffering failure retries while demand remains and cancels on stop', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
  let { streamer, transport } = setup(t);
  let attempts = 0;
  transport.open = async () => {
    if (++attempts < 3) {
      return false;
    }
    transport.setState(WebRTC.STATE.READY);
  };
  await assert.rejects(streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER), /connection failed/);
  t.mock.timers.tick(0);
  await setImmediate();
  assert.equal(attempts, 2);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(transport.state, WebRTC.STATE.READY);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_BUFFER);
  attempts = 0;
  await assert.rejects(streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER), /connection failed/);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_BUFFER);
  t.mock.timers.tick(30000);
  await setImmediate();
  assert.equal(attempts, 1);
});

for (let shutdown of [false, true]) {
  test('throwing close notification cannot strand a source or another output, shutdown=' + shutdown, async (t) => {
    let { streamer, transport } = setup(t);
    let output = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
      sessionID: 'first',
      options: {
        onClose() {
          throw new Error('Controller unavailable');
        },
      },
    });
    if (shutdown === true) {
      await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'second' });
      await streamer.stopEverything();
    } else {
      await output.stop();
    }
    assert.equal(transport.state, WebRTC.STATE.CLOSED);
    assert.ok(hooks.instances.every((muxer) => muxer.closed === true));
    assert.equal(streamer.hasActiveStreams(), false);
  });
}

for (let duration of [1000, 6100, 9100]) {
  test('live drain keeps overdue audio with video and rejoins long backlogs at a keyframe, pause=' + duration, async (t) => {
    t.mock.method(performance, 'now', () => Date.now());
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let logs = [];
    let { streamer, transport } = setup(t, {}, {
      bufferDuration: 8000, ffmpegDebug: true,
      log: { debug: (...args) => logs.push(args), info() {}, warn() {}, error() {}, success() {} },
    });
    for (let sessionID of ['slow', 'fast']) {
      await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID, options: { includeAudio: true } });
    }
    let [slow, fast] = hooks.instances;
    let blocked = false;
    hooks.send = (muxer) => muxer !== slow || blocked === false;
    for (let ms = 0; ms < 1000 + duration; ms += 20) {
      blocked = ms >= 1000;
      if (ms % 40 === 0) {
        addVideo(transport, 100000 + ms, ms % 1000 === 0);
      }
      transport.emitMedia({ type: 'audio', timestamp: 100000 + ms, data: Buffer.of(0xf8, 0xff, 0xfe) });
      advance(t, 20);
    }
    let before = media(slow).length;
    let audioBefore = media(slow, 'audio').length;
    assert.ok(media(fast).length > before);
    blocked = false;
    slow.resume('video');
    slow.resume('audio');
    let elapsed = (packets, index, rate) =>
      ((packets.at(index).timestamp - packets[0].timestamp) >>> 0) / rate;
    for (let i = 0; i < 50; i++) {
      advance(t, 10);
      assert.ok(elapsed(media(slow, 'audio'), -1, 48) - elapsed(media(slow), -1, 90) <= 60);
    }
    let video = media(slow);
    let audio = media(slow, 'audio');
    let skips = logs.filter(([message]) => message.startsWith('Live video skip'));
    if (duration > 2000) {
      assert.equal(skips.length, 1);
      assert.equal(skips[0][2], 'slow');
      let skip = skips[0][3];
      assert.equal(skip.reason, duration > 8000 ? 'retention' : 'catch-up');
      assert.ok(skip.skippedFrames > 0);
      assert.equal(skip.skippedMs, duration > 8000 ? undefined : skip.skippedFrames * 40);
      assert.equal(media(slow)[before].data[0] & 31, 7);
      assert.equal(media(slow)[before + 2].data[0] & 31, 5);
      assert.equal(elapsed(audio, audioBefore, 48), Math.floor((1000 + duration) / 1000) * 1000);
      assert.ok(elapsed(video, -1, 90) >= duration);
    } else {
      assert.equal(skips.length, 0);
      assert.equal(elapsed(audio, audioBefore, 48), audioBefore * 20);
      assert.equal(media(slow)[before].data[0] & 31, 1);
    }
  });
}

test('a backwards wall-clock correction does not stall live RTP delivery', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let elapsed = Date.now;
  let { streamer, transport } = setup(t);
  t.mock.method(performance, 'now', elapsed);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'viewer' });
  let before = 0;
  // Let the direct live delay settle before measuring one second of delivery.
  for (let ms = 0; ms < 7000; ms += 40) {
    if (ms === 6000) {
      before = media(hooks.instances[0]).length;
      t.mock.method(Date, 'now', () => elapsed() - 5000);
    }
    addVideo(transport, 100000 + ms, ms % 1000 === 0);
    advance(t, 40);
  }
  assert.equal(media(hooks.instances[0]).length - before, 25);
});

for (let upgrade of [true, false]) {
  test('tier startup delivers the first complete preview without waiting for HD, upgrade=' + upgrade, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let { streamer, transport } = setup(t);
    let tier = { width: 1920, height: 1080 };
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'high', options: { tier, waitForReady: 2000 } });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'copy' });
    let picture = (sps) => transport.emitMedia({
      type: 'video', codec: 'h264', timestamp: Date.now(), data: keyframe, keyFrame: true, codecConfig: { sps, pps: Buffer.of(0x68, 1) },
    });
    let preview = sequenceParameterSet({ widthMbs: 40, heightMbs: 23, crop: [0, 0, 0, 4] });
    let hd = sequenceParameterSet({ crop: [0, 0, 0, 4] });
    // The first preview can arrive before FFmpeg attaches its input.
    let pending = t.mock.method(hooks.instances[0], 'blocked', () => true);
    picture(preview);
    advance(t, 100);
    pending.mock.restore();
    hooks.instances[0].resume('video');
    advance(t, 400);
    assert.deepEqual(media(hooks.instances[0])[0].data, preview);
    assert.equal(media(hooks.instances[1]).length, 3);
    picture(upgrade === true ? hd : preview);
    advance(t, 400);
    let pictures = media(hooks.instances[0]);
    assert.deepEqual(pictures[3].data, upgrade === true ? hd : pictures[2].data);
    assert.deepEqual(pictures.at(-1).data, pictures[2].data);
  });
}

test('the largest active tier controls source quality and unrestricted consumers keep full demand', async (t) => {
  let { streamer, transport } = setup(t);
  let sizes = [];
  transport.requestVideoSize = (size) => sizes.push(size);
  let start = (sessionID, tier) => streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID, options: { tier } });
  let high = await start('high', { width: 1920, height: 1080 });
  let low = await start('low', { width: 640, height: 360 });
  assert.equal(sizes.at(-1), 1080);
  await high.stop();
  assert.equal(sizes.at(-1), 360);
  let copy = await start('copy');
  assert.equal(sizes.at(-1), Infinity);
  await copy.stop();
  assert.equal(sizes.at(-1), 360);
  await low.stop();
});

for (let modern of [true, false]) {
  test('keyframe bursts do not inflate the playout delay or alter RTP time, modern=' + modern, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
    let { streamer, transport } = setup(t);
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
    addVideo(transport);
    advance(t, 1300);
    addVideo(transport, 100040);
    let options = modern === true ? { tier: { width: 1280, height: 720 } } : {};
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'viewer', options });
    addVideo(transport, 100080);
    addVideo(transport, 100120, false);
    advance(t, 60);
    assert.equal(media(hooks.instances[0]).length, modern === true ? 4 : 0);
    advance(t, 300);
    let packets = media(hooks.instances[0]);
    assert.equal(packets.length, 4);
    assert.equal((packets.at(-1).timestamp - packets[0].timestamp) >>> 0, 3600);
  });
}

test('a cold Modern HomeKit tier starts its media clock at the first picture after queued Opus', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
    sessionID: 'cold-tier',
    options: { includeAudio: true, tier: { width: 1920, height: 1080 } },
  });
  transport.setState(WebRTC.STATE.CONNECTED);
  for (let offset = 0; offset < 2280; offset += 20) {
    transport.emitMedia({ type: 'audio', timestamp: 100000 + offset, data: Buffer.from([0xf8, 0xff, 0xfe]) });
  }
  addVideo(transport, 102300);
  addVideo(transport, 102340, false);
  transport.setState(WebRTC.STATE.READY);
  advance(context, 100);
  // A late packet before the IDR must follow the same rule as queued audio.
  for (let offset of [2280, 2300, 2320, 2340]) {
    transport.emitMedia({ type: 'audio', timestamp: 100000 + offset, data: Buffer.from([0xf8, 0xff, 0xfe]) });
  }
  advance(context, 100);
  let muxer = hooks.instances[0];
  assert.equal(media(muxer, 'audio').length, 3);
  let packets = media(muxer);
  assert.equal(packets.length, 4);
  assert.equal((packets[3].timestamp - packets[0].timestamp) >>> 0, 3600);
});

test('standard live copy anchors both tracks at the first keyframe after early audio', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(context, {}, { ffmpegDebug: true });
  let viewer = await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'copy', options: { includeAudio: true } });
  viewer.start({ startLive: () => [] }, { transcode: false });
  let muxer = hooks.instances[0];
  for (let offset = 0; offset < 540; offset += 20) {
    transport.emitMedia({ type: 'audio', timestamp: 100000 + offset, data: Buffer.from([0xf8, 0xff, 0xfe]) });
    advance(context, 20);
  }
  assert.equal(media(muxer, 'audio').length, 0);
  addVideo(transport, 100541);
  addVideo(transport, 100574, false);
  addVideo(transport, 100624, false);
  for (let offset of [540, 560, 580, 600, 620]) {
    transport.emitMedia({ type: 'audio', timestamp: 100000 + offset, data: Buffer.from([0xf8, 0xff, 0xfe]) });
  }
  advance(context, 500);
  assert.equal(media(muxer)[0].timestamp, 0);
  assert.equal(media(muxer, 'audio')[0].timestamp, 19 * 48);
  assert.equal(media(muxer, 'audio').length, 4);
  let pictures = media(muxer).filter(({ last }) => last === true);
  assert.deepEqual(pictures.map(({ timestamp }) => (timestamp - pictures[0].timestamp) >>> 0), [0, 2970, 7470]);
});

test('a long video-only backlog rejoins at a recent IDR without losing audio or recording frames', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(t, {}, { bufferDuration: 8000 });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'view', options: { includeAudio: true } });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_RECORD, { sessionID: 'clip', options: { includeAudio: true } });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
    sessionID: 'shared', options: { includeAudio: true, tier: { width: 1920, height: 1080 } },
  });
  let [view, clip, shared] = hooks.instances;
  addVideo(transport);
  for (let ms = 0; ms < 5600; ms += 20) {
    transport.emitMedia({ type: 'audio', timestamp: 100000 + ms, data: Buffer.of(0xf8, 0xff, 0xfe) });
    advance(t, 20);
  }
  for (let ms = 40; ms < 5600; ms += 40) {
    addVideo(transport, 100000 + ms, ms === 5000);
  }
  advance(t, 500);
  let packets = media(view);
  assert.deepEqual(packets.slice(3, 6).map(({ data }) => data[0] & 31), [7, 8, 5]);
  assert.equal((packets[5].timestamp - packets[0].timestamp) >>> 0, 5000 * 90);
  assert.equal(media(view, 'audio').length, 280);
  advance(t, 1500);
  for (let output of [clip, shared]) {
    assert.equal(media(output).filter(({ last }) => last === true).length, 140);
  }
});

test('standard live headroom follows the receiver estimate without retiming RTP or delaying Modern tiers', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(t);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'direct' });
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'tier', options: { tier: { width: 1280, height: 720 } } });
  let [direct, tier] = hooks.instances;
  let delays = new Map([[direct, []], [tier, []]]);
  hooks.send = (muxer, data, packet) => {
    if (packet.track === 'video' && packet.last === true) {
      let samples = delays.get(muxer);
      samples.push(Date.now() - 100000 - samples.length * 40);
    }
    return true;
  };
  t.mock.getter(transport, 'videoDelayMs', () => Date.now() < 106400 ? 11 : 210);
  for (let index = 0; index < 300; index++) {
    addVideo(transport, 100000 + index * 40, index === 0);
    let interval = index < 160 ? 40 : index % 2 === 0 ? 70 : 10;
    for (let ms = 0; ms < interval; ms++) {
      t.mock.timers.tick(1);
    }
  }
  advance(t, 400);
  assert.ok(delays.get(direct)[150] <= 220);
  assert.ok(delays.get(direct)[299] >= 290 && delays.get(direct)[299] <= 310);
  assert.ok(Math.max(...delays.get(tier)) <= 50);
  for (let muxer of [direct, tier]) {
    let pictures = media(muxer).filter(({ last }) => last === true);
    assert.equal(pictures.length, 300);
    for (let [index, packet] of pictures.entries()) {
      assert.equal((packet.timestamp - pictures[0].timestamp) >>> 0, index * 3600);
    }
  }
});

test('live and recording starts share the pending recovery acquisition', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(t);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  let gate = Promise.withResolvers();
  let open = t.mock.method(transport, 'open', async () => {
    await gate.promise;
    transport.setState(WebRTC.STATE.READY);
  });
  transport.setState(WebRTC.STATE.RECONNECTING);
  transport.setState(WebRTC.STATE.CLOSED);
  advance(t, 10);
  await setImmediate();
  let starts = [Streamer.MESSAGE_TYPE.START_LIVE, Streamer.MESSAGE_TYPE.START_RECORD].map((action) =>
    streamer.onMessage(action, { sessionID: action }));
  await setImmediate();
  assert.equal(open.mock.callCount(), 1);
  assert.equal(hooks.instances.length, 0);
  gate.resolve();
  await Promise.all(starts);
  assert.equal(hooks.instances.length, 2);
});

test('fallback starts after the previous audio tail when the source runs ahead of local time', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(t);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'ahead', options: { includeAudio: true } });
  let timestamp = performance.timeOrigin + performance.now() + 5000;
  addVideo(transport, timestamp);
  transport.emitMedia({ type: 'audio', codec: 'opus', timestamp, data: Buffer.of(248, 1) });
  advance(t, 500);
  let muxer = hooks.instances[0];
  assert.equal(media(muxer, 'audio').length, 1);
  await streamer.onUpdate({ online: false });
  advance(t, 1500);
  assert.equal(muxer.closed, false);
  assert.ok(media(muxer, 'audio').length > 1);
});

test('reconnect waits for a delayed earlier picture before committing a later audio clock', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(t);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'ahead', options: { includeAudio: true } });
  addVideo(transport, 100000);
  advance(t, 400);
  transport.setState(WebRTC.STATE.RECONNECTING);
  transport.setState(WebRTC.STATE.READY);
  transport.emitMedia({ type: 'audio', codec: 'opus', timestamp: 100020, data: Buffer.of(248, 1) });
  advance(t, 400);
  addVideo(transport, 100000);
  advance(t, 500);
  let muxer = hooks.instances[0];
  assert.equal(muxer.closed, false);
  assert.equal(media(muxer, 'audio').length, 1);
  assert.equal(media(muxer).filter((packet) => packet.last === true).length, 2);
});

test('silence after unknown Opus duration cannot move behind the last audio write', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  let { streamer, transport } = setup(t);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'silence', options: { includeAudio: true } });
  addVideo(transport);
  transport.emitMedia({ type: 'audio', codec: 'opus', timestamp: 100200, data: Buffer.of(3) });
  advance(t, 500);
  for (let timestamp of [100100, 100180, 100300]) {
    addVideo(transport, timestamp, false);
    advance(t, 100);
  }
  let muxer = hooks.instances[0];
  assert.equal(muxer.closed, false);
  let packets = media(muxer, 'audio');
  assert.ok(packets.length > 1);
  assert.ok(packets[1].timestamp > packets[0].timestamp);
});

for (let fps of [10, 30]) {
  test('live clocks follow sustained arrival drift at ' + fps + ' fps without changing A/V timestamps', async (context) => {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
    let { streamer, transport } = setup(context);
    let tier = { width: 1920, height: 1080, sound: true };
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'modern', options: { tier, includeAudio: true } });
    await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'standard', options: { includeAudio: true } });
    let [modern, standard] = hooks.instances;
    let delays = new Map([[modern, {}], [standard, {}]]);

    // Compress the overnight phase change into 80 seconds, then hold the new phase.
    let arrival = (time) => Math.round(time - Math.min(1600, time / 50));
    hooks.send = (muxer, data, packet) => {
      if (packet.last === true) {
        let rate = packet.track === 'audio' ? 48 : 90;
        delays.get(muxer)[packet.track] = Date.now() - 100000 - arrival(packet.timestamp / rate);
      }
    };
    for (let tick = 0; tick < 9000; tick++) {
      let time = tick * 10;
      advance(context, 100000 + arrival(time) - Date.now());
      // Submit the whole frame on the nearest 10 ms tick while retaining fractional PTS.
      let frame = Math.round(time * fps / 1000);
      let timestamp = frame * 1000 / fps;
      if (Math.round(timestamp / 10) === tick) {
        addVideo(transport, 100000 + timestamp, frame % fps === 0);
      }
      if (tick % 2 === 0) {
        transport.emitMedia({ type: 'audio', codec: 'opus', timestamp: 100000 + time, data: Buffer.from([248, 255, 254]) });
      }
    }
    for (let track of ['audio', 'video']) {
      assert.ok(delays.get(modern)[track] <= 50, track + ' queued for ' + delays.get(modern)[track] + ' ms');
      assert.ok(delays.get(standard)[track] >= 180 && delays.get(standard)[track] <= 320, JSON.stringify(delays.get(standard)));
    }
    advance(context, 400);
    for (let muxer of [modern, standard]) {
      for (let track of ['audio', 'video']) {
        let packets = media(muxer, track).filter((packet) => packet.last === true);
        assert.equal(packets.length, 90 * (track === 'audio' ? 50 : fps));
        for (let [index, packet] of packets.entries()) {
          assert.equal(packet.timestamp, index * (track === 'audio' ? 960 : 90000 / fps));
        }
      }
    }
  });
}

test('standard live restores its audio and video cushion after the source shifts later', async (context) => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100000 });
  let { streamer, transport } = setup(context);
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID: 'later', options: { includeAudio: true } });
  let delays = {};
  hooks.send = (muxer, data, packet) => {
    if (packet.last === true) {
      delays[packet.track] = Date.now() - 100000 - packet.timestamp / (packet.track === 'audio' ? 48 : 90);
    }
  };
  for (let time = 0; time < 16000; time += 20) {
    if (time === 4000) {
      advance(context, 400);
    }
    if (time % 40 === 0) {
      addVideo(transport, 100000 + time, time % 1000 === 0);
    }
    transport.emitMedia({ type: 'audio', codec: 'opus', timestamp: 100000 + time, data: Buffer.from([248, 255, 254]) });
    advance(context, 20);
  }
  for (let track of ['video', 'audio']) {
    let queued = delays[track] - 400;
    assert.ok(queued >= 190 && queued <= 220, track + ' queued for ' + queued + ' ms');
  }
});
