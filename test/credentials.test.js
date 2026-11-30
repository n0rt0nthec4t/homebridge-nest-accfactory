// Credential rules use fabricated values and run identically in browser and Node callers.
import assert from 'node:assert/strict';
import test from 'node:test';
import { accountCredentials as runtimeCredentials } from '../src/credentials.js';
import { accountCredentials as browserCredentials } from '../homebridge-ui/public/credentials.js';
import { ACCOUNT_TYPE } from '../homebridge-ui/public/constants.js';

const google = { issueToken: 'https://accounts.google.com/o/oauth2/iframerpc?action=issueToken', cookie: 'SIDCC=fixture-cookie' };
const nest = { access_token: 'fixture-nest' };
const home = { refreshToken: 'fixture-refresh', deviceId: '11111111-2222-3333-4444-555555555555' };

for (const [environment, accountCredentials] of Object.entries({ runtime: runtimeCredentials, browser: browserCredentials })) {
  for (const [type, fields] of [
    [ACCOUNT_TYPE.GOOGLE, google],
    [ACCOUNT_TYPE.NEST, nest],
    [ACCOUNT_TYPE.GOOGLE_HOME, home],
  ]) {
    test(environment + ': credential validation trims and selects only ' + type + ' fields without mutating input', () => {
      const input = {
        type,
        ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, '  ' + value + '  '])),
        name: 'Fixture',
        exclude: true,
        useHomeGraph: true,
        accessToken: 'fixture-transient',
        masterToken: 'fixture-unused',
      };
      const before = structuredClone(input);
      assert.deepEqual(accountCredentials(type, input), fields);
      assert.deepEqual(input, before);
    });
    for (const value of [undefined, null, [], {}, { ...fields, type: 'other' }]) {
      test(environment + ': credential validation rejects malformed ' + type + ' input: ' + JSON.stringify(value), () => {
        assert.throws(() => accountCredentials(type, value), { code: 401 });
      });
    }
    for (const field of Object.keys(fields).filter((key) => key !== 'deviceId')) {
      for (const value of ['', '  ', 123, null, 'fixture\r\nprivate']) {
        test(environment + ': credential validation rejects invalid ' + type + ' ' + field + ': ' + JSON.stringify(value), () => {
          assert.throws(() => accountCredentials(type, { ...fields, [field]: value }), { code: 401 });
        });
      }
    }
  }

  for (const url of [
    'not a URL',
    'http://accounts.google.com/token',
    'https://untrusted.invalid/token',
    'https://accounts.google.com.untrusted.invalid/token',
    'https://user:password@accounts.google.com/token',
    'https://accounts.google.com:8443/token',
  ]) {
    test(environment + ': Google cookie validation rejects destination ' + url, () => {
      assert.throws(() => accountCredentials(ACCOUNT_TYPE.GOOGLE, { ...google, issueToken: url }), { code: 'ERR_INVALID_URL' });
    });
  }
  for (const deviceId of [null, '', 123, '------------------------------------', 'bad-device', '111111112222333344445555555555555555']) {
    test(environment + ': Google Home rejects malformed device ID: ' + JSON.stringify(deviceId), () => {
      assert.throws(() => accountCredentials(ACCOUNT_TYPE.GOOGLE_HOME, { ...home, deviceId }), { code: 401 });
    });
  }

  test(environment + ': Google Home permits an omitted device ID and enforces refresh-token boundaries', () => {
    assert.deepEqual(accountCredentials(ACCOUNT_TYPE.GOOGLE_HOME, { refreshToken: home.refreshToken }), {
      refreshToken: home.refreshToken,
    });
    assert.equal(accountCredentials(ACCOUNT_TYPE.GOOGLE_HOME, { refreshToken: 'x'.repeat(8192) }).refreshToken.length, 8192);
    for (const refreshToken of ['x'.repeat(8193), 'fixture private', 'fixture\tprivate']) {
      assert.throws(() => accountCredentials(ACCOUNT_TYPE.GOOGLE_HOME, { refreshToken }), { code: 401 });
    }
  });

  test(environment + ': unsupported account types fail with a fixed error without echoing private input', () => {
    assert.throws(() => accountCredentials('fixture-private-type', { secret: 'fixture-private-value' }), {
      message: 'Invalid account sign-in fields',
      code: 401,
    });
  });
}

test('generated browser validator matches the runtime implementation', () => {
  assert.equal(browserCredentials.toString(), runtimeCredentials.toString());
});
