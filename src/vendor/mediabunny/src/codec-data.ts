/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
// Subset based on patched Mediabunny 1.66.2; see THIRD_PARTY_NOTICES.md at the package root.
import { AVC_LEVEL_TABLE, type DtsFourCc, type VideoCodec, VP9_LEVEL_TABLE } from './codec';
import { assert, assertNever, getUint24, last, readExpGolomb, readSignedExpGolomb, type Rational, toDataView, toUint8Array, isChromium, popcount, setUint24 } from './misc';
import { Logging } from './logging';
import { type PacketType } from './packet';
import { AC3_SAMPLE_RATES, EAC3_REDUCED_SAMPLE_RATES } from '../shared/ac3-misc';
import { Bitstream } from '../shared/bitstream';
// References for AVC/HEVC code:
// ISO 14496-15
// Rec. ITU-T H.264
// Rec. ITU-T H.265
// https://stackoverflow.com/questions/24884827
export const AvcNalUnitType = { NON_IDR_SLICE: 1, SLICE_DPA: 2, SLICE_DPB: 3, SLICE_DPC: 4, IDR: 5, SEI: 6, SPS: 7, PPS: 8, AUD: 9, SPS_EXT: 13 } as const;
export type AvcNalUnitType = (typeof AvcNalUnitType)[keyof typeof AvcNalUnitType];
export const HevcNalUnitType = { RASL_N: 8, RASL_R: 9, BLA_W_LP: 16, RSV_IRAP_VCL23: 23, VPS_NUT: 32, SPS_NUT: 33, PPS_NUT: 34, AUD_NUT: 35, PREFIX_SEI_NUT: 39, SUFFIX_SEI_NUT: 40 } as const;
export type HevcNalUnitType = (typeof HevcNalUnitType)[keyof typeof HevcNalUnitType];
export type NalUnitLocation = {
    offset: number;
    length: number;
};
export const iterateNalUnitsInAnnexB = function* (packetData: Uint8Array): Generator<NalUnitLocation> {
    let i = 0;
    let nalStart = -1;
    while (i < packetData.length - 2) {
        const zeroIndex = packetData.indexOf(0, i);
        if (zeroIndex === -1 || zeroIndex >= packetData.length - 2) {
            break;
        }
        i = zeroIndex;
        let startCodeLength = 0;
        // Check for 4-byte start code (0x00000001)
        if (i + 3 < packetData.length
            && packetData[i + 1] === 0
            && packetData[i + 2] === 0
            && packetData[i + 3] === 1) {
            startCodeLength = 4;
        }
        else if (packetData[i + 1] === 0 && packetData[i + 2] === 1) {
            // Check for 3-byte start code (0x000001)
            startCodeLength = 3;
        }
        if (startCodeLength === 0) {
            i++;
            continue;
        }
        // If we had a previous NAL unit, yield it
        if (nalStart !== -1 && i > nalStart) {
            yield {
                offset: nalStart,
                length: i - nalStart,
            };
        }
        nalStart = i + startCodeLength;
        i = nalStart;
    }
    // Yield the last NAL unit if there is one
    if (nalStart !== -1 && nalStart < packetData.length) {
        yield {
            offset: nalStart,
            length: packetData.length - nalStart,
        };
    }
};
export const iterateNalUnitsInLengthPrefixed = function* (packetData: Uint8Array, lengthSize: 1 | 2 | 3 | 4): Generator<NalUnitLocation> {
    let offset = 0;
    const dataView = new DataView(packetData.buffer, packetData.byteOffset, packetData.byteLength);
    while (offset + lengthSize <= packetData.length) {
        let nalUnitLength: number;
        if (lengthSize === 1) {
            nalUnitLength = dataView.getUint8(offset);
        }
        else if (lengthSize === 2) {
            nalUnitLength = dataView.getUint16(offset, false);
        }
        else if (lengthSize === 3) {
            nalUnitLength = getUint24(dataView, offset, false);
        }
        else {
            assert(lengthSize === 4);
            nalUnitLength = dataView.getUint32(offset, false);
        }
        offset += lengthSize;
        yield {
            offset,
            length: nalUnitLength,
        };
        offset += nalUnitLength;
    }
};
export const iterateAvcNalUnits = (packetData: Uint8Array, decoderConfig: VideoDecoderConfig) => {
    if (decoderConfig.description) {
        const bytes = toUint8Array(decoderConfig.description);
        const lengthSizeMinusOne = bytes[4]! & 0b11;
        const lengthSize = (lengthSizeMinusOne + 1) as 1 | 2 | 3 | 4;
        return iterateNalUnitsInLengthPrefixed(packetData, lengthSize);
    }
    else {
        return iterateNalUnitsInAnnexB(packetData);
    }
};
export const extractNalUnitTypeForAvc = (byte: number) => {
    return byte & 0x1F;
};
export const removeEmulationPreventionBytes = (data: Uint8Array) => {
    const result = new Uint8Array(data.length); // The result can only be shorter
    const len = data.length;
    let resultLength = 0;
    for (let i = 0; i < len; i++) {
        // Look for the 0x000003 pattern
        if (i + 2 < len && data[i] === 0x00 && data[i + 1] === 0x00 && data[i + 2] === 0x03) {
            // Push the first two bytes
            result[resultLength++] = 0x00;
            result[resultLength++] = 0x00;
            i += 2; // Skip the 0x03 byte
        }
        else {
            result[resultLength++] = data[i]!;
        }
    }
    return result.subarray(0, resultLength);
};
export const concatNalUnitsInLengthPrefixed = (nalUnits: Uint8Array[], lengthSize: 1 | 2 | 3 | 4) => {
    const totalLength = nalUnits.reduce((a, b) => a + lengthSize + b.byteLength, 0);
    const result = new Uint8Array(totalLength);
    let offset = 0;
    for (const nalUnit of nalUnits) {
        const dataView = new DataView(result.buffer, result.byteOffset, result.byteLength);
        switch (lengthSize) {
            case 1:
                dataView.setUint8(offset, nalUnit.byteLength);
                break;
            case 2:
                dataView.setUint16(offset, nalUnit.byteLength, false);
                break;
            case 3:
                setUint24(dataView, offset, nalUnit.byteLength, false);
                break;
            case 4:
                dataView.setUint32(offset, nalUnit.byteLength, false);
                break;
        }
        offset += lengthSize;
        result.set(nalUnit, offset);
        offset += nalUnit.byteLength;
    }
    return result;
};
// Data specified in ISO 14496-15
export type AvcDecoderConfigurationRecord = {
    configurationVersion: number;
    avcProfileIndication: number;
    profileCompatibility: number;
    avcLevelIndication: number;
    lengthSizeMinusOne: number;
    sequenceParameterSets: Uint8Array[];
    pictureParameterSets: Uint8Array[];
    /** Derived while parsing this record, never serialized into avcC. */
    firstSpsInfo?: AvcSpsInfo;
    // Fields only for specific profiles:
    chromaFormat: number | null;
    bitDepthLumaMinus8: number | null;
    bitDepthChromaMinus8: number | null;
    sequenceParameterSetExt: Uint8Array[] | null;
};
/** Builds an AvcDecoderConfigurationRecord from an AVC packet in Annex B format. */
export const extractAvcDecoderConfigurationRecord = (packetData: Uint8Array): AvcDecoderConfigurationRecord | null => {
    try {
        const spsUnits: Uint8Array[] = [];
        const ppsUnits: Uint8Array[] = [];
        const spsExtUnits: Uint8Array[] = [];
        for (const loc of iterateNalUnitsInAnnexB(packetData)) {
            const nalUnit = packetData.subarray(loc.offset, loc.offset + loc.length);
            const type = extractNalUnitTypeForAvc(nalUnit[0]!);
            // The counts are capped at what the record can hold
            if (type === AvcNalUnitType.SPS && spsUnits.length < 31) {
                spsUnits.push(nalUnit);
            }
            else if (type === AvcNalUnitType.PPS && ppsUnits.length < 255) {
                ppsUnits.push(nalUnit);
            }
            else if (type === AvcNalUnitType.SPS_EXT && spsExtUnits.length < 255) {
                spsExtUnits.push(nalUnit);
            }
        }
        if (spsUnits.length === 0) {
            return null;
        }
        if (ppsUnits.length === 0) {
            return null;
        }
        // Let's get the first SPS for profile and level information
        const spsData = spsUnits[0]!;
        const spsInfo = parseAvcSps(spsData);
        if (!spsInfo) {
            return null;
        }
        const hasExtendedData = avcProfileHasExtendedConfigurationData(spsInfo.profileIdc);
        return {
            configurationVersion: 1,
            avcProfileIndication: spsInfo.profileIdc,
            profileCompatibility: spsInfo.constraintFlags,
            avcLevelIndication: spsInfo.levelIdc,
            lengthSizeMinusOne: 3, // Typically 4 bytes for length field
            sequenceParameterSets: spsUnits,
            pictureParameterSets: ppsUnits,
            firstSpsInfo: spsInfo,
            chromaFormat: hasExtendedData ? spsInfo.chromaFormatIdc : null,
            bitDepthLumaMinus8: hasExtendedData ? spsInfo.bitDepthLumaMinus8 : null,
            bitDepthChromaMinus8: hasExtendedData ? spsInfo.bitDepthChromaMinus8 : null,
            sequenceParameterSetExt: hasExtendedData ? spsExtUnits : null,
        };
    }
    catch (error) {
        Logging._error('Error building AVC Decoder Configuration Record:', error);
        return null;
    }
};
/** Serializes an AvcDecoderConfigurationRecord into the format specified in Section 5.3.3.1 of ISO 14496-15. */
export const serializeAvcDecoderConfigurationRecord = (record: AvcDecoderConfigurationRecord) => {
    const bytes: number[] = [];
    // Write header
    bytes.push(record.configurationVersion);
    bytes.push(record.avcProfileIndication);
    bytes.push(record.profileCompatibility);
    bytes.push(record.avcLevelIndication);
    bytes.push(0xFC | (record.lengthSizeMinusOne & 0x03)); // Reserved bits (6) + lengthSizeMinusOne (2)
    // Reserved bits (3) + numOfSequenceParameterSets (5)
    bytes.push(0xE0 | (record.sequenceParameterSets.length & 0x1F));
    // Write SPS
    for (const sps of record.sequenceParameterSets) {
        const length = sps.byteLength;
        bytes.push(length >> 8); // High byte
        bytes.push(length & 0xFF); // Low byte
        for (let i = 0; i < length; i++) {
            bytes.push(sps[i]!);
        }
    }
    bytes.push(record.pictureParameterSets.length);
    // Write PPS
    for (const pps of record.pictureParameterSets) {
        const length = pps.byteLength;
        bytes.push(length >> 8); // High byte
        bytes.push(length & 0xFF); // Low byte
        for (let i = 0; i < length; i++) {
            bytes.push(pps[i]!);
        }
    }
    if (avcProfileHasExtendedConfigurationData(record.avcProfileIndication)
        && record.chromaFormat !== null // Can happen if the data was too short
    ) {
        assert(record.bitDepthLumaMinus8 !== null);
        assert(record.bitDepthChromaMinus8 !== null);
        assert(record.sequenceParameterSetExt !== null);
        bytes.push(0xFC | (record.chromaFormat & 0x03)); // Reserved bits + chroma_format
        bytes.push(0xF8 | (record.bitDepthLumaMinus8 & 0x07)); // Reserved bits + bit_depth_luma_minus8
        bytes.push(0xF8 | (record.bitDepthChromaMinus8 & 0x07)); // Reserved bits + bit_depth_chroma_minus8
        bytes.push(record.sequenceParameterSetExt.length);
        // Write SPS Ext
        for (const spsExt of record.sequenceParameterSetExt) {
            const length = spsExt.byteLength;
            bytes.push(length >> 8); // High byte
            bytes.push(length & 0xFF); // Low byte
            for (let i = 0; i < length; i++) {
                bytes.push(spsExt[i]!);
            }
        }
    }
    return new Uint8Array(bytes);
};
/** Deserializes an AvcDecoderConfigurationRecord from the format specified in Section 5.3.3.1 of ISO 14496-15. */
export const deserializeAvcDecoderConfigurationRecord = (data: Uint8Array, allowInBandSps = false): AvcDecoderConfigurationRecord | null => {
    if (data.length < 7 || data[0] !== 1) {
        return null;
    }
    const view = toDataView(data);
    let offset = 6;
    // A subarray silently clamps an oversized end, including for the last PPS.
    const readParameterSets = (count: number, type: AvcNalUnitType) => {
        const sets: Uint8Array[] = [];
        for (let i = 0; i < count; i++) {
            if (offset + 2 > data.length) {
                return null;
            }
            const length = view.getUint16(offset, false);
            offset += 2;
            if (length < 2 || offset + length > data.length) {
                return null;
            }
            const header = data[offset]!;
            if ((header & 0x80) !== 0 || extractNalUnitTypeForAvc(header) !== type) {
                return null;
            }
            sets.push(data.subarray(offset, offset + length));
            offset += length;
        }
        return sets;
    };
    const sequenceParameterSets = readParameterSets(data[5]! & 0x1F, AvcNalUnitType.SPS);
    if (!sequenceParameterSets || offset >= data.length) {
        return null;
    }
    const pictureParameterSets = readParameterSets(data[offset++]!, AvcNalUnitType.PPS);
    if (!pictureParameterSets) {
        return null;
    }
    const record: AvcDecoderConfigurationRecord = {
        configurationVersion: data[0],
        avcProfileIndication: data[1]!,
        profileCompatibility: data[2]!,
        avcLevelIndication: data[3]!,
        lengthSizeMinusOne: data[4]! & 0x03,
        sequenceParameterSets,
        pictureParameterSets,
        chromaFormat: null,
        bitDepthLumaMinus8: null,
        bitDepthChromaMinus8: null,
        sequenceParameterSetExt: null,
    };
    // Older high-profile records omit the entire extension.
    if (offset < data.length && avcProfileHasExtendedConfigurationData(record.avcProfileIndication)) {
        if (offset + 4 > data.length) {
            return null;
        }
        record.chromaFormat = data[offset++]! & 0x03;
        record.bitDepthLumaMinus8 = data[offset++]! & 0x07;
        record.bitDepthChromaMinus8 = data[offset++]! & 0x07;
        record.sequenceParameterSetExt = readParameterSets(data[offset++]!, AvcNalUnitType.SPS_EXT);
        if (!record.sequenceParameterSetExt) {
            return null;
        }
    }
    if (offset !== data.length) {
        return null;
    }
    const chromaFormats = new Map<number, number>();
    for (const sps of sequenceParameterSets) {
        const info = parseAvcSps(sps);
        if (!info) {
            return null;
        }
        record.firstSpsInfo ??= info;
        chromaFormats.set(info.spsId, info.chromaFormatIdc);
    }
    return pictureParameterSets.every(pps => isCompleteAvcPps(pps, chromaFormats, allowInBandSps)) ? record : null;
};
const avcProfileHasExtendedConfigurationData = (profileIdc: number) => {
    // ISO 14496-15 excludes Baseline, Main, and Extended profiles.
    return profileIdc !== 66 && profileIdc !== 77 && profileIdc !== 88;
};
export type AvcSpsInfo = {
    emulationUnpreventedBytes: Uint8Array;
    spsId: number;
    profileIdc: number;
    constraintFlags: number;
    levelIdc: number;
    frameMbsOnlyFlag: number;
    chromaFormatIdc: number;
    bitDepthLumaMinus8: number;
    bitDepthChromaMinus8: number;
    codedWidth: number;
    codedHeight: number;
    displayWidth: number;
    displayHeight: number;
    pixelAspectRatio: Rational;
    colourPrimaries: number;
    transferCharacteristics: number;
    matrixCoefficients: number;
    fullRangeFlag: number;
    numReorderFrames: number;
    maxDecFrameBuffering: number;
    vuiParametersFlagBitOffset: number;
    bitstreamRestrictionFlagBitOffset: number | null;
    bitstreamRestrictionFlag: number | null;
};
const AVC_HEVC_ASPECT_RATIO_IDC_TABLE: Partial<Record<number, Rational>> = {
    1: { num: 1, den: 1 },
    2: { num: 12, den: 11 },
    3: { num: 10, den: 11 },
    4: { num: 16, den: 11 },
    5: { num: 40, den: 33 },
    6: { num: 24, den: 11 },
    7: { num: 20, den: 11 },
    8: { num: 32, den: 11 },
    9: { num: 80, den: 33 },
    10: { num: 18, den: 11 },
    11: { num: 15, den: 11 },
    12: { num: 64, den: 33 },
    13: { num: 160, den: 99 },
    14: { num: 4, den: 3 },
    15: { num: 3, den: 2 },
    16: { num: 2, den: 1 },
};
/** Index of rbsp_stop_one_bit, ignoring the alignment bits and Annex B trailing zero bytes. */
const avcRbspEnd = (bytes: Uint8Array) => {
    let length = bytes.length;
    while (length && bytes[length - 1] === 0) {
        length--;
    }
    if (!length) {
        return -1;
    }
    let end = length * 8 - 1;
    for (let last = bytes[length - 1]!; !(last & 1); last >>= 1) {
        end--;
    }
    return end;
};
/** Scaling lists have the same syntax in sequence and picture parameter sets. */
const skipAvcScalingLists = (bits: Bitstream, count: number) => {
    for (let i = 0; i < count; i++) {
        if (bits.readBits(1)) {
            let scale = 8;
            for (let j = 0; scale !== 0 && j < (i < 6 ? 16 : 64); j++) {
                scale = (scale + readSignedExpGolomb(bits) + 256) % 256;
            }
        }
    }
};
/** Check the PPS syntax against its own RBSP, including any optional extension. */
const isCompleteAvcPps = (pps: Uint8Array, chromaFormats: Map<number, number>, allowInBandSps: boolean) => {
    try {
        const bits = new Bitstream(removeEmulationPreventionBytes(pps));
        const end = avcRbspEnd(bits.bytes);
        bits.seekToByte(1);
        const ppsId = readExpGolomb(bits);
        const spsId = readExpGolomb(bits);
        const chroma = chromaFormats.get(spsId);
        if (ppsId > 255 || spsId > 31 || (!allowInBandSps && chroma === undefined)) {
            return false;
        }
        bits.skipBits(2); // entropy_coding_mode_flag, bottom_field_pic_order_in_frame_present_flag
        const groups = readExpGolomb(bits) + 1;
        if (groups > 8) {
            return false;
        }
        if (groups > 1) {
            const mapType = readExpGolomb(bits);
            if (mapType === 0 || mapType === 2) {
                const fields = mapType === 0 ? groups : 2 * (groups - 1);
                for (let i = 0; i < fields; i++) {
                    readExpGolomb(bits); // Run lengths or rectangle coordinates.
                }
            }
            else if (mapType >= 3 && mapType <= 5) {
                bits.skipBits(1);
                readExpGolomb(bits); // slice_group_change_rate_minus1
            }
            else if (mapType === 6) {
                const units = readExpGolomb(bits) + 1;
                bits.skipBits(units * Math.ceil(Math.log2(groups)));
            }
            else if (mapType !== 1) {
                return false;
            }
        }
        readExpGolomb(bits); // num_ref_idx_l0_default_active_minus1
        readExpGolomb(bits); // num_ref_idx_l1_default_active_minus1
        bits.skipBits(3); // weighted_pred_flag, weighted_bipred_idc
        readSignedExpGolomb(bits); // pic_init_qp_minus26
        readSignedExpGolomb(bits); // pic_init_qs_minus26
        readSignedExpGolomb(bits); // chroma_qp_index_offset
        bits.skipBits(3); // Deblocking, constrained intra prediction, redundant picture count.
        if (bits.pos >= end) {
            return bits.pos === end;
        }
        const transform8x8 = bits.readBits(1);
        const hasMatrix = bits.readBits(1);
        const checkExtension = (count: number) => {
            const extension = bits.clone();
            try {
                skipAvcScalingLists(extension, count);
                readSignedExpGolomb(extension); // second_chroma_qp_index_offset
                return extension.pos === end;
            }
            catch {
                return false;
            }
        };
        if (!hasMatrix || !transform8x8) {
            return checkExtension(hasMatrix ? 6 : 0);
        }
        // An avc3 SPS can be in-band. Check each possible layout independently.
        if (chroma === undefined) {
            return checkExtension(8) || checkExtension(12);
        }
        return checkExtension(chroma === 3 ? 12 : 8);
    }
    catch {
        return false; // Truncated exponential-Golomb code.
    }
};
/** Parses an AVC SPS (Sequence Parameter Set) to extract basic information. */
export const parseAvcSps = (sps: Uint8Array): AvcSpsInfo | null => {
    try {
        const emulationUnpreventedBytes = removeEmulationPreventionBytes(sps);
        const bitstream = new Bitstream(emulationUnpreventedBytes);
        bitstream.skipBits(1); // forbidden_zero_bit
        bitstream.skipBits(2); // nal_ref_idc
        const nalUnitType = bitstream.readBits(5);
        if (nalUnitType !== 7) { // SPS NAL unit type is 7
            return null;
        }
        const profileIdc = bitstream.readAlignedByte();
        const constraintFlags = bitstream.readAlignedByte();
        const levelIdc = bitstream.readAlignedByte();
        const spsId = readExpGolomb(bitstream);
        if (spsId > 31) {
            return null;
        }
        // "When chroma_format_idc is not present, it shall be inferred to be equal to 1 (4:2:0 chroma format)."
        let chromaFormatIdc = 1;
        // "When bit_depth_luma_minus8 is not present, it shall be inferred to be equal to 0.""
        let bitDepthLumaMinus8 = 0;
        // "When bit_depth_chroma_minus8 is not present, it shall be inferred to be equal to 0."
        let bitDepthChromaMinus8 = 0;
        // "When separate_colour_plane_flag is not present, it shall be inferred to be equal to 0."
        let separateColourPlaneFlag = 0;
        // Handle high profile chroma_format_idc
        if (profileIdc === 100
            || profileIdc === 110
            || profileIdc === 122
            || profileIdc === 244
            || profileIdc === 44
            || profileIdc === 83
            || profileIdc === 86
            || profileIdc === 118
            || profileIdc === 128
            || profileIdc === 138
            || profileIdc === 139
            || profileIdc === 134
            || profileIdc === 135
            || profileIdc === 144) { // Legacy High 4:4:4
            chromaFormatIdc = readExpGolomb(bitstream);
            if (chromaFormatIdc === 3) {
                separateColourPlaneFlag = bitstream.readBits(1);
            }
            bitDepthLumaMinus8 = readExpGolomb(bitstream);
            bitDepthChromaMinus8 = readExpGolomb(bitstream);
            bitstream.skipBits(1); // qpprime_y_zero_transform_bypass_flag
            const seqScalingMatrixPresentFlag = bitstream.readBits(1);
            if (seqScalingMatrixPresentFlag) {
                skipAvcScalingLists(bitstream, chromaFormatIdc === 3 ? 12 : 8);
            }
        }
        readExpGolomb(bitstream); // log2_max_frame_num_minus4
        const picOrderCntType = readExpGolomb(bitstream);
        if (picOrderCntType === 0) {
            readExpGolomb(bitstream); // log2_max_pic_order_cnt_lsb_minus4
        }
        else if (picOrderCntType === 1) {
            bitstream.skipBits(1); // delta_pic_order_always_zero_flag
            readSignedExpGolomb(bitstream); // offset_for_non_ref_pic
            readSignedExpGolomb(bitstream); // offset_for_top_to_bottom_field
            const numRefFramesInPicOrderCntCycle = readExpGolomb(bitstream);
            if (numRefFramesInPicOrderCntCycle > 255) {
                return null;
            }
            for (let i = 0; i < numRefFramesInPicOrderCntCycle; i++) {
                readSignedExpGolomb(bitstream); // offset_for_ref_frame[i]
            }
        }
        const maxNumRefFrames = readExpGolomb(bitstream);
        bitstream.skipBits(1); // gaps_in_frame_num_value_allowed_flag
        const picWidthInMbsMinus1 = readExpGolomb(bitstream);
        const picHeightInMapUnitsMinus1 = readExpGolomb(bitstream);
        const codedWidth = 16 * (picWidthInMbsMinus1 + 1);
        const frameMbsOnlyFlag = bitstream.readBits(1);
        const codedHeight = 16 * (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1);
        let displayWidth = codedWidth;
        let displayHeight = codedHeight;
        if (!frameMbsOnlyFlag) {
            bitstream.skipBits(1); // mb_adaptive_frame_field_flag
        }
        bitstream.skipBits(1); // direct_8x8_inference_flag
        const frameCroppingFlag = bitstream.readBits(1);
        if (frameCroppingFlag) {
            const frameCropLeftOffset = readExpGolomb(bitstream);
            const frameCropRightOffset = readExpGolomb(bitstream);
            const frameCropTopOffset = readExpGolomb(bitstream);
            const frameCropBottomOffset = readExpGolomb(bitstream);
            let cropUnitX: number;
            let cropUnitY: number;
            const chromaArrayType = separateColourPlaneFlag === 0 ? chromaFormatIdc : 0;
            if (chromaArrayType === 0) {
                // "If ChromaArrayType is equal to 0, CropUnitX and CropUnitY are derived as:"
                cropUnitX = 1;
                cropUnitY = 2 - frameMbsOnlyFlag;
            }
            else {
                // "Otherwise (ChromaArrayType is equal to 1, 2, or 3), CropUnitX and CropUnitY are derived as:"
                const subWidthC = chromaFormatIdc === 3 ? 1 : 2;
                const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
                cropUnitX = subWidthC;
                cropUnitY = subHeightC * (2 - frameMbsOnlyFlag);
            }
            displayWidth -= (cropUnitX * (frameCropLeftOffset + frameCropRightOffset));
            displayHeight -= (cropUnitY * (frameCropTopOffset + frameCropBottomOffset));
        }
        if (displayWidth <= 0 || displayHeight <= 0) {
            return null; // Cropped away everything, invalid
        }
        // 2 = unspecified
        let colourPrimaries = 2;
        let transferCharacteristics = 2;
        let matrixCoefficients = 2;
        let fullRangeFlag = 0;
        let pixelAspectRatio: Rational = { num: 1, den: 1 };
        let numReorderFrames: number | null = null;
        let maxDecFrameBuffering: number | null = null;
        let bitstreamRestrictionFlagBitOffset: number | null = null;
        let bitstreamRestrictionFlag: number | null = null;
        const vuiParametersFlagBitOffset = bitstream.pos;
        const vuiParametersPresentFlag = bitstream.readBits(1);
        if (vuiParametersPresentFlag) {
            const aspectRatioInfoPresentFlag = bitstream.readBits(1);
            if (aspectRatioInfoPresentFlag) {
                const aspectRatioIdc = bitstream.readBits(8);
                if (aspectRatioIdc === 255) { // Extended_SAR
                    pixelAspectRatio = {
                        num: bitstream.readBits(16),
                        den: bitstream.readBits(16),
                    };
                }
                else {
                    const aspectRatio = AVC_HEVC_ASPECT_RATIO_IDC_TABLE[aspectRatioIdc];
                    if (aspectRatio) {
                        pixelAspectRatio = aspectRatio;
                    }
                }
            }
            const overscanInfoPresentFlag = bitstream.readBits(1);
            if (overscanInfoPresentFlag) {
                bitstream.skipBits(1); // overscan_appropriate_flag
            }
            const videoSignalTypePresentFlag = bitstream.readBits(1);
            if (videoSignalTypePresentFlag) {
                bitstream.skipBits(3); // video_format
                fullRangeFlag = bitstream.readBits(1);
                const colourDescriptionPresentFlag = bitstream.readBits(1);
                if (colourDescriptionPresentFlag) {
                    colourPrimaries = bitstream.readBits(8);
                    transferCharacteristics = bitstream.readBits(8);
                    matrixCoefficients = bitstream.readBits(8);
                }
            }
            const chromaLocInfoPresentFlag = bitstream.readBits(1);
            if (chromaLocInfoPresentFlag) {
                readExpGolomb(bitstream); // chroma_sample_loc_type_top_field
                readExpGolomb(bitstream); // chroma_sample_loc_type_bottom_field
            }
            const timingInfoPresentFlag = bitstream.readBits(1);
            if (timingInfoPresentFlag) {
                bitstream.skipBits(32); // num_units_in_tick
                bitstream.skipBits(32); // time_scale
                bitstream.skipBits(1); // fixed_frame_rate_flag
            }
            const nalHrdParametersPresentFlag = bitstream.readBits(1);
            if (nalHrdParametersPresentFlag) {
                skipAvcHrdParameters(bitstream);
            }
            const vclHrdParametersPresentFlag = bitstream.readBits(1);
            if (vclHrdParametersPresentFlag) {
                skipAvcHrdParameters(bitstream);
            }
            if (nalHrdParametersPresentFlag || vclHrdParametersPresentFlag) {
                bitstream.skipBits(1); // low_delay_hrd_flag
            }
            bitstream.skipBits(1); // pic_struct_present_flag
            bitstreamRestrictionFlagBitOffset = bitstream.pos;
            bitstreamRestrictionFlag = bitstream.readBits(1);
            if (bitstreamRestrictionFlag) {
                bitstream.skipBits(1); // motion_vectors_over_pic_boundaries_flag
                readExpGolomb(bitstream); // max_bytes_per_pic_denom
                readExpGolomb(bitstream); // max_bits_per_mb_denom
                readExpGolomb(bitstream); // log2_max_mv_length_horizontal
                readExpGolomb(bitstream); // log2_max_mv_length_vertical
                // Both can't exceed MaxDpbFrames, which is at most 16. Bigger values would make us buffer absurd
                // amounts of frames
                numReorderFrames = Math.min(readExpGolomb(bitstream), 16);
                maxDecFrameBuffering = Math.min(readExpGolomb(bitstream), 16);
            }
        }
        // Bitstream pads reads past the buffer with zeroes. Only accept a complete SPS.
        if (bitstream.pos !== avcRbspEnd(emulationUnpreventedBytes)) {
            return null;
        }
        if (numReorderFrames === null) {
            assert(maxDecFrameBuffering === null);
            const constraintSet3Flag = constraintFlags & 0b00010000;
            if ((profileIdc === 44 || profileIdc === 86 || profileIdc === 100
                || profileIdc === 110 || profileIdc === 122 || profileIdc === 244) && constraintSet3Flag) {
                // "If profile_idc is equal to 44, 86, 100, 110, 122, or 244 and constraint_set3_flag is equal to 1, the
                // value of num_reorder_frames shall be inferred to be equal to 0."
                numReorderFrames = 0;
                maxDecFrameBuffering = 0;
            }
            else {
                const picWidthInMbs = picWidthInMbsMinus1 + 1;
                const picHeightInMapUnits = picHeightInMapUnitsMinus1 + 1;
                const frameHeightInMbs = (2 - frameMbsOnlyFlag) * picHeightInMapUnits;
                const isLevel1b = levelIdc === 11 && (constraintFlags & 0x10) !== 0
                    && (profileIdc === 66 || profileIdc === 77 || profileIdc === 88);
                const levelInfo = AVC_LEVEL_TABLE.find(x => x.level >= (isLevel1b ? 10 : levelIdc)) ?? last(AVC_LEVEL_TABLE)!;
                // "MaxDpbFrames is equal to
                // Min( MaxDpbMbs / ( picWidthInMbs * frameHeightInMbs ), 16 ) and MaxDpbMbs is given in Table A-1."
                const maxDpbFrames = Math.min(Math.floor(levelInfo.maxDpbMbs / (picWidthInMbs * frameHeightInMbs)), 16);
                // "Otherwise, [...] the value of num_reorder_frames shall be inferred to be equal to MaxDpbFrames."
                numReorderFrames = maxDpbFrames;
                maxDecFrameBuffering = Math.min(Math.max(maxDpbFrames, maxNumRefFrames), 16);
            }
        }
        assert(maxDecFrameBuffering !== null);
        return {
            emulationUnpreventedBytes,
            spsId,
            profileIdc,
            constraintFlags,
            levelIdc,
            frameMbsOnlyFlag,
            chromaFormatIdc,
            bitDepthLumaMinus8,
            bitDepthChromaMinus8,
            codedWidth,
            codedHeight,
            displayWidth,
            displayHeight,
            pixelAspectRatio,
            colourPrimaries,
            matrixCoefficients,
            transferCharacteristics,
            fullRangeFlag,
            numReorderFrames,
            maxDecFrameBuffering,
            vuiParametersFlagBitOffset,
            bitstreamRestrictionFlagBitOffset,
            bitstreamRestrictionFlag,
        };
    }
    catch (error) {
        Logging._error('Error parsing AVC SPS:', error);
        return null;
    }
};
const skipAvcHrdParameters = (bitstream: Bitstream) => {
    const cpb_cnt_minus1 = readExpGolomb(bitstream);
    if (cpb_cnt_minus1 > 31) {
        throw new RangeError('Invalid AVC HRD CPB count.');
    }
    bitstream.skipBits(4); // bit_rate_scale
    bitstream.skipBits(4); // cpb_size_scale
    for (let i = 0; i <= cpb_cnt_minus1; i++) {
        readExpGolomb(bitstream); // bit_rate_value_minus1[i]
        readExpGolomb(bitstream); // cpb_size_value_minus1[i]
        bitstream.skipBits(1); // cbr_flag[i]
    }
    bitstream.skipBits(5); // initial_cpb_removal_delay_length_minus1
    bitstream.skipBits(5); // cpb_removal_delay_length_minus1
    bitstream.skipBits(5); // dpb_output_delay_length_minus1
    bitstream.skipBits(5); // time_offset_length
};
// Data specified in ISO 14496-15
export type HevcDecoderConfigurationRecord = {
    configurationVersion: number;
    generalProfileSpace: number;
    generalTierFlag: number;
    generalProfileIdc: number;
    generalProfileCompatibilityFlags: number;
    generalConstraintIndicatorFlags: Uint8Array; // 6 bytes long
    generalLevelIdc: number;
    minSpatialSegmentationIdc: number;
    parallelismType: number;
    chromaFormatIdc: number;
    bitDepthLumaMinus8: number;
    bitDepthChromaMinus8: number;
    avgFrameRate: number;
    constantFrameRate: number;
    numTemporalLayers: number;
    temporalIdNested: number;
    lengthSizeMinusOne: number;
    arrays: {
        arrayCompleteness: number;
        nalUnitType: number;
        nalUnits: Uint8Array[];
    }[];
};
export type HevcSpsInfo = {
    displayWidth: number;
    displayHeight: number;
    pixelAspectRatio: Rational;
    colourPrimaries: number;
    transferCharacteristics: number;
    matrixCoefficients: number;
    fullRangeFlag: number;
    maxDecFrameBuffering: number;
    spsMaxSubLayersMinus1: number;
    spsTemporalIdNestingFlag: number;
    generalProfileSpace: number;
    generalTierFlag: number;
    generalProfileIdc: number;
    generalProfileCompatibilityFlags: number;
    generalConstraintIndicatorFlags: Uint8Array;
    generalLevelIdc: number;
    chromaFormatIdc: number;
    bitDepthLumaMinus8: number;
    bitDepthChromaMinus8: number;
    minSpatialSegmentationIdc: number;
};
export const iterateHevcNalUnits = (packetData: Uint8Array, decoderConfig: VideoDecoderConfig) => {
    if (decoderConfig.description) {
        const bytes = toUint8Array(decoderConfig.description);
        const lengthSizeMinusOne = bytes[21]! & 0b11;
        const lengthSize = (lengthSizeMinusOne + 1) as 1 | 2 | 3 | 4;
        return iterateNalUnitsInLengthPrefixed(packetData, lengthSize);
    }
    else {
        return iterateNalUnitsInAnnexB(packetData);
    }
};
export const extractNalUnitTypeForHevc = (byte: number) => {
    return (byte >> 1) & 0x3F;
};
/** Parses an HEVC SPS (Sequence Parameter Set) to extract video information. */
export const parseHevcSps = (sps: Uint8Array): HevcSpsInfo | null => {
    try {
        const bitstream = new Bitstream(removeEmulationPreventionBytes(sps));
        bitstream.skipBits(16); // NAL header
        bitstream.readBits(4); // sps_video_parameter_set_id
        const spsMaxSubLayersMinus1 = bitstream.readBits(3);
        const spsTemporalIdNestingFlag = bitstream.readBits(1);
        const { general_profile_space, general_tier_flag, general_profile_idc, general_profile_compatibility_flags, general_constraint_indicator_flags, general_level_idc, } = parseProfileTierLevel(bitstream, spsMaxSubLayersMinus1);
        readExpGolomb(bitstream); // sps_seq_parameter_set_id
        const chromaFormatIdc = readExpGolomb(bitstream);
        let separateColourPlaneFlag = 0;
        if (chromaFormatIdc === 3) {
            separateColourPlaneFlag = bitstream.readBits(1);
        }
        const picWidthInLumaSamples = readExpGolomb(bitstream);
        const picHeightInLumaSamples = readExpGolomb(bitstream);
        let displayWidth = picWidthInLumaSamples;
        let displayHeight = picHeightInLumaSamples;
        if (bitstream.readBits(1)) { // conformance_window_flag
            const confWinLeftOffset = readExpGolomb(bitstream);
            const confWinRightOffset = readExpGolomb(bitstream);
            const confWinTopOffset = readExpGolomb(bitstream);
            const confWinBottomOffset = readExpGolomb(bitstream);
            // SubWidthC and SubHeightC depend on chroma_format_idc and separate_colour_plane_flag
            let subWidthC = 1;
            let subHeightC = 1;
            const chromaArrayType = separateColourPlaneFlag === 0 ? chromaFormatIdc : 0;
            if (chromaArrayType === 1) {
                subWidthC = 2;
                subHeightC = 2;
            }
            else if (chromaArrayType === 2) {
                subWidthC = 2;
                subHeightC = 1;
            }
            displayWidth -= (confWinLeftOffset + confWinRightOffset) * subWidthC;
            displayHeight -= (confWinTopOffset + confWinBottomOffset) * subHeightC;
        }
        if (displayWidth <= 0 || displayHeight <= 0) {
            return null; // Cropped away everything, invalid
        }
        const bitDepthLumaMinus8 = readExpGolomb(bitstream);
        const bitDepthChromaMinus8 = readExpGolomb(bitstream);
        const log2MaxPicOrderCntLsbMinus4 = readExpGolomb(bitstream);
        const spsSubLayerOrderingInfoPresentFlag = bitstream.readBits(1);
        const startI = spsSubLayerOrderingInfoPresentFlag ? 0 : spsMaxSubLayersMinus1;
        let spsMaxNumReorderPics = 0;
        for (let i = startI; i <= spsMaxSubLayersMinus1; i++) {
            readExpGolomb(bitstream); // sps_max_dec_pic_buffering_minus1[i]
            spsMaxNumReorderPics = readExpGolomb(bitstream); // sps_max_num_reorder_pics[i]
            readExpGolomb(bitstream); // sps_max_latency_increase_plus1[i]
        }
        readExpGolomb(bitstream); // log2_min_luma_coding_block_size_minus3
        readExpGolomb(bitstream); // log2_diff_max_min_luma_coding_block_size
        readExpGolomb(bitstream); // log2_min_luma_transform_block_size_minus2
        readExpGolomb(bitstream); // log2_diff_max_min_luma_transform_block_size
        readExpGolomb(bitstream); // max_transform_hierarchy_depth_inter
        readExpGolomb(bitstream); // max_transform_hierarchy_depth_intra
        if (bitstream.readBits(1)) { // scaling_list_enabled_flag
            if (bitstream.readBits(1)) {
                skipScalingListData(bitstream);
            }
        }
        bitstream.skipBits(1); // amp_enabled_flag
        bitstream.skipBits(1); // sample_adaptive_offset_enabled_flag
        if (bitstream.readBits(1)) { // pcm_enabled_flag
            bitstream.skipBits(4); // pcm_sample_bit_depth_luma_minus1
            bitstream.skipBits(4); // pcm_sample_bit_depth_chroma_minus1
            readExpGolomb(bitstream); // log2_min_pcm_luma_coding_block_size_minus3
            readExpGolomb(bitstream); // log2_diff_max_min_pcm_luma_coding_block_size
            bitstream.skipBits(1); // pcm_loop_filter_disabled_flag
        }
        const numShortTermRefPicSets = readExpGolomb(bitstream);
        skipAllStRefPicSets(bitstream, numShortTermRefPicSets);
        if (bitstream.readBits(1)) { // long_term_ref_pics_present_flag
            const numLongTermRefPicsSps = readExpGolomb(bitstream);
            for (let i = 0; i < numLongTermRefPicsSps; i++) {
                bitstream.skipBits(log2MaxPicOrderCntLsbMinus4 + 4); // lt_ref_pic_poc_lsb_sps[i]
                bitstream.skipBits(1); // used_by_curr_pic_lt_sps_flag[i]
            }
        }
        bitstream.skipBits(1); // sps_temporal_mvp_enabled_flag
        bitstream.skipBits(1); // strong_intra_smoothing_enabled_flag
        let colourPrimaries = 2;
        let transferCharacteristics = 2;
        let matrixCoefficients = 2;
        let fullRangeFlag = 0;
        let minSpatialSegmentationIdc = 0;
        let pixelAspectRatio: Rational = { num: 1, den: 1 };
        if (bitstream.readBits(1)) { // vui_parameters_present_flag
            const vui = parseHevcVui(bitstream, spsMaxSubLayersMinus1);
            pixelAspectRatio = vui.pixelAspectRatio;
            colourPrimaries = vui.colourPrimaries;
            transferCharacteristics = vui.transferCharacteristics;
            matrixCoefficients = vui.matrixCoefficients;
            fullRangeFlag = vui.fullRangeFlag;
            minSpatialSegmentationIdc = vui.minSpatialSegmentationIdc;
        }
        return {
            displayWidth,
            displayHeight,
            pixelAspectRatio,
            colourPrimaries,
            transferCharacteristics,
            matrixCoefficients,
            fullRangeFlag,
            // Can't exceed MaxDpbSize, which is at most 16. Bigger values would make us buffer absurd amounts of
            // frames
            maxDecFrameBuffering: Math.min(spsMaxNumReorderPics + 1, 16),
            spsMaxSubLayersMinus1,
            spsTemporalIdNestingFlag,
            generalProfileSpace: general_profile_space,
            generalTierFlag: general_tier_flag,
            generalProfileIdc: general_profile_idc,
            generalProfileCompatibilityFlags: general_profile_compatibility_flags,
            generalConstraintIndicatorFlags: general_constraint_indicator_flags,
            generalLevelIdc: general_level_idc,
            chromaFormatIdc,
            bitDepthLumaMinus8,
            bitDepthChromaMinus8,
            minSpatialSegmentationIdc,
        };
    }
    catch (error) {
        Logging._error('Error parsing HEVC SPS:', error);
        return null;
    }
};
/** Builds a HevcDecoderConfigurationRecord from an HEVC packet in Annex B format. */
export const extractHevcDecoderConfigurationRecord = (packetData: Uint8Array) => {
    try {
        const vpsUnits: Uint8Array[] = [];
        const spsUnits: Uint8Array[] = [];
        const ppsUnits: Uint8Array[] = [];
        const prefixSeiUnits: Uint8Array[] = [];
        const suffixSeiUnits: Uint8Array[] = [];
        // The counts are capped at what the record can hold
        const MAX_NAL_UNITS_PER_ARRAY = 0xffff;
        for (const loc of iterateNalUnitsInAnnexB(packetData)) {
            const nalUnit = packetData.subarray(loc.offset, loc.offset + loc.length);
            const type = extractNalUnitTypeForHevc(nalUnit[0]!);
            if (type === HevcNalUnitType.VPS_NUT && vpsUnits.length < MAX_NAL_UNITS_PER_ARRAY) {
                vpsUnits.push(nalUnit);
            }
            else if (type === HevcNalUnitType.SPS_NUT && spsUnits.length < MAX_NAL_UNITS_PER_ARRAY) {
                spsUnits.push(nalUnit);
            }
            else if (type === HevcNalUnitType.PPS_NUT && ppsUnits.length < MAX_NAL_UNITS_PER_ARRAY) {
                ppsUnits.push(nalUnit);
            }
            else if (type === HevcNalUnitType.PREFIX_SEI_NUT
                && prefixSeiUnits.length < MAX_NAL_UNITS_PER_ARRAY) {
                prefixSeiUnits.push(nalUnit);
            }
            else if (type === HevcNalUnitType.SUFFIX_SEI_NUT
                && suffixSeiUnits.length < MAX_NAL_UNITS_PER_ARRAY) {
                suffixSeiUnits.push(nalUnit);
            }
        }
        if (spsUnits.length === 0 || ppsUnits.length === 0)
            return null;
        const spsInfo = parseHevcSps(spsUnits[0]!);
        if (!spsInfo)
            return null;
        // Parse PPS for parallelismType
        let parallelismType = 0;
        if (ppsUnits.length > 0) {
            const pps = ppsUnits[0]!;
            const ppsBitstream = new Bitstream(removeEmulationPreventionBytes(pps));
            ppsBitstream.skipBits(16); // NAL header
            readExpGolomb(ppsBitstream); // pps_pic_parameter_set_id
            readExpGolomb(ppsBitstream); // pps_seq_parameter_set_id
            ppsBitstream.skipBits(1); // dependent_slice_segments_enabled_flag
            ppsBitstream.skipBits(1); // output_flag_present_flag
            ppsBitstream.skipBits(3); // num_extra_slice_header_bits
            ppsBitstream.skipBits(1); // sign_data_hiding_enabled_flag
            ppsBitstream.skipBits(1); // cabac_init_present_flag
            readExpGolomb(ppsBitstream); // num_ref_idx_l0_default_active_minus1
            readExpGolomb(ppsBitstream); // num_ref_idx_l1_default_active_minus1
            readSignedExpGolomb(ppsBitstream); // init_qp_minus26
            ppsBitstream.skipBits(1); // constrained_intra_pred_flag
            ppsBitstream.skipBits(1); // transform_skip_enabled_flag
            if (ppsBitstream.readBits(1)) { // cu_qp_delta_enabled_flag
                readExpGolomb(ppsBitstream); // diff_cu_qp_delta_depth
            }
            readSignedExpGolomb(ppsBitstream); // pps_cb_qp_offset
            readSignedExpGolomb(ppsBitstream); // pps_cr_qp_offset
            ppsBitstream.skipBits(1); // pps_slice_chroma_qp_offsets_present_flag
            ppsBitstream.skipBits(1); // weighted_pred_flag
            ppsBitstream.skipBits(1); // weighted_bipred_flag
            ppsBitstream.skipBits(1); // transquant_bypass_enabled_flag
            const tiles_enabled_flag = ppsBitstream.readBits(1);
            const entropy_coding_sync_enabled_flag = ppsBitstream.readBits(1);
            if (!tiles_enabled_flag && !entropy_coding_sync_enabled_flag)
                parallelismType = 0;
            else if (tiles_enabled_flag && !entropy_coding_sync_enabled_flag)
                parallelismType = 2;
            else if (!tiles_enabled_flag && entropy_coding_sync_enabled_flag)
                parallelismType = 3;
            else
                parallelismType = 0;
        }
        const arrays = [
            ...(vpsUnits.length
                ? [
                    {
                        arrayCompleteness: 1,
                        nalUnitType: HevcNalUnitType.VPS_NUT,
                        nalUnits: vpsUnits,
                    },
                ]
                : []),
            ...(spsUnits.length
                ? [
                    {
                        arrayCompleteness: 1,
                        nalUnitType: HevcNalUnitType.SPS_NUT,
                        nalUnits: spsUnits,
                    },
                ]
                : []),
            ...(ppsUnits.length
                ? [
                    {
                        arrayCompleteness: 1,
                        nalUnitType: HevcNalUnitType.PPS_NUT,
                        nalUnits: ppsUnits,
                    },
                ]
                : []),
            // "array_completeness is 1 for arrays of all types of parameter sets, and 0 for all other arrays"
            ...(prefixSeiUnits.length
                ? [
                    {
                        arrayCompleteness: 0,
                        nalUnitType: HevcNalUnitType.PREFIX_SEI_NUT,
                        nalUnits: prefixSeiUnits,
                    },
                ]
                : []),
            ...(suffixSeiUnits.length
                ? [
                    {
                        arrayCompleteness: 0,
                        nalUnitType: HevcNalUnitType.SUFFIX_SEI_NUT,
                        nalUnits: suffixSeiUnits,
                    },
                ]
                : []),
        ];
        const record: HevcDecoderConfigurationRecord = {
            configurationVersion: 1,
            generalProfileSpace: spsInfo.generalProfileSpace,
            generalTierFlag: spsInfo.generalTierFlag,
            generalProfileIdc: spsInfo.generalProfileIdc,
            generalProfileCompatibilityFlags: spsInfo.generalProfileCompatibilityFlags,
            generalConstraintIndicatorFlags: spsInfo.generalConstraintIndicatorFlags,
            generalLevelIdc: spsInfo.generalLevelIdc,
            minSpatialSegmentationIdc: spsInfo.minSpatialSegmentationIdc,
            parallelismType,
            chromaFormatIdc: spsInfo.chromaFormatIdc,
            bitDepthLumaMinus8: spsInfo.bitDepthLumaMinus8,
            bitDepthChromaMinus8: spsInfo.bitDepthChromaMinus8,
            avgFrameRate: 0,
            constantFrameRate: 0,
            numTemporalLayers: spsInfo.spsMaxSubLayersMinus1 + 1,
            temporalIdNested: spsInfo.spsTemporalIdNestingFlag,
            lengthSizeMinusOne: 3,
            arrays,
        };
        return record;
    }
    catch (error) {
        Logging._error('Error building HEVC Decoder Configuration Record:', error);
        return null;
    }
};
const parseProfileTierLevel = (bitstream: Bitstream, maxNumSubLayersMinus1: number) => {
    const general_profile_space = bitstream.readBits(2);
    const general_tier_flag = bitstream.readBits(1);
    const general_profile_idc = bitstream.readBits(5);
    let general_profile_compatibility_flags = 0;
    for (let i = 0; i < 32; i++) {
        general_profile_compatibility_flags = (general_profile_compatibility_flags << 1) | bitstream.readBits(1);
    }
    const general_constraint_indicator_flags = new Uint8Array(6);
    for (let i = 0; i < 6; i++) {
        general_constraint_indicator_flags[i] = bitstream.readBits(8);
    }
    const general_level_idc = bitstream.readBits(8);
    const sub_layer_profile_present_flag: number[] = [];
    const sub_layer_level_present_flag: number[] = [];
    for (let i = 0; i < maxNumSubLayersMinus1; i++) {
        sub_layer_profile_present_flag.push(bitstream.readBits(1));
        sub_layer_level_present_flag.push(bitstream.readBits(1));
    }
    if (maxNumSubLayersMinus1 > 0) {
        for (let i = maxNumSubLayersMinus1; i < 8; i++) {
            bitstream.skipBits(2); // reserved_zero_2bits
        }
    }
    for (let i = 0; i < maxNumSubLayersMinus1; i++) {
        if (sub_layer_profile_present_flag[i])
            bitstream.skipBits(88);
        if (sub_layer_level_present_flag[i])
            bitstream.skipBits(8);
    }
    return {
        general_profile_space,
        general_tier_flag,
        general_profile_idc,
        general_profile_compatibility_flags,
        general_constraint_indicator_flags,
        general_level_idc,
    };
};
const skipScalingListData = (bitstream: Bitstream) => {
    for (let sizeId = 0; sizeId < 4; sizeId++) {
        for (let matrixId = 0; matrixId < (sizeId === 3 ? 2 : 6); matrixId++) {
            const scaling_list_pred_mode_flag = bitstream.readBits(1);
            if (!scaling_list_pred_mode_flag) {
                readExpGolomb(bitstream); // scaling_list_pred_matrix_id_delta
            }
            else {
                const coefNum = Math.min(64, 1 << (4 + (sizeId << 1)));
                if (sizeId > 1) {
                    readSignedExpGolomb(bitstream); // scaling_list_dc_coef_minus8
                }
                for (let i = 0; i < coefNum; i++) {
                    readSignedExpGolomb(bitstream); // scaling_list_delta_coef
                }
            }
        }
    }
};
const skipAllStRefPicSets = (bitstream: Bitstream, num_short_term_ref_pic_sets: number) => {
    const NumDeltaPocs: number[] = [];
    for (let stRpsIdx = 0; stRpsIdx < num_short_term_ref_pic_sets; stRpsIdx++) {
        NumDeltaPocs[stRpsIdx] = skipStRefPicSet(bitstream, stRpsIdx, num_short_term_ref_pic_sets, NumDeltaPocs);
    }
};
const skipStRefPicSet = (bitstream: Bitstream, stRpsIdx: number, num_short_term_ref_pic_sets: number, NumDeltaPocs: number[]) => {
    let NumDeltaPocsThis = 0;
    let inter_ref_pic_set_prediction_flag = 0;
    let RefRpsIdx = 0;
    if (stRpsIdx !== 0) {
        inter_ref_pic_set_prediction_flag = bitstream.readBits(1);
    }
    if (inter_ref_pic_set_prediction_flag) {
        if (stRpsIdx === num_short_term_ref_pic_sets) {
            const delta_idx_minus1 = readExpGolomb(bitstream);
            RefRpsIdx = stRpsIdx - (delta_idx_minus1 + 1);
        }
        else {
            RefRpsIdx = stRpsIdx - 1;
        }
        bitstream.readBits(1); // delta_rps_sign
        readExpGolomb(bitstream); // abs_delta_rps_minus1
        // The number of iterations is NumDeltaPocs[RefRpsIdx] + 1
        const numDelta = NumDeltaPocs[RefRpsIdx] ?? 0;
        for (let j = 0; j <= numDelta; j++) {
            const used_by_curr_pic_flag = bitstream.readBits(1);
            const use_delta_flag = used_by_curr_pic_flag || bitstream.readBits(1); // Inferred to be 1 when absent
            // Only the kept entries end up in this set
            if (use_delta_flag) {
                NumDeltaPocsThis++;
            }
        }
    }
    else {
        const num_negative_pics = readExpGolomb(bitstream);
        const num_positive_pics = readExpGolomb(bitstream);
        for (let i = 0; i < num_negative_pics; i++) {
            readExpGolomb(bitstream); // delta_poc_s0_minus1[i]
            bitstream.readBits(1); // used_by_curr_pic_s0_flag[i]
        }
        for (let i = 0; i < num_positive_pics; i++) {
            readExpGolomb(bitstream); // delta_poc_s1_minus1[i]
            bitstream.readBits(1); // used_by_curr_pic_s1_flag[i]
        }
        NumDeltaPocsThis = num_negative_pics + num_positive_pics;
    }
    return NumDeltaPocsThis;
};
const parseHevcVui = (bitstream: Bitstream, sps_max_sub_layers_minus1: number) => {
    // Defaults: 2 = unspecified
    let colourPrimaries = 2;
    let transferCharacteristics = 2;
    let matrixCoefficients = 2;
    let fullRangeFlag = 0;
    let minSpatialSegmentationIdc = 0;
    let pixelAspectRatio: Rational = { num: 1, den: 1 };
    if (bitstream.readBits(1)) { // aspect_ratio_info_present_flag
        const aspect_ratio_idc = bitstream.readBits(8);
        if (aspect_ratio_idc === 255) {
            pixelAspectRatio = {
                num: bitstream.readBits(16),
                den: bitstream.readBits(16),
            };
        }
        else {
            const aspectRatio = AVC_HEVC_ASPECT_RATIO_IDC_TABLE[aspect_ratio_idc];
            if (aspectRatio) {
                pixelAspectRatio = aspectRatio;
            }
        }
    }
    if (bitstream.readBits(1)) { // overscan_info_present_flag
        bitstream.readBits(1); // overscan_appropriate_flag
    }
    if (bitstream.readBits(1)) { // video_signal_type_present_flag
        bitstream.readBits(3); // video_format
        fullRangeFlag = bitstream.readBits(1);
        if (bitstream.readBits(1)) { // colour_description_present_flag
            colourPrimaries = bitstream.readBits(8);
            transferCharacteristics = bitstream.readBits(8);
            matrixCoefficients = bitstream.readBits(8);
        }
    }
    if (bitstream.readBits(1)) { // chroma_loc_info_present_flag
        readExpGolomb(bitstream); // chroma_sample_loc_type_top_field
        readExpGolomb(bitstream); // chroma_sample_loc_type_bottom_field
    }
    bitstream.readBits(1); // neutral_chroma_indication_flag
    bitstream.readBits(1); // field_seq_flag
    bitstream.readBits(1); // frame_field_info_present_flag
    if (bitstream.readBits(1)) { // default_display_window_flag
        readExpGolomb(bitstream); // def_disp_win_left_offset
        readExpGolomb(bitstream); // def_disp_win_right_offset
        readExpGolomb(bitstream); // def_disp_win_top_offset
        readExpGolomb(bitstream); // def_disp_win_bottom_offset
    }
    if (bitstream.readBits(1)) { // vui_timing_info_present_flag
        bitstream.readBits(32); // vui_num_units_in_tick
        bitstream.readBits(32); // vui_time_scale
        if (bitstream.readBits(1)) { // vui_poc_proportional_to_timing_flag
            readExpGolomb(bitstream); // vui_num_ticks_poc_diff_one_minus1
        }
        if (bitstream.readBits(1)) {
            skipHevcHrdParameters(bitstream, true, sps_max_sub_layers_minus1);
        }
    }
    if (bitstream.readBits(1)) { // bitstream_restriction_flag
        bitstream.readBits(1); // tiles_fixed_structure_flag
        bitstream.readBits(1); // motion_vectors_over_pic_boundaries_flag
        bitstream.readBits(1); // restricted_ref_pic_lists_flag
        minSpatialSegmentationIdc = readExpGolomb(bitstream);
        readExpGolomb(bitstream); // max_bytes_per_pic_denom
        readExpGolomb(bitstream); // max_bits_per_min_cu_denom
        readExpGolomb(bitstream); // log2_max_mv_length_horizontal
        readExpGolomb(bitstream); // log2_max_mv_length_vertical
    }
    return {
        pixelAspectRatio,
        colourPrimaries,
        transferCharacteristics,
        matrixCoefficients,
        fullRangeFlag,
        minSpatialSegmentationIdc,
    };
};
const skipHevcHrdParameters = (bitstream: Bitstream, commonInfPresentFlag: boolean, maxNumSubLayersMinus1: number) => {
    let nal_hrd_parameters_present_flag = false;
    let vcl_hrd_parameters_present_flag = false;
    let sub_pic_hrd_params_present_flag = false;
    if (commonInfPresentFlag) {
        nal_hrd_parameters_present_flag = bitstream.readBits(1) === 1;
        vcl_hrd_parameters_present_flag = bitstream.readBits(1) === 1;
        if (nal_hrd_parameters_present_flag || vcl_hrd_parameters_present_flag) {
            sub_pic_hrd_params_present_flag = bitstream.readBits(1) === 1;
            if (sub_pic_hrd_params_present_flag) {
                bitstream.readBits(8); // tick_divisor_minus2
                bitstream.readBits(5); // du_cpb_removal_delay_increment_length_minus1
                bitstream.readBits(1); // sub_pic_cpb_params_in_pic_timing_sei_flag
                bitstream.readBits(5); // dpb_output_delay_du_length_minus1
            }
            bitstream.readBits(4); // bit_rate_scale
            bitstream.readBits(4); // cpb_size_scale
            if (sub_pic_hrd_params_present_flag) {
                bitstream.readBits(4); // cpb_size_du_scale
            }
            bitstream.readBits(5); // initial_cpb_removal_delay_length_minus1
            bitstream.readBits(5); // au_cpb_removal_delay_length_minus1
            bitstream.readBits(5); // dpb_output_delay_length_minus1
        }
    }
    for (let i = 0; i <= maxNumSubLayersMinus1; i++) {
        const fixed_pic_rate_general_flag = bitstream.readBits(1) === 1;
        let fixed_pic_rate_within_cvs_flag = true; // Default assumption if general is true
        if (!fixed_pic_rate_general_flag) {
            fixed_pic_rate_within_cvs_flag = bitstream.readBits(1) === 1;
        }
        let low_delay_hrd_flag = false; // Default assumption
        if (fixed_pic_rate_within_cvs_flag) {
            readExpGolomb(bitstream); // elemental_duration_in_tc_minus1[i]
        }
        else {
            low_delay_hrd_flag = bitstream.readBits(1) === 1;
        }
        let CpbCnt = 1; // Default if low_delay is true
        if (!low_delay_hrd_flag) {
            const cpb_cnt_minus1 = readExpGolomb(bitstream); // cpb_cnt_minus1[i]
            CpbCnt = cpb_cnt_minus1 + 1;
        }
        if (nal_hrd_parameters_present_flag) {
            skipSubLayerHrdParameters(bitstream, CpbCnt, sub_pic_hrd_params_present_flag);
        }
        if (vcl_hrd_parameters_present_flag) {
            skipSubLayerHrdParameters(bitstream, CpbCnt, sub_pic_hrd_params_present_flag);
        }
    }
};
const skipSubLayerHrdParameters = (bitstream: Bitstream, CpbCnt: number, sub_pic_hrd_params_present_flag: boolean) => {
    for (let i = 0; i < CpbCnt; i++) {
        readExpGolomb(bitstream); // bit_rate_value_minus1[i]
        readExpGolomb(bitstream); // cpb_size_value_minus1[i]
        if (sub_pic_hrd_params_present_flag) {
            readExpGolomb(bitstream); // cpb_size_du_value_minus1[i]
            readExpGolomb(bitstream); // bit_rate_du_value_minus1[i]
        }
        bitstream.readBits(1); // cbr_flag[i]
    }
};
/** Serializes an HevcDecoderConfigurationRecord into the format specified in Section 8.3.3.1 of ISO 14496-15. */
export const serializeHevcDecoderConfigurationRecord = (record: HevcDecoderConfigurationRecord) => {
    const bytes: number[] = [];
    bytes.push(record.configurationVersion);
    bytes.push(((record.generalProfileSpace & 0x3) << 6)
        | ((record.generalTierFlag & 0x1) << 5)
        | (record.generalProfileIdc & 0x1F));
    bytes.push((record.generalProfileCompatibilityFlags >>> 24) & 0xFF);
    bytes.push((record.generalProfileCompatibilityFlags >>> 16) & 0xFF);
    bytes.push((record.generalProfileCompatibilityFlags >>> 8) & 0xFF);
    bytes.push(record.generalProfileCompatibilityFlags & 0xFF);
    bytes.push(...record.generalConstraintIndicatorFlags);
    bytes.push(record.generalLevelIdc & 0xFF);
    bytes.push(0xF0 | ((record.minSpatialSegmentationIdc >> 8) & 0x0F)); // Reserved + high nibble
    bytes.push(record.minSpatialSegmentationIdc & 0xFF); // Low byte
    bytes.push(0xFC | (record.parallelismType & 0x03));
    bytes.push(0xFC | (record.chromaFormatIdc & 0x03));
    bytes.push(0xF8 | (record.bitDepthLumaMinus8 & 0x07));
    bytes.push(0xF8 | (record.bitDepthChromaMinus8 & 0x07));
    bytes.push((record.avgFrameRate >> 8) & 0xFF); // High byte
    bytes.push(record.avgFrameRate & 0xFF); // Low byte
    bytes.push(((record.constantFrameRate & 0x03) << 6)
        | ((record.numTemporalLayers & 0x07) << 3)
        | ((record.temporalIdNested & 0x01) << 2)
        | (record.lengthSizeMinusOne & 0x03));
    bytes.push(record.arrays.length & 0xFF);
    for (const arr of record.arrays) {
        bytes.push(((arr.arrayCompleteness & 0x01) << 7)
            | (0 << 6)
            | (arr.nalUnitType & 0x3F));
        bytes.push((arr.nalUnits.length >> 8) & 0xFF); // High byte
        bytes.push(arr.nalUnits.length & 0xFF); // Low byte
        for (const nal of arr.nalUnits) {
            bytes.push((nal.length >> 8) & 0xFF); // High byte
            bytes.push(nal.length & 0xFF); // Low byte
            for (let i = 0; i < nal.length; i++) {
                bytes.push(nal[i]!);
            }
        }
    }
    return new Uint8Array(bytes);
};
/** Deserializes an HevcDecoderConfigurationRecord from the format specified in Section 8.3.3.1 of ISO 14496-15. */
export const deserializeHevcDecoderConfigurationRecord = (data: Uint8Array): HevcDecoderConfigurationRecord | null => {
    try {
        const view = toDataView(data);
        let offset = 0;
        const configurationVersion = view.getUint8(offset++);
        const byte1 = view.getUint8(offset++);
        const generalProfileSpace = (byte1 >> 6) & 0x3;
        const generalTierFlag = (byte1 >> 5) & 0x1;
        const generalProfileIdc = byte1 & 0x1F;
        const generalProfileCompatibilityFlags = view.getUint32(offset, false);
        offset += 4;
        const generalConstraintIndicatorFlags = data.subarray(offset, offset + 6);
        offset += 6;
        const generalLevelIdc = view.getUint8(offset++);
        const minSpatialSegmentationIdc = ((view.getUint8(offset++) & 0x0F) << 8) | view.getUint8(offset++);
        const parallelismType = view.getUint8(offset++) & 0x03;
        const chromaFormatIdc = view.getUint8(offset++) & 0x03;
        const bitDepthLumaMinus8 = view.getUint8(offset++) & 0x07;
        const bitDepthChromaMinus8 = view.getUint8(offset++) & 0x07;
        const avgFrameRate = view.getUint16(offset, false);
        offset += 2;
        const byte21 = view.getUint8(offset++);
        const constantFrameRate = (byte21 >> 6) & 0x03;
        const numTemporalLayers = (byte21 >> 3) & 0x07;
        const temporalIdNested = (byte21 >> 2) & 0x01;
        const lengthSizeMinusOne = byte21 & 0x03;
        const numOfArrays = view.getUint8(offset++);
        const arrays: HevcDecoderConfigurationRecord['arrays'] = [];
        for (let i = 0; i < numOfArrays; i++) {
            const arrByte = view.getUint8(offset++);
            const arrayCompleteness = (arrByte >> 7) & 0x01;
            const nalUnitType = arrByte & 0x3F;
            const numNalus = view.getUint16(offset, false);
            offset += 2;
            const nalUnits: Uint8Array[] = [];
            for (let j = 0; j < numNalus; j++) {
                const nalUnitLength = view.getUint16(offset, false);
                offset += 2;
                if (offset + nalUnitLength > data.length) {
                    return null;
                }
                nalUnits.push(data.subarray(offset, offset + nalUnitLength));
                offset += nalUnitLength;
            }
            arrays.push({
                arrayCompleteness,
                nalUnitType,
                nalUnits,
            });
        }
        return {
            configurationVersion,
            generalProfileSpace,
            generalTierFlag,
            generalProfileIdc,
            generalProfileCompatibilityFlags,
            generalConstraintIndicatorFlags,
            generalLevelIdc,
            minSpatialSegmentationIdc,
            parallelismType,
            chromaFormatIdc,
            bitDepthLumaMinus8,
            bitDepthChromaMinus8,
            avgFrameRate,
            constantFrameRate,
            numTemporalLayers,
            temporalIdNested,
            lengthSizeMinusOne,
            arrays,
        };
    }
    catch (error) {
        Logging._error('Error deserializing HEVC Decoder Configuration Record:', error);
        return null;
    }
};
export type Vp9CodecInfo = {
    profile: number;
    level: number;
    bitDepth: number;
    chromaSubsampling: number;
    videoFullRangeFlag: number;
    colourPrimaries: number;
    transferCharacteristics: number;
    matrixCoefficients: number;
};
// The color spaces from section 7.2.2 of the VP9 spec The matrix column is taken from FFmpeg's libavcodec/vp9.c
const VP9_COLOR_SPACE_TABLE = {
    1: { colourPrimaries: 5, transferCharacteristics: 6, matrixCoefficients: 5 }, // CS_BT_601
    2: { colourPrimaries: 1, transferCharacteristics: 1, matrixCoefficients: 1 }, // CS_BT_709
    3: { colourPrimaries: 6, transferCharacteristics: 6, matrixCoefficients: 6 }, // CS_SMPTE_170
    4: { colourPrimaries: 7, transferCharacteristics: 7, matrixCoefficients: 7 }, // CS_SMPTE_240
    5: { colourPrimaries: 9, transferCharacteristics: 14, matrixCoefficients: 9 }, // CS_BT_2020
    7: { colourPrimaries: 1, transferCharacteristics: 13, matrixCoefficients: 0 }, // CS_RGB (sRGB)
};
export const extractVp9CodecInfoFromPacket = (packet: Uint8Array): Vp9CodecInfo | null => {
    // eslint-disable-next-line @stylistic/max-len
    // https://storage.googleapis.com/downloads.webmproject.org/docs/vp9/vp9-bitstream-specification-v0.7-20170222-draft.pdf
    // http://downloads.webmproject.org/docs/vp9/vp9-bitstream_superframe-and-uncompressed-header_v1.0.pdf
    const bitstream = new Bitstream(packet);
    // Frame marker (0b10)
    const frameMarker = bitstream.readBits(2);
    if (frameMarker !== 2) {
        return null;
    }
    // Profile
    const profileLowBit = bitstream.readBits(1);
    const profileHighBit = bitstream.readBits(1);
    const profile = (profileHighBit << 1) + profileLowBit;
    // Skip reserved bit for profile 3
    if (profile === 3) {
        bitstream.skipBits(1);
    }
    // show_existing_frame
    const showExistingFrame = bitstream.readBits(1);
    if (showExistingFrame === 1) {
        return null;
    }
    // frame_type (0 = key frame)
    const frameType = bitstream.readBits(1);
    if (frameType !== 0) {
        return null;
    }
    // Skip show_frame and error_resilient_mode
    bitstream.skipBits(2);
    // Sync code (0x498342)
    const syncCode = bitstream.readBits(24);
    if (syncCode !== 0x498342) {
        return null;
    }
    // Color config
    let bitDepth = 8;
    if (profile >= 2) {
        const tenOrTwelveBit = bitstream.readBits(1);
        bitDepth = tenOrTwelveBit ? 12 : 10;
    }
    // Color space
    const colorSpace = bitstream.readBits(3);
    let chromaSubsampling = 0;
    let videoFullRangeFlag = 0;
    if (colorSpace !== 7) { // 7 is CS_RGB
        const colorRange = bitstream.readBits(1);
        videoFullRangeFlag = colorRange;
        if (profile === 1 || profile === 3) {
            const subsamplingX = bitstream.readBits(1);
            const subsamplingY = bitstream.readBits(1);
            // 0 = 4:2:0 vertical
            // 1 = 4:2:0 colocated
            // 2 = 4:2:2
            // 3 = 4:4:4
            chromaSubsampling = !subsamplingX && !subsamplingY
                ? 3 // 0,0 = 4:4:4
                : subsamplingX && !subsamplingY
                    ? 2 // 1,0 = 4:2:2
                    : 1; // 1,1 = 4:2:0 colocated (default)
            // Skip reserved bit
            bitstream.skipBits(1);
        }
        else {
            // For profile 0 and 2, always 4:2:0
            chromaSubsampling = 1; // Using colocated as default
        }
    }
    else {
        // RGB is always 4:4:4
        chromaSubsampling = 3;
        videoFullRangeFlag = 1;
        if (profile === 1 || profile === 3) {
            // Skip reserved bit
            bitstream.skipBits(1);
        }
    }
    // Parse frame size
    const widthMinusOne = bitstream.readBits(16);
    const heightMinusOne = bitstream.readBits(16);
    const width = widthMinusOne + 1;
    const height = heightMinusOne + 1;
    // Calculate level based on dimensions
    const pictureSize = width * height;
    let level = last(VP9_LEVEL_TABLE)!.level; // Default to highest level
    for (const entry of VP9_LEVEL_TABLE) {
        if (pictureSize <= entry.maxPictureSize) {
            level = entry.level;
            break;
        }
    }
    const colorSpaceValues = VP9_COLOR_SPACE_TABLE[colorSpace as keyof typeof VP9_COLOR_SPACE_TABLE];
    const colourPrimaries = colorSpaceValues?.colourPrimaries ?? 2;
    const transferCharacteristics = colorSpaceValues?.transferCharacteristics ?? 2;
    const matrixCoefficients = colorSpaceValues?.matrixCoefficients ?? 2;
    return {
        profile,
        level,
        bitDepth,
        chromaSubsampling,
        videoFullRangeFlag,
        colourPrimaries,
        transferCharacteristics,
        matrixCoefficients,
    };
};
export const vp9CodecInfoHasColorInfo = (info: Vp9CodecInfo) => {
    return info.colourPrimaries !== 2
        || info.transferCharacteristics !== 2
        || info.matrixCoefficients !== 2;
};
export type Av1CodecInfo = {
    profile: number;
    level: number;
    tier: number;
    bitDepth: number;
    monochrome: number;
    chromaSubsamplingX: number;
    chromaSubsamplingY: number;
    chromaSamplePosition: number;
    videoFullRangeFlag: number;
    colourPrimaries: number;
    transferCharacteristics: number;
    matrixCoefficients: number;
};
/** Iterates over all OBUs in an AV1 packet bitstream. */
export const iterateAv1PacketObus = function* (packet: Uint8Array) {
    // https://aomediacodec.github.io/av1-spec/av1-spec.pdf
    const bitstream = new Bitstream(packet);
    const readLeb128 = (): number | null => {
        let value = 0;
        for (let i = 0; i < 8; i++) {
            const byte = bitstream.readAlignedByte();
            // No bit shift since the value can get big
            value += (byte & 0x7f) * 2 ** (i * 7);
            if (!(byte & 0x80)) {
                break;
            }
            // Spec requirement
            if (i === 7 && (byte & 0x80)) {
                return null;
            }
        }
        // Spec requirement
        if (value > 2 ** 32 - 1) {
            return null;
        }
        return value;
    };
    while (bitstream.getBitsLeft() >= 8) {
        // Parse OBU header
        bitstream.skipBits(1);
        const obuType = bitstream.readBits(4);
        const obuExtension = bitstream.readBits(1);
        const obuHasSizeField = bitstream.readBits(1);
        bitstream.skipBits(1);
        // Skip extension header if present
        if (obuExtension) {
            bitstream.skipBits(8);
        }
        // Read OBU size if present
        let obuSize: number;
        if (obuHasSizeField) {
            const obuSizeValue = readLeb128();
            if (obuSizeValue === null)
                return; // It was invalid
            obuSize = obuSizeValue;
        }
        else {
            // Calculate remaining bits and convert to bytes, rounding down
            obuSize = Math.floor(bitstream.getBitsLeft() / 8);
        }
        assert(bitstream.pos % 8 === 0);
        yield {
            type: obuType,
            data: packet.subarray(bitstream.pos / 8, bitstream.pos / 8 + obuSize),
        };
        // Move to next OBU
        bitstream.skipBits(obuSize * 8);
    }
};
/**
 * When AV1 codec information is not provided by the container, we can still try to extract the information by digging
 * into the AV1 bitstream.
 */
export const extractAv1CodecInfoFromPacket = (packet: Uint8Array): Av1CodecInfo | null => {
    // https://aomediacodec.github.io/av1-spec/av1-spec.pdf
    for (const { type, data } of iterateAv1PacketObus(packet)) {
        if (type !== 1) {
            continue; // 1 == OBU_SEQUENCE_HEADER
        }
        const bitstream = new Bitstream(data);
        // Read sequence header fields
        const seqProfile = bitstream.readBits(3);
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const stillPicture = bitstream.readBits(1);
        const reducedStillPictureHeader = bitstream.readBits(1);
        let seqLevel = 0;
        let seqTier = 0;
        let bufferDelayLengthMinus1 = 0;
        if (reducedStillPictureHeader) {
            seqLevel = bitstream.readBits(5);
        }
        else {
            const timingInfoPresentFlag = bitstream.readBits(1);
            let decoderModelInfoPresentFlag = 0;
            if (timingInfoPresentFlag) {
                bitstream.skipBits(32); // num_units_in_display_tick
                bitstream.skipBits(32); // time_scale
                const equalPictureInterval = bitstream.readBits(1);
                if (equalPictureInterval) {
                    // num_ticks_per_picture_minus_1 is uvlc-coded, so we need to seek past it manually
                    let leadingZeros = 0;
                    while (leadingZeros < 32 && !bitstream.readBits(1)) {
                        leadingZeros++;
                    }
                    if (leadingZeros < 32) {
                        bitstream.skipBits(leadingZeros);
                    }
                }
                decoderModelInfoPresentFlag = bitstream.readBits(1);
                if (decoderModelInfoPresentFlag) {
                    bufferDelayLengthMinus1 = bitstream.readBits(5);
                    bitstream.skipBits(32); // num_units_in_decoding_tick
                    bitstream.skipBits(5); // buffer_removal_time_length_minus_1
                    bitstream.skipBits(5); // frame_presentation_time_length_minus_1
                }
            }
            const initialDisplayDelayPresentFlag = bitstream.readBits(1);
            const operatingPointsCntMinus1 = bitstream.readBits(5);
            for (let i = 0; i <= operatingPointsCntMinus1; i++) {
                bitstream.skipBits(12); // operating_point_idc[i]
                const seqLevelIdx = bitstream.readBits(5);
                if (i === 0) {
                    seqLevel = seqLevelIdx;
                }
                if (seqLevelIdx > 7) {
                    const seqTierTemp = bitstream.readBits(1);
                    if (i === 0) {
                        seqTier = seqTierTemp;
                    }
                }
                if (decoderModelInfoPresentFlag) {
                    const decoderModelPresentForThisOp = bitstream.readBits(1);
                    if (decoderModelPresentForThisOp) {
                        const n = bufferDelayLengthMinus1 + 1;
                        bitstream.skipBits(n); // decoder_buffer_delay[op]
                        bitstream.skipBits(n); // encoder_buffer_delay[op]
                        bitstream.skipBits(1); // low_delay_mode_flag[op]
                    }
                }
                if (initialDisplayDelayPresentFlag) {
                    const initialDisplayDelayPresentForThisOp = bitstream.readBits(1);
                    if (initialDisplayDelayPresentForThisOp) {
                        bitstream.skipBits(4); // initial_display_delay_minus_1[i]
                    }
                }
            }
        }
        // Frame size
        const frameWidthBitsMinus1 = bitstream.readBits(4);
        const frameHeightBitsMinus1 = bitstream.readBits(4);
        const n1 = frameWidthBitsMinus1 + 1;
        bitstream.skipBits(n1); // max_frame_width_minus_1
        const n2 = frameHeightBitsMinus1 + 1;
        bitstream.skipBits(n2); // max_frame_height_minus_1
        // Frame IDs
        let frameIdNumbersPresentFlag = 0;
        if (reducedStillPictureHeader) {
            frameIdNumbersPresentFlag = 0;
        }
        else {
            frameIdNumbersPresentFlag = bitstream.readBits(1);
        }
        if (frameIdNumbersPresentFlag) {
            bitstream.skipBits(4); // delta_frame_id_length_minus_2
            bitstream.skipBits(3); // additional_frame_id_length_minus_1
        }
        bitstream.skipBits(1); // use_128x128_superblock
        bitstream.skipBits(1); // enable_filter_intra
        bitstream.skipBits(1); // enable_intra_edge_filter
        if (!reducedStillPictureHeader) {
            bitstream.skipBits(1); // enable_interintra_compound
            bitstream.skipBits(1); // enable_masked_compound
            bitstream.skipBits(1); // enable_warped_motion
            bitstream.skipBits(1); // enable_dual_filter
            const enableOrderHint = bitstream.readBits(1);
            if (enableOrderHint) {
                bitstream.skipBits(1); // enable_jnt_comp
                bitstream.skipBits(1); // enable_ref_frame_mvs
            }
            const seqChooseScreenContentTools = bitstream.readBits(1);
            let seqForceScreenContentTools = 0;
            if (seqChooseScreenContentTools) {
                seqForceScreenContentTools = 2; // SELECT_SCREEN_CONTENT_TOOLS
            }
            else {
                seqForceScreenContentTools = bitstream.readBits(1);
            }
            if (seqForceScreenContentTools > 0) {
                const seqChooseIntegerMv = bitstream.readBits(1);
                if (!seqChooseIntegerMv) {
                    bitstream.skipBits(1); // seq_force_integer_mv
                }
            }
            if (enableOrderHint) {
                bitstream.skipBits(3); // order_hint_bits_minus_1
            }
        }
        bitstream.skipBits(1); // enable_superres
        bitstream.skipBits(1); // enable_cdef
        bitstream.skipBits(1); // enable_restoration
        // color_config()
        const highBitdepth = bitstream.readBits(1);
        let bitDepth = 8;
        if (seqProfile === 2 && highBitdepth) {
            const twelveBit = bitstream.readBits(1);
            bitDepth = twelveBit ? 12 : 10;
        }
        else if (seqProfile <= 2) {
            bitDepth = highBitdepth ? 10 : 8;
        }
        let monochrome = 0;
        if (seqProfile !== 1) {
            monochrome = bitstream.readBits(1);
        }
        let colourPrimaries = 2; // CP_UNSPECIFIED
        let transferCharacteristics = 2; // TC_UNSPECIFIED
        let matrixCoefficients = 2; // MC_UNSPECIFIED
        const colorDescriptionPresentFlag = bitstream.readBits(1);
        if (colorDescriptionPresentFlag) {
            colourPrimaries = bitstream.readBits(8);
            transferCharacteristics = bitstream.readBits(8);
            matrixCoefficients = bitstream.readBits(8);
        }
        let videoFullRangeFlag = 0;
        let chromaSubsamplingX = 1;
        let chromaSubsamplingY = 1;
        let chromaSamplePosition = 0; // CSP_UNKNOWN
        if (monochrome) {
            videoFullRangeFlag = bitstream.readBits(1);
        }
        else if (colourPrimaries === 1 && transferCharacteristics === 13 && matrixCoefficients === 0) {
            // sRGB with an identity matrix, which is always full range 4:4:4
            videoFullRangeFlag = 1;
            chromaSubsamplingX = 0;
            chromaSubsamplingY = 0;
        }
        else {
            videoFullRangeFlag = bitstream.readBits(1);
            if (seqProfile === 0) {
                chromaSubsamplingX = 1;
                chromaSubsamplingY = 1;
            }
            else if (seqProfile === 1) {
                chromaSubsamplingX = 0;
                chromaSubsamplingY = 0;
            }
            else {
                if (bitDepth === 12) {
                    chromaSubsamplingX = bitstream.readBits(1);
                    chromaSubsamplingY = chromaSubsamplingX ? bitstream.readBits(1) : 0;
                }
                else {
                    chromaSubsamplingX = 1;
                    chromaSubsamplingY = 0;
                }
            }
            if (chromaSubsamplingX && chromaSubsamplingY) {
                chromaSamplePosition = bitstream.readBits(2);
            }
        }
        return {
            profile: seqProfile,
            level: seqLevel,
            tier: seqTier,
            bitDepth,
            monochrome,
            chromaSubsamplingX,
            chromaSubsamplingY,
            chromaSamplePosition,
            videoFullRangeFlag,
            colourPrimaries,
            transferCharacteristics,
            matrixCoefficients,
        };
    }
    return null;
};
export const av1CodecInfoHasColorInfo = (info: Av1CodecInfo) => {
    return info.colourPrimaries !== 2
        || info.transferCharacteristics !== 2
        || info.matrixCoefficients !== 2;
};
export type ProresCodecInfo = {
    colourPrimaries: number;
    transferCharacteristics: number;
    matrixCoefficients: number;
    fullRange: boolean;
};
export const extractProresCodecInfoFromPacket = (packet: Uint8Array): ProresCodecInfo | null => {
    // https://wiki.multimedia.cx/index.php/Apple_ProRes
    const frameHeaderStart = 8;
    if (packet.length < frameHeaderStart + 20) {
        return null;
    }
    const view = toDataView(packet);
    if (view.getUint32(4) !== 0x69637066) { // 'icpf'
        return null;
    }
    const headerSize = view.getUint16(frameHeaderStart);
    if (headerSize < 20) {
        return null;
    }
    return {
        fullRange: false, // ProRes is always limited range
        colourPrimaries: view.getUint8(frameHeaderStart + 14),
        transferCharacteristics: view.getUint8(frameHeaderStart + 15),
        matrixCoefficients: view.getUint8(frameHeaderStart + 16),
    };
};
export const parseOpusIdentificationHeader = (bytes: Uint8Array) => {
    if (bytes.byteLength < 19) {
        throw new Error('Invalid Opus identification header: too short.');
    }
    const view = toDataView(bytes);
    const outputChannelCount = view.getUint8(9);
    const preSkip = view.getUint16(10, true);
    const inputSampleRate = view.getUint32(12, true);
    const outputGain = view.getInt16(16, true);
    const channelMappingFamily = view.getUint8(18);
    let channelMappingTable: Uint8Array | null = null;
    if (channelMappingFamily) {
        channelMappingTable = bytes.subarray(19); // Family 3 has a demixing matrix in place of the channel mapping
    }
    return {
        outputChannelCount,
        preSkip,
        inputSampleRate,
        outputGain,
        channelMappingFamily,
        channelMappingTable,
    };
};
/** Determines a packet's type (key or delta) by digging into the packet bitstream. */
export const determineVideoPacketType = (codec: VideoCodec, decoderConfig: VideoDecoderConfig, packetData: Uint8Array): PacketType | null => {
    switch (codec) {
        case 'avc':
            {
                for (const loc of iterateAvcNalUnits(packetData, decoderConfig)) {
                    const nalTypeByte = packetData[loc.offset]!;
                    const type = extractNalUnitTypeForAvc(nalTypeByte);
                    if (type >= AvcNalUnitType.NON_IDR_SLICE && type <= AvcNalUnitType.SLICE_DPC) {
                        return 'delta';
                    }
                    if (type === AvcNalUnitType.IDR) {
                        return 'key';
                    }
                    // In addition to IDR, Recovery Point SEI also counts as a valid H.264 keyframe by current consensus.
                    // See https://github.com/w3c/webcodecs/issues/650 for the relevant discussion. WebKit and Firefox have
                    // always supported them, but Chromium hasn't.
                    if (type === AvcNalUnitType.SEI && !isChromium()) {
                        const nalUnit = packetData.subarray(loc.offset, loc.offset + loc.length);
                        const bytes = removeEmulationPreventionBytes(nalUnit);
                        let pos = 1; // Skip NALU header
                        // sei_rbsp()
                        do {
                            // sei_message()
                            let payloadType = 0;
                            while (true) {
                                const nextByte = bytes[pos++];
                                if (nextByte === undefined)
                                    break;
                                payloadType += nextByte;
                                if (nextByte < 255) {
                                    break;
                                }
                            }
                            let payloadSize = 0;
                            while (true) {
                                const nextByte = bytes[pos++];
                                if (nextByte === undefined)
                                    break;
                                payloadSize += nextByte;
                                if (nextByte < 255) {
                                    break;
                                }
                            }
                            // sei_payload()
                            const PAYLOAD_TYPE_RECOVERY_POINT = 6;
                            if (payloadType === PAYLOAD_TYPE_RECOVERY_POINT) {
                                const bitstream = new Bitstream(bytes);
                                bitstream.pos = 8 * pos;
                                let recoveryFrameCount = -1;
                                try {
                                    recoveryFrameCount = readExpGolomb(bitstream);
                                }
                                catch {
                                    // Malformed SEI payload, so it's surely no recovery point
                                }
                                const exactMatchFlag = bitstream.readBits(1);
                                if (recoveryFrameCount === 0 && exactMatchFlag === 1) {
                                    // https://github.com/w3c/webcodecs/pull/910
                                    // "recovery_frame_cnt == 0 and exact_match_flag=1 in the SEI recovery payload"
                                    return 'key';
                                }
                            }
                            pos += payloadSize;
                        } while (pos < bytes.length - 1);
                    }
                }
                return 'delta';
            }
            ;
        case 'hevc':
            {
                for (const loc of iterateHevcNalUnits(packetData, decoderConfig)) {
                    const type = extractNalUnitTypeForHevc(packetData[loc.offset]!);
                    if (type < HevcNalUnitType.BLA_W_LP) {
                        return 'delta';
                    }
                    if (type <= HevcNalUnitType.RSV_IRAP_VCL23) {
                        return 'key';
                    }
                }
                return 'delta';
            }
            ;
        case 'vp8':
            {
                // VP8, once again, by far the easiest to deal with.
                const frameType = packetData[0]! & 0b1;
                return frameType === 0 ? 'key' : 'delta';
            }
            ;
        case 'vp9':
            {
                const bitstream = new Bitstream(packetData);
                if (bitstream.readBits(2) !== 2) {
                    return null;
                }
                ;
                const profileLowBit = bitstream.readBits(1);
                const profileHighBit = bitstream.readBits(1);
                const profile = (profileHighBit << 1) + profileLowBit;
                // Skip reserved bit for profile 3
                if (profile === 3) {
                    bitstream.skipBits(1);
                }
                const showExistingFrame = bitstream.readBits(1);
                if (showExistingFrame) {
                    return null;
                }
                const frameType = bitstream.readBits(1);
                return frameType === 0 ? 'key' : 'delta';
            }
            ;
        case 'av1':
            {
                let reducedStillPictureHeader = false;
                for (const { type, data } of iterateAv1PacketObus(packetData)) {
                    if (type === 1) { // OBU_SEQUENCE_HEADER
                        const bitstream = new Bitstream(data);
                        bitstream.skipBits(4);
                        reducedStillPictureHeader = !!bitstream.readBits(1);
                    }
                    else if (type === 3 // OBU_FRAME_HEADER
                        || type === 6 // OBU_FRAME
                        || type === 7 // OBU_REDUNDANT_FRAME_HEADER
                    ) {
                        if (reducedStillPictureHeader) {
                            return 'key';
                        }
                        const bitstream = new Bitstream(data);
                        const showExistingFrame = bitstream.readBits(1);
                        if (showExistingFrame) {
                            return null;
                        }
                        const frameType = bitstream.readBits(2);
                        const showFrame = bitstream.readBits(1);
                        return frameType === 0 && showFrame === 1 ? 'key' : 'delta';
                    }
                }
                return null;
            }
            ;
        case 'prores':
            {
                return 'key';
            }
            ;
        default:
            {
                assertNever(codec);
                assert(false);
            }
            ;
    }
};
export const FlacBlockType = { STREAMINFO: 0, VORBIS_COMMENT: 4, PICTURE: 6 } as const;
export type FlacBlockType = (typeof FlacBlockType)[keyof typeof FlacBlockType];
// ============================================================================
// AC-3 / E-AC-3 Parsing
// Reference: ETSI TS 102 366 V1.4.1
// ============================================================================
/**
 * Channel counts indexed by acmod (Table 4.3).
 * Does NOT include LFE - add lfeon to get total channel count.
 */
export const AC3_ACMOD_CHANNEL_COUNTS = [2, 1, 2, 3, 3, 4, 4, 5];
export interface Ac3FrameInfo {
    /** Sample rate code */
    fscod: number;
    /** Bitstream ID */
    bsid: number;
    /** Bitstream mode */
    bsmod: number;
    /** Audio coding mode */
    acmod: number;
    /** LFE channel on */
    lfeon: number;
    /** Bit rate code (0-18, maps to bitrate via Table F.4.1) */
    bitRateCode: number;
}
/**
 * Parse an AC-3 syncframe to extract BSI (Bit Stream Information) fields.
 * Section 4.3
 */
export const parseAc3SyncFrame = (data: Uint8Array): Ac3FrameInfo | null => {
    if (data.length < 7) {
        return null;
    }
    // Check sync word (0x0B77)
    if (data[0] !== 0x0B || data[1] !== 0x77) {
        return null;
    }
    const bitstream = new Bitstream(data);
    bitstream.skipBits(16); // sync word
    bitstream.skipBits(16); // crc1
    const fscod = bitstream.readBits(2);
    if (fscod === 3) {
        return null; // Reserved, invalid
    }
    const frmsizecod = bitstream.readBits(6);
    const bsid = bitstream.readBits(5);
    // Verify this is AC-3
    if (bsid > 8) {
        return null;
    }
    const bsmod = bitstream.readBits(3);
    const acmod = bitstream.readBits(3);
    // Skip cmixlev (center downmix level) if three front channels are in use (L, C, R).
    if ((acmod & 0x1) !== 0 && acmod !== 0x1) {
        bitstream.skipBits(2);
    }
    // Skip surmixlev (surround downmix level) if surround channels are in use.
    if ((acmod & 0x4) !== 0) {
        bitstream.skipBits(2);
    }
    // Skip dsurmod if stereo (acmod === 2)
    if (acmod === 0x2) {
        bitstream.skipBits(2);
    }
    const lfeon = bitstream.readBits(1);
    const bitRateCode = Math.floor(frmsizecod / 2);
    return { fscod, bsid, bsmod, acmod, lfeon, bitRateCode };
};
/** Number of audio blocks per syncframe, indexed by numblkscod */
export const EAC3_NUMBLKS_TABLE = [1, 2, 3, 6];
/**
 * E-AC-3 independent substream info.
 * Each independent substream represents a separate audio program.
 */
export interface Eac3SubstreamInfo {
    /** Sample rate code */
    fscod: number;
    /** Sample rate code 2 (ATSC A/52:2018) */
    fscod2: number | null;
    /** Bitstream ID */
    bsid: number;
    /** Bitstream mode */
    bsmod: number;
    /** Audio coding mode */
    acmod: number;
    /** LFE channel on */
    lfeon: number;
    /** Number of dependent substreams */
    numDepSub: number;
    /** Channel locations for dependent substreams */
    chanLoc: number;
}
/**
 * E-AC-3 decoder configuration (dec3 box contents).
 */
export interface Eac3FrameInfo {
    /** Data rate in kbps */
    dataRate: number;
    /** Independent substreams */
    substreams: Eac3SubstreamInfo[];
}
/**
 * Parse an E-AC-3 syncframe to extract BSI fields.
 * Section E.1.2
 */
export const parseEac3SyncFrame = (data: Uint8Array): Eac3FrameInfo | null => {
    if (data.length < 6) {
        return null;
    }
    // Check sync word (0x0B77)
    if (data[0] !== 0x0B || data[1] !== 0x77) {
        return null;
    }
    const bitstream = new Bitstream(data);
    bitstream.skipBits(16); // sync word
    const strmtyp = bitstream.readBits(2);
    bitstream.skipBits(3); // substreamid
    // Only parse independent substreams (strmtyp 0 or 2)
    if (strmtyp !== 0 && strmtyp !== 2) {
        return null;
    }
    const frmsiz = bitstream.readBits(11);
    const fscod = bitstream.readBits(2);
    let fscod2 = 0;
    let numblkscod: number;
    if (fscod === 3) {
        // fscod2 enables reduced sample rates (24/22.05/16 kHz) per ATSC A/52:2018
        fscod2 = bitstream.readBits(2);
        numblkscod = 3; // Implicitly 6 blocks when fscod=3
    }
    else {
        numblkscod = bitstream.readBits(2);
    }
    const acmod = bitstream.readBits(3);
    const lfeon = bitstream.readBits(1);
    const bsid = bitstream.readBits(5);
    // Verify this is E-AC-3
    if (bsid < 11 || bsid > 16) {
        return null;
    }
    // Calculate data rate: ((frmsiz + 1) * fs) / (numblks * 16)
    const numblks = EAC3_NUMBLKS_TABLE[numblkscod]!;
    let fs: number;
    if (fscod < 3) {
        fs = AC3_SAMPLE_RATES[fscod]! / 1000;
    }
    else {
        fs = EAC3_REDUCED_SAMPLE_RATES[fscod2]! / 1000;
    }
    const dataRate = Math.round(((frmsiz + 1) * fs) / (numblks * 16));
    // This field sits deep within the BSI, past the mixing metadata. The default is correct for almost all content.
    const bsmod = 0;
    // Any dependent substreams directly follow their independent substream within the same access unit
    let numDepSub = 0;
    let chanLoc = 0;
    let offset = 2 * (frmsiz + 1);
    while (offset + 2 <= data.length) {
        bitstream.seekToByte(offset);
        if (bitstream.readBits(16) !== 0x0b77 || bitstream.readBits(2) !== 1) { // syncword, strmtyp
            break;
        }
        bitstream.skipBits(3); // substreamid
        const dependentFrmsiz = bitstream.readBits(11);
        bitstream.skipBits(2 + 2); // fscod, fscod2 or numblkscod
        const dependentAcmod = bitstream.readBits(3);
        bitstream.skipBits(1 + 5 + 5); // lfeon, bsid, dialnorm
        if (bitstream.readBits(1)) { // compre
            bitstream.skipBits(8); // compr
        }
        if (dependentAcmod === 0) {
            bitstream.skipBits(5); // dialnorm2
            if (bitstream.readBits(1)) { // compr2e
                bitstream.skipBits(8); // compr2
            }
        }
        if (bitstream.readBits(1)) { // chanmape
            const chanmap = bitstream.readBits(16);
            // chanmap numbers its locations from the most significant bit, chan_loc from the least significant one.
            // chan_loc covers the Lc/Rc pair through Cvh, then skips the Lts/Rts pair to end with LFE2.
            for (let i = 0; i < 8; i++) {
                if (chanmap & (1 << (10 - i))) {
                    chanLoc |= 1 << i;
                }
            }
            if (chanmap & 0b10) {
                chanLoc |= 1 << 8;
            }
        }
        numDepSub++;
        offset += 2 * (dependentFrmsiz + 1);
    }
    const substream: Eac3SubstreamInfo = {
        fscod,
        fscod2,
        bsid,
        bsmod,
        acmod,
        lfeon,
        numDepSub,
        chanLoc,
    };
    return {
        dataRate,
        substreams: [substream],
    };
};
/**
 * Parse a dec3 box to extract E-AC-3 parameters.
 * Section F.6
 */
export const parseEac3Config = (data: Uint8Array): Eac3FrameInfo | null => {
    if (data.length < 2) {
        return null;
    }
    const bitstream = new Bitstream(data);
    const dataRate = bitstream.readBits(13);
    const numIndSub = bitstream.readBits(3);
    const substreams: Eac3SubstreamInfo[] = [];
    for (let i = 0; i <= numIndSub; i++) {
        // Check we have enough data for this substream
        // Each substream needs at least 24 bits (3 bytes) without dependent subs
        if (Math.ceil(bitstream.pos / 8) + 3 > data.length) {
            break;
        }
        const fscod = bitstream.readBits(2);
        const bsid = bitstream.readBits(5);
        bitstream.skipBits(1); // reserved
        bitstream.skipBits(1); // asvc
        const bsmod = bitstream.readBits(3);
        const acmod = bitstream.readBits(3);
        const lfeon = bitstream.readBits(1);
        bitstream.skipBits(3); // reserved
        const numDepSub = bitstream.readBits(4);
        let chanLoc = 0;
        if (numDepSub > 0) {
            chanLoc = bitstream.readBits(9);
        }
        else {
            bitstream.skipBits(1); // reserved
        }
        substreams.push({
            fscod,
            fscod2: null,
            bsid,
            bsmod,
            acmod,
            lfeon,
            numDepSub,
            chanLoc,
        });
    }
    if (substreams.length === 0) {
        return null;
    }
    return { dataRate, substreams };
};
/**
 * Get sample rate from E-AC-3 config.
 * See ATSC A/52:2018 for handling fscod2.
 */
export const getEac3SampleRate = (config: Eac3FrameInfo): number | null => {
    const sub = config.substreams[0];
    assert(sub);
    if (sub.fscod < 3) {
        return AC3_SAMPLE_RATES[sub.fscod]!;
    }
    else if (sub.fscod2 !== null && sub.fscod2 < 3) {
        return EAC3_REDUCED_SAMPLE_RATES[sub.fscod2]!;
    }
    return null;
};
/**
 * Get channel count from E-AC-3 config (first independent substream only).
 */
export const getEac3ChannelCount = (config: Eac3FrameInfo): number => {
    const sub = config.substreams[0];
    assert(sub);
    let channels = AC3_ACMOD_CHANNEL_COUNTS[sub.acmod]! + sub.lfeon;
    // Add channels from dependent substreams
    if (sub.numDepSub > 0) {
        const CHAN_LOC_COUNTS = [2, 2, 1, 1, 2, 2, 2, 1, 1];
        for (let bit = 0; bit < 9; bit++) {
            if (sub.chanLoc & (1 << bit)) {
                channels += CHAN_LOC_COUNTS[bit]!;
            }
        }
    }
    return channels;
};
/** Extension substream sync word. Section 7.4.1 */
export const DTS_EXSS_SYNC_WORD = 0x64582025;
/** The core frame header never reaches beyond this many bytes. */
export const DTS_CORE_FRAME_HEADER_SIZE = 18;
/** An extension substream always declares its own size within this many bytes. */
export const DTS_EXSS_HEADER_PREFIX_SIZE = 10;
/** Number of PCM samples in one core PCM block; the core codes its length as a count of these. */
export const DTS_PCM_BLOCK_SAMPLES = 32;
/** Size of the DTSSpecificBox (ddts) payload in bytes. */
export const DTS_SPECIFIC_BOX_SIZE = 20;
/** Number of PCM blocks that a core frame's length must be a multiple of. */
const DTS_SUBBAND_SAMPLES = 8;
/** Core sample rates indexed by SFREQ. Zeroes mark invalid codes. Table 5-4 */
const DTS_CORE_SAMPLE_RATES = [
    0, 8000, 16000, 32000, 0, 0, 11025, 22050,
    44100, 0, 0, 12000, 24000, 48000, 96000, 192000,
];
/**
 * Core bit rates in bps indexed by RATE, where a zero means the code isn't a constant rate. Table 5-7
 *
 * Note that FFmpeg's ff_dca_bit_rates has 896000 where the spec has 960, and defines rates for codes 25 to 28
 * which this revision of the spec calls invalid. We keep the latter, since they cost nothing and some content
 * predating the spec revision uses them.
 */
const DTS_CORE_BIT_RATES = [
    32000, 56000, 64000, 96000, 112000, 128000, 192000, 224000,
    256000, 320000, 384000, 448000, 512000, 576000, 640000, 768000,
    960000, 1024000, 1152000, 1280000, 1344000, 1408000, 1411200, 1472000,
    1536000, 1920000, 2048000, 3072000, 3840000, 0, 0, 0,
];
/** Source PCM resolutions in bits indexed by PCMR. Zeroes mark invalid codes. */
const DTS_PCM_RESOLUTIONS = [16, 16, 20, 20, 0, 24, 24, 0];
/** Channel counts indexed by AMODE, not counting LFE. */
const DTS_AMODE_CHANNEL_COUNTS = [1, 2, 2, 2, 2, 3, 3, 4, 4, 5, 6, 6, 6, 7, 8, 8];
/**
 * Speaker layout masks indexed by AMODE, expressed with the same bits as `ChannelLayout` in the DTSSpecificBox
 * and `nuSpkrActivityMask` in an extension substream asset descriptor.
 */
const DTS_AMODE_CHANNEL_LAYOUTS = [
    0x0001, 0x0002, 0x0002, 0x0002, 0x0002, 0x0003, 0x0012, 0x0013,
    0x0006, 0x0007, 0x0206, 0x0143, 0x0053, 0x0207, 0x0246, 0x0217,
];
/** The LFE1 speaker bit in a channel layout mask. */
const DTS_CHANNEL_LAYOUT_LFE1 = 0x0008;
/** The channel layout bits that stand for a pair of speakers rather than a single one. */
const DTS_CHANNEL_LAYOUT_PAIR_MASK = 0xae66;
/** Reference clock rates indexed by nuRefClockCode. The last code is unused. Table 7-3 */
const DTS_EXSS_REF_CLOCKS = [32000, 44100, 48000, 0];
/** Sample rates used by extension substream assets, indexed by nuMaxSampleRate. */
const DTS_EXSS_SAMPLE_RATES = [
    8000, 16000, 32000, 64000, 128000, 22050, 44100, 88200,
    176400, 352800, 12000, 24000, 48000, 96000, 192000, 384000,
];
/** Frame durations that the DTSSpecificBox can express, indexed by FrameDuration. */
const DTS_SPECIFIC_BOX_FRAME_DURATIONS = [512, 1024, 2048, 4096];
export type DtsCoreFrameInfo = {
    /** Size of the core substream frame in bytes */
    frameSize: number;
    sampleRate: number;
    numberOfChannels: number;
    /** Number of PCM samples the frame decodes to */
    sampleCount: number;
    /** Speaker layout mask */
    channelLayout: number;
    /** Audio channel arrangement (AMODE) */
    amode: number;
    /** Whether an LFE channel is present */
    lfePresent: boolean;
    /** Constant bit rate in bps, or 0 when the stream doesn't run at one */
    bitRate: number;
    /** Source PCM resolution in bits */
    pcmResolution: number;
    /** EXT_AUDIO_ID of the extension inside the core frame, or null if there is none */
    extAudioId: number | null;
};
export type DtsExssAssetInfo = {
    sampleRate: number;
    numberOfChannels: number;
    /** Number of PCM samples the frame decodes to */
    sampleCount: number;
    /** Speaker layout mask, or 0 when the asset doesn't declare one */
    channelLayout: number;
    /** Source PCM resolution in bits */
    pcmResolution: number;
};
export type DtsExssInfo = {
    /** Size of the extension substream in bytes */
    frameSize: number;
    /** Null when this substream omits the static fields that describe the stream */
    asset: DtsExssAssetInfo | null;
};
export type DtsFrameInfo = {
    /** Size of the entire frame in bytes, core substream plus any extension substreams */
    frameSize: number;
    sampleRate: number;
    numberOfChannels: number;
    /** Number of PCM samples the frame decodes to */
    sampleCount: number;
    /** Speaker layout mask */
    channelLayout: number;
    /** Source PCM resolution in bits */
    pcmResolution: number;
    /** Constant bit rate in bps, or 0 when the stream doesn't run at one */
    bitRate: number;
    /** The leading core substream, or null for extension-only streams such as DTS Express */
    core: DtsCoreFrameInfo | null;
    /** Whether the frame carries extension substreams on top of the core */
    hasExtensions: boolean;
};
/**
 * Parse one complete DTS frame, being a core substream frame followed by any number of extension substreams,
 * or an extension substream on its own. Section 5 and Section 7.4.1
 */
export const parseDtsFrame = (data: Uint8Array): DtsFrameInfo | null => {
    const core = parseDtsCoreFrameHeader(data);
    const view = toDataView(data);
    // The core substream is padded out to a 4-byte boundary before the first extension substream starts
    let offset = core ? Math.ceil(core.frameSize / 4) * 4 : 0;
    let firstExss: DtsExssInfo | null = null;
    while (offset + 4 <= data.length && view.getUint32(offset) === DTS_EXSS_SYNC_WORD) {
        const exss = parseDtsExssHeader(data.subarray(offset));
        if (!exss) {
            break;
        }
        firstExss ??= exss;
        offset += exss.frameSize;
    }
    if (core) {
        // The core describes what every DTS decoder can play back; the extension substreams only build on top of
        // it, so the core's parameters are the ones we report.
        return {
            frameSize: firstExss ? offset : core.frameSize,
            sampleRate: core.sampleRate,
            numberOfChannels: core.numberOfChannels,
            sampleCount: core.sampleCount,
            channelLayout: core.channelLayout,
            pcmResolution: core.pcmResolution,
            bitRate: core.bitRate,
            core,
            hasExtensions: firstExss !== null,
        };
    }
    if (!firstExss?.asset) {
        return null;
    }
    const { asset } = firstExss;
    return {
        frameSize: offset,
        sampleRate: asset.sampleRate,
        numberOfChannels: asset.numberOfChannels,
        sampleCount: asset.sampleCount,
        channelLayout: asset.channelLayout,
        pcmResolution: asset.pcmResolution,
        bitRate: 0,
        core: null,
        hasExtensions: true,
    };
};
/**
 * Works out which four-character code describes a packet, or null when the packet doesn't say. Telling 'dtsl'
 * from 'dtse' would mean working out whether the asset holds XLL or LBR data, which sits behind the speaker
 * remapping and mixing metadata deep in the asset descriptor, so we don't do it.
 */
export const extractDtsFourCcFromPacket = (data: Uint8Array): DtsFourCc | null => {
    const frameInfo = parseDtsFrame(data);
    if (!frameInfo?.core) {
        return null;
    }
    return frameInfo.hasExtensions ? 'dtsh' : 'dtsc';
};
/** Parse the header of a core substream frame. Section 5.3 */
export const parseDtsCoreFrameHeader = (data: Uint8Array): DtsCoreFrameInfo | null => {
    if (data.length < DTS_CORE_FRAME_HEADER_SIZE) {
        return null;
    }
    if (data[0] !== 0x7f || data[1] !== 0xfe || data[2] !== 0x80 || data[3] !== 0x01) {
        return null;
    }
    const bitstream = new Bitstream(data);
    bitstream.skipBits(32); // SYNC
    bitstream.skipBits(1); // FTYPE
    // Terminating frames carry fewer samples than a full PCM block; we don't handle those
    if (bitstream.readBits(5) !== DTS_PCM_BLOCK_SAMPLES - 1) {
        return null;
    }
    const cpf = bitstream.readBits(1);
    const npcmblocks = bitstream.readBits(7) + 1;
    if (npcmblocks % DTS_SUBBAND_SAMPLES !== 0) {
        return null;
    }
    const frameSize = bitstream.readBits(14) + 1;
    if (frameSize < 96) {
        return null;
    }
    const amode = bitstream.readBits(6);
    if (amode >= DTS_AMODE_CHANNEL_COUNTS.length) {
        return null;
    }
    const sampleRate = DTS_CORE_SAMPLE_RATES[bitstream.readBits(4)]!;
    if (sampleRate === 0) {
        return null;
    }
    const bitRate = DTS_CORE_BIT_RATES[bitstream.readBits(5)]!;
    if (bitstream.readBits(1) !== 0) {
        return null; // A reserved bit that must be zero, so a cheap way to reject false sync words
    }
    bitstream.skipBits(1 + 1 + 1 + 1); // DYNF, TIMEF, AUXF, HDCD
    const extAudioId = bitstream.readBits(3);
    const extAudio = bitstream.readBits(1);
    bitstream.skipBits(1); // ASPF
    const lff = bitstream.readBits(2);
    if (lff === 3) {
        return null;
    }
    bitstream.skipBits(1); // HFLAG
    if (cpf) {
        bitstream.skipBits(16); // HCRC
    }
    bitstream.skipBits(1 + 4 + 2); // FILTS, VERNUM, CHIST
    const pcmResolution = DTS_PCM_RESOLUTIONS[bitstream.readBits(3)]!;
    if (pcmResolution === 0) {
        return null;
    }
    const lfePresent = lff !== 0;
    return {
        frameSize,
        sampleRate,
        numberOfChannels: DTS_AMODE_CHANNEL_COUNTS[amode]! + (lfePresent ? 1 : 0),
        sampleCount: npcmblocks * DTS_PCM_BLOCK_SAMPLES,
        channelLayout: DTS_AMODE_CHANNEL_LAYOUTS[amode]! | (lfePresent ? DTS_CHANNEL_LAYOUT_LFE1 : 0),
        amode,
        lfePresent,
        bitRate,
        pcmResolution,
        extAudioId: extAudio ? extAudioId : null,
    };
};
/** Parse the header of an extension substream, along with its first audio asset descriptor. Section 7.4.1 */
export const parseDtsExssHeader = (data: Uint8Array): DtsExssInfo | null => {
    if (data.length < DTS_EXSS_HEADER_PREFIX_SIZE) {
        return null;
    }
    if (data[0] !== 0x64 || data[1] !== 0x58 || data[2] !== 0x20 || data[3] !== 0x25) {
        return null;
    }
    const bitstream = new Bitstream(data);
    bitstream.skipBits(32); // SYNC
    bitstream.skipBits(8); // nuUserDefinedBits
    const extSsIndex = bitstream.readBits(2);
    const wideHeader = bitstream.readBits(1);
    const headerSizeBits = 8 + 4 * wideHeader;
    const frameSizeBits = 16 + 4 * wideHeader;
    bitstream.skipBits(headerSizeBits); // nuExtSSHeaderSize
    const frameSize = bitstream.readBits(frameSizeBits) + 1;
    // Everything past this point can run off the end of what we were given, in which case the Bitstream keeps
    // handing out zeroes; the bounds check further down catches that
    const incomplete: DtsExssInfo = { frameSize, asset: null };
    if (!bitstream.readBits(1)) { // bStaticFieldsPresent
        return incomplete;
    }
    const refClock = DTS_EXSS_REF_CLOCKS[bitstream.readBits(2)]!; // nuRefClockCode
    // The frame duration is a count of reference clock cycles, not of samples
    const frameDurationCycles = 512 * (bitstream.readBits(3) + 1); // nuExSSFrameDurationCode
    if (bitstream.readBits(1)) { // bTimeStampFlag
        bitstream.skipBits(32 + 4); // nuTimeStamp, nLSB
    }
    const numAudioPresentations = bitstream.readBits(3) + 1;
    const numAssets = bitstream.readBits(3) + 1;
    const activeExssMasks: number[] = [];
    for (let i = 0; i < numAudioPresentations; i++) {
        activeExssMasks.push(bitstream.readBits(extSsIndex + 1));
    }
    for (const mask of activeExssMasks) {
        bitstream.skipBits(8 * popcount(mask)); // nuActiveAssetMask
    }
    if (bitstream.readBits(1)) { // bMixMetadataEnbl
        bitstream.skipBits(2); // nuMixMetadataAdjLevel
        const spkrMaskBits = (bitstream.readBits(2) + 1) << 2;
        const numMixOutConfigs = bitstream.readBits(2) + 1;
        bitstream.skipBits(numMixOutConfigs * spkrMaskBits); // nuMixOutChMask
    }
    for (let i = 0; i < numAssets; i++) {
        bitstream.skipBits(frameSizeBits); // nuAssetFsize
    }
    // From here on we're inside the first audio asset descriptor
    bitstream.skipBits(9); // nuAssetDescriptFsize
    bitstream.skipBits(3); // nuAssetIndex
    if (bitstream.readBits(1)) { // bAssetTypeDescrPresent
        bitstream.skipBits(4); // nuAssetTypeDescriptor
    }
    if (bitstream.readBits(1)) { // bLanguageDescrPresent
        bitstream.skipBits(24); // LanguageDescriptor
    }
    if (bitstream.readBits(1)) { // bInfoTextPresent
        bitstream.skipBits(8 * (bitstream.readBits(10) + 1)); // nuInfoTextByteSize, InfoTextString
    }
    const pcmResolution = bitstream.readBits(5) + 1;
    const sampleRate = DTS_EXSS_SAMPLE_RATES[bitstream.readBits(4)]!;
    const numberOfChannels = bitstream.readBits(8) + 1;
    let channelLayout = 0;
    if (bitstream.readBits(1)) { // bOne2OneMapChannels2Speakers
        if (numberOfChannels > 2) {
            bitstream.skipBits(1); // bEmbeddedStereoFlag
        }
        if (numberOfChannels > 6) {
            bitstream.skipBits(1); // bEmbeddedSixChFlag
        }
        if (bitstream.readBits(1)) { // bSpkrMaskEnabled
            const spkrMaskBits = (bitstream.readBits(2) + 1) << 2;
            channelLayout = bitstream.readBits(spkrMaskBits); // nuSpkrActivityMask
        }
    }
    if (refClock === 0 || bitstream.getBitsLeft() < 0) {
        return incomplete;
    }
    return {
        frameSize,
        asset: {
            sampleRate,
            numberOfChannels,
            sampleCount: Math.round(frameDurationCycles * sampleRate / refClock),
            channelLayout,
            pcmResolution,
        },
    };
};
export type DtsSpecificBoxInfo = {
    sampleRate: number;
    maxBitrate: number;
    avgBitrate: number;
    pcmSampleDepth: number;
    /** Number of PCM samples one frame decodes to */
    sampleCount: number;
    /** Speaker layout mask, or 0 when the box doesn't declare one */
    channelLayout: number;
    /** Null when the box carries nothing we can derive a channel count from */
    numberOfChannels: number | null;
};
/** Parse a DTSSpecificBox (ddts). */
export const parseDtsSpecificBox = (data: Uint8Array): DtsSpecificBoxInfo | null => {
    if (data.length < DTS_SPECIFIC_BOX_SIZE) {
        return null;
    }
    const view = toDataView(data);
    const sampleRate = view.getUint32(0);
    if (sampleRate === 0) {
        return null;
    }
    const bitstream = new Bitstream(data);
    bitstream.seekToByte(13);
    const frameDuration = bitstream.readBits(2);
    bitstream.skipBits(5); // StreamConstruction
    const coreLfePresent = bitstream.readBits(1);
    const coreLayout = bitstream.readBits(6);
    bitstream.skipBits(14); // CoreSize
    bitstream.skipBits(1); // StereoDownmix
    bitstream.skipBits(3); // RepresentationType
    const channelLayout = bitstream.readBits(16);
    let numberOfChannels: number | null = null;
    if (channelLayout !== 0) {
        numberOfChannels = getDtsChannelCount(channelLayout);
    }
    else if (coreLayout < DTS_AMODE_CHANNEL_COUNTS.length) {
        numberOfChannels = DTS_AMODE_CHANNEL_COUNTS[coreLayout]! + coreLfePresent;
    }
    return {
        sampleRate,
        maxBitrate: view.getUint32(4),
        avgBitrate: view.getUint32(8),
        pcmSampleDepth: data[12]!,
        sampleCount: DTS_SPECIFIC_BOX_FRAME_DURATIONS[frameDuration]!,
        channelLayout,
        numberOfChannels,
    };
};
/** Build the payload of a DTSSpecificBox (ddts) from a frame of the stream it describes. */
export const buildDtsSpecificBox = (frameInfo: DtsFrameInfo) => {
    const bytes = new Uint8Array(DTS_SPECIFIC_BOX_SIZE);
    const view = toDataView(bytes);
    view.setUint32(0, frameInfo.sampleRate);
    view.setUint32(4, frameInfo.bitRate);
    view.setUint32(8, frameInfo.bitRate);
    bytes[12] = frameInfo.pcmResolution;
    // The spec only defines codes for streams built out of a known set of substreams. Anything else is required
    // to be signaled as 0, meaning the construction is left unspecified.
    let streamConstruction = 0;
    if (frameInfo.core && !frameInfo.hasExtensions) {
        const { extAudioId } = frameInfo.core;
        streamConstruction = extAudioId === null ? 1 : (DTS_CORE_EXTENSION_STREAM_CONSTRUCTIONS[extAudioId] ?? 0);
    }
    const bitstream = new Bitstream(bytes);
    bitstream.seekToByte(13);
    bitstream.writeBits(2, Math.max(DTS_SPECIFIC_BOX_FRAME_DURATIONS.indexOf(frameInfo.sampleCount), 0));
    bitstream.writeBits(5, streamConstruction);
    bitstream.writeBits(1, frameInfo.core?.lfePresent ? 1 : 0);
    bitstream.writeBits(6, frameInfo.core?.amode ?? 0);
    bitstream.writeBits(14, frameInfo.core ? frameInfo.core.frameSize - 1 : 0);
    bitstream.writeBits(1, 0); // StereoDownmix
    bitstream.writeBits(3, 0); // RepresentationType
    bitstream.writeBits(16, frameInfo.channelLayout);
    bitstream.writeBits(1, 0); // MultiAssetFlag
    bitstream.writeBits(1, 0); // LBRDurationMod
    bitstream.writeBits(1, 0); // ReservedBoxPresent
    bitstream.writeBits(5, 0); // Reserved
    return bytes;
};
/** Count the channels in a DTS speaker layout mask, where some bits stand for a pair of speakers. */
const getDtsChannelCount = (channelLayout: number) => {
    return popcount(channelLayout) + popcount(channelLayout & DTS_CHANNEL_LAYOUT_PAIR_MASK);
};
// Keyed by EXT_AUDIO_ID: XCh, X96 and XXCh inside the core frame. Table E-2
const DTS_CORE_EXTENSION_STREAM_CONSTRUCTIONS: Record<number, number> = {
    0: 2,
    2: 4,
    6: 3,
};
