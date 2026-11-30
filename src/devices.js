// Device Module Loader
// Part of homebridge-nest-accfactory
//
// Loads HomeKitDevice subclasses from the device directory and builds the
// registry consumed by System. Classes must supply static TYPE and VERSION;
// additional named exports, including processRawData(), stay with each entry.
// Mapping results are keyed by serial and contain { full, data }. Optional
// relatedResources names the additional targets that accessory may address;
// System restricts those relationships to the selected account and data source.
// getDeviceHKCategory() maps supported device types to HomeKit categories.
//
// Code version 2026.11.30
// Mark Hulskamp
'use strict';

// Define node.js modules
import path from 'node:path';
import fs from 'node:fs/promises';
import url from 'node:url';

// Define our modules
import HomeKitDevice from './HomeKitDevice.js';

// Define constants
import { __dirname, DEVICE_CATEGORY_MAP } from './consts.js';

async function loadDeviceModules(log, pluginDir = '') {
  let baseDir = path.resolve(__dirname, pluginDir);
  let deviceMap = new Map();
  let files = (await fs.readdir(baseDir)).sort();

  log?.debug?.('Base module - %s', HomeKitDevice.VERSION);

  for (const file of files) {
    if (file.endsWith('.js') === false) {
      continue;
    }

    try {
      let modulePath = url.pathToFileURL(path.join(baseDir, file)).href;
      let module = await import(modulePath);

      // Check all exports for valid HomeKitDevice subclasses
      for (const exported of Object.values(module)) {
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
          for (const [key, value] of Object.entries(module)) {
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

function getDeviceHKCategory(type) {
  return DEVICE_CATEGORY_MAP[type] ?? 1; // Categories.OTHER
}

// Define exports
export { loadDeviceModules, getDeviceHKCategory };
