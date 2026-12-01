// Nest Accfactory settings UI
// Part of homebridge-nest-accfactory
//
// startSettings() loads the configuration/schema and binds account, home, device
// and plugin editors. This iframe owns the draft and temporary connection status;
// the connection controller stages through that same draft.
//
// Edits preserve unknown fields/defaults and stage writes in order. Homebridge owns
// persistence through explicit Save and the surrounding settings dialog. Popup
// sizing stays local to this UI rather than changing other dialogs.
//
// Code version 2026.12.01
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
import { startSetup } from './main.js';
import { accountCredentials } from './credentials.js';
import { parseDurationToSeconds } from './duration.js';

// Define popup lifecycle state. The fallback form must restore the host layout.
let restoreSettingsWindow = () => {};

// Scope the surrounding popup layout to this iframe's
// own dialog, and leave other hosts unchanged when parent access is unavailable.
function fitSettingsPopup(document) {
  try {
    // Find only the dialog containing our own iframe; standalone previews and
    // cross-origin hosts retain their normal layout instead of altering the page.
    const view = document.defaultView;
    const frame = view?.frameElement;
    const dialog = frame?.closest('.modal-dialog');

    if (dialog === null || dialog === undefined) {
      return;
    }

    const stylesheet = frame.ownerDocument.createElement('link');

    // Install scoped parent styles and remove them when this iframe is retired.
    // Homebridge still owns the popup dimensions and its rounded outer corners.
    stylesheet.rel = 'stylesheet';
    stylesheet.href = new URL('./window.css', import.meta.url).href;
    frame.ownerDocument.head.append(stylesheet);
    dialog.classList.add('nest-settings-window');
    restoreSettingsWindow = () => {
      dialog.classList.remove('nest-settings-window');
      stylesheet.remove();
      view.removeEventListener('pagehide', restoreSettingsWindow);
    };

    view.addEventListener('pagehide', restoreSettingsWindow, { once: true });
  } catch {
    // A cross-origin host retains its normal modal and our working settings UI.
  }
}

export async function startSettings(homebridge, document) {
  // Define DOM helpers. Labels use textContent so account/configuration text is
  // never interpreted as HTML inside the settings iframe.
  const get = (id) => document.getElementById(id);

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
  let savedSnapshot = settingsSnapshot();
  let saving = false;
  const updateSaveState = () => {
    get('save-settings').disabled = saving === true || settingsSnapshot() === savedSnapshot;
  };
  updateSaveState();

  // Connection status belongs to this settings session, never the saved configuration.
  let writes = Promise.resolve();
  let writeFailed = false;
  let connectionStates = new Map();
  let connectionBusy = false;
  let connectionChecks = 0;
  let connectionsSettled = Promise.resolve();
  let pendingConnection;
  let fieldNumber = 0;
  let discoveredHomes = new Map(); // Names match the existing home configuration contract.
  let discoveredDevices = new Map(); // Identity only; never stored in configuration.
  let discoveryAccounts;
  const discoveryInventories = new Map();
  let discoveryAvailable = false;
  let discoveryRequest = 0;
  let settingsClosed = false;
  let discovering = false;
  let selectedHome;
  let homeInventory;
  const homeTiles = new Map();
  let selectedDevice;
  let selectedOverride;
  let unmatchedInventory = [];
  let unmatchedDiscovery;
  const unmatchedTiles = new Map();
  let galleryInventory;
  const galleryTiles = new Map();
  // Keep both breakpoints aligned with the card grid in style.css.
  const deviceLayout = document.defaultView?.matchMedia?.('(max-width: 700px)');
  const wideLayout = document.defaultView?.matchMedia?.('(min-width: 760px)');
  wideLayout?.addEventListener('change', positionEditors);
  const singleColumnLayout = document.defaultView?.matchMedia?.('(max-width: 420px)');
  singleColumnLayout?.addEventListener('change', positionEditors);
  deviceLayout?.addEventListener('change', positionEditors);
  document.defaultView?.addEventListener?.(
    'pagehide',
    () => {
      settingsClosed = true;
      discoveryRequest += 1;
      wideLayout?.removeEventListener('change', positionEditors);
      deviceLayout?.removeEventListener('change', positionEditors);
      singleColumnLayout?.removeEventListener('change', positionEditors);
    },
    { once: true },
  );
  const accountEditor = get('manual-account-editor');
  const accountEditorHost = accountEditor.parentElement ?? get('accounts-settings');
  let editingAccount;
  let selectedAccount;
  let accountInventory = [];
  const accountTiles = new Map();
  let cancelAccountEdit;

  // Tabs only change presentation; they never stage configuration edits. Keep
  // native buttons and roving focus for keyboard and screen-reader navigation.
  const tabs = ['accounts', 'homes', 'devices', 'options'];
  let activeTab = 'accounts';
  const selectTab = (key, userNavigation = false) => {
    // Navigation closes the transient home/device selection, preserving every
    // staged override. Validation can reveal another tab without hiding its field.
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

  // Define draft update handlers. Global messages describe settings operations;
  // account checks report their own progress and failures within each card.
  const message = (text, failed = false) => {
    get('settings-status').textContent = text;
    get('settings-status').className = failed === true ? 'text-danger' : '';
  };

  const queueDraft = () => {
    // Snapshot each edit before queuing it so slower host updates cannot write
    // older values over newer edits. Saving waits for this same queue to settle.
    const next = structuredClone(configs);
    updateSaveState();

    writes = writes.then(async () => {
      try {
        await homebridge.updatePluginConfig(next);
        writeFailed = false;

        return true;
      } catch {
        writeFailed = true;
        message('Unable to stage settings. Retry saving before closing.', true);

        return false;
      }
    });

    return writes;
  };

  const changed = () => queueDraft();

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

  function discoveryIsCurrent() {
    if (discoveryAccounts === undefined) {
      return false;
    }
    // Ignore additions and changes to accounts outside this inventory. Preserve
    // the supplying accounts' credential identity and relative source order;
    // disabling, removing or replacing one still retires its stale inventory.
    const expected = new Set(discoveryAccounts);
    const current = [
      ...new Set(
        accounts()
          .filter((account) => account.exclude !== true)
          .map(fingerprint)
          .filter((account) => expected.has(account)),
      ),
    ];
    return current.length === discoveryAccounts.length && current.every((account, index) => account === discoveryAccounts[index]);
  }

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

  const option = (select, value, label) => {
    const item = node('option', undefined, label);

    item.value = value;
    select.append(item);

    return item;
  };

  // Shared rendering follows schema types, limits and defaults. Rendering a
  // default does not write it into the draft; changes store an explicit value.
  const field = (parent, key, label, definition, value, set) => {
    const wrapper = node('div', 'field');
    const id = 'setting-' + ++fieldNumber;
    let input;

    if (definition.type === 'boolean') {
      // Checkboxes display the effective value without saving an inherited default.
      input = node('input');
      input.type = 'checkbox';
      input.checked = typeof value === 'boolean' ? value : definition.default === true;

      const caption = node('label', 'checkbox-label');

      caption.htmlFor = id;
      caption.append(input, node('span', undefined, label));
      wrapper.append(caption);
    } else {
      const caption = node('label', undefined, label);

      caption.htmlFor = id;
      wrapper.append(caption);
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

      wrapper.append(input);
    }

    input.id = id;
    if (definition.inherited !== undefined) {
      // Inheritance changes presentation only; the checkbox keeps its effective
      // value and remains editable. The description also exposes it without colour.
      wrapper.className = 'field' + (definition.inherited === true ? ' inherited-setting' : '');
      wrapper.title = definition.inherited === true ? 'Using default setting' : '';
      input.setAttribute('aria-description', definition.inherited === true ? 'Using default setting' : 'Device override');
    }

    const updateField = () => {
      if (Array.isArray(definition.enum) === true && definition.enum.some((entry) => String(entry) === input.value) !== true) {
        return;
      }
      if (['number', 'integer'].includes(definition.type) === true && input.validity?.valid === false) {
        return;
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
        wrapper.className = 'field';
        wrapper.title = '';
        input.setAttribute('aria-description', 'Device override');
      }
    };
    input.addEventListener('change', updateField);
    // Text and number edits update the draft while typing, so Save need not wait for blur.
    if (definition.type !== 'boolean' && Array.isArray(definition.enum) !== true) {
      input.addEventListener('input', updateField);
    }

    parent.append(wrapper);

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
    if (['eveHistory', 'exclude'].includes(key) === true) {
      renderDevices();
    }
  };

  // Define the option schema shared by global device settings and plugin options.
  const optionDefinitions = schema.schema.properties.options.properties;

  function renderOptions() {
    // Reuse schema labels, limits and defaults without inserting untouched
    // defaults into the saved configuration.
    get('global-device-settings').replaceChildren();
    get('options-fields').replaceChildren();
    const deviceSettings = schema.layout.find((section) => section.title === 'Device Settings');
    for (const entry of deviceSettings.items.filter((item) => item.key?.startsWith('options.') === true)) {
      const key = entry.key.slice(8);
      field(get('global-device-settings'), key, entry.title, optionDefinitions[key], block().options?.[key], (value) =>
        writeOption(key, value),
      );
    }

    const entries = new Map(schema.layout.find((section) => section.title === 'Options').items.map((entry) => [entry.key, entry]));
    // Keep text/number inputs together, followed by related checkboxes. Schema
    // definitions still own labels, values, constraints and configuration keys.
    for (const [title, keys] of [
      ['FFmpeg and streaming', ['ffmpegPath', 'maxStreams', 'ffmpegHWAccel', 'ffmpegTranscode']],
      ['Logging', ['debug', 'logMotionEvents', 'ffmpegDebug', 'supportDump']],
    ]) {
      const section = node('section', 'options-group');
      const grid = node('div', 'field-grid' + (title === 'FFmpeg and streaming' ? ' video-options' : ''));
      section.append(node('h3', undefined, title), grid);
      get('options-fields').append(section);
      for (const key of keys) {
        const entry = entries.get('options.' + key);
        field(grid, key, entry.title, optionDefinitions[key], block().options?.[key], (value) => writeOption(key, value));
      }
    }
  }

  function renderHomeGallery() {
    const gallery = get('home-gallery');
    if (homeInventory !== discoveredHomes || homeTiles.size !== discoveredHomes.size) {
      homeInventory = discoveredHomes;
      get('home-list-host').append(get('homes-list'));
      gallery.replaceChildren();
      homeTiles.clear();
      for (const [key, home] of discoveredHomes) {
        const card = node('div', 'device-tile-card');
        const tile = button('', () => {
          selectedHome = selectedHome === key ? undefined : key;
          renderHomes();
        });
        tile.setAttribute('aria-controls', 'homes-list');
        const icon = node('img', 'device-art');
        icon.src = 'icons/home.png';
        icon.alt = '';
        icon.width = 80;
        icon.height = 80;
        const state = node('span', 'device-tile-state');
        tile.append(icon, node('span', 'device-tile-name', home.name), state);
        const remove = button('×', () => {
          const index = block().homes?.findIndex((entry) => entry.name?.trim?.().toUpperCase() === key);
          if (index === undefined || index < 0) {
            return;
          }
          block().homes.splice(index, 1);
          changed();
          renderDevices();
          tile.focus({ preventScroll: true });
        });
        remove.className += ' icon-button remove-home-tile-override';
        remove.setAttribute('aria-label', 'Remove override for home ' + home.name);
        remove.title = 'Remove override for home ' + home.name;
        card.append(tile, remove);
        const index = gallery.children.length;
        gallery.append(card);
        homeTiles.set(key, { tile, state, card, remove, index, grid: gallery });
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
    // Newly enabled accounts do not retire identities already discovered through
    // other accounts. Only a change to their supplying accounts invalidates them.
    if (discoveryIsCurrent() === false) {
      if (discoveredHomes.size > 0 || discoveredDevices.size > 0) {
        get('device-discovery-status').textContent = 'Accounts changed. Discover homes and devices again.';
      }
      discoveryAvailable = false;
      discoveredHomes.clear();
      discoveredDevices.clear();
      discoveryAccounts = undefined;
      discoveryInventories.clear();
    }
    if (discoveredHomes.has(selectedHome) === false) {
      selectedHome = undefined;
    }
    renderHomeGallery();
    const picker = get('home-picker');
    picker.replaceChildren();
    option(picker, '', 'Select a home');
    for (const [key, home] of discoveredHomes) {
      if (block().homes?.some((entry) => entry.name?.trim?.().toUpperCase() === key) !== true) {
        option(picker, key, home.name);
      }
    }
    picker.value = '';
    picker.disabled = discovering === true || picker.children.length <= 1;
    get('home-picker-field').hidden = picker.children.length <= 1;
    get('home-tools').hidden = picker.children.length <= 1;
    // Once inventory is available, additions use the discovered pickers. Account
    // changes or a failed discovery restore manual entry without removing overrides.
    get('add-home').hidden = discoveryAvailable === true;
    get('add-device').hidden = discoveryAvailable === true;
    const list = get('homes-list');

    list.replaceChildren();
    const entries = [...(block().homes ?? [])];
    if (selectedHome !== undefined && entries.some((home) => home.name?.trim?.().toUpperCase() === selectedHome) === false) {
      entries.push({ name: discoveredHomes.get(selectedHome).name });
    }
    for (const [homeIndex, home] of entries.entries()) {
      const key = home.name?.trim?.().toUpperCase();
      const selected = selectedHome !== undefined && selectedHome === key;
      const row = node('article', 'override-row' + (selected === true ? ' selected-home' : ''));
      row.setAttribute('aria-label', 'Home settings');
      row.hidden = selectedHome !== undefined ? selected === false : discoveredHomes.has(key);
      const updateHome = (key, value) => {
        if (block().homes?.includes(home) !== true) {
          block().homes ??= [];
          block().homes.push(home);
        }
        setValue(home, key, value);
        changed();
        renderHomeGallery();
      };
      const actions = node('div', 'override-actions');
      const remove = button('×', () => {
        block().homes.splice(homeIndex, 1);
        changed();
        renderDevices();
      });

      remove.setAttribute('aria-label', 'Remove home override');
      remove.title = 'Remove home override';
      remove.hidden = selected === true || homeIndex >= (block().homes?.length ?? 0);
      actions.append(remove);
      row.append(actions);

      if (discoveredHomes.has(home.name?.trim?.().toUpperCase()) === true) {
        const heading = node('header', 'device-identity');
        heading.append(node('h3', '', home.name));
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
        row.append(heading);
      } else {
        const name = field(row, 'name', 'Home', schema.schema.properties.homes.items.properties.name, home.name, (value) => {
          home.name = value ?? '';
          changed();
        });
        name.required = true;
        name.addEventListener('blur', () => renderDevices());
      }

      const grid = node('div', 'field-grid home-override-fields');

      row.append(grid);
      field(
        grid,
        'exclude',
        'Exclude all devices from this home',
        { type: 'boolean', inherited: home.exclude === undefined },
        home.exclude ?? block().options?.exclude ?? false,
        (value) => {
          updateHome('exclude', value);
          renderDevices(false);
        },
      );
      field(grid, 'weather', 'Weather Station', { type: 'boolean' }, home.weather, (value) => {
        updateHome('weather', value);
      });
      // Allow elevation to be configured before enabling weather. An explicit
      // step keeps the native number arrows usable instead of step="any".
      field(
        grid,
        'elevation',
        'Elevation (m)',
        { ...schema.schema.properties.homes.items.properties.elevation, multipleOf: 1 },
        home.elevation,
        (value) => {
          updateHome('elevation', value);
        },
      );

      list.append(row);
    }

    positionEditors();
    if (entries.length === 0 && discoveredHomes.size === 0) {
      list.append(node('p', 'section-description', 'No home overrides. Add a home to configure its settings.'));
    }
  }

  function renderGallery() {
    const gallery = get('device-gallery');
    // Discovery replaces the inventory map; selection and setting edits do not.
    // Retain button and home disclosure nodes so browser focus stays on its owner.
    if (galleryInventory !== discoveredDevices || galleryTiles.size !== discoveredDevices.size) {
      galleryInventory = discoveredDevices;
      galleryTiles.clear();
      const openHomes = new Map(
        [...gallery.querySelectorAll('.device-home')].map((home) => [home.querySelector('h3').textContent, home.open !== false]),
      );
      // The editor may be inside a grid that discovery is about to replace.
      // Return it to its permanent host before removing those grid nodes.
      get('device-list-host').append(get('devices-list'));
      gallery.replaceChildren();
      const groups = new Map();
      for (const identity of discoveredDevices.values()) {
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
        const icon = node('img', 'device-art');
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
        icon.src = 'icons/' + artwork[identity.type] + '.png';
        icon.alt = '';
        icon.width = 80;
        icon.height = 80;
        const state = node('span', 'device-tile-state');
        tile.append(
          icon,
          node('span', 'device-tile-name', identity.name),
          node('span', 'device-meta', deviceDescription(identity).slice(identity.name.length + 3)),
          state,
        );
        const grid = groups.get(home);
        const index = grid.children.length;
        // Removal is a sibling control, never a button nested inside the tile.
        const card = node('div', 'device-tile-card');
        const remove = button('×', () => {
          const index = block().devices?.findIndex((entry) => entry.serialNumber?.trim?.().toUpperCase() === identity.serialNumber);
          if (index === undefined || index < 0) {
            return;
          }
          block().devices.splice(index, 1);
          changed();
          renderDevices();
          tile.focus({ preventScroll: true });
        });
        remove.className += ' icon-button remove-tile-override';
        remove.setAttribute('aria-label', 'Remove override for ' + identity.name);
        remove.title = 'Remove override for ' + identity.name;
        card.append(tile, remove);
        grid.append(card);
        galleryTiles.set(identity.serialNumber, { tile, state, grid, index, card, remove });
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
      discoveryAvailable === true
        ? (block().devices ?? []).filter((device) => {
            const serial = device.serialNumber?.trim?.().toUpperCase();
            return device === selectedOverride || (typeof serial === 'string' && serial !== '' && discoveredDevices.has(serial) === false);
          })
        : [];
    get('unmatched-overrides').hidden = entries.length === 0;
    if (
      unmatchedDiscovery !== discoveredDevices ||
      entries.length !== unmatchedInventory.length ||
      entries.some((entry, index) => entry !== unmatchedInventory[index])
    ) {
      unmatchedDiscovery = discoveredDevices;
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
        const card = node('div', 'device-tile-card');
        const tile = button('', () => {
          selectedDevice = undefined;
          selectedOverride = selectedOverride === device ? undefined : device;
          renderDevices();
        });
        tile.className = 'device-tile custom-settings';
        tile.setAttribute('aria-controls', 'devices-list');
        const icon = node('img', 'device-art');
        icon.src = 'icons/devices.png';
        icon.alt = '';
        icon.width = 80;
        icon.height = 80;
        const name = node('span', 'device-tile-name');
        const serial = node('span', 'device-meta');
        tile.append(icon, name, serial, node('span', 'device-tile-state', 'Not found in this discovery'));
        const remove = button('×', () => {
          const index = block().devices?.indexOf(device);
          if (index === undefined || index < 0) {
            return;
          }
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
        remove.className += ' icon-button remove-tile-override';
        remove.setAttribute('aria-label', 'Remove unmatched override');
        remove.title = 'Remove unmatched override';
        card.append(tile, remove);
        const index = gallery.children.length;
        gallery.append(card);
        unmatchedTiles.set(device, { tile, card, grid: gallery, index, name, serial, remove });
      }
    }
    for (const [device, { tile, name, serial, remove }] of unmatchedTiles) {
      name.textContent = typeof device.name === 'string' && device.name.trim() !== '' ? device.name : 'Device override';
      serial.textContent = device.serialNumber;
      remove.hidden = selectedOverride === device;
      remove.title = 'Remove override for ' + name.textContent + ' (' + device.serialNumber + ')';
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
  }

  function renderDevices(updateHomes = true) {
    if (updateHomes === true) {
      renderHomes();
    }
    if (selectedOverride !== undefined && (discoveryAvailable === false || block().devices?.includes(selectedOverride) !== true)) {
      selectedOverride = undefined;
    }
    if (selectedOverride !== undefined && discoveredDevices.has(selectedOverride.serialNumber?.trim?.().toUpperCase()) === true) {
      selectedDevice = selectedOverride.serialNumber.trim().toUpperCase();
      selectedOverride = undefined;
    }
    if (discoveredDevices.has(selectedDevice) === false) {
      selectedDevice = undefined;
    }
    renderGallery();
    renderUnmatchedGallery();

    const picker = get('device-picker');
    picker.replaceChildren();
    option(picker, '', 'Select a device');
    for (const device of discoveredDevices.values()) {
      if (block().devices?.some((entry) => entry.serialNumber?.trim?.().toUpperCase() === device.serialNumber) !== true) {
        option(picker, device.serialNumber, device.name + ' — ' + device.type + ' (' + device.serialNumber + ')');
      }
    }
    picker.value = '';
    picker.disabled = discovering === true || picker.children.length <= 1;
    get('device-picker-field').hidden = picker.children.length <= 1;
    const list = get('devices-list');

    list.replaceChildren();

    const entries = [...(block().devices ?? [])];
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
      // Tile selection reveals one editor. Incomplete entries and the manual
      // fallback remain editable without classifying them as discovered devices.
      const hasSerial = typeof device.serialNumber === 'string' && device.serialNumber.trim() !== '';
      row.hidden =
        selectedDevice !== undefined || selectedOverride !== undefined
          ? selected === false
          : (discoveryAvailable === true || discovering === true) && hasSerial;
      const actions = node('div', 'override-actions');
      const remove = button('×', () => {
        block().devices.splice(deviceIndex, 1);
        selectedDevice = undefined;
        changed();
        renderDevices();
      });

      remove.setAttribute('aria-label', 'Remove device override');
      remove.title = 'Remove device override';
      remove.className += ' icon-button remove-device-override';
      remove.hidden = selected === true || deviceIndex >= (block().devices?.length ?? 0);
      actions.append(remove);
      row.append(actions);
      const identity = discoveredDevices.get(device.serialNumber?.trim?.().toUpperCase());
      const updateDevice = (key, value) => {
        if (block().devices?.includes(device) !== true) {
          block().devices ??= [];
          block().devices.push(device);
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
      if (identity !== undefined) {
        // Discovery describes the device; neither its name nor its serial is an
        // editable override. Keep any saved configuration description untouched.
        const heading = node('header', 'device-identity');
        const title = node('div');
        title.append(node('h4', undefined, identity.name), node('p', 'device-meta', identity.type + ' · Serial ' + identity.serialNumber));
        heading.append(title);

        row.append(heading);
      } else {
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
        serial.required = true;
        serial.addEventListener('blur', () => {
          if (discoveredDevices.has(device.serialNumber?.trim?.().toUpperCase()) === true) {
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
      // Match runtime precedence against the current draft, so editing a home
      // exclusion also updates devices that have no explicit device override.
      const homeOptions = block().homes?.find(
        (home) => typeof identity?.homeName === 'string' && home.name?.trim?.().toUpperCase() === identity.homeName.toUpperCase(),
      );
      field(
        grid,
        'exclude',
        'Exclude device',
        {
          ...definitions.exclude,
          inherited: device.exclude === undefined,
        },
        device.exclude ?? homeOptions?.exclude ?? block().options?.exclude ?? false,
        (value) => {
          updateDevice('exclude', value);
        },
      );
      field(
        grid,
        'eveHistory',
        'Eve History',
        {
          ...definitions.eveHistory,
          inherited: device.eveHistory === undefined,
        },
        device.eveHistory ?? block().options?.eveHistory ?? optionDefinitions.eveHistory.default,
        (value) => {
          updateDevice('eveHistory', value);
        },
      );

      // Only expose options implemented by the identified plugin. Undiscovered
      // serials retain the common controls and all existing unknown overrides.
      const camera = [DEVICE_TYPE.CAMERA, DEVICE_TYPE.DOORBELL, DEVICE_TYPE.FLOODLIGHT].includes(identity?.type);
      const keys =
        camera === true
          ? ['motionCooldown', 'maxStreams', 'logMotionEvents', 'ffmpegDebug', 'ffmpegHWAccel', 'ffmpegTranscode']
          : identity?.type === DEVICE_TYPE.THERMOSTAT
            ? ['humiditySensor', 'fanDuration']
            : identity?.type === DEVICE_TYPE.HEATLINK
              ? ['hotwaterBoostTime', 'hotwaterMinTemp', 'hotwaterMaxTemp']
              : identity?.type === DEVICE_TYPE.PROTECT
                ? ['logMotionEvents']
                : [];
      if (identity?.type === DEVICE_TYPE.DOORBELL) {
        keys.unshift('doorbellCooldown');
      }
      // Inputs and switches use separate grids so an odd input count never
      // pulls a checkbox into the middle of a row of duration or text controls.
      const values = node('div', 'field-grid device-option-fields');
      const toggles = node('div', 'field-grid device-option-fields');
      for (const key of keys) {
        const labels = {
          motionCooldown: 'Motion cooldown (seconds)',
          maxStreams: 'Maximum live views',
          doorbellCooldown: 'Doorbell cooldown (seconds)',
          logMotionEvents: 'Log motion events',
          ffmpegDebug: 'FFmpeg debug logging',
          ffmpegHWAccel: 'FFmpeg hardware acceleration',
          ffmpegTranscode: 'Transcode video',
          humiditySensor: 'Humidity sensor',
          fanDuration: 'Fan duration',
          hotwaterBoostTime: 'Hot water boost duration',
          hotwaterMinTemp: 'Minimum hot water temperature (°C)',
          hotwaterMaxTemp: 'Maximum hot water temperature (°C)',
        };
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
        field(definition.type === 'boolean' ? toggles : values, key, labels[key], definition, displayValue, (next) => {
          // Preserve string-valued duration and temperature overrides in configuration.
          // Merely displaying a legacy duration never rewrites its stored value.
          updateDevice(
            key,
            next !== undefined && (cooldown === true || presets !== undefined || temperature === true)
              ? String(next) + (presets !== undefined ? 'm' : '')
              : next,
          );
        });
      }
      if (values.children.length > 0) {
        row.append(values);
      }
      if (toggles.children.length > 0) {
        row.append(toggles);
      }
      list.append(row);
    }
    positionEditors();
  }

  function editAccount(accountIndex, row) {
    // Isolate credential edits until Apply, retaining advanced account fields.
    // The header Enabled switch continues to stage independently of this draft.
    const panel = accountEditor;
    let open = true;
    let verified;

    const closeEditor = (restoreFocus = true) => {
      open = false;
      panel.hidden = true;
      panel.replaceChildren();
      editingAccount = undefined;
      selectedAccount = undefined;
      cancelAccountEdit = undefined;
      accountEditorHost.append(panel);
      renderAccounts();
      get('connection-toolbar').inert = false;

      homebridge.fixScrollHeight?.();
      if (restoreFocus === true) {
        accountTiles.get(accountIndex)?.tile.focus({ preventScroll: true });
      }
    };

    editingAccount = accountIndex;
    cancelAccountEdit = closeEditor;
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

    // Existing accounts retain their type; changing it requires a new connection.
    const draft = structuredClone(accounts()[accountIndex]);
    const initiallyExcluded = draft.exclude === true;

    const render = () => {
      panel.replaceChildren();
      const definitions = schema.schema.properties.accounts.items.properties;

      const usingSso = draft.type === ACCOUNT_TYPE.GOOGLE_HOME;
      for (const key of [
        'name',
        ...(usingSso === true
          ? ['refreshToken', 'deviceId']
          : draft.type === ACCOUNT_TYPE.GOOGLE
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
          draft[key],
          (value) => {
            setValue(draft, key, value);
            if (key !== 'name') {
              verified = undefined;
              feedback.textContent = '';
              feedback.className = 'account-status';
            }
          },
        );
        if (key === 'name') {
          const instructions = node('a', undefined, 'Sign-in instructions');
          instructions.href =
            'https://github.com/n0rt0nthec4t/homebridge-nest-accfactory#' +
            {
              [ACCOUNT_TYPE.GOOGLE]: 'google-account',
              [ACCOUNT_TYPE.NEST]: 'nest-account',
              [ACCOUNT_TYPE.GOOGLE_HOME]: 'google-home-account',
            }[draft.type];
          instructions.target = '_blank';
          instructions.rel = 'noopener noreferrer';
          const guidance = node('p');
          guidance.append(instructions);
          panel.append(guidance);
        }
      }

      field(panel, 'fieldTest', 'Use Field Test API', definitions.fieldTest, draft.fieldTest, (value) => {
        draft.fieldTest = value;
        verified = undefined;
        feedback.textContent = '';
        feedback.className = 'account-status';
      });

      if (usingSso === true) {
        field(panel, 'useHomeGraph', 'Use HomeGraph API (experimental)', definitions.useHomeGraph, draft.useHomeGraph, (value) => {
          draft.useHomeGraph = value;
          verified = undefined;
          feedback.textContent = '';
          feedback.className = 'account-status';
        });
      }

      const feedback = node('p', 'account-status');
      feedback.setAttribute('role', 'status');
      feedback.setAttribute('aria-live', 'polite');
      panel.append(feedback);

      const check = button('Check connection', async () => {
        if (connectionBusy === true) {
          return;
        }
        let candidate;
        try {
          candidate = {
            ...draft,
            ...accountCredentials(draft.type, {
              ...draft,
              ...(usingSso === true && draft.deviceId?.trim() === '' ? { deviceId: undefined } : {}),
            }),
          };
          if (usingSso === true && draft.deviceId?.trim() === '') {
            delete candidate.deviceId;
          }
        } catch (error) {
          feedback.className = 'account-status text-danger';
          feedback.textContent = error.message;
          return;
        }

        // Results belong to this edit and its exact input, even if Cancel, Apply
        // or another credential change happens before the request completes.
        const expected = fingerprint(draft);
        verified = undefined;
        check.disabled = true;
        feedback.className = 'account-status';
        feedback.textContent = 'Checking…';
        const state = await checkConnection(accountIndex, candidate);
        if (open !== true || fingerprint(draft) !== expected) {
          return;
        }
        check.disabled = false;
        feedback.className =
          state === 'success'
            ? 'account-status account-verified text-success'
            : state === 'timeout'
              ? 'account-status account-warning'
              : 'account-status account-error text-danger';
        feedback.textContent =
          state === 'success'
            ? 'Connection successful'
            : state === 'timeout'
              ? 'Connection timed out'
              : 'Connection failed. Check the sign-in fields.';
        verified = state === 'success' ? expected : undefined;
      });
      check.className += ' account-check';
      check.disabled = connectionBusy;

      const buttons = node('div', 'button-row');

      buttons.append(
        button('Cancel', () => closeEditor()),
        check,
        button(
          'Apply account',
          async () => {
            feedback.className = 'account-status text-danger';
            const checkedCurrent = verified !== undefined && verified === fingerprint(draft);
            if (typeof draft.name !== 'string' || draft.name.trim() === '') {
              feedback.textContent = 'Complete the account name and valid sign-in fields.';
              return;
            }
            try {
              const checked = accountCredentials(draft.type, {
                ...draft,
                ...(usingSso === true && typeof draft.deviceId === 'string' && draft.deviceId.trim() === '' ? { deviceId: undefined } : {}),
              });
              if (usingSso === true) {
                delete draft.deviceId;
              }
              draft.name = draft.name.trim();
              Object.assign(draft, checked);
            } catch (error) {
              feedback.textContent = error.message;
              return;
            }

            block().accounts ??= [];

            // Apply commits only this editor into the surrounding unsaved draft.
            // Connection status is invalidated when the sign-in fields change.
            // Preserve the account's enabled state independently of credential edits.
            if (accountIndex !== undefined) {
              draft.exclude = accounts()[accountIndex].exclude;
            }
            block().accounts[accountIndex ?? block().accounts.length] = draft;
            if (checkedCurrent === true) {
              connectionStates.set(accountIndex, { fingerprint: fingerprint(draft), state: 'success' });
            }
            changed();
            renderHomes();
            renderDevices();
            closeEditor();
            // Enabling is configuration, not proof of connectivity. Verify and
            // discover the applied account so its tile can show a real result.
            if (initiallyExcluded === true && draft.exclude !== true) {
              const expected = fingerprint(draft);
              // Startup or another manual check may still own the connection
              // controls. Wait without losing this explicit Apply action.
              while (connectionBusy === true && settingsClosed === false) {
                await connectionsSettled;
              }
              if (
                settingsClosed === false &&
                accounts()[accountIndex]?.exclude !== true &&
                fingerprint(accounts()[accountIndex]) === expected
              ) {
                await checkConnection(accountIndex);
              }
            }
          },
          true,
        ),
      );
      panel.append(buttons);
    };

    render();

    // The tile retains focus; fields are reached through normal keyboard navigation.
    homebridge.fixScrollHeight?.();
  }

  async function checkConnection(accountIndex, candidate, inventory) {
    // Saved enabled accounts verify and discover in one session. Disabled
    // accounts and unapplied credential edits only test authentication.
    if (connectionBusy === true && inventory === undefined) {
      return;
    }

    const account = candidate ?? accounts()[accountIndex];
    // A form check can update the tile immediately when it tests the saved
    // credentials. Changed credentials remain isolated until explicitly applied.
    const configured = candidate === undefined || fingerprint(account) === fingerprint(accounts()[accountIndex]);
    let state;

    if ([ACCOUNT_TYPE.GOOGLE, ACCOUNT_TYPE.NEST, ACCOUNT_TYPE.GOOGLE_HOME].includes(account?.type) === false) {
      return;
    }

    const expected = fingerprint(account);
    const extendInventory = inventory === undefined && configured === true && accounts()[accountIndex]?.exclude !== true;
    const discoveryGeneration = discoveryRequest;

    let settled;
    const completion = new Promise((resolve) => {
      settled = resolve;
    });
    connectionsSettled = Promise.allSettled([connectionsSettled, completion]);
    connectionChecks += 1;
    connectionBusy = true;
    get('open-connection').disabled = true;

    // Progress and failures belong to the account whose credentials were used.
    // Fingerprint each state so edits or removals cannot attach it to another account.
    const progress = { fingerprint: expected, state: 'pending' };
    if (configured === true) {
      connectionStates.set(accountIndex, progress);
    }
    renderAccounts();
    try {
      const result = await homebridge.request('/accounts/test', {
        type: account.type,
        ...(inventory !== undefined || extendInventory === true
          ? { discover: true, name: accounts()[accountIndex]?.name ?? account.name }
          : {}),
        ...(account.type === ACCOUNT_TYPE.GOOGLE_HOME
          ? { refreshToken: account.refreshToken, deviceId: account.deviceId, useHomeGraph: account.useHomeGraph === true }
          : account.type === ACCOUNT_TYPE.GOOGLE
            ? { issueToken: account.issueToken, cookie: account.cookie }
            : { access_token: account.access_token }),
        fieldTest: account.fieldTest === true,
      });

      if (configured === true && fingerprint(accounts()[accountIndex]) !== expected) {
        // The response belongs to removed or changed credentials; discard it
        // without replacing the new account's connection status or global settings notice.
        if (connectionStates.get(accountIndex) === progress) {
          connectionStates.delete(accountIndex);
        }

        return;
      }

      if (configured === true && connectionStates.get(accountIndex) !== progress) {
        // An Enabled change or a replacement check retired this operation.
        return;
      }

      // Publish inventory before changing orange to green. Closing or editing
      // accounts retires the whole startup snapshot, including late statuses.
      if (inventory !== undefined && inventory(result) !== true) {
        return;
      }
      if (
        extendInventory === true &&
        settingsClosed === false &&
        discoveryGeneration === discoveryRequest &&
        accounts()[accountIndex]?.exclude !== true &&
        result.status === 'success'
      ) {
        if (acceptAccountInventory(accounts()[accountIndex], result) === true) {
          const merged = publishAccountInventories();
          get('device-discovery-status').textContent = merged.status === 'partial' ? 'Discovery may be incomplete.' : '';
        } else {
          get('device-discovery-status').textContent = 'Connection verified, but discovery is unavailable. Use Discover to retry.';
        }
      }
      state = result.status === 'success' ? 'success' : result.status === 'timeout' ? 'timeout' : 'failed';
    } catch {
      state = 'failed';
    } finally {
      if (configured === true && connectionStates.get(accountIndex) === progress) {
        if (settingsClosed === false && fingerprint(accounts()[accountIndex]) === expected && state !== undefined) {
          connectionStates.set(accountIndex, { fingerprint: expected, state });
        } else {
          connectionStates.delete(accountIndex);
        }
      }
      connectionChecks -= 1;
      connectionBusy = connectionChecks > 0;
      settled();
      get('open-connection').disabled = connectionBusy;
      renderAccounts();
    }
    return state;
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
        const card = node('div', 'device-tile-card');
        const tile = button('', () => {
          const next = selectedAccount === index ? undefined : index;
          // Closing or switching tiles cancels only the unapplied credential
          // draft. The editor retires pending checks through its existing close path.
          cancelAccountEdit?.(false);
          selectedAccount = next;
          renderAccounts();
          if (next !== undefined) {
            const row = [...get('accounts-list').querySelectorAll('.account-row')].find((row) => row.id === 'account-' + next);
            editAccount(next, row);
          }
        });
        tile.setAttribute('aria-controls', 'accounts-list');
        const icon = node('img', 'device-art');
        icon.src = 'icons/account-unchecked.png';
        icon.alt = '';
        icon.width = 80;
        icon.height = 80;
        const name = node('span', 'device-tile-name');
        const provider = node(
          'span',
          'device-meta',
          {
            [ACCOUNT_TYPE.GOOGLE_HOME]: 'Google Home',
            [ACCOUNT_TYPE.GOOGLE]: 'Google (Nest)',
            [ACCOUNT_TYPE.NEST]: 'Nest',
          }[account.type] ?? 'Account',
        );
        const state = node('span', 'account-tile-status');
        tile.append(icon, name, provider, state);
        const remove = button('×', () => {
          cancelAccountEdit?.(false);
          selectedAccount = index;
          renderAccounts();
          accountTiles.get(index)?.requestRemoval?.();
        });
        remove.className += ' icon-button remove-account-tile';
        remove.setAttribute('aria-label', 'Remove account ' + (account.name ?? 'Unnamed account'));
        remove.title = 'Remove account ' + (account.name ?? 'Unnamed account');
        card.append(tile, remove);
        gallery.append(card);
        accountTiles.set(index, { tile, card, grid: gallery, index: position, name, state, icon, remove });
      }
    }
    for (const [index, { tile, name, state, icon, remove }] of accountTiles) {
      const account = accounts()[index];
      const checked = connectionStates.get(index);
      const status = checked?.fingerprint === fingerprint(account) ? checked.state : undefined;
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
    get('open-connection').disabled = connectionBusy === true;
    get('discover-devices').disabled = connectionBusy === true || discovering === true;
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
        // Retire the pending UI result immediately. Its bounded backend session
        // may finish later, but must not restore an obsolete orange/green badge.
        if (connectionStates.get(accountIndex)?.state === 'pending') {
          connectionStates.delete(accountIndex);
        }
        changed();
        renderAccounts();
        renderDevices();
        get(enabled.id).focus();
      });
      heading.append(node('div', 'account-name', account.name ?? 'Unnamed account'), enabledLabel);
      info.append(heading);
      // Pending/error state takes precedence over previous connection checks.
      // Fingerprint checks prevent account-index reuse from showing stale results.
      const savedState = connectionStates.get(accountIndex);
      const state = savedState?.fingerprint === fingerprint(account) ? savedState.state : undefined;

      // The tile badge owns the visible status. Retain a nonvisual live region
      // here so explicit connection checks still announce their result.
      const status = node(
        'span',
        state === 'success'
          ? 'account-status account-verified text-success'
          : state === 'failed'
            ? 'account-status account-error text-danger'
            : state === 'timeout'
              ? 'account-status account-warning'
              : state === 'pending'
                ? 'account-status account-pending'
                : 'account-status',
      );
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
            connectionStates.clear();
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
        const check = button(state === 'pending' ? 'Checking…' : 'Check connection', () => checkConnection(accountIndex));
        check.disabled = connectionBusy;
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
        cancelAccountEdit?.(false);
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
          check.disabled = connectionBusy;
        }
      }
      list.append(entry);
    }

    if (accounts().length === 0) {
      list.append(node('p', 'account-empty section-description', 'No accounts connected. Connect an account to get started.'));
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
    block().homes ??= [];
    block().homes.push({ name: '' });
    changed();
    renderHomes();
  });

  // Cache inventory by the saved credential identity. A successful account
  // check replaces only that account's inventory, leaving other accounts intact.
  function acceptAccountInventory(account, result) {
    const status = result?.discoveryStatus ?? result?.status;
    if (Array.isArray(result?.devices) !== true || ['success', 'partial'].includes(status) === false) {
      return false;
    }
    const key = fingerprint(account);
    const previous = discoveryInventories.get(key);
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
    if (suppliers.length > 0) {
      publishInventory(result, JSON.stringify(suppliers));
    }
    return result;
  }

  function publishInventory(result, snapshot) {
    discoveredDevices = new Map(result.devices.map((device) => [device.serialNumber, device]));
    discoveredHomes = new Map(result.homes.map((home) => [home.name.toUpperCase(), home]));
    // Sort the deduplicated inventory once per discovery. Gallery rows and
    // pickers share this order without changing saved overrides or identities.
    const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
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
    discoveryAccounts = [
      ...new Set(
        JSON.parse(snapshot)
          .filter((account) => account.exclude !== true)
          .map(fingerprint),
      ),
    ];
    discoveryAvailable = true;
    renderDevices();
  }

  async function discoverInventory(automatic = false) {
    if (
      settingsClosed === true ||
      discovering === true ||
      (automatic === false && (editingAccount !== undefined || connectionBusy === true))
    ) {
      return;
    }
    const selected = accounts().filter((account) => account.exclude !== true);
    const status = get('device-discovery-status');
    if (selected.length === 0) {
      if (automatic === true) {
        return;
      }
      status.textContent = 'Enable an account before discovering homes and devices.';
      return;
    }
    const snapshot = JSON.stringify(accounts());
    const request = ++discoveryRequest;
    discovering = true;
    selectedOverride = undefined;
    discoveryAvailable = false;
    const action = get('discover-devices');
    action.disabled = true;
    action.setAttribute('aria-busy', 'true');
    action.setAttribute('aria-label', 'Discovering homes and devices');
    status.textContent = '';
    get('home-discovery-progress').hidden = false;
    get('device-discovery-progress').hidden = false;
    renderDevices();
    const manualChecks =
      automatic === true
        ? []
        : accounts().flatMap((account, index) => {
            if (account.exclude === true) {
              return [];
            }
            const progress = { fingerprint: fingerprint(account), state: 'pending' };
            connectionStates.set(index, progress);
            return [{ index, progress }];
          });
    if (automatic === false) {
      renderAccounts();
    }
    try {
      let result;
      if (automatic === true) {
        let complete = true;
        let received = false;
        const pending = [...accounts().entries()].filter(([, account]) => account.exclude !== true);
        let next = 0;
        // Bounded workers let fast accounts populate tiles while a slower account
        // is still loading. Each response remains scoped to its startup snapshot.
        await Promise.all(
          Array.from({ length: Math.min(3, pending.length) }, async () => {
            while (next < pending.length) {
              const [index, account] = pending[next++];
              if (request !== discoveryRequest || snapshot !== JSON.stringify(accounts())) {
                break;
              }
              await checkConnection(index, undefined, (reply) => {
                if (request !== discoveryRequest || snapshot !== JSON.stringify(accounts())) {
                  return false;
                }
                const available = acceptAccountInventory(account, reply);
                complete = complete === true && available === true && reply.discoveryStatus === 'success';
                if (available === true) {
                  received = true;
                  publishAccountInventories();
                }
                return true;
              });
              // Network failures do not call the inventory callback.
              if (connectionStates.get(index)?.state !== 'success') {
                complete = false;
              }
            }
          }),
        );
        result = {
          devices: [...discoveredDevices.values()],
          homes: [...discoveredHomes.values()],
          status: received === true ? (complete === true ? 'success' : 'partial') : 'failed',
        };
      } else {
        result = await homebridge.request('/devices/discover', { accounts: structuredClone(selected), accountResults: true });
        const replies = new Map((result.accounts ?? []).map((reply) => [reply.index, reply]));
        for (const [inputIndex, { index, progress }] of manualChecks.entries()) {
          if (
            settingsClosed === true ||
            request !== discoveryRequest ||
            connectionStates.get(index) !== progress ||
            accounts()[index]?.exclude === true ||
            fingerprint(accounts()[index]) !== progress.fingerprint
          ) {
            continue;
          }
          const reply = replies.get(inputIndex);
          // Authentication and inventory completeness are separate outcomes.
          // Older hosts may omit verification, so retain their status fallback.
          const verification = reply?.verification ?? reply?.status ?? result.status;
          const state =
            ['success', 'partial'].includes(verification) === true ? 'success' : verification === 'timeout' ? 'timeout' : 'failed';
          connectionStates.set(index, { fingerprint: progress.fingerprint, state });
        }
      }
      if (request !== discoveryRequest) {
        return;
      }
      if (snapshot !== JSON.stringify(accounts())) {
        status.textContent = 'Accounts changed. Discover homes and devices again.';
        return;
      }
      if (Array.isArray(result?.devices) !== true || ['success', 'partial'].includes(result.status) !== true) {
        status.textContent =
          result?.status === 'timeout'
            ? 'Discovery timed out. Try again or add a home or device manually.'
            : 'Unable to discover homes and devices. Check account connections or add a home or device manually.';
        return;
      }
      if (automatic === false) {
        discoveryInventories.clear();
        for (const inventory of Array.isArray(result.accounts) === true ? result.accounts : []) {
          if (Number.isInteger(inventory.index) === true && selected[inventory.index] !== undefined) {
            acceptAccountInventory(selected[inventory.index], inventory);
          }
        }
        result = publishAccountInventories();
      }
      status.textContent =
        result.status === 'partial'
          ? 'Discovery may be incomplete.'
          : discoveredDevices.size === 0 && discoveredHomes.size === 0
            ? 'No homes or devices found.'
            : '';
    } catch {
      for (const { index, progress } of manualChecks) {
        if (settingsClosed === false && request === discoveryRequest && connectionStates.get(index) === progress) {
          connectionStates.set(index, { fingerprint: progress.fingerprint, state: 'failed' });
        }
      }
      status.textContent = 'Unable to discover homes and devices. Try again or add a home or device manually.';
    } finally {
      for (const { index, progress } of manualChecks) {
        if (connectionStates.get(index) === progress) {
          connectionStates.delete(index);
        }
      }
      discovering = false;
      renderAccounts();
      action.disabled = connectionBusy === true;
      action.setAttribute('aria-busy', 'false');
      action.setAttribute('aria-label', 'Discover homes and devices');
      get('home-discovery-progress').hidden = true;
      get('device-discovery-progress').hidden = true;
      renderDevices();
    }
  }

  get('discover-devices').addEventListener('click', async (event) => {
    event?.preventDefault();
    event?.stopPropagation();
    await discoverInventory();
  });

  get('home-picker').addEventListener('change', () => {
    const home = discoveredHomes.get(get('home-picker').value);
    if (home === undefined || discoveryIsCurrent() === false) {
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
    const identity = discoveredDevices.get(get('device-picker').value);
    if (identity === undefined || discoveryIsCurrent() === false) {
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
    block().devices ??= [];
    block().devices.push({ serialNumber: '' });
    changed();
    renderDevices();
  });

  get('cancel-settings').addEventListener('click', () => {
    // Closing settings never persists the draft; an in-flight check has its own deadline.
    settingsClosed = true;
    discoveryRequest += 1;
    homebridge.closeSettings();
  });

  get('save-settings').addEventListener('click', async () => {
    if (saving === true || settingsSnapshot() === savedSnapshot) {
      return;
    }

    // Finish validation before disabling edits, then flush every staged change
    // before asking Homebridge to persist. A failed save leaves the draft open.
    if (accountEditor.hidden !== true) {
      selectTab('accounts');
      message('Apply or cancel the account edit before saving.', true);

      return;
    }

    if (
      (block().homes ?? []).some((home) => typeof home.name !== 'string' || home.name.trim() === '') ||
      (block().devices ?? []).some((device) => typeof device.serialNumber !== 'string' || device.serialNumber.trim() === '')
    ) {
      selectedDevice = undefined;
      selectedHome = undefined;
      selectedOverride = undefined;
      renderDevices();
      selectTab((block().homes ?? []).some((home) => typeof home.name !== 'string' || home.name.trim() === '') ? 'homes' : 'devices');
      message('Complete the home names and device serial numbers before saving.', true);

      return;
    }

    for (const input of get('settings-form').querySelectorAll('input,select')) {
      // Hidden tabs and disclosures must be revealed before native validation
      // can focus an invalid control. Preserve invalid text for correction.
      if (input.validity?.valid === false) {
        const panel = input.closest('.settings-panel');
        if (panel !== null) {
          selectTab(tabs.find((key) => key + '-settings' === panel.id));
        }
        for (let ancestor = input.parentElement; ancestor !== null; ancestor = ancestor.parentElement) {
          if (ancestor.tagName === 'DETAILS') {
            ancestor.open = true;
          }
          if (ancestor.classList.contains('override-row') === true) {
            ancestor.hidden = false;
          }
        }
      }
      if (input.reportValidity() !== true) {
        return;
      }
    }

    saving = true;
    updateSaveState();
    get('settings-fields').disabled = true;
    try {
      await queueDraft();
      if (writeFailed === true) {
        return;
      }

      // Homebridge's native Save also opens the appropriate restart/child-bridge
      // dialog. The SDK save method only persists, so hand off after validation.
      let nativeSave;
      try {
        nativeSave = document.defaultView?.frameElement?.closest('.modal-content')?.querySelector('.modal-footer button.btn-primary');
      } catch {
        // Cross-origin hosts cannot expose their button; retain the SDK fallback.
      }
      if (nativeSave !== undefined && nativeSave !== null) {
        if (nativeSave.disabled !== true) {
          nativeSave.click();
        }
        return;
      }

      await homebridge.savePluginConfig();
      savedSnapshot = settingsSnapshot();
      homebridge.toast?.info?.('Settings saved. Restart Homebridge to apply changes.');
      homebridge.closeSettings();
    } catch {
      message('Unable to save settings. Your draft is retained; retry saving.', true);
    } finally {
      get('settings-fields').disabled = false;
      saving = false;
      updateSaveState();
    }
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
      if ((await queueDraft()) !== true) {
        configs = previous;
        updateSaveState();
        throw new Error('Unable to stage account');
      }

      if (pendingConnection !== undefined) {
        const accountIndex = accounts().findIndex((account) => fingerprint(account) === pendingConnection);
        if (accountIndex >= 0) {
          connectionStates.set(accountIndex, { fingerprint: pendingConnection, state: 'success' });
        }
      }
    },
    request: async (route, payload) => {
      const result = await homebridge.request(route, payload);
      if (route === '/accounts/test') {
        pendingConnection = result.status === 'success' ? fingerprint(payload) : undefined;
      }

      return result;
    },
    hideSchemaForm: () => {
      get('settings-form').hidden = true;
    },
    showSchemaForm: () => {
      // Release the temporary connection check before showing the settings again;
      // accepted credentials already live in the account draft, not this UI cache.
      pendingConnection = undefined;
      get('settings-form').hidden = false;
      renderAll();
    },
  };

  homebridge.hideSchemaForm();

  // The surrounding footer is hidden by our scoped styles. Keep its native Save
  // action enabled for our validated handoff and Homebridge's restart prompt.
  homebridge.enableSaveButton?.();
  await startSetup(guide, document);
  fitSettingsPopup(document);

  // Each enabled account authenticates and loads inventory through one bounded
  // session. Keep refresh disabled until startup releases its discovery ownership.
  await discoverInventory(true);
}

if (typeof window !== 'undefined' && window.homebridge !== undefined) {
  startSettings(window.homebridge, window.document).catch(() => {
    restoreSettingsWindow();
    window.document.getElementById('settings-status').textContent =
      'Unable to open custom settings. The standard settings form is available below.';
    window.homebridge.showSchemaForm();
    window.homebridge.enableSaveButton?.();
  });
}
