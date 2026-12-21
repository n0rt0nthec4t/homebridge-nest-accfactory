// Generated from src/accounts/credentials.js by scripts/build.js. Do not edit directly.
// Account credential validation
// Part of homebridge-nest-accfactory
//
// Shared by browser setup and AccountSession. Returns only trimmed credential
// fields for the selected account type, without mutating input or performing I/O.
// Errors contain fixed messages/codes only; validation does not establish that
// Google or Nest accepts the credential. Request owners still reject redirects.
//
// Code version 2026.12.21
// Mark Hulskamp

// Define constants
import { ACCOUNT_TYPE } from './constants.js';

const REQUIRED_FIELDS = new Map([
  [ACCOUNT_TYPE.GOOGLE, ['issueToken', 'cookie']],
  [ACCOUNT_TYPE.NEST, ['access_token']],
  [ACCOUNT_TYPE.GOOGLE_HOME, ['refreshToken']],
]);

// Check field presence only. Call accountCredentials before submitting sign-in details.
export function hasRequiredCredentials(type, value) {
  return REQUIRED_FIELDS.get(type)?.every((field) => typeof value?.[field] === 'string' && value[field].trim() !== '') === true;
}

// Optional device context is validated separately. Account metadata and
// short-lived tokens are excluded from the returned credential record.
export function accountCredentials(type, value) {
  let fields = REQUIRED_FIELDS.get(type);
  // Fixed errors are safe for UI feedback and runtime failure classification.
  // Never include supplied fields or their values in a validation error.
  let failure = () =>
    Object.assign(new Error(type === ACCOUNT_TYPE.GOOGLE_HOME ? 'Invalid Google Home sign-in result' : 'Invalid account sign-in fields'), {
      code: 401,
    });

  // Reject malformed records and embedded header line breaks before callers
  // can construct requests. Trim into a new record, leaving configuration intact.
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) === true ||
    (value.type !== undefined && value.type !== type) ||
    hasRequiredCredentials(type, value) === false ||
    fields.some((field) => /[\r\n]/u.test(value[field].trim()) === true)
  ) {
    throw failure();
  }

  let credentials = Object.fromEntries(fields.map((field) => [field, value[field].trim()]));

  // Cookies may only accompany an HTTPS Google Accounts request. User-info URLs
  // are rejected even when their host is allowed; request owners block redirects.
  if (type === ACCOUNT_TYPE.GOOGLE) {
    let url = URL.parse(credentials.issueToken);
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
