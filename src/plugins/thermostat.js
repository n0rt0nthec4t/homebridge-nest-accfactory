// Nest Thermostat - HomeKit integration
// Part of homebridge-nest-accfactory
//
// Maps thermostat state and capabilities to HomeKit heating/cooling, fan and
// optional humidity services, with Eve history/schedules and external automation
// hooks. Services and permitted settings follow reported device capabilities.
//
// THERMOSTAT_FIELD_MAP normalises source-specific modes, targets and linked sensor
// state. Eco presentation uses HomeKit-compatible modes; sensor selection and its
// readings must remain tied to the selected account and data source.
//
// Mark Hulskamp
'use strict';

// Define node.js modules
import path from 'node:path';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

// Define our modules
import { resolveDeviceOptions } from '../config.js';
import HomeKitDevice from '../HomeKitDevice.js';
import {
  getResourceKey,
  processSoftwareVersion,
  scaleValue,
  adjustTemperature,
  parseDurationToSeconds,
  buildDeviceDescription,
} from '../utils.js';
import { buildMappedObject, createMappingContext, normaliseSourceContext } from '../translator.js';
import { buildDeviceIdentity } from '../devices.js';

// Define constants
import {
  DATA_SOURCE,
  RESOURCE_KIND,
  THERMOSTAT_MIN_TEMPERATURE,
  THERMOSTAT_MAX_TEMPERATURE,
  LOW_BATTERY_LEVEL,
  PROTOBUF_RESOURCES,
  DAYS_OF_WEEK_FULL,
  DAYS_OF_WEEK_SHORT,
  __dirname,
  DEVICE_TYPE,
  FAN_DURATION_TIMES,
  CUSTOM_CHARACTERISTIC_UUID,
} from '../consts.js';

// HomeGraph revision suffixes require a dot boundary to avoid matching unrelated families.
// The 2020 thermostat uses replaceable AAA cells and a different voltage range.
const THERMOSTAT_MODELS = [
  {
    pattern: /^NEST_THERMOSTAT_3_DISPLAY_WITH_HEAT_LINK(?:\.|$)/,
    name: 'Learning Thermostat (3rd gen, EU/UK)',
    rechargeable: true,
    voltage: [3.6, 4.0],
  },
  {
    pattern: /^(?:nest\.resource\.(?:NestLearningThermostat3(?:v2)?Resource|NestAmber2DisplayResource)$|NEST_THERMOSTAT_3_DISPLAY(?:\.|$))/,
    name: 'Learning Thermostat (3rd gen)',
    rechargeable: true,
    voltage: [3.6, 4.0],
  },
  {
    pattern: /^google\.resource\.GoogleBismuth1Resource$/,
    name: 'Learning Thermostat (4th gen)',
    rechargeable: true,
    voltage: [3.6, 4.0],
  },
  {
    pattern: /^(?:nest\.resource\.(?:NestOnyxResource|NestAgateDisplayResource)$|NEST_THERMOSTAT_E_DISPLAY(?:\.|$))/,
    name: 'Thermostat E (1st gen)',
    rechargeable: true,
    voltage: [3.6, 4.0],
  },
  {
    pattern: /^google\.resource\.GoogleZirconium1Resource$/,
    name: 'Thermostat (2020)',
    rechargeable: false,
    voltage: [2.9, 3.2],
  },
];

function thermostatModel(raw) {
  let id = raw.source === DATA_SOURCE.HOMEGRAPH ? raw.value.technicalInformation?.model : raw.value.device_info?.typeName;
  return THERMOSTAT_MODELS.find(({ pattern }) => pattern.test(id) === true);
}

export default class NestThermostat extends HomeKitDevice {
  static TYPE = DEVICE_TYPE.THERMOSTAT;
  static VERSION = '2026.12.15'; // Code version

  thermostatService = undefined;
  batteryService = undefined;
  humidityService = undefined;
  fanService = undefined; // Fan control
  humidifierDehumidifierService = undefined; // humidifier & dehumidifier control
  #external = {}; // External module functions

  // Class functions
  async onAdd() {
    // Pre-0.4.0 cleanup
    // Remove legacy occupancy sensor from Thermostat accessory
    this.accessory.services
      .filter((service) => service.UUID === this.hap.Service.OccupancySensor.UUID)
      .forEach((service) => {
        this.removeService(service);
      });
    // End of pre-0.4.0 cleanup

    // Setup the thermostat service if not already present on the accessory, and link it to the Eve app if configured to do so
    this.thermostatService = this.addService(this.hap.Service.Thermostat, '', 1, {
      primary: true,
      history: { messages: this.message.bind(this) },
    });

    // Fix for coding error with versions below 2025.08.20 where fan specific characteristics were added directly to the thermostat service
    // Thanks to @gizmotronic for raising this issue
    this.removeCharacteristic(this.thermostatService, this.hap.Characteristic.RotationSpeed);
    this.removeCharacteristic(this.thermostatService, this.hap.Characteristic.Active);

    // Setup set characteristics

    // Report whether the thermostat is online.
    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.StatusActive);

    // Report and control whether the thermostat's internal sensor supplies its control temperature.
    this.addCharacteristic(
      this.thermostatService,
      {
        name: 'Active Temperature Sensor',
        uuid: CUSTOM_CHARACTERISTIC_UUID.ACTIVE_TEMPERATURE_SENSOR,
        props: { format: this.hap.Formats.BOOL, perms: [this.hap.Perms.PAIRED_READ, this.hap.Perms.PAIRED_WRITE, this.hap.Perms.NOTIFY] },
      },
      {
        onGet: () => (this.deviceData.active_rcs_sensor ?? '') === '',
        onSet: async (value) => {
          // Off cannot identify a replacement remote sensor; select that sensor directly instead.
          if (value !== true) {
            throw new this.hap.HapStatusError(this.hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
          }
          await this.set({ uuid: this.deviceData.nest_google_device_uuid, active_sensor: true });
        },
      },
    );

    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.StatusFault);

    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.LockPhysicalControls, {
      onSet: async (value) => {
        // HAP applies the control lock only after the device accepts the request.
        await this.set({
          uuid: this.deviceData.nest_google_device_uuid,
          temperature_lock: value === this.hap.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED,
        });

        this?.log?.info?.(
          'Setting Childlock on "%s" to "%s"',
          this.deviceData.description,
          value === this.hap.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED ? 'Enabled' : 'Disabled',
        );
      },
      onGet: () => {
        return this.deviceData.temperature_lock === true
          ? this.hap.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED
          : this.hap.Characteristic.LockPhysicalControls.CONTROL_LOCK_DISABLED;
      },
    });

    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.CurrentRelativeHumidity, {
      onGet: () => {
        return Number.isFinite(Number(this.deviceData.current_humidity)) === true ? Number(this.deviceData.current_humidity) : null;
      },
    });

    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.TemperatureDisplayUnits, {
      onSet: async (value) => {
        let unit = value === this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS ? 'C' : 'F';

        // HAP commits the characteristic only after the unit change is accepted.
        await this.set({
          uuid: this.deviceData.nest_google_device_uuid,
          temperature_scale: unit,
        });

        this?.log?.info?.('Set temperature units on thermostat "%s" to "%s"', this.deviceData.description, unit === 'C' ? '°C' : '°F');
      },
      onGet: () => {
        return this.deviceData.temperature_scale.toUpperCase() === 'C'
          ? this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS
          : this.hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT;
      },
    });

    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.CurrentTemperature, {
      props: { minStep: 0.5 },
      onGet: () => {
        return Number.isFinite(Number(this.deviceData.current_temperature)) === true ? Number(this.deviceData.current_temperature) : null;
      },
    });

    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.TargetTemperature, {
      props: {
        minStep: 0.5,
        minValue: THERMOSTAT_MIN_TEMPERATURE,
        maxValue: THERMOSTAT_MAX_TEMPERATURE,
      },
      // The shared helper applies bounds before validating this instance's initial value.
      initialValue: this.getTemperature(this.hap.Characteristic.TargetTemperature) ?? THERMOSTAT_MIN_TEMPERATURE,
      onSet: (value) => {
        return this.setTemperature(this.hap.Characteristic.TargetTemperature, value);
      },
      onGet: () => {
        return this.getTemperature(
          this.hap.Characteristic.TargetTemperature,
          this.thermostatService.getCharacteristic(this.hap.Characteristic.TargetTemperature).value,
        );
      },
    });

    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.CoolingThresholdTemperature, {
      props: {
        minStep: 0.5,
        minValue: THERMOSTAT_MIN_TEMPERATURE,
        maxValue: THERMOSTAT_MAX_TEMPERATURE,
      },
      initialValue: this.getTemperature(this.hap.Characteristic.CoolingThresholdTemperature) ?? THERMOSTAT_MAX_TEMPERATURE,
      onSet: (value) => {
        return this.setTemperature(this.hap.Characteristic.CoolingThresholdTemperature, value);
      },
      onGet: () => {
        return this.getTemperature(
          this.hap.Characteristic.CoolingThresholdTemperature,
          this.thermostatService.getCharacteristic(this.hap.Characteristic.CoolingThresholdTemperature).value,
        );
      },
    });

    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.HeatingThresholdTemperature, {
      props: {
        minStep: 0.5,
        minValue: THERMOSTAT_MIN_TEMPERATURE,
        maxValue: THERMOSTAT_MAX_TEMPERATURE,
      },
      initialValue: this.getTemperature(this.hap.Characteristic.HeatingThresholdTemperature) ?? THERMOSTAT_MIN_TEMPERATURE,
      onSet: (value) => {
        return this.setTemperature(this.hap.Characteristic.HeatingThresholdTemperature, value);
      },
      onGet: () => {
        return this.getTemperature(
          this.hap.Characteristic.HeatingThresholdTemperature,
          this.thermostatService.getCharacteristic(this.hap.Characteristic.HeatingThresholdTemperature).value,
        );
      },
    });

    this.addCharacteristic(this.thermostatService, this.hap.Characteristic.TargetHeatingCoolingState, {
      props: {
        validValues:
          this.deviceData?.can_cool === true && this.deviceData?.can_heat === true
            ? [
                this.hap.Characteristic.TargetHeatingCoolingState.OFF,
                this.hap.Characteristic.TargetHeatingCoolingState.HEAT,
                this.hap.Characteristic.TargetHeatingCoolingState.COOL,
                this.hap.Characteristic.TargetHeatingCoolingState.AUTO,
              ]
            : this.deviceData?.can_heat === true
              ? [this.hap.Characteristic.TargetHeatingCoolingState.OFF, this.hap.Characteristic.TargetHeatingCoolingState.HEAT]
              : this.deviceData?.can_cool === true
                ? [this.hap.Characteristic.TargetHeatingCoolingState.OFF, this.hap.Characteristic.TargetHeatingCoolingState.COOL]
                : [this.hap.Characteristic.TargetHeatingCoolingState.OFF],
      },
      onSet: (value) => {
        return this.setMode(value);
      },
      onGet: () => {
        return this.getMode();
      },
    });

    if (this.deviceData?.has_air_filter === true) {
      // We have the capability for an air filter, so setup filter change characterisitc
      this.addCharacteristic(this.thermostatService, this.hap.Characteristic.FilterChangeIndication);
    }
    if (this.deviceData?.has_air_filter === false) {
      // No longer configured to have an air filter, so remove characteristic from the accessory
      this.removeCharacteristic(this.thermostatService, this.hap.Characteristic.FilterChangeIndication);
    }

    // Setup battery service if not already present on the accessory
    this.batteryService = this.addService(this.hap.Service.Battery, '', 1, { hidden: true });
    this.thermostatService.addLinkedService(this.batteryService);

    // Setup fan service if supported by the thermostat and not already present on the accessory
    if (this.deviceData?.has_fan === true) {
      this.#setupFan();
    }
    if (this.deviceData?.has_fan === false) {
      // No longer have a Fan configured and service present, so removed it
      this.fanService = this.accessory.getService(this.hap.Service.Fanv2);
      if (this.fanService !== undefined) {
        this.removeService(this.fanService);
      }
      this.fanService = undefined;
    }

    // Setup humidifier & dehumidifier service if supported by the thermostat and not already present on the accessory
    if (this.deviceData?.has_humidifier === true || this.deviceData?.has_dehumidifier === true) {
      this.#setupHumidifierDehumidifier(this.deviceData?.has_humidifier, this.deviceData?.has_dehumidifier);
    }
    if (this.deviceData?.has_humidifier === false && this.deviceData?.has_dehumidifier === false) {
      // No longer have a dehumidifier or humidifier configured and service present, so removed it
      this.humidifierDehumidifierService = this.accessory.getService(this.hap.Service.HumidifierDehumidifier);
      if (this.humidifierDehumidifierService !== undefined) {
        this.removeService(this.humidifierDehumidifierService);
      }
      this.humidifierDehumidifierService = undefined;
    }

    // Setup humidity service if configured to be separate and not already present on the accessory
    if (this.deviceData?.humiditySensor === true) {
      this.humidityService = this.addService(this.hap.Service.HumiditySensor, '', 1);
      this.thermostatService.addLinkedService(this.humidityService);

      this.addCharacteristic(this.humidityService, this.hap.Characteristic.CurrentRelativeHumidity, {
        onGet: () => {
          return Number.isFinite(Number(this.deviceData.current_humidity)) === true ? Number(this.deviceData.current_humidity) : null;
        },
      });
    }
    if (this.deviceData?.humiditySensor === false) {
      // No longer have a separate humidity sensor configure and service present, so removed it
      this.humidityService = this.accessory.getService(this.hap.Service.HumiditySensor);
      if (this.humidityService !== undefined) {
        this.removeService(this.humidityService);
      }
      this.humidityService = undefined;
    }

    // Eco control via custom characteristic
    this.addCharacteristic(
      this.thermostatService,
      {
        name: 'Eco Mode',
        uuid: CUSTOM_CHARACTERISTIC_UUID.ECO_MODE,
        props: { format: this.hap.Formats.BOOL, perms: [this.hap.Perms.PAIRED_READ, this.hap.Perms.PAIRED_WRITE, this.hap.Perms.NOTIFY] },
      },
      {
        onGet: () => {
          return ['MANUAL', 'AUTO', 'ECO'].includes(this.deviceData.eco_mode?.toUpperCase?.()) === true;
        },
        onSet: async (value) => {
          await this.set({ uuid: this.deviceData.nest_google_device_uuid, eco_mode: value === true ? 'manual' : 'off' });
          if (this.deviceData.logThermostatEvents === true) {
            this?.log?.info?.('HomeKit requested Eco mode "%s" on "%s"', value === true ? 'On' : 'Off', this.deviceData.description);
          }
        },
      },
    );

    // Load external module if configured
    // Supports flexible functions: cool, heat, fan, dehumidifier, humidifier, off
    // This is undocumented as it's for my specific use case
    this.#external = await this.#loadExternalModule(this.deviceData?.external, [
      'cool',
      'heat',
      'fan',
      'dehumidifier',
      'humidifier',
      'off',
    ]);
    if (this.#external !== undefined && Object.keys(this.#external).length > 0) {
      this.postSetupDetail('Using external module with modes ' + Object.keys(this.#external).join(', '));
    } else if (this.#external !== undefined) {
      // Module loaded but provided no valid functions
      this?.log?.warn?.('External module configured but provides no recognised functions');
    }

    // Extra setup details for output
    this.humidityService !== undefined && this.postSetupDetail('Separate humidity sensor');
  }

  onRemove() {
    this.removeService(this.thermostatService);
    this.removeService(this.batteryService);
    this.removeService(this.humidityService);
    this.removeService(this.fanService);
    this.removeService(this.humidifierDehumidifierService);
    this.thermostatService = undefined;
    this.batteryService = undefined;
    this.humidityService = undefined;
    this.fanService = undefined;
    this.humidifierDehumidifierService = undefined;
    this.#external = {};
  }

  async onUpdate(deviceData) {
    if (
      typeof deviceData !== 'object' ||
      deviceData?.constructor !== Object ||
      this.thermostatService === undefined ||
      this.batteryService === undefined
    ) {
      return;
    }

    let historyEntry = {};
    let temperatureScale = deviceData.temperature_scale?.toUpperCase?.() === 'F' ? 'F' : 'C';
    let hvacMode = typeof deviceData.hvac_mode === 'string' ? deviceData.hvac_mode.toUpperCase() : 'OFF';
    let previousHvacMode = typeof this.deviceData?.hvac_mode === 'string' ? this.deviceData.hvac_mode.toUpperCase() : 'OFF';
    let hvacState = typeof deviceData.hvac_state === 'string' ? deviceData.hvac_state.toUpperCase() : 'OFF';
    let previousHvacState = typeof this.deviceData?.hvac_state === 'string' ? this.deviceData.hvac_state.toUpperCase() : 'OFF';

    this.thermostatService.updateCharacteristic(
      this.hap.Characteristic.TemperatureDisplayUnits,
      temperatureScale === 'C'
        ? this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS
        : this.hap.Characteristic.TemperatureDisplayUnits.FAHRENHEIT,
    );

    if (deviceData.current_temperature !== undefined) {
      this.thermostatService.updateCharacteristic(this.hap.Characteristic.CurrentTemperature, deviceData.current_temperature);
    }

    // If thermostat isn't online or removed from base, report in HomeKit
    this.thermostatService.updateCharacteristic(
      this.hap.Characteristic.StatusFault,
      deviceData.online === true && deviceData.removed_from_base === false
        ? this.hap.Characteristic.StatusFault.NO_FAULT
        : this.hap.Characteristic.StatusFault.GENERAL_FAULT,
    );

    this.thermostatService.updateCharacteristic(
      this.hap.Characteristic.LockPhysicalControls,
      deviceData.temperature_lock === true
        ? this.hap.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED
        : this.hap.Characteristic.LockPhysicalControls.CONTROL_LOCK_DISABLED,
    );

    // Update air filter status if has been added
    if (this.thermostatService.testCharacteristic(this.hap.Characteristic.FilterChangeIndication) === true) {
      this.thermostatService.updateCharacteristic(
        this.hap.Characteristic.FilterChangeIndication,
        deviceData.has_air_filter === true && deviceData.filter_replacement_needed === true
          ? this.hap.Characteristic.FilterChangeIndication.CHANGE_FILTER
          : this.hap.Characteristic.FilterChangeIndication.FILTER_OK,
      );
    }

    this.thermostatService.updateCharacteristic(this.hap.Characteristic.StatusActive, deviceData.online === true);

    // Availability is reported separately through StatusFault; this indicates the selected control sensor.
    this.thermostatService.updateCharacteristic(
      this.hap.Characteristic.ActiveTemperatureSensor,
      (deviceData.active_rcs_sensor ?? '') === '',
    );

    // Update battery status
    if (deviceData.battery_level !== undefined) {
      this.batteryService.updateCharacteristic(this.hap.Characteristic.BatteryLevel, deviceData.battery_level);
      this.batteryService.updateCharacteristic(
        this.hap.Characteristic.StatusLowBattery,
        deviceData.battery_level > LOW_BATTERY_LEVEL
          ? this.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL
          : this.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW,
      );
    }

    if (deviceData.battery_rechargeable === false) {
      this.batteryService.updateCharacteristic(this.hap.Characteristic.ChargingState, this.hap.Characteristic.ChargingState.NOT_CHARGEABLE);
    } else if (typeof deviceData.battery_charging === 'boolean' || deviceData.battery_level !== this.deviceData.battery_level) {
      // Infer charging only when the battery level changes.
      let charging =
        deviceData.battery_charging ?? (deviceData.battery_level > this.deviceData.battery_level && this.deviceData.battery_level !== 0);
      this.batteryService.updateCharacteristic(
        this.hap.Characteristic.ChargingState,
        charging === true ? this.hap.Characteristic.ChargingState.CHARGING : this.hap.Characteristic.ChargingState.NOT_CHARGING,
      );
    }

    // Update separate humidity sensor if configured to do so
    if (this.humidityService !== undefined && deviceData.current_humidity !== undefined) {
      this.humidityService.updateCharacteristic(this.hap.Characteristic.CurrentRelativeHumidity, deviceData.current_humidity);
    }

    // Update humidity on thermostat
    if (deviceData.current_humidity !== undefined) {
      this.thermostatService.updateCharacteristic(this.hap.Characteristic.CurrentRelativeHumidity, deviceData.current_humidity);
    }

    // Update eco mode custom characteristic
    this.thermostatService.updateCharacteristic(
      this.hap.Characteristic.EcoMode,
      ['MANUAL', 'AUTO', 'ECO'].includes(deviceData.eco_mode?.toUpperCase?.()) === true,
    );

    // Check for fan setup change on thermostat
    if (deviceData.has_fan !== this.deviceData.has_fan) {
      if (deviceData.has_fan === true && this.deviceData.has_fan === false && this.fanService === undefined) {
        // Fan has been added
        this.#setupFan(deviceData);
      }
      if (deviceData.has_fan === false && this.deviceData.has_fan === true && this.fanService !== undefined) {
        // Fan has been removed
        this.removeService(this.fanService);
        this.fanService = undefined;
      }

      this?.log?.info?.(
        'Fan setup on thermostat "%s" has changed. Fan was %s',
        deviceData.description,
        this.fanService === undefined ? 'removed' : 'added',
      );
    }

    // Check for humidifier/dehumidifier setup change on thermostat
    if (deviceData.has_humidifier !== this.deviceData.has_humidifier || deviceData.has_dehumidifier !== this.deviceData.has_dehumidifier) {
      if (this.humidifierDehumidifierService === undefined) {
        // Service doesn't exist yet, create it if we have at least one capability
        if (deviceData.has_humidifier === true || deviceData.has_dehumidifier === true) {
          this.#setupHumidifierDehumidifier(deviceData.has_humidifier, deviceData.has_dehumidifier, deviceData);
        }
      } else {
        // Service exists, either adjust props or remove it
        if (deviceData.has_humidifier === true || deviceData.has_dehumidifier === true) {
          // Retain numeric zero (automatic mode) while excluding capabilities explicitly disabled with false.
          this.humidifierDehumidifierService.getCharacteristic(this.hap.Characteristic.TargetHumidifierDehumidifierState).setProps({
            validValues: [
              deviceData.has_humidifier === true &&
                deviceData.has_dehumidifier === true &&
                this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER_OR_DEHUMIDIFIER,
              deviceData.has_humidifier === true && this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER,
              deviceData.has_dehumidifier === true && this.hap.Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER,
            ].filter((mode) => mode !== false),
          });

          if (deviceData.has_humidifier === true) {
            this.#setupHumidifierThreshold(deviceData);
          } else if (
            this.humidifierDehumidifierService.testCharacteristic(this.hap.Characteristic.RelativeHumidityHumidifierThreshold) === true
          ) {
            this.removeCharacteristic(this.humidifierDehumidifierService, this.hap.Characteristic.RelativeHumidityHumidifierThreshold);
          }

          if (deviceData.has_dehumidifier === true) {
            this.#setupDehumidifierThreshold(deviceData);
          } else if (
            this.humidifierDehumidifierService.testCharacteristic(this.hap.Characteristic.RelativeHumidityDehumidifierThreshold) === true
          ) {
            this.removeCharacteristic(this.humidifierDehumidifierService, this.hap.Characteristic.RelativeHumidityDehumidifierThreshold);
          }

          this.humidifierDehumidifierService.updateCharacteristic(
            this.hap.Characteristic.TargetHumidifierDehumidifierState,
            deviceData.has_humidifier === true && deviceData.has_dehumidifier === true
              ? this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER_OR_DEHUMIDIFIER
              : deviceData.has_humidifier === true
                ? this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER
                : this.hap.Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER,
          );
        } else {
          // Both capabilities removed, so remove the service
          this.removeService(this.humidifierDehumidifierService);
          this.humidifierDehumidifierService = undefined;
        }
      }

      this?.log?.info?.(
        'Humidity control setup on thermostat "%s" has changed: %s',
        deviceData.description,
        [
          deviceData.has_humidifier !== this.deviceData.has_humidifier &&
            'Humidifier ' + (deviceData.has_humidifier === true ? 'added' : 'removed'),
          deviceData.has_dehumidifier !== this.deviceData.has_dehumidifier &&
            'Dehumidifier ' + (deviceData.has_dehumidifier === true ? 'added' : 'removed'),
        ]
          .filter(Boolean)
          .join(', '),
      );
    }

    if (deviceData.can_cool !== this.deviceData.can_cool || deviceData.can_heat !== this.deviceData.can_heat) {
      // Heating and/cooling setup has changed on thermostat

      // Limit prop ranges
      if (deviceData.can_cool === false && deviceData.can_heat === true) {
        // Can heat only, so set values allowed for mode off/heat
        this.thermostatService.getCharacteristic(this.hap.Characteristic.TargetHeatingCoolingState).setProps({
          validValues: [this.hap.Characteristic.TargetHeatingCoolingState.OFF, this.hap.Characteristic.TargetHeatingCoolingState.HEAT],
        });
      }
      if (deviceData.can_cool === true && deviceData.can_heat === false) {
        // Can cool only
        this.thermostatService.getCharacteristic(this.hap.Characteristic.TargetHeatingCoolingState).setProps({
          validValues: [this.hap.Characteristic.TargetHeatingCoolingState.OFF, this.hap.Characteristic.TargetHeatingCoolingState.COOL],
        });
      }
      if (deviceData.can_cool === true && deviceData.can_heat === true) {
        // heat and cool
        this.thermostatService.getCharacteristic(this.hap.Characteristic.TargetHeatingCoolingState).setProps({
          validValues: [
            this.hap.Characteristic.TargetHeatingCoolingState.OFF,
            this.hap.Characteristic.TargetHeatingCoolingState.HEAT,
            this.hap.Characteristic.TargetHeatingCoolingState.COOL,
            this.hap.Characteristic.TargetHeatingCoolingState.AUTO,
          ],
        });
      }
      if (deviceData.can_cool === false && deviceData.can_heat === false) {
        // only off mode
        this.thermostatService.getCharacteristic(this.hap.Characteristic.TargetHeatingCoolingState).setProps({
          validValues: [this.hap.Characteristic.TargetHeatingCoolingState.OFF],
        });
      }

      this?.log?.info?.('Heating/cooling setup on thermostat on "%s" has changed', deviceData.description);
    }

    // Update current mode, temperatures and log any changes
    if (deviceData.target_temperature_low !== undefined && deviceData.target_temperature_low !== this.deviceData.target_temperature_low) {
      this.#logTemperatureChange(
        'Nest/Google',
        'heating',
        deviceData.target_temperature_low,
        hvacMode.includes('ECO') === true,
        temperatureScale,
      );
    }

    if (
      deviceData.target_temperature_high !== undefined &&
      deviceData.target_temperature_high !== this.deviceData.target_temperature_high
    ) {
      this.#logTemperatureChange(
        'Nest/Google',
        'cooling',
        deviceData.target_temperature_high,
        hvacMode.includes('ECO') === true,
        temperatureScale,
      );
    }

    if (hvacMode !== previousHvacMode) {
      this.#logModeChange('Nest/Google', deviceData.hvac_mode);
    }

    if (deviceData.can_heat === true && (hvacMode === 'HEAT' || hvacMode === 'ECOHEAT')) {
      // heating mode, either eco or normal
      if (deviceData.target_temperature_low !== undefined) {
        this.thermostatService.updateCharacteristic(this.hap.Characteristic.HeatingThresholdTemperature, deviceData.target_temperature_low);
        this.thermostatService.updateCharacteristic(this.hap.Characteristic.TargetTemperature, deviceData.target_temperature_low);
        historyEntry.target = { low: 0, high: deviceData.target_temperature_low };
      }

      this.thermostatService.updateCharacteristic(
        this.hap.Characteristic.TargetHeatingCoolingState,
        this.hap.Characteristic.TargetHeatingCoolingState.HEAT,
      );
    }

    if (deviceData.can_cool === true && (hvacMode === 'COOL' || hvacMode === 'ECOCOOL')) {
      // cooling mode, either eco or normal
      if (deviceData.target_temperature_high !== undefined) {
        this.thermostatService.updateCharacteristic(
          this.hap.Characteristic.CoolingThresholdTemperature,
          deviceData.target_temperature_high,
        );
        this.thermostatService.updateCharacteristic(this.hap.Characteristic.TargetTemperature, deviceData.target_temperature_high);
        historyEntry.target = { low: deviceData.target_temperature_high, high: 0 };
      }

      this.thermostatService.updateCharacteristic(
        this.hap.Characteristic.TargetHeatingCoolingState,
        this.hap.Characteristic.TargetHeatingCoolingState.COOL,
      );
    }

    if (deviceData.can_cool === true && deviceData.can_heat === true && (hvacMode === 'RANGE' || hvacMode === 'ECORANGE')) {
      // range mode, either eco or normal
      if (deviceData.target_temperature_low !== undefined) {
        this.thermostatService.updateCharacteristic(this.hap.Characteristic.HeatingThresholdTemperature, deviceData.target_temperature_low);
      }
      if (deviceData.target_temperature_high !== undefined) {
        this.thermostatService.updateCharacteristic(
          this.hap.Characteristic.CoolingThresholdTemperature,
          deviceData.target_temperature_high,
        );
      }
      if (deviceData.target_temperature !== undefined) {
        this.thermostatService.updateCharacteristic(this.hap.Characteristic.TargetTemperature, deviceData.target_temperature);
      }

      this.thermostatService.updateCharacteristic(
        this.hap.Characteristic.TargetHeatingCoolingState,
        this.hap.Characteristic.TargetHeatingCoolingState.AUTO,
      );
      historyEntry.target = { low: deviceData.target_temperature_low ?? 0, high: deviceData.target_temperature_high ?? 0 };
    }

    if (hvacMode === 'OFF') {
      // Switching off does not remove heating/cooling capabilities; always publish the reported target mode.
      if (deviceData.target_temperature !== undefined) {
        this.thermostatService.updateCharacteristic(this.hap.Characteristic.TargetTemperature, deviceData.target_temperature);
      }

      this.thermostatService.updateCharacteristic(
        this.hap.Characteristic.TargetHeatingCoolingState,
        this.hap.Characteristic.TargetHeatingCoolingState.OFF,
      );
      historyEntry.target = { low: 0, high: 0 };
    }

    // SET updates HomeKit's requested thresholds before the thermostat confirms them.
    // Compare the equipment's reported target independently of those optimistic values.
    // Await external controls in order; HomeKitDevice already serializes updates for this thermostat.
    if (hvacState === 'HEATING') {
      if (previousHvacState === 'COOLING' && typeof this.#external?.off === 'function') {
        await this.#external.off();
      }
      let target = deviceData.external_target ?? deviceData.target_temperature_low;
      let previous = this.deviceData.external_target ?? this.deviceData.target_temperature_low;
      if ((previousHvacState !== 'HEATING' || target !== previous) && typeof this.#external?.heat === 'function' && target !== undefined) {
        await this.#external.heat(target);
      }
      this.thermostatService.updateCharacteristic(
        this.hap.Characteristic.CurrentHeatingCoolingState,
        this.hap.Characteristic.CurrentHeatingCoolingState.HEAT,
      );
      historyEntry.status = 2;
    }

    if (hvacState === 'COOLING') {
      if (previousHvacState === 'HEATING' && typeof this.#external?.off === 'function') {
        await this.#external.off();
      }
      let target = deviceData.external_target ?? deviceData.target_temperature_high;
      let previous = this.deviceData.external_target ?? this.deviceData.target_temperature_high;
      if ((previousHvacState !== 'COOLING' || target !== previous) && typeof this.#external?.cool === 'function' && target !== undefined) {
        await this.#external.cool(target);
      }
      this.thermostatService.updateCharacteristic(
        this.hap.Characteristic.CurrentHeatingCoolingState,
        this.hap.Characteristic.CurrentHeatingCoolingState.COOL,
      );
      historyEntry.status = 1;
    }

    if (hvacState === 'OFF') {
      if (previousHvacState === 'COOLING' && typeof this.#external?.off === 'function') {
        await this.#external.off();
      }
      if (previousHvacState === 'HEATING' && typeof this.#external?.off === 'function') {
        await this.#external.off();
      }
      this.thermostatService.updateCharacteristic(
        this.hap.Characteristic.CurrentHeatingCoolingState,
        this.hap.Characteristic.CurrentHeatingCoolingState.OFF,
      );
      historyEntry.status = 0;
    }

    if (this.fanService !== undefined) {
      // fan status on or off
      if (this.deviceData.fan_state === false && deviceData.fan_state === true && typeof this.#external?.fan === 'function') {
        await this.#external.fan(0);
      }
      if (this.deviceData.fan_state === true && deviceData.fan_state === false && typeof this.#external?.off === 'function') {
        await this.#external.off();
      }

      if (deviceData.fan_max_speed > 1 && deviceData.fan_timer_speed !== undefined) {
        this.fanService.updateCharacteristic(
          this.hap.Characteristic.RotationSpeed,
          deviceData.fan_state === true ? (deviceData.fan_timer_speed / deviceData.fan_max_speed) * 100 : 0,
        );
      }

      this.fanService.updateCharacteristic(
        this.hap.Characteristic.Active,
        deviceData.fan_state === true ? this.hap.Characteristic.Active.ACTIVE : this.hap.Characteristic.Active.INACTIVE,
      );

      this.history(this.fanService, {
        status: deviceData.fan_state === true ? 1 : 0,
        temperature: deviceData.current_temperature,
        humidity: deviceData.current_humidity,
      });
    }

    if (this.humidifierDehumidifierService !== undefined) {
      // humidifier & dehumidifier status on or off
      if (
        this.deviceData.humidifier_state === false &&
        deviceData.humidifier_state === true &&
        typeof this.#external?.humidifier === 'function'
      ) {
        await this.#external.humidifier(0);
      }
      if (this.deviceData.humidifier_state === true && deviceData.humidifier_state === false && typeof this.#external?.off === 'function') {
        await this.#external.off();
      }
      if (
        this.deviceData.dehumidifier_state === false &&
        deviceData.dehumidifier_state === true &&
        typeof this.#external?.dehumidifier === 'function'
      ) {
        await this.#external.dehumidifier(0);
      }
      if (
        this.deviceData.dehumidifier_state === true &&
        deviceData.dehumidifier_state === false &&
        typeof this.#external?.off === 'function'
      ) {
        await this.#external.off();
      }

      this.humidifierDehumidifierService.updateCharacteristic(
        this.hap.Characteristic.Active,
        deviceData.humidifier_enabled === true || deviceData.dehumidifier_enabled === true
          ? this.hap.Characteristic.Active.ACTIVE
          : this.hap.Characteristic.Active.INACTIVE,
      );

      this.humidifierDehumidifierService.updateCharacteristic(
        this.hap.Characteristic.CurrentHumidifierDehumidifierState,
        deviceData.humidifier_state === true
          ? this.hap.Characteristic.CurrentHumidifierDehumidifierState.HUMIDIFYING
          : deviceData.dehumidifier_state === true
            ? this.hap.Characteristic.CurrentHumidifierDehumidifierState.DEHUMIDIFYING
            : deviceData.humidifier_enabled === true || deviceData.dehumidifier_enabled === true
              ? this.hap.Characteristic.CurrentHumidifierDehumidifierState.IDLE
              : this.hap.Characteristic.CurrentHumidifierDehumidifierState.INACTIVE,
      );

      // The configured mode follows enabled controls, independently of equipment activity.
      this.humidifierDehumidifierService.updateCharacteristic(
        this.hap.Characteristic.TargetHumidifierDehumidifierState,
        deviceData.humidifier_enabled === true && deviceData.dehumidifier_enabled === false
          ? this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER
          : deviceData.dehumidifier_enabled === true && deviceData.humidifier_enabled === false
            ? this.hap.Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER
            : deviceData.has_humidifier === true && deviceData.has_dehumidifier === true
              ? this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER_OR_DEHUMIDIFIER
              : deviceData.has_humidifier === true
                ? this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER
                : this.hap.Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER,
      );

      // Update humidity characteristics if available
      if (
        this.humidifierDehumidifierService.testCharacteristic(this.hap.Characteristic.CurrentRelativeHumidity) === true &&
        deviceData.current_humidity !== undefined
      ) {
        this.humidifierDehumidifierService.updateCharacteristic(
          this.hap.Characteristic.CurrentRelativeHumidity,
          deviceData.current_humidity,
        );
      }
      if (
        this.humidifierDehumidifierService.testCharacteristic(this.hap.Characteristic.RelativeHumidityHumidifierThreshold) === true &&
        deviceData.target_humidity_humidifier !== undefined
      ) {
        this.humidifierDehumidifierService.updateCharacteristic(
          this.hap.Characteristic.RelativeHumidityHumidifierThreshold,
          deviceData.target_humidity_humidifier,
        );
      }
      if (
        this.humidifierDehumidifierService.testCharacteristic(this.hap.Characteristic.RelativeHumidityDehumidifierThreshold) === true &&
        deviceData.target_humidity_dehumidifier !== undefined
      ) {
        this.humidifierDehumidifierService.updateCharacteristic(
          this.hap.Characteristic.RelativeHumidityDehumidifierThreshold,
          deviceData.target_humidity_dehumidifier,
        );
      }

      this.history(this.humidifierDehumidifierService, {
        status: deviceData.humidifier_state === true ? 1 : deviceData.dehumidifier_state === true ? 2 : 0,
        temperature: deviceData.current_temperature,
        humidity: deviceData.current_humidity,
      });
    }

    // Log thermostat metrics to history only if changed to previous recording
    this.history(this.thermostatService, {
      status: historyEntry.status,
      temperature: deviceData.current_temperature,
      target: historyEntry.target,
      humidity: deviceData.current_humidity,
    });

    // Update our internal data with properties Eve will need to process then Notify Eve App of device status changes if linked
    this.deviceData.online = deviceData.online;
    this.deviceData.removed_from_base = deviceData.removed_from_base;
    this.deviceData.vacation_mode = deviceData.vacation_mode;
    this.deviceData.hvac_mode = deviceData.hvac_mode;
    this.deviceData.schedules = deviceData.schedules;
    this.deviceData.schedule_mode = deviceData.schedule_mode;
    this.historyService?.updateEveHome?.(this.thermostatService);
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
      message.enableschedule = this.deviceData.schedule_mode === 'heat';
      message.attached = this.deviceData.online === true && this.deviceData.removed_from_base === false;
      message.vacation = this.deviceData.vacation_mode === true;
      message.programs = [];

      if (['HEAT', 'RANGE'].includes(this.deviceData.schedule_mode?.toUpperCase?.()) === true) {
        Object.entries(this.deviceData.schedules || {}).forEach(([day, entries]) => {
          let tempSchedule = [];
          let tempTemperatures = [];

          Object.values(entries || {}).forEach((schedule) => {
            if (schedule.entry_type === 'setpoint' && ['HEAT', 'RANGE'].includes(schedule.type)) {
              let temp = typeof schedule['temp-min'] === 'number' ? schedule['temp-min'] : schedule.temp;
              tempSchedule.push({ start: schedule.time, duration: 0, temperature: temp });
              tempTemperatures.push(temp);
            }
          });

          tempSchedule.sort((a, b) => a.start - b.start);

          let ecoTemp = tempTemperatures.length === 0 ? 0 : Math.min(...tempTemperatures);
          let comfortTemp = tempTemperatures.length === 0 ? 0 : Math.max(...tempTemperatures);

          let program = {
            id: parseInt(day),
            days:
              Number.isFinite(Number(day)) === true && DAYS_OF_WEEK_SHORT?.[day] !== undefined
                ? DAYS_OF_WEEK_SHORT[day].toLowerCase()
                : 'mon',
            schedule: [],
          };

          let lastTime = 86400;
          [...tempSchedule].reverse().forEach((entry) => {
            if (entry.temperature === comfortTemp) {
              program.schedule.push({
                start: entry.start,
                duration: lastTime - entry.start,
                ecotemp: ecoTemp,
                comforttemp: comfortTemp,
              });
            }
            lastTime = entry.start;
          });

          message.programs.push(program);
        });
      }

      return message;
    }

    if (type === HomeKitDevice?.EVEHOME?.SET) {
      if (typeof message?.vacation?.status === 'boolean') {
        return this.set({ uuid: this.deviceData.nest_google_device_uuid, vacation_mode: message.vacation.status });
      }

      if (typeof message?.programs === 'object') {
        // Future: convert to Nest format and apply via .set()
        // this.set({ uuid: ..., days: { ... } });
      }
    }
  }

  async setFan(fanState, speed) {
    let currentState = this.fanService.getCharacteristic(this.hap.Characteristic.Active).value;

    // If we have a rotation speed characteristic, use that get the current fan speed, otherwise we use the current fan state to determine
    let currentSpeed =
      this.fanService.testCharacteristic(this.hap.Characteristic.RotationSpeed) === true
        ? this.fanService.getCharacteristic(this.hap.Characteristic.RotationSpeed).value
        : currentState === this.hap.Characteristic.Active.ACTIVE
          ? 100
          : 0;

    if (fanState !== currentState || speed !== currentSpeed) {
      let isActive = fanState === this.hap.Characteristic.Active.ACTIVE;
      let scaledSpeed = Math.round((speed / 100) * this.deviceData.fan_max_speed);

      await this.set({
        uuid: this.deviceData.nest_google_device_uuid,
        fan_state: isActive,
        fan_duration: this.deviceData.fan_duration,
        fan_timer_speed: scaledSpeed,
      });

      // Helpers may update companion characteristics, but only after acceptance.
      this.fanService.updateCharacteristic(this.hap.Characteristic.Active, fanState);

      if (this.fanService.testCharacteristic(this.hap.Characteristic.RotationSpeed) === true) {
        this.fanService.updateCharacteristic(this.hap.Characteristic.RotationSpeed, speed);
      }

      this?.log?.info?.(
        'Set fan on thermostat "%s" to "%s"',
        this.deviceData.description,
        isActive
          ? 'On with fan speed of ' +
              speed +
              '%' +
              (this.deviceData.fan_duration > 0
                ? ' for ' +
                  (Math.floor(this.deviceData.fan_duration / 604800) > 0
                    ? Math.floor(this.deviceData.fan_duration / 604800) +
                      ' wk' +
                      (Math.floor(this.deviceData.fan_duration / 604800) > 1 ? 's ' : ' ')
                    : '') +
                  (Math.floor((this.deviceData.fan_duration % 604800) / 86400) > 0
                    ? Math.floor((this.deviceData.fan_duration % 604800) / 86400) +
                      ' day' +
                      (Math.floor((this.deviceData.fan_duration % 604800) / 86400) > 1 ? 's ' : ' ')
                    : '') +
                  (Math.floor((this.deviceData.fan_duration % 86400) / 3600) > 0
                    ? Math.floor((this.deviceData.fan_duration % 86400) / 3600) +
                      ' hr' +
                      (Math.floor((this.deviceData.fan_duration % 86400) / 3600) > 1 ? 's ' : ' ')
                    : '') +
                  (Math.floor((this.deviceData.fan_duration % 3600) / 60) > 0
                    ? Math.floor((this.deviceData.fan_duration % 3600) / 60) +
                      ' min' +
                      (Math.floor((this.deviceData.fan_duration % 3600) / 60) > 1 ? 's' : '')
                    : '')
                : '')
          : 'Off',
      );
    }
  }

  async setMode(thermostatMode) {
    let ecoActive = ['MANUAL', 'AUTO', 'ECO'].includes(this.deviceData.eco_mode?.toUpperCase?.()) === true;
    if (
      ecoActive !== true &&
      thermostatMode === this.thermostatService.getCharacteristic(this.hap.Characteristic.TargetHeatingCoolingState).value
    ) {
      return;
    }
    // Resolve Siri's Auto request to a supported mode on single-stage equipment.
    if (thermostatMode === this.hap.Characteristic.TargetHeatingCoolingState.HEAT && this.deviceData.can_heat === false) {
      thermostatMode = this.hap.Characteristic.TargetHeatingCoolingState.OFF;
    }
    if (thermostatMode === this.hap.Characteristic.TargetHeatingCoolingState.COOL && this.deviceData.can_cool === false) {
      thermostatMode = this.hap.Characteristic.TargetHeatingCoolingState.OFF;
    }
    if (thermostatMode === this.hap.Characteristic.TargetHeatingCoolingState.AUTO) {
      if (this.deviceData.can_cool === true && this.deviceData.can_heat === false) {
        thermostatMode = this.hap.Characteristic.TargetHeatingCoolingState.COOL;
      } else if (this.deviceData.can_cool === false && this.deviceData.can_heat === true) {
        thermostatMode = this.hap.Characteristic.TargetHeatingCoolingState.HEAT;
      } else if (this.deviceData.can_cool === false && this.deviceData.can_heat === false) {
        thermostatMode = this.hap.Characteristic.TargetHeatingCoolingState.OFF;
      }
    }
    let mode = ['off', 'heat', 'cool', 'range'][thermostatMode];
    if (mode === undefined) {
      throw new this.hap.HapStatusError(this.hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
    await this.set({
      uuid: this.deviceData.nest_google_device_uuid,
      ...(ecoActive === true ? { eco_mode: 'off' } : {}),
      hvac_mode: mode,
    });
    // Source updates own companion targets; cached Eco values must not be
    // published as normal targets after the mode command is acknowledged.
    this.thermostatService.updateCharacteristic(this.hap.Characteristic.TargetHeatingCoolingState, thermostatMode);
    this.#logModeChange('HomeKit', mode);
  }

  getMode() {
    // Determine the current target heating/cooling mode for HomeKit based on Nest hvac_mode.
    // Nest exposes a number of internal states such as ECOHEAT/ECOCOOL/ECORANGE which
    // should map to the same HomeKit modes as their non-eco equivalents.
    //
    // HomeKit only supports the following modes:
    //   OFF, HEAT, COOL, AUTO
    //
    // If the thermostat does not support heating or cooling, we force the mode to OFF.
    let currentMode = null;

    // Normalise hvac_mode to uppercase safely (can occasionally be undefined)
    let mode = this.deviceData.hvac_mode?.toUpperCase?.() ?? 'OFF';

    // Strip ECO prefix from Nest eco modes (ECOHEAT, ECOCOOL, ECORANGE)
    mode = mode.replace(/^ECO/, '');

    if (mode === 'HEAT') {
      // Heating mode
      currentMode = this.hap.Characteristic.TargetHeatingCoolingState.HEAT;
    }

    if (mode === 'COOL') {
      // Cooling mode
      currentMode = this.hap.Characteristic.TargetHeatingCoolingState.COOL;
    }

    if (mode === 'RANGE') {
      // Nest "range" mode means both heating and cooling thresholds are active
      currentMode = this.hap.Characteristic.TargetHeatingCoolingState.AUTO;
    }

    if (mode === 'OFF' || (this.deviceData.can_cool === false && this.deviceData.can_heat === false)) {
      // Thermostat is turned off or does not support heating/cooling
      currentMode = this.hap.Characteristic.TargetHeatingCoolingState.OFF;
    }

    return currentMode;
  }

  async setTemperature(characteristic, temperature) {
    if (typeof characteristic !== 'function' || typeof characteristic?.UUID !== 'string') {
      return;
    }

    if (Number.isFinite(temperature) !== true || temperature < THERMOSTAT_MIN_TEMPERATURE || temperature > THERMOSTAT_MAX_TEMPERATURE) {
      throw new this.hap.HapStatusError(this.hap.HAPStatus.INVALID_VALUE_IN_REQUEST);
    }
    let mode = this.thermostatService.getCharacteristic(this.hap.Characteristic.TargetHeatingCoolingState).value;
    let targetKey = undefined;
    let modeLabel = '';

    if (
      characteristic.UUID === this.hap.Characteristic.TargetTemperature.UUID &&
      mode !== this.hap.Characteristic.TargetHeatingCoolingState.AUTO
    ) {
      if (mode === this.hap.Characteristic.TargetHeatingCoolingState.HEAT) {
        targetKey = 'target_temperature_low';
        modeLabel = 'heating';
      } else if (mode === this.hap.Characteristic.TargetHeatingCoolingState.COOL) {
        targetKey = 'target_temperature_high';
        modeLabel = 'cooling';
      } else {
        targetKey = 'target_temperature';
        modeLabel = 'target';
      }
    } else if (
      characteristic.UUID === this.hap.Characteristic.HeatingThresholdTemperature.UUID &&
      mode === this.hap.Characteristic.TargetHeatingCoolingState.AUTO
    ) {
      targetKey = 'target_temperature_low';
      modeLabel = 'heating';
    } else if (
      characteristic.UUID === this.hap.Characteristic.CoolingThresholdTemperature.UUID &&
      mode === this.hap.Characteristic.TargetHeatingCoolingState.AUTO
    ) {
      targetKey = 'target_temperature_high';
      modeLabel = 'cooling';
    }

    let ecoActive = ['MANUAL', 'AUTO', 'ECO'].includes(this.deviceData.eco_mode?.toUpperCase?.()) === true;
    if (ecoActive === true && (mode === this.hap.Characteristic.TargetHeatingCoolingState.OFF || targetKey === undefined)) {
      // No active side (or a single target in Auto) cannot identify a normal
      // heating/cooling request. Leave Eco and its saved limits untouched.
      throw new this.hap.HapStatusError(this.hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
    }
    if (targetKey !== undefined) {
      let previousTemperature = this.deviceData[targetKey];
      try {
        await this.set({
          uuid: this.deviceData.nest_google_device_uuid,
          ...(ecoActive === true ? { eco_mode: 'off', hvac_mode: ['off', 'heat', 'cool', 'range'][mode] } : {}),
          [targetKey]: temperature,
        });
      } catch (error) {
        if (
          error instanceof AggregateError &&
          error.errors.length > 0 &&
          error.errors.every(
            (failure) => ['ERR_ECO_TEMPERATURE_READ_ONLY', 'ERR_THERMOSTAT_MODE_CONFLICT'].includes(failure?.code) === true,
          ) === true
        ) {
          throw new this.hap.HapStatusError(this.hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
        }
        throw error;
      }
      if (temperature !== previousTemperature) {
        this.#logTemperatureChange(
          'HomeKit',
          modeLabel,
          temperature,
          this.deviceData.hvac_mode?.toUpperCase?.().includes('ECO') === true,
          this.deviceData.temperature_scale?.toUpperCase?.() === 'F' ? 'F' : 'C',
        );
      }
    }
    this.thermostatService.updateCharacteristic(characteristic, temperature);
  }

  getTemperature(characteristic, fallback) {
    // Return the correct temperature value for the requested HomeKit characteristic.
    // Nest exposes three temperature targets:
    //   target_temperature        -> single heat/cool mode
    //   target_temperature_low    -> heating threshold (range mode)
    //   target_temperature_high   -> cooling threshold (range mode)
    //
    // HomeKit queries different characteristics depending on the thermostat mode,
    // so we return the appropriate value and fallback where needed.
    if (typeof characteristic !== 'function' || typeof characteristic?.UUID !== 'string') {
      return null;
    }

    // Read the same side that a single-mode HomeKit write updates. The
    // combined target can still hold the previous value until the cloud echo.
    let mode = this.deviceData.hvac_mode?.toLowerCase();
    let target =
      mode === 'cool' ? this.deviceData.target_temperature_high : mode === 'heat' ? this.deviceData.target_temperature_low : undefined;
    let currentTemperature = {
      [this.hap.Characteristic.TargetTemperature.UUID]:
        target ?? this.deviceData.target_temperature ?? this.deviceData.target_temperature_low ?? this.deviceData.target_temperature_high,

      // Heating threshold used in AUTO/RANGE mode.
      // Fallback to target_temperature if Nest did not provide a low value.
      [this.hap.Characteristic.HeatingThresholdTemperature.UUID]:
        this.deviceData.target_temperature_low ?? this.deviceData.target_temperature,

      // Cooling threshold used in AUTO/RANGE mode.
      // Fallback to target_temperature if Nest did not provide a high value.
      [this.hap.Characteristic.CoolingThresholdTemperature.UUID]:
        this.deviceData.target_temperature_high ?? this.deviceData.target_temperature,
    }[characteristic.UUID];

    // Off-mode discovery may omit every setpoint. Keep HomeKit's last value,
    // or its normal initial threshold, without inventing a cloud target.
    if (currentTemperature === undefined || currentTemperature === null || Number.isFinite(Number(currentTemperature)) === false) {
      currentTemperature = fallback;
      if (typeof currentTemperature !== 'number' || Number.isFinite(currentTemperature) === false) {
        currentTemperature =
          characteristic.UUID === this.hap.Characteristic.CoolingThresholdTemperature.UUID
            ? THERMOSTAT_MAX_TEMPERATURE
            : THERMOSTAT_MIN_TEMPERATURE;
      }
    }

    // Clamp temperature to HomeKit supported range
    currentTemperature = Math.min(Math.max(Number(currentTemperature), THERMOSTAT_MIN_TEMPERATURE), THERMOSTAT_MAX_TEMPERATURE);

    return currentTemperature;
  }

  async setHumidifierDehumidifierMode(state, mode) {
    if (this.humidifierDehumidifierService === undefined) {
      return;
    }

    let isActive = state === this.hap.Characteristic.Active.ACTIVE || state === true;
    let humidifier_enabled = false;
    let dehumidifier_enabled = false;
    let modeName = 'humidifier/dehumidifier';

    if (mode === this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER) {
      humidifier_enabled = isActive === true;
      modeName = 'humidifier';
    }

    if (mode === this.hap.Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER) {
      dehumidifier_enabled = isActive === true;
      modeName = 'dehumidifier';
    }

    if (mode === this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER_OR_DEHUMIDIFIER) {
      humidifier_enabled = isActive === true;
      dehumidifier_enabled = isActive === true;
      modeName = 'humidifier/dehumidifier';
    }

    if (this.deviceData.has_humidifier === true) {
      await this.set({
        uuid: this.deviceData.nest_google_device_uuid,
        humidifier_enabled,
      });
    }

    if (this.deviceData.has_dehumidifier === true) {
      await this.set({
        uuid: this.deviceData.nest_google_device_uuid,
        dehumidifier_enabled,
      });
    }

    // Both equipment requests must succeed before publishing the combined control state.
    this.humidifierDehumidifierService.updateCharacteristic(
      this.hap.Characteristic.Active,
      isActive === true ? this.hap.Characteristic.Active.ACTIVE : this.hap.Characteristic.Active.INACTIVE,
    );
    this.humidifierDehumidifierService.updateCharacteristic(this.hap.Characteristic.TargetHumidifierDehumidifierState, mode);

    let statusText =
      isActive === true
        ? mode === this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER
          ? '"On" with target humidity level of ' + Math.round(this.deviceData.target_humidity_humidifier) + '%'
          : mode === this.hap.Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER
            ? '"On" with target humidity level of ' + Math.round(this.deviceData.target_humidity_dehumidifier) + '%'
            : '"On" with humidity range of ' +
              Math.round(this.deviceData.target_humidity_humidifier) +
              '% to ' +
              Math.round(this.deviceData.target_humidity_dehumidifier) +
              '%'
        : '"Off"';

    this?.log?.info?.('Set %s on thermostat "%s" to %s', modeName, this.deviceData.description, statusText);
  }

  async setHumidifierDehumidifierThreshold(characteristic, value) {
    if (
      typeof characteristic !== 'function' ||
      typeof characteristic?.UUID !== 'string' ||
      this.humidifierDehumidifierService === undefined ||
      Number.isFinite(Number(value)) === false
    ) {
      return;
    }

    value = Number(value); // Ensure value is a number

    if (
      characteristic.UUID === this.hap.Characteristic.RelativeHumidityHumidifierThreshold.UUID &&
      this.deviceData.has_humidifier === true
    ) {
      await this.set({
        uuid: this.deviceData.nest_google_device_uuid,
        target_humidity_humidifier: value,
      });

      this.humidifierDehumidifierService.updateCharacteristic(this.hap.Characteristic.RelativeHumidityHumidifierThreshold, value);

      this?.log?.info?.('Set humidifier target humidity on thermostat "%s" to "%s%%"', this.deviceData.description, Math.round(value));
    }

    if (
      characteristic.UUID === this.hap.Characteristic.RelativeHumidityDehumidifierThreshold.UUID &&
      this.deviceData.has_dehumidifier === true
    ) {
      await this.set({
        uuid: this.deviceData.nest_google_device_uuid,
        target_humidity_dehumidifier: value,
      });

      this.humidifierDehumidifierService.updateCharacteristic(this.hap.Characteristic.RelativeHumidityDehumidifierThreshold, value);

      this?.log?.info?.('Set dehumidifier target humidity on thermostat "%s" to "%s%%"', this.deviceData.description, Math.round(value));
    }
  }

  #setupFan(deviceData = this.deviceData) {
    this.fanService = this.addService(this.hap.Service.Fanv2, '', 1);
    this.thermostatService.addLinkedService(this.fanService);

    this.addCharacteristic(this.fanService, this.hap.Characteristic.Active, {
      initialValue: deviceData.fan_state === true ? this.hap.Characteristic.Active.ACTIVE : this.hap.Characteristic.Active.INACTIVE,
      onSet: (value) =>
        this.setFan(
          value,
          value === this.hap.Characteristic.Active.ACTIVE ? (this.deviceData.fan_timer_speed / this.deviceData.fan_max_speed) * 100 : 0,
        ),
      onGet: () => {
        return this.deviceData.fan_state === true ? this.hap.Characteristic.Active.ACTIVE : this.hap.Characteristic.Active.INACTIVE;
      },
    });

    if (deviceData.fan_max_speed > 1) {
      this.addCharacteristic(this.fanService, this.hap.Characteristic.RotationSpeed, {
        props: { minStep: 100 / deviceData.fan_max_speed },
        initialValue: deviceData.fan_state === true ? (deviceData.fan_timer_speed / deviceData.fan_max_speed) * 100 : 0,
        onSet: (value) => this.setFan(value !== 0 ? this.hap.Characteristic.Active.ACTIVE : this.hap.Characteristic.Active.INACTIVE, value),
        onGet: () => {
          return this.deviceData.fan_state === true ? (this.deviceData.fan_timer_speed / this.deviceData.fan_max_speed) * 100 : 0;
        },
      });
    } else {
      // No rotation speed setting as we only support a single fan speed
      this.removeCharacteristic(this.fanService, this.hap.Characteristic.RotationSpeed);
    }
  }

  #setupHumidifierDehumidifier(hasHumidifier, hasDehumidifier, deviceData = this.deviceData) {
    this.humidifierDehumidifierService = this.addService(this.hap.Service.HumidifierDehumidifier, '', 1);
    this.thermostatService.addLinkedService(this.humidifierDehumidifierService);

    this.addCharacteristic(this.humidifierDehumidifierService, this.hap.Characteristic.Active, {
      initialValue:
        deviceData.humidifier_enabled === true || deviceData.dehumidifier_enabled === true
          ? this.hap.Characteristic.Active.ACTIVE
          : this.hap.Characteristic.Active.INACTIVE,
      onSet: (value) =>
        this.setHumidifierDehumidifierMode(
          value,
          this.humidifierDehumidifierService.getCharacteristic(this.hap.Characteristic.TargetHumidifierDehumidifierState).value,
        ),
      onGet: () => {
        return this.deviceData.humidifier_enabled === true || this.deviceData.dehumidifier_enabled === true
          ? this.hap.Characteristic.Active.ACTIVE
          : this.hap.Characteristic.Active.INACTIVE;
      },
    });

    this.addCharacteristic(this.humidifierDehumidifierService, this.hap.Characteristic.CurrentHumidifierDehumidifierState, {
      initialValue:
        deviceData.humidifier_state === true
          ? this.hap.Characteristic.CurrentHumidifierDehumidifierState.HUMIDIFYING
          : deviceData.dehumidifier_state === true
            ? this.hap.Characteristic.CurrentHumidifierDehumidifierState.DEHUMIDIFYING
            : deviceData.humidifier_enabled === true || deviceData.dehumidifier_enabled === true
              ? this.hap.Characteristic.CurrentHumidifierDehumidifierState.IDLE
              : this.hap.Characteristic.CurrentHumidifierDehumidifierState.INACTIVE,
      onGet: () => {
        if (this.deviceData.humidifier_state === true) {
          return this.hap.Characteristic.CurrentHumidifierDehumidifierState.HUMIDIFYING;
        }
        if (this.deviceData.dehumidifier_state === true) {
          return this.hap.Characteristic.CurrentHumidifierDehumidifierState.DEHUMIDIFYING;
        }

        return this.deviceData.humidifier_enabled === true || this.deviceData.dehumidifier_enabled === true
          ? this.hap.Characteristic.CurrentHumidifierDehumidifierState.IDLE
          : this.hap.Characteristic.CurrentHumidifierDehumidifierState.INACTIVE;
      },
    });

    // Automatic mode is numeric zero; filter only disabled capabilities rather than falsy values.
    this.addCharacteristic(this.humidifierDehumidifierService, this.hap.Characteristic.TargetHumidifierDehumidifierState, {
      props: {
        validValues: [
          hasHumidifier === true &&
            hasDehumidifier === true &&
            this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER_OR_DEHUMIDIFIER,
          hasHumidifier === true && this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER,
          hasDehumidifier === true && this.hap.Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER,
        ].filter((mode) => mode !== false),
      },
      initialValue:
        deviceData.humidifier_enabled === true && deviceData.dehumidifier_enabled === false
          ? this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER
          : deviceData.dehumidifier_enabled === true && deviceData.humidifier_enabled === false
            ? this.hap.Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER
            : hasHumidifier === true && hasDehumidifier === true
              ? this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER_OR_DEHUMIDIFIER
              : hasHumidifier === true
                ? this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER
                : this.hap.Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER,
      onSet: (value) =>
        this.setHumidifierDehumidifierMode(
          this.humidifierDehumidifierService.getCharacteristic(this.hap.Characteristic.Active).value,
          value,
        ),
      onGet: () => {
        let target_mode =
          this.deviceData.has_humidifier === true && this.deviceData.has_dehumidifier === true
            ? this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER_OR_DEHUMIDIFIER
            : this.deviceData.has_humidifier === true
              ? this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER
              : this.hap.Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER;
        if (this.deviceData.humidifier_enabled === true && this.deviceData.dehumidifier_enabled === false) {
          target_mode = this.hap.Characteristic.TargetHumidifierDehumidifierState.HUMIDIFIER;
        }
        if (this.deviceData.dehumidifier_enabled === true && this.deviceData.humidifier_enabled === false) {
          target_mode = this.hap.Characteristic.TargetHumidifierDehumidifierState.DEHUMIDIFIER;
        }

        return target_mode;
      },
    });

    if (hasHumidifier === true) {
      this.#setupHumidifierThreshold(deviceData);
    }

    if (hasDehumidifier === true) {
      this.#setupDehumidifierThreshold(deviceData);
    }

    this.addCharacteristic(this.humidifierDehumidifierService, this.hap.Characteristic.CurrentRelativeHumidity, {
      initialValue: Number.isFinite(Number(deviceData.current_humidity)) === true ? Number(deviceData.current_humidity) : null,
      onGet: () => {
        return Number.isFinite(Number(this.deviceData.current_humidity)) === true ? Number(this.deviceData.current_humidity) : null;
      },
    });
  }

  #setupHumidifierThreshold(deviceData = this.deviceData) {
    this.addCharacteristic(this.humidifierDehumidifierService, this.hap.Characteristic.RelativeHumidityHumidifierThreshold, {
      initialValue: Number.isFinite(deviceData.target_humidity_humidifier) === true ? deviceData.target_humidity_humidifier : undefined,
      onSet: (value) => {
        return this.setHumidifierDehumidifierThreshold(this.hap.Characteristic.RelativeHumidityHumidifierThreshold, value);
      },
      onGet: () => {
        if (Number.isFinite(this.deviceData.target_humidity_humidifier) !== true) {
          throw new Error('Humidifier target humidity is unavailable');
        }
        return this.deviceData.target_humidity_humidifier;
      },
    });
  }

  #setupDehumidifierThreshold(deviceData = this.deviceData) {
    this.addCharacteristic(this.humidifierDehumidifierService, this.hap.Characteristic.RelativeHumidityDehumidifierThreshold, {
      initialValue: Number.isFinite(deviceData.target_humidity_dehumidifier) === true ? deviceData.target_humidity_dehumidifier : undefined,
      onSet: (value) => {
        return this.setHumidifierDehumidifierThreshold(this.hap.Characteristic.RelativeHumidityDehumidifierThreshold, value);
      },
      onGet: () => {
        if (Number.isFinite(this.deviceData.target_humidity_dehumidifier) !== true) {
          throw new Error('Dehumidifier target humidity is unavailable');
        }
        return this.deviceData.target_humidity_dehumidifier;
      },
    });
  }

  async #loadExternalModule(module, expectedFunctions = []) {
    if (typeof module !== 'string' || module === '' || Array.isArray(expectedFunctions) === false) {
      return undefined;
    }

    // Helper to resolve a module path, defaulting to plugin dir and falling back from .mjs to .js
    let resolveModulePath = async (basePath) => {
      let isRelative = basePath.startsWith('./') === true || basePath.startsWith('../') === true;
      let isAbsolute = path.isAbsolute(basePath) === true;
      let resolvedBase = isAbsolute === true ? basePath : isRelative === true ? path.resolve(basePath) : path.resolve(__dirname, basePath);
      let finalPath = resolvedBase;

      if (path.extname(basePath) === '') {
        let mjsPath = resolvedBase + '.mjs';
        let jsPath = resolvedBase + '.js';

        try {
          await fs.access(mjsPath);
          finalPath = mjsPath;
        } catch {
          try {
            await fs.access(jsPath);
            finalPath = jsPath;
          } catch {
            finalPath = mjsPath;
          }
        }
      }

      return finalPath;
    };

    let loadedModule = undefined;

    try {
      let values = module.match(/"[^"]*"|'[^']*'|[^\s]+/g)?.map((value) => value.replace(/^["'](.*)["']$/, '$1')) || [];
      let modulePath = await resolveModulePath(values[0]);
      let externalModule = await import(pathToFileURL(modulePath).href);

      if (typeof externalModule?.default === 'function') {
        let moduleExports = externalModule.default(this.log, [values[1], this.deviceData.description, ...values.slice(2)]);
        loadedModule = {};
        for (let name of expectedFunctions) {
          let command = moduleExports?.[name];
          if (typeof command !== 'function') {
            continue;
          }
          loadedModule[name] = (...args) => {
            // Log the attempt before dispatch, including calls that throw or never resolve.
            // Only the numeric control value is public, never module paths or setup arguments.
            let value = Number.isFinite(args[0]) === true ? args[0] : '';
            this.log?.debug?.('Calling external module for "%s" - %s(%s)', this.deviceData.description, name, value);
            return command.apply(loadedModule, args);
          };
        }

        if (Object.keys(loadedModule).length === 0) {
          loadedModule = undefined;
        }
      }
      // eslint-disable-next-line no-unused-vars
    } catch (error) {
      let shortName =
        typeof module === 'string'
          ? module
              .trim()
              .match(/"[^"]*"|'[^']*'|[^\s]+/)?.[0]
              ?.replace(/^["'](.*)["']$/, '$1')
          : '';
      this?.log?.warn?.('Failed to load external module "%s" for thermostat "%s"', shortName, this.deviceData.description);
    }

    return loadedModule;
  }

  #logTemperatureChange(source, modeLabel, temperature, isEco, scale) {
    // Routine events are opt-in at every source; debug mode must not bypass this preference.
    if (this.deviceData.logThermostatEvents !== true || Number.isFinite(Number(temperature)) !== true) {
      return;
    }

    temperature = Number(temperature);
    let unitScale = typeof scale === 'string' ? scale.toUpperCase() : this.deviceData.temperature_scale?.toUpperCase?.();
    let tempDisplay = (unitScale === 'F' ? (temperature * 9) / 5 + 32 : temperature).toFixed(1);
    let tempUnit = unitScale === 'F' ? '°F' : '°C';
    let target = modeLabel.toLowerCase() === 'target' ? 'target temperature' : modeLabel.toLowerCase() + ' target';
    if (isEco === true) {
      target = 'Eco ' + target;
    }
    if (source === 'HomeKit') {
      this?.log?.info?.('HomeKit requested a %s of "%s %s" on "%s"', target, tempDisplay, tempUnit, this.deviceData.description);
    } else {
      target = target.charAt(0).toUpperCase() + target.slice(1);
      this?.log?.info?.('%s on "%s" was changed to "%s %s"', target, this.deviceData.description, tempDisplay, tempUnit);
    }
  }

  #logModeChange(source, modeLabel) {
    if (this.deviceData.logThermostatEvents !== true || typeof modeLabel !== 'string' || modeLabel.trim() === '') {
      return;
    }

    // Command acceptance is a request, while cloud reports do not identify who changed it.
    modeLabel = modeLabel.charAt(0).toUpperCase() + modeLabel.slice(1).toLowerCase();
    modeLabel =
      { range: 'Heat/Cool', ecoheat: 'Eco Heat', ecocool: 'Eco Cool', ecorange: 'Eco Heat/Cool' }[modeLabel.toLowerCase()] ?? modeLabel;
    if (source === 'HomeKit') {
      this?.log?.info?.('HomeKit requested "%s" mode on "%s"', modeLabel, this.deviceData.description);
    } else {
      this?.log?.info?.('"%s" mode was set on "%s"', modeLabel, this.deviceData.description);
    }
  }
}

// Thermostat field translation map
// Maps raw source data -> normalised thermostat device fields
// - fields: top-level raw fields this mapping depends on (for delta updates)
// - related: top-level raw fields on related objects this mapping depends on
// - translate: converts raw -> final normalised value
const THERMOSTAT_FIELD_MAP = {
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

  // Naming / descriptive fields
  model: {
    required: true,
    google: {
      fields: ['device_info'],
      translate: ({ model }) => model?.name ?? 'Thermostat (unknown)',
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['technicalInformation', 'googleHome'],
      translate: ({ model, raw }) => model?.name ?? raw.value.googleHome?.hardware?.model,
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

  // Core environmental / status fields
  current_humidity: {
    google: {
      fields: ['current_humidity'],
      translate: ({ raw }) =>
        Number.isFinite(Number(raw?.value?.current_humidity?.humidityValue?.humidity?.value)) === true
          ? Number(raw.value.current_humidity.humidityValue.humidity.value)
          : undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['temperatureSetting.ambientAirHumidity'],
      translate: ({ raw }) => {
        let humidity = raw.value['temperatureSetting.ambientAirHumidity']?.number;
        return typeof humidity === 'number' && humidity >= 0 && humidity <= 1 ? Math.round(humidity * 100) : undefined;
      },
    },
  },

  temperature_scale: {
    required: true,
    google: {
      fields: ['display_settings'],
      translate: ({ raw }) => (raw?.value?.display_settings?.temperatureScale === 'TEMPERATURE_SCALE_F' ? 'F' : 'C'),
    },
    prefer: 'googlehome',
    googlehome: {
      // Preserve the Celsius default when discovery has no unit attribute.
      fields: ['attributes.temperatureSetting.temperatureUnit', 'googleHome'],
      translate: ({ raw }) => (raw.value['attributes.temperatureSetting.temperatureUnit']?.text === 'F' ? 'F' : 'C'),
    },
  },

  removed_from_base: {
    google: {
      fields: ['display'],
      translate: ({ raw }) =>
        Array.isArray(raw?.value?.display?.thermostatState) === true && raw.value.display.thermostatState.includes('bpd') === true,
    },
  },

  backplate_temperature: {
    google: {
      fields: ['backplate_temperature'],
      translate: ({ raw }) =>
        Number.isFinite(Number(raw?.value?.backplate_temperature?.temperatureValue?.temperature?.value)) === true
          ? adjustTemperature(Number(raw.value.backplate_temperature.temperatureValue.temperature.value), 'C', 'C', true)
          : undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['temperatureSetting.backplateAmbientAirTemperatureC'],
      translate: ({ raw }) =>
        typeof raw.value['temperatureSetting.backplateAmbientAirTemperatureC']?.number === 'number' &&
        Number.isFinite(raw.value['temperatureSetting.backplateAmbientAirTemperatureC'].number) === true
          ? adjustTemperature(raw.value['temperatureSetting.backplateAmbientAirTemperatureC'].number, 'C', 'C', true)
          : undefined,
    },
  },

  current_temperature: {
    google: {
      fields: ['current_temperature'],
      translate: ({ raw }) =>
        Number.isFinite(Number(raw?.value?.current_temperature?.temperatureValue?.temperature?.value)) === true
          ? adjustTemperature(Number(raw.value.current_temperature.temperatureValue.temperature.value), 'C', 'C', true)
          : undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['temperatureSetting.ambientAirTemperatureC'],
      translate: ({ raw }) =>
        typeof raw.value['temperatureSetting.ambientAirTemperatureC']?.number === 'number' &&
        Number.isFinite(raw.value['temperatureSetting.ambientAirTemperatureC'].number) === true
          ? adjustTemperature(raw.value['temperatureSetting.ambientAirTemperatureC'].number, 'C', 'C', true)
          : undefined,
    },
  },

  battery_charging: {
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
      fields: ['battery_voltage', 'device_info'],
      translate: ({ model, raw }) => {
        let voltage = Number(raw.value.battery_voltage?.batteryValue?.batteryVoltage?.value);
        if (model === undefined || Number.isFinite(voltage) === false) {
          return undefined;
        }
        let [empty, full] = model.voltage;
        return Math.round(scaleValue(voltage, empty, full, 0, 100));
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

        // Use the same coarse estimates as temperature sensors when Google only
        // reports qualitative capacity. Missing or unknown capacity stays unknown.
        let capacity = raw.value['charging.descriptiveCapacityRemaining']?.text;
        let levels = { full: 100, high: 75, medium: 50, low: LOW_BATTERY_LEVEL, critically_low: Math.floor(LOW_BATTERY_LEVEL / 2) };
        return Object.hasOwn(levels, capacity) === true ? levels[capacity] : undefined;
      },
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

  leaf: {
    google: {
      fields: ['leaf'],
      translate: ({ raw }) => raw?.value?.leaf?.active === true,
    },
  },

  can_cool: {
    google: {
      fields: ['hvac_equipment_capabilities'],
      translate: ({ raw }) =>
        raw?.value?.hvac_equipment_capabilities?.hasStage1Cool === true ||
        raw?.value?.hvac_equipment_capabilities?.hasStage2Cool === true ||
        raw?.value?.hvac_equipment_capabilities?.hasStage3Cool === true,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['attributes.temperatureSetting.availableThermostatModes'],
      translate: ({ modes }) => (Array.isArray(modes) === true ? modes.includes('cool') : undefined),
    },
  },

  can_heat: {
    google: {
      fields: ['hvac_equipment_capabilities'],
      translate: ({ raw }) =>
        raw?.value?.hvac_equipment_capabilities?.hasStage1Heat === true ||
        raw?.value?.hvac_equipment_capabilities?.hasStage2Heat === true ||
        raw?.value?.hvac_equipment_capabilities?.hasStage3Heat === true,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['attributes.temperatureSetting.availableThermostatModes'],
      translate: ({ modes }) => (Array.isArray(modes) === true ? modes.includes('heat') : undefined),
    },
  },

  temperature_lock: {
    google: {
      fields: ['temperature_lock_settings'],
      translate: ({ raw }) => raw?.value?.temperature_lock_settings?.enabled === true,
    },
  },

  temperature_lock_pin_hash: {
    google: {
      fields: ['temperature_lock_settings'],
      translate: ({ raw }) => (raw?.value?.temperature_lock_settings?.enabled === true ? raw.value.temperature_lock_settings.pinHash : ''),
    },
  },

  away: {
    google: {
      fields: ['structure_mode'],
      translate: ({ raw }) => raw?.value?.structure_mode?.structureMode === 'STRUCTURE_MODE_AWAY',
    },
  },

  vacation_mode: {
    google: {
      fields: ['structure_mode'],
      translate: ({ raw }) => raw?.value?.structure_mode?.structureMode === 'STRUCTURE_MODE_VACATION',
    },
  },

  has_humidifier: {
    google: {
      fields: ['hvac_equipment_capabilities'],
      translate: ({ raw }) => raw?.value?.hvac_equipment_capabilities?.hasHumidifier === true,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['humiditySettings'],
      translate: ({ raw }) =>
        ['humidifier', 'dehumidifier', 'none'].includes(raw.value.humiditySettings?.type) === true
          ? raw.value.humiditySettings?.type === 'humidifier'
          : undefined,
    },
  },

  has_dehumidifier: {
    google: {
      fields: ['hvac_equipment_capabilities'],
      translate: ({ raw }) => raw?.value?.hvac_equipment_capabilities?.hasDehumidifier === true,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['humiditySettings'],
      translate: ({ raw }) =>
        ['humidifier', 'dehumidifier', 'none'].includes(raw.value.humiditySettings?.type) === true
          ? raw.value.humiditySettings?.type === 'dehumidifier'
          : undefined,
    },
  },

  has_fan: {
    google: {
      fields: ['fan_control_capabilities'],
      translate: ({ raw }) =>
        typeof raw?.value?.fan_control_capabilities?.maxAvailableSpeed === 'string' &&
        raw.value.fan_control_capabilities.maxAvailableSpeed !== 'FAN_SPEED_SETTING_OFF',
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['attributes.fanSpeed.availableFanSpeeds'],
      translate: ({ fanSpeeds }) => (Array.isArray(fanSpeeds) === true ? fanSpeeds.some((speed) => /^S[1-3]$/.test(speed)) : undefined),
    },
  },

  fan_state: {
    google: {
      fields: ['fan_control_settings'],
      translate: ({ raw }) =>
        Number.isFinite(Number(raw?.value?.fan_control_settings?.timerEnd?.seconds)) === true &&
        Number(raw.value.fan_control_settings.timerEnd.seconds) > 0,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['fanSettings.fanTimerEndTimestampSec'],
      translate: ({ raw }) =>
        typeof raw.value['fanSettings.fanTimerEndTimestampSec']?.number === 'number'
          ? raw.value['fanSettings.fanTimerEndTimestampSec'].number > Date.now() / 1000
          : undefined,
    },
  },

  fan_timer_speed: {
    google: {
      fields: ['fan_control_settings'],
      translate: ({ raw }) =>
        raw?.value?.fan_control_settings?.timerSpeed?.includes?.('FAN_SPEED_SETTING_STAGE') === true &&
        Number.isFinite(Number(raw.value.fan_control_settings.timerSpeed.split('FAN_SPEED_SETTING_STAGE')[1])) === true
          ? Number(raw.value.fan_control_settings.timerSpeed.split('FAN_SPEED_SETTING_STAGE')[1])
          : undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['fanSpeed.currentFanSpeedSetting'],
      translate: ({ raw }) => {
        let speed = raw.value['fanSpeed.currentFanSpeedSetting']?.text;
        return speed === 'OFF' ? 0 : /^S[1-3]$/.test(speed ?? '') === true ? Number(speed.slice(1)) : undefined;
      },
    },
  },

  fan_max_speed: {
    google: {
      fields: ['fan_control_capabilities'],
      translate: ({ raw }) =>
        raw?.value?.fan_control_capabilities?.maxAvailableSpeed?.includes?.('FAN_SPEED_SETTING_STAGE') === true &&
        Number.isFinite(Number(raw.value.fan_control_capabilities.maxAvailableSpeed.split('FAN_SPEED_SETTING_STAGE')[1])) === true
          ? Number(raw.value.fan_control_capabilities.maxAvailableSpeed.split('FAN_SPEED_SETTING_STAGE')[1])
          : undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['attributes.fanSpeed.availableFanSpeeds'],
      translate: ({ fanSpeeds }) =>
        Array.isArray(fanSpeeds) === true
          ? Math.max(0, ...fanSpeeds.filter((speed) => /^S[1-3]$/.test(speed)).map((speed) => Number(speed.slice(1))))
          : undefined,
    },
  },

  fan_duration: {
    google: {
      fields: ['fan_control_settings'],
      translate: ({ raw }) =>
        Number.isFinite(Number(raw?.value?.fan_control_settings?.timerDuration?.seconds)) === true
          ? Number(raw.value.fan_control_settings.timerDuration.seconds)
          : undefined,
    },
    prefer: 'googlehome',
    googlehome: { fields: [], translate: () => 900 },
  },

  target_humidity_humidifier: {
    google: {
      fields: ['humidity_control_settings', 'hvac_equipment_capabilities'],
      translate: ({ raw }) => {
        let settings = raw?.value?.humidity_control_settings;
        let target = settings?.humidifierTargetHumidity?.value;
        // A shared target belongs to the only configured humidity control.
        // Separate populated targets take precedence; empty messages do not.
        if (
          target === undefined &&
          raw?.value?.hvac_equipment_capabilities?.hasHumidifier === true &&
          raw.value.hvac_equipment_capabilities.hasDehumidifier !== true
        ) {
          target = settings?.targetHumidity?.value;
        }
        return Number.isFinite(target) === true && target >= 0 && target <= 100 ? target : undefined;
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['humiditySettings'],
      translate: ({ raw }) => (raw.value.humiditySettings?.type === 'humidifier' ? raw.value.humiditySettings.target : undefined),
    },
  },

  humidifier_enabled: {
    google: {
      fields: ['humidity_control_settings', 'hvac_equipment_capabilities'],
      translate: ({ raw }) => {
        let settings = raw?.value?.humidity_control_settings;
        let target = settings?.humidifierTargetHumidity;
        if (
          target?.value === undefined &&
          raw?.value?.hvac_equipment_capabilities?.hasHumidifier === true &&
          raw.value.hvac_equipment_capabilities.hasDehumidifier !== true
        ) {
          target = settings?.targetHumidity;
        }
        // An omitted proto3 enabled scalar is false; an absent target is unknown.
        return Number.isFinite(target?.value) === true && target.value >= 0 && target.value <= 100 ? target.enabled === true : undefined;
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['humiditySettings'],
      translate: ({ raw }) => (raw.value.humiditySettings?.type === 'humidifier' ? raw.value.humiditySettings.enabled : undefined),
    },
  },

  target_humidity_dehumidifier: {
    google: {
      fields: ['humidity_control_settings', 'hvac_equipment_capabilities'],
      translate: ({ raw }) => {
        let settings = raw?.value?.humidity_control_settings;
        let target = settings?.dehumidifierTargetHumidity?.value;
        // A shared target belongs to the only configured humidity control.
        // Separate populated targets take precedence; empty messages do not.
        if (
          target === undefined &&
          raw?.value?.hvac_equipment_capabilities?.hasDehumidifier === true &&
          raw.value.hvac_equipment_capabilities.hasHumidifier !== true
        ) {
          target = settings?.targetHumidity?.value;
        }
        return Number.isFinite(target) === true && target >= 0 && target <= 100 ? target : undefined;
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['humiditySettings'],
      translate: ({ raw }) => (raw.value.humiditySettings?.type === 'dehumidifier' ? raw.value.humiditySettings.target : undefined),
    },
  },

  dehumidifier_enabled: {
    google: {
      fields: ['humidity_control_settings', 'hvac_equipment_capabilities'],
      translate: ({ raw }) => {
        let settings = raw?.value?.humidity_control_settings;
        let target = settings?.dehumidifierTargetHumidity;
        if (
          target?.value === undefined &&
          raw?.value?.hvac_equipment_capabilities?.hasDehumidifier === true &&
          raw.value.hvac_equipment_capabilities.hasHumidifier !== true
        ) {
          target = settings?.targetHumidity;
        }
        // An omitted proto3 enabled scalar is false; an absent target is unknown.
        return Number.isFinite(target?.value) === true && target.value >= 0 && target.value <= 100 ? target.enabled === true : undefined;
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['humiditySettings'],
      translate: ({ raw }) => (raw.value.humiditySettings?.type === 'dehumidifier' ? raw.value.humiditySettings.enabled : undefined),
    },
  },

  humidifier_state: {
    google: {
      fields: ['hvac_control'],
      translate: ({ raw }) => raw?.value?.hvac_control?.hvacState?.humidifierActive === true,
    },
  },

  dehumidifier_state: {
    google: {
      fields: ['hvac_control'],
      translate: ({ raw }) => raw?.value?.hvac_control?.hvacState?.dehumidifierActive === true,
    },
  },

  has_air_filter: {
    google: {
      fields: ['hvac_equipment_capabilities'],
      translate: ({ raw }) => raw?.value?.hvac_equipment_capabilities?.hasAirFilter === true,
    },
  },

  filter_replacement_needed: {
    google: {
      fields: ['filter_reminder'],
      translate: ({ raw }) => raw?.value?.filter_reminder?.filterReplacementNeeded?.value === true,
    },
  },

  // HVAC mode / setpoint fields
  eco_mode: {
    google: {
      fields: ['eco_mode_state'],
      translate: ({ raw }) => {
        switch (raw?.value?.eco_mode_state?.ecoMode) {
          case 'ECO_MODE_INACTIVE':
            return 'off';
          case 'ECO_MODE_MANUAL_ECO':
            return 'manual';
          case 'ECO_MODE_AUTO_ECO':
            return 'auto';
          default:
            return 'unknown';
        }
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['temperatureSetting.mode'],
      translate: ({ raw }) => {
        // Foyer identifies active Eco without distinguishing manual from automatic Eco.
        let mode = raw.value['temperatureSetting.mode']?.text;
        return mode === 'eco' ? 'eco' : ['off', 'heat', 'cool', 'heatcool', 'on'].includes(mode) === true ? 'off' : undefined;
      },
    },
  },

  hvac_mode: {
    google: {
      fields: ['target_temperature_settings', 'eco_mode_state', 'eco_mode_settings'],
      translate: ({ raw }) => {
        let mode =
          raw?.value?.target_temperature_settings?.enabled?.value === true &&
          raw?.value?.target_temperature_settings?.targetTemperature?.setpointType !== undefined
            ? raw.value.target_temperature_settings.targetTemperature.setpointType.split('SET_POINT_TYPE_')[1].toLowerCase()
            : 'off';

        if (['ECO_MODE_MANUAL_ECO', 'ECO_MODE_AUTO_ECO'].includes(raw?.value?.eco_mode_state?.ecoMode) === true) {
          if (
            raw?.value?.eco_mode_settings?.ecoTemperatureHeat?.enabled === true &&
            raw?.value?.eco_mode_settings?.ecoTemperatureCool?.enabled !== true
          ) {
            return 'ecoheat';
          }
          if (
            raw?.value?.eco_mode_settings?.ecoTemperatureHeat?.enabled !== true &&
            raw?.value?.eco_mode_settings?.ecoTemperatureCool?.enabled === true
          ) {
            return 'ecocool';
          }
          if (
            raw?.value?.eco_mode_settings?.ecoTemperatureHeat?.enabled === true &&
            raw?.value?.eco_mode_settings?.ecoTemperatureCool?.enabled === true
          ) {
            return 'ecorange';
          }
          // Both disabled means no Eco heating/cooling demand; retain Eco state
          // separately instead of displaying the suspended normal target mode.
          if (
            raw?.value?.eco_mode_settings?.ecoTemperatureHeat?.enabled === false &&
            raw?.value?.eco_mode_settings?.ecoTemperatureCool?.enabled === false
          ) {
            return 'off';
          }
        }

        return mode;
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: [
        'temperatureSetting.mode',
        'temperatureSetting.thermostatTemperatureSetpointLowC',
        'temperatureSetting.thermostatTemperatureSetpointHighC',
        'attributes.temperatureSetting.availableThermostatModes',
      ],
      translate: ({ temperatureSetting, modes }) => {
        let state = temperatureSetting;
        let mode = state?.mode?.text;
        // Generic On does not identify a heat/cool system; use its declared modes.
        if (mode === 'on') {
          return modes?.includes('heatcool') === true
            ? 'range'
            : modes?.includes('heat') === true
              ? 'heat'
              : modes?.includes('cool') === true
                ? 'cool'
                : undefined;
        }
        if (mode === 'eco') {
          let heat = typeof state.thermostatTemperatureSetpointLowC?.number === 'number';
          let cool = typeof state.thermostatTemperatureSetpointHighC?.number === 'number';
          // Both stored limits may exist on equipment with only one operating mode.
          if (heat === true && cool === true) {
            return modes?.includes('heatcool') === true
              ? 'ecorange'
              : modes?.includes('heat') === true
                ? 'ecoheat'
                : modes?.includes('cool') === true
                  ? 'ecocool'
                  : undefined;
          }
          return heat === true ? 'ecoheat' : cool === true ? 'ecocool' : 'off';
        }
        return mode === 'heatcool' ? 'range' : ['off', 'heat', 'cool'].includes(mode) === true ? mode : undefined;
      },
    },
  },

  target_temperature_low: {
    google: {
      fields: ['target_temperature_settings', 'eco_mode_state', 'eco_mode_settings'],
      translate: ({ raw }) => {
        let value = undefined;

        if (Number.isFinite(Number(raw?.value?.target_temperature_settings?.targetTemperature?.heatingTarget?.value)) === true) {
          value = Number(raw.value.target_temperature_settings.targetTemperature.heatingTarget.value);
        }

        // Disabled Eco limits remain stored by Nest but are not active targets.
        if (
          ['ECO_MODE_MANUAL_ECO', 'ECO_MODE_AUTO_ECO'].includes(raw?.value?.eco_mode_state?.ecoMode) === true &&
          raw?.value?.eco_mode_settings?.ecoTemperatureHeat?.enabled === true
        ) {
          if (Number.isFinite(Number(raw?.value?.eco_mode_settings?.ecoTemperatureHeat?.value?.value)) === true) {
            value = Number(raw.value.eco_mode_settings.ecoTemperatureHeat.value.value);
          }
        }

        return value !== undefined ? adjustTemperature(value, 'C', 'C', true) : undefined;
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: [
        'temperatureSetting.mode',
        'temperatureSetting.thermostatTemperatureSetpointC',
        'temperatureSetting.thermostatTemperatureSetpointLowC',
      ],
      translate: ({ temperatureSetting }) => {
        let state = temperatureSetting;
        let temperature =
          state?.mode?.text === 'heat' ? state.thermostatTemperatureSetpointC?.number : state?.thermostatTemperatureSetpointLowC?.number;
        return typeof temperature === 'number' && Number.isFinite(temperature) === true
          ? adjustTemperature(temperature, 'C', 'C', true)
          : undefined;
      },
    },
  },

  target_temperature_high: {
    google: {
      fields: ['target_temperature_settings', 'eco_mode_state', 'eco_mode_settings'],
      translate: ({ raw }) => {
        let value = undefined;

        if (Number.isFinite(Number(raw?.value?.target_temperature_settings?.targetTemperature?.coolingTarget?.value)) === true) {
          value = Number(raw.value.target_temperature_settings.targetTemperature.coolingTarget.value);
        }

        if (
          ['ECO_MODE_MANUAL_ECO', 'ECO_MODE_AUTO_ECO'].includes(raw?.value?.eco_mode_state?.ecoMode) === true &&
          raw?.value?.eco_mode_settings?.ecoTemperatureCool?.enabled === true
        ) {
          if (Number.isFinite(Number(raw?.value?.eco_mode_settings?.ecoTemperatureCool?.value?.value)) === true) {
            value = Number(raw.value.eco_mode_settings.ecoTemperatureCool.value.value);
          }
        }

        return value !== undefined ? adjustTemperature(value, 'C', 'C', true) : undefined;
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: [
        'temperatureSetting.mode',
        'temperatureSetting.thermostatTemperatureSetpointC',
        'temperatureSetting.thermostatTemperatureSetpointHighC',
      ],
      translate: ({ temperatureSetting }) => {
        let state = temperatureSetting;
        let temperature =
          state?.mode?.text === 'cool' ? state.thermostatTemperatureSetpointC?.number : state?.thermostatTemperatureSetpointHighC?.number;
        return typeof temperature === 'number' && Number.isFinite(temperature) === true
          ? adjustTemperature(temperature, 'C', 'C', true)
          : undefined;
      },
    },
  },

  target_temperature: {
    google: {
      fields: ['target_temperature_settings', 'eco_mode_state', 'eco_mode_settings'],
      translate: ({ raw }) => {
        let value = undefined;
        let setpointType = raw?.value?.target_temperature_settings?.targetTemperature?.setpointType;

        if (
          setpointType === 'SET_POINT_TYPE_COOL' &&
          Number.isFinite(Number(raw?.value?.target_temperature_settings?.targetTemperature?.coolingTarget?.value)) === true
        ) {
          value = Number(raw.value.target_temperature_settings.targetTemperature.coolingTarget.value);
        }

        if (
          setpointType === 'SET_POINT_TYPE_HEAT' &&
          Number.isFinite(Number(raw?.value?.target_temperature_settings?.targetTemperature?.heatingTarget?.value)) === true
        ) {
          value = Number(raw.value.target_temperature_settings.targetTemperature.heatingTarget.value);
        }

        if (
          setpointType === 'SET_POINT_TYPE_RANGE' &&
          Number.isFinite(Number(raw?.value?.target_temperature_settings?.targetTemperature?.coolingTarget?.value)) === true &&
          Number.isFinite(Number(raw?.value?.target_temperature_settings?.targetTemperature?.heatingTarget?.value)) === true
        ) {
          value =
            (Number(raw.value.target_temperature_settings.targetTemperature.coolingTarget.value) +
              Number(raw.value.target_temperature_settings.targetTemperature.heatingTarget.value)) *
            0.5;
        }

        if (['ECO_MODE_MANUAL_ECO', 'ECO_MODE_AUTO_ECO'].includes(raw?.value?.eco_mode_state?.ecoMode) === true) {
          if (
            raw?.value?.eco_mode_settings?.ecoTemperatureHeat?.enabled === true &&
            raw?.value?.eco_mode_settings?.ecoTemperatureCool?.enabled !== true &&
            Number.isFinite(Number(raw?.value?.eco_mode_settings?.ecoTemperatureHeat?.value?.value)) === true
          ) {
            value = Number(raw.value.eco_mode_settings.ecoTemperatureHeat.value.value);
          }
          if (
            raw?.value?.eco_mode_settings?.ecoTemperatureHeat?.enabled !== true &&
            raw?.value?.eco_mode_settings?.ecoTemperatureCool?.enabled === true &&
            Number.isFinite(Number(raw?.value?.eco_mode_settings?.ecoTemperatureCool?.value?.value)) === true
          ) {
            value = Number(raw.value.eco_mode_settings.ecoTemperatureCool.value.value);
          }
          if (
            raw?.value?.eco_mode_settings?.ecoTemperatureHeat?.enabled === true &&
            raw?.value?.eco_mode_settings?.ecoTemperatureCool?.enabled === true &&
            Number.isFinite(Number(raw?.value?.eco_mode_settings?.ecoTemperatureHeat?.value?.value)) === true &&
            Number.isFinite(Number(raw?.value?.eco_mode_settings?.ecoTemperatureCool?.value?.value)) === true
          ) {
            value =
              (Number(raw.value.eco_mode_settings.ecoTemperatureCool.value.value) +
                Number(raw.value.eco_mode_settings.ecoTemperatureHeat.value.value)) *
              0.5;
          }
        }

        return value !== undefined ? adjustTemperature(value, 'C', 'C', true) : undefined;
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: [
        'temperatureSetting.mode',
        'temperatureSetting.thermostatTemperatureSetpointC',
        'temperatureSetting.thermostatTemperatureSetpointLowC',
        'temperatureSetting.thermostatTemperatureSetpointHighC',
        'attributes.temperatureSetting.availableThermostatModes',
      ],
      translate: ({ temperatureSetting, modes }) => {
        let state = temperatureSetting;
        let single = state?.thermostatTemperatureSetpointC?.number;
        let low = state?.thermostatTemperatureSetpointLowC?.number;
        let high = state?.thermostatTemperatureSetpointHighC?.number;
        // Without a single setpoint, dual limits follow the effective equipment mode.
        let mode = state?.mode?.text;
        let heatOnly =
          mode === 'heat' ||
          (['on', 'eco'].includes(mode) === true && modes?.includes('heatcool') !== true && modes?.includes('heat') === true);
        let coolOnly =
          mode === 'cool' ||
          (['on', 'eco'].includes(mode) === true &&
            modes?.includes('heatcool') !== true &&
            modes?.includes('heat') !== true &&
            modes?.includes('cool') === true);
        let target =
          typeof single === 'number'
            ? single
            : typeof low === 'number' && typeof high === 'number'
              ? heatOnly === true
                ? low
                : coolOnly === true
                  ? high
                  : (low + high) / 2
              : typeof low === 'number'
                ? low
                : high;
        return typeof target === 'number' && Number.isFinite(target) === true ? adjustTemperature(target, 'C', 'C', true) : undefined;
      },
    },
  },

  hvac_state: {
    google: {
      fields: ['hvac_control'],
      translate: ({ raw }) => {
        let state = 'off';

        if (
          raw?.value?.hvac_control?.hvacState?.coolStage1Active === true ||
          raw?.value?.hvac_control?.hvacState?.coolStage2Active === true ||
          raw?.value?.hvac_control?.hvacState?.coolStage3Active === true
        ) {
          state = 'cooling';
        }
        if (
          raw?.value?.hvac_control?.hvacState?.heatStage1Active === true ||
          raw?.value?.hvac_control?.hvacState?.heatStage2Active === true ||
          raw?.value?.hvac_control?.hvacState?.heatStage3Active === true ||
          raw?.value?.hvac_control?.hvacState?.alternateHeatStage1Active === true ||
          raw?.value?.hvac_control?.hvacState?.alternateHeatStage2Active === true ||
          raw?.value?.hvac_control?.hvacState?.auxiliaryHeatActive === true ||
          raw?.value?.hvac_control?.hvacState?.emergencyHeatActive === true
        ) {
          state = 'heating';
        }

        return state;
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['temperatureSetting.activeThermostatMode'],
      translate: ({ raw }) => {
        let state = raw.value['temperatureSetting.activeThermostatMode']?.text;
        return state === 'heat' ? 'heating' : state === 'cool' ? 'cooling' : state === 'none' ? 'off' : undefined;
      },
    },
  },

  // RCS / remote comfort sensor fields
  active_rcs_sensor: {
    merge: ({ values, context }) => (context.sources.googlehome !== undefined ? values.googlehome : values.google),
    // Sensor references (including the empty built-in ID) belong to the selected API.
    google: {
      fields: ['remote_comfort_sensing_settings'],
      translate: ({ raw }) =>
        raw?.value?.remote_comfort_sensing_settings?.activeRcsSelection?.activeRcsSensor !== undefined
          ? raw.value.remote_comfort_sensing_settings.activeRcsSelection.activeRcsSensor.resourceId
          : undefined,
    },
    prefer: 'googlehome',
    googlehome: {
      fields: [
        'googleHome',
        'structureId',
        'temperatureSetting.activeThermostatTemperatureSensors',
        'temperatureSetting.knownThermostatTemperatureSensors',
      ],
      related: ['googleHome', 'structureId'],
      translate: ({ activeSensor }) => activeSensor,
    },
  },

  // Sensor references and their temperature must share the selected API/account.
  linked_rcs_sensors: {
    merge: ({ values, context }) => (context.sources.googlehome !== undefined ? values.googlehome : values.google),
    google: {
      fields: ['remote_comfort_sensing_settings'],
      translate: ({ raw }) => {
        let sensors = [];

        if (Array.isArray(raw?.value?.remote_comfort_sensing_settings?.associatedRcsSensors) === true) {
          raw.value.remote_comfort_sensing_settings.associatedRcsSensors.forEach((sensor) => {
            sensors.push(sensor.deviceId.resourceId);
          });
        }

        return sensors;
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['structureId', 'temperatureSetting.knownThermostatTemperatureSensors'],
      related: ['structureId'],
      translate: ({ linkedSensors }) => linkedSensors,
    },
  },

  active_rcs_sensor_temperature: {
    merge: ({ values, context }) => (context.sources.googlehome !== undefined ? values.googlehome : values.google),
    google: {
      fields: ['remote_comfort_sensing_settings'],
      translate: ({ value, rawData }) => {
        let activeSensor = value?.remote_comfort_sensing_settings?.activeRcsSelection?.activeRcsSensor?.resourceId;

        if (typeof activeSensor === 'string' && activeSensor !== '') {
          let sensor = rawData?.[activeSensor];

          if (typeof sensor?.value === 'object' && Number.isFinite(Number(sensor?.value?.currentTemperature?.value)) === true) {
            return adjustTemperature(Number(sensor.value.currentTemperature.value), 'C', 'C', true);
          }
        }

        return undefined;
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: [
        'googleHome',
        'structureId',
        'temperatureSetting.activeThermostatTemperatureSensors',
        'temperatureSetting.knownThermostatTemperatureSensors',
      ],
      related: ['googleHome', 'structureId', 'temperatureSetting.ambientAirTemperatureC'],
      translate: ({ rawData, activeSensor }) => {
        let temperature = rawData[activeSensor]?.value?.['temperatureSetting.ambientAirTemperatureC']?.number;
        return typeof temperature === 'number' && Number.isFinite(temperature) === true
          ? adjustTemperature(temperature, 'C', 'C', true)
          : undefined;
      },
    },
  },

  // Schedule fields
  schedule_mode: {
    google: {
      fields: ['target_temperature_settings'],
      translate: ({ raw }) =>
        typeof raw?.value?.target_temperature_settings?.targetTemperature?.setpointType === 'string' &&
        raw.value.target_temperature_settings.targetTemperature.setpointType.split('SET_POINT_TYPE_')[1].toLowerCase() !== 'off'
          ? raw.value.target_temperature_settings.targetTemperature.setpointType.split('SET_POINT_TYPE_')[1].toLowerCase()
          : '',
    },
  },

  schedules: {
    google: {
      fields: ['target_temperature_settings', 'heat_schedule_settings', 'cool_schedule_settings', 'range_schedule_settings'],
      translate: ({ raw }) => {
        let schedules = {};
        let scheduleMode =
          typeof raw?.value?.target_temperature_settings?.targetTemperature?.setpointType === 'string' &&
          raw.value.target_temperature_settings.targetTemperature.setpointType.split('SET_POINT_TYPE_')[1].toLowerCase() !== 'off'
            ? raw.value.target_temperature_settings.targetTemperature.setpointType.split('SET_POINT_TYPE_')[1].toLowerCase()
            : '';

        if (
          raw?.value?.[scheduleMode + '_schedule_settings']?.setpoints !== undefined &&
          raw?.value?.[scheduleMode + '_schedule_settings']?.type === 'SET_POINT_SCHEDULE_TYPE_' + scheduleMode.toUpperCase()
        ) {
          Object.values(raw.value[scheduleMode + '_schedule_settings'].setpoints).forEach((schedule) => {
            if (schedule?.dayOfWeek !== undefined) {
              let dayofWeekIndex = DAYS_OF_WEEK_FULL.indexOf(schedule.dayOfWeek.split('DAY_OF_WEEK_')[1]);

              if (schedules?.[dayofWeekIndex] === undefined) {
                schedules[dayofWeekIndex] = {};
              }

              schedules[dayofWeekIndex][Object.entries(schedules[dayofWeekIndex]).length] = {
                'temp-min': adjustTemperature(schedule.heatingTarget.value, 'C', 'C', true),
                'temp-max': adjustTemperature(schedule.coolingTarget.value, 'C', 'C', true),
                time: Number.isFinite(Number(schedule?.secondsInDay)) === true ? Number(schedule.secondsInDay) : 0,
                type: scheduleMode.toUpperCase(),
                entry_type: 'setpoint',
              };
            }
          });
        }

        return schedules;
      },
    },
  },
};

// Process thermostat state from protobuf and HomeGraph resources.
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
  let contexts = new Map();
  Object.entries(rawData).forEach(([object_key, value]) => {
    try {
      let identity = identifyDevice(rawData, object_key);
      if (identity === undefined) {
        return;
      }

      let serial = identity.serialNumber;
      let isHomeGraph = value.source === DATA_SOURCE.HOMEGRAPH;
      let homeId =
        isHomeGraph === true
          ? getResourceKey(value.connection, value.source, value.value.structureId, RESOURCE_KIND.STRUCTURE)
          : value.value?.device_info?.pairerId?.resourceId;
      // Sensor temperatures and selection belong to this thermostat's account/home.
      let temperatureSetting = {};
      if (isHomeGraph === true) {
        for (let [key, scalar] of Object.entries(value.value)) {
          if (key.startsWith('temperatureSetting.') === true) {
            temperatureSetting[key.slice('temperatureSetting.'.length)] = scalar;
          }
        }
      }
      let modes = value.value['attributes.temperatureSetting.availableThermostatModes']?.array?.values?.map((mode) => mode.text);
      let fanSpeeds = value.value['attributes.fanSpeed.availableFanSpeeds']?.properties?.properties
        ?.find((property) => property.name === 'speeds')
        ?.value?.array?.values?.map(
          (speed) => speed.properties?.properties?.find((property) => property.name === 'speed_name')?.value?.text,
        );
      let knownSensors = temperatureSetting.knownThermostatTemperatureSensors?.array?.values
        ?.map((sensor) => sensor.properties?.properties?.find((property) => property.name === 'sensorId')?.value?.text)
        ?.filter((id) => typeof id === 'string' && id !== '')
        ?.map((id) => getResourceKey(value.connection, value.source, id));
      let linkedSensors = knownSensors?.filter(
        (id) =>
          rawData[id]?.source === DATA_SOURCE.HOMEGRAPH &&
          rawData[id]?.connection === value.connection &&
          rawData[id]?.value?.structureId === value.value.structureId,
      );
      let selected = temperatureSetting.activeThermostatTemperatureSensors?.array?.values;
      let activeSensor =
        Array.isArray(selected) === true && selected.length === 1
          ? selected[0]?.text === value.value.googleHome?.id?.googleUuid
            ? ''
            : linkedSensors?.find((id) => rawData[id]?.value?.googleHome?.id?.googleUuid === selected[0]?.text)
          : undefined;
      let relatedIds = [
        homeId,
        ...(knownSensors ?? []),
        ...(value.value?.remote_comfort_sensing_settings?.associatedRcsSensors ?? []).map((sensor) => sensor?.deviceId?.resourceId),
      ];

      let candidate = contexts.get(serial) ?? {
        context: createMappingContext(rawData, object_key),
        fields: new Set(),
        changed: changedData instanceof Map !== true,
      };
      contexts.set(serial, candidate);
      candidate.changed = candidate.changed === true || [object_key, ...relatedIds].some((id) => changedData?.has?.(id) === true);
      if (
        (isHomeGraph !== true && value?.value?.configuration_done?.deviceReady !== true) ||
        typeof rawData[homeId] !== 'object' ||
        (isHomeGraph === true && (rawData[homeId].source !== DATA_SOURCE.HOMEGRAPH || rawData[homeId].connection !== value.connection))
      ) {
        return;
      }

      for (let id of [object_key, ...relatedIds]) {
        Object.keys(rawData[id]?.value ?? {}).forEach((field) => candidate.fields.add(field));
      }

      let source = isHomeGraph === true ? 'googlehome' : 'google';
      candidate.context.sources[source] = normaliseSourceContext(source, object_key, value, {
        model: thermostatModel(value),
        homeId,
        temperatureSetting,
        modes,
        fanSpeeds,
        linkedSensors,
        activeSensor,
      });
    } catch (error) {
      log?.error?.('Error processing thermostat data for "%s": %s', object_key, String(error));
    }
  });

  for (let [serialNumber, candidate] of contexts) {
    if (candidate.changed !== true) {
      continue;
    }
    try {
      let mappedResult = buildMappedObject(THERMOSTAT_FIELD_MAP, candidate.context, candidate.fields);
      // Apply thermostat-specific post-map adjustments
      if (typeof mappedResult?.data === 'object' && mappedResult.data?.constructor === Object) {
        // Use the hardware name only when neither source identifies the product.
        let { googlehome, google } = candidate.context.sources;
        let model = googlehome?.model ?? google?.model;
        mappedResult.data.battery_rechargeable = model?.rechargeable ?? (mappedResult.data.model === 'Nest Thermostat' ? false : undefined);

        // If an active remote temperature sensor is selected, use its temperature as the thermostat current temperature
        if (Number.isFinite(Number(mappedResult.data.active_rcs_sensor_temperature)) === true) {
          mappedResult.data.current_temperature = mappedResult.data.active_rcs_sensor_temperature;
        }
      }

      // If we have all required fields, build the full thermostat device data object
      if (mappedResult?.hasRequired === true) {
        let tempDevice = {
          type: DEVICE_TYPE.THERMOSTAT,
          manufacturer: 'Nest',
          ...mappedResult.data,
        };

        // A full snapshot can lose charging or model information when the selected source changes.
        tempDevice.battery_rechargeable ??= null;
        tempDevice.battery_charging ??= null;

        // EU/UK thermostat variants with hot water control
        if (tempDevice.has_hot_water_control === true) {
          tempDevice.model = tempDevice.model?.replace?.(/\bgen\)/, 'gen, EU/UK)');
        }

        // Respect requested device type if specified
        if (deviceType !== undefined && (typeof deviceType !== 'string' || deviceType === '' || tempDevice.type !== deviceType)) {
          continue;
        }

        let { deviceOptions, eveHistory, excluded } = resolveDeviceOptions(config, tempDevice);

        tempDevice.eveHistory = eveHistory;
        tempDevice.humiditySensor = deviceOptions?.humiditySensor === true;
        tempDevice.logThermostatEvents =
          deviceOptions?.logThermostatEvents !== undefined
            ? deviceOptions.logThermostatEvents === true
            : config?.options?.logThermostatEvents === true;

        // Process fan running duration. We only allow values matching the app
        tempDevice.fan_duration = parseDurationToSeconds(deviceOptions?.fanDuration, {
          defaultValue: tempDevice.fan_duration,
          min: 900,
          max: 604800,
        });

        tempDevice.fan_duration = FAN_DURATION_TIMES.reduce((a, b) =>
          Math.abs(tempDevice.fan_duration - a) < Math.abs(tempDevice.fan_duration - b) ? a : b,
        );

        // Do we have an external code module for thermostat functions
        tempDevice.external =
          typeof deviceOptions?.external === 'string' && deviceOptions.external !== '' ? deviceOptions.external : undefined;

        if (tempDevice.external !== undefined) {
          tempDevice.external_target =
            tempDevice.hvac_state === 'cooling'
              ? tempDevice.target_temperature_high
              : tempDevice.hvac_state === 'heating'
                ? tempDevice.target_temperature_low
                : null;
        }
        tempDevice.excluded = excluded;

        devices[serialNumber] = { full: true, data: tempDevice };
      } else if (mappedResult.data.serialNumber !== undefined) {
        devices[serialNumber] = { full: false, data: mappedResult.data };
      }

      // Mapping needs the full cache for discovery. For an existing owner, an
      // unrelated update must not replay old targets over an accepted HomeKit SET.
      let result = devices[serialNumber];
      if (result !== undefined && changedData instanceof Map) {
        let fields = changedData.get(result.data.nest_google_device_uuid)?.fields;
        let source = candidate.context.sources.googlehome !== undefined ? 'googlehome' : 'google';
        let changed = (key) => THERMOSTAT_FIELD_MAP[key][source].fields.some((field) => fields?.has(field) === true);
        // Equipment transitions must use the source targets, including when
        // cooling starts again before a requested target was ever confirmed.
        if (changed('hvac_state') === false) {
          result.unchangedFields = ['hvac_mode', 'eco_mode', 'target_temperature_low', 'target_temperature_high'].filter(
            (key) => changed(key) === false,
          );
        }
      }
    } catch (error) {
      log?.error?.('Error processing thermostat data for "%s": %s', serialNumber, String(error));
    }
  }
  return devices;
}

// Identify this plugin's physical devices before operational traits are ready.
// Runtime uses the serial even if the display name has not arrived yet.
// Operational readiness and related-device state remain in processRawData.
export function identifyDevice(rawData, objectKey, deviceType = DEVICE_TYPE.THERMOSTAT) {
  let raw = rawData?.[objectKey];
  if (
    deviceType !== DEVICE_TYPE.THERMOSTAT ||
    typeof objectKey !== 'string' ||
    raw?.kind !== RESOURCE_KIND.DEVICE ||
    (raw?.source === DATA_SOURCE.PROTOBUF
      ? PROTOBUF_RESOURCES.THERMOSTAT.includes(raw?.value?.device_info?.typeName) !== true
      : raw?.source !== DATA_SOURCE.HOMEGRAPH ||
        (raw?.value?.googleHome?.type === 'action.devices.types.THERMOSTAT' &&
          raw.value.googleHome.id?.thirdPartyId?.idType?.startsWith('nest') === true) !== true)
  ) {
    return;
  }
  let source = raw.source === DATA_SOURCE.HOMEGRAPH ? 'googlehome' : 'google';
  // Resolve the same home relationship used by runtime mapping, within this
  // account/source view. Discovery needs its name for inherited exclusions.
  let homeId =
    typeof raw.value.structureId === 'string'
      ? getResourceKey(raw.connection, raw.source, raw.value.structureId, RESOURCE_KIND.STRUCTURE)
      : undefined;
  let context = createMappingContext(rawData, objectKey, { [source]: raw }, { homeId, model: thermostatModel(raw) });
  return buildDeviceIdentity(THERMOSTAT_FIELD_MAP, context, deviceType);
}
