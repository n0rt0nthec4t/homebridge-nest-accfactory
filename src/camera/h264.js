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
// Code version 2026.12.23
// Mark Hulskamp
'use strict';

// Define node.js modules
import { Buffer } from 'node:buffer';

// Define constants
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
    let sps = media.codecConfig?.sps ?? previous?.sps;
    let pps = media.codecConfig?.pps ?? previous?.pps;
    media.hasSPS = false;
    media.hasPPS = false;
    media.bytes = 0;
    for (let nal of media.nals) {
      let type = H264.getNALType(nal);
      if (type === undefined) {
        return false;
      }
      media.bytes += nal.length;
      if (type === H264.NALUS.TYPES.SPS) {
        sps = nal;
        media.hasSPS = true;
      } else if (type === H264.NALUS.TYPES.PPS) {
        pps = nal;
        media.hasPPS = true;
      }
    }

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
    if (preview === true) {
      this.#candidate = config;
    } else {
      this.#config = config;
      if (config === this.#candidate) {
        this.#candidate = undefined;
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

  // SPS metadata
  static getSPSInfo(sps) {
    let rbsp = undefined;
    let bitOffset = 0;
    let bitLength = 0;
    let profileIdc = 0;
    let levelIdc = 0;
    let chromaFormatIdc = 1;
    let picWidthInMbsMinus1 = 0;
    let picHeightInMapUnitsMinus1 = 0;
    let frameMbsOnlyFlag = 1;
    let frameCropLeftOffset = 0;
    let frameCropRightOffset = 0;
    let frameCropTopOffset = 0;
    let frameCropBottomOffset = 0;
    let cropUnitX = 1;
    let cropUnitY = 2;
    let r = 0;
    let w = 0;
    let picOrderCntType = 0;
    let width = 0;
    let height = 0;
    let truncated = false;

    // Decode display size and basic profile metadata from one SPS NAL payload.
    if (Buffer.isBuffer(sps) !== true || sps.length < 4 || (sps[0] & 0x1f) !== H264.NALUS.TYPES.SPS) {
      return undefined;
    }

    try {
      rbsp = Buffer.allocUnsafe(sps.length);

      while (r < sps.length) {
        if (r + 2 < sps.length && sps[r] === 0x00 && sps[r + 1] === 0x00 && sps[r + 2] === 0x03) {
          rbsp[w++] = 0x00;
          rbsp[w++] = 0x00;
          r += 3;
          continue;
        }

        rbsp[w++] = sps[r++];
      }

      rbsp = rbsp.subarray(0, w);
      bitLength = rbsp.length * 8;

      // Minimal SPS bit reader for Exp-Golomb coded fields. Reads fail closed:
      // a truncated SPS returns undefined instead of inventing zero bits.
      let readBit = () => {
        let byteOffset = 0;
        let value = 0;

        if (bitOffset >= bitLength) {
          truncated = true;
          return 0;
        }

        byteOffset = bitOffset >> 3;
        value = (rbsp[byteOffset] >> (7 - (bitOffset & 0x07))) & 0x01;
        bitOffset++;

        return value;
      };

      let readBits = (count) => {
        let value = 0;

        if (count < 0 || bitOffset + count > bitLength) {
          truncated = true;
          return 0;
        }

        while (count-- > 0) {
          value = (value << 1) | readBit();
        }

        return value >>> 0;
      };

      let readUE = () => {
        let zeros = 0;
        let value = 0;

        while (bitOffset < bitLength && readBit() === 0) {
          zeros++;
        }

        if (truncated === true) {
          return 0;
        }

        value = Math.pow(2, zeros) - 1;

        if (zeros > 0) {
          value += readBits(zeros);
        }

        return value >>> 0;
      };

      let readSE = () => {
        let value = readUE();

        return (value & 1) === 0 ? -(value >>> 1) : (value + 1) >>> 1;
      };

      readBits(8); // nal_unit_type header byte
      profileIdc = readBits(8); // profile_idc
      readBits(8); // constraint_set_flags
      levelIdc = readBits(8); // level_idc
      readUE(); // seq_parameter_set_id

      if (
        profileIdc === 100 ||
        profileIdc === 110 ||
        profileIdc === 122 ||
        profileIdc === 244 ||
        profileIdc === 44 ||
        profileIdc === 83 ||
        profileIdc === 86 ||
        profileIdc === 118 ||
        profileIdc === 128 ||
        profileIdc === 138 ||
        profileIdc === 139 ||
        profileIdc === 134 ||
        profileIdc === 135
      ) {
        chromaFormatIdc = readUE();

        if (chromaFormatIdc === 3) {
          readBit();
        }

        readUE(); // bit_depth_luma_minus8
        readUE(); // bit_depth_chroma_minus8
        readBit(); // qpprime_y_zero_transform_bypass_flag

        if (readBit() === 1) {
          let count = chromaFormatIdc !== 3 ? 8 : 12;
          let i = 0;

          while (i < count) {
            if (readBit() === 1) {
              let size = i < 6 ? 16 : 64;
              let last = 8;
              let next = 8;
              let j = 0;

              while (j < size) {
                if (next !== 0) {
                  next = (last + readSE() + 256) % 256;
                }

                last = next === 0 ? last : next;
                j++;
              }
            }

            i++;
          }
        }
      }

      readUE(); // log2_max_frame_num_minus4
      picOrderCntType = readUE();

      if (picOrderCntType === 0) {
        readUE(); // log2_max_pic_order_cnt_lsb_minus4
      }

      if (picOrderCntType === 1) {
        let i = 0;
        let count = 0;

        readBit(); // delta_pic_order_always_zero_flag
        readSE(); // offset_for_non_ref_pic
        readSE(); // offset_for_top_to_bottom_field
        count = readUE(); // num_ref_frames_in_pic_order_cnt_cycle

        while (i < count) {
          readSE(); // offset_for_ref_frame[i]
          i++;
        }
      }

      readUE(); // max_num_ref_frames
      readBit(); // gaps_in_frame_num_value_allowed_flag

      picWidthInMbsMinus1 = readUE();
      picHeightInMapUnitsMinus1 = readUE();
      frameMbsOnlyFlag = readBit();

      if (frameMbsOnlyFlag === 0) {
        readBit(); // mb_adaptive_frame_field_flag
      }

      readBit(); // direct_8x8_inference_flag

      if (readBit() === 1) {
        frameCropLeftOffset = readUE();
        frameCropRightOffset = readUE();
        frameCropTopOffset = readUE();
        frameCropBottomOffset = readUE();
      }

      if (chromaFormatIdc === 1 || chromaFormatIdc === 2) {
        cropUnitX = 2;
      }

      cropUnitY = chromaFormatIdc === 1 ? 2 * (2 - frameMbsOnlyFlag) : 2 - frameMbsOnlyFlag;
      width = (picWidthInMbsMinus1 + 1) * 16 - (frameCropLeftOffset + frameCropRightOffset) * cropUnitX;
      height = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 - (frameCropTopOffset + frameCropBottomOffset) * cropUnitY;

      if (truncated === true || Number.isInteger(width) !== true || Number.isInteger(height) !== true || width <= 0 || height <= 0) {
        return undefined;
      }

      return {
        width: width,
        height: height,
        profileIdc: profileIdc,
        levelIdc: levelIdc,
        chromaFormatIdc: chromaFormatIdc,
      };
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
    let part = undefined;
    if (start === true) {
      previousParts = Array.isArray(state.fuParts) === true ? state.fuParts.length : 0;
      previousNalType = Number.isInteger(state.fuNalType) === true ? state.fuNalType : 0;
      H264.resetFragmentState(state);
      state.fuRtpTimestamp = rtpTimestamp;
      state.fuNalType = nalType;
      state.fuFirstPacketTime = Number.isFinite(context.receivedAt) === true ? context.receivedAt : Date.now();

      // Replace the FU-A header with the original NAL header.
      part = Buffer.allocUnsafe(payload.length - 1);
      part[0] = (payload[0] & 0x60) | nalType;
      payload.copy(part, 1, 2);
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
      part = payload.subarray(2);
    }

    state.fuParts.push(part);
    state.fuBytes += part.length;
    state.fuLastSequence = sequenceNumber;
    let result = { ok: true, complete: end, nalType, start, end, interrupted: previousParts > 0, previousNalType, previousParts };
    if (end === true) {
      if (state.fuBytes <= 0) {
        return { ok: false, reason: 'invalid', nalType, start, end };
      }
      result.data = Buffer.concat(state.fuParts, state.fuBytes);
      result.bytes = result.data.length;
      H264.resetFragmentState(state);
    }
    return result;
  }

  // Retain the RTP-specific name for existing callers.
  static acceptFuA = H264.acceptFu;
}
