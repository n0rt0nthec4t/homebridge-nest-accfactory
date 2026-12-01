// Verify current configuration formats, viewer limits and FFmpeg requirements without probing a real executable.
import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import test from 'node:test';
import { URL } from 'node:url';
import { processConfig } from '../src/config.js';
import { ACCOUNT_TYPE } from '../src/consts.js';

for (let legacy of [
  { nest: { access_token: 'fixture-private-nest' } },
  { google: { issuetoken: 'fixture-private-url', cookie: 'fixture-private-cookie' } },
  { nest: { access_token: 'fixture-private-nest' }, google: { issuetoken: 'fixture-private-url', cookie: 'fixture-private-cookie' } },
]) {
  for (let current of [false, true]) {
    test(
      'obsolete account blocks are ignored without exposing credentials; current accounts=' + current + ', blocks=' + Object.keys(legacy),
      (context) => {
        context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Fixture probe unavailable') }));
        let accounts = current === true ? [{ name: 'Current', type: ACCOUNT_TYPE.NEST, access_token: 'fixture-current' }] : [];
        let input = { ...structuredClone(legacy), ...(current === true ? { accounts: structuredClone(accounts) } : {}) };
        let warnings = [];
        let result = processConfig(input, { warn: (...args) => warnings.push(args), info() {} });
        assert.deepEqual(result.accounts, accounts);
        for (let key of Object.keys(legacy)) {
          assert.deepEqual(result[key], legacy[key], 'Obsolete input is not rewritten');
        }
        assert.equal(
          warnings.some((entry) => entry[0].includes('no longer supported')),
          true,
        );
        assert.equal(JSON.stringify(warnings).includes('fixture-private'), false);
      },
    );
  }
}

for (let devices of [{ SERIAL: { exclude: true } }, { SERIAL: null }, {}, null, 'invalid']) {
  test('non-array device overrides are ignored with a format warning: ' + JSON.stringify(devices), (context) => {
    context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Fixture probe unavailable') }));
    let warnings = [];
    let result = processConfig({ devices }, { warn: (...args) => warnings.push(args), info() {} });
    assert.deepEqual(result.devices, []);
    assert.equal(
      warnings.some((entry) => entry[0].includes('"devices" array')),
      true,
    );
    assert.equal(JSON.stringify(warnings).includes('SERIAL'), false);
  });
}

test('current arrays retain credentials and overrides while discarding placeholder rows', (context) => {
  context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Fixture probe unavailable') }));
  let accounts = [
    { name: 'Nest', type: ACCOUNT_TYPE.NEST, access_token: 'fixture-nest', fieldTest: true },
    { name: 'Google', type: ACCOUNT_TYPE.GOOGLE, issueToken: 'fixture-url', cookie: 'fixture-cookie' },
    { name: 'Home', type: ACCOUNT_TYPE.GOOGLE_HOME, refreshToken: 'fixture-refresh', deviceId: 'fixture-id', useHomeGraph: true },
  ];
  let result = processConfig(
    {
      accounts: structuredClone(accounts),
      devices: [{ serialNumber: '' }, null, { serialNumber: 'SERIAL', exclude: true, motionCooldown: 45 }],
      homes: [null, { name: '' }, { name: 'Home', elevation: 602 }],
    },
    { warn() {}, info() {} },
  );
  assert.deepEqual(result.accounts, accounts);
  assert.deepEqual(result.devices, [{ serialNumber: 'SERIAL', exclude: true, motionCooldown: 45 }]);
  assert.deepEqual(result.homes, [{ name: 'Home', elevation: 602 }]);
});

test('configuration processing does not access Homebridge persistence or write credential files', (context) => {
  context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Fixture probe unavailable') }));
  for (let operation of ['writeFileSync', 'renameSync', 'fchmodSync', 'ftruncateSync', 'unlinkSync']) {
    context.mock.method(fs, operation, () => assert.fail('Configuration processing attempted ' + operation));
  }
  let configPath = context.mock.fn(() => assert.fail('Configuration processing requested config.json'));
  let result = processConfig(
    {
      accounts: [{ name: 'Current', type: 'NEST', access_token: 'fixture-current' }],
      nest: { access_token: 'fixture-private-old' },
      devices: { SERIAL: { exclude: true } },
    },
    { warn() {}, info() {} },
    { user: { configPath } },
  );
  assert.equal(result.accounts[0].type, ACCOUNT_TYPE.NEST);
  assert.deepEqual(result.devices, []);
  assert.equal(configPath.mock.callCount(), 0);
});

test('missing, null and malformed options receive defaults while valid settings are preserved', (t) => {
  t.mock.method(child_process, 'spawnSync', () => ({ error: new Error('No test FFmpeg') }));
  let log = { warn() {}, info() {}, debug() {} };
  for (let options of [undefined, null, [], 'invalid', 1, true]) {
    let config = processConfig({ options }, log, {});
    assert.equal(Array.isArray(config.options), false);
    assert.equal(config.options.eveHistory, true);
    assert.equal(config.options.maxStreams, 2);
    assert.equal(Object.hasOwn(config.options, 'useNestAPI'), false);
    assert.equal(Object.hasOwn(config.options, 'useGoogleAPI'), false);
  }
  let options = { eveHistory: false, maxStreams: 3, ffmpegDebug: true };
  let config = processConfig({ options }, log, {});
  assert.equal(config.options, options);
  assert.equal(config.options.eveHistory, false);
  assert.equal(config.options.maxStreams, 3);
  assert.equal(config.options.ffmpeg.debug, true);
});

test('maxStreams preserves integer counts from one to four and defaults invalid counts', async (t) => {
  t.mock.method(child_process, 'spawnSync', () => ({ error: new Error('No test FFmpeg') }));
  let schema = JSON.parse(await readFile(new URL('../config.schema.json', import.meta.url), 'utf8'));
  assert.equal(Object.hasOwn(schema.schema.properties.options.properties, 'useNestAPI'), false);
  assert.equal(Object.hasOwn(schema.schema.properties.options.properties, 'useGoogleAPI'), false);
  assert.deepEqual(schema.schema.properties.options.properties.maxStreams, { type: 'integer', default: 2, minimum: 1, maximum: 4 });
  assert.deepEqual(schema.schema.properties.devices.items.properties.maxStreams, { type: 'integer', minimum: 1, maximum: 4 });
  for (let [value, expected] of [
    [1, 1],
    [2, 2],
    [3, 3],
    [4, 4],
    ['1', 1],
    [undefined, 2],
    [0, 2],
    [5, 2],
    [1.5, 2],
    [NaN, 2],
  ]) {
    let config = { accounts: [], options: { maxStreams: value }, devices: [], homes: [] };
    let log = { warn() {}, info() {}, debug() {} };
    assert.equal(processConfig(config, log, {}).options.maxStreams, expected, 'Viewer count ' + value);
  }
});

for (let [label, version, missing, valid] of [
  ['minimum supported binary', '8.0', '', true],
  ['newer supported binary', '8.1', '', true],
  ['previous minimum binary', '7.1', '', false],
  ['older patch release', '7.1.3', '', false],
  ['old binary', '7.0', '', false],
  ['missing AAC', '8.0', 'libfdk_aac', false],
  ['missing Opus', '8.0', 'libopus', false],
  ['missing H264', '8.0', 'libx264', false],
  ['missing Speex', '8.0', 'libspeex', false],
  ...['rtsp', 'sdp', 'tcp', 'pipe', 'udp', 'rtp', 'srtp'].map((name) => ['missing ' + name, '8.0', name, false]),
]) {
  test('configuration enforces FFmpeg minimum support: ' + label, (context) => {
    context.mock.method(child_process, 'spawnSync', (binary, args) => ({
      status: 0,
      stdout:
        {
          '-version': 'ffmpeg version ' + version + ' ',
          '-encoders': ['libx264', 'libfdk_aac', 'libopus']
            .filter((name) => name !== missing)
            .map((name) => ' A..... ' + name)
            .join('\n'),
          '-decoders': missing === 'libspeex' ? '' : ' A..... libspeex',
          '-muxers': '',
          '-demuxers': ['rtsp', 'sdp']
            .filter((name) => name !== missing)
            .map((name) => ' D ' + name)
            .join('\n'),
          '-protocols':
            'Input:\n' +
            ['tcp', 'pipe', 'udp', 'rtp']
              .filter((name) => name !== missing)
              .map((name) => '  ' + name)
              .join('\n') +
            '\nOutput:\n' +
            ['pipe', 'udp', 'rtp', 'srtp']
              .filter((name) => name !== missing)
              .map((name) => '  ' + name)
              .join('\n'),
        }[args[0]] ?? '',
    }));
    let warnings = [];
    let log = { warn: (...args) => warnings.push(args), info() {}, debug() {} };
    let config = processConfig({ options: { ffmpegPath: 'fixture-ffmpeg', debug: true } }, log, {});
    assert.equal(config.options.ffmpeg.valid, valid);
    if (version.startsWith('7.') === true) {
      assert.equal(
        warnings.some(
          (entry) =>
            entry[0] === 'Minimum binary version is "%s", however the installed version is "%s"' &&
            entry[1] === '8.0' &&
            entry[2] === version,
        ),
        true,
      );
    }
    for (let demuxer of ['rtsp', 'sdp']) {
      assert.equal(
        warnings.some((entry) => entry[0] === 'Missing %s %s in ffmpeg' && entry[1] === demuxer && entry[2] === 'demuxer'),
        missing === demuxer,
      );
    }
    for (let [direction, protocols] of [
      ['input', ['tcp', 'pipe', 'udp', 'rtp']],
      ['output', ['pipe', 'udp', 'rtp', 'srtp']],
    ]) {
      for (let protocol of protocols) {
        assert.equal(
          warnings.some((entry) => entry[0] === 'Missing %s %s in ffmpeg' && entry[1] === protocol && entry[2] === direction + ' protocol'),
          missing === protocol,
        );
      }
    }
    for (let [name, kind] of [
      ['libspeex', 'decoder'],
      ['libx264', 'encoder'],
      ['libfdk_aac', 'encoder'],
      ['libopus', 'encoder'],
    ]) {
      assert.equal(
        warnings.some((entry) => entry[0] === 'Missing %s %s in ffmpeg' && entry[1] === name && entry[2] === kind),
        missing === name,
      );
    }
    if (valid === true) {
      assert.equal(config.options.ffmpeg.version, version);
      assert.equal(config.options.ffmpeg.binary, 'fixture-ffmpeg');
      assert.equal(
        warnings.some((entry) => String(entry[0]).includes('minimum support')),
        false,
      );
    } else {
      assert.equal(
        warnings.some((entry) => String(entry[0]).includes('minimum support')),
        true,
      );
    }
  });
}

test('explicit configuration flags preserve disabled features and route debug parameters to the logger', (context) => {
  context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Fixture probe unavailable') }));
  let messages = [];
  let log = { warn() {}, info: (...args) => messages.push(args) };
  let config = processConfig(
    {
      options: {
        debug: true,
        supportDump: true,
        exclude: true,
        eveHistory: false,
        logMotionEvents: false,
      },
    },
    log,
    {},
  );
  for (let key of ['debug', 'supportDump', 'exclude']) {
    assert.equal(config.options[key], true);
  }
  for (let key of ['eveHistory', 'logMotionEvents']) {
    assert.equal(config.options[key], false);
  }
  log.debug('Fixture %s', 'parameter');
  assert.equal(messages.length, 1);
  assert.equal(messages[0][0].replace(/\u001b\[[0-9;]*m/g, ''), 'Fixture %s');
  assert.equal(messages[0][1], 'parameter');
});

test('configuration publishes a successfully probed hardware encoder and debug details', (context) => {
  // Simulate a usable VideoToolbox encoder at the process boundary; no hardware is exercised.
  context.mock.method(os, 'platform', () => 'darwin');
  context.mock.method(child_process, 'spawnSync', (binary, args) => ({
    status: 0,
    stdout:
      {
        '-version': 'ffmpeg version 8.0 ',
        '-encoders': ' V..... libx264\n A..... libfdk_aac\n A..... libopus\n V..... h264_videotoolbox',
        '-decoders': ' A..... libspeex',
        '-demuxers': ' D rtsp\n D sdp',
        '-protocols': 'Input:\n  tcp\n  pipe\n  udp\n  rtp\nOutput:\n  pipe\n  udp\n  rtp\n  srtp',
        '-hide_banner': Buffer.from([0, 0, 0, 1, 0x65, 1]),
      }[args[0]] ?? '',
  }));
  let messages = [];
  let log = { warn: () => assert.fail('fixture has all required codecs'), info: (...args) => messages.push(args) };
  let config = processConfig({ options: { ffmpegPath: 'fixture-config-hardware-ffmpeg', debug: true } }, log, {});
  assert.equal(config.options.ffmpeg.valid, true);
  assert.equal(config.options.ffmpeg.hwaccel, true);
  assert.equal(config.options.ffmpeg.binary, 'fixture-config-hardware-ffmpeg');
  assert.equal(messages.at(-1).at(-1), 'h264_videotoolbox');
  // Debug logging is deliberately disabled on the runtime logger when not requested.
  let quiet = { info: () => assert.fail('disabled debug must stay silent'), warn() {} };
  processConfig({ options: { debug: false } }, quiet, {});
  quiet.debug('Fixture message');
});

test('configuration normalises recognised account types without changing credentials or unknown types', (context) => {
  context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Mock probe') }));
  let config = {
    accounts: [
      { name: 'Google', type: ' Google ', issueToken: 'fixture-url', cookie: 'fixture-cookie' },
      { name: 'Nest', type: 'NEST', access_token: 'fixture-token' },
      { name: 'Future', type: 'GoogleHome' },
      { name: 'Unknown', type: 'Other' },
    ],
  };
  processConfig(config, { warn() {}, info() {}, debug() {} }, {});
  assert.deepEqual(
    config.accounts.map((account) => account.type),
    [ACCOUNT_TYPE.GOOGLE, ACCOUNT_TYPE.NEST, ACCOUNT_TYPE.GOOGLE_HOME, 'Other'],
  );
  assert.equal(config.accounts[0].cookie, 'fixture-cookie');
  assert.equal(config.accounts[1].access_token, 'fixture-token');
});

test('configuration preserves the Google Home backend opt-in without enabling it by default', (t) => {
  t.mock.method(child_process, 'spawnSync', () => ({ error: new Error('No test FFmpeg') }));
  let accounts = [undefined, false, true].map((useHomeGraph, index) => ({
    name: 'Home ' + index,
    type: ACCOUNT_TYPE.GOOGLE_HOME,
    refreshToken: 'fabricated-refresh',
    ...(useHomeGraph === undefined ? {} : { useHomeGraph }),
  }));
  let result = processConfig({ accounts: structuredClone(accounts) }, { warn() {}, info() {}, debug() {} }, {});
  assert.deepEqual(result.accounts, accounts);
});
