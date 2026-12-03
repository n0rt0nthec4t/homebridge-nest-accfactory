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
// Code version 2026.12.02
// Mark Hulskamp

// Define our modules
import { ACCOUNT_TYPE } from './constants.js';
import { stageAccount } from './accounts.js';
import { accountCredentials } from './credentials.js';

export function setConnectionButtonState(button, state) {
  const label =
    {
      pending: 'Checking connection',
      success: 'Connection successful. Check again.',
      failed: 'Connection failed. Check the sign-in fields and try again.',
      timeout: 'Connection timed out. Try again.',
    }[state] ?? 'Check connection';
  button.setAttribute('data-connection-state', state ?? 'idle');
  button.setAttribute('aria-busy', String(state === 'pending'));
  button.setAttribute('aria-label', label);
  button.title = label;
  button.textContent = state === 'pending' ? 'Checking…' : 'Check connection';
}

export async function startSetup(homebridge, document) {
  // Generation identifies replies belonging to the current form and credentials.
  // Pending credentials are staged only by the explicit Add action.
  const element = (id) => document.getElementById(id);

  const credentialFields = ['issue-token', 'account-cookie', 'access-token', 'google-home-refresh', 'google-home-device'];
  let generation = 0;
  let pending = undefined;
  let target = undefined;
  let busy = false;
  let allowedTypes = [];
  let suggestedName = undefined;
  let typeButtons = [];

  const status = (message, failed = false, successful = false, connectionState) => {
    // All callers provide fixed messages; backend exception bodies are not shown.
    element('connection-status').textContent = message;
    element('connection-status').className =
      successful === true
        ? 'account-status account-verified text-success'
        : message.startsWith('Connection timed out') === true
          ? 'account-status account-warning'
          : failed === true
            ? 'account-status account-error text-danger'
            : 'account-status';
    if (connectionState !== undefined) {
      element('connection-status').className += ' connection-feedback';
      setConnectionButtonState(element('connect'), connectionState);
    }
  };

  const reset = () => {
    // Closing or changing account type discards temporary credentials and status.
    // The surrounding settings draft is unchanged.
    pending = undefined;
    for (const key of credentialFields) {
      element(key).value = '';
    }
    element('use-account').disabled = true;
    setConnectionButtonState(element('connect'));
    status('');
  };

  const close = () => {
    // Retire the pending reply before restoring the settings form. Cancellation
    // can race a successful server response, so aborting the request alone is insufficient.
    generation++;
    reset();
    element('connection-panel').hidden = true;
    element('connection-toolbar').hidden = false;
    homebridge.showSchemaForm();
  };

  const open = async (type = ACCOUNT_TYPE.GOOGLE_HOME, reconnectIndex) => {
    // Connect Account adds by default. Optional replacement callers retain the
    // original target snapshot so stale updates cannot replace another account.
    try {
      const configs = await homebridge.getPluginConfig();
      const block = configs.find((entry) => entry.platform === 'NestAccfactory');

      const selected = reconnectIndex === undefined ? undefined : block?.accounts?.[reconnectIndex];
      if (reconnectIndex !== undefined && (Number.isInteger(reconnectIndex) !== true || selected?.type !== type)) {
        throw new Error('Reconnect target changed');
      }
      target = selected === undefined ? undefined : { index: reconnectIndex, expected: JSON.stringify(selected) };
      element('settings-status').textContent = '';
      element('connection-heading').textContent =
        selected !== undefined ? 'Reconnect account' : type === ACCOUNT_TYPE.GOOGLE_HOME ? 'Add Google Home account' : 'Add account';
      element('connection-description').textContent =
        selected === undefined
          ? 'Check the sign-in details before adding a new account.'
          : 'Update sign-in details for “' + selected.name + '”.';
      suggestedName = { googlehome: 'Google Home', google: 'Google', nest: 'Nest' }[type];
      element('account-name').value = selected?.name ?? suggestedName;
      element('field-test').checked = selected?.fieldTest === true;
      element('use-homegraph').checked = selected?.useHomeGraph === true;
      element('homegraph-option').hidden = type !== ACCOUNT_TYPE.GOOGLE_HOME;
      // New connections share one selector. An existing target retains its type.
      allowedTypes = selected !== undefined ? [type] : [ACCOUNT_TYPE.GOOGLE_HOME, ACCOUNT_TYPE.GOOGLE, ACCOUNT_TYPE.NEST];
      const selector = element('account-type');
      selector.replaceChildren();
      element('account-type-tiles').replaceChildren();
      typeButtons = [];
      for (const value of allowedTypes) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = {
          googlehome: 'Add Google Home account',
          google: 'Add Google (Nest) account',
          nest: 'Add Nest account',
        }[value];
        selector.append(option);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'account-type-tile';
        button.value = value;
        button.ariaPressed = String(value === type);
        const icon = document.createElement('img');
        icon.src = 'icons/provider-' + value + '.png';
        icon.className = 'provider-icon-' + value;
        icon.alt = '';
        const label = document.createElement('span');
        label.textContent = { googlehome: 'Google Home', google: 'Google (Nest)', nest: 'Nest' }[value];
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
      element('google-fields').hidden = type !== ACCOUNT_TYPE.GOOGLE;
      element('nest-fields').hidden = type !== ACCOUNT_TYPE.NEST;
      element('google-home-fields').hidden = type !== ACCOUNT_TYPE.GOOGLE_HOME;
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
  const changeType = () => {
    generation++;
    reset();
    if (allowedTypes.includes(element('account-type').value) !== true) {
      element('account-type').value = allowedTypes[0];
    }
    for (const button of typeButtons) {
      button.ariaPressed = String(button.value === element('account-type').value);
    }
    const nextName = { googlehome: 'Google Home', google: 'Google', nest: 'Nest' }[element('account-type').value];
    if (element('account-name').value === suggestedName) {
      element('account-name').value = nextName;
    }
    suggestedName = nextName;
    element('google-fields').hidden = element('account-type').value !== ACCOUNT_TYPE.GOOGLE;
    element('nest-fields').hidden = element('account-type').value !== ACCOUNT_TYPE.NEST;
    element('google-home-fields').hidden = element('account-type').value !== ACCOUNT_TYPE.GOOGLE_HOME;
    element('homegraph-option').hidden = element('account-type').value !== ACCOUNT_TYPE.GOOGLE_HOME;
    element('use-homegraph').checked = false;
  };
  element('account-type').addEventListener('change', changeType);

  element('open-connection').addEventListener('click', (event) => {
    // The action belongs to the disclosure heading without activating its toggle.
    event?.preventDefault();
    event?.stopPropagation();
    return open();
  });

  element('cancel-connection').addEventListener('click', () => {
    // The bounded authentication check may still finish; ignore its reply after closing.
    close();
  });

  element('connect').addEventListener('click', async () => {
    if (busy === true) {
      return;
    }

    const type = element('account-type').value;
    if (allowedTypes.includes(type) !== true) {
      status('Choose a supported account type.', true);
      return;
    }
    const usingSso = type === ACCOUNT_TYPE.GOOGLE_HOME;
    let credentials =
      usingSso === true
        ? {
            refreshToken: element('google-home-refresh').value.trim(),
            ...(element('google-home-device').value.trim() !== '' ? { deviceId: element('google-home-device').value.trim() } : {}),
          }
        : type === ACCOUNT_TYPE.GOOGLE
          ? {
              issueToken: element('issue-token').value.trim(),
              cookie: element('account-cookie').value.trim(),
            }
          : { access_token: element('access-token').value.trim() };
    try {
      credentials = accountCredentials(type, credentials);
    } catch (error) {
      status(error.message, true);
      return;
    }

    const current = ++generation;

    // Retain the entered values for correction; only Cancel/Add clears the form.
    // A changed input retires this request's result even if authentication succeeds.
    const inputSnapshot = JSON.stringify(credentialFields.map((key) => element(key).value));
    pending = undefined;
    busy = true;
    element('connect').disabled = true;
    element('use-account').disabled = true;
    status('Checking account connection…', false, false, 'pending');
    try {
      const payload = {
        type,
        ...credentials,
        fieldTest: element('field-test').checked === true,
        ...(type === ACCOUNT_TYPE.GOOGLE_HOME ? { useHomeGraph: element('use-homegraph').checked === true } : {}),
      };
      const result = await homebridge.request('/accounts/test', payload);

      if (current !== generation) {
        return;
      }

      if (result.status !== 'success') {
        status(
          result.status === 'timeout' ? 'Connection timed out. Try again.' : 'Connection failed. Check the sign-in fields.',
          true,
          false,
          result.status === 'timeout' ? 'timeout' : 'failed',
        );
        return;
      }
      // The server returns status only. Keep supplied persistent credentials
      // locally until Add, and bind that result to the exact displayed input.
      pending = { type, credentials, inputSnapshot, fieldTest: payload.fieldTest, useHomeGraph: payload.useHomeGraph };
      element('use-account').disabled = false;
      status('Connection successful', false, true, 'success');
    } catch {
      if (current === generation) {
        status('Unable to check the connection. Try again.', true, false, 'failed');
      }
    } finally {
      busy = false;
      element('connect').disabled = false;
      element('use-account').disabled = pending === undefined;
      element('account-type').disabled = allowedTypes.length === 1;
    }
  });

  element('use-account').addEventListener('click', async () => {
    if (pending === undefined || busy === true) {
      return;
    }

    if (
      pending.inputSnapshot !== JSON.stringify(credentialFields.map((key) => element(key).value)) ||
      pending.type !== element('account-type').value ||
      pending.fieldTest !== (element('field-test').checked === true) ||
      (pending.type === ACCOUNT_TYPE.GOOGLE_HOME && pending.useHomeGraph !== (element('use-homegraph').checked === true))
    ) {
      pending = undefined;
      element('use-account').disabled = true;
      status('Check the changed sign-in details before adding this account.', true);
      return;
    }

    if (element('account-name').value.trim() === '') {
      status('Enter an account name before finishing setup.', true);

      return;
    }

    busy = true;
    element('use-account').disabled = true;
    element('cancel-connection').disabled = true;
    // Staging commits the checked snapshot. Keep its inputs fixed until the
    // host accepts or rejects it, so completion cannot discard newer edits.
    const inputs = ['account-name', 'account-type', 'connect', ...credentialFields, 'field-test', 'use-homegraph'].map(element);
    const disabled = inputs.map((input) => input.disabled);
    for (const input of [...inputs, ...typeButtons]) {
      input.disabled = true;
    }

    const current = generation;

    try {
      // Read the latest draft and reject stale replacement targets. Never replace
      // the entire config with the snapshot captured before network requests.
      const configs = await homebridge.getPluginConfig();

      if (current !== generation) {
        return;
      }

      const staged = stageAccount(configs, {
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
      status('Unable to update settings. The account may have changed; cancel and reopen setup to retry.', true);
    } finally {
      busy = false;
      for (const [index, input] of inputs.entries()) {
        input.disabled = disabled[index];
      }
      for (const button of typeButtons) {
        button.disabled = false;
      }
      element('use-account').disabled = pending === undefined;
      element('cancel-connection').disabled = false;
    }
  });

  for (const key of [...credentialFields, 'field-test', 'use-homegraph']) {
    const invalidate = () => {
      generation++;
      pending = undefined;
      element('use-account').disabled = true;
      status('');
      setConnectionButtonState(element('connect'));
    };
    element(key).addEventListener('change', invalidate);
    if (['field-test', 'use-homegraph'].includes(key) !== true) {
      element(key).addEventListener('input', invalidate);
    }
  }

  homebridge.showSchemaForm();

  return { open };
}
