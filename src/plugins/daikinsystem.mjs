// External Module: Daikin HVAC Controller
// Part of homebridge-nest-accfactory
//
// The factory returns one async thermostat update callback per unit.
// Compare Nest activity with live Daikin settings before sending a command.
// The optional modes filter limits which commands the unit may receive.
//
// Usage:
// - default(logger, [url])
// - default(logger, [url, deviceDescription])
// - default(logger, [url, deviceDescription, 'modes=cool,fan,off'])
//
// Code version 2026.12.15
// Mark Hulskamp
'use strict';

// Define node.js modules
import { URL, URLSearchParams } from 'node:url';

// Define our modules
import { fetchWrapper } from '../fetchWrapper.js';

// Define constants
const POWER = {
  ON: 1,
  OFF: 0,
};

const MODE = {
  DEHUMIDIFIER: 2,
  COOL: 3,
  HEAT: 4,
  FAN: 6,
};

const FAN_RATE = {
  AUTO: 'A',
  QUIET: 'B',
  LEVEL1: '3',
  LEVEL2: '4',
  LEVEL3: '5',
  LEVEL4: '6',
  LEVEL5: '7',
};

const FAN_DIRECTION = {
  SWING: 3,
};

const LOG_LEVELS = {
  INFO: 'info',
  SUCCESS: 'success',
  WARN: 'warn',
  ERROR: 'error',
  DEBUG: 'debug',
};

export default (logger, options) => {
  // ESM caches the module. Keep the destination and options local to each thermostat.
  let systemURL = undefined;
  let log = undefined;
  let logPrefix = '[External]';

  async function readSettings() {
    try {
      let response = await fetchWrapper(fetchWrapper.GET, systemURL + '/aircon/get_control_info', {
        timeout: 4000,
        retry: 2,
        maxResponseBytes: 16384,
        redirect: 'error',
      });
      let data = await response.text();
      let { ret, pow, mode, stemp, shum, f_rate, f_dir } = Object.fromEntries(data.split(',').map((field) => field.trim().split('=')));
      if (
        ret !== 'OK' ||
        (pow !== '0' && pow !== '1') ||
        /^[0-467]$/.test(mode) === false ||
        /^(?:\d{1,2}(?:\.\d+)?|M|--)$/.test(stemp) === false ||
        /^(?:\d{1,3}|--)$/.test(shum) === false ||
        Object.values(FAN_RATE).includes(f_rate) === false ||
        /^[0-3]$/.test(f_dir) === false
      ) {
        throw new Error('Invalid Daikin control settings');
      }
      return { pow, mode, stemp, shum, f_rate, f_dir };
    } catch {
      log?.error?.('%s Could not read Daikin settings from "%s"', logPrefix, systemURL);
      return undefined;
    }
  }

  async function sendCommand(control) {
    try {
      let url = systemURL + '/aircon/set_control_info?' + new URLSearchParams(control).toString();
      let response = await fetchWrapper(fetchWrapper.GET, url, { timeout: 4000, maxResponseBytes: 16384, redirect: 'error' });
      let data = await response.text();
      if (data.split(',').some((field) => field.trim() === 'ret=OK') === false) {
        throw new Error('Daikin A/C system command was rejected');
      }
      log?.debug?.('%s Daikin command accepted on "%s": power=%s, mode=%s', logPrefix, systemURL, control.pow, control.mode);
    } catch {
      log?.error?.('%s Failed to send Daikin command to "%s"', logPrefix, systemURL);
    }
  }

  // Validate the passed in logging object
  if (Object.values(LOG_LEVELS).every((fn) => typeof logger?.[fn] === 'function') === true) {
    log = logger;
  }

  // Set log prefix from device name if provided
  // options[1] is passed in from the thermostat as the device description
  if (typeof options[1] === 'string' && options[1] !== '') {
    logPrefix = '[' + options[1] + ']';
  }

  // Validate and normalise the system URL passed in as the first argument
  if (typeof options[0] === 'string' && options[0] !== '') {
    try {
      let url = new URL(options[0]);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        systemURL = url.origin;
      }
    } catch {
      // Invalid URL
    }
  }

  let filter = options.find((value) => typeof value === 'string' && value.toLowerCase().startsWith('modes=') === true);
  let allowedModes = filter
    ?.slice(6)
    .toLowerCase()
    .split(',')
    .map((mode) => mode.trim());

  return async (state) => {
    if (systemURL === undefined || ['heating', 'cooling', 'off'].includes(state.hvac_state) === false) {
      return;
    }

    // The unit runs one mode at a time. Temperature demand takes priority over drying and fan-only operation.
    let action = 'off';
    let settings = undefined;
    if (state.hvac_state === 'cooling' || state.hvac_state === 'heating') {
      if (Number.isFinite(state.target_temperature) === false) {
        return;
      }
      action = state.hvac_state === 'cooling' ? 'cool' : 'heat';
      settings = { mode: action === 'cool' ? MODE.COOL : MODE.HEAT, stemp: state.target_temperature, shum: 0 };
    } else if (state.dehumidifier_state === true) {
      action = 'dehumidifier';
      settings = { mode: MODE.DEHUMIDIFIER, stemp: 'M', shum: 0 };
    } else if (state.fan_state === true) {
      action = 'fan';
      settings = { mode: MODE.FAN, stemp: '--', shum: '--' };
    } else if (state.fan_state !== false || state.dehumidifier_state !== false || state.humidifier_state !== false) {
      // Incomplete activity or an unsupported humidifier demand is not confirmed idle.
      return;
    }

    if (allowedModes?.includes(action) === false) {
      return;
    }

    let current = await readSettings();
    if (current === undefined) {
      return;
    }

    if (action === 'off') {
      if (current.pow === '1') {
        await sendCommand({ ...current, pow: POWER.OFF });
      }
      return;
    }

    // Fan and swing choices made at the unit do not change a heating or cooling request.
    if (current.pow === '1' && Number(current.mode) === settings.mode) {
      if (action === 'fan' && current.f_rate === FAN_RATE.AUTO) {
        return;
      }
      if (action === 'dehumidifier' && Number(current.shum) === settings.shum) {
        return;
      }
      if (Number(current.stemp) === settings.stemp) {
        return;
      }
    }

    await sendCommand({ pow: POWER.ON, f_rate: FAN_RATE.AUTO, f_dir: FAN_DIRECTION.SWING, ...settings });
  };
};
