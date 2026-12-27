// Device Module Loader
// Part of homebridge-nest-accfactory
//
// Loads HomeKitDevice subclasses from the device directory and builds the
// registry consumed by System. Classes must supply static TYPE and VERSION;
// additional named exports, including processRawData(), stay with each entry.
// Mapping results are keyed by serial and contain { full, data }. Optional
// relatedResources names the additional targets that accessory may address;
// System restricts those relationships to the selected account and data source.
// discoverDevices() projects device identities without constructing accessories.
// Plugin identifyDevice() functions own source-specific identity and naming rules.
// buildDeviceIdentity() selects and validates identity fields from their maps.
// getDeviceHKCategory() maps supported device types to HomeKit categories.
//
// Code version 2026.12.23
// Mark Hulskamp
'use strict';

// Define node.js modules
import path from 'node:path';
import fs from 'node:fs/promises';
import url from 'node:url';

// Define our modules
import HomeKitDevice from './HomeKitDevice.js';
import { resolveMappedField } from './translator.js';

// Define constants
import { __dirname, DEVICE_CATEGORY_MAP } from './consts.js';

async function loadDeviceModules(log, pluginDir = '') {
  let baseDir = path.resolve(__dirname, pluginDir);
  let deviceMap = new Map();
  let files = (await fs.readdir(baseDir)).sort();

  log?.debug?.('Base module - %s', HomeKitDevice.VERSION);

  for (let file of files) {
    if (file.endsWith('.js') === false) {
      continue;
    }

    try {
      let modulePath = url.pathToFileURL(path.join(baseDir, file)).href;
      let module = await import(modulePath);

      // Check all exports for valid HomeKitDevice subclasses
      for (let exported of Object.values(module)) {
        if (typeof exported !== 'function') {
          continue;
        }

        // Only process if it's a HomeKitDevice subclass
        if (HomeKitDevice.prototype.isPrototypeOf(exported.prototype) === false) {
          continue;
        }

        // Validate TYPE and VERSION
        if (typeof exported.TYPE !== 'string' || exported.TYPE === '' || typeof exported.VERSION !== 'string' || exported.VERSION === '') {
          log?.warn?.('Skipping device module %s (missing TYPE or VERSION)', file);
          continue;
        }

        // Register this class if not already registered
        if (deviceMap.has(exported.TYPE) === false) {
          let entry = { class: exported };

          // Add additional named functions (like processRawData)
          for (let [key, value] of Object.entries(module)) {
            if (typeof value === 'function' && value !== exported) {
              entry[key] = value;
            }
          }

          deviceMap.set(exported.TYPE, entry);
          log?.debug?.('%s module - %s', exported.TYPE, exported.VERSION);
        }
      }
    } catch (error) {
      log?.warn?.('Failed to load device support module "%s": %s', file, error.message);
    }
  }

  return deviceMap;
}

// Resolve a device serial before operational traits or a name are available.
// Returns { serialNumber, name, type, homeName?, model?, softwareVersion? }; discovery requires the first three, while runtime
// may retain a serial-only candidate until its sources can be mapped together.
function buildDeviceIdentity(fieldMap, context, deviceType) {
  let type = fieldMap?.type === undefined ? deviceType : resolveMappedField('type', fieldMap.type, context);
  if ((deviceType !== undefined && type !== deviceType) || (fieldMap?.type === undefined && typeof type !== 'string')) {
    return;
  }

  let serialNumber = resolveMappedField('serialNumber', fieldMap?.serialNumber, context);
  if (typeof serialNumber !== 'string' || serialNumber.trim() === '') {
    return;
  }

  let name = resolveMappedField('description', fieldMap?.description, context);
  // Resolve the canonical home relationship through the plugin map. The UI's
  // normalized home metadata supplies only its name, never source routing IDs.
  let homeId = resolveMappedField('nest_google_home_uuid', fieldMap?.nest_google_home_uuid, context);
  let homeName = context.rawData?.[homeId]?.home?.name;
  // Descriptive metadata is optional and uses the plugin's source-specific mappings.
  let model = resolveMappedField('model', fieldMap?.model, context);
  let softwareVersion = resolveMappedField('softwareVersion', fieldMap?.softwareVersion, context);
  return {
    serialNumber: serialNumber.trim().toUpperCase(),
    name: typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined,
    type,
    ...(typeof model === 'string' && model.trim() !== '' ? { model: model.trim() } : {}),
    ...(typeof softwareVersion === 'string' && softwareVersion.trim() !== '' ? { softwareVersion: softwareVersion.trim() } : {}),
    ...(typeof homeName === 'string' && homeName.trim() !== '' ? { homeName: homeName.trim() } : {}),
  };
}

// Read an accumulated normalized resource cache, using the registered plugins.
// Returns identity rows with optional home, model, firmware and capabilities.
// Plugins choose fixed capability names and boolean values. Omit unknown flags.
// Accounts supplies source priorities. Credentials, raw traits and routing IDs stay private.
function discoverDevices(rawData, deviceModules, accounts = undefined, log = undefined, config = undefined) {
  if (rawData === null || typeof rawData !== 'object' || Array.isArray(rawData) === true || deviceModules instanceof Map !== true) {
    return [];
  }
  let views = new Map();
  for (let [key, raw] of Object.entries(rawData)) {
    if (raw?.value === null || typeof raw?.value !== 'object' || Array.isArray(raw.value) === true || typeof raw.source !== 'string') {
      continue;
    }
    // Relationships and names may only resolve inside one account and source.
    // The cache's mapping alias preserves each plugin's existing input contract.
    let scope = JSON.stringify([raw.connection, raw.source]);
    let view = views.get(scope);
    if (view === undefined) {
      view = { raw: Object.create(null), priority: accounts?.get(raw.connection)?.sources?.get(raw.source)?.priority ?? 0 };
      views.set(scope, view);
    }
    let alias = raw.mappingId ?? key;
    if (typeof alias === 'string' && alias !== '') {
      view.raw[alias] = raw;
    }
  }

  let identities = new Map();
  for (let view of views.values()) {
    for (let [type, module] of deviceModules) {
      if (typeof module?.identifyDevice !== 'function') {
        continue;
      }
      for (let key of Object.keys(view.raw)) {
        try {
          let identity = module.identifyDevice(view.raw, key, type, config);
          if (
            typeof identity?.serialNumber !== 'string' ||
            identity.serialNumber.trim() === '' ||
            typeof identity.name !== 'string' ||
            identity.name.trim() === '' ||
            identity.type !== type
          ) {
            continue;
          }
          let previous = identities.get(identity.serialNumber);
          if (previous === undefined || view.priority > previous.priority) {
            let capabilities = previous?.data.type === type ? previous.data.capabilities : undefined;
            identities.set(identity.serialNumber, {
              priority: view.priority,
              data: {
                serialNumber: identity.serialNumber,
                name: identity.name,
                type: identity.type,
                ...(capabilities !== undefined ? { capabilities } : {}),
                ...(typeof identity.model === 'string' && identity.model.trim() !== '' ? { model: identity.model.trim() } : {}),
                ...(typeof identity.softwareVersion === 'string' && identity.softwareVersion.trim() !== ''
                  ? { softwareVersion: identity.softwareVersion.trim() }
                  : {}),
                ...(typeof identity.homeName === 'string' && identity.homeName.trim() !== '' ? { homeName: identity.homeName.trim() } : {}),
              },
            });
          }
          // Source priority selects metadata. Either API can confirm a capability.
          let selected = identities.get(identity.serialNumber).data;
          if (selected.type === type && identity.capabilities?.constructor === Object) {
            for (let [key, value] of Object.entries(identity.capabilities)) {
              if (typeof value === 'boolean') {
                selected.capabilities ??= {};
                selected.capabilities[key] = selected.capabilities[key] === true || value;
              }
            }
          }
        } catch {
          // A malformed device must not discard identities from another plugin.
          log?.warn?.('Unable to identify a %s device', type);
        }
      }
    }
  }
  return [...identities.values()].map((identity) => identity.data);
}

function getDeviceHKCategory(type) {
  return DEVICE_CATEGORY_MAP[type] ?? 1; // Categories.OTHER
}

// Define exports
export { loadDeviceModules, getDeviceHKCategory, buildDeviceIdentity, discoverDevices };
