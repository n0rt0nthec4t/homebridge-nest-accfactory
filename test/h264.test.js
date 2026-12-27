// Verify H264 Annex-B framing, SPS metadata and RTP fragment completeness/recovery.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';

import H264 from '../src/camera/h264.js';
import { sequenceParameterSet } from './helpers/h264-fixtures.js';

// Annex-B framing and malformed access units.
const START_CODE = Buffer.from([0x00, 0x00, 0x00, 0x01]);

test('H264 shares complete decoder entries and fills missing headers without copying payloads', () => {
  let parser = new H264();
  let sps = Buffer.of(0x67, 1);
  let pps = Buffer.of(0x68, 2);
  let idr = Buffer.of(0x65, 3);
  let initial = { keyFrame: true, nals: [sps, pps, idr] };
  assert.equal(parser.prepareFrame(initial, true), true);
  assert.equal(initial.startNals, undefined);
  assert.equal(parser.prepareFrame(initial), true);
  assert.equal(initial.startNals, initial.nals);

  for (let nals of [[sps, idr], [pps, idr], [idr]]) {
    let picture = { keyFrame: true, nals };
    assert.equal(parser.prepareFrame(picture), true);
    assert.equal(picture.nals, nals);
    assert.equal(picture.startNals.length, 3);
    assert.equal(picture.startNals[0], sps);
    assert.equal(picture.startNals[1], pps);
    assert.equal(picture.startNals[2], idr);
  }
});

test('H264 parses mixed three-byte and four-byte Annex-B start codes', () => {
  let data = Buffer.from([0x00, 0x00, 0x01, 0x67, 0xaa, 0x00, 0x00, 0x00, 0x01, 0x68, 0xbb]);
  let units = H264.getNALUnits(data);

  assert.deepEqual(
    units.map((unit) => unit.type),
    [H264.NALUS.TYPES.SPS, H264.NALUS.TYPES.PPS],
  );
  assert.deepEqual(units[0].data, Buffer.from([0x67, 0xaa]));
  assert.deepEqual(units[1].data, Buffer.from([0x68, 0xbb]));
});

test('H264 treats a raw buffer as one NAL unit', () => {
  let raw = Buffer.from([0x65, 0x01, 0x02]);

  assert.deepEqual(H264.getNALUnits(raw), [{ type: H264.NALUS.TYPES.IDR, data: raw }]);
});

test('H264 preserves trailing payload bytes across mixed Annex-B prefixes', () => {
  let first = Buffer.of(0x65, 1, 0);
  let last = Buffer.of(0x41, 2, 0);
  let data = Buffer.concat([START_CODE.subarray(1), first, START_CODE, last]);
  assert.deepEqual(H264.getNALUnits(data).map((unit) => unit.data), [first, last]);
});

test('H264 rejects malformed SPS metadata', () => {
  assert.equal(H264.getSPSInfo(Buffer.from([0x67, 0x00])), undefined);
  assert.equal(H264.getSPSInfo(Buffer.from([0x65, 0x00, 0x00, 0x00])), undefined);
});

for (let first of [Buffer.from([0, 0, 1]), START_CODE]) {
  for (let second of [Buffer.from([0, 0, 1]), START_CODE]) {
    test('H264 parses consecutive NAL boundaries of lengths ' + first.length + '/' + second.length, () => {
      let sps = Buffer.from([0x67, 1, 2]);
      let pps = Buffer.from([0x68, 3, 4]);
      let idr = Buffer.from([0x65, 5, 6]);
      let data = Buffer.concat([first, sps, second, pps, first, idr, second]);
      assert.deepEqual(
        H264.getNALUnits(data).map((unit) => unit.data),
        [sps, pps, idr],
      );
    });
  }
}
test('H264 ignores empty start-code boundaries and malformed access-unit parts', () => {
  let idr = Buffer.from([0x65, 1]);
  assert.deepEqual(H264.getNALUnits(Buffer.concat([START_CODE, START_CODE, idr, START_CODE])), [{ type: 5, data: idr }]);
  for (let invalid of [null, undefined, {}, [], Buffer.alloc(0)]) {
    assert.deepEqual(H264.getNALUnits(invalid), []);
  }
});

// SPS profile, chroma, interlacing and cropping metadata.
for (let profile of [66, 77, 100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]) {
  test('SPS profile ' + profile + ' decodes 1920x1080 with display cropping', () => {
    let data = sequenceParameterSet({ profile, crop: [0, 0, 0, 4] });
    assert.deepEqual(H264.getSPSInfo(data), { width: 1920, height: 1080, profileIdc: profile, levelIdc: 31, chromaFormatIdc: 1 });
  });
}
for (let [options, expected] of [
  [{ profile: 100, chroma: 0, crop: [1, 2, 3, 4] }, [1917, 1081, 0]],
  [{ profile: 100, chroma: 2, crop: [1, 2, 3, 4] }, [1914, 1081, 2]],
  [{ profile: 100, chroma: 3, scaling: true, crop: [1, 2, 3, 4] }, [1917, 1081, 3]],
  [{ profile: 100, scaling: true, poc: 1 }, [1920, 1088, 1]],
  [{ poc: 2, interlaced: true, heightMbs: 34, crop: [0, 0, 0, 2] }, [1920, 1080, 1]],
]) {
  test('SPS extended metadata ' + JSON.stringify(options), () => {
    let info = H264.getSPSInfo(sequenceParameterSet(options));
    assert.deepEqual([info.width, info.height, info.chromaFormatIdc], expected);
  });
}
test('SPS removes emulation-prevention bytes without changing decoded metadata', () => {
  let data = sequenceParameterSet();
  // Put the escape inside the fields the parser actually reads.
  data.set([0, 0, 1], 1);
  let escaped = Buffer.concat([data.subarray(0, 3), Buffer.of(3), data.subarray(3)]);
  assert.equal(H264.getSPSInfo(data)?.profileIdc, 0);
  assert.deepEqual(H264.getSPSInfo(escaped), H264.getSPSInfo(data));
});
test('truncated and impossible SPS dimensions fail closed', () => {
  let data = sequenceParameterSet({ profile: 100, scaling: true, poc: 1, crop: [1, 2, 3, 4] });
  for (let length = 0; length < data.length - 1; length++) {
    assert.equal(H264.getSPSInfo(data.subarray(0, length)), undefined, 'truncation at byte ' + length);
  }
  assert.equal(H264.getSPSInfo(sequenceParameterSet({ crop: [0, 1000, 0, 0] })), undefined);
  assert.equal(H264.getSPSInfo(undefined), undefined);
});

// RTP payloads, fragmented NALs, loss and sequence rollover.
for (let [label, payload, expected] of [
  ['missing', undefined, [false, false, false, false]],
  ['non-buffer', [], [false, false, false, false]],
  ['empty', Buffer.alloc(0), [false, false, false, false]],
  ['IDR', Buffer.from([0x65, 1]), [true, false, false, false]],
  ['inter-frame', Buffer.from([0x41, 1]), [false, false, false, false]],
  ['FU-A start', Buffer.from([0x7c, 0x85, 1]), [true, true, true, false]],
  ['FU-A end', Buffer.from([0x7c, 0x45, 2]), [true, true, false, true]],
  ['truncated FU-A', Buffer.from([0x7c]), [false, false, false, false]],
  ['STAP-A SPS plus IDR', Buffer.from([0x78, 0, 2, 0x67, 1, 0, 2, 0x65, 2]), [true, false, false, false]],
  ['STAP-A zero length', Buffer.from([0x78, 0, 0]), [false, false, false, false]],
  ['STAP-A truncated NAL', Buffer.from([0x78, 0, 4, 0x65]), [false, false, false, false]],
]) {
  test('RTP payload inspection: ' + label, () => {
    let info = H264.getPayloadInfo(payload);
    assert.deepEqual([info.hasKeyFrame, info.hasFragmentedNal, info.hasFragmentStart, info.hasFragmentEnd], expected);
  });
}
for (let [label, prefix] of [
  ['single NAL', [0x65]],
  ['FU-A start', [0x7c, 0x85]],
  ['STAP-A', [0x78, 0, 2, 0x65]],
]) {
  test('only an IDR slice beginning at macroblock zero starts a picture in ' + label, () => {
    assert.equal(H264.getPayloadInfo(Buffer.of(...prefix, 0x80)).hasKeyFrameStart, true);
    assert.equal(H264.getPayloadInfo(Buffer.of(...prefix, 0x40)).hasKeyFrameStart, false);
  });
}
for (let [label, overrides, gap, expected] of [
  ['complete fragments', {}, false, true],
  ['missing marker', { markerSeen: false }, false, false],
  ['missing start', { hasFragmentStart: false }, false, false],
  ['missing end', { hasFragmentEnd: false }, false, false],
  ['sequence gap', {}, true, false],
]) {
  test('fragment completeness: ' + label, () => {
    assert.equal(
      H264.isTimestampGroupComplete(
        {
          hasFragmentedNal: true,
          markerSeen: true,
          hasFragmentStart: true,
          hasFragmentEnd: true,
          ...overrides,
        },
        gap,
      ),
      expected,
    );
  });
}
test('non-fragmented groups require a marker and invalid groups cannot be complete', () => {
  assert.equal(H264.isTimestampGroupComplete({ markerSeen: true }), true);
  assert.equal(H264.isTimestampGroupComplete({ markerSeen: false }), false);
  assert.equal(H264.isTimestampGroupComplete(null), false);
  assert.equal(H264.isTimestampGroupComplete(undefined), false);
});
for (let [first, mask] of [
  [10, 0xffff],
  [65535, 0xffff],
  [255, 0xff],
]) {
  test('FU-A reconstruction preserves raw NAL bytes across sequence ' + first, () => {
    let state = {};
    let start = H264.acceptFuA(state, Buffer.from([0x7c, 0x85, 1, 2]), {
      sequenceNumber: first,
      rtpTimestamp: 100,
      receivedAt: 1,
      sequenceMask: mask,
    });
    assert.equal(start.ok, true);
    assert.equal(start.complete, false);
    let result = H264.acceptFuA(state, Buffer.from([0x7c, 0x45, 3, 4]), {
      sequenceNumber: (first + 1) & mask,
      rtpTimestamp: 100,
      receivedAt: 2,
      sequenceMask: mask,
    });
    assert.equal(result.ok, true);
    assert.equal(result.complete, true);
    assert.deepEqual(result.data, Buffer.from([0x65, 1, 2, 3, 4]));
    assert.equal(result.bytes, result.data.length);
    assert.deepEqual(state.fuParts, []);
    assert.equal(state.fuBytes, 0);
    assert.equal(state.fuRtpTimestamp, undefined);
  });
}
test('FU-A assembles a large NAL across rollover without modifying or retaining packet data in the result', () => {
  let state = {};
  let nal = Buffer.alloc(120001);
  nal[0] = 0x41;
  for (let index = 1; index < nal.length; index++) {
    nal[index] = index & 0xff;
  }

  let packets = [];
  let result = undefined;
  for (let offset = 1; offset < nal.length; offset += 1180) {
    let end = Math.min(offset + 1180, nal.length);
    let packet = Buffer.alloc(end - offset + 2);
    H264.writeFragmentHeader(packet, 0, nal, offset, end);
    nal.copy(packet, 2, offset, end);
    packets.push(packet);
    result = H264.acceptFu(state, packet, { sequenceNumber: (65530 + packets.length) & 0xffff, rtpTimestamp: 100 });
    assert.equal(result.complete, end === nal.length);
  }

  assert.equal(packets[0][1], 0x81);
  assert.equal(packets.at(-1)[1], 0x41);
  for (let packet of packets) {
    packet.fill(0);
  }
  assert.equal(result.bytes, nal.length);
  assert.deepEqual(result.data, nal);
  assert.deepEqual(state.fuParts, []);
});

for (let [label, payload, context, reason] of [
  ['missing payload', undefined, {}, 'invalid'],
  ['empty fragment', Buffer.from([0x7c, 0x85]), {}, 'invalid'],
  ['orphan continuation', Buffer.from([0x7c, 0x45, 2]), { rtpTimestamp: 101, sequenceNumber: 11 }, 'orphan'],
  ['sequence loss', Buffer.from([0x7c, 0x45, 2]), { rtpTimestamp: 100, sequenceNumber: 12 }, 'gap'],
]) {
  test('FU-A rejects ' + label + ' and a subsequent start recovers', () => {
    let state = {};
    H264.acceptFuA(state, Buffer.from([0x7c, 0x85, 1]), { rtpTimestamp: 100, sequenceNumber: 10 });
    assert.equal(H264.acceptFuA(state, payload, context).reason, reason);
    let result = H264.acceptFuA(state, Buffer.from([0x7c, 0xc5, 9]), { rtpTimestamp: 200, sequenceNumber: 20 });
    assert.equal(result.complete, true);
    assert.equal(result.interrupted, true);
    assert.deepEqual(result.data, Buffer.from([0x65, 9]));
    assert.deepEqual(state.fuParts, []);
  });
}
test('fragment reset preserves transport-owned recovery fields', () => {
  let state = { recovery: true, fuParts: [Buffer.from([1])], fuBytes: 1 };
  H264.resetFragmentState(state);
  assert.equal(state.recovery, true);
  assert.equal(state.fuBytes, 0);
  assert.doesNotThrow(() => H264.resetFragmentState(null));
  assert.equal(H264.acceptFuA(null, Buffer.from([0x7c, 0x85, 1])).reason, 'invalid');
});
