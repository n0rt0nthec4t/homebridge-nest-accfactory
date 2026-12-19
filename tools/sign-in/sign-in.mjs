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

export class SignInError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

// Translate engine failures to fixed codes after construction; engine errors
// already exclude response bodies and credentials by design. The fallback
// differs per stage: advice-stage unknowns are request failures, exchange-stage
// unknowns are exchange failures.
function toSignInError(error, fallback) {
  let mapped = mapError(error, fallback);
  mapped.cause = error;
  return mapped;
}

function mapError(error, fallback) {
  if (error instanceof SignInError) {
    return error;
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
} = {}) {
  if (
    typeof post !== 'function' ||
    typeof resolveUrl !== 'function' ||
    typeof clock !== 'function' ||
    typeof sleep !== 'function'
  ) {
    throw new TypeError('Sign-in session requires post, resolveUrl, clock and sleep adapters');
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

  // One pending attempt or in-flight start at a time; cleared on any terminal
  // transition so a completed, cancelled or stale attempt can never be replayed.
  let pending = undefined;
  let inFlight = undefined;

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
      if (inFlight !== undefined) {
        throw new SignInError(SignInErrorCode.ACTIVE);
      }
      if (pending !== undefined) {
        if (clock() <= pending.expiresAt) {
          throw new SignInError(SignInErrorCode.ACTIVE);
        }
        clearPending();
      }
      let controller = new AbortController();
      let combinedSignal = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]);
      inFlight = controller;
      let advice = undefined;
      let authUrl = undefined;
      let attempts = 0;
      try {
        let runtime = loadRuntime({ post, catalog, challengeTimeoutMs });
        for (let attempt = 1; attempt <= maxCatalogRetries; attempt += 1) {
          if (combinedSignal.aborted === true) {
            throw new SignInError(SignInErrorCode.CANCELLED);
          }
          attempts = attempt;
          try {
            advice = await runtime.advice({ signal: combinedSignal });
            break;
          } catch (error) {
            if (error?.name === 'AbortError' || combinedSignal.aborted === true) {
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
        if (combinedSignal.aborted === true) {
          throw new SignInError(SignInErrorCode.CANCELLED);
        }
        authUrl = await resolveUrl(advice.url, undefined, combinedSignal);
        if (combinedSignal.aborted === true) {
          throw new SignInError(SignInErrorCode.CANCELLED);
        }
      } catch (error) {
        throw toSignInError(error, SignInErrorCode.REQUEST);
      } finally {
        if (inFlight === controller) {
          inFlight = undefined;
        }
      }
      let sessionId = crypto.randomUUID();
      pending = { sessionId, advice, authUrl, expiresAt: clock() + ttlMs };
      return { sessionId, authUrl, expiresAt: pending.expiresAt, attempts };
    },

    /**
     * Complete the pending attempt with the user's final redirect URL, Console line or code.
     * Validates session ownership before consuming the attempt so a stale tab
     * cannot discard a replacement attempt.
     * @param {string} pasted Callback URL, Console line, intermediate Google redirect URL, or bare code.
     * @param {string} [sessionId] Expected session identifier from start().
     * @returns {Promise<{refreshToken: string, deviceId: string}>} Persistent credentials for account setup.
     */
    async complete(pasted, sessionId = undefined) {
      let attempt = takePending(sessionId);
      clearPending();
      try {
        let account = await exchangeCode(attempt.advice, pasted, post);
        return { refreshToken: account.refreshToken, deviceId: account.deviceId };
      } catch (error) {
        throw toSignInError(error, SignInErrorCode.EXCHANGE);
      }
    },

    /**
     * Abandon the pending or in-flight attempt. Unknown session identifiers
     * leave the active attempt untouched.
     * @param {string} [sessionId]
     */
    cancel(sessionId = undefined) {
      if (inFlight !== undefined && sessionId === undefined) {
        inFlight.abort();
      }
      if (pending !== undefined && (sessionId === undefined || sessionId === pending.sessionId)) {
        clearPending();
      }
    },
  };
}
