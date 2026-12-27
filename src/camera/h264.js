// H264 helpers
// Part of homebridge-nest-accfactory
//
// H.264 (AVC) NAL unit and RTP payload handling.
//
// Provides:
// - Annex-B and raw single-NAL parsing
// - SPS metadata including profile, level, chroma format and display dimensions
// - RTP payload inspection, timestamp-group checks and FU-A reconstruction (RFC 6184)
//
// Callers own packet ordering, access-unit assembly, decoder recovery, media
// timing and transport lifecycle. Each instance holds one source's decoder
// configuration. Static RTP helpers use the caller's fragment state.
//
// Code version 2026.12.27
// Mark Hulskamp
'use strict';

// Define node.js modules
import { Buffer } from 'node:buffer';

// Define our modules
import { parameterSetReader } from '../utils.js';

// Define constants
const EXTENDED_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
const PREFIX = Buffer.from([0x00, 0x00, 0x01]);

// H264 utility object
export default class H264 {
  static FORMAT = 'h264';
  static NALUS = {
    HEADER_BYTES: 1,
    START_CODE: Buffer.from([0x00, 0x00, 0x00, 0x01]),
    TYPES: {
      SLICE_NON_IDR: 1,
      SLICE_PART_A: 2,
      SLICE_PART_B: 3,
      SLICE_PART_C: 4,
      IDR: 5, // Instantaneous Decoder Refresh
      SEI: 6,
      SPS: 7,
      PPS: 8,
      AUD: 9,
      END_SEQUENCE: 10,
      END_STREAM: 11,
      STAP_A: 24,
      FU_A: 28,
    },
  };

  // Only complete single NALs belong in an access unit.
  static getNALType(data) {
    if (Buffer.isBuffer(data) === false || data.length === 0 || (data[0] & 0x80) !== 0) {
      return undefined;
    }
    let type = data[0] & 31;
    return type > 0 && type < H264.NALUS.TYPES.STAP_A ? type : undefined;
  }

  static PARAMETER_SETS = {
    [H264.NALUS.TYPES.SPS]: 'sps',
    [H264.NALUS.TYPES.PPS]: 'pps',
  };

  #config = undefined;
  #candidate = undefined; // At most one parsed recovery chain, separate from active state.

  // Keep the transport's keyframe decision. Some sources deliver SPS/PPS
  // separately and others already include them in the access unit.
  prepareFrame(media, preview = false) {
    let previous = this.#config;
    let config = previous;
    let inBandSPS = undefined;
    let inBandPPS = undefined;
    media.bytes = 0;
    for (let nal of media.nals) {
      let type = H264.getNALType(nal);
      if (type === undefined) {
        return false;
      }
      media.bytes += nal.length;
      if (type === H264.NALUS.TYPES.SPS) {
        inBandSPS = nal;
      } else if (type === H264.NALUS.TYPES.PPS) {
        inBandPPS = nal;
      }
    }

    let sps = inBandSPS ?? media.codecConfig?.sps ?? previous?.sps;
    let pps = inBandPPS ?? media.codecConfig?.pps ?? previous?.pps;
    if (sps !== previous?.sps || pps !== previous?.pps) {
      if ((sps !== undefined && H264.getNALType(sps) !== H264.NALUS.TYPES.SPS) ||
        (pps !== undefined && H264.getNALType(pps) !== H264.NALUS.TYPES.PPS)) {
        return false;
      }
      // Repeated headers may be new views of the same bytes.
      if ((sps !== previous?.sps && previous?.sps?.equals(sps) !== true) ||
        (pps !== previous?.pps && previous?.pps?.equals(pps) !== true)) {
        let candidate = this.#candidate;
        if (candidate !== undefined && candidate.sps === sps && candidate.pps === pps) {
          config = candidate;
        } else {
          let info = sps === undefined ? undefined : H264.getSPSInfo(sps);
          config = Object.freeze({ sps, pps, width: info?.width, height: info?.height });
        }
      }
    }

    // A delta cannot use the previous picture as a reference at a new size.
    // Keep the new headers for the next IDR without changing the active decoder.
    if (media.keyFrame !== true && config !== previous && previous?.width !== undefined && config?.width !== undefined &&
      (config.width !== previous.width || config.height !== previous.height)) {
      return false;
    }
    if (preview === true) {
      this.#candidate = config;
    } else {
      this.#config = config;
      if (config === this.#candidate) {
        this.#candidate = undefined;
      }
    }
    // Prepare one decoder entry for all readers. Keep complete in-band
    // headers intact and replace a partial pair in SPS/PPS order.
    if (preview === false && sps !== undefined && pps !== undefined && (media.keyFrame === true || config !== previous)) {
      if (inBandSPS !== undefined && inBandPPS !== undefined) {
        media.startNals = media.nals;
      } else {
        let payload = inBandSPS === undefined && inBandPPS === undefined
          ? media.nals : media.nals.filter((nal) => H264.PARAMETER_SETS[nal[0] & 31] === undefined);
        media.startNals = [config.sps, config.pps, ...payload];
      }
    }
    media.config = config;
    return true;
  }

  static isVcl(type) {
    return type === H264.NALUS.TYPES.SLICE_NON_IDR || H264.isKeyFrame(type);
  }

  static isKeyFrame(type) {
    return type === H264.NALUS.TYPES.IDR;
  }

  static getNALUnits(data) {
    if (Buffer.isBuffer(data) === false || data.length === 0) {
      return [];
    }
    // A four-byte start code contains the same prefix one byte later.
    let prefix = data[0] === 0 && data[1] === 0 ? data.indexOf(PREFIX) : -1;
    if (prefix !== 0 && prefix !== 1) {
      return [{ type: data[0] & 31, data }];
    }

    let units = [];
    while (prefix !== -1) {
      let start = prefix + PREFIX.length;
      prefix = data.indexOf(PREFIX, start);
      let end = prefix === -1 ? data.length : prefix;
      if (prefix > start && data[prefix - 1] === 0) {
        end--;
      }
      if (end > start) {
        units.push({ type: data[start] & 31, data: data.subarray(start, end) });
      }
    }
    return units;
  }

  // Read just the SPS prefix needed for display dimensions. Skip emulation
  // prevention bytes in place, leaving the original escaped NAL for the decoder.
  static getSPSInfo(sps) {
    if (Buffer.isBuffer(sps) === false || (sps[0] & 31) !== H264.NALUS.TYPES.SPS) {
      return;
    }
    let { read, readUE } = parameterSetReader(sps, 1, 31);
    try {
      let profileIdc = read(8);
      read(8); // constraint flags
      let levelIdc = read(8);
      readUE(); // seq_parameter_set_id
      let chromaFormatIdc = 1;
      if (EXTENDED_PROFILES.has(profileIdc) === true) {
        chromaFormatIdc = readUE();
        if (chromaFormatIdc === 3) {
          read(1); // separate_colour_plane_flag
        }
        readUE(); // luma bit depth
        readUE(); // chroma bit depth
        read(1); // transform bypass
        if (read(1) === 1) {
          // A zero nextScale terminates the coded deltas for this list.
          let lists = chromaFormatIdc === 3 ? 12 : 8;
          for (let index = 0; index < lists; index++) {
            if (read(1) === 0) {
              continue;
            }
            let scale = 8;
            let size = index < 6 ? 16 : 64;
            for (let entry = 0; entry < size && scale !== 0; entry++) {
              let code = readUE();
              let delta = (code & 1) === 0 ? -(code >>> 1) : (code + 1) >>> 1;
              scale = (scale + delta) & 255;
            }
          }
        }
      }
      readUE(); // log2_max_frame_num_minus4
      let order = readUE();
      if (order === 0) {
        readUE(); // log2_max_pic_order_cnt_lsb_minus4
      } else if (order === 1) {
        read(1); // delta_pic_order_always_zero_flag
        // Signed offsets occupy the same number of bits as unsigned codes.
        readUE();
        readUE();
        let cycle = readUE();
        if (cycle > 255) {
          return;
        }
        for (let index = 0; index < cycle; index++) {
          readUE();
        }
      }

      readUE(); // max_num_ref_frames
      read(1); // gaps_in_frame_num_value_allowed_flag
      let width = (readUE() + 1) * 16;
      let height = (readUE() + 1) * 16;
      let fields = 2 - read(1);
      height *= fields;
      if (fields === 2) {
        read(1); // mb_adaptive_frame_field_flag
      }
      read(1); // direct_8x8_inference_flag
      if (read(1) === 1) {
        let cropX = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
        let cropY = chromaFormatIdc === 1 ? 2 * fields : fields;
        width -= (readUE() + readUE()) * cropX;
        height -= (readUE() + readUE()) * cropY;
      }
      if (width > 0 && height > 0) {
        return { width, height, profileIdc, levelIdc, chromaFormatIdc };
      }
    } catch {
      return undefined;
    }
  }

  // RTP payload inspection and fragment reconstruction
  static resetFragmentState(state) {
    // Clear only the in-progress FU-A reconstruction fields. Callers keep
    // pending access-unit state, recovery state, and timing policy outside here.
    if (typeof state !== 'object' || state === null) {
      return;
    }

    state.fuParts = [];
    state.fuBytes = 0;
    state.fuNalType = 0;
    state.fuRtpTimestamp = undefined;
    state.fuFirstPacketTime = undefined;
    state.fuLastSequence = undefined;
  }

  static getPayloadInfo(payload) {
    let info = { hasKeyFrame: false, hasKeyFrameStart: false, hasFragmentedNal: false, hasFragmentStart: false, hasFragmentEnd: false };
    if (Buffer.isBuffer(payload) === false || payload.length === 0) {
      return info;
    }

    let type = payload[0] & 31;
    if (type === H264.NALUS.TYPES.FU_A && payload.length >= 2) {
      info.hasFragmentedNal = true;
      info.hasFragmentStart = (payload[1] & 0x80) !== 0;
      info.hasFragmentEnd = (payload[1] & 0x40) !== 0;
      info.hasKeyFrame = H264.isKeyFrame(payload[1] & 31);
      // first_mb_in_slice is unsigned Exp-Golomb. A leading one encodes macroblock zero.
      info.hasKeyFrameStart = info.hasKeyFrame === true && info.hasFragmentStart === true && (payload[2] & 0x80) !== 0;
    } else if (type === H264.NALUS.TYPES.STAP_A) {
      // Keep the parsed views for ordered assembly. Reject the entire STAP-A
      // if a later length or NAL header is invalid.
      info.units = [];
      let offset = 1;
      while (offset + 2 <= payload.length) {
        let length = payload.readUInt16BE(offset);
        offset += 2;
        if (length === 0 || offset + length > payload.length) {
          info.failure = 'stap-a-invalid';
          return info;
        }
        let data = payload.subarray(offset, offset + length);
        let unitType = H264.getNALType(data);
        if (unitType === undefined) {
          info.failure = 'stap-a-invalid';
          return info;
        }
        info.units.push({ type: unitType, data });
        if (H264.isKeyFrame(unitType) === true) {
          info.hasKeyFrame = true;
          info.hasKeyFrameStart = info.hasKeyFrameStart === true || (data[1] & 0x80) !== 0;
        }
        offset += length;
      }
      if (offset !== payload.length || info.units.length === 0) {
        info.failure = 'stap-a-invalid';
      }
    } else {
      info.hasKeyFrame = H264.isKeyFrame(type);
      info.hasKeyFrameStart = info.hasKeyFrame === true && (payload[1] & 0x80) !== 0;
    }
    return info;
  }

  static isTimestampGroupComplete(group, hasSequenceGap = false) {
    // A missing packet can also carry an entire slice in a multi-NAL picture.
    return group?.markerSeen === true && hasSequenceGap === false &&
      (group.hasKeyFrame !== true || group.hasKeyFrameStart !== false) &&
      (group.hasFragmentedNal !== true || (group.hasFragmentStart === true && group.hasFragmentEnd === true));
  }

  // Write directly into the outgoing RTP packet without copying the NAL.
  static writeFragmentHeader(data, offset, payload, start, end) {
    data[offset] = (payload[0] & 0xe0) | H264.NALUS.TYPES.FU_A;
    data[offset + 1] = (payload[0] & 0x1f) | (start === 1 ? 0x80 : 0) | (end === payload.length ? 0x40 : 0);
  }

  static acceptFu(state, payload, context = {}) {
    if (typeof state !== 'object' || state === null || Buffer.isBuffer(payload) === false || payload.length < 2) {
      return { ok: false, reason: 'invalid' };
    }

    let sequenceNumber = Number.isInteger(context.sequenceNumber) === true ? context.sequenceNumber : 0;
    let rtpTimestamp = Number.isInteger(context.rtpTimestamp) === true ? context.rtpTimestamp >>> 0 : 0;
    let start = (payload[1] & 0x80) !== 0;
    let end = (payload[1] & 0x40) !== 0;
    let nalType = payload[1] & 31;
    if (payload.length === 2) {
      return { ok: false, reason: 'invalid', nalType, start, end };
    }

    let previousParts = 0;
    let previousNalType = 0;
    if (start === true) {
      previousParts = Array.isArray(state.fuParts) === true ? state.fuParts.length : 0;
      previousNalType = Number.isInteger(state.fuNalType) === true ? state.fuNalType : 0;
      H264.resetFragmentState(state);
      state.fuRtpTimestamp = rtpTimestamp;
      state.fuNalType = nalType;
      state.fuFirstPacketTime = Number.isFinite(context.receivedAt) === true ? context.receivedAt : Date.now();

      // Reserve the original NAL header in the final buffer.
      state.fuBytes = H264.NALUS.HEADER_BYTES;
    } else {
      if (state.fuRtpTimestamp !== rtpTimestamp || typeof state.fuLastSequence !== 'number' ||
        Array.isArray(state.fuParts) === false || state.fuParts.length === 0) {
        return { ok: false, reason: 'orphan', nalType, start, end };
      }
      let mask = Number.isInteger(context.sequenceMask) === true ? context.sequenceMask : 0xffff;
      let expectedSequenceNumber = (state.fuLastSequence + 1) & mask;
      if (sequenceNumber !== expectedSequenceNumber) {
        return { ok: false, reason: 'gap', nalType: state.fuNalType, expectedSequenceNumber, start, end };
      }
    }

    state.fuParts.push(payload);
    state.fuBytes += payload.length - 2;
    state.fuLastSequence = sequenceNumber;
    let result = { ok: true, complete: end, nalType, start, end, interrupted: previousParts > 0, previousNalType, previousParts };
    if (end === true) {
      // Copy each fragment once, skipping the FU indicator and header.
      result.data = Buffer.allocUnsafe(state.fuBytes);
      result.data[0] = (state.fuParts[0][0] & 0x60) | state.fuNalType;
      let offset = H264.NALUS.HEADER_BYTES;
      for (let fragment of state.fuParts) {
        offset += fragment.copy(result.data, offset, 2);
      }
      if (offset !== state.fuBytes) {
        return { ok: false, reason: 'invalid', nalType, start, end };
      }
      result.bytes = offset;
      H264.resetFragmentState(state);
    }
    return result;
  }

  // Retain the RTP-specific name for existing callers.
  static acceptFuA = H264.acceptFu;
}
