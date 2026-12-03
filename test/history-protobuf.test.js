// Verify camera history field structures against independently assembled wire bytes.
// The thumbnail URL is synthetic; timestamp bytes come from the 2026-11-10 capture.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { getProtoType } from '../src/protobuf.js';

let schema = fileURLToPath(new URL('../src/protobuf/root.proto', import.meta.url));
let response = getProtoType(schema, 'nest.trait.history.CameraObservationHistoryTrait.CameraObservationHistoryResponse');

test('camera history decodes wrapped thumbnail URL and unidentified timestamp from fixed wire bytes', () => {
  // Response field 1 contains window fields 8 (URLs, with wrapped field 5) and 11 (timestamp).
  let payload = Buffer.from(
    '0a3542252a230a2168747470733a2f2f6578616d706c652e696e76616c69642f7468756d626e61696c5a0c089386c9d70610d79e8eaf01',
    'hex',
  );
  assert.deepEqual(response.decode(payload).toJSON(), {
    cameraEventWindow: {
      timeWindowUrls: { thumbnailUrl: { value: 'https://example.invalid/thumbnail' } },
      unknown11: { seconds: '1794261779', nanos: 367234903 },
    },
  });
});

test('camera history preserves legacy URLs and skips unidentified scalar fields', () => {
  // Window: URLs.snapshotUrl = "old", unknown field 9 = 4, unknown field 14 = 2.
  let payload = Buffer.from('0a0d42070a036f6c64120048047002', 'hex');
  assert.deepEqual(response.decode(payload).toJSON(), {
    cameraEventWindow: { timeWindowUrls: { snapshotUrl: 'old', clipUrl: {} } },
  });
  let window = response.lookupType('CameraEventTimeWindow');
  assert.equal(window.fieldsById[9], undefined);
  assert.equal(window.fieldsById[14], undefined);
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
              cameraEventWindow: {
                cameraEvent: [{ eventId: 'fixture-motion', ...timestamps, eventType: ['EVENT_MOTION', 'EVENT_PERSON'] }],
              },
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
              cameraEventWindow: {
                cameraEvent: [{ eventId: 'bad-start', startTime, endTime: { seconds: '1700000002' }, eventType: ['EVENT_MOTION'] }],
              },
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
