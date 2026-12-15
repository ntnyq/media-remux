/* oxlint-disable no-await-in-loop -- Inspect one track at a time to bound packet metadata reads. */

import { isEmptyArray, isUndefined } from '@ntnyq/utils'
import {
  PACKET_TYPE,
  MEDIA_CODEC,
  MEDIA_TRACK_KIND,
  REMUX_ERROR_CODE,
  REMUX_TRACK_SELECTION,
} from '../constants'
import type {
  AudioPacketTrack,
  CombineTimeline,
  RemuxOptions,
  DecodeTimeline,
  MediaInput,
  PacketTrack,
  SegmentPlan,
} from '../types'
import {
  checkAbort,
  createRemuxError,
  isIndependentMp3Frame,
  areBytesSame,
} from '../utils'
import { resolveIsobmffColorInformation } from '../vendor/mediabunny/src/isobmff/isobmff-misc'
import { simplifyRational } from '../vendor/mediabunny/src/misc'
import type { Rational } from '../vendor/mediabunny/src/misc'
import type { EncodedPacket } from '../vendor/mediabunny/src/packet'

/**
 * Selects tracks by kind and returns them in video-before-audio order without
 * mutating the input's track list.
 *
 * @param input - Open media input whose tracks are available for selection.
 * @param selection - Requested track kinds, including any required track.
 * @returns A new nonempty array containing the original selected track objects.
 * @throws {Error} If no tracks match the selection or required video is missing.
 */
export function selectTracks(
  input: MediaInput,
  selection: RemuxOptions['tracks'],
): PacketTrack[] {
  const requiresVideo =
    selection === REMUX_TRACK_SELECTION.videoWithOptionalAudio ||
    selection === REMUX_TRACK_SELECTION.firstVideoWithOptionalAudio
  const tracks = input.tracks
    .filter(
      track =>
        !selection ||
        selection === REMUX_TRACK_SELECTION.all ||
        requiresVideo ||
        track.kind === selection,
    )
    .toSorted((left, right) => {
      if (left.kind === right.kind) {
        return 0
      }

      return left.kind === MEDIA_TRACK_KIND.video ? -1 : 1
    })

  if (requiresVideo && tracks[0]?.kind !== MEDIA_TRACK_KIND.video) {
    throw createRemuxError(
      REMUX_ERROR_CODE.missingRequiredTrack,
      'Input has no required video track.',
    )
  }

  if (isEmptyArray(tracks)) {
    throw createRemuxError(
      REMUX_ERROR_CODE.missingRequiredTrack,
      'Input has no selected media tracks.',
    )
  }

  return tracks
}

/**
 * Views decoder initialization bytes without copying their underlying buffer.
 *
 * @param config - Audio or video decoder configuration with optional description.
 * @returns A byte view respecting the description's offset and length, or an
 * empty buffer when no description is present.
 */
function descriptionBytes(
  config: VideoDecoderConfig | AudioDecoderConfig,
): Uint8Array {
  const buffer = config.description

  if (!buffer) {
    return new Uint8Array(0)
  }

  return ArrayBuffer.isView(buffer)
    ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    : new Uint8Array(buffer)
}

/**
 * Reduces display dimensions to the ratio they represent for compatibility checks.
 *
 * @param config - Video decoder configuration containing display or coded dimensions.
 * @returns The exact reduced display ratio, or null when dimensions are absent.
 */
function getDisplayAspectRatio(config: VideoDecoderConfig): Rational | null {
  const width = config.displayAspectWidth ?? config.codedWidth
  const height = config.displayAspectHeight ?? config.codedHeight

  if (isUndefined(width) || isUndefined(height)) {
    return null
  }

  return simplifyRational({ num: width, den: height })
}

/**
 * Default display transform for video tracks without an explicit matrix.
 */
const identityMatrix = [1, 0, 0, 0, 1, 0, 0, 0, 1] as const

/**
 * Compares the decoder and display properties of tracks at the same output position.
 *
 * @param left - Track defining the output format.
 * @param right - Track to copy into the output.
 * @returns Whether both tracks can share an output sample description.
 */
export function areTracksCompatible(
  left: PacketTrack,
  right: PacketTrack,
): boolean {
  if (
    left.kind !== right.kind ||
    left.config.codec.toLowerCase() !== right.config.codec.toLowerCase() ||
    !areBytesSame(descriptionBytes(left.config), descriptionBytes(right.config))
  ) {
    return false
  }

  if (left.kind === MEDIA_TRACK_KIND.audio) {
    return (
      right.kind === MEDIA_TRACK_KIND.audio &&
      left.config.sampleRate === right.config.sampleRate &&
      left.config.numberOfChannels === right.config.numberOfChannels
    )
  }

  if (right.kind !== MEDIA_TRACK_KIND.video) {
    return false
  }

  const leftRatio = getDisplayAspectRatio(left.config)
  const rightRatio = getDisplayAspectRatio(right.config)
  const leftColor = resolveIsobmffColorInformation(
    left.config.colorSpace,
    left.containerColorInformation,
  )
  const rightColor = resolveIsobmffColorInformation(
    right.config.colorSpace,
    right.containerColorInformation,
  )
  const leftMatrix = left.matrix ?? identityMatrix
  const rightMatrix = right.matrix ?? identityMatrix

  return (
    left.config.codedWidth === right.config.codedWidth &&
    left.config.codedHeight === right.config.codedHeight &&
    leftRatio?.num === rightRatio?.num &&
    leftRatio?.den === rightRatio?.den &&
    leftColor.primaries === rightColor.primaries &&
    leftColor.transfer === rightColor.transfer &&
    leftColor.matrix === rightColor.matrix &&
    leftColor.fullRange === rightColor.fullRange &&
    leftMatrix.every((value, index) => value === rightMatrix[index])
  )
}

/**
 * Applies a container's audio start boundary to a candidate leading packet.
 *
 * @param packet - Next candidate in decode order.
 * @param editStart - First playable source timestamp, if the container sets one.
 * @param allowPartial - Whether the output can hide a partial packet or trim its PCM.
 * @returns The first audible timestamp, or undefined to discard the whole packet.
 * @throws If a later copy splice would expose samples before the boundary.
 */
function audioPresentationStart(
  packet: EncodedPacket,
  editStart: number | undefined,
  allowPartial: boolean,
): number | undefined {
  if (isUndefined(editStart) || packet.timestamp >= editStart) {
    return packet.timestamp
  }

  const duration = Math.min(
    packet.duration,
    packet.sideData.decodeDuration ?? packet.duration,
  )

  if (packet.timestamp + duration <= editStart + 1e-9) {
    return undefined
  }

  if (!allowPartial) {
    throw createRemuxError(
      REMUX_ERROR_CODE.unsupportedMediaFeature,
      'Trimming part of the first audio packet in a later segment requires normalizeAudio.',
    )
  }

  return editStart
}

/**
 * Checks that the retained MP3 data can be decoded without the discarded prefix.
 *
 * @param track - Source audio track to inspect in copy mode.
 * @param skipped - Number of leading audio packets removed by trimming.
 * @returns A promise resolving when the first retained frame is independent.
 * @throws If the first retained frame needs earlier data or reading fails.
 */
async function validateMp3Cut(track: AudioPacketTrack, skipped: number) {
  const retained = track.packets(false, skipped)

  try {
    const first = await retained.next()

    if (first.done || !isIndependentMp3Frame(first.value.data)) {
      throw createRemuxError(
        REMUX_ERROR_CODE.unsupportedMediaFeature,
        'The first retained MP3 frame requires preceding audio data. Use normalizeAudio to trim this track.',
      )
    }
  } finally {
    await retained.return()
  }
}

/**
 * Scans packet metadata to validate tracks and determine their shared timeline.
 * Video must start with a keyframe. H.264 MP4 with leading delta packets can
 * advance to a verified IDR, skipping earlier audio on the same timeline.
 * Inspection reads payloads only to verify a video or MP3 cut point.
 *
 * @param tracks - Selected tracks in video-before-audio order.
 * @param signal - Optional cancellation signal checked for each packet.
 * @param decodeTimeline - Optional output decode-clock planner shared across segments.
 * @param normalizeAudio - Collect the retained audio span for WebCodecs processing.
 * @param isFirstSegment - Whether a track-level edit can hide leading audio.
 * @param timeline - Optional alignment or offsets for inputs to combine.
 * @returns A promise resolving to the earliest presentation timestamp and the
 * duration through the latest packet end, both measured in seconds.
 * @throws {Error} If timing or packet size is invalid, a source track is empty,
 * video has no usable start, or the combined timeline has no positive duration.
 * Also propagates errors from packet iterators.
 * @throws The signal's abort reason if cancellation is detected.
 */
export async function inspectTracks(
  tracks: PacketTrack[],
  signal?: AbortSignal,
  decodeTimeline?: DecodeTimeline,
  normalizeAudio = false,
  isFirstSegment = true,
  timeline?: CombineTimeline,
): Promise<SegmentPlan> {
  let start = Infinity
  let unshiftedStart = Infinity
  let end = -Infinity
  let trimBefore: number | undefined
  let audioRange: SegmentPlan['audioRange']
  const skippedPackets: number[] = []
  const trackOffsets: number[] = []
  const alignStarts = timeline === 'align-starts'
  const offsets = alignStarts ? undefined : timeline
  const videoOffset = offsets?.videoOffset ?? 0
  const audioOffset = offsets?.audioOffset ?? 0
  // The common shift cancels at normalization. Remove it before adding it to
  // source timestamps, where a large offset can round away packet timing.
  const commonOffset = Math.min(videoOffset, audioOffset)

  /**
   * Accumulates the bounds of one track in source time before alignment.
   *
   * @param track - Source track to scan in decode order.
   * @param index - Output track position for the decode clock.
   * @param manualOffset - Shift used to compare A/V timestamps at a video cut.
   * @returns A promise resolving to the retained time range and packet counts.
   * @throws If a packet is invalid or the track cannot be trimmed as requested.
   */
  async function inspectTrack(
    track: PacketTrack,
    index: number,
    manualOffset: number,
  ) {
    const isVideo = track.kind === MEDIA_TRACK_KIND.video
    const processesAudio =
      normalizeAudio && track.kind === MEDIA_TRACK_KIND.audio
    let count = 0
    let skipped = 0
    let trackStart = Infinity
    let trackEnd = -Infinity
    let firstVideoSequence: number | undefined
    let maxTimestamp = -Infinity
    let maxTimestampBeforeLastKeyPacket = -Infinity

    for await (const packet of track.packets(true)) {
      checkAbort(signal)

      if (
        !Number.isFinite(packet.timestamp) ||
        !Number.isFinite(packet.duration) ||
        packet.duration < 0 ||
        packet.byteLength === 0
      ) {
        throw createRemuxError(
          REMUX_ERROR_CODE.invalidInput,
          'Invalid encoded packet timing or size.',
        )
      }

      if (
        count === 0 &&
        skipped === 0 &&
        isVideo &&
        packet.type !== PACKET_TYPE.key
      ) {
        if (!track.findNextRandomAccessPacket) {
          throw createRemuxError(
            REMUX_ERROR_CODE.unsupportedMediaFeature,
            'Each video segment must begin with a keyframe.',
          )
        }

        const key = await track.findNextRandomAccessPacket(packet)

        checkAbort(signal)

        if (!key) {
          throw createRemuxError(
            REMUX_ERROR_CODE.unsupportedMediaFeature,
            'H.264 MP4 has no decodable keyframe after its leading dependent frames.',
          )
        }

        firstVideoSequence = key.sequenceNumber

        if (!alignStarts) {
          trimBefore = key.timestamp + manualOffset
        }
      }

      if (
        (!isUndefined(firstVideoSequence) &&
          packet.sequenceNumber !== firstVideoSequence) ||
        (track.kind === MEDIA_TRACK_KIND.audio &&
          count === 0 &&
          !isUndefined(trimBefore) &&
          packet.timestamp + manualOffset < trimBefore)
      ) {
        skipped++
        continue
      }

      firstVideoSequence = undefined
      let presentationStart = packet.timestamp

      if (count === 0 && track.kind === MEDIA_TRACK_KIND.audio) {
        const audibleStart = audioPresentationStart(
          packet,
          track.audioEditStart,
          processesAudio || isFirstSegment,
        )

        if (isUndefined(audibleStart)) {
          skipped++
          continue
        }

        presentationStart = audibleStart

        if (!processesAudio && skipped > 0 && track.codec === MEDIA_CODEC.mp3) {
          await validateMp3Cut(track, skipped)
        }
      }

      // Match the muxer's GOP timing constraint before acquiring the output.
      // Reordered B-frame PTS within the current GOP remains valid.
      if (packet.type === PACKET_TYPE.key) {
        maxTimestampBeforeLastKeyPacket = maxTimestamp
      }

      if (packet.timestamp < maxTimestampBeforeLastKeyPacket) {
        throw createRemuxError(
          REMUX_ERROR_CODE.unsupportedMediaFeature,
          'Timestamps cannot be smaller than the largest timestamp of the previous GOP.',
        )
      }

      maxTimestamp = Math.max(maxTimestamp, packet.timestamp)

      // B-frame presentation timestamps can arrive out of order. Inspect every
      // packet rather than treating the first decoded packet as the start.
      trackStart = Math.min(trackStart, presentationStart)
      trackEnd = Math.max(trackEnd, packet.timestamp + packet.duration)
      count++

      if (processesAudio) {
        audioRange ??= { start: presentationStart, end: -Infinity }
        audioRange.end = Math.max(audioRange.end, trackEnd)
      } else {
        decodeTimeline?.addPacket(index, packet, presentationStart)
      }
    }

    if (count + skipped === 0 || !isUndefined(firstVideoSequence)) {
      throw createRemuxError(
        REMUX_ERROR_CODE.invalidInput,
        `The ${track.kind} track has no packets.`,
      )
    }

    return {
      trackStart,
      trackEnd,
      count,
      skipped,
    }
  }

  for (const [index, track] of tracks.entries()) {
    const manualOffset =
      (track.kind === MEDIA_TRACK_KIND.video ? videoOffset : audioOffset) -
      commonOffset
    const { trackStart, trackEnd, count, skipped } = await inspectTrack(
      track,
      index,
      manualOffset,
    )

    unshiftedStart = Math.min(unshiftedStart, trackStart)

    const offset = alignStarts && count > 0 ? -trackStart : manualOffset

    start = Math.min(start, trackStart + offset)
    end = Math.max(end, trackEnd + offset)
    trackOffsets.push(offset)
    skippedPackets.push(skipped)
  }

  const duration = end - start

  if (!(duration > 0) || !Number.isFinite(duration)) {
    throw createRemuxError(
      REMUX_ERROR_CODE.invalidInput,
      'Media segment has no positive duration.',
    )
  }

  const plan = {
    start,
    duration,
    ...(isUndefined(timeline)
      ? {}
      : { trackOrigins: trackOffsets.map(offset => start - offset) }),
    ...(skippedPackets.some(count => count > 0) ? { skippedPackets } : {}),
    ...(isUndefined(audioRange) ? {} : { audioRange }),
  }

  decodeTimeline?.finishSegment(plan, unshiftedStart)

  return plan
}
