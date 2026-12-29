// HKSV
// Part of homebridge-nest-accfactory
//
// Standard HomeKit delegates for H.264 live streams and HomeKit Secure Video recordings.
// Manages stream preparation, SRTP sessions and the RTCP watchdog that closes
// a live stream when HomeKit stops sending feedback.
//
// HomeKit selects the recording configuration. Streamer retains pre-event
// media and supplies each recording with fragmented MP4 output from FFmpeg.
// The recording delegate delivers complete fragments to HAP-NodeJS.
//
// Code version 2026.12.28
// Mark Hulskamp
'use strict';

// Define node.js modules
import { Buffer } from 'node:buffer';
import dgram from 'node:dgram';
import { performance } from 'node:perf_hooks';

// Define our modules
import FFmpeg from './ffmpeg.js';
import Streamer from './streamer.js';
import { UDPPorts } from '../utils.js';

// Define constants
import { CAMERA_PREBUFFER_LENGTH } from '../consts.js';

// HomeKit advertises a smaller set of recording heights than live heights.
const VIDEO_MODES = new Map([
  [16 / 9, { live: [1440, 1080, 720, 540, 360, 180], recording: [1080, 720, 540] }],
  [4 / 3, { live: [1440, 1200, 1080, 960, 864, 768, 720, 480, 384, 360, 240], recording: [1200, 960, 720] }],
  [3 / 4, { live: [1280, 1024, 640, 480, 320], recording: [1280, 1024, 640] }],
  [9 / 16, { live: [1920, 1280, 960, 640, 320], recording: [1920, 1280, 960] }],
  [1, { live: [1440, 1080, 720, 540, 480, 320], recording: [1440, 1080, 720] }],
]);

// HKSV object
export default class HKSV {
  name = 'HomeKit Secure Video';
  videoCodec = 'h264';
  audioCodec = 'aac-eld';

  #camera = undefined;
  #closed = false;
  #liveSessions = new Map(); // Own each live session from port allocation through teardown
  #recordingSessions = new Map(); // Exact recording owners from RTP preparation through FFmpeg completion
  #declinedRecording = undefined; // HAP permits one recording request at a time and echoes its cancellation on close
  #recordingConfig = {}; // HomeKit Secure Video recording configuration

  constructor(camera) {
    this.#camera = camera;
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
      let modes = VIDEO_MODES.get(ratio);
      for (let height of modes?.live ?? [1440, 1200, 1080, 960, 864, 768, 720, 540, 480, 384, 360, 240, 180]) {
        let width = Math.round((height * ratio) / 2) * 2;
        if (width <= 0 || width > 2560) {
          continue;
        }
        // Keep live modes in one TLV8 fragment. Watch negotiation can fail when its mode crosses byte 255.
        resolutions.push([width, height, 30]);

        // For unlisted ratios, limit recordings to 1080p by area and exclude preview sizes.
        let record = modes?.recording.includes(height) ?? (width * height <= 1920 * 1080 && Math.min(width, height) >= 360);
        if (record === true) {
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
        recordingResolutions.push([1280, 720, 30]);
      }
      break;
    }

    // Apple Watch requires this live option even on non-4:3 cameras.
    resolutions.push([320, 240, 15]);

    let profiles = [hap.H264Profile.BASELINE, hap.H264Profile.MAIN];
    let levels = [hap.H264Level.LEVEL3_1, hap.H264Level.LEVEL3_2, hap.H264Level.LEVEL4_0];
    return {
      ...controller,
      streamingOptions: {
        supportedCryptoSuites: [hap.SRTPCryptoSuites.NONE, hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: { resolutions, codec: { type, profiles: [...profiles, hap.H264Profile.HIGH], levels } },
        audio: {
          twoWayAudio: camera.supportsWebRTC() === true && camera.supportsTalkback(this.audioCodec),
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
    // A timeout may already be queued when feedback resets it or the session ID is reused.
    if (
      message.timer === 'live-rtcp-' + message.sessionID &&
      message.watchdog !== undefined &&
      this.#liveSessions.get(message.sessionID)?.watchdog === message.watchdog
    ) {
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

      let streamer = camera.streamer;
      if (streamer === undefined) {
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
      // the return path when the microphone and speaker are available.
      let includeAudio = request.audio?.codec !== undefined && camera.deviceData.has_microphone !== false;

      let audioCodec = includeAudio === true && request.audio.codec === camera.hap.AudioStreamingCodecType.AAC_ELD ? 'aac-eld' : 'opus';
      let enableTalkback =
        includeAudio === true &&
        camera.deviceData.audio_enabled === true &&
        camera.supportsTalkback(audioCodec);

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
        if (camera.controller?.streamingAllowed === false) {
          throw new Error('HomeKit streaming was disabled during startup');
        }
        if (session.output === undefined || camera.streamer !== streamer) {
          throw new Error('Camera streamer unavailable');
        }
        // Check the source codec after acquisition, when negotiation may have changed it.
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
          hardware: camera.deviceData.ffmpeg.hwaccel === true,
          transcode: camera.deviceData.ffmpeg.transcode === true || streamer.videoCodec === Streamer.CODEC_TYPE.H265,
          onCommand: camera.logCommand,
        });

        // Allow startup time for the first RTCP report, then require regular HomeKit feedback.
        if (this.#liveSessions.get(request.sessionID) === session && session.rtcpSocket === undefined) {
          let timer = 'live-rtcp-' + request.sessionID;
          session.rtcpSocket = dgram.createSocket(session.family);
          session.watchdog = Symbol();
          camera.addTimer(timer, { delay: 30000, message: { sessionID: request.sessionID, watchdog: session.watchdog } });
          session.rtcpSocket.on('message', (packet) => {
            if (
              this.#liveSessions.get(request.sessionID) !== session ||
              packet.length < 4 || packet[0] >> 6 !== 2 || packet[1] < 192 || packet[1] > 223
            ) {
              return;
            }
            session.watchdog = Symbol();
            camera.addTimer(timer, {
              delay: Math.max(10000, (request.video.rtcp_interval ?? 5) * 2000),
              reset: true,
              message: { sessionID: request.sessionID, watchdog: session.watchdog },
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
  async *handleRecordingStreamRequest(sessionID, signal) {
    if (this.#closed === true || signal?.aborted === true) {
      return;
    }
    let camera = this.#camera;
    this.#declinedRecording = undefined;
    if (camera.deviceData.streaming_enabled !== true || camera.deviceData.online !== true) {
      return;
    }

    if (camera.ffmpeg instanceof FFmpeg === false) {
      camera.log?.warn?.(
        'Received request to start recording for "%s" however we do not have an ffmpeg binary present',
        camera.deviceData.description,
      );
      return;
    }

    let streamer = camera.streamer;
    if (streamer === undefined) {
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
      camera.hap.Characteristic.RecordingAudioActive !== undefined &&
      camera.controller?.recordingManagement?.recordingManagementService?.getCharacteristic(camera.hap.Characteristic.RecordingAudioActive)
        ?.value === camera.hap.Characteristic.RecordingAudioActive.ENABLE;

    // Keep one owner through RTP preparation and process startup. HomeKit close
    // or shutdown can retire it before either asynchronous stage completes.
    let recording = { controller: new AbortController(), output: undefined };
    // HAP aborts before closing the iterator. Local shutdown and privacy changes
    // must also interrupt pending source acquisition and fragment reads.
    signal = signal === undefined ? recording.controller.signal : AbortSignal.any([signal, recording.controller.signal]);
    this.stopRecording(sessionID);
    this.#recordingSessions.set(sessionID, recording);

    try {
      recording.output = await camera.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.START_RECORD, {
        sessionID,
        options: {
          includeAudio,
          recordTime: performance.now() - CAMERA_PREBUFFER_LENGTH,
          signal,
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
      if (signal.aborted === true || this.#recordingSessions.get(sessionID) !== recording) {
        return;
      }
      if (recording.output === undefined || camera.streamer !== streamer) {
        this.#declinedRecording = sessionID;
        throw new camera.hap.HDSProtocolError(camera.hap.HDSProtocolSpecificErrorReason.CANCELLED);
      }

      // The hub selects recording bounds and keyframe spacing independently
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
        hardware: camera.deviceData.ffmpeg.hwaccel === true,
        onCommand: camera.logCommand,
      });
      camera.log?.debug?.('Started recording from "%s"%s', camera.deviceData.description, includeAudio === false ? ' without audio' : '');

      // Keep isLast false for HAP-NodeJS issue #966. The readable owns stdout
      // backpressure and drains complete fragments even after FFmpeg exits.
      for await (let data of recording.output.fragments()) {
        // A pending read can finish after audio was disabled or this owner retired.
        if (signal.aborted === true) {
          break;
        }
        yield { data, isLast: false };
      }
    } finally {
      if (this.#recordingSessions.get(sessionID) === recording) {
        this.#recordingSessions.delete(sessionID);
        recording.controller.abort();
      }
      await recording.output?.stop();
    }
  }

  async closeRecordingStream(sessionID, closeReason) {
    let camera = this.#camera;
    // HAP echoes cancellation for declined requests that never started FFmpeg.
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
      camera.log?.info?.('Recording completed for "%s"', camera.deviceData.description);
    } else {
      camera.log?.warn?.(
        'Recording from "%s" completed with error. Reason was "%s"',
        camera.deviceData.description,
        camera.hap.HDSProtocolSpecificErrorReason?.[closeReason] || 'code ' + closeReason,
      );
    }
  }

  async updateRecordingActive(enableRecording) {
    let camera = this.#camera;
    if (this.#closed === true || camera.streamer === undefined) {
      return;
    }

    // HAP calls the delegate before committing an Active write. Only read the
    // combined policy when restoring demand or reacting to a privacy change.
    let restoring = enableRecording === undefined;
    let recording = camera.controller.recordingManagement;
    if (restoring === true) {
      enableRecording = camera.controller.recordingAllowed ??
        recording?.recordingManagementService.getCharacteristic(camera.hap.Characteristic.Active).value ===
          camera.hap.Characteristic.Active.ACTIVE;
    }
    if (
      enableRecording === true &&
      recording?.operatingModeService?.getCharacteristic(camera.hap.Characteristic.HomeKitCameraActive).value ===
        camera.hap.Characteristic.HomeKitCameraActive.OFF
    ) {
      enableRecording = false;
    }

    if (enableRecording === camera.streamer.isBuffering()) {
      return;
    }

    // HAP does not await this delegate. Streamer retains demand and owns retries.
    try {
      let action = enableRecording === true ? Streamer.MESSAGE_TYPE.START_BUFFER : Streamer.MESSAGE_TYPE.STOP_BUFFER;
      await camera.message(Streamer.MESSAGE, action);
    } catch {
      camera.log?.debug?.(
        'Could not %s recording buffer for "%s"', enableRecording === true ? 'start' : 'stop', camera.deviceData.description,
      );
      return;
    }
    if (restoring === false) {
      if (enableRecording === true) {
        camera.log?.info?.('Recording was turned on for "%s"', camera.deviceData.description);
      } else {
        camera.log?.warn?.('Recording was turned off for "%s"', camera.deviceData.description);
      }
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

  stopRecording(sessionID) {
    let camera = this.#camera;
    for (let [id, recording] of this.#recordingSessions) {
      if (sessionID === undefined || id === sessionID) {
        // Detach ownership first: stopping a process can notify lifecycle listeners.
        this.#recordingSessions.delete(id);
        recording.controller.abort();
        recording.output?.stop().catch((error) => camera.log?.error?.('Recording output cleanup failed: %s', error.message));
      }
    }
  }
}
