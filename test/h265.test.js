import { importSource } from './helpers/import-source.js';
// Exercise HEVC framing, parameter sets and RFC 7798 packet loss and recovery.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import { H265Packetizer } from 'werift';

let { default: WebRTC } = await importSource(new URL('../src/camera/webrtc.js', import.meta.url));
import H265 from '../src/camera/h265.js';

// Parameter sets from FFmpeg testsrc2 encoded with libx265 at 1152x864 and 15 fps.
const VPS = Buffer.from('40010c01ffff016000000300900000030000030078959809', 'hex');
const SPS = Buffer.from('420101016000000300900000030000030078a002408036165959a4932bc05a020000030002000003001e10', 'hex');
const PPS = Buffer.from('4401c172b42240', 'hex');
const IDR = Buffer.from([38, 1, 0xaa]);
const START_CODE = H265.NALUS.START_CODE;
const SHORT_CODE = START_CODE.subarray(1);

test('HEVC accepts raw and mixed Annex-B headers without copying the NAL data', () => {
  let input = Buffer.concat([START_CODE, VPS, SHORT_CODE, SHORT_CODE, SPS, START_CODE, PPS, SHORT_CODE, IDR, START_CODE]);
  let units = H265.getNALUnits(input);
  assert.deepEqual(units.map((unit) => unit.type), [32, 33, 34, 19]);
  assert.deepEqual(units.map((unit) => unit.data), [VPS, SPS, PPS, IDR]);
  assert.equal(units[0].data.buffer, input.buffer);
  assert.equal(H265.getNALUnits(SPS)[0].data, SPS);
  for (let input of [undefined, Buffer.alloc(0), Buffer.alloc(8), Buffer.from([38]), Buffer.from([38, 0, 1]),
    Buffer.from([0x80, 1, 2]), Buffer.from([96, 1, 3]), Buffer.concat([START_CODE, SPS, START_CODE, Buffer.from([2])])]) {
    assert.deepEqual(H265.getNALUnits(input), []);
  }
});

test('HEVC matches parameter-set IDs and reads the displayed dimensions and bit depth', () => {
  assert.deepEqual(H265.getParameterSetInfo(VPS), { vpsId: 0, profileIdc: 1, levelIdc: 120 });
  assert.deepEqual(H265.getParameterSetInfo(PPS), { ppsId: 0, spsId: 0 });
  assert.deepEqual(H265.getSPSInfo(SPS), {
    width: 1152, height: 864, profileIdc: 1, levelIdc: 120, chromaFormatIdc: 1, bitDepthLuma: 8, bitDepthChroma: 8, vpsId: 0, spsId: 0,
  });
  for (let [hex, width, height, chroma, depth] of [
    ['420101016000000300900000030000030078a003c08010e596566924caf0168080000003008000000784', 1920, 1080, 1, 8],
    ['420101022000000300900000030000030096a001402005a1365959a4932bc05a020000030002000003001e10', 2560, 1440, 1, 10],
    ['4201010408000003009e0800000300003f9000a2402e39e7cb2b349265780b4040000003004000000303c2', 642, 362, 3, 8],
  ]) {
    let info = H265.getSPSInfo(Buffer.from(hex, 'hex'));
    assert.deepEqual([info.width, info.height, info.chromaFormatIdc, info.bitDepthLuma], [width, height, chroma, depth]);
  }
});

test('HEVC skips sub-layer profiles and rejects truncated and out-of-range parameter sets', () => {
  let layered = Buffer.concat([SPS.subarray(0, 18), Buffer.from([0xc0, 0]), Buffer.alloc(12, 1), SPS.subarray(18)]);
  layered[2] = 3;
  assert.deepEqual(H265.getSPSInfo(layered), H265.getSPSInfo(SPS));
  assert.equal(H265.getSPSInfo(PPS), undefined);
  for (let nal of [
    IDR, VPS.subarray(0, 5), SPS.subarray(0, 11), Buffer.from([66, 1, 15]), Buffer.from([68, 1, 0, 0, 0]),
    Buffer.from([68, 1, 2, 12]), Buffer.from([64, 1, 0, 1, 0, 0]), Buffer.concat([SPS.subarray(0, 18), Buffer.from([0xff])]),
    Buffer.concat([SPS.subarray(0, 18), Buffer.from([0x94])]),
    Buffer.concat([SPS.subarray(0, 18), Buffer.from([0xf6])]), // Zero width and height
  ]) {
    assert.equal(H265.getParameterSetInfo(nal), undefined);
  }
});

test('HEVC identifies only BLA, IDR and CRA as random access pictures', () => {
  for (let type = 0; type < 48; type++) {
    let expected = type >= 16 && type <= 21;
    assert.equal(H265.getPayloadInfo(Buffer.from([type << 1, 1, 1])).hasKeyFrame, expected);
    assert.equal(H265.getPayloadInfo(Buffer.from([98, 1, type | 0x80, 1])).hasKeyFrame, expected);
  }
  assert.equal(H265.getPayloadInfo(undefined).hasKeyFrame, false);
  assert.equal(H265.getPayloadInfo(Buffer.from([98, 1, 0xd3, 1])).hasFragmentedNal, false);
});

test('HEVC aggregation is atomic and rejects nested, empty, single and truncated units', () => {
  let one = Buffer.from([96, 1, 0, 3, 38, 1, 1]);
  let two = Buffer.concat([one, Buffer.from([0, PPS.length]), PPS]);
  assert.equal(H265.getPayloadInfo(two).hasKeyFrame, true);
  assert.equal(H265.getAggregationUnits(two)[1].type, 34);
  for (let data of [SPS, one, two.subarray(0, -1), Buffer.concat([two, Buffer.of(1)]), Buffer.concat([one, Buffer.of(0, 0)]),
    Buffer.concat([one, Buffer.of(0, 3, 96, 1, 1)]), Buffer.concat([one, Buffer.of(0, 3, 98, 1, 1)])]) {
    assert.deepEqual(H265.getAggregationUnits(data), []);
    assert.equal(H265.getPayloadInfo(data).hasKeyFrame, false);
  }
});

test('HEVC reassembles werift AP and FU payloads including sequence rollover and non-zero layer IDs', () => {
  let picture = Buffer.concat([Buffer.of(39, 11), Buffer.alloc(500, 0xab)]);
  let packetiser = new H265Packetizer({ parameterSets: [VPS, SPS, PPS], maxPayloadSize: 96, sequenceNumber: 65534 });
  let [ap, ...packets] = packetiser.packetize(Buffer.concat([START_CODE, picture]), 0xffffffff);
  assert.deepEqual(H265.getAggregationUnits(ap.payload).map((unit) => unit.data), [VPS, SPS, PPS]);
  let state = {};
  let result = undefined;
  for (let { header, payload } of packets) {
    let info = H265.getPayloadInfo(payload);
    assert.equal(info.hasKeyFrame, true);
    result = H265.acceptFu(state, payload, { sequenceNumber: header.sequenceNumber, rtpTimestamp: header.timestamp });
    assert.equal(result.ok, true);
    assert.equal(result.complete, header.marker);
  }
  assert.deepEqual(result.data, picture);
  assert.equal(result.bytes, picture.length);
  assert.equal(state.fuBytes, 0);
  assert.deepEqual(state.fuParts, []);
});

test('HEVC fragment loss, discontinuities and invalid headers retire the old NAL', () => {
  let state = {};
  let send = (flags, sequenceNumber, rtpTimestamp = 12, tid = 1) =>
    H265.acceptFu(state, Buffer.from([98, tid, flags, 12]), { sequenceNumber, rtpTimestamp, receivedAt: 7 });
  assert.equal(H265.acceptFu(null, IDR).reason, 'invalid');
  assert.equal(H265.acceptFu(state, IDR).reason, 'invalid');
  assert.equal(send(0x93, -1).reason, 'invalid');
  assert.equal(send(0x93, 0, -1).reason, 'invalid');
  assert.equal(send(0x53, 1).reason, 'orphan');
  assert.equal(send(0x93, 1).interrupted, false);
  assert.equal(send(0x93, 2).interrupted, true);
  assert.deepEqual(send(0x53, 4), { ok: false, reason: 'gap', expectedSequenceNumber: 3 });
  for (let [flags, timestamp, tid] of [[0x53, 13, 1], [0x53, 12, 2], [0x54, 12, 1]]) {
    send(0x93, 0);
    assert.equal(send(flags, 1, timestamp, tid).reason, 'orphan');
    assert.equal(state.fuBytes, 0);
  }
  for (let flags of [0xd3, 0xb0]) {
    assert.equal(send(flags, 1).reason, 'invalid');
  }
  send(0x93, 65535);
  assert.equal(state.fuFirstPacketTime, 7);
  assert.deepEqual(send(0x53, 0).data, Buffer.of(38, 1, 12, 12));
});

test('HEVC limits both fragment count and retained bytes', () => {
  let state = {};
  let start = Buffer.of(98, 1, 0x93, 1);
  let part = Buffer.of(98, 1, 19, 1);
  H265.acceptFu(state, start, { rtpTimestamp: 0, sequenceNumber: 0 });
  for (let i = 1; i <= 4095; i++) {
    assert.equal(H265.acceptFu(state, part, { rtpTimestamp: 0, sequenceNumber: i }).ok, true);
  }
  assert.equal(H265.acceptFu(state, part, { rtpTimestamp: 0, sequenceNumber: 4096 }).reason, 'limit');
  let oversized = Buffer.alloc(4 * 1024 * 1024 + 2);
  start.copy(oversized);
  assert.equal(H265.acceptFu(state, oversized, { rtpTimestamp: 1, sequenceNumber: 0 }).reason, 'limit');
  assert.equal(state.fuBytes, 0);
});

test('HEVC timestamp groups require a marker and continuous fragments', () => {
  assert.equal(H265.isTimestampGroupComplete(null), false);
  let laterSlice = H265.getPayloadInfo(Buffer.of(98, 1, 0x93, 0x40));
  assert.equal(H265.isTimestampGroupComplete({ ...laterSlice, markerSeen: true, hasFragmentEnd: true }), false);
  let group = { markerSeen: true };
  assert.equal(H265.isTimestampGroupComplete(group), true);
  assert.equal(H265.isTimestampGroupComplete(group, true), false);
  Object.assign(group, H265.getPayloadInfo(Buffer.of(98, 1, 0x93, 0x80)));
  assert.equal(H265.isTimestampGroupComplete(group), false);
  group.hasFragmentEnd = true;
  assert.equal(H265.isTimestampGroupComplete(group), true);
});

test('HEVC recovery previews preserve the active chain and the random access gate', () => {
  let parser = new H265();
  let delta = Buffer.of(2, 1, 0xc0);
  let initial = { nals: [VPS, SPS, PPS, IDR] };
  assert.equal(parser.prepareFrame(initial, true), true);
  assert.equal(parser.prepareFrame({ nals: [VPS, SPS, PPS, delta] }), false);
  assert.equal(parser.prepareFrame(initial), true);
  assert.deepEqual(initial.nals, [IDR]);
  assert.deepEqual(initial.startNals, [VPS, SPS, PPS, IDR]);
  assert.equal(initial.startNals[3], IDR);

  let invalid = Buffer.of(68, 1, 0xa0);
  assert.equal(parser.prepareFrame({ nals: [invalid, IDR] }, true), false);
  let earlier = { nals: [delta] };
  assert.equal(parser.prepareFrame(earlier), true);
  assert.equal(earlier.config, initial.config);
  assert.equal(earlier.startNals, undefined);

  // A change on ordered delivery invalidates the preview's inherited PPS.
  assert.equal(parser.prepareFrame({ nals: [IDR] }, true), true);
  assert.equal(parser.prepareFrame({ nals: [invalid] }), false);
  assert.equal(parser.prepareFrame({ nals: [IDR] }), false);
  assert.equal(parser.prepareFrame({ nals: [PPS, IDR] }), true);
});

test('HEVC transport validates configuration, learns dimensions and recovers only at a fresh random access picture', () => {
  let frames = [];
  let transport = new WebRTC({ consumer: { media: (frame) => frames.push(frame) } });
  transport.video.codec = 'h265';
  let send = (...nals) => transport.emitMedia({ type: 'video', nals, keyFrame: true });
  send(IDR);
  transport.emitMedia({ type: 'video', nals: [IDR], codecConfig: { vps: 'invalid', sps: SPS, pps: PPS } });
  send(VPS, SPS, Buffer.of(68, 1, 0xa0), IDR); // PPS refers to SPS 1.
  send(Buffer.of(98, 1, 1));
  send(PPS, Buffer.of(2, 1, 0xc0));
  assert.equal(frames.length, 0);
  send(Buffer.of(38, 1, 0x90)); // First slice references a different PPS.
  send(Buffer.of(38, 1, 0));
  send(IDR, IDR);
  assert.equal(frames.length, 0);
  send(IDR);
  assert.deepEqual([transport.video.width, transport.video.height], [1152, 864]);
  assert.equal(frames[0].keyFrame, true);
  transport.emitMedia({ type: 'video', data: Buffer.concat([START_CODE, VPS, START_CODE, SPS, START_CODE, PPS, START_CODE, IDR]) });
  assert.equal(frames[1].config, frames[0].config);
  send(Buffer.of(2, 1, 0xc0));
  assert.equal(frames[2].keyFrame, false);
  transport.setState(WebRTC.STATE.RECONNECTING);
  send(IDR);
  assert.equal(frames.length, 3);
  send(VPS, SPS, PPS, IDR);
  assert.equal(frames.length, 4);
  assert.notEqual(frames[3].config, frames[0].config);
});

test('HEVC slice IDs honour the IRAP flag and bounded Exp-Golomb field', () => {
  assert.equal(H265.getSlicePPSId(IDR), 0);
  assert.equal(H265.getSlicePPSId(Buffer.of(2, 1, 0xa0)), 1);
  assert.equal(H265.getSlicePPSId(Buffer.of(38, 1, 0x80, 0x80)), 63);
  for (let nal of [SPS, null, Buffer.of(2, 1, 1), Buffer.of(38, 1, 0x81), Buffer.of(38, 1, 0x80, 0x82)]) {
    assert.equal(H265.getSlicePPSId(nal), undefined);
  }
});
