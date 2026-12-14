// Cross-platform sign-in session API contract tests.
// All Google endpoints are replaced at the post boundary; fixtures use
// fabricated credentials and never contact the network.
import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import protobuf from 'protobufjs';

import { createSignInSession, SignInError, SignInErrorCode } from '../sign-in.mjs';

// Fabricated values; any resemblance to real credentials is coincidental and
// doubles as a redaction probe.
const FAKE_REFRESH = 'fabricated-refresh-SECRET';
const FAKE_URL = 'https://accounts.google.com/embedded/setup/v2/safarivc?as=fake';

// protobufjs loadSync requires a filesystem path, not a URL object.
let schema = protobuf.loadSync(fileURLToPath(new URL('../iosguard.proto', import.meta.url)));

function pack(outer, inner, value) {
  let encode = (name, message) => schema.lookupType('google.iosguard.' + name).encode(message).finish();
  return Buffer.from(encode(outer, { data: { data: zlib.deflateSync(encode(inner, value)), format: [1] } }))
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_');
}

// A challenge pair with empty scripts and a preset responseCode takes the
// engine's no-worker shortcut while still exercising envelope handling.
function fakeAdviceBody() {
  return {
    uri: encodeURIComponent(FAKE_URL),
    code_verifier: 'fabricated-verifier',
    iosguard_challenge: {
      device_challenge_setup: pack('DeviceChallengeSetup', 'DeviceChallengeSetupDecompressed', { jsCode: '' }),
      device_challenge: pack('DeviceChallenge', 'DeviceChallengeDecompressed', {
        jsCode: '',
        responseCode: 'fabricated-result',
        deviceChallengeId: { low: 1, high: 0, unsigned: true },
      }),
    },
  };
}

function recordingPost(handler) {
  let calls = [];
  let post = async (url, body, headers) => {
    calls.push({ url, body, headers });
    return handler(url, body, calls.length);
  };
  post.calls = calls;
  return post;
}

function sessionWith(handler, options = {}) {
  return createSignInSession({ post: recordingPost(handler), ...options });
}

test('start returns a session id, presentation URL and deadline', async () => {
  let session = sessionWith(() => fakeAdviceBody());
  let started = await session.start();
  assert.equal(typeof started.sessionId, 'string');
  assert.match(started.authUrl, /^https:\/\/accounts\.google\.com\/embedded\/setup\/v2\/safarivc/);
  assert.ok(started.expiresAt > Date.now());
  assert.equal(session.post === undefined, true);
});

test('start posts the enrollment body to the fixed advice endpoint only', async () => {
  let post = recordingPost(() => fakeAdviceBody());
  let session = createSignInSession({ post });
  await session.start();
  assert.equal(post.calls.length, 1);
  assert.equal(post.calls[0].url, 'https://oauthaccountmanager.googleapis.com/v1/authadvice');
  assert.equal(typeof post.calls[0].body.device_id, 'string');
  assert.equal(post.calls[0].body.request_trigger, 'ADD_ACCOUNT');
});

test('a second start while an attempt is pending is rejected', async () => {
  let session = sessionWith(() => fakeAdviceBody());
  await session.start();
  await assert.rejects(session.start(), (error) => error.code === SignInErrorCode.ACTIVE);
});

test('complete exchanges the pasted code and returns fabricated credentials', async () => {
  let post = recordingPost((url) => (url.includes('authadvice') ? fakeAdviceBody() : { refresh_token: FAKE_REFRESH }));
  let session = createSignInSession({ post });
  await session.start();
  let account = await session.complete('fake-code');
  assert.equal(account.refreshToken, FAKE_REFRESH);
  assert.equal(typeof account.deviceId, 'string');
  let exchange = post.calls[post.calls.length - 1];
  assert.equal(exchange.url, 'https://oauth2.googleapis.com/token');
});

test('an attempt is consumed before exchange so retries cannot replay bindings', async () => {
  let post = recordingPost((url) => (url.includes('authadvice') ? fakeAdviceBody() : { refresh_token: FAKE_REFRESH }));
  let session = createSignInSession({ post });
  await session.start();
  await session.complete('fake-code');
  await assert.rejects(session.complete('fake-code-again'), (error) => error.code === SignInErrorCode.NO_SESSION);
});

test('complete without a pending attempt is rejected', async () => {
  let session = sessionWith(() => fakeAdviceBody());
  await assert.rejects(session.complete('fake-code'), (error) => error.code === SignInErrorCode.NO_SESSION);
});

test('cancel retires the pending attempt and frees the slot', async () => {
  let session = sessionWith(() => fakeAdviceBody());
  let started = await session.start();
  session.cancel(started.sessionId);
  await assert.rejects(session.complete('fake-code'), (error) => error.code === SignInErrorCode.NO_SESSION);
  let again = await session.start();
  assert.notEqual(again.sessionId, started.sessionId);
});

test('cancel with an unknown session id leaves the pending attempt intact', async () => {
  let post = recordingPost((url) => (url.includes('authadvice') ? fakeAdviceBody() : { refresh_token: FAKE_REFRESH }));
  let session = createSignInSession({ post });
  await session.start();
  session.cancel('00000000-0000-0000-0000-000000000000');
  let account = await session.complete('fake-code');
  assert.equal(account.refreshToken, FAKE_REFRESH);
});

test('a pending attempt expires after its ttl using the injected clock', async () => {
  let now = 1000;
  let session = sessionWith(() => fakeAdviceBody(), { clock: () => now, ttlMs: 50 });
  await session.start();
  now = 2000;
  await assert.rejects(session.complete('fake-code'), (error) => error.code === SignInErrorCode.EXPIRED);
});

test('start after expiry replaces the stale attempt', async () => {
  let now = 1000;
  let session = sessionWith(() => fakeAdviceBody(), { clock: () => now, ttlMs: 50 });
  await session.start();
  now = 2000;
  let started = await session.start();
  assert.equal(typeof started.sessionId, 'string');
});

test('advice transport failures map to the request code', async () => {
  let session = sessionWith(() => {
    throw new Error('network down');
  });
  await assert.rejects(session.start(), (error) => error.code === SignInErrorCode.REQUEST);
});

test('malformed advice responses map to the challenge code', async () => {
  let session = sessionWith(() => ({ uri: encodeURIComponent(FAKE_URL), code_verifier: 'v', iosguard_challenge: {} }));
  await assert.rejects(session.start(), (error) => error.code === SignInErrorCode.CHALLENGE);
});

test('exchange rejections never disclose fabricated secrets', async () => {
  let post = recordingPost((url, body, n) => {
    if (url.includes('authadvice')) {
      return fakeAdviceBody();
    }
    let error = new Error('Google rejected request containing ' + FAKE_REFRESH);
    error.name = 'GoogleRequestError';
    throw error;
  });
  let session = createSignInSession({ post });
  await session.start();
  await assert.rejects(
    session.complete('fake-code'),
    (error) => {
      assert.ok(error instanceof SignInError);
      assert.doesNotMatch(error.message, /fabricated|SECRET|accounts\.google\.com|oauth/i);
      return true;
    },
  );
});

test('constructor rejects missing adapters', () => {
  assert.throws(() => createSignInSession({ post: 'not-a-function' }), TypeError);
});
