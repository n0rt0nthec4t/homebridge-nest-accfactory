// Configuration Processor
// Part of homebridge-nest-accfactory
//
// Normalises current account/device arrays and probes
// FFmpeg before device setup. FFmpeg capabilities determine streaming and HKSV
// availability; runtime options also configure debug logging and device defaults.
//
// processConfig() mutates runtime configuration only. Homebridge owns saving;
// obsolete formats are reported without converting or writing credential files.
// resolveDeviceOptions() reads matching device/home overrides and their common
// history/exclusion policy after identity is known; it performs no probes or mutations.
//
// Code version 2026.12.18
// Mark Hulskamp
'use strict';

// Define external library requirements
import chalk from 'chalk';

// Define our modules
import FFmpeg from './plugins/camera/ffmpeg.js';
import { processSoftwareVersion } from './utils.js';

// Define constants
import { ACCOUNT_TYPE, FFMPEG_VERSION } from './consts.js';

// Optional string overrides and their cross-device identity constraints.
const DEVICE_OVERRIDE_RULES = {
  heatLinkSerialNumber: {
    pattern: /^[a-z0-9]{1,128}$/i,
    normalise: (value) => value.toUpperCase(),
    differentFrom: 'serialNumber',
    uniqueOwner: 'serialNumber',
  },
  heatLinkSoftwareVersion: { pattern: /^\d{1,4}(?:[.-]\d{1,4}){0,7}$/, normalise: processSoftwareVersion },
};

function processConfig(config, log) {
  // Process account configuration(s)
  if (Array.isArray(config?.accounts) === false) {
    config.accounts = [];
  }

  // Keep obsolete blocks out of authentication without logging their contents.
  if (config.nest !== undefined || config.google !== undefined) {
    log?.warn?.('Top-level "nest" and "google" settings are no longer supported. Configure accounts in the Homebridge UI.');
  }

  // Accept older capitalised account types at configuration input, then use canonical values everywhere else.
  for (let account of config.accounts) {
    let type = typeof account?.type === 'string' ? account.type.trim().toLowerCase() : undefined;
    if (Object.values(ACCOUNT_TYPE).includes(type) === true && account.type !== type) {
      account.type = type;
    }
  }

  // Optional JSON containers may be null or malformed; apply defaults only to a usable options object.
  let options = (config.options =
    typeof config?.options === 'object' && config.options !== null && Array.isArray(config.options) === false ? config.options : {});

  options.eveHistory = config.options?.eveHistory !== false; // Default to true if not explicitly set to false
  options.exclude = config.options?.exclude === true; // Default to false if not explicitly set to true
  options.logMotionEvents = config.options?.logMotionEvents !== false; // Default to true if not explicitly set to false
  options.logThermostatEvents = config.options?.logThermostatEvents === true; // Routine thermostat events are opt-in

  // Verbose Logging. Independent of Homebridge debug mode.
  options.debug = config.options?.debug === true;
  if (options.debug === true) {
    // Force chalk to output colours for debug messages even if Homebridge debug mode is not enabled.
    // This improves readability of verbose logs in some terminals.
    chalk.level = 1;
  }

  // Override log.debug to output gray coloured messages when verbose logging is enabled.
  // When disabled, debug logging becomes a no-op.
  log.debug = options.debug === true ? (message, ...parameters) => log?.info?.(chalk.gray(message), ...parameters) : () => {};

  // Support dump for protobuf and HomeGraph API data.
  // When enabled, the plugin logs redacted API objects and streaming diagnostics to assist with troubleshooting.
  // This may produce a large amount of log output and should normally only be enabled temporarily.
  options.supportDump = config?.options?.supportDump === true;

  // Get configuration for max number of concurrent 'live view' streams.
  options.maxStreams =
    Number.isInteger(Number(config.options?.maxStreams)) === true &&
    Number(config.options.maxStreams) >= 1 &&
    Number(config.options.maxStreams) <= 4
      ? Number(config.options.maxStreams)
      : 2;

  // Resolve the configured FFmpeg executable, or use the platform search locations and PATH.
  options.ffmpeg = {
    binary: undefined,
    valid: false,
    debug: config.options?.ffmpegDebug === true, // Default to false if not explicitly set to true
    hwaccel: false,
  };

  let ffmpegPath = (config?.options?.ffmpegPath?.trim?.() ?? '') !== '' ? config.options.ffmpegPath.trim() : undefined;

  // Create FFmpeg probe
  let ffmpeg = new FFmpeg(ffmpegPath);

  if (typeof ffmpeg.version !== 'string') {
    log?.warn?.('ffmpeg binary "%s" not found or not executable, camera/doorbell streaming will be unavailable', ffmpeg.binary);
  } else {
    // Proceed with compatibility checks
    let requirements = FFmpeg.MINIMUM_REQUIREMENTS;
    options.ffmpeg.valid = ffmpeg.hasMinimumSupport(requirements);
    if (options.ffmpeg.valid === false) {
      log?.warn?.('ffmpeg binary "%s" does not meet the minimum support requirements', ffmpeg.binary);
      log?.warn?.('Stream video/recording from camera/doorbells will be unavailable');
      if (
        ffmpeg.version?.localeCompare(FFMPEG_VERSION, undefined, {
          numeric: true,
          sensitivity: 'case',
          caseFirst: 'upper',
        }) === -1
      ) {
        log?.warn?.('Minimum binary version is "%s", however the installed version is "%s"', FFMPEG_VERSION, ffmpeg.version);
      }

      // Use the validated requirements for diagnostics too, including protocol direction.
      for (let [names, label, supports, direction] of [
        [requirements.demuxers, 'demuxer', ffmpeg.supportsDemuxer],
        [requirements.inputProtocols, 'input protocol', ffmpeg.supportsProtocol, 'input'],
        [requirements.outputProtocols, 'output protocol', ffmpeg.supportsProtocol, 'output'],
        [requirements.decoders, 'decoder', ffmpeg.supportsDecoder],
        [requirements.encoders, 'encoder', ffmpeg.supportsEncoder],
      ]) {
        for (let name of names) {
          if (supports.call(ffmpeg, name, direction) === false) {
            log?.warn?.('Missing %s %s in ffmpeg', name, label);
          }
        }
      }
    }

    if (options.ffmpeg.valid === true) {
      // HEVC hardware validation is lazy. Avoid probing just to format a disabled debug message.
      if (options.debug === true) {
        log.debug(
          'FFmpeg: v%s "%s" (encoders: %s, %s)',
          ffmpeg.version,
          ffmpeg.binary,
          ffmpeg.getVideoEncoderOptions('h264', true).codec,
          ffmpeg.getVideoEncoderOptions('hevc', true)?.codec ?? 'HEVC unavailable',
        );
      }

      options.ffmpeg.binary = ffmpeg.binary;
      options.ffmpeg.version = ffmpeg.version;
      options.ffmpeg.hwaccel = ffmpeg.supportsHardwareEncoder('h264') === true;
    }
  }

  // Device overrides require explicit serialNumber entries in the current array
  // format. Do not convert keyed objects or rewrite the Homebridge configuration.
  if (Array.isArray(config.devices) === false) {
    if (config.devices !== undefined) {
      log?.warn?.('Device settings must use a "devices" array with serialNumber entries. Update overrides in the Homebridge UI.');
    }
    config.devices = [];
  }

  if (Array.isArray(config.devices) === true) {
    // Ignore device overrides without a non-empty serial number.
    config.devices = config.devices.filter((device) => typeof device?.serialNumber === 'string' && device.serialNumber.trim() !== '');

    // Validate declared overrides while preserving other device settings.
    for (let [key, rule] of Object.entries(DEVICE_OVERRIDE_RULES)) {
      let owners = new Map();
      for (let [index, device] of config.devices.entries()) {
        let value = typeof device[key] === 'string' ? device[key].trim() : device[key];
        if (typeof value !== 'string' || rule.pattern.test(value) !== true) {
          delete device[key];
          if (value !== undefined && value !== '') {
            log?.warn?.('Invalid %s in device override %s; ignoring this field', key, index + 1);
          }
          continue;
        }
        device[key] = rule.normalise === undefined ? value : rule.normalise(value);
        // Identity references ignore surrounding whitespace and letter case.
        if (rule.differentFrom !== undefined && device[key] === device[rule.differentFrom]?.trim?.().toUpperCase()) {
          log?.warn?.('%s matches %s in device override %s; ignoring this field', key, rule.differentFrom, index + 1);
          delete device[key];
        } else if (rule.uniqueOwner !== undefined) {
          let owner = device[rule.uniqueOwner]?.trim?.().toUpperCase();
          let previous = owners.get(device[key]);
          // A null owner keeps all conflicting assignments rejected, regardless of order.
          owners.set(device[key], previous === undefined || previous === owner ? owner : null);
        }
      }
      if (rule.uniqueOwner !== undefined) {
        for (let [index, device] of config.devices.entries()) {
          if (owners.get(device[key]) === null) {
            log?.warn?.('%s has conflicting %s owners in device override %s; ignoring this field', key, rule.uniqueOwner, index + 1);
            delete device[key];
          }
        }
      }
    }
  }

  // Per home configuration(s)
  if (Array.isArray(config?.homes) === false) {
    config.homes = [];
  }

  // Drop UI-generated placeholder home rows from runtime config.
  // A home override is usable only when it identifies a home by name.
  config.homes = config.homes.filter((home) => typeof home?.name === 'string' && home.name.trim() !== '');

  // Keep legacy first-match resolution. Warn once per affected list without
  // logging home names, serial numbers or other configuration values.
  for (let [entries, key, label] of [
    [config.devices, 'serialNumber', 'device serial numbers'],
    [config.homes, 'name', 'home names'],
  ]) {
    let identities = new Set(entries.map((entry) => entry[key].trim().toUpperCase()));
    if (identities.size < entries.length) {
      log?.warn?.('Duplicate %s in settings. Only the first override for each is used. Review overrides in the Homebridge UI.', label);
    }
  }

  return config;
}

// Resolve common mapper policy once; device-specific settings remain with each plugin.
function resolveDeviceOptions(config, deviceData) {
  // Match existing overrides using the same serial comparison as the settings UI.
  let serial = deviceData?.serialNumber?.trim?.().toUpperCase();
  let deviceOptions =
    serial === undefined || serial === ''
      ? undefined
      : config?.devices?.find((device) => device?.serialNumber?.trim?.().toUpperCase() === serial);
  // A missing device home ID must never match an unset ID from the other API.
  let homeId = deviceData?.nest_google_home_uuid;
  let homeOptions = undefined;
  if (typeof homeId === 'string' && homeId.trim() !== '') {
    homeId = homeId.toUpperCase();
    homeOptions = config?.homes?.find(
      (home) => home?.protobuf_home_uuid?.toUpperCase?.() === homeId || home?.homegraph_home_uuid?.toUpperCase?.() === homeId,
    );
  }

  // Explicit inclusion must override an excluded home or plugin default.
  // Non-boolean exclusions inherit, matching the existing mapper behavior.
  let excluded =
    [deviceOptions?.exclude, homeOptions?.exclude, config?.options?.exclude].find((value) => typeof value === 'boolean') === true;

  return {
    deviceOptions,
    homeOptions,
    eveHistory: deviceOptions?.eveHistory !== undefined ? deviceOptions.eveHistory === true : config?.options?.eveHistory === true,
    excluded,
  };
}

// Define exports
export { processConfig, resolveDeviceOptions };
