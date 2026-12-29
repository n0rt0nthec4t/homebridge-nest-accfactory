// Streamer
// Part of homebridge-nest-accfactory
//
// Manages one WebRTC source per camera, reconnecting while demand remains.
// Standard HomeKit uses one output per live session or recording. Modern
// HomeKit shares one output per active quality tier across viewers.
// Each output has its own cursors, decoder state and MediaMuxer feeding
// FFmpeg through a NUT pipe.
//
// Bounded MediaTimeline tracks retain source timestamps independently of delivery
// deadlines. Live outputs can start at a recent keyframe. Recordings drain their captured
// startup range in A/V order. Video starts or recovers at a keyframe with matching parameter sets;
// lagging outputs cannot retain expired media. Source generations reset retained state.
//
// Media arrival, pipe attachment and drain events wake bounded per-output delivery.
// Accepted writes advance cursors even if the receiver then blocks.
// STOP, abort and shutdown retire the exact output; late completion cannot close a
// replacement. Source demand includes prebuffering as well as preparing/active outputs.
//
// Code version 2026.12.30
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
import WebRTC from './webrtc.js';
import MediaMuxer from './mediamuxer.js';

// Define constants
import { TIMERS, RESOURCE_FRAMES, RESOURCE_PATH, LOG_LEVELS, __dirname } from '../consts.js';

const MAX_RECONNECT_DELAY = 30000; // Retain demand during an outage without hammering the camera service.
const RECOVERY_STABLE_MS = 15000;
const RECOVERY_VIDEO_GAP_MS = 2000; // Match the two-second HomeKit picture gap warning.
const MAX_TALKBACK_PACKETS = 16;
const MAX_BUFFERED_ITEMS_PER_OUTPUT_PER_TICK = 20; // Prevent one output starving others
const MAX_STREAM_FPS = 30;
const STREAM_FRAME_INTERVAL = 1000 / MAX_STREAM_FPS;
const CAMERA_FRAME_CACHE = new Map(); // Read-only parsed fallback NALs shared across streamers.
const LIVE_BACKLOG_MS = 2000; // Rejoin a newer keyframe before a prolonged live backlog consumes retention.
const LIVE_CATCHUP_RATE = 4; // Compress overdue frame intervals without changing presentation times
const OUTPUT_PLAYOUT_DELAY_MS = 300; // Direct RTP and recording playout delay
const LIVE_CLOCK_WINDOW_MS = 1000; // Require sustained movement beyond normal arrival jitter.
const LIVE_CLOCK_SLEW = 0.05; // Move deadlines by at most 50 ms per second of steady arrivals.
const LIVE_MIN_DELAY_MS = 200; // Accommodate batched Opus even on steady video.
const OPUS_SILENCE = { data: Buffer.of(248, 255, 254), samples: 960 }; // 20 ms at 48 kHz

const CAPTURE_MAX_AGE_MS = 2000;
const CAPTURE_MAX_BYTES = 8 * 1024 * 1024;

// Streamer object
export default class Streamer {
  static STREAM_TYPE = {
    LIVE: 'live',
    RECORD: 'record',
    BUFFER: 'buffer',
  };

  static CODEC_TYPE = WebRTC.CODEC_TYPE;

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

  ffmpegDebug = false; // Enable bounded media diagnostics and per-output close summaries
  log = undefined; // Logging function object
  videoEnabled = undefined; // Video stream on camera enabled or not
  audioEnabled = undefined; // Audio from camera enabled or not
  online = undefined; // Camera online or not
  nest_google_device_uuid = undefined; // Account/source routing identity used to detect source replacement

  // Source ownership and lifecycle
  #speaker = undefined; // Only the active talker owns playback and the WebRTC end marker.
  #resolveCameraIds = undefined; // Account-scoped GET callback, never persisted in device data.
  #apiAccess = undefined;
  #opening = undefined; // One acquisition shared by overlapping live, recording and buffering starts.
  #deviceUUID = undefined;
  #webrtc = undefined; // One Google session shared by all receivers
  #bufferDuration = 0; // Duration of media to keep in the shared buffer by monotonic arrival time
  #bufferEnabled = false; // Retained buffering policy flag owned by Streamer
  #timeline = undefined; // Shared media timeline used by buffering, live and recording outputs
  // One monotonic alarm across cameras. The nearest deadline is last.
  static #pending = [];
  static #timer = undefined;
  #outputs = new Map(); // Preparing and active outputs; exact records own setup and playback
  #waiting = { video: new Set(), audio: new Set() }; // Readers at the live edge of each track
  #cameraFrames = {}; // Encoded resource frames for offline and video off
  // One source epoch. Resetting it invalidates outstanding snapshots and every reader's playout clock.
  #media = { generation: 0 };
  #recovery = undefined; // One retry sequence per source, retired by sustained video or a requested stop.
  #sourceIdle = Promise.resolve(); // Only peer operations block the next open or close.

  get videoCodec() {
    return this.#webrtc.video.codec;
  }

  constructor(uuid, deviceData, options = {}) {
    if (Object.values(LOG_LEVELS).every((fn) => typeof options?.log?.[fn] === 'function') === true) {
      this.log = options.log;
    }

    this.#deviceUUID = uuid;
    this.#resolveCameraIds = options.resolveCameraIds;
    this.#apiAccess = deviceData?.apiAccess;

    this.online = deviceData?.online === true;
    this.videoEnabled = deviceData?.streaming_enabled === true;
    this.audioEnabled = deviceData?.audio_enabled === true;
    this.nest_google_device_uuid = deviceData?.nest_google_device_uuid;

    this.ffmpegDebug = options.ffmpegDebug === true;
    this.#webrtc = options.webrtc ?? new WebRTC({
      log: options.log,
      description: deviceData.description,
      ffmpegDebug: this.ffmpegDebug,
      uuid: this.nest_google_device_uuid,
      apiAccess: this.#apiAccess,
      allowHEVC: options.allowHEVC,
    });

    // Read each bundled file at most once across cameras. A dual-codec peer
    // can choose on the first RTP callback, where filesystem work would stall media.
    let frames = new Map();
    let initialCodec = this.#webrtc.video.codec;
    for (let codec of this.#webrtc.video.codecPending === true ? WebRTC.VIDEO_CODECS.keys() : [initialCodec]) {
      let Codec = WebRTC.VIDEO_CODECS.get(codec);
      let resources = { codec };
      frames.set(codec, resources);
      if (Codec === undefined) {
        continue;
      }
      for (let [key, filename, label] of [
        ['offline', RESOURCE_FRAMES.CAMERA_OFFLINE, 'offline'],
        ['off', RESOURCE_FRAMES.CAMERA_OFF, 'video off'],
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

    // Setup retained media buffer duration.
    // Clamp to sane bounds to avoid invalid or excessive retention sizes.
    this.#bufferDuration =
      Number.isInteger(options?.bufferDuration) === true && options.bufferDuration > 0
        ? Math.min(Math.max(options.bufferDuration, 2000), 15000)
        : 5000;

    this.#webrtc.consumer = {
      // A peer can select its codec after several receivers have opened.
      videoCodec: (codec) => {
        // A queued close can still be waiting for signalling to finish.
        if (this.#fallbackReason !== undefined) {
          return;
        }
        this.#cameraFrames = frames.get(codec);
        this.#configureVideo(codec);
      },

      media: this.#retainMedia,

      state: (state, reason, previous) => {
        let { READY, CONNECTING, RECONNECTING, CLOSED } = WebRTC.STATE;
        if (state === READY) {
          this.#updateVideoDemand();
          this.#wake();
        } else if (state === CLOSED && previous === RECONNECTING) {
          // A requested stop passes through CLOSING and cannot schedule a retry.
          this.#scheduleReconnect();
        } else if (state === CONNECTING || state === RECONNECTING || state === CLOSED) {
          this.#resetSourceState(state);
          if (state === RECONNECTING && this.#fallbackReason === undefined && this.isStreaming() === true) {
            options.onReconnecting?.(this);
          }
        }
      },

      active: () => this.hasActiveStreams(),
    };
  }

  #configureVideo(codec) {
    for (let output of this.#outputs.values()) {
      if (output.muxer?.configureVideo(codec) === false) {
        // Stop the exact owner before a frame of the new codec can reach its
        // receiver. HAP can request a fresh tier with a new MP4 initialisation.
        this.#stopOutput(output, new Error('Video codec changed'), 'video codec changed').catch((error) =>
          this.log?.error?.('Media cleanup failed: %s', String(error)),
        );
      }
    }
  }

  async onUpdate(deviceData) {
    if (typeof deviceData !== 'object' || deviceData === null) {
      return;
    }

    for (let [key, field] of [['online', 'online'], ['streaming_enabled', 'videoEnabled']]) {
      if (deviceData[key] !== undefined) {
        this[field] = deviceData[key] === true;
      }
    }

    if (deviceData.audio_enabled !== undefined && this.audioEnabled !== (deviceData.audio_enabled === true)) {
      this.audioEnabled = deviceData.audio_enabled === true;
      if (this.audioEnabled === false) {
        // Discard queued audio immediately, including pre-roll for future recordings.
        this.#timeline?.clear('audio');
        for (let output of this.#outputs.values()) {
          if (output.cursor !== undefined) {
            output.cursor.audio = this.#timeline.end('audio');
            if (output.audioGap !== undefined) {
              this.#waiting.audio.add(output);
            }
          }
        }
      } else {
        // Ignore delayed packets captured during mute. Continue silence until fresh audio arrives.
        this.#media.audioFloor = this.#media.video;
        this.#media.audioReceivedAt = -Infinity;
      }
    }

    if (this.#talkbackEnabled === false) {
      this.#stopTalkback();
    }

    // A camera can go offline while receivers are still waiting for codec selection.
    if (this.#outputs.size > 0 && this.#fallbackReason !== undefined) {
      this.#configureVideo(this.#cameraFrames.codec);
      this.#wake();
    }

    let access = deviceData.apiAccess ?? this.#apiAccess;
    // Close under the old account/endpoint before installing replacement credentials.
    let replacing =
      (deviceData.nest_google_device_uuid !== undefined && this.nest_google_device_uuid !== deviceData.nest_google_device_uuid) ||
      this.#apiAccess?.resourceId !== access?.resourceId ||
      this.#apiAccess?.accountUUID !== access?.accountUUID ||
      this.#apiAccess?.fieldTest !== access?.fieldTest;
    if (replacing === true) {
      await this.#doClose();
    }
    // A new start can arrive during close. Retire its lookup before installing
    // the replacement identity, even if both devices use the same token.
    if (this.#opening !== undefined && (replacing === true ||
      (this.#opening.controller === undefined && this.#apiAccess?.oauth2 !== access?.oauth2))) {
      this.#opening.controller?.abort();
      this.#opening = undefined;
      if (this.#recovery !== undefined) {
        this.#scheduleReconnect();
      }
    }
    this.#apiAccess = access;

    if (deviceData.nest_google_device_uuid !== undefined) {
      this.nest_google_device_uuid = deviceData.nest_google_device_uuid;
    }

    await this.#webrtc.update({ uuid: this.nest_google_device_uuid, apiAccess: access });
    if (this.hasActiveStreams() === false) {
      return;
    }

    // Keep outputs for fallback video while offline. Recovery must also work when
    // the first offer after an online update arrives before the camera is ready.
    if (this.#wantsSource() === false) {
      await this.#doClose();
    } else if (this.#webrtc.state === WebRTC.STATE.CLOSED && this.#opening === undefined && this.#recovery?.timer === undefined) {
      // An asynchronous authentication failure can close a retry before READY.
      // A fresh device update may resume it without bypassing scheduled backoff.
      this.#recovery ??= { delay: 0 };
      await this.#doConnect(this.#recovery);
    }
  }

  async onMessage(action, message) {
    let { START_BUFFER, STOP_BUFFER, START_RECORD, STOP_RECORD, START_LIVE, STOP_LIVE } = Streamer.MESSAGE_TYPE;
    let options = typeof message?.options === 'object' && message.options !== null ? message.options : {};

    if (action === START_BUFFER) {
      this.#bufferEnabled = true;
      this.log?.debug?.('Started buffering from device uuid "%s"', this.#webrtc.uuid);
      return this.#doConnect(this.#recovery);
    }
    if (action === STOP_BUFFER && this.#bufferEnabled === true) {
      this.#bufferEnabled = false;
      this.log?.debug?.('Stopped buffering from device uuid "%s"', this.#webrtc.uuid);
      if (this.#outputs.size === 0) {
        return this.#doClose();
      }
      return;
    }

    let start = action === START_LIVE || action === START_RECORD;
    if (start === false && action !== STOP_LIVE && action !== STOP_RECORD) {
      return;
    }
    let sessionID = message?.sessionID === undefined ? undefined : String(message.sessionID);
    if (start === true && (sessionID === undefined || sessionID === '')) {
      return;
    }

    let recording = action === START_RECORD || action === STOP_RECORD;
    let type = recording === true ? Streamer.STREAM_TYPE.RECORD : Streamer.STREAM_TYPE.LIVE;
    let output = this.#outputs.get(sessionID);
    // Recording is singular across START requests. Only an omitted STOP id
    // can address it indirectly, as a late explicit STOP may refer to an old owner.
    if (recording === true && output === undefined && (start === true || sessionID === undefined)) {
      output = this.#outputs.values().find((candidate) => candidate.type === type);
    }

    if (output === undefined) {
      if (start === true) {
        return this.#createOutput(sessionID, type, options);
      }
      return this.hasActiveStreams() === false ? this.#doClose() : undefined;
    }
    if (output.type !== type) {
      this.log?.warn?.(
        start === true
          ? 'Cannot start output for device uuid "%s" and session id "%s" as it is already in use for "%s"'
          : 'Cannot stop stream for device uuid "%s" and session id "%s" as it is type "%s" not "%s"',
        this.#webrtc.uuid, sessionID, output.type, ...(start === true ? [] : [type]),
      );
      return;
    }
    return start === true ? output.promise : output.close();
  }

  async stopEverything() {
    this.#stopTalkback();

    // Detach demand as a group. No individual receiver can trigger a source
    // close or quality change while the rest are being retired.
    let outputs = this.#outputs;
    this.#outputs = new Map();
    let stopped = new Set(this.#bufferEnabled === true ? ['buffering'] : []);
    this.#bufferEnabled = false;
    let closing = [];
    for (let output of outputs.values()) {
      if (output.state === 'active') {
        stopped.add(output.type === Streamer.STREAM_TYPE.LIVE ? 'live' : 'recording');
      }
      output.closing = this.#retireOutput(output);
      closing.push(output.closing);
    }
    closing.push(this.#doClose(true));
    if (stopped.size > 0) {
      this.log?.debug?.('Stopped %s from device uuid "%s"', [...stopped].join(', '), this.#webrtc.uuid);
    }
    await Promise.all(closing);
  }

  #retainMedia = (media) => {
    if (this.hasActiveStreams() === false) {
      return false;
    }

    let { type, codec, timestamp, bytes, keyFrame, config, rasl } = media;
    let timeline = this.#timeline;
    let arrivedAt = performance.now();
    let cutoff = arrivedAt - this.#bufferDuration;
    let retained = undefined;
    let time = timestamp;

    if (type === 'video') {
      // Preserve presentation order independently of the decode-order watermark.
      let prior = timeline.get(type, timeline.end(type) - 1);
      if (timestamp === prior?.presentationTime || (keyFrame === true && timestamp <= this.#media.video)) {
        this.#media.timestampDrops = (this.#media.timestampDrops ?? 0) + 1;
        return false;
      }
      time = Math.max(this.#media.video ?? -Infinity, timestamp);

      // Existing decoders need the prefix only when the retained configuration changes.
      let { startNals } = media;
      let nals = config !== prior?.config && startNals !== undefined ? startNals : media.nals;

      // Link indexes only so an evicted picture cannot pin earlier payloads.
      let previousKeyframe = keyFrame === true ? this.#media.lastKeyframe : undefined;
      retained = timeline.add({
        relativeArrivalMs: media.relativeArrivalMs,
        type, arrivedAt, time, presentationTime: timestamp, bytes, codec, config, keyFrame, rasl, nals, startNals, previousKeyframe,
      }, cutoff);

      // A single keyframe can make a failing peer READY. Count only accepted
      // pictures from this source generation, independently of audio and PTS.
      if (retained !== undefined && this.#recovery !== undefined) {
        if (prior === undefined || arrivedAt - prior.arrivedAt >= RECOVERY_VIDEO_GAP_MS) {
          this.#media.stableSince = arrivedAt;
        } else if (arrivedAt - this.#media.stableSince >= RECOVERY_STABLE_MS) {
          this.#cancelRecovery();
        }
      }
    } else if (type === 'audio') {
      if (this.audioEnabled !== true || timestamp <= this.#media.audio || timestamp < this.#media.audioFloor) {
        return false;
      }
      let { data, samples } = media;
      retained = timeline.add({ type, arrivedAt, time, presentationTime: timestamp, bytes, data, samples }, cutoff);
    }

    if (retained === undefined) {
      if (type === WebRTC.MEDIA_TYPE.VIDEO) {
        this.#media.retentionDrops = (this.#media.retentionDrops ?? 0) + 1;
      }
      return false;
    }

    // Advance the playout watermark only once the timeline owns the frame.
    this.#media[type] = time;
    if (type === WebRTC.MEDIA_TYPE.VIDEO && keyFrame === true) {
      this.#media.lastKeyframe = retained;
    } else if (type === WebRTC.MEDIA_TYPE.AUDIO) {
      // Detect missing packets by arrival, independently of any A/V timestamp offset.
      this.#media.audioReceivedAt = arrivedAt;
    }

    // A keyframe can also release a viewer waiting for a decoder restart.
    // Readers with queued media already have a deadline or await pipe attachment or drain.
    let waiting = this.#waiting[type];
    if (waiting.size > 0 || keyFrame === true) {
      for (let output of keyFrame === true ? this.#outputs.values() : waiting) {
        if (output.state === 'active' && output.muxer.blocked() === false) {
          Streamer.#schedule(output);
        }
      }
      waiting.clear();
    }
    return true;
  };

  // All tiers share one source. A smaller view must never reduce the
  // quality of a recording, a larger view or an unrestricted copy stream.
  #updateVideoDemand() {
    if (this.#webrtc.state !== WebRTC.STATE.READY || this.hasActiveStreams() === false) {
      return;
    }

    let maximum = 0;
    for (let output of this.#outputs.values()) {
      maximum = Math.max(maximum, output.videoSize ?? Infinity);
    }
    this.#webrtc.requestVideoSize(maximum > 0 ? maximum : Infinity);
  }

  async #createOutput(sessionID, type, options) {
    // Preparing receivers hold demand, but only active ones participate in delivery.
    let output = {
      sessionID,
      type,
      state: 'preparing',
      signal: options?.signal,
      callback: options?.onClose,
      videoSize: options?.tier === undefined ? undefined : Math.min(options.tier.width, options.tier.height),
      processes: [],
      due: Infinity,
      deliver: () => this.#deliver(output, performance.now()),
      lastFallback: performance.now(),
      close: () => this.#stopOutput(output),
    };

    this.#outputs.set(sessionID, output);
    if (output.signal?.aborted === true) {
      await output.close();
      return;
    }
    output.signal?.addEventListener('abort', output.close, { once: true });

    this.#updateVideoDemand();

    // Acquisition and the first picture share one deadline. A timeout releases
    // the live START handler without cancelling a source used by other viewers.
    let timer = undefined;
    if (Number.isInteger(options?.waitForReady) === true && options.waitForReady > 0) {
      output.ready = Promise.withResolvers();
      timer = setTimeout(output.ready.resolve, options.waitForReady);
    }

    try {
      output.promise = this.#buildOutput(output, options);
      return await output.promise;
    } catch (error) {
      await output.close();
      throw error;
    } finally {
      clearTimeout(timer);
      output.ready = undefined;
    }
  }

  async #buildOutput(output, options) {
    let ready = output.ready?.promise;
    let { sessionID, type } = output;
    let audio = options.includeAudio === true ? this.#webrtc.audio : undefined;
    let live = type === Streamer.STREAM_TYPE.LIVE;
    // Only standard live RTP needs a local audio control port. HAP owns modern tier delivery.
    let audioControl = live === true && options.tier === undefined && audio !== undefined;
    let returnAudio = audioControl === true && this.audioEnabled === true ? options.talkback : undefined;
    let startTime = performance.now();

    let connecting = this.#doConnect();
    if (live === true && ready !== undefined) {
      await Promise.race([connecting, ready]);
      // A later failure belongs only to the output that initiated this wait.
      connecting
        .catch((error) => this.#stopOutput(output, error, 'source connection failed'))
        .catch((error) => this.log?.error?.('Live source cleanup failed: %s', String(error)));
    } else {
      // Recording retains acquisition errors and decoder-safe prebuffer setup.
      await connecting;
    }

    if (output.state === 'closing') {
      return;
    }

    // MediaMuxer owns delivery and wire clocks; this record owns its preparation.
    let source = this.#fallbackReason === undefined ? this.#webrtc.video : undefined;
    let videoCodec = source?.codecPending === true ? 'pending' : source?.codec ?? this.#cameraFrames.codec;

    // FFmpeg may finish probing on audio alone. Give it a nominal rate without changing the video timestamps.
    let fps = source?.fps;
    let muxer = new MediaMuxer({
      audio,
      videoCodec,
      videoFrameRate: Number.isFinite(fps) === true && fps >= 1 ? Math.min(MAX_STREAM_FPS, Math.round(fps)) : MAX_STREAM_FPS,
      audioDiagnostics: this.ffmpegDebug === true,
      onReady: () => Streamer.#schedule(output),
      onClose: (error) => {
        this.#stopOutput(output, error, 'Media input failed').catch((failure) =>
          this.log?.error?.('Media output cleanup failed: %s', String(failure)),
        );
      },
      audioControl,
      family: options?.family,
      talkback: returnAudio,
    });
    output.muxer = muxer;
    await muxer.prepare();

    if (output.state === 'closing') {
      return;
    }

    output.talkback = null;
    if (returnAudio !== undefined) {
      // Standard live talkback is already decoded and paced by FFmpeg.
      output.speaker = this.#createTalkback(false);
      output.talkback = new PassThrough({ highWaterMark: 16384 });
      output.talkback.on('error', output.speaker.close);
      output.talkback.on('data', output.speaker.write);
      output.talkback.on('close', output.speaker.close);
    }

    this.#join(output, options);
    if (this.ffmpegDebug === true) {
      output.stats = { startedAt: startTime, skippedFrames: 0 };
    }

    output.state = 'active';
    Streamer.#schedule(output);
    if (live === true && this.#webrtc.state === WebRTC.STATE.READY) {
      this.#webrtc.requestKeyframe();
    }

    if (ready !== undefined && (this.#webrtc.state === WebRTC.STATE.CONNECTING || this.#webrtc.state === WebRTC.STATE.CONNECTED)) {
      await ready;
      if (output.state !== 'active') {
        return;
      }
    }

    if (this.ffmpegDebug === true) {
      this?.log?.debug?.('Started %s stream from device uuid "%s" and session id "%s"', type, this.#webrtc.uuid, sessionID);
    }

    return Object.freeze({
      start: (manager, requirements) => this.#startOutput(output, manager, requirements),
      fragments: () => output.manager.fragments(output.processes[0], output.signal),
      stop: output.close,
    });
  }

  async #stopOutput(output, error, cause) {
    // Remove the exact owner before source retirement, diagnostics or socket
    // closure can yield. A replacement can then safely reuse the same session id.
    if (this.#outputs.get(output.sessionID) !== output) {
      return output.closing;
    }
    this.#outputs.delete(output.sessionID);
    this.#updateVideoDemand();

    // Only the final departure owns teardown. Cancel a pending open immediately,
    // but let a new viewer reuse a ready source while the old sockets drain.
    let last = this.hasActiveStreams() === false;
    let closing = last === true && output.state === 'preparing' ? this.#doClose() : undefined;
    output.closing = Promise.all([this.#retireOutput(output, error, cause), closing]).then(([results]) => {
      if (output.stats !== undefined) {
        this.#outputStats(output, performance.now(), results.slice(1), error);
      }
      if (last === true && closing === undefined && this.hasActiveStreams() === false && this.#timeline !== undefined) {
        return this.#doClose();
      }
    });
    return output.closing;
  }

  get #talkbackEnabled() {
    return this.audioEnabled === true && this.#fallbackReason === undefined;
  }

  startOpusTalkback() {
    return this.#createTalkback(true);
  }

  // A silent viewer must not reserve the speaker. Acquire it on the first usable packet.
  #createTalkback(rtp) {
    let speaker = { closed: false, queue: [] };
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
      if (this.#webrtc.state !== WebRTC.STATE.READY || speaker.queue.length >= MAX_TALKBACK_PACKETS) {
        return;
      }
      let frame = MediaMuxer.opusTalkbackFrame(data, speaker.previous, now);
      if (frame === undefined) {
        return;
      }

      // Use the same duration for queue recovery and the outgoing RTP clock.
      frame.samples = WebRTC.opusPacketSamples(frame.payload) ?? OPUS_SILENCE.samples;
      speaker.previous = frame;
      speaker.queue.push(frame);
    }

    this.#speaker = speaker;
    clearTimeout(speaker.idle);
    speaker.idle = setTimeout(() => this.#stopTalkback(speaker), TIMERS.TALKBACK_AUDIO.interval);
    if (rtp === false) {
      this.#webrtc.sendAudio(data);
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
      this.#webrtc.sendAudio(frame.payload, frame.samples);
    }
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
    this.#webrtc.sendAudio(Buffer.alloc(0));
  }

  isBuffering() {
    return this.#bufferEnabled === true;
  }

  isStreaming(type = undefined) {
    return this.#outputs.values().some((output) => output.state === 'active' && (type === undefined || output.type === type));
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
    let receivedAt = latest?.arrivedAt;
    let generation = this.#media.generation;

    // Source timestamps describe media timing, not how recently it arrived.
    // Retain the arrival time and source generation so a caller can reject its
    // decoded image if the camera stalls, becomes unavailable or reconnects.
    let isCurrent = () =>
      this.#media.generation === generation &&
      this.#wantsSource() === true &&
      this.#webrtc.state === WebRTC.STATE.READY &&
      this.#webrtc.decoderReady === true &&
      Number.isFinite(receivedAt) === true &&
      performance.now() - receivedAt <= CAPTURE_MAX_AGE_MS;

    let Codec = WebRTC.VIDEO_CODECS.get(latest?.codec);
    if (isCurrent() !== true || Codec === undefined) {
      return;
    }

    let prefix = Codec.NALUS.START_CODE;
    let start = this.#media.lastKeyframe;
    let first = timeline.get('video', start);
    let bytes = 0;
    if (first?.startNals === undefined) {
      return;
    }

    let chunks = [];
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
      timestamp = Math.max(timestamp, item.presentationTime);
      for (let nal of item === first ? item.startNals : item.nals) {
        bytes += prefix.length + nal.length;
        if (bytes > CAPTURE_MAX_BYTES) {
          return;
        }
        chunks.push(prefix, nal);
      }
    }

    // Detach the result so its consumer cannot modify or retain shared payloads.
    return { data: Buffer.concat(chunks, bytes), format: Codec.FORMAT, timestamp, isCurrent };
  }

  get #fallbackReason() {
    if (this.online !== true) {
      return 'offline';
    }
    return this.videoEnabled === true ? undefined : 'off';
  }

  #wantsSource() {
    return this.#fallbackReason === undefined && this.hasActiveStreams() === true;
  }

  #cancelRecovery() {
    clearTimeout(this.#recovery?.timer);
    this.#recovery = undefined;
  }

  #scheduleReconnect() {
    if (this.#wantsSource() === false) {
      return;
    }

    let recovery = (this.#recovery ??= { delay: 0 });
    if (recovery.timer !== undefined) {
      return;
    }

    let delay = recovery.delay;
    recovery.delay = Math.min(MAX_RECONNECT_DELAY, delay === 0 ? 1000 : delay * 2);
    recovery.timer = setTimeout(() => {
      recovery.timer = undefined;
      this.#doConnect(recovery);
    }, delay);
  }

  async #doConnect(recovery = undefined) {
    if (this.#opening !== undefined && this.#opening.recovery === this.#recovery) {
      return this.#opening.promise;
    }
    if (recovery !== this.#recovery || recovery?.timer !== undefined) {
      return;
    }
    this.#timeline ??= new MediaTimeline();

    this.#opening?.controller?.abort();
    let attempt = { recovery };
    this.#opening = attempt;
    attempt.promise = this.#acquire(attempt);
    return attempt.promise;
  }

  async #acquire(attempt) {
    let { recovery } = attempt;
    let needsConnection = () =>
      attempt === this.#opening && recovery === this.#recovery &&
      this.#wantsSource() === true &&
      this.#webrtc.state === WebRTC.STATE.CLOSED;

    try {
      await this.#sourceIdle;
      if (needsConnection() === false) {
        return;
      }

      // A pending device lookup must never hold up STOP or account replacement.
      let cameraIds = undefined;
      if (typeof this.#resolveCameraIds === 'function' && typeof this.#apiAccess?.oauth2 === 'string') {
        cameraIds = await this.#resolveCameraIds(this.nest_google_device_uuid, this.#apiAccess);
        if (needsConnection() === false) {
          return;
        }
        if (cameraIds === undefined) {
          throw new Error('Camera identity unavailable');
        }
      }

      // Publish the barrier before open can synchronously notify a listener.
      // The caller still receives the original failure through attempt.promise.
      attempt.controller = new AbortController();
      this.#sourceIdle = attempt.promise.catch((error) => {
        this.log?.debug?.('Camera connection failed for device uuid "%s": %s', this.#webrtc.uuid, error?.message || String(error));
      });
      let opened = await this.#webrtc.open(attempt.controller.signal, cameraIds);
      if (this.#opening === attempt && this.#wantsSource() === true && (opened === false || this.#webrtc.state === WebRTC.STATE.CLOSED)) {
        throw new Error('Camera source connection failed');
      }
    } catch (error) {
      if (this.#opening !== attempt || recovery !== this.#recovery) {
        return;
      }

      // Surface initial failures to callers while retained demand keeps retrying.
      if (recovery !== undefined || this.#bufferEnabled === true) {
        this.#scheduleReconnect();
      }
      if (recovery === undefined) {
        throw error;
      }
    } finally {
      if (this.#opening === attempt) {
        this.#opening = undefined;
      }
    }
  }

  async #doClose(shutdown = false) {
    if (this.hasActiveStreams() === false) {
      this.#timeline = undefined;
    }

    let opening = this.#opening;
    this.#opening = undefined;
    this.#cancelRecovery();
    let closing = this.#sourceIdle.then(() => {
      this.#resetSourceState();
      return shutdown === true ? this.#webrtc.shutdown() : this.#webrtc.close();
    });
    this.#sourceIdle = closing.catch((error) => {
      this.log?.debug?.('Camera close failed for device uuid "%s": %s', this.#webrtc.uuid, error?.message || String(error));
    });
    opening?.controller?.abort();
    return closing;
  }

  #resetSourceState(state) {
    this.#stopTalkback();
    this.#media = { generation: this.#media.generation + 1 };
    this.#timeline?.clear();
    for (let output of this.#outputs.values()) {
      if (output.state === 'active') {
        this.#join(output);
        if (state === WebRTC.STATE.CLOSED || state === WebRTC.STATE.RECONNECTING) {
          output.ready?.resolve();
        }
      }
    }
  }

  #deliver(output, now) {
    try {
      let reason = this.#fallbackReason;
      let delay = 1000;
      if (reason !== undefined) {
        let frame = this.#cameraFrames[reason];
        if (frame !== undefined) {
          delay = this.#fallback(output, frame, now);
        }
      } else if (this.#webrtc.state === WebRTC.STATE.READY && output.muxer.blocked() === false) {
        delay = this.#play(output, now);
        if (output.state !== 'active') {
          return;
        }
        if (output.cursor.video === this.#timeline.end('video')) {
          this.#waiting.video.add(output);
        }
        if (output.audioGap !== undefined && output.cursor.audio === this.#timeline.end('audio')) {
          this.#waiting.audio.add(output);
        }
      }
      Streamer.#schedule(output, now + delay);
    } catch (error) {
      this.#stopOutput(output, error, 'media delivery failed').catch((failure) =>
        this.log?.error?.('Media cleanup failed: %s', String(failure)),
      );
    }
  }

  #outputStats(output, now, results, error) {
    let stats = output.stats;

    // These counters belong to this output, including concurrent viewers and
    // recordings. Process outcomes are final because cleanup awaited pipe closure.
    this.log?.debug?.(
      'Media stream summary for device uuid "%s": session="%s" type="%s" %j',
      this.#webrtc.uuid,
      output.sessionID,
      output.type,
      {
        source: this.#webrtc.constructor.name,
        audioCodec: this.#webrtc.audio.codec,
        durationMs: Math.round(now - stats.startedAt),
        ...output.muxer.deliveryStats(stats.startedAt),
        ffmpegSampledFrames: stats.progress?.frames,
        matchedVideoFrames: stats.progress?.matched,
        maxVideoBacklogMs: stats.progress?.maxBacklogMs,
        maxFfmpegMs: stats.progress?.maxFfmpegMs,
        videoProgressGaps: stats.progress?.gaps,
        playoutDelayMs: Math.round(output.playoutDelay),
        maxProgressGapMs: stats.progress === undefined ? undefined : Math.round(stats.progress.maxGapMs),
        skippedVideoFrames: stats.skippedFrames,
        retainedItems: this.#timeline?.size,
        sourceTimestampDrops: this.#media.timestampDrops,
        sourceRetentionDrops: this.#media.retentionDrops,
        outcome: error?.name ?? 'stopped',
        ffmpeg: results.map((result) => ({ state: result.state, code: result.code, signal: result.signal, expected: result.expected })),
      },
    );
  }

  #wake() {
    for (let output of this.#outputs.values()) {
      if (output.state === 'active') {
        output.ready?.resolve();
        Streamer.#schedule(output);
      }
    }
  }

  // Walk only retained GOP boundaries. An expired index cannot pin a picture.
  #keyframe(cut = Infinity) {
    let picture = this.#timeline.get('video', this.#media.lastKeyframe);
    while (picture?.arrivedAt > cut) {
      let prior = this.#timeline.get('video', picture.previousKeyframe);
      if (prior === undefined) {
        break;
      }
      picture = prior;
    }
    return picture;
  }

  // New receivers and replacement sources start with a fresh playout clock.
  #join(output, options) {
    let timeline = this.#timeline;
    let recording = output.type === Streamer.STREAM_TYPE.RECORD;
    let picture = undefined;

    // Only a new recording drains pre-roll. HAP paces a new tier from its first
    // picture, so replaying a retained keyframe would keep the tier behind live.
    output.stats?.progress?.pending?.clear();
    output.prebufferEnd = undefined;
    if (recording === true && options !== undefined) {
      timeline.trim(performance.now() - this.#bufferDuration);
      picture = this.#keyframe(options.recordTime ?? -Infinity);
      output.prebufferEnd = { video: timeline.end('video'), audio: timeline.end('audio') };
    }

    output.audioGap = output.muxer.hasAudio === true ? { samples: 0 } : undefined;
    output.cursor = {
      video: picture?.index ?? timeline.end('video'),
      audio: picture !== undefined && output.audioGap !== undefined
        ? timeline.seek('audio', picture.presentationTime) : timeline.end('audio'),
    };
    output.startAtPicture = recording === true || output.videoSize !== undefined;
    output.playoutOffset = undefined;
    output.liveClock = undefined;
    output.playoutDelay = output.videoSize === undefined ? OUTPUT_PLAYOUT_DELAY_MS : 0;
    output.joinTime = undefined;
    output.nextVideoAt = undefined;
  }

  #recover(output, video, now, overdue) {
    let { cursor, stats, audioGap } = output;
    let recording = output.type === Streamer.STREAM_TYPE.RECORD;
    let expired = video === undefined;
    let picture = this.#keyframe(recording === true ? -Infinity : Infinity);

    if (expired === false && (picture === undefined || picture.index <= cursor.video)) {
      return;
    }

    let audio = audioGap === undefined ? undefined : this.#timeline.get('audio', cursor.audio);
    // With current audio, only direct viewers can skip a long backlog to a picture already due.
    if (expired === false && audioGap !== undefined &&
      this.audioEnabled === true && (audio?.time ?? this.#media.audio ?? -Infinity) >= overdue) {
      if (output.videoSize !== undefined || this.#media.video - video.time <= LIVE_CATCHUP_RATE * 1000 ||
        picture.time < overdue || audioGap.start === undefined || picture.time > Math.min(audioGap.start, now - output.playoutOffset)) {
        return;
      }
    }

    if (expired === true && audioGap !== undefined) {
      audioGap.start = undefined;
    }
    let previous = cursor.video;
    cursor.video = picture?.index ?? this.#timeline.end('video');
    output.joinTime = undefined;
    output.nextVideoAt = undefined;

    // Keep the existing clock and never replay audio that continued during the gap.
    if (picture !== undefined && audioGap !== undefined) {
      if (cursor.audio < this.#timeline.start('audio') || audio?.time < overdue) {
        let index = this.#timeline.seek('audio', picture.presentationTime);
        if (index > cursor.audio) {
          audioGap.start = undefined;
          cursor.audio = index;
        }
        audioGap.sentUntil = Math.max(audioGap.sentUntil ?? -Infinity, picture.presentationTime);
      }
    }

    if (stats !== undefined) {
      let skippedFrames = cursor.video - previous;
      stats.skippedFrames += skippedFrames;
      if (recording === false) {
        this.log?.debug?.('Live video skip for uuid "%s": session="%s" %j', this.#webrtc.uuid ?? this.#deviceUUID, output.sessionID, {
          reason: expired === true ? 'retention' : 'catch-up', skippedFrames,
          skippedMs: expired === true ? undefined : Math.round(picture.time - video.time),
        });
      }
    }
  }

  // Only advance an active deadline. Retirement removes the same entry
  // immediately, including when a receiver closes inside another write.
  static #schedule(output, due = undefined) {
    // A synchronous pipe wakeup during dispatch belongs to the next turn.
    due ??= performance.now() + (this.#timer === null ? 1 : 0);
    let queue = this.#pending;
    let active = output.state === 'active';
    if (active === true && due >= output.due) {
      return;
    }

    if (output.due !== Infinity) {
      queue.splice(queue.indexOf(output), 1);
    }
    output.due = active === true ? due : Infinity;
    if (active === true) {
      let left = 0;
      let right = queue.length;
      while (left < right) {
        let middle = (left + right) >>> 1;
        if (queue[middle].due > due) {
          left = middle + 1;
        } else {
          right = middle;
        }
      }
      queue.splice(left, 0, output);
    }

    if (this.#timer !== null && (queue.length === 0 || queue.at(-1) === output)) {
      clearTimeout(this.#timer);
      this.#timer = queue.length === 0 ? undefined : setTimeout(this.#dispatch, Math.max(0, Math.ceil(due - performance.now())));
    }
  }

  static #dispatch = () => {
    let queue = Streamer.#pending;
    Streamer.#timer = null;
    // Freeze the batch at entry. An overrun cannot give the same receiver
    // another turn before yielding to incoming packets and drain events.
    let now = performance.now();
    while (queue.at(-1)?.due <= now) {
      let output = queue.pop();
      output.due = Infinity;
      output.deliver();
    }
    Streamer.#timer = queue.length === 0 ? undefined :
        setTimeout(Streamer.#dispatch, Math.max(1, Math.ceil(queue.at(-1).due - performance.now())));
  };

  #startOutput(output, manager, requirements) {
    // A retained HomeKit handle cannot start a process for a replacement session.
    if (output.state !== 'active' || output.processes.length > 0) {
      throw new Error('Media output is closed or already started');
    }

    let { sessionID, type, muxer, talkback } = output;
    let settings = { ...requirements, id: sessionID, input: muxer, ports: muxer.ports, talkback };
    if (output.stats !== undefined) {
      let progress = { maxGapMs: 0, gaps: 0 };
      if (type === Streamer.STREAM_TYPE.RECORD || requirements.tier !== undefined || settings.transcode === true) {
        progress.pending = new Map();
        progress.matched = 0;
      }
      output.stats.progress = progress;
      settings.onVideoProgress = (frames, pts) => {
        if (output.state !== 'active' || frames <= (progress.frames ?? 0)) {
          return;
        }
        progress.frames = frames;
        let now = performance.now();
        let gap = Math.round(now - (progress.lastAt ?? now));
        progress.lastAt = now;

        // A filter can omit pictures and an encoder can reorder them. Match only
        // the exact PTS submitted to this process, never the nearest frame.
        let sample = progress.pending?.get(pts);
        if (sample !== undefined) {
          progress.pending.delete(pts);
          progress.matched++;
          let ffmpegMs = Math.round(now - sample.submittedAt);
          progress.maxFfmpegMs = Math.max(progress.maxFfmpegMs ?? 0, ffmpegMs);
          if (Math.max(sample.relativeArrivalMs ?? 0, sample.backlogMs, sample.queueMs, ffmpegMs) >= 1000 &&
            now - (progress.reportedAt ?? -Infinity) >= 10000) {
            progress.reportedAt = now;
            this.log?.debug?.('Video timing for "%s": %j', sessionID, {
              relativeArrivalMs: sample.relativeArrivalMs, backlogMs: sample.backlogMs, queueMs: sample.queueMs, ffmpegMs,
            });
          }
        }

        progress.maxGapMs = Math.max(progress.maxGapMs, gap);
        if (gap >= LIVE_BACKLOG_MS) {
          progress.gaps++;
          this.log?.debug?.('FFmpeg video progress resumed for "%s" after %dms', sessionID, gap);
        }
      };
    }

    let primaryRole = 'live video';
    if (type === Streamer.STREAM_TYPE.RECORD) {
      // Pre-roll may start before a change in the camera's current resolution.
      let source = this.#timeline.get('video', output.cursor.video)?.config ?? this.#webrtc.video;
      settings.sourceVideo = { width: source?.width, height: source?.height };
      primaryRole = 'recording';
      output.processes = [manager.startRecording(settings)];
      output.manager = manager;
    } else if (requirements.tier !== undefined) {
      primaryRole = 'video tier';
      output.processes = [manager.startTier(settings)];
    } else {
      // Only a new copy process needs a video origin. Reconnects keep its source clock.
      output.startAtPicture = settings.transcode !== true;
      output.processes = manager.startLive(settings);
    }

    for (let [index, handle] of output.processes.entries()) {
      handle.finished
        .then((result) => {
          if (result.expected !== true && output.state === 'active') {
            let role = index === 1 ? 'talkback' : primaryRole;
            let reason = result.error ?? new Error('FFmpeg ' + role + ' exited: ' + (result.code ?? result.signal ?? result.state));
            let diagnostics = handle.diagnosticLines;
            if (diagnostics.length > 0) {
              reason.message += ' (' + diagnostics.join(' | ') + ')';
            }

            // Only fixed descriptions reach HomeKit logs. Raw stderr can contain URLs and SRTP keys.
            let cause = 'FFmpeg ' + role + (Number.isInteger(result.code) ? ' exited with code ' + result.code : ' stopped unexpectedly');
            if (result.error?.code === 'ENOENT') {
              cause = 'FFmpeg executable not found (ENOENT)';
            } else if (diagnostics.some((line) => /address already in use/i.test(line))) {
              cause += ' (Address already in use)';
            } else if (diagnostics.some((line) => /unknown encoder|encoder .* not found/i.test(line))) {
              cause += ' (Encoder unavailable)';
            } else if (diagnostics.some((line) => /invalid argument/i.test(line))) {
              cause += ' (Invalid argument)';
            }
            return this.#stopOutput(output, reason, cause);
          }
        })
        .catch((error) => this.log?.error?.('FFmpeg output completion failed: %s', String(error)));
    }
  }

  #retireOutput(output, error, cause) {
    output.state = 'closing';
    this.#waiting.audio.delete(output);
    this.#waiting.video.delete(output);
    output.ready?.resolve();
    Streamer.#schedule(output);
    output.signal?.removeEventListener('abort', output.close);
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
    return Promise.all([output.muxer?.close(), ...output.processes.map((process) => process.finished)]);
  }

  #fallback(output, fallbackFrame, now) {
    let remaining = output.lastFallback + STREAM_FRAME_INTERVAL - now;
    if (remaining > 0) {
      return Math.ceil(remaining);
    }
    output.lastFallback = now;
    // Fallback pictures and silence share the source clock domain.
    let timestamp = performance.timeOrigin + now;
    let muxer = output.muxer;

    muxer.setSourceEpoch(timestamp, 'fallback:' + this.#media.generation);
    if (muxer.blocked('video') === false) {
      muxer.writeVideo(fallbackFrame, timestamp);
    }
    if (muxer.blocked('audio') === false) {
      muxer.writeAudio(OPUS_SILENCE, timestamp);
    }
    return Math.ceil(STREAM_FRAME_INTERVAL);
  }

  #play(output, now) {
    let timeline = this.#timeline;
    let media = this.#media;
    let { muxer, audioGap, cursor } = output;
    let recording = output.type === Streamer.STREAM_TYPE.RECORD;
    let sampleRate = this.#webrtc.audio.sampleRate;
    let audioEnabled = audioGap !== undefined;
    let paused =
      audioEnabled === true &&
      (this.audioEnabled !== true || now - media.audioReceivedAt > WebRTC.AUDIO_INTERRUPTION_MS);
    let budget = performance.now() + 2;

    let video = timeline.get('video', cursor.video);
    // FFmpeg can assign zero to the first picture. Start live audio at that
    // picture too, otherwise its lead stretches the first video interval.
    if (recording === false && output.startAtPicture === true && output.playoutOffset === undefined) {
      if (video?.keyFrame !== true) {
        video = this.#keyframe();
        if (video === undefined || video.index < cursor.video) {
          return 1000;
        }
        cursor.video = video.index;
      }
      if (audioEnabled === true && timeline.get('audio', cursor.audio)?.time < video.presentationTime) {
        cursor.audio = timeline.seek('audio', video.presentationTime);
      }
    }

    let overdue = now - (output.playoutOffset ?? Infinity) - LIVE_BACKLOG_MS;
    let behind = recording === false && video?.time < overdue && muxer.blocked('video') === false;
    if (cursor.video < timeline.start('video') || behind === true) {
      this.#recover(output, video, now, overdue);
      video = timeline.get('video', cursor.video);
    }

    if (audioEnabled === true && cursor.audio < timeline.start('audio')) {
      audioGap.start = undefined;
      cursor.audio = timeline.start('audio');
    }
    let audio = audioEnabled === true ? timeline.get('audio', cursor.audio) : undefined;
    // On reconnect, wait for the first picture before committing a later audio
    // epoch. The merge below still includes earlier audio in source order.
    if (video === undefined && (audio === undefined || (output.playoutOffset === undefined && muxer.hasVideoHistory === true))) {
      return 1000;
    }

    if (output.playoutOffset === undefined) {
      let edge = Math.max(media.video ?? -Infinity, audioEnabled === true ? (media.audio ?? -Infinity) : -Infinity);
      // HAP paces Modern HomeKit tiers. Only direct RTP and recording
      // consumers need a local playout cushion for arriving packets.
      output.playoutOffset = now - edge + output.playoutDelay;
    }

    // Each turn has its own monotonic budget. Commit accepted frames directly;
    // network writes cannot be rolled back by copying cursor state afterward.
    for (let processed = 0; video !== undefined || audio !== undefined; processed++) {
      // Merge in decode order. Audio already playing through a video pause
      // keeps its deadline while the overdue pictures catch up.
      let item = audio === undefined || (video !== undefined && video.time <= audio.time) ? video : audio;
      let due = item.index < (output.prebufferEnd?.[item.type] ?? 0) ? now : item.time + output.playoutOffset;
      if (item === video && output.nextVideoAt > now) {
        due = output.nextVideoAt;
        if (audio !== undefined && audioGap.start > video.time + OUTPUT_PLAYOUT_DELAY_MS) {
          item = audio;
          due = Math.min(due, audio.time + output.playoutOffset);
        }
      }

      if (due > now || processed >= MAX_BUFFERED_ITEMS_PER_OUTPUT_PER_TICK || performance.now() >= budget) {
        return Math.max(1, Math.min(1000, due - now));
      }
      let { type, time, presentationTime } = item;

      // Silence consumes the same write budget as real media. Leave the source
      // cursors alone so other receivers can still play delayed packets.
      if (audioGap?.start !== undefined && (audio === undefined ? paused === true : audioGap.sentUntil !== undefined)) {
        // Count Opus samples from a fixed anchor to preserve the source clock.
        let next = audioGap.start + (audioGap.samples * 1000) / sampleRate;
        if (time - next > this.#bufferDuration) {
          audioGap.start = undefined;
        } else if (Math.round(((time - next) * sampleRate) / 1000) >= OPUS_SILENCE.samples && muxer.blocked('audio') !== true) {
          muxer.writeAudio(OPUS_SILENCE, next);
          audioGap.samples += OPUS_SILENCE.samples;
          audioGap.sentUntil = audioGap.start + (audioGap.samples * 1000) / sampleRate;
          continue;
        }
      }

      if (muxer.blocked(type) === true) {
        return 1000; // Pipe attachment or drain wakes this receiver.
      }

      // Only a keyframe or an audio-first live view can open a source clock.
      // A decoder restart within that source must preserve any silence already sent.
      if (output.joinTime === undefined && (item.keyFrame === true || (item === audio && output.startAtPicture === false))) {
        let audioEnd = muxer.setSourceEpoch(time, media.generation);
        if (audioEnd !== undefined && audioGap !== undefined) {
          audioGap.sentUntil = audioEnd;
        }
      }

      // Consume the selected item once, including frames skipped before the keyframe.
      cursor[type]++;
      if (item === video) {
        video = timeline.get('video', cursor.video);
        let starting = output.joinTime === undefined;

        // RASL pictures before a CRA join point can reference the preceding GOP.
        if (starting === true) {
          if (item.keyFrame !== true) {
            continue;
          }
          output.joinTime = presentationTime;
        } else if (item.rasl === true && presentationTime < output.joinTime) {
          continue;
        }

        muxer.writeVideo(starting === true ? item.startNals ?? item.nals : item.nals, presentationTime, item.config);

        // Measure against the latest video watermark, independently of audio.
        // Exclude intentional recording pre-roll and bound unmatched filter inputs.
        let progress = output.stats?.progress;
        if (progress !== undefined && item.index >= (output.prebufferEnd?.video ?? 0)) {
          let backlogMs = Math.round(media.video - item.time);
          progress.maxBacklogMs = Math.max(progress.maxBacklogMs ?? 0, backlogMs);
          if (progress.pending !== undefined) {
            let submittedAt = performance.now();
            if (progress.pending.size >= 256) {
              progress.pending.delete(progress.pending.keys().next().value);
            }
            progress.pending.set(muxer.videoPts, {
              submittedAt, backlogMs, queueMs: Math.round(submittedAt - item.arrivedAt), relativeArrivalMs: item.relativeArrivalMs,
            });
          }
        }

        // Compare source time with arrival, never with pipe write time. Move the
        // anchor only when a full window of arrivals lies on one side of it.
        // A delayed batch or a blocked pipe must not become permanent latency.
        if (recording === false) {
          let { arrivedAt } = item;
          let offset = arrivedAt - time;
          let clock = output.liveClock;
          if (clock === undefined || starting === true || arrivedAt - clock.last >= LIVE_CLOCK_WINDOW_MS) {
            output.liveClock = {
              start: arrivedAt, last: arrivedAt, min: offset, max: offset,
              anchor: output.playoutOffset - output.playoutDelay,
            };
          } else {
            clock.min = Math.min(clock.min, offset);
            clock.max = Math.max(clock.max, offset);
            if (arrivedAt - clock.start >= LIVE_CLOCK_WINDOW_MS) {
              clock.anchor = Math.max(clock.min, Math.min(clock.max, clock.anchor));
              clock.start = arrivedAt;
              clock.min = offset;
              clock.max = offset;
            }

            // Both tracks follow one deadline offset. HAP paces Modern tiers;
            // direct live sessions also need the receiver's jitter cushion.
            let limit = (arrivedAt - clock.last) * LIVE_CLOCK_SLEW;
            clock.last = arrivedAt;
            if (output.videoSize === undefined) {
              output.playoutDelay = Math.min(OUTPUT_PLAYOUT_DELAY_MS, LIVE_MIN_DELAY_MS + (this.#webrtc.videoDelayMs ?? 0));
            }
            let error = clock.anchor + output.playoutDelay - output.playoutOffset;
            output.playoutOffset += Math.max(-limit, Math.min(limit, error));
          }
        }

        // Let a new decoder bootstrap immediately. Pace subsequent overdue
        // pictures, capping the wait so a source pause is not replayed.
        if (recording === false && starting === false && video !== undefined && video.time + output.playoutOffset <= now) {
          output.nextVideoAt = now + Math.min(STREAM_FRAME_INTERVAL, (video.time - time) / LIVE_CATCHUP_RATE);
        }

        if (paused === true && audio === undefined && audioGap.start === undefined) {
          audioGap.start = Math.max(time, audioGap.sentUntil ?? time, muxer.audioEnd ?? time);
          audioGap.samples = 0;
        }
      } else {
        audio = timeline.get('audio', cursor.audio);
        if (output.startAtPicture === true && (output.joinTime === undefined || presentationTime < output.joinTime)) {
          continue;
        }

        // Never replay Opus samples already covered by silence or the previous session.
        if (Math.round((audioGap.sentUntil - presentationTime) * sampleRate / 1000) > 0) {
          continue;
        }

        muxer.writeAudio(item, presentationTime);
        audioGap.start = item.samples === undefined ? undefined : presentationTime;
        audioGap.samples = item.samples ?? 0;
        audioGap.sentUntil = undefined;
      }
    }

    return 1000;
  }
}
