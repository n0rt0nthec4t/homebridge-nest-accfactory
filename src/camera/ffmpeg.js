// FFmpeg
// Part of homebridge-nest-accfactory
//
// Owns FFmpeg capability discovery, media command construction and child processes.
// Streamer owns the output handles for live video, recordings and quality tiers.
// Each process reads those media streams from a single NUT pipe on stdin.
// Removing the muxer's common timestamp offset preserves relative audio and
// video timing, including variable frame intervals.
//
// Startup and settings validation share the minimum binary requirements below.
// Successful capability probes are shared, hardware encoders are validated, and
// software fallback remains available.
//
// A replacement starts successfully before the older session is stopped. Retiring
// processes remain tracked until closure so shutdown can await them. STARTED means
// spawned; finished and COMPLETE follow process and pipe closure. Graceful stop can
// escalate to SIGKILL; expected EPIPE is distinguished from other pipe failures.
//
// The bounded MP4 iterator reads stdout with backpressure and drains complete output
// after exit; requested stop may discard an incomplete tail. HKSV owns the recording
// generator adapter. Caller-owned streams outlive the individual FFmpeg process.
//
// Code version 2026.12.29
// Mark Hulskamp
'use strict';

// Define node.js modules
import os from 'node:os';
import { isIP } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import child_process from 'node:child_process';
import { Buffer } from 'node:buffer';
import { StringDecoder } from 'node:string_decoder';
import timers from 'node:timers';
import EventEmitter from 'node:events';

// Define constants
import { FFMPEG_VERSION } from '../consts.js';

// Keep variable source cadence and RTP timestamp precision on every video encoder.
const VIDEO_ENCODER_TIMING = ['-fps_mode', 'passthrough', '-enc_time_base:v', '1:90000'];
// Modern tiers carry low-delay Opus. Standard recordings preserve a late
// audio start with AAC without an asynchronous sample-clock correction.
const TIER_AUDIO = [
  '-map', '0:a:0', '-codec:a', 'libopus', '-application', 'lowdelay', '-frame_duration', '20',
  '-ar', '48000', '-ac', '1', '-b:a', '24k',
];
const RECORDING_AUDIO = [
  '-map', '0:a:0', '-codec:a', 'libfdk_aac', '-profile:a', 'aac_low',
  '-ar', '16000', '-b:a', '16k', '-ac', '1', '-filter:a', 'aresample=first_pts=0',
];
// Let video drain when delayed audio leaves over 500 ms of queued media in the MP4 muxer.
const MP4_OUTPUT = ['-max_interleave_delta', '500000', '-f', 'mp4', 'pipe:1'];

const MAX_DIAGNOSTIC_CHARACTERS = 16384;
const MAX_DIAGNOSTIC_LINES = 20;

const SHUTDOWN_TIMEOUT_MS = 2000;
const BINARY_PROBE_TIMEOUT_MS = 2000;

const HARDWARE_PROBE_TIMEOUT_MS = 2000;
const HARDWARE_PROBE_BUDGET_MS = 4000;
const HARDWARE_PROBE_CACHE_CAPACITY = 32;
const SOFTWARE_H264 = {
  codec: 'libx264',
  inputArguments: [],
  filter: 'format=yuv420p',
  preset: 'veryfast',
  outputArguments: ['-preset', 'veryfast', '-bf', '0'],
};
const SOFTWARE_HEVC = {
  codec: 'libx265',
  inputArguments: [],
  filter: 'format=yuv420p',
  outputArguments: ['-preset', 'veryfast', '-tune', 'zerolatency', '-forced-idr', '1'],
};
const CAPABILITY_CACHE_CAPACITY = 32;
const FRAME_CONVERSION_TIMEOUT_MS = 2000;
const FRAME_MAX_BYTES = 8 * 1024 * 1024;
const FRAME_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

// Constant AAC initialisation metadata is shared across recordings, not rebuilt
// for each clip. The zero edit retains FFmpeg's common-clock startup allowance.
const RECORDING_AAC_EDIT = Buffer.from(
  '0000002465647473' + // edts container, 36 bytes.
    '0000001c656c73740000000000000001' + // elst version 0, one edit.
    '000000000000000000010000', // Fragmented duration 0, media offset 0, playback rate 1.
  'hex',
);
const RECORDING_AAC_GROUP = Buffer.from(
  '0000001e7367706402000000726f6c6c' + // sgpd version 2, roll group.
    '000000020000000100000001ffff' + // Entry length 2, default index 1, one entry, decoder pre-roll -1.
    '000000147362677000000000726f6c6c00000000', // Empty sbgp: future samples use the default group.
  'hex',
);
const RECORDING_CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
const RECORDING_TABLES = new Set(['sgpd', 'sbgp', 'stco', 'co64']);

// FFmpeg object
export default class FFmpeg extends EventEmitter {
  // Startup and UI checks must agree on the required recording, live-view and talkback features.
  static MINIMUM_REQUIREMENTS = Object.freeze({
    version: FFMPEG_VERSION,
    encoders: Object.freeze([SOFTWARE_H264.codec, 'libfdk_aac', 'libopus']),
    decoders: Object.freeze(['h264']),
    demuxers: Object.freeze(['nut', 'sdp']),
    inputProtocols: Object.freeze(['pipe', 'udp', 'rtp']),
    outputProtocols: Object.freeze(['pipe', 'udp', 'rtp', 'srtp']),
  });

  static #capabilityCache = new Map(); // Private binary capabilities only; session ownership stays per manager.
  static #hardwareProbeCache = new Map(); // Bounded process-local results; session ownership stays per manager.
  static #softwareWorkers = 0; // Shared by H.264 and HEVC encoders in this process.

  static SESSION_EVENT = {
    STARTED: 'started',
    STATE_CHANGED: 'state_changed',
    COMPLETE: 'complete',
  };

  static SESSION_STATE = {
    STARTING: 'starting',
    RUNNING: 'running',
    STOPPING: 'stopping',
    EXITED: 'exited',
    FAILED: 'failed',
  };

  #binary = undefined;
  #version = undefined;
  #features = {};
  #hardware = {};

  #sessions = new Map(); // Process handle to session ID, including older processes still closing
  #shutdown = undefined; // A terminal instance shutdown shares one completion promise.

  constructor(binaryPath = undefined) {
    super(); // Setup event emitter for our class ONLY

    let binaryName = 'ffmpeg' + (os.platform() === 'win32' ? '.exe' : '');

    if ((binaryPath?.trim?.() ?? '') !== '') {
      binaryPath = binaryPath.trim();

      if (path.isAbsolute(binaryPath) === false && binaryPath.includes('/') === false && binaryPath.includes('\\') === false) {
        // Bare command name, allow PATH lookup
        this.#binary = binaryPath;
      } else {
        // If path starts with '~' expand to user home directory
        if (binaryPath.startsWith('~') === true) {
          binaryPath = path.join(os.homedir(), binaryPath.slice(1));
        }

        let resolved = path.resolve(binaryPath);
        let resolvedNormalised = resolved.replace(/[\\/]+$/, '');

        if (fs.existsSync(resolvedNormalised) === true && fs.statSync(resolvedNormalised).isDirectory() === true) {
          this.#binary = path.join(resolvedNormalised, binaryName);
        } else if (path.basename(resolvedNormalised).toLowerCase() === binaryName.toLowerCase()) {
          this.#binary = resolvedNormalised;
        } else {
          this.#binary = path.join(resolvedNormalised, binaryName);
        }
      }
    } else {
      this.#binary = this.#findBinary();
    }

    this.#probeBinary();
  }

  hasMinimumSupport(min = {}) {
    if (typeof this.#version !== 'string') {
      return false;
    }

    if (
      typeof min?.version === 'string' &&
      this.#version.localeCompare(min.version, undefined, {
        numeric: true,
        sensitivity: 'case',
        caseFirst: 'upper',
      }) === -1
    ) {
      return false;
    }

    // Use the same capability queries for individual checks and minimum requirements, including aliases.
    let hasAllRequired = (required, supports) => {
      return Array.isArray(required) === false || required.every((item) => supports.call(this, item) === true);
    };

    return (
      hasAllRequired(min?.encoders, this.supportsEncoder) === true &&
      hasAllRequired(min?.decoders, this.supportsDecoder) === true &&
      hasAllRequired(min?.muxers, this.supportsMuxer) === true &&
      hasAllRequired(min?.demuxers, this.supportsDemuxer) === true &&
      hasAllRequired(min?.inputProtocols, (protocol) => this.supportsProtocol(protocol, 'input')) === true &&
      hasAllRequired(min?.outputProtocols, (protocol) => this.supportsProtocol(protocol, 'output')) === true
    );
  }

  get binary() {
    return this.#binary;
  }

  get version() {
    return this.#version;
  }

  // Cache both successful and failed validation per requested codec.
  supportsHardwareEncoder(format) {
    if (format !== 'h264' && format !== 'hevc') {
      return false;
    }
    if (this.#hardware[format] === undefined) {
      this.#hardware[format] = this.#probeHardwareEncoder(format, this.#getBinaryMetadata()) ?? null;
    }
    return this.#hardware[format] !== null;
  }

  // Return independent FFmpeg options for 'h264' or 'hevc', preferring verified hardware when requested.
  // H.264 software encoding is required at startup. HEVC is optional and may return undefined.
  getVideoEncoderOptions(format, hardware = false) {
    let encoding = undefined;
    if (hardware === true && this.supportsHardwareEncoder(format) === true) {
      encoding = this.#hardware[format];
    } else if (format === 'h264') {
      encoding = SOFTWARE_H264;
    } else if (format === 'hevc' && this.supportsEncoder(SOFTWARE_HEVC.codec) === true) {
      encoding = SOFTWARE_HEVC;
    } else {
      return;
    }
    return { ...encoding, inputArguments: [...encoding.inputArguments], outputArguments: [...encoding.outputArguments] };
  }

  // Keep the encoder's thread arguments and its reservation together.
  #videoEncoder(format, hardware, tier = undefined) {
    let encoding = this.getVideoEncoderOptions(format, hardware);
    if (encoding?.codec !== SOFTWARE_H264.codec && encoding?.codec !== SOFTWARE_HEVC.codec) {
      return encoding;
    }

    let capacity = os.availableParallelism();
    let available = Math.max(1, capacity - FFmpeg.#softwareWorkers);
    if (encoding.codec === SOFTWARE_HEVC.codec) {
      // Reserve one worker per tier and split the rest 2:1 between high and medium.
      let spare = Math.max(0, capacity - 3);
      let high = Math.round(spare * 2 / 3);
      let extra = tier.id === 1 ? high : tier.id === 2 ? spare - high : 0;
      // The veryfast x265 preset uses 64-pixel coding units for wavefront rows.
      let workers = Math.min(available, 1 + extra, Math.ceil(tier.height / 64));
      let { frameRate } = tier;
      let threading = workers > 1 ? 'pools=' + workers + ':frame-threads=1:wpp=1' : 'pools=none:frame-threads=1:wpp=0';

      // x265 can assume 60 fps for a 30 fps feed. Give it the tier
      // rate for bit allocation while passthrough keeps variable frame timestamps.
      encoding.outputArguments.push(
        '-x265-params',
        threading + ':fps=' + frameRate + ':open-gop=0:scenecut=0:keyint=' + frameRate + ':min-keyint=' + frameRate,
      );
      return { ...encoding, workers };
    }

    // Leave room for a concurrent H.264 live view or recording.
    return { ...encoding, workers: Math.min(available, Math.ceil(capacity / 2)) };
  }

  #startVideo({ id, args, encoding, label }, { input, onCommand, onStderr, onVideoProgress }) {
    if (typeof onVideoProgress === 'function') {
      // FFmpeg 8.0 omits pre-mux statistics for stream copy.
      if (encoding === undefined) {
        args.unshift('-progress', 'pipe:3');
      } else {
        args.splice(args.indexOf('-map'), 0, '-stats_mux_pre:v', 'pipe:3', '-stats_mux_pre_fmt:v', '{pts},{tb}');
      }
    }
    onCommand?.(label, args);
    let handle = this.start({ id, args, media: input, onStderr, onVideoProgress });
    let workers = encoding?.workers ?? 0;
    if (workers > 0) {
      FFmpeg.#softwareWorkers += workers;
      handle.finished.then(() => {
        FFmpeg.#softwareWorkers -= workers;
      });
    }
    return handle;
  }

  // A single fragmented MP4 feeds every HAP consumer of this tier, including its recording buffer.
  startTier(options) {
    let { id, tier, hardware = false, onData } = options;
    let encoding = this.#videoEncoder('hevc', hardware, tier);
    if (encoding === undefined || typeof onData !== 'function') {
      throw new TypeError('Invalid HEVC encoder or tier output');
    }
    let { frameRate, bitrate, sound } = tier;
    let args = [
      ...this.#mediaInput(options.input, encoding),
      // FFmpeg anchors PRFT to the first mapped track. Use Opus when available
      // so missing video PTS cannot leave a mixed fragment without a clock.
      ...(sound === true ? TIER_AUDIO : []),
      '-map', '0:v:0',
      '-filter:v',
      // VAAPI needs a fixed canvas before hwupload when the source changes size.
      this.#liveFilter(
        this.#scaleFilter(tier, encoding.codec === 'hevc_vaapi' ? {} : { upscale: false, pad: false }),
        frameRate,
        encoding.filter,
      ),
      '-codec:v',
      encoding.codec,
      ...encoding.outputArguments,
      // Keep VAAPI's in-band parameter sets when they differ from the MP4 headers (#392).
      '-tag:v',
      encoding.codec === 'hevc_vaapi' ? 'hev1' : 'hvc1',
      ...this.#encoderTiming({ fps: frameRate, bitrate, peak: tier.peakBitrate ?? bitrate, intervalMs: 1000 }),
      '-movflags',
      'empty_moov+default_base_moof',
      '-frag_duration',
      String(Math.floor(1000000 / frameRate)),
      '-write_prft',
      'wallclock',
      ...MP4_OUTPUT,
    ];
    let handle = this.#startVideo({ id, args, encoding, label: 'video tier ' + tier.id }, options);
    handle.stdout.on('data', onData);
    return handle;
  }

  startLive(options) {
    let { id, ports, video, audio, target, hardware = false, transcode = false } = options;
    let { talkback, onStderr, onCommand } = options;
    let family = isIP(target.address);
    if (family === 0) {
      throw new TypeError('Invalid live video destination');
    }
    let address = family === 6 ? '[' + target.address + ']' : target.address;
    if (
      transcode === true &&
      ([video.width, video.height, video.fps, video.bitRate].some((value) => Number.isSafeInteger(value) === false || value <= 0) ||
        video.width % 2 !== 0 || video.height % 2 !== 0 ||
        video.width > 2560 || video.height > 1920 || video.fps > 30 || video.bitRate > 65535)
    ) {
      throw new RangeError('Invalid live video parameters');
    }
    let encoding = transcode === true ? this.#videoEncoder('h264', hardware) : undefined;
    let args = [
      ...this.#mediaInput(options.input, encoding),
      '-map', '0:v:0',
      ...(transcode === true
        ? [
            ...this.#h264Arguments(video, encoding),
            '-filter:v',
            this.#liveFilter(this.#scaleFilter(video), video.fps, encoding.filter),
            ...this.#encoderTiming({ fps: video.fps, bitrate: video.bitRate }),
          ]
        : [
            '-codec:v',
            'copy',
            '-fps_mode',
            'passthrough',
          ]),
      '-video_track_timescale',
      '90000',
      ...FFmpeg.#srtp(address, target, 'video', video.payloadType, video.mtu),
    ];
    if (audio !== undefined) {
      // Apple HAP R2 section 11.8.2 requires 480-sample AAC-ELD blocks.
      args.push(
        '-map', '0:a:0',
        ...(audio.codec === 'aac-eld'
          ? ['-codec:a', 'libfdk_aac', '-profile:a', 'aac_eld', '-frame_length', '480']
          : ['-codec:a', 'libopus', '-application', 'lowdelay', '-frame_duration', String(audio.packetTime)]),
        '-flags', '+global_header', '-ar', String(audio.sampleRate), '-b:a', audio.bitRate + 'k', '-ac', String(audio.channels),
        ...FFmpeg.#srtp(address, target, 'audio', audio.payloadType, 188, ports.audioControl),
      );
    }

    // Live media and return audio belong to one output, but use separate processes.
    let handles = [this.#startVideo({ id: 'live:' + id, args, encoding, label: 'live streaming' }, options)];

    if (talkback !== undefined && talkback !== null && audio !== undefined) {
      try {
        handles.push(this.startTalkback({ id, audio, ports, target, output: talkback, onCommand, onStderr }));
      } catch (error) {
        // A failed talkback setup must not leave its live process orphaned.
        handles[0].stop('SIGKILL');
        throw error;
      }
    }

    return handles;
  }

  // RTP and RTCP share the destination. Only audio binds a local return port.
  static #srtp(address, target, track, payloadType, mtu, localPort) {
    let port = target[track + 'Port'];
    let url = 'srtp://' + address + ':' + port + '?rtcpport=' + port;
    if (localPort !== undefined) {
      url += '&localrtcpport=' + localPort;
    }
    return [
      '-payload_type', payloadType, '-ssrc', target[track + 'SSRC'], '-f', 'rtp',
      '-srtp_out_suite', target[track + 'Suite'], '-srtp_out_params', target[track + 'SRTP'].toString('base64'),
      url + '&pkt_size=' + mtu,
    ];
  }

  // Modern HomeKit sends Opus directly. Standard HomeKit sends AAC-ELD over SRTP.
  supportsTalkback(source) {
    return source === 'opus' || (source === 'aac-eld' &&
      this.supportsEncoder('libfdk_aac') === true && this.supportsDecoder('libfdk_aac') === true &&
      this.supportsEncoder('libopus') === true);
  }

  startTalkback({ id, audio, ports, target, output, onCommand, onStderr }) {
    if (audio === undefined || this.supportsTalkback(audio.codec) === false) {
      throw new TypeError('Unsupported talkback conversion');
    }
    let talkArgs = [
      '-hide_banner',
      '-nostats',
      '-protocol_whitelist',
      'pipe,udp,rtp',
      '-f',
      'sdp',
      // HomeKit sends microphone audio only during Talk; idle is not EOF.
      '-listen_timeout',
      '0',
      '-codec:a',
      audio.codec === 'aac-eld' ? 'libfdk_aac' : 'libopus',
      '-i',
      'pipe:0',
      '-map',
      '0:a',
      '-codec:a', 'libopus', '-application', 'lowdelay', '-ac', '2', '-ar', '48k',
      '-f',
      'data',
      'pipe:1',
    ];

    // MediaMuxer forwards encrypted HomeKit audio to this loopback receiver.
    let loopback = isIP(target.address) === 6 ? 'IN IP6 ::1' : 'IN IP4 127.0.0.1';
    let sdp = [
      'v=0',
      'o=- 0 0 ' + loopback,
      's=HomeKit Audio Talkback',
      'c=' + loopback,
      't=0 0',
      'm=audio ' + ports.talkback + ' RTP/AVP ' + audio.payloadType,
      'b=AS:' + audio.bitRate,
      'a=ptime:' + audio.packetTime,
      'a=rtpmap:' +
        audio.payloadType +
        (audio.codec === 'aac-eld' ? ' MPEG4-GENERIC/' : ' opus/') +
        audio.sampleRate +
        '/' +
        audio.channels,
      'a=fmtp:' +
        audio.payloadType +
        (audio.codec === 'aac-eld'
          ? ' profile-level-id=1;mode=AAC-hbr;sizelength=13;indexlength=3;indexdeltalength=3;config=F8F0212C00BC00'
          : ' minptime=10;useinbandfec=1'),
      'a=crypto:1 ' + target.audioSuite + ' inline:' + target.audioSRTP.toString('base64'),
    ].join('\r\n');

    onCommand?.('talkback', talkArgs);
    return this.start({ id: 'talk:' + id, args: talkArgs, input: sdp, output, onStderr });
  }

  startRecording(options) {
    let { id, video, sourceVideo, includeAudio = true, hardware = false } = options;
    let encoding = this.#videoEncoder('h264', hardware);
    // Fix one canvas for the entire fragmented MP4. Use the source size when
    // it fits the selected bounds, retaining the selected size for unknown input.
    let { width, height } = video;
    if (
      Number.isSafeInteger(sourceVideo?.width) === true && sourceVideo.width >= 2 && sourceVideo.width <= width &&
      Number.isSafeInteger(sourceVideo.height) === true && sourceVideo.height >= 2 && sourceVideo.height <= height
    ) {
      width = sourceVideo.width - sourceVideo.width % 2;
      height = sourceVideo.height - sourceVideo.height % 2;
    }
    let args = [
      ...this.#mediaInput(options.input, encoding),
      '-map', '0:v:0',
      ...this.#h264Arguments(video, encoding),
      // The Pi's V4L2 encoder needs extra capture buffers for sustained HKSV output.
      ...(encoding.codec === 'h264_v4l2m2m' ? ['-num_capture_buffers', '32'] : []),
      '-filter:v',
      this.#scaleFilter({ width, height }, { flags: 'bilinear', upscale: false }) + ',' + encoding.filter,
      ...this.#encoderTiming({ fps: video.fps, bitrate: Math.round(video.bitRate * 2), intervalMs: video.iFrameInterval }),
      '-video_track_timescale',
      '90000',
      '-movflags',
      'frag_keyframe+empty_moov+default_base_moof',
      ...(includeAudio === true ? RECORDING_AUDIO : []),
      ...MP4_OUTPUT,
    ];

    return this.#startVideo({ id: 'record:' + id, args, encoding, label: 'recording' }, options);
  }

  async *fragments(handle, signal = undefined) {
    // Readable backpressure bounds queued stdout data. Retain views into chunks
    // until one initialisation segment or moof/mdat fragment is complete, copying
    // payload bytes only once at yield. Process exit does not discard its remaining stdout.
    let header = Buffer.allocUnsafe(16);
    let headerSize = 8;
    let headerUsed = 0;
    let remaining = 0;
    let boxType = undefined;
    let parts = [];
    let bytes = 0;

    for await (let chunk of handle.stdout) {
      if (signal?.aborted === true) {
        return;
      }

      let offset = 0;

      while (offset < chunk.length) {
        if (remaining === 0) {
          // Headers can span stdout chunks; size 1 extends the header to 16 bytes.
          let count = Math.min(headerSize - headerUsed, chunk.length - offset);
          chunk.copy(header, headerUsed, offset, offset + count);
          offset += count;
          headerUsed += count;

          if (headerUsed < headerSize) {
            continue;
          }

          let size = header.readUInt32BE(0);
          if (size === 1 && headerSize === 8) {
            headerSize = 16;
            continue;
          }

          size = size === 1 ? Number(header.readBigUInt64BE(8)) : size;
          if (Number.isSafeInteger(size) !== true || size < headerSize || size > 32 * 1024 * 1024 || bytes + size > 32 * 1024 * 1024) {
            throw new RangeError('Invalid or oversized fragmented MP4 box');
          }

          // The header buffer is reused; retain a copy beside zero-copy payload views.
          boxType = header.subarray(4, 8).toString();
          parts.push(Buffer.from(header.subarray(0, headerSize)));
          bytes += size;
          remaining = size - headerSize;
          headerUsed = 0;
          headerSize = 8;
        }

        let count = Math.min(remaining, chunk.length - offset);
        if (count > 0) {
          parts.push(chunk.subarray(offset, offset + count));
        }
        offset += count;
        remaining -= count;

        // Initialisation ends at moov; a media fragment ends at its mdat.
        if (remaining === 0 && (boxType === 'moov' || boxType === 'mdat')) {
          let segment = Buffer.concat(parts, bytes);
          yield boxType === 'moov' ? FFmpeg.#recordingInitialisation(segment) : segment;
          parts = [];
          bytes = 0;
        }
      }
    }

    // HomeKit may stop in the middle of an mdat. Only unexpected truncation is an error.
    if (signal?.aborted !== true && (remaining !== 0 || headerUsed !== 0 || (bytes !== 0 && boxType !== 'mfra'))) {
      throw new Error('Truncated fragmented MP4 output');
    }
  }

  supportsEncoder(encoder) {
    // Compiled encoder support does not guarantee the required hardware is available.
    return this.#features.encoders?.includes(encoder) === true;
  }

  supportsDecoder(decoder) {
    // An unavailable capability list means support could not be confirmed.
    return this.#features.decoders?.includes(decoder) === true;
  }

  supportsMuxer(muxer) {
    // FFmpeg may list multiple names for a format on a single capability row.
    return this.#features.muxers?.some((names) => names.split(',').includes(muxer) === true) === true;
  }

  supportsDemuxer(demuxer) {
    return this.#features.demuxers?.some((names) => names.split(',').includes(demuxer) === true) === true;
  }

  // Protocol support is directional: output-only support cannot satisfy a media input.
  supportsProtocol(protocol, direction = 'input') {
    return this.#features.protocols?.includes(direction + ':' + protocol) === true;
  }

  // Decode a retained H.264 or HEVC range, a single HEVC picture in MP4 or a JPEG.
  // Fit the complete image to the requested HomeKit canvas when supplied.
  // Returns a JPEG Buffer; an optional AbortSignal cancels only this conversion.
  // Rejects invalid input, cancellation, timeout, failed or incomplete output.
  async convertToJpeg(data, { format = 'h264', width, height, signal } = {}) {
    // Reject oversized input and cancellation before allocating a child process.
    if (Buffer.isBuffer(data) !== true || data.length === 0 || data.length > FRAME_MAX_BYTES) {
      throw new TypeError('Snapshot conversion requires a nonempty buffer of at most 8 MiB');
    }
    if (['h264', 'hevc', 'mov', 'mjpeg'].includes(format) === false) {
      throw new TypeError('Invalid snapshot format');
    }
    let resize = width !== undefined || height !== undefined;
    if (resize === true && [width, height].every((size) => Number.isInteger(size) && size >= 2 && size <= 4096) === false) {
      throw new TypeError('Invalid snapshot dimensions');
    }
    signal?.throwIfAborted();

    // Decode in presentation order through EOF rather than returning the older
    // initial IDR. Multipart JPEG supplies explicit lengths, avoiding marker
    // guesses inside compressed image data or buffering the entire output.
    let session = this.start({
      input: data,
      args: [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-xerror',
        '-threads',
        '1',
        '-max_pixels',
        '16777216',
        '-protocol_whitelist',
        'pipe',
        '-f',
        format,
        '-i',
        'pipe:0',
        '-map',
        '0:v:0',
        '-an',
        '-sn',
        '-dn',
        ...(resize === true ? ['-filter:v', this.#scaleFilter({ width, height }, { flags: 'bilinear' }) + ',format=yuvj444p'] : []),
        '-c:v',
        'mjpeg',
        '-threads',
        '1',
        '-q:v',
        '2',
        '-fps_mode',
        'passthrough',
        '-f',
        'mpjpeg',
        '-boundary_tag',
        'ffmpeg',
        'pipe:1',
      ],
    });

    // Cancellation and the deadline belong to this conversion only. Preserve
    // the first stop reason and let the process manager await pipe closure.
    let failure = undefined;
    let abort = () => {
      failure ??= new Error('Snapshot conversion cancelled');
      session.stop('SIGKILL');
    };
    let timer = timers.setTimeout(() => {
      failure ??= new Error('Snapshot conversion timed out');
      session.stop('SIGKILL');
    }, FRAME_CONVERSION_TIMEOUT_MS);
    signal?.addEventListener('abort', abort, { once: true });
    // A synchronous process-start listener could have cancelled the caller
    // before our abort listener was attached.
    if (signal?.aborted === true) {
      abort();
    }

    // Headers and JPEG bodies can span multiple stdout chunks. Retain only
    // the unfinished part and the most recently completed image.
    let header = Buffer.alloc(0);
    let chunks = [];
    let remaining = 0;
    let total = 0;
    let picture = undefined;

    try {
      for await (let chunk of session.stdout) {
        // Bound total conversion output as well as each individual image,
        // since a small encoded input can expand into many decoded frames.
        total += chunk.length;
        if (total > FRAME_MAX_OUTPUT_BYTES) {
          throw new Error('JPEG conversion output exceeds limit');
        }

        while (chunk.length > 0) {
          if (remaining === 0) {
            // Join only an incomplete header to the next chunk. Everything
            // after the blank line belongs to the length-delimited JPEG body.
            let combined = header.length === 0 ? chunk : Buffer.concat([header, chunk]);
            let end = combined.indexOf('\r\n\r\n');
            if (end < 0) {
              if (combined.length > 1024) {
                throw new Error('Invalid JPEG conversion header');
              }
              header = combined;
              break;
            }

            let metadata = combined.subarray(0, end).toString('ascii');
            // Validate the declared length before retaining any image payload.
            let size = /(?:^|\r\n)Content-length: ([0-9]+)(?:\r\n|$)/i.exec(metadata);
            remaining = Number(size?.[1]);
            if (end > 1024 || Number.isSafeInteger(remaining) !== true || remaining <= 0 || remaining > FRAME_MAX_BYTES) {
              throw new Error('Invalid JPEG conversion frame size');
            }
            header = Buffer.alloc(0);
            chunks = [];
            chunk = combined.subarray(end + 4);
          }

          // Consume this image's remaining bytes, leaving any following header
          // in the same chunk for the next iteration. Copy the body only once.
          let length = Math.min(remaining, chunk.length);
          chunks.push(chunk.subarray(0, length));
          remaining -= length;
          chunk = chunk.subarray(length);
          if (remaining === 0) {
            // Replacing the previous image keeps the final presentation frame
            // without accumulating all JPEGs. Require JPEG start/end markers.
            picture = Buffer.concat(chunks);
            chunks = [];
            if (picture[0] !== 0xff || picture[1] !== 0xd8 || picture.at(-2) !== 0xff || picture.at(-1) !== 0xd9) {
              throw new Error('Invalid JPEG conversion frame');
            }
          }
        }
      }

      // Even a complete earlier image cannot turn a cancelled, truncated or
      // failed decode into success. Await closure before releasing its owner.
      let result = await session.finished;
      if (failure !== undefined) {
        throw failure;
      }
      // A clean multipart stream ends at the next boundary with no pending
      // image bytes. Missing framing must not return an older complete image.
      if (
        result.state !== FFmpeg.SESSION_STATE.EXITED ||
        result.expected === true ||
        result.code !== 0 ||
        picture === undefined ||
        remaining !== 0 ||
        header.toString('ascii') !== '\r\n--ffmpeg\r\n'
      ) {
        throw new Error('Snapshot conversion failed');
      }
      return picture;
    } finally {
      // Parser failures also retire this child. Remove our timer/listener and
      // await cleanup before returning or propagating an error to the caller.
      timers.clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (session.active === true) {
        session.stop('SIGKILL');
      }
      await session.finished;
    }
  }

  // Stdin receives a live media pipe, a finite buffer or talkback SDP. Stdout may feed a caller-owned writable.
  // Reusing an id replaces its older processes only after successful spawn; omitting it starts independently.
  start({ id, args = [], media, input = undefined, output = undefined, onStderr, onVideoProgress } = {}) {
    if (this.#shutdown !== undefined) {
      throw new Error('FFmpeg instance has been shut down');
    }

    id ??= Symbol('ffmpeg');
    let label = typeof id === 'symbol' ? id.description : String(id);

    let stdio = typeof onVideoProgress === 'function' ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'];
    let child = child_process.spawn(this.#binary, args, { stdio, env: process.env });

    // Only video packets count as progress. Convert their pre-mux PTS to
    // the input's 90 kHz clock. Copy sessions report cumulative frame counts.
    if (typeof onVideoProgress === 'function') {
      let partial = '';
      let frames = 0;
      child.stdio[3].on('data', (chunk) => {
        let lines = (partial + chunk.toString('ascii')).split('\n');
        partial = lines.pop().slice(-64);
        for (let line of lines) {
          let count = /^frame=\s*(\d+)\s*$/.exec(line);
          if (count !== null) {
            onVideoProgress(Number(count[1]));
            continue;
          }
          let match = /^(-?\d+),(\d+)\/(\d+)\r?$/.exec(line);
          if (match !== null && Number(match[2]) > 0 && Number(match[3]) > 0) {
            let pts = Math.round((Number(match[1]) * Number(match[2]) * 90000) / Number(match[3]));
            onVideoProgress(++frames, Number.isSafeInteger(pts) === true ? pts : undefined);
          }
        }
      });
    }

    // Keep lifecycle outcome fields together; expose only snapshots when completion is reported.
    let lifecycle = { state: FFmpeg.SESSION_STATE.STARTING, expected: false, error: undefined };
    let shutdownTimer = undefined;
    let shutdownSignal = undefined;
    let completion = Promise.withResolvers();

    let setState = (nextState) => {
      // Update before notifying listeners; repeated requests must not emit duplicate transitions.
      if (lifecycle.state !== nextState) {
        let previousState = lifecycle.state;
        lifecycle.state = nextState;

        if (nextState === FFmpeg.SESSION_STATE.STOPPING) {
          // Detach only this process. A replacement may share the destination.
          if (output !== undefined) {
            child.stdout.unpipe(output);
          }
        }

        this.emit(FFmpeg.SESSION_EVENT.STATE_CHANGED, session, { state: lifecycle.state, previousState });
      }
    };

    // Keep history on the returned handle, so registry cleanup or replacement cannot lose failure details.
    let diagnosticHistory = '';
    let stderrDecoder = new StringDecoder('utf8');

    let appendDiagnostics = (text) => {
      diagnosticHistory = (diagnosticHistory + text).slice(-MAX_DIAGNOSTIC_CHARACTERS);
    };

    let stop = (signal = 'SIGTERM', timeout = SHUTDOWN_TIMEOUT_MS, expected = true) => {
      // Timeout is the grace period in milliseconds; repeated stops share the completion promise.
      // SIGKILL can still accelerate an existing graceful stop.
      if (lifecycle.state === FFmpeg.SESSION_STATE.EXITED || lifecycle.state === FFmpeg.SESSION_STATE.FAILED) {
        return completion.promise;
      }

      if (Number.isFinite(timeout) === false || timeout < 0) {
        throw new RangeError('FFmpeg shutdown timeout must be a nonnegative number');
      }

      if (lifecycle.state === FFmpeg.SESSION_STATE.STOPPING && (signal !== 'SIGKILL' || shutdownSignal === 'SIGKILL')) {
        return completion.promise;
      }

      // Rejected or unsuccessful signals must not change lifecycle intent or arm forced termination.
      if (child.kill(signal) === false) {
        return completion.promise;
      }

      lifecycle.expected = expected;
      shutdownSignal = signal;
      timers.clearTimeout(shutdownTimer);

      if (signal !== 'SIGKILL') {
        // Escalate if FFmpeg ignores graceful termination; finish only when the child closes.
        shutdownTimer = timers.setTimeout(() => {
          stop('SIGKILL', SHUTDOWN_TIMEOUT_MS, lifecycle.expected);
        }, timeout);
      }

      // Notify after scheduling and signalling, so listeners can safely request an immediate force-stop.
      if (lifecycle.state === FFmpeg.SESSION_STATE.STARTING || lifecycle.state === FFmpeg.SESSION_STATE.RUNNING) {
        setState(FFmpeg.SESSION_STATE.STOPPING);
      }

      return completion.promise;
    };

    let session = {
      // State describes the process; finished resolves after the process and its pipes have closed.
      get state() {
        return lifecycle.state;
      },

      // Check this process, rather than another active replacement sharing its registry key.
      get active() {
        return lifecycle.state === FFmpeg.SESSION_STATE.STARTING || lifecycle.state === FFmpeg.SESSION_STATE.RUNNING;
      },

      finished: completion.promise,
      stdout: child.stdio[1],
      // A live input must stop on backpressure instead of growing an unbounded microphone queue.
      write: (data) => session.active === true && child.stdin.writable === true && child.stdin.write(data),

      get diagnosticLines() {
        // Return a fresh snapshot of recent nonempty lines, including unfinished output and startup errors.
        // Character limits may truncate the oldest line; the retained handle keeps diagnostics available after exit.
        return diagnosticHistory
          .split(/[\r\n]+/)
          .map((line) => line.trim())
          .filter((line) => line !== '')
          .slice(-MAX_DIAGNOSTIC_LINES);
      },

      stop: (signal, timeout) => stop(signal, timeout),
    };

    child?.stderr?.on?.('data', (data) => {
      // Stream chunks may split UTF-8 characters and lines; decode before retaining the bounded tail.
      appendDiagnostics(stderrDecoder.write(Buffer.isBuffer(data) === true ? data : Buffer.from(data)));
      onStderr?.(data);
    });

    child?.stderr?.on?.('end', () => {
      appendDiagnostics(stderrDecoder.end());
    });

    child.once('spawn', () => {
      // A stop requested before spawn must not transition back to running.
      if (lifecycle.state !== FFmpeg.SESSION_STATE.STARTING) {
        return;
      }

      setState(FFmpeg.SESSION_STATE.RUNNING);

      // A state listener may already have stopped this process.
      if (session.active === false) {
        return;
      }

      // Replace only after successful spawn; failed replacements leave the previous process available.
      for (let [existing, existingId] of this.#sessions) {
        // Map insertion order identifies older requests; never stop a newer pending replacement.
        if (existing === session) {
          break;
        }

        if (existingId === id) {
          existing.stop();
        }
      }

      // A successful active spawn is not confirmation that FFmpeg is ready to deliver media.
      if (session.active === true) {
        this.emit(FFmpeg.SESSION_EVENT.STARTED, session);
      }
    });

    child.on('error', (error) => {
      lifecycle.error = error;
      let startupFailure = child.pid === undefined;

      // Spawn and signal errors share diagnostics; completion is reported once, after pipes close.
      let message =
        (startupFailure === true ? 'Failed to start ffmpeg session "' : 'Error in ffmpeg session "') +
        label +
        '". Error was "' +
        String(error?.message || error) +
        '"';
      appendDiagnostics('\n' + message + '\n');

      if (startupFailure === true) {
        setState(FFmpeg.SESSION_STATE.FAILED);
      }

      onStderr?.(message);
    });

    child.once('exit', (code, signal) => {
      timers.clearTimeout(shutdownTimer);
      setState(
        lifecycle.expected === true || (code === 0 && signal === null && lifecycle.error === undefined)
          ? FFmpeg.SESSION_STATE.EXITED
          : FFmpeg.SESSION_STATE.FAILED,
      );
    });

    child.once('close', (code, signal) => {
      // Exit or spawn failure already set the final state; close guarantees final stderr has been drained.
      timers.clearTimeout(shutdownTimer);
      if (output !== undefined) {
        child.stdout.unpipe(output);
      }
      this.#sessions.delete(session);

      // Both finished and complete share one outcome; expected distinguishes requested shutdown from failure.
      let result = { ...lifecycle, code, signal };
      completion.resolve(result);
      this.emit(FFmpeg.SESSION_EVENT.COMPLETE, session, result);
    });

    for (let i = 0; i < child.stdio.length; i++) {
      child?.stdio?.[i]?.on?.('error', (error) => {
        // Writes can race with normal shutdown; keep expected broken-pipe errors silent.
        if (error?.code === 'EPIPE') {
          return;
        }

        lifecycle.error = error;
        let message = 'Error on ffmpeg session "' + label + '" pipe ' + i + '. Error was "' + String(error?.message || error) + '"';
        appendDiagnostics('\n' + message + '\n');
        onStderr?.(message);
      });
    }

    // Register before attaching pipes so setup failure or a reentrant shutdown still owns this process.
    this.#sessions.set(session, id);

    try {
      media?.attach(child.stdin);
      if (input !== undefined) {
        // Raw media and SDP are finite; ending stdin lets FFmpeg finish reading.
        if (typeof input !== 'string' && Buffer.isBuffer(input) !== true) {
          throw new TypeError('FFmpeg input must be a string or buffer');
        }
        child.stdin.end(input);
      }
      if (output !== undefined && session.active === true) {
        if (typeof output?.write !== 'function') {
          throw new TypeError('FFmpeg output must be a writable stream');
        }
        // Natural exit must drain final output. Requested stop only unpipes;
        // it never destroys or ends a destination owned by the caller.
        child.stdout.pipe(output);
      }
    } catch (error) {
      lifecycle.error = error;
      appendDiagnostics(
        '\nFailed to attach ffmpeg session "' + label + '" media pipes. Error was "' + String(error?.message || error) + '"',
      );
      // Setup failure still owns this process and is an unexpected termination.
      stop('SIGKILL', SHUTDOWN_TIMEOUT_MS, false);
    }

    return session;
  }

  // Shutdown is terminal: it rejects new starts and waits for retired processes as well as current ones.
  shutdown(signal = 'SIGKILL', timeout = SHUTDOWN_TIMEOUT_MS) {
    if (this.#shutdown === undefined) {
      this.#shutdown = Promise.withResolvers();
      Promise.all([...this.#sessions.keys()].map(async (session) => session.stop(signal, timeout))).then(
        this.#shutdown.resolve,
        this.#shutdown.reject,
      );
    }

    return this.#shutdown.promise;
  }

  #mediaInput(input, encoding) {
    // With nofillin, a duration limit alone can leave video-only recordings
    // probing until HomeKit times out.
    return [
      '-hide_banner',
      '-nostats',
      ...(encoding?.inputArguments ?? []),
      '-probesize', '32',
      '-analyzeduration',
      '200000',
      '-copyts',
      '-fflags',
      // Stream copy needs the demuxer to infer decode times from variable-rate pictures.
      encoding !== undefined ? '+discardcorrupt+genpts+nofillin' : '+discardcorrupt+genpts',
      '-flags', 'low_delay',
      '-itsoffset', String(-input.leadSeconds),
      '-f', 'nut', '-i', 'pipe:0',
    ];
  }

  // Preserve variable PTS on all encoders. Fragmented MP4 also needs timed
  // keyframes when the source slows down. Allow one tick for rounding.
  #encoderTiming({ fps, bitrate, peak, intervalMs }) {
    let gop = intervalMs === undefined ? 15 : Math.max(1, Math.round((fps * intervalMs) / 1000));
    let interval = intervalMs === undefined || intervalMs === 1000 ? '' : '*' + intervalMs / 1000;
    return [
      ...VIDEO_ENCODER_TIMING,
      ...(intervalMs === undefined ? [] : ['-force_key_frames:v', 'expr:gte(t+1/90000,n_forced' + interval + ')']),
      peak === undefined ? '-g:v' : '-g',
      String(gop),
      '-b:v',
      bitrate + 'k',
      '-maxrate',
      (peak ?? bitrate) + 'k',
      '-bufsize',
      (peak ?? bitrate * 2) + 'k',
    ];
  }

  #liveFilter(scale, frameRate, format) {
    // Register 0 holds the next deadline in frame intervals. Accept up to a quarter
    // frame early without advancing the clock faster, and rebase after slower input.
    let position = '(t-start_t)*' + frameRate;
    let cadence = 'select=\'if(lt(' + position + ',ld(0)-0.25),0,st(0,max(ld(0),' + position + ')+1);1)\'';
    return cadence + ',' + scale + ',' + format;
  }

  // Standard HKSV keeps a fixed canvas if the source shrinks mid-clip.
  // Modern tiers other than VAAPI use the first scaled picture to set the encoder dimensions.
  #scaleFilter({ width, height }, { flags, upscale = true, pad = true } = {}) {
    let size = upscale === true
      ? 'w=' + width + ':h=' + height
      : 'w=min(iw\\,' + width + '):h=min(ih\\,' + height + ')';
    if (pad === false && height > 360 && width * 9 === height * 16) {
      // Reserve the full tier for HD even when Google starts with a 640x360 preview.
      // Other inputs stay within their native width and the tier height.
      size = 'w=if(eq(iw\\,640)*eq(ih\\,360)\\,' + width + '\\,min(iw\\,' + width + ')):h=' + height;
    }
    return (
      'scale=' + size +
      (flags === undefined ? '' : ':flags=' + flags) +
      ':force_original_aspect_ratio=decrease:force_divisible_by=2' +
      (pad === true ? ',pad=' + width + ':' + height + ':(ow-iw)/2:(oh-ih)/2' : '') +
      ',setsar=1'
    );
  }

  #h264Arguments(video, encoding) {
    // V4L2 expects numeric profiles and omits the explicit level used elsewhere.
    return [
      '-codec:v',
      encoding.codec,
      '-profile:v',
      encoding.codec === 'h264_v4l2m2m' ? { baseline: '66', main: '77', high: '100' }[video.profile] : video.profile,
      ...(encoding.codec === 'h264_v4l2m2m' ? [] : ['-level:v', video.level]),
      ...encoding.outputArguments,
      ...(encoding.workers > 0 ? ['-threads:v', String(encoding.workers)] : []),
    ];
  }

  static #recordingInitialisation(data) {
    // Add an explicit zero-offset audio edit and default AAC roll group to stop
    // Apple inferring extra priming that shortens playable audio and lets it
    // run ahead of video. FFmpeg already accounts for startup padding on the
    // common A/V timeline. Only the initialisation metadata is changed;
    // encoded media and timestamps stay intact.
    let additions = [];
    let count = 0;
    let fragmented = false;
    let populatedChunks = false;
    let scan = (start, end, parent = '', depth = 0) => {
      let aac = false;
      let conflict = undefined;
      let growth = 0;
      let mediaStart = end;
      while (start < end) {
        // Bound the moov/trak/mdia/minf/stbl walk before reading any child.
        if (depth > 5 || ++count > 4096 || end - start < 8) {
          throw new RangeError('Invalid recording MP4 initialisation');
        }
        let size = data.readUInt32BE(start);
        let headerSize = size === 1 ? 16 : 8; // Size 1 introduces a 64-bit extended size.
        // Truncated extended headers leave size=1; reject them and EOF-sized boxes below.
        size = headerSize === 16 && end - start >= 16 ? Number(data.readBigUInt64BE(start + 8)) : size;
        if (Number.isSafeInteger(size) !== true || size < headerSize || size > end - start) {
          throw new RangeError('Invalid recording MP4 initialisation box');
        }
        let type = data.toString('ascii', start + 4, start + 8);
        let payload = start + headerSize;
        let length = size - headerSize;
        if (RECORDING_CONTAINERS.has(type) === true) {
          let extra = scan(payload, start + size, type, depth + 1);
          growth += extra;
          if (extra > 0) {
            // The reader caps headers at 32 MiB: even extended sizes fit in
            // their low 32 bits. Preserve the zero high word and header format.
            data.writeUInt32BE(size + extra, start + (headerSize === 16 ? 12 : 0));
          }
        } else if (type === 'stsd' && length >= 16) {
          // The recording command fixes the codec to AAC-LC. Locate its mp4a
          // sample entry without assuming a track number or changing video.
          aac ||= data.readUInt32BE(payload + 4) === 1 && data.toString('ascii', payload + 12, payload + 16) === 'mp4a';
        }
        // Both table forms place their group type or entry count after version/flags.
        if (parent === 'stbl' && RECORDING_TABLES.has(type) === true) {
          if (length < 8) {
            throw new RangeError('Truncated recording MP4 ' + type);
          }
          if (type === 'stco' || type === 'co64') {
            populatedChunks ||= data.readUInt32BE(payload + 4) !== 0;
          } else {
            let group = data.toString('ascii', payload + 4, payload + 8);
            if (group === 'roll' || group === 'prol') {
              conflict = 'sample groups';
            }
          }
        } else if (parent === 'trak' && type === 'edts') {
          conflict = 'edit list';
        }
        fragmented ||= parent === 'moov' && type === 'mvex';
        if (parent === 'trak' && type === 'mdia') {
          mediaStart = start; // Put edts before mdia, after the existing track header.
        }
        start += size;
      }
      if ((parent === 'stbl' && aac === true) || (parent === 'trak' && growth > 0)) {
        // Never overwrite delay metadata. The track gets timing; its table gets decoder pre-roll.
        if (conflict !== undefined) {
          throw new Error('Unexpected AAC recording ' + conflict);
        }
        let metadata = parent === 'stbl' ? RECORDING_AAC_GROUP : RECORDING_AAC_EDIT;
        additions.push({ offset: parent === 'stbl' ? end : mediaStart, data: metadata });
        growth += metadata.length;
      }
      return growth; // Positive growth marks an AAC table for its enclosing track.
    };
    let result = scan(0, data.length);
    // Growing moov requires mvex and empty absolute chunk-offset tables.
    if (result > 0 && (fragmented === false || populatedChunks === true)) {
      throw new Error('Expected an empty fragmented recording initialisation');
    }
    if (data.length + result > 32 * 1024 * 1024) {
      throw new RangeError('Recording MP4 initialisation exceeds segment limit');
    }
    let parts = [];
    let offset = 0;
    for (let addition of additions.sort((left, right) => left.offset - right.offset)) {
      parts.push(data.subarray(offset, addition.offset), addition.data);
      offset = addition.offset;
    }
    parts.push(data.subarray(offset));
    return Buffer.concat(parts, data.length + result);
  }

  // Validate binary, extract version + feature flags
  #probeBinary() {
    if ((this.#binary.includes('/') === true || this.#binary.includes('\\') === true) && fs.existsSync(this.#binary) === false) {
      // Specified binary path does not exist
      return;
    }

    let binaryMetadata = this.#getBinaryMetadata();
    let identity = JSON.stringify(binaryMetadata);
    let cached = FFmpeg.#capabilityCache.get(binaryMetadata?.[0]);
    if (cached !== undefined && cached.identity === identity) {
      this.#version = cached.version;
      this.#features = cached.features;
      return;
    }

    // Capability discovery is synchronous during setup, so a stalled binary must be forcibly bounded.
    let versionOutput = child_process.spawnSync(this.#binary, ['-version'], {
      env: process.env,
      timeout: BINARY_PROBE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });

    if (versionOutput?.error !== undefined || versionOutput?.stdout === null || versionOutput.status !== 0) {
      // Failed to execute specified binary with -version command
      return;
    }

    let stdout = String(versionOutput.stdout);
    let match = stdout.match(/^ffmpeg version\s+([0-9]+(?:\.[0-9]+)*)(?:[-\s]|$)/i);
    if ((match?.[1] ?? '') !== '') {
      this.#version = match[1];
    }

    // Failed queries remain retryable rather than caching an incomplete capability set.
    let complete = true;

    // Helper function to parse feature lists with different regex patterns
    let parseFeatures = (command, regex) => {
      let output = child_process.spawnSync(this.#binary, [command], {
        env: process.env,
        timeout: BINARY_PROBE_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      });

      if (output?.error !== undefined || output?.stdout === null || output?.stdout === undefined || output.status !== 0) {
        complete = false;
        return [];
      }

      let features = [];
      let section = '';
      for (let line of String(output.stdout).split('\n')) {
        // FFmpeg lists protocol inputs and outputs separately; preserve that distinction.
        if (command === '-protocols' && /^(Input|Output):$/.test(line.trim()) === true) {
          section = line.trim().slice(0, -1).toLowerCase() + ':';
        }
        let m = line.match(regex);
        if ((m?.[1] ?? '') !== '') {
          features.push(section + m[1]);
        }
      }

      return features;
    };

    // Cache optional bitstream filter support alongside the codec and protocol lists.
    this.#features.encoders = parseFeatures('-encoders', /^\s*[A-Z.]+\s+([^\s]+)/);
    this.#features.decoders = parseFeatures('-decoders', /^\s*[A-Z.]+\s+([^\s]+)/);
    this.#features.muxers = parseFeatures('-muxers', /^\s*[E][A-Z.]*\s+([^\s]+)/);
    this.#features.demuxers = parseFeatures('-demuxers', /^\s*D[A-Z.]*\s+([^\s]+)/);
    this.#features.protocols = parseFeatures('-protocols', /^\s+([a-z0-9_]+)\s*$/);

    // Capabilities stay private and are not mutated after discovery. Synchronous
    // setup prevents another constructor from observing a partially filled entry.
    if (binaryMetadata !== undefined && typeof this.#version === 'string' && complete === true) {
      if (FFmpeg.#capabilityCache.has(binaryMetadata[0]) !== true && FFmpeg.#capabilityCache.size >= CAPABILITY_CACHE_CAPACITY) {
        FFmpeg.#capabilityCache.delete(FFmpeg.#capabilityCache.keys().next().value);
      }
      FFmpeg.#capabilityCache.set(binaryMetadata[0], { identity, version: this.#version, features: this.#features });
    }
  }

  #getBinaryMetadata() {
    // Resolve bare commands using executable PATH entries, not merely the first
    // existing filename. Without a verifiable identity, capability discovery is not cached.
    try {
      let executable = this.#binary;
      if (executable.includes('/') === false && executable.includes('\\') === false) {
        executable = (process.env.PATH ?? '')
          .split(path.delimiter)
          .map((directory) => path.resolve(directory, this.#binary))
          .find((file) => {
            try {
              fs.accessSync(file, fs.constants.X_OK);
              return fs.statSync(file).isFile() === true;
            } catch {
              return false;
            }
          });
        if (executable === undefined) {
          return undefined;
        }
      }
      let stat = fs.statSync(executable);
      return Number.isFinite(stat.size) === true && Number.isFinite(stat.mtimeMs) === true && Number.isFinite(stat.ino) === true
        ? [executable, stat.size, stat.mtimeMs, stat.ino]
        : undefined;
    } catch {
      return undefined;
    }
  }

  #discoverHardwareEncoders(format) {
    let platform = os.platform();
    let renderDevices = [];
    let videoEncoder = undefined;
    let isPi = false;

    if (platform === 'linux') {
      try {
        isPi = fs.readFileSync('/sys/firmware/devicetree/base/model', 'utf8').startsWith('Raspberry Pi') === true;
      } catch {
        // Most non-Pi hosts do not expose device-tree metadata.
      }

      if (isPi === false) {
        try {
          renderDevices = fs
            .readdirSync('/dev/dri')
            .filter((name) => /^renderD\d+$/.test(name) === true)
            .sort()
            .slice(0, 8)
            .map((name) => '/dev/dri/' + name)
            .filter((device) => {
              try {
                fs.accessSync(device, fs.constants.R_OK | fs.constants.W_OK);
                return true;
              } catch {
                return false;
              }
            });
        } catch {
          // Missing or inaccessible render nodes cannot enable QSV or VAAPI.
        }
      }

      if (format === 'h264' && this.supportsEncoder('h264_v4l2m2m') === true) {
        try {
          videoEncoder = fs.readdirSync('/sys/class/video4linux').find((device) => {
            if (/^video\d+$/.test(device) === false) {
              return false;
            }

            try {
              let name = fs.readFileSync('/sys/class/video4linux/' + device + '/name', 'utf8').trim();
              if ((isPi === true ? name === 'bcm2835-codec-encode' : /encode/i.test(name) === true) === false) {
                return false;
              }

              fs.accessSync('/dev/' + device, fs.constants.R_OK | fs.constants.W_OK);
              return true;
            } catch {
              return false;
            }
          });
        } catch {
          // Camera/decoder nodes and missing encoder metadata are not encoding capabilities.
        }
      }
    }

    // Keep backend-specific device arguments and tuning together. Probe the same filter
    // and encoder settings that will be used when the output starts.
    let candidates = [];
    let hevc = format === 'hevc';
    let add = (backend, filter, inputArguments, outputArguments, preset) => {
      let codec = format + '_' + backend;
      if (this.supportsEncoder(codec) === true) {
        candidates.push({
          codec,
          filter,
          inputArguments,
          outputArguments: preset === undefined ? outputArguments : ['-preset', preset, '-bf', '0', ...outputArguments],
          preset,
        });
      }
    };

    // Keep QSV from holding earlier pictures while it waits for more input during a camera stall.
    let qsvOutput = ['-async_depth', '1'];
    if (platform === 'darwin') {
      add('videotoolbox', 'format=yuv420p', [], hevc === true ? ['-allow_sw', '0', '-realtime', '1', '-bf', '0'] : ['-realtime', 'true']);
    } else if (platform === 'win32' || (platform === 'linux' && isPi === false)) {
      if (platform === 'win32') {
        add('qsv', 'format=nv12', [], qsvOutput, 'veryfast');
      }
      add('nvenc', 'format=yuv420p', [], ['-tune', 'll', '-zerolatency', '1'], 'p4');
      for (let device of renderDevices) {
        add('qsv', 'format=nv12', ['-qsv_device', device], qsvOutput, 'veryfast');
      }
      for (let device of renderDevices) {
        add('vaapi', 'format=nv12,hwupload', ['-vaapi_device', device], hevc === true ? ['-bf', '0'] : []);
      }
    }
    if (format === 'h264' && videoEncoder !== undefined) {
      add('v4l2m2m', 'format=yuv420p', [], ['-bf:v', '0']);
    }
    return { platform, videoEncoder, candidates };
  }

  // Validate actual output with a bounded budget for each independently requested codec.
  #probeHardwareEncoder(format, binaryMetadata) {
    let backends = ['nvenc', 'qsv', 'vaapi', 'videotoolbox'];
    if (format === 'h264') {
      backends.push('v4l2m2m');
    }
    if (backends.some((backend) => this.supportsEncoder(format + '_' + backend)) === false) {
      return;
    }
    let { platform, videoEncoder, candidates } = this.#discoverHardwareEncoders(format);
    if (candidates.length === 0) {
      return;
    }

    // Hardware availability is cached separately from compiled capabilities.
    // Unresolved commands retain the existing PATH-based hardware cache identity.
    let cacheKey = JSON.stringify([
      format,
      binaryMetadata ?? [this.#binary, process.env.PATH],
      platform,
      this.#version,
      this.#features.encoders,
      videoEncoder,
      candidates,
    ]);
    let selection = FFmpeg.#hardwareProbeCache.get(cacheKey);

    if (selection === undefined) {
      selection = null; // Cache a failed validation too, without inventing an encoder configuration.
      let startedAt = performance.now();
      for (let candidate of candidates) {
        let remaining = HARDWARE_PROBE_BUDGET_MS - (performance.now() - startedAt);
        if (remaining <= 0) {
          break;
        }

        let probe = child_process.spawnSync(
          this.#binary,
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-nostdin',
            ...candidate.inputArguments,
            '-f',
            'lavfi',
            '-i',
            format === 'hevc' ? 'color=c=black:s=1152x864:r=30' : 'color=c=black:s=320x240:r=15',
            '-frames:v',
            '1',
            '-an',
            ...(format === 'hevc'
              ? ['-codec:v', candidate.codec, ...candidate.outputArguments]
              : this.#h264Arguments({ profile: 'baseline', level: '3.1' }, candidate)),
            '-filter:v',
            candidate.filter,
            '-b:v',
            '500k',
            '-f',
            format,
            'pipe:1',
          ],
          {
            env: process.env,
            timeout: Math.min(HARDWARE_PROBE_TIMEOUT_MS, remaining),
            killSignal: 'SIGKILL',
            maxBuffer: 65536,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );

        // Require encoded output too: successful invocation alone does not establish frame production.
        if (probe.error === undefined && probe.status === 0 && probe.stdout?.length > 0) {
          selection = candidate;
          break;
        }
      }

      if (FFmpeg.#hardwareProbeCache.size >= HARDWARE_PROBE_CACHE_CAPACITY) {
        FFmpeg.#hardwareProbeCache.delete(FFmpeg.#hardwareProbeCache.keys().next().value);
      }
      FFmpeg.#hardwareProbeCache.set(cacheKey, selection);
    }

    return selection ?? undefined;
  }

  // Locate ffmpeg binary when no explicit path is provided.
  // Searches common install locations per platform and falls back to PATH.
  //
  // Behaviour:
  // - On Unix/macOS:
  //   - Checks common locations such as /usr/local/bin and Homebrew paths
  // - On Windows:
  //   - Checks common install directories and current working directory
  // - Returns the first valid binary found
  // - Falls back to plain "ffmpeg" so OS PATH resolution can be used
  //
  // Notes:
  // - Does not validate binary execution (handled later by #probeBinary())
  // - Order of search paths defines priority
  // - Designed to support typical Homebridge / Node.js environments
  #findBinary() {
    let binaryName = 'ffmpeg' + (os.platform() === 'win32' ? '.exe' : '');

    // Default search paths for Unix/macOS systems
    let searchPaths = [
      '/usr/local/bin', // Common manual install location
      '/opt/homebrew/bin', // Homebrew (Apple Silicon macOS)
      '/usr/bin', // System binaries
      '/bin', // Fallback system path
    ];

    // Override search paths for Windows environments
    if (os.platform() === 'win32') {
      searchPaths = [
        process.cwd(), // Local project directory
        'C:\\ffmpeg\\bin', // Common manual install path
        'C:\\Program Files\\ffmpeg\\bin', // Typical installer location
      ];
    }

    // Iterate through search paths and return first valid binary
    for (let searchPath of searchPaths) {
      let binaryPath = path.join(searchPath, binaryName);

      if (fs.existsSync(binaryPath) === true) {
        return binaryPath;
      }
    }

    // Fallback to PATH resolution (e.g. global install)
    return binaryName;
  }
}
