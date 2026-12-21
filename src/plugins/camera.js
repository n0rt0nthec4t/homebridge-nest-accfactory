// Nest Cameras and Doorbells - HomeKit integration
// Part of homebridge-nest-accfactory
//
// Owns accessory identity, account-scoped camera ID lookup, controller registration,
// motion, snapshots and device controls. HKSV and HKSV3 supply the controller's video
// delegates. Both use the same account-bound Streamer and FFmpeg manager.
//
// Snapshots use a fresh tier keyframe or retained video, then the selected account
// API. This module owns snapshot policy and resource fallback images. Camera
// field maps normalise source state and apply device/home configuration.
//
// Mark Hulskamp
'use strict';

// Define node.js modules
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

// Define our modules
import { resolveDeviceOptions } from '../config.js';
import HomeKitDevice from '../HomeKitDevice.js';
import Streamer from '../camera/streamer.js';
import NexusTalk from '../camera/nexustalk.js';
import WebRTC from '../camera/webrtc.js';
import FFmpeg from '../camera/ffmpeg.js';
import HKSV from '../camera/hksv.js';
import HKSV3 from '../camera/hksv3.js';
import { getResourceKey, processSoftwareVersion, parseDurationToSeconds, scaleValue, buildDeviceDescription } from '../utils.js';
import { buildMappedObject, createMappingContext, normaliseSourceContext } from '../translator.js';
import { buildDeviceIdentity } from '../devices.js';

// Define constants
import {
  CAMERA_PREBUFFER_LENGTH,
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

// Legacy H.264 can use native source sizes. HEVC tiers use HAP resolution classes.
// Heights are descending. Keep the sensor dimensions fixed across quality changes.
const VIDEO_MODES = new Map([
  [16 / 9, { heights: [1440, 1080, 720, 540, 360, 180], hap: [1080, 720, 360], premium: 1080, optimised: 720, low: 540 }],
  [4 / 3, {
    heights: [1440, 1200, 1080, 960, 864, 768, 720, 480, 384, 360, 240],
    hap: [1200, 1080, 480, 360, 240], premium: 1200, optimised: 864, low: 384,
  }],
  [3 / 4, { heights: [1600, 1280, 1024, 640, 480, 320], hap: [1600, 1280, 640], premium: 1600, optimised: 1024, low: 640 }],
  [9 / 16, { heights: [1920, 1280, 960, 640, 320], hap: [1920, 1280, 640], premium: 1920, optimised: 1280, low: 960 }],
  [1, { heights: [1440, 1080, 720, 540, 480, 320], hap: [1440, 1080, 480], premium: 1440, optimised: 1080, low: 720 }],
]);

const STREAMING_PROTOCOL = {
  WEBRTC: 'PROTOCOL_WEBRTC',
  NEXUSTALK: 'PROTOCOL_NEXUSTALK',
  MPEGDASH: 'PROTOCOL_MPEGDASH',
};

const TRANSPORTS = {
  [STREAMING_PROTOCOL.WEBRTC]: { module: WebRTC, label: 'WebRTC transport' },
  [STREAMING_PROTOCOL.NEXUSTALK]: { module: NexusTalk, label: 'NexusTalk transport' },
};

const CAMERA_IMAGE_CACHE = new Map(); // Immutable fallback JPEGs shared across camera instances.

export default class NestCamera extends HomeKitDevice {
  static TYPE = DEVICE_TYPE.CAMERA;
  static VERSION = '2026.12.21'; // Code version

  controller = undefined; // HomeKit Camera/Doorbell controller service
  streamer = undefined; // Streamer object for live/recording stream
  motionService = undefined; // Single motion sensor for camera(s)
  batteryService = undefined; // Service for Camera/doorbell with battery
  ffmpeg = undefined; // FFMpeg object class

  video = undefined; // The selected HomeKit video implementation
  #cameraImages = {}; // Snapshot resource images
  #snapshotRead = undefined; // Pending shared snapshot; null blocks acquisition during removal/shutdown
  #lastMotionEvent = { start: 0, end: 0, holdFrom: 0 }; // Retain episode identity across empty polls and cooldown expiry.
  #deviceOffline = false; // Tracks HomeKitDevice.OFFLINE/ONLINE independently of deviceData.online
  #motionEligible = undefined; // Tracks eligibility transitions so resuming sets a stale-motion floor
  #motionResumeFloor = 0; // Epoch ms cutoff applied to polled camera_events after resuming from pause
  #eventPollEpoch = 0; // Invalidates in-flight camera_events polls across offline, migration or shutdown
  #motionEpoch = 0; // Invalidates in-flight motion delivery across pause/resume bounces
  #pendingCameraOff = 0; // Pending HomeKitCameraActive.OFF writes awaiting the device lifecycle queue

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

    if (typeof this.deviceData?.ffmpeg?.binary === 'string' && this.deviceData?.ffmpeg?.valid === true) {
      this.ffmpeg = new FFmpeg(this.deviceData?.ffmpeg?.binary);
    }
  }

  static supportsHKSV3 = HKSV3.isSupported;

  onAdd() {
    // Old caches can contain zone sensors and a standalone operating mode.
    // A stale preference must never remove the recording controller's service.
    if (typeof this.accessory.context?.hksv === 'boolean') {
      let { CameraOperatingMode, CameraRecordingManagement, MotionSensor } = this.hap.Service;
      let standalone = this.accessory.context.hksv === false && this.accessory.getService(CameraRecordingManagement) === undefined;
      for (let service of [...this.accessory.services]) {
        if (
          (service.UUID === MotionSensor.UUID && service.subtype !== 1) ||
          (standalone === true && service.UUID === CameraOperatingMode.UUID)
        ) {
          this.removeService(service);
        }
      }
      delete this.accessory.context.hksv;
    }

    // The controller needs its motion service before HAP configures recording.
    this.motionService = this.addService(this.hap.Service.MotionSensor, '', 1, { history: {} });
    this.addCharacteristic(this.motionService, this.hap.Characteristic.Active, {});
    this.motionService.updateCharacteristic(this.hap.Characteristic.Active, true);
    this.motionService.updateCharacteristic(this.hap.Characteristic.MotionDetected, false);

    let setup = this.videoSetup();
    // A failed initial UPDATE can retry ADD on this same instance. Its controller
    // and services already belong to the accessory, so keep their HomeKit identity.
    if (this.controller === undefined) {
      this.#configureController(setup);
    }

    // Apple Home must be able to turn a cloud-disabled camera back on.
    let recording = this.controller.recordingManagement;
    this.removeCharacteristic(recording?.operatingModeService, this.hap.Characteristic.ManuallyDisabled);
    this.removeCharacteristic(recording?.operatingModeService, this.hap.Characteristic.ImageRotation);

    if (this.deviceData.model.includes('battery') === true && Number.isFinite(Number(this.deviceData.battery_level)) === true) {
      this.batteryService = this.addService(this.hap.Service.Battery, '', 1, { hidden: true });
    }

    // HAP mirrors values between the two services without calling the other
    // service's write handler. Await the command on whichever one HomeKit wrote.
    this.#configureOperatingMode(recording?.operatingModeService);
    if (this.video instanceof HKSV3) {
      this.#configureOperatingMode(this.accessory.getService(this.hap.Service.CameraGlobalOperatingMode));
    }

    // HAP persists recording audio separately from the cloud microphone.
    let service = recording?.recordingManagementService;
    if (service !== undefined && this.deviceData.has_microphone === true) {
      let { RecordingAudioActive } = this.hap.Characteristic;
      let audio = this.addCharacteristic(service, RecordingAudioActive, {
        onSet: (value) => {
          if (value === audio.value) {
            return;
          }
          // An open MP4 cannot drop its audio track mid-recording.
          if (value === RecordingAudioActive.DISABLE) {
            this.video.stopRecording?.();
          }
          let state = value === RecordingAudioActive.ENABLE ? 'on' : 'off';
          this.log?.info?.('Audio recording on "%s" was turned %s', this.deviceData.description, state);
        },
      });
    }

    if (this.deviceData.migrating === true) {
      this?.log?.warn?.('Migration between Nest <-> Google Home apps is underway for "%s"', this.deviceData.description);
    }

    setup.transport === undefined &&
      this?.log?.error?.(
        'No suitable streaming protocol is present for "%s". Streaming and recording will be unavailable',
        this.deviceData.description,
      );

    if (Number.isFinite(this.deviceData.aspect_ratio) === true) {
      let ratio = this.deviceData.aspect_ratio;
      let label = { [4 / 3]: '4:3', [16 / 9]: '16:9', [3 / 4]: '3:4', [9 / 16]: '9:16', 1: '1:1' }[ratio] ?? ratio + ':1';
      this.postSetupDetail('Aspect ratio "%s"', label, LOG_LEVELS.DEBUG);
    }

    this.deviceData?.streaming_protocols?.forEach?.((protocol) => {
      TRANSPORTS[protocol]?.module !== undefined && this.postSetupDetail(TRANSPORTS[protocol].label, LOG_LEVELS.DEBUG);
    });

    this.deviceData.ffmpeg.hwaccel === true &&
      this.ffmpeg?.supportsHardwareEncoder(this.video.videoCodec) === true &&
      this.postSetupDetail('Hardware video acceleration');
    this.video instanceof HKSV && this.deviceData.ffmpeg.transcode === true && this.postSetupDetail('Video transcoding');
    this.supportsTalkback(this.video.audioCodec, setup.transport?.TALKBACK_CODEC) === true &&
      this.postSetupDetail('Two-way audio');
    this.postSetupDetail(this.video.name + (this.batteryService ? ' (on battery)' : ''));

    this.#motionEligible = this.#canReportMotion(this.deviceData);
    this.addTimer(TIMERS.CAMERA_EVENTS.name, { interval: TIMERS.CAMERA_EVENTS.interval });
  }

  #configureController(setup) {
    let Controller = this.deviceData.type === DEVICE_TYPE.DOORBELL ? this.hap.DoorbellController : this.hap.CameraController;
    if (this.deviceData.modernCamera === true) {
      let video = new HKSV3(this, setup);
      let options = video.controllerOptions;
      if (options !== undefined) {
        try {
          this.controller = new Controller(options);
          this.video = video;
        } catch {
          this.log?.warn?.('HAP rejected modern camera options for "%s". Using legacy video', this.deviceData.description);
        }
      } else {
        this.log?.warn?.(
          'Using legacy video for "%s". HKSV3 requires HAP-NodeJS 2.4.0 or later, a microphone, HEVC and compatible audio',
          this.deviceData.description,
        );
      }
    }
    if (this.controller === undefined) {
      this.video = new HKSV(this, setup);
      this.controller = new Controller(this.video.controllerOptions);
    }
    this.video.configureController?.(
      (field) => this.#updateOperatingMode(this.deviceData, field),
      () => this.#syncMotionEligibility(this.deviceData),
    );

    // Wait for the first UPDATE to install the account-bound source before HAP requests a tier.
    this.controller?.updateSourceState?.('away');
    this.accessory.configureController(this.controller);
  }

  #configureOperatingMode(service) {
    if (service === undefined) {
      return;
    }
    let { HomeKitCameraActive, CameraOperatingModeIndicator: Indicator, NightVision } = this.hap.Characteristic;
    this.addCharacteristic(service, HomeKitCameraActive, {
      onSet: async (value) => {
        let enabled = value === HomeKitCameraActive.ON;
        let pendingOff = enabled === false;
        if (pendingOff === true) {
          this.#pendingCameraOff += 1;
          this.#motionEpoch += 1;
        }
        try {
          let current = this.deviceData.streaming_enabled;
          if ((enabled === true && current === false) || (enabled === false && current === true)) {
            await this.set({ uuid: this.deviceData.nest_google_device_uuid, streaming_enabled: enabled });
            this.log?.info?.('Camera on "%s" was turned %s', this.deviceData.description, enabled === true ? 'on' : 'off');
          }
        } finally {
          if (pendingOff === true) {
            this.#pendingCameraOff -= 1;
          }
        }
        this.#syncMotionEligibility(this.deviceData, enabled);
      },
    });

    if (['auto', 'low', 'high'].includes(this.deviceData.status_led_brightness) === true) {
      this.addCharacteristic(service, Indicator, {
        onGet: () => this.deviceData.status_led_brightness === 'low' ? Indicator.DISABLE : Indicator.ENABLE,
        onSet: async (value) => {
          // Homebridge 2.4 delivers Boolean writes despite the numeric indicator constants.
          let enabled = value === true || value === Indicator.ENABLE;
          let brightness = enabled === true ? 'auto' : 'low';
          if (brightness !== this.deviceData.status_led_brightness) {
            await this.set({ uuid: this.deviceData.nest_google_device_uuid, status_led_brightness: brightness });
            this.log?.info?.('Status LED on "%s" was turned %s', this.deviceData.description, enabled === true ? 'on' : 'off');
          }
        },
      });
    }

    if (['auto', 'on', 'off'].includes(this.deviceData.night_vision_mode) === true) {
      this.addCharacteristic(service, NightVision, {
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

  #updateOperatingMode(deviceData, field) {
    let service = this.controller?.recordingManagement?.operatingModeService;
    if (service === undefined) {
      return;
    }

    let { CameraOperatingModeIndicator: Indicator, NightVision } = this.hap.Characteristic;
    if (
      (field === undefined || field === 'operatingModeIndicator') &&
      service.testCharacteristic(Indicator) === true &&
      ['auto', 'low', 'high'].includes(deviceData.status_led_brightness) === true
    ) {
      let indicator = deviceData.status_led_brightness === 'low' ? Indicator.DISABLE : Indicator.ENABLE;
      service.updateCharacteristic(Indicator, indicator);
    }
    if (
      (field === undefined || field === 'nightVision') &&
      service.testCharacteristic(NightVision) === true &&
      ['auto', 'on', 'off'].includes(deviceData.night_vision_mode) === true
    ) {
      service.updateCharacteristic(NightVision, deviceData.night_vision_mode !== 'off');
    }
  }

  async onRemove() {
    // Removal also retires the HomeKit services. Shutdown alone preserves them.
    await this.onShutdown();
    if (this.motionService !== undefined) {
      this.removeService(this.motionService);
    }

    if (this.controller !== undefined) {
      this.accessory.removeController(this.controller);
    }

    this.motionService = undefined;
    this.batteryService = undefined;
    this.streamer = undefined;
    this.controller = undefined;
    this.video = undefined;
    this.ffmpeg = undefined;
  }

  async onUpdate(deviceData) {
    if (deviceData?.constructor !== Object || this.controller === undefined) {
      return;
    }

    let previous = this.deviceData;
    let { streaming_enabled: enabled, battery_level: level, speaker_volume: volume } = deviceData;

    // Only cloud changes reach UPDATE before the power state is committed.
    if (typeof enabled === 'boolean' && typeof previous.streaming_enabled === 'boolean' && enabled !== previous.streaming_enabled) {
      this.log?.info?.('Camera on "%s" was turned %s', deviceData.description, enabled === true ? 'on' : 'off');
    }

    if (this.batteryService !== undefined) {
      let { BatteryLevel, StatusLowBattery, ChargingState } = this.hap.Characteristic;
      let low = level > LOW_BATTERY_LEVEL ? StatusLowBattery.BATTERY_LEVEL_NORMAL : StatusLowBattery.BATTERY_LEVEL_LOW;
      this.batteryService.updateCharacteristic(BatteryLevel, level);
      this.batteryService.updateCharacteristic(StatusLowBattery, low);

      // Retain the charging estimate until the level changes or the camera reports it directly.
      if (typeof deviceData.battery_charging === 'boolean' || level !== previous.battery_level) {
        let charging = deviceData.battery_charging ?? (level > previous.battery_level && previous.battery_level !== 0);
        this.batteryService.updateCharacteristic(ChargingState, charging === true ? ChargingState.CHARGING : ChargingState.NOT_CHARGING);
      }
    }

    if (
      this.deviceData.online === true &&
      this.deviceData.migrating !== true &&
      (deviceData.online !== true || deviceData.migrating === true)
    ) {
      this.#eventPollEpoch += 1;
    }

    let available = deviceData.online === true && enabled === true && deviceData.migrating !== true;
    await this.#updateSource(deviceData, available);
    this.#updateOperatingMode(deviceData);
    let motionEligible = this.#syncMotionEligibility(deviceData);

    let muted = deviceData.audio_enabled === false;
    if (this.controller.microphoneService !== undefined) {
      this.controller.setMicrophoneMuted(muted);
    }
    if (this.controller.speakerService !== undefined) {
      // Volume remains readable while the microphone is muted.
      if (Number.isFinite(volume) === true && volume >= 0 && volume <= 100) {
        this.controller.speakerService.updateCharacteristic(this.hap.Characteristic.Volume, volume);
      }
      this.controller.setSpeakerMuted(muted);
    }

    if (motionEligible === true) {
      this.#updateMotion(deviceData);
    }
  }

  async #updateSource(deviceData, available) {
    let previous = this.deviceData;
    let migrating = deviceData.migrating === true;
    let wasMigrating = previous.migrating === true;
    let protocolsChanged = isDeepStrictEqual(deviceData.streaming_protocols, previous.streaming_protocols) === false;

    // Retire the whole read across route changes and even a brief off/on cycle.
    if (
      this.#snapshotRead !== null &&
      (available === false || protocolsChanged === true || deviceData.nest_google_device_uuid !== previous.nest_google_device_uuid)
    ) {
      this.#snapshotRead = undefined;
    }

    if (migrating === true && wasMigrating === false) {
      this.log?.warn?.('Migration between Nest <-> Google Home apps has started for "%s"', deviceData.description);
    } else if (migrating === false && wasMigrating === true) {
      this.log?.success?.('Migration between Nest <-> Google Home apps has completed for "%s"', deviceData.description);
    } else if (protocolsChanged === true && this.streamer !== undefined) {
      this.log?.warn?.('Available streaming protocols have changed for "%s"', deviceData.description);
    }

    // Detach before HAP releases its tiers. A reconnect from the retiring
    // source would otherwise bring an away controller back into service.
    let retiring = migrating === true || protocolsChanged === true ? this.streamer : undefined;
    if (retiring !== undefined) {
      this.streamer = undefined;
      this.controller.updateSourceState?.('away');
      await retiring.stopEverything();
    }
    if (this.streamer === undefined && migrating === false) {
      this.streamer = this.#createStreamer(deviceData, wasMigrating === true ? ' after migration' : '');
      await this.video?.resumeRecordingBuffer?.();
    }

    await this.streamer?.onUpdate?.(deviceData);
    if (this.streamer !== undefined && available === true) {
      this.controller.updateSourceState?.('available');
    } else if (retiring === undefined) {
      this.controller.updateSourceState?.('away');
    }

    // Leave HomeKit privacy untouched so it can still request local status images.
    if (deviceData.streaming_enabled === false || deviceData.online === false || migrating === true) {
      this.video?.stopRecording?.();
      this.#endMotion();
    }
  }

  #isHomeKitCameraActive() {
    if (this.#pendingCameraOff > 0) {
      return false;
    }
    let active = this.hap?.Characteristic?.HomeKitCameraActive;
    if (active === undefined) {
      return true;
    }
    let services = [
      this.controller?.recordingManagement?.operatingModeService,
      this.hap?.Service?.CameraGlobalOperatingMode !== undefined
        ? this.accessory?.getService?.(this.hap.Service.CameraGlobalOperatingMode)
        : undefined,
    ];
    for (let service of services) {
      if (service === undefined || typeof service.getCharacteristic !== 'function') {
        continue;
      }
      if (typeof service.testCharacteristic === 'function' && service.testCharacteristic(active) === false) {
        continue;
      }
      let characteristic = service.getCharacteristic(active);
      if (characteristic !== undefined && characteristic.value !== active.ON) {
        return false;
      }
    }
    return true;
  }

  #canReportMotion(deviceData = this.deviceData, homeKitActive = undefined) {
    let active = typeof homeKitActive === 'boolean' ? homeKitActive : this.#isHomeKitCameraActive();
    return (
      this.controller !== undefined &&
      this.#snapshotRead !== null &&
      this.#deviceOffline === false &&
      deviceData?.online === true &&
      deviceData?.migrating !== true &&
      deviceData?.streaming_enabled === true &&
      active === true
    );
  }

  #canPollEvents(deviceData = this.deviceData) {
    if (
      this.controller === undefined ||
      this.#snapshotRead === null ||
      this.#deviceOffline === true ||
      deviceData?.online !== true ||
      deviceData?.migrating === true
    ) {
      return false;
    }
    if (deviceData?.type === DEVICE_TYPE.DOORBELL) {
      return true;
    }
    return deviceData?.streaming_enabled === true && this.#isHomeKitCameraActive() === true;
  }

  #syncMotionEligibility(deviceData = this.deviceData, homeKitActive = undefined) {
    let eligible = this.#canReportMotion(deviceData, homeKitActive);
    if (eligible === false) {
      if (this.#motionEligible !== false) {
        this.#motionEligible = false;
        this.#motionEpoch += 1;
      }
      this.#endMotion();
    } else if (this.#motionEligible === false) {
      this.#motionEligible = true;
      this.#motionResumeFloor = Math.max(this.#motionResumeFloor, Date.now());
    } else {
      this.#motionEligible = true;
    }
    return eligible;
  }

  #updateMotion(deviceData) {
    let timer = TIMERS.MOTION_COOLDOWN.name;
    for (let event of deviceData.events || []) {
      if (event.types.includes('motion') === false) {
        continue;
      }

      // Google can revise the end of an existing episode. Its start remains the identity.
      let start = Number.isFinite(event.start_time) === true && event.start_time > 0 ? event.start_time : event.end_time;
      if (Number.isFinite(start) === false || start <= 0) {
        continue;
      }
      let end = Number.isFinite(event.end_time) === true && event.end_time > 0 ? event.end_time : start;
      start = start < 1e12 ? start * 1000 : start;
      end = Math.max(start, end < 1e12 ? end * 1000 : end);

      let last = this.#lastMotionEvent;
      if (start < last.start || (start === last.start && end <= last.end)) {
        continue;
      }

      let now = Date.now();
      let delay = this.deviceData.motionCooldown * 1000;
      let cooling = this.hasTimer(timer);
      let holdFrom = now;
      if (start === last.start) {
        // Only the part of a revised episode beyond the previous hold counts.
        holdFrom = Math.min(end, now);
        delay -= now - holdFrom;
        if (cooling === false || holdFrom <= last.holdFrom || delay <= 0) {
          last.end = end;
          continue;
        }
      } else if (cooling === true) {
        this.log?.debug?.('New motion detected during cooldown at "%s"', deviceData.description);
      }

      this.#lastMotionEvent = { start, end, holdFrom };
      if (cooling === false) {
        this.#reportMotion(true);
        if (this.motionService?.getCharacteristic(this.hap.Characteristic.MotionDetected).value !== true) {
          continue;
        }
        if (this.deviceData.logMotionEvents === true) {
          this.log?.info?.('Motion detected at "%s"', deviceData.description);
        }
        this.history(this.motionService, { status: 1 });
      }
      // A zero cooldown still needs a timer tick to clear the motion sensor.
      this.addTimer(timer, { delay: Math.max(1, delay), reset: true, message: { motion: this.#lastMotionEvent } });
    }
  }

  #reportMotion(detected) {
    // Let HAP honour Motion Enabled when it owns this sensor. Older HAP and
    // cameras without a recording delegate still expose motion directly.
    if (this.motionService === undefined) {
      return;
    }
    if (this.controller?.motionService === this.motionService && typeof this.controller.updateMotionDetected === 'function') {
      this.controller.updateMotionDetected(detected);
    } else {
      this.motionService.updateCharacteristic(this.hap.Characteristic.MotionDetected, detected);
    }
  }

  #endMotion() {
    let timer = TIMERS.MOTION_COOLDOWN.name;
    if (this.hasTimer(timer) === false && this.motionService?.getCharacteristic(this.hap.Characteristic.MotionDetected).value !== true) {
      return;
    }
    this.removeTimer(timer);
    this.#reportMotion(false);
    this.history(this.motionService, { status: 0 });
  }

  async onShutdown() {
    // Retire pending reads and tier demands before the first asynchronous close.
    this.#snapshotRead = null;
    this.#eventPollEpoch += 1;
    this.#motionEpoch += 1;
    this.#motionEligible = false;
    this.controller?.updateSourceState?.('away');
    this.removeTimer(TIMERS.MOTION_COOLDOWN.name);
    this.#reportMotion(false);

    // Detach all outputs together before releasing the delegate's session state.
    let stopping = this.streamer?.stopEverything?.();
    this.video?.shutdown();
    await stopping;
    await this.ffmpeg?.shutdown?.();
  }

  async onTimer(message) {
    if (typeof message !== 'object' || typeof message?.timer !== 'string') {
      return;
    }

    if (message.timer.startsWith('live-rtcp-') === true) {
      await this.video?.onTimer?.(message);
      return;
    }

    if (message.timer === TIMERS.CAMERA_EVENTS.name) {
      let motionEligible = this.#syncMotionEligibility(this.deviceData);
      if (this.#canPollEvents(this.deviceData) === false) {
        return;
      }
      let uuid = this.deviceData.nest_google_device_uuid;
      let pollEpoch = this.#eventPollEpoch;
      let motionEpoch = this.#motionEpoch;
      let response = await this.get({ uuid, camera_events: true });

      // Discard late responses after shutdown, route change or polling becoming ineligible.
      if (
        this.#snapshotRead === null ||
        this.deviceData.nest_google_device_uuid !== uuid ||
        pollEpoch !== this.#eventPollEpoch ||
        this.#canPollEvents(this.deviceData) === false
      ) {
        this.#syncMotionEligibility(this.deviceData);
        return;
      }

      let events = Array.isArray(response?.camera_events) === true ? response.camera_events : [];
      let allowMotion =
        motionEligible === true &&
        motionEpoch === this.#motionEpoch &&
        this.#syncMotionEligibility(this.deviceData) === true;
      let resumeFloor = this.#motionResumeFloor;

      if (allowMotion === false || resumeFloor > 0) {
        events = events.reduce((filtered, event) => {
          if (Array.isArray(event?.types) === false) {
            return filtered;
          }
          let stripMotion = allowMotion === false;
          if (stripMotion === false && resumeFloor > 0 && event.types.includes('motion') === true) {
            let start = Number.isFinite(event.start_time) === true && event.start_time > 0 ? event.start_time : event.end_time;
            if (Number.isFinite(start) === true && start > 0) {
              let startMs = start < 1e12 ? start * 1000 : start;
              if (startMs <= resumeFloor) {
                stripMotion = true;
              }
            }
          }
          if (stripMotion === false) {
            filtered.push(event);
          } else {
            let types = event.types.filter((type) => type !== 'motion');
            if (types.length > 0) {
              filtered.push({ ...event, types });
            }
          }
          return filtered;
        }, []);
      }

      await this.update({ events });
    } else if (message.timer === TIMERS.MOTION_COOLDOWN.name) {
      // A timer already queued before a reset must not clear the replacement hold.
      if (message.motion === undefined || message.motion === this.#lastMotionEvent) {
        this.#endMotion();
      }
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
      this.#deviceOffline = false;
      this.#syncMotionEligibility(this.deviceData);
      this.motionService?.updateCharacteristic(this.hap.Characteristic.StatusActive, true);
      await this.video?.resumeRecordingBuffer?.();
      return;
    }

    if (type === HomeKitDevice.OFFLINE) {
      if (this.#snapshotRead !== null) {
        this.#snapshotRead = undefined;
      }

      this.#deviceOffline = true;
      this.#eventPollEpoch += 1;
      this.#syncMotionEligibility(this.deviceData);
      this.motionService?.updateCharacteristic(this.hap.Characteristic.StatusActive, false);
      await this.message(Streamer.MESSAGE, Streamer.MESSAGE_TYPE.STOP_BUFFER, {});
    }
  }

  // One acquisition belongs to the current account and source. Concurrent
  // viewers can share it even when HomeKit asks for different image sizes.
  async #captureSnapshot(read, keyframe, isCurrent) {
    let { width, height } = read;
    let imageBuffer = undefined;
    let streamer = this.streamer;

    // HAP can supply a single HEVC picture from a running tier. A stale
    // picture or an unavailable decoder leaves the Nest source untouched.
    if (
      Buffer.isBuffer(keyframe?.movie) === true &&
      Number.isFinite(keyframe.age) === true && keyframe.age >= 0 && keyframe.age <= 1000 &&
      this.ffmpeg?.supportsDecoder('hevc') === true && this.ffmpeg.supportsDemuxer('mov') === true
    ) {
      try {
        let picture = await this.ffmpeg.convertToJpeg(keyframe.movie, { format: 'mov', width, height });
        if (Buffer.isBuffer(picture) === true && picture.length > 0) {
          return picture;
        }
      } catch {
        // Fall through to retained source video if the tier picture cannot be decoded.
      }
      if (isCurrent() === false) {
        return;
      }
    }

    // Capture reads existing media only. FFmpeg owns the temporary decoder;
    // its deadline and normal camera shutdown bound the conversion lifetime.
    try {
      let capture = this.ffmpeg === undefined ? undefined : streamer?.captureFrame();
      if (capture !== undefined && (capture.format !== 'hevc' ||
        (this.ffmpeg.supportsDecoder('hevc') === true && this.ffmpeg.supportsDemuxer('hevc') === true))) {
        imageBuffer = await this.ffmpeg.convertToJpeg(capture.data, { format: capture.format, width, height });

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
      read.width = undefined;
      read.height = undefined;
      let result = await this.get({ uuid: read.uuid, camera_snapshot: true });
      imageBuffer = result?.camera_snapshot;
      // System returns the requested field without an image during an outage.
      // Show the offline image for this read only, leaving unrouted requests as errors.
      if (result?.uuid === read.uuid && Object.hasOwn(result ?? {}, 'camera_snapshot') === true && imageBuffer === undefined) {
        return this.#cameraImages.offline;
      }
    }

    return imageBuffer;
  }

  // One viewer can cancel its wait without cancelling a shared capture or resize.
  async #waitForSnapshot(read, width, height, signal, isCurrent) {
    let picture = read.promise;
    if (Number.isInteger(width) === true && Number.isInteger(height) === true) {
      picture = picture.then((image) => {
        if (
          signal?.aborted === true || isCurrent() === false || Buffer.isBuffer(image) === false ||
          (read.width === width && read.height === height) || this.ffmpeg?.supportsDecoder('mjpeg') !== true
        ) {
          return image;
        }

        // Bound parallel JPEG conversions for requests with distinct sizes.
        let size = width + 'x' + height;
        if (read.sizes.has(size) === false && read.sizes.size < 3) {
          read.sizes.set(size, this.ffmpeg.convertToJpeg(image, { format: 'mjpeg', width, height }).catch(() => image));
        }
        return read.sizes.get(size) ?? image;
      });
    }

    if (signal === undefined) {
      return picture;
    }
    let cancelled = Promise.withResolvers();
    let cancel = () => cancelled.resolve();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await Promise.race([picture, cancelled.promise]);
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async handleSnapshotRequest(snapshotRequestDetails, callback, signal) {
    let imageBuffer = undefined;
    let read = undefined;
    let { width, height, keyframe } = snapshotRequestDetails ?? {};

    // Reuse the same route, availability and lifecycle checks before starting
    // work, falling back to the API and delivering each waiting response.
    let isCurrent = () =>
      this.#snapshotRead !== null &&
      this.controller !== undefined &&
      this.deviceData.migrating !== true &&
      this.deviceData.streaming_enabled === true &&
      this.deviceData.online === true &&
      (read === undefined || (this.#snapshotRead === read && this.deviceData.nest_google_device_uuid === read.uuid));

    if (signal?.aborted !== true && isCurrent() === true) {
      read = this.#snapshotRead;
      if (read === undefined) {
        read = { uuid: this.deviceData.nest_google_device_uuid, waiters: 0, width, height, sizes: new Map() };
        this.#snapshotRead = read;
        read.promise = this.#captureSnapshot(read, keyframe, isCurrent);
      }

      read.waiters++;
      try {
        imageBuffer = await this.#waitForSnapshot(read, width, height, signal, isCurrent);
      } catch {
        // A failed read can still use the camera status image below.
      }
    }

    try {
      // Check ownership at delivery, not just when the shared promise resolves.
      // Lifecycle changes can retire an image during the promise handoff.
      if (isCurrent() === false || (read?.isCurrent !== undefined && read.isCurrent() !== true)) {
        imageBuffer = undefined;
      }

      // State images take precedence even when a shared acquisition failed.
      if (this.deviceData.migrating === true) {
        imageBuffer = this.#cameraImages.transfer ?? imageBuffer;
      } else if (this.deviceData.online === false) {
        imageBuffer = this.#cameraImages.offline ?? imageBuffer;
      } else if (this.deviceData.streaming_enabled === false && this.deviceData.online === true) {
        imageBuffer = this.#cameraImages.off ?? imageBuffer;
      }

      // Legacy HAP takes a callback. HKSV3 awaits the image and can cancel its own request.
      if (callback === undefined) {
        signal?.throwIfAborted();
        if (this.#snapshotRead === null && this.#cameraImages.offline !== undefined) {
          return this.#cameraImages.offline;
        }
      }
      let error =
        Buffer.isBuffer(imageBuffer) === true && imageBuffer.length > 0 ? null : new Error('Unable to obtain Camera/Doorbell snapshot');
      if (callback !== undefined) {
        callback(error, imageBuffer);
        return;
      }
      if (error !== null) {
        throw error;
      }
      return imageBuffer;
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

  // Muting temporarily stops delivery without removing the advertised speaker.
  supportsTalkback(source, codec) {
    return (
      this.deviceData.has_microphone === true &&
      this.deviceData.has_speaker === true &&
      this.ffmpeg?.supportsTalkback(source, codec) === true
    );
  }

  // Prepare both mode lists before HAP selects the controller, including H.264 fallback.
  videoSetup() {
    let { aspect_ratio: ratio, media_quality: quality } = this.deviceData;
    if (VIDEO_MODES.has(ratio) === false) {
      ratio = 16 / 9;
      quality = undefined;
    } else if (['premium', 'optimised', 'low'].includes(quality) === false) {
      quality = undefined;
    }
    let modes = VIDEO_MODES.get(ratio);
    // Inferred quality can rank HEVC tiers. Changing the standard HKSV mode
    // list invalidates HAP's saved recording selection for existing cameras.
    let limit = this.deviceData.media_quality_inferred === true ? undefined : modes[quality];
    return {
      transport: this.#selectTransport(this.deviceData)?.module,
      modes: {
        ratio,
        hap: modes.hap,
        quality,
        tierLimit: modes[quality],
        limit,
        heights: modes.heights.filter((height) => limit === undefined || height <= limit),
      },
    };
  }

  #selectTransport(deviceData) {
    let protocols = deviceData.streaming_protocols;
    if (Array.isArray(protocols) === true) {
      // Prefer WebRTC when a camera offers both transports.
      let selected = [STREAMING_PROTOCOL.WEBRTC, STREAMING_PROTOCOL.NEXUSTALK].find((protocol) => protocols.includes(protocol) === true);
      return TRANSPORTS[selected];
    }
  }

  #createStreamer(deviceData, reason = '') {
    let transport = this.#selectTransport(deviceData);
    let TransportClass = transport?.module;
    if (TransportClass === undefined) {
      return undefined;
    }

    if (typeof reason === 'string' && reason !== '') {
      this?.log?.debug?.('Using %s for "%s"%s', transport.label, deviceData.description, reason);
    }

    if (this.video?.supportsTransport?.(TransportClass, deviceData) === false) {
      // The published HomeKit controller stays in place until accessory setup runs again.
      this.log?.warn?.('Talkback unavailable after transport change for "%s". Restart Homebridge to use H.264', deviceData.description);
    }

    let transportInstance = new TransportClass({
      log: this.log,
      description: deviceData.description,
      ffmpegDebug: deviceData.ffmpeg?.debug === true,
      uuid: deviceData.apiAccess?.resourceId ?? deviceData.nest_google_device_uuid,
      apiAccess: deviceData?.apiAccess,
      fieldTest: deviceData?.apiAccess?.fieldTest === true,
      // Standard HomeKit live view can copy H264. Offer HEVC only where both
      // tier encoding and retained-frame snapshots can consume it.
      allowHEVC: TransportClass === WebRTC && this.video instanceof HKSV3 &&
        this.ffmpeg?.supportsDecoder('hevc') === true && this.ffmpeg.supportsDemuxer('hevc') === true,
      host: TransportClass === NexusTalk ? deviceData.nexustalk_host : undefined,
      resolveOliveToken:
        TransportClass === NexusTalk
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
      bufferDuration: CAMERA_PREBUFFER_LENGTH * 2,
      transport: transportInstance,
      onReconnecting: (source) => {
        // 'recovering' brings an away controller back into service. Only the
        // current, available source may extend the wait for an active tier.
        if (this.streamer === source && this.#snapshotRead !== null) {
          // RTPMuxer maps the new source onto the same clock. FFmpeg keeps
          // writing the same MP4, so discarding a partial fragment here would corrupt it.
          this.#snapshotRead = undefined;
          this.controller?.updateSourceState?.('recovering');
        }
      },
      resolveCameraIds: async (uuid) => (await this.get({ uuid, camera_ids: true }))?.camera_ids,
    });
  }

  logCommand(kind, args) {
    if (this.deviceData.ffmpeg?.debug !== true) {
      return;
    }

    // Keep credentials, local RTSP paths and viewer addresses out of diagnostic commands.
    let safe = args.map((arg, index) =>
      args[index - 1] === '-srtp_out_params' || /^(?:rtsp|srtp):\/\//i.test(arg) === true ? REDACTED : arg,
    );
    this.log?.debug?.('FFmpeg %s for "%s": %s', kind, this.deviceData.description, safe.join(' '));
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

  media_quality: {
    google: {
      fields: ['media_quality_settings', 'recording_encoder_settings'],
      translate: ({ raw }) => {
        let quality = raw.value.media_quality_settings?.mediaQuality;
        // Google Home shows Optimised for this pairing. LOW_OR_MEDIUM alone is ambiguous.
        if (
          quality === 'MEDIA_QUALITY_LOW_OR_MEDIUM' &&
          raw.value.recording_encoder_settings?.recordingQuality === 'RECORDING_QUALITY_MEDIUM'
        ) {
          return 'optimised';
        }
        return quality === 'MEDIA_QUALITY_HIGH' ? 'premium' : quality === 'MEDIA_QUALITY_BANDWIDTH_LOW' ? 'low' : undefined;
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['cameraVideoSettings'],
      translate: ({ raw }) => raw.value.cameraVideoSettings?.media_quality,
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
      // Only the Protobuf encoder pairing infers Optimised. An explicit
      // Google Home preference takes precedence when both sources exist.
      if (result.data.media_quality !== undefined) {
        let preference = camera.context.sources.googlehome?.raw.value.cameraVideoSettings?.media_quality;
        result.data.media_quality_inferred = result.data.media_quality === 'optimised' && preference !== 'optimised';
      }
      let tempDevice = { manufacturer: 'Nest', ...result.data };
      if (result.hasRequired === true) {
        // A full snapshot can lose the reported flag. Null clears the previous flag during UPDATE.
        tempDevice.battery_charging ??= null;
        let { deviceOptions, eveHistory, excluded } = resolveDeviceOptions(config, tempDevice);

        // Insert any extra options we've read in from configuration file for this device
        tempDevice.eveHistory = eveHistory;
        tempDevice.doorbellCooldown = parseDurationToSeconds(deviceOptions?.doorbellCooldown, { defaultValue: 60, min: 0, max: 300 });
        tempDevice.modernCamera =
          typeof deviceOptions?.modernCamera === 'boolean' ? deviceOptions.modernCamera : config.options.modernCamera === true;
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
          // The startup probe covers H.264. Modern output selects its own validated encoder at controller setup.
          hwaccel: (hardware ?? tempDevice.modernCamera) === true && config.options.ffmpeg.valid === true &&
            (tempDevice.modernCamera === true || config.options.ffmpeg.hwaccel === true),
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
