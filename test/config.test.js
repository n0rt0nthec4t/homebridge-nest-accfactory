// Verify configuration processing and runtime/browser credential validation.
// Fixture setup remains local to the contract it supports.
import assert from 'node:assert/strict';
import child_process from 'node:child_process';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import test from 'node:test';
import { URL } from 'node:url';
import { processConfig, resolveDeviceOptions } from '../src/config.js';
import { ACCOUNT_TYPE } from '../src/consts.js';
import { accountCredentials as runtimeCredentials } from '../src/accounts/credentials.js';
import { accountCredentials as browserCredentials } from '../homebridge-ui/public/credentials.js';
import { ACCOUNT_TYPE as credentials_ACCOUNT_TYPE } from '../homebridge-ui/public/constants.js';

// config fixtures and contracts.
{
  // Verify current configuration formats, viewer limits and FFmpeg requirements without probing a real executable.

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

  for (let [key, value, expected] of [
    ['heatLinkSerialNumber', ' abc123 ', 'ABC123'],
    ['heatLinkSerialNumber', 'A', 'A'],
    ['heatLinkSerialNumber', 'a'.repeat(128), 'A'.repeat(128)],
    ['heatLinkSerialNumber', '', undefined],
    ['heatLinkSerialNumber', '   ', undefined],
    ['heatLinkSoftwareVersion', ' 2.1.2-1 ', '2.1.2'],
    ['heatLinkSoftwareVersion', '2.1.2', '2.1.2'],
    ['heatLinkSoftwareVersion', '2.1', '2.1.0'],
    ['heatLinkSoftwareVersion', '1', '1'],
    ['heatLinkSoftwareVersion', '0001.0002.0003', '1.2.3'],
    ['heatLinkSoftwareVersion', Array(8).fill('9999').join('.'), '9999.9999.9999'],
    ['heatLinkSoftwareVersion', '', undefined],
    ['heatLinkSoftwareVersion', '   ', undefined],
  ]) {
    test('Heat Link config normalises ' + key + ': ' + JSON.stringify(value), (context) => {
      context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Fixture probe unavailable') }));
      let warnings = [];
      let result = processConfig(
        { devices: [{ serialNumber: 'PARENT', name: 'Preserved', [key]: value }] },
        { warn: (...args) => warnings.push(args), info() {} },
      );
      assert.equal(result.devices[0][key], expected);
      assert.equal(Object.hasOwn(result.devices[0], key), expected !== undefined);
      assert.equal(result.devices[0].name, 'Preserved');
      assert.equal(
        warnings.some((entry) => entry.some((part) => String(part).includes('heatLink'))),
        false,
      );
      let schema = JSON.parse(fs.readFileSync(new URL('../config.schema.json', import.meta.url), 'utf8'));
      let definition = schema.schema.properties.devices.items.properties[key];
      assert.equal(definition.type, 'string');
      assert.equal(new RegExp(definition.pattern).test(value), true);
    });
  }

  for (let key of ['heatLinkSerialNumber', 'heatLinkSoftwareVersion']) {
    for (let value of [
      null,
      true,
      123,
      [],
      {},
      'fixture-private-token',
      'abc\ndef',
      ...(key === 'heatLinkSerialNumber'
        ? ['a'.repeat(129), 'ABC 123', 'ABC_123', 'ABC-123', 'é123']
        : ['v2.1.2', '2..1', '2.1.', '2.12345.1', '2.1.2+build', Array(9).fill('1').join('.')]),
    ]) {
      test('Heat Link config rejects ' + key + ': ' + JSON.stringify(value), (context) => {
        context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Fixture probe unavailable') }));
        let warnings = [];
        let result = processConfig(
          { devices: [{ serialNumber: 'PARENT', [key]: value, exclude: true }] },
          { warn: (...args) => warnings.push(args), info() {} },
        );
        assert.deepEqual(result.devices, [{ serialNumber: 'PARENT', exclude: true }]);
        assert.equal(
          warnings.some((entry) => entry[0] === 'Invalid %s in device override %s; ignoring this field' && entry[1] === key),
          true,
        );
        assert.equal(JSON.stringify(warnings).includes('fixture-private-token'), false);
        let schema = JSON.parse(fs.readFileSync(new URL('../config.schema.json', import.meta.url), 'utf8'));
        let definition = schema.schema.properties.devices.items.properties[key];
        assert.equal(typeof value === 'string' && new RegExp(definition.pattern).test(value), false);
      });
    }
  }

  test('Heat Link serial cannot equal its parent thermostat serial, without discarding firmware', (context) => {
    context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Fixture probe unavailable') }));
    let warnings = [];
    let result = processConfig(
      { devices: [{ serialNumber: ' parent123 ', heatLinkSerialNumber: 'Parent123', heatLinkSoftwareVersion: '2.1.2-1' }] },
      { warn: (...args) => warnings.push(args), info() {} },
    );
    assert.equal(Object.hasOwn(result.devices[0], 'heatLinkSerialNumber'), false);
    assert.equal(result.devices[0].heatLinkSoftwareVersion, '2.1.2');
    assert.equal(
      warnings.some((entry) => entry[0].includes('matches %s') && entry[1] === 'heatLinkSerialNumber' && entry[2] === 'serialNumber'),
      true,
    );
    assert.equal(JSON.stringify(warnings).includes('Parent123'), false);
  });

  for (let reverse of [false, true]) {
    test('conflicting Heat Link serial assignments reject all parents regardless of order: ' + reverse, (context) => {
      context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Fixture probe unavailable') }));
      let devices = [
        { serialNumber: 'PARENT1', heatLinkSerialNumber: ' link123 ', heatLinkSoftwareVersion: '2.1.2-1' },
        { serialNumber: 'PARENT2', heatLinkSerialNumber: 'LINK123', exclude: true },
        { serialNumber: 'parent1', heatLinkSerialNumber: 'LINK123' },
      ];
      let warnings = [];
      let result = processConfig(
        { devices: reverse === true ? devices.reverse() : devices },
        { warn: (...args) => warnings.push(args), info() {} },
      );
      assert.equal(
        result.devices.every((device) => Object.hasOwn(device, 'heatLinkSerialNumber') === false),
        true,
      );
      assert.equal(warnings.filter((entry) => entry[0].includes('conflicting %s owners')).length, devices.length);
      assert.equal(JSON.stringify(warnings).includes('LINK123'), false);
      assert.equal(result.devices.find((device) => device.serialNumber === 'PARENT1').heatLinkSoftwareVersion, '2.1.2');
    });
  }

  test('Heat Link metadata stays per-device and permits repeated references to the same physical parent', (context) => {
    context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Fixture probe unavailable') }));
    let warnings = [];
    let result = processConfig(
      {
        options: { heatLinkSerialNumber: 'GLOBAL' },
        homes: [{ name: 'Home', heatLinkSoftwareVersion: '2.1.2-1' }],
        devices: [
          { serialNumber: 'PARENT', heatLinkSerialNumber: 'LINK123' },
          { serialNumber: ' parent ', heatLinkSerialNumber: 'link123' },
          { serialNumber: 'OTHER', heatLinkSoftwareVersion: '2.1.2-1' },
          { serialNumber: 'LINK123', hotwaterBoostTime: '30m' },
        ],
      },
      { warn: (...args) => warnings.push(args), info() {} },
    );
    assert.equal(result.devices[0].heatLinkSerialNumber, 'LINK123');
    assert.equal(result.devices[1].heatLinkSerialNumber, 'LINK123');
    assert.equal(Object.hasOwn(result.devices[2], 'heatLinkSerialNumber'), false);
    assert.equal(result.devices[2].heatLinkSoftwareVersion, '2.1.2');
    assert.deepEqual(result.devices[3], { serialNumber: 'LINK123', hotwaterBoostTime: '30m' });
    assert.equal(
      warnings.some((entry) => entry.some((part) => String(part).includes('heatLink'))),
      false,
    );
  });
  test('duplicate overrides warn once per list without logging identities or merging entries', (context) => {
    context.mock.method(child_process, 'spawnSync', () => ({ error: new Error('Fixture probe unavailable') }));
    let warnings = [];
    let devices = [
      { serialNumber: 'Private123', exclude: true },
      { serialNumber: ' private123 ', exclude: false },
      { serialNumber: 'PRIVATE123', custom: 'keep' },
    ];
    let homes = [
      { name: 'Private Home', weather: true },
      { name: ' PRIVATE HOME ', weather: false },
    ];
    let result = processConfig(structuredClone({ devices, homes }), { warn: (...args) => warnings.push(args), info() {} });
    assert.deepEqual(result.devices, devices);
    assert.deepEqual(result.homes, homes);
    assert.equal(resolveDeviceOptions(result, { serialNumber: 'private123' }).excluded, true);
    assert.equal(warnings.filter(([message]) => message.includes('Duplicate')).length, 2);
    assert.doesNotMatch(JSON.stringify(warnings), /private123|private home/i);
  });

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
      assert.equal(Object.hasOwn(config.options, 'logHomeAwayEvents'), false);
      assert.equal(config.options.logThermostatEvents, false);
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
    assert.deepEqual(schema.schema.properties.devices.items.properties.maxStreams, {
      type: 'integer',
      description: 'How many devices can watch this camera simultaneously.',
      minimum: 1,
      maximum: 4,
    });
    assert.equal(Object.hasOwn(schema.schema.properties.options.properties, 'logHomeAwayEvents'), false);
    assert.equal(Object.hasOwn(schema.schema.properties.devices.items.properties, 'logHomeAwayEvents'), false);
    assert.equal(schema.schema.properties.homes.items.properties.logHomeAwayEvents.default, true);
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
    ['minimum supported binary without Speex or HEVC', '8.0', '', true],
    ['newer supported binary', '8.1', '', true],
    ['previous minimum binary', '7.1', '', false],
    ['older patch release', '7.1.3', '', false],
    ['old binary', '7.0', '', false],
    ['missing AAC', '8.0', 'libfdk_aac', false],
    ['missing Opus', '8.0', 'libopus', false],
    ['missing H.264 encoder', '8.0', 'libx264', false],
    ['missing H.264 decoder despite Speex support', '8.0', 'h264', false],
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
            '-decoders': missing === 'h264' ? ' A..... libspeex' : ' VFS..D h264',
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
            warnings.some(
              (entry) => entry[0] === 'Missing %s %s in ffmpeg' && entry[1] === protocol && entry[2] === direction + ' protocol',
            ),
            missing === protocol,
          );
        }
      }
      for (let [name, kind] of [
        ['h264', 'decoder'],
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
          logThermostatEvents: true,
        },
      },
      log,
      {},
    );
    for (let key of ['debug', 'supportDump', 'exclude', 'logThermostatEvents']) {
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
    let spawn = context.mock.method(child_process, 'spawnSync', (binary, args) => ({
      status: 0,
      stdout:
        {
          '-version': 'ffmpeg version 8.0 ',
          '-encoders': ' V..... libx264\n A..... libfdk_aac\n A..... libopus\n V..... h264_videotoolbox\n V..... hevc_videotoolbox',
          '-decoders': ' VFS..D h264\n A..... libspeex',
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
    assert.match(messages.at(-1)[0], /\(encoders: %s, %s\)/);
    assert.deepEqual(messages.at(-1).slice(-2), ['h264_videotoolbox', 'hevc_videotoolbox']);
    // Debug logging is deliberately disabled on the runtime logger when not requested.
    let quiet = { info: () => assert.fail('disabled debug must stay silent'), warn() {} };
    processConfig({ options: { debug: false, ffmpegPath: 'fixture-quiet-hardware' } }, quiet, {});
    assert.equal(spawn.mock.calls.filter((call) => call.arguments[1].includes('hevc_videotoolbox')).length, 1);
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
}

// credentials fixtures and contracts.
{
  const ACCOUNT_TYPE = credentials_ACCOUNT_TYPE;

  // Credential rules use fabricated values and run identically in browser and Node callers.

  let google = { issueToken: 'https://accounts.google.com/o/oauth2/iframerpc?action=issueToken', cookie: 'SIDCC=fixture-cookie' };
  let nest = { access_token: 'fixture-nest' };
  let home = { refreshToken: 'fixture-refresh', deviceId: '11111111-2222-3333-4444-555555555555' };

  for (let [environment, accountCredentials] of Object.entries({ runtime: runtimeCredentials, browser: browserCredentials })) {
    for (let [type, fields] of [
      [ACCOUNT_TYPE.GOOGLE, google],
      [ACCOUNT_TYPE.NEST, nest],
      [ACCOUNT_TYPE.GOOGLE_HOME, home],
    ]) {
      test(environment + ': credential validation trims and selects only ' + type + ' fields without mutating input', () => {
        let input = {
          type,
          ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, '  ' + value + '  '])),
          name: 'Fixture',
          exclude: true,
          useHomeGraph: true,
          accessToken: 'fixture-transient',
          masterToken: 'fixture-unused',
        };
        let before = structuredClone(input);
        assert.deepEqual(accountCredentials(type, input), fields);
        assert.deepEqual(input, before);
      });
      for (let value of [undefined, null, [], {}, { ...fields, type: 'other' }]) {
        test(environment + ': credential validation rejects malformed ' + type + ' input: ' + JSON.stringify(value), () => {
          assert.throws(() => accountCredentials(type, value), { code: 401 });
        });
      }
      for (let field of Object.keys(fields).filter((key) => key !== 'deviceId')) {
        for (let value of ['', '  ', 123, null, 'fixture\r\nprivate']) {
          test(environment + ': credential validation rejects invalid ' + type + ' ' + field + ': ' + JSON.stringify(value), () => {
            assert.throws(() => accountCredentials(type, { ...fields, [field]: value }), { code: 401 });
          });
        }
      }
    }

    for (let url of [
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
    for (let deviceId of [null, '', 123, '------------------------------------', 'bad-device', '111111112222333344445555555555555555']) {
      test(environment + ': Google Home rejects malformed device ID: ' + JSON.stringify(deviceId), () => {
        assert.throws(() => accountCredentials(ACCOUNT_TYPE.GOOGLE_HOME, { ...home, deviceId }), { code: 401 });
      });
    }

    test(environment + ': Google Home permits an omitted device ID and enforces refresh-token boundaries', () => {
      assert.deepEqual(accountCredentials(ACCOUNT_TYPE.GOOGLE_HOME, { refreshToken: home.refreshToken }), {
        refreshToken: home.refreshToken,
      });
      assert.equal(accountCredentials(ACCOUNT_TYPE.GOOGLE_HOME, { refreshToken: 'x'.repeat(8192) }).refreshToken.length, 8192);
      for (let refreshToken of ['x'.repeat(8193), 'fixture private', 'fixture\tprivate']) {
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
}

// Resolution runs after discovery knows identity; it does not validate or rewrite the user's overrides.
test('device option resolution matches both home ID forms and preserves first-match overrides', (context) => {
  let spawn = context.mock.method(child_process, 'spawnSync', () => {
    throw new Error('Unexpected probe');
  });
  for (let homeKey of ['protobuf_home_uuid', 'homegraph_home_uuid']) {
    let first = Object.freeze({ serialNumber: '  device ', eveHistory: false, custom: 'first' });
    let home = Object.freeze({ [homeKey]: 'home', exclude: true, elevation: 100 });
    let configuration = Object.freeze({
      devices: Object.freeze([first, Object.freeze({ serialNumber: 'DEVICE', custom: 'second' })]),
      homes: Object.freeze([Object.freeze({ [homeKey]: 'another' }), home]),
      options: Object.freeze({ eveHistory: true }),
    });
    let result = resolveDeviceOptions(configuration, { serialNumber: 'DEVICE', nest_google_home_uuid: 'HOME' });
    assert.equal(result.deviceOptions, first);
    assert.equal(result.homeOptions, home);
    assert.equal(result.eveHistory, false);
    assert.equal(result.excluded, true);
  }
  assert.equal(spawn.mock.callCount(), 0);
  assert.deepEqual(resolveDeviceOptions({}, { serialNumber: 'UNMATCHED', nest_google_home_uuid: 'UNMATCHED' }), {
    deviceOptions: undefined,
    homeOptions: undefined,
    eveHistory: false,
    excluded: false,
  });
});

test('missing home identity skips unrelated home settings and preserves device and global exclusions', () => {
  for (let key of ['protobuf_home_uuid', 'homegraph_home_uuid']) {
    let config = {
      homes: [{ [key]: 'OTHER', exclude: false, weather: true }, { [key]: '' }, { [key]: '   ' }],
      options: { exclude: true },
      devices: [{ serialNumber: 'INCLUDED', exclude: false }],
    };
    for (let id of [undefined, null, '', '   ', 123, 'UNKNOWN']) {
      let result = resolveDeviceOptions(config, { serialNumber: 'DEFAULT', nest_google_home_uuid: id });
      assert.equal(result.homeOptions, undefined);
      assert.equal(result.excluded, true);
      assert.equal(resolveDeviceOptions(config, { serialNumber: 'INCLUDED', nest_google_home_uuid: id }).excluded, false);
    }
  }
});

test('device override matching ignores surrounding whitespace but rejects blank or different serials', () => {
  let config = {
    devices: [
      { serialNumber: ' ', exclude: true },
      { serialNumber: ' AbC ', exclude: true },
    ],
  };
  assert.equal(resolveDeviceOptions(config, { serialNumber: ' ABC ' }).excluded, true);
  for (let serialNumber of [undefined, '', ' ', 'A BC', 'ABCD']) {
    assert.equal(resolveDeviceOptions(config, { serialNumber }).excluded, false);
  }
});

for (let [plugin, home, device, expected] of [
  [true, undefined, undefined, true],
  [true, false, undefined, false],
  [false, true, undefined, true],
  [true, true, false, false],
  [false, false, true, true],
  [true, null, 'false', true],
  [false, true, 0, true],
  [true, false, null, false],
  [undefined, undefined, undefined, false],
]) {
  test('common exclusion honours explicit booleans: ' + JSON.stringify([plugin, home, device]), () => {
    let result = resolveDeviceOptions(
      {
        options: { exclude: plugin },
        devices: [{ serialNumber: 'DEVICE', exclude: device }],
        homes: [{ protobuf_home_uuid: 'HOME', exclude: home }],
      },
      { serialNumber: 'DEVICE', nest_google_home_uuid: 'HOME' },
    );
    assert.equal(result.excluded, expected);
  });
}

for (let [plugin, device, expected] of [
  [true, undefined, true],
  [false, undefined, false],
  [true, false, false],
  [false, true, true],
  [true, null, false],
  [true, 'true', false],
  [undefined, undefined, false],
]) {
  test('history retains its existing undefined-only inheritance: ' + JSON.stringify([plugin, device]), () => {
    let result = resolveDeviceOptions(
      {
        options: { eveHistory: plugin },
        devices: [{ serialNumber: 'DEVICE', eveHistory: device }],
        homes: [{ protobuf_home_uuid: 'HOME', eveHistory: true }],
      },
      { serialNumber: 'DEVICE', nest_google_home_uuid: 'HOME' },
    );
    assert.equal(result.eveHistory, expected);
  });
}
