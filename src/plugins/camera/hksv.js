// HKSV
// Part of homebridge-nest-accfactory
//
// HomeKit Secure Video delegates for H.264 live streams and recordings.
// Manages stream preparation, SRTP sessions and the RTCP watchdog that closes
// a live stream when HomeKit stops sending feedback.
//
// HomeKit selects the recording configuration. Streamer retains pre-event
// media and supplies each recording with fragmented MP4 output from FFmpeg.
// The recording delegate delivers complete fragments to HAP-NodeJS.
//
// Code version 2026.12.20
// Mark Hulskamp
'use strict';

// Define node.js modules
import { Buffer } from 'node:buffer';
import dgram from 'node:dgram';

// Define our modules
import FFmpeg from './ffmpeg.js';
import Streamer from './streamer.js';
import { UDPPorts } from '../../utils.js';

// Define constants
import { CAMERA_PREBUFFER_LENGTH } from '../../consts.js';

// Legacy HKSV offers a smaller set of recording modes than live viewing.
const RECORDING_HEIGHTS = new Map([
  [16 / 9, [1080, 720, 540]],
  [4 / 3, [1200, 960, 720]],
  [3 / 4, [1280, 1024, 640]],
  [9 / 16, [1920, 1280, 960]],
  [1, [1440, 1080, 720]],
]);

// HKSV object
export default class HKSV {
  name = 'HomeKit Secure Video';
  videoCodec = 'h264';
  audioCodec = 'aac-eld';

  #camera = undefined;
  #setup = undefined;
  #closed = false;
  #liveSessions = new Map(); // Own each live session from port allocation through teardown
  #recordingSessions = new Map(); // Exact recording owners from RTP preparation through FFmpeg completion
  #declinedRecording = undefined; // HAP permits one recording request at a time and echoes its cancellation on close
  #recordingConfig = {}; // HomeKit Secure Video recording configuration

  constructor(camera, setup = camera.videoSetup()) {
    this.#camera = camera;
    this.#setup = setup;
  }

  reportMotion(detected) {
    let camera = this.#camera;
    // Older HAP versions and controllers without a recording delegate use our sensor directly.
    if (typeof camera.controller?.updateMotionDetected === 'function' && camera.controller.recordingManagement !== undefined) {
      camera.controller.updateMotionDetected(detected);
    } else {
      camera.motionService?.updateCharacteristic(camera.hap.Characteristic.MotionDetected, detected);
    }
  }

  get controllerOptions() {
    let camera = this.#camera;
    let hap = camera.hap;
    let type = hap.VideoCodecType.H264;
    let controller = { cameraStreamCount: camera.deviceData.maxStreams, delegate: this };
    if (camera.ffmpeg instanceof FFmpeg === false) {
      return {
        ...controller,
        streamingOptions: {
          supportedCryptoSuites: [hap.SRTPCryptoSuites.NONE],
          video: { resolutions: [], codec: { type, profiles: [], levels: [] } },
          audio: { twoWayAudio: false, codecs: [] },
        },
        recording: undefined,
        sensors: undefined,
      };
    }

    let resolutions = [];
    let recordingResolutions = [];
    // Keep unusual reported ratios proportional. Missing or unusable metadata
    // falls back to widescreen as it does for older camera resources.
    for (let ratio of [camera.deviceData.aspect_ratio, 16 / 9]) {
      if (Number.isFinite(ratio) === false || ratio <= 0) {
        continue;
      }
      let modes = ratio === this.#setup.modes.ratio ? this.#setup.modes : undefined;
      let recording = RECORDING_HEIGHTS.get(ratio);
      for (let height of modes?.heights ?? [1440, 1200, 1080, 960, 864, 768, 720, 540, 480, 384, 360, 240, 180]) {
        // Legacy portrait cameras use at most 960x1280.
        if (ratio === 3 / 4 && height > 1280) {
          continue;
        }
        let width = Math.round((height * ratio) / 2) * 2;
        if (width <= 0 || width > 2560) {
          continue;
        }
        // Keep live modes in one TLV8 fragment. Watch negotiation can fail when its mode crosses byte 255.
        resolutions.push([width, height, 30]);

        // For unlisted ratios, limit recordings to 1080p by area and exclude preview sizes.
        let record = recording?.includes(height) ?? (width * height <= 1920 * 1080 && Math.min(width, height) >= 360);
        if (height === modes?.limit || record === true) {
          recordingResolutions.push([width, height, 30]);
        }
      }
      if (recordingResolutions.length === 0) {
        resolutions = [];
        continue;
      }
      if (ratio === 3 / 4) {
        // Keep landscape compatibility options after the native portrait modes.
        resolutions.push([320, 240, 30]);
        if (modes.limit === undefined || modes.limit >= 1280) {
          recordingResolutions.push([1280, 720, 30]);
        }
      }
      break;
    }

    // Apple Watch requires this live option even on non-4:3 cameras.
    resolutions.push([320, 240, 15]);

    let profiles = [hap.H264Profile.BASELINE, hap.H264Profile.MAIN];
    let levels = [hap.H264Level.LEVEL3_1, hap.H264Level.LEVEL3_2, hap.H264Level.LEVEL4_0];
    let transport = this.#setup.transport;
    return {
      ...controller,
      streamingOptions: {
        supportedCryptoSuites: [hap.SRTPCryptoSuites.NONE, hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: { resolutions, codec: { type, profiles: [...profiles, hap.H264Profile.HIGH], levels } },
        audio: {
          twoWayAudio: camera.supportsTalkback(this.audioCodec, transport?.TALKBACK_CODEC),
          codecs: [{ type: hap.AudioStreamingCodecType.AAC_ELD, samplerate: hap.AudioStreamingSamplerate.KHZ_16, audioChannel: 1 }],
        },
      },
      recording: {
        delegate: this,
        options: {
          overrideEventTriggerOptions: [hap.EventTriggerOption.MOTION, hap.EventTriggerOption.DOORBELL],
          mediaContainerConfiguration: [{ fragmentLength: 4000, type: hap.MediaContainerType.FRAGMENTED_MP4 }],
          prebufferLength: CAMERA_PREBUFFER_LENGTH,
          video: { resolutions: recordingResolutions, parameters: { profiles, levels }, type },
          audio: {
            codecs: [{ type: hap.AudioRecordingCodecType.AAC_LC, samplerate: hap.AudioRecordingSamplerate.KHZ_16, audioChannel: 1 }],
          },
        },
      },
      sensors: { motion: camera.motionService !== undefined ? camera.motionService : false },
    };
  }

  handleSnapshotRequest(request, callback) {
    // Only HKSV3 supplies a tier keyframe. Legacy requests specify the image size.
    return this.#camera.handleSnapshotRequest({ width: request?.width, height: request?.height }, callback);
  }

  async onTimer(message) {
    // Use the normal stop path when HomeKit stops sending RTCP reports.
    if (message.timer === 'live-rtcp-' + message.sessionID && this.#liveSessions.has(message.sessionID) === true) {
      await this.handleStreamRequest({ type: this.#camera.hap.StreamRequestTypes.STOP, sessionID: message.sessionID });
    }
  }

  shutdown() {
    this.#closed = true;
    for (let sessionID of [...this.#liveSessions.keys()]) {
      this.#cleanupLiveSession(sessionID);
    }
    this.stopRecording();
  }

  async prepareStream(request, callback) {
    let camera = this.#camera;

    if (this.#closed === true) {
      return callback(new Error('Camera is shutting down'));
    }
    if (this.#liveSessions.has(request.sessionID) === true) {
      this.#cleanupLiveSession(request.sessionID);
    }

    // HomeKit supplies the destination ports now and selects the video mode at START.
    // The ports we return below receive video feedback and incoming audio.
    let { video, audio, targetAddress } = request;
    let target = {
      address: targetAddress,
      videoPort: video.port,
      audioPort: audio.port,
      videoSuite: camera.hap.SRTPCryptoSuites[video.srtpCryptoSuite],
      audioSuite: camera.hap.SRTPCryptoSuites[audio.srtpCryptoSuite],
      videoSRTP: Buffer.concat([video.srtp_key, video.srtp_salt]),
      audioSRTP: Buffer.concat([audio.srtp_key, audio.srtp_salt]),
      videoSSRC: camera.hap.CameraController.generateSynchronisationSource(),
      audioSSRC: camera.hap.CameraController.generateSynchronisationSource(),
    };
    let sessionInfo = { target, family: targetAddress.includes(':') === true ? 'udp6' : 'udp4' };

    // STOP, shutdown or a replacement can retire this session during either allocation.
    // Cleanup releases assigned ports. Only the allocating caller owns a late result.
    this.#liveSessions.set(request.sessionID, sessionInfo);
    for (let key of ['localVideoPort', 'rtpSplitterPort']) {
      let port = undefined;
      try {
        port = await UDPPorts.allocate(sessionInfo.family);
      } catch (error) {
        if (this.#liveSessions.get(request.sessionID) === sessionInfo) {
          this.#cleanupLiveSession(request.sessionID);
          camera.log?.debug?.('Failed to reserve live video ports for "%s"', camera.deviceData.description);
        }
        return callback(error);
      }
      if (this.#liveSessions.get(request.sessionID) !== sessionInfo) {
        UDPPorts.release(port);
        return callback(new Error('Live video preparation cancelled'));
      }
      sessionInfo[key] = port;
    }

    let response = {
      video: { port: sessionInfo.localVideoPort, ssrc: target.videoSSRC, srtp_key: video.srtp_key, srtp_salt: video.srtp_salt },
      audio: { port: sessionInfo.rtpSplitterPort, ssrc: target.audioSSRC, srtp_key: audio.srtp_key, srtp_salt: audio.srtp_salt },
    };

    if (camera.deviceData.ffmpeg?.debug === true) {
      camera.log?.debug?.('Prepared HomeKit live video for "%s"', camera.deviceData.description);
    }
    callback(undefined, response);
  }

  async handleStreamRequest(request, callback) {
    let camera = this.#camera;
    let session = this.#liveSessions.get(request.sessionID);

    if (request.type === camera.hap.StreamRequestTypes.START) {
      if (session?.rtpSplitterPort === undefined) {
        camera.log?.debug?.('HomeKit requested live video without a prepared session for "%s"', camera.deviceData.description);
        return callback?.(new Error('Live video session was not prepared'));
      }
      camera.log?.debug?.(
        'HomeKit requested live video %dx%d @ %d fps for "%s"',
        request.video?.width,
        request.video?.height,
        request.video?.fps,
        camera.deviceData.description,
      );

      if (camera.streamer === undefined) {
        camera.log?.error?.(
          'Received request to start live video for "%s" however we do not have any associated streaming protocol support',
          camera.deviceData.description,
        );
        this.#cleanupLiveSession(request.sessionID);
        return callback?.(new Error('Camera streamer unavailable'));
      }

      if (camera.ffmpeg instanceof FFmpeg === false) {
        camera.log?.warn?.(
          'Received request to start live video for "%s" however we do not have a valid ffmpeg binary',
          camera.deviceData.description,
        );
        this.#cleanupLiveSession(request.sessionID);
        return callback?.(new Error('FFmpeg unavailable'));
      }

      // A muted microphone can still have a negotiated audio track. Only open
      // the return path when the camera allows audio and the transport supports it.
      let codecs = camera.streamer.codecs;
      let includeAudio =
        request.audio?.codec !== undefined && camera.deviceData.has_microphone !== false && codecs.audio !== undefined;

      let audioCodec = includeAudio === true && request.audio.codec === camera.hap.AudioStreamingCodecType.AAC_ELD ? 'aac-eld' : 'opus';
      let enableTalkback =
        includeAudio === true &&
        camera.deviceData.audio_enabled === true &&
        camera.supportsTalkback(audioCodec, codecs.talkback);

      try {
        session.controller = new AbortController();
        session.output = await camera.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.START_LIVE, {
          sessionID: request.sessionID,
          options: {
            includeAudio,
            family: session.family,
            talkback: enableTalkback === true ? { port: session.rtpSplitterPort, payloadType: request.audio.pt } : undefined,
            waitForReady: 2000,
            signal: session.controller.signal,
            onClose: (error, cause) => {
              if (this.#liveSessions.get(request.sessionID) !== session) {
                return;
              }
              if (error !== undefined) {
                camera.log?.error?.('Live output for "%s" stopped: %s', camera.deviceData.description, cause ?? 'output closed');
              }
              this.#cleanupLiveSession(request.sessionID);
              camera.controller?.forceStopStreamingSession?.(request.sessionID);
            },
          },
        });
        // STOP or a second preparation can arrive while the Nest source opens.
        // Only the original session may start FFmpeg with these ports and keys.
        if (this.#liveSessions.get(request.sessionID) !== session) {
          await session.output?.stop();
          return callback?.();
        }
        session.output.start(camera.ffmpeg, {
          video: {
            ...this.#homeKitVideo(request.video),
            width: request.video.width,
            height: request.video.height,
            fps: request.video.fps,
            bitRate: request.video.max_bit_rate,
            payloadType: request.video.pt,
            mtu: request.video.mtu,
          },
          audio:
            includeAudio === true
              ? {
                  codec: audioCodec,
                  sampleRate: request.audio.sample_rate * 1000,
                  bitRate: request.audio.max_bit_rate,
                  channels: request.audio.channel,
                  packetTime: request.audio.packet_time,
                  payloadType: request.audio.pt,
                }
              : undefined,
          target: session.target,
          sourceAudio: codecs.audio,
          talkbackCodec: codecs.talkback,
          hardware: camera.deviceData.ffmpeg.hwaccel === true,
          transcode: camera.deviceData.ffmpeg.transcode === true || codecs.video === Streamer.CODEC_TYPE.H265,
          onCommand: (kind, args) => camera.logCommand(kind, args),
        });

        // Allow startup time for the first RTCP report, then require regular HomeKit feedback.
        if (this.#liveSessions.get(request.sessionID) === session && session.rtcpSocket === undefined) {
          let timer = 'live-rtcp-' + request.sessionID;
          session.rtcpSocket = dgram.createSocket(session.family);
          camera.addTimer(timer, { delay: 30000, message: { sessionID: request.sessionID } });
          session.rtcpSocket.on('message', (packet) => {
            if (packet.length < 4 || packet[0] >> 6 !== 2 || packet[1] < 192 || packet[1] > 223) {
              return;
            }
            camera.addTimer(timer, {
              delay: Math.max(10000, (request.video.rtcp_interval ?? 5) * 2000),
              reset: true,
              message: { sessionID: request.sessionID },
            });
          });
          session.rtcpSocket.on('error', (error) => {
            // Leave the watchdog armed so a failed listener cannot leave a live session running indefinitely.
            camera.log?.warn?.('Live stream RTCP listener failed on "%s": %s', camera.deviceData.description, error.message);
          });
          session.rtcpSocket.bind(session.localVideoPort);
        }

        camera.log?.info?.(
          'Starting live stream from "%s"%s',
          camera.deviceData.description,
          enableTalkback === true ? ' (two-way audio enabled)' : '',
        );
      } catch (error) {
        if (this.#liveSessions.get(request.sessionID) === session) {
          this.#cleanupLiveSession(request.sessionID);
        }
        await session.output?.stop();
        if (typeof callback === 'function') {
          callback(error);
          return;
        }
        throw error;
      }
    }

    if (request.type === camera.hap.StreamRequestTypes.STOP && session !== undefined) {
      // Remove session ownership before awaiting source shutdown so a pending START cannot resume it.
      this.#cleanupLiveSession(request.sessionID);
      if (session.rtpSplitterPort === undefined) {
        return callback?.();
      }
      camera.controller?.forceStopStreamingSession?.(request.sessionID);
      await camera.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.STOP_LIVE, {
        sessionID: request.sessionID,
      });

      camera.log?.info?.('Live stream stopped on "%s"', camera.deviceData.description);
    }

    if (request.type === camera.hap.StreamRequestTypes.RECONFIGURE && session !== undefined) {
      camera.log?.debug?.(
        'Reconfiguration request ignored for live stream on "%s" - continuing with current parameters',
        camera.deviceData.description,
      );
    }

    callback?.();
  }

  // Taken and adapted from:
  // https://github.com/hjdhjd/homebridge-unifi-protect/blob/eee6a4e379272b659baa6c19986d51f5bf2cbbbc/src/protect-ffmpeg-record.ts
  async *handleRecordingStreamRequest(sessionID) {
    let camera = this.#camera;
    this.#declinedRecording = undefined;
    if (camera.deviceData.streaming_enabled !== true || camera.deviceData.online !== true || camera.deviceData.migrating === true) {
      return;
    }

    if (camera.ffmpeg instanceof FFmpeg === false) {
      camera.log?.warn?.(
        'Received request to start recording for "%s" however we do not have an ffmpeg binary present',
        camera.deviceData.description,
      );
      return;
    }

    if (camera.streamer === undefined) {
      camera.log?.error?.(
        'Received request to start recording for "%s" however we do not have any associated streaming protocol support',
        camera.deviceData.description,
      );
      return;
    }

    if (camera.motionService?.getCharacteristic(camera.hap.Characteristic.MotionDetected).value === false) {
      // An empty generator leaves HAP waiting for a final MP4 fragment that cannot arrive.
      camera.log?.debug?.('Declined recording for "%s" because no motion is active', camera.deviceData.description);
      this.#declinedRecording = sessionID;
      throw new camera.hap.HDSProtocolError(camera.hap.HDSProtocolSpecificErrorReason.CANCELLED);
    }

    if (this.#recordingConfig?.videoCodec === undefined) {
      camera.log?.debug?.(
        'Received request to start recording for "%s" before HKSV recording configuration was available',
        camera.deviceData.description,
      );
      return;
    }

    // HomeKit chooses the MP4 tracks. Streamer supplies silence while muted.
    let includeAudio =
      camera.deviceData.has_microphone !== false &&
      camera.streamer.codecs.audio !== undefined &&
      camera.controller?.recordingManagement?.recordingManagementService?.getCharacteristic(camera.hap.Characteristic.RecordingAudioActive)
        ?.value === camera.hap.Characteristic.RecordingAudioActive.ENABLE;

    // Keep one owner through RTP preparation and process startup. HomeKit close
    // or shutdown can retire it before either asynchronous stage completes.
    let recording = { controller: new AbortController(), output: undefined };
    this.stopRecording(sessionID);
    this.#recordingSessions.set(sessionID, recording);

    try {
      recording.output = await camera.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.START_RECORD, {
        sessionID,
        options: {
          includeAudio,
          recordTime: Date.now() - CAMERA_PREBUFFER_LENGTH,
          signal: recording.controller.signal,
          onClose: (error, cause) => {
            if (error !== undefined) {
              camera.log?.error?.('Recording output for "%s" stopped: %s', camera.deviceData.description, cause ?? 'output closed');
            }

            // The core already owns teardown. Preserve unexpected parser errors;
            // only a HomeKit cancellation should abort the fragment reader.
            if (this.#recordingSessions.get(sessionID) === recording) {
              this.#recordingSessions.delete(sessionID);
            }
          },
        },
      });
      if (this.#recordingSessions.get(sessionID) !== recording) {
        await recording.output?.stop();
        return;
      }

      // The hub selects recording dimensions and keyframe spacing independently
      // of any live view sharing this camera source.
      let config = this.#recordingConfig.videoCodec;
      recording.output.start(camera.ffmpeg, {
        video: {
          ...this.#homeKitVideo(config.parameters),
          width: config.resolution[0],
          height: config.resolution[1],
          fps: config.resolution[2],
          iFrameInterval: config.parameters.iFrameInterval,
          bitRate: config.parameters.bitRate,
        },
        includeAudio,
        sourceAudio: camera.streamer.codecs.audio,
        hardware: camera.deviceData.ffmpeg.hwaccel === true,
        onCommand: (kind, args) => camera.logCommand(kind, args),
      });
      camera.log?.info?.('Started recording from "%s"%s', camera.deviceData.description, includeAudio === false ? ' without audio' : '');

      // Keep isLast false for HAP-NodeJS issue #966. The readable owns stdout
      // backpressure and drains complete fragments even after FFmpeg exits.
      for await (let data of recording.output.fragments()) {
        // A pending read can finish after audio was disabled or this owner retired.
        if (recording.controller.signal.aborted === true) {
          break;
        }
        yield { data, isLast: false };
      }
    } finally {
      this.stopRecording(sessionID, recording);
      await recording.output?.stop();
    }
  }

  async closeRecordingStream(sessionID, closeReason) {
    let camera = this.#camera;
    // HAP echoes our cancellation when motion has already cleared. That request
    // never opened a recording, so there is no output to stop or failure to log.
    if (
      sessionID !== undefined &&
      this.#declinedRecording === sessionID &&
      closeReason === camera.hap.HDSProtocolSpecificErrorReason.CANCELLED
    ) {
      this.#declinedRecording = undefined;
      return;
    }

    // Cancel the exact HomeKit recording owner before awaiting source teardown.
    this.stopRecording(sessionID);
    await camera.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.STOP_RECORD, { sessionID });

    if (closeReason === camera.hap.HDSProtocolSpecificErrorReason.NORMAL) {
      camera.log?.info?.('Completed recording from "%s"', camera.deviceData.description);
    } else {
      camera.log?.warn?.(
        'Recording from "%s" completed with error. Reason was "%s"',
        camera.deviceData.description,
        camera.hap.HDSProtocolSpecificErrorReason?.[closeReason] || 'code ' + closeReason,
      );
    }
  }

  // Legacy HomeKit can already have recording enabled when a source is replaced
  // or comes back online. HAP owns the recording buffer for modern cameras.
  async resumeRecordingBuffer() {
    let camera = this.#camera;
    let service = camera.controller?.recordingManagement?.recordingManagementService;
    if (
      camera.streamer?.isBuffering() === false &&
      service !== undefined &&
      service.getCharacteristic(camera.hap.Characteristic.Active).value === camera.hap.Characteristic.Active.ACTIVE
    ) {
      await camera.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.START_BUFFER, { options: {} });
    }
  }

  async updateRecordingActive(enableRecording) {
    let camera = this.#camera;
    if (camera.streamer === undefined) {
      return;
    }

    if (enableRecording === true && camera.streamer.isBuffering() === false) {
      // Retain pre-event video while waiting for cloud motion notifications.
      camera.log?.info?.('Recording was turned on for "%s"', camera.deviceData.description);
      await camera.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.START_BUFFER, { options: {} });
    }

    if (enableRecording === false && camera.streamer.isBuffering() === true) {
      await camera.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.STOP_BUFFER);
      camera.log?.warn?.('Recording was turned off for "%s"', camera.deviceData.description);
    }
  }

  updateRecordingConfiguration(recordingConfig) {
    let camera = this.#camera;
    this.#recordingConfig = recordingConfig;
    let resolution = recordingConfig?.videoCodec?.resolution;
    if (Array.isArray(resolution) === true && resolution.length === 3) {
      camera.log?.debug?.(
        'HomeKit selected HKSV recording %dx%d @ %d fps for "%s"',
        resolution[0],
        resolution[1],
        resolution[2],
        camera.deviceData.description,
      );
    }
  }

  #homeKitVideo(video) {
    let camera = this.#camera;
    // HomeKit enums are interpreted here; encoder-specific values belong to FFmpeg.
    return {
      profile: video.profile === camera.hap.H264Profile.HIGH ? 'high' : video.profile === camera.hap.H264Profile.MAIN ? 'main' : 'baseline',
      level: video.level === camera.hap.H264Level.LEVEL4_0 ? '4.0' : video.level === camera.hap.H264Level.LEVEL3_2 ? '3.2' : '3.1',
    };
  }

  #cleanupLiveSession(sessionID) {
    let camera = this.#camera;
    let session = this.#liveSessions.get(sessionID);

    camera.removeTimer('live-rtcp-' + sessionID);
    session?.rtcpSocket?.removeAllListeners('message');
    try {
      session?.rtcpSocket?.close();
    } catch {
      // A listener whose bind failed may already be closed.
    }

    UDPPorts.release(session?.localVideoPort);
    UDPPorts.release(session?.rtpSplitterPort);

    // Abort can trigger onClose immediately. Remove the session first so the
    // callback recognises that cleanup is already underway.
    this.#liveSessions.delete(sessionID);
    session?.controller?.abort();
    session?.output?.stop().catch((error) => camera.log?.error?.('Live output cleanup failed: %s', error.message));
  }

  stopRecording(sessionID, owner) {
    let camera = this.#camera;
    for (let [id, recording] of this.#recordingSessions) {
      if ((sessionID === undefined || id === sessionID) && (owner === undefined || recording === owner)) {
        // Detach ownership first: stopping a process can notify lifecycle listeners.
        this.#recordingSessions.delete(id);
        recording.controller.abort();
        recording.output?.stop().catch((error) => camera.log?.error?.('Recording output cleanup failed: %s', error.message));
      }
    }
  }
}
