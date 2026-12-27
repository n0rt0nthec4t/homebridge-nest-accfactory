// Fabricated credentials exercise draft preservation, review and cancellation without network access.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { ACCOUNT_TYPE } from '../src/consts.js';
import { ACCOUNT_TYPE as UI_ACCOUNT_TYPE, DEVICE_TYPE } from '../homebridge-ui/public/constants.js';
import { stageAccount } from '../homebridge-ui/public/accounts.js';
import { accountCredentials } from '../homebridge-ui/public/credentials.js';
import { startSetup } from '../homebridge-ui/public/main.js';

const credentials = { issueToken: 'https://accounts.google.com/token', cookie: 'SIDCC=fabricated-cookie' };
const account = { name: 'Existing', type: 'google', ...credentials, exclude: true, custom: { preserve: true } };
const configs = [
  { platform: 'NestAccfactory', accounts: [account], homes: [{ name: 'Home' }], devices: [{ serialNumber: 'SERIAL' }], unknown: 1 },
];

for (let type of ['google', 'nest']) {
  test('reviewed ' + type + ' account preserves unknown configuration and rejects stale reconnects', () => {
    let fields = type === 'google' ? credentials : { access_token: 'fabricated-nest-token' };
    let before = structuredClone(configs);
    let result = stageAccount(configs, { name: ' Added ', type, credentials: fields });
    assert.deepEqual(configs, before);
    assert.deepEqual(result[0].accounts[1], { name: 'Added', type, ...fields });
    assert.deepEqual(result[0].homes, configs[0].homes);
    assert.deepEqual(result[0].devices, configs[0].devices);
    assert.equal(result[0].unknown, 1);
    assert.throws(() => stageAccount(configs, { name: 'Stale', type, credentials: fields, target: { index: 0, expected: '{}' } }));
  });
}

test('account staging validates credential type and Google destination', () => {
  for (let fields of [
    undefined,
    {},
    { ...credentials, issueToken: 'https://untrusted.invalid/token' },
    { ...credentials, issueToken: 'https://user:password@accounts.google.com/token' },
  ]) {
    assert.throws(() => stageAccount(configs, { name: 'Name', type: 'google', credentials: fields }));
  }
  assert.throws(() => stageAccount(configs, { name: 'Name', type: 'googlehome', credentials: {} }));
  let updated = stageAccount(configs, {
    name: 'Renamed',
    type: 'google',
    credentials,
    target: { index: 0, expected: JSON.stringify(account) },
  });
  assert.deepEqual(updated[0].accounts[0], { ...account, name: 'Renamed' });
});

class Element {
  setAttribute(name, value) {
    this[name] = value;
  }

  value = '';
  textContent = '';
  children = [];
  handlers = new Map();
  addEventListener(type, handler) {
    this.handlers.set(type, handler);
  }

  dispatchEvent(event) {
    return this.handlers.get(event.type)?.();
  }

  emit(type = 'click', event) {
    return this.handlers.get(type)?.(event);
  }

  append(child) {
    this.children.push(child);
  }

  replaceChildren() {
    this.children = [];
  }
}
async function ui(request, initial = configs, stage) {
  let elements = new Map();
  let document = {
    getElementById: (id) => {
      if (elements.has(id) !== true) {
        elements.set(id, new Element());
      }
      return elements.get(id);
    },
    createElement: () => new Element(),
  };
  let updates = [];
  let calls = [];
  let homebridge = {
    getPluginConfig: async () => structuredClone(initial),
    updatePluginConfig: async (next) => {
      await stage?.(next);
      updates.push(next);
    },
    showSchemaForm() {},
    hideSchemaForm() {},
    request: async (route, payload) => {
      calls.push({ route, payload });
      return request?.(route, payload) ?? { status: 'success' };
    },
  };
  let controls = await startSetup(homebridge, document);
  await controls.open('google');
  return { get: document.getElementById, updates, calls, controls };
}
for (let type of ['google', 'nest']) {
  test('guided ' + type + ' connection retains form input until adding the checked account', async () => {
    let flow = await ui();
    flow.get('account-type').value = type;
    flow.get('account-type').emit('change');
    assert.equal(flow.get('google-fields').hidden, type !== 'google');
    assert.equal(flow.get('account-type-field').hidden, false);
    assert.equal(flow.get('connection-heading').hidden, true);
    assert.deepEqual(
      flow.get('account-type').children.map((option) => option.textContent),
      ['Add Google Home account', 'Add Google (Nest) account', 'Add Nest account'],
    );
    flow.get('account-name').value = 'My account';
    flow.get('issue-token').value = credentials.issueToken;
    flow.get('account-cookie').value = credentials.cookie;
    flow.get('access-token').value = 'fabricated-nest-token';
    await flow.get('connect').emit();
    assert.equal(flow.calls[0].route, '/accounts/test');
    assert.equal(flow.calls[0].payload.type, type);
    assert.equal(flow.get('account-cookie').value, credentials.cookie);
    assert.equal(flow.get('access-token').value, 'fabricated-nest-token');
    assert.equal(flow.updates.length, 0);
    assert.equal(flow.get('connect')['data-connection-state'], 'success');
    assert.equal(flow.get('connect')['aria-busy'], 'false');
    assert.equal(flow.get('connection-status').textContent, 'Connection successful');
    assert.equal(flow.get('connection-status').className, 'account-status account-verified text-success connection-feedback');
    await flow.get('use-account').emit();
    assert.equal(flow.updates.length, 1);
    assert.equal(flow.updates[0][0].accounts[1].type, type);
  });
}

test('guided cancellation ignores late success without staging credentials', async () => {
  let pending = Promise.withResolvers();
  let flow = await ui((route) => (route === '/accounts/test' ? pending.promise : {}));
  flow.get('issue-token').value = credentials.issueToken;
  flow.get('account-cookie').value = credentials.cookie;
  let connecting = flow.get('connect').emit();
  await flow.get('cancel-connection').emit();
  pending.resolve({ status: 'success' });
  await connecting;
  await flow.get('use-account').emit();
  assert.equal(flow.updates.length, 0);
  assert.equal(flow.calls.length, 1);
});

// The settings host uses the real schema and the same wizard; these elements
// exercise its draft/discovery wiring without requiring a browser or live login.
class SettingsElement extends Element {
  hidden = false;

  getAttribute(name) {
    return this[name] ?? null;
  }

  replaceChildren(...children) {
    this.children = [];
    this.append(...children);
  }

  get classList() {
    return { contains: (name) => this.className?.split(' ').includes(name) === true };
  }

  closest(selector) {
    if (this.classList.contains(selector.slice(1)) === true) {
      return this;
    }
    return this.parentElement?.closest(selector) ?? null;
  }

  append(...children) {
    for (let child of children) {
      if (child.parentElement !== undefined) {
        child.parentElement.children = child.parentElement.children.filter((item) => item !== child);
      }
      child.parentElement = this;
      this.children.push(child);
    }
  }

  remove() {
    if (this.parentElement !== undefined) {
      this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
      this.parentElement = undefined;
    }
  }

  insertBefore(child, reference) {
    child.remove();
    let index = reference === null ? this.children.length : this.children.indexOf(reference);
    assert.ok(index >= 0);
    child.parentElement = this;
    this.children.splice(index, 0, child);
  }

  get previousElementSibling() {
    let siblings = this.parentElement?.children ?? [];
    return siblings[siblings.indexOf(this) - 1] ?? null;
  }

  after(child) {
    if (child.parentElement !== undefined) {
      child.parentElement.children = child.parentElement.children.filter((item) => item !== child);
    }
    let siblings = this.parentElement.children;
    child.parentElement = this.parentElement;
    siblings.splice(siblings.indexOf(this) + 1, 0, child);
  }

  contains(child) {
    return child === this || this.children.some((entry) => entry.contains(child));
  }

  setAttribute(key, value) {
    this[key] = value;
  }

  scrollIntoView(options) {
    this.scrollCalls = (this.scrollCalls ?? 0) + 1;
    this.scrollOptions = options;
  }

  focus(options) {
    this.focusOptions = options;
  }

  reportValidity() {
    return true;
  }

  setCustomValidity(message) {
    if (message !== '') {
      this.validity = { valid: false, customError: true };
    } else if (this.validity?.customError === true) {
      this.validity = { valid: true };
    }
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector) {
    let matches = (item) =>
      selector.split(',').includes(item.tag) === true ||
      (selector.startsWith('.') === true && item.className?.split(' ').includes(selector.slice(1)) === true);
    return this.children.flatMap((child) => [...(matches(child) === true ? [child] : []), ...child.querySelectorAll(selector)]);
  }
}
// Model Homebridge's footer outside the plugin document. SDK calls only gate
// its Save; the host alone persists, closes and handles failed saves.
function nativeFooter(document, persist) {
  let save = new SettingsElement();
  save.disabled = true;
  let close = new SettingsElement();
  let events = new Map();
  document.defaultView ??= {};
  document.defaultView.addEventListener = (type, handler) => events.set(type, handler);
  document.defaultView.removeEventListener = (type) => events.delete(type);
  save.addEventListener('click', async () => {
    await setImmediate();
    if (save.disabled === true) {
      return;
    }
    try {
      await persist();
      save.disabled = true;
    } catch {
      // Homebridge retains its footer and retryable draft after a save failure.
    }
  });
  close.addEventListener('click', () => events.get('pagehide')?.());
  return {
    save,
    close,
    enableSaveButton: () => {
      save.disabled = false;
    },
    disableSaveButton: () => {
      save.disabled = true;
    },
    get: (id) => (id === 'native-save' ? save : id === 'native-close' ? close : document.getElementById(id)),
  };
}

// Collapse the selected editor through its normal ×; account edits remain staged.
async function collapseAccount(get) {
  let entry = [...get('accounts-list').children].find((entry) => entry.hidden === false);
  await entry.querySelector('.close-account-settings').emit();
  await setImmediate();
}

// Tile order is visual; locate a saved account through its current display name.
function accountTile(get, index) {
  let row = [...get('accounts-list').querySelectorAll('.account-row')].find((row) => row.id === 'account-' + index);
  return [...get('account-gallery').querySelectorAll('.device-tile')].find(
    (tile) => tile.querySelector('.device-tile-name').textContent === row.querySelector('.account-name').textContent,
  );
}

test('settings host checks both account types and edits Nest credentials using the release schema', async () => {
  let { readFile } = await import('node:fs/promises');
  let { startSettings } = await import('../homebridge-ui/public/app.js');
  let schema = JSON.parse(await readFile(new URL('../config.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.customUi, true, 'Homebridge must be instructed to load the custom settings UI');
  let markup = await readFile(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8');
  for (let id of ['device-discovery-status', 'home-discovery-progress', 'device-discovery-progress']) {
    assert.ok(markup.includes('id="' + id + '" class="discovery-hint" role="status"'));
  }
  let markupIds = new Set([...markup.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
  let defaults = markup.match(/<details id="device-tools"[\s\S]*?<\/details>/)?.[0];
  assert.match(defaults, /<summary id="global-defaults-heading">Global defaults<\/summary>/);
  assert.doesNotMatch(defaults, /id="device-picker-field"|id="add-device"|More device settings/);
  assert.doesNotMatch(markup, /id="(?:(?:home|device)-picker(?:-field)?|home-tools)"/);
  assert.equal(markupIds.has('device-gallery'), true);
  assert.ok(markup.indexOf(defaults) < markup.indexOf('id="device-gallery"'));
  assert.equal(markupIds.has('connection-review'), false);
  assert.ok(markup.indexOf('id="account-name"') < markup.indexOf('id="google-home-refresh"'));
  assert.ok(markup.indexOf('id="access-token"') < markup.indexOf('id="field-test"'));
  assert.ok(markup.indexOf('id="field-test"') < markup.indexOf('id="connection-status"'));
  assert.match(markup, /<div id="homegraph-option" class="field setting-row" hidden>/, 'the last switch uses standard row spacing');
  let elements = new Map();
  let document = {
    getElementById: (id) => {
      if (elements.has(id) !== true) {
        let dynamic = [...elements.values()].flatMap((root) => root.querySelectorAll('button,input,select')).find((item) => item.id === id);
        if (dynamic !== undefined) {
          return dynamic;
        }
        assert.equal(markupIds.has(id), true, 'Missing settings element: ' + id);
        let item = new SettingsElement();
        item.id = id;
        elements.set(id, item);
      }
      return elements.get(id);
    },
    createElement: (tag) => {
      let item = new SettingsElement();
      item.tag = tag;
      return item;
    },
    defaultView: { requestAnimationFrame: (callback) => callback() },
  };
  let footer = nativeFooter(document, async () => {
    await bridge.savePluginConfig();
    bridge.closeSettings();
  });
  let get = footer.get;
  get('manual-account-editor').hidden = true;
  let requests = [];
  let saves = 0;
  let failSave = false;
  let closes = 0;
  let checkedStatus = 'success';
  let deferredCheck = undefined;
  let current = [
    {
      platform: 'NestAccfactory',
      accounts: [
        { ...account, exclude: false },
        { name: 'Nest', type: 'nest', access_token: 'fabricated-nest-token' },
        {
          name: 'Excluded',
          type: 'googlehome',
          refreshToken: 'fabricated-sso-token',
          deviceId: '11111111-2222-3333-4444-555555555555',
          exclude: true,
        },
      ],
      homes: [],
      devices: [],
    },
  ];
  let bridge = {
    enableSaveButton: footer.enableSaveButton,
    disableSaveButton: footer.disableSaveButton,
    savePluginConfig: async () => {
      saves += 1;
      if (failSave === true) {
        throw new Error('fabricated save failure');
      }
    },
    closeSettings: () => {
      closes += 1;
    },
    getPluginConfig: async () => structuredClone(current),
    getPluginConfigSchema: async () => schema,
    updatePluginConfig: async (next) => {
      current = next;
    },
    showSchemaForm() {},
    hideSchemaForm() {},
    request: async (route, payload) => {
      if (route === '/camera/supportsHKSV3') {
        return false;
      }
      requests.push({ route, payload });
      return deferredCheck ?? { status: checkedStatus };
    },
  };
  // Find cards by their configured identity regardless of grouping/order.
  let cards = () => {
    let rows = get('accounts-list').querySelectorAll('.account-row');
    return current[0].accounts.map((account, index) => rows.find((row) => row.id === 'account-' + index));
  };
  await startSettings(bridge, document);
  // Editing each supported account type keeps its credential form and saved type.
  for (let index = 0; index < current[0].accounts.length; index++) {
    let before = structuredClone(current[0].accounts[index]);
    let edit = accountTile(get, index);
    await edit.handlers.get('click')({ currentTarget: edit });
    let editor = get('manual-account-editor');
    assert.equal(editor.parentElement, cards()[index], 'editor opens inside the account card');
    assert.equal(editor.scrollCalls ?? 0, 0);
    assert.equal(editor.querySelector('input').focusOptions, undefined, 'opening a tile does not take keyboard focus');
    assert.equal(cards()[index].querySelector('.account-name').textContent, before.name);
    assert.deepEqual(
      cards()
        [index].querySelectorAll('button')
        .map((entry) => entry.textContent),
      [before.exclude === true ? 'Check connection' : 'Connected'],
    );
    assert.equal(get('accounts-list').inert === true, false, 'editor must remain interactive');
    assert.equal(cards()[index].inert, false);
    assert.equal(editor.querySelectorAll('select').length, 0);
    let instructions = editor.querySelector('a');
    assert.equal(
      instructions.href.split('#')[1],
      { google: 'google-account', nest: 'nest-account', googlehome: 'google-home-account' }[before.type],
    );
    assert.equal(instructions.rel, 'noopener noreferrer');
    assert.equal(
      editor.querySelectorAll('label').some((entry) => entry.textContent === 'Account type'),
      false,
    );
    let credentialLabel = { google: 'Cookie', nest: 'Access Token', googlehome: 'Refresh token' }[before.type];
    assert.equal(
      editor.querySelectorAll('input').some((input) => input.type === 'password'),
      false,
    );
    assert.equal(
      editor.querySelectorAll('label').some((entry) => entry.textContent === credentialLabel),
      true,
    );
    await collapseAccount(get);
    assert.equal(current[0].accounts[index].type, before.type);
    let restoredEdit = accountTile(get, index);
    assert.equal(restoredEdit.scrollCalls ?? 0, 0);
    assert.deepEqual(restoredEdit.focusOptions, { preventScroll: true });
    assert.equal(cards()[index].querySelector('.account-name').textContent, before.name);

    let reopen = accountTile(get, index);
    await reopen.handlers.get('click')({ currentTarget: reopen });
    let name = editor.querySelectorAll('input')[0];
    name.value = before.name + ' renamed';
    await name.handlers.get('change')();
    await collapseAccount(get);
    assert.equal(current[0].accounts[index].name, before.name + ' renamed');
    await accountTile(get, index).emit();
    let restoreName = editor.querySelector('input');
    restoreName.value = before.name;
    await restoreName.emit('input');
    await collapseAccount(get);
    assert.equal(cards()[index].querySelector('.account-name').textContent, before.name);
    assert.equal(editor.scrollCalls ?? 0, 0);
    let cancelledEdit = accountTile(get, index);
    assert.equal(cancelledEdit.scrollCalls ?? 0, 0);
    assert.deepEqual(cancelledEdit.focusOptions, { preventScroll: true });
  }
  assert.equal(get('accounts-list').children.length, current[0].accounts.length);
  assert.equal(get('accounts-list').children[0].querySelector('.account-name').textContent, 'Existing');
  assert.ok(markup.indexOf('id="connection-toolbar"') < markup.indexOf('id="account-gallery"'));
  assert.match(markup, /role="tablist"/);
  assert.match(markup, /id="open-connection"[^>]+class="btn btn-secondary"/);
  assert.match(markup, /id="tab-options"[\s\S]*?<\/div>[\s\S]*?id="discover-devices"[\s\S]*?<\/nav>/);
  assert.doesNotMatch(markup, /id="discover-homes"/);
  assert.doesNotMatch(markup.slice(markup.indexOf('id="accounts-settings"')), /id="discover-(homes|devices)"/);
  assert.match(markup, /id="devices-settings"[^>]+role="tabpanel"/);
  assert.equal(get('open-connection').disabled, false);
  assert.equal(get('native-save').disabled, true);
  await get('native-save').handlers.get('click')();
  assert.equal(saves, 0);
  assert.deepEqual(
    requests.filter((request) => request.route === '/accounts/discover').map((request) => request.payload.type),
    ['google', 'nest'],
  );
  assert.equal(
    requests.every((request) => request.route === '/accounts/discover'),
    true,
  );
  assert.equal(cards().length, 3);
  for (let [index, card] of cards().entries()) {
    assert.deepEqual(
      card.querySelectorAll('button').map((button) => button.textContent),
      [index === 2 ? 'Check connection' : 'Connected'],
    );
  }
  assert.deepEqual(
    cards().map((card) => card.querySelector('input').checked),
    [true, true, false],
  );
  assert.equal(cards()[2].querySelector('input').role, 'switch');

  assert.equal(cards()[2].querySelector('.account-status').title, 'Not checked');
  for (let card of cards().slice(0, 2)) {
    let status = card.querySelector('.account-status');
    assert.equal(status.textContent, '');
    assert.equal(status.className.includes('account-verified'), true);
    assert.equal(card.querySelector('.account-name').querySelector('.account-verified'), status);
    assert.equal(status['aria-label'], 'Connection checked successfully');
    assert.equal(status.className.includes('text-success'), true);
    assert.equal(
      card.querySelectorAll('button').some((button) => button.textContent === 'Refresh homes and devices'),
      false,
    );
  }
  // Exclusion skips the automatic login, but an explicit check still shows its
  // result and must never enable the account or persist the check status.
  for (let result of ['failed', 'timeout', 'success']) {
    checkedStatus = result;
    let check = cards()[2]
      .querySelectorAll('button')
      .find((button) => button['data-connection-state'] !== undefined);
    await check.handlers.get('click')();
    assert.deepEqual(requests.at(-1).payload, {
      type: 'googlehome',
      useHomeGraph: false,
      refreshToken: 'fabricated-sso-token',
      deviceId: '11111111-2222-3333-4444-555555555555',
      fieldTest: false,
    });
    let status = cards()[2].querySelector('.account-status');
    assert.equal(
      status.className.includes({ success: 'account-verified', failed: 'account-error', timeout: 'account-warning' }[result]),
      true,
    );
    assert.equal(
      status.title,
      {
        success: 'Connection checked successfully',
        failed: 'Connection failed. Check the sign-in fields.',
        timeout: 'Connection timed out',
      }[result],
    );
    assert.equal(cards()[2].querySelector('.account-name').querySelector('.account-status'), status);
    assert.equal(
      cards()[2]
        .querySelectorAll('p')
        .some((item) => item.className?.includes('account-status') === true),
      false,
    );
    assert.equal(current[0].accounts[2].exclude, true);
  }
  assert.equal(get('native-save').disabled, true, 'Connection checks do not change configuration');
  // Card toggles stage only exclude, preserving credentials and checked status.
  let beforeToggle = structuredClone(current[0].accounts[2]);
  let requestCount = requests.length;
  let enabled = cards()[2].querySelector('input');
  enabled.checked = true;
  await enabled.handlers.get('change')();
  await setImmediate();
  assert.deepEqual(current[0].accounts[2], { ...beforeToggle, exclude: false });
  assert.equal(get('native-save').disabled, false);
  assert.equal(cards()[2].className.includes('account-excluded'), false);
  assert.equal(cards()[2].querySelector('.account-name').querySelector('.account-verified').title, 'Connection checked successfully');
  enabled = cards()[2].querySelector('input');
  enabled.checked = false;
  await enabled.handlers.get('change')();
  await setImmediate();
  assert.deepEqual(current[0].accounts[2], beforeToggle);
  assert.equal(get('native-save').disabled, true, 'Reverting the toggle restores the saved draft');
  // Accounts without an explicit exclude:false also return to the same enabled state.
  let defaultEnabled = cards()[1].querySelector('input');
  defaultEnabled.checked = false;
  await defaultEnabled.handlers.get('change')();
  await setImmediate();
  assert.equal(get('native-save').disabled, false);
  defaultEnabled = cards()[1].querySelector('input');
  defaultEnabled.checked = true;
  await defaultEnabled.handlers.get('change')();
  await setImmediate();
  assert.equal(get('native-save').disabled, true);
  assert.equal(cards()[2].className.includes('account-excluded'), true);
  assert.equal(requests.length, requestCount);
  assert.equal(saves, 0);
  assert.deepEqual(
    cards()[2]
      .querySelectorAll('button')
      .filter((button) => button.disabled === true)
      .map((button) => button.textContent),
    [],
  );

  for (let status of ['failed', 'timeout']) {
    checkedStatus = status;
    let check = cards()[1]
      .querySelectorAll('button')
      .find((button) => button['data-connection-state'] !== undefined);
    await check.handlers.get('click')();
    let text = cards()[1].querySelector('.account-status');
    assert.equal(text.className.includes(status === 'timeout' ? 'account-warning' : 'account-error'), true);
    assert.equal(text.className.includes('text-success'), false);
  }
  let pending = Promise.withResolvers();
  deferredCheck = pending.promise;
  let check = cards()[1]
    .querySelectorAll('button')
    .find((button) => button['data-connection-state'] !== undefined);
  let checking = check.handlers.get('click')();
  let nestCard = cards()[1];
  assert.equal(nestCard.querySelector('.account-status').title, 'Checking connection');
  assert.equal(nestCard.querySelector('.account-name').querySelector('.account-status'), nestCard.querySelector('.account-status'));
  assert.equal(get('native-save').disabled, true);
  let edit = accountTile(get, 1);
  await edit.handlers.get('click')({ currentTarget: edit });
  let labels = get('manual-account-editor')
    .querySelectorAll('label')
    .map((label) => label.textContent);
  assert.equal(labels.includes('Access Token'), true);
  assert.equal(labels.includes('Master Token'), false);
  assert.equal(labels.includes('Exclude account'), false);
  assert.equal(current[0].accounts[1].access_token, 'fabricated-nest-token');
  // A pending check may finish while the card is expanded. Its redraw must
  // retain the current edit, and Apply must invalidate the old credential check.
  let excludedBeforeEdit = current[0].accounts[1].exclude;
  pending.resolve({ status: 'success' });
  await checking;
  let editor = get('manual-account-editor');
  assert.equal(editor.parentElement, cards()[1], 'redrawing preserves the open editor inside the card');
  let label = editor.querySelectorAll('label').find((entry) => entry.textContent === 'Access Token');
  let input = editor.querySelectorAll('input').find((entry) => entry.id === label.htmlFor);
  input.value = 'replacement-nest-token';
  await input.handlers.get('change')();
  await collapseAccount(get);
  pending.resolve({ status: 'success' });
  await checking;
  let status = cards()[1].querySelector('.account-status');
  assert.equal(status.title, 'Not checked');
  assert.equal(status.className.includes('text-success'), false);
  assert.equal(current[0].accounts[1].access_token, 'replacement-nest-token');
  assert.equal(current[0].accounts[1].exclude, excludedBeforeEdit);
  assert.equal(saves, 0);
  assert.equal(get('native-save').disabled, false);
  failSave = true;
  await get('native-save').handlers.get('click')();
  assert.equal(saves, 1);
  assert.equal(closes, 0);
  assert.equal(get('native-save').disabled, false, 'Failed saves remain retryable');
  failSave = false;
  await get('native-save').handlers.get('click')();
  assert.equal(saves, 2);
  assert.equal(closes, 1);
  assert.equal(get('native-save').disabled, true);

  // Account removal stays confirmed and uses the same final Save flow.
  let home = get('accounts-list')
    .querySelectorAll('.account-entry')
    .find((entry) => entry.querySelector('.account-row') === cards()[2]);
  await get('account-gallery').querySelectorAll('.remove-account-tile')[0].emit();
  home = get('accounts-list').querySelectorAll('.account-entry')[2];
  assert.equal(home.querySelector('.account-removal-panel').hidden, false);
  assert.equal(current[0].accounts.length, 3, 'the first click does not remove an account');
  await home
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Cancel')
    .handlers.get('click')();
  assert.equal(home.querySelector('.account-removal-panel').hidden, true, 'Cancel closes the panel without removal');
  await get('account-gallery').querySelectorAll('.remove-account-tile')[0].emit();
  home = get('accounts-list').querySelectorAll('.account-entry')[2];
  await home
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Remove account')
    .handlers.get('click')();
  assert.equal(get('accounts-list').children.length, current[0].accounts.length);
  assert.deepEqual(
    cards().map((card) => card.querySelector('.account-name').textContent),
    ['Existing', 'Nest'],
  );
  assert.equal(get('open-connection').disabled, false);
  await setImmediate();
  assert.equal(get('native-save').disabled, false, 'removal still uses the normal Save flow');
  while (get('accounts-list').querySelector('.account-row') !== null) {
    await get('account-gallery').querySelectorAll('.remove-account-tile')[0].emit();
    let card = get('accounts-list').querySelectorAll('.account-entry')[0];
    await card
      .querySelectorAll('button')
      .find((button) => button.textContent === 'Remove account')
      .handlers.get('click')();
  }
  assert.equal(
    get('accounts-list').querySelector('.account-empty').textContent,
    'No accounts connected. Connect an account to get started',
  );
  assert.equal(get('open-connection').disabled, false, 'Nest setup remains available with no configured accounts');
});

for (let changedField of ['refreshToken', 'deviceId', undefined]) {
  test('removed account checks cannot attach to a replacement: ' + (changedField ?? 'same credentials'), async () => {
    let { readFile } = await import('node:fs/promises');
    let { startSettings } = await import('../homebridge-ui/public/app.js');
    let schema = JSON.parse(await readFile(new URL('../config.schema.json', import.meta.url), 'utf8'));
    let elements = new Map();
    let get = (id) => {
      let dynamic = [...elements.values()].flatMap((root) => root.querySelectorAll('button,input,select')).find((item) => item.id === id);
      if (dynamic !== undefined) {
        return dynamic;
      }
      if (elements.has(id) !== true) {
        elements.set(id, new SettingsElement());
      }
      return elements.get(id);
    };
    let document = {
      getElementById: get,
      createElement: (tag) => Object.assign(new SettingsElement(), { tag }),
      defaultView: { requestAnimationFrame: (callback) => callback() },
    };
    get('manual-account-editor').hidden = true;
    let first = { name: 'A', type: 'googlehome', refreshToken: 'fabricated-refresh', deviceId: 'fixture-device', exclude: true };
    let second = { ...first, name: 'B', ...(changedField !== undefined ? { [changedField]: 'fabricated-replacement' } : {}) };
    let draft = [{ platform: 'NestAccfactory', accounts: [first, second] }];
    let finishCheck = undefined;
    let requests = 0;
    await startSettings(
      {
        getPluginConfig: async () => structuredClone(draft),
        getPluginConfigSchema: async () => schema,
        updatePluginConfig: async (next) => {
          draft = next;
        },
        hideSchemaForm() {},
        showSchemaForm() {},
        request: (route) => {
          if (route === '/camera/supportsHKSV3') {
            return false;
          }
          requests += 1;
          return new Promise((resolve) => {
            finishCheck = resolve;
          });
        },
      },
      document,
    );
    let entries = () => get('accounts-list').querySelectorAll('.account-entry');
    let button = (entry, label) => entry.querySelectorAll('button').find((item) => item.textContent === label);
    let pending = button(entries()[0], 'Check connection').handlers.get('click')();
    await get('account-gallery').querySelectorAll('.remove-account-tile')[0].emit();
    await button(entries()[0], 'Remove account').handlers.get('click')();
    await setImmediate();
    assert.equal(draft[0].accounts.length, 1);
    assert.equal(draft[0].accounts[0].name, 'B');
    finishCheck({ status: 'success' });
    await pending;
    assert.equal(requests, 1, 'only the removed account was checked');
    assert.equal(entries()[0].querySelector('.account-status').title, 'Not checked');
    assert.equal(button(entries()[0], 'Check connection').disabled, false);
  });
}

for (let [type, fields] of [
  ['googlehome', { 'google-home-refresh': 'fabricated-refresh' }],
  ['google', { 'issue-token': credentials.issueToken, 'account-cookie': credentials.cookie }],
  ['nest', { 'access-token': 'fabricated-token' }],
]) {
  test('guided ' + type + ' accepts the first click when the last field commits on blur', async () => {
    let pending = Promise.withResolvers();
    let flow = await ui(() => pending.promise);
    await flow.controls.open(type);
    let last = undefined;
    for (let [id, value] of Object.entries(fields)) {
      last = flow.get(id);
      last.value = value;
      await last.emit('input');
    }
    let check = flow.get('connect');
    assert.equal(check.disabled, false);
    let checking = check.emit();
    await last.emit('change');
    assert.equal(check.textContent, 'Checking…');
    assert.equal(flow.calls.length, 1);
    pending.resolve({ status: 'success' });
    await checking;
    assert.equal(check.textContent, 'Connected');
    assert.equal(flow.get('use-account').disabled, false);
  });

  test('guided ' + type + ' requires every sign-in field before checking and after a late reply', async () => {
    let pending = Promise.withResolvers();
    let flow = await ui(() => pending.promise);
    await flow.controls.open(type);
    let check = flow.get('connect');
    assert.equal(check.disabled, true);
    await check.emit();
    assert.equal(flow.calls.length, 0);
    for (let [id, value] of Object.entries(fields)) {
      assert.equal(check.disabled, true);
      flow.get(id).value = value;
      await flow.get(id).emit('input');
    }
    for (let [id, value] of Object.entries(fields)) {
      assert.equal(check.disabled, false);
      flow.get(id).value = '   ';
      await flow.get(id).emit('input');
      assert.equal(check.disabled, true);
      await check.emit();
      assert.equal(flow.calls.length, 0);
      flow.get(id).value = value;
      await flow.get(id).emit('change');
    }
    assert.equal(check.disabled, false);
    let checking = check.emit();
    assert.equal(flow.calls.length, 1);
    let field = flow.get(Object.keys(fields)[0]);
    field.value = '';
    await field.emit('input');
    pending.resolve({ status: 'success' });
    await checking;
    assert.equal(check.disabled, true);
    assert.equal(flow.get('use-account').disabled, true);
    assert.equal(check.textContent, 'Check connection');
  });
}

test('Google Home checks show invalid input and clear the feedback on correction', async () => {
  let requests = 0;
  let flow = await ui(async () => {
    requests++;
    return { status: 'success' };
  });
  await flow.get('open-connection').emit();
  let feedback = flow.get('connection-status');
  let check = flow.get('connect');
  assert.equal(feedback.className, 'account-status connection-feedback');
  flow.get('google-home-refresh').value = 'invalid token';
  await flow.get('google-home-refresh').emit('input');
  assert.equal(check.disabled, false);
  await check.emit();
  assert.equal(requests, 0);
  assert.equal(check['data-connection-state'], 'failed');
  assert.equal(check.textContent, 'Sign-in failed');
  assert.equal(feedback.textContent, 'Invalid Google Home sign-in result');
  assert.equal(feedback.className, 'account-status account-error text-danger connection-feedback');
  assert.equal(check.title, feedback.textContent);
  assert.equal(flow.get('use-account').disabled, true);

  flow.get('google-home-refresh').value = homeCredentials.refreshToken;
  await flow.get('google-home-refresh').emit('input');
  assert.equal(check['data-connection-state'], 'idle');
  assert.equal(check.textContent, 'Check connection');
  assert.equal(feedback.textContent, '');
  assert.equal(feedback.className, 'account-status connection-feedback');
  await check.emit();
  assert.equal(requests, 1);
  assert.equal(check['data-connection-state'], 'success');
  assert.equal(check.textContent, 'Connected');
});

for (let status of ['failed', 'timeout', 'unexpected']) {
  test('guided connection never stages failed or unknown check status: ' + status, async () => {
    let flow = await ui(async () => ({ status }));
    flow.get('issue-token').value = credentials.issueToken;
    flow.get('account-cookie').value = credentials.cookie;
    await flow.get('connect').emit();
    assert.equal(flow.get('connection-status').className.includes(status === 'timeout' ? 'account-warning' : 'account-error'), true);
    await flow.get('use-account').emit();
    assert.equal(flow.updates.length, 0);
  });
}

test('browser account type constants match runtime values and reject non-SSO credentials for Google Home', () => {
  assert.deepEqual(UI_ACCOUNT_TYPE, ACCOUNT_TYPE);
  assert.throws(
    () => stageAccount(configs, { name: 'Future', type: UI_ACCOUNT_TYPE.GOOGLE_HOME, credentials }),
    /Invalid Google Home sign-in result/,
  );
});

const homeCredentials = { refreshToken: 'fabricated-home-refresh', deviceId: '11111111-2222-3333-4444-555555555555' };

test('Connect Account always opens add mode without an account-target dropdown', async () => {
  let { readFile } = await import('node:fs/promises');
  let markup = await readFile(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8');
  assert.equal(markup.includes('id="account-target"'), false);
  let flow = await ui();
  await flow.controls.open('google', 0);
  assert.equal(flow.get('connection-heading').textContent, 'Reconnect account');
  await flow.get('cancel-connection').emit();
  await flow.get('open-connection').emit();
  assert.equal(flow.get('account-type').value, 'googlehome');
  flow.get('account-type').value = 'google';
  flow.get('account-type').emit('change');
  assert.equal(flow.get('account-type').disabled, false);
  flow.get('issue-token').value = credentials.issueToken;
  flow.get('account-cookie').value = credentials.cookie;
  await flow.get('connect').emit();
  await flow.get('use-account').emit();
  assert.equal(flow.updates[0][0].accounts.length, 2);
  assert.deepEqual(flow.updates[0][0].accounts[0], account);
});

test('Reconnect opens the named card directly and updates only that target', async () => {
  let flow = await ui();
  await flow.controls.open('google', 0);
  assert.equal(flow.get('connection-heading').textContent, 'Reconnect account');
  assert.equal(flow.get('account-name').value, account.name);
  assert.equal(flow.get('account-type').disabled, true);
  flow.get('issue-token').value = credentials.issueToken;
  flow.get('account-cookie').value = 'fabricated-replacement';
  await flow.get('connect').emit();
  assert.equal(flow.get('use-account').textContent, 'Apply account');
  await flow.get('use-account').emit();
  assert.equal(flow.updates[0][0].accounts.length, 1);
  assert.deepEqual(flow.updates[0][0].accounts[0], { ...account, cookie: 'fabricated-replacement' });
});

test('Google Home imports only validated persistent fields and rejects master-token or malformed results', () => {
  assert.deepEqual(
    accountCredentials(UI_ACCOUNT_TYPE.GOOGLE_HOME, {
      type: 'googlehome',
      ...homeCredentials,
      name: 'Untrusted',
      exclude: true,
      accessToken: 'must-not-import',
      masterToken: 'must-not-import',
    }),
    homeCredentials,
  );
  for (let value of [
    null,
    [],
    {},
    { type: 'nest', ...homeCredentials },
    { master_token: 'fake-master' },
    { ...homeCredentials, refreshToken: 'private\nvalue' },
    { ...homeCredentials, refreshToken: 'x'.repeat(8193) },
    { ...homeCredentials, deviceId: 'bad-device' },
  ]) {
    assert.throws(() => accountCredentials(UI_ACCOUNT_TYPE.GOOGLE_HOME, value), { message: 'Invalid Google Home sign-in result' });
  }
});

test('Google Home reconnect stages new credentials without changing unrelated fields or inheriting a stale device ID', () => {
  let original = { name: 'Home', type: 'googlehome', ...homeCredentials, exclude: true, advanced: 1, useHomeGraph: true };
  let before = [{ platform: 'NestAccfactory', accounts: [original], options: { debug: true } }];
  let next = stageAccount(before, {
    name: 'Updated',
    type: 'googlehome',
    credentials: { refreshToken: 'new-fake-refresh' },
    target: { index: 0, expected: JSON.stringify(original) },
  });
  assert.deepEqual(next[0].accounts[0], {
    name: 'Updated',
    type: 'googlehome',
    refreshToken: 'new-fake-refresh',
    exclude: true,
    advanced: 1,
    useHomeGraph: true,
  });
  assert.deepEqual(before[0].accounts[0], original);
  assert.deepEqual(next[0].options, before[0].options);
  assert.throws(
    () => stageAccount(before, { name: 'Updated', type: 'googlehome', credentials: homeCredentials, target: { index: 0, expected: '{}' } }),
    /configuration changed/,
  );
});

test('Google Home setup checks pasted fields and adds from the same form', async () => {
  let flow = await ui();
  await flow.get('open-connection').emit();
  assert.equal(flow.get('connection-heading').textContent, 'Add Google Home account');
  assert.equal(flow.get('account-type-field').hidden, false);
  assert.equal(flow.get('connection-heading').hidden, true);
  flow.get('google-home-refresh').value = homeCredentials.refreshToken;
  flow.get('google-home-device').value = homeCredentials.deviceId;
  await flow.get('connect').emit();
  assert.deepEqual(flow.calls[0].payload, { type: 'googlehome', ...homeCredentials, fieldTest: false, useHomeGraph: false });
  assert.equal(flow.get('google-home-refresh').value, homeCredentials.refreshToken);
  assert.equal(flow.get('google-home-device').value, homeCredentials.deviceId);
  assert.equal(flow.updates.length, 0);
  flow.get('account-name').value = 'New Home';
  await flow.get('use-account').emit();
  assert.deepEqual(flow.updates[0][0].accounts[1], { name: 'New Home', type: 'googlehome', ...homeCredentials });
});

test('Google Home cancellation rejects a late check without adding or exposing the imported credential', async () => {
  let pending = Promise.withResolvers();
  let flow = await ui(() => pending.promise);
  await flow.get('open-connection').emit();
  flow.get('google-home-refresh').value = homeCredentials.refreshToken;
  flow.get('google-home-device').value = homeCredentials.deviceId;
  let checking = flow.get('connect').emit();
  await flow.get('cancel-connection').emit();
  pending.resolve({ status: 'success' });
  await checking;
  await flow.get('use-account').emit();
  assert.equal(flow.updates.length, 0);
  assert.equal(flow.get('google-home-refresh').value, '');
});

test('one Connect Account selector switches every supported type and rejects unknown types', async () => {
  let { readFile } = await import('node:fs/promises');
  let markup = await readFile(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8');
  assert.equal(markup.includes('Manual setup'), false);
  assert.equal(markup.includes('open-google-home'), false);
  assert.equal([...markup.matchAll(/id="open-connection"/g)].length, 1);
  let flow = await ui();
  await flow.get('open-connection').emit();
  assert.deepEqual(
    flow.get('account-type').children.map((option) => option.value),
    ['googlehome', 'google', 'nest'],
  );
  assert.equal(flow.get('account-type').disabled, false);
  assert.equal(flow.get('account-type').value, 'googlehome');
  assert.equal(flow.get('account-name').value, 'Google Home');
  for (let type of ['google', 'nest', 'googlehome']) {
    flow.get('google-home-refresh').value = 'fabricated-previous-type';
    flow.get('account-type').value = type;
    flow.get('account-type').emit('change');
    assert.equal(flow.get('google-fields').hidden, type !== 'google');
    assert.equal(flow.get('nest-fields').hidden, type !== 'nest');
    assert.equal(flow.get('google-home-fields').hidden, type !== 'googlehome');
    assert.equal(flow.get('google-home-refresh').value, '');
    assert.equal(flow.get('use-account').disabled, true);
    assert.equal(flow.get('account-name').value, { google: 'Google', nest: 'Nest', googlehome: 'Google Home' }[type]);
  }
  flow.get('account-name').value = 'My custom name';
  flow.get('account-type').value = 'google';
  flow.get('account-type').emit('change');
  assert.equal(flow.get('account-name').value, 'My custom name');
  flow.get('account-type').value = 'unsupported';
  await flow.get('connect').emit();
  assert.equal(flow.calls.length, 0);
  flow.get('account-type').emit('change');
  assert.equal(flow.get('account-type').value, 'googlehome');
});

test('Google Nest shows and submits only website credentials, including after switching from Google Home', async () => {
  let flow = await ui();
  assert.equal(flow.get('google-home-fields').hidden, true);
  assert.equal(flow.get('google-fields').hidden, false);
  await flow.get('open-connection').emit();
  assert.equal(flow.get('google-home-fields').hidden, false);
  assert.equal(flow.get('google-fields').hidden, true);
  flow.get('account-type').value = 'google';
  flow.get('account-type').emit('change');
  flow.get('google-home-refresh').value = homeCredentials.refreshToken;
  flow.get('google-home-device').value = homeCredentials.deviceId;
  flow.get('issue-token').value = credentials.issueToken;
  flow.get('account-cookie').value = credentials.cookie;
  await flow.get('connect').emit();
  assert.deepEqual(flow.calls[0].payload, { type: 'google', ...credentials, fieldTest: false });
  await flow.get('use-account').emit();
  assert.deepEqual(flow.updates[0][0].accounts[1], { name: 'Google', type: 'google', ...credentials });
  assert.throws(() => stageAccount(configs, { name: 'Wrong fields', type: 'google', credentials: homeCredentials }));
});

for (let useHomeGraph of [true, false]) {
  test('Google Home reconnect checks and retains its selected backend: ' + useHomeGraph, async () => {
    let original = { name: 'Home', type: 'googlehome', ...homeCredentials, useHomeGraph };
    let flow = await ui(undefined, [{ platform: 'NestAccfactory', accounts: [original] }]);
    await flow.controls.open('googlehome', 0);
    flow.get('google-home-refresh').value = 'replacement-fabricated-refresh';
    await flow.get('connect').emit();
    assert.equal(flow.calls.at(-1).payload.useHomeGraph, useHomeGraph);
    await flow.get('use-account').emit();
    assert.equal(flow.updates.at(-1)[0].accounts[0].useHomeGraph, useHomeGraph);
    await flow.get('open-connection').emit();
    flow.get('google-home-refresh').value = 'new-fabricated-refresh';
    await flow.get('connect').emit();
    assert.equal(flow.calls.at(-1).payload.useHomeGraph, false, 'new accounts must not inherit another account backend');
  });
}

for (let [type, field, initial] of [
  ['google', 'cookie', { issueToken: 'https://accounts.google.com/token', cookie: 'fabricated-cookie' }],
  ['nest', 'access_token', { access_token: 'fabricated-nest' }],
  ['googlehome', 'refreshToken', { refreshToken: 'fabricated-home', useHomeGraph: true }],
]) {
  test('inline ' + type + ' checks staged credentials and rejects superseded verification', async () => {
    let { readFile } = await import('node:fs/promises');
    let { startSettings } = await import('../homebridge-ui/public/app.js');
    let schema = JSON.parse(await readFile(new URL('../config.schema.json', import.meta.url), 'utf8'));
    let elements = new Map();
    let get = (id) => {
      let dynamic = [...elements.values()].flatMap((root) => root.querySelectorAll('button,input,select')).find((item) => item.id === id);
      if (dynamic !== undefined) {
        return dynamic;
      }
      if (elements.has(id) !== true) {
        elements.set(id, new SettingsElement());
      }
      return elements.get(id);
    };
    let document = {
      getElementById: get,
      createElement: (tag) => Object.assign(new SettingsElement(), { tag }),
      defaultView: { requestAnimationFrame: (callback) => callback() },
    };
    get('manual-account-editor').hidden = true;
    let configs = [{ platform: 'NestAccfactory', accounts: [{ name: 'Test', type, ...initial, exclude: true }] }];
    let requests = [];
    let reply = { status: 'success' };
    await startSettings(
      {
        getPluginConfig: async () => structuredClone(configs),
        getPluginConfigSchema: async () => schema,
        updatePluginConfig: async (next) => {
          configs = next;
        },
        hideSchemaForm() {},
        showSchemaForm() {},
        fixScrollHeight() {},
        request: async (route, payload) => {
          if (route === '/camera/supportsHKSV3') {
            return false;
          }
          requests.push({ route, payload });
          return await reply;
        },
      },
      document,
    );
    let edit = accountTile(get, 0);
    await edit.handlers.get('click')({ currentTarget: edit });
    let editor = get('manual-account-editor');
    let token = editor.querySelectorAll('input').find((input) => input.value === initial[field]);
    assert.equal(token.type, 'text');
    assert.equal(token.autocomplete, 'off');
    assert.equal(token.spellcheck, false);
    let check = editor.querySelector('.account-check');
    assert.equal(editor.querySelector('.account-status').className, 'account-status connection-feedback');
    assert.equal(check.disabled, false);
    let before = requests.length;
    for (let value of ['', '   ']) {
      token.value = value;
      await token.emit('input');
      assert.equal(check.disabled, true);
      await check.emit();
      assert.equal(requests.length, before);
      assert.equal(check['data-connection-state'], 'idle');
    }
    token.value = 'invalid\nvalue';
    await token.emit('input');
    assert.equal(check.disabled, false);
    await check.emit();
    assert.equal(check['data-connection-state'], 'failed');
    assert.equal(editor.querySelector('.account-status').className, 'account-status account-error text-danger connection-feedback');
    assert.equal(check.title, editor.querySelector('.account-status').textContent);

    token.value = 'fabricated-edited';
    await token.emit('input');
    assert.equal(check['data-connection-state'], 'idle');
    assert.equal(editor.querySelector('.account-status').className, 'account-status connection-feedback');
    await check.handlers.get('click')();
    assert.equal(requests.at(-1).route, '/accounts/test');
    assert.equal(requests.at(-1).payload[field], 'fabricated-edited');
    assert.equal(requests.at(-1).payload.type, type);
    if (type === 'googlehome') {
      assert.equal(requests.at(-1).payload.useHomeGraph, true);
    }
    assert.equal(configs[0].accounts[0][field], 'fabricated-edited', 'editing stages the input independently of checking');
    await token.emit('change');
    assert.equal(editor.querySelector('.account-status').textContent, 'Connection successful');
    assert.equal(editor.querySelector('.account-status').className.includes('account-verified'), true);
    assert.equal(editor.querySelector('.account-status').className.includes('text-success'), true);
    await collapseAccount(get);
    assert.equal(configs[0].accounts[0][field], 'fabricated-edited');
    assert.equal(
      get('accounts-list').querySelector('.account-name').querySelector('.account-verified').title,
      'Connection checked successfully',
    );

    edit = accountTile(get, 0);
    await edit.handlers.get('click')({ currentTarget: edit });
    editor = get('manual-account-editor');
    token = editor.querySelectorAll('input').find((input) => input.value === 'fabricated-edited');
    check = editor.querySelector('.account-check');
    for (let status of ['failed', 'timeout']) {
      reply = { status };
      await check.handlers.get('click')();
      assert.equal(check['data-connection-state'], status);
      let feedback = editor.querySelector('.account-status');
      assert.equal(feedback.className.includes(status === 'timeout' ? 'account-warning' : 'account-error'), true);
      assert.equal(feedback.className.includes('text-danger'), status === 'failed');
    }
    let pending = Promise.withResolvers();
    reply = pending.promise;
    let checking = check.handlers.get('click')();
    assert.equal(check['data-connection-state'], 'pending');
    assert.equal(check['aria-busy'], 'true');
    token.value = 'fabricated-newer';
    await token.handlers.get('change')();
    pending.resolve({ status: 'success' });
    await checking;
    assert.equal(check['data-connection-state'], 'idle');
    assert.equal(check['aria-busy'], 'false');
    assert.equal(editor.querySelector('.account-status').textContent, '', 'ignore success for superseded input');
    assert.equal(editor.querySelector('.account-verified'), null);
    assert.equal(check.disabled, false);

    let cancelled = Promise.withResolvers();
    reply = cancelled.promise;
    checking = check.handlers.get('click')();
    await collapseAccount(get);
    cancelled.resolve({ status: 'success' });
    await checking;
    assert.equal(configs[0].accounts[0][field], 'fabricated-newer');
    assert.equal(
      get('accounts-list').querySelector('.account-name').querySelector('.account-verified').title,
      'Connection checked successfully',
    );
    assert.equal(editor.hidden, true);
  });
}

for (let changed of ['google-home-refresh', 'google-home-device', 'field-test', 'use-homegraph']) {
  test('Add invalidates the connection check when changing ' + changed, async () => {
    let deferred = undefined;
    let flow = await ui(() => deferred?.promise ?? { status: 'success' });
    await flow.get('open-connection').emit();
    assert.equal(flow.get('use-account').disabled, true);
    flow.get('google-home-refresh').value = homeCredentials.refreshToken;
    flow.get('google-home-device').value = homeCredentials.deviceId;
    await flow.get('connect').emit();
    assert.equal(flow.get('use-account').disabled, false);
    flow.get(changed).emit('input');
    if (['field-test', 'use-homegraph'].includes(changed) === true) {
      flow.get(changed).checked = true;
      flow.get(changed).emit('change');
    } else {
      flow.get(changed).value = changed === 'google-home-refresh' ? 'replacement-refresh' : '22222222-2222-3333-4444-555555555555';
      flow.get(changed).emit('input');
    }
    assert.equal(flow.get('use-account').disabled, true);
    assert.equal(flow.get('connection-status').textContent, '');
    await flow.get('use-account').emit();
    assert.equal(flow.updates.length, 0);

    deferred = Promise.withResolvers();
    let checking = flow.get('connect').emit();
    if (['field-test', 'use-homegraph'].includes(changed) === true) {
      flow.get(changed).checked = false;
    } else {
      flow.get(changed).value = '';
    }
    flow.get(changed).emit('change');
    deferred.resolve({ status: 'success' });
    await checking;
    assert.equal(flow.get('use-account').disabled, true, 'late success must not verify superseded input');
    assert.equal(flow.get('connection-status').textContent, '');
    await flow.get('cancel-connection').emit();
    assert.equal(flow.get('google-home-refresh').value, '');
  });
}

test('Add rechecks the displayed credential snapshot before staging', async () => {
  let flow = await ui();
  flow.get('issue-token').value = credentials.issueToken;
  flow.get('account-cookie').value = credentials.cookie;
  await flow.get('connect').emit();
  // Programmatic/autofill changes may not dispatch an input event.
  flow.get('account-cookie').value = 'fabricated-unchecked-cookie';
  await flow.get('use-account').emit();
  assert.equal(flow.updates.length, 0);
  assert.equal(flow.get('use-account').disabled, true);
});

test('Add uses ordinary text fields without credential masking or autofill', async () => {
  let { readFile } = await import('node:fs/promises');
  let markup = await readFile(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8');
  for (let id of ['issue-token', 'account-cookie', 'access-token', 'google-home-refresh']) {
    let input = markup.match(new RegExp('<input id="' + id + '"[^>]*>'))?.[0];
    assert.match(input, /type="text"/);
    assert.match(input, /autocomplete="off"/);
    assert.match(input, /spellcheck="false"/);
  }
});

test('Connect Account opens from the disclosure heading without toggling it', async () => {
  let flow = await ui();
  let prevented = false;
  let stopped = false;
  await flow.get('open-connection').handlers.get('click')({
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(flow.get('connection-panel').hidden, false);
});

// Discovery is user-triggered and returns identity-only rows. Existing overrides
// remain the source of configuration; inventory supplies labels and field selection.
async function deviceSettings(discover, devices = [{ serialNumber: 'MANUAL', custom: 'preserved' }], request, startup = {}) {
  let { readFile } = await import('node:fs/promises');
  let { startSettings } = await import('../homebridge-ui/public/app.js');
  let schema = JSON.parse(await readFile(new URL('../config.schema.json', import.meta.url), 'utf8'));
  let layout = {
    matches: false,
    addEventListener(type, handler) {
      this.changed = handler;
    },
    removeEventListener() {},
  };
  let singleColumn = { ...layout };
  let wideLayout = { ...layout };
  let elements = new Map();
  let document = {
    body: {
      classList: {
        contains: (name) => startup.bodyClasses?.includes(name) === true,
        [Symbol.iterator]: function* () {
          yield* startup.bodyClasses ?? [];
        },
      },
    },
    documentElement: new SettingsElement(),
    getElementById: (id) => {
      if (elements.has(id) !== true) {
        let element = new SettingsElement();
        element.id = id;
        elements.set(id, element);
      }
      return elements.get(id);
    },
    createElement: (tag) => {
      let element = new SettingsElement();
      element.tag = tag;
      return element;
    },
    defaultView: {
      requestAnimationFrame: (callback) => callback(),
      matchMedia: (query) => {
        if (query === '(prefers-reduced-motion: reduce)') {
          return { matches: startup.reducedMotion === true };
        }
        return query === '(max-width: 420px)' ? singleColumn : query === '(min-width: 900px)' ? wideLayout : layout;
      },
    },
  };
  document.getElementById('connection-panel').hidden = true;
  document.getElementById('manual-account-editor').hidden = true;
  let config = [
    {
      platform: 'NestAccfactory',
      options: structuredClone(startup.options ?? {}),
      accounts: structuredClone(
        startup.accounts ?? [
          { name: 'Home', type: 'googlehome', refreshToken: 'fabricated-refresh' },
          { name: 'Secondary', type: 'nest', access_token: 'fabricated-nest', exclude: true },
        ],
      ),
      ...(startup.homes !== undefined ? { homes: structuredClone(startup.homes) } : {}),
      devices: structuredClone(devices),
    },
  ];
  let requests = [];
  let persisted = undefined;
  let footer = nativeFooter(document, async () => {
    persisted = structuredClone(config[0]);
  });
  let headerFixture = startup.header?.(document, footer);
  let opening = true;
  let ready = startSettings(
    {
      fixScrollHeight: startup.fixScrollHeight,
      addEventListener: startup.events?.set.bind(startup.events),
      removeEventListener: startup.events?.delete.bind(startup.events),
      serverEnv: startup.serverEnv,
      userCurrentLightingMode: async () => {
        if (startup.appearanceError === true) {
          throw new Error('Appearance unavailable');
        }
        return startup.appearance ?? 'dark';
      },
      getPluginConfig: async () => config,
      getPluginConfigSchema: async () => schema,
      updatePluginConfig: async (next) => {
        if (startup.stage !== undefined) {
          await startup.stage(next);
        }
        config = next;
      },
      request: async (route, payload) => {
        if (route === '/camera/supportsHKSV3') {
          return startup.cameraSupport?.();
        }
        requests.push({ route, payload });
        let checked = (await request?.(route, payload)) ?? { status: 'success' };
        if (
          route === '/accounts/discover' &&
          checked.discoveryStatus === undefined &&
          (opening === true || footer.get('discover-devices')['aria-busy'] === 'true')
        ) {
          let inventory =
            opening === true
              ? checked.status === 'success'
                ? ((await startup.discover?.({ accounts: [payload] })) ?? { status: 'failed', devices: [] })
                : { status: 'failed', devices: [] }
              : await discover({ accounts: [payload] });
          return {
            status:
              inventory.verification ??
              (opening === true
                ? checked.status
                : ['success', 'partial'].includes(inventory.status) === true
                    ? 'success'
                    : inventory.status),
            discoveryStatus: inventory.status,
            streamed: inventory.streamed,
            devices: inventory.devices,
            homes: inventory.homes,
            priority: inventory.priority,
          };
        }
        return checked;
      },
      hideSchemaForm() {},
      savePluginConfig: async () => {
        persisted = structuredClone(config[0]);
      },
      enableSaveButton: footer.enableSaveButton,
      disableSaveButton: footer.disableSaveButton,
      closeSettings() {},
    },
    document,
  );
  let opened = ready.then(async () => {
    await setImmediate();
    opening = false;
  });
  if (startup.waitForChecks !== false) {
    await opened;
  }

  return {
    get: footer.get,
    headerFixture,
    ready: opened,
    layout,
    singleColumn,
    wideLayout,
    document,
    requests,
    get config() {
      return config[0];
    },
    get persisted() {
      return persisted;
    },
  };
}

async function openDevice(flow, name) {
  let tile = flow
    .get('device-gallery')
    .querySelectorAll('.device-tile')
    .find((entry) => name === undefined || entry.querySelector('.device-tile-name').textContent === name);
  if (tile['aria-expanded'] !== 'true') {
    await tile.emit();
  }
  return flow.get('devices-list').querySelector('.selected-device');
}

for (let [kind, field, original] of [
  ['device', 'serialNumber', 'ABC123'],
  ['home', 'name', 'Main Home'],
]) {
  test('manual ' + kind + ' duplicates stay local until corrected', async () => {
    let saved = [{ [field]: original, custom: 'preserved' }];
    let flow = await deviceSettings(undefined, kind === 'device' ? saved : [], undefined, kind === 'home' ? { homes: saved } : {});
    await flow.get('add-' + kind).emit();
    let rows = flow.get(kind + 's-list').children;
    let input = rows
      .at(-1)
      .querySelectorAll('.field')
      .find((row) => row['data-option'] === field)
      .querySelector('input');
    input.value = '  ' + original.toLowerCase() + ' ';
    await input.emit('input');
    await setImmediate();
    assert.equal(flow.get('native-save').disabled, true);
    assert.match(flow.get('save-status').textContent, /Duplicate/);
    assert.equal(input['aria-invalid'], 'true');
    assert.equal(rows[0].querySelector('.override-conflict').hidden, false);
    assert.deepEqual(flow.config[kind + 's'], saved);
    input.value = 'Different';
    await input.emit('input');
    await setImmediate();
    assert.equal(flow.get('native-save').disabled, false);
    assert.equal(input['aria-invalid'], 'false');
    assert.deepEqual(flow.config[kind + 's'], [...saved, { [field]: 'Different' }]);
  });
}

test('discovery keeps both conflicting home and device rows accessible until individually resolved', async () => {
  let devices = [
    { serialNumber: 'AB12', custom: 'keep' },
    { serialNumber: ' ab12 ', exclude: true },
  ];
  let homes = [
    { name: 'Home', weather: true },
    { name: ' HOME ', weather: false },
  ];
  let flow = await deviceSettings(undefined, devices, undefined, {
    homes,
    discover: async () => ({
      status: 'success',
      homes: [{ name: 'Home' }],
      devices: [{ serialNumber: 'AB12', name: 'Entry', type: 'Camera' }],
    }),
  });
  for (let kind of ['home', 'device']) {
    await flow.get('review-setting').emit();
    assert.equal(flow.get(kind + 's-settings').hidden, false);
    let rows = flow.get(kind + 's-list').children;
    let conflict = rows[0].querySelectorAll('input').find((input) => input['aria-invalid'] === 'true');
    assert.deepEqual(conflict.focusOptions, { preventScroll: true });
    assert.equal(rows.length, 2);
    for (let row of rows) {
      assert.equal(row.hidden, false);
      assert.equal(row.querySelector('.override-conflict').hidden, false);
      let remove = row.querySelector('.override-actions').querySelector('.remove-action');
      assert.equal(remove.hidden, false);
      assert.equal(remove.textContent, '');
      assert.equal(remove['aria-label'], 'Remove ' + kind + ' override');
    }
    assert.equal(flow.get('native-save').disabled, true);
    await rows[1].querySelector('.override-actions').querySelector('button').emit();
    await setImmediate();
  }
  assert.equal(flow.get('native-save').disabled, false);
  assert.deepEqual(flow.config.devices, [devices[0]]);
  assert.deepEqual(flow.config.homes, [homes[0]]);
});

for (let action of ['rename', 'remove']) {
  test('unfinished elevation stays on the original home when resolving a duplicate by ' + action, async () => {
    let homes = [
      { name: 'Main', elevation: 23 },
      { name: ' MAIN ', elevation: 78 },
    ];
    let flow = await deviceSettings(undefined, [], undefined, { homes });
    let rows = () => flow.get('homes-list').children;
    let field = (index, key) =>
      rows()
        [index].querySelectorAll('.field')
        .find((row) => row['data-option'] === key)
        .querySelector('input');
    let elevation = field(0, 'elevation');
    elevation.value = '1.5';
    elevation.validity = { valid: false };
    await elevation.emit('input');
    if (action === 'rename') {
      let name = field(1, 'name');
      name.value = 'Other';
      await name.emit('input');
      await name.emit('blur');
      assert.equal(field(1, 'elevation').value, 78);
    } else {
      await rows()[1].querySelector('.remove-action').emit();
    }
    await setImmediate();
    assert.equal(flow.get('native-save').disabled, true);
    assert.match(flow.get('save-status').textContent, /Elevation.*Main/i);
    await flow.get('review-setting').emit();
    let restored = field(0, 'elevation');
    assert.deepEqual(restored.focusOptions, { preventScroll: true });
    assert.equal(restored.value, '1.5');
    restored.value = '42';
    await restored.emit('input');
    await setImmediate();
    assert.equal(flow.get('native-save').disabled, false);
    assert.deepEqual(flow.config.homes[0], { name: 'Main', elevation: 42 });
    if (action === 'rename') {
      assert.deepEqual(flow.config.homes[1], { name: 'Other', elevation: 78 });
    } else {
      assert.equal(flow.config.homes.length, 1);
    }
  });
}

test('discovery and saved overrides match trimmed identities without rewriting their spelling', async () => {
  let devices = [{ serialNumber: ' CaM1 ', maxStreams: 3 }];
  let homes = [{ name: ' My Home ', exclude: true }];
  let flow = await deviceSettings(undefined, devices, undefined, {
    homes,
    discover: async () => ({
      status: 'success',
      homes: [{ name: 'my HOME' }],
      devices: [{ serialNumber: ' cam1 ', name: 'Entry', type: 'Camera', homeName: ' MY HOME ' }],
    }),
  });
  assert.equal(flow.get('home-gallery').querySelectorAll('.device-tile').length, 1);
  assert.equal(flow.get('unmatched-overrides').hidden, true);
  let editor = await openDevice(flow, 'Entry');
  assert.equal(editor.querySelector('.editor-inclusion').title, 'Using home setting');
  assert.equal(editor.querySelector('.editor-inclusion').querySelector('input').checked, false);
  let limit = editor
    .querySelectorAll('.field')
    .find((field) => field['data-option'] === 'maxStreams')
    .querySelector('input');
  assert.equal(limit.value, 3);
  limit.value = '4';
  await limit.emit('input');
  await setImmediate();
  assert.deepEqual(flow.config.devices, [{ serialNumber: ' CaM1 ', name: 'Entry — Camera', maxStreams: 4 }]);
  assert.deepEqual(flow.config.homes, homes);
});

test('settings with no accounts open account setup without staging changes and allow cancellation', async () => {
  let stages = 0;
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    accounts: [],
    stage: async () => {
      stages += 1;
    },
  });
  assert.equal(flow.get('connection-panel').hidden, false);
  assert.equal(flow.get('settings-form').hidden, true);
  assert.equal(flow.get('account-type').value, 'googlehome');
  assert.equal(flow.get('account-type-tiles').children.length, 3);
  assert.equal(flow.get('use-account').textContent, 'Add account');
  assert.deepEqual(flow.config.accounts, []);
  assert.equal(stages, 0);
  assert.equal(flow.requests.length, 0, 'opening setup does not authenticate or discover');
  assert.equal(flow.persisted, undefined);

  await flow.get('cancel-connection').emit();
  assert.equal(flow.get('connection-panel').hidden, true);
  assert.equal(flow.get('settings-form').hidden, false);
  assert.equal(flow.get('open-connection').disabled, false);
  assert.equal(stages, 0);

  await flow.get('open-connection').emit();
  assert.equal(flow.get('connection-panel').hidden, false, 'cancelled setup can be reopened normally');
  flow.get('google-home-refresh').value = 'fabricated-first-account-refresh';
  await flow.get('connect').emit();
  await flow.get('use-account').emit();
  assert.equal(flow.get('connection-panel').hidden, true);
  assert.equal(flow.get('settings-form').hidden, false);
  assert.equal(flow.config.accounts.length, 1);
  assert.equal(flow.config.accounts[0].type, 'googlehome');
  assert.equal(flow.persisted, undefined, 'adding the account still requires the native Save action');
  await flow.get('native-save').emit();
  assert.deepEqual(flow.persisted.accounts, flow.config.accounts);
});

test('adding the first account loads homes and devices in the background before Save', async () => {
  let inventory = Promise.withResolvers();
  let flow = await deviceSettings(() => inventory.promise, [], undefined, { accounts: [] });
  flow.get('google-home-refresh').value = 'fabricated-first-account-refresh';
  await flow.get('connect').emit();
  assert.equal(flow.requests.length, 1);
  assert.equal(flow.requests[0].route, '/accounts/test');
  await flow.get('use-account').emit();
  assert.equal(flow.get('connection-panel').hidden, true);
  assert.equal(flow.get('home-discovery-progress').hidden, false);
  assert.equal(flow.get('device-discovery-progress').hidden, false);
  assert.equal(flow.get('discover-devices').disabled, true);
  inventory.resolve({
    status: 'success',
    homes: [{ name: 'Family home' }],
    devices: [{ serialNumber: 'THERM', name: 'Kitchen', type: 'Thermostat', homeName: 'Family home' }],
  });
  await setImmediate();
  assert.equal(flow.get('discover-devices').disabled, false);
  await flow.get('tab-homes').emit();
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Family home');
  await flow.get('tab-devices').emit();
  assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Kitchen');
  assert.equal(flow.persisted, undefined);
});

test('discovery timeout after Add keeps the account and allows a manual refresh', async () => {
  let attempts = 0;
  let flow = await deviceSettings(
    async () =>
      ++attempts === 1
        ? { verification: 'success', status: 'timeout', devices: [] }
        : { status: 'success', homes: [{ name: 'Family home' }], devices: [] },
    [],
    undefined,
    { accounts: [] },
  );
  flow.get('google-home-refresh').value = 'fabricated-first-account-refresh';
  await flow.get('connect').emit();
  await flow.get('use-account').emit();
  await setImmediate();
  assert.equal(flow.config.accounts.length, 1);
  assert.equal(flow.get('discover-devices')['data-badge'], 'error');
  assert.match(flow.get('device-discovery-status').textContent, /Refresh timed out/);
  assert.equal(flow.get('discover-devices').disabled, false);
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('discover-devices')['data-badge'], '');
  await flow.get('tab-homes').emit();
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Family home');
  assert.equal(flow.get('device-discovery-status').textContent, '');
});

test('settings with an existing disabled account keep the normal settings view', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    accounts: [{ name: 'Disabled', type: 'nest', access_token: 'fabricated-disabled-token', exclude: true }],
  });
  assert.equal(flow.get('settings-form').hidden, false);
  assert.notEqual(flow.get('connection-panel').hidden, false);
  assert.equal(flow.requests.length, 0);
  assert.equal(flow.config.accounts.length, 1);
});

test('account name edits preserve open editors and device selection only builds the requested form', async () => {
  let devices = Array.from({ length: 10 }, (_, index) => ({ serialNumber: 'CAM' + index, name: 'Camera ' + index, type: 'Camera' }));
  let flow = await deviceSettings(
    undefined,
    devices.map(({ serialNumber }) => ({ serialNumber })),
    undefined,
    {
      homes: [{ name: 'Home' }],
      discover: async () => ({ status: 'success', homes: [{ name: 'Home' }], devices }),
    },
  );
  let homes = flow.get('homes-list');
  let editors = flow.get('devices-list');
  assert.equal(homes.children.length, 0);
  assert.equal(editors.children.length, 0);
  await flow.get('home-gallery').querySelector('.device-tile').emit();
  let home = homes.querySelector('.selected-home');
  let camera = await openDevice(flow, 'Camera 3');
  assert.equal(editors.children.length, 1);
  assert.equal(homes.querySelector('.selected-home'), home);
  await accountTile(flow.get, 0).emit();
  let name = flow.get('manual-account-editor').querySelector('input');
  name.value = 'Updated';
  await name.emit('input');
  await setImmediate();
  assert.equal(flow.config.accounts[0].name, 'Updated');
  assert.equal(homes.querySelector('.selected-home'), home);
  assert.equal(editors.querySelector('.selected-device'), camera);
  await openDevice(flow, 'Camera 7');
  assert.equal(editors.children.length, 1);
  assert.equal(editors.querySelector('.device-meta').textContent, 'Serial CAM7');
});

test('typing keeps account rows attached and clears verification only for edited credentials', async () => {
  let flow = await deviceSettings(undefined, []);
  let tile = accountTile(flow.get, 0);
  await tile.emit();
  let list = flow.get('accounts-list');
  let rows = list.querySelectorAll('.account-row');
  let editor = flow.get('manual-account-editor');
  let name = editor.querySelector('input');
  let token = editor.querySelectorAll('input').find((input) => input.value === 'fabricated-refresh');
  let status = rows[0].querySelector('.account-header-status');
  let created = 0;
  let create = flow.document.createElement;
  flow.document.createElement = (tag) => {
    created += 1;
    return create(tag);
  };
  name.value = 'Updated home';
  await name.emit('input');
  assert.equal(tile.querySelector('.device-tile-name').textContent, name.value);
  assert.equal(rows[0].querySelector('.account-name').textContent, name.value);
  assert.equal(rows[0].querySelector('.account-enabled').querySelector('input')['aria-label'], 'Enable account Updated home');
  assert.equal(status.classList.contains('account-verified'), true);
  token.value = 'fabricated-changed';
  await token.emit('input');
  await setImmediate();
  assert.equal(created, 0);
  assert.equal(status.classList.contains('account-verified'), false);
  assert.equal(rows[0].querySelector('.account-header-status'), status);
  assert.equal(editor.parentElement, rows[0]);
  assert.equal(list.querySelectorAll('.account-row')[0], rows[0]);
  assert.equal(list.querySelectorAll('.account-row')[1], rows[1]);
  assert.equal(editor.querySelector('input'), name);
  assert.equal(flow.get('native-save').disabled, false);
  name.value = 'Home';
  await name.emit('input');
  token.value = 'fabricated-refresh';
  await token.emit('input');
  await setImmediate();
  assert.equal(flow.get('native-save').disabled, true, 'restoring the original draft clears the dirty state');
});

test('responsive editor positioning skips form validation and does not stage a draft', async () => {
  let stages = 0;
  let flow = await deviceSettings(undefined, [], undefined, {
    stage: () => {
      stages += 1;
    },
  });
  await accountTile(flow.get, 0).emit();
  let form = flow.get('settings-form');
  let scans = 0;
  let query = form.querySelectorAll.bind(form);
  form.querySelectorAll = (selector) => {
    scans += 1;
    return query(selector);
  };
  for (let layout of [flow.wideLayout, flow.layout, flow.singleColumn]) {
    layout.matches = true;
    layout.changed();
  }
  await setImmediate();
  assert.equal(scans, 0);
  assert.equal(stages, 0);
  assert.equal(flow.get('native-save').disabled, true);
});

test('refresh uses the open account draft from another tab and directs incomplete credentials back to the editor', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  await accountTile(flow.get, 0).emit();
  let editor = flow.get('manual-account-editor');
  let token = editor.querySelectorAll('input').find((input) => input.value === 'fabricated-refresh');
  token.value = 'fabricated-new';
  await token.emit('input');
  await flow.get('tab-devices').emit();
  let count = flow.requests.length;
  await flow.get('discover-devices').emit();
  assert.equal(flow.requests.length, count + 1);
  assert.equal(flow.requests.at(-1).payload.refreshToken, 'fabricated-new');
  assert.equal(flow.get('devices-settings').hidden, false);
  assert.equal(editor.hidden, false);
  token.value = '';
  await token.emit('input');
  await flow.get('discover-devices').emit();
  assert.equal(flow.requests.length, count + 1);
  assert.equal(flow.get('accounts-settings').hidden, false);
  assert.deepEqual(token.focusOptions, { preventScroll: true });
});

test('reduced motion applies to home and device navigation, including existing device overrides', async () => {
  let flow = await deviceSettings(
    async () => ({
      status: 'success',
      homes: [{ name: 'Main' }],
      devices: [{ serialNumber: 'CAM', type: 'Camera', name: 'Entry', homeName: 'Main' }],
    }),
    [{ serialNumber: 'CAM', maxStreams: 3 }],
    undefined,
    { reducedMotion: true },
  );
  await flow.get('discover-devices').emit();
  await flow.get('home-gallery').querySelector('.device-tile').emit();
  let elevation = flow
    .get('homes-list')
    .querySelectorAll('.field')
    .find((field) => field['data-option'] === 'elevation');
  let input = elevation.querySelector('input');
  input.value = '1.5';
  input.validity = { valid: false };
  await input.emit('input');
  await flow.get('homes-list').querySelector('.close-home-settings').emit();
  await flow.get('review-setting').emit();
  elevation = flow
    .get('homes-list')
    .querySelectorAll('.field')
    .find((field) => field['data-option'] === 'elevation');
  assert.equal(elevation.querySelector('input').scrollOptions.behavior, 'instant');
  assert.equal(flow.config.homes, undefined);
  await flow.get('discard-invalid-settings').emit();
  let editor = await openDevice(flow, 'Entry');
  let limit = editor
    .querySelectorAll('.field')
    .find((field) => field['data-option'] === 'maxStreams')
    .querySelector('input');
  limit.value = '99';
  limit.validity = { valid: false };
  await limit.emit('input');
  await editor.querySelector('.close-device-settings').emit();
  let group = flow.get('device-gallery').querySelector('.device-home');
  group.open = false;
  await flow.get('review-setting').emit();
  assert.equal(group.open, true);
  let restored = flow
    .get('devices-list')
    .querySelectorAll('.field')
    .find((field) => field['data-option'] === 'maxStreams');
  assert.equal(restored.querySelector('input').scrollOptions.behavior, 'instant');
  assert.deepEqual(flow.config.devices, [{ serialNumber: 'CAM', maxStreams: 3 }]);
});

test('device gallery preserves serial identity and descriptive names and exposes fields for the discovered type', async () => {
  let flow = await deviceSettings(async () => ({
    status: 'partial',
    devices: [
      {
        serialNumber: 'CAMERA',
        name: 'Front door',
        type: 'Doorbell',
        model: 'Doorbell (1st gen, wired)',
        softwareVersion: '1.2.3',
      },
      { serialNumber: 'THERMOSTAT', name: 'Kitchen', type: 'Thermostat' },
      { serialNumber: 'WEATHER', name: 'Weather', type: 'Weather' },
      { serialNumber: 'BAD', name: 'Invalid', type: 'Unknown' },
    ],
  }));
  assert.equal(
    flow.requests.some((request) => request.route === '/accounts/discover'),
    true,
  );
  assert.equal(flow.get('device-gallery').querySelector('.device-tile'), null);
  let prevented = 0;
  let stopped = 0;
  await flow.get('discover-devices').handlers.get('click')({
    preventDefault: () => {
      prevented += 1;
    },
    stopPropagation: () => {
      stopped += 1;
    },
  });
  assert.equal(prevented, 1);
  assert.equal(stopped, 1);
  assert.equal(flow.requests.length, 2, 'startup and refresh each query only the enabled account');
  assert.equal(flow.requests.at(-1).payload.name, 'Home');
  assert.equal(flow.requests.at(-1).route, '/accounts/discover');
  assert.equal(flow.get('device-discovery-status').textContent, 'Some homes or devices may be missing.');
  assert.equal(flow.get('device-gallery').querySelectorAll('.device-tile').length, 3);
  await openDevice(flow, 'Front door');
  assert.deepEqual(flow.config.devices, [{ serialNumber: 'MANUAL', custom: 'preserved' }], 'opening a tile does not stage an override');
  let rows = flow.get('devices-list').children;
  assert.equal(rows[0].querySelector('.device-model').textContent, 'Doorbell (1st gen, wired)');
  assert.equal(rows[0].querySelector('.device-meta').textContent, 'Serial CAMERA');
  assert.doesNotMatch(rows[0].querySelector('.editor-title').textContent, /1\.2\.3|Software/);
  assert.equal(rows[0].scrollCalls ?? 0, 0);
  assert.equal(
    rows[0].querySelectorAll('input,select').some((input) => input.focusOptions !== undefined),
    false,
  );
  assert.equal(rows.length, 1);
  let labels = (row) => row.querySelectorAll('label').map((label) => label.textContent);
  assert.equal(labels(rows[0]).includes('Doorbell cooldown'), true);
  assert.equal(labels(rows[0]).includes('Motion cooldown'), true);
  assert.equal(labels(rows[0]).includes('Fan duration'), false);
  let cooldown = rows[0]
    .querySelectorAll('input')
    .find((input) => input.id === rows[0].querySelectorAll('label').find((label) => label.textContent === 'Doorbell cooldown').htmlFor);
  assert.equal(cooldown.type, 'number');
  assert.equal(cooldown.min, 0);
  assert.equal(cooldown.max, 300);
  assert.equal(cooldown.step, '1');
  assert.equal(Number(cooldown.value), 60);
  cooldown.value = '30';
  await cooldown.emit('input');
  await setImmediate();
  assert.deepEqual(flow.config.devices[1], { serialNumber: 'CAMERA', name: 'Front door — Doorbell', doorbellCooldown: '30' });
  await openDevice(flow, 'Kitchen');
  assert.equal(labels(flow.get('devices-list').children[0]).includes('Fan duration'), true);
  let weather = await openDevice(flow, 'Weather');
  assert.equal(weather.querySelector('input').disabled, true, 'Weather without a matching home stays disabled');
  assert.match(weather.querySelector('.form-text').textContent, /Refresh discovery/);
  assert.equal(labels(flow.get('devices-list').children[0]).includes('Motion cooldown'), false);
  await openDevice(flow, 'Front door');
  assert.equal(flow.get('devices-list').querySelector('.device-meta').textContent, 'Serial CAMERA');
  assert.equal(flow.config.devices.length, 2);
  assert.equal(flow.config.devices[0].custom, 'preserved');
});

test('discovery failure preserves manual overrides and permits a later retry', async () => {
  let fail = true;
  let flow = await deviceSettings(async () => {
    if (fail === true) {
      throw new Error('private-token');
    }
    return { status: 'success', devices: [] };
  });
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('discover-devices').disabled, false);
  assert.doesNotMatch(flow.get('device-discovery-status').textContent, /private-token/);
  assert.equal(flow.get('device-gallery').querySelector('.device-tile'), null);
  assert.deepEqual(flow.config.devices, [{ serialNumber: 'MANUAL', custom: 'preserved' }]);
  fail = false;
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('device-discovery-status').textContent, 'No homes or devices found.');
  await flow.get('add-device').emit();
  assert.equal(flow.config.devices.length, 1, 'opening a manual editor does not create a blank override');
  let serial = flow
    .get('devices-list')
    .children.at(-1)
    .querySelectorAll('.field')
    .find((field) => field['data-option'] === 'serialNumber')
    .querySelector('input');
  serial.value = '  Added  ';
  await serial.emit('input');
  await setImmediate();
  assert.equal(flow.config.devices.length, 2, 'entering a serial number creates the manual override');
  assert.equal(flow.config.devices[1].serialNumber, 'Added');
});

test('account edits retire a pending device inventory rather than applying stale results', async () => {
  let pending = Promise.withResolvers();
  let flow = await deviceSettings(() => pending.promise);
  let result = flow.get('discover-devices').emit();
  let row = flow.get('accounts-list').querySelectorAll('.account-row')[0];
  let edit = accountTile(flow.get, Number(row.id.slice('account-'.length)));
  await edit.handlers.get('click')({ currentTarget: edit });
  let editor = flow.get('manual-account-editor');
  let token = editor.querySelectorAll('input')[1];
  token.value = 'different-refresh';
  await token.emit('input');
  await collapseAccount(flow.get);
  pending.resolve({ status: 'success', devices: [{ serialNumber: 'OLD', name: 'Old', type: 'Camera' }], homes: [{ name: 'Old home' }] });
  await result;
  assert.equal(flow.get('device-discovery-status').textContent, 'Accounts changed. Refresh homes and devices.');
  assert.equal(flow.get('device-gallery').querySelector('.device-tile'), null);
  assert.equal(flow.get('home-gallery').querySelector('.device-tile'), null);
  assert.equal(flow.config.devices.length, 1);
});

test('matched device cards replace manual identity fields without rewriting configuration descriptions', async () => {
  let flow = await deviceSettings(async () => ({
    status: 'success',
    devices: [{ serialNumber: 'MANUAL', name: 'Front Door', type: 'Doorbell' }],
  }));
  let manual = flow.get('devices-list').children[0];
  let caption = manual.querySelectorAll('label').find((label) => label.textContent === 'Configuration description (optional)');
  let description = manual.querySelectorAll('input').find((input) => input.id === caption.htmlFor);
  description.value = 'Front door camera';
  await description.emit('input');
  await setImmediate();
  let before = structuredClone(flow.config.devices);
  await flow.get('discover-devices').emit();
  let matched = await openDevice(flow);
  assert.equal(matched.querySelector('h4').textContent, 'Front Door');
  assert.equal(matched.querySelector('.device-model').textContent, 'Doorbell', 'missing model falls back to device type');
  assert.equal(matched.querySelector('.device-meta').textContent, 'Serial MANUAL');
  let labels = matched.querySelectorAll('label').map((label) => label.textContent);
  assert.equal(labels.includes('Serial number'), false);
  assert.equal(labels.includes('Name override'), false);
  assert.equal(labels.includes('Configuration description (optional)'), false);
  assert.equal(labels.includes('Doorbell cooldown'), true);
  assert.deepEqual(flow.config.devices, before);
});

test('cooldown rows preserve legacy durations and reject invalid edits alongside accessible switches', async () => {
  let flow = await deviceSettings(
    async () => ({
      status: 'success',
      devices: [
        { serialNumber: 'CAMERA', name: 'Back door', type: 'Camera' },
        { serialNumber: 'DOORBELL', name: 'Front Door', type: 'Doorbell' },
      ],
    }),
    [
      { serialNumber: 'CAMERA', motionCooldown: '1m30s' },
      { serialNumber: 'DOORBELL', doorbellCooldown: '2 minutes' },
    ],
  );
  await flow.get('discover-devices').emit();
  let other = await openDevice(flow, 'Front Door');
  let rows = [await openDevice(flow, 'Back door'), other];
  for (let row of rows) {
    for (let setting of row.querySelectorAll('.setting-row')) {
      assert.equal(setting.querySelectorAll('input').length, 1);
      let input = setting.querySelector('input');
      if (input.type === 'checkbox') {
        assert.equal(input.role, 'switch');
      }
    }
  }
  let cooldown = rows[0]
    .querySelectorAll('.setting-row')
    .find((setting) => setting['data-option'] === 'motionCooldown')
    .querySelector('input');
  assert.equal(cooldown.value, 90);
  assert.equal(flow.config.devices[0].motionCooldown, '1m30s');
  assert.equal(
    rows[1]
      .querySelectorAll('.setting-row')
      .find((setting) => setting['data-option'] === 'doorbellCooldown')
      .querySelector('input').value,
    120,
  );
  cooldown.value = '301';
  cooldown.validity = { valid: false };
  await cooldown.emit('input');
  await setImmediate();
  assert.equal(flow.config.devices[0].motionCooldown, '1m30s');
  cooldown.validity = { valid: true };
  cooldown.value = '0';
  await cooldown.emit('input');
  await setImmediate();
  assert.equal(flow.config.devices[0].motionCooldown, '0');
  await cooldown.emit('pointerdown');
  assert.equal(cooldown.value, '0');
  cooldown.value = '';
  await cooldown.emit('input');
  await setImmediate();
  assert.equal(Object.hasOwn(flow.config.devices[0], 'motionCooldown'), false);
  assert.equal(cooldown.placeholder, '30');
});

test('browser duration parsing matches the runtime across legacy formats and invalid values', async () => {
  let { parseDurationToSeconds: browser } = await import('../homebridge-ui/public/duration.js');
  let { parseDurationToSeconds: runtime } = await import('../src/utils.js');
  for (let value of ['1m30s', '2 minutes', '30', 0, '1hr', '1w2d3h4m5s', '-1', '1.5', '', undefined, 'invalid']) {
    let options = { defaultValue: 30, min: 0, max: 300 };
    assert.equal(browser(value, options), runtime(value, options));
  }
});

test('camera live-view override is an optional bounded number and stores a numeric limit', async () => {
  let flow = await deviceSettings(
    async () => ({
      status: 'success',
      devices: [
        { serialNumber: 'CAMERA', name: 'Camera', type: 'Camera' },
        { serialNumber: 'THERMOSTAT', name: 'Kitchen', type: 'Thermostat' },
      ],
    }),
    [{ serialNumber: 'CAMERA' }, { serialNumber: 'THERMOSTAT' }],
  );
  await flow.get('discover-devices').emit();
  let other = await openDevice(flow, 'Kitchen');
  let rows = [await openDevice(flow, 'Camera'), other];
  let caption = rows[0].querySelectorAll('label').find((label) => label.textContent === 'Maximum simultaneous viewers');
  let limit = rows[0].querySelectorAll('input').find((input) => input.id === caption.htmlFor);
  assert.equal(limit.type, 'number');
  assert.equal(limit.min, 1);
  assert.equal(limit.max, 4);
  assert.equal(limit.step, '1');
  assert.equal(Number(limit.value), 2);
  assert.equal(limit.placeholder, '2');
  assert.equal(
    rows[1].querySelectorAll('label').some((label) => label.textContent === 'Maximum simultaneous viewers'),
    false,
  );
  limit.value = '4';
  await limit.emit('input');
  await setImmediate();
  assert.equal(flow.config.devices[0].maxStreams, 4);
  limit.value = '';
  await limit.emit('input');
  await setImmediate();
  assert.equal(Object.hasOwn(flow.config.devices[0], 'maxStreams'), false);
});

test('numeric device controls start at inherited values and restore them after clearing an override', async () => {
  let discover = async () => ({ status: 'success', devices: [{ serialNumber: 'BELL', name: 'Entry', type: 'Doorbell' }] });
  let flow = await deviceSettings(discover, [], undefined, { options: { maxStreams: 3 } });
  await flow.get('discover-devices').emit();
  let rows = (await openDevice(flow)).querySelectorAll('.setting-row');
  let input = (key) => rows.find((row) => row['data-option'] === key).querySelector('input');
  let viewers = input('maxStreams');
  let cooldown = input('doorbellCooldown');
  assert.equal(Number(viewers.value), 3);
  assert.equal(Number(input('motionCooldown').value), 30);
  assert.equal(Number(cooldown.value), 60);
  await viewers.emit('blur');
  assert.deepEqual(flow.config.devices, []);
  viewers.value = String(Number(viewers.value) + Number(viewers.step));
  await viewers.emit('input');
  cooldown.value = String(Number(cooldown.value) - Number(cooldown.step));
  await cooldown.emit('input');
  assert.equal(flow.config.devices[0].maxStreams, 4);
  assert.equal(flow.config.devices[0].doorbellCooldown, '59');
  viewers.value = '';
  await viewers.emit('input');
  await viewers.emit('change');
  await viewers.emit('keydown', { key: '5' });
  assert.equal(viewers.value, '');
  await viewers.emit('keydown', { key: 'ArrowDown' });
  assert.equal(Number(viewers.value), 3);
  viewers.value = '';
  await viewers.emit('pointerdown');
  assert.equal(Number(viewers.value), 3);
  viewers.value = '';
  await viewers.emit('blur');
  assert.equal(Number(viewers.value), 3);
  assert.equal(Object.hasOwn(flow.config.devices[0], 'maxStreams'), false);
  await flow.get('native-save').emit();
  let reopened = await deviceSettings(discover, flow.persisted.devices, undefined, { options: flow.persisted.options });
  await reopened.get('discover-devices').emit();
  rows = (await openDevice(reopened)).querySelectorAll('.setting-row');
  assert.equal(Number(input('maxStreams').value), 3);
  assert.equal(Number(input('doorbellCooldown').value), 59);
  assert.equal(Object.hasOwn(reopened.config.devices[0], 'maxStreams'), false);
});

test('thermostat fan duration selects supported presets while external module configuration stays hidden and intact', async () => {
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'THERMOSTAT', name: 'Kitchen', type: 'Thermostat' }] }),
    [{ serialNumber: 'THERMOSTAT', fanDuration: '1h', external: '/private/thermostat-module.js' }],
  );
  await flow.get('discover-devices').emit();
  let row = await openDevice(flow);
  let labels = row.querySelectorAll('label');
  assert.equal(
    labels.some((label) => label.textContent === 'External module'),
    false,
  );
  let caption = labels.find((label) => label.textContent === 'Fan duration');
  let fan = row.querySelectorAll('select').find((input) => input.id === caption.htmlFor);
  assert.equal(fan.tag, 'select');
  assert.equal(fan.children[0].textContent, 'Device default');
  assert.deepEqual(
    fan.children.slice(1).map((option) => option.value),
    ['15', '30', '45', '60', '120', '240', '480', '720', '1440', '4320', '7200', '10080'],
  );
  assert.equal(fan.value, '60');
  assert.equal(flow.config.devices[0].fanDuration, '1h');
  fan.value = '45';
  await fan.emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[0].fanDuration, '45m');
  fan.value = '14';
  fan.validity = { valid: false };
  await fan.emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[0].fanDuration, '45m');
  fan.validity = { valid: true };
  fan.value = '';
  await fan.emit('change');
  await setImmediate();
  assert.equal(Object.hasOwn(flow.config.devices[0], 'fanDuration'), false);
  assert.equal(flow.config.devices[0].external, '/private/thermostat-module.js');
  assert.equal(fan.children[0].value, '');
});

test('editing a discovered override fills a missing description without changing an existing one', async () => {
  for (let name of [undefined, '', '   ', 'My custom description']) {
    let original = { serialNumber: 'MANUAL', custom: 'preserved', ...(name === undefined ? {} : { name }) };
    let flow = await deviceSettings(
      async () => ({ status: 'success', devices: [{ serialNumber: 'MANUAL', name: 'Front Door', type: 'Doorbell' }] }),
      [original],
    );
    await flow.get('discover-devices').emit();
    assert.deepEqual(flow.config.devices, [original], 'discovery alone must not change the configuration');
    await openDevice(flow);
    let exclude = flow
      .get('devices-list')
      .children[0].querySelectorAll('input')
      .find((input) => input.type === 'checkbox');
    exclude.checked = false;
    await exclude.emit('change');
    await setImmediate();
    assert.deepEqual(flow.config.devices[0], {
      ...original,
      exclude: true,
      name: typeof name === 'string' && name.trim() !== '' ? name : 'Front Door — Doorbell',
    });
  }
});

test('successful discovery shows tiles without a device-count message', async () => {
  let flow = await deviceSettings(async () => ({
    status: 'success',
    devices: [{ serialNumber: 'NEW', name: 'Camera', type: 'Camera' }],
  }));
  assert.equal(flow.get('device-gallery').querySelector('.device-tile'), null);
  await flow.get('discover-devices').emit();
  assert.notEqual(flow.get('device-gallery').querySelector('.device-tile'), null);
  assert.equal(flow.get('add-device').hidden, true);
  assert.equal(flow.get('device-discovery-status').textContent, '');
});

test('fan picker shows the effective supported preset without rewriting legacy configuration', async () => {
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'THERMOSTAT', name: 'Kitchen', type: 'Thermostat' }] }),
    [{ serialNumber: 'THERMOSTAT', fanDuration: '17m' }],
  );
  await flow.get('discover-devices').emit();
  await openDevice(flow);
  let fan = flow.get('devices-list').children[0].querySelectorAll('select').at(-1);
  assert.equal(fan.value, '15');
  assert.equal(flow.config.devices[0].fanDuration, '17m');
});

test('discovery progress stays in the button and busy state clears after completion or failure', async () => {
  for (let failed of [false, true]) {
    let pending = Promise.withResolvers();
    let flow = await deviceSettings(() => pending.promise);
    let action = flow.get('discover-devices');
    let run = action.emit();
    assert.equal(action.disabled, true);
    assert.equal(action['aria-busy'], 'true');
    assert.equal(action['aria-label'], 'Refreshing homes and devices');
    assert.equal(flow.get('device-discovery-status').textContent, '');
    if (failed === true) {
      pending.reject(new Error('private-token'));
    } else {
      pending.resolve({ status: 'success', devices: [{ serialNumber: 'NEW', name: 'Camera', type: 'Camera' }] });
    }
    await run;
    assert.equal(action.disabled, false);
    assert.equal(action['aria-busy'], 'false');
    assert.equal(action['data-badge'], failed === true ? 'error' : '');
    assert.equal(action['aria-label'], action.title);
    assert.equal(action.title.includes('Unable to refresh'), failed);
    assert.equal(
      flow.get('device-discovery-status').textContent,
      failed === true ? 'Unable to refresh homes and devices. Check account connections or add a home or device manually.' : '',
    );
  }
});

test('global menu refresh updates both inventories without changing panels or duplicating discovery', async () => {
  for (let tab of ['homes', 'devices']) {
    let pending = Promise.withResolvers();
    let flow = await deviceSettings(() => pending.promise);
    await flow.get('tab-' + tab).emit();
    let before = structuredClone(flow.config);
    let requests = flow.requests.length;
    let run = flow.get('discover-devices').emit();
    await setImmediate();
    let action = flow.get('discover-devices');
    assert.equal(action.disabled, true);
    assert.equal(action['aria-busy'], 'true');
    assert.equal(action['aria-label'], 'Refreshing homes and devices');
    // A queued click must obey the operation boundary even when invoked directly.
    await action.emit();
    assert.equal(flow.requests.length, requests + 1);
    assert.equal(flow.get('tab-' + tab)['aria-selected'], 'true');
    pending.resolve({
      status: 'success',
      homes: [{ name: 'Refreshed home' }],
      devices: [{ serialNumber: 'REFRESHED', name: 'Refreshed camera', type: 'Camera' }],
    });
    await run;
    assert.equal(action.disabled, false);
    assert.equal(action['aria-busy'], 'false');
    assert.equal(action['aria-label'], 'Refresh homes and devices');
    assert.equal(flow.get('tab-' + tab)['aria-selected'], 'true');
    assert.equal(flow.get(tab + '-settings').hidden, false);
    assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Refreshed home');
    assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Refreshed camera');
    assert.deepEqual(flow.config, before);
  }
});

test('virtual overrides save typed descriptions while defaults remain inherited', async () => {
  let flow = await deviceSettings(async () => ({
    status: 'success',
    devices: [
      { serialNumber: 'HOME', name: 'Lawson - ACT', type: 'HomeAway' },
      { serialNumber: 'WEATHER', name: 'Lawson', type: 'Weather' },
    ],
  }));
  // Global settings are edited through the same controls as the real UI.
  let options = flow.get('global-device-settings').querySelectorAll('input');
  let excludeGlobal = options[0];
  excludeGlobal.checked = true;
  await excludeGlobal.emit('change');
  await setImmediate();
  await flow.get('discover-devices').emit();
  await openDevice(flow, 'Lawson - ACT');
  await openDevice(flow, 'Lawson');
  assert.deepEqual(flow.config.devices.slice(1), [], 'browsing virtual devices does not create overrides');
  let weather = flow.get('devices-list').querySelector('.selected-device');
  let row = await openDevice(flow, 'Lawson - ACT');
  let checkboxes = row.querySelectorAll('input');
  assert.equal(checkboxes[0].type, 'checkbox');
  assert.equal(checkboxes.length, 1, 'Home/Away exposes inclusion; logging is configured on its home');
  assert.equal(
    row.querySelectorAll('.setting-row').some((field) => field['data-option'] === 'eveHistory'),
    false,
  );
  assert.equal(
    weather.querySelectorAll('.setting-row').some((field) => field['data-option'] === 'eveHistory'),
    true,
    'weather retains supported history',
  );
  assert.equal(checkboxes[0].checked, false);
  let inherited = row.querySelectorAll('.inherited-setting');
  assert.equal(inherited.length, 1);
  assert.equal(row.querySelectorAll('.field-inheritance').length, 0);
  assert.equal(
    inherited.every((field) => field.title === 'Using global default'),
    true,
  );
  assert.equal(
    checkboxes.every((input) => input['aria-description'] === 'Using global default'),
    true,
  );
  assert.equal(
    checkboxes.every((input) => input.disabled !== true),
    true,
  );
  checkboxes[0].checked = true;
  await checkboxes[0].emit('change');
  await setImmediate();
  assert.deepEqual(flow.config.devices[1], { serialNumber: 'HOME', name: 'Lawson - ACT — Home/Away', exclude: false });
  assert.equal(Object.hasOwn(flow.config.devices[1], 'eveHistory'), false);
  assert.equal(inherited[0].className, 'editor-inclusion overridden-setting');
  assert.equal(inherited[0].title, 'Device override');
  assert.equal(checkboxes[0]['aria-description'], 'Device override');
  checkboxes[0].checked = false;
  await checkboxes[0].emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[1].exclude, true);
  assert.equal(
    inherited[0].className,
    'editor-inclusion overridden-setting',
    'an edited switch remains explicit even when it matches the default',
  );
  assert.equal(
    row.querySelectorAll('.setting-row').some((field) => field['data-option'] === 'logHomeAwayEvents'),
    false,
  );
});

test('Home/Away logging is configured once per home, defaults on and never creates device or global overrides', async () => {
  let flow = await deviceSettings(
    async () => ({
      status: 'success',
      homes: [{ name: 'Lawson' }, { name: 'Other home' }],
      devices: [{ serialNumber: 'HOME', name: 'Lawson', type: 'HomeAway', homeName: 'Lawson' }],
    }),
    [{ serialNumber: 'HOME' }],
  );
  await flow.get('discover-devices').emit();
  let before = structuredClone(flow.config);
  let tiles = flow.get('home-gallery').querySelectorAll('.device-tile');
  await tiles[0].emit();
  assert.deepEqual(flow.config, before, 'opening home settings does not save default logging');
  let editor = flow.get('homes-list').querySelector('.selected-home');
  let row = editor.querySelectorAll('.setting-row').find((field) => field['data-option'] === 'logHomeAwayEvents');
  assert.equal(row.querySelector('label').textContent, 'Home/Away change logging');
  assert.equal(row.querySelector('.form-text').textContent, 'Write changes between Home and Away to the Homebridge log');
  let input = row.querySelector('input');
  assert.equal(input.checked, true);
  input.checked = false;
  await input.emit('change');
  assert.equal(input['aria-description'], 'Home override');
  assert.equal(row.classList.contains('overridden-setting'), true);
  assert.deepEqual(flow.config.homes, [{ name: 'Lawson', logHomeAwayEvents: false }]);
  await tiles[1].emit();
  let other = flow
    .get('homes-list')
    .querySelector('.selected-home')
    .querySelectorAll('.setting-row')
    .find((field) => field['data-option'] === 'logHomeAwayEvents');
  assert.equal(other.querySelector('input').checked, true, 'another home retains the default');
  assert.deepEqual(flow.config.devices, before.devices);
  assert.deepEqual(flow.config.options, before.options);
  assert.equal(
    flow
      .get('global-device-settings')
      .querySelectorAll('.setting-row')
      .some((field) => field['data-option'] === 'logHomeAwayEvents'),
    false,
  );
  await flow.get('native-save').emit();
  assert.deepEqual(flow.persisted.homes, [{ name: 'Lawson', logHomeAwayEvents: false }]);
});

test('discovery deduplicates home tiles and opening a tile preserves defaults', async () => {
  let flow = await deviceSettings(async () => ({
    status: 'success',
    homes: [{ name: ' Lawson ' }, { name: 'lawson' }, { name: '' }, { name: 123 }],
    devices: [{ serialNumber: 'CAMERA', name: 'Front door', type: 'Doorbell' }],
  }));
  assert.equal(flow.get('home-gallery').querySelector('.device-tile'), null);
  await flow.get('discover-devices').emit();
  assert.notEqual(flow.get('device-gallery').querySelector('.device-tile'), null);
  assert.equal(flow.get('home-gallery').querySelectorAll('.device-tile').length, 1);
  assert.equal(flow.requests.filter((request) => request.route === '/accounts/discover').length, 2);
  assert.equal(flow.config.homes, undefined, 'discovery must not create configuration');
  await flow.get('home-gallery').querySelector('.device-tile').emit();
  await setImmediate();
  assert.equal(flow.config.homes, undefined);
  let row = flow.get('homes-list').children[0];
  assert.equal(
    row.querySelectorAll('input').some((input) => input.type === 'text'),
    false,
  );
  assert.equal(row.scrollCalls ?? 0, 0);
  assert.equal(
    row.querySelectorAll('input').some((input) => input.focusOptions !== undefined),
    false,
  );
});

test('disabling an account retires both inventories while preserving configured home settings', async () => {
  let flow = await deviceSettings(async () => ({
    status: 'success',
    devices: [{ serialNumber: 'CAMERA', name: 'Front door', type: 'Doorbell' }],
    homes: [{ name: 'Lawson' }, { name: 'Other' }],
  }));
  await flow.get('discover-devices').emit();
  await flow.get('home-gallery').querySelector('.device-tile').emit();
  let weather = flow.get('homes-list').querySelectorAll('input')[1];
  weather.checked = true;
  await weather.emit('change');
  await setImmediate();
  let configured = structuredClone(flow.config.homes);
  let toggle = flow
    .get('accounts-list')
    .querySelectorAll('input')
    .find((input) => input.id === 'enabled-account-0');
  toggle.checked = false;
  await toggle.emit('change');
  assert.equal(flow.get('home-gallery').querySelector('.device-tile'), null);
  assert.equal(flow.get('device-gallery').querySelector('.device-tile'), null);
  assert.equal(flow.get('add-home').hidden, false);
  assert.equal(flow.get('add-device').hidden, false);
  assert.match(flow.get('device-discovery-status').textContent, /Accounts changed/);
  await setImmediate();
  assert.deepEqual(flow.config.homes, configured);
});

test('discovered homes and devices replace manual add buttons with tiles', async () => {
  for (let status of ['success', 'partial']) {
    let flow = await deviceSettings(async () => ({
      status,
      devices: [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Camera' }],
      homes: [{ name: 'Lawson' }],
    }));
    assert.equal(flow.get('add-home').hidden === true, false);
    await flow.get('discover-devices').emit();
    assert.equal(flow.get('add-home').hidden, true);
    assert.equal(flow.get('add-device').hidden, true);
    let tile = flow.get('home-gallery').querySelector('.device-tile');
    await tile.emit();
    assert.equal(flow.get('add-home').hidden, true);
    await tile.emit();
    assert.equal(flow.get('add-home').hidden, true);
    assert.equal(flow.get('add-device').hidden, true);
    assert.equal(flow.config.homes, undefined);
  }
});

test('new discovered homes allow numeric elevation entry before weather is enabled and retain it when toggled', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [], homes: [{ name: 'Lawson' }] }));
  await flow.get('discover-devices').emit();
  await flow.get('home-gallery').querySelector('.device-tile').emit();
  let inputs = flow.get('homes-list').children[0].querySelectorAll('input');
  assert.equal(inputs[2].type, 'number');
  assert.equal(inputs[2].step, 1);
  inputs[2].value = '604';
  await inputs[2].emit('input');
  await setImmediate();
  assert.equal(flow.config.homes[0].elevation, 604);
  assert.equal(inputs[2].disabled === true, false);
  inputs[1].checked = true;
  await inputs[1].emit('change');
  inputs = flow.get('homes-list').children[0].querySelectorAll('input');
  assert.equal(inputs[2].disabled === true, false);
  inputs[2].value = '605';
  await inputs[2].emit('input');
  inputs[1].checked = false;
  await inputs[1].emit('change');
  inputs = flow.get('homes-list').children[0].querySelectorAll('input');
  assert.equal(inputs[2].disabled === true, false);
  assert.equal(Number(inputs[2].value), 605);
  await setImmediate();
  assert.deepEqual(flow.config.homes, [{ name: 'Lawson', weather: false, elevation: 605 }]);
});

test('empty and failed discovery retain manual home and device entry', async () => {
  let failed = false;
  let found = false;
  let flow = await deviceSettings(async () => ({
    status: failed === true ? 'failed' : 'success',
    devices: found === true ? [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Camera' }] : [],
    homes: [],
  }));
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('add-home').hidden, false);
  await flow.get('add-home').emit();
  let name = flow
    .get('homes-list')
    .querySelectorAll('.field')
    .find((field) => field['data-option'] === 'name')
    .querySelector('input');
  name.value = 'Manual';
  await name.emit('input');
  await setImmediate();
  assert.deepEqual(flow.config.homes, [{ name: 'Manual' }]);
  assert.equal(flow.get('add-device').hidden, false);
  failed = true;
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('add-home').hidden, false);
  assert.equal(flow.get('add-device').hidden, false);
  failed = false;
  found = true;
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('add-device').hidden, true);
  failed = true;
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('add-device').hidden, true, 'retained discovered devices still use tiles');
});

for (let reverse of [false, true]) {
  test('Heat Link settings retain temperature support across accounts, reverse=' + reverse, async () => {
    let accounts = [
      { name: 'Protobuf', type: 'nest', access_token: 'fabricated-first' },
      { name: 'HomeGraph', type: 'googlehome', refreshToken: 'fabricated-other', useHomeGraph: true },
    ];
    let read = async ({ accounts }) => {
      let graph = accounts[0].useHomeGraph === true;
      let capabilities = { hotWaterBoost: false, hotWaterTemperature: graph === false };
      return {
        status: 'success',
        priority: graph === true ? 1 : 0,
        devices: [{ serialNumber: 'LINK', name: accounts[0].name, type: 'Heatlink', capabilities }],
      };
    };
    let flow = await deviceSettings(read, [], undefined, { accounts: reverse === true ? accounts.reverse() : accounts, discover: read });
    assert.equal(flow.get('device-gallery').querySelector('.device-tile-name')?.textContent, 'HomeGraph');
    let keys = (await openDevice(flow)).querySelectorAll('.setting-row').map((field) => field['data-option']);
    assert.equal(keys.includes('hotwaterMinTemp'), true);
    assert.equal(keys.includes('hotwaterBoostTime'), false);
    let index = reverse === true ? 1 : 0;
    await accountTile(flow.get, index).emit();
    let enabled = flow.get('accounts-list').querySelectorAll('input').find((input) => input.id === 'enabled-account-' + index);
    enabled.checked = false;
    await enabled.emit('change');
    assert.equal(flow.get('device-gallery').querySelectorAll('.device-tile').length, 0);
  });
}

test('camera transfer warning follows discovery without creating an override', async () => {
  let device = { serialNumber: 'CAM', name: 'Entry', type: 'Camera' };
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [device] }), []);
  await flow.get('discover-devices').emit();
  let row = await openDevice(flow);
  let gallery = flow.get('device-gallery');
  assert.equal(gallery.querySelectorAll('.device-tile-warning').length, 0);
  assert.equal(row.querySelectorAll('.device-warning').length, 0);
  device.capabilities = { webrtc: false };
  await flow.get('discover-devices').emit();
  let editor = flow.get('devices-list');
  let badge = gallery.querySelector('.device-tile-warning');
  assert.match(badge.textContent, /⚠/);
  assert.equal(badge.title, 'Transfer this camera to Google Home');
  assert.equal(badge['aria-label'], 'Warning. ' + badge.title);
  let warning = editor.querySelector('.device-warning');
  assert.doesNotMatch(warning.textContent, /⚠/);
  assert.equal(warning.querySelector('a').textContent, badge.title);
  assert.equal(warning.querySelector('a').href, 'https://support.google.com/googlehome/answer/13038234?hl=en');
  device.capabilities = { webrtc: true };
  await flow.get('discover-devices').emit();
  assert.equal(gallery.querySelectorAll('.device-tile-warning').length, 0);
  assert.equal(editor.querySelectorAll('.device-warning').length, 0);
  assert.deepEqual(flow.config.devices, []);
});

test('Heat Link editors follow refreshed capabilities without changing saved settings', async () => {
  let original = { serialNumber: 'LINK', hotwaterBoostTime: '60m', hotwaterMinTemp: '35', eveHistory: false, custom: 'keep' };
  let device = { serialNumber: 'LINK', name: 'Water', type: 'Heatlink' };
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [device] }), [original]);
  for (let [boost, temperature] of [[true, false], [false, true], [true, true], [undefined, undefined]]) {
    device.capabilities = { hotWaterBoost: boost, hotWaterTemperature: temperature };
    await flow.get('discover-devices').emit();
    let row = await openDevice(flow);
    let keys = row.querySelectorAll('.setting-row').map((field) => field['data-option']);
    assert.equal(keys.includes('hotwaterBoostTime'), boost !== false);
    assert.equal(keys.includes('hotwaterMinTemp'), temperature !== false);
    assert.equal(keys.includes('hotwaterMaxTemp'), temperature !== false);
    assert.equal(keys.includes('eveHistory'), true);
    assert.equal(keys.includes('logHotWaterEvents'), true);
    assert.equal(row.querySelector('.editor-inclusion').querySelector('input').disabled, false);
  }
  device.capabilities = { hotWaterBoost: false, hotWaterTemperature: false };
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('device-gallery').querySelectorAll('.device-tile').length, 0);
  assert.equal(flow.get('devices-list').querySelectorAll('.selected-device').length, 0);
  assert.equal(flow.get('unmatched-overrides').hidden, true);
  assert.deepEqual(flow.config.devices, [original]);
});

test('Refreshing a Heat Link clears invalid temperature input only when temperature control is unsupported', async () => {
  let original = { serialNumber: 'LINK', hotwaterMinTemp: '35', hotwaterMaxTemp: '60' };
  let device = { serialNumber: 'LINK', name: 'Water', type: 'Heatlink' };
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [device] }), [original]);
  await flow.get('discover-devices').emit();
  let editor = await openDevice(flow);
  for (let input of editor.querySelectorAll('input').filter((input) => input.type === 'number')) {
    input.value = '35.2';
    input.validity = { valid: false };
    await input.emit('input');
  }
  await flow.get('discover-devices').emit();
  assert.match(flow.get('save-status').textContent, /Minimum hot water temperature/);
  device.capabilities = { hotWaterBoost: false, hotWaterTemperature: false };
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('save-status').textContent, '');
  assert.equal(flow.get('discard-invalid-settings').hidden, true);
  assert.deepEqual(flow.config.devices, [original]);
});

test('A hidden heating-only Heat Link stays matched and its saved limits do not block saving', async () => {
  let original = { serialNumber: 'LINK', exclude: true, hotwaterMinTemp: '70', hotwaterMaxTemp: '40' };
  let device = {
    serialNumber: 'LINK',
    name: 'Upstairs',
    type: 'Heatlink',
    capabilities: { hotWaterBoost: false, hotWaterTemperature: false },
  };
  let discover = async () => ({ status: 'success', devices: [device] });
  let flow = await deviceSettings(discover, [original]);
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('unmatched-overrides').hidden, true);
  assert.equal(flow.get('save-status').textContent, '');
  assert.equal(flow.get('device-gallery').querySelectorAll('.device-tile').length, 0);
  let rows = flow.get('options-fields').querySelectorAll('.setting-row');
  let debug = rows.find((row) => row['data-option'] === 'debug').querySelector('input');
  debug.checked = true;
  await debug.emit('change');
  await setImmediate();
  await flow.get('native-save').emit();
  assert.deepEqual(flow.persisted.devices, [original]);
  flow = await deviceSettings(discover, flow.persisted.devices);
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('unmatched-overrides').hidden, true);
  device.capabilities.hotWaterTemperature = true;
  await flow.get('discover-devices').emit();
  assert.match(flow.get('save-status').textContent, /lower than the maximum/);
  assert.equal((await openDevice(flow)).querySelector('.editor-inclusion').querySelector('input').checked, false);
});

test('Saving a boost duration preserves hidden Heat Link temperature limits', async () => {
  let original = { serialNumber: 'LINK', name: 'Water', hotwaterMinTemp: '35', hotwaterMaxTemp: '60', eveHistory: false };
  let device = { serialNumber: 'LINK', name: 'Water', type: 'Heatlink', capabilities: { hotWaterBoost: true, hotWaterTemperature: false } };
  let discover = async () => ({ status: 'success', devices: [device] });
  let flow = await deviceSettings(discover, [original]);
  await flow.get('discover-devices').emit();
  let boost = (await openDevice(flow)).querySelectorAll('select').at(-1);
  boost.value = '60';
  await boost.emit('change');
  await setImmediate();
  await flow.get('native-save').emit();
  assert.deepEqual(flow.persisted.devices, [{ ...original, hotwaterBoostTime: '60m' }]);
  device.capabilities.hotWaterTemperature = true;
  let reopened = await deviceSettings(discover, flow.persisted.devices);
  await reopened.get('discover-devices').emit();
  let limits = (await openDevice(reopened)).querySelectorAll('input').filter((input) => input.type === 'number');
  assert.deepEqual(limits.map((input) => input.value), ['35', '60']);
});

test('Heat Link rejects conflicting limits before staging and can reopen the editor to correct them', async () => {
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'HEATLINK', name: 'Hot water', type: 'Heatlink' }] }),
    [],
  );
  await flow.get('discover-devices').emit();
  let limits = (row) => row.querySelectorAll('input').filter((input) => input.type === 'number');
  let [minimum, maximum] = limits(await openDevice(flow));
  minimum.value = '65';
  await minimum.emit('input');
  await setImmediate();
  for (let value of ['40', '65']) {
    maximum.value = value;
    await maximum.emit('input');
    await setImmediate();
    assert.equal(flow.get('native-save').disabled, true);
    assert.match(flow.get('save-status').textContent, /lower than the maximum/);
    assert.equal(flow.config.devices[0].hotwaterMaxTemp, undefined);
  }
  await flow.get('device-gallery').querySelector('.device-tile').emit();
  await flow.get('review-setting').emit();
  [minimum, maximum] = limits(await openDevice(flow));
  assert.deepEqual(minimum.focusOptions, { preventScroll: true });
  minimum.value = '64.5';
  await minimum.emit('input');
  await setImmediate();
  assert.equal(flow.get('native-save').disabled, false);
  assert.equal(flow.config.devices[0].hotwaterMaxTemp, '65');
});

test('Review setting can fix an unmatched Heat Link limit that conflicts with the default minimum', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [{ serialNumber: 'HEATLINK', hotwaterMaxTemp: '25' }]);
  await flow.get('discover-devices').emit();
  await flow.get('review-setting').emit();
  let maximum = flow.get('devices-list').querySelectorAll('input').find((input) => input.placeholder === '70');
  assert.deepEqual(maximum.focusOptions, { preventScroll: true });
  maximum.value = '60';
  await maximum.emit('input');
  await setImmediate();
  assert.equal(flow.get('native-save').disabled, false);
});

test('Heat Link overrides use runtime boost presets and numeric temperature limits', async () => {
  let original = { serialNumber: 'HEATLINK', hotwaterBoostTime: '45m', hotwaterMinTemp: '20', hotwaterMaxTemp: '75' };
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'HEATLINK', name: 'Hot water', type: 'Heatlink' }] }),
    [original],
  );
  await flow.get('discover-devices').emit();
  let row = await openDevice(flow);
  let boost = row.querySelectorAll('select').at(-1);
  assert.deepEqual(
    boost.children.map((entry) => entry.value),
    ['', '30', '60', '120'],
  );
  assert.equal(boost.value, '60', 'legacy durations display the same nearest preset as runtime');
  let temperatures = row.querySelectorAll('input').filter((input) => input.type === 'number');
  assert.equal(temperatures.length, 2);
  assert.equal(temperatures[0].step, 0.5);
  assert.equal(temperatures[0].placeholder, '30');
  assert.equal(temperatures[1].placeholder, '70');
  assert.equal(temperatures[0].value, '20', 'custom limits are retained');
  assert.deepEqual(flow.config.devices, [original]);
  boost.value = '120';
  await boost.emit('change');
  temperatures[0].value = '35.5';
  await temperatures[0].emit('input');
  temperatures[1].value = '65';
  await temperatures[1].emit('input');
  await setImmediate();
  assert.equal(flow.config.devices[0].hotwaterBoostTime, '120m');
  boost.value = '90';
  await boost.emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[0].hotwaterBoostTime, '120m', 'unsupported boost values are rejected');
  assert.equal(flow.config.devices[0].hotwaterMinTemp, '35.5');
  assert.equal(flow.config.devices[0].hotwaterMaxTemp, '65');
  temperatures[0].value = 'invalid';
  temperatures[0].validity = { valid: false };
  await temperatures[0].emit('input');
  await setImmediate();
  assert.equal(flow.config.devices[0].hotwaterMinTemp, '35.5');
  temperatures[0].validity = { valid: true };
  temperatures[0].value = '';
  await temperatures[0].emit('input');
  boost.value = '';
  await boost.emit('change');
  await setImmediate();
  assert.equal(Object.hasOwn(flow.config.devices[0], 'hotwaterMinTemp'), false);
  assert.equal(Object.hasOwn(flow.config.devices[0], 'hotwaterBoostTime'), false);
});

for (let existing of [false, true]) {
  test('enabling Weather stages only its own home and device together, existing home=' + existing, async () => {
    let other = { name: 'Lawson', weather: false };
    let home = existing === true ? { name: ' test ', weather: false, elevation: 42, exclude: true } : { name: 'Test' };
    let homes = existing === true ? [other, home] : [other];
    let drafts = [];
    let flow = await deviceSettings(
      async () => ({
        status: 'success',
        homes: [{ name: 'Lawson' }, { name: 'Test' }],
        devices: [{ serialNumber: 'WEATHER', name: 'Test', type: 'Weather', homeName: 'Test' }],
      }),
      existing === true ? [{ serialNumber: 'WEATHER', exclude: true, eveHistory: false }] : [],
      undefined,
      { homes, options: { exclude: true }, stage: async (draft) => drafts.push(structuredClone(draft[0])) },
    );
    await flow.get('discover-devices').emit();
    let toggle = (await openDevice(flow)).querySelector('input');
    assert.equal(toggle.disabled, false);
    assert.equal(toggle.checked, false);
    assert.equal(drafts.length, 0);
    toggle.checked = true;
    await toggle.emit('change');
    await setImmediate();
    assert.equal(drafts.length, 1);
    assert.deepEqual(drafts[0].homes, [other, { ...home, weather: true }]);
    assert.equal(drafts[0].devices[0].exclude, false);
    assert.equal(drafts[0].devices[0].eveHistory, existing === true ? false : undefined);
    assert.equal(flow.get('device-gallery').querySelector('.device-tile')['data-excluded'], 'false');
    await flow.get('home-gallery').querySelectorAll('.device-tile')[1].emit();
    let inputs = flow.get('homes-list').querySelector('.selected-home').querySelectorAll('input');
    assert.equal(inputs[0].checked, false);
    assert.equal(inputs[1].checked, true);
    toggle = (await openDevice(flow)).querySelector('input');
    toggle.checked = false;
    await toggle.emit('change');
    await setImmediate();
    assert.equal(flow.config.devices[0].exclude, true);
    assert.deepEqual(flow.config.homes, [other, { ...home, weather: true }]);
  });
}

test('Weather requires home opt-in and keeps explicit device inclusion across home changes', async () => {
  for (let exclude of [false, true]) {
    let flow = await deviceSettings(
      async () => ({
        status: 'success',
        homes: [{ name: 'Lawson' }],
        devices: [{ serialNumber: 'WEATHER', name: 'Weather', type: 'Weather', homeName: 'Lawson' }],
      }),
      [{ serialNumber: 'WEATHER', exclude }],
    );
    await flow.get('discover-devices').emit();
    let tile = flow.get('device-gallery').querySelector('.device-tile');
    let row = await openDevice(flow);
    assert.equal(tile['data-excluded'], 'true');
    let help = row.querySelector('.editor-inclusion-help');
    assert.match(row.querySelector('input').title, /also turns on Weather station/);
    assert.equal(row.querySelector('input').title, help.textContent);
    assert.equal(row.querySelector('input')['aria-describedby'], help.id);
    assert.equal(row.querySelector('input').disabled, false);
    assert.equal(row.querySelector('input').checked, false);
    await flow.get('home-gallery').querySelector('.device-tile').emit();
    let weather = flow.get('homes-list').children[0].querySelectorAll('input')[1];
    for (let enabled of [true, false]) {
      weather.checked = enabled;
      await weather.emit('change');
      await setImmediate();
      let toggle = (await openDevice(flow)).querySelector('input');
      assert.equal(toggle.disabled, false);
      assert.equal(toggle.checked, enabled && !exclude);
      assert.equal(tile['data-excluded'], String(!enabled || exclude));
      assert.equal(flow.config.devices[0].exclude, exclude);
    }
  }
});

test('discovered device exclusion follows device, home and global precedence without persisting inherited values', async () => {
  for (let global of [false, true]) {
    for (let homeExclude of [undefined, false, true]) {
      for (let deviceExclude of [undefined, false, true]) {
        let flow = await deviceSettings(
          async () => ({
            status: 'success',
            homes: [{ name: 'Lawson' }],
            devices: [{ serialNumber: 'MANUAL', name: 'Camera', type: 'Camera', homeName: ' lawson ' }],
          }),
          [{ serialNumber: 'MANUAL', ...(deviceExclude === undefined ? {} : { exclude: deviceExclude }) }],
        );
        let globalInput = flow.get('global-device-settings').querySelectorAll('input')[0];
        globalInput.checked = global;
        await globalInput.emit('change');
        await flow.get('discover-devices').emit();
        let homeTile = flow.get('home-gallery').querySelector('.device-tile');
        let deviceTile = flow.get('device-gallery').querySelector('.device-tile');
        assert.equal(homeTile['data-excluded'], String(global));
        await homeTile.emit();
        let homeToggle = flow.get('homes-list').children[0].querySelectorAll('input')[0];
        assert.equal(homeToggle.checked, global !== true);
        if (homeExclude !== undefined) {
          homeToggle.checked = homeExclude !== true;
          await homeToggle.emit('change');
        }
        assert.equal(homeTile['data-excluded'], String(homeExclude ?? global));
        assert.equal(homeTile.title, (homeExclude ?? global) === true ? 'Disabled' : 'Enabled');
        assert.equal(
          homeTile.querySelector('.device-tile-state').textContent,
          homeExclude === undefined ? 'Default settings' : 'Custom settings',
        );
        let excluded = deviceExclude ?? homeExclude ?? global;
        assert.equal(deviceTile['data-excluded'], String(excluded));
        await openDevice(flow);
        let deviceToggle = flow.get('devices-list').children[0].querySelectorAll('input')[0];
        assert.equal(deviceTile.title, excluded === true ? 'Disabled' : 'Enabled');
        assert.equal(deviceTile['aria-description'], deviceTile.title);
        assert.equal(deviceToggle.checked, (deviceExclude ?? homeExclude ?? global) !== true);
        assert.equal(
          deviceToggle['aria-description'],
          deviceExclude !== undefined ? 'Device override' : homeExclude !== undefined ? 'Using home setting' : 'Using global default',
        );
        await setImmediate();
        assert.equal(flow.config.devices[0].exclude, deviceExclude, 'inherited values must remain absent from device configuration');
        await flow.get('homes-list').querySelector('.close-home-settings').emit();
        let remove = flow.get('home-gallery').querySelector('.remove-home-tile-override');
        assert.equal(remove.hidden, homeExclude === undefined);
        if (homeExclude !== undefined) {
          await remove.emit();
        }
        let after = flow.get('devices-list').children[0].querySelectorAll('input')[0];
        assert.equal(deviceTile['data-excluded'], String(deviceExclude ?? global));
        assert.equal(after.checked, (deviceExclude ?? global) !== true);
      }
    }
  }
});

test('Google Home Add checks and saves the selected HomeGraph backend and hides it for other account types', async () => {
  let flow = await ui();
  await flow.get('open-connection').emit();
  assert.equal(flow.get('homegraph-option').hidden, false);
  assert.equal(flow.get('use-homegraph').checked, false);
  flow.get('google-home-refresh').value = homeCredentials.refreshToken;
  flow.get('use-homegraph').checked = true;
  await flow.get('use-homegraph').emit('change');
  await flow.get('connect').emit();
  assert.equal(flow.calls.at(-1).payload.useHomeGraph, true);
  await flow.get('use-account').emit();
  assert.equal(flow.updates.at(-1)[0].accounts.at(-1).useHomeGraph, true);
  await flow.get('open-connection').emit();
  for (let type of ['google', 'nest']) {
    flow.get('account-type').value = type;
    await flow.get('account-type').emit('change');
    assert.equal(flow.get('homegraph-option').hidden, true);
    assert.equal(flow.get('use-homegraph').checked, false);
  }
});

test('partial discovery shows the same refresh warning on every tab', async () => {
  let flow = await deviceSettings(undefined, [], undefined, {
    discover: async () => ({ status: 'partial', homes: [{ name: 'Home' }], devices: [] }),
  });
  let refresh = flow.get('discover-devices');
  for (let tab of ['accounts', 'homes', 'devices', 'options']) {
    await flow.get('tab-' + tab).emit();
    assert.equal(refresh['data-badge'], 'warning');
    assert.match(refresh.title, /may be missing/);
    assert.equal(refresh['aria-label'], refresh.title);
  }
});

test('Google Home Edit exposes HomeGraph below Field Test and saves the changed selection', async () => {
  let discover = async () => ({ status: 'success', homes: [{ name: 'Home' }], devices: [] });
  let flow = await deviceSettings(discover, [], undefined, { discover });
  let refresh = flow.get('discover-devices');
  let status = flow.get('device-discovery-status');
  assert.equal(refresh['data-badge'], '');
  let edit = accountTile(flow.get, 0);
  await edit.handlers.get('click')({ currentTarget: edit });
  let panel = flow.get('manual-account-editor');
  let labels = panel.querySelectorAll('label').map((label) => label.textContent || label.children.at(-1)?.textContent);
  assert.ok(labels.indexOf('Use Google Home API (experimental)') > labels.indexOf('Use test API (advanced)'));
  let toggles = panel.querySelectorAll('input').filter((input) => input.type === 'checkbox');
  let homegraph = toggles.at(-1);
  assert.equal(homegraph.checked, false);
  homegraph.checked = true;
  await homegraph.emit('change');
  assert.equal(refresh['data-badge'], 'warning');
  assert.equal(refresh.title, 'Accounts changed. Refresh homes and devices.');
  assert.equal(refresh['aria-label'], status.textContent);
  await panel
    .querySelectorAll('button')
    .find((button) => button['data-connection-state'] !== undefined)
    .emit();
  assert.equal(flow.requests.at(-1).payload.useHomeGraph, true);
  homegraph.checked = false;
  await homegraph.emit('change');
  assert.equal(panel.querySelector('.account-status').textContent, '');
  await collapseAccount(flow.get);
  await setImmediate();
  assert.equal(flow.config.accounts[0].useHomeGraph, false);
  await refresh.emit();
  assert.equal(refresh['data-badge'], '');
  assert.equal(refresh.title, 'Refresh homes and devices');
  assert.equal(status.textContent, '');
});

test('account staging validates backend choice and supports disabling an existing HomeGraph opt-in', () => {
  let original = { name: 'Home', type: 'googlehome', ...homeCredentials, useHomeGraph: true };
  let configs = [{ platform: 'NestAccfactory', accounts: [original] }];
  let next = stageAccount(configs, {
    name: 'Home',
    type: 'googlehome',
    credentials: homeCredentials,
    target: { index: 0, expected: JSON.stringify(original) },
    useHomeGraph: false,
  });
  assert.equal(next[0].accounts[0].useHomeGraph, false);
  assert.equal(original.useHomeGraph, true);
  for (let value of ['true', 1, null]) {
    assert.throws(() => stageAccount(configs, { name: 'Home', type: 'googlehome', credentials: homeCredentials, useHomeGraph: value }));
  }
  assert.throws(() => stageAccount(configs, { name: 'Nest', type: 'google', credentials, useHomeGraph: true }));
});

test('settings tabs support keyboard navigation without changing the draft', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  let before = structuredClone(flow.config);
  await flow.get('tab-devices').emit();
  assert.equal(flow.get('devices-settings').hidden, false);
  assert.equal(flow.get('accounts-settings').hidden, true);
  assert.equal(flow.get('tab-devices')['aria-selected'], 'true');
  assert.equal(flow.get('tab-devices').tabIndex, 0);
  let prevented = false;
  await flow.get('tab-devices').emit('keydown', {
    key: 'ArrowRight',
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(flow.get('options-settings').hidden, false);
  assert.equal(flow.get('tab-devices').tabIndex, -1);
  await flow.get('tab-options').emit('keydown', { key: 'Home', preventDefault() {} });
  assert.equal(flow.get('accounts-settings').hidden, false);
  await flow.get('tab-accounts').emit('keydown', { key: 'ArrowLeft', preventDefault() {} });
  assert.equal(flow.get('options-settings').hidden, false);
  assert.deepEqual(flow.config, before);
});

test('home and device header switches invert exclude, preserve inheritance on viewing and stage only deliberate overrides', async () => {
  let flow = await deviceSettings(
    async () => ({
      status: 'success',
      homes: [{ name: 'Lawson' }],
      devices: [{ serialNumber: 'THERMOSTAT', name: 'Kitchen', type: 'Thermostat', homeName: 'Lawson' }],
    }),
    [],
  );
  let global = flow.get('global-device-settings').querySelector('input');
  global.checked = true;
  await global.emit('change');
  await flow.get('discover-devices').emit();
  let before = structuredClone(flow.config);
  await flow.get('home-gallery').querySelector('.device-tile').emit();
  let home = flow.get('homes-list').querySelector('.selected-home');
  let homeControl = home.querySelector('.editor-inclusion');
  let homeEnabled = homeControl.querySelector('input');
  assert.equal(homeEnabled.checked, false);
  assert.equal(homeEnabled['aria-description'], 'Using global default');
  assert.equal(homeControl.querySelector('button'), null);
  assert.deepEqual(flow.config, before, 'opening a home preserves inherited exclusion');
  assert.equal(homeEnabled['aria-describedby'], home.querySelector('.editor-inclusion-help').id);
  assert.match(home.querySelector('.editor-inclusion-help').textContent, /Apple Home/);
  assert.equal(
    home.querySelectorAll('.setting-row').some((row) => row['data-option'] === 'exclude'),
    false,
  );
  homeEnabled.checked = true;
  await homeEnabled.emit('change');
  await setImmediate();
  assert.equal(flow.config.homes[0].exclude, false);
  assert.equal(homeControl.querySelector('span').textContent, 'Enabled');
  let homeTile = flow.get('home-gallery').querySelector('.device-tile');
  assert.equal(homeTile['data-excluded'], 'false');
  assert.equal(homeTile.querySelector('.device-tile-state').textContent, 'Custom settings');
  assert.equal(homeEnabled['aria-description'], 'Home override');
  let devicesBefore = structuredClone(flow.config.devices);
  await flow.get('device-gallery').querySelector('.device-tile').emit();
  let device = flow.get('devices-list').querySelector('.selected-device');
  let deviceControl = device.querySelector('.editor-inclusion');
  let deviceEnabled = deviceControl.querySelector('input');
  assert.equal(deviceEnabled.checked, true, 'the home inclusion overrides the global exclusion');
  assert.deepEqual(flow.config.devices, devicesBefore, 'opening a device does not create an override');
  assert.equal(deviceEnabled['aria-describedby'], device.querySelector('.editor-inclusion-help').id);
  assert.match(device.querySelector('.editor-inclusion-help').textContent, /Apple Home/);
  deviceEnabled.checked = false;
  await deviceEnabled.emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[0].exclude, true);
  assert.equal(deviceControl.querySelector('span').textContent, 'Disabled');
  assert.equal(flow.get('device-gallery').querySelector('.device-tile')['data-excluded'], 'true');
  assert.equal(deviceEnabled['aria-description'], 'Device override');
  deviceEnabled.checked = true;
  await deviceEnabled.emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[0].exclude, false, 'matching an inherited value remains an explicit override after editing');
  assert.equal(flow.get('device-gallery').querySelector('.device-tile')['data-excluded'], 'false');
  homeEnabled.checked = false;
  await homeEnabled.emit('change');
  await setImmediate();
  assert.equal(
    flow.get('devices-list').querySelector('.selected-device').querySelector('.editor-inclusion').querySelector('input').checked,
    true,
  );
  assert.equal(flow.config.devices[0].exclude, false, 'a later home change cannot overwrite the explicit device choice');
});

test('home options, global defaults and manual override descriptions expose useful help without saving defaults', async () => {
  let flow = await deviceSettings(async () => ({ status: 'failed', devices: [] }));
  let before = structuredClone(flow.config);
  for (let row of flow.get('global-device-settings').querySelectorAll('.setting-row')) {
    assert.equal(row.querySelector('input')['aria-describedby'], row.querySelector('.form-text').id);
  }
  let description = flow
    .get('devices-list')
    .querySelectorAll('.setting-row')
    .find((row) => row['data-option'] === 'name');
  assert.match(description.querySelector('.form-text').textContent, /does not rename the device/);
  assert.deepEqual(flow.config, before);
  await flow.get('add-home').emit();
  let rows = flow.get('homes-list').querySelectorAll('.setting-row');
  for (let key of ['name', 'weather', 'elevation']) {
    let row = rows.find((row) => row['data-option'] === key);
    assert.equal(row.querySelector('input')['aria-describedby'], row.querySelector('.form-text').id);
  }
  let name = rows.find((row) => row['data-option'] === 'name').querySelector('input');
  name.value = 'Lawson';
  await name.emit('input');
  await setImmediate();
  assert.deepEqual(flow.config.homes, [{ name: 'Lawson' }], 'showing help does not save weather, elevation or exclusion defaults');
  let elevation = rows.find((row) => row['data-option'] === 'elevation');
  assert.equal(elevation.querySelector('label').textContent, 'Elevation');
  assert.match(elevation.querySelector('.form-text').textContent, /in metres/);
  assert.equal(elevation.querySelector('input').min, 0);
  assert.equal(elevation.querySelector('input').max, 8848);
  assert.equal(elevation.querySelector('input').step, 1);
});

test('device settings explain cooldown timing and thermostat controls without writing defaults', async () => {
  let flow = await deviceSettings(
    async () => ({
      status: 'success',
      devices: [
        { serialNumber: 'DOORBELL', name: 'Front Door', type: 'Doorbell' },
        { serialNumber: 'THERMOSTAT', name: 'Kitchen', type: 'Thermostat' },
      ],
    }),
    [{ serialNumber: 'DOORBELL' }, { serialNumber: 'THERMOSTAT' }],
  );
  await flow.get('discover-devices').emit();
  let rows = (await openDevice(flow, 'Front Door')).querySelectorAll('.setting-row');
  rows.push(...(await openDevice(flow, 'Kitchen')).querySelectorAll('.setting-row'));
  for (let key of [
    'eveHistory',
    'motionCooldown',
    'doorbellCooldown',
    'humiditySensor',
    'temperatureSensor',
    'fanDuration',
    'logThermostatEvents',
  ]) {
    let matching = rows.filter((row) => row['data-option'] === key);
    assert.equal(matching.length > 0, true);
    for (let row of matching) {
      let input = row.querySelector('input,select');
      let help = row.querySelector('.form-text');
      assert.equal(help.textContent.length > 0, true);
      assert.equal(input['aria-describedby'], help.id);
      if (key.endsWith('Cooldown') === true) {
        assert.match(help.textContent, /^Seconds /);
        assert.equal(row.querySelector('label').textContent.includes('(seconds)'), false);
      }
    }
  }
  let motion = rows.find((row) => row['data-option'] === 'motionCooldown');
  let doorbell = rows.find((row) => row['data-option'] === 'doorbellCooldown');
  assert.match(motion.querySelector('.form-text').textContent, /keep Apple Home motion active/);
  assert.match(doorbell.querySelector('.form-text').textContent, /reporting another doorbell press/);
  assert.deepEqual(flow.config.devices, [{ serialNumber: 'DOORBELL' }, { serialNumber: 'THERMOSTAT' }]);
  let logging = rows.find((row) => row['data-option'] === 'logThermostatEvents');
  assert.equal(logging.querySelector('label').textContent, 'Thermostat change logging');
  assert.equal(
    logging.querySelector('.form-text').textContent,
    'Write mode and target-temperature changes, including their source, to the Homebridge log',
  );
  let toggle = logging.querySelector('input');
  assert.equal(toggle.checked, false);
  assert.equal(logging.classList.contains('inherited-setting'), true);
  toggle.checked = true;
  await toggle.emit('change');
  assert.equal(flow.config.devices[1].logThermostatEvents, true);
  assert.equal(logging.classList.contains('overridden-setting'), true);
  toggle.checked = false;
  await toggle.emit('change');
  assert.equal(flow.config.devices[1].logThermostatEvents, false);
  assert.equal(logging.classList.contains('overridden-setting'), true);
});

test('Protect motion logging is offered only for identified wired models without erasing saved overrides', async () => {
  let devices = [
    { serialNumber: 'WIRED', name: 'Hallway', type: 'Protect', model: 'Protect (2nd gen, wired)' },
    { serialNumber: 'BATTERY', name: 'Garage', type: 'Protect', model: 'Protect (2nd gen, battery)' },
    { serialNumber: 'UNKNOWN', name: 'Bedroom', type: 'Protect' },
  ];
  let overrides = devices.map((device) => ({ serialNumber: device.serialNumber, logMotionEvents: true }));
  let flow = await deviceSettings(async () => ({ status: 'success', devices }), overrides);
  let before = structuredClone(flow.config);
  await flow.get('discover-devices').emit();
  for (let device of devices) {
    let fields = (await openDevice(flow, device.name)).querySelectorAll('.setting-row').map((row) => row['data-option']);
    assert.equal(fields.includes('logMotionEvents'), device.serialNumber === 'WIRED', device.serialNumber);
    assert.equal(fields.includes('eveHistory'), true, 'all Protects retain device history');
  }
  assert.deepEqual(flow.config, before);
});

test('device controls distinguish explicit overrides and restore inheritance when numeric values are cleared', async () => {
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Camera' }] }),
    [{ serialNumber: 'CAMERA', eveHistory: true, ffmpegDebug: false, motionCooldown: '30' }],
  );
  let before = structuredClone(flow.config);
  await flow.get('discover-devices').emit();
  await openDevice(flow);
  let rows = flow.get('devices-list').querySelectorAll('.setting-row');
  for (let key of ['eveHistory', 'ffmpegDebug', 'motionCooldown']) {
    let row = rows.find((field) => field['data-option'] === key);
    assert.equal(row.classList.contains('overridden-setting'), true, key);
    assert.equal(row.querySelector('button'), null, 'the outline marks overrides without extra buttons');
    assert.equal(row.querySelector('input,select')['aria-description'], 'Device override');
  }
  let capacity = rows.find((field) => field['data-option'] === 'maxStreams');
  assert.equal(capacity.classList.contains('inherited-setting'), true);
  assert.equal(capacity.classList.contains('overridden-setting'), false);
  assert.deepEqual(flow.config, before, 'opening settings never saves inherited defaults');
  let input = capacity.querySelector('input');
  input.value = '2';
  await input.emit('input');
  assert.equal(capacity.classList.contains('overridden-setting'), true);
  assert.equal(flow.config.devices[0].maxStreams, 2);
  input.value = '';
  await input.emit('input');
  assert.equal(capacity.classList.contains('overridden-setting'), false);
  assert.equal(capacity.classList.contains('inherited-setting'), true);
  assert.equal(input['aria-description'], 'Using built-in default');
  assert.equal(Object.hasOwn(flow.config.devices[0], 'maxStreams'), false);
});

test('HKSV3 settings stay hidden without a positive capability check and preserve saved overrides', async () => {
  for (let cameraSupport of [
    undefined,
    async () => false,
    async () => 'true',
    async () => {
      throw new Error('HAP unavailable');
    },
  ]) {
    let flow = await deviceSettings(
      async () => ({ status: 'success', devices: [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Camera' }] }),
      [{ serialNumber: 'CAMERA', modernCamera: false }],
      undefined,
      { cameraSupport, options: { modernCamera: true } },
    );
    await flow.get('discover-devices').emit();
    for (let id of ['options-fields', 'devices-list']) {
      assert.equal(flow.get(id).querySelectorAll('.setting-row').some((row) => row['data-option'] === 'modernCamera'), false);
    }
    assert.equal(flow.config.options.modernCamera, true);
    assert.equal(flow.config.devices[0].modernCamera, false);
  }
});

test('a camera inherits the global HKSV3 switch until explicitly disabled, including after reopening settings', async () => {
  let discover = async () => ({ status: 'success', devices: [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Camera' }] });
  let cameraSupport = async () => true;
  let flow = await deviceSettings(discover, [{ serialNumber: 'CAMERA', ffmpegTranscode: false, maxStreams: 1 }], undefined, {
    cameraSupport,
    options: { ffmpegTranscode: true, maxStreams: 4 },
  });
  let viewers = (id) => flow.get(id).querySelectorAll('.setting-row').find((row) => row['data-option'] === 'maxStreams');
  let transcode = (id) => flow.get(id).querySelectorAll('.setting-row').find((row) => row['data-option'] === 'ffmpegTranscode');
  let control = (id) =>
    flow.get(id).querySelectorAll('.setting-row').find((row) => row['data-option'] === 'modernCamera').querySelector('input');
  await flow.get('discover-devices').emit();
  let global = control('options-fields');
  assert.equal(global.checked, false);
  assert.equal(transcode('options-fields'), undefined);
  global.checked = true;
  await global.emit('change');
  await setImmediate();
  assert.equal(flow.config.options.modernCamera, true);
  assert.equal(ffmpegFields(flow).hardware.checked, true);
  assert.equal(Object.hasOwn(flow.config.options, 'ffmpegHWAccel'), false);
  assert.equal(Object.hasOwn(flow.config.devices[0], 'ffmpegHWAccel'), false);
  assert.equal(Object.hasOwn(flow.config.devices[0], 'modernCamera'), false);
  await openDevice(flow);
  let device = control('devices-list');
  assert.equal(viewers('options-fields').hidden, true);
  assert.equal(viewers('devices-list').hidden, true);
  assert.equal(device.checked, true);
  device.checked = false;
  await device.emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[0].modernCamera, false);
  assert.equal(transcode('devices-list'), undefined);
  await flow.get('native-save').emit();
  assert.equal(flow.persisted.options.ffmpegTranscode, true);
  assert.equal(flow.persisted.devices[0].ffmpegTranscode, false);
  flow = await deviceSettings(discover, flow.persisted.devices, undefined, { cameraSupport, options: flow.persisted.options });
  await flow.get('discover-devices').emit();
  await openDevice(flow);
  assert.equal(control('options-fields').checked, true);
  assert.equal(control('devices-list').checked, false);
  assert.equal(viewers('options-fields').hidden, true);
  assert.equal(viewers('devices-list').hidden, false);
  assert.equal(Number(viewers('devices-list').querySelector('input').value), 1);
  assert.equal(flow.config.options.maxStreams, 4);
  assert.equal(ffmpegFields(flow).hardware.checked, true);
  let rows = flow.get('devices-list').querySelectorAll('.setting-row');
  assert.equal(rows.find((row) => row['data-option'] === 'ffmpegHWAccel').querySelector('input').checked, false);
  global = control('options-fields');
  global.checked = false;
  await global.emit('change');
  await setImmediate();
  assert.equal(ffmpegFields(flow).hardware.checked, false);
  assert.equal(transcode('options-fields'), undefined);
  assert.equal(transcode('devices-list'), undefined);
  assert.equal(flow.config.options.ffmpegTranscode, true);
  assert.equal(flow.config.devices[0].ffmpegTranscode, false);
  assert.equal(viewers('options-fields').hidden, false);
});

test('doorbell settings group video before logging and keep device help and overrides scoped', async () => {
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Doorbell' }] }),
    [{ serialNumber: 'CAMERA', custom: 'preserved' }],
    undefined,
    { cameraSupport: async () => true },
  );
  await flow.get('discover-devices').emit();
  let before = structuredClone(flow.config);
  let globalRows = [
    ...flow.get('options-fields').querySelectorAll('.setting-row'),
    ...flow.get('global-device-settings').querySelectorAll('.setting-row'),
  ];
  await openDevice(flow);
  let deviceRows = flow.get('devices-list').querySelectorAll('.setting-row');
  assert.deepEqual(deviceRows.map((row) => row['data-option']), [
    'eveHistory', 'doorbellCooldown', 'motionCooldown', 'maxStreams', 'modernCamera',
    'ffmpegHWAccel', 'logMotionEvents', 'ffmpegDebug',
  ]);
  let deviceHelp = {
    maxStreams: 'Maximum live viewers for this camera in standard HomeKit mode.',
    ffmpegHWAccel: 'Use a supported hardware video encoder when available.',
    logMotionEvents: 'Write detected motion events to the Homebridge log',
    modernCamera: 'Enable iOS 27 camera features, including multi-quality live viewing and HEVC recording.',
  };
  for (let [key, title] of Object.entries({
    maxStreams: 'Maximum simultaneous viewers',
    logMotionEvents: 'Motion event logging',
    ffmpegDebug: 'Video processing logging',
    ffmpegHWAccel: 'Video hardware acceleration',
    modernCamera: 'Modern HomeKit cameras (experimental)',
  })) {
    let global = globalRows.find((row) => row['data-option'] === key);
    let device = deviceRows.find((row) => row['data-option'] === key);
    for (let row of [global, device]) {
      let label = row.querySelector('label');
      let expected = row === device && key === 'modernCamera' ? 'Modern HomeKit (experimental)' : title;
      assert.equal(label.textContent || label.children.at(-1)?.textContent, expected);
      assert.equal(row.querySelector('input')['aria-describedby'], row.querySelector('.form-text').id);
    }
    assert.equal(device.querySelector('.form-text').textContent, deviceHelp[key] ?? global.querySelector('.form-text').textContent);
    if (key === 'modernCamera') {
      assert.match(global.querySelector('.form-text').textContent, /home hub and viewing devices/);
    }
  }
  assert.deepEqual(flow.config, before, 'rendering shared copy does not save inherited defaults');
  let modern = deviceRows.find((row) => row['data-option'] === 'modernCamera').querySelector('input');
  assert.equal(modern.checked, false);
  modern.checked = true;
  await modern.emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[0].modernCamera, true);
  assert.equal(Object.hasOwn(flow.config.options, 'modernCamera'), false);
  let hardware = deviceRows.find((row) => row['data-option'] === 'ffmpegHWAccel').querySelector('input');
  assert.equal(hardware.checked, true);
  hardware.checked = false;
  await hardware.emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[0].ffmpegHWAccel, false);
  assert.equal(flow.config.devices[0].custom, 'preserved');
  assert.equal(Object.hasOwn(flow.config.options, 'ffmpegHWAccel'), false, 'device edits remain scoped to the device');
});

test('global FFmpeg changes refresh inherited camera settings and preserve explicit off', async () => {
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Camera' }] }),
    [{ serialNumber: 'CAMERA', ffmpegDebug: false }],
  );
  await flow.get('discover-devices').emit();
  await openDevice(flow);
  let input = (section, key) =>
    flow
      .get(section)
      .querySelectorAll('.setting-row')
      .find((row) => row['data-option'] === key)
      .querySelector('input');
  for (let key of ['ffmpegDebug', 'ffmpegHWAccel']) {
    let global = input('options-fields', key);
    global.checked = true;
    await global.emit('change');
    await setImmediate();
    assert.equal(input('devices-list', key).checked, key !== 'ffmpegDebug');
  }
  assert.deepEqual(flow.config.devices, [{ serialNumber: 'CAMERA', ffmpegDebug: false }]);
});

test('grouped Options switches retain defaults, accessible descriptions and staged boolean values', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  let options = flow.get('options-fields');
  assert.deepEqual(flow.config.options, {}, 'rendering effective defaults does not save them');
  let groups = options.querySelectorAll('.options-group');
  assert.equal(groups.length, 2);
  for (let group of groups) {
    assert.equal(group['aria-labelledby'], group.querySelector('h3').id);
    assert.equal(group.querySelector('.options-card') !== null, true);
  }
  let rows = options.querySelectorAll('.setting-row');
  assert.equal(rows.length, 6);
  for (let row of rows) {
    let input = row.querySelector('input');
    assert.equal(row.querySelector('label').htmlFor, input.id);
    assert.equal(input['aria-describedby'], row.querySelector('.form-text').id);
    if (input.type === 'checkbox') {
      assert.equal(input.role ?? input['role'], 'switch');
    }
  }
  for (let key of ['logMotionEvents', 'logHomeAwayEvents', 'logThermostatEvents', 'logHotWaterEvents']) {
    assert.equal(
      rows.some((row) => row['data-option'] === key),
      false,
      'event defaults have one location under Devices',
    );
  }
  let debug = rows.find((row) => row['data-option'] === 'debug').querySelector('input');
  assert.equal(debug.checked, false);
  debug.checked = true;
  await debug.emit('change');
  await setImmediate();
  assert.equal(flow.config.options.debug, true);
  assert.equal(flow.persisted, undefined, 'switches stage but do not persist before native Save');
  assert.equal(flow.get('native-save').disabled, false);
  await flow.get('native-save').emit();
  assert.equal(flow.persisted.options.debug, true);
});

test('Heat Link event logging card edits are per-device and remain independent of thermostat settings', async () => {
  let flow = await deviceSettings(
    async () => ({
      status: 'success',
      devices: [
        { serialNumber: 'LINK', name: 'Hot water', type: 'Heatlink' },
        { serialNumber: 'PARENT', name: 'Thermostat', type: 'Thermostat' },
      ],
    }),
    [{ serialNumber: 'LINK' }, { serialNumber: 'PARENT' }],
  );
  await flow.get('discover-devices').emit();
  let parent = await openDevice(flow, 'Thermostat');
  let link = await openDevice(flow, 'Hot water');
  let row = link.querySelectorAll('.setting-row').find((field) => field['data-option'] === 'logHotWaterEvents');
  assert.notEqual(row, undefined);
  assert.equal(row.querySelector('input').checked, false);
  assert.equal(Object.hasOwn(flow.config.devices[0], 'logHotWaterEvents'), false);
  assert.equal(
    parent.querySelectorAll('.setting-row').some((field) => field['data-option'] === 'logHotWaterEvents'),
    false,
  );
  for (let enabled of [true, false]) {
    let input = flow
      .get('devices-list')
      .children[0].querySelectorAll('.setting-row')
      .find((field) => field['data-option'] === 'logHotWaterEvents')
      .querySelector('input');
    input.checked = enabled;
    await input.emit('change');
    assert.equal(flow.config.devices[0].logHotWaterEvents, enabled);
    assert.equal(Object.hasOwn(flow.config.devices[1], 'logHotWaterEvents'), false);
    assert.equal(flow.config.options.logHotWaterEvents, undefined);
  }
});

test('global event logging updates inherited device controls while preserving explicit overrides', async () => {
  let kinds = [
    ['Camera', 'logMotionEvents', true, 'Motion event logging'],
    ['Thermostat', 'logThermostatEvents', false, 'Thermostat change logging'],
    ['Heatlink', 'logHotWaterEvents', false, 'Hot water change logging'],
  ];
  let devices = kinds.flatMap(([type]) => [
    { serialNumber: type + '-DEFAULT', name: type + ' default', type },
    { serialNumber: type + '-CUSTOM', name: type + ' custom', type },
  ]);
  let overrides = kinds.flatMap(([type, key, value]) => [
    { serialNumber: type + '-DEFAULT' },
    { serialNumber: type + '-CUSTOM', [key]: value !== true },
  ]);
  let flow = await deviceSettings(async () => ({ status: 'success', devices }), overrides);
  await flow.get('discover-devices').emit();
  let before = structuredClone(flow.config.devices);
  let section = flow.get('global-device-settings').querySelector('.global-settings-group');
  assert.equal(section.querySelector('h4').textContent, 'Event logging');
  assert.equal(section['aria-labelledby'], section.querySelector('h4').id);
  let globalRows = section.querySelectorAll('.setting-row');
  assert.equal(globalRows.length, kinds.length);
  for (let [type, key, value, title] of kinds) {
    let row = globalRows.find((field) => field['data-option'] === key);
    let toggle = row.querySelector('input');
    assert.equal(row.querySelector('label').textContent, title);
    assert.equal(toggle.checked, value);
    for (let global of [value !== true, value]) {
      toggle.checked = global;
      await toggle.emit('change');
      await setImmediate();
      let setting = (editor) => editor.querySelectorAll('.setting-row').find((field) => field['data-option'] === key);
      let inherited = setting(await openDevice(flow, type + ' default'));
      let custom = setting(await openDevice(flow, type + ' custom'));
      assert.equal(inherited.querySelector('label').textContent, title);
      assert.equal(custom.querySelector('label').textContent, title);
      assert.equal(inherited.querySelector('input').checked, global, type);
      assert.equal(inherited.classList.contains('inherited-setting'), true);
      assert.equal(custom.querySelector('input').checked, value !== true);
      assert.equal(custom.classList.contains('overridden-setting'), true);
      assert.deepEqual(flow.config.devices, before, 'global edits never materialise or replace device overrides');
    }
  }
  await flow.get('native-save').emit();
  for (let [, key, value] of kinds) {
    assert.equal(flow.persisted.options[key], value);
  }
  assert.deepEqual(flow.persisted.devices, before);
});

test('native Save stays disabled for invalid text on another tab until it is corrected', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  let form = flow.get('settings-form');
  let panel = flow.get('options-settings');
  panel.className = 'settings-panel';
  form.append(panel);
  panel.append(flow.get('options-fields'));
  let inputs = panel.querySelectorAll('input');
  inputs[0].value = '/custom/ffmpeg';
  await inputs[0].emit('input');
  let limit = inputs.find((input) => input.type === 'number');
  limit.value = '999';
  limit.validity = { valid: false };
  await limit.emit('input');
  await flow.get('tab-accounts').emit();
  await flow.get('native-save').emit();
  assert.equal(flow.persisted, undefined);
  assert.equal(limit.value, '999');
  assert.equal(flow.get('native-save').disabled, true);
  assert.match(flow.get('save-status').textContent, /Maximum simultaneous viewers.*Options/);
  await flow.get('review-setting').emit();
  assert.equal(flow.get('options-settings').hidden, false);
  assert.deepEqual(limit.focusOptions, { preventScroll: true });
  limit.value = '2';
  limit.validity = { valid: true };
  await limit.emit('input');
  await setImmediate();
  assert.equal(flow.get('native-save').disabled, false);
});

test('every supported device resolves to its own installed gallery artwork', async () => {
  let { readdir } = await import('node:fs/promises');
  let icons = await readdir(new URL('../homebridge-ui/public/icons/', import.meta.url));
  let devices = Object.values(DEVICE_TYPE).map((type) => ({ type, name: type, serialNumber: type }));
  let flow = await deviceSettings(async () => ({ status: 'success', devices }));
  await flow.get('discover-devices').emit();
  let tiles = flow.get('device-gallery').querySelectorAll('.device-tile');
  let images = tiles.map((tile) => tile.querySelector('img').src);
  assert.equal(new Set(images).size, devices.length);
  for (let image of images) {
    assert.equal(icons.some((icon) => image === 'icons/' + icon), true, image);
  }
});

for (let temperatureUnits of ['c', 'f']) {
  test('thermostat artwork follows Homebridge UI temperature units ' + temperatureUnits, async () => {
    let discover = async () => ({
      status: 'success',
      devices: [{ serialNumber: 'THERMOSTAT', name: 'Kitchen', type: 'Thermostat' }],
    });
    let flow = await deviceSettings(discover, [], undefined, { serverEnv: { env: { temperatureUnits } } });
    await flow.get('discover-devices').emit();
    let tile = flow.get('device-gallery').querySelector('.device-tile');
    assert.equal(tile.querySelector('img').src, 'icons/thermostat-' + temperatureUnits + '.png');
  });
}

test('device tiles group inventory and stage an override only on an actual edit', async () => {
  let flow = await deviceSettings(async () => ({
    status: 'success',
    homes: [{ name: 'Lawson' }],
    devices: [
      { serialNumber: 'NEW', name: '<Kitchen>', type: 'Thermostat', homeName: 'Lawson' },
      { serialNumber: 'CAMERA', name: 'Entry', type: 'Camera', homeName: 'Other home' },
    ],
  }));
  await flow.get('discover-devices').emit();
  let before = structuredClone(flow.config);
  assert.equal(
    flow.get('devices-list').children.every((row) => row.hidden === true),
    true,
    'inventory initially hides saved overrides',
  );
  assert.equal(flow.get('unmatched-overrides').hidden, false);
  let gallery = flow.get('device-gallery');
  assert.deepEqual(
    gallery.querySelectorAll('h3').map((heading) => heading.textContent),
    ['Lawson', 'Other home'],
  );
  gallery.querySelectorAll('.device-home')[1].open = false;
  let tiles = gallery.querySelectorAll('.device-tile');
  assert.equal(tiles[0].querySelector('img').src, 'icons/thermostat-c.png');
  assert.equal(tiles[0].querySelector('img')['data-artwork'], 'thermostat-c');
  assert.equal(tiles[0].querySelector('.device-tile-name').textContent, '<Kitchen>');
  await tiles[0].emit();
  assert.deepEqual(flow.config, before, 'browsing inventory must not stage an override');
  assert.equal(gallery.querySelectorAll('.device-home')[1].open, false, 'selection preserves collapsed homes');
  let editor = flow.get('devices-list').querySelector('.selected-device');
  assert.equal(editor.querySelector('h4').textContent, '<Kitchen>');
  assert.equal(flow.get('devices-list').children.length, 1);
  let humidityLabel = editor.querySelectorAll('label').find((label) => label.textContent === 'Humidity sensor');
  let humidity = editor.querySelectorAll('input').find((input) => input.id === humidityLabel.htmlFor);
  humidity.checked = true;
  await humidity.emit('change');
  await setImmediate();
  assert.equal(flow.config.devices.length, before.devices.length + 1);
  assert.equal(flow.config.devices.at(-1).serialNumber, 'NEW');
  assert.equal(flow.config.devices.at(-1).humiditySensor, true);
  tiles = gallery.querySelectorAll('.device-tile');
  assert.equal(tiles[0].querySelector('.device-tile-state').textContent, 'Custom settings');
  flow.get('unmatched-overrides').open = true;
  await flow.get('unmatched-gallery').querySelector('.device-tile').emit();
  assert.equal(flow.get('devices-list').children.filter((row) => row.hidden === false).length, 1);
  assert.equal(flow.get('devices-list').children[0].hidden, false, 'only the unmatched override is revealed');
  await gallery.querySelectorAll('.device-tile')[0].emit();
  assert.equal(flow.get('devices-list').children.filter((row) => row.hidden === false).length, 1);
  assert.equal(flow.get('unmatched-overrides').hidden, false);
  await flow.get('add-device').emit();
  assert.equal(flow.get('devices-list').children.at(-1).hidden, false, 'manual addition reveals its editor');
});

test('device selection retains all tile nodes without moving focus or scrolling to settings', async () => {
  let flow = await deviceSettings(async () => ({
    status: 'success',
    devices: [
      { serialNumber: 'THERMOSTAT', name: 'Kitchen', type: 'Thermostat', homeName: 'Home' },
      { serialNumber: 'CAMERA', name: 'Entry', type: 'Camera', homeName: 'Home' },
    ],
  }));
  await flow.get('discover-devices').emit();
  let gallery = flow.get('device-gallery');
  let tiles = gallery.querySelectorAll('.device-tile');
  let summary = gallery.querySelector('summary');
  tiles[1].focus();
  await tiles[1].emit();
  assert.deepEqual(gallery.querySelectorAll('.device-tile'), tiles, 'selection retains every original tile');
  assert.equal(gallery.querySelector('summary'), summary);
  assert.equal(tiles[1]['aria-pressed'], 'true');
  assert.equal(tiles[0]['aria-pressed'], 'false');
  assert.equal(tiles[1]['aria-controls'], 'devices-list');
  let editor = flow.get('devices-list').querySelector('.selected-device');
  assert.equal(editor.focusOptions, undefined, 'opening settings must not take focus from the tile');
  assert.equal(editor.scrollCalls ?? 0, 0, 'opening settings must not force a scroll');
  await tiles[1].emit();
  assert.equal(flow.get('devices-list').querySelector('.selected-device'), null, 'reselecting closes the form');
  assert.equal(tiles[1]['aria-expanded'], 'false');
  await tiles[1].emit();
  editor = flow.get('devices-list').querySelector('.selected-device');
  let humidityLabel = editor.querySelectorAll('label').find((label) => label.textContent === 'Humidity sensor');
  let humidity = editor.querySelectorAll('input').find((input) => input.id === humidityLabel.htmlFor);
  humidity.focus();
  humidity.checked = true;
  await humidity.emit('change');
  assert.deepEqual(gallery.querySelectorAll('.device-tile'), tiles, 'editing updates tile state without replacing buttons');
  assert.equal(flow.get('devices-list').querySelector('.selected-device'), editor);
  assert.equal(tiles[1].querySelector('.device-tile-state').textContent, 'Custom settings');
  tiles[0].focus();
  await tiles[0].emit();
  assert.deepEqual(gallery.querySelectorAll('.device-tile'), tiles, 'the other original tile still works');
  assert.equal(tiles[1]['aria-pressed'], 'false');
  assert.equal(tiles[0]['aria-pressed'], 'true');
  let camera = flow.get('devices-list').querySelector('.selected-device');
  assert.equal(camera.querySelector('h4').textContent, 'Entry');
  assert.equal(camera.focusOptions, undefined);
  assert.equal(camera.scrollCalls ?? 0, 0);
});

test('inline device settings follow the selected row across resizing, closing and rediscovery', async () => {
  let inventory = Array.from({ length: 7 }, (_, index) => ({
    serialNumber: 'DEVICE' + index,
    name: 'Device ' + index,
    type: 'Thermostat',
    homeName: index < 5 ? 'First home' : 'Second home',
  }));
  let flow = await deviceSettings(async () => ({ status: 'success', devices: inventory }));
  await flow.get('discover-devices').emit();
  let gallery = flow.get('device-gallery');
  let tiles = gallery.querySelectorAll('.device-tile');
  let list = flow.get('devices-list');
  await tiles[0].emit();
  assert.equal(list.parentElement, tiles[0].parentElement.parentElement);
  assert.equal(list.previousElementSibling, tiles[2].parentElement, 'desktop editor follows the complete three-tile row');
  assert.equal(tiles[0]['aria-expanded'], 'true');
  await tiles[2].emit();
  let editor = list.querySelector('.selected-device');
  assert.equal(editor.querySelector('h4').textContent, 'Device 2');
  let control = editor.querySelector('input');
  flow.document.activeElement = control;
  flow.wideLayout.matches = true;
  flow.wideLayout.changed();
  assert.equal(list.previousElementSibling, tiles[3].parentElement, 'wide editor follows the complete four-tile row');
  assert.equal(list.querySelector('.selected-device'), editor, 'four-column layout retains the edited form');
  flow.wideLayout.matches = false;
  flow.wideLayout.changed();
  assert.equal(list.previousElementSibling, tiles[2].parentElement, 'narrowing restores the three-tile row');
  flow.layout.matches = true;
  flow.layout.changed();
  assert.equal(list.previousElementSibling, tiles[3].parentElement, 'compact editor follows the complete two-tile row');
  assert.equal(list.querySelector('.selected-device'), editor, 'resizing preserves the form');
  assert.deepEqual(control.focusOptions, { preventScroll: true });
  assert.equal(editor.scrollCalls ?? 0, 0);
  assert.deepEqual(gallery.querySelectorAll('.device-tile'), tiles);
  flow.singleColumn.matches = true;
  flow.singleColumn.changed();
  assert.equal(list.previousElementSibling, tiles[2].parentElement, 'phone editor follows its selected card');
  assert.equal(list.querySelector('.selected-device'), editor);
  assert.deepEqual(control.focusOptions, { preventScroll: true });
  flow.singleColumn.matches = false;
  flow.singleColumn.changed();
  assert.equal(list.previousElementSibling, tiles[3].parentElement, 'widening restores the two-card row');
  await editor.querySelector('.close-device-settings').emit();
  assert.equal(list.parentElement, flow.get('device-list-host'));
  assert.equal(tiles[2]['aria-expanded'], 'false');
  assert.deepEqual(tiles[2].focusOptions, { preventScroll: true });
  assert.equal(
    list.children.every((row) => row.hidden === true),
    true,
  );
  flow.document.activeElement = undefined;
  await tiles[5].emit();
  assert.equal(list.parentElement, tiles[5].parentElement.parentElement, 'selection moves the panel into its own home');
  assert.equal(list.previousElementSibling, tiles[6].parentElement);
  flow.layout.matches = false;
  flow.layout.changed();
  assert.equal(list.previousElementSibling, tiles[6].parentElement, 'an incomplete row still places the panel after its last tile');
  inventory = [{ ...inventory[5], name: 'Refreshed device', homeName: 'Refreshed home' }];
  await flow.get('discover-devices').emit();
  let refreshed = gallery.querySelector('.device-tile');
  assert.notEqual(refreshed, tiles[5]);
  assert.equal(list.previousElementSibling, refreshed.parentElement);
  assert.equal(list.querySelector('.selected-device').querySelector('h4').textContent, 'Refreshed device');
  await list.querySelector('.close-device-settings').emit();
  assert.equal(list.parentElement, flow.get('device-list-host'), 'closing restores the permanent list host');
});

test('tile removal clears only its override while the highlighted editor close action preserves settings', async () => {
  let original = [
    { serialNumber: 'FIRST', humiditySensor: true, custom: 'retained until removal' },
    { serialNumber: 'SECOND', eveHistory: false },
  ];
  let flow = await deviceSettings(
    async () => ({
      status: 'success',
      devices: [
        { serialNumber: 'FIRST', name: 'Kitchen', type: 'Thermostat' },
        { serialNumber: 'SECOND', name: 'Bedroom', type: 'Thermostat' },
      ],
    }),
    original,
  );
  await flow.get('discover-devices').emit();
  let tiles = flow.get('device-gallery').querySelectorAll('.device-tile');
  let firstRemove = tiles[1].parentElement.querySelector('.remove-tile-override');
  assert.equal(firstRemove.parentElement, tiles[1].parentElement, 'remove is a sibling of the selection button');
  assert.equal(firstRemove['aria-label'], 'Remove configuration override for Kitchen');
  assert.equal(firstRemove.hidden, false);
  await tiles[1].emit();
  let editor = flow.get('devices-list').querySelector('.selected-device');
  let close = editor.querySelector('.close-device-settings');
  assert.equal(close.textContent, '×');
  assert.equal(close['aria-label'], 'Close device settings');
  assert.equal(editor.querySelector('.remove-device-override').hidden, true, 'expanded editor has no visible remove action');
  await close.emit();
  await setImmediate();
  assert.deepEqual(flow.config.devices, original, 'closing never changes overrides');
  await tiles[0].emit();
  await firstRemove.emit();
  await setImmediate();
  assert.deepEqual(flow.config.devices, [original[1]], 'removal is scoped to the tile regardless of which editor is open');
  assert.equal(firstRemove.hidden, true);
  editor = flow.get('devices-list').querySelector('.selected-device');
  assert.equal(editor.querySelector('h4').textContent, 'Bedroom');
  await tiles[1].emit();
  editor = flow.get('devices-list').querySelector('.selected-device');
  let humidityLabel = editor.querySelectorAll('label').find((label) => label.textContent === 'Humidity sensor');
  let humidity = editor.querySelectorAll('input').find((input) => input.id === humidityLabel.htmlFor);
  humidity.checked = true;
  await humidity.emit('change');
  await setImmediate();
  assert.equal(firstRemove.hidden, true, 'tile removal stays hidden while the editor is open');
  await editor.querySelector('.close-device-settings').emit();
  assert.equal(firstRemove.hidden, false, 'closing restores the saved override removal action');
  assert.equal(editor.querySelector('.remove-device-override').hidden, true);
});

test('home tiles open settings inline without saving defaults and retain focus while editing', async () => {
  let flow = await deviceSettings(async () => ({
    status: 'success',
    homes: [{ name: 'Lawson' }, { name: 'Other home' }],
    devices: [],
  }));
  await flow.get('discover-devices').emit();
  let gallery = flow.get('home-gallery');
  let tiles = gallery.querySelectorAll('.device-tile');
  let before = structuredClone(flow.config);
  assert.equal(tiles.length, 2);
  assert.equal(tiles[0].querySelector('img').src, 'icons/home.png');
  await tiles[0].emit();
  assert.deepEqual(flow.config, before, 'viewing a home must not create an override');
  let list = flow.get('homes-list');
  let editor = list.querySelector('.selected-home');
  assert.equal(editor.querySelector('h3').textContent, 'Lawson');
  assert.equal(list.previousElementSibling, tiles[1].parentElement);
  assert.equal(tiles[0]['aria-expanded'], 'true');
  let inputs = editor.querySelectorAll('input');
  assert.equal(inputs[0]['aria-description'], 'Using built-in default');
  inputs[1].checked = true;
  inputs[1].focus();
  await inputs[1].emit('change');
  inputs[2].value = '605';
  await inputs[2].emit('input');
  inputs[0].checked = false;
  await inputs[0].emit('change');
  await setImmediate();
  assert.deepEqual(flow.config.homes, [{ name: 'Lawson', weather: true, elevation: 605, exclude: true }]);
  assert.equal(list.querySelector('.selected-home'), editor, 'home edits retain the current form');
  assert.deepEqual(gallery.querySelectorAll('.device-tile'), tiles);
  assert.equal(tiles[0]['data-excluded'], 'true');
  assert.equal(tiles[0].querySelector('.device-tile-state').textContent, 'Custom settings');
  let saved = structuredClone(flow.config);
  await editor.querySelector('.close-home-settings').emit();
  assert.deepEqual(flow.config, saved, 'closing preserves home settings');
  assert.equal(list.parentElement, flow.get('home-list-host'));
  assert.equal(tiles[0]['aria-expanded'], 'false');
  assert.deepEqual(tiles[0].focusOptions, { preventScroll: true });
  await tiles[1].emit();
  let remove = tiles[0].parentElement.querySelector('.remove-home-tile-override');
  assert.equal(remove.hidden, false);
  await remove.emit();
  await setImmediate();
  assert.deepEqual(flow.config.homes, []);
  assert.deepEqual(flow.config.devices, before.devices);
  assert.equal(remove.hidden, true);
  editor = list.querySelector('.selected-home');
  assert.equal(editor.querySelector('h3').textContent, 'Other home', 'removing another override keeps the selected home');
});

test('home inline placement responds to width and discovery retirement restores manual editing', async () => {
  let flow = await deviceSettings(async () => ({
    status: 'success',
    homes: Array.from({ length: 5 }, (_, index) => ({ name: 'Home ' + index })),
    devices: [],
  }));
  await flow.get('discover-devices').emit();
  let gallery = flow.get('home-gallery');
  let tiles = gallery.querySelectorAll('.device-tile');
  await tiles[0].emit();
  let list = flow.get('homes-list');
  assert.equal(list.previousElementSibling, tiles[2].parentElement);
  flow.layout.matches = true;
  flow.layout.changed();
  assert.equal(list.previousElementSibling, tiles[1].parentElement);
  let elevation = list.querySelector('.selected-home').querySelectorAll('input')[2];
  elevation.value = '200';
  await elevation.emit('input');
  let enabled = flow.get('accounts-list').querySelector('.account-enabled').querySelector('input');
  enabled.checked = false;
  await enabled.emit('change');
  await setImmediate();
  assert.equal(gallery.children.length, 0);
  assert.equal(list.parentElement, flow.get('home-list-host'));
  assert.equal(list.children[0].hidden, false, 'configured homes remain editable after account changes');
  assert.equal(
    list.children[0].querySelectorAll('input').some((input) => input.value === 200),
    true,
  );
  assert.equal(flow.get('add-home').hidden, false);
});

test('discovery sorts home and device icons naturally by name with unassigned devices last', async () => {
  let flow = await deviceSettings(
    async () => ({
      status: 'success',
      homes: [{ name: 'Zulu' }, { name: 'Home 10' }, { name: 'alpha' }, { name: 'Home 2' }],
      devices: [
        { serialNumber: 'UNKNOWN2', name: 'yard', type: 'Camera' },
        { serialNumber: 'ZULU', name: 'A camera', type: 'Camera', homeName: 'Zulu' },
        { serialNumber: 'ENTRY2', name: 'Entry', type: 'Camera', homeName: 'Alpha' },
        { serialNumber: 'BED10', name: 'Bedroom 10', type: 'Thermostat', homeName: 'Alpha' },
        { serialNumber: 'UNKNOWN1', name: 'Attic', type: 'Camera', homeName: '   ' },
        { serialNumber: 'ENTRY1', name: 'Entry', type: 'Camera', homeName: 'Alpha' },
        { serialNumber: 'BED2', name: 'bedroom 2', type: 'Thermostat', homeName: 'Alpha' },
      ],
    }),
    [
      { serialNumber: 'ZULU', exclude: true },
      { serialNumber: 'ENTRY2', eveHistory: false },
    ],
  );
  let before = structuredClone(flow.config);
  await flow.get('discover-devices').emit();
  assert.deepEqual(flow.config, before, 'sorting must not reorder or rewrite saved overrides');
  let homeNames = flow
    .get('home-gallery')
    .querySelectorAll('.device-tile-name')
    .map((node) => node.textContent);
  assert.deepEqual(homeNames, ['alpha', 'Home 2', 'Home 10', 'Zulu']);
  let groups = flow.get('device-gallery').querySelectorAll('.device-home');
  assert.deepEqual(
    groups.map((group) => group.querySelector('h3').textContent),
    ['Alpha', 'Zulu', 'Other devices'],
  );
  assert.deepEqual(
    groups[0].querySelectorAll('.device-tile-name').map((node) => node.textContent),
    ['bedroom 2', 'Bedroom 10', 'Entry', 'Entry'],
  );
  assert.deepEqual(
    groups[2].querySelectorAll('.device-tile-name').map((node) => node.textContent),
    ['Attic', 'yard'],
  );
  let entries = groups[0].querySelectorAll('.device-tile');
  await entries[2].emit();
  assert.equal(flow.get('devices-list').querySelector('.selected-device').querySelector('.device-meta').textContent, 'Serial ENTRY1');
  await entries[3].emit();
  assert.equal(flow.get('devices-list').querySelector('.selected-device').querySelector('.device-meta').textContent, 'Serial ENTRY2');
  assert.deepEqual(flow.config, before);
});

test('unmatched overrides are a collapsible gallery containing only undiscovered saved serials', async () => {
  let original = [
    { serialNumber: 'KNOWN', name: 'Known camera', eveHistory: false },
    { serialNumber: ' missing ', name: '<Saved description>', custom: { preserve: true }, motionCooldown: '45s' },
  ];
  let flow = await deviceSettings(
    async () => ({
      status: 'partial',
      devices: [{ serialNumber: 'KNOWN', name: 'Entry', type: 'Camera', homeName: 'Home' }],
    }),
    original,
  );
  await flow.get('discover-devices').emit();
  let section = flow.get('unmatched-overrides');
  let gallery = flow.get('unmatched-gallery');
  let tiles = gallery.querySelectorAll('.device-tile');
  assert.equal(section.hidden, false);
  assert.equal(tiles.length, 1);
  assert.equal(tiles[0].querySelector('img').src, 'icons/unmatched.png');
  assert.equal(tiles[0].querySelector('.device-tile-name').textContent, '<Saved description>');
  assert.equal(tiles[0].querySelector('.device-meta').textContent, ' missing ');
  section.open = true;
  await tiles[0].emit();
  assert.deepEqual(flow.config.devices, original, 'opening unmatched settings must not modify the override');
  let list = flow.get('devices-list');
  let editor = list.querySelector('.selected-device');
  assert.equal(list.parentElement, gallery);
  assert.equal(list.children.filter((row) => row.hidden === false).length, 1);
  assert.equal(list.children.length, 1, 'discovered overrides are never duplicated in this section');
  assert.equal(
    editor.querySelectorAll('label').some((label) => label.textContent === 'Motion cooldown'),
    false,
  );
  let exclude = editor.querySelectorAll('input').find((input) => input.type === 'checkbox');
  exclude.checked = false;
  await exclude.emit('change');
  await setImmediate();
  assert.deepEqual(gallery.querySelectorAll('.device-tile'), tiles, 'editing retains unmatched tile identity');
  assert.deepEqual(flow.config.devices[1], { ...original[1], exclude: true });
  section.open = false;
  await editor.querySelector('.close-device-settings').emit();
  assert.equal(section.open, false, 'redrawing never reopens a collapsed section');
  assert.equal(list.parentElement, flow.get('device-list-host'));
  assert.deepEqual(tiles[0].focusOptions, { preventScroll: true });
  section.open = true;
  await tiles[0].parentElement.querySelector('.remove-tile-override').emit();
  await setImmediate();
  assert.deepEqual(flow.config.devices, [original[0]]);
  assert.equal(section.hidden, true, 'the section disappears when no unmatched overrides remain');
  assert.equal(gallery.children.length, 0);
});

test('unmatched overrides become discovered tiles after rediscovery and stay editable after discovery failure', async () => {
  let result = { status: 'success', devices: [] };
  let original = [{ serialNumber: 'MATCH', name: 'Saved name', custom: 'preserved' }];
  let flow = await deviceSettings(async () => result, original);
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('unmatched-overrides').hidden, false, 'empty successful discovery retains unmatched overrides');
  let tile = flow.get('unmatched-gallery').querySelector('.device-tile');
  await tile.emit();
  result = { status: 'success', devices: [{ serialNumber: 'MATCH', name: 'Real name', type: 'Thermostat' }] };
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('unmatched-overrides').hidden, true);
  assert.equal(flow.get('unmatched-gallery').children.length, 0);
  assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Real name');
  assert.deepEqual(flow.config.devices, original);
  result = { status: 'failed', devices: [] };
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('unmatched-overrides').hidden, true, 'failed discovery must not classify every override as unmatched');
  assert.equal(flow.get('devices-list').children[0].hidden, false, 'manual editors remain available');
  assert.deepEqual(flow.config.devices, original);
});

test('home, device and unmatched tiles toggle closed without modifying saved configuration', async () => {
  let flow = await deviceSettings(
    async () => ({
      status: 'success',
      homes: [{ name: 'Lawson' }],
      devices: [{ serialNumber: 'KNOWN', name: 'Kitchen', type: 'Thermostat', homeName: 'Lawson' }],
    }),
    [
      { serialNumber: 'KNOWN', exclude: true },
      { serialNumber: 'OTHER', eveHistory: false, custom: 'preserved' },
    ],
  );
  await flow.get('discover-devices').emit();
  let before = structuredClone(flow.config);
  for (let [galleryId, listId, hostId] of [
    ['home-gallery', 'homes-list', 'home-list-host'],
    ['device-gallery', 'devices-list', 'device-list-host'],
    ['unmatched-gallery', 'devices-list', 'device-list-host'],
  ]) {
    let gallery = flow.get(galleryId);
    let tile = gallery.querySelector('.device-tile');
    await tile.emit();
    assert.equal(tile['aria-expanded'], 'true');
    assert.equal(tile['aria-pressed'], 'true');
    await tile.emit();
    assert.equal(tile['aria-expanded'], 'false');
    assert.equal(tile['aria-pressed'], 'false');
    assert.equal(gallery.querySelector('.device-tile'), tile, 'toggling retains the original button');
    assert.equal(flow.get(listId).parentElement, flow.get(hostId));
    assert.deepEqual(flow.config, before, 'closing a tile must not change saved settings or insert defaults');
    await tile.emit();
    assert.equal(tile['aria-expanded'], 'true', 'the same tile reopens its settings');
    await tile.emit();
  }
});

test('account tiles toggle inline settings, retain verification and never expose credentials on the gallery', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  let gallery = flow.get('account-gallery');
  let tiles = gallery.querySelectorAll('.device-tile');
  let before = structuredClone(flow.config);
  assert.equal(tiles.length, 2);
  assert.equal(tiles[0].querySelector('.device-art')['data-badge'], 'success');
  assert.equal(tiles[0].querySelector('.device-meta').textContent, 'Google Home');
  assert.equal(tiles[1].querySelector('.device-meta').textContent, 'Nest');
  assert.equal(tiles[0].querySelector('.account-tile-status').textContent, 'Enabled · Connection verified');
  assert.equal(tiles[1].querySelector('.account-tile-status').textContent, 'Disabled · Not checked');
  assert.equal(gallery.querySelectorAll('input').length, 0, 'credentials are not rendered on collapsed tiles');
  let list = flow.get('accounts-list');
  assert.equal(
    list.children.every((entry) => entry.hidden === true),
    true,
  );
  await tiles[0].emit();
  assert.equal(tiles[0]['aria-expanded'], 'true');
  assert.equal(list.previousElementSibling, tiles[1].parentElement);
  assert.equal(list.children.filter((entry) => entry.hidden === false).length, 1);
  assert.deepEqual(gallery.querySelectorAll('.device-tile'), tiles);
  assert.deepEqual(flow.config, before, 'opening an account does not stage configuration');
  flow.layout.matches = true;
  flow.layout.changed();
  assert.equal(list.previousElementSibling, tiles[1].parentElement);
  await tiles[0].emit();
  assert.equal(tiles[0]['aria-expanded'], 'false');
  assert.equal(list.parentElement, flow.get('account-list-host'));
  assert.deepEqual(flow.config, before);
  await tiles[1].emit();
  assert.equal(list.children[1].hidden, false);
  await list.children[1].querySelector('.close-account-settings').emit();
  assert.equal(tiles[1]['aria-expanded'], 'false');
  assert.deepEqual(tiles[1].focusOptions, { preventScroll: true });
});

test('switching account tiles retains staged fields and removal still requires confirmation', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  await accountTile(flow.get, 0).emit();
  let editor = flow.get('manual-account-editor');
  let name = editor.querySelector('input');
  name.value = 'Renamed home';
  await name.emit('input');
  await accountTile(flow.get, 1).emit();
  assert.equal(editor.querySelector('input').value, 'Secondary');
  assert.equal(flow.config.accounts[0].name, 'Renamed home');
  await accountTile(flow.get, 0).emit();
  assert.equal(editor.querySelector('input').value, 'Renamed home');
  await collapseAccount(flow.get);
  let before = flow.config.accounts.length;
  let tile = accountTile(flow.get, 0);
  await tile.parentElement.querySelector('.remove-account-tile').emit();
  assert.equal(flow.config.accounts.length, before);
  let confirmation = flow.get('accounts-list').children[0].querySelector('.account-removal-panel');
  await confirmation
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Remove account')
    .emit();
  assert.equal(flow.config.accounts.length, before - 1);
});

test('closing an account tile retains staged credentials and retires local check feedback', async () => {
  let pending = undefined;
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [] }),
    [],
    async () => pending?.promise ?? { status: 'success' },
  );
  let gallery = flow.get('account-gallery');
  let tile = gallery.querySelector('.device-tile');
  await tile.emit();
  let editor = flow.get('manual-account-editor');
  let token = editor.querySelectorAll('input').find((input) => input.value === 'fabricated-refresh');
  token.value = 'fabricated-unapplied-refresh';
  await token.emit('input');
  pending = Promise.withResolvers();
  let checking = editor.querySelector('.account-check').emit();
  assert.equal(editor.querySelector('.account-check').disabled, true);
  assert.equal(editor.querySelector('.account-status').textContent, 'Checking…');
  await tile.emit();
  assert.equal(editor.hidden, true);
  assert.equal(tile['aria-expanded'], 'false');
  pending.resolve({ status: 'success' });
  await checking;
  assert.equal(flow.config.accounts[0].refreshToken, 'fabricated-unapplied-refresh');
  assert.equal(editor.hidden, true);
  assert.equal(editor.children.length, 0);
  assert.equal(tile['aria-expanded'], 'false');
  assert.equal(gallery.querySelector('.device-tile'), tile);
  assert.equal(gallery.querySelectorAll('input').length, 0);
});

test('account avatar badges reflect pending, failed and timed-out checks with accessible status text', async () => {
  for (let [result, label] of [
    ['success', 'Connection verified'],
    ['failed', 'Connection failed'],
    ['timeout', 'Connection timed out'],
  ]) {
    let pending = undefined;
    let flow = await deviceSettings(
      async () => ({ status: 'success', devices: [] }),
      [],
      async () => pending?.promise ?? { status: 'success' },
    );
    let tile = flow.get('account-gallery').querySelector('.device-tile');
    let icon = tile.querySelector('.device-art');
    let before = structuredClone(flow.config);
    pending = Promise.withResolvers();
    let check = flow
      .get('accounts-list')
      .children[0].querySelectorAll('button')
      .find((button) => button['data-connection-state'] !== undefined);
    let checking = check.emit();
    assert.equal(icon['data-badge'], 'pending');
    assert.equal(tile['aria-busy'], 'true');
    assert.equal(tile.title, 'Enabled · Checking…');
    pending.resolve({ status: result });
    await checking;
    assert.equal(tile.querySelector('.device-art'), icon, 'status updates keep the original avatar and tile');
    assert.equal(icon['data-badge'], result);
    assert.equal(tile['aria-busy'], 'false');
    assert.equal(tile.title, 'Enabled · ' + label);
    assert.equal(tile.querySelector('.account-tile-status').textContent, 'Enabled · ' + label);
    assert.deepEqual(flow.config, before, 'checking never changes saved configuration');
  }
});

test('unchecked accounts share a plain avatar and retain badges after verification', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  let tiles = flow.get('account-gallery').querySelectorAll('.device-tile');
  let icon = tiles[1].querySelector('.device-art');
  assert.equal(icon['data-badge'], '');
  assert.equal(tiles[1]['data-excluded'], 'true');
  let enabled = flow.get('accounts-list').children[1].querySelector('input');
  enabled.checked = true;
  await enabled.emit('change');
  assert.equal(icon['data-badge'], '');
  assert.equal(tiles[1]['data-excluded'], 'false');
  let check = flow
    .get('accounts-list')
    .children[1].querySelectorAll('button')
    .find((button) => button['data-connection-state'] !== undefined);
  await check.emit();
  assert.equal(icon['data-badge'], 'success');
  enabled = flow.get('accounts-list').children[1].querySelector('input');
  enabled.checked = false;
  await enabled.emit('change');
  assert.equal(icon['data-badge'], 'success', 'muted disabled avatar retains the verified badge');
  assert.equal(tiles[1]['data-excluded'], 'true');
  assert.equal(tiles[1].title, 'Disabled · Connection verified');
});

test('account tile sorting uses names without reordering saved accounts or misrouting actions', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  // Rename through the real editor so sorting is checked after changes as well
  // as discovery/startup, while account precedence stays in its original order.
  for (let [index, name] of [
    [0, 'Zulu 10'],
    [1, 'zulu 2'],
  ]) {
    let row = flow.get('accounts-list').children[index].querySelector('.account-row');
    let edit = accountTile(flow.get, Number(row.id.slice('account-'.length)));
    await edit.emit('click', { currentTarget: edit });
    let editor = flow.get('manual-account-editor');
    let input = editor.querySelector('input');
    input.value = name;
    await input.emit('input');
    await collapseAccount(flow.get);
    await setImmediate();
  }
  let gallery = flow.get('account-gallery');
  let tiles = gallery.querySelectorAll('.device-tile');
  assert.deepEqual(
    tiles.map((tile) => tile.querySelector('.device-tile-name').textContent),
    ['zulu 2', 'Zulu 10'],
  );
  assert.deepEqual(
    flow.config.accounts.map((account) => account.name),
    ['Zulu 10', 'zulu 2'],
  );
  assert.deepEqual(
    flow.config.accounts.map((account) => account.type),
    ['googlehome', 'nest'],
  );
  assert.equal(tiles[0].querySelector('.device-art')['data-badge'], '');
  assert.equal(tiles[1].querySelector('.device-art')['data-badge'], 'success');
  // The second visible tile belongs to the first saved account.
  await flow.get('accounts-list').children[1].querySelector('.close-account-settings').emit();
  await tiles[1].emit();
  assert.equal(flow.get('accounts-list').children[0].hidden, false);
  assert.equal(flow.get('accounts-list').children[1].hidden, true);
  let check = flow
    .get('accounts-list')
    .children[0].querySelectorAll('button')
    .find((button) => button['data-connection-state'] !== undefined);
  await check.emit();
  assert.equal(flow.requests.at(-1).payload.type, 'googlehome');
  assert.equal(flow.requests.at(-1).payload.refreshToken, 'fabricated-refresh');
  await tiles[0].parentElement.querySelector('.remove-account-tile').emit();
  let confirmation = flow.get('accounts-list').children[1].querySelector('.account-removal-panel');
  assert.equal(confirmation.hidden, false);
  assert.equal(flow.config.accounts.length, 2);
  await confirmation
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Remove account')
    .emit();
  await setImmediate();
  assert.deepEqual(
    flow.config.accounts.map((account) => account.name),
    ['Zulu 10'],
  );
  assert.equal(flow.config.accounts[0].refreshToken, 'fabricated-refresh');
});

test('opening an account tile directly exposes editable configuration while retaining its Enabled control', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  let tile = accountTile(flow.get, 0);
  let before = structuredClone(flow.config);
  await tile.emit();
  let editor = flow.get('manual-account-editor');
  assert.equal(editor.hidden, false);
  assert.equal(editor.querySelector('input').value, 'Home');
  assert.equal(editor.querySelector('input').focusOptions, undefined);
  let row = flow.get('accounts-list').children[0].querySelector('.account-row');
  assert.equal(
    row.querySelectorAll('button').some((button) => button.textContent === 'Edit'),
    false,
  );
  assert.equal(editor.parentElement, row);
  assert.deepEqual(flow.config, before, 'viewing editable fields must not stage defaults or credentials');
  let enabled = row.querySelector('.account-enabled').querySelector('input');
  enabled.checked = false;
  await enabled.emit('change');
  row = flow.get('accounts-list').children[0].querySelector('.account-row');
  assert.equal(editor.parentElement, row, 'the Enabled update retains the credential form');
  let token = editor.querySelectorAll('input').find((input) => input.value === 'fabricated-refresh');
  token.value = 'fabricated-replacement-refresh';
  await token.emit('input');
  await collapseAccount(flow.get);
  await setImmediate();
  assert.equal(flow.config.accounts[0].exclude, true);
  assert.equal(flow.config.accounts[0].refreshToken, 'fabricated-replacement-refresh');
  assert.equal(flow.config.accounts[0].type, 'googlehome');
  assert.equal(editor.hidden, true);
  tile = accountTile(flow.get, 0);
  assert.equal(tile['aria-expanded'], 'false');
  assert.deepEqual(tile.focusOptions, { preventScroll: true });
  let applied = structuredClone(flow.config);
  await tile.emit();
  assert.equal(
    editor.querySelectorAll('input').some((input) => input.value === 'fabricated-replacement-refresh'),
    true,
  );
  editor.querySelector('input').value = 'Unapplied rename';
  await editor.querySelector('input').emit('input');
  await flow.get('accounts-list').children[0].querySelector('.close-account-settings').emit();
  assert.equal(editor.hidden, true);
  applied.accounts[0].name = 'Unapplied rename';
  await setImmediate();
  assert.deepEqual(flow.config, applied, 'closing retains every staged account field');
});

test('explicit checks on disabled accounts show progress and results without enabling or saving the account', async () => {
  for (let [result, message] of [
    ['success', 'Connection successful'],
    ['failed', 'Connection failed. Check the sign-in fields.'],
    ['timeout', 'Connection timed out'],
  ]) {
    let pending = undefined;
    let flow = await deviceSettings(
      async () => ({ status: 'success', devices: [] }),
      [],
      async () => pending?.promise ?? { status: 'success' },
    );
    let tile = accountTile(flow.get, 1);
    let before = structuredClone(flow.config);
    await tile.emit();
    let editor = flow.get('manual-account-editor');
    let icon = tile.querySelector('.device-art');
    pending = Promise.withResolvers();
    let checking = editor.querySelector('.account-check').emit();
    assert.equal(editor.querySelector('.account-check').textContent, 'Checking…');
    assert.equal(icon['data-badge'], 'pending');
    assert.equal(tile['aria-busy'], 'true');
    assert.equal(editor.querySelector('.account-status').textContent, 'Checking…');
    pending.resolve({ status: result });
    await checking;
    assert.equal(flow.requests.at(-1).route, '/accounts/test', 'disabled checks do not load inventory');
    assert.equal(icon['data-badge'], result);
    assert.equal(tile['aria-busy'], 'false');
    assert.equal(editor.querySelector('.account-status').textContent, message);
    assert.equal(
      editor.querySelector('.account-check').textContent,
      { success: 'Connected', failed: 'Sign-in failed', timeout: 'Timed out' }[result],
    );
    assert.equal(flow.get('accounts-list').children[1].querySelector('.account-enabled').querySelector('input').checked, false);
    assert.deepEqual(flow.config, before, 'authentication checks never enable the account or persist credentials');
    await tile.emit();
    assert.equal(editor.hidden, true);
    assert.equal(icon['data-badge'], result, 'the saved-credential result remains visible after closing');
  }
});

test('account tiles open token fields when DOM queries return browser NodeLists rather than arrays', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  let list = flow.get('accounts-list');
  let query = list.querySelectorAll.bind(list);
  // Browser NodeLists are indexed and iterable, but have no Array.find().
  list.querySelectorAll = (selector) => {
    let items = query(selector);
    return {
      ...items,
      length: items.length,
      item: (index) => items[index] ?? null,
      [Symbol.iterator]: () => items.values(),
    };
  };
  assert.equal(list.querySelectorAll('.account-row').find, undefined);
  let before = structuredClone(flow.config);
  for (let [index, token] of [
    [0, 'fabricated-refresh'],
    [1, 'fabricated-nest'],
  ]) {
    let tile = accountTile(flow.get, index);
    await tile.emit();
    let editor = flow.get('manual-account-editor');
    assert.equal(editor.hidden, false, 'the tile must open the editable form, not stop at its summary');
    assert.equal(
      editor.querySelectorAll('input').some((input) => input.value === token),
      true,
    );
    assert.equal(editor.parentElement.id, 'account-' + index);
    await editor.querySelector('.account-check').emit();
    assert.equal(editor.hidden, false, 'status redraws retain the editable token fields');
    assert.equal(
      editor.querySelectorAll('input').some((input) => input.value === token),
      true,
    );
    await tile.emit();
    assert.equal(editor.hidden, true);
  }
  assert.deepEqual(flow.config, before);
});

test('startup automatically populates home and device tiles from verified enabled accounts without saving overrides', async () => {
  let flow = await deviceSettings(
    async () => ({
      status: 'success',
      homes: [{ name: 'Refreshed home' }],
      devices: [],
    }),
    [{ serialNumber: 'MANUAL', custom: 'preserved' }],
    undefined,
    {
      discover: async () => ({
        status: 'success',
        homes: [{ name: 'Lawson' }],
        devices: [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Camera', homeName: 'Lawson' }],
      }),
    },
  );
  assert.deepEqual(
    flow.requests.map((request) => request.route),
    ['/accounts/discover'],
  );
  let payload = flow.requests[0].payload;
  assert.equal(payload.discover, undefined);
  assert.deepEqual(payload.deviceOverrides, [{ serialNumber: 'MANUAL', custom: 'preserved' }]);
  assert.equal(payload.name, 'Home');
  assert.equal(payload.refreshToken, 'fabricated-refresh');
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Lawson');
  assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Entry');
  assert.equal(flow.config.homes, undefined);
  assert.deepEqual(flow.config.devices, [{ serialNumber: 'MANUAL', custom: 'preserved' }]);
  assert.equal(flow.get('native-save').disabled, true);
  await flow.get('discover-devices').emit();
  assert.equal(flow.requests.filter((request) => request.route === '/accounts/discover').length, 2);
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Refreshed home');
});

test('startup skips disabled or unverified accounts and leaves manual discovery available', async () => {
  for (let accounts of [[], [{ name: 'Disabled', type: 'nest', access_token: 'fabricated', exclude: true }]]) {
    let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, { accounts });
    assert.equal(flow.requests.length, 0);
    assert.notEqual(flow.get('discover-devices').disabled, true);
    assert.equal(flow.get('add-home').hidden, false);
  }
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [] }),
    [],
    async () => ({ status: 'failed' }),
  );
  assert.deepEqual(
    flow.requests.map((request) => request.route),
    ['/accounts/discover'],
  );
  assert.notEqual(flow.get('discover-devices').disabled, true);
  await flow.get('discover-devices').emit();
  assert.equal(flow.requests.at(-1).route, '/accounts/discover', 'manual refresh can retry an unverified account');
});

test('renaming an account during refresh keeps its pending result and the edited name', async () => {
  let pending = Promise.withResolvers();
  let flow = await deviceSettings(() => pending.promise, []);
  await accountTile(flow.get, 0).emit();
  let refresh = flow.get('discover-devices').emit();
  let name = flow.get('manual-account-editor').querySelector('input');
  name.value = 'Updated display name';
  await name.emit('input');
  pending.resolve({
    status: 'success',
    homes: [{ name: 'Main' }],
    devices: [{ serialNumber: 'CAM', name: 'Entry', type: 'Camera' }],
  });
  await refresh;
  await setImmediate();
  assert.equal(flow.requests.length, 2, 'one startup check and one manual refresh');
  assert.equal(flow.get('device-discovery-status').textContent, '');
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Main');
  assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Entry');
  assert.equal(flow.config.accounts[0].name, 'Updated display name');
  assert.equal(accountTile(flow.get, 0).querySelector('.device-art')['data-badge'], 'success');
});

test('automatic discovery rejects replies for superseded credentials and permits a refresh', async () => {
  let pending = Promise.withResolvers();
  let flow = await deviceSettings(
    async (payload) => {
      assert.equal(payload.accounts[0].refreshToken, 'fabricated-replacement');
      return { status: 'success', homes: [{ name: 'Current home' }], devices: [] };
    },
    [],
    undefined,
    { discover: () => pending.promise, waitForChecks: false },
  );
  await setImmediate();
  assert.equal(flow.get('discover-devices')['aria-busy'], 'true');
  assert.equal(flow.get('home-discovery-progress').hidden, false);
  await accountTile(flow.get, 0).emit();
  let editor = flow.get('manual-account-editor');
  let token = editor.querySelectorAll('input').find((input) => input.value === 'fabricated-refresh');
  token.value = 'fabricated-replacement';
  await token.emit('input');
  await collapseAccount(flow.get);
  pending.resolve({ status: 'success', homes: [{ name: 'Stale home' }], devices: [] });
  await flow.ready;
  assert.equal(flow.get('home-gallery').children.length, 0);
  assert.equal(flow.get('device-discovery-status').textContent, 'Accounts changed. Refresh homes and devices.');
  assert.equal(flow.get('home-discovery-progress').hidden, true);
  assert.equal(flow.get('discover-devices')['aria-busy'], 'false');
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Current home');
});

test('closing settings during startup prevents later checks and automatic discovery', async () => {
  let pending = Promise.withResolvers();
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [] }),
    [],
    () => pending.promise,
    {
      waitForChecks: false,
      accounts: [
        { name: 'First', type: 'nest', access_token: 'fabricated-first' },
        { name: 'Second', type: 'nest', access_token: 'fabricated-second' },
        { name: 'Third', type: 'nest', access_token: 'fabricated-third' },
        { name: 'Queued', type: 'nest', access_token: 'fabricated-queued' },
      ],
    },
  );
  await setImmediate();
  assert.equal(flow.requests.length, 3);
  await flow.get('native-close').emit();
  pending.resolve({ status: 'success' });
  await flow.ready;
  assert.equal(flow.requests.length, 3, 'closing retires startup work before another account or discovery request');
});

test('manual discovery during startup cannot start a duplicate session', async () => {
  let pending = Promise.withResolvers();
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [] }),
    [],
    () => pending.promise,
    {
      waitForChecks: false,
      discover: async () => ({ status: 'success', homes: [{ name: 'Manual home' }], devices: [] }),
    },
  );
  await setImmediate();
  await flow.get('discover-devices').emit();
  pending.resolve({ status: 'success' });
  await flow.ready;
  assert.deepEqual(flow.requests.map((request) => request.route), ['/accounts/discover']);
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Manual home');
});

test('adding a Protobuf account settles without a warning and preserves optional Weather on incomplete refresh', async () => {
  let camera = { serialNumber: 'CAM', name: 'Camera', type: 'Camera', homeName: 'House' };
  let weather = { serialNumber: 'WEATHER', name: 'Weather', type: 'Weather', homeName: 'House' };
  let result = {
    status: 'success',
    discoveryStatus: 'partial',
    streamed: true,
    homes: [{ name: 'House' }],
    devices: [camera, weather],
  };
  let flow = await deviceSettings(undefined, [], (route) => (route === '/accounts/discover' ? result : { status: 'success' }), {
    accounts: [],
  });
  await flow.get('open-connection').emit();
  flow.get('google-home-refresh').value = 'fabricated-protobuf';
  await flow.get('google-home-refresh').emit('input');
  await flow.get('connect').emit();
  await flow.get('use-account').emit();
  await setImmediate();
  assert.equal(flow.requests.at(-1).payload.useHomeGraph, false);
  let warning = flow.get('device-discovery-status');
  let gallery = flow.get('device-gallery');
  assert.equal(warning.textContent, '');
  assert.deepEqual(gallery.querySelectorAll('.device-tile-name').map((item) => item.textContent), ['Camera', 'Weather']);
  assert.equal(gallery.querySelectorAll('.device-tile')[1]['data-excluded'], 'true');
  assert.equal(flow.config.homes, undefined);

  for (let [homes, devices] of [
    [result.homes, [camera]],
    [[], result.devices],
    [[], []],
  ]) {
    let previous = { ...result };
    result.homes = homes;
    result.devices = devices;
    await flow.get('discover-devices').emit();
    assert.match(warning.textContent, /may be missing/);
    assert.equal(gallery.querySelectorAll('.device-tile').length, 2);
    assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'House');
    result = previous;
    await flow.get('discover-devices').emit();
    assert.equal(warning.textContent, '');
  }
  result.streamed = false;
  await flow.get('discover-devices').emit();
  assert.match(warning.textContent, /may be missing/);
});

for (let reverse of [false, true]) {
  test('HomeGraph covers a matching protobuf stream without hiding incomplete discovery, reverse=' + reverse, async () => {
    let accounts = [
      { name: 'Protobuf', type: 'google', issueToken: credentials.issueToken, cookie: credentials.cookie },
      { name: 'HomeGraph', type: 'googlehome', refreshToken: 'fabricated-other', useHomeGraph: true },
    ];
    let stream = {
      status: 'partial',
      streamed: true,
      priority: 0,
      homes: [{ name: ' lawson ' }],
      devices: [{ serialNumber: 'cam', name: 'Stream', type: 'Camera', homeName: 'Lawson' }],
    };
    let graph = {
      status: 'success',
      priority: 1,
      homes: [{ name: 'Lawson' }],
      devices: [{ serialNumber: 'CAM', name: 'Snapshot', type: 'Camera', homeName: 'LAWSON' }],
    };
    let read = async ({ accounts }) => (accounts[0].useHomeGraph === true ? graph : stream);
    let flow = await deviceSettings(read, [], undefined, {
      accounts: reverse === true ? accounts.reverse() : accounts,
      discover: read,
      homes: [{ name: 'Lawson', exclude: true }, { name: 'Old house', exclude: false }],
    });
    let warning = flow.get('device-discovery-status');
    assert.equal(warning.textContent, '');
    assert.equal(flow.get('device-gallery').querySelectorAll('.device-tile').length, 1);
    assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Snapshot');
    let tile = flow.get('home-gallery').querySelector('.device-tile');
    assert.equal(tile['data-excluded'], 'true');
    assert.equal(flow.get('homes-list').querySelector('h3').textContent, 'Unmatched home: Old house');
    await tile.emit();
    let toggle = flow.get('homes-list').querySelector('.selected-home').querySelector('input');
    for (let enabled of [true, false, true]) {
      toggle.checked = enabled;
      await toggle.emit('change');
      assert.equal(tile['data-excluded'], String(!enabled));
      assert.equal(flow.config.homes[0].exclude, !enabled);
      assert.equal(flow.config.homes[1].exclude, false);
    }
    await flow.get('discover-devices').emit();
    assert.equal(warning.textContent, '');
    graph.devices[0].homeName = 'Different';
    await flow.get('discover-devices').emit();
    assert.match(warning.textContent, /may be missing/);
    graph.devices[0].homeName = 'Lawson';
    stream.streamed = false;
    await flow.get('discover-devices').emit();
    assert.match(warning.textContent, /may be missing/);
    stream.streamed = true;
    stream.devices.push({ serialNumber: 'OTHER', name: 'Extra', type: 'Camera', homeName: 'Lawson' });
    await flow.get('discover-devices').emit();
    assert.match(warning.textContent, /may be missing/);
  });
}

test('automatic discovery scopes accounts to verified credentials and marks skipped accounts as incomplete', async () => {
  let accounts = [
    { name: 'Good', type: 'googlehome', refreshToken: 'fabricated-good' },
    { name: 'Bad', type: 'nest', access_token: 'fabricated-bad' },
    { name: 'Disabled', type: 'nest', access_token: 'fabricated-disabled', exclude: true },
  ];
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [] }),
    [],
    async (route, payload) => ({
      status: payload.refreshToken === 'fabricated-good' ? 'success' : 'failed',
    }),
    {
      accounts,
      discover: async () => ({ status: 'success', homes: [{ name: 'Verified home' }], devices: [] }),
    },
  );
  assert.deepEqual(
    flow.requests.map((request) => request.route),
    ['/accounts/discover', '/accounts/discover'],
  );
  assert.equal(flow.requests[0].payload.refreshToken, accounts[0].refreshToken);
  assert.equal(
    flow.requests.every((entry) => entry.payload.discover === undefined),
    true,
  );
  assert.deepEqual(flow.config.accounts, accounts);
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Verified home');
  assert.equal(flow.get('device-discovery-status').textContent, 'Some homes or devices may be missing.');
});

test('closing settings during automatic discovery ignores late inventory without changing the draft', async () => {
  let pending = Promise.withResolvers();
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    discover: () => pending.promise,
    waitForChecks: false,
  });
  await setImmediate();
  let before = structuredClone(flow.config);
  assert.equal(flow.get('device-discovery-progress').hidden, false);
  await flow.get('native-close').emit();
  pending.resolve({
    status: 'success',
    homes: [{ name: 'Late home' }],
    devices: [{ serialNumber: 'LATE', name: 'Late camera', type: 'Camera' }],
  });
  await setImmediate();
  assert.equal(flow.get('home-gallery').children.length, 0);
  assert.equal(flow.get('device-gallery').children.length, 0);
  assert.equal(flow.get('device-discovery-progress').hidden, true);
  assert.deepEqual(flow.config, before);
});

test('selected account, home and device tiles hide removal until their settings close', async () => {
  let flow = await deviceSettings(
    async () => ({
      status: 'success',
      homes: [{ name: 'Lawson' }],
      devices: [{ serialNumber: 'KNOWN', name: 'Camera', type: 'Camera' }],
    }),
    [
      { serialNumber: 'KNOWN', exclude: true },
      { serialNumber: 'UNKNOWN', name: 'Manual override' },
    ],
  );
  await flow.get('discover-devices').emit();
  let home = flow.get('home-gallery').querySelector('.device-tile');
  await home.emit();
  let homeEditor = flow.get('homes-list').querySelector('.selected-home');
  let weather = homeEditor.querySelectorAll('input')[1];
  weather.checked = true;
  await weather.emit('change');
  await homeEditor.querySelector('.close-home-settings').emit();
  let before = structuredClone(flow.config);
  for (let [galleryId, removeClass, listId, closeClass] of [
    ['account-gallery', '.remove-account-tile', 'accounts-list', '.close-account-settings'],
    ['home-gallery', '.remove-home-tile-override', 'homes-list', '.close-home-settings'],
    ['device-gallery', '.remove-tile-override', 'devices-list', '.close-device-settings'],
    ['unmatched-gallery', '.remove-tile-override', 'devices-list', '.close-device-settings'],
  ]) {
    let tile = flow.get(galleryId).querySelector('.device-tile');
    let remove = tile.parentElement.querySelector(removeClass);
    assert.equal(remove.classList.contains('remove-action'), true);
    assert.equal(remove.textContent, '');
    assert.match(remove['aria-label'], /^Remove /);
    assert.equal(remove.title, remove['aria-label']);
    assert.equal(remove.hidden, false);
    await tile.emit();
    assert.equal(remove.hidden, true, galleryId + ': only the panel close action remains visible');
    await tile.emit();
    assert.equal(remove.hidden, false, 'toggling closed restores removal');
    await tile.emit();
    assert.equal(remove.hidden, true);
    let close = flow.get(listId).querySelector(closeClass);
    assert.equal(close.textContent, '×');
    assert.equal(close.classList.contains('remove-action'), false);
    await close.emit();
    assert.equal(remove.hidden, false, 'panel close restores removal');
    assert.deepEqual(flow.config, before, 'changing visibility never removes an override or edits configuration');
  }
});

test('startup publishes each account inventory before green and preserves source preference across accounts', async () => {
  let pending = Promise.withResolvers();
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    waitForChecks: false,
    accounts: [
      { name: 'First', type: 'googlehome', refreshToken: 'fabricated-first' },
      { name: 'Second', type: 'nest', access_token: 'fabricated-second' },
    ],
    discover: async (payload) =>
      payload.accounts[0].name === 'First'
        ? {
            status: 'success',
            priority: 1,
            homes: [{ name: 'Lawson' }],
            devices: [{ serialNumber: 'SAME', name: 'Preferred', type: 'Camera' }],
          }
        : await pending.promise,
  });
  await setImmediate();
  assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Preferred');
  assert.equal(accountTile(flow.get, 0).querySelector('.device-art')['data-badge'], 'success');
  assert.equal(accountTile(flow.get, 1).querySelector('.device-art')['data-badge'], 'pending');
  pending.resolve({ status: 'success', priority: 0, devices: [{ serialNumber: 'SAME', name: 'Lower priority', type: 'Camera' }] });
  await flow.ready;
  assert.equal(flow.requests.length, 2);
  assert.equal(flow.get('device-gallery').querySelectorAll('.device-tile').length, 1);
  assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Preferred');
  assert.equal(accountTile(flow.get, 1).querySelector('.device-art')['data-badge'], 'success');
});

test('valid startup authentication remains green when inventory fails or contains no devices', async () => {
  for (let status of ['failed', 'partial', 'success']) {
    let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      discover: async () => ({ status, devices: [], homes: [] }),
    });
    assert.equal(accountTile(flow.get, 0).querySelector('.device-art')['data-badge'], 'success');
    assert.equal(flow.get('discover-devices')['data-badge'], { failed: 'error', partial: 'warning', success: '' }[status]);
    assert.equal(flow.requests.length, 1);
    assert.equal(
      flow.get('device-discovery-status').textContent,
      status === 'success'
        ? 'No homes or devices found.'
        : status === 'partial'
          ? 'Some homes or devices may be missing.'
          : 'Unable to refresh homes and devices. Check account connections or add a home or device manually.',
    );
  }
});

test('streamed homes and devices render before completion without retaining withdrawn or late previews', async () => {
  let events = new Map();
  let inventory = Promise.withResolvers();
  let flow = await deviceSettings(undefined, [{ serialNumber: 'FINAL' }], undefined, {
    events,
    waitForChecks: false,
    discover: () => inventory.promise,
  });
  await setImmediate();
  let checkId = flow.requests[0].payload.checkId;
  let homes = [{ name: 'Lawson' }];
  let camera = { name: 'Front', type: 'Camera', serialNumber: 'PREVIEW', homeName: 'Lawson' };
  let preview = (devices, id = checkId) =>
    events.get('account-progress')({ data: { stage: 'inventory', checkId: id, homes, devices, priority: 0 } });
  let gallery = flow.get('device-gallery');
  let accountRow = flow.get('accounts-list').querySelector('.account-row');
  assert.ok(accountRow);
  preview([camera], 'retired');
  assert.equal(flow.get('home-gallery').querySelector('.device-tile'), null);
  preview([]);
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Lawson');
  assert.equal(gallery.querySelector('.device-tile'), null);
  assert.equal(flow.get('unmatched-overrides').hidden, true);
  preview([camera]);
  assert.equal(flow.get('accounts-list').querySelector('.account-row') === accountRow, true, 'previews keep existing account controls');
  assert.equal(gallery.querySelector('.device-tile-name').textContent, 'Front');
  assert.equal(gallery.querySelector('.device-home-name').textContent, 'Lawson');
  assert.equal(flow.get('device-discovery-progress').hidden, false);
  assert.equal(flow.get('device-discovery-status').textContent, '');
  inventory.resolve({ status: 'partial', homes, devices: [{ name: 'Unassigned', type: 'Camera', serialNumber: 'FINAL' }] });
  await flow.ready;
  preview([camera]);
  assert.equal(gallery.querySelectorAll('.device-tile').length, 1);
  assert.equal(gallery.querySelector('.device-tile-name').textContent, 'Unassigned');
  assert.equal(gallery.querySelector('.device-home-name').textContent, 'Other devices');
  assert.equal(flow.get('device-discovery-progress').hidden, true);
  assert.match(flow.get('device-discovery-status').textContent, /may be missing/);
});

test('each inventory preview lays out editors and validates the form once', async (context) => {
  let events = new Map();
  let result = Promise.withResolvers();
  let layout = context.mock.fn();
  let flow = await deviceSettings(undefined, [], undefined, {
    events,
    fixScrollHeight: layout,
    waitForChecks: false,
    discover: () => result.promise,
  });
  await setImmediate();
  let { checkId } = flow.requests[0].payload;
  let homes = [{ name: 'House' }];
  let devices = [{ serialNumber: 'FRONT', name: 'Front', homeName: 'House', type: 'Camera' }];
  let queries = context.mock.method(flow.get('settings-form'), 'querySelectorAll');
  for (let batch of [[], devices]) {
    layout.mock.resetCalls();
    queries.mock.resetCalls();
    events.get('account-progress')({ data: { stage: 'inventory', checkId, homes, devices: batch } });
    assert.equal(layout.mock.callCount(), 1);
    assert.equal(queries.mock.calls.filter((call) => call.arguments[0] === 'input,select').length, 1);
    await flow.get('home-gallery').querySelector('.device-tile').emit();
  }
  layout.mock.resetCalls();
  queries.mock.resetCalls();
  result.resolve({ status: 'success', homes, devices });
  await flow.ready;
  assert.equal(layout.mock.callCount(), 1);
  assert.equal(queries.mock.calls.filter((call) => call.arguments[0] === 'input,select').length, 1);
});

test('progress reuses ordered tiles, open forms and home sections until identities change or disappear', async () => {
  let events = new Map();
  let result = Promise.withResolvers();
  let flow = await deviceSettings(undefined, [], undefined, {
    events,
    waitForChecks: false,
    discover: () => result.promise,
  });
  await setImmediate();
  let { checkId } = flow.requests[0].payload;
  let homes = [{ name: 'House' }, { name: 'Office' }];
  let front = { serialNumber: 'FRONT', name: 'Front', homeName: 'House', type: 'Camera' };
  let back = { ...front, name: 'Back', serialNumber: 'BACK' };
  let other = { ...front, name: 'Side', serialNumber: 'SIDE', homeName: 'Office' };
  let preview = (devices) => events.get('account-progress')({ data: { stage: 'inventory', checkId, homes, devices } });
  let gallery = flow.get('device-gallery');
  let tiles = () => gallery.querySelectorAll('.device-tile');
  let list = flow.get('devices-list');
  preview([front, other]);
  let [first, second] = tiles();
  let section = gallery.querySelectorAll('.device-home')[1];
  section.open = false;
  let home = flow.get('home-gallery').querySelector('.device-tile');
  await first.emit();
  let editor = list.querySelector('.selected-device');
  assert.ok(editor);
  preview([front, back, other]);
  assert.equal(tiles()[0].querySelector('.device-tile-name').textContent, 'Back');
  assert.ok(tiles()[1] === first && tiles()[2] === second);
  assert.ok(flow.get('home-gallery').querySelector('.device-tile') === home);
  assert.ok(list.querySelector('.selected-device') === editor);
  assert.ok(list.previousElementSibling === first.parentElement);
  assert.ok(gallery.querySelectorAll('.device-home')[1] === section);
  assert.equal(section.open, false);
  let moved = { ...front, homeName: 'Office' };
  preview([moved, other]);
  assert.equal(tiles().length, 2);
  assert.ok(tiles()[0] === first && tiles()[1] === second);
  assert.ok(gallery.querySelector('.device-home') === section);
  assert.ok(list.parentElement === first.parentElement.parentElement);
  let changed = { ...moved, name: 'Main', type: 'Doorbell' };
  preview([changed, other]);
  let updated = tiles()[0];
  assert.equal(updated.querySelector('img').src, 'icons/doorbell.png');
  assert.equal(list.querySelector('h4').textContent, 'Main');
  result.resolve({ status: 'partial', homes, devices: [changed, other] });
  await flow.ready;
  assert.ok(tiles()[0] === updated && tiles()[1] === second);
  assert.equal(section.open, false);
  assert.deepEqual(flow.config.devices, []);
});

test('parallel discovery preserves the higher priority snapshot when a stream finishes later', async () => {
  let events = new Map();
  let pending = [Promise.withResolvers(), Promise.withResolvers()];
  let flow = await deviceSettings(undefined, [], undefined, {
    events,
    waitForChecks: false,
    accounts: [
      { name: 'First', type: 'nest', access_token: 'fabricated-first' },
      { name: 'Second', type: 'googlehome', useHomeGraph: true, refreshToken: 'fabricated-second' },
    ],
    discover: ({ accounts }) => pending[accounts[0].name === 'First' ? 0 : 1].promise,
  });
  await setImmediate();
  let inventory = (priority, name) => ({
    priority,
    homes: [{ name: 'Lawson' }],
    devices: [{ name, type: 'Camera', serialNumber: 'SHARED', homeName: 'Lawson' }],
  });
  let gallery = flow.get('device-gallery');
  events.get('account-progress')({ data: { stage: 'inventory', checkId: flow.requests[0].payload.checkId, ...inventory(0, 'Stream') } });
  pending[1].resolve({ status: 'success', ...inventory(1, 'Snapshot') });
  await setImmediate();
  assert.equal(gallery.querySelector('.device-tile-name').textContent, 'Snapshot');
  pending[0].resolve({ status: 'partial', streamed: true, ...inventory(0, 'Updated') });
  await flow.ready;
  assert.equal(gallery.querySelectorAll('.device-tile').length, 1);
  assert.equal(gallery.querySelector('.device-tile-name').textContent, 'Snapshot');
  assert.equal(flow.get('device-discovery-status').textContent, '');
});

test('disabling an account retires its preview, progress events and eventual reply', async () => {
  let events = new Map();
  let inventory = Promise.withResolvers();
  let flow = await deviceSettings(undefined, [], undefined, {
    events,
    waitForChecks: false,
    discover: () => inventory.promise,
  });
  await setImmediate();
  let checkId = flow.requests[0].payload.checkId;
  let homes = [{ name: 'Lawson' }];
  let devices = [{ serialNumber: 'CAMERA', name: 'Front', type: 'Camera', homeName: 'Lawson' }];
  let push = (stage) => events.get('account-progress')({ data: { checkId, stage, homes, devices } });
  push('authorised');
  push('inventory');
  assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Front');
  let enabled = flow.get('accounts-list').querySelectorAll('input').find((input) => input.id === 'enabled-account-0');
  enabled.checked = false;
  await enabled.emit('change');
  push('inventory');
  assert.equal(flow.get('device-gallery').querySelector('.device-tile'), null);
  assert.equal(flow.get('home-gallery').querySelector('.device-tile'), null);
  inventory.resolve({ status: 'success', homes, devices });
  await flow.ready;
  assert.equal(flow.get('device-gallery').querySelector('.device-tile'), null);
  assert.equal(accountTile(flow.get, 0).querySelector('.device-art')['data-badge'], '');
});

test('failed refresh discards previews and preserves the last settled account inventory', async () => {
  let events = new Map();
  let inventory = Promise.withResolvers();
  let camera = { name: 'Original', type: 'Camera', serialNumber: 'CAMERA', homeName: 'Lawson' };
  let homes = [{ name: 'Lawson' }];
  let flow = await deviceSettings(() => inventory.promise, [], undefined, {
    events,
    discover: async () => ({ status: 'success', homes, devices: [camera] }),
  });
  let pending = flow.get('discover-devices').emit();
  await setImmediate();
  let checkId = flow.requests.at(-1).payload.checkId;
  events.get('account-progress')({ data: { stage: 'inventory', checkId, homes, devices: [{ ...camera, name: 'Preview' }] } });
  assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Preview');
  inventory.resolve({ status: 'failed', devices: [] });
  await pending;
  assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Original');
});

test('login updates only its own badge before inventory settles and late events cannot verify a failed check', async () => {
  let events = new Map();
  let inventory = Promise.withResolvers();
  let flow = await deviceSettings(undefined, [], undefined, {
    events,
    waitForChecks: false,
    accounts: [
      { name: 'First', type: 'nest', access_token: 'fabricated-first' },
      { name: 'Second', type: 'googlehome', useHomeGraph: true, refreshToken: 'fabricated-second' },
    ],
    discover: () => inventory.promise,
  });
  await setImmediate();
  let badge = (index) => accountTile(flow.get, index).querySelector('.device-art')['data-badge'];
  let ids = flow.requests.map(({ payload }) => payload.checkId);
  assert.equal(new Set(ids).size, 2);
  let authorised = (checkId) => events.get('account-progress')({ data: { stage: 'authorised', checkId } });
  authorised('obsolete');
  assert.equal(badge(0), 'pending');
  assert.equal(badge(1), 'pending');
  let row = flow.get('accounts-list').querySelectorAll('.account-row')[1];
  authorised(ids[1]);
  assert.equal(flow.get('accounts-list').querySelectorAll('.account-row')[1] === row, true);
  assert.equal(row.querySelector('.account-header-status').title, 'Connection checked successfully');
  assert.equal(row.querySelector('.account-connection').querySelector('button')['data-connection-state'], 'success');
  assert.equal(badge(0), 'pending');
  assert.equal(badge(1), 'success');
  assert.equal(flow.get('discover-devices').disabled, true);
  assert.equal(flow.get('device-discovery-progress').hidden, false);
  inventory.resolve({ verification: 'failed', status: 'failed', devices: [] });
  await flow.ready;
  authorised(ids[0]);
  assert.equal(badge(0), 'failed');
  assert.equal(badge(1), 'failed');
  assert.equal(flow.get('discover-devices').disabled, false);
});

for (let automatic of [true, false]) {
  test((automatic === true ? 'startup' : 'refresh') + ' limits discovery to three accounts and publishes fast results', async () => {
    let slow = Promise.withResolvers();
    let others = Promise.withResolvers();
    let read = async ({ accounts }) => {
      let index = Number(accounts[0].name.slice(-1));
      if (index === 0) {
        return await slow.promise;
      }
      if (index === 1) {
        return { status: 'success', devices: [{ serialNumber: 'SHARED', name: 'Later account', type: 'Camera' }] };
      }
      return await others.promise;
    };
    let flow = await deviceSettings(read, [], undefined, {
      waitForChecks: automatic === false,
      accounts: Array.from({ length: 5 }, (_, index) => ({
        name: 'Account ' + index,
        type: 'nest',
        access_token: 'fabricated-' + index,
      })),
      discover: automatic === true ? read : async () => ({ status: 'success', devices: [] }),
    });
    let initial = flow.requests.length;
    let refreshing = automatic === true ? flow.ready : flow.get('discover-devices').emit();
    await setImmediate();
    let baseline = automatic === true ? 0 : initial;
    assert.equal(flow.requests.length - baseline, 4, 'one fast account frees one of the three initial worker slots');
    assert.equal(flow.get('device-discovery-status').textContent, '', 'pending accounts must not trigger a partial discovery warning');
    assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Later account');
    assert.equal(accountTile(flow.get, 0).querySelector('.device-art')['data-badge'], 'pending');
    assert.equal(accountTile(flow.get, 1).querySelector('.device-art')['data-badge'], 'success');
    assert.equal(flow.get('open-connection').disabled, true, 'remaining checks keep manual connection actions blocked');
    slow.resolve({ status: 'success', devices: [{ serialNumber: 'SHARED', name: 'First account wins', type: 'Camera' }] });
    await setImmediate();
    assert.equal(flow.requests.length - baseline, 5);
    assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'First account wins');
    others.resolve({ status: 'success', devices: [] });
    await refreshing;
    assert.equal(flow.get('device-discovery-status').textContent, '');
    assert.equal(flow.get('open-connection').disabled, false);
    assert.equal(flow.get('device-gallery').querySelectorAll('.device-tile').length, 1);
    assert.equal(
      flow.requests.every((request) => request.route === '/accounts/discover'),
      true,
    );
  });
}

test('switching tabs closes home, device and unmatched editors while retaining staged settings', async () => {
  let flow = await deviceSettings(
    async () => ({
      status: 'success',
      homes: [{ name: 'Lawson' }],
      devices: [{ serialNumber: 'KNOWN', name: 'Kitchen', type: 'Thermostat', homeName: 'Lawson' }],
    }),
    [{ serialNumber: 'MANUAL', name: 'Unmatched device', eveHistory: true }],
  );
  await flow.get('discover-devices').emit();
  for (let [tab, galleryId, listId, hostId] of [
    ['homes', 'home-gallery', 'homes-list', 'home-list-host'],
    ['devices', 'device-gallery', 'devices-list', 'device-list-host'],
    ['devices', 'unmatched-gallery', 'devices-list', 'device-list-host'],
  ]) {
    await flow.get('tab-' + tab).emit();
    let tile = flow.get(galleryId).querySelector('.device-tile');
    await tile.emit();
    let row = flow.get(listId).children.find((entry) => entry.hidden !== true);
    let toggle = row.querySelector('input');
    toggle.checked = true;
    await toggle.emit('change');
    await setImmediate();
    let staged = structuredClone(flow.config);
    assert.equal(tile['aria-expanded'], 'true');
    await flow.get('tab-' + tab).emit();
    assert.equal(tile['aria-expanded'], 'true', 'reselecting the current tab keeps its card open');
    await flow.get('tab-' + tab).emit('keydown', { key: 'End', preventDefault() {} });
    assert.equal(flow.get('options-settings').hidden, false);
    assert.equal(tile['aria-expanded'], 'false');
    assert.equal(flow.get(listId).parentElement, flow.get(hostId));
    assert.equal(
      flow.get(listId).children.every((entry) => entry.hidden === true),
      true,
    );
    await flow.get('tab-' + tab).emit();
    assert.equal(tile['aria-expanded'], 'false', 'returning does not reopen the editor');
    assert.deepEqual(flow.config, staged, 'tab changes retain staged settings');
    await tile.emit();
    assert.equal(tile['aria-expanded'], 'true', 'the tile can still reopen its settings');
    await flow.get('tab-accounts').emit();
    assert.equal(tile['aria-expanded'], 'false', 'mouse navigation also closes the editor');
  }
});

for (let status of ['success', 'failed', 'timeout']) {
  test('enabling and checking another account preserves discovered home and device tiles: ' + status, async () => {
    let pending = Promise.withResolvers();
    let checking = false;
    let flow = await deviceSettings(
      async () => ({
        status: 'success',
        homes: [{ name: 'Lawson' }],
        devices: [{ serialNumber: 'KNOWN', name: 'Kitchen', type: 'Thermostat', homeName: 'Lawson' }],
      }),
      [],
      async () => (checking === true ? await pending.promise : { status: 'success' }),
    );
    await flow.get('discover-devices').emit();
    let home = flow.get('home-gallery').querySelector('.device-tile');
    let device = flow.get('device-gallery').querySelector('.device-tile');
    await accountTile(flow.get, 1).emit();
    let enabled = flow
      .get('accounts-list')
      .querySelectorAll('input')
      .find((input) => input.id === 'enabled-account-1');
    enabled.checked = true;
    await enabled.emit('change');
    await setImmediate();
    assert.equal(flow.config.accounts[1].exclude, false);
    assert.equal(flow.get('home-gallery').querySelector('.device-tile'), home);
    assert.equal(flow.get('device-gallery').querySelector('.device-tile'), device);
    let editor = flow.get('manual-account-editor');
    checking = true;
    let checked = editor.querySelector('.account-check').emit();
    await setImmediate();
    assert.equal(flow.get('home-gallery').querySelector('.device-tile'), home, 'tiles stay available while the check is pending');
    assert.equal(flow.get('device-gallery').querySelector('.device-tile'), device);
    pending.resolve({ status });
    await checked;
    assert.equal(flow.get('home-gallery').querySelector('.device-tile'), home, 'a connection result does not retire inventory');
    assert.equal(flow.get('device-gallery').querySelector('.device-tile'), device);
    assert.notEqual(flow.get('device-discovery-status').textContent, 'Accounts changed. Refresh homes and devices.');
    let saved = structuredClone(flow.config.accounts);
    await home.emit();
    assert.equal(flow.get('homes-list').querySelector('.selected-home').querySelector('h3').textContent, 'Lawson');
    assert.equal(flow.config.homes, undefined);
    await openDevice(flow, 'Kitchen');
    assert.equal(flow.get('devices-list').querySelector('.device-meta').textContent, 'Serial KNOWN');
    assert.deepEqual(flow.config.devices, []);
    assert.deepEqual(flow.config.accounts, saved);
  });
}

test('enabling an account with the same credentials also preserves discovered inventory', async () => {
  let flow = await deviceSettings(
    async () => ({
      status: 'success',
      homes: [{ name: 'Lawson' }],
      devices: [{ serialNumber: 'KNOWN', name: 'Kitchen', type: 'Thermostat' }],
    }),
    [],
    undefined,
    {
      accounts: [
        { name: 'First', type: 'nest', access_token: 'fabricated-shared' },
        { name: 'Second', type: 'nest', access_token: 'fabricated-shared', exclude: true },
      ],
    },
  );
  await flow.get('discover-devices').emit();
  let home = flow.get('home-gallery').querySelector('.device-tile');
  let device = flow.get('device-gallery').querySelector('.device-tile');
  await accountTile(flow.get, 1).emit();
  let enabled = flow
    .get('accounts-list')
    .querySelectorAll('input')
    .find((input) => input.id === 'enabled-account-1');
  enabled.checked = true;
  await enabled.emit('change');
  assert.equal(flow.get('home-gallery').querySelector('.device-tile'), home);
  assert.equal(flow.get('device-gallery').querySelector('.device-tile'), device);
});

for (let discoveryStatus of ['success', 'partial', 'failed', 'timeout']) {
  test('checking a newly enabled account merges its inventory without another discovery request: ' + discoveryStatus, async () => {
    let pending = Promise.withResolvers();
    let checking = false;
    let flow = await deviceSettings(
      async () => ({
        status: 'success',
        homes: [{ name: 'First home' }],
        devices: [{ serialNumber: 'OLD', name: 'Old camera', type: 'Camera', homeName: 'First home' }],
      }),
      [],
      async (route, payload) => {
        if (checking === false) {
          return { status: 'success' };
        }
        assert.equal(route, '/accounts/discover');
        assert.equal(payload.name, discoveryStatus === 'success' ? 'Staged rename' : 'Secondary');
        return await pending.promise;
      },
    );
    await flow.get('discover-devices').emit();
    let requests = flow.requests.length;
    await accountTile(flow.get, 1).emit();
    let enabled = flow
      .get('accounts-list')
      .querySelectorAll('input')
      .find((input) => input.id === 'enabled-account-1');
    enabled.checked = true;
    await enabled.emit('change');
    if (discoveryStatus === 'success') {
      let name = flow
        .get('manual-account-editor')
        .querySelectorAll('input')
        .find((input) => input.value === 'Secondary');
      name.value = 'Staged rename';
      await name.emit('input');
    }
    checking = true;
    let check = flow.get('manual-account-editor').querySelector('.account-check').emit();
    await setImmediate();
    assert.equal(flow.get('discover-devices').disabled, true);
    assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Old camera');
    let available = ['success', 'partial'].includes(discoveryStatus);
    pending.resolve({
      status: 'success',
      discoveryStatus,
      priority: 0,
      homes: available === true ? [{ name: 'Second home' }] : [],
      devices: available === true ? [{ serialNumber: 'NEW', name: 'New thermostat', type: 'Thermostat', homeName: 'Second home' }] : [],
    });
    await check;
    let names = () =>
      flow
        .get('device-gallery')
        .querySelectorAll('.device-tile-name')
        .map((name) => name.textContent);
    assert.deepEqual(names(), available === true ? ['Old camera', 'New thermostat'] : ['Old camera']);
    assert.equal(flow.get('home-gallery').querySelectorAll('.device-tile').length, available === true ? 2 : 1);
    assert.equal(accountTile(flow.get, 1).querySelector('.device-art')['data-badge'], 'success');
    assert.equal(flow.get('discover-devices').disabled, false);
    assert.equal(flow.requests.length, requests + 1, 'the check itself supplies inventory without an extra request');
    assert.deepEqual(flow.config.devices, [], 'inventory does not create overrides');
    assert.equal(flow.config.homes, undefined);
    await flow.get('manual-account-editor').querySelector('.account-check').emit();
    assert.equal(
      flow.get('device-gallery').querySelectorAll('.device-tile').length,
      available === true ? 2 : 1,
      'rechecking does not duplicate tiles',
    );
  });
}

for (let preferred of ['source-priority', 'config-order']) {
  test('account check inventory merging preserves ' + preferred, async () => {
    let checking = false;
    let firstDisabled = preferred === 'config-order';
    let accounts = [
      {
        name: 'First',
        type: 'googlehome',
        refreshToken: 'fabricated-first',
        useHomeGraph: preferred === 'source-priority',
        exclude: firstDisabled,
      },
      { name: 'Second', type: 'nest', access_token: 'fabricated-second', exclude: firstDisabled === false },
    ];
    let original = {
      status: 'success',
      priority: preferred === 'source-priority' ? 1 : 0,
      devices: [{ serialNumber: 'SHARED', name: 'Original', type: 'Camera' }],
      homes: [],
    };
    let flow = await deviceSettings(
      async () => ({ ...original, accounts: [{ ...original, index: 0 }] }),
      [],
      async () =>
        checking === true
          ? {
              status: 'success',
              discoveryStatus: 'success',
              priority: 0,
              devices: [{ serialNumber: 'SHARED', name: 'New check', type: 'Camera' }],
              homes: [],
            }
          : { status: 'success' },
      { accounts },
    );
    await flow.get('discover-devices').emit();
    let index = firstDisabled === true ? 0 : 1;
    await accountTile(flow.get, index).emit();
    let enabled = flow
      .get('accounts-list')
      .querySelectorAll('input')
      .find((input) => input.id === 'enabled-account-' + index);
    enabled.checked = true;
    await enabled.emit('change');
    checking = true;
    await flow.get('manual-account-editor').querySelector('.account-check').emit();
    assert.equal(flow.get('device-gallery').querySelectorAll('.device-tile').length, 1);
    assert.equal(
      flow.get('device-gallery').querySelector('.device-tile-name').textContent,
      firstDisabled === true ? 'New check' : 'Original',
    );
    assert.equal(flow.config.accounts[0].name, 'First');
  });
}

test('disabling a pending account check ignores its late inventory while preserving other accounts', async () => {
  let pending = Promise.withResolvers();
  let checking = false;
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'OLD', name: 'Old camera', type: 'Camera' }] }),
    [],
    async () => (checking === true ? await pending.promise : { status: 'success' }),
  );
  await flow.get('discover-devices').emit();
  await accountTile(flow.get, 1).emit();
  let enabled = flow
    .get('accounts-list')
    .querySelectorAll('input')
    .find((input) => input.id === 'enabled-account-1');
  enabled.checked = true;
  await enabled.emit('change');
  checking = true;
  let check = flow.get('manual-account-editor').querySelector('.account-check').emit();
  await setImmediate();
  enabled = flow
    .get('accounts-list')
    .querySelectorAll('input')
    .find((input) => input.id === 'enabled-account-1');
  enabled.checked = false;
  await enabled.emit('change');
  pending.resolve({
    status: 'success',
    discoveryStatus: 'success',
    devices: [{ serialNumber: 'LATE', name: 'Late camera', type: 'Camera' }],
    homes: [],
  });
  await check;
  assert.deepEqual(
    flow
      .get('device-gallery')
      .querySelectorAll('.device-tile-name')
      .map((name) => name.textContent),
    ['Old camera'],
  );
});

test('partial account checks retain that account previous identities while complete snapshots can replace them', async () => {
  let checking = false;
  let result = {
    status: 'success',
    discoveryStatus: 'success',
    devices: [{ serialNumber: 'NEW', name: 'New device', type: 'Camera' }],
    homes: [{ name: 'Second home' }],
  };
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'OLD', name: 'Old device', type: 'Camera' }] }),
    [],
    async () => (checking === true ? result : { status: 'success' }),
  );
  await flow.get('discover-devices').emit();
  await accountTile(flow.get, 1).emit();
  let enabled = flow
    .get('accounts-list')
    .querySelectorAll('input')
    .find((input) => input.id === 'enabled-account-1');
  enabled.checked = true;
  await enabled.emit('change');
  checking = true;
  let check = () => flow.get('manual-account-editor').querySelector('.account-check').emit();
  await check();
  result = {
    status: 'success',
    discoveryStatus: 'partial',
    devices: [{ serialNumber: 'LATER', name: 'Later device', type: 'Camera' }],
    homes: [],
  };
  await check();
  assert.deepEqual(
    flow
      .get('device-gallery')
      .querySelectorAll('.device-tile-name')
      .map((name) => name.textContent),
    ['Later device', 'New device', 'Old device'],
  );
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Second home');
  assert.equal(flow.get('device-discovery-status').textContent, 'Some homes or devices may be missing.');
  result.discoveryStatus = 'success';
  await check();
  assert.deepEqual(
    flow
      .get('device-gallery')
      .querySelectorAll('.device-tile-name')
      .map((name) => name.textContent),
    ['Later device', 'Old device'],
  );
  assert.equal(flow.get('home-gallery').querySelectorAll('.device-tile').length, 0);
});

test('provider tiles select credential fields and invalidate a previous connection check', async () => {
  let flow = await ui();
  let tiles = flow.get('account-type-tiles').children;
  assert.deepEqual(
    tiles.map((tile) => tile.value),
    ['googlehome', 'google', 'nest'],
  );
  assert.equal(tiles[1].ariaPressed, 'true');
  flow.get('issue-token').value = credentials.issueToken;
  flow.get('account-cookie').value = credentials.cookie;
  await flow.get('connect').emit();
  assert.equal(flow.get('use-account').disabled, false);
  await tiles[2].emit();
  assert.equal(flow.get('account-type').value, 'nest');
  assert.equal(flow.get('nest-fields').hidden, false);
  assert.equal(flow.get('google-fields').hidden, true);
  assert.equal(flow.get('account-cookie').value, '');
  assert.equal(flow.get('use-account').disabled, true);
  assert.deepEqual(
    tiles.map((tile) => tile.ariaPressed),
    ['false', 'false', 'true'],
  );
  await flow.get('use-account').emit();
  assert.equal(flow.updates.length, 0);
  await flow.controls.open('google', 0);
  assert.equal(flow.get('account-type-field').hidden, true);
});

for (let account of [
  { name: 'Disabled Google Home', type: 'googlehome', refreshToken: 'fabricated-refresh', exclude: true },
  { name: 'Disabled Google Nest', type: 'google', ...credentials, exclude: true },
  { name: 'Disabled Nest', type: 'nest', access_token: 'fabricated-nest', exclude: true },
]) {
  test('enabling and checking a disabled ' + account.type + ' account retains its enabled state', async () => {
    let flow = await deviceSettings(
      async () => ({ status: 'success', devices: [] }),
      [],
      async () => ({ status: 'success', discoveryStatus: 'success', devices: [], homes: [] }),
      { accounts: [account] },
    );
    await accountTile(flow.get, 0).emit();
    let row = flow.get('accounts-list').children[0].querySelector('.account-row');
    let enabled = row.querySelector('.account-enabled').querySelector('input');
    assert.equal(enabled.checked, false);
    enabled.checked = true;
    await enabled.emit('change');
    let editor = flow.get('manual-account-editor');
    await editor.querySelector('.account-check').emit();
    await collapseAccount(flow.get);
    assert.equal(flow.config.accounts[0].exclude, false);
    assert.equal(flow.requests.at(-1).route, '/accounts/discover');
    assert.equal(flow.requests.at(-1).payload.type, account.type);
    assert.equal(accountTile(flow.get, 0).querySelector('.device-art')['data-badge'], 'success');
    await accountTile(flow.get, 0).emit();
    assert.equal(flow.get('accounts-list').children[0].querySelector('.account-enabled').querySelector('input').checked, true);
    await collapseAccount(flow.get);
    await flow.get('native-save').emit();
    assert.equal(flow.persisted.accounts[0].exclude, false);
    assert.equal(flow.persisted.accounts[0].type, account.type);
  });
}

for (let state of ['success', 'failed', 'timeout']) {
  test('checking an enabled account shows verification progress and ' + state + ' without reverting Enabled', async () => {
    let finish = undefined;
    let response = new Promise((resolve) => {
      finish = resolve;
    });
    let flow = await deviceSettings(
      async () => ({ status: 'success', devices: [] }),
      [],
      async () => response,
      { accounts: [{ name: 'Disabled', type: 'nest', access_token: 'fabricated-nest', exclude: true }] },
    );
    await accountTile(flow.get, 0).emit();
    let enabled = flow.get('accounts-list').children[0].querySelector('.account-enabled').querySelector('input');
    enabled.checked = true;
    await enabled.emit('change');
    let checking = flow.get('manual-account-editor').querySelector('.account-check').emit();
    await setImmediate();
    assert.equal(accountTile(flow.get, 0).querySelector('.device-art')['data-badge'], 'pending');
    finish({ status: state, discoveryStatus: 'success', devices: [], homes: [] });
    await checking;
    assert.equal(
      accountTile(flow.get, 0).querySelector('.device-art')['data-badge'],
      state,
    );
    await flow.get('native-save').emit();
    assert.equal(flow.persisted.accounts[0].exclude, false);
  });
}

test('editing another account during a check stages it without starting another request', async () => {
  let pending = Promise.withResolvers();
  let checking = false;
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [] }),
    [],
    async () => (checking === true ? pending.promise : { status: 'success' }),
  );
  await accountTile(flow.get, 0).emit();
  checking = true;
  let first = flow.get('manual-account-editor').querySelector('.account-check').emit();
  await setImmediate();
  let before = flow.requests.length;
  await accountTile(flow.get, 1).emit();
  let token = flow
    .get('manual-account-editor')
    .querySelectorAll('input')
    .find((input) => input.value === 'fabricated-nest');
  token.value = 'fabricated-second-edited';
  await token.emit('input');
  assert.equal(flow.requests.length, before);
  pending.resolve({ status: 'success', discoveryStatus: 'success', devices: [], homes: [] });
  await first;
  await setImmediate();
  assert.equal(flow.config.accounts[1].access_token, 'fabricated-second-edited');
  assert.equal(flow.get('manual-account-editor').querySelector('input').value, 'Secondary');
});

test('disabling an account during startup clears orange indicators and manual refresh verifies enabled accounts', async () => {
  let pending = Promise.withResolvers();
  let flow = await deviceSettings(
    async ({ accounts }) => {
      assert.equal(accounts.length, 1);
      assert.equal(accounts[0].name, 'First');
      return {
        status: 'partial',
        devices: [],
        homes: [],
        verification: 'success',
      };
    },
    [],
    undefined,
    {
      waitForChecks: false,
      accounts: [
        { name: 'First', type: 'nest', access_token: 'fabricated-first' },
        { name: 'Second', type: 'nest', access_token: 'fabricated-second' },
      ],
      discover: async () => pending.promise,
    },
  );
  await setImmediate();
  assert.equal(accountTile(flow.get, 1)['aria-busy'], 'true');
  await accountTile(flow.get, 1).emit();
  let enabled = flow.get('accounts-list').children[1].querySelector('.account-enabled').querySelector('input');
  enabled.checked = false;
  await enabled.emit('change');
  assert.equal(accountTile(flow.get, 1).querySelector('.device-art')['data-badge'], '');
  assert.equal(accountTile(flow.get, 1)['aria-busy'], 'false');
  await collapseAccount(flow.get);
  pending.resolve({ status: 'success', devices: [], homes: [] });
  await flow.ready;
  assert.equal(accountTile(flow.get, 0)['aria-busy'], 'false');
  assert.equal(accountTile(flow.get, 1).querySelector('.device-art')['data-badge'], '');
  await flow.get('discover-devices').emit();
  assert.equal(accountTile(flow.get, 0).querySelector('.device-art')['data-badge'], 'success');
  assert.equal(accountTile(flow.get, 1).querySelector('.device-art')['data-badge'], '');
});

for (let state of ['success', 'failed', 'timeout', 'throws']) {
  test('manual discovery replaces pending account badges with ' + state, async () => {
    let pending = Promise.withResolvers();
    let flow = await deviceSettings(async () => pending.promise, []);
    let refreshing = flow.get('discover-devices').emit();
    await setImmediate();
    assert.equal(accountTile(flow.get, 0).querySelector('.device-art')['data-badge'], 'pending');
    if (state === 'throws') {
      pending.reject(new Error('fabricated network failure'));
    } else {
      pending.resolve({
        status: state === 'success' ? 'partial' : state,
        devices: [],
        homes: [],
        verification: state,
      });
    }
    await refreshing;
    assert.equal(
      accountTile(flow.get, 0).querySelector('.device-art')['data-badge'],
      state === 'throws' ? 'failed' : state,
    );
    assert.equal(accountTile(flow.get, 0)['aria-busy'], 'false');
  });
}

for (let finalStatus of ['partial', 'success']) {
  test('manual discovery retains partial identities and replaces complete snapshots: ' + finalStatus, async () => {
    let result = {
      status: 'success',
      devices: [{ serialNumber: 'OLD', name: 'Old camera', type: 'Camera' }],
      homes: [{ name: 'Old home' }],
    };
    let flow = await deviceSettings(async () => result, [{ serialNumber: 'OLD', custom: 'preserved' }]);
    await flow.get('discover-devices').emit();
    let before = structuredClone(flow.config);
    result = {
      status: finalStatus,
      devices: [{ serialNumber: 'NEW', name: 'New camera', type: 'Camera' }],
      homes: [{ name: 'New home' }],
    };
    await flow.get('discover-devices').emit();
    assert.deepEqual(
      flow
        .get('device-gallery')
        .querySelectorAll('.device-tile-name')
        .map((name) => name.textContent),
      finalStatus === 'partial' ? ['New camera', 'Old camera'] : ['New camera'],
    );
    assert.deepEqual(
      flow
        .get('home-gallery')
        .querySelectorAll('.device-tile-name')
        .map((name) => name.textContent),
      finalStatus === 'partial' ? ['New home', 'Old home'] : ['New home'],
    );
    assert.deepEqual(flow.config, before, 'discovery must preserve overrides and the surrounding draft');
    assert.equal(flow.get('native-save').disabled, true);
  });
}

test('manual discovery owns connection controls until it settles', async () => {
  let pending = Promise.withResolvers();
  let flow = await deviceSettings(async () => pending.promise, []);
  let refreshing = flow.get('discover-devices').emit();
  await setImmediate();
  await accountTile(flow.get, 0).emit();
  let check = flow.get('manual-account-editor').querySelector('.account-check');
  let before = flow.requests.length;
  try {
    assert.equal(check.disabled, true);
    assert.equal(flow.get('open-connection').disabled, true);
    // Invoke the handler directly too: the operation boundary must reject a
    // conflicting request even when a queued event bypasses the disabled button.
    await check.emit();
    assert.equal(flow.requests.length, before);
    assert.equal(accountTile(flow.get, 0)['aria-busy'], 'true');
  } finally {
    pending.resolve({ status: 'partial', devices: [], homes: [] });
    await refreshing;
  }
  assert.equal(check.disabled, false);
  assert.equal(flow.get('open-connection').disabled, false);
  assert.equal(accountTile(flow.get, 0).querySelector('.device-art')['data-badge'], 'success');
});

test('partial manual discovery retains a failed account inventory without claiming completeness', async () => {
  let failing = false;
  let camera = (serialNumber) => ({ serialNumber, name: serialNumber, type: 'Camera' });
  let flow = await deviceSettings(
    async ({ accounts }) => {
      let second = accounts[0].name === 'Second';
      return {
        status: second === true && failing === true ? 'timeout' : 'success',
        devices: second === true && failing === true ? [] : [camera(second === true ? 'TWO' : 'ONE')],
        homes: [],
      };
    },
    [],
    undefined,
    {
      accounts: [
        { name: 'First', type: 'nest', access_token: 'fabricated-first' },
        { name: 'Second', type: 'nest', access_token: 'fabricated-second' },
      ],
    },
  );
  await flow.get('discover-devices').emit();
  failing = true;
  await flow.get('discover-devices').emit();
  assert.deepEqual(
    flow
      .get('device-gallery')
      .querySelectorAll('.device-tile-name')
      .map((name) => name.textContent),
    ['ONE', 'TWO'],
  );
  assert.equal(flow.get('device-discovery-status').textContent, 'Some homes or devices may be missing.');
  assert.equal(accountTile(flow.get, 1).querySelector('.device-art')['data-badge'], 'timeout');
});

test('enabling an account during discovery stages it without a conflicting request', async () => {
  let pending = Promise.withResolvers();
  let flow = await deviceSettings(async () => pending.promise, []);
  let refresh = flow.get('discover-devices').emit();
  await setImmediate();
  await accountTile(flow.get, 1).emit();
  let enabled = flow.get('accounts-list').children[1].querySelector('.account-enabled').querySelector('input');
  enabled.checked = true;
  await enabled.emit('change');
  let before = flow.requests.length;
  await collapseAccount(flow.get);
  assert.equal(flow.requests.length, before);
  pending.resolve({ status: 'success', devices: [], homes: [] });
  await refresh;
  assert.equal(flow.requests.length, before);
  await flow.get('native-save').emit();
  assert.equal(flow.persisted.accounts[1].exclude, false);
});

test('native Save waits for queued drafts and permits an unchanged open account editor', async () => {
  let one = Promise.withResolvers();
  let two = Promise.withResolvers();
  let stages = 0;
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    stage: async () => (++stages === 1 ? one.promise : two.promise),
  });
  let path = flow.get('options-fields').querySelector('input');
  path.value = '/first/ffmpeg';
  await path.emit('input');
  path.value = '/second/ffmpeg';
  await path.emit('input');
  assert.equal(flow.get('native-save').disabled, true);
  one.resolve();
  await setImmediate();
  assert.equal(flow.get('native-save').disabled, true, 'the earlier write must not enable Save over a pending later edit');
  two.resolve();
  await setImmediate();
  assert.equal(flow.get('native-save').disabled, false);
  assert.equal(flow.config.options.ffmpegPath, '/second/ffmpeg');
  await accountTile(flow.get, 0).emit();
  assert.equal(flow.get('native-save').disabled, false);
  assert.equal(flow.get('save-status').textContent, '');
  await collapseAccount(flow.get);
  assert.equal(flow.get('native-save').disabled, false);
  await flow.get('open-connection').emit();
  assert.equal(flow.get('native-save').disabled, true);
  await flow.get('cancel-connection').emit();
  assert.equal(flow.get('native-save').disabled, false);
});

test('failed draft staging keeps native Save disabled and Retry stages the latest settings', async () => {
  let fail = true;
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    stage: async () => {
      if (fail === true) {
        throw new Error('fabricated-secret-token');
      }
    },
  });
  let path = flow.get('options-fields').querySelector('input');
  path.value = '/custom/ffmpeg';
  await path.emit('input');
  await setImmediate();
  assert.equal(flow.get('native-save').disabled, true);
  assert.equal(flow.get('retry-settings').hidden, false);
  assert.match(flow.get('save-status').textContent, /Unable to stage/);
  assert.equal(flow.get('save-status').textContent.includes('fabricated-secret-token'), false);
  fail = false;
  await flow.get('retry-settings').emit();
  assert.equal(flow.get('retry-settings').hidden, true);
  assert.equal(flow.get('native-save').disabled, false);
  assert.equal(flow.config.options.ffmpegPath, '/custom/ffmpeg');
  await flow.get('native-close').emit();
  assert.equal(flow.persisted, undefined, 'closing never saves the staged configuration');
  assert.equal(flow.get('native-save').disabled, true);
});

for (let appearance of ['light', 'dark', 'unavailable']) {
  test('content appearance follows the host with a system fallback: ' + appearance, async () => {
    let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      appearance,
      appearanceError: appearance === 'unavailable',
    });
    assert.equal(flow.document.documentElement['data-appearance'], appearance === 'unavailable' ? 'light' : appearance);
  });
}

for (let account of [
  { name: 'Google', type: 'google', ...credentials, key: 'issueToken', invalid: 'https://untrusted.invalid/token' },
  { name: 'Nest', type: 'nest', access_token: 'fabricated-nest-token', key: 'access_token', invalid: '' },
  { name: 'Home', type: 'googlehome', refreshToken: 'fabricated-refresh', key: 'refreshToken', invalid: '' },
]) {
  test('invalid staged ' + account.type + ' credentials remain editable after collapsing and never reach a check', async () => {
    let { key, invalid, ...original } = account;
    let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      accounts: [{ ...original, exclude: true, custom: { preserve: true } }],
    });
    await accountTile(flow.get, 0).emit();
    let editor = flow.get('manual-account-editor');
    let input = editor.querySelectorAll('input').find((input) => input.value === original[key]);
    input.value = invalid;
    await input.emit('input');
    let before = flow.requests.length;
    await editor.querySelector('.account-check').emit();
    assert.equal(flow.requests.length, before, 'invalid credentials cannot select a network destination or start authentication');
    await collapseAccount(flow.get);
    assert.equal(flow.get('native-save').disabled, true);
    assert.match(flow.get('save-status').textContent, /valid sign-in fields/);
    await flow.get('review-setting').emit();
    let reopened = editor
      .querySelectorAll('input')
      .find(
        (input) =>
          input.id ===
          editor
            .querySelectorAll('label')
            .find(
              (label) =>
                label.textContent === { google: 'Issue Token URL', nest: 'Access Token', googlehome: 'Refresh token' }[account.type],
            ).htmlFor,
      );
    assert.equal(reopened.value, invalid);
    assert.deepEqual(reopened.focusOptions, { preventScroll: true });
    reopened.value = original[key];
    await reopened.emit('input');
    let name = editor.querySelector('input');
    name.value = original.name + ' edited';
    await name.emit('input');
    await setImmediate();
    assert.equal(flow.get('native-save').disabled, false, 'a valid open account editor must not block native Save');
    assert.equal(flow.get('save-status').textContent, '');
    await flow.get('native-save').emit();
    assert.deepEqual(flow.persisted.accounts[0].custom, { preserve: true });
    assert.equal(flow.persisted.accounts[0][key], original[key]);
    assert.equal(flow.persisted.accounts[0].exclude, true);
  });
}

test('clearing an optional device ID stages its removal and keeps Save available', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    accounts: [
      {
        name: 'Home',
        type: 'googlehome',
        refreshToken: 'fabricated-refresh',
        deviceId: '11111111-2222-3333-4444-555555555555',
        exclude: true,
      },
    ],
  });
  await accountTile(flow.get, 0).emit();
  let editor = flow.get('manual-account-editor');
  assert.deepEqual(
    editor.querySelectorAll('button').map((button) => button.textContent),
    ['Check connection'],
  );
  let deviceId = editor.querySelectorAll('input').find((input) => input.value === '11111111-2222-3333-4444-555555555555');
  deviceId.value = '';
  await deviceId.emit('input');
  await collapseAccount(flow.get);
  assert.equal(Object.hasOwn(flow.config.accounts[0], 'deviceId'), false);
  assert.equal(flow.get('native-save').disabled, false);
  await flow.get('native-close').emit();
  assert.equal(flow.persisted, undefined);
});

for (let host of ['dark', 'light']) {
  test('injected Homebridge ' + host + ' mode overrides a conflicting SDK/browser fallback', async () => {
    let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      appearance: host === 'dark' ? 'light' : 'dark',
      bodyClasses: ['config-ui-x-orange', ...(host === 'dark' ? ['dark-mode'] : [])],
    });
    assert.equal(flow.document.documentElement['data-appearance'], host);
  });
}

test('automatic startup waits for Homebridge ready before reading its supplied appearance', async () => {
  let previous = globalThis.window;
  let bridge = new EventTarget();
  let reads = 0;
  let appearance = undefined;
  Object.assign(bridge, {
    disableSaveButton() {},
    enableSaveButton() {},
    showSchemaForm() {},
    userCurrentLightingMode: async () => undefined,
    getPluginConfig: async () => {
      reads += 1;
      throw new Error('Stop after appearance');
    },
    getPluginConfigSchema: async () => ({}),
  });
  let bodyClasses = ['config-ui-x-orange', 'dark-mode'];
  globalThis.window = {
    homebridge: bridge,
    document: {
      body: {
        classList: {
          contains: (name) => bodyClasses.includes(name),
          [Symbol.iterator]: function* () {
            yield* bodyClasses;
          },
        },
      },
      documentElement: {
        setAttribute: (key, value) => {
          if (key === 'data-appearance') {
            appearance = value;
          }
        },
      },
      defaultView: { matchMedia: () => ({ matches: false }) },
      getElementById: () => ({ textContent: '' }),
    },
  };
  try {
    await import(new URL('../homebridge-ui/public/app.js?theme-startup-regression', import.meta.url));
    await setImmediate();
    assert.equal(reads, 0, 'configuration must not load before the host ready handshake');
    assert.equal(appearance, undefined);
    bridge.dispatchEvent(new Event('ready'));
    await setImmediate();
    assert.equal(reads, 1);
    assert.equal(appearance, 'dark');
    bridge.dispatchEvent(new Event('ready'));
    await setImmediate();
    assert.equal(reads, 1, 'ready starts one settings session');
  } finally {
    if (previous === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = previous;
    }
  }
});

for (let existing of [false, true]) {
  test('invalid device input survives editor navigation without staging it: existing=' + existing, async () => {
    let flow = await deviceSettings(
      async () => ({
        status: 'success',
        devices: [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Camera' }],
      }),
      existing === true ? [{ serialNumber: 'CAMERA', maxStreams: 3 }] : [],
    );
    await flow.get('discover-devices').emit();
    await flow.get('tab-devices').emit();
    let tile = flow.get('device-gallery').querySelector('.device-tile');
    await tile.emit();
    let editor = flow.get('devices-list').querySelector('.selected-device');
    let limit = editor
      .querySelectorAll('.field')
      .find((row) => row['data-option'] === 'maxStreams')
      .querySelector('input');
    limit.value = '99';
    limit.validity = { valid: false };
    await limit.emit('input');
    await flow.get('tab-options').emit();
    let path = flow.get('options-fields').querySelector('input');
    path.value = '/custom/ffmpeg';
    await path.emit('input');
    await setImmediate();
    assert.equal(flow.get('native-save').disabled, true, 'a different valid edit cannot hide unfinished device input');
    assert.equal(flow.config.devices[0]?.maxStreams, existing === true ? 3 : undefined);
    assert.match(flow.get('save-status').textContent, /Maximum simultaneous viewers.*Entry/);
    flow.get('device-gallery').querySelector('.device-home').open = false;
    assert.equal(flow.get('review-setting').hidden, false);
    await flow.get('review-setting').emit();
    assert.equal(flow.get('devices-settings').hidden, false);
    assert.equal(flow.get('device-gallery').querySelector('.device-home').open, true);
    editor = flow.get('devices-list').querySelector('.selected-device');
    let restored = editor
      .querySelectorAll('.field')
      .find((row) => row['data-option'] === 'maxStreams')
      .querySelector('input');
    assert.deepEqual(restored.focusOptions, { preventScroll: true });
    assert.equal(restored.value, '99');
    assert.equal(restored.validity.valid, false);
    restored.value = '2';
    await restored.emit('input');
    await setImmediate();
    assert.equal(flow.get('native-save').disabled, false);
    assert.equal(flow.config.devices[0].maxStreams, 2);
    await flow.get('native-save').emit();
    assert.equal(flow.persisted.devices[0].maxStreams, 2);
  });
}

test('invalid home input survives renaming and redraws and is discarded with its override', async () => {
  let flow = await deviceSettings(async () => ({ status: 'failed', devices: [] }), []);
  await flow.get('add-home').emit();
  let editor = flow.get('homes-list').querySelector('.override-row');
  let name = editor
    .querySelectorAll('.field')
    .find((row) => row['data-option'] === 'name')
    .querySelector('input');
  name.value = 'Original';
  await name.emit('input');
  let elevation = editor
    .querySelectorAll('.field')
    .find((row) => row['data-option'] === 'elevation')
    .querySelector('input');
  elevation.value = '1.5';
  elevation.validity = { valid: false };
  await elevation.emit('input');
  name.value = 'Renamed';
  await name.emit('input');
  await name.emit('blur');
  await flow.get('tab-devices').emit();
  await flow.get('review-setting').emit();
  assert.equal(flow.get('homes-settings').hidden, false);
  editor = flow.get('homes-list').querySelector('.override-row');
  let restored = editor
    .querySelectorAll('.field')
    .find((row) => row['data-option'] === 'elevation')
    .querySelector('input');
  assert.deepEqual(restored.focusOptions, { preventScroll: true });
  assert.equal(restored.value, '1.5');
  assert.equal(restored.validity.valid, false);
  assert.equal(flow.get('native-save').disabled, true);
  await editor.querySelector('.override-actions').querySelector('button').emit();
  await setImmediate();
  assert.equal(flow.get('native-save').disabled, false);
  assert.deepEqual(flow.config.homes, []);
});

for (let failure of [false, true]) {
  test('adding an account locks the checked form until staging settles: failure=' + failure, async () => {
    let pending = Promise.withResolvers();
    let flow = await ui(undefined, configs, () => pending.promise);
    flow.get('issue-token').value = credentials.issueToken;
    flow.get('account-cookie').value = credentials.cookie;
    await flow.get('connect').emit();
    let adding = flow.get('use-account').emit();
    await setImmediate();
    for (let id of ['account-name', 'account-type', 'connect', 'issue-token', 'account-cookie', 'field-test', 'use-homegraph']) {
      assert.equal(flow.get(id).disabled, true, id + ' cannot change the checked snapshot while staging');
    }
    for (let button of flow.get('account-type-tiles').children) {
      assert.equal(button.disabled, true);
    }
    if (failure === true) {
      pending.reject(new Error('fabricated staging failure'));
    } else {
      pending.resolve();
    }
    await adding;
    assert.equal(flow.get('account-type').disabled, false);
    assert.notEqual(flow.get('account-cookie').disabled, true);
    assert.equal(flow.get('connect').disabled, failure === false, 'successful staging clears the form and disables checking');
    assert.equal(flow.get('cancel-connection').disabled, false);
    if (failure === true) {
      assert.equal(flow.updates.length, 0);
      assert.equal(flow.get('account-cookie').value, credentials.cookie);
      assert.equal(flow.get('use-account').disabled, false);
      assert.match(flow.get('connection-status').textContent, /Unable to update/);
    } else {
      assert.equal(flow.updates[0][0].accounts.at(-1).cookie, credentials.cookie);
      assert.equal(flow.get('connection-panel').hidden, true);
    }
  });
}

test('draft staging coalesces intermediate edits and ignores duplicate blur writes', async () => {
  let pending = Promise.withResolvers();
  let stages = [];
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    stage: async (next) => {
      stages.push(structuredClone(next));
      if (stages.length === 1) {
        await pending.promise;
      }
    },
  });
  let path = flow.get('options-fields').querySelector('input');
  path.value = '/first/ffmpeg';
  await path.emit('input');
  await setImmediate();
  for (let value of ['/second/ffmpeg', '/third/ffmpeg', '/latest/ffmpeg']) {
    path.value = value;
    await path.emit('input');
  }
  await path.emit('change');
  assert.equal(stages.length, 1);
  assert.equal(flow.get('native-save').disabled, true);
  pending.resolve();
  await setImmediate();
  assert.deepEqual(
    stages.map((next) => next[0].options.ffmpegPath),
    ['/first/ffmpeg', '/latest/ffmpeg'],
  );
  await path.emit('change');
  await setImmediate();
  assert.equal(stages.length, 2);
  assert.equal(flow.get('native-save').disabled, false);
  assert.equal(flow.config.options.ffmpegPath, '/latest/ffmpeg');
});

test('unfinished numeric input can be discarded when discovery retires its temporary editor', async () => {
  let devices = [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Camera' }];
  let flow = await deviceSettings(async () => ({ status: 'success', devices }), []);
  await flow.get('discover-devices').emit();
  await flow.get('device-gallery').querySelector('.device-tile').emit();
  let editor = flow.get('devices-list').querySelector('.selected-device');
  let limit = editor
    .querySelectorAll('.field')
    .find((row) => row['data-option'] === 'maxStreams')
    .querySelector('input');
  limit.value = '99';
  limit.validity = { valid: false };
  await limit.emit('input');
  let path = flow.get('options-fields').querySelector('input');
  path.value = '/custom/ffmpeg';
  await path.emit('input');
  devices = [];
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('devices-list').querySelector('.selected-device'), null);
  assert.equal(flow.get('native-save').disabled, true);
  assert.equal(flow.get('review-setting').hidden, true);
  assert.equal(flow.get('discard-invalid-settings').hidden, false);
  await flow.get('discard-invalid-settings').emit();
  await setImmediate();
  assert.equal(flow.get('native-save').disabled, false);
  assert.equal(flow.get('discard-invalid-settings').hidden, true);
  assert.equal(flow.config.options.ffmpegPath, '/custom/ffmpeg');
  assert.deepEqual(flow.config.devices, []);
});

// Model only the parent dialog owned by this iframe, including its native controls.
function dialogHeaderFixture(document, footer) {
  let make = (tag, className, text) => {
    let element = new SettingsElement();
    element.tag = tag;
    element.className = className;
    element.textContent = text ?? '';
    element.remove = () => {
      element.parentElement?.replaceChildren(...element.parentElement.children.filter((child) => child !== element));
    };
    return element;
  };
  let host = { head: make('head'), createElement: (tag) => make(tag) };
  let source = document.getElementById('project-header');
  source.hidden = false;
  let logo = make('img', 'project-logo');
  logo.src = 'http://localhost/api/plugins/settings-ui/homebridge-nest-accfactory/icons/logo.png';
  logo.alt = 'Nest Accfactory project logo';
  let heading = make('h1', undefined, 'Nest Accfactory');
  let website = make('a', 'project-website', 'Your Nest devices. In Apple Home.');
  website.href = 'https://n0rt0nthec4t.dev/homebridge-nest-accfactory';
  website.getAttribute = () => 'Project website (opens in a new tab)';
  source.append(logo, heading, website);
  let title = make('h4', 'modal-title');
  title.id = 'native-dialog-title';
  title.ownerDocument = host;
  let original = make('span', undefined, 'Nest Accfactory');
  title.append(original);
  Object.defineProperty(title, 'childNodes', { get: () => title.children });
  Object.defineProperty(title, 'classList', {
    value: {
      add: (name) => {
        title.className += ' ' + name;
      },
      remove: (name) => {
        title.className = title.className
          .split(' ')
          .filter((entry) => entry !== name)
          .join(' ');
      },
    },
  });
  let header = make('header', 'modal-header');
  let divider = make('hr');
  header.append(title, footer.close, divider);
  let frame = make('iframe');
  let body = make('div', 'modal-body');
  body.append(frame);
  let nativeFooter = make('footer', 'modal-footer');
  nativeFooter.append(footer.save);
  let modal = make('section', 'modal-content');
  modal.append(header, body, nativeFooter);
  document.defaultView.frameElement = frame;
  document.baseURI = 'http://localhost/api/plugins/settings-ui/homebridge-nest-accfactory/index.html';
  return { host, source, title, original, header, divider, modal, nativeFooter, close: footer.close, save: footer.save };
}

test('dialog branding replaces only the native title and restores it on close', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, { header: dialogHeaderFixture });
  let fixture = flow.headerFixture;
  assert.equal(fixture.source.hidden, true);
  let brand = fixture.title.querySelector('.nest-dialog-brand');
  assert.notEqual(brand, null);
  assert.equal(brand.querySelector('img').src, 'http://localhost/api/plugins/settings-ui/homebridge-nest-accfactory/icons/logo.png');
  assert.equal(brand.querySelector('.nest-dialog-brand-name').textContent, 'Nest Accfactory');
  assert.equal(brand.querySelector('a').href, 'https://n0rt0nthec4t.dev/homebridge-nest-accfactory');
  assert.equal(fixture.title.id, 'native-dialog-title');
  assert.deepEqual(fixture.header.children, [fixture.title, fixture.close, fixture.divider]);
  assert.deepEqual(fixture.nativeFooter.children, [fixture.save]);
  assert.equal(fixture.host.head.children.length, 1);
  assert.match(fixture.host.head.children[0].href, /\/header\.css$/);
  await accountTile(flow.get, 0).emit();
  let enabled = flow.get('accounts-list').children[0].querySelector('.account-enabled').querySelector('input');
  enabled.checked = false;
  await enabled.emit('change');
  await flow.get('native-save').emit();
  assert.equal(flow.persisted.accounts[0].exclude, true, 'native Save continues to persist the draft');
  await fixture.close.emit();
  assert.deepEqual(fixture.title.children, [fixture.original]);
  assert.equal(fixture.title.className, 'modal-title');
  assert.equal(fixture.host.head.children.length, 0);
  assert.equal(fixture.source.hidden, false);
});

for (let mode of ['cross-origin', 'missing title', 'stylesheet failure']) {
  test('dialog branding retains its inline fallback for ' + mode, async () => {
    let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      header: (document, footer) => {
        let fixture = dialogHeaderFixture(document, footer);
        if (mode === 'cross-origin') {
          Object.defineProperty(document.defaultView, 'frameElement', {
            get: () => {
              throw new Error('Blocked parent access');
            },
          });
        } else if (mode === 'missing title') {
          fixture.header.replaceChildren(fixture.close, fixture.divider);
        }
        return fixture;
      },
    });
    let fixture = flow.headerFixture;
    if (mode === 'stylesheet failure') {
      await fixture.host.head.children[0].emit('error');
    }
    assert.equal(fixture.source.hidden, false);
    assert.equal(fixture.host.head.children.length, 0);
    assert.deepEqual(fixture.title.children, [fixture.original]);
    assert.equal(flow.get('native-save').disabled, true, 'fallback preserves native validation state');
  });
}

for (let appearance of ['light', 'dark']) {
  test('dialog branding receives the resolved ' + appearance + ' palette independently of the host accent', async () => {
    let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      header: dialogHeaderFixture,
      appearance: appearance === 'dark' ? 'light' : 'dark',
      bodyClasses: ['config-ui-x-orange', ...(appearance === 'dark' ? ['dark-mode'] : [])],
    });
    assert.equal(flow.headerFixture.title.querySelector('.nest-dialog-brand')['data-appearance'], appearance);
    assert.equal(flow.document.documentElement['data-appearance'], appearance);
  });
}

for (let status of ['success', 'failed', 'timeout']) {
  test('saved home and device fallback forms wait for initial discovery: ' + status, async () => {
    let pending = Promise.withResolvers();
    let savedHome = { name: 'Lawson', exclude: true, weather: true };
    let savedDevice = { serialNumber: 'KNOWN', name: 'Kitchen', eveHistory: false };
    let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [savedDevice], undefined, {
      waitForChecks: false,
      homes: [savedHome],
      discover: async () => pending.promise,
    });
    await setImmediate();
    assert.equal(flow.get('home-discovery-progress').hidden, false);
    assert.equal(flow.get('homes-list').children.length, 0);
    assert.equal(flow.get('devices-list').children.length, 0);
    pending.resolve({
      status,
      homes: status === 'success' ? [{ name: 'Lawson' }] : [],
      devices: status === 'success' ? [{ serialNumber: 'KNOWN', name: 'Kitchen', type: 'Thermostat', homeName: 'Lawson' }] : [],
    });
    await flow.ready;
    assert.equal(flow.get('home-discovery-progress').hidden, true);
    assert.equal(flow.get('homes-list').children.length, status === 'success' ? 0 : 1);
    assert.equal(flow.get('devices-list').children.length, status === 'success' ? 0 : 1);
    assert.equal(flow.get('home-gallery').querySelectorAll('.device-tile').length, status === 'success' ? 1 : 0);
    assert.deepEqual(flow.config.homes, [savedHome]);
    assert.deepEqual(flow.config.devices, [savedDevice]);
  });
}

for (let status of ['success', 'partial', 'failed']) {
  test('opening an untouched manual device editor during discovery leaves no blank override: ' + status, async () => {
    let pending = Promise.withResolvers();
    let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      waitForChecks: false,
      discover: async () => pending.promise,
    });
    await setImmediate();
    await flow.get('add-device').emit();
    assert.equal(flow.get('devices-list').children.at(-1).hidden, false);
    assert.equal(
      flow
        .get('devices-list')
        .children.at(-1)
        .querySelectorAll('input')
        .some((input) => input.required === true),
      false,
    );
    assert.deepEqual(flow.config.devices, [], 'an untouched editor must not alter the configuration during discovery');
    pending.resolve({ status, devices: [{ serialNumber: 'KNOWN', name: 'Kitchen', type: 'Thermostat' }] });
    await flow.ready;
    assert.deepEqual(flow.config.devices, [], 'opening a manual editor must not stage an empty override');
    assert.equal(flow.get('save-status').textContent, '');
    if (status !== 'failed') {
      assert.equal(flow.get('devices-list').children.length, 0, 'inventory retires the untouched manual editor');
      await flow.get('device-gallery').querySelector('.device-tile').emit();
      let toggle = flow.get('devices-list').querySelector('input');
      toggle.checked = false;
      await toggle.emit('change');
      await setImmediate();
      assert.equal(flow.get('save-status').textContent, '');
      assert.equal(flow.get('native-save').disabled, false);
      await flow.get('native-save').emit();
      assert.equal(flow.persisted.devices.length, 1);
      assert.equal(flow.persisted.devices[0].serialNumber, 'KNOWN');
    } else {
      assert.equal(flow.get('devices-list').children.at(-1).hidden, false, 'failed discovery keeps manual entry available');
    }
  });
}

test('discovery preserves an edited manual override and its missing-serial validation', async () => {
  let pending = Promise.withResolvers();
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    waitForChecks: false,
    discover: async () => pending.promise,
  });
  await setImmediate();
  await flow.get('add-device').emit();
  let row = flow.get('devices-list').children.at(-1);
  let description = row
    .querySelectorAll('.field')
    .find((field) => field['data-option'] === 'name')
    .querySelector('input');
  description.value = 'Unlisted camera';
  await description.emit('input');
  pending.resolve({ status: 'success', devices: [{ serialNumber: 'KNOWN', name: 'Kitchen', type: 'Thermostat' }] });
  await flow.ready;
  assert.deepEqual(flow.config.devices, [{ serialNumber: '', name: 'Unlisted camera' }]);
  assert.equal(flow.get('devices-list').children[0].hidden, false);
  assert.match(flow.get('save-status').textContent, /serial number/);
  assert.equal(flow.get('native-save').disabled, true);
  await flow.get('review-setting').emit();
  let serial = flow
    .get('devices-list')
    .children[0].querySelectorAll('.field')
    .find((field) => field['data-option'] === 'serialNumber')
    .querySelector('input');
  assert.deepEqual(serial.focusOptions, { preventScroll: true });
  serial.value = 'MANUAL';
  await serial.emit('input');
  await setImmediate();
  assert.equal(flow.get('save-status').textContent, '');
  assert.equal(flow.get('native-save').disabled, false);
});

for (let status of ['success', 'partial', 'failed']) {
  test('untouched manual home editor retires after discovery without a stale warning: ' + status, async () => {
    let pending = Promise.withResolvers();
    let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      waitForChecks: false,
      discover: async () => pending.promise,
    });
    await setImmediate();
    await flow.get('add-home').emit();
    assert.equal(flow.get('homes-list').querySelector('.override-row').hidden, false);
    pending.resolve({ status, homes: [{ name: 'Lawson' }], devices: [] });
    await flow.ready;
    assert.deepEqual(flow.config.homes ?? [], [], 'opening an editor must not leave a blank home in the configuration');
    assert.equal(flow.get('save-status').textContent, '');
    if (status === 'failed') {
      assert.equal(flow.get('homes-list').querySelector('.override-row').hidden, false);
    } else {
      assert.equal(flow.get('homes-list').querySelector('.override-row'), null);
      await flow.get('home-gallery').querySelector('.device-tile').emit();
      let toggle = flow.get('homes-list').querySelector('input');
      toggle.checked = false;
      await toggle.emit('change');
      assert.equal(flow.get('homes-list').querySelector('.override-row').hidden, false);
      await flow.get('tab-devices').emit();
      await setImmediate();
      assert.equal(flow.get('save-status').textContent, '');
      assert.equal(flow.get('native-save').disabled, false);
      await flow.get('native-save').emit();
      assert.deepEqual(flow.persisted.homes, [{ name: 'Lawson', exclude: true }]);
    }
  });
}

for (let edit of ['weather', 'elevation', 'invalid-elevation', 'name']) {
  test('discovery preserves manual home edits: ' + edit, async () => {
    let pending = Promise.withResolvers();
    let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      waitForChecks: false,
      discover: async () => pending.promise,
    });
    await setImmediate();
    await flow.get('add-home').emit();
    let key = edit === 'invalid-elevation' ? 'elevation' : edit;
    let input = flow
      .get('homes-list')
      .querySelectorAll('.field')
      .find((field) => field['data-option'] === key)
      .querySelector('input');
    if (edit === 'weather') {
      input.checked = true;
      await input.emit('change');
    } else {
      input.value = edit === 'name' ? 'Other home' : edit === 'elevation' ? '600' : '1.5';
      if (edit === 'invalid-elevation') {
        input.validity = { valid: false };
      }
      await input.emit('input');
    }
    pending.resolve({ status: 'success', homes: [{ name: 'Lawson' }], devices: [] });
    await flow.ready;
    let row = flow.get('homes-list').querySelector('.override-row');
    assert.equal(row.hidden, false);
    if (edit === 'name') {
      assert.deepEqual(flow.config.homes, [{ name: 'Other home' }]);
      assert.equal(flow.get('save-status').textContent, '');
    } else if (edit === 'invalid-elevation') {
      let restored = row
        .querySelectorAll('.field')
        .find((field) => field['data-option'] === 'elevation')
        .querySelector('input');
      assert.equal(restored.value, '1.5');
      assert.equal(restored.validity.valid, false);
      assert.equal(flow.get('native-save').disabled, true);
      await row.querySelector('.override-actions').querySelector('button').emit();
      assert.equal(flow.get('save-status').textContent, '');
    } else {
      assert.equal(flow.config.homes[0][key], edit === 'weather' ? true : 600);
      assert.match(flow.get('save-status').textContent, /home names/);
    }
  });
}

function ffmpegFields(flow) {
  let rows = flow.get('options-fields').querySelectorAll('.setting-row');
  let path = rows.find((row) => row['data-option'] === 'ffmpegPath');
  return {
    path: path.querySelector('input'),
    check: path.querySelector('button'),
    message: path.querySelector('.ffmpeg-check-status'),
    hardware: rows.find((row) => row['data-option'] === 'ffmpegHWAccel').querySelector('input'),
  };
}

for (let scope of ['options-fields', 'devices-list']) {
  test('enabling HKSV3 turns on hardware acceleration only in ' + scope + ' and respects a later opt-out', async () => {
    let discover = async () => ({ status: 'success', devices: [{ serialNumber: 'CAMERA', name: 'Front', type: 'Camera' }] });
    let cameraSupport = async () => true;
    let flow = await deviceSettings(discover, [{ serialNumber: 'CAMERA', ffmpegHWAccel: false }], undefined, {
      cameraSupport, options: { ffmpegHWAccel: false },
    });
    let input = (key) => flow.get(scope).querySelectorAll('.setting-row').find((row) => row['data-option'] === key).querySelector('input');
    await flow.get('discover-devices').emit();
    await openDevice(flow);
    assert.equal(input('ffmpegHWAccel').checked, false);
    let modern = input('modernCamera');
    modern.checked = true;
    await modern.emit('change');
    await setImmediate();
    assert.equal(input('ffmpegHWAccel').checked, true);
    assert.equal(flow.config.options.ffmpegHWAccel, scope === 'options-fields');
    assert.equal(flow.config.devices[0].ffmpegHWAccel, scope === 'devices-list');
    let hardware = input('ffmpegHWAccel');
    hardware.checked = false;
    await hardware.emit('change');
    await flow.get('native-save').emit();
    flow = await deviceSettings(discover, flow.persisted.devices, undefined, { cameraSupport, options: flow.persisted.options });
    await flow.get('discover-devices').emit();
    await openDevice(flow);
    assert.equal(input('modernCamera').checked, true);
    assert.equal(input('ffmpegHWAccel').checked, false);
  });
}

test('HKSV3 leaves hardware off when FFmpeg has no HEVC hardware encoder', async () => {
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [] }),
    [],
    async () => ({ status: 'ready', version: '8.0', hardware: true, hardwareHEVC: false }),
    { cameraSupport: async () => true, options: { ffmpegHWAccel: false } },
  );
  let fields = ffmpegFields(flow);
  await fields.check.emit();
  let modern = flow.get('options-fields').querySelectorAll('.setting-row').find((row) => row['data-option'] === 'modernCamera');
  modern.querySelector('input').checked = true;
  await modern.querySelector('input').emit('change');
  await setImmediate();
  assert.equal(fields.hardware.disabled, true);
  assert.equal(fields.hardware.checked, false);
  assert.equal(flow.config.options.ffmpegHWAccel, false);
});

test('FFmpeg UI follows the effective codec when only HEVC hardware is available', async () => {
  let flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'CAMERA', name: 'Front', type: 'Camera' }] }),
    [{ serialNumber: 'CAMERA', modernCamera: false, ffmpegHWAccel: true }],
    async () => ({ status: 'ready', version: '8.0', hardware: false, hardwareHEVC: true }),
    { cameraSupport: async () => true, options: { modernCamera: true } },
  );
  await flow.get('discover-devices').emit();
  await openDevice(flow);
  let fields = ffmpegFields(flow);
  let rows = flow.get('devices-list').querySelectorAll('.setting-row');
  let camera = rows.find((row) => row['data-option'] === 'ffmpegHWAccel').querySelector('input');
  let modern = rows.find((row) => row['data-option'] === 'modernCamera').querySelector('input');
  await fields.check.emit();
  assert.deepEqual(flow.requests.at(-1), { route: '/ffmpeg/check', payload: { path: '', hevc: true } });
  assert.equal(fields.hardware.disabled, false);
  assert.equal(camera.disabled, true);
  modern.checked = true;
  await modern.emit('change');
  await setImmediate();
  assert.equal(camera.disabled, false);
  assert.equal(flow.config.devices[0].ffmpegHWAccel, true);
});

for (let hardware of [false, true]) {
  test('FFmpeg UI applies verified hardware availability globally and per camera without changing preferences: ' + hardware, async () => {
    let flow = await deviceSettings(
      async () => ({ status: 'success', devices: [{ serialNumber: 'CAMERA', name: 'Front', type: 'Camera' }] }),
      [{ serialNumber: 'CAMERA', ffmpegHWAccel: true }],
      async () => ({ status: 'ready', version: '8.0', hardware }),
      { options: { ffmpegHWAccel: true } },
    );
    await flow.get('discover-devices').emit();
    await flow.get('device-gallery').querySelector('.device-tile').emit();
    let camera = () =>
      flow
        .get('devices-list')
        .querySelectorAll('.setting-row')
        .find((row) => row['data-option'] === 'ffmpegHWAccel')
        .querySelector('input');
    let fields = ffmpegFields(flow);
    assert.equal(
      flow.requests.some((request) => request.route === '/ffmpeg/check'),
      false,
      'opening settings does not probe FFmpeg',
    );
    assert.equal(fields.hardware.disabled, false);
    let before = structuredClone(flow.config);
    await fields.check.emit();
    assert.deepEqual(flow.requests.at(-1), { route: '/ffmpeg/check', payload: { path: '' } });
    assert.equal(fields.message.textContent, 'FFmpeg 8.0 is ready');
    assert.equal(fields.check['data-connection-state'], 'success');
    assert.equal(fields.hardware.disabled, hardware === false);
    assert.equal(camera().disabled, hardware === false);
    assert.equal(fields.hardware.checked, true);
    assert.equal(camera().checked, true);
    await flow.get('device-gallery').querySelector('.device-tile').emit();
    await flow.get('device-gallery').querySelector('.device-tile').emit();
    assert.equal(camera().disabled, hardware === false, 'reopened camera editors use the current probe result');
    assert.deepEqual(flow.config, before, 'a capability check does not rewrite configuration');
    if (hardware === false) {
      fields.hardware.checked = false;
      await fields.hardware.emit('change');
      assert.deepEqual(flow.config, before, 'disabled controls cannot erase a saved preference');
    }
    fields.path.value = '/other/ffmpeg';
    await fields.path.emit('input');
    assert.equal(fields.message.hidden, true);
    assert.equal(fields.check['data-connection-state'], 'idle');
    assert.equal(fields.hardware.disabled, false);
    assert.equal(camera().disabled, false);
    // Newly opened camera controls also pick up the current availability state.
    await flow.get('device-gallery').querySelector('.device-tile').emit();
    await flow.get('device-gallery').querySelector('.device-tile').emit();
    assert.equal(camera().disabled, false);
  });
}

for (let result of [
  { status: 'unavailable' },
  { status: 'unsupported', version: '7.1', requiredVersion: '8.0', missing: [] },
  { status: 'unsupported', version: '8.0', requiredVersion: '8.0', missing: ['libfdk_aac encoder'] },
  { status: 'timeout' },
  { status: 'failed' },
]) {
  test('FFmpeg UI explains failed checks without treating hardware as unavailable: ' + JSON.stringify(result), async () => {
    let flow = await deviceSettings(
      async () => ({ status: 'failed', devices: [] }),
      [],
      async () => result,
    );
    let fields = ffmpegFields(flow);
    await fields.check.emit();
    assert.equal(fields.message.hidden, false);
    assert.match(fields.message.className, /ffmpeg-check-error/);
    assert.equal(fields.check['data-connection-state'], result.status === 'timeout' ? 'timeout' : 'failed');
    assert.equal(fields.hardware.disabled, false);
    assert.equal(fields.check.disabled, false);
    if (result.status === 'unsupported') {
      assert.match(fields.message.textContent, result.version === '7.1' ? /8\.0 or newer/ : /libfdk_aac encoder/);
    }
    assert.equal(Object.hasOwn(flow.config.options, 'ffmpegHWAccel'), false);
  });
}

test('FFmpeg UI rejects overlapping checks and ignores a reply for an edited path', async () => {
  let pending = Promise.withResolvers();
  let flow = await deviceSettings(
    async () => ({ status: 'failed', devices: [] }),
    [],
    async (route) => (route === '/ffmpeg/check' ? pending.promise : { status: 'success' }),
    { options: { ffmpegPath: '/old/ffmpeg', ffmpegHWAccel: true } },
  );
  let fields = ffmpegFields(flow);
  let checking = fields.check.emit();
  await fields.check.emit();
  assert.equal(fields.check.disabled, true);
  assert.equal(fields.check['data-connection-state'], 'pending');
  assert.equal(fields.check['aria-busy'], 'true');
  assert.equal(flow.requests.filter((request) => request.route === '/ffmpeg/check').length, 1);
  fields.path.value = '/new/ffmpeg';
  await fields.path.emit('input');
  pending.resolve({ status: 'ready', version: '8.0', hardware: false });
  await checking;
  assert.equal(fields.message.hidden, true);
  assert.equal(fields.hardware.disabled, false);
  assert.equal(fields.hardware.checked, true);
  assert.equal(fields.check.disabled, false);
});

test('FFmpeg UI reports IPC failures without exposing backend errors', async () => {
  let flow = await deviceSettings(
    async () => ({ status: 'failed', devices: [] }),
    [],
    async (route) => {
      if (route === '/ffmpeg/check') {
        throw new Error('private-process-error');
      }
      return { status: 'success' };
    },
  );
  let fields = ffmpegFields(flow);
  await fields.check.emit();
  assert.equal(fields.message.textContent, 'Unable to check FFmpeg — try again');
  assert.equal(fields.hardware.disabled, false);
  assert.equal(fields.check.disabled, false);
});

for (let result of ['success', 'failed', 'timeout']) {
  test('closing settings retires an explicit account check without late UI changes: ' + result, async () => {
    let pending = Promise.withResolvers();
    let flow = await deviceSettings(
      async () => ({ status: 'success', devices: [] }),
      [],
      () => pending.promise,
      { accounts: [{ name: 'Disabled', type: 'nest', access_token: 'fabricated-nest', exclude: true }] },
    );
    await accountTile(flow.get, 0).emit();
    let editor = flow.get('manual-account-editor');
    let checking = editor.querySelector('.account-check').emit();
    let feedback = editor.querySelector('.connection-feedback');
    let before = structuredClone(flow.config);
    await flow.get('native-close').emit();
    let badge = accountTile(flow.get, 0).querySelector('.device-art')['data-badge'];
    let message = feedback.textContent;
    pending.resolve({
      status: result,
      discoveryStatus: 'success',
      devices: [{ serialNumber: 'LATE', name: 'Late camera', type: 'Camera' }],
      homes: [{ name: 'Late home' }],
    });
    await checking;
    assert.equal(accountTile(flow.get, 0).querySelector('.device-art')['data-badge'], badge);
    assert.equal(feedback.textContent, message);
    assert.equal(flow.get('device-gallery').children.length, 0);
    assert.equal(flow.get('home-gallery').children.length, 0);
    assert.deepEqual(flow.config, before);
  });
}

test('wizard verification becomes an account badge only after staging succeeds and survives a retry', async () => {
  let rejectStage = true;
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    accounts: [],
    stage: async () => {
      if (rejectStage === true) {
        throw new Error('fabricated staging failure');
      }
    },
  });
  flow.get('google-home-refresh').value = 'fabricated-first-account-refresh';
  await flow.get('connect').emit();
  await flow.get('use-account').emit();
  assert.deepEqual(flow.config.accounts, []);
  assert.equal(flow.get('account-gallery').children.length, 0);
  assert.equal(flow.get('connection-panel').hidden, false);
  assert.match(flow.get('connection-status').textContent, /Unable to update/);
  assert.equal(flow.requests.length, 1);
  rejectStage = false;
  await flow.get('use-account').emit();
  await setImmediate();
  assert.equal(flow.config.accounts.length, 1);
  assert.equal(accountTile(flow.get, 0).querySelector('.device-art')['data-badge'], 'success');
  assert.equal(flow.requests.length, 2, 'only successful staging starts discovery');
  assert.equal(flow.requests[1].route, '/accounts/discover');
  assert.equal(flow.persisted, undefined, 'Homebridge still owns the final Save');
});

test('adding a checked account discovers only the new account and preserves existing verification', async () => {
  let flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), []);
  assert.equal(accountTile(flow.get, 0).querySelector('.device-art')['data-badge'], 'success');
  await flow.get('open-connection').emit();
  flow.get('google-home-refresh').value = 'fabricated-added-account-refresh';
  await flow.get('connect').emit();
  let requests = flow.requests.length;
  await flow.get('use-account').emit();
  await setImmediate();
  assert.equal(flow.config.accounts.length, 3);
  for (let index of [0, 2]) {
    assert.equal(accountTile(flow.get, index).querySelector('.device-art')['data-badge'], 'success');
  }
  assert.equal(flow.requests.length, requests + 1);
  assert.equal(flow.requests.at(-1).route, '/accounts/discover');
  assert.equal(flow.requests.at(-1).payload.refreshToken, 'fabricated-added-account-refresh');
});

// Home overrides affect inherited settings. Physical device matching uses the serial
// even when the home is missing, renamed or excluded.
for (let homes of [undefined, [], [{ name: 'Previous house' }], [{ name: 'House', exclude: true }]]) {
  for (let devices of [[], [{ serialNumber: ' thermo123 ', exclude: true }]]) {
    let title = 'thermostat gallery with homes ' + JSON.stringify(homes) + ' and ' + devices.length + ' saved devices';
    test(title, async () => {
      let result = { status: 'success', homes: [], devices: [{ serialNumber: 'THERMO123', type: 'Thermostat', name: 'Kitchen' }] };
      let flow = await deviceSettings(async () => result, devices, undefined, { homes, discover: async () => result });
      let gallery = flow.get('device-gallery');
      assert.equal(gallery.querySelector('.device-tile-name').textContent, 'Kitchen');
      assert.equal(gallery.querySelector('h3').textContent, 'Other devices');
      assert.equal(flow.get('unmatched-overrides').hidden, true);
      result = { status: 'partial', homes: [{ name: 'House' }], devices: [{ ...result.devices[0], homeName: 'House' }] };
      await flow.get('discover-devices').emit();
      assert.equal(gallery.querySelector('h3').textContent, 'House');
      assert.equal(gallery.querySelectorAll('.device-tile').length, 1);
      assert.equal(flow.get('unmatched-overrides').hidden, true);
      assert.deepEqual(flow.config.devices, devices);
      assert.deepEqual(flow.config.homes, homes);
    });
  }
}

test('only a complete empty refresh moves an existing thermostat override to unmatched', async () => {
  let result = {
    status: 'success',
    homes: [{ name: 'House' }],
    devices: [{ serialNumber: 'THERMO123', type: 'Thermostat', name: 'Kitchen' }],
  };
  let flow = await deviceSettings(async () => result, [{ serialNumber: 'THERMO123' }], undefined, { discover: async () => result });
  for (let status of ['partial', 'failed', 'success']) {
    result = { status, homes: [{ name: 'House' }], devices: [] };
    await flow.get('discover-devices').emit();
    assert.equal(flow.get('unmatched-overrides').hidden, status !== 'success');
    assert.equal(flow.get('device-gallery').querySelectorAll('.device-tile').length, status === 'success' ? 0 : 1);
  }
});

for (let secondary of [false, true]) {
  test('successful login with failed inventory and a saved thermostat, second account=' + secondary, async () => {
    let accounts = [{ name: 'Primary', type: 'googlehome', useHomeGraph: true, refreshToken: 'fabricated-primary' }];
    if (secondary === true) {
      accounts.push({ name: 'Secondary', type: 'googlehome', useHomeGraph: true, refreshToken: 'fabricated-secondary' });
    }
    let flow = await deviceSettings(
      undefined,
      [{ serialNumber: 'THERMO123' }],
      async (route, payload) => ({
        status: 'success',
        discoveryStatus: payload.name === 'Primary' ? 'failed' : 'success',
        homes: payload.name === 'Primary' ? [] : [{ name: 'Other' }],
        devices: [],
      }),
      { accounts },
    );
    assert.equal(flow.get('unmatched-overrides').hidden, secondary === false);
    assert.equal(flow.get('unmatched-gallery').querySelectorAll('.device-tile').length, secondary === true ? 1 : 0);
    assert.equal(flow.get('device-gallery').querySelectorAll('.device-tile').length, 0);
    assert.deepEqual(flow.config.devices, [{ serialNumber: 'THERMO123' }]);
  });
}
