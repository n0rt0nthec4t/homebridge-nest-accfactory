// Generated from src/consts.js by scripts/build.js. Do not edit directly.
const ACCOUNT_TYPE = {
  NEST: 'nest',
  GOOGLE: 'google',
  GOOGLE_HOME: 'googlehome',
};

const DEVICE_TYPE = {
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

const FAN_DURATION_TIMES = [900, 1800, 2700, 3600, 7200, 14400, 28800, 43200, 86400, 259200, 432000, 604800];

const HOTWATER_BOOST_TIMES = [1800, 3600, 7200];
const HOTWATER_MIN_TEMPERATURE = 30;
const HOTWATER_MAX_TEMPERATURE = 70;

export {
  ACCOUNT_TYPE,
  DEVICE_TYPE,
  FAN_DURATION_TIMES,
  HOTWATER_BOOST_TIMES,
  HOTWATER_MIN_TEMPERATURE,
  HOTWATER_MAX_TEMPERATURE,
};
