// H265 helpers
// Part of homebridge-nest-accfactory
//
// H.265 (HEVC) NAL unit and RTP payload handling.
//
// Provides:
// - Annex-B and raw single-NAL parsing
// - VPS, SPS and PPS identifiers, profile, level, chroma format, bit depth and display dimensions
// - RTP payload inspection, timestamp-group checks, AP parsing and FU reconstruction
//   for non-interleaved streams (RFC 7798, sprop-max-don-diff=0)
//
// Callers own packet ordering, access-unit assembly, decoder recovery, media
// timing and transport lifecycle. Each instance holds one source's decoder
// configuration. Static RTP helpers use the caller's fragment state.
//
// Code version 2026.12.21
// Mark Hulskamp
'use strict';

// Define node.js modules
import { Buffer } from 'node:buffer';

// Define constants
// Match the WebRTC keyframe and reorder bounds, including runs of tiny fragments.
const MAX_NAL_BYTES = 4 * 1024 * 1024;
const MAX_FRAGMENTS = 4096;
const PREFIX = Buffer.from([0x00, 0x00, 0x01]);

// H265 utility object
export default class H265 {
  static FORMAT = 'hevc';
  static NALUS = {
    HEADER_BYTES: 2,
    START_CODE: Buffer.from([0x00, 0x00, 0x00, 0x01]),
    TYPES: {
      RASL_N: 8,
      RASL_R: 9,
      BLA_W_LP: 16, // Broken Link Access
      BLA_W_RADL: 17,
      BLA_N_LP: 18,
      IDR_W_RADL: 19, // Instantaneous Decoder Refresh
      IDR_N_LP: 20,
      CRA_NUT: 21, // Clean Random Access
      VPS: 32,
      SPS: 33,
      PPS: 34,
      AUD: 35,
      AP: 48, // Aggregation Packet
      FU: 49, // Fragmentation Unit
    },
  };

  static PARAMETER_SETS = {
    [H265.NALUS.TYPES.VPS]: 'vps',
    [H265.NALUS.TYPES.SPS]: 'sps',
    [H265.NALUS.TYPES.PPS]: 'pps',
  };

  #config = undefined;
  #candidate = undefined; // At most one parsed recovery chain, separate from active state.
  #waitingForIRAP = true;

  // HEVC parameter sets may arrive separately. Retain one matching chain and
  // wait for a random access picture whenever the decoder configuration changes.
  prepareFrame(media, preview = false) {
    let previous = this.#config;
    let config = previous;
    let vps = media.codecConfig?.vps ?? previous?.vps;
    let sps = media.codecConfig?.sps ?? previous?.sps;
    let pps = media.codecConfig?.pps ?? previous?.pps;
    let picture = undefined;
    let ppsId = undefined;
    let headers = false;
    let types = H265.NALUS.TYPES;
    media.bytes = 0;
    for (let nal of media.nals) {
      let type = H265.getNALType(nal);
      if (type === undefined) {
        return false;
      }
      if (type === types.VPS || type === types.SPS || type === types.PPS) {
        headers = true;
        if (type === types.VPS) {
          vps = nal;
        } else if (type === types.SPS) {
          sps = nal;
        } else {
          pps = nal;
        }
        continue;
      }
      if (type < 32) {
        if (picture === undefined) {
          ppsId = H265.getSlicePPSId(nal);
          if (ppsId === undefined) {
            return false;
          }
        } else if (type !== picture || (nal[2] & 0x80) !== 0) {
          return false;
        }
        picture = type;
      }
      media.bytes += nal.length;
    }

    if (vps !== previous?.vps || sps !== previous?.sps || pps !== previous?.pps) {
      if ([vps, sps, pps].some((nal) => nal !== undefined && Buffer.isBuffer(nal) === false)) {
        return false;
      }
      if (previous === undefined || previous.vps?.equals(vps) !== true ||
        previous.sps?.equals(sps) !== true || previous.pps?.equals(pps) !== true) {
        let candidate = this.#candidate;
        if (candidate !== undefined && candidate.vps === vps && candidate.sps === sps && candidate.pps === pps) {
          config = candidate;
        } else {
          let video = H265.getParameterSetInfo(vps);
          let sequence = H265.getSPSInfo(sps);
          let parameter = H265.getParameterSetInfo(pps);
          let matched = sequence !== undefined && video?.vpsId === sequence.vpsId &&
            parameter?.spsId === sequence.spsId && H265.getNALType(vps) === types.VPS;
          config = Object.freeze({
            vps, sps, pps, width: sequence?.width, height: sequence?.height, ppsId: matched === true ? parameter.ppsId : undefined,
          });
        }
      }
    }

    media.keyFrame = H265.isKeyFrame(picture);
    if (preview === true) {
      this.#candidate = config;
      media.config = config;
      return media.keyFrame === true && config?.ppsId === ppsId;
    }
    if (config !== previous) {
      this.#config = config;
      this.#waitingForIRAP = true;
    }
    if (config === this.#candidate) {
      this.#candidate = undefined;
    }
    if (picture === undefined || this.#config?.ppsId !== ppsId || (this.#waitingForIRAP === true && media.keyFrame === false)) {
      return false;
    }
    this.#waitingForIRAP = false;
    media.rasl = picture === types.RASL_N || picture === types.RASL_R;
    // Each consumer adds the matching chain at its own start or recovery point.
    if (headers === true) {
      media.nals = media.nals.filter((nal) => (nal[0] >> 1) < types.VPS || (nal[0] >> 1) > types.PPS);
    }
    media.config = this.#config;
    return true;
  }

  // The forbidden bit must be clear and nuh_temporal_id_plus1 cannot be zero.
  static #type(data) {
    if (Buffer.isBuffer(data) === false || data.length < 3 || (data[0] & 0x80) !== 0 || (data[1] & 7) === 0) {
      return undefined;
    }
    return data[0] >> 1;
  }

  // RTP aggregation and fragmentation headers are never complete picture NALs.
  static getNALType(data) {
    let type = H265.#type(data);
    return type < H265.NALUS.TYPES.AP ? type : undefined;
  }

  static isVcl(type) {
    return type < H265.NALUS.TYPES.VPS;
  }

  static isKeyFrame(type) {
    // BLA, IDR and CRA pictures are random access points. A decoder joining
    // at a CRA must still discard leading pictures that need earlier references.
    return Number.isInteger(type) === true && type >= H265.NALUS.TYPES.BLA_W_LP && type <= H265.NALUS.TYPES.CRA_NUT;
  }

  // The first slice carries a PPS ID (unsigned Exp-Golomb, 0..63) after
  // first_slice_segment_in_pic_flag and, for IRAP pictures, one extra flag.
  // At most 15 bits are needed so no emulation-prevention bytes intervene.
  static getSlicePPSId(nal) {
    let type = H265.getNALType(nal);
    if (type === undefined || type >= 32 || (nal[2] & 0x80) === 0) {
      return undefined;
    }
    let offset = type >= 16 && type <= 23 ? 2 : 1;
    let bits = ((nal[2] << 8) | (nal[3] ?? 0)) << offset & 0xffff;
    let zeros = Math.clz32(bits) - 16;
    let length = zeros * 2 + 1;
    if (zeros > 6 || length + offset > (nal.length - 2) * 8) {
      return undefined;
    }
    let id = (bits >> (16 - length)) - 1;
    return id <= 63 ? id : undefined;
  }

  static getNALUnits(data) {
    if (Buffer.isBuffer(data) === false || data.length === 0) {
      return [];
    }

    // A valid two-byte HEVC header cannot begin with two zero bytes.
    if (data[0] !== 0 || data[1] !== 0) {
      let type = H265.getNALType(data);
      return type !== undefined ? [{ type, data }] : [];
    }

    let units = [];
    let prefix = data.indexOf(PREFIX);
    while (prefix !== -1) {
      let start = prefix + PREFIX.length;
      prefix = data.indexOf(PREFIX, start);
      let end = prefix === -1 ? data.length : prefix;
      // Exclude Annex-B padding and the extra zero of a four-byte prefix.
      while (end > start && data[end - 1] === 0) {
        end--;
      }
      if (end > start) {
        let nal = data.subarray(start, end);
        let type = H265.getNALType(nal);
        if (type === undefined) {
          return [];
        }
        units.push({ type, data: nal });
      }
    }
    return units;
  }

  // Read only the parameter-set prefix needed for matching and display.
  // The parameter sets themselves stay in their original escaped form.
  static getParameterSetInfo(nal) {
    let type = H265.#type(nal);
    if (type !== H265.NALUS.TYPES.VPS && type !== H265.NALUS.TYPES.SPS && type !== H265.NALUS.TYPES.PPS) {
      return undefined;
    }

    let offset = 2;
    let bits = 0;
    let byte = 0;
    let read = (count) => {
      let value = 0;
      while (count-- > 0) {
        if (bits === 0) {
          if (nal[offset] === 3 && nal[offset - 1] === 0 && nal[offset - 2] === 0) {
            offset++;
          }
          if (offset >= nal.length) {
            throw new RangeError('Truncated HEVC parameter set');
          }
          byte = nal[offset++];
          bits = 8;
        }
        value = (value << 1) | ((byte >> --bits) & 1);
      }
      return value;
    };
    let readUE = () => {
      let zeros = 0;
      while (read(1) === 0) {
        if (++zeros > 16) {
          throw new RangeError('HEVC parameter exceeds supported range');
        }
      }
      return 2 ** zeros - 1 + read(zeros);
    };

    try {
      if (type === H265.NALUS.TYPES.PPS) {
        let ppsId = readUE();
        let spsId = readUE();
        return ppsId <= 63 && spsId <= 15 ? { ppsId, spsId } : undefined;
      }

      let vpsId = read(4);
      if (type === H265.NALUS.TYPES.VPS) {
        read(8); // Base-layer flags and vps_max_layers_minus1
      }
      let subLayers = read(3);
      read(1); // Temporal nesting
      if (subLayers > 6 || (type === H265.NALUS.TYPES.VPS && read(16) !== 0xffff)) {
        return undefined;
      }

      // The general profile occupies 88 bits including compatibility and
      // constraint flags. Each optional sub-layer profile has the same size.
      let profileIdc = read(8) & 31;
      read(80);
      let levelIdc = read(8);
      if (type === H265.NALUS.TYPES.VPS) {
        return { vpsId, profileIdc, levelIdc };
      }
      if (subLayers > 0) {
        let flags = read(16); // Includes reserved bits after the presence flags
        for (let i = 0; i < subLayers; i++) {
          if ((flags & 0x8000) !== 0) {
            read(88);
          }
          if ((flags & 0x4000) !== 0) {
            read(8);
          }
          flags <<= 2;
        }
      }

      let spsId = readUE();
      let chromaFormatIdc = readUE();
      if (spsId > 15 || chromaFormatIdc > 3) {
        return undefined;
      }
      if (chromaFormatIdc === 3) {
        read(1); // separate_colour_plane_flag
      }
      let width = readUE();
      let height = readUE();
      if (read(1) === 1) {
        // Conformance window offsets are measured in chroma samples.
        width -= (readUE() + readUE()) * (chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1);
        height -= (readUE() + readUE()) * (chromaFormatIdc === 1 ? 2 : 1);
      }
      let bitDepthLuma = 8 + readUE();
      let bitDepthChroma = 8 + readUE();
      if (width <= 0 || height <= 0 || bitDepthLuma > 16 || bitDepthChroma > 16) {
        return undefined;
      }
      return { width, height, profileIdc, levelIdc, chromaFormatIdc, bitDepthLuma, bitDepthChroma, vpsId, spsId };
    } catch {
      return undefined;
    }
  }

  static getSPSInfo(sps) {
    return H265.#type(sps) === H265.NALUS.TYPES.SPS ? H265.getParameterSetInfo(sps) : undefined;
  }

  // Reject the entire AP on a malformed length or nested packet. Returning
  // a partial set could pair a new keyframe with stale decoder parameters.
  static getAggregationUnits(payload) {
    if (H265.#type(payload) !== H265.NALUS.TYPES.AP) {
      return [];
    }
    let units = [];
    let offset = 2;
    while (offset + 2 <= payload.length) {
      let size = payload.readUInt16BE(offset);
      offset += 2;
      if (offset + size > payload.length) {
        return [];
      }
      let data = payload.subarray(offset, offset + size);
      let type = H265.#type(data);
      if (type === undefined || type >= H265.NALUS.TYPES.AP) {
        return [];
      }
      units.push({ type, data });
      offset += size;
    }
    return offset === payload.length && units.length >= 2 ? units : [];
  }

  static #validFu(payload) {
    return payload.length > 3 && (payload[2] & 0xc0) !== 0xc0 && (payload[2] & 63) < H265.NALUS.TYPES.AP;
  }

  static getPayloadInfo(payload) {
    let type = H265.#type(payload);
    let info = { hasKeyFrame: false, hasFragmentedNal: false, hasFragmentStart: false, hasFragmentEnd: false };
    if (type === H265.NALUS.TYPES.AP) {
      info.units = H265.getAggregationUnits(payload);
      if (info.units.length === 0) {
        info.failure = 'ap-invalid';
      }
      info.hasKeyFrame = info.units.some((unit) => H265.isKeyFrame(unit.type));
    } else if (type === H265.NALUS.TYPES.FU) {
      if (H265.#validFu(payload) === true) {
        info.hasFragmentedNal = true;
        info.hasFragmentStart = (payload[2] & 0x80) !== 0;
        info.hasFragmentEnd = (payload[2] & 0x40) !== 0;
        info.hasKeyFrame = H265.isKeyFrame(payload[2] & 63);
      }
    } else {
      info.hasKeyFrame = H265.isKeyFrame(type);
    }
    return info;
  }

  static isTimestampGroupComplete(group, hasSequenceGap = false) {
    return group?.markerSeen === true && hasSequenceGap === false &&
      (group.hasFragmentedNal !== true || (group.hasFragmentStart === true && group.hasFragmentEnd === true));
  }

  static resetFragmentState(state) {
    if (typeof state !== 'object' || state === null) {
      return;
    }
    state.fuParts = [];
    state.fuBytes = 0;
    state.fuNalType = undefined;
    state.fuRtpTimestamp = undefined;
    state.fuFirstPacketTime = undefined;
    state.fuLastSequence = undefined;
  }

  // Write directly into the outgoing RTP packet without copying the NAL.
  static writeFragmentHeader(data, offset, payload, start, end) {
    // RFC 7798 preserves the layer ID and temporal ID in every fragment.
    data[offset] = (payload[0] & 0x81) | (H265.NALUS.TYPES.FU << 1);
    data[offset + 1] = payload[1];
    data[offset + 2] = (payload[0] >> 1) | (start === 2 ? 0x80 : 0) | (end === payload.length ? 0x40 : 0);
  }

  // RFC 7798 FU headers replace the original NAL type. Keep the layer and
  // temporal IDs intact and concatenate only once, after the final fragment.
  static acceptFu(state, payload, context = {}) {
    let { sequenceNumber, rtpTimestamp, receivedAt } = context;
    if (
      typeof state !== 'object' || state === null || H265.#type(payload) !== H265.NALUS.TYPES.FU || H265.#validFu(payload) === false ||
      Number.isInteger(sequenceNumber) === false || sequenceNumber < 0 || sequenceNumber > 0xffff ||
      Number.isInteger(rtpTimestamp) === false || rtpTimestamp < 0 || rtpTimestamp > 0xffffffff
    ) {
      H265.resetFragmentState(state);
      return { ok: false, reason: 'invalid' };
    }

    let nalType = payload[2] & 63;
    let header = ((payload[0] & 1) | (nalType << 1)) << 8 | payload[1];
    let start = (payload[2] & 0x80) !== 0;
    let end = (payload[2] & 0x40) !== 0;
    let interrupted = false;
    if (start === true) {
      interrupted = state.fuParts?.length > 0;
      let first = Buffer.allocUnsafe(2);
      first.writeUInt16BE(header);
      state.fuParts = [first];
      state.fuBytes = 2;
      state.fuNalType = nalType;
      state.fuRtpTimestamp = rtpTimestamp;
      state.fuFirstPacketTime = receivedAt ?? Date.now();
    } else {
      if (state.fuRtpTimestamp !== rtpTimestamp || state.fuParts?.[0]?.readUInt16BE() !== header) {
        H265.resetFragmentState(state);
        return { ok: false, reason: 'orphan' };
      }
      let expectedSequenceNumber = (state.fuLastSequence + 1) & 0xffff;
      if (sequenceNumber !== expectedSequenceNumber) {
        H265.resetFragmentState(state);
        return { ok: false, reason: 'gap', expectedSequenceNumber };
      }
    }

    state.fuBytes += payload.length - 3;
    if (state.fuBytes > MAX_NAL_BYTES || state.fuParts.length > MAX_FRAGMENTS) {
      H265.resetFragmentState(state);
      return { ok: false, reason: 'limit' };
    }
    state.fuParts.push(payload.subarray(3));
    state.fuLastSequence = sequenceNumber;
    let result = { ok: true, complete: end, nalType, start, end, interrupted };
    if (end === true) {
      result.data = Buffer.concat(state.fuParts, state.fuBytes);
      result.bytes = state.fuBytes;
      H265.resetFragmentState(state);
    }
    return result;
  }
}
