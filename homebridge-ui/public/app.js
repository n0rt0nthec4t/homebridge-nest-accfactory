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
// Code version 2026.11.30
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
  let pendingConnection;
  let fieldNumber = 0;
  let discoveredHomes = new Map(); // Names match the existing home configuration contract.
  let discoveredDevices = new Map(); // Identity only; never stored in configuration.
  let discoverySnapshot;
  let discoveryAvailable = false;
  let discoveryRequest = 0;
  let discovering = false;
  const accountEditor = get('manual-account-editor');
  const accountEditorHost = accountEditor.parentElement ?? get('accounts-settings');
  let editingAccount;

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
      // Boolean settings use checkboxes throughout the settings UI.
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

  function renderHomes() {
    // Both pickers share one account snapshot. Retire names as well as devices
    // when credentials or account selection changes, without altering overrides.
    if (discoverySnapshot !== JSON.stringify(accounts())) {
      if (discoveredHomes.size > 0 || discoveredDevices.size > 0) {
        get('device-discovery-status').textContent = 'Accounts changed. Discover homes and devices again.';
      }
      discoveryAvailable = false;
      discoveredHomes.clear();
      discoveredDevices.clear();
    }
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
    // Once inventory is available, additions use the discovered pickers. Account
    // changes or a failed discovery restore manual entry without removing overrides.
    get('add-home').hidden = discoveryAvailable === true;
    get('add-device').hidden = discoveryAvailable === true;
    const list = get('homes-list');

    list.replaceChildren();
    for (const [homeIndex, home] of (block().homes ?? []).entries()) {
      const row = node('article', 'override-row');
      const actions = node('div', 'override-actions');
      const remove = button('×', () => {
        block().homes.splice(homeIndex, 1);
        changed();
        renderDevices();
      });

      remove.setAttribute('aria-label', 'Remove home override');
      remove.title = 'Remove home override';
      actions.append(remove);
      row.append(actions);

      if (discoveredHomes.has(home.name?.trim?.().toUpperCase()) === true) {
        row.append(node('h3', '', home.name));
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
          home.exclude = value;
          changed();
          renderDevices();
        },
      );
      field(grid, 'weather', 'Enable Weather Station', { type: 'boolean' }, home.weather, (value) => {
        home.weather = value;
        changed();
        renderHomes();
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
          setValue(home, 'elevation', value);
          changed();
        },
      );

      list.append(row);
    }

    if ((block().homes?.length ?? 0) === 0) {
      list.append(node('p', 'section-description', 'No home overrides. Add a home to configure its settings.'));
    }
  }

  function renderDevices() {
    renderHomes();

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

    for (const [deviceIndex, device] of (block().devices ?? []).entries()) {
      const row = node('article', 'override-row');
      const actions = node('div', 'override-actions');
      const remove = button('×', () => {
        block().devices.splice(deviceIndex, 1);
        changed();
        renderDevices();
      });

      remove.setAttribute('aria-label', 'Remove device override');
      remove.title = 'Remove device override';
      actions.append(remove);
      row.append(actions);
      const identity = discoveredDevices.get(device.serialNumber?.trim?.().toUpperCase());
      const updateDevice = (key, value) => {
        setValue(device, key, value);
        // A discovered name makes edited JSON entries recognisable, but never
        // replaces a description supplied by the user or renames the accessory.
        if (identity !== undefined && (typeof device.name !== 'string' || device.name.trim() === '')) {
          device.name = deviceDescription(identity);
        }
        changed();
      };
      if (identity !== undefined) {
        // Discovery describes the device; neither its name nor its serial is an
        // editable override. Keep any saved configuration description untouched.
        const heading = node('header', 'device-identity');
        heading.append(
          node('h4', undefined, identity.name),
          node('p', 'device-meta', identity.type + ' · Serial ' + identity.serialNumber),
        );
        row.append(heading);
      } else {
        const serial = field(
          row,
          'serialNumber',
          'Serial number',
          schema.schema.properties.devices.items.properties.serialNumber,
          device.serialNumber,
          (value) => {
            device.serialNumber = value ?? '';
            changed();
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
        { ...definitions.exclude, inherited: device.exclude === undefined },
        device.exclude ?? homeOptions?.exclude ?? block().options?.exclude ?? false,
        (value) => {
          updateDevice('exclude', value);
        },
      );
      field(
        grid,
        'eveHistory',
        'Eve History',
        { ...definitions.eveHistory, inherited: device.eveHistory === undefined },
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
  }

  function editAccount(accountIndex, trigger, row) {
    // Isolate edits until Apply, retaining advanced fields from the original
    // account. Cancel discards only this editor's changes.
    const panel = accountEditor;
    const originId = trigger.id;
    let open = true;
    let verified;

    const closeEditor = () => {
      open = false;
      panel.hidden = true;
      panel.replaceChildren();
      editingAccount = undefined;
      accountEditorHost.append(panel);
      renderAccounts();
      get('google-home-toolbar').inert = false;
      get('connection-toolbar').inert = false;

      // Apply rebuilds account cards, so resolve the new button by its stable ID
      // instead of retaining a detached node. Cancel follows the same return path.
      homebridge.fixScrollHeight?.();
      document.defaultView.requestAnimationFrame(() => {
        if (panel.hidden === true) {
          const origin = get(originId);

          origin?.focus({ preventScroll: true });
        }
      });
    };

    editingAccount = accountIndex;
    for (const row of get('accounts-list').querySelectorAll('.account-row')) {
      row.inert = true;
    }
    get('google-home-toolbar').inert = true;
    row.inert = false;
    row.replaceChildren();
    row.append(panel);
    get('connection-toolbar').inert = true;
    panel.replaceChildren();
    panel.hidden = false;

    // Existing accounts retain their type; changing it requires a new connection.
    const draft = structuredClone(accounts()[accountIndex]);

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
        button('Cancel', closeEditor),
        check,
        button(
          'Apply account',
          () => {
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
          },
          true,
        ),
      );
      panel.append(buttons);
    };

    render();

    // Resize for the expanded card while keeping keyboard focus and page position
    // local to the edit; opening the form must not scroll the settings window.
    homebridge.fixScrollHeight?.();
    document.defaultView.requestAnimationFrame(() => {
      if (panel.hidden === false) {
        panel.querySelector('input')?.focus({ preventScroll: true });
      }
    });
  }

  async function checkConnection(accountIndex, candidate) {
    // Test authentication only; discard a reply if the account changed meanwhile.
    if (connectionBusy === true) {
      return;
    }

    const account = candidate ?? accounts()[accountIndex];
    const configured = candidate === undefined;
    let state;

    if ([ACCOUNT_TYPE.GOOGLE, ACCOUNT_TYPE.NEST, ACCOUNT_TYPE.GOOGLE_HOME].includes(account?.type) === false) {
      return;
    }

    const expected = fingerprint(account);

    connectionBusy = true;
    get('open-connection').disabled = true;

    // Progress and failures belong to the account whose credentials were used.
    // Fingerprint each state so edits or removals cannot attach it to another account.
    if (configured === true) {
      connectionStates.set(accountIndex, { fingerprint: expected, state: 'pending' });
    }
    renderAccounts();
    try {
      const result = await homebridge.request('/accounts/test', {
        type: account.type,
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
        connectionStates.delete(accountIndex);

        return;
      }

      state = result.status === 'success' ? 'success' : result.status === 'timeout' ? 'timeout' : 'failed';
    } catch {
      state = 'failed';
    } finally {
      if (configured === true && fingerprint(accounts()[accountIndex]) === expected && state !== undefined) {
        connectionStates.set(accountIndex, { fingerprint: expected, state });
      }
      connectionBusy = false;
      get('open-connection').disabled = false;
      renderAccounts();
    }
    return state;
  }

  function renderAccounts() {
    // Enable/disable edits the unsaved configuration; connection status independently
    // reports what this settings session has verified and never changes exclusion.
    const list = get('accounts-list');
    const hasGoogleHome = accounts().some((account) => account.type === ACCOUNT_TYPE.GOOGLE_HOME);
    const legacy = node('details', 'legacy-accounts');
    const legacyList = node('div', 'legacy-account-list');

    // One Add flow serves every account type; existing cards remain grouped
    // by their device service.
    get('open-connection').disabled = connectionBusy === true;

    // Retain the disclosure state when checks, toggles or edits rebuild the cards.
    legacy.open = list.querySelector('.legacy-accounts')?.open === true;
    const summary = node('summary');
    summary.append(node('span', 'nest-heading', 'Nest'));
    legacy.append(
      summary,
      node('p', 'section-description', 'Access devices through the Nest service using an existing Google or Nest account.'),
      node('p', 'account-guidance', 'Keep these accounts configured until all your devices are supported through Google Home.'),
      legacyList,
    );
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
      // Pending/error state takes precedence over previous connection checks.
      // Fingerprint checks prevent account-index reuse from showing stale results.
      const savedState = connectionStates.get(accountIndex);
      const state = savedState?.fingerprint === fingerprint(account) ? savedState.state : undefined;

      // Keep every check state beside the name, so checking and failures cannot
      // add a status row or change the card's height. Tooltips describe the mark.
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
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      status.setAttribute('aria-label', statusLabel);
      status.title = statusLabel;
      heading.querySelector('.account-name').append(status);

      const actions = node('div', 'button-row');
      const actionGroups = node('div', 'account-actions');
      const edit = button('Edit', (event) => editAccount(accountIndex, event.currentTarget, row));

      edit.id = 'edit-account-' + accountIndex;
      actions.append(edit);
      const removal = node('div', 'account-removal');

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
      const remove = button('Remove', () => {
        confirmation.hidden = false;
        confirmation.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        cancel.focus({ preventScroll: true });
      });
      const cancel = button('Cancel', () => {
        confirmation.hidden = true;
        remove.focus({ preventScroll: true });
      });
      const choices = node('div', 'button-row');
      choices.append(
        cancel,
        button(
          'Remove account',
          () => {
            block().accounts.splice(accountIndex, 1);
            connectionStates.clear();
            changed();
            renderAll();
          },
          true,
        ),
      );
      confirmation.append(question, choices);
      removal.append(remove);
      actionGroups.append(actions);
      if ([ACCOUNT_TYPE.GOOGLE, ACCOUNT_TYPE.NEST, ACCOUNT_TYPE.GOOGLE_HOME].includes(account.type) === true) {
        const connection = node('div', 'account-connection');
        const check = button(state === 'pending' ? 'Checking…' : 'Check connection', () => checkConnection(accountIndex));
        check.disabled = connectionBusy;
        connection.append(check);
        actionGroups.append(connection);
      }

      actionGroups.append(removal);
      row.inert = editingAccount !== undefined && editingAccount !== accountIndex;
      row.append(info, actionGroups);
      const entry = node('div', 'account-entry');
      entry.append(row, confirmation);
      // Keep an open editor with its account when a pending check redraws the cards.
      if (editingAccount === accountIndex) {
        row.replaceChildren();
        row.append(accountEditor);
        const check = accountEditor.querySelector('.account-check');
        if (check !== null) {
          check.disabled = connectionBusy;
        }
      }
      (account.type !== ACCOUNT_TYPE.GOOGLE_HOME ? legacyList : list).append(entry);
    }

    if (hasGoogleHome !== true) {
      list.append(node('p', 'account-empty section-description', 'No Google Home accounts configured.'));
    }
    if (legacyList.children.length === 0) {
      legacyList.append(node('p', 'account-empty section-description', 'No Nest accounts configured.'));
      legacy.querySelector('.account-guidance').hidden = true;
    }
    list.append(legacy);
    if (editingAccount === undefined) {
      accountEditorHost.append(accountEditor);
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
    block().homes ??= [];
    block().homes.push({ name: '' });
    changed();
    renderHomes();
  });

  get('discover-devices').addEventListener('click', async (event) => {
    // Activate discovery without toggling the surrounding disclosure heading.
    event?.preventDefault();
    event?.stopPropagation();
    if (discovering === true || editingAccount !== undefined) {
      return;
    }
    const selected = accounts().filter((account) => account.exclude !== true);
    const status = get('device-discovery-status');
    if (selected.length === 0) {
      status.textContent = 'Enable an account before discovering homes and devices.';
      return;
    }
    const snapshot = JSON.stringify(accounts());
    const request = ++discoveryRequest;
    discovering = true;
    discoveryAvailable = false;
    const action = get('discover-devices');
    action.disabled = true;
    action.setAttribute('aria-busy', 'true');
    action.setAttribute('aria-label', 'Discovering homes and devices');
    status.textContent = '';
    renderDevices();
    try {
      const result = await homebridge.request('/devices/discover', { accounts: structuredClone(selected) });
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
      const devices = result.devices.filter(
        (device) =>
          typeof device?.serialNumber === 'string' &&
          device.serialNumber.trim() !== '' &&
          typeof device.name === 'string' &&
          device.name.trim() !== '' &&
          Object.values(DEVICE_TYPE).includes(device.type) === true,
      );
      discoveredDevices = new Map(
        devices.map((device) => [
          device.serialNumber.trim().toUpperCase(),
          {
            serialNumber: device.serialNumber.trim().toUpperCase(),
            name: device.name,
            type: device.type,
            ...(typeof device.homeName === 'string' && device.homeName.trim() !== '' ? { homeName: device.homeName.trim() } : {}),
          },
        ]),
      );
      discoveredHomes = new Map(
        (Array.isArray(result.homes) === true ? result.homes : [])
          .filter((home) => typeof home?.name === 'string' && home.name.trim() !== '')
          .map((home) => [home.name.trim().toUpperCase(), { name: home.name.trim() }]),
      );
      discoverySnapshot = snapshot;
      discoveryAvailable = true;
      status.textContent =
        result.status === 'partial'
          ? 'Discovery may be incomplete.'
          : discoveredDevices.size === 0 && discoveredHomes.size === 0
            ? 'No homes or devices found.'
            : '';
    } catch {
      status.textContent = 'Unable to discover homes and devices. Try again or add a home or device manually.';
    } finally {
      discovering = false;
      action.disabled = false;
      action.setAttribute('aria-busy', 'false');
      action.setAttribute('aria-label', 'Discover homes and devices');
      renderDevices();
    }
  });

  get('home-picker').addEventListener('change', () => {
    const home = discoveredHomes.get(get('home-picker').value);
    if (home === undefined || discoverySnapshot !== JSON.stringify(accounts())) {
      return;
    }
    block().homes ??= [];
    if (block().homes.some((entry) => entry.name?.trim?.().toUpperCase() === home.name.toUpperCase()) !== true) {
      block().homes.push({ name: home.name });
      changed();
      renderDevices();
      const rows = get('homes-list').children;
      rows[rows.length - 1].scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });

  get('device-picker').addEventListener('change', () => {
    const identity = discoveredDevices.get(get('device-picker').value);
    if (identity === undefined || discoverySnapshot !== JSON.stringify(accounts())) {
      return;
    }
    block().devices ??= [];
    if (block().devices.some((device) => device.serialNumber?.trim?.().toUpperCase() === identity.serialNumber) !== true) {
      block().devices.push({ serialNumber: identity.serialNumber, name: deviceDescription(identity) });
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
    block().devices ??= [];
    block().devices.push({ serialNumber: '' });
    changed();
    renderDevices();
  });

  get('cancel-settings').addEventListener('click', () => {
    // Closing settings never persists the draft; an in-flight check has its own deadline.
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
      message('Apply or cancel the account edit before saving.', true);

      return;
    }

    if (
      (block().homes ?? []).some((home) => typeof home.name !== 'string' || home.name.trim() === '') ||
      (block().devices ?? []).some((device) => typeof device.serialNumber !== 'string' || device.serialNumber.trim() === '')
    ) {
      message('Complete the home names and device serial numbers before saving.', true);

      return;
    }

    for (const input of get('settings-form').querySelectorAll('input,select')) {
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

  // Check each enabled account once when settings opens. No device subscriptions
  // or background polling are started by this UI.
  for (const [accountIndex, account] of accounts().entries()) {
    if ([ACCOUNT_TYPE.GOOGLE, ACCOUNT_TYPE.NEST, ACCOUNT_TYPE.GOOGLE_HOME].includes(account.type) === true && account.exclude !== true) {
      await checkConnection(accountIndex);
    }
  }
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
