// Exercise the Daikin update callback against a simulated unit at the HTTP boundary.
import assert from 'node:assert/strict';
import test from 'node:test';
import { importSource } from './helpers/import-source.js';

let { default: createDaikin } = await importSource(new URL('../src/plugins/daikinsystem.mjs', import.meta.url));
const IDLE = { hvac_state: 'off', fan_state: false, humidifier_state: false, dehumidifier_state: false };
const COOL = { ...IDLE, hvac_state: 'cooling', target_temperature: 22 };
const HEAT = { ...IDLE, hvac_state: 'heating', target_temperature: 20 };
const SETTINGS = 'pow=1,mode=3,stemp=24.5,shum=0,f_rate=5,f_dir=1';

function mockUnit(t, settings = SETTINGS) {
  let requests = [];
  let writes = [];
  let unit = { settings, requests, writes };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    let request = new URL(url);
    requests.push(request);
    assert.equal(options.redirect, 'error');
    if (request.pathname === '/aircon/get_control_info') {
      return new Response('ret=OK,' + unit.settings);
    }
    assert.equal(request.pathname, '/aircon/set_control_info');
    writes.push(Object.fromEntries(request.searchParams));
    unit.settings = request.searchParams.toString().replaceAll('&', ',');
    return new Response('ret=OK');
  });
  return unit;
}

for (let [action, state, mode, temperature, humidity] of [
  ['cool', COOL, '3', '22', '0'],
  ['heat', HEAT, '4', '20', '0'],
  ['fan', { ...IDLE, fan_state: true }, '6', '--', '--'],
  ['dehumidifier', { ...IDLE, dehumidifier_state: true }, '2', 'M', '0'],
]) {
  test(action + ' starts after restart, skips matching settings and restores manual power changes', async (t) => {
    let unit = mockUnit(t, SETTINGS.replace('pow=1', 'pow=0'));
    let update = createDaikin(undefined, ['http://unit.invalid', 'Unit', 'modes=' + action + ',off']);
    await update(state);
    let command = { pow: '1', mode, stemp: temperature, shum: humidity, f_rate: 'A', f_dir: '3' };
    assert.deepEqual(unit.writes, [command]);
    await update(state);
    assert.equal(unit.writes.length, 1);
    unit.settings = unit.settings.replace('pow=1', 'pow=0');
    await update(state);
    await update(IDLE);
    await update(IDLE);
    assert.deepEqual(unit.writes, [command, command, { ...command, pow: '0' }]);
    assert.equal(unit.requests.length, 8);
  });
}

test('idle after restart powers down using current unit settings even after a manual mode change', async (t) => {
  let unit = mockUnit(t);
  let update = createDaikin(undefined, ['http://unit.invalid']);
  await update(IDLE);
  assert.deepEqual(unit.writes[0], { pow: '0', mode: '3', stemp: '24.5', shum: '0', f_rate: '5', f_dir: '1' });
  unit.settings = 'pow=1,mode=6,stemp=--,shum=--,f_rate=B,f_dir=2';
  await update(IDLE);
  assert.deepEqual(unit.writes[1], { pow: '0', mode: '6', stemp: '--', shum: '--', f_rate: 'B', f_dir: '2' });
  assert.equal(unit.requests.length, 4);
});

test('overlapping demands select one mode and change it directly without an intermediate power-off', async (t) => {
  let unit = mockUnit(t);
  let update = createDaikin(undefined, ['http://unit.invalid']);
  let extras = { fan_state: true, dehumidifier_state: true };
  await update({ ...COOL, ...extras });
  await update({ ...HEAT, ...extras });
  await update({ ...IDLE, ...extras });
  unit.settings = unit.settings.replace('shum=0', 'shum=50');
  await update({ ...IDLE, ...extras });
  await update({ ...IDLE, fan_state: true });
  unit.settings = unit.settings.replace('f_rate=A', 'f_rate=5');
  await update({ ...IDLE, fan_state: true });
  assert.deepEqual(unit.writes.map((write) => write.mode), ['3', '4', '2', '2', '6', '6']);
  assert.equal(unit.writes.every((write) => write.pow === '1'), true);
});

test('a matching fractional target preserves manually selected fan and swing settings', async (t) => {
  let unit = mockUnit(t);
  let update = createDaikin(undefined, ['http://unit.invalid']);
  await update({ ...COOL, target_temperature: 24.5 });
  assert.equal(unit.requests.length, 1);
  assert.deepEqual(unit.writes, []);
});

test('unconfirmed activity, unsupported humidification and missing targets cannot switch equipment', async (t) => {
  let unit = mockUnit(t);
  let update = createDaikin(undefined, ['http://unit.invalid']);
  for (let state of [
    { ...IDLE, hvac_state: undefined },
    { ...IDLE, fan_state: undefined },
    { ...IDLE, dehumidifier_state: undefined },
    { ...IDLE, humidifier_state: true },
    { ...COOL, target_temperature: null },
    { ...HEAT, target_temperature: NaN },
  ]) {
    await update(state);
  }
  assert.deepEqual(unit.requests, []);
});

test('mode filters, destinations and log prefixes stay independent between thermostats', async (t) => {
  let unit = mockUnit(t);
  let logs = [];
  let logger = Object.fromEntries(['info', 'success', 'warn', 'error', 'debug'].map((level) => [level, (...args) => logs.push(args)]));
  let first = createDaikin(logger, ['http://unit-a.invalid', 'Unit A', 'modes=COOL']);
  let second = createDaikin(logger, ['http://unit-b.invalid', 'Unit B', 'modes=heat,off']);
  await createDaikin(logger, ['invalid'])(COOL);
  await createDaikin(logger, ['file:///etc'])(COOL);
  await first(HEAT);
  await first(IDLE);
  await second(COOL);
  assert.equal(unit.requests.length, 0);
  await first(COOL);
  await second(HEAT);
  assert.deepEqual(unit.requests.map((request) => request.hostname), [
    'unit-a.invalid', 'unit-a.invalid', 'unit-b.invalid', 'unit-b.invalid',
  ]);
  assert.deepEqual(logs.map((entry) => entry[1]), ['[Unit A]', '[Unit B]']);
});

test('failed or malformed reads never cause writes and recover on a later update', async (t) => {
  let requests = [];
  let errors = [];
  let logger = Object.fromEntries(['info', 'success', 'warn', 'debug'].map((level) => [level, () => {}]));
  logger.error = (...args) => errors.push(args);
  let replies = [
    undefined, 'ret=NG,' + SETTINGS, 'ret=OK,pow=1', 'ret=OK,' + SETTINGS + '&pow=1',
    'ret=OK,' + SETTINGS.replace('pow=1', 'pow=2'), 'ret=OK,' + SETTINGS, 'ret=OK',
  ];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(new URL(url).pathname);
    let reply = replies.shift();
    if (reply === undefined) {
      throw new Error('private network detail');
    }
    return new Response(reply);
  });
  let update = createDaikin(logger, ['http://unit.invalid']);
  for (let i = 0; i < 6; i++) {
    await update(IDLE);
  }
  assert.equal(errors.length, 5);
  assert.doesNotMatch(JSON.stringify(errors), /private network detail/);
  assert.deepEqual(requests, [...Array(6).fill('/aircon/get_control_info'), '/aircon/set_control_info']);
});

for (let applied of [true, false]) {
  test('a failed write is followed by a fresh read on the next update, applied=' + applied, async (t) => {
    let requests = [];
    let current = SETTINGS;
    t.mock.method(globalThis, 'fetch', async (url) => {
      let request = new URL(url);
      requests.push(request.pathname);
      if (request.pathname === '/aircon/get_control_info') {
        return new Response('ret=OK,' + current);
      }
      if (applied === true) {
        current = request.searchParams.toString().replaceAll('&', ',');
        throw new DOMException('Write timed out', 'TimeoutError');
      }
      return new Response(requests.length === 2 ? 'ret=NG' : 'ret=OK');
    });
    let update = createDaikin(undefined, ['http://unit.invalid']);
    await update(COOL);
    assert.equal(requests.length, 2);
    await update(COOL);
    let expected = ['/aircon/get_control_info', '/aircon/set_control_info', '/aircon/get_control_info'];
    if (applied === false) {
      expected.push('/aircon/set_control_info');
    }
    assert.deepEqual(requests, expected);
  });
}

test('a timed-out settings read retries once before writing', async (t) => {
  let requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(new URL(url).pathname);
    if (requests.length === 1) {
      throw new DOMException('Read timed out', 'TimeoutError');
    }
    return new Response('ret=OK,' + SETTINGS);
  });
  await createDaikin(undefined, ['http://unit.invalid'])(IDLE);
  assert.deepEqual(requests, ['/aircon/get_control_info', '/aircon/get_control_info', '/aircon/set_control_info']);
});
