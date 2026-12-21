// WebRTC
// Part of homebridge-nest-accfactory
//
// StreamTransport implementation for Google Nest WebRTC streams. Owns its Werift
// peer, Foyer signalling, ICE/DTLS-SRTP lifecycle, RTP frame assembly and recovery,
// plus Opus talkback. Account Observe traffic has a separate transport.
//
// Emits complete video groups with matching decoder configuration and compressed Opus frames.
// Jitter queues and synchronous recovery work stay bounded. Streamer owns retained
// media and output pacing; source timestamps are not delivery deadlines.
//
// ICE connectivity does not establish media readiness: a decodable keyframe does.
// Paired RTCP sender reports establish A/V timing; arrival time is an estimate until
// both reports exist, and synchronisation must never rewind either track.
//
// Code version 2026.12.21
// Mark Hulskamp
'use strict';

// Define external modules
import * as werift from 'werift';

// Define node.js modules
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { setInterval, clearInterval, setTimeout, clearTimeout } from 'node:timers';

// Define our modules
import StreamTransport from './streamtransport.js';
import { getProtoType } from '../protobuf.js';
import { createFoyerTransport } from '../api/homegraph.js';
import { getOpusPacketSamples } from 'werift/nonstandard';

// Define constants
import { __dirname, GOOGLE_HOME_FOYER_PREFIX } from '../consts.js';

// Foyer JoinStream action statuses. Keep unknown codes numeric in diagnostics.
const JOIN_STREAM_REASONS = {
  1: 'unknown',
  2: 'user',
  3: 'schedule',
  4: 'occupancy',
  5: 'safety',
  6: 'security',
  7: 'ecosystem',
  8: 'charging',
  10: 'standby',
  11: 'privacy switch',
  12: 'thermal override',
  13: 'device updating',
  14: 'used by Duo',
  15: 'battery override',
  16: 'unmounted',
  17: 'battery fault',
  18: 'factory reset',
  19: 'setup power check',
  20: 'automation',
  100: 'unreachable',
  101: 'uninitialised',
  102: 'rebooting',
  103: 'upgrading',
  104: 'scheduled down',
};

const EXTEND_INTERVAL = 30000; // Send extend command to Google Home Foyer every this period for active streams
const RTP_SEQUENCE_WRAP = 0x10000; // For wrapping sequence calculations
const RTP_SEQUENCE_MASK = 0xffff; // 16-bit RTP sequence number mask
const RTP_TIMESTAMP_MASK = 0x100000000; // 32-bit RTP timestamp wrap mask
const RTP_TIMESTAMP_MAX_DELTA = 0x7fffffff; // Max positive delta for timestamp comparison
const RTP_PACKET_HEADER_SIZE = 12; // RTP packet header size in bytes
const RTP_H265_VIDEO_PAYLOAD_TYPE = 96; // HEVC primary payload
const RTP_H265_VIDEO_RTX_PAYLOAD_TYPE = 97;
const RTP_H264_VIDEO_PAYLOAD_TYPE = 98; // H.264 video payload type
const RTP_H264_VIDEO_RTX_PAYLOAD_TYPE = 99; // H.264 RTX payload type for retransmissions
const RTP_OPUS_AUDIO_PAYLOAD_TYPE = 111; // Opus audio payload type
const KEYFRAME_PLAYBACK_BASE_MS = 2500; // Initial incomplete keyframe deadline during playback
const KEYFRAME_MAX_ASSEMBLY_MS = 4000; // Startup allowance and absolute cap for progressing playback keyframes
const KEYFRAME_BLOCKING_MAX_ASSEMBLY_MS = 900; // Inactivity limit when an incomplete keyframe blocks newer groups
const KEYFRAME_DEFAULT_BYTES = 2 * 1024 * 1024; // Startup allowance before source resolution/bitrate is known
const KEYFRAME_MAX_BYTES = 4 * 1024 * 1024; // Absolute bound for unusually large high-resolution keyframes
const KEYFRAME_BYTES_PER_PIXEL = 0.5; // Conservative compressed-keyframe allowance derived from learned resolution
const KEYFRAME_BITRATE_SECONDS = 4; // Allow a keyframe burst up to four seconds of the learned average bitrate
const VIDEO_SILENCE_MS = 1000; // Ask for a picture before the HomeKit two-second stall warning.
const STALLED_TIMEOUT = 10000; // Time with no playback packets before we consider stream stalled and attempt restart
const CLOCK_SYNC_MAX_ADJUSTMENT_MS = 10000; // Allow startup skew, but never apply a correction beyond the source stall allowance.
// Allow delayed Opus packets to arrive within the existing 300 ms playout headroom.
const AUDIO_RTP_REORDER_DELAY_MS = 150;
const AUDIO_RTP_REORDER_MAX_PACKETS = 64; // Bound audio RTP reorder queue
const VIDEO_RTP_REORDER_DELAY_MS = 250; // Hold video RTP briefly so reordered fragments/RTX can arrive before fragment assembly
const VIDEO_RTP_REORDER_MAX_PACKETS = 4096; // Bound video RTP queue while allowing a fragmented 4MiB keyframe plus packet overhead
const VIDEO_RTP_DRAIN_MAX_GROUPS = 8; // Bound synchronous video jitter release work per callback
const VIDEO_RTP_DRAIN_MAX_PACKETS = 128; // Bound synchronous video assembly work per callback
const KEYFRAME_REQUEST_INTERVAL_MS = 1500; // Normal interval between keyframe requests
const PLAYBACK_REQUEST_LIMIT = 3; // Include the initial request and allow two follow-ups per interruption
const KEYFRAME_IDLE_MS = 2 * VIDEO_RTP_REORDER_DELAY_MS; // Give reordered fragments two jitter windows before requesting another picture
const STARTUP_KEYFRAME_REQUEST_MAX_MS = 12000; // Bound startup retries so slow sources do not spam RTCP forever
const VIDEO_REMB_BITRATE = 4_000_000; // Raise the sender's conservative startup estimate while keyframes are requested

// WebRTC object
export default class WebRTC extends StreamTransport {
  static TALKBACK_CODEC = StreamTransport.CODEC_TYPE.OPUS;

  token = undefined; // oauth2 token
  fieldTest = undefined;

  // Internal data only for this class
  #grpcTransport = undefined; // Shared protobuf/gRPC client for Google Home Foyer APIs
  #streamId = undefined; // Stream ID
  #streamingDeviceId = undefined; // PHX resource ID used by JoinStream
  #googleHomeDeviceUUID = undefined; // Normal Nest/Google protobuf device ID translated to a Google Foyer device ID
  #accountUUID = undefined; // Stable account scope for pooled signalling connections.
  #peerConnection = undefined;
  #allowHEVC = false;
  #videoTransceiver = undefined;
  #audioTransceiver = undefined;
  #extendTimer = undefined; // Stream extend timer
  #stalledTimer = undefined; // One watchdog for startup, recovery and stalled playback
  #lastPacketAt = undefined; // Last playback packet receipt time in ms
  #lastVideoFrameAt = undefined; // Watchdog start or last accepted video frame, independent of audio activity.
  #closeTask = undefined; // Concurrent teardown requests wait for the same peer.
  #clockSync = undefined; // Last paired report times and any unconfirmed change in A/V alignment.
  #clockSyncRejected = false; // Log an unusable sender-report relationship only once per source pair.
  #tracks = { audio: {}, video: {}, talkback: {} }; // Track state for audio and video

  constructor(options = {}) {
    super(options);

    // Setup WebRTC-specific codec defaults; StreamTransport owns the shared media shape.
    this.#allowHEVC = options.allowHEVC === true;
    this.video.codecPending = this.#allowHEVC;
    this.video.codec = StreamTransport.CODEC_TYPE.H264;
    this.video.clockRate = 90000;
    this.audio.codec = StreamTransport.CODEC_TYPE.OPUS;
    this.audio.sampleRate = 48000;
    this.audio.channels = 2;
    this.audio.frameDuration = 20;
    // FFmpeg still expects the advertised audio track during local fallback
    // video. A valid 20 ms Opus silence packet lets it start without a source.
    this.audio.blank = Buffer.from([0xf8, 0xff, 0xfe]);
    this.talkback.codec = WebRTC.TALKBACK_CODEC;
    this.talkback.sampleRate = 48000;
    this.talkback.channels = 2;

    this.update(options);
  }

  // Class functions
  async doOpen() {
    if (this.connecting === true || this.#closeTask !== undefined || this.#peerConnection !== undefined) {
      return;
    }

    this.video.codecPending = this.#allowHEVC;
    this.stats.webrtc = undefined;
    this.#streamId = undefined;
    this.#tracks = { audio: {}, video: {}, talkback: {} };

    // Both the Google UUID and stream signalling ID must resolve to this camera.
    // Without this mapping we cannot start streaming or recording.
    if (typeof this.#googleHomeDeviceUUID !== 'string' || this.#googleHomeDeviceUUID === '' || this.#streamingDeviceId === undefined) {
      this?.log?.debug?.('Google Home camera IDs not resolved for uuid "%s"', this.uuid);
      this.setState(StreamTransport.STATE.CLOSED, { reason: 'google-device-id-missing' });
      return;
    }

    // Keep the original H264 offer when the consumer cannot receive HEVC.
    let videoFeedback = [{ type: 'ccm', parameter: 'fir' }, { type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'goog-remb' }];
    let peerConnection = new werift.RTCPeerConnection({
      iceUseIpv4: true,
      iceUseIpv6: false,
      bundlePolicy: 'max-bundle',
      // Added in Werift 0.27 (default false): remove padding and compact media sequences
      // so padding cannot look like lost video fragments.
      filterProbePaddingOnReceiveRtp: true,
      codecs: {
        audio: [
          new werift.RTCRtpCodecParameters({
            mimeType: 'audio/opus',
            clockRate: 48000,
            channels: 2,
            rtcpFeedback: [{ type: 'nack' }],
            parameters: 'minptime=10;useinbandfec=1',
            payloadType: RTP_OPUS_AUDIO_PAYLOAD_TYPE,
          }),
        ],
        video: [
          ...(this.#allowHEVC === true ? [
            new werift.RTCRtpCodecParameters({
              mimeType: 'video/H265',
              clockRate: 90000,
              rtcpFeedback: videoFeedback,
              payloadType: RTP_H265_VIDEO_PAYLOAD_TYPE,
            }),
            new werift.RTCRtpCodecParameters({
              mimeType: 'video/rtx',
              clockRate: 90000,
              parameters: 'apt=' + RTP_H265_VIDEO_PAYLOAD_TYPE,
              payloadType: RTP_H265_VIDEO_RTX_PAYLOAD_TYPE,
            }),
          ] : []),
          new werift.RTCRtpCodecParameters({
            mimeType: 'video/H264',
            clockRate: 90000,
            rtcpFeedback: videoFeedback,
            parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
            payloadType: RTP_H264_VIDEO_PAYLOAD_TYPE,
          }),
          new werift.RTCRtpCodecParameters({
            mimeType: 'video/rtx',
            clockRate: 90000,
            parameters: 'apt=' + RTP_H264_VIDEO_PAYLOAD_TYPE,
            payloadType: RTP_H264_VIDEO_RTX_PAYLOAD_TYPE,
          }),
        ],
      },
      headerExtensions: {
        audio: [werift.useAudioLevelIndication()],
      },
    });

    this.#peerConnection = peerConnection;
    this.setState(StreamTransport.STATE.CONNECTING);

    peerConnection.onDataChannel.subscribe((channel) => {
      if (this.#peerConnection === peerConnection && channel.label === 'lms_notifications') {
        this.#watchNotifications(channel);
      }
    });
    peerConnection.createDataChannel('webrtc-datachannel');

    this.#audioTransceiver = peerConnection.addTransceiver('audio', {
      direction: 'sendrecv',
    });

    this.#videoTransceiver = peerConnection.addTransceiver('video', {
      direction: 'recvonly',
    });

    // Create our SDP offer and send it to Google Home Foyer.
    // If accepted, we will get an SDP answer back plus a streamId for later extend/end/talkback calls.
    let [homeFoyerResponse, webRTCOffer] = await Promise.all([
      this.#grpcTransport.command(GOOGLE_HOME_FOYER_PREFIX, 'CameraService', 'SendCameraViewIntent', {
        request: [{ googleDeviceId: { googleUuid: this.#googleHomeDeviceUUID }, command: 'VIEW_INTENT_START' }],
      }),
      peerConnection.createOffer().then(async (offer) => {
        await peerConnection.setLocalDescription(offer);
        return peerConnection.localDescription ?? offer;
      }),
    ]);

    if (this.#peerConnection !== peerConnection) {
      return;
    }

    if (homeFoyerResponse?.status !== 0) {
      this?.log?.debug?.('Request to start camera viewing was not accepted for uuid "%s"', this.uuid);
      await this.close('view-intent-failed');
      return;
    }

    homeFoyerResponse = await this.#grpcTransport.command(GOOGLE_HOME_FOYER_PREFIX, 'CameraService', 'JoinStream', {
      command: 'offer',
      deviceId: this.#streamingDeviceId,
      local: false, // Keep local requests disabled while their A/V clock alignment is investigated.
      streamContext: 'STREAM_CONTEXT_DEFAULT',
      initialPlaybackState: 'INITIAL_PLAYBACK_STATE_PLAYING',
      // Learn the actual source dimensions from the received stream.
      requestedVideoResolution: 'VIDEO_RESOLUTION_QUAD_HIGH',
      // setLocalDescription() gathers ICE candidates and updates the peer's SDP.
      // The earlier createOffer() value does not contain those candidates.
      sdp: webRTCOffer.sdp,
    });

    if (this.#peerConnection !== peerConnection) {
      return;
    }

    // Foyer can report an action rejection inside a successful gRPC answer.
    let joinStatus = homeFoyerResponse?.data?.[0]?.joinStreamStatus ?? 0;
    if (
      homeFoyerResponse?.status !== 0 ||
      joinStatus !== 0 ||
      homeFoyerResponse?.data?.[0]?.responseType !== 'answer' ||
      homeFoyerResponse?.data?.[0]?.streamId === undefined ||
      homeFoyerResponse?.data?.[0]?.sdp === undefined
    ) {
      this?.log?.debug?.(
        'WebRTC offer was not agreed with remote for uuid "%s". gRPC status: %s, join status: %s',
        this.uuid,
        homeFoyerResponse?.status,
        JOIN_STREAM_REASONS[joinStatus] === undefined ? joinStatus : joinStatus + ' (' + JOIN_STREAM_REASONS[joinStatus] + ')',
      );

      await this.close('offer-rejected');
      return;
    }

    // Use the answer's private candidates as the existing signal for local access.
    // Requesting local access alone does not mean Google offered a LAN endpoint.
    let localAccessGranted =
      /a=candidate:.* (10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+|fd[0-9a-f]{2}:[0-9a-f:]+)/i.test(
        homeFoyerResponse.data[0].sdp || '',
      ) === true;

    // Track subscription callbacks feed the media-specific assembly paths.
    // Audio remains native Opus; video is assembled into complete access units.
    // Track and RTP callbacks retain their peer owner across asynchronous teardown.
    this.#audioTransceiver?.onTrack?.subscribe?.((track) => {
      if (this.#peerConnection !== peerConnection) {
        return;
      }
      this.#handlePlaybackBegin(StreamTransport.MEDIA_TYPE.AUDIO);
      let clock = this.#tracks.audio.clock;
      track.onReceiveRtcp?.subscribe?.((packet) => {
        if (this.#peerConnection === peerConnection && this.#tracks.audio.clock === clock) {
          this.#handleSenderReport('audio', packet);
        }
      });

      track.onReceiveRtp.subscribe((rtpPacket) => {
        if (
          this.#peerConnection !== peerConnection ||
          this.#tracks.audio.clock !== clock ||
          track.codec.payloadType !== RTP_OPUS_AUDIO_PAYLOAD_TYPE
        ) {
          // Ignore retired peers and unsupported audio payload types.
          return;
        }

        this.#handlePlaybackAudioPacket(rtpPacket);
      });
    });

    // An answer can retain both codecs. Report each primary payload once per
    // peer, using the packet header even when the track defaults to another codec.
    let accepted = new Map();
    // Bind once per peer, whether the choice is fixed, negotiated in SDP or
    // deferred until the first primary packet. onTrack can run before the answer.
    let selectVideo = (codec) => {
      let video = this.#tracks.video;
      let hevc = codec === StreamTransport.CODEC_TYPE.H265;
      video.Codec = StreamTransport.VIDEO_CODECS.get(codec);
      video.headers = Object.values(video.Codec.PARAMETER_SETS);
      video.id = hevc === true ? RTP_H265_VIDEO_PAYLOAD_TYPE : RTP_H264_VIDEO_PAYLOAD_TYPE;
      video.rtxId = hevc === true ? RTP_H265_VIDEO_RTX_PAYLOAD_TYPE : RTP_H264_VIDEO_RTX_PAYLOAD_TYPE;
      if (this.video.codecPending === true) {
        this.video.codec = codec;
        this.video.codecPending = false;
        this.consumer?.videoCodec?.(codec);
      }
    };
    if (this.video.codecPending === false) {
      selectVideo(this.video.codec);
    }
    let reportedH265 = false;
    let reportedH264 = false;
    this.#videoTransceiver?.onTrack?.subscribe?.((track) => {
      if (this.#peerConnection !== peerConnection) {
        return;
      }
      this.#handlePlaybackBegin(StreamTransport.MEDIA_TYPE.VIDEO);
      let clock = this.#tracks.video.clock;
      track.onReceiveRtcp?.subscribe?.((packet) => {
        if (this.#peerConnection === peerConnection && this.#tracks.video.clock === clock) {
          this.#handleSenderReport('video', packet);
        }
      });

      track.onReceiveRtp.subscribe((rtpPacket, extensions, info) => {
        if (this.#peerConnection !== peerConnection || this.#tracks.video.clock !== clock) {
          return;
        }

        let payloadType = rtpPacket?.header?.payloadType;
        if (this.video.codecPending === true) {
          // A dual-codec answer leaves the sender's choice open. RTX and empty
          // probe packets cannot select a decoder for the entire connection.
          let codec = accepted.get(payloadType);
          if (codec === undefined || Buffer.isBuffer(rtpPacket.payload) === false || rtpPacket.payload.length === 0) {
            return;
          }
          selectVideo(codec);
        }
        if (payloadType === RTP_H265_VIDEO_PAYLOAD_TYPE && reportedH265 === false) {
          reportedH265 = true;
          this.log?.debug?.('WebRTC received H265 (PT %d) for "%s"', payloadType, this.uuid);
        } else if (payloadType === RTP_H264_VIDEO_PAYLOAD_TYPE && reportedH264 === false) {
          reportedH264 = true;
          this.log?.debug?.('WebRTC received H264 (PT %d) for "%s"', payloadType, this.uuid);
        }
        // Only the codec bound to this source can enter its jitter buffer.
        let video = this.#tracks.video;
        if (payloadType !== video.id && payloadType !== video.rtxId) {
          return;
        }
        // Werift normally restores RTX to the original media payload before delivery.
        let retransmission = info?.type === 'retransmission' || payloadType === video.rtxId;
        if (retransmission === true) {
          this.recordVideoReorder('retransmissions');
        }
        this.#handlePlaybackVideoPacket(rtpPacket, retransmission);
      });
    });

    this.#streamId = homeFoyerResponse.data[0].streamId;

    await peerConnection?.setRemoteDescription?.({
      type: 'answer',
      sdp: homeFoyerResponse.data[0].sdp,
    });

    // SDP setup can finish after close or replacement. Only the current peer
    // may subscribe to ICE changes and own the stream-extension timer.
    if (this.#peerConnection !== peerConnection) {
      return;
    }

    // Use Werift's negotiated codecs and log only known labels, never the SDP.
    for (let codec of this.#videoTransceiver.codecs) {
      if (this.#allowHEVC === true && codec.payloadType === RTP_H265_VIDEO_PAYLOAD_TYPE && codec.mimeType.toLowerCase() === 'video/h265') {
        accepted.set(codec.payloadType, StreamTransport.CODEC_TYPE.H265);
      } else if (codec.payloadType === RTP_H264_VIDEO_PAYLOAD_TYPE && codec.mimeType.toLowerCase() === 'video/h264') {
        accepted.set(codec.payloadType, StreamTransport.CODEC_TYPE.H264);
      }
    }
    this.log?.debug?.(
      'WebRTC offered %s for "%s". Answer accepted %s',
      this.#allowHEVC === true ? 'H265, H264' : 'H264',
      this.uuid,
      [...accepted.values()].join(', ').toUpperCase() || 'neither',
    );
    if (accepted.size === 0) {
      await this.close();
      return false;
    }
    if (accepted.size === 1 && this.video.codecPending === true) {
      selectVideo(accepted.values().next().value);
    }

    // Werift handles video NACKs internally. Use the answered Opus feedback,
    // never the local offer or a parameterised video request such as nack pli.
    let { currentDirection, codecs, receiver } = this.#audioTransceiver;
    let opus = codecs.find((codec) =>
      codec.payloadType === RTP_OPUS_AUDIO_PAYLOAD_TYPE && codec.mimeType.toLowerCase() === 'audio/opus',
    );
    let audioNack =
      (currentDirection === 'sendrecv' || currentDirection === 'recvonly') &&
      opus?.rtcpFeedback.some((feedback) => feedback.type.toLowerCase() === 'nack' && feedback.parameter === undefined) === true;
    if (audioNack === true) {
      // The track removes probe padding and renumbers packets. Feedback must
      // use the original sequence on the authenticated, bundled RTP transport.
      let audio = this.#tracks.audio;
      let dtls = receiver.dtlsTransport;
      audio.feedback = dtls.onRtp.subscribe(({ header }) => {
        if (header.payloadType !== RTP_OPUS_AUDIO_PAYLOAD_TYPE || header.ssrc !== audio.ssrc || this.#peerConnection !== peerConnection) {
          return;
        }

        let previous = audio.jitter.wireSequence;
        let delta = previous === undefined ? 1 : (header.sequenceNumber - previous) & RTP_SEQUENCE_MASK;
        if (delta === 0 || delta >= RTP_SEQUENCE_WRAP / 2) {
          return;
        }
        audio.jitter.wireSequence = header.sequenceNumber;

        // Ask once per gap. One RTCP NACK entry covers a packet ID and 16 following bits.
        let missing = delta - 1;
        if (missing === 0 || missing > 17) {
          return;
        }
        let lost = Array.from({ length: missing }, (_, index) => (previous + index + 1) & RTP_SEQUENCE_MASK);
        let feedback = new werift.GenericNack({ senderSsrc: receiver.rtcpSsrc, mediaSourceSsrc: header.ssrc, lost });
        dtls.sendRtcp([new werift.RtcpTransportLayerFeedback({ feedback })]).catch(() => {
          this.log?.debug?.('Unable to send WebRTC Opus NACK for "%s"', this.uuid);
        });
      });
    }

    // A negotiated peer can remain silent indefinitely, even with connected ICE.
    this.#startStallTimer(peerConnection);

    // Monitor connection status. ICE "connected" means transport is ready,
    // not that media has actually started. Actual source readiness is promoted
    // later on the first decodable keyframe. Subsequent ICE events must not
    // downgrade an already media-ready source and stop downstream playout.
    // ICE checking is still negotiation and must not stamp connectedAt.
    peerConnection.iceConnectionStateChange.subscribe(() => {
      if (this.#peerConnection !== peerConnection) {
        return;
      }

      let state = peerConnection?.iceConnectionState;

      if (state === 'connected' || state === 'completed') {
        if (this.connected !== true && this.ready !== true) {
          this.setState(StreamTransport.STATE.CONNECTED);
        }
        return;
      }

      if (
        (state === 'failed' || state === 'disconnected' || (state === 'closed' && this.hasConsumers() === true)) &&
        this.closing !== true &&
        this.closed !== true &&
        this.reconnecting !== true
      ) {
        this?.log?.debug?.('WebRTC ICE state "%s" for uuid "%s", requesting reconnect', state, this.uuid);
        this.#requestReconnect('ice-' + state);
      }
    });

    // Periodically extend the active stream only when we do not have local access.
    // Local streams are expected to remain valid without needing explicit extend requests.
    if (localAccessGranted !== true) {
      this.#extendTimer = setInterval(async () => {
        if (
          this.#grpcTransport !== undefined &&
          this.ready === true &&
          this.#streamId !== undefined &&
          this.#googleHomeDeviceUUID !== undefined
        ) {
          let extendResponse = await this.#grpcTransport.command(GOOGLE_HOME_FOYER_PREFIX, 'CameraService', 'JoinStream', {
            command: 'extend',
            deviceId: this.#streamingDeviceId,
            streamId: this.#streamId,
          }).catch(() => undefined);

          // A delayed reply belongs to the peer that issued it, never its replacement.
          if (this.#peerConnection !== peerConnection) {
            return;
          }

          if (extendResponse?.data?.[0]?.streamExtensionStatus !== 'STATUS_STREAM_EXTENDED') {
            this?.log?.debug?.('Error occurred while requesting stream extension for uuid "%s"', this.uuid);
            this.#requestReconnect('extend-failed');
          }
        }
      }, EXTEND_INTERVAL);
    }
  }

  // Google reports camera ingress separately from delivery to this peer.
  // Only a failed stream retires the peer. A stalled ingress can resume on its own.
  #watchNotifications(channel) {
    let type = getProtoType(path.join(__dirname, 'protobuf/googlehome/foyer.proto'), GOOGLE_HOME_FOYER_PREFIX + 'LiveViewNotification');
    if (type === undefined) {
      return;
    }

    let failed = type.nested.StreamState.values.STREAM_FAILED;
    let video = this.#tracks.video;
    video.notifications?.unSubscribe();
    video.google = undefined;
    let sequence = 0n;
    let subscription = channel.onMessage.subscribe((data) => {
      if (video.notifications !== subscription || Buffer.isBuffer(data) === false || data.length > 65536) {
        return;
      }

      let viewport = undefined;
      let status = undefined;
      try {
        let message = type.decode(data);
        let next = BigInt(message.sequence.toString());
        if (next <= sequence || message.viewports.length !== 1) {
          return;
        }
        viewport = message.viewports[0];
        if (Object.keys(viewport).length === 0) {
          return;
        }
        if (this.ffmpegDebug === true) {
          status = type.toObject(message, { longs: String, enums: String }).viewports[0];
        }
        sequence = next;
      } catch {
        // Ignore malformed messages without logging their contents.
        return;
      }

      if (status !== undefined) {
        let previous = video.google?.status;
        video.google = { status, receivedAt: Date.now() };
        if (
          previous?.streamState !== status.streamState ||
          previous?.ingressState !== status.ingressState ||
          previous?.failureReason !== status.failureReason ||
          previous?.keyframe?.ingressPending !== status.keyframe?.ingressPending ||
          previous?.keyframe?.egressPending !== status.keyframe?.egressPending
        ) {
          this.log?.debug?.('WebRTC Google stream status for uuid "%s": %j', this.uuid, status);
        }
      }
      if (viewport.streamState === failed) {
        this.#requestReconnect('google-stream-failed');
      }
    });
    video.notifications = subscription;
  }

  async doClose(reason = undefined) {
    // Only the first close owns teardown. A subsequent stop cancels the retry
    // even when a replacement account still has active consumers.
    if (this.#closeTask !== undefined && this.reconnecting === true) {
      this.setState(StreamTransport.STATE.CLOSING);
    }
    this.#closeTask ??= this.#closePeer(reason);
    return this.#closeTask;
  }

  async #closePeer(reason) {
    let closingPeerConnection = this.#peerConnection;
    let closingStreamId = this.#streamId;
    let closingDeviceId = this.#streamingDeviceId;
    let closingGoogleDeviceId = this.#googleHomeDeviceUUID;
    let closingTalk = this.#tracks.talkback;

    try {
      // Capture final counters before detaching the peer. Callbacks from the
      // old session fail the ownership check as soon as teardown starts.
      let diagnostics = this.refreshDiagnostics();
      this.#peerConnection = undefined;
      this.#tracks.audio.feedback?.unSubscribe();
      this.#tracks.video.notifications?.unSubscribe();
      this.#tracks.video.notifications = undefined;
      if (this.reconnecting !== true) {
        this.setState(StreamTransport.STATE.CLOSING);
      }

      clearInterval(this.#extendTimer);
      clearInterval(this.#stalledTimer);
      clearTimeout(this.#tracks.audio.drainTimer);
      this.#tracks.audio.drainTimer = undefined;
      clearTimeout(this.#tracks.video.drainTimer);
      this.#extendTimer = undefined;
      this.#stalledTimer = undefined;
      this.#lastPacketAt = undefined;

      await diagnostics;
      // Streamer has already retired the previous timeline on reconnect.
      if (this.reconnecting !== true) {
        this.#drainPlaybackVideoJitterBuffer(true);
      }
      this.#lastVideoFrameAt = undefined;

      // Clear media/talkback track state before closing remote transport.
      // This lets any in-flight callbacks naturally no-op while shutdown continues.
      this.#tracks = { audio: {}, video: {}, talkback: {} };
      this.#clockSync = undefined;
      this.#clockSyncRejected = false;

      if (closingTalk.stopping !== undefined) {
        await closingTalk.stopping;
      } else if (closingStreamId !== undefined && closingTalk.rtp !== undefined) {
        await this.#grpcTransport.command(GOOGLE_HOME_FOYER_PREFIX, 'CameraService', 'SendTalkback', {
          googleDeviceId: {
            value: closingGoogleDeviceId,
          },
          streamId: closingStreamId,
          command: 'COMMAND_STOP',
        });
      }

      if (closingStreamId !== undefined) {
        // Tell remote to end the stream session
        await this.#grpcTransport.command(GOOGLE_HOME_FOYER_PREFIX, 'CameraService', 'JoinStream', {
          command: 'end',
          deviceId: closingDeviceId,
          streamId: closingStreamId,
          endStreamReason: 'REASON_USER_EXITED_SESSION',
        });
      }
    } finally {
      // Always retire the local peer, even if the remote session could not be ended.
      try {
        await closingPeerConnection?.close?.();
      } catch {
        // An already disconnected peer may reject close.
      }

      if (this.#streamId === closingStreamId) {
        this.#streamId = undefined;
      }

      this.#videoTransceiver = undefined;
      this.#audioTransceiver = undefined;
      this.video.codecPending = this.#allowHEVC;
      this.#closeTask = undefined;
      if (
        closingPeerConnection !== undefined &&
        this.reconnecting === true &&
        this.hasConsumers() === true &&
        typeof this.consumer.reconnect === 'function'
      ) {
        this.consumer.reconnect();
      } else {
        this.setState(StreamTransport.STATE.CLOSED, { reason });
      }
    }
  }

  // Release the retained gRPC connection after Streamer has closed the media transport.
  // Ordinary stream stops and reconnects keep this connection attached.
  async shutdown() {
    this.#grpcTransport?.release();
  }

  async refreshDiagnostics() {
    let peerConnection = this.#peerConnection;
    let report = undefined;
    let stats = [];
    let transport = undefined;
    let candidatePair = undefined;
    let localCandidate = undefined;
    let remoteCandidate = undefined;
    let inbound = {};
    let now = Date.now();
    let tracks = this.#tracks;

    if (peerConnection === undefined || typeof peerConnection?.getStats !== 'function') {
      return this.stats.webrtc;
    }

    if (Number.isFinite(this.stats?.webrtc?.capturedAt) === true && now - this.stats.webrtc.capturedAt < 1000) {
      return this.stats.webrtc;
    }

    try {
      report = await peerConnection.getStats();
      if (this.#tracks !== tracks) {
        return;
      }
      stats = Array.from(report?.values?.() ?? []);
      transport = stats.find((entry) => entry?.type === 'transport');
      candidatePair =
        (typeof transport?.selectedCandidatePairId === 'string' ? report.get(transport.selectedCandidatePairId) : undefined) ??
        stats.find((entry) => entry?.type === 'candidate-pair' && (entry?.nominated === true || entry?.state === 'succeeded'));
      localCandidate = report.get(candidatePair?.localCandidateId);
      remoteCandidate = report.get(candidatePair?.remoteCandidateId);

      for (let entry of stats) {
        if (entry?.type === 'inbound-rtp' && (entry?.kind === 'video' || entry?.kind === 'audio')) {
          inbound[entry.kind] = {
            packets: entry.packetsReceived ?? 0,
            bytes: entry.bytesReceived ?? 0,
            lost: entry.packetsLost ?? 0,
            jitterMs: Number.isFinite(entry.jitter) === true ? Math.round(entry.jitter * 100000) / 100 : undefined,
            nacks: entry.nackCount ?? 0,
            plis: entry.pliCount ?? 0,
          };
        }
      }

      this.stats.webrtc = {
        capturedAt: now,
        iceConnectionState: peerConnection.iceConnectionState,
        dtlsState: transport?.dtlsState,
        candidatePair: {
          state: candidatePair?.state,
          protocol: localCandidate?.protocol ?? remoteCandidate?.protocol,
          localType: localCandidate?.candidateType,
          remoteType: remoteCandidate?.candidateType,
          roundTripTimeMs:
            Number.isFinite(candidatePair?.currentRoundTripTime) === true
              ? Math.round(candidatePair.currentRoundTripTime * 100000) / 100
              : undefined,
          consentExpiredAt: candidatePair?.consentExpiredTimestamp,
        },
        inbound: inbound,
      };
    } catch (error) {
      this?.log?.debug?.('Unable to collect WebRTC stats for uuid "%s": %s', this.uuid, error?.message || String(error));
    }

    return this.stats.webrtc;
  }

  doUpdate(options = {}) {
    let oldAccount = this.#accountUUID;
    let oldFieldTest = this.fieldTest;
    let newToken = undefined;
    let newUuid = undefined;
    let hadToken = typeof this.token === 'string' && this.token !== '';
    let hadUuid = typeof this.uuid === 'string' && this.uuid !== '';

    // Validate options object.
    if (typeof options !== 'object' || options === null) {
      return;
    }

    // Streamer supplies account credentials and resolved IDs; omitted options retain their values.
    newUuid = typeof options?.uuid === 'string' && options.uuid !== '' ? options.uuid : undefined;
    newToken = typeof options?.apiAccess?.oauth2 === 'string' && options.apiAccess.oauth2 !== '' ? options.apiAccess.oauth2 : undefined;

    // Update device UUID used for logging/signalling.
    // Avoid logging on initial assignment since this may be the first update()
    // call used to populate transport state from the parent device.
    if (typeof newUuid === 'string' && newUuid !== this.uuid) {
      if (hadUuid === true && this.hasConsumers() === true) {
        this?.log?.debug?.('Google Home device UUID has changed for uuid "%s" to "%s" while WebRTC session is active.', this.uuid, newUuid);
      }

      this.uuid = newUuid;

      // UUID changed, so cached Google Foyer mapping is no longer valid.
      this.#streamingDeviceId = undefined;
      this.#googleHomeDeviceUUID = undefined;
    }

    // Update OAuth2 access token.
    // Avoid logging on initial assignment since token refreshes are normal when
    // there are no active consumers.
    if (typeof newToken === 'string' && newToken !== this.token) {
      if (hadToken === true && this.hasConsumers() === true) {
        this?.log?.debug?.('OAuth2 token has changed for uuid "%s" while WebRTC session is active. Updating stored token.', this.uuid);
      }

      this.token = newToken;
    }

    // Only update field test mode when explicitly supplied.
    // This allows partial update() calls without accidentally changing behaviour.
    if (typeof options?.fieldTest === 'boolean') {
      this.fieldTest = options.fieldTest === true;
    }
    if (typeof options.apiAccess?.accountUUID === 'string') {
      this.#accountUUID = options.apiAccess.accountUUID;
    }
    if (oldAccount !== this.#accountUUID || oldFieldTest !== this.fieldTest) {
      this.#googleHomeDeviceUUID = undefined;
      this.#streamingDeviceId = undefined;
    }
    if (options.cameraIds !== undefined) {
      this.#googleHomeDeviceUUID = options.cameraIds?.googleDeviceId;
      this.#streamingDeviceId = options.cameraIds?.streamingDeviceId;
    }
    // Keep this camera's own client reference; GrpcTransport shares the account's
    // HTTP/2 session. Changing account/endpoint releases only the previous reference.
    if (this.#grpcTransport === undefined || oldAccount !== this.#accountUUID || oldFieldTest !== this.fieldTest) {
      this.#grpcTransport?.release();
      this.#grpcTransport = createFoyerTransport({
        log: this.log,
        uuid: this.#accountUUID,
        fieldTest: this.fieldTest,
        getAuthHeader: () => (typeof this.token === 'string' && this.token.trim() !== '' ? 'Bearer ' + this.token : ''),
      });
    }
  }

  async doSendAudio(talkingBuffer) {
    if (
      Buffer.isBuffer(talkingBuffer) !== true ||
      this.#closeTask !== undefined ||
      this.#googleHomeDeviceUUID === undefined ||
      this.#streamId === undefined ||
      typeof this.#audioTransceiver?.sender?.sendRtp !== 'function'
    ) {
      return;
    }

    let talk = this.#tracks.talkback;
    // A STOP belongs to the previous speaker. Keep only the newest packet from
    // its successor, and discard even that if the successor releases the speaker.
    if (talk.stopping !== undefined || talk.stopPending === true) {
      talk.nextPacket = talkingBuffer.length > 0 ? talkingBuffer : undefined;
      return;
    }
    if (talk.starting === true) {
      talk.stopPending = talkingBuffer.length === 0;
      return;
    }
    if (talkingBuffer.length === 0) {
      if (talk.rtp !== undefined) {
        await this.#stopTalkback(talk);
      }
      return;
    }

    if (talk.rtp === undefined) {
      talk.starting = true;
      let started = await this.#talkbackCommand('COMMAND_START');
      talk.starting = false;
      if (this.#tracks.talkback !== talk || this.#closeTask !== undefined) {
        return;
      }
      if (started === false) {
        talk.stopPending = false;
        talk.nextPacket = undefined;
        return;
      }
      this.log?.debug?.('Talking started on uuid "%s"', this.uuid);
      if (talk.stopPending === true) {
        await this.#stopTalkback(talk);
        return;
      }
      talk.rtp = { sequenceNumber: 0, timestamp: Math.floor(Math.random() * 0xffffffff) };
    }

    let header = new werift.RtpHeader();
    header.ssrc = this.#audioTransceiver.sender.ssrc;
    header.payloadType = RTP_OPUS_AUDIO_PAYLOAD_TYPE;
    header.sequenceNumber = talk.rtp.sequenceNumber++ & RTP_SEQUENCE_MASK;
    header.timestamp = talk.rtp.timestamp;
    header.marker = true;
    header.payloadOffset = RTP_PACKET_HEADER_SIZE;
    // Advance the 48 kHz clock before sending, even if a 20 or 40 ms packet is delayed or lost.
    talk.rtp.timestamp = (talk.rtp.timestamp + (getOpusPacketSamples(talkingBuffer) ?? 960)) >>> 0;
    await this.#audioTransceiver.sender.sendRtp(new werift.RtpPacket(header, talkingBuffer).serialize());
  }

  async #stopTalkback(talk) {
    talk.stopPending = false;
    talk.rtp = undefined;
    talk.stopping = this.#talkbackCommand('COMMAND_STOP');
    let stopped = await talk.stopping;
    talk.stopping = undefined;
    if (this.#tracks.talkback !== talk || this.#closeTask !== undefined) {
      return;
    }
    if (stopped === true) {
      this.log?.debug?.('Talking ended on uuid "%s"', this.uuid);
    }
    let next = talk.nextPacket;
    talk.nextPacket = undefined;
    if (next !== undefined) {
      await this.sendAudio(next);
    }
  }

  async #talkbackCommand(command) {
    try {
      let response = await this.#grpcTransport.command(GOOGLE_HOME_FOYER_PREFIX, 'CameraService', 'SendTalkback', {
        googleDeviceId: { value: this.#googleHomeDeviceUUID },
        streamId: this.#streamId,
        command,
      });
      if (response?.status === 0) {
        return true;
      }
    } catch {
      // A rejected command must release the same pending state as an unsuccessful reply.
    }
    this.log?.debug?.('Error %s talkback for uuid "%s"', command === 'COMMAND_START' ? 'starting' : 'stopping', this.uuid);
    return false;
  }

  #handlePlaybackBegin(mediaType) {
    if (this.closing === true || this.closed === true) {
      return;
    }

    let track = this.#tracks[mediaType];
    clearTimeout(track.drainTimer);
    track.drainTimer = undefined;
    track.clock = {};
    track.ssrc = undefined;
    this.#clockSync = undefined;
    this.#clockSyncRejected = false;

    if (mediaType === StreamTransport.MEDIA_TYPE.VIDEO) {
      track.drainAt = undefined;
      track.sampleRate = this.video.clockRate;
      track.health = this.getMediaState('video');
      track.deltaAudit = { hasAcceptedKeyframe: false, recoveryRequests: 0 };
      track.rtxSsrc = undefined;
      track.config = {};
      track.jitter = this.createJitterBuffer({
        groupByTimestamp: true,
        delayMs: VIDEO_RTP_REORDER_DELAY_MS,
        maxPackets: VIDEO_RTP_REORDER_MAX_PACKETS,
        onOverflow: (group) => {
          this.recordVideoReorder('overflowDrops');
          this.recordVideoDrop(group.hasKeyFrame === true ? 'jitter-keyframe-incomplete' : 'jitter-frame-incomplete');
          if (group === track.deltaAudit.recoveryGroup) {
            track.deltaAudit.recoveryGroup = undefined;
          }
          if (group.hasKeyFrame === true) {
            track.deltaAudit.hasAcceptedKeyframe = false;
            if (track.deltaAudit.recoveryGroup === undefined) {
              this.#requestVideoRecovery('jitter-keyframe-incomplete');
            }
          }
        },
      });
      this.#requestVideoKeyframe();
    } else {
      track.sampleRate = this.audio.sampleRate;
      track.jitter = this.createJitterBuffer({
        delayMs: AUDIO_RTP_REORDER_DELAY_MS,
        gapMs: StreamTransport.AUDIO_INTERRUPTION_MS,
        maxPackets: AUDIO_RTP_REORDER_MAX_PACKETS,
      });
    }
    this.#markPlayback();
  }

  #handleSenderReport(mediaType, packet) {
    let track = this.#tracks[mediaType];
    // Receiver callbacks also carry RR and feedback packets. Only an SR from
    // this track's sender describes the relationship between RTP and NTP time.
    if (
      packet?.type !== 200 ||
      Number.isInteger(packet.ssrc) !== true ||
      (track.ssrc !== undefined && packet.ssrc !== track.ssrc) ||
      typeof packet.senderInfo?.ntpTimestamp !== 'bigint' ||
      packet.senderInfo.ntpTimestamp <= 0n ||
      Number.isInteger(packet.senderInfo.rtpTimestamp) !== true
    ) {
      return;
    }
    if (mediaType === 'video' && this.ffmpegDebug === true) {
      track.clock.lastReportAt = Date.now();
    }
    if (this.#clockSync !== undefined && packet.senderInfo.ntpTimestamp <= this.#clockSync[mediaType]) {
      return;
    }
    track.clock.report = { ssrc: packet.ssrc, ntpTimestamp: packet.senderInfo.ntpTimestamp, rtpTimestamp: packet.senderInfo.rtpTimestamp };
    this.#synchronisePlaybackClocks();
  }

  #synchronisePlaybackClocks() {
    let tracks = [this.#tracks.video, this.#tracks.audio];
    if (
      tracks.some((track) => track.clock?.report === undefined || (track.ssrc !== undefined && track.clock.report.ssrc !== track.ssrc))
    ) {
      return;
    }
    let video = tracks[0].clock.report.ntpTimestamp;
    let audio = tracks[1].clock.report.ntpTimestamp;
    if (this.#clockSync !== undefined && (video <= this.#clockSync.video || audio <= this.#clockSync.audio)) {
      return;
    }
    if (tracks.every((track) => track.clock.timestamp === undefined)) {
      return;
    }

    // Subtract NTP values before converting to Number to retain fractional
    // precision. Reports can refer to different instants and random RTP origins.
    let sourceTimes = tracks.map((track) => {
      let clock = track.clock;
      return (
        (Number(clock.report.ntpTimestamp - video) * 1000) / 0x100000000 +
        ((((clock.rtpTimestamp ?? clock.report.rtpTimestamp) - clock.report.rtpTimestamp) | 0) * 1000) / track.sampleRate
      );
    });
    let origins = tracks.map((track, index) =>
      track.clock.timestamp === undefined ? Number.NEGATIVE_INFINITY : track.clock.timestamp - sourceTimes[index],
    );
    let localOrigin = Math.max(...origins);

    // A bad report pair must not move a track minutes ahead and evict the other
    // track from shared retention. For unseen media, compare its proposed anchor
    // with now. Keep the RTP estimates and retry later reports instead of clamping.
    let now = Date.now();
    let correctionMs = Math.max(
      ...tracks.map((track, index) => Math.abs(localOrigin + sourceTimes[index] - (track.clock.timestamp ?? now))),
    );
    let rejected = Number.isFinite(correctionMs) !== true || correctionMs > CLOCK_SYNC_MAX_ADJUSTMENT_MS;
    // After startup, require two fresh report pairs to agree on which clock
    // fell behind and by how much. Arrival delays alone never move either clock.
    if (this.#clockSync !== undefined && rejected === false) {
      let previous = this.#clockSync.shift;
      this.#clockSync = { video, audio };
      let shift = origins[1] - origins[0];
      let behind = shift > 0 ? tracks[0].clock : tracks[1].clock;
      let receivedAt = shift > 0 ? this.#lastVideoFrameAt : behind.lastReceivedAt;
      if (
        correctionMs <= StreamTransport.AUDIO_INTERRUPTION_MS ||
        behind.lastTimestamp === undefined ||
        receivedAt === undefined ||
        behind.timestamp + correctionMs > receivedAt + StreamTransport.AUDIO_INTERRUPTION_MS
      ) {
        return;
      }
      if (previous === undefined || Math.abs(previous - shift) > StreamTransport.AUDIO_INTERRUPTION_MS) {
        this.#clockSync.shift = shift;
        return;
      }
    }
    if (rejected === true && this.#clockSync !== undefined) {
      this.#clockSync.shift = undefined;
    }
    if (rejected === true && this.#clockSyncRejected === true) {
      return;
    }

    if (rejected === true) {
      this?.log?.debug?.(
        'Ignoring implausible WebRTC source clock correction for uuid "%s": %s ms; retaining RTP timeline and waiting for later reports',
        this.uuid,
        correctionMs,
      );
      this.#clockSyncRejected = true;
      return;
    }

    // Late reports replace arrival-based estimates for both tracks together.
    // Choose one translation that never rewinds either emitted track. A one-time
    // forward gap is preferable to rewriting retained media or shifting tracks independently.
    for (let index = 0; index < tracks.length; index++) {
      // Early paired reports can seed an unseen track directly at its reported
      // RTP position, avoiding an arrival-based offset on its first media frame.
      tracks[index].clock.rtpTimestamp ??= tracks[index].clock.report.rtpTimestamp;
      tracks[index].clock.timestamp = localOrigin + sourceTimes[index];
    }
    this.#clockSync = { video, audio };
  }

  #mapPlaybackTimestamp(mediaType, rtpTimestamp, receivedAt) {
    let track = this.#tracks[mediaType];
    let clock = track.clock;
    if (clock.rtpTimestamp === undefined) {
      // Until both sender reports are available, retain arrival anchoring as an
      // estimate. Subsequent timing always follows RTP ticks, including rollover.
      clock.rtpTimestamp = rtpTimestamp;
      clock.timestamp = receivedAt;
      this.#synchronisePlaybackClocks();
    }
    let deltaTicks = (rtpTimestamp - clock.rtpTimestamp) | 0;
    if (deltaTicks === 0 && clock.lastTimestamp !== undefined) {
      return undefined;
    }
    let timestamp = clock.timestamp + (deltaTicks * 1000) / track.sampleRate;
    if (timestamp <= clock.lastTimestamp) {
      return undefined;
    }
    clock.rtpTimestamp = rtpTimestamp;
    clock.timestamp = timestamp;
    clock.lastTimestamp = timestamp;
    return timestamp;
  }

  #keyframeByteLimit(config) {
    let width = config?.width ?? this.video.width;
    let height = config?.height ?? this.video.height;
    let bitrate = Number.isFinite(this.video?.bitrate) === true ? this.video.bitrate : 0;
    return Math.min(
      KEYFRAME_MAX_BYTES,
      Math.max(KEYFRAME_DEFAULT_BYTES, (width ?? 0) * (height ?? 0) * KEYFRAME_BYTES_PER_PIXEL, (bitrate * KEYFRAME_BITRATE_SECONDS) / 8),
    );
  }

  #drainPlaybackVideoJitterBuffer(force = false) {
    let video = this.#tracks?.video;
    let jitter = video?.jitter;
    let now = Date.now();
    let nextDrain = Infinity;
    if (jitter === undefined || this.closed === true || (this.closing === true && force !== true)) {
      return;
    }

    if (video.deltaAudit.recoveryGroup !== undefined && jitter.groupIndex.has(video.deltaAudit.recoveryGroup.rtpTimestamp) !== true) {
      video.deltaAudit.recoveryGroup = undefined;
    }

    for (let group of this.releaseJitterGroups(jitter, {
      force,
      maxGroups: VIDEO_RTP_DRAIN_MAX_GROUPS,
      maxPackets: VIDEO_RTP_DRAIN_MAX_PACKETS,
      isComplete: (entry) => {
        entry.complete = video.Codec.isTimestampGroupComplete(entry, this.sortJitterGroupPackets(jitter, entry));
        return entry.complete;
      },
      canWait: (entry) => {
        // A validated newer keyframe can replace an incomplete predecessor immediately.
        // Keep the normal drain budgets; remember the candidate across bounded drains.
        if (
          video.deltaAudit.recoveryGroup !== undefined &&
          jitter.groupIndex.has(video.deltaAudit.recoveryGroup.rtpTimestamp) === true &&
          (video.deltaAudit.recoveryGroup.rtpTimestamp - entry.rtpTimestamp + RTP_TIMESTAMP_MASK) % RTP_TIMESTAMP_MASK <
            RTP_TIMESTAMP_MAX_DELTA
        ) {
          entry.assemblyLimitMs = undefined;
          return false;
        }

        if (entry.hasKeyFrame !== true) {
          nextDrain = entry.firstReceivedAt + jitter.delayMs;
          return now < nextDrain && jitter.packetCount < jitter.maxPackets;
        }

        // Check expiry before crediting new progress. A late fragment cannot
        // indefinitely renew the deadline for an unfinished picture.
        entry.assemblyLimitMs ??= this.ready === true ? KEYFRAME_PLAYBACK_BASE_MS : KEYFRAME_MAX_ASSEMBLY_MS;
        let blocking = jitter.queue.size > 1;
        if (blocking === true && now - entry.lastReceivedAt >= KEYFRAME_BLOCKING_MAX_ASSEMBLY_MS) {
          entry.assemblyLimitMs = KEYFRAME_BLOCKING_MAX_ASSEMBLY_MS;
          return false;
        }
        if (now - entry.firstReceivedAt >= entry.assemblyLimitMs) {
          return false;
        }
        if (this.ready === true && entry.hasFragmentStart === true) {
          entry.assemblyLimitMs = Math.min(
            KEYFRAME_MAX_ASSEMBLY_MS,
            Math.max(KEYFRAME_PLAYBACK_BASE_MS, entry.lastReceivedAt - entry.firstReceivedAt + KEYFRAME_BLOCKING_MAX_ASSEMBLY_MS),
          );
        }
        nextDrain = entry.firstReceivedAt + entry.assemblyLimitMs;
        if (blocking === true) {
          // Allow an outstanding retransmission one blocking interval from
          // the first queued successor, even if packet delivery pauses here.
          entry.blockedAt ??= now;
          nextDrain = Math.min(nextDrain, Math.max(entry.blockedAt, entry.lastReceivedAt) + KEYFRAME_BLOCKING_MAX_ASSEMBLY_MS);
        }
        return true;
      },
    })) {
      // Forced teardown bypasses the normal release predicate.
      let complete = force === true
        ? video.Codec.isTimestampGroupComplete(group, this.sortJitterGroupPackets(jitter, group))
        : group.complete;
      if (complete !== true) {
        this.recordVideoDrop(group?.hasKeyFrame === true ? 'jitter-keyframe-incomplete' : 'jitter-frame-incomplete');

        if (group?.hasKeyFrame === true) {
          if (typeof jitter.lastDropLogTime !== 'number' || now - jitter.lastDropLogTime >= 10000) {
            jitter.lastDropLogTime = now;
            this?.log?.debug?.(
              'Dropping incomplete jittered WebRTC keyframe for uuid "%s": rtpTs="%s" packets="%s" ageMs="%s" ' +
                'idleMs="%s" spanMs="%s" limitMs="%s" forced="%s" marker="%s" fuStart="%s" fuEnd="%s" ' +
                'sequenceGap="%s" latePackets="%d" retransmissions="%d"',
              this.uuid,
              group.rtpTimestamp,
              Array.isArray(group.packets) === true ? group.packets.length : 0,
              Math.round(now - group.firstReceivedAt),
              Math.round(now - group.lastReceivedAt),
              Math.round(group.lastReceivedAt - group.firstReceivedAt),
              force === true ? 'n/a' : (group.assemblyLimitMs ?? 'n/a'),
              force,
              group.markerSeen === true ? 'true' : 'false',
              group.hasFragmentStart === true ? 'true' : 'false',
              group.hasFragmentEnd === true ? 'true' : 'false',
              group.hasSequenceGap === true ? 'true' : 'false',
              this.stats.media.videoReorder.latePackets ?? 0,
              this.stats.media.videoReorder.retransmissions ?? 0,
            );
          }

          // A validated replacement may be several bounded drains away. Keep
          // intervening deltas blocked until it passes final decoder validation.
          if (video.deltaAudit.recoveryGroup !== undefined || force === true) {
            video.deltaAudit.hasAcceptedKeyframe = false;
          } else {
            this.#requestVideoRecovery('jitter-keyframe-incomplete');
          }
        }

        continue;
      }

      let frame = group.frame ?? this.#assemblePlaybackVideoGroup(group);
      if (video.deltaAudit.recoveryGroup === group) {
        video.deltaAudit.recoveryGroup = undefined;
      }
      if (frame !== undefined) {
        this.#emitPlaybackVideoFrame(group, frame);
      }
    }

    // One wake-up covers both bounded work and expiry during packet silence.
    // Keep an earlier wake-up instead of replacing a timer on every fragment.
    if (force === true || jitter.queue.size === 0) {
      clearTimeout(video.drainTimer);
      video.drainTimer = undefined;
      video.drainAt = undefined;
      return;
    }
    this.recordVideoReorder('defers');
    if (jitter.budgetReached === true) {
      nextDrain = now;
    }
    if (video.drainTimer === undefined || nextDrain < video.drainAt) {
      clearTimeout(video.drainTimer);
      video.drainAt = nextDrain;
      video.drainTimer = setTimeout(() => {
        if (this.#tracks.video.jitter === jitter && this.#closeTask === undefined) {
          video.drainTimer = undefined;
          let head = jitter.queue.getByOffset(0);
          // A lone picture can still complete with the next fragment. Request
          // feedback now, but only discard it once it actually blocks delivery
          // or the next fragment still leaves it incomplete.
          if (jitter.queue.size === 1 && head.hasKeyFrame === true && head.complete === false &&
            Date.now() - head.firstReceivedAt >= head.assemblyLimitMs) {
            this.#requestVideoRecovery();
            return;
          }
          this.#drainPlaybackVideoJitterBuffer();
        }
      }, Math.max(0, nextDrain - now));
    }
  }

  #appendVideoNal(frame, nal, type) {
    let Codec = this.#tracks.video.Codec;
    // Detach small parameter sets from packet storage once. Share them
    // with the parser and reuse identical headers across successive IDRs.
    let header = Codec.PARAMETER_SETS[type];
    if (header !== undefined) {
      let current = this.#tracks.video.config[header];
      nal = current?.equals(nal) === true ? current : Buffer.from(nal);
      frame[header] = nal;
    }
    frame.parts.push(nal);
    frame.bytes += nal.length;
    frame.keyFrame = frame.keyFrame === true || Codec.isKeyFrame(type) === true;
    frame.hasVcl = frame.hasVcl === true || Codec.isVcl(type) === true;
  }

  #handlePlaybackVideoPacket(rtpPacket, retransmission) {
    if (this.closing === true || this.closed === true) {
      return;
    }

    // Validate the source once before filtering and retaining its packet. The
    // assembler receives only ordered, complete groups of primary video packets.
    if (
      typeof rtpPacket?.header !== 'object' ||
      rtpPacket.header === null ||
      Buffer.isBuffer(rtpPacket?.payload) !== true ||
      rtpPacket.payload.length === 0
    ) {
      return;
    }

    let header = rtpPacket.header;
    let payload = rtpPacket.payload;
    let marker = header.marker === true;
    let sequenceNumber = Number.isInteger(header.sequenceNumber) === true ? header.sequenceNumber : 0;
    let rtpTimestamp = Number.isInteger(header.timestamp) === true ? header.timestamp >>> 0 : 0;
    let payloadType = Number.isInteger(header.payloadType) === true ? header.payloadType : undefined;
    let ssrc = Number.isInteger(header.ssrc) === true ? header.ssrc >>> 0 : undefined;
    let packetReceivedAt = Number.isFinite(rtpPacket.receivedAt) === true ? rtpPacket.receivedAt : Date.now();
    let video = this.#tracks.video;
    let jitter = video.jitter;
    let payloadInfo = undefined;
    let queueSequenceNumber = 0;
    let learnedPrimarySsrc = false;
    let isRtxPacket = typeof payloadType === 'number' && payloadType === video.rtxId;

    if (isRtxPacket === true) {
      if (typeof video.rtxSsrc !== 'number' && typeof ssrc === 'number') {
        video.rtxSsrc = ssrc;
      }

      if (typeof video.rtxSsrc === 'number' && typeof ssrc === 'number' && ssrc !== video.rtxSsrc) {
        return;
      }

      if (Buffer.isBuffer(payload) !== true || payload.length < 3 || typeof video.ssrc !== 'number') {
        return;
      }

      queueSequenceNumber = payload.readUInt16BE(0);
      payload = payload.subarray(2);
      payloadType = video.id;
      ssrc = video.ssrc;
    } else {
      queueSequenceNumber = sequenceNumber;
    }

    if (typeof payloadType === 'number' && payloadType !== video.id) {
      return;
    }

    // Learn the primary video SSRC before jitter release so startup PLI can
    // request a fresh keyframe even while the first timestamp group is still queued.
    if (typeof video.ssrc !== 'number' && typeof ssrc === 'number') {
      video.ssrc = ssrc;
      learnedPrimarySsrc = true;
    }

    if (typeof video.ssrc === 'number' && typeof ssrc === 'number' && ssrc !== video.ssrc) {
      return;
    }

    if (this.ffmpegDebug === true) {
      // Werift restores RTX sequence numbers and compacts padding. Compare
      // primary arrivals only. A skipped number may still arrive out of order.
      if (retransmission === false) {
        let clock = video.clock;
        let gapMs = packetReceivedAt - clock.primaryAt;
        if (gapMs >= VIDEO_SILENCE_MS && clock.gapPending !== true) {
          let gap = {
            gapMs,
            sequenceStep: ((sequenceNumber - clock.primarySequence) << 16) >> 16,
            rtpStepMs: Math.round((((rtpTimestamp - clock.primaryTimestamp) | 0) * 1000) / video.sampleRate),
            senderReportAgeMs: clock.lastReportAt === undefined ? null : packetReceivedAt - clock.lastReportAt,
            audioAgeMs: this.stats.media.lastAudioAt === undefined ? null : packetReceivedAt - this.stats.media.lastAudioAt,
            requestedPicture: video.lastKeyframeRequestTime >= clock.primaryAt,
          };
          if (video.google !== undefined) {
            gap.google = { ...video.google.status, ageMs: packetReceivedAt - video.google.receivedAt };
          }
          // Limit cumulative receiver stats to one outstanding read per track.
          clock.gapPending = true;
          this.refreshDiagnostics()
            .then((stats) => {
              if (this.#tracks.video.clock === clock && this.#closeTask === undefined) {
                this.log?.debug?.('WebRTC video gap for uuid "%s": %j', this.uuid, { ...gap, inbound: stats?.inbound?.video });
              }
            })
            .finally(() => {
              clock.gapPending = false;
            });
        }
        clock.primaryAt = packetReceivedAt;
        clock.primarySequence = sequenceNumber;
        clock.primaryTimestamp = rtpTimestamp;
      }
    }
    payloadInfo = video.Codec.getPayloadInfo(payload);

    if (learnedPrimarySsrc === true && this.ready !== true && payloadInfo.hasKeyFrame !== true) {
      this.#requestVideoKeyframe();
    }

    if (
      this.pushJitterPacket(jitter, {
        rtpTimestamp: rtpTimestamp,
        sequenceNumber: queueSequenceNumber,
        receivedAt: packetReceivedAt,
        marker: marker,
        group: {
          hasKeyFrame: payloadInfo.hasKeyFrame === true,
          hasFragmentedNal: payloadInfo.hasFragmentedNal === true,
          hasFragmentStart: payloadInfo.hasFragmentStart === true,
          hasFragmentEnd: payloadInfo.hasFragmentEnd === true,
        },
        // The jitter entry already owns the restored sequence, timestamp and
        // arrival time. Only the payload and parsed aggregation are needed later.
        packet: { payload, units: payloadInfo.units, failure: payloadInfo.failure },
      }) !== true
    ) {
      if (typeof jitter.lastReleasedTimestamp === 'number') {
        let delta = (rtpTimestamp - jitter.lastReleasedTimestamp + jitter.timestampWrap) % jitter.timestampWrap;
        if (delta === 0 || delta > jitter.timestampMaxDelta) {
          this.recordVideoReorder('latePackets');
        }
      }
      return;
    }

    let group = jitter.groupIndex.get(rtpTimestamp);
    // More packets invalidate a prepared candidate still waiting behind a drain budget.
    if (group?.frame !== undefined) {
      group.frame = undefined;
      if (video.deltaAudit.recoveryGroup === group) {
        video.deltaAudit.recoveryGroup = undefined;
      }
    }
    if (
      group?.hasKeyFrame === true &&
      jitter.queue.getByOffset(0) !== group &&
      video.Codec.isTimestampGroupComplete(group) === true &&
      this.sortJitterGroupPackets(jitter, group) !== true
    ) {
      group.frame = this.#assemblePlaybackVideoGroup(group);
      // Preview only complete recovery pictures. An earlier queued frame may
      // still need the active configuration before this group reaches delivery.
      let frame = group.frame;
      if (frame?.keyFrame === true && frame.failure === undefined && frame.bytes <= KEYFRAME_MAX_BYTES) {
        let preview = { nals: frame.parts, codecConfig: video.config };
        if (
          video.headers.every((name) => (frame[name] ?? video.config[name]) !== undefined) &&
          this.videoParser?.prepareFrame(preview, true) === true &&
          frame.bytes <= this.#keyframeByteLimit(preview.config)
        ) {
          frame.preview = preview.config;
          video.deltaAudit.recoveryGroup = group;
        }
      }
    }

    this.#drainPlaybackVideoJitterBuffer();
  }

  #assemblePlaybackVideoGroup(group) {
    let video = this.#tracks.video;
    let frame = { parts: [], bytes: 0, keyFrame: false, hasVcl: false, vps: undefined, sps: undefined, pps: undefined };
    let fragments = {};
    let failure = undefined;
    let sequenceDelta = 0;

    // Jitter already sorts and deduplicates packets within each group. Retain
    // the cross-group sequence check so old retransmissions cannot move playback backwards.
    if (typeof video.jitter.lastReleasedSequence === 'number') {
      sequenceDelta = (group.packets[0].sequenceNumber - video.jitter.lastReleasedSequence + RTP_SEQUENCE_WRAP) % RTP_SEQUENCE_WRAP;
      if (sequenceDelta === 0 || sequenceDelta > RTP_SEQUENCE_WRAP / 2) {
        return;
      }
    }
    let Codec = video.Codec;
    Codec.resetFragmentState(fragments);

    // All reconstruction state belongs to this timestamp. A failed group can
    // never leave partial NALs attached to its successor or a replacement source.
    for (let item of group.packets) {
      let { payload, units } = item.packet;
      if (fragments.fuParts.length > 0 && item.group.hasFragmentedNal !== true) {
        failure = 'fu-incomplete';
        break;
      }

      if (item.packet.failure !== undefined) {
        failure = item.packet.failure;
        break;
      }
      if (units !== undefined) {
        for (let unit of units) {
          this.#appendVideoNal(frame, unit.data, unit.type);
        }
      } else if (item.group.hasFragmentedNal === true) {
        let result = Codec.acceptFu(fragments, payload, {
          sequenceNumber: item.sequenceNumber,
          rtpTimestamp: group.rtpTimestamp,
          receivedAt: item.receivedAt,
          sequenceMask: RTP_SEQUENCE_MASK,
        });
        // Aggregate group flags cannot validate every NAL when a frame contains
        // multiple fragment chains. Keep the byte-level sequence and boundary checks.
        if (result.ok !== true || result.interrupted === true) {
          failure = 'fu-incomplete';
          break;
        }
        if (result.complete === true) {
          let type = Codec.getNALType(result.data);
          if (type === undefined || type !== result.nalType) {
            failure = 'fu-incomplete';
            break;
          }
          this.#appendVideoNal(frame, result.data, type);
        }
      } else {
        let type = Codec.getNALType(payload);
        if (type === undefined) {
          failure = 'unsupported-nal';
          break;
        }
        this.#appendVideoNal(frame, payload, type);
      }
    }

    if (fragments.fuParts.length > 0) {
      failure ??= 'fu-incomplete';
    }
    frame.failure = failure;

    return frame;
  }

  #emitPlaybackVideoFrame(group, frame) {
    let video = this.#tracks.video;
    let deltaAudit = video.deltaAudit;
    let pendingRtpTimestamp = group.rtpTimestamp;
    // Keep the existing source-clock anchor: the first packet in sequence
    // order, rather than an end fragment that happened to arrive ahead of it.
    let pendingFirstPacketTime = group.packets[0].receivedAt;
    let pendingKeyFrame = frame.keyFrame;
    let pendingTimestamp = undefined;
    let now = Date.now();
    let deltaTicks = 0;
    let recoveringDeltaProbe = false;

    if (frame.failure !== undefined) {
      this.recordVideoDrop(frame.failure);
      this?.log?.debug?.(
        'Dropping invalid WebRTC timestamp group for uuid "%s": rtpTs="%s" reason="%s"',
        this.uuid,
        group.rtpTimestamp,
        frame.failure,
      );
      if (group.hasKeyFrame === true) {
        this.#requestVideoRecovery(frame.failure);
      }
      return;
    }

    video.jitter.lastReleasedSequence = group.packets.at(-1).sequenceNumber;
    this.#markPlayback();
    for (let name of video.headers) {
      video.config[name] = frame[name] ?? video.config[name];
    }

    if (frame.hasVcl !== true) {
      return;
    }

    // While suppression is enabled, UNSTABLE drops deltas.
    // RECOVERING lets a delta attempt pass deeper checks, but does not clear
    // suppression until that delta is actually accepted for emission.
    if (pendingKeyFrame !== true && video?.health?.suppressDeltas === true) {
      if (video?.health?.state === StreamTransport.MEDIA_STATE.UNSTABLE) {
        if (typeof video?.health?.lastSuppressedLogTime !== 'number' || Date.now() - video.health.lastSuppressedLogTime >= 1000) {
          video.health.lastSuppressedLogTime = Date.now();
          this?.log?.debug?.('Suppressing WebRTC delta frame for uuid "%s" while stream health is "%s"', this.uuid, video.health.state);
        }

        return;
      }

      if (video?.health?.state === StreamTransport.MEDIA_STATE.RECOVERING) {
        recoveringDeltaProbe = true;
        this?.log?.debug?.('Probing WebRTC delta frame in RECOVERING for uuid "%s"', this.uuid);
      }
    }

    // Do not emit delta frames until at least one keyframe has been accepted
    if (pendingKeyFrame !== true && deltaAudit.hasAcceptedKeyframe !== true) {
      this.recordVideoDrop('pre-keyframe-delta');

      if (deltaAudit.loggedSkippedDelta !== true) {
        deltaAudit.loggedSkippedDelta = true;
        this?.log?.debug?.(
          'Dropping pre-keyframe WebRTC video frame for uuid "%s": bytes="%s" rtpTs="%s"',
          this.uuid,
          frame.bytes,
          pendingRtpTimestamp,
        );
      }

      return;
    }

    // Only keyframes need the size and parameter-set checks. An intervening
    // group may have changed the SPS since the recovery preview.
    if (pendingKeyFrame === true) {
      // Larger startup pictures need dimensions before delivery. Preview through
      // the same parser so final validation can reuse the parameter sets.
      let config = frame.preview?.sps.equals(video.config.sps) === true ? frame.preview : undefined;
      if (
        frame.bytes > KEYFRAME_DEFAULT_BYTES && frame.bytes <= KEYFRAME_MAX_BYTES &&
        config === undefined && this.video.width === undefined
      ) {
        let preview = { nals: frame.parts, codecConfig: video.config };
        if (this.videoParser.prepareFrame(preview, true) === true) {
          config = preview.config;
        }
      }
      let keyframeByteLimit = this.#keyframeByteLimit(config);
      if (frame.bytes > keyframeByteLimit) {
        this.recordVideoDrop('oversized-keyframe');
        this.#requestVideoRecovery('oversized-keyframe');
        return;
      }

      let keyframeHasParameterSets = video.headers.every((name) => video.config[name] !== undefined);
      if (keyframeHasParameterSets !== true) {
        this.recordVideoDrop('invalid-keyframe');

        this?.log?.debug?.(
          'Dropping invalid keyframe for uuid "%s": rtpTs=%s bytes=%s hasParameterSets=%s limitBytes=%s',
          this.uuid,
          pendingRtpTimestamp,
          frame.bytes,
          keyframeHasParameterSets === true ? 'true' : 'false',
          keyframeByteLimit,
        );

        this.#requestVideoRecovery('invalid-keyframe');
        return;
      }
    }

    // Map RTP video time onto source media time without output pacing policy.
    // Source clock validation stays here; Streamer owns retention and delivery pacing.
    if (typeof video.clock.lastTimestamp === 'number') {
      deltaTicks = (pendingRtpTimestamp - video.clock.rtpTimestamp + RTP_TIMESTAMP_MASK) % RTP_TIMESTAMP_MASK;

      if (deltaTicks > RTP_TIMESTAMP_MAX_DELTA) {
        this.recordVideoDrop('backwards-timestamp');

        this?.log?.debug?.(
          'Dropping reordered/backwards WebRTC video frame for uuid "%s": pendingTs="%s" lastTs="%s" deltaTicks="%s"',
          this.uuid,
          pendingRtpTimestamp,
          video.clock.rtpTimestamp,
          deltaTicks,
        );

        return;
      }
    }

    pendingTimestamp = this.#mapPlaybackTimestamp('video', pendingRtpTimestamp, pendingFirstPacketTime ?? now);
    if (pendingTimestamp === undefined) {
      this.recordVideoDrop('non-increasing-timestamp');
      this.#requestVideoRecovery('non-increasing-timestamp');
      return;
    }

    // Parameter-set IDs and slice references must match before stopping startup
    // feedback or renewing the watchdog. StreamTransport owns that validation.
    let accepted = this.emitMedia({
      type: StreamTransport.MEDIA_TYPE.VIDEO,
      codec: this.video.codec,
      timestamp: pendingTimestamp,
      keyFrame: pendingKeyFrame,
      codecConfig: video.config,
      nals: frame.parts,
    });
    if (accepted !== true) {
      this.recordVideoDrop('invalid-frame');
      this.#requestVideoRecovery('invalid-frame');
      return;
    }

    // A preview alone cannot end recovery. Wait for the consumer to accept it.
    if (pendingKeyFrame === true) {
      if (deltaAudit.recoveryStartedAt !== undefined) {
        this.log?.debug?.('WebRTC keyframe recovery for uuid "%s" took %dms', this.uuid, now - deltaAudit.recoveryStartedAt);
        deltaAudit.recoveryStartedAt = undefined;
      }
      deltaAudit.hasAcceptedKeyframe = true;
      deltaAudit.loggedSkippedDelta = false;
    }

    // Mark source ready once the first decodable keyframe is emitted
    if (pendingKeyFrame === true && this.ready !== true && this.closed !== true && this.#closeTask === undefined) {
      this.setState(StreamTransport.STATE.READY);
    }

    if (
      recoveringDeltaProbe === true &&
      video?.health?.state === StreamTransport.MEDIA_STATE.RECOVERING &&
      video?.health?.suppressDeltas === true
    ) {
      video.health.suppressDeltas = false;
      video.health.lastSuppressedLogTime = undefined;
      this?.log?.debug?.('Re-enabled WebRTC deltas in RECOVERING after accepted delta for uuid "%s"', this.uuid);
    }

    deltaAudit.recoveryRequests = 0;
    this.#lastVideoFrameAt = now;
    this.markMediaFrame('video', { keyFrame: pendingKeyFrame === true });
  }

  #markPlayback() {
    // Teardown can drain queued frames. They must not renew the playback deadline.
    if (this.#closeTask !== undefined || this.closing === true || this.closed === true) {
      return;
    }
    this.#lastPacketAt = Date.now();
    this.#lastVideoFrameAt ??= this.#lastPacketAt;
  }

  #startStallTimer(peerConnection) {
    let started = Date.now();
    this.#stalledTimer = setInterval(() => {
      if (this.#peerConnection !== peerConnection || this.closed === true) {
        return;
      }

      let now = Date.now();
      let video = this.#tracks.video;
      let audit = video.deltaAudit;
      if (this.ready !== true) {
        let elapsed = now - started;
        if (elapsed >= STARTUP_KEYFRAME_REQUEST_MAX_MS + KEYFRAME_MAX_ASSEMBLY_MS) {
          this.#requestReconnect('startup-stall');
        } else if (elapsed >= KEYFRAME_REQUEST_INTERVAL_MS && elapsed <= STARTUP_KEYFRAME_REQUEST_MAX_MS && this.hasConsumers() === true) {
          this.#requestVideoKeyframe();
        }
        return;
      }

      let silence = now - this.#lastVideoFrameAt;
      if (silence >= STALLED_TIMEOUT) {
        let packetStalled = now - this.#lastPacketAt >= STALLED_TIMEOUT;
        this.log?.debug?.(
          packetStalled === true
            ? 'No WebRTC playback packets received for uuid "%s" in the past %s seconds. Closing connection'
            : 'No decodable WebRTC video received for uuid "%s" in the past %s seconds. Closing connection',
          this.uuid,
          STALLED_TIMEOUT / 1000,
        );
        this.#requestReconnect(packetStalled === true ? 'stall' : 'video-stall');
        return;
      }
      if (audit === undefined || audit.recoveryGroup !== undefined || this.hasConsumers() === false) {
        return;
      }

      // Request a replacement while a missing tail can still arrive. A quiet
      // interval alone does not invalidate references or require a fixed FPS.
      let head = video.jitter.queue.getByOffset(0);
      if (head?.hasKeyFrame === true && now - head.lastReceivedAt < KEYFRAME_IDLE_MS) {
        return;
      }
      if (audit.recoveryRequests >= PLAYBACK_REQUEST_LIMIT) {
        // Give the last request a full response interval before retiring the peer.
        if (now - video.lastKeyframeRequestTime >= KEYFRAME_REQUEST_INTERVAL_MS) {
          this.#requestReconnect('video-stall');
        }
        return;
      }
      if (audit.hasAcceptedKeyframe === false || head?.hasKeyFrame === true ||
        (silence >= VIDEO_SILENCE_MS && now - this.stats.media.lastAudioAt < VIDEO_SILENCE_MS)) {
        this.#requestVideoKeyframe({ recovery: true });
      }
    }, VIDEO_RTP_REORDER_DELAY_MS);
  }

  #handlePlaybackAudioPacket(packet) {
    let header = packet?.header;
    if (
      this.closing === true || this.closed === true ||
      Buffer.isBuffer(packet?.payload) !== true || packet.payload.length === 0 ||
      Number.isInteger(header?.sequenceNumber) !== true || Number.isInteger(header.timestamp) !== true ||
      (header.payloadType !== undefined && header.payloadType !== RTP_OPUS_AUDIO_PAYLOAD_TYPE)
    ) {
      return;
    }

    let audio = this.#tracks.audio;
    if (Number.isInteger(header.ssrc) === true) {
      audio.ssrc ??= header.ssrc >>> 0;
      if ((header.ssrc >>> 0) !== audio.ssrc) {
        return;
      }
    }

    // Capture timing once at receipt. Playout must not renew the packet watchdog.
    this.#markPlayback();
    let queued = this.pushJitterPacket(audio.jitter, {
      sequenceNumber: header.sequenceNumber,
      rtpTimestamp: header.timestamp >>> 0,
      payload: packet.payload,
    });
    if (queued === true) {
      this.#drainPlaybackAudioJitterBuffer();
    }
  }

  #drainPlaybackAudioJitterBuffer() {
    let { jitter, clock } = this.#tracks.audio;
    if (this.closing === true || this.closed === true || jitter === undefined) {
      return;
    }

    for (let packet of this.releaseJitterPackets(jitter)) {
      if (this.#tracks.audio.jitter !== jitter || this.#closeTask !== undefined) {
        return;
      }
      let { rtpTimestamp, receivedAt, payload } = packet;
      // A sender report can move the anchor ahead of the last emitted timestamp.
      if (clock.lastTimestamp !== undefined && ((rtpTimestamp - clock.rtpTimestamp) | 0) < 0) {
        continue;
      }
      let timestamp = this.#mapPlaybackTimestamp('audio', rtpTimestamp, receivedAt);
      if (timestamp === undefined) {
        continue;
      }
      let videoTime = receivedAt - this.#lastVideoFrameAt < STALLED_TIMEOUT ? this.#tracks.video.clock?.lastTimestamp : undefined;
      let adjustment = this.audioClockAdjustment(clock, timestamp, videoTime, receivedAt);
      if (adjustment > 0) {
        timestamp += adjustment;
        clock.timestamp = timestamp;
        clock.lastTimestamp = timestamp;
      }

      this.emitMedia({
        type: StreamTransport.MEDIA_TYPE.AUDIO,
        codec: this.audio.codec,
        timestamp,
        keyFrame: false,
        data: payload,
      });
    }

    // Release the oldest sequence during packet silence, only for its owning track.
    let audio = this.#tracks.audio;
    if (audio.jitter === jitter && this.#closeTask === undefined && audio.drainTimer === undefined && jitter.releaseAt !== undefined) {
      audio.drainTimer = setTimeout(() => {
        if (this.#tracks.audio.jitter === jitter && this.#closeTask === undefined) {
          audio.drainTimer = undefined;
          this.#drainPlaybackAudioJitterBuffer();
        }
      }, Math.max(1, jitter.releaseAt - Date.now()));
    }
  }

  // A new live viewer can ask for a decodable frame on the existing session.
  // Share the transport's rate limit with startup and packet-loss recovery.
  requestKeyframe() {
    if (this.ready === true && this.#tracks.video.deltaAudit?.recoveryRequests === 0) {
      this.#requestVideoKeyframe();
    }
  }

  #requestVideoRecovery(reason) {
    // A lost keyframe invalidates following deltas immediately, independently of the
    // health counter threshold. Only an accepted replacement keyframe restores them.
    let video = this.#tracks.video;
    let audit = video.deltaAudit;
    audit.hasAcceptedKeyframe = false;
    if (this.closing === true || this.closed === true || this.#closeTask !== undefined) {
      return;
    }
    if (reason !== undefined) {
      this.markMediaIssue('video', reason);
    }
    if (this.ready === true) {
      audit.recoveryStartedAt ??= Date.now();
    }
    if (audit.recoveryGroup === undefined && this.hasConsumers() === true) {
      this.#requestVideoKeyframe({ recovery: this.ready === true });
    }
  }

  #requestVideoKeyframe({ recovery = false } = {}) {
    let video = this.#tracks?.video;
    let now = Date.now();
    let pliSendResult = undefined;
    let receiver = this.#videoTransceiver?.receiver;

    if (receiver === undefined || video === undefined || typeof video?.ssrc !== 'number') {
      return;
    }

    if (video.keyframeRequestInFlight === true) {
      return;
    }

    let audit = video.deltaAudit;
    if (recovery === true && audit.recoveryRequests >= PLAYBACK_REQUEST_LIMIT) {
      return;
    }
    // A recent viewer request should not hold up the first loss response.
    let interval = recovery === true && audit.recoveryRequests === 0 ? KEYFRAME_IDLE_MS : KEYFRAME_REQUEST_INTERVAL_MS;
    if (now - video.lastKeyframeRequestTime < interval) {
      return;
    }

    if (recovery === true) {
      audit.recoveryRequests++;
    }
    video.lastKeyframeRequestTime = now;
    video.keyframeRequestInFlight = true;
    this.recordKeyframeRequest();

    try {
      pliSendResult = receiver.sendRtcpPLI?.(video.ssrc);

      if (pliSendResult instanceof Promise) {
        pliSendResult
          .catch((error) => {
            this?.log?.debug?.('Error sending WebRTC PLI for uuid "%s": %s', this.uuid, String(error));
          })
          .finally(() => {
            if (this.#tracks?.video === video) {
              video.keyframeRequestInFlight = false;
            }
          });
      }
    } catch (error) {
      this?.log?.debug?.('Error sending WebRTC PLI for uuid "%s": %s', this.uuid, String(error));
    }

    if (pliSendResult instanceof Promise === false) {
      video.keyframeRequestInFlight = false;
    }

    // While decoder references are usable, send only a picture loss indication.
    let pliOnly = recovery === true && audit.hasAcceptedKeyframe === true;
    if (pliOnly === true || typeof receiver.rtcpSsrc !== 'number' || typeof receiver.dtlsTransport?.sendRtcp !== 'function') {
      return;
    }

    try {
      let firBuffer = Buffer.alloc(16);
      let rembExponent = 0;
      let rembMantissa = VIDEO_REMB_BITRATE;

      firBuffer.writeUInt32BE(receiver.rtcpSsrc >>> 0, 0);
      // FIR identifies the camera in its FCI; the common media-source SSRC is zero.
      firBuffer.writeUInt32BE(0, 4);
      firBuffer.writeUInt32BE(video.ssrc >>> 0, 8);
      firBuffer[12] = this.stats.media.keyframeRequests & 0xff;

      while (rembMantissa > 0x3ffff) {
        rembMantissa = Math.floor(rembMantissa / 2);
        rembExponent++;
      }

      receiver.dtlsTransport
        .sendRtcp([
          new werift.RtcpPayloadSpecificFeedback({
            feedback: {
              count: 4,
              // Include the RTCP header before subtracting one 32-bit word.
              length: firBuffer.length / 4,
              serialize: () => firBuffer,
            },
          }),
          new werift.RtcpPayloadSpecificFeedback({
            feedback: new werift.ReceiverEstimatedMaxBitrate({
              senderSsrc: receiver.rtcpSsrc,
              mediaSsrc: 0,
              ssrcNum: 1,
              brExp: rembExponent,
              brMantissa: rembMantissa,
              ssrcFeedbacks: [video.ssrc],
            }),
          }),
        ])
        .catch((error) => {
          this?.log?.debug?.('Error sending WebRTC FIR/REMB for uuid "%s": %s', this.uuid, String(error));
        });
    } catch (error) {
      this?.log?.debug?.('Error building WebRTC FIR/REMB for uuid "%s": %s', this.uuid, String(error));
    }
  }

  #requestReconnect(reason) {
    if (this.#closeTask !== undefined || this.closed === true || this.reconnecting === true) {
      return;
    }
    this.setState(StreamTransport.STATE.RECONNECTING, { reason });
    this.close();
  }
}
