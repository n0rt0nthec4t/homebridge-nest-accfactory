// WebRTC
// Part of homebridge-nest-accfactory
//
// Google Home camera receiver for live viewing, recording and snapshots.
// Manages Foyer signalling, the Werift peer connection, media recovery and Opus talkback.
//
// Reassembles H.264 and H.265 pictures and aligns their presentation times with Opus
// using RTCP sender reports. Streamer owns media retention, delivery to consumers
// and reconnect scheduling.
//
// Code version 2026.12.28
// Mark Hulskamp
'use strict';

// Define external modules
import * as werift from 'werift';

// Define node.js modules
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { setTimeout, clearTimeout, setInterval, clearInterval } from 'node:timers';

// Define our modules
import H264 from './h264.js';
import H265 from './h265.js';
import { createFoyerTransport } from '../api/homegraph.js';
import { getProtoType } from '../protobuf.js';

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

// Foyer session and stream health
const EXTEND_INTERVAL = 30000; // Renew remote streams every 30 seconds
const WATCH_INTERVAL_MS = 250;
const STARTUP_TIMEOUT_MS = 16000;
const STARTUP_KEYFRAME_REQUEST_MAX_MS = 12000;
const STALLED_TIMEOUT = 10000; // Reconnect after ten seconds without accepted video
const SLOW_CLOSE_MS = 2000;
const RECONNECT_END_TIMEOUT_MS = 2000;
const VIDEO_SILENCE_MS = 1000; // Request a picture while audio still flows
const KEYFRAME_REQUEST_INTERVAL_MS = 1500;
const PLAYBACK_REQUEST_LIMIT = 3; // Initial request plus two retries

// RTP sequence arithmetic and packet layout
const RTP_SEQUENCE_WRAP = 0x10000;
const RTP_SEQUENCE_MASK = RTP_SEQUENCE_WRAP - 1;
const OPEN_TIMEOUT = 30000; // Bound Google signalling and peer setup.
const VIDEO_FPS_INTERVALS = 20; // Source frame intervals per cadence estimate
const VIDEO_FPS_LOG_CHANGE_THRESHOLD = 5; // Minimum rounded FPS change before logging updated stream media
const MEDIA_BITRATE_WINDOW_MS = 5000; // Rolling window used to estimate emitted media bitrate
const MEDIA_BITRATE_MIN_WINDOW_MS = 1000; // Minimum sample duration before reporting estimated bitrate
const CODEC = { H264: 'h264', H265: 'h265', OPUS: 'opus' };

// RTP payload types advertised in the Google WebRTC offer.
const VIDEO_FORMATS = [
  { codec: CODEC.H265, mimeType: 'video/H265', id: 96, rtx: 97 },
  {
    codec: CODEC.H264, mimeType: 'video/H264', id: 98, rtx: 99,
    parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
  },
];
const OPUS_SILK_SAMPLES = [480, 960, 1920, 2880]; // 10, 20, 40 and 60 ms at 48 kHz
const RTP_OPUS_AUDIO_PAYLOAD_TYPE = 111;
const VIDEO_STARTUP_REMB_BPS = 4_000_000; // Initial hint while waiting for the first picture

const GOOGLE_TIMING_WINDOW_MS = 30000; // Google player limits the RTP reference to 30 seconds

// Sender clock estimation
const CLOCK_RATE_WINDOW_MS = 30000;
const CLOCK_RATE_TOLERANCE = 0.002; // Limit estimated clock drift to 0.2%
const CLOCK_SYNC_MAX_ADJUSTMENT_MS = 10000;

// Reordering and per-callback work limits
const AUDIO_RTP_REORDER_DELAY_MS = 150;
const AUDIO_RTP_REORDER_MAX_PACKETS = 64;
const VIDEO_REORDER_INITIAL_MS = 250;
const VIDEO_RTP_REORDER_MAX_MS = 500;
const VIDEO_MAX_PENDING_REPAIRS = 128;
const VIDEO_REORDER_MIN_MS = 160;
const VIDEO_RTP_REORDER_MAX_PACKETS = 4096;
const VIDEO_RTP_REORDER_MAX_GROUPS = 256;
const VIDEO_RTP_DRAIN_MAX_GROUPS = 8;
const VIDEO_RTP_DRAIN_MAX_PACKETS = 128;

// Picture assembly and decoder recovery
const VIDEO_MAX_ASSEMBLY_MS = 4000;
const KEYFRAME_PLAYBACK_BASE_MS = 2500;
const VIDEO_FRAGMENT_WAIT_MS = 900;
const KEYFRAME_REQUEST_MIN_MS = 500;
const MAX_FRAME_BYTES = 4 * 1024 * 1024; // Hard limit for a compressed media unit
const KEYFRAME_DEFAULT_BYTES = 2 * 1024 * 1024;
const KEYFRAME_BYTES_PER_PIXEL = 0.5;
const KEYFRAME_BITRATE_SECONDS = 4; // Allow a burst of four seconds of average video bitrate

// WebRTC object
export default class WebRTC {
  static CODEC_TYPE = CODEC;
  static AUDIO_INTERRUPTION_MS = 300; // Allow bursty packet delivery before treating audio as interrupted

  static STATE = {
    CONNECTING: 'transport-connecting',
    CONNECTED: 'transport-connected',
    READY: 'transport-ready',
    RECONNECTING: 'transport-reconnecting',
    CLOSING: 'transport-closing',
    CLOSED: 'transport-closed',
  };

  static MEDIA_TYPE = {
    VIDEO: 'video',
    AUDIO: 'audio',
  };

  static VIDEO_CODECS = new Map([[CODEC.H264, H264], [CODEC.H265, H265]]);

  // Read the Opus TOC (RFC 6716 section 3) without decoding the payload.
  // Return 48 kHz samples per packet, or undefined for missing or invalid duration data.
  static opusPacketSamples(packet) {
    if (Buffer.isBuffer(packet) === false || packet.length === 0) {
      return;
    }

    // SILK, hybrid and CELT use different frame duration tables.
    let config = packet[0] >> 3;
    let frameSamples = config < 12 ? OPUS_SILK_SAMPLES[config & 3] : config < 16 ? 480 << (config & 1) : 120 << (config & 3);
    let code = packet[0] & 3;
    if (code === 3 && packet.length < 2) {
      return;
    }
    let frames = code === 0 ? 1 : code === 3 ? packet[1] & 63 : 2;
    let samples = frameSamples * frames;
    return samples > 0 && samples <= 5760 ? samples : undefined; // 120 ms maximum
  }

  video = { codec: CODEC.H264, clockRate: 90000 };
  audio = { codec: CODEC.OPUS, sampleRate: 48000, channels: 2 };

  stats = {
    lifecycle: {
      connectingAt: undefined,
      connectedAt: undefined,
      readyAt: undefined,
      closedAt: undefined,
      reconnects: 0,
      reconnectReasons: {},
    },

    media: undefined,
  };

  #state = WebRTC.STATE.CLOSED; // Current transport lifecycle state
  #decoderReady = undefined; // Live tracks start blocked until the consumer accepts a keyframe.
  #reportedVideoMetadata = {}; // Last video metadata reported to debug logs
  #videoIntervals = new Float64Array(VIDEO_FPS_INTERVALS);
  #videoIntervalCount = 0;
  #lastVideoMetadataTimestamp = undefined; // Last source video timestamp used for FPS learning
  #videoParser = undefined; // Parameter sets belong to a single source generation
  #bitrateWindows = {}; // Per-media rolling byte counters for bitrate estimation

  // Internal data only for this class
  #session = undefined; // Current peer and its signalling, media queues and timers
  #closing = undefined; // Concurrent close requests share the same teardown promise
  #client = undefined; // Foyer client retained across source reconnects
  #account = undefined; // Account UUID used to scope the Foyer client and camera IDs
  #ids = undefined; // Google device ID for view intent and talkback, streaming device ID for JoinStream
  #hevc = false; // Allow an H.265 offer alongside H.264

  constructor(options = {}) {
    this.#resetMediaStats();

    // Optional consumer callback interface.
    this.consumer = typeof options?.consumer === 'object' && options.consumer !== null ? options.consumer : {};

    // Optional logger passed through by the owning device.
    this.log = options?.log;
    this.description = options?.description;
    this.ffmpegDebug = options?.ffmpegDebug === true;

    this.#hevc = options.allowHEVC === true;
    this.video.codecPending = this.#hevc;
    this.update(options);
  }

  // Extra playout time for direct live receivers, independent of packet reordering.
  get videoDelayMs() {
    let delay = this.#session?.video.delay;
    // Fade in between 5 and 10 fps. A sparse stream does not need another frame of delay.
    let scale = delay?.period > 0 ? Math.min(1, Math.max(0, (1000 / delay.period - 5) / 5)) : 1;
    return delay === undefined ? 0 : (delay.jitter + delay.repair) * scale;
  }

  // Recovery previews and ordered delivery share one parser per source generation.
  get videoParser() {
    let Codec = WebRTC.VIDEO_CODECS.get(this.video.codec ?? CODEC.H264);
    if (Codec !== undefined) {
      this.#videoParser ??= new Codec();
      if (this.#videoParser.constructor === Codec) {
        return this.#videoParser;
      }
    }
  }

  get state() {
    return this.#state;
  }

  get decoderReady() {
    return this.#decoderReady === true;
  }

  // A token refresh can reuse the current peer. Changing the account, endpoint
  // or device invalidates the camera IDs resolved for the previous identity.
  update(options = {}) {
    if (options === null || typeof options !== 'object') {
      return;
    }

    let account = options.apiAccess?.accountUUID ?? this.#account;
    let fieldTest = options.apiAccess?.fieldTest ?? this.fieldTest ?? false;
    let uuid = options.apiAccess?.resourceId ?? options.uuid ?? this.uuid;
    let replaceClient = this.#account !== account || fieldTest !== this.fieldTest;

    if (replaceClient === true || this.uuid !== uuid) {
      this.#ids = undefined;
      if (this.#session !== undefined) {
        this.log?.debug?.('Google Home camera identity changed during an active WebRTC session for uuid "%s"', this.uuid);
        this.close('identity-changed');
      }
    }

    this.uuid = uuid;
    if (options.cameraIds !== undefined) {
      this.#ids = options.cameraIds;
    }

    if (this.#account !== account) {
      this.token = undefined;
    }
    if (typeof options.apiAccess?.oauth2 === 'string' && options.apiAccess.oauth2.trim() !== '') {
      this.token = options.apiAccess.oauth2;
    }

    // Read the current token on each call so a refresh also applies to an open stream.
    if (replaceClient === true || this.#client === undefined) {
      this.#client?.release();
      this.#account = account;
      this.fieldTest = fieldTest;
      this.#client = createFoyerTransport({
        uuid: account,
        log: this.log,
        fieldTest,
        getAuthHeader: () =>
          this.#account === account && this.fieldTest === fieldTest && this.token !== undefined ? 'Bearer ' + this.token : '',
      });
    }
  }

  // A resolved identity belongs to this attempt only. Direct callers can configure their own default.
  async open(signal, cameraIds = this.#ids) {
    if (signal?.aborted === true) {
      return false;
    }
    if (this.#session?.opening !== undefined) {
      return this.#session.opening.promise;
    }
    if (this.#session !== undefined || this.#closing !== undefined) {
      return false;
    }

    // View intent and talkback use the Google device ID. JoinStream uses the streaming ID from the same account.
    let { googleDeviceId, streamingDeviceId } = cameraIds ?? {};
    if ([googleDeviceId, streamingDeviceId].some((id) => typeof id !== 'string' || id.trim().length === 0) === true) {
      this.log?.debug?.('Google Home camera IDs not resolved for uuid "%s"', this.uuid);
      this.setState(WebRTC.STATE.CLOSED, { reason: 'google-device-id-missing' });
      return false;
    }

    this.stats.webrtc = undefined;
    this.video.codecPending = this.#hevc;

    // Keep wall clock steps out of queue expiry, drift estimation and recovery.
    let origin = Date.now() - performance.now();
    let client = this.#client;
    let session = {
      opening: Promise.withResolvers(),
      now: () => Math.floor(origin + performance.now()),
      googleDeviceId,
      streamingDeviceId,
      resolution: 'VIDEO_RESOLUTION_QUAD_HIGH',
      rpc: (method, data, options) => client.command(GOOGLE_HOME_FOYER_PREFIX, 'CameraService', method, data, options),
      talk: { active: false, sequenceNumber: 0, timestamp: Math.floor(Math.random() * 0xffffffff) },
      audio: { hz: this.audio.sampleRate, nacks: 0 },
      video: { hz: this.video.clockRate, formats: new Map(), payloadBytes: 0, repairedFrames: 0 },
    };
    // The peer owns the negotiation. Close can release every caller even
    // when Werift is still applying the answer or Foyer has yet to reply.
    this.#session = session;
    let cancel = () => {
      if (this.#session === session) {
        void this.close(signal?.aborted === true ? undefined : 'open-timeout');
      }
    };
    let deadline = setTimeout(cancel, OPEN_TIMEOUT);
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      this.setState(WebRTC.STATE.CONNECTING);
      if (this.#session === session) {
        void this.#connect(session);
      }
      return await session.opening.promise;
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', cancel);
      session.opening = undefined;
    }
  }

  async #connect(session) {
    let { audio, video, googleDeviceId, streamingDeviceId } = session;
    let failure = 'peer-setup-failed';
    try {
      // Both bundled tracks share a transport sequence space for congestion feedback.
      let transportSequence = werift.useTransportWideCC();
      let videoFeedback = [
        { type: 'ccm', parameter: 'fir' },
        { type: 'nack' },
        { type: 'nack', parameter: 'pli' },
        { type: 'goog-remb' },
        werift.useTWCC(),
      ];
      // Offer and answer share one ordered list of primary/repair pairs.
      let offered = VIDEO_FORMATS.filter((format) => this.#hevc === true || format.codec === CODEC.H264);
      let peer = new werift.RTCPeerConnection({
        iceUseIpv4: true,
        iceUseIpv6: false,
        bundlePolicy: 'max-bundle',
        // Keep wire sequences. Late probe padding can still close a gap in a queued picture.
        filterProbePaddingOnReceiveRtp: false,
        codecs: {
          audio: [
            new werift.RTCRtpCodecParameters({
              mimeType: 'audio/opus',
              clockRate: 48000,
              channels: 2,
              rtcpFeedback: [{ type: 'nack' }, werift.useTWCC()],
              parameters: 'minptime=10;useinbandfec=1',
              payloadType: RTP_OPUS_AUDIO_PAYLOAD_TYPE,
            }),
          ],
          video: offered.flatMap(({ mimeType, id, rtx, parameters }) => [
            new werift.RTCRtpCodecParameters({ mimeType, clockRate: video.hz, rtcpFeedback: videoFeedback, payloadType: id, parameters }),
            new werift.RTCRtpCodecParameters({ mimeType: 'video/rtx', clockRate: video.hz, parameters: 'apt=' + id, payloadType: rtx }),
          ]),
        },
        headerExtensions: {
          audio: [werift.useAudioLevelIndication(), transportSequence],
          video: [transportSequence],
        },
      });
      session.peer = peer;
      session.extension = transportSequence.uri;

      // Google opens the notification channel. The local channel includes data transport in the initial offer.
      peer.onDataChannel.subscribe((channel) => {
        if (session !== this.#session) {
          return;
        }
        if (channel.label === 'lms_notifications') {
          this.#watchNotifications(session, channel);
        } else if (channel.label === 'lms_timing') {
          this.#watchTiming(session, channel);
        }
      });
      peer.createDataChannel('webrtc-datachannel');
      audio.transceiver = peer.addTransceiver('audio', { direction: 'sendrecv' });
      video.transceiver = peer.addTransceiver('video', { direction: 'recvonly' });
      audio.transceiver.onTrack.subscribe((track) => this.#attach(session, audio, track));
      video.transceiver.onTrack.subscribe((track) => this.#attach(session, video, track));

      // Wake the camera while Werift gathers candidates for a single Foyer offer.
      failure = 'view-intent-failed';
      let [intent, offer] = await Promise.all([
        session.rpc('SendCameraViewIntent', {
          request: [{ googleDeviceId: { googleUuid: googleDeviceId }, command: 'VIEW_INTENT_START' }],
        }),
        peer.createOffer().then(async (description) => {
          if (session === this.#session) {
            // Candidate gathering updates the local SDP that Foyer needs to reach this peer.
            await peer.setLocalDescription(description);
            return peer.localDescription ?? description;
          }
        }),
      ]);
      if (session !== this.#session) {
        return;
      }
      if (intent?.status !== 0 || !offer?.sdp) {
        return this.close(failure);
      }

      failure = 'offer-rejected';
      session.offer = session.rpc('JoinStream', {
        command: 'offer',
        deviceId: streamingDeviceId,
        local: false,
        streamContext: 'STREAM_CONTEXT_DEFAULT',
        initialPlaybackState: 'INITIAL_PLAYBACK_STATE_PLAYING',
        requestedVideoResolution: session.resolution,
        sdp: offer.sdp,
      });
      let reply = await session.offer;

      // The RPC can succeed even when the camera refuses playback, for example when its privacy switch is on.
      let answer = reply?.data?.[0];
      let status = answer?.joinStreamStatus ?? 0;
      if (
        reply?.status !== 0 ||
        status !== 0 ||
        answer?.responseType !== 'answer' ||
        typeof answer.streamId !== 'string' ||
        answer.streamId.length === 0 ||
        typeof answer.sdp !== 'string' ||
        answer.sdp.length === 0
      ) {
        if (session !== this.#session) {
          return;
        }
        this.log?.debug?.(
          'WebRTC offer rejected for "%s" gRPC status: %s, join status: %s',
          this.uuid,
          reply?.status,
          JOIN_STREAM_REASONS[status] === undefined ? status : status + ' (' + JOIN_STREAM_REASONS[status] + ')',
        );
        return this.close(failure);
      }
      session.id = answer.streamId;
      if (session !== this.#session) {
        // A delayed answer may name a stream already reused by a replacement.
        if (this.#session?.offer !== undefined) {
          await Promise.allSettled([this.#session.offer]);
        }
        if (this.#session?.id !== session.id) {
          await this.#endStream(session);
        }
        return;
      }
      failure = 'set-remote-description-failed';
      await peer.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
      if (session !== this.#session) {
        return;
      }

      // Only negotiated primary payloads can select the decoder. If both
      // survive the answer, defer binding until the first media packet.
      for (let codec of video.transceiver.codecs) {
        let format = offered.find(
          (entry) => entry.id === codec.payloadType && entry.mimeType.toLowerCase() === codec.mimeType.toLowerCase(),
        );
        if (format !== undefined) {
          video.formats.set(format.id, { ...format, negotiated: codec, Codec: WebRTC.VIDEO_CODECS.get(format.codec) });
        }
      }
      this.log?.debug?.(
        'WebRTC offered %s for "%s". Answer accepted %s',
        offered.map((format) => format.codec.toUpperCase()).join(', '),
        this.uuid,
        [...video.formats.values()].map((format) => format.codec.toUpperCase()).join(', ') || 'neither',
      );
      if (video.formats.size === 0) {
        await this.close();
        return;
      }
      if (video.formats.size === 1) {
        this.#bind(video, video.formats.values().next().value);
      }

      // A codec notification can synchronously retire this session.
      if (session !== this.#session) {
        return;
      }

      // Werift handles video NACKs internally. Use the answered Opus feedback,
      // never the local offer or a parameterised video request such as nack pli.
      let { currentDirection, codecs } = audio.transceiver;
      let opus = codecs.find((codec) => codec.payloadType === RTP_OPUS_AUDIO_PAYLOAD_TYPE && codec.mimeType.toLowerCase() === 'audio/opus');
      audio.nackNegotiated =
        (currentDirection === 'sendrecv' || currentDirection === 'recvonly') &&
        opus?.rtcpFeedback.some((feedback) => feedback.type.toLowerCase() === 'nack' && feedback.parameter === undefined) === true;

      session.started = session.now();
      session.watch = setInterval(() => this.#watch(session), WATCH_INTERVAL_MS);

      // ICE establishes connectivity. The first accepted keyframe makes the source ready for playback.
      let iceChanged = () => {
        if (session !== this.#session) {
          return;
        }
        let state = peer.iceConnectionState;
        if (state === 'connected' || state === 'completed') {
          if (this.#state === WebRTC.STATE.CONNECTING) {
            this.setState(WebRTC.STATE.CONNECTED);
          }
        } else if (state === 'failed' || state === 'disconnected' || (state === 'closed' && this.consumer.active?.() === true)) {
          this.#reconnect('ice-' + state);
        }
      };

      // Check the current state in case ICE connected while the remote description was being applied.
      peer.iceConnectionStateChange.subscribe(iceChanged);
      iceChanged();
      if (session !== this.#session) {
        return;
      }
      // Use the answer's private candidates as the existing signal for local access.
      // Requesting local access alone does not mean Google offered a LAN endpoint.
      let localAccessGranted =
        /a=candidate:.* (10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+|fd[0-9a-f]{2}:[0-9a-f:]+)/i.test(
          answer.sdp || '',
        ) === true;

      if (localAccessGranted === false) {
        session.extend = setInterval(async () => {
          // Allow one renewal at a time. A late failure belongs to the peer that requested the extension.
          if (session !== this.#session || this.#state !== WebRTC.STATE.READY || session.extending === true) {
            return;
          }
          session.extending = true;
          let result = await session
            .rpc('JoinStream', { command: 'extend', deviceId: streamingDeviceId, streamId: session.id })
            .catch(() => undefined);
          session.extending = false;
          if (session === this.#session && result?.data?.[0]?.streamExtensionStatus !== 'STATUS_STREAM_EXTENDED') {
            this.#reconnect('extend-failed');
          }
        }, EXTEND_INTERVAL);
      }
      session.opening.resolve();
    } catch {
      // A rejected SDP can include private candidates or credentials.
      if (session === this.#session) {
        await this.close(failure);
      }
    }
  }

  // Only the current Foyer session changes quality. Coalesce tier changes
  // while a request is in flight and leave the camera's saved setting alone.
  async requestVideoSize(shortEdge) {
    let session = this.#session;
    if (session?.id === undefined || this.#state !== WebRTC.STATE.READY) {
      return;
    }
    let target = shortEdge <= 360 ? 'VIDEO_RESOLUTION_STANDARD'
      : shortEdge <= 720 ? 'VIDEO_RESOLUTION_FULL_HIGH' : 'VIDEO_RESOLUTION_QUAD_HIGH';
    if (session.pendingResolution !== undefined) {
      session.pendingResolution = target;
      return;
    }
    while (this.#state === WebRTC.STATE.READY && target !== session.resolution) {
      session.pendingResolution = target;
      let reply = await session.rpc('JoinStream', {
        command: 'modify',
        deviceId: session.streamingDeviceId,
        streamId: session.id,
        requestedVideoResolution: target,
      }).catch(() => undefined);
      if (session !== this.#session) {
        return;
      }
      let result = reply?.data?.[0];
      let accepted = reply?.status === 0 && (result?.joinStreamStatus ?? 0) === 0 && result?.streamModificationStatus === 1;
      session.resolution = accepted === true ? target : undefined;
      if (accepted === false) {
        this.log?.debug?.('WebRTC quality change unconfirmed for "%s"', this.description ?? this.uuid);
      }
      // Only a different demand arriving during the RPC needs another request.
      if (session.pendingResolution === target) {
        break;
      }
      target = session.pendingResolution;
    }
    session.pendingResolution = undefined;
  }

  #bind(video, format) {
    video.format = format;

    // Resolve the pending codec before handing the first picture to Streamer.
    if (this.video.codecPending === true) {
      this.video.codec = format.codec;
      this.video.codecPending = false;
      this.consumer?.videoCodec?.(format.codec);
    }
  }

  // Estimate the clock offset from the fastest of the last eight timing messages.
  // This is a relative baseline, independent of RTCP synchronisation and playout.
  #watchTiming(session, channel) {
    let type = getProtoType(path.join(__dirname, 'protobuf/googlehome/foyer.proto'), GOOGLE_HOME_FOYER_PREFIX + 'LiveViewTiming');
    let video = session.video;
    video.timing?.unSubscribe();
    video.reference = undefined;
    if (type === undefined) {
      return;
    }
    let offsets = [];
    let subscription = channel.onMessage.subscribe((data) => {
      if (session !== this.#session || video.timing !== subscription || Buffer.isBuffer(data) === false || data.length > 65536) {
        return;
      }
      try {
        let message = type.decode(data);
        let cloud = Number(message.cloudTimeUs);
        let sent = Number(message.sentTimeUs);
        if (
          Object.hasOwn(message, 'rtpTimestamp') === false ||
          Number.isSafeInteger(cloud) === false || Number.isSafeInteger(sent) === false ||
          cloud <= 0 || sent < cloud
        ) {
          return;
        }
        let now = session.now();
        offsets.push(now - sent / 1000);
        if (offsets.length > 8) {
          offsets.shift();
        }
        video.reference = { timestamp: message.rtpTimestamp, time: cloud / 1000 + Math.min(...offsets), receivedAt: now };
      } catch {
        // A malformed sample cannot replace the last valid reference.
      }
    });
    video.timing = subscription;
  }

  // Compare the first fragment with Google's rolling baseline. Unsigned subtraction
  // handles RTP wrap and rejects pictures preceding the reference.
  #relativeArrivalMs(video, timestamp, arrival) {
    let reference = video.reference;
    if (reference === undefined || arrival < reference.receivedAt || arrival - reference.receivedAt >= GOOGLE_TIMING_WINDOW_MS) {
      return;
    }
    let elapsed = (((timestamp - reference.timestamp) >>> 0) * 1000) / video.hz;
    let delay = arrival - reference.time - elapsed;
    if (elapsed < GOOGLE_TIMING_WINDOW_MS && delay >= 0 && delay < GOOGLE_TIMING_WINDOW_MS) {
      return Math.round(delay);
    }
  }

  // Google reports camera ingress separately from delivery to this peer.
  // Only a failed stream retires the peer. A stalled ingress can resume on its own.
  #watchNotifications(session, channel) {
    let type = getProtoType(path.join(__dirname, 'protobuf/googlehome/foyer.proto'), GOOGLE_HOME_FOYER_PREFIX + 'LiveViewNotification');
    if (type === undefined) {
      return;
    }

    let failed = type.nested.StreamState.values.STREAM_FAILED;
    let video = session.video;
    video.notifications?.unSubscribe();
    video.google = undefined;
    let sequence = 0n;
    let subscription = channel.onMessage.subscribe((data) => {
      if (this.#session !== session || video.notifications !== subscription || Buffer.isBuffer(data) === false || data.length > 65536) {
        return;
      }

      let viewport = undefined;
      let status = undefined;
      try {
        let message = type.decode(data);

        // Sequence numbers belong to this channel. Ignore older failures after a more recent status update.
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
        video.google = { status, receivedAt: session.now() };
        let { streamState, ingressState, failureReason } = status;
        if (previous?.streamState !== streamState || previous?.ingressState !== ingressState || previous?.failureReason !== failureReason) {
          this.log?.debug?.('WebRTC Google stream status for uuid "%s": %j', this.uuid, { streamState, ingressState, failureReason });
        }
      }
      if (viewport.streamState === failed) {
        this.#reconnect('google-stream-failed');
      }
    });
    video.notifications = subscription;
  }

  #endStream(session, options) {
    let end = {
      command: 'end',
      deviceId: session.streamingDeviceId,
      streamId: session.id,
      endStreamReason: 'REASON_USER_EXITED_SESSION',
    };
    return session.rpc('JoinStream', end, options);
  }

  #reconnect(reason) {
    this.setState(WebRTC.STATE.RECONNECTING, { reason });
    this.close(reason);
  }

  // Detach first so queued callbacks cannot reach another connection.
  async close(reason) {
    if (this.#state === WebRTC.STATE.CLOSED) {
      return;
    }
    if (this.#closing !== undefined) {
      // A stop during recovery cancels the pending reconnect while the original close finishes.
      if (this.#state === WebRTC.STATE.RECONNECTING) {
        this.setState(WebRTC.STATE.CLOSING);
      }
      return this.#closing;
    }
    let session = this.#session;
    if (session === undefined) {
      this.setState(WebRTC.STATE.CLOSED, { reason });
      return;
    }
    let started = session.now();
    let closing = Promise.withResolvers();
    this.#closing = closing.promise;
    // Start the final sample while the peer is attached. A slow stats
    // provider must never hold up speaker release, peer close or reconnect.
    void this.refreshDiagnostics();
    this.#session = undefined;
    clearInterval(session.watch);
    clearInterval(session.extend);
    clearTimeout(session.video.timer);
    clearTimeout(session.audio.timer);
    if (this.#state !== WebRTC.STATE.RECONNECTING) {
      this.setState(WebRTC.STATE.CLOSING);
    }
    session.video.notifications?.unSubscribe();
    session.video.timing?.unSubscribe();
    let endStarted = undefined;
    try {
      // Release the speaker before ending the stream. An outstanding STOP already owns that command.
      if (session.talk.active === true || session.talk.starting === true) {
        await this.#talk(session, false);
      } else {
        await session.talk.stopping;
      }
      endStarted = session.now();
      if (session.id !== undefined) {
        if (this.#state === WebRTC.STATE.RECONNECTING) {
          // Send once against the detached stream ID. Only local peer disposal
          // gates recovery. The old RPC owns its timeout and cannot close a new peer.
          let uuid = this.uuid;
          void this.#endStream(session, { timeout: RECONNECT_END_TIMEOUT_MS }).catch(() => {
            this.log?.debug?.('WebRTC stream end failed for "%s"', uuid);
          });
        } else {
          await this.#endStream(session);
        }
      }
    } catch {
      this.log?.debug?.('WebRTC stream end failed for "%s"', this.uuid);
    } finally {
      let peerStarted = session.now();
      endStarted ??= peerStarted;
      try {
        await session.peer?.close();
      } catch {
        this.log?.debug?.('WebRTC peer close failed for "%s"', this.uuid);
      }
      this.video.codecPending = this.#hevc;
      this.#closing = undefined;
      closing.resolve();
      session.opening?.resolve(false);
      let finished = session.now();
      let elapsed = finished - started;
      if (elapsed >= SLOW_CLOSE_MS) {
        this.log?.debug?.(
          'WebRTC teardown for "%s" took %dms (talkback %dms, Google end %dms, peer close %dms)',
          this.description ?? this.uuid,
          elapsed,
          endStarted - started,
          peerStarted - endStarted,
          finished - peerStarted,
        );
      }

      // Streamer decides whether a failed peer still has demand after teardown.
      this.setState(WebRTC.STATE.CLOSED, { reason });
    }
  }

  // Ordinary stops retain the account client. Final shutdown releases it.
  async shutdown() {
    await this.close();
    this.#client?.release();
    this.#client = undefined;
  }

  async refreshDiagnostics() {
    let tracks = this.#session;
    let closing = this.#closing;
    let peerConnection = tracks?.peer;
    let inbound = {};
    let now = Date.now();

    if (typeof peerConnection?.getStats !== 'function') {
      return this.stats.webrtc;
    }

    // Several viewers can observe the same gap. Reuse recent counters to limit calls into the peer.
    if (closing === undefined && Number.isFinite(this.stats.webrtc?.capturedAt) && now - this.stats.webrtc.capturedAt < 1000) {
      return this.stats.webrtc;
    }

    try {
      let report = await peerConnection.getStats();
      // Only the final sample may finish after detachment, and only while
      // that same close is in progress. Discard any older live read.
      if (closing === undefined ? this.#session !== tracks : this.#closing !== closing) {
        return;
      }

      // Keep connection type and timing for diagnostics. Candidate addresses stay in the peer report.
      let stats = Array.from(report?.values?.() ?? []);
      let transport = stats.find((entry) => entry?.type === 'transport');
      let candidatePair =
        (typeof transport?.selectedCandidatePairId === 'string' ? report.get(transport.selectedCandidatePairId) : undefined) ??
        stats.find((entry) => entry?.type === 'candidate-pair' && (entry?.nominated === true || entry?.state === 'succeeded'));
      let localCandidate = report.get(candidatePair?.localCandidateId);
      let remoteCandidate = report.get(candidatePair?.remoteCandidateId);

      for (let entry of stats) {
        if (entry?.type === 'inbound-rtp' && (entry?.kind === 'video' || entry?.kind === 'audio')) {
          // A peer report may still include the old track after replacement.
          let active = tracks[entry.kind].ssrc;
          if (active !== undefined && entry.ssrc !== undefined && active !== entry.ssrc) {
            continue;
          }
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

      let { audio, video } = tracks;
      if (inbound.video !== undefined && video.ssrc !== undefined) {
        let feedback = video.format?.negotiated.rtcpFeedback;
        inbound.video.plis += video.feedback.plis;
        let sampled = tracks.now();
        let elapsed = sampled - video.sampleAt;
        Object.assign(inbound.video, {
          payloadBps: elapsed > 0 ? Math.round(((video.payloadBytes - video.sampleBytes) * 8000) / elapsed) : undefined,
          reorderMs: Math.round(video.reorderMs),
          rembNegotiated: feedback?.some((entry) => entry.type === 'goog-remb') === true,
          nackNegotiated: feedback?.some((entry) => entry.type === 'nack' && entry.parameter === undefined) === true,
          retransmissions: this.stats.media.videoReorder.retransmissions,
          repairedFrames: video.repairedFrames,
          transportFeedback: video.twcc,
          // The library exposes an eight-bit sequence, not a cumulative count.
          feedbackSequence: video.twcc === true ? video.transceiver.receiver?.receiverTWCC?.fbPktCount : undefined,
        });
        video.sampleAt = sampled;
        video.sampleBytes = video.payloadBytes;
      }
      if (inbound.audio !== undefined && audio.ssrc !== undefined) {
        inbound.audio.nackNegotiated = audio.nackNegotiated;
        inbound.audio.nacks += audio.nacks;
      }

      this.stats.webrtc = {
        capturedAt: now,
        bytesReceived: transport?.bytesReceived,
        bytesSent: transport?.bytesSent,
        packetsReceived: transport?.packetsReceived,
        packetsSent: transport?.packetsSent,
        transportFeedback: {
          active: video.twcc === true,
          sequence: inbound.video?.feedbackSequence,
        },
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
        inbound,
      };
    } catch {
      if (this.#session === tracks) {
        this.log?.debug?.('WebRTC diagnostics unavailable for "%s"', this.uuid);
      }
    }

    return this.stats.webrtc;
  }

  async #talk(session, enable) {
    try {
      let result = await session.rpc('SendTalkback', {
        googleDeviceId: { value: session.googleDeviceId },
        streamId: session.id,
        command: enable === true ? 'COMMAND_START' : 'COMMAND_STOP',
      });
      return result?.status === 0;
    } catch {
      return false;
    }
  }

  async sendAudio(talkingBuffer, samples) {
    if (
      Buffer.isBuffer(talkingBuffer) !== true ||
      this.#closing !== undefined ||
      this.#session?.id === undefined ||
      typeof this.#session.audio.transceiver?.sender?.sendRtp !== 'function'
    ) {
      return;
    }

    let talk = this.#session?.talk;
    // A STOP belongs to the previous speaker. Keep only the newest packet from
    // its successor, and discard even that if the successor releases the speaker.
    if (talk.stopping !== undefined || talk.stopPending === true) {
      talk.nextPacket = talkingBuffer.length > 0 ? { data: talkingBuffer, samples } : undefined;
      return;
    }
    if (talk.starting === true) {
      talk.stopPending = talkingBuffer.length === 0;
      return;
    }
    if (talkingBuffer.length === 0) {
      if (talk.active === true) {
        await this.#stopTalkback(talk);
      }
      return;
    }

    // Wait for Google to grant the speaker. The viewer can release it while START is in flight.
    if (talk.active === false) {
      talk.starting = true;
      let started = await this.#talk(this.#session, true);
      talk.starting = false;
      if (this.#session?.talk !== talk || this.#closing !== undefined) {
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
      talk.active = true;
    }

    let header = new werift.RtpHeader();
    header.ssrc = this.#session.audio.transceiver.sender.ssrc;
    header.payloadType = RTP_OPUS_AUDIO_PAYLOAD_TYPE;
    header.sequenceNumber = talk.sequenceNumber++ & RTP_SEQUENCE_MASK;
    header.timestamp = talk.timestamp;
    header.marker = true;
    // Advance the 48 kHz clock before sending, even if a 20 or 40 ms packet is delayed or lost.
    talk.timestamp = (talk.timestamp + (samples ?? WebRTC.opusPacketSamples(talkingBuffer) ?? 960)) >>> 0;
    try {
      await this.#session.audio.transceiver.sender.sendRtp(new werift.RtpPacket(header, talkingBuffer));
    } catch (error) {
      this.log?.debug?.('WebRTC talkback send failed for uuid "%s": %s', this.uuid, error.message);
    }
  }

  async #stopTalkback(talk) {
    talk.stopPending = false;
    // Releasing the speaker leaves the same RTP sender and clock in service.
    talk.active = false;
    talk.stopping = this.#talk(this.#session, false);
    let stopped = await talk.stopping;
    talk.stopping = undefined;
    if (this.#session?.talk !== talk || this.#closing !== undefined) {
      return;
    }
    if (stopped === true) {
      this.log?.debug?.('Talking ended on uuid "%s"', this.uuid);
    }

    // Resume with the newest packet so a slow STOP cannot build up a backlog of speech.
    let next = talk.nextPacket;
    talk.nextPacket = undefined;
    if (next !== undefined) {
      await this.sendAudio(next.data, next.samples);
    }
  }

  // Keep a single queue per track and discard callbacks from superseded senders.
  #attach(session, media, track) {
    if (this.#session !== session || media.track === track) {
      return;
    }
    let video = session.video;

    // A replacement track can have a different SSRC and unrelated RTP timestamps. Reset its clock and repair state.
    clearTimeout(media.timer);
    Object.assign(media, {
      track,
      timer: undefined,
      ssrc: undefined,
      ts: undefined,
      time: undefined,
      arrival: undefined,
      rate: undefined,
      base: undefined,
      sr: undefined,
      pendingReport: undefined,
      resume: undefined,
      lastReceivedAt: undefined,
      arrivalOffset: undefined,
    });
    session.pair = undefined;
    session.rejected = false;
    if (media === video) {
      Object.assign(video, {
        reference: undefined,
        delay: {
          jitter: 0, repair: 0, repairs: 0, period: 0,
          mean: 0, variance: 4, samples: 1,
          slope: 1 / 64000, bias: 0, slopeVariance: 0.0001, covariance: 0, biasVariance: 100,
        },
        frameSpan: undefined,
        frameWait: undefined,
        primaryAt: undefined,
        gapPending: false,
        suppressed: false,
        frames: [],
        headers: {},
        count: 0,
        bytes: 0,
        // Replacing the track retires its in-flight feedback and retry budget together.
        feedback: { plis: 0, firSequence: 0 },
        reorderMs: VIDEO_REORDER_INITIAL_MS,
        missing: new Map(),
        padding: new Set(),
        highest: undefined,
        jitterMs: 0,
        jitterAt: undefined,
        last: undefined,
        released: undefined,
        replacement: undefined,
        rtxSsrc: undefined,
        twcc: false,
      });
      this.#decoderReady = false;
    } else {
      media.queue = [];
      media.lastReleasedSequence = undefined;
    }

    track.onReceiveRtcp?.subscribe?.((packet) => {
      let sender = packet?.senderInfo;

      // Reports can precede media. Once packets arrive, check the sender and RTP clock against this track.
      if (
        session !== this.#session ||
        track !== media.track ||
        packet?.type !== 200 ||
        !Number.isInteger(packet.ssrc) ||
        (media.ssrc !== undefined && media.ssrc !== packet.ssrc) ||
        typeof sender?.ntpTimestamp !== 'bigint' ||
        !Number.isInteger(sender.rtpTimestamp) ||
        (media.ts !== undefined && Math.abs((sender.rtpTimestamp - media.ts) | 0) > (media.hz * CLOCK_SYNC_MAX_ADJUSTMENT_MS) / 1000)
      ) {
        return;
      }
      let report = { id: packet.ssrc, ts: sender.rtpTimestamp, ntp: sender.ntpTimestamp, at: session.now() };
      let previous = media.sr?.id === report.id ? media.sr : undefined;
      if (report.ntp <= (previous?.ntp ?? 0n)) {
        return;
      }

      // A delayed report can look like a sender clock jump. Compare the next
      // interval before allowing that offset to affect either presentation clock.
      if (media.pendingReport?.id === report.id && media.pendingReport.ntp <= report.ntp) {
        previous = media.pendingReport;
      }
      if (previous !== undefined) {
        let elapsed = Number(report.ntp - previous.ntp) / 4294967.296;
        let duration = (((report.ts - previous.ts) | 0) * 1000) / media.hz;
        if (elapsed === 0) {
          return;
        }
        if (elapsed > Math.max(report.at - previous.at, duration) + WebRTC.AUDIO_INTERRUPTION_MS) {
          media.pendingReport = report;
          return;
        }
      }
      media.pendingReport = undefined;
      media.sr = report;

      // A single sender can establish its rate. Only relative A/V alignment needs both reports.
      if (media.base?.id !== report.id) {
        media.base = report;
      }
      let elapsed = Number(report.ntp - media.base.ntp) / 4294967.296;
      if (media.ssrc !== undefined && elapsed >= CLOCK_RATE_WINDOW_MS) {
        let rate = (((report.ts - media.base.ts) >>> 0) * 1000) / elapsed;
        if (Math.abs(rate - media.hz) <= media.hz * CLOCK_RATE_TOLERANCE) {
          media.rate = rate;
        }
        media.base = report;
      }
      this.#align(session);
    });

    track.onReceiveRtp.subscribe((packet, extensions, info) => {
      let header = packet?.header;
      let payload = packet?.payload;
      if (
        session !== this.#session ||
        track !== media.track ||
        !Buffer.isBuffer(payload) ||
        !Number.isInteger(header?.sequenceNumber) ||
        !Number.isInteger(header.timestamp)
      ) {
        return;
      }
      let { payloadType, sequenceNumber, ssrc } = header;
      let padding = payload.length === 0;
      if (
        padding === true &&
        (header.padding !== true || media.ssrc === undefined || media.ssrc !== ssrc || info?.type === 'retransmission')
      ) {
        return;
      }
      let rtpTimestamp = header.timestamp >>> 0;
      let now = session.now();
      if (media !== video) {
        if (payloadType !== undefined && payloadType !== RTP_OPUS_AUDIO_PAYLOAD_TYPE) {
          return;
        }
        media.ssrc ??= ssrc;
        if (ssrc !== media.ssrc) {
          return;
        }
        if (padding === false) {
          session.lastPacket = now;
        }
        this.#queueAudio(session, sequenceNumber & RTP_SEQUENCE_MASK, rtpTimestamp, payload, now);
        return;
      }

      // Padding occupies a sequence number but its timestamp need not match the picture.
      if (padding === true) {
        if (
          payloadType === video.format?.id &&
          video.padding.size < VIDEO_RTP_REORDER_MAX_PACKETS &&
          video.padding.has(sequenceNumber) === false &&
          (video.last === undefined || ((sequenceNumber - video.last - 1) & RTP_SEQUENCE_MASK) < RTP_SEQUENCE_WRAP / 2)
        ) {
          video.padding.add(sequenceNumber);
          video.missing.delete(sequenceNumber);
          if (video.frames.length > 0) {
            this.#drain(session, now);
          }
        }
        return;
      }

      // Report the primary codec Google sent even if it differs from the negotiated codec.
      if (video.reported !== payloadType) {
        let primary = VIDEO_FORMATS.find((entry) => entry.id === payloadType);
        if (primary !== undefined) {
          video.reported = payloadType;
          this.log?.debug?.('WebRTC received %s (PT %d) for "%s"', primary.codec.toUpperCase(), payloadType, this.uuid);
        }
      }

      let format = video.format ?? video.formats.get(payloadType);
      if (format === undefined) {
        return;
      }
      let repaired = info?.type === 'retransmission';

      // Werift normally restores repairs. Raw RTX carries the original sequence number in its first two bytes.
      if (payloadType === format.rtx) {
        if (payload.length < 3 || video.ssrc === undefined) {
          return;
        }
        video.rtxSsrc ??= ssrc;
        if (video.rtxSsrc !== ssrc) {
          return;
        }
        sequenceNumber = payload.readUInt16BE(0);
        payload = payload.subarray(2);
        repaired = true;
      } else {
        if (payloadType !== format.id) {
          return;
        }
        if (video.format === undefined) {
          this.#bind(video, format);
        }
        video.ssrc ??= ssrc;
        if (video.ssrc !== ssrc) {
          return;
        }
      }

      // Keep the bitrate hint until Werift sees a transport sequence and has a feedback receiver for it.
      if (Number.isInteger(extensions?.[session.extension])) {
        let feedback = video.transceiver.receiver?.receiverTWCC;
        video.twcc = feedback !== undefined && feedback.twccRunning !== false;
      }
      // Restored RTX numbers cannot measure a gap between primary arrivals.
      if (this.ffmpegDebug === true && repaired === false) {
        let gapMs = now - video.primaryAt;
        if (gapMs >= VIDEO_SILENCE_MS && video.gapPending !== true) {
          let gap = {
            gapMs,
            sequenceStep: ((sequenceNumber - video.primarySequence) << 16) >> 16,
            rtpStepMs: Math.round((((rtpTimestamp - video.primaryTimestamp) | 0) * 1000) / video.hz),
            senderReportAgeMs: video.sr?.at === undefined ? null : now - video.sr?.at,
            audioAgeMs: this.stats.media.lastAudioAt === undefined ? null : now - this.stats.media.lastAudioAt,
            requestedPicture: video.feedback.requestAt >= video.primaryAt,
          };
          if (video.google !== undefined) {
            gap.google = { ...video.google.status, ageMs: now - video.google.receivedAt };
          }
          let relativeArrivalMs = this.#relativeArrivalMs(video, rtpTimestamp, now);
          if (relativeArrivalMs !== undefined) {
            gap.timing = {
              referenceAgeMs: now - video.reference.receivedAt,
              relativeArrivalMs,
              previousFrameSpanMs: video.frameSpan,
              previousFrameWaitMs: video.frameWait,
            };
          }
          // Limit cumulative receiver stats to one outstanding read per track.
          video.gapPending = true;
          this.refreshDiagnostics()
            .then((stats) => {
              if (session === this.#session && media.track === track) {
                this.log?.debug?.('WebRTC video gap for uuid "%s": %j', this.uuid, { ...gap, inbound: stats?.inbound?.video });
              }
            })
            .finally(() => {
              if (video.track === track) {
                video.gapPending = false;
              }
            });
        }
        video.primaryAt = now;
        video.primarySequence = sequenceNumber;
        video.primaryTimestamp = rtpTimestamp;
      }
      if (repaired === true) {
        this.stats.media.videoReorder.retransmissions++;
      }

      // Check both counters across rollover. A late repair cannot reopen a picture that has left the queue.
      if (
        (video.last !== undefined && ((sequenceNumber - video.last - 1) & RTP_SEQUENCE_MASK) >= RTP_SEQUENCE_WRAP / 2) ||
        (video.released !== undefined && ((rtpTimestamp - video.released) | 0) <= 0)
      ) {
        this.stats.media.videoReorder.latePackets++;
        return;
      }
      session.lastPacket = now;
      this.#picture(session, payload, sequenceNumber, rtpTimestamp, header.marker === true, now, repaired);
    });
  }

  // Only Opus reorders individual packets. Video repair operates on complete pictures.
  #queueAudio(session, sequenceNumber, rtpTimestamp, payload, receivedAt) {
    let audio = session.audio;
    let { queue, lastReleasedSequence } = audio;
    // Walk back only for a late packet. A late insertion inherits the
    // original gap deadline so it cannot delay packets already waiting.
    if (lastReleasedSequence !== undefined) {
      let distance = (sequenceNumber - lastReleasedSequence) & RTP_SEQUENCE_MASK;
      if (distance === 0 || distance > RTP_SEQUENCE_WRAP / 2) {
        return;
      }
    }
    let index = queue.length;
    while (index > 0) {
      let distance = (sequenceNumber - queue[index - 1].sequenceNumber) & RTP_SEQUENCE_MASK;
      if (distance === 0) {
        return;
      }
      if (distance < RTP_SEQUENCE_WRAP / 2) {
        break;
      }
      index--;
    }
    let gapDeadline = queue[index]?.gapDeadline ?? receivedAt + WebRTC.AUDIO_INTERRUPTION_MS;
    let packet = { sequenceNumber, rtpTimestamp, payload, receivedAt, gapDeadline };
    if (index === queue.length) {
      // Werift delivers wire sequence numbers with probe filtering disabled.
      // Only an append exposes a new hole. One NACK covers at most 17 packets.
      let previous = queue.at(-1)?.sequenceNumber ?? lastReleasedSequence;
      let missing = previous === undefined ? 0 : ((sequenceNumber - previous) & RTP_SEQUENCE_MASK) - 1;
      if (audio.nackNegotiated === true && missing > 0 && missing <= 17) {
        let { rtcpSsrc, dtlsTransport } = audio.transceiver.receiver;
        let lost = Array.from({ length: missing }, (_, offset) => (previous + offset + 1) & RTP_SEQUENCE_MASK);
        let feedback = new werift.GenericNack({ senderSsrc: rtcpSsrc, mediaSourceSsrc: audio.ssrc, lost });
        dtlsTransport.sendRtcp([new werift.RtcpTransportLayerFeedback({ feedback })])
          .then(() => {
            audio.nacks++;
          })
          .catch(() => {
            this.log?.debug?.('Unable to send WebRTC Opus NACK for "%s"', this.uuid);
          });
      }
      queue.push(packet);
    } else {
      queue.splice(index, 0, packet);
    }
    this.#audio(session);
  }

  #audio(session) {
    let audio = session.audio;
    let { queue } = audio;
    let now = session.now();
    let count = 0;
    let deadline = undefined;

    // Release contiguous packets immediately after startup. A full queue
    // releases its head even when the missing predecessor has not arrived.
    for (let packet of queue) {
      deadline = packet.receivedAt + AUDIO_RTP_REORDER_DELAY_MS;
      if (audio.lastReleasedSequence !== undefined) {
        let distance = (packet.sequenceNumber - audio.lastReleasedSequence) & RTP_SEQUENCE_MASK;
        if (distance === 0 || distance > RTP_SEQUENCE_WRAP / 2) {
          count++;
          continue;
        }
        deadline = distance === 1 ? now : packet.gapDeadline;
      }

      if (now < deadline && queue.length - count < AUDIO_RTP_REORDER_MAX_PACKETS) {
        break;
      }

      audio.lastReleasedSequence = packet.sequenceNumber;
      count++;
      if (packet.payload.length === 0) {
        continue;
      }
      // Use the original arrival time so a wait in the reorder queue cannot look like an audio interruption.
      let time = this.#time(session, audio, packet.rtpTimestamp, packet.receivedAt);
      if (time !== undefined) {
        audio.time += this.audioClockAdjustment(audio, time, session.video.time, packet.receivedAt);
        this.emitMedia({ type: WebRTC.MEDIA_TYPE.AUDIO, timestamp: audio.time, data: packet.payload });
        if (session !== this.#session || audio.queue !== queue) {
          return;
        }
      }
    }

    if (count > 0) {
      queue.copyWithin(0, count);
      queue.length -= count;
    }

    // A timer releases queued audio if no further packet arrives to trigger delivery.
    if (audio.timer === undefined && queue.length > 0 && session === this.#session) {
      audio.timer = setTimeout(
        () => {
          audio.timer = undefined;
          if (session === this.#session) {
            this.#audio(session);
          }
        },
        Math.max(1, deadline - session.now()),
      );
    }
  }

  // A report pair describes relative media time even when RTP origins differ.
  // Apply the same translation to both clocks without rewinding either track.
  #align(session) {
    let { video, audio, pair } = session;
    if (
      !video.sr ||
      !audio.sr ||
      (video.time === undefined && audio.time === undefined) ||
      (video.ssrc !== undefined && video.sr.id !== video.ssrc) ||
      (audio.ssrc !== undefined && audio.sr.id !== audio.ssrc) ||
      (pair !== undefined && (video.sr.ntp <= pair.video || audio.sr.ntp <= pair.audio))
    ) {
      return;
    }
    let tracks = [video, audio];

    // Subtract the 64-bit NTP values before converting to milliseconds to preserve fractional precision.
    let times = tracks.map(
      (track) =>
        Number(track.sr.ntp - video.sr.ntp) / 4294967.296 +
        ((((track.ts ?? track.sr.ts) - track.sr.ts) | 0) * 1000) / (track.rate ?? track.hz),
    );

    // The later origin keeps both tracks moving forward. An unseen track can inherit that origin from its sender report.
    let origins = tracks.map((track, index) => (track.time ?? -Infinity) - times[index]);
    let origin = Math.max(...origins);
    let now = session.now();
    let adjustment = Math.max(...tracks.map((track, index) => Math.abs(origin + times[index] - (track.time ?? now))));
    if (adjustment > CLOCK_SYNC_MAX_ADJUSTMENT_MS) {
      if (pair !== undefined) {
        pair.shift = undefined;
      }
      if (session.rejected !== true) {
        this.log?.debug?.('Ignoring implausible WebRTC clock correction for "%s"', this.uuid);
      }
      session.rejected = true;
      return;
    }
    session.pair = {
      video: video.sr.ntp,
      audio: audio.sr.ntp,
      lead: pair?.lead ?? Math.max(0, origin + times[0] - (video.arrival ?? now), origin + times[1] - (audio.arrival ?? now)),
    };
    // Require two independent reports to confirm a pause after initial alignment.
    if (pair !== undefined) {
      let shift = origins[1] - origins[0];
      let behind = shift > 0 ? video : audio;
      let tolerance = WebRTC.AUDIO_INTERRUPTION_MS;
      if (adjustment <= tolerance || behind.arrival === undefined || behind.time + adjustment > behind.arrival + pair.lead + tolerance) {
        return;
      }
      if (pair.shift === undefined || Math.abs(pair.shift - shift) > tolerance) {
        session.pair.shift = shift;
        return;
      }
    }
    for (let [index, track] of tracks.entries()) {
      track.ts ??= track.sr.ts;
      track.time = origin + times[index];
    }
  }

  #time(session, track, timestamp, arrival) {
    if (track.ts === undefined) {
      track.ts = timestamp;
      track.time = arrival;
      this.#align(session);
    }

    // Signed subtraction turns a forward step across the 32-bit RTP rollover into a small positive interval.
    let delta = (timestamp - track.ts) | 0;
    if (track.arrival !== undefined && delta <= 0) {
      return;
    }
    track.time += (delta * 1000) / (track.rate ?? track.hz);
    track.arrival = arrival;
    track.ts = timestamp;
    return track.time;
  }

  #picture(session, payload, sequenceNumber, rtpTimestamp, marker, now, repaired) {
    let video = session.video;
    let queue = video.frames;

    // A repair consumes a packet slot, not another picture. A duplicate
    // consumes neither, even when the queue is at its limit.
    let index = queue.length - 1;
    while (index >= 0 && ((rtpTimestamp - queue[index].ts) | 0) < 0) {
      index--;
    }
    let frame = queue[index]?.ts === rtpTimestamp ? queue[index] : undefined;
    if (frame?.parts.has(sequenceNumber) === true) {
      return;
    }

    // Drop a burst as one discontinuity. Never keep a partial tail as the
    // beginning of a new picture after the packet budget is exhausted.
    if (
      video.count >= VIDEO_RTP_REORDER_MAX_PACKETS ||
      video.bytes + payload.length > MAX_FRAME_BYTES * 2 ||
      (frame === undefined && queue.length >= VIDEO_RTP_REORDER_MAX_GROUPS)
    ) {
      this.stats.media.videoReorder.overflowDrops++;
      this.#recordVideoDrop(queue[0]?.hasKeyFrame === true ? 'jitter-keyframe-incomplete' : 'jitter-frame-incomplete');
      video.released = queue.at(-1)?.ts;
      video.last = undefined;
      video.missing.clear();
      video.padding.clear();
      video.highest = undefined;
      video.reorderMs = VIDEO_REORDER_INITIAL_MS;
      queue.length = 0;
      index = -1;
      video.count = 0;
      video.bytes = 0;
      video.replacement = undefined;
      this.#decoderReady = false;
      if (payload.length > MAX_FRAME_BYTES || (video.released !== undefined && ((rtpTimestamp - video.released) | 0) <= 0)) {
        this.#watch(session);
        return;
      }
    }

    if (frame === undefined) {
      index++;
      frame = {
        ts: rtpTimestamp, first: sequenceNumber, last: sequenceNumber, start: now,
        parts: new Map(), bytes: 0, hasKeyFrameStart: false,
      };
      queue.splice(index, 0, frame);
    } else if (((sequenceNumber - frame.first) & RTP_SEQUENCE_MASK) >= RTP_SEQUENCE_WRAP / 2) {
      // Use the earliest sequence for the source clock, but keep the first arrival for expiry.
      frame.first = sequenceNumber;
      frame.anchor = now;
    } else if (((sequenceNumber - frame.last) & RTP_SEQUENCE_MASK) < RTP_SEQUENCE_WRAP / 2) {
      frame.last = sequenceNumber;
    }
    let info = video.format.Codec.getPayloadInfo(payload);
    if (this.#state !== WebRTC.STATE.READY && video.last === undefined && video.count === 0 && info.hasKeyFrame !== true) {
      this.#request(session);
    }
    info.payload = payload;
    // Werift owns NACK scheduling. Measure repair delays without sending duplicate feedback.
    let step = video.highest === undefined ? 1 : (sequenceNumber - video.highest) & RTP_SEQUENCE_MASK;
    if (repaired === false) {
      video.payloadBytes += payload.length;
    }
    if (step > 0 && step < RTP_SEQUENCE_WRAP / 2) {
      if (step - 1 + video.missing.size > VIDEO_MAX_PENDING_REPAIRS) {
        video.missing.clear();
      } else {
        for (let offset = 1; offset < step; offset++) {
          let missing = (video.highest + offset) & RTP_SEQUENCE_MASK;
          if (video.padding.has(missing) === false) {
            video.missing.set(missing, now);
          }
        }
      }
      video.highest = sequenceNumber;
      if (repaired === false) {
        if (video.jitterAt !== undefined) {
          let variation = now - video.jitterAt - (((rtpTimestamp - video.jitterTimestamp) | 0) * 1000) / video.hz;
          video.jitterMs += (Math.abs(variation) - video.jitterMs) / 16;
        }
        video.jitterAt = now;
        video.jitterTimestamp = rtpTimestamp;
      }
    } else if (video.missing.has(sequenceNumber) === true) {
      let delay = now - video.missing.get(sequenceNumber);
      video.missing.delete(sequenceNumber);
      if (repaired === true) {
        // One picture can contain many repairs. Keep the slowest and widen
        // immediately, but never shorten the wait for an unfinished picture.
        frame.repairWindow = Math.max(frame.repairWindow ?? VIDEO_REORDER_MIN_MS, 2 * delay + video.jitterMs);
        video.reorderMs = Math.min(VIDEO_RTP_REORDER_MAX_MS, Math.max(video.reorderMs, frame.repairWindow));
      }
    }
    frame.repaired ||= repaired;
    frame.parts.set(sequenceNumber, info);
    frame.end = now;
    frame.bytes += payload.length;
    frame.markerSeen ||= marker;
    frame.hasKeyFrame ||= info.hasKeyFrame;
    frame.hasKeyFrameStart ||= info.hasKeyFrameStart;
    frame.hasFragmentedNal ||= info.hasFragmentedNal;
    frame.hasFragmentStart ||= info.hasFragmentStart;
    frame.hasFragmentEnd ||= info.hasFragmentEnd;
    video.bytes += payload.length;
    video.count++;

    // Only a decoder-validated independent frame can supersede pending loss.
    frame.media = undefined;
    if (frame === video.replacement) {
      video.replacement = undefined;
    }
    if (frame !== queue[0] && frame.hasKeyFrame === true && frame.markerSeen === true) {
      let media = this.#preparePicture(video, frame, queue[index - 1].last);
      if (media?.keyFrame === true) {
        video.replacement = frame;
      }
    }
    // Revisit the head only when it can complete, needs repair or may extend its wait.
    if (frame !== queue[0] && queue[0].blocked !== undefined && video.replacement === undefined && now < video.wake) {
      return;
    }
    if (queue.length > 1 || step !== 1 || frame.markerSeen === true || frame.deadline === undefined ||
      now + (frame.hasKeyFrame === true ? VIDEO_FRAGMENT_WAIT_MS : 0) >= frame.deadline) {
      this.#drain(session, now);
    }
  }

  // Preview and delivery share one decision. Undefined waits for more packets,
  // null retires a malformed picture, and a valid picture can be reused on delivery.
  #preparePicture(video, frame, previous) {
    // A keyframe needs its marker before either preview or delivery.
    if (frame.hasKeyFrame === true && frame.markerSeen !== true) {
      return;
    }

    // Sequence continuity is independent of NACK negotiation and repair bookkeeping.
    let span = (frame.last - frame.first) & RTP_SEQUENCE_MASK;
    let missing = span + 1 - frame.parts.size;
    let expected = previous === undefined ? frame.first : (previous + 1) & RTP_SEQUENCE_MASK;
    if (video.padding.size > 0) {
      // Probes may fall between pictures or between fragments of the same picture.
      while (expected !== frame.first && video.padding.has(expected) === true) {
        expected = (expected + 1) & RTP_SEQUENCE_MASK;
      }
      if (missing > 0 && missing <= video.padding.size) {
        for (let sequence of video.padding) {
          if (((sequence - frame.first) & RTP_SEQUENCE_MASK) <= span && frame.parts.has(sequence) === false) {
            missing--;
          }
        }
      }
    }
    let gap = frame.first !== expected;
    if (video.format.Codec.isTimestampGroupComplete(frame) === false) {
      frame.contiguous = missing === 0 && gap === false;
      return;
    }
    if (missing !== 0 || (gap === true && frame.hasKeyFrame !== true && this.#decoderReady === true)) {
      return;
    }
    // A gap before a keyframe can hide a resolution change. Don't let a
    // replacement borrow the old headers while that gap is awaiting repair.
    let head = video.frames[0];
    let needsHeaders = frame.hasKeyFrame === true && (gap === true || (frame !== head && head.media === null));
    let headers = needsHeaders === true ? undefined : video.headers;
    // An earlier picture may have replaced or invalidated the preview's headers.
    if (frame.media === undefined || frame.previewHeaders !== headers) {
      if (frame.hasKeyFrame === true) {
        frame.previewHeaders = headers;
      }
      frame.media = this.#assemble(video, frame, headers ?? {}) ?? null;
    }
    return needsHeaders === true && frame.media === null ? undefined : frame.media;
  }

  // Fragment state belongs to one RTP timestamp. Stage changed parameter sets
  // separately so previewing a recovery picture cannot alter the active decoder.
  #assemble(video, frame, headers) {
    if (frame.bytes > MAX_FRAME_BYTES) {
      return;
    }

    let { Codec } = video.format;
    let nals = [];
    let state = undefined;
    let picture = false;

    // Walk the RTP sequence once. Padding occupies wire sequence numbers
    // but is not part of the contiguous fragment sequence passed to the codec.
    let sequence = frame.first;
    for (let partIndex = 0; partIndex < frame.parts.size; partIndex++) {
      let part = frame.parts.get(sequence);
      while (part === undefined && video.padding.has(sequence) === true) {
        sequence = (sequence + 1) & RTP_SEQUENCE_MASK;
        part = frame.parts.get(sequence);
      }
      sequence = (sequence + 1) & RTP_SEQUENCE_MASK;
      if (part === undefined || part.failure !== undefined) {
        return;
      }

      if (part.hasFragmentedNal === true) {
        state ??= { fuParts: [], fuBytes: 0 };
        let result = Codec.acceptFu(state, part.payload, {
          sequenceNumber: partIndex,
          rtpTimestamp: frame.ts,
          receivedAt: frame.end,
          sequenceMask: RTP_SEQUENCE_MASK,
        });
        if (result.ok !== true || result.interrupted === true) {
          return;
        }
        if (result.complete === true) {
          nals.push(result.data);
        }
      } else if (state?.fuParts.length > 0) {
        return;
      } else if (part.units !== undefined) {
        for (let unit of part.units) {
          nals.push(unit.data);
        }
      } else {
        nals.push(part.payload);
      }
    }
    if (state?.fuParts.length > 0) {
      return;
    }

    // Copy changed parameter sets so retained headers do not keep entire RTP packets alive.
    for (let nal of nals) {
      let type = Codec.getNALType(nal);
      if (type === undefined) {
        return;
      }
      picture ||= Codec.isVcl(type);
      let key = Codec.PARAMETER_SETS[type];
      if (key !== undefined && headers[key]?.equals(nal) !== true) {
        if (headers === video.headers) {
          headers = { ...headers };
        }
        headers[key] = Buffer.from(nal);
      }
    }

    if (
      frame.hasKeyFrame === true &&
      (headers.sps === undefined ||
        headers.pps === undefined ||
        (this.video.codec === CODEC.H265 && headers.vps === undefined))
    ) {
      return;
    }

    let media = {
      type: WebRTC.MEDIA_TYPE.VIDEO,
      codec: this.video.codec,
      keyFrame: frame.hasKeyFrame,
      codecConfig: headers,
      nals,
      picture,
    };

    // A queued IDR may displace a repairable picture only if it can be delivered.
    if (frame.hasKeyFrame === true && (frame !== video.frames[0] || frame.bytes > KEYFRAME_DEFAULT_BYTES)) {
      if (this.videoParser.prepareFrame(media, true) !== true) {
        return;
      }
      frame.oversized = frame.bytes > Math.max(
        KEYFRAME_DEFAULT_BYTES,
        media.config?.width * media.config?.height * KEYFRAME_BYTES_PER_PIXEL || 0,
        ((this.video.bitrate ?? 0) * KEYFRAME_BITRATE_SECONDS) / 8,
      );
      if (frame.oversized === true) {
        return;
      }
    }
    return media;
  }

  // Bound each drain so a backlog cannot monopolise the event loop. A missing
  // reference suppresses dependent pictures until a valid keyframe takes over.
  #drain(session, now) {
    let video = session.video;
    let queue = video.frames;
    let wakeAt = Infinity;
    let packetBudget = VIDEO_RTP_DRAIN_MAX_PACKETS;

    for (let count = 0; queue.length > 0 && this.#session === session; count++) {
      let frame = queue[0];
      if (count >= VIDEO_RTP_DRAIN_MAX_GROUPS || packetBudget <= 0) {
        wakeAt = now;
        break;
      }

      let isKeyframe = frame.hasKeyFrame === true;
      let media = this.#preparePicture(video, frame, video.last);
      if (media === undefined && video.replacement === undefined) {
        // A successor starts repair once. Only progress on this picture can
        // extend the wait, and never beyond the assembly limit.
        let limit = frame.start + VIDEO_MAX_ASSEMBLY_MS;
        if (queue.length > 1) {
          frame.blocked ??= now - frame.end < VIDEO_FRAGMENT_WAIT_MS ? now : frame.end;
        }
        // A successor may expose a missing tail long after the last fragment.
        // Allow repair from the first report of that gap, including on keyframes.
        let repairAt = queue.length > 1 && frame.markerSeen !== true
          ? video.missing.get((frame.last + 1) & RTP_SEQUENCE_MASK)
          : undefined;
        if (isKeyframe === true) {
          // A lone picture can resume during the grace period. Once another
          // picture is waiting, keep the existing repair deadline authoritative.
          if (queue.length === 1 || frame.deadline === undefined || now < frame.deadline) {
            let base = this.#state === WebRTC.STATE.READY ? frame.start + KEYFRAME_PLAYBACK_BASE_MS : limit;
            let progress = frame.end + VIDEO_FRAGMENT_WAIT_MS;
            let blocked = Math.max(frame.end, frame.blocked ?? Infinity) + VIDEO_FRAGMENT_WAIT_MS;
            frame.deadline = Math.min(limit, Math.max(base, progress), blocked);
          }
        } else if (queue.length === 1 && frame.hasFragmentStart === true && frame.markerSeen !== true && frame.contiguous === true) {
          frame.deadline = limit;
        } else {
          let blockedAt = Math.min(frame.end, frame.blocked ?? Infinity);
          repairAt = Math.max(repairAt ?? blockedAt, blockedAt);
        }

        if (repairAt !== undefined) {
          if (frame.reorderMs === undefined) {
            // Sample RTT once per damaged picture. Later packets cannot keep moving its repair deadline.
            let rtt = video.transceiver.receiver?.dtlsTransport?.iceTransport?.connection?.nominated?.smoothedRtt * 1000;
            let budget = Number.isFinite(rtt) && rtt > 0 ? 2 * rtt : 0;
            frame.reorderMs = Math.min(VIDEO_RTP_REORDER_MAX_MS, Math.round(Math.max(video.reorderMs, budget)));
          }
          let repairDeadline = repairAt + frame.reorderMs;
          frame.deadline = Math.min(limit, isKeyframe === true ? Math.max(frame.deadline, repairDeadline) : repairDeadline);
        }
        if (now < frame.deadline) {
          wakeAt = frame.deadline;
          break;
        }
        // Give a silent IDR one chance to finish. During playback retire it
        // at the assembly limit. Startup has its own source timeout.
        if (
          isKeyframe === true && queue.length === 1 && frame.end < frame.deadline &&
          (this.#state !== WebRTC.STATE.READY || now < limit)
        ) {
          this.#decoderReady = false;
          wakeAt = this.#state === WebRTC.STATE.READY ? limit : Infinity;
          break;
        }
        if (isKeyframe === true && (video.dropAt === undefined || now - video.dropAt >= 10000)) {
          video.dropAt = now;
          this.log?.debug?.(
            'Dropping incomplete jittered WebRTC keyframe for uuid "%s": rtpTs="%s" packets="%d" ageMs="%d" ' +
              'idleMs="%d" spanMs="%d" limitMs="%d" forced="false"',
            this.uuid,
            frame.ts,
            frame.parts.size,
            now - frame.start,
            now - frame.end,
            frame.end - frame.start,
            frame.deadline - frame.start,
          );
        }
      }

      // Retire this timestamp even if assembly fails so late fragments cannot reopen it.
      queue.shift();
      video.bytes -= frame.bytes;
      video.count -= frame.parts.size;
      packetBudget -= frame.parts.size;
      video.released = frame.ts;
      video.last = frame.last;
      if (video.padding.size > 0) {
        for (let sequence of video.padding) {
          if (((frame.last - sequence) & RTP_SEQUENCE_MASK) < RTP_SEQUENCE_WRAP / 2) {
            video.padding.delete(sequence);
          }
        }
      }
      if (frame === video.replacement) {
        video.replacement = undefined;
      }

      if (media === undefined || media === null) {
        // A missing header may have signalled a resolution change.
        if (media === undefined && frame.media === null && isKeyframe === true) {
          video.headers = {};
        }
        video.reorderMs = VIDEO_REORDER_INITIAL_MS;
        video.missing.clear();
        let reason = media === null ? 'invalid-keyframe' : 'jitter-keyframe-incomplete';
        if (frame.bytes > MAX_FRAME_BYTES || frame.oversized === true) {
          reason = 'oversized-keyframe';
        }
        this.#recordVideoDrop(isKeyframe === true ? reason : 'jitter-frame-incomplete');
        this.#decoderReady = false;
      } else if (media.picture === false) {
        video.headers = media.codecConfig;
      } else {
        let delivered = this.#deliverPicture(session, frame, media, now);
        if (session !== this.#session || video.frames !== queue) {
          return;
        }
        if (delivered === false) {
          this.#decoderReady = false;
        }
      }
    }

    // Decide once after draining. A valid replacement in the same batch
    // has already restored continuity and needs no extra feedback.
    if (this.#decoderReady === false && this.#state === WebRTC.STATE.READY) {
      this.#watch(session);
    }
    if (session !== this.#session) {
      return;
    }
    if (queue.length === 0) {
      video.missing.clear();
    }
    if (video.timer !== undefined && video.wake <= wakeAt && queue.length > 0) {
      return;
    }
    clearTimeout(video.timer);
    video.timer = undefined;
    if (Number.isFinite(wakeAt) === true) {
      video.wake = wakeAt;
      video.timer = setTimeout(() => {
        video.timer = undefined;
        if (session === this.#session) {
          this.#drain(session, session.now());
        }
      }, Math.max(0, wakeAt - now));
    }
  }

  // Based on libwebrtc video/timing JitterEstimator and FrameDelayVariationKalmanFilter.
  // Use the last unique fragment's arrival, even when an earlier picture held up delivery.
  #updateVideoDelay(video, frame) {
    let delay = video.delay;
    if (delay.repairs > 0 && frame.end - delay.lastRepair > 60000) {
      delay.repairs = 0;
      delay.repair = 0;
    }
    if (frame.repaired === true) {
      // Count repaired pictures once. Leave the previous clean sample intact.
      delay.lastRepair = frame.end;
      delay.repairs = Math.min(3, delay.repairs + 1);
      if (delay.repairs === 3) {
        let pair = video.transceiver.receiver?.dtlsTransport?.iceTransport?.connection?.nominated;
        let seconds = pair?.smoothedRtt;
        delay.repair = Number.isFinite(seconds) && seconds > 0 ? Math.min(200, seconds * 900) : 0;
      }
      return;
    }

    let period = delay.ts === undefined ? 0 : (((frame.ts - delay.ts) | 0) * 1000) / video.hz;
    if (delay.ts !== undefined && (period <= 0 || frame.end < delay.end)) {
      return;
    }
    let elapsed = frame.end - (delay.end ?? frame.end);
    let change = frame.bytes - (delay.bytes ?? frame.bytes);
    delay.end = frame.end;
    delay.ts = frame.ts;
    delay.bytes = frame.bytes;
    if (period === 0 || period >= VIDEO_SILENCE_MS || elapsed >= VIDEO_SILENCE_MS) {
      return;
    }

    // Track the typical size and a slowly decaying peak. A small picture
    // queued behind a large one is a poor sample of available bandwidth.
    delay.period = delay.period === 0 ? period : delay.period + (period - delay.period) / 30;
    delay.average ??= frame.bytes;
    delay.average += (frame.bytes - delay.average) * 0.03;
    delay.peak = Math.max(frame.bytes, (delay.peak ?? 0) * 0.9999);
    if (change < -delay.peak / 4) {
      return;
    }

    // Fit arrival variation to the change in bytes plus a size-independent bias.
    // Bound outliers and age the residual noise in real time at variable FPS.
    let deviation = Math.sqrt(delay.variance);
    let limit = 3.5 * deviation + 0.5;
    let variation = Math.max(-limit, Math.min(limit, elapsed - period));
    let residual = variation - delay.slope * change - delay.bias;
    delay.samples = Math.min(400, delay.samples + 1);
    let weight = 1 - (1 - 1 / delay.samples) ** (delay.period * 0.03);
    // A sudden size jump can invalidate the slope. Refit it without allowing
    // that single prediction error to dominate the next several seconds.
    let sample = Math.max(-15 * deviation, Math.min(15 * deviation, residual));
    delay.variance = Math.max(1, delay.variance + weight * ((sample - delay.mean) ** 2 - delay.variance));
    delay.mean += weight * (sample - delay.mean);

    // The two-state covariance is symmetric. Update its three entries in place.
    delay.slopeVariance += 2.5e-10;
    delay.biasVariance += 1e-10;
    let sizeGain = change * delay.slopeVariance + delay.covariance;
    let biasGain = change * delay.covariance + delay.biasVariance;
    let noise = Math.sqrt(delay.variance);
    let uncertainty = change * sizeGain + biasGain + (300 * Math.exp(-Math.abs(change) / delay.peak) + 1) * noise;
    delay.slope = Math.max(0.000001, delay.slope + sizeGain * residual / uncertainty);
    delay.bias += biasGain * residual / uncertainty;
    delay.slopeVariance -= sizeGain * sizeGain / uncertainty;
    delay.covariance -= sizeGain * biasGain / uncertainty;
    delay.biasVariance -= biasGain * biasGain / uncertainty;
    delay.jitter = 10 + Math.max(1, 2.33 * noise - 30) + delay.slope * (delay.peak - delay.average);
  }

  // Only an accepted picture advances stream health or ends recovery.
  #deliverPicture(session, frame, media, now) {
    let video = session.video;
    let headers = media.codecConfig;

    // Treat headers carried by an H.264 delta like a separate parameter packet.
    // A size change may suppress the picture while the next IDR still needs them.
    if (media.codec === CODEC.H264 && frame.hasKeyFrame !== true && headers !== video.headers) {
      video.headers = headers;
    }
    if (this.emitMedia(media, frame) !== true) {
      return false;
    }
    this.#updateVideoDelay(video, frame);
    if (frame.repaired === true) {
      video.repairedFrames++;
      if (frame.repairWindow !== undefined) {
        // Decay once per delivered picture. A burst of fast RTX packets
        // should not erase the margin needed for the next slower repair.
        video.reorderMs -= Math.max(0, video.reorderMs - frame.repairWindow) / 128;
      }
    }
    video.headers = headers;
    if (this.ffmpegDebug === true) {
      video.frameSpan = frame.end - frame.start;
      video.frameWait = now - frame.end;
    }
    video.suppressed = false;
    let recovery = video.feedback.recovery;
    if (recovery?.requests > 1 || (recovery?.requests === 1 && now - recovery.started >= VIDEO_SILENCE_MS)) {
      this.log?.debug?.(
        'WebRTC video recovered for "%s" after %dms (%d keyframe request%s)',
        this.description ?? this.uuid,
        now - recovery.started,
        recovery.requests,
        recovery.requests === 1 ? '' : 's',
      );
    }
    video.feedback.recovery = undefined;
    if (frame.hasKeyFrame === true && this.#state !== WebRTC.STATE.READY) {
      this.setState(WebRTC.STATE.READY);
    }
    return true;
  }

  requestKeyframe() {
    if (this.#state === WebRTC.STATE.READY && this.#session !== undefined && this.#session.video.feedback?.recovery === undefined) {
      this.#request(this.#session);
    }
  }

  async #request(session, recovering = false) {
    let { video } = session;
    let { feedback, ssrc, transceiver } = video;
    let receiver = transceiver.receiver;
    if (
      session !== this.#session || ssrc === undefined || receiver === undefined ||
      receiver.stopped === true || this.consumer.active?.() !== true
    ) {
      return;
    }

    // Throttle failed writes too. Only a successful PLI counts against recovery.
    let now = session.now();
    let delay = recovering === true && feedback.recovery === undefined ? KEYFRAME_REQUEST_MIN_MS : KEYFRAME_REQUEST_INTERVAL_MS;
    if (feedback.pending !== undefined || now - feedback.attemptAt < delay) {
      return;
    }
    feedback.attemptAt = now;
    if (recovering === true) {
      feedback.recovery ??= { started: now, requests: 0 };
    }

    // Werift's sendRtcpPLI resolves even on failure. Count protected RTCP
    // writes against the track and recovery that actually requested them.
    let recovery = feedback.recovery;
    try {
      if (receiver.pliNegotiation(ssrc).allowed === true) {
        let pli = new werift.PictureLossIndication({ senderSsrc: receiver.rtcpSsrc, mediaSsrc: ssrc });
        feedback.pending = receiver.dtlsTransport.sendRtcp([new werift.RtcpPayloadSpecificFeedback({ feedback: pli })]);
        let bytes = await feedback.pending;
        if (bytes > 0 && session === this.#session && feedback === video.feedback) {
          feedback.requestAt = now;
          feedback.plis++;
          this.stats.media.keyframeRequests++;
          if (recovery !== undefined) {
            recovery.requests++;
          }
        }
      }
    } catch {
      this.log?.debug?.('WebRTC PLI failed for "%s"', this.uuid);
    } finally {
      feedback.pending = undefined;
    }

    // FIR and REMB are startup feedback only.
    if (session !== this.#session || feedback !== video.feedback || this.#state === WebRTC.STATE.READY) {
      return;
    }

    try {
      // FIR identifies the camera in its FCI, with a zero common media SSRC.
      let fir = new werift.FullIntraRequest({
        senderSsrc: receiver.rtcpSsrc,
        mediaSsrc: 0,
        fir: [{ ssrc, sequenceNumber: ++feedback.firSequence & 0xff }],
      });
      let packets = [new werift.RtcpPayloadSpecificFeedback({ feedback: fir })];

      // Limit REMB to startup without active transport feedback. Its bitrate uses an 18-bit mantissa and a
      // power-of-two exponent.
      if (video.twcc !== true && video.format.negotiated.rtcpFeedback.some((entry) => entry.type === 'goog-remb') === true) {
        let rembExponent = 0;
        let rembMantissa = VIDEO_STARTUP_REMB_BPS;
        while (rembMantissa > 0x3ffff) {
          rembMantissa = Math.floor(rembMantissa / 2);
          rembExponent++;
        }
        packets.push(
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
        );
      }
      receiver.dtlsTransport.sendRtcp(packets).catch((error) => {
        this?.log?.debug?.('Error sending WebRTC FIR/REMB for uuid "%s": %s', this.uuid, String(error));
      });
    } catch (error) {
      this?.log?.debug?.('Error building WebRTC FIR/REMB for uuid "%s": %s', this.uuid, String(error));
    }
  }

  // Track accepted video separately from packet activity. Opus may continue
  // arriving while the decoder is waiting for a new reference picture.
  #watch(session) {
    if (session !== this.#session) {
      return;
    }

    let now = session.now();
    let video = session.video;

    // Leave time after the last startup request for a large first keyframe to finish arriving.
    if (this.#state !== WebRTC.STATE.READY) {
      let elapsed = now - session.started;
      if (elapsed >= STARTUP_TIMEOUT_MS) {
        this.#reconnect('startup-stall');
      } else if (elapsed >= KEYFRAME_REQUEST_INTERVAL_MS && elapsed <= STARTUP_KEYFRAME_REQUEST_MAX_MS) {
        this.#request(session);
      }
      return;
    }

    // Time out on accepted video. Recent packets distinguish a video stall from a silent peer.
    let videoSilenceMs = now - this.stats.media.lastVideoAt;
    if (videoSilenceMs >= STALLED_TIMEOUT) {
      this.#reconnect(now - session.lastPacket >= STALLED_TIMEOUT ? 'stall' : 'video-stall');
      return;
    }

    // Let assembly finish before requesting a replacement. A missing reference
    // still needs a keyframe even if dependent deltas keep arriving.
    let head = video.frames?.[0];
    let assembling = head?.hasKeyFrame === true;
    if (video.replacement !== undefined || (assembling === true && now < head.deadline)) {
      return;
    }
    if (this.#decoderReady === true && now < head?.deadline && now - head.end < VIDEO_SILENCE_MS) {
      return;
    }
    if (video.feedback?.recovery?.requests === PLAYBACK_REQUEST_LIMIT) {
      if (now - video.feedback.requestAt < KEYFRAME_REQUEST_INTERVAL_MS) {
        return;
      }
      this.log?.warn?.(
        'WebRTC video stalled for "%s" after %d keyframe requests. Reconnecting',
        this.description ?? this.uuid,
        video.feedback.recovery.requests,
      );
      this.#reconnect('video-stall');
    } else if (
      this.#decoderReady === false ||
      assembling === true ||
      (videoSilenceMs >= VIDEO_SILENCE_MS && now - session.audio.arrival < VIDEO_SILENCE_MS)
    ) {
      this.#request(session, true);
    }
  }

  #learnVideoMetadata(media, now) {
    // Estimate cadence from source timestamps. A few missed frames or a slow
    // startup interval should not lower the nominal rate supplied to new viewers.
    let previous = this.#lastVideoMetadataTimestamp;
    if (previous !== undefined) {
      let interval = media.timestamp - previous;
      if (Math.abs(interval) > 1000) {
        this.#videoIntervalCount = 0;
      } else if (interval > 0) {
        this.#videoIntervals[this.#videoIntervalCount++] = interval;
      }
    }
    this.#lastVideoMetadataTimestamp = media.timestamp;

    // Sort once per batch. The next batch overwrites every slot before reuse.
    let sample = this.#videoIntervalCount === VIDEO_FPS_INTERVALS;
    if (sample === true) {
      let intervals = this.#videoIntervals.sort();
      this.#videoIntervalCount = 0;
      let middle = intervals.length / 2;
      let median = (intervals[middle - 1] + intervals[middle]) / 2;
      // Fractional millisecond timestamps can put an exact 60 fps just above the limit.
      let fps = Math.round(1000000 / median) / 1000;
      if (fps >= 1 && fps <= 60) {
        this.video.fps = fps;
      }
    }

    // Report one consistent shape when cadence and resolution change together.
    if (media.config?.width > 0 && media.config.height > 0 &&
      (this.video.width !== media.config.width || this.video.height !== media.config.height)) {
      this.video.width = media.config.width;
      this.video.height = media.config.height;
    } else if (sample === false) {
      return;
    }

    let { width, height, fps } = this.video;
    if (Number.isFinite(width) === false || Number.isFinite(height) === false || Number.isFinite(fps) === false || fps <= 0) {
      return;
    }

    let reported = this.#reportedVideoMetadata;
    let rounded = Math.round(fps);
    if (width === reported.width && height === reported.height &&
      (Math.abs(rounded - reported.fps) < VIDEO_FPS_LOG_CHANGE_THRESHOLD || now - reported.at < 30000)) {
      return;
    }
    let action = reported.width === undefined ? 'is' : 'changed to';
    let description = width + 'x' + height + ' @ ' + rounded + 'fps';
    this.log?.debug?.('Camera source %s %s for "%s"', action, description, this.description ?? this.uuid);
    this.#reportedVideoMetadata = { width, height, fps: rounded, at: now };
  }

  #updateMediaBitrate(mediaType, byteLength, now, explicitBitrate = undefined) {
    let track = this[mediaType];
    if (Number.isFinite(explicitBitrate) === true && explicitBitrate > 0) {
      delete this.#bitrateWindows[mediaType];
      track.bitrate = Math.round(explicitBitrate);
      return;
    }

    // Only a sampling window owns an estimate. A declared track rate stays fixed.
    let window = this.#bitrateWindows[mediaType];
    if (window === undefined) {
      if (track.bitrate > 0) {
        return;
      }
      window = { startedAt: now, bytes: 0 };
      this.#bitrateWindows[mediaType] = window;
    }
    window.bytes += byteLength;
    let elapsed = now - window.startedAt;
    if (elapsed >= MEDIA_BITRATE_MIN_WINDOW_MS) {
      track.bitrate = Math.round(window.bytes * 8000 / elapsed);
    }
    if (elapsed >= MEDIA_BITRATE_WINDOW_MS) {
      window.startedAt = now;
      window.bytes = 0;
    }
  }

  // Advance the audio anchor only when it trails both arrival and video after a gap.
  // Keep this state on the playback clock so replacements start cleanly.
  audioClockAdjustment(clock, timestamp, videoTime, now) {
    if (now - clock.lastReceivedAt > WebRTC.AUDIO_INTERRUPTION_MS) {
      // A second gap restarts confirmation but keeps the last uninterrupted baseline.
      clock.resume = { at: now, offset: clock.resume?.offset ?? clock.arrivalOffset };
    }
    clock.lastReceivedAt = now;
    clock.arrivalOffset = now - timestamp;

    // Let a late packet or queued burst catch up before changing the anchor.
    if (clock.resume === undefined || now - clock.resume.at < WebRTC.AUDIO_INTERRUPTION_MS / 2) {
      return 0;
    }
    let missing = Math.min(now - clock.resume.offset, videoTime) - timestamp;
    clock.resume = undefined;
    if (missing > WebRTC.AUDIO_INTERRUPTION_MS) {
      clock.arrivalOffset -= missing;
      this.log?.debug?.('Advancing %s audio for uuid "%s" by %s ms after a gap', this.constructor.name, this.uuid, Math.round(missing));
      return missing;
    }
    return 0;
  }

  // Return true only for accepted media so a rejected keyframe cannot signal readiness.
  emitMedia(media, frame = undefined) {
    let session = this.#session;
    let now = session?.now() ?? Date.now();
    let mediaType = typeof media?.type === 'string' ? media.type.toLowerCase() : undefined;
    if (mediaType !== 'video' && mediaType !== 'audio') {
      return;
    }

    let codec = (typeof media.codec === 'string' && media.codec.trim()) || this[mediaType].codec;
    if (typeof codec !== 'string') {
      return;
    }
    media.codec = codec.trim().toLowerCase();
    media.type = mediaType;
    media.keyFrame = media.keyFrame === true;

    if (mediaType === 'video') {
      if (media.codec !== (this.video.codec ?? CODEC.H264)) {
        return;
      }
      let parser = this.videoParser;
      if (parser === undefined) {
        return;
      }

      // Accept raw NAL views or split Annex-B once for all viewers.
      if (media.nals === undefined && Buffer.isBuffer(media.data) === true) {
        media.nals = parser.constructor.getNALUnits(media.data).map((nal) => nal.data);
      }
      if (Array.isArray(media.nals) === false || media.nals.length === 0) {
        return;
      }

      // Direct input needs the parser to identify HEVC keyframes. RTP pictures
      // are already classified, so reject blocked deltas before touching either clock or parser.
      if (frame === undefined && parser.prepareFrame(media) === false) {
        return;
      }
      if (this.#decoderReady === false && media.keyFrame === false) {
        if (frame !== undefined && session.video.suppressed !== true) {
          this.log?.debug?.('Dropping pre-keyframe WebRTC delta for "%s"', this.uuid);
          session.video.suppressed = true;
        }
        this.#recordVideoDrop(frame === undefined ? 'timestamp-recovery' : 'pre-keyframe-delta');
        return false;
      }
      if (frame !== undefined) {
        media.relativeArrivalMs = this.#relativeArrivalMs(session.video, frame.ts, frame.start);
        media.timestamp = this.#time(session, session.video, frame.ts, frame.anchor ?? frame.start);
        if (media.timestamp === undefined || parser.prepareFrame(media) === false) {
          return false;
        }
      }
      delete media.data;
      delete media.codecConfig;
    } else {
      if (
        media.codec !== CODEC.OPUS ||
        Buffer.isBuffer(media.data) === false ||
        media.data.length === 0 ||
        media.data.length > MAX_FRAME_BYTES
      ) {
        return false;
      }
      // Retain the 48 kHz duration alongside the original payload for every reader.
      media.bytes = media.data.length;
      media.samples = WebRTC.opusPacketSamples(media.data);
    }

    // Preserve fractional milliseconds until MediaMuxer converts them to clock ticks.
    media.timestamp = Number.isFinite(media.timestamp) === true ? media.timestamp : now;
    let track = session?.[mediaType]?.track;
    let stats = this.stats.media;
    let accepted = false;
    try {
      accepted = this.consumer?.media?.(media) !== false;
    } catch (error) {
      this.log?.debug?.('Stream transport media consumer failed for uuid "%s": %s', this.uuid, error?.message || String(error));
    }
    // A consumer may synchronously replace a track within the same session.
    if (session !== this.#session || track !== session?.[mediaType]?.track || stats !== this.stats.media) {
      return false;
    }
    if (mediaType === 'video' && (accepted === false || media.keyFrame === true)) {
      this.#decoderReady = accepted;
    }
    if (accepted === false) {
      return false;
    }

    this.#updateMediaBitrate(mediaType, media.bytes, now, media.bitrate);
    if (mediaType === 'video') {
      this.#learnVideoMetadata(media, now);
      stats.firstVideoAt ??= now;
      stats.maxVideoGapMs = Math.max(stats.maxVideoGapMs, now - (stats.lastVideoAt ?? now));
      stats.lastVideoAt = now;
      stats.videoFrames++;
      if (media.keyFrame === true) {
        stats.firstKeyframeAt ??= now;
        stats.lastKeyframeAt = now;
        stats.keyframes++;
      }
    } else {
      let gapMs = now - (stats.lastAudioAt ?? now);
      stats.firstAudioAt ??= now;
      stats.maxAudioGapMs = Math.max(stats.maxAudioGapMs, gapMs);
      stats.lastAudioAt = now;
      stats.audioFrames++;
      if (gapMs > 100) {
        stats.largeAudioGaps++;
      }
    }

    return true;
  }

  setState(type, options = {}) {
    let now = Date.now();
    let reason = typeof options?.reason === 'string' && options.reason !== '' ? options.reason : undefined;

    // Ignore invalid state values.
    if (Object.values(WebRTC.STATE).includes(type) !== true) {
      this?.log?.warn?.('Invalid stream transport state "%s" for uuid "%s"', type, this.uuid);
      return false;
    }

    // Avoid duplicate state notifications.
    if (this.#state === type) {
      return false;
    }

    let lifecycle = this.stats.lifecycle;
    // Each acquisition learns its own clock and decoder configuration.
    if (type === WebRTC.STATE.CONNECTING || type === WebRTC.STATE.RECONNECTING) {
      this.#videoParser = undefined;
      this.video.width = undefined;
      this.video.height = undefined;
      this.video.fps = undefined;
      this.#lastVideoMetadataTimestamp = undefined;
      this.#videoIntervalCount = 0;
      this.#reportedVideoMetadata = {};
      this.#resetMediaStats();
      this.#decoderReady = type === WebRTC.STATE.CONNECTING ? false : undefined;
    }

    if (type === WebRTC.STATE.CONNECTING) {
      lifecycle.connectingAt = now;
    } else if (type === WebRTC.STATE.CONNECTED) {
      lifecycle.connectedAt = now;
    } else if (type === WebRTC.STATE.READY) {
      lifecycle.readyAt = now;
    } else if (type === WebRTC.STATE.CLOSED) {
      lifecycle.closedAt = now;
    } else if (type === WebRTC.STATE.RECONNECTING) {
      lifecycle.reconnects++;
      if (reason !== undefined) {
        lifecycle.reconnectReasons[reason] = (lifecycle.reconnectReasons[reason] ?? 0) + 1;
      }
    }

    let previous = this.#state;
    this.#state = type;

    // Keep routine transitions in video diagnostics. A reconnect or failure
    // reason is useful even without the full protocol trace.
    if (this.ffmpegDebug === true || type === WebRTC.STATE.RECONNECTING || reason !== undefined) {
      let detail = reason !== undefined ? ' (' + reason + ')' : '';
      this.log?.debug?.('Camera source %s for "%s"%s', type.replace('transport-', ''), this.description ?? this.uuid, detail);
    }

    // Forward transport state changes to the consumer.
    this.consumer.state?.(type, reason, previous);

    return true;
  }

  #resetMediaStats() {
    this.stats.media = {
      firstVideoAt: undefined, lastVideoAt: undefined, videoFrames: 0, maxVideoGapMs: 0,
      firstAudioAt: undefined, lastAudioAt: undefined, audioFrames: 0, maxAudioGapMs: 0, largeAudioGaps: 0,
      firstKeyframeAt: undefined, lastKeyframeAt: undefined, keyframes: 0, keyframeRequests: 0,
      videoDrops: {},
      videoReorder: { overflowDrops: 0, latePackets: 0, retransmissions: 0 },
    };
    for (let type of Object.keys(this.#bitrateWindows)) {
      this[type].bitrate = undefined;
    }
    this.#bitrateWindows = {};
  }

  #recordVideoDrop(reason) {
    this.stats.media.videoDrops[reason] = (this.stats.media.videoDrops[reason] ?? 0) + 1;
  }
}
