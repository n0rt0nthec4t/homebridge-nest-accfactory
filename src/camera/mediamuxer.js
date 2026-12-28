// MediaMuxer
// Part of homebridge-nest-accfactory
//
// Send complete Annex B pictures and Opus packets to one FFmpeg stdin.
// NUT carries both presentation clocks without a loopback media server.
// Own the separate UDP reservations and encrypted return-audio routing for
// standard HomeKit, and read decrypted talkback packets for Modern HomeKit.
//
// Code version 2026.12.28
// Mark Hulskamp
'use strict';

// Define node.js modules
import { Buffer } from 'node:buffer';
import dgram from 'node:dgram';

// Define our modules
import H264 from './h264.js';
import H265 from './h265.js';
import { UDPPorts } from '../utils.js';

// Define constants
const RTP_PACKET_HEADER_SIZE = 12;
const OPUS_TICKS_PER_MS = 48; // Opus RTP always uses a 48 kHz clock.
const MAX_TALKBACK_DELAY_MS = 250;
const MAX_PENDING_BYTES = 8 * 1024 * 1024;
const MAX_ACCESS_UNIT_BYTES = 4 * 1024 * 1024;

// NUT v4 pipe mode. Each frame carries an absolute PTS, stream ID, size and
// header checksum. The high bit continues an unsigned big-endian integer.
const FULL_PTS = 2 ** 14;

function numbers(...values) {
  // Eight 7-bit groups cover every safe integer. Write backwards to avoid
  // moving the bytes of a partially encoded timestamp.
  let bytes = Buffer.allocUnsafe(values.length * 8);
  let offset = bytes.length;
  for (let index = values.length - 1; index >= 0; index--) {
    let value = values[index];
    if (Number.isSafeInteger(value) === false || value < 0) {
      throw new RangeError('Invalid NUT integer');
    }
    bytes[--offset] = value % 128;
    while (value >= 128) {
      value = Math.floor(value / 128);
      bytes[--offset] = 128 + value % 128;
    }
  }
  return bytes.subarray(offset);
}

function checksum(data) {
  // NUT uses a zero-seeded, most-significant-bit-first CRC. The signed
  // shift makes a negative value the test for a set top bit.
  let value = 0;
  for (let byte of data) {
    value ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) {
      value = (value << 1) ^ (value < 0 ? 0x04c11db7 : 0);
    }
  }
  let result = Buffer.alloc(4);
  result.writeUInt32BE(value >>> 0);
  return result;
}

function packet(code, ...parts) {
  // The forward pointer counts the body and its four-byte CRC. The start
  // code and the pointer itself sit outside that range.
  let body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(code, 'hex'), numbers(body.length + 4), body, checksum(body)]);
}

export default class MediaMuxer {
  // Allow the late track to begin before the first write. FFmpeg removes
  // this common offset before filtering and scheduling forced keyframes.
  get leadSeconds() {
    return 10;
  }

  #pipe = undefined;
  #headerSent = false;
  #frameRate = 30;
  #onReady = undefined;
  #onClose = undefined;
  #generation = undefined;
  #sourceOffset = 0;
  #ports = { audioControl: undefined, talkback: undefined };
  #audioControl = false;
  #family = 'udp4';
  #closed = false;
  #codec = undefined;
  #epochMs = undefined;
  #video = { name: 'video', rate: 90000 };
  #audio = undefined;
  #failure = undefined;
  #talkback = undefined;
  #talkbackSocket = undefined;
  #prepared = undefined;
  #closing = undefined;
  #audioTiming = undefined; // Opt-in counters only; no audio bytes or per-packet history retained.
  #videoTiming = undefined; // Opt-in PTS range, including backwards presentation order.
  #nextAudioTimestamp = undefined; // Expected next Opus sample.

  constructor({
    videoCodec = 'h264', videoFrameRate = 30, audio, includeAudio = true, audioDiagnostics = false,
    audioControl = false, family, talkback, onReady, onClose,
  } = {}) {
    if (videoCodec !== 'pending' && this.configureVideo(videoCodec) === false) {
      throw new TypeError('Unsupported video codec');
    }
    if (Number.isInteger(videoFrameRate) === true && videoFrameRate > 0 && videoFrameRate <= 30) {
      this.#frameRate = videoFrameRate;
    }
    // The sender always uses a 48 kHz Opus clock. Only the channel count varies.
    if (includeAudio === true && audio !== undefined) {
      if (audio?.codec !== 'opus' || (audio.channels !== 1 && audio.channels !== 2)) {
        throw new TypeError('Expected supported mono/stereo audio format');
      }
      if (audio.sampleRate !== 48000) {
        throw new TypeError('Opus RTP clock must be 48000 Hz');
      }
      this.#audio = { name: 'audio', rate: 48000, channels: audio.channels };
    }
    this.#onReady = onReady;
    this.#onClose = onClose;
    if (family === 'udp6') {
      this.#family = family;
    }
    this.#audioControl = audioControl === true || talkback !== undefined;
    this.#talkback = talkback === undefined ? undefined : { ...talkback };
    if (audioDiagnostics === true) {
      this.#videoTiming = { minTimestamp: Infinity, units: 0 };
      this.#audioTiming = { units: 0, gaps: 0, overlaps: 0, maxGapMs: 0, unknownDurations: 0 };
    }
  }

  // Attach only the owning process. A drain cannot wake another session.
  attach(pipe) {
    if (this.closed === true || this.#pipe !== undefined) {
      throw new Error('Media input is closed or already attached');
    }
    this.#pipe = pipe;
    if (this.#onReady !== undefined) {
      pipe.on('drain', this.#onReady);
    }
    pipe.once('error', (error) => {
      // FFmpeg owns broken-pipe termination and drains stderr before reporting it.
      if (this.closed === false && error?.code !== 'EPIPE') {
        this.#fail(error);
      }
    });
    this.#onReady?.();
  }

  configureVideo(codec) {
    let format = codec === 'h265' ? H265 : codec === 'h264' ? H264 : undefined;
    if (format === undefined || this.closed === true) {
      return false;
    }
    // WebRTC can select the codec after FFmpeg starts. Bind it once because
    // every picture on this pipe must match the same NUT stream header.
    if (this.#codec === undefined) {
      this.#codec = format;
      if (this.#pipe !== undefined) {
        this.#onReady?.();
      }
    }
    return this.#codec === format;
  }

  #header({ width, height } = {}) {
    let channels = this.#audio?.channels;
    let count = channels === undefined ? 1 : 2;
    let rate = Buffer.from(this.#frameRate + '/1');
    // A tier can start with audio before the first SPS arrives. The decoder
    // takes the actual dimensions and later resolution changes from the SPS.
    let parts = [
      Buffer.from('nut/multimedia container\0'),
      // The main header assigns time base 0 to video (90 kHz) and, when
      // enabled, time base 1 to Opus (48 kHz). Stream IDs use the same order.
      packet('4e4d7a561f5f04ad',
        numbers(4, 1, count, 32767, count, 1, 90000),
        count === 2 ? numbers(1, 48000) : Buffer.alloc(0),
        // Flags 120 carry stream ID, PTS, size and checksum. Code 0 adds
        // the keyframe bit (121). Code 1 is used for dependent pictures.
        numbers(121, 6, 0, 1, 0, 0, 0, 1, 120, 6, 0, 1, 0, 0, 0, 254, 0, 2)),
      // Both stream headers declare a 14-bit PTS field. Keep this shift
      // in sync with FULL_PTS when changing the frame encoding in #write.
      packet('4e5311405bf2f9db', numbers(0, 0, 4), Buffer.from(this.#codec === H264 ? 'H264' : 'HEVC'),
        numbers(0, 14, 90000, 0, 0, 0, width > 0 ? width : 16, height > 0 ? height : 16, 1, 1, 0)),
    ];
    if (channels !== undefined) {
      // OpusHead v1 uses mapping family zero for mono and stereo. The
      // channel count at byte 9 must agree with the NUT audio header.
      let opus = Buffer.from('4f707573486561640100000080bb0000000000', 'hex');
      opus[9] = channels;
      parts.push(packet('4e5311405bf2f9db', numbers(1, 1, 4), Buffer.from('Opus'),
        numbers(1, 14, 48000, 0, 0, opus.length), opus, numbers(48000, 1, channels)));
    }
    parts.push(
      // Give FFmpeg a nominal frame rate for probing, followed by the initial
      // syncpoint. Individual picture timestamps still control playback.
      packet('4e49ab68b596ba78', numbers(1, 0, 0, 0, 1, 12), Buffer.from('r_frame_rate'), numbers(2, rate.length), rate),
      packet('4e4be4adeeca4569', numbers(0, 0)),
    );
    return Buffer.concat(parts);
  }

  prepare() {
    if (this.#closed === true) {
      return Promise.reject(new Error('Output is closed'));
    }
    if (this.#prepared !== undefined) {
      return this.#prepared;
    }

    this.#prepared = (async () => {
      if (this.#talkback !== undefined && this.#closed !== true) {
        this.#talkbackSocket = dgram.createSocket(this.#family);
        this.#talkbackSocket.on('message', (message) => this.#routeTalkback(message));
        this.#talkbackSocket.on('error', (error) => this.#fail(error));
        await new Promise((resolve, reject) => {
          this.#talkbackSocket.once('error', reject);
          this.#talkbackSocket.bind(this.#talkback.port, resolve);
        });
      }
      if (this.#audioControl === true && this.#closed !== true) {
        this.#ports.audioControl = await UDPPorts.allocate(this.#family);
        if (this.#talkback !== undefined && this.#closed !== true) {
          this.#ports.talkback = await UDPPorts.allocate(this.#family, 2);
        }
      }
      Object.freeze(this.#ports);
    })().catch((error) => {
      this.#fail(error);
      throw error;
    });
    return this.#prepared;
  }

  get ports() {
    return this.#ports;
  }

  #routeTalkback(message) {
    if (
      this.#closed === true ||
      this.#ports.talkback === undefined ||
      this.#talkbackSocket === undefined ||
      Buffer.isBuffer(message) !== true ||
      message.length < 2
    ) {
      return;
    }

    // RTP and RTCP retain their encrypted payloads. Only the visible version
    // and packet-type bytes are needed to choose the existing local routes.
    let version = message.readUInt8(0) >> 6;
    if (version !== 2) {
      return;
    }

    let loopback = this.#family === 'udp6' ? '::1' : '127.0.0.1';
    let packetType = message.readUInt8(1);
    let payloadType = packetType & 0x7f;
    let isRTCP = packetType === 200 || packetType === 201;

    // Mask the RTP marker bit, but classify sender/receiver reports first:
    // their full RTCP types would otherwise look like payload types 72 or 73.
    if (isRTCP !== true && payloadType === this.#talkback.payloadType) {
      this.#talkbackSocket.send(message, this.#ports.talkback, loopback);
      return;
    }

    // Reports and unknown control packets retain their routes to both receivers.
    this.#talkbackSocket.send(message, this.#ports.audioControl, loopback);
    this.#talkbackSocket.send(message, this.#ports.talkback, loopback);
  }

  #fail(error) {
    // Forward the first failure to the owner through the single close notification.
    this.#failure ??= error;
    this.close().catch((closeError) => {
      this.#failure ??= closeError;
    });
  }

  // Read a decrypted RTP packet. Skip CSRCs and extension words, then return a view excluding padding.
  static parsePacket(data) {
    if (Buffer.isBuffer(data) === false || data.length < RTP_PACKET_HEADER_SIZE || data[0] >> 6 !== 2) {
      return;
    }
    let start = RTP_PACKET_HEADER_SIZE + (data[0] & 15) * 4;
    if ((data[0] & 16) !== 0) {
      if (start + 4 > data.length) {
        return;
      }
      start += 4 + data.readUInt16BE(start + 2) * 4;
    }
    let end = data.length;
    if ((data[0] & 32) !== 0) {
      let padding = data[end - 1];
      if (padding === 0) {
        return;
      }
      end -= padding;
    }
    if (start >= end) {
      return;
    }
    return {
      header: {
        marker: (data[1] & 128) !== 0,
        payloadType: data[1] & 127,
        sequenceNumber: data.readUInt16BE(2),
        timestamp: data.readUInt32BE(4),
        ssrc: data.readUInt32BE(8),
      },
      payload: data.subarray(start, end),
    };
  }

  // HAP supplies unencrypted RTP, sometimes in bursts. A forward clock jump starts a new
  // timing segment after the last accepted packet, never ahead of audio still awaiting playback.
  static opusTalkbackFrame(packet, previous, now) {
    if (Buffer.isBuffer(packet) === false || packet.length > 4096) {
      return;
    }
    let rtp = MediaMuxer.parsePacket(packet);
    if (rtp === undefined) {
      return;
    }

    let timestamp = rtp.header.timestamp;
    let due = now;
    if (previous !== undefined) {
      // Unsigned subtraction handles the 32-bit RTP wrap. A delta in the
      // upper half of the range represents an older packet.
      let ticks = (timestamp - previous.timestamp) >>> 0;
      if (ticks === 0 || ticks >= 0x80000000) {
        return;
      }
      if (ticks > MAX_TALKBACK_DELAY_MS * OPUS_TICKS_PER_MS) {
        ticks = previous.samples ?? 20 * OPUS_TICKS_PER_MS;
      }
      due = Math.max(now, previous.due + ticks / OPUS_TICKS_PER_MS);
      if (due - now > MAX_TALKBACK_DELAY_MS) {
        return;
      }
    }
    return { timestamp, due, payload: rtp.payload };
  }

  get closed() {
    return this.#closed === true;
  }

  get error() {
    return this.#failure;
  }

  // Detached snapshot for stop-time diagnostics.
  get audioTiming() {
    if (this.#audioTiming === undefined) {
      return undefined;
    }
    let end = this.#audio?.endTimestamp;
    return { ...this.#audioTiming, endOffsetMs: end === undefined ? undefined : end - this.#epochMs };
  }

  get videoTiming() {
    if (this.#videoTiming === undefined) {
      return undefined;
    }
    let timing = this.#videoTiming;
    // The reconnect boundary is one millisecond beyond the highest PTS.
    let end = this.#video.endTimestamp;
    return {
      units: timing.units,
      startOffsetMs: timing.units === 0 ? undefined : timing.minTimestamp - this.#epochMs,
      endOffsetMs: end === undefined ? undefined : end - 1 - this.#epochMs,
    };
  }

  // Write times use the local monotonic clock. Audio gaps use RTP sample time.
  deliveryStats(startedAt) {
    if (this.#videoTiming === undefined) {
      return;
    }
    let video = this.#video;
    let audio = this.#audio;
    return {
      firstVideoMs: video.firstAt === undefined ? undefined : Math.round(video.firstAt - startedAt),
      firstAudioMs: audio?.firstAt === undefined ? undefined : Math.round(audio.firstAt - startedAt),
      videoFrames: this.#videoTiming.units,
      audioFrames: this.#audioTiming.units,
      maxVideoWriteGapMs: Math.round(video.maxGapMs ?? 0),
      maxAudioWriteGapMs: Math.round(audio?.maxGapMs ?? 0),
      maxAudioGapMs: this.#audioTiming.maxGapMs,
      backpressureStops: (video.stops ?? 0) + (audio?.stops ?? 0),
    };
  }

  // Express the end of the last write on the current source clock.
  get audioEnd() {
    return this.#audio?.endTimestamp === undefined ? undefined : this.#audio.endTimestamp - this.#sourceOffset;
  }

  // Last submitted 90 kHz timestamp after FFmpeg removes the NUT lead.
  get videoPts() {
    return this.#video.pts;
  }

  get hasVideoHistory() {
    return this.#video.endTimestamp !== undefined;
  }

  get hasAudio() {
    return this.#audio !== undefined;
  }

  blocked(type) {
    return this.closed === true || this.#codec === undefined || this.#pipe?.writable !== true ||
      this.#pipe.writableNeedDrain === true || (type === 'audio' && this.hasAudio === false);
  }

  queuedBytes() {
    return this.#pipe?.writableLength ?? 0;
  }

  // Translate both tracks once per source. Return the previous audio
  // boundary only on transition, so a decoder restart cannot rewind audio.
  setSourceEpoch(timestamp, generation = 0) {
    if (this.#generation === generation || Number.isFinite(timestamp) !== true) {
      return;
    }

    // Keep the original pipe epoch across reconnects. If the new source
    // clock starts earlier, shift both tracks together to preserve A/V sync.
    let end = Math.max(timestamp, this.#video.endTimestamp ?? timestamp, this.#audio?.endTimestamp ?? timestamp);
    this.#sourceOffset = end - timestamp;
    this.#nextAudioTimestamp = undefined;
    this.#generation = generation;
    this.#epochMs ??= end;

    // A late first audio batch can precede the video that established this
    // epoch. Return the previous audio boundary in the new source clock.
    return this.audioEnd;
  }

  #writableTrack(type, timestamp) {
    if (this.#closed === true) {
      throw new Error('Output is closed');
    }
    if (this.#codec === undefined) {
      throw new Error('Video codec is not ready');
    }
    if (Number.isFinite(timestamp) !== true) {
      throw new TypeError('Expected source media time');
    }
    let track = type === 'video' ? this.#video : this.#audio;
    if (track === undefined) {
      throw new Error('Audio was not configured');
    }
    if (this.blocked(type) === true) {
      throw new Error((type === 'video' ? 'Video' : 'Audio') + ' output must drain before the next frame');
    }
    // Video arrives in decode order and B-frames can have earlier PTS.
    if (timestamp === track.lastTimestamp || (type === 'audio' && timestamp < track.lastTimestamp)) {
      throw new RangeError(
        type === 'video' ? 'Expected distinct source presentation times' : 'Expected increasing source presentation times',
      );
    }
    return track;
  }

  #write(track, timestamp, key, chunks, size, config) {
    if (size > MAX_ACCESS_UNIT_BYTES || size + 512 + this.queuedBytes() > MAX_PENDING_BYTES) {
      throw new RangeError('Access unit exceeds the pending-delivery limit');
    }
    // Convert from the shared millisecond origin directly to track ticks.
    // Rounding each inter-frame interval instead would accumulate drift.
    let pts = Math.round(((timestamp - (this.#epochMs ?? timestamp)) * track.rate) / 1000);
    // Smaller codes signal a wrapped timestamp instead of an absolute PTS.
    if (pts < -this.leadSeconds * track.rate) {
      throw new RangeError('Timestamp precedes the media clock window');
    }
    let prefix = numbers(key === true ? 0 : 1, track.name === 'video' ? 0 : 1, FULL_PTS + pts + this.leadSeconds * track.rate, size);
    // Only the frame prefix gets a CRC. The compressed payload follows it
    // unchanged, so large keyframes never need a full checksum pass.
    let parts = this.#headerSent === true ? [] : [this.#header(config)];
    parts.push(prefix, checksum(prefix));
    // One write per unit. A false return accepts the entire unit and pauses both tracks.
    this.#pipe.write(Buffer.concat(parts.concat(chunks)));
    this.#epochMs ??= timestamp;
    this.#headerSent = true;
    track.lastTimestamp = timestamp;
    return pts;
  }

  #finishUnit(track, timing) {
    let blocked = this.blocked(track.name);
    if (timing !== undefined) {
      let now = performance.now();
      timing.units++;
      track.firstAt ??= now;
      track.maxGapMs = Math.max(track.maxGapMs ?? 0, now - (track.lastAt ?? now));
      track.lastAt = now;
      if (blocked === true) {
        track.stops = (track.stops ?? 0) + 1;
      }
    }
    return blocked === false;
  }

  writeVideo(data, timestamp, config = {}) {
    timestamp += this.#sourceOffset;
    let track = this.#writableTrack('video', timestamp);
    let codec = this.#codec;
    // Streamer already split live pictures into NAL units. Only standalone
    // Annex B buffers such as offline pictures need parsing here.
    let units = Array.isArray(data) === true ? data : codec.getNALUnits(data).map((nal) => nal.data);
    let chunks = [];
    let size = 0;
    let key = false;
    for (let nal of units) {
      let type = codec.getNALType(nal);
      if (type === undefined) {
        throw new TypeError('Expected complete ' + codec.name + ' access units');
      }
      key ||= codec.isKeyFrame(type);
      chunks.push(codec.NALUS.START_CODE, nal);
      size += 4 + nal.length;
    }
    if (size === 0) {
      throw new TypeError('Expected complete ' + codec.name + ' access units');
    }
    track.pts = this.#write(track, timestamp, key, chunks, size, config);
    // A reconnect must follow the highest PTS, even when the last unit was a B-frame.
    track.endTimestamp = Math.max(track.endTimestamp ?? -Infinity, timestamp + 1);
    if (this.#videoTiming !== undefined) {
      this.#videoTiming.minTimestamp = Math.min(this.#videoTiming.minTimestamp, timestamp);
    }
    return this.#finishUnit(track, this.#videoTiming);
  }

  writeAudio(frame, timestamp) {
    timestamp += this.#sourceOffset;
    let track = this.#writableTrack('audio', timestamp);
    if (Buffer.isBuffer(frame?.data) !== true || frame.data.length === 0) {
      throw new TypeError('Expected Opus payload');
    }
    let { data, samples } = frame;
    if (data.length > 4084) {
      throw new RangeError('Opus packet exceeds output packet budget');
    }
    let pts = this.#write(track, timestamp, true, [data], data.length);

    // Joining a new source must not overlap the final encoded samples from its
    // predecessor. This changes only the common generation offset, never the
    // spacing or relative presentation times within a source session.
    track.endTimestamp = timestamp + (samples === undefined ? 1 : (samples * 1000) / track.rate);
    if (this.#audioTiming !== undefined) {
      let timing = this.#audioTiming;
      timing.startOffsetMs ??= timestamp - this.#epochMs;
      if (this.#nextAudioTimestamp !== undefined) {
        // Ignore sub-millisecond quantisation.
        let difference = ((pts - this.#nextAudioTimestamp) * 1000) / track.rate;
        if (difference >= 1) {
          timing.gaps++;
          timing.maxGapMs = Math.max(timing.maxGapMs, difference);
        } else if (difference <= -1) {
          timing.overlaps++;
        }
      }
      if (samples === undefined) {
        // Diagnostics must not reject media or guess the next clock position.
        timing.unknownDurations++;
        this.#nextAudioTimestamp = undefined;
      } else {
        this.#nextAudioTimestamp = pts + samples;
      }
    }
    return this.#finishUnit(track, this.#audioTiming);
  }

  close() {
    if (this.#closing !== undefined) {
      return this.#closing;
    }
    this.#closed = true;
    if (this.#onReady !== undefined) {
      this.#pipe?.off('drain', this.#onReady);
    }
    this.#pipe?.end();
    this.#closing = (async () => {
      // A stop can race a pending UDP allocation. Let it settle before
      // releasing the ports so a late reservation cannot escape cleanup.
      await this.#prepared?.catch(() => {});
      UDPPorts.release(this.#ports.audioControl);
      UDPPorts.release(this.#ports.talkback, 2);
      if (this.#talkbackSocket !== undefined) {
        let socket = this.#talkbackSocket;
        this.#talkbackSocket = undefined;
        socket.removeAllListeners('message');
        await new Promise((resolve, reject) => {
          try {
            socket.close(resolve);
          } catch (error) {
            // Failed binds never enter the running state, but still need cleanup.
            if (error.code === 'ERR_SOCKET_DGRAM_NOT_RUNNING') {
              resolve();
            } else {
              reject(error);
            }
          }
        });
      }
    })();
    // Publish only after closure is awaitable: consumer teardown may call close again.
    this.#onClose?.(this.#failure);
    return this.#closing;
  }
}
