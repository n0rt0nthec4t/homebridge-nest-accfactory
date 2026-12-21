// Verify schema loading and fixed Foyer/history wire contracts.
// Fixture setup remains local to the contract it supports.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { getProtoRoot, getProtoType, getProtoTypes } from '../src/protobuf.js';
import { fileURLToPath } from 'node:url';

// protobuf fixtures and contracts.
{
  // Verify real schema parsing, cache isolation, invalid inputs and recovery after failed reads/lookups.

  async function fixture(
    context,
    contents = 'syntax = "proto3"; package fixture; message Sample { string label = 1; message Nested { int32 value = 1; } }',
  ) {
    let directory = await mkdtemp(path.join(tmpdir(), 'nest-protobuf-'));
    context.after(() => rm(directory, { recursive: true, force: true }));
    let file = path.join(directory, 'fixture.proto');
    await writeFile(file, contents);
    let warnings = [];
    return { file, warnings, log: { warn: (...args) => warnings.push(args) } };
  }
  for (let invalid of [undefined, null, '', ' ', 1, {}]) {
    test('protobuf rejects invalid path ' + JSON.stringify(invalid), () => {
      assert.equal(getProtoRoot(invalid), undefined);
      assert.equal(getProtoType(invalid, 'Sample'), undefined);
      assert.deepEqual(getProtoTypes(invalid), []);
    });
  }
  test('protobuf caches root, named and nested type identity by schema path', async (context) => {
    let { file, log, warnings } = await fixture(context);
    let root = getProtoRoot(file, log);
    assert.equal(getProtoRoot(file, log), root);
    let type = getProtoType(file, 'fixture.Sample', log);
    assert.equal(getProtoType(file, 'fixture.Sample', log), type);
    let types = getProtoTypes(file, log);
    assert.deepEqual(
      types.map((entry) => entry.fullName),
      ['.fixture.Sample', '.fixture.Sample.Nested'],
    );
    assert.equal(getProtoTypes(file, log), types);
    assert.equal(type.decode(type.encode({ label: 'round trip' }).finish()).label, 'round trip');
    assert.deepEqual(warnings, []);
  });
  test('protobuf missing and malformed files do not poison later successful loads', async (context) => {
    let { file, log, warnings } = await fixture(context, 'this is invalid protobuf');
    assert.equal(getProtoRoot(file + '.missing', log), undefined);
    assert.deepEqual(getProtoTypes(file + '.missing', log), []);
    assert.equal(getProtoRoot(file, log), undefined);
    assert.equal(getProtoType(file, 'fixture.Sample', log), undefined);
    await writeFile(file, 'syntax = "proto3"; package fixture; message Sample {}');
    assert.notEqual(getProtoRoot(file, log), undefined);
    assert.equal(getProtoTypes(file, log).length, 1);
    assert.ok(warnings.length >= 3);
  });
  test('protobuf validates type names and reports failed or unknown lookups', async (context) => {
    let { file, log, warnings } = await fixture(context);
    for (let name of [undefined, null, '', ' ', 1]) {
      assert.equal(getProtoType(file, name, log), undefined);
    }
    assert.equal(getProtoType(file, 'fixture.Missing', log), undefined);
    let root = getProtoRoot(file, log);
    context.mock.method(root, 'lookup', () => {
      throw new Error('Fixture lookup failed');
    });
    assert.equal(getProtoType(file, 'fixture.Uncached', log), undefined);
    assert.equal(warnings.length, 2);
    assert.equal(warnings[1].at(-1), 'Fixture lookup failed');
  });
  test('protobuf type traversal reports unexpected library failures instead of crashing startup', async (context) => {
    let { file, log, warnings } = await fixture(context);
    let root = getProtoRoot(file, log);
    let descriptor = Object.getOwnPropertyDescriptor(root, 'nestedArray');
    Object.defineProperty(root, 'nestedArray', {
      configurable: true,
      get() {
        throw new Error('Fixture traversal failed');
      },
    });
    try {
      assert.deepEqual(getProtoTypes(file, log), []);
      assert.equal(warnings.at(-1).at(-1), 'Fixture traversal failed');
    } finally {
      if (descriptor === undefined) {
        delete root.nestedArray;
      } else {
        Object.defineProperty(root, 'nestedArray', descriptor);
      }
    }
  });
}

test('Foyer JoinStream encodes high and quad-high resolution in field eight', () => {
  let schema = fileURLToPath(new URL('../src/protobuf/googlehome/foyer.proto', import.meta.url));
  let request = getProtoType(schema, 'google.internal.home.foyer.v1.JoinStreamRequest');
  for (let [requestedVideoResolution, value] of [['VIDEO_RESOLUTION_FULL_HIGH', 2], ['VIDEO_RESOLUTION_QUAD_HIGH', 3]]) {
    let offer = request.fromObject({ requestedVideoResolution });
    assert.deepEqual([...request.encode(offer).finish()], [0x40, value]);
  }
});

// foyer protobuf fixtures and contracts.
{
  // Verify Foyer metadata and identity against fixed bytes encoded with the independent
  // KapJI/ghome-foyer-api HomeGraph schema, retrieved 2026-11-09 (synthetic data, not a capture).
  // https://github.com/KapJI/ghome-foyer-api/blob/main/ghome_foyer_api/api.proto
  // The production schema must never generate these fixtures during the test.

  let schema = fileURLToPath(new URL('../src/protobuf/googlehome/foyer.proto', import.meta.url));
  let response = getProtoType(schema, 'google.internal.home.foyer.v1.GetHomeGraphResponse');
  let referencePayload = Buffer.from(
    [
      '08d20912e6020a08686f6d652d6f6e651208486f6d65204f6e653acf020a240a0d676f6f676c652d63616d6572611213',
      '0a046e657374120b6e6573742d63616d657261220c46726f6e742043616d657261321b616374696f6e2e646576696365',
      '732e74797065732e43414d4552413a0c43616d65726153747265616d3a0f4f626a656374446574656374696f6e820108',
      '4e6573742043616d82010643616d6572618a01190a06476f6f676c6512084e6573742043616d2205312e322e33920131',
      '120c46726f6e742043616d6572611a084e6573742043616d1a0643616d657261220546726f6e742208456e7472616e63',
      '65a2015e0a130a0d737570706f727473417564696f120220010a270a0b7265736f6c7574696f6e73121832160a091100',
      '00000000e090400a091100000000008086400a1e0a0764657461696c7312132a110a0f0a05636f64656312061a044832',
      '3634ba02170a150a0643414d455241120b6e6573742d63616d65726112330a08686f6d652d74776f1208486f6d652054',
      '776f3a1d0a110a0f676f6f676c652d646f6f7262656c6c2208446f6f7262656c6c',
    ].join(''),
    'hex',
  );

  test('typed thermostat read and push layouts decode fixed wire tags including defaults and unknown mode codes', () => {
    let prefix = 'google.internal.home.foyer.v1.';
    let read = getProtoType(schema, prefix + 'GetThermostatStatusResponse');
    // Fixed synthetic bytes from the independently recovered Foyer status layout.
    let snapshot = read
      .decode(Buffer.from('1202080122021001280130013a201a050d0000c4412a020102620178e20102083c82020a0806120208641a020878', 'hex'))
      .toJSON();
    assert.equal(snapshot.thermostatStatus.deviceId, 'x');
    assert.equal(snapshot.thermostatStatus.coolSetpointC.value, 24.5);
    assert.deepEqual(snapshot.thermostatStatus.availableModes, [1, 2]);
    assert.equal(snapshot.thermostatStatus.hotWater.hotWaterState, 6);
    let event = getProtoType(schema, prefix + 'RealtimeMessage').decode(Buffer.from('0a073a052001620178', 'hex')).event;
    assert.equal(event.thermostatState.mode, 1);
    assert.equal(event.thermostatState.deviceId, 'x');
    assert.equal(event.deviceState, null);
    let status = getProtoType(schema, prefix + 'ThermostatStatus');
    // Field 33 is a setpoint-type enum, not ThermostatMode: zero means Off.
    for (let normalMode of [0, 1, 2, 3]) {
      assert.equal(status.decode(Buffer.from([0x88, 0x02, normalMode])).toJSON().targetTemperatureSetPointType ?? 0, normalMode);
    }
    assert.equal(status.decode(Buffer.from('2063', 'hex')).toJSON().mode, 99);
    assert.deepEqual(status.decode(Buffer.from('0a00', 'hex')).toJSON().ambientTemperatureC, {});
    assert.deepEqual(
      getProtoType(schema, prefix + 'GetThermostatStatusRequest')
        .encode({ deviceId: 'x' })
        .finish(),
      Buffer.from('0a0178', 'hex'),
    );
  });

  test('reference Foyer bytes preserve multiple homes, camera IDs and device metadata', () => {
    let graph = response.decode(referencePayload).toJSON();
    assert.equal(Object.hasOwn(graph, 'responseTimestamp'), false);
    assert.deepEqual(
      graph.homes.map((home) => [home.uuid, home.name]),
      [
        ['home-one', 'Home One'],
        ['home-two', 'Home Two'],
      ],
    );
    let camera = graph.homes[0].devices[0];
    assert.deepEqual(camera.id, {
      googleUuid: 'google-camera',
      thirdPartyId: { idType: 'nest', id: 'nest-camera' },
    });
    assert.deepEqual(camera.otherIds, { otherThirdPartyId: [{ idType: 'CAMERA', id: 'nest-camera' }] });
    assert.equal(camera.displayName, 'Front Camera');
    assert.equal(camera.type, 'action.devices.types.CAMERA');
    assert.deepEqual(camera.traits, ['CameraStream', 'ObjectDetection']);
    assert.deepEqual(camera.hardware, { manufacturer: 'Google', model: 'Nest Cam', softwareVersion: '1.2.3' });
    assert.deepEqual(camera.names, {
      name: 'Front Camera',
      defaultNames: ['Nest Cam', 'Camera'],
      nicknames: ['Front', 'Entrance'],
    });
    assert.deepEqual(camera.attributes, {
      fields: {
        supportsAudio: { boolValue: true },
        resolutions: { listValue: { values: [{ numberValue: 1080 }, { numberValue: 720 }] } },
        details: { structValue: { fields: { codec: { stringValue: 'H264' } } } },
      },
    });
    assert.deepEqual(graph.homes[1].devices, [{ id: { googleUuid: 'google-doorbell' }, displayName: 'Doorbell' }]);
  });

  test('Foyer hardware metadata decodes the hardware-version field independently of software', () => {
    let hardware = getProtoType(schema, 'google.internal.home.foyer.v1.Device.Hardware');
    // Fixed wire bytes encode manufacturer, model, hardware and software in fields 1..4.
    // Keep this independent of the production encoder so a wrong tag cannot pass.
    let payload = Buffer.from('0a06476f6f676c6512084e6573742043616d1a04524556322205312e322e33', 'hex');
    assert.deepEqual(hardware.decode(payload).toJSON(), {
      manufacturer: 'Google',
      model: 'Nest Cam',
      hardwareVersion: 'REV2',
      softwareVersion: '1.2.3',
    });
  });

  test('identity-only Foyer replies remain usable without optional metadata', () => {
    let payload = Buffer.from('122b0a04686f6d653a230a0b0a09676f6f676c652d6964ba02130a110a0643414d45524112076e6573742d6964', 'hex');
    // An unknown future field remains skippable alongside the identity-only reply.
    let graph = response.decode(Buffer.concat([payload, Buffer.from([0x9a, 0x06, 0x01, 0xff])])).toJSON();
    assert.deepEqual(graph.homes, [
      {
        uuid: 'home',
        devices: [
          {
            id: { googleUuid: 'google-id' },
            otherIds: { otherThirdPartyId: [{ idType: 'CAMERA', id: 'nest-id' }] },
          },
        ],
      },
    ]);
  });

  test('Foyer read requests encode account and device routing with the verified tags', () => {
    let traits = getProtoType(schema, 'google.internal.home.foyer.v1.GetTraitsRequest');
    assert.equal(
      Buffer.from(traits.encode({ deviceIds: [{ uuid: 'a' }, { uuid: 'b' }] }).finish()).toString('hex'),
      '0a030a01610a030a0162',
    );
    let prefs = getProtoType(schema, 'google.internal.home.foyer.v1.GetUserPreferencesRequest');
    let encoded = prefs.encode({ structureId: 'h', pageCode: [18, 25], uuid: { value: 'd' } }).finish();
    assert.equal(Buffer.from(encoded).toString('hex'), '0a0168120212191a030a0164');
    // Pages without extra parameters omit field 5. Field 4 carries the same Android profile as the Foyer header.
    let read = prefs.fromObject({
      structureId: 'h',
      pageCode: [172],
      uuid: { value: 'd' },
      clientContext: { platform: 1, androidClientInfo: { appReleaseVersion: '1' } },
    });
    assert.equal(Buffer.from(prefs.encode(read).finish()).toString('hex'), '0a01681202ac011a030a0164220708011203120131');
    // Proto repeated numeric fields accept both packed and unpacked wire forms.
    assert.deepEqual(prefs.decode(Buffer.from('10121019', 'hex')).pageCode, [18, 25]);
  });

  test('Foyer preference reads preserve repeated parameters and their value tags', () => {
    let prefs = getProtoType(schema, 'google.internal.home.foyer.v1.GetUserPreferencesRequest');
    let otherParameters = [
      { key: 1, scalar: { boolValue: true } },
      { key: 2, data: 'AQI=' },
      { key: 3, alternate: { stringValue: 'x' } },
    ];
    let encoded = prefs.encode(prefs.fromObject({ otherParameters })).finish();
    assert.equal(Buffer.from(encoded).toString('hex'), '2a060801120220012a0608021a0201022a07080322031a0178');
    assert.deepEqual(prefs.decode(encoded).toJSON().otherParameters, otherParameters);
  });

  test('Foyer trait reads decode all scalar kinds, recursive values and category attributes', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.GetTraitsResponse');
    let payload = Buffer.from(
      [
        '0ab9010a080a0664657669636512ac010a1274656d706572617475726553657474696e67120a0a046e756c6c12020800',
        '12180a0b74656d70657261747572651209110000000000803640120e0a046d6f646512061a0468656174120d0a07656e',
        '61626c65641202200012200a0764657461696c7312152a130a110a0673746174757312071a057265616479121c0a0773',
        '616d706c65731211320f0a0220010a091100000000000000001a110a0f0a0971756572794f6e6c7912022001',
      ].join(''),
      'hex',
    );
    let decoded = type.decode(payload).toJSON();
    assert.equal(decoded.device[0].uuid.value, 'device');
    let category = decoded.device[0].category[0];
    assert.equal(category.name, 'temperatureSetting');
    assert.deepEqual(
      category.traits.map((trait) => trait.value),
      [
        { nullValue: 0 },
        { number: 22.5 },
        { text: 'heat' },
        { boolean: false },
        { properties: { properties: [{ name: 'status', value: { text: 'ready' } }] } },
        { array: { values: [{ boolean: true }, { number: 0 }] } },
      ],
    );
    assert.deepEqual(category.attributes, { properties: [{ name: 'queryOnly', value: { boolean: true } }] });
    assert.deepEqual(type.decode(Buffer.alloc(0)).toJSON(), {});
  });

  test('Foyer preferences decode recursive Technical Information pages without interpreting UI labels', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.GetUserPreferencesResponse');
    let payload = Buffer.from('0a1f321d0a0310ee011a04496e666f221053657269616c206e6f2e3a2046414b45', 'hex');
    assert.deepEqual(type.decode(payload).toJSON(), {
      item: [{ subitems: [{ itemRef: { id: 238 }, name: 'Info', subtitle: 'Serial no.: FAKE' }] }],
    });
    // Unknown future response fields must not prevent existing pages from decoding.
    let extended = Buffer.concat([payload, Buffer.from('980601', 'hex')]);
    assert.deepEqual(type.decode(extended).toJSON(), type.decode(payload).toJSON());
    assert.deepEqual(type.decode(Buffer.alloc(0)).toJSON(), {});
  });

  test('Foyer preference selections decode verified Nightly Promise wire states', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.GetUserPreferencesResponse');
    for (let state of [1, 2]) {
      let bytes = Buffer.from('0a090a0310b5101202080' + state, 'hex');
      assert.deepEqual(type.decode(bytes).toJSON(), { item: [{ itemRef: { id: 2101 }, selected: { state } }] });
    }
  });

  test('Foyer preferences retain multiple pages and explicit numeric selections', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.GetUserPreferencesResponse');
    let technical = Buffer.from('0a1f321d0a0310ee011a04496e666f221053657269616c206e6f2e3a2046414b45', 'hex');
    let volume = Buffer.from('0a090a0310930712021004', 'hex');
    assert.deepEqual(type.decode(Buffer.concat([technical, volume])).toJSON().item, [
      { subitems: [{ itemRef: { id: 238 }, name: 'Info', subtitle: 'Serial no.: FAKE' }] },
      { itemRef: { id: 915 }, selected: { number: 4 } },
    ]);
    assert.deepEqual(type.decode(Buffer.from('0a090a0310930712021000', 'hex')).toJSON().item[0].selected, { number: 0 });
    assert.deepEqual(type.decode(Buffer.from('0a070a031093071200', 'hex')).toJSON().item[0].selected, {});
    let selected = getProtoType(schema, 'google.internal.home.foyer.v1.GetUserPreferencesResponse.PrefsItemSelected');
    assert.match(selected.verify({ state: 1, number: 4 }), /multiple values/);
    assert.deepEqual(selected.decode(Buffer.from('1a0178', 'hex')).toJSON(), { text: 'x' });
    assert.deepEqual(selected.decode(Buffer.from('2200', 'hex')).toJSON(), { field4Proto: '' });
  });

  test('Foyer preference writes encode the page, device, item and selected-state fields', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.SetUserPreferencesRequest');
    let request = {
      structureId: 'home',
      pageCode: 198,
      deviceId: { uuid: 'protect' },
      updates: [{ itemRef: { id: 2101 }, selected: { state: 2 } }],
    };
    let expected = '0a04686f6d6512090a0310b5101202080220c6012a090a0770726f74656374';
    assert.equal(Buffer.from(type.encode(request).finish()).toString('hex'), expected);
    assert.deepEqual(type.decode(Buffer.from(expected, 'hex')).toJSON(), request);
  });

  test('Foyer sensor-selection writes encode repeated requests, routing, categories and string arrays', () => {
    let request = getProtoType(schema, 'google.internal.home.foyer.v1.UpdateTraitsRequest');
    let values = {
      request: [
        {
          deviceId: { uuid: 't', internalId: { source: 'nest' } },
          categories: [
            {
              name: 'temperatureSetting',
              traits: [
                {
                  name: 'activeThermostatTemperatureSensors',
                  value: { array: { values: [{ text: 's' }] } },
                },
              ],
            },
          ],
        },
      ],
    };
    let bytes = Buffer.from(
      [
        '0a520a0b0a017412060a046e65737412430a1274656d706572617475726553657474696e67122d0a22616374697665',
        '546865726d6f7374617454656d706572617475726553656e736f7273120732050a031a0173',
      ].join(''),
      'hex',
    );
    assert.equal(Buffer.from(request.encode(values).finish()).toString('hex'), bytes.toString('hex'));
    assert.deepEqual(request.decode(bytes).toJSON(), values);
    let response = getProtoType(schema, 'google.internal.home.foyer.v1.UpdateTraitsResponse');
    assert.deepEqual(
      response
        .decode(
          Buffer.from('0a310a030a0174122a0a0c646576696365537461747573121a0a056572726f7212111a0f696e76616c6964417267756d656e74', 'hex'),
        )
        .toJSON(),
      {
        device: [
          {
            uuid: { value: 't' },
            category: [
              {
                name: 'deviceStatus',
                traits: [
                  {
                    name: 'error',
                    value: { text: 'invalidArgument' },
                  },
                ],
              },
            ],
          },
        ],
      },
    );
  });

  test('Foyer thermostat energy commands encode the verified Celsius, mode and timer request fields', () => {
    for (let [name, values, hex] of [
      ['UpdateThermostatModeRequest', { deviceId: 't', mode: 'THERMOSTAT_MODE_COOL', hvacActor: 'HVAC_ACTOR_IOS' }, '0a017410021807'],
      [
        'UpdateTargetTemperatureRequest',
        { deviceId: 't', mode: 'THERMOSTAT_MODE_COOL', temperature: { value: 24.5 }, hvacActor: 'HVAC_ACTOR_IOS' },
        '0a017410021a050d0000c4412007',
      ],
      [
        'UpdateTargetTemperatureRangeRequest',
        { deviceId: 't', tempLow: { value: 20 }, tempHigh: { value: 26 }, hvacActor: 'HVAC_ACTOR_IOS' },
        '0a017412050d0000a0411a050d0000d0412007',
      ],
      ['UpdateThermostatFanModeRequest', { deviceId: 't', duration: { seconds: '900' } }, '0a01741203088407'],
    ]) {
      let type = getProtoType(schema, 'google.internal.home.foyer.v1.' + name);
      assert.equal(Buffer.from(type.encode(type.fromObject(values)).finish()).toString('hex'), hex);
      assert.deepEqual(type.decode(Buffer.from(hex, 'hex')).toJSON(), values);
    }
  });

  test('typed empty iOS context preserves client context bytes and oneof selection', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.ClientEnvironment');
    let values = { platform: 2, iosClientInfo: {} };
    let bytes = Buffer.from('08021a00', 'hex');
    assert.equal(Buffer.from(type.encode(type.fromObject(values)).finish()).toString('hex'), bytes.toString('hex'));
    let decoded = type.decode(bytes);
    assert.deepEqual(decoded.toJSON(), values);
    assert.equal(decoded.clientInfo, 'iosClientInfo');
    assert.equal(Object.hasOwn(decoded, 'androidClientInfo'), false);
    // Unused client metadata stays skippable inside the retained iOS envelope.
    assert.deepEqual(type.decode(Buffer.from('1a023000', 'hex')).iosClientInfo.toJSON(), {});
    assert.match(type.verify({ androidClientInfo: {}, iosClientInfo: {} }), /multiple values/);
  });

  test('timeline requests encode camera routing, start/end timestamps and strong reads with fixed tags', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.ListTimelinePeriodsRequest');
    let hex = '0a0c0a0163120208641a0308c80110011801';
    let values = {
      request: { deviceId: 'c', startTime: { seconds: '100' }, endTime: { seconds: '200' } },
      field2: 1,
      strongRead: true,
    };
    assert.deepEqual(type.decode(Buffer.from(hex, 'hex')).toJSON(), values);
    assert.equal(Buffer.from(type.encode(type.fromObject(values)).finish()).toString('hex'), hex);
  });

  // Fixed wire examples based on Google Home 4.43.13.2 generated message metadata.
  test('Foyer view intents preserve single-camera bytes and allow multiple targets', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.SendCameraViewIntentRequest');
    let request = ['a', 'b'].map((googleUuid) => ({ googleDeviceId: { googleUuid }, command: 'VIEW_INTENT_START' }));
    let bytes = Buffer.from('0a070a030a016110010a070a030a01621001', 'hex');
    assert.deepEqual(type.decode(bytes).toJSON(), { request });
    assert.deepEqual(type.encode(type.fromObject({ request: request.slice(0, 1) })).finish(), bytes.subarray(0, 9));
  });

  test('JoinStream separates playback and modification from resolution, extension and rejection', () => {
    let request = getProtoType(schema, 'google.internal.home.foyer.v1.JoinStreamRequest');
    let response = getProtoType(schema, 'google.internal.home.foyer.v1.JoinStreamResponse');
    for (let [initialPlaybackState, code] of [['INITIAL_PLAYBACK_STATE_PLAYING', 1], ['INITIAL_PLAYBACK_STATE_PAUSED', 2]]) {
      let offer = request.fromObject({ initialPlaybackState, requestedVideoResolution: 'VIDEO_RESOLUTION_QUAD_HIGH' });
      assert.deepEqual([...request.encode(offer).finish()], [0x40, 3, 0x48, code]);
    }
    assert.deepEqual(response.decode(Buffer.from('28013802400b', 'hex')).toJSON(), {
      streamExtensionStatus: 'STATUS_STREAM_EXTENDED',
      streamModificationStatus: 2,
      joinStreamStatus: 11,
    });
  });

  test('fan cancellation retains a present zero duration', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.UpdateThermostatFanModeRequest');
    let cancel = type.fromObject({ deviceId: 't', duration: { seconds: 0 } });
    assert.equal(Buffer.from(type.encode(cancel).finish()).toString('hex'), '0a01741200');
  });

  test('Foyer retains session summaries independently of individual tracks and unknown event codes', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.CameraSession');
    let session = type.decode(Buffer.from('0a0173220208642a02086932030a01743a05212223247f', 'hex'));
    assert.deepEqual(session.toJSON(), {
      sessionId: 's',
      startTime: { seconds: '100' },
      endTime: { seconds: '105' },
      tracks: [{ trackId: 't' }],
      eventTypes: [
        'EVENT_TYPE_RECORDING_SMOKE_ALARM',
        'EVENT_TYPE_RECORDING_CO_ALARM',
        'EVENT_TYPE_CAMERA_CONTEXTUAL_INTELLIGENCE',
        'EVENT_TYPE_SIREN',
        127,
      ],
    });
  });

  // Independently assembled timeline/session bytes, with the established track wire layout.
  for (let [variant, hex] of [
    ['recorded', '121f0a020864120208691a150a130a0173320e0a0174120208641a020869220108'],
    ['noVideo', '121f0a02086412020869221522130a0173320e0a0174120208641a020869220108'],
    ['unknown', '121f0a020864120208692a1522130a0173320e0a0174120208641a020869220108'],
  ]) {
    test('timeline ' + variant + ' periods decode embedded session tracks from fixed bytes', () => {
      let type = getProtoType(schema, 'google.internal.home.foyer.v1.ListTimelinePeriodsResponse');
      let period = type.decode(Buffer.from(hex, 'hex')).toJSON().periods[0];
      assert.deepEqual(period.startTime, { seconds: '100' });
      assert.deepEqual(period.endTime, { seconds: '105' });
      assert.equal(period[variant].session.sessionId, 's');
      assert.deepEqual(period[variant].session.tracks, [
        {
          trackId: 't',
          startTime: { seconds: '100' },
          endTime: { seconds: '105' },
          eventTypes: ['EVENT_TYPE_DOORBELL'],
        },
      ]);
    });
  }

  test('camera tracks retain fixed detection timestamps, event types and activity zones', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.CameraEventTrack');
    assert.deepEqual(type.decode(Buffer.from('0a0174120208641a0208692202010832030a017a', 'hex')).toJSON(), {
      trackId: 't',
      startTime: { seconds: '100' },
      endTime: { seconds: '105' },
      eventTypes: ['EVENT_TYPE_MOTION', 'EVENT_TYPE_DOORBELL'],
      activityZones: [{ zoneId: 'z' }],
    });
  });

  test('Foyer hot water requests preserve device routing and explicit cancellation', () => {
    for (let [name, value, hex] of [
      ['UpdateHotWaterBoostRequest', { deviceId: 't', duration: { seconds: '3600' } }, '0a0174120308901c'],
      ['UpdateHotWaterBoostRequest', { deviceId: 't', duration: { seconds: '0' } }, '0a01741200'],
    ]) {
      let type = getProtoType(schema, 'google.internal.home.foyer.v1.' + name);
      assert.equal(Buffer.from(type.encode(type.fromObject(value)).finish()).toString('hex'), hex);
      let decoded = type.decode(Buffer.from(hex, 'hex'));
      if (name === 'UpdateHotWaterBoostRequest' && value.duration.seconds === '0') {
        assert.deepEqual(decoded.toJSON(), { deviceId: 't', duration: {} });
        assert.equal(Number(decoded.duration.seconds), 0);
      } else {
        assert.deepEqual(decoded.toJSON(), value);
      }
    }
  });

  test('thermostat humidity requests preserve control type and explicit disable', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.SetHumidityRequest');
    let value = {
      hgsDeviceId: 't',
      humidityControlEnabled: true,
      humidityControlValue: 40,
      humidityType: 'HUMIDITY_TYPE_HUMIDIFIER',
    };
    let hex = '0a017410011d000020424801';
    assert.equal(Buffer.from(type.encode(type.fromObject(value)).finish()).toString('hex'), hex);
    assert.deepEqual(type.decode(Buffer.from(hex, 'hex')).toJSON(), value);
    let disabled = type.decode(Buffer.from('0a01741d00005c424802', 'hex'));
    assert.equal(disabled.humidityControlEnabled, false);
    assert.equal(disabled.humidityControlValue, 55);
    assert.equal(disabled.humidityType, 2);
  });

  test('preferences decode the thermostat settings app link at field 15', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.GetUserPreferencesResponse');
    assert.deepEqual(type.decode(Buffer.from('0a080a0310b9037a0178', 'hex')).toJSON(), {
      item: [{ itemRef: { id: 441 }, appLink: 'x' }],
    });
  });

  test('camera power preserves a disabled wrapper on the wire', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.UpdateCameraPropertyRequest');
    let bytes = type.encode(type.fromObject({ hgsDeviceId: 'c', properties: { streamingEnabled: { value: false } } })).finish();
    assert.equal(Buffer.from(bytes).toString('hex'), '0a01631a020a00');
    let decoded = type.decode(bytes);
    assert.ok(decoded.properties.streamingEnabled);
    assert.equal(decoded.properties.streamingEnabled.value, false);
  });

  test('Foyer weather fields decode fixed request and response wire payloads', () => {
    let request = getProtoType(schema, 'google.internal.home.foyer.v1.GetOutdoorWeatherInfoRequest');
    assert.deepEqual(request.decode(Buffer.from('0a0474657374150000803f1d00000040', 'hex')).toJSON(), {
      structureId: 'test',
      latitude: 1,
      longitude: 2,
    });
    let response = getProtoType(schema, 'google.internal.home.foyer.v1.GetOutdoorWeatherInfoResponse');
    assert.deepEqual(response.decode(Buffer.from('0a110a050d0000c0412208436c6f7564792121120a082a2206476f6f642121', 'hex')).toJSON(), {
      weather: { temperatureC: { value: 24 }, description: 'Cloudy!!' },
    });
  });

  test('Foyer device field 57 retains the parent UUID independently of its own identity', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.Device');
    assert.deepEqual(type.decode(Buffer.from('ca03080a06706172656e74', 'hex')).toJSON(), {
      parentDevice: { googleUuid: 'parent' },
    });
  });

  // Keep the runtime RPC contract explicit so unused research APIs stay out of the package.
  test('Foyer exposes only the RPCs used by the production clients', () => {
    let root = getProtoRoot(schema);
    let services = {
      StructuresService: ['GetHomeGraph', 'GetOutdoorWeatherInfo'],
      UsersService: ['GetUserPreferences', 'SetUserPreferences', 'AppSubscriptionUpdate'],
      HomeControlService: ['GetTraits', 'UpdateTraits'],
      EnergyService: [
        'GetThermostatStatus',
        'UpdateThermostatMode',
        'UpdateTargetTemperature',
        'UpdateTargetTemperatureRange',
        'UpdateThermostatFanMode',
        'UpdateHotWaterBoost',
        'SetHumidity',
      ],
      CameraService: ['UpdateCameraProperty', 'ListTimelinePeriods', 'SendCameraViewIntent', 'JoinStream', 'SendTalkback'],
      ClientOliveTokenService: ['GetOliveToken'],
    };
    let namespace = root.lookup('google.internal.home.foyer.v1');
    assert.deepEqual(
      namespace.nestedArray
        .filter((type) => type.methods !== undefined)
        .map((type) => type.name)
        .sort(),
      Object.keys(services).sort(),
    );
    for (let [name, methods] of Object.entries(services)) {
      let service = root.lookupService('google.internal.home.foyer.v1.' + name);
      assert.deepEqual(Object.keys(service.methods).sort(), [...methods].sort());
      for (let method of methods) {
        assert.equal(service.methods[method].resolve().resolvedRequestType.name, method + 'Request');
        assert.equal(service.methods[method].resolvedResponseType.name, method + 'Response');
      }
    }
  });

  test('Foyer camera join action status decodes field 8 independently of extension status', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.JoinStreamResponse');
    // Independent wire fixtures pin the field number and retain future rejection reasons.
    for (let [hex, status] of [
      ['2801400b', 11],
      ['40e707', 999],
      ['4000', 0],
      ['', 0],
    ]) {
      let decoded = type.decode(Buffer.from(hex, 'hex'));
      assert.equal(decoded.joinStreamStatus, status);
      if (hex.startsWith('28') === true) {
        assert.equal(decoded.toJSON().streamExtensionStatus, 'STATUS_STREAM_EXTENDED');
      }
    }
    assert.equal(Buffer.from(type.encode({ joinStreamStatus: 11 }).finish()).toString('hex'), '400b');
  });

  test('Foyer hot-water state names preserve the status wire codes', () => {
    let schema = fileURLToPath(new URL('../src/protobuf/googlehome/foyer.proto', import.meta.url));
    let prefix = 'google.internal.home.foyer.v1.';
    let states = getProtoType(schema, prefix + 'HotWaterState');
    assert.deepEqual(
      { ...states.values },
      {
        HOT_WATER_STATE_UNSPECIFIED: 0,
        HOT_WATER_STATE_OFFLINE: 1,
        HOT_WATER_STATE_OFF: 2,
        HOT_WATER_STATE_IDLE: 3,
        HOT_WATER_STATE_ECO: 4,
        HOT_WATER_STATE_HEATING: 5,
        HOT_WATER_STATE_BOOSTING: 6,
      },
    );
    let hotWater = getProtoType(schema, prefix + 'HotWater');
    for (let [wire, expected] of [
      ['0803', states.values.HOT_WATER_STATE_IDLE],
      ['0806', states.values.HOT_WATER_STATE_BOOSTING],
      ['0863', 99],
    ]) {
      let bytes = Buffer.from(wire, 'hex');
      assert.equal(hotWater.decode(bytes).toJSON().hotWaterState, expected);
      assert.deepEqual(hotWater.encode(hotWater.decode(bytes)).finish(), bytes);
    }
  });
  test('Foyer discovery and snapshot refresh requests preserve the used enum wire values', () => {
    let graph = getProtoType(schema, 'google.internal.home.foyer.v1.GetHomeGraphRequest');
    assert.deepEqual(graph.decode(Buffer.from('5203060708', 'hex')).toJSON().deviceTypesToUnhideArray, [
      'DEVICE_TYPE_ROOT_DEVICE',
      'DEVICE_TYPE_BRIDGED_NODE_DEVICE',
      'DEVICE_TYPE_DEVICE_GROUP',
    ]);
    let values = { requestId: 'r', deviceTypesToUnhideArray: [0, 1, 2, 3, 4, 5] };
    assert.equal(Buffer.from(graph.encode(values).finish()).toString('hex'), '1a01725206000102030405');
    let traits = getProtoType(schema, 'google.internal.home.foyer.v1.GetTraitsRequest');
    assert.equal(traits.decode(Buffer.from('181f', 'hex')).toJSON().reason, 'REASON_FETCH_CAMERA_BATTERY_STATUS');
    let request = { deviceIds: [{ uuid: 'c' }], reason: 'REASON_FETCH_CAMERA_STREAM_TRAIT' };
    assert.equal(Buffer.from(traits.encode(traits.fromObject(request)).finish()).toString('hex'), '0a030a01631811');
    assert.equal(traits.decode(Buffer.from('1863', 'hex')).reason, 99);
  });

  test('Foyer client header retains Android release context', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.ClientEnvironment');
    let values = { platform: 1, androidClientInfo: { appReleaseVersion: '4.41.28.1' } };
    let hex = '0801120b1209342e34312e32382e31';
    assert.equal(Buffer.from(type.encode(values).finish()).toString('hex'), hex);
    assert.deepEqual(type.decode(Buffer.from(hex, 'hex')).toJSON(), values);
  });

  test('Foyer structure location preserves coordinates and Home/Away address labels', () => {
    let type = getProtoType(schema, 'google.internal.home.foyer.v1.Address');
    // Fixed doubles and field tags; no production encoder generates this fixture.
    let hex = '121209000000000000f03f11000000000000004032035554433a081a0253542a024354';
    assert.deepEqual(type.decode(Buffer.from(hex, 'hex')).toJSON(), {
      coordinates: { latitude: 1, longitude: 2 },
      timezone: 'UTC',
      addressComponents: { state: 'ST', city: 'CT' },
    });
  });
}

// Sound capabilities and settings have different wire layouts in Nest 5.89.0.4.
// Fixed tags come from SoundTrigger, SoundTriggerSettings and the history EventType enum.
{
  let schema = fileURLToPath(new URL('../src/protobuf/root.proto', import.meta.url));
  let capabilities = getProtoType(schema, 'nest.trait.product.camera.ObservationTriggerCapabilitiesTrait');
  let settings = getProtoType(schema, 'nest.trait.product.camera.ObservationTriggerSettingsTrait');
  let sounds = [
    ['sound', 5, 1, 2, 'sound'],
    ['personTalking', 1, 2, 6, 'person-talking'],
    ['dogBarking', 2, 3, 7, 'dog-barking'],
    ['glassBreaking', 3, 4, 14, 'glass-break'],
    ['smokeAlarming', 4, 5, 11, 'smoke-alarm'],
    ['coAlarming', 6, 6, 12, 'co-alarm'],
  ];

  for (let [name, capabilityField, settingField] of sounds) {
    test('camera sound capability and settings retain distinct field positions for ' + name, () => {
      for (let value of [false, true]) {
        // Capabilities field 2 holds BoolValue fields; settings field 6 holds
        // EventTrigger messages, whose field 1 contains the enabled BoolValue.
        let capabilityWire = Buffer.from([0x12, 4, (capabilityField << 3) | 2, 2, 0x08, Number(value)]);
        let settingsWire = Buffer.from([0x32, 6, (settingField << 3) | 2, 4, 0x0a, 2, 0x08, Number(value)]);
        let capability = capabilities.decode(capabilityWire);
        let setting = settings.decode(settingsWire);
        assert.equal(capability.audioEventTypes[name].value, value);
        assert.equal(setting.globalSoundTriggerSettings[name].enabled.value, value);
        // Canonical proto3 JSON omits false scalar values, but retains their
        // wrapper message, distinguishing false from a missing setting.
        let wrapped = value === true ? { value: true } : {};
        assert.deepEqual(capability.toJSON(), { audioEventTypes: { [name]: wrapped } });
        assert.deepEqual(setting.toJSON(), { globalSoundTriggerSettings: { [name]: { enabled: wrapped } } });
      }
      // A present trigger with no value is not an explicitly disabled trigger.
      let missingValue = Buffer.from([0x32, 2, (settingField << 3) | 2, 0]);
      assert.deepEqual(settings.decode(missingValue).toJSON(), { globalSoundTriggerSettings: { [name]: {} } });
    });
  }

  test('camera sound schemas preserve absent capabilities and settings', () => {
    assert.deepEqual(capabilities.decode(Buffer.alloc(0)).toJSON(), {});
    assert.deepEqual(settings.decode(Buffer.alloc(0)).toJSON(), {});
  });

  test('camera sound history event IDs retain their existing public GET names', async (context) => {
    let { platformHarness } = await import('./helpers/platform-harness.js');
    let flow = await platformHarness(context);
    let response = getProtoType(schema, 'nest.trait.history.CameraObservationHistoryTrait.CameraObservationHistoryResponse');
    // One session with six tracks. Independently encode each track's ID, start,
    // end and packed event type, without deriving bytes from our schema.
    let tracks = sounds.flatMap((entry, index) => [
      0x22,
      14,
      0x0a,
      1,
      0x61 + index,
      0x12,
      2,
      0x08,
      100,
      0x1a,
      2,
      0x08,
      101,
      0x22,
      1,
      entry[3],
    ]);
    let decoded = response.decode(Buffer.from([0x0a, tracks.length, ...tracks])).toJSON();
    flow.connection.grpcTransport.command = async () => ({
      status: 0,
      data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: decoded } }] }],
    });
    let events = (await flow.device.get({ uuid: 'DEVICE_TEST', camera_events: true })).camera_events;
    assert.deepEqual(
      events.map((event) => [event.id, event.types, event.start_time, event.end_time]),
      sounds.map((entry, index) => [String.fromCharCode(0x61 + index), [entry[4]], 100000, 101000]),
    );
  });
}

// history protobuf fixtures and contracts.
{
  // Verify camera history field structures against independently assembled wire bytes.
  // The thumbnail URL is synthetic; timestamp bytes come from the 2026-11-10 capture.

  let schema = fileURLToPath(new URL('../src/protobuf/root.proto', import.meta.url));
  let response = getProtoType(schema, 'nest.trait.history.CameraObservationHistoryTrait.CameraObservationHistoryResponse');

  test('camera history preserves separate windows and refreshes detection ends through GET', async (context) => {
    let { platformHarness } = await import('./helpers/platform-harness.js');
    let flow = await platformHarness(context);
    let window = response.parent.lookupType('Session');
    let decoded = undefined;
    flow.connection.grpcTransport.command = async () => ({
      status: 0,
      data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: decoded } }] }],
    });
    for (let end of [102, 130]) {
      let windows = [
        {
          sessionId: 'first-window',
          startTime: { seconds: '98' },
          endTime: { seconds: String(end + 2) },
          eventTracks: [
            { trackId: 'motion', startTime: { seconds: '100' }, endTime: { seconds: String(end) }, eventType: ['EVENT_TYPE_MOTION'] },
          ],
        },
        {
          sessionId: 'second-window',
          startTime: { seconds: '108' },
          endTime: { seconds: '114' },
          eventTracks: [
            { trackId: 'person', startTime: { seconds: '110' }, endTime: { seconds: '112' }, eventType: ['EVENT_TYPE_PERSON'] },
          ],
        },
        { sessionId: 'empty-window' },
      ];
      // Assemble repeated field 1 occurrences independently of the response
      // schema, so a singular declaration cannot make this fixture pass.
      let wire = Buffer.concat(
        windows.map((entry) => {
          let bytes = window.encode(window.fromObject(entry)).finish();
          assert.ok(bytes.length < 128);
          return Buffer.concat([Buffer.from([0x0a, bytes.length]), bytes]);
        }),
      );
      decoded = response.decode(wire).toJSON();
      assert.deepEqual(decoded.sessions, windows);
      let events = (await flow.device.get({ uuid: 'DEVICE_TEST', camera_events: true })).camera_events;
      assert.deepEqual(
        events.map((event) => [event.id, event.start_time, event.end_time]),
        [
          ['person', 110000, 112000],
          ['motion', 100000, end * 1000],
        ],
      );
    }
  });

  test('camera history decodes wrapped thumbnail URL and playback timestamp from fixed wire bytes', () => {
    // Response field 1 contains window fields 8 (URLs, with wrapped field 5) and 11 (timestamp).
    let payload = Buffer.from(
      '0a3542252a230a2168747470733a2f2f6578616d706c652e696e76616c69642f7468756d626e61696c5a0c089386c9d70610d79e8eaf01',
      'hex',
    );
    assert.deepEqual(response.decode(payload).toJSON(), {
      sessions: [
        {
          cameraCapturedData: { eventClimaxSnapshotUrl: { value: 'https://example.invalid/thumbnail' } },
          eventPlaybackTime: { seconds: '1794261779', nanos: 367234903 },
        },
      ],
    });
  });

  test('camera history preserves legacy URLs and decodes native session and source metadata', () => {
    // Session: snapshotUrl="old", field 9 is a still image, field 14 is CC2.
    let payload = Buffer.from('0a0d42070a036f6c64120048047002', 'hex');
    assert.deepEqual(response.decode(payload).toJSON(), {
      sessions: [
        {
          cameraCapturedData: { snapshotUrl: 'old', clipUrl: {} },
          sessionType: 'SESSION_TYPE_STILL_IMAGE',
          eventSourceType: 'EVENT_SOURCE_TYPE_CC2',
        },
      ],
    });
    let window = response.parent.lookupType('Session');
    assert.equal(window.fieldsById[9].name, 'sessionType');
    assert.equal(window.fieldsById[14].name, 'eventSourceType');
  });

  // Exercise the public GET route with real decoded history and an isolated cloud
  // transport. Proto3 omits zero-valued timestamp components on the wire.
  for (let [label, timestamps, expected] of [
    [
      'whole-second start and fractional end',
      { startTime: { seconds: '1700000000' }, endTime: { seconds: '1700000002', nanos: 500000000 } },
      [1700000000000, 1700000002500],
    ],
    ['whole seconds', { startTime: { seconds: '1700000000' }, endTime: { seconds: '1700000002' } }, [1700000000000, 1700000002000]],
    [
      'fractional seconds',
      { startTime: { seconds: '1700000000', nanos: 123456789 }, endTime: { seconds: '1700000002', nanos: 500000000 } },
      [1700000000123.4568, 1700000002500],
    ],
    ['ongoing event', { startTime: { seconds: '1700000000' } }, [1700000000000, 1700000000000]],
  ]) {
    test('camera history normalises ' + label + ' to stable epoch milliseconds', async (context) => {
      let { platformHarness } = await import('./helpers/platform-harness.js');
      let flow = await platformHarness(context);
      let decoded = response
        .decode(
          response
            .encode(
              response.fromObject({
                sessions: [
                  {
                    eventTracks: [{ trackId: 'fixture-motion', ...timestamps, eventType: ['EVENT_TYPE_MOTION', 'EVENT_TYPE_PERSON'] }],
                  },
                ],
              }),
            )
            .finish(),
        )
        .toJSON();
      flow.connection.grpcTransport.command = async () => ({
        status: 0,
        data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: decoded } }] }],
      });
      let result = await flow.device.get({ uuid: 'DEVICE_TEST', camera_events: true });
      assert.equal(result.camera_events.length, 1);
      assert.deepEqual([result.camera_events[0].start_time, result.camera_events[0].end_time], expected);
      assert.equal(result.camera_events[0].playback_time, expected[0]);
      assert.deepEqual(result.camera_events[0].types, ['motion', 'person']);
    });
  }

  test('camera history query uses one clock sample across a seconds rollover', async (context) => {
    let { platformHarness } = await import('./helpers/platform-harness.js');
    let flow = await platformHarness(context);
    let request = undefined;
    flow.connection.grpcTransport.command = async (...args) => {
      request = args[3].resourceCommands[0].command.value;
      return { status: 0, data: [{ traitOperations: [{ progress: 'COMPLETE' }] }] };
    };
    let now = 1700000000999;
    context.mock.method(Date, 'now', () => now++);
    await flow.device.get({ uuid: 'DEVICE_TEST', camera_events: true });
    let millis = (value) => Number(value.seconds) * 1000 + value.nanos / 1e6;
    assert.equal(millis(request.queryEndTime), 1700000000999);
    assert.equal(millis(request.queryStartTime), 1699999985999);
    assert.equal(millis(request.queryEndTime) - millis(request.queryStartTime), 15000);
  });

  for (let startTime of [
    undefined,
    {},
    { seconds: '-1' },
    { seconds: '253402300800' },
    { seconds: '1700000000', nanos: -1 },
    { seconds: '1700000000', nanos: 1000000000 },
  ]) {
    test('camera history skips an invalid episode start: ' + JSON.stringify(startTime), async (context) => {
      let { platformHarness } = await import('./helpers/platform-harness.js');
      let flow = await platformHarness(context);
      let decoded = response
        .decode(
          response
            .encode(
              response.fromObject({
                sessions: [
                  {
                    eventTracks: [
                      { trackId: 'bad-start', startTime, endTime: { seconds: '1700000002' }, eventType: ['EVENT_TYPE_MOTION'] },
                    ],
                  },
                ],
              }),
            )
            .finish(),
        )
        .toJSON();
      flow.connection.grpcTransport.command = async () => ({
        status: 0,
        data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: decoded } }] }],
      });
      let result = await flow.device.get({ uuid: 'DEVICE_TEST', camera_events: true });
      assert.deepEqual(result.camera_events, [], 'an end time must not become the identity of a malformed episode');
    });
  }
}

test('thermostat unit request matches independently encoded client-context and selection fields', () => {
  let schema = fileURLToPath(new URL('../src/protobuf/googlehome/foyer.proto', import.meta.url));
  let type = getProtoType(schema, 'google.internal.home.foyer.v1.SetUserPreferencesRequest');
  let request = {
    structureId: 'home',
    updates: [
      { itemRef: { id: 276 }, selected: { state: 1 } },
      { itemRef: { id: 275 }, selected: { state: 2 } },
    ],
    clientContext: { platform: 1, android: { appVersion: '4.41.28.1' }, timeZone: 'Australia/Sydney' },
    pageCode: 18,
    deviceId: { uuid: 'thermostat' },
  };
  // Independent varint/length-delimited fixture, using the Foyer field numbers.
  let bytes = Buffer.from(
    '0a04686f6d6512090a031094021202080112090a03109302120208021a210801120b1209342e34312e32382e31' +
      '6a104175737472616c69612f5379646e657920122a0c0a0a746865726d6f73746174',
    'hex',
  );
  assert.deepEqual(type.decode(bytes).toJSON(), request);
  assert.deepEqual(Buffer.from(type.encode(type.fromObject(request)).finish()), bytes);
});

// Fixed field tags and enum values recovered from Nest Android 5.89.0.4.
{
  let schema = fileURLToPath(new URL('../src/protobuf/root.proto', import.meta.url));
  let traits = [
    ['RotateImageSettingsTrait', 'rotateImageDegrees', ['UNSPECIFIED', '0', '180'], 'ROTATE_IMAGE_DEGREES_'],
    ['NightVisionSettingsTrait', 'nightVisionMode', ['UNSPECIFIED', 'AUTO', 'ON', 'OFF'], 'NIGHT_VISION_MODE_'],
    ['StatusLEDSettingsTrait', 'statusLedBrightnessLevel', ['UNSPECIFIED', 'AUTO', 'LOW', 'HIGH'], 'STATUS_LED_BRIGHTNESS_LEVEL_'],
  ];

  for (let [name, field, values, prefix] of traits) {
    test('camera ' + name + ' decodes settings without inventing absent values', () => {
      let type = getProtoType(schema, 'nest.trait.product.camera.' + name);
      assert.equal(getProtoTypes(schema).includes(type), true);
      assert.deepEqual(type.decode(Buffer.alloc(0)).toJSON(), {});
      for (let [number, value] of values.entries()) {
        let decoded = type.decode(Buffer.from([0x08, number]));
        assert.equal(decoded[field], number);
        // Proto3 JSON omits the zero/unspecified enum value.
        assert.deepEqual(decoded.toJSON(), number === 0 ? {} : { [field]: prefix + value });
      }
      // Keep future enum values numeric instead of labelling them as a known mode.
      assert.deepEqual(type.decode(Buffer.from([0x08, 99])).toJSON(), { [field]: 99 });
    });
  }
}

// Independent wire contracts recovered from Nest Android 5.89.0.4.
{
  let schema = fileURLToPath(new URL('../src/protobuf/root.proto', import.meta.url));
  test('on/off state uses BoolValue while the command retains its scalar Boolean', () => {
    let state = getProtoType(schema, 'weave.trait.actuator.OnOffTrait');
    let command = getProtoType(schema, 'weave.trait.actuator.OnOffTrait.SetStateRequest');
    assert.deepEqual(state.decode(Buffer.alloc(0)).toJSON(), {});
    for (let flag of [0, 1]) {
      let decoded = state.decode(Buffer.from([0x0a, 2, 0x08, flag]));
      assert.equal(decoded.isOn.value, flag === 1);
      assert.deepEqual(decoded.toJSON(), { isOn: flag === 1 ? { value: true } : {} });
      assert.equal(command.decode(Buffer.from([0x08, flag])).on, flag === 1);
    }
    assert.equal(Buffer.from(command.encode({ on: true }).finish()).toString('hex'), '0801');
  });

  test('camera connection parameters retain stream, oculus and casting hosts for each used protocol', () => {
    let type = getProtoType(schema, 'nest.trait.product.camera.StreamingProtocolTrait');
    // Field 1/2/3 contain three one-character strings within each parameters message.
    let parameters = [0x0a, 1, 0x61, 0x12, 1, 0x62, 0x1a, 1, 0x63];
    let wire = Buffer.from([0x1a, 9, ...parameters, 0x32, 9, ...parameters, 0x3a, 9, ...parameters]);
    let expected = { streamHost: 'a', oculusHost: 'b', castingHost: 'c' };
    assert.deepEqual(type.decode(wire).toJSON(), {
      nexustalkConnectionParameters: expected,
      dashManifestBaseUrl: expected,
      hlsMasterPlaylistBaseUrl: expected,
    });
  });
}

{
  let schema = fileURLToPath(new URL('../src/protobuf/root.proto', import.meta.url));
  test('floodlight connectivity and physical LED states use separate wire enums', () => {
    let type = getProtoType(schema, 'google.trait.product.camera.FloodlightStateTrait');
    for (let [number, state] of [
      [1, 'ALIVE'],
      [2, 'NOT_DETECTED'],
      [3, 'COMMUNICATION_ERROR'],
    ]) {
      assert.deepEqual(type.decode(Buffer.from([0x08, number, 0x38, 2])).toJSON(), {
        state: 'FLOODLIGHT_STATE_' + state,
        physicalLedState: 'FLOODLIGHT_TRIGGER_STATE_ON',
      });
    }
    assert.deepEqual(type.decode(Buffer.from([0x38, 1])).toJSON(), { physicalLedState: 'FLOODLIGHT_TRIGGER_STATE_OFF' });
  });

  test('floodlight recording and live-view triggers have opposite On/Off numbering', () => {
    let type = getProtoType(schema, 'google.trait.product.camera.FloodlightSettingsTrait');
    assert.deepEqual(type.decode(Buffer.from([0x20, 1, 0x30, 1])).toJSON(), {
      liveviewTrigger: 'LIVEVIEW_TRIGGER_OFF',
      recordingTrigger: 'RECORDING_TRIGGER_ON',
    });
    assert.deepEqual(type.decode(Buffer.from([0x20, 2, 0x30, 2])).toJSON(), {
      liveviewTrigger: 'LIVEVIEW_TRIGGER_ON',
      recordingTrigger: 'RECORDING_TRIGGER_OFF',
    });
  });
}

{
  let schema = fileURLToPath(new URL('../src/protobuf/root.proto', import.meta.url));
  test('hot water operating state decodes independently of boiler activity', () => {
    let type = getProtoType(schema, 'nest.trait.hvac.HotWaterTrait');
    assert.deepEqual(type.decode(Buffer.alloc(0)).toJSON(), {});
    for (let [number, state] of [
      [1, 'OFF'],
      [2, 'SCHEDULE'],
      [3, 'BOOST'],
      [4, 'BACTERIA_PREVENTION'],
    ]) {
      // Field 3 is actual boiler activity; field 6 describes the operating mode.
      for (let active of [0, 1]) {
        let decoded = type.decode(Buffer.from([0x18, active, 0x30, number]));
        assert.equal(decoded.boilerActive, active === 1);
        assert.equal(decoded.toJSON().hotWaterState, 'HOT_WATER_STATE_' + state);
      }
    }
    assert.deepEqual(type.decode(Buffer.from([0x30, 99])).toJSON(), { hotWaterState: 99 });
  });

  test('hot water bacteria-prevention setting decodes field 5 without changing existing settings', () => {
    let type = getProtoType(schema, 'nest.trait.hvac.HotWaterSettingsTrait');
    assert.deepEqual(type.decode(Buffer.alloc(0)).toJSON(), {});
    for (let enabled of [0, 1]) {
      // Existing field 3 remains schedule; field 5 is a plain proto3 Boolean.
      let decoded = type.decode(Buffer.from([0x18, 1, 0x28, enabled]));
      assert.equal(decoded.mode, 1);
      assert.equal(decoded.bacteriaPreventionEnabled, enabled === 1);
      assert.deepEqual(
        decoded.toJSON(),
        enabled === 1 ? { mode: 'HOT_WATER_MODE_SCHEDULE', bacteriaPreventionEnabled: true } : { mode: 'HOT_WATER_MODE_SCHEDULE' },
      );
    }
  });
}

test('Protect wired LED setting decodes the independently verified Boolean field', () => {
  let schema = fileURLToPath(new URL('../src/protobuf/root.proto', import.meta.url));
  let type = getProtoType(schema, 'nest.trait.product.protect.WiredLEDSettingsTrait');
  assert.equal(getProtoTypes(schema).includes(type), true);
  assert.deepEqual(type.decode(Buffer.alloc(0)).toJSON(), {});
  assert.deepEqual(type.decode(Buffer.from([0x08, 1])).toJSON(), { wiredLedEnabled: true });
  assert.equal(type.decode(Buffer.from([0x08, 0])).wiredLedEnabled, false);
});

test('native history enums preserve established public event aliases', async (context) => {
  let { platformHarness } = await import('./helpers/platform-harness.js');
  let flow = await platformHarness(context);
  let aliases = [[4, 'face'], [5, 'unfamiliar-face'], [18, 'vehicle'], [19, 'face-other'],
    [23, 'animal'], [25, 'ctd'], [26, 'cmdt'], [33, 'unrecognized']];
  let tracks = aliases.flatMap(([code], index) => [
    0x22, 14, 0x0a, 1, 0x61 + index, 0x12, 2, 0x08, 100, 0x1a, 2, 0x08, 101, 0x22, 1, code,
  ]);
  // Eight 16-byte track fields occupy a 128-byte session, requiring a two-byte length.
  let wire = Buffer.from([0x0a, 0x80, 0x01, ...tracks]);
  let schema = fileURLToPath(new URL('../src/protobuf/root.proto', import.meta.url));
  let response = getProtoType(schema, 'nest.trait.history.CameraObservationHistoryTrait.CameraObservationHistoryResponse');
  flow.connection.grpcTransport.command = async () => ({
    status: 0, data: [{ traitOperations: [{ progress: 'COMPLETE', event: { event: response.decode(wire).toJSON() } }] }],
  });
  let events = (await flow.device.get({ uuid: 'DEVICE_TEST', camera_events: true })).camera_events;
  assert.deepEqual(events.map((event) => event.types), aliases.map(([, name]) => [name]));
});
