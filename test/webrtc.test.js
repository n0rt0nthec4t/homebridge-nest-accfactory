// Exercise WebRTC signalling and lifecycle without network access; native audio remains compressed.
import assert from 'node:assert/strict';
import { importSource } from './helpers/import-source.js';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { URL } from 'node:url';
import test from 'node:test';
import { format } from 'node:util';
import { Event, RTCPeerConnection, RtcpPacketConverter, SessionDescription } from 'werift';
import GrpcTransport from '../src/api/grpctransport.js';
import StreamTransport from '../src/camera/streamtransport.js';
import H264 from '../src/camera/h264.js';
import H265 from '../src/camera/h265.js';
import { sequenceParameterSet } from './helpers/h264-fixtures.js';

// Replace external boundaries, keeping the real WebRTC and shared transport implementations.
let peerModule =
  'data:text/javascript,' +
  encodeURIComponent(
    'export { GenericNack, RtcpTransportLayerFeedback, RtpHeader, RtpPacket, ' +
      'RtcpPayloadSpecificFeedback, ReceiverEstimatedMaxBitrate, RTCRtpCodecParameters } from ' +
      JSON.stringify(import.meta.resolve('werift')) +
      ';' +
      'export const runtime = {}; ' +
      'export class RTCPeerConnection { constructor(options) { return runtime.create(options); } } ' +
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
  'node:timers': timerModule,
};
let location = new URL('../src/camera/webrtc.js', import.meta.url);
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
      onDataChannel: event(),
      createDataChannel() {},
      addTransceiver(kind) {
        let transceiver = { kind, codecs: options.codecs[kind], onTrack: event(), sender: { sendRtp() {} } };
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
    allowHEVC: responses.allowHEVC === true,
    apiAccess: { oauth2: 'oauth-token', accountUUID: 'account' },
    cameraIds: responses.cameraIds ?? { googleDeviceId: 'google-camera', streamingDeviceId: 'camera' },
    consumer: {
      active: () => active,
      reconnect: t.mock.fn(),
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

test('Streamer recovers WebRTC after ICE loss, rejected offers, a silent peer and a failed negotiation', async (t) => {
  let file = new URL('../src/camera/streamer.js', import.meta.url);
  let code = (await readFile(file, 'utf8')).replace('from \'node:timers\'', 'from ' + JSON.stringify(timerModule));
  let { default: Streamer } = await importSource(file, code);
  let offers = 0;
  let flow = setup(t, {
    offer: () => {
      offers++;
      if (offers === 2) {
        return { status: 14 };
      }
      if (offers === 4) {
        throw new Error('Fixture signalling failure');
      }
      return answer;
    },
  });
  let streamer = new Streamer('front', { online: true, streaming_enabled: true }, { transport: flow.transport });
  t.after(() => streamer.stopEverything());
  let tick = async (ms) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  await streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  let failIce = () => {
    let peer = flow.peers.at(-1);
    peer.iceConnectionState = 'failed';
    peer.iceConnectionStateChange.emit();
  };
  failIce();
  await setImmediate();
  await tick(0);
  assert.equal(offers, 2);
  assert.equal(flow.transport.closed, true);
  await tick(999);
  assert.equal(offers, 2);
  await tick(1);
  assert.equal(offers, 3);
  await tick(20000);
  assert.equal(flow.transport.stats.lifecycle.reconnectReasons['startup-stall'], 1);
  await tick(2000);
  assert.equal(offers, 4);
  assert.equal(flow.transport.closed, true);
  await tick(4000);
  assert.equal(offers, 5);
  assert.deepEqual(flow.peers.map((peer) => peer.closed), [1, 1, 1, 1, 0]);

  let track = { ssrc: 10, codec: { payloadType: 98 }, onReceiveRtp: event(), onReceiveRtcp: event() };
  flow.peers.at(-1).transceivers.find((entry) => entry.kind === 'video').onTrack.emit(track);
  let sps = sequenceParameterSet({ widthMbs: 40, heightMbs: 23, crop: [0, 0, 0, 4] });
  track.onReceiveRtp.emit({
    header: { payloadType: 98, ssrc: 10, sequenceNumber: 0, timestamp: 0, marker: true },
    payload: Buffer.concat([Buffer.from([0x78, 0, sps.length]), sps, Buffer.from([0, 2, 0x68, 1, 0, 2, 0x65, 0x81])]),
  });
  assert.equal(flow.transport.ready, true);
  assert.equal(streamer.isBuffering(), true);
  failIce();
  await setImmediate();
  await tick(0);
  assert.equal(offers, 6, 'a valid keyframe resets the retry delay');
  failIce();
  await setImmediate();
  await streamer.onMessage(Streamer.MESSAGE_TYPE.STOP_BUFFER);
  await tick(60000);
  assert.equal(offers, 6, 'retiring the last consumer cancels the pending retry');
});

test('WebRTC releases a timed out negotiation and ignores its late answer', async (t) => {
  let pending = Promise.withResolvers();
  let flow = setup(t, { offer: () => pending.promise });
  let opening = flow.transport.open();
  await setImmediate();
  t.mock.timers.tick(30000);
  assert.equal(await opening, false);
  assert.equal(flow.transport.closed, true);
  pending.resolve(answer);
  await setImmediate();
  assert.equal(flow.peers[0].remoteDescription, undefined);
  assert.equal(flow.transport.consumer.reconnect.mock.callCount(), 0);
});

test('WebRTC caches its device ID across close, shutdown and reopen', async (t) => {
  let context = setup(t);
  await context.transport.open();
  assert.equal(context.calls('GetHomeGraph').length, 0);
  assert.equal(context.calls('SendCameraViewIntent')[0].request[0].googleDeviceId.googleUuid, 'google-camera');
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
  assert.equal(context.calls('JoinStream')[0].initialPlaybackState, 'INITIAL_PLAYBACK_STATE_PLAYING');
  assert.equal(context.calls('JoinStream')[0].requestedVideoResolution, 'VIDEO_RESOLUTION_QUAD_HIGH');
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
  assert.equal(context.transport.consumer.reconnect.mock.callCount(), 1);
  await context.transport.open();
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
    t.mock.timers.tick(15000);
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

// Drive actual WebRTC codec selection through the registered RTP callback.
async function videoFlow(context, codec = 'h264') {
  let flow = setup(context, { allowHEVC: codec === 'h265' });
  let payloadType = codec === 'h265' ? 96 : 98;
  await flow.transport.open();
  let track = { ssrc: 10, codec: { payloadType }, onReceiveRtp: event(), onReceiveRtcp: event() };
  let transceiver = flow.peers[0].transceivers.find((entry) => entry.kind === 'video');
  transceiver.onTrack.emit(track);
  let sequence = 0;
  let packet = (payload, timestamp = 0, marker = true, overrides = {}) => ({
    header: { payloadType, ssrc: 10, sequenceNumber: sequence++ & 0xffff, timestamp, marker, ...overrides },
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
  let keyframe = (timestamp = 0) => emit(stap([sps, pps, Buffer.from([0x65, 0x81])]), timestamp);
  return { ...flow, track, emit, packet, stap, sps, pps, keyframe };
}

for (let [types, expected] of [[[96, 97], 'H265'], [[98, 99], 'H264'], [[96, 97, 98, 99], 'H265, H264']]) {
  test('WebRTC reports the negotiated video codecs for ' + expected + ' without exposing SDP', async (context) => {
    let flow = setup(context, { allowHEVC: true }, {
      async setRemoteDescription() {
        let video = this.transceivers.find((entry) => entry.kind === 'video');
        video.codecs = video.codecs.filter((codec) => types.includes(codec.payloadType));
      },
    });
    let logs = [];
    flow.transport.log = { debug: (...args) => logs.push(format(...args)) };
    await flow.transport.open();
    assert.equal(flow.calls('JoinStream')[0].requestedVideoResolution, 'VIDEO_RESOLUTION_QUAD_HIGH');
    assert.ok(logs.some((line) => line.endsWith('Answer accepted ' + expected)));
    assert.equal(flow.transport.video.codecPending, types.length === 4);
    if (types.length === 2) {
      assert.equal(flow.transport.codecs.video, expected.toLowerCase());
    }
    assert.doesNotMatch(logs.join('\n'), /answer-sdp|gathered-offer|oauth-token/);

    // Generate SDP from the production peer options without gathering ICE candidates.
    let options = flow.peers[0].options;
    let local = new RTCPeerConnection(options);
    let remote = new RTCPeerConnection({ codecs: { video: options.codecs.video.filter((codec) => types.includes(codec.payloadType)) } });
    context.after(() => Promise.all([local.close(), remote.close()]));
    local.addTransceiver('video', { direction: 'recvonly' });
    let offer = await local.createOffer();
    assert.match(offer.sdp, /m=video .* 96 97 98 99\r/);
    assert.match(offer.sdp, /a=rtpmap:96 H265\/90000/);
    assert.match(offer.sdp, /a=fmtp:97 apt=96/);
    assert.match(offer.sdp, /a=rtpmap:98 H264\/90000/);
    assert.match(offer.sdp, /a=fmtp:99 apt=98/);
    await remote.setRemoteDescription(offer);
    let response = await remote.createAnswer();
    let video = response.sdp.split('\r\n').find((line) => line.startsWith('m=video '));
    assert.deepEqual(video.split(' ').slice(3).map(Number), types);
  });
}

test('WebRTC pins a dual answer to the first primary payload and ignores retired peers after reopen', async (context) => {
  let flow = setup(context, { allowHEVC: true });
  let selected = [];
  flow.transport.consumer.videoCodec = (codec) => selected.push(codec);
  let openTrack = async () => {
    await flow.transport.open();
    let track = { codec: { payloadType: 96 }, onReceiveRtp: event() };
    flow.peers.at(-1).transceivers.find((entry) => entry.kind === 'video').onTrack.emit(track);
    return (payloadType, payload) => track.onReceiveRtp.emit({
      header: { payloadType, ssrc: 10, sequenceNumber: 1, timestamp: 0, marker: true },
      payload,
    });
  };
  let first = await openTrack();
  first(97, Buffer.of(0, 1, 38, 1, 0xaa));
  first(98, Buffer.of(0x67, 1));
  first(96, Buffer.of(38, 1, 0xaa));
  assert.deepEqual(selected, ['h264']);
  await flow.transport.close();
  let second = await openTrack();
  first(98, Buffer.of(0x67, 1));
  assert.equal(flow.transport.video.codecPending, true);
  second(96, Buffer.of(38, 1, 0xaa));
  assert.deepEqual(selected, ['h264', 'h265']);
});

for (let failure of ['reject', 'throw']) {
  test('WebRTC waits for a retained keyframe after consumer ' + failure, async (context) => {
    let flow = await videoFlow(context);
    let receive = flow.transport.consumer.media;
    flow.transport.consumer.media = () => {
      if (failure === 'throw') {
        throw new Error('Fixture retention failure');
      }
      return false;
    };
    flow.keyframe();
    assert.equal(flow.transport.ready, false);
    assert.equal(flow.transport.stats.media.videoFrames, 0);
    assert.equal(flow.transport.stats.media.lastVideoAt, undefined);
    flow.transport.consumer.media = receive;
    flow.emit(Buffer.of(0x61, 1), 3000);
    assert.equal(flow.media.length, 0);
    flow.keyframe(6000);
    flow.emit(Buffer.of(0x61, 2), 9000);
    assert.equal(flow.transport.ready, true);
    assert.deepEqual(flow.media.map((item) => item.keyFrame), [true, false]);
  });
}

test('WebRTC distinguishes primary packets from RTX and drops HEVC before H264 assembly', async (context) => {
  let flow = await videoFlow(context);
  assert.deepEqual(flow.peers[0].options.codecs.video.map((codec) => codec.payloadType), [98, 99]);
  let logs = [];
  flow.transport.log = { debug: (...args) => logs.push(format(...args)) };
  let picture = flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 0x81])]);
  flow.emit(Buffer.concat([Buffer.from([0, 0]), picture]), 0, true, { payloadType: 97 });
  assert.deepEqual(logs, []);
  for (let i = 0; i < 2; i++) {
    flow.emit(picture, 0, true, { payloadType: 96, ssrc: 11 });
  }
  assert.deepEqual(flow.media, []);
  assert.equal(flow.transport.ready, false);
  flow.track.codec.payloadType = 96;
  flow.keyframe(3000);
  flow.keyframe(6000);
  assert.equal(flow.media.length, 2);
  assert.equal(logs.filter((line) => line.includes('received H265 (PT 96)')).length, 1);
  assert.equal(logs.filter((line) => line.includes('received H264 (PT 98)')).length, 1);
});

test('WebRTC HEVC validates separate headers and recovers from a mismatched PPS at a fragmented IDR', async (context) => {
  let flow = await videoFlow(context, 'h265');
  assert.equal(flow.transport.video.codecPending, true);
  flow.track.codec.payloadType = 98;
  flow.emit(Buffer.of(0, 0, 38, 1, 0xaa), 0, true, { payloadType: 97 });
  flow.emit(Buffer.alloc(0), 0, true, { payloadType: 98 });
  assert.equal(flow.transport.video.codecPending, true);
  let resource = await readFile(new URL('../src/res/Nest_camera_off.h265', import.meta.url));
  let [vps, sps, pps] = H265.getNALUnits(resource).filter((unit) => unit.type >= 32 && unit.type <= 34).map((unit) => unit.data);
  flow.emit(vps, 0);
  assert.equal(flow.transport.video.codecPending, false);
  assert.equal(flow.transport.codecs.video, 'h265');
  flow.emit(sps, 3000);
  flow.emit(Buffer.of(68, 1, 0xa0), 6000);
  flow.emit(Buffer.of(38, 1, 0xaa), 9000);
  assert.equal(flow.transport.ready, false);
  assert.deepEqual(flow.media, []);
  flow.emit(pps, 12000);
  flow.emit(Buffer.of(98, 1, 0x93, 0xaa), 15000, false);
  flow.emit(Buffer.of(0, 8, 98, 1, 0x53, 1), 15000, true, { payloadType: 97, ssrc: 11, sequenceNumber: 100 });
  assert.equal(flow.transport.ready, true);
  assert.equal(flow.media.length, 1);
  assert.equal(flow.media[0].codec, 'h265');
  assert.deepEqual(flow.media[0].nals, [Buffer.of(38, 1, 0xaa, 1)]);
  assert.deepEqual([flow.media[0].config.vps, flow.media[0].config.sps, flow.media[0].config.pps], [vps, sps, pps]);
  flow.emit(Buffer.of(2, 1, 0xc0), 18000);
  assert.equal(flow.media[1].keyFrame, false);
});

test('WebRTC reuses the queued HEVC recovery chain when the group reaches delivery', async (context) => {
  let flow = await videoFlow(context, 'h265');
  let resource = await readFile(new URL('../src/res/Nest_camera_off.h265', import.meta.url));
  let headers = H265.getNALUnits(resource).filter((unit) => unit.type >= 32 && unit.type <= 34).map((unit) => unit.data);
  let aggregate = Buffer.concat([Buffer.of(96, 1), flow.stap([...headers, Buffer.of(38, 1, 0xaa)]).subarray(1)]);
  let parse = context.mock.method(H265, 'getParameterSetInfo');
  flow.emit(Buffer.of(98, 1, 0x93, 0xaa), 0, false);
  flow.emit(aggregate, 3000);
  assert.equal(flow.media.length, 1);
  assert.equal(flow.media[0].keyFrame, true);
  assert.equal(parse.mock.callCount(), 3);
  assert.equal(flow.transport.videoState.hasAcceptedKeyframe, true);
});

test('WebRTC lets a progressing HEVC replacement finish across the final retry deadline', async (t) => {
  let flow = await videoFlow(t, 'h265');
  let resource = await readFile(new URL('../src/res/Nest_camera_off.h265', import.meta.url));
  let headers = H265.getNALUnits(resource).filter((unit) => unit.type >= 32 && unit.type <= 34).map((unit) => unit.data);
  let pli = t.mock.fn();
  flow.peers[0].transceivers.find((entry) => entry.kind === 'video').receiver = { sendRtcpPLI: pli };
  flow.emit(Buffer.concat([Buffer.of(96, 1), flow.stap([...headers, Buffer.of(38, 1, 0xaa)]).subarray(1)]));
  flow.emit(Buffer.of(98, 1, 0x93, 0xaa), 3000, false);
  flow.emit(Buffer.of(2, 1, 0xc0), 6000);
  t.mock.timers.tick(500);
  assert.equal(pli.mock.callCount(), 1);
  t.mock.timers.tick(400);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], 1);
  t.mock.timers.tick(1100);
  t.mock.timers.tick(1500);
  assert.equal(pli.mock.callCount(), 3);
  assert.equal(flow.media.length, 1);
  t.mock.timers.tick(1250);
  flow.emit(Buffer.of(98, 1, 0x93, 0xaa), 427500, false);
  t.mock.timers.tick(250);
  flow.emit(Buffer.of(98, 1, 0x53, 1), 427500);
  flow.emit(Buffer.of(2, 1, 0xc0), 432000);
  t.mock.timers.tick(2000);
  assert.deepEqual(flow.media.map((item) => item.keyFrame), [true, true, false]);
  assert.equal(pli.mock.callCount(), 3);
  assert.equal(flow.transport.consumer.reconnect.mock.callCount(), 0);
  assert.equal(flow.transport.ready, true);
});

test('WebRTC HEVC rejects malformed aggregates and interrupted fragments, then resumes on a complete CRA', async (context) => {
  let flow = await videoFlow(context, 'h265');
  let resource = await readFile(new URL('../src/res/Nest_camera_off.h265', import.meta.url));
  let headers = H265.getNALUnits(resource).filter((unit) => unit.type >= 32 && unit.type <= 34).map((unit) => unit.data);
  let picture = Buffer.of(42, 1, 0xaa);
  let aggregate = Buffer.concat([Buffer.of(96, 1), flow.stap([...headers, picture]).subarray(1)]);
  flow.emit(aggregate.subarray(0, -1), 0);
  flow.emit(picture, 3000);
  flow.emit(Buffer.of(98, 1, 0x93, 0xaa), 6000, false);
  flow.emit(aggregate, 6000, false);
  flow.emit(Buffer.of(98, 1, 0x53, 1), 6000);
  assert.equal(flow.transport.ready, false);
  assert.deepEqual(flow.media, []);
  flow.emit(aggregate, 9000);
  assert.equal(flow.transport.ready, true);
  assert.equal(flow.media.length, 1);
  assert.equal(flow.media[0].keyFrame, true);
  assert.deepEqual(flow.media[0].nals, [picture]);
});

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
  flow.emit(flow.stap([flow.pps, Buffer.of(0x65, 0x81)]));
  assert.equal(flow.transport.ready, true);
  assert.deepEqual(flow.media[0].config.sps, flow.sps);
  assert.equal(flow.transport.video.width, 640);
});

for (let reverse of [false, true]) {
  test('WebRTC reassembles FU-A across sequence rollover, reordered=' + reverse, async (context) => {
    let flow = await videoFlow(context);
    flow.emit(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 0x81])]), 0, true, { sequenceNumber: 65534 });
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

test('WebRTC ignores premature and truncated RTX before learning the repair source', async (context) => {
  let flow = await videoFlow(context);
  flow.emit(Buffer.from([0, 1, 0x61, 1]), 3000, true, { payloadType: 99, ssrc: 12, sequenceNumber: 98 });
  flow.keyframe();
  flow.emit(Buffer.from([0, 1]), 3000, true, { payloadType: 99, ssrc: 13, sequenceNumber: 99 });
  flow.emit(Buffer.from([0x7c, 0x81, 1]), 3000, false, { sequenceNumber: 2 });
  flow.emit(Buffer.from([0, 3, 0x7c, 0x41, 2]), 3000, true, { payloadType: 99, ssrc: 11, sequenceNumber: 100 });
  assert.equal(flow.media.length, 2);
  assert.deepEqual(H264.getNALUnits(flow.media[1].data).at(-1).data, Buffer.from([0x61, 1, 2]));
});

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
    if (Object.keys(overrides).length === 0) {
      flow.emit(Buffer.of(0x41, 3), 6000);
      assert.equal(flow.media.length, 1);
      flow.keyframe(9000);
    } else {
      flow.emit(Buffer.of(0x41, 3), 6000, true, { sequenceNumber: 1 });
    }
    assert.equal(flow.media.length, 2);
  });
}

test('WebRTC incomplete keyframe does not discard a complete recovery keyframe queued after it', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false);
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
  flow.emit(Buffer.from([0x65, 0x81]));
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
  track.onReceiveRtp.emit(flow.packet(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 0x81])]), 0));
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
  oversized[1] = 0x80;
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
    assert.equal(flow.transport.consumer.reconnect.mock.callCount(), consumers === true ? 1 : 0);
    assert.equal(flow.peers.length, 1);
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

test('WebRTC rejected stream extension closes the old peer and requests one replacement', async (context) => {
  let flow = setup(context, { extend: { status: 14 } });
  await flow.transport.open();
  flow.transport.setState(StreamTransport.STATE.READY);
  context.mock.timers.tick(30000);
  await setImmediate();
  assert.equal(flow.peers[0].closed, 1);
  assert.equal(flow.transport.consumer.reconnect.mock.callCount(), 1);
  assert.equal(flow.peers.length, 1);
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
      flow.emit(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 0x89])]), 6000, true, { sequenceNumber: 4 });
      assert.equal(flow.media.length, 2);
      assert.deepEqual(H264.getNALUnits(flow.media.at(-1).data).at(-1).data, Buffer.from([0x65, 0x89]));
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
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false);
  flow.emit(Buffer.from([0x7c, 0x05, 2]), 3000, false);
  assert.equal(flow.media.length, 1);
  flow.emit(Buffer.from([0x7c, 0x45, 3]), 3000);
  assert.equal(flow.media.length, 2);
  assert.equal(flow.media[1].keyFrame, true);
  assert.deepEqual(flow.media[1].config.sps, flow.sps);
  assert.deepEqual(flow.media[1].config.pps, flow.pps);
  assert.deepEqual(
    H264.getNALUnits(flow.media[1].data).map((entry) => entry.data),
    [Buffer.from([0x65, 0x81, 2, 3])],
  );
});

test('repeated rejected keyframes cannot restore dependent pictures after a lost reference', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  let receive = flow.transport.consumer.media;
  flow.transport.consumer.media = () => false;
  flow.emit(Buffer.of(0x41, 2), 3000);
  for (let timestamp = 6000; timestamp <= 18000; timestamp += 3000) {
    flow.keyframe(timestamp);
  }
  flow.transport.consumer.media = receive;
  flow.emit(Buffer.of(0x41, 3), 21000);
  assert.equal(flow.media.length, 1);
  flow.keyframe(24000);
  flow.emit(Buffer.of(0x41, 4), 27000);
  assert.deepEqual(flow.media.map((item) => item.keyFrame), [true, true, false]);
});

for (let feedback of ['', '111 nack pli', '111 nack', '* nack']) {
  test('WebRTC Opus repair with answer feedback ' + (feedback || 'absent'), async (t) => {
    let enabled = feedback.endsWith(' nack');
    let onRtp = new Event();
    let sent = [];
    let flow = setup(t, {}, {
      async setRemoteDescription() {
        let audio = this.transceivers.find((entry) => entry.kind === 'audio');
        let sdp = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n';
        audio.codecs = SessionDescription.parse(sdp + (feedback === '' ? '' : 'a=rtcp-fb:' + feedback + '\r\n')).media[0].rtp.codecs;
        audio.currentDirection = 'sendrecv';
        audio.receiver = {
          rtcpSsrc: 123,
          dtlsTransport: {
            onRtp,
            async sendRtcp([packet]) {
              sent.push(RtcpPacketConverter.deSerialize(packet.serialize())[0].feedback);
              if (sent.length === 2) {
                throw new Error('transport closed');
              }
            },
          },
        };
      },
    });
    await flow.transport.open();
    assert.equal(onRtp.length, enabled === true ? 1 : 0);
    let audio = flow.peers[0].transceivers.find((entry) => entry.kind === 'audio');
    let track = { codec: audio.codecs[0], onReceiveRtp: event() };
    audio.onTrack.emit(track);
    let emit = (index) => {
      // One padding packet was stripped before delivery to the track.
      let header = { payloadType: 111, ssrc: 7, timestamp: index * 960, sequenceNumber: (65533 + index) & 65535 };
      track.onReceiveRtp.emit({ header, payload: Buffer.from([0xf8, 0xff, index]) });
      onRtp.execute({ header: { ...header, sequenceNumber: (header.sequenceNumber + 1) & 65535 } });
    };
    emit(0);
    t.mock.timers.tick(150);
    onRtp.execute({ header: { payloadType: 98, ssrc: 7, sequenceNumber: 5 } });
    onRtp.execute({ header: { payloadType: 111, ssrc: 8, sequenceNumber: 5 } });
    emit(4);
    emit(3);
    emit(1);
    emit(2);
    emit(4);
    assert.deepEqual(sent.map((nack) => nack.toJSON()), enabled ? [{ senderSsrc: 123, mediaSourceSsrc: 7, lost: [65535, 0, 1] }] : []);
    assert.deepEqual(flow.media.map((item) => item.timestamp - flow.media[0].timestamp), [0, 20, 40, 60, 80]);
    emit(6);
    emit(1000);
    await setImmediate();
    await flow.transport.close();
    assert.equal(onRtp.length, 0);
    assert.equal(sent.length, enabled ? 2 : 0);
  });
}

test('WebRTC audio reordering does not collect packet diagnostics or log codec parameters', async (t) => {
  let flow = setup(t, {}, {
    async setRemoteDescription() {
      let audio = this.transceivers.find((entry) => entry.kind === 'audio');
      audio.codecs[0].parameters = 'useinbandfec=1;token=secret';
    },
  });
  let logs = [];
  flow.transport.ffmpegDebug = true;
  flow.transport.log = { debug: (...args) => logs.push(args) };
  await flow.transport.open();
  let peer = flow.peers[0];
  peer.getStats = t.mock.fn(async () => new Map());
  let audio = peer.transceivers.find((entry) => entry.kind === 'audio');
  let track = { codec: audio.codecs[0], onReceiveRtp: event() };
  audio.onTrack.emit(track);
  for (let sequenceNumber of [0, 2, 3]) {
    track.onReceiveRtp.emit({
      header: { sequenceNumber, timestamp: sequenceNumber * 960, payloadType: 111, ssrc: 7 },
      payload: Buffer.from([0xf8, 0xff, 0xfe]),
    });
    t.mock.timers.tick(200);
  }
  t.mock.timers.tick(1500);
  assert.equal(flow.media.filter((item) => item.type === 'audio').length, 3);
  assert.equal(peer.getStats.mock.callCount(), 0);
  assert.doesNotMatch(JSON.stringify(logs), /secret|answer-sdp|Opus gap|first Opus|answer fmtp/);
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
  assert.equal(flow.media.length, 3);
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

for (let [label, response, diagnostic] of [
  ['status', { status: 14, data: answer.data }],
  ['privacy switch status', { status: 0, data: [{ ...answer.data[0], joinStreamStatus: 11 }] }, '11 (privacy switch)'],
  ['unknown join status', { status: 0, data: [{ ...answer.data[0], joinStreamStatus: 999 }] }, '999'],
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
    if (diagnostic !== undefined) {
      assert.equal(
        logs.some((line) => line.endsWith('join status: ' + diagnostic)),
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
  let second = flow.transport.close();
  assert.equal(flow.calls('SendTalkback').filter((call) => call.command === 'COMMAND_STOP').length, 1);
  assert.equal(flow.calls('JoinStream').filter((call) => call.command === 'end').length, 1);
  assert.equal(flow.peers[0].closed, 0);
  ending.resolve({ status: 0 });
  await Promise.all([closing, second]);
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
    flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false);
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
    idr[1] = 0x80;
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
    flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false);
    if (broken === 'interrupted IDR') {
      flow.emit(Buffer.from([0x7c, 0x85, 0x82]), 3000, false);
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
  context.mock.timers.tick(1500);
  await setImmediate();
  assert.equal(requests.mock.callCount(), count, 'startup PLI retries stop after their bounded window');
  assert.equal(flow.peers[0].closed, 0);
  context.mock.timers.tick(2500);
  await setImmediate();
  assert.equal(flow.transport.stats.lifecycle.reconnectReasons['startup-stall'], 1);
  assert.equal(requests.mock.callCount(), count);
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
  current.onReceiveRtp.emit(flow.packet(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 0x82])]), 3000));
  assert.equal(flow.media.length, 1);
  assert.equal(flow.transport.ready, true);
});
test('WebRTC a retired track event cannot reset decoder state on the replacement video track', async (context) => {
  let flow = await videoFlow(context);
  await flow.transport.close();
  await flow.transport.open();
  let current = { codec: { payloadType: 98 }, onReceiveRtp: event() };
  flow.peers[1].transceivers.find((entry) => entry.kind === 'video').onTrack.emit(current);
  current.onReceiveRtp.emit(flow.packet(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 0x82])])));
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
  assert.deepEqual(
    flow.media.map((item) => item.data[0]),
    [3, 4],
  );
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
  assert.deepEqual(
    flow.media.map((item) => item.data[0]),
    [1, 2],
  );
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
        payload: Buffer.from([0x65, 0x81]),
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
    flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false, { sequenceNumber: 1 });
    context.mock.timers.tick(100);
    flow.emit(Buffer.from([0x41, 9]), 6000, true, { sequenceNumber: 3 });
    context.mock.timers.tick(delay - 100);
    // Completion is checked before expiry when the missing end is this arrival.
    flow.emit(Buffer.from([0x7c, 0x45, 2]), 3000, true, { sequenceNumber: 2 });
    assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], undefined);
    assert.equal(flow.media.filter((item) => item.keyFrame === true).length, 2);
  });
}

for (let repair of [true, false]) {
  test('WebRTC keeps the first blocked keyframe deadline across queued deltas, repair=' + repair, async (context) => {
    let flow = await videoFlow(context);
    flow.keyframe();
    flow.emit(Buffer.of(0x7c, 0x85, 0x81), 3000, false);
    context.mock.timers.tick(400);
    flow.emit(Buffer.of(0x41, 3), 6000, true, { sequenceNumber: 3 });
    context.mock.timers.tick(502);
    flow.emit(Buffer.of(0x41, 4), 9000, true, { sequenceNumber: 4 });
    assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], undefined);
    assert.equal(flow.media.length, 1);

    if (repair === true) {
      context.mock.timers.tick(101);
      flow.emit(Buffer.of(0x7c, 0x45, 2), 3000, true, { sequenceNumber: 2 });
      assert.deepEqual(flow.media.map((frame) => frame.nals.at(-1).at(-1)), [0x81, 2, 3, 4]);
    } else {
      context.mock.timers.tick(397);
      assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], undefined);
      context.mock.timers.tick(1);
      assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], 1);
      assert.equal(flow.media.length, 1);
    }
  });
}

test('WebRTC keeps receiving a fragmented keyframe across the playback deadline', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false, { sequenceNumber: 1 });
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
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false, { sequenceNumber: 1 });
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
    flow.emit(Buffer.from([0x7c, 0x85, 0x81]), timestamp + 3000, false);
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
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false, { sequenceNumber: 1 });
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
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false, { sequenceNumber: 1 });
  flow.emit(Buffer.from([0x7c, 0x85, 0x82]), 6000, false, { sequenceNumber: 2 });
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
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(901);
  flow.emit(Buffer.from([0x41, 9]), 6000, true, { sequenceNumber: 3 });
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], 1);
  flow.emit(Buffer.from([0x7c, 0x45, 2]), 3000, true, { sequenceNumber: 2 });
  assert.equal(flow.transport.stats.media.videoReorder.latePackets, 1);
  assert.equal(flow.media.filter((item) => item.keyFrame === true).length, 1);
  flow.keyframe(9000);
  assert.equal(flow.media.filter((item) => item.keyFrame === true).length, 2);
});

test('WebRTC skips feedback for a queued replacement but blocks intervening deltas', async (context) => {
  let flow = await videoFlow(context);
  let pli = context.mock.fn();
  flow.peers[0].transceivers.find((entry) => entry.kind === 'video').receiver = { sendRtcpPLI: pli };
  flow.keyframe();
  flow.emit(Buffer.of(0x7c, 0x85, 0x81), 3000, false);
  flow.emit(Buffer.of(0x41, 1), 6000);
  flow.keyframe(9000);
  context.mock.timers.tick(3000);
  assert.deepEqual(flow.media.map((item) => item.keyFrame), [true, true]);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], 1);
  assert.equal(flow.transport.videoState.hasAcceptedKeyframe, true);
  assert.equal(pli.mock.callCount(), 0);
});

test('WebRTC stays quiet when a keyframe restores video before a recovery request', async (context) => {
  let flow = await videoFlow(context);
  let pli = context.mock.fn();
  let logs = [];
  flow.transport.log = { debug: (...args) => logs.push(format(...args)) };
  flow.peers[0].transceivers.find((entry) => entry.kind === 'video').receiver = { sendRtcpPLI: pli };
  flow.keyframe();
  flow.transport.requestKeyframe();
  flow.emit(Buffer.of(0x7c, 0x81, 0x80), 3000, false);
  flow.emit(Buffer.of(0x41, 1), 6000);
  context.mock.timers.tick(260);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-frame-incomplete'], 1);
  flow.keyframe(9000);
  assert.equal(flow.media.at(-1).keyFrame, true);
  assert.equal(pli.mock.callCount(), 1);
  assert.deepEqual(logs.filter((line) => /recovery|recovered/.test(line)), []);
});

test('WebRTC prioritises loss over a viewer request and stops recovery on an accepted keyframe', async (context) => {
  let flow = await videoFlow(context);
  let pli = context.mock.fn();
  let logs = [];
  flow.transport.log = { debug: (...args) => logs.push(format(...args)) };
  flow.peers[0].transceivers.find((entry) => entry.kind === 'video').receiver = { sendRtcpPLI: pli };
  flow.keyframe();
  flow.transport.requestKeyframe();
  flow.emit(Buffer.of(0x7c, 0x85, 0x81), 3000, false);
  context.mock.timers.tick(499);
  assert.equal(pli.mock.callCount(), 1);
  context.mock.timers.tick(1);
  assert.equal(pli.mock.callCount(), 2);
  context.mock.timers.tick(401);
  flow.emit(Buffer.of(0x41, 1), 6000);
  context.mock.timers.tick(599);
  flow.transport.requestKeyframe();
  assert.equal(pli.mock.callCount(), 2);
  flow.keyframe(9000);
  context.mock.timers.tick(3500);
  assert.equal(pli.mock.callCount(), 2);
  assert.equal(flow.media.length, 2);
  assert.ok(logs.includes('WebRTC video recovered for "camera" after 1000ms (1 keyframe request)'));
});

test('WebRTC bounds unanswered playback retries and ignores late retransmissions', async (context) => {
  let flow = await videoFlow(context);
  let pli = context.mock.fn();
  flow.peers[0].transceivers.find((entry) => entry.kind === 'video').receiver = { sendRtcpPLI: pli };
  flow.keyframe();
  flow.emit(Buffer.of(0x7c, 0x85, 0x81), 3000, false);
  let late = flow.packet(Buffer.of(0x7c, 0x45, 2), 3000);
  context.mock.timers.tick(901);
  flow.emit(Buffer.of(0x41, 1), 6000);
  flow.track.onReceiveRtp.emit(late, {}, { type: 'retransmission' });
  assert.equal(flow.transport.stats.media.videoReorder.retransmissions, 1);
  assert.equal(flow.transport.stats.media.videoReorder.latePackets, 1);
  for (let count of [2, 3]) {
    context.mock.timers.tick(1500);
    assert.equal(pli.mock.callCount(), count);
  }
  assert.equal(flow.media.length, 1);
  flow.keyframe(9000);
  flow.emit(Buffer.of(0x41, 2), 12000);
  assert.deepEqual(flow.media.map((item) => item.keyFrame), [true, true, false]);
});

test('WebRTC cancels playback recovery when its peer closes', async (context) => {
  let flow = await videoFlow(context);
  let pli = context.mock.fn();
  flow.peers[0].transceivers.find((entry) => entry.kind === 'video').receiver = { sendRtcpPLI: pli };
  flow.keyframe();
  flow.emit(Buffer.of(0x7c, 0x85, 0x81), 3000, false);
  context.mock.timers.tick(901);
  flow.emit(Buffer.of(0x41, 1), 6000);
  assert.equal(pli.mock.callCount(), 1);
  await flow.transport.close();
  context.mock.timers.tick(12000);
  assert.equal(flow.transport.consumer.reconnect.mock.callCount(), 0);
  assert.equal(pli.mock.callCount(), 1);
});

test('WebRTC assembles a large reversed fragment group across sequence rollover', async (context) => {
  let flow = await videoFlow(context);
  let fragments = 200;
  let start = 65450;
  flow.emit(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 0x81])]), 0, true, { sequenceNumber: start - 1 });
  let packets = Array.from({ length: fragments }, (_, index) =>
    flow.packet(
      Buffer.from([0x7c, index === 0 ? 0x85 : index === fragments - 1 ? 0x45 : 0x05, index === 0 ? 0x80 : index & 255]),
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
    Buffer.from([0x65, ...Array.from({ length: fragments }, (_, index) => index === 0 ? 0x80 : index & 255)]),
  );
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], undefined);
});

test('WebRTC assembles multiple fragmented NALs into one timestamp group', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  for (let [index, payload] of [
    Buffer.from([0x7c, 0x85, 0x81]),
    Buffer.from([0x7c, 0x45, 2]),
    Buffer.from([0x7c, 0x85, 0x83]),
    Buffer.from([0x7c, 0x45, 4]),
  ].entries()) {
    flow.emit(payload, 3000, index === 3);
    assert.equal(flow.media.length, index === 3 ? 2 : 1);
  }
  assert.deepEqual(
    H264.getNALUnits(flow.media[1].data).map((nal) => nal.data),
    [Buffer.from([0x65, 0x81, 2]), Buffer.from([0x65, 0x83, 4])],
  );
});

for (let [label, suffix] of [
  ['orphan end', [Buffer.from([0x7c, 0x45, 3])]],
  ['interrupted fragment', [Buffer.from([0x7c, 0x85, 0x83]), Buffer.from([0x7c, 0x85, 0x84]), Buffer.from([0x7c, 0x45, 5])]],
  ['unfinished fragment', [Buffer.from([0x7c, 0x85, 0x83]), Buffer.from([0x65, 0x84])]],
  ['invalid fragment', [Buffer.from([0x7c, 0x85]), Buffer.from([0x7c, 0x45, 5])]],
  ['trailing STAP byte', [Buffer.from([0x78, 0, 2, 0x65, 0x83, 0xff])]],
  ['unsupported NAL', [Buffer.from([0x7d, 1])]],
]) {
  test('WebRTC rejects the whole group containing an ' + label + ' without contaminating its successor', async (context) => {
    let flow = await videoFlow(context);
    flow.transport.log = { debug: context.mock.fn() };
    flow.keyframe(0);
    // The first chain supplies aggregate FU start/end flags. Later malformed
    // NALs must still fail validation even though the group looks complete.
    flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false);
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
    assert.deepEqual(H264.getNALUnits(flow.media[1].data).at(-1).data, Buffer.from([0x65, 0x81]));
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
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false, { sequenceNumber: 1 });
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
  flow.emit(Buffer.of(0x7c, 0x85, 0x81), 1500, false);
  context.mock.timers.tick(3000);
  assert.equal(flow.transport.videoState.hasAcceptedKeyframe, false);
  let parse = context.mock.method(flow.transport.videoParser, 'prepareFrame');
  flow.emit(Buffer.from([0x41, 1]), 3000);
  assert.equal(flow.media.length, 1);
  assert.equal(parse.mock.callCount(), 0);
});

test('WebRTC releases a complete recovery IDR before close and ignores retired fragments', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false);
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

test('WebRTC recovers six delayed Opus packets across rollover and bounds a subsequent loss', async (context) => {
  let flow = setup(context);
  await flow.transport.open();
  let track = { codec: { payloadType: 111 }, onReceiveRtp: event() };
  flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(track);
  let emit = (index) =>
    track.onReceiveRtp.emit({
      header: { sequenceNumber: (65533 + index) & 65535, timestamp: index * 960, payloadType: 111, ssrc: 7 },
      payload: Buffer.from([0xf8, 0xff, index]),
    });
  emit(0);
  context.mock.timers.tick(150);
  emit(7);
  context.mock.timers.tick(160);
  assert.equal(flow.media.length, 1);
  for (let index = 1; index <= 6; index++) {
    emit(index);
  }
  assert.deepEqual(
    flow.media.map((item) => item.timestamp - flow.media[0].timestamp),
    [0, 20, 40, 60, 80, 100, 120, 140],
  );

  emit(10);
  context.mock.timers.tick(299);
  emit(9);
  assert.equal(flow.media.length, 8);
  context.mock.timers.tick(1);
  emit(8);
  emit(11);
  assert.deepEqual(
    flow.media.slice(8).map((item) => item.data[2]),
    [9, 10, 11],
  );
  assert.equal(flow.media[8].timestamp - flow.media[7].timestamp, 40);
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
      assert.doesNotMatch(JSON.stringify(clockLogs), /source clock synchronisation|reportNtp|oauth-token/);
    },
  );
}

for (let lag of ['video', 'audio', 'transient']) {
  test('WebRTC advances only a confirmed lagging source clock after a pause: ' + lag, async (context) => {
    let flow = await videoFlow(context);
    let audio = { ssrc: 20, codec: { payloadType: 111 }, onReceiveRtp: event(), onReceiveRtcp: event() };
    flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(audio);
    let report = (time, delay) => {
      flow.track.onReceiveRtcp.emit(senderReport(10, (time - (lag === 'audio' ? 0 : delay)) * 90, 1000000 + time));
      audio.onReceiveRtcp.emit(senderReport(20, (time - (lag === 'audio' ? delay : 0)) * 48, 1000000 + time));
    };
    let send = (sequence, time) => audio.onReceiveRtp.emit({
      header: { sequenceNumber: sequence, timestamp: time * 48, payloadType: 111, ssrc: 20 },
      payload: Buffer.from([0xf8, 0xff, 0xfe]),
    });
    report(0, 0);
    flow.keyframe(0);
    send(0, 0);
    context.mock.timers.tick(1800);
    let sequence = lag === 'audio' ? 1 : 82;
    let videoTime = lag === 'audio' ? 1640 : 20;
    let audioTime = lag === 'audio' ? 20 : 1640;
    flow.emit(Buffer.of(0x41, 1), videoTime * 90);
    send(sequence, audioTime);
    context.mock.timers.tick(310);
    report(1800, 1620);
    report(1800, 1620);
    flow.track.onReceiveRtcp.emit(senderReport(10, (videoTime + 360) * 90, 1002000));
    flow.emit(Buffer.of(0x41, 2), (videoTime + 20) * 90);
    send(sequence + 1, audioTime + 20);
    let expectedVideo = [0, videoTime, videoTime + 20];
    let expectedAudio = [0, audioTime, audioTime + 20];
    report(2100, lag === 'transient' ? 0 : 1620);
    flow.emit(Buffer.of(0x41, 3), (videoTime + 60) * 90);
    send(sequence + 2, audioTime + 40);
    context.mock.timers.tick(160);
    expectedVideo.push(lag === 'transient' ? videoTime + 60 : 1700);
    expectedAudio.push(1680);
    for (let [type, expected] of [['video', expectedVideo], ['audio', expectedAudio]]) {
      let times = flow.media.filter((item) => item.type === type).map((item) => item.timestamp);
      assert.deepEqual(times.map((time) => Math.round(time - times[0])), expected);
    }
  });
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
  replacement.onReceiveRtp.emit(flow.packet(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 0x81])]), 6000));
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
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false, { sequenceNumber: 1 });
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
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(100);
  flow.emit(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 0x89])]), 6000, true, { sequenceNumber: 3 });
  assert.equal(flow.media.filter((frame) => frame.keyFrame === true).length, 2);
});

test('WebRTC suppresses deltas immediately after losing an established keyframe', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(1000);
  flow.emit(Buffer.from([0x41, 9]), 6000, true, { sequenceNumber: 3 });
  assert.equal(
    flow.media.some((frame) => frame.keyFrame !== true),
    false,
  );
  flow.emit(Buffer.from([0x65, 0x89]), 9000, true, { sequenceNumber: 4 });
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
    flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false, { sequenceNumber: 1 });
    context.mock.timers.tick(100);
    if (invalid === 'malformed-stap') {
      flow.emit(Buffer.from([0x78, 0, 2, 0x65, 0x81, 0xff]), 6000, true, { sequenceNumber: 3 });
    } else if (invalid === 'missing-nal') {
      flow.emit(Buffer.from([0x65, 0x81]), 6000, false, { sequenceNumber: 3 });
      flow.emit(Buffer.from([0x41, 2]), 6000, true, { sequenceNumber: 5 });
    } else if (invalid === 'interrupted-fu') {
      flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 6000, false, { sequenceNumber: 3 });
      flow.emit(Buffer.from([0x7c, 0x85, 0x82]), 6000, false, { sequenceNumber: 4 });
      flow.emit(Buffer.from([0x7c, 0x45, 3]), 6000, true, { sequenceNumber: 5 });
    } else {
      let payload = Buffer.alloc(4 * 1024 * 1024 + 1);
      payload[0] = 0x65;
      payload[1] = 0x80;
      flow.emit(payload, 6000, true, { sequenceNumber: 3 });
    }
    assert.equal(flow.media.length, 1);
    assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], undefined);
    flow.emit(Buffer.from([0x7c, 0x45, 2]), 3000, true, { sequenceNumber: 2 });
    assert.ok(flow.media.length >= 2, 'the older IDR must remain recoverable');
    assert.equal(flow.media[1].keyFrame, true);
    assert.deepEqual(H264.getNALUnits(flow.media[1].data).at(-1).data, Buffer.from([0x65, 0x81, 2]));
  });
}

test('WebRTC recovery IDR can cross both RTP timestamp and sequence rollover', async (context) => {
  let flow = await videoFlow(context);
  flow.emit(flow.stap([flow.sps, flow.pps, Buffer.from([0x65, 0x81])]), 0xffffe000, true, { sequenceNumber: 65533 });
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 0xfffff000, false, { sequenceNumber: 65534 });
  flow.emit(Buffer.from([0x65, 0x82]), 3000, true, { sequenceNumber: 0 });
  assert.equal(flow.media.length, 2);
  assert.equal(flow.media[1].keyFrame, true);
  assert.ok(flow.media[1].timestamp > flow.media[0].timestamp);
});

test('WebRTC duplicate fragments do not extend the blocking inactivity deadline', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(800);
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(101);
  flow.emit(Buffer.from([0x41, 2]), 6000, true, { sequenceNumber: 3 });
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], 1);
  assert.equal(flow.media.length, 1);
});

test('WebRTC retains a validated recovery IDR across bounded video drains', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  for (let index = 1; index <= 10; index++) {
    flow.emit(Buffer.from([0x7c, 0x85, 0x81]), index * 3000, false, { sequenceNumber: index });
  }
  flow.emit(Buffer.from([0x65, 0x89]), 33000, true, { sequenceNumber: 11 });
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
    flow.emit(Buffer.from([0x7c, index === 1 ? 0x85 : 0x05, 0x81]), 3000, false, { sequenceNumber: index });
  }
  assert.equal(flow.media.length, 1);
  flow.emit(Buffer.from([0x65, 0x89]), 6000, true, { sequenceNumber: 4098 });
  assert.equal(flow.media.length, 2);
});

test('WebRTC validates startup recovery size using the candidate SPS', async (context) => {
  let flow = await videoFlow(context);
  flow.emit(Buffer.from([0x7c, 0x85, 0x81]), 0, false, { sequenceNumber: 0 });
  let parse = context.mock.method(H264, 'getSPSInfo');
  let sps = sequenceParameterSet({ widthMbs: 240, heightMbs: 135 });
  flow.emit(flow.stap([sps, flow.pps]), 3000, false, { sequenceNumber: 2 });
  let payload = Buffer.alloc(3 * 1024 * 1024);
  payload[0] = 0x65;
  payload[1] = 0x80;
  flow.emit(payload, 3000, true, { sequenceNumber: 3 });
  assert.equal(flow.media.length, 1);
  assert.equal(flow.media[0].keyFrame, true);
  assert.equal(flow.transport.video.width, 3840);
  assert.equal(parse.mock.callCount(), 1);
});

for (let limit of ['groups', 'packets']) {
  test('WebRTC delivers a queued recovery keyframe after exhausting the drain budget for ' + limit, async (context) => {
    let flow = await videoFlow(context);
    flow.keyframe();
    if (limit === 'groups') {
      for (let i = 1; i <= 8; i++) {
        flow.emit(Buffer.from([0x7c, 0x85, 0x81]), i * 3000, false);
      }
    } else {
      for (let i = 0; i < 128; i++) {
        flow.emit(Buffer.from([0x7c, i === 0 ? 0x85 : 0x05, 0x81]), 3000, false);
      }
    }
    flow.keyframe(30000);
    assert.equal(flow.media.length, 1);
    context.mock.timers.tick(1);
    assert.deepEqual(flow.media.map((frame) => frame.keyFrame), [true, true]);
  });
}

test('WebRTC retires queued recovery frames on ICE failure without marking the old peer ready', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  for (let i = 1; i <= 8; i++) {
    flow.emit(Buffer.from([0x7c, 0x85, 0x81]), i * 3000, false);
  }
  flow.keyframe(30000);
  flow.peers[0].iceConnectionState = 'failed';
  flow.peers[0].iceConnectionStateChange.emit();
  await setImmediate();
  context.mock.timers.tick(1);
  assert.equal(flow.media.length, 1);
  assert.equal(flow.transport.consumer.reconnect.mock.callCount(), 1);
  assert.equal(flow.transport.ready, false);
});

test('WebRTC revalidates a waiting recovery IDR when more packets change its completeness', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe(0);
  for (let index = 1; index <= 10; index++) {
    flow.emit(Buffer.from([0x7c, 0x85, 0x81]), index * 3000, false, { sequenceNumber: index });
  }
  flow.emit(Buffer.from([0x7c, 0x85, 0x89]), 33000, false, { sequenceNumber: 11 });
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
  assert.equal(flow.calls('SendCameraViewIntent')[0].request[0].googleDeviceId.googleUuid, id);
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

test('viewers sharing a ready WebRTC session reuse rate-limited PLI, FIR and REMB', async (context) => {
  let flow = await videoFlow(context);
  let transceiver = flow.peers[0].transceivers.find((entry) => entry.kind === 'video');
  let pli = context.mock.fn();
  let extra = context.mock.fn(async () => {});
  transceiver.receiver = { sendRtcpPLI: pli, rtcpSsrc: 1, dtlsTransport: { sendRtcp: extra } };
  flow.transport.requestKeyframe();
  assert.equal(pli.mock.callCount(), 0);
  flow.keyframe();
  await setImmediate();
  assert.equal(flow.transport.ready, true);
  context.mock.timers.tick(1500);
  pli.mock.resetCalls();
  extra.mock.resetCalls();
  flow.transport.requestKeyframe();
  flow.transport.requestKeyframe();
  assert.deepEqual(
    pli.mock.calls.map((call) => call.arguments),
    [[10]],
  );
  context.mock.timers.tick(1500);
  flow.transport.requestKeyframe();
  assert.equal(pli.mock.callCount(), 2);
  assert.equal(extra.mock.callCount(), 2);
  for (let call of extra.mock.calls) {
    let [packets] = call.arguments;
    assert.deepEqual(packets.map((packet) => packet.serialize()[0]), [0x84, 0x8f]);
  }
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

test('Streamer shutdown retires a pending WebRTC offer before its answer arrives', async (t) => {
  let { default: Streamer } = await import('../src/camera/streamer.js');
  let pending = Promise.withResolvers();
  let flow = setup(t, { offer: () => pending.promise });
  let streamer = new Streamer('front', { online: true, streaming_enabled: true }, { transport: flow.transport });
  let opening = streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  await setImmediate();
  let stopping = streamer.stopEverything();
  await setImmediate();
  assert.equal(flow.peers[0].closed, 1);
  pending.resolve(answer);
  await Promise.all([opening, stopping]);
  assert.equal(flow.peers[0].remoteDescription, undefined);
  assert.equal(flow.transport.closed, true);
});

test('a requested stop supersedes WebRTC recovery while the old peer is closing', async (t) => {
  let end = Promise.withResolvers();
  let flow = setup(t, { end: () => end.promise });
  await flow.transport.open();
  let peer = flow.peers[0];
  peer.iceConnectionState = 'failed';
  peer.iceConnectionStateChange.emit();
  await setImmediate();
  assert.equal(flow.transport.reconnecting, true);
  let stopping = flow.transport.close();
  end.resolve({ status: 0 });
  await stopping;
  assert.equal(flow.transport.consumer.reconnect.mock.callCount(), 0);
  assert.equal(flow.transport.closed, true);
  assert.equal(peer.closed, 1);
});

test('WebRTC expires a blocked keyframe and requests recovery without another packet', async (t) => {
  let flow = await videoFlow(t);
  let pli = t.mock.fn();
  flow.peers[0].transceivers.find((entry) => entry.kind === 'video').receiver = { sendRtcpPLI: pli };
  flow.keyframe();
  flow.emit(Buffer.of(0x7c, 0x85, 0x81), 3000, false);
  flow.emit(Buffer.of(0x41, 2), 6000);
  t.mock.timers.tick(499);
  assert.equal(pli.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(pli.mock.callCount(), 1);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], undefined);
  t.mock.timers.tick(400);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], 1);
  assert.equal(flow.media.length, 1);
  flow.keyframe(9000);
  t.mock.timers.tick(4000);
  assert.equal(pli.mock.callCount(), 1);
  assert.equal(flow.media.length, 2);
});

test('WebRTC overflow discards the whole IDR and suppresses dependent deltas until recovery', async (t) => {
  let flow = await videoFlow(t);
  flow.keyframe();
  flow.emit(Buffer.of(0x7c, 0x85, 0x81), 3000, false);
  for (let index = 0; index < 4096; index++) {
    flow.emit(Buffer.of(0x7c, 0x05, 1), 3000, false);
  }
  flow.emit(Buffer.of(0x41, 1), 6000);
  assert.equal(flow.media.length, 1);
  assert.equal(flow.transport.stats.media.videoReorder.overflowDrops, 1);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], 1);
  flow.keyframe(9000);
  assert.equal(flow.media.length, 2);
});

test('WebRTC waits for a missing non-fragmented H264 slice before accepting the marker', async (t) => {
  let flow = await videoFlow(t);
  flow.keyframe();
  flow.emit(Buffer.of(0x65, 0x81), 3000, false, { sequenceNumber: 1 });
  flow.emit(Buffer.of(0x65, 0x83), 3000, true, { sequenceNumber: 3 });
  assert.equal(flow.media.length, 1);
  flow.emit(Buffer.of(0x65, 0x82), 3000, false, { sequenceNumber: 2 });
  assert.equal(flow.media.length, 2);
  assert.equal(flow.transport.stats.media.videoReorder.latePackets ?? 0, 0);
});

test('WebRTC parses the first in-order SPS once', async (t) => {
  let flow = await videoFlow(t);
  let parse = t.mock.method(H264, 'getSPSInfo');
  flow.keyframe();
  assert.equal(flow.transport.video.width, 640);
  assert.equal(parse.mock.callCount(), 1);
});

test('WebRTC accepts a delayed delta tail while no later picture is waiting', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  flow.emit(Buffer.of(0x7c, 0x81, 1), 3000, false);
  context.mock.timers.tick(459);
  flow.emit(Buffer.of(0x7c, 0x01, 2), 3000, false);
  context.mock.timers.tick(3);
  flow.emit(Buffer.of(0x7c, 0x41, 3), 3000);
  assert.equal(flow.media.length, 2);
  assert.deepEqual(flow.media[1].nals.at(-1), Buffer.of(0x61, 1, 2, 3));
  assert.equal(flow.transport.stats.media.videoDrops['jitter-frame-incomplete'], undefined);
});

test('WebRTC follows delta progress across fragments and NAL boundaries until the picture marker', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  flow.emit(Buffer.of(0x7c, 0x81, 1), 3000, false);
  context.mock.timers.tick(400);
  flow.emit(Buffer.of(0x7c, 0x41, 2), 3000, false);
  flow.emit(Buffer.of(0x7c, 0x81, 3), 3000, false);
  context.mock.timers.tick(600);
  assert.equal(flow.media.length, 1);
  flow.emit(Buffer.of(0x7c, 0x41, 4), 3000);
  assert.equal(flow.media.length, 2);
  assert.deepEqual(flow.media[1].nals, [Buffer.of(0x61, 1, 2), Buffer.of(0x61, 3, 4)]);
});

test('WebRTC gives a late marker with a sequence gap time for repair and releases on completion', async (context) => {
  let flow = await videoFlow(context);
  flow.emit(flow.stap([flow.sps, flow.pps, Buffer.of(0x65, 0x81)]), 0, true, { sequenceNumber: 65534 });
  flow.emit(Buffer.of(0x7c, 0x81, 1), 3000, false, { sequenceNumber: 65535 });
  context.mock.timers.tick(460);
  flow.emit(Buffer.of(0x7c, 0x41, 3), 3000, true, { sequenceNumber: 1 });
  assert.equal(flow.media.length, 1);
  context.mock.timers.tick(50);
  flow.emit(Buffer.of(0x7c, 0x01, 2), 3000, false, { sequenceNumber: 0 });
  assert.equal(flow.media.length, 2);
  assert.deepEqual(flow.media[1].nals.at(-1), Buffer.of(0x61, 1, 2, 3));
});

test('WebRTC ignores duplicate delta fragments and bounds continuous progress', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  flow.emit(Buffer.of(0x7c, 0x81, 1), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(800);
  flow.emit(Buffer.of(0x7c, 0x81, 1), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(100);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-frame-incomplete'], 1);
  flow.emit(Buffer.of(0x7c, 0x81, 1), 6000, false);
  for (let index = 1; index < 8; index++) {
    context.mock.timers.tick(500);
    flow.emit(Buffer.of(0x7c, 0x01, index), 6000, false);
  }
  assert.equal(flow.transport.stats.media.videoDrops['jitter-frame-incomplete'], 1);
  context.mock.timers.tick(500);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-frame-incomplete'], 2);
  assert.equal(flow.media.length, 1);
});

test('WebRTC accepts an HEVC delta that keeps progressing past the initial idle deadline', async (context) => {
  let flow = await videoFlow(context, 'h265');
  let resource = await readFile(new URL('../src/res/Nest_camera_off.h265', import.meta.url));
  let headers = H265.getNALUnits(resource).filter((unit) => unit.type >= 32 && unit.type <= 34).map((unit) => unit.data);
  flow.emit(Buffer.concat([Buffer.of(96, 1), flow.stap([...headers, Buffer.of(38, 1, 0xaa)]).subarray(1)]));
  flow.emit(Buffer.of(98, 1, 0x81, 0xc0), 3000, false);
  context.mock.timers.tick(500);
  flow.emit(Buffer.of(98, 1, 0x01, 2), 3000, false);
  context.mock.timers.tick(500);
  flow.emit(Buffer.of(98, 1, 0x41, 3), 3000);
  assert.equal(flow.media.length, 2);
  assert.deepEqual(flow.media[1].nals.at(-1), Buffer.of(2, 1, 0xc0, 2, 3));
});

test('WebRTC progress cannot keep a later picture blocked beyond its reorder window', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  flow.emit(Buffer.of(0x7c, 0x81, 1), 3000, false, { sequenceNumber: 1 });
  context.mock.timers.tick(450);
  flow.emit(Buffer.of(0x7c, 0x01, 2), 3000, false, { sequenceNumber: 2 });
  flow.emit(Buffer.of(0x61, 5), 6000, true, { sequenceNumber: 5 });
  context.mock.timers.tick(200);
  flow.emit(Buffer.of(0x7c, 0x01, 3), 3000, false, { sequenceNumber: 3 });
  assert.equal(flow.media.length, 1);
  context.mock.timers.tick(50);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-frame-incomplete'], 1);
  flow.emit(Buffer.of(0x7c, 0x41, 4), 3000, true, { sequenceNumber: 4 });
  assert.equal(flow.media.length, 1);
  flow.keyframe(9000);
  assert.equal(flow.media.length, 2);
});

test('WebRTC abandons incomplete deltas at expiry and suppresses dependent pictures', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  flow.emit(Buffer.of(0x7c, 0x81, 1), 3000, false);
  context.mock.timers.tick(900);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-frame-incomplete'], 1);
  flow.emit(Buffer.of(0x7c, 0x41, 2), 3000);
  assert.equal(flow.media.length, 1);
  flow.emit(Buffer.of(0x7c, 0x81, 1), 6000, false);
  context.mock.timers.tick(100);
  flow.emit(Buffer.of(0x61, 3), 9000);
  context.mock.timers.tick(150);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-frame-incomplete'], 2);
  assert.equal(flow.media.length, 1);
  flow.keyframe(12000);
  assert.equal(flow.media.length, 2);
});

for (let stalls of [false, true]) {
  test('WebRTC loses a delta while the next keyframe ' + (stalls === true ? 'stalls' : 'is arriving'), async (t) => {
    let flow = await videoFlow(t);
    let pli = t.mock.fn();
    flow.peers[0].transceivers.find((entry) => entry.kind === 'video').receiver = { sendRtcpPLI: pli };
    flow.keyframe();
    flow.emit(Buffer.of(0x5c, 0x81, 1), 3000, false);
    t.mock.timers.tick(3);
    flow.emit(Buffer.of(0x7c, 0x85, 0x82), 6000, false);
    t.mock.timers.tick(247);
    assert.equal(flow.transport.stats.media.videoDrops['jitter-frame-incomplete'], 1);
    assert.equal(pli.mock.callCount(), 0);

    t.mock.timers.tick(224);
    if (stalls === true) {
      t.mock.timers.tick(276);
      assert.equal(pli.mock.callCount(), 1);
    }
    flow.emit(Buffer.of(0x7c, 0x45, 3), 6000);
    flow.emit(Buffer.of(0x61, 4), 9000);
    assert.deepEqual(flow.media.map((item) => item.keyFrame), [true, true, false]);
    assert.equal(pli.mock.callCount(), stalls === true ? 1 : 0);
  });
}

test('WebRTC requests a replacement for a silent lone IDR but still accepts a complete late tail', async (t) => {
  let flow = await videoFlow(t);
  let pli = t.mock.fn();
  flow.peers[0].transceivers.find((entry) => entry.kind === 'video').receiver = { sendRtcpPLI: pli };
  flow.keyframe();
  flow.emit(Buffer.of(0x7c, 0x85, 0x81), 3000, false);
  t.mock.timers.tick(2500);
  assert.equal(pli.mock.callCount(), 1);
  flow.emit(Buffer.of(0x7c, 0x45, 2), 3000);
  t.mock.timers.tick(3500);
  assert.equal(flow.media.length, 2);
  assert.equal(pli.mock.callCount(), 1);
  assert.equal(flow.transport.videoState.hasAcceptedKeyframe, true);
});

test('WebRTC retires a blocked picture deadline when the video track is replaced', async (t) => {
  let flow = await videoFlow(t);
  let transceiver = flow.peers[0].transceivers.find((entry) => entry.kind === 'video');
  let pli = t.mock.fn();
  transceiver.receiver = { sendRtcpPLI: pli };
  flow.keyframe();
  flow.emit(Buffer.of(0x7c, 0x85, 0x81), 3000, false);
  flow.emit(Buffer.of(0x41, 2), 6000);
  let track = { codec: { payloadType: 98 }, onReceiveRtp: event(), onReceiveRtcp: event() };
  transceiver.onTrack.emit(track);
  track.onReceiveRtp.emit(flow.packet(flow.stap([flow.sps, flow.pps, Buffer.of(0x65, 0x81)]), 9000));
  t.mock.timers.tick(3000);
  assert.equal(flow.media.length, 2);
  assert.equal(pli.mock.callCount(), 0);
  assert.equal(flow.transport.stats.media.videoDrops['jitter-keyframe-incomplete'], undefined);
});

test('unsupported audio cannot claim the Opus SSRC before the first valid packet', async (context) => {
  let flow = setup(context);
  await flow.transport.open();
  let track = { codec: { payloadType: 111 }, onReceiveRtp: event() };
  flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(track);
  let payload = Buffer.from([0xf8, 0xff, 0xfe]);
  track.onReceiveRtp.emit({ header: { payloadType: 98, ssrc: 10, sequenceNumber: 1, timestamp: 0 }, payload });
  track.onReceiveRtp.emit({ header: { payloadType: 111, ssrc: 20, sequenceNumber: 2, timestamp: 960 }, payload });
  context.mock.timers.tick(150);
  assert.equal(flow.media.length, 1);
  assert.equal(flow.media[0].data, payload);
});

test('queued Opus packets keep their arrival timestamps when the sender reuses a header', async (context) => {
  let flow = setup(context);
  await flow.transport.open();
  let track = { codec: { payloadType: 111 }, onReceiveRtp: event() };
  flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(track);
  let header = { payloadType: 111, ssrc: 20, sequenceNumber: 65535, timestamp: 0xfffffc40 };
  let payload = Buffer.from([0xf8, 0xff, 0xfe]);
  track.onReceiveRtp.emit({ header, payload });
  header.sequenceNumber = 0;
  header.timestamp = 0;
  track.onReceiveRtp.emit({ header, payload });
  context.mock.timers.tick(150);
  assert.equal(flow.media.length, 2);
  assert.equal(flow.media[1].timestamp - flow.media[0].timestamp, 20);
});

test('incomplete fragments and unrelated SSRCs do not advance the last complete video time', async (context) => {
  let flow = await videoFlow(context);
  flow.keyframe();
  let stats = flow.transport.stats.media;
  flow.transport.ffmpegDebug = true;
  context.mock.timers.tick(100);
  flow.emit(Buffer.of(0x7c, 0x85, 0x81), 9000, false);
  assert.equal(stats.lastVideoAt, 100000);
  context.mock.timers.tick(100);
  flow.emit(Buffer.of(0x7c, 0x45, 2), 9000, true, { ssrc: 99 });
  assert.equal(stats.lastVideoAt, 100000);
});

test('WebRTC retries during video silence, accepts a returning delta and restarts only after unanswered requests', async (t) => {
  let flow = await videoFlow(t);
  let logs = [];
  let warnings = [];
  flow.transport.description = 'Back door';
  flow.transport.log = {
    debug: (...args) => logs.push(format(...args)),
    warn: (...args) => warnings.push(format(...args)),
  };
  let pli = t.mock.fn();
  let extra = t.mock.fn();
  flow.peers[0].transceivers.find((entry) => entry.kind === 'video').receiver = {
    sendRtcpPLI: pli, rtcpSsrc: 1, dtlsTransport: { sendRtcp: extra },
  };
  let audio = { codec: { payloadType: 111 }, onReceiveRtp: event() };
  flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(audio);
  flow.keyframe();
  let feed = (start, end) => {
    for (let sequenceNumber = start; sequenceNumber < end; sequenceNumber++) {
      audio.onReceiveRtp.emit({
        header: { sequenceNumber, timestamp: sequenceNumber * 960, ssrc: 20, payloadType: 111 },
        payload: Buffer.of(0xf8, 0xff, 0xfe),
      });
      t.mock.timers.tick(20);
    }
  };
  feed(0, 45);
  assert.equal(pli.mock.callCount(), 0);
  feed(45, 75);
  assert.equal(pli.mock.callCount(), 1);
  feed(75, 200);
  assert.equal(pli.mock.callCount(), 3);
  assert.equal(extra.mock.callCount(), 0);
  flow.emit(Buffer.of(0x41, 2), 360000);
  assert.ok(logs.includes('WebRTC video recovered for "Back door" after 3000ms (3 keyframe requests)'));
  assert.deepEqual(flow.media.filter((item) => item.type === 'video').map((item) => item.keyFrame), [true, false]);
  assert.equal(flow.transport.ready, true);
  feed(200, 275);
  assert.equal(pli.mock.callCount(), 4);
  feed(275, 474);
  assert.deepEqual(warnings, []);
  assert.equal(pli.mock.callCount(), 6);
  assert.equal(flow.peers[0].closed, 0);
  feed(474, 475);
  await setImmediate();
  assert.deepEqual(warnings, ['WebRTC video stalled for "Back door" after 3 keyframe requests. Reconnecting']);
  assert.equal(flow.transport.stats.lifecycle.reconnectReasons['video-stall'], 1);
  assert.equal(flow.transport.consumer.reconnect.mock.callCount(), 1);
  assert.equal(pli.mock.callCount(), 6);
});

test('video gap diagnostics compare primary sequence and timestamp across rollover independently of RTX', async (t) => {
  let flow = await videoFlow(t);
  let logs = [];
  flow.transport.ffmpegDebug = true;
  flow.transport.log = { debug: (...args) => logs.push(args) };
  let data = flow.stap([flow.sps, flow.pps, Buffer.of(0x65, 0x81)]);
  flow.emit(data, 0xffff0000, true, { sequenceNumber: 65535 });
  t.mock.timers.tick(900);
  flow.track.onReceiveRtp.emit(flow.packet(data, 0xffff0000, true, { sequenceNumber: 65535 }), {}, { type: 'retransmission' });
  t.mock.timers.tick(600);
  flow.track.onReceiveRtcp.emit(senderReport(10, 100000, 1000000));
  t.mock.timers.tick(500);
  flow.peers[0].getStats = async () => new Map([
    ['video', { type: 'inbound-rtp', kind: 'video', packetsLost: 3, nackCount: 5 }],
  ]);
  flow.emit(data, 180000 - 65536, true, { sequenceNumber: 0 });
  assert.equal(flow.media.length, 2);
  await setImmediate();
  let gap = logs.find(([message]) => message.startsWith('WebRTC video gap'))?.at(-1);
  assert.equal(gap.gapMs, 2000);
  assert.equal(gap.sequenceStep, 1);
  assert.equal(gap.rtpStepMs, 2000);
  assert.equal(gap.senderReportAgeMs, 500);
  assert.equal(gap.inbound.lost, 3);
  assert.equal(gap.inbound.nacks, 5);
});

test('Google stream transitions and fresh uplink counters accompany WebRTC gaps without exposing payloads', async (t) => {
  let flow = await videoFlow(t);
  let logs = [];
  flow.transport.ffmpegDebug = true;
  flow.transport.log = { debug: (...args) => logs.push(args) };
  let onMessage = new Event();
  flow.peers[0].onDataChannel.emit({ label: 'lms_notifications', onMessage });
  flow.keyframe();

  // Independent wire fixture with an identifier, free-form error, explicit false and five uplink counters.
  let notify = (sequence, ingress, lost) => {
    let viewport = Buffer.from([
      10, 3, 105, 100, 49, 32, 3, 40, ingress, 50, 4, 8, 1, 24, 0, 66, 3, 98, 97, 100,
      74, 14, 8, 50, 18, 10, 8, 10, 16, 100, 24, 8, 32, 80, 40, lost,
    ]);
    onMessage.execute(Buffer.concat([Buffer.from([24, sequence, 34, viewport.length]), viewport]));
  };
  notify(1, 6, 1);
  t.mock.timers.tick(1500);
  notify(3, 6, 2);
  notify(2, 5, 3);
  notify(3, 5, 4);
  onMessage.execute('bad');
  onMessage.execute(Buffer.from([24, 4, 34, 12, 32]));
  onMessage.execute(Buffer.from([24, 4, 34, 0]));
  onMessage.execute(Buffer.alloc(65537));
  t.mock.timers.tick(500);
  flow.keyframe(180000);
  await setImmediate();
  let gap = logs.find(([message]) => message.startsWith('WebRTC video gap'))?.at(-1);
  assert.deepEqual(gap.google, {
    ageMs: 500,
    streamState: 'STREAM_FLOWING',
    ingressState: 'INGRESS_STALLED',
    keyframe: { ingressPending: true, egressPending: false },
    uplink: {
      monotonicTimestampMs: '50',
      video: { packetsSent: '10', bytesSent: '100', packetsReceived: '8', bytesReceived: '80', packetsLost: '2' },
    },
  });
  notify(4, 5, 2);
  let changes = logs.filter(([message]) => message.startsWith('WebRTC Google stream status'));
  assert.deepEqual(changes.map((args) => args.at(-1).ingressState), ['INGRESS_STALLED', 'INGRESS_FLOWING']);
  assert.doesNotMatch(JSON.stringify(logs), /id1|bad/);
  assert.equal(flow.media.length, 2);
});

for (let debug of [false, true]) {
  test('Google stream failure requests one reconnect with ffmpegDebug=' + debug, async (t) => {
    let flow = await videoFlow(t);
    flow.keyframe();
    flow.transport.ffmpegDebug = debug;
    let logs = [];
    flow.transport.log = { debug: (...args) => logs.push(args) };
    let channel = { label: 'lms_notifications', onMessage: new Event() };
    let peer = flow.peers[0];
    peer.onDataChannel.emit(channel);
    let failure = Buffer.from([24, 3, 34, 6, 32, 5, 40, 1, 56, 1]);
    channel.onMessage.execute(Buffer.from([24, 2, 34, 4, 32, 3, 40, 6]));
    channel.onMessage.execute(Buffer.from([24, 1, 34, 2, 32, 5]));
    channel.onMessage.execute(Buffer.from([24, 3, 34, 2, 32, 5, 34, 0]));
    channel.onMessage.execute(failure.subarray(0, 7));
    assert.equal(flow.transport.ready, true);
    channel.onMessage.execute(failure);
    channel.onMessage.execute(failure);
    await setImmediate();
    assert.equal(peer.closed, 1);
    assert.equal(flow.transport.consumer.reconnect.mock.callCount(), 1);
    assert.equal(flow.transport.stats.lifecycle.reconnectReasons['google-stream-failed'], 1);
    assert.equal(logs.filter(([message]) => message.startsWith('WebRTC Google stream status')).length, debug === true ? 2 : 0);
  });
}

test('Google notification diagnostics are debug-only and scoped to the current channel and peer', async (t) => {
  let flow = setup(t);
  await flow.transport.open();
  let logs = [];
  flow.transport.log = { debug: (...args) => logs.push(args) };
  let peer = flow.peers[0];
  let channel = { label: 'lms_notifications', onMessage: new Event() };
  let data = Buffer.from([24, 1, 34, 2, 32, 2]);
  peer.onDataChannel.emit(channel);
  channel.onMessage.execute(data);
  flow.transport.ffmpegDebug = true;
  peer.onDataChannel.emit({ ...channel, label: 'lms_timing' });
  channel.onMessage.execute(data);
  peer.onDataChannel.emit(channel);
  let replacement = { ...channel, onMessage: new Event() };
  peer.onDataChannel.emit(replacement);
  let failure = Buffer.from([24, 2, 34, 2, 32, 5]);
  channel.onMessage.execute(failure);
  assert.equal(flow.transport.reconnecting, false);
  await flow.transport.close();
  await flow.transport.open();
  peer.onDataChannel.emit(channel);
  channel.onMessage.execute(data);
  replacement.onMessage.execute(failure);
  flow.peers[1].onDataChannel.emit(channel);
  channel.onMessage.execute(data);
  let changes = logs.filter(([message]) => message.startsWith('WebRTC Google stream status'));
  assert.deepEqual(changes.map((args) => args.at(-1)), [{ streamState: 'STREAM_WAITING_FOR_KEYFRAME' }]);
});

test('delayed video gap stats cannot update a replacement WebRTC session', async (t) => {
  let flow = await videoFlow(t);
  let pending = Promise.withResolvers();
  let logs = [];
  flow.transport.ffmpegDebug = true;
  flow.transport.log = { debug: (...args) => logs.push(args) };
  flow.keyframe();
  t.mock.timers.tick(2000);
  let read = t.mock.fn(() => pending.promise);
  flow.peers[0].getStats = read;
  flow.keyframe(180000);
  t.mock.timers.tick(2000);
  flow.keyframe(360000);
  assert.equal(read.mock.callCount(), 1);
  flow.peers[0].getStats = undefined;
  await flow.transport.close();
  await flow.transport.open();
  pending.resolve(new Map([['video', { type: 'inbound-rtp', kind: 'video', packetsLost: 9 }]]));
  await setImmediate();
  assert.equal(flow.transport.stats.webrtc, undefined);
  assert.equal(logs.some(([message]) => message.startsWith('WebRTC video gap')), false);
});

for (let repair of [true, false]) {
  test('WebRTC handles a missing whole picture across sequence rollover, repaired=' + repair, async (context) => {
    let flow = await videoFlow(context);
    flow.emit(flow.stap([flow.sps, flow.pps, Buffer.of(0x65, 0x81)]), 0, true, { sequenceNumber: 65535 });
    flow.emit(Buffer.of(0x61, 3), 6000, true, { sequenceNumber: 1 });
    context.mock.timers.tick(100);
    assert.equal(flow.media.length, 1);
    if (repair === true) {
      flow.emit(Buffer.of(0x61, 2), 3000, true, { sequenceNumber: 0 });
      assert.deepEqual(flow.media.slice(1).map((frame) => frame.nals[0][1]), [2, 3]);
    } else {
      context.mock.timers.tick(200);
      flow.emit(Buffer.of(0x61, 4), 9000, true, { sequenceNumber: 2 });
      assert.equal(flow.media.length, 1);
      flow.emit(Buffer.of(0x65, 0x85), 12000, true, { sequenceNumber: 3 });
      flow.emit(Buffer.of(0x61, 6), 15000, true, { sequenceNumber: 4 });
      assert.deepEqual(flow.media.slice(1).map((frame) => frame.nals[0][1]), [0x85, 6]);
    }
  });
}

for (let fast of ['audio', 'video']) {
  test('WebRTC bounds long-running clock drift across RTP rollover with faster ' + fast, async (context) => {
    let flow = await videoFlow(context);
    let audio = { ssrc: 20, codec: { payloadType: 111 }, onReceiveRtp: event(), onReceiveRtcp: event() };
    flow.peers[0].transceivers.find((entry) => entry.kind === 'audio').onTrack.emit(audio);
    // Sparse samples of 4 hours of sender reports. Nominal rates alone accumulate 11.52 seconds of error.
    for (let seconds = 0; seconds <= 14400; seconds += 5) {
      context.mock.timers.setTime(100000 + seconds * 1000);
      let videoTicks = (0xffff0000 + seconds * (fast === 'video' ? 90072 : 90000)) >>> 0;
      let audioTicks = (0xffff0000 + Math.round(seconds * (fast === 'audio' ? 48038.4 : 48000))) >>> 0;
      flow.keyframe(videoTicks);
      audio.onReceiveRtp.emit({
        header: { sequenceNumber: seconds / 5, timestamp: audioTicks, payloadType: 111, ssrc: 20 },
        payload: Buffer.of(0xf8, 0xff, 0xfe),
      });
      if (seconds === 0) {
        // The NTP offset masks all but 500 ms of a bogus 11-second RTP jump.
        // Reject it before it can move either track or seed the rate estimate.
        flow.track.onReceiveRtcp.emit(senderReport(10, (videoTicks + 990000) >>> 0, 1010500));
        audio.onReceiveRtcp.emit(senderReport(20, audioTicks, 1000000));
      }
      flow.track.onReceiveRtcp.emit(senderReport(10, videoTicks, 1000000 + seconds * 1000));
      audio.onReceiveRtcp.emit(senderReport(20, audioTicks, 1000000 + seconds * 1000));
    }
    let video = flow.media.filter((frame) => frame.type === 'video');
    let sound = flow.media.filter((frame) => frame.type === 'audio');
    assert.equal(video.length, 2881);
    assert.equal(sound.length, video.length);
    for (let index = 0; index < video.length; index++) {
      assert.ok(Math.abs(video[index].timestamp - sound[index].timestamp) < 35);
    }
  });
}

test('a marker on a later IDR slice cannot release the picture before its first macroblock', async (t) => {
  let flow = await videoFlow(t);
  flow.keyframe();
  let first = Buffer.of(0x65, 0x88, 0x84);
  let last = Buffer.of(0x65, 0x40, 0x84);
  flow.emit(last, 3000, true, { sequenceNumber: 2 });
  assert.equal(flow.media.length, 1);
  flow.emit(first, 3000, false, { sequenceNumber: 1 });
  assert.deepEqual(flow.media[1].nals, [first, last]);
  assert.equal(flow.transport.stats.media.videoReorder.latePackets ?? 0, 0);
});

test('a pending picture request belongs only to its original video track', async (t) => {
  let flow = await videoFlow(t);
  let transceiver = flow.peers[0].transceivers.find((entry) => entry.kind === 'video');
  let pending = Promise.withResolvers();
  let requests = [];
  transceiver.receiver = {
    sendRtcpPLI(ssrc) {
      requests.push(ssrc);
      return pending.promise;
    },
  };
  flow.keyframe();
  flow.transport.requestKeyframe();
  let track = { codec: { payloadType: 98 }, onReceiveRtp: event(), onReceiveRtcp: event() };
  transceiver.onTrack.emit(track);
  track.onReceiveRtp.emit(flow.packet(Buffer.of(0x41, 2), 9000, true, { ssrc: 11 }));
  assert.deepEqual(requests, [10, 11]);
  pending.resolve();
});

test('a fragmented IDR reordered across sequence rollover is sorted once at assembly', async (t) => {
  let flow = await videoFlow(t);
  flow.emit(flow.stap([flow.sps, flow.pps, Buffer.of(0x65, 0x81)]), 0, true, { sequenceNumber: 65500 });
  let sort = t.mock.method(flow.transport, 'sortJitterGroupPackets');
  for (let index = 0; index < 200; index++) {
    let n = index ^ 1;
    let header = n === 0 ? 0x85 : n === 199 ? 0x45 : 0x05;
    flow.emit(Buffer.of(0x7c, header, 0x81), 3000, n === 199, { sequenceNumber: (65501 + n) & 65535 });
  }
  assert.equal(flow.media.length, 2);
  assert.equal(flow.media[1].nals[0].length, 201);
  assert.equal(sort.mock.callCount(), 1);
});
