// Exercise WebRTC signalling and lifecycle without network access; native audio remains compressed.
import assert from 'node:assert/strict';
import { importSource } from './helpers/import-source.js';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import timers from 'node:timers';
import { URL } from 'node:url';
import test from 'node:test';
import { format } from 'node:util';
import GrpcTransport from '../src/grpctransport.js';
import StreamTransport from '../src/plugins/camera/streamtransport.js';
import H264 from '../src/plugins/camera/h264.js';
import { sequenceParameterSet } from './helpers/h264-fixtures.js';

// Replace external boundaries, keeping the real WebRTC and shared transport implementations.
let peerModule =
  'data:text/javascript,' +
  encodeURIComponent(
    'export { RtpHeader, RtpPacket, RtcpPayloadSpecificFeedback, ReceiverEstimatedMaxBitrate } from ' +
      JSON.stringify(import.meta.resolve('werift')) +
      ';' +
      'export const runtime = {}; ' +
      'export class RTCPeerConnection { constructor(options) { return runtime.create(options); } } ' +
      'export class RTCRtpCodecParameters { constructor(options) { Object.assign(this, options); } } ' +
      'export function useAudioLevelIndication() { return {}; }',
  );
let { runtime } = await import(peerModule);
let timerModule =
  'data:text/javascript,' +
  encodeURIComponent(
    'import timers from "node:timers"; ' +
      'export function setInterval(...args) { return timers.setInterval(...args); } ' +
      'export function clearInterval(...args) { return timers.clearInterval(...args); } ' +
      'export function setTimeout(...args) { return timers.setTimeout(...args); } ' +
      'export function clearTimeout(...args) { return timers.clearTimeout(...args); }',
  );
let replacements = {
  werift: peerModule,
  './streamer.js': 'data:text/javascript,export default { MEDIA_TYPE: { AUDIO: "audio", VIDEO: "video" } };',
  'node:timers': timerModule,
};
let location = new URL('../src/plugins/camera/webrtc.js', import.meta.url);
let source = await readFile(location, 'utf8');
source = source.replace(/from '([^']+)'/g, (match, specifier) => {
  let target = replacements[specifier] ?? (specifier.startsWith('.') === true ? new URL(specifier, location).href : specifier);
  return 'from ' + JSON.stringify(target);
});
let { default: WebRTC } = await importSource(location, source);

function event() {
  let callbacks = [];
  return {
    subscribe: (callback) => callbacks.push(callback),
    emit: (...args) => callbacks.forEach((callback) => callback(...args)),
  };
}

let answer = { status: 0, data: [{ responseType: 'answer', streamId: 'stream', sdp: 'answer-sdp' }] };

function setup(t, responses = {}, peerOptions = {}) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 100000 });
  let peers = [];
  let media = [];
  let active = true;
  let commands = t.mock.method(GrpcTransport.prototype, 'command', async (prefix, service, command, values) => {
    let key = command === 'JoinStream' ? values.command : command;
    if (typeof responses[key] === 'function') {
      return responses[key](values);
    }
    return responses[key] ?? (key === 'offer' ? answer : { status: 0 });
  });
  let released = t.mock.method(GrpcTransport.prototype, 'release', () => {});
  runtime.create = (options) => {
    let peer = {
      options,
      closed: 0,
      transceivers: [],
      iceConnectionState: 'new',
      iceConnectionStateChange: event(),
      createDataChannel() {},
      addTransceiver(kind) {
        let transceiver = { kind, onTrack: event(), sender: { sendRtp() {} } };
        this.transceivers.push(transceiver);
        return transceiver;
      },
      async createOffer() {
        return { type: 'offer', sdp: 'initial-offer' };
      },
      async setLocalDescription() {
        this.localDescription = { type: 'offer', sdp: 'gathered-offer' };
      },
      async setRemoteDescription(value) {
        this.remoteDescription = value;
      },
      async close() {
        this.closed++;
      },
      ...peerOptions,
    };
    peers.push(peer);
    return peer;
  };
  let transport = new WebRTC({
    uuid: 'camera',
    apiAccess: { oauth2: 'oauth-token', accountUUID: 'account' },
    cameraIds: responses.cameraIds ?? { googleDeviceId: 'google-camera', streamingDeviceId: 'camera' },
    consumer: {
      active: () => active,
      media: (item) =>
        media.push(
          item.nals === undefined ? item : { ...item, data: Buffer.concat(item.nals.flatMap((nal) => [Buffer.from([0, 0, 0, 1]), nal])) },
        ),
    },
  });
  t.after(async () => {
    active = false;
    await transport.close();
    await transport.shutdown();
  });
  return {
    transport,
    peers,
    media,
    released,
    calls: (command) => commands.mock.calls.filter((call) => call.arguments[2] === command).map((call) => call.arguments[3]),
    stopConsumers: () => {
      active = false;
    },
  };
}

test('WebRTC caches its device ID across close, shutdown and reopen', async (t) => {
  let context = setup(t);
  await context.transport.open();
  assert.equal(context.calls('GetHomeGraph').length, 0);
  assert.equal(context.calls('SendCameraViewIntent')[0].request.googleDeviceId.value, 'google-camera');
  context.stopConsumers();
  await context.transport.close();
  assert.equal(context.released.mock.callCount(), 0);
  await context.transport.shutdown();
  assert.equal(context.released.mock.callCount(), 1);
  await context.transport.open();
  assert.equal(context.calls('GetHomeGraph').length, 0);
  assert.equal(context.peers.length, 2);
});

test('WebRTC does not create a peer when the device ID is missing', async (t) => {
  let context = setup(t, { cameraIds: {} });
  await context.transport.open();
  assert.equal(context.transport.closed, true);
  assert.equal(context.peers.length, 0);
  assert.equal(context.calls('SendCameraViewIntent').length, 0);
});

test('WebRTC prevents duplicate opens and sends gathered SDP, not the initial offer', async (t) => {
  let context = setup(t);
  await Promise.all([context.transport.open(), context.transport.open()]);
  assert.equal(context.peers.length, 1);
  assert.equal(context.calls('JoinStream')[0].sdp, 'gathered-offer');
  assert.equal(context.calls('JoinStream')[0].deviceId, 'camera');
  assert.deepEqual(context.peers[0].remoteDescription, { type: 'answer', sdp: 'answer-sdp' });
  context.peers[0].iceConnectionState = 'connected';
  context.peers[0].iceConnectionStateChange.emit();
  assert.equal(context.transport.connected, true);
  assert.equal(context.transport.ready, false);
});

for (let failure of ['view-intent', 'offer']) {
  test('WebRTC closes the peer after rejected ' + failure, async (t) => {
    let context = setup(t, failure === 'offer' ? { offer: { status: 0, data: [{}] } } : { SendCameraViewIntent: { status: 14 } });
    await context.transport.open();
    assert.equal(context.peers[0].closed, 1);
    assert.equal(context.transport.closed, true);
    assert.equal(context.peers[0].remoteDescription, undefined);
    assert.equal(context.released.mock.callCount(), 0);
  });
}

test('WebRTC ignores a late JoinStream answer after close', async (t) => {
  let pending = Promise.withResolvers();
  let context = setup(t, { offer: () => pending.promise });
  let opening = context.transport.open();
  await setImmediate();
  assert.equal(context.calls('JoinStream').length, 1);
  context.stopConsumers();
  await context.transport.close();
  pending.resolve(answer);
  await opening;
  assert.equal(context.transport.closed, true);
  assert.equal(context.peers[0].remoteDescription, undefined);
});

test('WebRTC ICE failure defers reconnect until close finishes and ignores stale peer events', async (t) => {
  let context = setup(t);
  await context.transport.open();
  let peer = context.peers[0];
  peer.iceConnectionState = 'failed';
  peer.iceConnectionStateChange.emit();
  await setImmediate();
  assert.equal(peer.closed, 1);
  assert.equal(context.peers.length, 1);
  t.mock.timers.tick(0);
  await setImmediate();
  assert.equal(context.peers.length, 2);
  peer.iceConnectionState = 'connected';
  peer.iceConnectionStateChange.emit();
  assert.equal(context.transport.connecting, true);
  assert.equal(context.calls('GetHomeGraph').length, 0);
});

test('WebRTC serialises talkback start/stop when stop arrives before start completes', async (t) => {
  let pending = Promise.withResolvers();
  let context = setup(t, { SendTalkback: (values) => (values.command === 'COMMAND_START' ? pending.promise : { status: 0 }) });
  await context.transport.open();
  let starting = context.transport.sendAudio(Buffer.from([1]));
  await context.transport.sendAudio(Buffer.from([2]));
  await context.transport.sendAudio(Buffer.alloc(0));
  assert.deepEqual(
    context.calls('SendTalkback').map((call) => call.command),
    ['COMMAND_START'],
  );
  pending.resolve({ status: 0 });
  await starting;
  assert.deepEqual(
    context.calls('SendTalkback').map((call) => call.command),
    ['COMMAND_START', 'COMMAND_STOP'],
  );
});

test('WebRTC audio RTP preserves sample-clock timing and ignores malformed or duplicate packets', async (t) => {
  let context = setup(t);
  await context.transport.open();
  let track = { codec: { payloadType: 111 }, onReceiveRtp: event() };
  context.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(track);
  track.onReceiveRtp.emit(null);
  let packet = (sequenceNumber, timestamp) => ({
    header: { sequenceNumber, timestamp, payloadType: 111, ssrc: 7 },
    payload: Buffer.from([1, 2]),
  });
  track.onReceiveRtp.emit(packet(1, 0));
  t.mock.timers.tick(160);
  track.onReceiveRtp.emit(packet(2, 960));
  t.mock.timers.tick(160);
  track.onReceiveRtp.emit(packet(3, 1920));
  assert.ok(context.media.length >= 2);
  assert.equal(context.media[1].timestamp - context.media[0].timestamp, 20);
  assert.equal(context.media[0].codec, context.transport.audio.codec);
  let count = context.media.length;
  track.onReceiveRtp.emit(packet(2, 960));
  assert.equal(context.media.length, count);
  context.stopConsumers();
  await context.transport.close();
  count = context.media.length;
  track.onReceiveRtp.emit(packet(4, 2880));
  assert.equal(context.media.length, count);
});

for (let local of [false, true]) {
  test('WebRTC disables local requests and renews only ready cloud sessions; local=' + local, async (t) => {
    let context = setup(t, {
      offer: {
        status: 0,
        data: [{ ...answer.data[0], sdp: local === true ? 'a=candidate:1 1 udp 1 192.168.1.2 123 typ host' : 'answer-sdp' }],
      },
      extend: { status: 0, data: [{ streamExtensionStatus: 'STATUS_STREAM_EXTENDED' }] },
    });
    await context.transport.open();
    assert.equal(context.calls('JoinStream').find((call) => call.command === 'offer').local, false);
    t.mock.timers.tick(30000);
    await setImmediate();
    assert.equal(context.calls('JoinStream').filter((call) => call.command === 'extend').length, 0);
    // Readiness is exercised separately from media decoding in this signalling test.
    context.transport.setState(StreamTransport.STATE.READY);
    t.mock.timers.tick(30000);
    await setImmediate();
    assert.equal(context.calls('JoinStream').filter((call) => call.command === 'extend').length, local === true ? 0 : 1);
    context.stopConsumers();
    await context.transport.close();
    let count = context.calls('JoinStream').length;
    t.mock.timers.tick(60000);
    await setImmediate();
    assert.equal(context.calls('JoinStream').length, count);
  });
}

// Feed the registered track callback, retaining real jitter release, H264 reconstruction and recovery.
async function videoFlow(context) {
  let flow = setup(context);
  await flow.transport.open();
  let track = { ssrc: 10, codec: { payloadType: 98 }, onReceiveRtp: event(), onReceiveRtcp: event() };
  let transceiver = flow.peers[0].transceivers.find((entry) => entry.kind === 'video');
  transceiver.onTrack.emit(track);
  let sequence = 0;
  let packet = (payload, timestamp = 0, marker = true, overrides = {}) => ({
    header: { payloadType: 98, ssrc: 10, sequenceNumber: sequence++ & 0xffff, timestamp, marker, ...overrides },
    payload,
  });
  let emit = (payload, timestamp = 0, marker = true, overrides = {}) =>
    track.onReceiveRtp.emit(packet(payload, timestamp, marker, overrides));
  let stap = (parts) =>
    Buffer.concat([
      Buffer.from([0x78]),
      ...parts.flatMap((part) => {
        let length = Buffer.alloc(2);
        length.writeUInt16BE(part.length);
        return [length, part];
      }),
    ]);
  let sps = sequenceParameterSet({ widthMbs: 40, heightMbs: 23, crop: [0, 0, 0, 4] });
  let pps = Buffer.from([0x68, 0x01]);
  let keyframe = (timestamp = 0) => emit(stap([sps, pps, Buffer.from([0x65, 1])]), timestamp);
  return { ...flow, track, emit, packet, stap, sps, pps, keyframe };
}

test('WebRTC video starts only at an SPS/PPS-backed IDR, then preserves 90kHz source timing', async (context) => {
  let flow = await videoFlow(context);
  flow.emit(Buffer.from([0x41, 1]));
  assert.deepEqual(flow.media, []);
  flow.keyframe(3000);
  assert.equal(flow.media.length, 1);
  assert.equal(flow.media[0].keyFrame, true);
  assert.deepEqual(
    H264.getNALUnits(flow.media[0].data).map((nal) => nal.type),
    [7, 8, 5],
  );
  assert.equal(flow.transport.ready, true);
  flow.emit(Buffer.from([0x41, 2]), 6000);
  assert.equal(flow.media.length, 2);
  assert.ok(Math.abs(flow.media[1].timestamp - flow.media[0].timestamp - 1000 / 30) < 1);
  assert.equal(flow.media[1].keyFrame, false);
  assert.equal(flow.transport.video.width, 640);
  assert.equal(flow.transport.video.height, 360);
});
test('WebRTC accepts a fragmented SPS in the initial keyframe', async (context) => {
  let flow = await videoFlow(context);
  flow.emit(Buffer.concat([Buffer.of(0x7c, 0x87), flow.sps.subarray(1, 4)]), 0, false);
  flow.emit(Buffer.concat([Buffer.of(0x7c, 0x47), flow.sps.subarray(4)]), 0, false);
  flow.emit(flow.stap([flow.pps, Buffer.of(0x65, 1)]));
  assert.equal(flow.transport.ready, true);
  assert.deepEqual(flow.media[0].config.sps, flow.sps);
  assert.equal(flow.transport.video.width, 640);
});

for (let reverse of [false, true]) {
  test('WebRTC reassembles FU-A across sequence rollover, reordered=' + reverse, async (context) => {
    let flow = await videoFlow(context);
    flow.emit(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 1])]), 0, true, { sequenceNumber: 65534 });
    let fragments = [
      flow.packet(Buffer.from([0x7c, 0x81, 1, 2]), 3000, false, { sequenceNumber: 65535 }),
      flow.packet(Buffer.from([0x7c, 0x41, 3, 4]), 3000, true, { sequenceNumber: 0 }),
    ];
    let before = flow.media.length;
    for (let fragment of reverse === true ? fragments.reverse() : fragments) {
      flow.track.onReceiveRtp.emit(fragment);
    }
    assert.equal(flow.media.length, before + 1);
    assert.deepEqual(H264.getNALUnits(flow.media.at(-1).data).at(-1).data, Buffer.from([0x61, 1, 2, 3, 4]));
  });
}

test('WebRTC RTX fills a missing FU-A fragment without forwarding the RTX prefix', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  flow.emit(Buffer.from([0x7c, 0x81, 1]), 3000, false, { sequenceNumber: 1 });
  flow.emit(Buffer.from([0x7c, 0x41, 3]), 3000, true, { sequenceNumber: 3 });
  let prefix = Buffer.alloc(2);
  prefix.writeUInt16BE(2);
  flow.emit(Buffer.concat([prefix, Buffer.from([0x7c, 0x01, 2])]), 3000, false, { payloadType: 99, ssrc: 11, sequenceNumber: 100 });
  assert.equal(flow.media.length, 2);
  assert.deepEqual(H264.getNALUnits(flow.media[1].data).at(-1).data, Buffer.from([0x61, 1, 2, 3]));
});

for (let [label, payload, overrides] of [
  ['unknown payload', Buffer.from([0x41, 2]), { payloadType: 120 }],
  ['different primary SSRC', Buffer.from([0x41, 2]), { ssrc: 20 }],
  ['duplicate', Buffer.from([0x41, 2]), { sequenceNumber: 0 }],
  ['truncated RTX', Buffer.from([0, 1]), { payloadType: 99, ssrc: 11 }],
  ['invalid STAP-A', Buffer.from([0x78, 0, 10, 0x41]), {}],
  ['zero-length STAP-A', Buffer.from([0x78, 0, 0]), {}],
  ['unsupported NAL', Buffer.from([0x7d, 1]), {}],
]) {
  test('WebRTC ignores ' + label + ' and accepts a later valid frame', async (context) => {
    let flow = await videoFlow(context);
    flow.keyframe();
    flow.emit(payload, 3000, true, overrides);
    assert.equal(flow.media.length, 1);
    flow.emit(Buffer.from([0x41, 3]), 6000, true, { sequenceNumber: 20 });
    assert.equal(flow.media.length, 2);
  });
}

test('WebRTC incomplete keyframe does not discard a complete recovery keyframe queued after it', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false);
  flow.emit(Buffer.from([0x7c, 0x45, 3]), 3000, true, { sequenceNumber: 3 });
  flow.keyframe(6000);
  context.mock.timers.tick(1000);
  // A new arrival triggers bounded jitter draining after the older incomplete group expires.
  flow.emit(Buffer.from([0x41, 4]), 9000, true, { sequenceNumber: 30 });
  assert.equal(
    flow.media.some((frame) => frame.keyFrame === true && frame.timestamp > flow.media[0].timestamp),
    true,
  );
  assert.ok(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'] >= 1);
});

test('WebRTC missing parameter sets suppress an IDR until a decodable keyframe arrives', async (context) => {
  let flow = await videoFlow(context);
  flow.emit(Buffer.from([0x65, 1]));
  assert.deepEqual(flow.media, []);
  assert.equal(flow.transport.ready, false);
  assert.equal(flow.transport.stats.media.videoDrops['invalid-keyframe'], 1);
  flow.keyframe(3000);
  assert.equal(flow.media.length, 1);
  assert.equal(flow.transport.ready, true);
});

test('WebRTC video rejects malformed track packets and packets after teardown', async (context) => {
  let flow = await videoFlow(context);
  for (let packet of [null, {}, { header: null }, { header: {}, payload: Buffer.alloc(0) }]) {
    flow.track.onReceiveRtp.emit(packet);
  }
  assert.deepEqual(flow.media, []);
  flow.keyframe();
  flow.stopConsumers();
  await flow.transport.close();
  let count = flow.media.length;
  flow.emit(Buffer.from([0x41, 1]), 3000);
  assert.equal(flow.media.length, count);
});

test('WebRTC requested close with retained consumers permits a later source reopen', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  await flow.transport.close();
  assert.equal(flow.transport.closed, true);
  assert.equal(flow.transport.closing, false);
  await flow.transport.open();
  assert.equal(flow.peers.length, 2);
  let track = { codec: { payloadType: 98 }, onReceiveRtp: event() };
  flow.peers[1].transceivers.find((entry) => entry.kind === 'video').onTrack.emit(track);
  track.onReceiveRtp.emit(flow.packet(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 1])]), 0));
  assert.equal(flow.media.length, 2);
  assert.equal(flow.transport.ready, true);
});

for (let selected of [true, false]) {
  test('WebRTC diagnostics normalise candidate and RTP measurements, selected pair=' + selected, async (context) => {
    let flow = setup(context);
    await flow.transport.open();
    let calls = 0;
    let report = new Map([
      ['transport', { type: 'transport', dtlsState: 'connected', selectedCandidatePairId: selected === true ? 'pair' : undefined }],
      [
        'pair',
        {
          type: 'candidate-pair',
          nominated: true,
          state: 'succeeded',
          localCandidateId: 'local',
          remoteCandidateId: 'remote',
          currentRoundTripTime: 0.0125,
        },
      ],
      ['local', { type: 'local-candidate', protocol: 'udp', candidateType: 'host' }],
      ['remote', { type: 'remote-candidate', protocol: 'udp', candidateType: 'relay' }],
      [
        'video',
        {
          type: 'inbound-rtp',
          kind: 'video',
          packetsReceived: 20,
          bytesReceived: 2000,
          packetsLost: 2,
          jitter: 0.003,
          nackCount: 1,
          pliCount: 2,
        },
      ],
      ['audio', { type: 'inbound-rtp', kind: 'audio' }],
    ]);
    flow.peers[0].getStats = async () => {
      calls++;
      return report;
    };
    let stats = await flow.transport.refreshDiagnostics();
    assert.equal(stats.dtlsState, 'connected');
    assert.equal(stats.candidatePair.roundTripTimeMs, 12.5);
    assert.equal(stats.candidatePair.remoteType, 'relay');
    assert.deepEqual(stats.inbound.video, { packets: 20, bytes: 2000, lost: 2, jitterMs: 3, nacks: 1, plis: 2 });
    assert.equal(stats.inbound.audio.packets, 0);
    assert.equal(await flow.transport.refreshDiagnostics(), stats);
    assert.equal(calls, 1);
    context.mock.timers.tick(1000);
    flow.peers[0].getStats = async () => {
      throw new Error('Fixture stats failure');
    };
    assert.equal(await flow.transport.refreshDiagnostics(), stats);
  });
}
test('WebRTC partial option refresh preserves existing credentials and accepts explicit field-test changes', async (context) => {
  let flow = setup(context);
  await flow.transport.update({ fieldTest: true });
  assert.equal(flow.transport.token, 'oauth-token');
  assert.equal(flow.transport.fieldTest, true);
  await flow.transport.update({ uuid: 'replacement', apiAccess: { oauth2: 'new-token' }, fieldTest: false });
  assert.equal(flow.transport.uuid, 'replacement');
  assert.equal(flow.transport.token, 'new-token');
  assert.equal(flow.transport.fieldTest, false);
  await flow.transport.update(null);
  assert.equal(flow.transport.token, 'new-token');
});

test('WebRTC talkback sends real RTP packets with sequential headers and a 48kHz sample clock', async (context) => {
  let flow = setup(context);
  await flow.transport.open();
  let sender = flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').sender;
  sender.ssrc = 1234;
  let packets = [];
  sender.sendRtp = (packet) => packets.push(packet);
  await flow.transport.sendAudio(Buffer.from([1, 2]));
  await flow.transport.sendAudio(Buffer.from([3, 4]));
  assert.equal(packets.length, 2);
  assert.equal(packets[0].readUInt16BE(2), 0);
  assert.equal(packets[1].readUInt16BE(2), 1);
  assert.equal(packets[0].readUInt32BE(8), 1234);
  assert.equal((packets[1].readUInt32BE(4) - packets[0].readUInt32BE(4)) >>> 0, 960);
  assert.deepEqual(packets[0].subarray(12), Buffer.from([1, 2]));
  await flow.transport.sendAudio(Buffer.from([0xf9, 1, 2]));
  await flow.transport.sendAudio(Buffer.from([0xf8, 1]));
  assert.equal((packets[3].readUInt32BE(4) - packets[2].readUInt32BE(4)) >>> 0, 1920);
  await flow.transport.sendAudio(Buffer.alloc(0));
  assert.equal(flow.calls('SendTalkback').at(-1).command, 'COMMAND_STOP');
});
test('WebRTC handles a rejected talkback packet and preserves the next RTP timestamp', async (context) => {
  let flow = setup(context);
  await flow.transport.open();
  let sender = flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').sender;
  sender.ssrc = 1234;
  let packets = [];
  let logs = [];
  flow.transport.log = { debug: (...args) => logs.push(format(...args)) };
  sender.sendRtp = async (packet) => {
    packets.push(packet);
    if (packets.length === 1) {
      throw new Error('fixture packet failure');
    }
  };

  await flow.transport.sendAudio(Buffer.from([0xf8, 1]));
  assert.equal(logs.some((line) => line.includes('talkback send failed') && line.includes('fixture packet failure')), true);
  await flow.transport.sendAudio(Buffer.from([0xf8, 2]));
  assert.equal(packets[1].readUInt16BE(2), 1);
  assert.equal((packets[1].readUInt32BE(4) - packets[0].readUInt32BE(4)) >>> 0, 960);
});

for (let failure of ['start', 'stop']) {
  test('WebRTC talkback ' + failure + ' rejection resets state for the next attempt', async (context) => {
    let attempts = 0;
    let flow = setup(context, { SendTalkback: () => ({ status: attempts++ === (failure === 'start' ? 0 : 1) ? 14 : 0 }) });
    await flow.transport.open();
    await flow.transport.sendAudio(Buffer.from([1]));
    await flow.transport.sendAudio(Buffer.alloc(0));
    await flow.transport.sendAudio(Buffer.from([2]));
    assert.ok(flow.calls('SendTalkback').filter((command) => command.command === 'COMMAND_START').length >= 2);
  });
}
for (let mode of ['success', 'sync failure', 'async failure']) {
  test('WebRTC startup PLI/FIR/REMB request and recovery: ' + mode, async (context) => {
    let flow = await videoFlow(context);
    let plis = [];
    let feedback = [];
    let transceiver = flow.peers[0].transceivers.find((entry) => entry.kind === 'video');
    transceiver.receiver = {
      rtcpSsrc: 99,
      sendRtcpPLI: (ssrc) => {
        plis.push(ssrc);
        if (mode === 'sync failure') {
          throw new Error('Fixture PLI failed');
        }
        return mode === 'async failure' ? Promise.reject(new Error('Fixture PLI rejected')) : Promise.resolve();
      },
      dtlsTransport: {
        sendRtcp: async (packets) => {
          feedback.push(packets);
        },
      },
    };
    flow.emit(Buffer.from([0x68, 1]));
    await setImmediate();
    assert.deepEqual(plis, [10]);
    assert.equal(feedback[0].length, 2);
    // Validate actual wire boundaries: a short FIR length also misaligns the following REMB.
    let fir = feedback[0][0].serialize();
    let remb = feedback[0][1].serialize();
    assert.equal(fir.length, 20);
    assert.equal(fir[0], 0x84);
    assert.equal(fir[1], 206);
    assert.equal((fir.readUInt16BE(2) + 1) * 4, fir.length);
    assert.equal(fir.readUInt32BE(4), 99);
    assert.equal(fir.readUInt32BE(8), 0);
    assert.equal(fir.readUInt32BE(12), 10);
    assert.equal(fir[16], flow.transport.stats.media.keyframeRequests & 0xff);
    assert.deepEqual(fir.subarray(17), Buffer.alloc(3));
    let compound = Buffer.concat([fir, remb]);
    let nextPacketOffset = (compound.readUInt16BE(2) + 1) * 4;
    assert.equal(compound[nextPacketOffset], 0x8f);
    assert.equal(compound[nextPacketOffset + 1], 206);
    assert.equal(nextPacketOffset + (compound.readUInt16BE(nextPacketOffset + 2) + 1) * 4, compound.length);
    context.mock.timers.tick(1500);
    await setImmediate();
    assert.equal(plis.length, 2);
    flow.keyframe(3000);
    let count = plis.length;
    context.mock.timers.tick(1500);
    assert.equal(plis.length, count, 'accepted IDR stops startup requests');
  });
}
test('WebRTC drops an oversized keyframe and recovers on the next normal IDR', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  let oversized = Buffer.alloc(5 * 1024 * 1024, 1);
  oversized[0] = 0x65;
  flow.emit(oversized, 3000);
  assert.equal(flow.media.length, 1);
  assert.equal(flow.transport.stats.media.videoDrops['oversized-keyframe'], 1);
  flow.keyframe(6000);
  assert.equal(flow.media.length, 2);
});

for (let consumers of [true, false]) {
  test('WebRTC playback stall reconnects only while consumers remain: ' + consumers, async (context) => {
    let flow = await videoFlow(context);
    flow.keyframe();
    context.mock.timers.tick(9000);
    flow.emit(Buffer.from([0x41, 2]), 3000);
    context.mock.timers.tick(6000);
    await setImmediate();
    assert.equal(flow.peers[0].closed, 0, 'valid playback refreshes the stall deadline');
    if (consumers === false) {
      flow.stopConsumers();
    }
    context.mock.timers.tick(10000);
    await setImmediate();
    assert.equal(flow.peers[0].closed, 1);
    context.mock.timers.tick(0);
    await setImmediate();
    assert.equal(flow.peers.length, consumers === true ? 2 : 1);
    assert.equal(flow.transport.stats.lifecycle.reconnectReasons.stall, 1);
  });
}
for (let resume of ['paused', 'continuous', 'caught up', 'muted']) {
  test('WebRTC microphone interruption with audio clock ' + resume, async (context) => {
    let flow = await videoFlow(context);
    let audio = { codec: { payloadType: 111 }, onReceiveRtp: event(), onReceiveRtcp: event() };
    flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(audio);
    let sequence = 0;
    let sendAudio = (ms) =>
      audio.onReceiveRtp.emit({
        header: { payloadType: 111, ssrc: 20, sequenceNumber: sequence++, timestamp: ms * 48 },
        payload: Buffer.from([0xf8, 0xff, 0xfe]),
      });
    flow.track.onReceiveRtcp.emit(senderReport(10, 0, 1000000));
    audio.onReceiveRtcp.emit(senderReport(20, 0, 1000000));
    flow.keyframe(0);
    sendAudio(0);

    // Video continues while the microphone is off. At 15s its RTP clock
    // either continued, paused, or catches up after a delayed packet.
    for (let second = 1; second <= 15; second++) {
      context.mock.timers.tick(1000);
      flow.emit(Buffer.from([0x41, 2]), second * 90000);
    }
    if (resume !== 'muted') {
      sendAudio(resume === 'continuous' ? 15000 : 20);
      for (let elapsed = 20; elapsed <= 200; elapsed += 20) {
        context.mock.timers.tick(20);
        flow.emit(Buffer.from([0x41, 2]), (15000 + elapsed) * 90);
        sendAudio((resume === 'paused' ? 20 : 15000) + elapsed);
      }
    }
    context.mock.timers.tick(160);
    assert.equal(flow.peers[0].closed, 0);
    let frames = flow.media.filter((item) => item.type === 'audio');
    if (resume === 'muted') {
      assert.equal(frames.length, 1);
    } else {
      assert.equal(frames.at(-1).timestamp, flow.media.filter((item) => item.type === 'video').at(-1).timestamp);
      assert.equal(frames.at(-1).timestamp - frames.at(-2).timestamp, 20);
    }
  });
}

test('WebRTC rejected stream extension closes the old peer and opens one replacement', async (context) => {
  let flow = setup(context, { extend: { status: 14 } });
  await flow.transport.open();
  flow.transport.setState(StreamTransport.STATE.READY);
  context.mock.timers.tick(30000);
  await setImmediate();
  assert.equal(flow.peers[0].closed, 1);
  context.mock.timers.tick(0);
  await setImmediate();
  assert.equal(flow.peers.length, 2);
  assert.equal(flow.calls('JoinStream').filter((call) => call.command === 'extend').length, 1);
  assert.equal(flow.transport.stats.lifecycle.reconnectReasons['extend-failed'], 1);
});
for (let keyFrame of [false, true]) {
  test(
    'WebRTC fragmented ' + (keyFrame === true ? 'IDR' : 'delta') + ' loss discards corrupt media and accepts a later IDR',
    async (context) => {
      let flow = await videoFlow(context);
      flow.keyframe();
      let nal = keyFrame === true ? 5 : 1;
      flow.emit(Buffer.from([0x7c, 0x80 | nal, 1]), 3000, false, { sequenceNumber: 1 });
      // The missing middle fragment must never become a partially decoded access unit.
      flow.emit(Buffer.from([0x7c, 0x40 | nal, 3]), 3000, true, { sequenceNumber: 3 });
      context.mock.timers.tick(1000);
      flow.emit(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 9])]), 6000, true, { sequenceNumber: 4 });
      assert.equal(flow.media.length, 2);
      assert.deepEqual(H264.getNALUnits(flow.media.at(-1).data).at(-1).data, Buffer.from([0x65, 9]));
      assert.equal(
        flow.media.every((frame) => frame.keyFrame === true),
        true,
      );
      assert.ok(Object.values(flow.transport.stats.media.videoDrops).reduce((sum, count) => sum + count, 0) > 0);
    },
  );
}

test('WebRTC fragmented IDR reconstructs complete bytes and reuses cached parameter sets', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false);
  flow.emit(Buffer.from([0x7c, 0x05, 2]), 3000, false);
  assert.equal(flow.media.length, 1);
  flow.emit(Buffer.from([0x7c, 0x45, 3]), 3000);
  assert.equal(flow.media.length, 2);
  assert.equal(flow.media[1].keyFrame, true);
  assert.deepEqual(flow.media[1].config.sps, flow.sps);
  assert.deepEqual(flow.media[1].config.pps, flow.pps);
  assert.deepEqual(
    H264.getNALUnits(flow.media[1].data).map((entry) => entry.data),
    [Buffer.from([0x65, 1, 2, 3])],
  );
});

test('WebRTC health suppresses unstable deltas and restores them after an accepted recovery IDR', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  let health = flow.transport.getMediaState('video');
  for (let index = 0; index < health.unstableBadThreshold; index++) {
    flow.transport.markMediaIssue('video', 'fixture-loss');
  }
  flow.emit(Buffer.from([0x41, 2]), 3000);
  assert.equal(flow.media.length, 1);
  flow.keyframe(6000);
  assert.equal(health.state, StreamTransport.MEDIA_STATE.RECOVERING);
  flow.emit(Buffer.from([0x41, 3]), 9000);
  assert.equal(flow.media.length, 3);
  assert.equal(health.suppressDeltas, false);
  assert.equal(flow.media.at(-1).keyFrame, false);
});
test('WebRTC preserves native ordered Opus payloads and source timing', async (context) => {
  let flow = setup(context);
  await flow.transport.open();
  let track = { codec: { payloadType: 111 }, onReceiveRtp: event() };
  flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(track);
  let payload = Buffer.from([0xf8, 0xff, 0xfe]);
  let send = (sequenceNumber, timestamp) =>
    track.onReceiveRtp.emit({
      header: { sequenceNumber, timestamp, payloadType: 111, ssrc: 7 },
      payload,
    });
  send(1, 0);
  context.mock.timers.tick(160);
  send(2, 960);
  context.mock.timers.tick(160);
  send(3, 1920);
  assert.equal(flow.transport.audio.codec, 'opus');
  assert.equal(flow.transport.audio.profile, undefined);
  assert.equal(flow.transport.audio.sampleRate, 48000);
  assert.equal(flow.transport.audio.channels, 2);
  assert.equal(flow.media.length, 2);
  for (let item of flow.media) {
    assert.equal(item.codec, 'opus');
    assert.deepEqual(Object.keys(item).sort(), ['bytes', 'codec', 'data', 'keyFrame', 'timestamp', 'type']);
    assert.deepEqual(item.data, payload);
  }
  assert.equal(flow.media[1].timestamp - flow.media[0].timestamp, 20);
});

// Close can finish before a pending signalling operation returns. Its continuation must stay stale.

test('WebRTC late remote-description completion cannot install timers on a replacement peer', async (context) => {
  let description = Promise.withResolvers();
  let attempts = 0;
  let flow = setup(
    context,
    { extend: { status: 0, data: [{ streamExtensionStatus: 'STATUS_STREAM_EXTENDED' }] } },
    {
      async setRemoteDescription(value) {
        this.remoteDescription = value;
        if (attempts++ === 0) {
          await description.promise;
        }
      },
    },
  );
  let opening = flow.transport.open();
  await setImmediate();
  await flow.transport.close();
  await flow.transport.open();
  flow.transport.setState(StreamTransport.STATE.READY);
  description.resolve();
  await opening;
  context.mock.timers.tick(30000);
  await setImmediate();
  assert.equal(flow.peers.length, 2);
  assert.equal(flow.calls('JoinStream').filter((call) => call.command === 'extend').length, 1);
  assert.equal(flow.peers[1].closed, 0);
});

for (let [label, response] of [
  ['status', { status: 14, data: answer.data }],
  ['privacy switch status', { status: 0, data: [{ ...answer.data[0], joinStreamStatus: 11 }] }],
  ['unknown join status', { status: 0, data: [{ ...answer.data[0], joinStreamStatus: 999 }] }],
  ['type', { status: 0, data: [{ ...answer.data[0], responseType: 'offer' }] }],
  ['stream ID', { status: 0, data: [{ responseType: 'answer', sdp: 'sdp' }] }],
  ['SDP', { status: 0, data: [{ responseType: 'answer', streamId: 'stream' }] }],
]) {
  test('WebRTC rejects an invalid answer ' + label + ' and permits the next open', async (context) => {
    let attempts = 0;
    let flow = setup(context, { offer: () => (attempts++ === 0 ? response : answer) });
    let logs = [];
    flow.transport.log = { debug: (...args) => logs.push(format(...args)) };
    await flow.transport.open();
    assert.equal(flow.transport.closed, true);
    assert.equal(flow.peers[0].closed, 1);
    assert.equal(flow.peers[0].remoteDescription, undefined);
    assert.equal(
      logs.some((line) => line.includes('answer-sdp')),
      false,
    );
    if (response.data[0]?.joinStreamStatus !== undefined) {
      assert.equal(
        logs.some((line) => line.includes('join status: ' + response.data[0].joinStreamStatus)),
        true,
      );
    }
    await flow.transport.open();
    assert.equal(flow.peers.length, 2);
    assert.deepEqual(flow.peers[1].remoteDescription, { type: 'answer', sdp: 'answer-sdp' });
  });
}

test('WebRTC accepts an explicit zero join status', async (context) => {
  let flow = setup(context, { offer: { status: 0, data: [{ ...answer.data[0], joinStreamStatus: 0 }] } });
  await flow.transport.open();
  assert.equal(flow.peers[0].closed, 0);
  assert.deepEqual(flow.peers[0].remoteDescription, { type: 'answer', sdp: 'answer-sdp' });
});

test('WebRTC ignores a delayed join rejection after a replacement opens', async (context) => {
  let pending = Promise.withResolvers();
  let attempts = 0;
  let flow = setup(context, { offer: () => (attempts++ === 0 ? pending.promise : answer) });
  let opening = flow.transport.open();
  await setImmediate();
  await flow.transport.close();
  await flow.transport.open();
  pending.resolve({ status: 0, data: [{ ...answer.data[0], joinStreamStatus: 11 }] });
  await opening;
  assert.equal(flow.peers.length, 2);
  assert.equal(flow.peers[0].remoteDescription, undefined);
  assert.equal(flow.peers[1].closed, 0);
  assert.deepEqual(flow.peers[1].remoteDescription, { type: 'answer', sdp: 'answer-sdp' });
});
test('WebRTC close while view intent is pending never joins the ended session', async (context) => {
  let intent = Promise.withResolvers();
  let flow = setup(context, { SendCameraViewIntent: () => intent.promise });
  let opening = flow.transport.open();
  await setImmediate();
  await flow.transport.close();
  intent.resolve({ status: 0 });
  await opening;
  assert.equal(flow.calls('JoinStream').length, 0);
  assert.equal(flow.transport.closed, true);
});
test('WebRTC concurrent closes send one talkback stop and one stream end', async (context) => {
  let ending = Promise.withResolvers();
  let flow = setup(context, { end: () => ending.promise });
  await flow.transport.open();
  await flow.transport.sendAudio(Buffer.from([1]));
  let closing = flow.transport.close();
  await setImmediate();
  await flow.transport.close();
  assert.equal(flow.calls('SendTalkback').filter((call) => call.command === 'COMMAND_STOP').length, 1);
  assert.equal(flow.calls('JoinStream').filter((call) => call.command === 'end').length, 1);
  assert.equal(flow.peers[0].closed, 0);
  ending.resolve({ status: 0 });
  await closing;
  assert.equal(flow.peers[0].closed, 1);
  assert.equal(flow.transport.closed, true);
});
for (let started of [false, true]) {
  test('WebRTC accepts a complete slow IDR; already streaming=' + started, async (context) => {
    let flow = await videoFlow(context);
    if (started === true) {
      flow.keyframe();
    } else {
      flow.emit(flow.stap([flow.sps, flow.pps]));
    }
    let before = flow.media.length;
    flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false);
    context.mock.timers.tick(started === true ? 2600 : 4100);
    flow.emit(Buffer.from([0x7c, 0x45, 2]), 3000);
    assert.equal(flow.media.length, before + 1);
    assert.equal(flow.media.at(-1).keyFrame, true);
    assert.equal(flow.transport.ready, true);
    assert.equal(flow.transport.stats.media.videoDrops['invalid-keyframe'], undefined);
    flow.keyframe(6000);
    assert.equal(flow.media.length, before + 2);
  });
}
for (let allowance of ['resolution', 'bitrate']) {
  test('WebRTC accepts a large valid IDR using the learned ' + allowance + ' allowance', async (context) => {
    let flow = await videoFlow(context);
    let sps = allowance === 'resolution' ? sequenceParameterSet({ widthMbs: 240, heightMbs: 135 }) : flow.sps;
    if (allowance === 'bitrate') {
      flow.transport.video.bitrate = 8000000;
    }
    let idr = Buffer.alloc(3 * 1024 * 1024, 1);
    idr[0] = 0x65;
    flow.emit(flow.stap([sps, flow.pps]));
    flow.emit(idr, 3000);
    assert.equal(flow.media.length, 1);
    assert.equal(flow.media[0].keyFrame, true);
    assert.equal(H264.getNALUnits(flow.media[0].data).at(-1).data.length, idr.length);
  });
}
test('WebRTC keeps only one PLI in flight and resumes retries after it settles', async (context) => {
  let flow = await videoFlow(context);
  let pending = Promise.withResolvers();
  let request = context.mock.fn(() => pending.promise);
  flow.peers[0].transceivers.find((entry) => entry.kind === 'video').receiver = { sendRtcpPLI: request };
  flow.emit(flow.pps);
  context.mock.timers.tick(4500);
  assert.equal(request.mock.callCount(), 1);
  pending.resolve();
  await setImmediate();
  context.mock.timers.tick(1500);
  assert.equal(request.mock.callCount(), 2);
  flow.keyframe(3000);
});
for (let mode of ['throw', 'reject']) {
  test('WebRTC FIR/REMB ' + mode + ' failure leaves keyframe recovery usable', async (context) => {
    let flow = await videoFlow(context);
    flow.peers[0].transceivers.find((entry) => entry.kind === 'video').receiver = {
      rtcpSsrc: 99,
      sendRtcpPLI: () => Promise.resolve(),
      dtlsTransport: {
        sendRtcp: () => {
          if (mode === 'throw') {
            throw new Error('Fixture RTCP failed');
          }
          return Promise.reject(new Error('Fixture RTCP rejected'));
        },
      },
    };
    flow.emit(flow.pps);
    await setImmediate();
    flow.keyframe(3000);
    assert.equal(flow.transport.ready, true);
    assert.equal(flow.media.length, 1);
  });
}

test('WebRTC ICE completion after the first keyframe preserves media readiness', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  for (let state of ['connected', 'completed', 'checking']) {
    flow.peers[0].iceConnectionState = state;
    flow.peers[0].iceConnectionStateChange.emit();
    assert.equal(flow.transport.ready, true, 'ICE ' + state + ' must not downgrade a decoding source');
  }
  flow.emit(Buffer.from([0x41, 9]), 3000);
  assert.equal(flow.media.length, 2);
});
for (let broken of ['interrupted IDR', 'empty FU payload']) {
  test('WebRTC safely recovers from ' + broken + ' within an apparently complete timestamp group', async (context) => {
    let flow = await videoFlow(context);
    flow.keyframe();
    flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false);
    if (broken === 'interrupted IDR') {
      flow.emit(Buffer.from([0x7c, 0x85, 2]), 3000, false);
    }
    flow.emit(broken === 'empty FU payload' ? Buffer.from([0x7c, 0x45]) : Buffer.from([0x7c, 0x45, 3]), 3000);
    assert.equal(flow.media.length, 1);
    flow.keyframe(6000);
    assert.equal(flow.media.length, 2);
    assert.equal(flow.media.at(-1).keyFrame, true);
  });
}
test('WebRTC source video timestamps advance monotonically across 32-bit RTP timestamp rollover', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0xfffff000);
  flow.emit(Buffer.from([0x41, 2]), 0x1000);
  assert.equal(flow.media.length, 2);
  assert.ok(Math.abs(flow.media[1].timestamp - flow.media[0].timestamp - 8192 / 90) < 1);
});

// A pending talkback start belongs to its original encoded-media session.
for (let deferredStop of [false, true]) {
  test('WebRTC late talkback start cannot affect a replacement peer; deferred stop=' + deferredStop, async (context) => {
    let pending = Promise.withResolvers();
    let starts = 0;
    let flow = setup(context, {
      SendTalkback: (request) => (request.command === 'COMMAND_START' && starts++ === 0 ? pending.promise : { status: 0 }),
    });
    await flow.transport.open();
    let oldSender = flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').sender;
    oldSender.sendRtp = context.mock.fn();
    let starting = flow.transport.sendAudio(Buffer.from([1]));
    if (deferredStop === true) {
      await flow.transport.sendAudio(Buffer.alloc(0));
    }
    await flow.transport.close();
    await flow.transport.open();
    let sender = flow.peers[1].transceivers.find((entry) => entry.kind === 'audio').sender;
    sender.sendRtp = context.mock.fn();
    pending.resolve({ status: 0 });
    await starting;
    assert.equal(oldSender.sendRtp.mock.callCount(), 0);
    assert.equal(sender.sendRtp.mock.callCount(), 0);
    await flow.transport.sendAudio(Buffer.from([2]));
    assert.equal(sender.sendRtp.mock.callCount(), 1);
    assert.equal(flow.calls('SendTalkback').filter((entry) => entry.command === 'COMMAND_START').length, 2);
  });
}

test('WebRTC bounds startup keyframe retries while an audio-only camera keeps the connection alive', async (context) => {
  let flow = await videoFlow(context);
  let requests = context.mock.fn(() => Promise.resolve());
  flow.peers[0].transceivers.find((entry) => entry.kind === 'video').receiver = { sendRtcpPLI: requests };
  flow.emit(flow.pps);
  let audio = { codec: { payloadType: 111 }, onReceiveRtp: event() };
  flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(audio);
  for (let index = 0; index < 8; index++) {
    audio.onReceiveRtp.emit({
      header: { sequenceNumber: index, timestamp: index * 960, payloadType: 111, ssrc: 7 },
      payload: Buffer.from([1]),
    });
    context.mock.timers.tick(1500);
    await setImmediate();
  }
  let count = requests.mock.callCount();
  assert.ok(count > 1 && count <= 9);
  // Node 22.13 mock intervals requeue after self-cancellation. Verify the native
  // cancellation at expiry without advancing the already-cancelled mock again.
  let cancelled = context.mock.method(timers, 'clearInterval');
  context.mock.timers.tick(1500);
  await setImmediate();
  assert.equal(requests.mock.callCount(), count, 'startup PLI retries stop after their bounded window');
  assert.equal(cancelled.mock.callCount(), 1, 'the startup retry interval is cancelled at expiry');
  assert.equal(flow.peers[0].closed, 0);
});
test('WebRTC RTP arriving from a retired video track cannot initialise the replacement source', async (context) => {
  let flow = await videoFlow(context);
  await flow.transport.close();
  await flow.transport.open();
  let current = { codec: { payloadType: 98 }, onReceiveRtp: event() };
  flow.peers[1].transceivers.find((entry) => entry.kind === 'video').onTrack.emit(current);
  flow.keyframe();
  assert.deepEqual(flow.media, []);
  assert.equal(flow.transport.ready, false);
  current.onReceiveRtp.emit(flow.packet(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 2])]), 3000));
  assert.equal(flow.media.length, 1);
  assert.equal(flow.transport.ready, true);
});
test('WebRTC a retired track event cannot reset decoder state on the replacement video track', async (context) => {
  let flow = await videoFlow(context);
  await flow.transport.close();
  await flow.transport.open();
  let current = { codec: { payloadType: 98 }, onReceiveRtp: event() };
  flow.peers[1].transceivers.find((entry) => entry.kind === 'video').onTrack.emit(current);
  current.onReceiveRtp.emit(flow.packet(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 2])])));
  flow.peers[0].transceivers.find((entry) => entry.kind === 'video').onTrack.emit({ codec: { payloadType: 98 }, onReceiveRtp: event() });
  current.onReceiveRtp.emit(flow.packet(Buffer.from([0x41, 3]), 3000));
  assert.equal(flow.media.length, 2);
  assert.equal(flow.media.at(-1).keyFrame, false);
});
test('WebRTC RTP from a retired audio track cannot enter the replacement audio pipeline', async (context) => {
  let flow = setup(context);
  await flow.transport.open();
  let old = { codec: { payloadType: 111 }, onReceiveRtp: event() };
  flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(old);
  await flow.transport.close();
  await flow.transport.open();
  let current = { codec: { payloadType: 111 }, onReceiveRtp: event() };
  flow.peers[1].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(current);
  let send = (track, sequence) =>
    track.onReceiveRtp.emit({
      header: { sequenceNumber: sequence, timestamp: sequence * 960, payloadType: 111, ssrc: 7 },
      payload: Buffer.from([sequence]),
    });
  send(old, 1);
  context.mock.timers.tick(160);
  send(old, 2);
  assert.deepEqual(flow.media, []);
  send(current, 3);
  context.mock.timers.tick(160);
  send(current, 4);
  assert.equal(flow.media.length, 1);
  assert.deepEqual(flow.media[0].data, Buffer.from([3]));
});

test('a retired WebRTC audio track event cannot discard the current reorder queue', async (context) => {
  let flow = setup(context);
  await flow.transport.open();
  let old = flow.peers[0];
  await flow.transport.close();
  await flow.transport.open();
  let current = { codec: { payloadType: 111 }, onReceiveRtp: event() };
  flow.peers[1].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(current);
  let send = (sequence) =>
    current.onReceiveRtp.emit({
      header: { sequenceNumber: sequence, timestamp: sequence * 960, payloadType: 111, ssrc: 7 },
      payload: Buffer.from([sequence]),
    });
  send(1);
  context.mock.timers.tick(160);
  old.transceivers.find((entry) => entry.kind === 'audio').onTrack.emit({ codec: { payloadType: 111 }, onReceiveRtp: event() });
  send(2);
  assert.equal(flow.media.length, 1);
  assert.deepEqual(flow.media[0].data, Buffer.from([1]));
});
for (let kind of ['audio', 'video']) {
  test('WebRTC ignores a track advertising an unsupported ' + kind + ' codec', async (context) => {
    let flow = setup(context);
    await flow.transport.open();
    let track = { codec: { payloadType: 120 }, onReceiveRtp: event() };
    flow.peers[0].transceivers.find((entry) => entry.kind === kind).onTrack.emit(track);
    for (let sequence = 0; sequence < 3; sequence++) {
      track.onReceiveRtp.emit({
        header: { sequenceNumber: sequence, timestamp: sequence * 3000, payloadType: 120, ssrc: 7, marker: true },
        payload: Buffer.from([0x65, 1]),
      });
      context.mock.timers.tick(160);
    }
    assert.deepEqual(flow.media, []);
    assert.equal(flow.transport.ready, false);
  });
}

test('WebRTC a retired extension failure cannot close its replacement peer', async (context) => {
  let pending = Promise.withResolvers();
  let flow = setup(context, { extend: () => pending.promise });
  await flow.transport.open();
  flow.transport.setState(StreamTransport.STATE.READY);
  context.mock.timers.tick(30000);
  await setImmediate();
  assert.equal(flow.calls('JoinStream').filter((entry) => entry.command === 'extend').length, 1);
  await flow.transport.close();
  await flow.transport.open();
  let replacement = flow.peers.at(-1);
  pending.resolve({ status: 14 });
  await setImmediate();
  assert.equal(replacement.closed, 0);
  assert.equal(flow.transport.closed, false);
});

for (let delay of [850, 950]) {
  test('WebRTC completes a delayed IDR while a later timestamp waits; delay=' + delay, async (context) => {
    let flow = await videoFlow(context);
    flow.keyframe(0);
    flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false, { sequenceNumber: 1 });
    context.mock.timers.tick(100);
    flow.emit(Buffer.from([0x41, 9]), 6000, true, { sequenceNumber: 3 });
    context.mock.timers.tick(delay - 100);
    // Completion is checked before expiry when the missing end is this arrival.
    flow.emit(Buffer.from([0x7c, 0x45, 2]), 3000, true, { sequenceNumber: 2 });
    assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], undefined);
    assert.equal(flow.media.filter((item) => item.keyFrame === true).length, 2);
  });
}

test('WebRTC keeps receiving a fragmented keyframe across the playback deadline', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false, { sequenceNumber: 1 });
  for (let sequence = 2; sequence <= 58; sequence++) {
    context.mock.timers.tick(44);
    flow.emit(Buffer.from([0x7c, 0x05, sequence]), 3000, false, { sequenceNumber: sequence });
  }
  flow.emit(Buffer.from([0x41, 9]), 6000, true, { sequenceNumber: 60 });
  context.mock.timers.tick(100);
  flow.emit(Buffer.from([0x7c, 0x45, 59]), 3000, true, { sequenceNumber: 59 });
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], undefined);
  assert.deepEqual(
    flow.media.map((frame) => frame.keyFrame),
    [true, true, false],
  );
});

test('WebRTC caps continuous incomplete keyframe assembly at four seconds', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false, { sequenceNumber: 1 });
  for (let sequence = 2; sequence <= 9; sequence++) {
    assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], undefined);
    context.mock.timers.tick(500);
    flow.emit(Buffer.from([0x7c, 0x05, sequence]), 3000, false, { sequenceNumber: sequence });
  }
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], 1);
});

test('WebRTC counts every skipped delta but logs only once per keyframe wait', async (context) => {
  let flow = await videoFlow(context);
  let logs = [];
  flow.transport.log = { debug: (...args) => logs.push(format(...args)) };
  for (let timestamp of [0, 12000]) {
    flow.keyframe(timestamp);
    flow.emit(Buffer.from([0x7c, 0x85, 1]), timestamp + 3000, false);
    context.mock.timers.tick(1000);
    flow.emit(Buffer.from([0x41, 2]), timestamp + 6000);
    flow.emit(Buffer.from([0x41, 3]), timestamp + 9000);
  }
  assert.equal(flow.transport.stats.media.videoDrops['pre-keyframe-delta'], 4);
  assert.equal(logs.filter((line) => line.startsWith('Dropping pre-keyframe')).length, 2);
});

test('WebRTC keyframe expiry logs recent fragment progress without changing the deadline', async (context) => {
  let flow = await videoFlow(context);
  let logs = [];
  flow.transport.log = { debug: (...args) => logs.push(format(...args)) };
  flow.keyframe(0);
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(2501);
  flow.emit(Buffer.from([0x7c, 0x05, 2]), 3000, false, { sequenceNumber: 2 });
  let drop = logs.find((line) => line.startsWith('Dropping incomplete jittered'));
  assert.match(drop, /ageMs="2501" idleMs="0" spanMs="2501" limitMs="2500" forced="false"/);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], 1);
});

test('WebRTC expiry logs retain the first group deadline when one drain expires multiple keyframes', async (context) => {
  let flow = await videoFlow(context);
  let logs = [];
  flow.transport.log = { debug: (...args) => logs.push(format(...args)) };
  flow.keyframe(0);
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false, { sequenceNumber: 1 });
  flow.emit(Buffer.from([0x7c, 0x85, 2]), 6000, false, { sequenceNumber: 2 });
  context.mock.timers.tick(2600);
  flow.emit(Buffer.from([0x7c, 0x05, 3]), 6000, false, { sequenceNumber: 3 });
  let drops = logs.filter((line) => line.startsWith('Dropping incomplete jittered'));
  assert.equal(drops.length, 1);
  assert.match(drops[0], /rtpTs="3000".*idleMs="2600" spanMs="0" limitMs="900" forced="false"/);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], 2);
});

test('WebRTC expires an incomplete blocking IDR and ignores its late end fragment', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(901);
  flow.emit(Buffer.from([0x41, 9]), 6000, true, { sequenceNumber: 3 });
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], 1);
  flow.emit(Buffer.from([0x7c, 0x45, 2]), 3000, true, { sequenceNumber: 2 });
  assert.equal(flow.media.filter((item) => item.keyFrame === true).length, 1);
  flow.keyframe(9000);
  assert.equal(flow.media.filter((item) => item.keyFrame === true).length, 2);
});

test('WebRTC assembles a large reversed fragment group across sequence rollover', async (context) => {
  let flow = await videoFlow(context);
  let fragments = 200;
  let start = 65450;
  flow.emit(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 1])]), 0, true, { sequenceNumber: start - 1 });
  let packets = Array.from({ length: fragments }, (_, index) =>
    flow.packet(
      Buffer.from([0x7c, index === 0 ? 0x85 : index === fragments - 1 ? 0x45 : 0x05, index & 255]),
      3000,
      index === fragments - 1,
      { sequenceNumber: (start + index) & 65535 },
    ),
  );
  for (let packet of packets.reverse()) {
    flow.track.onReceiveRtp.emit(packet);
    context.mock.timers.tick(1);
  }
  assert.equal(flow.media.length, 2);
  assert.deepEqual(
    H264.getNALUnits(flow.media[1].data).at(-1).data,
    Buffer.from([0x65, ...Array.from({ length: fragments }, (_, index) => index & 255)]),
  );
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], undefined);
});

test('WebRTC assembles multiple fragmented NALs into one timestamp group', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  for (let [index, payload] of [
    Buffer.from([0x7c, 0x85, 1]),
    Buffer.from([0x7c, 0x45, 2]),
    Buffer.from([0x7c, 0x85, 3]),
    Buffer.from([0x7c, 0x45, 4]),
  ].entries()) {
    flow.emit(payload, 3000, index === 3);
    assert.equal(flow.media.length, index === 3 ? 2 : 1);
  }
  assert.deepEqual(
    H264.getNALUnits(flow.media[1].data).map((nal) => nal.data),
    [Buffer.from([0x65, 1, 2]), Buffer.from([0x65, 3, 4])],
  );
});

for (let [label, suffix] of [
  ['orphan end', [Buffer.from([0x7c, 0x45, 3])]],
  ['interrupted fragment', [Buffer.from([0x7c, 0x85, 3]), Buffer.from([0x7c, 0x85, 4]), Buffer.from([0x7c, 0x45, 5])]],
  ['unfinished fragment', [Buffer.from([0x7c, 0x85, 3]), Buffer.from([0x65, 4])]],
  ['invalid fragment', [Buffer.from([0x7c, 0x85]), Buffer.from([0x7c, 0x45, 5])]],
  ['trailing STAP byte', [Buffer.from([0x78, 0, 2, 0x65, 3, 0xff])]],
  ['unsupported NAL', [Buffer.from([0x7d, 1])]],
]) {
  test('WebRTC rejects the whole group containing an ' + label + ' without contaminating its successor', async (context) => {
    let flow = await videoFlow(context);
    flow.transport.log = { debug: context.mock.fn() };
    flow.keyframe(0);
    // The first chain supplies aggregate FU start/end flags. Later malformed
    // NALs must still fail validation even though the group looks complete.
    flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false);
    flow.emit(Buffer.from([0x7c, 0x45, 2]), 3000, false);
    for (let [index, payload] of suffix.entries()) {
      flow.emit(payload, 3000, index === suffix.length - 1);
    }
    assert.equal(flow.media.length, 1);
    assert.ok(Object.values(flow.transport.stats.media.videoDrops).some((count) => count > 0));
    flow.keyframe(6000);
    assert.equal(flow.media.length, 2);
    assert.equal(flow.media[1].keyFrame, true);
    assert.deepEqual(flow.media[1].config.sps, flow.sps);
    assert.deepEqual(flow.media[1].config.pps, flow.pps);
    assert.deepEqual(H264.getNALUnits(flow.media[1].data).at(-1).data, Buffer.from([0x65, 1]));
  });
}

test('WebRTC discards a pre-keyframe delta without reparsing or emitting its NAL data', async (context) => {
  let flow = await videoFlow(context);
  flow.transport.log = { debug: context.mock.fn() };
  let parse = context.mock.method(H264, 'getNALUnits');
  flow.emit(Buffer.from([0x41, 1]), 3000);
  assert.equal(parse.mock.callCount(), 0);
  assert.equal(flow.media.length, 0);
  flow.keyframe(6000);
  assert.equal(flow.media.length, 1);
});

test('WebRTC retains the first ordered packet as its source-clock anchor after reordering', async (context) => {
  let flow = await videoFlow(context);
  flow.emit(flow.stap([flow.sps, flow.pps]), 0);
  flow.emit(Buffer.from([0x7c, 0x45, 2]), 3000, true, { sequenceNumber: 2 });
  context.mock.timers.tick(20);
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false, { sequenceNumber: 1 });
  assert.equal(flow.media.length, 1);
  assert.equal(flow.media[0].timestamp, 100020);
  flow.emit(Buffer.from([0x41, 3]), 6000, true, { sequenceNumber: 3 });
  assert.ok(Math.abs(flow.media[1].timestamp - flow.media[0].timestamp - 1000 / 30) < 0.001);
});

test('WebRTC delta delivery does not calculate a keyframe size limit or parse SPS again', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  let parse = context.mock.method(H264, 'getSPSInfo');
  flow.emit(Buffer.from([0x41, 1]), 3000);
  assert.equal(flow.media.length, 2);
  assert.equal(parse.mock.callCount(), 0);
});

test('WebRTC discards suppressed deltas without reparsing their NAL data', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  for (let index = 0; index < flow.transport.getMediaState('video').unstableBadThreshold; index++) {
    flow.transport.markMediaIssue('video', 'test-source-fault');
  }
  assert.equal(flow.transport.getMediaState('video').state, StreamTransport.MEDIA_STATE.UNSTABLE);
  let parse = context.mock.method(H264, 'getNALUnits');
  flow.emit(Buffer.from([0x41, 1]), 3000);
  assert.equal(flow.media.length, 1);
  assert.equal(parse.mock.callCount(), 0);
});

test('WebRTC releases a complete recovery IDR before close and ignores retired fragments', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false);
  flow.keyframe(6000);
  assert.equal(flow.media.length, 2);
  flow.stopConsumers();
  await flow.transport.close();
  assert.equal(flow.media.length, 2);
  assert.equal(flow.media[1].keyFrame, true);
  assert.deepEqual(flow.media[1].config.sps, flow.sps);
  assert.deepEqual(flow.media[1].config.pps, flow.pps);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], 1);
  flow.emit(Buffer.from([0x7c, 0x45, 2]), 3000);
  assert.equal(flow.media.length, 2);
});

test('WebRTC releases audio at its reorder deadline without another arrival and retains sequence order', async (context) => {
  let flow = setup(context);
  await flow.transport.open();
  let track = { codec: { payloadType: 111 }, onReceiveRtp: event() };
  flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(track);
  let emit = (sequence) =>
    track.onReceiveRtp.emit({
      header: { payloadType: 111, ssrc: 20, sequenceNumber: sequence, timestamp: sequence * 960 },
      payload: Buffer.from([0xf8, 0xff, sequence]),
    });
  emit(1);
  context.mock.timers.tick(10);
  emit(0);
  context.mock.timers.tick(139);
  assert.equal(flow.media.length, 0);
  context.mock.timers.tick(1);
  assert.equal(flow.media.length, 0, 'the earlier sequence still needs its reorder hold');
  context.mock.timers.tick(10);
  assert.deepEqual(
    flow.media.map((item) => item.data[2]),
    [0, 1],
  );
  assert.equal(flow.media[1].timestamp - flow.media[0].timestamp, 20);
  context.mock.timers.tick(300);
  assert.equal(flow.media.length, 2);
});

test('WebRTC audio deadline from a closed peer cannot release its replacement audio', async (context) => {
  let flow = setup(context);
  await flow.transport.open();
  let attach = () => {
    let track = { codec: { payloadType: 111 }, onReceiveRtp: event() };
    flow.peers
      .at(-1)
      .transceivers.find((entry) => entry.kind === 'audio')
      .onTrack.emit(track);
    return track;
  };
  let packet = { header: { payloadType: 111, ssrc: 20, sequenceNumber: 0, timestamp: 0 }, payload: Buffer.from([0xf8, 0xff, 0xfe]) };
  attach().onReceiveRtp.emit(packet);
  context.mock.timers.tick(25);
  await flow.transport.close();
  await flow.transport.open();
  attach().onReceiveRtp.emit(packet);
  context.mock.timers.tick(25);
  assert.equal(flow.media.length, 0);
  context.mock.timers.tick(125);
  assert.equal(flow.media.length, 1);
  await flow.transport.close();
  context.mock.timers.tick(300);
  assert.equal(flow.media.length, 1);
});

test('WebRTC startup connect timing excludes ICE checking and records actual connection', async (context) => {
  let flow = setup(context);
  await flow.transport.open();
  let peer = flow.peers[0];
  peer.iceConnectionState = 'checking';
  peer.iceConnectionStateChange.emit();
  assert.equal(flow.transport.connected, false);
  assert.equal(flow.transport.stats.lifecycle.connectedAt, undefined);
  context.mock.timers.tick(200);
  peer.iceConnectionState = 'connected';
  peer.iceConnectionStateChange.emit();
  assert.equal(flow.transport.connected, true);
  assert.equal(flow.transport.stats.lifecycle.connectedAt, Date.now());
});

// Independent sender RTP origins are related only by their NTP reports, never
// by equality of RTP integers or by when the tracks' packets happened to arrive.
function senderReport(ssrc, rtpTimestamp, milliseconds) {
  return { type: 200, ssrc, senderInfo: { rtpTimestamp, ntpTimestamp: (BigInt(milliseconds) << 32n) / 1000n } };
}

for (let [earlyReports, offset, videoOrigin = 0, audioOrigin = 456000, startupDelay = 500] of [
  [true, 0],
  [false, 0],
  [true, 40],
  [false, 40],
  [true, -40],
  [false, -40],
  [true, 40, 0xfffff000, 0xfffffff0],
  [false, -40, 0xfffff000, 0xfffffff0],
  [true, 40, 0, 456000, 8000],
  [false, 40, 0, 456000, 8000],
]) {
  test(
    'WebRTC pairs sender clocks without rewinding media; early=' +
      earlyReports +
      ' offset=' +
      offset +
      ' delay=' +
      startupDelay +
      ' origins=' +
      videoOrigin +
      '/' +
      audioOrigin,
    async (context) => {
      let flow = await videoFlow(context);
      flow.transport.ffmpegDebug = true;
      let clockLogs = [];
      flow.transport.log = { debug: (...args) => clockLogs.push(args) };
      let audio = { ssrc: 20, codec: { payloadType: 111 }, onReceiveRtp: event(), onReceiveRtcp: event() };
      flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(audio);
      let sendAudio = (sequenceNumber, timestamp) =>
        audio.onReceiveRtp.emit({
          header: { sequenceNumber, timestamp, payloadType: 111, ssrc: 20 },
          payload: Buffer.from([0xf8, 0xff, 0xfe]),
        });
      let report = () => {
        // The reports refer to different instants: video RTP 9000 is 100 ms
        // after the video origin. Audio starts at the independently reported NTP offset.
        flow.track.onReceiveRtcp.emit(senderReport(10, (videoOrigin + 9000) >>> 0, 1000100));
        audio.onReceiveRtcp.emit({ type: 201 });
        audio.onReceiveRtcp.emit({ type: 200, ssrc: 20, senderInfo: { rtpTimestamp: audioOrigin, ntpTimestamp: NaN } });
        audio.onReceiveRtcp.emit(senderReport(99, audioOrigin, 9000000));
        audio.onReceiveRtcp.emit(senderReport(20, audioOrigin, 1000000 + offset));
      };
      if (earlyReports === true) {
        report();
      }
      sendAudio(0, audioOrigin);
      context.mock.timers.tick(startupDelay);
      flow.keyframe(videoOrigin);
      let firstAudio = flow.media.find((item) => item.type === 'audio').timestamp;
      let firstVideo = flow.media.find((item) => item.type === 'video').timestamp;
      if (earlyReports === true) {
        assert.ok(Math.abs(firstAudio - firstVideo - offset) < 0.000001);
      }
      if (earlyReports === false) {
        report();
      }
      context.mock.timers.tick(100);
      sendAudio(1, (audioOrigin + 4800) >>> 0);
      flow.emit(Buffer.from([0x41, 2]), (videoOrigin + 9000) >>> 0);
      context.mock.timers.tick(160);
      let videos = flow.media.filter((item) => item.type === 'video');
      let audios = flow.media.filter((item) => item.type === 'audio');
      assert.equal(videos.length, 2);
      assert.equal(audios.length, 2);
      assert.ok(Math.abs(audios[1].timestamp - videos[1].timestamp - offset) < 0.000001);
      assert.ok(videos[1].timestamp > firstVideo);
      assert.ok(audios[1].timestamp > firstAudio);
      // Once established, newer reports do not independently step either clock.
      audio.onReceiveRtcp.emit(senderReport(20, (audioOrigin + 4800) >>> 0, 9990000));
      sendAudio(2, (audioOrigin + 5760) >>> 0);
      context.mock.timers.tick(160);
      assert.ok(Math.abs(flow.media.filter((item) => item.type === 'audio')[2].timestamp - audios[1].timestamp - 20) < 0.000001);
      let snapshots = clockLogs.filter(([message]) => message.startsWith('WebRTC source clock synchronisation'));
      assert.equal(snapshots.length, 1, 'clock diagnostics must be bounded to one snapshot per synchronisation');
      let timing = snapshots[0][2];
      assert.equal(timing[0].reportNtp, senderReport(10, 0, 1000100).senderInfo.ntpTimestamp.toString());
      assert.equal(timing[1].reportNtp, senderReport(20, 0, 1000000 + offset).senderInfo.ntpTimestamp.toString());
      assert.deepEqual(
        timing.map((track) => track.clockRate),
        [90000, 48000],
      );
      assert.equal(
        timing.every((track) => Number.isFinite(track.mappedTimeMs)),
        true,
      );
      assert.equal(JSON.stringify(timing).includes('oauth-token'), false);
    },
  );
}

// An unusable first report pair must not poison media or prevent a later valid pair.
for (let earlyReports of [false, true]) {
  for (let offset of [-3506000, 3506000]) {
    test(
      'WebRTC rejects excessive clock corrections and retries later reports; early=' + earlyReports + ' offset=' + offset,
      async (context) => {
        let flow = await videoFlow(context);
        flow.transport.ffmpegDebug = earlyReports;
        let logs = [];
        flow.transport.log = { debug: (...args) => logs.push(format(...args)) };
        let audio = { ssrc: 20, codec: { payloadType: 111 }, onReceiveRtp: event(), onReceiveRtcp: event() };
        flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(audio);
        let sendAudio = (sequence, timestamp) =>
          audio.onReceiveRtp.emit({
            header: { sequenceNumber: sequence, timestamp, payloadType: 111, ssrc: 20 },
            payload: Buffer.from([0xf8, 0xff, 0xfe]),
          });
        let report = (difference) => {
          flow.track.onReceiveRtcp.emit(senderReport(10, 90000, 5000000));
          audio.onReceiveRtcp.emit(senderReport(20, 48000, 5000000 + difference));
        };
        if (earlyReports === true) {
          report(offset);
        }
        sendAudio(0, 48000);
        flow.keyframe(90000);
        context.mock.timers.tick(160);
        if (earlyReports === false) {
          report(offset);
        }
        report(offset);
        report(offset);
        sendAudio(1, 48960);
        flow.emit(Buffer.from([0x41, 2]), 91800);
        context.mock.timers.tick(160);
        let video = flow.media.filter((item) => item.type === 'video');
        let sound = flow.media.filter((item) => item.type === 'audio');
        assert.equal(video.length, 2);
        assert.equal(sound.length, 2);
        assert.ok(
          Math.abs(video[1].timestamp - sound[1].timestamp) < 1,
          'rejected reports must preserve the arrival-based A/V relationship',
        );
        assert.ok(Math.abs(video[1].timestamp - video[0].timestamp - 20) < 0.001);
        assert.ok(Math.abs(sound[1].timestamp - sound[0].timestamp - 20) < 0.001);
        assert.equal(logs.filter((line) => line.startsWith('Ignoring implausible WebRTC')).length, 1);
        report(0);
        assert.equal(
          logs.filter((line) => line.startsWith('WebRTC source clock synchronisation')).length,
          earlyReports === true ? 2 : 0,
          'only video diagnostics log clock mappings',
        );
        sendAudio(2, 49920);
        flow.emit(Buffer.from([0x41, 3]), 93600);
        context.mock.timers.tick(160);
        video = flow.media.filter((item) => item.type === 'video');
        sound = flow.media.filter((item) => item.type === 'audio');
        assert.ok(Math.abs(video[2].timestamp - sound[2].timestamp) < 1);
      },
    );
  }
}

test('WebRTC ignores wrong-sender reports and retired track timing callbacks', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  let transceiver = flow.peers[0].transceivers.find((entry) => entry.kind === 'video');
  let replacement = { codec: { payloadType: 98 }, onReceiveRtp: event(), onReceiveRtcp: event() };
  transceiver.onTrack.emit(replacement);
  flow.track.onReceiveRtcp.emit(senderReport(10, 0, 1000000));
  flow.keyframe(3000);
  assert.equal(flow.media.length, 1);
  replacement.onReceiveRtcp.emit(senderReport(99, 0, 1000000));
  replacement.onReceiveRtp.emit(flow.packet(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 1])]), 6000));
  assert.equal(flow.media.length, 2);
});

test('WebRTC retains fractional RTP intervals and discards duplicate audio sequence numbers', async (context) => {
  let flow = setup(context);
  await flow.transport.open();
  let track = { codec: { payloadType: 111 }, onReceiveRtp: event(), onReceiveRtcp: event() };
  flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(track);
  let send = (sequenceNumber, timestamp) =>
    track.onReceiveRtp.emit({
      header: { sequenceNumber, timestamp, payloadType: 111, ssrc: 20 },
      payload: Buffer.from([0xf8, 0xff, 0xfe]),
    });
  send(0, 0xffffffff);
  context.mock.timers.tick(160);
  send(0, 0xffffffff);
  send(1, 0);
  context.mock.timers.tick(160);
  assert.equal(flow.media.length, 2);
  assert.ok(Math.abs(flow.media[1].timestamp - flow.media[0].timestamp - 1000 / 48000) < 0.000001);
});

test('WebRTC reuses learned dimensions for later keyframe size checks', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  assert.equal(flow.transport.video.width, 640);
  let parse = context.mock.method(H264, 'getSPSInfo');
  flow.keyframe(3000);
  assert.equal(flow.media.length, 2);
  assert.equal(parse.mock.callCount(), 0);
});

test('WebRTC keeps an IDR progressing beyond the blocking inactivity deadline', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(100);
  flow.emit(Buffer.from([0x41, 9]), 6000, true, { sequenceNumber: 4 });
  context.mock.timers.tick(850);
  flow.emit(Buffer.from([0x7c, 0x05, 2]), 3000, false, { sequenceNumber: 2 });
  context.mock.timers.tick(20);
  flow.emit(Buffer.from([0x7c, 0x45, 3]), 3000, true, { sequenceNumber: 3 });
  assert.equal(flow.media.filter((frame) => frame.keyFrame === true).length, 2);
});

test('WebRTC immediately releases a newer complete IDR past an incomplete older IDR', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(100);
  flow.emit(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 9])]), 6000, true, { sequenceNumber: 3 });
  assert.equal(flow.media.filter((frame) => frame.keyFrame === true).length, 2);
});

test('WebRTC suppresses deltas immediately after losing an established keyframe', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(1000);
  flow.emit(Buffer.from([0x41, 9]), 6000, true, { sequenceNumber: 3 });
  assert.equal(
    flow.media.some((frame) => frame.keyFrame !== true),
    false,
  );
  flow.emit(Buffer.from([0x65, 9]), 9000, true, { sequenceNumber: 4 });
  flow.emit(Buffer.from([0x41, 10]), 12000, true, { sequenceNumber: 5 });
  assert.deepEqual(
    flow.media.map((frame) => frame.keyFrame),
    [true, true, false],
  );
});

test('WebRTC retains every ordered Opus packet through a source arrival pause', async (context) => {
  let flow = setup(context);
  await flow.transport.open();
  let track = { codec: { payloadType: 111 }, onReceiveRtp: event() };
  flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(track);
  let emit = (sequence) =>
    track.onReceiveRtp.emit({
      header: { payloadType: 111, ssrc: 20, sequenceNumber: sequence, timestamp: sequence * 960 },
      payload: Buffer.from([0xf8, 0xff, 0xfe]),
    });
  emit(0);
  context.mock.timers.tick(400);
  for (let sequence = 1; sequence <= 8; sequence++) {
    emit(sequence);
  }
  context.mock.timers.tick(150);
  assert.equal(flow.media.length, 9);
  assert.equal(flow.media.at(-1).timestamp - flow.media[0].timestamp, 160);
});

test('WebRTC recovers six delayed Opus packets without creating a source-clock gap', async (context) => {
  let flow = setup(context);
  await flow.transport.open();
  let track = { codec: { payloadType: 111 }, onReceiveRtp: event() };
  flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(track);
  let emit = (sequence) =>
    track.onReceiveRtp.emit({
      header: { payloadType: 111, ssrc: 20, sequenceNumber: sequence, timestamp: sequence * 960 },
      payload: Buffer.from([0xf8, 0xff, 0xfe]),
    });
  emit(0);
  context.mock.timers.tick(60);
  emit(7);
  context.mock.timers.tick(60);
  for (let sequence = 1; sequence <= 6; sequence++) {
    emit(sequence);
  }
  emit(8);
  context.mock.timers.tick(150);
  assert.equal(flow.media.length, 9);
  for (let index = 1; index < flow.media.length; index++) {
    assert.equal(flow.media[index].timestamp - flow.media[index - 1].timestamp, 20);
  }
});

for (let invalid of ['malformed-stap', 'interrupted-fu', 'missing-nal', 'oversized']) {
  test('WebRTC does not promote an invalid newer IDR: ' + invalid, async (context) => {
    let flow = await videoFlow(context);
    flow.keyframe(0);
    flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false, { sequenceNumber: 1 });
    context.mock.timers.tick(100);
    if (invalid === 'malformed-stap') {
      flow.emit(Buffer.from([0x78, 0, 2, 0x65, 1, 0xff]), 6000, true, { sequenceNumber: 3 });
    } else if (invalid === 'missing-nal') {
      flow.emit(Buffer.from([0x65, 1]), 6000, false, { sequenceNumber: 3 });
      flow.emit(Buffer.from([0x41, 2]), 6000, true, { sequenceNumber: 5 });
    } else if (invalid === 'interrupted-fu') {
      flow.emit(Buffer.from([0x7c, 0x85, 1]), 6000, false, { sequenceNumber: 3 });
      flow.emit(Buffer.from([0x7c, 0x85, 2]), 6000, false, { sequenceNumber: 4 });
      flow.emit(Buffer.from([0x7c, 0x45, 3]), 6000, true, { sequenceNumber: 5 });
    } else {
      let payload = Buffer.alloc(4 * 1024 * 1024 + 1);
      payload[0] = 0x65;
      flow.emit(payload, 6000, true, { sequenceNumber: 3 });
    }
    assert.equal(flow.media.length, 1);
    assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], undefined);
    flow.emit(Buffer.from([0x7c, 0x45, 2]), 3000, true, { sequenceNumber: 2 });
    assert.ok(flow.media.length >= 2, 'the older IDR must remain recoverable');
    assert.equal(flow.media[1].keyFrame, true);
    assert.deepEqual(H264.getNALUnits(flow.media[1].data).at(-1).data, Buffer.from([0x65, 1, 2]));
  });
}

test('WebRTC recovery IDR can cross both RTP timestamp and sequence rollover', async (context) => {
  let flow = await videoFlow(context);
  flow.emit(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 1])]), 0xffffe000, true, { sequenceNumber: 65533 });
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 0xfffff000, false, { sequenceNumber: 65534 });
  flow.emit(Buffer.from([0x65, 2]), 3000, true, { sequenceNumber: 0 });
  assert.equal(flow.media.length, 2);
  assert.equal(flow.media[1].keyFrame, true);
  assert.ok(flow.media[1].timestamp > flow.media[0].timestamp);
});

test('WebRTC duplicate fragments do not extend the blocking inactivity deadline', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(800);
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(101);
  flow.emit(Buffer.from([0x41, 2]), 6000, true, { sequenceNumber: 3 });
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], 1);
  assert.equal(flow.media.length, 1);
});

test('WebRTC retains a validated recovery IDR across bounded video drains', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  for (let index = 1; index <= 10; index++) {
    flow.emit(Buffer.from([0x7c, 0x85, 1]), index * 3000, false, { sequenceNumber: index });
  }
  flow.emit(Buffer.from([0x65, 9]), 33000, true, { sequenceNumber: 11 });
  assert.equal(flow.media.length, 1, 'the first drain must retain its eight-group work bound');
  flow.emit(Buffer.from([0x41, 10]), 36000, true, { sequenceNumber: 12 });
  assert.deepEqual(
    flow.media.map((frame) => frame.keyFrame),
    [true, true, false],
  );
});

test('WebRTC ignores a video group removed by the packet bound during insertion', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  for (let index = 1; index <= 4097; index++) {
    flow.emit(Buffer.from([0x7c, index === 1 ? 0x85 : 0x05, 1]), 3000, false, { sequenceNumber: index });
  }
  assert.equal(flow.media.length, 1);
  flow.emit(Buffer.from([0x65, 9]), 6000, true, { sequenceNumber: 4098 });
  assert.equal(flow.media.length, 2);
});

test('WebRTC validates startup recovery size using the candidate SPS', async (context) => {
  let flow = await videoFlow(context);
  flow.emit(Buffer.from([0x7c, 0x85, 1]), 0, false, { sequenceNumber: 0 });
  let sps = sequenceParameterSet({ widthMbs: 240, heightMbs: 135 });
  flow.emit(flow.stap([sps, flow.pps]), 3000, false, { sequenceNumber: 2 });
  let payload = Buffer.alloc(3 * 1024 * 1024);
  payload[0] = 0x65;
  flow.emit(payload, 3000, true, { sequenceNumber: 3 });
  assert.equal(flow.media.length, 1);
  assert.equal(flow.media[0].keyFrame, true);
  assert.equal(flow.transport.video.width, 3840);
});

test('WebRTC revalidates a waiting recovery IDR when more packets change its completeness', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  for (let index = 1; index <= 10; index++) {
    flow.emit(Buffer.from([0x7c, 0x85, 1]), index * 3000, false, { sequenceNumber: index });
  }
  flow.emit(Buffer.from([0x7c, 0x85, 9]), 33000, false, { sequenceNumber: 11 });
  flow.emit(Buffer.from([0x7c, 0x45, 9]), 33000, true, { sequenceNumber: 12 });
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], 8);
  flow.emit(Buffer.from([0x41, 10]), 33000, true, { sequenceNumber: 14 });
  assert.equal(
    flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'],
    8,
    'a now-incomplete candidate cannot retire more frames',
  );
  flow.emit(Buffer.from([0x41, 11]), 33000, false, { sequenceNumber: 13 });
  assert.deepEqual(
    flow.media.map((frame) => frame.keyFrame),
    [true, true],
  );
  assert.equal(H264.getNALUnits(flow.media[1].data).length, 3);
});

test('WebRTC uses supplied Google and PHX IDs throughout stream signalling', async (t) => {
  let id = 'ba370022-d5a3-4839-943c-45dd4b5377aa';
  let flow = setup(t, {
    extend: { status: 0, data: [{ streamExtensionStatus: 'STATUS_STREAM_EXTENDED' }] },
    cameraIds: { googleDeviceId: id, streamingDeviceId: 'DEVICE_CAMERA' },
  });
  await flow.transport.open();
  assert.equal(flow.calls('GetHomeGraph').length, 0);
  assert.equal(flow.calls('SendCameraViewIntent')[0].request.googleDeviceId.value, id);
  assert.equal(flow.calls('JoinStream')[0].deviceId, 'DEVICE_CAMERA');
  flow.transport.setState(StreamTransport.STATE.READY);
  t.mock.timers.tick(30000);
  await setImmediate();
  flow.stopConsumers();
  await flow.transport.close();
  assert.equal(
    flow.calls('JoinStream').every((call) => call.deviceId === 'DEVICE_CAMERA'),
    true,
  );
  assert.equal(
    flow.calls('JoinStream').some((call) => call.command === 'extend'),
    true,
  );
  assert.equal(
    flow.calls('JoinStream').some((call) => call.command === 'end'),
    true,
  );
});

test('WebRTC does not send a Google UUID as a PHX ID when mapping is incomplete', async (t) => {
  let flow = setup(t, { cameraIds: { googleDeviceId: 'google-camera' } });
  await flow.transport.open();
  assert.equal(flow.calls('JoinStream').length, 0);
  assert.equal(flow.peers.length, 0);
  assert.equal(flow.transport.closed, true);
});

test('viewers sharing a ready WebRTC session reuse rate-limited keyframe feedback', async (context) => {
  let flow = await videoFlow(context);
  let transceiver = flow.peers[0].transceivers.find((entry) => entry.kind === 'video');
  let pli = context.mock.fn();
  transceiver.receiver = { sendRtcpPLI: pli };
  flow.transport.requestKeyframe();
  assert.equal(pli.mock.callCount(), 0);
  flow.keyframe();
  await setImmediate();
  assert.equal(flow.transport.ready, true);
  context.mock.timers.tick(1500);
  pli.mock.resetCalls();
  flow.transport.requestKeyframe();
  flow.transport.requestKeyframe();
  assert.deepEqual(
    pli.mock.calls.map((call) => call.arguments),
    [[10]],
  );
  context.mock.timers.tick(1500);
  flow.transport.requestKeyframe();
  assert.equal(pli.mock.callCount(), 2);
});

for (let action of ['resume', 'release', 'close', 'reject']) {
  test('WebRTC speaker handover during a pending STOP handles ' + action, async (t) => {
    let pending = Promise.withResolvers();
    let flow = setup(t, { SendTalkback: (request) => request.command === 'COMMAND_STOP' ? pending.promise : { status: 0 } });
    await flow.transport.open();
    let sender = flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').sender;
    sender.ssrc = 1234;
    let packets = [];
    sender.sendRtp = (data) => packets.push(data.at(-1));
    await flow.transport.sendAudio(Buffer.from([0xf8, 1]));
    let stopping = flow.transport.sendAudio(Buffer.alloc(0));
    await flow.transport.sendAudio(Buffer.from([0xf8, 2]));
    await flow.transport.sendAudio(Buffer.from([0xf8, 3]));
    assert.deepEqual(packets, [1]);
    if (action === 'release') {
      await flow.transport.sendAudio(Buffer.alloc(0));
    }
    let closing = action === 'close' ? flow.transport.close() : undefined;
    if (action === 'reject') {
      pending.reject(new Error('fixture'));
    } else {
      pending.resolve({ status: 0 });
    }
    await Promise.all([stopping, closing]);
    let resume = action === 'resume' || action === 'reject';
    assert.deepEqual(packets, resume === true ? [1, 3] : [1]);
    assert.deepEqual(
      flow.calls('SendTalkback').map((request) => request.command),
      resume === true ? ['COMMAND_START', 'COMMAND_STOP', 'COMMAND_START'] : ['COMMAND_START', 'COMMAND_STOP'],
    );
  });
}

test('WebRTC defers a replacement speaker through both pending START and STOP', async (t) => {
  let start = Promise.withResolvers();
  let stop = Promise.withResolvers();
  let flow = setup(t, { SendTalkback: (request) => request.command === 'COMMAND_START' ? start.promise : stop.promise });
  await flow.transport.open();
  let sender = flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').sender;
  sender.ssrc = 1234;
  let packets = [];
  sender.sendRtp = (data) => packets.push(data.at(-1));
  let first = flow.transport.sendAudio(Buffer.from([0xf8, 1]));
  await flow.transport.sendAudio(Buffer.alloc(0));
  await flow.transport.sendAudio(Buffer.from([0xf8, 2]));
  start.resolve({ status: 0 });
  await setImmediate();
  assert.deepEqual(packets, []);
  stop.resolve({ status: 0 });
  await first;
  assert.deepEqual(packets, [2]);
  assert.deepEqual(flow.calls('SendTalkback').map((call) => call.command), ['COMMAND_START', 'COMMAND_STOP', 'COMMAND_START']);
});
