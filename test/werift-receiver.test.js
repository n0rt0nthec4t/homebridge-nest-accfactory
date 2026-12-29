// Exercise Werift media with local peers and synthetic Google signalling.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Event, RTCRtpCodecParameters, useTWCC, useTransportWideCC, useAudioLevelIndication, RtpPacket, RtpHeader } from 'werift';
import H265 from '../src/camera/h265.js';
import GrpcTransport from '../src/api/grpctransport.js';
import { importSource } from './helpers/import-source.js';
import { sequenceParameterSet } from './helpers/h264-fixtures.js';

let binding =
  'data:text/javascript,' +
  encodeURIComponent(
    [
      'import * as rtc from ' + JSON.stringify(import.meta.resolve('werift')) + ';',
      'export * from ' + JSON.stringify(import.meta.resolve('werift')) + ';',
      'export class RTCPeerConnection extends rtc.RTCPeerConnection {',
      '  constructor(options) { super({ ...options, iceServers: [], iceUseDefaultStunServer: false,',
      'iceInterfaceAddresses: { udp4: \'127.0.0.1\' } }); }',
      '}',
    ].join('\n'),
  );
let location = new URL('../src/camera/webrtc.js', import.meta.url);
let source = await readFile(location, 'utf8');
let { default: WebRTC } = await importSource(location, source.replace('from \'werift\'', 'from ' + JSON.stringify(binding)));
let { RTCPeerConnection } = await import(binding);

for (let codec of ['H264', 'H265']) {
  let hevc = codec === 'H265';
  let videoType = hevc ? 96 : 98;
  test('Werift camera receiver exchanges ' + codec + ', Opus and talkback with a real loopback peer', { timeout: 15000 }, async (t) => {
    let transportSequence = useTransportWideCC();
    let remote = new RTCPeerConnection({
      iceUseIpv4: true,
      iceUseIpv6: false,
      iceServers: [],
      iceUseDefaultStunServer: false,
      iceInterfaceAddresses: { udp4: '127.0.0.1' },
      bundlePolicy: 'max-bundle',
      filterProbePaddingOnReceiveRtp: true,
      codecs: {
        audio: [
          new RTCRtpCodecParameters({
            mimeType: 'audio/opus',
            clockRate: 48000,
            channels: 2,
            payloadType: 111,
            rtcpFeedback: [{ type: 'nack' }, useTWCC()],
            parameters: 'minptime=10;useinbandfec=1',
          }),
        ],
        video: [
          new RTCRtpCodecParameters({
            mimeType: 'video/' + codec,
            clockRate: 90000,
            payloadType: videoType,
            rtcpFeedback: [
              { type: 'ccm', parameter: 'fir' },
              { type: 'nack' },
              { type: 'nack', parameter: 'pli' },
              { type: 'goog-remb' },
              useTWCC(),
            ],
            parameters: hevc ? undefined : 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
          }),
          new RTCRtpCodecParameters({
            mimeType: 'video/rtx',
            clockRate: 90000,
            payloadType: videoType + 1,
            parameters: 'apt=' + videoType,
          }),
        ],
      },
      headerExtensions: { audio: [useAudioLevelIndication(), transportSequence], video: [transportSequence] },
    });

    let audio = remote.addTransceiver('audio', { direction: 'sendrecv' });
    let video = remote.addTransceiver('video', { direction: 'sendonly' });
    let sound = new Event();
    let received = new Event();
    remote.onTrack.subscribe((track) => track.onReceiveRtp.subscribe((packet) => sound.execute(packet.payload)));
    let commands = [];
    t.mock.method(GrpcTransport.prototype, 'command', async (prefix, service, method, message) => {
      commands.push(message.command ?? method);
      if (message.command === 'offer') {
        await remote.setRemoteDescription({ type: 'offer', sdp: message.sdp });
        await remote.setLocalDescription(await remote.createAnswer());
        return { status: 0, data: [{ responseType: 'answer', streamId: 'local', sdp: remote.localDescription.sdp }] };
      }
      return { status: 0 };
    });
    let camera = new WebRTC({
      uuid: 'local',
      allowHEVC: hevc,
      ffmpegDebug: true,
      apiAccess: { oauth2: 'fixture', accountUUID: 'fixture' },
      cameraIds: { googleDeviceId: 'local', streamingDeviceId: 'local' },
      consumer: { active: () => true, media: (item) => received.execute(item) },
    });
    t.after(async () => {
      await camera.shutdown();
      await remote.close();
    });
    await camera.open();
    assert.ok(remote.localDescription);
    if (remote.connectionState !== 'connected') {
      await remote.connectionStateChange.watch((state) => state === 'connected', 5000);
    }
    let sps = sequenceParameterSet({ widthMbs: 40, heightMbs: 23, crop: [0, 0, 0, 4] });
    let picture = Buffer.concat([Buffer.from([0x78, 0, sps.length]), sps, Buffer.from([0, 2, 0x68, 1, 0, 2, 0x65, 0x81])]);
    if (hevc === true) {
      let resource = await readFile(new URL('../src/res/Nest_camera_off.h265', import.meta.url));
      let headers = H265.getNALUnits(resource)
        .filter((unit) => unit.type >= 32 && unit.type <= 34)
        .map((unit) => unit.data);
      let units = [...headers, Buffer.of(38, 1, 0xaa)];
      picture = Buffer.concat([Buffer.of(96, 1), ...units.flatMap((unit) => [Buffer.of(unit.length >> 8, unit.length & 255), unit])]);
    }
    let opus = Buffer.of(248, 255, 254);
    for (let [track, payloadType, payload, kind] of [
      [video, videoType, picture, 'video'],
      [audio, 111, opus, 'audio'],
    ]) {
      let result = received.watch((item) => item.type === kind, 3000);
      await track.sender.sendRtp(
        new RtpPacket(new RtpHeader({ payloadType, sequenceNumber: 10, timestamp: 90000, marker: true }), payload),
      );
      let [item] = await result.catch(() => {
        throw new Error('Missing ' + kind + ' media');
      });
      if (kind === 'video') {
        assert.equal(item.keyFrame, true);
        assert.equal(item.codec, codec.toLowerCase());
        assert.equal(camera.state, WebRTC.STATE.READY);
      } else {
        assert.deepEqual(item.data, opus);
      }
    }
    let reply = sound.asPromise(3000);
    await camera.sendAudio(opus);
    assert.deepEqual(await reply, [opus]);
    await camera.close();
    let stats = camera.stats.webrtc;
    assert.ok(stats.bytesReceived > 0 && stats.bytesSent > 0);
    assert.ok(stats.packetsReceived > 0 && stats.packetsSent > 0);
    assert.deepEqual(commands, ['SendCameraViewIntent', 'offer', 'COMMAND_START', 'COMMAND_STOP', 'end']);
  });
}
