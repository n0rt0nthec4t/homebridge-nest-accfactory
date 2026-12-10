// Fabricated credentials exercise draft preservation, review and cancellation without network access.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { ACCOUNT_TYPE } from '../src/consts.js';
import { ACCOUNT_TYPE as UI_ACCOUNT_TYPE } from '../homebridge-ui/public/constants.js';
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
  const controls = await startSetup(homebridge, document);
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
    for (const child of children) {
      if (child.parentElement !== undefined) {
        child.parentElement.children = child.parentElement.children.filter((item) => item !== child);
      }
      child.parentElement = this;
      this.children.push(child);
    }
  }

  get previousElementSibling() {
    const siblings = this.parentElement?.children ?? [];
    return siblings[siblings.indexOf(this) - 1] ?? null;
  }

  after(child) {
    if (child.parentElement !== undefined) {
      child.parentElement.children = child.parentElement.children.filter((item) => item !== child);
    }
    const siblings = this.parentElement.children;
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
    const matches = (item) =>
      selector.split(',').includes(item.tag) === true ||
      (selector.startsWith('.') === true && item.className?.split(' ').includes(selector.slice(1)) === true);
    return this.children.flatMap((child) => [...(matches(child) === true ? [child] : []), ...child.querySelectorAll(selector)]);
  }
}
// Model Homebridge's footer outside the plugin document. SDK calls only gate
// its Save; the host alone persists, closes and handles failed saves.
function nativeFooter(document, persist) {
  const save = new SettingsElement();
  save.disabled = true;
  const close = new SettingsElement();
  const events = new Map();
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
  const entry = [...get('accounts-list').children].find((entry) => entry.hidden === false);
  await entry.querySelector('.close-account-settings').emit();
  await setImmediate();
}

// Tile order is visual; locate a saved account through its current display name.
function accountTile(get, index) {
  const row = [...get('accounts-list').querySelectorAll('.account-row')].find((row) => row.id === 'account-' + index);
  return [...get('account-gallery').querySelectorAll('.device-tile')].find(
    (tile) => tile.querySelector('.device-tile-name').textContent === row.querySelector('.account-name').textContent,
  );
}

test('settings host checks both account types and edits Nest credentials using the release schema', async () => {
  const { readFile } = await import('node:fs/promises');
  const { startSettings } = await import('../homebridge-ui/public/app.js');
  const schema = JSON.parse(await readFile(new URL('../config.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.customUi, true, 'Homebridge must be instructed to load the custom settings UI');
  const markup = await readFile(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8');
  const markupIds = new Set([...markup.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
  const defaults = markup.match(/<details id="device-tools"[\s\S]*?<\/details>/)?.[0];
  assert.match(defaults, /<summary id="global-defaults-heading">Global defaults<\/summary>/);
  assert.doesNotMatch(defaults, /id="device-picker-field"|id="add-device"|More device settings/);
  assert.match(markup, /<\/details>\s*<div id="device-picker-field"/);
  assert.equal(markupIds.has('connection-review'), false);
  assert.ok(markup.indexOf('id="account-name"') < markup.indexOf('id="google-home-refresh"'));
  assert.ok(markup.indexOf('id="access-token"') < markup.indexOf('id="field-test"'));
  assert.ok(markup.indexOf('id="field-test"') < markup.indexOf('id="connection-status"'));
  let elements = new Map();
  let document = {
    getElementById: (id) => {
      if (elements.has(id) !== true) {
        const dynamic = [...elements.values()]
          .flatMap((root) => root.querySelectorAll('button,input,select'))
          .find((item) => item.id === id);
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
  const footer = nativeFooter(document, async () => {
    await bridge.savePluginConfig();
    bridge.closeSettings();
  });
  const get = footer.get;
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
      requests.push({ route, payload });
      return deferredCheck ?? { status: checkedStatus };
    },
  };
  // Find cards by their configured identity regardless of grouping/order.
  const cards = () => {
    const rows = get('accounts-list').querySelectorAll('.account-row');
    return current[0].accounts.map((account, index) => rows.find((row) => row.id === 'account-' + index));
  };
  await startSettings(bridge, document);
  // Editing each supported account type keeps its credential form and saved type.
  for (let index = 0; index < current[0].accounts.length; index++) {
    const before = structuredClone(current[0].accounts[index]);
    const edit = accountTile(get, index);
    await edit.handlers.get('click')({ currentTarget: edit });
    const editor = get('manual-account-editor');
    assert.equal(editor.parentElement, cards()[index], 'editor opens inside the account card');
    assert.equal(editor.scrollCalls ?? 0, 0);
    assert.equal(editor.querySelector('input').focusOptions, undefined, 'opening a tile does not take keyboard focus');
    assert.equal(cards()[index].querySelector('.account-name').textContent, before.name);
    assert.deepEqual(
      cards()
        [index].querySelectorAll('button')
        .map((entry) => entry.textContent),
      ['Check connection'],
    );
    assert.equal(get('accounts-list').inert === true, false, 'editor must remain interactive');
    assert.equal(cards()[index].inert, false);
    assert.equal(editor.querySelectorAll('select').length, 0);
    const instructions = editor.querySelector('a');
    assert.equal(
      instructions.href.split('#')[1],
      { google: 'google-account', nest: 'nest-account', googlehome: 'google-home-account' }[before.type],
    );
    assert.equal(instructions.rel, 'noopener noreferrer');
    assert.equal(
      editor.querySelectorAll('label').some((entry) => entry.textContent === 'Account type'),
      false,
    );
    const credentialLabel = { google: 'Cookie', nest: 'Access Token', googlehome: 'Refresh token' }[before.type];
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
    const restoredEdit = accountTile(get, index);
    assert.equal(restoredEdit.scrollCalls ?? 0, 0);
    assert.deepEqual(restoredEdit.focusOptions, { preventScroll: true });
    assert.equal(cards()[index].querySelector('.account-name').textContent, before.name);

    const reopen = accountTile(get, index);
    await reopen.handlers.get('click')({ currentTarget: reopen });
    const name = editor.querySelectorAll('input')[0];
    name.value = before.name + ' renamed';
    await name.handlers.get('change')();
    await collapseAccount(get);
    assert.equal(current[0].accounts[index].name, before.name + ' renamed');
    await accountTile(get, index).emit();
    const restoreName = editor.querySelector('input');
    restoreName.value = before.name;
    await restoreName.emit('input');
    await collapseAccount(get);
    assert.equal(cards()[index].querySelector('.account-name').textContent, before.name);
    assert.equal(editor.scrollCalls ?? 0, 0);
    const cancelledEdit = accountTile(get, index);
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
    requests.filter((request) => request.route === '/accounts/test').map((request) => request.payload.type),
    ['google', 'nest'],
  );
  assert.equal(
    requests.every((request) => ['/accounts/test', '/devices/discover'].includes(request.route)),
    true,
  );
  assert.equal(cards().length, 3);
  for (const card of cards()) {
    assert.deepEqual(
      card.querySelectorAll('button').map((button) => button.textContent),
      ['Check connection'],
    );
  }
  assert.deepEqual(
    cards().map((card) => card.querySelector('input').checked),
    [true, true, false],
  );
  assert.equal(cards()[2].querySelector('input').role, 'switch');

  assert.equal(cards()[2].querySelector('.account-status').title, 'Not checked');
  for (let card of cards().slice(0, 2)) {
    const status = card.querySelector('.account-status');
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
    const check = cards()[2]
      .querySelectorAll('button')
      .find((button) => button.textContent === 'Check connection');
    await check.handlers.get('click')();
    assert.deepEqual(requests.at(-1).payload, {
      type: 'googlehome',
      useHomeGraph: false,
      refreshToken: 'fabricated-sso-token',
      deviceId: '11111111-2222-3333-4444-555555555555',
      fieldTest: false,
    });
    const status = cards()[2].querySelector('.account-status');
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
  const beforeToggle = structuredClone(current[0].accounts[2]);
  const requestCount = requests.length;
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
    const check = cards()[1]
      .querySelectorAll('button')
      .find((button) => button.textContent === 'Check connection');
    await check.handlers.get('click')();
    const text = cards()[1].querySelector('.account-status');
    assert.equal(text.className.includes(status === 'timeout' ? 'account-warning' : 'account-error'), true);
    assert.equal(text.className.includes('text-success'), false);
  }
  const pending = Promise.withResolvers();
  deferredCheck = pending.promise;
  const check = cards()[1]
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Check connection');
  const checking = check.handlers.get('click')();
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
  const excludedBeforeEdit = current[0].accounts[1].exclude;
  pending.resolve({ status: 'success' });
  await checking;
  const editor = get('manual-account-editor');
  assert.equal(editor.parentElement, cards()[1], 'redrawing preserves the open editor inside the card');
  const label = editor.querySelectorAll('label').find((entry) => entry.textContent === 'Access Token');
  const input = editor.querySelectorAll('input').find((entry) => entry.id === label.htmlFor);
  input.value = 'replacement-nest-token';
  await input.handlers.get('change')();
  await collapseAccount(get);
  pending.resolve({ status: 'success' });
  await checking;
  const status = cards()[1].querySelector('.account-status');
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
    const card = get('accounts-list').querySelectorAll('.account-entry')[0];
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

for (const changedField of ['refreshToken', 'deviceId', undefined]) {
  test('removed account checks cannot attach to a replacement: ' + (changedField ?? 'same credentials'), async () => {
    const { readFile } = await import('node:fs/promises');
    const { startSettings } = await import('../homebridge-ui/public/app.js');
    const schema = JSON.parse(await readFile(new URL('../config.schema.json', import.meta.url), 'utf8'));
    const elements = new Map();
    const get = (id) => {
      const dynamic = [...elements.values()].flatMap((root) => root.querySelectorAll('button,input,select')).find((item) => item.id === id);
      if (dynamic !== undefined) {
        return dynamic;
      }
      if (elements.has(id) !== true) {
        elements.set(id, new SettingsElement());
      }
      return elements.get(id);
    };
    const document = {
      getElementById: get,
      createElement: (tag) => Object.assign(new SettingsElement(), { tag }),
      defaultView: { requestAnimationFrame: (callback) => callback() },
    };
    get('manual-account-editor').hidden = true;
    const first = { name: 'A', type: 'googlehome', refreshToken: 'fabricated-refresh', deviceId: 'fixture-device', exclude: true };
    const second = { ...first, name: 'B', ...(changedField !== undefined ? { [changedField]: 'fabricated-replacement' } : {}) };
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
        request: () => {
          requests += 1;
          return new Promise((resolve) => {
            finishCheck = resolve;
          });
        },
      },
      document,
    );
    const entries = () => get('accounts-list').querySelectorAll('.account-entry');
    const button = (entry, label) => entry.querySelectorAll('button').find((item) => item.textContent === label);
    const pending = button(entries()[0], 'Check connection').handlers.get('click')();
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

for (let status of ['failed', 'timeout', 'unexpected']) {
  test('guided connection never stages failed or unknown check status: ' + status, async () => {
    const flow = await ui(async () => ({ status }));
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
  const { readFile } = await import('node:fs/promises');
  const markup = await readFile(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8');
  assert.equal(markup.includes('id="account-target"'), false);
  const flow = await ui();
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
  const flow = await ui();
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
  for (const value of [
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
  const original = { name: 'Home', type: 'googlehome', ...homeCredentials, exclude: true, advanced: 1, useHomeGraph: true };
  const before = [{ platform: 'NestAccfactory', accounts: [original], options: { debug: true } }];
  const next = stageAccount(before, {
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
  const flow = await ui();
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
  const pending = Promise.withResolvers();
  const flow = await ui(() => pending.promise);
  await flow.get('open-connection').emit();
  flow.get('google-home-refresh').value = homeCredentials.refreshToken;
  flow.get('google-home-device').value = homeCredentials.deviceId;
  const checking = flow.get('connect').emit();
  await flow.get('cancel-connection').emit();
  pending.resolve({ status: 'success' });
  await checking;
  await flow.get('use-account').emit();
  assert.equal(flow.updates.length, 0);
  assert.equal(flow.get('google-home-refresh').value, '');
});

test('one Connect Account selector switches every supported type and rejects unknown types', async () => {
  const { readFile } = await import('node:fs/promises');
  const markup = await readFile(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8');
  assert.equal(markup.includes('Manual setup'), false);
  assert.equal(markup.includes('open-google-home'), false);
  assert.equal([...markup.matchAll(/id="open-connection"/g)].length, 1);
  const flow = await ui();
  await flow.get('open-connection').emit();
  assert.deepEqual(
    flow.get('account-type').children.map((option) => option.value),
    ['googlehome', 'google', 'nest'],
  );
  assert.equal(flow.get('account-type').disabled, false);
  assert.equal(flow.get('account-type').value, 'googlehome');
  assert.equal(flow.get('account-name').value, 'Google Home');
  for (const type of ['google', 'nest', 'googlehome']) {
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
  const flow = await ui();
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
    const original = { name: 'Home', type: 'googlehome', ...homeCredentials, useHomeGraph };
    const flow = await ui(undefined, [{ platform: 'NestAccfactory', accounts: [original] }]);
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

for (const [type, field, initial] of [
  ['google', 'cookie', { issueToken: 'https://accounts.google.com/token', cookie: 'fabricated-cookie' }],
  ['nest', 'access_token', { access_token: 'fabricated-nest' }],
  ['googlehome', 'refreshToken', { refreshToken: 'fabricated-home', useHomeGraph: true }],
]) {
  test('inline ' + type + ' checks staged credentials and rejects superseded verification', async () => {
    const { readFile } = await import('node:fs/promises');
    const { startSettings } = await import('../homebridge-ui/public/app.js');
    const schema = JSON.parse(await readFile(new URL('../config.schema.json', import.meta.url), 'utf8'));
    const elements = new Map();
    const get = (id) => {
      const dynamic = [...elements.values()].flatMap((root) => root.querySelectorAll('button,input,select')).find((item) => item.id === id);
      if (dynamic !== undefined) {
        return dynamic;
      }
      if (elements.has(id) !== true) {
        elements.set(id, new SettingsElement());
      }
      return elements.get(id);
    };
    const document = {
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
    token.value = 'fabricated-edited';
    await token.handlers.get('change')();
    let check = editor.querySelector('.account-check');
    await check.handlers.get('click')();
    assert.equal(requests.at(-1).route, '/accounts/test');
    assert.equal(requests.at(-1).payload[field], 'fabricated-edited');
    assert.equal(requests.at(-1).payload.type, type);
    if (type === 'googlehome') {
      assert.equal(requests.at(-1).payload.useHomeGraph, true);
    }
    assert.equal(configs[0].accounts[0][field], 'fabricated-edited', 'editing stages the input independently of checking');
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
    for (const status of ['failed', 'timeout']) {
      reply = { status };
      await check.handlers.get('click')();
      assert.equal(check['data-connection-state'], status);
      const feedback = editor.querySelector('.account-status');
      assert.equal(feedback.className.includes(status === 'timeout' ? 'account-warning' : 'account-error'), true);
      assert.equal(feedback.className.includes('text-danger'), status === 'failed');
    }
    const pending = Promise.withResolvers();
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

    const cancelled = Promise.withResolvers();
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

for (const changed of ['google-home-refresh', 'google-home-device', 'field-test', 'use-homegraph']) {
  test('Add invalidates the connection check when changing ' + changed, async () => {
    let deferred = undefined;
    const flow = await ui(() => deferred?.promise ?? { status: 'success' });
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
    const checking = flow.get('connect').emit();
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
  const flow = await ui();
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
  const { readFile } = await import('node:fs/promises');
  const markup = await readFile(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8');
  for (const id of ['issue-token', 'account-cookie', 'access-token', 'google-home-refresh']) {
    const input = markup.match(new RegExp('<input id="' + id + '"[^>]*>'))?.[0];
    assert.match(input, /type="text"/);
    assert.match(input, /autocomplete="off"/);
    assert.match(input, /spellcheck="false"/);
  }
});

test('Connect Account opens from the disclosure heading without toggling it', async () => {
  const flow = await ui();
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
  const { readFile } = await import('node:fs/promises');
  const { startSettings } = await import('../homebridge-ui/public/app.js');
  const schema = JSON.parse(await readFile(new URL('../config.schema.json', import.meta.url), 'utf8'));
  const layout = {
    matches: false,
    addEventListener(type, handler) {
      this.changed = handler;
    },
    removeEventListener() {},
  };
  const singleColumn = { ...layout };
  const wideLayout = { ...layout };
  const elements = new Map();
  const document = {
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
        const element = new SettingsElement();
        element.id = id;
        elements.set(id, element);
      }
      return elements.get(id);
    },
    createElement: (tag) => {
      const element = new SettingsElement();
      element.tag = tag;
      return element;
    },
    defaultView: {
      requestAnimationFrame: (callback) => callback(),
      matchMedia: (query) => (query === '(max-width: 420px)' ? singleColumn : query === '(min-width: 900px)' ? wideLayout : layout),
    },
  };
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
  const requests = [];
  let persisted = undefined;
  const footer = nativeFooter(document, async () => {
    persisted = structuredClone(config[0]);
  });
  const headerFixture = startup.header?.(document, footer);
  let opening = true;
  const ready = startSettings(
    {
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
        requests.push({ route, payload });
        const checked = (await request?.(route, payload)) ?? { status: 'success' };
        if (
          payload.discover === true &&
          checked.discoveryStatus === undefined &&
          (opening === true || footer.get('discover-devices')['aria-busy'] === 'true')
        ) {
          const inventory =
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
  const opened = ready.then(async () => {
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

test('settings with no accounts open account setup without staging changes and allow cancellation', async () => {
  let stages = 0;
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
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

test('settings with an existing disabled account keep the normal settings view', async () => {
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    accounts: [{ name: 'Disabled', type: 'nest', access_token: 'fabricated-disabled-token', exclude: true }],
  });
  assert.equal(flow.get('settings-form').hidden, false);
  assert.notEqual(flow.get('connection-panel').hidden, false);
  assert.equal(flow.requests.length, 0);
  assert.equal(flow.config.accounts.length, 1);
});

test('device picker preserves serial identity and descriptive names and exposes fields for the discovered type', async () => {
  const flow = await deviceSettings(async () => ({
    status: 'partial',
    devices: [
      {
        serialNumber: 'CAMERA', name: 'Front door', type: 'Doorbell',
        model: 'Doorbell (1st gen, wired)', softwareVersion: '1.2.3',
      },
      { serialNumber: 'THERMOSTAT', name: 'Kitchen', type: 'Thermostat' },
      { serialNumber: 'WEATHER', name: 'Weather', type: 'Weather' },
      { serialNumber: 'BAD', name: 'Invalid', type: 'Unknown' },
    ],
  }));
  assert.equal(
    flow.requests.some((request) => request.route === '/accounts/test' && request.payload.discover === true),
    true,
  );
  assert.equal(flow.get('device-picker-field').hidden, true);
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
  assert.equal(flow.requests.at(-1).payload.discover, true);
  assert.equal(flow.get('device-discovery-status').textContent, 'Discovery may be incomplete.');
  assert.equal(flow.get('device-picker').children.length, 4);
  assert.equal(flow.get('device-picker-field').hidden, false);
  flow.get('device-picker').value = 'CAMERA';
  await flow.get('device-picker').emit('change');
  assert.deepEqual(flow.config.devices, [
    { serialNumber: 'MANUAL', custom: 'preserved' },
    { serialNumber: 'CAMERA', name: 'Front door — Doorbell' },
  ]);
  const rows = flow.get('devices-list').children;
  assert.equal(rows[1].querySelector('.device-model').textContent, 'Doorbell (1st gen, wired)');
  assert.equal(rows[1].querySelector('.device-meta').textContent, 'Serial CAMERA');
  assert.doesNotMatch(rows[1].querySelector('.editor-title').textContent, /1\.2\.3|Software/);
  assert.equal(rows[1].scrollCalls, 1);
  assert.deepEqual(rows[1].scrollOptions, { behavior: 'smooth', block: 'start' });
  assert.equal(
    rows[1].querySelectorAll('input,select').some((input) => input.focusOptions !== undefined),
    false,
  );
  assert.equal(rows[0].scrollCalls ?? 0, 0);
  const labels = (row) => row.querySelectorAll('label').map((label) => label.textContent);
  assert.equal(labels(rows[0]).includes('Doorbell cooldown'), false);
  assert.equal(labels(rows[1]).includes('Doorbell cooldown'), true);
  assert.equal(labels(rows[1]).includes('Motion cooldown'), true);
  assert.equal(labels(rows[1]).includes('Fan duration'), false);
  assert.equal(
    flow.get('device-picker').children.some((option) => option.value === 'CAMERA'),
    false,
  );
  const cooldown = rows[1]
    .querySelectorAll('input')
    .find((input) => input.id === rows[1].querySelectorAll('label').find((label) => label.textContent === 'Doorbell cooldown').htmlFor);
  assert.equal(cooldown.type, 'number');
  assert.equal(cooldown.min, 0);
  assert.equal(cooldown.max, 300);
  assert.equal(cooldown.step, '1');
  cooldown.value = '30';
  await cooldown.emit('input');
  await setImmediate();
  assert.equal(flow.config.devices[1].doorbellCooldown, '30');
  flow.get('device-picker').value = 'THERMOSTAT';
  await flow.get('device-picker').emit('change');
  assert.equal(labels(flow.get('devices-list').children[2]).includes('Fan duration'), true);
  flow.get('device-picker').value = 'WEATHER';
  await flow.get('device-picker').emit('change');
  assert.equal(labels(flow.get('devices-list').children[3]).includes('Motion cooldown'), false);
  assert.equal(flow.get('device-picker-field').hidden, true, 'no choices remain after all discovered devices have overrides');
  assert.equal(flow.config.devices[0].custom, 'preserved');
});

test('discovery failure preserves manual overrides and permits a later retry', async () => {
  let fail = true;
  const flow = await deviceSettings(async () => {
    if (fail === true) {
      throw new Error('private-token');
    }
    return { status: 'success', devices: [] };
  });
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('discover-devices').disabled, false);
  assert.doesNotMatch(flow.get('device-discovery-status').textContent, /private-token/);
  assert.equal(flow.get('device-picker').disabled, true);
  assert.deepEqual(flow.config.devices, [{ serialNumber: 'MANUAL', custom: 'preserved' }]);
  fail = false;
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('device-discovery-status').textContent, 'No homes or devices found.');
  await flow.get('add-device').emit();
  assert.equal(flow.config.devices.length, 1, 'opening a manual editor does not create a blank override');
  const serial = flow.get('devices-list').children.at(-1).querySelectorAll('.field')
    .find((field) => field['data-option'] === 'serialNumber').querySelector('input');
  serial.value = 'ADDED';
  await serial.emit('input');
  await setImmediate();
  assert.equal(flow.config.devices.length, 2, 'entering a serial number creates the manual override');
});

test('account edits retire a pending device inventory rather than applying stale results', async () => {
  const pending = Promise.withResolvers();
  const flow = await deviceSettings(() => pending.promise);
  const result = flow.get('discover-devices').emit();
  const row = flow.get('accounts-list').querySelectorAll('.account-row')[0];
  const edit = accountTile(flow.get, Number(row.id.slice('account-'.length)));
  await edit.handlers.get('click')({ currentTarget: edit });
  const editor = flow.get('manual-account-editor');
  const token = editor.querySelectorAll('input')[1];
  token.value = 'different-refresh';
  await token.emit('input');
  await collapseAccount(flow.get);
  pending.resolve({ status: 'success', devices: [{ serialNumber: 'OLD', name: 'Old', type: 'Camera' }], homes: [{ name: 'Old home' }] });
  await result;
  assert.equal(flow.get('device-discovery-status').textContent, 'Accounts changed. Discover homes and devices again.');
  assert.equal(flow.get('device-picker').disabled, true);
  assert.equal(flow.get('home-picker-field').hidden, true);
  assert.equal(flow.config.devices.length, 1);
});

test('matched device cards replace manual identity fields without rewriting configuration descriptions', async () => {
  const flow = await deviceSettings(async () => ({
    status: 'success',
    devices: [{ serialNumber: 'MANUAL', name: 'Front Door', type: 'Doorbell' }],
  }));
  const manual = flow.get('devices-list').children[0];
  const caption = manual.querySelectorAll('label').find((label) => label.textContent === 'Configuration description (optional)');
  const description = manual.querySelectorAll('input').find((input) => input.id === caption.htmlFor);
  description.value = 'Front door camera';
  await description.emit('input');
  await setImmediate();
  const before = structuredClone(flow.config.devices);
  await flow.get('discover-devices').emit();
  const matched = flow.get('devices-list').children[0];
  assert.equal(matched.querySelector('h4').textContent, 'Front Door');
  assert.equal(matched.querySelector('.device-model').textContent, 'Doorbell', 'missing model falls back to device type');
  assert.equal(matched.querySelector('.device-meta').textContent, 'Serial MANUAL');
  const labels = matched.querySelectorAll('label').map((label) => label.textContent);
  assert.equal(labels.includes('Serial number'), false);
  assert.equal(labels.includes('Name override'), false);
  assert.equal(labels.includes('Configuration description (optional)'), false);
  assert.equal(labels.includes('Doorbell cooldown'), true);
  assert.deepEqual(flow.config.devices, before);
});

test('cooldown rows preserve legacy durations and reject invalid edits alongside accessible switches', async () => {
  const flow = await deviceSettings(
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
  const rows = flow.get('devices-list').children;
  for (const row of rows) {
    for (const setting of row.querySelectorAll('.setting-row')) {
      assert.equal(setting.querySelectorAll('input').length, 1);
      const input = setting.querySelector('input');
      if (input.type === 'checkbox') {
        assert.equal(input.role, 'switch');
      }
    }
  }
  const cooldown = rows[0]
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
  cooldown.value = '';
  await cooldown.emit('input');
  await setImmediate();
  assert.equal(Object.hasOwn(flow.config.devices[0], 'motionCooldown'), false);
  assert.equal(cooldown.placeholder, '30');
});

test('browser duration parsing matches the runtime across legacy formats and invalid values', async () => {
  const { parseDurationToSeconds: browser } = await import('../homebridge-ui/public/duration.js');
  const { parseDurationToSeconds: runtime } = await import('../src/utils.js');
  for (const value of ['1m30s', '2 minutes', '30', 0, '1hr', '1w2d3h4m5s', '-1', '1.5', '', undefined, 'invalid']) {
    const options = { defaultValue: 30, min: 0, max: 300 };
    assert.equal(browser(value, options), runtime(value, options));
  }
});

test('camera live-view override is an optional bounded number and stores a numeric limit', async () => {
  const flow = await deviceSettings(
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
  const rows = flow.get('devices-list').children;
  const caption = rows[0].querySelectorAll('label').find((label) => label.textContent === 'Maximum simultaneous viewers');
  const limit = rows[0].querySelectorAll('input').find((input) => input.id === caption.htmlFor);
  assert.equal(limit.type, 'number');
  assert.equal(limit.min, 1);
  assert.equal(limit.max, 4);
  assert.equal(limit.step, '1');
  assert.equal(limit.value, '');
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

test('thermostat fan duration selects supported presets while external module configuration stays hidden and intact', async () => {
  const flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'THERMOSTAT', name: 'Kitchen', type: 'Thermostat' }] }),
    [{ serialNumber: 'THERMOSTAT', fanDuration: '1h', external: '/private/thermostat-module.js' }],
  );
  await flow.get('discover-devices').emit();
  const row = flow.get('devices-list').children[0];
  const labels = row.querySelectorAll('label');
  assert.equal(
    labels.some((label) => label.textContent === 'External module'),
    false,
  );
  const caption = labels.find((label) => label.textContent === 'Fan duration');
  const fan = row.querySelectorAll('select').find((input) => input.id === caption.htmlFor);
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
  for (const name of [undefined, '', '   ', 'My custom description']) {
    const original = { serialNumber: 'MANUAL', custom: 'preserved', ...(name === undefined ? {} : { name }) };
    const flow = await deviceSettings(
      async () => ({ status: 'success', devices: [{ serialNumber: 'MANUAL', name: 'Front Door', type: 'Doorbell' }] }),
      [original],
    );
    await flow.get('discover-devices').emit();
    assert.deepEqual(flow.config.devices, [original], 'discovery alone must not change the configuration');
    const exclude = flow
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

test('successful discovery shows the picker without a device-count message', async () => {
  const flow = await deviceSettings(async () => ({
    status: 'success',
    devices: [{ serialNumber: 'NEW', name: 'Camera', type: 'Camera' }],
  }));
  assert.equal(flow.get('device-picker-field').hidden, true);
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('device-picker-field').hidden, false);
  assert.equal(flow.get('device-picker').disabled, false);
  assert.equal(flow.get('add-device').hidden, true);
  assert.equal(flow.get('device-discovery-status').textContent, '');
});

test('fan picker shows the effective supported preset without rewriting legacy configuration', async () => {
  const flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'THERMOSTAT', name: 'Kitchen', type: 'Thermostat' }] }),
    [{ serialNumber: 'THERMOSTAT', fanDuration: '17m' }],
  );
  await flow.get('discover-devices').emit();
  const fan = flow.get('devices-list').children[0].querySelectorAll('select').at(-1);
  assert.equal(fan.value, '15');
  assert.equal(flow.config.devices[0].fanDuration, '17m');
});

test('discovery progress stays in the button and busy state clears after completion or failure', async () => {
  for (const failed of [false, true]) {
    const pending = Promise.withResolvers();
    const flow = await deviceSettings(() => pending.promise);
    const action = flow.get('discover-devices');
    const run = action.emit();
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
    assert.equal(action['aria-label'], 'Refresh homes and devices');
    assert.equal(
      flow.get('device-discovery-status').textContent,
      failed === true ? 'Unable to discover homes and devices. Check account connections or add a home or device manually.' : '',
    );
  }
});

test('global menu refresh updates both inventories without changing panels or duplicating discovery', async () => {
  for (const tab of ['homes', 'devices']) {
    const pending = Promise.withResolvers();
    const flow = await deviceSettings(() => pending.promise);
    await flow.get('tab-' + tab).emit();
    const before = structuredClone(flow.config);
    const requests = flow.requests.length;
    const run = flow.get('discover-devices').emit();
    await setImmediate();
    const action = flow.get('discover-devices');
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
  const flow = await deviceSettings(async () => ({
    status: 'success',
    devices: [
      { serialNumber: 'HOME', name: 'Lawson - ACT', type: 'HomeAway' },
      { serialNumber: 'WEATHER', name: 'Lawson', type: 'Weather' },
    ],
  }));
  // Global settings are edited through the same controls as the real UI.
  const options = flow.get('global-device-settings').querySelectorAll('input');
  const excludeGlobal = options[0];
  excludeGlobal.checked = true;
  await excludeGlobal.emit('change');
  await setImmediate();
  await flow.get('discover-devices').emit();
  for (const serial of ['HOME', 'WEATHER']) {
    flow.get('device-picker').value = serial;
    await flow.get('device-picker').emit('change');
    await setImmediate();
  }
  assert.deepEqual(flow.config.devices.slice(1), [
    { serialNumber: 'HOME', name: 'Lawson - ACT — Home/Away' },
    { serialNumber: 'WEATHER', name: 'Lawson — Weather' },
  ]);
  const row = flow.get('devices-list').children[1];
  const checkboxes = row.querySelectorAll('input');
  assert.equal(checkboxes[0].type, 'checkbox');
  assert.equal(checkboxes.length, 1, 'Home/Away exposes inclusion; logging is configured on its home');
  assert.equal(row.querySelectorAll('.setting-row').some((field) => field['data-option'] === 'eveHistory'), false);
  assert.equal(
    flow.get('devices-list').children[2].querySelectorAll('.setting-row').some((field) => field['data-option'] === 'eveHistory'),
    true,
    'weather retains supported history',
  );
  assert.equal(checkboxes[0].checked, false);
  const inherited = row.querySelectorAll('.inherited-setting');
  assert.equal(inherited.length, 1);
  assert.equal(row.querySelectorAll('.field-inheritance').length, 0);
  assert.equal(
    inherited.every((field) => field.title === 'Using default setting'),
    true,
  );
  assert.equal(
    checkboxes.every((input) => input['aria-description'] === 'Using default setting'),
    true,
  );
  assert.equal(
    checkboxes.every((input) => input.disabled !== true),
    true,
  );
  checkboxes[0].checked = true;
  await checkboxes[0].emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[1].exclude, false);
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
  assert.equal(row.querySelectorAll('.setting-row').some((field) => field['data-option'] === 'logHomeAwayEvents'), false);
});

test('Home/Away logging is configured once per home, defaults on and never creates device or global overrides', async () => {
  const flow = await deviceSettings(async () => ({
    status: 'success',
    homes: [{ name: 'Lawson' }, { name: 'Other home' }],
    devices: [{ serialNumber: 'HOME', name: 'Lawson', type: 'HomeAway', homeName: 'Lawson' }],
  }), [{ serialNumber: 'HOME' }]);
  await flow.get('discover-devices').emit();
  const before = structuredClone(flow.config);
  const tiles = flow.get('home-gallery').querySelectorAll('.device-tile');
  await tiles[0].emit();
  assert.deepEqual(flow.config, before, 'opening home settings does not save default logging');
  const editor = flow.get('homes-list').querySelector('.selected-home');
  const row = editor.querySelectorAll('.setting-row').find((field) => field['data-option'] === 'logHomeAwayEvents');
  assert.equal(row.querySelector('label').textContent, 'Home/Away change logging');
  assert.equal(row.querySelector('.form-text').textContent, 'Write changes between Home and Away to the Homebridge log');
  const input = row.querySelector('input');
  assert.equal(input.checked, true);
  input.checked = false;
  await input.emit('change');
  assert.equal(input['aria-description'], 'Home override');
  assert.equal(row.classList.contains('overridden-setting'), true);
  assert.deepEqual(flow.config.homes, [{ name: 'Lawson', logHomeAwayEvents: false }]);
  await tiles[1].emit();
  const other = flow.get('homes-list').querySelector('.selected-home').querySelectorAll('.setting-row')
    .find((field) => field['data-option'] === 'logHomeAwayEvents');
  assert.equal(other.querySelector('input').checked, true, 'another home retains the default');
  assert.deepEqual(flow.config.devices, before.devices);
  assert.deepEqual(flow.config.options, before.options);
  assert.equal(flow.get('global-device-settings').querySelectorAll('.setting-row')
    .some((field) => field['data-option'] === 'logHomeAwayEvents'), false);
  await flow.get('native-save').emit();
  assert.deepEqual(flow.persisted.homes, [{ name: 'Lawson', logHomeAwayEvents: false }]);
});

test('one discovery populates both pickers and adds homes without changing name matching or defaults', async () => {
  const flow = await deviceSettings(async () => ({
    status: 'success',
    homes: [{ name: ' Lawson ' }, { name: 'lawson' }, { name: '' }, { name: 123 }],
    devices: [{ serialNumber: 'CAMERA', name: 'Front door', type: 'Doorbell' }],
  }));
  assert.equal(flow.get('home-picker-field').hidden, true);
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('home-picker-field').hidden, false);
  assert.equal(flow.get('device-picker-field').hidden, false);
  assert.equal(flow.get('home-picker').children.length, 2);
  assert.equal(flow.requests.filter((request) => request.payload.discover === true).length, 2);
  assert.equal(flow.config.homes, undefined, 'discovery must not create configuration');
  flow.get('home-picker').value = 'LAWSON';
  await flow.get('home-picker').emit('change');
  await setImmediate();
  assert.deepEqual(flow.config.homes, [{ name: 'Lawson' }]);
  assert.equal(flow.get('home-picker-field').hidden, true);
  const row = flow.get('homes-list').children[0];
  assert.equal(
    row.querySelectorAll('input').some((input) => input.type === 'text'),
    false,
  );
  assert.equal(row.scrollCalls, 1);
  assert.equal(
    row.querySelectorAll('input').some((input) => input.focusOptions !== undefined),
    false,
  );
});

test('disabling an account retires both inventories while preserving configured home settings', async () => {
  const flow = await deviceSettings(async () => ({
    status: 'success',
    devices: [{ serialNumber: 'CAMERA', name: 'Front door', type: 'Doorbell' }],
    homes: [{ name: 'Lawson' }, { name: 'Other' }],
  }));
  await flow.get('discover-devices').emit();
  flow.get('home-picker').value = 'LAWSON';
  await flow.get('home-picker').emit('change');
  await setImmediate();
  const configured = structuredClone(flow.config.homes);
  const toggle = flow
    .get('accounts-list')
    .querySelectorAll('input')
    .find((input) => input.id === 'enabled-account-0');
  toggle.checked = false;
  await toggle.emit('change');
  assert.equal(flow.get('home-picker-field').hidden, true);
  assert.equal(flow.get('device-picker-field').hidden, true);
  assert.equal(flow.get('add-home').hidden, false);
  assert.equal(flow.get('add-device').hidden, false);
  assert.match(flow.get('device-discovery-status').textContent, /Accounts changed/);
  await setImmediate();
  assert.deepEqual(flow.config.homes, configured);
});

test('discovered homes and devices replace manual add buttons with their pickers', async () => {
  for (const status of ['success', 'partial']) {
    const flow = await deviceSettings(async () => ({
      status, devices: [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Camera' }], homes: [{ name: 'Lawson' }],
    }));
    assert.equal(flow.get('add-home').hidden === true, false);
    await flow.get('discover-devices').emit();
    assert.equal(flow.get('add-home').hidden, true);
    assert.equal(flow.get('add-device').hidden, true);
    flow.get('home-picker').value = 'LAWSON';
    await flow.get('home-picker').emit('change');
    assert.equal(flow.get('add-home').hidden, true);
    await flow.get('homes-list').children[0].querySelector('button').emit();
    assert.equal(flow.get('add-home').hidden, true);
    assert.equal(flow.get('add-device').hidden, true);
    assert.equal(flow.get('home-picker-field').hidden, false);
  }
});

test('new discovered homes allow numeric elevation entry before weather is enabled and retain it when toggled', async () => {
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [], homes: [{ name: 'Lawson' }] }));
  await flow.get('discover-devices').emit();
  flow.get('home-picker').value = 'LAWSON';
  await flow.get('home-picker').emit('change');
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

test('empty discovery retains manual device entry and failed discovery also restores manual home entry', async () => {
  let failed = false;
  let found = false;
  const flow = await deviceSettings(async () => ({
    status: failed === true ? 'failed' : 'success',
    devices: found === true ? [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Camera' }] : [],
    homes: [],
  }));
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('add-home').hidden, true);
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
  assert.equal(flow.get('add-device').hidden, true, 'retained discovered devices still use tiles and the picker');
});

test('Heat Link overrides use runtime boost presets and numeric temperature limits', async () => {
  const original = { serialNumber: 'HEATLINK', hotwaterBoostTime: '45m', hotwaterMinTemp: '20', hotwaterMaxTemp: '75' };
  const flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'HEATLINK', name: 'Hot water', type: 'Heatlink' }] }),
    [original],
  );
  await flow.get('discover-devices').emit();
  const row = flow.get('devices-list').children[0];
  const boost = row.querySelectorAll('select').at(-1);
  assert.deepEqual(
    boost.children.map((entry) => entry.value),
    ['', '30', '60', '120'],
  );
  assert.equal(boost.value, '60', 'legacy durations display the same nearest preset as runtime');
  const temperatures = row.querySelectorAll('input').filter((input) => input.type === 'number');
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

test('discovered device exclusion follows device, home and global precedence without persisting inherited values', async () => {
  for (const global of [false, true]) {
    for (const homeExclude of [undefined, false, true]) {
      for (const deviceExclude of [undefined, false, true]) {
        const flow = await deviceSettings(
          async () => ({
            status: 'success',
            homes: [{ name: 'Lawson' }],
            devices: [{ serialNumber: 'MANUAL', name: 'Camera', type: 'Camera', homeName: ' lawson ' }],
          }),
          [{ serialNumber: 'MANUAL', ...(deviceExclude === undefined ? {} : { exclude: deviceExclude }) }],
        );
        const globalInput = flow.get('global-device-settings').querySelectorAll('input')[0];
        globalInput.checked = global;
        await globalInput.emit('change');
        await flow.get('discover-devices').emit();
        flow.get('home-picker').value = 'LAWSON';
        await flow.get('home-picker').emit('change');
        const homeToggle = flow.get('homes-list').children[0].querySelectorAll('input')[0];
        assert.equal(homeToggle.checked, global !== true);
        if (homeExclude !== undefined) {
          homeToggle.checked = homeExclude !== true;
          await homeToggle.emit('change');
        }
        const deviceToggle = flow.get('devices-list').children[0].querySelectorAll('input')[0];
        assert.equal(deviceToggle.checked, (deviceExclude ?? homeExclude ?? global) !== true);
        assert.equal(deviceToggle['aria-description'], deviceExclude === undefined ? 'Using default setting' : 'Device override');
        await setImmediate();
        assert.equal(flow.config.devices[0].exclude, deviceExclude, 'inherited values must remain absent from device configuration');
        await flow.get('homes-list').children[0].querySelector('button').emit();
        const after = flow.get('devices-list').children[0].querySelectorAll('input')[0];
        assert.equal(after.checked, (deviceExclude ?? global) !== true);
      }
    }
  }
});

test('Google Home Add checks and saves the selected HomeGraph backend and hides it for other account types', async () => {
  const flow = await ui();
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
  for (const type of ['google', 'nest']) {
    flow.get('account-type').value = type;
    await flow.get('account-type').emit('change');
    assert.equal(flow.get('homegraph-option').hidden, true);
    assert.equal(flow.get('use-homegraph').checked, false);
  }
});

test('Google Home Edit exposes HomeGraph below Field Test and saves the changed selection', async () => {
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  const edit = accountTile(flow.get, 0);
  await edit.handlers.get('click')({ currentTarget: edit });
  const panel = flow.get('manual-account-editor');
  const labels = panel.querySelectorAll('label').map((label) => label.textContent || label.children.at(-1)?.textContent);
  assert.ok(labels.indexOf('Use Google Home API (experimental)') > labels.indexOf('Use test API (advanced)'));
  const toggles = panel.querySelectorAll('input').filter((input) => input.type === 'checkbox');
  const homegraph = toggles.at(-1);
  assert.equal(homegraph.checked, false);
  homegraph.checked = true;
  await homegraph.emit('change');
  await panel
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Check connection')
    .emit();
  assert.equal(flow.requests.at(-1).payload.useHomeGraph, true);
  homegraph.checked = false;
  await homegraph.emit('change');
  assert.equal(panel.querySelector('.account-status').textContent, '');
  await collapseAccount(flow.get);
  await setImmediate();
  assert.equal(flow.config.accounts[0].useHomeGraph, false);
});

test('account staging validates backend choice and supports disabling an existing HomeGraph opt-in', () => {
  const original = { name: 'Home', type: 'googlehome', ...homeCredentials, useHomeGraph: true };
  const configs = [{ platform: 'NestAccfactory', accounts: [original] }];
  const next = stageAccount(configs, {
    name: 'Home',
    type: 'googlehome',
    credentials: homeCredentials,
    target: { index: 0, expected: JSON.stringify(original) },
    useHomeGraph: false,
  });
  assert.equal(next[0].accounts[0].useHomeGraph, false);
  assert.equal(original.useHomeGraph, true);
  for (const value of ['true', 1, null]) {
    assert.throws(() => stageAccount(configs, { name: 'Home', type: 'googlehome', credentials: homeCredentials, useHomeGraph: value }));
  }
  assert.throws(() => stageAccount(configs, { name: 'Nest', type: 'google', credentials, useHomeGraph: true }));
});

test('settings tabs support keyboard navigation without changing the draft', async () => {
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  const before = structuredClone(flow.config);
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
  const flow = await deviceSettings(
    async () => ({
      status: 'success',
      homes: [{ name: 'Lawson' }],
      devices: [{ serialNumber: 'THERMOSTAT', name: 'Kitchen', type: 'Thermostat', homeName: 'Lawson' }],
    }),
    [],
  );
  const global = flow.get('global-device-settings').querySelector('input');
  global.checked = true;
  await global.emit('change');
  await flow.get('discover-devices').emit();
  const before = structuredClone(flow.config);
  await flow.get('home-gallery').querySelector('.device-tile').emit();
  const home = flow.get('homes-list').querySelector('.selected-home');
  const homeControl = home.querySelector('.editor-inclusion');
  const homeEnabled = homeControl.querySelector('input');
  assert.equal(homeEnabled.checked, false);
  assert.equal(homeEnabled['aria-description'], 'Using default setting');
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
  assert.equal(homeEnabled['aria-description'], 'Home override');
  const devicesBefore = structuredClone(flow.config.devices);
  await flow.get('device-gallery').querySelector('.device-tile').emit();
  const device = flow.get('devices-list').querySelector('.selected-device');
  const deviceControl = device.querySelector('.editor-inclusion');
  const deviceEnabled = deviceControl.querySelector('input');
  assert.equal(deviceEnabled.checked, true, 'the home inclusion overrides the global exclusion');
  assert.deepEqual(flow.config.devices, devicesBefore, 'opening a device does not create an override');
  assert.equal(deviceEnabled['aria-describedby'], device.querySelector('.editor-inclusion-help').id);
  assert.match(device.querySelector('.editor-inclusion-help').textContent, /Apple Home/);
  deviceEnabled.checked = false;
  await deviceEnabled.emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[0].exclude, true);
  assert.equal(deviceControl.querySelector('span').textContent, 'Disabled');
  assert.equal(deviceEnabled['aria-description'], 'Device override');
  deviceEnabled.checked = true;
  await deviceEnabled.emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[0].exclude, false, 'matching an inherited value remains an explicit override after editing');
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
  const flow = await deviceSettings(async () => ({ status: 'failed', devices: [] }));
  const before = structuredClone(flow.config);
  for (const row of flow.get('global-device-settings').querySelectorAll('.setting-row')) {
    assert.equal(row.querySelector('input')['aria-describedby'], row.querySelector('.form-text').id);
  }
  const description = flow
    .get('devices-list')
    .querySelectorAll('.setting-row')
    .find((row) => row['data-option'] === 'name');
  assert.match(description.querySelector('.form-text').textContent, /does not rename the device/);
  assert.deepEqual(flow.config, before);
  await flow.get('add-home').emit();
  const rows = flow.get('homes-list').querySelectorAll('.setting-row');
  for (const key of ['name', 'weather', 'elevation']) {
    const row = rows.find((row) => row['data-option'] === key);
    assert.equal(row.querySelector('input')['aria-describedby'], row.querySelector('.form-text').id);
  }
  const name = rows.find((row) => row['data-option'] === 'name').querySelector('input');
  name.value = 'Lawson';
  await name.emit('input');
  await setImmediate();
  assert.deepEqual(flow.config.homes, [{ name: 'Lawson' }], 'showing help does not save weather, elevation or exclusion defaults');
  const elevation = rows.find((row) => row['data-option'] === 'elevation');
  assert.equal(elevation.querySelector('label').textContent, 'Elevation');
  assert.match(elevation.querySelector('.form-text').textContent, /in metres/);
  assert.equal(elevation.querySelector('input').min, 0);
  assert.equal(elevation.querySelector('input').max, 8848);
  assert.equal(elevation.querySelector('input').step, 1);
});

test('device settings explain cooldown timing and thermostat controls without writing defaults', async () => {
  const flow = await deviceSettings(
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
  const rows = flow.get('devices-list').querySelectorAll('.setting-row');
  for (const key of ['eveHistory', 'motionCooldown', 'doorbellCooldown', 'humiditySensor', 'fanDuration', 'logThermostatEvents']) {
    const matching = rows.filter((row) => row['data-option'] === key);
    assert.equal(matching.length > 0, true);
    for (const row of matching) {
      const input = row.querySelector('input,select');
      const help = row.querySelector('.form-text');
      assert.equal(help.textContent.length > 0, true);
      assert.equal(input['aria-describedby'], help.id);
      if (key.endsWith('Cooldown') === true) {
        assert.match(help.textContent, /^Seconds /);
        assert.equal(row.querySelector('label').textContent.includes('(seconds)'), false);
      }
    }
  }
  const motion = rows.find((row) => row['data-option'] === 'motionCooldown');
  const doorbell = rows.find((row) => row['data-option'] === 'doorbellCooldown');
  assert.match(motion.querySelector('.form-text').textContent, /keep Apple Home motion active/);
  assert.match(doorbell.querySelector('.form-text').textContent, /reporting another doorbell press/);
  assert.deepEqual(flow.config.devices, [{ serialNumber: 'DOORBELL' }, { serialNumber: 'THERMOSTAT' }]);
  const logging = rows.find((row) => row['data-option'] === 'logThermostatEvents');
  assert.equal(logging.querySelector('label').textContent, 'Thermostat change logging');
  assert.equal(
    logging.querySelector('.form-text').textContent,
    'Write mode and target-temperature changes, including their source, to the Homebridge log',
  );
  const toggle = logging.querySelector('input');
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
  const devices = [
    { serialNumber: 'WIRED', name: 'Hallway', type: 'Protect', model: 'Protect (2nd gen, wired)' },
    { serialNumber: 'BATTERY', name: 'Garage', type: 'Protect', model: 'Protect (2nd gen, battery)' },
    { serialNumber: 'UNKNOWN', name: 'Bedroom', type: 'Protect' },
  ];
  const overrides = devices.map((device) => ({ serialNumber: device.serialNumber, logMotionEvents: true }));
  const flow = await deviceSettings(async () => ({ status: 'success', devices }), overrides);
  const before = structuredClone(flow.config);
  await flow.get('discover-devices').emit();
  const cards = flow.get('devices-list').children;
  for (const [index, device] of devices.entries()) {
    const fields = cards[index].querySelectorAll('.setting-row').map((row) => row['data-option']);
    assert.equal(fields.includes('logMotionEvents'), device.serialNumber === 'WIRED', device.serialNumber);
    assert.equal(fields.includes('eveHistory'), true, 'all Protects retain device history');
  }
  assert.deepEqual(flow.config, before);
});

test('device controls distinguish explicit overrides and restore inheritance when numeric values are cleared', async () => {
  const flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Camera' }] }),
    [{ serialNumber: 'CAMERA', eveHistory: true, ffmpegDebug: false, motionCooldown: '30' }],
  );
  const before = structuredClone(flow.config);
  await flow.get('discover-devices').emit();
  const rows = flow.get('devices-list').querySelectorAll('.setting-row');
  for (const key of ['eveHistory', 'ffmpegDebug', 'motionCooldown']) {
    const row = rows.find((field) => field['data-option'] === key);
    assert.equal(row.classList.contains('overridden-setting'), true, key);
    assert.equal(row.querySelector('input,select')['aria-description'], 'Device override');
  }
  const capacity = rows.find((field) => field['data-option'] === 'maxStreams');
  assert.equal(capacity.classList.contains('inherited-setting'), true);
  assert.equal(capacity.classList.contains('overridden-setting'), false);
  assert.deepEqual(flow.config, before, 'opening settings never saves inherited defaults');
  const input = capacity.querySelector('input');
  input.value = '2';
  await input.emit('input');
  assert.equal(capacity.classList.contains('overridden-setting'), true);
  assert.equal(flow.config.devices[0].maxStreams, 2);
  input.value = '';
  await input.emit('input');
  assert.equal(capacity.classList.contains('overridden-setting'), false);
  assert.equal(capacity.classList.contains('inherited-setting'), true);
  assert.equal(input['aria-description'], 'Using default setting');
  assert.equal(Object.hasOwn(flow.config.devices[0], 'maxStreams'), false);
});

test('device video options share global labels and help without changing scope or defaults', async () => {
  const flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Camera' }] }),
    [{ serialNumber: 'CAMERA', custom: 'preserved' }],
  );
  await flow.get('discover-devices').emit();
  const before = structuredClone(flow.config);
  const globalRows = [
    ...flow.get('options-fields').querySelectorAll('.setting-row'),
    ...flow.get('global-device-settings').querySelectorAll('.setting-row'),
  ];
  const deviceRows = flow.get('devices-list').querySelectorAll('.setting-row');
  for (const [key, title] of Object.entries({
    maxStreams: 'Maximum simultaneous viewers',
    logMotionEvents: 'Motion event logging',
    ffmpegDebug: 'Video processing logging',
    ffmpegHWAccel: 'Video hardware acceleration',
    ffmpegTranscode: 'Live video transcoding',
  })) {
    const global = globalRows.find((row) => row['data-option'] === key);
    const device = deviceRows.find((row) => row['data-option'] === key);
    for (const row of [global, device]) {
      const label = row.querySelector('label');
      assert.equal(label.textContent || label.children.at(-1)?.textContent, title);
      assert.equal(row.querySelector('input')['aria-describedby'], row.querySelector('.form-text').id);
    }
    assert.equal(
      device.querySelector('.form-text').textContent,
      key === 'logMotionEvents' ? 'Write detected motion events to the Homebridge log' : global.querySelector('.form-text').textContent,
    );
  }
  assert.deepEqual(flow.config, before, 'rendering shared copy does not save inherited defaults');
  const hardware = deviceRows.find((row) => row['data-option'] === 'ffmpegHWAccel').querySelector('input');
  hardware.checked = true;
  await hardware.emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[0].ffmpegHWAccel, true);
  assert.equal(flow.config.devices[0].custom, 'preserved');
  assert.equal(Object.hasOwn(flow.config.options, 'ffmpegHWAccel'), false, 'device edits remain scoped to the device');
});

test('grouped Options switches retain defaults, accessible descriptions and staged boolean values', async () => {
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  const options = flow.get('options-fields');
  assert.deepEqual(flow.config.options, {}, 'rendering effective defaults does not save them');
  const groups = options.querySelectorAll('.options-group');
  assert.equal(groups.length, 2);
  for (const group of groups) {
    assert.equal(group['aria-labelledby'], group.querySelector('h3').id);
    assert.equal(group.querySelector('.options-card') !== null, true);
  }
  const rows = options.querySelectorAll('.setting-row');
  assert.equal(rows.length, 7);
  for (const row of rows) {
    const input = row.querySelector('input');
    assert.equal(row.querySelector('label').htmlFor, input.id);
    assert.equal(input['aria-describedby'], row.querySelector('.form-text').id);
    if (input.type === 'checkbox') {
      assert.equal(input.role ?? input['role'], 'switch');
    }
  }
  for (const key of ['logMotionEvents', 'logHomeAwayEvents', 'logThermostatEvents', 'logHotWaterEvents']) {
    assert.equal(rows.some((row) => row['data-option'] === key), false, 'event defaults have one location under Devices');
  }
  const debug = rows.find((row) => row['data-option'] === 'debug').querySelector('input');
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
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [
    { serialNumber: 'LINK', name: 'Hot water', type: 'Heatlink' },
    { serialNumber: 'PARENT', name: 'Thermostat', type: 'Thermostat' },
  ] }), [{ serialNumber: 'LINK' }, { serialNumber: 'PARENT' }]);
  await flow.get('discover-devices').emit();
  const cards = flow.get('devices-list').children;
  const row = cards[0].querySelectorAll('.setting-row').find((field) => field['data-option'] === 'logHotWaterEvents');
  assert.notEqual(row, undefined);
  assert.equal(row.querySelector('input').checked, false);
  assert.equal(Object.hasOwn(flow.config.devices[0], 'logHotWaterEvents'), false);
  assert.equal(cards[1].querySelectorAll('.setting-row').some((field) => field['data-option'] === 'logHotWaterEvents'), false);
  for (const enabled of [true, false]) {
    const input = flow.get('devices-list').children[0].querySelectorAll('.setting-row')
      .find((field) => field['data-option'] === 'logHotWaterEvents').querySelector('input');
    input.checked = enabled;
    await input.emit('change');
    assert.equal(flow.config.devices[0].logHotWaterEvents, enabled);
    assert.equal(Object.hasOwn(flow.config.devices[1], 'logHotWaterEvents'), false);
    assert.equal(flow.config.options.logHotWaterEvents, undefined);
  }
});

test('global event logging updates inherited device controls while preserving explicit overrides', async () => {
  const kinds = [
    ['Camera', 'logMotionEvents', true, 'Motion event logging'],
    ['Thermostat', 'logThermostatEvents', false, 'Thermostat change logging'],
    ['Heatlink', 'logHotWaterEvents', false, 'Hot water change logging'],
  ];
  const devices = kinds.flatMap(([type]) => [
    { serialNumber: type + '-DEFAULT', name: type + ' default', type },
    { serialNumber: type + '-CUSTOM', name: type + ' custom', type },
  ]);
  const overrides = kinds.flatMap(([type, key, value]) => [
    { serialNumber: type + '-DEFAULT' },
    { serialNumber: type + '-CUSTOM', [key]: value !== true },
  ]);
  const flow = await deviceSettings(async () => ({ status: 'success', devices }), overrides);
  await flow.get('discover-devices').emit();
  const before = structuredClone(flow.config.devices);
  const section = flow.get('global-device-settings').querySelector('.global-settings-group');
  assert.equal(section.querySelector('h4').textContent, 'Event logging');
  assert.equal(section['aria-labelledby'], section.querySelector('h4').id);
  const globalRows = section.querySelectorAll('.setting-row');
  assert.equal(globalRows.length, kinds.length);
  for (const [index, [type, key, value, title]] of kinds.entries()) {
    const row = globalRows.find((field) => field['data-option'] === key);
    const toggle = row.querySelector('input');
    assert.equal(row.querySelector('label').textContent, title);
    assert.equal(toggle.checked, value);
    for (const global of [value !== true, value]) {
      toggle.checked = global;
      await toggle.emit('change');
      await setImmediate();
      const cards = flow.get('devices-list').children;
      const inherited = cards[index * 2].querySelectorAll('.setting-row').find((field) => field['data-option'] === key);
      const custom = cards[index * 2 + 1].querySelectorAll('.setting-row').find((field) => field['data-option'] === key);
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
  for (const [, key, value] of kinds) {
    assert.equal(flow.persisted.options[key], value);
  }
  assert.deepEqual(flow.persisted.devices, before);
});

test('native Save stays disabled for invalid text on another tab until it is corrected', async () => {
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  const form = flow.get('settings-form');
  const panel = flow.get('options-settings');
  panel.className = 'settings-panel';
  form.append(panel);
  panel.append(flow.get('options-fields'));
  const inputs = panel.querySelectorAll('input');
  inputs[0].value = '/custom/ffmpeg';
  await inputs[0].emit('input');
  const limit = inputs.find((input) => input.type === 'number');
  limit.value = '999';
  limit.validity = { valid: false };
  await limit.emit('input');
  await flow.get('tab-accounts').emit();
  await flow.get('native-save').emit();
  assert.equal(flow.persisted, undefined);
  assert.equal(limit.value, '999');
  assert.equal(flow.get('native-save').disabled, true);
  assert.match(flow.get('save-status').textContent, /Correct invalid/);
  limit.value = '2';
  limit.validity = { valid: true };
  await limit.emit('input');
  await setImmediate();
  assert.equal(flow.get('native-save').disabled, false);
});

test('device tiles group inventory and stage an override only on an actual edit', async () => {
  const flow = await deviceSettings(async () => ({
    status: 'success',
    homes: [{ name: 'Lawson' }],
    devices: [
      { serialNumber: 'NEW', name: '<Kitchen>', type: 'Thermostat', homeName: 'Lawson' },
      { serialNumber: 'CAMERA', name: 'Entry', type: 'Camera', homeName: 'Other home' },
    ],
  }));
  await flow.get('discover-devices').emit();
  const before = structuredClone(flow.config);
  assert.equal(
    flow.get('devices-list').children.every((row) => row.hidden === true),
    true,
    'inventory initially hides saved overrides',
  );
  assert.equal(flow.get('unmatched-overrides').hidden, false);
  const gallery = flow.get('device-gallery');
  assert.deepEqual(
    gallery.querySelectorAll('h3').map((heading) => heading.textContent),
    ['Lawson', 'Other home'],
  );
  gallery.querySelectorAll('.device-home')[1].open = false;
  let tiles = gallery.querySelectorAll('.device-tile');
  assert.equal(tiles[0].querySelector('img').src, 'icons/thermostat.png');
  assert.equal(tiles[0].querySelector('img')['data-artwork'], 'thermostat');
  assert.equal(tiles[0].querySelector('.device-tile-name').textContent, '<Kitchen>');
  await tiles[0].emit();
  assert.deepEqual(flow.config, before, 'browsing inventory must not stage an override');
  assert.equal(gallery.querySelectorAll('.device-home')[1].open, false, 'selection preserves collapsed homes');
  const editor = flow.get('devices-list').querySelector('.selected-device');
  assert.equal(editor.querySelector('h4').textContent, '<Kitchen>');
  assert.equal(flow.get('devices-list').children[0].hidden, true);
  const humidityLabel = editor.querySelectorAll('label').find((label) => label.textContent === 'Humidity sensor');
  const humidity = editor.querySelectorAll('input').find((input) => input.id === humidityLabel.htmlFor);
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
  const flow = await deviceSettings(async () => ({
    status: 'success',
    devices: [
      { serialNumber: 'THERMOSTAT', name: 'Kitchen', type: 'Thermostat', homeName: 'Home' },
      { serialNumber: 'CAMERA', name: 'Entry', type: 'Camera', homeName: 'Home' },
    ],
  }));
  await flow.get('discover-devices').emit();
  const gallery = flow.get('device-gallery');
  const tiles = gallery.querySelectorAll('.device-tile');
  const summary = gallery.querySelector('summary');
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
  const humidityLabel = editor.querySelectorAll('label').find((label) => label.textContent === 'Humidity sensor');
  const humidity = editor.querySelectorAll('input').find((input) => input.id === humidityLabel.htmlFor);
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
  const camera = flow.get('devices-list').querySelector('.selected-device');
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
  const flow = await deviceSettings(async () => ({ status: 'success', devices: inventory }));
  await flow.get('discover-devices').emit();
  const gallery = flow.get('device-gallery');
  const tiles = gallery.querySelectorAll('.device-tile');
  const list = flow.get('devices-list');
  await tiles[0].emit();
  assert.equal(list.parentElement, tiles[0].parentElement.parentElement);
  assert.equal(list.previousElementSibling, tiles[2].parentElement, 'desktop editor follows the complete three-tile row');
  assert.equal(tiles[0]['aria-expanded'], 'true');
  await tiles[2].emit();
  const editor = list.querySelector('.selected-device');
  assert.equal(editor.querySelector('h4').textContent, 'Device 2');
  const control = editor.querySelector('input');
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
  const refreshed = gallery.querySelector('.device-tile');
  assert.notEqual(refreshed, tiles[5]);
  assert.equal(list.previousElementSibling, refreshed.parentElement);
  assert.equal(list.querySelector('.selected-device').querySelector('h4').textContent, 'Refreshed device');
  await list.querySelector('.close-device-settings').emit();
  assert.equal(list.parentElement, flow.get('device-list-host'), 'closing restores the permanent list host');
});

test('tile removal clears only its override while the highlighted editor close action preserves settings', async () => {
  const original = [
    { serialNumber: 'FIRST', humiditySensor: true, custom: 'retained until removal' },
    { serialNumber: 'SECOND', eveHistory: false },
  ];
  const flow = await deviceSettings(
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
  const tiles = flow.get('device-gallery').querySelectorAll('.device-tile');
  const firstRemove = tiles[1].parentElement.querySelector('.remove-tile-override');
  assert.equal(firstRemove.parentElement, tiles[1].parentElement, 'remove is a sibling of the selection button');
  assert.equal(firstRemove['aria-label'], 'Remove configuration override for Kitchen');
  assert.equal(firstRemove.hidden, false);
  await tiles[1].emit();
  let editor = flow.get('devices-list').querySelector('.selected-device');
  const close = editor.querySelector('.close-device-settings');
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
  const humidityLabel = editor.querySelectorAll('label').find((label) => label.textContent === 'Humidity sensor');
  const humidity = editor.querySelectorAll('input').find((input) => input.id === humidityLabel.htmlFor);
  humidity.checked = true;
  await humidity.emit('change');
  await setImmediate();
  assert.equal(firstRemove.hidden, true, 'tile removal stays hidden while the editor is open');
  await editor.querySelector('.close-device-settings').emit();
  assert.equal(firstRemove.hidden, false, 'closing restores the saved override removal action');
  assert.equal(editor.querySelector('.remove-device-override').hidden, true);
});

test('home tiles open settings inline without saving defaults and retain focus while editing', async () => {
  const flow = await deviceSettings(async () => ({
    status: 'success',
    homes: [{ name: 'Lawson' }, { name: 'Other home' }],
    devices: [],
  }));
  await flow.get('discover-devices').emit();
  const gallery = flow.get('home-gallery');
  const tiles = gallery.querySelectorAll('.device-tile');
  const before = structuredClone(flow.config);
  assert.equal(tiles.length, 2);
  assert.equal(tiles[0].querySelector('img').src, 'icons/home.png');
  await tiles[0].emit();
  assert.deepEqual(flow.config, before, 'viewing a home must not create an override');
  const list = flow.get('homes-list');
  let editor = list.querySelector('.selected-home');
  assert.equal(editor.querySelector('h3').textContent, 'Lawson');
  assert.equal(list.previousElementSibling, tiles[1].parentElement);
  assert.equal(tiles[0]['aria-expanded'], 'true');
  const inputs = editor.querySelectorAll('input');
  assert.equal(inputs[0]['aria-description'], 'Using default setting');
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
  assert.equal(tiles[0].querySelector('.device-tile-state').textContent, 'Custom settings');
  const saved = structuredClone(flow.config);
  await editor.querySelector('.close-home-settings').emit();
  assert.deepEqual(flow.config, saved, 'closing preserves home settings');
  assert.equal(list.parentElement, flow.get('home-list-host'));
  assert.equal(tiles[0]['aria-expanded'], 'false');
  assert.deepEqual(tiles[0].focusOptions, { preventScroll: true });
  await tiles[1].emit();
  const remove = tiles[0].parentElement.querySelector('.remove-home-tile-override');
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
  const flow = await deviceSettings(async () => ({
    status: 'success',
    homes: Array.from({ length: 5 }, (_, index) => ({ name: 'Home ' + index })),
    devices: [],
  }));
  await flow.get('discover-devices').emit();
  const gallery = flow.get('home-gallery');
  const tiles = gallery.querySelectorAll('.device-tile');
  await tiles[0].emit();
  const list = flow.get('homes-list');
  assert.equal(list.previousElementSibling, tiles[2].parentElement);
  flow.layout.matches = true;
  flow.layout.changed();
  assert.equal(list.previousElementSibling, tiles[1].parentElement);
  const elevation = list.querySelector('.selected-home').querySelectorAll('input')[2];
  elevation.value = '200';
  await elevation.emit('input');
  const enabled = flow.get('accounts-list').querySelector('.account-enabled').querySelector('input');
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
  const flow = await deviceSettings(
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
  const before = structuredClone(flow.config);
  await flow.get('discover-devices').emit();
  assert.deepEqual(flow.config, before, 'sorting must not reorder or rewrite saved overrides');
  const homeNames = flow
    .get('home-gallery')
    .querySelectorAll('.device-tile-name')
    .map((node) => node.textContent);
  assert.deepEqual(homeNames, ['alpha', 'Home 2', 'Home 10', 'Zulu']);
  const groups = flow.get('device-gallery').querySelectorAll('.device-home');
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
  const entries = groups[0].querySelectorAll('.device-tile');
  await entries[2].emit();
  assert.equal(
    flow.get('devices-list').querySelector('.selected-device').querySelector('.device-meta').textContent,
    'Serial ENTRY1',
  );
  await entries[3].emit();
  assert.equal(
    flow.get('devices-list').querySelector('.selected-device').querySelector('.device-meta').textContent,
    'Serial ENTRY2',
  );
  assert.deepEqual(flow.config, before);
});

test('unmatched overrides are a collapsible gallery containing only undiscovered saved serials', async () => {
  const original = [
    { serialNumber: 'KNOWN', name: 'Known camera', eveHistory: false },
    { serialNumber: ' missing ', name: '<Saved description>', custom: { preserve: true }, motionCooldown: '45s' },
  ];
  const flow = await deviceSettings(
    async () => ({
      status: 'partial',
      devices: [{ serialNumber: 'KNOWN', name: 'Entry', type: 'Camera', homeName: 'Home' }],
    }),
    original,
  );
  await flow.get('discover-devices').emit();
  const section = flow.get('unmatched-overrides');
  const gallery = flow.get('unmatched-gallery');
  const tiles = gallery.querySelectorAll('.device-tile');
  assert.equal(section.hidden, false);
  assert.equal(tiles.length, 1);
  assert.equal(tiles[0].querySelector('img').src, 'icons/devices.png');
  assert.equal(tiles[0].querySelector('.device-tile-name').textContent, '<Saved description>');
  assert.equal(tiles[0].querySelector('.device-meta').textContent, ' missing ');
  section.open = true;
  await tiles[0].emit();
  assert.deepEqual(flow.config.devices, original, 'opening unmatched settings must not modify the override');
  const list = flow.get('devices-list');
  const editor = list.querySelector('.selected-device');
  assert.equal(list.parentElement, gallery);
  assert.equal(list.children.filter((row) => row.hidden === false).length, 1);
  assert.equal(list.children[0].hidden, true, 'discovered overrides are never duplicated in this section');
  assert.equal(
    editor.querySelectorAll('label').some((label) => label.textContent === 'Motion cooldown'),
    false,
  );
  const exclude = editor.querySelectorAll('input').find((input) => input.type === 'checkbox');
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
  const original = [{ serialNumber: 'MATCH', name: 'Saved name', custom: 'preserved' }];
  const flow = await deviceSettings(async () => result, original);
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('unmatched-overrides').hidden, false, 'empty successful discovery retains unmatched overrides');
  const tile = flow.get('unmatched-gallery').querySelector('.device-tile');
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
  const flow = await deviceSettings(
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
  const before = structuredClone(flow.config);
  for (const [galleryId, listId, hostId] of [
    ['home-gallery', 'homes-list', 'home-list-host'],
    ['device-gallery', 'devices-list', 'device-list-host'],
    ['unmatched-gallery', 'devices-list', 'device-list-host'],
  ]) {
    const gallery = flow.get(galleryId);
    const tile = gallery.querySelector('.device-tile');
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
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  const gallery = flow.get('account-gallery');
  const tiles = gallery.querySelectorAll('.device-tile');
  const before = structuredClone(flow.config);
  assert.equal(tiles.length, 2);
  assert.equal(tiles[0].querySelector('img').src, 'icons/account-verified.png');
  assert.equal(tiles[0].querySelector('.device-meta').textContent, 'Google Home');
  assert.equal(tiles[1].querySelector('.device-meta').textContent, 'Nest');
  assert.equal(tiles[0].querySelector('.account-tile-status').textContent, 'Enabled · Connection verified');
  assert.equal(tiles[1].querySelector('.account-tile-status').textContent, 'Disabled · Not checked');
  assert.equal(gallery.querySelectorAll('input').length, 0, 'credentials are not rendered on collapsed tiles');
  const list = flow.get('accounts-list');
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
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  await accountTile(flow.get, 0).emit();
  const editor = flow.get('manual-account-editor');
  const name = editor.querySelector('input');
  name.value = 'Renamed home';
  await name.emit('input');
  await accountTile(flow.get, 1).emit();
  assert.equal(editor.querySelector('input').value, 'Secondary');
  assert.equal(flow.config.accounts[0].name, 'Renamed home');
  await accountTile(flow.get, 0).emit();
  assert.equal(editor.querySelector('input').value, 'Renamed home');
  await collapseAccount(flow.get);
  const before = flow.config.accounts.length;
  const tile = accountTile(flow.get, 0);
  await tile.parentElement.querySelector('.remove-account-tile').emit();
  assert.equal(flow.config.accounts.length, before);
  const confirmation = flow.get('accounts-list').children[0].querySelector('.account-removal-panel');
  await confirmation
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Remove account')
    .emit();
  assert.equal(flow.config.accounts.length, before - 1);
});

test('closing an account tile retains staged credentials and retires local check feedback', async () => {
  let pending = undefined;
  const flow = await deviceSettings(
    async () => ({ status: 'success', devices: [] }),
    [],
    async () => pending?.promise ?? { status: 'success' },
  );
  const gallery = flow.get('account-gallery');
  const tile = gallery.querySelector('.device-tile');
  await tile.emit();
  const editor = flow.get('manual-account-editor');
  const token = editor.querySelectorAll('input').find((input) => input.value === 'fabricated-refresh');
  token.value = 'fabricated-unapplied-refresh';
  await token.emit('input');
  pending = Promise.withResolvers();
  const checking = editor.querySelector('.account-check').emit();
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
  for (const [result, artwork, label] of [
    ['success', 'verified', 'Connection verified'],
    ['failed', 'failed', 'Connection failed'],
    ['timeout', 'timeout', 'Connection timed out'],
  ]) {
    let pending = undefined;
    const flow = await deviceSettings(
      async () => ({ status: 'success', devices: [] }),
      [],
      async () => pending?.promise ?? { status: 'success' },
    );
    const tile = flow.get('account-gallery').querySelector('.device-tile');
    const icon = tile.querySelector('img');
    const before = structuredClone(flow.config);
    pending = Promise.withResolvers();
    const check = flow
      .get('accounts-list')
      .children[0].querySelectorAll('button')
      .find((button) => button.textContent === 'Check connection');
    const checking = check.emit();
    assert.equal(icon.src, 'icons/account-pending.png');
    assert.equal(tile['aria-busy'], 'true');
    assert.equal(tile.title, 'Enabled · Checking…');
    pending.resolve({ status: result });
    await checking;
    assert.equal(tile.querySelector('img'), icon, 'status updates keep the original avatar and tile');
    assert.equal(icon.src, 'icons/account-' + artwork + '.png');
    assert.equal(tile['aria-busy'], 'false');
    assert.equal(tile.title, 'Enabled · ' + label);
    assert.equal(tile.querySelector('.account-tile-status').textContent, 'Enabled · ' + label);
    assert.deepEqual(flow.config, before, 'checking never changes saved configuration');
  }
});

test('disabled and unchecked account badges stay distinct from a verified connection', async () => {
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  const tiles = flow.get('account-gallery').querySelectorAll('.device-tile');
  const icon = tiles[1].querySelector('img');
  assert.equal(icon.src, 'icons/account-disabled.png');
  let enabled = flow.get('accounts-list').children[1].querySelector('input');
  enabled.checked = true;
  await enabled.emit('change');
  assert.equal(icon.src, 'icons/account-unchecked.png');
  const check = flow
    .get('accounts-list')
    .children[1].querySelectorAll('button')
    .find((button) => button.textContent === 'Check connection');
  await check.emit();
  assert.equal(icon.src, 'icons/account-verified.png');
  enabled = flow.get('accounts-list').children[1].querySelector('input');
  enabled.checked = false;
  await enabled.emit('change');
  assert.equal(icon.src, 'icons/account-disabled-verified.png', 'muted disabled avatar retains the verified badge');
  assert.equal(tiles[1].title, 'Disabled · Connection verified');
});

test('account tile sorting uses names without reordering saved accounts or misrouting actions', async () => {
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  // Rename through the real editor so sorting is checked after changes as well
  // as discovery/startup, while account precedence stays in its original order.
  for (const [index, name] of [
    [0, 'Zulu 10'],
    [1, 'zulu 2'],
  ]) {
    const row = flow.get('accounts-list').children[index].querySelector('.account-row');
    const edit = accountTile(flow.get, Number(row.id.slice('account-'.length)));
    await edit.emit('click', { currentTarget: edit });
    const editor = flow.get('manual-account-editor');
    const input = editor.querySelector('input');
    input.value = name;
    await input.emit('input');
    await collapseAccount(flow.get);
    await setImmediate();
  }
  const gallery = flow.get('account-gallery');
  const tiles = gallery.querySelectorAll('.device-tile');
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
  assert.equal(tiles[0].querySelector('img').src, 'icons/account-disabled.png');
  assert.equal(tiles[1].querySelector('img').src, 'icons/account-verified.png');
  // The second visible tile belongs to the first saved account.
  await flow.get('accounts-list').children[1].querySelector('.close-account-settings').emit();
  await tiles[1].emit();
  assert.equal(flow.get('accounts-list').children[0].hidden, false);
  assert.equal(flow.get('accounts-list').children[1].hidden, true);
  const check = flow
    .get('accounts-list')
    .children[0].querySelectorAll('button')
    .find((button) => button.textContent === 'Check connection');
  await check.emit();
  assert.equal(flow.requests.at(-1).payload.type, 'googlehome');
  assert.equal(flow.requests.at(-1).payload.refreshToken, 'fabricated-refresh');
  await tiles[0].parentElement.querySelector('.remove-account-tile').emit();
  const confirmation = flow.get('accounts-list').children[1].querySelector('.account-removal-panel');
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
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  let tile = accountTile(flow.get, 0);
  const before = structuredClone(flow.config);
  await tile.emit();
  const editor = flow.get('manual-account-editor');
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
  const enabled = row.querySelector('.account-enabled').querySelector('input');
  enabled.checked = false;
  await enabled.emit('change');
  row = flow.get('accounts-list').children[0].querySelector('.account-row');
  assert.equal(editor.parentElement, row, 'the Enabled update retains the credential form');
  const token = editor.querySelectorAll('input').find((input) => input.value === 'fabricated-refresh');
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
  const applied = structuredClone(flow.config);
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
  for (const [result, appearance, message] of [
    ['success', 'verified', 'Connection successful'],
    ['failed', 'failed', 'Connection failed. Check the sign-in fields.'],
    ['timeout', 'timeout', 'Connection timed out'],
  ]) {
    let pending = undefined;
    const flow = await deviceSettings(
      async () => ({ status: 'success', devices: [] }),
      [],
      async () => pending?.promise ?? { status: 'success' },
    );
    const tile = accountTile(flow.get, 1);
    const before = structuredClone(flow.config);
    await tile.emit();
    const editor = flow.get('manual-account-editor');
    const icon = tile.querySelector('img');
    pending = Promise.withResolvers();
    const checking = editor.querySelector('.account-check').emit();
    assert.equal(icon.src, 'icons/account-disabled-pending.png');
    assert.equal(tile['aria-busy'], 'true');
    assert.equal(editor.querySelector('.account-status').textContent, 'Checking…');
    pending.resolve({ status: result });
    await checking;
    assert.equal(flow.requests.at(-1).payload.discover, undefined, 'disabled checks do not load inventory');
    assert.equal(icon.src, 'icons/account-disabled-' + appearance + '.png');
    assert.equal(tile['aria-busy'], 'false');
    assert.equal(editor.querySelector('.account-status').textContent, message);
    assert.equal(flow.get('accounts-list').children[1].querySelector('.account-enabled').querySelector('input').checked, false);
    assert.deepEqual(flow.config, before, 'authentication checks never enable the account or persist credentials');
    await tile.emit();
    assert.equal(editor.hidden, true);
    assert.equal(icon.src, 'icons/account-disabled-' + appearance + '.png', 'the saved-credential result remains visible after closing');
  }
});

test('account tiles open token fields when DOM queries return browser NodeLists rather than arrays', async () => {
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  const list = flow.get('accounts-list');
  const query = list.querySelectorAll.bind(list);
  // Browser NodeLists are indexed and iterable, but have no Array.find().
  list.querySelectorAll = (selector) => {
    const items = query(selector);
    return {
      ...items,
      length: items.length,
      item: (index) => items[index] ?? null,
      [Symbol.iterator]: () => items.values(),
    };
  };
  assert.equal(list.querySelectorAll('.account-row').find, undefined);
  const before = structuredClone(flow.config);
  for (const [index, token] of [
    [0, 'fabricated-refresh'],
    [1, 'fabricated-nest'],
  ]) {
    const tile = accountTile(flow.get, index);
    await tile.emit();
    const editor = flow.get('manual-account-editor');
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
  const flow = await deviceSettings(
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
    ['/accounts/test'],
  );
  const payload = flow.requests[0].payload;
  assert.equal(payload.discover, true);
  assert.deepEqual(payload.deviceOverrides, [{ serialNumber: 'MANUAL', custom: 'preserved' }]);
  assert.equal(payload.name, 'Home');
  assert.equal(payload.refreshToken, 'fabricated-refresh');
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Lawson');
  assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Entry');
  assert.equal(flow.config.homes, undefined);
  assert.deepEqual(flow.config.devices, [{ serialNumber: 'MANUAL', custom: 'preserved' }]);
  assert.equal(flow.get('native-save').disabled, true);
  await flow.get('discover-devices').emit();
  assert.equal(flow.requests.filter((request) => request.payload.discover === true).length, 2);
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Refreshed home');
});

test('startup skips disabled or unverified accounts and leaves manual discovery available', async () => {
  for (const accounts of [[], [{ name: 'Disabled', type: 'nest', access_token: 'fabricated', exclude: true }]]) {
    const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, { accounts });
    assert.equal(flow.requests.length, 0);
    assert.notEqual(flow.get('discover-devices').disabled, true);
    assert.equal(flow.get('add-home').hidden, false);
  }
  const flow = await deviceSettings(
    async () => ({ status: 'success', devices: [] }),
    [],
    async () => ({ status: 'failed' }),
  );
  assert.deepEqual(
    flow.requests.map((request) => request.route),
    ['/accounts/test'],
  );
  assert.notEqual(flow.get('discover-devices').disabled, true);
  await flow.get('discover-devices').emit();
  assert.equal(flow.requests.at(-1).route, '/accounts/test', 'manual refresh can retry an unverified account');
  assert.equal(flow.requests.at(-1).payload.discover, true);
});

test('automatic discovery rejects replies for superseded credentials and permits a refresh', async () => {
  const pending = Promise.withResolvers();
  const flow = await deviceSettings(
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
  const editor = flow.get('manual-account-editor');
  const token = editor.querySelectorAll('input').find((input) => input.value === 'fabricated-refresh');
  token.value = 'fabricated-replacement';
  await token.emit('input');
  await collapseAccount(flow.get);
  pending.resolve({ status: 'success', homes: [{ name: 'Stale home' }], devices: [] });
  await flow.ready;
  assert.equal(flow.get('home-gallery').children.length, 0);
  assert.equal(flow.get('device-discovery-status').textContent, 'Accounts changed. Discover homes and devices again.');
  assert.equal(flow.get('home-discovery-progress').hidden, true);
  assert.equal(flow.get('discover-devices')['aria-busy'], 'false');
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Current home');
});

test('closing settings during startup prevents later checks and automatic discovery', async () => {
  const pending = Promise.withResolvers();
  const flow = await deviceSettings(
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
  const pending = Promise.withResolvers();
  const flow = await deviceSettings(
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
  assert.equal(flow.requests.filter((request) => request.route === '/devices/discover').length, 0);
  assert.equal(flow.requests.length, 1);
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Manual home');
});

test('automatic discovery scopes accounts to verified credentials and marks skipped accounts as incomplete', async () => {
  const accounts = [
    { name: 'Good', type: 'googlehome', refreshToken: 'fabricated-good' },
    { name: 'Bad', type: 'nest', access_token: 'fabricated-bad' },
    { name: 'Disabled', type: 'nest', access_token: 'fabricated-disabled', exclude: true },
  ];
  const flow = await deviceSettings(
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
    ['/accounts/test', '/accounts/test'],
  );
  assert.equal(flow.requests[0].payload.refreshToken, accounts[0].refreshToken);
  assert.equal(
    flow.requests.every((entry) => entry.payload.discover === true),
    true,
  );
  assert.deepEqual(flow.config.accounts, accounts);
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Verified home');
  assert.equal(flow.get('device-discovery-status').textContent, 'Discovery may be incomplete.');
});

test('closing settings during automatic discovery ignores late inventory without changing the draft', async () => {
  const pending = Promise.withResolvers();
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    discover: () => pending.promise,
    waitForChecks: false,
  });
  await setImmediate();
  const before = structuredClone(flow.config);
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
  const flow = await deviceSettings(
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
  const home = flow.get('home-gallery').querySelector('.device-tile');
  await home.emit();
  const homeEditor = flow.get('homes-list').querySelector('.selected-home');
  const weather = homeEditor.querySelectorAll('input')[1];
  weather.checked = true;
  await weather.emit('change');
  await homeEditor.querySelector('.close-home-settings').emit();
  const before = structuredClone(flow.config);
  for (const [galleryId, removeClass, listId, closeClass] of [
    ['account-gallery', '.remove-account-tile', 'accounts-list', '.close-account-settings'],
    ['home-gallery', '.remove-home-tile-override', 'homes-list', '.close-home-settings'],
    ['device-gallery', '.remove-tile-override', 'devices-list', '.close-device-settings'],
    ['unmatched-gallery', '.remove-tile-override', 'devices-list', '.close-device-settings'],
  ]) {
    const tile = flow.get(galleryId).querySelector('.device-tile');
    const remove = tile.parentElement.querySelector(removeClass);
    assert.equal(remove.hidden, false);
    await tile.emit();
    assert.equal(remove.hidden, true, galleryId + ': only the panel close action remains visible');
    await tile.emit();
    assert.equal(remove.hidden, false, 'toggling closed restores removal');
    await tile.emit();
    assert.equal(remove.hidden, true);
    await flow.get(listId).querySelector(closeClass).emit();
    assert.equal(remove.hidden, false, 'panel close restores removal');
    assert.deepEqual(flow.config, before, 'changing visibility never removes an override or edits configuration');
  }
});

test('startup publishes each account inventory before green and preserves source preference across accounts', async () => {
  const pending = Promise.withResolvers();
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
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
  assert.match(accountTile(flow.get, 0).querySelector('img').src, /account-verified/);
  assert.match(accountTile(flow.get, 1).querySelector('img').src, /account-pending/);
  pending.resolve({ status: 'success', priority: 0, devices: [{ serialNumber: 'SAME', name: 'Lower priority', type: 'Camera' }] });
  await flow.ready;
  assert.equal(flow.requests.length, 2);
  assert.equal(flow.get('device-gallery').querySelectorAll('.device-tile').length, 1);
  assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Preferred');
  assert.match(accountTile(flow.get, 1).querySelector('img').src, /account-verified/);
});

test('valid startup authentication remains green when inventory fails or contains no devices', async () => {
  for (const status of ['failed', 'partial', 'success']) {
    const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      discover: async () => ({ status, devices: [], homes: [] }),
    });
    assert.match(accountTile(flow.get, 0).querySelector('img').src, /account-verified/);
    assert.equal(flow.requests.length, 1);
    assert.equal(
      flow.get('device-discovery-status').textContent,
      status === 'success'
        ? 'No homes or devices found.'
        : status === 'partial'
          ? 'Discovery may be incomplete.'
          : 'Unable to discover homes and devices. Check account connections or add a home or device manually.',
    );
  }
});

for (const automatic of [true, false]) {
  test((automatic === true ? 'startup' : 'refresh') + ' limits discovery to three accounts and publishes fast results', async () => {
    const slow = Promise.withResolvers();
    const others = Promise.withResolvers();
    const read = async ({ accounts }) => {
      const index = Number(accounts[0].name.slice(-1));
      if (index === 0) {
        return await slow.promise;
      }
      if (index === 1) {
        return { status: 'success', devices: [{ serialNumber: 'SHARED', name: 'Later account', type: 'Camera' }] };
      }
      return await others.promise;
    };
    const flow = await deviceSettings(read, [], undefined, {
      waitForChecks: automatic === false,
      accounts: Array.from({ length: 5 }, (_, index) => ({
        name: 'Account ' + index,
        type: 'nest',
        access_token: 'fabricated-' + index,
      })),
      discover: automatic === true ? read : async () => ({ status: 'success', devices: [] }),
    });
    const initial = flow.requests.length;
    const refreshing = automatic === true ? flow.ready : flow.get('discover-devices').emit();
    await setImmediate();
    const baseline = automatic === true ? 0 : initial;
    assert.equal(flow.requests.length - baseline, 4, 'one fast account frees one of the three initial worker slots');
    assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Later account');
    assert.match(accountTile(flow.get, 0).querySelector('img').src, /account-pending/);
    assert.match(accountTile(flow.get, 1).querySelector('img').src, /account-verified/);
    assert.equal(flow.get('open-connection').disabled, true, 'remaining checks keep manual connection actions blocked');
    slow.resolve({ status: 'success', devices: [{ serialNumber: 'SHARED', name: 'First account wins', type: 'Camera' }] });
    await setImmediate();
    assert.equal(flow.requests.length - baseline, 5);
    assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'First account wins');
    others.resolve({ status: 'success', devices: [] });
    await refreshing;
    assert.equal(flow.get('open-connection').disabled, false);
    assert.equal(flow.get('device-gallery').querySelectorAll('.device-tile').length, 1);
    assert.equal(flow.requests.every((request) => request.route === '/accounts/test' && request.payload.discover === true), true);
  });
}

test('switching tabs closes home, device and unmatched editors while retaining staged settings', async () => {
  const flow = await deviceSettings(
    async () => ({
      status: 'success',
      homes: [{ name: 'Lawson' }],
      devices: [{ serialNumber: 'KNOWN', name: 'Kitchen', type: 'Thermostat', homeName: 'Lawson' }],
    }),
    [{ serialNumber: 'MANUAL', name: 'Unmatched device', eveHistory: true }],
  );
  await flow.get('discover-devices').emit();
  for (const [tab, galleryId, listId, hostId] of [
    ['homes', 'home-gallery', 'homes-list', 'home-list-host'],
    ['devices', 'device-gallery', 'devices-list', 'device-list-host'],
    ['devices', 'unmatched-gallery', 'devices-list', 'device-list-host'],
  ]) {
    await flow.get('tab-' + tab).emit();
    const tile = flow.get(galleryId).querySelector('.device-tile');
    await tile.emit();
    const row = flow.get(listId).children.find((entry) => entry.hidden !== true);
    const toggle = row.querySelector('input');
    toggle.checked = true;
    await toggle.emit('change');
    await setImmediate();
    const staged = structuredClone(flow.config);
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

for (const status of ['success', 'failed', 'timeout']) {
  test('enabling and checking another account preserves discovered tiles and pickers: ' + status, async () => {
    const pending = Promise.withResolvers();
    let checking = false;
    const flow = await deviceSettings(
      async () => ({
        status: 'success',
        homes: [{ name: 'Lawson' }],
        devices: [{ serialNumber: 'KNOWN', name: 'Kitchen', type: 'Thermostat', homeName: 'Lawson' }],
      }),
      [],
      async () => (checking === true ? await pending.promise : { status: 'success' }),
    );
    await flow.get('discover-devices').emit();
    const home = flow.get('home-gallery').querySelector('.device-tile');
    const device = flow.get('device-gallery').querySelector('.device-tile');
    await accountTile(flow.get, 1).emit();
    const enabled = flow
      .get('accounts-list')
      .querySelectorAll('input')
      .find((input) => input.id === 'enabled-account-1');
    enabled.checked = true;
    await enabled.emit('change');
    await setImmediate();
    assert.equal(flow.config.accounts[1].exclude, false);
    assert.equal(flow.get('home-gallery').querySelector('.device-tile'), home);
    assert.equal(flow.get('device-gallery').querySelector('.device-tile'), device);
    const editor = flow.get('manual-account-editor');
    checking = true;
    const checked = editor.querySelector('.account-check').emit();
    await setImmediate();
    assert.equal(flow.get('home-gallery').querySelector('.device-tile'), home, 'tiles stay available while the check is pending');
    assert.equal(flow.get('device-gallery').querySelector('.device-tile'), device);
    pending.resolve({ status });
    await checked;
    assert.equal(flow.get('home-gallery').querySelector('.device-tile'), home, 'a connection result does not retire inventory');
    assert.equal(flow.get('device-gallery').querySelector('.device-tile'), device);
    assert.notEqual(flow.get('device-discovery-status').textContent, 'Accounts changed. Discover homes and devices again.');
    const saved = structuredClone(flow.config.accounts);
    const picker = flow.get('home-picker');
    picker.value = 'LAWSON';
    await picker.emit('change');
    await setImmediate();
    assert.deepEqual(flow.config.homes, [{ name: 'Lawson' }], 'previously discovered homes remain selectable');
    const devices = flow.get('device-picker');
    devices.value = 'KNOWN';
    await devices.emit('change');
    await setImmediate();
    assert.equal(flow.config.devices[0].serialNumber, 'KNOWN', 'previously discovered devices remain selectable');
    assert.deepEqual(flow.config.accounts, saved);
  });
}

test('enabling an account with the same credentials also preserves discovered inventory', async () => {
  const flow = await deviceSettings(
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
  const home = flow.get('home-gallery').querySelector('.device-tile');
  const device = flow.get('device-gallery').querySelector('.device-tile');
  await accountTile(flow.get, 1).emit();
  const enabled = flow
    .get('accounts-list')
    .querySelectorAll('input')
    .find((input) => input.id === 'enabled-account-1');
  enabled.checked = true;
  await enabled.emit('change');
  assert.equal(flow.get('home-gallery').querySelector('.device-tile'), home);
  assert.equal(flow.get('device-gallery').querySelector('.device-tile'), device);
});

for (const discoveryStatus of ['success', 'partial', 'failed', 'timeout']) {
  test('checking a newly enabled account merges its inventory without another discovery request: ' + discoveryStatus, async () => {
    const pending = Promise.withResolvers();
    let checking = false;
    const flow = await deviceSettings(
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
        assert.equal(route, '/accounts/test');
        assert.equal(payload.discover, true);
        assert.equal(payload.name, discoveryStatus === 'success' ? 'Staged rename' : 'Secondary');
        return await pending.promise;
      },
    );
    await flow.get('discover-devices').emit();
    const requests = flow.requests.length;
    await accountTile(flow.get, 1).emit();
    const enabled = flow
      .get('accounts-list')
      .querySelectorAll('input')
      .find((input) => input.id === 'enabled-account-1');
    enabled.checked = true;
    await enabled.emit('change');
    if (discoveryStatus === 'success') {
      const name = flow
        .get('manual-account-editor')
        .querySelectorAll('input')
        .find((input) => input.value === 'Secondary');
      name.value = 'Staged rename';
      await name.emit('input');
    }
    checking = true;
    const check = flow.get('manual-account-editor').querySelector('.account-check').emit();
    await setImmediate();
    assert.equal(flow.get('discover-devices').disabled, true);
    assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Old camera');
    const available = ['success', 'partial'].includes(discoveryStatus);
    pending.resolve({
      status: 'success',
      discoveryStatus,
      priority: 0,
      homes: available === true ? [{ name: 'Second home' }] : [],
      devices: available === true ? [{ serialNumber: 'NEW', name: 'New thermostat', type: 'Thermostat', homeName: 'Second home' }] : [],
    });
    await check;
    const names = () =>
      flow
        .get('device-gallery')
        .querySelectorAll('.device-tile-name')
        .map((name) => name.textContent);
    assert.deepEqual(names(), available === true ? ['Old camera', 'New thermostat'] : ['Old camera']);
    assert.equal(flow.get('home-gallery').querySelectorAll('.device-tile').length, available === true ? 2 : 1);
    assert.match(accountTile(flow.get, 1).querySelector('img').src, /account-verified/);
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

for (const preferred of ['source-priority', 'config-order']) {
  test('account check inventory merging preserves ' + preferred, async () => {
    let checking = false;
    const firstDisabled = preferred === 'config-order';
    const accounts = [
      {
        name: 'First',
        type: 'googlehome',
        refreshToken: 'fabricated-first',
        useHomeGraph: preferred === 'source-priority',
        exclude: firstDisabled,
      },
      { name: 'Second', type: 'nest', access_token: 'fabricated-second', exclude: firstDisabled === false },
    ];
    const original = {
      status: 'success',
      priority: preferred === 'source-priority' ? 1 : 0,
      devices: [{ serialNumber: 'SHARED', name: 'Original', type: 'Camera' }],
      homes: [],
    };
    const flow = await deviceSettings(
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
    const index = firstDisabled === true ? 0 : 1;
    await accountTile(flow.get, index).emit();
    const enabled = flow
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
  const pending = Promise.withResolvers();
  let checking = false;
  const flow = await deviceSettings(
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
  const check = flow.get('manual-account-editor').querySelector('.account-check').emit();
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
  const flow = await deviceSettings(
    async () => ({ status: 'success', devices: [{ serialNumber: 'OLD', name: 'Old device', type: 'Camera' }] }),
    [],
    async () => (checking === true ? result : { status: 'success' }),
  );
  await flow.get('discover-devices').emit();
  await accountTile(flow.get, 1).emit();
  const enabled = flow
    .get('accounts-list')
    .querySelectorAll('input')
    .find((input) => input.id === 'enabled-account-1');
  enabled.checked = true;
  await enabled.emit('change');
  checking = true;
  const check = () => flow.get('manual-account-editor').querySelector('.account-check').emit();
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
  assert.equal(flow.get('device-discovery-status').textContent, 'Discovery may be incomplete.');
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
  const flow = await ui();
  const tiles = flow.get('account-type-tiles').children;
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

for (const account of [
  { name: 'Disabled Google Home', type: 'googlehome', refreshToken: 'fabricated-refresh', exclude: true },
  { name: 'Disabled Google Nest', type: 'google', ...credentials, exclude: true },
  { name: 'Disabled Nest', type: 'nest', access_token: 'fabricated-nest', exclude: true },
]) {
  test('enabling and checking a disabled ' + account.type + ' account retains its enabled state', async () => {
    const flow = await deviceSettings(
      async () => ({ status: 'success', devices: [] }),
      [],
      async () => ({ status: 'success', discoveryStatus: 'success', devices: [], homes: [] }),
      { accounts: [account] },
    );
    await accountTile(flow.get, 0).emit();
    const row = flow.get('accounts-list').children[0].querySelector('.account-row');
    const enabled = row.querySelector('.account-enabled').querySelector('input');
    assert.equal(enabled.checked, false);
    enabled.checked = true;
    await enabled.emit('change');
    const editor = flow.get('manual-account-editor');
    await editor.querySelector('.account-check').emit();
    await collapseAccount(flow.get);
    assert.equal(flow.config.accounts[0].exclude, false);
    assert.equal(flow.requests.at(-1).route, '/accounts/test');
    assert.equal(flow.requests.at(-1).payload.discover, true);
    assert.equal(flow.requests.at(-1).payload.type, account.type);
    assert.equal(accountTile(flow.get, 0).querySelector('img').src, 'icons/account-verified.png');
    await accountTile(flow.get, 0).emit();
    assert.equal(flow.get('accounts-list').children[0].querySelector('.account-enabled').querySelector('input').checked, true);
    await collapseAccount(flow.get);
    await flow.get('native-save').emit();
    assert.equal(flow.persisted.accounts[0].exclude, false);
    assert.equal(flow.persisted.accounts[0].type, account.type);
  });
}

for (const state of ['success', 'failed', 'timeout']) {
  test('checking an enabled account shows verification progress and ' + state + ' without reverting Enabled', async () => {
    let finish = undefined;
    const response = new Promise((resolve) => {
      finish = resolve;
    });
    const flow = await deviceSettings(
      async () => ({ status: 'success', devices: [] }),
      [],
      async () => response,
      { accounts: [{ name: 'Disabled', type: 'nest', access_token: 'fabricated-nest', exclude: true }] },
    );
    await accountTile(flow.get, 0).emit();
    const enabled = flow.get('accounts-list').children[0].querySelector('.account-enabled').querySelector('input');
    enabled.checked = true;
    await enabled.emit('change');
    const checking = flow.get('manual-account-editor').querySelector('.account-check').emit();
    await setImmediate();
    assert.equal(accountTile(flow.get, 0).querySelector('img').src, 'icons/account-pending.png');
    finish({ status: state, discoveryStatus: 'success', devices: [], homes: [] });
    await checking;
    assert.equal(
      accountTile(flow.get, 0).querySelector('img').src,
      'icons/account-' + { success: 'verified', failed: 'failed', timeout: 'timeout' }[state] + '.png',
    );
    await flow.get('native-save').emit();
    assert.equal(flow.persisted.accounts[0].exclude, false);
  });
}

test('editing another account during a check stages it without starting another request', async () => {
  const pending = Promise.withResolvers();
  let checking = false;
  const flow = await deviceSettings(
    async () => ({ status: 'success', devices: [] }),
    [],
    async () => (checking === true ? pending.promise : { status: 'success' }),
  );
  await accountTile(flow.get, 0).emit();
  checking = true;
  const first = flow.get('manual-account-editor').querySelector('.account-check').emit();
  await setImmediate();
  const before = flow.requests.length;
  await accountTile(flow.get, 1).emit();
  const token = flow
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
  const pending = Promise.withResolvers();
  const flow = await deviceSettings(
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
  const enabled = flow.get('accounts-list').children[1].querySelector('.account-enabled').querySelector('input');
  enabled.checked = false;
  await enabled.emit('change');
  assert.equal(accountTile(flow.get, 1).querySelector('img').src, 'icons/account-disabled.png');
  assert.equal(accountTile(flow.get, 1)['aria-busy'], 'false');
  await collapseAccount(flow.get);
  pending.resolve({ status: 'success', devices: [], homes: [] });
  await flow.ready;
  assert.equal(accountTile(flow.get, 0)['aria-busy'], 'false');
  assert.equal(accountTile(flow.get, 1).querySelector('img').src, 'icons/account-disabled.png');
  await flow.get('discover-devices').emit();
  assert.equal(accountTile(flow.get, 0).querySelector('img').src, 'icons/account-verified.png');
  assert.equal(accountTile(flow.get, 1).querySelector('img').src, 'icons/account-disabled.png');
});

for (const state of ['success', 'failed', 'timeout', 'throws']) {
  test('manual discovery replaces pending account badges with ' + state, async () => {
    const pending = Promise.withResolvers();
    const flow = await deviceSettings(async () => pending.promise, []);
    const refreshing = flow.get('discover-devices').emit();
    await setImmediate();
    assert.equal(accountTile(flow.get, 0).querySelector('img').src, 'icons/account-pending.png');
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
      accountTile(flow.get, 0).querySelector('img').src,
      'icons/account-' + { success: 'verified', failed: 'failed', timeout: 'timeout', throws: 'failed' }[state] + '.png',
    );
    assert.equal(accountTile(flow.get, 0)['aria-busy'], 'false');
  });
}

for (const finalStatus of ['partial', 'success']) {
  test('manual discovery retains partial identities and replaces complete snapshots: ' + finalStatus, async () => {
    let result = {
      status: 'success',
      devices: [{ serialNumber: 'OLD', name: 'Old camera', type: 'Camera' }],
      homes: [{ name: 'Old home' }],
    };
    const flow = await deviceSettings(async () => result, [{ serialNumber: 'OLD', custom: 'preserved' }]);
    await flow.get('discover-devices').emit();
    const before = structuredClone(flow.config);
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
  const pending = Promise.withResolvers();
  const flow = await deviceSettings(async () => pending.promise, []);
  const refreshing = flow.get('discover-devices').emit();
  await setImmediate();
  await accountTile(flow.get, 0).emit();
  const check = flow.get('manual-account-editor').querySelector('.account-check');
  const before = flow.requests.length;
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
  assert.equal(accountTile(flow.get, 0).querySelector('img').src, 'icons/account-verified.png');
});

test('partial manual discovery retains a failed account inventory without claiming completeness', async () => {
  let failing = false;
  const camera = (serialNumber) => ({ serialNumber, name: serialNumber, type: 'Camera' });
  const flow = await deviceSettings(
    async ({ accounts }) => {
      const second = accounts[0].name === 'Second';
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
  assert.equal(flow.get('device-discovery-status').textContent, 'Discovery may be incomplete.');
  assert.equal(accountTile(flow.get, 1).querySelector('img').src, 'icons/account-timeout.png');
});

test('enabling an account during discovery stages it without a conflicting request', async () => {
  const pending = Promise.withResolvers();
  const flow = await deviceSettings(async () => pending.promise, []);
  const refresh = flow.get('discover-devices').emit();
  await setImmediate();
  await accountTile(flow.get, 1).emit();
  const enabled = flow.get('accounts-list').children[1].querySelector('.account-enabled').querySelector('input');
  enabled.checked = true;
  await enabled.emit('change');
  const before = flow.requests.length;
  await collapseAccount(flow.get);
  assert.equal(flow.requests.length, before);
  pending.resolve({ status: 'success', devices: [], homes: [] });
  await refresh;
  assert.equal(flow.requests.length, before);
  await flow.get('native-save').emit();
  assert.equal(flow.persisted.accounts[1].exclude, false);
});

test('native Save waits for queued drafts and permits an unchanged open account editor', async () => {
  const one = Promise.withResolvers();
  const two = Promise.withResolvers();
  let stages = 0;
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    stage: async () => (++stages === 1 ? one.promise : two.promise),
  });
  const path = flow.get('options-fields').querySelector('input');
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
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    stage: async () => {
      if (fail === true) {
        throw new Error('fabricated-secret-token');
      }
    },
  });
  const path = flow.get('options-fields').querySelector('input');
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

for (const appearance of ['light', 'dark', 'unavailable']) {
  test('content appearance follows the host with a system fallback: ' + appearance, async () => {
    const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      appearance,
      appearanceError: appearance === 'unavailable',
    });
    assert.equal(flow.document.documentElement['data-appearance'], appearance === 'unavailable' ? 'light' : appearance);
  });
}

for (const account of [
  { name: 'Google', type: 'google', ...credentials, key: 'issueToken', invalid: 'https://untrusted.invalid/token' },
  { name: 'Nest', type: 'nest', access_token: 'fabricated-nest-token', key: 'access_token', invalid: '' },
  { name: 'Home', type: 'googlehome', refreshToken: 'fabricated-refresh', key: 'refreshToken', invalid: '' },
]) {
  test('invalid staged ' + account.type + ' credentials remain editable after collapsing and never reach a check', async () => {
    const { key, invalid, ...original } = account;
    const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      accounts: [{ ...original, exclude: true, custom: { preserve: true } }],
    });
    await accountTile(flow.get, 0).emit();
    const editor = flow.get('manual-account-editor');
    const input = editor.querySelectorAll('input').find((input) => input.value === original[key]);
    input.value = invalid;
    await input.emit('input');
    const before = flow.requests.length;
    await editor.querySelector('.account-check').emit();
    assert.equal(flow.requests.length, before, 'invalid credentials cannot select a network destination or start authentication');
    await collapseAccount(flow.get);
    assert.equal(flow.get('native-save').disabled, true);
    assert.match(flow.get('save-status').textContent, /valid sign-in fields/);
    await accountTile(flow.get, 0).emit();
    const reopened = editor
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
    reopened.value = original[key];
    await reopened.emit('input');
    const name = editor.querySelector('input');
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
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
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
  const editor = flow.get('manual-account-editor');
  assert.deepEqual(
    editor.querySelectorAll('button').map((button) => button.textContent),
    ['Check connection'],
  );
  const deviceId = editor.querySelectorAll('input').find((input) => input.value === '11111111-2222-3333-4444-555555555555');
  deviceId.value = '';
  await deviceId.emit('input');
  await collapseAccount(flow.get);
  assert.equal(Object.hasOwn(flow.config.accounts[0], 'deviceId'), false);
  assert.equal(flow.get('native-save').disabled, false);
  await flow.get('native-close').emit();
  assert.equal(flow.persisted, undefined);
});

for (const host of ['dark', 'light']) {
  test('injected Homebridge ' + host + ' mode overrides a conflicting SDK/browser fallback', async () => {
    const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      appearance: host === 'dark' ? 'light' : 'dark',
      bodyClasses: ['config-ui-x-orange', ...(host === 'dark' ? ['dark-mode'] : [])],
    });
    assert.equal(flow.document.documentElement['data-appearance'], host);
  });
}

test('automatic startup waits for Homebridge ready before reading its supplied appearance', async () => {
  const previous = globalThis.window;
  const bridge = new EventTarget();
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
  const bodyClasses = ['config-ui-x-orange', 'dark-mode'];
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

for (const existing of [false, true]) {
  test('invalid device input survives editor navigation without staging it: existing=' + existing, async () => {
    const flow = await deviceSettings(
      async () => ({
        status: 'success',
        devices: [{ serialNumber: 'CAMERA', name: 'Entry', type: 'Camera' }],
      }),
      existing === true ? [{ serialNumber: 'CAMERA', maxStreams: 3 }] : [],
    );
    await flow.get('discover-devices').emit();
    await flow.get('tab-devices').emit();
    const tile = flow.get('device-gallery').querySelector('.device-tile');
    await tile.emit();
    let editor = flow.get('devices-list').querySelector('.selected-device');
    const limit = editor
      .querySelectorAll('.field')
      .find((row) => row['data-option'] === 'maxStreams')
      .querySelector('input');
    limit.value = '99';
    limit.validity = { valid: false };
    await limit.emit('input');
    await flow.get('tab-options').emit();
    const path = flow.get('options-fields').querySelector('input');
    path.value = '/custom/ffmpeg';
    await path.emit('input');
    await setImmediate();
    assert.equal(flow.get('native-save').disabled, true, 'a different valid edit cannot hide unfinished device input');
    assert.equal(flow.config.devices[0]?.maxStreams, existing === true ? 3 : undefined);
    await flow.get('tab-devices').emit();
    await tile.emit();
    editor = flow.get('devices-list').querySelector('.selected-device');
    const restored = editor
      .querySelectorAll('.field')
      .find((row) => row['data-option'] === 'maxStreams')
      .querySelector('input');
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
  const flow = await deviceSettings(async () => ({ status: 'failed', devices: [] }), []);
  await flow.get('add-home').emit();
  let editor = flow.get('homes-list').querySelector('.override-row');
  const name = editor
    .querySelectorAll('.field')
    .find((row) => row['data-option'] === 'name')
    .querySelector('input');
  name.value = 'Original';
  await name.emit('input');
  const elevation = editor
    .querySelectorAll('.field')
    .find((row) => row['data-option'] === 'elevation')
    .querySelector('input');
  elevation.value = '1.5';
  elevation.validity = { valid: false };
  await elevation.emit('input');
  name.value = 'Renamed';
  await name.emit('input');
  await name.emit('blur');
  editor = flow.get('homes-list').querySelector('.override-row');
  const restored = editor
    .querySelectorAll('.field')
    .find((row) => row['data-option'] === 'elevation')
    .querySelector('input');
  assert.equal(restored.value, '1.5');
  assert.equal(restored.validity.valid, false);
  assert.equal(flow.get('native-save').disabled, true);
  await editor.querySelector('.override-actions').querySelector('button').emit();
  await setImmediate();
  assert.equal(flow.get('native-save').disabled, false);
  assert.deepEqual(flow.config.homes, []);
});

for (const failure of [false, true]) {
  test('adding an account locks the checked form until staging settles: failure=' + failure, async () => {
    const pending = Promise.withResolvers();
    const flow = await ui(undefined, configs, () => pending.promise);
    flow.get('issue-token').value = credentials.issueToken;
    flow.get('account-cookie').value = credentials.cookie;
    await flow.get('connect').emit();
    const adding = flow.get('use-account').emit();
    await setImmediate();
    for (const id of ['account-name', 'account-type', 'connect', 'issue-token', 'account-cookie', 'field-test', 'use-homegraph']) {
      assert.equal(flow.get(id).disabled, true, id + ' cannot change the checked snapshot while staging');
    }
    for (const button of flow.get('account-type-tiles').children) {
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
    assert.notEqual(flow.get('connect').disabled, true);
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
  const pending = Promise.withResolvers();
  const stages = [];
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    stage: async (next) => {
      stages.push(structuredClone(next));
      if (stages.length === 1) {
        await pending.promise;
      }
    },
  });
  const path = flow.get('options-fields').querySelector('input');
  path.value = '/first/ffmpeg';
  await path.emit('input');
  await setImmediate();
  for (const value of ['/second/ffmpeg', '/third/ffmpeg', '/latest/ffmpeg']) {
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
  const flow = await deviceSettings(async () => ({ status: 'success', devices }), []);
  await flow.get('discover-devices').emit();
  await flow.get('device-gallery').querySelector('.device-tile').emit();
  const editor = flow.get('devices-list').querySelector('.selected-device');
  const limit = editor
    .querySelectorAll('.field')
    .find((row) => row['data-option'] === 'maxStreams')
    .querySelector('input');
  limit.value = '99';
  limit.validity = { valid: false };
  await limit.emit('input');
  const path = flow.get('options-fields').querySelector('input');
  path.value = '/custom/ffmpeg';
  await path.emit('input');
  devices = [];
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('devices-list').querySelector('.selected-device'), null);
  assert.equal(flow.get('native-save').disabled, true);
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
  const make = (tag, className, text) => {
    const element = new SettingsElement();
    element.tag = tag;
    element.className = className;
    element.textContent = text ?? '';
    element.remove = () => {
      element.parentElement?.replaceChildren(...element.parentElement.children.filter((child) => child !== element));
    };
    return element;
  };
  const host = { head: make('head'), createElement: (tag) => make(tag) };
  const source = document.getElementById('project-header');
  source.hidden = false;
  const logo = make('img', 'project-logo');
  logo.src = 'http://localhost/api/plugins/settings-ui/homebridge-nest-accfactory/icons/logo.png';
  logo.alt = 'Nest Accfactory project logo';
  const heading = make('h1', undefined, 'Nest Accfactory');
  const website = make('a', 'project-website', 'Your Nest devices. In Apple Home.');
  website.href = 'https://n0rt0nthec4t.dev/homebridge-nest-accfactory';
  website.getAttribute = () => 'Project website (opens in a new tab)';
  source.append(logo, heading, website);
  const title = make('h4', 'modal-title');
  title.id = 'native-dialog-title';
  title.ownerDocument = host;
  const original = make('span', undefined, 'Nest Accfactory');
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
  const header = make('header', 'modal-header');
  const divider = make('hr');
  header.append(title, footer.close, divider);
  const frame = make('iframe');
  const body = make('div', 'modal-body');
  body.append(frame);
  const nativeFooter = make('footer', 'modal-footer');
  nativeFooter.append(footer.save);
  const modal = make('section', 'modal-content');
  modal.append(header, body, nativeFooter);
  document.defaultView.frameElement = frame;
  document.baseURI = 'http://localhost/api/plugins/settings-ui/homebridge-nest-accfactory/index.html';
  return { host, source, title, original, header, divider, modal, nativeFooter, close: footer.close, save: footer.save };
}

test('dialog branding replaces only the native title and restores it on close', async () => {
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, { header: dialogHeaderFixture });
  const fixture = flow.headerFixture;
  assert.equal(fixture.source.hidden, true);
  const brand = fixture.title.querySelector('.nest-dialog-brand');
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
  const enabled = flow.get('accounts-list').children[0].querySelector('.account-enabled').querySelector('input');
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

for (const mode of ['cross-origin', 'missing title', 'stylesheet failure']) {
  test('dialog branding retains its inline fallback for ' + mode, async () => {
    const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      header: (document, footer) => {
        const fixture = dialogHeaderFixture(document, footer);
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
    const fixture = flow.headerFixture;
    if (mode === 'stylesheet failure') {
      await fixture.host.head.children[0].emit('error');
    }
    assert.equal(fixture.source.hidden, false);
    assert.equal(fixture.host.head.children.length, 0);
    assert.deepEqual(fixture.title.children, [fixture.original]);
    assert.equal(flow.get('native-save').disabled, true, 'fallback preserves native validation state');
  });
}

for (const appearance of ['light', 'dark']) {
  test('dialog branding receives the resolved ' + appearance + ' palette independently of the host accent', async () => {
    const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      header: dialogHeaderFixture,
      appearance: appearance === 'dark' ? 'light' : 'dark',
      bodyClasses: ['config-ui-x-orange', ...(appearance === 'dark' ? ['dark-mode'] : [])],
    });
    assert.equal(flow.headerFixture.title.querySelector('.nest-dialog-brand')['data-appearance'], appearance);
    assert.equal(flow.document.documentElement['data-appearance'], appearance);
  });
}

for (const status of ['success', 'failed', 'timeout']) {
  test('saved home and device fallback forms wait for initial discovery: ' + status, async () => {
    const pending = Promise.withResolvers();
    const savedHome = { name: 'Lawson', exclude: true, weather: true };
    const savedDevice = { serialNumber: 'KNOWN', name: 'Kitchen', eveHistory: false };
    const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [savedDevice], undefined, {
      waitForChecks: false,
      homes: [savedHome],
      discover: async () => pending.promise,
    });
    await setImmediate();
    assert.equal(flow.get('home-discovery-progress').hidden, false);
    assert.equal(flow.get('homes-list').children[0].hidden, true);
    assert.equal(flow.get('devices-list').children[0].hidden, true);
    pending.resolve({
      status,
      homes: status === 'success' ? [{ name: 'Lawson' }] : [],
      devices: status === 'success' ? [{ serialNumber: 'KNOWN', name: 'Kitchen', type: 'Thermostat', homeName: 'Lawson' }] : [],
    });
    await flow.ready;
    assert.equal(flow.get('home-discovery-progress').hidden, true);
    assert.equal(flow.get('homes-list').children[0].hidden, status === 'success');
    assert.equal(flow.get('devices-list').children[0].hidden, status === 'success');
    assert.equal(flow.get('home-gallery').querySelectorAll('.device-tile').length, status === 'success' ? 1 : 0);
    assert.deepEqual(flow.config.homes, [savedHome]);
    assert.deepEqual(flow.config.devices, [savedDevice]);
  });
}

for (const status of ['success', 'partial', 'failed']) {
  test('opening an untouched manual device editor during discovery leaves no blank override: ' + status, async () => {
    const pending = Promise.withResolvers();
    const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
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
      const toggle = flow.get('devices-list').querySelector('input');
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
  const pending = Promise.withResolvers();
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    waitForChecks: false,
    discover: async () => pending.promise,
  });
  await setImmediate();
  await flow.get('add-device').emit();
  const row = flow.get('devices-list').children.at(-1);
  const description = row.querySelectorAll('.field').find((field) => field['data-option'] === 'name').querySelector('input');
  description.value = 'Unlisted camera';
  await description.emit('input');
  pending.resolve({ status: 'success', devices: [{ serialNumber: 'KNOWN', name: 'Kitchen', type: 'Thermostat' }] });
  await flow.ready;
  assert.deepEqual(flow.config.devices, [{ serialNumber: '', name: 'Unlisted camera' }]);
  assert.equal(flow.get('devices-list').children[0].hidden, false);
  assert.match(flow.get('save-status').textContent, /serial number/);
  assert.equal(flow.get('native-save').disabled, true);
  const serial = flow.get('devices-list').children[0].querySelectorAll('.field')
    .find((field) => field['data-option'] === 'serialNumber').querySelector('input');
  serial.value = 'MANUAL';
  await serial.emit('input');
  await setImmediate();
  assert.equal(flow.get('save-status').textContent, '');
  assert.equal(flow.get('native-save').disabled, false);
});

for (const status of ['success', 'partial', 'failed']) {
  test('untouched manual home editor retires after discovery without a stale warning: ' + status, async () => {
    const pending = Promise.withResolvers();
    const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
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
      assert.equal(flow.get('home-picker-field').hidden, false);
      assert.equal(flow.get('home-tools').hidden, false);
      flow.get('home-picker').value = 'LAWSON';
      await flow.get('home-picker').emit('change');
      assert.deepEqual(flow.config.homes, [{ name: 'Lawson' }]);
      assert.equal(flow.get('homes-list').querySelector('.override-row').hidden, false);
      assert.equal(flow.get('home-picker-field').hidden, true, 'the picker hides once all discovered homes have overrides');
      await flow.get('tab-devices').emit();
      await setImmediate();
      assert.equal(flow.get('save-status').textContent, '');
      assert.equal(flow.get('native-save').disabled, false);
      await flow.get('native-save').emit();
      assert.deepEqual(flow.persisted.homes, [{ name: 'Lawson' }]);
    }
  });
}

for (const edit of ['weather', 'elevation', 'invalid-elevation', 'name']) {
  test('discovery preserves manual home edits: ' + edit, async () => {
    const pending = Promise.withResolvers();
    const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
      waitForChecks: false,
      discover: async () => pending.promise,
    });
    await setImmediate();
    await flow.get('add-home').emit();
    const key = edit === 'invalid-elevation' ? 'elevation' : edit;
    const input = flow.get('homes-list').querySelectorAll('.field')
      .find((field) => field['data-option'] === key).querySelector('input');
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
    const row = flow.get('homes-list').querySelector('.override-row');
    assert.equal(row.hidden, false);
    if (edit === 'name') {
      assert.deepEqual(flow.config.homes, [{ name: 'Other home' }]);
      assert.equal(flow.get('save-status').textContent, '');
    } else if (edit === 'invalid-elevation') {
      const restored = row.querySelectorAll('.field').find((field) => field['data-option'] === 'elevation').querySelector('input');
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
  const rows = flow.get('options-fields').querySelectorAll('.setting-row');
  const path = rows.find((row) => row['data-option'] === 'ffmpegPath');
  return {
    path: path.querySelector('input'),
    check: path.querySelector('button'),
    message: path.querySelector('.ffmpeg-check-status'),
    hardware: rows.find((row) => row['data-option'] === 'ffmpegHWAccel').querySelector('input'),
    transcode: rows.find((row) => row['data-option'] === 'ffmpegTranscode').querySelector('input'),
  };
}

for (const hardware of [false, true]) {
  test('FFmpeg UI applies verified hardware availability globally and per camera without changing preferences: ' + hardware, async () => {
    const flow = await deviceSettings(
      async () => ({ status: 'success', devices: [{ serialNumber: 'CAMERA', name: 'Front', type: 'Camera' }] }),
      [{ serialNumber: 'CAMERA', ffmpegHWAccel: true }],
      async () => ({ status: 'ready', version: '8.0', hardware }),
      { options: { ffmpegHWAccel: true } },
    );
    await flow.get('discover-devices').emit();
    await flow.get('device-gallery').querySelector('.device-tile').emit();
    const camera = () => flow.get('devices-list').querySelectorAll('.setting-row')
      .find((row) => row['data-option'] === 'ffmpegHWAccel').querySelector('input');
    const fields = ffmpegFields(flow);
    assert.equal(
      flow.requests.some((request) => request.route === '/ffmpeg/check'),
      false,
      'opening settings does not probe FFmpeg',
    );
    assert.equal(fields.hardware.disabled, false);
    const before = structuredClone(flow.config);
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
    assert.notEqual(fields.transcode.disabled, true);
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

for (const result of [
  { status: 'unavailable' },
  { status: 'unsupported', version: '7.1', requiredVersion: '8.0', missing: [] },
  { status: 'unsupported', version: '8.0', requiredVersion: '8.0', missing: ['libfdk_aac encoder'] },
  { status: 'timeout' },
  { status: 'failed' },
]) {
  test('FFmpeg UI explains failed checks without treating hardware as unavailable: ' + JSON.stringify(result), async () => {
    const flow = await deviceSettings(
      async () => ({ status: 'failed', devices: [] }),
      [],
      async () => result,
    );
    const fields = ffmpegFields(flow);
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
  const pending = Promise.withResolvers();
  const flow = await deviceSettings(
    async () => ({ status: 'failed', devices: [] }),
    [],
    async (route) => (route === '/ffmpeg/check' ? pending.promise : { status: 'success' }),
    { options: { ffmpegPath: '/old/ffmpeg', ffmpegHWAccel: true } },
  );
  const fields = ffmpegFields(flow);
  const checking = fields.check.emit();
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
  const flow = await deviceSettings(
    async () => ({ status: 'failed', devices: [] }),
    [],
    async (route) => {
      if (route === '/ffmpeg/check') {
        throw new Error('private-process-error');
      }
      return { status: 'success' };
    },
  );
  const fields = ffmpegFields(flow);
  await fields.check.emit();
  assert.equal(fields.message.textContent, 'Unable to check FFmpeg — try again');
  assert.equal(fields.hardware.disabled, false);
  assert.equal(fields.check.disabled, false);
});

for (const result of ['success', 'failed', 'timeout']) {
  test('closing settings retires an explicit account check without late UI changes: ' + result, async () => {
    const pending = Promise.withResolvers();
    const flow = await deviceSettings(
      async () => ({ status: 'success', devices: [] }),
      [],
      () => pending.promise,
      { accounts: [{ name: 'Disabled', type: 'nest', access_token: 'fabricated-nest', exclude: true }] },
    );
    await accountTile(flow.get, 0).emit();
    const editor = flow.get('manual-account-editor');
    const checking = editor.querySelector('.account-check').emit();
    const feedback = editor.querySelector('.connection-feedback');
    const before = structuredClone(flow.config);
    await flow.get('native-close').emit();
    const badge = accountTile(flow.get, 0).querySelector('img').src;
    const message = feedback.textContent;
    pending.resolve({
      status: result,
      discoveryStatus: 'success',
      devices: [{ serialNumber: 'LATE', name: 'Late camera', type: 'Camera' }],
      homes: [{ name: 'Late home' }],
    });
    await checking;
    assert.equal(accountTile(flow.get, 0).querySelector('img').src, badge);
    assert.equal(feedback.textContent, message);
    assert.equal(flow.get('device-gallery').children.length, 0);
    assert.equal(flow.get('home-gallery').children.length, 0);
    assert.deepEqual(flow.config, before);
  });
}

test('wizard verification becomes an account badge only after staging succeeds and survives a retry', async () => {
  let rejectStage = true;
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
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
  assert.equal(flow.config.accounts.length, 1);
  assert.equal(accountTile(flow.get, 0).querySelector('img').src, 'icons/account-verified.png');
  assert.equal(flow.requests.length, 1, 'staging retry reuses the verified form without another request');
  assert.equal(flow.persisted, undefined, 'Homebridge still owns the final Save');
});

test('adding a checked account preserves existing verification and requires no repeated check', async () => {
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), []);
  assert.equal(accountTile(flow.get, 0).querySelector('img').src, 'icons/account-verified.png');
  await flow.get('open-connection').emit();
  flow.get('google-home-refresh').value = 'fabricated-added-account-refresh';
  await flow.get('connect').emit();
  const requests = flow.requests.length;
  await flow.get('use-account').emit();
  assert.equal(flow.config.accounts.length, 3);
  for (const index of [0, 2]) {
    assert.equal(accountTile(flow.get, index).querySelector('img').src, 'icons/account-verified.png');
  }
  assert.equal(flow.requests.length, requests);
});
