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
import HomeKitDevice from '../HomeKitDevice.js';
import { getResourceKey, processSoftwareVersion, adjustTemperature, parseDurationToSeconds, buildDeviceDescription } from '../utils.js';
import { buildMappedObject, createMappingContext, normaliseSourceContext } from '../translator.js';
import { buildDeviceIdentity } from '../devices.js';
import { getProtoType } from '../protobuf.js';

// Define constants
import {
  DATA_SOURCE,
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
  path.join(__dirname, 'protobuf/googlehome/foyer.proto'), GOOGLE_HOME_FOYER_PREFIX + 'HotWaterState',
).values;

export default class NestHeatlink extends HomeKitDevice {
  static TYPE = DEVICE_TYPE.HEATLINK;
  static VERSION = '2026.12.07'; // Code version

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

        this?.log?.info?.('Set temperature units on heat link "%s" to "%s"', this.deviceData.description, unit === 'C' ? '°C' : '°F');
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

          this?.log?.info?.('Set hotwater boiler temperature on heat link "%s" to "%s °C"', this.deviceData.description, value);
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

          this?.log?.info?.(
            'Set hotwater boost heating on heat link "%s" to "%s"',
            this.deviceData.description,
            value === true ? 'On for ' + this.#logHotwaterBoostTime(this.deviceData.hotwaterBoostTime) : 'Off',
          );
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
      translate: ({ raw }) =>
        (raw?.value?.heat_link?.heatLinkSerialNumber?.value?.trim?.() ?? '') !== ''
          ? raw.value.heat_link.heatLinkSerialNumber.value.trim().toUpperCase()
          : undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['technicalInformation', 'heatLinkInformation'],
      // Keep physical serial identity; cloud and Phoenix IDs are routing identifiers.
      translate: ({ raw }) =>
        (raw.value.googleHome?.type === 'action.devices.types.THERMOSTAT'
          ? raw.value.heatLinkInformation?.serialNumber
          : raw.value.technicalInformation?.serialNumber)?.trim?.().toUpperCase(),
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
    google: {
      fields: ['heat_link'],
      translate: ({ raw }) => raw?.value?.heat_link?.heatLinkModel?.value,
    },
    googlehome: {
      fields: ['googleHome', 'heatLinkInformation'],
      translate: ({ raw }) => raw.value.googleHome?.type === 'action.devices.types.THERMOSTAT'
        ? raw.value.heatLinkInformation?.model
        : raw.value.googleHome?.hardware?.model,
    },
    merge: ({ values, context }) => {
      let homegraph = typeof values.googlehome === 'string' && values.googlehome !== '';
      let model = homegraph === true ? values.googlehome : values.google;
      if (typeof model !== 'string' || model === '') {
        return;
      }
      // Standalone HomeGraph Heat Link resources already supply a display model.
      // Thermostat-derived codes share the same model names across both APIs.
      if (homegraph === true && context.sources.googlehome.raw.value.googleHome?.type === 'action.devices.types.SENSOR') {
        return model;
      }
      if (model.startsWith('Amber-2') === true) {
        return 'Heat Link for Learning Thermostat (3rd gen, EU/UK)';
      }
      if (model.startsWith('Amber-1') === true) {
        return 'Heat Link for Learning Thermostat (2nd gen, EU/UK)';
      }
      if (model.includes('Agate') === true) {
        return 'Heat Link for Thermostat E (1st gen, EU/UK)';
      }
      return 'Heat Link (unknown - ' + model + ')';
    },
  },

  softwareVersion: {
    required: true,
    google: {
      fields: ['heat_link'],
      translate: ({ raw }) =>
        typeof raw?.value?.heat_link?.heatLinkSwVersion?.value === 'string' && raw.value.heat_link.heatLinkSwVersion.value.trim() !== ''
          ? processSoftwareVersion(raw.value.heat_link.heatLinkSwVersion.value)
          : undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['googleHome', 'heatLinkInformation'],
      translate: ({ raw }) => {
        let version = raw.value.googleHome?.type === 'action.devices.types.THERMOSTAT'
          ? raw.value.heatLinkInformation?.softwareVersion
          : raw.value.googleHome?.hardware?.softwareVersion;
        return typeof version === 'string' && version.trim() !== '' ? processSoftwareVersion(version) : undefined;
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
          state >= HOT_WATER_STATE.HOT_WATER_STATE_OFFLINE && state <= HOT_WATER_STATE.HOT_WATER_STATE_BOOSTING ? true : undefined;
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
        return [HOT_WATER_STATE.HOT_WATER_STATE_OFF, HOT_WATER_STATE.HOT_WATER_STATE_IDLE, HOT_WATER_STATE.HOT_WATER_STATE_ECO]
          .includes(state) === true ? false : undefined;
      },
    },
  },

  hot_water_boost_active: {
    required: true,
    google: {
      fields: ['hot_water_settings'],
      translate: ({ raw }) =>
        Number.isFinite(Number(raw?.value?.hot_water_settings?.boostTimerEnd?.seconds)) === true &&
        Number(raw.value.hot_water_settings.boostTimerEnd.seconds) > 0,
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
        // Boosting is distinct from heating; neither timer presence nor boost proves boiler activity.
        let state = status.hotWater?.hotWaterState;
        return Number.isInteger(state) === true &&
          state >= HOT_WATER_STATE.HOT_WATER_STATE_OFFLINE && state <= HOT_WATER_STATE.HOT_WATER_STATE_BOOSTING
          ? state === HOT_WATER_STATE.HOT_WATER_STATE_BOOSTING : undefined;
      },
    },
  },

  has_hot_water_temperature: {
    required: true,
    google: {
      fields: ['hvac_equipment_capabilities'],
      translate: ({ raw }) => raw?.value?.hvac_equipment_capabilities?.hasHotWaterTemperature === true,
    },
    googlehome: {
      fields: ['thermostatStatus'],
      related: ['thermostatStatus'],
      // Foyer exposes boost control, without a supported water-temperature control.
      translate: ({ parent }) => parent?.value?.thermostatStatus !== undefined ? false : undefined,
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
      let identity = identifyDevice(rawData, object_key);
      if (identity === undefined) {
        return;
      }

      let serial = identity.serialNumber;
      let homegraph = value.source === DATA_SOURCE.HOMEGRAPH;
      let homeId =
        homegraph === true
          ? getResourceKey(value.connection, value.source, value.value.structureId, 'STRUCTURE')
          : value.value?.device_info?.pairerId?.resourceId;
      let parentId =
        homegraph === true && value.value.googleHome.type === 'action.devices.types.THERMOSTAT'
          ? object_key
          : homegraph === true && typeof value.value.googleHome.parentDevice?.googleUuid === 'string'
            ? getResourceKey(value.connection, value.source, value.value.googleHome.parentDevice.googleUuid)
            : undefined;
      let parent = rawData[parentId];
      // Cloud parent references may arrive before the thermostat. Only resolve
      // a Nest thermostat in this same account and home; never borrow another API's ID.
      let parentUUID =
        parent?.source === value.source &&
        parent?.connection === value.connection &&
        parent?.value?.structureId === value.value.structureId &&
        parent?.value?.googleHome?.type === 'action.devices.types.THERMOSTAT' &&
        parent.value.googleHome.id?.thirdPartyId?.idType?.startsWith('nest') === true
          ? parentId
          : undefined;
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
            ['HEAT_LINK_CONNECTION_TYPE_ON_OFF', 'HEAT_LINK_CONNECTION_TYPE_OPENTHERM'].some(
              (type) =>
                value?.value?.heat_link_settings?.heatConnectionType === type ||
                value?.value?.heat_link_settings?.hotWaterConnectionType === type,
            ) !== true
      ) {
        return;
      }

      let candidate = contexts.get(serial) ?? {
        context: createMappingContext(rawData, object_key),
        fields: new Set(),
        changed: changedData instanceof Map !== true,
      };
      candidate.context.sources[homegraph === true ? 'googlehome' : 'google'] = normaliseSourceContext(
        homegraph === true ? 'googlehome' : 'google',
        object_key,
        value,
        { homeUUID: homeId, parentUUID, parent: parentUUID === undefined ? undefined : parent },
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
      if (mappedResult.hasRequired === true) {
        let tempDevice = {
          type: DEVICE_TYPE.HEATLINK,
          manufacturer: 'Nest',
          ...mappedResult.data,
        };

        // Check for any device or home configuration options that match this device
        // We'll use the serial number to match against device options, and the home uuid to match against home options
        let deviceOptions = config?.devices?.find(
          (device) => device?.serialNumber?.toUpperCase?.() === tempDevice?.serialNumber?.toUpperCase?.(),
        );
        let homeOptions = config?.homes?.find(
          (home) =>
            home?.protobuf_home_uuid?.toUpperCase?.() === tempDevice?.nest_google_home_uuid?.toUpperCase?.() ||
            home?.homegraph_home_uuid?.toUpperCase?.() === tempDevice?.nest_google_home_uuid?.toUpperCase?.(),
        );

        // Insert configuration options
        tempDevice.eveHistory =
          deviceOptions?.eveHistory !== undefined ? deviceOptions.eveHistory === true : config?.options?.eveHistory === true;

        // Hot water boost duration allowed by Nest app presets
        tempDevice.hotwaterBoostTime = parseDurationToSeconds(deviceOptions?.hotwaterBoostTime, {
          defaultValue: 1800,
          min: 1800,
          max: 7200,
        });

        tempDevice.hotwaterBoostTime = HOTWATER_BOOST_TIMES.reduce((a, b) =>
          Math.abs(tempDevice.hotwaterBoostTime - a) < Math.abs(tempDevice.hotwaterBoostTime - b) ? a : b,
        );

        // Configurable temperature bounds
        tempDevice.hotwaterMinTemp =
          Number.isFinite(Number(deviceOptions?.hotwaterMinTemp)) === true
            ? adjustTemperature(deviceOptions.hotwaterMinTemp, 'C', 'C', true)
            : HOTWATER_MIN_TEMPERATURE;

        tempDevice.hotwaterMaxTemp =
          Number.isFinite(Number(deviceOptions?.hotwaterMaxTemp)) === true
            ? adjustTemperature(deviceOptions.hotwaterMaxTemp, 'C', 'C', true)
            : HOTWATER_MAX_TEMPERATURE;

        // Process additional exclusion details
        tempDevice.excluded =
          deviceOptions?.exclude === true ||
          (deviceOptions?.exclude !== false &&
            (homeOptions?.exclude === true || (homeOptions?.exclude !== false && config?.options?.exclude === true)));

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
// Operational readiness and related-device state remain in processRawData.
export function identifyDevice(rawData, objectKey, deviceType = DEVICE_TYPE.HEATLINK) {
  let raw = rawData?.[objectKey];
  if (
    deviceType !== DEVICE_TYPE.HEATLINK ||
    typeof objectKey !== 'string' ||
    objectKey.startsWith('DEVICE_') !== true ||
    (raw?.source === DATA_SOURCE.PROTOBUF
      ? PROTOBUF_RESOURCES.THERMOSTAT.includes(raw?.value?.device_info?.typeName) !== true
      : raw?.source !== DATA_SOURCE.HOMEGRAPH ||
        (raw.value?.googleHome?.id?.thirdPartyId?.idType?.startsWith('nest') === true &&
          ((raw.value.googleHome.type === 'action.devices.types.SENSOR' &&
            GOOGLE_HOME_HEATLINK_MODEL.test(raw.value.googleHome.hardware?.model ?? '') === true) ||
            (raw.value.googleHome.type === 'action.devices.types.THERMOSTAT' &&
              typeof raw.value.heatLinkInformation?.serialNumber === 'string' &&
              raw.value.heatLinkInformation.serialNumber.trim() !== '' &&
              raw.value.heatLinkInformation.serialNumber.trim().toUpperCase() !==
                raw.value.technicalInformation?.serialNumber?.trim?.().toUpperCase()))) !== true)
  ) {
    return;
  }
  let source = raw.source === DATA_SOURCE.HOMEGRAPH ? 'googlehome' : 'google';
  // Resolve the same home relationship used by runtime mapping, within this
  // account/source view. Discovery needs its name for inherited exclusions.
  let homeUUID =
    typeof raw.value.structureId === 'string' ? getResourceKey(raw.connection, raw.source, raw.value.structureId, 'STRUCTURE') : undefined;
  let context = createMappingContext(rawData, objectKey, { [source]: raw }, { homeUUID });
  return buildDeviceIdentity(HEATLINK_FIELD_MAP, context, deviceType);
}
