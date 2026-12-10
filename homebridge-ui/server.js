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
// Code version 2026.12.10
// Mark Hulskamp
'use strict';

// Define external modules
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';

// Define node.js modules
import { setTimeout, clearTimeout } from 'node:timers';
import { isDeepStrictEqual } from 'node:util';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

// Define our modules
import AccountSession from '../dist/accountsession.js';
import Accounts from '../dist/accounts.js';
import { loadDeviceModules, discoverDevices } from '../dist/devices.js';
import { getResourceKey } from '../dist/utils.js';
import FFmpeg from '../dist/plugins/camera/ffmpeg.js';

// The helper logs route names unconditionally; suppress only our routine IPC notice.
const uiConsole = globalThis.console;
const writeLog = uiConsole.log.bind(uiConsole);
uiConsole.log = (...args) => {
  if (
    args.length === 2 &&
    args[0] === 'Incoming Request:' &&
    ['/accounts/test', '/devices/discover', '/ffmpeg/check'].includes(args[1]) === true
  ) {
    return;
  }
  writeLog(...args);
};

export class NestAccfactoryUiServer extends HomebridgePluginUiServer {
  #checking = false;
  #discovering = false;
  #inventoryReads = 0;
  #ffmpegCheck = undefined;

  constructor() {
    super();
    this.onRequest('/accounts/test', (payload) => this.#testConnection(payload));
    this.onRequest('/devices/discover', (payload) => this.#discoverDevices(payload));
    this.onRequest('/ffmpeg/check', (payload) => this.#checkFFmpeg(payload));
    this.ready();
  }

  async #checkFFmpeg(payload) {
    // A trusted settings editor may choose an executable, never shell syntax or
    // worker code. Keep its path bounded and reject control characters before probing.
    if (
      payload === null ||
      typeof payload !== 'object' ||
      Array.isArray(payload) === true ||
      (payload.path !== undefined &&
        (typeof payload.path !== 'string' || payload.path.length > 4096 || /[\x00-\x1f\x7f]/.test(payload.path)))
    ) {
      throw new RequestError('Invalid FFmpeg path');
    }
    let path = payload.path?.trim() || undefined;
    if (this.#ffmpegCheck !== undefined) {
      if (this.#ffmpegCheck.path === path) {
        return this.#ffmpegCheck.result;
      }
      throw new RequestError('An FFmpeg check is already in progress');
    }
    // The library's synchronous probes each have deadlines. A worker keeps IPC
    // responsive and gives the complete operation an additional overall deadline.
    let worker = new Worker(new URL(import.meta.url), { workerData: { ffmpegCheck: true, path } });
    let timer = undefined;
    let result = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ status: 'timeout' }), 20000);
      worker.once('message', resolve);
      worker.once('error', () => resolve({ status: 'failed' }));
      worker.once('exit', () => resolve({ status: 'failed' }));
    });
    this.#ffmpegCheck = { path, result };
    try {
      return await result;
    } finally {
      clearTimeout(timer);
      // Retire the worker before accepting another probe. Do not expose process
      // errors or FFmpeg stderr to the browser.
      await worker.terminate();
      this.#ffmpegCheck = undefined;
    }
  }

  // The UI supplies its current accounts, never a device routing ID or backend URL.
  // Return only projected identities; raw traits and credentials stay in this process.
  async #discoverDevices(payload) {
    if (this.#discovering === true || this.#inventoryReads > 0) {
      throw new RequestError('Device discovery is already in progress.');
    }
    if (Array.isArray(payload?.accounts) !== true || payload.accounts.length > 20) {
      return { status: 'failed', devices: [], homes: [] };
    }
    this.#discovering = true;
    try {
      let results = undefined;
      if (payload.accountResults === true) {
        // Correlate each projected result to its input position without sending
        // credentials or runtime routing IDs back to the browser. Isolated
        // registries keep skipped/invalid rows from shifting account ownership.
        results = new Array(payload.accounts.length);
        let next = 0;
        await Promise.all(
          Array.from({ length: Math.min(3, payload.accounts.length) }, async () => {
            while (next < payload.accounts.length) {
              const index = next++;
              const [result = { status: 'failed', devices: [], homes: [] }] = await this.#readInventory(
                [payload.accounts[index]],
                payload.deviceOverrides,
              );
              results[index] = { ...result, index, priority: result.priority ?? 0 };
            }
          }),
        );
      } else {
        results = await this.#readInventory(payload.accounts, payload.deviceOverrides);
      }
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
        results.length > 0 && results.every((result) => result.status === 'success') === true
          ? 'success'
          : devices.length > 0 || homes.length > 0 || results.some((result) => result.status === 'partial') === true
            ? 'partial'
            : results.some((result) => result.status === 'timeout') === true
              ? 'timeout'
              : 'failed';
      return {
        status,
        devices,
        homes,
        ...(payload.accountResults === true
          ? {
              accounts: results.map((result) => ({
                index: result.index,
                status: result.status,
                verification: result.verification,
                devices: result.devices,
                homes: result.homes,
                priority: result.priority,
              })),
            }
          : {}),
        ...(payload.verifyConnection === true && results.length === 1
          ? { verification: results[0].verification, priority: results[0].priority }
          : {}),
      };
    } catch {
      return { status: 'failed', devices: [], homes: [] };
    } finally {
      this.#discovering = false;
    }
  }

  // Each read owns its temporary registry and cleanup. Request admission and
  // multi-account presentation stay with the caller, never recurse into IPC routes.
  async #readInventory(accounts, deviceOverrides = []) {
    let manager = undefined;
    const pending = new Map();
    try {
      const modules = await loadDeviceModules(undefined, 'plugins');
      manager = Accounts.fromConfig(
        { accounts },
        {
          discoveryOnly: true,
          onData: (uuid, batch) => pending.get(uuid)?.accept(batch) ?? false,
        },
      );
      if (manager.size === 0) {
        return [];
      }

      // Each account owns its deadline and quiet interval. A complete snapshot
      // finishes immediately; streamed identities remain explicitly partial.
      return await Promise.all(
        [...manager.entries()].map(
          ([uuid, account]) =>
            new Promise((resolve) => {
              const raw = Object.create(null);
              let inventory = { devices: new Map(), homes: new Map() };
              let active = true;
              let settle = undefined;
              let deadline = undefined;
              const finish = (status) => {
                if (active !== true) {
                  return;
                }
                active = false;
                // Capture authentication before disconnect clears session state.
                // A failed inventory read does not invalidate a successful login.
                const verification = account.authorised === true ? 'success' : status === 'timeout' ? 'timeout' : 'failed';
                clearTimeout(settle);
                clearTimeout(deadline);
                for (const source of account.sources.values()) {
                  source.api.disconnect();
                }
                account.session.disconnect();
                const devices = [...inventory.devices.values()];
                const homes = [...inventory.homes.values()];
                resolve({
                  status: status !== 'success' && (devices.length > 0 || homes.length > 0) ? 'partial' : status,
                  devices,
                  homes,
                  priority: account.sources.get(account.primarySource).priority,
                  verification,
                });
              };
              pending.set(uuid, {
                finish,
                accept: (batch) => {
                  if (active !== true || batch.source !== account.primarySource || batch.isCurrent() !== true) {
                    return false;
                  }
                  let topologyChanged = false;
                  for (const change of batch.changes) {
                    const key = getResourceKey(uuid, batch.source, change.resourceId, change.kind);
                    topologyChanged ||= change.remove === true ? raw[key] !== undefined : raw[key] === undefined;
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
                  let identityChanged = false;
                  if (batch.changes.length > 0) {
                    // Only projected identities affect readiness. Live temperatures,
                    // activity and repeated trait snapshots must not keep discovery
                    // open until its deadline. Maps compare independent of arrival order.
                    const next = {
                      devices: new Map(
                        discoverDevices(raw, modules, manager, undefined, { devices: deviceOverrides }).map((device) => [
                          device.serialNumber,
                          device,
                        ]),
                      ),
                      homes: new Map(
                        Object.values(raw)
                          .filter((resource) => typeof resource.home?.name === 'string' && resource.home.name.trim() !== '')
                          .map((resource) => [resource.home.name.trim().toUpperCase(), { name: resource.home.name.trim() }]),
                      ),
                    };
                    identityChanged = isDeepStrictEqual(inventory, next) === false;
                    inventory = next;
                  }
                  // New or removed resources retain their quiet interval even if
                  // their identifying traits have not arrived. Streamed results are
                  // still partial; only an explicit source snapshot confirms success.
                  if (settle === undefined || topologyChanged === true || identityChanged === true || batch.discoveryComplete === true) {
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
                  }
                  return true;
                },
              });
              // Allow the 30-second graph request plus bounded device identity reads.
              deadline = setTimeout(() => finish('timeout'), 45000);
              account.sources
                .get(account.primarySource)
                .api.connect()
                .catch(() => finish('failed'));
            }),
        ),
      );
    } catch {
      // Retire this registry before its caller proceeds to another account.
      // Failed imports or account setup must not leak credentials through IPC.
      return [];
    } finally {
      for (const run of pending.values()) {
        run.finish('failed');
      }
      manager?.shutdown();
    }
  }

  async #testConnection(payload) {
    const discovery = payload?.discover === true;
    // Startup and refresh share up to three isolated inventory reads.
    // Authentication-only checks and batch discovery cannot overlap those reads.
    if (
      this.#checking === true ||
      (discovery === true ? this.#inventoryReads >= 3 || this.#discovering === true : this.#inventoryReads > 0)
    ) {
      throw new RequestError('An account connection check is already in progress.');
    }
    if (discovery === true) {
      this.#inventoryReads += 1;
    } else {
      this.#checking = true;
    }
    try {
      if (payload?.discover === true) {
        // Saved enabled accounts verify and discover through one isolated session.
        // Disabled accounts and credential drafts retain authentication-only checks.
        const [result = { status: 'failed', devices: [], homes: [] }] = await this.#readInventory([payload], payload.deviceOverrides);
        return {
          status: result.verification ?? 'failed',
          discoveryStatus: result.status,
          devices: result.devices,
          homes: result.homes,
          priority: result.priority ?? 0,
        };
      }
      // The shared helper validates account fields and the Google cookie destination,
      // uses a 15-second deadline, and returns only success, failed or timeout.
      return { status: await AccountSession.testConnection(payload) };
    } catch {
      // IPC errors must never expose backend error bodies or supplied credentials.
      return { status: 'failed' };
    } finally {
      if (discovery === true) {
        this.#inventoryReads -= 1;
      } else {
        this.#checking = false;
      }
    }
  }
}

if (isMainThread === true) {
  new NestAccfactoryUiServer();
} else if (workerData?.ffmpegCheck === true) {
  // The same module owns its worker entry point. Loading it must not start a
  // second IPC server or any account sessions in the probe worker.
  try {
    let ffmpeg = new FFmpeg(workerData.path);
    let requirements = FFmpeg.MINIMUM_REQUIREMENTS;
    let valid = ffmpeg.hasMinimumSupport(requirements);
    let missing = [];
    if (typeof ffmpeg.version === 'string' && valid === false) {
      for (let [names, label, supports, direction] of [
        [requirements.encoders, 'encoder', ffmpeg.supportsEncoder],
        [requirements.decoders, 'decoder', ffmpeg.supportsDecoder],
        [requirements.demuxers, 'demuxer', ffmpeg.supportsDemuxer],
        [requirements.inputProtocols, 'input protocol', ffmpeg.supportsProtocol, 'input'],
        [requirements.outputProtocols, 'output protocol', ffmpeg.supportsProtocol, 'output'],
      ]) {
        for (let name of names) {
          if (supports.call(ffmpeg, name, direction) === false) {
            missing.push(name + ' ' + label);
          }
        }
      }
    }
    parentPort.postMessage({
      status: typeof ffmpeg.version !== 'string' ? 'unavailable' : valid === true ? 'ready' : 'unsupported',
      version: ffmpeg.version,
      requiredVersion: requirements.version,
      missing,
      // Failed compatibility does not establish hardware unavailability.
      hardware: valid === true ? ffmpeg.supportsHardwareH264 : undefined,
    });
  } catch {
    parentPort.postMessage({ status: 'failed' });
  }
}
