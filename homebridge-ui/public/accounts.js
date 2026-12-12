// Account configuration, verification and discovery for Nest Accfactory settings
// Part of homebridge-nest-accfactory
//
// stageAccount() validates a reviewed connection, then adds or reconnects an
// account in a configuration copy. Reconnects reject targets changed since setup
// began; unrelated accounts, overrides and unknown fields are preserved.
//
// createAccountSession() coordinates verification and discovery through the
// host's request callback. The host stages and persists configuration changes.
//
// Code version 2026.12.12
// Mark Hulskamp

// Define constants
import { ACCOUNT_TYPE, DEVICE_TYPE } from './constants.js';

// Define our modules
import { accountCredentials } from './credentials.js';

export function stageAccount(configs, { name, type, credentials, target, fieldTest, useHomeGraph } = {}) {
  let usingSso = type === ACCOUNT_TYPE.GOOGLE_HOME;
  if (
    Array.isArray(configs) !== true ||
    typeof name !== 'string' ||
    name.trim() === '' ||
    (fieldTest !== undefined && typeof fieldTest !== 'boolean') ||
    (useHomeGraph !== undefined && (usingSso !== true || typeof useHomeGraph !== 'boolean'))
  ) {
    throw new Error('Invalid account connection');
  }
  credentials = accountCredentials(type, credentials);

  let result = structuredClone(configs);

  // Copy the full document rather than rebuilding schema-known fields: advanced
  // options and unrelated plugin blocks must survive account setup unchanged.
  let blockIndex = result.findIndex((block) => block.platform === 'NestAccfactory');

  if (blockIndex < 0) {
    // An absent plugin block is valid for first setup, but never for reconnect:
    // the account selected earlier would no longer exist in the latest draft.
    if (target !== undefined) {
      throw new Error('Account configuration changed');
    }

    blockIndex = result.length;
    result.push({ platform: 'NestAccfactory', name: 'NestAccfactory' });
  }

  let block = result[blockIndex];

  if (block.accounts !== undefined && Array.isArray(block.accounts) !== true) {
    throw new Error('Invalid account configuration');
  }

  let accounts = block.accounts ?? [];
  let index = accounts.length;

  if (target !== undefined) {
    // Compare the complete selected account before updating it, preserving edits
    // made while authentication was in flight instead of overwriting them.
    index = target.index;
    if (Number.isInteger(index) !== true || accounts[index]?.type !== type || JSON.stringify(accounts[index]) !== target.expected) {
      throw new Error('Account configuration changed');
    }
  }

  let account = {
    // Replace only reviewed fields; advanced options and exclusion stay as saved.
    ...accounts[index],
    name: name.trim(),
    type,
    ...credentials,
  };
  if (usingSso === true && credentials.deviceId === undefined) {
    // A new refresh credential without its device ID must not inherit the old
    // account's enrollment context. Runtime will generate an account-local ID.
    delete account.deviceId;
  }

  if (type === ACCOUNT_TYPE.GOOGLE) {
    for (let key of ['refreshToken', 'deviceId']) {
      delete account[key];
    }
  }

  // Preserve the existing optional field. An explicit environment change during
  // reconnect updates it; a new production account needs no stored default.
  if (typeof fieldTest === 'boolean' && (fieldTest === true || Object.hasOwn(account, 'fieldTest') === true)) {
    account.fieldTest = fieldTest;
  }

  // Backend selection is reviewed with the credential check. Keep the default
  // implicit for new accounts, while allowing an existing opt-in to be disabled.
  if (typeof useHomeGraph === 'boolean' && (useHomeGraph === true || Object.hasOwn(account, 'useHomeGraph') === true)) {
    account.useHomeGraph = useHomeGraph;
  }

  accounts[index] = account;
  block.accounts = accounts;

  return result;
}

// Discovery, manual overrides and duplicate checks share case-insensitive keys.
// Keep the original spelling for display and for saved configuration.
export function overrideKey(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : undefined;
}

// Identify the credentials checked. Cache keys are private comparisons only, never
// displayed or logged; changing credentials immediately invalidates old results.
export const fingerprint = (account) =>
  JSON.stringify([
    account?.type,
    account?.issueToken,
    account?.cookie,
    account?.access_token,
    account?.refreshToken,
    account?.deviceId,
    account?.useHomeGraph === true,
    account?.fieldTest === true,
  ]);

// One owner accepts account responses and publishes temporary inventory. The UI
// receives status and identity rows, never request tokens or credential cache keys.
export function createAccountSession({ request, accounts, deviceOverrides, onChange }) {
  let connectionStates = new Map();
  let discoveryInventories = new Map();
  let connectionChecks = 0;
  let discoveredHomes = new Map();
  let discoveredDevices = new Map();
  let discoveryAccounts = undefined;
  let discoveryAvailable = false;
  let discoveryRequest = 0;
  let discovering = false;
  let closed = false;
  let outcome = undefined;
  let inventoryVersion = 0;
  let accountCount = accounts().length;
  // Names are display-only. Routing depends on credentials, account order
  // and whether each account participates in discovery.
  let discoverySnapshot = () => JSON.stringify(accounts().map((account) => [fingerprint(account), account.exclude === true]));
  let accountSnapshot = discoverySnapshot();
  let setupVerification = undefined;

  function snapshot() {
    return {
      busy: connectionChecks > 0 || discovering === true,
      discovering,
      available: discoveryAvailable,
      homes: discoveredHomes,
      devices: discoveredDevices,
      verification: new Map(
        accounts().map((account, index) => {
          let checked = connectionStates.get(index);
          return [index, checked?.fingerprint === fingerprint(account) ? checked.state : undefined];
        }),
      ),
      outcome,
      inventoryVersion,
    };
  }

  // Every publisher uses the same snapshot. Rendering cannot settle requests or
  // change the source precedence used by another account's inventory.
  let notify = (editedIndex) => {
    if (closed === false) {
      onChange(snapshot(), editedIndex);
    }
  };

  function discoveryIsCurrent() {
    if (discoveryAccounts === undefined) {
      return false;
    }
    // Additions do not retire another account's inventory. Suppliers must retain
    // their credentials, enabled state and relative configuration order.
    let expected = new Set(discoveryAccounts);
    let current = [
      ...new Set(
        accounts()
          .filter((account) => account.exclude !== true)
          .map(fingerprint)
          .filter((key) => expected.has(key)),
      ),
    ];
    return current.length === discoveryAccounts.length && current.every((key, index) => key === discoveryAccounts[index]);
  }

  function reconcile(editedIndex) {
    if (closed === true) {
      return;
    }
    let current = discoverySnapshot();
    if (current === accountSnapshot) {
      if (editedIndex !== undefined) {
        notify(editedIndex);
      }
      return;
    }
    accountSnapshot = current;
    // Removing an account shifts indexes. Credential edits retire only that
    // account's result; toggling Enabled retires its pending operation.
    if (accounts().length < accountCount) {
      connectionStates.clear();
    }
    accountCount = accounts().length;
    for (let [index, checked] of connectionStates) {
      let account = accounts()[index];
      if (
        checked.fingerprint !== fingerprint(account) ||
        (checked.state === 'pending' && checked.excluded !== (account?.exclude === true))
      ) {
        connectionStates.delete(index);
      }
    }
    if (discoveryAccounts !== undefined && discoveryIsCurrent() === false) {
      if (discoveredHomes.size > 0 || discoveredDevices.size > 0) {
        outcome = 'changed';
      }
      discoveryAvailable = false;
      discoveredHomes = new Map();
      discoveredDevices = new Map();
      discoveryAccounts = undefined;
      discoveryInventories.clear();
    }
    notify(editedIndex);
  }

  // Cache inventory by the saved credential identity. A successful account
  // check replaces only that account's inventory, leaving other accounts intact.
  function acceptAccountInventory(account, result) {
    let status = result?.discoveryStatus ?? result?.status;
    let key = fingerprint(account);
    let previous = discoveryInventories.get(key);
    if (Array.isArray(result?.devices) !== true || ['success', 'partial'].includes(status) === false) {
      // A failed refresh also cannot prove removal or confirm completeness.
      if (previous !== undefined) {
        previous.status = 'partial';
      }
      return false;
    }
    let devices = result.devices
      .filter(
        (device) =>
          typeof device?.serialNumber === 'string' &&
          device.serialNumber.trim() !== '' &&
          typeof device.name === 'string' &&
          device.name.trim() !== '' &&
          Object.values(DEVICE_TYPE).includes(device.type) === true,
      )
      .map((device) => ({
        serialNumber: overrideKey(device.serialNumber),
        name: device.name,
        type: device.type,
        ...(typeof device.model === 'string' && device.model.trim() !== '' ? { model: device.model.trim() } : {}),
        ...(typeof device.softwareVersion === 'string' && device.softwareVersion.trim() !== ''
          ? { softwareVersion: device.softwareVersion.trim() }
          : {}),
        ...(typeof device.homeName === 'string' && device.homeName.trim() !== '' ? { homeName: device.homeName.trim() } : {}),
      }));
    let homes = (Array.isArray(result.homes) === true ? result.homes : [])
      .filter((home) => typeof home?.name === 'string' && home.name.trim() !== '')
      .map((home) => ({ name: home.name.trim() }));
    // A partial read supplies no evidence that missing identities were removed.
    // Keep last-known entries from this account while accepting its new values.
    discoveryInventories.set(key, {
      devices:
        status === 'partial' && previous !== undefined
          ? [...new Map([...previous.devices, ...devices].map((device) => [device.serialNumber, device])).values()]
          : devices,
      homes:
        status === 'partial' && previous !== undefined
          ? [...new Map([...previous.homes, ...homes].map((home) => [overrideKey(home.name), home])).values()]
          : homes,
      priority: Number.isFinite(result.priority) === true ? result.priority : 0,
      status,
    });
    return true;
  }

  function publishAccountInventories() {
    let devices = new Map();
    let homes = new Map();
    let suppliers = [];
    let complete = true;
    // Config order breaks equal source priorities, independently of which
    // account's network reply arrived first or was most recently checked.
    for (let account of accounts()) {
      if (account.exclude === true) {
        continue;
      }
      let inventory = discoveryInventories.get(fingerprint(account));
      complete = complete === true && inventory?.status === 'success';
      if (inventory === undefined) {
        continue;
      }
      suppliers.push(account);
      for (let device of inventory.devices) {
        let serial = device.serialNumber;
        if (devices.has(serial) === false || inventory.priority > devices.get(serial).priority) {
          devices.set(serial, { device, priority: inventory.priority });
        }
      }
      for (let home of inventory.homes) {
        let key = overrideKey(home.name);
        if (homes.has(key) === false) {
          homes.set(key, home);
        }
      }
    }
    let result = {
      devices: [...devices.values()].map((entry) => entry.device),
      homes: [...homes.values()],
      status: suppliers.length === 0 ? 'failed' : complete === true ? 'success' : 'partial',
    };
    if (suppliers.length === 0) {
      return result;
    }
    discoveredDevices = new Map(result.devices.map((device) => [device.serialNumber, device]));
    // Sort each gallery once per discovery without changing saved overrides or identities.
    let collator = new Intl.Collator(undefined, {
      sensitivity: 'base',
      numeric: true,
    });
    discoveredHomes = new Map([...homes].sort(([, left], [, right]) => collator.compare(left.name, right.name)));
    discoveredDevices = new Map(
      [...discoveredDevices].sort(([, left], [, right]) => {
        if ((left.homeName === undefined) !== (right.homeName === undefined)) {
          return left.homeName === undefined ? 1 : -1;
        }
        return (
          collator.compare(left.homeName ?? '', right.homeName ?? '') ||
          collator.compare(left.name, right.name) ||
          collator.compare(left.serialNumber, right.serialNumber)
        );
      }),
    );
    discoveryAccounts = [...new Set(suppliers.map(fingerprint))];
    discoveryAvailable = true;
    inventoryVersion += 1;
    return result;
  }

  // A discovery run scopes both worker admission and result publication. Its
  // snapshot also detects changes to accounts that have not supplied inventory yet.
  let currentRun = (run) => closed === false && run.id === discoveryRequest && run.accounts === accountSnapshot;

  async function verify(accountIndex, candidate, run) {
    if (closed === true || (run === undefined && (connectionChecks > 0 || discovering === true))) {
      return;
    }
    let account = candidate ?? accounts()[accountIndex];
    if ([ACCOUNT_TYPE.GOOGLE, ACCOUNT_TYPE.NEST, ACCOUNT_TYPE.GOOGLE_HOME].includes(account?.type) === false) {
      return;
    }
    let expected = fingerprint(account);
    let source = fingerprint(accounts()[accountIndex]);
    let configured = candidate === undefined || expected === source;
    let generation = discoveryRequest;
    let excluded = accounts()[accountIndex]?.exclude === true;
    let extendInventory = run === undefined && configured === true && excluded === false;
    let progress = { fingerprint: expected, state: 'pending', excluded };
    let current = () =>
      closed === false &&
      fingerprint(accounts()[accountIndex]) === source &&
      (accounts()[accountIndex]?.exclude === true) === excluded &&
      (configured === false || connectionStates.get(accountIndex) === progress) &&
      (run === undefined || currentRun(run) === true);
    let state = undefined;
    connectionChecks += 1;
    if (configured === true) {
      connectionStates.set(accountIndex, progress);
    }
    notify();
    try {
      let result = await request({
        type: account.type,
        ...(run !== undefined || extendInventory === true
          ? {
              discover: true,
              name: accounts()[accountIndex]?.name ?? account.name,
              deviceOverrides: deviceOverrides(),
            }
          : {}),
        ...(account.type === ACCOUNT_TYPE.GOOGLE_HOME
          ? {
              refreshToken: account.refreshToken,
              deviceId: account.deviceId,
              useHomeGraph: account.useHomeGraph === true,
            }
          : account.type === ACCOUNT_TYPE.GOOGLE
            ? { issueToken: account.issueToken, cookie: account.cookie }
            : { access_token: account.access_token }),
        fieldTest: account.fieldTest === true,
      });
      // Check ownership once, before either a badge or inventory can accept the
      // reply. An obsolete check cannot erase its replacement in finally.
      if (current() !== true) {
        return;
      }
      if (run !== undefined || (extendInventory === true && generation === discoveryRequest && result.status === 'success')) {
        let available = acceptAccountInventory(accounts()[accountIndex], result);
        if (run !== undefined) {
          run.complete = run.complete === true && available === true && result.discoveryStatus === 'success';
          run.timedOut ||= result.discoveryStatus === 'timeout';
          run.received ||= available;
        }
        if (available === true) {
          let merged = publishAccountInventories();
          outcome = merged.status === 'partial' ? 'partial' : undefined;
        } else if (run === undefined) {
          outcome = 'unavailable';
        }
      }
      state = result.status === 'success' ? 'success' : result.status === 'timeout' ? 'timeout' : 'failed';
    } catch {
      if (current() === true) {
        state = 'failed';
      }
    } finally {
      if (configured === true && connectionStates.get(accountIndex) === progress) {
        if (current() === true && state !== undefined) {
          connectionStates.set(accountIndex, { fingerprint: expected, state });
        } else {
          connectionStates.delete(accountIndex);
        }
      }
      connectionChecks -= 1;
      notify();
    }
    return state;
  }

  async function discover(automatic = false, addedIndex) {
    if (closed === true || discovering === true || connectionChecks > 0) {
      return;
    }
    let pending = [...accounts().entries()].filter(
      ([index, account]) => account.exclude !== true && (addedIndex === undefined || index === addedIndex),
    );
    if (pending.length === 0) {
      if (automatic === false) {
        outcome = 'no-accounts';
        notify();
      }
      return;
    }
    let run = {
      id: ++discoveryRequest,
      accounts: accountSnapshot,
      complete: true,
      received: false,
      timedOut: false,
    };
    discovering = true;
    if (addedIndex === undefined) {
      discoveryAvailable = false;
    }
    outcome = undefined;
    notify();
    let next = 0;
    try {
      // Three workers share this run. Fast accounts publish immediately without
      // allowing edits, closure or late results to transfer request ownership.
      await Promise.all(
        Array.from({ length: Math.min(3, pending.length) }, async () => {
          while (next < pending.length && currentRun(run) === true) {
            let [index] = pending[next++];
            let state = await verify(index, undefined, run);
            run.complete = run.complete === true && state === 'success';
            run.timedOut ||= state === 'timeout';
          }
        }),
      );
      outcome =
        currentRun(run) === false
          ? 'changed'
          : run.received === true
            ? run.complete === false
              ? 'partial'
              : discoveredDevices.size === 0 && discoveredHomes.size === 0
                ? 'empty'
                : undefined
            : run.timedOut === true
              ? 'timeout'
              : 'failed';
    } catch {
      outcome = 'failed';
    } finally {
      discovering = false;
      notify();
    }
  }

  return {
    get snapshot() {
      return snapshot();
    },
    verify,
    discover,
    reconcile,
    // The wizard owns its form and staging rollback. Retain only the successful
    // credential identity until it confirms that Homebridge accepted the draft.
    async checkSetup(payload) {
      let check = { fingerprint: fingerprint(payload), state: 'pending' };
      setupVerification = check;
      let result = await request(payload);
      if (closed === false && setupVerification === check) {
        check.state = result.status;
      }
      return result;
    },
    acceptSetup(addedIndex) {
      let checked = setupVerification;
      setupVerification = undefined;
      let index = addedIndex ?? accounts().findIndex((account) => fingerprint(account) === checked?.fingerprint);
      if (closed === false && checked?.state === 'success' && fingerprint(accounts()[index]) === checked.fingerprint) {
        connectionStates.set(index, { fingerprint: checked.fingerprint, state: 'success' });
        // Return to settings immediately while the newly staged account loads its tiles.
        if (addedIndex !== undefined && accounts()[index].exclude !== true) {
          void discover(true, addedIndex);
          return;
        }
      }
      notify();
    },
    discardSetup() {
      setupVerification = undefined;
    },
    close() {
      closed = true;
      discoveryRequest += 1;
      connectionStates.clear();
      discoveryInventories.clear();
      setupVerification = undefined;
      discovering = false;
      // Publish cleanup once at close; subsequent request settlements stay silent.
      onChange(snapshot());
    },
  };
}
