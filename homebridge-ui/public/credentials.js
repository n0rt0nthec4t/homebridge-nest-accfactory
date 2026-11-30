// Generated from src/credentials.js by scripts/build.js. Do not edit directly.
// Account credential validation
// Part of homebridge-nest-accfactory
//
// Shared by browser setup and AccountSession. Returns only trimmed credential
// fields for the selected account type, without mutating input or performing I/O.
// Errors contain fixed messages/codes only; validation does not establish that
// Google or Nest accepts the credential. Request owners still reject redirects.
//
// Code version 2026.11.30
// Mark Hulskamp

// Define constants
import { ACCOUNT_TYPE } from './constants.js';

// Google requires issueToken/cookie; Nest requires access_token; Google Home
// requires refreshToken and accepts an optional UUID deviceId. Account metadata
// and any short-lived tokens are excluded from the returned credential record.
export function accountCredentials(type, value) {
  // Select persistent credentials for this login flow. Optional device context
  // is validated separately; unrelated account settings must not be returned.
  const fields =
    type === ACCOUNT_TYPE.GOOGLE
      ? ['issueToken', 'cookie']
      : type === ACCOUNT_TYPE.NEST
        ? ['access_token']
        : type === ACCOUNT_TYPE.GOOGLE_HOME
          ? ['refreshToken']
          : undefined;

  // Fixed errors are safe for UI feedback and runtime failure classification.
  // Never include supplied fields or their values in a validation error.
  const failure = () =>
    Object.assign(new Error(type === ACCOUNT_TYPE.GOOGLE_HOME ? 'Invalid Google Home sign-in result' : 'Invalid account sign-in fields'), {
      code: 401,
    });

  // Reject malformed records and embedded header line breaks before callers
  // can construct requests. Trim into a new record, leaving configuration intact.
  if (
    fields === undefined ||
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) === true ||
    (value.type !== undefined && value.type !== type) ||
    fields.some((field) => typeof value[field] !== 'string' || value[field].trim() === '' || /[\r\n]/u.test(value[field].trim()) === true)
  ) {
    throw failure();
  }

  const credentials = Object.fromEntries(fields.map((field) => [field, value[field].trim()]));

  // Cookies may only accompany an HTTPS Google Accounts request. User-info URLs
  // are rejected even when their host is allowed; request owners block redirects.
  if (type === ACCOUNT_TYPE.GOOGLE) {
    const url = URL.parse(credentials.issueToken);
    if (url?.origin !== 'https://accounts.google.com' || url.username !== '' || url.password !== '') {
      throw Object.assign(new Error('Invalid Google sign-in URL'), { code: 'ERR_INVALID_URL' });
    }
  }

  // Apply the same token bound and UUID format in setup and runtime. An omitted
  // device ID stays absent so AccountSession can generate an account-local ID.
  if (type === ACCOUNT_TYPE.GOOGLE_HOME) {
    if (
      /^[^\s]{1,8192}$/u.test(credentials.refreshToken) !== true ||
      (value.deviceId !== undefined &&
        (typeof value.deviceId !== 'string' ||
          /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(value.deviceId.trim()) !== true))
    ) {
      throw failure();
    }

    if (value.deviceId !== undefined) {
      credentials.deviceId = value.deviceId.trim();
    }
  }

  return credentials;
}
