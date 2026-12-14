import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createDiskFragmentSamples } from '../../src/storage/fragmentSamples'
import type { FragmentSample } from '../../src/types'
import { temporaryFragmentSamples } from '../helpers/fragmentSamples'

function sample(
  timestamp: number,
  size = 1,
): Omit<FragmentSample, 'mediaOffset'> {
  return {
    timestamp,
    decodeTimestamp: timestamp,
    duration: 1 / 24,
    size,
    type: 'delta',
    timescaleUnitsToNextSample: 2400,
  }
}

test('captures inherited descriptor fields once when appending and updating samples', async () => {
  const { store } = memoryFiles()
  let reads = 0

  class Descriptor implements FragmentSample {
    timestamp = 0
    decodeTimestamp = 0
    duration = 1 / 24
    type = 'delta' as const
    timescaleUnitsToNextSample = 2400
    mediaOffset = 0

    get size() {
      reads++

      return 1
    }
  }

  try {
    const descriptor = new Descriptor()
    const id = await store.append(1, descriptor, Uint8Array.of(42))

    assert.equal(id, 0)
    assert.equal(reads, 1)
    assert.deepEqual(await store.get(1, id), { ...sample(0), mediaOffset: 0 })
    descriptor.timestamp = 1
    await store.set(1, id, descriptor)
    assert.equal(reads, 2)
    assert.equal((await store.get(1, id)).timestamp, 1)
    assert.deepEqual(await store.readMedia(1, 0, 1), Uint8Array.of(42))
  } finally {
    await store.dispose()
  }
})

test('updates paged records after eviction and compacts released prefixes with queued tails', async () => {
  const temporary = await temporaryFragmentSamples()
  const { store } = temporary

  try {
    for (let at = 0; at < 5003; at++) {
      assert.equal(
        await store.append(1, sample(at), Uint8Array.of(at % 251)),
        at,
      )
    }

    for (const id of [5002, 0, 4096, 1023, 1024, 3000]) {
      const row = await store.get(1, id)

      assert.equal(row.timestamp, id)
      await store.set(1, id, {
        ...row,
        decodeTimestamp: id - 0.25,
        timescaleUnitsToNextSample: 17,
      })
    }

    assert.equal((await store.get(1, 5002)).timescaleUnitsToNextSample, 17)
    await store.release(1, 4001)
    await store.set(1, 0, { ...sample(0), mediaOffset: 0 })
    assert.equal((await store.get(1, 4096)).decodeTimestamp, 4095.75)
    assert.deepEqual(
      await store.readMedia(1, 4001, 1002),
      Uint8Array.from({ length: 1002 }, (_, at) => (at + 4001) % 251),
    )
    assert.equal(
      await store.append(1, sample(6000, 3), Uint8Array.of(7, 8, 9)),
      5003,
    )
    assert.deepEqual(await store.readMedia(1, 5003, 3), Uint8Array.of(7, 8, 9))
    await store.release(1, 5004)
    assert.equal(await store.append(1, sample(7000), Uint8Array.of(10)), 5004)
    assert.equal((await store.get(1, 5004)).mediaOffset, 5006)
    assert.deepEqual(await store.readMedia(1, 5006, 1), Uint8Array.of(10))
  } finally {
    await temporary.dispose()
  }
})

test.each([{ mediaOffset: 1 }, { size: 2 }])(
  'rejects a descriptor update that moves or resizes its payload (%j)',
  async update => {
    const temporary = await temporaryFragmentSamples()
    const { store } = temporary

    try {
      const id = await store.append(1, sample(0), Uint8Array.of(10))

      await store.append(1, sample(1), Uint8Array.of(20))
      const row = await store.get(1, id)

      await assert.rejects(store.set(1, id, { ...row, ...update }), RangeError)
    } finally {
      await temporary.dispose()
    }
  },
)

test.each([1, 4096, 4097, 10_003])(
  'sorts %s GOP timestamps using bounded runs with ties and fractional times',
  async count => {
    const temporary = await temporaryFragmentSamples()
    const { store } = temporary

    try {
      for (let at = 0; at < 13; at++) {
        await store.append(1, sample(9999), Uint8Array.of(1))
      }

      const expected = []

      for (let at = 0; at < count; at++) {
        const timestamp = (Math.floor((count - at) / 7) - 500) / 24

        expected.push(timestamp)
        await store.append(1, sample(timestamp), Uint8Array.of(2))
      }

      await store.sort(1, 13, count)
      expected.sort((left, right) => left - right)

      for (let at = 0; at < count; at++) {
        assert.equal(await store.sorted(1, at), expected[at])
      }

      // Sorting must not reorder the descriptors in decode order.
      assert.equal(
        (await store.get(1, 13)).timestamp,
        (Math.floor(count / 7) - 500) / 24,
      )
      await store.sort(1, 13, 1)
      assert.equal(await store.sorted(1, 0), (await store.get(1, 13)).timestamp)
    } finally {
      await temporary.dispose()
    }
  },
)

test('merges alternating timestamps across refills of both input pages', async () => {
  const temporary = await temporaryFragmentSamples()
  const { store } = temporary
  const half = 16_384
  const payload = Uint8Array.of(1)

  try {
    // The last merge alternates even and odd timestamps from two-page runs.
    for (const parity of [0, 1]) {
      for (let index = 0; index < half; index++) {
        await store.append(1, sample(index * 2 + parity), payload)
      }
    }

    await store.sort(1, 0, half * 2)

    for (let index = 0; index < half * 2; index++) {
      assert.equal(await store.sorted(1, index), index)
    }
  } finally {
    await temporary.dispose()
  }
})

function memoryFiles(failOpenKind?: string) {
  const files: {
    kind: string
    bytes: Uint8Array<ArrayBuffer>
    closed: number
    bytesWritten: number
  }[] = []
  let fail: 'read' | 'write' | 'truncate' | 'close' | undefined
  const failure = new DOMException('disk unavailable', 'QuotaExceededError')
  const store = createDiskFragmentSamples(async (_track, kind) => {
    if (kind === failOpenKind) {
      throw failure
    }

    const file = { kind, bytes: new Uint8Array(0), closed: 0, bytesWritten: 0 }

    files.push(file)

    return {
      async read(data, position) {
        assert.equal(file.closed, 0, 'must not use a closed file')

        if (fail === 'read') {
          throw failure
        }

        const count = Math.min(197, data.length, file.bytes.length - position)

        if (count > 0) {
          data.set(file.bytes.subarray(position, position + count))
        }

        return count
      },
      async write(data, position) {
        assert.equal(file.closed, 0, 'must not use a closed file')

        if (fail === 'write') {
          throw failure
        }

        const count = Math.min(211, data.length)

        if (position + count > file.bytes.length) {
          const bytes = new Uint8Array(position + count)

          bytes.set(file.bytes)
          file.bytes = bytes
        }

        file.bytes.set(data.subarray(0, count), position)
        file.bytesWritten += count

        return count
      },
      async truncate(length) {
        assert.equal(file.closed, 0, 'must not use a closed file')

        if (fail === 'truncate') {
          throw failure
        }

        const bytes = new Uint8Array(length)

        bytes.set(file.bytes.subarray(0, length))
        file.bytes = bytes
      },
      async close() {
        file.closed++

        if (fail === 'close') {
          throw failure
        }
      },
    }
  })

  return {
    store,
    files,
    failure,
    fail(operation: typeof fail) {
      fail = operation
    },
  }
}

test('keeps short fragments and their queued samples in memory across releases', async () => {
  const { store, files } = memoryFiles()

  try {
    for (let index = 0; index < 4; index++) {
      await store.append(1, sample(index), Uint8Array.of(index))
    }

    const first = await store.readMedia(1, 0, 3)

    first.fill(255)
    assert.deepEqual(await store.readMedia(1, 0, 3), Uint8Array.of(0, 1, 2))
    await store.release(1, 3)
    assert.deepEqual(await store.get(1, 3), { ...sample(3), mediaOffset: 3 })
    assert.equal(await store.append(1, sample(4), Uint8Array.of(4)), 4)
    assert.deepEqual(await store.readMedia(1, 3, 2), Uint8Array.of(3, 4))
    await store.release(1, 5)
    assert.ok(files.every(file => file.bytesWritten === 0))
  } finally {
    await store.dispose()
  }
})

test('reads across the file and buffered tail before and after prefix compaction', async () => {
  const { store, files } = memoryFiles()
  const data = Uint8Array.from({ length: 65_543 }, (_, index) => index % 251)

  try {
    await store.append(1, sample(0, 60_000), data.subarray(0, 60_000))
    await store.append(1, sample(1, 5540), data.subarray(60_000, 65_540))
    await store.append(1, sample(2, 3), data.subarray(65_540))
    const media = files.find(file => file.kind === 'media')!

    assert.deepEqual(
      await store.readMedia(1, 65_533, 10),
      data.subarray(65_533),
    )
    assert.equal(media.bytesWritten, 65_536)
    await store.release(1, 1)
    assert.equal(media.bytes.length, 5536)
    assert.deepEqual(
      await store.readMedia(1, 60_000, 5543),
      data.subarray(60_000),
    )
    await store.release(1, 2)
    assert.equal(media.bytes.length, 0)
    assert.deepEqual(await store.readMedia(1, 65_543, 0), new Uint8Array())
    await store.append(1, sample(3, 65_536), data.subarray(0, 65_536))
    assert.equal((await store.get(1, 3)).mediaOffset, 65_543)
    assert.deepEqual(await store.readMedia(1, 65_540, 3), data.subarray(65_540))
    assert.deepEqual(
      await store.readMedia(1, 65_543, 65_536),
      data.subarray(0, 65_536),
    )
  } finally {
    await store.dispose()
  }
})

test('releases a queued tail with linear write traffic and preserves logical offsets', async () => {
  const { store, files } = memoryFiles()
  const count = 128
  const sampleSize = 1024
  const payloadBytes = count * sampleSize

  try {
    for (let index = 0; index < count; index++) {
      const payload = new Uint8Array(sampleSize).fill(index)

      await store.append(1, sample(index, payload.length), payload)
    }

    for (let index = 0; index < count; index++) {
      const offset = index * sampleSize

      assert.equal((await store.get(1, index)).mediaOffset, offset)
      assert.equal((await store.readMedia(1, offset, 1))[0], index)
      await store.release(1, index + 1)
    }

    const media = files.find(file => file.kind === 'media')!

    assert.equal(media.bytes.length, 0)
    assert.ok(media.bytesWritten <= 2 * payloadBytes)
    const records = files.find(file => file.kind === 'records')!

    assert.equal(records.bytes.length, 0)
    assert.ok(records.bytesWritten <= 2 * count * 56)
  } finally {
    await store.dispose()
  }
})

test('retries partial positional I/O across media pages and sorts independent tracks', async () => {
  const { store, files } = memoryFiles()

  try {
    const bytes = Uint8Array.from({ length: 65_539 }, (_, at) => at % 251)

    await store.append(1, sample(7, bytes.length), bytes)
    await store.append(2, sample(3), Uint8Array.of(4))
    await store.sort(1, 0, 1)
    await store.sort(2, 0, 1)
    assert.equal(await store.sorted(1, 0), 7)
    assert.equal(await store.sorted(2, 0), 3)
    assert.deepEqual(
      await store.readMedia(1, 0, 65_536),
      bytes.subarray(0, 65_536),
    )
    assert.deepEqual(
      await store.readMedia(1, 65_536, 3),
      bytes.subarray(65_536),
    )
    await store.release(1, 1)
    assert.deepEqual(await store.readMedia(2, 0, 1), Uint8Array.of(4))
  } finally {
    await store.dispose()
  }

  assert.equal(files.length, 4)
  assert.ok(files.every(file => file.closed === 1))
})

test.each(['read', 'write', 'truncate'] as const)(
  'preserves positional %s failures and closes all files',
  async operation => {
    const backing = memoryFiles()

    // Fill a page so read and truncate failures exercise the backing file.
    await backing.store.append(1, sample(0, 65_536), new Uint8Array(65_536))
    backing.fail(operation)
    let pending: Promise<unknown>

    if (operation === 'read') {
      pending = backing.store.readMedia(1, 0, 1)
    } else if (operation === 'write') {
      pending = backing.store.append(
        1,
        sample(1, 65_536),
        new Uint8Array(65_536),
      )
    } else {
      pending = backing.store.release(1, 1)
    }

    await assert.rejects(pending, error => error === backing.failure)
    await assert.rejects(
      backing.store.get(1, 0),
      error => error === backing.failure,
    )
    await backing.store.dispose()
    assert.ok(backing.files.every(file => file.closed === 1))
  },
)

test('reports close failure after attempting all files and remains disposed', async () => {
  const backing = memoryFiles()

  await backing.store.append(1, sample(0), Uint8Array.of(1))
  backing.fail('close')
  await assert.rejects(
    backing.store.dispose(),
    error => error === backing.failure,
  )
  assert.ok(backing.files.every(file => file.closed === 1))
  await assert.rejects(backing.store.get(1, 0), { name: 'InvalidStateError' })
})

test('rejects oversized media reads and invalid record fields', async () => {
  for (const operation of ['read', 'field', 'reference'] as const) {
    const backing = memoryFiles()

    await backing.store.append(1, sample(0), Uint8Array.of(1))

    try {
      if (operation === 'read') {
        await assert.rejects(backing.store.readMedia(1, 0, 65_537), RangeError)
      }

      if (operation === 'field') {
        await assert.rejects(
          backing.store.append(1, sample(Number.NaN), Uint8Array.of(1)),
          RangeError,
        )
      }

      if (operation === 'reference') {
        await assert.rejects(backing.store.get(1, 1), RangeError)
      }
    } finally {
      await backing.store.dispose()
    }
  }
})

test.each([-1, -0.5, -Infinity])(
  'rejects invalid sample update ID %s',
  async id => {
    const { store } = memoryFiles()

    try {
      await assert.rejects(
        store.set(1, id, { ...sample(0), mediaOffset: 0 }),
        RangeError,
      )
    } finally {
      await store.dispose()
    }
  },
)

test('rejects an invalid sort start before opening scratch files', async () => {
  const { store, files } = memoryFiles()

  try {
    await store.append(1, sample(0), Uint8Array.of(1))
    await assert.rejects(
      store.sort(1, Number.NaN, 4097),
      /Invalid gop storage range/u,
    )
    assert.equal(files.length, 2)
  } finally {
    await store.dispose()
  }
})

test('closes partially opened tracks without masking the original open error', async () => {
  const failure = new Error('open failed')
  let opened = 0
  let closed = 0
  const store = createDiskFragmentSamples(async () => {
    if (++opened === 2) {
      throw failure
    }

    return {
      async read(data) {
        return data.length
      },
      async write(data) {
        return data.length
      },
      async truncate() {},
      async close() {
        closed++
      },
    }
  })

  await assert.rejects(
    store.append(1, sample(0), Uint8Array.of(1)),
    error => error === failure,
  )
  assert.equal(closed, 1)
  await store.dispose()
  assert.equal(closed, 1)
})

test('rejects non-progressing writes and truncated sample-media reads', async () => {
  for (const writing of [true, false]) {
    const store = createDiskFragmentSamples(async () => ({
      async read() {
        return 0
      },
      async write(data) {
        return writing ? 0 : data.length
      },
      async truncate() {},
      async close() {},
    }))

    try {
      if (writing) {
        await assert.rejects(
          store.append(1, sample(0, 65_536), new Uint8Array(65_536)),
          RangeError,
        )
      } else {
        await store.append(1, sample(0, 65_536), new Uint8Array(65_536))
        await assert.rejects(store.readMedia(1, 0, 1), RangeError)
      }
    } finally {
      await store.dispose()
    }
  }
})

test.each([4096, 4097])(
  'opens sort files only for external sorting of %s timestamps',
  async count => {
    const { store, files } = memoryFiles()

    try {
      for (let index = 0; index < count; index++) {
        await store.append(1, sample(count - index), Uint8Array.of(1))
      }

      assert.deepEqual(
        files.map(file => file.kind),
        ['records', 'media'],
      )
      await store.sort(1, 0, count)
      assert.equal(files.length, count === 4096 ? 2 : 4)

      for (let index = 0; index < count; index++) {
        assert.equal(await store.sorted(1, index), index + 1)
      }

      await store.release(1, count)
      assert.ok(files.every(file => file.bytes.length === 0))
    } finally {
      await store.dispose()
      await store.dispose()
    }

    assert.ok(files.every(file => file.closed === 1))
  },
)

test('reuses live sort files across external, memory and released ranges without stale results', async () => {
  const { store, files } = memoryFiles()

  try {
    for (let index = 0; index < 8200; index++) {
      await store.append(1, sample(8200 - index), Uint8Array.of(1))
    }

    for (const [start, count] of [
      [0, 8200],
      [0, 4097],
      [10, 3],
      [1, 4097],
    ] as const) {
      await store.sort(1, start, count)

      for (let index = 0; index < count; index++) {
        assert.equal(await store.sorted(1, index), 8201 - start - count + index)
      }
    }

    await store.release(1, 4100)
    await store.sort(1, 4100, 4100)

    for (let index = 0; index < 4100; index++) {
      assert.equal(await store.sorted(1, index), index + 1)
    }

    assert.equal(files.length, 4)
    assert.ok(files.every(file => file.closed === 0))
  } finally {
    await store.dispose()
  }

  assert.ok(files.every(file => file.closed === 1))
})

test('closes the first sort file if opening the second fails, without closing it twice', async () => {
  const { store, files, failure } = memoryFiles('sort-b')

  for (let index = 0; index < 4097; index++) {
    await store.append(1, sample(index), Uint8Array.of(1))
  }

  await assert.rejects(store.sort(1, 0, 4097), error => error === failure)
  assert.equal(files.length, 3)
  assert.equal(files[2]?.closed, 1)
  await assert.rejects(store.sort(1, 0, 1), error => error === failure)
  await store.dispose()
  await store.dispose()
  assert.ok(files.every(file => file.closed === 1))
})
