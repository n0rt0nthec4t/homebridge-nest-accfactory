// Exercise the installed Werift implementation over loopback, without camera or cloud access.
// Check bundled H264/Opus negotiation, media in both directions, DataChannel and asynchronous teardown.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import {
  Event, PictureLossIndication, RtcpPayloadSpecificFeedback, RTCPeerConnection, RTCRtpCodecParameters, RtpHeader, RtpPacket,
  TransportWideCC, useAudioLevelIndication, useTransportWideCC, useTWCC,
} from 'werift';

function peer() {
  let transportSequence = useTransportWideCC();
  return new RTCPeerConnection({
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
          mimeType: 'video/H264',
          clockRate: 90000,
          payloadType: 98,
          rtcpFeedback: [
            { type: 'ccm', parameter: 'fir' }, { type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'goog-remb' }, useTWCC(),
          ],
          parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
        }),
        new RTCRtpCodecParameters({ mimeType: 'video/rtx', clockRate: 90000, payloadType: 99, parameters: 'apt=98' }),
      ],
    },
    headerExtensions: { audio: [useAudioLevelIndication(), transportSequence], video: [transportSequence] },
  });
}

test('installed Werift negotiates camera codecs and closes its loopback transports', { timeout: 15000 }, async (context) => {
  let local = peer();
  let remote = peer();
  context.after(async () => {
    await Promise.all([local.close(), remote.close()]);
  });
  let received = new Event();
  let talkback = new Event();
  let messages = new Event();
  let trackStates = [];
  // Track callbacks must see the committed remote SDP before media arrives.
  // Werift 0.29.3 corrects this ordering without changing the core API defaults.
  local.onTrack.subscribe((track) => {
    trackStates.push({ kind: track.kind, sdp: local.remoteDescription?.sdp, state: local.signalingState });
    track.onReceiveRtp.subscribe((packet, extensions) => received.execute(track.kind, packet, extensions));
  });
  remote.onTrack.subscribe((track) => {
    trackStates.push({ kind: track.kind, sdp: remote.remoteDescription?.sdp, state: remote.signalingState });
    track.onReceiveRtp.subscribe((packet) => talkback.execute(track.kind, packet));
  });
  remote.onDataChannel.subscribe((channel) => channel.onMessage.subscribe((message) => messages.execute(message)));
  let channel = local.createDataChannel('webrtc-datachannel');
  let audio = local.addTransceiver('audio', { direction: 'sendrecv' });
  local.addTransceiver('video', { direction: 'recvonly' });
  await local.setLocalDescription(await local.createOffer());
  assert.match(local.localDescription.sdp, /a=rtpmap:98 H264\/90000/);
  assert.match(local.localDescription.sdp, /a=rtpmap:111 opus\/48000\/2/);
  remote.addTransceiver('audio', { direction: 'sendrecv' });
  remote.addTransceiver('video', { direction: 'sendonly' });
  await remote.setRemoteDescription(local.localDescription);
  await remote.setLocalDescription(await remote.createAnswer());
  await local.setRemoteDescription(remote.localDescription);
  assert.ok(trackStates.length > 0);
  for (let track of trackStates) {
    assert.equal(typeof track.sdp, 'string');
    assert.ok(track.sdp.includes('m=' + track.kind + ' '));
    assert.ok(['have-remote-offer', 'stable'].includes(track.state));
  }
  await Promise.all(
    [local, remote].map((connection) =>
      connection.connectionState === 'connected'
        ? undefined
        : connection.connectionStateChange.watch((state) => state === 'connected', 5000),
    ),
  );
  if (channel.readyState !== 'open') {
    await channel.stateChanged.watch((state) => state === 'open', 5000);
  }
  let message = messages.asPromise(3000);
  channel.send('camera-fixture');
  assert.deepEqual(
    await message.catch((error) => {
      throw new Error('DataChannel delivery failed', { cause: error });
    }),
    ['camera-fixture'],
  );

  let incomingVideo = received.watch((kind) => kind === 'video', 3000);
  let videoPayload = Buffer.from([0x65, 1, 2, 3]);
  let video = remote.getTransceivers().find((transceiver) => transceiver.kind === 'video');
  let feedback = video.sender.onRtcp.watch((packet) => packet.feedback instanceof TransportWideCC, 3000);
  await video.sender.sendRtp(
    new RtpPacket(new RtpHeader({ payloadType: 98, sequenceNumber: 10, timestamp: 90000, marker: true }), videoPayload),
  );
  let [, picture, extensions] = await incomingVideo;
  assert.deepEqual(picture.payload, videoPayload);
  let sequence = extensions[useTransportWideCC().uri];
  assert.equal(Number.isInteger(sequence), true);
  let [report] = await feedback;
  assert.equal(report.feedback.baseSequenceNumber, sequence);
  assert.equal(report.feedback.packetResults[0].received, true);

  // Exercise the receiver's actual SRTCP feedback path, which camera startup
  // and decoder recovery use rather than the data channel.
  let keyframeRequest = video.sender.onPictureLossIndication.asPromise(3000);
  let receiver = local.getTransceivers().find((transceiver) => transceiver.kind === 'video').receiver;
  assert.equal(receiver.pliNegotiation(video.sender.ssrc).allowed, true);
  let pli = new PictureLossIndication({ senderSsrc: receiver.rtcpSsrc, mediaSsrc: video.sender.ssrc });
  assert.ok((await receiver.dtlsTransport.sendRtcp([new RtcpPayloadSpecificFeedback({ feedback: pli })])) > 0);
  await keyframeRequest;

  // Camera audio is received independently of the outbound talkback sender.
  let cameraAudio = received.watch((kind) => kind === 'audio', 3000);
  let audioPayload = Buffer.from([0xf8, 0xff, 0xfe]);
  let remoteAudio = remote.getTransceivers().find((transceiver) => transceiver.kind === 'audio');
  await remoteAudio.sender.sendRtp(
    new RtpPacket(new RtpHeader({ payloadType: 111, sequenceNumber: 30, timestamp: 48000, marker: true }), audioPayload),
  );
  let [, sound, audioExtensions] = await cameraAudio;
  assert.deepEqual(sound.payload, audioPayload);
  assert.equal(audioExtensions[useTransportWideCC().uri], (sequence + 1) & 0xffff);
  assert.ok(receiver.receiverTWCC);
  assert.equal(audio.receiver.receiverTWCC, receiver.receiverTWCC);

  // Leave a hole in the shared transport sequence, then send a fragmented
  // picture. Confirm feedback crosses the gap and reaches the end of the burst.
  let missing = video.sender.dtlsTransport.allocateTransportWideSequence().wire;
  let last = (missing + 24) & 0xffff;
  let results = new Map();
  let complete = video.sender.onRtcp.watch((packet) => {
    if (packet.feedback instanceof TransportWideCC) {
      for (let result of packet.feedback.packetResults) {
        results.set(result.sequenceNumber, result.received);
      }
    }
    return results.has(last);
  }, 3000);
  for (let index = 1; index <= 24; index++) {
    let header = new RtpHeader({ payloadType: 98, sequenceNumber: 10 + index, timestamp: 93000, marker: index === 24 });
    let fragment = Buffer.alloc(1100);
    fragment[0] = 0x7c;
    fragment[1] = index === 1 ? 0x85 : index === 24 ? 0x45 : 0x05;
    await video.sender.sendRtp(new RtpPacket(header, fragment));
  }
  await complete;
  assert.equal(results.get(missing), false);
  for (let index = 1; index <= 24; index++) {
    assert.equal(results.get((missing + index) & 0xffff), true);
  }

  let incomingAudio = talkback.watch((kind) => kind === 'audio', 3000);

  // Pass the Opus packet directly, as the plugin does for talkback.
  await audio.sender.sendRtp(
    new RtpPacket(new RtpHeader({ payloadType: 111, sequenceNumber: 20, timestamp: 48000, marker: true }), audioPayload),
  );
  assert.deepEqual(
    (
      await incomingAudio.catch((error) => {
        throw new Error('Opus talkback delivery failed', { cause: error });
      })
    )[1].payload,
    audioPayload,
  );

  await Promise.all([local.close(), remote.close()]);
  assert.equal(local.connectionState, 'closed');
  assert.equal(remote.connectionState, 'closed');
  assert.equal(channel.readyState, 'closed');
  assert.equal(
    local.iceTransports.every((transport) => transport.state === 'closed'),
    true,
  );
  assert.equal(
    remote.iceTransports.every((transport) => transport.state === 'closed'),
    true,
  );
});
