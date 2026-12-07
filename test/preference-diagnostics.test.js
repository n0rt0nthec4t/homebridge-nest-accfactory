// Offline checks for the read-only preference harness and its diagnostic decoder.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import protobuf from 'protobufjs';
import {
  createPageCapture,
  createPushCapture,
  discoveredDevices,
  pageDifferences,
  preferenceSchema,
  main,
} from '../scripts/preference-diagnostics.mjs';

const target = { id: 'PRIVATE_DEVICE', home: 'PRIVATE_HOME' };

test('push details preserve mode changes while excluding identifiers and private text', () => {
  let capture = createPushCapture();
  let state = {
    uuid: { value: 'PRIVATE_DEVICE' },
    category: [
      {
        name: 'modes',
        traits: [
          {
            name: 'currentModeSetting',
            value: {
              properties: {
                properties: [
                  { name: 'brightness', value: { text: 'Medium' } },
                  { name: 'PRIVATE_SETTING_NAME', value: { text: 'PRIVATE_VALUE' } },
                  { name: 'nightlyPromise', value: { boolean: true } },
                ],
              },
            },
            token: 'FABRICATED_TOKEN',
          },
        ],
      },
      { name: 'deviceStatus', traits: [{ name: 'online', value: { boolean: true } }] },
      { name: 'authentication', traits: [{ name: 'token', value: { text: 'FABRICATED_TOKEN' } }] },
    ],
  };
  let original = structuredClone(state);
  let before = capture(state);
  assert.equal(before[0].traits[0].value.properties.properties[0].value.text, 'Medium');
  assert.equal(/PRIVATE_|FABRICATED_/.test(JSON.stringify(before)), false);
  assert.deepEqual(capture(state), before);
  state.category[0].traits[0].value.properties.properties[1].value.text = 'PRIVATE_CHANGED_VALUE';
  state.category[0].traits[0].value.properties.properties[2].value.boolean = false;
  assert.notDeepEqual(capture(state), before);
  assert.deepEqual(before[1], { name: 'deviceStatus', traits: [{ name: 'online', value: { boolean: true } }] });
  assert.equal(before.length, 2);
  assert.equal(original.category[0].traits[0].value.properties.properties[2].value.boolean, true);
});

test('push details bound deeply nested values', () => {
  let value = { number: 1 };
  for (let i = 0; i < 30; i++) {
    value = { properties: { properties: [{ name: 'value', value }] } };
  }
  let result = createPushCapture()({ category: [{ name: 'modes', traits: [{ name: 'currentModeSetting', value }] }] });
  assert.equal(JSON.stringify(result).includes('[limited]'), true);
});

test('diagnostic schema decodes selection variants and page links without changing production schema', async () => {
  let source = await fs.readFile(new URL('../src/protobuf/googlehome/foyer.proto', import.meta.url), 'utf8');
  let root = protobuf.parse(preferenceSchema(source)).root;
  root.addJSON(protobuf.common['google/protobuf/wrappers.proto'].nested);
  let type = root.lookupType('google.internal.home.foyer.v1.GetUserPreferencesResponse.PrefsItemSelected');
  for (let selected of [{ state: 1 }, { state: 0 }, { number: 60 }, { text: 'PRIVATE_VALUE' }]) {
    assert.deepEqual(type.decode(type.encode(selected).finish()).toJSON(), selected);
  }
  let item = root.lookupType('google.internal.home.foyer.v1.GetUserPreferencesResponse.PrefsItem');
  let input = {
    itemRef: { id: 2101 },
    selected: { state: 2 },
    type: 6,
    prefsPageLink: { pageCode: 198, uuid: { value: target.id }, structureId: target.home },
  };
  assert.deepEqual(item.decode(item.encode(input).finish()).toJSON(), input);
  assert.equal(source.includes('message Selected'), false);
  assert.throws(() => preferenceSchema('unsupported schema'));
});

test('capture compares Nightly Promise and motion selections across checkpoints', () => {
  let capture = createPageCapture();
  let snapshot = (state) =>
    capture(
      {
        item: {
          itemRef: { id: 170, associatedId: { value: target.id } },
          subitems: [2101, 554].map((id) => ({ itemRef: { id }, selected: { state } })),
        },
      },
      target,
    );
  let before = { 198: { status: 'ok', items: snapshot(2) } };
  let after = { 198: { status: 'ok', items: snapshot(1) } };
  let changes = pageDifferences(before, after);
  assert.equal(changes.length, 2);
  assert.deepEqual(
    changes.map((change) => change.after.id).sort((a, b) => a - b),
    [554, 2101],
  );
  assert.equal(
    changes.every((change) => change.before.selected.state === 2 && change.after.selected.state === 1),
    true,
  );
  assert.deepEqual(pageDifferences(after, after), []);
  assert.deepEqual(pageDifferences(before, { 198: { status: 'unavailable' } }), []);
});

test('capture redacts free text, URLs and identifiers while retaining safe humidity parameters', () => {
  let capture = createPageCapture();
  let raw = {
    item: {
      itemRef: { id: 441, associatedId: { value: target.id } },
      name: 'PRIVATE_ACCOUNT',
      subtitle: 'PRIVATE_TOKEN cookie=FABRICATED_COOKIE',
      selected: { text: 'PRIVATE_SELECTED' },
      appLink: 'googlehome://settings?type=dehumidifier&enabled=true&humidity_level=55&token=FABRICATED_TOKEN&device=PRIVATE_DEVICE',
      prefsPageLink: { pageCode: 210, structureId: target.home, uuid: { value: target.id } },
    },
  };
  let before = structuredClone(raw);
  let result = capture(raw, target);
  let serialized = JSON.stringify(result);
  assert.equal(serialized.includes('PRIVATE_'), false);
  assert.equal(serialized.includes('FABRICATED_'), false);
  assert.equal(serialized.includes('googlehome://'), false);
  assert.deepEqual(result.root.appLink, { alias: result.root.appLink.alias, type: 'dehumidifier', enabled: true, humidityLevel: 55 });
  assert.deepEqual(result.root.pageLink, { pageCode: 210, sameHome: true, sameDevice: true });
  assert.deepEqual(capture(raw, target), result);
  assert.deepEqual(raw, before);
  raw.item.subtitle = 'OTHER_PRIVATE_VALUE';
  assert.notEqual(capture(raw, target).root.subtitle, result.root.subtitle);
  raw.item.appLink = 'googlehome://settings?type=unknown&enabled=maybe&humidity_level=';
  let unknown = capture(raw, target).root.appLink;
  assert.deepEqual(Object.keys(unknown), ['alias']);
});

test('capture rejects wrong root ownership but preserves aliased related device references', () => {
  let capture = createPageCapture();
  assert.throws(() => capture({ item: { itemRef: { id: 170, associatedId: { value: 'OTHER' } } } }, target));
  let result = capture(
    {
      item: {
        itemRef: { id: 170 },
        subitems: [
          {
            itemRef: { id: 1826, associatedId: { value: 'RELATED_PRIVATE_SENSOR' } },
            prefsPageLink: { pageCode: 18, uuid: { value: 'RELATED_PRIVATE_SENSOR' }, structureId: 'OTHER_HOME' },
          },
        ],
      },
    },
    target,
  );
  let child = result['root/1826:0'];
  assert.equal(child.associatedId.startsWith('[redacted-'), true);
  assert.deepEqual(child.pageLink, { pageCode: 18, sameHome: false, sameDevice: false });
});

test('passcode subtrees and unrecognised response fields cannot enter reports', () => {
  let result = createPageCapture()(
    {
      item: {
        itemRef: { id: 170 },
        password: 'FABRICATED_PASSWORD',
        subitems: [
          { itemRef: { id: 1991 }, selected: { number: 1234 }, subitems: [{ itemRef: { id: 9999 }, selected: { number: 5678 } }] },
          { itemRef: { id: 2101 }, selected: { state: 1 } },
        ],
      },
    },
    target,
  );
  assert.deepEqual(Object.keys(result).sort(), ['root', 'root/2101:1']);
  assert.equal(JSON.stringify(result).includes('FABRICATED_PASSWORD'), false);
});

test('preference decoder bounds nesting and rejects oversized links', () => {
  let item = { itemRef: { id: 1 } };
  let root = item;
  for (let i = 0; i < 34; i++) {
    item.subitems = [{ itemRef: { id: 2 } }];
    item = item.subitems[0];
  }
  assert.throws(() => createPageCapture()({ item: root }, target));
  assert.throws(() => createPageCapture()({ item: { appLink: 'x'.repeat(8193) } }, target));
});

test('discovery ignores third-party devices and rejects conflicting home ownership', () => {
  let device = { id: { googleUuid: target.id, thirdPartyId: { idType: 'nest' } }, type: 'action.devices.types.THERMOSTAT' };
  let graph = {
    homes: [{ uuid: target.home, devices: [device, { id: { thirdPartyId: { idType: 'cast' } } }], rooms: [{ devices: [device] }] }],
  };
  assert.equal(discoveredDevices(graph).length, 1);
  graph.homes.push({ uuid: 'OTHER_HOME', devices: [device] });
  assert.throws(() => discoveredDevices(graph));
});

test('sparse room membership cannot erase full device names or types in either order', () => {
  let device = {
    id: { googleUuid: target.id, thirdPartyId: { idType: 'nest' } },
    type: 'action.devices.types.THERMOSTAT',
    displayName: 'Kitchen',
    hardware: { model: 'Nest Thermostat E' },
  };
  let sparse = { id: structuredClone(device.id) };
  for (let [first, second] of [
    [device, sparse],
    [sparse, device],
  ]) {
    let graph = { homes: [{ uuid: target.home, devices: [first], rooms: [{ devices: [second] }] }] };
    let original = structuredClone(graph);
    let result = discoveredDevices(graph);
    assert.equal(result.length, 1);
    assert.equal(result[0].device.displayName, 'Kitchen');
    assert.equal(result[0].device.type, 'action.devices.types.THERMOSTAT');
    assert.deepEqual(graph, original);
  }
});

test('CLI uses the built runtime and rejects an existing output file before authentication', async () => {
  let directory = await fs.mkdtemp(path.join(os.tmpdir(), 'preference-harness-test-'));
  try {
    await fs.mkdir(path.join(directory, 'src'));
    await fs.mkdir(path.join(directory, 'dist'));
    await fs.writeFile(path.join(directory, 'package.json'), '{"type":"module"}');
    await fs.writeFile(path.join(directory, 'src/accountsession.js'), 'import "./missing-shared-module.js";');
    await fs.writeFile(path.join(directory, 'dist/accountsession.js'), 'export default class Session { disconnect() {} }');
    for (let name of ['consts', 'credentials', 'protobuf']) {
      await fs.writeFile(
        path.join(directory, 'dist', name + '.js'),
        'export * from ' + JSON.stringify(new URL('../src/' + name + '.js', import.meta.url).href) + ';',
      );
    }
    await fs.writeFile(path.join(directory, 'dist/grpctransport.js'), 'export default class Transport {}');
    let config = path.join(directory, 'config.json');
    let output = path.join(directory, 'report.json');
    await fs.writeFile(config, JSON.stringify({ accounts: [{ type: 'googlehome', name: 'Fixture', refreshToken: 'FABRICATED_TOKEN' }] }));
    await fs.writeFile(output, 'existing report');
    await assert.rejects(main(['--plugin', directory, '--config', config, '--account', 'Fixture', '--output', output]), { code: 'EEXIST' });
    assert.equal(await fs.readFile(output, 'utf8'), 'existing report');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

for (let group of ['camera', 'floodlight', 'push']) {
  test('interactive CLI captures read-only checkpoints: ' + group, { timeout: 10000 }, async () => {
    let { spawn } = await import('node:child_process');
    let directory = await fs.mkdtemp(path.join(os.tmpdir(), 'preference-cli-test-'));
    let child = undefined;
    try {
      let base = path.join(directory, 'src');
      await fs.mkdir(path.join(base, 'protobuf/googlehome'), { recursive: true });
      if (group === 'push') {
        await fs.mkdir(path.join(base, 'api'));
        await fs.writeFile(
          path.join(base, 'api/homegraphpush.js'),
          'export default class Receiver { constructor(options) {this.options=options;} async connect() {' +
            'this.options.onStatus(true);this.options.onRefresh();' +
            'this.options.onNotification({payloadKinds:["gcm_realtime_message_proto"],eventFields:[6]});' +
            'this.options.onData({uuid:{value:"PRIVATE_DEVICE"},category:[{name:"modes",traits:[{value:"FABRICATED_SECRET"}]}]});' +
            '} disconnect() {} }',
        );
      }
      await fs.writeFile(path.join(directory, 'package.json'), '{"type":"module"}');
      for (let name of ['consts', 'credentials', 'protobuf']) {
        let location = new URL('../src/' + name + '.js', import.meta.url).href;
        await fs.writeFile(path.join(base, name + '.js'), 'export * from ' + JSON.stringify(location) + ';');
      }
      await fs.copyFile(
        new URL('../src/protobuf/googlehome/foyer.proto', import.meta.url),
        path.join(base, 'protobuf/googlehome/foyer.proto'),
      );
      await fs.writeFile(
        path.join(base, 'accountsession.js'),
        'export default class Session { account = {}; constructor(account) {' +
          'if(account.useHomeGraph !== true) throw Error("Missing HomeGraph scope"); } async connect() {' +
          'this.account = {authorised: true, oauth2: "FABRICATED_ACCESS"}; return true; } disconnect() {} }',
      );
      await fs.writeFile(
        path.join(base, 'grpctransport.js'),
        'export default class Transport { count = 0; release() {} async command(prefix, service, method, request) {' +
          'if(service === "StructuresService" && method === "GetHomeGraph") return {status:0,data:[{homes:[{uuid:"PRIVATE_HOME",devices:[' +
          '{id:{googleUuid:"PRIVATE_DEVICE",thirdPartyId:{idType:"nest"}},' +
          'type:"action.devices.types.CAMERA",displayName:"PRIVATE_CAMERA"}],' +
          'rooms:[{devices:[{id:{googleUuid:"PRIVATE_DEVICE",thirdPartyId:{idType:"nest"}}}]}]}]}]};' +
          'if(service !== "UsersService" || method !== "GetUserPreferences") throw Error("Unexpected write");' +
          'const expected = request.pageCode[0] === 96 ? "PRIVATE_FLOODLIGHT" : "PRIVATE_DEVICE";' +
          'if(request.uuid.value !== expected || request.structureId !== "PRIVATE_HOME") throw Error("Incorrect owner");' +
          'if(request.pageCode[0] === 25) return {status:0,data:[{item:{itemRef:{id:170,associatedId:{value:"PRIVATE_DEVICE"}},' +
          'subitems:[{itemRef:{id:1118,associatedId:{value:"PRIVATE_FLOODLIGHT"}}}]}}]};' +
          'if(request.pageCode[0] === 38) return {status:7,data:[]};' +
          'return {status:0,data:[{item:{itemRef:{id:554,associatedId:{value:expected}},' +
          'selected:{state:++this.count},subtitle:"FABRICATED_SECRET"}}]}; }}',
      );
      let config = path.join(directory, 'config.json');
      let output = path.join(directory, 'report.json');
      await fs.writeFile(
        config,
        JSON.stringify({
          platforms: [
            { platform: 'NestAccfactory', accounts: [{ type: 'GoogleHome', name: 'Fixture', refreshToken: 'FABRICATED_REFRESH' }] },
          ],
        }),
      );
      child = spawn(
        process.execPath,
        [
          fileURLToPath(new URL('../scripts/preference-diagnostics.mjs', import.meta.url)),
          '--plugin',
          directory,
          '--config',
          config,
          '--account',
          'Fixture',
          '--device',
          '1',
          '--pages',
          group === 'floodlight' ? '25,96' : '46,38',
          ...(group === 'push' ? ['--listen', '30'] : []),
          '--steps',
          '2',
          '--output',
          output,
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let terminal = '';
      let errors = '';
      let answered = 0;
      child.stdout.on('data', (data) => {
        terminal += data;
        let prompts = [...terminal.matchAll(/press Enter for (?:baseline|checkpoint \d+): /g)].length;
        if (prompts > answered) {
          child.stdin.write('\n');
          answered = prompts;
        }
      });
      child.stderr.on('data', (data) => {
        errors += data;
      });
      let code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      assert.equal(code, 0, errors);
      let text = await fs.readFile(output, 'utf8');
      let report = JSON.parse(text);
      assert.equal(report.complete, true);
      assert.equal(report.calls.length, group === 'floodlight' ? 6 : 5);
      assert.equal(
        report.calls.every((call) => ['StructuresService.GetHomeGraph', 'UsersService.GetUserPreferences'].includes(call.method)),
        true,
      );
      assert.equal(report.checkpoints.length, 2);
      if (group !== 'floodlight') {
        assert.equal(report.checkpoints[0].pages[38].status, 'unavailable');
        assert.equal(report.checkpoints[0].pages[38].reason, 'permission_denied');
      } else {
        assert.equal(report.target.pairedFloodlight, true);
        assert.equal(report.checkpoints[0].pages[96].status, 'ok');
      }
      assert.equal(report.checkpoints[1].changes.length, 1);
      assert.equal(report.checkpoints[1].changes[0].after.selected.state, 2);
      assert.equal(/PRIVATE_|FABRICATED_/.test(text), false);
      assert.equal((await fs.stat(output)).mode & 0o777, 0o600);
      assert.equal(terminal.includes('PRIVATE_CAMERA'), true);
      assert.equal(terminal.includes('FABRICATED_SECRET'), false);
      if (group === 'push') {
        assert.deepEqual(
          report.push.events.map((event) => event.kind),
          ['ready', 'refresh', 'notification', 'device-state'],
        );
        assert.deepEqual(report.push.events[2].eventFields, [6]);
      }
    } finally {
      child?.kill();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
}
