// Exercise Eve history enablement across cached accessory restoration with real HAP services.
// Runtime-local custom types model a restart without another history-enabled accessory.
import assert from 'node:assert/strict';
import test from 'node:test';
import hap from './helpers/homebridge-hap.js';
import HomeKitDevice from '../src/HomeKitDevice/HomeKitDevice.js';
import HomeKitHistory from '../src/HomeKitHistory/HomeKitHistory.js';

HomeKitDevice.PLUGIN_NAME = 'eve-history-lifecycle-test';
HomeKitDevice.PLATFORM_NAME = 'EveHistoryLifecycle';
HomeKitDevice.EVEHOME = HomeKitHistory;

function createRuntime() {
  return {
    ...hap,
    Service: class extends hap.Service {},
    Characteristic: class extends hap.Characteristic {},
    HAPStorage: { storage: () => ({ getItem: () => undefined, setItemSync() {} }) },
  };
}

for (let registered of [false, true]) {
  for (let enabled of [false, true]) {
    test('cached Eve history setup: registered=' + registered + ', enabled=' + enabled, async (context) => {
      let previous = createRuntime();
      let data = {
        serialNumber: 'EVE-' + registered + '-' + enabled,
        description: 'Switch', manufacturer: 'Example', model: 'Switch', softwareVersion: '1', eveHistory: enabled,
      };
      let uuid = HomeKitDevice.generateUUID(HomeKitDevice.PLUGIN_NAME, { hap: previous }, data.serialNumber);
      let original = new hap.Accessory(data.description, uuid);
      let control = original.addService(previous.Service.Switch, '', 1);
      let history = new HomeKitHistory(original, previous);
      history.linkToEveHome(control, {});
      let historyUUID = previous.Service.EveHomeHistory.UUID;
      let cached = hap.Accessory.deserialize(hap.Accessory.serialize(original));
      let runtime = registered === true ? previous : createRuntime();
      assert.equal(runtime.Service.EveHomeHistory !== undefined, registered);
      let restoredControl = cached.getServiceById(runtime.Service.Switch, 1);
      let device = new HomeKitDevice(cached, { version: 2.5, hap: runtime }, data);
      context.after(() => device.remove());
      device.onAdd = () => {
        device.addService(runtime.Service.Switch, '', 1, { history: {} });
      };

      assert.equal(await device.add({ enableHistory: enabled }), true);
      assert.equal(device.accessory, cached);
      assert.equal(device.accessory.UUID, uuid);
      assert.equal(cached.getServiceById(runtime.Service.Switch, 1), restoredControl);
      assert.equal(restoredControl.testCharacteristic(runtime.Characteristic.On), true);
      assert.equal(cached.services.some((service) => service.UUID === historyUUID), enabled);
      if (enabled === false) {
        assert.equal(restoredControl.characteristics.some((characteristic) => characteristic.UUID.startsWith('E863F1')), false);
      }
      assert.equal(device.historyService !== undefined, enabled);
      // Validate the same service representation used when HAP announces configuration changes.
      for (let [index, service] of cached.services.entries()) {
        service.iid = index + 1;
        for (let [characteristicIndex, characteristic] of service.characteristics.entries()) {
          characteristic.iid = 100 + index * 100 + characteristicIndex;
        }
        assert.doesNotThrow(() => service.internalHAPRepresentation());
      }
    });
  }
}
