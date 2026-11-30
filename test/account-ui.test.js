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

  emit(type = 'click') {
    return this.handlers.get(type)?.();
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
  await document.getElementById('open-connection').emit();
  return { get: document.getElementById, updates, calls, controls };
}
for (let type of ['google', 'nest']) {
  test('guided ' + type + ' connection clears input and stages only the reviewed account', async () => {
    let flow = await ui();
    flow.get('account-type').value = type;
    flow.get('account-type').emit('change');
    assert.equal(flow.get('google-fields').hidden, type !== 'google');
    flow.get('account-name').value = 'My account';
    flow.get('issue-token').value = credentials.issueToken;
    flow.get('account-cookie').value = credentials.cookie;
    flow.get('access-token').value = 'fabricated-nest-token';
    await flow.get('connect').emit();
    assert.equal(flow.calls[0].route, '/accounts/test');
    assert.equal(flow.calls[0].payload.type, type);
    assert.equal(flow.get('account-cookie').value, '');
    assert.equal(flow.get('access-token').value, '');
    assert.equal(flow.updates.length, 0);
    assert.equal(flow.get('connection-status').textContent, 'Connection successful');
    assert.equal(flow.get('connection-status').className, 'text-success');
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
  append(...children) {
    this.children.push(...children);
  }

  setAttribute(key, value) {
    this[key] = value;
  }

  scrollIntoView() {}
  focus() {}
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
test('settings host checks both account types and edits Nest credentials using the release schema', async () => {
  const { readFile } = await import('node:fs/promises');
  const { startSettings } = await import('../homebridge-ui/public/app.js');
  const schema = JSON.parse(await readFile(new URL('../config.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.customUi, true, 'Homebridge must be instructed to load the custom settings UI');
  const markup = await readFile(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8');
  const markupIds = new Set([...markup.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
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
    return current[0].accounts.map((account) => rows.find((row) => row.querySelector('.account-name').textContent === account.name));
  };
  await startSettings(bridge, document);
  assert.equal(get('accounts-list').children.length, 2);
  assert.equal(get('accounts-list').children[0].querySelector('.account-name').textContent, 'Excluded');
  assert.equal(get('accounts-list').querySelector('.legacy-accounts').open, false);
  assert.equal(get('accounts-list').querySelector('.legacy-account-list').children.length, 2);
  assert.equal(get('accounts-list').querySelector('.nest-heading').textContent, 'Nest');
  assert.equal(get('accounts-list').querySelector('.legacy-accounts').querySelector('summary').children[1], get('connection-toolbar'));
  assert.match(markup, /id="open-connection"[^>]+class="btn btn-secondary"/);
  assert.equal(get('open-connection').disabled, false);
  get('accounts-list').querySelector('.legacy-accounts').open = true;
  assert.equal(get('save-settings').disabled, true);
  await get('save-settings').handlers.get('click')();
  assert.equal(saves, 0);
  assert.deepEqual(
    requests.map((request) => request.payload.type),
    ['google', 'nest'],
  );
  assert.equal(
    requests.every((request) => request.route === '/accounts/test'),
    true,
  );
  assert.equal(cards().length, 3);
  assert.deepEqual(
    cards().map((card) => card.querySelector('input').checked),
    [true, true, false],
  );
  assert.equal(cards()[2].querySelector('input').role, 'switch');

  assert.equal(cards()[2].querySelector('.account-status').textContent, 'Not checked');
  for (let card of cards().slice(0, 2)) {
    const status = card.querySelector('.account-status');
    assert.equal(status.textContent, 'Connection successful');
    assert.equal(status.className.includes('text-success'), true);
    assert.equal(
      card.querySelectorAll('button').some((button) => button.textContent === 'Discover devices'),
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
    assert.equal(status.className.includes(result === 'success' ? 'text-success' : 'text-danger'), true);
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
  assert.equal(cards()[2].querySelector('.account-status').textContent, 'Connection successful');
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
  assert.equal(get('accounts-list').querySelector('.legacy-accounts').open, true, 'toggles and checks preserve the legacy disclosure');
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
    assert.equal(text.className.includes('text-danger'), true);
    assert.equal(text.className.includes('text-success'), false);
  }
  const pending = Promise.withResolvers();
  deferredCheck = pending.promise;
  const check = cards()[1]
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Check connection');
  const checking = check.handlers.get('click')();
  let nestCard = cards()[1];
  assert.equal(nestCard.querySelector('.account-status').textContent, '', 'Pending checks retain an empty status row');
  assert.equal(get('save-settings').disabled, true);
  let edit = nestCard.querySelectorAll('button').find((button) => button.textContent === 'Edit');
  await edit.handlers.get('click')({ currentTarget: edit });
  let labels = get('manual-account-editor')
    .querySelectorAll('label')
    .map((label) => label.textContent);
  assert.equal(labels.includes('Access Token'), true);
  assert.equal(labels.includes('Master Token'), false);
  assert.equal(labels.includes('Exclude account'), false);
  assert.equal(current[0].accounts[1].access_token, 'fabricated-nest-token');
  // A card change made while editing cannot be undone by Apply account.
  enabled = cards()[1].querySelector('input');
  enabled.checked = false;
  await enabled.handlers.get('change')();
  await setImmediate();
  const editor = get('manual-account-editor');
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
  assert.equal(status.textContent, 'Not checked');
  assert.equal(status.className.includes('text-success'), false);
  assert.equal(current[0].accounts[1].access_token, 'replacement-nest-token');
  assert.equal(get('accounts-list').querySelector('.legacy-accounts').open, true, 'applying account edits preserves the disclosure');
  assert.equal(current[0].accounts[1].exclude, true);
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

  // Removing the final Google Home account retains both sections and shows its empty state.
  let home = get('accounts-list')
    .querySelectorAll('.account-entry')
    .find((entry) => entry.querySelector('.account-row') === cards()[2]);
  const removeButton = home.querySelectorAll('button').find((button) => button.textContent === 'Remove');
  await removeButton.handlers.get('click')();
  assert.equal(home.querySelector('.account-removal-panel').hidden, false);
  assert.equal(current[0].accounts.length, 3, 'the first click does not remove an account');
  await home
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Cancel')
    .handlers.get('click')();
  assert.equal(home.querySelector('.account-removal-panel').hidden, true, 'Cancel closes the panel without removal');
  await home
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Remove')
    .handlers.get('click')();
  await home
    .querySelectorAll('button')
    .find((button) => button.textContent === 'Remove account')
    .handlers.get('click')();
  assert.equal(get('accounts-list').querySelector('.nest-heading').textContent, 'Nest');
  assert.equal(get('accounts-list').children[0].textContent, 'No Google Home accounts configured.');
  assert.equal(get('accounts-list').children.length, 2);
  assert.deepEqual(
    cards().map((card) => card.querySelector('.account-name').textContent),
    ['Existing', 'Nest'],
  );
  assert.equal(get('open-connection').disabled, false);
  assert.equal(get('save-settings').disabled, false, 'removal still uses the normal Save flow');
  while (get('accounts-list').querySelector('.account-row') !== null) {
    const card = get('accounts-list').querySelectorAll('.account-entry')[0];
    await card
      .querySelectorAll('button')
      .find((button) => button.textContent === 'Remove')
      .handlers.get('click')();
    await card
      .querySelectorAll('button')
      .find((button) => button.textContent === 'Remove account')
      .handlers.get('click')();
  }
  assert.equal(
    get('accounts-list').querySelector('.legacy-account-list').querySelector('.account-empty').textContent,
    'No Nest accounts configured.',
  );
  assert.equal(get('accounts-list').querySelector('.account-guidance').hidden, true);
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
    await button(entries()[0], 'Remove').handlers.get('click')();
    await button(entries()[0], 'Remove account').handlers.get('click')();
    await setImmediate();
    assert.equal(draft[0].accounts.length, 1);
    assert.equal(draft[0].accounts[0].name, 'B');
    finishCheck({ status: 'success' });
    await pending;
    assert.equal(requests, 1, 'only the removed account was checked');
    assert.equal(entries()[0].querySelector('.account-status').textContent, 'Not checked');
    assert.equal(button(entries()[0], 'Check connection').disabled, false);
  });
}

for (let status of ['failed', 'timeout', 'unexpected']) {
  test('guided connection never stages failed or unknown check status: ' + status, async () => {
    const flow = await ui(async () => ({ status }));
    flow.get('issue-token').value = credentials.issueToken;
    flow.get('account-cookie').value = credentials.cookie;
    await flow.get('connect').emit();
    assert.equal(flow.get('connection-status').className, 'text-danger');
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
  assert.equal(flow.get('connection-heading').textContent, 'Add account');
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
  assert.equal(flow.get('use-account').textContent, 'Update account');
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

test('Google Home setup checks pasted fields and stages only after review', async () => {
  const flow = await ui();
  await flow.get('open-google-home').emit();
  flow.get('google-home-refresh').value = homeCredentials.refreshToken;
  flow.get('google-home-device').value = homeCredentials.deviceId;
  await flow.get('connect').emit();
  assert.deepEqual(flow.calls[0].payload, { type: 'googlehome', ...homeCredentials, fieldTest: false, useHomeGraph: false });
  assert.equal(flow.get('google-home-refresh').value, '');
  assert.equal(flow.get('google-home-device').value, '');
  assert.equal(flow.updates.length, 0);
  flow.get('account-name').value = 'New Home';
  await flow.get('use-account').emit();
  assert.deepEqual(flow.updates[0][0].accounts[1], { name: 'New Home', type: 'googlehome', ...homeCredentials });
});

test('Google Home cancellation rejects a late check without adding or exposing the imported credential', async () => {
  const pending = Promise.withResolvers();
  const flow = await ui(() => pending.promise);
  await flow.get('open-google-home').emit();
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

// Section restrictions are enforced before requests as well as in the selector.
test('Connect Account restricts types to its owning section and has no Manual setup actions', async () => {
  const { readFile } = await import('node:fs/promises');
  const markup = await readFile(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8');
  assert.equal(markup.includes('Manual setup'), false);
  const flow = await ui();
  assert.deepEqual(
    flow.get('account-type').children.map((option) => option.value),
    ['google', 'nest'],
  );
  flow.get('account-type').value = 'googlehome';
  await flow.get('connect').emit();
  assert.equal(flow.calls.length, 0);
  await flow.get('open-google-home').emit();
  assert.deepEqual(
    flow.get('account-type').children.map((option) => option.value),
    ['googlehome'],
  );
  assert.equal(flow.get('account-type').disabled, true);
  flow.get('account-type').value = 'nest';
  await flow.get('connect').emit();
  assert.equal(flow.calls.length, 0);
  flow.get('account-type').emit('change');
  assert.equal(flow.get('account-type').value, 'googlehome');
});

test('Google Nest shows and submits only website credentials, including after switching from Google Home', async () => {
  const flow = await ui();
  assert.equal(flow.get('google-home-fields').hidden, true);
  assert.equal(flow.get('google-fields').hidden, false);
  await flow.get('open-google-home').emit();
  assert.equal(flow.get('google-home-fields').hidden, false);
  assert.equal(flow.get('google-fields').hidden, true);
  await flow.get('open-connection').emit();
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
  test('Google Home reconnect checks and retains its hidden backend choice: ' + useHomeGraph, async () => {
    const original = { name: 'Home', type: 'googlehome', ...homeCredentials, useHomeGraph };
    const flow = await ui(undefined, [{ platform: 'NestAccfactory', accounts: [original] }]);
    await flow.controls.open('googlehome', 0);
    flow.get('google-home-refresh').value = 'replacement-fabricated-refresh';
    await flow.get('connect').emit();
    assert.equal(flow.calls.at(-1).payload.useHomeGraph, useHomeGraph);
    await flow.get('use-account').emit();
    assert.equal(flow.updates.at(-1)[0].accounts[0].useHomeGraph, useHomeGraph);
    await flow.get('open-google-home').emit();
    flow.get('google-home-refresh').value = 'new-fabricated-refresh';
    await flow.get('connect').emit();
    assert.equal(flow.calls.at(-1).payload.useHomeGraph, false, 'new accounts must not inherit another account backend');
  });
}
