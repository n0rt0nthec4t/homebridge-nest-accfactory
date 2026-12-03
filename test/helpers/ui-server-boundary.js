// Isolate IPC, authentication and source startup; retain the real identity collector.
import timers from 'node:timers';
import { importSource } from './import-source.js';
const { discoverDevices } = await importSource(new URL('../../src/devices.js', import.meta.url));
export { discoverDevices };
export const runtime = { calls: [] };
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
  return new Map([['Camera', { identifyDevice: (raw, key) => raw[key].value.identity }]]);
}

export function setTimeout(...args) {
  return timers.setTimeout(...args);
}
export function clearTimeout(...args) {
  return timers.clearTimeout(...args);
}
