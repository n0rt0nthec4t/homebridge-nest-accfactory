// Shared Constants and Definitions
// Part of homebridge-nest-accfactory
//
// Defines shared account/device types, protobuf mappings, operational limits,
// minimum runtime/FFmpeg versions and fallback camera media. Values are created
// once at module load; custom HomeKit UUIDs use the permanent project namespace.
//
// Code version 2026.12.28
// Mark Hulskamp
'use strict';

// Define node.js modules
import path from 'node:path';
import url from 'node:url';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

// Define constants
export const MIN_NODE_VERSION = '22.20.0'; // Minimum required Node.js version

// Permanent project namespace: UUID v5 of 'homebridge-nest-accfactory' in the standard DNS namespace.
// Keep this value if the project is renamed; existing HomeKit identities must stay stable.
// Generate UUID v5 identities for the fixed type names and namespace below.
const uuidv5 = (name, namespace) => {
  let namespaceBytes = Buffer.from(namespace.replaceAll('-', ''), 'hex');
  let bytes = createHash('sha1').update(namespaceBytes).update(name, 'utf8').digest().subarray(0, 16);
  // RFC 9562: retain the hash bits except for the UUID version and variant.
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  let hex = bytes.toString('hex');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
};

const CUSTOM_UUID_NAMESPACE = 'FBDB87BD-3DCF-5B78-9699-80FA1610AEA1';

export const CUSTOM_CHARACTERISTIC_UUID = {
  // Permanent type names are separate from display names. Never rename or reuse them.
  // This catalogue records built-in types; independent addons use their own namespace.
  REPLACE_BY_DATE: uuidv5('characteristic.replace-by-date', CUSTOM_UUID_NAMESPACE).toUpperCase(),
  ECO_MODE: uuidv5('characteristic.eco-mode', CUSTOM_UUID_NAMESPACE).toUpperCase(),
  ACTIVE_TEMPERATURE_SENSOR: uuidv5('characteristic.active-temperature-sensor', CUSTOM_UUID_NAMESPACE).toUpperCase(),
};

export const TIMERS = {
  CAMERA_EVENTS: { name: 'camera_events', interval: 2000 }, // Camera events polling interval (ms)
  WEATHER: { name: 'weather', interval: 300000 }, // Weather location data refresh interval (ms)
  TALKBACK_AUDIO: { name: 'talkback-audio', interval: 1000 }, // Audio talkback timeout (ms)
  DOORBELL_COOLDOWN: { name: 'doorbell-cooldown', interval: 60000 }, // Cooldown timer for doorbell events (ms)
  MOTION_COOLDOWN: { name: 'motion-cooldown', interval: 60000 }, // Cooldown timer for motion events (ms)
};

export const NEST_USER_AGENT = 'Nest/5.87.0 (iOScom.nestlabs.jasper.release) os=26.4'; // User Agent string

export const __dirname = path.dirname(url.fileURLToPath(import.meta.url)); // Make a defined for JS __dirname

export const DATA_SOURCE = {
  PROTOBUF: 'Protobuf', // Device data from the protobuf Observe API
  HOMEGRAPH: 'HomeGraph', // Device data from HomeGraph
};

export const RESOURCE_KIND = {
  DEVICE: 'DEVICE',
  STRUCTURE: 'STRUCTURE',
};

export const DAYS_OF_WEEK_FULL = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];

export const DAYS_OF_WEEK_SHORT = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];

export const PROTOBUF_RESOURCES = {
  THERMOSTAT: [
    'nest.resource.NestAmber2DisplayResource',
    'nest.resource.NestLearningThermostat3Resource',
    'nest.resource.NestLearningThermostat3v2Resource',
    'nest.resource.NestAgateDisplayResource',
    'nest.resource.NestOnyxResource',
    'google.resource.GoogleZirconium1Resource',
    'google.resource.GoogleBismuth1Resource',
  ],
  HEATLINK: ['nest.resource.NestAgateHeatlinkResource'],
  KRYPTONITE: ['nest.resource.NestKryptoniteResource'],
  LOCK: ['yale.resource.LinusLockResource'],
  PROTECT: [
    'nest.resource.NestProtect1LinePoweredResource',
    'nest.resource.NestProtect1BatteryPoweredResource',
    'nest.resource.NestProtect2LinePoweredResource',
    'nest.resource.NestProtect2BatteryPoweredResource',
    'nest.resource.NestProtect2Resource',
  ],
  CAMERA: [
    'google.resource.SpencerResource',
    'google.resource.UsticaResource',
    'google.resource.LinosaResource',
    'google.resource.RhodesResource',
    'nest.resource.NestCamIndoorResource',
    'nest.resource.NestCamIQResource',
    'nest.resource.NestCamIQOutdoorResource',
    'nest.resource.NestCamOutdoorResource',
    'google.resource.GoogleNewmanResource',
  ],
  DOORBELL: ['nest.resource.NestHelloResource', 'google.resource.GreenQuartzResource', 'google.resource.VenusResource'],
  FLOODLIGHT: ['google.resource.NeonQuartzResource', 'google.resource.AzizResource'],
  CONNECT: ['nest.resource.NestConnectResource'],
  DETECT: ['nest.resource.NestDetectResource'],
  GUARD: ['nest.resource.NestGuardResource'],
};

export const DEVICE_TYPE = {
  THERMOSTAT: 'Thermostat',
  TEMPSENSOR: 'TemperatureSensor',
  PROTECT: 'Protect',
  CAMERA: 'Camera',
  DOORBELL: 'Doorbell',
  FLOODLIGHT: 'FloodlightCamera',
  WEATHER: 'Weather',
  HEATLINK: 'Heatlink',
  LOCK: 'Lock',
  ALARM: 'Alarm',
  HOMEAWAY: 'HomeAway',
};

// Heat Links use the generic cloud SENSOR type; identify the hardware model, not its user label.
export const GOOGLE_HOME_HEATLINK_MODEL = /heat[ _-]?link/i;

export const DEVICE_CATEGORY_MAP = {
  [DEVICE_TYPE.LOCK]: 6,
  [DEVICE_TYPE.HEATLINK]: 8,
  [DEVICE_TYPE.THERMOSTAT]: 9,
  [DEVICE_TYPE.TEMPSENSOR]: 10,
  [DEVICE_TYPE.PROTECT]: 10,
  [DEVICE_TYPE.WEATHER]: 10,
  [DEVICE_TYPE.HOMEAWAY]: 10,
  [DEVICE_TYPE.ALARM]: 11,
  [DEVICE_TYPE.CAMERA]: 17,
  [DEVICE_TYPE.FLOODLIGHT]: 17,
  [DEVICE_TYPE.DOORBELL]: 18,
};

export const CAMERA_PREBUFFER_LENGTH = 4000; // milliseconds
export const FFMPEG_VERSION = '8.0';

export const ACCOUNT_TYPE = {
  NEST: 'nest',
  GOOGLE: 'google',
  GOOGLE_HOME: 'googlehome',
};

export const LOW_BATTERY_LEVEL = 10; // Low battery level percentage

export const THERMOSTAT_MIN_TEMPERATURE = 9; // Minimum temperature for Nest Thermostat

export const THERMOSTAT_MAX_TEMPERATURE = 32; // Maximum temperature for Nest Thermostat

export const HOTWATER_MIN_TEMPERATURE = 30; // Minimum temperature for hotwater heating

export const HOTWATER_MAX_TEMPERATURE = 70; // Maximum temperature for hotwater heating

export const HOTWATER_BOOST_TIMES = [
  1800, // 30m
  3600, // 1h
  7200, // 2h
];

export const FAN_DURATION_TIMES = [
  900, // 15m
  1800, // 30m
  2700, // 45m
  3600, // 1h
  7200, // 2h
  14400, // 4h
  28800, // 8h
  43200, // 12h
  86400, // 1d
  259200, // 3d
  432000, // 5d
  604800, // 1w
];

export const RESOURCE_PATH = './res';
export const RESOURCE_IMAGES = {
  CAMERA_OFFLINE: 'Nest_camera_offline.jpg',
  CAMERA_OFF: 'Nest_camera_off.jpg',
  CAMERA_TRANSFER: 'Nest_camera_transfer.jpg',
};

export const RESOURCE_FRAMES = {
  CAMERA_OFFLINE: 'Nest_camera_offline.h264',
  CAMERA_OFF: 'Nest_camera_off.h264',
};

export const LOG_LEVELS = {
  INFO: 'info',
  SUCCESS: 'success',
  WARN: 'warn',
  ERROR: 'error',
  DEBUG: 'debug',
};

export const REDACTED = '**REDACTED**'; // Common marker for private values omitted from diagnostics

export const NESTLABS_MAC_PREFIX = '18B430';

export const MIN_ELEVATION = 0;

export const MAX_ELEVATION = 8848;

// Shared Foyer service routing for camera ID lookup and WebRTC signalling.
// Foyer preference and trait visibility depends on the client release context.
// Keep the Google Home release version and build number paired.
export const GOOGLE_HOME_APP_VERSION = '4.41.28.1';
export const GOOGLE_HOME_APP_VERSION_CODE = '30596140';
export const GOOGLE_HOME_CLIENT_ENVIRONMENT = {
  platform: 1,
  androidClientInfo: { appReleaseVersion: GOOGLE_HOME_APP_VERSION },
};
export const GOOGLE_HOME_FOYER_PREFIX = 'google.internal.home.foyer.v1.';
export const GOOGLE_HOME_FOYER_ENDPOINTS = {
  PRODUCTION: 'https://googlehomefoyer-pa.googleapis.com',
  FIELD_TEST: 'https://preprod-googlehomefoyer-pa.sandbox.googleapis.com',
};

// Preference pages currently requested through Foyer UsersService.GetUserPreferences.
export const GOOGLE_HOME_PREFERENCE_PAGE = {
  DEVICE_INFORMATION: 25,
  THERMOSTAT_SETTINGS: 18,
  THERMOSTAT_HOT_WATER_SETTINGS: 247,
  TEMPERATURE_SENSOR_SETTINGS: 172,
  LOCK_DEVICE_INFORMATION: 11,
  LOCK_DEVICE_SETTINGS: 178,
  PROTECT_SETTINGS: 198,
  CAMERA_AUDIO_SETTINGS: 49,
  CAMERA_VIDEO_SETTINGS: 50,
};

// Item references inside preference pages; these are not page codes.
export const GOOGLE_HOME_PREFERENCE_ITEM = {
  THERMOSTAT_TEMPERATURE_UNIT_C: 275,
  THERMOSTAT_TEMPERATURE_UNIT_F: 276,
  TECHNICAL_INFORMATION: 238,
  TECHNICAL_INFORMATION_ALTERNATE: 1360,
  FLOODLIGHT_SETTINGS: 1118,
  THERMOSTAT_HUMIDITY_SETTINGS: 441,
  THERMOSTAT_HOT_WATER_TEMP_SEEK_BAR: 2358,
  THERMOSTAT_HOT_WATER_TEMP_SEEK_BAR_MARKER: 2359,
  LOCK_AUTO_LOCK_TIME: 1946,
  LOCK_AUTO_LOCK_OFF: 1947,
  LOCK_AUTO_LOCK_30_SECONDS: 1951,
  LOCK_AUTO_LOCK_2_MINUTES: 1952,
  LOCK_AUTO_LOCK_5_MINUTES: 1953,
  LOCK_AUTO_LOCK_10_MINUTES: 1954,
  PROTECT_NIGHTLY_PROMISE: 2101,
  CAMERA_AUDIO_OUTPUT_VOLUME: 915,
  CAMERA_MEDIA_QUALITY_PREMIUM: 800,
  CAMERA_MEDIA_QUALITY_OPTIMISED: 801,
  CAMERA_MEDIA_QUALITY_LOW: 1850,
  CAMERA_NIGHT_VISION_AUTO: 517,
  CAMERA_NIGHT_VISION_ON: 518,
  CAMERA_NIGHT_VISION_OFF: 519,
  CAMERA_STATUS_LED_AUTO: 843,
  CAMERA_STATUS_LED_LOW: 844,
  CAMERA_STATUS_LED_HIGH: 845,
  SLIDER_MINIMUM: 983,
  SLIDER_MAXIMUM: 984,
};

// Google Home browser requests use a Safari profile; Nest native requests retain NEST_USER_AGENT.
export const GOOGLE_HOME_REFERER = 'https://home.google.com';
export const GOOGLE_HOME_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15';
