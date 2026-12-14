/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
// Subset based on patched Mediabunny 1.66.7; see THIRD_PARTY_NOTICES.md at the package root.
import { RichImageData } from '../metadata';
import { TextDecoder, textDecoder } from '../misc';
import { FileSlice, readAscii, readBytes, readI32Be, readU16Be, readU32Be, readU64Be, readU8 } from '../reader';
export const MIN_BOX_HEADER_SIZE = 8;
export const MAX_BOX_HEADER_SIZE = 16;
export const readBoxHeader = (slice: FileSlice, fileEnd: number | null = null) => {
    const startPos = slice.filePos;
    let totalSize = readU32Be(slice);
    const name = readAscii(slice, 4);
    let headerSize = 8;
    const hasLargeSize = totalSize === 1;
    if (hasLargeSize) {
        if (slice.remainingLength < 8)
            return null;
        totalSize = readU64Be(slice);
        headerSize = 16;
    }
    else if (totalSize === 0 && fileEnd !== null) {
        // A zero-sized box extends through the physical end of the file.
        totalSize = fileEnd - startPos;
    }
    const contentSize = totalSize - headerSize;
    if (contentSize < 0) {
        return null; // Hardly a box is it
    }
    return { name, totalSize, headerSize, contentSize };
};
export const readFixed_16_16 = (slice: FileSlice) => {
    return readI32Be(slice) / 0x10000;
};
export const readFixed_2_30 = (slice: FileSlice) => {
    return readI32Be(slice) / 0x40000000;
};
export const readIsomVariableInteger = (slice: FileSlice) => {
    let result = 0;
    for (let i = 0; i < 4 && slice.remainingLength; i++) {
        result <<= 7;
        const nextByte = readU8(slice);
        result |= nextByte & 0x7f;
        if ((nextByte & 0x80) === 0) {
            return result;
        }
    }
    return null; // A fourth continuation bit leaves the length unterminated.
};
/** A nested descriptor cannot use bytes belonging to the following descriptor. */
const readDescriptorPayload = (parent: FileSlice, tag: number) => {
    if (parent.remainingLength < 2 || readU8(parent) !== tag) {
        return null;
    }
    const size = readIsomVariableInteger(parent);
    if (size === null || size > parent.remainingLength) {
        return null;
    }
    const payload = parent.slice(parent.filePos, size);
    parent.skip(size);
    return payload;
};
export const readEsDescriptor = (box: FileSlice) => {
    const slice = readDescriptorPayload(box, 0x03);
    if (!slice || slice.length < 3) {
        return null;
    }
    slice.skip(2); // ES ID
    const mixed = readU8(slice);
    const streamDependenceFlag = (mixed & 0x80) !== 0;
    const urlFlag = (mixed & 0x40) !== 0;
    const ocrStreamFlag = (mixed & 0x20) !== 0;
    if (streamDependenceFlag) {
        slice.skip(2);
    }
    if (urlFlag) {
        if (!slice.remainingLength) {
            return null;
        }
        const urlLength = readU8(slice);
        slice.skip(urlLength);
    }
    if (ocrStreamFlag) {
        slice.skip(2);
    }
    const config = readDescriptorPayload(slice, 0x04);
    if (!config || config.length < 13) {
        return null;
    }
    const objectTypeIndication = readU8(config);
    config.skip(1 + 3 + 4 + 4);
    let decoderSpecificInfo: Uint8Array | null = null;
    if (config.remainingLength) {
        const info = readDescriptorPayload(config, 0x05);
        if (!info) {
            return null;
        }
        decoderSpecificInfo = readBytes(info, info.length);
    }
    return {
        objectTypeIndication,
        decoderSpecificInfo,
    };
};
export const readMetadataStringShort = (slice: FileSlice) => {
    let stringLength = readU16Be(slice);
    slice.skip(2); // Language
    stringLength = Math.min(stringLength, slice.remainingLength);
    return textDecoder.decode(readBytes(slice, stringLength));
};
export const readDataBox = (slice: FileSlice) => {
    const header = readBoxHeader(slice);
    if (!header || header.name !== 'data') {
        return null;
    }
    if (header.contentSize < 8 || slice.remainingLength < 8) {
        // Box is too small
        return null;
    }
    const typeIndicator = readU32Be(slice);
    slice.skip(4); // Locale indicator
    const data = readBytes(slice, header.contentSize - 8);
    switch (typeIndicator) {
        case 1: return textDecoder.decode(data); // UTF-8
        case 2: return new TextDecoder('utf-16be').decode(data); // UTF-16-BE
        case 13: return new RichImageData(data, 'image/jpeg');
        case 14: return new RichImageData(data, 'image/png');
        case 27: return new RichImageData(data, 'image/bmp');
        default: return data;
    }
};
