// Isolate IPC, authentication and source startup; retain the real identity collector.
import timers from 'node:timers';
import { EventEmitter } from 'node:events';
import { importSource } from './import-source.js';
const { discoverDevices } = await importSource(new URL('../../src/devices.js', import.meta.url));
export { discoverDevices };
export const runtime = { calls: [] };
export const isMainThread = true;
export const parentPort = undefined;
export const workerData = undefined;
export class Worker extends EventEmitter {
  constructor(url, options) {
    super();
    runtime.workers ??= [];
    runtime.workers.push(this);
    this.url = url;
    this.options = options;
    if (runtime.workerThrow === true) {
      throw new Error('Worker unavailable');
    }
    if (runtime.workerPending !== true) {
      queueMicrotask(() => this.emit('message', runtime.workerResult ?? { status: 'ready', version: '8.0', hardware: false }));
    }
  }

  async terminate() {
    this.terminated = true;
  }
}
export let server = undefined;
export class RequestError extends Error {}
export class HomebridgePluginUiServer {
  constructor() {
    server = this;
    this.routes = new Map();
  }

  onRequest(key, handler) {
    this.routes.set(key, handler);
  }

  ready() {}
}
export default class Session {
  static async testConnection(account) {
    runtime.calls.push(account);
    if (runtime.fail === true) {
      throw new Error('private-cookie');
    }
    return await (runtime.pending ?? runtime.status);
  }
}
export class Accounts {
  static fromConfig(config, options) {
    runtime.options = options;
    runtime.config = config;
    return runtime.createManager?.(config, options) ?? runtime.manager;
  }
}
export async function loadDeviceModules() {
  return new Map([
    [
      'Camera',
      {
        identifyDevice: (raw, key, type, config) => {
          runtime.identityConfig = config;
          return raw[key].value.identity;
        },
      },
    ],
  ]);
}

export function setTimeout(...args) {
  if (args[1] === 20000 && runtime.workerTimeout === true) {
    args[1] = 1;
  }
  return timers.setTimeout(...args);
}
export function clearTimeout(...args) {
  return timers.clearTimeout(...args);
}
