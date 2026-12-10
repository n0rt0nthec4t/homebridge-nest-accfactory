// Nest Weather Station - HomeKit integration
// Part of homebridge-nest-accfactory
//
// Virtual weather accessory for a discovered home with a usable temperature
// reading. Exposes available environmental readings, configured elevation and
// Eve history; refreshes weather through the selected source client.
//
// WEATHER_FIELD_MAP owns source-specific weather translation and synthetic serial
// identity. Optional services and characteristics follow available data. Protobuf
// forecasts come from Nest REST; HomeGraph supplies its reported weather fields.
//
// Mark Hulskamp
'use strict';

// Define our modules
import HomeKitDevice from '../HomeKitDevice.js';
import { adjustTemperature, crc24 } from '../utils.js';
import { buildMappedObject, createMappingContext } from '../translator.js';
import { buildDeviceIdentity } from '../devices.js';

// Define constants
import { DATA_SOURCE, DEVICE_TYPE, MAX_ELEVATION, MIN_ELEVATION, NESTLABS_MAC_PREFIX, TIMERS } from '../consts.js';

export default class NestWeather extends HomeKitDevice {
  static TYPE = DEVICE_TYPE.WEATHER;
  static VERSION = '2026.12.10'; // Code version
  static PERSISTENCE_NAMESPACE = 'NestVirtualHome';

  constructor(accessory, api, deviceData) {
    super(accessory, api, deviceData, ['homeGraphId', 'serialNumber', 'type']);
  }

  batteryService = undefined;
  airPressureService = undefined;
  temperatureService = undefined;
  humidityService = undefined;

  // Class functions
  onAdd() {
    // Setup temperature service if not already present on the accessory
    this.temperatureService = this.addService(this.hap.Service.TemperatureSensor, '', 1, { primary: true });

    // Reconcile cached humidity support with the available reading at setup.
    if (Number.isFinite(this.deviceData.current_humidity) === true) {
      this.humidityService = this.addService(this.hap.Service.HumiditySensor, '', 1);
    } else {
      this.removeService(this.hap.Service.HumiditySensor, 1);
      this.humidityService = undefined;
    }

    // Setup battery service if not already present on the accessory (required for EveHome support)
    this.batteryService = this.addService(this.hap.Service.Battery, '', 1, { hidden: true });

    // Eve weather history and configured elevation are linked through this service.
    if (this.hap.Service?.EveAirPressureSensor !== undefined) {
      this.airPressureService = this.addService(this.hap.Service.EveAirPressureSensor, '', 1, { history: {} });
    }

    // Reconcile optional characteristics at setup, including cached accessories.
    // Keep zero wind speed and epoch timestamps; blank or invalid readings do not
    // establish a supported characteristic.
    for (let [name, field, numeric] of [
      ['ForecastDay', 'forecast', false],
      ['ObservationStation', 'station', false],
      ['Condition', 'condition', false],
      ['WindDirection', 'wind_direction', false],
      ['WindSpeed', 'wind_speed', true],
      ['SunriseTime', 'sunrise', true],
      ['SunsetTime', 'sunset', true],
    ]) {
      let characteristic = this.hap.Characteristic?.[name];
      let value = this.deviceData[field];
      if (characteristic !== undefined) {
        (numeric === true ? Number.isFinite(value) === true : typeof value === 'string' && value.trim() !== '')
          ? this.addCharacteristic(this.temperatureService, characteristic)
          : this.removeCharacteristic(this.temperatureService, characteristic);
      }
    }

    // Extra setup details for output
    this.deviceData?.elevation !== undefined && this.postSetupDetail('Elevation of ' + this.deviceData.elevation + 'm');

    // Setup repeat polling for weather data updates
    this.addTimer(TIMERS.WEATHER.name, { interval: TIMERS.WEATHER.interval });
  }

  onRemove() {
    this.removeService(this.temperatureService);
    this.removeService(this.humidityService);
    this.removeService(this.batteryService);
    this.removeService(this.airPressureService);
    this.temperatureService = undefined;
    this.humidityService = undefined;
    this.batteryService = undefined;
    this.airPressureService = undefined;
  }

  onUpdate(deviceData) {
    if (
      typeof deviceData !== 'object' ||
      deviceData?.constructor !== Object ||
      this.temperatureService === undefined ||
      this.batteryService === undefined
    ) {
      return;
    }

    this.temperatureService.updateCharacteristic(this.hap.Characteristic.CurrentTemperature, deviceData.current_temperature);

    this.batteryService.updateCharacteristic(this.hap.Characteristic.BatteryLevel, 100);
    this.batteryService.updateCharacteristic(
      this.hap.Characteristic.StatusLowBattery,
      this.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL,
    );
    this.batteryService.updateCharacteristic(this.hap.Characteristic.ChargingState, this.hap.Characteristic.ChargingState.NOT_CHARGEABLE);

    if (this.humidityService !== undefined && Number.isFinite(deviceData.current_humidity) === true) {
      this.humidityService.updateCharacteristic(this.hap.Characteristic.CurrentRelativeHumidity, deviceData.current_humidity);
    }

    if (this.airPressureService !== undefined) {
      // this.airPressureService.updateCharacteristic(this.hap.Characteristic.EveAirPressure, 0);   // Where from??
      this.airPressureService.updateCharacteristic(this.hap.Characteristic.EveElevation, deviceData.elevation);
    }

    // Update custom characteristics if present on the accessory
    if (
      this.hap.Characteristic?.ForecastDay !== undefined &&
      this.temperatureService.testCharacteristic(this.hap.Characteristic.ForecastDay) === true &&
      deviceData?.forecast !== undefined
    ) {
      this.temperatureService.updateCharacteristic(this.hap.Characteristic.ForecastDay, deviceData.forecast);
    }
    if (
      this.hap.Characteristic?.ObservationStation !== undefined &&
      this.temperatureService.testCharacteristic(this.hap.Characteristic.ObservationStation) === true &&
      deviceData?.station !== undefined
    ) {
      this.temperatureService.updateCharacteristic(this.hap.Characteristic.ObservationStation, deviceData.station);
    }
    if (
      this.hap.Characteristic?.Condition !== undefined &&
      this.temperatureService.testCharacteristic(this.hap.Characteristic.Condition) === true &&
      deviceData?.condition !== undefined
    ) {
      this.temperatureService.updateCharacteristic(this.hap.Characteristic.Condition, deviceData.condition);
    }
    if (
      this.hap.Characteristic?.WindDirection !== undefined &&
      this.temperatureService.testCharacteristic(this.hap.Characteristic.WindDirection) === true &&
      deviceData?.wind_direction !== undefined
    ) {
      this.temperatureService.updateCharacteristic(this.hap.Characteristic.WindDirection, deviceData.wind_direction);
    }
    if (
      this.hap.Characteristic?.WindSpeed !== undefined &&
      this.temperatureService.testCharacteristic(this.hap.Characteristic.WindSpeed) === true &&
      deviceData?.wind_speed !== undefined
    ) {
      this.temperatureService.updateCharacteristic(this.hap.Characteristic.WindSpeed, deviceData.wind_speed);
    }
    if (
      this.hap.Characteristic?.SunriseTime !== undefined &&
      this.temperatureService.testCharacteristic(this.hap.Characteristic.SunriseTime) === true &&
      deviceData?.sunrise !== undefined
    ) {
      this.temperatureService.updateCharacteristic(
        this.hap.Characteristic.SunriseTime,
        new Date(deviceData.sunrise * 1000).toLocaleTimeString(undefined, { timeZone: deviceData.timezone ?? undefined }),
      );
    }
    if (
      this.hap.Characteristic?.SunsetTime !== undefined &&
      this.temperatureService.testCharacteristic(this.hap.Characteristic.SunsetTime) === true &&
      deviceData?.sunset !== undefined
    ) {
      this.temperatureService.updateCharacteristic(
        this.hap.Characteristic.SunsetTime,
        new Date(deviceData.sunset * 1000).toLocaleTimeString(undefined, { timeZone: deviceData.timezone ?? undefined }),
      );
    }

    // If we have the history service running, record temperature and humidity every 5mins
    this.history(
      this.airPressureService,
      { temperature: deviceData.current_temperature, humidity: deviceData.current_humidity, pressure: 0 },
      { timegap: 300, force: true },
    );
  }

  async onTimer(message) {
    if (typeof message !== 'object' || message?.timer !== TIMERS.WEATHER.name) {
      return;
    }

    let response = await this.get({ uuid: this.deviceData.nest_google_device_uuid, location_weather: true });
    if (typeof response?.location_weather === 'object' && Object.keys(response.location_weather).length > 0) {
      // Missing fields read as undefined and are filtered before UPDATE, so
      // HomeGraph updates temperature/condition while protobuf can supply all fields.
      this.update(
        Object.fromEntries(
          Object.entries({
            current_temperature: response.location_weather.current_temperature,
            current_humidity: response.location_weather.current_humidity,
            condition: response.location_weather.condition,
            wind_direction: response.location_weather.wind_direction,
            wind_speed: response.location_weather.wind_speed,
            sunrise: response.location_weather.sunrise,
            sunset: response.location_weather.sunset,
            station: response.location_weather.station,
            forecast: response.location_weather.forecast,
          }).filter(([, value]) => value !== undefined),
        ),
      );
    }
  }
}

// Weather field translation map
// Maps raw source data -> normalised weather device fields
// - fields: top-level raw fields this mapping depends on (for delta updates)
// - translate: converts raw -> candidate value
// - merge: combines source values into the final normalised value
const WEATHER_FIELD_MAP = {
  // Identity fields
  serialNumber: {
    required: true,
    google: {
      // Always resolve identity, including deltas that only change operating state.
      fields: [],
      translate: ({ raw }) =>
        typeof raw?.value?.structure_info?.hgId?.value === 'string' && raw.value.structure_info.hgId.value.trim() !== ''
          ? NESTLABS_MAC_PREFIX +
            crc24(DEVICE_TYPE.WEATHER.toUpperCase() + ':' + raw.value.structure_info.hgId.value.trim().toUpperCase()).toUpperCase()
          : undefined,
    },
    googlehome: {
      fields: ['home'],
      translate: ({ raw }) =>
        typeof raw.value.home?.uuid === 'string' && raw.value.home.uuid.trim() !== ''
          ? NESTLABS_MAC_PREFIX + crc24(DEVICE_TYPE.WEATHER.toUpperCase() + ':' + raw.value.home.uuid.trim().toUpperCase()).toUpperCase()
          : undefined,
    },
  },

  homeGraphId: {
    google: { fields: [], translate: ({ raw }) => raw.value?.structure_info?.hgId?.value?.trim?.().toUpperCase() },
    googlehome: { fields: ['home'], translate: ({ raw }) => raw.value?.home?.uuid?.trim?.().toUpperCase() },
  },

  nest_google_device_uuid: {
    required: true,
    google: {
      fields: [],
      translate: ({ objectKey }) => objectKey,
    },
    googlehome: { fields: [], translate: ({ objectKey }) => objectKey },
  },

  nest_google_home_uuid: {
    required: true,
    google: {
      fields: [],
      translate: ({ objectKey }) => objectKey,
    },
    googlehome: { fields: [], translate: ({ objectKey }) => objectKey },
  },

  // Naming / descriptive fields
  model: { google: {}, googlehome: {}, defaultValue: 'Weather' },
  // Virtual accessories use the plugin version rather than physical device firmware.
  softwareVersion: { google: {}, googlehome: {}, defaultValue: NestWeather.VERSION },
  description: {
    required: true,
    merge: ({ values }) =>
      HomeKitDevice.makeValidHKName(
        [values?.googlehome, values?.google].find((value) => typeof value === 'string' && value.trim() !== '')?.trim() ??
          'unknown description',
      ),
    google: {
      fields: ['structure_location', 'structure_info'],
      translate: ({ raw }) =>
        String(raw?.value?.structure_location?.city?.value ?? '').trim() !== '' &&
        String(raw?.value?.structure_location?.state?.value ?? '').trim() !== ''
          ? String(raw.value.structure_location.city.value).trim() + ' - ' + String(raw.value.structure_location.state.value).trim()
          : String(raw?.value?.structure_info?.name ?? '').trim() !== ''
            ? String(raw.value.structure_info.name).trim()
            : undefined,
    },
    googlehome: {
      fields: ['home'],
      translate: ({ raw }) => {
        // Match Home/Away and protobuf naming; incomplete addresses retain the home name.
        let address = raw.value.home?.address?.addressComponents;
        return typeof address?.city === 'string' &&
          address.city.trim() !== '' &&
          typeof address?.state === 'string' &&
          address.state.trim() !== ''
          ? address.city.trim() + ' - ' + address.state.trim()
          : raw.value.home?.name;
      },
    },
  },

  // Core required weather fields
  current_temperature: {
    required: true,
    google: {
      fields: ['weather'],
      translate: ({ raw }) =>
        Number.isFinite(Number(raw?.value?.weather?.current_temperature)) === true
          ? adjustTemperature(Number(raw.value.weather.current_temperature), 'C', 'C', true)
          : undefined,
    },
    googlehome: {
      fields: ['home'],
      translate: ({ raw }) =>
        Number.isFinite(raw.value.home?.weather?.current_temperature) === true
          ? adjustTemperature(raw.value.home.weather.current_temperature, 'C', 'C', true)
          : undefined,
    },
  },

  current_humidity: {
    google: {
      fields: ['weather'],
      translate: ({ raw }) =>
        Number.isFinite(Number(raw?.value?.weather?.current_humidity)) === true ? Number(raw.value.weather.current_humidity) : undefined,
    },
  },

  // Optional weather detail fields
  timezone: {
    // Null explicitly clears a previously reported zone so updates can return to the host timezone.
    merge: ({ values }) => values.googlehome ?? values.google ?? null,
    google: {
      fields: [],
      translate: ({ raw }) => {
        // Observe labels can vary; identify TimezoneTrait by its schema field on this home only.
        let zones = new Set(
          Object.values(raw?.value ?? {}).flatMap((trait) => {
            let zone = trait?.timezoneName?.value ?? trait?.timezoneName;
            if (typeof zone !== 'string' || zone.trim() === '' || /^[+-]/.test(zone.trim()) === true) {
              return [];
            }
            try {
              return [new Intl.DateTimeFormat(undefined, { timeZone: zone.trim() }).resolvedOptions().timeZone];
            } catch {
              // Ignore invalid upstream names without blocking other valid timezone traits.
              return [];
            }
          }),
        );
        return zones.size === 1 ? zones.values().next().value : undefined;
      },
    },
    googlehome: { fields: ['home'], translate: ({ raw }) => raw.value.home?.address?.timezone },
  },

  condition: {
    google: {
      fields: ['weather'],
      translate: ({ raw }) => ((raw?.value?.weather?.condition?.trim() ?? '') !== '' ? raw.value.weather.condition.trim() : undefined),
    },
    googlehome: { fields: ['home'], translate: ({ raw }) => raw.value.home?.weather?.condition },
  },

  wind_direction: {
    google: {
      fields: ['weather'],
      translate: ({ raw }) =>
        (raw?.value?.weather?.wind_direction?.trim() ?? '') !== '' ? raw.value.weather.wind_direction.trim() : undefined,
    },
  },

  wind_speed: {
    google: {
      fields: ['weather'],
      translate: ({ raw }) =>
        Number.isFinite(Number(raw?.value?.weather?.wind_speed)) === true ? Number(raw.value.weather.wind_speed) : undefined,
    },
  },

  sunrise: {
    google: {
      fields: ['weather'],
      translate: ({ raw }) =>
        Number.isFinite(Number(raw?.value?.weather?.sunrise)) === true ? Number(raw.value.weather.sunrise) : undefined,
    },
  },

  sunset: {
    google: {
      fields: ['weather'],
      translate: ({ raw }) =>
        Number.isFinite(Number(raw?.value?.weather?.sunset)) === true ? Number(raw.value.weather.sunset) : undefined,
    },
  },

  station: {
    google: {
      fields: ['weather'],
      translate: ({ raw }) => ((raw?.value?.weather?.station?.trim() ?? '') !== '' ? raw.value.weather.station.trim() : undefined),
    },
  },

  forecast: {
    google: {
      fields: ['weather'],
      translate: ({ raw }) => ((raw?.value?.weather?.forecast?.trim() ?? '') !== '' ? raw.value.weather.forecast.trim() : undefined),
    },
  },
};

// Function to process our RAW source data for this device type
// eslint-disable-next-line no-unused-vars
export function processRawData(log, rawData, config, deviceType = undefined, changedData = undefined, identityContext = undefined) {
  if (
    rawData === null ||
    typeof rawData !== 'object' ||
    rawData?.constructor !== Object ||
    typeof config !== 'object' ||
    config?.constructor !== Object
  ) {
    return;
  }

  // Only store partial data if nothing has already been stored for this serial in this pass.
  // A later full payload will replace an earlier partial payload.
  let devices = {};

  Object.entries(rawData).forEach(([object_key, value]) => {
    try {
      if (changedData instanceof Map) {
        let fields = changedData.get(object_key)?.fields;
        if (
          fields instanceof Set !== true ||
          (['structure_info', 'structure_location', 'weather', 'time_zone', 'home'].some((field) => fields.has(field)) === false &&
            [...fields].some((field) => value?.value?.[field]?.timezoneName !== undefined) === false)
        ) {
          return;
        }
      }

      let identity = identifyDevice(rawData, object_key);
      if (identity === undefined) {
        return;
      }

      // Map the cached structure so identity, location and weather can arrive in separate Observe messages.
      let mappedResult = buildMappedObject(
        WEATHER_FIELD_MAP,
        createMappingContext(rawData, object_key, {
          [value.source === DATA_SOURCE.HOMEGRAPH ? 'googlehome' : 'google']: value,
        }),
        new Set(Object.keys(value?.value ?? {})),
      );

      let serialNumber = identity.serialNumber;
      if (Array.isArray(identityContext?.cachedAccessories) === true) {
        // Bind an RTS-era cache once; afterwards the saved Google Home ID works
        // with either API. HomeKitDevice persists these fields without changing UUIDs.
        let canonicalUUID = HomeKitDevice.generateUUID(HomeKitDevice.PLUGIN_NAME, identityContext.api, serialNumber);
        let legacyId = Object.values(rawData).find(
          (raw) =>
            raw?.source === DATA_SOURCE.PROTOBUF &&
            raw.value?.structure_info?.hgId?.value?.trim?.().toUpperCase() === mappedResult.data.homeGraphId,
        )?.value?.structure_info?.rtsStructureId;
        let legacySerial =
          typeof legacyId === 'string' && legacyId.trim() !== ''
            ? NESTLABS_MAC_PREFIX + crc24(DEVICE_TYPE.WEATHER.toUpperCase() + ':' + legacyId.trim().toUpperCase()).toUpperCase()
            : undefined;
        if (identityContext.cachedAccessories.some((accessory) => accessory?.UUID === canonicalUUID) === false) {
          let matches = identityContext.cachedAccessories.filter((accessory) => {
            let saved = accessory?.context?.NestVirtualHome;
            return saved !== undefined
              ? saved?.type === DEVICE_TYPE.WEATHER &&
                  saved.homeGraphId === mappedResult.data.homeGraphId &&
                  typeof saved.serialNumber === 'string' &&
                  saved.serialNumber.trim() !== '' &&
                  accessory.UUID === HomeKitDevice.generateUUID(HomeKitDevice.PLUGIN_NAME, identityContext.api, saved.serialNumber)
              : legacySerial !== undefined &&
                  accessory?.UUID === HomeKitDevice.generateUUID(HomeKitDevice.PLUGIN_NAME, identityContext.api, legacySerial);
          });
          if (matches.length > 1) {
            throw new Error('Conflicting cached virtual home identities');
          }
          if (matches.length === 1) {
            serialNumber = matches[0].context?.NestVirtualHome?.serialNumber ?? legacySerial;
            mappedResult.data.serialNumber = serialNumber;
          }
        }
      }
      let existingDevice = devices[serialNumber];

      // If we have all required fields, build a full weather device
      if (mappedResult?.hasRequired === true) {
        let tempDevice = {
          type: DEVICE_TYPE.WEATHER,
          manufacturer: 'Nest',
          ...mappedResult.data,
        };

        // Lookup device-specific and home-level configuration
        let deviceOptions = config?.devices?.find(
          (device) => device?.serialNumber?.toUpperCase?.() === tempDevice?.serialNumber?.toUpperCase?.(),
        );

        let homeOptions = config?.homes?.find(
          (home) =>
            home?.protobuf_home_uuid?.toUpperCase?.() === tempDevice?.nest_google_home_uuid?.toUpperCase?.() ||
            home?.homegraph_home_uuid?.toUpperCase?.() === tempDevice?.nest_google_home_uuid?.toUpperCase?.(),
        );

        // Apply Eve history setting (device overrides global)
        tempDevice.eveHistory =
          deviceOptions?.eveHistory !== undefined ? deviceOptions.eveHistory === true : config?.options?.eveHistory === true;

        // Apply elevation (validated, fallback to minimum if invalid)
        tempDevice.elevation =
          Number.isFinite(Number(homeOptions?.elevation)) === true &&
          Number(homeOptions.elevation) >= MIN_ELEVATION &&
          Number(homeOptions.elevation) <= MAX_ELEVATION
            ? Number(homeOptions.elevation)
            : MIN_ELEVATION;

        // Determine exclusion state
        // Priority:
        // 1. Weather disabled at home level (hard exclude)
        // 2. Device explicitly excluded
        // 3. Device not explicitly included AND (home excluded OR global excluded)
        tempDevice.excluded =
          homeOptions?.weather !== true ||
          deviceOptions?.exclude === true ||
          (deviceOptions?.exclude !== false &&
            (homeOptions?.exclude === true || (homeOptions?.exclude !== false && config?.options?.exclude === true)));

        // Store full device
        // Full always overrides partial if present
        if (existingDevice?.full !== true) {
          devices[tempDevice.serialNumber] = {
            full: true,
            data: tempDevice,
          };
        }
      }

      // Refresh existing device reference after potential full insert
      existingDevice = devices[serialNumber];

      // If we only have partial data (no required fields yet), store partial
      // Only if we don't already have a full or partial device
      if (
        mappedResult?.hasRequired === false &&
        serialNumber !== undefined &&
        typeof mappedResult?.data === 'object' &&
        mappedResult.data?.constructor === Object &&
        Object.keys(mappedResult.data).length !== 0 &&
        existingDevice === undefined
      ) {
        devices[serialNumber] = {
          full: false,
          data: mappedResult.data,
        };
      }
    } catch (error) {
      log?.error?.('Error processing weather data for object "%s": %s', object_key, String(error));
    }
  });

  return devices;
}

// Identify the home-derived accessory without requiring weather or occupancy.
// Reuse the field map's synthetic serial so existing accessory identity is retained.
export function identifyDevice(rawData, objectKey, deviceType = DEVICE_TYPE.WEATHER) {
  let raw = rawData?.[objectKey];
  if (
    deviceType !== DEVICE_TYPE.WEATHER ||
    typeof objectKey !== 'string' ||
    objectKey.startsWith('STRUCTURE_') !== true ||
    [DATA_SOURCE.PROTOBUF, DATA_SOURCE.HOMEGRAPH].includes(raw?.source) !== true
  ) {
    return;
  }

  let source = raw.source === DATA_SOURCE.HOMEGRAPH ? 'googlehome' : 'google';
  let context = createMappingContext(rawData, objectKey, { [source]: raw });
  return buildDeviceIdentity(WEATHER_FIELD_MAP, context, deviceType);
}
