// RTPMuxer output
// Part of homebridge-nest-accfactory
//
// RTP/RTCP delivery for complete media selected by Streamer.
//
// Responsibilities:
// - Packetise H.264 or HEVC access units and compressed Opus or AAC-LC audio
// - Normalise encoded audio once for shared retention, without decoding
// - Carry normalised NexusTalk AAC through AAC-hbr
// - Learn AAC configuration from source headers before publishing receiver SDP
// - Preserve source media intervals using per-track RTP clocks
// - Join new source generations with one common A/V offset after prior audio ends
// - Relate audio/video clocks through RTCP sender reports and a shared CNAME
// - Build RTP/RTSP headers and codec payloads directly in final wire buffers
// - Admit one receiver by its random resource URL, with bounded candidate connections and a fixed deadline
// - Frame Opus talkback for FFmpeg conversion to NexusTalk Speex
// - Allocate internal FFmpeg audio ports and route optional encrypted HomeKit return audio/control
// - Wake output scheduling on PLAY/drain and report closure to the exact owner
// - Report per-track backpressure and close all owned endpoints on output teardown
// - Optionally summarise delivered audio timestamp gaps/overlaps against packet sample durations
// - Include both tracks' presentation ranges on the common output epoch in debug summaries
//
// Streamer owns the shared buffer, output cursors, decoder bootstrap and pacing.
// This muxer has no media timeline, output registry or independent packet queue.
// A loopback RTSP endpoint carries RTP/RTCP over TCP after the receiver's PLAY.
// Tests may inject a synchronous packet sink instead of opening that endpoint.
// Optional talkback settings supply only the HomeKit-facing UDP port and payload
// type. After prepare, ports exposes the internal audioControl and talkback ports
// for FFmpeg arguments. FFmpeg retains SRTP and codec handling.
//
// Code version 2026.12.23
// Mark Hulskamp
'use strict';

// Define external modules
import { OggPager, createOpusHead, createOpusTags, getOpusPacketSamples } from 'werift/nonstandard';

// Define node.js modules
import { randomBytes } from 'node:crypto';
import { Buffer } from 'node:buffer';
import net from 'node:net';
import dgram from 'node:dgram';
import timers from 'node:timers';

// Define our modules
import H264 from './h264.js';
import H265 from './h265.js';
import { UDPPorts } from '../utils.js';

// Define constants
const RTP_PACKET_HEADER_SIZE = 12;
const OPUS_TICKS_PER_MS = 48; // Opus RTP always uses a 48 kHz clock.
const MAX_TALKBACK_DELAY_MS = 250;
const RECEIVER_ADMISSION_TIMEOUT_MS = 5000;
const MAX_PENDING_RECEIVERS = 4;
const MAX_CONTROL_BYTES = 128 * 1024;
const MAX_PENDING_BYTES = 8 * 1024 * 1024;
const MAX_ACCESS_UNIT_BYTES = 4 * 1024 * 1024;
const MAX_AAC_FRAMES_PER_UNIT = 256;
// Silent AAC-LC access units encoded with FFmpeg anullsrc, without ADTS.
// The receiver's negotiated AudioSpecificConfig supplies the sample rate.
const AAC_SILENCE = [undefined, Buffer.from('01182007', 'hex'), Buffer.from('211004608c1c', 'hex')];
const AAC_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];

// RTPMuxer object
export default class RTPMuxer {
  #onReady = undefined;
  #onClose = undefined;
  #generation = undefined;
  #sourceOffset = 0;
  #ports = { audioControl: undefined, talkback: undefined };
  #audioControl = false;
  #family = 'udp4';
  #output = undefined;
  #unixNow = undefined;
  #blocked = new Set(); // Tracks whose sink accepted data but needs to drain
  #failure = undefined;
  #server = undefined;
  #talkback = undefined;
  #talkbackSocket = undefined;
  #socket = undefined;
  #prepared = undefined;
  #closing = undefined;
  #playing = false;
  #adtsAudio = false;
  #audioPending = false;
  silentAudio = undefined; // Normalised silence matching this receiver's negotiated AAC format.
  #audioTiming = undefined; // Opt-in counters only; no audio bytes or per-packet history retained.
  #videoTiming = undefined; // Opt-in PTS range, including backwards presentation order.
  #nextAudioTimestamp = undefined; // Expected next RTP timestamp, including 32-bit rollover.
  #descriptionCSeq = undefined;
  #url = undefined;
  #session = randomBytes(12).toString('hex');
  #channels = new Map();
  #candidates = new Set(); // Bounded, unvalidated local connections; none owns media delivery.

  constructor({
    videoCodec = 'h264',
    videoFrameRate,
    audio,
    includeAudio = true,
    audioDiagnostics = false,
    audioControl = false,
    family,
    talkback,
    writePacket,
    maxPacketBytes = 1200,
    unixNow = () => Date.now(),
    onReady,
    onClose,
  } = {}) {
    if ((writePacket !== undefined && typeof writePacket !== 'function') || typeof unixNow !== 'function') {
      throw new TypeError('A packet sink and wallclock are required');
    }
    if (Number.isInteger(maxPacketBytes) !== true || maxPacketBytes < 20 || maxPacketBytes > 65507) {
      throw new RangeError('Invalid RTP packet size');
    }

    if (videoCodec !== 'h264' && videoCodec !== 'h265' && videoCodec !== 'pending') {
      throw new TypeError('Unsupported RTP video codec');
    }

    // Generic AAC metadata does not tell us the decoder configuration. Keep the
    // audio track pending until a source ADTS header supplies its clock and format.
    this.#adtsAudio = includeAudio === true && audio?.codec === 'aac';
    this.#audioPending = this.#adtsAudio === true;
    let format = this.#adtsAudio === true ? { codec: 'aac' } : this.#snapshotAudio(includeAudio === true ? audio : undefined);
    if (Buffer.isBuffer(format?.config) === true) {
      format.config = Buffer.from(format.config);
    }
    this.#unixNow = unixNow;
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
    this.#output = {
      codec: videoCodec === 'pending' ? undefined : videoCodec === 'h265' ? H265 : H264,
      videoFrameRate: Number.isInteger(videoFrameRate) === true && videoFrameRate > 0 ? videoFrameRate : undefined,
      audio: format,
      writePacket,
      payloadBytes: maxPacketBytes - RTP_PACKET_HEADER_SIZE,
      closed: false,
      tracks: new Map(),
      epochMs: undefined,
      playbackEpochUnixMs: undefined,
      lastReportUnixMs: undefined,
    };

    // Fresh sender identities belong to this output, rather than to the source RTP session.
    for (let [name, rate, payloadType] of [['video', 90000, 96], ...(format === undefined ? [] : [['audio', format.sampleRate, 97]])]) {
      let identity = randomBytes(10);
      this.#output.tracks.set(name, {
        name,
        rate,
        payloadType,
        ssrc: identity.readUInt32BE(0),
        origin: identity.readUInt32BE(4),
        sequence: identity.readUInt16BE(8),
        packets: 0,
        octets: 0,
        lastTimestamp: undefined,
        endTimestamp: undefined,
      });
    }
    this.#output.cname = Buffer.from(randomBytes(12).toString('hex') + '@rtpmuxer');

    // The endpoint is bound during prepare; the descriptor remains stable for callers.
    let muxer = this;
    this.input = Object.freeze({
      type: 'rtp',
      get url() {
        return muxer.#url;
      },
    });
  }

  prepare() {
    if (this.#output.closed === true) {
      return Promise.reject(new Error('Output is closed'));
    }
    if (this.#prepared !== undefined) {
      return this.#prepared;
    }

    // Prepare owns both listeners. Close waits for pending binds before releasing
    // them, including cancellation while the output is still being prepared.
    this.#prepared = (async () => {
      if (this.#output.writePacket === undefined) {
        this.#server = net.createServer({ highWaterMark: 64 * 1024 }, (socket) => this.#accept(socket));
        this.#server.on('error', (error) => this.#fail(error));
        await new Promise((resolve, reject) => {
          this.#server.once('error', reject);
          this.#server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
            this.#url = 'rtsp://127.0.0.1:' + this.#server.address().port + '/' + this.#session;
            resolve();
          });
        });
      }
      if (this.#talkback !== undefined && this.#output.closed !== true) {
        this.#talkbackSocket = dgram.createSocket(this.#family);
        this.#talkbackSocket.on('message', (message) => this.#routeTalkback(message));
        this.#talkbackSocket.on('error', (error) => this.#fail(error));
        await new Promise((resolve, reject) => {
          this.#talkbackSocket.once('error', reject);
          this.#talkbackSocket.bind(this.#talkback.port, resolve);
        });
      }
      if (this.#audioControl === true && this.#output.closed !== true) {
        this.#ports.audioControl = await UDPPorts.allocate(this.#family);
        if (this.#talkback !== undefined && this.#output.closed !== true) {
          this.#ports.talkback = await UDPPorts.allocate(this.#family);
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
      this.#output.closed === true ||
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

  #accept(socket) {
    if (this.#output.closed === true || this.#socket !== undefined || this.#candidates.size >= MAX_PENDING_RECEIVERS) {
      socket.destroy();
      return;
    }

    // A connection does not own the receiver until it proves knowledge of this
    // output's random resource URL. An idle or invalid client cannot evict FFmpeg.
    let receiver = { socket, control: Buffer.alloc(0), timer: undefined };
    this.#candidates.add(receiver);
    receiver.timer = timers.setTimeout(() => this.#rejectReceiver(receiver), RECEIVER_ADMISSION_TIMEOUT_MS);
    receiver.timer.unref();
    socket.setNoDelay(true);
    socket.on('data', (data) => {
      try {
        this.#receive(data, receiver);
      } catch (error) {
        if (this.#socket === socket) {
          this.#fail(error);
        } else {
          this.#rejectReceiver(receiver);
        }
      }
    });
    socket.on('drain', () => {
      if (this.#socket === socket) {
        this.#blocked.clear();
        this.#onReady?.();
      }
    });
    socket.on('error', (error) => {
      if (this.#socket === socket) {
        this.#fail(error);
      } else {
        this.#rejectReceiver(receiver);
      }
    });
    socket.on('close', () => {
      timers.clearTimeout(receiver.timer);
      this.#candidates.delete(receiver);
      receiver.control = Buffer.alloc(0);
      if (this.#socket === socket && this.#output.closed !== true) {
        this.#fail(Object.assign(new Error('FFmpeg RTP receiver disconnected'), { code: 'ERR_RTP_RECEIVER_CLOSED' }));
      }
    });
  }

  #rejectReceiver(receiver) {
    // Exact candidate ownership prevents a late timer/error from retiring an
    // admitted receiver or touching a different connection's parser state.
    if (this.#candidates.delete(receiver) === true) {
      timers.clearTimeout(receiver.timer);
      receiver.control = Buffer.alloc(0);
      receiver.socket.destroy();
    }
  }

  #receive(data, receiver) {
    if (receiver.socket.destroyed === true) {
      return;
    }
    if (receiver.control.length + data.length > MAX_CONTROL_BYTES) {
      throw new Error('RTSP control buffer exceeded its limit');
    }
    // TCP can split a request across reads or combine several messages. Retain
    // only the unfinished suffix and process complete messages in wire order.
    receiver.control = receiver.control.length === 0 ? data : Buffer.concat([receiver.control, data]);

    while (receiver.control.length > 0) {
      if (receiver.control[0] === 0x24) {
        if (this.#socket !== receiver.socket) {
          throw new Error('RTCP feedback before receiver admission');
        }
        // Consume bounded receiver RTCP feedback so it cannot block the TCP stream.
        // Retransmission is not needed for this ordered loopback TCP handoff.
        if (receiver.control.length < 4) {
          return;
        }
        let length = receiver.control.readUInt16BE(2);
        if (receiver.control.length < 4 + length) {
          return;
        }
        receiver.control = receiver.control.subarray(4 + length);
        continue;
      }
      let end = receiver.control.indexOf('\r\n\r\n');
      if (end === -1) {
        return;
      }
      let lines = receiver.control.subarray(0, end).toString('utf8').split('\r\n');
      let request = /^([A-Z_]+) (\S+) RTSP\/1\.0$/.exec(lines.shift());
      if (request === null) {
        throw new Error('Malformed RTSP request');
      }
      let headers = new Map();
      for (let line of lines) {
        let colon = line.indexOf(':');
        if (colon < 1) {
          throw new Error('Malformed RTSP header');
        }
        headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
      }
      // A header terminator does not guarantee the optional body has arrived.
      // Consume the complete request before looking for the next RTSP message.
      let length = Number(headers.get('content-length') ?? 0);
      if (Number.isInteger(length) !== true || length < 0 || length > 32768) {
        throw new Error('Invalid RTSP content length');
      }
      if (receiver.control.length < end + 4 + length) {
        return;
      }
      receiver.control = receiver.control.subarray(end + 4 + length);
      this.#request(request[1], request[2], headers, receiver);
    }
  }

  #reply(code, cseq, headers = [], body = '', socket = this.#socket) {
    let status = {
      200: 'OK',
      400: 'Bad Request',
      404: 'Not Found',
      405: 'Method Not Allowed',
      454: 'Session Not Found',
      455: 'Method Not Valid in This State',
      461: 'Unsupported Transport',
    };
    // Content-Length counts UTF-8 bytes, while CSeq lets FFmpeg match this reply
    // to its request even when the media description was deferred.
    let response = [
      'RTSP/1.0 ' + code + ' ' + status[code],
      'CSeq: ' + cseq,
      'Server: Nest-RTP-Output',
      ...headers,
      'Content-Length: ' + Buffer.byteLength(body),
      '',
      body,
    ].join('\r\n');
    if (socket.writableLength + Buffer.byteLength(response) > MAX_PENDING_BYTES) {
      throw new Error('RTSP response queue exceeded its limit');
    }
    socket.write(response);
  }

  #request(method, target, headers, receiver) {
    let cseq = headers.get('cseq');
    if (/^\d{1,20}$/.test(cseq ?? '') !== true) {
      throw new Error('RTSP request has no valid sequence');
    }
    // OPTIONS discovery must not disclose the random resource or session. Its
    // deadline remains active, so repeated OPTIONS cannot reserve a receiver.
    if (method === 'OPTIONS' && target === '*') {
      this.#reply(200, cseq, ['Public: OPTIONS, DESCRIBE, SETUP, PLAY, GET_PARAMETER, TEARDOWN'], '', receiver.socket);
      return;
    }

    // Restrict requests to this output's resource and session. Track selection
    // happens during SETUP; this endpoint never routes another output's media.
    if (target !== this.#url && target !== this.#url + '/' && target !== this.#url + '/trackID=0' && target !== this.#url + '/trackID=1') {
      if (this.#socket !== receiver.socket) {
        throw new Error('Unknown RTSP resource');
      }
      this.#reply(404, cseq);
      return;
    }
    if (headers.has('session') === true && headers.get('session').split(';')[0] !== this.#session) {
      if (this.#socket !== receiver.socket) {
        throw new Error('Unknown RTSP session');
      }
      this.#reply(454, cseq);
      return;
    }
    if (this.#socket === undefined) {
      this.#socket = receiver.socket;
      timers.clearTimeout(receiver.timer);
      this.#candidates.delete(receiver);
      for (let candidate of this.#candidates) {
        this.#rejectReceiver(candidate);
      }
    }

    if (method === 'OPTIONS') {
      this.#reply(200, cseq, ['Public: OPTIONS, DESCRIBE, SETUP, PLAY, GET_PARAMETER, TEARDOWN']);
    } else if (method === 'DESCRIBE') {
      if (this.#output.codec === undefined || this.#audioPending === true) {
        // SDP must wait for the selected video codec and any pending ADTS configuration.
        // Retain only one request while Streamer continues receiving source media.
        if (this.#descriptionCSeq !== undefined) {
          this.#reply(455, cseq);
        } else {
          this.#descriptionCSeq = cseq;
        }
        return;
      }
      this.#reply(200, cseq, ['Content-Type: application/sdp', 'Content-Base: ' + this.#url + '/'], this.#sdp());
    } else if (method === 'SETUP') {
      if (this.#output.codec === undefined || this.#audioPending === true) {
        this.#reply(455, cseq);
        return;
      }
      let transport = headers.get('transport') ?? '';
      let channels = /(?:^|;)interleaved=(\d+)-(\d+)(?:;|$)/i.exec(transport);
      let name = target === this.#url + '/trackID=0' ? 'video' : target === this.#url + '/trackID=1' ? 'audio' : undefined;
      if (
        /^RTP\/AVP\/TCP(?:;|$)/i.test(transport) !== true ||
        channels === null ||
        name === undefined ||
        this.#output.tracks.has(name) !== true ||
        this.#playing === true
      ) {
        this.#reply(461, cseq);
        return;
      }
      // Interleaved channel ids are single bytes: one for RTP, one for RTCP.
      // Keep the pairs disjoint so audio cannot be mistaken for video or feedback.
      let pair = [Number(channels[1]), Number(channels[2])];
      if (
        pair.some((channel) => channel > 255) === true ||
        pair[0] === pair[1] ||
        [...this.#channels.entries()].some(
          ([track, allocated]) => track !== name && allocated.some((channel) => pair.includes(channel)),
        ) === true
      ) {
        this.#reply(461, cseq);
        return;
      }
      this.#channels.set(name, pair);
      this.#reply(200, cseq, ['Session: ' + this.#session, 'Transport: RTP/AVP/TCP;unicast;interleaved=' + pair.join('-')]);
    } else if (method === 'PLAY') {
      if (this.#output.codec === undefined || this.#audioPending === true || this.#channels.size !== this.#output.tracks.size) {
        this.#reply(455, cseq);
        return;
      }
      let info = [...this.#output.tracks.values()]
        .map(
          (track) =>
            'url=' + this.#url + '/trackID=' + (track.name === 'video' ? 0 : 1) + ';seq=' + track.sequence + ';rtptime=' + track.origin,
        )
        .join(',');
      // TCP preserves response/media ordering. PLAY is the receiver readiness
      // boundary; process spawn alone must never release buffered startup media.
      this.#reply(200, cseq, ['Session: ' + this.#session, 'Range: npt=0.000-', 'RTP-Info: ' + info]);
      this.#playing = true;
      this.#onReady?.();
    } else if (method === 'GET_PARAMETER') {
      this.#reply(200, cseq, ['Session: ' + this.#session]);
    } else if (method === 'TEARDOWN') {
      this.#reply(200, cseq, ['Session: ' + this.#session]);
      this.#playing = false;
      this.#socket.end();
    } else {
      this.#reply(405, cseq);
    }
  }

  #sdp() {
    // SDP payload types must match the RTP headers below. Video parameter sets
    // travel in-band with Streamer's decoder-safe bootstrap rather than in SDP.
    let lines = [
      'v=0',
      'o=- 0 0 IN IP4 127.0.0.1',
      's=Nest camera output',
      'c=IN IP4 127.0.0.1',
      't=0 0',
      'a=control:*',
      'm=video 0 RTP/AVP 96',
      ...(this.#output.codec === H265 ? ['a=rtpmap:96 H265/90000'] : ['a=rtpmap:96 H264/90000', 'a=fmtp:96 packetization-mode=1']),
      ...(this.#output.videoFrameRate === undefined ? [] : ['a=framerate:' + this.#output.videoFrameRate]),
      'a=control:trackID=0',
    ];
    let audio = this.#output.audio;
    if (audio !== undefined) {
      lines.push('m=audio 0 RTP/AVP 97');
      if (audio.codec === 'opus') {
        // Opus SDP always advertises two channels; sprop-stereo describes the source.
        lines.push('a=rtpmap:97 opus/48000/2', 'a=fmtp:97 sprop-stereo=' + (audio.channels === 2 ? 1 : 0));
      } else {
        lines.push(
          'a=rtpmap:97 MPEG4-GENERIC/' + audio.sampleRate + '/' + audio.channels,
          'a=fmtp:97 streamtype=5;mode=AAC-hbr;config=' +
            audio.config.toString('hex') +
            ';SizeLength=13;IndexLength=3;IndexDeltaLength=3;constantDuration=1024',
        );
      }
      lines.push('a=control:trackID=1');
    }
    return lines.join('\r\n') + '\r\n';
  }

  #fail(error) {
    // Preserve the first failure for Streamer to inspect. Closing is local to this
    // muxer, so a failed viewer cannot shut down another live or HKSV output.
    this.#failure ??= error;
    this.close().catch((closeError) => {
      this.#failure ??= closeError;
    });
  }

  // Bind a pending receiver once. An established RTSP session cannot change
  // its SDP on reconnect, so the caller must replace an incompatible receiver.
  configureVideo(codec) {
    let Codec = codec === 'h265' ? H265 : codec === 'h264' ? H264 : undefined;
    if (Codec === undefined || this.#output.closed === true) {
      return false;
    }
    if (this.#output.codec === undefined) {
      this.#output.codec = Codec;
      try {
        this.#completeDescription();
      } catch (error) {
        this.#fail(error);
        return false;
      }
    }
    return this.#output.codec === Codec;
  }

  #completeDescription() {
    if (this.#descriptionCSeq !== undefined && this.#output.codec !== undefined && this.#audioPending === false) {
      let cseq = this.#descriptionCSeq;
      this.#descriptionCSeq = undefined;
      this.#reply(200, cseq, ['Content-Type: application/sdp', 'Content-Base: ' + this.#url + '/'], this.#sdp());
    }
  }

  get needsAudioConfig() {
    return this.#audioPending === true && this.#output.closed !== true;
  }

  configureAudio(data) {
    if (this.needsAudioConfig !== true) {
      return;
    }
    try {
      // Streamer supplies the shared normalised batch. Standalone callers may
      // still supply ADTS bytes; both paths describe the same AAC clock and SDP.
      let header = Buffer.isBuffer(data) === true ? RTPMuxer.normaliseAudio(data, 'aac') : data;
      // A muted NexusTalk source may announce its format without sending ADTS.
      // Use the channel's sample clock for silence until real frames resume.
      if (header?.codec === 'aac' && header.configWord === undefined) {
        let frequency = AAC_SAMPLE_RATES.indexOf(header.sampleRate);
        if (frequency < 0 || [1, 2].includes(header.channels) === false) {
          throw new TypeError('Expected supported mono/stereo AAC-LC audio format');
        }
        let { sampleRate, channels } = header;
        header = { sampleRate, channels, configWord: (2 << 11) | (frequency << 7) | (channels << 3) };
      }
      let config = Buffer.alloc(2);
      config.writeUInt16BE(header.configWord);
      this.#output.audio = this.#snapshotAudio({ codec: 'aac-lc', sampleRate: header.sampleRate, channels: header.channels, config });
      this.#output.tracks.get('audio').rate = header.sampleRate;
      this.silentAudio = {
        codec: 'aac-lc',
        configWord: header.configWord,
        sampleRate: header.sampleRate,
        frames: [{ data: AAC_SILENCE[header.channels], samples: 1024 }],
      };
      this.#audioPending = false;
      this.#completeDescription();
    } catch (error) {
      // A malformed or unsupported source format belongs to this output only.
      this.#fail(error);
    }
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
    let rtp = RTPMuxer.parsePacket(packet);
    if (rtp === undefined) {
      return;
    }

    let timestamp = rtp.header.timestamp;
    let due = now;
    if (previous !== undefined) {
      let ticks = (timestamp - previous.timestamp) >>> 0;
      if (ticks === 0 || ticks >= 0x80000000) {
        return;
      }
      if (ticks > MAX_TALKBACK_DELAY_MS * OPUS_TICKS_PER_MS) {
        ticks = getOpusPacketSamples(previous.payload) ?? 960;
      }
      due = Math.max(now, previous.due + ticks / OPUS_TICKS_PER_MS);
      if (due - now > MAX_TALKBACK_DELAY_MS) {
        return;
      }
    }
    return { timestamp, due, payload: rtp.payload };
  }

  // Each NexusTalk converter starts a fresh Ogg stream. Opus granule positions
  // count decoded samples at 48 kHz, independent of RTP arrival time.
  static createOpusInput() {
    let pager = new OggPager(1);
    let samples = 0n;
    let flush = (packet) => {
      pager.addPacket(packet, samples);
      return pager.flush()[0];
    };
    return {
      headers: Buffer.concat([flush(createOpusHead({ channels: 1, preSkip: 0 })), flush(createOpusTags())]),
      page: (packet) => {
        let duration = getOpusPacketSamples(packet);
        if (duration !== undefined) {
          samples += BigInt(duration);
          return flush(packet);
        }
      },
    };
  }

  // Normalise a complete source batch before fan-out. Payloads are buffer views;
  // Returns { codec, frames: [{ data, samples }] }, plus sampleRate, channels and
  // configWord for ADTS input. Frames carry sample counts, not decoded PCM.
  // Unknown Opus durations stay undefined for reconnect and diagnostic fallback.
  static normaliseAudio(data, codec) {
    if (Buffer.isBuffer(data) !== true || data.length === 0 || data.length > MAX_ACCESS_UNIT_BYTES) {
      throw new TypeError(codec === 'aac' ? 'Invalid ADTS audio delivery unit' : 'Expected bounded audio bytes');
    }

    if (codec === 'aac') {
      let frames = [];
      let format = undefined;
      for (let offset = 0; offset < data.length;) {
        if (frames.length >= MAX_AAC_FRAMES_PER_UNIT) {
          throw new RangeError('Too many ADTS frames in one delivery unit');
        }
        let header = RTPMuxer.#readADTS(data, offset);
        format ??= header;
        if (header.configWord !== format.configWord) {
          throw new Error('ADTS audio format changed within a source batch');
        }
        frames.push({ data: data.subarray(offset + header.headerBytes, offset + header.frameBytes), samples: 1024 });
        offset += header.frameBytes;
      }
      return { codec: 'aac-lc', sampleRate: format.sampleRate, channels: format.channels, configWord: format.configWord, frames };
    }

    if (codec !== 'opus' && codec !== 'aac-lc') {
      throw new TypeError('Expected compressed Opus or AAC-LC audio');
    }
    let samples = codec === 'opus' ? getOpusPacketSamples(data) : 1024;
    return { codec, frames: [{ data, samples }] };
  }

  static #readADTS(data, offset) {
    if (Buffer.isBuffer(data) !== true || data.length - offset < 7 || data[offset] !== 0xff || (data[offset + 1] & 0xf6) !== 0xf0) {
      throw new TypeError('Expected complete ADTS-framed AAC audio from NexusTalk');
    }
    // ADTS stores the frame length across three bytes, including its header.
    // protection_absent selects a seven-byte header or nine bytes with CRC; the
    // CRC is stripped with the header, but its contents are not verified here.
    let frequency = (data[offset + 2] >> 2) & 15;
    let profile = (data[offset + 2] >> 6) + 1;
    let channels = ((data[offset + 2] & 1) << 2) | (data[offset + 3] >> 6);
    let headerBytes = (data[offset + 1] & 1) === 1 ? 7 : 9;
    let frameBytes = ((data[offset + 3] & 3) << 11) | (data[offset + 4] << 3) | (data[offset + 5] >> 5);
    // The packet clock assumes one 1024-sample AAC-LC block. Reject formats that
    // need extra configuration or different timing instead of publishing guessed SDP.
    if (profile !== 2 || AAC_SAMPLE_RATES[frequency] === undefined || [1, 2].includes(channels) !== true || (data[offset + 6] & 3) !== 0) {
      throw new TypeError('ADTS input requires mono/stereo AAC-LC with one 1024-sample block per frame');
    }
    if (frameBytes <= headerBytes || offset + frameBytes > data.length) {
      throw new TypeError('Truncated ADTS AAC frame');
    }
    return {
      sampleRate: AAC_SAMPLE_RATES[frequency],
      channels,
      configWord: (profile << 11) | (frequency << 7) | (channels << 3),
      headerBytes,
      frameBytes,
    };
  }

  get closed() {
    return this.#output.closed === true;
  }

  get error() {
    return this.#failure;
  }

  // Detached snapshot for stop-time diagnostics.
  get audioTiming() {
    if (this.#audioTiming === undefined) {
      return undefined;
    }
    let end = this.#output.tracks.get('audio')?.endTimestamp;
    return { ...this.#audioTiming, endOffsetMs: end === undefined ? undefined : end - this.#output.epochMs };
  }

  get videoTiming() {
    if (this.#videoTiming === undefined) {
      return undefined;
    }
    let timing = this.#videoTiming;
    // The reconnect boundary is one millisecond beyond the highest PTS.
    let end = this.#output.tracks.get('video').endTimestamp;
    return {
      units: timing.units,
      startOffsetMs: timing.units === 0 ? undefined : timing.minTimestamp - this.#output.epochMs,
      endOffsetMs: end === undefined ? undefined : end - 1 - this.#output.epochMs,
    };
  }

  get hasAudio() {
    return this.#output.audio !== undefined;
  }

  get waitingForDrain() {
    // Interleaved RTP shares one TCP socket. Packet sinks can drain each track separately.
    return this.#output.writePacket === undefined
      ? this.#socket?.writableNeedDrain === true
      : this.#blocked.has('video') === true && (this.hasAudio === false || this.#blocked.has('audio') === true);
  }

  blocked(type) {
    // Readiness and drain are separate gates. Neither FFmpeg spawning nor the
    // listener binding permits delivery before configuration and PLAY finish.
    return (
      this.#output.codec === undefined ||
      this.#audioPending === true ||
      this.#output.closed === true ||
      this.#blocked.has(type) === true ||
      (this.#output.writePacket === undefined && (this.#playing !== true || this.#socket?.writableNeedDrain === true))
    );
  }

  queuedBytes() {
    // TCP owns the only pending-delivery queue; there is no second packet queue.
    return this.#socket?.writableLength ?? 0;
  }

  resume(type) {
    // The injected sink owns drain notification; wake delivery when it can resume.
    this.#blocked.delete(type);
    this.#onReady?.();
  }

  // The muxer alone knows which source clock is mapped onto this RTP session.
  get sourceGeneration() {
    return this.#generation;
  }

  setSourceEpoch(timestamp, generation = 0) {
    if (Number.isFinite(timestamp) !== true) {
      return;
    }

    if (this.#generation !== generation) {
      // A reconnect changes the source epoch, not the established output clock.
      // Translate both tracks once; never repair individual packet durations.
      let end = timestamp;
      for (let track of this.#output.tracks.values()) {
        end = Math.max(end, track.endTimestamp ?? timestamp);
      }
      this.#sourceOffset = end - timestamp;
      this.#nextAudioTimestamp = undefined;
      this.#generation = generation;
    }

    this.#output.epochMs ??= timestamp + this.#sourceOffset;

    // A late first audio batch can precede the video that established this
    // epoch. Return the previous audio boundary in the new source clock.
    let audioEnd = this.#output.tracks.get('audio')?.endTimestamp;
    return audioEnd === undefined ? undefined : audioEnd - this.#sourceOffset;
  }

  #start(timestamp) {
    if (this.#output.closed === true) {
      throw new Error('Output is closed');
    }
    if (this.#output.codec === undefined) {
      throw new Error('Video codec is not ready');
    }
    if (this.#audioPending === true) {
      throw new Error('AAC configuration is not ready');
    }
    if (Number.isFinite(timestamp) !== true) {
      throw new TypeError('Expected source media time');
    }
    if (this.#output.writePacket === undefined && this.#playing !== true) {
      throw new Error('RTP receiver has not completed PLAY');
    }
    if (this.#output.epochMs === undefined) {
      this.#output.epochMs = timestamp;
    }
    if (this.#output.playbackEpochUnixMs === undefined) {
      this.#output.playbackEpochUnixMs = this.#unixNow();
      // Establish both clock origins before either track delivers media. Otherwise
      // a receiver can independently zero the first audio packet and lose its offset.
      if (this.#output.writePacket === undefined) {
        this.#report(this.#output, this.#output.playbackEpochUnixMs);
      }
    }
  }

  writeVideo(data, timestamp, { vps, sps, pps } = {}) {
    timestamp += this.#sourceOffset;
    this.#start(timestamp);
    if (this.blocked('video') === true) {
      throw new Error('Video output must drain before the next frame');
    }

    let codec = this.#output.codec;
    let nalUnits = Array.isArray(data) === true ? data : codec.getNALUnits(data).map((nal) => nal.data);
    if (nalUnits.length === 0) {
      throw new TypeError('Expected complete ' + codec.name + ' access units');
    }

    // Prepend missing decoder configuration without changing retained frames.
    if (vps !== undefined || sps !== undefined || pps !== undefined) {
      if (vps !== undefined && codec !== H265) {
        throw new TypeError('Unexpected VPS for H264');
      }
      nalUnits = [vps, sps, pps].filter((nal) => nal !== undefined).concat(nalUnits);
    }
    let header = codec.NALUS.HEADER_BYTES;
    let fragmentSize = this.#output.payloadBytes - header - 1;
    let encodedBytes = 0;
    let payloadBytes = 0;

    for (let nal of nalUnits) {
      if (codec.getNALType(nal) === undefined) {
        throw new TypeError('Expected complete ' + codec.name + ' access units');
      }
      payloadBytes += nal.length;
      let packets = nal.length <= this.#output.payloadBytes ? 1 : Math.ceil((nal.length - header) / fragmentSize);
      encodedBytes += nal.length + packets * (17 + header);
    }
    this.#reserve(payloadBytes, encodedBytes);
    this.#writeVideo(this.#output, { timestamp, nalUnits });
    return this.blocked('video') !== true;
  }

  writeAudio(data, timestamp) {
    timestamp += this.#sourceOffset;
    this.#start(timestamp);
    if (this.blocked('audio') === true) {
      throw new Error('Audio output must drain before the next frame');
    }
    try {
      let batch =
        Buffer.isBuffer(data) === true ? RTPMuxer.normaliseAudio(data, this.#adtsAudio === true ? 'aac' : this.#output.audio?.codec) : data;
      if (
        batch?.codec !== this.#output.audio?.codec ||
        Array.isArray(batch?.frames) !== true ||
        batch.frames.length === 0 ||
        batch.frames.length > MAX_AAC_FRAMES_PER_UNIT
      ) {
        throw new TypeError('Expected normalized audio matching the output codec');
      }
      if (this.#adtsAudio === true && batch.configWord !== this.#output.audio.config.readUInt16BE(0)) {
        throw new Error('ADTS audio format changed during an RTP session');
      }

      // Codec parsing is shared, but receiver packet and pending-byte limits are
      // local. Check the whole batch before sending any of its access units.
      let payloadBytes = 0;
      let encodedBytes = 0;
      for (let frame of batch.frames) {
        if (Buffer.isBuffer(frame.data) !== true || frame.data.length === 0) {
          throw new TypeError('Expected audio bytes');
        }
        if (batch.codec === 'aac-lc' && frame.data.length >= 2 && frame.data[0] === 0xff && (frame.data[1] & 0xf6) === 0xf0) {
          throw new TypeError('Remove ADTS framing before AAC packetization');
        }
        if (
          batch.codec === 'opus'
            ? frame.data.length > this.#output.payloadBytes
            : frame.data.length > 8191 || frame.data.length + 4 > this.#output.payloadBytes
        ) {
          throw new RangeError(batch.codec === 'opus' ? 'Opus packet exceeds output packet budget' : 'AAC AU requires fragmentation');
        }
        payloadBytes += frame.data.length;
        encodedBytes += frame.data.length + (batch.codec === 'opus' ? 16 : 20);
      }
      this.#reserve(payloadBytes, encodedBytes);
      let samples = 0;
      for (let frame of batch.frames) {
        this.#writeAudio(this.#output, {
          timestamp: timestamp + (samples * 1000) / this.#output.audio.sampleRate,
          data: frame.data,
          samples: frame.samples,
        });
        samples += frame.samples ?? 0;
      }
    } catch (error) {
      // Preserve standalone ADTS failure handling. Streamer retires the exact
      // output owner for other packetization failures, leaving siblings running.
      if (this.#adtsAudio === true) {
        this.#fail(error);
      }
      throw error;
    }
    return this.blocked('audio') !== true;
  }

  tick(unixMs = this.#unixNow()) {
    if (this.#failure !== undefined) {
      throw this.#failure;
    }
    if (this.#output.closed === true || this.#output.playbackEpochUnixMs === undefined) {
      return;
    }
    if (this.#output.writePacket === undefined && (this.#playing !== true || this.#socket.writableNeedDrain === true)) {
      return;
    }

    // A scheduler tick is timestamped before processing its outputs. First media
    // can start playback later in that same tick; wait for a current tick rather
    // than reporting a time before playback began.
    if (unixMs < this.#output.playbackEpochUnixMs) {
      return;
    }

    // Streamer's scheduler drives reports; packetization never adds another timer.
    if (this.#output.lastReportUnixMs === undefined || unixMs - this.#output.lastReportUnixMs >= 1000) {
      this.#report(this.#output, unixMs);
    }
  }

  #reserve(payloadBytes, encodedBytes) {
    // Reserve capacity for the complete access unit before emitting any prefix or
    // fragment. A false TCP write can then safely finish this bounded unit.
    if (payloadBytes > MAX_ACCESS_UNIT_BYTES || encodedBytes + this.queuedBytes() > MAX_PENDING_BYTES) {
      throw new Error('RTP access unit exceeds the pending-delivery limit');
    }
  }

  #snapshotAudio(audio) {
    if (
      audio !== undefined &&
      (['opus', 'aac-lc'].includes(audio?.codec) !== true ||
        Number.isInteger(audio.sampleRate) !== true ||
        audio.sampleRate < 8000 ||
        audio.sampleRate > 96000 ||
        [1, 2].includes(audio.channels) !== true)
    ) {
      throw new TypeError('Expected supported mono/stereo audio format');
    }

    // Opus RTP always uses a 48 kHz clock, independent of its encoded audio bandwidth.
    if (audio?.codec === 'opus' && audio.sampleRate !== 48000) {
      throw new TypeError('Opus RTP clock must be 48000 Hz');
    }

    // Snapshot format metadata so caller mutation cannot change an active clock.
    audio = audio === undefined ? undefined : { ...audio };

    // Support two-byte AAC-LC configuration with 1024 samples per access unit.
    // Check the supplied AudioSpecificConfig against the declared track format.
    if (audio?.codec === 'aac-lc') {
      let config = audio.config;
      if (
        Buffer.isBuffer(config) !== true ||
        config.length !== 2 ||
        config[0] >> 3 !== 2 ||
        AAC_SAMPLE_RATES[((config[0] & 7) << 1) | (config[1] >> 7)] !== audio.sampleRate ||
        ((config[1] >> 3) & 15) !== audio.channels ||
        (config[1] & 7) !== 0
      ) {
        throw new TypeError('AAC-LC AudioSpecificConfig must match audio format');
      }
    }

    return audio;
  }

  #timestampFor(output, track, sourceMs) {
    // Preserve source intervals independently of delivery order. A late track
    // can start before the shared epoch; unsigned conversion wraps that negative
    // offset into its RTP clock without shifting the audio/video relationship.
    return (track.origin + Math.round(((sourceMs - output.epochMs) * track.rate) / 1000)) >>> 0;
  }

  #validateTime(output, track, timestamp) {
    // The shared epoch is a clock reference, not a lower bound. A track first
    // observed later can carry earlier source time. Video access units are sent
    // in decode order, with potentially backwards PTS (RFC 3550 section 5.1).
    // Audio still requires increasing sample timestamps.
    if (output.closed === true) {
      throw new Error('Output is closed');
    }
    if (
      Number.isFinite(timestamp) !== true ||
      (track.lastTimestamp !== undefined &&
        (timestamp === track.lastTimestamp || (track.name === 'audio' && timestamp < track.lastTimestamp)))
    ) {
      throw new RangeError(
        track.name === 'video' ? 'Expected distinct source presentation times' : 'Expected increasing source presentation times',
      );
    }
  }

  #allocatePacket(output, track, kind, bytes) {
    try {
      if (output.closed === true) {
        throw new Error('Output is closed');
      }
      if (output.writePacket !== undefined) {
        return Buffer.allocUnsafe(bytes);
      }

      let pair = this.#channels.get(track.name);
      if (this.#playing !== true || pair === undefined) {
        throw new Error('RTP receiver has not completed PLAY');
      }
      if (bytes + 4 + this.queuedBytes() > MAX_PENDING_BYTES) {
        throw new Error('RTP pending-delivery limit exceeded');
      }

      // Allocate the complete TCP wire packet before writing any payload. RTP
      // and RTCP share the interleaved header; injected sinks receive bare packets.
      let data = Buffer.allocUnsafe(4 + bytes);
      data[0] = 0x24;
      data[1] = pair[kind === 'rtp' ? 0 : 1];
      data.writeUInt16BE(bytes, 2);
      return data;
    } catch (error) {
      this.#fail(error);
      throw error;
    }
  }

  #send(output, data, track, kind) {
    try {
      // A false write means accepted but waiting for drain; never retry this packet.
      let accepted = output.writePacket !== undefined ? output.writePacket(data, { track: track.name, kind }) : this.#socket.write(data);
      if (accepted === false) {
        this.#blocked.add(track.name);
      }
    } catch (error) {
      // A failed sink may already have received part of this access unit.
      this.#fail(error);
      throw error;
    }
  }

  #packet(output, track, payload, timestamp, marker, { start = 0, end = payload.length, format = undefined } = {}) {
    let prefixBytes = format === 'fu' ? output.codec.NALUS.HEADER_BYTES + 1 : format === 'aac' ? 4 : 0;
    let payloadBytes = prefixBytes + end - start;
    let data = this.#allocatePacket(output, track, 'rtp', RTP_PACKET_HEADER_SIZE + payloadBytes);
    let offset = output.writePacket === undefined ? 4 : 0;

    // Fixed RTP v2 header, without CSRCs, extensions or padding.
    data[offset] = 0x80;
    data[offset + 1] = track.payloadType | (marker === true ? 0x80 : 0);
    data.writeUInt16BE(track.sequence, offset + 2);
    track.sequence = (track.sequence + 1) & 0xffff;
    data.writeUInt32BE(timestamp, offset + 4);
    data.writeUInt32BE(track.ssrc, offset + 8);
    offset += RTP_PACKET_HEADER_SIZE;

    // Write codec payload headers into their final positions. FU-A replaces the
    // original NAL header; AAC carries a 13-bit AU size and zero AU index.
    if (format === 'fu') {
      output.codec.writeFragmentHeader(data, offset, payload, start, end);
    } else if (format === 'aac') {
      data.writeUInt16BE(16, offset);
      data.writeUInt16BE((end - start) << 3, offset + 2);
    }
    payload.copy(data, offset + prefixBytes, start, end);
    this.#send(output, data, track, 'rtp');

    // Sender-report octets exclude RTP and RTSP headers, but include codec headers.
    track.packets = (track.packets + 1) >>> 0;
    track.octets = (track.octets + payloadBytes) >>> 0;
  }

  #writeVideo(output, { timestamp, nalUnits }) {
    // Input contains one complete access unit with Annex-B prefixes already removed.
    let track = output.tracks.get('video');
    this.#validateTime(output, track, timestamp);
    let rtpTimestamp = this.#timestampFor(output, track, timestamp);
    track.lastTimestamp = timestamp;
    // A reconnect must follow the highest PTS, even when the last unit was a B-frame.
    track.endTimestamp = Math.max(track.endTimestamp ?? -Infinity, timestamp + 1);
    if (this.#videoTiming !== undefined) {
      this.#videoTiming.minTimestamp = Math.min(this.#videoTiming.minTimestamp, timestamp);
      this.#videoTiming.units++;
    }
    for (let index = 0; index < nalUnits.length; index += 1) {
      let nal = nalUnits[index];
      let lastNAL = index === nalUnits.length - 1;
      if (nal.length <= output.payloadBytes) {
        this.#packet(output, track, nal, rtpTimestamp, lastNAL);
        continue;
      }

      // Replace the NAL header with a payload header and one FU byte.
      // Only the final packet of the complete access unit carries the marker bit.
      let header = output.codec.NALUS.HEADER_BYTES;
      for (let offset = header; offset < nal.length;) {
        let end = Math.min(nal.length, offset + output.payloadBytes - header - 1);
        this.#packet(output, track, nal, rtpTimestamp, lastNAL === true && end === nal.length, {
          start: offset,
          end,
          format: 'fu',
        });
        offset = end;
      }
    }
  }

  #writeAudio(output, { timestamp, data, samples }) {
    // The timestamp describes the first audio sample on the shared source timeline.
    if (output.closed === true) {
      throw new Error('Output is closed');
    }

    let track = output.tracks.get('audio');
    if (track === undefined) {
      throw new Error('Audio was not configured');
    }

    this.#validateTime(output, track, timestamp);
    // The public write preflights all payloads before sending a batch. Only
    // receiver time validation and wire framing remain on each access-unit write.
    let rtpTimestamp = this.#timestampFor(output, track, timestamp);
    let isAAC = output.audio.codec === 'aac-lc';
    track.lastTimestamp = timestamp;
    this.#packet(output, track, data, rtpTimestamp, isAAC, { format: isAAC === true ? 'aac' : undefined });

    // Joining a new source must not overlap the final encoded samples from its
    // predecessor. This changes only the common generation offset, never the
    // spacing or relative presentation times within a source session.
    track.endTimestamp = timestamp + (samples === undefined ? 1 : (samples * 1000) / track.rate);
    if (this.#audioTiming !== undefined) {
      let timing = this.#audioTiming;
      timing.startOffsetMs ??= timestamp - output.epochMs;
      timing.units++;
      if (this.#nextAudioTimestamp !== undefined) {
        // Compare the actual wire clock, preserving signed differences through
        // rollover. Ignore sub-millisecond quantisation rather than reporting noise.
        let difference = ((((rtpTimestamp - this.#nextAudioTimestamp + 0x80000000) >>> 0) - 0x80000000) * 1000) / track.rate;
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
        this.#nextAudioTimestamp = (rtpTimestamp + samples) >>> 0;
      }
    }
  }

  #report(output, unixMs) {
    // Sender reports pair actual send time with the corresponding playback position.
    // The last packet timestamp may be ahead of that position during prebuffer replay.
    if (output.closed === true) {
      throw new Error('Output is closed');
    }

    if (
      Number.isFinite(unixMs) !== true ||
      unixMs < output.playbackEpochUnixMs ||
      (output.lastReportUnixMs !== undefined && unixMs < output.lastReportUnixMs)
    ) {
      throw new RangeError('Expected increasing report send time');
    }
    output.lastReportUnixMs = unixMs;
    // RTCP uses NTP's 1900 epoch and a 32-bit fractional second. Derive the
    // matching source position from elapsed playback time, not queued media time.
    let seconds = Math.floor(unixMs / 1000);
    let ntpSeconds = (seconds + 2208988800) >>> 0;
    let ntpFraction = Math.floor(((unixMs - seconds * 1000) / 1000) * 0x100000000) >>> 0;
    let sourceMs = output.epochMs + unixMs - output.playbackEpochUnixMs;

    for (let track of output.tracks.values()) {
      // Build a compound RTCP sender report followed by an SDES CNAME chunk.
      // Audio and video share the NTP reference and CNAME while keeping separate SSRCs.
      // RTCP lengths count 32-bit words excluding each packet's first word.
      // Zero-fill the report body for the SDES end marker and alignment padding.
      let sdesBytes = Math.ceil((4 + 4 + 2 + output.cname.length + 1) / 4) * 4;
      let data = this.#allocatePacket(output, track, 'rtcp', 28 + sdesBytes);
      let compound = output.writePacket === undefined ? data.subarray(4) : data;
      compound.fill(0);
      compound[0] = 0x80;
      compound[1] = 200;
      compound.writeUInt16BE(6, 2);
      compound.writeUInt32BE(track.ssrc, 4);
      compound.writeUInt32BE(ntpSeconds, 8);
      compound.writeUInt32BE(ntpFraction, 12);
      compound.writeUInt32BE(this.#timestampFor(output, track, sourceMs), 16);
      compound.writeUInt32BE(track.packets, 20);
      compound.writeUInt32BE(track.octets, 24);
      compound[28] = 0x81;
      compound[29] = 202;
      compound.writeUInt16BE(sdesBytes / 4 - 1, 30);
      compound.writeUInt32BE(track.ssrc, 32);
      compound[36] = 1;
      compound[37] = output.cname.length;
      output.cname.copy(compound, 38);
      this.#send(output, data, track, 'rtcp');
    }
  }

  close() {
    if (this.#closing !== undefined) {
      return this.#closing;
    }
    // Retire delivery synchronously, then await both bound listener and client.
    // Waiting for pending listen avoids a stop-before-listen socket leak.
    this.#output.closed = true;
    this.#playing = false;
    this.#blocked.clear();
    this.#socket?.destroy();
    for (let candidate of this.#candidates) {
      this.#rejectReceiver(candidate);
    }
    this.#descriptionCSeq = undefined;
    this.#closing = (async () => {
      // A failed listen still needs the close attempt below; its original error
      // remains available through error. Repeated closes share this same promise.
      await this.#prepared?.catch(() => {});
      UDPPorts.release(this.#ports.audioControl);
      UDPPorts.release(this.#ports.talkback);
      try {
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
      } finally {
        // A UDP close failure must not leave the RTSP listener behind.
        if (this.#server !== undefined) {
          await new Promise((resolve, reject) => {
            this.#server.close((error) => {
              if (error !== undefined && error.code !== 'ERR_SERVER_NOT_RUNNING') {
                reject(error);
              } else {
                resolve();
              }
            });
          });
        }
      }
    })();
    // Publish only after closure is awaitable: consumer teardown may call close again.
    this.#onClose?.(this.#failure);
    return this.#closing;
  }
}
