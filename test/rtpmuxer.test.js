// Verify RTPMuxer packetization, RTSP delivery, talkback and socket ownership.
// Fixture setup remains local to the contract it supports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { OggParser } from 'werift/nonstandard';
import RTPMuxer from '../src/camera/rtpmuxer.js';
import { once, EventEmitter } from 'node:events';
import net from 'node:net';
import dgram from 'node:dgram';
import { setTimeout as delay, setImmediate } from 'node:timers/promises';
import timers from 'node:timers';
import { importSource } from './helpers/import-source.js';
import StreamTransport from '../src/camera/streamtransport.js';

// rtpmuxer rtp fixtures and contracts.
{
  // Verify RTP wire formats through the output backend contract.
  // Synthetic payloads exercise framing and clocks, not codec decoding.

  let opus = { codec: 'opus', sampleRate: 48000, channels: 2 };
  let aac = { codec: 'aac-lc', sampleRate: 48000, channels: 1, config: Buffer.from('1188', 'hex') };

  function setup({ audio, maxPacketBytes = 1200, keyNal = Buffer.from([0x65, 1]) } = {}) {
    let now = 0;
    let packets = [];
    let muxer = new RTPMuxer({
      audio,
      maxPacketBytes,
      unixNow: () => 1700000000000 + now,
      writePacket: (data, metadata) => packets.push({ data, ...metadata }),
    });
    let video = (timestamp, nalUnits) =>
      muxer.writeVideo(Buffer.concat(nalUnits.flatMap((nal) => [Buffer.from([0, 0, 0, 1]), nal])), timestamp);
    video(0, [Buffer.from([0x67, 0x42]), Buffer.from([0x68, 1]), keyNal]);
    return {
      muxer,
      packets,
      video,
      audio: (timestamp, data) => muxer.writeAudio(data, timestamp),
      pump: (time) => {
        now = time;
        muxer.tick();
      },
      media: (track) => packets.filter((packet) => packet.kind === 'rtp' && packet.track === track).map((packet) => packet.data),
    };
  }

  test('H264 timestamps follow VFR source intervals independently of delivery time', () => {
    let flow = setup();
    flow.pump(0);
    for (let timestamp of [100, 200, 250, 300]) {
      flow.video(timestamp, [Buffer.from([0x61, 1])]);
    }
    flow.pump(300);
    let times = flow
      .media('video')
      .filter((data) => (data[1] & 0x80) !== 0)
      .map((data) => data.readUInt32BE(4));
    assert.deepEqual(
      times.slice(1).map((time, index) => (time - times[index]) >>> 0),
      [9000, 9000, 4500, 4500],
    );
    flow.muxer.close();
  });

  test('FU-A preserves NAL bytes, packet bounds and the access-unit marker', () => {
    let nal = Buffer.concat([Buffer.from([0x65]), Buffer.alloc(35, 0x33)]);
    let flow = setup({ maxPacketBytes: 24, keyNal: nal });
    flow.pump(0);
    let packets = flow.media('video');
    assert.equal(
      packets.every((data) => data.length <= 24),
      true,
    );
    assert.deepEqual(
      packets.map((data) => (data[1] & 0x80) !== 0),
      [false, false, false, false, false, true],
    );
    assert.equal(
      packets.every((data) => data.readUInt32BE(4) === packets[0].readUInt32BE(4)),
      true,
    );
    let fragments = packets.slice(2);
    assert.equal(fragments[0][13] & 0x80, 0x80);
    assert.equal(fragments.at(-1)[13] & 0x40, 0x40);
    assert.deepEqual(
      Buffer.concat([Buffer.from([(fragments[0][12] & 0xe0) | (fragments[0][13] & 31)]), ...fragments.map((data) => data.subarray(14))]),
      nal,
    );
    for (let index = 1; index < packets.length; index += 1) {
      assert.equal(packets[index].readUInt16BE(2), (packets[index - 1].readUInt16BE(2) + 1) & 0xffff);
    }
    flow.muxer.close();
  });

  test('Opus payloads remain compressed with source timing on a 48 kHz clock', () => {
    let format = { ...opus };
    let flow = setup({ audio: format });
    format.sampleRate = 16000;
    let data = Buffer.from([0xf8, 0xff, 0xfe]);
    for (let timestamp of [20, 40, 100]) {
      flow.audio(timestamp, data);
    }
    flow.pump(0);
    flow.pump(100);
    let packets = flow.media('audio');
    assert.deepEqual(
      packets.map((packet) => packet.subarray(12)),
      [data, data, data],
    );
    assert.equal((packets[1].readUInt32BE(4) - packets[0].readUInt32BE(4)) >>> 0, 960);
    assert.equal((packets[2].readUInt32BE(4) - packets[1].readUInt32BE(4)) >>> 0, 2880);
    assert.equal(
      packets.every((packet) => (packet[1] & 0x7f) === 97),
      true,
    );
    flow.muxer.close();
  });

  test('AAC-hbr includes a correctly sized raw AU and an access-unit marker', () => {
    let flow = setup({ audio: aac });
    let data = Buffer.from([0x21, 2, 3]);
    flow.audio(0, data);
    flow.pump(0);
    let packet = flow.media('audio')[0];
    assert.equal(packet.readUInt16BE(12), 16);
    assert.equal(packet.readUInt16BE(14), data.length << 3);
    assert.deepEqual(packet.subarray(16), data);
    assert.equal(packet[1] & 0x80, 0x80);
    flow.muxer.close();
  });

  test('invalid audio configuration is rejected without guessing codec metadata', () => {
    let flow = setup({ audio: aac });
    assert.throws(() => new RTPMuxer({ audio: { ...opus, sampleRate: 16000 }, writePacket: () => {} }), /48000/);
    assert.throws(() => new RTPMuxer({ audio: { ...aac, channels: 2 }, writePacket: () => {} }), /AudioSpecificConfig/);
    flow.pump(0);
    assert.equal(flow.media('video').length, 3);
    flow.muxer.close();
  });

  test('RTCP relates independent track origins to common NTP and retains their A/V offset', () => {
    let flow = setup({ audio: opus });
    flow.audio(40, Buffer.from([0xf8, 0xff, 0xfe]));
    flow.pump(0);
    flow.pump(1000);
    let reports = flow.packets.filter((packet) => packet.kind === 'rtcp').slice(-2);
    assert.deepEqual(reports[0].data.subarray(8, 16), reports[1].data.subarray(8, 16));
    let offsets = [];
    for (let { data, track } of reports) {
      let media = flow.media(track)[0];
      let rate = track === 'video' ? 90000 : 48000;
      offsets.push(1000 + (((media.readUInt32BE(4) - data.readUInt32BE(16)) | 0) * 1000) / rate);
      assert.equal(data[0], 0x80);
      assert.equal(data[1], 200);
      assert.equal(data.readUInt16BE(2), 6);
      assert.equal(data.readUInt32BE(4), media.readUInt32BE(8));
      assert.equal(data.readUInt32BE(20), flow.media(track).length);
      assert.equal(
        data.readUInt32BE(24),
        flow.media(track).reduce((sum, packet) => sum + packet.length - 12, 0),
      );
      assert.equal(data[28], 0x81);
      assert.equal(data[29], 202);
      assert.equal((data.readUInt16BE(30) + 1) * 4, data.length - 28);
      assert.equal(data.readUInt32BE(32), media.readUInt32BE(8));
      assert.equal(data[36], 1);
      assert.equal(data[38 + data[37]], 0);
      assert.equal(data.length % 4, 0);
    }
    assert.deepEqual(offsets, [0, 40]);
    assert.deepEqual(reports[0].data.subarray(38, 38 + reports[0].data[37]), reports[1].data.subarray(38, 38 + reports[1].data[37]));
    assert.equal(reports[0].data.readUInt32BE(8), 1700000001 + 2208988800);
    flow.muxer.close();
  });

  test('sender reports advance with the playback clock rather than the last media frame', () => {
    let flow = setup();
    flow.pump(0);
    flow.video(1000, [Buffer.from([0x61, 1])]);
    flow.pump(1100);
    let origin = flow.media('video')[0].readUInt32BE(4);
    let report = flow.packets.filter((packet) => packet.kind === 'rtcp').at(-1).data;
    assert.equal((flow.media('video').at(-1).readUInt32BE(4) - origin) >>> 0, 90000);
    assert.equal((report.readUInt32BE(16) - origin) >>> 0, 99000);
    assert.equal(report.readUInt32BE(20), 4);
    flow.muxer.close();
  });

  test('unsupported audio framing and RTCP sink failures surface to the backend owner', () => {
    for (let [audio, data, expected] of [
      [aac, Buffer.from([0xff, 0xf1, 0x4c]), /ADTS/],
      [aac, Buffer.alloc(1500), /fragmentation/],
      [opus, Buffer.alloc(1500), /packet budget/],
    ]) {
      let flow = setup({ audio });
      assert.throws(() => flow.audio(0, data), expected);
      flow.muxer.close();
    }
    let output = new RTPMuxer({
      unixNow: () => 1700000000000,
      writePacket: (data, metadata) => {
        if (metadata.kind === 'rtcp') {
          throw new Error('control failed');
        }
      },
    });
    output.writeVideo(Buffer.from([0x65, 1]), 0);
    assert.throws(() => output.tick(1700000000000), /control failed/);
    assert.equal(output.blocked('video'), true);
    assert.throws(() => output.writeVideo(Buffer.from([0x61, 1]), 1), /closed/);
  });

  test('RTP timestamp arithmetic wraps at 32 bits without changing source duration', () => {
    let flow = setup();
    flow.pump(0);
    let timestamp = (0x100000000 + 9000) / 90;
    flow.video(timestamp, [Buffer.from([0x61, 1])]);
    flow.pump(timestamp);
    let packets = flow.media('video');
    assert.equal((packets.at(-1).readUInt32BE(4) - packets[0].readUInt32BE(4)) >>> 0, 9000);
    assert.throws(() => new RTPMuxer({ maxPacketBytes: 10, writePacket: () => {} }), /packet size/);
    flow.muxer.close();
  });

  for (let crc of [false, true]) {
    test('NexusTalk ADTS derives AAC configuration and strips headers: CRC=' + crc, async () => {
      let { adts } = await import('./helpers/aac-fixtures.js');
      let packets = [];
      let output = new RTPMuxer({ audio: { codec: 'aac' }, writePacket: (data, metadata) => packets.push({ data, ...metadata }) });
      let raw = Buffer.from([0x21, 0x10, 0x56]);
      let framed = adts(raw, { crc });
      let snapshot = Buffer.from(framed);
      assert.equal(output.hasAudio, true);
      assert.equal(output.blocked('video'), true);
      output.configureAudio(framed);
      assert.equal(output.needsAudioConfig, false);
      assert.equal(output.blocked('video'), false);
      output.writeVideo(Buffer.from([0, 0, 0, 1, 0x65, 1]), 1000);
      output.writeAudio(Buffer.concat([framed, framed]), 1040);
      let audio = packets.filter((packet) => packet.kind === 'rtp' && packet.track === 'audio');
      assert.equal(audio.length, 2);
      for (let packet of audio) {
        assert.deepEqual(packet.data.subarray(16), raw);
        assert.equal(packet.data.readUInt16BE(14) >> 3, raw.length);
      }
      assert.equal((audio[1].data.readUInt32BE(4) - audio[0].data.readUInt32BE(4)) >>> 0, 1024);
      assert.deepEqual(framed, snapshot);
      await output.close();
    });
  }

  test('ADTS rejects unsupported/truncated framing without guessing the source codec', async () => {
    let { adts } = await import('./helpers/aac-fixtures.js');
    let raw = Buffer.from([0x21, 0x10]);
    for (let frame of [
      Buffer.alloc(0),
      Buffer.from([0xff, 0xf1]),
      adts(raw, { profile: 1 }),
      adts(raw, { frequency: 15 }),
      adts(raw, { channels: 0 }),
      adts(raw, { blocks: 1 }),
      adts(raw).subarray(0, 8),
    ]) {
      let output = new RTPMuxer({ audio: { codec: 'aac' }, writePacket: () => {} });
      output.configureAudio(frame);
      assert.equal(output.closed, true);
      assert.match(output.error.message, /ADTS/);
      await output.close();
    }
  });

  test('ADTS aggregate validation and capacity failures retire only their output before sending audio', async () => {
    let { adts } = await import('./helpers/aac-fixtures.js');
    let framed = adts(Buffer.from([0x21, 0x10]));
    for (let data of [
      Buffer.concat([framed, framed.subarray(0, 8)]),
      Buffer.concat([framed, adts(Buffer.from([1]), { frequency: 4 })]),
      adts(Buffer.alloc(1500)),
      Buffer.concat(Array(257).fill(framed)),
    ]) {
      let packets = [];
      let output = new RTPMuxer({ audio: { codec: 'aac' }, writePacket: (data, metadata) => packets.push({ data, ...metadata }) });
      output.configureAudio(framed);
      output.writeVideo(Buffer.from([0, 0, 0, 1, 0x65, 1]), 0);
      assert.throws(() => output.writeAudio(data, 40), /Truncated|format changed|fragmentation|Too many/);
      assert.equal(output.closed, true);
      assert.equal(packets.filter((packet) => packet.kind === 'rtp' && packet.track === 'audio').length, 0);
      await output.close();
    }
  });

  test('a shared source epoch preserves audio offset when audio is delivered before its older keyframe', async () => {
    let packets = [];
    let output = new RTPMuxer({
      audio: opus,
      unixNow: () => 1700000000000,
      writePacket: (data, metadata) => packets.push({ data, ...metadata }),
    });
    output.setSourceEpoch(1000);
    output.tick();
    assert.equal(packets.length, 0, 'clock bootstrap alone must not send reports or media');
    output.writeAudio(Buffer.from([0xf8, 0xff, 0xfe]), 1040);
    output.setSourceEpoch(5000);
    output.writeVideo(Buffer.from([0, 0, 0, 1, 0x65, 1]), 1000);
    output.tick();
    for (let track of ['video', 'audio']) {
      let media = packets.find((packet) => packet.kind === 'rtp' && packet.track === track).data;
      let report = packets.find((packet) => packet.kind === 'rtcp' && packet.track === track).data;
      assert.equal((media.readUInt32BE(4) - report.readUInt32BE(16)) >>> 0, track === 'video' ? 0 : 1920);
    }
    await output.close();
  });

  for (let firstTrack of ['video', 'audio']) {
    test('a late first ' + (firstTrack === 'video' ? 'audio' : 'video') + ' frame can precede the shared RTP epoch', async (context) => {
      let packets = [];
      let output = new RTPMuxer({
        audio: opus,
        unixNow: () => 1700000000000,
        writePacket: (data, metadata) => packets.push({ data, ...metadata }),
      });
      context.after(() => output.close());
      let write = (track, timestamp) => {
        if (track === 'video') {
          output.writeVideo(Buffer.from([0x65, 1]), timestamp);
        } else {
          output.writeAudio(Buffer.from([0xf8, 0xff, 0xfe]), timestamp);
        }
      };
      let lateTrack = firstTrack === 'video' ? 'audio' : 'video';
      output.setSourceEpoch(100040);
      write(firstTrack, 100040);
      output.tick();
      write(lateTrack, 100000);
      write(lateTrack, 100020);
      assert.throws(() => write(lateTrack, 100020), /source presentation times/);
      if (lateTrack === 'audio') {
        assert.throws(() => write(lateTrack, 99999), /increasing source/);
      } else {
        write(lateTrack, 99999);
      }
      assert.throws(() => write(lateTrack, NaN), /source media time/);
      assert.throws(() => write(lateTrack, Infinity), /source media time/);

      for (let track of ['video', 'audio']) {
        let media = packets.find((packet) => packet.kind === 'rtp' && packet.track === track).data;
        let report = packets.find((packet) => packet.kind === 'rtcp' && packet.track === track).data;
        let rate = track === 'video' ? 90000 : 48000;
        // Signed modular differences retain the earlier track's negative offset.
        assert.equal((media.readUInt32BE(4) - report.readUInt32BE(16)) | 0, track === firstTrack ? 0 : -0.04 * rate);
      }
    });
  }

  test('a scheduler tick captured before first media waits for the playback clock before reporting', async (context) => {
    let now = 1700000000000;
    let packets = [];
    let output = new RTPMuxer({ unixNow: () => now, writePacket: (data, metadata) => packets.push({ data, ...metadata }) });
    context.after(() => output.close());
    let tickStart = now;
    now += 2;
    output.writeVideo(Buffer.from([0x65, 1]), 1000);
    output.tick(tickStart);
    assert.equal(packets.filter((packet) => packet.kind === 'rtcp').length, 0);
    output.tick(now);
    assert.equal(packets.filter((packet) => packet.kind === 'rtcp').length, 1);
    output.writeVideo(Buffer.from([0x61, 1]), 1020);
    output.tick(now - 1);
    assert.equal(packets.filter((packet) => packet.kind === 'rtcp').length, 1);
    output.tick(now + 1000);
    assert.equal(packets.filter((packet) => packet.kind === 'rtcp').length, 2);
  });

  for (let audioDiagnostics of [false, true]) {
    test('audio timing counters observe gaps/overlaps without changing payloads; enabled=' + audioDiagnostics, async () => {
      let packets = [];
      let muxer = new RTPMuxer({ audio: opus, audioDiagnostics, writePacket: (data) => packets.push(data) });
      let payload = Buffer.from([0xf8, 0xff, 0xfe]);
      for (let timestamp of [0, 20, 160, 170, 190]) {
        muxer.writeAudio(payload, timestamp);
      }
      assert.equal(packets.length, 5);
      assert.equal(
        packets.every((packet) => packet.subarray(12).equals(payload)),
        true,
      );
      assert.deepEqual(
        packets.slice(1).map((packet, index) => (packet.readUInt32BE(4) - packets[index].readUInt32BE(4)) >>> 0),
        [960, 6720, 480, 960],
      );
      if (audioDiagnostics === true) {
        assert.deepEqual(muxer.audioTiming, {
          startOffsetMs: 0,
          endOffsetMs: 210,
          units: 5,
          unknownDurations: 0,
          gaps: 1,
          overlaps: 1,
          maxGapMs: 120,
        });
        let snapshot = muxer.audioTiming;
        snapshot.gaps = 99;
        assert.equal(muxer.audioTiming.gaps, 1);
      } else {
        assert.equal(muxer.audioTiming, undefined);
      }
      await muxer.close();
    });
  }

  for (let enabled of [false, true]) {
    test('A/V timing ranges share one epoch and retain reordered PTS; enabled=' + enabled, async () => {
      let muxer = new RTPMuxer({ audio: opus, audioDiagnostics: enabled, writePacket: () => {} });
      let epoch = 1700000000000;
      muxer.setSourceEpoch(epoch);
      if (enabled === true) {
        assert.deepEqual(muxer.videoTiming, { units: 0, startOffsetMs: undefined, endOffsetMs: undefined });
        assert.equal(muxer.audioTiming.startOffsetMs, undefined);
        assert.equal(muxer.audioTiming.endOffsetMs, undefined);
      }
      // Decode order can finish on an earlier PTS than the last reference frame.
      for (let offset of [100, 300, 166, 233]) {
        muxer.writeVideo([Buffer.from([0x61, 1])], epoch + offset);
      }
      muxer.writeAudio(Buffer.from([0xf8, 0xff, 0xfe]), epoch + 140);
      if (enabled === true) {
        assert.deepEqual(muxer.videoTiming, { units: 4, startOffsetMs: 100, endOffsetMs: 300 });
        assert.equal(muxer.audioTiming.startOffsetMs, 140);
        assert.equal(muxer.audioTiming.endOffsetMs, 160);
        let snapshot = muxer.videoTiming;
        snapshot.units = 999;
        assert.equal(muxer.videoTiming.units, 4);
        // A source restart still reports both tracks on the joined output clock.
        muxer.setSourceEpoch(epoch - 1000, 1);
        muxer.writeVideo([Buffer.from([0x65, 1])], epoch - 1000);
        muxer.writeAudio(Buffer.from([0xf8, 0xff, 0xfe]), epoch - 980);
        assert.equal(muxer.videoTiming.endOffsetMs, 301);
        assert.equal(muxer.audioTiming.endOffsetMs, 341);
      } else {
        assert.equal(muxer.videoTiming, undefined);
        assert.equal(muxer.audioTiming, undefined);
      }
      await muxer.close();
    });
  }

  for (let [toc, count, duration] of [
    [0x00, undefined, 10],
    [0x08, undefined, 20],
    [0x10, undefined, 40],
    [0x18, undefined, 60],
    [0x60, undefined, 10],
    [0x68, undefined, 20],
    [0x80, undefined, 2.5],
    [0x88, undefined, 5],
    [0x90, undefined, 10],
    [0x98, undefined, 20],
    [0x99, undefined, 40],
    [0x9a, undefined, 40],
    [0x9b, 3, 60],
    [0x83, 48, 120],
  ]) {
    test('Opus timing reads TOC frame configuration and count: ' + toc + '/' + count, async () => {
      let muxer = new RTPMuxer({ audio: opus, audioDiagnostics: true, writePacket: () => {} });
      let payload = Buffer.from([toc, count ?? 0, 1]);
      muxer.writeAudio(payload, 0);
      muxer.writeAudio(payload, duration);
      assert.equal(muxer.audioTiming.gaps, 0);
      assert.equal(muxer.audioTiming.overlaps, 0);
      assert.equal(muxer.audioTiming.unknownDurations, 0);
      await muxer.close();
    });
  }

  for (let payload of [Buffer.from([0x9b]), Buffer.from([0x9b, 0]), Buffer.from([0x9b, 7])]) {
    test('unknown Opus duration is counted without rejecting or guessing media: ' + payload.toString('hex'), async () => {
      let packets = [];
      let muxer = new RTPMuxer({ audio: opus, audioDiagnostics: true, writePacket: (data) => packets.push(data) });
      muxer.writeAudio(payload, 0);
      muxer.writeAudio(Buffer.from([0xf8, 0xff, 0xfe]), 150);
      assert.equal(packets.length, 2);
      assert.equal(muxer.audioTiming.unknownDurations, 1);
      assert.equal(muxer.audioTiming.maxGapMs, 0);
      assert.equal(muxer.audioTiming.gaps, 0);
      await muxer.close();
    });
  }

  test('batched AAC timing counts each 1024-sample AU using its ADTS sample rate', async () => {
    let { adts } = await import('./helpers/aac-fixtures.js');
    let frame = adts(Buffer.from([0x21, 0x10]), { frequency: 4 });
    let muxer = new RTPMuxer({ audio: { codec: 'aac' }, audioDiagnostics: true, writePacket: () => {} });
    muxer.configureAudio(frame);
    muxer.writeAudio(Buffer.concat([frame, frame]), 0);
    muxer.writeAudio(frame, (2048 * 1000) / 44100);
    assert.equal(muxer.audioTiming.units, 3);
    assert.equal(muxer.audioTiming.gaps, 0);
    assert.equal(muxer.audioTiming.overlaps, 0);
    muxer.writeAudio(Buffer.concat([frame, frame]), (3072 * 1000) / 44100 + 200);
    assert.equal(muxer.audioTiming.maxGapMs, 200);
    await muxer.close();
  });

  test('raw AAC timing uses sample counts rather than delivery intervals', async () => {
    let muxer = new RTPMuxer({ audio: aac, audioDiagnostics: true, writePacket: () => {} });
    let data = Buffer.from([0x21, 0x10]);
    for (let index = 0; index < 100; index++) {
      muxer.writeAudio(data, (index * 1024 * 1000) / 48000);
    }
    assert.equal(muxer.audioTiming.units, 100);
    assert.equal(muxer.audioTiming.gaps, 0);
    assert.equal(muxer.audioTiming.overlaps, 0);
    await muxer.close();
  });

  test('audio timing handles RTP timestamp rollover without reporting another discontinuity', async () => {
    let packets = [];
    let muxer = new RTPMuxer({ audio: opus, audioDiagnostics: true, writePacket: (packet) => packets.push(packet) });
    let payload = Buffer.from([0xf8, 0xff, 0xfe]);
    muxer.writeAudio(payload, 0);
    let wrapTime = (0x100000000 - packets[0].readUInt32BE(4)) / 48;
    if (wrapTime <= 20) {
      wrapTime += 0x100000000 / 48;
    }
    muxer.writeAudio(payload, wrapTime - 10);
    let before = muxer.audioTiming;
    muxer.writeAudio(payload, wrapTime + 10);
    assert.equal(packets[2].readUInt32BE(4), 480);
    assert.equal(muxer.audioTiming.gaps, before.gaps);
    assert.equal(muxer.audioTiming.overlaps, before.overlaps);
    await muxer.close();
  });

  test('decoded PCM formats are rejected at RTP output creation', () => {
    for (let audio of [
      { codec: 'pcm', profile: 's16le', sampleRate: 48000, channels: 2 },
      { codec: 'pcm-s16le', sampleRate: 48000, channels: 2 },
    ]) {
      assert.throws(() => new RTPMuxer({ audio, writePacket: () => {} }), /supported mono\/stereo audio format/);
    }
  });

  test('a new source generation starts after the previous encoded audio unit ends', async () => {
    let flow = setup({ audio: opus });
    let packet = Buffer.from([0xf8, 0xff, 0xfe]); // One 20 ms Opus unit.
    flow.audio(1000, packet);
    let previous = flow.media('audio').at(-1).readUInt32BE(4);
    flow.muxer.setSourceEpoch(0, 1);
    flow.audio(0, packet);
    let resumed = flow.media('audio').at(-1).readUInt32BE(4);
    assert.equal((resumed - previous) >>> 0, 960);
    await flow.muxer.close();
  });

  test('invalid source epochs do not poison subsequent RTP timestamps', async () => {
    let flow = setup();
    flow.muxer.setSourceEpoch(NaN, 1);
    flow.video(20, [Buffer.from([0x61, 2])]);
    assert.equal(flow.media('video').length, 4);
    await flow.muxer.close();
  });

  test('shared normalised AAC keeps receiver packet limits and whole-batch validation local', async () => {
    let { adts } = await import('./helpers/aac-fixtures.js');
    let raw = Buffer.alloc(80, 0x21);
    let batch = RTPMuxer.normaliseAudio(adts(raw), 'aac');
    let receivers = [];
    for (let maxPacketBytes of [64, 1200]) {
      let packets = [];
      let muxer = new RTPMuxer({ audio: { codec: 'aac' }, maxPacketBytes, writePacket: (data) => packets.push(data) });
      muxer.configureAudio(batch);
      receivers.push({ muxer, packets });
    }
    assert.throws(() => receivers[0].muxer.writeAudio(batch, 0), /fragmentation/);
    assert.equal(receivers[0].packets.length, 0);
    assert.equal(receivers[0].muxer.closed, true);
    receivers[1].muxer.writeAudio(batch, 0);
    assert.equal(receivers[1].packets.length, 1);
    assert.deepEqual(receivers[1].packets[0].subarray(16), raw);
    assert.equal(receivers[1].muxer.closed, false);
    await Promise.all(receivers.map(({ muxer }) => muxer.close()));
  });

  test('audio normalisation rejects malformed or mixed-format AAC batches before fan-out', async () => {
    let { adts } = await import('./helpers/aac-fixtures.js');
    let first = adts(Buffer.from([0x21, 1]));
    for (let [data, error] of [
      [Buffer.concat([first, first.subarray(0, 8)]), /Truncated/],
      [Buffer.concat([first, adts(Buffer.from([0x21, 2]), { frequency: 4 })]), /format changed/],
      [Buffer.concat(Array(257).fill(first)), /Too many/],
    ]) {
      assert.throws(() => RTPMuxer.normaliseAudio(data, 'aac'), error);
    }
  });

  // Decode-order delivery uses sequence numbers; RTP timestamps remain presentation times.
  test('H264 B-frame PTS moves backwards without reordering packets or losing reconnect continuity', async (context) => {
    let packets = [];
    let output = new RTPMuxer({ writePacket: (data, metadata) => packets.push({ data, ...metadata }) });
    context.after(() => output.close());
    let timestamps = [100000, 100200, 100066.6666667, 100133.3333333];
    output.setSourceEpoch(timestamps[0], 0);
    for (let [index, timestamp] of timestamps.entries()) {
      output.writeVideo([Buffer.from([index === 0 ? 0x65 : 0x61, index])], timestamp);
    }
    output.setSourceEpoch(0, 1);
    output.writeVideo([Buffer.from([0x65, 4])], 0);
    let video = packets.filter((packet) => packet.kind === 'rtp').map((packet) => packet.data);
    let origin = video[0].readUInt32BE(4);
    assert.deepEqual(
      video.slice(0, 4).map((packet) => (packet.readUInt32BE(4) - origin) | 0),
      [0, 18000, 6000, 12000],
    );
    assert.equal((video[4].readUInt32BE(4) - origin) | 0, 18090, 'new epoch follows highest PTS, not the last B-frame');
    assert.deepEqual(
      video.map((packet) => packet[13]),
      [0, 1, 2, 3, 4],
    );
    for (let index = 1; index < video.length; index++) {
      assert.equal(video[index].readUInt16BE(2), (video[index - 1].readUInt16BE(2) + 1) & 0xffff);
    }
  });
}

// rtpmuxer rtsp fixtures and contracts.
{
  // Exercise actual loopback RTSP negotiation and interleaved RTP/RTCP delivery.

  let { default: Streamer } = await importSource(new URL('../src/camera/streamer.js', import.meta.url));

  async function connect(context, output) {
    await output.prepare();
    let url = new URL(output.input.url);
    let socket = net.connect({ host: url.hostname, port: Number(url.port) });
    let packets = [];
    let pending = new Map();
    let buffer = Buffer.alloc(0);
    let sequence = 0;
    socket.on('data', (data) => {
      buffer = buffer.length === 0 ? data : Buffer.concat([buffer, data]);
      while (buffer.length > 0) {
        if (buffer[0] === 0x24) {
          if (buffer.length < 4 || buffer.length < 4 + buffer.readUInt16BE(2)) {
            return;
          }
          let length = buffer.readUInt16BE(2);
          packets.push({ channel: buffer[1], data: Buffer.from(buffer.subarray(4, 4 + length)) });
          buffer = buffer.subarray(4 + length);
          continue;
        }
        let end = buffer.indexOf('\r\n\r\n');
        if (end === -1) {
          return;
        }
        let lines = buffer.subarray(0, end).toString().split('\r\n');
        let status = Number(lines.shift().split(' ')[1]);
        let headers = new Map(
          lines.map((line) => {
            let colon = line.indexOf(':');
            return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
          }),
        );
        let length = Number(headers.get('content-length'));
        if (buffer.length < end + 4 + length) {
          return;
        }
        let body = buffer.subarray(end + 4, end + 4 + length).toString();
        buffer = buffer.subarray(end + 4 + length);
        pending.get(headers.get('cseq'))?.({ status, headers, body });
        pending.delete(headers.get('cseq'));
      }
    });
    await once(socket, 'connect');
    context.after(async () => {
      socket.destroy();
      await output.close();
    });
    return {
      socket,
      packets,
      request(method, path = output.input.url, headers = []) {
        let cseq = String(++sequence);
        let response = new Promise((resolve) => pending.set(cseq, resolve));
        socket.write([method + ' ' + path + ' RTSP/1.0', 'CSeq: ' + cseq, ...headers, '', ''].join('\r\n'));
        return response;
      },
    };
  }

  async function play(client, output, audio = false) {
    assert.equal(
      (await client.request('SETUP', output.input.url + '/trackID=0', ['Transport: RTP/AVP/TCP;unicast;interleaved=4-5'])).status,
      200,
    );
    if (audio === true) {
      assert.equal(
        (await client.request('SETUP', output.input.url + '/trackID=1', ['Transport: RTP/AVP/TCP;unicast;interleaved=6-7'])).status,
        200,
      );
    }
    return client.request('PLAY');
  }

  async function waitFor(predicate) {
    let deadline = Date.now() + 2000;
    while (predicate() !== true) {
      assert.equal(Date.now() < deadline, true, 'loopback delivery did not make progress');
      await delay(5);
    }
  }

  for (let codec of ['h264', 'h265']) {
    test('RTSP waits for negotiated ' + codec + ' before publishing SDP', { timeout: 5000 }, async (context) => {
      let output = new RTPMuxer({ videoCodec: 'pending', videoFrameRate: 25, audio: { codec: 'opus', sampleRate: 48000, channels: 2 } });
      let client = await connect(context, output);
      let description = client.request('DESCRIBE');
      assert.equal((await client.request('DESCRIBE')).status, 455);
      assert.equal((await client.request('SETUP', output.input.url + '/trackID=0')).status, 455);
      assert.equal((await client.request('PLAY')).status, 455);
      assert.equal(output.configureVideo('unknown'), false);
      assert.equal(output.blocked('video'), true);
      assert.throws(() => output.writeVideo(Buffer.of(0x65, 1), 0), /codec is not ready/);
      assert.equal(output.configureVideo(codec), true);
      let sdp = (await description).body;
      assert.ok(sdp.includes('a=rtpmap:96 ' + codec.toUpperCase() + '/90000'));
      assert.match(sdp, /a=framerate:25\r\na=control:trackID=0\r\nm=audio/);
      assert.match(sdp, /opus\/48000\/2/);
      assert.equal(output.configureVideo(codec), true);
      assert.equal(output.configureVideo(codec === 'h265' ? 'h264' : 'h265'), false);
      assert.equal((await client.request('DESCRIBE')).body, sdp);
      assert.equal((await play(client, output, true)).status, 200);
      assert.equal(output.blocked('video'), false);
    });
  }

  test('HEVC SDP advertises in-band H265 without H264 packetisation settings', async (context) => {
    let output = new RTPMuxer({ videoCodec: 'h265' });
    let client = await connect(context, output);
    let description = await client.request('DESCRIBE');
    assert.match(description.body, /a=rtpmap:96 H265\/90000/);
    assert.doesNotMatch(description.body, /H264|packetization-mode/);
  });

  test('SDP describes actual audio, and PLAY gates RTP delivery on the owned listener', { timeout: 5000 }, async (context) => {
    let output = new RTPMuxer({ audio: { codec: 'opus', sampleRate: 48000, channels: 2 } });
    let client = await connect(context, output);
    assert.equal(output.blocked('video'), true);
    assert.throws(() => output.writeVideo(Buffer.from([0x65, 1]), 0), /PLAY/);
    assert.equal((await client.request('OPTIONS', '*')).status, 200);
    let description = await client.request('DESCRIBE');
    assert.match(description.body, /H264\/90000/);
    assert.match(description.body, /opus\/48000\/2/);
    assert.equal((await client.request('PLAY')).status, 455);
    assert.equal((await play(client, output, true)).status, 200);
    assert.equal(output.blocked('video'), false);
    output.writeVideo(Buffer.from([0x65, 1]), 1000, { sps: Buffer.from([0x67, 0x42]), pps: Buffer.from([0x68, 1]) });
    output.writeAudio(Buffer.from([0xf8, 0xff, 0xfe]), 1040);
    output.tick();
    await waitFor(() => client.packets.length === 6);
    assert.deepEqual(
      client.packets.map((packet) => packet.channel),
      [5, 7, 4, 4, 4, 6],
    );
    assert.deepEqual(
      client.packets.filter((packet) => packet.channel === 4).map(({ data }) => data[12] & 31),
      [7, 8, 5],
    );
    assert.deepEqual(client.packets.find((packet) => packet.channel === 6).data.subarray(12), Buffer.from([0xf8, 0xff, 0xfe]));
    let session = (await client.request('GET_PARAMETER')).headers.get('session');
    assert.equal((await client.request('GET_PARAMETER', output.input.url, ['Session: ' + session])).status, 200);
  });

  for (let [sampleRate, config] of [
    [48000, '1188'],
    [44100, '1208'],
    [16000, '1408'],
  ]) {
    for (let offsetMs of [3, 51, -40]) {
      for (let audioFirst of [false, true]) {
        test(
          'RTSP wire A/V alignment survives late delivery and rollover; rate=' +
            sampleRate +
            ' offset=' +
            offsetMs +
            ' audioFirst=' +
            audioFirst,
          { timeout: 5000 },
          async (context) => {
            let unixEpoch = 1794042908232;
            let sourceEpoch = 1794041394709;
            let now = unixEpoch;
            let output = new RTPMuxer({
              audio: { codec: 'aac-lc', sampleRate, channels: 1, config: Buffer.from(config, 'hex') },
              unixNow: () => now,
            });
            let client = await connect(context, output);
            let response = await play(client, output, true);
            assert.equal(response.status, 200);
            let origins = response.headers
              .get('rtp-info')
              .split(',')
              .map((value) => Number(/rtptime=(\d+)/.exec(value)[1]));
            output.setSourceEpoch(sourceEpoch);
            // Advance the simulated clock, not real time. The last point forces
            // both RTP clocks through rollover regardless of their random origins.
            for (let elapsed of [0, 191333, 900000, 86400000]) {
              let before = client.packets.length;
              now = unixEpoch + elapsed;
              let sendVideo = () => output.writeVideo(Buffer.from([0x65, 1]), sourceEpoch + elapsed);
              let sendAudio = () => output.writeAudio(Buffer.from([0x21, 0x10]), sourceEpoch + elapsed + offsetMs);
              (audioFirst === true ? sendAudio : sendVideo)();
              // The second track arrives late but must retain its source time.
              now += 1200;
              (audioFirst === true ? sendVideo : sendAudio)();
              output.tick();
              await waitFor(() => client.packets.length >= before + (elapsed === 0 ? 6 : 4));
              let packets = client.packets.slice(before);
              let presentation = [];
              for (let [channel, rate, origin, expected] of [
                [4, 90000, origins[0], 0],
                [6, sampleRate, origins[1], offsetMs],
              ]) {
                let media = packets.find((packet) => packet.channel === channel).data;
                let report = packets.filter((packet) => packet.channel === channel + 1).at(-1).data;
                assert.equal(
                  (media.readUInt32BE(4) - origin) >>> 0,
                  Math.round(((elapsed + expected) * rate) / 1000) >>> 0,
                  'PLAY origins must describe the same source epoch for both tracks',
                );
                // Recover presentation time as a receiver would, using the wire
                // NTP/RTP correspondence rather than muxer diagnostic counters.
                let reportUnixMs = (report.readUInt32BE(8) - 2208988800) * 1000 + (report.readUInt32BE(12) * 1000) / 0x100000000;
                let signedTicks = (media.readUInt32BE(4) - report.readUInt32BE(16)) | 0;
                let recovered = reportUnixMs - unixEpoch + (signedTicks * 1000) / rate;
                assert.ok(Math.abs(recovered - elapsed - expected) < 0.03, 'wire presentation time changed: ' + recovered);
                presentation.push(recovered);
              }
              assert.ok(Math.abs(presentation[1] - presentation[0] - offsetMs) < 0.03, 'wire A/V offset changed');
            }
          },
        );
      }
    }
  }

  test('independent outputs bind distinct ports and reject foreign paths, sessions and transports', { timeout: 5000 }, async (context) => {
    let first = new RTPMuxer();
    let second = new RTPMuxer();
    let client = await connect(context, first);
    await second.prepare();
    context.after(() => second.close());
    assert.notEqual(new URL(first.input.url).port, new URL(second.input.url).port);
    assert.equal((await client.request('OPTIONS')).status, 200);
    assert.equal((await client.request('DESCRIBE', first.input.url + '-wrong')).status, 404);
    assert.equal((await client.request('PLAY', first.input.url, ['Session: stale'])).status, 454);
    assert.equal(
      (await client.request('SETUP', first.input.url + '/trackID=0', ['Transport: RTP/AVP;unicast;client_port=10000-10001'])).status,
      461,
    );
    assert.equal(
      (await client.request('SETUP', first.input.url + '/trackID=0', ['Transport: RTP/AVP/TCP;interleaved=256-257'])).status,
      461,
    );
    assert.equal((await play(client, first)).status, 200);
  });

  test('close during pending listen leaves no bound endpoint and is idempotent', { timeout: 5000 }, async () => {
    let output = new RTPMuxer();
    let preparing = output.prepare();
    let closing = output.close();
    assert.equal(output.close(), closing);
    await preparing;
    await closing;
    assert.equal(output.blocked('video'), true);
    await assert.rejects(output.prepare(), /closed/);
    let url = new URL(output.input.url);
    let probe = net.connect({ host: url.hostname, port: Number(url.port) });
    let [error] = await once(probe, 'error');
    assert.equal(error.code, 'ECONNREFUSED');
  });

  test('large access units are bounded before delivery, and a slow receiver drains safely', { timeout: 5000 }, async (context) => {
    let output = new RTPMuxer();
    let client = await connect(context, output);
    await play(client, output);
    assert.throws(() => output.writeVideo(Buffer.alloc(4 * 1024 * 1024 + 1, 0x65), 0), /pending-delivery limit/);
    assert.equal(client.packets.length, 0);
    client.socket.pause();
    let frame = Buffer.alloc(4 * 1024 * 1024 - 1, 0x33);
    frame[0] = 0x65;
    output.writeVideo(frame, 0);
    assert.equal(output.queuedBytes() <= 8 * 1024 * 1024, true);
    if (output.blocked('video') === true) {
      let queued = output.queuedBytes();
      assert.throws(() => output.writeVideo(Buffer.from([0x61, 1]), 100), /drain/);
      assert.equal(output.queuedBytes(), queued);
    }
    client.socket.resume();
    await waitFor(() => output.blocked('video') === false);
  });

  test('malformed oversized control input closes the endpoint with an actionable failure', { timeout: 5000 }, async (context) => {
    let output = new RTPMuxer();
    let client = await connect(context, output);
    assert.equal((await client.request('OPTIONS')).status, 200);
    client.socket.on('error', (error) => assert.equal(error.code, 'ECONNRESET'));
    let closed = new Promise((resolve) => client.socket.once('close', resolve));
    client.socket.write(Buffer.alloc(200 * 1024, 0x41));
    await closed;
    assert.equal(output.blocked('video'), true);
    assert.throws(() => output.tick(), /control buffer/);
  });

  for (let reset of [false, true]) {
    test(
      'closing the second RTP viewer preserves the first viewer and shared source: reset=' + reset,
      { timeout: 8000 },
      async (context) => {
        let opens = 0;
        let closes = 0;
        class Transport extends StreamTransport {
          async open() {
            opens++;
            this.setState(StreamTransport.STATE.READY);
          }

          async close() {
            closes++;
            this.setState(StreamTransport.STATE.CLOSED);
          }

          async shutdown() {}
        }
        let transport = new Transport();
        transport.video.codec = 'h264';
        let backends = new Map();
        let prepared = [];
        let prepare = RTPMuxer.prototype.prepare;
        context.mock.method(RTPMuxer.prototype, 'prepare', function () {
          if (prepared.includes(this) !== true) {
            prepared.push(this);
          }
          return prepare.call(this);
        });
        let failures = [];
        let streamer = new Streamer(
          'concurrent-rtsp-' + reset,
          { online: true, streaming_enabled: true, audio_enabled: false, nest_google_device_uuid: 'camera' },
          {
            transport,
            log: { debug() {}, info() {}, success() {}, warn: (...args) => failures.push(args), error: (...args) => failures.push(args) },
          },
        );
        context.after(() => streamer.stopEverything());
        for (let sessionID of ['first', 'second']) {
          await streamer.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, { sessionID });
          backends.set(sessionID, prepared.at(-1));
        }
        let first = await connect(context, backends.get('first'));
        let second = await connect(context, backends.get('second'));
        await play(first, backends.get('first'));
        await play(second, backends.get('second'));
        let started = Date.now();
        transport.emitMedia({
          type: 'video',
          codec: 'h264',
          timestamp: started,
          data: Buffer.from([0, 0, 0, 1, 0x65, 1]),
          keyFrame: true,
          codecConfig: { sps: Buffer.from([0x67, 0x42]), pps: Buffer.from([0x68, 1]) },
        });
        await waitFor(() => first.packets.some((packet) => packet.channel === 4) && second.packets.some((packet) => packet.channel === 4));
        // Model FFmpeg being killed before HomeKit's STOP message reaches Streamer.
        // Waiting many scheduler ticks reproduces the original device-wide failure.
        if (reset === true) {
          second.socket.resetAndDestroy();
        } else {
          second.socket.destroy();
        }
        await waitFor(() => backends.get('second').closed === true);
        await delay(200);
        assert.equal(streamer.isLiveStreaming(), true);
        assert.equal(backends.get('first').closed, false);
        assert.equal(closes, 0);
        assert.deepEqual(failures, []);
        let before = first.packets.filter((packet) => packet.channel === 4).length;
        transport.emitMedia({ type: 'video', codec: 'h264', timestamp: Date.now(), data: Buffer.from([0, 0, 0, 1, 0x61, 2]) });
        await waitFor(() => first.packets.filter((packet) => packet.channel === 4).length > before);
        await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'second' });
        assert.equal(streamer.isLiveStreaming(), true);
        assert.equal(opens, 1);
        assert.equal(closes, 0);
        await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_LIVE, { sessionID: 'first' });
        assert.equal(streamer.isLiveStreaming(), false);
        assert.equal(closes, 1);
      },
    );
  }

  test('NexusTalk DESCRIBE waits for ADTS metadata and advertises the actual AAC track', { timeout: 5000 }, async (context) => {
    let expiry = undefined;
    let schedule = timers.setTimeout;
    context.mock.method(timers, 'setTimeout', (callback, milliseconds, ...args) => {
      if (milliseconds === 5000) {
        expiry = callback;
      }
      return schedule(callback, milliseconds, ...args);
    });
    let { adts } = await import('./helpers/aac-fixtures.js');
    let output = new RTPMuxer({ audio: { codec: 'aac' } });
    let client = await connect(context, output);
    let described = false;
    let pending = client.request('DESCRIBE').then((response) => {
      described = true;
      return response;
    });
    await delay(20);
    assert.equal(described, false);
    // A validated resource request owns the receiver even while SDP is deferred.
    expiry();
    assert.equal(output.closed, false);
    assert.equal((await client.request('DESCRIBE')).status, 455);
    assert.equal((await client.request('PLAY')).status, 455);
    output.configureAudio(adts(Buffer.from([0x21, 0x10]), { frequency: 4, channels: 2 }));
    let response = await pending;
    assert.equal(response.status, 200);
    assert.match(response.body, /MPEG4-GENERIC\/44100\/2/);
    assert.match(response.body, /config=1210/);
    assert.equal((await play(client, output, true)).status, 200);
    assert.equal(output.blocked('video'), false);
  });

  test('closing an output while AAC configuration is pending releases the receiver and listener', { timeout: 5000 }, async (context) => {
    let output = new RTPMuxer({ audio: { codec: 'aac' } });
    let client = await connect(context, output);
    client.request('DESCRIBE');
    await delay(10);
    let ended = once(client.socket, 'close');
    await output.close();
    await ended;
    assert.equal(output.closed, true);
    assert.equal(output.needsAudioConfig, false);
  });

  test('fragmented H264 uses one wire allocation per packet and preserves RTCP counters', { timeout: 5000 }, async (context) => {
    let now = 1700000000000;
    let output = new RTPMuxer({ includeAudio: false, maxPacketBytes: 64, unixNow: () => now });
    let client = await connect(context, output);
    await play(client, output);
    output.writeVideo(Buffer.from([0x65, 1]), 0);
    await waitFor(() => client.packets.length === 2);
    client.packets.length = 0;

    let nal = Buffer.alloc(205, 0x33);
    nal[0] = 0x65;
    // Observe synchronous packet construction only, excluding socket/test setup.
    let allocations = context.mock.method(Buffer, 'allocUnsafe');
    let copies = context.mock.method(Buffer.prototype, 'copy');
    output.writeVideo(nal, 100);
    let copyCount = copies.mock.callCount();
    copies.mock.restore();
    let sizes = allocations.mock.calls.map((call) => call.arguments[0]);
    allocations.mock.restore();
    assert.deepEqual(sizes, [68, 68, 68, 68, 22], 'one final RTSP/RTP buffer per FU-A fragment');
    assert.equal(copyCount, 5, 'one payload copy directly into each final wire packet');

    await waitFor(() => client.packets.length === 5);
    let packets = client.packets.map((packet) => packet.data);
    assert.equal(
      client.packets.every((packet) => packet.channel === 4),
      true,
    );
    assert.deepEqual(
      packets.map((packet) => (packet[1] & 0x80) !== 0),
      [false, false, false, false, true],
    );
    assert.equal(packets[0][13] & 0x80, 0x80);
    assert.equal(packets.at(-1)[13] & 0x40, 0x40);
    assert.deepEqual(
      Buffer.concat([Buffer.from([(packets[0][12] & 0xe0) | (packets[0][13] & 31)]), ...packets.map((packet) => packet.subarray(14))]),
      nal,
    );
    for (let index = 1; index < packets.length; index++) {
      assert.equal(packets[index].readUInt16BE(2), (packets[index - 1].readUInt16BE(2) + 1) & 0xffff);
      assert.equal(packets[index].readUInt32BE(4), packets[0].readUInt32BE(4));
      assert.equal(packets[index].readUInt32BE(8), packets[0].readUInt32BE(8));
    }

    now += 1000;
    output.tick(now);
    await waitFor(() => client.packets.length === 6);
    let report = client.packets.at(-1);
    assert.equal(report.channel, 5);
    assert.equal(report.data[1], 200);
    assert.equal(report.data.readUInt32BE(20), 6);
    assert.equal(report.data.readUInt32BE(24), 216, 'octets include FU-A headers, excluding RTP and RTSP framing');
  });

  for (let request of [
    'DESCRIBE * RTSP/1.0\r\nCSeq: 1\r\n\r\n',
    'GET_PARAMETER * RTSP/1.0\r\nCSeq: 1\r\n\r\n',
    'PLAY * RTSP/1.0\r\nCSeq: 1\r\n\r\n',
    'TEARDOWN * RTSP/1.0\r\nCSeq: 1\r\n\r\n',
    'DESCRIBE rtsp://127.0.0.1/unknown RTSP/1.0\r\nCSeq: 1\r\n\r\n',
    'malformed request\r\n\r\n',
    Buffer.alloc(200 * 1024, 0x41),
    Buffer.from([0x24, 0, 0, 0]),
  ]) {
    test(
      'unvalidated RTSP client cannot disclose or retire an output: ' +
        (typeof request === 'string' ? request.split('\r\n')[0] : request.length),
      { timeout: 5000 },
      async (context) => {
        let output = new RTPMuxer({ includeAudio: false });
        let rejected = await connect(context, output);
        let received = [];
        rejected.socket.on('data', (data) => received.push(data));
        rejected.socket.on('error', (error) => assert.equal(error.code, 'ECONNRESET'));
        let closed = new Promise((resolve) => rejected.socket.once('close', resolve));
        rejected.socket.write(request);
        await closed;
        assert.equal(received.length, 0, 'no SDP, resource URL or session is disclosed');
        assert.equal(output.closed, false);
        assert.equal(output.error, undefined);

        let receiver = await connect(context, output);
        assert.equal((await play(receiver, output)).status, 200);
        output.writeVideo(Buffer.from([0x65, 1]), 0);
        await waitFor(() => receiver.packets.some((packet) => packet.channel === 4));
      },
    );
  }

  test('OPTIONS discovery cannot reserve ownership or disclose the resource', { timeout: 5000 }, async (context) => {
    let output = new RTPMuxer({ includeAudio: false });
    let candidate = await connect(context, output);
    let response = await candidate.request('OPTIONS', '*');
    assert.equal(response.status, 200);
    assert.equal(response.headers.has('session'), false);
    assert.equal(response.headers.has('content-base'), false);
    assert.equal(response.body, '');
    let closed = new Promise((resolve) => candidate.socket.once('close', resolve));
    let receiver = await connect(context, output);
    assert.equal((await play(receiver, output)).status, 200);
    await closed;
    response = await receiver.request('DESCRIBE', '*');
    assert.equal(response.status, 404);
    assert.equal(response.body, '');
    assert.equal(response.headers.has('session'), false);
    output.writeVideo(Buffer.from([0x65, 1]), 0);
    await waitFor(() => receiver.packets.some((packet) => packet.channel === 4));
  });

  test('receiver admission has an absolute deadline and stale expiry cannot close its replacement', { timeout: 5000 }, async (context) => {
    let deadlines = [];
    let schedule = timers.setTimeout;
    context.mock.method(timers, 'setTimeout', (callback, milliseconds, ...args) => {
      if (milliseconds === 5000) {
        deadlines.push(callback);
      }
      return schedule(callback, milliseconds, ...args);
    });
    let output = new RTPMuxer({ includeAudio: false });
    let candidate = await connect(context, output);
    await candidate.request('OPTIONS', '*');
    await candidate.request('OPTIONS', '*');
    assert.equal(deadlines.length, 1, 'traffic must not renew admission time');
    let closed = new Promise((resolve) => candidate.socket.once('close', resolve));
    deadlines[0]();
    await closed;
    assert.equal(output.closed, false);
    assert.equal(output.error, undefined);
    let receiver = await connect(context, output);
    assert.equal((await play(receiver, output)).status, 200);
    deadlines[0]();
    output.writeVideo(Buffer.from([0x65, 1]), 0);
    await waitFor(() => receiver.packets.some((packet) => packet.channel === 4));
  });

  test('pending receivers stay bounded and admission closes the remaining candidates', { timeout: 5000 }, async (context) => {
    let output = new RTPMuxer({ includeAudio: false });
    let candidates = [];
    for (let index = 0; index < 4; index++) {
      candidates.push(await connect(context, output));
    }
    let excess = await connect(context, output);
    excess.socket.on('error', (error) => assert.equal(error.code, 'ECONNRESET'));
    await new Promise((resolve) => excess.socket.once('close', resolve));
    assert.equal(output.closed, false);
    let rejected = candidates.slice(1).map((candidate) => new Promise((resolve) => candidate.socket.once('close', resolve)));
    assert.equal((await play(candidates[0], output)).status, 200);
    await Promise.all(rejected);
    output.writeVideo(Buffer.from([0x65, 1]), 0);
    await waitFor(() => candidates[0].packets.some((packet) => packet.channel === 4));
  });

  test('talkback UDP bind failure also closes the prepared RTSP listener', { timeout: 5000 }, async (context) => {
    let occupied = dgram.createSocket('udp4');
    occupied.bind(0);
    await once(occupied, 'listening');
    context.after(() => new Promise((resolve) => occupied.close(resolve)));
    let muxer = new RTPMuxer({
      talkback: { port: occupied.address().port, payloadType: 110 },
    });
    context.after(() => muxer.close());
    await assert.rejects(muxer.prepare(), { code: 'EADDRINUSE' });
    let url = new URL(muxer.input.url);
    await muxer.close();
    let client = net.connect({ host: url.hostname, port: Number(url.port) });
    context.after(() => client.destroy());
    await assert.rejects(once(client, 'connect'), { code: 'ECONNREFUSED' });
  });

  for (let [family, address] of [['udp4', '127.0.0.1'], ['udp6', '::1']]) {
    test('muxer forwards audio and control over ' + family, { timeout: 5000 }, async (context) => {
      let probe = dgram.createSocket(family);
      probe.bind(0);
      await once(probe, 'listening');
      let port = probe.address().port;
      await new Promise((resolve) => probe.close(resolve));
      let muxer = new RTPMuxer({ family, talkback: { port, payloadType: 110 } });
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

// rtpmuxer talkback fixtures and contracts.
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
        socket.port = socket.inbound === true ? port : (probePorts.shift() ?? nextPort++);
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
    let create = (options = {}) => new RTPMuxer({ talkback, ...options, writePacket: () => true });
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
    assert.equal(probes.length, 3);
    assert.equal(sockets.length, 1);
    assert.equal(new Set([live.ports.audioControl, duplex.ports.audioControl, duplex.ports.talkback]).size, 3);
    assert.equal(Object.isFrozen(duplex.ports), true);
    for (let probe of probes) {
      assert.equal(probe.close.mock.callCount(), 1);
    }
    await Promise.all([record.close(), live.close(), duplex.close()]);
  });

  test('concurrent output reservations reject duplicate selections and become reusable after close', async (context) => {
    let { create } = setup(context, { probePorts: [23000, 23001, 23000, 23002, 23003, 23000, 23004] });
    let first = create();
    let second = create();
    await first.prepare();
    await second.prepare();
    assert.deepEqual(first.ports, { audioControl: 23000, talkback: 23001 });
    assert.deepEqual(second.ports, { audioControl: 23002, talkback: 23003 });
    await first.close();
    let replacement = create();
    await replacement.prepare();
    assert.equal(replacement.ports.audioControl, 23000);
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
  let rtp = RTPMuxer.parsePacket(packet);
  assert.deepEqual(rtp.header, { marker: true, payloadType: 98, sequenceNumber: 65535, timestamp: 4294967294, ssrc: 2147483649 });
  assert.deepEqual(rtp.payload, Buffer.of(0xf8, 0xff, 0xfe));
  assert.equal(rtp.payload.buffer, packet.buffer);
  assert.equal(rtp.payload.byteOffset, packet.byteOffset + 28);
  assert.deepEqual(RTPMuxer.opusTalkbackFrame(packet, undefined, 100), { timestamp: 4294967294, due: 100, payload: rtp.payload });
});

test('Raw RTP rejects truncated headers, empty payloads and invalid padding', () => {
  for (let packet of [undefined, 'invalid', Buffer.alloc(11), Buffer.alloc(12, 128), Buffer.alloc(13)]) {
    assert.equal(RTPMuxer.parsePacket(packet), undefined);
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
    assert.equal(RTPMuxer.parsePacket(packet), undefined);
    assert.equal(RTPMuxer.opusTalkbackFrame(packet, undefined, 100), undefined);
  }
});

test('Raw RTP accepts packets beyond the talkback size limit', () => {
  let packet = Buffer.alloc(4097);
  packet[0] = 128;
  assert.equal(RTPMuxer.parsePacket(packet).payload.length, 4085);
  assert.equal(RTPMuxer.opusTalkbackFrame(packet, undefined, 100), undefined);
  assert.equal(RTPMuxer.opusTalkbackFrame(packet.subarray(0, 4096), undefined, 100).payload.length, 4084);
});

test('Opus talkback handles RTP rollover and rejects stale packets and excessive queued delay', () => {
  let packet = Buffer.alloc(15);
  packet[0] = 128;
  packet.set([0xf8, 0xff, 0xfe], 12);
  let frame = (timestamp, previous) => {
    packet.writeUInt32BE(timestamp, 4);
    return RTPMuxer.opusTalkbackFrame(packet, previous, 100);
  };
  let first = frame(0x100000000 - 960);
  let next = frame(0, first);
  assert.equal(next.due, 120);
  assert.equal(frame(0, next), undefined);
  assert.equal(frame(0xffffffff, next), undefined);
  assert.equal(frame(12000, next), undefined);
  assert.equal(frame(960, next).due, 140);
});

test('HEVC rejects invalid units atomically and preserves layer, temporal ID, timestamp and final marker across fragments', () => {
  assert.throws(() => new RTPMuxer({ videoCodec: 'vp9' }), /codec/);
  let packets = [];
  let output = new RTPMuxer({
    videoCodec: 'h265',
    maxPacketBytes: 20,
    writePacket: (data, metadata) => metadata.kind === 'rtp' && packets.push(data),
  });
  let picture = Buffer.from([39, 11, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  for (let invalid of [Buffer.of(38), Buffer.of(38, 0, 1), Buffer.of(98, 1, 1), Buffer.of(128, 1, 1)]) {
    assert.throws(() => output.writeVideo([picture, invalid], 0), /H265/);
  }
  assert.equal(packets.length, 0);
  output.writeVideo([picture, Buffer.of(2, 1, 5)], 10);
  assert.deepEqual(packets.map((packet) => packet.length), [20, 20, 16, 15]);
  assert.deepEqual(packets.slice(0, 3).map((packet) => [...packet.subarray(12, 15)]), [[99, 11, 147], [99, 11, 19], [99, 11, 83]]);
  assert.deepEqual(packets.map((packet) => packet[1] >> 7), [0, 0, 0, 1]);
  assert.equal(new Set(packets.map((packet) => packet.readUInt32BE(4))).size, 1);
  assert.deepEqual(Buffer.concat(packets.slice(0, 3).map((packet) => packet.subarray(15))), picture.subarray(2));
});

test('Opus input preserves packet durations and restarts its Ogg clock for each speaker', () => {
  let input = RTPMuxer.createOpusInput();
  let packet = Buffer.of(0xf8, 0xff, 0xfe);
  let first = input.page(packet);
  assert.equal(input.page(Buffer.of(0xff)), undefined);
  let second = input.page(Buffer.of(0xf9, 1, 2));
  let pages = new OggParser().read(Buffer.concat([input.headers, first, second])).pages;
  assert.deepEqual(pages.map((page) => page.granulePosition), [0, 0, 960, 2880]);
  assert.equal(pages[0].segments[0].toString('ascii', 0, 8), 'OpusHead');
  assert.equal(pages[1].segments[0].toString('ascii', 0, 8), 'OpusTags');
  assert.deepEqual(pages[2].segments[0], packet);
  assert.equal(RTPMuxer.createOpusInput().page(packet).readBigInt64LE(6), 960n);
});
