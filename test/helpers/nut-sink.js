// Decode the NUT frame headers written to the FFmpeg stdin boundary.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

export default class NutSink extends EventEmitter {
  writable = true;
  writableNeedDrain = false;
  writableLength = 0;
  frames = [];
  header = undefined;
  receive = undefined;

  write(bytes) {
    let offset = 0;
    if (this.header === undefined) {
      assert.equal(bytes.toString('ascii', 0, 24), 'nut/multimedia container');
      offset = bytes.indexOf(Buffer.from('4e4be4adeeca4569', 'hex'));
      assert.ok(offset > 0);
      offset += 15;
      this.header = bytes.subarray(0, offset);
    }

    let read = () => {
      let value = 0;
      while (offset < bytes.length) {
        let byte = bytes[offset++];
        value = value * 128 + (byte & 127);
        if (byte < 128) {
          return value;
        }
      }
      assert.fail('Truncated integer');
    };

    let key = read() === 0;
    let video = read() === 0;
    let timestamp = read() - 16384 - 10 * (video === true ? 90000 : 48000);
    let size = read();
    let data = bytes.subarray(offset + 4);
    assert.equal(data.length, size);
    let frame = { track: video === true ? 'video' : 'audio', timestamp, key, data };
    this.frames.push(frame);
    this.writableNeedDrain = this.receive?.(frame) === false;
    return this.writableNeedDrain === false;
  }

  end() {
    this.writable = false;
  }
}
