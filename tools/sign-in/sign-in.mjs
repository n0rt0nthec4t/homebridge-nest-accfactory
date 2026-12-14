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
import { loadRuntime, googlePost, exchangeCode, GoogleRequestError, ChallengeProcessingError, CallbackInputError } from './engine.mjs';

// Define constants
const DEFAULT_TTL_MS = 15 * 60 * 1000;

// Fixed public error codes. Messages are static so no URL, code, token or
// server text can reach callers through the error surface.
export const SignInErrorCode = Object.freeze({
  ACTIVE: 'SIGNIN_SESSION_ACTIVE',
  EXPIRED: 'SIGNIN_SESSION_EXPIRED',
  NO_SESSION: 'SIGNIN_NO_SESSION',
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

/**
 * Create one sign-in session manager.
 * @param {object} [options]
 * @param {Function} [options.post] HTTP adapter for the two fixed Google endpoints.
 * @param {Function} [options.clock] Returns current epoch milliseconds; injectable for tests.
 * @param {number} [options.ttlMs] Pending-attempt lifetime in milliseconds.
 * @returns {{start: Function, complete: Function, cancel: Function}} Session manager with single-use attempts.
 */
export function createSignInSession({ post = googlePost, clock = Date.now, ttlMs = DEFAULT_TTL_MS } = {}) {
  if (typeof post !== 'function' || typeof clock !== 'function') {
    throw new TypeError('Sign-in session requires post and clock adapters');
  }

  // One pending attempt at a time; cleared on any terminal transition so a
  // completed or cancelled attempt can never be replayed.
  let pending = undefined;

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
     * @returns {Promise<{sessionId: string, authUrl: string, expiresAt: number}>}
     *   The browser presentation URL and its presentation deadline.
     */
    async start() {
      if (pending !== undefined) {
        if (clock() <= pending.expiresAt) {
          throw new SignInError(SignInErrorCode.ACTIVE);
        }
        clearPending();
      }
      let advice;
      try {
        advice = await loadRuntime({ post }).advice();
      } catch (error) {
        throw toSignInError(error, SignInErrorCode.REQUEST);
      }
      let sessionId = crypto.randomUUID();
      pending = { sessionId, advice, expiresAt: clock() + ttlMs };
      return { sessionId, authUrl: advice.url, expiresAt: pending.expiresAt };
    },

    /**
     * Complete the pending attempt with the user's final redirect URL or code.
     * Consumes the attempt before exchange so a failure cannot be retried on
     * stale bindings.
     * @param {string} pasted Callback URL, intermediate Google redirect URL, or bare code.
     * @returns {Promise<{refreshToken: string, deviceId: string}>} Persistent credentials for account setup.
     */
    async complete(pasted) {
      const attempt = takePending(undefined);
      clearPending();
      try {
        let account = await exchangeCode(attempt.advice, pasted, post);
        return { refreshToken: account.refreshToken, deviceId: account.deviceId };
      } catch (error) {
        throw toSignInError(error, SignInErrorCode.EXCHANGE);
      }
    },

    /**
     * Abandon the pending attempt. Unknown or absent session identifiers are
     * treated as already retired.
     * @param {string} [sessionId]
     */
    cancel(sessionId) {
      if (pending !== undefined && (sessionId === undefined || sessionId === pending.sessionId)) {
        clearPending();
      }
    },
  };
}
