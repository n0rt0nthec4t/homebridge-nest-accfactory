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
// Code version 2026.12.21
// Mark Hulskamp
'use strict';

// Define external modules
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';

// Define node.js modules
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { setTimeout, clearTimeout } from 'node:timers';
import { isDeepStrictEqual } from 'node:util';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

// Define our modules
import AccountSession from '../dist/accounts/accountsession.js';
import Accounts from '../dist/accounts/accounts.js';
import { loadDeviceModules, discoverDevices } from '../dist/devices.js';
import { getResourceKey } from '../dist/utils.js';
import NestCamera from '../dist/plugins/camera.js';
import FFmpeg from '../dist/camera/ffmpeg.js';

// The helper logs route names unconditionally; suppress only our routine IPC notice.
const uiConsole = globalThis.console;
const writeLog = uiConsole.log.bind(uiConsole);
uiConsole.log = (...args) => {
  if (
    args.length === 2 &&
    args[0] === 'Incoming Request:' &&
    ['/accounts/test', '/accounts/discover', '/ffmpeg/check', '/camera/supportsHKSV3'].includes(args[1]) === true
  ) {
    return;
  }
  writeLog(...args);
};

export class NestAccfactoryUiServer extends HomebridgePluginUiServer {
  #checking = false;
  #inventoryReads = 0;
  #ffmpegCheck = undefined;

  constructor() {
    super();
    this.onRequest('/accounts/test', (payload) => this.#checkAccount(payload, false));
    this.onRequest('/accounts/discover', (payload) => this.#checkAccount(payload, true));
    this.onRequest('/ffmpeg/check', (payload) => this.#checkFFmpeg(payload));
    this.onRequest('/camera/supportsHKSV3', () => {
      // Homebridge may be installed alongside the UI or in its custom plugin directory.
      // Resolve HAP from that Homebridge installation, never from a browser-supplied path.
      try {
        let paths = [process.env.UIX_BASE_PATH, process.env.UIX_CUSTOM_PLUGIN_PATH].filter((path) => isAbsolute(path ?? '') === true);
        let homebridge = createRequire(import.meta.url).resolve('homebridge', paths.length > 0 ? { paths } : undefined);
        return NestCamera.supportsHKSV3(createRequire(homebridge)('@homebridge/hap-nodejs'));
      } catch {
        return false;
      }
    });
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
    let hevc = payload.hevc === true;
    if (this.#ffmpegCheck !== undefined) {
      if (this.#ffmpegCheck.path === path && this.#ffmpegCheck.hevc === hevc) {
        return this.#ffmpegCheck.result;
      }
      throw new RequestError('An FFmpeg check is already in progress');
    }
    // The library's synchronous probes each have deadlines. A worker keeps IPC
    // responsive and gives the complete operation an additional overall deadline.
    let worker = new Worker(new URL(import.meta.url), { workerData: { ffmpegCheck: true, path, hevc } });
    let timer = undefined;
    let result = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ status: 'timeout' }), 20000);
      worker.once('message', resolve);
      worker.once('error', () => resolve({ status: 'failed' }));
      worker.once('exit', () => resolve({ status: 'failed' }));
    });
    this.#ffmpegCheck = { path, hevc, result };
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

  // Each request owns one temporary account. Only projected identities leave the server.
  async #readInventory(payload, checkId) {
    let manager = undefined;
    let accept = undefined;
    let finish = undefined;
    let failed = { status: 'failed', devices: [], homes: [] };
    let deviceOverrides = payload.deviceOverrides ?? [];
    try {
      let modules = await loadDeviceModules(undefined, 'plugins');
      manager = Accounts.fromConfig(
        { accounts: [payload] },
        {
          discoveryOnly: true,
          onAuthorised: () => {
            if (checkId !== undefined) {
              this.pushEvent('account-progress', { checkId, stage: 'authorised' });
            }
          },
          onData: (uuid, batch) => accept?.(uuid, batch) ?? false,
        },
      );
      if (manager.size !== 1) {
        return failed;
      }
      let [[uuid, account]] = manager.entries();
      return await new Promise((resolve) => {
        let raw = Object.create(null);
        let inventory = { devices: new Map(), homes: new Map() };
        let active = true;
        let settle = undefined;
        let completedCurrent = undefined;
        let deadline = undefined;
        let previewTimer = undefined;
        let previewCurrent = undefined;
        let preview = undefined;
        let publishPreview = () => {
          previewTimer = undefined;
          if (active !== true || previewCurrent() !== true || (inventory.homes.size === 0 && preview === undefined)) {
            return;
          }
          // Only disclose projected identities linked to this account's
          // known homes. The final reply also includes unassigned devices.
          let next = {
            homes: [...inventory.homes.values()],
            devices: [...inventory.devices.values()].filter((device) => inventory.homes.has(device.homeName?.toUpperCase())),
            priority: account.sources.get(account.primarySource).priority,
          };
          if (isDeepStrictEqual(preview, next) === false) {
            try {
              this.pushEvent('account-progress', { checkId, stage: 'inventory', ...next });
              preview = next;
            } catch {
              // A lost progress channel must not interrupt the final reply.
            }
          }
        };
        finish = (status) => {
          if (active !== true) {
            return;
          }
          active = false;
          // Capture authentication before disconnect clears session state.
          // A failed inventory read does not invalidate a successful login.
          let verification = account.authorised === true ? 'success' : status === 'timeout' ? 'timeout' : 'failed';
          clearTimeout(settle);
          clearTimeout(deadline);
          clearTimeout(previewTimer);
          for (let source of account.sources.values()) {
            source.api.disconnect();
          }
          account.session.disconnect();
          let devices = [...inventory.devices.values()];
          let homes = [...inventory.homes.values()];
          resolve({
            status: status !== 'success' && (devices.length > 0 || homes.length > 0) ? 'partial' : status,
            streamed: status === 'partial',
            devices,
            homes,
            priority: account.sources.get(account.primarySource).priority,
            verification,
          });
        };
        accept = (owner, batch) => {
          if (owner !== uuid || active !== true || batch.source !== account.primarySource || batch.isCurrent() !== true) {
            return false;
          }
          let topologyChanged = false;
          for (let change of batch.changes) {
            let key = getResourceKey(uuid, batch.source, change.resourceId, change.kind);
            topologyChanged ||= change.remove === true ? raw[key] !== undefined : raw[key] === undefined;
            if (change.remove === true) {
              delete raw[key];
            } else {
              raw[key] = {
                connection: uuid,
                source: batch.source,
                kind: change.kind,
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
            let next = {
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
          // A confirmed discovery snapshot stays pending while its owning
          // subscription remains current; a replacement subscription starts fresh.
          let completed = completedCurrent?.() === true;
          if (completedCurrent !== undefined && completed === false) {
            completedCurrent = undefined;
            clearTimeout(settle);
            settle = undefined;
          }
          // Coalesce bursts of Observe traits independently of the quiet
          // interval. Complete snapshots already return on the next tick.
          if (completed === true || batch.discoveryComplete === true) {
            clearTimeout(previewTimer);
            previewTimer = undefined;
          } else if (checkId !== undefined && identityChanged === true) {
            previewCurrent = batch.isCurrent;
            if (previewTimer === undefined && (inventory.homes.size > 0 || preview !== undefined)) {
              previewTimer = setTimeout(publishPreview, 100);
            }
          }
          if (completed === true) {
            return true;
          }
          // Defer settlement while the active source reports an incomplete initial
          // discovery snapshot; the 45-second hard deadline still bounds stalled streams.
          if (batch.discoveryPending === true && batch.discoveryComplete !== true) {
            clearTimeout(settle);
            settle = undefined;
          } else if (settle === undefined || topologyChanged === true || identityChanged === true || batch.discoveryComplete === true) {
            clearTimeout(settle);
            if (batch.discoveryComplete === true) {
              completedCurrent = batch.isCurrent;
            }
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
        };
        // Allow the 30-second graph request plus bounded device identity reads.
        deadline = setTimeout(() => finish('timeout'), 45000);
        account.sources
          .get(account.primarySource)
          .api.connect()
          .catch(() => finish('failed'));
      });
    } catch {
      // Failed imports or account setup must not leak credentials through IPC.
      return failed;
    } finally {
      finish?.('failed');
      manager?.shutdown();
    }
  }

  async #checkAccount(payload, discovery) {
    // Startup and refresh share up to three isolated inventory reads.
    // Authentication-only checks require exclusive access.
    if (this.#checking === true || (discovery === true ? this.#inventoryReads >= 3 : this.#inventoryReads > 0)) {
      throw new RequestError('An account connection check is already in progress.');
    }
    if (discovery === true) {
      this.#inventoryReads += 1;
    } else {
      this.#checking = true;
    }
    try {
      if (discovery === true) {
        // Saved enabled accounts verify and discover through one isolated session.
        // Disabled accounts and credential drafts retain authentication-only checks.
        // Only single-account requests with a valid correlation ID receive progress.
        let checkId = typeof payload?.checkId === 'string' && /^[a-f0-9]{32}$/.test(payload.checkId) === true ? payload.checkId : undefined;
        let result = await this.#readInventory(payload, checkId);
        return {
          status: result.verification ?? 'failed',
          discoveryStatus: result.status,
          streamed: result.streamed === true,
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
      hardware: valid === true ? ffmpeg.supportsHardwareEncoder('h264') : undefined,
      hardwareHEVC: valid === true && workerData.hevc === true ? ffmpeg.supportsHardwareEncoder('hevc') : undefined,
    });
  } catch {
    parentPort.postMessage({ status: 'failed' });
  }
}
