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
async function ui(request, initial = configs) {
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
    updatePluginConfig: async (next) => updates.push(next),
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
    assert.equal(flow.get('connection-status').textContent, 'Connection successful');
    assert.equal(flow.get('connection-status').className, 'account-status account-verified text-success');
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
  const get = document.getElementById;
  get('manual-account-editor').hidden = true;
  let requests = [];
  let saves = 0;
  let failSave = false;
  let closes = 0;
  let checkedStatus = 'success';
  let deferredCheck;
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
      ['Cancel', 'Check connection', 'Apply account'],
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
    await editor
      .querySelectorAll('button')
      .find((entry) => entry.textContent === 'Apply account')
      .handlers.get('click')();
    assert.equal(current[0].accounts[index].type, before.type);
    const restoredEdit = accountTile(get, index);
    assert.equal(restoredEdit.scrollCalls ?? 0, 0);
    assert.deepEqual(restoredEdit.focusOptions, { preventScroll: true });
    assert.equal(cards()[index].querySelector('.account-name').textContent, before.name);

    const reopen = accountTile(get, index);
    await reopen.handlers.get('click')({ currentTarget: reopen });
    const name = editor.querySelectorAll('input')[0];
    name.value = 'Discard this name';
    await name.handlers.get('change')();
    await editor
      .querySelectorAll('button')
      .find((entry) => entry.textContent === 'Cancel')
      .handlers.get('click')();
    assert.equal(cards()[index].querySelector('.account-name').textContent, before.name);
    assert.equal(current[0].accounts[index].name, before.name);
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
  assert.match(markup, /id="accounts-settings"[\s\S]*?id="discover-devices"[\s\S]*?id="homes-settings"/);
  assert.match(markup, /id="devices-settings"[^>]+role="tabpanel"/);
  assert.equal(get('open-connection').disabled, false);
  assert.equal(get('save-settings').disabled, true);
  await get('save-settings').handlers.get('click')();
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
      card.querySelectorAll('button').some((button) => button.textContent === 'Discover homes and devices'),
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
  assert.equal(get('save-settings').disabled, true, 'Connection checks do not change configuration');
  // Card toggles stage only exclude, preserving credentials and checked status.
  const beforeToggle = structuredClone(current[0].accounts[2]);
  const requestCount = requests.length;
  let enabled = cards()[2].querySelector('input');
  enabled.checked = true;
  await enabled.handlers.get('change')();
  await setImmediate();
  assert.deepEqual(current[0].accounts[2], { ...beforeToggle, exclude: false });
  assert.equal(get('save-settings').disabled, false);
  assert.equal(cards()[2].className.includes('account-excluded'), false);
  assert.equal(cards()[2].querySelector('.account-name').querySelector('.account-verified').title, 'Connection checked successfully');
  enabled = cards()[2].querySelector('input');
  enabled.checked = false;
  await enabled.handlers.get('change')();
  await setImmediate();
  assert.deepEqual(current[0].accounts[2], beforeToggle);
  assert.equal(get('save-settings').disabled, true, 'Reverting the toggle restores the saved draft');
  // Accounts without an explicit exclude:false also return to the same enabled state.
  let defaultEnabled = cards()[1].querySelector('input');
  defaultEnabled.checked = false;
  await defaultEnabled.handlers.get('change')();
  await setImmediate();
  assert.equal(get('save-settings').disabled, false);
  defaultEnabled = cards()[1].querySelector('input');
  defaultEnabled.checked = true;
  await defaultEnabled.handlers.get('change')();
  await setImmediate();
  assert.equal(get('save-settings').disabled, true);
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
  assert.equal(get('save-settings').disabled, true);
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
  await editor
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Apply account')
    .handlers.get('click')();
  pending.resolve({ status: 'success' });
  await checking;
  const status = cards()[1].querySelector('.account-status');
  assert.equal(status.title, 'Not checked');
  assert.equal(status.className.includes('text-success'), false);
  assert.equal(current[0].accounts[1].access_token, 'replacement-nest-token');
  assert.equal(current[0].accounts[1].exclude, excludedBeforeEdit);
  assert.equal(saves, 0);
  assert.equal(get('save-settings').disabled, false);
  failSave = true;
  await get('save-settings').handlers.get('click')();
  assert.equal(saves, 1);
  assert.equal(closes, 0);
  assert.equal(get('save-settings').disabled, false, 'Failed saves remain retryable');
  failSave = false;
  await get('save-settings').handlers.get('click')();
  assert.equal(saves, 2);
  assert.equal(closes, 1);
  assert.equal(get('save-settings').disabled, true);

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
  assert.equal(get('save-settings').disabled, false, 'removal still uses the normal Save flow');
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
    'No accounts connected. Connect an account to get started.',
  );
  assert.equal(get('open-connection').disabled, false, 'Nest setup remains available with no configured accounts');
});

for (const changedField of ['refreshToken', 'deviceId']) {
  test('Google Home check cannot move to another account with a different ' + changedField, async () => {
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
    let draft = [{ platform: 'NestAccfactory', accounts: [first, { ...first, name: 'B', [changedField]: 'fabricated-replacement' }] }];
    let finishCheck;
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
  test('inline ' + type + ' checks edited credentials and scopes verification to Apply', async () => {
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
    assert.equal(configs[0].accounts[0][field], initial[field], 'checking must not apply the input');
    assert.equal(editor.querySelector('.account-status').textContent, 'Connection successful');
    assert.equal(editor.querySelector('.account-status').className.includes('account-verified'), true);
    assert.equal(editor.querySelector('.account-status').className.includes('text-success'), true);
    await editor
      .querySelectorAll('button')
      .find((button) => button.textContent === 'Apply account')
      .handlers.get('click')();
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
      const feedback = editor.querySelector('.account-status');
      assert.equal(feedback.className.includes(status === 'timeout' ? 'account-warning' : 'account-error'), true);
      assert.equal(feedback.className.includes('text-danger'), status === 'failed');
    }
    const pending = Promise.withResolvers();
    reply = pending.promise;
    let checking = check.handlers.get('click')();
    token.value = 'fabricated-newer';
    await token.handlers.get('change')();
    pending.resolve({ status: 'success' });
    await checking;
    assert.equal(editor.querySelector('.account-status').textContent, '', 'ignore success for superseded input');
    assert.equal(editor.querySelector('.account-verified'), null);
    assert.equal(check.disabled, false);

    const cancelled = Promise.withResolvers();
    reply = cancelled.promise;
    checking = check.handlers.get('click')();
    await editor
      .querySelectorAll('button')
      .find((button) => button.textContent === 'Cancel')
      .handlers.get('click')();
    cancelled.resolve({ status: 'success' });
    await checking;
    assert.equal(configs[0].accounts[0][field], 'fabricated-edited');
    assert.equal(
      get('accounts-list').querySelector('.account-name').querySelector('.account-verified').title,
      'Connection checked successfully',
    );
    assert.equal(editor.hidden, true);
  });
}

for (const changed of ['google-home-refresh', 'google-home-device', 'field-test', 'use-homegraph']) {
  test('Add invalidates the connection check when changing ' + changed, async () => {
    let deferred;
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
      matchMedia: (query) => (query === '(max-width: 420px)' ? singleColumn : query === '(min-width: 760px)' ? wideLayout : layout),
    },
  };
  document.getElementById('manual-account-editor').hidden = true;
  let config = [
    {
      platform: 'NestAccfactory',
      options: {},
      accounts: structuredClone(
        startup.accounts ?? [
          { name: 'Home', type: 'googlehome', refreshToken: 'fabricated-refresh' },
          { name: 'Secondary', type: 'nest', access_token: 'fabricated-nest', exclude: true },
        ],
      ),
      devices: structuredClone(devices),
    },
  ];
  const requests = [];
  let persisted;
  let opening = true;
  const ready = startSettings(
    {
      getPluginConfig: async () => config,
      getPluginConfigSchema: async () => schema,
      updatePluginConfig: async (next) => {
        config = next;
      },
      request: async (route, payload) => {
        requests.push({ route, payload });
        if (route === '/devices/discover') {
          const inventory = await discover(payload);
          return payload.accountResults === true && ['success', 'partial'].includes(inventory.status) === true
            ? {
                ...inventory,
                accounts: inventory.accounts ?? [{ index: 0, ...inventory, priority: payload.accounts[0]?.useHomeGraph === true ? 1 : 0 }],
              }
            : inventory;
        }
        const checked = (await request?.(route, payload)) ?? { status: 'success' };
        if (opening === true && payload.discover === true) {
          const inventory =
            checked.status === 'success'
              ? ((await startup.discover?.({ accounts: [payload] })) ?? { status: 'failed', devices: [] })
              : { status: 'failed', devices: [] };
          return {
            ...checked,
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
      enableSaveButton() {},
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
    get: document.getElementById,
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

test('device picker preserves serial identity and descriptive names and exposes fields for the discovered type', async () => {
  const flow = await deviceSettings(async () => ({
    status: 'partial',
    devices: [
      { serialNumber: 'CAMERA', name: 'Front door', type: 'Doorbell' },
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
  const request = flow.requests.find((request) => request.route === '/devices/discover');
  assert.equal(request.payload.accounts.length, 1, 'disabled accounts must not be queried');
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
  assert.equal(rows[1].scrollCalls, 1);
  assert.deepEqual(rows[1].scrollOptions, { behavior: 'smooth', block: 'start' });
  assert.equal(
    rows[1].querySelectorAll('input,select').some((input) => input.focusOptions !== undefined),
    false,
  );
  assert.equal(rows[0].scrollCalls ?? 0, 0);
  const labels = (row) => row.querySelectorAll('label').map((label) => label.textContent);
  assert.equal(labels(rows[0]).includes('Doorbell cooldown (seconds)'), false);
  assert.equal(labels(rows[1]).includes('Doorbell cooldown (seconds)'), true);
  assert.equal(labels(rows[1]).includes('Motion cooldown (seconds)'), true);
  assert.equal(labels(rows[1]).includes('Fan duration'), false);
  assert.equal(
    flow.get('device-picker').children.some((option) => option.value === 'CAMERA'),
    false,
  );
  const cooldown = rows[1]
    .querySelectorAll('input')
    .find(
      (input) =>
        input.id === rows[1].querySelectorAll('label').find((label) => label.textContent === 'Doorbell cooldown (seconds)').htmlFor,
    );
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
  assert.equal(labels(flow.get('devices-list').children[3]).includes('Motion cooldown (seconds)'), false);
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
  assert.equal(flow.config.devices.length, 2);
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
  await editor
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Apply account')
    .emit();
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
  assert.equal(matched.querySelector('.device-meta').textContent, 'Doorbell · Serial MANUAL');
  const labels = matched.querySelectorAll('label').map((label) => label.textContent);
  assert.equal(labels.includes('Serial number'), false);
  assert.equal(labels.includes('Name override'), false);
  assert.equal(labels.includes('Configuration description (optional)'), false);
  assert.equal(labels.includes('Doorbell cooldown (seconds)'), true);
  assert.deepEqual(flow.config.devices, before);
});

test('cooldown controls preserve legacy durations, reject invalid edits and separate switches from values', async () => {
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
    const grids = row.querySelectorAll('.device-option-fields');
    assert.equal(grids.length, 2);
    assert.equal(
      grids[0].querySelectorAll('input').every((input) => input.type === 'number'),
      true,
    );
    assert.equal(
      grids[1].querySelectorAll('input').every((input) => input.type === 'checkbox'),
      true,
    );
  }
  const cooldown = rows[0].querySelectorAll('.device-option-fields')[0].querySelector('input');
  assert.equal(cooldown.value, 90);
  assert.equal(flow.config.devices[0].motionCooldown, '1m30s');
  assert.equal(rows[1].querySelectorAll('.device-option-fields')[0].querySelector('input').value, 120);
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
  const caption = rows[0].querySelectorAll('label').find((label) => label.textContent === 'Maximum live views');
  const limit = rows[0].querySelectorAll('input').find((input) => input.id === caption.htmlFor);
  assert.equal(limit.type, 'number');
  assert.equal(limit.min, 1);
  assert.equal(limit.max, 4);
  assert.equal(limit.step, '1');
  assert.equal(limit.value, '');
  assert.equal(limit.placeholder, '2');
  assert.equal(
    rows[1].querySelectorAll('label').some((label) => label.textContent === 'Maximum live views'),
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
    exclude.checked = true;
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
    assert.equal(action['aria-label'], 'Discovering homes and devices');
    assert.equal(flow.get('device-discovery-status').textContent, '');
    if (failed === true) {
      pending.reject(new Error('private-token'));
    } else {
      pending.resolve({ status: 'success', devices: [{ serialNumber: 'NEW', name: 'Camera', type: 'Camera' }] });
    }
    await run;
    assert.equal(action.disabled, false);
    assert.equal(action['aria-busy'], 'false');
    assert.equal(action['aria-label'], 'Discover homes and devices');
    assert.equal(
      flow.get('device-discovery-status').textContent,
      failed === true ? 'Unable to discover homes and devices. Try again or add a home or device manually.' : '',
    );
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
  assert.equal(checkboxes[1].type, 'checkbox');
  assert.equal(checkboxes[0].checked, true);
  assert.equal(checkboxes[1].checked, true);
  const inherited = row.querySelectorAll('.inherited-setting');
  assert.equal(inherited.length, 2);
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
  checkboxes[0].checked = false;
  await checkboxes[0].emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[1].exclude, false);
  assert.equal(Object.hasOwn(flow.config.devices[1], 'eveHistory'), false);
  assert.equal(inherited[0].className, 'field');
  assert.equal(inherited[0].title, '');
  assert.equal(checkboxes[0]['aria-description'], 'Device override');
  assert.equal(inherited[1].className, 'field inherited-setting');
  assert.equal(inherited[1].title, 'Using default setting');
  checkboxes[0].checked = true;
  await checkboxes[0].emit('change');
  await setImmediate();
  assert.equal(flow.config.devices[1].exclude, true);
  assert.equal(inherited[0].className, 'field', 'an edited checkbox remains explicit even when it matches the default');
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
  assert.equal(flow.requests.filter((request) => request.route === '/devices/discover').length, 1);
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

test('successful discovery replaces both manual add buttons with discovered pickers', async () => {
  for (const status of ['success', 'partial']) {
    const flow = await deviceSettings(async () => ({ status, devices: [], homes: [{ name: 'Lawson' }] }));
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

test('empty discovery still hides manual additions and failed discovery restores them', async () => {
  let failed = false;
  const flow = await deviceSettings(async () => ({ status: failed === true ? 'failed' : 'success', devices: [], homes: [] }));
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('add-home').hidden, true);
  assert.equal(flow.get('add-device').hidden, true);
  failed = true;
  await flow.get('discover-devices').emit();
  assert.equal(flow.get('add-home').hidden, false);
  assert.equal(flow.get('add-device').hidden, false);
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
        assert.equal(homeToggle.checked, global);
        if (homeExclude !== undefined) {
          homeToggle.checked = homeExclude;
          await homeToggle.emit('change');
        }
        const deviceToggle = flow.get('devices-list').children[0].querySelectorAll('input')[0];
        assert.equal(deviceToggle.checked, deviceExclude ?? homeExclude ?? global);
        assert.equal(deviceToggle['aria-description'], deviceExclude === undefined ? 'Using default setting' : 'Device override');
        await setImmediate();
        assert.equal(flow.config.devices[0].exclude, deviceExclude, 'inherited values must remain absent from device configuration');
        await flow.get('homes-list').children[0].querySelector('button').emit();
        const after = flow.get('devices-list').children[0].querySelectorAll('input')[0];
        assert.equal(after.checked, deviceExclude ?? global);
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
  assert.ok(labels.indexOf('Use HomeGraph API (experimental)') > labels.indexOf('Use Field Test API'));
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
  await panel
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Apply account')
    .emit();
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

test('Save reveals an invalid field on another tab and retains the entered text', async () => {
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  const form = flow.get('settings-form');
  const panel = flow.get('options-settings');
  panel.className = 'settings-panel';
  form.parentElement = null;
  form.append(panel);
  panel.append(flow.get('options-fields'));
  const inputs = panel.querySelectorAll('input');
  inputs[0].value = '/custom/ffmpeg';
  await inputs[0].emit('input');
  const limit = inputs.find((input) => input.type === 'number');
  limit.value = '999';
  limit.validity = { valid: false };
  let reported = false;
  limit.reportValidity = () => {
    reported = true;
    assert.equal(panel.hidden, false, 'reveal the tab before native validation');
    return false;
  };
  await flow.get('tab-accounts').emit();
  await flow.get('save-settings').emit();
  assert.equal(reported, true);
  assert.equal(flow.get('tab-options')['aria-selected'], 'true');
  assert.equal(limit.value, '999');
  assert.equal(flow.get('save-settings').disabled, false);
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
  assert.equal(tiles[0].querySelector('.device-tile-name').textContent, '<Kitchen>');
  await tiles[0].emit();
  assert.deepEqual(flow.config, before, 'browsing inventory must not stage an override');
  assert.equal(gallery.querySelectorAll('.device-home')[1].open, false, 'selection preserves collapsed homes');
  const editor = flow.get('devices-list').querySelector('.selected-device');
  assert.equal(editor.querySelector('h4').textContent, '<Kitchen>');
  assert.equal(flow.get('devices-list').children[0].hidden, true);
  const humidityLabel = editor.querySelectorAll('label').find((label) => label.children.at(-1)?.textContent === 'Humidity sensor');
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
  const humidityLabel = editor.querySelectorAll('label').find((label) => label.children.at(-1)?.textContent === 'Humidity sensor');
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
  assert.equal(firstRemove['aria-label'], 'Remove override for Kitchen');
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
  const humidityLabel = editor.querySelectorAll('label').find((label) => label.children.at(-1)?.textContent === 'Humidity sensor');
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
  inputs[0].checked = true;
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
    'Camera · Serial ENTRY1',
  );
  await entries[3].emit();
  assert.equal(
    flow.get('devices-list').querySelector('.selected-device').querySelector('.device-meta').textContent,
    'Camera · Serial ENTRY2',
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
    editor.querySelectorAll('label').some((label) => label.textContent === 'Motion cooldown (seconds)'),
    false,
  );
  const exclude = editor.querySelectorAll('input').find((input) => input.type === 'checkbox');
  exclude.checked = true;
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

test('switching account tiles cancels unapplied credentials and tile removal still requires confirmation', async () => {
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }));
  const gallery = flow.get('account-gallery');
  const tiles = gallery.querySelectorAll('.device-tile');
  const before = structuredClone(flow.config);
  await tiles[0].emit();
  const editor = flow.get('manual-account-editor');
  assert.equal(editor.hidden, false);
  const name = editor.querySelector('input');
  name.value = 'Unapplied name';
  await name.emit('input');
  await tiles[1].emit();
  assert.equal(editor.hidden, false, 'switching opens the other account configuration');
  assert.equal(editor.querySelector('input').value, 'Secondary', 'unapplied values do not leak into the next account');
  assert.deepEqual(flow.config, before);
  assert.equal(tiles[0]['aria-expanded'], 'false');
  assert.equal(tiles[1]['aria-expanded'], 'true');
  assert.deepEqual(gallery.querySelectorAll('.device-tile'), tiles);
  const remove = tiles[0].parentElement.querySelector('.remove-account-tile');
  await remove.emit();
  let entry = flow.get('accounts-list').children[0];
  assert.equal(entry.hidden, false);
  assert.equal(entry.querySelector('.account-removal-panel').hidden, false);
  assert.deepEqual(flow.config, before, 'tile × only asks for confirmation');
  await entry
    .querySelector('.account-removal-panel')
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Cancel')
    .emit();
  assert.equal(entry.querySelector('.account-removal-panel').hidden, true);
  assert.deepEqual(flow.config, before);
  await remove.emit();
  entry = flow.get('accounts-list').children[0];
  await entry
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Remove account')
    .emit();
  await setImmediate();
  assert.equal(flow.config.accounts.length, 1);
  assert.equal(flow.config.accounts[0].name, 'Secondary');
  assert.equal(flow.config.accounts[0].access_token, 'fabricated-nest');
  assert.equal(gallery.querySelectorAll('.device-tile').length, 1);
});

test('closing an account tile retires a pending credential check without applying its late result', async () => {
  let pending;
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
  assert.equal(flow.config.accounts[0].refreshToken, 'fabricated-refresh');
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
    let pending;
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
    await editor
      .querySelectorAll('button')
      .find((button) => button.textContent === 'Apply account')
      .emit();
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
  await editor
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Apply account')
    .emit();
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
  assert.deepEqual(flow.config, applied, 'closing drops only unapplied credential edits');
});

test('explicit checks on disabled accounts show progress and results without enabling or saving the account', async () => {
  for (const [result, appearance, message] of [
    ['success', 'verified', 'Connection successful'],
    ['failed', 'failed', 'Connection failed. Check the sign-in fields.'],
    ['timeout', 'timeout', 'Connection timed out'],
  ]) {
    let pending;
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
  assert.equal(payload.name, 'Home');
  assert.equal(payload.refreshToken, 'fabricated-refresh');
  assert.equal(flow.get('home-gallery').querySelector('.device-tile-name').textContent, 'Lawson');
  assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Entry');
  assert.equal(flow.config.homes, undefined);
  assert.deepEqual(flow.config.devices, [{ serialNumber: 'MANUAL', custom: 'preserved' }]);
  assert.equal(flow.get('save-settings').disabled, true);
  await flow.get('discover-devices').emit();
  assert.equal(flow.requests.filter((request) => request.route === '/devices/discover').length, 1);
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
  assert.equal(flow.requests.at(-1).route, '/devices/discover', 'manual refresh can retry an unverified account');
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
  await editor
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Apply account')
    .emit();
  pending.resolve({ status: 'success', homes: [{ name: 'Stale home' }], devices: [] });
  await setImmediate();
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
  await flow.get('cancel-settings').emit();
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
  await flow.get('cancel-settings').emit();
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

test('startup runs at most three accounts and renders fast results before a slow earlier account', async () => {
  const slow = Promise.withResolvers();
  const others = Promise.withResolvers();
  const flow = await deviceSettings(async () => ({ status: 'success', devices: [] }), [], undefined, {
    waitForChecks: false,
    accounts: Array.from({ length: 5 }, (_, index) => ({ name: 'Account ' + index, type: 'nest', access_token: 'fabricated-' + index })),
    discover: async ({ accounts }) => {
      const index = Number(accounts[0].name.slice(-1));
      if (index === 0) {
        return await slow.promise;
      }
      if (index === 1) {
        return { status: 'success', devices: [{ serialNumber: 'SHARED', name: 'Later account', type: 'Camera' }] };
      }
      return await others.promise;
    },
  });
  await setImmediate();
  assert.equal(flow.requests.length, 4, 'one fast account frees one of the three initial worker slots');
  assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'Later account');
  assert.match(accountTile(flow.get, 0).querySelector('img').src, /account-pending/);
  assert.match(accountTile(flow.get, 1).querySelector('img').src, /account-verified/);
  assert.equal(flow.get('open-connection').disabled, true, 'remaining checks keep manual connection actions blocked');
  slow.resolve({ status: 'success', devices: [{ serialNumber: 'SHARED', name: 'First account wins', type: 'Camera' }] });
  await setImmediate();
  assert.equal(flow.requests.length, 5);
  assert.equal(flow.get('device-gallery').querySelector('.device-tile-name').textContent, 'First account wins');
  others.resolve({ status: 'success', devices: [] });
  await flow.ready;
  assert.equal(flow.get('open-connection').disabled, false);
  assert.equal(flow.get('device-gallery').querySelectorAll('.device-tile').length, 1);
});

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
        assert.equal(payload.name, 'Secondary');
        return await pending.promise;
      },
    );
    await flow.get('discover-devices').emit();
    const refreshes = flow.requests.filter((request) => request.route === '/devices/discover').length;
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
      name.value = 'Unapplied rename';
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
    assert.equal(flow.requests.filter((request) => request.route === '/devices/discover').length, refreshes);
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
  test('enabling and applying a disabled ' + account.type + ' account retains its enabled state', async () => {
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
    await editor
      .querySelectorAll('button')
      .find((button) => button.textContent === 'Apply account')
      .emit();
    await setImmediate();
    assert.equal(flow.config.accounts[0].exclude, false);
    assert.equal(flow.requests.at(-1).route, '/accounts/test');
    assert.equal(flow.requests.at(-1).payload.discover, true);
    assert.equal(flow.requests.at(-1).payload.type, account.type);
    assert.equal(accountTile(flow.get, 0).querySelector('img').src, 'icons/account-verified.png');
    await accountTile(flow.get, 0).emit();
    assert.equal(flow.get('accounts-list').children[0].querySelector('.account-enabled').querySelector('input').checked, true);
    await flow
      .get('manual-account-editor')
      .querySelectorAll('button')
      .find((button) => button.textContent === 'Apply account')
      .emit();
    await flow.get('save-settings').emit();
    assert.equal(flow.persisted.accounts[0].exclude, false);
    assert.equal(flow.persisted.accounts[0].type, account.type);
  });
}

for (const state of ['success', 'failed', 'timeout']) {
  test('applying an enabled account shows verification progress and ' + state + ' without reverting Enabled', async () => {
    let finish;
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
    const applying = flow
      .get('manual-account-editor')
      .querySelectorAll('button')
      .find((button) => button.textContent === 'Apply account')
      .emit();
    await setImmediate();
    assert.equal(accountTile(flow.get, 0).querySelector('img').src, 'icons/account-pending.png');
    finish({ status: state, discoveryStatus: 'success', devices: [], homes: [] });
    await applying;
    assert.equal(
      accountTile(flow.get, 0).querySelector('img').src,
      'icons/account-' + { success: 'verified', failed: 'failed', timeout: 'timeout' }[state] + '.png',
    );
    await flow.get('save-settings').emit();
    assert.equal(flow.persisted.accounts[0].exclude, false);
  });
}

test('applying another newly enabled account waits for an active check before verifying', async () => {
  let finish;
  const first = new Promise((resolve) => {
    finish = resolve;
  });
  let checks = 0;
  const flow = await deviceSettings(
    async () => ({ status: 'success', devices: [] }),
    [],
    async () => (++checks === 1 ? first : { status: 'success', discoveryStatus: 'success', devices: [], homes: [] }),
    {
      accounts: [
        { name: 'First', type: 'nest', access_token: 'fabricated-first', exclude: true },
        { name: 'Second', type: 'nest', access_token: 'fabricated-second', exclude: true },
      ],
    },
  );
  const apply = async (index) => {
    await accountTile(flow.get, index).emit();
    const enabled = flow.get('accounts-list').children[index].querySelector('.account-enabled').querySelector('input');
    enabled.checked = true;
    await enabled.emit('change');
    return flow
      .get('manual-account-editor')
      .querySelectorAll('button')
      .find((button) => button.textContent === 'Apply account')
      .emit();
  };
  const one = apply(0);
  await setImmediate();
  const two = apply(1);
  await setImmediate();
  assert.equal(checks, 1);
  finish({ status: 'success', discoveryStatus: 'success', devices: [], homes: [] });
  await Promise.all([one, two]);
  assert.equal(checks, 2);
  assert.equal(flow.requests.at(-1).payload.access_token, 'fabricated-second');
  assert.equal(flow.requests.at(-1).payload.discover, true);
  await flow.get('save-settings').emit();
  assert.deepEqual(
    flow.persisted.accounts.map((account) => account.exclude),
    [false, false],
  );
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
        accounts: [{ index: 0, status: 'partial', verification: 'success', devices: [], homes: [] }],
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
  await flow
    .get('manual-account-editor')
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Cancel')
    .emit();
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
        accounts: [{ index: 0, status: 'partial', verification: state, devices: [], homes: [] }],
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
