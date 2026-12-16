// Verify recovered Nest 5.89.0.4 field contracts with independently assembled wire bytes.
// These fixtures establish schema decoding, not backend availability or device support.
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { getProtoRoot, getProtoType } from '../src/protobuf.js';

let directory = fileURLToPath(new URL('../src/protobuf/', import.meta.url));
let rootPath = directory + 'root.proto';

// Build numeric tags and values without using the schema under test to encode them.
function varint(input) {
  let value = BigInt(input);
  let bytes = [];
  do {
    let byte = Number(value & 127n);
    value >>= 7n;
    bytes.push(byte | (value > 0n ? 128 : 0));
  } while (value > 0n);
  return Buffer.from(bytes);
}
function number(id, value) {
  return Buffer.concat([varint(id * 8), varint(value)]);
}
function message(id, bytes) {
  return Buffer.concat([varint(id * 8 + 2), varint(bytes.length), bytes]);
}
function decode(name, bytes, file = rootPath) {
  return getProtoType(file, name).decode(bytes).toJSON();
}

test('all existing proto files resolve independently, including schemas outside the runtime root', async () => {
  let files = (await readdir(directory, { recursive: true })).filter((file) => file.endsWith('.proto'));
  for (let file of files) {
    let root = getProtoRoot(directory + file);
    assert.notEqual(root, undefined, file);
    assert.doesNotThrow(() => root.resolveAll(), file);
  }
});

for (let [file, type, field, id] of [
  ['nest/trait/cellular.proto', 'nest.trait.cellular.CellularTrait.LteCellInformation', 'ecgi', 4],
  ['nest/trait/firmware.proto', 'nest.trait.firmware.SoftwareUpdateTrait.DownloadFailureEvent', 'bytesDownloaded', 32],
  ['weave/trait/schedule.proto', 'weave.trait.schedule.BasicUserSchedulesSettingsTrait.OfflineDeviceSyncSchedulesEvent', 'stateVersion', 3],
  ['weave/trait/telemetry/tunnel.proto',
    'weave.trait.telemetry.tunnel.TelemetryTunnelTrait.TelemetryTunnelStatsEvent', 'txBytesToService', 1],
  ['weave/trait/telemetry/tunnel.proto',
    'weave.trait.telemetry.tunnel.TelemetryTunnelTrait.TelemetryTunnelStatsEvent', 'rxBytesFromService', 2],
]) {
  test('uint64 field decodes varints within the runtime safe-integer range: ' + field, () => {
    let value = 9007199254740991n;
    assert.equal(decode(type, number(id, value), directory + file)[field], String(value));
  });
}

for (let [trait, field] of [['LoadingImageTrait', 'updateFrequency'], ['EffectiveHistoryLengthTrait', 'maxLength']]) {
  test('camera duration preserves seconds and nanos: ' + trait, () => {
    let bytes = message(1, Buffer.concat([number(1, 75), number(2, 500000000)]));
    assert.deepEqual(decode('nest.trait.product.camera.' + trait, bytes)[field], { seconds: '75', nanos: 500000000 });
  });
}

test('camera settings expose typed reasons while retaining consumed recording-state aliases', () => {
  assert.deepEqual(decode('nest.trait.product.camera.RecordingToggleSettingsTrait', Buffer.from('08011002', 'hex')), {
    targetCameraState: 'CAMERA_ON', changeModeReason: 'RECORDING_TOGGLE_REASON_USER',
  });
  let trigger = decode('nest.trait.product.camera.ObservationTriggerSettingsTrait.EventTrigger', Buffer.from('0a02080010021801', 'hex'));
  assert.deepEqual(trigger, { enabled: {}, reason: 'DISABLED_REASON_DEVICE_NOT_CAPABLE', editable: true });
  assert.equal(decode('nest.trait.product.camera.MediaQualitySettingsTrait', number(1, 3)).mediaQuality, 'MEDIA_QUALITY_BANDWIDTH_LOW');
});

test('camera activity-zone metadata preserves map-entry identity and distinguishes allowed from enabled', () => {
  let coordinate = Buffer.from('0d0000003f150000803e1801', 'hex'); // x=.5, y=.25, isMidPoint=true
  let properties = Buffer.concat([message(2, Buffer.from('Zone')), number(3, 2), message(4, coordinate), number(5, 12)]);
  let bytes = Buffer.concat([message(3, Buffer.concat([number(1, 12), message(2, properties)])), number(4, 1), number(5, 13)]);
  let result = decode('nest.trait.product.camera.ActivityZoneSettingsTrait', bytes);
  assert.equal(result.activityZonesAllowed, true);
  assert.equal(result.lastZoneKey, 13);
  assert.equal(result.activityZones[0].zoneIndex, 12);
  assert.equal(result.activityZones[0].zoneProperties.internalIndex, 2);
  assert.deepEqual(result.activityZones[0].zoneProperties.vertices, [{ x: 0.5, y: 0.25, isMidPoint: true }]);
});

test('camera history request filters and response completeness decode independently of detection times', () => {
  let request = Buffer.concat([number(3, 40), number(4, 1), message(5, Buffer.from([1, 8])), number(6, 1), number(7, 1)]);
  let result = decode('nest.trait.history.CameraObservationHistoryTrait.CameraObservationHistoryRequest', request);
  assert.equal(result.maximumSessions, 40);
  assert.equal(result.reverseOrder, true);
  assert.equal(result.eventType.length, 2);
  assert.equal(result.isObfuscated, true);
  assert.equal(result.disableFamiliarFaceData, true);
  let session = Buffer.concat([message(2, number(1, 100)), number(10, 2), message(11, number(1, 90)),
    message(12, number(1, 110)), number(14, 2)]);
  let response = decode('nest.trait.history.CameraObservationHistoryTrait.CameraObservationHistoryResponse',
    Buffer.concat([message(1, session), number(2, 1)]));
  assert.equal(response.moreSessionsAvailable, true);
  assert.equal(response.sessions[0].startTime.seconds, '100');
  assert.equal(response.sessions[0].eventPlaybackTime.seconds, '90');
  assert.equal(response.sessions[0].eventClimaxTime.seconds, '110');
  assert.equal(response.sessions[0].eventSourceType, 'EVENT_SOURCE_TYPE_CC2');
});

test('thermostat display, off-mode fan settings and auxiliary stage capability decode new fields', () => {
  let display = decode('nest.trait.hvac.DisplaySettingsTrait', Buffer.concat([number(13, 2), number(14, 65), number(15, 1)]));
  assert.deepEqual(display, { brightnessType: 'BRIGHTNESS_TYPE_MANUAL', brightness: 65, farsightHideCustomElements: true });
  assert.deepEqual(decode('nest.trait.hvac.FanControlSettingsTrait', Buffer.concat([number(16, 1), number(17, 1)])), {
    scheduleEnabledInOffMode: true, ventilationEnabledInOffMode: true,
  });
  assert.equal(decode('nest.trait.hvac.HvacEquipmentCapabilitiesTrait', number(21, 1)).hasStage2AuxHeat, true);
  assert.equal(decode('nest.trait.hvac.HvacControlTrait.HvacState', number(14, 1)).auxiliaryHeatStage2Active, true);
});

test('remote sensor maps preserve separate Matter identifiers and humidity selection', () => {
  let sensor = Buffer.concat([number(1, 1), number(2, 2), message(3, Buffer.from('sensor')), number(5, 123456789)]);
  let entry = Buffer.concat([number(1, 3), message(2, sensor)]);
  let result = decode('nest.trait.hvac.RemoteComfortSensingSettingsTrait', Buffer.concat([message(7, entry), message(11, number(1, 1))]));
  assert.equal(result.boundRcsSensors['3'].uniqueId, 'sensor');
  assert.equal(result.boundRcsSensors['3'].nodeId, '123456789');
  assert.equal(result.humiditySensorSelection.isThermostatSelected, true);
});

test('media initiator is a resource message and join failure has a dedicated field', () => {
  let request = decode('nest.trait.media.StreamManagementTrait.JoinStreamRequest', message(2, number(1, 123)));
  assert.equal(typeof request.initiator, 'object');
  let type = getProtoType(rootPath, 'nest.trait.media.StreamManagementTrait.JoinStreamResponse');
  assert.equal(type.fieldsById[4].name, 'failureReason');
  assert.equal(type.fieldsById[1].name, 'responseStatus');
});

for (let trait of ['RechargeableBatteryPowerSourceTrait', 'RechargeableBatteryPowerSourceExtensionTrait']) {
  test('rechargeable power distinguishes missing, charging and not charging: ' + trait, () => {
    let type = getProtoType(rootPath, 'weave.trait.power.' + trait);
    assert.equal(Object.hasOwn(type.decode(Buffer.alloc(0)), 'chargingState'), false);
    assert.equal(Object.hasOwn(type.decode(message(48, Buffer.alloc(0))).chargingState, 'isCharging'), false);
    for (let enabled of [false, true]) {
      let bytes = message(48, message(1, number(1, enabled === true ? 1 : 0)));
      let result = type.decode(bytes);
      assert.equal(typeof result.chargingState.isCharging, 'object');
      assert.equal(result.chargingState.isCharging.value, enabled);
    }
    let charge = Buffer.concat([
      message(1, number(1, 1)),
      Buffer.from('1a050d0000003f', 'hex'), // assessedChargingCurrent=.5
      message(4, number(1, 1)), number(5, 2), number(6, 2), number(7, 5), number(8, 2),
    ]);
    let result = type.decode(Buffer.concat([message(48, charge), number(49, 1)])).toJSON();
    assert.equal(result.chargingState.assessedChargingCurrent.value, 0.5);
    assert.equal(result.chargingState.protectionModeEnabled.value, true);
    assert.equal(result.chargingState.chargeIndicator, 'BATTERY_CHARGE_INDICATOR_LOW');
    assert.equal(result.chargingState.chargerChargeRateLimitation, 'BATTERY_CHARGER_CHARGE_RATE_LIMITATION_LIMITED');
    assert.equal(result.chargingState.temperatureChargeRateLimitation, 'BATTERY_TEMPERATURE_CHARGE_RATE_LIMITATION_STOPPED_COLD');
    assert.equal(result.chargingState.temperatureDrainIndicator, 'BATTERY_TEMPERATURE_DRAIN_INDICATOR_DRAIN_FAST_TEMPERATURE_COOL');
    assert.equal(result.batteryConnectionState, 'BATTERY_CONNECTION_STATE_CONNECTED');
  });
}

for (let [trait, event] of [
  ['RechargeableBatteryPowerSourceTrait', 'RechargeableBatteryChangedEvent'],
  ['RechargeableBatteryPowerSourceExtensionTrait', 'RechargeableBatteryChangedExtensionEvent'],
]) {
  test('rechargeable battery events use their own charging-state tags: ' + event, () => {
    let bytes = Buffer.concat([message(32, message(1, number(1, 1))), number(33, 2)]);
    let result = decode('weave.trait.power.' + trait + '.' + event, bytes);
    assert.equal(result.chargeState.isCharging.value, true);
    assert.equal(result.batteryConnectionState, 'BATTERY_CONNECTION_STATE_REMOVED');
  });
}

test('native history sessions retain multiple faces, tags and 64-bit zone IDs', () => {
  let faceA = message(1, Buffer.from('face-a'));
  let faceB = message(1, Buffer.from('face-b'));
  let zone = Buffer.concat([number(1, 4294967297n), message(2, Buffer.from('Door')), number(3, 2)]);
  let session = Buffer.concat([message(5, message(1, Buffer.from('tag'))), message(6, zone), message(7, faceA), message(7, faceB)]);
  let result = decode('nest.trait.history.CameraObservationHistoryTrait.CameraObservationHistoryResponse', message(1, session));
  assert.deepEqual(result.sessions[0].faces.map((face) => face.faceId), ['face-a', 'face-b']);
  assert.equal(result.sessions[0].eventTags[0].label, 'tag');
  assert.equal(result.sessions[0].zones[0].zoneId, '4294967297');
});

test('history doorbell event and native press event decode distinct payloads', () => {
  let chime = message(1, Buffer.from('chime'));
  let event = Buffer.concat([message(1, Buffer.from('session')), message(2, Buffer.from('track')), message(4, chime)]);
  assert.deepEqual(decode('nest.trait.history.CameraObservationHistoryTrait.DoorbellEvent', event), {
    sessionId: 'session', trackId: 'track', chimePlayed: { chimeFileAssetId: 'chime' },
  });
  let press = Buffer.concat([message(1, chime), message(2, Buffer.from('track')), message(3, number(1, 100))]);
  assert.deepEqual(decode('nest.trait.product.doorbell.DoorbellTrait.DoorbellPressedEvent', press), {
    chimePlayed: { chimeFileAssetId: 'chime' }, doorbellTrackId: 'track', doorbellPressedTime: { seconds: '100' },
  });
});

test('history snapshot and download requests use native field contracts', () => {
  let snapshot = Buffer.concat([message(1, Buffer.from('session')), message(2, Buffer.from('track'))]);
  assert.deepEqual(decode('nest.trait.history.CameraObservationHistoryTrait.GetSnapshotImageUrlRequest', snapshot), {
    sessionId: 'session', trackId: 'track',
  });
  let interval = Buffer.concat([message(1, number(1, 100)), message(2, number(1, 120))]);
  let download = Buffer.concat([message(1, Buffer.from('session')), number(2, 1), message(3, interval)]);
  assert.deepEqual(decode('nest.trait.history.CameraObservationHistoryTrait.GetDownloadRequest', download), {
    sessionId: 'session', format: 'DOWNLOAD_FORMAT_MP4',
    downloadInterval: { startTime: { seconds: '100' }, endTime: { seconds: '120' } },
  });
});
