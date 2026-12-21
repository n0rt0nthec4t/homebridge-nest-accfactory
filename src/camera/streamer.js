// Streamer
// Part of homebridge-nest-accfactory
//
// Owns source acquisition, reconnection, shared media retention and per-output scheduling for live viewing and HKSV.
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
// Code version 2026.12.21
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
import { TIMERS, RESOURCE_FRAMES, RESOURCE_PATH, LOG_LEVELS, __dirname } from '../consts.js';

const MAX_RECONNECT_DELAY = 30000; // Retain demand during an outage without hammering the camera service.
const MAX_TALKBACK_PACKETS = 16;
const MAX_BUFFERED_ITEMS_PER_OUTPUT_PER_TICK = 20; // Prevent one output starving others
const MAX_STREAM_FPS = 30;
const STREAM_FRAME_INTERVAL = 1000 / MAX_STREAM_FPS;
const CAMERA_FRAME_CACHE = new Map(); // Read-only parsed fallback NALs shared across streamers.
const LIVE_BACKLOG_MS = 2000; // Rejoin a newer keyframe before a prolonged live backlog consumes retention.
const LIVE_CATCHUP_RATE = 4; // Compress overdue frame intervals without changing RTP presentation times
const OUTPUT_PLAYOUT_DELAY_MS = 300; // Fixed A/V headroom for bursty source delivery

const CAPTURE_MAX_AGE_MS = 2000;
const CAPTURE_MAX_BYTES = 8 * 1024 * 1024;

// Streamer object
export default class Streamer {
  static STREAM_TYPE = {
    LIVE: 'live',
    RECORD: 'record',
    BUFFER: 'buffer',
  };

  static MEDIA_TYPE = StreamTransport.MEDIA_TYPE;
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
  #source = new AbortController(); // Invalidate pending lookups and release an interrupted open before queued teardown.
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
  #lastKeyframe = undefined; // Logical index and arrival time only, never pin an evicted payload.
  #fallbackAudio = undefined; // Shared normalised silence, keyed by source buffer and codec
  #nextDelivery = Infinity; // Absolute deadline within the shared timer.
  #quality = undefined; // Redirects belong to one recovery sequence.
  #recovery = undefined; // One retry sequence per source, retired by readiness or a requested stop.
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

    // Read each bundled file at most once across cameras. A dual-codec peer
    // can choose on the first RTP callback, where filesystem work would stall media.
    let frames = new Map();
    let initialCodec = options.transport?.video?.codec ?? Streamer.CODEC_TYPE.H264;
    for (let codec of options.transport?.video?.codecPending === true ? StreamTransport.VIDEO_CODECS.keys() : [initialCodec]) {
      let Codec = StreamTransport.VIDEO_CODECS.get(codec);
      let resources = { codec };
      frames.set(codec, resources);
      if (Codec === undefined) {
        continue;
      }
      for (let [key, filename, label] of [
        ['offline', RESOURCE_FRAMES.CAMERA_OFFLINE, 'offline'],
        ['off', RESOURCE_FRAMES.CAMERA_OFF, 'video off'],
        ['transfer', RESOURCE_FRAMES.CAMERA_TRANSFER, 'transferring'],
      ]) {
        let file = path.resolve(__dirname, RESOURCE_PATH, path.parse(filename).name + '.' + codec);
        resources[key] = CAMERA_FRAME_CACHE.get(file);
        if (resources[key] !== undefined) {
          continue;
        }
        if (fs.existsSync(file) === false) {
          this.log?.warn?.('Failed to load %s video resource for "%s"', label, deviceData.description);
          continue;
        }
        try {
          resources[key] = Codec.getNALUnits(fs.readFileSync(file)).map((nal) => nal.data);
          CAMERA_FRAME_CACHE.set(file, resources[key]);
        } catch {
          this.log?.warn?.('Failed to read %s video resource for "%s"', label, deviceData.description);
        }
      }
    }
    this.#cameraFrames = frames.get(initialCodec);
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
        // A peer can select its codec after several receivers have opened.
        videoCodec: (codec) => {
          // A queued close can still be waiting for signalling to finish.
          if (this.#sourceAvailable === false) {
            return;
          }
          this.#cameraFrames = frames.get(codec);
          this.#configureVideo(codec);
        },

        // Incoming media from transport.
        media: (media) => this.#retainMedia(media),

        // Transport state changes (connecting, ready, reconnecting, etc).
        state: (state) => {
          if (
            state === StreamTransport.STATE.CONNECTING ||
            state === StreamTransport.STATE.RECONNECTING ||
            state === StreamTransport.STATE.CLOSED
          ) {
            this.#resetSourceState();
          }
          if (state === StreamTransport.STATE.READY) {
            this.#cancelRecovery();
            this.#wake();
          }
          if (
            state === StreamTransport.STATE.RECONNECTING &&
            this.#sourceAvailable === true &&
            this.isStreaming() === true
          ) {
            options.onReconnecting?.(this);
          }
        },

        // The transport has finished retiring its failed session.
        reconnect: (host) => this.#scheduleReconnect(host),

        // Whether there are active outputs consuming media.
        active: () => this.hasActiveStreams(),
      };
    }
  }

  #configureVideo(codec) {
    for (let output of this.#outputs.values()) {
      if (output.muxer?.configureVideo(codec) === false) {
        // Stop the exact owner before a frame of the new codec can reach its
        // receiver. HAP can request a fresh tier with a new MP4 initialisation.
        this.#stopOutput(output.sessionID, output.type, output, new Error('Video codec changed'), 'video codec changed').catch((error) =>
          this.log?.error?.('Media cleanup failed: %s', String(error)),
        );
      }
    }
  }

  async onUpdate(deviceData) {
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

    // A camera can go offline while receivers are still waiting for SDP.
    if (this.#outputs.size > 0 && this.#sourceAvailable === false) {
      this.#configureVideo(this.#cameraFrames.codec);
      this.#wake();
    }

    let access = deviceData.apiAccess ?? this.#apiAccess;
    let transportOptions = {
      uuid: access?.resourceId ?? deviceData.nest_google_device_uuid,
      host: deviceData.nexustalk_host,
      apiAccess: access,
      fieldTest: access?.fieldTest === true,
    };

    // Close under the old account/endpoint before installing replacement credentials.
    if (
      (deviceData.nest_google_device_uuid !== undefined && this.nest_google_device_uuid !== deviceData.nest_google_device_uuid) ||
      this.#apiAccess?.accountUUID !== transportOptions.apiAccess?.accountUUID ||
      this.#apiAccess?.fieldTest !== transportOptions.apiAccess?.fieldTest
    ) {
      await this.#doClose();
    }
    this.#apiAccess = transportOptions.apiAccess;

    if (deviceData.nest_google_device_uuid !== undefined) {
      this.nest_google_device_uuid = deviceData.nest_google_device_uuid;
    }

    await this.#transport?.update?.(transportOptions);
    if (this.hasActiveStreams() === false) {
      return;
    }

    // Keep outputs for fallback video while offline. Recovery must also work when
    // the first offer after an online update arrives before the camera is ready.
    if (this.#wantsSource() === false) {
      await this.#doClose();
    } else if (this.#transport?.closed === true && this.#recovery?.timer === undefined) {
      // An asynchronous authentication failure can close a retry before READY.
      // A fresh device update may resume it without bypassing scheduled backoff.
      this.#recovery ??= { delay: 0 };
      await this.#doConnect({}, this.#recovery);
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
      this.#timeline ??= new MediaTimeline();
      this.#bufferEnabled = true;
      this.log?.debug?.('Started buffering from device uuid "%s"', this.#transport?.uuid);
      await this.#doConnect(options ?? {}, this.#recovery);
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
        await this.#doClose();
      }
      return;
    }

    switch (type) {
      case Streamer.MESSAGE_TYPE.START_LIVE:
        return this.#createOutput(sessionID, Streamer.STREAM_TYPE.LIVE, options);
      case Streamer.MESSAGE_TYPE.START_RECORD:
        return this.#createOutput(sessionID, Streamer.STREAM_TYPE.RECORD, options);
      case Streamer.MESSAGE_TYPE.STOP_LIVE:
        return this.#stopOutput(sessionID, Streamer.STREAM_TYPE.LIVE);
      case Streamer.MESSAGE_TYPE.STOP_RECORD:
        return this.#stopOutput(sessionID, Streamer.STREAM_TYPE.RECORD);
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
    let closingOutputs = outputs.map((output) => this.#retireOutput(output));

    this.#resetRetainedState();
    Streamer.#removeStreamer(this);

    // Queue transport teardown before awaiting muxer closure, so replacement
    // source acquisition cannot overtake shutdown of the previous owner.
    let closingSource = this.#doClose(true);
    await Promise.all([...closingOutputs, closingSource]);
  }

  #retainMedia(media) {
    // StreamTransport has validated and normalised this complete frame. This
    // private consumer only owns retention and per-output playout protection.
    if (this.hasActiveStreams() !== true) {
      return;
    }

    let { type: mediaType, codec, keyFrame, data } = media;

    if (mediaType === Streamer.MEDIA_TYPE.VIDEO) {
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
      if (keyFrame === true) {
        this.#lastKeyframe = { index: retained, receivedAt: Date.now() };
      }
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
    // Drain wakes the receiver directly. Do not poll a blocked
    // camera for each incoming packet while retention continues to advance.
    for (let output of this.#outputs.values()) {
      if (output.state === 'active' && output.muxer.waitingForDrain === false) {
        this.#wake();
        break;
      }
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
      processes: [],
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
    this.#timeline ??= new MediaTimeline();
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
    let videoCodec = this.#cameraFrames.codec;
    if (this.#sourceAvailable === true) {
      videoCodec = this.#transport?.video.codecPending === true ? 'pending' : this.codecs.video;
    }
    // FFmpeg may finish probing on audio alone. Give it a nominal rate without changing the video timestamps.
    let fps = this.#sourceAvailable === true ? this.#transport?.video.fps : undefined;
    muxer = new RTPMuxer({
      includeAudio,
      videoCodec,
      videoFrameRate: Number.isFinite(fps) === true && fps >= 1 ? Math.min(MAX_STREAM_FPS, Math.round(fps)) : MAX_STREAM_FPS,
      audio: this.#transport?.audio,
      audioDiagnostics: this.ffmpegDebug === true,
      onReady: () => this.#wake(),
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
      Date.now() - this.#lastKeyframe?.receivedAt <= options.startupBufferMs
    ) {
      // The timeline rejects expired indexes even if the keyframe arrived recently.
      let item = timeline.get('video', this.#lastKeyframe.index);
      if (item !== undefined && item.time >= this.#lastMediaTime.video - options.startupBufferMs) {
        videoCursor = item.index;
        audioCursor = timeline.seek('audio', item.presentationTime);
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

      audioGap: includeAudio === true ? { start: undefined, samples: 0, sentUntil: undefined } : undefined,

      // Each consumer follows bounded track indexes. Eviction never waits for a slow receiver.
      videoCursor: videoCursor,
      audioCursor: type === Streamer.STREAM_TYPE.RECORD ? timeline.seek('audio', audioStartTime) : audioCursor,
      prebufferEnd: type === Streamer.STREAM_TYPE.RECORD ? { video: timeline.end('video'), audio: timeline.end('audio') } : {},
      generation: undefined,

      // Codec / decoder state tracking.
      config: undefined, // Decoder configuration last delivered to this receiver
      joinTime: undefined, // First delivered keyframe PTS gates recording audio and HEVC leading pictures.
      nextVideoAt: undefined, // Earliest send time while draining overdue live pictures.
      playoutOffset: undefined, // Wall-clock deadline minus source delivery time.

      // Debug instrumentation is not allocated for normal streaming.
      stats:
        this.ffmpegDebug === true
          ? {
              startedAt: startTime,
              video: { maxGapMs: 0 },
              audio: { maxGapMs: 0 },
              backpressureStops: 0,
              skippedFrames: 0,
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
    Streamer.#streamers.set(this.#HomeKitDeviceUUID, this);
    this.#wake();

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
        if (this.#outputs.get(sessionID) !== output || output.processes.length > 0) {
          throw new Error('Media output is closed or already started');
        }

        let settings = { ...requirements, id: sessionID, input: muxer.input, ports: muxer.ports, talkback };
        if (type === Streamer.STREAM_TYPE.RECORD) {
          // Pre-roll may start before a change in the camera's current resolution.
          let source = timeline.get('video', output.videoCursor)?.config ?? this.#transport?.video;
          settings.sourceVideo = { width: source?.width, height: source?.height };
          output.processes = [manager.startRecording(settings)];
          output.fragments = () => manager.fragments(output.processes[0], output.signal);
        } else if (requirements.tier !== undefined) {
          output.processes = [manager.startTier(settings)];
        } else {
          output.processes = manager.startLive(settings);
        }

        for (let [index, handle] of output.processes.entries()) {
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
    let closingSource = undefined;
    if (wasActive === false && this.#outputs.size === 0 && this.#bufferEnabled !== true) {
      // Queue this before awaiting socket closure so a replacement's source open
      // cannot be overtaken by the old owner's delayed cleanup.
      closingSource = this.#doClose();
    }
    if (this.isStreaming() === false) {
      Streamer.#removeStreamer(this);
    }
    output.closing = this.#retireOutput(output, error, cause).then(async (results) => {
      await closingSource;
      if (wasActive === true && output.stats !== undefined) {
        this.#outputStats(output, Date.now(), results.slice(1), error);
      }
      if (this.#outputs.size === 0 && this.#bufferEnabled !== true) {
        // A replacement may have taken ownership during asynchronous closure.
        this.#resetRetainedState();
        if (closingSource === undefined) {
          await this.#doClose();
        }
      }
    });
    return await output.closing;
  }

  get #talkbackEnabled() {
    return this.audioEnabled === true && this.#sourceAvailable === true;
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

  isStreaming(type = undefined) {
    for (let output of this.#outputs.values()) {
      if (output.state === 'active' && (type === undefined || output.type === type)) {
        return true;
      }
    }
    return false;
  }

  isRecording() {
    return this.isStreaming(Streamer.STREAM_TYPE.RECORD);
  }

  isLiveStreaming() {
    return this.isStreaming(Streamer.STREAM_TYPE.LIVE);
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
      this.#wantsSource() === true &&
      this.#transport?.ready === true &&
      this.#waitingForKeyframe === false &&
      Number.isFinite(receivedAt) === true &&
      performance.now() - receivedAt <= CAPTURE_MAX_AGE_MS;

    let Codec = StreamTransport.VIDEO_CODECS.get(latest?.codec);
    if (isCurrent() !== true || Codec === undefined) {
      return;
    }

    let prefix = Codec.NALUS.START_CODE;
    let start = this.#lastKeyframe?.index;
    let first = timeline.get('video', start);
    let bytes = 0;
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
        continue;
      }
      bytes += item.bytes + item.nals.length * prefix.length;
      if (bytes > CAPTURE_MAX_BYTES) {
        return;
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
    // Keep sequencing after failure while returning the original rejection to the caller.
    let run = this.#lifecycleQueue.then(task);
    this.#lifecycleQueue = run.catch((error) => {
      this?.log?.debug?.(
        'Streamer lifecycle queue task failed for device uuid "%s": %s',
        this.#transport?.uuid,
        error?.message || String(error),
      );
    });

    return run;
  }

  get #sourceAvailable() {
    return this.online === true && this.videoEnabled === true && this.migrating === false;
  }

  #wantsSource() {
    return this.#sourceAvailable === true && this.hasActiveStreams() === true;
  }

  #cancelRecovery() {
    clearTimeout(this.#recovery?.timer);
    this.#recovery = undefined;
  }

  #scheduleReconnect(host = undefined) {
    if (this.#wantsSource() === false) {
      return;
    }

    // A redirect can supersede a pending retry. Never carry output callbacks or signals into a replacement.
    let recovery = (this.#recovery ??= { delay: 0 });
    if (host !== undefined) {
      recovery.host = host;
    }
    if (recovery.timer !== undefined) {
      return;
    }

    let delay = recovery.delay;
    recovery.delay = Math.min(MAX_RECONNECT_DELAY, delay === 0 ? 1000 : delay * 2);
    recovery.timer = setTimeout(() => {
      recovery.timer = undefined;
      this.#doConnect({}, recovery);
    }, delay);
  }

  async #doConnect(options = {}, recovery = undefined) {
    let { signal } = this.#source;
    let source = this.nest_google_device_uuid;
    let access = this.#apiAccess;
    let resolveIds = typeof this.#resolveCameraIds === 'function' && typeof access?.oauth2 === 'string';
    let needsConnection = () =>
      signal.aborted === false &&
      recovery === this.#recovery &&
      this.#wantsSource() === true &&
      (this.#transport?.closed === true || (recovery !== undefined && this.#transport?.reconnecting === true));

    try {
      // Device GETs must run outside the queue. An earlier device update can
      // itself need this queue before the lookup can complete.
      let cameraIds = undefined;
      if (resolveIds === true) {
        await this.#lifecycleQueue;
        if (needsConnection() === false) {
          return;
        }
        cameraIds = await this.#resolveCameraIds(source);
      }

      await this.#queueLifecycle(async () => {
        if (needsConnection() === false) {
          return;
        }
        if (resolveIds === true) {
          // A lookup started during account replacement can still hold the old credentials.
          if (
            source !== this.nest_google_device_uuid ||
            access.oauth2 !== this.#apiAccess?.oauth2 ||
            access.accountUUID !== this.#apiAccess?.accountUUID ||
            access.fieldTest !== this.#apiAccess?.fieldTest
          ) {
            if (recovery !== undefined) {
              this.#scheduleReconnect();
            }
            return;
          }
          if (cameraIds === undefined) {
            throw new Error('Camera identity unavailable');
          }
          await this.#transport.update({ cameraIds });
          if (needsConnection() === false) {
            return;
          }
        }

        if (typeof options.quality === 'string') {
          this.#quality = options.quality;
        }
        let connection = this.#quality === undefined ? {} : { quality: this.#quality };
        let host = recovery?.host ?? options.host;
        if (typeof host === 'string' && host !== '') {
          connection.host = host;
        }
        let opened = await this.#transport.open(connection, signal);
        if (signal.aborted === false && this.#wantsSource() === true && (opened === false || this.#transport.closed === true)) {
          throw new Error('Camera source connection failed');
        }
      });
    } catch (error) {
      if (signal.aborted === true || recovery !== this.#recovery) {
        return;
      }
      // Surface initial failures to callers while retained demand keeps retrying.
      if (recovery !== undefined || this.#bufferEnabled === true) {
        this.#scheduleReconnect();
      }
      if (recovery === undefined) {
        throw error;
      }
    }
  }

  async #doClose(shutdown = false) {
    // Retire pending ID resolution immediately, before queued transport teardown runs.
    this.#source.abort();
    this.#source = new AbortController();
    this.#cancelRecovery();
    return await this.#queueLifecycle(async () => {
      this.#resetSourceState();

      await this.#transport?.close?.();
      if (shutdown === true) {
        await this.#transport?.shutdown?.();
      }
    });
  }

  #retireOutput(output, error, cause) {
    output.state = 'closing';
    output.signal?.removeEventListener('abort', output.abort);
    output.speaker?.close();
    output.talkback?.removeAllListeners();
    output.talkback?.end();
    for (let process of output.processes) {
      process.stop('SIGKILL');
    }
    // Notify only after detaching the owner. A controller exception must
    // never prevent the remaining receivers or source from closing.
    Promise.resolve()
      .then(() => output.callback?.(error, cause))
      .catch(() => this.log?.error?.('Camera output close notification failed for session "%s"', output.sessionID));
    output.closing = Promise.all([output.muxer?.close(), ...output.processes.map((process) => process.finished)]);
    return output.closing;
  }

  #resetRetainedState() {
    this.#bufferEnabled = false;
    this.#timeline = undefined;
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
    this.#lastKeyframe = undefined;

    // A transport reconnect means a new encoded media session.
    // Existing HomeKit outputs may still be open, but their decoder state must
    // be reset so the next real video keyframe can be bootstrapped again.
    for (let output of this.#outputs.values()) {
      if (output.state !== 'active') {
        continue;
      }
      output.joinTime = undefined;
      if (output.audioGap !== undefined) {
        output.audioGap.start = undefined;
        output.audioGap.samples = 0;
        output.audioGap.sentUntil = undefined;
      }
      output.nextVideoAt = undefined;
      output.playoutOffset = undefined;
      output.prebufferEnd = {};

      // Move active outputs to the current live edge.
      // This avoids replaying stale pre-offline media after fallback frames.
      output.videoCursor = this.#timeline?.end('video') ?? 0;
      output.audioCursor = this.#timeline?.end('audio') ?? 0;
    }
  }

  #statsWrite(output, type, now, writable) {
    let stats = output.stats;
    if (stats === undefined) {
      return;
    }

    let track = stats[type];
    let gapMs = now - (track.lastWriteAt ?? now);
    track.firstMs ??= now - stats.startedAt;
    track.lastWriteAt = now;
    track.maxGapMs = Math.max(track.maxGapMs, gapMs);
    if (writable === false) {
      stats.backpressureStops++;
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

  #writeFallback(output, fallbackFrame, dateNow) {
    let muxer = output.muxer;
    let blank = output.audioGap !== undefined ? this.#blankAudio() : undefined;
    if (muxer.needsAudioConfig === true && blank !== undefined) {
      muxer.configureAudio(blank);
    }

    if (muxer.blocked('video') !== true) {
      let writable = muxer.writeVideo(fallbackFrame, dateNow);
      this.#statsWrite(output, Streamer.MEDIA_TYPE.VIDEO, dateNow, writable);
    }
    if (blank !== undefined && muxer.hasAudio === true && muxer.blocked('audio') !== true) {
      let writable = muxer.writeAudio(muxer.silentAudio ?? blank, dateNow);
      this.#statsWrite(output, Streamer.MEDIA_TYPE.AUDIO, dateNow, writable);
    }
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
    let audioEnabled = output.audioGap !== undefined && muxer.hasAudio === true;
    let paused =
      audioEnabled === true &&
      (this.audioEnabled !== true || now - this.#lastMediaTime.audioReceivedAt > StreamTransport.AUDIO_INTERRUPTION_MS);
    let budget = performance.now() + 2;
    let processed = 0;

    // Recording reads the earliest remaining prebuffer. A live receiver that
    // missed both tracks can instead rejoin the latest decodable picture.
    let videoStart = timeline.start('video');
    let audioStart = timeline.start('audio');
    let video = timeline.get('video', output.videoCursor);
    let expired = output.videoCursor < videoStart;
    let overdue = output.playoutOffset === undefined ? -Infinity : now - output.playoutOffset - LIVE_BACKLOG_MS;
    let backlog =
      video?.time < overdue &&
      (audioEnabled === false || this.audioEnabled === false ||
        (timeline.get('audio', output.audioCursor)?.time ?? this.#lastMediaTime.audio ?? -Infinity) < overdue);
    if (recording === false && (expired === true || backlog === true) && muxer.blocked('video') === false) {
      let keyframe = timeline.get('video', this.#lastKeyframe?.index);
      if (keyframe !== undefined && keyframe.index > output.videoCursor) {
        videoStart = keyframe.index;
        if (audioEnabled === true) {
          audioStart = timeline.seek('audio', keyframe.presentationTime);
          audioGap.sentUntil = Math.max(audioGap.sentUntil ?? -Infinity, keyframe.presentationTime);
        }
      }
    }
    if (audioGap !== undefined && (output.videoCursor < videoStart || output.audioCursor < audioStart)) {
      audioGap.start = undefined;
    }
    if (output.videoCursor < videoStart) {
      let next = timeline.get('video', videoStart);
      if (stats !== undefined) {
        let skippedFrames = videoStart - output.videoCursor;
        stats.skippedFrames += skippedFrames;
        if (recording === false) {
          this.log?.debug?.('Live video skip for uuid "%s": session="%s" %j', this.#transport.uuid, output.sessionID, {
            reason: expired === true ? 'retention' : 'catch-up',
            skippedFrames,
            skippedMs: video === undefined || next === undefined ? undefined : Math.round(next.time - video.time),
          });
        }
      }
      output.videoCursor = videoStart;
      video = next;
      output.joinTime = undefined;
      output.nextVideoAt = undefined;
    }
    output.audioCursor = Math.max(output.audioCursor, audioStart);
    let audio = audioEnabled === true ? timeline.get('audio', output.audioCursor) : undefined;
    let anchor = Math.min(video?.time ?? Infinity, audio?.time ?? Infinity);
    if (Number.isFinite(anchor) !== true) {
      return 1000;
    }

    if (output.playoutOffset === undefined) {
      let edge = Math.max(
        this.#lastMediaTime.video ?? anchor,
        audioEnabled === true ? (this.#lastMediaTime.audio ?? anchor) : anchor,
      );
      output.playoutOffset = now + OUTPUT_PLAYOUT_DELAY_MS - edge;
    }

    // Each turn has its own monotonic budget. Commit accepted frames directly;
    // network writes cannot be rolled back by copying cursor state afterward.
    while (video !== undefined || audio !== undefined) {
      // Prebuffer frames share a send-now deadline. Merge by delivery time,
      // preserving video decode order and excluding audio before its starting keyframe.
      // Pace a shared backlog in timestamp order. If audio was already
      // playing through a video-only pause, keep it on its existing deadline.
      let item = audio === undefined || (video !== undefined && video.time <= audio.time) ? video : audio;
      if (item === video && output.nextVideoAt > now) {
        if (audio === undefined || (audioGap.start ?? -Infinity) <= video.time + OUTPUT_PLAYOUT_DELAY_MS) {
          return Math.max(1, output.nextVideoAt - now);
        }
        if (audio.time + output.playoutOffset > now) {
          return Math.max(1, Math.min(output.nextVideoAt, audio.time + output.playoutOffset) - now);
        }
        item = audio;
      }
      let { type, time, presentationTime } = item;
      let due = item.index < (output.prebufferEnd[type] ?? 0) ? now : time + output.playoutOffset;
      if (due > now || processed >= MAX_BUFFERED_ITEMS_PER_OUTPUT_PER_TICK || performance.now() >= budget) {
        return Math.max(1, Math.min(1000, due - now));
      }
      processed++;

      // Silence consumes the same write budget as real media. Leave the source
      // cursors alone so other receivers can still play delayed packets.
      let fill = audio === undefined ? paused : audioGap?.sentUntil !== undefined;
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
          audioGap.sentUntil = audioGap.start + (audioGap.samples * 1000) / sampleRate;
          this.#statsWrite(output, 'audio', now, writable);
          continue;
        }
      }

      if (muxer.blocked(type) === true) {
        return 1000; // PLAY/drain wakes this receiver.
      }

      // Defer the shared clock until the first deliverable item. The other
      // track can arrive with an earlier timestamp during headroom or backpressure.
      if (output.generation !== this.#generation && (item === video ? item.keyFrame === true : recording === false)) {
        let audioEnd = muxer.setSourceEpoch(time, this.#generation);
        if (audioGap !== undefined) {
          audioGap.sentUntil = audioEnd;
        }
        output.generation = this.#generation;
      }

      // Consume the selected item once, including frames skipped before the keyframe.
      let writable = true;
      if (item === video) {
        output.videoCursor++;
        video = timeline.get('video', output.videoCursor);
        let starting = output.joinTime === undefined;
        if (starting === true && item.keyFrame !== true) {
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
        // Let a new decoder bootstrap immediately. Pace subsequent overdue
        // pictures, capping the wait so a source pause is not replayed.
        if (recording === false && starting === false && video !== undefined && video.time + output.playoutOffset <= now) {
          output.nextVideoAt = now + Math.min(STREAM_FRAME_INTERVAL, (video.time - time) / LIVE_CATCHUP_RATE);
        }
        if (paused === true && audio === undefined && audioGap.start === undefined) {
          audioGap.start = Math.max(time, audioGap.sentUntil ?? time);
          audioGap.samples = 0;
        }
        output.config = item.config;
      } else {
        output.audioCursor++;
        audio = timeline.get('audio', output.audioCursor);
        if (recording === true && (output.joinTime === undefined || presentationTime < output.joinTime)) {
          continue;
        }
        // The previous source or generated silence may already cover the
        // start of this batch. Keep whole AAC units without changing shared data.
        let batch = item.data;
        let samples = batch.frames[0].samples;
        if (audioGap.sentUntil !== undefined) {
          let overlap = Math.round(((audioGap.sentUntil - presentationTime) * sampleRate) / 1000);
          if (overlap > 0) {
            let skip = samples === undefined ? batch.frames.length : Math.ceil(overlap / samples);
            if (skip >= batch.frames.length) {
              continue;
            }
            batch = { ...batch, frames: batch.frames.slice(skip) };
            presentationTime += (skip * samples * 1000) / sampleRate;
          }
        }

        writable = muxer.writeAudio(batch, presentationTime);
        audioGap.start = samples === undefined ? undefined : presentationTime;
        audioGap.samples = (samples ?? 0) * batch.frames.length;
        audioGap.sentUntil = undefined;
      }
      this.#statsWrite(output, type, now, writable);
    }

    return 1000;
  }

  #processOutput(now) {
    let next = 1000;
    let outputs = [];
    for (let output of this.#outputs.values()) {
      if (output.state === 'active') {
        outputs.push(output);
      }
    }
    if (outputs.length === 0) {
      return Infinity;
    }
    let first = this.#rotation++ % outputs.length;
    let frame = this.online === false
      ? this.#cameraFrames.offline
      : this.videoEnabled === false
        ? this.#cameraFrames.off
        : this.migrating === true
          ? this.#cameraFrames.transfer
          : undefined;
    let fallbackDue = this.#lastFallbackFrameTime + STREAM_FRAME_INTERVAL;
    if (frame !== undefined) {
      if (now >= fallbackDue) {
        this.#lastFallbackFrameTime = now;
      }
      next = Math.ceil(this.#lastFallbackFrameTime + STREAM_FRAME_INTERVAL - now);
    }
    for (let index = 0; index < outputs.length; index++) {
      let output = outputs[(first + index) % outputs.length];
      try {
        if (output.muxer.closed === true) {
          throw output.muxer.error ?? new Error('Media receiver closed');
        }
        if (frame !== undefined) {
          if (now >= fallbackDue) {
            this.#writeFallback(output, frame, now);
          }
        } else if (this.#transport.ready === true && output.muxer.waitingForDrain === false) {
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
    return next;
  }

  #outputStats(output, dateNow, results, error) {
    let stats = output.stats;
    let { video, audio } = stats;
    let timing = output.muxer.audioTiming;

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
        firstVideoMs: video.firstMs,
        firstAudioMs: audio.firstMs,
        videoFrames: output.muxer.videoTiming.units,
        audioFrames: timing.units,
        maxVideoWriteGapMs: video.maxGapMs,
        maxAudioWriteGapMs: audio.maxGapMs,
        maxAudioGapMs: timing.maxGapMs,
        skippedVideoFrames: stats.skippedFrames,
        backpressureStops: stats.backpressureStops,
        retainedItems: this.#timeline?.size,
        outcome: error?.name ?? 'stopped',
        ffmpeg: results.map((result) => ({ state: result.state, code: result.code, signal: result.signal, expected: result.expected })),
      },
    );
  }

  #wake() {
    if (Streamer.#streamers.get(this.#HomeKitDeviceUUID) === this) {
      this.#nextDelivery = Date.now();
      Streamer.#schedule(this.#nextDelivery);
    }
  }

  static #schedule(due) {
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
          if (streamer.#nextDelivery <= now) {
            // A synchronous receiver callback can request another turn during delivery.
            streamer.#nextDelivery = Infinity;
            let deadline = now + streamer.#processOutput(now);
            streamer.#nextDelivery = Math.min(streamer.#nextDelivery, deadline);
          }
          next = Math.min(next, streamer.#nextDelivery);
        }
        this.#schedule(next);
      },
      Math.max(0, due - Date.now()),
    );
  }

  static #removeStreamer(streamer) {
    if (this.#streamers.get(streamer.#HomeKitDeviceUUID) !== streamer) {
      return;
    }
    this.#streamers.delete(streamer.#HomeKitDeviceUUID);
    if (this.#streamers.size === 0) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#due = Infinity;
    }
  }
}
