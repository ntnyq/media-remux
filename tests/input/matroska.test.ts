import { expect, test } from 'vitest'
import { concatMedia, remuxMedia } from '../../src'
import { openMediaInput } from '../../src/core/input/openMediaInput'
import { diskStorage, fixture, memoryTarget, packets } from '../helpers/media'
import { boxPayloads } from '../helpers/mp4Boxes'

test('copies MKV H.264 B frames and AAC with their shared presentation timeline', async () => {
  const source = await fixture('progressive.mkv')
  const video = await packets(source, 'video')
  const audio = await packets(source, 'audio')
  const target = memoryTarget()

  expect(video).toHaveLength(48)
  expect(audio).toHaveLength(62)
  expect(video[2]!.timestamp).toBeLessThan(video[1]!.timestamp)
  expect(audio[0]!.timestamp).toBeCloseTo(0.2 - 1024 / 48_000, 7)

  const result = await remuxMedia(source, {
    storage: await diskStorage(),
    writable: target.writable,
  })
  const output = target.blob()

  expect(result.mimeType).toBe('video/mp4')
  expect(target.state.isClosed).toBe(true)

  for (const [kind, expected] of [
    ['video', video],
    ['audio', audio],
  ] as const) {
    const actual = await packets(output, kind)

    expect(actual.map(packet => packet.data)).toStrictEqual(
      expected.map(packet => packet.data),
    )

    for (const [index, packet] of actual.entries()) {
      expect(packet.timestamp).toBeCloseTo(expected[index]!.timestamp, 4)
      expect(packet.type).toBe(expected[index]!.type)
    }
  }

  const concatenated = memoryTarget()

  await concatMedia([source, output], {
    storage: await diskStorage(),
    writable: concatenated.writable,
  })

  for (const [kind, expected] of [
    ['video', video],
    ['audio', audio],
  ] as const) {
    const actual = await packets(concatenated.blob(), kind)

    expect(actual.map(packet => packet.data)).toStrictEqual(
      [...expected, ...expected].map(packet => packet.data),
    )
    expect(actual[expected.length]!.timestamp).toBeCloseTo(
      expected[0]!.timestamp + result.duration,
      4,
    )
  }
})

/**
 * Encodes a finite EBML element with a two-byte size field for small test payloads.
 */
function element(id: string, ...payload: Uint8Array[]) {
  const data = Buffer.concat(payload)
  const size = Buffer.alloc(2)

  size.writeUInt16BE(0x4000 | data.length)

  return Buffer.concat([Buffer.from(id, 'hex'), size, data])
}

function aacMatroska(
  trackFields: Uint8Array[],
  ...clusters: Uint8Array<ArrayBuffer>[]
) {
  return new Blob([
    element('1a45dfa3', element('4282', Buffer.from('matroska'))),
    // Unknown-size Segment, extending to the end of the file.
    Buffer.from('18538067ff', 'hex'),
    element('1549a966'),
    element(
      '1654ae6b',
      element(
        'ae',
        element('d7', Buffer.of(1)),
        element('83', Buffer.of(2)),
        element('86', Buffer.from('A_AAC')),
        element('63a2', Buffer.of(0x11, 0x88, 0x56, 0xe5, 0x00)),
        ...trackFields,
      ),
    ),
    ...clusters,
  ])
}

test('excludes MKV AAC preroll from each segment without delaying video', async () => {
  const source = await fixture('aac-preroll.mkv')
  const audio = await packets(source, 'audio')

  expect(audio).toHaveLength(97)
  expect(audio[0]!.timestamp).toBeCloseTo(-1024 / 48_000, 8)

  for (const copies of [1, 2]) {
    const target = memoryTarget()
    const options = { storage: await diskStorage(), writable: target.writable }
    const result =
      copies === 1
        ? await remuxMedia(source, options)
        : await concatMedia([source, source], options)
    const video = await packets(target.blob(), 'video')
    const output = await packets(target.blob(), 'audio')

    expect(result.duration).toBeCloseTo(2.048 * copies, 7)
    expect(output).toHaveLength(96 * copies)

    for (const [index, frame] of output.entries()) {
      expect(frame.timestamp).toBeCloseTo((index * 1024) / 48_000, 7)
    }

    for (let index = 0; index < copies; index++) {
      expect(video[48 * index]!.timestamp).toBeCloseTo(2.048 * index, 4)
      expect(output[96 * index]!.timestamp).toBeCloseTo(2.048 * index, 5)
      expect(output[96 * index]!.data).toStrictEqual(audio[1]!.data)
    }
  }
})

test('keeps an initial AAC offset and a full tick gap between rounded MKV blocks', async () => {
  const timestamps = [5, 26, 47, 70, 91]
  const input = aacMatroska(
    [],
    element(
      '1f43b675',
      element('e7', Buffer.of(0)),
      ...timestamps.map(time =>
        element('a3', Buffer.of(0x81, 0, time, 0x80, 1)),
      ),
    ),
  )
  const audio = await packets(input, 'audio')
  const frame = 1024 / 48_000

  expect(audio.map(packet => packet.timestamp)).toStrictEqual([
    0.005,
    0.005 + frame,
    0.005 + 2 * frame,
    0.07,
    0.07 + frame,
  ])
})

test('recognizes whole AAC preroll frames inside a lace despite nanosecond rounding', async () => {
  const delay = Buffer.alloc(4)

  delay.writeUInt32BE(42_666_667)
  const input = aacMatroska(
    [element('56aa', delay)],
    element(
      '1f43b675',
      element('e7', Buffer.of(0)),
      element('a3', Buffer.of(0x81, 0, 0, 0x84, 4, 1, 2, 3, 4, 5)),
    ),
  )
  const target = memoryTarget()
  const result = await concatMedia([input, input], {
    storage: await diskStorage(),
    writable: target.writable,
  })
  const audio = await packets(target.blob(), 'audio')

  expect(result.duration).toBeCloseTo(0.128, 7)
  expect(audio.map(packet => packet.data[0])).toStrictEqual([3, 4, 5, 3, 4, 5])
})

test('preserves a partial MKV AAC head trim and rejects it at a later copy splice', async () => {
  const [sample] = await packets(await fixture('progressive.mkv'), 'audio')
  const delay = Buffer.alloc(4)

  delay.writeUInt32BE(10_000_000)
  const input = aacMatroska(
    [element('56aa', delay)],
    element(
      '1f43b675',
      element('e7', Buffer.of(0)),
      element('a3', Buffer.of(0x81, 0, 0, 0x80), sample!.data),
    ),
  )
  const target = memoryTarget()
  const result = await remuxMedia(input, {
    storage: await diskStorage(),
    writable: target.writable,
  })

  expect(result.duration).toBeCloseTo(1024 / 48_000 - 0.01, 7)
  expect((await packets(target.blob(), 'audio'))[0]!.timestamp).toBeCloseTo(
    -0.01,
    5,
  )

  const splice = memoryTarget()

  await expect(
    concatMedia([input, input], {
      storage: await diskStorage(),
      writable: splice.writable,
    }),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_MEDIA_FEATURE',
    message: expect.stringContaining('normalizeAudio'),
  })
  expect(splice.state.writes).toStrictEqual([])
})

test('keeps the MKV AAC BlockDuration at the end of a remuxed audio track', async () => {
  let source = await fixture('progressive.mkv')

  for (let pass = 0; pass < 2; pass++) {
    const target = memoryTarget()
    const result = await remuxMedia(source, {
      tracks: 'audio',
      storage: await diskStorage(),
      writable: target.writable,
    })

    source = target.blob()
    const [movie] = boxPayloads(Buffer.from(await source.arrayBuffer()), 'moov')
    const [header] = boxPayloads(movie!, 'mvhd')
    const audio = await packets(source, 'audio')

    expect(result.duration).toBeCloseTo(1.321, 5)
    expect(audio.at(-1)!.duration).toBeCloseTo(1.321 - (61 * 1024) / 48_000, 5)
    expect(header![0]).toBe(1)
    expect(
      Number(header!.readBigUInt64BE(24)) / header!.readUInt32BE(20),
    ).toBeCloseTo(result.duration, 4)
  }
})

test.each([20, 120])(
  'preserves a %i ms AAC tail across splices while keeping the intermediate decode clock',
  async tail => {
    const [sample] = await packets(await fixture('progressive.mkv'), 'audio')
    const block = (timestamp: number, duration: number) =>
      element(
        'a0',
        element('a1', Buffer.of(0x81, 0, timestamp, 0), sample!.data),
        element('9b', Buffer.of(duration)),
      )
    const input = aacMatroska(
      [],
      element(
        '1f43b675',
        element('e7', Buffer.of(0)),
        block(0, 120),
        block(21, 21),
        block(43, tail),
      ),
    )
    const segmentDuration = (43 + tail) / 1000
    const target = memoryTarget()
    const result = await concatMedia([input, input, input], {
      storage: await diskStorage(),
      writable: target.writable,
    })

    expect(result.duration).toBeCloseTo(3 * segmentDuration, 5)
    const repeated = memoryTarget()
    const second = await remuxMedia(target.blob(), {
      storage: await diskStorage(),
      writable: repeated.writable,
    })

    expect(second.duration).toBeCloseTo(result.duration, 5)

    for (const output of [target, repeated]) {
      const audio = await packets(output.blob(), 'audio')

      expect(audio).toHaveLength(9)

      for (let index = 0; index < audio.length; index++) {
        const frame = audio[index]!

        expect(frame.timestamp).toBeCloseTo(
          Math.floor(index / 3) * segmentDuration +
            ((index % 3) * 1024) / 48_000,
          5,
        )
        expect(frame.decodeDuration).toBeCloseTo(
          index % 3 === 2 ? segmentDuration - 2048 / 48_000 : 1024 / 48_000,
          5,
        )
      }
    }
  },
)

test('keeps laced AAC frames contiguous before a short final BlockDuration', async () => {
  const [sample] = await packets(await fixture('progressive.mkv'), 'audio')
  const input = aacMatroska(
    [],
    element(
      '1f43b675',
      element('e7', Buffer.of(0)),
      element(
        'a0',
        element(
          'a1',
          Buffer.of(0x81, 0, 0, 0x04, 2),
          ...Array<Uint8Array>(3).fill(sample!.data),
        ),
        element('9b', Buffer.of(47)),
      ),
    ),
  )
  const target = memoryTarget()
  const result = await remuxMedia(input, {
    storage: await diskStorage(),
    writable: target.writable,
  })
  const audio = await packets(target.blob(), 'audio')

  expect(result.duration).toBeCloseTo(0.047, 5)
  expect(audio).toHaveLength(3)
  expect(audio[1]!.timestamp).toBeCloseTo(1024 / 48_000, 5)
  expect(audio[2]!.timestamp).toBeCloseTo(2048 / 48_000, 5)
  expect(audio[2]!.duration).toBeCloseTo(0.047 - 2048 / 48_000, 5)
})

test.each([
  { duration: 0, laced: false, code: 'UNSUPPORTED_MEDIA_FEATURE' },
  { duration: 20, laced: true, code: 'INVALID_INPUT' },
])(
  'rejects an unrepresentable $duration ms MKV AAC block before writing',
  async ({ duration, laced, code }) => {
    const input = aacMatroska(
      [],
      element(
        '1f43b675',
        element('e7', Buffer.of(0)),
        element(
          'a0',
          element(
            'a1',
            laced
              ? Buffer.of(0x81, 0, 0, 0x04, 1, 1, 2)
              : Buffer.of(0x81, 0, 0, 0, 1),
          ),
          element('9b', Buffer.of(duration)),
        ),
      ),
    )
    const target = memoryTarget()

    await expect(
      remuxMedia(input, {
        storage: await diskStorage(),
        writable: target.writable,
      }),
    ).rejects.toMatchObject({ code })
    expect(target.state.writes).toStrictEqual([])
  },
)

test.each([0, 1])(
  'rejects MKV AAC shortened to %i microseconds by the next PTS',
  async interval => {
    const scale = Buffer.alloc(8)

    scale.writeDoubleBE(0.001)
    const input = aacMatroska(
      [element('23314f', scale)],
      element(
        '1f43b675',
        element('e7', Buffer.of(0)),
        element('a3', Buffer.of(0x81, 0, 0, 0x80, 1)),
        element('a3', Buffer.of(0x81, 0, interval, 0x80, 2)),
      ),
    )
    const target = memoryTarget()

    await expect(
      remuxMedia(input, {
        storage: await diskStorage(),
        writable: target.writable,
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_FEATURE' })
    expect(target.state.writes).toStrictEqual([])
  },
)

test.each(['all', 'first-video-with-optional-audio'] as const)(
  'selects disabled MKV audio according to the %s policy',
  async tracks => {
    const bytes = Buffer.from(
      await (await fixture('progressive.mkv')).arrayBuffer(),
    )
    // Replace the audio FlagDefault (0) with FlagEnabled (0).
    const flag = bytes.indexOf(Buffer.from('8881008685415f414143', 'hex'))

    expect(flag).toBeGreaterThan(0)
    bytes[flag] = 0xb9
    const target = memoryTarget()

    await remuxMedia(new Blob([bytes]), {
      tracks,
      storage: await diskStorage(),
      writable: target.writable,
    })
    expect(await packets(target.blob(), 'audio')).toHaveLength(
      tracks === 'all' ? 0 : 62,
    )
  },
)

test('rejects an MKV AAC duration that rounds down to zero audio ticks', async () => {
  const scale = Buffer.alloc(8)

  scale.writeDoubleBE(0.001)
  const input = aacMatroska(
    [element('23314f', scale)],
    element(
      '1f43b675',
      element('e7', Buffer.of(0)),
      element(
        'a0',
        element('a1', Buffer.of(0x81, 0, 0, 0, 1)),
        element('9b', Buffer.of(1)),
      ),
    ),
  )
  const target = memoryTarget()

  await expect(
    remuxMedia(input, {
      storage: await diskStorage(),
      writable: target.writable,
    }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_FEATURE' })
  expect(target.state.writes).toStrictEqual([])
})

test('rejects a selected Invisible MKV SimpleBlock but allows audio extraction', async () => {
  const source = await fixture('progressive.mkv')
  const video = await packets(source, 'video')
  const bytes = Buffer.from(await source.arrayBuffer())
  const flags = bytes.indexOf(video[3]!.data) - 1

  expect(flags).toBeGreaterThan(0)
  expect(bytes[flags]).toBe(0)
  bytes[flags] = 0x08
  const input = new Blob([bytes])
  const target = memoryTarget()

  await expect(
    remuxMedia(input, {
      writable: target.writable,
      storage: await diskStorage(),
    }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_FEATURE' })
  expect(target.state.writes).toStrictEqual([])
  expect(target.writable.locked).toBe(false)

  await remuxMedia(input, {
    tracks: 'audio',
    storage: await diskStorage(),
    writable: target.writable,
  })
  expect(await packets(target.blob(), 'audio')).toHaveLength(62)
})

test('rejects an Invisible Block in an MKV BlockGroup before writing', async () => {
  const input = aacMatroska(
    [],
    element(
      '1f43b675',
      element('e7', Buffer.of(0)),
      element('a0', element('a1', Buffer.of(0x81, 0, 0, 0x08, 1))),
    ),
  )
  const target = memoryTarget()

  await expect(
    remuxMedia(input, {
      writable: target.writable,
      storage: await diskStorage(),
    }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_FEATURE' })
  expect(target.state.writes).toStrictEqual([])
  expect(target.writable.locked).toBe(false)
})

test('copies MKV container colour into nclx and rejects incompatible ranges', async () => {
  const input = await fixture('bt709-full-range.mkv')
  const output = memoryTarget()

  await remuxMedia(input, {
    storage: await diskStorage(),
    writable: output.writable,
  })
  const media = await openMediaInput(output.blob())

  try {
    expect(
      media.tracks.find(track => track.kind === 'video')
        ?.containerColorInformation,
    ).toStrictEqual({
      primaries: 1,
      transfer: 1,
      matrix: 1,
      fullRange: true,
    })
  } finally {
    media.dispose()
  }

  const limited = Buffer.from(await input.arrayBuffer())
  const range = limited.indexOf(Buffer.from('55b98102', 'hex'))

  expect(range).toBeGreaterThan(0)
  limited[range + 3] = 1
  const target = memoryTarget()

  await expect(
    concatMedia([input, new Blob([limited])], {
      storage: await diskStorage(),
      writable: target.writable,
    }),
  ).rejects.toMatchObject({ code: 'INCOMPATIBLE_SEGMENTS' })
  expect(target.state.writes).toStrictEqual([])
})

test.each([
  { name: 'Xiph', flags: 0x02 },
  { name: 'fixed', flags: 0x04 },
  { name: 'EBML', flags: 0x06 },
  { name: 'EBML with an eight-byte difference', flags: 0x06, wide: true },
])(
  'splits $name AAC laces in an unknown-size MKV cluster',
  async ({ flags, wide }) => {
    const source = await fixture('progressive.mkv')
    const original = (await packets(source, 'audio'))
      .slice(0, 3)
      .map(packet => packet.data)
    const frames =
      flags === 0x04
        ? Array<Uint8Array>(3).fill(original[0]!)
        : wide
          ? [original[1]!, original[2]!, original[0]!]
          : original
    let sizes = Buffer.alloc(0)

    if (flags === 0x02) {
      sizes = Buffer.from([frames[0]!.length, 255, frames[1]!.length - 255])
    } else if (flags === 0x06) {
      const firstSize = 0x4000 | frames[0]!.length
      const difference = frames[1]!.length - frames[0]!.length

      sizes = Buffer.alloc(wide ? 10 : 4)
      sizes.writeUInt16BE(firstSize)

      if (wide) {
        const marker = 1n << 56n
        const bias = (1n << 55n) - 1n

        sizes.writeBigUInt64BE(marker + bias + BigInt(difference), 2)
      } else {
        sizes.writeUInt16BE(0x4000 | (8191 + difference), 2)
      }
    }

    const cluster = Buffer.concat([
      // Eight-byte unknown size, terminated by the following Cluster ID.
      Buffer.from('1f43b67501ffffffffffffff', 'hex'),
      element('e7', Buffer.of(0)),
      element(
        'a0',
        element('a1', Buffer.of(0x81, 0, 0, flags, 2), sizes, ...frames),
        element('9b', Buffer.of(64)),
      ),
    ])
    const nextCluster = element(
      '1f43b675',
      element('e7', Buffer.of(64)),
      element('a3', Buffer.of(0x81, 0, 0, 0x80), original[0]!),
    )
    const input = aacMatroska([], cluster, nextCluster)
    const target = memoryTarget()

    await remuxMedia(input, {
      tracks: 'audio',
      writable: target.writable,
      storage: await diskStorage(),
    })
    const output = await packets(target.blob(), 'audio')

    expect(output.map(packet => packet.data)).toStrictEqual([
      ...frames,
      original[0]!,
    ])

    for (const [index, packet] of output.entries()) {
      expect(packet.timestamp).toBeCloseTo((index * 1024) / 48_000, 5)
    }
  },
)

test.each([
  { name: 'with only one frame', count: 1, allowLacing: true },
  { name: 'on an unlaced track', count: 2, allowLacing: false },
])(
  'rejects an MKV lace $name before writing output',
  async ({ count, allowLacing }) => {
    const [sample] = await packets(await fixture('progressive.mkv'), 'audio')
    const input = aacMatroska(
      allowLacing ? [] : [element('9c', Buffer.of(0))],
      element(
        '1f43b675',
        element('e7', Buffer.of(0)),
        element(
          'a3',
          Buffer.of(0x81, 0, 0, 0x84, count - 1),
          ...Array<Uint8Array>(count).fill(sample!.data),
        ),
      ),
    )
    const target = memoryTarget()

    await expect(
      remuxMedia(input, {
        writable: target.writable,
        storage: await diskStorage(),
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringMatching(/lac/iu),
    })
    expect(target.state.writes).toStrictEqual([])
    expect(target.writable.locked).toBe(false)
  },
)

test('rejects a truncated MKV before writing output', async () => {
  const source = await fixture('progressive.mkv')
  const target = memoryTarget()

  await expect(
    remuxMedia(source.slice(0, -1), {
      storage: await diskStorage(),
      writable: target.writable,
    }),
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(target.state.writes).toStrictEqual([])
})

test('ignores the unsupported codec of a discarded MKV track', async () => {
  const source = await fixture('progressive.mkv')
  const bytes = Buffer.from(await source.arrayBuffer())
  const offset = bytes.indexOf('A_AAC')

  expect(offset).toBeGreaterThan(0)
  bytes.write('A_AC3', offset, 'ascii')
  const input = new Blob([bytes])
  const unsupported = memoryTarget()

  await expect(
    remuxMedia(input, {
      writable: unsupported.writable,
      storage: await diskStorage(),
    }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_CODEC' })
  expect(unsupported.state.writes).toStrictEqual([])

  const target = memoryTarget()

  await remuxMedia(input, {
    tracks: 'video',
    storage: await diskStorage(),
    writable: target.writable,
  })
  expect(await packets(target.blob(), 'video')).toHaveLength(48)
  expect(await packets(target.blob(), 'audio')).toStrictEqual([])
})
