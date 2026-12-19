import assert from 'node:assert/strict'
import { expect, test } from 'vitest'
import { remuxMedia } from '../../src'
import { openMediaInput } from '../../src/core/input/openMediaInput'
import { diskStorage, fixture, memoryTarget, packets } from '../helpers/media'
import { boxPayloads } from '../helpers/mp4Boxes'

test.each([
  ['esds header', 3, 7],
  ['esds extent', 3, 96],
  ['esds box', 3, 46],
  ['ES descriptor', 16, 30],
  ['decoder configuration', 24, 22],
  ['decoder-specific data', 42, 6],
  ['AAC configuration', 42, 1],
  ['unterminated size', 24, 0x97],
  ['descriptor tag', 38, 0x06],
] as const)(
  'rejects malformed %s only on the selected audio track',
  async (_name, offset, value) => {
    const source = await fixture('progressive.mp4')
    const bytes = Buffer.from(await source.arrayBuffer())
    const start = bytes.indexOf('esds') - 4

    expect(start).toBeGreaterThan(0)
    expect(bytes.readUInt32BE(start)).toBe(54)
    bytes[start + offset] = value

    if (offset === 3 && value === 46) {
      // Replace the end of the AAC configuration and the SL descriptor.
      bytes.writeUInt32BE(8, start + value)
      bytes.write('free', start + value + 4, 'ascii')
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
      tracks: 'video',
      storage: await diskStorage(),
      writable: target.writable,
    })
    expect(await packets(target.blob(), 'video')).toStrictEqual(
      await packets(source, 'video'),
    )
  },
)

test.each([
  [0x40, 'INVALID_INPUT'],
  [0x67, 'UNSUPPORTED_MEDIA_FEATURE'],
] as const)(
  'rejects AAC object type indication %i without an AudioSpecificConfig before writing',
  async (type, code) => {
    const source = await fixture('progressive.mp4')
    const bytes = Buffer.from(await source.arrayBuffer())
    const start = bytes.indexOf('esds') - 4

    expect(bytes.readUInt32BE(start)).toBe(54)
    // Drop the ten-byte DecoderSpecificInfo, then move SLConfig next to
    // DecoderConfig and keep the following box offsets with a free box.
    bytes.writeUInt32BE(44, start)
    bytes[start + 16] = 27
    bytes[start + 24] = 13
    bytes[start + 25] = type
    bytes.copy(bytes, start + 38, start + 48, start + 54)
    bytes.writeUInt32BE(10, start + 44)
    bytes.write('free', start + 48, 'ascii')
    const target = memoryTarget()

    await expect(
      remuxMedia(new Blob([bytes]), {
        storage: await diskStorage(),
        writable: target.writable,
      }),
    ).rejects.toMatchObject({ code })
    expect(target.state).toStrictEqual({
      writes: [],
      isClosed: false,
      isAborted: false,
    })
    expect(target.writable.locked).toBe(false)
  },
)

test('copies AC-3 and H.264 packets with their configuration and shared timing', async () => {
  const source = await fixture('progressive-ac3.mp4')
  const target = memoryTarget()

  await remuxMedia(source, {
    storage: await diskStorage(),
    writable: target.writable,
  })

  const output = target.blob()
  const bytes = Buffer.from(await output.arrayBuffer())

  for (const offset of [bytes.indexOf('mdhd'), bytes.lastIndexOf('mdhd')]) {
    expect(offset).toBeGreaterThan(0)
    const duration =
      bytes[offset + 4] === 1
        ? bytes.readBigUInt64BE(offset + 28)
        : BigInt(bytes.readUInt32BE(offset + 20))

    expect(duration).toBe(0n)
  }

  const input = await openMediaInput(output)

  try {
    expect(input.tracks.find(track => track.kind === 'audio')).toMatchObject({
      codec: 'ac3',
      config: {
        codec: 'ac-3',
        sampleRate: 48_000,
        numberOfChannels: 6,
        description: Uint8Array.of(0x10, 0x3d, 0xc0),
      },
    })
  } finally {
    input.dispose()
  }

  for (const kind of ['video', 'audio'] as const) {
    const expected = await packets(source, kind)
    const actual = await packets(output, kind)

    expect(actual.map(packet => packet.data)).toStrictEqual(
      expected.map(packet => packet.data),
    )
    expect(actual[0]!.timestamp).toBeCloseTo(
      kind === 'audio' ? 9344 / 48_000 : 0,
      5,
    )

    for (const [index, packet] of actual.entries()) {
      expect(packet.timestamp).toBeCloseTo(expected[index]!.timestamp, 5)
      expect(packet.duration).toBeCloseTo(expected[index]!.duration, 5)
    }
  }
})

test.each(['missing', 'invalid'] as const)(
  'rejects a selected AC-3 track with %s dac3 before writing',
  async mutation => {
    const blob = await fixture('progressive-ac3.mp4')
    const bytes = Buffer.from(await blob.arrayBuffer())
    const dac3 = bytes.indexOf('dac3')

    expect(dac3).toBeGreaterThan(0)

    if (mutation === 'missing') {
      bytes.write('free', dac3, 'ascii')
    } else {
      // fscod = 3 is reserved.
      bytes[dac3 + 4] = bytes[dac3 + 4]! | 0xc0
    }

    const input = new Blob([bytes])
    const target = memoryTarget()

    await expect(
      remuxMedia(input, {
        storage: await diskStorage(),
        writable: target.writable,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('dac3'),
    })
    expect(target.state.writes).toStrictEqual([])

    const videoOnly = memoryTarget()

    await remuxMedia(input, {
      tracks: 'video',
      storage: await diskStorage(),
      writable: videoOnly.writable,
    })
    expect(videoOnly.state.isClosed).toBe(true)
  },
)

test('signals one packet of AAC seek pre-roll in each applicable fragment', async () => {
  const input = await fixture('fractional-av.mp4')
  const target = memoryTarget()

  await remuxMedia(input, {
    tracks: 'audio',
    storage: await diskStorage(),
    writable: target.writable,
  })
  const output = target.blob()
  const moofs = boxPayloads(Buffer.from(await output.arrayBuffer()), 'moof')

  expect(moofs.length).toBeGreaterThan(1)

  for (const [index, moof] of moofs.entries()) {
    const [traf] = boxPayloads(moof, 'traf')

    assert.ok(traf)
    const [run] = boxPayloads(traf, 'trun')
    const [description] = boxPayloads(traf, 'sgpd')
    const [mapping] = boxPayloads(traf, 'sbgp')

    assert.ok(run && description && mapping)
    const count = run.readUInt32BE(4)

    expect(description.readUInt8(0)).toBe(1)
    expect(description.toString('ascii', 4, 8)).toBe('roll')
    expect(description.readUInt32BE(8)).toBe(2)
    expect(description.readUInt32BE(12)).toBe(1)
    expect(description.readInt16BE(16)).toBe(-1)
    expect(mapping.toString('ascii', 4, 8)).toBe('roll')
    const entries = Array.from({ length: mapping.readUInt32BE(8) }, (_, at) => [
      mapping.readUInt32BE(12 + 8 * at),
      mapping.readUInt32BE(16 + 8 * at),
    ])

    expect(entries).toStrictEqual(
      index === 0
        ? [
            [1, 0],
            [count - 1, 0x1_00_01],
          ]
        : [[count, 0x1_00_01]],
    )
  }

  expect(
    (await packets(output, 'audio')).map(packet => packet.data),
  ).toStrictEqual(
    (await packets(input, 'audio', { applyAudioEdit: true })).map(
      packet => packet.data,
    ),
  )
})

async function withAacDescription(hex: string) {
  const source = await fixture('progressive.mp4')
  const bytes = Buffer.from(await source.arrayBuffer())
  const start = bytes.indexOf('esds') - 4
  const description = Buffer.from(hex, 'hex')

  expect(start).toBeGreaterThan(0)
  expect(bytes[start + 42]).toBe(5)
  expect(description.length).toBeLessThanOrEqual(5)
  bytes[start + 42] = description.length
  description.copy(bytes, start + 43)

  return new Blob([bytes])
}

test.each([
  ['truncated explicit frequency', '1781'],
  ['zero-padded explicit frequency', '1780'],
  ['zero frequency', '1780000008'],
  ['reserved frequency index 13', '1688'],
  ['reserved frequency index 14', '1708'],
  ['truncated escaped object type', 'f800'],
  ['truncated explicit SBR', '2b92'],
  ['truncated core coder delay', '118a'],
  ['truncated extension flag', '1189'],
  ['truncated program configuration', '1180'],
  ['truncated implicit SBR frequency', '118856e5f8'],
  ['reserved implicit SBR frequency', '118856e5e8'],
])('rejects AAC %s only when audio is selected', async (_name, hex) => {
  const input = await withAacDescription(hex)
  const target = memoryTarget()

  await expect(
    remuxMedia(input, {
      tracks: 'audio',
      storage: await diskStorage(),
      writable: target.writable,
    }),
  ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  expect(target.state).toStrictEqual({
    writes: [],
    isClosed: false,
    isAborted: false,
  })

  await remuxMedia(input, {
    tracks: 'video',
    storage: await diskStorage(),
    writable: target.writable,
  })
  expect(target.state.isClosed).toBe(true)
})

test.each([
  ['explicit frequency', '17805dc008', 48_000],
  ['explicit SBR', '2b09880000', 48_000],
  ['implicit SBR', '118856e580', 96_000],
] as const)(
  'reads AAC %s from a complete configuration',
  async (_name, hex, sampleRate) => {
    const input = await openMediaInput(
      await withAacDescription(hex),
      undefined,
      'audio',
    )

    try {
      expect(input.tracks[0]).toMatchObject({
        codec: 'aac',
        config: { sampleRate, numberOfChannels: 1 },
      })
    } finally {
      input.dispose()
    }
  },
)
