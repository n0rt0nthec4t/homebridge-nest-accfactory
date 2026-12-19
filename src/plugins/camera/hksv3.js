// HKSV3
// Part of homebridge-nest-accfactory
//
// HomeKit Secure Video 3 support for HEVC video and Opus audio.
// HAP-NodeJS manages live sessions and recordings. The camera advertises
// three video quality tiers and supplies each tier on demand.
//
// Each tier has its own Streamer output so HomeKit can release one tier
// while another continues streaming. Local and remote sessions can overlap
// during a single live view.
//
// Code version 2026.12.20
// Mark Hulskamp
'use strict';

// Define node.js modules
import { randomUUID } from 'node:crypto';

// Define our modules
import Streamer from './streamer.js';

// Define constants
import { CAMERA_PREBUFFER_LENGTH } from '../../consts.js';

// HKSV3 object
export default class HKSV3 {
  name = 'HomeKit Secure Video 3';
  videoCodec = 'hevc';
  audioCodec = 'opus';

  #camera = undefined;
  #setup = undefined;
  #closed = false;
  #viewSource = undefined;
  #listeners = new Map();

  constructor(camera, setup = camera.videoSetup()) {
    this.#camera = camera;
    this.#setup = setup;
  }

  // Check the supplied HAP implementation without creating a controller or touching the accessory.
  static isSupported(hap) {
    // Earlier betas expose the same APIs but cannot clear Apple's cached video sensor on rollback.
    let version = undefined;
    try {
      version = hap?.HAPLibraryVersion?.();
    } catch {
      return false;
    }
    let release = /^(\d+\.\d+\.\d+)(?:-(beta|rc)\.(\d+))?(?:\+[\w.-]+)?$/.exec(version);
    if (release === null || release[1].localeCompare('2.4.0', 'en', { numeric: true }) < 0) {
      return false;
    }
    if (release[1] === '2.4.0' && release[2] === 'beta' && Number(release[3]) < 27) {
      return false;
    }

    return (
      hap?.CameraVideoQuality?.HIGH !== undefined &&
      hap.CameraSensorIntent?.MAIN !== undefined &&
      typeof hap.CameraController?.prototype?.updateSourceState === 'function' &&
      typeof hap.Service?.CameraBufferManagement === 'function' &&
      typeof hap.Service.CameraClientCertificateManagement === 'function' &&
      typeof hap.Service.CameraKeyManagement === 'function'
    );
  }

  // HAP attributes motion to the sensor and honours Motion Enabled.
  reportMotion(detected) {
    this.#camera.controller.updateMotionDetected(detected);
  }

  // Check the same speaker requirements at setup and after transport changes.
  supportsTransport(transport, deviceData = this.#camera.deviceData) {
    return transport !== undefined && (deviceData.has_speaker !== true ||
      this.#camera.ffmpeg?.supportsTalkback(this.audioCodec, transport.TALKBACK_CODEC) === true);
  }

  // HAP-NodeJS manages sessions through cameraCapabilities and expects no H.264 delegates.
  get controllerOptions() {
    let camera = this.#camera;
    let hap = camera.hap;
    // Returning no options lets the camera fall back to H.264. Check talkback
    // only on models with a speaker so a switch to HEVC preserves two-way audio.
    if (
      camera.deviceData.has_microphone !== true ||
      HKSV3.isSupported(hap) === false ||
      camera.ffmpeg?.supportsEncoder('libopus') !== true ||
      this.supportsTransport(this.#setup.transport) === false
    ) {
      return;
    }
    let hardware = camera.deviceData.ffmpeg.hwaccel === true;
    let encoder = camera.ffmpeg.getVideoEncoderOptions(this.videoCodec, hardware);
    if (encoder === undefined) {
      return;
    }

    let { ratio, hap: heights, limit, quality } = this.#setup.modes;
    // Round up to the smallest HAP size covering the selected quality. Reserve
    // a smaller size for previews even when the source is already very small.
    let sensorHeight = heights[0];
    let index = Math.min(heights.findLastIndex((height) => height >= (limit ?? sensorHeight)), heights.length - 2);
    let sizes = [heights[index], heights[index + 1], heights.at(-1)];
    let { HIGH, MEDIUM, LOW } = hap.CameraVideoQuality;
    let qualities = [HIGH, MEDIUM, LOW];
    // HAP caps the 1080p, 720p and smaller classes at 1800, 800 and 190 kbps.
    // When medium and low share a size, their frame rate and bitrate still differ.
    let bitrates = [1700, 760, 180];
    if (index === 1) {
      bitrates = [quality === 'low' ? 400 : 760, 180, 120];
    } else if (index > 1) {
      bitrates = [190, 150, 120];
    }
    // HAP can keep the high tier running for pre-event recording and share it
    // with live viewers. The other two encoders only serve live views.
    let tiers = sizes.map((height, index) => ({
      id: index + 1,
      width: height * ratio,
      height,
      quality: qualities[index],
      frameRate: index === 2 ? 15 : 30,
      bitrate: bitrates[index],
      use: index === 0 ? 'both' : 'view',
    }));
    // Keep the sensor identity and dimensions stable when the user changes quality.
    let sensor = {
      uuid: hap.uuid.generate('Nest camera sensor ' + camera.deviceData.serialNumber),
      dimensions: { width: sensorHeight * ratio, height: sensorHeight },
      intent: hap.CameraSensorIntent.MAIN,
      tiers,
      audio: { bitrate: 24 },
    };
    let delegate = {
      tierDemandStarted: (stream, signal) => {
        // HAP defers release until this callback returns. Let it cancel a pending
        // source open immediately, without stopping another tier on that source.
        let demand = new AbortController();
        let lifetime = AbortSignal.any([signal, demand.signal]);
        stream.defer(() => demand.abort());
        if (lifetime.aborted === false) {
          this.#startTier(stream, lifetime, hardware, encoder.codec).catch(() => {
            if (lifetime.aborted === false) {
              // Release a prepared output even if the encoder threw before HAP released its hold.
              demand.abort();
              stream.fail('Camera tier failed to start');
            }
          });
        }
      },
    };
    if (camera.deviceData.has_speaker === true) {
      delegate.talkbackStarted = (talker) => {
        if (this.#closed === true) {
          return;
        }
        let sink = camera.streamer?.startOpusTalkback(camera.ffmpeg);
        if (sink !== undefined) {
          // The talker can disconnect while other viewers still use the camera.
          talker.defer(sink.close);
          return sink;
        }
      };
    }
    return {
      sensors: { motion: camera.motionService },
      cameraCapabilities: {
        videoSensors: [sensor],
        recording: { prebuffer: CAMERA_PREBUFFER_LENGTH },
        snapshot: (request, signal) => camera.handleSnapshotRequest(request, undefined, signal),
        streaming: {
          maxSessions: camera.deviceData.maxStreams,
          delegate,
        },
        webrtc: { maxSessions: camera.deviceData.maxStreams },
      },
    };
  }

  configureController(restoreOperatingMode) {
    let camera = this.#camera;
    // HAP restores the optional list saved by the older service. Declare missing
    // HKSV3 types before configuration so HAP can initialise their values itself.
    for (let type of [camera.hap.Characteristic.MotionEnabled, camera.hap.Characteristic.ContributingSensors]) {
      if (typeof type === 'function' && camera.motionService.optionalCharacteristics.some((item) => item.UUID === type.UUID) === false) {
        camera.motionService.addOptionalCharacteristic(type);
      }
    }

    let listen = (event, handler) => {
      this.#listeners.set(event, handler);
      camera.controller.on(event, handler);
    };

    // HomeKit can open local and remote sessions together for the same live view.
    let views = new Set();
    listen('live-view-started', (view) => {
      if (views.size === 0) {
        camera.log?.info?.('Starting live stream from "%s"', camera.deviceData.description);
        // HAP accepts the remote answer before it requests the tiers. Open the
        // idle source in parallel with WebRTC setup, without blocking the device
        // queue or keeping a camera running between views.
        if (view.where === 'away' && this.#closed === false && camera.streamer?.hasActiveStreams() === false) {
          this.#viewSource = camera.streamer;
          this.#viewSource.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER).catch(() => {
            camera.log?.debug?.('Could not start early buffering for "%s"', camera.deviceData.description);
          });
        }
      }
      views.add(view.sessionIdentifier);
    });
    listen('live-view-ended', (view) => {
      if (views.delete(view.sessionIdentifier) === true && views.size === 0) {
        // Release only this view's buffer. Any active tiers retain their own demand.
        this.#viewSource?.onMessage(Streamer.MESSAGE_TYPE.STOP_BUFFER).catch(() => {
          camera.log?.warn?.('Could not stop live view buffering for "%s"', camera.deviceData.description);
        });
        this.#viewSource = undefined;
        camera.log?.info?.('Live stream stopped on "%s"', camera.deviceData.description);
      }
    });

    // A single tier can supply several clips. HAP reports each clip's lifetime
    // separately from the encoder starting and stopping.
    listen('recording-started', () => {
      camera.log?.info?.('Started recording from "%s"', camera.deviceData.description);
    });
    listen('recording-ended', ({ outcome, segments }) => {
      camera.log?.debug?.('HKSV3 recording for "%s" (outcome=%s, segments=%s)', camera.deviceData.description, outcome, segments);
      if (outcome === 'failed' || outcome === 'gap') {
        camera.log?.warn?.(
          outcome === 'gap' ? 'Recording interrupted for "%s" due to a gap in the video' : 'Recording failed for "%s"',
          camera.deviceData.description,
        );
      } else {
        camera.log?.info?.(
          outcome === 'ended' ? 'Completed recording from "%s"' : 'Recording stopped for "%s"',
          camera.deviceData.description,
        );
      }
    });
    listen('snapshot-refused', ({ cause }) => {
      camera.log?.debug?.('HomeKit refused a snapshot for "%s" (%s)', camera.deviceData.description, cause);
    });
    listen('operating-mode-change', ({ field, reason }) => {
      // Restore device settings only. HomeKit owns the user's privacy switches.
      if (
        (reason === 'restore' || reason === 'reset') &&
        (field === 'nightVision' || field === 'operatingModeIndicator') &&
        this.#closed === false
      ) {
        restoreOperatingMode(field);
      }
    });
  }

  async #startTier(stream, signal, hardware, codec) {
    let camera = this.#camera;
    let tier = stream.tier;
    let source = camera.streamer;
    if (source === undefined || this.#closed === true) {
      throw new Error('Camera source unavailable');
    }
    // A replacement can arrive before an old tier has finished closing. Use an independent output owner per demand.
    let sessionID = 'tier-' + tier.id + '-' + randomUUID();
    let started = false;
    // Prepare tiers concurrently on the captured source. Streamer serialises
    // transport acquisition, so a slow tier need not delay the other receivers.
    let output = await source.onMessage(Streamer.MESSAGE_TYPE.START_LIVE, {
      sessionID,
      options: {
        includeAudio: tier.sound === true,
        signal,
        waitForReady: 2000,
        // Reuse a recent keyframe from the remote view's early buffer.
        startupBufferMs: this.#viewSource === source ? 1000 : 0,
        onClose: (error, cause) => {
          // Reporting a failure asks HAP to request the tier again. A release
          // during startup is expected when HomeKit settles on another tier.
          if (error !== undefined && signal.aborted === false) {
            camera.log?.debug?.('HomeKit tier %d for "%s" failed (%s)', tier.id, camera.deviceData.description, cause ?? 'output closed');
            stream.fail('Camera tier ended unexpectedly');
          } else if (started === true) {
            camera.log?.debug?.('Stopped HomeKit tier %d for "%s"', tier.id, camera.deviceData.description);
          }
        },
      },
    });
    if (output === undefined) {
      throw new Error('Camera tier unavailable');
    }
    // HAP may release a tier while the source opens. A released tier can finish
    // quietly, but a viewer still waiting on a replaced source needs a retry.
    if (signal.aborted === true || source !== camera.streamer || this.#closed === true) {
      await output.stop();
      if (signal.aborted === false) {
        throw new Error('Camera source changed');
      }
      return;
    }
    output.start(camera.ffmpeg, {
      tier,
      hardware,
      sourceAudio: source.codecs.audio,
      onCommand: (kind, args) => camera.logCommand(kind, args),
      onData: (chunk) => stream.write(chunk),
    });
    started = true;
    camera.log?.debug?.(
      'Started HomeKit tier %d (%s) at %dx%d up to %d fps for "%s" using %s',
      tier.id,
      stream.reason,
      tier.width,
      tier.height,
      tier.frameRate,
      camera.deviceData.description,
      codec,
    );
  }

  shutdown() {
    this.#closed = true;
    this.#viewSource = undefined;
    for (let [event, handler] of this.#listeners) {
      this.#camera.controller.off(event, handler);
    }
    this.#listeners.clear();
  }
}
