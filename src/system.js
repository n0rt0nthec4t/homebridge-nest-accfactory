// System - cloud data and HomeKit device management
// Part of homebridge-nest-accfactory
//
// Coordinates configuration, accounts and device modules. Commits source batches
// to an account/source-scoped cache and coalesces changed fields for
// one accessory reconciliation worker. Cache acknowledgement does not await HomeKit.
//
// Accounts owns sessions, source registration and preference; clients own source caches and retries.
// Device modules interpret source preference and HomeKit behaviour. System preserves
// accessory identity, routes GET/SET through the selected resource's account/API,
// refreshes that account's camera credentials and collects opt-in support dumps.
//
// Code version 2026.12.27
// Mark Hulskamp
'use strict';

// Define node.js modules
import process from 'node:process';
import os from 'node:os';

// Define our modules
import HomeKitDevice from './HomeKitDevice.js';
import Accounts from './accounts/accounts.js';
import { loadDeviceModules, getDeviceHKCategory } from './devices.js';
import { processConfig } from './config.js';
import { getResourceKey } from './utils.js';
import { createSupportDump } from './supportdump.js';

// Define constants
import { MIN_NODE_VERSION, DEVICE_TYPE } from './consts.js';

const CAMERA_TYPES = [DEVICE_TYPE.CAMERA, DEVICE_TYPE.DOORBELL, DEVICE_TYPE.FLOODLIGHT];

// Data flows from account callbacks through cache commits to accessory reconciliation.
// HomeKit GET/SET handlers route back to the API owning the selected resource.
export default class NestAccfactory {
  cachedAccessories = []; // Track restored cached accessories

  // Internal data only for this class
  #accounts = undefined; // Accounts manager
  #rawData = {}; // Account/source-scoped records and their mapping identities.
  #trackedDevices = new Map(); // One instance, routing and readiness record per accessory serial number.
  #transferWarnings = new Set(); // Once per skipped camera resource until removal or setup.
  #pendingData = new Map(); // Coalesced fields/removals per account, not queued payloads
  #processingData = false; // One accessory reconciliation worker across account sources
  #deviceModules = undefined; // No loaded device support modules to start
  #supportDumpWriter = undefined; // Diagnostic writer and aliases, created only when enabled

  // Platform lifecycle: prepare dependencies, restore accessories, then start accounts.
  constructor(log, config, api) {
    this.log = log;
    this.api = api;

    // Set the shared HomeKitDevice module logger so device modules don't need it passed in.
    HomeKitDevice.LOGGER = log;

    // Compare the complete version numerically, matching FFmpeg's minimum-version check.
    if (
      process.versions.node.localeCompare(MIN_NODE_VERSION, undefined, {
        numeric: true,
        sensitivity: 'case',
        caseFirst: 'upper',
      }) < 0
    ) {
      this.log.error(
        'We no longer support running on Node.js %s. Please upgrade to Node.js %s or newer. The plugin will not be started.',
        process.versions.node,
        MIN_NODE_VERSION,
      );
      return;
    }

    // Output some basic info about the plugin starting up, which can be useful for troubleshooting
    if (config?.options?.debug === true) {
      log?.warn?.('Verbose logging enabled via configuration');
    }

    // Configuration installs the plugin debug logger independently of Homebridge's
    // debug flag. Initialise it before emitting startup runtime diagnostics.
    this.config = processConfig(config, this.log);

    // Output some debug info about the system we're running on, which can be useful for troubleshooting
    this?.log?.debug?.('System: %s %s (%s)', os.platform(), os.release(), os.arch());
    this?.log?.debug?.('CPU: %s (%d cores)', os.cpus()?.[0]?.model, os.cpus()?.length);
    this?.log?.debug?.('Memory: %d MB total', Math.round(os.totalmem() / 1024 / 1024));
    this?.log?.debug?.('Node.js: v%s', process.versions.node);

    let shuttingDown = false;

    api?.on?.('didFinishLaunching', async () => {
      let modules = await loadDeviceModules(this.log, 'plugins');

      // Shutdown can finish while the device modules are loading.
      if (shuttingDown === true) {
        return;
      }
      this.#deviceModules = modules;

      // Build runtime account state now that cached accessories have been restored
      // and device modules are ready to receive cloud updates.
      this.#accounts = this.#createAccounts();

      // Stop startup when no enabled account has usable authentication details.
      if (this.#accounts.size === 0) {
        this?.log?.error?.('No active accounts have been specified in the JSON configuration. Please review');
        return;
      }

      // Start account lifecycle per configured account.
      for (let [uuid] of this.#accounts.entries()) {
        this.#accounts.start(uuid);
      }
    });

    api?.on?.('shutdown', async () => {
      shuttingDown = true;  // Flag to prevent further processing while shutting down

      this.#accounts?.shutdown?.();

      // Cleanup internal data
      this.#trackedDevices.clear();
      this.#transferWarnings.clear();
      this.#pendingData.clear();
      this.#rawData = {};
      this.#supportDumpWriter = undefined;
      this.#accounts = undefined;
      this.#deviceModules?.clear?.();
      this.cachedAccessories = [];
    });
  }

  configureAccessory(accessory) {
    // This gets called from Homebridge each time it restores an accessory from its cache
    this?.log?.info?.('Loading accessory from cache:', accessory.displayName);

    if (accessory?.getService?.(this.api.hap.Service.AccessoryInformation) === undefined) {
      // Accessory is missing the required AccessoryInformation service
      // means it's not going to work and is likely a stale entry in the cache. Remove it and log an error.
      this?.log?.warn?.('Cached accessory "%s" is missing AccessoryInformation service. Removing from cache', accessory.displayName);

      try {
        this.api.unregisterPlatformAccessories(HomeKitDevice.PLUGIN_NAME, HomeKitDevice.PLATFORM_NAME, [accessory]);
        // eslint-disable-next-line no-unused-vars
      } catch (error) {
        // Empty
      }

      return;
    }

    // Accessory has the required AccessoryInformation service, so we can add the restored accessory to the accessories cache
    // This allows us to track if it has already been registered
    this.cachedAccessories.push(accessory);
  }

  #createAccounts() {
    let storage = undefined;
    try {
      storage = this.api?.hap?.HAPStorage?.storage?.();
    } catch {
      this.log?.debug?.('Google Home push storage unavailable; enrollment will stay in memory');
    }
    // API clients own their source caches. These callbacks commit their changes
    // to System's combined view and refresh credentials on existing camera accessories.
    return Accounts.fromConfig(this.config, {
      log: this.log,
      storage,
      onData: (uuid, batch) => this.#applyData(uuid, batch),

      onAuthorised: async (uuid) => {
        // Notify any camera related devices (camera/doorbell/floodlight) of updated auth details.
        for (let trackedDevice of this.#trackedDevices.values()) {
          if (trackedDevice?.ready !== true || CAMERA_TYPES.includes(trackedDevice.type) === false) {
            continue;
          }

          // Refresh credentials only for cameras whose selected resource belongs to this account.
          let resource = this.#rawData?.[trackedDevice.nest_google_device_uuid];
          if (resource?.connection !== uuid) {
            continue;
          }

          try {
            await HomeKitDevice.message(trackedDevice.uuid, HomeKitDevice.UPDATE, { apiAccess: this.#cameraAccess(resource) });
          } catch (error) {
            this?.log?.debug?.(
              'Unable to update camera auth for tracked device "%s": %s',
              trackedDevice.uuid,
              typeof error?.message === 'string' ? error.message : String(error),
            );
          }
        }
      },
    });
  }

  // Only the selected resource's Google credentials may reach the camera.
  #cameraAccess({ connection, resourceId }) {
    let account = this.#accounts.get(connection);
    return { accountUUID: connection, resourceId, oauth2: account?.oauth2, fieldTest: account?.fieldTest === true };
  }

  // Ingestion: commit source changes before acknowledging the API batch.
  // HomeKit delivery runs separately so a slow accessory cannot block later commits.
  async #applyData(uuid, batch) {
    if (this.#accounts?.get(uuid)?.sources?.has(batch.source) !== true) {
      return false;
    }
    let changedData = new Map();

    // Apply patches in source order. Retired subscription work must stop at the next boundary.
    for (let change of batch.changes) {
      if (batch.isCurrent() !== true) {
        return false;
      }

      // Scope resources by account and data source so updates and removals
      // cannot affect another account's data.
      let resourceId = getResourceKey(uuid, batch.source, change.resourceId, change.kind);

      // The mapper-facing alias does not replace the isolated storage key or the
      // native request ID. Each identity is used only at its corresponding boundary.
      let mappingId = change.mappingId ?? resourceId;

      if (change.remove === true) {
        // Reconcile cached fallbacks before removing accessories that selected this resource.
        delete this.#rawData[resourceId];
        this.#transferWarnings.delete(resourceId);
        let changed = changedData.get(resourceId) ?? { fields: new Set(), mappingId };
        changed.remove = changed.remove === true || change.notify === true;
        changedData.set(resourceId, changed);
        continue;
      }

      // Omitted fields retain cached state; supplied undefined values remain explicit.
      // Mapping identity and home bindings also survive state-only updates.
      this.#rawData[resourceId] = {
        connection: uuid,
        source: batch.source,
        kind: change.kind,
        resourceId: change.resourceId,
        mappingId,
        home: change.home ?? this.#rawData[resourceId]?.home,
        value: { ...this.#rawData[resourceId]?.value, ...change.value },
      };

      // Combine field names when the same resource appears more than once in a batch.
      let changed = changedData.get(resourceId) ?? { fields: new Set(), mappingId };

      for (let field of change.fields) {
        changed.fields.add(field);
      }

      if (changed.fields.size > 0) {
        changedData.set(resourceId, changed);
      }
    }

    // Queue accessory notifications only after this batch has finished updating the cache.
    if (batch.isCurrent() === true) {
      let pending = this.#pendingData.get(uuid);

      if (pending === undefined) {
        this.#pendingData.set(uuid, changedData);
      } else {
        // Coalesce fields and removals while delivery is busy; do not queue payloads.
        // Keep a removal marker even if a later patch restores the resource: delivery
        // checks the current cache before deciding whether removal is still required.
        for (let [id, changed] of changedData) {
          let entry = pending.get(id) ?? { fields: new Set(), mappingId: changed.mappingId };
          for (let field of changed.fields) {
            entry.fields.add(field);
          }
          entry.remove = entry.remove === true || changed.remove === true;
          pending.set(id, entry);
        }
      }

      // Do not await delivery: a HomeKit GET may need a later API image commit.
      void this.#deliverPendingData();

      // Success acknowledges the cache commit, without waiting for HomeKit delivery.
      return true;
    }

    return false;
  }

  // Delivery: one worker drains coalesced field changes across every account.
  // Serialising reconciliation prevents concurrent ADDs for the same accessory.
  async #deliverPendingData() {
    if (this.#processingData === true) {
      return;
    }

    this.#processingData = true;

    try {
      while (this.#pendingData.size > 0 && this.#accounts !== undefined) {
        // Remove this notification before awaiting delivery so new updates can accumulate.
        let [accountId, changed] = this.#pendingData.entries().next().value;
        this.#pendingData.delete(accountId);

        let account = this.#accounts.get(accountId);

        if (account === undefined) {
          continue;
        }

        try {
          await this.#processData(accountId, changed);
        } catch (error) {
          this.log?.error?.('Device reconciliation failed for account "%s": %s', account.name, String(error));
        }
      }
    } finally {
      this.#processingData = false;
    }
  }

  // Retire accessories still selecting a removed resource after fallback reconciliation.
  async #removeDevice(resourceId) {
    // One thermostat resource can own both thermostat and Heat Link accessories.
    // Match selected resources rather than serials so an unused fallback source
    // disappearing cannot remove an accessory currently served by the other API.
    for (let [serialNumber, trackedDevice] of this.#trackedDevices) {
      if (trackedDevice.nest_google_device_uuid !== resourceId) {
        continue;
      }

      await HomeKitDevice.message(trackedDevice.uuid, HomeKitDevice.REMOVE, {});

      // An awaited removal must not delete a replacement registered under the same serial number.
      if (this.#trackedDevices.get(serialNumber) === trackedDevice) {
        this.#trackedDevices.delete(serialNumber);
      }
    }
  }

  async #processData(uuid, changedData = undefined) {
    let account = this.#accounts?.get(uuid);
    let removed = new Set(
      [...(changedData ?? [])].filter(([id, change]) => change.remove === true && this.#rawData[id] === undefined).map(([id]) => id),
    );

    if (this.config?.options?.supportDump === true && typeof account === 'object' && account !== null) {
      this.#supportDumpWriter ??= createSupportDump(this.log);
      this.#supportDumpWriter(this.#rawData, uuid, changedData);
    }

    // Map each account independently, preserving data-source identities and
    // relationships so device state cannot include data from another account.
    // Ordinary deltas revisit their owner. Removals revisit every account's full
    // cache so an unchanged surviving representation can become the fallback.
    let views = new Map();
    for (let [accountId] of this.#accounts.entries()) {
      if (removed.size === 0 && accountId !== uuid) {
        continue;
      }
      views.set(accountId, {
        raw: {},
        keys: new Map(),
        changed: removed.size > 0 ? undefined : new Map(),
        config: { ...this.config, homes: [] },
      });
    }

    // Mappers resolve relationships using their source's aliases. The reverse map
    // converts selected IDs back to isolated storage keys without rewriting traits.
    for (let [key, raw] of Object.entries(this.#rawData)) {
      let view = views.get(raw.connection);
      if (view !== undefined) {
        let id = raw.mappingId;
        view.raw[id] = raw;
        view.keys.set(id, key);

        // Same-named homes share settings but each structure needs its own source ID.
        if (raw.home !== undefined) {
          let name = raw.home.name?.trim?.().toUpperCase();
          let home = this.config.homes?.find((entry) => entry.name.trim().toUpperCase() === name);
          if (home !== undefined) {
            view.config.homes.push({ ...home, ...raw.home.values });
          }
        }
      }
    }

    if (removed.size === 0) {
      for (let [key, change] of changedData ?? []) {
        views.get(uuid)?.changed.set(change.mappingId ?? key, change);
      }
    }

    // Each result remains keyed by physical serial; account choice never changes
    // the accessory UUID or its service identities.
    for (let [deviceType, deviceModule] of this.#deviceModules) {
      if (typeof deviceModule?.processRawData !== 'function') {
        continue;
      }

      // Select account representations here before publishing their device state.
      let devices = {};
      for (let [, view] of views) {
        try {
          // Mappers can recognise their selected resource without receiving the device registry.
          let mapped = deviceModule.processRawData(this.log, view.raw, view.config, deviceType, view.changed, {
            cachedAccessories: this.cachedAccessories,
            api: this.api,
            warnTransfer: (serial, id) => {
              let key = view.keys.get(id);
              if (key !== undefined && this.#trackedDevices.has(serial) === false && this.#transferWarnings.has(key) === false) {
                this.#transferWarnings.add(key);
                this.log?.warn?.('Transfer camera "%s" to Google Home to enable live video and recording', serial);
              }
            },
            selectedThermostat: (serial, id) => {
              let owner = this.#trackedDevices.get(serial);
              if (owner !== undefined && owner.nest_google_device_uuid === view.keys.get(id)) {
                return owner.instance?.deviceData?.associated_thermostat;
              }
            },
            isSelected: (serial, id) => this.#trackedDevices.get(serial)?.nest_google_device_uuid === view.keys.get(id),
          });
          if (typeof mapped !== 'object' || mapped === null) {
            continue;
          }
          for (let [serial, result] of Object.entries(mapped)) {
            if (result?.data?.constructor !== Object) {
              continue;
            }
            let key = view.keys.get(result.data.nest_google_device_uuid);
            let raw = this.#rawData[key];
            if (raw === undefined) {
              continue;
            }

            // Protect the published owner before comparing candidates in this pass.
            // Its own updates may be partial; replacing it requires a complete mapping.
            let priority = this.#accounts.get(raw.connection)?.sources?.get(raw.source)?.priority ?? 0;
            let selectedKey = this.#trackedDevices.get(serial)?.nest_google_device_uuid;
            let selected = this.#rawData[selectedKey];
            let selectedPriority = this.#accounts.get(selected?.connection)?.sources?.get(selected?.source)?.priority ?? 0;
            if (selected !== undefined && selectedKey !== key) {
              // Within an account, the device mapper owns API preference and fallback.
              // Across accounts, retain the existing owner unless source priority improves.
              if (result.full !== true || (selected.connection !== raw.connection && selectedPriority >= priority)) {
                continue;
              }
            }

            // Among candidates found in this pass, completeness wins first, then
            // source priority. Ties retain the earlier account's candidate.
            let previous = devices[serial];
            let previousRaw = this.#rawData[previous?.data?.nest_google_device_uuid];
            let previousPriority = this.#accounts.get(previousRaw?.connection)?.sources?.get(previousRaw?.source)?.priority ?? 0;
            if (
              previous !== undefined &&
              ((previous.full === true && result.full !== true) || (previous.full === result.full && previousPriority >= priority))
            ) {
              continue;
            }

            // Only mapper-declared relationships may receive accessory requests.
            // Resolve aliases here so routing never guesses a protocol's ID format.
            let routes = new Map();
            for (let id of [result.data.nest_google_device_uuid, ...(result.relatedResources ?? [])]) {
              let target = view.keys.get(id);
              let resource = this.#rawData[target];
              if (resource?.connection === raw.connection && resource?.source === raw.source) {
                routes.set(id, target);
                routes.set(target, target);
              }
            }

            devices[serial] = {
              ...result,
              routes,
              data: {
                ...result.data,
                nest_google_device_uuid: key,
                nest_google_home_uuid: view.keys.get(result.data.nest_google_home_uuid) ?? result.data.nest_google_home_uuid,
              },
            };
          }
        } catch (error) {
          this.log?.warn?.('%s module failed to process data. Error was "%s"', deviceType, String(error));
        }
      }

      for (let [serialNumber, result] of Object.entries(devices)) {
        let deviceData = result.data;
        let trackedDevice = this.#trackedDevices.get(serialNumber);
        let creating = trackedDevice === undefined;

        // An incomplete fallback must not inherit the removed source's state or routing.
        if (removed.has(trackedDevice?.nest_google_device_uuid) === true && result.full !== true) {
          continue;
        }

        let resourceId = deviceData.nest_google_device_uuid;
        let resourceData = this.#rawData[resourceId];
        let newSource = resourceData?.source;
        if (this.#accounts?.get(resourceData?.connection)?.sources?.has(newSource) !== true) {
          continue;
        }
        // Construction and setup retries both need current account credentials.
        let camera = CAMERA_TYPES.includes(deviceModule.class.TYPE);
        if (camera === true) {
          this.#transferWarnings.delete(resourceId);
          deviceData.apiAccess = this.#cameraAccess(resourceData);
        }

        if (creating === true) {
          // Only complete mappings with an explicit exclusion decision can establish identity.
          if (result.full !== true || typeof deviceData.excluded !== 'boolean') {
            continue;
          }

          // Keep setup and active devices in the same record. Only a successful
          // ADD makes the record ready to accept HomeKit writes.
          trackedDevice = {
            serialNumber,
            uuid: undefined,
            instance: undefined,
            ready: false,
            nest_google_device_uuid: deviceData.nest_google_device_uuid,
            routes: result.routes,
            type: deviceModule.class.TYPE,
            source: undefined,
            exclude: deviceData.excluded,
          };

          if (trackedDevice.exclude === true) {
            trackedDevice.uuid = HomeKitDevice.generateUUID(HomeKitDevice.PLUGIN_NAME, this.api, serialNumber);

            // Track exclusions before unregistering cached accessories so later updates
            // do not rediscover or repeatedly warn about the same physical device.
            this.#trackedDevices.set(serialNumber, trackedDevice);
            let homeName = this.#rawData[deviceData.nest_google_home_uuid]?.home?.name;
            if (deviceType !== DEVICE_TYPE.WEATHER) {
              this.log?.warn?.(
                'Device "%s"%s is disabled in the configuration and will be ignored',
                deviceData.description,
                (homeName?.trim?.() ?? '') !== '' ? ' in "' + homeName + '"' : '',
              );
            }
            let accessory = this.cachedAccessories.find((entry) => entry?.UUID === trackedDevice.uuid);
            if (accessory !== undefined) {
              try {
                this.api.unregisterPlatformAccessories(HomeKitDevice.PLUGIN_NAME, HomeKitDevice.PLATFORM_NAME, [accessory]);
              } catch {
                // Retain exclusion tracking even when Homebridge cannot remove the cached accessory.
              }
            }
            continue;
          }

          // Cameras can read through the same route without waiting behind a snapshot.
          let get = (values, access) => this.#get(trackedDevice, values, access);
          trackedDevice.instance = new deviceModule.class(this.cachedAccessories, this.api, deviceData, camera === true ? get : undefined);
          trackedDevice.uuid = trackedDevice.instance.uuid;
          this.#trackedDevices.set(serialNumber, trackedDevice);
          // Setup may read provisional routes. Writes require a ready device.
          HomeKitDevice.message(trackedDevice.uuid, HomeKitDevice.SET, async (values) => {
            await this.#set(trackedDevice, values);
          });
          HomeKitDevice.message(trackedDevice.uuid, HomeKitDevice.GET, get);
        }

        if (trackedDevice.exclude === true) {
          continue;
        }

        if (trackedDevice.source !== newSource || trackedDevice.nest_google_device_uuid !== resourceId) {
          this.log?.debug?.(
            'Using %s API as data source for "%s" from account "%s"',
            newSource,
            deviceData.description,
            this.#accounts.get(resourceData.connection)?.name,
          );
          // Source selection changes routing and credentials, never accessory identity.
          trackedDevice.source = newSource;
          trackedDevice.nest_google_device_uuid = resourceId;
        } else if (trackedDevice.ready === true && result.unchangedFields !== undefined) {
          // Only same-owner updates can reuse existing values. New accessories
          // and source replacements always receive the complete mapping.
          for (let field of result.unchangedFields) {
            delete deviceData[field];
          }
        }

        // UPDATE hooks may issue requests, so install the selected routes before
        // delivering state and refresh camera credentials from the current session.
        trackedDevice.routes = result.routes;
        if (trackedDevice.ready !== true) {
          // Reuse partially configured services/controllers, updating the same
          // instance when discovery supplies fresh state or selects another source.
          if (creating !== true) {
            await trackedDevice.instance.update(deviceData);
          }
          let accessoryName =
            (trackedDevice.instance.deviceData.manufacturer?.trim() || 'Nest') +
            ' ' +
            trackedDevice.type
              .replace(/([a-z])([A-Z])/g, '$1 $2')
              .replace(/[^a-zA-Z0-9 ]+/g, ' ')
              .toLowerCase()
              .replace(/\b\w/g, (character) => character.toUpperCase());
          if (
            (await trackedDevice.instance.add({
              hapAccessoryName: accessoryName,
              hapCategory: getDeviceHKCategory(trackedDevice.type),
              enableHistory: trackedDevice.instance.deviceData.eveHistory === true,
            })) !== true
          ) {
            continue;
          }
          // Ingestion and shutdown can retire the source while ADD is awaiting
          // HomeKit. Use the same removal path for unfinished and ready records.
          if (this.#rawData[resourceId] === undefined || this.#accounts === undefined) {
            await this.#removeDevice(resourceId);
            continue;
          }
          trackedDevice.ready = true;
          // Authentication can refresh during ADD. Apply its current credentials
          // before the first active UPDATE, without queueing refreshes into setup.
          if (camera === true) {
            deviceData.apiAccess = this.#cameraAccess(resourceData);
          }
        }
        await HomeKitDevice.message(trackedDevice.uuid, HomeKitDevice.UPDATE, deviceData);
      }
    }

    for (let resourceId of removed) {
      // Ingestion can restore this resource while accessory delivery is awaiting HomeKit.
      if (this.#rawData[resourceId] === undefined) {
        await this.#removeDevice(resourceId);
      }
    }
  }

  // HomeKit routing: adapt device requests to the selected account/API without
  // interpreting cloud settings here; protocol validation belongs to each client.
  #route(device, values, access) {
    if (this.#trackedDevices.get(device.serialNumber) !== device || typeof values !== 'object' || values === null) {
      return;
    }

    let selected = this.#rawData[device.nest_google_device_uuid];
    let resource = this.#rawData[device.routes?.get(values.uuid)];
    if (resource === undefined || resource.connection !== selected?.connection || resource.source !== selected?.source) {
      return;
    }

    // A stream may only use the selected camera and its current login.
    let account = this.#accounts?.get(resource.connection);
    if (access !== undefined) {
      if (values.uuid !== device.nest_google_device_uuid || access?.accountUUID !== resource.connection) {
        return;
      }
      if (account?.authorised !== true || account.oauth2 !== access.oauth2) {
        return;
      }
    }

    return { account, resource, api: account?.sources?.get(resource.source)?.api };
  }

  async #set(device, values) {
    let route = this.#route(device, values);
    if (device.ready !== true || route?.account?.authorised !== true) {
      throw new Error('SET requires an available authorised device account');
    }

    let { api, resource } = route;
    if (typeof api?.set !== 'function') {
      throw new Error('SET is not supported for the selected device data source');
    }

    // HomeKit's routing identifier belongs to this adapter, not the cloud API.
    let settings = { ...values };
    delete settings.uuid;
    return await api.set(resource.resourceId, settings);
  }

  async #get(device, values, access) {
    let route = this.#route(device, values, access);
    if (route === undefined) {
      return;
    }

    let { account, resource, api } = route;
    // Dispatch each query to the selected source without falling back to another API.
    for (let key of Object.keys(values)) {
      if (key === 'uuid') {
        continue;
      }

      // Object-valued queries supply API parameters; legacy true flags use defaults.
      let parameters = typeof values[key] === 'object' && values[key] !== null ? values[key] : undefined;

      // Failed queries return no value for this field and leave the other queries available.
      values[key] = undefined;

      // Background polls continue while AccountSession restores authentication.
      // Leave queries unanswered until recovery instead of logging each poll as a failure.
      if (account?.authorised !== true) {
        continue;
      }

      try {
        if (typeof api?.get !== 'function') {
          throw new Error('GET is not supported for the selected device data source');
        }
        let result = await api.get(resource.resourceId, key, parameters);
        // A camera lookup can outlive the device, login or source that requested it.
        if (access !== undefined) {
          let current = this.#route(device, values, access);
          if (current?.account !== account || current.api !== api) {
            return;
          }
        }
        values[key] = result;
      } catch (error) {
        // Shutdown disconnects accounts and cancels outstanding camera snapshots.
        if (key === 'camera_snapshot' && this.#accounts === undefined) {
          continue;
        }
        let request = { camera_snapshot: 'Camera snapshot', location_weather: 'Weather', camera_events: 'Camera events' }[key] ?? key;
        this.log?.debug?.(
          '%s request failed for device uuid "%s". Error was "%s"',
          request,
          resource.resourceId,
          typeof error?.message === 'string' ? error.message : String(error),
        );
      }
    }

    return values;
  }
}
