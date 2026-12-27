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
// Code version 2026.12.23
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
  let deviceTypes = new Set(Object.values(DEVICE_TYPE));
  let collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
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
          let state = checked?.authorised === true ? 'success' : checked?.state;
          return [index, checked?.fingerprint === fingerprint(account) ? state : undefined];
        }),
      ),
      outcome,
      inventoryVersion,
    };
  }

  // Every publisher uses the same snapshot. Rendering cannot settle requests or
  // change the source precedence used by another account's inventory.
  let notify = (change) => {
    if (closed === false) {
      onChange(snapshot(), change);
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
        notify({ rowIndex: editedIndex });
      }
      return;
    }
    accountSnapshot = current;
    let hadPreview = false;
    // Removing an account shifts indexes. Credential edits retire only that
    // account's result; toggling Enabled retires its pending operation.
    let removed = accounts().length < accountCount;
    accountCount = accounts().length;
    for (let [index, checked] of connectionStates) {
      let account = accounts()[index];
      if (checked.preview !== undefined) {
        checked.preview = undefined;
        hadPreview = true;
      }
      if (
        removed === true ||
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
    } else if (hadPreview === true) {
      publishAccountInventories();
    }
    notify({ rowIndex: editedIndex });
  }

  // Every preview and partial reply starts from the last settled inventory.
  // A withdrawn preview must never become part of the saved account cache.
  function readInventory(key, result) {
    let status = result?.discoveryStatus ?? result?.status;
    if (Array.isArray(result?.devices) !== true || ['success', 'partial'].includes(status) === false) {
      return;
    }
    let previous = status === 'partial' ? discoveryInventories.get(key) : undefined;
    let devices = new Map();
    let homes = new Map();
    let streamed = result.streamed === true && result.status === 'success' && result.devices.length > 0;
    for (let device of result.devices) {
      let serialNumber = overrideKey(device?.serialNumber);
      if (
        serialNumber === undefined ||
        serialNumber === '' ||
        typeof device.name !== 'string' ||
        device.name.trim() === '' ||
        deviceTypes.has(device.type) === false
      ) {
        streamed = false;
        continue;
      }
      let identity = { serialNumber, name: device.name, type: device.type };
      for (let field of ['model', 'softwareVersion', 'homeName']) {
        if (typeof device[field] === 'string' && device[field].trim() !== '') {
          identity[field] = device[field].trim();
        }
      }
      if (device.capabilities?.constructor === Object) {
        identity.capabilities = Object.fromEntries(Object.entries(device.capabilities).filter(([, value]) => typeof value === 'boolean'));
      }
      devices.set(serialNumber, identity);
    }
    for (let home of Array.isArray(result.homes) === true ? result.homes : []) {
      if (typeof home?.name === 'string' && home.name.trim() !== '') {
        homes.set(overrideKey(home.name), { name: home.name.trim() });
      }
    }
    // Partial replies cannot remove settled entries. Remember whether the
    // current stream actually reported everything we are about to display.
    let retained = false;
    if (previous !== undefined) {
      for (let [current, settled] of [
        [devices, previous.devices],
        [homes, previous.homes],
      ]) {
        for (let [id, identity] of settled) {
          if (current.has(id) === false) {
            current.set(id, identity);
            retained = true;
          }
        }
      }
    }
    return {
      devices,
      homes,
      retained,
      priority: Number.isFinite(result.priority) === true ? result.priority : 0,
      streamed,
      status,
    };
  }

  // Decide whether to warn without promoting a stream to a complete snapshot.
  function inventoryConsistent() {
    let snapshots = [];
    let streams = [];
    for (let account of accounts()) {
      if (account.exclude === true) {
        continue;
      }
      let inventory = discoveryInventories.get(fingerprint(account));
      if (inventory?.status === 'success') {
        snapshots.push(inventory);
      } else if (inventory?.streamed === true && (account.type !== ACCOUNT_TYPE.GOOGLE_HOME || account.useHomeGraph !== true)) {
        streams.push(inventory);
      } else {
        return false;
      }
    }
    // Protobuf Observe normally settles after a quiet interval. With no
    // snapshot source, warn if a refresh omitted a previously seen identity.
    if (snapshots.length === 0) {
      return streams.every((stream) => stream.retained === false);
    }
    // In mixed discovery one snapshot must cover the stream and its home links.
    return streams.every((stream) =>
      snapshots.some((snapshot) => {
        for (let name of stream.homes.keys()) {
          if (snapshot.homes.has(name) === false) {
            return false;
          }
        }
        for (let [serial, device] of stream.devices) {
          let match = snapshot.devices.get(serial);
          if (
            match?.type !== device.type ||
            (device.homeName !== undefined && overrideKey(device.homeName) !== overrideKey(match.homeName))
          ) {
            return false;
          }
        }
        return true;
      }),
    );
  }

  function publishAccountInventories() {
    let devices = new Map();
    let homes = new Map();
    let suppliers = new Set();
    // Config order breaks equal priorities regardless of network reply order.
    for (let [index, account] of accounts().entries()) {
      if (account.exclude === true) {
        continue;
      }
      let key = fingerprint(account);
      let inventory = connectionStates.get(index)?.preview ?? discoveryInventories.get(key);
      if (inventory === undefined) {
        continue;
      }
      suppliers.add(key);
      for (let [serial, device] of inventory.devices) {
        let previous = devices.get(serial);
        if (previous === undefined || inventory.priority > previous.priority) {
          devices.set(serial, { device, priority: inventory.priority });
        }
        if (previous?.device.type === device.type && (previous.device.capabilities !== undefined || device.capabilities !== undefined)) {
          let capabilities = { ...previous.device.capabilities };
          for (let [key, value] of Object.entries(device.capabilities ?? {})) {
            capabilities[key] = capabilities[key] === true || value;
          }
          let selected = devices.get(serial);
          selected.device = { ...selected.device, capabilities };
        }
      }
      for (let [name, home] of inventory.homes) {
        if (homes.has(name) === false) {
          homes.set(name, home);
        }
      }
    }
    discoveredHomes = new Map([...homes].sort(([, left], [, right]) => collator.compare(left.name, right.name)));
    discoveredDevices = new Map(
      [...devices.values()]
        .sort(({ device: left }, { device: right }) => {
          if ((left.homeName === undefined) !== (right.homeName === undefined)) {
            return left.homeName === undefined ? 1 : -1;
          }
          return (
            collator.compare(left.homeName ?? '', right.homeName ?? '') ||
            collator.compare(left.name, right.name) ||
            collator.compare(left.serialNumber, right.serialNumber)
          );
        })
        .map(({ device }) => [device.serialNumber, device]),
    );
    discoveryAvailable = suppliers.size > 0;
    discoveryAccounts = discoveryAvailable === true ? [...suppliers] : undefined;
    if (discoveryAvailable === true) {
      inventoryVersion += 1;
    }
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
      // Send only the selected provider's credentials. Drafts and disabled
      // accounts can verify sign-in without starting device discovery.
      let payload = { type: account.type, fieldTest: account.fieldTest === true };
      if (account.type === ACCOUNT_TYPE.GOOGLE_HOME) {
        payload.refreshToken = account.refreshToken;
        payload.deviceId = account.deviceId;
        payload.useHomeGraph = account.useHomeGraph === true;
      } else if (account.type === ACCOUNT_TYPE.GOOGLE) {
        payload.issueToken = account.issueToken;
        payload.cookie = account.cookie;
      } else {
        payload.access_token = account.access_token;
      }
      let discovery = run !== undefined || extendInventory === true;
      if (discovery === true) {
        payload.name = accounts()[accountIndex]?.name ?? account.name;
        payload.deviceOverrides = deviceOverrides();
      }
      let onProgress = ({ stage, homes, devices, priority }) => {
        if (current() !== true) {
          return;
        }
        if (stage === 'authorised' && progress.authorised !== true) {
          progress.authorised = true;
          notify({ rowIndex: accountIndex });
        } else if (stage === 'inventory') {
          let preview = readInventory(expected, { homes, devices, priority, status: 'partial' });
          if (preview !== undefined) {
            progress.preview = preview;
            publishAccountInventories();
            notify({ inventoryOnly: true });
          }
        }
      };
      let result = discovery === true ? await request('/accounts/discover', payload, onProgress) : await request('/accounts/test', payload);
      // A check may have been retired since its last progress event.
      if (current() !== true) {
        return;
      }
      if (run !== undefined || (extendInventory === true && generation === discoveryRequest && result.status === 'success')) {
        let inventory = readInventory(expected, result);
        if (inventory !== undefined) {
          discoveryInventories.set(expected, inventory);
          progress.preview = undefined;
          publishAccountInventories();
        } else {
          // A failed refresh cannot confirm completeness or prove removal.
          let previous = discoveryInventories.get(expected);
          if (previous !== undefined) {
            previous.status = 'partial';
            previous.streamed = false;
          }
        }
        if (run !== undefined) {
          run.complete = run.complete === true && inventory !== undefined;
          run.timedOut ||= result.discoveryStatus === 'timeout';
          run.received ||= inventory !== undefined;
        } else {
          outcome = inventory === undefined ? 'unavailable' : inventoryConsistent() === true ? undefined : 'partial';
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
      // Restore the settled view on failure, cancellation or an invalid reply.
      if (progress.preview !== undefined && closed === false) {
        publishAccountInventories();
      }
      connectionChecks -= 1;
      // The final check is published with the discovery outcome. A queued
      // account also publishes immediately when its check starts.
      if (run === undefined || connectionChecks > 0) {
        notify();
      }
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
      if (currentRun(run) === false) {
        outcome = 'changed';
      } else if (run.received === false) {
        outcome = run.timedOut === true ? 'timeout' : 'failed';
      } else if (run.complete === false || inventoryConsistent() === false) {
        outcome = 'partial';
      } else if (discoveredDevices.size === 0 && discoveredHomes.size === 0) {
        outcome = 'empty';
      } else {
        outcome = undefined;
      }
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
      let result = await request('/accounts/test', payload);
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
