/*!
 * Copyright (c) 2026-present, Vanilagy and contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
// Subset based on patched Mediabunny 1.66.2; see THIRD_PARTY_NOTICES.md at the package root.
import { aacFragmentRollGroups, type Box, free, ftyp, IsobmffBoxWriter, mdat, mfra, moof, moov, sidx, styp, vtta, vttc, vtte } from './isobmff-boxes';
import { Muxer } from '../muxer';
import { Output, OutputAudioTrack, OutputSubtitleTrack, OutputTrack, OutputVideoTrack, type TrackType } from '../output';
import { Writer } from '../writer';
import { BufferTarget } from '../target';
import { assert, computeRationalApproximation, last, promiseWithResolvers, type Rational, simplifyRational } from '../misc';
import { type IsobmffOutputFormatOptions, type IsobmffStoredSample, IsobmffOutputFormat, MovOutputFormat, CmafOutputFormat } from '../output-format';
import { inlineTimestampRegex, type SubtitleConfig, type SubtitleCue, type SubtitleMetadata } from '../subtitles';
import { aacChannelMap, aacFrequencyTable, type AacProgramConfigElement, buildAacAudioSpecificConfig, getAacProgramConfigElementChannelCount, readAdtsProgramConfigElement } from '../../shared/aac-misc';
import { parsePcmCodec, PCM_AUDIO_CODECS, type PcmAudioCodec, type SubtitleCodec, validateAudioChunkMetadata, validateSubtitleMetadata, validateVideoChunkMetadata } from '../codec';
import { MAX_ADTS_FRAME_HEADER_SIZE, MIN_ADTS_FRAME_HEADER_SIZE, readAdtsFrameHeader } from '../adts/adts-reader';
import { FileSlice } from '../reader';
import { EncodedPacket, type PacketType } from '../packet';
import { concatNalUnitsInLengthPrefixed, extractAvcDecoderConfigurationRecord, extractHevcDecoderConfigurationRecord, iterateNalUnitsInAnnexB, serializeAvcDecoderConfigurationRecord, serializeHevcDecoderConfigurationRecord } from '../codec-data';
import { buildIsobmffMimeType } from './isobmff-misc';
import { MAX_BOX_HEADER_SIZE, MIN_BOX_HEADER_SIZE } from './isobmff-reader';
export const GLOBAL_TIMESCALE = 57600;
// LCM of a bunch of common frame rates (24, 25, 30, 60, 144, ...)
const TIMESTAMP_OFFSET = 2082844800;
// Seconds between Jan 1 1904 and Jan 1 1970
export type Sample = {
    timestamp: number;
    decodeTimestamp: number;
    duration: number;
    data: Uint8Array | null;
    storeId?: number | undefined;
    mediaOffset?: number | undefined;
    size: number;
    type: PacketType;
    timescaleUnitsToNextSample: number;
    /** Only needed until the sample is assigned to a stored GOP. */
    hasDecodeDuration?: boolean;
};
/** Store implementations may expose non-enumerable fields or prototype accessors. */
const sampleFromRecord = (row: IsobmffStoredSample, storeId: number, timestampOffset = 0) => ({
    data: null,
    storeId,
    timestamp: row.timestamp - timestampOffset,
    decodeTimestamp: row.decodeTimestamp - timestampOffset,
    duration: row.duration,
    mediaOffset: row.mediaOffset,
    size: row.size,
    type: row.type,
    timescaleUnitsToNextSample: row.timescaleUnitsToNextSample,
});
type Chunk = {
    /** The lowest presentation timestamp in this chunk */
    startTimestamp: number;
    samples: Sample[];
    offset: number | null;
    // In the case of a fragmented file, this indicates the position of the moof box pointing to the data in this chunk
    moofOffset: number | null;
    // In the case of a fragmented file, this indicates the index of the traf box in the moof box pointing to the data
    // in this chunk
    trafIndex: number | null;
    useBaseDataOffset?: boolean | undefined;
    storedStart?: number | undefined;
    storedCount?: number | undefined;
    storedBytes?: number | undefined;
};
export type IsobmffTrackData = {
    muxer: IsobmffMuxer;
    timescale: number;
    samples: Sample[];
    sampleQueue: Sample[];
    timestampProcessingQueue: Sample[];
    timeToSampleTable: {
        sampleCount: number;
        sampleDelta: number;
    }[];
    compositionTimeOffsetTable: {
        sampleCount: number;
        sampleCompositionTimeOffset: number;
    }[];
    lastTimescaleUnits: number | null;
    lastSample: Sample | null;
    startTimestampOffset: number | null;
    writtenPresentationEnd?: number;
    finalizedChunks: Chunk[];
    fragmentIndexCount: number;
    closed: boolean;
    storedQueueStart: number;
    storedQueueEnd: number;
    storedGopStart: number;
    storedGopCount: number;
    storedGopHasDecodeDurations?: boolean;
    decodeDurationRemainder?: number;
    currentChunk: Chunk | null;
    tfraEntries: {
        timestamp: number;
        moofOffset: number;
        trafIndex: number;
        sampleIndex: number;
    }[];
    compactlyCodedChunkTable: {
        firstChunk: number;
        samplesPerChunk: number;
    }[];
    // 0 means unknown
    avgBitrate: number;
    maxBitrate: number;
} & ({
    track: OutputVideoTrack;
    type: 'video';
    info: {
        width: number;
        height: number;
        pixelAspectRatio: Rational;
        decoderConfig: VideoDecoderConfig;
        /**
         * The "Annex B transformation" involves converting the raw packet data from Annex B to
         * "MP4" (length-prefixed) format.
         * https://stackoverflow.com/questions/24884827
         */
        requiresAnnexBTransformation: boolean;
        hasAlphaChannel: boolean;
    };
} | {
    track: OutputAudioTrack;
    type: 'audio';
    info: {
        numberOfChannels: number;
        sampleRate: number;
        decoderConfig: AudioDecoderConfig;
        /**
         * The "PCM transformation" is making every sample in the sample table be exactly one PCM audio sample long.
         * Some players expect this for PCM audio.
         */
        requiresPcmTransformation: boolean;
        expectedNextPcmPacketTimestamp: number | null;
        /**
         * The "ADTS stripping" involves removing the ADTS header from each AAC packet. SOBMFF stores raw AAC data, not
         * ADTS-wrapped data.
         */
        requiresAdtsStripping: boolean;
        primingPacket: EncodedPacket | null;
    };
} | {
    track: OutputSubtitleTrack;
    type: 'subtitle';
    info: {
        config: SubtitleConfig;
    };
    lastCueEndTimestamp: number | null;
    cueQueue: {
        cue: SubtitleCue;
        start: number;
        end: number;
    }[];
    nextSourceId: number;
    cueToSourceId: WeakMap<SubtitleCue, number>;
});
export type IsobmffVideoTrackData = IsobmffTrackData & {
    type: 'video';
};
export type IsobmffAudioTrackData = IsobmffTrackData & {
    type: 'audio';
};
export type IsobmffSubtitleTrackData = IsobmffTrackData & {
    type: 'subtitle';
};
export type IsobmffMetadata = {
    name?: string | undefined;
};
export const getTrackMetadata = (trackData: IsobmffTrackData) => {
    const metadata: IsobmffMetadata = {};
    const track = trackData.track as OutputTrack;
    if (track.metadata.name !== undefined) {
        metadata.name = track.metadata.name;
    }
    return metadata;
};
export const intoTimescale = (timeInSeconds: number, timescale: number, round = true) => {
    const value = timeInSeconds * timescale;
    return round ? Math.round(value) : value;
};
export const MAX_MP4_UINT32 = 0xffffffff;

export const quantizeDecodeDuration = (duration: number, timescale: number, remainder: number) => {
    const preciseTicks = intoTimescale(duration, timescale, false) + remainder;
    const ticks = Math.round(preciseTicks);
    return { ticks, remainder: preciseTicks - ticks };
};

export const quantizeAv1SampleTiming = (timestamp: number, duration: number, timescale: number) => {
    const startTicks = intoTimescale(timestamp, timescale);
    const durationTicks = intoTimescale(timestamp + duration, timescale) - startTicks;
    return { startTicks, durationTicks };
};

export const validateMp4SampleDuration = (ticks: number) => {
    if (!Number.isSafeInteger(ticks) || ticks < 0 || ticks > MAX_MP4_UINT32) {
        throw new RangeError('MP4 sample duration exceeds the unsigned 32-bit field range.');
    }
};

export const validateMp4CompositionOffset = (ticks: number, unsigned: boolean) => {
    if (!Number.isSafeInteger(ticks)
        || ticks < (unsigned ? 0 : -(2 ** 31))
        || ticks > (unsigned ? MAX_MP4_UINT32 : 2 ** 31 - 1)) {
        throw new RangeError(`MP4 composition offset exceeds the ${unsigned ? 'unsigned' : 'signed'} 32-bit field range.`);
    }
};

export const presentationSpan = (trackData: IsobmffTrackData) => {
    const timing = trackData.muxer.formatOptions._fragmentTrackTimings?.get(trackData.track.id);
    if (timing) {
        return timing.presentationEnd - timing.presentationStart;
    }
    if (trackData.samples.length === 0) {
        return 0;
    }
    let minTimestamp = Infinity;
    let maxEndTimestamp = -Infinity;
    for (let i = 0; i < trackData.samples.length; i++) {
        const sample = trackData.samples[i]!;
        if (sample.timestamp < minTimestamp) {
            minTimestamp = sample.timestamp;
        }
        if (sample.timestamp + sample.duration > maxEndTimestamp) {
            maxEndTimestamp = sample.timestamp + sample.duration;
        }
    }
    if (minTimestamp === Infinity) {
        return 0;
    }
    return maxEndTimestamp - minTimestamp;
};
export class IsobmffMuxer extends Muxer {
    format: IsobmffOutputFormat;
    formatOptions: IsobmffOutputFormatOptions;
    private writer: Writer | null = null;
    private boxWriter: IsobmffBoxWriter | null = null;
    private initWriter: Writer | null = null;
    private initBoxWriter: IsobmffBoxWriter | null = null;
    private fastStart!: NonNullable<IsobmffOutputFormatOptions['fastStart']>;
    isFragmented!: boolean;
    isQuickTime: boolean;
    isCmaf: boolean;
    private auxTarget = new BufferTarget();
    private auxWriter = new Writer(this.auxTarget, false);
    private auxBoxWriter = new IsobmffBoxWriter(this.auxWriter);
    private mdat: Box | null = null;
    private ftypSize: number | null = null;
    trackDatas: IsobmffTrackData[] = [];
    private allTracksKnown = promiseWithResolvers();
    creationTime!: number;
    private finalizedChunks: Chunk[] = [];
    private wroteFragmentedHeader = false;
    private fragmentMovieHeader: { offset: number; size: number } | null = null;
    private nextFragmentNumber = 1;
    // Only relevant for fragmented files, to make sure new fragments start with the highest timestamp seen so far
    private maxWrittenTimestamp = -Infinity;
    minWrittenTimestamp = Infinity;
    maxWrittenEndTimestamp = -Infinity;
    minimumFragmentDuration: number;
    private segmentHeaderSize: number | null = null;
    constructor(output: Output, format: IsobmffOutputFormat) {
        super(output);
        this.format = format;
        this.formatOptions = { ...format._options };
        this.isQuickTime = format instanceof MovOutputFormat;
        this.isCmaf = format instanceof CmafOutputFormat;
        this.minimumFragmentDuration = this.formatOptions.minimumFragmentDuration
            ?? (format instanceof CmafOutputFormat ? Infinity : 1);
        this.auxWriter.start();
    }
    async start() {
        const release = await this.mutex.acquire();
        try {
            const creationDate = this.output._metadataTags.creationTime === undefined
                ? new Date()
                : this.output._metadataTags.creationTime;
            this.creationTime = creationDate
                ? Math.floor(creationDate.getTime() / 1000) + TIMESTAMP_OFFSET
                : 0;
            if (creationDate && this.creationTime <= 0) {
                throw new Error('creationTime must be after 1904-01-01T00:00:00Z for MP4/QuickTime files.');
            }
            if (!this.isCmaf) {
                this.writer = await this.output._getRootWriter(target => (this.formatOptions.fastStart !== undefined
                    ? this.formatOptions.fastStart === 'fragmented' && this.formatOptions._fragmentTrackTimings === undefined
                    : target instanceof BufferTarget // Since if this is the case we'll use 'in-memory'
                ));
                this.boxWriter = new IsobmffBoxWriter(this.writer);
                // If the fastStart option isn't defined, enable in-memory fast start if the target is an ArrayBuffer, as
                // the memory usage remains identical
                this.fastStart = this.formatOptions.fastStart
                    ?? (this.writer.target instanceof BufferTarget ? 'in-memory' : false);
                this.isFragmented = this.fastStart === 'fragmented';
            }
            else {
                this.fastStart = 'fragmented';
                this.isFragmented = true;
            }
            if (this.isCmaf) {
                if (!this.output._hasInitTarget()) {
                    throw new Error(`CMAF outputs require the initTarget field in OutputOptions to be set; the init segment`
                        + ` will be written to it.`);
                }
                // Set up the init writer to which we'll write the init segment
                const initTarget = await this.output._getInitTarget();
                const initWriter = new Writer(initTarget, true);
                initWriter.start();
                this.initWriter = initWriter;
                this.initBoxWriter = new IsobmffBoxWriter(initWriter);
            }
            const holdsAvc = this.output.tracks.some(x => x.isVideoTrack() && x.source._codec === 'avc');
            const holdsAv1 = this.output.tracks.some(x => x.isVideoTrack() && x.source._codec === 'av1');
            // Write the header
            {
                const boxWriter = this.initBoxWriter ?? this.boxWriter;
                assert(boxWriter);
                if (this.formatOptions.onFtyp) {
                    boxWriter.writer.startTrackingWrites();
                }
                boxWriter.writeBox(ftyp({
                    isQuickTime: this.isQuickTime,
                    holdsAvc,
                    holdsAv1,
                    fragmented: this.isFragmented,
                    cmaf: this.isCmaf,
                }));
                if (this.formatOptions.onFtyp) {
                    const { data, start } = boxWriter.writer.stopTrackingWrites();
                    this.formatOptions.onFtyp(data, start);
                }
                this.ftypSize = boxWriter.writer.getPos();
                if (this.isCmaf) {
                    await this.initWriter!.flush();
                }
            }
            if (this.fastStart === 'in-memory') {
                // We're write at finalization
            }
            else if (this.fastStart === 'reserve') {
                // Validate that all tracks have set maximumPacketCount
                for (const track of this.output.tracks) {
                    if (track.metadata.maximumPacketCount === undefined) {
                        throw new Error('All tracks must specify maximumPacketCount in their metadata when using'
                            + ' fastStart: \'reserve\'.');
                    }
                }
                // We'll start writing once we know all tracks
            }
            else if (this.isFragmented) {
                // We write the moov box once we write out the first fragment to make sure we get the decoder configs
            }
            else {
                assert(this.writer);
                assert(this.boxWriter);
                if (this.formatOptions.onMdat) {
                    this.writer.startTrackingWrites();
                }
                this.mdat = mdat(true); // Reserve large size by default, can refine this when finalizing.
                this.boxWriter.writeBox(this.mdat);
            }
            await this.writer?.flush();
            for (const track of this.output.tracks) {
                if (track.isVideoTrack() && track.metadata.decoderConfig) {
                    this.getVideoTrackData(track, track.metadata.primingPacket ?? null, { decoderConfig: track.metadata.decoderConfig });
                }
                else if (track.isAudioTrack() && track.metadata.decoderConfig) {
                    this.getAudioTrackData(track, track.metadata.primingPacket ?? null, { decoderConfig: track.metadata.decoderConfig });
                }
            }
        }
        finally {
            release();
        }
    }
    private allTracksAreKnown() {
        for (const track of this.output.tracks) {
            if (!track.source._closed && !this.trackDatas.some(x => x.track === track)) {
                return false; // We haven't seen a sample from this open track yet
            }
        }
        return true;
    }
    async getMimeType() {
        await this.allTracksKnown.promise;
        const codecStrings = this.trackDatas.map((trackData) => {
            if (trackData.type === 'video') {
                return trackData.info.decoderConfig.codec;
            }
            else if (trackData.type === 'audio') {
                return trackData.info.decoderConfig.codec;
            }
            else {
                const map: Record<SubtitleCodec, string> = {
                    webvtt: 'wvtt',
                };
                return map[trackData.track.source._codec];
            }
        });
        return buildIsobmffMimeType({
            isQuickTime: this.isQuickTime,
            hasVideo: this.trackDatas.some(x => x.type === 'video'),
            hasAudio: this.trackDatas.some(x => x.type === 'audio'),
            codecStrings,
        });
    }
    private getVideoTrackData(track: OutputVideoTrack, packet: EncodedPacket | null, meta?: EncodedVideoChunkMetadata) {
        const existingTrackData = this.trackDatas.find(x => x.track === track);
        if (existingTrackData) {
            return existingTrackData as IsobmffVideoTrackData;
        }
        validateVideoChunkMetadata(meta, track.source._codec);
        assert(meta);
        assert(meta.decoderConfig);
        const decoderConfig = { ...meta.decoderConfig };
        assert(decoderConfig.codedWidth !== undefined);
        assert(decoderConfig.codedHeight !== undefined);
        if (decoderConfig.codedWidth > 0xffff || decoderConfig.codedHeight > 0xffff) {
            throw new RangeError('Video dimensions exceed the MP4 sample entry field range.');
        }
        let requiresAnnexBTransformation = false;
        if (track.source._codec === 'avc' && !decoderConfig.description) {
            // ISOBMFF can only hold AVC in the AVCC format, not in Annex B, but the missing description indicates
            // Annex B. This means we'll need to do some converterino.
            if (!packet) {
                throw new Error('No AVC description provided; you must therefore provide a priming packet.');
            }
            const decoderConfigurationRecord = extractAvcDecoderConfigurationRecord(packet.data);
            if (!decoderConfigurationRecord) {
                throw new Error('Couldn\'t extract an AVCDecoderConfigurationRecord from the AVC packet. Make sure the packets are'
                    + ' in Annex B format (as specified in ITU-T-REC-H.264) when not providing a description, or'
                    + ' provide a description (must be an AVCDecoderConfigurationRecord as specified in ISO 14496-15)'
                    + ' and ensure the packets are in AVCC format.');
            }
            decoderConfig.description = serializeAvcDecoderConfigurationRecord(decoderConfigurationRecord);
            requiresAnnexBTransformation = true;
        }
        else if (track.source._codec === 'hevc' && !decoderConfig.description) {
            // ISOBMFF can only hold HEVC in the HEVC format, not in Annex B, but the missing description indicates
            // Annex B. This means we'll need to do some converterino.
            if (!packet) {
                throw new Error('No HEVC description provided; you must therefore provide a priming packet.');
            }
            const decoderConfigurationRecord = extractHevcDecoderConfigurationRecord(packet.data);
            if (!decoderConfigurationRecord) {
                throw new Error('Couldn\'t extract an HEVCDecoderConfigurationRecord from the HEVC packet. Make sure the packets'
                    + ' are in Annex B format (as specified in ITU-T-REC-H.265) when not providing a description, or'
                    + ' provide a description (must be an HEVCDecoderConfigurationRecord as specified in ISO 14496-15)'
                    + ' and ensure the packets are in HEVC format.');
            }
            decoderConfig.description = serializeHevcDecoderConfigurationRecord(decoderConfigurationRecord);
            requiresAnnexBTransformation = true;
        }
        // The frame rate set by the user may not be an integer. Since timescale is an integer, we'll approximate the
        // frame time (inverse of frame rate) with a rational number, then use that approximation's denominator
        // as the timescale.
        const timescale = computeRationalApproximation(1 / (track.metadata.frameRate ?? GLOBAL_TIMESCALE), 1e6).den;
        const displayAspectWidth = decoderConfig.displayAspectWidth;
        const displayAspectHeight = decoderConfig.displayAspectHeight;
        let pixelAspectRatio = { num: 1, den: 1 };
        if (displayAspectWidth !== undefined && displayAspectHeight !== undefined) {
            const display = simplifyRational({ num: displayAspectWidth, den: displayAspectHeight });
            const coded = simplifyRational({ num: decoderConfig.codedWidth, den: decoderConfig.codedHeight });
            // Cancel common factors before multiplication so a valid pasp survives large coded dimensions.
            const horizontal = simplifyRational({ num: display.num, den: coded.num });
            const vertical = simplifyRational({ num: coded.den, den: display.den });
            pixelAspectRatio = { num: horizontal.num * vertical.num, den: horizontal.den * vertical.den };
            if (pixelAspectRatio.num > 0xffffffff || pixelAspectRatio.den > 0xffffffff) {
                throw new RangeError('Pixel aspect ratio exceeds the MP4 pasp field range.');
            }
        }
        // Kicks for ProRes 4444.
        const hasAlphaChannel = decoderConfig.codec === 'ap4h' || decoderConfig.codec === 'ap4x';
        const decodeStart = this.formatOptions._fragmentTrackTimings?.get(track.id)?.decodeStart;
        const newTrackData: IsobmffVideoTrackData = {
            muxer: this,
            track,
            type: 'video',
            info: {
                width: decoderConfig.codedWidth,
                height: decoderConfig.codedHeight,
                pixelAspectRatio,
                decoderConfig: decoderConfig,
                requiresAnnexBTransformation,
                hasAlphaChannel,
            },
            timescale,
            samples: [],
            sampleQueue: [],
            timestampProcessingQueue: [],
            timeToSampleTable: [],
            compositionTimeOffsetTable: [],
            lastTimescaleUnits: null,
            lastSample: null,
            // A delayed video track starts at a positive tfdt. Only decode
            // preroll needs a media edit to shift the stored clock.
            startTimestampOffset: decodeStart === undefined ? null : Math.min(decodeStart, 0),
            finalizedChunks: [],
            fragmentIndexCount: 0,
            closed: false,
            storedQueueStart: 0, storedQueueEnd: 0, storedGopStart: 0, storedGopCount: 0,
            currentChunk: null,
            tfraEntries: [],
            compactlyCodedChunkTable: [],
            avgBitrate: track.source._nominalBitrate ?? track.metadata.averageBitrate ?? 0,
            maxBitrate: track.source._nominalBitrate ?? track.metadata.bitrate ?? 0,
        };
        this.trackDatas.push(newTrackData);
        this.trackDatas.sort((a, b) => a.track.id - b.track.id);
        if (this.allTracksAreKnown()) {
            this.allTracksKnown.resolve();
        }
        return newTrackData;
    }
    private getAudioTrackData(track: OutputAudioTrack, packet: EncodedPacket | null, meta?: EncodedAudioChunkMetadata) {
        const existingTrackData = this.trackDatas.find(x => x.track === track);
        if (existingTrackData) {
            return existingTrackData as IsobmffAudioTrackData;
        }
        validateAudioChunkMetadata(meta, track.source._codec);
        assert(meta);
        assert(meta.decoderConfig);
        const decoderConfig = { ...meta.decoderConfig };
        let requiresAdtsStripping = false;
        if (track.source._codec === 'aac' && !decoderConfig.description) {
            // ISOBMFF can only hold AAC in raw format, not ADTS, but the missing description indicates ADTS.
            // Parse the first packet to extract the AudioSpecificConfig.
            if (!packet) {
                throw new Error('No AAC description provided; you must therefore provide a priming packet.');
            }
            const adtsFrame = readAdtsFrameHeader(FileSlice.tempFromBytes(packet.data));
            if (!adtsFrame) {
                throw new Error('Couldn\'t parse ADTS header from the AAC packet. Make sure the packets are in ADTS format'
                    + ' (as specified in ISO 13818-7) when not providing a description, or provide a description'
                    + ' (must be an AudioSpecificConfig as specified in ISO 14496-3) and ensure the packets'
                    + ' are raw AAC data.');
            }
            let numberOfChannels: number;
            let programConfigElement: AacProgramConfigElement | null = null;
            if (adtsFrame.channelConfiguration === 0) {
                // The channel layout is described by a PCE in the frame, which has to move into the description
                const headerSize = adtsFrame.crcCheck === null
                    ? MIN_ADTS_FRAME_HEADER_SIZE
                    : MAX_ADTS_FRAME_HEADER_SIZE;
                const result = readAdtsProgramConfigElement(packet.data.subarray(headerSize));
                if (!result) {
                    throw new Error('ADTS frames with channel configuration 0 must begin with a program config element.');
                }
                programConfigElement = result.programConfigElement;
                numberOfChannels = getAacProgramConfigElementChannelCount(programConfigElement);
            }
            else {
                numberOfChannels = aacChannelMap[adtsFrame.channelConfiguration]!;
            }
            decoderConfig.description = buildAacAudioSpecificConfig({
                objectType: adtsFrame.objectType,
                outputSampleRate: aacFrequencyTable[adtsFrame.samplingFrequencyIndex]!,
                outputNumberOfChannels: numberOfChannels,
                programConfigElement,
            });
            requiresAdtsStripping = true;
        }
        if (!packet) {
            if (track.source._codec === 'ac3' && !decoderConfig.description) {
                throw new Error('AC-3 requires a dac3 description or a priming packet.');
            }
            if (track.source._codec === 'eac3') {
                throw new Error('E-AC-3 requires a priming packet.');
            }
            if (track.source._codec === 'dts') {
                throw new Error('DTS requires a priming packet.');
            }
        }
        const newTrackData: IsobmffAudioTrackData = {
            muxer: this,
            track,
            type: 'audio',
            info: {
                numberOfChannels: meta.decoderConfig.numberOfChannels,
                sampleRate: meta.decoderConfig.sampleRate,
                decoderConfig,
                requiresPcmTransformation: !this.isFragmented
                    && (PCM_AUDIO_CODECS as readonly string[]).includes(track.source._codec),
                expectedNextPcmPacketTimestamp: null,
                requiresAdtsStripping,
                primingPacket: packet,
            },
            timescale: decoderConfig.sampleRate,
            samples: [],
            sampleQueue: [],
            timestampProcessingQueue: [],
            timeToSampleTable: [],
            compositionTimeOffsetTable: [],
            lastTimescaleUnits: null,
            lastSample: null,
            startTimestampOffset: this.formatOptions._fragmentTrackTimings?.get(track.id)?.decodeStart ?? null,
            finalizedChunks: [],
            fragmentIndexCount: 0,
            closed: false,
            storedQueueStart: 0, storedQueueEnd: 0, storedGopStart: 0, storedGopCount: 0,
            currentChunk: null,
            tfraEntries: [],
            compactlyCodedChunkTable: [],
            avgBitrate: track.source._nominalBitrate ?? track.metadata.averageBitrate ?? 0,
            maxBitrate: track.source._nominalBitrate ?? track.metadata.bitrate ?? 0,
        };
        this.trackDatas.push(newTrackData);
        this.trackDatas.sort((a, b) => a.track.id - b.track.id);
        if (this.allTracksAreKnown()) {
            this.allTracksKnown.resolve();
        }
        return newTrackData;
    }
    private getSubtitleTrackData(track: OutputSubtitleTrack, meta?: SubtitleMetadata) {
        const existingTrackData = this.trackDatas.find(x => x.track === track);
        if (existingTrackData) {
            return existingTrackData as IsobmffSubtitleTrackData;
        }
        validateSubtitleMetadata(meta);
        assert(meta);
        assert(meta.config);
        const newTrackData: IsobmffSubtitleTrackData = {
            muxer: this,
            track,
            type: 'subtitle',
            info: {
                config: meta.config,
            },
            timescale: 1000, // Reasonable
            samples: [],
            sampleQueue: [],
            timestampProcessingQueue: [],
            timeToSampleTable: [],
            compositionTimeOffsetTable: [],
            lastTimescaleUnits: null,
            lastSample: null,
            startTimestampOffset: this.formatOptions._fragmentTrackTimings?.get(track.id)?.decodeStart ?? null,
            finalizedChunks: [],
            fragmentIndexCount: 0,
            closed: false,
            storedQueueStart: 0, storedQueueEnd: 0, storedGopStart: 0, storedGopCount: 0,
            currentChunk: null,
            tfraEntries: [],
            compactlyCodedChunkTable: [],
            avgBitrate: track.source._nominalBitrate ?? track.metadata.averageBitrate ?? 0,
            maxBitrate: track.source._nominalBitrate ?? track.metadata.bitrate ?? 0,
            lastCueEndTimestamp: null,
            cueQueue: [],
            nextSourceId: 0,
            cueToSourceId: new WeakMap(),
        };
        this.trackDatas.push(newTrackData);
        this.trackDatas.sort((a, b) => a.track.id - b.track.id);
        if (this.allTracksAreKnown()) {
            this.allTracksKnown.resolve();
        }
        return newTrackData;
    }
    async addEncodedVideoPacket(track: OutputVideoTrack, packet: EncodedPacket, meta?: EncodedVideoChunkMetadata) {
        const release = await this.mutex.acquire();
        try {
            const trackData = this.getVideoTrackData(track, packet, meta);
            let packetData = packet.data;
            if (trackData.info.requiresAnnexBTransformation) {
                const nalUnits = [...iterateNalUnitsInAnnexB(packetData)]
                    .map(loc => packetData.subarray(loc.offset, loc.offset + loc.length));
                if (nalUnits.length === 0) {
                    // It's not valid Annex B data
                    throw new Error('Failed to transform packet data. Make sure all packets are provided in Annex B format, as'
                        + ' specified in ITU-T-REC-H.264 and ITU-T-REC-H.265.');
                }
                // We don't strip things like SPS or PPS NALUs here, mainly because they can also appear in the middle
                // of a stream and potentially modify the parameters of it. So, let's just leave them in to be sure.
                packetData = concatNalUnitsInLengthPrefixed(nalUnits, 4);
            }
            this.validateTimestamp(trackData.track, packet.timestamp, packet.type === 'key');
            const internalSample = this.createSampleForTrack(trackData, packetData, packet.timestamp, packet.duration, packet.type, packet.sideData.decodeDuration);
            await this.registerSample(trackData, internalSample);
        }
        finally {
            release();
        }
    }
    async addEncodedAudioPacket(track: OutputAudioTrack, packet: EncodedPacket, meta?: EncodedAudioChunkMetadata) {
        const release = await this.mutex.acquire();
        try {
            const trackData = this.getAudioTrackData(track, packet, meta);
            let packetData = packet.data;
            if (trackData.info.requiresAdtsStripping) {
                const adtsFrame = readAdtsFrameHeader(FileSlice.tempFromBytes(packetData));
                if (!adtsFrame) {
                    throw new Error('Expected ADTS frame, didn\'t get one.');
                }
                const headerLength = adtsFrame.crcCheck === null
                    ? MIN_ADTS_FRAME_HEADER_SIZE
                    : MAX_ADTS_FRAME_HEADER_SIZE;
                packetData = packetData.subarray(headerLength);
            }
            this.validateTimestamp(trackData.track, packet.timestamp, packet.type === 'key');
            let timestamp = packet.timestamp;
            let duration = packet.duration;
            if (trackData.info.requiresPcmTransformation) {
                // Packets may have only approximate timestamp/duration information, but for our PCM logic, we need it
                // to be precise. So here, we refine the values.
                const pcmInfo = parsePcmCodec(trackData.info.decoderConfig.codec as PcmAudioCodec);
                const frameSize = pcmInfo.sampleSize * trackData.info.numberOfChannels;
                // Compute the precise duration
                duration = packetData.byteLength / frameSize / trackData.info.sampleRate;
                if (trackData.info.expectedNextPcmPacketTimestamp !== null) {
                    const diff = timestamp - trackData.info.expectedNextPcmPacketTimestamp;
                    if (diff < 0.01) {
                        timestamp = trackData.info.expectedNextPcmPacketTimestamp;
                    }
                    else {
                        const paddedDuration = await this.padWithSilence(trackData, trackData.info.expectedNextPcmPacketTimestamp, diff);
                        timestamp = trackData.info.expectedNextPcmPacketTimestamp + paddedDuration;
                    }
                }
                trackData.info.expectedNextPcmPacketTimestamp = timestamp + duration;
            }
            const internalSample = this.createSampleForTrack(trackData, packetData, timestamp, duration, packet.type, packet.sideData.decodeDuration);
            await this.registerSample(trackData, internalSample);
        }
        finally {
            release();
        }
    }
    private async padWithSilence(trackData: IsobmffAudioTrackData, timestamp: number, duration: number) {
        const deltaInTimescale = intoTimescale(duration, trackData.timescale);
        const { sampleSize, silentValue } = parsePcmCodec(trackData.info.decoderConfig.codec as PcmAudioCodec);
        // Pad at most a second at a time so long gaps don't need huge allocations
        const bytesPerFrame = sampleSize * trackData.info.numberOfChannels;
        const silence = new Uint8Array(bytesPerFrame * Math.min(deltaInTimescale, trackData.timescale))
            .fill(silentValue);
        for (let offset = 0; offset < deltaInTimescale; offset += trackData.timescale) {
            const frameCount = Math.min(deltaInTimescale - offset, trackData.timescale);
            const paddingSample = this.createSampleForTrack(trackData, silence.subarray(0, bytesPerFrame * frameCount), timestamp + offset / trackData.timescale, frameCount / trackData.timescale, 'key');
            await this.registerSample(trackData, paddingSample);
        }
        return deltaInTimescale / trackData.timescale;
    }
    async addSubtitleCue(track: OutputSubtitleTrack, cue: SubtitleCue, meta?: SubtitleMetadata) {
        const release = await this.mutex.acquire();
        try {
            const trackData = this.getSubtitleTrackData(track, meta);
            this.validateTimestamp(trackData.track, cue.timestamp, true);
            if (track.source._codec === 'webvtt') {
                // Snapping to the timescale makes touching cues compare equal despite floating point error
                const start = intoTimescale(cue.timestamp, trackData.timescale) / trackData.timescale;
                const end = intoTimescale(cue.timestamp + cue.duration, trackData.timescale) / trackData.timescale;
                // Cues without duration are never visible and can't be laid out into samples, so they're dropped
                if (end > start) {
                    trackData.cueQueue.push({
                        cue,
                        start,
                        end,
                    });
                }
                await this.processWebVTTCues(trackData, start);
            }
            else {
                // TODO
            }
        }
        finally {
            release();
        }
    }
    private async processWebVTTCues(trackData: IsobmffSubtitleTrackData, until: number) {
        // WebVTT cues need to undergo special processing as empty sections need to be padded out with samples, and
        // overlapping samples require special logic. The algorithm produces the format specified in ISO 14496-30.
        while (trackData.cueQueue.length > 0) {
            trackData.lastCueEndTimestamp ??= Math.min(0, trackData.cueQueue[0]!.start);
            const timestamps = new Set<number>([]);
            for (const { start, end } of trackData.cueQueue) {
                assert(start <= until);
                assert(trackData.lastCueEndTimestamp <= end);
                timestamps.add(Math.max(start, trackData.lastCueEndTimestamp)); // Start timestamp
                timestamps.add(end); // End timestamp
            }
            const sortedTimestamps = [...timestamps].sort((a, b) => a - b);
            // These are the timestamps of the next sample we'll create:
            const sampleStart = sortedTimestamps[0]!;
            const sampleEnd = sortedTimestamps[1] ?? sampleStart;
            if (until < sampleEnd) {
                break;
            }
            // We may need to pad out empty space with an vtte box
            if (trackData.lastCueEndTimestamp < sampleStart) {
                this.auxWriter.seek(0);
                const box = vtte();
                this.auxBoxWriter.writeBox(box);
                const body = this.auxTarget._getSlice(0, this.auxWriter.getPos());
                const sample = this.createSampleForTrack(trackData, body, trackData.lastCueEndTimestamp, sampleStart - trackData.lastCueEndTimestamp, 'key', 0);
                await this.registerSample(trackData, sample);
                trackData.lastCueEndTimestamp = sampleStart;
            }
            this.auxWriter.seek(0);
            for (let i = 0; i < trackData.cueQueue.length; i++) {
                const { cue, start, end } = trackData.cueQueue[i]!;
                if (start >= sampleEnd) {
                    break;
                }
                inlineTimestampRegex.lastIndex = 0;
                const containsTimestamp = inlineTimestampRegex.test(cue.text);
                let sourceId = trackData.cueToSourceId.get(cue);
                if (sourceId === undefined && sampleEnd < end) {
                    // We know this cue will appear in more than one sample, therefore we need to mark it with a
                    // unique ID
                    sourceId = trackData.nextSourceId++;
                    trackData.cueToSourceId.set(cue, sourceId);
                }
                if (cue.notes) {
                    // Any notes/comments are included in a special vtta box
                    const box = vtta(cue.notes);
                    this.auxBoxWriter.writeBox(box);
                }
                const box = vttc(cue.text, containsTimestamp ? sampleStart : null, cue.identifier ?? null, cue.settings ?? null, sourceId ?? null);
                this.auxBoxWriter.writeBox(box);
                if (end === sampleEnd) {
                    // The cue won't appear in any future sample, so we're done with it
                    trackData.cueQueue.splice(i--, 1);
                }
            }
            const body = this.auxTarget._getSlice(0, this.auxWriter.getPos());
            const sample = this.createSampleForTrack(trackData, body, sampleStart, sampleEnd - sampleStart, 'key', 0);
            await this.registerSample(trackData, sample);
            trackData.lastCueEndTimestamp = sampleEnd;
        }
    }
    private usesPlannedAv1Clock(trackData: IsobmffTrackData) {
        return this.formatOptions._fragmentSampleStore !== undefined
            && this.formatOptions._fragmentTrackTimings?.has(trackData.track.id) === true
            && trackData.track.source._codec === 'av1';
    }
    private createSampleForTrack(trackData: IsobmffTrackData, data: Uint8Array, timestamp: number, duration: number, type: PacketType, decodeDuration?: number) {
        let decodeUnits = intoTimescale(duration, trackData.timescale);
        if (this.usesPlannedAv1Clock(trackData)) {
            // AV1 uses the same decode and presentation timestamps. Round the
            // two endpoints together so starts and durations share one clock.
            const timing = quantizeAv1SampleTiming(timestamp, decodeDuration ?? duration, trackData.timescale);
            decodeUnits = timing.durationTicks;
            timestamp = timing.startTicks / trackData.timescale;
        }
        else if (decodeDuration !== undefined) {
            // Carry sub-tick precision across samples instead of rounding every
            // source delta independently (e.g. 30000/1001 fps into 57600 Hz).
            const quantized = quantizeDecodeDuration(decodeDuration, trackData.timescale, trackData.decodeDurationRemainder ?? 0);
            decodeUnits = quantized.ticks;
            trackData.decodeDurationRemainder = quantized.remainder;
        }
        const sample: Sample = {
            timestamp,
            decodeTimestamp: timestamp, // This may be refined later
            duration,
            data,
            size: data.byteLength,
            type,
            timescaleUnitsToNextSample: decodeUnits,
            hasDecodeDuration: decodeDuration !== undefined,
        };
        return sample;
    }
    private async processStoredTimestamps(track: IsobmffTrackData, nextSample?: Sample) {
        if (!track.storedGopCount)
            return;
        const store = this.formatOptions._fragmentSampleStore!;
        const decodeStart = this.formatOptions._fragmentTrackTimings?.get(track.track.id)?.decodeStart;
        if (!track.storedGopHasDecodeDurations || (decodeStart === undefined && !track.lastSample)) {
            await store.sort(track.track.id, track.storedGopStart, track.storedGopCount);
        }
        track.startTimestampOffset ??= Math.min(decodeStart ?? await store.sorted(track.track.id, 0), 0);
        for (let at = 0; at < track.storedGopCount; at++) {
            const id = track.storedGopStart + at;
            const row = await store.get(track.track.id, id);
            const sample = sampleFromRecord(row, id);
            if (track.storedGopHasDecodeDurations) {
                // Keep source decode deltas, including the presentation-last sample's
                // duration. Sorted PTS deltas are not decode deltas for VFR B-frames.
                // Pack decode time continuously; composition offsets preserve PTS gaps.
                const units = track.lastSample
                    ? Math.round(track.lastTimescaleUnits!) + track.lastSample.timescaleUnitsToNextSample
                    : intoTimescale(decodeStart ?? await store.sorted(track.track.id, 0), track.timescale);
                sample.decodeTimestamp = units / track.timescale;
                track.lastTimescaleUnits = units;
                await store.set(track.track.id, id, { ...sample });
                track.lastSample = sample;
                continue;
            }
            sample.decodeTimestamp = await store.sorted(track.track.id, at);
            const units = intoTimescale(sample.decodeTimestamp, track.timescale, false);
            if (track.lastTimescaleUnits !== null) {
                assert(track.lastSample);
                const delta = Math.round(units - track.lastTimescaleUnits);
                assert(delta >= 0);
                track.lastTimescaleUnits += delta;
                track.lastSample.timescaleUnitsToNextSample = delta;
                await store.set(track.track.id, track.lastSample.storeId!, {
                    ...track.lastSample, mediaOffset: track.lastSample.mediaOffset!,
                });
            }
            else
                track.lastTimescaleUnits = units;
            await store.set(track.track.id, id, { ...sample });
            track.lastSample = sample;
        }
        track.storedGopCount = 0;
        const lastSample = track.lastSample!;
        if (!track.storedGopHasDecodeDurations && nextSample && lastSample.timescaleUnitsToNextSample === 0) {
            lastSample.timescaleUnitsToNextSample = Math.round(intoTimescale(nextSample.timestamp, track.timescale, false) - track.lastTimescaleUnits!);
            await store.set(track.track.id, lastSample.storeId!, { ...lastSample, mediaOffset: lastSample.mediaOffset! });
        }
    }
    private async writeStoredFragment(tracks: IsobmffTrackData[]) {
        const store = this.formatOptions._fragmentSampleStore!;
        const indexStore = this.formatOptions._fragmentIndexStore!;
        const writer = this.writer!;
        const boxWriter = this.boxWriter!;
        const unsignedComposition = this.formatOptions._fragmentTrackTimings !== undefined;
        const sampleFlags = (sample: Sample) => sample.type === 'key' ? 0x02000000 : 0x01010000;
        const summaries = [];
        for (const track of tracks) {
            const chunk = track.currentChunk!;
            const count = chunk.storedCount!;
            const start = chunk.storedStart!;
            const timestampOffset = track.startTimestampOffset!;
            assert(timestampOffset !== null);
            const sampleAt = async (at: number): Promise<Sample> => {
                const sample = await store.get(track.track.id, start + at);
                return sampleFromRecord(sample, start + at, timestampOffset);
            };
            const first = await sampleAt(0);
            const reference = count > 1 ? await sampleAt(1) : first;
            const firstFlags = sampleFlags(first);
            const referenceFlags = sampleFlags(reference);
            const firstComposition = intoTimescale(first.timestamp - first.decodeTimestamp, track.timescale);
            const firstDecodeTime = intoTimescale(first.decodeTimestamp, track.timescale);
            let decodeTime = firstDecodeTime;
            let latestPresentationTime = -Infinity;
            let latestPresentationEnd = -Infinity;
            let differentDurations = false, differentSizes = false, differentFlags = false;
            let sameFollowingFlags = true, compositionPresent = firstComposition !== 0;
            let syncIndex = -1, syncTimestamp = 0;
            for (let at = 0; at < count; at++) {
                const sample = await sampleAt(at);
                validateMp4SampleDuration(sample.timescaleUnitsToNextSample);
                differentDurations ||= sample.timescaleUnitsToNextSample !== first.timescaleUnitsToNextSample;
                differentSizes ||= sample.size !== first.size;
                const flags = sampleFlags(sample);
                differentFlags ||= flags !== firstFlags;
                if (at > 0)
                    sameFollowingFlags &&= flags === referenceFlags;
                const composition = intoTimescale(sample.timestamp - sample.decodeTimestamp, track.timescale);
                validateMp4CompositionOffset(composition, unsignedComposition);
                compositionPresent ||= composition !== firstComposition;
                const presentationTime = decodeTime + composition;
                decodeTime += sample.timescaleUnitsToNextSample;
                if (presentationTime >= latestPresentationTime) {
                    latestPresentationTime = presentationTime;
                    latestPresentationEnd = presentationTime + sample.timescaleUnitsToNextSample;
                }
                if (syncIndex === -1 && sample.type === 'key') {
                    syncIndex = at;
                    syncTimestamp = presentationTime;
                }
            }
            if (unsignedComposition) {
                // Every other presentation duration ends at another PTS in the
                // same fragment, while the last PTS uses its encoded sample delta.
                track.writtenPresentationEnd = Math.max(track.writtenPresentationEnd ?? 0, latestPresentationEnd);
            }
            const firstFlagsPresent = firstFlags !== referenceFlags && sameFollowingFlags;
            const flagsPresent = differentFlags && !firstFlagsPresent;
            const entrySize = 4 * (+differentDurations + +differentSizes + +flagsPresent + +compositionPresent);
            const trunSize = 20 + (firstFlagsPresent ? 4 : 0) + entrySize * count;
            const rollGroups = track.type === 'audio' && track.track.source._codec === 'aac'
                ? aacFragmentRollGroups(count, start === 0)
                : [];
            const trafSize = 8 + 28 + 20 + trunSize + rollGroups.reduce((size, group) => size + boxWriter.measureBox(group), 0);
            const flags = 1 | (firstFlagsPresent ? 4 : 0) | (differentDurations ? 0x100 : 0)
                | (differentSizes ? 0x200 : 0) | (flagsPresent ? 0x400 : 0) | (compositionPresent ? 0x800 : 0);
            summaries.push({ track, chunk, count, start, sampleAt, first, reference, firstFlags,
                differentDurations, differentSizes, flagsPresent, compositionPresent, firstFlagsPresent,
                entrySize, trunSize, trafSize, rollGroups, flags, syncIndex, syncTimestamp, firstDecodeTime, absolute: false, offset: 0 });
        }
        let moofSize = summaries.reduce((sum, summary) => sum + summary.trafSize, 24);
        let relativeOffset = moofSize + 16 + 8 * summaries.length;
        for (const summary of summaries) {
            summary.absolute = relativeOffset > 2147483647;
            relativeOffset += summary.chunk.storedBytes!;
        }
        moofSize += 8 * summaries.filter(summary => summary.absolute).length;
        if (!Number.isSafeInteger(moofSize) || moofSize > 4294967295)
            throw new RangeError('Fragment moof exceeds 32-bit box size.');
        const payloadBytes = summaries.reduce((sum, summary) => sum + summary.chunk.storedBytes!, 0);
        const largeMdat = payloadBytes + 8 >= 2 ** 32;
        const mdatSize = payloadBytes + (largeMdat ? 16 : 8);
        const moofOffset = writer.getPos();
        let dataOffset = moofOffset + moofSize + (largeMdat ? 16 : 8);
        for (const summary of summaries) {
            summary.offset = dataOffset;
            dataOffset += summary.chunk.storedBytes!;
        }
        const box = (size: number, type: string) => {
            const bytes = new Uint8Array(size);
            const view = new DataView(bytes.buffer);
            view.setUint32(0, size);
            for (let at = 0; at < 4; at++)
                view.setUint8(4 + at, type.charCodeAt(at));
            return { bytes, view };
        };
        const header = box(8, 'moof');
        header.view.setUint32(0, moofSize);
        writer.write(header.bytes);
        const sequence = box(16, 'mfhd');
        sequence.view.setUint32(12, this.nextFragmentNumber++);
        writer.write(sequence.bytes);
        for (const summary of summaries) {
            const { track, chunk } = summary;
            const traf = box(8, 'traf');
            traf.view.setUint32(0, summary.trafSize + (summary.absolute ? 8 : 0));
            writer.write(traf.bytes);
            const tfhd = box(summary.absolute ? 36 : 28, 'tfhd');
            tfhd.view.setUint32(8, 0x38 | (summary.absolute ? 1 : 0x20000));
            tfhd.view.setUint32(12, track.track.id);
            let at = 16;
            if (summary.absolute) {
                tfhd.view.setBigUint64(at, BigInt(summary.offset));
                at += 8;
            }
            tfhd.view.setUint32(at, summary.reference.timescaleUnitsToNextSample);
            tfhd.view.setUint32(at + 4, summary.reference.size);
            tfhd.view.setUint32(at + 8, sampleFlags(summary.reference));
            writer.write(tfhd.bytes);
            const tfdt = box(20, 'tfdt');
            tfdt.view.setUint32(8, 0x01000000);
            tfdt.view.setBigUint64(12, BigInt(summary.firstDecodeTime));
            writer.write(tfdt.bytes);
            const trun = box(summary.firstFlagsPresent ? 24 : 20, 'trun');
            trun.view.setUint32(0, summary.trunSize);
            // Decode origins were planned before moov: use unsigned, nonnegative
            // composition offsets so readers do not introduce a per-track DTS shift.
            trun.view.setUint32(8, (unsignedComposition ? 0 : 0x01000000) | summary.flags);
            trun.view.setUint32(12, summary.count);
            trun.view.setInt32(16, summary.absolute ? 0 : summary.offset - moofOffset);
            if (summary.firstFlagsPresent)
                trun.view.setUint32(20, summary.firstFlags);
            writer.write(trun.bytes);
            const page = new Uint8Array(64 * 1024);
            const view = new DataView(page.buffer);
            let used = 0;
            if (summary.entrySize)
                for (let index = 0; index < summary.count; index++) {
                    if (used + summary.entrySize > page.length) {
                        writer.write(page.subarray(0, used));
                        await writer.flush();
                        used = 0;
                    }
                    const sample = await summary.sampleAt(index);
                    if (summary.differentDurations) {
                        view.setUint32(used, sample.timescaleUnitsToNextSample);
                        used += 4;
                    }
                    if (summary.differentSizes) {
                        view.setUint32(used, sample.size);
                        used += 4;
                    }
                    if (summary.flagsPresent) {
                        view.setUint32(used, sampleFlags(sample));
                        used += 4;
                    }
                    if (summary.compositionPresent) {
                        view.setUint32(used, intoTimescale(sample.timestamp - sample.decodeTimestamp, track.timescale));
                        used += 4;
                    }
                }
            if (used)
                writer.write(page.subarray(0, used));
            for (const group of summary.rollGroups)
                boxWriter.writeBox(group);
            await writer.flush();
        }
        assert(writer.getPos() === moofOffset + moofSize);
        const mdatHeader = box(largeMdat ? 16 : 8, 'mdat');
        mdatHeader.view.setUint32(0, largeMdat ? 1 : mdatSize);
        if (largeMdat)
            mdatHeader.view.setBigUint64(8, BigInt(mdatSize));
        writer.write(mdatHeader.bytes);
        for (const [trafIndex, summary] of summaries.entries()) {
            for (let offset = 0; offset < summary.chunk.storedBytes!;) {
                const length = Math.min(64 * 1024, summary.chunk.storedBytes! - offset);
                const bytes = await store.readMedia(summary.track.track.id, summary.first.mediaOffset! + offset, length);
                if (!(bytes instanceof Uint8Array) || bytes.length !== length)
                    throw new RangeError('Truncated stored sample media.');
                writer.write(bytes);
                await writer.flush();
                offset += length;
            }
            if (summary.syncIndex !== -1) {
                const timestamp = summary.syncTimestamp;
                if (!Number.isSafeInteger(timestamp) || timestamp < 0 || !Number.isSafeInteger(moofOffset) || moofOffset < 0)
                    throw new RangeError('Unsafe fragment index timestamp or offset.');
                const entry = new Uint8Array(28), view = new DataView(entry.buffer);
                view.setBigUint64(0, BigInt(timestamp));
                view.setBigUint64(8, BigInt(moofOffset));
                view.setUint32(16, trafIndex + 1);
                view.setUint32(20, 1);
                view.setUint32(24, summary.syncIndex + 1);
                await indexStore.append(summary.track.track.id, entry);
                summary.track.fragmentIndexCount++;
            }
            await store.release(summary.track.track.id, summary.start + summary.count);
            summary.track.currentChunk = null;
        }
    }
    private async processTimestamps(trackData: IsobmffTrackData, nextSample?: Sample) {
        if (this.formatOptions._fragmentSampleStore) {
            await this.processStoredTimestamps(trackData, nextSample);
            return;
        }
        if (trackData.timestampProcessingQueue.length === 0) {
            return;
        }
        if (trackData.type === 'audio' && trackData.info.requiresPcmTransformation) {
            assert(!this.isFragmented);
            // The first timestamp is the lowest
            trackData.startTimestampOffset ??= trackData.timestampProcessingQueue[0]!.timestamp;
            let totalDuration = 0;
            // Compute the total duration in the track timescale (which is equal to the amount of PCM audio samples)
            // and simply say that's how many new samples there are.
            for (let i = 0; i < trackData.timestampProcessingQueue.length; i++) {
                const sample = trackData.timestampProcessingQueue[i]!;
                const duration = intoTimescale(sample.duration, trackData.timescale);
                totalDuration += duration;
            }
            if (trackData.timeToSampleTable.length === 0) {
                trackData.timeToSampleTable.push({
                    sampleCount: totalDuration,
                    sampleDelta: 1,
                });
            }
            else {
                const lastEntry = last(trackData.timeToSampleTable)!;
                lastEntry.sampleCount += totalDuration;
            }
            trackData.timestampProcessingQueue.length = 0;
            return;
        }
        const sortedTimestamps = trackData.timestampProcessingQueue.map(x => x.timestamp).sort((a, b) => a - b);
        if (this.isFragmented) {
            trackData.startTimestampOffset ??= Math.min(sortedTimestamps[0]!, 0);
        }
        else {
            trackData.startTimestampOffset ??= sortedTimestamps[0]!;
        }
        for (let i = 0; i < trackData.timestampProcessingQueue.length; i++) {
            const sample = trackData.timestampProcessingQueue[i]!;
            // Since the user only supplies presentation time, but these may be out of order, we reverse-engineer from
            // that a sensible decode timestamp. The notion of a decode timestamp doesn't really make sense
            // (presentation timestamp & decode order are all you need), but it is a concept in ISOBMFF so we need to
            // model it.
            sample.decodeTimestamp = sortedTimestamps[i]!;
            const sampleCompositionTimeOffset = intoTimescale(sample.timestamp - sample.decodeTimestamp, trackData.timescale);
            const durationInTimescale = intoTimescale(sample.duration, trackData.timescale);
            if (trackData.lastTimescaleUnits !== null) {
                assert(trackData.lastSample);
                const timescaleUnits = intoTimescale(sample.decodeTimestamp, trackData.timescale, false);
                const delta = Math.round(timescaleUnits - trackData.lastTimescaleUnits);
                assert(delta >= 0);
                trackData.lastTimescaleUnits += delta;
                trackData.lastSample.timescaleUnitsToNextSample = delta;
                if (!this.isFragmented) {
                    let lastTableEntry = last(trackData.timeToSampleTable);
                    assert(lastTableEntry);
                    if (lastTableEntry.sampleCount === 1) {
                        lastTableEntry.sampleDelta = delta;
                        const entryBefore = trackData.timeToSampleTable[trackData.timeToSampleTable.length - 2];
                        if (entryBefore && entryBefore.sampleDelta === delta) {
                            // If the delta is the same as the previous one, merge the two entries
                            entryBefore.sampleCount++;
                            trackData.timeToSampleTable.pop();
                            lastTableEntry = entryBefore;
                        }
                    }
                    else if (lastTableEntry.sampleDelta !== delta) {
                        // The delta has changed, so we need a new entry to reach the current sample
                        lastTableEntry.sampleCount--;
                        trackData.timeToSampleTable.push(lastTableEntry = {
                            sampleCount: 1,
                            sampleDelta: delta,
                        });
                    }
                    if (lastTableEntry.sampleDelta === durationInTimescale) {
                        // The sample's duration matches the delta, so we can increment the count
                        lastTableEntry.sampleCount++;
                    }
                    else {
                        // Add a new entry in order to maintain the last sample's true duration
                        trackData.timeToSampleTable.push({
                            sampleCount: 1,
                            sampleDelta: durationInTimescale,
                        });
                    }
                    const lastCompositionTimeOffsetTableEntry = last(trackData.compositionTimeOffsetTable);
                    assert(lastCompositionTimeOffsetTableEntry);
                    if (lastCompositionTimeOffsetTableEntry.sampleCompositionTimeOffset === sampleCompositionTimeOffset) {
                        // Simply increment the count
                        lastCompositionTimeOffsetTableEntry.sampleCount++;
                    }
                    else {
                        // The composition time offset has changed, so create a new entry with the new composition time
                        // offset
                        trackData.compositionTimeOffsetTable.push({
                            sampleCount: 1,
                            sampleCompositionTimeOffset: sampleCompositionTimeOffset,
                        });
                    }
                }
            }
            else {
                // Decode timestamp of the first sample
                trackData.lastTimescaleUnits = intoTimescale(sample.decodeTimestamp, trackData.timescale, false);
                if (!this.isFragmented) {
                    trackData.timeToSampleTable.push({
                        sampleCount: 1,
                        sampleDelta: durationInTimescale,
                    });
                    trackData.compositionTimeOffsetTable.push({
                        sampleCount: 1,
                        sampleCompositionTimeOffset: sampleCompositionTimeOffset,
                    });
                }
            }
            trackData.lastSample = sample;
        }
        trackData.timestampProcessingQueue.length = 0;
        assert(trackData.lastSample);
        assert(trackData.lastTimescaleUnits !== null);
        if (nextSample !== undefined && trackData.lastSample.timescaleUnitsToNextSample === 0) {
            assert(nextSample.type === 'key');
            // Given the next sample, we can make a guess about the duration of the last sample. This avoids having
            // the last sample's duration in each fragment be "0" for fragmented files. The guess we make here is
            // actually correct most of the time, since typically, no delta frame with a lower timestamp follows the key
            // frame (although it can happen).
            const timescaleUnits = intoTimescale(nextSample.timestamp, trackData.timescale, false);
            const delta = Math.round(timescaleUnits - trackData.lastTimescaleUnits);
            trackData.lastSample.timescaleUnitsToNextSample = delta;
        }
    }
    private async registerSample(trackData: IsobmffTrackData, sample: Sample) {
        const store = this.formatOptions._fragmentSampleStore;
        const plannedAv1 = this.usesPlannedAv1Clock(trackData);
        if (store && plannedAv1) {
            const previous = trackData.lastSample;
            if (previous) {
                const delta = intoTimescale(sample.timestamp - previous.timestamp, trackData.timescale);
                const gap = delta - previous.timescaleUnitsToNextSample;
                if (delta < 0 || gap < -1 || (gap > 1 && sample.type !== 'key')) {
                    throw new Error('AV1 decode time must match presentation time with gaps only at keyframes.');
                }
                // Resolve single-tick quantization at adjacent samples. A
                // larger forward gap is represented by the next fragment.
                if (gap !== 0 && Math.abs(gap) <= 1) {
                    assert(previous.storeId !== undefined);
                    const row = await store.get(trackData.track.id, previous.storeId);
                    const updated = sampleFromRecord(row, previous.storeId);
                    updated.timescaleUnitsToNextSample = delta;
                    await store.set(trackData.track.id, previous.storeId, updated);
                }
            }
        }
        else if (sample.type === 'key') {
            await this.processTimestamps(trackData, sample);
        }
        if (store) {
            assert(sample.data);
            sample.storeId = await store.append(trackData.track.id, sample, sample.data);
            sample.data = null;
            trackData.storedQueueEnd = sample.storeId + 1;
            if (plannedAv1) {
                trackData.lastSample = sample;
            }
            else if (trackData.storedGopCount++ === 0) {
                trackData.storedGopStart = sample.storeId;
                trackData.storedGopHasDecodeDurations = sample.hasDecodeDuration === true;
            }
            else if (trackData.storedGopHasDecodeDurations !== (sample.hasDecodeDuration === true)) {
                throw new Error('Decode duration metadata must be consistent within a GOP.');
            }
            await this.interleaveSamples();
            return;
        }
        trackData.timestampProcessingQueue.push(sample);
        trackData.sampleQueue.push(sample);
        await this.interleaveSamples();
    }
    private async startsAv1Gap(trackData: IsobmffTrackData, sample: Sample) {
        // This is only called when the preceding sample is in the active
        // chunk. Its finalized duration is still available in the store.
        assert(sample.storeId !== undefined);
        const previous = await this.formatOptions._fragmentSampleStore!.get(trackData.track.id, sample.storeId - 1);
        const delta = intoTimescale(sample.decodeTimestamp - previous.decodeTimestamp, trackData.timescale);
        return delta > previous.timescaleUnitsToNextSample;
    }
    private async addSampleToTrack(trackData: IsobmffTrackData, sample: Sample) {
        if (!this.isFragmented) {
            trackData.samples.push(sample);
            if (this.fastStart === 'reserve') {
                const maximumPacketCount = trackData.track.metadata.maximumPacketCount;
                assert(maximumPacketCount !== undefined);
                if (trackData.samples.length > maximumPacketCount) {
                    throw new Error(`Track #${trackData.track.id} has already reached the maximum packet count`
                        + ` (${maximumPacketCount}). Either add less packets or increase the maximum packet count.`);
                }
            }
        }
        let beginNewChunk = false;
        if (!trackData.currentChunk) {
            beginNewChunk = true;
        }
        else {
            // Timestamp don't need to be monotonic (think B-frames), so we may need to update the start timestamp of
            // the chunk
            trackData.currentChunk.startTimestamp = Math.min(trackData.currentChunk.startTimestamp, sample.timestamp);
            const currentChunkDuration = sample.timestamp - trackData.currentChunk.startTimestamp;
            if (this.isFragmented) {
                // We can only finalize this fragment (and begin a new one) if we know that each track will be able to
                // start the new one with a key frame.
                let keyFrameQueuedEverywhere = true;
                for (const otherTrackData of this.trackDatas) {
                    const firstQueuedSample = trackData === otherTrackData ? sample : await this.peekQueuedSample(otherTrackData);
                    if (firstQueuedSample ? firstQueuedSample.type !== 'key' : !otherTrackData.closed) {
                        keyFrameQueuedEverywhere = false;
                        break;
                    }
                }
                const av1Gap = sample.type === 'key' && this.usesPlannedAv1Clock(trackData)
                    && await this.startsAv1Gap(trackData, sample);
                if (av1Gap || (currentChunkDuration >= this.minimumFragmentDuration
                    && keyFrameQueuedEverywhere && sample.timestamp > this.maxWrittenTimestamp)) {
                    beginNewChunk = true;
                    await this.finalizeFragment();
                }
            }
            else {
                beginNewChunk = currentChunkDuration >= 0.5; // Chunk is long enough, we need a new one
            }
        }
        if (beginNewChunk) {
            if (trackData.currentChunk) {
                await this.finalizeCurrentChunk(trackData);
            }
            trackData.currentChunk = {
                startTimestamp: sample.timestamp,
                samples: [],
                offset: null,
                moofOffset: null,
                trafIndex: null,
            };
        }
        assert(trackData.currentChunk);
        const mediaStore = this.formatOptions._fragmentMediaStore;
        if (this.isFragmented && mediaStore && !this.formatOptions._fragmentSampleStore) {
            assert(sample.data);
            // Persistence is awaited before metadata queues release the payload.
            await mediaStore.append(trackData.track.id, sample.data);
            sample.data = null;
        }
        if (this.formatOptions._fragmentSampleStore) {
            const chunk = trackData.currentChunk;
            chunk.storedStart ??= sample.storeId!;
            chunk.storedCount = (chunk.storedCount ?? 0) + 1;
            chunk.storedBytes = (chunk.storedBytes ?? 0) + sample.size;
            if (chunk.storedCount > 4294967295)
                throw new RangeError('Too many samples in one fragment.');
        }
        else {
            trackData.currentChunk.samples.push(sample);
        }
        if (this.isFragmented) {
            this.maxWrittenTimestamp = Math.max(this.maxWrittenTimestamp, sample.timestamp);
            this.maxWrittenEndTimestamp = Math.max(this.maxWrittenEndTimestamp, sample.timestamp + sample.duration);
            this.minWrittenTimestamp = Math.min(this.minWrittenTimestamp, sample.timestamp);
        }
    }
    private async finalizeCurrentChunk(trackData: IsobmffTrackData) {
        assert(!this.isFragmented);
        assert(this.writer);
        const chunk = trackData.currentChunk;
        assert(chunk);
        trackData.currentChunk = null;
        trackData.finalizedChunks.push(chunk);
        let sampleCount = chunk.samples.length;
        if (trackData.type === 'audio' && trackData.info.requiresPcmTransformation) {
            sampleCount = chunk.samples
                .reduce((acc, sample) => acc + intoTimescale(sample.duration, trackData.timescale), 0);
        }
        if (trackData.compactlyCodedChunkTable.length === 0
            || last(trackData.compactlyCodedChunkTable)!.samplesPerChunk !== sampleCount) {
            trackData.compactlyCodedChunkTable.push({
                firstChunk: trackData.finalizedChunks.length, // 1-indexed
                samplesPerChunk: sampleCount,
            });
        }
        if (this.fastStart === 'in-memory') {
            chunk.offset = 0; // We'll compute the proper offset when finalizing
            this.finalizedChunks.push(chunk);
            return;
        }
        // Write out the data
        chunk.offset = this.writer.getPos();
        for (const sample of chunk.samples) {
            assert(sample.data);
            this.writer.write(sample.data);
            sample.data = null; // Can be GC'd
        }
        chunk.samples.length = 0; // Only the chunk's offset is needed from now on
        await this.writer.flush();
    }
    private async peekQueuedSample(track: IsobmffTrackData): Promise<Sample | undefined> {
        const store = this.formatOptions._fragmentSampleStore;
        if (!store)
            return track.sampleQueue[0];
        if (track.storedQueueStart === track.storedQueueEnd)
            return;
        const sample = await store.get(track.track.id, track.storedQueueStart);
        return sampleFromRecord(sample, track.storedQueueStart);
    }
    private async interleaveSamples(isFinalCall = false) {
        assert(this.isFragmented);
        if (!isFinalCall && !this.allTracksAreKnown())
            return;
        while (true) {
            let selected: IsobmffTrackData | undefined;
            let next: Sample | undefined;
            for (const track of this.trackDatas) {
                const head = await this.peekQueuedSample(track);
                if (!isFinalCall && !head && !track.closed)
                    return;
                if (head && (!next || head.timestamp < next.timestamp)) {
                    selected = track;
                    next = head;
                }
            }
            if (!selected || !next)
                return;
            if (this.formatOptions._fragmentSampleStore)
                selected.storedQueueStart++;
            else
                selected.sampleQueue.shift();
            await this.addSampleToTrack(selected, next);
        }
    }
    private async finalizeFragment(flushWriter = !this.isCmaf) {
        assert(this.isFragmented);
        if (!this.wroteFragmentedHeader) {
            this.wroteFragmentedHeader = true;
            const boxWriter = this.initBoxWriter ?? this.boxWriter;
            assert(boxWriter);
            if (this.formatOptions.onMoov) {
                boxWriter.writer.startTrackingWrites();
            }
            this.ensureOneEnabledTrack();
            // Write the moov box now that we have all decoder configs
            const movieBox = moov(this);
            if (this.formatOptions._fragmentTrackTimings) {
                this.fragmentMovieHeader = {
                    offset: boxWriter.writer.getPos(),
                    size: boxWriter.measureBox(movieBox),
                };
            }
            boxWriter.writeBox(movieBox);
            if (this.formatOptions.onMoov) {
                const { data, start } = boxWriter.writer.stopTrackingWrites();
                this.formatOptions.onMoov(data, start);
            }
            if (this.isCmaf) {
                assert(this.initWriter);
                await this.initWriter.flush();
                await this.initWriter.finalize(); // Init segment is done
                // Only now, init the main writer; this way the init writer is fully done before the main writer is
                // even acquired
                this.writer = await this.output._getRootWriter(true);
                this.boxWriter = new IsobmffBoxWriter(this.writer);
                const stypSize = this.boxWriter.measureBox(styp());
                const sidxSize = this.boxWriter.measureBox(sidx(this, 0));
                this.segmentHeaderSize = stypSize + sidxSize;
                this.writer.seek(this.segmentHeaderSize); // Make room for the header to be written later
            }
        }
        assert(this.writer);
        assert(this.boxWriter);
        // Not all tracks need to be present in every fragment
        const tracksInFragment = this.trackDatas.filter(x => x.currentChunk);
        if (tracksInFragment.length === 0) {
            // Zero tracks in this fragment and thus no fragment data
            if (flushWriter) {
                await this.writer.flush();
            }
            return;
        }
        if (this.formatOptions._fragmentSampleStore) {
            await this.writeStoredFragment(tracksInFragment);
            if (flushWriter)
                await this.writer.flush();
            return;
        }
        const fragmentNumber = this.nextFragmentNumber++;
        // Create an initial moof box and measure it; we need this to know where the following mdat box will begin
        const moofBox = moof(fragmentNumber, tracksInFragment);
        const moofOffset = this.writer.getPos();
        let moofSize = this.boxWriter.measureBox(moofBox);
        if (this.formatOptions._fragmentMediaStore) {
            // A later track can begin beyond signed trun.data_offset range in a
            // very large GOP. Reserve absolute TFHD bases before measuring again.
            let dataOffset = moofSize + MAX_BOX_HEADER_SIZE + 8 * tracksInFragment.length;
            let hasAbsoluteBase = false;
            for (const trackData of tracksInFragment) {
                const chunk = trackData.currentChunk!;
                chunk.useBaseDataOffset = dataOffset > 2147483647;
                hasAbsoluteBase ||= chunk.useBaseDataOffset;
                dataOffset += chunk.samples.reduce((sum, sample) => sum + sample.size, 0);
            }
            if (hasAbsoluteBase)
                moofSize = this.boxWriter.measureBox(moof(fragmentNumber, tracksInFragment));
        }
        const mdatStartPos = moofOffset + moofSize;
        let currentPos = mdatStartPos + MIN_BOX_HEADER_SIZE;
        let fragmentStartTimestamp = Infinity;
        for (let i = 0; i < tracksInFragment.length; i++) {
            const trackData = tracksInFragment[i]!;
            assert(trackData.currentChunk);
            assert(trackData.startTimestampOffset !== null);
            trackData.currentChunk.offset = currentPos;
            trackData.currentChunk.moofOffset = moofOffset;
            trackData.currentChunk.trafIndex = i;
            trackData.currentChunk.startTimestamp -= trackData.startTimestampOffset;
            for (const sample of trackData.currentChunk.samples) {
                currentPos += sample.size;
                sample.timestamp -= trackData.startTimestampOffset;
                sample.decodeTimestamp -= trackData.startTimestampOffset;
            }
            fragmentStartTimestamp = Math.min(fragmentStartTimestamp, trackData.currentChunk.startTimestamp);
        }
        let mdatSize = currentPos - mdatStartPos;
        const needsLargeMdatSize = mdatSize >= 2 ** 32;
        if (needsLargeMdatSize) {
            // The extended size includes its own additional eight header bytes.
            mdatSize += MAX_BOX_HEADER_SIZE - MIN_BOX_HEADER_SIZE;
            // Shift all offsets by 8. Previously, all chunks were shifted assuming the large box size, but due to what
            // I suspect is a bug in WebKit, it failed in Safari (when livestreaming with MSE, not for static playback).
            for (const trackData of tracksInFragment) {
                trackData.currentChunk!.offset! += MAX_BOX_HEADER_SIZE - MIN_BOX_HEADER_SIZE;
            }
        }
        if (this.formatOptions.onMoof) {
            this.writer.startTrackingWrites();
        }
        const newMoofBox = moof(fragmentNumber, tracksInFragment);
        this.boxWriter.writeBox(newMoofBox);
        if (this.formatOptions.onMoof) {
            const { data, start } = this.writer.stopTrackingWrites();
            this.formatOptions.onMoof(data, start, fragmentStartTimestamp);
        }
        assert(this.writer.getPos() === mdatStartPos);
        if (this.formatOptions.onMdat) {
            this.writer.startTrackingWrites();
        }
        const mdatBox = mdat(needsLargeMdatSize);
        mdatBox.size = mdatSize;
        this.boxWriter.writeBox(mdatBox);
        this.writer.seek(mdatStartPos + (needsLargeMdatSize ? MAX_BOX_HEADER_SIZE : MIN_BOX_HEADER_SIZE));
        // Write one bounded page at a time instead of rematerializing the GOP.
        const mediaStore = this.formatOptions._fragmentMediaStore;
        for (const trackData of tracksInFragment) {
            if (mediaStore) {
                const byteLength = trackData.currentChunk!.samples.reduce((sum, sample) => sum + sample.size, 0);
                for (let offset = 0; offset < byteLength;) {
                    const length = Math.min(64 * 1024, byteLength - offset);
                    const data = await mediaStore.read(trackData.track.id, offset, length);
                    if (!(data instanceof Uint8Array) || data.byteLength !== length) {
                        throw new RangeError('Truncated fragment media page.');
                    }
                    this.writer.write(data);
                    await this.writer.flush();
                    offset += length;
                }
                await mediaStore.reset(trackData.track.id);
            }
            else {
                for (const sample of trackData.currentChunk!.samples) {
                    this.writer.write(sample.data!);
                    sample.data = null;
                }
            }
        }
        if (this.formatOptions.onMdat) {
            const { data, start } = this.writer.stopTrackingWrites();
            this.formatOptions.onMdat(data, start);
        }
        for (const trackData of tracksInFragment) {
            const chunk = trackData.currentChunk!;
            const syncSampleIndex = chunk.samples.findIndex(sample => sample.type === 'key');
            const store = this.formatOptions._fragmentIndexStore;
            if (store) {
                if (syncSampleIndex !== -1) {
                    const timestamp = intoTimescale(chunk.samples[syncSampleIndex]!.timestamp, trackData.timescale);
                    if (!Number.isSafeInteger(timestamp) || timestamp < 0
                        || !Number.isSafeInteger(chunk.moofOffset) || chunk.moofOffset! < 0) {
                        throw new RangeError('Unsafe fragment index timestamp or offset.');
                    }
                    const entry = new Uint8Array(28);
                    const view = new DataView(entry.buffer);
                    view.setBigUint64(0, BigInt(timestamp));
                    view.setBigUint64(8, BigInt(chunk.moofOffset!));
                    view.setUint32(16, chunk.trafIndex! + 1);
                    view.setUint32(20, 1);
                    view.setUint32(24, syncSampleIndex + 1);
                    // Await persistence/backpressure before retaining the next fragment.
                    await store.append(trackData.track.id, entry);
                    trackData.fragmentIndexCount++;
                }
            }
            else if (!this.isCmaf && syncSampleIndex !== -1) {
                trackData.tfraEntries.push({
                    timestamp: chunk.samples[syncSampleIndex]!.timestamp,
                    moofOffset: chunk.moofOffset!,
                    trafIndex: chunk.trafIndex!,
                    sampleIndex: syncSampleIndex,
                });
            }
            trackData.currentChunk = null;
        }
        if (flushWriter) {
            await this.writer.flush();
        }
    }
    private async writeStoredFragmentIndex() {
        assert(this.writer);
        const store = this.formatOptions._fragmentIndexStore!;
        const size = this.trackDatas.reduce((sum, track) => sum + 24 + 28 * track.fragmentIndexCount, 24);
        if (!Number.isSafeInteger(size) || size > 4294967295) {
            throw new RangeError('Fragment index exceeds the 32-bit mfra/mfro size.');
        }
        const header = new Uint8Array(8);
        const headerView = new DataView(header.buffer);
        headerView.setUint32(0, size);
        headerView.setUint32(4, 0x6d667261); // mfra
        this.writer.write(header);
        for (const track of this.trackDatas) {
            const byteLength = 28 * track.fragmentIndexCount;
            const tfraHeader = new Uint8Array(24);
            const view = new DataView(tfraHeader.buffer);
            view.setUint32(0, 24 + byteLength);
            view.setUint32(4, 0x74667261); // tfra
            view.setUint32(8, 0x01000000); // Version 1, flags 0
            view.setUint32(12, track.track.id);
            view.setUint32(16, 0b111111); // 32-bit traf/trun/sample fields
            view.setUint32(20, track.fragmentIndexCount);
            this.writer.write(tfraHeader);
            for (let offset = 0; offset < byteLength;) {
                const length = Math.min(64 * 1024, byteLength - offset);
                const data = await store.read(track.track.id, offset, length);
                if (!(data instanceof Uint8Array) || data.byteLength !== length) {
                    throw new RangeError('Truncated fragment index page.');
                }
                this.writer.write(data);
                await this.writer.flush(); // Bound target-side buffering during finalization.
                offset += length;
            }
        }
        const footer = new Uint8Array(16);
        const view = new DataView(footer.buffer);
        view.setUint32(0, 16);
        view.setUint32(4, 0x6d66726f); // mfro
        view.setUint32(12, size);
        this.writer.write(footer);
    }
    private async registerSampleFastStartReserve(trackData: IsobmffTrackData, sample: Sample) {
        if (this.allTracksAreKnown()) {
            if (!this.mdat) {
                await this.createFastStartReserveMdat();
            }
            await this.addSampleToTrack(trackData, sample);
        }
        else {
            // Queue it for when we know all tracks
            trackData.sampleQueue.push(sample);
        }
    }
    private async createFastStartReserveMdat() {
        assert(this.writer);
        assert(this.boxWriter);
        this.ensureOneEnabledTrack();
        // We finally know all tracks, let's reserve space for the moov box
        const moovBox = moov(this);
        const moovSize = this.boxWriter.measureBox(moovBox);
        const reservedSize = moovSize
            + this.computeSampleTableSizeUpperBound()
            + 4096; // Just a little extra headroom
        assert(this.ftypSize !== null);
        this.writer.seek(this.ftypSize + reservedSize);
        if (this.formatOptions.onMdat) {
            this.writer.startTrackingWrites();
        }
        this.mdat = mdat(true);
        this.boxWriter.writeBox(this.mdat);
    }
    private computeSampleTableSizeUpperBound() {
        assert(this.fastStart === 'reserve');
        let upperBound = 0;
        for (const trackData of this.trackDatas) {
            const n = trackData.track.metadata.maximumPacketCount;
            assert(n !== undefined); // We validated this earlier
            // Given the max allowed packet count, compute the space they'll take up in the Sample Table Box, assuming
            // the worst case for each individual box:
            // stts box - since it is compactly coded, the maximum length of this table will be 2/3n
            upperBound += (4 + 4) * Math.ceil(2 / 3 * n);
            // stss box - 1 entry per sample
            upperBound += 4 * n;
            // ctts box - since it is compactly coded, the maximum length of this table will be 2/3n
            upperBound += (4 + 4) * Math.ceil(2 / 3 * n);
            // stsc box - since it is compactly coded, the maximum length of this table will be 2/3n
            upperBound += (4 + 4 + 4) * Math.ceil(2 / 3 * n);
            // stsz box - 1 entry per sample
            upperBound += 4 * n;
            // co64 box - we assume 1 sample per chunk and 64-bit chunk offsets (co64 instead of stco)
            upperBound += 8 * n;
        }
        return upperBound;
    }
    override async onTrackClose(track: OutputTrack) {
        const release = await this.mutex.acquire();
        try {
            const trackData = this.trackDatas.find(x => x.track === track);
            if (trackData) {
                trackData.closed = true;
                if (trackData.type === 'subtitle' && track.source._codec === 'webvtt') {
                    await this.processWebVTTCues(trackData, Infinity);
                }
                await this.processTimestamps(trackData);
            }
            if (this.allTracksAreKnown()) {
                this.allTracksKnown.resolve();
            }
            if (this.isFragmented) {
                // Since a track is now closed, we may be able to write out chunks that were previously waiting
                await this.interleaveSamples();
            }
        }
        finally {
            release();
        }
    }
    ensureOneEnabledTrack() {
        // If no track of a given type is enabled, force the first one to be enabled. Otherwise the video won't play in
        // players like QuickTime.
        // https://github.com/Vanilagy/mediabunny/pull/391
        for (const type of ['video', 'audio', 'subtitle'] as TrackType[]) {
            const tracks = this.trackDatas.filter(t => t.type === type);
            if (tracks.length === 0) {
                continue;
            }
            const hasEnabled = tracks.some(t => t.track.metadata.disposition?.default !== false);
            if (!hasEnabled) {
                const firstTrack = tracks[0]!;
                firstTrack.track.metadata.disposition = {
                    ...firstTrack.track.metadata.disposition,
                    default: true,
                };
            }
        }
    }
    /** Internal function for external callers who want to full control fragment boundaries. */
    async forceFragmentFinalization() {
        assert(this.isFragmented);
        const release = await this.mutex.acquire();
        try {
            for (const trackData of this.trackDatas) {
                if (trackData.type === 'subtitle' && trackData.track.source._codec === 'webvtt') {
                    await this.processWebVTTCues(trackData, Infinity);
                }
                await this.processTimestamps(trackData);
            }
            await this.interleaveSamples(true);
            await this.finalizeFragment();
        }
        finally {
            release();
        }
    }
    /** Finalizes the file, making it ready for use. Must be called after all video and audio chunks have been added. */
    async finalize() {
        const release = await this.mutex.acquire();
        try {
            this.allTracksKnown.resolve();
            this.ensureOneEnabledTrack();
            if (!this.mdat && this.fastStart === 'reserve') {
                await this.createFastStartReserveMdat();
            }
            for (const trackData of this.trackDatas) {
                trackData.closed = true;
                if (trackData.type === 'subtitle' && trackData.track.source._codec === 'webvtt') {
                    await this.processWebVTTCues(trackData, Infinity);
                }
                await this.processTimestamps(trackData);
            }
            if (this.isFragmented) {
                await this.interleaveSamples(true);
                await this.finalizeFragment(false); // Don't flush the last fragment as we will flush it with the mfra box
            }
            else {
                for (const trackData of this.trackDatas) {
                    await this.finalizeCurrentChunk(trackData);
                    // Now that we have all samples, we can replace the nominal bitrates with measured ones
                    const span = presentationSpan(trackData);
                    if (span > 0) {
                        let totalBytes = 0;
                        for (const sample of trackData.samples) {
                            totalBytes += sample.size;
                        }
                        trackData.avgBitrate = Math.round(8 * totalBytes / span);
                    }
                    else {
                        trackData.avgBitrate = 0;
                    }
                    // Sliding one-second window over the samples in decode order
                    let windowStart = 0;
                    let windowBytes = 0;
                    let maxWindowBytes = 0;
                    for (let i = 0; i < trackData.samples.length; i++) {
                        const sample = trackData.samples[i]!;
                        windowBytes += sample.size;
                        while (sample.decodeTimestamp - trackData.samples[windowStart]!.decodeTimestamp >= 1) {
                            windowBytes -= trackData.samples[windowStart]!.size;
                            windowStart++;
                        }
                        maxWindowBytes = Math.max(maxWindowBytes, windowBytes);
                    }
                    trackData.maxBitrate = 8 * maxWindowBytes;
                    if (trackData.startTimestampOffset !== null) {
                        // Shift all of the samples by the start offset. We'll then write out an edit list that will shift
                        // them back to their proper spot in the composition.
                        for (let i = 0; i < trackData.samples.length; i++) {
                            const sample = trackData.samples[i]!;
                            sample.timestamp -= trackData.startTimestampOffset;
                            sample.decodeTimestamp -= trackData.startTimestampOffset;
                        }
                    }
                }
            }
            assert(this.writer);
            assert(this.boxWriter);
            if (this.fastStart === 'in-memory') {
                this.mdat = mdat(false);
                let mdatSize: number;
                // We know how many chunks there are, but computing the chunk positions requires an iterative approach:
                // In order to know where the first chunk should go, we first need to know the size of the moov box. But we
                // cannot write a proper moov box without first knowing all chunk positions. So, we generate a tentative
                // moov box with placeholder values (0) for the chunk offsets to be able to compute its size. If it then
                // turns out that appending all chunks exceeds 4 GiB, we need to repeat this process, now with the co64 box
                // being used in the moov box instead, which will make it larger. After that, we definitely know the final
                // size of the moov box and can compute the proper chunk positions.
                for (let i = 0; i < 2; i++) {
                    const movieBox = moov(this);
                    const movieBoxSize = this.boxWriter.measureBox(movieBox);
                    mdatSize = this.boxWriter.measureBox(this.mdat);
                    let currentChunkPos = this.writer.getPos() + movieBoxSize + mdatSize;
                    for (const chunk of this.finalizedChunks) {
                        chunk.offset = currentChunkPos;
                        for (const { data } of chunk.samples) {
                            assert(data);
                            currentChunkPos += data.byteLength;
                            mdatSize += data.byteLength;
                        }
                    }
                    if (currentChunkPos < 2 ** 32)
                        break;
                    if (mdatSize >= 2 ** 32)
                        this.mdat.largeSize = true;
                }
                if (this.formatOptions.onMoov) {
                    this.writer.startTrackingWrites();
                }
                const movieBox = moov(this);
                this.boxWriter.writeBox(movieBox);
                if (this.formatOptions.onMoov) {
                    const { data, start } = this.writer.stopTrackingWrites();
                    this.formatOptions.onMoov(data, start);
                }
                if (this.formatOptions.onMdat) {
                    this.writer.startTrackingWrites();
                }
                this.mdat.size = mdatSize!;
                this.boxWriter.writeBox(this.mdat);
                for (const chunk of this.finalizedChunks) {
                    for (const sample of chunk.samples) {
                        assert(sample.data);
                        this.writer.write(sample.data);
                        sample.data = null;
                    }
                }
                if (this.formatOptions.onMdat) {
                    const { data, start } = this.writer.stopTrackingWrites();
                    this.formatOptions.onMdat(data, start);
                }
            }
            else if (this.isFragmented) {
                if (this.isCmaf) {
                    const contentSize = this.segmentHeaderSize !== null
                        ? this.writer.getPos() - this.segmentHeaderSize
                        : 0;
                    this.writer.seek(0);
                    // Write styp and sidx to the start; we recently made space for these
                    this.boxWriter.writeBox(styp());
                    this.boxWriter.writeBox(sidx(this, contentSize));
                }
                else if (this.formatOptions._fragmentIndexStore) {
                    await this.writeStoredFragmentIndex();
                    if (this.fragmentMovieHeader) {
                        // The first moov used inspected durations; the emitted integer
                        // sample timing can round differently at a presentation tail.
                        const { offset, size } = this.fragmentMovieHeader;
                        const movieBox = moov(this);
                        assert(this.boxWriter.measureBox(movieBox) === size);
                        const end = this.writer.getPos();
                        this.writer.seek(offset);
                        this.boxWriter.writeBox(movieBox);
                        this.writer.seek(end);
                    }
                }
                else {
                    // Append the mfra box to the end of the file for better random access
                    const startPos = this.writer.getPos();
                    const mfraBox = mfra(this.trackDatas);
                    this.boxWriter.writeBox(mfraBox);
                    // Patch the 'size' field of the mfro box at the end of the mfra box now that we know its actual size
                    const mfraBoxSize = this.writer.getPos() - startPos;
                    this.writer.seek(this.writer.getPos() - 4);
                    this.boxWriter.writeU32(mfraBoxSize);
                }
            }
            else {
                assert(this.mdat);
                const mdatPos = this.boxWriter.offsets.get(this.mdat);
                assert(mdatPos !== undefined);
                const mdatSize = this.writer.getPos() - mdatPos;
                this.mdat.size = mdatSize;
                this.mdat.largeSize = mdatSize >= 2 ** 32; // Only use the large size if we need it
                this.boxWriter.patchBox(this.mdat);
                if (this.formatOptions.onMdat) {
                    const { data, start } = this.writer.stopTrackingWrites();
                    this.formatOptions.onMdat(data, start);
                }
                const movieBox = moov(this);
                if (this.fastStart === 'reserve') {
                    assert(this.ftypSize !== null);
                    this.writer.seek(this.ftypSize);
                    if (this.formatOptions.onMoov) {
                        this.writer.startTrackingWrites();
                    }
                    this.boxWriter.writeBox(movieBox);
                    // Fill the remaining space with a free box. If there are less than 8 bytes left, sucks I guess
                    const remainingSpace = this.boxWriter.offsets.get(this.mdat)! - this.writer.getPos();
                    this.boxWriter.writeBox(free(remainingSpace));
                }
                else {
                    if (this.formatOptions.onMoov) {
                        this.writer.startTrackingWrites();
                    }
                    this.boxWriter.writeBox(movieBox);
                }
                if (this.formatOptions.onMoov) {
                    const { data, start } = this.writer.stopTrackingWrites();
                    this.formatOptions.onMoov(data, start);
                }
            }
        }
        finally {
            release();
        }
    }
}
