// Accounts
// Part of homebridge-nest-accfactory
//
// Registers AccountSessions and API clients for enabled configured accounts.
// Identical Google Home connections use the first enabled entry's runtime owner.
// Startup selects protobuf unless a Google Home account opts into HomeGraph.
//
// AccountSession owns authentication and refresh; API clients own source caches,
// subscriptions and transports. Notifications are serialized per account and
// acknowledge System cache commits independently of HomeKit delivery. System owns
// the combined resource view and accessories.
//
// Code version 2026.12.22
// Mark Hulskamp
'use strict';

// Define node.js modules
import crypto from 'node:crypto';

// Define our modules
import AccountSession from './accountsession.js';
import { accountCredentials } from './credentials.js';
import GoogleProtobufAPI from '../api/protobuf.js';
import HomeGraphAPI from '../api/homegraph.js';

// Define constants
import { ACCOUNT_TYPE, DATA_SOURCE } from '../consts.js';

export default class Accounts {
  #accounts = new Map(); // Stable account objects, keyed by their runtime UUID.
  #log = undefined;

  constructor(options = {}) {
    if (options !== null && typeof options === 'object') {
      this.#log = options?.log;
    }
  }

  static fromConfig(config = {}, options = {}) {
    let manager = new Accounts(options);
    let connections = new Set();

    // Configuration processing supplies defaults. Build fresh
    // runtime state here so timers, credentials and API clients stay out of config.
    for (let account of config.accounts || []) {
      if (account?.exclude === true) {
        options?.log?.warn?.('Account "%s" is disabled in the configuration and will be ignored', account?.name);
        continue;
      }

      // A blank UI account row must not create a session or start authentication.
      if (typeof account?.name !== 'string' || account.name.trim() === '') {
        continue;
      }

      // Keep configured credentials separate from the short-lived session token
      // installed after login. Refresh must repeat the original account's auth flow.
      let type = typeof account.type === 'string' ? account.type.trim().toLowerCase() : undefined;
      let credentials = undefined;
      try {
        credentials = accountCredentials(type, { ...account, type });
      } catch {
        // Incomplete or invalid rows must not allocate sessions or API clients.
        continue;
      }

      let fingerprint = undefined;
      if (type === ACCOUNT_TYPE.GOOGLE_HOME) {
        // Compare validated configuration before the session generates a missing
        // device ID. The first enabled match owns authentication and both clients.
        fingerprint = crypto
          .createHash('sha256')
          .update(
            JSON.stringify([
              credentials.refreshToken,
              credentials.deviceId ?? null,
              account.fieldTest === true,
              account.useHomeGraph === true,
            ]),
          )
          .digest('hex');
        if (connections.has(fingerprint) === true) {
          continue;
        }
        connections.add(fingerprint);
      }

      let uuid = crypto.randomUUID();
      let session = new AccountSession(
        {
          name: account.name.trim(),
          type,
          fieldTest: account.fieldTest === true,
          ...credentials,
          ...(type === ACCOUNT_TYPE.GOOGLE_HOME ? { useHomeGraph: account.useHomeGraph === true } : {}),
        },
        {
          uuid,
          log: manager.#log,
          onAuthorised: typeof options?.onAuthorised === 'function' ? options.onAuthorised : undefined,
        },
      );

      // Keep the same account object throughout refresh. The protobuf client and
      // camera credential updates must see the newly installed session details.
      let entry = session.account;
      entry.session = session;
      entry.primarySource =
        type === ACCOUNT_TYPE.GOOGLE_HOME && account.useHomeGraph === true ? DATA_SOURCE.HOMEGRAPH : DATA_SOURCE.PROTOBUF;

      manager.#accounts.set(uuid, entry);
      manager.#createAPIClients(uuid, entry, options ?? {}, fingerprint);
    }

    return manager;
  }

  #createAPIClients(uuid, account, { onData, discoveryOnly, storage }, fingerprint) {
    let dataQueue = Promise.resolve(); // Serialize notifications to System for this account.
    let options = {
      uuid,
      discoveryOnly: discoveryOnly === true,
      session: account.session,
      log: this.#log,
      onData:
        typeof onData !== 'function'
          ? undefined
          : (batch) => {
              // Await System's cache commit,
              // not HomeKit delivery, so ingestion can satisfy pending snapshot queries.
              let run = dataQueue.then(() => {
                if (this.#accounts.get(uuid) === account && batch.isCurrent() === true) {
                  return onData(uuid, batch);
                }

                // The account or subscription was retired while this batch waited for its turn.
                return false;
              });

              // A rejected commit must reach the producing API so it can retry.
              // Recover the queue tail separately so later batches can still commit.
              dataQueue = run.catch(() => {});

              return run;
            },
    };

    // Clients survive session refresh; each owns its subscription identity and retry timer.
    account.homegraphAPI = new HomeGraphAPI({
      ...options,
      // Only the primary HomeGraph receiver persists enrollment; UI checks and
      // Protobuf's lightweight camera lookup must not read or replace it.
      pushStorage:
        account.primarySource === DATA_SOURCE.HOMEGRAPH && discoveryOnly !== true && storage !== undefined
          ? { store: storage, key: 'homebridge-nest-accfactory.push.' + fingerprint + '.json' }
          : undefined,
    });
    // Both sources resolve camera IDs through this account's HomeGraph client,
    // keeping the shared request/cache independent of individual camera lifetimes.
    account.googleProtobufAPI = new GoogleProtobufAPI({
      ...options,
      cameraIds: (id) => account.homegraphAPI.getCameraIds(id),
    });

    // Declare source ownership and preference once; System consumes this registry
    // without interpreting protocol names or choosing a client implementation.
    account.sources = new Map([
      [DATA_SOURCE.PROTOBUF, { api: account.googleProtobufAPI, priority: 0 }],
      [DATA_SOURCE.HOMEGRAPH, { api: account.homegraphAPI, priority: 1 }],
    ]);
  }

  // Start authentication and the primary API. Session and subscription retry
  // loops own later attempts; startup must not wait for the first cloud data.
  start(uuid) {
    let account = this.#accounts.get(uuid);

    if (account === undefined) {
      return false;
    }

    if (account.allowRetry !== false) {
      let api = account.sources.get(account.primarySource).api;
      api.connect().catch((error) => {
        // Authentication already reports account failures. Log API startup failures separately.
        if (account.authorised === true) {
          this.#log?.debug?.('Unable to connect API for account "%s": %s', account.name, String(error));
        }
      });
    }

    return true;
  }

  get size() {
    return this.#accounts.size;
  }

  get(uuid) {
    return this.#accounts.get(uuid);
  }

  entries() {
    return this.#accounts.entries();
  }

  // Disconnect sessions before clearing identities: clients first retire their
  // timers, transports and snapshot waiters, then late queued batches become stale.
  shutdown() {
    for (let account of this.#accounts.values()) {
      account.session.disconnect();
    }

    this.#accounts.clear();
  }
}
