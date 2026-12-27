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
// Code version 2026.12.27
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
import { createAccountSession, fingerprint, overrideKey } from './accounts.js';
import { CONNECTION_CLASSES, PROVIDER_NAMES, startSetup, setConnectionButtonState } from './main.js';
import { accountCredentials, hasRequiredCredentials } from './credentials.js';
import { parseDurationToSeconds } from './duration.js';

const CAMERA_TYPES = [DEVICE_TYPE.CAMERA, DEVICE_TYPE.DOORBELL, DEVICE_TYPE.FLOODLIGHT];
const CAMERA_TRANSFER = {
  action: 'Transfer this camera to Google Home',
  href: 'https://support.google.com/googlehome/answer/13038234?hl=en',
  detail: ' to enable live video and recording.',
};

// Homebridge exposes no header-content API. Limit this optional integration to
// the modal containing our iframe; inaccessible or changed hosts keep the inline banner.
function brandDialogHeader(document, appearance) {
  let restore = () => {};
  try {
    let source = document.getElementById('project-header');
    let logo = source?.querySelector('.project-logo');
    let heading = source?.querySelector('h1');
    let website = source?.querySelector('.project-website');
    let frame = document.defaultView?.frameElement;
    let modal = frame?.closest('.modal-content');
    let header = modal?.querySelector('.modal-header');
    let title = header?.querySelector('.modal-title');
    if ([logo, heading, website, title].some((element) => element === null || element === undefined) === true) {
      return restore;
    }
    let host = title.ownerDocument;
    let original = [...title.childNodes];
    let brand = host.createElement('span');
    brand.className = 'nest-dialog-brand';
    brand.setAttribute('data-appearance', appearance);
    let image = host.createElement('img');
    image.src = new URL(logo.src, document.baseURI).href;
    image.alt = '';
    image.width = 48;
    image.height = 48;
    let text = host.createElement('span');
    text.className = 'nest-dialog-brand-text';
    let name = host.createElement('span');
    name.className = 'nest-dialog-brand-name';
    name.textContent = heading.textContent;
    let tagline = host.createElement('a');
    tagline.className = 'nest-dialog-brand-tagline';
    tagline.textContent = website.textContent;
    tagline.href = website.href;
    tagline.target = '_blank';
    tagline.rel = 'noopener noreferrer';
    tagline.setAttribute('aria-label', website.getAttribute('aria-label') ?? website.textContent);
    text.append(name, tagline);
    brand.append(image, text);
    let stylesheet = host.createElement('link');
    stylesheet.rel = 'stylesheet';
    stylesheet.href = new URL('./header.css', import.meta.url).href;
    let wasHidden = source.hidden;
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

export async function startSettings(homebridge, document) {
  // Keep the host's Save unavailable until the draft and validation are ready.
  homebridge.disableSaveButton?.();
  let temperatureUnit = homebridge.serverEnv?.env?.temperatureUnits;
  // Homebridge injects these body classes before ready. They describe the
  // visible host theme, including an explicit choice that differs from macOS.
  let classes = document.body?.classList;
  let hostAppearance =
    classes?.contains('dark-mode') === true
      ? 'dark'
      : [...(classes ?? [])].some((name) => name.startsWith('config-ui-x-')) === true
          ? 'light'
          : undefined;
  let systemAppearance = document.defaultView?.matchMedia?.('(prefers-color-scheme: dark)')?.matches === true ? 'dark' : 'light';
  let appearance =
    hostAppearance ??
    (await Promise.resolve()
      .then(() => homebridge.userCurrentLightingMode?.())
      .catch(() => systemAppearance));
  let lightingMode = ['light', 'dark'].includes(appearance) === true ? appearance : systemAppearance;
  document.documentElement?.setAttribute('data-appearance', lightingMode);
  // Define DOM helpers. Labels use textContent so account/configuration text is
  // never interpreted as HTML inside the settings iframe.
  let get = (id) => document.getElementById(id);
  let discoveryAction = get('discover-devices');
  let reducedMotion = document.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)');
  let node = (tag, className, text) => {
    let item = document.createElement(tag);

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

  // A failed capability lookup only hides the optional controls. Preserve all saved preferences.
  let modernCameraKeys = [];
  try {
    if ((await homebridge.request('/camera/supportsHKSV3')) === true) {
      modernCameraKeys.push('modernCamera');
    }
  } catch {
    // Older settings servers may not provide the camera route.
  }

  configs = structuredClone(configs);

  let index = configs.findIndex((entry) => entry.platform === 'NestAccfactory');

  if (index < 0) {
    index = configs.length;
    configs.push({ platform: 'NestAccfactory', name: 'NestAccfactory' });
  }

  let collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
  let homeDefinitions = schema.schema.properties.homes.items.properties;
  let deviceDefinitions = schema.schema.properties.devices.items.properties;
  let block = () => configs[index];
  let accounts = () => block().accounts ?? [];

  // Compare only this plugin's draft. Missing and false account exclusion both mean enabled.
  let settingsSnapshot = () =>
    JSON.stringify({ ...block(), accounts: accounts().map(({ exclude, ...account }) => ({ ...account, exclude: exclude === true })) });
  let savedSnapshot = settingsSnapshot();
  let draftSnapshot = savedSnapshot;
  // Track both sides of each conflict. Discovery may collapse matching identities
  // into one tile, but each saved row must remain individually editable.
  let duplicateKeys = (entries, field) => {
    let seen = new Set();
    let duplicates = new Set();
    for (let entry of entries ?? []) {
      let key = overrideKey(entry[field]);
      if (key !== undefined && key !== '') {
        if (seen.has(key) === true) {
          duplicates.add(key);
        }
        seen.add(key);
      }
    }
    return duplicates;
  };
  let duplicateHomes = duplicateKeys(block().homes, 'name');
  let duplicateDevices = duplicateKeys(block().devices, 'serialNumber');
  let hasDuplicates = () => duplicateHomes.size > 0 || duplicateDevices.size > 0;
  let showConflict = (row, input, field) => {
    let warning = node(
      'p',
      'override-conflict text-danger',
      field === 'name' ? 'Duplicate home name. Rename or remove this entry.' : 'Duplicate serial number. Correct or remove this entry.',
    );
    warning.id = input.id + '-conflict';
    input.setAttribute('aria-errormessage', warning.id);
    row.append(warning);
    row.updateConflict = () => {
      let duplicates = field === 'name' ? duplicateHomes : duplicateDevices;
      let conflict = duplicates.has(overrideKey(input.value));
      warning.hidden = conflict === false;
      input.setAttribute('aria-invalid', String(conflict));
    };
    row.updateConflict();
  };
  // Names and serials can change or collide. Keep unfinished input with
  // its draft object so editing one row never moves another row's errors.
  let invalidFields = new Map();

  // A discovered tile has no stored entry until the first valid edit. Reuse
  // its temporary draft when reopening an editor with unfinished input.
  function tileDraft(tab, field, value) {
    for (let [entry, fields] of invalidFields) {
      if (fields.values().next().value.tab === tab && overrideKey(entry[field]) === overrideKey(value)) {
        return entry;
      }
    }
    return { [field]: value };
  }

  let writing = false;
  let reviewSetting = undefined;
  get('review-setting').addEventListener('click', () => reviewSetting?.());

  // Keep credential validation in the shared parser. Only the field to focus
  // leaves this check, never a submitted value or backend error.
  function invalidAccountField(account) {
    if (PROVIDER_NAMES.has(account.type) === false) {
      return;
    }
    if (typeof account.name !== 'string' || account.name.trim() === '') {
      return 'name';
    }
    try {
      accountCredentials(account.type, account);
    } catch (error) {
      if (account.type === ACCOUNT_TYPE.NEST) {
        return 'access_token';
      }
      if (account.type === ACCOUNT_TYPE.GOOGLE) {
        let url = account.issueToken?.trim?.() ?? '';
        return error.code === 'ERR_INVALID_URL' || url === '' || /[\r\n]/u.test(url) === true ? 'issueToken' : 'cookie';
      }
      try {
        accountCredentials(account.type, { refreshToken: account.refreshToken });
        return 'deviceId';
      } catch {
        return 'refreshToken';
      }
    }
  }

  let firstInvalidAccount = () => accounts().findIndex((account) => invalidAccountField(account) !== undefined);
  let invalidAccountIndex = firstInvalidAccount();

  function invalidHotWaterRange() {
    return block().devices?.find((device) => {
      if (device.hotwaterMinTemp === undefined && device.hotwaterMaxTemp === undefined) {
        return false;
      }
      let identity = accountState.devices.get(overrideKey(device.serialNumber));
      if (identity?.capabilities?.hotWaterTemperature === false || (identity !== undefined && identity.type !== DEVICE_TYPE.HEATLINK)) {
        return false;
      }
      // Match the half-degree steps and defaults used by Heat Link.
      let minimum = String(device.hotwaterMinTemp ?? '').trim() || HOTWATER_MIN_TEMPERATURE;
      let maximum = String(device.hotwaterMaxTemp ?? '').trim() || HOTWATER_MAX_TEMPERATURE;
      return (Math.round(Number(minimum) * 2) < Math.round(Number(maximum) * 2)) === false;
    });
  }

  // Save can be blocked by an editor that has since been closed. Resolve the
  // target again on click so navigation always uses the current inventory.
  let updateSaveState = () => {
    let invalid = [...get('settings-form').querySelectorAll('input,select')].find((input) => input.validity?.valid === false);
    let range = invalidHotWaterRange();
    let problem = '';
    reviewSetting = undefined;
    if (get('settings-form').hidden === true) {
      problem = 'Add the account or cancel setup to enable Save.';
    } else if (invalidAccountIndex >= 0) {
      problem = 'Complete the account name and valid sign-in fields before saving.';
      reviewSetting = () => reviewAccount(invalidAccountIndex);
    } else if (hasDuplicates() === true) {
      problem = [
        duplicateHomes.size > 0 ? 'Duplicate home names in Homes.' : '',
        duplicateDevices.size > 0 ? 'Duplicate device serial numbers in Devices.' : '',
        'Correct or remove the duplicate entries before saving.',
      ]
        .filter((message) => message !== '')
        .join(' ');
      reviewSetting = () => reviewIdentity(duplicateHomes.size > 0 ? 'homes' : 'devices', true);
    } else if ((block().homes ?? []).some((home) => typeof home.name !== 'string' || home.name.trim() === '')) {
      problem = 'Complete the home names before saving.';
      reviewSetting = () => reviewIdentity('homes', false);
    } else if ((block().devices ?? []).some((device) => typeof device.serialNumber !== 'string' || device.serialNumber.trim() === '')) {
      problem = 'Complete the device serial numbers before saving.';
      reviewSetting = () => reviewIdentity('devices', false);
    } else if (invalidFields.size > 0) {
      let [scope, fields] = invalidFields.entries().next().value;
      let [key, { label, tab }] = fields.entries().next().value;
      let id = overrideKey(tab === 'devices' ? scope.serialNumber : scope.name);
      let device = accountState.devices.get(id);
      let location =
        tab === 'devices' ? (device?.name ?? 'Devices') : tab === 'options' ? 'Options' : (accountState.homes.get(id)?.name ?? id);
      problem = 'Check “' + label + '” in ' + (location || 'Homes') + ' before saving.';
      let homeAvailable = accountState.homes.has(id) || scope === manualDraft.homes || block().homes?.includes(scope) === true;
      if (tab === 'options' || (tab === 'devices' ? device !== undefined : homeAvailable)) {
        reviewSetting = () => reviewField(tab, id, key, scope);
      } else {
        problem += ' Refresh discovery or discard invalid input.';
      }
    } else if (range !== undefined) {
      let id = overrideKey(range.serialNumber);
      let key = range.hotwaterMinTemp === undefined ? 'hotwaterMaxTemp' : 'hotwaterMinTemp';
      problem = 'Minimum hot water temperature must be lower than the maximum for ' + (accountState.devices.get(id)?.name ?? id) + '.';
      reviewSetting = () => reviewField('devices', id, key, range);
    } else if (invalid !== undefined) {
      problem = 'Correct invalid settings before saving.';
      reviewSetting = () => focusProblem(invalid);
    } else if (writeFailed === true) {
      problem = 'Unable to stage settings. Retry your changes before saving.';
    }
    get('save-status').textContent = problem;
    get('review-setting').hidden = reviewSetting === undefined;
    get('discard-invalid-settings').hidden = invalidFields.size === 0;
    get('retry-settings').hidden = writeFailed !== true;
    get('retry-settings').disabled = writing === true;
    if (settingsClosed === false && writing === false && problem === '' && draftSnapshot !== savedSnapshot) {
      homebridge.enableSaveButton?.();
    } else {
      homebridge.disableSaveButton?.();
    }
  };

  // Coalesce edits while the host stages the previous draft.
  let writes = Promise.resolve(true);
  let queuedDraft = undefined;
  let writeFailed = false;
  let fieldNumber = 0;
  let settingsClosed = false;
  let ffmpegResult = undefined;
  let ffmpegChecking = false;
  let ffmpegRequest = 0;
  let ffmpegControls = undefined;
  // Progress may arrive out of order across parallel checks or settings windows.
  let pendingChecks = new Map();
  let accountProgress = ({ data }) => pendingChecks.get(data?.checkId)?.(data);
  homebridge.addEventListener?.('account-progress', accountProgress);
  let accountSession = createAccountSession({
    request: async (route, payload, onProgress) => {
      if (onProgress === undefined || typeof homebridge.addEventListener !== 'function') {
        return homebridge.request(route, payload);
      }
      // getRandomValues also works when Homebridge is served over local HTTP.
      let checkId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
      pendingChecks.set(checkId, onProgress);
      try {
        return await homebridge.request(route, { ...payload, checkId });
      } finally {
        pendingChecks.delete(checkId);
      }
    },
    accounts,
    deviceOverrides: () => block().devices ?? [],
    onChange: renderAccountSession,
  });
  let accountState = accountSession.snapshot;
  // Discovered tiles use normalised keys. Unmatched devices use the saved
  // override itself so editing a serial number keeps the same row selected.
  let selection = {};
  let manualDraft = {};
  let homeTiles = new Map();
  let unmatchedInventory = [];
  let unmatchedTiles = new Map();
  let galleryTiles = new Map();
  let deviceGroups = new Map();
  // Keep all three breakpoints aligned with the card grid in style.css.
  let deviceLayout = document.defaultView?.matchMedia?.('(max-width: 700px)');
  let wideLayout = document.defaultView?.matchMedia?.('(min-width: 900px)');
  wideLayout?.addEventListener('change', positionEditors);
  let singleColumnLayout = document.defaultView?.matchMedia?.('(max-width: 420px)');
  singleColumnLayout?.addEventListener('change', positionEditors);
  deviceLayout?.addEventListener('change', positionEditors);
  let restoreHeader = brandDialogHeader(document, lightingMode);
  document.defaultView?.addEventListener?.(
    'pagehide',
    () => {
      settingsClosed = true;
      homebridge.removeEventListener?.('account-progress', accountProgress);
      pendingChecks.clear();
      accountSession.close();
      restoreHeader();
      homebridge.disableSaveButton?.();
      wideLayout?.removeEventListener('change', positionEditors);
      deviceLayout?.removeEventListener('change', positionEditors);
      singleColumnLayout?.removeEventListener('change', positionEditors);
    },
    { once: true },
  );
  let accountEditor = get('manual-account-editor');
  let accountEditorHost = accountEditor.parentElement ?? get('accounts-settings');
  let editingAccount = undefined;
  let selectedAccount = undefined;
  let accountInventory = [];
  let accountTiles = new Map();
  let closeAccountEditor = undefined;

  // Tabs only change presentation; they never stage configuration edits. Keep
  // native buttons and roving focus for keyboard and screen-reader navigation.
  let tabs = ['accounts', 'homes', 'devices', 'options'];
  let activeTab = 'accounts';
  let selectTab = (key, userNavigation = false) => {
    // Navigation closes the transient home/device selection, preserving every
    // staged override.
    if (userNavigation === true && key !== activeTab && (selection.homes !== undefined || selection.devices !== undefined)) {
      selection = {};
      renderInventory();
    }
    activeTab = key;
    for (let tab of tabs) {
      let selected = tab === key;
      get('tab-' + tab).setAttribute('aria-selected', String(selected));
      get('tab-' + tab).tabIndex = selected === true ? 0 : -1;
      get(tab + '-settings').hidden = selected === false;
    }
    homebridge.fixScrollHeight?.();
  };
  for (let [index, key] of tabs.entries()) {
    let tab = get('tab-' + key);
    tab.addEventListener('click', () => selectTab(key, true));
    tab.addEventListener('keydown', (event) => {
      let next = {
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

  function focusProblem(input) {
    if (input === undefined || input === null) {
      return;
    }
    for (let tab of tabs) {
      if (tab !== activeTab && get(tab + '-settings').contains(input) === true) {
        selectTab(tab);
        break;
      }
    }
    for (let parent = input.parentElement; parent !== null && parent !== undefined; parent = parent.parentElement) {
      if (parent.tagName === 'DETAILS') {
        parent.open = true;
      }
    }
    input.focus({ preventScroll: true });
    input.scrollIntoView({ behavior: reducedMotion?.matches === true ? 'instant' : 'smooth', block: 'center' });
  }

  function reviewAccount(index) {
    selectTab('accounts');
    if (editingAccount !== index) {
      selectAccount(index);
    }
    let key = invalidAccountField(accounts()[index]);
    let field = [...accountEditor.querySelectorAll('.field')].find((entry) => entry.getAttribute('data-option') === key);
    focusProblem(field?.querySelector('input'));
  }

  function reviewIdentity(tab, duplicate) {
    selectTab(tab);
    selection[tab] = undefined;
    renderInventory(tab);
    let key = tab === 'homes' ? 'name' : 'serialNumber';
    let fields = [...get(tab + '-list').querySelectorAll('.field')];
    let input = fields
      .filter((entry) => entry.getAttribute('data-option') === key)
      .map((entry) => entry.querySelector('input'))
      .find((item) => (duplicate === true ? item.getAttribute('aria-invalid') === 'true' : item.value.trim() === ''));
    focusProblem(input);
  }

  function reviewField(tab, id, key, scope) {
    selectTab(tab);
    let root = get('options-fields');
    if (tab !== 'options') {
      selection[tab] = accountState[tab].has(id) === true ? id : undefined;
      if (tab === 'devices') {
        if (selection.devices === undefined) {
          selection.devices = scope;
          get('unmatched-overrides').open = true;
        }
        // A validation error may belong to a device in a collapsed home.
        let group = galleryTiles.get(id)?.grid.parentElement;
        if (group !== undefined) {
          group.open = true;
        }
      }
      renderInventory(tab);
      root = [...get(tab + '-list').children].find((row) => row.settingScope === scope);
    }
    let field = [...(root?.querySelectorAll('.field') ?? [])].find((entry) => entry.getAttribute('data-option') === key);
    focusProblem(field?.querySelector('input,select'));
  }

  // Keep one active write and the latest waiting draft. Homebridge owns Save.
  let changed = (identityEdited = false) => {
    // Discovered tiles already enforce uniqueness. Recheck manual edits and removals
    // without scanning all overrides when typing unrelated settings.
    if (identityEdited === true || hasDuplicates() === true) {
      duplicateHomes = duplicateKeys(block().homes, 'name');
      duplicateDevices = duplicateKeys(block().devices, 'serialNumber');
      for (let list of [get('homes-list'), get('devices-list')]) {
        for (let row of list.children) {
          row.updateConflict?.();
        }
      }
    }
    get('open-connection').disabled = accountState.busy === true || hasDuplicates() === true;
    if (hasDuplicates() === true || invalidHotWaterRange() !== undefined) {
      updateSaveState();
      return Promise.resolve(false);
    }
    let snapshot = settingsSnapshot();
    if (snapshot !== draftSnapshot || writeFailed === true) {
      draftSnapshot = snapshot;
      queuedDraft = structuredClone(configs);
      if (writing === false) {
        writing = true;
        writes = Promise.resolve().then(async () => {
          while (queuedDraft !== undefined) {
            let next = queuedDraft;
            queuedDraft = undefined;
            try {
              await homebridge.updatePluginConfig(next);
              writeFailed = false;
            } catch {
              writeFailed = true;
            }
          }
          writing = false;
          updateSaveState();
          return writeFailed !== true;
        });
      }
    }
    updateSaveState();
    return writes;
  };

  // Only account edits can invalidate verification or discovery. A field edit
  // identifies the existing row; additions, removals and toggles rebuild it.
  function accountChanged(editedIndex) {
    invalidAccountIndex = firstInvalidAccount();
    accountSession.reconcile(editedIndex);
    return changed();
  }

  // Generated JSON descriptions distinguish virtual accessories and shared names.
  // Keep this formatting separate from the name reported by the device itself.
  let deviceTypeLabel = (type) =>
    ({
      [DEVICE_TYPE.HOMEAWAY]: 'Home/Away',
      [DEVICE_TYPE.HEATLINK]: 'Heat Link',
      [DEVICE_TYPE.TEMPSENSOR]: 'Temperature sensor',
      [DEVICE_TYPE.FLOODLIGHT]: 'Floodlight camera',
    }[type] ?? type);

  // Define form controls. Buttons do not submit the surrounding Homebridge form.
  let button = (label, handler, primary = false) => {
    let item = node('button', primary === true ? 'btn btn-primary' : 'btn btn-secondary', label);

    item.type = 'button';

    item.addEventListener('click', handler);

    return item;
  };

  // Reserve × for closing an editor. Removal keeps its own accessible
  // label and the same action whether shown on a tile or a manual row.
  let removeButton = (handler) => {
    let remove = button('', handler);
    remove.className = 'icon-button remove-action';
    return remove;
  };

  let closeButton = (kind, handler) => {
    let close = button('×', handler);
    close.className += ' icon-button close-' + kind + '-settings';
    close.title = 'Close ' + kind + ' settings';
    close.setAttribute('aria-label', close.title);
    return close;
  };

  // All galleries use the same accessible tile and sibling removal control.
  // Callers retain selection, removal and identity rules; returned nodes stay
  // stable while status and configuration changes update their presentation.
  let tileCard = (grid, tile, artwork, remove, removeClass, removeLabel) => {
    let card = node('div', 'device-tile-card');
    let icon = node(artwork === 'account' ? 'span' : 'img', 'device-art');
    icon.setAttribute('data-artwork', artwork);
    if (artwork !== 'account') {
      icon.src = 'icons/' + artwork + '.png';
      icon.alt = '';
      icon.width = 80;
      icon.height = 80;
    }
    let name = node('span', 'device-tile-name');
    tile.append(icon, name);
    remove.className += ' ' + removeClass;
    remove.setAttribute('aria-label', removeLabel);
    remove.title = removeLabel;
    card.append(tile, remove);
    let index = grid.children.length;
    grid.append(card);
    return { tile, card, grid, index, icon, name, remove };
  };

  // An explicit value stays an override even when it matches today's default.
  let overrideSource = (wrapper, input, kind, source, inherited) => {
    let classes = wrapper.className;
    let showSource = (usingDefault) => {
      wrapper.className = classes + (usingDefault === true ? ' inherited-setting' : ' overridden-setting');
      wrapper.title = usingDefault === true ? 'Using ' + source : kind === 'home' ? 'Home override' : 'Device override';
      input.setAttribute('aria-description', wrapper.title);
    };
    showSource(inherited);
    return showSource;
  };

  function inclusionState(excluded, home, identity) {
    if (identity?.type === DEVICE_TYPE.WEATHER) {
      let key = overrideKey(identity.homeName);
      if (key === undefined || key === '') {
        return { disabled: true, requirement: 'Refresh discovery to identify the home for this weather station.' };
      }
      if (duplicateHomes.has(key) === true) {
        return { disabled: true, requirement: 'Resolve the duplicate home settings before changing this weather station.' };
      }
      if (home?.weather !== true) {
        return { disabled: true };
      }
    }
    return { disabled: (excluded ?? home?.exclude ?? block().options?.exclude) === true };
  }

  function updateTileInclusion(tile, excluded, home, identity) {
    let { disabled, requirement } = inclusionState(excluded, home, identity);
    tile.title = requirement !== undefined ? 'Disabled. ' + requirement : disabled === true ? 'Disabled' : 'Enabled';
    tile.setAttribute('aria-description', tile.title);
    tile.setAttribute('data-excluded', String(disabled));
  }

  // Header switches present the positive inclusion state while configuration
  // retains its existing exclude key. Merely displaying inheritance never writes it.
  let inclusionControl = (kind, name, excluded, home, update, identity) => {
    let { disabled, requirement } = inclusionState(excluded, home, identity);
    let control = node('div', 'editor-inclusion');
    let source =
      home?.exclude !== undefined ? 'home setting' : block().options?.exclude !== undefined ? 'global default' : 'built-in default';
    control.setAttribute('data-option', 'exclude');
    let caption = node('label', 'editor-enabled');
    let input = node('input');
    let id = 'inclusion-' + ++fieldNumber;
    input.id = id;
    input.type = 'checkbox';
    input.disabled = requirement !== undefined;
    input.checked = disabled === false;
    input.setAttribute('role', 'switch');
    input.setAttribute('aria-label', 'Enable ' + kind + (typeof name === 'string' && name.trim() !== '' ? ' ' + name : ''));
    caption.htmlFor = id;
    let status = node('span', undefined, input.checked === true ? 'Enabled' : 'Disabled');
    caption.append(input, status);
    control.append(caption);
    let showSource = overrideSource(control, input, kind, source, excluded === undefined);
    let weather = identity?.type === DEVICE_TYPE.WEATHER;
    let help = node(
      'p',
      requirement === undefined ? 'editor-inclusion-help' : 'form-text',
      requirement ??
        (weather === true
          ? 'Enabling this device also turns on Weather station for this home.'
          : schema.schema.properties[kind === 'home' ? 'homes' : 'devices'].items.properties.exclude.description),
    );
    if (weather === true && requirement === undefined) {
      input.title = help.textContent;
    }
    help.id = id + '-help';
    input.setAttribute('aria-describedby', help.id);
    input.addEventListener('change', () => {
      if (input.disabled === true) {
        return;
      }
      status.textContent = input.checked === true ? 'Enabled' : 'Disabled';
      showSource(false);
      update(input.checked !== true);
    });
    return { control, help };
  };

  // Shared rendering follows schema types, limits and defaults. Rendering a
  // default does not write it into the draft; changes store an explicit value.
  let field = (parent, key, label, definition, value, set) => {
    let fieldClasses =
      'field setting-row' + (definition.type === 'string' && Array.isArray(definition.enum) !== true ? ' setting-row-wide' : '');
    let wrapper = node('div', fieldClasses);
    wrapper.setAttribute('data-option', key);
    let id = 'setting-' + ++fieldNumber;
    let row = parent.closest('.override-row');
    let scope = row?.settingScope ?? 'options';
    let tab = row?.settingTab ?? 'options';
    let caption = node('label', 'setting-label', label);
    caption.htmlFor = id;
    let input = undefined;

    let numeric = ['number', 'integer'].includes(definition.type);
    let choices = Array.isArray(definition.enum);
    if (definition.type === 'boolean') {
      // Native checkbox state gives switches keyboard support without saving inherited defaults.
      input = node('input');
      input.type = 'checkbox';
      input.checked = typeof value === 'boolean' ? value : definition.default === true;
      input.setAttribute('role', 'switch');
    } else if (choices === true) {
      input = node('select');
      for (let [index, entry] of definition.enum.entries()) {
        let item = node('option', undefined, definition.enumNames?.[index] ?? entry);
        item.value = entry;
        input.append(item);
      }
    } else {
      input = node('input');
      input.type = numeric === true ? 'number' : 'text';
      input.autocomplete = 'off';
      if (/token|cookie/i.test(key) === true) {
        input.spellcheck = false;
        input.autocapitalize = 'off';
      }
      if (numeric === true) {
        input.step = definition.type === 'integer' ? '1' : (definition.multipleOf ?? 'any');
        if (definition.default !== undefined) {
          // Native steppers use the value, not the placeholder. Clearing removes
          // the override; restore the displayed default without staging an edit.
          input.placeholder = String(definition.default);
          let restoreDefault = () => {
            if (input.value === '' && input.validity?.valid !== false) {
              input.value = definition.default;
            }
          };
          input.addEventListener('blur', restoreDefault);
          // A cleared field can be stepped again before it loses focus.
          input.addEventListener('pointerdown', restoreDefault);
          input.addEventListener('keydown', (event) => {
            if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
              restoreDefault();
            }
          });
        }
      }
      if (definition.minimum !== undefined) {
        input.min = definition.minimum;
      }
      if (definition.maximum !== undefined) {
        input.max = definition.maximum;
      }
    }
    if (definition.type !== 'boolean') {
      input.value = value ?? definition.default ?? '';
    }

    input.id = id;
    let unfinished = invalidFields.get(scope)?.get(key);
    if (unfinished !== undefined) {
      input.value = unfinished.value;
      input.setCustomValidity(unfinished.message);
    }
    let details = node('div', 'setting-description');
    details.append(caption);
    if (typeof definition.description === 'string' && definition.description !== '') {
      let help = node('p', 'form-text', definition.description);
      help.id = id + '-description';
      input.setAttribute('aria-describedby', help.id);
      details.append(help);
    }
    wrapper.append(details, input);
    let showSource = undefined;
    if (definition.inherited !== undefined) {
      let kind = tab === 'homes' ? 'home' : 'device';
      let global = kind === 'device' && optionDefinitions[key] !== undefined ? block().options?.[key] : undefined;
      let source = global !== undefined ? 'global default' : 'built-in default';
      showSource = overrideSource(wrapper, input, kind, source, definition.inherited);
    }

    let updateField = () => {
      if (input.disabled === true) {
        return;
      }
      if (choices === true && definition.enum.some((entry) => String(entry) === input.value) !== true) {
        return;
      }
      if (numeric === true) {
        input.setCustomValidity('');
        if (input.validity?.valid === false) {
          if (invalidFields.has(scope) === false) {
            invalidFields.set(scope, new Map());
          }
          invalidFields.get(scope).set(key, {
            tab,
            label,
            value: input.value,
            message: input.validationMessage || 'Enter a valid number.',
          });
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
            : numeric === true
              ? Number(input.value)
              : input.value;

      set(next);
      if (key === 'modernCamera' || key === 'maxStreams') {
        updateCameraOptions(parent, next === true);
      }
      showSource?.(next === undefined);
    };
    input.addEventListener('change', updateField);
    // Text and number edits update the draft while typing, so Save need not wait for blur.
    if (definition.type !== 'boolean' && choices !== true) {
      input.addEventListener('input', updateField);
    }

    parent.append(wrapper);
    if (key === 'ffmpegHWAccel') {
      updateCameraOptions(parent);
    }

    return input;
  };

  let setValue = (object, key, value) => {
    // Deleting an unset override preserves inheritance and existing runtime defaults.
    if (value === undefined) {
      delete object[key];
    } else {
      object[key] = value;
    }
  };

  let writeOption = (key, value) => {
    block().options ??= {};
    setValue(block().options, key, value);
    changed();
    // Shared defaults affect the corresponding device override controls.
    if (Object.hasOwn(deviceDefinitions, key) === true) {
      renderInventory(key === 'exclude' ? 'all' : 'devices');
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
  let optionDefinitions = schema.schema.properties.options.properties;
  // Device controls reuse global labels and help unless they supply their own.
  let optionEntries = new Map(
    schema.layout.find((section) => section.title === 'Options').items.map((entry) => [entry.key.slice(8), entry]),
  );

  if (modernCameraKeys.length > 0) {
    optionEntries.set('modernCamera', { key: 'options.modernCamera', ...optionDefinitions.modernCamera });
  }

  // The Modern HomeKit switch already reflects inheritance.
  function updateCameraOptions(parent, enablingHKSV3 = false) {
    let rows = [...parent.querySelectorAll('.setting-row')];
    let modern = rows.find((row) => row.getAttribute('data-option') === 'modernCamera');
    let hevc = modern?.querySelector('input').checked === true;
    let viewers = rows.find((entry) => entry.getAttribute('data-option') === 'maxStreams');
    if (viewers !== undefined) {
      // Keep an unfinished edit reachable while it blocks Save.
      viewers.hidden = hevc === true && viewers.querySelector('input').validity?.valid !== false;
    }
    let row = rows.find((entry) => entry.getAttribute('data-option') === 'ffmpegHWAccel');
    if (row === undefined) {
      return;
    }
    let available = hevc === true ? ffmpegResult?.hardwareHEVC : ffmpegResult?.hardware;
    let unavailable = ffmpegResult?.status === 'ready' && available === false;
    let hardware = row.querySelector('input');
    hardware.disabled = unavailable;
    let device = parent.closest('.override-row')?.settingScope;
    let preference = device?.ffmpegHWAccel ?? block().options?.ffmpegHWAccel;
    if (preference === undefined) {
      // Reflect the runtime default without creating an override on render or discovery.
      hardware.checked = hevc === true && unavailable === false;
    } else if (enablingHKSV3 === true && unavailable === false && hardware.checked === false) {
      // Only a user enabling HKSV3 should change an explicit preference in this editor.
      hardware.checked = true;
      hardware.dispatchEvent(new Event('change'));
    }
    let help = device === undefined ? optionEntries.get('ffmpegHWAccel') : deviceDefinitions.ffmpegHWAccel;
    row.querySelector('.form-text').textContent =
      unavailable === true ? 'Hardware encoding is not available on this system' : help.description;
  }

  function updateFFmpegStatus() {
    if (ffmpegControls !== undefined) {
      let { check, message } = ffmpegControls;
      check.disabled = ffmpegChecking === true;
      // Reuse the account-check button styling for progress and outcome glyphs.
      let state = ffmpegResult === undefined ? 'idle' : ({ ready: 'success', timeout: 'timeout' }[ffmpegResult.status] ?? 'failed');
      check.setAttribute('data-connection-state', ffmpegChecking === true ? 'pending' : state);
      check.setAttribute('aria-busy', String(ffmpegChecking === true));
      check.textContent = ffmpegChecking === true ? 'Checking…' : 'Check FFmpeg';
      message.textContent = '';
      message.className = 'ffmpeg-check-status';
      if (ffmpegChecking === true) {
        message.textContent = 'Checking FFmpeg on your Homebridge host…';
      } else if (ffmpegResult !== undefined) {
        let version = ffmpegResult.version;
        message.className += ffmpegResult.status === 'ready' ? ' ffmpeg-check-ready' : ' ffmpeg-check-error';
        if (ffmpegResult.status === 'ready') {
          message.textContent = 'FFmpeg ' + version + ' is ready';
        } else if (ffmpegResult.status === 'unavailable') {
          message.textContent = 'FFmpeg was not found or could not run — check the path and permissions on your Homebridge host';
        } else if (ffmpegResult.status === 'unsupported') {
          message.textContent =
            typeof version === 'string' && version.localeCompare(ffmpegResult.requiredVersion, undefined, { numeric: true }) < 0
              ? 'FFmpeg ' + version + ' found — version ' + ffmpegResult.requiredVersion + ' or newer is required'
              : 'FFmpeg ' + version + ' is missing required features: ' + ffmpegResult.missing.join(', ');
        } else {
          message.textContent =
            ffmpegResult.status === 'timeout'
              ? 'FFmpeg did not respond in time — try checking again'
              : 'Unable to check FFmpeg — try again';
        }
      }
      message.hidden = message.textContent === '';
    }
    // Update both global and open camera controls without recreating their
    // editors, changing saved values or disturbing focus.
    for (let host of [get('options-fields'), get('devices-list')]) {
      for (let row of host.querySelectorAll('.setting-row')) {
        if (row.getAttribute('data-option') === 'ffmpegHWAccel') {
          updateCameraOptions(row.parentElement);
        }
      }
    }
  }

  async function checkFFmpeg() {
    if (ffmpegChecking === true) {
      return;
    }
    let path = block().options?.ffmpegPath?.trim() ?? '';
    let request = ++ffmpegRequest;
    ffmpegChecking = true;
    ffmpegResult = undefined;
    updateFFmpegStatus();
    try {
      let result = await homebridge.request('/ffmpeg/check', modernCameraKeys.length > 0 ? { path, hevc: true } : { path });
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

  function optionField(parent, entry) {
    let key = entry.key.slice('options.'.length);
    let definition = { ...optionDefinitions[key], description: entry.description ?? optionDefinitions[key].description };
    return field(parent, key, entry.title, definition, block().options?.[key], (value) => writeOption(key, value));
  }

  function renderOptions() {
    // Reuse schema labels, limits and defaults without inserting untouched
    // defaults into the saved configuration.
    get('global-device-settings').replaceChildren();
    get('options-fields').replaceChildren();
    let deviceSettings = schema.layout.find((section) => section.title === 'Device Settings');
    for (let group of deviceSettings.items) {
      let entries = (group.type === 'fieldset' ? group.items : [group]).filter((entry) => entry.key?.startsWith('options.') === true);
      if (entries.length === 0) {
        continue;
      }
      let parent = get('global-device-settings');
      if (group.type === 'fieldset') {
        let section = node('section', 'global-settings-group');
        let heading = node('h4', undefined, group.title);
        heading.id = 'global-defaults-' + group.title.toLowerCase().replaceAll(' ', '-');
        section.setAttribute('aria-labelledby', heading.id);
        section.append(heading);
        parent.append(section);
        parent = section;
      }
      for (let entry of entries) {
        optionField(parent, entry);
      }
    }

    // Schema definitions retain limits, defaults and presentation across editors.
    for (let [title, icon, keys] of [
      [
        'Video Processing and Streaming',
        'streaming',
        ['ffmpegPath', 'maxStreams', ...modernCameraKeys, 'ffmpegHWAccel'],
      ],
      ['Diagnostics and Troubleshooting', 'logging', ['debug', 'ffmpegDebug', 'supportDump']],
    ]) {
      let section = node('section', 'options-group options-group-' + icon);
      let heading = node('h3', 'options-group-heading', title);
      heading.id = 'options-' + icon + '-heading';
      section.setAttribute('aria-labelledby', heading.id);
      let card = node('div', 'options-card');
      section.append(heading);
      section.append(card);
      get('options-fields').append(section);
      for (let key of keys) {
        let input = optionField(card, optionEntries.get(key));
        if (key === 'ffmpegPath') {
          let row = input.parentElement;
          let controls = node('div', 'ffmpeg-check-controls');
          let check = button('Check FFmpeg', checkFFmpeg);
          check.className = 'btn btn-secondary';
          controls.append(input, check);
          let message = node('p', 'ffmpeg-check-status');
          message.setAttribute('role', 'status');
          message.setAttribute('aria-live', 'polite');
          row.append(controls, message);
          ffmpegControls = { check, message };
        }
      }
    }
    updateFFmpegStatus();
  }

  // Use the first matching override, just as the runtime does. Keep duplicate
  // rows in the editor so both entries can still be corrected.
  function firstOverrides(entries, field) {
    let overrides = new Map();
    for (let entry of entries ?? []) {
      let key = overrideKey(entry[field]);
      if (key !== undefined && key !== '' && overrides.has(key) === false) {
        overrides.set(key, entry);
      }
    }
    return overrides;
  }

  function updateOverrideTiles(tiles, entries, field, selected, duplicates, homes) {
    let overrides = firstOverrides(entries, field);
    for (let [key, { tile, state, remove }] of tiles) {
      let entry = overrides.get(key);
      let identity = homes === undefined ? undefined : accountState.devices.get(key);
      let home = homes?.get(overrideKey(identity?.homeName));
      updateTileInclusion(tile, entry?.exclude, home, identity);
      let custom = entry !== undefined && Object.keys(entry).some((name) => name !== field && name !== 'name');
      tile.className = 'device-tile' + (custom === true ? ' custom-settings' : '');
      tile.setAttribute('aria-pressed', String(selected === key));
      tile.setAttribute('aria-expanded', String(selected === key));
      state.textContent = custom === true ? 'Custom settings' : 'Default settings';
      remove.hidden = entry === undefined || selected === key || duplicates.has(key);
    }
    return overrides;
  }

  // Resolve by object at removal time. Draft promotion and other edits can
  // change array indexes while the editor remains open.
  function removeOverride(tab, entry) {
    if (entry === undefined) {
      return;
    }
    if (manualDraft[tab] === entry) {
      manualDraft[tab] = undefined;
    } else {
      let index = block()[tab]?.indexOf(entry);
      if (index === undefined || index < 0) {
        return;
      }
      block()[tab].splice(index, 1);
    }
    invalidFields.delete(entry);
    if (selection.devices === entry) {
      selection.devices = undefined;
    }
    changed();
    renderInventory(tab === 'homes' ? 'all' : 'devices');
  }

  // Most device icons use the lower-case device type. The inventory only
  // accepts known types, and thermostat artwork follows Homebridge units.
  let deviceArtwork = {
    [DEVICE_TYPE.THERMOSTAT]: temperatureUnit === 'f' ? 'thermostat-f' : 'thermostat-c',
    [DEVICE_TYPE.FLOODLIGHT]: 'floodlight',
    [DEVICE_TYPE.TEMPSENSOR]: 'sensor',
  };

  function deviceWarning(identity) {
    if (CAMERA_TYPES.includes(identity.type) === true && identity.capabilities?.webrtc === false) {
      return CAMERA_TRANSFER;
    }
  }

  function selectTile(tab, key) {
    selection[tab] = selection[tab] === key ? undefined : key;
    renderInventory(tab);
  }

  function closeTile(tab) {
    let key = selection[tab];
    let tiles = tab === 'homes' ? homeTiles : typeof key === 'object' ? unmatchedTiles : galleryTiles;
    selection[tab] = undefined;
    renderInventory(tab);
    tiles.get(key)?.tile.focus({ preventScroll: true });
  }

  function overrideTile(grid, tab, identity, artwork) {
    let home = tab === 'homes';
    let field = home === true ? 'name' : 'serialNumber';
    let key = overrideKey(identity[field]);
    let tile = button('', () => selectTile(tab, key));
    tile.setAttribute('aria-controls', tab + '-list');
    let remove = removeButton(() => {
      removeOverride(tab, block()[tab]?.find((entry) => overrideKey(entry[field]) === key));
      tile.focus({ preventScroll: true });
    });
    let record = tileCard(
      grid,
      tile,
      artwork,
      remove,
      home === true ? 'remove-home-tile-override' : 'remove-tile-override',
      (home === true ? 'Remove override for home ' : 'Remove configuration override for ') + identity.name,
    );
    record.name.textContent = identity.name;
    if (home === false) {
      let details = node('span', 'device-tile-details');
      details.append(record.name, node('span', 'device-meta', deviceTypeLabel(identity.type)));
      tile.append(details);
    }
    record.state = node('span', 'device-tile-state');
    tile.append(record.state);
    return record;
  }

  // Drafts, saved overrides and duplicate rows use the same editor lifecycle.
  // Keep duplicates editable even when discovery groups them under one tile.
  function overrideRows(tab, overrides) {
    let home = tab === 'homes';
    let field = home === true ? 'name' : 'serialNumber';
    let selectedKey = selection[tab];
    let entries = [...(block()[tab] ?? [])];
    if (manualDraft[tab] !== undefined) {
      entries.push(manualDraft[tab]);
    }
    if (typeof selectedKey === 'string' && overrides.has(selectedKey) === false) {
      entries.push(tileDraft(tab, field, accountState[tab].get(selectedKey)[field]));
    }

    let rows = [];
    for (let entry of entries) {
      let key = overrideKey(entry[field]);
      let selected = selectedKey === entry || (selectedKey !== undefined && selectedKey === key);
      let duplicate = (home === true ? duplicateHomes : duplicateDevices).has(key);
      let inGallery = home === true ? accountState.homes.has(key) : accountState.available;
      let hidden =
        selectedKey !== undefined ? selected === false : Boolean(key) && (inGallery === true || accountState.discovering === true);
      if (hidden === true && duplicate === false) {
        continue;
      }
      let kind = home === true ? 'home' : 'device';
      let row = node('article', 'override-row' + (selected === true ? ' selected-' + kind : ''));
      row.settingTab = tab;
      row.settingScope = entry;
      row.setAttribute('aria-label', home === true ? 'Home settings' : 'Device settings');
      let actions = node('div', 'override-actions');
      let remove = removeButton(() => {
        if (home === false && typeof selection.devices === 'string') {
          selection.devices = undefined;
        }
        removeOverride(tab, entry);
      });
      if (home === false) {
        row.tabIndex = -1;
        remove.className += ' remove-device-override';
      }
      remove.title = 'Remove ' + kind + ' override';
      remove.setAttribute('aria-label', remove.title);
      remove.hidden = selected === true && duplicate === false;
      actions.append(remove);
      row.append(actions);

      // A tile only becomes a saved override on its first valid edit.
      let set = (key, value) => {
        let saved = (block()[tab] ??= []);
        if (saved.includes(entry) === false) {
          saved.push(entry);
          if (manualDraft[tab] === entry) {
            manualDraft[tab] = undefined;
          }
        }
        setValue(entry, key, value);
      };
      rows.push({ row, entry, key, selected, duplicate, set });
    }
    return rows;
  }

  // Keep existing cards attached when their neighbours change. An inline
  // editor shares the grid but positionEditors owns its placement.
  function orderGallery(parent, nodes, editor) {
    let retained = new Set(nodes);
    for (let child of [...parent.children]) {
      if (child !== editor && retained.has(child) === false) {
        child.remove();
      }
    }
    let index = 0;
    for (let node of nodes) {
      if (editor !== undefined && parent.children[index] === editor) {
        index++;
      }
      if (parent.children[index] !== node) {
        parent.insertBefore(node, parent.children[index] ?? null);
      }
      index++;
    }
  }

  function renderHomeGallery(snapshot = accountState) {
    let gallery = get('home-gallery');
    if (snapshot.homes !== accountState.homes) {
      let previous = homeTiles;
      homeTiles = new Map();
      for (let [key, home] of accountState.homes) {
        let record = previous.get(key);
        if (record?.name.textContent !== home.name) {
          record = overrideTile(gallery, 'homes', home, 'home');
        }
        record.index = homeTiles.size;
        homeTiles.set(key, record);
      }
      orderGallery(gallery, [...homeTiles.values()].map((record) => record.card), get('homes-list'));
    }
    return updateOverrideTiles(homeTiles, block().homes, 'name', selection.homes, duplicateHomes);
  }

  function renderHomes(snapshot) {
    let previous = snapshot?.homes.get(selection.homes);
    if (accountState.homes.has(selection.homes) === false) {
      selection.homes = undefined;
    }
    let overrides = renderHomeGallery(snapshot);
    get('add-home').hidden = accountState.available === true && accountState.homes.size > 0;
    if (previous !== undefined && previous.name === accountState.homes.get(selection.homes)?.name) {
      return;
    }
    let list = get('homes-list');
    list.replaceChildren();
    for (let { row, entry: home, key, selected, duplicate, set } of overrideRows('homes', overrides)) {
      let updateHome = (field, value) => {
        set(field, value);
        changed(field === 'name');
        renderHomeGallery();
      };
      let discovered = accountState.homes.has(key) && duplicate === false;
      let inclusion = inclusionControl('home', home.name, home.exclude, undefined, (excluded) => {
        updateHome('exclude', excluded);
        renderInventory('devices');
      });
      let heading = node('header', 'device-identity editor-heading');
      let unmatched = accountState.homes.size > 0 && Boolean(key) && accountState.homes.has(key) === false;
      let title = discovered === true ? home.name : unmatched === true ? 'Unmatched home: ' + home.name : 'Home settings';
      heading.append(node('h3', 'editor-title', title), inclusion.control);
      if (selected === true) {
        heading.append(closeButton('home', () => closeTile('homes')));
      }
      row.append(heading, inclusion.help);
      if (unmatched === true) {
        row.append(node('p', 'section-description', 'This switch affects only this saved home. Select a tile to edit a discovered home.'));
      }
      if (discovered === false) {
        let name = field(row, 'name', 'Home name', homeDefinitions.name, home.name, (value) => {
          updateHome('name', value ?? '');
        });
        name.required = manualDraft.homes !== home;
        showConflict(row, name, 'name');
        name.addEventListener('blur', renderInventory);
      }
      let grid = node('div', 'field-grid home-override-fields');
      row.append(grid);
      for (let [fieldKey, label] of [
        ['weather', 'Weather station'],
        ['elevation', 'Elevation'],
        ['logHomeAwayEvents', 'Home/Away change logging'],
      ]) {
        let definition = { ...homeDefinitions[fieldKey], inherited: home[fieldKey] === undefined };
        // Keep native metre increments available even when weather is disabled.
        if (fieldKey === 'elevation') {
          definition.multipleOf = 1;
        }
        field(grid, fieldKey, label, definition, home[fieldKey], (value) => {
          updateHome(fieldKey, value);
          if (fieldKey === 'weather') {
            renderInventory('devices');
          }
        });
      }
      list.append(row);
    }

    if (list.children.length === 0 && accountState.homes.size === 0 && (block().homes?.length ?? 0) === 0) {
      list.append(node('p', 'section-description', 'No home overrides. Add a home to configure its settings'));
    }
  }

  function renderGallery(homes, snapshot = accountState) {
    let gallery = get('device-gallery');
    if (snapshot.devices !== accountState.devices) {
      let groups = new Map();
      let tiles = new Map();
      for (let [serial, identity] of accountState.devices) {
        // Keep heating-only links in discovery so saved overrides still match.
        if (
          identity.type === DEVICE_TYPE.HEATLINK &&
          identity.capabilities?.hotWaterBoost === false &&
          identity.capabilities?.hotWaterTemperature === false
        ) {
          continue;
        }
        let home = identity.homeName ?? 'Other devices';
        let group = groups.get(home);
        if (group === undefined) {
          group = deviceGroups.get(home);
          if (group === undefined) {
            let section = node('details', 'device-home');
            section.open = true;
            let heading = node('summary');
            let homeIcon = node('img');
            homeIcon.src = 'icons/homes.png';
            homeIcon.alt = '';
            homeIcon.width = 22;
            homeIcon.height = 22;
            heading.append(homeIcon, node('h3', 'device-home-name', home));
            let grid = node('div', 'device-grid');
            section.append(heading, grid);
            group = { section, grid };
          }
          group.cards = [];
          groups.set(home, group);
        }
        // The tile binds its label, artwork, warning and removal action. Changes to
        // model or software affect only the editor, and a move reuses the card.
        let previous = snapshot.devices.get(serial);
        let record = galleryTiles.get(serial);
        let warning = deviceWarning(identity);
        if (
          record === undefined ||
          previous.name !== identity.name ||
          previous.type !== identity.type ||
          deviceWarning(previous) !== warning
        ) {
          let artwork = deviceArtwork[identity.type] ?? identity.type.toLowerCase();
          record = overrideTile(group.grid, 'devices', identity, artwork);
          if (warning !== undefined) {
            let badge = node('span', 'device-tile-warning', '⚠︎');
            badge.title = warning.action;
            badge.setAttribute('role', 'img');
            badge.setAttribute('aria-label', 'Warning. ' + warning.action);
            record.tile.append(badge);
          }
        }
        record.grid = group.grid;
        record.index = group.cards.length;
        group.cards.push(record.card);
        tiles.set(serial, record);
      }
      for (let group of groups.values()) {
        orderGallery(group.grid, group.cards, get('devices-list'));
      }
      orderGallery(gallery, [...groups.values()].map((group) => group.section));
      deviceGroups = groups;
      galleryTiles = tiles;
    }
    return updateOverrideTiles(galleryTiles, block().devices, 'serialNumber', selection.devices, duplicateDevices, homes);
  }

  function renderUnmatchedGallery(snapshot = accountState) {
    let gallery = get('unmatched-gallery');
    // Absence from a partial discovery is not proof that a device was removed.
    // Preserve every saved override and offer only common, manual controls.
    let entries =
      accountState.available === true && accountState.discovering === false
        ? (block().devices ?? []).filter((device) => {
            let serial = overrideKey(device.serialNumber);
            return (
              device === selection.devices || (typeof serial === 'string' && serial !== '' && accountState.devices.has(serial) === false)
            );
          })
        : [];
    get('unmatched-overrides').hidden = entries.length === 0;
    if (
      snapshot.devices !== accountState.devices ||
      entries.length !== unmatchedInventory.length ||
      entries.some((entry, index) => entry !== unmatchedInventory[index])
    ) {
      unmatchedInventory = entries;
      if (get('devices-list').parentElement === gallery) {
        get('device-list-host').append(get('devices-list'));
      }
      gallery.replaceChildren();
      unmatchedTiles.clear();
      let ordered = entries
        .map((device) => ({
          device,
          name: typeof device.name === 'string' && device.name.trim() !== '' ? device.name.trim() : device.serialNumber,
        }))
        .sort(
          (left, right) => collator.compare(left.name, right.name) || collator.compare(left.device.serialNumber, right.device.serialNumber),
        );
      for (let { device } of ordered) {
        let tile = button('', () => selectTile('devices', device));
        tile.className = 'device-tile custom-settings';
        tile.setAttribute('aria-controls', 'devices-list');
        let remove = removeButton(() => {
          removeOverride('devices', device);
          (get('unmatched-overrides').hidden === true ? get('tab-devices') : get('unmatched-overrides').querySelector('summary'))?.focus({
            preventScroll: true,
          });
        });
        let record = tileCard(gallery, tile, 'unmatched', remove, 'remove-tile-override', 'Remove configuration override');
        let serial = node('span', 'device-meta');
        tile.append(serial, node('span', 'device-tile-state', 'Not found in this discovery'));
        unmatchedTiles.set(device, { ...record, serial });
      }
    }
    for (let [device, { tile, name, serial, remove }] of unmatchedTiles) {
      name.textContent = typeof device.name === 'string' && device.name.trim() !== '' ? device.name : 'Device override';
      serial.textContent = device.serialNumber;
      updateTileInclusion(tile, device.exclude);
      remove.hidden = selection.devices === device;
      remove.title = 'Remove configuration override for ' + name.textContent + ' (' + device.serialNumber + ')';
      remove.setAttribute('aria-label', remove.title);
      tile.setAttribute('aria-pressed', String(selection.devices === device));
      tile.setAttribute('aria-expanded', String(selection.devices === device));
    }
  }

  function positionEditors() {
    let deviceTiles = typeof selection.devices === 'object' ? unmatchedTiles : galleryTiles;
    for (let [list, host, selected, records] of [
      [get('accounts-list'), get('account-list-host'), accountTiles.get(selectedAccount), accountTiles],
      [get('homes-list'), get('home-list-host'), homeTiles.get(selection.homes), homeTiles],
      [get('devices-list'), get('device-list-host'), deviceTiles.get(selection.devices), deviceTiles],
    ]) {
      if (selected === undefined) {
        list.className = '';
        if (list.parentElement !== host) {
          host.append(list);
        }
      } else {
        let columns = singleColumnLayout?.matches === true ? 1 : deviceLayout?.matches === true ? 2 : wideLayout?.matches === true ? 4 : 3;
        let tiles = [...records.values()].filter((entry) => entry.grid === selected.grid);
        let end = Math.min((Math.floor(selected.index / columns) + 1) * columns, tiles.length) - 1;
        list.className = 'inline-device-settings';
        if (list.previousElementSibling !== tiles[end].card) {
          // Moving a focused form during a responsive layout change can blur its
          // control. Restore that control locally without scrolling the page.
          let active = document.activeElement;
          let restoreFocus = active !== null && active !== undefined && list.contains(active) === true;
          tiles[end].card.after(list);
          if (restoreFocus === true) {
            active.focus({ preventScroll: true });
          }
        }
      }
    }
    homebridge.fixScrollHeight?.();
  }

  // Finish layout and form validation once, after all affected rows are current.
  function renderInventory(tab = 'all', snapshot) {
    if (tab !== 'devices') {
      renderHomes(snapshot);
    }
    if (tab !== 'homes') {
      renderDevices(snapshot);
    }
    positionEditors();
    updateSaveState();
  }

  // The schema stores duration and temperature overrides as strings. Keep
  // their numeric editor limits and display units separate from saved values.
  let deviceLabels = {
    eveHistory: 'Device history',
    motionCooldown: 'Motion cooldown',
    doorbellCooldown: 'Doorbell cooldown',
    humiditySensor: 'Humidity sensor',
    temperatureSensor: 'Temperature sensor',
    fanDuration: 'Fan duration',
    modernCamera: 'Modern HomeKit (experimental)',
    logMotionEvents: 'Motion event logging',
    logThermostatEvents: 'Thermostat change logging',
    logHotWaterEvents: 'Hot water change logging',
    hotwaterBoostTime: 'Hot water boost duration',
    hotwaterMinTemp: 'Minimum hot water temperature',
    hotwaterMaxTemp: 'Maximum hot water temperature',
  };
  let cooldowns = { motionCooldown: 30, doorbellCooldown: 60 };
  let temperatures = { hotwaterMinTemp: HOTWATER_MIN_TEMPERATURE, hotwaterMaxTemp: HOTWATER_MAX_TEMPERATURE };
  let durations = { fanDuration: FAN_DURATION_TIMES, hotwaterBoostTime: HOTWATER_BOOST_TIMES };
  let durationChoices = {};
  for (let [key, presets] of Object.entries(durations)) {
    let choices = { enum: [''], enumNames: ['Device default'] };
    for (let seconds of presets) {
      let [unit, scale] = seconds < 3600 ? ['minute', 60] : seconds < 86400 ? ['hour', 3600] : ['day', 86400];
      choices.enum.push(String(seconds / 60));
      choices.enumNames.push(seconds / scale + ' ' + unit + (seconds === scale ? '' : 's'));
    }
    durationChoices[key] = choices;
  }

  function deviceField(grid, device, key, update) {
    let shared = optionEntries.get(key);
    let definition = { ...deviceDefinitions[key], inherited: Object.hasOwn(device, key) === false };
    definition.description ??= shared?.description;
    let value = device[key] ?? block().options?.[key] ?? optionDefinitions[key]?.default;
    let presets = durations[key];
    if (presets !== undefined) {
      Object.assign(definition, durationChoices[key]);
      // Display the nearest supported preset without rewriting legacy durations.
      if (value !== undefined) {
        let seconds = parseDurationToSeconds(value, { defaultValue: presets[0], min: presets[0], max: presets.at(-1) });
        value = String(presets.reduce((a, b) => (Math.abs(seconds - a) < Math.abs(seconds - b) ? a : b)) / 60);
      }
    } else if (cooldowns[key] !== undefined) {
      Object.assign(definition, { type: 'integer', minimum: 0, maximum: 300, default: cooldowns[key] });
      if (value !== undefined) {
        value = parseDurationToSeconds(value, { defaultValue: cooldowns[key], min: 0, max: 300 });
      }
    } else if (temperatures[key] !== undefined) {
      Object.assign(definition, { type: 'number', multipleOf: 0.5, default: temperatures[key] });
    } else if (key === 'maxStreams') {
      definition.default = block().options?.maxStreams ?? optionDefinitions.maxStreams.default;
    }
    field(grid, key, deviceLabels[key] ?? shared.title, definition, value, (next) => {
      if (next !== undefined && deviceDefinitions[key].type === 'string') {
        next = String(next) + (presets !== undefined ? 'm' : '');
      }
      update(key, next);
    });
  }

  function renderDevices(snapshot) {
    for (let [entry, fields] of invalidFields) {
      let device = accountState.devices.get(overrideKey(entry.serialNumber));
      if (device?.type === DEVICE_TYPE.HEATLINK && device.capabilities?.hotWaterTemperature === false) {
        fields.delete('hotwaterMinTemp');
        fields.delete('hotwaterMaxTemp');
        if (fields.size === 0) {
          invalidFields.delete(entry);
        }
      }
    }

    let key = selection.devices;
    let previous = snapshot?.devices.get(key);
    if (typeof key === 'object') {
      let serial = overrideKey(key.serialNumber);
      if (accountState.available === false || block().devices?.includes(key) !== true) {
        selection.devices = undefined;
      } else if (accountState.devices.has(serial) === true) {
        selection.devices = serial;
      }
    }
    let homes = firstOverrides(block().homes, 'name');
    let overrides = renderGallery(homes, snapshot);
    get('add-device').hidden = galleryTiles.size > 0;
    if (typeof selection.devices === 'string' && galleryTiles.has(selection.devices) === false) {
      selection.devices = undefined;
    }
    renderUnmatchedGallery(snapshot);

    // An unrelated preview must not interrupt an edit. Rebuild when the
    // selected device changes type, displayed identity or inherited home.
    let current = accountState.devices.get(selection.devices);
    if (
      current !== undefined &&
      previous?.serialNumber === current.serialNumber &&
      previous.name === current.name &&
      previous.type === current.type &&
      previous.model === current.model &&
      deviceWarning(previous) === deviceWarning(current) &&
      previous.capabilities?.hotWaterBoost === current.capabilities?.hotWaterBoost &&
      previous.capabilities?.hotWaterTemperature === current.capabilities?.hotWaterTemperature &&
      previous.homeName === current.homeName
    ) {
      return;
    }
    let list = get('devices-list');
    list.replaceChildren();

    for (let { row, entry: device, key, selected, duplicate, set } of overrideRows('devices', overrides)) {
      let identity = accountState.devices.get(key);
      let updateDevice = (key, value) => {
        set(key, value);
        // A discovered name makes edited JSON entries recognisable, but never
        // replaces a description supplied by the user or renames the accessory.
        if (value !== undefined && identity !== undefined && (typeof device.name !== 'string' || device.name.trim() === '')) {
          device.name = identity.name + ' — ' + deviceTypeLabel(identity.type);
        }
        changed(key === 'serialNumber');
        renderGallery(homes);
        renderUnmatchedGallery();
        positionEditors();
      };
      if (selected === true) {
        row.append(closeButton('device', () => closeTile('devices')));
      }
      // Match existing precedence without creating a device override on opening.
      let homeKey = overrideKey(identity?.homeName);
      let homeOptions = homes.get(homeKey);
      let inclusion = inclusionControl(
        'device',
        identity?.name ?? device.name ?? device.serialNumber,
        device.exclude,
        homeOptions,
        (excluded) => {
          // Stage both changes together. The home can stay excluded for all other devices.
          if (identity?.type === DEVICE_TYPE.WEATHER && excluded === false && homeOptions?.weather !== true) {
            if (homeOptions === undefined) {
              homeOptions = tileDraft('homes', 'name', identity.homeName);
              block().homes ??= [];
              block().homes.push(homeOptions);
              homes.set(homeKey, homeOptions);
            }
            homeOptions.weather = true;
            renderInventory('homes');
          }
          updateDevice('exclude', excluded);
        },
        identity,
      );
      let heading = node('header', 'device-identity editor-heading');
      let title = node('div', 'editor-title');
      title.append(node('h4', undefined, identity?.name ?? 'Device settings'));
      if (identity !== undefined) {
        // Keep discovered identity read-only; the type remains useful when a model is unavailable.
        title.append(
          node('p', 'device-model', identity.model ?? identity.type),
          node('p', 'device-meta', 'Serial ' + identity.serialNumber),
        );
        let warning = deviceWarning(identity);
        if (warning !== undefined) {
          let message = node('p', 'device-warning');
          let link = node('a', undefined, warning.action);
          link.href = warning.href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          message.append(link, node('span', undefined, warning.detail));
          title.append(message);
        }
      }
      heading.append(title, inclusion.control);
      row.append(heading, inclusion.help);
      if (identity === undefined || duplicate === true) {
        let serial = field(
          row,
          'serialNumber',
          'Serial number',
          deviceDefinitions.serialNumber,
          device.serialNumber,
          (value) => {
            updateDevice('serialNumber', value?.trim() ?? '');
          },
        );
        serial.required = manualDraft.devices !== device;
        showConflict(row, serial, 'serialNumber');
        serial.addEventListener('blur', () => {
          if (duplicate === true || duplicateDevices.size > 0 || accountState.devices.has(overrideKey(device.serialNumber)) === true) {
            renderInventory('devices');
          }
        });
      }

      let grid = node('div', 'field-grid device-override-fields' + (identity === undefined ? ' manual-device-fields' : ''));
      row.append(grid);

      if (identity === undefined) {
        field(grid, 'name', 'Configuration description (optional)', deviceDefinitions.name, device.name, (value) => {
          updateDevice('name', value);
        });
      }
      // Only expose options implemented by the identified plugin. Undiscovered
      // serials retain the common controls and all existing unknown overrides.
      let keys =
        CAMERA_TYPES.includes(identity?.type) === true
          ? ['motionCooldown', 'maxStreams', ...modernCameraKeys, 'ffmpegHWAccel', 'logMotionEvents', 'ffmpegDebug']
          : identity?.type === DEVICE_TYPE.THERMOSTAT
            ? ['humiditySensor', 'temperatureSensor', 'fanDuration', 'logThermostatEvents']
            : identity?.type === DEVICE_TYPE.HEATLINK
              ? [
                  ...(identity.capabilities?.hotWaterBoost === false ? [] : ['hotwaterBoostTime']),
                  ...(identity.capabilities?.hotWaterTemperature === false ? [] : ['hotwaterMinTemp', 'hotwaterMaxTemp']),
                  'logHotWaterEvents',
                ]
              : identity?.type === DEVICE_TYPE.PROTECT && identity.model?.endsWith(', wired)') === true
                ? ['logMotionEvents']
                : [];
      // Keep existing limits editable if discovery no longer finds this Heat Link.
      if (identity === undefined && (device.hotwaterMinTemp !== undefined || device.hotwaterMaxTemp !== undefined)) {
        keys.push('hotwaterMinTemp', 'hotwaterMaxTemp');
      }
      if (identity?.type === DEVICE_TYPE.DOORBELL) {
        keys.unshift('doorbellCooldown');
      }
      // Home/Away reports occupancy but does not record device history.
      if (identity?.type !== DEVICE_TYPE.HOMEAWAY) {
        keys.unshift('eveHistory');
      }
      for (let key of keys) {
        deviceField(grid, device, key, updateDevice);
      }
      list.append(row);
    }
  }

  function canCheckAccount(account) {
    return accountState.busy === false && hasRequiredCredentials(account.type, account) === true;
  }

  function editAccount(accountIndex, row) {
    // Account fields share the surrounding draft with homes and devices. Closing
    // an editor changes presentation only; native Save owns persistence.
    let panel = accountEditor;
    let account = accounts()[accountIndex];
    let initialName = account.name;
    let open = true;
    let closeEditor = (restoreFocus = true) => {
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
    for (let entry of get('accounts-list').querySelectorAll('.account-entry')) {
      entry.hidden = entry !== row.parentElement;
    }
    renderAccountGallery();
    positionEditors();
    for (let row of get('accounts-list').querySelectorAll('.account-row')) {
      row.inert = true;
    }
    row.inert = false;
    row.replaceChildren(row.querySelector('.account-info'), panel);
    get('connection-toolbar').inert = true;
    panel.replaceChildren();
    panel.hidden = false;
    let definitions = schema.schema.properties.accounts.items.properties;
    let usingSso = account.type === ACCOUNT_TYPE.GOOGLE_HOME;
    let updateAccount = (key, value) => {
      if (accounts()[accountIndex] !== account) {
        return;
      }
      let next = typeof value === 'string' ? value.trim() : value;
      if (next === '') {
        next = undefined;
      }
      if (account[key] === next) {
        return;
      }
      setValue(account, key, next);
      if (key !== 'name') {
        feedback.textContent = '';
        feedback.className = 'account-status connection-feedback';
        setConnectionButtonState(check);
      }
      accountChanged(accountIndex);
    };
    let labels = {
      name: 'Account name',
      issueToken: 'Issue Token URL',
      cookie: 'Cookie',
      access_token: 'Access Token',
      refreshToken: 'Refresh token',
      deviceId: 'Device ID (optional)',
      fieldTest: 'Use test API (advanced)',
      useHomeGraph: 'Use Google Home API (experimental)',
    };
    let keys =
      usingSso === true ? ['refreshToken', 'deviceId'] : account.type === ACCOUNT_TYPE.GOOGLE ? ['issueToken', 'cookie'] : ['access_token'];
    keys.push('fieldTest');
    if (usingSso === true) {
      keys.push('useHomeGraph');
    }
    for (let key of ['name', ...keys]) {
      field(panel, key, labels[key], definitions[key], account[key], (value) => updateAccount(key, value));
      if (key === 'name') {
        let instructions = node('a', undefined, 'Sign-in instructions');
        instructions.href =
          'https://github.com/n0rt0nthec4t/homebridge-nest-accfactory#' +
          {
            [ACCOUNT_TYPE.GOOGLE]: 'google-account',
            [ACCOUNT_TYPE.NEST]: 'nest-account',
            [ACCOUNT_TYPE.GOOGLE_HOME]: 'google-home-account',
          }[account.type];
        instructions.target = '_blank';
        instructions.rel = 'noopener noreferrer';
        let guidance = node('p');
        guidance.append(instructions);
        panel.append(guidance);
      }
    }
    let feedback = node('p', 'account-status connection-feedback');
    feedback.setAttribute('role', 'status');
    feedback.setAttribute('aria-live', 'polite');
    panel.append(feedback);
    let check = button('', async () => {
      if (canCheckAccount(account) === false) {
        return;
      }
      let candidate = undefined;
      try {
        candidate = { ...account, ...accountCredentials(account.type, account) };
      } catch (error) {
        setConnectionButtonState(check, 'failed', error.message);
        feedback.className = CONNECTION_CLASSES.failed + ' connection-feedback';
        feedback.textContent = error.message;
        return;
      }
      // A changed credential or a collapsed editor retires local feedback. The
      // shared checker separately protects the account badge and inventory.
      let expected = fingerprint(account);
      check.disabled = true;
      setConnectionButtonState(check, 'pending');
      feedback.className = 'account-status connection-feedback';
      feedback.textContent = 'Checking…';
      let state = await accountSession.verify(accountIndex, candidate);
      if (settingsClosed === true || open !== true || fingerprint(account) !== expected || state === undefined) {
        return;
      }
      check.disabled = canCheckAccount(account) === false;
      setConnectionButtonState(check, state);
      feedback.className = (CONNECTION_CLASSES[state] ?? CONNECTION_CLASSES.failed) + ' connection-feedback';
      feedback.textContent =
        state === 'success'
          ? 'Connection successful'
          : state === 'timeout'
            ? 'Connection timed out'
            : 'Connection failed. Check the sign-in fields.';
    });
    setConnectionButtonState(check, accountState.verification.get(accountIndex));
    check.className += ' account-check';
    check.disabled = canCheckAccount(account) === false;
    let actions = node('div', 'button-row');
    actions.append(check);
    panel.append(actions);
    updateSaveState();
    homebridge.fixScrollHeight?.();
  }

  function selectAccount(index) {
    closeAccountEditor?.(false);
    selectedAccount = index;
    renderAccounts();
    if (index !== undefined) {
      editAccount(index, accountTiles.get(index).row);
    }
  }

  function renderAccountGallery() {
    let gallery = get('account-gallery');
    if (accounts().length !== accountInventory.length || accounts().some((account, index) => account !== accountInventory[index])) {
      accountInventory = [...accounts()];
      get('account-list-host').append(get('accounts-list'));
      gallery.replaceChildren();
      accountTiles.clear();
      // Account order controls runtime preference, so sort only presentation
      // records and keep every action/status keyed to its original config index.
      let ordered = accounts()
        .map((account, index) => ({ account, index }))
        .sort(
          (left, right) =>
            collator.compare(left.account.name ?? 'Unnamed account', right.account.name ?? 'Unnamed account') || left.index - right.index,
        );
      for (let [position, { index, account }] of ordered.entries()) {
        let tile = button('', () => selectAccount(selectedAccount === index ? undefined : index));
        tile.setAttribute('aria-controls', 'accounts-list');
        let provider = node('span', 'device-meta', PROVIDER_NAMES.get(account.type) ?? 'Account');
        let remove = removeButton(() => {
          closeAccountEditor?.(false);
          selectedAccount = index;
          renderAccounts();
          accountTiles.get(index)?.requestRemoval?.();
        });
        let record = tileCard(
          gallery,
          tile,
          'account',
          remove,
          'remove-account-tile',
          'Remove account ' + (account.name ?? 'Unnamed account'),
        );
        let state = node('span', 'account-tile-status');
        tile.append(provider, state);
        accountTiles.set(index, { ...record, index: position, state });
      }
    }
    for (let [index, record] of accountTiles) {
      updateAccountTile(index, record);
    }
  }

  function updateAccountTile(index, { tile, name, state, icon, remove }) {
    let account = accounts()[index];
    let status = accountState.verification.get(index);
    let label =
      { success: 'Connection verified', pending: 'Checking…', timeout: 'Connection timed out', failed: 'Connection failed' }[status] ??
      'Not checked';
    let displayName = account.name ?? 'Unnamed account';
    if (name.textContent !== displayName) {
      name.textContent = displayName;
      remove.title = 'Remove account ' + displayName;
      remove.setAttribute('aria-label', remove.title);
    }
    state.textContent = (account.exclude === true ? 'Disabled' : 'Enabled') + ' · ' + label;
    icon.setAttribute('data-badge', status ?? '');
    icon.title = state.textContent;
    tile.title = state.textContent;
    tile.className = 'device-tile';
    tile.setAttribute('data-excluded', String(account.exclude === true));
    tile.setAttribute('aria-pressed', String(selectedAccount === index));
    tile.setAttribute('aria-expanded', String(selectedAccount === index));
    tile.setAttribute('aria-busy', String(status === 'pending'));
    remove.hidden = selectedAccount === index;
  }

  function updateAccountStatus(status, state) {
    let statusLabel = {
      success: 'Connection checked successfully',
      pending: 'Checking connection',
      timeout: 'Connection timed out',
      failed: 'Connection failed. Check the sign-in fields.',
    }[state] ?? 'Not checked';
    status.className = (CONNECTION_CLASSES[state] ?? 'account-status') + ' account-header-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('aria-label', statusLabel);
    status.title = statusLabel;
  }

  // Leave the active input attached so typing preserves the caret and focus.
  // Account names are re-sorted when the editor closes.
  function updateAccountRow(index) {
    let account = accounts()[index];
    let row = accountTiles.get(index).row;
    let name = row.querySelector('.account-name');
    let status = name.querySelector('.account-header-status');
    let label = account.name ?? 'Unnamed account';
    if (name.textContent !== label) {
      name.textContent = label;
      name.append(status);
      row
        .querySelector('.account-enabled')
        .querySelector('input')
        .setAttribute('aria-label', 'Enable account ' + label);
      if (account.exclude === true) {
        row.setAttribute('aria-label', label + ' (excluded)');
      }
    }
    let state = accountState.verification.get(index);
    updateAccountStatus(status, state);
    updateAccountTile(index, accountTiles.get(index));
    let check = row.querySelector('.account-check') ?? row.querySelector('.account-connection')?.querySelector('button');
    if (check !== undefined && check !== null) {
      setConnectionButtonState(check, state);
      check.disabled = canCheckAccount(account) === false;
    }
  }

  function renderAccounts(inventoryPending = false) {
    // Enable/disable edits the unsaved configuration; connection status independently
    // reports what this settings session has verified and never changes exclusion.
    let list = get('accounts-list');
    let active = document.activeElement;
    let restoreFocus = editingAccount !== undefined && active !== undefined && active !== null && accountEditor.contains(active) === true;
    if (selectedAccount !== undefined && accounts()[selectedAccount] === undefined) {
      selectedAccount = undefined;
    }
    renderAccountGallery();
    get('open-connection').disabled = accountState.busy === true || hasDuplicates() === true;
    discoveryAction.disabled = accountState.busy;
    list.replaceChildren();

    for (let [accountIndex, account] of accounts().entries()) {
      let row = node('article', account.exclude === true ? 'account-row account-excluded' : 'account-row');

      accountTiles.get(accountIndex).row = row;
      row.id = 'account-' + accountIndex;
      if (account.exclude === true) {
        row.setAttribute('aria-label', (account.name ?? 'Unnamed account') + ' (excluded)');
      }

      let info = node('div', 'account-info');

      let heading = node('div', 'account-heading');
      let enabledLabel = node('label', 'account-enabled');
      let enabled = node('input');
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
        accountChanged();
        get(enabled.id).focus();
      });
      heading.append(node('div', 'account-name', account.name ?? 'Unnamed account'), enabledLabel);
      info.append(heading);
      let state = accountState.verification.get(accountIndex);

      // The tile badge owns the visible status. Retain a nonvisual live region
      // here so explicit connection checks still announce their result.
      let status = node('span');
      updateAccountStatus(status, state);
      heading.querySelector('.account-name').append(status);

      let actionGroups = node('div', 'account-actions');

      // Removal confirmation stays separate from the editable account fields.
      // Confirmation only stages removal; Save commits the configuration.
      let confirmation = node('section', 'editor-panel account-removal-panel');
      confirmation.hidden = true;
      let question = node('p');
      question.append(
        node('span', undefined, 'Remove '),
        node('strong', undefined, '“' + (account.name ?? 'Unnamed account') + '”'),
        node('span', undefined, ' from this configuration?'),
      );
      question.id = 'remove-account-question-' + accountIndex;
      confirmation.setAttribute('aria-labelledby', question.id);
      let requestRemoval = () => {
        confirmation.hidden = false;
        confirmation.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        cancel.focus({ preventScroll: true });
      };
      accountTiles.get(accountIndex).requestRemoval = requestRemoval;
      let cancel = button('Cancel', () => {
        confirmation.hidden = true;
        selectedAccount = undefined;
        renderAccounts();
        accountTiles.get(accountIndex)?.tile.focus({ preventScroll: true });
      });
      let choices = node('div', 'button-row');
      choices.append(
        cancel,
        button(
          'Remove account',
          () => {
            block().accounts.splice(accountIndex, 1);
            selectedAccount = undefined;
            accountChanged();
            get('open-connection').focus({ preventScroll: true });
          },
          true,
        ),
      );
      confirmation.append(question, choices);
      if (PROVIDER_NAMES.has(account.type) === true) {
        let connection = node('div', 'account-connection');
        let check = button('', () => {
          if (canCheckAccount(account) === true) {
            return accountSession.verify(accountIndex);
          }
        });
        setConnectionButtonState(check, state);
        check.disabled = canCheckAccount(account) === false;
        connection.append(check);
        actionGroups.append(connection);
      }

      row.inert = editingAccount !== undefined && editingAccount !== accountIndex;
      row.append(info, actionGroups);
      let entry = node('div', 'account-entry');
      entry.hidden = selectedAccount !== accountIndex;
      if (selectedAccount === accountIndex) {
        row.className += ' selected-account';
      }
      let close = closeButton('account', () => {
        closeAccountEditor?.(false);
        selectedAccount = undefined;
        renderAccounts();
        accountTiles.get(accountIndex)?.tile.focus({ preventScroll: true });
      });
      if (account.type !== ACCOUNT_TYPE.GOOGLE_HOME) {
        row.append(node('p', 'account-guidance', 'Keep this account configured until all its devices are supported through Google Home.'));
      }
      entry.append(row, confirmation, close);
      // Keep an open editor with its account when a pending check redraws the cards.
      if (editingAccount === accountIndex) {
        row.replaceChildren(info, accountEditor);
        let check = accountEditor.querySelector('.account-check');
        if (check !== null) {
          setConnectionButtonState(check, state);
          check.disabled = canCheckAccount(account) === false;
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
    if (inventoryPending === false) {
      positionEditors();
    }
    if (restoreFocus === true) {
      active.focus({ preventScroll: true });
    }
  }

  function renderAll() {
    // Rebuild from the same local draft without reloading or saving the settings page.
    renderAccounts(true);
    renderOptions();
    renderInventory();
  }

  get('add-home').addEventListener('click', () => {
    selection.homes = undefined;
    // Match device editors: viewing an empty manual form does not create an override.
    manualDraft.homes ??= { name: '' };
    renderInventory('homes');
  });

  function renderAccountSession(next, { rowIndex, inventoryOnly } = {}) {
    let previous = accountState;
    let published = next.inventoryVersion !== accountState.inventoryVersion;
    let starting = next.discovering === true && accountState.discovering === false;
    let inventoryChanged =
      next.homes !== accountState.homes ||
      next.devices !== accountState.devices ||
      next.available !== accountState.available ||
      next.discovering !== accountState.discovering;
    accountState = next;
    if (starting === true && typeof selection.devices === 'object') {
      selection.devices = undefined;
    }
    if (published === true) {
      // New inventory retires untouched manual forms. Keep invalid elevation
      // input visible so its unfinished value can still be corrected/discarded.
      manualDraft.devices = undefined;
      if (invalidFields.has(manualDraft.homes) === false) {
        manualDraft.homes = undefined;
      }
    }
    // Stream previews leave account controls and pending status unchanged.
    if (inventoryOnly === true) {
      renderInventory('all', previous);
      return;
    }
    let [badge, message] = {
      changed: ['warning', 'Accounts changed. Refresh homes and devices.'],
      partial: ['warning', 'Some homes or devices may be missing.'],
      unavailable: ['error', 'Connection verified. Refresh to retry loading homes and devices.'],
      'no-accounts': ['warning', 'Enable an account before refreshing homes and devices.'],
      timeout: ['error', 'Refresh timed out. Try again or add a home or device manually.'],
      failed: ['error', 'Unable to refresh homes and devices. Check account connections or add a home or device manually.'],
      empty: ['', 'No homes or devices found.'],
    }[next.outcome] ?? ['', ''];
    get('device-discovery-status').textContent = message;
    discoveryAction.setAttribute('data-badge', badge);
    discoveryAction.title = next.discovering === true ? 'Refreshing homes and devices' : 'Refresh homes and devices';
    if (message !== '') {
      discoveryAction.title = next.outcome === 'changed' ? message : discoveryAction.title + '. ' + message;
    }
    discoveryAction.setAttribute('aria-label', discoveryAction.title);
    discoveryAction.setAttribute('aria-busy', String(next.discovering));
    get('home-discovery-progress').hidden = next.discovering === false;
    get('device-discovery-progress').hidden = next.discovering === false;
    if (rowIndex !== undefined) {
      updateAccountRow(rowIndex);
    } else {
      renderAccounts(inventoryChanged);
    }
    if (inventoryChanged === true) {
      renderInventory('all', previous);
    }
  }

  // The global action refreshes both inventories without changing the selected tab.
  discoveryAction.addEventListener('click', async (event) => {
    event?.preventDefault();
    event?.stopPropagation();
    let invalid = accounts().findIndex((account) => account.exclude !== true && invalidAccountField(account) !== undefined);
    if (invalid >= 0) {
      reviewAccount(invalid);
      return;
    }
    await accountSession.discover();
  });

  get('add-device').addEventListener('click', () => {
    selection.devices = undefined;
    // Opening an editor is not a configuration edit. Promote it on first input,
    // just like the temporary forms used for discovered inventory tiles.
    manualDraft.devices ??= { serialNumber: '' };
    renderInventory('devices');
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

  let guide = {
    // Give the connection wizard this UI's draft, rather than a separate host
    // snapshot. Retain only the successful check status after staging credentials.
    getPluginConfig: async () => structuredClone(configs),
    updatePluginConfig: async (next) => {
      // Roll back the local reference if Homebridge rejects staging, leaving the
      // form open with its input rather than claiming the account was applied.
      let previous = configs;
      let previousCount = accounts().length;

      // The wizard changes accounts only. Preserve the override objects that
      // own unfinished edits while the wizard stages its cloned account list.
      configs = [...previous];
      configs[index] = { ...previous[index], accounts: next[index].accounts };
      if ((await accountChanged()) !== true) {
        configs = previous;
        draftSnapshot = settingsSnapshot();
        invalidAccountIndex = firstInvalidAccount();
        accountSession.reconcile();
        updateSaveState();
        throw new Error('Unable to stage account');
      }

      accountSession.acceptSetup(accounts().length > previousCount ? previousCount : undefined);
    },
    request: (route, payload) => (route === '/accounts/test' ? accountSession.checkSetup(payload) : homebridge.request(route, payload)),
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

  let setup = await startSetup(guide, document);
  // First-time settings open directly in the existing account form. Do this only
  // at startup so cancelling or removing the last account still leaves settings usable.
  if (accounts().length === 0 && hasDuplicates() === false) {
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
