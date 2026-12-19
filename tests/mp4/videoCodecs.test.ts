import assert from 'node:assert/strict'
import { expect, test } from 'vitest'
import { combineTracks, concatMedia, remuxMedia } from '../../src'
import {
  deserializeAvcDecoderConfigurationRecord,
  parseAvcSps,
  parseHevcSps,
  serializeAvcDecoderConfigurationRecord,
} from '../../src/vendor/mediabunny/src/codec-data'
import { diskStorage, fixture, memoryTarget, packets } from '../helpers/media'

const high444Sps = '67f4000a919b28c4d87370101014000003000400000300c03c489658'

const videoTimescale = 57_600

/**
 * Reads sibling boxes from a small fixture with ordinary 32-bit box sizes.
 *
 * @param data - Contiguous box bytes.
 * @returns FourCCs and views into the original bytes.
 */
function boxes(data: Buffer) {
  const entries: { type: string; bytes: Buffer }[] = []

  for (let offset = 0; offset < data.length;) {
    const size = data.readUInt32BE(offset)

    assert.ok(size >= 8 && offset + size <= data.length)
    entries.push({
      type: data.toString('ascii', offset + 4, offset + 8),
      bytes: data.subarray(offset, offset + size),
    })
    offset += size
  }

  return entries
}

/**
 * Locates the bytes following a box's size and type.
 *
 * @param data - Sibling box bytes.
 * @param type - Required FourCC.
 * @returns Box payload, including any FullBox version and flags.
 */
function boxPayload(data: Buffer, type: string) {
  const box = boxes(data).find(entry => entry.type === type)

  assert.ok(box, `Missing ${type} box`)

  return box.bytes.subarray(8)
}

/**
 * Reads the first track's visual sample entry in the video-first fixtures.
 *
 * @param data - Complete input or output MP4 bytes.
 * @returns The stsd payload and the sample entry's type and child box bytes.
 */
function videoEntry(data: Buffer) {
  let payload = data

  for (const type of ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd']) {
    payload = boxPayload(payload, type)
  }

  expect(payload.readUInt32BE(4)).toBe(1)
  const entry = boxes(payload.subarray(8))[0]!

  // The VisualSampleEntry body starts after the box header and is 78 bytes.
  return {
    stsd: payload,
    type: entry.type,
    children: entry.bytes.subarray(86),
  }
}

/**
 * Checks the AV1 video track's decode clock and sample table flags.
 *
 * @param data - Fragmented MP4 output with video track ID 1.
 * @returns Video fragment start times in track ticks.
 */
function av1FragmentStarts(data: Buffer) {
  const starts: bigint[] = []
  const compositionFlags: number[] = []

  for (const fragment of boxes(data).filter(entry => entry.type === 'moof')) {
    for (const track of boxes(fragment.bytes.subarray(8))) {
      if (track.type === 'traf') {
        const children = track.bytes.subarray(8)

        if (boxPayload(children, 'tfhd').readUInt32BE(4) === 1) {
          const run = boxPayload(children, 'trun')

          compositionFlags.push(run.readUIntBE(1, 3) & 0x08_00)
          starts.push(boxPayload(children, 'tfdt').readBigUInt64BE(4))
        }
      }
    }
  }

  expect(starts.length).toBeGreaterThan(0)
  expect(compositionFlags).toStrictEqual(starts.map(() => 0))

  return starts
}

/**
 * Collects payloads and sync flags while dropping timing from packet comparisons.
 *
 * @param input - MP4 file to inspect.
 * @param kind - Track kind whose packets to read.
 * @returns Payload/flag pairs in decode order.
 */
async function encodedPackets(input: Blob, kind: 'video' | 'audio') {
  return (await packets(input, kind, { applyAudioEdit: true })).map(
    ({ data, type }) => ({
      data,
      type,
    }),
  )
}

// These SPS NAL units share the same 4:3, full-range BT.709 VUI after the
// reference-picture fields. FFmpeg's trace_headers verifies both bitstreams.
test.each([
  [
    'an 8-bit long-term picture order count',
    '42010101600000030090000003000003001ea030810596566924cb53bf0e6e02020208000003000800000300c040',
  ],
  [
    'chained short-term sets with a different number of retained references',
    '42010101600000030090000003000003001ea030810596566924c88bf7cde1cdc04040410000030001000003001808',
  ],
])('reads HEVC SPS display metadata after %s', (_description, sps) => {
  expect(parseHevcSps(Buffer.from(sps, 'hex'))).toMatchObject({
    pixelAspectRatio: { num: 4, den: 3 },
    fullRangeFlag: 1,
    colourPrimaries: 1,
    transferCharacteristics: 1,
    matrixCoefficients: 1,
  })
})

test.each([
  ['hvc1', 'hevc-hvc1.mp4'],
  ['hev1', 'hevc-hev1.mp4'],
])(
  'preserves the HEVC %s sample entry, hvcC and encoded packets',
  async (type, name) => {
    const input = await fixture(name)
    const audio = await fixture('audio.m4a')
    const source = videoEntry(Buffer.from(await input.arrayBuffer()))

    expect(source.type).toBe(type)

    const target = memoryTarget()

    await combineTracks(input, audio, {
      storage: await diskStorage(),
      writable: target.writable,
    })
    const output = target.blob()
    const entry = videoEntry(Buffer.from(await output.arrayBuffer()))

    expect(entry.type).toBe(type)
    expect(boxPayload(entry.children, 'hvcC')).toStrictEqual(
      boxPayload(source.children, 'hvcC'),
    )
    await expect(encodedPackets(output, 'video')).resolves.toStrictEqual(
      await encodedPackets(input, 'video'),
    )
    await expect(encodedPackets(output, 'audio')).resolves.toStrictEqual(
      await encodedPackets(audio, 'audio'),
    )
  },
)

test('preserves AV1 configuration and drops excluded AAC preroll without delaying video', async () => {
  const input = await fixture('av1-main10.mp4')
  const sourceBytes = Buffer.from(await input.arrayBuffer())
  const sourceConfig = boxPayload(videoEntry(sourceBytes).children, 'av1C')

  expect(sourceConfig.length).toBeGreaterThan(4)
  // Explicit initial presentation delay of one sample.
  sourceConfig[3] = 0x10
  const video = new Blob([sourceBytes])
  const audio = await fixture('audio.m4a')
  const sourceVideo = await packets(video, 'video')
  const sourceAudio = await packets(audio, 'audio')

  expect(sourceAudio[0]!.timestamp).toBeLessThan(sourceVideo[0]!.timestamp)

  const target = memoryTarget()

  await combineTracks(video, audio, {
    storage: await diskStorage(),
    writable: target.writable,
  })
  const output = target.blob()
  const data = Buffer.from(await output.arrayBuffer())
  const entry = videoEntry(data)

  expect(entry.type).toBe('av01')
  expect(boxPayload(entry.children, 'av1C')).toStrictEqual(sourceConfig)
  const compatibleBrands = boxPayload(data, 'ftyp')
    .toString('ascii', 8)
    .match(/.{4}/gu)

  expect(compatibleBrands).toContain('av01')
  expect(av1FragmentStarts(data)[0]).toBe(
    BigInt(Math.round(sourceVideo[0]!.timestamp * videoTimescale)),
  )

  const outputVideo = await packets(output, 'video')

  expect(outputVideo).toHaveLength(sourceVideo.length)

  for (const [index, original] of sourceVideo.entries()) {
    const actual = outputVideo[index]!

    expect(actual.data).toStrictEqual(original.data)
    expect(actual.type).toBe(original.type)
    expect(Math.abs(actual.timestamp - original.timestamp)).toBeLessThanOrEqual(
      1 / videoTimescale,
    )
    expect(Math.abs(actual.duration - original.duration)).toBeLessThanOrEqual(
      1 / videoTimescale,
    )
  }

  await expect(encodedPackets(output, 'audio')).resolves.toStrictEqual(
    await encodedPackets(audio, 'audio'),
  )
  expect((await packets(output, 'audio'))[0]!.timestamp).toBe(0)
})

test('writes colr when av1C has no configuration OBUs', async () => {
  const file = await fixture('av1-main10.mp4')
  const bytes = Buffer.from(await file.arrayBuffer())
  const { children } = videoEntry(bytes)
  const av1C = boxes(children).find(entry => entry.type === 'av1C')!.bytes
  // Replace the removed OBUs with a sibling free box to keep chunk offsets.
  const remainder = av1C.subarray(12)

  expect(remainder.length).toBeGreaterThanOrEqual(8)
  av1C.writeUInt32BE(12)
  remainder.writeUInt32BE(remainder.length)
  remainder.write('free', 4, 'ascii')
  const colr = boxes(children).find(entry => entry.type === 'colr')

  colr?.bytes.write('free', 4, 'ascii')

  const target = memoryTarget()

  await remuxMedia(new Blob([bytes]), {
    storage: await diskStorage(),
    writable: target.writable,
  })
  const result = videoEntry(Buffer.from(await target.blob().arrayBuffer()))

  expect(boxPayload(result.children, 'av1C')).toStrictEqual(
    av1C.subarray(8, 12),
  )
  expect(boxPayload(result.children, 'colr').toString('ascii', 0, 4)).toBe(
    'nclx',
  )
})

/**
 * Replaces the last two video metadata boxes with one box and padding,
 * keeping the video sample entry size and all chunk offsets unchanged.
 *
 * @param bytes - Mutable copy of progressive.mp4.
 * @param type - FourCC of the replacement box.
 * @param payload - Replacement metadata without a box header.
 * @returns Nothing.
 */
function replaceVideoMetadata(bytes: Buffer, type: string, payload: Buffer) {
  const { children } = videoEntry(bytes)
  const tail = children.subarray(children.indexOf('pasp') - 4)
  const size = 8 + payload.length

  expect(boxes(tail).map(box => box.type)).toStrictEqual(['pasp', 'btrt'])
  tail.writeUInt32BE(size)
  tail.write(type, 4, 'ascii')
  payload.copy(tail, 8)
  tail.writeUInt32BE(tail.length - size, size)
  tail.write('free', size + 4, 'ascii')
}

test.each([
  ['colr', 0, ''],
  ['colr', 4, 'nclx'],
  ['colr', 10, 'nclx'],
  ['colr', 9, 'nclc'],
  ['btrt', 4, ''],
  ['btrt', 11, ''],
] as const)(
  'rejects a short video %s payload of %i bytes only on the selected track',
  async (type, length, colorType) => {
    const source = await fixture('progressive.mp4')
    const bytes = Buffer.from(await source.arrayBuffer())
    const payload = Buffer.alloc(length)

    // A trailing free header must not supply color or bitrate fields.
    payload.write(colorType, 0, 'ascii')
    replaceVideoMetadata(bytes, type, payload)
    const input = new Blob([bytes])
    const target = memoryTarget()

    await expect(
      remuxMedia(input, {
        storage: await diskStorage(),
        writable: target.writable,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(target.state).toStrictEqual({
      writes: [],
      isClosed: false,
      isAborted: false,
    })
    expect(target.writable.locked).toBe(false)

    await remuxMedia(input, {
      tracks: 'audio',
      storage: await diskStorage(),
      writable: target.writable,
    })
    expect(await encodedPackets(target.blob(), 'audio')).toStrictEqual(
      await encodedPackets(source, 'audio'),
    )
  },
)

test('accepts a complete ten-byte nclc payload without a range flag', async () => {
  const bytes = Buffer.from(
    await (await fixture('progressive.mp4')).arrayBuffer(),
  )
  const identifiers = Buffer.from('000700070007', 'hex')

  replaceVideoMetadata(
    bytes,
    'colr',
    Buffer.concat([Buffer.from('nclc'), identifiers]),
  )
  const target = memoryTarget()

  await remuxMedia(new Blob([bytes]), {
    tracks: 'video',
    writable: target.writable,
    storage: await diskStorage(),
  })
  const { children } = videoEntry(
    Buffer.from(await target.blob().arrayBuffer()),
  )

  expect(boxPayload(children, 'colr').subarray(4, 10)).toStrictEqual(
    identifiers,
  )
})

test('preserves raw MP4 color identifiers and rejects mismatched segments', async () => {
  const source = memoryTarget()

  await remuxMedia(await fixture('bt709-full-range.flv'), {
    storage: await diskStorage(),
    writable: source.writable,
  })
  const first = Buffer.from(await source.blob().arrayBuffer())
  // Valid SMPTE 240M identifiers override the BT.709 in the AVC SPS.
  const expected = Buffer.from('6e636c7800070007000780', 'hex')

  expected.copy(boxPayload(videoEntry(first).children, 'colr'))
  const video = new Blob([first])
  const audio = await fixture('audio.m4a')
  const combined = memoryTarget()

  await combineTracks(video, audio, {
    storage: await diskStorage(),
    writable: combined.writable,
  })
  const remuxed = memoryTarget()

  await remuxMedia(combined.blob(), {
    storage: await diskStorage(),
    writable: remuxed.writable,
  })
  const concatenated = memoryTarget()

  await concatMedia([video, video], {
    storage: await diskStorage(),
    writable: concatenated.writable,
  })

  for (const target of [combined, remuxed, concatenated]) {
    const { children } = videoEntry(
      Buffer.from(await target.blob().arrayBuffer()),
    )

    expect(boxPayload(children, 'colr')).toStrictEqual(expected)
  }

  for (const offset of [4, 6, 8]) {
    const second = Buffer.from(first)

    boxPayload(videoEntry(second).children, 'colr').writeUInt16BE(4, offset)
    const target = memoryTarget()

    await expect(
      concatMedia([video, new Blob([second])], {
        storage: await diskStorage(),
        writable: target.writable,
      }),
    ).rejects.toThrow(/incompatible track layout or decoder configuration/iu)
    expect(target.state.writes).toStrictEqual([])
    expect(target.writable.locked).toBe(false)
  }
})

test('concatenates compatible AV1 and remuxes the resulting fragmented input', async () => {
  const input = await fixture('av1-main10.mp4')
  const expected = await encodedPackets(input, 'video')
  const combined = memoryTarget()
  const result = await concatMedia([input, input, input], {
    storage: await diskStorage(),
    writable: combined.writable,
  })
  const repeated = memoryTarget()
  const roundTrip = await remuxMedia(combined.blob(), {
    storage: await diskStorage(),
    writable: repeated.writable,
  })

  await expect(encodedPackets(repeated.blob(), 'video')).resolves.toStrictEqual(
    [...expected, ...expected, ...expected],
  )
  expect(roundTrip.duration).toBeCloseTo(result.duration, 4)
  const starts = av1FragmentStarts(
    Buffer.from(await repeated.blob().arrayBuffer()),
  )

  expect(starts[0]).toBe(0n)
  expect(starts.length).toBeGreaterThan(1)
})

test.each([
  ['hevc-hvc1.mp4', 'HEVC sample entry'],
  ['av1-main10.mp4', 'AV1 initial presentation delay'],
])(
  'rejects mismatched %s segment configurations before writing',
  async (name, change) => {
    const first = await fixture(name)
    const second = Buffer.from(await first.arrayBuffer())
    const entry = videoEntry(second)

    if (change === 'HEVC sample entry') {
      entry.stsd.write('hev1', 12, 'ascii')
    } else {
      const config = boxPayload(entry.children, 'av1C')

      config[3] = config[3] === 0x10 ? 0x11 : 0x10
    }

    const target = memoryTarget()

    await expect(
      concatMedia([first, new Blob([second])], {
        storage: await diskStorage(),
        writable: target.writable,
      }),
    ).rejects.toThrow(/incompatible track layout or decoder configuration/iu)
    expect(target.state.writes).toStrictEqual([])
    expect(target.writable.locked).toBe(false)
  },
)

for (const damage of ['invalid', 'missing', 'empty'] as const) {
  test.each([
    ['progressive.mp4', 'avcC'],
    ['hevc-hvc1.mp4', 'hvcC'],
    ['av1-main10.mp4', 'av1C'],
  ])(
    `rejects ${damage} decoder configuration in %s before writing`,
    async (name, type) => {
      const bytes = Buffer.from(await (await fixture(name)).arrayBuffer())
      const box = boxes(videoEntry(bytes).children).find(
        entry => entry.type === type,
      )!.bytes

      if (damage === 'missing') {
        box.write('free', 4, 'ascii')
      } else if (damage === 'empty') {
        box.writeUInt32BE(8)
        box.writeUInt32BE(box.length - 8, 8)
        box.write('free', 12, 'ascii')
      } else {
        box[8] = 0
      }

      const target = memoryTarget()

      await expect(
        remuxMedia(new Blob([bytes]), {
          storage: await diskStorage(),
          writable: target.writable,
        }),
      ).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining(`Invalid ${type} configuration`),
      })
      expect(target.state).toStrictEqual({
        writes: [],
        isClosed: false,
        isAborted: false,
      })
      expect(target.writable.locked).toBe(false)
    },
  )
}

test('allows in-band-only AVC parameter sets with avc3 framing', async () => {
  const source = memoryTarget()

  await remuxMedia(await fixture('continuous-av.mpegts'), {
    tracks: 'video',
    storage: await diskStorage(),
    writable: source.writable,
  })
  const bytes = Buffer.from(await source.blob().arrayBuffer())
  const entry = videoEntry(bytes)

  expect(entry.type).toBe('avc3')
  const avcC = boxes(entry.children).find(box => box.type === 'avcC')!.bytes
  // Keep the header and zero both counts. A free box preserves the offsets.
  const rest = avcC.subarray(15)

  avcC.writeUInt32BE(15)
  avcC[13] = 0xe0
  avcC[14] = 0
  rest.writeUInt32BE(rest.length)
  rest.write('free', 4, 'ascii')
  const target = memoryTarget()

  await remuxMedia(new Blob([bytes]), {
    storage: await diskStorage(),
    writable: target.writable,
  })
  expect(await encodedPackets(target.blob(), 'video')).toStrictEqual(
    await encodedPackets(source.blob(), 'video'),
  )

  entry.stsd.write('avc1', 12, 'ascii')
  await expect(
    remuxMedia(new Blob([bytes]), {
      storage: await diskStorage(),
      writable: memoryTarget().writable,
    }),
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
})

test.each(['truncated', 'missing SPS'])(
  'rejects an invalid MP4 PPS (%s) only on a selected video track',
  async damage => {
    const bytes = Buffer.from(
      await (await fixture('progressive.mp4')).arrayBuffer(),
    )
    const config = boxPayload(videoEntry(bytes).children, 'avcC')
    const ppsCount = 8 + config.readUInt16BE(6)

    expect(config[ppsCount]).toBe(1)

    if (damage === 'truncated') {
      config.writeUInt16BE(config.length - ppsCount - 2, ppsCount + 1)
    } else {
      // PPS 0 references SPS 1. This avc1 sample entry only declares SPS 0.
      config.set(Buffer.from('68aaf8f2c8b0', 'hex'), ppsCount + 3)
    }

    const input = new Blob([bytes])
    const target = memoryTarget()

    await expect(
      remuxMedia(input, {
        storage: await diskStorage(),
        writable: target.writable,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(target.state).toStrictEqual({
      writes: [],
      isClosed: false,
      isAborted: false,
    })
    expect(target.writable.locked).toBe(false)

    await remuxMedia(input, {
      tracks: 'audio',
      storage: await diskStorage(),
      writable: target.writable,
    })
    expect(await packets(target.blob(), 'audio')).not.toHaveLength(0)
  },
)

test('preserves an AV1 video gap across a segment boundary and repeated remux', async () => {
  const video = await fixture('av1-main10.mp4')
  const audio = await fixture('audio.m4a')
  const combined = memoryTarget()

  // The audio extends beyond the video in each segment.
  const reference = await combineTracks(video, audio, {
    storage: await diskStorage(),
    writable: combined.writable,
  })
  const clip = combined.blob()
  const target = memoryTarget()

  const result = await concatMedia([clip, clip], {
    storage: await diskStorage(),
    writable: target.writable,
  })
  const output = target.blob()
  const repeated = memoryTarget()

  await remuxMedia(output, {
    storage: await diskStorage(),
    writable: repeated.writable,
  })

  const sourceVideo = await packets(clip, 'video')
  const sourceAudio = await packets(clip, 'audio')
  const tick = 1 / videoTimescale
  const lastVideo = sourceVideo.at(-1)!
  const secondVideoStart = reference.duration + sourceVideo[0]!.timestamp
  const gap = secondVideoStart - lastVideo.timestamp - lastVideo.duration

  expect(gap).toBeGreaterThan(0.7)
  expect(result.duration).toBeCloseTo(2 * reference.duration, 4)

  for (const file of [output, repeated.blob()]) {
    const starts = av1FragmentStarts(Buffer.from(await file.arrayBuffer()))

    expect(starts).toContain(
      BigInt(Math.round(secondVideoStart * videoTimescale)),
    )

    for (const [kind, source] of [
      ['video', sourceVideo],
      ['audio', sourceAudio],
    ] as const) {
      const actual = await packets(file, kind)
      const expected = [...source, ...source]

      expect(
        actual.map(packet => ({
          data: packet.data,
          type: packet.type,
        })),
      ).toStrictEqual(
        expected.map(packet => ({
          data: packet.data,
          type: packet.type,
        })),
      )

      for (const [index, packet] of actual.entries()) {
        const original = expected[index]!
        const shift = index < source.length ? 0 : reference.duration

        expect(packet.timestamp).toBeCloseTo(original.timestamp + shift, 4)

        const durationTolerance = kind === 'video' ? tick : 1 / 48_000

        expect(
          Math.abs(packet.duration - original.duration),
        ).toBeLessThanOrEqual(durationTolerance + Number.EPSILON)
      }
    }
  }
})

test.each([134, 135, 138, 139, 144])(
  'reads the common high-profile SPS fields for AVC profile %i',
  profileIdc => {
    // Use the shared SPS syntax preceding VUI, with x264's High 4:4:4
    // dimensions, 4:3 sample aspect ratio, and full-range BT.709 metadata.
    const sps = Buffer.from(high444Sps, 'hex')

    sps[1] = profileIdc
    expect(parseAvcSps(sps)).toMatchObject({
      chromaFormatIdc: 3,
      displayWidth: 96,
      displayHeight: 64,
      pixelAspectRatio: { num: 4, den: 3 },
      fullRangeFlag: 1,
      colourPrimaries: 1,
      transferCharacteristics: 1,
      matrixCoefficients: 1,
    })
  },
)

test('round-trips the High 4:4:4 Predictive AVC configuration extension', () => {
  const sps = Buffer.from(high444Sps, 'hex')
  const pps = Buffer.from('68ebe3c44844', 'hex')
  const description = Buffer.concat([
    Buffer.from([1, 244, 0, 10, 255, 225, 0, sps.length]),
    sps,
    Buffer.from([1, 0, pps.length]),
    pps,
    Buffer.from([255, 248, 248, 0]),
  ])
  const record = deserializeAvcDecoderConfigurationRecord(description)

  expect(record).toMatchObject({
    chromaFormat: 3,
    bitDepthLumaMinus8: 0,
    bitDepthChromaMinus8: 0,
    sequenceParameterSetExt: [],
  })
  assert.ok(record)
  expect(
    Buffer.from(serializeAvcDecoderConfigurationRecord(record)),
  ).toStrictEqual(description)
})

test('validates AVC parameter set boundaries including optional extensions', () => {
  const sps = Buffer.from(high444Sps, 'hex')
  const pps = Buffer.from('68ebe3c44844', 'hex')
  const base = Buffer.concat([
    Buffer.from([1, 244, 0, 10, 255, 225, 0, sps.length]),
    sps,
    Buffer.from([1, 0, pps.length]),
    pps,
  ])
  const extended = Buffer.concat([
    base,
    Buffer.from([255, 248, 248, 1, 0, 2, 0x6d, 0x80]),
  ])

  // Older high-profile records can omit the entire extension.
  for (let end = 0; end <= extended.length; end++) {
    const record = deserializeAvcDecoderConfigurationRecord(
      extended.subarray(0, end),
    )

    expect(record !== null, `length ${end}`).toBe(
      end === base.length || end === extended.length,
    )
  }

  for (const offset of [6, 9 + sps.length, base.length + 4]) {
    const empty = Buffer.from(extended)

    empty.writeUInt16BE(0, offset)
    expect(deserializeAvcDecoderConfigurationRecord(empty)).toBeNull()
  }
})

test('rejects truncated AVC syntax even when every field fits its declared length', async () => {
  const bytes = Buffer.from(
    await (await fixture('progressive.mp4')).arrayBuffer(),
  )
  const record = deserializeAvcDecoderConfigurationRecord(
    boxPayload(videoEntry(bytes).children, 'avcC'),
  )

  assert.ok(record)
  const sps = record.sequenceParameterSets[0]!
  const pps = record.pictureParameterSets[0]!
  // libx264 high profile, cqm=jvt:sps-id=1. This PPS has a scaling matrix.
  const otherSps = Buffer.from(
    '6764000a4b365109b011000003000100000300320f122596',
    'hex',
  )
  const otherPps = Buffer.from('684abe3cb3002c', 'hex')

  function parse(spsLength: number, ppsLength: number) {
    const description = serializeAvcDecoderConfigurationRecord({
      ...record!,
      sequenceParameterSets: [otherSps, sps.subarray(0, spsLength)],
      pictureParameterSets: [otherPps, pps.subarray(0, ppsLength)],
    })

    return deserializeAvcDecoderConfigurationRecord(description)
  }

  expect(parse(sps.length, pps.length)).not.toBeNull()

  for (const length of [8, 12, 20]) {
    expect(parse(length, pps.length)).toBeNull()
  }

  for (let length = 2; length < pps.length; length++) {
    expect(parse(sps.length, length)).toBeNull()
  }
})

test.each([
  ['4:2:0', '684abe3cb3002c'],
  ['4:4:4', '684abe3c44c00044'],
])(
  'accepts a %s scaling matrix when avc3 supplies its SPS in-band',
  (_format, hex) => {
    // Both libx264 PPSs signal 8x8 transforms. The chroma format in the
    // in-band SPS determines whether there are eight or twelve list flags.
    const pps = Buffer.from(hex, 'hex')
    const description = Buffer.concat([
      Buffer.from([1, 100, 0, 10, 255, 224, 1, 0, pps.length]),
      pps,
    ])

    expect(deserializeAvcDecoderConfigurationRecord(description)).toBeNull()
    expect(
      deserializeAvcDecoderConfigurationRecord(description, true),
    ).not.toBeNull()
  },
)
