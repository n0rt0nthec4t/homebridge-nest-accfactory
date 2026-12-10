// Nest Accfactory settings UI
// Part of homebridge-nest-accfactory
//
// startSettings() owns the configuration draft, editors and rendering. Its account
// session owns verification, discovery and acceptance of asynchronous replies;
// the connection wizard stages through the same draft.
//
// Edits preserve unknown fields/defaults and stage writes in order. Homebridge owns
// persistence, window chrome and dismissal through its native settings dialog.
// The branded title is scoped to this iframe's dialog; native controls stay with Homebridge.
//
// Code version 2026.12.10
// Mark Hulskamp

// Define our modules
import {
  ACCOUNT_TYPE,
  DEVICE_TYPE,
  FAN_DURATION_TIMES,
  HOTWATER_BOOST_TIMES,
  HOTWATER_MIN_TEMPERATURE,
  HOTWATER_MAX_TEMPERATURE,
} from './constants.js';
import { startSetup, setConnectionButtonState } from './main.js';
import { accountCredentials } from './credentials.js';
import { parseDurationToSeconds } from './duration.js';

// Homebridge exposes no header-content API. Limit this optional integration to
// the modal containing our iframe; inaccessible or changed hosts keep the inline banner.
function brandDialogHeader(document, appearance) {
  let restore = () => {};
  try {
    const source = document.getElementById('project-header');
    const logo = source?.querySelector('.project-logo');
    const heading = source?.querySelector('h1');
    const website = source?.querySelector('.project-website');
    const frame = document.defaultView?.frameElement;
    const modal = frame?.closest('.modal-content');
    const header = modal?.querySelector('.modal-header');
    const title = header?.querySelector('.modal-title');
    if (
      logo === null ||
      heading === null ||
      website === null ||
      title === null ||
      logo === undefined ||
      heading === undefined ||
      website === undefined ||
      title === undefined
    ) {
      return restore;
    }
    const host = title.ownerDocument;
    const original = [...title.childNodes];
    const brand = host.createElement('span');
    brand.className = 'nest-dialog-brand';
    brand.setAttribute('data-appearance', appearance);
    const image = host.createElement('img');
    image.src = new URL(logo.src, document.baseURI).href;
    image.alt = '';
    image.width = 48;
    image.height = 48;
    const text = host.createElement('span');
    text.className = 'nest-dialog-brand-text';
    const name = host.createElement('span');
    name.className = 'nest-dialog-brand-name';
    name.textContent = heading.textContent;
    const tagline = host.createElement('a');
    tagline.className = 'nest-dialog-brand-tagline';
    tagline.textContent = website.textContent;
    tagline.href = website.href;
    tagline.target = '_blank';
    tagline.rel = 'noopener noreferrer';
    tagline.setAttribute('aria-label', website.getAttribute('aria-label') ?? website.textContent);
    text.append(name, tagline);
    brand.append(image, text);
    const stylesheet = host.createElement('link');
    stylesheet.rel = 'stylesheet';
    stylesheet.href = new URL('./header.css', import.meta.url).href;
    const wasHidden = source.hidden;
    let active = true;
    restore = () => {
      if (active !== true) {
        return;
      }
      active = false;
      if (title.contains(brand) === true) {
        title.replaceChildren(...original);
      }
      title.classList.remove('nest-dialog-title');
      stylesheet.remove();
      source.hidden = wasHidden;
    };
    // Keep the same title element/ID for the host's accessible dialog label.
    // Neither the header's close button nor its divider/footer is replaced.
    stylesheet.addEventListener('error', restore, { once: true });
    host.head.append(stylesheet);
    title.classList.add('nest-dialog-title');
    title.replaceChildren(brand);
    source.hidden = true;
    return restore;
  } catch {
    // Same-origin access and the host's markup are optional, not setup requirements.
    restore();
    return () => {};
  }
}

// Identify the credentials checked. Cache keys are private comparisons only, never
// displayed or logged; changing credentials immediately invalidates old results.
const fingerprint = (account) =>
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
function createAccountSession({ request, accounts, deviceOverrides, onChange }) {
  const connectionStates = new Map();
  const discoveryInventories = new Map();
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
  let accountSnapshot = JSON.stringify(accounts());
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
          const checked = connectionStates.get(index);
          return [index, checked?.fingerprint === fingerprint(account) ? checked.state : undefined];
        }),
      ),
      outcome,
      inventoryVersion,
    };
  }

  // Every publisher uses the same snapshot. Rendering cannot settle requests or
  // change the source precedence used by another account's inventory.
  const notify = () => {
    if (closed === false) {
      onChange(snapshot());
    }
  };

  function discoveryIsCurrent() {
    if (discoveryAccounts === undefined) {
      return false;
    }
    // Additions do not retire another account's inventory. Suppliers must retain
    // their credentials, enabled state and relative configuration order.
    const expected = new Set(discoveryAccounts);
    const current = [
      ...new Set(
        accounts()
          .filter((account) => account.exclude !== true)
          .map(fingerprint)
          .filter((key) => expected.has(key)),
      ),
    ];
    return current.length === discoveryAccounts.length && current.every((key, index) => key === discoveryAccounts[index]);
  }

  function reconcile() {
    if (closed === true) {
      return;
    }
    const current = JSON.stringify(accounts());
    if (current === accountSnapshot) {
      return;
    }
    accountSnapshot = current;
    // Removing an account shifts indexes. Credential edits retire only that
    // account's result; toggling Enabled retires its pending operation.
    if (accounts().length < accountCount) {
      connectionStates.clear();
    }
    accountCount = accounts().length;
    for (const [index, checked] of connectionStates) {
      const account = accounts()[index];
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
    notify();
  }

  // Cache inventory by the saved credential identity. A successful account
  // check replaces only that account's inventory, leaving other accounts intact.
  function acceptAccountInventory(account, result) {
    const status = result?.discoveryStatus ?? result?.status;
    const key = fingerprint(account);
    const previous = discoveryInventories.get(key);
    if (Array.isArray(result?.devices) !== true || ['success', 'partial'].includes(status) === false) {
      // A failed refresh also cannot prove removal or confirm completeness.
      if (previous !== undefined) {
        previous.status = 'partial';
      }
      return false;
    }
    const devices = result.devices
      .filter(
        (device) =>
          typeof device?.serialNumber === 'string' &&
          device.serialNumber.trim() !== '' &&
          typeof device.name === 'string' &&
          device.name.trim() !== '' &&
          Object.values(DEVICE_TYPE).includes(device.type) === true,
      )
      .map((device) => ({
        serialNumber: device.serialNumber.trim().toUpperCase(),
        name: device.name,
        type: device.type,
        ...(typeof device.model === 'string' && device.model.trim() !== '' ? { model: device.model.trim() } : {}),
        ...(typeof device.softwareVersion === 'string' && device.softwareVersion.trim() !== ''
          ? { softwareVersion: device.softwareVersion.trim() }
          : {}),
        ...(typeof device.homeName === 'string' && device.homeName.trim() !== '' ? { homeName: device.homeName.trim() } : {}),
      }));
    const homes = (Array.isArray(result.homes) === true ? result.homes : [])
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
          ? [...new Map([...previous.homes, ...homes].map((home) => [home.name.toUpperCase(), home])).values()]
          : homes,
      priority: Number.isFinite(result.priority) === true ? result.priority : 0,
      status,
    });
    return true;
  }

  function publishAccountInventories() {
    const devices = new Map();
    const homes = new Map();
    const suppliers = [];
    let complete = true;
    // Config order breaks equal source priorities, independently of which
    // account's network reply arrived first or was most recently checked.
    for (const account of accounts()) {
      if (account.exclude === true) {
        continue;
      }
      const inventory = discoveryInventories.get(fingerprint(account));
      complete = complete === true && inventory?.status === 'success';
      if (inventory === undefined) {
        continue;
      }
      suppliers.push(account);
      for (const device of inventory.devices) {
        const serial = device.serialNumber;
        if (devices.has(serial) === false || inventory.priority > devices.get(serial).priority) {
          devices.set(serial, { device, priority: inventory.priority });
        }
      }
      for (const home of inventory.homes) {
        if (homes.has(home.name.toUpperCase()) === false) {
          homes.set(home.name.toUpperCase(), home);
        }
      }
    }
    const result = {
      devices: [...devices.values()].map((entry) => entry.device),
      homes: [...homes.values()],
      status: suppliers.length === 0 ? 'failed' : complete === true ? 'success' : 'partial',
    };
    if (suppliers.length === 0) {
      return result;
    }
    discoveredDevices = new Map(result.devices.map((device) => [device.serialNumber, device]));
    discoveredHomes = new Map(result.homes.map((home) => [home.name.toUpperCase(), home]));
    // Sort the deduplicated inventory once per discovery. Gallery rows and
    // pickers share this order without changing saved overrides or identities.
    const collator = new Intl.Collator(undefined, {
      sensitivity: 'base',
      numeric: true,
    });
    discoveredHomes = new Map([...discoveredHomes].sort(([, left], [, right]) => collator.compare(left.name, right.name)));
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
  const currentRun = (run) => closed === false && run.id === discoveryRequest && run.accounts === JSON.stringify(accounts());

  async function verify(accountIndex, candidate, run) {
    if (closed === true || (run === undefined && (connectionChecks > 0 || discovering === true))) {
      return;
    }
    const account = candidate ?? accounts()[accountIndex];
    if ([ACCOUNT_TYPE.GOOGLE, ACCOUNT_TYPE.NEST, ACCOUNT_TYPE.GOOGLE_HOME].includes(account?.type) === false) {
      return;
    }
    const expected = fingerprint(account);
    const source = fingerprint(accounts()[accountIndex]);
    const configured = candidate === undefined || expected === source;
    const generation = discoveryRequest;
    const excluded = accounts()[accountIndex]?.exclude === true;
    const extendInventory = run === undefined && configured === true && excluded === false;
    const progress = { fingerprint: expected, state: 'pending', excluded };
    const current = () =>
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
      const result = await request({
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
        const available = acceptAccountInventory(accounts()[accountIndex], result);
        if (run !== undefined) {
          run.complete = run.complete === true && available === true && result.discoveryStatus === 'success';
          run.timedOut ||= result.discoveryStatus === 'timeout';
          run.received ||= available;
        }
        if (available === true) {
          const merged = publishAccountInventories();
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

  async function discover(automatic = false) {
    if (closed === true || discovering === true || connectionChecks > 0) {
      return;
    }
    const pending = [...accounts().entries()].filter(([, account]) => account.exclude !== true);
    if (pending.length === 0) {
      if (automatic === false) {
        outcome = 'no-accounts';
        notify();
      }
      return;
    }
    const run = {
      id: ++discoveryRequest,
      accounts: JSON.stringify(accounts()),
      complete: true,
      received: false,
      timedOut: false,
    };
    discovering = true;
    discoveryAvailable = false;
    outcome = undefined;
    notify();
    let next = 0;
    try {
      // Three workers share this run. Fast accounts publish immediately without
      // allowing edits, closure or late results to transfer request ownership.
      await Promise.all(
        Array.from({ length: Math.min(3, pending.length) }, async () => {
          while (next < pending.length && currentRun(run) === true) {
            const [index] = pending[next++];
            const state = await verify(index, undefined, run);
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
      const check = { fingerprint: fingerprint(payload), state: 'pending' };
      setupVerification = check;
      const result = await request(payload);
      if (closed === false && setupVerification === check) {
        check.state = result.status;
      }
      return result;
    },
    acceptSetup() {
      const checked = setupVerification;
      const index = accounts().findIndex((account) => fingerprint(account) === checked?.fingerprint);
      if (closed === false && checked?.state === 'success' && index >= 0) {
        connectionStates.set(index, { fingerprint: checked.fingerprint, state: 'success' });
      }
      setupVerification = undefined;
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

export async function startSettings(homebridge, document) {
  // Keep the host's Save unavailable until the draft and validation are ready.
  homebridge.disableSaveButton?.();
  // Homebridge injects these body classes before ready. They describe the
  // visible host theme, including an explicit choice that differs from macOS.
  const classes = document.body?.classList;
  const hostAppearance =
    classes?.contains('dark-mode') === true
      ? 'dark'
      : [...(classes ?? [])].some((name) => name.startsWith('config-ui-x-')) === true
          ? 'light'
          : undefined;
  const systemAppearance = document.defaultView?.matchMedia?.('(prefers-color-scheme: dark)')?.matches === true ? 'dark' : 'light';
  const appearance =
    hostAppearance ??
    (await Promise.resolve()
      .then(() => homebridge.userCurrentLightingMode?.())
      .catch(() => systemAppearance));
  const lightingMode = ['light', 'dark'].includes(appearance) === true ? appearance : systemAppearance;
  document.documentElement?.setAttribute('data-appearance', lightingMode);
  // Define DOM helpers. Labels use textContent so account/configuration text is
  // never interpreted as HTML inside the settings iframe.
  const get = (id) => document.getElementById(id);
  const discoveryAction = get('discover-devices');

  const node = (tag, className, text) => {
    const item = document.createElement(tag);

    if (className !== undefined) {
      item.className = className;
    }

    if (text !== undefined) {
      item.textContent = text;
    }

    return item;
  };

  // Load the schema and complete configuration before binding controls. Clone
  // the configuration so local edits cannot mutate a host-owned object directly.
  let [configs, schema] = await Promise.all([homebridge.getPluginConfig(), homebridge.getPluginConfigSchema()]);

  configs = structuredClone(configs);

  let index = configs.findIndex((entry) => entry.platform === 'NestAccfactory');

  if (index < 0) {
    index = configs.length;
    configs.push({ platform: 'NestAccfactory', name: 'NestAccfactory' });
  }

  const block = () => configs[index];

  const accounts = () => block().accounts ?? [];

  // Compare only this plugin's draft. Missing and false account exclusion both mean enabled.
  const settingsSnapshot = () =>
    JSON.stringify({ ...block(), accounts: accounts().map(({ exclude, ...account }) => ({ ...account, exclude: exclude === true })) });
  const savedSnapshot = settingsSnapshot();
  // Numeric input can be invalid without having a configuration value. Keep it
  // by editor identity across redraws, independently of the host's valid draft.
  const invalidFields = new Map();
  let pendingWrites = 0;
  // Native Save must never bypass unfinished forms or an unstaged edit. Keep
  // invalid text in its control and explain the blocker inside this iframe.
  const updateSaveState = () => {
    const invalid = [...get('settings-form').querySelectorAll('input,select')].find((input) => input.validity?.valid === false);
    let problem = '';
    if (get('settings-form').hidden === true) {
      problem = 'Add the account or cancel setup to enable Save.';
    } else if (
      accounts().some((account) => {
        if ([ACCOUNT_TYPE.GOOGLE, ACCOUNT_TYPE.NEST, ACCOUNT_TYPE.GOOGLE_HOME].includes(account.type) !== true) {
          return false;
        }
        try {
          if (typeof account.name !== 'string' || account.name.trim() === '') {
            return true;
          }
          accountCredentials(account.type, account);
          return false;
        } catch {
          return true;
        }
      })
    ) {
      problem = 'Complete the account name and valid sign-in fields before saving.';
    } else if ((block().homes ?? []).some((home) => typeof home.name !== 'string' || home.name.trim() === '')) {
      problem = 'Complete the home names before saving.';
    } else if ((block().devices ?? []).some((device) => typeof device.serialNumber !== 'string' || device.serialNumber.trim() === '')) {
      problem = 'Complete the device serial numbers before saving.';
    } else if (invalid !== undefined || invalidFields.size > 0) {
      problem = 'Correct invalid settings before saving.';
    } else if (writeFailed === true) {
      problem = 'Unable to stage settings. Retry your changes before saving.';
    }
    get('save-status').textContent = problem;
    get('discard-invalid-settings').hidden = invalidFields.size === 0;
    get('retry-settings').hidden = writeFailed !== true;
    get('retry-settings').disabled = pendingWrites > 0;
    if (settingsClosed === false && pendingWrites === 0 && problem === '' && settingsSnapshot() !== savedSnapshot) {
      homebridge.enableSaveButton?.();
    } else {
      homebridge.disableSaveButton?.();
    }
  };

  // Connection status belongs to this settings session, never the saved configuration.
  let writes = Promise.resolve(true);
  let queuedDraft = undefined;
  let draftSnapshot = JSON.stringify(configs);
  let writeFailed = false;
  let fieldNumber = 0;
  let settingsClosed = false;
  let ffmpegResult = undefined;
  let ffmpegChecking = false;
  let ffmpegRequest = 0;
  let ffmpegControls = undefined;
  const accountSession = createAccountSession({
    request: (payload) => homebridge.request('/accounts/test', payload),
    accounts,
    deviceOverrides: () => block().devices ?? [],
    onChange: renderAccountSession,
  });
  let accountState = accountSession.snapshot;
  const connectionClasses = {
    success: 'account-status account-verified text-success',
    failed: 'account-status account-error text-danger',
    timeout: 'account-status account-warning',
    pending: 'account-status account-pending',
  };
  let selectedHome = undefined;
  let manualHomeDraft = undefined;
  let homeInventory = undefined;
  const homeTiles = new Map();
  let selectedDevice = undefined;
  let selectedOverride = undefined;
  let manualDeviceDraft = undefined;
  let unmatchedInventory = [];
  let unmatchedDiscovery = undefined;
  const unmatchedTiles = new Map();
  let galleryInventory = undefined;
  const galleryTiles = new Map();
  // Keep all three breakpoints aligned with the card grid in style.css.
  const deviceLayout = document.defaultView?.matchMedia?.('(max-width: 700px)');
  const wideLayout = document.defaultView?.matchMedia?.('(min-width: 900px)');
  wideLayout?.addEventListener('change', positionEditors);
  const singleColumnLayout = document.defaultView?.matchMedia?.('(max-width: 420px)');
  singleColumnLayout?.addEventListener('change', positionEditors);
  deviceLayout?.addEventListener('change', positionEditors);
  const restoreHeader = brandDialogHeader(document, lightingMode);
  document.defaultView?.addEventListener?.(
    'pagehide',
    () => {
      settingsClosed = true;
      accountSession.close();
      restoreHeader();
      homebridge.disableSaveButton?.();
      wideLayout?.removeEventListener('change', positionEditors);
      deviceLayout?.removeEventListener('change', positionEditors);
      singleColumnLayout?.removeEventListener('change', positionEditors);
    },
    { once: true },
  );
  const accountEditor = get('manual-account-editor');
  const accountEditorHost = accountEditor.parentElement ?? get('accounts-settings');
  let editingAccount = undefined;
  let selectedAccount = undefined;
  let accountInventory = [];
  const accountTiles = new Map();
  let closeAccountEditor = undefined;

  // Tabs only change presentation; they never stage configuration edits. Keep
  // native buttons and roving focus for keyboard and screen-reader navigation.
  const tabs = ['accounts', 'homes', 'devices', 'options'];
  let activeTab = 'accounts';
  const selectTab = (key, userNavigation = false) => {
    // Navigation closes the transient home/device selection, preserving every
    // staged override.
    if (
      userNavigation === true &&
      key !== activeTab &&
      (selectedHome !== undefined || selectedDevice !== undefined || selectedOverride !== undefined)
    ) {
      selectedHome = undefined;
      selectedDevice = undefined;
      selectedOverride = undefined;
      renderDevices();
    }
    activeTab = key;
    for (const tab of tabs) {
      const selected = tab === key;
      get('tab-' + tab).setAttribute('aria-selected', String(selected));
      get('tab-' + tab).tabIndex = selected === true ? 0 : -1;
      get(tab + '-settings').hidden = selected === false;
    }
    homebridge.fixScrollHeight?.();
  };
  for (const [index, key] of tabs.entries()) {
    const tab = get('tab-' + key);
    tab.addEventListener('click', () => selectTab(key, true));
    tab.addEventListener('keydown', (event) => {
      const next = {
        ArrowRight: (index + 1) % tabs.length,
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      }[event.key];
      if (next !== undefined) {
        event.preventDefault();
        selectTab(tabs[next], true);
        get('tab-' + tabs[next]).focus();
      }
    });
  }

  // Keep one active write and the latest waiting draft. Homebridge owns Save.
  const changed = () => {
    accountSession.reconcile();
    const snapshot = JSON.stringify(configs);
    if (snapshot !== draftSnapshot || writeFailed === true) {
      draftSnapshot = snapshot;
      queuedDraft = structuredClone(configs);
      if (pendingWrites === 0) {
        pendingWrites = 1;
        writes = Promise.resolve().then(async () => {
          while (queuedDraft !== undefined) {
            const next = queuedDraft;
            queuedDraft = undefined;
            try {
              await homebridge.updatePluginConfig(next);
              writeFailed = false;
            } catch {
              writeFailed = true;
            }
          }
          pendingWrites = 0;
          updateSaveState();
          return writeFailed !== true;
        });
      }
    }
    updateSaveState();
    return writes;
  };

  // Generated JSON descriptions distinguish virtual accessories and shared names.
  // Keep this formatting separate from the name reported by the device itself.
  const deviceDescription = (identity) =>
    identity.name +
    ' — ' +
    ({
      [DEVICE_TYPE.HOMEAWAY]: 'Home/Away',
      [DEVICE_TYPE.HEATLINK]: 'Heat Link',
      [DEVICE_TYPE.TEMPSENSOR]: 'Temperature sensor',
      [DEVICE_TYPE.FLOODLIGHT]: 'Floodlight camera',
    }[identity.type] ?? identity.type);

  // Define form controls. Buttons do not submit the surrounding Homebridge form.
  const button = (label, handler, primary = false) => {
    const item = node('button', primary === true ? 'btn btn-primary' : 'btn btn-secondary', label);

    item.type = 'button';

    item.addEventListener('click', handler);

    return item;
  };

  // All galleries use the same accessible tile and sibling removal control.
  // Callers retain selection, removal and identity rules; returned nodes stay
  // stable while status and configuration changes update their presentation.
  const tileCard = (grid, tile, artwork, remove, removeClass, removeLabel) => {
    const card = node('div', 'device-tile-card');
    const icon = node('img', 'device-art');
    icon.src = 'icons/' + artwork + '.png';
    icon.setAttribute('data-artwork', artwork);
    icon.alt = '';
    icon.width = 80;
    icon.height = 80;
    const name = node('span', 'device-tile-name');
    tile.append(icon, name);
    remove.className += ' icon-button ' + removeClass;
    remove.setAttribute('aria-label', removeLabel);
    remove.title = removeLabel;
    card.append(tile, remove);
    const index = grid.children.length;
    grid.append(card);
    return { tile, card, grid, index, icon, name, remove };
  };

  const option = (select, value, label) => {
    const item = node('option', undefined, label);

    item.value = value;
    select.append(item);

    return item;
  };

  // Header switches present the positive inclusion state while configuration
  // retains its existing exclude key. Merely displaying inheritance never writes it.
  const inclusionControl = (kind, name, excluded, inherited, update) => {
    const control = node('div', 'editor-inclusion' + (inherited === true ? ' inherited-setting' : ' overridden-setting'));
    control.setAttribute('data-option', 'exclude');
    const caption = node('label', 'editor-enabled');
    const input = node('input');
    const id = 'inclusion-' + ++fieldNumber;
    input.id = id;
    input.type = 'checkbox';
    input.checked = excluded !== true;
    input.setAttribute('role', 'switch');
    input.setAttribute('aria-label', 'Enable ' + kind + (typeof name === 'string' && name.trim() !== '' ? ' ' + name : ''));
    input.setAttribute(
      'aria-description',
      inherited === true ? 'Using default setting' : kind === 'home' ? 'Home override' : 'Device override',
    );
    control.title = inherited === true ? 'Using default setting' : kind === 'home' ? 'Home override' : 'Device override';
    caption.htmlFor = id;
    const status = node('span', undefined, input.checked === true ? 'Enabled' : 'Disabled');
    caption.append(input, status);
    control.append(caption);
    const help = node(
      'p',
      'editor-inclusion-help',
      schema.schema.properties[kind === 'home' ? 'homes' : 'devices'].items.properties.exclude.description,
    );
    help.id = id + '-help';
    input.setAttribute('aria-describedby', help.id);
    input.addEventListener('change', () => {
      status.textContent = input.checked === true ? 'Enabled' : 'Disabled';
      control.className = 'editor-inclusion overridden-setting';
      control.title = kind === 'home' ? 'Home override' : 'Device override';
      input.setAttribute('aria-description', kind === 'home' ? 'Home override' : 'Device override');
      update(input.checked !== true);
    });
    return { control, help };
  };

  // Shared rendering follows schema types, limits and defaults. Rendering a
  // default does not write it into the draft; changes store an explicit value.
  const field = (parent, key, label, definition, value, set) => {
    const fieldClasses =
      'field setting-row' + (definition.type === 'string' && Array.isArray(definition.enum) !== true ? ' setting-row-wide' : '');
    const wrapper = node('div', fieldClasses);
    wrapper.setAttribute('data-option', key);
    const id = 'setting-' + ++fieldNumber;
    const scope = parent.closest('.override-row')?.settingScope ?? 'options';
    const overrideLabel = scope.startsWith('home:') === true ? 'Home override' : 'Device override';
    const caption = node('label', 'setting-label', label);
    caption.htmlFor = id;
    let input = undefined;

    if (definition.type === 'boolean') {
      // Native checkbox state gives switches keyboard support without saving inherited defaults.
      input = node('input');
      input.type = 'checkbox';
      input.checked = typeof value === 'boolean' ? value : definition.default === true;
      input.setAttribute('role', 'switch');
    } else {
      if (Array.isArray(definition.enum) === true) {
        input = node('select');
        for (const [index, entry] of definition.enum.entries()) {
          option(
            input,
            entry,
            key === 'type'
              ? ({ [ACCOUNT_TYPE.GOOGLE]: 'Google', [ACCOUNT_TYPE.NEST]: 'Nest', [ACCOUNT_TYPE.GOOGLE_HOME]: 'Google Home' }[entry] ??
                  entry)
              : (definition.enumNames?.[index] ?? entry),
          );
        }
        input.value = value ?? definition.default ?? '';
      } else {
        // Use schema limits and keep pasted credentials as ordinary text. Merely
        // displaying a schema default does not add that default to the draft.
        input = node('input');
        input.type = ['number', 'integer'].includes(definition.type) === true ? 'number' : 'text';
        if (/token|cookie/i.test(key) === true) {
          input.spellcheck = false;
          input.autocapitalize = 'off';
        }
        input.value = value ?? definition.default ?? '';
        if (definition.minimum !== undefined) {
          input.min = definition.minimum;
        }

        if (definition.maximum !== undefined) {
          input.max = definition.maximum;
        }

        if (definition.type === 'integer') {
          input.step = '1';
        }

        if (definition.type === 'number') {
          input.step = definition.multipleOf ?? 'any';
        }

        if (definition.placeholder !== undefined) {
          input.placeholder = definition.placeholder;
        }

        input.autocomplete = 'off';
      }
    }

    input.id = id;
    const unfinished = invalidFields.get(scope)?.get(key);
    if (unfinished !== undefined) {
      input.value = unfinished.value;
      input.setCustomValidity(unfinished.message);
    }
    const details = node('div', 'setting-description');
    details.append(caption);
    if (typeof definition.description === 'string' && definition.description !== '') {
      const help = node('p', 'form-text', definition.description);
      help.id = id + '-description';
      input.setAttribute('aria-describedby', help.id);
      details.append(help);
    }
    wrapper.append(details, input);
    if (definition.inherited !== undefined) {
      // Inheritance changes presentation only; the control keeps its effective
      // value and remains editable. The description also exposes it without colour.
      wrapper.className = fieldClasses + (definition.inherited === true ? ' inherited-setting' : ' overridden-setting');
      wrapper.title = definition.inherited === true ? 'Using default setting' : overrideLabel;
      input.setAttribute('aria-description', definition.inherited === true ? 'Using default setting' : overrideLabel);
    }

    const updateField = () => {
      if (input.disabled === true) {
        return;
      }
      if (Array.isArray(definition.enum) === true && definition.enum.some((entry) => String(entry) === input.value) !== true) {
        return;
      }
      if (['number', 'integer'].includes(definition.type) === true) {
        input.setCustomValidity('');
        if (input.validity?.valid === false) {
          if (invalidFields.has(scope) === false) {
            invalidFields.set(scope, new Map());
          }
          invalidFields.get(scope).set(key, { value: input.value, message: input.validationMessage || 'Enter a valid number.' });
          updateSaveState();
          return;
        }
        invalidFields.get(scope)?.delete(key);
        if (invalidFields.get(scope)?.size === 0) {
          invalidFields.delete(scope);
        }
      }
      // Convert DOM strings and checkbox state back to configuration types.
      let next =
        definition.type === 'boolean'
          ? input.checked
          : input.value === ''
            ? undefined
            : ['number', 'integer'].includes(definition.type) === true
                ? Number(input.value)
                : input.value;

      set(next);
      if (definition.inherited !== undefined) {
        wrapper.className = fieldClasses + (next === undefined ? ' inherited-setting' : ' overridden-setting');
        wrapper.title = next === undefined ? 'Using default setting' : overrideLabel;
        input.setAttribute('aria-description', next === undefined ? 'Using default setting' : overrideLabel);
      }
    };
    input.addEventListener('change', updateField);
    // Text and number edits update the draft while typing, so Save need not wait for blur.
    if (definition.type !== 'boolean' && Array.isArray(definition.enum) !== true) {
      input.addEventListener('input', updateField);
    }

    parent.append(wrapper);
    if (key === 'ffmpegHWAccel') {
      applyHardwareAvailability(wrapper);
    }

    return input;
  };

  const setValue = (object, key, value) => {
    // Deleting an unset override preserves inheritance and existing runtime defaults.
    if (value === undefined) {
      delete object[key];
    } else {
      object[key] = value;
    }
  };

  const writeOption = (key, value) => {
    block().options ??= {};
    setValue(block().options, key, value);
    changed();
    if (['eveHistory', 'exclude', 'logMotionEvents', 'logThermostatEvents', 'logHotWaterEvents'].includes(key) === true) {
      renderDevices();
    }
    if (key === 'ffmpegPath') {
      // Editing the path invalidates the displayed result, including a probe
      // still running for the previous value. Saved hardware preferences stay intact.
      ffmpegRequest += 1;
      ffmpegResult = undefined;
      updateFFmpegStatus();
    }
  };

  // Define the option schema shared by global device settings and plugin options.
  const optionDefinitions = schema.schema.properties.options.properties;
  // Video and diagnostic labels are shared with device overrides; event logging has device-specific copy.
  const optionEntries = new Map(
    schema.layout.find((section) => section.title === 'Options').items.map((entry) => [entry.key.slice(8), entry]),
  );

  function applyHardwareAvailability(row) {
    const unavailable = ffmpegResult?.status === 'ready' && ffmpegResult.hardware === false;
    row.querySelector('input').disabled = unavailable;
    row.querySelector('.form-text').textContent = unavailable === true
      ? 'Hardware encoding is not available on this system'
      : optionEntries.get('ffmpegHWAccel').description;
  }

  function updateFFmpegStatus() {
    if (ffmpegControls !== undefined) {
      const { check, message } = ffmpegControls;
      check.disabled = ffmpegChecking === true;
      // Reuse the account-check button styling for progress and outcome glyphs.
      check.setAttribute('data-connection-state', ffmpegChecking === true ? 'pending'
        : ffmpegResult === undefined ? 'idle' : ffmpegResult.status === 'ready' ? 'success'
          : ffmpegResult.status === 'timeout' ? 'timeout' : 'failed');
      check.setAttribute('aria-busy', String(ffmpegChecking === true));
      check.textContent = ffmpegChecking === true ? 'Checking…' : 'Check FFmpeg';
      message.textContent = '';
      message.className = 'ffmpeg-check-status';
      if (ffmpegChecking === true) {
        message.textContent = 'Checking FFmpeg on your Homebridge host…';
      } else if (ffmpegResult !== undefined) {
        const version = ffmpegResult.version;
        message.className += ffmpegResult.status === 'ready' ? ' ffmpeg-check-ready' : ' ffmpeg-check-error';
        if (ffmpegResult.status === 'ready') {
          message.textContent = 'FFmpeg ' + version + ' is ready';
        } else if (ffmpegResult.status === 'unavailable') {
          message.textContent = 'FFmpeg was not found or could not run — check the path and permissions on your Homebridge host';
        } else if (ffmpegResult.status === 'unsupported') {
          message.textContent = typeof version === 'string' &&
            version.localeCompare(ffmpegResult.requiredVersion, undefined, { numeric: true }) < 0
            ? 'FFmpeg ' + version + ' found — version ' + ffmpegResult.requiredVersion + ' or newer is required'
            : 'FFmpeg ' + version + ' is missing required features: ' + ffmpegResult.missing.join(', ');
        } else {
          message.textContent = ffmpegResult.status === 'timeout'
            ? 'FFmpeg did not respond in time — try checking again'
            : 'Unable to check FFmpeg — try again';
        }
      }
      message.hidden = message.textContent === '';
    }
    // Update both global and open camera controls without recreating their
    // editors, changing saved values or disturbing focus.
    for (const host of [get('options-fields'), get('devices-list')]) {
      for (const row of host.querySelectorAll('.setting-row')) {
        if (row.getAttribute('data-option') === 'ffmpegHWAccel') {
          applyHardwareAvailability(row);
        }
      }
    }
  }

  async function checkFFmpeg() {
    if (ffmpegChecking === true) {
      return;
    }
    const path = block().options?.ffmpegPath?.trim() ?? '';
    const request = ++ffmpegRequest;
    ffmpegChecking = true;
    ffmpegResult = undefined;
    updateFFmpegStatus();
    try {
      const result = await homebridge.request('/ffmpeg/check', { path });
      if (settingsClosed === false && request === ffmpegRequest) {
        ffmpegResult = result;
      }
    } catch {
      if (settingsClosed === false && request === ffmpegRequest) {
        ffmpegResult = { status: 'failed' };
      }
    } finally {
      ffmpegChecking = false;
      if (settingsClosed === false) {
        updateFFmpegStatus();
      }
    }
  }

  function renderOptions() {
    // Reuse schema labels, limits and defaults without inserting untouched
    // defaults into the saved configuration.
    get('global-device-settings').replaceChildren();
    get('options-fields').replaceChildren();
    const deviceSettings = schema.layout.find((section) => section.title === 'Device Settings');
    for (const group of deviceSettings.items) {
      const entries = (group.type === 'fieldset' ? group.items : [group]).filter((entry) => entry.key?.startsWith('options.') === true);
      if (entries.length === 0) {
        continue;
      }
      let parent = get('global-device-settings');
      if (group.type === 'fieldset') {
        const section = node('section', 'global-settings-group');
        const heading = node('h4', undefined, group.title);
        heading.id = 'global-defaults-' + group.title.toLowerCase().replaceAll(' ', '-');
        section.setAttribute('aria-labelledby', heading.id);
        section.append(heading);
        parent.append(section);
        parent = section;
      }
      for (const entry of entries) {
        const key = entry.key.slice(8);
        field(
          parent, key, entry.title, { ...optionDefinitions[key], description: entry.description ?? optionDefinitions[key].description },
          block().options?.[key], (value) => writeOption(key, value),
        );
      }
    }

    // Schema definitions retain limits, defaults and presentation across editors.
    for (const [title, icon, keys] of [
      ['Video Processing and Streaming', 'streaming', ['ffmpegPath', 'maxStreams', 'ffmpegHWAccel', 'ffmpegTranscode']],
      ['Diagnostics and Troubleshooting', 'logging', ['debug', 'ffmpegDebug', 'supportDump']],
    ]) {
      const section = node('section', 'options-group options-group-' + icon);
      const heading = node('h3', 'options-group-heading', title);
      heading.id = 'options-' + icon + '-heading';
      section.setAttribute('aria-labelledby', heading.id);
      const card = node('div', 'options-card');
      section.append(heading);
      section.append(card);
      get('options-fields').append(section);
      for (const key of keys) {
        const entry = optionEntries.get(key);
        const input = field(
          card, key, entry.title, { ...optionDefinitions[key], description: entry.description },
          block().options?.[key], (value) => writeOption(key, value),
        );
        if (key === 'ffmpegPath') {
          const row = input.parentElement;
          const controls = node('div', 'ffmpeg-check-controls');
          const check = button('Check FFmpeg', checkFFmpeg);
          check.className = 'btn btn-secondary';
          controls.append(input, check);
          const message = node('p', 'ffmpeg-check-status');
          message.setAttribute('role', 'status');
          message.setAttribute('aria-live', 'polite');
          row.append(controls, message);
          ffmpegControls = { check, message };
        }
      }
    }
    updateFFmpegStatus();
  }

  function renderHomeGallery() {
    const gallery = get('home-gallery');
    if (homeInventory !== accountState.homes || homeTiles.size !== accountState.homes.size) {
      homeInventory = accountState.homes;
      get('home-list-host').append(get('homes-list'));
      gallery.replaceChildren();
      homeTiles.clear();
      for (const [key, home] of accountState.homes) {
        const tile = button('', () => {
          selectedHome = selectedHome === key ? undefined : key;
          renderHomes();
        });
        tile.setAttribute('aria-controls', 'homes-list');
        const remove = button('×', () => {
          const index = block().homes?.findIndex((entry) => entry.name?.trim?.().toUpperCase() === key);
          if (index === undefined || index < 0) {
            return;
          }
          invalidFields.delete('home:' + key);
          block().homes.splice(index, 1);
          changed();
          renderDevices();
          tile.focus({ preventScroll: true });
        });
        const record = tileCard(gallery, tile, 'home', remove, 'remove-home-tile-override', 'Remove override for home ' + home.name);
        record.name.textContent = home.name;
        const state = node('span', 'device-tile-state');
        tile.append(state);
        homeTiles.set(key, { ...record, state });
      }
    }
    for (const [key, { tile, state, remove }] of homeTiles) {
      const home = block().homes?.find((entry) => entry.name?.trim?.().toUpperCase() === key);
      const custom = home !== undefined && Object.keys(home).some((key) => key !== 'name');
      tile.className = 'device-tile' + (custom === true ? ' custom-settings' : '');
      tile.setAttribute('aria-pressed', String(selectedHome === key));
      tile.setAttribute('aria-expanded', String(selectedHome === key));
      state.textContent = custom === true ? 'Custom settings' : 'Default settings';
      remove.hidden = home === undefined || selectedHome === key;
    }
  }

  function renderHomes() {
    if (accountState.homes.has(selectedHome) === false) {
      selectedHome = undefined;
    }
    renderHomeGallery();
    const picker = get('home-picker');
    picker.replaceChildren();
    option(picker, '', 'Select a home');
    for (const [key, home] of accountState.homes) {
      if (block().homes?.some((entry) => entry.name?.trim?.().toUpperCase() === key) !== true) {
        option(picker, key, home.name);
      }
    }
    picker.value = '';
    picker.disabled = accountState.discovering === true || picker.children.length <= 1;
    get('home-picker-field').hidden = picker.children.length <= 1;
    get('home-tools').hidden = picker.children.length <= 1;
    // Home additions use the picker after discovery; account changes or failed
    // discovery restore manual home entry without removing overrides.
    get('add-home').hidden = accountState.available === true;
    // A known device inventory uses tiles and the picker; manual entry is only a fallback when it is empty.
    get('add-device').hidden = accountState.devices.size > 0;
    const list = get('homes-list');

    list.replaceChildren();
    const entries = [...(block().homes ?? [])];
    if (manualHomeDraft !== undefined) {
      entries.push(manualHomeDraft);
    }
    if (selectedHome !== undefined && entries.some((home) => home.name?.trim?.().toUpperCase() === selectedHome) === false) {
      entries.push({ name: accountState.homes.get(selectedHome).name });
    }
    for (const [homeIndex, home] of entries.entries()) {
      const key = home.name?.trim?.().toUpperCase();
      const selected = selectedHome !== undefined && selectedHome === key;
      const row = node('article', 'override-row' + (selected === true ? ' selected-home' : ''));
      row.setAttribute('aria-label', 'Home settings');
      row.settingScope = 'home:' + key;
      // Match devices: avoid flashing saved fallback forms while discovery is
      // still resolving homes. Blank manual entries remain editable.
      const hasName = typeof home.name === 'string' && home.name.trim() !== '';
      row.hidden = selectedHome !== undefined
        ? selected === false
        : accountState.homes.has(key) || (accountState.discovering === true && hasName);
      const updateHome = (key, value) => {
        if (block().homes?.includes(home) !== true) {
          block().homes ??= [];
          block().homes.push(home);
          if (manualHomeDraft === home) {
            manualHomeDraft = undefined;
          }
        }
        setValue(home, key, value);
        changed();
        renderHomeGallery();
      };
      const actions = node('div', 'override-actions');
      const remove = button('×', () => {
        invalidFields.delete(row.settingScope);
        if (manualHomeDraft === home) {
          manualHomeDraft = undefined;
        } else {
          block().homes.splice(homeIndex, 1);
        }
        changed();
        renderDevices();
      });

      remove.setAttribute('aria-label', 'Remove home override');
      remove.title = 'Remove home override';
      remove.hidden = selected === true || (homeIndex >= (block().homes?.length ?? 0) && manualHomeDraft !== home);
      actions.append(remove);
      row.append(actions);

      const discovered = accountState.homes.has(key);
      const inclusion = inclusionControl(
        'home',
        home.name,
        home.exclude ?? block().options?.exclude ?? false,
        home.exclude === undefined,
        (excluded) => {
          updateHome('exclude', excluded);
          renderDevices(false);
        },
      );
      const heading = node('header', 'device-identity editor-heading');
      heading.append(node('h3', 'editor-title', discovered === true ? home.name : 'Home settings'), inclusion.control);
      if (selected === true) {
        const close = button('×', () => {
          const tile = homeTiles.get(selectedHome)?.tile;
          selectedHome = undefined;
          renderHomes();
          tile?.focus({ preventScroll: true });
        });
        close.className += ' icon-button close-home-settings';
        close.setAttribute('aria-label', 'Close home settings');
        close.title = 'Close home settings';
        heading.append(close);
      }
      row.append(heading, inclusion.help);
      if (discovered === false) {
        const name = field(row, 'name', 'Home name', schema.schema.properties.homes.items.properties.name, home.name, (value) => {
          updateHome('name', value ?? '');
        });
        name.required = manualHomeDraft !== home;
        name.addEventListener('blur', () => {
          const nextScope = 'home:' + home.name.trim().toUpperCase();
          if (nextScope !== row.settingScope && invalidFields.has(row.settingScope) === true) {
            invalidFields.set(nextScope, invalidFields.get(row.settingScope));
            invalidFields.delete(row.settingScope);
          }
          renderDevices();
        });
      }
      const grid = node('div', 'field-grid home-override-fields');
      row.append(grid);
      field(grid, 'weather', 'Weather station', schema.schema.properties.homes.items.properties.weather, home.weather, (value) => {
        updateHome('weather', value);
      });
      // Allow elevation to be configured before enabling weather. An explicit
      // step keeps the native number arrows usable instead of step="any".
      field(
        grid,
        'elevation',
        'Elevation',
        { ...schema.schema.properties.homes.items.properties.elevation, multipleOf: 1 },
        home.elevation,
        (value) => {
          updateHome('elevation', value);
        },
      );

      field(
        grid,
        'logHomeAwayEvents',
        'Home/Away change logging',
        { ...schema.schema.properties.homes.items.properties.logHomeAwayEvents, inherited: home.logHomeAwayEvents === undefined },
        home.logHomeAwayEvents,
        (value) => updateHome('logHomeAwayEvents', value),
      );

      list.append(row);
    }

    positionEditors();
    if (entries.length === 0 && accountState.homes.size === 0) {
      list.append(node('p', 'section-description', 'No home overrides. Add a home to configure its settings'));
    }
  }

  function renderGallery() {
    const gallery = get('device-gallery');
    // Discovery replaces the inventory map; selection and setting edits do not.
    // Retain button and home disclosure nodes so browser focus stays on its owner.
    if (galleryInventory !== accountState.devices || galleryTiles.size !== accountState.devices.size) {
      galleryInventory = accountState.devices;
      galleryTiles.clear();
      const openHomes = new Map(
        [...gallery.querySelectorAll('.device-home')].map((home) => [home.querySelector('h3').textContent, home.open !== false]),
      );
      // The editor may be inside a grid that discovery is about to replace.
      // Return it to its permanent host before removing those grid nodes.
      get('device-list-host').append(get('devices-list'));
      gallery.replaceChildren();
      const groups = new Map();
      for (const identity of accountState.devices.values()) {
        const home = identity.homeName ?? 'Other devices';
        if (groups.has(home) === false) {
          const section = node('details', 'device-home');
          section.open = openHomes.get(home) ?? true;
          const heading = node('summary');
          const homeIcon = node('img');
          homeIcon.src = 'icons/homes.png';
          homeIcon.alt = '';
          homeIcon.width = 22;
          homeIcon.height = 22;
          heading.append(homeIcon, node('h3', 'device-home-name', home));
          const grid = node('div', 'device-grid');
          section.append(heading, grid);
          gallery.append(section);
          groups.set(home, grid);
        }
        const tile = button('', () => {
          selectedDevice = selectedDevice === identity.serialNumber ? undefined : identity.serialNumber;
          selectedOverride = undefined;
          renderDevices();
        });
        tile.setAttribute('aria-controls', 'devices-list');
        const artwork = {
          [DEVICE_TYPE.THERMOSTAT]: 'thermostat',
          [DEVICE_TYPE.CAMERA]: 'camera',
          [DEVICE_TYPE.DOORBELL]: 'doorbell',
          [DEVICE_TYPE.PROTECT]: 'protect',
          [DEVICE_TYPE.FLOODLIGHT]: 'floodlight',
          [DEVICE_TYPE.TEMPSENSOR]: 'sensor',
          [DEVICE_TYPE.LOCK]: 'lock',
          [DEVICE_TYPE.HEATLINK]: 'heatlink',
          [DEVICE_TYPE.WEATHER]: 'weather',
          [DEVICE_TYPE.HOMEAWAY]: 'homeaway',
          [DEVICE_TYPE.ALARM]: 'alarm',
        };
        const remove = button('×', () => {
          const index = block().devices?.findIndex((entry) => entry.serialNumber?.trim?.().toUpperCase() === identity.serialNumber);
          if (index === undefined || index < 0) {
            return;
          }
          invalidFields.delete('device:' + identity.serialNumber);
          block().devices.splice(index, 1);
          changed();
          renderDevices();
          tile.focus({ preventScroll: true });
        });
        const record = tileCard(
          groups.get(home),
          tile,
          artwork[identity.type],
          remove,
          'remove-tile-override',
          'Remove configuration override for ' + identity.name,
        );
        record.name.textContent = identity.name;
        const state = node('span', 'device-tile-state');
        const details = node('span', 'device-tile-details');
        details.append(record.name, node('span', 'device-meta', deviceDescription(identity).slice(identity.name.length + 3)));
        tile.append(details, state);
        galleryTiles.set(identity.serialNumber, { ...record, state });
      }
    }
    for (const [serialNumber, { tile, state, remove }] of galleryTiles) {
      const device = block().devices?.find((entry) => entry.serialNumber?.trim?.().toUpperCase() === serialNumber);
      const custom = device !== undefined && Object.keys(device).some((key) => ['serialNumber', 'name'].includes(key) === false);
      tile.className = 'device-tile' + (custom === true ? ' custom-settings' : '');
      tile.setAttribute('aria-pressed', String(selectedDevice === serialNumber));
      tile.setAttribute('aria-expanded', String(selectedDevice === serialNumber));
      state.textContent = custom === true ? 'Custom settings' : 'Default settings';
      remove.hidden = device === undefined || selectedDevice === serialNumber;
    }
  }

  function renderUnmatchedGallery() {
    const gallery = get('unmatched-gallery');
    // Absence from a partial discovery is not proof that a device was removed.
    // Preserve every saved override and offer only common, manual controls.
    const entries =
      accountState.available === true
        ? (block().devices ?? []).filter((device) => {
            const serial = device.serialNumber?.trim?.().toUpperCase();
            return device === selectedOverride ||
              (typeof serial === 'string' && serial !== '' && accountState.devices.has(serial) === false);
          })
        : [];
    get('unmatched-overrides').hidden = entries.length === 0;
    if (
      unmatchedDiscovery !== accountState.devices ||
      entries.length !== unmatchedInventory.length ||
      entries.some((entry, index) => entry !== unmatchedInventory[index])
    ) {
      unmatchedDiscovery = accountState.devices;
      unmatchedInventory = entries;
      if (get('devices-list').parentElement === gallery) {
        get('device-list-host').append(get('devices-list'));
      }
      gallery.replaceChildren();
      unmatchedTiles.clear();
      const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
      const ordered = entries
        .map((device) => ({
          device,
          name: typeof device.name === 'string' && device.name.trim() !== '' ? device.name.trim() : device.serialNumber,
        }))
        .sort(
          (left, right) => collator.compare(left.name, right.name) || collator.compare(left.device.serialNumber, right.device.serialNumber),
        );
      for (const { device } of ordered) {
        const tile = button('', () => {
          selectedDevice = undefined;
          selectedOverride = selectedOverride === device ? undefined : device;
          renderDevices();
        });
        tile.className = 'device-tile custom-settings';
        tile.setAttribute('aria-controls', 'devices-list');
        const remove = button('×', () => {
          const index = block().devices?.indexOf(device);
          if (index === undefined || index < 0) {
            return;
          }
          invalidFields.delete('device:' + device.serialNumber?.trim?.().toUpperCase());
          block().devices.splice(index, 1);
          if (selectedOverride === device) {
            selectedOverride = undefined;
          }
          changed();
          renderDevices();
          (get('unmatched-overrides').hidden === true ? get('tab-devices') : get('unmatched-overrides').querySelector('summary'))?.focus({
            preventScroll: true,
          });
        });
        const record = tileCard(gallery, tile, 'devices', remove, 'remove-tile-override', 'Remove configuration override');
        const serial = node('span', 'device-meta');
        tile.append(serial, node('span', 'device-tile-state', 'Not found in this discovery'));
        unmatchedTiles.set(device, { ...record, serial });
      }
    }
    for (const [device, { tile, name, serial, remove }] of unmatchedTiles) {
      name.textContent = typeof device.name === 'string' && device.name.trim() !== '' ? device.name : 'Device override';
      serial.textContent = device.serialNumber;
      remove.hidden = selectedOverride === device;
      remove.title = 'Remove configuration override for ' + name.textContent + ' (' + device.serialNumber + ')';
      remove.setAttribute('aria-label', remove.title);
      tile.setAttribute('aria-pressed', String(selectedOverride === device));
      tile.setAttribute('aria-expanded', String(selectedOverride === device));
    }
  }

  function positionEditors() {
    for (const [list, host, selected, records] of [
      [get('accounts-list'), get('account-list-host'), accountTiles.get(selectedAccount), accountTiles],
      [get('homes-list'), get('home-list-host'), homeTiles.get(selectedHome), homeTiles],
      [
        get('devices-list'),
        get('device-list-host'),
        selectedOverride === undefined ? galleryTiles.get(selectedDevice) : unmatchedTiles.get(selectedOverride),
        selectedOverride === undefined ? galleryTiles : unmatchedTiles,
      ],
    ]) {
      if (selected === undefined) {
        list.className = '';
        if (list.parentElement !== host) {
          host.append(list);
        }
      } else {
        const columns =
          singleColumnLayout?.matches === true ? 1 : deviceLayout?.matches === true ? 2 : wideLayout?.matches === true ? 4 : 3;
        const tiles = [...records.values()].filter((entry) => entry.grid === selected.grid);
        const end = Math.min((Math.floor(selected.index / columns) + 1) * columns, tiles.length) - 1;
        list.className = 'inline-device-settings';
        if (list.previousElementSibling !== tiles[end].card) {
          // Moving a focused form during a responsive layout change can blur its
          // control. Restore that control locally without scrolling the page.
          const active = document.activeElement;
          const restoreFocus = active !== null && active !== undefined && list.contains(active) === true;
          tiles[end].card.after(list);
          if (restoreFocus === true) {
            active.focus({ preventScroll: true });
          }
        }
      }
    }
    homebridge.fixScrollHeight?.();
    updateSaveState();
  }

  function renderDevices(updateHomes = true) {
    if (updateHomes === true) {
      renderHomes();
    }
    if (selectedOverride !== undefined && (accountState.available === false || block().devices?.includes(selectedOverride) !== true)) {
      selectedOverride = undefined;
    }
    if (selectedOverride !== undefined && accountState.devices.has(selectedOverride.serialNumber?.trim?.().toUpperCase()) === true) {
      selectedDevice = selectedOverride.serialNumber.trim().toUpperCase();
      selectedOverride = undefined;
    }
    if (accountState.devices.has(selectedDevice) === false) {
      selectedDevice = undefined;
    }
    renderGallery();
    renderUnmatchedGallery();

    const picker = get('device-picker');
    picker.replaceChildren();
    option(picker, '', 'Select a device');
    for (const device of accountState.devices.values()) {
      if (block().devices?.some((entry) => entry.serialNumber?.trim?.().toUpperCase() === device.serialNumber) !== true) {
        option(picker, device.serialNumber, device.name + ' — ' + device.type + ' (' + device.serialNumber + ')');
      }
    }
    picker.value = '';
    picker.disabled = accountState.discovering === true || picker.children.length <= 1;
    get('device-picker-field').hidden = picker.children.length <= 1;
    const list = get('devices-list');

    list.replaceChildren();

    const entries = [...(block().devices ?? [])];
    if (manualDeviceDraft !== undefined) {
      entries.push(manualDeviceDraft);
    }
    // Viewing an inventory tile does not create an override. Only the first
    // actual edit promotes its temporary form into the configuration draft.
    if (
      selectedDevice !== undefined &&
      entries.some((device) => device.serialNumber?.trim?.().toUpperCase() === selectedDevice) === false
    ) {
      entries.push({ serialNumber: selectedDevice });
    }
    for (const [deviceIndex, device] of entries.entries()) {
      const selected =
        selectedOverride === device || (selectedDevice !== undefined && device.serialNumber?.trim?.().toUpperCase() === selectedDevice);
      const row = node('article', 'override-row' + (selected === true ? ' selected-device' : ''));
      row.tabIndex = -1;
      row.setAttribute('aria-label', 'Device settings');
      row.settingScope = 'device:' + device.serialNumber?.trim?.().toUpperCase();
      // Tile selection reveals one editor. Incomplete entries and the manual
      // fallback remain editable without classifying them as discovered devices.
      const hasSerial = typeof device.serialNumber === 'string' && device.serialNumber.trim() !== '';
      row.hidden =
        selectedDevice !== undefined || selectedOverride !== undefined
          ? selected === false
          : (accountState.available === true || accountState.discovering === true) && hasSerial;
      const actions = node('div', 'override-actions');
      const remove = button('×', () => {
        invalidFields.delete(row.settingScope);
        if (manualDeviceDraft === device) {
          manualDeviceDraft = undefined;
        } else {
          block().devices.splice(deviceIndex, 1);
        }
        selectedDevice = undefined;
        changed();
        renderDevices();
      });

      remove.setAttribute('aria-label', 'Remove device override');
      remove.title = 'Remove device override';
      remove.className += ' icon-button remove-device-override';
      remove.hidden = selected === true || (deviceIndex >= (block().devices?.length ?? 0) && manualDeviceDraft !== device);
      actions.append(remove);
      row.append(actions);
      const identity = accountState.devices.get(device.serialNumber?.trim?.().toUpperCase());
      const updateDevice = (key, value) => {
        if (block().devices?.includes(device) !== true) {
          block().devices ??= [];
          block().devices.push(device);
          if (manualDeviceDraft === device) {
            manualDeviceDraft = undefined;
          }
          remove.hidden = selected === true;
        }
        setValue(device, key, value);
        // A discovered name makes edited JSON entries recognisable, but never
        // replaces a description supplied by the user or renames the accessory.
        if (identity !== undefined && (typeof device.name !== 'string' || device.name.trim() === '')) {
          device.name = deviceDescription(identity);
        }
        changed();
        renderGallery();
        renderUnmatchedGallery();
        positionEditors();
      };
      if (selected === true) {
        const close = button('×', () => {
          const tile = selectedOverride === undefined ? galleryTiles.get(selectedDevice)?.tile : unmatchedTiles.get(selectedOverride)?.tile;
          selectedDevice = undefined;
          selectedOverride = undefined;
          renderDevices();
          tile?.focus({ preventScroll: true });
        });
        close.className += ' icon-button close-device-settings';
        close.setAttribute('aria-label', 'Close device settings');
        close.title = 'Close device settings';
        row.append(close);
      }
      // Match existing precedence without creating a device override on opening.
      const homeOptions = block().homes?.find(
        (home) => typeof identity?.homeName === 'string' && home.name?.trim?.().toUpperCase() === identity.homeName.toUpperCase(),
      );
      const inclusion = inclusionControl(
        'device',
        identity?.name ?? device.name ?? device.serialNumber,
        device.exclude ?? homeOptions?.exclude ?? block().options?.exclude ?? false,
        device.exclude === undefined,
        (excluded) => updateDevice('exclude', excluded),
      );
      const heading = node('header', 'device-identity editor-heading');
      const title = node('div', 'editor-title');
      title.append(node('h4', undefined, identity?.name ?? 'Device settings'));
      if (identity !== undefined) {
        // Keep discovered identity read-only; the type remains useful when a model is unavailable.
        title.append(
          node('p', 'device-model', identity.model ?? identity.type),
          node('p', 'device-meta', 'Serial ' + identity.serialNumber),
        );
      }
      heading.append(title, inclusion.control);
      row.append(heading, inclusion.help);
      if (identity === undefined) {
        const serial = field(
          row,
          'serialNumber',
          'Serial number',
          schema.schema.properties.devices.items.properties.serialNumber,
          device.serialNumber,
          (value) => {
            updateDevice('serialNumber', value ?? '');
          },
        );
        serial.required = manualDeviceDraft !== device;
        serial.addEventListener('blur', () => {
          if (accountState.devices.has(device.serialNumber?.trim?.().toUpperCase()) === true) {
            renderDevices();
          }
        });
      }

      const grid = node('div', 'field-grid device-override-fields' + (identity === undefined ? ' manual-device-fields' : ''));
      row.append(grid);
      const definitions = schema.schema.properties.devices.items.properties;

      if (identity === undefined) {
        field(grid, 'name', 'Configuration description (optional)', definitions.name, device.name, (value) => {
          updateDevice('name', value);
        });
      }
      // Home/Away reports occupancy but does not record device history.
      if (identity?.type !== DEVICE_TYPE.HOMEAWAY) {
        field(
          grid,
          'eveHistory',
          'Device history',
          {
            ...definitions.eveHistory,
            inherited: Object.hasOwn(device, 'eveHistory') === false,
          },
          device.eveHistory ?? block().options?.eveHistory ?? optionDefinitions.eveHistory.default,
          (value) => {
            updateDevice('eveHistory', value);
          },
        );
      }

      // Only expose options implemented by the identified plugin. Undiscovered
      // serials retain the common controls and all existing unknown overrides.
      const camera = [DEVICE_TYPE.CAMERA, DEVICE_TYPE.DOORBELL, DEVICE_TYPE.FLOODLIGHT].includes(identity?.type);
      const keys =
        camera === true
          ? ['motionCooldown', 'maxStreams', 'logMotionEvents', 'ffmpegDebug', 'ffmpegHWAccel', 'ffmpegTranscode']
          : identity?.type === DEVICE_TYPE.THERMOSTAT
            ? ['humiditySensor', 'fanDuration', 'logThermostatEvents']
            : identity?.type === DEVICE_TYPE.HEATLINK
              ? ['hotwaterBoostTime', 'hotwaterMinTemp', 'hotwaterMaxTemp', 'logHotWaterEvents']
              : identity?.type === DEVICE_TYPE.PROTECT && identity.model?.endsWith(', wired)') === true
                ? ['logMotionEvents']
                : [];
      if (identity?.type === DEVICE_TYPE.DOORBELL) {
        keys.unshift('doorbellCooldown');
      }
      // Device-specific options continue the same setting rows as common controls.
      for (const key of keys) {
        const labels = {
          motionCooldown: 'Motion cooldown',
          doorbellCooldown: 'Doorbell cooldown',
          humiditySensor: 'Humidity sensor',
          fanDuration: 'Fan duration',
          logMotionEvents: 'Motion event logging',
          logThermostatEvents: 'Thermostat change logging',
          logHotWaterEvents: 'Hot water change logging',
          hotwaterBoostTime: 'Hot water boost duration',
          hotwaterMinTemp: 'Minimum hot water temperature',
          hotwaterMaxTemp: 'Maximum hot water temperature',
        };
        const eventLogging = ['logMotionEvents', 'logThermostatEvents', 'logHotWaterEvents'].includes(key);
        const cooldown = ['motionCooldown', 'doorbellCooldown'].includes(key);
        const presets = key === 'fanDuration' ? FAN_DURATION_TIMES : key === 'hotwaterBoostTime' ? HOTWATER_BOOST_TIMES : undefined;
        const temperature = ['hotwaterMinTemp', 'hotwaterMaxTemp'].includes(key);
        const definition =
          cooldown === true
            ? { ...definitions[key], type: 'integer', minimum: 0, maximum: 300, placeholder: key === 'motionCooldown' ? '30' : '60' }
            : presets !== undefined
              ? {
                  ...definitions[key],
                  enum: ['', ...presets.map((seconds) => String(seconds / 60))],
                  enumNames: [
                    'Device default',
                    ...presets.map((seconds) =>
                      seconds < 3600
                        ? seconds / 60 + ' minutes'
                        : seconds < 86400
                          ? seconds / 3600 + (seconds === 3600 ? ' hour' : ' hours')
                          : seconds / 86400 + (seconds === 86400 ? ' day' : ' days'),
                    ),
                  ],
                }
              : temperature === true
                ? {
                    ...definitions[key],
                    type: 'number',
                    multipleOf: 0.5,
                    placeholder: String(key === 'hotwaterMinTemp' ? HOTWATER_MIN_TEMPERATURE : HOTWATER_MAX_TEMPERATURE),
                  }
                : key === 'maxStreams'
                  ? { ...definitions[key], placeholder: String(block().options?.maxStreams ?? optionDefinitions.maxStreams.default) }
                  : definitions[key];
        const value = key === 'maxStreams' ? device[key] : (device[key] ?? block().options?.[key] ?? optionDefinitions[key]?.default);
        // Display legacy durations as their effective preset without rewriting
        // stored configuration until the user chooses a different duration.
        let displayValue = value;
        if (presets !== undefined && value !== undefined) {
          const seconds = parseDurationToSeconds(value, { defaultValue: presets[0], min: presets[0], max: presets[presets.length - 1] });
          displayValue = String(presets.reduce((a, b) => (Math.abs(seconds - a) < Math.abs(seconds - b) ? a : b)) / 60);
        } else if (cooldown === true && value !== undefined) {
          displayValue = parseDurationToSeconds(value, { defaultValue: key === 'motionCooldown' ? 30 : 60, min: 0, max: 300 });
        }
        const sharedOption = optionEntries.get(key);
        field(
          grid,
          key,
          sharedOption?.title ?? labels[key],
          {
            ...definition,
            description: eventLogging === true ? definition.description : (sharedOption?.description ?? definition.description),
            inherited: Object.hasOwn(device, key) === false,
          },
          displayValue,
          (next) => {
            // Preserve string-valued duration and temperature overrides in configuration.
            // Merely displaying a legacy duration never rewrites its stored value.
            updateDevice(
              key,
              next !== undefined && (cooldown === true || presets !== undefined || temperature === true)
                ? String(next) + (presets !== undefined ? 'm' : '')
                : next,
            );
          },
        );
      }
      list.append(row);
    }
    positionEditors();
  }

  function editAccount(accountIndex, row) {
    // Account fields share the surrounding draft with homes and devices. Closing
    // an editor changes presentation only; native Save owns persistence.
    const panel = accountEditor;
    const account = accounts()[accountIndex];
    const initialName = account.name;
    let open = true;
    const closeEditor = (restoreFocus = true) => {
      open = false;
      panel.hidden = true;
      panel.replaceChildren();
      editingAccount = undefined;
      selectedAccount = undefined;
      closeAccountEditor = undefined;
      if (account.name !== initialName) {
        accountInventory = [];
      }
      accountEditorHost.append(panel);
      renderAccounts();
      get('connection-toolbar').inert = false;
      homebridge.fixScrollHeight?.();
      if (restoreFocus === true) {
        accountTiles.get(accountIndex)?.tile.focus({ preventScroll: true });
      }
    };
    editingAccount = accountIndex;
    closeAccountEditor = closeEditor;
    selectedAccount = accountIndex;
    for (const entry of get('accounts-list').querySelectorAll('.account-entry')) {
      entry.hidden = entry !== row.parentElement;
    }
    renderAccountGallery();
    positionEditors();
    for (const row of get('accounts-list').querySelectorAll('.account-row')) {
      row.inert = true;
    }
    row.inert = false;
    row.replaceChildren(row.querySelector('.account-info'), panel);
    get('connection-toolbar').inert = true;
    panel.replaceChildren();
    panel.hidden = false;
    const definitions = schema.schema.properties.accounts.items.properties;
    const usingSso = account.type === ACCOUNT_TYPE.GOOGLE_HOME;
    const updateAccount = (key, value) => {
      if (accounts()[accountIndex] !== account) {
        return;
      }
      const next = typeof value === 'string' ? value.trim() : value;
      setValue(account, key, next === '' ? undefined : next);
      if (key !== 'name') {
        feedback.textContent = '';
        feedback.className = 'account-status';
        setConnectionButtonState(check);
      }
      changed();
      renderAccounts();
      renderDevices();
    };
    for (const key of [
      'name',
      ...(usingSso === true
        ? ['refreshToken', 'deviceId']
        : account.type === ACCOUNT_TYPE.GOOGLE
          ? ['issueToken', 'cookie']
          : ['access_token']),
    ]) {
      field(
        panel,
        key,
        {
          name: 'Account name',
          issueToken: 'Issue Token URL',
          cookie: 'Cookie',
          access_token: 'Access Token',
          refreshToken: 'Refresh token',
          deviceId: 'Device ID (optional)',
        }[key],
        definitions[key],
        account[key],
        (value) => updateAccount(key, value),
      );
      if (key === 'name') {
        const instructions = node('a', undefined, 'Sign-in instructions');
        instructions.href =
          'https://github.com/n0rt0nthec4t/homebridge-nest-accfactory#' +
          {
            [ACCOUNT_TYPE.GOOGLE]: 'google-account',
            [ACCOUNT_TYPE.NEST]: 'nest-account',
            [ACCOUNT_TYPE.GOOGLE_HOME]: 'google-home-account',
          }[account.type];
        instructions.target = '_blank';
        instructions.rel = 'noopener noreferrer';
        const guidance = node('p');
        guidance.append(instructions);
        panel.append(guidance);
      }
    }
    field(panel, 'fieldTest', 'Use test API (advanced)', definitions.fieldTest, account.fieldTest,
      (value) => updateAccount('fieldTest', value));
    if (usingSso === true) {
      field(panel, 'useHomeGraph', 'Use Google Home API (experimental)', definitions.useHomeGraph, account.useHomeGraph, (value) =>
        updateAccount('useHomeGraph', value),
      );
    }
    const feedback = node('p', 'account-status');
    feedback.setAttribute('role', 'status');
    feedback.setAttribute('aria-live', 'polite');
    panel.append(feedback);
    const check = button('Check connection', async () => {
      if (accountState.busy === true) {
        return;
      }
      let candidate = undefined;
      try {
        candidate = { ...account, ...accountCredentials(account.type, account) };
      } catch (error) {
        feedback.className = 'account-status text-danger';
        feedback.textContent = error.message;
        return;
      }
      // A changed credential or a collapsed editor retires local feedback. The
      // shared checker separately protects the account badge and inventory.
      const expected = fingerprint(account);
      check.disabled = true;
      setConnectionButtonState(check, 'pending');
      feedback.className = 'account-status connection-feedback';
      feedback.textContent = 'Checking…';
      const state = await accountSession.verify(accountIndex, candidate);
      if (settingsClosed === true || open !== true || fingerprint(account) !== expected || state === undefined) {
        return;
      }
      check.disabled = false;
      setConnectionButtonState(check, state);
      feedback.className = (connectionClasses[state] ?? connectionClasses.failed) + ' connection-feedback';
      feedback.textContent =
        state === 'success'
          ? 'Connection successful'
          : state === 'timeout'
            ? 'Connection timed out'
            : 'Connection failed. Check the sign-in fields.';
    });
    setConnectionButtonState(check, accountState.verification.get(accountIndex));
    check.className += ' account-check';
    check.disabled = accountState.busy;
    const actions = node('div', 'button-row');
    actions.append(check);
    panel.append(actions);
    updateSaveState();
    homebridge.fixScrollHeight?.();
  }

  function renderAccountGallery() {
    const gallery = get('account-gallery');
    if (accounts().length !== accountInventory.length || accounts().some((account, index) => account !== accountInventory[index])) {
      accountInventory = [...accounts()];
      get('account-list-host').append(get('accounts-list'));
      gallery.replaceChildren();
      accountTiles.clear();
      // Account order controls runtime preference, so sort only presentation
      // records and keep every action/status keyed to its original config index.
      const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
      const ordered = accounts()
        .map((account, index) => ({ account, index }))
        .sort(
          (left, right) =>
            collator.compare(left.account.name ?? 'Unnamed account', right.account.name ?? 'Unnamed account') || left.index - right.index,
        );
      for (const [position, { index, account }] of ordered.entries()) {
        const tile = button('', () => {
          const next = selectedAccount === index ? undefined : index;
          // Closing or switching tiles retains staged edits and retires only
          // local feedback belonging to the previous editor.
          closeAccountEditor?.(false);
          selectedAccount = next;
          renderAccounts();
          if (next !== undefined) {
            const row = [...get('accounts-list').querySelectorAll('.account-row')].find((row) => row.id === 'account-' + next);
            editAccount(next, row);
          }
        });
        tile.setAttribute('aria-controls', 'accounts-list');
        const provider = node(
          'span',
          'device-meta',
          {
            [ACCOUNT_TYPE.GOOGLE_HOME]: 'Google Home',
            [ACCOUNT_TYPE.GOOGLE]: 'Google (Nest)',
            [ACCOUNT_TYPE.NEST]: 'Nest',
          }[account.type] ?? 'Account',
        );
        const remove = button('×', () => {
          closeAccountEditor?.(false);
          selectedAccount = index;
          renderAccounts();
          accountTiles.get(index)?.requestRemoval?.();
        });
        const record = tileCard(
          gallery,
          tile,
          'account-unchecked',
          remove,
          'remove-account-tile',
          'Remove account ' + (account.name ?? 'Unnamed account'),
        );
        const state = node('span', 'account-tile-status');
        tile.append(provider, state);
        accountTiles.set(index, { ...record, index: position, state });
      }
    }
    for (const [index, { tile, name, state, icon, remove }] of accountTiles) {
      const account = accounts()[index];
      const status = accountState.verification.get(index);
      const label =
        { success: 'Connection verified', pending: 'Checking…', timeout: 'Connection timed out', failed: 'Connection failed' }[status] ??
        'Not checked';
      name.textContent = account.name ?? 'Unnamed account';
      // PNG badges carry both colour and a symbol. Retain the full status for
      // screen readers and hover feedback without exposing credentials.
      state.textContent = (account.exclude === true ? 'Disabled' : 'Enabled') + ' · ' + label;
      const checkedAppearance = { success: 'verified', pending: 'pending', failed: 'failed', timeout: 'timeout' }[status];
      const appearance =
        account.exclude === true
          ? checkedAppearance === undefined
            ? 'disabled'
            : 'disabled-' + checkedAppearance
          : (checkedAppearance ?? 'unchecked');
      icon.src = 'icons/account-' + appearance + '.png';
      icon.title = state.textContent;
      tile.title = state.textContent;
      tile.className = 'device-tile' + (account.exclude === true ? ' account-tile-excluded' : '');
      tile.setAttribute('aria-pressed', String(selectedAccount === index));
      tile.setAttribute('aria-expanded', String(selectedAccount === index));
      tile.setAttribute('aria-busy', String(status === 'pending'));
      remove.hidden = selectedAccount === index;
    }
  }

  function renderAccounts() {
    // Enable/disable edits the unsaved configuration; connection status independently
    // reports what this settings session has verified and never changes exclusion.
    const list = get('accounts-list');
    const active = document.activeElement;
    const restoreFocus = editingAccount !== undefined && active !== undefined && active !== null && accountEditor.contains(active) === true;
    if (selectedAccount !== undefined && accounts()[selectedAccount] === undefined) {
      selectedAccount = undefined;
    }
    renderAccountGallery();
    get('open-connection').disabled = accountState.busy === true;
    discoveryAction.disabled = accountState.busy;
    list.replaceChildren();

    for (const [accountIndex, account] of accounts().entries()) {
      const row = node('article', account.exclude === true ? 'account-row account-excluded' : 'account-row');

      row.id = 'account-' + accountIndex;
      if (account.exclude === true) {
        row.setAttribute('aria-label', (account.name ?? 'Unnamed account') + ' (excluded)');
      }

      const info = node('div', 'account-info');

      const heading = node('div', 'account-heading');
      const enabledLabel = node('label', 'account-enabled');
      const enabled = node('input');
      enabled.id = 'enabled-account-' + accountIndex;
      enabled.type = 'checkbox';
      enabled.checked = account.exclude !== true;
      enabled.setAttribute('role', 'switch');
      enabled.setAttribute('aria-label', 'Enable account ' + (account.name ?? 'Unnamed account'));
      enabledLabel.htmlFor = enabled.id;
      enabledLabel.append(enabled, node('span', undefined, enabled.checked === true ? 'Enabled' : 'Disabled'));
      enabled.addEventListener('change', () => {
        // Preserve the existing configuration key; the control presents its inverse.
        account.exclude = enabled.checked !== true;
        changed();
        renderAccounts();
        renderDevices();
        get(enabled.id).focus();
      });
      heading.append(node('div', 'account-name', account.name ?? 'Unnamed account'), enabledLabel);
      info.append(heading);
      const state = accountState.verification.get(accountIndex);

      // The tile badge owns the visible status. Retain a nonvisual live region
      // here so explicit connection checks still announce their result.
      const status = node('span', connectionClasses[state] ?? 'account-status');
      const statusLabel =
        state === 'success'
          ? 'Connection checked successfully'
          : state === 'pending'
            ? 'Checking connection'
            : state === 'timeout'
              ? 'Connection timed out'
              : state === 'failed'
                ? 'Connection failed. Check the sign-in fields.'
                : 'Not checked';
      status.className += ' account-header-status';
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      status.setAttribute('aria-label', statusLabel);
      status.title = statusLabel;
      heading.querySelector('.account-name').append(status);

      const actionGroups = node('div', 'account-actions');

      // Removal confirmation stays separate from the editable account fields.
      // Confirmation only stages removal; Save commits the configuration.
      const confirmation = node('section', 'editor-panel account-removal-panel');
      confirmation.hidden = true;
      const question = node('p');
      question.append(
        node('span', undefined, 'Remove '),
        node('strong', undefined, '“' + (account.name ?? 'Unnamed account') + '”'),
        node('span', undefined, ' from this configuration?'),
      );
      question.id = 'remove-account-question-' + accountIndex;
      confirmation.setAttribute('aria-labelledby', question.id);
      const requestRemoval = () => {
        confirmation.hidden = false;
        confirmation.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        cancel.focus({ preventScroll: true });
      };
      accountTiles.get(accountIndex).requestRemoval = requestRemoval;
      const cancel = button('Cancel', () => {
        confirmation.hidden = true;
        selectedAccount = undefined;
        renderAccounts();
        accountTiles.get(accountIndex)?.tile.focus({ preventScroll: true });
      });
      const choices = node('div', 'button-row');
      choices.append(
        cancel,
        button(
          'Remove account',
          () => {
            block().accounts.splice(accountIndex, 1);
            selectedAccount = undefined;
            changed();
            renderAll();
            get('open-connection').focus({ preventScroll: true });
          },
          true,
        ),
      );
      confirmation.append(question, choices);
      if ([ACCOUNT_TYPE.GOOGLE, ACCOUNT_TYPE.NEST, ACCOUNT_TYPE.GOOGLE_HOME].includes(account.type) === true) {
        const connection = node('div', 'account-connection');
        const check = button(state === 'pending' ? 'Checking…' : 'Check connection', () => accountSession.verify(accountIndex));
        setConnectionButtonState(check, state);
        check.disabled = accountState.busy;
        connection.append(check);
        actionGroups.append(connection);
      }

      row.inert = editingAccount !== undefined && editingAccount !== accountIndex;
      row.append(info, actionGroups);
      const entry = node('div', 'account-entry');
      entry.hidden = selectedAccount !== accountIndex;
      if (selectedAccount === accountIndex) {
        row.className += ' selected-account';
      }
      const close = button('×', () => {
        closeAccountEditor?.(false);
        selectedAccount = undefined;
        renderAccounts();
        accountTiles.get(accountIndex)?.tile.focus({ preventScroll: true });
      });
      close.className += ' icon-button close-account-settings';
      close.setAttribute('aria-label', 'Close account settings');
      close.title = 'Close account settings';
      if (account.type !== ACCOUNT_TYPE.GOOGLE_HOME) {
        row.append(node('p', 'account-guidance', 'Keep this account configured until all its devices are supported through Google Home.'));
      }
      entry.append(row, confirmation, close);
      // Keep an open editor with its account when a pending check redraws the cards.
      if (editingAccount === accountIndex) {
        row.replaceChildren(info, accountEditor);
        const check = accountEditor.querySelector('.account-check');
        if (check !== null) {
          setConnectionButtonState(check, state);
          check.disabled = accountState.busy;
        }
      }
      list.append(entry);
    }

    if (accounts().length === 0) {
      list.append(node('p', 'account-empty section-description', 'No accounts connected. Connect an account to get started'));
    }
    if (editingAccount === undefined) {
      accountEditorHost.append(accountEditor);
    }
    positionEditors();
    if (restoreFocus === true) {
      active.focus({ preventScroll: true });
    }
  }

  function renderAll() {
    // Rebuild from the same local draft without reloading or saving the settings page.
    renderAccounts();
    renderOptions();
    renderHomes();
    renderDevices();
  }

  get('add-home').addEventListener('click', () => {
    selectedHome = undefined;
    // Match device editors: viewing an empty manual form does not create an override.
    manualHomeDraft ??= { name: '' };
    renderHomes();
  });

  function renderAccountSession(next) {
    const published = next.inventoryVersion !== accountState.inventoryVersion;
    const starting = next.discovering === true && accountState.discovering === false;
    const inventoryChanged =
      next.homes !== accountState.homes || next.devices !== accountState.devices ||
      next.available !== accountState.available || next.discovering !== accountState.discovering;
    accountState = next;
    if (starting === true) {
      selectedOverride = undefined;
    }
    if (published === true) {
      // New inventory retires untouched manual forms. Keep invalid elevation
      // input visible so its unfinished value can still be corrected/discarded.
      manualDeviceDraft = undefined;
      if (invalidFields.has('home:') === false) {
        manualHomeDraft = undefined;
      }
    }
    get('device-discovery-status').textContent = {
      changed: 'Accounts changed. Discover homes and devices again.',
      partial: 'Discovery may be incomplete.',
      unavailable: 'Connection verified, but discovery is unavailable. Use Discover to retry.',
      'no-accounts': 'Enable an account before discovering homes and devices.',
      timeout: 'Discovery timed out. Try again or add a home or device manually.',
      failed: 'Unable to discover homes and devices. Check account connections or add a home or device manually.',
      empty: 'No homes or devices found.',
    }[next.outcome] ?? '';
    discoveryAction.setAttribute('aria-busy', String(next.discovering));
    discoveryAction.setAttribute('aria-label', next.discovering === true ? 'Refreshing homes and devices' : 'Refresh homes and devices');
    get('home-discovery-progress').hidden = next.discovering === false;
    get('device-discovery-progress').hidden = next.discovering === false;
    renderAccounts();
    if (inventoryChanged === true) {
      renderDevices();
    }
  }

  // The global action refreshes both inventories without changing the selected tab.
  discoveryAction.addEventListener('click', async (event) => {
    event?.preventDefault();
    event?.stopPropagation();
    if (editingAccount === undefined) {
      await accountSession.discover();
    }
  });

  get('home-picker').addEventListener('change', () => {
    const home = accountState.homes.get(get('home-picker').value);
    if (home === undefined || accountState.available === false) {
      return;
    }
    block().homes ??= [];
    if (block().homes.some((entry) => entry.name?.trim?.().toUpperCase() === home.name.toUpperCase()) !== true) {
      block().homes.push({ name: home.name });
      selectedHome = home.name.toUpperCase();
      changed();
      renderDevices();
      const rows = get('homes-list').children;
      rows[rows.length - 1].scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });

  get('device-picker').addEventListener('change', () => {
    const identity = accountState.devices.get(get('device-picker').value);
    if (identity === undefined || accountState.available === false) {
      return;
    }
    block().devices ??= [];
    if (block().devices.some((device) => device.serialNumber?.trim?.().toUpperCase() === identity.serialNumber) !== true) {
      block().devices.push({ serialNumber: identity.serialNumber, name: deviceDescription(identity) });
      selectedDevice = identity.serialNumber;
      selectedOverride = undefined;
      changed();
      renderDevices();
      // Reveal only a newly added override. Leave its controls unfocused so
      // scrolling to the card does not appear to activate a setting.
      const rows = get('devices-list').children;
      const added = rows[rows.length - 1];
      added.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });

  get('add-device').addEventListener('click', () => {
    selectedDevice = undefined;
    selectedOverride = undefined;
    // Opening an editor is not a configuration edit. Promote it on first input,
    // just like the temporary forms used for discovered inventory tiles.
    manualDeviceDraft ??= { serialNumber: '' };
    renderDevices();
  });

  // Failed staging stays retryable without replacing Homebridge's native Save.
  get('retry-settings').addEventListener('click', () => changed());
  // Discovery may retire a temporary device editor. Allow unfinished numeric
  // input to be discarded explicitly without losing the valid settings draft.
  get('discard-invalid-settings').addEventListener('click', () => {
    invalidFields.clear();
    renderAll();
    get('tab-' + activeTab).focus({ preventScroll: true });
  });

  const guide = {
    // Give the connection wizard this UI's draft, rather than a separate host
    // snapshot. Retain only the successful check status after staging credentials.
    getPluginConfig: async () => structuredClone(configs),
    updatePluginConfig: async (next) => {
      // Roll back the local reference if Homebridge rejects staging, leaving the
      // form open with its input rather than claiming the account was applied.
      const previous = configs;

      configs = next;
      if ((await changed()) !== true) {
        configs = previous;
        accountSession.reconcile();
        updateSaveState();
        throw new Error('Unable to stage account');
      }

      accountSession.acceptSetup();
    },
    request: (route, payload) => route === '/accounts/test' ? accountSession.checkSetup(payload) : homebridge.request(route, payload),
    hideSchemaForm: () => {
      get('settings-form').hidden = true;
      updateSaveState();
    },
    showSchemaForm: () => {
      // Release the temporary connection check before showing the settings again;
      // accepted credentials already live in the account draft, not this UI cache.
      accountSession.discardSetup();
      get('settings-form').hidden = false;
      renderAll();
    },
  };

  homebridge.hideSchemaForm();

  const setup = await startSetup(guide, document);
  // First-time settings open directly in the existing account form. Do this only
  // at startup so cancelling or removing the last account still leaves settings usable.
  if (accounts().length === 0) {
    await setup.open();
  }
  updateSaveState();

  // Each enabled account authenticates and loads inventory through one bounded
  // session. Keep refresh disabled until startup releases its discovery ownership.
  await accountSession.discover(true);
}

if (typeof window !== 'undefined' && window.homebridge !== undefined) {
  // The host supplies its theme, styles and SDK context during this handshake.
  // Starting earlier can lock the iframe to a browser fallback appearance.
  window.homebridge.addEventListener(
    'ready',
    () => {
      startSettings(window.homebridge, window.document).catch(() => {
        window.document.getElementById('settings-status').textContent =
          'Unable to open custom settings. The standard settings form is available below.';
        window.homebridge.showSchemaForm();
        window.homebridge.enableSaveButton?.();
      });
    },
    { once: true },
  );
}
