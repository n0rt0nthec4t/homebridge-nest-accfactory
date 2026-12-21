// StreamTransport
// Part of homebridge-nest-accfactory
//
// Complete-frame and lifecycle boundary for camera source transports. Subclasses
// own signalling, authentication, packet assembly and fault detection. Streamer owns
// source demand, retry scheduling, retention, output scheduling and FFmpeg wiring.
// After retiring a failed session, transports call consumer.reconnect(host)
// with an optional replacement endpoint. Requested stops never schedule retries.
//
// Subclasses implement doOpen(), doClose(), doUpdate() and optional doSendAudio().
// They publish complete encoded media through emitMedia() and transitions through
// setState(). Fragment assembly, loss recovery and decoder-safe readiness remain
// source responsibilities.
//
// Validates H.264 and HEVC NAL groups and encoded audio, caches parameter sets
// and preserves fractional source timestamps. Shared jitter/recovery utilities are
// bounded and handle RTP rollover; parameter-set reuse avoids repeated SPS parsing.
//
// Code version 2026.12.21
// Mark Hulskamp
'use strict';

// Define node.js modules
import timers from 'node:timers';
import { Buffer } from 'node:buffer';

// Define our modules
import H264 from './h264.js';
import H265 from './h265.js';
import RingBuffer from '../ringbuffer.js';

// Define constants
const OPEN_TIMEOUT = 30000; // Bound TLS setup and WebRTC signalling.
const VIDEO_FPS_STARTUP_SAMPLES = 20; // Valid frame intervals before publishing an inferred startup FPS
const VIDEO_FPS_LOG_CHANGE_THRESHOLD = 5; // Minimum rounded FPS change before logging updated stream media
const RTP_SEQUENCE_WRAP = 0x10000; // Default 16-bit RTP sequence wrap value
const RTP_SEQUENCE_MASK = 0xffff; // Default 16-bit RTP sequence mask
const RTP_TIMESTAMP_WRAP = 0x100000000; // Default 32-bit RTP timestamp wrap value
const RTP_TIMESTAMP_MAX_DELTA = 0x7fffffff; // Default max positive RTP timestamp delta
const MEDIA_BAD_WINDOW_MS = 3000; // Default rolling window for media recovery events
const MEDIA_UNSTABLE_BAD_THRESHOLD = 4; // Default bad event count that enters unstable media state
const MEDIA_RECOVERING_CLEAN_TARGET = 6; // Default clean score needed to return to stable media state
const MEDIA_BITRATE_WINDOW_MS = 5000; // Rolling window used to estimate emitted media bitrate
const MEDIA_BITRATE_MIN_WINDOW_MS = 1000; // Minimum sample duration before reporting estimated bitrate

// StreamTransport object
export default class StreamTransport {
  static AUDIO_INTERRUPTION_MS = 300; // Allow bursty packet delivery before treating audio as interrupted

  static STATE = {
    CONNECTING: 'transport-connecting',
    CONNECTED: 'transport-connected',
    READY: 'transport-ready',
    RECONNECTING: 'transport-reconnecting',
    CLOSING: 'transport-closing',
    CLOSED: 'transport-closed',
  };

  static MEDIA_STATE = {
    STABLE: 'stable',
    UNSTABLE: 'unstable',
    RECOVERING: 'recovering',
  };

  static MEDIA_TYPE = {
    VIDEO: 'video',
    AUDIO: 'audio',
    TALK: 'talk',
    METADATA: 'meta',
  };

  static CODEC_TYPE = {
    H264: 'h264',
    H265: 'h265',
    AAC: 'aac',
    OPUS: 'opus',
    SPEEX: 'speex',
    META: 'meta',
    UNKNOWN: 'undefined',
  };

  static VIDEO_CODECS = new Map([[StreamTransport.CODEC_TYPE.H264, H264], [StreamTransport.CODEC_TYPE.H265, H265]]);

  consumer = undefined; // Consumer callback interface
  log = undefined; // Logging function object
  uuid = undefined; // Transport/source device UUID used for logging

  video = {
    codec: undefined,
    codecPending: false, // A negotiating source calls consumer.videoCodec before delivering its first frame.
    profile: undefined,
    clockRate: undefined,
    width: undefined,
    height: undefined,
    fps: undefined,
    bitrate: undefined,
  };

  audio = {
    codec: undefined,
    profile: undefined,
    sampleRate: undefined,
    channels: undefined,
    bitrate: undefined,
    frameDuration: undefined,
    // Optional fallback audio frame used when Streamer injects
    // transport-specific silence during offline/video-disabled states.
    blank: undefined,
  };

  talkback = {
    codec: undefined,
    sampleRate: undefined,
    channels: undefined,
  };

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

  #opening = undefined; // The pending acquisition owns its deadline and failure cleanup.
  #state = StreamTransport.STATE.CLOSED; // Current transport lifecycle state
  #mediaStates = {}; // Per-media recovery/acceptance state
  #reportedVideoMetadata = {
    width: undefined,
    height: undefined,
    fps: undefined,
    lastFPSLogTime: undefined,
  }; // Last video metadata values reported to debug logs

  #videoFPSSamples = 0; // Saturates once the inferred startup sample is complete
  #videoFPSEstimate = undefined; // Startup smoothing before FPS is published
  #lastVideoMetadataTimestamp = undefined; // Last source video timestamp used for FPS learning
  #videoParser = undefined; // Parameter sets belong to a single source generation
  #bitrateWindows = {}; // Per-media rolling byte counters for bitrate estimation

  constructor(options = {}) {
    this.resetMediaStats();

    // Optional consumer callback interface.
    this.consumer = typeof options?.consumer === 'object' && options.consumer !== null ? options.consumer : {};

    // Optional logger passed through by the owning device.
    this.log = options?.log;
    this.description = options?.description;
    this.ffmpegDebug = options?.ffmpegDebug === true;

    // Optional UUID for logging purposes (e.g. source device UUID).
    this.uuid = typeof options?.uuid === 'string' ? options.uuid : undefined;
  }

  // Recovery previews and ordered delivery share one parser per source generation.
  get videoParser() {
    let Codec = StreamTransport.VIDEO_CODECS.get(this.video.codec ?? StreamTransport.CODEC_TYPE.H264);
    if (Codec !== undefined) {
      this.#videoParser ??= new Codec();
      if (this.#videoParser.constructor === Codec) {
        return this.#videoParser;
      }
    }
  }

  get state() {
    // Current transport lifecycle state.
    return this.#state;
  }

  get connecting() {
    // True when transport connection establishment is in progress.
    return this.#state === StreamTransport.STATE.CONNECTING;
  }

  get connected() {
    // True when transport session exists but media is not yet ready.
    return this.#state === StreamTransport.STATE.CONNECTED;
  }

  get ready() {
    // True when transport has reported media-ready state.
    return this.#state === StreamTransport.STATE.READY;
  }

  get reconnecting() {
    // True when transport is attempting recovery after interruption.
    return this.#state === StreamTransport.STATE.RECONNECTING;
  }

  get closing() {
    // True when transport teardown is in progress.
    return this.#state === StreamTransport.STATE.CLOSING;
  }

  get closed() {
    // True when transport has fully closed.
    return this.#state === StreamTransport.STATE.CLOSED;
  }

  get codecs() {
    // Codecs produced/consumed by this transport.
    return {
      video: this.video.codec,
      audio: this.audio.codec,
      talkback: this.talkback.codec,
    };
  }

  async open(options = undefined, signal = undefined) {
    if (signal?.aborted === true) {
      return false;
    }
    if (this.#opening !== undefined) {
      return this.#opening.promise.catch(() => false);
    }

    let opening = (this.#opening = Promise.withResolvers());
    let cancel = () => opening.resolve(false);
    let deadline = timers.setTimeout(() => opening.reject(new Error('Camera source open timed out')), OPEN_TIMEOUT);
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      this.doOpen(options).then(opening.resolve, opening.reject);
      return await opening.promise;
    } catch (error) {
      this?.log?.debug?.('Stream transport open failed for uuid "%s": %s', this.uuid, error?.message || String(error));
      if (this.#opening === opening && this.connecting === true) {
        await this.close();
      }
      return false;
    } finally {
      timers.clearTimeout(deadline);
      signal?.removeEventListener('abort', cancel);
      if (this.#opening === opening) {
        this.#opening = undefined;
      }
    }
  }

  async close(...args) {
    // A replacement must never join a retiring session's open.
    let opening = this.#opening;
    this.#opening = undefined;
    if (this.closed === true) {
      return;
    }

    try {
      return await this.doClose(...args);
    } catch (error) {
      this?.log?.debug?.('Stream transport close failed for uuid "%s": %s', this.uuid, error?.message || String(error));
    } finally {
      opening?.resolve(false);
    }
  }

  async sendAudio(data) {
    // Public talkback/audio-send API.
    // Streamer calls this wrapper; subclasses implement doSendAudio().
    // Do not override this method in protocol transports.
    try {
      return await this.doSendAudio(data);
    } catch (error) {
      this?.log?.debug?.('Stream transport talkback send failed for uuid "%s": %s', this.uuid, error?.message || String(error));
    }
  }

  async update(options = {}) {
    // Public runtime configuration API.
    // Streamer calls this wrapper; subclasses implement doUpdate().
    // Do not override this method in protocol transports.
    try {
      return await this.doUpdate(options);
    } catch (error) {
      this?.log?.debug?.('Stream transport update failed for uuid "%s": %s', this.uuid, error?.message || String(error));
    }
  }

  async doOpen() {
    // Optional protocol hook called by open().
    // Used for establishing protocol/session connectivity.
  }

  async doClose() {
    // Optional protocol hook called by close().
    // Used for shutting down protocol/session connectivity.
  }

  async doSendAudio() {
    // Optional protocol hook called by sendAudio().
    // Implement when talkback/audio send is supported.
  }

  async doUpdate() {
    // Optional protocol hook called by update().
    // Used for dynamic transport configuration updates.
  }

  createJitterBuffer(options = {}) {
    // Create a per-stream jitter buffer state object.
    // This is deliberately a plain object so transports can keep separate
    // audio/video/retransmission buffers without introducing another exported class.
    let maxPackets = Number.isFinite(options.maxPackets) === true && options.maxPackets > 0 ? options.maxPackets : 64;
    return {
      groupByTimestamp: options.groupByTimestamp === true,
      gapMs: Number.isFinite(options.gapMs) === true ? options.gapMs : undefined,
      delayMs: Number.isFinite(options.delayMs) === true ? options.delayMs : 0,
      maxPackets,
      sequenceWrap: Number.isFinite(options.sequenceWrap) === true && options.sequenceWrap > 0 ? options.sequenceWrap : RTP_SEQUENCE_WRAP,
      sequenceMask: Number.isFinite(options.sequenceMask) === true && options.sequenceMask > 0 ? options.sequenceMask : RTP_SEQUENCE_MASK,
      timestampWrap:
        Number.isFinite(options.timestampWrap) === true && options.timestampWrap > 0 ? options.timestampWrap : RTP_TIMESTAMP_WRAP,
      timestampMaxDelta:
        Number.isFinite(options.timestampMaxDelta) === true && options.timestampMaxDelta > 0
          ? options.timestampMaxDelta
          : RTP_TIMESTAMP_MAX_DELTA,
      // Ungrouped queues keep packets in sequence order. Grouped queues retain the
      // ring's head release without mirroring packet references into an array.
      queue: options.groupByTimestamp === true ? new RingBuffer(0, maxPackets, maxPackets) : [],
      groupIndex: options.groupByTimestamp === true ? new Map() : undefined,
      onOverflow: typeof options.onOverflow === 'function' ? options.onOverflow : undefined,
      packetCount: 0,
      groupsSorted: true,
      lastReleasedSequence: undefined,
      lastReleasedTimestamp: undefined,
      lastDropLogTime: undefined,
    };
  }

  pushJitterPacket(jitter, packetInfo = {}) {
    // Push one packet into a jitter buffer.
    // groupByTimestamp buffers collect packets into timestamp groups, which is
    // useful for video access-unit assembly. Non-grouped buffers release packets
    // in sequence order, which is useful for audio.
    if (typeof jitter !== 'object' || jitter === null) {
      return false;
    }

    if (jitter.groupByTimestamp === true) {
      return this.#jitterPushGrouped(jitter, packetInfo);
    }

    return this.#jitterPushPacket(jitter, packetInfo);
  }

  releaseJitterPackets(jitter, force = false) {
    let now = Date.now();
    let released = [];
    let releaseCount = 0;
    let queue = jitter?.queue;

    // Release packets from a non-grouped jitter buffer in sequence order.
    if (typeof jitter !== 'object' || jitter === null || jitter.groupByTimestamp === true || Array.isArray(queue) !== true) {
      return released;
    }

    jitter.releaseAt = undefined;
    while (releaseCount < queue.length) {
      let packet = queue[releaseCount];
      let deadline = packet.receivedAt + jitter.delayMs;
      if (typeof jitter.lastReleasedSequence === 'number') {
        let delta = (packet.sequenceNumber - jitter.lastReleasedSequence + jitter.sequenceWrap) % jitter.sequenceWrap;
        if (delta === 0 || delta > jitter.sequenceWrap / 2) {
          releaseCount++;
          continue;
        }

        // Once anchored, an expected packet needs no further reordering.
        if (jitter.gapMs !== undefined) {
          deadline = delta === 1 ? now : packet.gapDeadline;
        }
      }

      if (force !== true && now < deadline && queue.length < jitter.maxPackets) {
        jitter.releaseAt = deadline;
        break;
      }

      releaseCount++;
      jitter.lastReleasedSequence = packet.sequenceNumber;
      jitter.lastReleasedTimestamp = packet.rtpTimestamp;
      released.push(packet);
    }

    // Remove released packets from jitter queue.
    if (releaseCount > 0) {
      queue.splice(0, releaseCount);
    }

    return released;
  }

  releaseJitterGroups(jitter, options = {}) {
    let now = Date.now();
    let force = options.force === true;
    let isComplete = typeof options.isComplete === 'function' ? options.isComplete : () => true;
    let canWait = typeof options.canWait === 'function' ? options.canWait : () => false;
    let maxGroups = Number.isInteger(options.maxGroups) === true && options.maxGroups > 0 ? options.maxGroups : undefined;
    let maxPackets = Number.isInteger(options.maxPackets) === true && options.maxPackets > 0 ? options.maxPackets : undefined;
    let released = [];
    let group = undefined;
    let groupPackets = 0;
    let releasedPackets = 0;

    // Release timestamp groups from a grouped jitter buffer.
    // Transport-specific code decides whether a group is complete enough to
    // release because protocols differ in how frame boundaries are represented.
    if (typeof jitter !== 'object' || jitter === null || jitter.groupByTimestamp !== true || jitter.queue instanceof RingBuffer !== true) {
      return released;
    }

    jitter.budgetReached = false;
    if (jitter.groupsSorted !== true) {
      this.#sortJitterGroups(jitter);
    }

    while (jitter.queue.size > 0) {
      group = jitter.queue.getByOffset(0);
      groupPackets = Array.isArray(group?.packets) === true ? group.packets.length : 0;

      if (force !== true && isComplete(group, now, jitter) !== true && canWait(group, now, jitter) === true) {
        break;
      }

      if (
        force !== true &&
        ((typeof maxGroups === 'number' && released.length >= maxGroups) ||
          (typeof maxPackets === 'number' && releasedPackets > 0 && releasedPackets + groupPackets > maxPackets))
      ) {
        jitter.budgetReached = true;
        break;
      }

      jitter.queue.shift(1);
      released.push(group);
      releasedPackets += groupPackets;
      jitter.groupIndex.delete(group.rtpTimestamp);
      jitter.packetCount = Math.max(0, jitter.packetCount - groupPackets);
      jitter.lastReleasedTimestamp = group.rtpTimestamp;
    }

    return released;
  }

  sortJitterGroupPackets(jitter, group) {
    let expectedSequence = undefined;

    // Sort a timestamp group once and cache whether a sequence gap exists.
    // This avoids repeated sort/gap scans during video jitter release checks.
    if (
      typeof jitter !== 'object' ||
      jitter === null ||
      typeof group !== 'object' ||
      group === null ||
      Array.isArray(group.packets) !== true
    ) {
      return false;
    }

    if (group.packetsSorted === true) {
      return group.hasSequenceGap === true;
    }

    group.packets.sort((left, right) =>
      this.#jitterSort(left, right, 'sequenceNumber', jitter.sequenceWrap, jitter.sequenceWrap / 2),
    );
    group.hasSequenceGap = false;

    for (let packet of group.packets) {
      if (typeof expectedSequence === 'number' && packet.sequenceNumber !== expectedSequence) {
        group.hasSequenceGap = true;
      }

      expectedSequence = (packet.sequenceNumber + 1) & jitter.sequenceMask;
    }

    group.packetsSorted = true;

    return group.hasSequenceGap === true;
  }

  countJitterPackets(jitter) {
    // Grouped queues count all held packets, not just timestamp groups.
    if (jitter?.groupByTimestamp === true) {
      return jitter.queue instanceof RingBuffer ? jitter.packetCount : 0;
    }
    return this.sizeJitterBuffer(jitter);
  }

  sizeJitterBuffer(jitter) {
    // Ungrouped queues hold packets directly; rings hold timestamp groups.
    if (Array.isArray(jitter?.queue) === true) {
      return jitter.queue.length;
    }
    return jitter?.queue instanceof RingBuffer ? jitter.queue.size : 0;
  }

  clearJitterBuffer(jitter) {
    // Clear jitter state and release ordering anchors.
    if (typeof jitter !== 'object' || jitter === null) {
      return;
    }

    if (Array.isArray(jitter.queue) === true) {
      jitter.queue.length = 0;
    } else {
      jitter.queue?.clear?.(0);
    }
    jitter.groupIndex?.clear();
    jitter.packetCount = 0;
    jitter.groupsSorted = true;
    jitter.releaseAt = undefined;
    jitter.lastReleasedSequence = undefined;
    jitter.lastReleasedTimestamp = undefined;
    jitter.lastDropLogTime = undefined;
  }

  getMediaState(name = 'video', options = {}) {
    // Return built-in recovery/acceptance state for a named media stream.
    // This keeps media recovery inside StreamTransport rather than requiring
    // each transport to create and store its own state object.
    name = typeof name === 'string' && name !== '' ? name : 'video';

    if (typeof this.#mediaStates[name] !== 'object' || this.#mediaStates[name] === null) {
      this.#mediaStates[name] = this.#createMediaState(options);
    }

    return this.#mediaStates[name];
  }

  resetMediaState(name = undefined) {
    let state = undefined;
    let options = {};

    // Reset one named media recovery state, or all media recovery state if no
    // name is supplied. The lifecycle state is not affected.
    if (typeof name === 'string' && name !== '') {
      state = this.getMediaState(name);

      options = {
        badWindowMs: state.badWindowMs,
        unstableBadThreshold: state.unstableBadThreshold,
        recoveringCleanTarget: state.recoveringCleanTarget,
      };

      this.#mediaStates[name] = this.#createMediaState(options);
      return this.#mediaStates[name];
    }

    this.#mediaStates = {};
    return this.#mediaStates;
  }

  markMediaIssue(name = 'video', type = '', options = {}) {
    let state = this.getMediaState(name, options);
    let now = Date.now();

    // Record a media issue and update media recovery state.
    // Protocols decide what should be considered a media issue.
    this.#pruneMediaStateEvents(state, now);

    // Count each reported source fault once in the rolling recovery window.
    state.events.push({ time: now, type: typeof type === 'string' ? type : '' });
    state.badEvents++;

    if (state.state === StreamTransport.MEDIA_STATE.RECOVERING) {
      state.state = StreamTransport.MEDIA_STATE.UNSTABLE;
      state.cleanScore = 0;
      state.suppressDeltas = true;
      return state;
    }

    if (state.badEvents >= state.unstableBadThreshold && state.state !== StreamTransport.MEDIA_STATE.UNSTABLE) {
      state.state = StreamTransport.MEDIA_STATE.UNSTABLE;
      state.cleanScore = 0;
      state.suppressDeltas = true;
    }

    return state;
  }

  markMediaFrame(name = 'video', options = {}) {
    let state = this.getMediaState(name, options);
    let now = Date.now();
    let isKeyFrame = options?.keyFrame === true;

    // Record an accepted clean media frame. Keyframes can start recovery from
    // an unstable decoder state, and enough clean frames return media to stable.
    this.#pruneMediaStateEvents(state, now);

    if (state.state === StreamTransport.MEDIA_STATE.UNSTABLE && isKeyFrame === true) {
      state.state = StreamTransport.MEDIA_STATE.RECOVERING;
      state.suppressDeltas = true;
      state.cleanScore = 2;
      return state;
    }

    if (state.state === StreamTransport.MEDIA_STATE.RECOVERING) {
      state.cleanScore += isKeyFrame === true ? 2 : 1;

      if (state.cleanScore >= state.recoveringCleanTarget) {
        state.state = StreamTransport.MEDIA_STATE.STABLE;
        state.cleanScore = 0;
        state.suppressDeltas = false;
        state.events = [];
        state.eventsStart = 0;
        state.badEvents = 0;
        state.lastSuppressedLogTime = undefined;
      }
    }

    return state;
  }

  #learnVideoMetadata(media) {
    // Learn generic video metadata from complete frames at the transport boundary.
    // Protocol transports still own packet/frame assembly; this only inspects
    // already-emitted media so WebRTC and NexusTalk do not duplicate timing/SPS parsing.
    if (media?.type !== 'video' || Number.isFinite(media?.timestamp) !== true || Array.isArray(media?.nals) !== true) {
      return;
    }

    // Estimate source FPS from accepted video frame timestamps. This is metadata
    // only; presentation timestamps and source frame intervals stay unchanged.
    if (typeof this.#lastVideoMetadataTimestamp === 'number' && media.timestamp > this.#lastVideoMetadataTimestamp) {
      let frameDuration = media.timestamp - this.#lastVideoMetadataTimestamp;
      let instantFps = frameDuration > 0 ? 1000 / frameDuration : undefined;

      if (Number.isFinite(instantFps) === true && instantFps >= 1 && instantFps <= 60) {
        let previousFPS = this.video.fps ?? this.#videoFPSEstimate;
        this.#videoFPSEstimate =
          Number.isFinite(previousFPS) === true && previousFPS > 0 ? previousFPS * 0.8 + instantFps * 0.2 : instantFps;
        this.#videoFPSSamples = Math.min(this.#videoFPSSamples + 1, VIDEO_FPS_STARTUP_SAMPLES);

        // Do not announce the first sparse startup interval as the stream rate.
        // Explicit source FPS is already known; only inferred startup waits.
        if (this.#videoFPSSamples >= VIDEO_FPS_STARTUP_SAMPLES || (Number.isFinite(this.video.fps) === true && this.video.fps > 0)) {
          this.updateVideoMetadata({ fps: this.#videoFPSEstimate });
        }
      }
    }

    this.#lastVideoMetadataTimestamp = media.timestamp;

    let sps = media.config?.sps;
    if (sps !== undefined && (this.video.width !== media.config.width || this.video.height !== media.config.height)) {
      this.updateVideoMetadata({ width: media.config.width, height: media.config.height });
    }
  }

  #updateMediaBitrate(mediaType, byteLength, now, explicitBitrate = undefined) {
    let window = undefined;
    let elapsedMs = 0;
    let bitrate = undefined;
    let mediaInfo = mediaType === 'video' ? this.video : mediaType === 'audio' ? this.audio : undefined;

    // Prefer source-declared bitrate where available. Otherwise estimate from
    // bytes emitted through the shared transport boundary.
    if (typeof mediaInfo !== 'object' || mediaInfo === null) {
      return undefined;
    }

    if (Number.isFinite(explicitBitrate) === true && explicitBitrate > 0) {
      mediaInfo.bitrate = Math.round(explicitBitrate);
      return mediaInfo.bitrate;
    }

    if (Number.isFinite(byteLength) !== true || byteLength <= 0 || Number.isFinite(now) !== true) {
      return Number.isFinite(mediaInfo.bitrate) === true ? mediaInfo.bitrate : undefined;
    }

    window = this.#bitrateWindows[mediaType];

    if (typeof window !== 'object' || window === null || Number.isFinite(window.startedAt) !== true) {
      window = { startedAt: now, bytes: 0 };
      this.#bitrateWindows[mediaType] = window;
    }

    window.bytes += byteLength;
    elapsedMs = now - window.startedAt;

    if (elapsedMs >= MEDIA_BITRATE_MIN_WINDOW_MS) {
      bitrate = Math.round((window.bytes * 8 * 1000) / elapsedMs);
      mediaInfo.bitrate = bitrate;
    }

    if (elapsedMs >= MEDIA_BITRATE_WINDOW_MS) {
      window.startedAt = now;
      window.bytes = 0;
    }

    return Number.isFinite(mediaInfo.bitrate) === true ? mediaInfo.bitrate : undefined;
  }

  // Both transports own their audio anchors. Only advance one after a
  // delivery gap when the source clock stays behind both arrival and video.
  // Keep this state on the playback clock so replacements start cleanly.
  audioClockAdjustment(clock, timestamp, videoTime, now) {
    if (now - clock.lastReceivedAt > StreamTransport.AUDIO_INTERRUPTION_MS) {
      clock.resume = { at: now, offset: clock.arrivalOffset };
    }
    clock.lastReceivedAt = now;
    clock.arrivalOffset = now - timestamp;

    // Let a late packet or queued burst catch up before changing the anchor.
    if (clock.resume === undefined || now - clock.resume.at < StreamTransport.AUDIO_INTERRUPTION_MS / 2) {
      return 0;
    }
    let missing = Math.min(now - clock.resume.offset, videoTime) - timestamp;
    clock.resume = undefined;
    if (missing > StreamTransport.AUDIO_INTERRUPTION_MS) {
      clock.arrivalOffset -= missing;
      this.log?.debug?.('Advancing %s audio for uuid "%s" by %s ms after a gap', this.constructor.name, this.uuid, Math.round(missing));
      return missing;
    }
    return 0;
  }

  // Return true only for accepted media so a rejected keyframe cannot signal readiness.
  emitMedia(media) {
    let now = Date.now();
    let gapMs = 0;
    let mediaType = undefined;
    let codec = undefined;

    // Emit only complete media frames.
    mediaType = typeof media?.type === 'string' ? media.type.toLowerCase() : undefined;

    if (
      typeof media !== 'object' ||
      media === null ||
      (mediaType !== 'video' && mediaType !== 'audio' && mediaType !== 'talk' && mediaType !== 'meta') ||
      (mediaType === 'video'
        ? Array.isArray(media.nals) !== true && (Buffer.isBuffer(media.data) !== true || media.data.length === 0)
        : Buffer.isBuffer(media.data) !== true || media.data.length === 0)
    ) {
      return;
    }

    // Normalise the transport media contract before handing frames to Streamer.
    // Timestamps are source media time; Streamer later maps them onto output playout time.
    codec =
      typeof media.codec === 'string' && media.codec.trim() !== ''
        ? media.codec
        : mediaType === 'video'
          ? this.video.codec
          : mediaType === 'audio'
            ? this.audio.codec
            : mediaType === 'talk'
              ? this.talkback.codec
              : mediaType === 'meta'
                ? StreamTransport.CODEC_TYPE.META
                : undefined;

    // Publish one canonical frame contract. Streamer consumes this metadata
    // directly, so missing/invalid codecs must not reach retention or statistics.
    if (typeof codec !== 'string' || codec.trim() === '') {
      return;
    }
    codec = codec.trim().toLowerCase();

    media.type = mediaType;
    media.codec = codec;

    // Keep fractional milliseconds from source sample clocks. RTPMuxer performs
    // the final integer tick conversion; earlier rounding changes AAC AU spacing.
    media.timestamp = Number.isFinite(media.timestamp) === true ? media.timestamp : now;
    media.keyFrame = media.keyFrame === true;

    if (mediaType === 'video') {
      // Select one parser per source. The RTP endpoint defaults to H.264
      // for transports that declare the codec only on individual frames.
      if (codec !== (this.video.codec ?? StreamTransport.CODEC_TYPE.H264)) {
        return;
      }
      let parser = this.videoParser;
      if (parser === undefined) {
        return;
      }

      // Accept raw NAL views or split Annex-B once for all viewers.
      media.nals ??= parser.constructor.getNALUnits(media.data).map((nal) => nal.data);
      if (Array.isArray(media.nals) === false || media.nals.length === 0 || parser.prepareFrame(media) === false) {
        return;
      }
      delete media.data;
      delete media.codecConfig;
    } else {
      media.bytes = media.data.length;
    }

    // Codec shape stays on the transport. Frames carry only media needed for
    // retention and delivery; metadata learning still runs at this boundary.
    if (mediaType === 'video') {
      this.#updateMediaBitrate(mediaType, media.bytes, now, media.bitrate ?? this.video.bitrate);
      this.#learnVideoMetadata(media);
    }
    if (mediaType === 'audio') {
      this.#updateMediaBitrate(mediaType, media.bytes, now, media.bitrate ?? this.audio.bitrate);
    }

    // Track transport video delivery stats before handing off to Streamer.
    if (mediaType === 'video') {
      if (typeof this.stats.media.firstVideoAt !== 'number') {
        this.stats.media.firstVideoAt = now;
      }

      if (typeof this.stats.media.lastVideoAt === 'number') {
        gapMs = now - this.stats.media.lastVideoAt;

        if (gapMs > this.stats.media.maxVideoGapMs) {
          this.stats.media.maxVideoGapMs = gapMs;
        }
      }

      this.stats.media.lastVideoAt = now;
      this.stats.media.videoFrames++;

      if (media.keyFrame === true) {
        if (typeof this.stats.media.firstKeyframeAt !== 'number') {
          this.stats.media.firstKeyframeAt = now;
        }

        this.stats.media.lastKeyframeAt = now;
        this.stats.media.keyframes++;
      }
    }

    // Track transport audio delivery stats before handing off to Streamer.
    if (mediaType === 'audio') {
      if (typeof this.stats.media.firstAudioAt !== 'number') {
        this.stats.media.firstAudioAt = now;
      }

      if (typeof this.stats.media.lastAudioAt === 'number') {
        gapMs = now - this.stats.media.lastAudioAt;

        if (gapMs > this.stats.media.maxAudioGapMs) {
          this.stats.media.maxAudioGapMs = gapMs;
        }

        if (gapMs > 100) {
          this.stats.media.largeAudioGaps++;
        }
      }

      this.stats.media.lastAudioAt = now;
      this.stats.media.audioFrames++;
    }

    // Emit a complete media frame to the consumer.
    try {
      this?.consumer?.media?.(media);
    } catch (error) {
      this?.log?.debug?.('Stream transport media consumer failed for uuid "%s": %s', this.uuid, error?.message || String(error));
    }
    return true;
  }

  setState(type, options = {}) {
    let now = Date.now();
    let reason = typeof options?.reason === 'string' && options.reason !== '' ? options.reason : undefined;

    // Ignore invalid state values.
    if (Object.values(StreamTransport.STATE).includes(type) !== true) {
      this?.log?.warn?.('Invalid stream transport state "%s" for uuid "%s"', type, this.uuid);
      return false;
    }

    // Avoid duplicate state notifications.
    if (this.#state === type) {
      return false;
    }

    // New transport session/recovery attempt.
    // Runtime media metadata and media timing stats should be relearned.
    if (type === StreamTransport.STATE.CONNECTING || type === StreamTransport.STATE.RECONNECTING) {
      this.#videoParser = undefined;
      this.resetVideoMetadata();
      this.resetMediaStats();
      this.resetMediaState();
    }

    // Track transport lifecycle timing here, because StreamTransport owns state.
    if (type === StreamTransport.STATE.CONNECTING) {
      this.stats.lifecycle.connectingAt = now;
    }

    if (type === StreamTransport.STATE.CONNECTED) {
      this.stats.lifecycle.connectedAt = now;
    }

    if (type === StreamTransport.STATE.READY) {
      this.stats.lifecycle.readyAt = now;
    }

    if (type === StreamTransport.STATE.RECONNECTING) {
      this.stats.lifecycle.reconnects++;

      if (typeof this.stats.lifecycle.reconnectReasons !== 'object' || this.stats.lifecycle.reconnectReasons === null) {
        this.stats.lifecycle.reconnectReasons = {};
      }

      if (reason !== undefined) {
        this.stats.lifecycle.reconnectReasons[reason] = (this.stats.lifecycle.reconnectReasons[reason] ?? 0) + 1;
      }
    }

    if (type === StreamTransport.STATE.CLOSED) {
      this.stats.lifecycle.closedAt = now;
    }

    if (type === StreamTransport.STATE.RECONNECTING || type === StreamTransport.STATE.CLOSED) {
      this.#opening = undefined;
    }
    this.#state = type;

    // Keep routine transitions in video diagnostics. A reconnect or failure
    // reason is useful even without the full protocol trace.
    if (this.ffmpegDebug === true || type === StreamTransport.STATE.RECONNECTING || reason !== undefined) {
      let detail = reason !== undefined ? ' (' + reason + ')' : '';
      if (this.ffmpegDebug === true) {
        if (typeof options?.fromHost === 'string' && typeof options.toHost === 'string') {
          detail += ' from ' + options.fromHost + ' to ' + options.toHost;
        } else if (typeof options?.host === 'string') {
          detail += ' on ' + options.host;
        }
      }
      this.log?.debug?.('Camera source %s for "%s"%s', type.replace('transport-', ''), this.description ?? this.uuid, detail);
    }

    // Forward transport state changes to the consumer.
    this?.consumer?.state?.(type, reason);

    return true;
  }

  updateVideoMetadata(metadata = {}) {
    let now = Date.now();
    let previousWidth = this.#reportedVideoMetadata.width;
    let previousHeight = this.#reportedVideoMetadata.height;
    let previousFPS = this.#reportedVideoMetadata.fps;
    let nextWidth = Number.isFinite(metadata?.width) === true && metadata.width > 0 ? metadata.width : this.video.width;
    let nextHeight = Number.isFinite(metadata?.height) === true && metadata.height > 0 ? metadata.height : this.video.height;
    let nextFPS = Number.isFinite(metadata?.fps) === true && metadata.fps > 0 ? metadata.fps : this.video.fps;
    let nextRoundedFPS = Number.isFinite(nextFPS) === true && nextFPS > 0 ? Math.round(nextFPS) : undefined;
    let previousRoundedFPS = Number.isFinite(previousFPS) === true && previousFPS > 0 ? Math.round(previousFPS) : undefined;
    let hasCompleteMetadata =
      Number.isFinite(nextWidth) === true && Number.isFinite(nextHeight) === true && Number.isFinite(nextRoundedFPS) === true;
    let hasReportedMetadata =
      Number.isFinite(previousWidth) === true && Number.isFinite(previousHeight) === true && Number.isFinite(previousRoundedFPS) === true;
    let resolutionChanged = hasReportedMetadata === true && (nextWidth !== previousWidth || nextHeight !== previousHeight);
    let fpsChanged = hasReportedMetadata === true && nextRoundedFPS !== previousRoundedFPS;
    let fpsLogDue =
      hasReportedMetadata !== true ||
      (fpsChanged === true &&
        Math.abs(nextRoundedFPS - previousRoundedFPS) >= VIDEO_FPS_LOG_CHANGE_THRESHOLD &&
        (typeof this.#reportedVideoMetadata.lastFPSLogTime !== 'number' || now - this.#reportedVideoMetadata.lastFPSLogTime >= 30000));
    let description = nextWidth + 'x' + nextHeight + ' @ ' + nextRoundedFPS + 'fps';
    let action = hasReportedMetadata === true ? 'changed to' : 'is';

    // Store current transport metadata regardless of whether it is noisy enough
    // to report. Streamer and support dumps should see the freshest values.
    this.video.width = nextWidth;
    this.video.height = nextHeight;
    this.video.fps = nextFPS;

    // Avoid partial startup logs such as resolution first, then FPS. Report the
    // complete media shape once, then report meaningful changes using all fields.
    if (hasCompleteMetadata !== true) {
      return;
    }

    if (hasReportedMetadata === true && resolutionChanged !== true && fpsLogDue !== true) {
      return;
    }

    this?.log?.debug?.('Camera source %s %s for "%s"', action, description, this.description ?? this.uuid);

    this.#reportedVideoMetadata.width = nextWidth;
    this.#reportedVideoMetadata.height = nextHeight;
    this.#reportedVideoMetadata.fps = nextFPS;
    this.#reportedVideoMetadata.lastFPSLogTime = now;
  }

  resetVideoMetadata() {
    // Clear session-learned video shape so the next emitted frames can relearn it
    // from SPS/timing and report fresh media metadata for the new stream.
    this.video.width = undefined;
    this.video.height = undefined;
    this.video.fps = undefined;
    this.#lastVideoMetadataTimestamp = undefined;
    this.#videoFPSSamples = 0;
    this.#videoFPSEstimate = undefined;
    this.#reportedVideoMetadata.width = undefined;
    this.#reportedVideoMetadata.height = undefined;
    this.#reportedVideoMetadata.fps = undefined;
    this.#reportedVideoMetadata.lastFPSLogTime = undefined;
  }

  hasConsumers() {
    // True when there are active consumers of this transport's media.
    return this.consumer?.active?.() === true;
  }

  resetMediaStats() {
    this.stats.media = {
      // First successful media arrival after connection/reconnect.
      firstVideoAt: undefined,
      firstAudioAt: undefined,
      firstKeyframeAt: undefined,

      // Last media seen.
      lastVideoAt: undefined,
      lastAudioAt: undefined,
      lastKeyframeAt: undefined,

      // Gap/jitter diagnostics.
      maxVideoGapMs: 0,
      maxAudioGapMs: 0,

      // Audio continuity indicators.
      largeAudioGaps: 0,

      // Transport-level recovery/quality indicators.
      videoDrops: {},
      videoReorder: {
        defers: 0,
        overflowDrops: 0,
      },
      keyframeRequests: 0,

      // Totals.
      videoFrames: 0,
      audioFrames: 0,
      keyframes: 0,
    };

    this.#bitrateWindows = {};
  }

  recordVideoDrop(reason = 'unknown') {
    reason = typeof reason === 'string' && reason !== '' ? reason : 'unknown';
    this.stats.media.videoDrops[reason] = (this.stats.media.videoDrops[reason] ?? 0) + 1;
  }

  recordVideoReorder(type = 'defers') {
    if (typeof this.stats.media.videoReorder[type] !== 'number') {
      this.stats.media.videoReorder[type] = 0;
    }

    this.stats.media.videoReorder[type]++;
  }

  recordKeyframeRequest() {
    this.stats.media.keyframeRequests++;
  }

  #createMediaState(options = {}) {
    // Initialise all recovery fields here for both creation and reset. Frame
    // processing maintains this contract without repairing state on every call.
    return {
      state: StreamTransport.MEDIA_STATE.STABLE,
      events: [],
      eventsStart: 0,
      badEvents: 0,
      cleanScore: 0,
      suppressDeltas: false,
      lastSuppressedLogTime: undefined,
      badWindowMs: Number.isFinite(options?.badWindowMs) === true && options.badWindowMs > 0 ? options.badWindowMs : MEDIA_BAD_WINDOW_MS,
      unstableBadThreshold:
        Number.isFinite(options?.unstableBadThreshold) === true && options.unstableBadThreshold > 0
          ? options.unstableBadThreshold
          : MEDIA_UNSTABLE_BAD_THRESHOLD,
      recoveringCleanTarget:
        Number.isFinite(options?.recoveringCleanTarget) === true && options.recoveringCleanTarget > 0
          ? options.recoveringCleanTarget
          : MEDIA_RECOVERING_CLEAN_TARGET,
    };
  }

  #pruneMediaStateEvents(state, now = Date.now()) {
    // Expire old media state events without reallocating on every packet.
    let expired = undefined;

    while (state.eventsStart < state.events.length) {
      expired = state.events[state.eventsStart];

      if (typeof expired?.time !== 'number' || now - expired.time <= state.badWindowMs) {
        break;
      }

      state.badEvents = Math.max(0, state.badEvents - 1);
      state.eventsStart++;
    }

    if (state.eventsStart > 0 && (state.eventsStart >= 64 || state.eventsStart * 2 >= state.events.length)) {
      state.events = state.events.slice(state.eventsStart);
      state.eventsStart = 0;
    }
  }

  #jitterPushPacket(jitter, packetInfo = {}) {
    let sequenceNumber = Number.isInteger(packetInfo.sequenceNumber) === true ? packetInfo.sequenceNumber & jitter.sequenceMask : undefined;
    let seqDelta = 0;
    let queue = jitter?.queue;

    if (typeof sequenceNumber !== 'number' || Array.isArray(queue) !== true) {
      return false;
    }

    if (typeof jitter.lastReleasedSequence === 'number') {
      seqDelta = (sequenceNumber - jitter.lastReleasedSequence + jitter.sequenceWrap) % jitter.sequenceWrap;

      if (seqDelta === 0 || seqDelta > jitter.sequenceWrap / 2) {
        return false;
      }
    }

    // In-order audio only checks the tail. Walk backwards for a late packet
    // so overflow always removes the oldest sequence, even across rollover.
    let index = queue.length;
    while (index > 0) {
      seqDelta = (sequenceNumber - queue[index - 1].sequenceNumber + jitter.sequenceWrap) % jitter.sequenceWrap;
      if (seqDelta === 0) {
        return false;
      }
      if (seqDelta < jitter.sequenceWrap / 2) {
        break;
      }
      index--;
    }

    if (index === 0 && queue.length >= jitter.maxPackets) {
      return false;
    }
    let receivedAt = Number.isFinite(packetInfo.receivedAt) === true ? packetInfo.receivedAt : Date.now();
    // A late insertion cannot extend the wait started by a later sequence.
    let gapDeadline = queue[index]?.gapDeadline ?? receivedAt + (jitter.gapMs ?? jitter.delayMs);
    queue.splice(index, 0, { ...packetInfo, sequenceNumber, receivedAt, gapDeadline });
    if (queue.length > jitter.maxPackets) {
      queue.shift();
    }

    return true;
  }

  #jitterPushGrouped(jitter, packetInfo = {}) {
    let rtpTimestamp = Number.isInteger(packetInfo.rtpTimestamp) === true ? packetInfo.rtpTimestamp >>> 0 : undefined;
    let sequenceNumber = Number.isInteger(packetInfo.sequenceNumber) === true ? packetInfo.sequenceNumber & jitter.sequenceMask : undefined;
    let receivedAt = Number.isFinite(packetInfo.receivedAt) === true ? packetInfo.receivedAt : Date.now();
    let group = undefined;
    let timestampDelta = 0;
    let droppedGroup = undefined;

    // Insert a packet into a timestamp-grouped jitter buffer.
    if (typeof rtpTimestamp !== 'number' || typeof sequenceNumber !== 'number') {
      return false;
    }

    if (typeof jitter.lastReleasedTimestamp === 'number') {
      timestampDelta = (rtpTimestamp - jitter.lastReleasedTimestamp + jitter.timestampWrap) % jitter.timestampWrap;

      if (timestampDelta === 0 || timestampDelta > jitter.timestampMaxDelta) {
        return false;
      }
    }

    group = jitter.groupIndex.get(rtpTimestamp);
    if (group?.sequences.has(sequenceNumber) === true) {
      return false;
    }

    // Make room before appending, including when every packet has a distinct
    // timestamp. Retire the entire picture so its late tail cannot start a new one.
    if (jitter.packetCount >= jitter.maxPackets) {
      if (jitter.groupsSorted !== true) {
        this.#sortJitterGroups(jitter);
      }
      droppedGroup = jitter.queue.getByOffset(0);
      if ((rtpTimestamp - droppedGroup.rtpTimestamp + jitter.timestampWrap) % jitter.timestampWrap > jitter.timestampMaxDelta) {
        return false;
      }
      jitter.queue.shift(1);
      jitter.groupIndex.delete(droppedGroup.rtpTimestamp);
      jitter.packetCount -= droppedGroup.packets.length;
      jitter.lastReleasedTimestamp = droppedGroup.rtpTimestamp;
      jitter.onOverflow?.(droppedGroup);
      if (group === droppedGroup) {
        return false;
      }
    }

    if (group === undefined) {
      group = {
        rtpTimestamp: rtpTimestamp,
        firstReceivedAt: receivedAt,
        lastReceivedAt: receivedAt,
        markerSeen: false,
        hasSequenceGap: false,
        packetsSorted: true,
        sequences: new Set(),
        packets: [],
      };

      // Appending a newer group preserves timestamp order, including rollover.
      // A late group marks the queue for sorting at the next drain only.
      let previous = jitter.queue.getByOffset(jitter.queue.size - 1);
      if (jitter.queue.push(group) !== true) {
        return false;
      }

      jitter.groupIndex.set(rtpTimestamp, group);
      if (
        previous !== undefined &&
        this.#jitterSort(previous, group, 'rtpTimestamp', jitter.timestampWrap, jitter.timestampMaxDelta) > 0
      ) {
        jitter.groupsSorted = false;
      }
    }

    group.firstReceivedAt = Math.min(group.firstReceivedAt, receivedAt);
    group.lastReceivedAt = Math.max(group.lastReceivedAt, receivedAt);
    group.markerSeen = group.markerSeen === true || packetInfo.marker === true;

    // Preserve the sorted fast path for the overwhelmingly common case where
    // RTP packets arrive in sequence. Re-sort only after actual reordering.
    if (group.packetsSorted === true && group.packets.length > 0) {
      group.packetsSorted = sequenceNumber === ((group.packets.at(-1).sequenceNumber + 1) & jitter.sequenceMask);
    }

    // Protocol-specific grouped metadata can be supplied in packetInfo.group.
    // Boolean flags accumulate across packets so later fragments cannot clear
    // facts learned from earlier packets in the same timestamp group.
    if (typeof packetInfo.group === 'object' && packetInfo.group !== null) {
      for (let [key, value] of Object.entries(packetInfo.group)) {
        group[key] = typeof value === 'boolean' ? group[key] === true || value === true : value;
      }
    }

    group.packets.push({
      ...packetInfo,
      sequenceNumber: sequenceNumber,
      rtpTimestamp: rtpTimestamp,
      receivedAt: receivedAt,
    });
    group.sequences.add(sequenceNumber);
    jitter.packetCount++;

    return true;
  }

  #jitterSort(left, right, field, wrap, maxDelta) {
    // Push invalid entries to the end of the sort order.
    if (typeof left?.[field] !== 'number') {
      return 1;
    }

    if (typeof right?.[field] !== 'number') {
      return -1;
    }

    // Stable ordering for identical values.
    if (left[field] === right[field]) {
      return 0;
    }

    // Compare values using wraparound-aware ordering.
    // This handles RTP sequence number and timestamp rollover.
    return (right[field] - left[field] + wrap) % wrap < maxDelta ? -1 : 1;
  }

  #sortJitterGroups(jitter) {
    // Only a reordered arrival requires rebuilding the ring before release or eviction.
    let groups = Array.from(jitter.queue);
    groups.sort((left, right) => this.#jitterSort(left, right, 'rtpTimestamp', jitter.timestampWrap, jitter.timestampMaxDelta));
    jitter.queue.clear(0);
    for (let group of groups) {
      jitter.queue.push(group);
    }
    jitter.groupsSorted = true;
  }
}
