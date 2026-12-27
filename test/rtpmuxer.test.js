// Verify the FFmpeg media pipe, presentation clocks and encrypted talkback routing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import dgram from 'node:dgram';
import { setImmediate } from 'node:timers/promises';
import MediaMuxer from '../src/camera/mediamuxer.js';
import NutSink from './helpers/nut-sink.js';

const AUDIO = { codec: 'opus', sampleRate: 48000, channels: 2 };
const SILENCE = { data: Buffer.of(248, 255, 254), samples: 960 };
const IDR = [Buffer.of(0x65, 1)];

test('one NUT header binds a pending codec and tracks variable picture times in decode order', async (t) => {
  let output = new MediaMuxer({ videoCodec: 'pending', audio: AUDIO, audioDiagnostics: true });
  t.after(() => output.close());
  let sink = new NutSink();
  assert.equal(output.blocked(), true);
  output.attach(sink);
  assert.throws(() => output.attach(sink), /already attached/);
  assert.throws(() => output.writeVideo(IDR, 0), /not ready/);
  assert.equal(output.configureVideo('invalid'), false);
  assert.equal(output.configureVideo('h264'), true);
  assert.equal(output.configureVideo('h265'), false);
  output.setSourceEpoch(100);
  output.writeAudio(SILENCE, 140);
  assert.throws(() => output.writeVideo(IDR, -10000), /clock window/);
  output.writeVideo(IDR, 100);
  output.writeVideo([Buffer.of(0x61, 2)], 200);
  output.writeVideo([Buffer.of(0x61, 3)], 133);
  assert.ok(sink.header.includes('H264'));
  assert.ok(sink.header.includes('OpusHead'));
  assert.ok(sink.header.includes('30/1'));
  assert.deepEqual(sink.frames.map(({ timestamp, key }) => [timestamp, key]), [[1920, true], [0, true], [9000, false], [2970, false]]);
  assert.deepEqual(sink.frames[1].data, Buffer.of(0, 0, 0, 1, 0x65, 1));
  assert.deepEqual(output.videoTiming, { units: 3, startOffsetMs: 0, endOffsetMs: 100 });
  assert.equal(output.audioTiming.startOffsetMs, 40);
  assert.equal(output.setSourceEpoch(0, 1), -41);
  output.writeVideo(IDR, 0);
  assert.equal(sink.frames.at(-1).timestamp, 9090);
});

test('Opus timing survives rollover, missing samples and a reconnect behind the audio tail', async (t) => {
  let output = new MediaMuxer({ audio: AUDIO, audioDiagnostics: true });
  t.after(() => output.close());
  let sink = new NutSink();
  output.attach(sink);
  output.setSourceEpoch(NaN);
  output.setSourceEpoch(0);
  output.writeVideo(IDR, 0);
  let time = 2 ** 32 / 48 - 10;
  for (let offset of [0, 20, 60, 70]) {
    output.writeAudio(SILENCE, time + offset);
  }
  output.writeAudio({ data: SILENCE.data }, time + 90);
  assert.equal(output.audioTiming.gaps, 1);
  assert.equal(output.audioTiming.maxGapMs, 20);
  assert.equal(output.audioTiming.overlaps, 1);
  assert.equal(output.audioTiming.unknownDurations, 1);
  assert.equal(output.setSourceEpoch(0, 2), 0);
  output.writeAudio(SILENCE, 0);
  assert.equal(sink.frames.at(-1).timestamp, 2 ** 32 + 81 * 48);
  assert.equal(output.deliveryStats(0).audioFrames, 6);
});

test('a full pipe pauses both tracks after the complete picture and wakes only its owner', async () => {
  let wake = 0;
  let sink = new NutSink();
  let output = new MediaMuxer({ audio: AUDIO, audioDiagnostics: true, onReady: () => wake++ });
  output.attach(sink);
  assert.equal(output.videoTiming.startOffsetMs, undefined);
  assert.equal(output.audioTiming.endOffsetMs, undefined);
  sink.receive = () => false;
  assert.equal(output.writeVideo([Buffer.alloc(200000, 0x65)], 100), false);
  assert.equal(sink.frames[0].data.length, 200004);
  assert.equal(output.blocked('audio'), true);
  assert.throws(() => output.writeAudio(SILENCE, 100), /drain/);
  assert.equal(output.deliveryStats(0).backpressureStops, 1);
  sink.writableNeedDrain = false;
  sink.emit('drain');
  assert.equal(wake, 2);
  let failure = new Error('broken pipe');
  sink.emit('error', failure);
  assert.equal(output.error, failure);
  let closing = output.close();
  assert.equal(output.close(), closing);
  await closing;
  sink.emit('drain');
  assert.equal(wake, 2);
  assert.equal(sink.writable, false);
  await assert.rejects(output.prepare(), /closed/);
  assert.throws(() => output.writeVideo(IDR, 110), /closed/);
});

test('invalid and oversized units leave no partial header or clock change', async (t) => {
  assert.throws(() => new MediaMuxer({ videoCodec: 'vp9' }), /codec/);
  for (let audio of [{}, { ...AUDIO, channels: 3 }, { ...AUDIO, sampleRate: 8000 }]) {
    assert.throws(() => new MediaMuxer({ audio }), /format|clock/);
  }
  let output = new MediaMuxer({ videoCodec: 'h265', videoFrameRate: 15, audio: AUDIO, includeAudio: false });
  t.after(() => output.close());
  let sink = new NutSink();
  output.attach(sink);
  assert.equal(output.videoTiming, undefined);
  assert.equal(output.audioTiming, undefined);
  assert.equal(output.deliveryStats(0), undefined);
  assert.throws(() => output.writeAudio(SILENCE, 0), /not configured/);
  assert.throws(() => output.writeVideo([], 0), /complete/);
  assert.throws(() => output.writeVideo([Buffer.of(38, 1, 2), Buffer.of(0)], 0), /complete/);
  assert.throws(() => output.writeVideo(IDR, NaN), /time/);
  assert.throws(() => output.writeVideo([Buffer.alloc(4194305, 1)], 0), /limit/);
  sink.writableLength = 8 * 1024 * 1024;
  assert.throws(() => output.writeVideo([Buffer.of(38, 1, 2)], 0), /limit/);
  assert.equal(sink.header, undefined);
  sink.writableLength = 0;
  output.writeVideo(Buffer.of(0, 0, 0, 1, 38, 1, 2), 400);
  assert.equal(sink.frames[0].timestamp, 0);
  assert.ok(sink.header.includes('HEVC'));
  assert.ok(sink.header.includes('15/1'));
  assert.equal(sink.header.includes('Opus'), false);
  assert.throws(() => output.writeVideo([Buffer.of(38, 1, 2)], 400), /distinct/);
  let audio = new MediaMuxer({ audio: AUDIO });
  t.after(() => audio.close());
  audio.attach(new NutSink());
  assert.throws(() => audio.writeAudio({}, 0), /payload/);
  assert.throws(() => audio.writeAudio({ data: Buffer.alloc(4096) }, 0), /budget/);
  audio.writeAudio(SILENCE, 20);
  assert.throws(() => audio.writeAudio(SILENCE, 0), /increasing/);
});

{
  for (let [family, address] of [['udp4', '127.0.0.1'], ['udp6', '::1']]) {
    test('muxer forwards audio and control over ' + family, { timeout: 5000 }, async (context) => {
      let probe = dgram.createSocket(family);
      probe.bind(0);
      await once(probe, 'listening');
      let port = probe.address().port;
      await new Promise((resolve) => probe.close(resolve));
      let muxer = new MediaMuxer({ family, talkback: { port, payloadType: 110 } });
      context.after(() => muxer.close());
      await muxer.prepare();
      assert.equal(new Set([port, muxer.ports.audioControl, muxer.ports.talkback]).size, 3);
      let control = dgram.createSocket(family);
      let talk = dgram.createSocket(family);
      let sender = dgram.createSocket(family);
      context.after(() => {
        control.close();
        talk.close();
        sender.close();
      });
      control.bind(muxer.ports.audioControl);
      talk.bind(muxer.ports.talkback);
      await Promise.all([once(control, 'listening'), once(talk, 'listening')]);
      let audio = Buffer.from([0x80, 110 | 0x80, 1, 2, 3]);
      let receivedAudio = once(talk, 'message');
      sender.send(audio, port, address);
      assert.deepEqual((await receivedAudio)[0], audio);
      let report = Buffer.from([0x80, 200, 0, 1]);
      let reports = Promise.all([once(control, 'message'), once(talk, 'message')]);
      sender.send(report, port, address);
      for (let received of await reports) {
        assert.deepEqual(received[0], report);
      }
    });
  }
}

// mediamuxer talkback fixtures and contracts.
{
  // Verify encrypted return-audio routing and socket ownership without camera hardware.

  function setup(
    context,
    {
      delayed = false,
      bindError = undefined,
      closeError = undefined,
      allocationError = undefined,
      delayedAllocation = false,
      probePorts = [],
    } = {},
  ) {
    let sockets = [];
    let probes = [];
    let nextPort = 22000;
    context.mock.method(dgram, 'createSocket', () => {
      let socket = new EventEmitter();
      socket.bind = context.mock.fn((port, ready) => {
        socket.inbound = typeof port === 'number';
        socket.port = socket.inbound === true ? port : port.port || (probePorts.shift() ?? nextPort++);
        socket.address = () => ({ port: socket.port });
        socket.ready = ready;
        if (socket.inbound !== true) {
          probes.push(socket);
          if (allocationError !== undefined) {
            queueMicrotask(() => socket.emit('error', allocationError));
          } else if (delayedAllocation !== true) {
            ready();
          }
          return;
        }
        sockets.push(socket);
        socket.ready = ready;
        if (bindError !== undefined) {
          queueMicrotask(() => socket.emit('error', bindError));
        } else if (delayed !== true) {
          ready();
        }
      });
      socket.send = context.mock.fn();
      socket.close = context.mock.fn((done) => {
        if (closeError !== undefined && socket.inbound === true) {
          throw closeError;
        }
        done();
      });
      return socket;
    });
    let talkback = { port: 12001, payloadType: 110 };
    let create = (options = {}) => new MediaMuxer({ talkback, ...options });
    return { sockets, talkback, create, probes };
  }

  test('talkback preserves encrypted bytes, marker-bit routing and control forwarding', async (context) => {
    let { sockets, create, talkback } = setup(context);
    let muxer = create();
    context.after(() => muxer.close());
    await muxer.prepare();
    let socket = sockets[0];
    assert.equal(socket.bind.mock.calls[0].arguments[0], talkback.port);
    for (let packet of [null, {}, Buffer.alloc(0), Buffer.from([0x80])]) {
      socket.emit('message', packet);
    }
    socket.emit('message', Buffer.from([0, 110]));
    assert.equal(socket.send.mock.callCount(), 0);
    for (let type of [110, 110 | 0x80, 200, 201, 50]) {
      let packet = Buffer.from([0x80, type, 1, 2, 3]);
      let before = socket.send.mock.callCount();
      socket.emit('message', packet);
      let destinations = socket.send.mock.calls.slice(before).map((call) => {
        assert.equal(call.arguments[0], packet);
        assert.equal(call.arguments[2], '127.0.0.1');
        return call.arguments[1];
      });
      assert.deepEqual(
        destinations,
        type === 110 || type === (110 | 0x80) ? [muxer.ports.talkback] : [muxer.ports.audioControl, muxer.ports.talkback],
      );
    }
    await muxer.close();
    assert.equal(socket.listenerCount('message'), 0);
    assert.equal(socket.close.mock.callCount(), 1);
    await muxer.close();
    assert.equal(socket.close.mock.callCount(), 1);
  });

  test('stopping during talkback bind waits for readiness and retires only its own socket', async (context) => {
    let { sockets, create } = setup(context, { delayed: true });
    let old = create();
    let replacement = create();
    let starting = old.prepare();
    let stopping = old.close();
    let stopped = false;
    stopping.then(() => {
      stopped = true;
    });
    await setImmediate();
    assert.equal(stopped, false);
    let nextStart = replacement.prepare();
    sockets[1].ready();
    await nextStart;
    sockets[0].ready();
    await starting;
    await stopping;
    assert.equal(sockets[0].close.mock.callCount(), 1);
    assert.equal(sockets[1].close.mock.callCount(), 0);
    assert.equal(replacement.closed, false);
    await replacement.close();
  });

  test('talkback bind failure rejects preparation and releases the failed socket', async (context) => {
    let failure = Object.assign(new Error('Port occupied'), { code: 'EADDRINUSE' });
    let { sockets, create } = setup(context, {
      bindError: failure,
      closeError: Object.assign(new Error('Not running'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' }),
    });
    let muxer = create();
    await assert.rejects(muxer.prepare(), (error) => error === failure);
    await muxer.close();
    assert.equal(muxer.error, failure);
    assert.equal(muxer.closed, true);
    assert.equal(sockets[0].close.mock.callCount(), 1);
  });

  test('runtime UDP errors retire that output without closing another output', async (context) => {
    let { sockets, create } = setup(context);
    let first = create();
    let second = create();
    await first.prepare();
    await second.prepare();
    let failure = new Error('UDP failure');
    sockets[0].emit('error', failure);
    await first.close();
    assert.equal(first.error, failure);
    assert.equal(second.closed, false);
    assert.equal(sockets[1].close.mock.callCount(), 0);
    await second.close();
  });

  for (let type of [200, 201]) {
    test('RTCP type ' + type + ' takes priority over its masked RTP payload type', async (context) => {
      let { sockets, create, talkback } = setup(context);
      talkback.payloadType = type & 0x7f;
      let muxer = create();
      await muxer.prepare();
      sockets[0].emit('message', Buffer.from([0x80, type]));
      assert.deepEqual(
        sockets[0].send.mock.calls.map((call) => call.arguments[1]),
        [muxer.ports.audioControl, muxer.ports.talkback],
      );
      await muxer.close();
    });
  }

  test('unexpected socket close errors remain visible', async (context) => {
    let { create } = setup(context, { closeError: new Error('Unexpected close failure') });
    let muxer = create();
    await muxer.prepare();
    await assert.rejects(muxer.close(), /Unexpected close failure/);
  });

  test('internal audio ports are allocated only as needed and probes close before FFmpeg starts', async (context) => {
    let { create, probes, sockets } = setup(context);
    let record = create({ talkback: undefined });
    await record.prepare();
    assert.equal(probes.length, 0);
    assert.equal(sockets.length, 0);
    assert.deepEqual(record.ports, { audioControl: undefined, talkback: undefined });
    let live = create({ talkback: undefined, audioControl: true });
    await live.prepare();
    assert.equal(probes.length, 1);
    assert.equal(sockets.length, 0);
    assert.equal(typeof live.ports.audioControl, 'number');
    assert.equal(live.ports.talkback, undefined);
    let duplex = create();
    await duplex.prepare();
    assert.equal(probes.length, 4);
    assert.equal(probes[3].port, duplex.ports.talkback + 1);
    assert.equal(sockets.length, 1);
    assert.equal(new Set([live.ports.audioControl, duplex.ports.audioControl, duplex.ports.talkback]).size, 3);
    assert.equal(Object.isFrozen(duplex.ports), true);
    for (let probe of probes) {
      assert.equal(probe.close.mock.callCount(), 1);
    }
    await Promise.all([record.close(), live.close(), duplex.close()]);
  });

  test('concurrent output reservations reject duplicate selections and become reusable after close', async (context) => {
    let { create } = setup(context, { probePorts: [23000, 23001, 23000, 23002, 23003, 23004, 23002, 23000] });
    let first = create();
    let second = create();
    await first.prepare();
    await second.prepare();
    assert.deepEqual(first.ports, { audioControl: 23000, talkback: 23001 });
    assert.deepEqual(second.ports, { audioControl: 23003, talkback: 23004 });
    await first.close();
    let replacement = create();
    await replacement.prepare();
    assert.deepEqual(replacement.ports, { audioControl: 23002, talkback: 23000 });
    await Promise.all([second.close(), replacement.close()]);
  });

  test('cancellation during an internal port probe closes the probe and skips further allocation', async (context) => {
    let { create, probes, sockets } = setup(context, { delayedAllocation: true });
    let muxer = create();
    let starting = muxer.prepare();
    await setImmediate();
    assert.equal(probes.length, 1);
    sockets[0].emit('message', Buffer.from([0x80, 110]));
    assert.equal(sockets[0].send.mock.callCount(), 0);
    let stopping = muxer.close();
    probes[0].ready();
    await starting;
    await stopping;
    assert.equal(probes.length, 1);
    assert.equal(probes[0].close.mock.callCount(), 1);
    assert.equal(sockets[0].close.mock.callCount(), 1);
  });

  test('internal port allocation failure rejects startup and closes its owned splitter', async (context) => {
    let failure = new Error('Allocation failed');
    let { create, sockets, probes } = setup(context, { allocationError: failure });
    let muxer = create();
    await assert.rejects(muxer.prepare(), (error) => error === failure);
    await muxer.close();
    assert.equal(muxer.error, failure);
    assert.equal(sockets[0].close.mock.callCount(), 1);
    assert.equal(probes[0].close.mock.callCount(), 1);
  });
}

test('Raw RTP skips CSRCs, extension words and padding without copying the payload', () => {
  let packet = Buffer.from('b2e2fffffffffffe80000001' + '0000000100000002' + 'bede000110420000' + 'f8fffe' + '0002', 'hex');
  let rtp = MediaMuxer.parsePacket(packet);
  assert.deepEqual(rtp.header, { marker: true, payloadType: 98, sequenceNumber: 65535, timestamp: 4294967294, ssrc: 2147483649 });
  assert.deepEqual(rtp.payload, Buffer.of(0xf8, 0xff, 0xfe));
  assert.equal(rtp.payload.buffer, packet.buffer);
  assert.equal(rtp.payload.byteOffset, packet.byteOffset + 28);
  assert.deepEqual(MediaMuxer.opusTalkbackFrame(packet, undefined, 100), { timestamp: 4294967294, due: 100, payload: rtp.payload });
});

test('Raw RTP rejects truncated headers, empty payloads and invalid padding', () => {
  for (let packet of [undefined, 'invalid', Buffer.alloc(11), Buffer.alloc(12, 128), Buffer.alloc(13)]) {
    assert.equal(MediaMuxer.parsePacket(packet), undefined);
  }
  for (let [flags, tail] of [
    [0x81, [1]],
    [0x90, [0, 0, 0]],
    [0x90, [0, 0, 0, 1, 1]],
    [0xa0, [1, 0]],
    [0xa0, [1, 2]],
    [0xa0, [1, 3]],
  ]) {
    let packet = Buffer.alloc(12 + tail.length);
    packet[0] = flags;
    packet.set(tail, 12);
    assert.equal(MediaMuxer.parsePacket(packet), undefined);
    assert.equal(MediaMuxer.opusTalkbackFrame(packet, undefined, 100), undefined);
  }
});

test('Raw RTP accepts packets beyond the talkback size limit', () => {
  let packet = Buffer.alloc(4097);
  packet[0] = 128;
  assert.equal(MediaMuxer.parsePacket(packet).payload.length, 4085);
  assert.equal(MediaMuxer.opusTalkbackFrame(packet, undefined, 100), undefined);
  assert.equal(MediaMuxer.opusTalkbackFrame(packet.subarray(0, 4096), undefined, 100).payload.length, 4084);
});

test('Opus talkback handles RTP rollover and rejects stale packets and excessive queued delay', () => {
  let packet = Buffer.alloc(15);
  packet[0] = 128;
  packet.set([0xf8, 0xff, 0xfe], 12);
  let frame = (timestamp, previous) => {
    packet.writeUInt32BE(timestamp, 4);
    return MediaMuxer.opusTalkbackFrame(packet, previous, 100);
  };
  let first = frame(0x100000000 - 960);
  let next = frame(0, first);
  assert.equal(next.due, 120);
  assert.equal(frame(0, next), undefined);
  assert.equal(frame(0xffffffff, next), undefined);
  assert.equal(frame(12000, next), undefined);
  assert.equal(frame(960, next).due, 140);
});

test('pending video wakes the attached pipe once and FFmpeg owns EPIPE', async (t) => {
  let ready = t.mock.fn();
  let output = new MediaMuxer({ videoCodec: 'pending', onReady: ready });
  t.after(() => output.close());
  let sink = new NutSink();
  output.attach(sink);
  ready.mock.resetCalls();
  output.configureVideo('h264');
  output.configureVideo('h264');
  assert.equal(ready.mock.callCount(), 1);
  sink.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
  assert.equal(output.closed, false);
  assert.equal(output.error, undefined);
});
