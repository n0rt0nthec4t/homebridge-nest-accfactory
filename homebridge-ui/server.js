// Nest Accfactory settings server
// Part of homebridge-nest-accfactory
//
// Runs isolated account checks and bounded home and device discovery. Discovery reuses
// the API clients and plugin identity maps without constructing accessories.
// Temporary sessions, subscriptions and timers are retired before replying.
//
// The UI owns configuration saving. Only routine IPC route notices are suppressed;
// other console output is preserved.
//
// Code version 2026.11.30
// Mark Hulskamp
'use strict';

// Define external modules
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';

// Define node.js modules
import { setTimeout, clearTimeout } from 'node:timers';

// Define our modules
import AccountSession from '../dist/accountsession.js';
import Accounts from '../dist/accounts.js';
import { loadDeviceModules, discoverDevices } from '../dist/devices.js';
import { getResourceKey } from '../dist/utils.js';

// The helper logs route names unconditionally; suppress only our routine IPC notice.
const uiConsole = globalThis.console;
const writeLog = uiConsole.log.bind(uiConsole);
uiConsole.log = (...args) => {
  if (args.length === 2 && args[0] === 'Incoming Request:' && ['/accounts/test', '/devices/discover'].includes(args[1]) === true) {
    return;
  }
  writeLog(...args);
};

export class NestAccfactoryUiServer extends HomebridgePluginUiServer {
  #checking = false;
  #discovering = false;

  constructor() {
    super();
    this.onRequest('/accounts/test', (payload) => this.#testConnection(payload));
    this.onRequest('/devices/discover', (payload) => this.#discoverDevices(payload));
    this.ready();
  }

  // The UI supplies its current accounts, never a device routing ID or backend URL.
  // Return only projected identities; raw traits and credentials stay in this process.
  async #discoverDevices(payload) {
    if (this.#discovering === true) {
      throw new RequestError('Device discovery is already in progress.');
    }
    if (Array.isArray(payload?.accounts) !== true || payload.accounts.length > 20) {
      return { status: 'failed', devices: [], homes: [] };
    }
    this.#discovering = true;
    let manager;
    const pending = new Map();
    try {
      const modules = await loadDeviceModules(undefined, 'plugins');
      manager = Accounts.fromConfig(
        { accounts: payload.accounts },
        {
          discoveryOnly: true,
          onData: (uuid, batch) => pending.get(uuid)?.accept(batch) ?? false,
        },
      );
      if (manager.size === 0) {
        return { status: 'failed', devices: [], homes: [] };
      }

      // Each account owns its deadline and quiet interval. A complete snapshot
      // finishes immediately; streamed identities remain explicitly partial.
      const results = await Promise.all(
        [...manager.entries()].map(
          ([uuid, account]) =>
            new Promise((resolve) => {
              const raw = Object.create(null);
              let active = true;
              let settle;
              let deadline;
              const finish = (status) => {
                if (active !== true) {
                  return;
                }
                active = false;
                clearTimeout(settle);
                clearTimeout(deadline);
                for (const source of account.sources.values()) {
                  source.api.disconnect();
                }
                account.session.disconnect();
                const devices = discoverDevices(raw, modules, manager);
                // Home configuration matches names, not account-specific resource IDs.
                // Project only names; addresses, traits and routing IDs remain private.
                const homes = Object.values(raw)
                  .filter((resource) => typeof resource.home?.name === 'string' && resource.home.name.trim() !== '')
                  .map((resource) => ({ name: resource.home.name.trim() }));
                resolve({
                  status: status !== 'success' && (devices.length > 0 || homes.length > 0) ? 'partial' : status,
                  devices,
                  homes,
                  priority: account.sources.get(account.primarySource).priority,
                });
              };
              pending.set(uuid, {
                finish,
                accept: (batch) => {
                  if (active !== true || batch.source !== account.primarySource || batch.isCurrent() !== true) {
                    return false;
                  }
                  for (const change of batch.changes) {
                    const key = getResourceKey(uuid, batch.source, change.resourceId, change.kind);
                    if (change.remove === true) {
                      delete raw[key];
                    } else {
                      raw[key] = {
                        connection: uuid,
                        source: batch.source,
                        mappingId: change.mappingId ?? key,
                        value: { ...raw[key]?.value, ...change.value },
                        home: change.home ?? raw[key]?.home,
                      };
                    }
                  }
                  clearTimeout(settle);
                  // Recheck source ownership when this callback runs; a retired read
                  // cannot confirm completion or finish a newer subscription's result.
                  settle = setTimeout(
                    () => {
                      if (batch.isCurrent() === true) {
                        finish(batch.discoveryComplete === true ? 'success' : 'partial');
                      }
                    },
                    batch.discoveryComplete === true ? 0 : 3000,
                  );
                  return true;
                },
              });
              deadline = setTimeout(() => finish('timeout'), 20000);
              account.sources
                .get(account.primarySource)
                .api.connect()
                .catch(() => finish('failed'));
            }),
        ),
      );
      // Serial identity is independent of the account that discovered it. Keep
      // only one entry per serial without persisting account associations in overrides.
      const identities = new Map();
      const homeNames = new Map();
      for (const result of results) {
        for (const home of result.homes) {
          const key = home.name.toUpperCase();
          if (homeNames.has(key) !== true) {
            homeNames.set(key, home);
          }
        }
        for (const device of result.devices) {
          const previous = identities.get(device.serialNumber);
          if (previous === undefined || result.priority > previous.priority) {
            identities.set(device.serialNumber, { priority: result.priority, device });
          }
        }
      }
      const devices = [...identities.values()].map((entry) => entry.device);
      const homes = [...homeNames.values()];
      const status =
        results.every((result) => result.status === 'success') === true
          ? 'success'
          : devices.length > 0 || homes.length > 0 || results.some((result) => result.status === 'partial') === true
            ? 'partial'
            : results.some((result) => result.status === 'timeout') === true
              ? 'timeout'
              : 'failed';
      return { status, devices, homes };
    } catch {
      return { status: 'failed', devices: [], homes: [] };
    } finally {
      for (const run of pending.values()) {
        run.finish('failed');
      }
      manager?.shutdown();
      this.#discovering = false;
    }
  }

  async #testConnection(payload) {
    if (this.#checking === true) {
      throw new RequestError('An account connection check is already in progress.');
    }
    this.#checking = true;
    try {
      // The shared helper validates account fields and the Google cookie destination,
      // uses a 15-second deadline, and returns only success, failed or timeout.
      return { status: await AccountSession.testConnection(payload) };
    } catch {
      // IPC errors must never expose backend error bodies or supplied credentials.
      return { status: 'failed' };
    } finally {
      this.#checking = false;
    }
  }
}

new NestAccfactoryUiServer();
