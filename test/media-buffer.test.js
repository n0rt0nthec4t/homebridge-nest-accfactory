// Verify bounded ring storage and media track retention, cursors and timestamp lookup.
// Fixture setup remains local to the contract it supports.
import assert from 'node:assert/strict';
import test from 'node:test';
import RingBuffer from '../src/ringbuffer.js';
import MediaTimeline from '../src/camera/mediatimeline.js';

// ringbuffer fixtures and contracts.
{
  // Verify bounded ring storage, logical indexes and retained-reference cleanup across wraparound.

  test('RingBuffer grows while preserving order and logical indexes', () => {
    let buffer = new RingBuffer(10, 2, 4);

    buffer.push('a');
    buffer.push('b');
    assert.equal(buffer.push('c'), true);

    assert.deepEqual([...buffer], ['a', 'b', 'c']);
    assert.equal(buffer.capacity, 4);
    assert.equal(buffer.at(10), 'a');
    assert.equal(buffer.at(12), 'c');
    assert.equal(buffer.tailIndex, 13);
  });

  test('RingBuffer preserves order after storage wraps', () => {
    let buffer = new RingBuffer(0, 3, 3);

    buffer.push('a');
    buffer.push('b');
    buffer.push('c');
    buffer.shift(2);
    buffer.push('d');
    buffer.push('e');

    assert.deepEqual([...buffer], ['c', 'd', 'e']);
    assert.equal(buffer.startIndex, 2);
    assert.equal(buffer.at(4), 'e');
  });

  test('RingBuffer rejects items beyond its maximum capacity', () => {
    let buffer = new RingBuffer(0, 2, 2);

    assert.equal(buffer.push('a'), true);
    assert.equal(buffer.push('b'), true);
    assert.equal(buffer.push('c'), false);
    assert.deepEqual([...buffer], ['a', 'b']);
  });

  test('RingBuffer clear resets retained state and indexing', () => {
    let buffer = new RingBuffer(20, 2, 2);

    buffer.push('a');
    buffer.clear(100);

    assert.equal(buffer.empty, true);
    assert.equal(buffer.startIndex, 100);
    assert.equal(buffer.tailIndex, 100);
    assert.equal(buffer.at(20), undefined);
  });

  test('RingBuffer rejects invalid offsets and shifts without changing retained order', () => {
    let buffer = new RingBuffer(10, 2, 2);
    buffer.push('a');
    buffer.push('b');
    assert.equal(buffer.full, true);
    for (let invalid of [-1, 0.5, NaN, undefined]) {
      assert.equal(buffer.physicalOffset(invalid), -1);
      assert.equal(buffer.getByOffset(invalid), undefined);
      assert.equal(buffer.at(invalid), undefined);
      assert.equal(buffer.shift(invalid), false);
    }
    assert.equal(buffer.shift(0), false);
    assert.equal(buffer.getByOffset(2), undefined);
    assert.deepEqual([...buffer], ['a', 'b']);
  });
  test('RingBuffer releases retained references when an oversized shift empties wrapped storage', () => {
    let buffer = new RingBuffer(10, 3, 3);
    for (let value of ['a', 'b', 'c']) {
      buffer.push(value);
    }
    buffer.shift(2);
    buffer.push('d');
    buffer.push('e');
    assert.equal(buffer.shift(100, 50), true);
    assert.equal(buffer.empty, true);
    assert.equal(buffer.startIndex, 50);
    assert.equal(
      buffer.items.every((value) => value === undefined),
      true,
    );
    assert.equal(buffer.full, false);
    buffer.push('new');
    assert.equal(buffer.at(50), 'new');
  });
}

// mediatimeline fixtures and contracts.
{
  // Verify bounded track retention, stable cursors, byte limits and timestamp lookup.

  function item(type, time, bytes = 1) {
    return { type, time, arrivedAt: time, bytes };
  }

  test('track cursors advance independently and binary seek handles mixed arrival order', () => {
    let timeline = new MediaTimeline(8);
    assert.equal(timeline.add(item('video', 300)), 0);
    assert.equal(timeline.add(item('audio', 100)), 0);
    assert.equal(timeline.add(item('audio', 200)), 1);
    assert.equal(timeline.add(item('video', 400)), 1);
    assert.equal(timeline.get('video', 0).time, 300);
    assert.equal(timeline.seek('audio', 150), 1);
    assert.equal(timeline.seek('audio', 50), 0);
    assert.equal(timeline.seek('video', 500), 2);
    assert.equal(timeline.size, 4);
  });

  test('a slow consumer cannot pin retention or prevent new frames entering either track', () => {
    let timeline = new MediaTimeline(4);
    for (let index = 0; index < 100; index++) {
      timeline.add(item('video', index * 20));
      timeline.add(item('audio', index * 20 + 10));
      assert.equal(timeline.size <= 4, true);
    }
    assert.equal(timeline.get('video', 0), undefined);
    assert.equal(timeline.get('video', timeline.end('video') - 1).time, 1980);
    assert.equal(timeline.end('audio'), 100);
    assert.equal(timeline.start('video') + timeline.start('audio'), 196);
  });

  test('shared byte and item bounds evict the oldest track front and reject oversized units', () => {
    let timeline = new MediaTimeline(10, 8);
    timeline.add(item('audio', 10, 3));
    timeline.add(item('video', 20, 4));
    timeline.add(item('video', 30, 4));
    assert.equal(timeline.retainedBytes, 8);
    assert.equal(timeline.start('audio'), 1);
    assert.equal(timeline.add(item('audio', 40, 9)), undefined);
    assert.equal(timeline.retainedBytes, 8);
    assert.equal(timeline.end('video') - timeline.start('video'), 2);
    assert.equal(timeline.end('audio') - timeline.start('audio'), 0);
  });

  test('muting releases retained audio without changing video cursors or reusing audio indexes', () => {
    let timeline = new MediaTimeline(4);
    timeline.add(item('video', 100, 2));
    timeline.add(item('audio', 100, 3));
    timeline.add(item('audio', 120, 4));
    timeline.clear('audio');
    assert.equal(timeline.get('video', 0).time, 100);
    assert.equal(timeline.retainedBytes, 2);
    assert.equal(timeline.get('audio', 1), undefined);
    assert.equal(timeline.add(item('audio', 140)), 2);
  });

  test('time trimming and clearing release payloads without reusing old track indexes', () => {
    let timeline = new MediaTimeline(4);
    timeline.add(item('video', 100, 2));
    timeline.add(item('audio', 200, 3));
    assert.equal(timeline.trim(NaN), 0);
    assert.equal(timeline.trim(150), 1);
    assert.equal(timeline.retainedBytes, 3);
    timeline.clear();
    assert.equal(timeline.size, 0);
    assert.equal(timeline.retainedBytes, 0);
    assert.equal(timeline.add(item('audio', 1)), 1);
    assert.equal(timeline.get('audio', 0), undefined);
  });

  test('muting a wrapped track frees its byte budget without evicting the retained picture', () => {
    let timeline = new MediaTimeline(4, 10);
    for (let index = 0; index < 6; index++) {
      timeline.add(item('audio', index, 2));
    }
    let picture = item('video', 6, 4);
    timeline.add(picture);
    timeline.clear('audio');
    assert.equal(timeline.retainedBytes, 4);
    assert.equal(timeline.add(item('audio', 7, 6)), 6);
    assert.equal(timeline.get('video', 0), picture);
    assert.equal(timeline.retainedBytes, 10);
  });

  test('invalid units cannot alter cursors or accounting', () => {
    let timeline = new MediaTimeline();
    for (let invalid of [undefined, null, {}, item('meta', 1), item('audio', NaN), item('video', 1, -1)]) {
      assert.equal(timeline.add(invalid), undefined);
    }
    assert.equal(timeline.size, 0);
    assert.equal(timeline.end('video'), 0);
  });

  test('invalid retention limits fail before accepting media', () => {
    for (let [items, bytes] of [
      [0, 8],
      [-1, 8],
      [1.5, 8],
      [4, 0],
      [4, Infinity],
    ]) {
      assert.throws(() => new MediaTimeline(items, bytes), /retention/);
    }
  });

  test('equal delivery watermarks seek and trim whole decode-order groups while retaining their PTS', () => {
    let timeline = new MediaTimeline();
    for (let [time, presentationTime] of [
      [100, 100],
      [300, 300],
      [300, 166],
      [300, 233],
      [500, 500],
    ]) {
      timeline.add({ ...item('video', time), presentationTime });
    }
    assert.equal(timeline.seek('video', 200), 1);
    assert.equal(timeline.seek('video', 300), 1);
    assert.equal(timeline.trim(300), 1);
    assert.deepEqual(
      [1, 2, 3].map((index) => timeline.get('video', index).presentationTime),
      [300, 166, 233],
    );
    assert.equal(timeline.trim(301), 3);
    assert.equal(timeline.start('video'), 4);
  });
}

test('arrival retention keeps both tracks through source drift', () => {
  let timeline = new MediaTimeline();
  for (let arrivedAt = 0; arrivedAt <= 12000; arrivedAt += 20) {
    timeline.trim(arrivedAt - 8000);
    timeline.add({ type: 'audio', time: arrivedAt + 10400, arrivedAt, bytes: 1 });
    if (arrivedAt % 100 === 0) {
      timeline.add({ type: 'video', time: arrivedAt - 3000, arrivedAt, bytes: 1 });
    }
  }
  assert.equal(timeline.end('video') - timeline.start('video'), 81);
  assert.equal(timeline.end('audio') - timeline.start('audio'), 401);
  assert.equal(timeline.get('video', timeline.start('video')).arrivedAt, 4000);
  timeline.trim(21000);
  assert.equal(timeline.end('video') - timeline.start('video'), 0);
  assert.equal(timeline.end('audio') - timeline.start('audio'), 0);
});
