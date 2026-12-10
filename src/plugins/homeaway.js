// Nest Home/Away Sensor - HomeKit integration
// Part of homebridge-nest-accfactory
//
// Virtual occupancy accessory for a discovered home. HOMEAWAY_FIELD_MAP translates
// structure mode or area presence into HomeKit occupancy and applies configuration.
//
// Home means occupancy detected; Away means no occupancy. Synthetic serial numbers
// are derived from structure identity and the virtual device type.
//
// Mark Hulskamp
'use strict';

// Define our modules
import HomeKitDevice from '../HomeKitDevice.js';
import { crc24 } from '../utils.js';
import { buildMappedObject, createMappingContext } from '../translator.js';
import { buildDeviceIdentity } from '../devices.js';

// Define constants
import { DATA_SOURCE, DEVICE_TYPE, NESTLABS_MAC_PREFIX } from '../consts.js';

export default class NestHomeAway extends HomeKitDevice {
  static TYPE = DEVICE_TYPE.HOMEAWAY;
  static VERSION = '2026.12.10'; // Code version
  static PERSISTENCE_NAMESPACE = 'NestVirtualHome';

  constructor(accessory, api, deviceData) {
    super(accessory, api, deviceData, ['homeGraphId', 'serialNumber', 'type']);
  }

  occupancyService = undefined;

  // Class functions
  onAdd() {
    // Setup occupancy service if not already present on the accessory
    this.occupancyService = this.addService(this.hap.Service.OccupancySensor, '', 1);
  }

  onRemove() {
    this.removeService(this.occupancyService);
    this.occupancyService = undefined;
  }

  onUpdate(deviceData) {
    if (typeof deviceData !== 'object' || deviceData?.constructor !== Object || this.occupancyService === undefined) {
      return;
    }

    // Update for away/home status. Away = no occupancy detected, Home = Occupancy Detected
    this.occupancyService.updateCharacteristic(
      this.hap.Characteristic.OccupancyDetected,
      deviceData.occupancy === true
        ? this.hap.Characteristic.OccupancyDetected.OCCUPANCY_DETECTED
        : this.hap.Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED,
    );

    // Logging defaults to enabled; disabling it never suppresses HomeKit occupancy updates.
    if (
      this.deviceData.logHomeAwayEvents !== false &&
      typeof deviceData?.occupancy === 'boolean' &&
      deviceData.occupancy !== this.deviceData.occupancy
    ) {
      this?.log?.info?.('Home/Away on "%s" changed to "%s"', deviceData.description, deviceData.occupancy === true ? 'Home' : 'Away');
    }
  }
}

// Home/Away field translation map
// Maps raw source data -> normalised home/away device fields
// - fields: top-level raw fields this mapping depends on (for delta updates)
// - translate: converts raw -> candidate value
// - merge: combines source values into the final normalised value
const HOMEAWAY_FIELD_MAP = {
  // Identity fields
  serialNumber: {
    required: true,
    google: {
      // Always resolve identity, including deltas that only change operating state.
      fields: [],
      translate: ({ raw }) =>
        typeof raw?.value?.structure_info?.hgId?.value === 'string' && raw.value.structure_info.hgId.value.trim() !== ''
          ? NESTLABS_MAC_PREFIX +
            crc24(DEVICE_TYPE.HOMEAWAY.toUpperCase() + ':' + raw.value.structure_info.hgId.value.trim().toUpperCase()).toUpperCase()
          : undefined,
    },
    googlehome: {
      fields: ['home'],
      translate: ({ raw }) =>
        typeof raw.value.home?.uuid === 'string' && raw.value.home.uuid.trim() !== ''
          ? NESTLABS_MAC_PREFIX + crc24(DEVICE_TYPE.HOMEAWAY.toUpperCase() + ':' + raw.value.home.uuid.trim().toUpperCase()).toUpperCase()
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
  model: { google: {}, googlehome: {}, defaultValue: 'Home/Away' },
  // Virtual accessories use the plugin version rather than physical device firmware.
  softwareVersion: { google: {}, googlehome: {}, defaultValue: NestHomeAway.VERSION },
  description: {
    required: true,
    merge: ({ values }) => {
      let name = values.googlehome ?? values.google;
      return HomeKitDevice.makeValidHKName(typeof name === 'string' && name.trim() !== '' ? name.trim() : 'unknown description');
    },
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

  // Core required home/away fields
  occupancy: {
    required: true,
    google: {
      fields: ['structure_mode'],
      // Missing and unspecified modes are not evidence that the home is Away.
      translate: ({ raw }) => {
        let mode = raw?.value?.structure_mode?.structureMode;
        return ['STRUCTURE_MODE_HOME', 'STRUCTURE_MODE_AWAY', 'STRUCTURE_MODE_SLEEP', 'STRUCTURE_MODE_VACATION'].includes(mode) === true
          ? mode === 'STRUCTURE_MODE_HOME'
          : undefined;
      },
    },
    googlehome: {
      fields: ['home'],
      translate: ({ raw }) => {
        let state = raw.value.home?.traits?.find((trait) => trait.name === 'home.platform.traits.AreaPresenceStateTrait')?.fields
          ?.presenceState?.stringValue;
        // Only the observed occupied/vacant states establish occupancy. FeatureMap
        // describes capabilities and must not be interpreted as presence.
        return ['PRESENCE_STATE_OCCUPIED', 'PRESENCE_STATE_VACANT'].includes(state) === true
          ? state === 'PRESENCE_STATE_OCCUPIED'
          : undefined;
      },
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
      if (changedData instanceof Map && changedData.has(object_key) === false) {
        return;
      }

      let identity = identifyDevice(rawData, object_key);
      if (identity === undefined) {
        return;
      }

      // Required traits may arrive separately; map the affected structure from its complete cache.
      let mappedResult = buildMappedObject(
        HOMEAWAY_FIELD_MAP,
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
            ? NESTLABS_MAC_PREFIX + crc24(DEVICE_TYPE.HOMEAWAY.toUpperCase() + ':' + legacyId.trim().toUpperCase()).toUpperCase()
            : undefined;
        if (identityContext.cachedAccessories.some((accessory) => accessory?.UUID === canonicalUUID) === false) {
          let matches = identityContext.cachedAccessories.filter((accessory) => {
            let saved = accessory?.context?.NestVirtualHome;
            return saved !== undefined
              ? saved?.type === DEVICE_TYPE.HOMEAWAY &&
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

      // If we have all required fields, build a full home/away device
      if (mappedResult?.hasRequired === true) {
        let tempDevice = {
          type: DEVICE_TYPE.HOMEAWAY,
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

        // Home/Away logging belongs to the matched home, independently of device or global options.
        tempDevice.logHomeAwayEvents = homeOptions?.logHomeAwayEvents !== false;

        // Process additional exclusion details
        tempDevice.excluded =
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
      log?.error?.('Error processing home/away data for object "%s": %s', object_key, String(error));
    }
  });

  return devices;
}

// Identify the home-derived accessory without requiring weather or occupancy.
// Reuse the field map's synthetic serial so existing accessory identity is retained.
export function identifyDevice(rawData, objectKey, deviceType = DEVICE_TYPE.HOMEAWAY) {
  let raw = rawData?.[objectKey];
  if (
    deviceType !== DEVICE_TYPE.HOMEAWAY ||
    typeof objectKey !== 'string' ||
    objectKey.startsWith('STRUCTURE_') !== true ||
    [DATA_SOURCE.PROTOBUF, DATA_SOURCE.HOMEGRAPH].includes(raw?.source) !== true
  ) {
    return;
  }

  let source = raw.source === DATA_SOURCE.HOMEGRAPH ? 'googlehome' : 'google';
  let context = createMappingContext(rawData, objectKey, { [source]: raw });
  return buildDeviceIdentity(HOMEAWAY_FIELD_MAP, context, deviceType);
}
