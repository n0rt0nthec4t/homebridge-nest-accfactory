// Nest HeatLink - HomeKit integration
// Part of homebridge-nest-accfactory
//
// Exposes verified Heat Link hot-water temperature and boost controls through
// HomeKit, with Eve history. Services follow reported capabilities and configuration;
// commands target the associated thermostat through a declared relationship.
//
// HEATLINK_FIELD_MAP resolves identity, parent association and control state.
// HomeGraph also discovers paired wireless identities on thermostat page 18.
// HomeGraph mappings remain partial until identity and capabilities are known;
// unsupported controls and unreported readings are not inferred.
//
// Mark Hulskamp
'use strict';

import path from 'node:path';

// Define our modules
import { resolveDeviceOptions } from '../config.js';
import HomeKitDevice from '../HomeKitDevice.js';
import {
  getResourceKey,
  processSoftwareVersion,
  isNumeric,
  adjustTemperature,
  parseDurationToSeconds,
  buildDeviceDescription,
} from '../utils.js';
import { buildMappedObject, createMappingContext, hasRequiredFields, normaliseSourceContext, resolveMappedField } from '../translator.js';
import { buildDeviceIdentity } from '../devices.js';
import { getProtoType } from '../protobuf.js';

// Define constants
import {
  DATA_SOURCE,
  RESOURCE_KIND,
  DEVICE_TYPE,
  HOTWATER_MAX_TEMPERATURE,
  HOTWATER_MIN_TEMPERATURE,
  PROTOBUF_RESOURCES,
  HOTWATER_BOOST_TIMES,
  GOOGLE_HOME_HEATLINK_MODEL,
  GOOGLE_HOME_FOYER_PREFIX,
  __dirname,
} from '../consts.js';

const HOT_WATER_STATE = getProtoType(
  path.join(__dirname, 'protobuf/googlehome/foyer.proto'),
  GOOGLE_HOME_FOYER_PREFIX + 'HotWaterState',
).values;

// Shared model names for reported Heat Link codes and paired thermostat families.
// HomeGraph revision suffixes require a dot boundary to avoid unrelated families.
const HEATLINK_MODELS = [
  [
    /^(?:Amber-2|nest\.resource\.(?:NestLearningThermostat3(?:v2)?Resource|NestAmber2DisplayResource)$|NEST_THERMOSTAT_3_DISPLAY(?:_WITH_HEAT_LINK)?(?:\.|$))/,
    'Heat Link for Learning Thermostat (3rd gen, EU/UK)',
  ],
  [/^Amber-1/, 'Heat Link for Learning Thermostat (2nd gen, EU/UK)'],
  [
    /Agate|^heat[ _-]?link[ _-]?e$|^nest\.resource\.NestOnyxResource$|^NEST_THERMOSTAT_E_DISPLAY(?:\.|$)/i,
    'Heat Link for Thermostat E (1st gen, EU/UK)',
  ],
  [/^heat[ _-]?link$/i, 'Heat Link'],
];

export default class NestHeatlink extends HomeKitDevice {
  static TYPE = DEVICE_TYPE.HEATLINK;
  static VERSION = '2026.12.23'; // Code version

  thermostatService = undefined; // Hotwater temperature control
  switchService = undefined; // Hotwater heating boost control

  onAdd() {
    // If the heatlink supports hotwater temperature control
    // Setup the thermostat service if not already present on the accessory, and link it to the Eve app if configured to do so
    if (
      this.deviceData?.has_hot_water_temperature === true &&
      Number.isFinite(Number(this.deviceData?.current_water_temperature)) === true
    ) {
      this.#setupHotwaterTemperature();
    }

    if (
      this.deviceData?.has_hot_water_temperature === false ||
      Number.isFinite(Number(this.deviceData?.current_water_temperature)) === false
    ) {
      // No longer have usable hot water temperature control, so remove any existing thermostat service
      this.thermostatService = this.accessory.getService(this.hap.Service.Thermostat);
      if (this.thermostatService !== undefined) {
        this.removeService(this.thermostatService);
      }
      this.thermostatService = undefined;
    }

    // Setup hotwater boost heating service if supported by the thermostat and not already present on the accessory
    if (this.deviceData?.has_hot_water_control === true) {
      this.#setupHotwaterBoost();
    }
    if (this.deviceData?.has_hot_water_control === false) {
      // No longer have hotwater heating configured and service present, so removed it
      this.switchService = this.accessory.getService(this.hap.Service.Switch);
      if (this.switchService !== undefined) {
        this.removeService(this.switchService);
      }
      this.switchService = undefined;
    }

    // Extra setup details for output
    this.switchService !== undefined && this.postSetupDetail('Boost time ' + this.#logHotwaterBoostTime(this.deviceData.hotwaterBoostTime));
    this.thermostatService !== undefined &&
      this.postSetupDetail('Temperature control (' + this.deviceData.hotwaterMinTemp + '–' + this.deviceData.hotwaterMaxTemp + '°C)');
  }

  onRemove() {
    this.removeService(this.thermostatService);
    this.removeService(this.switchService);
    this.thermostatService = undefined;
    this.switchService = undefined;
  }

  onUpdate(deviceData) {
    if (typeof deviceData !== 'object' || deviceData?.constructor !== Object) {
      return;
    }

    if (deviceData.logHotWaterEvents === true) {
      // Only log known state transitions; boost does not establish boiler activity.
      for (let [key, label] of [
        ['hot_water_boost_active', 'Hot-water boost'],
        ['hot_water_active', 'Water heating'],
      ]) {
        if (typeof this.deviceData[key] === 'boolean' && typeof deviceData[key] === 'boolean' && deviceData[key] !== this.deviceData[key]) {
          this.log?.info?.('%s on "%s" changed to "%s"', label, deviceData.description, deviceData[key] === true ? 'On' : 'Off');
        }
      }
      if (
        deviceData.has_hot_water_temperature === true &&
        Number.isFinite(deviceData.hot_water_temperature) === true &&
        Number.isFinite(this.deviceData.hot_water_temperature) === true &&
        deviceData.hot_water_temperature !== this.deviceData.hot_water_temperature
      ) {
        this.log?.info?.('Hot-water target on "%s" changed to "%s °C"', deviceData.description, deviceData.hot_water_temperature);
      }
    }

    // Check for hotwater temperature control setup change on heat link
    if (
      (deviceData?.has_hot_water_temperature === true && Number.isFinite(Number(deviceData?.current_water_temperature)) === true) !==
      (this.deviceData?.has_hot_water_temperature === true && Number.isFinite(Number(this.deviceData?.current_water_temperature)) === true)
    ) {
      if (
        deviceData?.has_hot_water_temperature === true &&
        Number.isFinite(Number(deviceData?.current_water_temperature)) === true &&
        !(
          this.deviceData?.has_hot_water_temperature === true &&
          Number.isFinite(Number(this.deviceData?.current_water_temperature)) === true
        ) &&
        this.thermostatService === undefined
      ) {
        // Hotwater temperature control has been added
        this.#setupHotwaterTemperature(deviceData);
      }
      if (
        !(deviceData?.has_hot_water_temperature === true && Number.isFinite(Number(deviceData?.current_water_temperature)) === true) &&
        this.deviceData?.has_hot_water_temperature === true &&
        Number.isFinite(Number(this.deviceData?.current_water_temperature)) === true &&
        this.thermostatService !== undefined
      ) {
        // Hotwater temperature control has been removed
        this.removeService(this.thermostatService);
        this.thermostatService = undefined;
      }

      this?.log?.info?.(
        'Hotwater temperature control setup on heat link "%s" has changed. Temperature control was %s',
        deviceData.description,
        this.thermostatService === undefined ? 'removed' : 'added',
      );
    }

    // Check for hotwater boost control setup change on heat link
    if (deviceData?.has_hot_water_control !== this.deviceData?.has_hot_water_control) {
      if (
        deviceData?.has_hot_water_control === true &&
        this.deviceData?.has_hot_water_control !== true &&
        this.switchService === undefined
      ) {
        // Hotwater boost control has been added
        this.#setupHotwaterBoost(deviceData);
      }
      if (
        deviceData?.has_hot_water_control === false &&
        this.deviceData?.has_hot_water_control === true &&
        this.switchService !== undefined
      ) {
        // Hotwater boost control has been removed
        this.removeService(this.switchService);
        this.switchService = undefined;
      }

      this?.log?.info?.(
        'Hotwater boost control setup on heat link "%s" has changed. Boost control was %s',
        deviceData.description,
        this.switchService === undefined ? 'removed' : 'added',
      );
    }

    if (this.thermostatService !== undefined) {
      // Update when we have hot water temperature control
      this.thermostatService.updateCharacteristic(
        this.hap.Characteristic.TemperatureDisplayUnits,
        deviceData.temperature_scale.toUpperCase() === 'C'
          ? this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS
          : this.hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT,
      );

      this.thermostatService.updateCharacteristic(this.hap.Characteristic.CurrentTemperature, deviceData.current_water_temperature);
      this.thermostatService.updateCharacteristic(this.hap.Characteristic.TargetTemperature, deviceData.hot_water_temperature);
      this.thermostatService.updateCharacteristic(
        this.hap.Characteristic.CurrentHeatingCoolingState,
        deviceData.hot_water_active === true
          ? this.hap.Characteristic.CurrentHeatingCoolingState.HEAT
          : this.hap.Characteristic.CurrentHeatingCoolingState.OFF,
      );

      this.thermostatService.updateCharacteristic(this.hap.Characteristic.StatusActive, deviceData.online === true);

      // Log thermostat metrics to history only if changed to previous recording
      this.history(this.thermostatService, {
        status: deviceData.hot_water_active === true ? 2 : 0, // 2 - heating water, 0 - not heating water
        temperature: deviceData.current_water_temperature,
        target: deviceData.hot_water_temperature,
      });

      // Update our internal data with properties Eve will need to process then Notify Eve App of device status changes if linked
      this.deviceData.online = deviceData.online;
      this.historyService?.updateEveHome?.(this.thermostatService);
    }

    if (this.switchService !== undefined) {
      // Hotwater boost status on or off
      this.switchService.updateCharacteristic(this.hap.Characteristic.On, deviceData.hot_water_boost_active === true);
    }
  }

  onMessage(type, message) {
    if (
      typeof type !== 'string' ||
      type === '' ||
      (message !== undefined && (message === null || typeof message !== 'object' || message.constructor !== Object))
    ) {
      return;
    }

    if (type === HomeKitDevice?.EVEHOME?.GET) {
      // Extend Eve Thermo GET payload with device state
      message.attached = this.deviceData.online === true;
      return message;
    }
  }

  #setupHotwaterTemperature(deviceData = this.deviceData) {
    this.thermostatService = this.addService(this.hap.Service.Thermostat, '', 1, {
      primary: true,
      history: { messages: this.message.bind(this) },
    });

    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.StatusActive);

    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.TemperatureDisplayUnits, {
      initialValue:
        deviceData.temperature_scale.toUpperCase() === 'C'
          ? this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS
          : this.hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT,
      onSet: async (value) => {
        let unit = value === this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS ? 'C' : 'F';

        // Heat Link controls are written through the parent thermostat. HAP
        // commits the characteristic only after that request is accepted.
        await this.set({
          uuid: this.deviceData.associated_thermostat,
          temperature_scale: unit,
        });

        if (this.deviceData.logHotWaterEvents === true) {
          this.log?.info?.(
            'HomeKit requested hot-water temperature units "%s" on "%s"',
            unit === 'C' ? '°C' : '°F',
            this.deviceData.description,
          );
        }
      },
      onGet: () => {
        return this.deviceData.temperature_scale.toUpperCase() === 'C'
          ? this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS
          : this.hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT;
      },
    });

    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.CurrentTemperature, {
      props: { minStep: 0.5 },
      initialValue: deviceData.current_water_temperature,
      onGet: () => {
        return this.deviceData.current_water_temperature;
      },
    });

    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.TargetTemperature, {
      props: {
        minStep: 0.5,
        minValue: deviceData.hotwaterMinTemp,
        maxValue: deviceData.hotwaterMaxTemp,
      },
      // A missing target reading must still initialise within this Heat Link's configured bounds.
      initialValue:
        Number.isFinite(deviceData.hot_water_temperature) === true ? deviceData.hot_water_temperature : deviceData.hotwaterMinTemp,
      onSet: async (value) => {
        if (value !== this.deviceData.hot_water_temperature) {
          await this.set({ uuid: this.deviceData.associated_thermostat, hot_water_temperature: value });

          if (this.deviceData.logHotWaterEvents === true) {
            this.log?.info?.('HomeKit requested a hot-water target of "%s °C" on "%s"', value, this.deviceData.description);
          }
        }
      },
      onGet: () => {
        return this.deviceData.hot_water_temperature;
      },
    });

    // We only support heating for this thermostat service
    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.TargetHeatingCoolingState, {
      props: {
        validValues: [this.hap.Characteristic.TargetHeatingCoolingState.HEAT],
      },
      initialValue: this.hap.Characteristic.TargetHeatingCoolingState.HEAT,
    });
  }

  #setupHotwaterBoost(deviceData = this.deviceData) {
    this.switchService = this.addService(this.hap.Service.Switch, '', 1);

    this.addCharacteristic(this.switchService, this.hap.Characteristic.On, {
      initialValue: deviceData.hot_water_boost_active === true,
      onSet: async (value) => {
        if (value !== this.deviceData.hot_water_boost_active) {
          // Keep boost state and duration in one parent request; a rejection
          // must leave the prior HomeKit value and success log untouched.
          await this.set({
            uuid: this.deviceData.associated_thermostat,
            hot_water_boost_active: { state: value === true, time: this.deviceData.hotwaterBoostTime },
          });
          // The command includes a duration; the accessory stores the accepted boolean state.
          this.deviceData.hot_water_boost_active = value === true;

          if (this.deviceData.logHotWaterEvents === true) {
            this.log?.info?.(
              'HomeKit requested hot-water boost "%s" on "%s"',
              value === true ? 'On for ' + this.#logHotwaterBoostTime(this.deviceData.hotwaterBoostTime) : 'Off',
              this.deviceData.description,
            );
          }
        }
      },
      onGet: () => {
        return this.deviceData?.hot_water_boost_active === true;
      },
    });
  }

  #logHotwaterBoostTime(time) {
    let output = '';

    if (Number.isFinite(Number(time)) === true) {
      output =
        (time >= 3600 ? Math.floor(time / 3600) + ' hr' + (Math.floor(time / 3600) > 1 ? 's ' : ' ') : '') +
        Math.floor((time % 3600) / 60) +
        ' min' +
        (Math.floor((time % 3600) / 60) !== 1 ? 's' : '');
    }
    return output;
  }
}

// Maps raw source data -> normalised heat link device fields
// - fields: top-level raw fields this mapping depends on (for delta updates)
// - related: top-level raw fields on related objects this mapping depends on
// - translate: converts raw -> final normalised value
const HEATLINK_FIELD_MAP = {
  // Identity fields
  serialNumber: {
    required: true,
    google: {
      fields: [],
      translate: ({ raw, identity }) =>
        raw?.value?.heat_link?.heatLinkSerialNumber?.value?.trim?.().toUpperCase() || identity?.serialNumber,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['technicalInformation', 'heatLinkInformation'],
      // Keep physical serial identity; cloud and Phoenix IDs are routing identifiers.
      translate: ({ raw, identity }) =>
        (raw.value.googleHome?.type === 'action.devices.types.THERMOSTAT'
          ? raw.value.heatLinkInformation?.serialNumber
          : raw.value.technicalInformation?.serialNumber
        )
          ?.trim?.()
          .toUpperCase() || identity?.serialNumber,
    },
  },

  // Preserve existing protobuf command routing when both sources are available.
  nest_google_device_uuid: {
    required: true,
    google: {
      fields: [],
      translate: ({ objectKey }) => objectKey,
    },
    prefer: 'google',
    googlehome: { fields: [], translate: ({ objectKey }) => objectKey },
  },

  nest_google_home_uuid: {
    google: {
      fields: ['device_info'],
      translate: ({ raw }) => raw?.value?.device_info?.pairerId?.resourceId,
    },
    prefer: 'google',
    googlehome: { fields: ['structureId'], translate: ({ homeUUID }) => homeUUID },
  },

  // Model identification
  model: {
    required: true,
    prefer: 'googlehome',
    google: {
      fields: ['heat_link', 'device_identity'],
      translate: ({ raw, identity }) => {
        let model = raw?.value?.heat_link?.heatLinkModel?.value;
        let reported = typeof model === 'string' && model.trim() !== '';
        if (reported === false && identity?.serialNumber === undefined && identity?.softwareVersion === undefined) {
          return;
        }
        // Only inferred families use the generic fallback; retain unknown reported model details.
        model = reported === true ? model.trim() : (raw?.value?.device_info?.typeName ?? '');
        return (
          HEATLINK_MODELS.find(([pattern, name]) => name === model || pattern.test(model) === true)?.[1] ??
          (reported === true ? 'Heat Link (unknown - ' + model + ')' : 'Heat Link')
        );
      },
    },
    googlehome: {
      fields: ['googleHome', 'heatLinkInformation'],
      translate: ({ raw, identity }) => {
        let model =
          raw.value.googleHome?.type === 'action.devices.types.THERMOSTAT'
            ? raw.value.heatLinkInformation?.model
            : raw.value.googleHome?.hardware?.model;
        let reported = typeof model === 'string' && model.trim() !== '';
        if (reported === false && identity?.serialNumber === undefined && identity?.softwareVersion === undefined) {
          return;
        }
        // Only inferred families use the generic fallback; retain unknown reported model details.
        model = reported === true ? model.trim() : (raw.value.technicalInformation?.model ?? '');
        return (
          HEATLINK_MODELS.find(([pattern, name]) => name === model || pattern.test(model) === true)?.[1] ??
          (reported === true ? 'Heat Link (unknown - ' + model + ')' : 'Heat Link')
        );
      },
    },
  },

  softwareVersion: {
    required: true,
    google: {
      fields: ['heat_link', 'device_identity'],
      translate: ({ raw, identity }) =>
        typeof raw?.value?.heat_link?.heatLinkSwVersion?.value === 'string' && raw.value.heat_link.heatLinkSwVersion.value.trim() !== ''
          ? processSoftwareVersion(raw.value.heat_link.heatLinkSwVersion.value)
          : identity?.softwareVersion,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['googleHome', 'heatLinkInformation'],
      translate: ({ raw, identity }) => {
        let version =
          raw.value.googleHome?.type === 'action.devices.types.THERMOSTAT'
            ? raw.value.heatLinkInformation?.softwareVersion
            : raw.value.googleHome?.hardware?.softwareVersion;
        return typeof version === 'string' && version.trim() !== '' ? processSoftwareVersion(version) : identity?.softwareVersion;
      },
    },
  },

  // Thermostat association
  associated_thermostat: {
    required: true,
    google: {
      fields: [],
      translate: ({ objectKey }) => objectKey,
    },
    prefer: 'google',
    googlehome: { fields: ['googleHome', 'structureId'], translate: ({ parentUUID }) => parentUUID },
  },

  temperature_scale: {
    required: true,
    google: {
      fields: ['display_settings'],
      translate: ({ raw }) => (raw?.value?.display_settings?.temperatureScale === 'TEMPERATURE_SCALE_F' ? 'F' : 'C'),
    },
    prefer: 'google',
    googlehome: {
      fields: ['googleHome', 'structureId'],
      related: ['attributes.temperatureSetting.temperatureUnit'],
      translate: ({ parent }) =>
        ['C', 'F'].includes(parent?.value?.['attributes.temperatureSetting.temperatureUnit']?.text) === true
          ? parent.value['attributes.temperatureSetting.temperatureUnit'].text
          : undefined,
    },
  },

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

  has_hot_water_control: {
    required: true,
    google: {
      fields: ['hvac_equipment_capabilities'],
      translate: ({ raw }) => raw?.value?.hvac_equipment_capabilities?.hasHotWaterControl === true,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['thermostatStatus'],
      related: ['thermostatStatus'],
      translate: ({ parent }) => {
        let status = parent?.value?.thermostatStatus;
        if (status === undefined) {
          return;
        }
        if (status.hotWater === undefined) {
          return false;
        }
        let state = status.hotWater?.hotWaterState;
        return Number.isInteger(state) === true &&
          state >= HOT_WATER_STATE.HOT_WATER_STATE_OFFLINE &&
          state <= HOT_WATER_STATE.HOT_WATER_STATE_BOOSTING
          ? true
          : undefined;
      },
    },
  },

  hot_water_active: {
    google: {
      fields: ['hot_water_trait'],
      translate: ({ raw }) => raw?.value?.hot_water_trait?.boilerActive === true,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['thermostatStatus'],
      related: ['thermostatStatus'],
      translate: ({ parent }) => {
        let state = parent?.value?.thermostatStatus?.hotWater?.hotWaterState;
        if (state === HOT_WATER_STATE.HOT_WATER_STATE_HEATING) {
          return true;
        }
        // Boost is a timer mode and does not establish whether the boiler is active.
        return [HOT_WATER_STATE.HOT_WATER_STATE_OFF, HOT_WATER_STATE.HOT_WATER_STATE_IDLE, HOT_WATER_STATE.HOT_WATER_STATE_ECO].includes(
          state,
        ) === true
          ? false
          : undefined;
      },
    },
  },

  hot_water_control_active: {
    google: {
      fields: ['hot_water_trait'],
      translate: ({ raw }) => {
        let trait = raw?.value?.hot_water_trait;
        // Protobuf JSON omits default false scalars in a reported trait.
        return trait?.constructor === Object && (trait.controlActive === undefined || typeof trait.controlActive === 'boolean')
          ? trait.controlActive === true
          : undefined;
      },
    },
  },

  hot_water_mode: {
    google: {
      fields: ['hot_water_settings'],
      translate: ({ raw }) => {
        let mode = raw?.value?.hot_water_settings?.mode;
        return mode === 'HOT_WATER_MODE_SCHEDULE' ? 'schedule' : mode === 'HOT_WATER_MODE_OFF' ? 'off' : undefined;
      },
    },
  },

  hot_water_boost_active: {
    required: true,
    google: {
      fields: ['hot_water_settings'],
      translate: ({ raw }) => {
        let timer = raw?.value?.hot_water_settings?.boostTimerEnd;
        if (timer?.constructor !== Object) {
          return false;
        }
        let { seconds, nanos = 0 } = timer;
        if (typeof seconds === 'string' && /^\d+$/.test(seconds) === true) {
          seconds = Number(seconds);
        }
        return (
          Number.isInteger(seconds) === true && seconds > 0 && seconds <= 253402300799 &&
          Number.isInteger(nanos) === true && nanos >= 0 && nanos < 1000000000
        );
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['thermostatStatus'],
      related: ['thermostatStatus'],
      translate: ({ parent }) => {
        let status = parent?.value?.thermostatStatus;
        if (status === undefined) {
          return;
        }
        if (status.hotWater === undefined) {
          return false;
        }
        // The timer updates before the mode during boost start/cancel.
        let timer = status.hotWater?.boostTimerEnd;
        if (timer?.constructor !== Object) {
          return;
        }
        // An empty timestamp clears boost. A missing or malformed timer is unknown.
        let { seconds = 0, nanos = 0 } = timer;
        if (typeof seconds === 'string' && /^\d+$/.test(seconds) === true) {
          seconds = Number(seconds);
        }
        if (Number.isInteger(nanos) === false || nanos < 0 || nanos >= 1000000000) {
          return;
        }
        return Number.isInteger(seconds) === true && seconds >= 0 && seconds <= 253402300799 ? seconds > 0 : undefined;
      },
    },
  },

  has_hot_water_temperature: {
    required: true,
    prefer: 'google',
    google: {
      fields: ['hvac_equipment_capabilities'],
      translate: ({ raw }) => raw?.value?.hvac_equipment_capabilities?.hasHotWaterTemperature === true,
    },
    googlehome: {
      fields: ['thermostatStatus'],
      related: ['thermostatStatus'],
      // Foyer exposes boost control, without a supported water-temperature control.
      translate: ({ parent }) => (parent?.value?.thermostatStatus !== undefined ? false : undefined),
    },
  },

  current_water_temperature: {
    google: {
      fields: ['hot_water_trait'],
      translate: ({ raw }) =>
        Number.isFinite(Number(raw?.value?.hot_water_trait?.temperature?.value)) === true
          ? adjustTemperature(Number(raw.value.hot_water_trait.temperature.value), 'C', 'C', true)
          : undefined,
    },
  },

  hot_water_temperature: {
    google: {
      fields: ['hot_water_settings'],
      translate: ({ raw }) =>
        Number.isFinite(Number(raw?.value?.hot_water_settings?.temperature?.value)) === true
          ? adjustTemperature(Number(raw.value.hot_water_settings.temperature.value), 'C', 'C', true)
          : undefined,
    },
  },

  description: {
    required: true,
    google: {
      fields: ['label', 'device_info', 'device_located_settings'],
      related: ['located_annotations'],
      translate: ({ rawData, raw }) => HomeKitDevice.makeValidHKName(buildDeviceDescription(rawData, raw)),
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['googleHome', 'roomId'],
      related: ['home'],
      translate: ({ rawData, raw }) => HomeKitDevice.makeValidHKName(buildDeviceDescription(rawData, raw)),
    },
  },
};

// Process thermostat-derived Heat Links and supported controls across both sources.
export function processRawData(log, rawData, config, deviceType = undefined, changedData = undefined) {
  if (
    rawData === null ||
    typeof rawData !== 'object' ||
    rawData?.constructor !== Object ||
    typeof config !== 'object' ||
    config?.constructor !== Object
  ) {
    return;
  }
  let devices = {};
  if (deviceType !== undefined && deviceType !== DEVICE_TYPE.HEATLINK) {
    return devices;
  }
  let contexts = new Map();
  Object.entries(rawData).forEach(([object_key, value]) => {
    try {
      let resolved = resolveHeatLink(rawData, object_key, DEVICE_TYPE.HEATLINK, config);
      if (resolved === undefined) {
        return;
      }

      let { identity, parentId, parentUUID, context } = resolved;
      let serial = identity.serialNumber;
      let homegraph = value.source === DATA_SOURCE.HOMEGRAPH;
      let homeId =
        homegraph === true
          ? getResourceKey(value.connection, value.source, value.value.structureId, RESOURCE_KIND.STRUCTURE)
          : value.value?.device_info?.pairerId?.resourceId;
      let relatedIds = [
        homeId,
        parentId,
        ...(value.value?.remote_comfort_sensing_settings?.associatedRcsSensors ?? []).map((sensor) => sensor?.deviceId?.resourceId),
      ];

      if (
        homegraph === true
          ? rawData[homeId]?.source !== value.source || rawData[homeId]?.connection !== value.connection
          : value?.value?.configuration_done?.deviceReady !== true ||
            typeof rawData?.[value?.value?.device_info?.pairerId?.resourceId] !== 'object' ||
            (value?.value?.hvac_equipment_capabilities?.hasHotWaterControl !== true &&
              ['HEAT_LINK_CONNECTION_TYPE_ON_OFF', 'HEAT_LINK_CONNECTION_TYPE_OPENTHERM'].some(
                (type) =>
                  value?.value?.heat_link_settings?.heatConnectionType === type ||
                  value?.value?.heat_link_settings?.hotWaterConnectionType === type,
              ) !== true)
      ) {
        return;
      }

      let candidate = contexts.get(serial) ?? {
        context: createMappingContext(rawData, object_key),
        fields: new Set(),
        changed: changedData instanceof Map !== true,
      };
      candidate.identity = homegraph === true ? { ...candidate.identity, ...identity } : { ...identity, ...candidate.identity };
      candidate.context.sources[homegraph === true ? 'googlehome' : 'google'] = normaliseSourceContext(
        homegraph === true ? 'googlehome' : 'google',
        object_key,
        value,
        { homeUUID: homeId, parentUUID, parent: context.parent },
      );
      for (let id of [object_key, ...relatedIds]) {
        for (let field of Object.keys(rawData[id]?.value ?? {})) {
          candidate.fields.add(field);
        }
        candidate.changed = candidate.changed === true || changedData?.has?.(id) === true;
      }
      contexts.set(serial, candidate);
    } catch (error) {
      log?.error?.('Error processing heat link data for "%s": %s', object_key, String(error));
    }
  });

  // Map each physical serial once, using field preferences for both full reads
  // and one-source deltas. Unknown HomeGraph capabilities keep new devices partial.
  for (let [serialNumber, candidate] of contexts) {
    if (candidate.changed !== true) {
      continue;
    }
    try {
      let mappedResult = buildMappedObject(HEATLINK_FIELD_MAP, candidate.context, candidate.fields);
      // Reported metadata from either source wins before applying identity fallbacks.
      for (let field of ['serialNumber', 'model', 'softwareVersion']) {
        mappedResult.data[field] ??= candidate.identity[field];
      }
      if (hasRequiredFields(mappedResult.data, HEATLINK_FIELD_MAP) === true) {
        let tempDevice = {
          type: DEVICE_TYPE.HEATLINK,
          manufacturer: 'Nest',
          ...mappedResult.data,
        };

        let { deviceOptions, eveHistory, excluded } = resolveDeviceOptions(config, tempDevice);

        // Insert configuration options
        tempDevice.eveHistory = eveHistory;

        tempDevice.logHotWaterEvents =
          deviceOptions?.logHotWaterEvents !== undefined
            ? deviceOptions.logHotWaterEvents === true
            : config?.options?.logHotWaterEvents === true;

        // Hot water boost duration allowed by Nest app presets
        tempDevice.hotwaterBoostTime = parseDurationToSeconds(deviceOptions?.hotwaterBoostTime, {
          defaultValue: 1800,
          min: 1800,
          max: 7200,
        });

        tempDevice.hotwaterBoostTime = HOTWATER_BOOST_TIMES.reduce((a, b) =>
          Math.abs(tempDevice.hotwaterBoostTime - a) < Math.abs(tempDevice.hotwaterBoostTime - b) ? a : b,
        );

        // Compare the effective half-degree limits before passing them to HomeKit.
        let minimum = isNumeric(deviceOptions?.hotwaterMinTemp) === true
          ? adjustTemperature(deviceOptions.hotwaterMinTemp, 'C', 'C', true)
          : HOTWATER_MIN_TEMPERATURE;
        let maximum = isNumeric(deviceOptions?.hotwaterMaxTemp) === true
          ? adjustTemperature(deviceOptions.hotwaterMaxTemp, 'C', 'C', true)
          : HOTWATER_MAX_TEMPERATURE;
        let valid = Number.isFinite(minimum) === true && Number.isFinite(maximum) === true && minimum < maximum;
        tempDevice.hotwaterMinTemp = valid === true ? minimum : HOTWATER_MIN_TEMPERATURE;
        tempDevice.hotwaterMaxTemp = valid === true ? maximum : HOTWATER_MAX_TEMPERATURE;

        tempDevice.excluded = excluded;

        // Parent commands are the only requests this accessory may route away
        // from its own resource; System also checks account and source ownership.
        devices[serialNumber] = { full: true, data: tempDevice, relatedResources: [tempDevice.associated_thermostat] };
      } else if (Object.keys(mappedResult.data).length > 0) {
        devices[serialNumber] = { full: false, data: mappedResult.data, relatedResources: [mappedResult.data.associated_thermostat] };
      }
    } catch (error) {
      log?.error?.('Error processing heat link data for "%s": %s', serialNumber, String(error));
    }
  }
  return devices;
}

// Identify this plugin's physical devices before operational traits are ready.
// Runtime uses the serial even if the display name has not arrived yet.
// Discovery and runtime must use the same account and home for the parent.
function resolveHeatLink(rawData, objectKey, deviceType, config) {
  let raw = rawData?.[objectKey];
  let parentSerial =
    raw?.source === DATA_SOURCE.PROTOBUF
      ? raw.value?.device_identity?.serialNumber
      : raw?.value?.googleHome?.type === 'action.devices.types.THERMOSTAT'
        ? raw.value.technicalInformation?.serialNumber
        : undefined;
  parentSerial = typeof parentSerial === 'string' ? parentSerial.trim().toUpperCase() : undefined;
  let overrides = Array.isArray(config?.devices) === true ? config.devices : [];
  let deviceOptions =
    parentSerial === undefined || parentSerial === ''
      ? undefined
      : overrides.find((device) => device?.serialNumber?.trim?.().toUpperCase() === parentSerial);
  // UI discovery receives unprocessed overrides; retain identity checks at this boundary.
  let heatLinkIdentity = {};
  let serial = deviceOptions?.heatLinkSerialNumber?.trim?.().toUpperCase();
  if (
    /^[A-Z0-9]{1,128}$/.test(serial ?? '') === true &&
    serial !== parentSerial &&
    overrides.some(
      (device) =>
        device?.heatLinkSerialNumber?.trim?.().toUpperCase() === serial && device.serialNumber?.trim?.().toUpperCase() !== parentSerial,
    ) !== true
  ) {
    heatLinkIdentity.serialNumber = serial;
  }
  let version = deviceOptions?.heatLinkSoftwareVersion;
  if (typeof version === 'string' && /^\d{1,4}(?:[.-]\d{1,4}){0,7}$/.test(version.trim()) === true) {
    heatLinkIdentity.softwareVersion = processSoftwareVersion(version.trim());
  }
  serial = raw?.value?.heatLinkInformation?.serialNumber?.trim?.().toUpperCase() || heatLinkIdentity.serialNumber;
  if (
    deviceType !== DEVICE_TYPE.HEATLINK ||
    typeof objectKey !== 'string' ||
    raw?.kind !== RESOURCE_KIND.DEVICE ||
    (raw?.source === DATA_SOURCE.PROTOBUF
      ? PROTOBUF_RESOURCES.THERMOSTAT.includes(raw?.value?.device_info?.typeName) !== true
      : raw?.source !== DATA_SOURCE.HOMEGRAPH ||
        (raw.value?.googleHome?.id?.thirdPartyId?.idType?.startsWith('nest') === true &&
          ((raw.value.googleHome.type === 'action.devices.types.SENSOR' &&
            GOOGLE_HOME_HEATLINK_MODEL.test(raw.value.googleHome.hardware?.model ?? '') === true) ||
            (raw.value.googleHome.type === 'action.devices.types.THERMOSTAT' &&
              typeof serial === 'string' &&
              serial !== '' &&
              serial !== parentSerial))) !== true)
  ) {
    return;
  }
  let source = raw.source === DATA_SOURCE.HOMEGRAPH ? 'googlehome' : 'google';
  // Resolve the same home relationship used by runtime mapping, within this
  // account/source view. Discovery needs its name for inherited exclusions.
  let homeUUID =
    typeof raw.value.structureId === 'string'
      ? getResourceKey(raw.connection, raw.source, raw.value.structureId, RESOURCE_KIND.STRUCTURE)
      : undefined;
  let context = createMappingContext(rawData, objectKey, { [source]: raw }, { homeUUID });
  context.sources[source].identity = heatLinkIdentity;
  let identity = buildDeviceIdentity(HEATLINK_FIELD_MAP, context, deviceType);
  if (identity === undefined) {
    return;
  }
  let homegraph = raw.source === DATA_SOURCE.HOMEGRAPH;
  let parentId =
    homegraph === true && raw.value.googleHome.type === 'action.devices.types.THERMOSTAT'
      ? objectKey
      : homegraph === true && typeof raw.value.googleHome.parentDevice?.googleUuid === 'string'
        ? getResourceKey(raw.connection, raw.source, raw.value.googleHome.parentDevice.googleUuid)
        : undefined;
  let parent = parentId === undefined ? undefined : rawData[parentId];
  // Cloud parent references may arrive before the thermostat. Only resolve
  // a Nest thermostat in this same account and home; never borrow another API's ID.
  let parentUUID =
    parent?.source === raw.source &&
    parent?.connection === raw.connection &&
    parent?.value?.structureId === raw.value.structureId &&
    parent?.value?.googleHome?.type === 'action.devices.types.THERMOSTAT' &&
    parent.value.googleHome.id?.thirdPartyId?.idType?.startsWith('nest') === true
      ? parentId
      : undefined;
  context.parent = parentUUID === undefined ? undefined : parent;
  return { identity, context, parentId, parentUUID };
}

// Project only known capabilities. Identity can arrive before equipment traits or thermostat status.
export function identifyDevice(rawData, objectKey, deviceType = DEVICE_TYPE.HEATLINK, config = undefined) {
  let resolved = resolveHeatLink(rawData, objectKey, deviceType, config);
  if (resolved === undefined) {
    return;
  }
  let { identity, context } = resolved;
  let equipment = context.sources.google?.raw.value.hvac_equipment_capabilities;
  let status = context.parent?.value.thermostatStatus;
  if (equipment?.constructor === Object || status?.constructor === Object) {
    let boost = resolveMappedField('has_hot_water_control', HEATLINK_FIELD_MAP.has_hot_water_control, context);
    let temperature = resolveMappedField('has_hot_water_temperature', HEATLINK_FIELD_MAP.has_hot_water_temperature, context);
    if (typeof boost === 'boolean' && typeof temperature === 'boolean') {
      identity.capabilities = { hotWaterBoost: boost, hotWaterTemperature: temperature };
    }
  }
  return identity;
}
