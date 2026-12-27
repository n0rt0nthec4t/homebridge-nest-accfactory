// Nest Cam with Floodlight - HomeKit integration
// Part of homebridge-nest-accfactory
//
// Extends NestCamera with capability-driven HomeKit light service management,
// on/off and brightness controls. Streaming, recording and motion remain owned by
// the camera base class.
//
// Additional field mappings resolve the linked light and its independent state;
// source clients validate and route light commands to that relationship.
//
// Mark Hulskamp
'use strict';

// Define external modules
import NestCamera, { processRawData as processCameraRawData } from './camera.js';
import { scaleValue } from '../utils.js';
import { DEVICE_TYPE } from '../consts.js';

export default class NestFloodlight extends NestCamera {
  static TYPE = DEVICE_TYPE.FLOODLIGHT;
  static VERSION = '2026.12.27'; // Code version

  lightService = undefined; // HomeKit light

  // Class functions
  onAdd() {
    if (this.deviceData?.has_light === true) {
      // Add service for a light, including brightness control
      this.lightService = this.addService(this.hap.Service.Lightbulb, '', 1);
      this.addCharacteristic(this.lightService, this.hap.Characteristic.Brightness, {
        props: { minStep: 10 }, // Light only goes in 10% increments
        onSet: async (value) => {
          if (value !== this.deviceData.light_brightness) {
            // Wait for cloud acceptance before HAP commits brightness or logs success.
            await this.set({ uuid: this.deviceData.nest_google_device_uuid, light_brightness: value });

            this?.log?.info?.('Floodlight brightness on "%s" was set to "%s %"', this.deviceData.description, value);
          }
        },
        onGet: () => {
          return this.deviceData.light_brightness;
        },
      });

      this.addCharacteristic(this.lightService, this.hap.Characteristic.On, {
        onSet: async (value) => {
          if (value !== this.deviceData.light_enabled) {
            // Power changes use the same acceptance boundary as brightness.
            await this.set({ uuid: this.deviceData.nest_google_device_uuid, light_enabled: value });

            this?.log?.info?.('Floodlight on "%s" was turned %s', this.deviceData.description, value === true ? 'on' : 'off');
          }
        },
        onGet: () => {
          return this.deviceData.light_enabled === true;
        },
      });

      // Extra setup details for output
      this.lightService !== undefined && this.postSetupDetail('Light support');
    }
    if (this.deviceData?.has_light !== true) {
      // No longer required to have the light service
      this.lightService = this.accessory.getService(this.hap.Service.Lightbulb);
      if (this.lightService !== undefined) {
        this.removeService(this.lightService);
      }
      this.lightService = undefined;
    }
  }

  onRemove() {
    if (this.lightService !== undefined) {
      this.removeService(this.lightService);
    }
    this.lightService = undefined;
  }

  onUpdate(deviceData) {
    if (typeof deviceData !== 'object' || this.controller === undefined) {
      return;
    }

    if (this.lightService !== undefined) {
      // Update status of light, including brightness
      this.lightService.updateCharacteristic(this.hap.Characteristic.On, deviceData.light_enabled);
      this.lightService.updateCharacteristic(this.hap.Characteristic.Brightness, deviceData.light_brightness);

      // Log floodlight on/off state changes
      if (typeof deviceData?.light_enabled === 'boolean' && deviceData.light_enabled !== this.deviceData.light_enabled) {
        this?.log?.info?.('Floodlight light on "%s" turned %s', deviceData.description, deviceData.light_enabled === true ? 'on' : 'off');
      }
    }
  }
}

// Floodlight extra field translation map
// Maps raw source data -> normalised floodlight-specific fields
// - fields: top-level raw fields this mapping depends on (for delta updates)
// - related: top-level raw fields on related objects this mapping depends on
// - translate: converts raw -> final normalised value
// - required: extends base camera required fields
const EXTRA_FIELD_MAP = {
  has_light: {
    required: true,
    google: {
      fields: ['floodlight_settings', 'floodlight_state'],
      translate: ({ raw }) => typeof raw?.value?.floodlight_settings === 'object' && typeof raw?.value?.floodlight_state === 'object',
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['floodlightId'],
      related: ['googleHome', 'onOff.onOff', 'brightness.brightness'],
      translate: ({ light }) => (light !== undefined ? true : undefined),
    },
  },

  light_enabled: {
    required: true,
    google: {
      fields: ['floodlight_state'],
      translate: ({ raw }) => raw?.value?.floodlight_state?.physicalLedState === 'FLOODLIGHT_TRIGGER_STATE_ON',
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['floodlightId'],
      related: ['onOff.onOff'],
      translate: ({ light }) =>
        typeof light?.value?.['onOff.onOff']?.boolean === 'boolean' ? light.value['onOff.onOff'].boolean : undefined,
    },
  },

  light_brightness: {
    required: true,
    google: {
      fields: ['floodlight_settings'],
      translate: ({ raw }) => {
        let level = raw?.value?.floodlight_settings?.brightnessLevel?.match?.(/^BRIGHTNESS_LEVEL_([1-9]|10)$/)?.[1];
        return level !== undefined ? scaleValue(Number(level), 0, 10, 0, 100) : undefined;
      },
    },
    prefer: 'googlehome',
    googlehome: {
      fields: ['floodlightId'],
      related: ['brightness.brightness'],
      translate: ({ light }) => {
        let brightness = light?.value?.['brightness.brightness']?.number;
        // Foyer already reports percent; protobuf's 0–10 scale is source-specific.
        return typeof brightness === 'number' && Number.isFinite(brightness) === true && brightness >= 0 && brightness <= 100
          ? brightness
          : undefined;
      },
    },
  },
};

export function processRawData(log, rawData, config, deviceType = undefined, changedData = undefined, context = undefined) {
  return processCameraRawData(log, rawData, config, deviceType, changedData, context, EXTRA_FIELD_MAP);
}

// Camera-family identity rules are shared; the registry supplies this plugin's type.
export { identifyDevice } from './camera.js';
