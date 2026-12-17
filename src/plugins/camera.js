// Nest Cameras and Doorbells - HomeKit integration
// Part of homebridge-nest-accfactory
//
// Owns HomeKit camera and doorbell controllers, live/recording session identity,
// port reservations and the live RTCP watchdog. Handles motion, device controls,
// Eve history and the recording generator used by HomeKit Secure Video.
//
// Streamer owns retained media, output scheduling, transport lifecycle and fallback
// video. Source transports own signalling and frame assembly; FFmpeg owns commands,
// processes and bounded recording-fragment reads. Camera adapts their outputs to
// HomeKit requirements and return audio.
//
// Snapshots prefer retained video converted by FFmpeg, then the selected account
// API. This module owns snapshot policy and resource fallback images. Camera
// field maps normalise source state and apply device/home configuration.
//
// Mark Hulskamp
'use strict';

// Define node.js modules
import { Buffer } from 'node:buffer';
import dgram from 'node:dgram';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Define our modules
import { resolveDeviceOptions } from '../config.js';
import HomeKitDevice from '../HomeKitDevice.js';
import Streamer from './camera/streamer.js';
import NexusTalk from './camera/nexustalk.js';
import WebRTC from './camera/webrtc.js';
import FFmpeg from './camera/ffmpeg.js';
import { getResourceKey, processSoftwareVersion, parseDurationToSeconds, scaleValue, buildDeviceDescription, UDPPorts } from '../utils.js';
import { buildMappedObject, createMappingContext, normaliseSourceContext } from '../translator.js';
import { buildDeviceIdentity } from '../devices.js';

// Define constants
import {
  DATA_SOURCE,
  RESOURCE_KIND,
  PROTOBUF_RESOURCES,
  __dirname,
  RESOURCE_PATH,
  RESOURCE_IMAGES,
  DEVICE_TYPE,
  TIMERS,
  LOW_BATTERY_LEVEL,
  LOG_LEVELS,
  REDACTED,
} from '../consts.js';

// HomeKit output heights, independent of the current source quality. Keep Nest
// Hello's 1200, 864 and 384 lines and the established portrait doorbell modes.
const VIDEO_HEIGHTS = new Map([
  [16 / 9, [1440, 1080, 720, 540, 360, 180]],
  [4 / 3, [1440, 1200, 1080, 960, 864, 768, 720, 480, 384, 360, 240]],
  [3 / 4, [1280, 1024, 640, 480, 320]],
  [9 / 16, [1920, 1280, 960, 640, 320]],
  [1, [1440, 1080, 720, 540, 480, 320]],
]);

// Shared model names for protobuf resource types and HomeGraph firmware prefixes.
// Floodlights still require related-light detection before this lookup.
const CAMERA_MODELS = [
  [/^(?:google\.resource\.GreenQuartzResource|gq-user)$/, 'Doorbell (2nd gen, battery)'],
  // The HomeGraph prefix is inferred from the resource name and awaits a device sample.
  [/^(?:google\.resource\.UsticaResource|ustica-user)$/, 'Cam Indoor (3rd gen, wired)'],
  [/^(?:google\.resource\.SpencerResource|spencer-user)$/, 'Cam (2nd gen, wired)'],
  [/^(?:google\.resource\.VenusResource|venus-user)$/, 'Doorbell (2nd gen, wired)'],
  [/^(?:google\.resource\.RhodesResource|2rs4-user)$/, 'Doorbell (3rd gen, wired)'],
  [/^(?:nest\.resource\.NestCamOutdoorResource|nestcamoutdoor-user)$/, 'Cam Outdoor (1st gen, wired)'],
  [/^(?:google\.resource\.LinosaResource|bla4-user)$/, 'Cam Outdoor (2nd gen, wired)'],
  [/^(?:nest\.resource\.NestCamIndoorResource|quartz-user)$/, 'Cam Indoor (1st gen)'],
  [/^nest\.resource\.NestCamIQResource$/, 'Cam IQ Indoor (1st gen)'],
  [/^nest\.resource\.NestCamIQOutdoorResource$/, 'Cam IQ Outdoor (1st gen, wired)'],
  [/^(?:nest\.resource\.NestHelloResource|rquartz-user)$/, 'Doorbell (1st gen, wired)'],
  [/^google\.resource\.GoogleNewmanResource$/, 'Max Hub (1st gen, wired)'],
  [/^nq-user$/, 'Cam (2nd gen, battery)'],
];

const STREAMING_PROTOCOL = {
  WEBRTC: 'PROTOCOL_WEBRTC',
  NEXUSTALK: 'PROTOCOL_NEXUSTALK',
  MPEGDASH: 'PROTOCOL_MPEGDASH',
};

const TRANSPORTS = {
  [STREAMING_PROTOCOL.WEBRTC]: { module: WebRTC, label: 'WebRTC transport' },
  [STREAMING_PROTOCOL.NEXUSTALK]: { module: NexusTalk, label: 'NexusTalk transport' },
};

const PREBUFFER_LENGTH = 4000;
const CAMERA_IMAGE_CACHE = new Map(); // Immutable fallback JPEGs shared across camera instances.

export default class NestCamera extends HomeKitDevice {
  static TYPE = DEVICE_TYPE.CAMERA;
  static VERSION = '2026.12.18'; // Code version

  controller = undefined; // HomeKit Camera/Doorbell controller service
  streamer = undefined; // Streamer object for live/recording stream
  motionService = undefined; // Single motion sensor for camera(s)
  batteryService = undefined; // Service for Camera/doorbell with battery
  ffmpeg = undefined; // FFMpeg object class

  // Internal data only for this class
  #modern = false;
  #liveSessions = new Map(); // Track active HomeKit live stream sessions (ports, crypto, talkback routing)
  #recordingSessions = new Map(); // Exact recording owners from RTP preparation through FFmpeg completion
  #recordingConfig = {}; // HomeKit Secure Video recording configuration
  #cameraImages = {}; // Snapshot resource images
  #snapshotRead = undefined; // Pending shared snapshot; null blocks acquisition during removal/shutdown
  #motionCooldownActive = false; // Flag to track if motion cooldown is active
  #lastMotionEvent = { start: 0, end: 0, holdFrom: 0 }; // Retain episode identity across empty polls and cooldown expiry.

  constructor(accessory, api, deviceData) {
    super(accessory, api, deviceData);

    // Load static support images once per resolved file path; missing files remain uncached.
    let loadImageResource = (filename, label) => {
      let file = path.resolve(__dirname, RESOURCE_PATH, filename);
      let buffer = CAMERA_IMAGE_CACHE.get(file);
      if (buffer === undefined && fs.existsSync(file) === true) {
        buffer = fs.readFileSync(file);
        CAMERA_IMAGE_CACHE.set(file, buffer);
      }
      if (buffer === undefined) {
        this.log?.warn?.('Failed to load %s image resource for "%s"', label, this.deviceData.description);
      }
      return buffer;
    };

    this.#cameraImages = {
      offline: loadImageResource(RESOURCE_IMAGES.CAMERA_OFFLINE, 'offline'),
      off: loadImageResource(RESOURCE_IMAGES.CAMERA_OFF, 'video off'),
      transfer: loadImageResource(RESOURCE_IMAGES.CAMERA_TRANSFER, 'transferring'),
    };

    // Create ffmpeg object if have been told valid binary
    if (typeof this.deviceData?.ffmpeg?.binary === 'string' && this.deviceData?.ffmpeg?.valid === true) {
      this.ffmpeg = new FFmpeg(this.deviceData?.ffmpeg?.binary);
    }
  }

  // Class functions
  onAdd() {
    // Pre-0.4.0 cleanup
    // Remove legacy extra motion services so only the primary motion service remains
    this.accessory.services
      .filter((service) => service.UUID === this.hap.Service.MotionSensor.UUID)
      .forEach((service) => {
        if (service.subtype !== 1) {
          this?.log?.debug?.(
            'Removing legacy extra motion service from "%s" with id of "%s"',
            this.deviceData.description,
            service.subtype,
          );
          this.removeService(service);
        }
      });

    // Remove legacy CameraOperatingMode service which was created when HKSV was disabled
    if (this.accessory?.context?.hksv === false) {
      this.accessory.services
        .filter((service) => service.UUID === this.hap.Service.CameraOperatingMode.UUID)
        .forEach((service) => {
          this?.log?.debug?.('Removing legacy CameraOperatingMode service from "%s"', this.deviceData.description);
          this.removeService(service);
        });
    }
    // End of pre-0.4.0 cleanup

    // Setup the motion service if not already present on the accessory, and link it to the Eve app if configured to do so
    // We also need to add the active characteristic to the motion service for it to work with HKSV
    // This needs to be done before we setup the HomeKit camera controller
    this.motionService = this.addService(this.hap.Service.MotionSensor, '', 1, { history: {} });
    this.addCharacteristic(this.motionService, this.hap.Characteristic.Active, {}); // Required for HKSV
    this.motionService.updateCharacteristic(this.hap.Characteristic.Active, true); // Required for HKSV
    this.motionService.updateCharacteristic(this.hap.Characteristic.MotionDetected, false); // No motion initially

    // Setup HomeKit camera controller
    // Doorbell device, we'll setup a doorbell controller instead of a standard camera controller
    // Otherwise we'll setup as a standard camera controller
    // A failed initial UPDATE can retry ADD on this same instance. Its controller
    // and services already belong to the accessory, so keep their HomeKit identity.
    if (this.controller === undefined) {
      let Controller = this.deviceData.type === DEVICE_TYPE.DOORBELL ? this.hap.DoorbellController : this.hap.CameraController;
      if (this.deviceData.modernCamera === true) {
        let options = this.modernControllerOptions();
        if (options !== undefined) {
          try {
            this.controller = new Controller(options);
            this.#modern = true;
          } catch {
            this.log?.warn?.('HAP rejected modern camera options for "%s". Using legacy video', this.deviceData.description);
          }
        } else {
          this.log?.warn?.(
            'Using legacy video for "%s". Modern cameras require HAP 2.4, a microphone, HEVC and Opus',
            this.deviceData.description,
          );
        }
      }
      this.controller ??= new Controller(this.generateControllerOptions());
      if (this.#modern === true) {
        // Wait for the first UPDATE to install the account-bound source before HAP requests a tier.
        this.controller.updateSourceState('away');
        this.postSetupDetail('Experimental HomeKit camera with HEVC video tiers');
      }
      this.accessory.configureController(this.controller);
    }

    if (this.controller !== undefined) {
      // A cloud power switch is remotely reversible. ManuallyDisabled prevents
      // Apple Home from sending the mode writes needed to turn it back on.
      this.removeCharacteristic(this.controller?.recordingManagement?.operatingModeService, this.hap.Characteristic.ManuallyDisabled);
      this.removeCharacteristic(this.controller?.recordingManagement?.operatingModeService, this.hap.Characteristic.ImageRotation);
    }

    // Setup battery service if required and not already present on the accessory
    if (this.deviceData.model.includes('battery') === true && Number.isFinite(Number(this.deviceData?.battery_level)) === true) {
      this.batteryService = this.addService(this.hap.Service.Battery, '', 1, { hidden: true });
    }

    // Setup operating mode characteristics
    if (this.controller?.recordingManagement?.operatingModeService !== undefined) {
      this.addCharacteristic(this.controller.recordingManagement.operatingModeService, this.hap.Characteristic.HomeKitCameraActive, {
        onSet: async (value) => {
          if (
            (this.deviceData.streaming_enabled === false && value === this.hap.Characteristic.HomeKitCameraActive.ON) ||
            (this.deviceData.streaming_enabled === true && value === this.hap.Characteristic.HomeKitCameraActive.OFF)
          ) {
            // Camera state does not reflect requested state, so fix
            await this.set({
              uuid: this.deviceData.nest_google_device_uuid,
              streaming_enabled: value === this.hap.Characteristic.HomeKitCameraActive.ON ? true : false,
            });
            this?.log?.info?.(
              'Camera on "%s" was turned %s',
              this.deviceData.description,
              value === this.hap.Characteristic.HomeKitCameraActive.ON ? 'on' : 'off',
            );
          }
        },
      });

      if (['auto', 'low', 'high'].includes(this.deviceData.status_led_brightness) === true) {
        this.addCharacteristic(
          this.controller.recordingManagement.operatingModeService,
          this.hap.Characteristic.CameraOperatingModeIndicator,
          {
            onGet: () =>
              this.deviceData.status_led_brightness === 'low'
                ? this.hap.Characteristic.CameraOperatingModeIndicator.DISABLE
                : this.hap.Characteristic.CameraOperatingModeIndicator.ENABLE,
            onSet: async (value) => {
              // Homebridge 2.4 delivers Boolean writes despite the numeric indicator constants.
              let enabled = value === true || value === this.hap.Characteristic.CameraOperatingModeIndicator.ENABLE;
              let brightness = enabled === true ? 'auto' : 'low';
              if (brightness !== this.deviceData.status_led_brightness) {
                await this.set({ uuid: this.deviceData.nest_google_device_uuid, status_led_brightness: brightness });
                this.log?.info?.('Status LED on "%s" was turned %s', this.deviceData.description, brightness === 'low' ? 'off' : 'on');
              }
            },
          },
        );
      }

      if (['auto', 'on', 'off'].includes(this.deviceData.night_vision_mode) === true) {
        this.addCharacteristic(this.controller.recordingManagement.operatingModeService, this.hap.Characteristic.NightVision, {
          onGet: () => ['auto', 'on'].includes(this.deviceData.night_vision_mode),
          onSet: async (value) => {
            // HomeKit enables automatic night vision; forced On remains selectable in the app.
            let mode = value === true ? 'auto' : 'off';
            if (mode !== this.deviceData.night_vision_mode) {
              await this.set({ uuid: this.deviceData.nest_google_device_uuid, night_vision_mode: mode });
              this.log?.info?.('Night vision on "%s" was turned %s', this.deviceData.description, mode === 'off' ? 'off' : 'on');
            }
          },
        });
      }
    }

    if (this.controller?.recordingManagement?.recordingManagementService !== undefined && this.deviceData.has_microphone === true) {
      // HAP owns and persists the HKSV audio choice, independently of the cloud microphone.
      let recordingAudio = this.addCharacteristic(
        this.controller.recordingManagement.recordingManagementService,
        this.hap.Characteristic.RecordingAudioActive,
        {
          onSet: (value) => {
            if (value === recordingAudio.value) {
              return;
            }
            // An existing MP4 session cannot change its audio tracks in place.
            if (value === this.hap.Characteristic.RecordingAudioActive.DISABLE) {
              this.#cleanupRecordingSession();
            }
            this.log?.info?.(
              'Audio recording on "%s" was turned %s',
              this.deviceData.description,
              value === this.hap.Characteristic.RecordingAudioActive.ENABLE ? 'on' : 'off',
            );
          },
        },
      );
    }

    if (this.deviceData.migrating === true) {
      // Migration happening between Nest <-> Google Home apps
      this?.log?.warn?.('Migration between Nest <-> Google Home apps is underway for "%s"', this.deviceData.description);
    }

    this.deviceData?.streaming_protocols?.some?.((protocol) => TRANSPORTS[protocol]?.module !== undefined) !== true &&
      this?.log?.error?.(
        'No suitable streaming protocol is present for "%s". Streaming and recording will be unavailable',
        this.deviceData.description,
      );

    // Extra setup details for output
    if (Number.isFinite(this.deviceData.aspect_ratio) === true) {
      let ratio = this.deviceData.aspect_ratio;
      let label = { [4 / 3]: '4:3', [16 / 9]: '16:9', [3 / 4]: '3:4', [9 / 16]: '9:16', 1: '1:1' }[ratio] ?? ratio + ':1';
      this.postSetupDetail('Aspect ratio "%s"', label, LOG_LEVELS.DEBUG);
    }

    this.deviceData?.streaming_protocols?.forEach?.((protocol) => {
      TRANSPORTS[protocol]?.module !== undefined && this.postSetupDetail(TRANSPORTS[protocol].label, LOG_LEVELS.DEBUG);
    });

    this.postSetupDetail(
      'HomeKit Secure Video support' +
        (this.deviceData.model.includes('battery') === true && Number.isFinite(Number(this.deviceData?.battery_level)) === true
          ? ' (on battery)'
          : ''),
    );
    this.#modern === false && this.deviceData.ffmpeg.hwaccel === true && this.postSetupDetail('Hardware video acceleration');
    this.#modern === false && this.deviceData.ffmpeg.transcode === true && this.postSetupDetail('Video transcoding');

    // Setup repeat polling for camera events.
    // This is time-sensitive and we want to trigger HomeKit automations as close to real-time as possible
    this.addTimer(TIMERS.CAMERA_EVENTS.name, { interval: TIMERS.CAMERA_EVENTS.interval });
  }

  async onRemove() {
    // Retire snapshots before asynchronous teardown can deliver a late image.
    this.#snapshotRead = null;
    if (this.#modern === true) {
      this.controller?.updateSourceState('away');
    }

    // Clean up our camera object since this device is being removed
    // Stop all streamer logic (buffering, output, etc)
    await this.streamer?.stopEverything?.();

    // Terminate all live sessions and ffmpeg processes for this camera/doorbell
    for (let sessionID of [...this.#liveSessions.keys()]) {
      this.#cleanupLiveSession(sessionID);
    }

    // Cleanup any recording sessions and wake HKSV generators
    this.#cleanupRecordingSession();

    // Ensure all ffmpeg processes are removed
    await this.ffmpeg?.shutdown?.();

    // Remove any motion services we created
    if (this.motionService !== undefined) {
      this.motionService.updateCharacteristic(this.hap.Characteristic.MotionDetected, false);
      this.removeService(this.motionService);
    }

    // Remove the camera controller
    if (this.controller !== undefined) {
      this.accessory.removeController(this.controller);
    }

    // Clear references
    this.motionService = undefined;
    this.batteryService = undefined;
    this.streamer = undefined;
    this.controller = undefined;
    this.#modern = false;
    this.ffmpeg = undefined;
  }

  async onUpdate(deviceData) {
    if (typeof deviceData !== 'object' || deviceData?.constructor !== Object || this.controller === undefined) {
      return;
    }

    // Cloud-originated changes bypass the HomeKit setter. Log real power transitions
    // here too; accepted HomeKit writes already update deviceData through SET.
    if (
      typeof this.deviceData.streaming_enabled === 'boolean' &&
      typeof deviceData.streaming_enabled === 'boolean' &&
      deviceData.streaming_enabled !== this.deviceData.streaming_enabled
    ) {
      this.log?.info?.('Camera on "%s" was turned %s', deviceData.description, deviceData.streaming_enabled === true ? 'on' : 'off');
    }

    // A route or availability transition retires the whole snapshot operation,
    // including an off/on cycle that finishes before its old request returns.
    if (
      this.#snapshotRead !== undefined &&
      this.#snapshotRead !== null &&
      (deviceData.nest_google_device_uuid !== this.deviceData.nest_google_device_uuid ||
        deviceData.online !== true ||
        deviceData.streaming_enabled !== true ||
        deviceData.migrating === true ||
        JSON.stringify(deviceData.streaming_protocols) !== JSON.stringify(this.deviceData.streaming_protocols))
    ) {
      this.#snapshotRead = undefined;
    }

    // Update battery status
    if (this.batteryService !== undefined) {
      this.batteryService.updateCharacteristic(this.hap.Characteristic.BatteryLevel, deviceData.battery_level);
      this.batteryService.updateCharacteristic(
        this.hap.Characteristic.StatusLowBattery,
        deviceData.battery_level > LOW_BATTERY_LEVEL
          ? this.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL
          : this.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW,
      );

      // Keep the last estimate across unrelated updates. Only a level change gives new evidence of charging.
      if (typeof deviceData.battery_charging === 'boolean' || deviceData.battery_level !== this.deviceData.battery_level) {
        let charging =
          deviceData.battery_charging ?? (deviceData.battery_level > this.deviceData.battery_level && this.deviceData.battery_level !== 0);
        this.batteryService.updateCharacteristic(
          this.hap.Characteristic.ChargingState,
          charging === true ? this.hap.Characteristic.ChargingState.CHARGING : this.hap.Characteristic.ChargingState.NOT_CHARGING,
        );
      }
    }

    if (this.deviceData.migrating !== true && deviceData.migrating === true) {
      // Migration happening between Nest <-> Google Home apps. We'll stop any active streams, close the current streaming object
      this?.log?.warn?.('Migration between Nest <-> Google Home apps has started for "%s"', deviceData.description);
      if (this.#modern === true) {
        this.controller.updateSourceState('away');
      }
      await this.streamer?.stopEverything?.();
      this.streamer = undefined;
    }

    if (this.deviceData.migrating === true && deviceData.migrating !== true) {
      // Migration has completed between Nest <-> Google Home apps
      this?.log?.success?.('Migration between Nest <-> Google Home apps has completed for "%s"', deviceData.description);
    }

    // Handle case of changes in streaming protocols OR just finished migration between Nest <-> Google Home apps
    if (
      this.streamer !== undefined &&
      JSON.stringify(deviceData.streaming_protocols) !== JSON.stringify(this.deviceData.streaming_protocols)
    ) {
      this?.log?.warn?.('Available streaming protocols have changed for "%s"', deviceData.description);
      if (this.#modern === true) {
        this.controller.updateSourceState('away');
      }
      await this.streamer.stopEverything();
      this.streamer = undefined;
    }

    if (this.streamer === undefined && deviceData.migrating !== true) {
      this.streamer = this.#createStreamer(deviceData, this.deviceData.migrating === true ? ' after migration' : '');

      if (
        this.#modern === false &&
        this?.streamer?.isBuffering() === false &&
        this?.controller?.recordingManagement?.recordingManagementService !== undefined &&
        this.controller.recordingManagement.recordingManagementService.getCharacteristic(this.hap.Characteristic.Active).value ===
          this.hap.Characteristic.Active.ACTIVE
      ) {
        await this.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.START_BUFFER, {
          options: {},
        });
      }
    }

    // Pass updated auth/host details through to an already-created streamer.
    await this.streamer?.onUpdate?.(deviceData);

    if (this.#modern === true) {
      this.controller.updateSourceState(
        this.streamer !== undefined && deviceData.online === true && deviceData.streaming_enabled === true && deviceData.migrating !== true
          ? 'available'
          : 'away',
      );
    }

    // Source availability must not overwrite HomeKit's selected privacy mode.
    // Keeping that mode intact lets HAP request our local off/offline images.
    // Recording, unlike the local status display, requires a usable camera.
    if (deviceData.streaming_enabled === false || deviceData.online === false || deviceData.migrating === true) {
      this.#cleanupRecordingSession();
      if (this.motionService?.getCharacteristic(this.hap.Characteristic.MotionDetected).value === true) {
        this.motionService.updateCharacteristic(this.hap.Characteristic.MotionDetected, false);
        this.#motionCooldownActive = false;
        this.removeTimer(TIMERS.MOTION_COOLDOWN.name);
        this.history(this.motionService, { status: 0 });
      }
    }

    if (this.controller?.recordingManagement?.operatingModeService !== undefined) {
      let operating = this.controller.recordingManagement.operatingModeService;
      if (
        operating.testCharacteristic(this.hap.Characteristic.CameraOperatingModeIndicator) === true &&
        ['auto', 'low', 'high'].includes(deviceData.status_led_brightness) === true
      ) {
        operating.updateCharacteristic(
          this.hap.Characteristic.CameraOperatingModeIndicator,
          deviceData.status_led_brightness === 'low'
            ? this.hap.Characteristic.CameraOperatingModeIndicator.DISABLE
            : this.hap.Characteristic.CameraOperatingModeIndicator.ENABLE,
        );
      }
      if (
        operating.testCharacteristic(this.hap.Characteristic.NightVision) === true &&
        ['auto', 'on', 'off'].includes(deviceData.night_vision_mode) === true
      ) {
        operating.updateCharacteristic(this.hap.Characteristic.NightVision, deviceData.night_vision_mode !== 'off');
      }
    }

    if (this.controller?.microphoneService !== undefined) {
      // Update microphone volume if specified
      //this.controller.microphoneService.updateCharacteristic(this.hap.Characteristic.Volume, deviceData.xxx);

      // if audio is disabled, we'll mute microphone
      this.controller.setMicrophoneMuted(deviceData.audio_enabled === false ? true : false);
    }
    if (this.controller?.speakerService !== undefined) {
      // Output volume remains a reading even when microphone audio is disabled or unknown.
      if (
        typeof deviceData.speaker_volume === 'number' &&
        Number.isFinite(deviceData.speaker_volume) === true &&
        deviceData.speaker_volume >= 0 &&
        deviceData.speaker_volume <= 100
      ) {
        this.controller.speakerService.updateCharacteristic(this.hap.Characteristic.Volume, deviceData.speaker_volume);
      }

      // if audio is disabled, we'll mute speaker
      this.controller.setSpeakerMuted(deviceData.audio_enabled === false ? true : false);
    }

    // Without FFmpeg the motion sensor still exists, but HAP omits the recording controller and its privacy switch.
    let recording = this.controller.recordingManagement;
    for (let event of deviceData.events || []) {
      if (
        deviceData.streaming_enabled === true &&
        deviceData.online === true &&
        deviceData.migrating !== true &&
        (recording === undefined ||
          recording.operatingModeService?.getCharacteristic?.(this.hap.Characteristic.HomeKitCameraActive).value ===
            this.hap.Characteristic.HomeKitCameraActive.ON)
      ) {
        // We're configured to handle camera events
        // https://github.com/Supereg/secure-video-specification?tab=readme-ov-file#33-homekitcameraactive

        // Handle motion event
        // We will use this to trigger the starting of the HKSV recording if the camera is active
        if (event.types.includes('motion') === true) {
          // The start identifies an episode; its end can advance when Google
          // revises retained history. Extend active motion, but never rearm an
          // expired episode solely because its reported end changed.
          let start = Number.isFinite(event.start_time) === true && event.start_time > 0 ? event.start_time : event.end_time;
          if (Number.isFinite(start) !== true || start <= 0) {
            continue;
          }
          start = start < 1e12 ? start * 1000 : start;
          let end = Number.isFinite(event.end_time) === true && event.end_time > 0 ? event.end_time : undefined;
          end = end === undefined ? start : Math.max(start, end < 1e12 ? end * 1000 : end);
          if (
            start < this.#lastMotionEvent.start ||
            (start === this.#lastMotionEvent.start && (end <= this.#lastMotionEvent.end || this.#motionCooldownActive === false))
          ) {
            continue;
          }
          let now = Date.now();
          let delay = this.deviceData.motionCooldown * 1000;
          let homeGraph =
            deviceData.nest_google_device_uuid ===
            getResourceKey(deviceData.apiAccess?.accountUUID, DATA_SOURCE.HOMEGRAPH, deviceData.apiAccess?.resourceId);
          if (homeGraph === true && start === this.#lastMotionEvent.start) {
            // Timeline replies can finalise an earlier detection seconds later.
            // Only additional time actually covered by motion extends the hold.
            this.#lastMotionEvent.end = end;
            let holdFrom = Math.min(end, now);
            delay -= now - holdFrom;
            if (holdFrom <= this.#lastMotionEvent.holdFrom || delay <= 0) {
              continue;
            }
            this.#lastMotionEvent.holdFrom = holdFrom;
          } else {
            this.#lastMotionEvent = { start, end, holdFrom: now };
            if (this.#motionCooldownActive === true) {
              this.log?.debug?.(
                homeGraph === true ? 'New motion detected during cooldown at "%s"' : 'Continued motion detected at "%s"',
                deviceData.description,
              );
            }
          }

          // Only set motion to true on first detection
          if (this.#motionCooldownActive === false) {
            if (typeof this.motionService === 'object') {
              if (this.deviceData?.logMotionEvents === true) {
                this?.log?.info?.('Motion detected at "%s"', deviceData.description);
              }

              // Trigger motion
              this.motionService.updateCharacteristic(this.hap.Characteristic.MotionDetected, true);

              // Log motion started into history
              this.history(this.motionService, {
                status: 1,
              });
            }

            this.#motionCooldownActive = true;
          }

          // Start or extend motion cooldown timer (reset: true extends existing timer)
          this.addTimer(TIMERS.MOTION_COOLDOWN.name, {
            delay,
            reset: true,
          });
        }
      }
    }
  }

  async onShutdown() {
    // Do not admit new snapshot work while the camera is shutting down.
    this.#snapshotRead = null;
    if (this.#modern === true) {
      this.controller?.updateSourceState('away');
    }

    // Clear any motion
    if (this.motionService !== undefined) {
      this.motionService.updateCharacteristic(this.hap.Characteristic.MotionDetected, false);
    }

    // Stop all streamer logic (buffering, output, etc)
    await this.streamer?.stopEverything?.();

    // Terminate all live sessions and ffmpeg processes for this camera/doorbell
    for (let sessionID of [...this.#liveSessions.keys()]) {
      this.#cleanupLiveSession(sessionID);
    }

    // Cleanup any recording sessions and wake HKSV generators
    this.#cleanupRecordingSession();

    // Ensure all ffmpeg processes are removed
    await this.ffmpeg?.shutdown?.();
  }

  async onTimer(message) {
    if (typeof message !== 'object' || typeof message?.timer !== 'string') {
      return;
    }

    // HomeKit stopped sending live-video RTCP feedback; use the normal stop path.
    if (message.timer === 'live-rtcp-' + message.sessionID && this.#liveSessions.has(message.sessionID) === true) {
      await this.handleStreamRequest({ type: this.hap.StreamRequestTypes.STOP, sessionID: message.sessionID });
    }

    // Handle camera events polling timer
    if (message.timer === TIMERS.CAMERA_EVENTS.name) {
      let response = await this.get({ uuid: this.deviceData.nest_google_device_uuid, camera_events: true });
      // // Send updates (empty array if no events)
      this.update({
        events: Array.isArray(response?.camera_events) === true ? response.camera_events : [],
      });
    }

    // Handle motion cooldown timer expiration
    if (message.timer === TIMERS.MOTION_COOLDOWN.name) {
      // Motion cooldown expired
      if (typeof this.motionService === 'object') {
        // Mark motion service as motion not detected
        this.motionService.updateCharacteristic(this.hap.Characteristic.MotionDetected, false);

        // Log motion stopped into history
        this.history(this.motionService, { status: 0 });
      }
      this.#motionCooldownActive = false;
    }
  }

  async onMessage(type, message, ...args) {
    // Only the current streamer receives commands after migration or protocol replacement.
    if (Object.values(Streamer.MESSAGE_TYPE).includes(type) === true) {
      return await this.streamer?.onMessage(type, message, ...args);
    }

    if (typeof type !== 'string' || type === '' || (message !== undefined && (typeof message !== 'object' || message === null))) {
      return;
    }

    if (type === HomeKitDevice.ONLINE) {
      // Notified that camera is back online

      if (this.motionService !== undefined) {
        // Re-enable motion service in HomeKit now camera is reachable again
        this.motionService.updateCharacteristic(this.hap.Characteristic.StatusActive, true);
      }

      // If HKSV recording is enabled, ensure prebuffering is running again.
      // This allows us to capture footage leading up to any motion event.
      if (
        this.#modern === false &&
        this?.streamer?.isBuffering?.() === false &&
        this?.controller?.recordingManagement?.recordingManagementService !== undefined &&
        this.controller.recordingManagement.recordingManagementService.getCharacteristic(this.hap.Characteristic.Active).value ===
          this.hap.Characteristic.Active.ACTIVE
      ) {
        // Restart buffer pipeline so camera is ready for motion-triggered recording
        await this.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.START_BUFFER, {
          options: {},
        });
      }

      return;
    }

    if (type === HomeKitDevice.OFFLINE) {
      if (this.#snapshotRead !== null) {
        this.#snapshotRead = undefined;
      }

      // Notified that camera is offline
      if (this.motionService !== undefined) {
        // Clear any existing motion status in HomeKit since camera is now offline
        // This will also naturally stop any inflight motion-triggered recording
        this.motionService.updateCharacteristic(this.hap.Characteristic.MotionDetected, false);
        this.motionService.updateCharacteristic(this.hap.Characteristic.StatusActive, false);
        this.#motionCooldownActive = false;
        this.removeTimer(TIMERS.MOTION_COOLDOWN.name);
        this.history(this.motionService, { status: 0 });
      }

      // Stop any prebuffering/record buffering
      await this.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.STOP_BUFFER, {});
      return;
    }
  }

  // Taken and adapted from:
  // https://github.com/hjdhjd/homebridge-unifi-protect/blob/eee6a4e379272b659baa6c19986d51f5bf2cbbbc/src/protect-ffmpeg-record.ts
  async *handleRecordingStreamRequest(sessionID) {
    if (this.deviceData.streaming_enabled !== true || this.deviceData.online !== true || this.deviceData.migrating === true) {
      return;
    }

    if (this.ffmpeg instanceof FFmpeg === false) {
      // No valid ffmpeg binary present, so cannot do recording!!
      this?.log?.warn?.(
        'Received request to start recording for "%s" however we do not have an ffmpeg binary present',
        this.deviceData.description,
      );
      return;
    }

    if (this.streamer === undefined) {
      this?.log?.error?.(
        'Received request to start recording for "%s" however we do not have any associated streaming protocol support',
        this.deviceData.description,
      );
      return;
    }

    if (this.motionService !== undefined && this.motionService.getCharacteristic(this.hap.Characteristic.MotionDetected).value === false) {
      // Should only be recording if motion detected.
      // Sometimes when starting up, HAP-nodeJS or HomeKit triggers this even when motion isn't occurring
      this?.log?.debug?.(
        'Received request to commence recording for "%s" however we have not detected any motion',
        this.deviceData.description,
      );
      return;
    }

    if (this.#recordingConfig?.videoCodec === undefined) {
      this?.log?.debug?.(
        'Received request to start recording for "%s" before HKSV recording configuration was available',
        this.deviceData.description,
      );
      return;
    }

    // HomeKit chooses the MP4 tracks. Streamer supplies silence while muted.
    let includeAudio =
      this.deviceData.has_microphone !== false &&
      this.streamer.codecs.audio !== undefined &&
      this.controller?.recordingManagement?.recordingManagementService?.getCharacteristic(this.hap.Characteristic.RecordingAudioActive)
        ?.value === this.hap.Characteristic.RecordingAudioActive.ENABLE;

    // Keep one owner through RTP preparation and process startup. HomeKit close
    // or shutdown can retire it before either asynchronous stage completes.
    let recording = { controller: new AbortController(), output: undefined };
    this.#cleanupRecordingSession(sessionID);
    this.#recordingSessions.set(sessionID, recording);

    try {
      recording.output = await this.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.START_RECORD, {
        sessionID,
        options: {
          includeAudio,
          recordTime: Date.now() - PREBUFFER_LENGTH,
          signal: recording.controller.signal,
          onClose: (error) => {
            if (error !== undefined) {
              this.log?.error?.('Recording output for "%s" stopped: %s', this.deviceData.description, error.message);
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

      let config = this.#recordingConfig.videoCodec;
      recording.output.start(this.ffmpeg, {
        video: {
          ...this.#homeKitVideo(config.parameters),
          width: config.resolution[0],
          height: config.resolution[1],
          fps: config.resolution[2],
          iFrameInterval: config.parameters.iFrameInterval,
          bitRate: config.parameters.bitRate,
        },
        includeAudio,
        sourceAudio: this.streamer.codecs.audio,
        hardware: this.deviceData.ffmpeg.hwaccel === true,
        onCommand: (kind, args) => this.#logCommand(kind, args),
      });
      this.log?.info?.('Started recording from "%s" %s', this.deviceData.description, includeAudio === false ? 'without audio' : '');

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
      this.#cleanupRecordingSession(sessionID, recording);
      await recording.output?.stop();
    }
  }

  async closeRecordingStream(sessionID, closeReason) {
    // Cancel the exact HomeKit recording owner before awaiting source teardown.
    this.#cleanupRecordingSession(sessionID);
    await this.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.STOP_RECORD, {
      sessionID: sessionID,
    });

    if (closeReason === this.hap.HDSProtocolSpecificErrorReason.NORMAL) {
      this?.log?.info?.('Completed recording from "%s"', this.deviceData.description);
    } else {
      this?.log?.warn?.(
        'Recording from "%s" completed with error. Reason was "%s"',
        this.deviceData.description,
        this.hap.HDSProtocolSpecificErrorReason?.[closeReason] || 'code ' + closeReason,
      );
    }
  }

  async updateRecordingActive(enableRecording) {
    if (this.streamer === undefined) {
      return;
    }

    if (enableRecording === true && this.streamer.isBuffering() === false) {
      // Start a buffering stream for this camera/doorbell. Ensures motion captures all video on motion trigger
      // Required due to data delays by on prem Nest to cloud to HomeKit accessory to iCloud etc
      // Make sure have appropriate bandwidth!!!
      this?.log?.info?.('Recording was turned on for "%s"', this.deviceData.description);
      await this.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.START_BUFFER, {
        options: {},
      });
    }

    if (enableRecording === false && this.streamer.isBuffering() === true) {
      // Stop buffering stream for this camera/doorbell
      await this.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.STOP_BUFFER);
      this?.log?.warn?.('Recording was turned off for "%s"', this.deviceData.description);
    }
  }

  updateRecordingConfiguration(recordingConfig) {
    this.#recordingConfig = recordingConfig; // Store the recording configuration HKSV has provided
  }

  async handleSnapshotRequest(snapshotRequestDetails, callback) {
    // snapshotRequestDetails.reason === ResourceRequestReason.PERIODIC
    // snapshotRequestDetails.reason === ResourceRequestReason.EVENT

    let imageBuffer = undefined;
    let read = undefined;

    // Reuse the same route, availability and lifecycle checks before starting
    // work, falling back to the API and delivering each waiting response.
    let isCurrent = () =>
      this.#snapshotRead !== null &&
      this.controller !== undefined &&
      this.deviceData.migrating !== true &&
      this.deviceData.streaming_enabled === true &&
      this.deviceData.online === true &&
      (read === undefined || (this.#snapshotRead === read && this.deviceData.nest_google_device_uuid === read.uuid));

    if (isCurrent() === true) {
      read = this.#snapshotRead;
      if (read === undefined) {
        read = { uuid: this.deviceData.nest_google_device_uuid, waiters: 0, promise: undefined, isCurrent: undefined };
        this.#snapshotRead = read;
        read.promise = (async () => {
          let imageBuffer = undefined;
          let streamer = this.streamer;

          // Capture reads existing media only. FFmpeg owns the temporary decoder;
          // its deadline and normal camera shutdown bound the conversion lifetime.
          try {
            let capture = this.ffmpeg === undefined ? undefined : streamer?.captureFrame();
            if (capture !== undefined) {
              imageBuffer = await this.ffmpeg.convertH264ToJpeg(capture.data);

              // Source freshness remains owned by the captured media. A replacement
              // source must not supply the old decoder's image to waiting clients.
              if (
                this.streamer !== streamer ||
                capture.isCurrent() !== true ||
                Buffer.isBuffer(imageBuffer) !== true ||
                imageBuffer.length === 0
              ) {
                imageBuffer = undefined;
              } else {
                // Recheck retained-frame freshness for every waiter at final delivery.
                read.isCurrent = () => this.streamer === streamer && capture.isCurrent() === true;
              }
            }
          } catch {
            // Unavailable retained media or a failed conversion uses the API below.
            imageBuffer = undefined;
          }

          if (imageBuffer === undefined && isCurrent() === true) {
            // The API fallback belongs to the same operation and original route.
            // Final delivery validates ownership again after this asynchronous read.
            imageBuffer = (await this.get({ uuid: read.uuid, camera_snapshot: true }))?.camera_snapshot;
          }

          return imageBuffer;
        })();
      }

      // Share the full capture/conversion/API operation, not a completed image.
      read.waiters++;
      try {
        imageBuffer = await read.promise;
      } catch {
        // Failed reads still pass through the camera-state images below.
        imageBuffer = undefined;
      }
    }

    try {
      // Check ownership at delivery, not just when the shared promise resolves.
      // Lifecycle changes can retire an image during the promise handoff.
      if (isCurrent() === false || (read?.isCurrent !== undefined && read.isCurrent() !== true)) {
        imageBuffer = undefined;
      }

      // State images take precedence even when a shared acquisition failed.
      imageBuffer =
        (this.deviceData.migrating === true
          ? this.#cameraImages.transfer
          : this.deviceData.online === false
            ? this.#cameraImages.offline
            : this.deviceData.streaming_enabled === false && this.deviceData.online === true
              ? this.#cameraImages.off
              : undefined) ?? imageBuffer;

      callback(
        Buffer.isBuffer(imageBuffer) === true && imageBuffer.length > 0 ? null : new Error('Unable to obtain Camera/Doorbell snapshot'),
        imageBuffer,
      );
    } finally {
      if (read !== undefined) {
        read.waiters--;

        // Keep ownership until every waiting callback has consumed the result.
        // A retired operation must never clear a newer request's state.
        if (read.waiters === 0 && this.#snapshotRead === read) {
          this.#snapshotRead = undefined;
        }
      }
    }
  }

  async prepareStream(request, callback) {
    // HomeKit has asked us to prepare ports and encryption details for video/audio streaming

    if (this.#liveSessions.has(request.sessionID) === true) {
      this.#cleanupLiveSession(request.sessionID);
    }

    let localVideoPort = undefined;
    let rtpSplitterPort = undefined;
    try {
      localVideoPort = await UDPPorts.allocate();
      rtpSplitterPort = await UDPPorts.allocate();
    } catch (error) {
      // Preparation may fail after selecting the first port. Release both numbers
      // before reporting failure so subsequent sessions can reuse them.
      UDPPorts.release(localVideoPort);
      UDPPorts.release(rtpSplitterPort);
      return callback(error);
    }

    // Generate streaming session information
    let sessionInfo = {
      address: request.targetAddress,
      videoPort: request.video.port,
      localVideoPort,
      videoCryptoSuite: request.video.srtpCryptoSuite,
      videoSRTP: Buffer.concat([request.video.srtp_key, request.video.srtp_salt]),
      videoSSRC: this.hap.CameraController.generateSynchronisationSource(),

      audioPort: request.audio.port,
      rtpSplitterPort,
      audioCryptoSuite: request.audio.srtpCryptoSuite,
      audioSRTP: Buffer.concat([request.audio.srtp_key, request.audio.srtp_salt]),
      audioSSRC: this.hap.CameraController.generateSynchronisationSource(),
    };

    let response = {
      video: {
        port: sessionInfo.localVideoPort,
        ssrc: sessionInfo.videoSSRC,
        srtp_key: request.video.srtp_key,
        srtp_salt: request.video.srtp_salt,
      },
      audio: {
        port: sessionInfo.rtpSplitterPort,
        ssrc: sessionInfo.audioSSRC,
        srtp_key: request.audio.srtp_key,
        srtp_salt: request.audio.srtp_salt,
      },
    };

    this.#liveSessions.set(request.sessionID, sessionInfo); // Store the session information
    callback(undefined, response);
  }

  async handleStreamRequest(request, callback) {
    // called when HomeKit asks to start/stop/reconfigure a camera/doorbell live stream
    let session = this.#liveSessions.get(request.sessionID);

    if (request.type === this.hap.StreamRequestTypes.START && session !== undefined) {
      this.log?.debug?.(
        'HomeKit requested live video %dx%d @ %d fps for "%s"',
        request.video?.width,
        request.video?.height,
        request.video?.fps,
        this.deviceData.description,
      );

      if (this.streamer === undefined) {
        // We have no streamer object configured, so cannot do live streams!!
        this?.log?.error?.(
          'Received request to start live video for "%s" however we do not have any associated streaming protocol support',
          this.deviceData.description,
        );
        return callback?.();
      }

      if (this.ffmpeg instanceof FFmpeg === false) {
        // No valid ffmpeg binary present, so cannot do live streams!!
        this?.log?.warn?.(
          'Received request to start live video for "%s" however we do not have a valid ffmpeg binary',
          this.deviceData.description,
        );
        return callback?.();
      }

      let includeAudio =
        request.audio?.codec !== undefined && this.deviceData.has_microphone !== false && this.streamer.codecs.audio !== undefined;

      let enableTalkback =
        includeAudio === true &&
        this.deviceData.audio_enabled === true &&
        this.deviceData.has_speaker === true &&
        this.deviceData.has_microphone === true &&
        this.ffmpeg.supportsEncoder('libfdk_aac') === true &&
        ((this.streamer?.codecs?.talkback === Streamer.CODEC_TYPE.SPEEX && this.ffmpeg.supportsEncoder('libspeex') === true) ||
          (this.streamer?.codecs?.talkback === Streamer.CODEC_TYPE.OPUS && this.ffmpeg.supportsEncoder('libopus') === true));

      // Start the live streamer process
      try {
        session.controller = new AbortController();
        session.output = await this.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.START_LIVE, {
          sessionID: request.sessionID,
          options: {
            includeAudio,
            talkback: enableTalkback === true ? { port: session.rtpSplitterPort, payloadType: request.audio.pt } : undefined,
            waitForReady: 2000,
            signal: session.controller.signal,
            onClose: (error) => {
              if (this.#liveSessions.get(request.sessionID) !== session) {
                return;
              }
              if (error !== undefined) {
                this.log?.error?.('Live output for "%s" stopped: %s', this.deviceData.description, error.message);
              }
              this.#cleanupLiveSession(request.sessionID);
              this.controller?.forceStopStreamingSession?.(request.sessionID);
            },
          },
        });
        if (this.#liveSessions.get(request.sessionID) !== session) {
          await session.output?.stop();
          return callback?.();
        }
        session.output.start(this.ffmpeg, {
          video: {
            ...this.#homeKitVideo(request.video),
            bitRate: request.video.max_bit_rate,
            payloadType: request.video.pt,
            mtu: request.video.mtu,
          },
          audio:
            includeAudio === true
              ? {
                  codec: request.audio.codec === this.hap.AudioStreamingCodecType.AAC_ELD ? 'aac-eld' : 'opus',
                  sampleRate: request.audio.sample_rate * 1000,
                  bitRate: request.audio.max_bit_rate,
                  channels: request.audio.channel,
                  packetTime: request.audio.packet_time,
                  payloadType: request.audio.pt,
                }
              : undefined,
          target: {
            address: session.address,
            videoPort: session.videoPort,
            audioPort: session.audioPort,
            videoSSRC: session.videoSSRC,
            audioSSRC: session.audioSSRC,
            videoSRTP: session.videoSRTP,
            audioSRTP: session.audioSRTP,
            videoSuite: this.hap.SRTPCryptoSuites[session.videoCryptoSuite],
            audioSuite: this.hap.SRTPCryptoSuites[session.audioCryptoSuite],
          },
          sourceAudio: this.streamer.codecs.audio,
          talkbackCodec: this.streamer.codecs.talkback,
          hardware: this.deviceData.ffmpeg.hwaccel === true,
          transcode: this.deviceData.ffmpeg.transcode === true,
          onCommand: (kind, args) => this.#logCommand(kind, args),
        });

        // Allow startup time for the first RTCP report, then require regular HomeKit feedback.
        if (this.#liveSessions.get(request.sessionID) === session && session.rtcpSocket === undefined) {
          let timer = 'live-rtcp-' + request.sessionID;
          session.rtcpSocket = dgram.createSocket(session.address.includes(':') === true ? 'udp6' : 'udp4');
          this.addTimer(timer, { delay: 30000, message: { sessionID: request.sessionID } });
          session.rtcpSocket.on('message', (packet) => {
            if (packet.length < 4 || packet[0] >> 6 !== 2 || packet[1] < 192 || packet[1] > 223) {
              return;
            }
            this.addTimer(timer, {
              delay: Math.max(10000, (request.video.rtcp_interval ?? 5) * 2000),
              reset: true,
              message: { sessionID: request.sessionID },
            });
          });
          session.rtcpSocket.on('error', (error) => {
            // Leave the watchdog armed so a failed listener cannot leave a live session running indefinitely.
            this?.log?.warn?.('Live stream RTCP listener failed on "%s": %s', this.deviceData.description, error.message);
          });
          session.rtcpSocket.bind(session.localVideoPort);
        }

        // We've started the live streaming session with or without two-way audio depending on configuration
        this?.log?.info?.(
          'Starting live stream from "%s"%s',
          this.deviceData.description,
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

    if (request.type === this.hap.StreamRequestTypes.STOP && session !== undefined) {
      // Remove session ownership before awaiting source shutdown so a pending START cannot resume it.
      this.#cleanupLiveSession(request.sessionID);
      this.controller?.forceStopStreamingSession?.(request.sessionID);
      await this.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.STOP_LIVE, {
        sessionID: request.sessionID,
      });

      this?.log?.info?.('Live stream stopped on "%s"', this.deviceData.description);
    }

    if (request.type === this.hap.StreamRequestTypes.RECONFIGURE && session !== undefined) {
      // HomeKit is requesting stream parameter adjustments
      // Like other camera implementations, we just ignore this and continue the stream with current parameters
      this?.log?.debug?.(
        'Reconfiguration request ignored for live stream on "%s" - continuing with current parameters',
        this.deviceData.description,
      );
    }

    callback?.(); // do callback if defined
  }

  // HAP 2.4 owns sessions and recording for this form. Never supply legacy delegates alongside it.
  modernControllerOptions() {
    let hap = this.hap;
    if (
      this.deviceData.has_microphone !== true ||
      hap.CameraVideoQuality === undefined ||
      hap.CameraSensorIntent === undefined ||
      typeof hap.CameraController?.prototype?.updateSourceState !== 'function' ||
      this.ffmpeg?.supportsEncoder('libopus') !== true
    ) {
      return;
    }
    let encoder = this.ffmpeg.selectHEVCEncoder(this.deviceData.ffmpeg.hwaccel);
    if (encoder === undefined) {
      return;
    }

    // Bound the maximum output cost per tier. Preserve portrait and square shapes as well as the Hello's 4:3.
    let sizes = {
      [4 / 3]: [
        [1152, 864],
        [960, 720],
        [320, 240],
      ],
      [3 / 4]: [
        [864, 1152],
        [720, 960],
        [240, 320],
      ],
      [9 / 16]: [
        [1080, 1920],
        [720, 1280],
        [360, 640],
      ],
      1: [
        [1080, 1080],
        [720, 720],
        [360, 360],
      ],
    }[this.deviceData.aspect_ratio] ?? [
      [1920, 1080],
      [1280, 720],
      [640, 360],
    ];
    let quality = hap.CameraVideoQuality;
    let tiers = sizes.map(([width, height], index) => ({
      id: index + 1,
      width,
      height,
      quality: [quality.HIGH, quality.MEDIUM, quality.LOW][index],
      frameRate: index === 2 ? 15 : 30,
      bitrate: [width * height >= 1920 * 1080 ? 1700 : 1400, 760, 180][index],
      use: index === 0 ? 'both' : 'view',
    }));
    let sensor = {
      uuid: hap.uuid.generate('Nest camera sensor ' + this.deviceData.serialNumber),
      dimensions: { width: tiers[0].width, height: tiers[0].height },
      intent: hap.CameraSensorIntent.MAIN,
      tiers,
      audio: { bitrate: 24 },
    };
    let delegate = {
      tierDemandStarted: (stream, signal) => this.#startTier(stream, signal, encoder),
    };
    if (this.deviceData.has_speaker === true && this.deviceData.streaming_protocols?.includes(STREAMING_PROTOCOL.WEBRTC) === true) {
      delegate.talkbackStarted = (talker) => this.streamer?.startOpusTalkback(talker);
    }
    return {
      sensors: { motion: this.motionService },
      cameraCapabilities: {
        videoSensors: [sensor],
        recording: { prebuffer: PREBUFFER_LENGTH },
        snapshot: (request) =>
          new Promise((resolve, reject) => {
            this.handleSnapshotRequest(request, (error, image) => (error ? reject(error) : resolve(image))).catch(reject);
          }),
        streaming: {
          maxSessions: this.deviceData.maxStreams,
          delegate,
        },
        webrtc: { maxSessions: this.deviceData.maxStreams },
      },
    };
  }

  async #startTier(stream, signal, encoder) {
    let tier = stream.tier;
    let source = this.streamer;
    if (source === undefined || this.#snapshotRead === null) {
      throw new Error('Camera source unavailable');
    }
    // A replacement can arrive before an old tier has finished closing. Use an independent output owner per demand.
    let sessionID = 'tier-' + tier.id + '-' + randomUUID();
    let includeAudio = tier.sound === true;
    let output = await this.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.START_LIVE, {
      sessionID,
      options: {
        includeAudio,
        signal,
        waitForReady: 2000,
        onClose: (error) => {
          if (error !== undefined) {
            stream.fail('Camera tier ended unexpectedly');
          }
        },
      },
    });
    if (output === undefined) {
      throw new Error('Camera tier unavailable');
    }
    if (signal.aborted === true) {
      await output.stop();
      return;
    }
    stream.defer(() => output.stop());
    if (source !== this.streamer || this.#snapshotRead === null) {
      throw new Error('Camera source changed');
    }
    this.log?.debug?.(
      'HomeKit requested %dx%d @ %d fps for "%s" using %s',
      tier.width,
      tier.height,
      tier.frameRate,
      this.deviceData.description,
      encoder,
    );
    output.start(this.ffmpeg, {
      tier,
      encoder,
      sourceAudio: source.codecs.audio,
      onData: (chunk) => stream.write(chunk),
    });
  }

  generateControllerOptions() {
    // Setup HomeKit controller camera/doorbell options

    let resolutions = [];
    let recordingResolutions = [];
    // Keep unusual reported ratios proportional. Missing or unusable metadata
    // falls back to widescreen as it does for older camera resources.
    for (let ratio of [this.deviceData.aspect_ratio, 16 / 9]) {
      if (Number.isFinite(ratio) === false || ratio <= 0) {
        continue;
      }
      let heights = VIDEO_HEIGHTS.get(ratio) ?? [1440, 1200, 1080, 960, 864, 768, 720, 540, 480, 384, 360, 240, 180];
      for (let height of heights) {
        let width = Math.round((height * ratio) / 2) * 2;
        if (width <= 0 || width > 2560) {
          continue;
        }
        // Keep live modes in one TLV8 fragment. Watch negotiation can fail when its mode crosses byte 255.
        resolutions.push([width, height, 30]);

        // Bound HKSV by picture area in either orientation. Keep preview sizes live-only.
        if (width * height <= 1920 * 1080 && Math.min(width, height) >= 360) {
          recordingResolutions.push([width, height, 30], [width, height, 24], [width, height, 15]);
        }
      }
      if (recordingResolutions.length === 0) {
        resolutions = [];
        continue;
      }
      if (ratio === 3 / 4) {
        // List landscape compatibility modes after the portrait modes: 320×240 for live view and 1280×720 for HKSV.
        resolutions.push([320, 240, 30]);
        recordingResolutions.push([1280, 720, 30], [1280, 720, 24], [1280, 720, 15]);
      }
      break;
    }

    // Apple Watch requires this live option even on non-4:3 cameras.
    resolutions.push([320, 240, 15]);

    let recordingProfiles = [this.hap.H264Profile.BASELINE, this.hap.H264Profile.MAIN];
    let levels = [this.hap.H264Level.LEVEL3_1, this.hap.H264Level.LEVEL3_2, this.hap.H264Level.LEVEL4_0];
    let videoType = this.hap.VideoCodecType.H264;

    let controllerOptions = {
      cameraStreamCount: this.deviceData.maxStreams,
      delegate: this,
      streamingOptions:
        this.ffmpeg instanceof FFmpeg === true
          ? {
              supportedCryptoSuites: [this.hap.SRTPCryptoSuites.NONE, this.hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
              video: {
                resolutions,
                codec: {
                  type: videoType,
                  profiles: [...recordingProfiles, this.hap.H264Profile.HIGH],
                  levels,
                },
              },
              audio: {
                twoWayAudio:
                  this.ffmpeg?.supportsEncoder('libfdk_aac') === true &&
                  (this.ffmpeg?.supportsEncoder('libspeex') === true || this.ffmpeg?.supportsEncoder('libopus') === true) &&
                  this.deviceData.has_speaker === true &&
                  this.deviceData.has_microphone === true,
                codecs: [
                  {
                    type: this.hap.AudioStreamingCodecType.AAC_ELD,
                    samplerate: this.hap.AudioStreamingSamplerate.KHZ_16,
                    audioChannel: 1,
                  },
                ],
              },
            }
          : {
              supportedCryptoSuites: [this.hap.SRTPCryptoSuites.NONE],
              video: {
                resolutions: [],
                codec: {
                  type: videoType,
                  profiles: [],
                  levels: [],
                },
              },
              audio: {
                twoWayAudio: false,
                codecs: [],
              },
            },
      recording:
        this.ffmpeg instanceof FFmpeg === true
          ? {
              delegate: this,
              options: {
                overrideEventTriggerOptions: [this.hap.EventTriggerOption.MOTION, this.hap.EventTriggerOption.DOORBELL],
                mediaContainerConfiguration: [
                  {
                    fragmentLength: 4000,
                    type: this.hap.MediaContainerType.FRAGMENTED_MP4,
                  },
                ],
                prebufferLength: PREBUFFER_LENGTH, // Seems to always be 4000???
                video: {
                  resolutions: recordingResolutions,
                  parameters: {
                    profiles: recordingProfiles,
                    levels,
                  },
                  type: videoType,
                },
                audio: {
                  codecs: [
                    {
                      type: this.hap.AudioRecordingCodecType.AAC_LC,
                      samplerate: this.hap.AudioRecordingSamplerate.KHZ_16,
                      audioChannel: 1,
                    },
                  ],
                },
              },
            }
          : undefined,
      sensors:
        this.ffmpeg instanceof FFmpeg === true
          ? {
              motion: this.motionService !== undefined ? this.motionService : false,
            }
          : undefined,
    };

    return controllerOptions;
  }

  #createStreamer(deviceData, reason = '') {
    // Camera selects and configures the source transport; Streamer owns media lifecycle and RTP delivery.
    // Prefer WebRTC when available, falling back to NexusTalk for older Nest-capable cameras.
    let protocol = undefined;
    let TransportClass = undefined;
    let transportInstance = undefined;

    if (Array.isArray(deviceData?.streaming_protocols) !== true) {
      return undefined;
    }

    if (deviceData.streaming_protocols.includes(STREAMING_PROTOCOL.WEBRTC) === true && WebRTC !== undefined) {
      protocol = STREAMING_PROTOCOL.WEBRTC;
    } else if (deviceData.streaming_protocols.includes(STREAMING_PROTOCOL.NEXUSTALK) === true && NexusTalk !== undefined) {
      protocol = STREAMING_PROTOCOL.NEXUSTALK;
    }

    TransportClass = TRANSPORTS[protocol]?.module;

    if (TransportClass === undefined) {
      return undefined;
    }

    if (typeof reason === 'string' && reason !== '') {
      this?.log?.debug?.('Using %s for "%s"%s', TRANSPORTS[protocol]?.label ?? 'selected streamer', deviceData.description, reason);
    }

    transportInstance = new TransportClass({
      log: this.log,
      uuid: deviceData.apiAccess?.resourceId ?? deviceData.nest_google_device_uuid,
      apiAccess: deviceData?.apiAccess,
      fieldTest: deviceData?.apiAccess?.fieldTest === true,
      host: protocol === STREAMING_PROTOCOL.NEXUSTALK ? deviceData.nexustalk_host : undefined,
      resolveOliveToken:
        protocol === STREAMING_PROTOCOL.NEXUSTALK
          ? async (rejectedId) => {
            let uuid = this.deviceData.nest_google_device_uuid;
            let response = await this.get({ uuid, camera_olive_token: { rejectedId } });
            return response?.camera_olive_token;
          }
          : undefined,
    });

    return new Streamer(this.uuid, deviceData, {
      log: this.log,
      ffmpegDebug: deviceData.ffmpeg?.debug === true,
      bufferDuration: PREBUFFER_LENGTH * 2,
      transport: transportInstance,
      resolveCameraIds: async (uuid) => (await this.get({ uuid, camera_ids: true }))?.camera_ids,
    });
  }

  #homeKitVideo(video) {
    // HomeKit enums are interpreted here; encoder-specific values belong to FFmpeg.
    return {
      profile: video.profile === this.hap.H264Profile.HIGH ? 'high' : video.profile === this.hap.H264Profile.MAIN ? 'main' : 'baseline',
      level: video.level === this.hap.H264Level.LEVEL4_0 ? '4.0' : video.level === this.hap.H264Level.LEVEL3_2 ? '3.2' : '3.1',
    };
  }

  #logCommand(kind, args) {
    // Command diagnostics must never disclose HomeKit SRTP key material.
    let safe = args.map((arg, index) => (args[index - 1] === '-srtp_out_params' ? REDACTED : arg));
    this.log?.debug?.(
      'ffmpeg process for %s from "%s" will be called using the following commandline: %s',
      kind,
      this.deviceData.description,
      safe.join(' '),
    );
  }

  #cleanupLiveSession(sessionID) {
    let session = this.#liveSessions.get(sessionID);

    this.removeTimer('live-rtcp-' + sessionID);
    session?.rtcpSocket?.removeAllListeners('message');
    try {
      session?.rtcpSocket?.close();
    } catch {
      // A listener whose bind failed may already be closed.
    }

    UDPPorts.release(session?.localVideoPort);
    UDPPorts.release(session?.rtpSplitterPort);

    this.#liveSessions.delete(sessionID);
    session?.controller?.abort();
    session?.output?.stop().catch((error) => this.log?.error?.('Live output cleanup failed: %s', error.message));
  }

  #cleanupRecordingSession(sessionID, owner) {
    for (let [id, recording] of this.#recordingSessions) {
      if ((sessionID === undefined || id === sessionID) && (owner === undefined || recording === owner)) {
        // Detach ownership first: stopping a process can notify lifecycle listeners.
        this.#recordingSessions.delete(id);
        recording.controller.abort();
        recording.output?.stop().catch((error) => this.log?.error?.('Recording output cleanup failed: %s', error.message));
      }
    }
  }
}

// Camera field translation map
// Maps raw source data -> normalised camera device fields
// - fields: top-level raw fields this mapping depends on (for delta updates)
// - related: top-level raw fields on related objects this mapping depends on
// - translate: converts raw -> final normalised value
const CAMERA_FIELD_MAP = {
  // Identity fields
  serialNumber: {
    required: true,
    google: {
      fields: [],
      translate: ({ raw }) =>
        typeof raw?.value?.device_identity?.serialNumber === 'string' && raw.value.device_identity.serialNumber.trim() !== ''
          ? raw.value.device_identity.serialNumber.trim().toUpperCase()
          : undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['technicalInformation'],
      translate: ({ raw }) => raw.value.technicalInformation?.serialNumber?.trim?.().toUpperCase(),
    },
  },

  nest_google_device_uuid: {
    required: true,
    google: {
      fields: [],
      translate: ({ objectKey }) => objectKey,
    },
    prefer: 'googlehome',
    googlehome: { fields: [], translate: ({ objectKey }) => objectKey },
  },

  nest_google_home_uuid: {
    google: {
      fields: ['device_info'],
      translate: ({ raw }) => raw?.value?.device_info?.pairerId?.resourceId,
    },
    prefer: 'googlehome',
    googlehome: { fields: ['structureId'], translate: ({ homeId }) => homeId },
  },

  // Doorbell resource identity remains valid when optional chime settings are absent.
  type: {
    required: true,
    google: {
      fields: [],
      translate: ({ raw }) =>
        PROTOBUF_RESOURCES.DOORBELL.includes(raw?.value?.device_info?.typeName) === true
          ? DEVICE_TYPE.DOORBELL
          : raw?.kind === RESOURCE_KIND.DEVICE &&
              PROTOBUF_RESOURCES.FLOODLIGHT.includes(raw?.value?.device_info?.typeName) === true &&
              Object.values(raw?.value?.related_resources?.relatedResources ?? {}).some(
                (resource) =>
                  resource?.resourceId?.resourceId?.startsWith('SERVICE_') === true &&
                  PROTOBUF_RESOURCES.FLOODLIGHT.includes(resource?.resourceTypeName?.resourceName) === true,
              ) === true
            ? DEVICE_TYPE.FLOODLIGHT
            : DEVICE_TYPE.CAMERA,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['entitlement.triggerCapabilities', 'googleHome', 'floodlightId'],
      related: ['onOff.onOff', 'brightness.brightness'],
      translate: ({ raw, light }) => {
        let triggers = raw.value['entitlement.triggerCapabilities']?.array?.values;
        return raw.value.googleHome?.type === 'action.devices.types.DOORBELL' ||
          (Array.isArray(triggers) === true && triggers.some((trigger) => trigger?.text === 'doorbell') === true)
          ? DEVICE_TYPE.DOORBELL
          : typeof raw.value.floodlightId === 'string'
            ? light !== undefined
              ? DEVICE_TYPE.FLOODLIGHT
              : undefined
            : DEVICE_TYPE.CAMERA;
      },
    },
  },

  model: {
    required: true,
    google: {
      fields: ['device_info', 'related_resources'],
      translate: ({ raw }) => {
        let typeName = raw?.value?.device_info?.typeName ?? '';

        // The battery camera and floodlight share camera hardware; the related
        // light service distinguishes the complete floodlight product.
        if (raw?.kind === RESOURCE_KIND.DEVICE && PROTOBUF_RESOURCES.FLOODLIGHT.includes(typeName) === true) {
          let hasLight = Object.values(raw?.value?.related_resources?.relatedResources ?? {}).some(
            (resource) =>
              resource?.resourceId?.resourceId?.startsWith('SERVICE_') === true &&
              PROTOBUF_RESOURCES.FLOODLIGHT.includes(resource?.resourceTypeName?.resourceName) === true,
          );
          return hasLight === true ? 'Cam with Floodlight (1st gen, wired)' : 'Cam (2nd gen, battery)';
        }

        return CAMERA_MODELS.find(([pattern]) => pattern.test(typeName) === true)?.[1] ?? 'Camera (unknown)';
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['googleHome', 'floodlightId'],
      related: ['googleHome'],
      translate: ({ raw, light }) => {
        if (light !== undefined) {
          return 'Cam with Floodlight (1st gen, wired)';
        }

        let prefix = raw.value.googleHome?.hardware?.softwareVersion?.split(' ')[0] ?? '';
        return CAMERA_MODELS.find(([pattern]) => pattern.test(prefix) === true)?.[1] ?? raw.value.googleHome?.hardware?.model;
      },
    },
  },

  softwareVersion: {
    required: true,
    google: {
      fields: ['device_identity'],
      translate: ({ raw }) =>
        typeof raw?.value?.device_identity?.softwareVersion === 'string' && raw.value.device_identity.softwareVersion.trim() !== ''
          ? processSoftwareVersion(raw.value.device_identity.softwareVersion)
          : undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['googleHome'],
      translate: ({ raw }) =>
        typeof raw.value.googleHome?.hardware?.softwareVersion === 'string' && raw.value.googleHome.hardware.softwareVersion.trim() !== ''
          ? processSoftwareVersion(raw.value.googleHome.hardware.softwareVersion)
          : undefined,
    },
  },

  // Naming / descriptive fields
  description: {
    required: true,
    google: {
      fields: ['label', 'device_info', 'device_located_settings'],
      related: ['located_annotations'],
      translate: ({ rawData, raw }) => HomeKitDevice.makeValidHKName(buildDeviceDescription(rawData, raw)),
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['googleHome', 'roomId', 'structureId'],
      related: ['home'],
      translate: ({ rawData, raw }) => HomeKitDevice.makeValidHKName(buildDeviceDescription(rawData, raw)),
    },
  },

  // Numeric width/height ratio, independent of the source's current pixel resolution.
  aspect_ratio: {
    google: {
      fields: ['aspect_ratio'],
      translate: ({ raw }) => {
        let width = raw?.value?.aspect_ratio?.widthRelative;
        let height = raw?.value?.aspect_ratio?.heightRelative;
        return Number.isSafeInteger(width) === true && width > 0 && Number.isSafeInteger(height) === true && height > 0
          ? width / height
          : undefined;
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['attributes.cameraStream.aspectRatio'],
      translate: ({ raw }) => {
        let dimensions = raw.value['attributes.cameraStream.aspectRatio']?.properties?.properties;
        let width = dimensions?.find((property) => property.name === 'width')?.value?.number;
        let height = dimensions?.find((property) => property.name === 'height')?.value?.number;
        return Number.isFinite(width) === true && width > 0 && Number.isFinite(height) === true && height > 0 ? width / height : undefined;
      },
    },
  },

  // Core operational fields
  online: {
    required: true,
    google: {
      fields: ['liveness'],
      translate: ({ raw }) => raw?.value?.liveness?.status === 'LIVENESS_DEVICE_STATUS_ONLINE',
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['deviceStatus.online'],
      translate: ({ raw }) =>
        typeof raw.value['deviceStatus.online']?.boolean === 'boolean' ? raw.value['deviceStatus.online'].boolean : undefined,
    },
  },

  streaming_enabled: {
    required: true,
    google: {
      fields: ['recording_toggle'],
      translate: ({ raw }) => raw?.value?.recording_toggle?.currentCameraState === 'CAMERA_ON',
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['onOff.onOff'],
      translate: ({ raw }) => (typeof raw.value['onOff.onOff']?.boolean === 'boolean' ? raw.value['onOff.onOff'].boolean : undefined),
    },
  },

  audio_enabled: {
    required: true,
    google: {
      fields: ['microphone_settings'],
      translate: ({ raw }) => raw?.value?.microphone_settings?.enableMicrophone === true,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['audioSettings.microphoneEnabled'],
      translate: ({ raw }) =>
        typeof raw.value['audioSettings.microphoneEnabled']?.boolean === 'boolean'
          ? raw.value['audioSettings.microphoneEnabled'].boolean
          : undefined,
    },
  },

  video_rotation: {
    google: {
      fields: ['rotate_image_settings'],
      translate: ({ raw }) => {
        let rotation = raw?.value?.rotate_image_settings?.rotateImageDegrees;
        return rotation === 'ROTATE_IMAGE_DEGREES_0' ? 0 : rotation === 'ROTATE_IMAGE_DEGREES_180' ? 180 : undefined;
      },
    },
  },

  night_vision_mode: {
    google: {
      fields: ['night_vision_settings'],
      translate: ({ raw }) =>
        ({ NIGHT_VISION_MODE_AUTO: 'auto', NIGHT_VISION_MODE_ON: 'on', NIGHT_VISION_MODE_OFF: 'off' })[
          raw?.value?.night_vision_settings?.nightVisionMode
        ],
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['cameraVideoSettings'],
      translate: ({ raw }) => raw.value.cameraVideoSettings?.night_vision_mode,
    },
  },

  status_led_brightness: {
    google: {
      fields: ['status_led_settings'],
      translate: ({ raw }) =>
        ({ STATUS_LED_BRIGHTNESS_LEVEL_AUTO: 'auto', STATUS_LED_BRIGHTNESS_LEVEL_LOW: 'low', STATUS_LED_BRIGHTNESS_LEVEL_HIGH: 'high' })[
          raw?.value?.status_led_settings?.statusLedBrightnessLevel
        ],
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['cameraVideoSettings'],
      translate: ({ raw }) => raw.value.cameraVideoSettings?.status_led_brightness,
    },
  },

  has_microphone: {
    required: true,
    google: {
      fields: ['microphone_settings'],
      // The trait establishes microphone support; its enable flag is only mute state.
      translate: ({ raw }) => raw?.value?.microphone_settings?.constructor === Object,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['cameraStream.audioCommunicationType', 'audioSettings.microphoneEnabled'],
      translate: ({ raw }) =>
        ['HDX', 'FDX'].includes(raw.value['cameraStream.audioCommunicationType']?.text) === true ||
        typeof raw.value['audioSettings.microphoneEnabled']?.boolean === 'boolean'
          ? true
          : undefined,
    },
  },

  has_speaker: {
    required: true,
    google: {
      fields: ['speaker_volume'],
      translate: ({ raw }) => raw?.value?.speaker_volume?.volume !== undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['cameraStream.audioCommunicationType'],
      translate: ({ raw }) => (['HDX', 'FDX'].includes(raw.value['cameraStream.audioCommunicationType']?.text) === true ? true : undefined),
    },
  },

  has_motion_detection: {
    required: true,
    google: {
      fields: ['observation_trigger_capabilities'],
      translate: ({ raw }) => raw?.value?.observation_trigger_capabilities?.videoEventTypes?.motion?.value === true,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['entitlement.triggerCapabilities', 'googleHome'],
      translate: ({ raw }) => {
        // Available event types describe capability, independently of enablement.
        let triggers = raw.value['entitlement.triggerCapabilities']?.array?.values;
        return Array.isArray(triggers) === true
          ? triggers.some((trigger) => trigger?.text === 'motionSeen')
          : Array.isArray(raw.value.googleHome?.traits) === true
            ? raw.value.googleHome.traits.includes('action.devices.traits.MotionDetection')
            : undefined;
      },
    },
  },

  speaker_volume: {
    google: {
      fields: ['speaker_volume'],
      translate: ({ raw }) =>
        Number.isFinite(Number(raw?.value?.speaker_volume?.volume)) === true ? Number(raw.value.speaker_volume.volume) : undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['cameraSettings'],
      translate: ({ raw }) => {
        let volume = raw.value.cameraSettings?.speakerVolume;
        return typeof volume === 'number' && Number.isFinite(volume) === true && volume >= 0 && volume <= 100 ? volume : undefined;
      },
    },
  },

  streaming_protocols: {
    required: true,
    google: {
      fields: ['streaming_protocol'],
      translate: ({ raw }) =>
        Array.isArray(raw?.value?.streaming_protocol?.supportedProtocols) === true ? raw.value.streaming_protocol.supportedProtocols : [],
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['attributes.cameraStream.cameraStreamSupportedProtocols', 'attributes'],
      translate: ({ raw }) => {
        // Current supported protocols take precedence over pre-migration transport data.
        let supported = raw.value['attributes.cameraStream.cameraStreamSupportedProtocols']?.array?.values;
        if (Array.isArray(supported) !== true) {
          supported = raw.value.attributes?.fields?.cameraStreamSupportedProtocols?.listValue?.values?.map((value) => ({
            text: value.stringValue,
          }));
        }
        return Array.isArray(supported) === true
          ? [
              ...new Set(
                supported
                  .map(
                    (value) =>
                      ({
                        webrtc: STREAMING_PROTOCOL.WEBRTC,
                        nexustalk: STREAMING_PROTOCOL.NEXUSTALK,
                        mpegdash: STREAMING_PROTOCOL.MPEGDASH,
                      })[value.text],
                  )
                  .filter((protocol) => protocol !== undefined),
              ),
            ]
          : undefined;
      },
    },
  },

  nexustalk_host: {
    google: {
      fields: ['streaming_protocol'],
      translate: ({ raw }) =>
        typeof raw?.value?.streaming_protocol?.nexustalkConnectionParameters?.streamHost === 'string'
          ? raw.value.streaming_protocol.nexustalkConnectionParameters.streamHost
          : undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['cameraStream.streamHost'],
      translate: ({ streamHosts }) => streamHosts?.find((property) => property.name === 'nexustalk')?.value?.text,
    },
  },

  mpegdash_url: {
    google: {
      fields: ['streaming_protocol'],
      translate: ({ raw }) =>
        typeof raw?.value?.streaming_protocol?.dashManifestBaseUrl?.streamHost === 'string'
          ? raw.value.streaming_protocol.dashManifestBaseUrl.streamHost
          : undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['cameraStream.streamHost'],
      translate: ({ streamHosts }) => streamHosts?.find((property) => property.name === 'mpegdash')?.value?.text,
    },
  },

  hls_url: {
    google: {
      fields: ['streaming_protocol'],
      translate: ({ raw }) =>
        typeof raw?.value?.streaming_protocol?.hlsMasterPlaylistBaseUrl?.streamHost === 'string'
          ? raw.value.streaming_protocol.hlsMasterPlaylistBaseUrl.streamHost
          : undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['cameraStream.streamHost'],
      translate: ({ streamHosts }) => streamHosts?.find((property) => property.name === 'hlsmaster')?.value?.text,
    },
  },

  migrating: {
    google: {
      fields: ['camera_migration_status'],
      translate: ({ raw }) =>
        raw?.value?.camera_migration_status?.state?.progress !== undefined &&
        raw.value.camera_migration_status.state.progress !== 'PROGRESS_COMPLETE' &&
        raw.value.camera_migration_status.state.progress !== 'PROGRESS_NONE',
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['migration.legacyCameraMigrationStatus'],
      translate: ({ raw }) => {
        let status = raw.value['migration.legacyCameraMigrationStatus']?.text;
        return status === 'succeeded' ? false : undefined;
      },
    },
  },

  battery_charging: {
    google: {
      fields: ['rechargeable_battery_power_source', 'rechargeable_battery_power_source_extension'],
      translate: ({ raw }) => {
        for (let trait of ['rechargeable_battery_power_source', 'rechargeable_battery_power_source_extension']) {
          let wrapper = raw.value[trait]?.chargingState?.isCharging;
          if (wrapper?.constructor !== Object) {
            continue;
          }
          // A present BoolValue without its scalar is false; an absent wrapper is unknown.
          let charging = wrapper.value === undefined ? false : wrapper.value;
          if (typeof charging === 'boolean') {
            return charging;
          }
        }
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['charging.isCharging'],
      translate: ({ raw }) => {
        let charging = raw.value['charging.isCharging']?.boolean;
        return typeof charging === 'boolean' ? charging : undefined;
      },
    },
  },

  battery_level: {
    google: {
      fields: ['battery_power_source', 'rechargeable_battery_power_source', 'rechargeable_battery_power_source_extension'],
      translate: ({ raw }) => {
        for (let trait of ['battery_power_source', 'rechargeable_battery_power_source', 'rechargeable_battery_power_source_extension']) {
          let wrapper = raw.value[trait]?.remaining?.remainingPercent;
          if (wrapper?.constructor !== Object) {
            continue;
          }
          // A present FloatValue without its scalar is zero; an absent wrapper is unknown.
          let level = wrapper.value === undefined ? 0 : wrapper.value;
          if (typeof level === 'number' && Number.isFinite(level) === true && level >= 0 && level <= 1) {
            return Math.round(scaleValue(level, 0, 1, 0, 100));
          }
        }
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['charging.capacityRemainingPercentage', 'charging.descriptiveCapacityRemaining'],
      translate: ({ raw }) => {
        let level = raw.value['charging.capacityRemainingPercentage']?.number;
        if (typeof level === 'number' && Number.isFinite(level) === true && level >= 0 && level <= 100) {
          return Math.round(level);
        }
        let capacity = raw.value['charging.descriptiveCapacityRemaining']?.text;
        let levels = { full: 100, high: 75, medium: 50, low: LOW_BATTERY_LEVEL, critically_low: Math.floor(LOW_BATTERY_LEVEL / 2) };
        return Object.hasOwn(levels, capacity) === true ? levels[capacity] : undefined;
      },
    },
  },
};

// Translate each physical camera once, using field-map preference and cached source data.
export function processRawData(log, rawData, config, deviceType = undefined, changedData = undefined, extraFieldMap = undefined) {
  if (
    rawData === null ||
    typeof rawData !== 'object' ||
    rawData.constructor !== Object ||
    config === null ||
    typeof config !== 'object' ||
    config.constructor !== Object
  ) {
    return;
  }

  let devices = {};
  let cameras = new Map();
  let fieldMap = { ...CAMERA_FIELD_MAP, ...(extraFieldMap?.constructor === Object ? extraFieldMap : {}) };
  for (let [objectKey, raw] of Object.entries(rawData)) {
    let homeGraph = raw?.source === DATA_SOURCE.HOMEGRAPH;
    // Keep every recognised source for this serial. Classification is selected
    // after combining sources, so one source cannot discard another's fallback.
    let identity = identifyDevice(rawData, objectKey);
    if (identity === undefined) {
      continue;
    }
    let serial = identity.serialNumber;
    let homeId =
      homeGraph === true
        ? getResourceKey(raw.connection, raw.source, raw.value.structureId, RESOURCE_KIND.STRUCTURE)
        : raw.value.device_info?.pairerId?.resourceId;
    let lightId =
      homeGraph === true && typeof raw.value.floodlightId === 'string'
        ? getResourceKey(raw.connection, raw.source, raw.value.floodlightId)
        : undefined;
    let camera = cameras.get(serial) ?? {
      context: createMappingContext(rawData, objectKey),
      fields: new Set(),
      changed: changedData instanceof Map !== true,
    };
    cameras.set(serial, camera);
    // Dependency changes trigger translation; field preference chooses values independently.
    camera.changed = camera.changed === true || [objectKey, homeId, lightId].some((id) => changedData?.has?.(id) === true);
    let home = rawData[homeId];
    let light = rawData[lightId];
    if (homeGraph === true) {
      if (home?.source !== DATA_SOURCE.HOMEGRAPH || home.connection !== raw.connection) {
        continue;
      }
      // The linked light must belong to this camera's account/home and Nest provider.
      if (
        light?.source !== DATA_SOURCE.HOMEGRAPH ||
        light.connection !== raw.connection ||
        light.value?.structureId !== raw.value.structureId ||
        light.value?.googleHome?.type !== 'action.devices.types.LIGHT' ||
        light.value.googleHome.id?.thirdPartyId?.idType?.startsWith('nest') !== true
      ) {
        light = undefined;
      }
    } else {
      let protocols = raw.value.streaming_protocol?.supportedProtocols;
      let ready = raw.value.configuration_done?.deviceReady;
      // Legacy Quartz devices can omit readiness only for NexusTalk with a usable host.
      let legacy =
        Array.isArray(protocols) === true &&
        protocols.includes(STREAMING_PROTOCOL.NEXUSTALK) === true &&
        protocols.includes(STREAMING_PROTOCOL.WEBRTC) === false &&
        typeof raw.value.streaming_protocol?.nexustalkConnectionParameters?.streamHost === 'string' &&
        raw.value.streaming_protocol.nexustalkConnectionParameters.streamHost.trim() !== '' &&
        (ready === undefined || ready === true);
      if (
        home === undefined ||
        Array.isArray(protocols) !== true ||
        ((protocols.includes(STREAMING_PROTOCOL.WEBRTC) !== true ||
          (ready !== true && raw.value.camera_migration_status?.state?.where !== 'MIGRATED_TO_GOOGLE_HOME')) &&
          legacy !== true)
      ) {
        continue;
      }
    }
    let source = homeGraph === true ? 'googlehome' : 'google';
    camera.context.sources[source] = normaliseSourceContext(source, objectKey, raw, {
      homeId,
      light,
      streamHosts: raw.value['cameraStream.streamHost']?.properties?.properties,
    });
    for (let field of Object.keys(raw.value)) {
      camera.fields.add(field);
    }
  }

  for (let [serial, camera] of cameras) {
    if (camera.changed !== true) {
      continue;
    }
    try {
      let result = buildMappedObject(fieldMap, camera.context, camera.fields);
      if (
        result.data.serialNumber === undefined ||
        (typeof deviceType === 'string' && deviceType !== '' && result.data.type !== deviceType)
      ) {
        continue;
      }
      let tempDevice = { manufacturer: 'Nest', ...result.data };
      if (result.hasRequired === true) {
        // A full snapshot can lose the reported flag. Null clears the previous flag during UPDATE.
        tempDevice.battery_charging ??= null;
        let { deviceOptions, eveHistory, excluded } = resolveDeviceOptions(config, tempDevice);

        // Insert any extra options we've read in from configuration file for this device
        tempDevice.eveHistory = eveHistory;
        tempDevice.doorbellCooldown = parseDurationToSeconds(deviceOptions?.doorbellCooldown, { defaultValue: 60, min: 0, max: 300 });
        tempDevice.modernCamera = deviceOptions?.modernCamera === true;
        tempDevice.motionCooldown = parseDurationToSeconds(deviceOptions?.motionCooldown, { defaultValue: 30, min: 0, max: 300 });
        // Explicit camera settings override global preferences. Encoder availability
        // still limits what can be enabled for live view and recording.
        let hardware = typeof deviceOptions?.ffmpegHWAccel === 'boolean' ? deviceOptions.ffmpegHWAccel : config.options.ffmpegHWAccel;
        let transcode =
          typeof deviceOptions?.ffmpegTranscode === 'boolean' ? deviceOptions.ffmpegTranscode : config.options.ffmpegTranscode;
        tempDevice.ffmpeg = {
          binary: config.options.ffmpeg.binary,
          valid: config.options.ffmpeg.valid === true,
          debug: typeof deviceOptions?.ffmpegDebug === 'boolean' ? deviceOptions.ffmpegDebug : config.options.ffmpeg.debug === true,
          hwaccel: hardware === true && config.options.ffmpeg.valid === true && config.options.ffmpeg.hwaccel === true,
          transcode: transcode === true && config.options.ffmpeg.valid === true,
        };
        // A device may override the global live-view capacity. Invalid overrides
        // inherit the global limit; HKSV recording uses its separate session.
        let maxStreams = deviceOptions?.maxStreams;
        tempDevice.maxStreams =
          ['number', 'string'].includes(typeof maxStreams) === true &&
          Number.isInteger(Number(maxStreams)) === true &&
          Number(maxStreams) >= 1 &&
          Number(maxStreams) <= 4
            ? Number(maxStreams)
            : (config.options?.maxStreams ?? 2);
        tempDevice.logMotionEvents =
          deviceOptions?.logMotionEvents !== undefined
            ? deviceOptions.logMotionEvents === true
            : config.options?.logMotionEvents === false
              ? false
              : true;

        tempDevice.excluded = excluded;
      }
      devices[serial] = { full: result.hasRequired, data: result.hasRequired === true ? tempDevice : result.data };
    } catch (error) {
      log?.error?.('Error processing camera data for "%s": %s', serial, String(error));
    }
  }
  return devices;
}

// Identify this plugin's physical devices before operational traits are ready.
// Runtime retains incomplete family classification until sources are combined;
// discovery requests an explicit type and only receives a matching identity.
export function identifyDevice(rawData, objectKey, deviceType = undefined) {
  let raw = rawData?.[objectKey];
  if (
    typeof objectKey !== 'string' ||
    raw?.kind !== RESOURCE_KIND.DEVICE ||
    (raw?.source === DATA_SOURCE.PROTOBUF
      ? [...PROTOBUF_RESOURCES.CAMERA, ...PROTOBUF_RESOURCES.DOORBELL, ...PROTOBUF_RESOURCES.FLOODLIGHT].includes(
          raw?.value?.device_info?.typeName,
        ) !== true
      : raw?.source !== DATA_SOURCE.HOMEGRAPH ||
        (['action.devices.types.CAMERA', 'action.devices.types.DOORBELL'].includes(raw?.value?.googleHome?.type) === true &&
          raw.value.googleHome.id?.thirdPartyId?.idType?.startsWith('nest') === true) !== true)
  ) {
    return;
  }
  // Floodlight classification uses only an explicitly linked light from the
  // same account/source/home, as in the operational mapper.
  let lightId = typeof raw.value.floodlightId === 'string' ? getResourceKey(raw.connection, raw.source, raw.value.floodlightId) : undefined;
  let light = rawData[lightId];
  if (
    light?.source !== raw.source ||
    light?.connection !== raw.connection ||
    light?.value?.structureId !== raw.value.structureId ||
    light?.value?.googleHome?.type !== 'action.devices.types.LIGHT' ||
    light.value.googleHome.id?.thirdPartyId?.idType?.startsWith('nest') !== true
  ) {
    light = undefined;
  }
  let source = raw.source === DATA_SOURCE.HOMEGRAPH ? 'googlehome' : 'google';
  // Resolve the same home relationship used by runtime mapping, within this
  // account/source view. Discovery needs its name for inherited exclusions.
  let homeId =
    typeof raw.value.structureId === 'string'
      ? getResourceKey(raw.connection, raw.source, raw.value.structureId, RESOURCE_KIND.STRUCTURE)
      : undefined;
  let context = createMappingContext(rawData, objectKey, { [source]: raw }, { light, homeId });
  let identity = buildDeviceIdentity(CAMERA_FIELD_MAP, context);
  if (identity === undefined) {
    return;
  }

  // Floodlight resources need a related light to distinguish their type.
  // Keep the serial for runtime merging, but do not publish a guessed discovery type.
  if (
    raw.source === DATA_SOURCE.PROTOBUF &&
    PROTOBUF_RESOURCES.FLOODLIGHT.includes(raw.value.device_info.typeName) === true &&
    raw.value.related_resources === undefined
  ) {
    identity.type = undefined;
  }
  return deviceType === undefined || identity.type === deviceType ? identity : undefined;
}
