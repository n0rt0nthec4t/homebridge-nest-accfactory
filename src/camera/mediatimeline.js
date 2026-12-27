// MediaTimeline
// Part of homebridge-nest-accfactory
//
// Shared retention for complete encoded media in independent video and audio rings.
//
// Responsibilities:
// - Keep stable track indexes through eviction and source resets
// - Enforce shared item and payload-byte bounds without waiting for readers
// - Trim by monotonic arrival time and seek delivery watermarks within a decode-ordered track
// - Retain frame payloads and their original decoder configuration references
//
// Notes:
// - Streamer owns the time-retention policy, reader cursors and decoder recovery
// - A stalled reader cannot pin this buffer or block current source media
// - Default capacity is per ring; maximum items and bytes are shared across both
//
// Code version 2026.12.27
// Mark Hulskamp
'use strict';

// Define our modules
import RingBuffer from '../ringbuffer.js';

// Define constants
const DEFAULT_MAX_ITEMS = 8192;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

// MediaTimeline object
export default class MediaTimeline {
  #tracks = {};
  #bytes = 0;
  #maxItems = undefined;
  #maxBytes = undefined;

  constructor(maxItems = DEFAULT_MAX_ITEMS, maxBytes = DEFAULT_MAX_BYTES) {
    if (Number.isInteger(maxItems) !== true || maxItems <= 0 || Number.isSafeInteger(maxBytes) !== true || maxBytes <= 0) {
      throw new RangeError('Media retention requires positive item and byte limits');
    }

    this.#maxItems = maxItems;
    this.#maxBytes = maxBytes;

    for (let type of ['video', 'audio']) {
      this.#tracks[type] = new RingBuffer(0, undefined, maxItems);
    }
  }

  get size() {
    return this.#tracks.video.size + this.#tracks.audio.size;
  }

  get retainedBytes() {
    return this.#bytes;
  }

  start(type) {
    return this.#tracks[type].startIndex;
  }

  end(type) {
    return this.#tracks[type].tailIndex;
  }

  get(type, index) {
    return this.#tracks[type].at(index);
  }

  add(item, cutoffTime) {
    if (item?.type !== 'video' && item?.type !== 'audio') {
      return undefined;
    }

    if (Number.isFinite(item.arrivedAt) !== true || Number.isFinite(item.time) !== true ||
      Number.isFinite(item.bytes) !== true || item.bytes < 0 || item.bytes > this.#maxBytes) {
      return undefined;
    }

    let track = this.#tracks[item.type];
    this.trim(cutoffTime, item.bytes);
    item.index = track.tailIndex;
    track.push(item);
    this.#bytes += item.bytes;

    return item.index;
  }

  // Expiry and admission share the same oldest-first eviction order.
  trim(cutoffTime, incomingBytes) {
    let before = this.size;
    let limit = incomingBytes === undefined ? this.#maxItems : this.#maxItems - 1;
    let bytes = this.#maxBytes - (incomingBytes ?? 0);
    let cutoff = Number.isFinite(cutoffTime) === true ? cutoffTime : -Infinity;
    while (this.size > 0) {
      let video = this.#tracks.video.getByOffset(0);
      let audio = this.#tracks.audio.getByOffset(0);
      let oldest = video !== undefined && (audio === undefined || video.arrivedAt <= audio.arrivedAt) ? video : audio;
      if (oldest.arrivedAt >= cutoff && this.size <= limit && this.#bytes <= bytes) {
        break;
      }
      this.#bytes -= oldest.bytes;
      this.#tracks[oldest.type].shift(1);
    }
    return before - this.size;
  }

  seek(type, time) {
    let track = this.#tracks[type];
    let left = 0;
    let right = track.size;

    // Streamer supplies nondecreasing delivery watermarks, separate from video
    // PTS. Equal watermarks preserve decode order for reference/B-frame groups.
    // Binary seek returns the first unit in a group without sorting its payloads.
    while (left < right) {
      let middle = (left + right) >>> 1;
      if (track.getByOffset(middle).time < time) {
        left = middle + 1;
      } else {
        right = middle;
      }
    }

    return track.startIndex + left;
  }

  clear(type = undefined) {
    // A microphone mute discards queued audio without disturbing video or its IDR.
    if (type !== undefined) {
      let track = this.#tracks[type];
      for (let index = 0; index < track.size; index++) {
        this.#bytes -= track.getByOffset(index).bytes;
      }
      track.clear(track.tailIndex);
      return;
    }

    // Preserve track indexes across generations so old cursors cannot alias new data.
    for (let track of Object.values(this.#tracks)) {
      track.clear(track.tailIndex);
    }

    this.#bytes = 0;
  }
}
