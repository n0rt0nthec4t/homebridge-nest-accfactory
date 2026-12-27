// Exercise settings discovery from decoded cloud responses through account selection,
// device plugins and browser inventory. Only login, network I/O, timers and IPC are simulated.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createAccountSession, overrideKey } from '../homebridge-ui/public/accounts.js';
import { fixtures } from './helpers/discovery-fixtures.js';
import { importSource } from './helpers/import-source.js';
import * as ipc from './helpers/ui-server-boundary.js';

let boundary = new URL('./helpers/ui-server-boundary.js', import.meta.url).href;
let location = new URL('../homebridge-ui/server.js', import.meta.url);
let source = (await readFile(location, 'utf8'))
  .replace('\'@homebridge/plugin-ui-utils\'', JSON.stringify(boundary))
  .replace('\'node:timers\'', JSON.stringify(boundary))
  .replaceAll('\'../dist/', '\'../src/');
await importSource(location, source);
let { default: Session } = await import('../src/accounts/accountsession.js');
let { default: Transport } = await import('../src/api/grpctransport.js');

function traits(id, fields) {
  return Object.entries(fields).map(([traitLabel, values]) => ({
    traitId: { resourceId: id, traitLabel },
    stateTypes: ['CONFIRMED'],
    patch: { values },
  }));
}

async function inventory(context, useHomeGraph, options = {}) {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let started = undefined;
  context.mock.method(Session.prototype, 'connect', async function () {
    Object.assign(this.account, { authorised: true, token: 'private-token', oauth2: 'private-oauth' });
    started.resolve();
    return true;
  });
  let device = {
    id: { googleUuid: 'thermostat', thirdPartyId: { idType: 'nest-home-assistant-prod', id: 'private-id' } },
    type: 'action.devices.types.THERMOSTAT',
    displayName: 'Kitchen',
    hardware: { model: 'Nest Learning Thermostat (3rd gen)', softwareVersion: '6.5-14' },
  };
  let home = { uuid: 'home', name: 'House', devices: [device] };
  let graph = { homes: [home] };
  let page = {
    item: {
      itemRef: { associatedId: { value: 'thermostat' } },
      subitems: [
        { itemRef: { id: 238 }, subtitle: 'Model: NEST_THERMOSTAT_3_DISPLAY_WITH_HEAT_LINK.7<br/>Serial no.: THERMO123' },
        { subtitle: 'Connection: Wired and wireless<br/>Model: Amber-2.5<br/>Serial no.: HEATLINK123<br/>Software version: 2.1.2-1' },
      ],
    },
  };
  let states = { device: [{ uuid: { value: 'thermostat' }, category: [] }] };
  let fields = structuredClone(fixtures.find((entry) => entry.name === 'thermostat').value);
  fields.device_identity.serialNumber = 'THERMO123';
  fields.heat_link.heatLinkSerialNumber.value = 'HEATLINK123';
  options.prepare?.({ graph, home, device, page, states, fields });
  let calls = [];
  let preferencePages = [];
  context.mock.method(Transport.prototype, 'command', async (prefix, service, method, request) => {
    calls.push(method);
    if (method === 'GetUserPreferences') {
      preferencePages.push(...request.pageCode);
    }
    if (method === 'GetThermostatStatus') {
      return { status: 0, data: [{ thermostatStatus: options.status }] };
    }
    if (method === 'GetUserPreferences' && request.uuid.value === 'link') {
      return { status: 0, data: [{ item: { itemRef: { id: 238 }, subtitle: 'Serial no.: LINK456' } }] };
    }
    if (method === 'GetUserPreferences' && (options.failPage === true || request.uuid.value === options.failedId)) {
      throw new Error('private-failure');
    }
    return { status: 0, data: [structuredClone({ GetHomeGraph: graph, GetTraits: states, GetUserPreferences: page }[method])] };
  });
  let send = undefined;
  let stream = Promise.withResolvers();
  context.mock.method(Transport.prototype, 'observe', (prefix, service, method, request, receive) => {
    calls.push(method);
    let requested = new Set(request.traitTypeParams.map((entry) => entry.traitType));
    send = (traitStates) => receive({
      traitStates: traitStates.filter(({ traitId }) =>
        traitId.traitLabel !== 'hvac_equipment_capabilities' || requested.has('nest.trait.hvac.HvacEquipmentCapabilitiesTrait') === true,
      ),
    });
    return stream.promise;
  });
  let account = { name: 'Fixture', type: 'googlehome', refreshToken: 'private-refresh', useHomeGraph };
  let reply = undefined;
  let ui = createAccountSession({
    accounts: () => [account],
    deviceOverrides: () => options.devices ?? [],
    onChange() {},
    request: async (route, payload) => {
      assert.equal(route, '/accounts/discover');
      reply = await ipc.server.routes.get(route)(payload);
      return reply;
    },
  });
  let read = async () => {
    send = undefined;
    started = Promise.withResolvers();
    let pending = ui.discover(calls.length === 0);
    await Promise.race([started.promise, pending]);
    await setImmediate();
    if (useHomeGraph === false) {
      assert.equal(typeof send, 'function');
      let structure = traits('STRUCTURE_HOME', { structure_info: { name: home.name } });
      if (options.stream !== undefined) {
        await options.stream(send, fields, structure);
      } else {
        await send([...structure, ...traits('DEVICE_TEST', fields)]);
      }
    }
    context.mock.timers.tick(options.wait ?? 3000);
    await pending;

    assert.equal(reply.status, 'success');
    assert.doesNotMatch(JSON.stringify(reply), /private-/);
    assert.equal(calls[0], useHomeGraph === true ? 'GetHomeGraph' : 'Observe');
    return { ...ui.snapshot, reply, calls: [...calls], preferencePages: [...preferencePages] };
  };
  let initial = await read();
  if (options.refresh !== undefined) {
    options.refresh({ graph, page, fields });
    initial.refreshed = await read();
  }
  stream.resolve({ status: 0 });
  return initial;
}

for (let [name, status, boost] of [
  ['boost only', { deviceId: 'thermostat', hotWater: { hotWaterState: 3 } }, true],
  ['heating only', { deviceId: 'thermostat' }, false],
  ['unavailable', undefined, undefined],
  ['wrong device', { deviceId: 'other', hotWater: { hotWaterState: 3 } }, undefined],
  ['invalid state', { deviceId: 'thermostat', hotWater: {} }, undefined],
]) {
  test('HomeGraph Heat Link settings discovery: ' + name, async (context) => {
    let result = await inventory(context, true, { status });
    assert.equal(result.calls.filter((method) => method === 'GetThermostatStatus').length, 1);
    let hasHotWater = status?.deviceId === 'thermostat' && status.hotWater !== undefined;
    assert.deepEqual(result.preferencePages, hasHotWater === true ? [18, 247] : [18]);
    assert.equal(result.devices.has('THERMO123'), true);
    let link = result.devices.get('HEATLINK123');
    assert.equal(link.type, 'Heatlink');
    assert.equal(link.capabilities?.hotWaterBoost, boost);
    assert.equal(link.capabilities?.hotWaterTemperature, boost === undefined ? undefined : false);
    assert.doesNotMatch(JSON.stringify(result.reply), /thermostatStatus|hotWaterState|hotWaterPreferences/);
  });
}

for (let boost of [true, false]) {
  test('HomeGraph reads status for a wired Heat Link override: boost=' + boost, async (context) => {
    let result = await inventory(context, true, {
      devices: [{ serialNumber: ' thermo123 ', heatLinkSerialNumber: ' link123 ' }],
      prepare: ({ page }) => page.item.subitems.pop(),
      status: { deviceId: 'thermostat', ...(boost === true ? { hotWater: { hotWaterState: 3 } } : {}) },
    });
    assert.equal(result.calls.filter((method) => method === 'GetThermostatStatus').length, 1);
    assert.deepEqual(result.devices.get('LINK123').capabilities, {
      hotWaterBoost: boost,
      hotWaterTemperature: false,
    });
  });
}

for (let devices of [
  [{ serialNumber: 'OTHER', heatLinkSerialNumber: 'LINK123' }],
  [{ serialNumber: 'THERMO123', heatLinkSerialNumber: 'THERMO123' }],
  [{ serialNumber: 'THERMO123', heatLinkSerialNumber: '../invalid' }],
  [{ serialNumber: 'THERMO123', heatLinkSerialNumber: 'LINK123' }, { serialNumber: 'OTHER', heatLinkSerialNumber: 'LINK123' }],
]) {
  test('HomeGraph ignores an unrelated or invalid wired override: ' + JSON.stringify(devices), async (context) => {
    let result = await inventory(context, true, { devices, prepare: ({ page }) => page.item.subitems.pop() });
    assert.equal(result.reply.devices.some((device) => device.type === 'Heatlink'), false);
    assert.equal(result.devices.has('THERMO123'), true);
  });
}

for (let sameHome of [true, false]) {
  test('HomeGraph associates a separate Heat Link only within its home: ' + sameHome, async (context) => {
    let result = await inventory(context, true, {
      status: { deviceId: 'thermostat', hotWater: { hotWaterState: 3 } },
      prepare: ({ graph, home, page, states }) => {
        page.item.subitems.pop();
        let link = {
          id: { googleUuid: 'link', thirdPartyId: { idType: 'nest-home-assistant-prod' } },
          parentDevice: { googleUuid: 'thermostat' },
          type: 'action.devices.types.SENSOR',
          displayName: 'Upstairs',
          hardware: { model: 'Heat Link E' },
        };
        if (sameHome === true) {
          home.devices.push(link);
        } else {
          graph.homes.push({ uuid: 'other', name: 'Other', devices: [link] });
        }
        states.device.push({ uuid: { value: 'link' }, category: [] });
      },
    });
    assert.equal(result.devices.get('LINK456').capabilities?.hotWaterBoost, sameHome === true ? true : undefined);
  });
}

for (let [boost, temperature] of [[true, false], [false, true], [true, true], [false, false]]) {
  test('Protobuf Heat Link settings discovery: boost=' + boost + ', temperature=' + temperature, async (context) => {
    let result = await inventory(context, false, {
      prepare: ({ fields }) => {
        fields.hvac_equipment_capabilities = { hasStage1Heat: true };
        if (boost === true) {
          fields.hvac_equipment_capabilities.hasHotWaterControl = true;
        }
        if (temperature === true) {
          fields.hvac_equipment_capabilities.hasHotWaterTemperature = true;
        }
      },
    });
    assert.equal(result.devices.has('THERMO123'), true);
    let link = result.devices.get('HEATLINK123');
    assert.deepEqual(link.capabilities, { hotWaterBoost: boost, hotWaterTemperature: temperature });
  });
}

for (let useHomeGraph of [true, false]) {
  let api = useHomeGraph === true ? 'HomeGraph' : 'Protobuf';
  for (let devices of [[], [{ serialNumber: ' thermo123 ', exclude: true }], [{ serialNumber: 'OTHER' }]]) {
    test(api + ' discovers thermostat and Heat Link with override ' + (devices[0]?.serialNumber ?? 'absent'), async (context) => {
      let result = await inventory(context, useHomeGraph, { devices });
      assert.equal(result.devices.get('THERMO123')?.type, 'Thermostat');
      assert.equal(result.devices.get('HEATLINK123')?.type, 'Heatlink');
      assert.equal(result.devices.get('THERMO123').homeName, 'House');
      assert.equal(result.homes.has('HOUSE'), true);
      assert.equal(result.reply.discoveryStatus, useHomeGraph === true ? 'success' : 'partial');
      if (devices.length > 0) {
        assert.equal(result.devices.has(overrideKey(devices[0].serialNumber)), devices[0].serialNumber !== 'OTHER');
      }
    });
  }
}

for (let useHomeGraph of [true, false]) {
  let api = useHomeGraph === true ? 'HomeGraph' : 'Protobuf';
  test(api + ' retains the physical identity without a home name', async (context) => {
    let result = await inventory(context, useHomeGraph, { prepare: ({ home }) => delete home.name });
    assert.equal(result.homes.size, 0);
    assert.equal(result.devices.get('THERMO123')?.type, 'Thermostat');
    assert.equal(result.devices.get('THERMO123').homeName, undefined);
  });

  test(api + ' does not invent an identity from an override when the source omits the serial', async (context) => {
    let result = await inventory(context, useHomeGraph, {
      devices: [{ serialNumber: 'THERMO123' }],
      prepare: ({ page, fields }) => {
        delete fields.device_identity;
        page.item.subitems[0].subtitle = 'Model: NEST_THERMOSTAT_3_DISPLAY_WITH_HEAT_LINK.7';
      },
    });
    assert.equal(result.homes.has('HOUSE'), true);
    assert.equal(result.devices.has('THERMO123'), false);
  });
}

for (let [reason, prepare, reads] of [
  ['missing hardware model', ({ device }) => delete device.hardware, 0],
  ['unassigned thermostat', ({ graph, home }) => (graph.unassignedDevices = home.devices.splice(0)), 0],
  ['foreign provider', ({ device }) => (device.id.thirdPartyId.idType = 'other'), 0],
  ['foreign preferences', ({ page }) => (page.item.itemRef.associatedId.value = 'other'), 1],
  ['failed preferences', undefined, 1],
]) {
  test('HomeGraph preserves the home without a thermostat for ' + reason, async (context) => {
    let result = await inventory(context, true, { prepare, failPage: reason === 'failed preferences' });
    assert.equal(result.calls.filter((method) => method === 'GetUserPreferences').length, reads);
    assert.equal(result.homes.has('HOUSE'), true);
    assert.equal(result.devices.has('THERMO123'), false);
    assert.equal(result.devices.has('HEATLINK123'), false);
  });
}

test('HomeGraph associates a room-only thermostat with its own home across multiple homes', async (context) => {
  let result = await inventory(context, true, {
    prepare: ({ graph, home }) => {
      home.rooms = [{ uuid: 'room', name: 'Kitchen', devices: home.devices.splice(0) }];
      graph.homes.unshift({ uuid: 'other', name: 'Other', rooms: [{ uuid: 'room', name: 'Office' }] });
    },
  });
  assert.equal(result.homes.size, 2);
  assert.equal(result.devices.get('THERMO123').homeName, 'House');
  assert.equal(result.devices.get('THERMO123').name, 'Kitchen');
});

test('HomeGraph still reads physical identities when GetTraits returns no device records', async (context) => {
  let result = await inventory(context, true, { prepare: ({ states }) => delete states.device });
  assert.equal(result.reply.discoveryStatus, 'success');
  assert.equal(result.available, true);
  assert.equal(result.homes.has('HOUSE'), true);
  assert.equal(result.devices.has('THERMO123'), true);
  assert.equal(result.devices.has('HEATLINK123'), true);
});

test('Protobuf resolves a device before its home arrives and without a Heat Link identity', async (context) => {
  let result = await inventory(context, false, {
    stream: async (send, fields, structure) => {
      delete fields.heat_link;
      await send(traits('DEVICE_TEST', fields));
      context.mock.timers.tick(2000);
      await send(structure);
    },
  });
  assert.equal(result.devices.get('THERMO123').homeName, 'House');
  assert.equal(result.devices.has('HEATLINK123'), false);
});

for (let first of ['heartbeat', 'home', 'device']) {
  for (let delay of [2900, 3100]) {
    test('Protobuf thermostat identity arrives ' + delay + ' ms after initial ' + first, async (context) => {
      let result = await inventory(context, false, {
        stream: async (send, fields, structure) => {
          let identity = fields.device_identity;
          delete fields.device_identity;
          delete fields.heat_link;
          let device = traits('DEVICE_TEST', fields);
          await send(first === 'heartbeat' ? [] : first === 'home' ? structure : [...structure, ...device]);
          context.mock.timers.tick(delay);
          await send([...structure, ...device, ...traits('DEVICE_TEST', { device_identity: identity })]);
        },
      });
      assert.equal(result.reply.discoveryStatus, 'partial');
      assert.equal(result.devices.has('THERMO123'), delay < 3000);
      assert.equal(result.homes.has('HOUSE'), first !== 'heartbeat' || delay < 3000);
    });
  }
}

// A complete graph replaces the previous inventory. An unavailable settings
// page currently has the same effect on the UI as a physical device removal.
test('HomeGraph refresh drops the previous identity when the settings lookup fails', async (context) => {
  let options = { refresh: () => (options.failPage = true) };
  let result = await inventory(context, true, options);
  assert.equal(result.devices.has('THERMO123'), true);
  assert.equal(result.refreshed.reply.discoveryStatus, 'success');
  assert.equal(result.refreshed.homes.has('HOUSE'), true);
  assert.equal(result.refreshed.devices.has('THERMO123'), false);
});

test('HomeGraph refresh recovers a missing thermostat after preferences become available', async (context) => {
  let options = { failPage: true, refresh: () => (options.failPage = false) };
  let result = await inventory(context, true, options);
  assert.equal(result.devices.has('THERMO123'), false);
  assert.equal(result.refreshed.devices.get('THERMO123').type, 'Thermostat');
});

test('Protobuf partial refresh preserves an earlier thermostat when its serial is missing', async (context) => {
  let result = await inventory(context, false, { refresh: ({ fields }) => delete fields.device_identity });
  assert.equal(result.devices.has('THERMO123'), true);
  assert.equal(result.refreshed.reply.discoveryStatus, 'partial');
  assert.equal(
    result.refreshed.reply.devices.some((device) => device.serialNumber === 'THERMO123'),
    false,
  );
  assert.equal(result.refreshed.devices.has('THERMO123'), true);
});

test('Protobuf silent Observe times out independently of login', async (context) => {
  let result = await inventory(context, false, { stream: async () => {}, wait: 45000 });
  assert.equal(result.reply.discoveryStatus, 'timeout');
  assert.equal(result.available, false);
});

test('Protobuf ignores a foreign type even with a matching serial and valid home', async (context) => {
  let result = await inventory(context, false, {
    devices: [{ serialNumber: 'THERMO123' }],
    prepare: ({ fields }) => (fields.device_info.typeName = 'unknown'),
  });
  assert.equal(result.homes.has('HOUSE'), true);
  assert.equal(result.devices.has('THERMO123'), false);
});

test('HomeGraph can lose one thermostat while returning another in the same home', async (context) => {
  let result = await inventory(context, true, {
    failedId: 'second',
    prepare: ({ home, device, states }) => {
      let second = structuredClone(device);
      second.id.googleUuid = 'second';
      second.id.thirdPartyId.id = 'private-second';
      second.displayName = 'Office';
      home.devices.unshift(second);
      states.device.push({ uuid: { value: 'second' }, category: [] });
    },
  });
  assert.equal(result.calls.filter((method) => method === 'GetUserPreferences').length, 2);
  assert.equal(result.reply.discoveryStatus, 'success');
  assert.deepEqual(
    result.reply.devices.filter((device) => device.type === 'Thermostat').map((device) => device.name),
    ['Kitchen'],
  );
});

test('Protobuf keeps two thermostats in separate homes when a serial arrives before its type', async (context) => {
  let result = await inventory(context, false, {
    stream: async (send, fields, structure) => {
      await send([
        ...structure,
        ...traits('DEVICE_TEST', fields),
        ...traits('DEVICE_OTHER', { device_identity: { serialNumber: 'OTHER' } }),
      ]);
      context.mock.timers.tick(2000);
      await send([
        ...traits('STRUCTURE_OTHER', { structure_info: { name: 'Flat' } }),
        ...traits('DEVICE_OTHER', {
          label: { label: 'Office' },
          device_info: { typeName: 'nest.resource.NestLearningThermostat3v2Resource', pairerId: { resourceId: 'STRUCTURE_OTHER' } },
        }),
      ]);
    },
  });
  assert.equal(result.devices.get('THERMO123').homeName, 'House');
  assert.equal(result.devices.get('OTHER').homeName, 'Flat');
  assert.equal(result.devices.get('OTHER').name, 'Office');
});

test('Protobuf keeps a thermostat when its paired home is absent from the stream', async (context) => {
  let result = await inventory(context, false, { stream: (send, fields) => send(traits('DEVICE_TEST', fields)) });
  assert.equal(result.homes.size, 0);
  assert.equal(result.devices.get('THERMO123').type, 'Thermostat');
  assert.equal(result.devices.get('THERMO123').homeName, undefined);
});

// Compare the same physical devices before and after removal of the structure
// association. Keep a named home in the account to catch accidental reassignment.
for (let [type, cloudType, model] of [
  ['Camera', 'CAMERA', 'Nest Cam'],
  ['Doorbell', 'DOORBELL', 'Nest Doorbell'],
  ['FloodlightCamera', 'CAMERA', 'Nest Cam with Floodlight'],
  ['Protect', 'SMOKE_DETECTOR', 'Nest Protect'],
  ['Lock', 'LOCK', 'Nest x Yale Lock'],
  ['TemperatureSensor', 'SENSOR', 'Nest Temperature Sensor'],
  ['Heatlink', 'SENSOR', 'Heat Link E'],
  ['Thermostat', 'THERMOSTAT', 'Nest Learning Thermostat (3rd gen)'],
]) {
  test('HomeGraph skips technical information after unassignment for ' + type, async (context) => {
    let result = await inventory(context, true, {
      prepare: ({ home, device, page, states }) => {
        device.type = 'action.devices.types.' + cloudType;
        device.hardware.model = model;
        if (type !== 'Thermostat') {
          page.item.subitems = [{ itemRef: { id: 238 }, subtitle: 'Serial no.: SERIAL123' }];
        }
        if (type === 'FloodlightCamera') {
          home.devices.push({
            id: { googleUuid: 'light', thirdPartyId: { idType: 'nest-home-assistant-prod', id: 'private-light' } },
            type: 'action.devices.types.LIGHT',
          });
          states.device.push({ uuid: { value: 'light' }, category: [] });
          page.item.subitems.push({ itemRef: { id: 1118, associatedId: { value: 'light' } } });
        }
      },
      refresh: ({ graph }) => {
        graph.unassignedDevices = graph.homes[0].devices.splice(0);
      },
    });
    let serial = type === 'Thermostat' ? 'THERMO123' : 'SERIAL123';
    assert.equal(result.devices.get(serial)?.type, type);
    assert.equal(result.devices.get(serial).homeName, 'House');
    assert.equal(result.calls.includes('GetUserPreferences'), true);
    assert.deepEqual(result.refreshed.calls.slice(result.calls.length), ['GetHomeGraph', 'GetTraits']);
    assert.equal(result.refreshed.reply.discoveryStatus, 'success');
    assert.equal(result.refreshed.homes.has('HOUSE'), true);
    assert.equal(result.refreshed.devices.has(serial), false);
    assert.equal(result.refreshed.devices.has('HEATLINK123'), false);
  });
}

for (let fixture of [
  ...fixtures.filter((entry) => entry.name !== 'homeaway'),
  {
    type: 'TemperatureSensor',
    value: {
      device_info: { typeName: 'nest.resource.NestKryptoniteResource' },
      device_identity: { serialNumber: 'TEST' },
      label: { label: 'Kitchen' },
    },
  },
]) {
  test('Protobuf discovers ' + fixture.type + ' without a home or pairer', async (context) => {
    let fields = structuredClone(fixture.value);
    delete fields.device_info.pairerId;
    let result = await inventory(context, false, { stream: (send) => send(traits('DEVICE_TEST', fields)) });
    let serial = fixture.type === 'Heatlink' ? 'HEATLINK' : 'TEST';
    assert.equal(result.homes.size, 0);
    assert.equal(result.devices.get(serial)?.type, fixture.type);
    assert.equal(result.devices.get(serial).homeName, undefined);
  });
}

// Keep the thermostat and its settings page valid. Only the unrelated
// device's presence in the GetTraits reply changes across these cases.
for (let kind of ['missing', 'empty', 'offline', 'error']) {
  test('HomeGraph settings discovery with a second home trait record that is ' + kind, async (context) => {
    let result = await inventory(context, true, {
      devices: [{ serialNumber: 'THERMO123' }],
      prepare: ({ graph, device, states }) => {
        let other = structuredClone(device);
        other.id.googleUuid = 'other';
        other.id.thirdPartyId.id = 'private-other';
        other.type = 'action.devices.types.SENSOR';
        delete other.hardware;
        graph.homes.push({ uuid: 'second', name: 'Flat', devices: [other] });
        if (kind !== 'missing') {
          let trait =
            kind === 'offline' ? { name: 'online', value: { boolean: false } } : { name: 'error', value: { text: 'unavailable' } };
          states.device.push({
            uuid: { value: 'other' },
            category: kind === 'empty' ? [] : [{ name: 'deviceStatus', traits: [trait] }],
          });
        }
      },
    });
    assert.equal(result.calls.includes('GetUserPreferences'), true);
    assert.equal(result.reply.discoveryStatus, 'success');
    assert.equal(result.available, true);
    assert.equal(result.homes.size, 2);
    assert.equal(result.devices.has('THERMO123'), true);
    assert.equal(result.devices.has('HEATLINK123'), true);
  });
}
