// Cross-platform sign-in session API contract tests.
// All Google endpoints are replaced at the post boundary; fixtures use
// fabricated credentials and never contact the network.
import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import protobuf from 'protobufjs';

import { createSignInSession, SignInError, SignInErrorCode } from '../sign-in.mjs';
import { unwrapPresentationUrl, callbackCode } from '../engine.mjs';

// Fabricated values; any resemblance to real credentials is coincidental and
// doubles as a redaction probe.
const FAKE_REFRESH = 'fabricated-refresh-SECRET';
const FAKE_URL = 'https://accounts.google.com/embedded/setup/v2/safarivc?as=fake';
const FAKE_CLIENT_SCHEME = 'com.google.sso.498579633514-hhlrn8mcjv1427j0s19dgfoe5cqaba4l';
const FAKE_UNWRAPPED_URL =
  'https://accounts.google.com/v3/signin/identifier?flowName=GlifSetupSafariVC&dsh=S-fake-123';
const FAKE_TEST_CATALOG = {
  images: ['/System/Library/Frameworks/Foundation.framework/Foundation'],
  classes: [['NSObject', null, 0, [['missingEncoding', null]]]],
  receipt: '',
  jsValueOffsets: [0, 0],
  appInfo: {
    CFBundleIdentifier: 'com.google.Chromecast',
    CFBundleShortVersionString: '3.11',
    CFBundleVersion: '3.11.0',
    CFBundleURLTypes: [{ CFBundleURLSchemes: [FAKE_CLIENT_SCHEME] }],
  },
};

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

function fakeJsAdviceBody(setupJs, challengeJs) {
  return {
    uri: encodeURIComponent(FAKE_URL),
    code_verifier: 'fabricated-verifier',
    iosguard_challenge: {
      device_challenge_setup: pack('DeviceChallengeSetup', 'DeviceChallengeSetupDecompressed', { jsCode: setupJs }),
      device_challenge: pack('DeviceChallenge', 'DeviceChallengeDecompressed', {
        jsCode: challengeJs,
        responseCode: '',
        deviceChallengeId: { low: 1, high: 0, unsigned: true },
      }),
    },
  };
}

function fakeResponse(status, location) {
  return {
    status,
    headers: {
      get(name) {
        return name.toLowerCase() === 'location' ? location : null;
      },
    },
  };
}

function sessionWith(handler, options = {}) {
  return createSignInSession({
    post: recordingPost(handler),
    resolveUrl: async (url) => url,
    retryDelayMs: 0,
    ...options,
  });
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
  let session = createSignInSession({ post, resolveUrl: async (url) => url, retryDelayMs: 0 });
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
  let session = createSignInSession({ post, resolveUrl: async (url) => url, retryDelayMs: 0 });
  await session.start();
  let account = await session.complete('fake-code');
  assert.equal(account.refreshToken, FAKE_REFRESH);
  assert.equal(typeof account.deviceId, 'string');
  let exchange = post.calls[post.calls.length - 1];
  assert.equal(exchange.url, 'https://oauth2.googleapis.com/token');
});

test('an attempt is consumed before exchange so retries cannot replay bindings', async () => {
  let post = recordingPost((url) => (url.includes('authadvice') ? fakeAdviceBody() : { refresh_token: FAKE_REFRESH }));
  let session = createSignInSession({ post, resolveUrl: async (url) => url, retryDelayMs: 0 });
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
  let session = createSignInSession({ post, resolveUrl: async (url) => url, retryDelayMs: 0 });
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
  let post = recordingPost((url) => {
    if (url.includes('authadvice')) {
      return fakeAdviceBody();
    }
    let error = new Error('Google rejected request containing ' + FAKE_REFRESH);
    error.name = 'GoogleRequestError';
    throw error;
  });
  let session = createSignInSession({ post, resolveUrl: async (url) => url, retryDelayMs: 0 });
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

test('constructor rejects missing adapters and invalid retry bounds', () => {
  assert.throws(() => createSignInSession({ post: 'not-a-function' }), TypeError);
  assert.throws(() => createSignInSession({ resolveUrl: 'not-a-function' }), TypeError);
  assert.throws(() => createSignInSession({ sleep: 'not-a-function' }), TypeError);
  assert.throws(() => createSignInSession({ maxCatalogRetries: 0 }), RangeError);
  assert.throws(() => createSignInSession({ maxCatalogRetries: 101 }), RangeError);
  assert.throws(() => createSignInSession({ retryDelayMs: -1 }), RangeError);
  assert.throws(() => createSignInSession({ ttlMs: 0 }), RangeError);
});

test('complete rejects stale sessionId without discarding the active replacement session', async () => {
  let now = 1000;
  let post = recordingPost((url) => (url.includes('authadvice') ? fakeAdviceBody() : { refresh_token: FAKE_REFRESH }));
  let session = createSignInSession({ post, resolveUrl: async (url) => url, clock: () => now, ttlMs: 50, retryDelayMs: 0 });
  let first = await session.start();
  now = 2000;
  let second = await session.start();
  assert.notEqual(second.sessionId, first.sessionId);
  await assert.rejects(session.complete('stale-code', first.sessionId), (error) => error.code === SignInErrorCode.NO_SESSION);
  let account = await session.complete('fresh-code', second.sessionId);
  assert.equal(account.refreshToken, FAKE_REFRESH);
});

test('unwrapPresentationUrl unwraps safarivc 302 and preserves padded igresponse fragment verbatim', async () => {
  let seen = undefined;
  let raw = FAKE_URL + '#igresponse=abc-_123==';
  let unwrapped = await unwrapPresentationUrl(raw, async (url, init) => {
    seen = { url, init };
    return fakeResponse(302, FAKE_UNWRAPPED_URL);
  });
  assert.equal(seen.url, FAKE_URL);
  assert.equal(seen.url.includes('#'), false);
  assert.equal(seen.init.redirect, 'manual');
  assert.match(seen.init.headers['User-Agent'], /Safari\//);
  assert.equal(unwrapped, FAKE_UNWRAPPED_URL + '#igresponse=abc-_123==');
});

test('unwrapPresentationUrl rejects non-3xx, missing location and unexpected targets without leaking secrets', async () => {
  let cases = [
    fakeResponse(400, null),
    fakeResponse(302, null),
    fakeResponse(302, 'https://evil.example/v3/signin/identifier?flowName=GlifSetupSafariVC&dsh=SECRET'),
    fakeResponse(302, 'https://accounts.google.com/v3/signin/identifier?flowName=OtherFlow&dsh=SECRET'),
    fakeResponse(302, 'https://accounts.google.com/other/path?flowName=GlifSetupSafariVC&dsh=SECRET'),
  ];
  for (let res of cases) {
    await assert.rejects(
      unwrapPresentationUrl(FAKE_URL + '#igresponse=SECRET_FRAG==', async () => res),
      (error) => {
        assert.doesNotMatch(error.message, /SECRET|dsh|igresponse|evil\.example/i);
        return true;
      },
    );
  }
});

test('start retries retryable catalogue misses up to the bound and stops immediately on non-retryable failures', async () => {
  let missingClassScript = '(function (env) { env.br(0, 0, "MissingClass"); return "ok"; })';
  let calls = 0;
  let session = sessionWith(
    () => {
      calls += 1;
      return calls < 3 ? fakeJsAdviceBody(';', missingClassScript) : fakeAdviceBody();
    },
    { catalog: FAKE_TEST_CATALOG, maxCatalogRetries: 5 },
  );
  let started = await session.start();
  assert.equal(started.attempts, 3);
  assert.equal(calls, 3);

  let exhaustedCalls = 0;
  let exhausted = sessionWith(
    () => {
      exhaustedCalls += 1;
      return fakeJsAdviceBody(';', missingClassScript);
    },
    { catalog: FAKE_TEST_CATALOG, maxCatalogRetries: 2 },
  );
  await assert.rejects(exhausted.start(), (error) => error.code === SignInErrorCode.CHALLENGE);
  assert.equal(exhaustedCalls, 2);

  let nonRetryableCalls = 0;
  let nonRetryable = sessionWith(
    () => {
      nonRetryableCalls += 1;
      return { uri: encodeURIComponent(FAKE_URL), code_verifier: 'v', iosguard_challenge: {} };
    },
    { catalog: FAKE_TEST_CATALOG, maxCatalogRetries: 5 },
  );
  await assert.rejects(nonRetryable.start(), (error) => error.code === SignInErrorCode.CHALLENGE);
  assert.equal(nonRetryableCalls, 1);
});

test('start supports AbortSignal and cancel while in flight and frees the session slot', async () => {
  let controller = new AbortController();
  let session = sessionWith(
    async (_url, _body, _headers, _fetchImpl, signal) => {
      await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    },
  );
  let pendingStart = session.start({ signal: controller.signal });
  controller.abort();
  await assert.rejects(pendingStart, (error) => error.code === SignInErrorCode.CANCELLED);

  let post = recordingPost((url, _body, count) => {
    if (count === 1) {
      return new Promise((_resolve, reject) => {
        // Handled via session.cancel() below
        setTimeout(() => reject(new Error('should have cancelled')), 5000);
      });
    }
    return url.includes('authadvice') ? fakeAdviceBody() : { refresh_token: FAKE_REFRESH };
  });
  let cancellable = createSignInSession({
    post: async (url, body, headers, _fetchImpl, signal) => {
      if (post.calls.length === 0) {
        post.calls.push({ url, body, headers });
        return await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        });
      }
      return await post(url, body, headers);
    },
    resolveUrl: async (url) => url,
    retryDelayMs: 0,
  });
  let firstAttempt = cancellable.start();
  cancellable.cancel();
  await assert.rejects(firstAttempt, (error) => error.code === SignInErrorCode.CANCELLED);
  let secondAttempt = await cancellable.start();
  assert.equal(typeof secondAttempt.sessionId, 'string');
});

test('callbackCode extracts blocked navigation URLs from raw Chrome and Firefox Console lines', () => {
  let advice = {
    redirect_uri: FAKE_CLIENT_SCHEME + ':/authCallback',
    url: FAKE_UNWRAPPED_URL,
    mediatorClientId: '936475272427.apps.googleusercontent.com',
    client_id: '498579633514-hhlrn8mcjv1427j0s19dgfoe5cqaba4l.apps.googleusercontent.com',
  };
  let chromeLine =
    'Failed to launch \'' +
    FAKE_CLIENT_SCHEME +
    ':/authCallback?login=code&authorization_code=4/fake-chrome-code\' because the scheme does not have a registered handler.';
  assert.equal(callbackCode(chromeLine, advice), '4/fake-chrome-code');

  let firefoxLine =
    'Prevented navigation to \u201chttps://accounts.google.com/SafariVCRedirect?redirect_uri=' +
    FAKE_CLIENT_SCHEME +
    ':/authCallback?login%3Dcode%26authorization_code%3D4/fake-ff-code\u201d due to an unknown protocol.';
  assert.equal(callbackCode(firefoxLine, advice), '4/fake-ff-code');

  let wrongClientLine =
    'Failed to launch \'com.google.sso.other-client:/authCallback?login=code&authorization_code=SECRET_CODE\' because blocked.';
  assert.throws(
    () => callbackCode(wrongClientLine, advice),
    (error) => {
      assert.doesNotMatch(error.message, /SECRET_CODE|other-client/);
      return true;
    },
  );
  assert.throws(
    () => callbackCode('Uncaught error containing SECRET_NOISE without callback URL', advice),
    (error) => {
      assert.doesNotMatch(error.message, /SECRET_NOISE/);
      return true;
    },
  );
});
