// Test account lifecycle through public APIs with isolated HTTP responses and mocked timers.
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { importSource } from './helpers/import-source.js';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { URL } from 'node:url';
import test from 'node:test';
import { ACCOUNT_TYPE, DATA_SOURCE, PROTOBUF_RESOURCES } from '../src/consts.js';
import { stageAccount } from '../homebridge-ui/public/accounts.js';

let networkModule =
  'data:text/javascript,' +
  encodeURIComponent(
    'export const network = { request() { throw new Error("Unexpected HTTP request"); } }; ' +
      'export function fetchWrapper(...args) { return network.request(...args); }',
  );
let { network } = await import(networkModule);
// Capture the transport contract without opening a network session.
let grpcModule =
  'data:text/javascript,' +
  encodeURIComponent(
    'export const grpcRuntime = { observations: [], transports: [] };' +
      'export default class Transport { static STATUS = { UNAUTHENTICATED: 16 };' +
      'constructor(options) { this.options = options; grpcRuntime.transports.push(this); }' +
      'observe(...args) { grpcRuntime.observations.push(args); return new Promise(() => {}); }' +
      'release() { this.released = true; } }',
  );
let { grpcRuntime } = await import(grpcModule);
// Forward named timer imports to the per-test Node timer mocks.
let timerModule =
  'data:text/javascript,' +
  encodeURIComponent(
    'import timers from "node:timers"; ' +
      'export function setTimeout(...args) { return timers.setTimeout(...args); } ' +
      'export function clearTimeout(...args) { return timers.clearTimeout(...args); }',
  );
let location = new URL('../src/accounts/accounts.js', import.meta.url);
let sessionLocation = new URL('../src/accounts/accountsession.js', import.meta.url);
let sessionSource = (await readFile(sessionLocation, 'utf8'))
  .replace('from \'../fetchWrapper.js\'', 'from ' + JSON.stringify(networkModule))
  .replace('from \'node:timers\'', 'from ' + JSON.stringify(timerModule));
let { default: AccountSession } = await importSource(sessionLocation, sessionSource);
// Authentication and protocol classes share the same isolated HTTP/timer boundary.

let apiLocation = new URL('../src/api/protobuf.js', import.meta.url);
let apiSource = (await readFile(apiLocation, 'utf8'))
  .replace('from \'../fetchWrapper.js\'', 'from ' + JSON.stringify(networkModule))
  .replace('from \'node:timers\'', 'from ' + JSON.stringify(timerModule))
  .replace('from \'./grpctransport.js\'', 'from ' + JSON.stringify(grpcModule));
await importSource(apiLocation, apiSource);

let { default: Accounts } = await importSource(location);
let account = { name: 'Test', type: 'nest', access_token: 'access-token' };
let session = { access_token: 'session-token', userid: 'user' };
let response = (value) => ({ json: async () => value });

let owners = new WeakMap();
function transportFor(connection) {
  return grpcRuntime.transports.findLast((transport) => transport.options.uuid === owners.get(connection) && transport.released !== true);
}

function setup(t, accounts = [account], options = {}, runtimeOptions = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let manager = Accounts.fromConfig({ accounts, options: runtimeOptions }, options);
  t.after(() => manager.shutdown());
  let [uuid, connection] = manager.entries().next().value ?? [];
  if (connection !== undefined) {
    owners.set(connection, uuid);
  }
  return { manager, uuid, connection };
}

test('Account startup leaves HomeGraph discovery on demand', async (context) => {
  let { manager, uuid, connection } = setup(context, [
    { name: 'Google', type: ACCOUNT_TYPE.GOOGLE, issueToken: 'https://accounts.google.com/token', cookie: 'fixture-cookie' },
  ]);
  let protobuf = context.mock.method(connection.googleProtobufAPI, 'connect', async () => undefined);
  let discovery = context.mock.method(connection.homegraphAPI, 'get');
  assert.equal(manager.start(uuid), true);
  await setImmediate();
  assert.equal(protobuf.mock.callCount(), 1);
  assert.equal(discovery.mock.callCount(), 0);
});

// Startup is the registry's only connection entry point. Tests explicitly await
// the shared session, requesting a refresh when exercising a second login.
async function startAndAuthenticate(manager, uuid) {
  manager.start(uuid);
  return await manager.get(uuid)?.session.connect(true);
}

test('Accounts builds isolated runtime entries and skips excluded/invalid accounts', (t) => {
  let { manager } = setup(t, [
    account,
    { ...account, name: 'Field', fieldTest: true },
    { ...account, name: 'Excluded', exclude: true },
    { ...account, name: ' ' },
    { ...account, access_token: '' },
  ]);
  assert.equal(manager.size, 2);
  let entries = [...manager.entries()];
  assert.notEqual(entries[0][0], entries[1][0]);
  assert.equal(entries[0][1].cameraAPIHost, 'camera.home.nest.com');
  assert.equal(entries[1][1].cameraAPIHost, 'camera.home.ft.nest.com');
  assert.equal(Object.hasOwn(entries[0][1], 'snapshotWaiters'), false);
  assert.equal(Object.hasOwn(entries[1][1], 'grpcTransport'), false);
  assert.equal(manager.start('missing'), false);
});

test('Accounts authenticates Nest and refreshes the same entry while releasing old runtime state', async (t) => {
  let notices = [];
  let { manager, uuid, connection } = setup(t, [account], {
    onAuthorised: (...args) => notices.push(args),
  });
  let requests = t.mock.method(network, 'request', async (method, url) =>
    response(url.endsWith('/session') === true ? session : { items: [{ session_token: 'camera-cookie' }] }),
  );
  await startAndAuthenticate(manager, uuid);
  assert.equal(connection.authorised, true);
  assert.equal(connection.token, 'session-token');
  assert.equal(connection.cameraAuth.token, 'camera-cookie');
  assert.equal(connection.refreshDelay, 86400000);
  assert.equal(requests.mock.calls[1].arguments[2].headers.Authorization, 'Basic access-token');
  let released = 0;
  if (transportFor(connection) === undefined) {
    await connection.googleProtobufAPI.connect();
  }
  t.mock.method(transportFor(connection), 'release', function () {
    this.released = true;
    released++;
  });
  await startAndAuthenticate(manager, uuid);
  assert.equal(manager.get(uuid), connection);
  assert.equal(released, 1);
  assert.equal(notices[1][2].wasAuthorised, true);
});

test('Accounts Google auth exchanges OAuth and JWT then applies expiry safety margin', async (t) => {
  let { manager, uuid, connection } = setup(t, [
    {
      name: 'Google',
      type: 'google',
      issueToken: 'https://accounts.google.com/token',
      cookie: 'cookie',
    },
  ]);
  let results = [{ access_token: 'oauth-token', token_type: 'Bearer', expires_in: 3600 }, { jwt: 'jwt-token' }, session];
  let requests = t.mock.method(network, 'request', async () => response(results.shift()));
  await startAndAuthenticate(manager, uuid);
  assert.equal(connection.authorised, true);
  assert.equal(connection.cameraAuth.oauth2, 'oauth-token');
  assert.equal(connection.refreshDelay, 3300000);
  assert.equal(requests.mock.calls[1].arguments[2].headers.Authorization, 'Bearer oauth-token');
  assert.equal(requests.mock.calls[2].arguments[2].headers.Authorization, 'Basic jwt-token');
});

test('Accounts scheduler retries transient failures at 15, 30, then 60 seconds', async (t) => {
  let { manager, uuid, connection } = setup(t);
  let requests = t.mock.method(network, 'request', async () => {
    throw new Error('offline');
  });
  manager.start(uuid);
  await setImmediate();
  assert.equal(requests.mock.callCount(), 1);
  for (let delay of [15000, 30000, 60000, 60000]) {
    let count = requests.mock.callCount();
    t.mock.timers.tick(delay - 1);
    await setImmediate();
    assert.equal(requests.mock.callCount(), count);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(requests.mock.callCount(), count + 1);
  }
  assert.equal(connection.retryDelay, 60000);
});

test('Accounts does not retry terminal authentication failures', async (t) => {
  let { manager, uuid, connection } = setup(t);
  let requests = t.mock.method(network, 'request', async () => {
    throw Object.assign(new Error('forbidden'), { code: 403 });
  });
  manager.start(uuid);
  await setImmediate();
  assert.equal(connection.allowRetry, false);
  assert.equal(manager.start(uuid), true);
  t.mock.timers.tick(120000);
  await setImmediate();
  assert.equal(requests.mock.callCount(), 1);
});

test('Accounts schedules refresh after successful auth and tolerates callback failure', async (t) => {
  let { manager, uuid, connection } = setup(t, [account], {
    onAuthorised: () => {
      throw new Error('consumer failed');
    },
  });
  let requests = t.mock.method(network, 'request', async (method, url) =>
    response(url.endsWith('/session') === true ? session : { items: [{ session_token: 'camera-cookie' }] }),
  );
  manager.start(uuid);
  await setImmediate();
  assert.equal(connection.authorised, true);
  assert.equal(
    requests.mock.calls.filter(
      (call) => call.arguments[1].includes('/app_launch') === false && call.arguments[1].includes('/v5/subscribe') === false,
    ).length,
    2,
  );
  t.mock.timers.tick(connection.refreshDelay - 1);
  await setImmediate();
  assert.equal(
    requests.mock.calls.filter(
      (call) => call.arguments[1].includes('/app_launch') === false && call.arguments[1].includes('/v5/subscribe') === false,
    ).length,
    2,
  );
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(
    requests.mock.calls.filter(
      (call) => call.arguments[1].includes('/app_launch') === false && call.arguments[1].includes('/v5/subscribe') === false,
    ).length,
    4,
  );
});

test('Accounts prevents duplicate auth attempts and cannot resurrect after shutdown', async (t) => {
  let { manager, uuid } = setup(t);
  let pending = Promise.withResolvers();
  let requests = t.mock.method(network, 'request', () => pending.promise);
  manager.start(uuid);
  manager.start(uuid);
  assert.equal(requests.mock.callCount(), 1);
  manager.shutdown();
  pending.reject(new Error('request ended after shutdown'));
  await setImmediate();
  t.mock.timers.tick(120000);
  await setImmediate();
  assert.equal(manager.size, 0);
  assert.equal(requests.mock.callCount(), 1);
});

test('Accounts invalidation releases its API transport and shutdown cancels scheduled retries', async (t) => {
  let { manager, connection } = setup(t);
  let requests = t.mock.method(network, 'request', async () => {
    throw new Error('unexpected request');
  });
  let released = 0;
  connection.authorised = true;
  if (transportFor(connection) === undefined) {
    await connection.googleProtobufAPI.connect();
  }
  t.mock.method(transportFor(connection), 'release', function () {
    this.released = true;
    released++;
  });
  assert.equal(connection.session.markUnauthorised(), true);
  assert.equal(connection.authorised, false);
  assert.equal(released, 1);
  manager.shutdown();
  manager.shutdown();
  t.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(connection.timer, undefined);
  assert.equal(transportFor(connection), undefined);
  assert.equal(manager.size, 0);
  assert.equal(requests.mock.callCount(), 0);
});

for (let [label, replies, retry] of [
  ['logged out', [{ error: 'USER_LOGGED_OUT', detail: 'Session expired' }], false],
  ['temporary OAuth error', [{ error: 'TEMPORARY', detail: 'Try again' }], true],
  ['missing JWT', [{ access_token: 'oauth', token_type: 'Bearer', expires_in: 3600 }, {}], true],
  ['missing session token', [{ access_token: 'oauth', token_type: 'Bearer', expires_in: 3600 }, { jwt: 'jwt' }, {}], true],
]) {
  test('Google account rejects ' + label + ' with the expected retry policy', async (context) => {
    let { manager, uuid, connection } = setup(context, [
      { name: 'Google', type: 'google', issueToken: 'https://accounts.google.com/token', cookie: 'fixture' },
    ]);
    context.mock.method(network, 'request', async () => response(replies.shift()));
    await startAndAuthenticate(manager, uuid);
    assert.equal(connection.authorised, false);
    assert.equal(connection.allowRetry, retry);
    assert.equal(transportFor(connection), undefined);
  });
}
for (let [expires, delay] of [
  [301, 60000],
  [120, 60000],
  [undefined, 3600000],
]) {
  test('Google account expiry ' + expires + ' uses a bounded refresh delay', async (context) => {
    let { manager, uuid, connection } = setup(context, [
      { name: 'Google', type: 'google', issueToken: 'https://accounts.google.com/token', cookie: 'fixture' },
    ]);
    let replies = [{ access_token: 'oauth', token_type: 'Bearer', expires_in: expires }, { jwt: 'jwt' }, session];
    context.mock.method(network, 'request', async () => response(replies.shift()));
    await startAndAuthenticate(manager, uuid);
    assert.equal(connection.authorised, true);
    assert.equal(connection.refreshDelay, delay);
  });
}
for (let login of [
  { status: 403, status_detail: 'Denied', status_description: 'Forbidden' },
  { status: 500 },
  { items: [{ session_token: ' ' }] },
]) {
  test('Nest login rejects invalid camera session: ' + JSON.stringify(login), async (context) => {
    let { manager, uuid, connection } = setup(context);
    let requests = context.mock.method(network, 'request', async () => response(login));
    await startAndAuthenticate(manager, uuid);
    assert.equal(connection.authorised, false);
    assert.equal(connection.allowRetry, login.status !== 403);
    assert.equal(requests.mock.callCount(), 1);
  });
}
for (let failure of [undefined, {}, { access_token: ' ' }]) {
  test('Nest session response rejects missing runtime credentials: ' + JSON.stringify(failure), async (context) => {
    let { manager, uuid, connection } = setup(context);
    context.mock.method(network, 'request', async (method, url) =>
      response(url.endsWith('/session') === true ? failure : { items: [{ session_token: 'cookie' }] }),
    );
    await startAndAuthenticate(manager, uuid);
    assert.equal(connection.authorised, false);
    assert.equal(connection.allowRetry, true);
  });
}
test('successful authorisation completing after shutdown cannot recreate an account', async (context) => {
  let notices = [];
  let { manager, uuid } = setup(context, [account], { onAuthorised: (...args) => notices.push(args) });
  let pending = Promise.withResolvers();
  context.mock.method(network, 'request', async (method, url) =>
    url.endsWith('/session') === true ? pending.promise : response({ items: [{ session_token: 'cookie' }] }),
  );
  let connecting = startAndAuthenticate(manager, uuid);
  await setImmediate();
  manager.shutdown();
  pending.resolve(response(session));
  await connecting;
  assert.equal(manager.size, 0);
  assert.deepEqual(notices, []);
});
test('unexpected scheduler errors are contained and retried without duplicate connection work', async (context) => {
  let { connection } = setup(context);
  let attempts = context.mock.method(connection.session, 'connect', async () => {
    throw new Error('Fixture unexpected lifecycle failure');
  });
  connection.session.start();
  await setImmediate();
  assert.equal(connection.connecting, false);
  assert.equal(connection.allowRetry, true);
  assert.equal(connection.authorised, false);
  context.mock.timers.tick(15000);
  await setImmediate();
  assert.equal(attempts.mock.callCount(), 2);
});

for (let fieldTest of [false, true]) {
  test('Authorised accounts create and replace transports with current auth; fieldTest=' + fieldTest, async (context) => {
    let { manager, uuid, connection } = setup(context, [{ ...account, fieldTest }]);
    let token = 'first-session';
    context.mock.method(network, 'request', async (method, url) =>
      response(url.endsWith('/session') === true ? { ...session, access_token: token } : { items: [{ session_token: 'camera-cookie' }] }),
    );
    await startAndAuthenticate(manager, uuid);
    let transport = transportFor(connection);
    assert.equal(transport.options.uuid, uuid);
    assert.equal(transport.options.endpointHost, fieldTest === true ? 'https://apigw.ft.nest.com' : 'https://apigw.production.nest.com');
    assert.equal(transport.options.getAuthHeader(), 'Basic first-session');
    assert.equal(connection.cameraAuth.value, fieldTest === true ? 'website_ft=' : 'website_2=');
    assert.equal(connection.cameraAuth.fieldTest, fieldTest);
    assert.equal(transport.options.protoPath.replaceAll('\\', '/').endsWith('protobuf/root.proto'), true);
    for (let invalid of [undefined, null, '', ' ']) {
      connection.token = invalid;
      assert.equal(transport.options.getAuthHeader(), '');
    }
    connection.token = 'new-live-token';
    assert.equal(transport.options.getAuthHeader(), 'Basic new-live-token');
    token = 'refreshed-session';
    await startAndAuthenticate(manager, uuid);
    assert.equal(transport.released, true);
    assert.notEqual(transportFor(connection), transport);
    let replacement = transportFor(connection);
    assert.equal(replacement.options.getAuthHeader(), 'Basic refreshed-session');
    manager.shutdown();
    assert.equal(replacement.released, true);
    assert.equal(replacement.options.getAuthHeader(), '');
  });
}

test('Accounts validates partial account records and logs only explicitly excluded accounts', (context) => {
  let warnings = [];
  let { manager } = setup(
    context,
    [
      null,
      {},
      { ...account, exclude: true },
      { ...account, type: 'unknown' },
      { name: 'Google', type: 'google', issueToken: '', cookie: 'cookie' },
      { name: 'Google', type: 'google', issueToken: 'issue', cookie: '' },
      { name: ' Google ', type: 'google', issueToken: ' https://accounts.google.com/token ', cookie: ' cookie ' },
    ],
    { log: { warn: (...args) => warnings.push(args) } },
  );
  assert.equal(manager.size, 1);
  let connection = [...manager.entries()][0][1];
  assert.equal(connection.name, 'Google');
  assert.equal(connection.issueToken, 'https://accounts.google.com/token');
  assert.equal(connection.cookie, 'cookie');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][1], account.name);
});

for (let options of [undefined, null, 'invalid']) {
  test('Accounts tolerates absent constructor options: ' + options, async () => {
    let manager = new Accounts(options);
    assert.equal(manager.size, 0);
    manager.shutdown();
  });
}

for (let [failure, retry] of [
  [{ status: 401 }, false],
  [{ code: null, status: 403 }, false],
  [{ code: 'ERR_INVALID_URL' }, false],
  [{ status: 503 }, true],
  ['Fixture network failure', true],
]) {
  test('connection failure classification and diagnostic detail: ' + JSON.stringify(failure), async (context) => {
    let logs = [];
    let log = Object.fromEntries(['info', 'debug', 'error', 'success'].map((level) => [level, (...args) => logs.push([level, ...args])]));
    let { manager, uuid, connection } = setup(context, [account], { log });
    let requests = context.mock.method(network, 'request', async () => {
      throw failure;
    });
    manager.start(uuid);
    await setImmediate();
    assert.equal(connection.authorised, false);
    assert.equal(connection.allowRetry, retry);
    let diagnostic = logs.find((entry) => entry[0] === 'debug');
    assert.equal(diagnostic[2], 'Nest');
    assert.equal(diagnostic[4], retry === true ? 'will retry' : 'will not retry');
    assert.equal(diagnostic[5], failure?.code ?? failure?.status ?? 'unavailable');
    assert.equal(logs.at(-1)[0], 'error');
    context.mock.timers.tick(15000);
    await setImmediate();
    assert.equal(requests.mock.callCount(), retry === true ? 2 : 1);
    if (retry === true) {
      assert.equal(
        logs.some((entry) => entry[0] === 'debug' && String(entry[1]).startsWith('Performing authorisation')),
        true,
      );
    }
  });
}

for (let failure of [new Error('Fixture callback failure'), 'Fixture non-error callback failure']) {
  test('authorisation callback failure is logged without discarding the valid session: ' + failure, async (context) => {
    let logs = [];
    let { manager, uuid, connection } = setup(context, [account], {
      log: { debug: (...args) => logs.push(args) },
      onAuthorised: () => {
        throw failure;
      },
    });
    context.mock.method(network, 'request', async (method, url) =>
      response(url.endsWith('/session') === true ? session : { items: [{ session_token: 'camera-cookie' }] }),
    );
    await startAndAuthenticate(manager, uuid);
    assert.equal(connection.authorised, true);
    assert.equal(connection.token, session.access_token);
    let failureLog = logs.find((entry) => entry[0].startsWith('Authorised account callback failed'));
    assert.equal(failureLog[2], failure.message ?? String(failure));
    await startAndAuthenticate(manager, uuid);
    assert.equal(
      logs.some((entry) => entry[0].startsWith('Performing periodic token refresh')),
      true,
    );
  });
}

test('Google refresh retains field-test endpoints and reports retry success at debug level', async (context) => {
  let logs = [];
  let { manager, uuid, connection } = setup(
    context,
    [{ name: 'Google', type: 'google', issueToken: 'https://accounts.google.com/token', cookie: 'fixture', fieldTest: true }],
    { log: { debug: (...args) => logs.push(args), info: (...args) => logs.push(args) } },
  );
  let requests = context.mock.method(network, 'request', async (method, url) =>
    response(
      url.includes('issue_jwt') === true
        ? { jwt: 'fixture-jwt' }
        : url.endsWith('/session') === true
          ? session
          : { access_token: 'fixture-oauth', token_type: 'Bearer', expires_in: 3600 },
    ),
  );
  await startAndAuthenticate(manager, uuid);
  await startAndAuthenticate(manager, uuid);
  assert.equal(connection.cameraAuth.fieldTest, true);
  assert.equal(requests.mock.calls[2].arguments[1], 'https://home.ft.nest.com/session');
  assert.equal(requests.mock.calls[1].arguments[2].headers.Origin, 'https://home.ft.nest.com');
  assert.equal(logs[0][2], 'using field test endpoints');
  assert.equal(
    logs.some((entry) => entry[0].startsWith('Successfully performed token refresh using Google')),
    true,
  );
});

test('Account retry after transient failure logs recovery at success level before returning to debug refreshes', async (context) => {
  let logs = [];
  let fail = false;
  let log = Object.fromEntries(['info', 'debug', 'error', 'success'].map((level) => [level, (...args) => logs.push([level, ...args])]));
  let { manager, uuid, connection } = setup(context, [account], { log });
  context.mock.method(network, 'request', async (method, url) => {
    if (fail === true) {
      throw { status: 503 };
    }
    return response(url.endsWith('/session') === true ? session : { items: [{ session_token: 'camera-cookie' }] });
  });

  await startAndAuthenticate(manager, uuid);
  assert.equal(connection.authorised, true);
  assert.equal(
    logs.some((entry) => entry[0] === 'success' && String(entry[1]).startsWith('Successfully authorised using Nest')),
    true,
  );

  fail = true;
  logs.length = 0;
  await connection.session.connect(true);
  assert.equal(connection.authorised, false);
  assert.equal(connection.allowRetry, true);
  assert.equal(
    logs.some((entry) => entry[0] === 'error' && String(entry[1]).startsWith('Token refresh failed using Nest')),
    true,
  );

  fail = false;
  logs.length = 0;
  context.mock.timers.tick(15000);
  await setImmediate();
  assert.equal(connection.authorised, true);
  assert.equal(
    logs.some((entry) => entry[0] === 'success' && String(entry[1]).startsWith('Successfully authorised using Nest')),
    true,
  );
  assert.equal(
    logs.some((entry) => String(entry[1]).startsWith('Successfully performed token refresh')),
    false,
  );

  logs.length = 0;
  await connection.session.connect(true);
  assert.equal(
    logs.some((entry) => entry[0] === 'debug' && String(entry[1]).startsWith('Successfully performed token refresh using Nest')),
    true,
  );
  assert.equal(
    logs.some((entry) => entry[0] === 'success'),
    false,
  );
});

for (let failure of [new Error('Fixture scheduler failure'), 'Fixture non-error scheduler failure']) {
  test('scheduler logs unexpected failures and falls back from invalid retry delays: ' + failure, async (context) => {
    let logs = [];
    let { connection } = setup(context, [account], { log: { debug: (...args) => logs.push(args) } });
    connection.retryDelay = NaN;
    let attempts = context.mock.method(connection.session, 'connect', async () => {
      throw failure;
    });
    connection.session.start();
    await setImmediate();
    assert.equal(logs[0][2], failure.message ?? String(failure));
    assert.equal(connection.retryDelay, 30000);
    context.mock.timers.tick(14999);
    await setImmediate();
    assert.equal(attempts.mock.callCount(), 1);
    context.mock.timers.tick(1);
    await setImmediate();
    assert.equal(attempts.mock.callCount(), 2);
  });
}

test('invalidation logs its reason, replaces the refresh timer and releases pending ingestion work on shutdown', async (context) => {
  let logs = [];
  let { manager, uuid, connection } = setup(context, [account], { log: { debug: (...args) => logs.push(args) } });
  let requests = context.mock.method(network, 'request', async (method, url) =>
    response(url.endsWith('/session') === true ? session : { items: [{ session_token: 'cookie' }] }),
  );
  manager.start(uuid);
  await setImmediate();
  let oldTimer = connection.timer;
  let scheduled = 0;
  let stopped = [];
  let timer = setTimeout(() => scheduled++, 20000);
  connection.session.on('disconnect', (refreshing) => {
    if (refreshing !== true) {
      stopped.push('googleProtobufAPI');
      clearTimeout(timer);
    }
  });
  assert.equal(connection.session.markUnauthorised('fixture-expired'), true);
  assert.notEqual(connection.timer, oldTimer);
  assert.deepEqual(stopped, ['googleProtobufAPI']);
  assert.equal(logs.at(-1)[2], 'fixture-expired');
  context.mock.timers.tick(14999);
  await setImmediate();
  assert.equal(requests.mock.callCount(), 2);
  context.mock.timers.tick(1);
  await setImmediate();
  assert.equal(requests.mock.callCount(), 4);
  assert.equal(connection.authorised, true);
  assert.equal(connection.retryDelay, 15000);
  manager.shutdown();
  context.mock.timers.tick(100000000);
  await setImmediate();
  assert.equal(scheduled, 0);
  assert.equal(requests.mock.callCount(), 4);
});

test('Accounts.fromConfig accepts an empty configuration without scheduling network work', async () => {
  let manager = Accounts.fromConfig();
  assert.equal(manager.size, 0);
  assert.equal(manager.start('missing'), false);
  manager.shutdown();
});

for (let reply of [{ error: 'TEMPORARY' }, { error: '' }]) {
  test('Google OAuth rejection without detail remains retryable: ' + JSON.stringify(reply), async (context) => {
    let logs = [];
    let { manager, uuid, connection } = setup(
      context,
      [{ name: 'Google', type: 'google', issueToken: 'https://accounts.google.com/token', cookie: 'fixture' }],
      { log: { debug: (...args) => logs.push(args) } },
    );
    let requests = context.mock.method(network, 'request', async () => response(reply));
    await startAndAuthenticate(manager, uuid);
    assert.equal(connection.authorised, false);
    assert.equal(connection.allowRetry, true);
    assert.equal(requests.mock.callCount(), 1);
    let diagnostic = logs.find((entry) => entry[0].startsWith('Failed to connect using'));
    assert.equal(diagnostic[4], 'unavailable');
  });
}

for (let [label, replies] of [
  ['JWT', [{ access_token: 'fixture-oauth', token_type: 'Bearer', expires_in: 3600 }, {}]],
  ['session', [{ access_token: 'fixture-oauth', token_type: 'Bearer', expires_in: 3600 }, { jwt: 'fixture-jwt' }, {}]],
]) {
  test('Google missing ' + label + ' diagnostic retains failure and retry state', async (context) => {
    let logs = [];
    let { manager, uuid, connection } = setup(
      context,
      [{ name: 'Google', type: 'google', issueToken: 'https://accounts.google.com/token', cookie: 'fixture' }],
      { log: { debug: (...args) => logs.push(args) } },
    );
    context.mock.method(network, 'request', async () => response(replies.shift()));
    await startAndAuthenticate(manager, uuid);
    assert.equal(connection.authorised, false);
    assert.equal(connection.allowRetry, true);
    let diagnostic = logs.find((entry) => entry[0].startsWith('Failed to connect using'));
    assert.equal(diagnostic[0].includes('response object'), false);
    assert.equal(diagnostic[4], 'unavailable');
  });
}

test('successful refresh retires only Google ingestion; failed refresh retires both APIs before transport cleanup', async (context) => {
  let events = [];
  let fail = false;
  let { manager, uuid, connection } = setup(context, [account], {
    onAuthorised: async () => events.push('authorised'),
  });
  context.mock.method(network, 'request', async (method, url) => {
    if (fail === true) {
      throw Object.assign(new Error('refresh unavailable'), { status: 503 });
    }
    return response(url.endsWith('/session') === true ? session : { items: [{ session_token: 'cookie' }] });
  });
  await startAndAuthenticate(manager, uuid);
  connection.session.on('disconnect', (refreshing) => {
    events.push(refreshing === true ? 'refresh' : 'invalidate');
  });
  context.mock.method(transportFor(connection), 'release', function () {
    this.released = true;
    events.push('transport-release');
  });
  events.length = 0;
  await startAndAuthenticate(manager, uuid);
  assert.deepEqual(events, ['transport-release', 'refresh', 'authorised']);
  assert.equal(connection.authorised, true);

  context.mock.method(transportFor(connection), 'release', function () {
    this.released = true;
    events.push('transport-release');
  });
  events.length = 0;
  fail = true;
  await startAndAuthenticate(manager, uuid);
  assert.deepEqual(events, ['transport-release', 'invalidate']);
  assert.equal(connection.authorised, false);
});

test('API startup failures remain visible without invalidating account auth: google', async (context) => {
  let logs = [];
  let { manager, uuid, connection } = setup(context, [account], {
    log: { debug: (...args) => logs.push(args) },
    onData: async () => true,
    onAuthorised: async () => {
      context.mock.method((await import(grpcModule)).default.prototype, 'observe', () => {
        throw new Error('fixture Observe startup failure');
      });
    },
  });
  context.mock.method(network, 'request', (method, url) => {
    return Promise.resolve(response(url.endsWith('/session') === true ? session : { items: [{ session_token: 'cookie' }] }));
  });
  await startAndAuthenticate(manager, uuid);
  await setImmediate();
  assert.equal(connection.authorised, true);
  assert.equal(
    logs.some((entry) => entry[0].startsWith('Unable to connect ')),
    true,
  );
});

test('googleProtobufAPI disconnect during account login prevents late API startup', async (context) => {
  let { connection } = setup(context);
  let login = Promise.withResolvers();
  context.mock.method(network, 'request', async (method, url) => {
    await login.promise;
    return response(url.endsWith('/session') === true ? session : { items: [{ session_token: 'cookie' }] });
  });
  let connecting = connection['googleProtobufAPI'].connect();
  connection['googleProtobufAPI'].disconnect();
  login.resolve();
  await connecting;
  await setImmediate();
  assert.equal(connection.authorised, true);

  assert.equal(transportFor(connection), undefined);
});

test('googleProtobufAPI remains disconnected through shared refresh until explicitly reconnected', async (context) => {
  let { manager, uuid, connection } = setup(context, [account], { onData: async () => true });
  let subscriptions = 0;
  let beforeObserve = grpcRuntime.observations.length;
  context.mock.method(network, 'request', async (method, url) => {
    if (url.includes('/app_launch') === true || url.includes('/v5/subscribe') === true) {
      subscriptions++;
      return new Promise(() => {});
    }
    return response(url.endsWith('/session') === true ? session : { items: [{ session_token: 'cookie' }] });
  });
  await startAndAuthenticate(manager, uuid);
  await setImmediate();
  assert.equal(subscriptions, 0);
  assert.equal(grpcRuntime.observations.length - beforeObserve, 1);
  connection['googleProtobufAPI'].disconnect();
  await connection.session.connect(true);
  await setImmediate();
  assert.equal(subscriptions, 0, 'Observe refresh must not start REST device polling');
  assert.equal(grpcRuntime.observations.length - beforeObserve, 1);
  assert.equal(transportFor(connection) === undefined, 'googleProtobufAPI' === 'googleProtobufAPI');
  await connection['googleProtobufAPI'].connect();
  await setImmediate();
  assert.equal(subscriptions, 0);
  assert.equal(grpcRuntime.observations.length - beforeObserve, 2);
});
test('googleProtobufAPI reconnect during pending login retires the earlier connection request', async (context) => {
  let { connection } = setup(context, [account], { onData: async () => true });
  let login = Promise.withResolvers();
  let subscriptions = 0;
  let beforeObserve = grpcRuntime.observations.length;
  context.mock.method(network, 'request', async (method, url) => {
    if (url.includes('/app_launch') === true || url.includes('/v5/subscribe') === true) {
      subscriptions++;
      return new Promise(() => {});
    }
    await login.promise;
    return response(url.endsWith('/session') === true ? session : { items: [{ session_token: 'cookie' }] });
  });
  let first = connection['googleProtobufAPI'].connect();
  connection['googleProtobufAPI'].disconnect();
  let second = connection['googleProtobufAPI'].connect();
  login.resolve();
  await Promise.all([first, second]);
  await setImmediate();
  assert.equal(subscriptions, 0);
  assert.equal(grpcRuntime.observations.length - beforeObserve, 1);
  connection['googleProtobufAPI'].disconnect();
  await connection.session.connect(true);
  await setImmediate();
  assert.equal(subscriptions, 0);
  assert.equal(grpcRuntime.observations.length - beforeObserve, 1);
});

// Setup tests use fabricated credentials and the same HTTP boundary as runtime authentication.
let googleTestAccount = { type: 'google', issueToken: 'https://accounts.google.com/token', cookie: 'SIDCC=fake-cookie' };
let googleTestReplies = [{ access_token: 'fake-oauth', token_type: 'Bearer', expires_in: 3600 }, { jwt: 'fake-jwt' }, session];
let nestTestReplies = [{ items: [{ session_token: 'fake-camera-cookie' }] }, session];

for (let [label, credentials] of [
  ['Google cookie destination', { ...googleTestAccount, issueToken: 'https://untrusted.invalid/token' }],
  ['Google cookie newline', { ...googleTestAccount, cookie: 'fixture\r\nprivate' }],
  ['Nest token newline', { type: ACCOUNT_TYPE.NEST, access_token: 'fixture\r\nprivate' }],
  ['Google Home token whitespace', { type: ACCOUNT_TYPE.GOOGLE_HOME, refreshToken: 'fixture private' }],
  ['Google Home token size', { type: ACCOUNT_TYPE.GOOGLE_HOME, refreshToken: 'x'.repeat(8193) }],
  [
    'Google Home malformed device ID',
    { type: ACCOUNT_TYPE.GOOGLE_HOME, refreshToken: 'fixture', deviceId: '------------------------------------' },
  ],
  ['Google Home null device ID', { type: ACCOUNT_TYPE.GOOGLE_HOME, refreshToken: 'fixture', deviceId: null }],
]) {
  test('setup, connection check and runtime share invalid credential rules: ' + label, async (context) => {
    let requests = context.mock.method(network, 'request', () => assert.fail('Invalid credentials reached HTTP'));
    assert.throws(() => stageAccount([], { name: 'Fixture', type: credentials.type, credentials }));
    assert.equal(await AccountSession.testConnection(credentials), 'failed');
    let runtime = new AccountSession({ ...credentials, name: 'Fixture' });
    try {
      assert.equal(await runtime.connect(), false);
      assert.equal(runtime.account.allowRetry, false);
      assert.equal(requests.mock.callCount(), 0);
    } finally {
      runtime.disconnect();
    }
  });
}

for (let url of [
  'invalid',
  'http://accounts.google.com/token',
  'https://untrusted.example/token',
  'https://accounts.google.com.untrusted.example/token',
  'https://user:password@accounts.google.com/token',
  'https://accounts.google.com:8443/token',
]) {
  test('runtime Google login rejects unsafe cookie destination: ' + url, async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let connection = { session: new AccountSession({ ...googleTestAccount, name: 'Fixture', issueToken: url }) };
    context.after(() => connection.session.disconnect());
    let requests = context.mock.method(network, 'request', () => assert.fail('Unsafe cookie request'));
    assert.equal(await connection.session.connect(), false);
    assert.equal(connection.session.account.allowRetry, false);
    assert.equal(requests.mock.callCount(), 0);
    context.mock.timers.tick(60000);
    await setImmediate();
    assert.equal(requests.mock.callCount(), 0);
  });
}

for (let [credentials, replies] of [
  [googleTestAccount, googleTestReplies],
  [account, nestTestReplies],
]) {
  test('runtime ' + credentials.type + ' authentication rejects redirects at every HTTP step', async (context) => {
    let { connection } = setup(context, [{ ...credentials, name: 'Fixture' }]);
    let index = 0;
    let requests = context.mock.method(network, 'request', async (method, url, options) => {
      assert.equal(options.redirect, 'error');
      return response(replies[index++]);
    });
    assert.equal(await connection.session.connect(), true);
    assert.equal(requests.mock.callCount(), replies.length);
  });
}

for (let failure of ['transport', 'backend', 'backend-code', 'nest-backend']) {
  test('runtime authentication logs withhold sensitive ' + failure + ' diagnostics', async (context) => {
    let logs = [];
    let secret = 'fixture-private-error-value';
    let credentials =
      failure === 'nest-backend'
        ? account
        : {
            ...googleTestAccount,
            issueToken: googleTestAccount.issueToken + '?opaque=' + secret,
          };
    let { connection } = setup(context, [{ ...credentials, name: 'Fixture' }], {
      log: { debug: (...args) => logs.push(args), error: (...args) => logs.push(args) },
    });
    context.mock.method(network, 'request', async () => {
      if (failure === 'transport') {
        throw Object.assign(new Error('GET ' + credentials.issueToken + ' ' + secret), { status: 503 });
      }
      return response(
        failure === 'nest-backend'
          ? { status: 403, status_description: secret }
          : { error: failure === 'backend-code' ? secret : 'USER_LOGGED_OUT', detail: secret },
      );
    });
    assert.equal(await connection.session.connect(), false);
    assert.equal(JSON.stringify(logs).includes(secret), false);
    let diagnostic = logs.find((entry) => entry[0].startsWith('Failed to connect using'));
    assert.equal(
      diagnostic[4],
      failure === 'transport' ? 503 : failure === 'nest-backend' ? 403 : failure === 'backend' ? 'USER_LOGGED_OUT' : 'unavailable',
    );
    assert.equal(connection.allowRetry, ['transport', 'backend-code'].includes(failure));
  });
}

for (let [credentials, replies] of [
  [googleTestAccount, googleTestReplies],
  [account, nestTestReplies],
]) {
  test('connection test authenticates ' + credentials.type + ' without discovery, retries or changing runtime state', async (context) => {
    let { connection } = setup(context);
    let before = { ...connection };
    let config = { ...credentials };
    let transports = grpcRuntime.transports.length;
    let disconnect = context.mock.method(AccountSession.prototype, 'disconnect');
    let replyIndex = 0;
    let requests = context.mock.method(network, 'request', async () => response(replies[replyIndex++]));
    assert.equal(await AccountSession.testConnection(config), 'success');
    assert.deepEqual(config, credentials);
    assert.deepEqual(connection, before);
    assert.equal(grpcRuntime.transports.length, transports);
    assert.equal(disconnect.mock.callCount(), 1);
    let retired = disconnect.mock.calls[0].this;
    assert.equal(retired.account.authorised, false);
    assert.equal(retired.account.token, undefined);
    assert.equal(retired.account.cameraAuth, undefined);
    context.mock.timers.tick(86400000);
    await setImmediate();
    assert.equal(requests.mock.callCount(), replies.length);
    assert.equal(retired.account.timer, undefined);
  });
}

for (let credentials of [
  undefined,
  {},
  { type: 'other' },
  { type: 'nest', access_token: ' ' },
  { ...googleTestAccount, cookie: '' },
  { ...googleTestAccount, issueToken: 'invalid' },
  { ...googleTestAccount, issueToken: 'http://accounts.google.com/token' },
  { ...googleTestAccount, issueToken: 'https://untrusted.example/token' },
  { ...googleTestAccount, issueToken: 'https://user:password@accounts.google.com/token' },
]) {
  test('connection test rejects incomplete or unsafe credentials: ' + JSON.stringify(credentials), async (context) => {
    let requests = context.mock.method(network, 'request');
    assert.equal(await AccountSession.testConnection(credentials), 'failed');
    assert.equal(requests.mock.callCount(), 0);
  });
}

for (let credentials of [account, googleTestAccount]) {
  test('connection test keeps ' + credentials.type + ' authentication failures quiet and does not retry', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let requests = context.mock.method(network, 'request', async () => {
      throw Object.assign(new Error('fake-secret-in-backend-error'), { code: 403 });
    });
    assert.equal(await AccountSession.testConnection(credentials), 'failed');
    context.mock.timers.tick(60000);
    await setImmediate();
    assert.equal(requests.mock.callCount(), 1);
  });
}

for (let [credentials, replies] of [
  [googleTestAccount, googleTestReplies],
  [account, nestTestReplies],
]) {
  for (let stalled = 0; stalled < replies.length; stalled++) {
    test('connection test cancels ' + credentials.type + ' request ' + stalled + ' at the overall deadline', async (context) => {
      context.mock.timers.enable({ apis: ['setTimeout'] });
      let signals = [];
      let requests = context.mock.method(network, 'request', async (method, url, options) => {
        signals.push(options.signal);
        if (signals.length - 1 === stalled) {
          return await new Promise((resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
          });
        }
        return response(replies[signals.length - 1]);
      });
      let pending = AccountSession.testConnection(credentials);
      await setImmediate();
      context.mock.timers.tick(14999);
      assert.equal(signals.at(-1).aborted, false);
      context.mock.timers.tick(1);
      assert.equal(await pending, 'timeout');
      assert.equal(
        signals.every((signal) => signal === signals[0] && signal.aborted === true),
        true,
      );
      context.mock.timers.tick(60000);
      await setImmediate();
      assert.equal(requests.mock.callCount(), stalled + 1);
    });
  }
}

for (let outcome of ['success', 'failure', 'retired']) {
  test('Accounts owns the protobuf client and orders resource batches: ' + outcome, async (context) => {
    grpcRuntime.observations = [];
    let entered = Promise.withResolvers();
    let release = Promise.withResolvers();
    let batches = [];
    let { manager, uuid, connection } = setup(context, [account], {
      onData: async (owner, batch) => {
        assert.equal(owner, uuid);
        if (batch.source !== DATA_SOURCE.PROTOBUF) {
          return true;
        }
        batches.push(batch);
        if (batches.length === 1) {
          entered.resolve();
          await release.promise;
          if (outcome === 'failure') {
            throw new Error('fixture consumer failure');
          }
        }
      },
    });
    context.mock.method(network, 'request', async (method, url) =>
      response(url.endsWith('/session') === true ? session : { items: [{ session_token: 'cookie' }] }),
    );
    await startAndAuthenticate(manager, uuid);
    assert.equal(Object.hasOwn(connection, 'nestAPI'), false);
    assert.equal(typeof connection.googleProtobufAPI.set, 'function');
    assert.equal(typeof connection.homegraphAPI.get, 'function');
    assert.equal(Object.hasOwn(connection, 'googleAPI'), false);
    assert.equal(grpcRuntime.observations.length, 1);
    let consume = grpcRuntime.observations[0][4];
    let first = consume({ observeResponse: [] });
    // Install a rejection handler before releasing the first failed consumer.
    let firstOutcome = first.then(
      () => undefined,
      (error) => error,
    );
    await entered.promise;
    let second = consume({ observeResponse: [] });
    await setImmediate();
    assert.equal(batches.length, 1);
    if (outcome === 'retired') {
      connection.googleProtobufAPI.disconnect();
    }
    release.resolve();
    let error = await firstOutcome;
    await second;
    assert.equal(error instanceof Error, outcome === 'failure');
    assert.equal(batches.length, outcome === 'retired' ? 1 : 2);
    assert.equal(batches[0].source, DATA_SOURCE.PROTOBUF);
  });
}

for (let [type, expected, credentials] of [
  ['Google', ACCOUNT_TYPE.GOOGLE, { issueToken: 'https://accounts.google.com/token', cookie: 'fixture-cookie' }],
  [' NEST ', ACCOUNT_TYPE.NEST, { access_token: 'fixture-token' }],
]) {
  test('account configuration boundary canonicalises type ' + type, (context) => {
    let input = { name: 'Fixture', type, ...credentials };
    let { manager, connection } = setup(context, [input]);
    assert.equal(manager.size, 1);
    assert.equal(connection.type, expected);
    assert.equal(input.type, type, 'runtime setup does not mutate saved configuration');
  });
}

test('Google Home rejects website credentials without an SSO refresh token', (context) => {
  let { manager } = setup(context, [
    {
      name: 'Future',
      type: ACCOUNT_TYPE.GOOGLE_HOME,
      issueToken: 'https://accounts.google.com/token',
      cookie: 'fixture-cookie',
      access_token: 'fixture-token',
    },
  ]);
  assert.equal(manager.size, 0);
});

const homeAccount = {
  name: 'Home fixture',
  useHomeGraph: true,
  type: ACCOUNT_TYPE.GOOGLE_HOME,
  refreshToken: 'fixture-sso-secret',
  deviceId: '11111111-2222-3333-4444-555555555555',
};

for (let [credentials, replies] of [
  [googleTestAccount, googleTestReplies],
  [account, nestTestReplies],
  [{ ...homeAccount, useHomeGraph: false }, [{ token: 'fixture-oauth', expiresIn: 3600 }, { jwt: 'fixture-jwt' }]],
  [homeAccount, [{ token: 'fixture-oauth', expiresIn: 3600 }]],
]) {
  for (let stalled = 0; stalled < replies.length; stalled++) {
    for (let outcome of ['deadline', 'shutdown']) {
      test('runtime auth ' + outcome + ' cancels ' + credentials.type + ' step ' + stalled + '/' + replies.length, async (context) => {
        let notices = [];
        let { manager, connection } = setup(context, [{ ...credentials, name: 'Fixture' }], {
          onAuthorised: (...args) => notices.push(args),
        });
        let signals = [];
        let retryIndex = 0;
        let requests = context.mock.method(network, 'request', async (method, url, options) => {
          signals.push(options.signal);
          if (options.signal !== signals[0]) {
            return response(replies[retryIndex++]);
          }
          if (signals.length - 1 === stalled) {
            return await new Promise((resolve, reject) => {
              options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
            });
          }
          return response(replies[signals.length - 1]);
        });
        let first = connection.session.connect();
        let concurrent = connection.session.connect();
        await setImmediate();
        assert.equal(requests.mock.callCount(), stalled + 1, 'Concurrent callers share the attempt');
        if (outcome === 'deadline') {
          context.mock.timers.tick(14999);
          assert.equal(signals[0].aborted, false);
          context.mock.timers.tick(1);
        } else {
          manager.shutdown();
        }
        assert.equal(await first, false);
        assert.equal(await concurrent, false);
        assert.equal(
          signals.every((signal) => signal === signals[0] && signal.aborted === true),
          true,
        );
        assert.equal(connection.authorised, false);
        assert.equal(notices.length, 0);
        context.mock.timers.tick(14999);
        await setImmediate();
        assert.equal(requests.mock.callCount(), stalled + 1);
        context.mock.timers.tick(1);
        await setImmediate();
        assert.equal(requests.mock.callCount(), outcome === 'deadline' ? stalled + 1 + replies.length : stalled + 1);
        if (outcome === 'deadline') {
          assert.notEqual(signals.at(-1), signals[0], 'Retry owns a fresh controller');
        }
      });
    }
  }
}

test('runtime authentication deadline spans HTTP steps and a pending response body', async (context) => {
  let { connection } = setup(context);
  let first = Promise.withResolvers();
  let requests = context.mock.method(network, 'request', async (method, url, options) => {
    if (url.endsWith('/session') !== true) {
      return first.promise;
    }
    return {
      json: () =>
        new Promise((resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        }),
    };
  });
  let pending = connection.session.connect();
  context.mock.timers.tick(10000);
  first.resolve(response(nestTestReplies[0]));
  await setImmediate();
  assert.equal(requests.mock.callCount(), 2);
  context.mock.timers.tick(5000);
  assert.equal(await pending, false);
  assert.equal(connection.authorised, false);
  assert.equal(connection.allowRetry, true);
});

test('runtime authentication cannot install a late successful response after its deadline', async (context) => {
  let notices = [];
  let { connection } = setup(context, [account], { onAuthorised: (...args) => notices.push(args) });
  let last = Promise.withResolvers();
  context.mock.method(network, 'request', async (method, url) =>
    url.endsWith('/session') === true ? last.promise : response(nestTestReplies[0]),
  );
  let pending = connection.session.connect();
  await setImmediate();
  context.mock.timers.tick(15000);
  last.resolve(response(session));
  assert.equal(await pending, false);
  assert.equal(connection.token, undefined);
  assert.equal(notices.length, 0);
});

test('successful runtime authentication clears its deadline before scheduling renewal', async (context) => {
  let { connection } = setup(context);
  let signals = [];
  let replies = [...nestTestReplies];
  context.mock.method(network, 'request', async (method, url, options) => {
    signals.push(options.signal);
    return response(replies.shift());
  });
  assert.equal(await connection.session.connect(), true);
  context.mock.timers.tick(15000);
  assert.equal(
    signals.every((signal) => signal === signals[0] && signal.aborted === false),
    true,
  );
  assert.equal(connection.authorised, true);
});

test('Google Home accounts start only HomeGraph and renew SSO credentials without Nest login', async (context) => {
  let { manager, uuid, connection } = setup(context, [homeAccount]);
  let graph = context.mock.method(connection.homegraphAPI, 'connect', async () => true);
  let protobuf = context.mock.method(connection.googleProtobufAPI, 'connect', async () => true);
  let requests = context.mock.method(network, 'request', async () =>
    response({ token: requests.mock.callCount() === 0 ? 'fixture-home-oauth' : 'fixture-home-renewed', expiresIn: 3599 }),
  );
  manager.start(uuid);
  assert.equal(graph.mock.callCount(), 1);
  assert.equal(protobuf.mock.callCount(), 0);
  assert.equal(await connection.session.connect(), true);
  assert.equal(connection.oauth2, 'fixture-home-oauth');
  assert.deepEqual(connection.cameraAuth, { oauth2: 'fixture-home-oauth', fieldTest: false });
  assert.equal(connection.refreshDelay, 3299000);
  let [method, url, options, body] = requests.mock.calls[0].arguments;
  assert.equal(method, 'post');
  assert.equal(url, 'https://oauthaccountmanager.googleapis.com/v1/issuetoken');
  assert.equal(options.headers.Authorization, 'Bearer fixture-sso-secret');
  assert.equal(options.redirect, 'error');
  let form = new URLSearchParams(body.toString());
  assert.equal(form.get('device_id'), homeAccount.deviceId);
  assert.equal(form.get('client_id'), options.headers['x-oauth-client-id']);
  assert.equal(form.get('scope').includes('https://www.googleapis.com/auth/homegraph'), true);
  context.mock.timers.tick(connection.refreshDelay);
  await setImmediate();
  assert.equal(requests.mock.callCount(), 2);
  assert.equal(connection.oauth2, 'fixture-home-renewed');
  assert.deepEqual(connection.cameraAuth, { oauth2: 'fixture-home-renewed', fieldTest: false });
  assert.equal(connection.refreshToken, homeAccount.refreshToken);
});

test('Google Home camera credentials remain scoped to their account and environment', async (context) => {
  let { manager } = setup(context, [
    homeAccount,
    { ...homeAccount, name: 'Field', fieldTest: true, refreshToken: 'fixture-field-refresh' },
  ]);
  context.mock.method(network, 'request', async (method, url, options) =>
    response({
      token: options.headers.Authorization === 'Bearer fixture-field-refresh' ? 'fixture-field-oauth' : 'fixture-home-oauth',
      expiresIn: 3600,
    }),
  );
  let connections = [...manager.entries()].map((entry) => entry[1]);
  await Promise.all(connections.map((connection) => connection.session.connect()));
  assert.deepEqual(connections[0].cameraAuth, { oauth2: 'fixture-home-oauth', fieldTest: false });
  assert.deepEqual(connections[1].cameraAuth, { oauth2: 'fixture-field-oauth', fieldTest: true });
});

for (let failure of [401, 403, 'invalid_grant', 'PERMISSION_DENIED', 'offline', 'missing']) {
  test('Google Home authentication failure is private and uses appropriate retry: ' + failure, async (context) => {
    let logs = [];
    let log = Object.fromEntries(['debug', 'error', 'info'].map((level) => [level, (...args) => logs.push(args)]));
    let { connection } = setup(context, [homeAccount], { log });
    context.mock.method(network, 'request', async () => {
      if (typeof failure === 'number' || failure === 'offline') {
        throw Object.assign(new Error(homeAccount.refreshToken), { status: failure === 'offline' ? 503 : failure });
      }
      return response(failure === 'missing' ? {} : { error: failure, detail: homeAccount.refreshToken });
    });
    assert.equal(await connection.session.connect(), false);
    assert.equal(connection.allowRetry, ['offline', 'missing'].includes(failure));
    assert.equal(JSON.stringify(logs).includes(homeAccount.refreshToken), false);
    assert.equal(connection.oauth2, undefined);
  });
}

test('Google Home shutdown retires a late token reply and clears the installed OAuth token', async (context) => {
  let { manager, connection } = setup(context, [homeAccount]);
  let finish = undefined;
  context.mock.method(
    network,
    'request',
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  let pending = connection.session.connect();
  manager.shutdown();
  finish(response({ token: 'late-secret', expiresIn: 3600 }));
  assert.equal(await pending, false);
  assert.equal(connection.authorised, false);
  assert.equal(connection.cameraAuth, undefined);
  assert.equal(connection.oauth2, undefined);
  assert.equal(connection.timer, undefined);
});

for (let invalid of [{ deviceId: 'invalid' }, { refreshToken: 'fixture\r\nsecret' }]) {
  test('account registry rejects malformed enrollment before allocating a session: ' + Object.keys(invalid)[0], (context) => {
    let { manager } = setup(context, [{ ...homeAccount, ...invalid }]);
    let request = context.mock.method(network, 'request');
    assert.equal(manager.size, 0);
    assert.equal(request.mock.callCount(), 0);
  });
}

test('Google Home isolated connection check uses the SSO flow without scheduling renewal', async (context) => {
  let request = context.mock.method(network, 'request', async () => response({ access_token: 'fixture-oauth', expires_in: 3600 }));
  assert.equal(await AccountSession.testConnection(homeAccount), 'success');
  assert.equal(request.mock.callCount(), 1);
});

test('Google Home generates an account-local device ID when omitted and reuses it for renewal', async (context) => {
  let configured = { name: 'Generated ID', type: ACCOUNT_TYPE.GOOGLE_HOME, refreshToken: 'fixture-sso-secret', useHomeGraph: true };
  let { connection } = setup(context, [configured]);
  let id = connection.deviceId;
  assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  let request = context.mock.method(network, 'request', async () => response({ token: 'fixture-oauth', expiresIn: 3600 }));
  assert.equal(await connection.session.connect(), true);
  assert.equal(await connection.session.connect(true), true);
  assert.equal(request.mock.callCount(), 2);
  for (let call of request.mock.calls) {
    assert.equal(new URLSearchParams(call.arguments[3].toString()).get('device_id'), id);
  }
  assert.equal(Object.hasOwn(configured, 'deviceId'), false, 'runtime generation must not mutate configuration');
  let other = new AccountSession(configured);
  context.after(() => other.disconnect());
  assert.notEqual(other.account.deviceId, id, 'separate account sessions must not share generated identity');
});

test('Google Home isolated connection check accepts refresh token without device ID', async (context) => {
  let configured = { type: ACCOUNT_TYPE.GOOGLE_HOME, refreshToken: 'fixture-sso-secret', useHomeGraph: true };
  let request = context.mock.method(network, 'request', async () => response({ token: 'fixture-oauth', expiresIn: 3600 }));
  assert.equal(await AccountSession.testConnection(configured), 'success');
  assert.match(
    new URLSearchParams(request.mock.calls[0].arguments[3].toString()).get('device_id'),
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
  );
  assert.equal(Object.hasOwn(configured, 'deviceId'), false);
});

for (let denial of ['http', 'json']) {
  test('notification scope refusal retains HomeGraph authentication for polling: ' + denial, async (context) => {
    let { connection } = setup(context, [homeAccount]);
    let scopes = [];
    context.mock.method(network, 'request', async (_method, _url, _options, body) => {
      let scope = new URLSearchParams(body.toString()).get('scope');
      scopes.push(scope);
      if (scope.includes('https://www.googleapis.com/auth/notifications') === true) {
        if (denial === 'http') {
          throw Object.assign(new Error('private-denial'), { status: 403 });
        }
        return response({ error: 'PERMISSION_DENIED' });
      }
      return response({ token: 'fixture-polling-oauth', expiresIn: 3600 });
    });
    assert.equal(await connection.session.connect(), true);
    assert.equal(connection.oauth2, 'fixture-polling-oauth');
    assert.equal(scopes.length, 2);
    assert.equal(scopes[1].includes('https://www.googleapis.com/auth/homegraph'), true);
    assert.equal(scopes[1].includes('https://www.googleapis.com/auth/notifications'), false);
  });
}

for (let useHomeGraph of [undefined, false, 'true']) {
  test('Google Home defaults to Nest scope and protobuf Observe: ' + String(useHomeGraph), async (context) => {
    let { manager, uuid, connection } = setup(context, [{ ...homeAccount, useHomeGraph }]);
    let graph = context.mock.method(connection.homegraphAPI, 'connect', async () => true);
    let requests = context.mock.method(network, 'request', async (_method, url) =>
      response(url.endsWith('/issue_jwt') === true ? { jwt: 'fixture-nest-jwt' } : { token: 'fixture-nest-oauth', expiresIn: 7200 }),
    );
    let count = grpcRuntime.observations.length;
    await startAndAuthenticate(manager, uuid);
    assert.equal(graph.mock.callCount(), 0);
    assert.equal(requests.mock.callCount(), 2, 'Observe auth must not create a Nest website session');
    let form = new URLSearchParams(requests.mock.calls[0].arguments[3].toString());
    let scopes = form.get('scope').split(' ');
    assert.equal(scopes.includes('https://www.googleapis.com/auth/nest-account'), true);
    assert.equal(scopes.includes('https://www.googleapis.com/auth/homegraph'), false);
    assert.equal(scopes.includes('https://www.googleapis.com/auth/notifications'), false);
    let [, url, options, body] = requests.mock.calls[1].arguments;
    assert.equal(url, 'https://nestauthproxyservice-pa.googleapis.com/v1/issue_jwt');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer fixture-nest-oauth');
    assert.equal(body.google_oauth_access_token, 'fixture-nest-oauth');
    assert.equal(body.expire_after, '3600s');
    assert.equal(transportFor(connection).options.getAuthHeader(), 'Basic fixture-nest-jwt');
    assert.equal(connection.oauth2, 'fixture-nest-oauth');
    assert.deepEqual(connection.cameraAuth, {
      key: 'Authorization',
      value: 'Basic ',
      token: 'fixture-nest-jwt',
      oauth2: 'fixture-nest-oauth',
      fieldTest: false,
    });
    assert.equal(connection.refreshDelay, 3300000, 'renew before either credential expires');
    assert.equal(grpcRuntime.observations.length, count + 1);
    let traits = grpcRuntime.observations.at(-1)[3].traitTypeParams;
    assert.equal(
      traits.some((entry) => entry.traitType.startsWith('google.trait.product.camera')),
      true,
    );
    assert.equal(
      traits.some((entry) => entry.traitType.startsWith('nest.trait')),
      true,
    );
  });
}

for (let fieldTest of [false, true]) {
  test('SSO Nest JWT renewal replaces Observe and retains account-local credentials: ' + fieldTest, async (context) => {
    let { manager, uuid, connection } = setup(context, [{ ...homeAccount, useHomeGraph: false, fieldTest }]);
    let version = 1;
    let requests = context.mock.method(network, 'request', async (_method, url) =>
      response(
        url.endsWith('/issue_jwt') === true ? { jwt: 'fixture-jwt-' + version } : { token: 'fixture-oauth-' + version, expiresIn: 1800 },
      ),
    );
    await startAndAuthenticate(manager, uuid);
    let original = transportFor(connection);
    assert.equal(connection.refreshDelay, 1500000);
    version++;
    await startAndAuthenticate(manager, uuid);
    assert.equal(original.released, true);
    assert.equal(transportFor(connection).options.getAuthHeader(), 'Basic fixture-jwt-2');
    assert.equal(connection.cameraAuth.oauth2, 'fixture-oauth-2');
    assert.equal(connection.cameraAuth.fieldTest, fieldTest);
    for (let call of requests.mock.calls.filter((entry) => entry.arguments[1].endsWith('/issue_jwt'))) {
      assert.equal(call.arguments[2].headers.Origin, fieldTest === true ? 'https://home.ft.nest.com' : 'https://home.nest.com');
    }
    let ids = requests.mock.calls
      .filter((entry) => entry.arguments[1].endsWith('/issuetoken'))
      .map((entry) => new URLSearchParams(entry.arguments[3].toString()).get('device_id'));
    assert.deepEqual(ids, [homeAccount.deviceId, homeAccount.deviceId]);
    let replacement = transportFor(connection);
    manager.shutdown();
    assert.equal(replacement.released, true);
    assert.equal(replacement.options.getAuthHeader(), '');
  });
}

for (let expiresIn of [undefined, 'invalid', 0, 60]) {
  test('SSO Nest JWT refresh bounds invalid or short OAuth expiry: ' + String(expiresIn), async (context) => {
    let { connection } = setup(context, [{ ...homeAccount, useHomeGraph: false }]);
    context.mock.method(network, 'request', async (_method, url) =>
      response(url.endsWith('/issue_jwt') === true ? { jwt: 'fixture-jwt' } : { token: 'fixture-oauth', expiresIn }),
    );
    assert.equal(await connection.session.connect(), true);
    assert.equal(connection.refreshDelay, expiresIn === 60 ? 60000 : 3300000);
  });
}

for (let failure of [{}, { jwt: 1 }, { jwt: ' ' }, { jwt: 'fake\r\nheader' }, new Error('fixture-secret-error')]) {
  test(
    'SSO Nest JWT failures remain private and do not fall back to HomeGraph: ' +
      (failure instanceof Error ? failure.name : inspect(failure)),
    async (context) => {
      let logs = [];
      let { connection } = setup(context, [{ ...homeAccount, useHomeGraph: false }], {
        log: { debug: (...args) => logs.push(args), error() {} },
      });
      let request = context.mock.method(network, 'request', async (_method, url) => {
        if (url.endsWith('/issue_jwt') === true) {
          if (failure instanceof Error) {
            throw failure;
          }
          return response(failure);
        }
        return response({ token: 'fixture-secret-oauth', expiresIn: 3600 });
      });
      assert.equal(await connection.session.connect(), false);
      assert.equal(request.mock.callCount(), 2);
      assert.equal(connection.token, undefined);
      assert.equal(JSON.stringify(logs).includes('fixture-secret'), false);
      assert.equal(connection.allowRetry, true);
    },
  );
}

test('SSO Nest JWT shutdown ignores a late exchange response', async (context) => {
  let { manager, connection } = setup(context, [{ ...homeAccount, useHomeGraph: false }]);
  let pending = Promise.withResolvers();
  context.mock.method(network, 'request', async (_method, url) =>
    url.endsWith('/issue_jwt') === true ? pending.promise : response({ token: 'fixture-oauth', expiresIn: 3600 }),
  );
  let login = connection.session.connect();
  await setImmediate();
  manager.shutdown();
  pending.resolve(response({ jwt: 'late-fixture-jwt' }));
  assert.equal(await login, false);
  assert.equal(connection.authorised, false);
  assert.equal(connection.token, undefined);
  assert.equal(connection.oauth2, undefined);
});

test('Google Home isolated default connection check performs Nest JWT exchange without website login', async (context) => {
  let request = context.mock.method(network, 'request', async (_method, url) =>
    response(url.endsWith('/issue_jwt') === true ? { jwt: 'fixture-jwt' } : { token: 'fixture-oauth' }),
  );
  assert.equal(await AccountSession.testConnection({ ...homeAccount, useHomeGraph: undefined }), 'success');
  assert.equal(request.mock.callCount(), 2);
  assert.equal(new URLSearchParams(request.mock.calls[0].arguments[3].toString()).get('scope').includes('/homegraph'), false);
});

for (let status of [403, 503]) {
  test('SSO Nest JWT HTTP failures preserve retry classification: ' + status, async (context) => {
    let { connection } = setup(context, [{ ...homeAccount, useHomeGraph: false }]);
    context.mock.method(network, 'request', async (_method, url) => {
      if (url.endsWith('/issue_jwt') === true) {
        throw Object.assign(new Error('fabricated-private-response'), { status });
      }
      return response({ token: 'fabricated-oauth' });
    });
    assert.equal(await connection.session.connect(), false);
    assert.equal(connection.allowRetry, status !== 403);
  });
}

test('concurrent Google Home accounts keep Nest JWT and HomeGraph credentials separate', async (context) => {
  let { manager } = setup(context, [
    { ...homeAccount, name: 'Nest scope', useHomeGraph: false },
    { ...homeAccount, name: 'HomeGraph scope', refreshToken: 'other-fixture-refresh', useHomeGraph: true },
  ]);
  let [nest, graph] = [...manager.entries()].map(([, value]) => value);
  context.mock.method(network, 'request', async (_method, url, options) => {
    if (url.endsWith('/issue_jwt') === true) {
      assert.equal(options.headers.Authorization, 'Bearer fixture-nest-oauth');
      return response({ jwt: 'fixture-nest-jwt' });
    }
    return response({
      token: options.headers.Authorization === 'Bearer other-fixture-refresh' ? 'fixture-graph-oauth' : 'fixture-nest-oauth',
    });
  });
  assert.deepEqual(await Promise.all([nest.session.connect(), graph.session.connect()]), [true, true]);
  assert.equal(nest.token, 'fixture-nest-jwt');
  assert.equal(nest.oauth2, 'fixture-nest-oauth');
  assert.equal(graph.token, 'fixture-graph-oauth');
  assert.deepEqual(graph.cameraAuth, { oauth2: 'fixture-graph-oauth', fieldTest: false });
});

test('Protobuf camera ID queries use their owning account HomeGraph client', async (context) => {
  let { manager } = setup(context, [
    { ...account, name: 'First' },
    { ...account, name: 'Second' },
  ]);
  for (let [uuid, connection] of manager.entries()) {
    connection.authorised = true;
    let ids = { googleDeviceId: uuid, streamingDeviceId: 'DEVICE_CAMERA' };
    let resolve = context.mock.method(connection.homegraphAPI, 'getCameraIds', async () => ids);
    manager.start(uuid);
    await setImmediate();
    connection.googleProtobufAPI.resources.set('DEVICE_CAMERA', { value: { device_info: { typeName: PROTOBUF_RESOURCES.CAMERA[0] } } });
    assert.deepEqual(await connection.googleProtobufAPI.get('DEVICE_CAMERA', 'camera_ids'), ids);
    assert.deepEqual(resolve.mock.calls[0].arguments, ['DEVICE_CAMERA']);
    connection.googleProtobufAPI.resources.set('DEVICE_OTHER', { value: { device_info: { typeName: 'thermostat' } } });
    assert.equal(await connection.googleProtobufAPI.get('DEVICE_OTHER', 'camera_ids'), undefined);
    assert.equal(resolve.mock.callCount(), 1);
    await assert.rejects(connection.googleProtobufAPI.get('DEVICE_FOREIGN', 'camera_ids'), /available resource/);
    let pending = Promise.withResolvers();
    resolve.mock.mockImplementation(() => pending.promise);
    let previous = connection.googleProtobufAPI.get('DEVICE_CAMERA', 'camera_ids');
    connection.googleProtobufAPI.resources.delete('DEVICE_CAMERA');
    pending.resolve(ids);
    assert.equal(await previous, undefined, 'a removed source cannot receive a late identity result');
  }
});

const DUPLICATE_HOME_ACCOUNT = {
  name: 'First',
  type: ACCOUNT_TYPE.GOOGLE_HOME,
  refreshToken: 'fabricated-refresh',
  deviceId: '11111111-2222-3333-4444-555555555555',
  useHomeGraph: true,
};

test('Accounts connection reuse: identical connections have one runtime owner and preserve input', (context) => {
  let input = [DUPLICATE_HOME_ACCOUNT, { ...DUPLICATE_HOME_ACCOUNT, name: 'Duplicate' }];
  let before = structuredClone(input);
  let { manager } = setup(context, input);
  assert.equal(manager.size, 1);
  assert.equal([...manager.entries()][0][1].name, 'First');
  assert.deepEqual(input, before);
});

for (let [label, change] of [
  ['API selection', { useHomeGraph: false }],
  ['environment', { fieldTest: true }],
  ['refresh credential', { refreshToken: 'fabricated-other-refresh' }],
  ['configured device ID', { deviceId: '22222222-2222-3333-4444-555555555555' }],
]) {
  test('Accounts connection reuse: different ' + label + ' remains isolated', (context) => {
    let { manager } = setup(context, [DUPLICATE_HOME_ACCOUNT, { ...DUPLICATE_HOME_ACCOUNT, ...change }]);
    let entries = [...manager.entries()];
    assert.equal(entries.length, 2);
    assert.notEqual(entries[0][0], entries[1][0]);
    assert.notEqual(entries[0][1].session, entries[1][1].session);
    assert.notEqual(entries[0][1].homegraphAPI, entries[1][1].homegraphAPI);
    assert.notEqual(entries[0][1].googleProtobufAPI, entries[1][1].googleProtobufAPI);
  });
}

test('Accounts connection reuse: production/test and HomeGraph/Protobuf yield four connections', (context) => {
  let input = [];
  for (let fieldTest of [false, true]) {
    for (let useHomeGraph of [false, true]) {
      input.push({ ...DUPLICATE_HOME_ACCOUNT, fieldTest, useHomeGraph });
      input.push({ ...DUPLICATE_HOME_ACCOUNT, fieldTest, useHomeGraph, name: 'Duplicate' });
    }
  }
  let { manager } = setup(context, input);
  assert.equal(manager.size, 4);
  assert.equal([...manager.entries()].filter(([, entry]) => entry.primarySource === DATA_SOURCE.HOMEGRAPH).length, 2);
  assert.equal([...manager.entries()].filter(([, entry]) => entry.primarySource === DATA_SOURCE.PROTOBUF).length, 2);
});

test('Accounts connection reuse: a disabled first entry cannot own or suppress an enabled duplicate', (context) => {
  let { manager } = setup(context, [
    { ...DUPLICATE_HOME_ACCOUNT, exclude: true },
    { ...DUPLICATE_HOME_ACCOUNT, name: 'Enabled' },
    { ...DUPLICATE_HOME_ACCOUNT, name: 'Later duplicate' },
  ]);
  assert.equal(manager.size, 1);
  assert.equal([...manager.entries()][0][1].name, 'Enabled');
});

test('Accounts connection reuse: omitted device IDs are compared before runtime UUID generation', (context) => {
  let missing = { ...DUPLICATE_HOME_ACCOUNT };
  delete missing.deviceId;
  let { manager } = setup(context, [missing, { ...missing, name: 'Duplicate' }]);
  assert.equal(manager.size, 1);
  assert.match([...manager.entries()][0][1].deviceId, /^[a-f0-9-]{36}$/u);
});

test('Accounts connection reuse: validation trims credentials and treats absent flags as false', (context) => {
  let { manager } = setup(context, [
    { ...DUPLICATE_HOME_ACCOUNT, refreshToken: '  fabricated-refresh  ', fieldTest: undefined, useHomeGraph: undefined },
    { ...DUPLICATE_HOME_ACCOUNT, fieldTest: false, useHomeGraph: false },
  ]);
  assert.equal(manager.size, 1);
});

test('Accounts connection reuse: primary APIs start once per unique connection and shutdown once per session', (context) => {
  let { manager } = setup(context, [
    DUPLICATE_HOME_ACCOUNT,
    { ...DUPLICATE_HOME_ACCOUNT, name: 'Duplicate' },
    { ...DUPLICATE_HOME_ACCOUNT, useHomeGraph: false },
  ]);
  let started = [];
  let stopped = [];
  for (let [uuid, entry] of manager.entries()) {
    context.mock.method(entry.homegraphAPI, 'connect', async () => {
      started.push(DATA_SOURCE.HOMEGRAPH);
    });
    context.mock.method(entry.googleProtobufAPI, 'connect', async () => {
      started.push(DATA_SOURCE.PROTOBUF);
    });
    entry.session.on('disconnect', () => stopped.push(uuid));
    manager.start(uuid);
  }
  assert.deepEqual(started, [DATA_SOURCE.HOMEGRAPH, DATA_SOURCE.PROTOBUF]);
  manager.shutdown();
  assert.equal(stopped.length, 2);
  assert.equal(new Set(stopped).size, 2);
  assert.equal(manager.size, 0);
});

test('Accounts connection reuse: duplicates authenticate and refresh through one stable runtime owner', async (context) => {
  let { manager, uuid, connection } = setup(context, [DUPLICATE_HOME_ACCOUNT, { ...DUPLICATE_HOME_ACCOUNT, name: 'Duplicate' }]);
  assert.equal(manager.size, 1);
  let requests = context.mock.method(network, 'request', async () =>
    response({ token: 'fabricated-access-' + requests.mock.callCount(), expiresIn: 3600 }),
  );
  assert.deepEqual(await Promise.all([connection.session.connect(), connection.session.connect()]), [true, true]);
  assert.equal(requests.mock.callCount(), 1);
  context.mock.timers.tick(connection.refreshDelay);
  await setImmediate();
  assert.equal(requests.mock.callCount(), 2);
  assert.equal(manager.get(uuid), connection);
  assert.equal(connection.authorised, true);
});

test('Accounts connection reuse: shutdown cancels a duplicate connection login without restoring its owner', async (context) => {
  let { manager, uuid, connection } = setup(context, [DUPLICATE_HOME_ACCOUNT, { ...DUPLICATE_HOME_ACCOUNT, name: 'Duplicate' }]);
  assert.equal(manager.size, 1);
  let signal = undefined;
  context.mock.method(network, 'request', async (_method, _url, options) => {
    signal = options.signal;
    return await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  let pending = connection.session.connect();
  await setImmediate();
  manager.shutdown();
  assert.equal(await pending, false);
  assert.equal(signal.aborted, true);
  assert.equal(manager.get(uuid), undefined);
  assert.equal(connection.authorised, false);
});
