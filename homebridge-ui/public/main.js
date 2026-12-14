// Google/Nest guided connection UI
// Part of homebridge-nest-accfactory
//
// startSetup() binds account connection/reconnection controls and returns open().
// Connection checks leave the form editable; input changes invalidate their
// result and cancellation ignores late replies. Adding stages checked credentials
// into settings without a separate review screen.
//
// The settings host owns the draft and final Save/Cancel actions. The UI server
// owns network requests and temporary account sessions; setup starts no discovery.
//
// Code version 2026.12.14
// Mark Hulskamp

// Define our modules
import { ACCOUNT_TYPE } from './constants.js';
import { stageAccount } from './accounts.js';
import { accountCredentials, hasRequiredCredentials } from './credentials.js';

// The wizard and saved account tiles use the same provider names and status styles.
export const PROVIDER_NAMES = new Map([
  [ACCOUNT_TYPE.GOOGLE_HOME, 'Google Home'],
  [ACCOUNT_TYPE.GOOGLE, 'Google (Nest)'],
  [ACCOUNT_TYPE.NEST, 'Nest'],
]);
export const CONNECTION_CLASSES = {
  success: 'account-status account-verified text-success',
  failed: 'account-status account-error text-danger',
  timeout: 'account-status account-warning',
  pending: 'account-status account-pending',
};

export function setConnectionButtonState(button, state, message) {
  let [text, label] = {
    pending: ['Checking…', 'Checking connection'],
    success: ['Connected', 'Connected. Check again.'],
    failed: ['Sign-in failed', 'Sign-in failed. Check the sign-in fields and try again.'],
    timeout: ['Timed out', 'Timed out. Try again.'],
  }[state] ?? ['Check connection', 'Check connection'];
  button.setAttribute('data-connection-state', state ?? 'idle');
  button.setAttribute('aria-busy', String(state === 'pending'));
  button.setAttribute('aria-label', label);
  button.title = state === 'failed' ? (message ?? label) : label;
  button.textContent = text;
}

export async function startSetup(homebridge, document) {
  // Generation identifies replies belonging to the current form and credentials.
  // Pending credentials are staged only by the explicit Add action.
  let element = (id) => document.getElementById(id);

  let credentialFields = ['issue-token', 'account-cookie', 'access-token', 'google-home-refresh', 'google-home-device'];
  let enteredValues = new Map();
  let generation = 0;
  let pending = undefined;
  let target = undefined;
  let busy = false;
  let allowedTypes = [];
  let suggestedName = undefined;
  let typeButtons = [];

  // Announce checks without moving the buttons. Keep Add errors visible.
  let status = (message, state) => {
    let feedback = element('connection-status');
    feedback.textContent = message;
    feedback.className =
      message === '' || state === 'pending' ? 'account-status' : (CONNECTION_CLASSES[state] ?? CONNECTION_CLASSES.failed);
    if (state !== undefined) {
      feedback.className += ' connection-feedback';
      setConnectionButtonState(element('connect'), state, message);
    }
  };

  let showProvider = (type) => {
    for (let button of typeButtons) {
      button.ariaPressed = String(button.value === type);
    }
    element('google-fields').hidden = type !== ACCOUNT_TYPE.GOOGLE;
    element('nest-fields').hidden = type !== ACCOUNT_TYPE.NEST;
    element('google-home-fields').hidden = type !== ACCOUNT_TYPE.GOOGLE_HOME;
    element('homegraph-option').hidden = type !== ACCOUNT_TYPE.GOOGLE_HOME;
    return type === ACCOUNT_TYPE.GOOGLE ? 'Google' : PROVIDER_NAMES.get(type);
  };

  let readCredentials = (type) => {
    if (type === ACCOUNT_TYPE.GOOGLE_HOME) {
      let deviceId = element('google-home-device').value.trim();
      return { refreshToken: element('google-home-refresh').value, ...(deviceId !== '' ? { deviceId } : {}) };
    }
    if (type === ACCOUNT_TYPE.GOOGLE) {
      return { issueToken: element('issue-token').value, cookie: element('account-cookie').value };
    }
    return { access_token: element('access-token').value };
  };

  let updateCheckButton = () => {
    let type = element('account-type').value;
    element('connect').disabled = busy === true || hasRequiredCredentials(type, readCredentials(type)) === false;
  };

  // Editing a credential retires pending replies. Closing or switching
  // providers also clears the temporary credentials, leaving the draft intact.
  let invalidate = () => {
    generation++;
    pending = undefined;
    element('use-account').disabled = true;
    status('', 'idle');
    updateCheckButton();
  };

  let reset = () => {
    enteredValues.clear();
    for (let key of credentialFields) {
      element(key).value = '';
    }
    invalidate();
  };

  let close = () => {
    // Retire the pending reply before restoring the settings form. Cancellation
    // can race a successful server response, so aborting the request alone is insufficient.
    reset();
    element('connection-panel').hidden = true;
    element('connection-toolbar').hidden = false;
    homebridge.showSchemaForm();
  };

  let open = async (type = ACCOUNT_TYPE.GOOGLE_HOME, reconnectIndex) => {
    // Connect Account adds by default. Optional replacement callers retain the
    // original target snapshot so stale updates cannot replace another account.
    try {
      let configs = await homebridge.getPluginConfig();
      let block = configs.find((entry) => entry.platform === 'NestAccfactory');

      let selected = reconnectIndex === undefined ? undefined : block?.accounts?.[reconnectIndex];
      if (reconnectIndex !== undefined && (Number.isInteger(reconnectIndex) !== true || selected?.type !== type)) {
        throw new Error('Reconnect target changed');
      }
      target = selected === undefined ? undefined : { index: reconnectIndex, expected: JSON.stringify(selected) };
      element('settings-status').textContent = '';
      element('connection-heading').textContent =
        selected !== undefined ? 'Reconnect account' : type === ACCOUNT_TYPE.GOOGLE_HOME ? 'Add Google Home account' : 'Add account';
      element('connection-description').textContent =
        selected === undefined
          ? 'Check the sign-in details before adding a new account'
          : 'Update sign-in details for “' + selected.name + '”';
      element('field-test').checked = selected?.fieldTest === true;
      element('use-homegraph').checked = selected?.useHomeGraph === true;
      // New connections share one selector. An existing target retains its type.
      allowedTypes = selected !== undefined ? [type] : [...PROVIDER_NAMES.keys()];
      let selector = element('account-type');
      selector.replaceChildren();
      element('account-type-tiles').replaceChildren();
      typeButtons = [];
      for (let value of allowedTypes) {
        let option = document.createElement('option');
        option.value = value;
        option.textContent = 'Add ' + PROVIDER_NAMES.get(value) + ' account';
        selector.append(option);
        let button = document.createElement('button');
        button.type = 'button';
        button.className = 'account-type-tile';
        button.value = value;
        let icon = document.createElement('img');
        icon.src = 'icons/provider-' + value + '.png';
        icon.className = 'provider-icon-' + value;
        icon.alt = '';
        let label = document.createElement('span');
        label.textContent = PROVIDER_NAMES.get(value);
        button.append(icon);
        button.append(label);
        button.addEventListener('click', () => {
          if (selector.disabled === true || selector.value === value) {
            return;
          }
          selector.value = value;
          changeType();
        });
        typeButtons.push(button);
        element('account-type-tiles').append(button);
      }
      element('account-type').value = type;
      element('account-type').disabled = allowedTypes.length === 1;
      element('account-type-field').hidden = allowedTypes.length === 1;
      element('connection-heading').hidden = allowedTypes.length > 1;
      suggestedName = showProvider(type);
      element('account-name').value = selected?.name ?? suggestedName;
      reset();
      element('use-account').textContent = target === undefined ? 'Add account' : 'Apply account';
      homebridge.hideSchemaForm();
      element('connection-toolbar').hidden = true;
      element('connection-panel').hidden = false;
    } catch {
      element('settings-status').textContent = 'Unable to load account settings. Close and reopen settings to retry.';
    }
  };

  // Both the visible tiles and the internal selector share credential invalidation.
  let changeType = () => {
    reset();
    if (allowedTypes.includes(element('account-type').value) !== true) {
      element('account-type').value = allowedTypes[0];
    }
    let nextName = showProvider(element('account-type').value);
    if (element('account-name').value === suggestedName) {
      element('account-name').value = nextName;
    }
    suggestedName = nextName;
    element('use-homegraph').checked = false;
  };
  element('account-type').addEventListener('change', changeType);

  element('open-connection').addEventListener('click', (event) => {
    // The action belongs to the disclosure heading without activating its toggle.
    event?.preventDefault();
    event?.stopPropagation();
    return open();
  });

  element('cancel-connection').addEventListener('click', close);

  element('connect').addEventListener('click', async () => {
    if (busy === true) {
      return;
    }

    let type = element('account-type').value;
    if (allowedTypes.includes(type) !== true) {
      status('Choose a supported account type.', 'failed');
      return;
    }
    let credentials = readCredentials(type);
    if (hasRequiredCredentials(type, credentials) === false) {
      return;
    }
    try {
      credentials = accountCredentials(type, credentials);
    } catch (error) {
      status(error.message, 'failed');
      return;
    }

    let current = ++generation;

    // Retain the entered values for correction; only Cancel/Add clears the form.
    // A changed input retires this request's result even if authentication succeeds.
    for (let key of credentialFields) {
      enteredValues.set(key, element(key).value);
    }
    pending = undefined;
    busy = true;
    element('connect').disabled = true;
    element('use-account').disabled = true;
    status('Checking account connection…', 'pending');
    try {
      let payload = {
        type,
        ...credentials,
        fieldTest: element('field-test').checked === true,
        ...(type === ACCOUNT_TYPE.GOOGLE_HOME ? { useHomeGraph: element('use-homegraph').checked === true } : {}),
      };
      let result = await homebridge.request('/accounts/test', payload);

      if (current !== generation) {
        return;
      }

      if (result.status !== 'success') {
        status(
          result.status === 'timeout' ? 'Connection timed out. Try again.' : 'Connection failed. Check the sign-in fields.',
          result.status === 'timeout' ? 'timeout' : 'failed',
        );
        return;
      }
      // The server returns status only. Keep supplied persistent credentials
      // locally until Add, and bind that result to the exact displayed input.
      pending = { type, credentials, fieldTest: payload.fieldTest, useHomeGraph: payload.useHomeGraph };
      status('Connection successful', 'success');
    } catch {
      if (current === generation) {
        status('Unable to check the connection. Try again.', 'failed');
      }
    } finally {
      busy = false;
      updateCheckButton();
      element('use-account').disabled = pending === undefined;
      element('account-type').disabled = allowedTypes.length === 1;
    }
  });

  element('use-account').addEventListener('click', async () => {
    if (pending === undefined || busy === true) {
      return;
    }

    if (
      credentialFields.some((key) => enteredValues.get(key) !== element(key).value) ||
      pending.type !== element('account-type').value ||
      pending.fieldTest !== (element('field-test').checked === true) ||
      (pending.type === ACCOUNT_TYPE.GOOGLE_HOME && pending.useHomeGraph !== (element('use-homegraph').checked === true))
    ) {
      pending = undefined;
      element('use-account').disabled = true;
      status('Check the changed sign-in details before adding this account.');
      return;
    }

    if (element('account-name').value.trim() === '') {
      status('Enter an account name before finishing setup.');

      return;
    }

    busy = true;
    element('use-account').disabled = true;
    element('cancel-connection').disabled = true;
    // Staging commits the checked snapshot. Keep its inputs fixed until the
    // host accepts or rejects it, so completion cannot discard newer edits.
    let inputs = ['account-name', 'account-type', 'connect', ...credentialFields, 'field-test', 'use-homegraph'].map(element);
    let disabled = inputs.map((input) => input.disabled);
    for (let input of [...inputs, ...typeButtons]) {
      input.disabled = true;
    }

    let current = generation;

    try {
      // Read the latest draft and reject stale replacement targets. Never replace
      // the entire config with the snapshot captured before network requests.
      let configs = await homebridge.getPluginConfig();

      if (current !== generation) {
        return;
      }

      let staged = stageAccount(configs, {
        name: element('account-name').value,
        credentials: pending.credentials,
        type: pending.type,
        target,
        fieldTest: element('field-test').checked === true,
        useHomeGraph: pending.useHomeGraph,
      });

      await homebridge.updatePluginConfig(staged);

      // This accepts the checked account into the host draft. The surrounding
      // settings Save action still owns persistence of the complete configuration.
      close();
      element('settings-status').textContent =
        (target === undefined ? 'Account added' : 'Account updated') + ' in settings. Use Save below to apply your changes.';
    } catch {
      status('Unable to update settings. The account may have changed; cancel and reopen setup to retry.');
    } finally {
      busy = false;
      for (let [index, input] of inputs.entries()) {
        input.disabled = disabled[index];
      }
      for (let button of typeButtons) {
        button.disabled = false;
      }
      element('use-account').disabled = pending === undefined;
      updateCheckButton();
      element('cancel-connection').disabled = false;
    }
  });

  // Committing a text field on blur can repeat the last input event during
  // a click. Only a new value should reset the button or retire a request.
  for (let key of credentialFields) {
    let input = element(key);
    let edited = () => {
      if (enteredValues.get(key) !== input.value) {
        enteredValues.set(key, input.value);
        invalidate();
      }
    };
    input.addEventListener('input', edited);
    input.addEventListener('change', edited);
  }
  for (let key of ['field-test', 'use-homegraph']) {
    element(key).addEventListener('change', invalidate);
  }

  homebridge.showSchemaForm();

  return { open };
}
