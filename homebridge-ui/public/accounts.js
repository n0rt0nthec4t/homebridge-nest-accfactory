// Account configuration updates
// Part of homebridge-nest-accfactory
//
// stageAccount() validates a reviewed connection, then adds or reconnects an
// account in a configuration copy. Reconnects reject targets changed since setup
// began; unrelated accounts, overrides and unknown fields are preserved.
//
// This module performs no network requests, file writes or input mutation. The
// settings host owns staging and persistence of the returned draft.
//
// Code version 2026.11.30
// Mark Hulskamp

// Define constants
import { ACCOUNT_TYPE } from './constants.js';

// Define our modules
import { accountCredentials } from './credentials.js';

export function stageAccount(configs, { name, type, credentials, target, fieldTest, useHomeGraph } = {}) {
  const usingSso = type === ACCOUNT_TYPE.GOOGLE_HOME;
  if (
    Array.isArray(configs) !== true ||
    typeof name !== 'string' ||
    name.trim() === '' ||
    (fieldTest !== undefined && typeof fieldTest !== 'boolean') ||
    (useHomeGraph !== undefined && (usingSso !== true || typeof useHomeGraph !== 'boolean'))
  ) {
    throw new Error('Invalid account connection');
  }
  credentials = accountCredentials(type, credentials);

  let result = structuredClone(configs);

  // Copy the full document rather than rebuilding schema-known fields: advanced
  // options and unrelated plugin blocks must survive account setup unchanged.
  let blockIndex = result.findIndex((block) => block.platform === 'NestAccfactory');

  if (blockIndex < 0) {
    // An absent plugin block is valid for first setup, but never for reconnect:
    // the account selected earlier would no longer exist in the latest draft.
    if (target !== undefined) {
      throw new Error('Account configuration changed');
    }

    blockIndex = result.length;
    result.push({ platform: 'NestAccfactory', name: 'NestAccfactory' });
  }

  let block = result[blockIndex];

  if (block.accounts !== undefined && Array.isArray(block.accounts) !== true) {
    throw new Error('Invalid account configuration');
  }

  let accounts = block.accounts ?? [];
  let index = accounts.length;

  if (target !== undefined) {
    // Compare the complete selected account before updating it, preserving edits
    // made while authentication was in flight instead of overwriting them.
    index = target.index;
    if (Number.isInteger(index) !== true || accounts[index]?.type !== type || JSON.stringify(accounts[index]) !== target.expected) {
      throw new Error('Account configuration changed');
    }
  }

  let account = {
    // Replace only reviewed fields; advanced options and exclusion stay as saved.
    ...accounts[index],
    name: name.trim(),
    type,
    ...credentials,
  };
  if (usingSso === true && credentials.deviceId === undefined) {
    // A new refresh credential without its device ID must not inherit the old
    // account's enrollment context. Runtime will generate an account-local ID.
    delete account.deviceId;
  }

  if (type === ACCOUNT_TYPE.GOOGLE) {
    for (const key of ['refreshToken', 'deviceId']) {
      delete account[key];
    }
  }

  // Preserve the existing optional field. An explicit environment change during
  // reconnect updates it; a new production account needs no stored default.
  if (typeof fieldTest === 'boolean' && (fieldTest === true || Object.hasOwn(account, 'fieldTest') === true)) {
    account.fieldTest = fieldTest;
  }

  // Backend selection is reviewed with the credential check. Keep the default
  // implicit for new accounts, while allowing an existing opt-in to be disabled.
  if (typeof useHomeGraph === 'boolean' && (useHomeGraph === true || Object.hasOwn(account, 'useHomeGraph') === true)) {
    account.useHomeGraph = useHomeGraph;
  }

  accounts[index] = account;
  block.accounts = accounts;

  return result;
}
