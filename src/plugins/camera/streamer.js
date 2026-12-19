// Streamer
// Part of homebridge-nest-accfactory
//
// Owns shared media retention and per-output scheduling for live viewing and HKSV.
// Source transports supply complete frames; each output owns its muxer, FFmpeg
// handles, track cursors and decoder state. FFmpeg owns command construction and
// bounded recording-fragment reads.
//
// Bounded MediaTimeline tracks retain source timestamps independently of delivery
// deadlines. Live outputs can start at a recent keyframe. Recordings drain their captured
// startup range in A/V order. Video starts or recovers at a keyframe with matching parameter sets;
// lagging outputs cannot retain expired media. Source generations reset retained state.
//
// Media, PLAY and drain events wake bounded per-output delivery with fixed A/V
// headroom. Accepted writes advance cursors even if the receiver then blocks.
// STOP, abort and shutdown retire the exact output; late completion cannot close a
// replacement. Source demand includes prebuffering as well as preparing/active outputs.
//
// Code version 2026.12.20
// Mark Hulskamp
'use strict';

// Define node.js modules
import { Buffer } from 'node:buffer';
import { performance } from 'node:perf_hooks';
import { setTimeout, clearTimeout } from 'node:timers';
import fs from 'fs';
import path from 'node:path';
import { PassThrough } from 'stream';

// Define our modules
import MediaTimeline from './mediatimeline.js';
import StreamTransport from './streamtransport.js';
import RTPMuxer from './rtpmuxer.js';

// Define constants
import { TIMERS, RESOURCE_FRAMES, RESOURCE_PATH, LOG_LEVELS, __dirname } from '../../consts.js';

const MAX_TALKBACK_PACKETS = 16;
const MAX_BUFFERED_ITEMS_PER_OUTPUT_PER_TICK = 20; // Prevent one output starving others
const STREAM_FRAME_INTERVAL = 1000 / 30; // 30fps approx
const CAMERA_FRAME_CACHE = new Map(); // Read-only parsed fallback NALs shared across streamers.
const OUTPUT_PLAYOUT_DELAY_MS = 300; // Fixed A/V headroom for bursty source delivery

// Initial capacity is per track; the retained-item limit is shared across both.
const STREAMER_INITIAL_BUFFER_CAPACITY = 1024;
const STREAMER_MAX_BUFFER_CAPACITY = 8192;
const STREAMER_AUDIO_GAP_LOG_MS = 120; // Wall-clock interval between writes, independent of RTP continuity
const STREAMER_AUDIO_GAP_LOG_INTERVAL_MS = 30000; // Throttle targeted audio gap diagnostics
const STREAMER_AV_CORRELATION_WINDOW_MS = 750; // Correlate audio gaps with nearby accepted keyframes
const CAPTURE_MAX_AGE_MS = 2000;
const CAPTURE_MAX_BYTES = 8 * 1024 * 1024;

// Streamer object
export default class Streamer {
  static STREAM_TYPE = {
    LIVE: 'live',
    RECORD: 'record',
    BUFFER: 'buffer',
  };

  static MEDIA_TYPE = {
    VIDEO: 'video',
    AUDIO: 'audio',
    TALK: 'talk',
    METADATA: 'meta',
  };

  static CODEC_TYPE = StreamTransport.CODEC_TYPE;

  static MESSAGE = 'Streamer.onMessage'; // Message type for HomeKitDevice to listen for

  static MESSAGE_TYPE = {
    // Action type messages
    START_LIVE: 'start-live',
    STOP_LIVE: 'stop-live',
    START_RECORD: 'start-record',
    STOP_RECORD: 'stop-record',
    START_BUFFER: 'start-buffer',
    STOP_BUFFER: 'stop-buffer',
  };

  // Shared global scheduler for all active Streamer instances
  // This avoids having one timer per camera and reduces event loop overhead
  static #streamers = new Map(); // uuid => Streamer instance
  static #due = Infinity;
  static #timer = undefined; // Shared timer for all active streamers

  ffmpegDebug = false; // Enable bounded media diagnostics and per-output close summaries
  log = undefined; // Logging function object
  videoEnabled = undefined; // Video stream on camera enabled or not
  audioEnabled = undefined; // Audio from camera enabled or not
  online = undefined; // Camera online or not
  migrating = undefined; // Device is transferring/migrating between APIs
  nest_google_device_uuid = undefined; // Account/source routing identity used to detect source replacement

  // Internal data only for this class
  #speaker = undefined; // Only the active talker owns playback and the transport end marker.
  #resolveCameraIds = undefined; // Account-scoped GET callback, never persisted in device data.
  #apiAccess = undefined;
  #connectGeneration = 0; // A stop invalidates pending ID resolution without cancelling another camera's request.
  #transport = undefined; // Active protocol transport
  #HomeKitDeviceUUID = undefined; // HomeKitDevice uuid for this streamer
  #bufferDuration = 0; // Duration of media to keep in the shared buffer based on media timestamps
  #bufferEnabled = false; // Retained buffering policy flag owned by Streamer
  #timeline = undefined; // Shared media timeline used by buffering, live and recording outputs
  #outputs = new Map(); // Preparing and active outputs; exact records own setup and playback
  #cameraFrames = {}; // Encoded resource frames for offline, video off, transferring
  #generation = 0; // Identifies a source clock epoch across reconnects
  #waitingForKeyframe = false; // Decoder recovery after a rejected source timestamp
  #lastFallbackFrameTime = 0; // Timer for pacing fallback frames
  #rotation = 0; // Rotate the first receiver serviced on each scheduling turn
  #lastMediaTime = {}; // Monotonic per-track retention/playout watermark, separate from video PTS
  #lastVideoTimestamp = undefined; // Previous access unit PTS in decode order
  #lastVideoReceivedAt = undefined; // Monotonic arrival time of the latest retained video
  #lastKeyframeAt = undefined; // Last received keyframe arrival at Streamer
  #fallbackAudio = undefined; // Shared normalised silence, keyed by source buffer and codec
  #lastKeyframeBytes = undefined; // Size of last accepted keyframe
  #connectOptions = {}; // Store options from connect to use on reconnects
  #lifecycleQueue = Promise.resolve(); // Serializes source connect/close operations to avoid lifecycle races

  // Codecs currently being used by the active transport.
  get codecs() {
    return (
      this.#transport?.codecs ?? {
        video: undefined,
        audio: undefined,
        talkback: undefined,
      }
    );
  }

  constructor(uuid, deviceData, options = {}) {
    if (Object.values(LOG_LEVELS).every((fn) => typeof options?.log?.[fn] === 'function') === true) {
      this.log = options.log;
    }

    this.#HomeKitDeviceUUID = uuid;
    this.#resolveCameraIds = options.resolveCameraIds;
    this.#apiAccess = deviceData?.apiAccess;

    this.migrating = deviceData?.migrating === true;
    this.online = deviceData?.online === true;
    this.videoEnabled = deviceData?.streaming_enabled === true;
    this.audioEnabled = deviceData?.audio_enabled === true;
    this.nest_google_device_uuid = deviceData?.nest_google_device_uuid;

    let codec = options.transport?.video?.codec ?? Streamer.CODEC_TYPE.H264;
    let Codec = StreamTransport.VIDEO_CODECS.get(codec);
    let loadFrameResource = (filename, label) => {
      if (Codec === undefined) {
        return;
      }
      let file = path.resolve(__dirname, RESOURCE_PATH, filename.replace('.h264', '.' + codec));
      let buffer = CAMERA_FRAME_CACHE.get(file);

      if (buffer === undefined && fs.existsSync(file) === true) {
        buffer = fs.readFileSync(file);

        // Parse bundled access units once, retaining all SPS/PPS and picture NALs.
        // Removing only the first start code would hide their later boundaries.
        buffer = Codec.getNALUnits(buffer).map((nal) => nal.data);
        CAMERA_FRAME_CACHE.set(file, buffer);
      }
      // Leave missing files uncached so each streamer retains its warning and can retry.
      if (buffer === undefined) {
        this.log?.warn?.('Failed to load %s video resource for "%s"', label, deviceData.description);
      }

      return buffer;
    };

    // Load bundled fallback frames used when:
    // - camera is offline
    // - video is disabled
    // - Nest device is migrating between APIs
    this.#cameraFrames = {
      offline: loadFrameResource(RESOURCE_FRAMES.CAMERA_OFFLINE, 'offline'),
      off: loadFrameResource(RESOURCE_FRAMES.CAMERA_OFF, 'video off'),
      transfer: loadFrameResource(RESOURCE_FRAMES.CAMERA_TRANSFER, 'transferring'),
    };

    this.#lastFallbackFrameTime = Date.now();
    this.ffmpegDebug = options?.ffmpegDebug === true;

    // Setup retained media buffer duration.
    // Clamp to sane bounds to avoid invalid or excessive retention sizes.
    this.#bufferDuration =
      Number.isInteger(options?.bufferDuration) === true && options.bufferDuration > 0
        ? Math.min(Math.max(options.bufferDuration, 2000), 15000)
        : 5000;

    // Attach the source transport (WebRTC / NexusTalk).
    // Transport owns protocol connection, media parsing and state.
    // Streamer owns buffering, pacing, fan-out and HomeKit stream handling.
    if (options?.transport instanceof StreamTransport) {
      this.#transport = options.transport;

      // Wire transport callbacks into Streamer.
      // Media and lifecycle events flow through this interface.
      this.#transport.consumer = {
        // Incoming media from transport.
        media: (media) => {
          this.#retainMedia(media);
        },

        // Transport state changes (connecting, ready, reconnecting, etc).
        state: (state, reason) => {
          this.onMessage(state, { reason: reason });
          if (
            state === StreamTransport.STATE.RECONNECTING &&
            this.online === true && this.videoEnabled === true && this.migrating === false &&
            this.isStreaming() === true
          ) {
            options.onReconnecting?.(this);
          }
        },

        // Whether there are active outputs consuming media.
        active: () => {
          return this.hasActiveStreams();
        },
      };
    }
  }

  async onUpdate(deviceData) {
    let reconnect = false;
    let wasOnline = this.online === true;
    let becameOnline = false;
    let becameAvailable = false;
    let transportOptions = undefined;

    if (typeof deviceData !== 'object' || deviceData === null) {
      return;
    }

    // Streamer-owned display/fallback state.
    // These drive offline/video-disabled fallback frame behaviour.
    if (deviceData?.migrating !== undefined) {
      this.migrating = deviceData.migrating === true;
    }

    if (deviceData?.online !== undefined) {
      this.online = deviceData.online === true;
    }

    if (deviceData?.streaming_enabled !== undefined) {
      this.videoEnabled = deviceData.streaming_enabled === true;
    }

    if (deviceData.audio_enabled !== undefined && this.audioEnabled !== (deviceData.audio_enabled === true)) {
      this.audioEnabled = deviceData.audio_enabled === true;
      if (this.audioEnabled === false) {
        // Discard queued audio immediately, including pre-roll for future recordings.
        this.#timeline?.clear('audio');
        for (let output of this.#outputs.values()) {
          output.audioCursor = this.#timeline?.end('audio') ?? 0;
        }
      } else {
        // Ignore delayed packets captured during mute. Continue silence until fresh audio arrives.
        this.#lastMediaTime.audioFloor = this.#lastMediaTime.video;
        this.#lastMediaTime.audioReceivedAt = -Infinity;
      }
    }

    if (this.#talkbackEnabled === false) {
      this.#stopTalkback();
    }

    // Detect when a camera becomes available again after being offline.
    // We only want to reconnect if we transitioned from unavailable -> available,
    // not on every normal update tick.
    becameOnline = wasOnline !== true && this.online === true;
    becameAvailable = becameOnline === true && this.videoEnabled === true;

    // Transport-owned connection/auth/source options. Native IDs supplied by the
    // routing boundary are independent of the accessory's combined-cache key.
    // Transport subclasses decide which fields matter.
    transportOptions = {
      uuid: deviceData?.apiAccess?.resourceId ?? deviceData?.nest_google_device_uuid,
      host: deviceData?.nexustalk_host,
      apiAccess: deviceData.apiAccess ?? this.#apiAccess,
      fieldTest: deviceData?.apiAccess?.fieldTest === true,
    };

    // Close under the old account/endpoint before installing replacement credentials.
    if (
      (deviceData.nest_google_device_uuid !== undefined && this.nest_google_device_uuid !== deviceData.nest_google_device_uuid) ||
      this.#apiAccess?.accountUUID !== transportOptions.apiAccess?.accountUUID ||
      this.#apiAccess?.fieldTest !== transportOptions.apiAccess?.fieldTest
    ) {
      await this.#doClose();
      reconnect = true;
    }
    this.#apiAccess = transportOptions.apiAccess;

    if (deviceData.nest_google_device_uuid !== undefined) {
      this.nest_google_device_uuid = deviceData.nest_google_device_uuid;
    }

    // Allow transport to refresh runtime configuration such as:
    // - access tokens
    // - Google/Nest auth mode
    // - NexusTalk host
    // - field test settings
    if (typeof this.#transport?.update === 'function') {
      await this.#transport.update(transportOptions);
    }

    // No active buffering/live/record consumers.
    // Nothing upstream needs reconnecting yet.
    if (this.hasActiveStreams() !== true) {
      return;
    }

    // Camera unavailable or video disabled.
    // Close transport but keep outputs alive so fallback frames continue.
    if (this.online === false || this.videoEnabled === false) {
      await this.#doClose();
      return;
    }

    // Reconnect transport when:
    // - source identity changed
    // - camera has come back online
    // - transport was previously closed while outputs remained active
    //
    // This covers offline -> online recovery while buffering/live view
    // continues to exist.
    if (reconnect === true || becameAvailable === true || this.#transport?.closed === true) {
      await this.#doConnect({ forceReconnect: true });
    }
  }

  async onMessage(type, message) {
    if (typeof type !== 'string' || type === '') {
      return;
    }

    let sessionID = message?.sessionID !== undefined ? String(message.sessionID) : undefined;
    let options = typeof message?.options === 'object' && message.options !== null ? message.options : undefined;

    if (type === Streamer.MESSAGE_TYPE.START_BUFFER) {
      // Buffering owns source demand without creating a receiver output.
      this.#timeline ??= new MediaTimeline(0, STREAMER_INITIAL_BUFFER_CAPACITY, STREAMER_MAX_BUFFER_CAPACITY);
      this.#bufferEnabled = true;
      this.log?.debug?.('Started buffering from device uuid "%s"', this.#transport?.uuid);
      this.#syncSchedulerState();
      await this.#doConnect(options ?? {});
      return;
    }

    if (type === Streamer.MESSAGE_TYPE.STOP_BUFFER) {
      if (this.#bufferEnabled !== true) {
        return;
      }

      this.#bufferEnabled = false;
      this.log?.debug?.('Stopped buffering from device uuid "%s"', this.#transport?.uuid);

      // Live and preparing outputs retain source ownership after buffering stops.
      if (this.#outputs.size === 0) {
        this.#resetRetainedState();
        this.#syncSchedulerState();
        await this.#doClose();
        return;
      }

      this.#syncSchedulerState();
      return;
    }

    if (type === Streamer.MESSAGE_TYPE.START_LIVE) {
      // Start a live streaming output for HomeKit.
      // Each live or recording output owns one independent RTP endpoint.
      return await this.#createOutput(sessionID, Streamer.STREAM_TYPE.LIVE, options);
    }

    if (type === Streamer.MESSAGE_TYPE.STOP_LIVE) {
      // Stop a live streaming output.
      // Cleans up streams and may close source if no other outputs remain.
      await this.#stopOutput(sessionID, Streamer.STREAM_TYPE.LIVE);
      return;
    }

    if (type === Streamer.MESSAGE_TYPE.START_RECORD) {
      // Start a recording output (HKSV).
      // Uses retained buffer and selects a start position based on requested time.
      // Decoder safety (keyframe alignment) is handled during playout.
      return await this.#createOutput(sessionID, Streamer.STREAM_TYPE.RECORD, options);
    }

    if (type === Streamer.MESSAGE_TYPE.STOP_RECORD) {
      // Stop a recording output.
      // If no sessionID is provided, stops the first active recording stream.
      await this.#stopOutput(sessionID, Streamer.STREAM_TYPE.RECORD);
      return;
    }

    if (Object.values(StreamTransport.STATE).includes(type) === true) {
      // Reset transient media/output source tracking when a new transport lifecycle
      // starts, restarts, or fully closes.
      if (
        type === StreamTransport.STATE.CONNECTING ||
        type === StreamTransport.STATE.RECONNECTING ||
        type === StreamTransport.STATE.CLOSED
      ) {
        this.#resetSourceState();
      }

      return;
    }
  }

  async stopEverything() {
    this.#stopTalkback();
    let stopped = [];

    // Capture active work before cleanup so the shutdown log reflects what
    // was actually running, rather than always claiming every mode was active.
    if (this.isBuffering() === true) {
      stopped.push('buffering');
    }

    if (this.isLiveStreaming() === true) {
      stopped.push('live');
    }

    if (this.isRecording() === true) {
      stopped.push('recording');
    }

    if (stopped.length > 0) {
      this?.log?.debug?.('Stopped %s from device uuid "%s"', stopped.join(', '), this.#transport?.uuid);
    }

    // Detach every owner before any close can yield or finish pending setup.
    let outputs = [...this.#outputs.values()];
    this.#outputs.clear();
    let closingOutputs = outputs.map((output) => {
      output.state = 'closing';
      output.signal?.removeEventListener('abort', output.abort);
      output.closing = this.#cleanupOutput(output);
      output.callback?.();
      return output.closing;
    });

    this.#resetRetainedState();

    // Full teardown owns scheduler cleanup directly. Normal start/stop paths
    // still use #syncSchedulerState() as outputs/buffering change incrementally.
    Streamer.#removeStreamer(this);

    // Queue transport teardown before awaiting muxer closure, so replacement
    // source acquisition cannot overtake shutdown of the previous owner.
    let closingSource = this.#queueLifecycle(async () => {
      this.#resetSourceState();
      await this.#transport?.close?.();
      await this.#transport?.shutdown?.();
    });
    await Promise.all([...closingOutputs, closingSource]);
  }

  #retainMedia(media) {
    // StreamTransport has validated and normalised this complete frame. This
    // private consumer only owns retention and per-output playout protection.
    if (this.hasActiveStreams() !== true) {
      return;
    }

    let { type: mediaType, codec, keyFrame, data } = media;

    this.#timeline ??= new MediaTimeline(0, STREAMER_INITIAL_BUFFER_CAPACITY, STREAMER_MAX_BUFFER_CAPACITY);

    if (mediaType === Streamer.MEDIA_TYPE.VIDEO) {
      if (keyFrame === true) {
        this.#lastKeyframeAt = Date.now();
        this.#lastKeyframeBytes = media.bytes;
      }

      // Video arrives in decode order, so B-frame PTS can go backwards. Compare
      // duplicates with the previous PTS, but keyframes with the highest source time.
      if (media.timestamp === this.#lastVideoTimestamp || (keyFrame === true && media.timestamp <= this.#lastMediaTime.video)) {
        this.#waitingForKeyframe = true;
        this.#transport.recordVideoDrop('non-increasing-timestamp');
        return;
      }

      // A discarded video frame may be referenced by later deltas. Recover only
      // at a new decoder-safe keyframe without retiming either media track.
      if (this.#waitingForKeyframe === true) {
        if (keyFrame !== true) {
          this.#transport.recordVideoDrop('timestamp-recovery');
          return;
        }
        this.#waitingForKeyframe = false;
      }
      this.#lastVideoTimestamp = media.timestamp;
    } else if (mediaType === Streamer.MEDIA_TYPE.AUDIO) {
      if (this.audioEnabled !== true || media.timestamp <= this.#lastMediaTime.audio || media.timestamp < this.#lastMediaTime.audioFloor) {
        return;
      }
      try {
        // Parse once for every retained batch, not once for each live/recording
        // receiver. Keep the batch together so its complete-unit bounds survive.
        data = RTPMuxer.normaliseAudio(data, codec);
      } catch (error) {
        this.log?.debug?.('Invalid source audio for device uuid "%s": %s', this.#transport?.uuid, String(error));
        for (let output of this.#outputs.values()) {
          if (output.muxer?.hasAudio === true) {
            this.#stopOutput(output.sessionID, output.type, output, error, 'invalid source audio').catch((failure) =>
              this.log?.error?.('Media cleanup failed: %s', String(failure)),
            );
          }
        }
        return;
      }
    }
    // A reference frame precedes the B-frames it predicts. Give those following
    // units the same delivery deadline while retaining their original RTP PTS.
    this.#lastMediaTime[mediaType] = Math.max(this.#lastMediaTime[mediaType] ?? -Infinity, media.timestamp);

    // Retention is bounded independently of consumers. A lagging output must
    // recover at the current window instead of protecting expired media forever.
    this.#timeline.trim(Math.max(this.#lastMediaTime.video ?? -Infinity, this.#lastMediaTime.audio ?? -Infinity) - this.#bufferDuration);
    let retained = this.#timeline.add({
      type: mediaType,
      codec,
      time: this.#lastMediaTime[mediaType],
      presentationTime: media.timestamp,
      keyFrame,
      nals: media.nals,
      data,
      bytes: media.bytes,
      config: media.config,
      rasl: media.rasl,
      hasSPS: media.hasSPS,
      hasPPS: media.hasPPS,
    });

    if (retained !== undefined && mediaType === Streamer.MEDIA_TYPE.VIDEO) {
      this.#lastVideoReceivedAt = performance.now();
    }
    if (retained !== undefined && mediaType === Streamer.MEDIA_TYPE.AUDIO) {
      // Detect missing packets by arrival, independently of any A/V timestamp offset.
      this.#lastMediaTime.audioReceivedAt = Date.now();
      // A recording can start after the last AAC packet has expired. Keep
      // only the session format so its receiver can negotiate during the gap.
      if (data.configWord !== undefined && data.configWord !== this.#lastMediaTime.audioConfig?.configWord) {
        let { configWord, sampleRate, channels } = data;
        this.#lastMediaTime.audioConfig = { configWord, sampleRate, channels };
      }
    }
    if (mediaType === Streamer.MEDIA_TYPE.AUDIO && codec === StreamTransport.CODEC_TYPE.AAC) {
      for (let output of this.#outputs.values()) {
        if (output.muxer?.needsAudioConfig === true) {
          output.muxer.configureAudio(data);
        }
      }
    }
    if (this.isStreaming() === true) {
      Streamer.#wake();
    }
  }

  async #createOutput(sessionID, type, options) {
    if (typeof sessionID !== 'string' || sessionID === '') {
      return;
    }

    let existing = this.#outputs.get(sessionID);
    // Recording is singular even while its RTP endpoint is being prepared.
    if (type === Streamer.STREAM_TYPE.RECORD && existing === undefined) {
      for (let candidate of this.#outputs.values()) {
        if (candidate.type === type) {
          existing = candidate;
          break;
        }
      }
    }
    if (existing !== undefined) {
      if (existing.type !== type) {
        this?.log?.warn?.(
          'Cannot start output for device uuid "%s" and session id "%s" as it is already in use for "%s"',
          this.#transport?.uuid,
          sessionID,
          existing.type,
        );
        return;
      }
      return await existing.promise;
    }

    // One record owns both setup and playback. Preparing consumers hold source
    // demand, but never enter media delivery scheduling.
    let output = {
      sessionID,
      type,
      state: 'preparing',
      promise: undefined,
      muxer: undefined,
      processes: new Set(),
      closing: undefined,
      callback: options?.onClose,
      signal: options?.signal,
      abort: undefined,
      fragments: undefined,
    };
    this.#outputs.set(sessionID, output);
    if (output.signal !== undefined) {
      output.abort = () => this.#stopOutput(sessionID, type, output);
      output.signal.addEventListener('abort', output.abort, { once: true });
      if (output.signal.aborted === true) {
        await output.abort();
        return;
      }
    }

    output.promise = this.#buildOutput(output, options);

    try {
      return await output.promise;
    } catch (error) {
      if (this.#outputs.get(sessionID) === output) {
        await this.#stopOutput(sessionID, type);
      } else {
        // Cancellation already relinquished ownership; only finish local cleanup.
        await output.muxer?.close();
      }
      throw error;
    }
  }

  async #buildOutput(output, options) {
    let { sessionID, type } = output;
    let muxer = undefined;
    let talkback = null;
    let includeAudio = options?.includeAudio === true;
    let returnAudio =
      type === Streamer.STREAM_TYPE.LIVE && includeAudio === true && this.audioEnabled === true ? options?.talkback : undefined;
    let waitForReady = Number.isInteger(options?.waitForReady) === true ? options.waitForReady : 0;
    let timeline = undefined;
    let recordTime = options?.recordTime;
    let startTime = Date.now();

    // Ensure retained timeline exists and start/connect source if needed.
    this.#timeline ??= new MediaTimeline(0, STREAMER_INITIAL_BUFFER_CAPACITY, STREAMER_MAX_BUFFER_CAPACITY);
    let connecting = this.#doConnect(options);
    if (type === Streamer.STREAM_TYPE.LIVE && waitForReady > 0) {
      // HomeKit waits for local output setup, not the entire cloud negotiation.
      // Include source acquisition in the readiness budget so a cold camera
      // cannot hold its START handler open beyond that budget.
      let timer = undefined;
      try {
        await Promise.race([connecting, new Promise((resolve) => (timer = setTimeout(resolve, waitForReady)))]);
      } finally {
        clearTimeout(timer);
      }

      // A timed-out wait does not cancel the shared source. Report a later
      // failure through this output's owner; a stopped or replaced session must
      // never lose its replacement to the old connection's rejection.
      connecting
        .catch((error) => this.#stopOutput(sessionID, type, output, error, 'source connection failed'))
        .catch((error) => this.log?.error?.('Live source cleanup failed: %s', String(error)));
    } else {
      // Recording retains acquisition errors and decoder-safe prebuffer setup.
      await connecting;
    }
    timeline = this.#timeline;

    if (timeline instanceof MediaTimeline !== true || this.#outputs.get(sessionID) !== output) {
      return;
    }

    // RTPMuxer owns delivery and wire clocks; this record owns its preparation.
    muxer = new RTPMuxer({
      includeAudio,
      videoCodec: this.codecs.video,
      audio: this.#transport?.audio,
      audioDiagnostics: this.ffmpegDebug === true,
      onReady: () => Streamer.#wake(),
      onClose: (error) => {
        let cause = error?.code === 'ERR_RTP_RECEIVER_CLOSED' ? 'FFmpeg receiver disconnected' : 'RTP receiver failed';
        this.#stopOutput(sessionID, type, output, error, cause).catch((failure) =>
          this.log?.error?.('Media output cleanup failed: %s', String(failure)),
        );
      },
      audioControl: type === Streamer.STREAM_TYPE.LIVE && includeAudio === true,
      family: options?.family,
      talkback: returnAudio,
    });
    output.muxer = muxer;
    await muxer.prepare();

    if (this.#outputs.get(sessionID) !== output) {
      await muxer.close();
      return;
    }
    if (muxer.needsAudioConfig === true) {
      let format = timeline.get('audio', timeline.start('audio'))?.data ?? this.#lastMediaTime.audioConfig;
      if (format !== undefined) {
        muxer.configureAudio(format);
      }
    }
    if (muxer.error !== undefined) {
      throw muxer.error;
    }
    talkback = returnAudio !== undefined ? new PassThrough({ highWaterMark: 1024 * 16 }) : null;

    // Prevent unhandled stream errors from bubbling.
    talkback?.on?.('error', () => {});

    let videoCursor = type === Streamer.STREAM_TYPE.RECORD ? timeline.seek('video', recordTime ?? -Infinity) : timeline.end('video');
    let audioStartTime = recordTime ?? -Infinity;
    let audioCursor = timeline.end('audio');
    if (
      type === Streamer.STREAM_TYPE.LIVE &&
      options?.startupBufferMs > 0 &&
      this.#bufferEnabled === true &&
      this.#waitingForKeyframe === false &&
      this.#transport?.ready === true &&
      Date.now() - this.#lastKeyframeAt <= options.startupBufferMs
    ) {
      // Early buffering may have received the first keyframe before the receiver was ready.
      // Keep the following deltas in decode order and skip audio preceding that keyframe.
      let earliest = this.#lastMediaTime.video - options.startupBufferMs;
      for (let index = videoCursor - 1; index >= timeline.start('video'); index--) {
        let item = timeline.get('video', index);
        if (item.time < earliest) {
          break;
        }
        if (item.keyFrame === true) {
          videoCursor = index;
          audioCursor = timeline.seek('audio', item.presentationTime);
          break;
        }
      }
    }
    if (type === Streamer.STREAM_TYPE.RECORD && Number.isFinite(recordTime) === true) {
      // Keep the requested pre-roll by starting at the preceding retained keyframe.
      // Search once within bounded retention, preserving the track's decode order.
      // If none remains, the existing output gate waits for the next usable keyframe.
      for (let index = Math.min(videoCursor, timeline.end('video') - 1); index >= timeline.start('video'); index--) {
        let item = timeline.get('video', index);
        if (item.keyFrame === true && item.presentationTime <= recordTime) {
          videoCursor = index;
          audioStartTime = item.presentationTime;
          break;
        }
      }
    }

    // Each receiver owns its cursors and one common A/V clock. Recording can
    // drain the retained startup range before normal timed delivery begins.
    Object.assign(output, {
      // Delivery belongs to this output; only talkback remains a byte stream.
      talkback: talkback,
      speaker: undefined,

      // Whether audio should be written for this output.
      includeAudio: includeAudio,
      audioGap: includeAudio === true ? { start: undefined, samples: 0, silenceEnd: undefined } : undefined,

      // Each consumer follows bounded track indexes. Eviction never waits for a slow receiver.
      videoCursor: videoCursor,
      audioCursor: type === Streamer.STREAM_TYPE.RECORD ? timeline.seek('audio', audioStartTime) : audioCursor,
      prebufferEnd: type === Streamer.STREAM_TYPE.RECORD ? { video: timeline.end('video'), audio: timeline.end('audio') } : {},
      generation: undefined,

      // Codec / decoder state tracking.
      config: undefined, // Decoder configuration last delivered to this receiver
      seenKeyFrame: false, // first keyframe seen
      recordingStartTime: undefined, // Source PTS of the recording's selected decoder-safe start

      // Time mapping for paced playback:
      // wallclockTime = wallclockBaseTime + (item.time - sourceBaseTime)
      sourceBaseTime: undefined,
      wallclockBaseTime: undefined,

      // Debug instrumentation is not allocated for normal streaming.
      stats:
        this.ffmpegDebug === true
          ? {
              startedAt: startTime,
              firstWriteAt: undefined,
              firstVideoWriteAt: undefined,
              firstAudioWriteAt: undefined,
              writes: { total: 0, video: 0, audio: 0 },
              drops: { videoBeforeKeyframe: 0, audioBeforeKeyframe: 0, bufferTrimmed: 0 },
              diagnostics: {
                lastVideoWriteAt: undefined,
                lastAudioWriteAt: undefined,
                maxVideoWriteGapMs: 0,
                maxAudioWriteGapMs: 0,
                audioWriteGapsOver100Ms: 0,
                audioWriteGapsOver250Ms: 0,
                audioWriteGapsOver500Ms: 0,
                videoBackpressureStops: 0,
                backpressure: false,
                maxQueuedBytes: 0,
                lastAudioDiagnosticLogTime: undefined,
              },
            }
          : undefined,
    });
    output.state = 'active';
    // A viewer joining an already running source starts at the live edge and
    // needs its own decodable frame. Cold connections already request one.
    if (type === Streamer.STREAM_TYPE.LIVE && videoCursor === timeline.end('video') && this.#transport?.ready === true) {
      this.#transport.requestKeyframe?.();
    }

    if (talkback !== null) {
      // FFmpeg already decoded the RTP framing and paced the return audio.
      output.speaker = this.#createTalkback(false);
      talkback.on('data', output.speaker.write);
      talkback.on('close', output.speaker.close);
    }

    // Only fully prepared records participate in delivery scheduling.
    this.#syncSchedulerState();

    // Optionally wait for source readiness before returning stream handles.
    if (waitForReady > 0) {
      while (Date.now() - startTime < waitForReady) {
        if (this.#outputs.get(sessionID) !== output) {
          return;
        }
        if (this.#transport?.ready === true || this.#transport?.closed === true || this.#transport?.reconnecting === true) {
          break;
        }

        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }

    if (this.ffmpegDebug === true) {
      this?.log?.debug?.('Started %s stream from device uuid "%s" and session id "%s"', type, this.#transport?.uuid, sessionID);
    }

    return Object.freeze({
      start: (manager, requirements) => {
        // Start through the output so process completion retires this exact owner.
        if (this.#outputs.get(sessionID) !== output || output.processes.size > 0) {
          throw new Error('Media output is closed or already started');
        }

        let settings = { ...requirements, id: sessionID, input: muxer.input, ports: muxer.ports, talkback };
        let handles = undefined;
        if (type === Streamer.STREAM_TYPE.RECORD) {
          handles = [manager.startRecording(settings)];
        } else if (requirements.tier !== undefined) {
          handles = [manager.startTier(settings)];
        } else {
          handles = manager.startLive(settings);
        }
        output.fragments = type === Streamer.STREAM_TYPE.RECORD ? () => manager.fragments(handles[0], output.signal) : undefined;

        for (let [index, handle] of handles.entries()) {
          output.processes.add(handle);
          handle.finished
            .then((result) => {
              if (result.expected !== true && this.#outputs.get(sessionID) === output) {
                let reason =
                  result.error ??
                  new Error('FFmpeg ' + (index === 1 ? 'talkback' : type) + ' exited: ' + (result.code ?? result.signal ?? result.state));
                if (handle.diagnosticLines.length > 0) {
                  reason.message += ' (' + handle.diagnosticLines.join(' | ') + ')';
                }
                let cause = Number.isInteger(result.code) ? 'FFmpeg exited with code ' + result.code : 'FFmpeg stopped unexpectedly';
                if (result.error?.code === 'ENOENT') {
                  cause = 'FFmpeg executable not found (ENOENT)';
                }
                return this.#stopOutput(sessionID, type, output, reason, cause);
              }
            })
            .catch((error) => this.log?.error?.('FFmpeg output completion failed: %s', String(error)));
        }
      },
      fragments: () => output.fragments(),
      stop: () => this.#stopOutput(sessionID, type, output),
    });
  }

  async #stopOutput(sessionID, type, owner = undefined, error = undefined, cause = undefined) {
    let output = owner ?? this.#outputs.get(sessionID);
    if (output?.closing !== undefined) {
      return output.closing;
    }
    // Only an omitted ID requests the current recording. A delayed STOP for
    // an old explicit ID must not retire its replacement.
    if (output === undefined && sessionID === undefined && type === Streamer.STREAM_TYPE.RECORD) {
      for (let candidate of this.#outputs.values()) {
        if (candidate.type === type) {
          output = candidate;
          break;
        }
      }
    }
    if (output === undefined) {
      if (this.#outputs.size === 0 && this.#bufferEnabled !== true) {
        await this.#doClose();
      }
      return;
    }
    if (output.type !== type) {
      this?.log?.warn?.(
        'Cannot stop stream for device uuid "%s" and session id "%s" as it is type "%s" not "%s"',
        this.#transport?.uuid,
        output.sessionID,
        output.type,
        type,
      );
      return;
    }

    // Remove the exact owner before source retirement, diagnostics or socket
    // closure can yield. A replacement can then safely reuse the same session id.
    if (this.#outputs.get(output.sessionID) !== output) {
      return;
    }
    let wasActive = output.state === 'active';
    this.#outputs.delete(output.sessionID);
    output.state = 'closing';
    let closingSource = undefined;
    if (wasActive === false && this.#outputs.size === 0 && this.#bufferEnabled !== true) {
      // Queue this before awaiting socket closure so a replacement's source open
      // cannot be overtaken by the old owner's delayed cleanup.
      closingSource = this.#doClose();
    }
    this.#syncSchedulerState();
    output.signal?.removeEventListener('abort', output.abort);
    // Repeated stops await the entire teardown, including source retirement and
    // final diagnostics. Assign ownership before callbacks can re-enter stop.
    output.closing = Promise.resolve().then(async () => {
      let closingOutput = this.#cleanupOutput(output);
      // The cause is safe to log even when the original error contains FFmpeg arguments or private URLs.
      output.callback?.(error, cause);
      if (this.ffmpegDebug === true) {
        this?.log?.debug?.('Stopping %s stream from device uuid "%s" and session id "%s"', type, this.#transport?.uuid, output.sessionID);
      }
      let results = await Promise.all([closingOutput, closingSource]);
      if (wasActive === true && output.stats !== undefined) {
        this.#outputStats(output, Date.now(), results[0].slice(1), error);
      }
      if (this.#outputs.size === 0 && this.#bufferEnabled !== true) {
        // Preserve retained statistics until final diagnostics finish, and retain
        // the source if a replacement took ownership during asynchronous closure.
        this.#resetRetainedState();
        if (closingSource === undefined) {
          await this.#doClose();
        }
      }
    });
    return await output.closing;
  }

  get #talkbackEnabled() {
    return this.audioEnabled === true && this.videoEnabled === true && this.online === true && this.migrating !== true;
  }

  startOpusTalkback(manager) {
    let codec = this.codecs.talkback;
    if (codec === Streamer.CODEC_TYPE.OPUS) {
      return this.#createTalkback(true);
    }
    if (manager?.supportsTalkback('opus', codec) === true) {
      return this.#createTalkback(true, manager);
    }
  }

  // A silent viewer must not reserve the speaker. Acquire it on the first usable packet.
  #createTalkback(rtp, manager) {
    let speaker = {
      manager,
      converter: undefined,
      closed: false,
      queue: [],
      previous: undefined,
      idle: undefined,
      timer: undefined,
    };
    return {
      write: (data) => this.#writeTalkback(speaker, data, rtp),
      close: () => {
        speaker.closed = true;
        this.#stopTalkback(speaker);
      },
    };
  }

  #writeTalkback(speaker, data, rtp) {
    if (
      speaker.closed === true ||
      (this.#speaker !== undefined && this.#speaker !== speaker) ||
      this.#talkbackEnabled === false
    ) {
      return;
    }
    let now = performance.now();
    if (rtp === true) {
      if (this.#transport.ready !== true || speaker.queue.length >= MAX_TALKBACK_PACKETS) {
        return;
      }
      let frame = RTPMuxer.opusTalkbackFrame(data, speaker.previous, now);
      if (frame === undefined) {
        return;
      }
      speaker.previous = frame;
      speaker.queue.push(frame);
    }

    this.#speaker = speaker;
    clearTimeout(speaker.idle);
    speaker.idle = setTimeout(() => this.#stopTalkback(speaker), TIMERS.TALKBACK_AUDIO.interval);
    if (rtp === false) {
      this.#transport.sendAudio(data);
    } else if (speaker.timer === undefined) {
      this.#playTalkback(speaker, now);
    }
  }

  // Only the queue head can schedule a wake-up. A packet arriving during a burst cannot overtake it.
  #playTalkback(speaker, now) {
    while (this.#speaker === speaker && speaker.queue.length > 0) {
      let frame = speaker.queue[0];
      if (frame.due > now) {
        speaker.timer = setTimeout(() => {
          speaker.timer = undefined;
          this.#playTalkback(speaker, Math.max(frame.due, performance.now()));
        }, Math.ceil(frame.due - now));
        return;
      }
      speaker.queue.shift();
      if (speaker.manager === undefined) {
        this.#transport.sendAudio(frame.payload);
      } else {
        this.#convertTalkback(speaker, frame.payload);
      }
    }
  }

  // A converter belongs to one period of speech. The same talker can resume
  // after idle while the previous converter is still closing.
  #convertTalkback(speaker, payload) {
    try {
      if (speaker.converter === undefined) {
        let converter = speaker.manager.startTalkback({
          codec: this.codecs.talkback,
          input: RTPMuxer.createOpusInput(),
          onPacket: (packet) => {
            if (this.#speaker === speaker && speaker.converter === converter && this.#transport.ready === true) {
              this.#transport.sendAudio(packet);
            }
          },
        });
        speaker.converter = converter;
        converter.finished.then(() => {
          if (speaker.converter === converter) {
            this.#failTalkback(speaker);
          }
        });
      }
      if (speaker.converter.write(payload) === false) {
        this.#failTalkback(speaker);
      }
    } catch {
      this.#failTalkback(speaker);
    }
  }

  #failTalkback(speaker) {
    speaker.closed = true;
    this.#stopTalkback(speaker);
    this.log?.warn?.('FFmpeg talkback conversion failed for camera "%s"', this.#transport?.uuid);
  }

  #stopTalkback(speaker = this.#speaker) {
    if (speaker === undefined || this.#speaker !== speaker) {
      return;
    }
    this.#speaker = undefined;
    clearTimeout(speaker.timer);
    clearTimeout(speaker.idle);
    speaker.timer = undefined;
    speaker.previous = undefined;
    speaker.queue.length = 0;
    let converter = speaker.converter;
    speaker.converter = undefined;
    converter?.stop();
    this.#transport.sendAudio(Buffer.alloc(0));
  }

  isBuffering() {
    return this.#bufferEnabled === true;
  }

  isStreaming() {
    for (let output of this.#outputs.values()) {
      if (output.state === 'active') {
        return true;
      }
    }
    return false;
  }

  isRecording() {
    for (let output of this.#outputs.values()) {
      if (output.state === 'active' && output.type === Streamer.STREAM_TYPE.RECORD) {
        return true;
      }
    }

    return false;
  }

  isLiveStreaming() {
    for (let output of this.#outputs.values()) {
      if (output.state === 'active' && output.type === Streamer.STREAM_TYPE.LIVE) {
        return true;
      }
    }

    return false;
  }

  hasActiveStreams() {
    // Source demand includes preparing consumers; playback queries above count
    // only active records so pending endpoints cannot enter delivery scheduling.
    return this.#bufferEnabled === true || this.#outputs.size !== 0;
  }

  captureFrame() {
    // Copy encoded video from the newest retained keyframe to the live edge without
    // acquiring a source, consuming media or changing playback cursors.
    // Returns undefined when unavailable. Format names the FFmpeg demuxer for the detached
    // Annex-B bytes, timestamp is the newest presentation time in milliseconds,
    // and isCurrent must be checked after asynchronous decoding. This is encoded
    // video for an image decoder, not a JPEG.

    let timeline = this.#timeline;
    let end = timeline?.end('video');
    let latest = end === undefined ? undefined : timeline.get('video', end - 1);
    let receivedAt = this.#lastVideoReceivedAt;
    let generation = this.#generation;

    // Source timestamps describe media timing, not how recently it arrived.
    // Retain the arrival time and source generation so a caller can reject its
    // decoded image if the camera stalls, becomes unavailable or reconnects.
    let isCurrent = () =>
      this.#generation === generation &&
      this.hasActiveStreams() === true &&
      this.#transport?.ready === true &&
      this.online === true &&
      this.videoEnabled === true &&
      this.migrating !== true &&
      this.#waitingForKeyframe === false &&
      Number.isFinite(receivedAt) === true &&
      performance.now() - receivedAt <= CAPTURE_MAX_AGE_MS;

    let Codec = StreamTransport.VIDEO_CODECS.get(latest?.codec);
    if (isCurrent() !== true || Codec === undefined) {
      return;
    }

    let prefix = Codec.NALUS.START_CODE;
    let start = end - 1;
    let bytes = 0;

    // Delta frames need the preceding keyframe and its decoder configuration.
    // Search backwards only within bounded retention, counting Annex-B framing
    // before allocating the copy. An evicted keyframe makes this range unusable.
    while (start >= timeline.start('video')) {
      let item = timeline.get('video', start);

      bytes += item.bytes + item.nals.length * prefix.length;

      if (bytes > CAPTURE_MAX_BYTES) {
        return;
      }

      if (item.keyFrame === true) {
        break;
      }

      start--;
    }

    let first = timeline.get('video', start);

    if (first?.keyFrame !== true || Buffer.isBuffer(first.config?.sps) !== true || Buffer.isBuffer(first.config?.pps) !== true) {
      return;
    }

    // Prepend the matching parameter sets in decoder order. Repeated headers are
    // valid, and this avoids depending on their presence or order in the frame.
    let chunks = [];

    for (let parameter of [first.config.vps, first.config.sps, first.config.pps]) {
      if (parameter === undefined) {
        continue;
      }
      chunks.push(prefix, parameter);
      bytes += prefix.length + parameter.length;
    }

    if (bytes > CAPTURE_MAX_BYTES) {
      return;
    }

    // Preserve decode order for the encoded data. B-frames can arrive after a
    // reference frame with a later presentation time, so track the highest PTS
    // separately instead of treating the final retained item as the newest image.
    let timestamp = -Infinity;

    for (let index = start; index < end; index++) {
      let item = timeline.get('video', index);

      // Changed decoder configuration needs its own keyframe, never a mixed GOP.
      if (item.codec !== latest.codec || item.config !== first.config) {
        return;
      }

      if (item.rasl === true && item.presentationTime < first.presentationTime) {
        bytes -= item.bytes + item.nals.length * prefix.length;
        continue;
      }
      timestamp = Math.max(timestamp, item.presentationTime);

      for (let nal of item.nals) {
        chunks.push(prefix, nal);
      }
    }

    // Detach the result so its consumer cannot modify or retain shared payloads.
    return { data: Buffer.concat(chunks, bytes), format: Codec.FORMAT, timestamp, isCurrent };
  }

  #queueLifecycle(task) {
    // Chain lifecycle operations sequentially so connect/close/reconnect
    // actions cannot overlap or race each other.
    let run = this.#lifecycleQueue.then(async () => {
      return await task();
    });

    // Keep the internal queue alive even if a lifecycle task fails.
    // This prevents a rejected promise from permanently breaking the queue
    // and suppresses unhandled rejection warnings for internal sequencing.
    this.#lifecycleQueue = run.catch((error) => {
      this?.log?.debug?.(
        'Streamer lifecycle queue task failed for device uuid "%s": %s',
        this.#transport?.uuid,
        error?.message || String(error),
      );
    });

    // Return the original task promise so callers still receive failures.
    return run;
  }

  async #doConnect(options = undefined) {
    return await this.#queueLifecycle(async () => {
      let forceReconnect = options?.forceReconnect === true;

      if (this.online !== true || this.videoEnabled !== true) {
        return;
      }

      // Only source settings survive a reconnect. Signals, callbacks and
      // talkback ports belong to the output that requested the connection.
      if (typeof options?.quality === 'string') {
        this.#connectOptions.quality = options.quality;
      }
      if (typeof options?.host === 'string' && options.host !== '') {
        this.#connectOptions.host = options.host;
      } else {
        delete this.#connectOptions.host;
      }

      if (forceReconnect !== true && this.#transport?.closed !== true && this.#transport?.reconnecting !== true) {
        return;
      }

      // Resolve IDs only when acquiring a cloud source, before protocol signalling.
      // The callback uses the selected account; Streamer does not own its shared request.
      if (typeof this.#resolveCameraIds === 'function' && typeof this.#apiAccess?.oauth2 === 'string') {
        let generation = this.#connectGeneration;
        let source = this.nest_google_device_uuid;
        let access = this.#apiAccess;
        let cameraIds = await this.#resolveCameraIds(source);
        // A stop, account/source change or credential refresh retires this acquisition
        // even if another camera still needs the shared request to finish.
        if (
          generation !== this.#connectGeneration ||
          source !== this.nest_google_device_uuid ||
          access.oauth2 !== this.#apiAccess?.oauth2 ||
          access.accountUUID !== this.#apiAccess?.accountUUID ||
          access.fieldTest !== this.#apiAccess?.fieldTest ||
          this.hasActiveStreams() !== true ||
          this.online !== true ||
          this.videoEnabled !== true
        ) {
          return;
        }
        if (cameraIds === undefined) {
          throw new Error('Camera identity unavailable');
        }
        await this.#transport.update({ cameraIds });
      }

      if (typeof this.#transport?.open === 'function') {
        let opened = await this.#transport.open({ ...this.#connectOptions });
        // Transports contain their own exceptions and can reject an offer by
        // closing normally. Neither result is a successful source acquisition.
        if (
          this.hasActiveStreams() === true &&
          this.online === true &&
          this.videoEnabled === true &&
          (opened === false || this.#transport.closed === true)
        ) {
          throw new Error('Camera source connection failed');
        }
      }
    });
  }

  async #doClose() {
    // Retire pending ID resolution immediately, before queued transport teardown runs.
    this.#connectGeneration++;
    return await this.#queueLifecycle(async () => {
      this.#resetSourceState();

      if (typeof this.#transport?.close === 'function') {
        await this.#transport.close();
      }
    });
  }

  #cleanupOutput(output) {
    if (typeof output !== 'object' || output === null) {
      return;
    }

    output.speaker?.close();
    output?.talkback?.removeAllListeners?.();
    output?.talkback?.end?.();
    for (let process of output.processes) {
      process.stop('SIGKILL');
    }
    return Promise.all([output.muxer?.close(), ...[...output.processes].map((process) => process.finished)]);
  }

  #resetRetainedState() {
    this.#bufferEnabled = false;
    this.#timeline = undefined;

    this.#waitingForKeyframe = false;
    this.#lastMediaTime = {};
    this.#lastVideoTimestamp = undefined;
    this.#lastVideoReceivedAt = undefined;
    this.#generation++;
  }

  #resetSourceState() {
    this.#stopTalkback();
    this.#waitingForKeyframe = false;
    this.#lastMediaTime = {};
    this.#lastVideoTimestamp = undefined;
    this.#lastVideoReceivedAt = undefined;
    this.#generation++;
    this.#timeline?.clear();

    // Reset fallback data and output-gap context for the new source session.
    this.#fallbackAudio = undefined;
    this.#lastKeyframeAt = undefined;
    this.#lastKeyframeBytes = undefined;

    // A transport reconnect means a new encoded media session.
    // Existing HomeKit outputs may still be open, but their decoder state must
    // be reset so the next real video keyframe can be bootstrapped again.
    for (let output of this.#outputs.values()) {
      if (output.state !== 'active') {
        continue;
      }
      output.seenKeyFrame = false;
      if (output.audioGap !== undefined) {
        output.audioGap.start = undefined;
        output.audioGap.samples = 0;
        output.audioGap.silenceEnd = undefined;
      }
      output.sourceBaseTime = undefined;
      output.wallclockBaseTime = undefined;
      output.prebufferEnd = {};

      // Move active outputs to the current live edge.
      // This avoids replaying stale pre-offline media after fallback frames.
      output.videoCursor = this.#timeline?.end('video') ?? 0;
      output.audioCursor = this.#timeline?.end('audio') ?? 0;
    }
  }

  #statsWrite(output, type, dateNow, writable) {
    if (output.stats === undefined) {
      return;
    }

    // Active outputs initialise this complete record once during setup.
    let outputStats = output.stats;
    let outputWrites = outputStats.writes;
    let diagnostics = outputStats.diagnostics;
    let gapMs = 0;
    let keyframeAgeMs = undefined;

    outputStats.firstWriteAt ??= dateNow;

    // Both media tracks share one TCP queue. Sample after each accepted media
    // write so video-only outputs are covered without duplicating audio checks.
    diagnostics.maxQueuedBytes = Math.max(diagnostics.maxQueuedBytes, output.muxer.queuedBytes());
    outputWrites.total++;

    if (type === Streamer.MEDIA_TYPE.VIDEO) {
      if (writable === false) {
        diagnostics.videoBackpressureStops++;
        diagnostics.backpressure = true;
      }
      outputStats.firstVideoWriteAt ??= dateNow;
      outputWrites.video++;
      if (typeof diagnostics.lastVideoWriteAt === 'number') {
        gapMs = dateNow - diagnostics.lastVideoWriteAt;
        diagnostics.maxVideoWriteGapMs = Math.max(diagnostics.maxVideoWriteGapMs, gapMs);
      }
      diagnostics.lastVideoWriteAt = dateNow;
    }

    if (type === Streamer.MEDIA_TYPE.AUDIO) {
      outputStats.firstAudioWriteAt ??= dateNow;
      outputWrites.audio++;
      if (typeof diagnostics.lastAudioWriteAt === 'number') {
        // The summary and throttled log measure the same audio-write interval.
        gapMs = dateNow - diagnostics.lastAudioWriteAt;
        diagnostics.maxAudioWriteGapMs = Math.max(diagnostics.maxAudioWriteGapMs, gapMs);
        if (gapMs > 100) {
          diagnostics.audioWriteGapsOver100Ms++;
        }
        if (gapMs > 250) {
          diagnostics.audioWriteGapsOver250Ms++;
        }
        if (gapMs > 500) {
          diagnostics.audioWriteGapsOver500Ms++;
        }

        if (
          gapMs >= STREAMER_AUDIO_GAP_LOG_MS &&
          (typeof diagnostics.lastAudioDiagnosticLogTime !== 'number' ||
            dateNow - diagnostics.lastAudioDiagnosticLogTime >= STREAMER_AUDIO_GAP_LOG_INTERVAL_MS)
        ) {
          keyframeAgeMs = typeof this.#lastKeyframeAt === 'number' ? dateNow - this.#lastKeyframeAt : undefined;
          diagnostics.lastAudioDiagnosticLogTime = dateNow;

          let audioGapMs = output.muxer.audioTiming?.lastGapMs;
          this?.log?.debug?.(
            'Streamer output audio write gap for device uuid "%s": session="%s" type="%s" gapMs=%s ' +
              'audioGapMs=%s backpressure=%s keyframeAgeMs=%s keyframeBytes=%s',
            this.#transport?.uuid,
            output?.sessionID ?? '-',
            output?.type ?? '-',
            Math.round(gapMs),
            Number.isFinite(audioGapMs) === true ? Math.round(audioGapMs) : '-',
            diagnostics.backpressure,
            Number.isFinite(keyframeAgeMs) === true && keyframeAgeMs <= STREAMER_AV_CORRELATION_WINDOW_MS ? Math.round(keyframeAgeMs) : '-',
            Number.isFinite(this.#lastKeyframeBytes) === true ? this.#lastKeyframeBytes : '-',
          );
        }
      }
      // Pressure on this accepted write can only delay the next interval.
      diagnostics.backpressure = writable === false;
      diagnostics.lastAudioWriteAt = dateNow;
    }
  }

  #blankAudio() {
    let { blank, codec } = this.#transport.audio;
    if (Buffer.isBuffer(blank) === false) {
      return;
    }
    if (this.#fallbackAudio?.source !== blank || this.#fallbackAudio?.codec !== codec) {
      this.#fallbackAudio = { source: blank, codec, batch: RTPMuxer.normaliseAudio(blank, codec) };
    }
    return this.#fallbackAudio.batch;
  }

  #writeFallback(output, fallbackFrame, dateNow = undefined) {
    if (Array.isArray(fallbackFrame) !== true || typeof output !== 'object' || output === null) {
      return;
    }
    let muxer = output.muxer;
    let blank = output.includeAudio === true ? this.#blankAudio() : undefined;
    if (muxer.needsAudioConfig === true && blank !== undefined) {
      muxer.configureAudio(blank);
    }
    if (typeof dateNow !== 'number') {
      dateNow = Date.now();
    }

    if (muxer.blocked('video') !== true) {
      let writable = muxer.writeVideo(fallbackFrame, dateNow);
      this.#statsWrite(output, Streamer.MEDIA_TYPE.VIDEO, dateNow, writable);
    }
    if (blank !== undefined && muxer.hasAudio === true && muxer.blocked('audio') !== true) {
      let writable = muxer.writeAudio(muxer.silentAudio ?? blank, dateNow);
      this.#statsWrite(output, Streamer.MEDIA_TYPE.AUDIO, dateNow, writable);
    }
    muxer.tick(dateNow);
  }

  #processBufferedOutput(output, now) {
    let timeline = this.#timeline;
    let { muxer, audioGap, stats } = output;
    let recording = output.type === Streamer.STREAM_TYPE.RECORD;
    // A muted AAC camera may never send an ADTS header to complete RTSP setup.
    if (this.audioEnabled !== true && muxer.needsAudioConfig === true) {
      let source = this.#transport.audio;
      let format = this.#lastMediaTime.audioConfig ?? (source.sampleRate === undefined ? this.#blankAudio() : source);
      if (format !== undefined) {
        muxer.configureAudio(format);
      }
    }
    let sampleRate = muxer.silentAudio?.sampleRate ?? this.#transport.audio.sampleRate;
    let audioEnabled = output.includeAudio === true && muxer.hasAudio === true;
    let paused =
      audioEnabled === true &&
      (this.audioEnabled !== true || now - this.#lastMediaTime.audioReceivedAt > StreamTransport.AUDIO_INTERRUPTION_MS);
    let budget = performance.now() + 2;
    let processed = 0;

    // Expired readers rejoin bounded retention instead of pinning older media.
    let videoStart = timeline.start('video');
    let audioStart = timeline.start('audio');
    if (audioGap !== undefined && (output.videoCursor < videoStart || output.audioCursor < audioStart)) {
      // Abandon expired gaps but retain the end of samples already sent on this RTP clock.
      audioGap.start = undefined;
    }
    if (output.videoCursor < videoStart) {
      output.videoCursor = videoStart;
      output.seenKeyFrame = false;
      if (stats !== undefined) {
        stats.drops.bufferTrimmed++;
      }
    }

    output.audioCursor = Math.max(output.audioCursor, audioStart);
    let video = timeline.get('video', output.videoCursor);
    let audio = audioEnabled === true ? timeline.get('audio', output.audioCursor) : undefined;
    let anchor = Math.min(video?.time ?? Infinity, audio?.time ?? Infinity);
    if (Number.isFinite(anchor) !== true) {
      return 1000;
    }

    if (output.generation !== this.#generation) {
      muxer.setSourceEpoch(anchor, this.#generation);
      output.generation = this.#generation;
    }

    if (output.sourceBaseTime === undefined) {
      output.sourceBaseTime = Math.max(
        this.#lastMediaTime.video ?? anchor,
        audioEnabled === true ? (this.#lastMediaTime.audio ?? anchor) : anchor,
      );
      output.wallclockBaseTime = now + OUTPUT_PLAYOUT_DELAY_MS;
    }

    // Each turn has its own monotonic budget. Commit accepted frames directly;
    // network writes cannot be rolled back by copying cursor state afterward.
    while (video !== undefined || audio !== undefined) {
      // Prebuffer frames share a send-now deadline. Merge by delivery time,
      // preserving video decode order and excluding audio before its starting keyframe.
      let item = audio === undefined || (video !== undefined && video.time <= audio.time) ? video : audio;
      let { type, time, presentationTime } = item;
      let due = item.index < (output.prebufferEnd[type] ?? 0) ? now : output.wallclockBaseTime + time - output.sourceBaseTime;
      if (due > now || processed >= MAX_BUFFERED_ITEMS_PER_OUTPUT_PER_TICK || performance.now() >= budget) {
        return Math.max(1, Math.min(1000, due - now));
      }
      processed++;

      // Silence consumes the same write budget as real media. Leave the source
      // cursors alone so other receivers can still play delayed packets.
      let fill = audio === undefined ? paused : audioGap?.silenceEnd !== undefined;
      if (fill === true && audioGap.start !== undefined) {
        // Count samples from a fixed anchor. Adding fractional AAC durations
        // repeatedly to epoch milliseconds would eventually lose RTP ticks.
        let next = audioGap.start + (audioGap.samples * 1000) / sampleRate;
        let blank = muxer.silentAudio ?? this.#blankAudio();
        let samples = blank?.frames[0].samples;
        if (time - next > this.#bufferDuration) {
          audioGap.start = undefined;
        } else if (samples > 0 && Math.round(((time - next) * sampleRate) / 1000) >= samples && muxer.blocked('audio') !== true) {
          let writable = muxer.writeAudio(blank, next);
          audioGap.samples += samples;
          audioGap.silenceEnd = audioGap.start + (audioGap.samples * 1000) / sampleRate;
          this.#statsWrite(output, 'audio', now, writable);
          continue;
        }
      }

      if (muxer.blocked(type) === true) {
        return 1000; // PLAY/drain wakes this receiver.
      }

      // Consume the selected item once, including frames skipped before the keyframe.
      let writable = true;
      if (item === video) {
        output.videoCursor++;
        video = timeline.get('video', output.videoCursor);
        let starting = output.seenKeyFrame !== true;
        if (starting === true && item.keyFrame !== true) {
          if (stats !== undefined) {
            stats.drops.videoBeforeKeyframe++;
          }
          continue;
        }

        // RASL pictures before a CRA join point can reference the preceding GOP.
        if (starting === true) {
          output.joinTime = presentationTime;
        } else if (item.rasl === true && presentationTime < output.joinTime) {
          continue;
        }
        let bootstrap = undefined;
        if (starting === true || output.config !== item.config) {
          bootstrap = {
            vps: item.config?.vps,
            sps: item.hasSPS === true ? undefined : item.config?.sps,
            pps: item.hasPPS === true ? undefined : item.config?.pps,
          };
        }
        writable = muxer.writeVideo(item.nals, presentationTime, bootstrap);
        if (starting === true && recording === true) {
          output.recordingStartTime = presentationTime;
        }
        if (paused === true && audio === undefined && audioGap.start === undefined) {
          audioGap.start = Math.max(time, audioGap.silenceEnd ?? time);
          audioGap.samples = 0;
        }
        output.seenKeyFrame = true;
        output.config = item.config;
      } else {
        output.audioCursor++;
        audio = timeline.get('audio', output.audioCursor);
        if (recording === true && (output.seenKeyFrame !== true || presentationTime < output.recordingStartTime)) {
          if (stats !== undefined) {
            stats.drops.audioBeforeKeyframe++;
          }
          continue;
        }
        if (audioGap.silenceEnd !== undefined && Math.round(((presentationTime - audioGap.silenceEnd) * sampleRate) / 1000) < 0) {
          continue;
        }

        writable = muxer.writeAudio(item.data, presentationTime);
        // Opus has one variable-duration frame, ADTS batches have equal-sized blocks.
        let samples = item.data.frames[0].samples;
        audioGap.start = samples === undefined ? undefined : presentationTime;
        audioGap.samples = (samples ?? 0) * item.data.frames.length;
        audioGap.silenceEnd = undefined;
      }
      this.#statsWrite(output, type, now, writable);
    }

    return 1000;
  }

  #processOutput(now) {
    let next = 1000;
    let outputs = [...this.#outputs.values()].filter((output) => output.state === 'active');
    if (outputs.length === 0) {
      return Infinity;
    }
    let first = this.#rotation++ % outputs.length;
    let fallbackSent = false;
    for (let index = 0; index < outputs.length; index++) {
      let output = outputs[(first + index) % outputs.length];
      try {
        if (output.muxer.closed === true) {
          throw output.muxer.error ?? new Error('Media receiver closed');
        }
        let frame =
          this.online === false
            ? this.#cameraFrames.offline
            : this.videoEnabled === false
              ? this.#cameraFrames.off
              : this.migrating === true
                ? this.#cameraFrames.transfer
                : undefined;
        if (frame !== undefined) {
          if (now - this.#lastFallbackFrameTime >= STREAM_FRAME_INTERVAL) {
            this.#writeFallback(output, frame, now);
            fallbackSent = true;
          }
          next = Math.min(next, STREAM_FRAME_INTERVAL);
        } else if (this.#transport.ready === true) {
          next = Math.min(next, this.#processBufferedOutput(output, now));
        }
        output.muxer.tick(now);
      } catch (error) {
        // A failed consumer never stops another live view, recording or the source.
        this.#stopOutput(output.sessionID, output.type, output, error, 'media delivery failed').catch((failure) =>
          this.log?.error?.('Media cleanup failed: %s', String(failure)),
        );
      }
    }
    if (fallbackSent === true) {
      this.#lastFallbackFrameTime = now;
    }
    return next;
  }

  #outputStats(output, dateNow, results, error) {
    let stats = output.stats;
    let diagnostics = stats.diagnostics;

    // These counters belong to this output, including concurrent viewers and
    // recordings. Process outcomes are final because cleanup awaited pipe closure.
    this.log?.debug?.(
      'Media stream summary for device uuid "%s": session="%s" type="%s" %j',
      this.#transport?.uuid,
      output.sessionID,
      output.type,
      {
        source: this.#transport?.constructor.name,
        audioCodec: this.#transport?.audio?.codec,
        durationMs: dateNow - stats.startedAt,
        firstVideoMs: stats.firstVideoWriteAt === undefined ? undefined : stats.firstVideoWriteAt - stats.startedAt,
        firstAudioMs: stats.firstAudioWriteAt === undefined ? undefined : stats.firstAudioWriteAt - stats.startedAt,
        outcome: error?.name ?? 'stopped',
        ffmpeg: results.map((result) => ({ state: result.state, code: result.code, signal: result.signal, expected: result.expected })),
      },
    );
    // Source-clock gaps and encoded sample duration are distinct from delivery
    // pauses. Comparing both helps locate A/V drift without a full support dump.
    this.log?.debug?.('Media timing for device uuid "%s": session="%s" %j', this.#transport?.uuid, output.sessionID, {
      video: output.muxer.videoTiming,
      audio: output.muxer.audioTiming,
      maxVideoWriteGapMs: diagnostics.maxVideoWriteGapMs,
      maxAudioWriteGapMs: diagnostics.maxAudioWriteGapMs,
      audioWriteGapsOver100Ms: diagnostics.audioWriteGapsOver100Ms,
      audioWriteGapsOver250Ms: diagnostics.audioWriteGapsOver250Ms,
      audioWriteGapsOver500Ms: diagnostics.audioWriteGapsOver500Ms,
    });
    this.log?.debug?.('Media delivery for device uuid "%s": session="%s" %j', this.#transport?.uuid, output.sessionID, {
      sharedRetention: this.#timeline?.stats,
      writes: stats.writes,
      drops: stats.drops,
      videoBackpressureStops: diagnostics.videoBackpressureStops,
      maxQueuedBytes: diagnostics.maxQueuedBytes,
    });
    // These are shared source-session totals, not this viewer's counters. They
    // locate pauses before fan-out without collecting packet payloads or history.
    let source = this.#transport?.stats?.media;
    this.log?.debug?.('Media source for device uuid "%s": session="%s" %j', this.#transport?.uuid, output.sessionID, {
      videoFrames: source?.videoFrames,
      audioFrames: source?.audioFrames,
      maxVideoGapMs: source?.maxVideoGapMs,
      maxAudioGapMs: source?.maxAudioGapMs,
      largeAudioGaps: source?.largeAudioGaps,
      videoDrops: source?.videoDrops,
      keyframeRequests: source?.keyframeRequests,
    });
  }

  static #wake(delay = 0) {
    let due = Date.now() + delay;
    if (this.#streamers.size === 0 || due >= this.#due) {
      return;
    }
    clearTimeout(this.#timer);
    this.#due = due;
    this.#timer = setTimeout(
      () => {
        this.#timer = undefined;
        this.#due = Infinity;
        let next = Infinity;
        for (let streamer of this.#streamers.values()) {
          let now = Date.now();
          next = Math.min(next, now + streamer.#processOutput(now));
        }
        if (Number.isFinite(next) === true) {
          // Later cameras consume time too. Preserve the earliest absolute
          // deadline rather than starting its original delay after the whole pass.
          this.#wake(Math.max(0, next - Date.now()));
        }
      },
      Math.max(0, delay),
    );
  }

  static #removeStreamer(streamer) {
    this.#streamers.delete(streamer.#HomeKitDeviceUUID);
    if (this.#streamers.size === 0) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#due = Infinity;
    }
  }

  #syncSchedulerState() {
    if (this.isStreaming() === true) {
      Streamer.#streamers.set(this.#HomeKitDeviceUUID, this);
      Streamer.#wake();
    } else {
      Streamer.#removeStreamer(this);
    }
  }
}
