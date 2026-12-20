// Google Home sign-in session API
// Part of homebridge-nest-accfactory
//
// Public cross-platform sign-in interface over the ported SSO challenge engine.
//
// Responsibilities:
// - Own one sign-in attempt lifecycle: start, complete, cancel
// - Keep pending attempt state single-use and time-bounded in memory only
// - Surface fixed-code errors that never contain URLs, codes or tokens
//
// Ownership:
// - The session owns its pending attempt; callers own presentation, storage and
//   delivery of returned credentials
// - HTTP, clock and identity persistence are injected at the boundary so tests
//   never contact Google or read wall time
//
// Code version 2026.12.13
'use strict';

// Define node.js modules
import crypto from 'node:crypto';

// Define our modules
import {
  loadRuntime,
  googlePost,
  unwrapPresentationUrl,
  exchangeCode,
  RETRYABLE_CATALOG_CODES,
  GoogleRequestError,
  ChallengeProcessingError,
  CallbackInputError,
} from './engine.mjs';

// Define constants
const DEFAULT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_CATALOG_RETRIES = 40;
const DEFAULT_RETRY_DELAY_MS = 250;

// Fixed public error codes. Messages are static so no URL, code, token or
// server text can reach callers through the error surface.
export const SignInErrorCode = Object.freeze({
  ACTIVE: 'SIGNIN_SESSION_ACTIVE',
  EXPIRED: 'SIGNIN_SESSION_EXPIRED',
  NO_SESSION: 'SIGNIN_NO_SESSION',
  CANCELLED: 'SIGNIN_CANCELLED',
  CHALLENGE: 'SIGNIN_CHALLENGE_FAILED',
  REQUEST: 'SIGNIN_REQUEST_FAILED',
  CALLBACK: 'SIGNIN_CALLBACK_INVALID',
  EXCHANGE: 'SIGNIN_EXCHANGE_FAILED',
});
const SIGNIN_ERROR_CODES = Object.freeze(new Set(Object.values(SignInErrorCode)));

export class SignInError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

// Translate engine failures to fixed codes after construction. Raw error.cause
// is intentionally omitted so injected or unexpected adapter errors cannot leak
// URLs, codes or tokens through error.cause or util.inspect(error). The
// fallback differs per stage: advice-stage unknowns are request failures,
// exchange-stage unknowns are exchange failures.
function toSignInError(error, fallback) {
  return mapError(error, fallback);
}

function mapError(error, fallback) {
  if (error instanceof SignInError) {
    let code = SIGNIN_ERROR_CODES.has(error.code) === true ? error.code : fallback;
    return new SignInError(code);
  }
  if (error?.name === 'AbortError') {
    return new SignInError(SignInErrorCode.CANCELLED);
  }
  if (error instanceof CallbackInputError) {
    return new SignInError(SignInErrorCode.CALLBACK);
  }
  if (error instanceof ChallengeProcessingError) {
    return new SignInError(SignInErrorCode.CHALLENGE);
  }
  if (error instanceof GoogleRequestError) {
    return new SignInError(SignInErrorCode.REQUEST);
  }
  return new SignInError(fallback);
}

function defaultSleep(delayMs, signal) {
  if (delayMs <= 0) {
    return signal?.aborted === true
      ? Promise.reject(Object.assign(new Error('Sleep cancelled'), { name: 'AbortError' }))
      : Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(Object.assign(new Error('Sleep cancelled'), { name: 'AbortError' }));
      return;
    }
    let timer = undefined;
    let onAbort = undefined;
    timer = setTimeout(() => {
      if (signal !== undefined && onAbort !== undefined) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, delayMs);
    if (signal !== undefined) {
      onAbort = () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('Sleep cancelled'), { name: 'AbortError' }));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Create one sign-in session manager.
 * @param {object} [options]
 * @param {Function} [options.post] HTTP adapter for the two fixed Google endpoints.
 * @param {Function} [options.resolveUrl] Unwraps the presentation URL server-side before returning it.
 * @param {Function} [options.clock] Returns current epoch milliseconds; injectable for tests.
 * @param {number} [options.ttlMs] Pending-attempt lifetime in milliseconds.
 * @param {number} [options.maxCatalogRetries] Maximum attempts on retryable catalogue-miss failures.
 * @param {number} [options.retryDelayMs] Delay between retryable catalogue-miss attempts in milliseconds.
 * @param {Function} [options.sleep] Injectable delay helper for tests.
 * @param {object} [options.catalog] Optional Objective-C reflection catalogue overriding bundled context.json.gz.
 * @param {number} [options.challengeTimeoutMs] Optional worker execution timeout override in milliseconds.
 * @param {boolean} [options.requireNetworkDenial] Fail closed when the runtime lacks Permission Model --allow-net support.
 * @param {object} [options.runtimeEnv] Optional runtime version/flags override for tests.
 * @returns {{start: Function, complete: Function, cancel: Function}} Session manager with single-use attempts.
 */
export function createSignInSession({
  post = googlePost,
  resolveUrl = unwrapPresentationUrl,
  clock = Date.now,
  ttlMs = DEFAULT_TTL_MS,
  maxCatalogRetries = DEFAULT_MAX_CATALOG_RETRIES,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  sleep = defaultSleep,
  catalog = undefined,
  challengeTimeoutMs = undefined,
  requireNetworkDenial = false,
  runtimeEnv = undefined,
} = {}) {
  if (
    typeof post !== 'function' ||
    typeof resolveUrl !== 'function' ||
    typeof clock !== 'function' ||
    typeof sleep !== 'function'
  ) {
    throw new TypeError('Sign-in session requires post, resolveUrl, clock and sleep adapters');
  }
  if (typeof requireNetworkDenial !== 'boolean') {
    throw new TypeError('requireNetworkDenial must be a boolean');
  }
  if (
    Number.isFinite(ttlMs) !== true ||
    ttlMs <= 0 ||
    Number.isInteger(maxCatalogRetries) !== true ||
    maxCatalogRetries < 1 ||
    maxCatalogRetries > 100 ||
    Number.isFinite(retryDelayMs) !== true ||
    retryDelayMs < 0
  ) {
    throw new RangeError('Sign-in session timing and retry limits are out of range');
  }

  // One pending attempt, in-flight start or active exchange at a time; cleared
  // on any terminal transition so a completed, cancelled or stale attempt can
  // never be replayed. Cancelled exchanges remain tracked in settlingExchanges
  // until their adapter settles without blocking a replacement start().
  let pending = undefined;
  let inFlightStart = undefined;
  let activeExchange = undefined;
  let settlingExchanges = new Set();

  function clearPending() {
    pending = undefined;
  }

  function takePending(sessionId) {
    if (pending === undefined) {
      throw new SignInError(SignInErrorCode.NO_SESSION);
    }
    if (sessionId !== undefined && sessionId !== pending.sessionId) {
      throw new SignInError(SignInErrorCode.NO_SESSION);
    }
    if (clock() > pending.expiresAt) {
      clearPending();
      throw new SignInError(SignInErrorCode.EXPIRED);
    }
    return pending;
  }

  return {
    /**
     * Begin one sign-in attempt.
     * @param {{signal?: AbortSignal}} [options]
     * @returns {Promise<{sessionId: string, authUrl: string, expiresAt: number, attempts: number}>}
     *   The browser presentation URL, its presentation deadline and challenge attempts used.
     */
    async start({ signal = undefined } = {}) {
      let controller = new AbortController();
      let combinedSignal = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);
      if (inFlightStart !== undefined || activeExchange !== undefined) {
        throw new SignInError(SignInErrorCode.ACTIVE);
      }
      let startState = { controller, cancelled: combinedSignal.aborted === true };
      let onAbort = () => {
        startState.cancelled = true;
        if (inFlightStart === startState) {
          inFlightStart = undefined;
        }
      };
      let advice = undefined;
      let authUrl = undefined;
      let expiresAt = 0;
      let attempts = 0;
      try {
        if (pending !== undefined) {
          if (clock() <= pending.expiresAt) {
            throw new SignInError(SignInErrorCode.ACTIVE);
          }
          clearPending();
        }
        if (startState.cancelled === true || combinedSignal.aborted === true) {
          throw new SignInError(SignInErrorCode.CANCELLED);
        }
        inFlightStart = startState;
        combinedSignal.addEventListener('abort', onAbort, { once: true });
        let runtime = loadRuntime({ post, catalog, challengeTimeoutMs, requireNetworkDenial, runtimeEnv });
        for (let attempt = 1; attempt <= maxCatalogRetries; attempt += 1) {
          if (startState.cancelled === true || combinedSignal.aborted === true) {
            throw new SignInError(SignInErrorCode.CANCELLED);
          }
          attempts = attempt;
          try {
            advice = await runtime.advice({ signal: combinedSignal });
            break;
          } catch (error) {
            if (error?.name === 'AbortError' || startState.cancelled === true || combinedSignal.aborted === true) {
              throw new SignInError(SignInErrorCode.CANCELLED);
            }
            if (
              error instanceof ChallengeProcessingError &&
              RETRYABLE_CATALOG_CODES.has(error.code) === true &&
              attempt < maxCatalogRetries
            ) {
              await sleep(retryDelayMs, combinedSignal);
              continue;
            }
            throw error;
          }
        }
        if (startState.cancelled === true || combinedSignal.aborted === true) {
          throw new SignInError(SignInErrorCode.CANCELLED);
        }
        authUrl = await resolveUrl(advice.url, undefined, combinedSignal);
        if (startState.cancelled === true || combinedSignal.aborted === true) {
          throw new SignInError(SignInErrorCode.CANCELLED);
        }
        expiresAt = clock() + ttlMs;
      } catch (error) {
        throw toSignInError(error, SignInErrorCode.REQUEST);
      } finally {
        combinedSignal.removeEventListener('abort', onAbort);
        if (inFlightStart === startState) {
          inFlightStart = undefined;
        }
      }
      if (startState.cancelled === true || combinedSignal.aborted === true) {
        throw new SignInError(SignInErrorCode.CANCELLED);
      }
      let sessionId = crypto.randomUUID();
      pending = { sessionId, advice, authUrl, expiresAt };
      return { sessionId, authUrl, expiresAt: pending.expiresAt, attempts };
    },

    /**
     * Complete the pending attempt with the user's final redirect URL, Console line or code.
     * Validates session ownership before consuming the attempt so a stale tab
     * cannot discard a replacement attempt.
     * @param {string} pasted Callback URL, Console line, intermediate Google redirect URL, or bare code.
     * @param {string} [sessionId] Expected session identifier from start().
     * @param {{signal?: AbortSignal}} [options] Optional cancellation signal.
     * @returns {Promise<{refreshToken: string, deviceId: string}>} Persistent credentials for account setup.
     */
    async complete(pasted, sessionId = undefined, { signal = undefined } = {}) {
      let controller = new AbortController();
      let combinedSignal = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);
      let attempt = undefined;
      try {
        attempt = takePending(sessionId);
      } catch (error) {
        throw toSignInError(error, SignInErrorCode.EXCHANGE);
      }
      clearPending();
      let exchangeState = { sessionId: attempt.sessionId, controller, cancelled: combinedSignal.aborted === true };
      let onAbort = () => {
        exchangeState.cancelled = true;
        if (activeExchange === exchangeState) {
          activeExchange = undefined;
        }
      };
      if (exchangeState.cancelled === false) {
        activeExchange = exchangeState;
        settlingExchanges.add(exchangeState);
        combinedSignal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        if (exchangeState.cancelled === true || combinedSignal.aborted === true) {
          throw new SignInError(SignInErrorCode.CANCELLED);
        }
        let account = await exchangeCode(attempt.advice, pasted, post, combinedSignal);
        if (exchangeState.cancelled === true || combinedSignal.aborted === true) {
          throw new SignInError(SignInErrorCode.CANCELLED);
        }
        return { refreshToken: account.refreshToken, deviceId: account.deviceId };
      } catch (error) {
        if (exchangeState.cancelled === true || combinedSignal.aborted === true || error?.name === 'AbortError') {
          throw new SignInError(SignInErrorCode.CANCELLED);
        }
        throw toSignInError(error, SignInErrorCode.EXCHANGE);
      } finally {
        combinedSignal.removeEventListener('abort', onAbort);
        settlingExchanges.delete(exchangeState);
        if (activeExchange === exchangeState) {
          activeExchange = undefined;
        }
      }
    },

    /**
     * Abandon the pending attempt, in-flight start or in-flight token exchange.
     * Unknown session identifiers leave the active attempt untouched.
     * @param {string} [sessionId]
     */
    cancel(sessionId = undefined) {
      if (inFlightStart !== undefined && sessionId === undefined) {
        let currentStart = inFlightStart;
        inFlightStart = undefined;
        currentStart.cancelled = true;
        currentStart.controller.abort();
      }
      if (pending !== undefined && (sessionId === undefined || sessionId === pending.sessionId)) {
        clearPending();
      }
      if (activeExchange !== undefined && (sessionId === undefined || sessionId === activeExchange.sessionId)) {
        let currentExchange = activeExchange;
        activeExchange = undefined;
        currentExchange.cancelled = true;
        currentExchange.controller.abort();
      }
      for (let exchangeState of settlingExchanges) {
        if (sessionId === undefined || sessionId === exchangeState.sessionId) {
          exchangeState.cancelled = true;
          exchangeState.controller.abort();
        }
      }
    },
  };
}
