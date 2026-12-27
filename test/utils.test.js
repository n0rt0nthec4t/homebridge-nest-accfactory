// Verify normalisation, range conversion, identity and naming helpers with malformed and boundary inputs.
import assert from 'node:assert/strict';
import test from 'node:test';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';

import {
  getResourceKey,
  UDPPorts,
  isNumeric,
  adjustTemperature,
  buildDeviceDescription,
  crc24,
  parseDurationToSeconds,
  processSoftwareVersion,
  scaleValue,
} from '../src/utils.js';

test('adjustTemperature converts and applies HomeKit rounding', () => {
  assert.equal(adjustTemperature(68, 'F', 'C', false), 20);
  assert.equal(adjustTemperature(70, 'F', 'C', true), 21);
  assert.equal(adjustTemperature(20.4, 'C', 'F', true), 69);
  assert.equal(adjustTemperature('invalid', 'C', 'F'), undefined);
});

test('scaleValue clamps values to the source range', () => {
  assert.equal(scaleValue(5, 0, 10, 0, 100), 50);
  assert.equal(scaleValue(-1, 0, 10, 0, 100), 0);
  assert.equal(scaleValue(11, 0, 10, 0, 100), 100);
  assert.equal(scaleValue(5, 1, 1, 20, 30), 20);
});

test('parseDurationToSeconds accepts compound units and bounds results', () => {
  assert.equal(parseDurationToSeconds('1w 2d 3h 4m 5s'), 788645);
  assert.equal(parseDurationToSeconds('90', { max: 60 }), 60);
  assert.equal(parseDurationToSeconds('-1h', { defaultValue: 30 }), 30);
  assert.equal(parseDurationToSeconds('invalid', { defaultValue: 30 }), 30);
});

test('crc24 returns stable six-digit identifiers', () => {
  assert.equal(crc24('abc'), 'ba1c7b');
  assert.equal(crc24('Nest'), '166f65');
  assert.equal(crc24(undefined), undefined);
});

test('processSoftwareVersion normalises common Nest version formats', () => {
  assert.equal(processSoftwareVersion('1.0a17'), '1.0.17');
  assert.equal(processSoftwareVersion('3.6rc8'), '3.6.8');
  assert.equal(processSoftwareVersion('nq-user 1.73 OPENMASTER 422270 release-keys'), '422270');
  assert.equal(processSoftwareVersion(undefined), '0.0.0');
});

test('buildDeviceDescription avoids repeating an existing location', () => {
  let raw = {
    value: {
      label: { label: 'Front Door Camera' },
      device_located_settings: {
        fixtureNameLabel: { literal: 'Front Door' },
      },
    },
  };

  assert.equal(buildDeviceDescription({}, raw), 'Front Door Camera');
  assert.equal(buildDeviceDescription({}, { value: {} }), 'unknown description');
});

test('temperature conversion rejects unsupported units and retains numeric strings and same-unit precision', () => {
  for (let units of [
    [undefined, 'C'],
    ['C', 'K'],
    ['K', 'F'],
  ]) {
    assert.equal(adjustTemperature(20, ...units), undefined);
  }
  assert.equal(adjustTemperature('20.25', 'c', 'c', false), 20.25);
  assert.equal(adjustTemperature(68.2, 'f', 'f', false), 68.2);
});
test('scaling rejects every non-numeric input position', () => {
  for (let index = 0; index < 5; index++) {
    let values = [5, 0, 10, 0, 100];
    values[index] = 'bad';
    assert.equal(scaleValue(...values), undefined);
  }
});
test('duration parsing applies lower bounds and preserves missing-value defaults', () => {
  assert.equal(parseDurationToSeconds('1 second', { min: 30 }), 30);
  assert.equal(parseDurationToSeconds('2 hours 3 minutes 4 seconds'), 7384);
  assert.equal(parseDurationToSeconds('bad'), null);
  assert.equal(parseDurationToSeconds(' 0 ', { defaultValue: 15 }), 0);
  for (let input of [undefined, null, '', '   ', '\t\n']) {
    assert.equal(parseDurationToSeconds(input, { defaultValue: 15, min: 30 }), 15);
  }
});
test('software versions pad short versions and fail closed on strings without numbers', () => {
  assert.equal(processSoftwareVersion('1.2'), '1.2.0');
  assert.equal(processSoftwareVersion('release'), '0.0.0');
  assert.equal(processSoftwareVersion(''), '0.0.0');
});
test('device description uses a known location even when the cloud label is absent', () => {
  assert.equal(buildDeviceDescription({}, { value: { device_located_settings: { fixtureNameLabel: { literal: 'Kitchen' } } } }), 'Kitchen');
});

test('UDP allocations share reservations across concurrent callers and release for reuse', async (context) => {
  let candidates = [25000, 25000, 25001, 25000];
  let sockets = [];
  context.mock.method(dgram, 'createSocket', () => {
    let socket = new EventEmitter();
    let port = candidates.shift();
    socket.bind = (options, ready) => {
      assert.deepEqual(options, { port: 0, exclusive: true });
      ready();
    };
    socket.address = () => ({ port });
    socket.close = context.mock.fn((ready) => ready());
    sockets.push(socket);
    return socket;
  });
  context.after(() => {
    UDPPorts.release(25000);
    UDPPorts.release(25001);
  });
  let ports = await Promise.all([UDPPorts.allocate(), UDPPorts.allocate()]);
  assert.deepEqual(ports.sort(), [25000, 25001]);
  assert.equal(sockets.length, 3);
  for (let socket of sockets) {
    assert.equal(socket.close.mock.callCount(), 1);
  }
  UDPPorts.release(25000);
  UDPPorts.release(25000);
  UDPPorts.release(undefined);
  assert.equal(await UDPPorts.allocate(), 25000);
});

test('UDP pairs skip overflow, occupied neighbours and reservations, then release both ports', async (context) => {
  let candidates = [65535, 25100, 25102, 25101, 25103, 25104, 25102, 25103];
  let checked = [];
  let closed = 0;
  context.mock.method(dgram, 'createSocket', (family) => {
    assert.equal(family, 'udp6');
    let socket = new EventEmitter();
    socket.bind = ({ port }, ready) => {
      let selected = port === 0 ? candidates.shift() : port;
      assert.ok(selected <= 65535);
      checked.push(selected);
      socket.address = () => ({ port: selected });
      if (port === 25101) {
        socket.emit('error', Object.assign(new Error('Busy'), { code: 'EADDRINUSE' }));
      } else {
        ready();
      }
    };
    socket.close = (done) => {
      closed++;
      done();
    };
    return socket;
  });
  context.after(() => {
    for (let port of checked) {
      UDPPorts.release(port);
    }
  });
  let pair = await UDPPorts.allocate('udp6', 2);
  assert.equal(pair, 25102);
  assert.deepEqual(checked, [65535, 25100, 25101, 25102, 25103]);
  assert.equal(await UDPPorts.allocate('udp6', 2), 25104);
  UDPPorts.release(pair, 2);
  assert.equal(await UDPPorts.allocate('udp6'), 25102);
  assert.equal(await UDPPorts.allocate('udp6'), 25103);
  assert.equal(closed, checked.length);
});

test('UDP allocation limits retries when no pair is available', async (context) => {
  await assert.rejects(UDPPorts.allocate('udp4', 3), RangeError);
  let attempts = 0;
  context.mock.method(dgram, 'createSocket', () => {
    let socket = new EventEmitter();
    socket.bind = (options, ready) => {
      assert.ok(++attempts <= 32);
      ready();
    };
    socket.address = () => ({ port: 65535 });
    socket.close = (done) => done();
    return socket;
  });
  await assert.rejects(UDPPorts.allocate('udp4', 2), /Could not reserve/);
  assert.equal(attempts, 32);
});

for (let failure of ['bind-event', 'bind-throw', 'close']) {
  test('UDP allocation closes failed probes and propagates ' + failure, async (context) => {
    let socket = new EventEmitter();
    let error = new Error('Fixture ' + failure);
    socket.bind = (options, ready) => {
      if (failure === 'bind-event') {
        queueMicrotask(() => socket.emit('error', error));
      } else if (failure === 'bind-throw') {
        throw error;
      } else {
        ready();
      }
    };
    socket.address = () => ({ port: 25002 });
    socket.close = context.mock.fn(() => {
      if (failure === 'close') {
        throw error;
      }
      throw Object.assign(new Error('Not bound'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' });
    });
    context.mock.method(dgram, 'createSocket', () => socket);
    await assert.rejects(UDPPorts.allocate(), (caught) => caught === error);
    assert.equal(socket.close.mock.callCount(), 1);
  });
}

// Numeric-string compatibility must not admit other JavaScript coercions.
test('isNumeric preserves command validation for types, bounds and coercion traps', () => {
  for (let value of [null, undefined, true, false, '', '  ', [], {}, NaN, Infinity, 'NaN']) {
    assert.equal(isNumeric(value), false);
  }
  assert.equal(isNumeric('2.5'), true);
  assert.equal(isNumeric('2.5', { type: 'integer' }), false);
  assert.equal(isNumeric('2', { type: 'integer', min: 2, max: 2 }), true);
  assert.equal(isNumeric(1, { min: 2 }), false);
  assert.equal(isNumeric(3, { max: 2 }), false);
  assert.equal(isNumeric(2, { type: 'unknown' }), false);
});

// The shared formatter still accepts legacy metadata independently of device discovery.
test('device description resolves a legacy room without repeating its name', () => {
  let rawData = {
    'where.home': {
      value: {
        wheres: [
          { where_id: 'OTHER', name: 'Other' },
          { where_id: 'ROOM', name: 'Kitchen' },
        ],
      },
    },
  };
  let raw = { value: { description: 'Camera', structure_id: 'home', where_id: 'ROOM' } };
  assert.equal(buildDeviceDescription(rawData, raw), 'Camera - Kitchen');
  raw.value.description = 'Kitchen Camera';
  assert.equal(buildDeviceDescription(rawData, raw), 'Kitchen Camera');
});

test('device descriptions share parenthetical formatting across protobuf and HomeGraph inputs', () => {
  for (let [name, expected] of [
    ['Bedroom(Main)', 'Bedroom - Main'],
    ['Bedroom ( Main )', 'Bedroom - Main'],
    ['Bedroom(Main', 'Bedroom - Main'],
    ['Bedroom - Main', 'Bedroom - Main'],
    ['Camera (Patio)', 'Camera - Patio'],
    ['Thermostat (Upstairs)', 'Thermostat - Upstairs'],
    ['Sensor ()', 'Sensor'],
  ]) {
    assert.equal(buildDeviceDescription({}, { value: { label: { label: name } } }), expected);
    assert.equal(buildDeviceDescription({}, { value: { googleHome: { displayName: name } } }), expected);
  }
  assert.equal(
    buildDeviceDescription({}, { value: { googleHome: { displayName: 'Camera (Outdoor) Above Door' } } }),
    'Camera (Outdoor) Above Door',
  );
});

test('HomeGraph names use nonblank source priority and resolve rooms only in the same account/home', () => {
  let rawData = {
    STRUCTURE_OTHER: { connection: 'other', value: { home: { uuid: 'home', rooms: [{ uuid: 'room', name: 'Wrong Room' }] } } },
    STRUCTURE_HOME: { connection: 'account', value: { home: { uuid: 'home', rooms: [{ uuid: 'room', name: 'Kitchen' }] } } },
  };
  let raw = {
    connection: 'account',
    value: {
      structureId: 'home',
      roomId: 'room',
      googleHome: {
        names: { nameFromGoogleHome: ' Kitchen Camera ', name: 'Fallback' },
        displayName: 'Display',
      },
    },
  };
  assert.equal(buildDeviceDescription(rawData, raw), 'Kitchen Camera');
  raw.value.googleHome.names.nameFromGoogleHome = ' ';
  assert.equal(buildDeviceDescription(rawData, raw), 'Display - Kitchen');
  raw.value.googleHome.displayName = '';
  assert.equal(buildDeviceDescription(rawData, raw), 'Fallback - Kitchen');
  raw.value.googleHome.names.name = '';
  assert.equal(buildDeviceDescription(rawData, raw), 'Kitchen');
  raw.connection = 'unrelated';
  assert.equal(buildDeviceDescription(rawData, raw), 'unknown description');
});

test('Google Home sensor nicknames retain qualifiers when display and default names are generic', () => {
  for (let qualifier of ['Spare', 'Main', 'Chloe']) {
    let raw = {
      connection: 'account',
      value: {
        googleHome: {
          displayName: 'Bedroom',
          names: { name: 'Bedroom', defaultNames: ['Bedroom', 'Temp Sensor'], nicknames: ['Bedroom(' + qualifier + ')'] },
        },
      },
    };
    assert.equal(buildDeviceDescription({}, raw), 'Bedroom - ' + qualifier);
    raw.value.googleHome.names.nameFromGoogleHome = 'Custom Name';
    assert.equal(buildDeviceDescription({}, raw), 'Custom Name');
    raw.value.googleHome.names.nameFromGoogleHome = '';
    raw.value.googleHome.names.nicknames = ['', '  ', 'Bedroom(' + qualifier + ')'];
    assert.equal(buildDeviceDescription({}, raw), 'Bedroom - ' + qualifier);
    raw.value.googleHome.names.nicknames = [];
    assert.equal(buildDeviceDescription({}, raw), 'Bedroom');
  }
});

test('resource cache keys preserve account/source/type boundaries and separator-containing IDs', () => {
  let keys = [
    getResourceKey('first', 'HomeGraph', 'same'),
    getResourceKey('second', 'HomeGraph', 'same'),
    getResourceKey('first', 'Protobuf', 'same'),
    getResourceKey('first', 'HomeGraph', 'same', 'STRUCTURE'),
    getResourceKey('first_second', 'HomeGraph', 'id'),
    getResourceKey('first', 'HomeGraph', 'second_id'),
    getResourceKey('a", "b', 'HomeGraph', 'id'),
  ];
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(JSON.parse(keys[0]), ['first', 'HomeGraph', 'DEVICE', 'same']);
  assert.deepEqual(JSON.parse(keys[3]), ['first', 'HomeGraph', 'STRUCTURE', 'same']);
  assert.equal(keys[0], getResourceKey('first', 'HomeGraph', 'same'));
});
