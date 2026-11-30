// Nest Accfactory settings server
// Part of homebridge-nest-accfactory
//
// Serves /accounts/test with one isolated Nest, Google or Google Home connection
// check at a time. AccountSession owns validation, deadlines and cleanup; replies
// contain only success/failed/timeout, without starting discovery or subscriptions.
//
// The UI owns configuration saving. Only routine IPC route notices are suppressed;
// other console output is preserved.
//
// Code version 2026.11.30
// Mark Hulskamp
'use strict';

// Define external modules
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';

// Define our modules
import AccountSession from '../dist/accountsession.js';

// The helper logs route names unconditionally; suppress only our routine IPC notice.
const uiConsole = globalThis.console;
const writeLog = uiConsole.log.bind(uiConsole);
uiConsole.log = (...args) => {
  if (args.length === 2 && args[0] === 'Incoming Request:' && args[1] === '/accounts/test') {
    return;
  }
  writeLog(...args);
};

export class NestAccfactoryUiServer extends HomebridgePluginUiServer {
  #checking = false;

  constructor() {
    super();
    this.onRequest('/accounts/test', (payload) => this.#testConnection(payload));
    this.ready();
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
