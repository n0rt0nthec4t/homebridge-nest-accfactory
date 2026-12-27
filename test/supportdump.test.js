// Verify redaction at the log boundary, stable aliases, delta selection, and diagnostic limits.
// Fabricated payloads retain legacy secret and alias field names to check redaction under both current source labels.
import { getResourceKey } from '../src/utils.js';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { format } from 'node:util';
import test from 'node:test';
import { createSupportDump } from '../src/supportdump.js';
import { DATA_SOURCE } from '../src/consts.js';

function capture() {
  let lines = [];
  let warnings = [];
  let dump = createSupportDump({ info: (...args) => lines.push(format(...args)), warn: (...args) => warnings.push(format(...args)) });
  return { dump, lines, warnings };
}

test('full HomeGraph and Protobuf dumps redact private values and retain state and cross-references', () => {
  let fixture = {
    'device.SERIAL00000001': {
      connection: 'account',
      source: DATA_SOURCE.HOMEGRAPH,
      value: {
        serial_number: 'SERIAL00000001',
        structure_id: 'HOME00000001',
        associated_rcs_sensors: ['kryptonite.SENSOR000001'],
        capabilities: ['heat', 'cool'],
        online: true,
        temperature: 21.5,
        software_version: '1.2.3.4',
        model: 'Learning Thermostat',
        description: 'Private Bedroom',
        postal_code: 'Private Postcode',
        cookie: 'Secret Cookie',
        access_token: 'Secret Access Token',
        topaz_hush_key: 'Secret Hush Key',
        last_ip: '192.0.2.10',
        mac_address: 'aa:bb:cc:dd:ee:ff',
        properties: { 'camera.pairing_token': 'Secret Pairing Token' },
      },
    },
    DEVICE_GOOGLE00001: {
      connection: 'account',
      source: DATA_SOURCE.PROTOBUF,
      value: {
        device_identity: { serialNumber: 'SERIAL00000001', softwareVersion: '1.2.3.4' },
        pairer: { resourceId: 'STRUCTURE_HOME00000001' },
        network: { macAddress: Buffer.from('aabbccddeeff', 'hex'), networkName: 'Private Wifi' },
        settings: { pairingToken: 'Secret Pairing Token', userPincodes: [{ pinHash: 'Secret PIN' }] },
        located: { whereLabel: { literal: 'Private Room' }, fixtureNameLabel: { literal: 'Private Fixture' } },
        other: { endpoint: 'rtsps://private-camera.invalid/live', address: '2001:db8::1' },
        current_temperature: { value: 22 },
        referenceBeforeDefinition: 'Related: SERIAL00000001 and SENSOR000001',
        sensorSerialNumber: 'SENSOR000001',
      },
    },
    'device.OTHER00000001': {
      connection: 'other',
      source: DATA_SOURCE.HOMEGRAPH,
      value: { temperature: 100, secret: 'Other Account Secret' },
    },
  };
  let before = JSON.stringify(fixture);
  let output = capture();
  output.dump(fixture, 'account');
  let text = output.lines.join('\n');
  for (let secret of [
    'SERIAL00000001',
    'SENSOR000001',
    'HOME00000001',
    'GOOGLE00001',
    'OTHER00000001',
    'Private Bedroom',
    'Private Postcode',
    'Secret Cookie',
    'Secret Access Token',
    'Secret Hush Key',
    'Secret Pairing Token',
    'Private Wifi',
    'Secret PIN',
    'Private Room',
    'Private Fixture',
    'private-camera.invalid',
    '2001:db8::1',
    '192.0.2.10',
    'aa:bb:cc:dd:ee:ff',
  ]) {
    assert.equal(text.includes(secret), false, secret);
  }
  let serialAlias = text.match(/"serial_number": "([^"]+)"/)[1];
  assert.equal(text.includes('"device.' + serialAlias + '"'), true);
  assert.equal(text.includes('"serialNumber": "' + serialAlias + '"'), true);
  assert.equal(text.includes('Related: ' + serialAlias), true);
  for (let useful of ['Learning Thermostat', '1.2.3.4', '21.5', '22', '"online": true', '"heat"', '"cool"']) {
    assert.equal(text.includes(useful), true, useful);
  }
  assert.equal(JSON.stringify(fixture), before);
  assert.deepEqual(output.warnings, []);
});

test('HomeGraph names, third-party IDs and compound room IDs stay private in full and delta dumps', () => {
  let output = capture();
  let raw = {
    DEVICE_FIXTURE: {
      connection: 'account',
      source: DATA_SOURCE.HOMEGRAPH,
      value: {
        googleHome: {
          id: { googleUuid: 'google-device', thirdPartyId: { idType: 'nest-home-assistant-prod', id: 'z.2.2.private-device' } },
          names: { name: 'Private name', defaultNames: ['Private default'], nicknames: ['Private nickname'] },
        },
        roomId: 'structure-prefix.private-room-suffix',
        'googleHome.id.thirdPartyId.id': 'z.2.2.private-device',
        currentTemperature: 21,
      },
    },
  };
  let before = structuredClone(raw);
  for (let delta of [undefined, new Map([['DEVICE_FIXTURE', { fields: new Set(Object.keys(raw.DEVICE_FIXTURE.value)) }]])]) {
    output.lines.length = 0;
    output.dump(raw, 'account', delta);
    let text = output.lines.join('\n');
    for (let privateValue of [
      'google-device',
      'z.2.2.private-device',
      'private-room-suffix',
      'Private name',
      'Private default',
      'Private nickname',
    ]) {
      assert.equal(text.includes(privateValue), false, privateValue);
    }
    assert.match(text, /nest-home-assistant-prod/);
    assert.match(text, /"currentTemperature": 21/);
    assert.deepEqual(output.warnings, []);
  }
  assert.deepEqual(raw, before);
});

test('full and delta dumps hide hush keys, names and camera hosts and alias face and mobile IDs', () => {
  let output = capture();
  let raw = {
    DEVICE_PROTO: {
      connection: 'account',
      source: DATA_SOURCE.PROTOBUF,
      value: {
        safety_structure_settings: { structureHushKey: 'private-hush-key' },
        human_view: { familiarFaces: [{ faceId: 'private-face-id', faceInfo: { faceName: { value: 'private-person' } } }] },
        streaming_protocol: {
          nexustalkConnectionParameters: {
            streamHost: 'private-stream.invalid',
            oculusHost: 'private-oculus.invalid',
            castingHost: 'private-casting.invalid',
          },
        },
        structure_geofencing: { geofenceEnrolledUsers: [{ mobileDeviceId: 'private-mobile' }] },
        event: {
          rtsMobileDeviceId: { value: 'private-rts' },
          previousMobileDeviceId: 'private-previous',
          currentMobileDeviceId: 'private-current',
        },
      },
    },
    DEVICE_GRAPH: {
      connection: 'account',
      source: DATA_SOURCE.HOMEGRAPH,
      value: {
        googleHome: { names: { nameFromGoogleHome: 'private-camera' } },
        'cameraStream.streamHost': { text: 'private-graph.invalid' },
        properties: [{ name: 'streamHost', value: { text: 'private-wrapped.invalid' } }],
        online: true,
      },
    },
  };
  let before = structuredClone(raw);
  let changes = new Map(Object.entries(raw).map(([key, entry]) => [key, { fields: new Set(Object.keys(entry.value)) }]));
  let aliases = undefined;
  let removed = [
    'structureHushKey', 'faceName', 'nameFromGoogleHome',
    'streamHost', 'oculusHost', 'castingHost', 'cameraStream.streamHost',
  ];
  let identifier = /"(?:faceId|mobileDeviceId|previousMobileDeviceId|currentMobileDeviceId|value)": "(\*\*REDACTED_\d+\*\*)"/g;
  for (let delta of [undefined, changes]) {
    output.lines.length = 0;
    output.dump(raw, 'account', delta);
    let text = output.lines.join('\n');
    assert.doesNotMatch(text, /private-/);
    for (let field of removed) {
      assert.equal(text.includes('"' + field + '": "**REDACTED**"'), true, field);
    }
    let ids = [...text.matchAll(identifier)].map((match) => match[1]);
    assert.equal(new Set(ids).size, 5);
    aliases ??= ids;
    assert.deepEqual(ids, aliases);
    assert.match(text, /"online": true/);
    assert.deepEqual(output.warnings, []);
  }
  assert.deepEqual(raw, before);
});

test('Weave node identifiers are removed from full and delta dumps for both sources', () => {
  for (let source of [DATA_SOURCE.PROTOBUF, DATA_SOURCE.HOMEGRAPH]) {
    for (let value of ['1234567890123456789', 123456789012345, 1234567890123456789n, { value: '1234567890123456789' }]) {
      let flow = capture();
      let raw = {
        DEVICE_FIXTURE: {
          source,
          connection: 'account',
          value: {
            device_info: { weaveNodeId: value, typeName: 'thermostat' },
            weave_node_id: value,
            'device_info.weaveNodeId': value,
            traits: [{ name: 'device_info.weaveNodeId', value: { string: String(value) } }],
          },
        },
      };
      for (let delta of [undefined, new Map([['DEVICE_FIXTURE', { fields: new Set(Object.keys(raw.DEVICE_FIXTURE.value)) }]])]) {
        flow.lines.length = 0;
        flow.dump(raw, 'account', delta);
        let output = flow.lines.join('\n');
        assert.equal(output.includes('123456789012345'), false);
        assert.match(output, /"weaveNodeId": "\*\*REDACTED\*\*"/);
        assert.match(output, /"weave_node_id": "\*\*REDACTED\*\*"/);
        assert.match(output, /"device_info.weaveNodeId": "\*\*REDACTED\*\*"/);
        assert.match(output, /"value": "\*\*REDACTED\*\*"/);
        assert.match(output, /thermostat/);
        assert.deepEqual(flow.warnings, []);
      }
      assert.equal(raw.DEVICE_FIXTURE.value.device_info.weaveNodeId, value);
    }
  }
});

test('structure-mode enums remain readable while structure references and private fields stay redacted', () => {
  let output = capture();
  output.dump(
    {
      STRUCTURE_PRIVATEHOME: {
        connection: 'account',
        source: DATA_SOURCE.PROTOBUF,
        value: {
          structure_mode: {
            structureMode: 'STRUCTURE_MODE_HOME',
            activityAgnosticStructureMode: 'STRUCTURE_MODE_AWAY',
            structureModeReason: 'STRUCTURE_MODE_REASON_EXPLICIT_INTENT',
            actorMethod: 'STRUCTURE_MODE_ACTOR_METHOD_GOOGLE_HOME_APP',
            occupancy: { activity: 'ACTIVITY_ACTIVE', presence: 'PRESENCE_UNAVAILABLE' },
            resourceId: 'STRUCTURE_PRIVATEHOME',
            otherReference: 'STRUCTURE_MODE_PRIVATEHOME',
            access_token: 'STRUCTURE_MODE_HOME',
          },
        },
      },
    },
    'account',
  );
  let text = output.lines.join('\n');
  for (let state of [
    'STRUCTURE_MODE_HOME',
    'STRUCTURE_MODE_AWAY',
    'STRUCTURE_MODE_REASON_EXPLICIT_INTENT',
    'STRUCTURE_MODE_ACTOR_METHOD_GOOGLE_HOME_APP',
    'ACTIVITY_ACTIVE',
    'PRESENCE_UNAVAILABLE',
  ]) {
    assert.equal(text.includes(state), true, state);
  }
  assert.equal(text.includes('PRIVATEHOME'), false);
  assert.equal(text.includes('"access_token": "**REDACTED**"'), true);
  assert.deepEqual(output.warnings, []);
});

test('delta dumps select changed fields and keep aliases stable as resources are added', () => {
  let output = capture();
  let raw = {
    'device.SERIAL00000002': {
      connection: 'account',
      source: DATA_SOURCE.HOMEGRAPH,
      value: { serial_number: 'SERIAL00000002', temperature: 20, humidity: 40 },
    },
  };
  output.dump(raw, 'account');
  let alias = output.lines.join('\n').match(/"serial_number": "([^"]+)"/)[1];
  output.lines.length = 0;
  raw['device.SERIAL00000001'] = { connection: 'account', source: DATA_SOURCE.HOMEGRAPH, value: { serial_number: 'SERIAL00000001' } };
  output.dump(raw, 'account');
  assert.equal(output.lines.join('\n').includes('"device.' + alias + '"'), true);
  output.lines.length = 0;
  output.dump(raw, 'account', new Map([['device.SERIAL00000002', { fields: new Set(['temperature']) }]]));
  let text = output.lines.join('\n');
  assert.equal(text.includes('Changed support dump'), true);
  assert.equal(text.includes('"device.' + alias + '"'), true);
  assert.equal(text.includes('"temperature": 20'), true);
  assert.equal(text.includes('humidity'), false);
  assert.equal(text.includes('serial_number'), false);
  output.lines.length = 0;
  output.dump(raw, 'account', new Map());
  assert.deepEqual(output.lines, []);
});

test('network values, nested resource keys and wrapped identifiers are redacted', () => {
  let output = capture();
  output.dump(
    {
      DEVICE_MAIN000001: {
        connection: 'account',
        source: DATA_SOURCE.PROTOBUF,
        value: {
          wrapped: { resourceId: { value: 'PRIVATE000001' } },
          links: { 'device.NEST00000001': { peer: 'device.NEST00000001' } },
          unknown: ['192.0.2.1', '2001:db8::1', 'aa-bb-cc-dd-ee-ff', 'See https://private.invalid/image'],
          addresses: { '192.0.2.2': true, '1.2.3.4': true },
          firmwareVersion: '1.2.3.4',
          opaque: Buffer.from('Secret Binary'),
        },
      },
    },
    'account',
  );
  let text = output.lines.join('\n');
  for (let secret of [
    'MAIN000001',
    'PRIVATE000001',
    'NEST00000001',
    '192.0.2.',
    '2001:db8',
    'aa-bb-cc',
    'private.invalid',
    'Secret Binary',
  ]) {
    assert.equal(text.includes(secret), false, secret);
  }
  assert.equal(text.includes('1.2.3.4'), true);
  assert.deepEqual(output.warnings, []);
});

test('alias state belongs to each platform instance', () => {
  let first = capture();
  let second = capture();
  first.dump({ 'device.FIRST0000001': { connection: 'account', source: DATA_SOURCE.HOMEGRAPH, value: { online: true } } }, 'account');
  second.dump({ 'device.SECOND000001': { connection: 'account', source: DATA_SOURCE.HOMEGRAPH, value: { online: true } } }, 'account');
  assert.equal(first.lines.join('\n').includes('device.**REDACTED_1**'), true);
  assert.equal(second.lines.join('\n').includes('device.**REDACTED_1**'), true);
});

for (let failure of ['cycle', 'depth', 'nodes', 'string', 'output', 'identifiers', 'getter']) {
  test('unsafe ' + failure + ' data is omitted without raw logging', () => {
    let value = { access_token: 'Secret That Must Never Be Logged' };
    if (failure === 'cycle') {
      value.loop = value;
    } else if (failure === 'depth') {
      let item = value;
      for (let index = 0; index < 40; index++) {
        item.child = {};
        item = item.child;
      }
    } else if (failure === 'nodes') {
      value.items = Array.from({ length: 9000 }, () => 1);
    } else if (failure === 'string') {
      value.text = 'x'.repeat(5000);
    } else if (failure === 'output') {
      value.items = Array.from({ length: 100 }, () => 'x'.repeat(1000));
    } else if (failure === 'identifiers') {
      value.structureIds = Array.from({ length: 4200 }, (_, index) => 'IDENTIFIER_' + index);
    } else {
      Object.defineProperty(value, 'broken', {
        enumerable: true,
        get() {
          throw new Error('Secret Exception Text');
        },
      });
    }
    let output = capture();
    assert.doesNotThrow(() =>
      output.dump({ 'device.SERIAL00000001': { connection: 'account', source: DATA_SOURCE.HOMEGRAPH, value } }, 'account'),
    );
    assert.deepEqual(output.lines, []);
    assert.equal(output.warnings.length, 1);
    assert.equal(output.warnings[0].includes('Secret'), false);
  });
}

test('serialization cannot invoke a copied toJSON method that bypasses redaction', () => {
  let called = false;
  let output = capture();
  output.dump(
    {
      'device.SERIAL00000001': {
        connection: 'account',
        source: DATA_SOURCE.HOMEGRAPH,
        value: {
          settings: {
            token: 'Secret Token',
            toJSON: () => {
              called = true;
              return 'Secret Token';
            },
          },
        },
      },
    },
    'account',
  );
  assert.equal(called, false);
  assert.equal(output.lines.join('\n').includes('Secret Token'), false);
});

for (let delta of [false, true]) {
  test('large Protobuf startup dump splits resource traits without losing data; delta=' + delta, () => {
    let output = capture();
    let value = { access_token: 'PRIVATE_TOKEN', serialNumber: 'PRIVATE_SERIAL' };
    for (let index = 0; index < 80; index++) {
      value['trait_' + index] = { reading: index, payload: 'x'.repeat(1100) };
    }
    let raw = { DEVICE_PRIVATE_SERIAL: { connection: 'account', source: DATA_SOURCE.PROTOBUF, value } };
    let before = structuredClone(raw);
    output.dump(raw, 'account', delta === true ? new Map([['DEVICE_PRIVATE_SERIAL', { fields: new Set(Object.keys(value)) }]]) : undefined);
    let blocks = output.lines
      .join('\n')
      .match(/\{\n[\s\S]*?\n\}/g)
      .map((text) => {
        assert.ok(text.length <= 65536);
        return JSON.parse(text);
      });
    assert.ok(blocks.length > 1);
    let combined = Object.assign({}, ...blocks.map((block) => Object.values(block)[0]));
    for (let index = 0; index < 80; index++) {
      assert.deepEqual(combined['trait_' + index], value['trait_' + index]);
    }
    assert.equal(output.lines.join('\n').includes('PRIVATE_TOKEN'), false);
    assert.equal(output.lines.join('\n').includes('PRIVATE_SERIAL'), false);
    assert.deepEqual(output.warnings, []);
    assert.deepEqual(raw, before);
  });
}

test('node and output limits apply to blocks rather than the combined HomeGraph and Protobuf startup batch', () => {
  let output = capture();
  let raw = {};
  for (let index = 0; index < 40; index++) {
    raw['DEVICE_PRIVATE_' + index] = {
      connection: 'account',
      source: index % 2 === 0 ? DATA_SOURCE.HOMEGRAPH : DATA_SOURCE.PROTOBUF,
      value: { sample: index, readings: Array.from({ length: 300 }, (_, reading) => reading) },
    };
  }
  raw.DEVICE_OTHER = { connection: 'other', source: DATA_SOURCE.PROTOBUF, value: { wrongAccount: true } };
  output.dump(raw, 'account');
  let text = output.lines.join('\n');
  assert.ok(text.length > 65536);
  let blocks = text.match(/\{\n[\s\S]*?\n\}/g).map((block) => JSON.parse(block));
  assert.equal(blocks.length, 40);
  assert.equal(text.includes('wrongAccount'), false);
  assert.equal(text.includes('PRIVATE'), false);
  assert.deepEqual(output.warnings, []);
});

for (let stage of ['collection', 'serialization']) {
  test('unsafe resource during ' + stage + ' does not discard a healthy Protobuf device', () => {
    let output = capture();
    let bad =
      stage === 'collection'
        ? { readings: Array.from({ length: 9000 }, () => 1) }
        : { readings: Array.from({ length: 100 }, () => 'x'.repeat(1000)) };
    output.dump(
      {
        'topaz.PRIVATE_BAD': { connection: 'account', source: DATA_SOURCE.HOMEGRAPH, value: { access_token: 'SECRET', ...bad } },
        DEVICE_PRIVATE_GOOD: {
          connection: 'account',
          source: DATA_SOURCE.PROTOBUF,
          value: { wall_power: { present: true }, battery_voltage_bank0: {} },
        },
      },
      'account',
    );
    let text = output.lines.join('\n');
    assert.equal(text.includes('Protobuf API'), true);
    assert.equal(text.includes('wall_power'), true);
    assert.equal(text.includes('battery_voltage_bank0'), true);
    assert.equal(text.includes('SECRET'), false);
    assert.equal(text.includes('PRIVATE'), false);
    assert.equal(text.includes('topaz.'), false);
    assert.equal(output.warnings.length, 1);
  });
}

test('top-level resource keys remain private when output is split into fields', () => {
  let output = capture();
  output.dump(
    { DEVICE_PRIVATE: { connection: 'account', source: DATA_SOURCE.PROTOBUF, value: { DEVICE_OTHER_PRIVATE: { reading: 1 } } } },
    'account',
  );
  assert.equal(output.lines.join('\n').includes('PRIVATE'), false);
  assert.deepEqual(output.warnings, []);
});

test('HomeGraph legacy camera aliases remain redacted without REST bucket constants', () => {
  let output = capture();
  output.dump(
    {
      DEVICE_PRIVATE: {
        connection: 'account',
        source: DATA_SOURCE.HOMEGRAPH,
        value: {
          otherIds: { otherThirdPartyId: [{ idType: 'CAMERA', id: 'quartz.PRIVATE_CAMERA_ID' }] },
          reference: 'quartz.PRIVATE_CAMERA_ID',
          parent: 'structure.PRIVATE_HOME_ID',
          alarm: 'topaz.PRIVATE_ALARM_ID',
        },
      },
    },
    'account',
  );
  let text = output.lines.join('\n');
  for (let secret of ['PRIVATE', 'PRIVATE_CAMERA_ID', 'PRIVATE_HOME_ID', 'PRIVATE_ALARM_ID']) {
    assert.equal(text.includes(secret), false);
  }
  assert.equal(text.includes('"idType": "CAMERA"'), true);
  assert.equal(text.includes('quartz.'), true);
  assert.deepEqual(output.warnings, []);
});

test('HomeGraph Property names stay visible while values inherit their semantic privacy rules', () => {
  let output = capture();
  let raw = {
    DEVICE_FIXTURE: {
      connection: 'account',
      source: DATA_SOURCE.HOMEGRAPH,
      value: {
        googleHome: { displayName: 'Private Camera' },
        'attributes.cameraStream.deviceId': { text: 'PRIVATE_DEVICE_ID' },
        'attributes.cameraStream.serialNumber': { text: 'PRIVATE_SERIAL' },
        'attributes.cameraStream.access_token': { text: 'PRIVATE_TOKEN' },
        'cameraStream.settings': {
          properties: {
            properties: [
              { name: 'protocols', value: { array: { values: [{ text: 'nexustalk' }, { text: 'rtsp' }] } } },
              { name: 'limits', value: { properties: { properties: [{ name: 'minimum', value: { number: 3 } }] } } },
              { name: 'serialNumber', value: { text: 'PRIVATE_SERIAL' } },
              { name: 'name', value: { text: 'Private Bedroom' } },
              { name: 'cookie', value: { text: 'PRIVATE_COOKIE' } },
            ],
          },
        },
      },
    },
  };
  let before = structuredClone(raw);
  output.dump(raw, 'account');
  let text = output.lines.join('\n');
  for (let name of ['protocols', 'limits', 'minimum', 'serialNumber', 'name', 'cookie']) {
    assert.equal(text.includes('"name": "' + name + '"'), true, name);
  }
  assert.equal(text.includes('nexustalk'), true);
  assert.equal(text.includes('rtsp'), true);
  assert.equal(text.includes('"number": 3'), true);
  for (let secret of ['PRIVATE_DEVICE_ID', 'PRIVATE_SERIAL', 'PRIVATE_TOKEN', 'Private Camera', 'Private Bedroom', 'PRIVATE_COOKIE']) {
    assert.equal(text.includes(secret), false, secret);
  }
  assert.deepEqual(raw, before);
  assert.deepEqual(output.warnings, []);
});

test('HomeGraph headings follow native device and home references across full and changed dumps', () => {
  let flow = capture();
  let connection = 'private-account';
  let source = DATA_SOURCE.HOMEGRAPH;
  let device = 'private-google-uuid';
  let home = 'h123';
  let deviceKey = getResourceKey(connection, source, device);
  let homeKey = getResourceKey(connection, source, home, 'STRUCTURE');
  let raw = {
    [deviceKey]: {
      connection,
      source,
      kind: 'DEVICE',
      resourceId: device,
      value: {
        googleHome: { id: { googleUuid: device } },
        structureId: home,
        reference: 'cache/' + deviceKey,
        online: true,
        access_token: 'private-token',
      },
    },
    [homeKey]: { connection, source, kind: 'STRUCTURE', resourceId: home, value: { home: { uuid: home } } },
    foreign: { connection: 'other', source, kind: 'DEVICE', resourceId: device, value: { foreignReading: 123 } },
  };
  let before = structuredClone(raw);
  flow.dump(raw, connection);
  let output = flow.lines.join('\n');
  assert.doesNotMatch(output, /private-|h123|foreignReading/);
  let deviceAlias = output.match(/"googleUuid": "(\*\*REDACTED_\d+\*\*)"/)[1];
  let homeAlias = output.match(/"structureId": "(\*\*REDACTED_\d+\*\*)"/)[1];
  assert.notEqual(deviceAlias, homeAlias);
  assert.ok(output.includes('"DEVICE_' + deviceAlias + '": {'));
  assert.ok(output.includes('"reference": "cache/DEVICE_' + deviceAlias + '"'));
  assert.ok(output.includes('"STRUCTURE_' + homeAlias + '": {'));
  assert.ok(output.includes('"uuid": "' + homeAlias + '"'));
  flow.lines.length = 0;
  flow.dump(raw, connection, new Map([[deviceKey, { fields: new Set(['online']) }]]));
  let delta = flow.lines.join('\n');
  assert.ok(delta.includes('"DEVICE_' + deviceAlias + '": {'));
  assert.doesNotMatch(delta, /googleUuid|structureId|private-|foreignReading/);
  assert.deepEqual(raw, before);
});

test('Protobuf headings reuse HomeGraph PHX aliases without doubling native prefixes', () => {
  let flow = capture();
  let connection = 'account';
  let source = DATA_SOURCE.PROTOBUF;
  let device = 'DEVICE_PRIVATE_PHX';
  let home = 'STRUCTURE_PRIVATE_HOME';
  let raw = {
    [getResourceKey(connection, DATA_SOURCE.HOMEGRAPH, 'google-device')]: {
      connection,
      source: DATA_SOURCE.HOMEGRAPH,
      kind: 'DEVICE',
      resourceId: 'google-device',
      value: { otherIds: { otherThirdPartyId: [{ idType: 'PHX', id: device }] } },
    },
    [getResourceKey(connection, source, device)]: {
      connection,
      source,
      kind: 'DEVICE',
      resourceId: device,
      value: { device_info: { pairerId: { resourceId: home } } },
    },
    [getResourceKey(connection, source, home, 'STRUCTURE')]: {
      connection,
      source,
      kind: 'STRUCTURE',
      resourceId: home,
      value: { online: true },
    },
  };
  flow.dump(raw, connection);
  let output = flow.lines.join('\n');
  assert.doesNotMatch(output, /PRIVATE|google-device|DEVICE_DEVICE_|STRUCTURE_STRUCTURE_/);
  for (let reference of ['id', 'resourceId']) {
    let alias = output.split('"' + reference + '": "')[1].split('"')[0];
    assert.ok(output.includes('"' + alias + '": {'));
  }
});

test('scoped cache keys stay private and distinguish device and structure aliases across dumps', () => {
  let flow = capture();
  let raw = {};
  for (let kind of ['DEVICE', 'STRUCTURE']) {
    let key = getResourceKey('private-account', DATA_SOURCE.HOMEGRAPH, 'private-shared-id', kind);
    raw[key] = {
      connection: 'private-account',
      source: DATA_SOURCE.HOMEGRAPH,
      kind,
      resourceId: 'private-shared-id',
      value: { online: true },
    };
  }
  flow.dump(raw, 'private-account');
  let delta = new Map(Object.keys(raw).map((key) => [key, { fields: new Set(['online']) }]));
  flow.dump(raw, 'private-account', delta);
  let output = flow.lines.join('\n');
  assert.doesNotMatch(output, /private-account|private-shared-id/);
  assert.deepEqual(output.match(/(?:DEVICE|STRUCTURE)_\*\*REDACTED_\d+\*\*/g), [
    'DEVICE_**REDACTED_1**',
    'STRUCTURE_**REDACTED_1**',
    'DEVICE_**REDACTED_1**',
    'STRUCTURE_**REDACTED_1**',
  ]);
});

test('HomeGraph floodlight references are aliased even before the light resource has been discovered', () => {
  let flow = capture();
  flow.dump(
    {
      [getResourceKey('account', 'HomeGraph', 'camera')]: {
        source: DATA_SOURCE.HOMEGRAPH,
        connection: 'account',
        value: { floodlightId: 'private-light-target', 'onOff.onOff': { boolean: false } },
      },
    },
    'account',
  );
  let output = flow.lines.join('\n');
  assert.equal(output.includes('private-light-target'), false);
  assert.match(output, /floodlightId/);
  assert.match(output, /REDACTED/);
  assert.match(output, /false/);
});
