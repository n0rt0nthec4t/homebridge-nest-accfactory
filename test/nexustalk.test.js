// Drive the real NexusTalk parser/lifecycle with protobuf packets and a fake TLS socket.
import assert from 'node:assert/strict';
import { importSource } from './helpers/import-source.js';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import tls from 'node:tls';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import { sequenceParameterSet } from './helpers/h264-fixtures.js';
import { setImmediate } from 'node:timers/promises';
import { getProtoRoot, getProtoType } from '../src/protobuf.js';
import RTPMuxer from '../src/camera/rtpmuxer.js';
import GrpcTransport from '../src/api/grpctransport.js';
import { adts } from './helpers/aac-fixtures.js';
import { nexusPacket as packet, nexusSocket } from './helpers/nexustalk-fixtures.js';

let location = new URL('../src/camera/nexustalk.js', import.meta.url);
let source = await readFile(location, 'utf8');
// Schema loading can fail independently of TLS; keep real protobuf encoding for available types.
let schemaModule =
  'data:text/javascript,' +
  encodeURIComponent(
    'import { getProtoType as load } from ' +
      JSON.stringify(new URL('../src/protobuf.js', import.meta.url).href) +
      '; export const schema = { load }; export function getProtoType(...args) { return schema.load(...args); }',
  );
let { schema } = await import(schemaModule);
// Named timer imports otherwise retain the originals before per-test timer mocks activate.
let timerModule =
  'data:text/javascript,' +
  encodeURIComponent(
    'import timers from "node:timers"; ' +
      'export function setInterval(...args) { return timers.setInterval(...args); } ' +
      'export function clearInterval(...args) { return timers.clearInterval(...args); }',
  );
source = source
  .replace('from \'../protobuf.js\'', 'from ' + JSON.stringify(schemaModule))
  .replace('from \'node:timers\'', 'from ' + JSON.stringify(timerModule));
let { default: NexusTalk } = await importSource(location, source);
let root = getProtoRoot(fileURLToPath(new URL('../src/protobuf/nest/nexustalk.proto', import.meta.url)));

function setup(t, options = {}, onConnect) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 100000 });
  let sockets = [];
  let media = [];
  let active = true;
  t.mock.method(tls, 'connect', (settings, handshake) => {
    let socket = nexusSocket(settings, handshake);
    sockets.push(socket);
    onConnect?.(socket);
    return socket;
  });
  let transport = new NexusTalk({
    uuid: 'camera.test',
    host: 'camera.example',
    apiAccess: { token: 'test-token' },
    consumer: {
      active: () => active,
      // The consumer exercises the route supplied after the old socket closes.
      reconnect: (host) => transport.open({ host }),
      media: (item) =>
        media.push(
          item.nals === undefined ? item : { ...item, data: Buffer.concat(item.nals.flatMap((nal) => [Buffer.from([0, 0, 0, 1]), nal])) },
        ),
    },
    ...options,
  });
  t.after(async () => {
    active = false;
    await transport.close();
    await transport.shutdown();
    for (let socket of sockets) {
      socket.emit('close');
    }
  });
  return { transport, sockets, media };
}

async function open(context) {
  let opening = context.transport.open();
  context.sockets.at(-1).handshake();
  await opening;
  return context.sockets.at(-1);
}

function begin(socket) {
  socket.emit('data', packet(200));
  socket.emit(
    'data',
    packet(202, 'PlaybackBegin', {
      sessionId: 7,
      channels: [
        { channelId: 1, codec: 'H264', sampleRate: 90000, startTime: 100 },
        { channelId: 2, codec: 'AAC', sampleRate: 48000, startTime: 100.1 },
      ],
    }),
  );
}

test('NexusTalk opens only one socket and starts playback after complete authorisation', async (t) => {
  let context = setup(t);
  let socket = await open(context);
  await context.transport.open();
  assert.equal(context.sockets.length, 1);
  assert.equal(socket.writes[0][0], 100);
  let hello = root.lookupType('nest.nexustalk.v1.Hello').decode(socket.writes[1]);
  assert.equal(hello.uuid, 'test');
  assert.equal(root.lookupType('nest.nexustalk.v1.AuthoriseRequest').decode(hello.authoriseRequest).sessionToken, 'test-token');
  let ok = packet(200);
  socket.emit('data', ok.subarray(0, 2));
  assert.equal(socket.writes.length, 2);
  socket.emit('data', ok.subarray(2));
  assert.equal(socket.writes[2][0], 103);
  t.mock.timers.tick(15000);
  assert.equal(socket.writes.at(-2)[0], 1);
  await context.transport.close();
  let count = socket.writes.length;
  t.mock.timers.tick(30000);
  assert.equal(socket.writes.length, count);
});

test('NexusTalk decodes fragmented and coalesced playback packets with source timestamps', async (t) => {
  let context = setup(t);
  let socket = await open(context);
  begin(socket);
  let audio = packet(205, 'PlaybackPacket', { channelId: 2, timestampDelta: 480, payload: Buffer.from([1, 2]) });
  for (let byte of audio) {
    socket.emit('data', Buffer.from([byte]));
  }
  assert.equal(context.media.length, 1);
  assert.equal(context.media[0].timestamp, 100100);
  let next = packet(204, 'PlaybackPacket', { channelId: 2, timestampDelta: 960, payload: Buffer.from([3]) });
  let negative = packet(204, 'PlaybackPacket', { channelId: 2, timestampDelta: -480, payload: Buffer.from([4]) });
  socket.emit('data', Buffer.concat([next, negative]));
  assert.deepEqual(
    context.media.map((item) => item.timestamp),
    [100100, 100120, 100110],
  );
  assert.deepEqual(context.media[0].data, Buffer.from([1, 2]));
});

for (let resume of ['paused', 'continuous', 'caught up']) {
  test('NexusTalk audio interruption with clock ' + resume, async (context) => {
    let flow = setup(context);
    let socket = await open(flow);
    begin(socket);
    let video = (timestampDelta) =>
      socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, timestampDelta, payload: Buffer.from([0x65, 1]) }));
    let audio = (timestampDelta) =>
      socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 2, timestampDelta, payload: adts(Buffer.from([0x21, 1])) }));
    video(0);
    context.mock.timers.tick(100);
    audio(0);
    for (let index = 0; index < 20; index++) {
      context.mock.timers.tick(100);
      video(index === 0 ? 18000 : 9000);
    }
    audio(resume === 'continuous' ? 96000 : 1024);
    for (let index = 1; index <= 12; index++) {
      context.mock.timers.tick(1024 / 48);
      video(1920);
      audio(resume === 'caught up' && index === 1 ? 96000 : 1024);
    }
    let frames = flow.media.filter((item) => item.type === 'audio');
    assert.equal(flow.sockets.length, 1);
    assert.ok(Math.abs(frames.at(-1).timestamp - 102356) < 1, frames.at(-1).timestamp);
    assert.ok(Math.abs(frames.at(-1).timestamp - frames.at(-2).timestamp - 1024 / 48) < 0.001);
  });
}

test('NexusTalk grows its packet buffer and recovers after oversized framing', async (t) => {
  let context = setup(t);
  let socket = await open(context);
  begin(socket);
  let payload = Buffer.alloc(300000, 1);
  socket.emit('data', packet(205, 'PlaybackPacket', { channelId: 2, payload }));
  assert.deepEqual(context.media[0].data, payload);
  let invalid = Buffer.alloc(5);
  invalid[0] = 205;
  invalid.writeUInt32BE(5 * 1024 * 1024 + 1, 1);
  socket.emit('data', invalid);
  socket.emit('data', Buffer.alloc(10 * 1024 * 1024 + 1));
  socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 2, payload: Buffer.from([9]) }));
  assert.equal(context.media.length, 2);
  assert.deepEqual(context.media[1].data, Buffer.from([9]));
});

test('NexusTalk ignores malformed protobuf and resumes at the next framed packet', async (t) => {
  let context = setup(t);
  let socket = await open(context);
  begin(socket);
  socket.emit('data', Buffer.from([204, 0, 1, 255]));
  socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 2, payload: Buffer.from([5]) }));
  assert.equal(context.media.length, 1);
});

test('NexusTalk redirects only after socket close and ignores stale socket events', async (t) => {
  let context = setup(t);
  let socket = await open(context);
  socket.emit('data', packet(207, 'Redirect', { newHost: 'redirect.example' }));
  assert.equal(socket.destroyed, true);
  assert.equal(context.sockets.length, 1);
  socket.emit('close');
  assert.equal(context.sockets.length, 2);
  let replacement = context.sockets[1];
  assert.equal(replacement.settings.host, 'redirect.example');
  replacement.handshake();
  socket.emit('data', packet(207, 'Redirect', { newHost: 'stale.example' }));
  socket.emit('close');
  assert.equal(context.sockets.length, 2);
  assert.equal(replacement.destroyed, false);
});

test('NexusTalk camera-unreachable playback end does not reconnect', async (t) => {
  let context = setup(t);
  let socket = await open(context);
  begin(socket);
  socket.emit('data', packet(203, 'PlaybackEnd', { sessionId: 7, reason: 'ERROR_LEAF_NODE_CANNOT_REACH_CAMERA' }));
  socket.emit('close');
  assert.equal(context.transport.closed, true);
  assert.equal(context.sockets.length, 1);
  t.mock.timers.tick(30000);
  assert.equal(context.sockets.length, 1);
});

test('NexusTalk stalled playback requests one reconnect after the old socket closes', async (t) => {
  let context = setup(t);
  let socket = await open(context);
  begin(socket);
  t.mock.timers.tick(15000);
  assert.equal(socket.destroyed, true);
  assert.equal(context.sockets.length, 1);
  socket.emit('close');
  assert.equal(context.sockets.length, 2);
  context.sockets[1].handshake();
});

test('NexusTalk waits for a retained keyframe before signalling readiness', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  begin(socket);
  let receive = flow.transport.consumer.media;
  flow.transport.consumer.media = () => false;
  for (let timestampDelta of [0, 9000]) {
    socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, timestampDelta, payload: Buffer.of(0x65, 1) }));
  }
  assert.equal(flow.transport.ready, false);
  flow.transport.consumer.media = receive;
  socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, timestampDelta: 9000, payload: Buffer.of(0x41, 2) }));
  assert.equal(flow.transport.ready, true);
  assert.equal(flow.media[0].timestamp, 100100);
});

test('NexusTalk groups video by timestamp and flushes the final frame on close', async (t) => {
  let context = setup(t);
  let socket = await open(context);
  begin(socket);
  for (let payload of [Buffer.from([0x65, 1]), Buffer.from([0x65, 2])]) {
    socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, timestampDelta: 0, payload }));
  }
  assert.equal(context.media.length, 0);
  socket.emit(
    'data',
    packet(204, 'PlaybackPacket', {
      channelId: 1,
      timestampDelta: 9000,
      payload: Buffer.from([0x41, 3]),
    }),
  );
  assert.equal(context.media.length, 1);
  assert.equal(context.media[0].timestamp, 100000);
  assert.equal(context.media[0].keyFrame, true);
  assert.deepEqual(context.media[0].data, Buffer.from([0, 0, 0, 1, 0x65, 1, 0, 0, 0, 1, 0x65, 2]));
  await context.transport.close();
  assert.equal(context.media.length, 2);
  assert.equal(context.media[1].timestamp, 100100);
  socket.emit('close');
  await context.transport.close();
  assert.equal(context.media.length, 2);
});

test('NexusTalk queues talkback until authorisation and preserves FIFO payloads', async (t) => {
  let context = setup(t);
  let socket = await open(context);
  socket.emit(
    'data',
    packet(202, 'PlaybackBegin', {
      sessionId: 7,
      channels: [{ channelId: 2, codec: 'AAC', sampleRate: 48000 }],
    }),
  );
  await context.transport.sendAudio(Buffer.from([1]));
  await context.transport.sendAudio(Buffer.from([2]));
  assert.equal(socket.writes.length, 2);
  socket.emit('data', packet(200));
  assert.deepEqual(
    socket.writes.filter((entry, index) => index % 2 === 0).map((entry) => entry[0]),
    [100, 102, 102, 103],
  );
  let type = root.lookupType('nest.nexustalk.v1.AudioPayload');
  assert.deepEqual(type.decode(socket.writes[3]).payload, Buffer.from([1]));
  assert.deepEqual(type.decode(socket.writes[5]).payload, Buffer.from([2]));
});

test('NexusTalk close during TLS setup prevents a late handshake from sending authentication', async (t) => {
  let context = setup(t);
  let opening = context.transport.open();
  let socket = context.sockets[0];
  await context.transport.close();
  socket.emit('close');
  socket.handshake();
  await opening;
  assert.equal(context.transport.closed, true);
  assert.deepEqual(socket.writes, []);
  assert.equal(context.sockets.length, 1);
});

for (let [code, reconnect] of [
  ['ERROR_AUTHORIZATION_FAILED', true],
  ['ERROR_INTERNAL', false],
]) {
  test('NexusTalk handles ' + code + ' with explicit reconnect ownership', async (context) => {
    let flow = setup(context);
    let socket = await open(flow);
    begin(socket);
    socket.emit('data', packet(201, 'Error', { code, message: 'Fixture error' }));
    assert.equal(socket.destroyed, reconnect);
    if (reconnect === true) {
      socket.emit('close');
      assert.equal(flow.sockets.length, 2);
      flow.sockets[1].handshake();
    }
  });
}
for (let id of [201, 202, 203, 207]) {
  test('NexusTalk malformed control payload ' + id + ' does not prevent the next valid media packet', async (context) => {
    let flow = setup(context);
    let socket = await open(flow);
    begin(socket);
    socket.emit('data', Buffer.from([id, 0, 1, 255]));
    socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 2, payload: Buffer.from([8]) }));
    assert.equal(flow.media.length, 1);
    assert.deepEqual(flow.media[0].data, Buffer.from([8]));
  });
}
for (let [codec, profile, expected] of [
  ['H264', 'VIDEO_H264_2MBIT_L40', 2000000],
  ['H264', 'VIDEO_H264_530KBIT_L31', 530000],
  ['H264', 'VIDEO_H264_100KBIT_L30', 100000],
  ['AAC', 'AUDIO_AAC', undefined],
]) {
  test('NexusTalk accepts a single ' + codec + ' channel with ' + profile + ' metadata', async (context) => {
    let flow = setup(context);
    let socket = await open(flow);
    socket.emit(
      'data',
      packet(202, 'PlaybackBegin', {
        sessionId: 1,
        channels: [{ channelId: 1, codec, profile, sampleRate: codec === 'H264' ? 90000 : 48000 }],
      }),
    );
    assert.equal(socket.destroyed, false);
    if (codec === 'H264') {
      assert.equal(flow.transport.video.bitrate, expected);
    } else {
      assert.equal(flow.transport.audio.sampleRate, 48000);
    }
  });
}
test('NexusTalk playback without usable channels closes cleanly', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  socket.emit('data', packet(202, 'PlaybackBegin', { sessionId: 1, channels: [] }));
  assert.equal(socket.destroyed, true);
  socket.emit('close');
  assert.equal(flow.transport.closed, true);
});
test('NexusTalk bounded outbound queue retains only the most recent talkback messages', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  socket.emit('data', packet(202, 'PlaybackBegin', { sessionId: 7, channels: [{ channelId: 2, codec: 'AAC' }] }));
  for (let index = 0; index < 300; index++) {
    await flow.transport.sendAudio(Buffer.from([index & 0xff]));
  }
  socket.emit('data', packet(200));
  let audio = socket.writes.filter((entry, index) => index > 0 && socket.writes[index - 1][0] === 102);
  assert.equal(audio.length, 256);
  let type = root.lookupType('nest.nexustalk.v1.AudioPayload');
  assert.deepEqual(type.decode(audio[0]).payload, Buffer.from([44]));
  assert.deepEqual(type.decode(audio.at(-1)).payload, Buffer.from([299 & 0xff]));
});
test('NexusTalk pending video is bounded and a later frame recovers without retaining old payload', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  begin(socket);
  for (let index = 0; index < 201; index++) {
    socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, timestampDelta: 0, payload: Buffer.from([0x41, 1]) }));
  }
  assert.equal(flow.transport.stats.media.videoDrops['oversized-pending-frame'], 1);
  socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, timestampDelta: 9000, payload: Buffer.from([0x65, 2]) }));
  await flow.transport.close();
  assert.equal(flow.media.length, 1);
  assert.deepEqual(flow.media[0].data, Buffer.from([0, 0, 0, 1, 0x65, 2]));
});
for (let type of ['AuthoriseRequest', 'Hello', 'StartPlayback', 'StopPlayback', 'AudioPayload']) {
  test('NexusTalk isolates protobuf ' + type + ' encode failure', async (context) => {
    let flow = setup(context);
    if (type === 'AuthoriseRequest' || type === 'Hello') {
      context.mock.method(root.lookupType('nest.nexustalk.v1.' + type), 'encode', () => {
        throw new Error('Fixture encode failure');
      });
      let socket = await open(flow);
      assert.equal(socket.writes.length, 0);
    } else {
      let socket = await open(flow);
      if (type !== 'StartPlayback') {
        begin(socket);
      }
      context.mock.method(root.lookupType('nest.nexustalk.v1.' + type), 'encode', () => {
        throw new Error('Fixture encode failure');
      });
      let before = socket.writes.length;
      if (type === 'StartPlayback') {
        socket.emit('data', packet(200));
      }
      if (type === 'StopPlayback') {
        await flow.transport.close();
      }
      if (type === 'AudioPayload') {
        await flow.transport.sendAudio(Buffer.from([1]));
      }
      assert.equal(socket.writes.length, before);
    }
  });
}
test('NexusTalk token/host updates and socket-close reconnect keep credentials on their own transport', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  begin(socket);
  await flow.transport.update({
    uuid: 'new-camera',
    host: 'replacement.invalid',
    apiAccess: { token: 'new-token', oauth2: 'oauth' },
    cameraIds: { legacyDeviceId: 'new-camera' },
  });
  assert.equal(flow.transport.uuid, 'new-camera');
  assert.equal(flow.transport.token, 'new-token');
  assert.equal(flow.transport.useGoogleAuth, true);
  socket.emit('close');
  assert.equal(flow.sockets[1].settings.host, 'replacement.invalid');
  flow.sockets[1].handshake();
  await flow.transport.update(null);
  assert.equal(flow.transport.token, 'new-token');
});
test('NexusTalk handles a TLS failure without consumers and does not reconnect', async (context) => {
  let flow = setup(context, { consumer: { active: () => false } });
  let opening = flow.transport.open();
  flow.sockets[0].emit('error', new Error('Fixture TLS error'));
  await opening;
  assert.equal(flow.sockets.length, 1);
  assert.equal(flow.transport.closed, true);
});

for (let reason of ['USER_ENDED_SESSION', 'ERROR_TIME_NOT_AVAILABLE']) {
  test('NexusTalk playback end flushes the final frame and handles ' + reason, async (context) => {
    let flow = setup(context);
    let socket = await open(flow);
    begin(socket);
    socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, payload: Buffer.from([0x65, 9]), timestampDelta: 3000 }));
    assert.equal(flow.media.length, 0, 'last video frame waits for the next timestamp or playback end');
    socket.emit('data', packet(203, 'PlaybackEnd', { sessionId: 7, reason }));
    assert.equal(flow.media.length, 1);
    assert.equal(flow.media[0].keyFrame, true);
    assert.deepEqual(flow.media[0].data.subarray(-2), Buffer.from([0x65, 9]));
    socket.emit('close');
    await Promise.resolve();
    assert.equal(flow.sockets.length, reason === 'USER_ENDED_SESSION' ? 1 : 2);
    if (reason !== 'USER_ENDED_SESSION') {
      flow.sockets[1].handshake();
      begin(flow.sockets[1]);
      let count = flow.media.length;
      socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 2, payload: Buffer.from([7]) }));
      assert.equal(flow.media.length, count, 'old TLS socket cannot publish into the replacement');
    }
  });
}
test('NexusTalk delivers complete TLS pictures in order without RTP recovery', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  begin(socket);
  let send = (nal) =>
    socket.emit(
      'data',
      packet(204, 'PlaybackPacket', {
        channelId: 1,
        payload: Buffer.from([nal, 1]),
        timestampDelta: 3000,
      }),
    );
  send(0x41);
  send(0x65);
  assert.equal(flow.media.length, 1);
  send(0x41);
  send(0x41);
  assert.deepEqual(flow.media.map((frame) => frame.keyFrame), [false, true, false]);
});

test('NexusTalk without a host stays closed without opening TLS', async (context) => {
  let flow = setup(context, { host: '' });
  await flow.transport.open();
  assert.equal(flow.sockets.length, 0);
  assert.equal(flow.transport.closed, true);
});
test('NexusTalk Google credentials use an olive token on the wire', async (context) => {
  let flow = setup(context, { apiAccess: { token: 'olive-fixture', oauth2: 'oauth-fixture' } });
  let socket = await open(flow);
  let hello = root.lookupType('nest.nexustalk.v1.Hello').decode(socket.writes[1]);
  let auth = root.lookupType('nest.nexustalk.v1.AuthoriseRequest').decode(hello.authoriseRequest);
  assert.equal(auth.oliveToken, 'olive-fixture');
  assert.equal(auth.sessionToken, '');
});
test('NexusTalk control and unknown packets do not corrupt following media', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  begin(socket);
  socket.emit(
    'data',
    Buffer.concat([
      packet(1),
      packet(208),
      packet(209),
      packet(250),
      packet(204, 'PlaybackPacket', { channelId: 2, timestampDelta: 480, payload: Buffer.from([8]) }),
    ]),
  );
  assert.equal(flow.media.length, 1);
  assert.deepEqual(flow.media[0].data, Buffer.from([8]));
});
test('NexusTalk ignores unrelated channels, empty media and malformed input before valid playback', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  begin(socket);
  for (let data of [
    null,
    'invalid',
    Buffer.alloc(0),
    packet(204, 'PlaybackPacket', { channelId: 99, payload: Buffer.from([1]) }),
    packet(204, 'PlaybackPacket', { channelId: 1 }),
    packet(204, 'PlaybackPacket', { channelId: 2 }),
  ]) {
    socket.emit('data', data);
  }
  assert.deepEqual(flow.media, []);
  socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 2, payload: Buffer.from([2]) }));
  assert.equal(flow.media.length, 1);
});
test('NexusTalk write failures uncork the TLS socket and allow later talkback', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  begin(socket);
  let uncork = context.mock.method(socket, 'uncork');
  let write = socket.write;
  socket.write = () => {
    throw new Error('Fixture write failed');
  };
  await flow.transport.sendAudio(Buffer.from([1]));
  assert.equal(uncork.mock.callCount(), 1);
  socket.write = write;
  await flow.transport.sendAudio(Buffer.from([2]));
  let audio = root.lookupType('nest.nexustalk.v1.AudioPayload').decode(socket.writes.at(-1));
  assert.deepEqual(audio.payload, Buffer.from([2]));
});

test('NexusTalk partial identity updates preserve Google authentication for the next connection', async (context) => {
  let flow = setup(context, { apiAccess: { token: 'olive-fixture', oauth2: 'oauth-fixture' } });
  await flow.transport.update({ uuid: 'camera.replacement' });
  assert.equal(flow.transport.useGoogleAuth, true);
  assert.equal(flow.transport.token, 'olive-fixture');
  let socket = await open(flow);
  let hello = root.lookupType('nest.nexustalk.v1.Hello').decode(socket.writes[1]);
  let auth = root.lookupType('nest.nexustalk.v1.AuthoriseRequest').decode(hello.authoriseRequest);
  assert.equal(auth.oliveToken, 'olive-fixture');
  await flow.transport.update({ apiAccess: { token: 'nest-fixture' } });
  assert.equal(flow.transport.useGoogleAuth, false, 'an explicitly supplied Nest credential object changes authentication mode');
});

for (let missing of [
  'AudioPayload',
  'StartPlayback',
  'StopPlayback',
  'AuthoriseRequest',
  'Hello',
  'Redirect',
  'PlaybackBegin',
  'PlaybackPacket',
  'PlaybackEnd',
  'Error',
]) {
  test('NexusTalk missing protobuf type ' + missing + ' stays contained at its protocol boundary', async (context) => {
    context.mock.method(schema, 'load', (path, name, log) =>
      name.endsWith('.' + missing) === true ? undefined : getProtoType(path, name, log),
    );
    let flow = setup(context);
    let socket = await open(flow);
    let before = socket.writes.length;
    begin(socket);
    if (missing === 'Redirect') {
      socket.emit('data', packet(207, 'Redirect', { newHost: 'replacement.invalid' }));
      assert.equal(socket.destroyed, false);
    }
    if (missing === 'Error') {
      socket.emit('data', packet(201, 'Error', { code: 'ERROR_AUTHORIZATION_FAILED' }));
      assert.equal(socket.destroyed, false);
    }
    socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 2, payload: Buffer.from([9]) }));
    let writes = socket.writes.length;
    await flow.transport.sendAudio(Buffer.from([1]));
    if (missing === 'AudioPayload') {
      assert.equal(socket.writes.length, writes);
    }
    if (missing === 'PlaybackEnd') {
      socket.emit('data', packet(203, 'PlaybackEnd', { sessionId: 7, reason: 'USER_ENDED_SESSION' }));
      assert.equal(socket.destroyed, false);
    }
    await flow.transport.close();
    assert.equal(flow.sockets.length, 1, 'no reconnect before the owned socket closes');
    assert.equal(socket.destroyed, true);
    if (['Hello', 'AuthoriseRequest'].includes(missing) === true) {
      assert.equal(before, 0);
    }
    if (missing === 'PlaybackBegin' || missing === 'PlaybackPacket') {
      assert.deepEqual(flow.media, []);
    }
    if (missing === 'StartPlayback') {
      assert.equal(
        socket.writes.some((entry) => entry.length === 3 && entry[0] === 103),
        false,
      );
    }
    if (missing === 'StopPlayback') {
      assert.equal(
        socket.writes.some((entry) => entry.length === 3 && entry[0] === 104),
        false,
      );
    }
  });
}
test('NexusTalk a failed destroyed TLS socket reconnects once and ignores terminal events from its predecessor', async (context) => {
  let flow = setup(context);
  let opening = flow.transport.open();
  let old = flow.sockets[0];
  old.destroy();
  old.emit('error', new Error('Fixture TLS failure'));
  await opening;
  assert.equal(flow.sockets.length, 2);
  let replacement = flow.sockets[1];
  replacement.handshake();
  begin(replacement);
  old.emit('error', new Error('Fixture stale failure'));
  old.emit('end');
  old.emit('close');
  old.handshake();
  assert.equal(flow.sockets.length, 2);
  assert.equal(replacement.destroyed, false);
  assert.deepEqual(old.writes, []);
});
test('NexusTalk hands a simultaneous TLS error and socket close to the source owner once', async (context) => {
  let reconnect = context.mock.fn();
  let flow = setup(context, { consumer: { active: () => true, reconnect } });
  let opening = flow.transport.open();
  let socket = flow.sockets[0];
  socket.emit('error', new Error('Fixture handshake failure'));
  socket.emit('close');
  await opening;
  assert.deepEqual(reconnect.mock.calls.map((call) => call.arguments), [['camera.example']]);
  assert.equal(flow.sockets.length, 1);
  await flow.transport.update({ host: 'replacement.example' });
  assert.deepEqual(reconnect.mock.calls.at(-1).arguments, ['replacement.example']);
  assert.equal(flow.sockets.length, 1);
});

test('NexusTalk peer end followed by close reconnects a retained consumer exactly once', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  begin(socket);
  socket.emit('end');
  assert.equal(flow.sockets.length, 1, 'close owns reconnect, not end');
  socket.destroy();
  socket.emit('close');
  assert.equal(flow.sockets.length, 2);
  flow.sockets[1].handshake();
  socket.emit('close');
  assert.equal(flow.sockets.length, 2);
});
test('NexusTalk graceful close survives socket destroy failure and can be called again', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  begin(socket);
  let destroy = socket.destroy;
  socket.destroy = () => {
    throw new Error('Fixture destroy failed');
  };
  await flow.transport.close();
  assert.equal(flow.transport.closing, true);
  socket.destroy = destroy;
  await flow.transport.close();
  socket.emit('close');
  assert.equal(flow.transport.closed, true);
  assert.equal(flow.sockets.length, 1);
});

test('NexusTalk close before TLS handshake settles the pending open without a late handshake callback', async (context) => {
  let flow = setup(context);
  let settled = false;
  let opening = flow.transport.open().then(() => {
    settled = true;
  });
  let socket = flow.sockets[0];
  await flow.transport.close();
  socket.emit('close');
  await setImmediate();
  assert.equal(settled, true, 'requested close must not leave the open promise waiting forever');
  await opening;
  assert.equal(flow.transport.closed, true);
  assert.equal(flow.sockets.length, 1);
  assert.deepEqual(socket.writes, []);
});

for (let [videoStart, audioStart, expectedVideo, expectedAudio] of [
  [100, 100.1, 100000, 100100],
  [100, 102.5, 100000, 102500],
  [102.5, 100, 102500, 100000],
  [100, 110, 100000, 110000],
  [110, 100, 110000, 100000],
  [100, 100.000125, 100000, 100000.125],
  [100.000125, 100, 100000.125, 100000],
  [100, undefined, 100000, 100000],
  [undefined, 100, 100000, 100000],
  [undefined, undefined, 100000, 100000],
]) {
  test('NexusTalk preserves source channel timing: ' + videoStart + '/' + audioStart, async (context) => {
    let flow = setup(context);
    let socket = await open(flow);
    socket.emit('data', packet(200));
    socket.emit(
      'data',
      packet(202, 'PlaybackBegin', {
        sessionId: 7,
        channels: [
          { channelId: 1, codec: 'H264', sampleRate: 90000, startTime: videoStart },
          { channelId: 2, codec: 'AAC', sampleRate: 48000, startTime: audioStart },
        ],
      }),
    );
    socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, payload: Buffer.from([0x65, 1]) }));
    socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 2, payload: Buffer.from([2]) }));
    socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, timestampDelta: 9000, payload: Buffer.from([0x65, 3]) }));
    socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 2, timestampDelta: 4800, payload: Buffer.from([4]) }));
    await flow.transport.close();
    let video = flow.media.filter((frame) => frame.type === 'video');
    let audio = flow.media.filter((frame) => frame.type === 'audio');
    assert.equal(video.length, 2);
    assert.equal(audio.length, 2);
    for (let index = 0; index < 2; index++) {
      assert.ok(Math.abs(video[index].timestamp - (expectedVideo + index * 100)) < 0.000001);
      assert.ok(Math.abs(audio[index].timestamp - (expectedAudio + index * 100)) < 0.000001);
      assert.ok(Math.abs(audio[index].timestamp - video[index].timestamp - (expectedAudio - expectedVideo)) < 0.000001);
    }
  });
}
test('NexusTalk absent video clock metadata cannot make timestamps non-finite', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  socket.emit('data', packet(200));
  socket.emit('data', packet(202, 'PlaybackBegin', { sessionId: 7, channels: [{ channelId: 1, codec: 'H264' }] }));
  socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, timestampDelta: 9000, payload: Buffer.from([0x65, 1]) }));
  await flow.transport.close();
  assert.equal(flow.media[0].timestamp, 100000);
  assert.equal(Number.isFinite(flow.media[0].timestamp), true);
});

// The first audio packet starts at its channel anchor; later deltas preserve
// packet spacing. Channel startTime supplies the A/V offset.
for (let [sampleRate, frequency] of [
  [48000, 3],
  [44100, 4],
  [16000, 8],
]) {
  for (let openingDelta of [0, 1024, 3072, -1024]) {
    test('NexusTalk first audio matches channel anchor; rate=' + sampleRate + ' openingDelta=' + openingDelta, async (context) => {
      let flow = setup(context);
      let socket = await open(flow);
      let epoch = 1794042908232;
      for (let [sessionId, offsetMs] of [
        [7, 35],
        [8, -51],
      ]) {
        socket.emit(
          'data',
          packet(202, 'PlaybackBegin', {
            sessionId,
            channels: [
              { channelId: 1, codec: 'H264', sampleRate: 90000, startTime: epoch / 1000 },
              { channelId: 2, codec: 'AAC', sampleRate, startTime: (epoch + offsetMs) / 1000 },
            ],
          }),
        );
        let before = flow.media.length;
        // Include a later gap: only the opening delta is normalised.
        for (let timestampDelta of [openingDelta, 1024, 3072, 1024]) {
          socket.emit(
            'data',
            packet(204, 'PlaybackPacket', { channelId: 2, timestampDelta, payload: adts(Buffer.from([0x21, 0x10]), { frequency }) }),
          );
        }
        assert.deepEqual(
          flow.media.slice(before).map((frame) => Math.round(((frame.timestamp - epoch - offsetMs) * sampleRate) / 1000)),
          [0, 1024, 4096, 5120],
        );
      }
    });
  }
}

test('ending and resuming talkback preserves the playback session and empty end marker', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  begin(socket);
  let before = socket.writes.length;
  await flow.transport.sendAudio(Buffer.from([1, 2]));
  await flow.transport.sendAudio(Buffer.alloc(0));
  await flow.transport.sendAudio(Buffer.from([3, 4]));
  let packets = socket.writes.slice(before);
  assert.deepEqual(
    packets.filter((entry, index) => index % 2 === 0).map((entry) => entry[0]),
    [102, 102, 102],
  );
  // Assert the wire bytes, since decoding supplies defaults even when the sender
  // incorrectly omits the empty payload or zero-valued SPEEX codec fields.
  let bodies = packets.filter((entry, index) => index % 2 === 1);
  assert.deepEqual(
    bodies.map((data) => data.toString('hex')),
    ['0a0201021007180020807d', '0a001007180020807d', '0a0203041007180020807d'],
  );
  assert.deepEqual(
    packets.filter((entry, index) => index % 2 === 0).map((header) => header.readUInt16BE(1)),
    bodies.map((data) => data.length),
  );
  let type = root.lookupType('nest.nexustalk.v1.AudioPayload');
  let decoded = bodies.map((data) => type.decode(data));
  assert.deepEqual(
    decoded.map((message) => Buffer.from(message.payload)),
    [Buffer.from([1, 2]), Buffer.alloc(0), Buffer.from([3, 4])],
  );
  assert.equal(
    decoded.every((message) => message.sessionId === 7 && message.codec === 0 && message.sampleRate === 16000),
    true,
  );
  assert.equal(flow.transport.connected, true);
  assert.equal(socket.destroyed, false);
  assert.equal(flow.sockets.length, 1);
});

test('talkback idle and peer-end diagnostics identify event ordering without exposing audio', async (context) => {
  let debug = [];
  let flow = setup(context, { log: { debug: (...args) => debug.push(args) } });
  let socket = await open(flow);
  begin(socket);
  await flow.transport.sendAudio(Buffer.from([1, 2]));
  await flow.transport.sendAudio(Buffer.alloc(0));
  socket.emit('end');
  let trace = debug.filter((args) => args[0].includes('idle marker') === true || args[0].includes('remote endpoint ended') === true);
  assert.equal(trace.length, 2);
  assert.match(trace[0][0], /idle marker/);
  assert.deepEqual(trace[0].slice(1), ['camera.test', 7]);
  assert.match(trace[1][0], /remote endpoint ended/);
  assert.deepEqual(trace[1].slice(1), ['camera.test', false, true]);
  assert.equal(socket.destroyed, false);
  socket.emit('close');
  assert.equal(flow.sockets.length, 2);
  socket.emit('end');
  assert.equal(debug.filter((args) => args[0].includes('remote endpoint ended') === true).length, 1);
  flow.sockets[1].handshake();
});

// A new timestamp must not change the configuration attached to the queued frame.
test('NexusTalk flushes the prior frame before accepting new SPS/PPS', async (t) => {
  let flow = setup(t);
  let socket = await open(flow);
  begin(socket);
  let oldSPS = sequenceParameterSet({ widthMbs: 40, heightMbs: 30 });
  let newSPS = sequenceParameterSet({ widthMbs: 80, heightMbs: 45 });
  let oldPPS = Buffer.from([0x68, 1]);
  let newPPS = Buffer.from([0x68, 2]);
  let prefix = Buffer.from([0, 0, 0, 1]);
  for (let [timestampDelta, payload] of [
    [0, Buffer.concat([prefix, oldSPS, prefix, oldPPS])],
    [9000, Buffer.from([0x65, 1])],
    [9000, Buffer.concat([prefix, newSPS, prefix, newPPS, prefix, Buffer.from([0x65, 2])])],
    [9000, Buffer.from([0x41, 3])],
  ]) {
    socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, timestampDelta, payload }));
  }
  assert.equal(flow.media.length, 3);
  assert.equal(flow.media[1].keyFrame, true);
  assert.deepEqual(flow.media[1].config.sps, oldSPS);
  assert.deepEqual(flow.media[1].config.pps, oldPPS);
  assert.deepEqual(flow.media[2].config.sps, newSPS);
  assert.deepEqual(flow.media[2].config.pps, newPPS);
  assert.notEqual(flow.media[1].config, flow.media[2].config);
});

for (let [codec, sampleRate, timestampDelta, frequency] of [
  ['AAC', 48000, 1024, 3],
  ['AAC', 44100, 1024, 4],
  ['H264', 90000, 3000, undefined],
]) {
  test('NexusTalk ' + codec + '/' + sampleRate + ' preserves exact RTP intervals at Unix-epoch scale', async (t) => {
    let flow = setup(t);
    let socket = await open(flow);
    let epoch = Date.parse('2026-10-24T14:30:00+11:00');
    let payload = codec === 'AAC' ? adts(Buffer.from([0x21, 0x10]), { frequency }) : Buffer.from([0x65, 1]);
    socket.emit(
      'data',
      packet(202, 'PlaybackBegin', {
        sessionId: 7,
        channels: [{ channelId: 1, codec, sampleRate, startTime: epoch / 1000 }],
      }),
    );
    for (let index = 0; index < 3000; index++) {
      socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, timestampDelta, payload }));
    }
    await flow.transport.close();
    assert.equal(flow.media.length, 3000);
    let previous = undefined;
    let intervals = [];
    let muxer = new RTPMuxer({
      includeAudio: codec === 'AAC',
      audio: { codec: 'aac' },
      writePacket: (data, metadata) => {
        if (metadata.kind !== 'rtp') {
          return;
        }
        let timestamp = data.readUInt32BE(4);
        if (previous !== undefined) {
          intervals.push((timestamp - previous) >>> 0);
        }
        previous = timestamp;
      },
    });
    t.after(() => muxer.close());
    if (codec === 'AAC') {
      muxer.configureAudio(payload);
    }
    for (let frame of flow.media) {
      if (codec === 'AAC') {
        muxer.writeAudio(frame.data, frame.timestamp);
      } else {
        muxer.writeVideo(frame.nals, frame.timestamp);
      }
    }
    assert.equal(intervals.length, 2999);
    assert.deepEqual([...new Set(intervals)], [timestampDelta]);

    // A fresh PlaybackBegin must discard the previous tick accumulator.
    let count = flow.media.length;
    socket = await open(flow);
    socket.emit(
      'data',
      packet(202, 'PlaybackBegin', {
        sessionId: 8,
        channels: [{ channelId: 1, codec, sampleRate, startTime: (epoch + 10000) / 1000 }],
      }),
    );
    socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, timestampDelta, payload }));
    await flow.transport.close();
    assert.equal(flow.media.length, count + 1);
    assert.equal(flow.media.at(-1).timestamp, epoch + 10000 + (codec === 'AAC' ? 0 : (timestampDelta * 1000) / sampleRate));
  });
}

for (let openingDelta of [0, 12000, 24000]) {
  test('NexusTalk normalizes leading B-picture phase with opening delta ' + openingDelta, async (context) => {
    let flow = setup(context);
    let socket = await open(flow);
    begin(socket);
    // 90 kHz deltas reproduce +266.7 / -133.3 / +66.7 ms in the Indoor trace.
    for (let [index, timestampDelta] of [openingDelta, -12000, 6000, 24000, -12000, 6000, 24000].entries()) {
      socket.emit(
        'data',
        packet(204, 'PlaybackPacket', {
          channelId: 1,
          timestampDelta,
          payload: Buffer.from([index === 0 ? 0x65 : 0x41, index]),
        }),
      );
    }
    assert.equal(flow.media.length, 6, 'the final timestamp group stays pending until the next frame');
    assert.deepEqual(
      flow.media.map((frame) => Math.round((frame.timestamp - 100000) * 90)),
      [12000, 0, 6000, 30000, 18000, 24000],
    );
    assert.deepEqual(
      flow.media.map((frame) => frame.nals[0][1]),
      [0, 1, 2, 3, 4, 5],
    );
  });
}

test('NexusTalk startup phase resets per playback and leaves later B-pictures unchanged', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  for (let session of [7, 8]) {
    socket.emit(
      'data',
      packet(202, 'PlaybackBegin', {
        sessionId: session,
        channels: [
          { channelId: 1, codec: 'H264', sampleRate: 90000, startTime: 100 },
          { channelId: 2, codec: 'AAC', sampleRate: 48000, startTime: 100.01 },
        ],
      }),
    );
    let start = flow.media.length;
    // Parameter sets and the IDR share the initial timestamp. The first
    // non-IDR is forward in session 7; only session 8 needs phase correction.
    for (let [delta, payload] of [
      [24000, Buffer.from([0x67, 0x42, 0, 0x1f])],
      [0, Buffer.from([0x68, 0xce])],
      [0, Buffer.from([0x65, 0])],
      [session === 7 ? 12000 : -12000, Buffer.from([0x41, 1])],
      [-6000, Buffer.from([0x41, 2])],
      [18000, Buffer.from([0x41, 3])],
    ]) {
      socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, timestampDelta: delta, payload }));
    }
    socket.emit(
      'data',
      packet(204, 'PlaybackPacket', {
        channelId: 2,
        timestampDelta: 0,
        payload: adts(Buffer.from([0x21, 0x10])),
      }),
    );
    let frames = flow.media.slice(start);
    assert.deepEqual(
      frames.filter((frame) => frame.type === 'video').map((frame) => Math.round((frame.timestamp - 100000) * 90)),
      session === 7 ? [24000, 36000, 30000] : [12000, 0, -6000],
    );
    assert.equal(frames.at(-1).timestamp, 100010, 'retain the declared 10 ms audio offset');
  }
});

for (let [deltas, expected, secondIDR = false] of [
  [
    [24000, -12000, 6000],
    [12000, 0, 6000],
  ],
  [
    [12000, -12000, 6000],
    [12000, 0, 6000],
  ],
  [
    [0, 6000, -3000, 6000],
    [0, 6000, 3000, 9000],
  ],
  [[0, 9000, -6000, 6000], [0, 9000, 3000, 9000], true],
]) {
  test('NexusTalk resolves startup timing before output: ' + deltas.join('/'), async (context) => {
    let flow = setup(context);
    let socket = await open(flow);
    begin(socket);
    for (let [index, timestampDelta] of deltas.entries()) {
      socket.emit(
        'data',
        packet(204, 'PlaybackPacket', {
          channelId: 1,
          timestampDelta,
          payload: Buffer.from([index === 0 || (secondIDR === true && index === 1) ? 0x65 : 0x41, index]),
        }),
      );
    }
    await flow.transport.close();
    assert.deepEqual(
      flow.media.map((frame) => Math.round((frame.timestamp - 100000) * 90)),
      expected,
    );
  });
}

// Independent protobuf bytes: uint32 wire tags 6 (SSRC) and 7 (RTP epoch).
test('NexusTalk channel RTP fields match provider wire tags', () => {
  let Type = root.lookupType('nest.nexustalk.v1.PlaybackBegin.Channels');
  let decoded = Type.decode(Buffer.from([0x30, 0x96, 0x01, 0x38, 0xac, 0x02]));
  assert.equal(decoded.udpSsrc, 150);
  assert.equal(decoded.rtpStartTime, 300);
});

for (let [sampleRate, frequency] of [
  [48000, 3],
  [44100, 4],
  [16000, 8],
]) {
  test('NexusTalk interleaved 15-minute A/V clocks retain exact ticks at ' + sampleRate + ' Hz', async (context) => {
    let flow = setup(context);
    let socket = await open(flow);
    let epoch = 1794040000000;
    let videoBase = epoch + 0.125;
    let audioBase = epoch + 123.456;
    socket.emit('data', packet(200));
    socket.emit(
      'data',
      packet(202, 'PlaybackBegin', {
        sessionId: 7,
        channels: [
          { channelId: 1, codec: 'H264', sampleRate: 90000, startTime: videoBase / 1000 },
          { channelId: 2, codec: 'AAC', sampleRate, startTime: audioBase / 1000 },
        ],
      }),
    );
    let events = [{ type: 'video', ticks: 9000 }];
    let videoTicks = 9000;
    // Three five-minute segments use 15, 20 and 30 fps. Reference/B/B order
    // deliberately walks backwards within each group instead of flattening PTS.
    for (let groupMs of [200, 150, 100]) {
      let groupTicks = groupMs * 90;
      for (let elapsed = 0; elapsed < 300000; elapsed += groupMs) {
        for (let offset of [groupTicks, groupTicks / 3, (groupTicks * 2) / 3]) {
          events.push({ type: 'video', ticks: videoTicks + offset });
        }
        videoTicks += groupTicks;
      }
    }
    for (let ticks = 3072; ticks < 3072 + sampleRate * 900; ticks += 1024) {
      events.push({ type: 'audio', ticks });
    }
    let expected = {
      video: events.filter((event) => event.type === 'video').map((event) => event.ticks),
      audio: events.filter((event) => event.type === 'audio').map((event) => event.ticks - 3072),
    };
    let watermark = {};
    for (let event of events) {
      let milliseconds = (event.ticks * 1000) / (event.type === 'video' ? 90000 : sampleRate);
      watermark[event.type] = Math.max(watermark[event.type] ?? -Infinity, milliseconds);
      event.arrival = 1000 + Math.floor(watermark[event.type] / 250) * 250 + (event.type === 'video' ? 70 : 0);
    }
    events.sort((left, right) => left.arrival - right.arrival);
    let audio = adts(Buffer.from([0x21, 0x10]), { frequency });
    let previous = { video: 0, audio: 0 };
    let arrival = 0;
    for (let event of events) {
      context.mock.timers.tick(event.arrival - arrival);
      arrival = event.arrival;
      socket.emit(
        'data',
        packet(204, 'PlaybackPacket', {
          sessionId: 7,
          channelId: event.type === 'video' ? 1 : 2,
          timestampDelta: event.ticks - previous[event.type],
          payload: event.type === 'audio' ? audio : Buffer.from([previous.video === 0 ? 0x65 : 0x41, 1]),
        }),
      );
      previous[event.type] = event.ticks;
    }
    await flow.transport.close();
    for (let type of ['video', 'audio']) {
      let frames = flow.media.filter((frame) => frame.type === type);
      let base = type === 'video' ? videoBase : audioBase;
      let rate = type === 'video' ? 90000 : sampleRate;
      assert.equal(frames.length, expected[type].length);
      // Recover the independently generated integer clock, including the first
      // normalised audio opening delta and fractional channel anchors.
      assert.deepEqual(
        frames.map((frame) => Math.round(((frame.timestamp - base) * rate) / 1000)),
        expected[type],
      );
    }

    // Restart both channels with new anchors and a different audio clock rate.
    let count = flow.media.length;
    socket = await open(flow);
    let nextRate = sampleRate === 16000 ? 48000 : 16000;
    socket.emit(
      'data',
      packet(202, 'PlaybackBegin', {
        sessionId: 8,
        channels: [
          { channelId: 1, codec: 'H264', sampleRate: 90000, startTime: (epoch + 1800000) / 1000 },
          { channelId: 2, codec: 'AAC', sampleRate: nextRate, startTime: (epoch + 1800125) / 1000 },
        ],
      }),
    );
    socket.emit('data', packet(204, 'PlaybackPacket', { channelId: 1, timestampDelta: 9000, payload: Buffer.from([0x65, 1]) }));
    socket.emit(
      'data',
      packet(204, 'PlaybackPacket', {
        channelId: 2,
        timestampDelta: 1024,
        payload: adts(Buffer.from([0x21, 0x10]), { frequency: nextRate === 16000 ? 8 : 3 }),
      }),
    );
    await flow.transport.close();
    let restarted = flow.media.slice(count);
    assert.equal(restarted.length, 2);
    assert.equal(restarted.find((frame) => frame.type === 'video').timestamp, epoch + 1800100);
    assert.equal(restarted.find((frame) => frame.type === 'audio').timestamp, epoch + 1800125);
  });
}

for (let [codec, rate] of [
  ['H264', 90000],
  ['AAC', 44100],
]) {
  test('NexusTalk ' + codec + ' tick accumulation crosses 32-bit boundaries without wrapping', async (context) => {
    let flow = setup(context);
    let socket = await open(flow);
    let epoch = 1794040000000;
    socket.emit(
      'data',
      packet(202, 'PlaybackBegin', {
        sessionId: 7,
        channels: [{ channelId: 1, codec, sampleRate: rate, startTime: epoch / 1000 }],
      }),
    );
    let ticks = 0n;
    let expected = [];
    for (let delta of [2147483647, 2147483647, 2147483647, 9000, -6000, 3000]) {
      ticks += BigInt(codec === 'AAC' && expected.length === 0 ? 0 : delta);
      expected.push(Number(ticks));
      socket.emit(
        'data',
        packet(204, 'PlaybackPacket', {
          channelId: 1,
          timestampDelta: delta,
          payload: codec === 'AAC' ? adts(Buffer.from([0x21, 0x10]), { frequency: 4 }) : Buffer.from([0x65, 1]),
        }),
      );
    }
    await flow.transport.close();
    assert.deepEqual(
      flow.media.map((frame) => Math.round(((frame.timestamp - epoch) * rate) / 1000)),
      expected,
    );
  });
}

for (let [uuid, expected] of [
  ['quartz.12345678-abcd-4321-abcd-123456789abc', '12345678-abcd-4321-abcd-123456789abc'],
  ['12345678-abcd-4321-abcd-123456789abc', '12345678-abcd-4321-abcd-123456789abc'],
]) {
  for (let google of [false, true]) {
    test('NexusTalk Hello strips resource prefixes with preserved credentials: ' + uuid + ', Google=' + google, async (context) => {
      let apiAccess = { token: 'camera-token-fixture', ...(google === true ? { oauth2: 'oauth-fixture' } : {}) };
      let flow = setup(context, { uuid, apiAccess, cameraIds: google === true ? { legacyDeviceId: expected } : undefined });
      let socket = await open(flow);
      let hello = root.lookupType('nest.nexustalk.v1.Hello').decode(socket.writes[1]);
      let auth = root.lookupType('nest.nexustalk.v1.AuthoriseRequest').decode(hello.authoriseRequest);
      assert.equal(hello.uuid, expected);
      assert.equal(flow.transport.uuid, uuid, 'resource identity stays intact for routing and updates');
      assert.equal(google === true ? auth.oliveToken : auth.sessionToken, apiAccess.token);
      assert.equal(google === true ? auth.sessionToken : auth.oliveToken, '');
    });
  }
}

for (let uuid of ['DEVICE_CAMERA', 'google-camera']) {
  test('NexusTalk consumes the supplied Quartz ID without Foyer discovery: ' + uuid, async (context) => {
    let requests = context.mock.method(GrpcTransport.prototype, 'command', () => assert.fail('Unexpected camera discovery'));
    let flow = setup(context, {
      uuid,
      apiAccess: { token: 'camera-token', oauth2: 'oauth-fixture' },
      cameraIds: { legacyDeviceId: 'original-camera' },
    });
    let opening = flow.transport.open();
    flow.sockets.at(-1).handshake();
    await opening;
    let hello = root.lookupType('nest.nexustalk.v1.Hello').decode(flow.sockets[0].writes[1]);
    let auth = root.lookupType('nest.nexustalk.v1.AuthoriseRequest').decode(hello.authoriseRequest);
    assert.equal(hello.uuid, 'original-camera');
    assert.equal(auth.oliveToken, 'camera-token');
    assert.equal(requests.mock.callCount(), 0);
    begin(flow.sockets[0]);
    assert.equal(flow.transport.connected, true);
    await flow.transport.open();
    assert.equal(flow.sockets.length, 1);
  });
}

test('NexusTalk requires resolved IDs for a Protobuf camera and clears IDs on source change', async (context) => {
  let flow = setup(context, { uuid: 'DEVICE_CAMERA', apiAccess: { token: 'camera-token', oauth2: 'oauth-fixture' } });
  await flow.transport.open();
  assert.equal(flow.sockets.length, 0);
  await flow.transport.update({ cameraIds: { legacyDeviceId: 'original-camera' } });
  await flow.transport.update({ uuid: 'DEVICE_REPLACEMENT' });
  await flow.transport.open();
  assert.equal(flow.sockets.length, 0);
  await flow.transport.update({ cameraIds: { legacyDeviceId: 'replacement-camera' } });
  let opening = flow.transport.open();
  flow.sockets.at(-1).handshake();
  await opening;
  let hello = root.lookupType('nest.nexustalk.v1.Hello').decode(flow.sockets[0].writes[1]);
  assert.equal(hello.uuid, 'replacement-camera');
});

test('HomeGraph NexusTalk sends the Quartz ID and reports only the rejected credential ID on reconnect', async (context) => {
  let rejected = [];
  let flow = setup(context, {
    uuid: 'DEVICE_CAMERA',
    cameraIds: { legacyDeviceId: 'quartz' },
    apiAccess: { oauth2: 'oauth', accountUUID: 'account', token: 'old-static' },
    resolveOliveToken: async (id) => {
      rejected.push(id);
      return { token: 'fixture-' + rejected.length, id: 'id-' + rejected.length };
    },
  });
  await flow.transport.update({ apiAccess: { oauth2: 'renewed', accountUUID: 'account' } });
  let opening = flow.transport.open();
  for (let index of [0, 1]) {
    await setImmediate();
    let socket = flow.sockets[index];
    socket.handshake();
    await opening;
    await setImmediate();
    let hello = root.lookupType('nest.nexustalk.v1.Hello').decode(socket.writes[1]);
    assert.equal(hello.uuid, 'quartz');
    let auth = root.lookupType('nest.nexustalk.v1.AuthoriseRequest').decode(hello.authoriseRequest);
    assert.equal(auth.oliveToken, 'fixture-' + (index + 1));
    if (index === 0) {
      socket.emit('data', packet(201, 'Error', { code: 'ERROR_AUTHORIZATION_FAILED' }));
      socket.emit('close');
    }
  }
  assert.deepEqual(rejected, [undefined, 'id-1']);
});

for (let change of [{ host: 'replacement.example' }, { apiAccess: { oauth2: 'renewed', accountUUID: 'account' } }]) {
  test('NexusTalk retires the old socket on ' + Object.keys(change)[0] + ' change during authentication', async (context) => {
    let gate = Promise.withResolvers();
    let calls = 0;
    let flow = setup(context, {
      uuid: 'DEVICE_CAMERA',
      cameraIds: { legacyDeviceId: 'quartz' },
      apiAccess: { oauth2: 'oauth', accountUUID: 'account' },
      resolveOliveToken: () => (++calls === 1 ? gate.promise : { token: 'new', id: 'new-id' }),
    });
    let original = await open(flow);
    await flow.transport.update(change);
    if (change.apiAccess !== undefined) {
      gate.resolve({ token: 'stale', id: 'old' });
      await setImmediate();
    }
    assert.equal(original.destroyed, true);
    original.emit('close');
    let replacement = flow.sockets[1];
    replacement.handshake();
    gate.resolve({ token: 'stale', id: 'old' });
    await setImmediate();
    assert.equal(original.writes.length, 0);
    assert.equal(replacement.writes.length, 2);
    assert.equal(replacement.settings.host, change.host ?? 'camera.example');
    let hello = root.lookupType('nest.nexustalk.v1.Hello').decode(replacement.writes[1]);
    assert.equal(root.lookupType('nest.nexustalk.v1.AuthoriseRequest').decode(hello.authoriseRequest).oliveToken, 'new');
  });
}

test('Streamer shutdown closes TLS without waiting for Olive or sending a late Hello', async (context) => {
  let { default: Streamer } = await import('../src/camera/streamer.js');
  let gate = Promise.withResolvers();
  let apiAccess = { oauth2: 'fixture', accountUUID: 'account' };
  let flow = setup(context, { apiAccess, resolveOliveToken: () => gate.promise });
  let streamer = new Streamer('test', { online: true, streaming_enabled: true, apiAccess }, { transport: flow.transport });
  let opening = streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER, {});
  await setImmediate();
  let socket = flow.sockets[0];
  socket.handshake();
  await opening;
  await streamer.stopEverything();
  assert.equal(socket.destroyed, true);
  gate.resolve({ id: 'late-id', token: 'late' });
  await setImmediate();
  socket.emit('close');
  assert.equal(socket.writes.length, 0);
  assert.equal(flow.sockets.length, 1);
  assert.equal(flow.transport.closed, true);
});

test('a failed Olive lookup closes without sending an empty Hello or retrying in a loop', async (context) => {
  let flow = setup(context, {
    apiAccess: { oauth2: 'fixture' },
    resolveOliveToken: async () => {
      throw new Error('fixture');
    },
  });
  let socket = await open(flow);
  await setImmediate();
  assert.equal(socket.destroyed, true);
  socket.emit('close');
  assert.equal(socket.writes.length, 0);
  assert.equal(flow.transport.closed, true);
  assert.equal(flow.sockets.length, 1);
});

test('Streamer shutdown cancels an unfinished TLS handshake before the socket closes', async (t) => {
  let { default: Streamer } = await import('../src/camera/streamer.js');
  let flow = setup(t);
  let streamer = new Streamer('test', { online: true, streaming_enabled: true }, { transport: flow.transport });
  let opening = streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  await setImmediate();
  let socket = flow.sockets[0];
  let stopping = streamer.stopEverything();
  await setImmediate();
  assert.equal(socket.destroyed, true);
  socket.handshake();
  socket.emit('close');
  await Promise.all([opening, stopping]);
  assert.equal(socket.writes.length, 0);
  assert.equal(flow.transport.closed, true);
});

test('Streamer can reopen NexusTalk after an Olive failure during recovery', async (t) => {
  let { default: Streamer } = await import('../src/camera/streamer.js');
  let apiAccess = { oauth2: 'fixture', accountUUID: 'account' };
  let auth = Promise.withResolvers();
  let retry = Promise.withResolvers();
  let flow = setup(t, {
    apiAccess,
    resolveOliveToken: async () => {
      if (flow.sockets.length === 2) {
        return auth.promise;
      }
      return { token: 'fixture', id: 'id' };
    },
  }, (socket) => {
    if (flow.sockets.length === 2) {
      retry.resolve(socket);
    }
  });
  let streamer = new Streamer('test', { online: true, streaming_enabled: true, apiAccess }, { transport: flow.transport });
  t.after(() => streamer.stopEverything());
  let opening = streamer.onMessage(Streamer.MESSAGE_TYPE.START_BUFFER);
  await setImmediate();
  let [first] = flow.sockets;
  first.handshake();
  await opening;
  first.emit('close');
  let second = await retry.promise;
  second.handshake();
  await setImmediate();
  auth.reject(new Error('fixture'));
  await setImmediate();
  assert.equal(second.destroyed, true);
  second.emit('close');
  let update = streamer.onUpdate({ online: true });
  await setImmediate();
  assert.equal(flow.sockets.length, 3);
  flow.sockets[2].handshake();
  await update;
  assert.equal(flow.sockets[2].writes.length, 2);
});

test('NexusTalk releases a silent TLS handshake and ignores a late connection', async (t) => {
  let flow = setup(t);
  let opening = flow.transport.open();
  let socket = flow.sockets[0];
  t.mock.timers.tick(30000);
  assert.equal(await opening, false);
  assert.equal(socket.destroyed, true);
  assert.equal(flow.transport.closed, true);
  socket.handshake();
  socket.emit('close');
  assert.equal(socket.writes.length, 0);
  assert.equal(flow.sockets.length, 1);
});

test('a requested stop supersedes a pending NexusTalk redirect', async (t) => {
  let flow = setup(t);
  let socket = await open(flow);
  socket.emit('data', packet(207, 'Redirect', { newHost: 'redirect.example' }));
  await flow.transport.close();
  socket.emit('close');
  assert.equal(flow.transport.closed, true);
  assert.equal(flow.sockets.length, 1);
});

test('NexusTalk preserves both playback clocks beyond a 32-bit video tick rollover', async (context) => {
  let flow = setup(context);
  let socket = await open(flow);
  socket.emit('data', packet(200));
  socket.emit('data', packet(202, 'PlaybackBegin', {
    sessionId: 7,
    channels: [
      { channelId: 1, codec: 'H264', sampleRate: 90000, startTime: 100 },
      { channelId: 2, codec: 'AAC', sampleRate: 48000, startTime: 100.125 },
    ],
  }));
  // Sparse playback samples over 14 hours, retaining the original audio offset.
  for (let seconds = 0; seconds <= 50400; seconds += 5) {
    context.mock.timers.setTime(100000 + seconds * 1000);
    for (let channelId of [1, 2]) {
      let rate = channelId === 1 ? 90000 : 48000;
      socket.emit('data', packet(204, 'PlaybackPacket', {
        channelId,
        timestampDelta: seconds === 0 ? 0 : rate * 5,
        payload: channelId === 1 ? Buffer.of(0x65, 1) : Buffer.of(2),
      }));
    }
  }
  await flow.transport.close();
  for (let type of ['video', 'audio']) {
    let frames = flow.media.filter((frame) => frame.type === type);
    assert.equal(frames.length, 10081);
    assert.equal(frames.at(-1).timestamp, 50500000 + (type === 'audio' ? 125 : 0));
  }
});
