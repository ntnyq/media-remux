/* oxlint-disable no-await-in-loop -- Paged I/O and merge cursors advance sequentially with bounded memory. */

import { isInteger, isUndefined } from '@ntnyq/utils'
import {
  FRAGMENT_SAMPLE_FILE_KIND,
  PACKET_TYPE,
  FRAGMENT_SAMPLE_RECORD_SIZE as RECORD_SIZE,
  FRAGMENT_SAMPLE_RECORDS_PER_PAGE as RECORDS_PER_PAGE,
  FRAGMENT_SAMPLE_PAGE_SIZE as PAGE_SIZE,
  FRAGMENT_SAMPLE_IO_SIZE as IO_SIZE,
  FRAGMENT_SAMPLE_SORT_RUN as SORT_RUN,
} from '../constants'
import type {
  FragmentSample,
  FragmentSampleFile,
  FragmentSampleFileKind as FileKind,
  FragmentSamplePage as Page,
  FragmentSampleSortFileKind as SortFileKind,
  FragmentSampleTrack as Track,
} from '../types'
import { createStorageQueue } from './storageQueue'

/**
 * Retrieves a timestamp from an in-memory sorted run or loaded sort page.
 *
 * @param values - Timestamp buffer to inspect.
 * @param index - Zero-based position within the buffer.
 * @returns The stored presentation timestamp in seconds.
 * @throws {RangeError} If no timestamp exists at the requested index.
 */
function readTimestamp(values: Float64Array, index: number): number {
  const timestamp = values[index]

  if (isUndefined(timestamp)) {
    throw new RangeError('Invalid sorted timestamp reference.')
  }

  return timestamp
}

/**
 * Two descriptor pages per track, fixed-size external merge sorting, and
 * bounded media pages. Released prefixes are compacted so old fragments do not
 * accumulate. A failed operation poisons the store, while disposal always
 * attempts to close every opened file. Files open lazily and are truncated
 * before use; creating the store performs no I/O.
 *
 * Operations reject invalid track/sample/range values or incomplete I/O with
 * RangeError, reject use after disposal with InvalidStateError, and propagate
 * opener/file errors. The first failed operation poisons subsequent work;
 * idempotent disposal still attempts every close and rejects if any close fails.
 * Disposal discards buffered data; the caller owns temporary file removal.
 *
 * @param open - Async opener for each track and records/media/sort file kind;
 * return distinct files supporting positional I/O, truncation, and closure.
 * Each new track opens records and media; sort files open only for external
 * sorting. Opened files remain available until disposal and are cleared before use.
 * @returns A serialized sample store supporting append, get/set, bounded
 * timestamp sorting, media reads up to 64 KiB, prefix release, and disposal.
 * Sample IDs and media offsets remain logical references across compaction;
 * callers must await operations and keep append payloads stable until completion.
 */
export function createDiskFragmentSamples(
  open: (trackId: number, kind: FileKind) => Promise<FragmentSampleFile>,
) {
  const tracks = new Map<number, Track>()
  const { enqueueOperation, dispose } = createStorageQueue(
    'Sample storage is closed.',
    closeFiles,
  )

  /**
   * Closes all files even when an earlier close fails.
   *
   * @returns A promise resolving once all track state is released.
   * @throws The first close failure after every file has been attempted.
   */
  async function closeFiles() {
    let closeFailure: { error: unknown } | undefined

    for (const track of tracks.values()) {
      for (const file of [
        ...Object.values(track.files),
        ...Object.values(track.sortFiles ?? {}),
      ]) {
        try {
          await file.close()
        } catch (error) {
          closeFailure ??= { error }
        }
      }
    }

    tracks.clear()

    if (closeFailure) {
      throw closeFailure.error
    }
  }

  /**
   * Completes an exact positional transfer by retrying partial reads or writes.
   *
   * @param file - Backing file providing positional I/O.
   * @param bytes - Source buffer when writing, otherwise the destination buffer.
   * @param position - Absolute starting byte offset in the backing file.
   * @param writing - Whether to write bytes rather than read into the buffer.
   * @returns A promise resolving when the entire buffer has been transferred.
   * @throws {RangeError} If I/O returns an invalid count or makes no progress.
   * @throws If the underlying file operation fails.
   */
  async function transferFileBytes(
    file: FragmentSampleFile,
    bytes: Uint8Array<ArrayBuffer>,
    position: number,
    writing: boolean,
  ) {
    let consumed = 0

    while (consumed < bytes.length) {
      const remaining = consumed === 0 ? bytes : bytes.subarray(consumed)
      const count = await (writing
        ? file.write(remaining, position + consumed)
        : file.read(remaining, position + consumed))

      if (!isInteger(count) || count <= 0 || count > remaining.length) {
        throw new RangeError('Sample storage file read or write incomplete.')
      }

      consumed += count
    }
  }

  /**
   * Gets track state, lazily opening and clearing record and media files.
   * Partial opening failures trigger closure of every file already opened.
   *
   * @param trackId - Integer track identifier from 1 through 0xffffffff.
   * @returns A promise resolving to initialized record, media, and sort state.
   * @throws {RangeError} If the track ID is invalid.
   * @throws If opening or truncating a backing file fails.
   */
  async function getTrack(trackId: number) {
    if (!isInteger(trackId) || trackId < 1 || trackId > 0xff_ff_ff_ff) {
      throw new RangeError('Invalid sample track id.')
    }

    let track = tracks.get(trackId)

    if (track) {
      return track
    }

    const opened: FragmentSampleFile[] = []

    try {
      /**
       * Opens one track file, tracking it for cleanup before clearing its contents.
       *
       * @param kind - Record, media, or external-sort file role to open.
       * @returns A promise resolving to an empty positional file.
       * @throws If the caller's opener or file truncation fails.
       */
      const getFile = async (kind: FileKind) => {
        const file = await open(trackId, kind)

        opened.push(file)
        await file.truncate(0)

        return file
      }

      const files = {
        records: await getFile(FRAGMENT_SAMPLE_FILE_KIND.records),
        media: await getFile(FRAGMENT_SAMPLE_FILE_KIND.media),
      }

      track = {
        files,
        sortFiles: undefined,
        pages: [],
        base: 0,
        end: 0,
        recordFileBase: 0,
        recordBytes: 0,
        mediaBase: 0,
        mediaEnd: 0,
        mediaFileBase: 0,
        mediaBuffer: new Uint8Array(IO_SIZE),
        mediaUsed: 0,
        mediaWritten: 0,
        sortedCount: 0,
        sortedMemory: new Float64Array(SORT_RUN),
        externalSort: false,
        sortedFile: FRAGMENT_SAMPLE_FILE_KIND.sortA,
        sortedPage: undefined,
      }

      tracks.set(trackId, track)

      return track
    } catch (error) {
      for (const file of opened) {
        try {
          await file.close()
        } catch {
          // Preserve the opener error while attempting to close every file.
        }
      }

      throw error
    }
  }

  /**
   * Opens external-sort files on demand and keeps them until store disposal.
   *
   * @param trackId - Identifier passed to the backing-file opener.
   * @param track - Track owning the optional pair of sort files.
   * @returns The initialized sort-file pair.
   * @throws The original open or truncate error after closing partial opens.
   */
  async function getSortFiles(trackId: number, track: Track) {
    if (track.sortFiles) {
      return track.sortFiles
    }

    const opened: FragmentSampleFile[] = []

    try {
      const getFile = async (kind: SortFileKind) => {
        const file = await open(trackId, kind)

        opened.push(file)
        await file.truncate(0)

        return file
      }

      track.sortFiles = {
        [FRAGMENT_SAMPLE_FILE_KIND.sortA]: await getFile(
          FRAGMENT_SAMPLE_FILE_KIND.sortA,
        ),
        [FRAGMENT_SAMPLE_FILE_KIND.sortB]: await getFile(
          FRAGMENT_SAMPLE_FILE_KIND.sortB,
        ),
      }

      return track.sortFiles
    } catch (error) {
      for (const file of opened) {
        try {
          await file.close()
        } catch {
          // Preserve the original error while attempting every partial close.
        }
      }

      throw error
    }
  }

  /**
   * Persists the retained portion of a dirty descriptor page and marks it clean.
   *
   * @param track - Track owning the records file and logical sample bounds.
   * @param page - Cached descriptor page to flush; clean pages require no I/O.
   * @returns A promise resolving after any required record write completes.
   * @throws If the positional record transfer fails.
   */
  async function flushPage(track: Track, page: Page) {
    if (!page.dirty) {
      return
    }

    const length = Math.min(
      PAGE_SIZE,
      (track.end - track.recordFileBase) * RECORD_SIZE - page.index * PAGE_SIZE,
    )

    if (length > 0) {
      await transferFileBytes(
        track.files.records,
        page.bytes.subarray(0, length),
        page.index * PAGE_SIZE,
        true,
      )
    }

    track.recordBytes = Math.max(
      track.recordBytes,
      page.index * PAGE_SIZE + length,
    )
    page.dirty = false
  }

  /**
   * Locates a retained sample's descriptor page in the two-page LRU cache.
   * Evicts and flushes the oldest page before loading another from disk.
   *
   * @param track - Track containing the sample and its cached descriptor pages.
   * @param id - Safe integer logical sample ID within the retained range.
   * @returns A promise resolving to the cached page, promoted to most recently used.
   * @throws {RangeError} If the sample reference is outside the retained range.
   * @throws If an evicted page write or requested page read fails.
   */
  async function getSamplePage(track: Track, id: number) {
    if (!Number.isSafeInteger(id) || id < track.base || id >= track.end) {
      throw new RangeError('Invalid sample storage reference.')
    }

    const index = Math.floor((id - track.recordFileBase) / RECORDS_PER_PAGE)
    const recent = track.pages.at(-1)

    if (recent?.index === index) {
      return recent
    }

    const oldest = track.pages[0]

    if (oldest?.index === index && recent) {
      track.pages[0] = recent
      track.pages[1] = oldest

      return oldest
    }

    if (track.pages.length === 2 && oldest) {
      await flushPage(track, oldest)
      track.pages.shift()
    }

    const bytes = new Uint8Array(PAGE_SIZE)
    const page = {
      index,
      bytes,
      view: new DataView(bytes.buffer),
      dirty: false,
    }

    // The last record may be a just-appended slot not written yet.
    const written = Math.min(
      PAGE_SIZE,
      Math.max(0, track.recordBytes - index * PAGE_SIZE),
    )

    if (written > 0) {
      await transferFileBytes(
        track.files.records,
        page.bytes.subarray(0, written),
        index * PAGE_SIZE,
        false,
      )
    }

    track.pages.push(page)

    return page
  }

  /**
   * Checks whether a size, logical offset, or timescale count can be stored exactly.
   *
   * @param value - Numeric sample field to validate.
   * @returns Whether the value is a nonnegative safe integer.
   */
  function isNonnegativeSafeInteger(value: number) {
    return Number.isSafeInteger(value) && value >= 0
  }

  /**
   * Validates sample timing, integer sizes and offsets, and the encoded sample kind.
   *
   * @param sample - Descriptor to validate before encoding or after decoding.
   * @returns Nothing when every persisted field satisfies the storage constraints.
   * @throws {RangeError} If any persisted field is invalid or outside its range.
   */
  function assertValidSample(sample: FragmentSample) {
    if (
      !Number.isFinite(sample.timestamp) ||
      !Number.isFinite(sample.decodeTimestamp) ||
      !Number.isFinite(sample.duration) ||
      sample.duration < 0 ||
      !isNonnegativeSafeInteger(sample.size) ||
      sample.size > 0xff_ff_ff_ff ||
      !isNonnegativeSafeInteger(sample.timescaleUnitsToNextSample) ||
      !isNonnegativeSafeInteger(sample.mediaOffset) ||
      (sample.type !== PACKET_TYPE.key && sample.type !== PACKET_TYPE.delta)
    ) {
      throw new RangeError('Invalid sample storage field.')
    }
  }

  /**
   * Reads each descriptor field once, including inherited accessors, so page
   * writes use exactly the values that passed validation.
   *
   * @param sample - Descriptor supplied by the caller.
   * @param mediaOffset - Logical offset assigned on append or supplied on update.
   * @returns A validated record with plain data properties.
   * @throws {RangeError} If a field is invalid.
   */
  function captureSample(
    sample: Omit<FragmentSample, 'mediaOffset'>,
    mediaOffset: number,
  ): FragmentSample {
    const record = {
      timestamp: sample.timestamp,
      decodeTimestamp: sample.decodeTimestamp,
      duration: sample.duration,
      size: sample.size,
      type: sample.type,
      timescaleUnitsToNextSample: sample.timescaleUnitsToNextSample,
      mediaOffset,
    }

    assertValidSample(record)

    return record
  }

  /**
   * Decodes and validates one descriptor in a loaded page.
   *
   * @param view - View spanning the descriptor page.
   * @param offset - Byte offset of the record within the page.
   * @returns The decoded descriptor.
   * @throws {RangeError} If the persisted kind or descriptor is invalid.
   */
  function readSample(view: DataView, offset: number): FragmentSample {
    const type = view.getUint8(offset + 48)

    if (type > 1) {
      throw new RangeError('Invalid sample storage type.')
    }

    // Integer fields also use Float64 so safe integer offsets and timescale
    // counts survive round trips without 32-bit truncation.
    const sample: FragmentSample = {
      timestamp: view.getFloat64(offset),
      decodeTimestamp: view.getFloat64(offset + 8),
      duration: view.getFloat64(offset + 16),
      size: view.getFloat64(offset + 24),
      timescaleUnitsToNextSample: view.getFloat64(offset + 32),
      mediaOffset: view.getFloat64(offset + 40),
      type: type ? PACKET_TYPE.key : PACKET_TYPE.delta,
    }

    assertValidSample(sample)

    return sample
  }

  /**
   * Loads a retained sample from the descriptor cache.
   *
   * @param track - Track containing the descriptor record.
   * @param id - Retained logical sample ID.
   * @returns A promise resolving to a newly decoded descriptor.
   * @throws If the reference, persisted record, or page transfer is invalid.
   */
  async function get(track: Track, id: number) {
    const page = await getSamplePage(track, id)
    const index = (id - track.recordFileBase) % RECORDS_PER_PAGE

    return readSample(page.view, index * RECORD_SIZE)
  }

  /**
   * Encodes a captured descriptor into its cached page.
   *
   * @param track - Track owning the descriptor cache.
   * @param id - Logical sample ID to update.
   * @param sample - Valid replacement descriptor; payload bytes are not rewritten.
   * @param isNew - Whether this descriptor belongs to a newly appended sample.
   * @returns A promise resolving after the page is updated and marked dirty.
   * @throws If the retained reference, sample fields, or page I/O are invalid.
   */
  async function writeSample(
    track: Track,
    id: number,
    sample: FragmentSample,
    isNew = false,
  ) {
    const page = await getSamplePage(track, id)
    const { view } = page
    const offset =
      ((id - track.recordFileBase) % RECORDS_PER_PAGE) * RECORD_SIZE

    if (
      !isNew &&
      (sample.size !== view.getFloat64(offset + 24) ||
        sample.mediaOffset !== view.getFloat64(offset + 40))
    ) {
      throw new RangeError('Cannot change the stored sample payload range.')
    }

    view.setFloat64(offset, sample.timestamp)
    view.setFloat64(offset + 8, sample.decodeTimestamp)
    view.setFloat64(offset + 16, sample.duration)
    view.setFloat64(offset + 24, sample.size)
    view.setFloat64(offset + 32, sample.timescaleUnitsToNextSample)
    view.setFloat64(offset + 40, sample.mediaOffset)
    view.setUint8(offset + 48, sample.type === PACKET_TYPE.key ? 1 : 0)
    page.dirty = true
  }

  /**
   * Collects and sorts one run, loading each descriptor page only once.
   *
   * @param track - Track owning the descriptors and reusable sort buffer.
   * @param start - First logical sample ID in the run.
   * @param count - Number of timestamps, bounded by the sort buffer capacity.
   * @returns A sorted view of the track's scratch buffer.
   * @throws If a descriptor is invalid or a page transfer fails.
   */
  async function sortRun(track: Track, start: number, count: number) {
    const run = track.sortedMemory.subarray(0, count)
    let used = 0

    while (used < count) {
      const id = start + used
      const page = await getSamplePage(track, id)
      const first = (id - track.recordFileBase) % RECORDS_PER_PAGE
      const end = Math.min(RECORDS_PER_PAGE, first + count - used)

      for (let index = first; index < end; index++) {
        run[used++] = readSample(page.view, index * RECORD_SIZE).timestamp
      }
    }

    run.sort()

    return run
  }

  /**
   * Tracks one sorted run in a reusable input page during a merge pass.
   *
   * @param file - Source file for this pass.
   * @param values - Page reserved for this side of the merge.
   * @param first - Inclusive timestamp index in the file.
   * @param end - Exclusive timestamp index in the file.
   * @returns A cursor that only needs asynchronous work at page boundaries.
   */
  function createSortCursor(
    file: FragmentSampleFile,
    values: Float64Array<ArrayBuffer>,
    first: number,
    end: number,
  ) {
    let at = first
    let loaded = 0
    let index = 0

    return {
      has: () => at < end,
      needsPage: () => index === loaded && at < end,
      async load() {
        loaded = Math.min(values.length, end - at)
        index = 0
        await transferFileBytes(
          file,
          new Uint8Array(values.buffer, values.byteOffset, loaded * 8),
          at * 8,
          false,
        )
      },
      peek: () => readTimestamp(values, index),
      advance() {
        at++
        index++
      },
    }
  }

  /**
   * Writes a full media page to the physical backing file.
   *
   * @param track - Track whose pending media bytes should be written.
   * @returns A promise resolving after the page is empty and physical write offset advances.
   * @throws If the positional media transfer fails.
   */
  async function flushMedia(track: Track) {
    await transferFileBytes(
      track.files.media,
      track.mediaBuffer,
      track.mediaWritten,
      true,
    )
    track.mediaWritten += track.mediaUsed
    track.mediaUsed = 0
  }

  /**
   * Moves retained bytes over a consumed prefix and truncates the file afterward.
   * Transfers at most one 64 KiB page at a time.
   *
   * @param file - Positional backing file to compact in place.
   * @param consumed - Physical prefix byte count to discard.
   * @param total - Current physical byte length, including the consumed prefix.
   * @returns A promise resolving when retained bytes start at zero and truncation completes.
   * @throws If reading, writing, or truncating the backing file fails.
   */
  async function compactFile(
    file: FragmentSampleFile,
    consumed: number,
    total: number,
  ) {
    const buffer = new Uint8Array(IO_SIZE)

    // Copy forward into the discarded prefix. Each source chunk is read before
    // its destination is overwritten, so overlapping ranges remain safe.
    for (let offset = consumed; offset < total; offset += IO_SIZE) {
      const bytes = buffer.subarray(0, Math.min(IO_SIZE, total - offset))

      await transferFileBytes(file, bytes, offset, false)
      await transferFileBytes(file, bytes, offset - consumed, true)
    }

    await file.truncate(total - consumed)
  }

  return {
    /**
     * Queues encoded media and a descriptor, assigning monotonically increasing
     * sample IDs and logical payload offsets for this track.
     *
     * @param trackId - Integer track identifier from 1 through 0xffffffff.
     * @param sample - Descriptor without mediaOffset; size must equal data.length.
     * @param data - Encoded payload kept stable until append completion.
     * @returns A promise resolving to the new track-local logical sample ID.
     * @throws If sample fields, storage sizes, track opening, or queued I/O fail.
     */
    append(
      trackId: number,
      sample: Omit<FragmentSample, 'mediaOffset'>,
      data: Uint8Array,
    ) {
      return enqueueOperation(async () => {
        const track = await getTrack(trackId)
        const record = captureSample(sample, track.mediaEnd)

        if (
          data.length !== record.size ||
          !Number.isSafeInteger((track.end + 1) * RECORD_SIZE) ||
          !Number.isSafeInteger(track.mediaEnd + data.length)
        ) {
          throw new RangeError('Invalid sample storage size.')
        }

        for (let offset = 0; offset < data.length;) {
          const length = Math.min(
            data.length - offset,
            IO_SIZE - track.mediaUsed,
          )

          track.mediaBuffer.set(
            length === data.length
              ? data
              : data.subarray(offset, offset + length),
            track.mediaUsed,
          )
          track.mediaUsed += length
          offset += length

          if (track.mediaUsed === IO_SIZE) {
            await flushMedia(track)
          }
        }

        track.mediaEnd += data.length
        const id = track.end++

        await writeSample(track, id, record, true)

        return id
      })
    },

    /**
     * Queues retrieval of a retained sample descriptor.
     *
     * @param trackId - Integer track identifier from 1 through 0xffffffff.
     * @param id - Retained logical sample ID returned by append().
     * @returns A promise resolving to the decoded and validated descriptor.
     * @throws If the reference is invalid or queued storage work fails.
     */
    get(trackId: number, id: number) {
      return enqueueOperation(async () => get(await getTrack(trackId), id))
    },

    /**
     * Queues a descriptor update without changing its encoded payload bytes.
     *
     * @param trackId - Integer track identifier from 1 through 0xffffffff.
     * @param id - Logical sample ID; released IDs are ignored.
     * @param sample - Replacement sample descriptor.
     * @returns A promise resolving when the update or released-ID no-op completes.
     * @throws If retained references, descriptor fields, or queued storage work fail.
     */
    set(trackId: number, id: number, sample: FragmentSample) {
      return enqueueOperation(async () => {
        const track = await getTrack(trackId)

        if (!isNonnegativeSafeInteger(id)) {
          throw new RangeError('Invalid sample storage reference.')
        }

        // A later GOP can refine the previous duration after its fragment was
        // emitted. Ignore that update without touching the released descriptor.
        if (id < track.base) {
          return
        }

        await writeSample(track, id, captureSample(sample, sample.mediaOffset))
      })
    },

    /**
     * Sorts a retained range's presentation timestamps, using bounded external
     * merge passes for ranges larger than the in-memory run buffer.
     *
     * @param trackId - Integer track identifier from 1 through 0xffffffff.
     * @param start - First retained sample ID in the range.
     * @param count - Positive safe integer count of consecutive samples to sort.
     * @returns A promise resolving when sorted() can access the new timestamp range.
     * @throws If the range is invalid or queued reads, writes, or truncations fail.
     */
    sort(trackId: number, start: number, count: number) {
      return enqueueOperation(async () => {
        const track = await getTrack(trackId)

        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(count) ||
          count < 1 ||
          start < track.base ||
          start + count > track.end
        ) {
          throw new RangeError('Invalid gop storage range.')
        }

        // Sort timestamps separately from descriptors: presentation order can
        // differ from decode order, which sample IDs must continue to preserve.
        track.sortedPage = undefined
        track.sortedCount = count

        if (count <= SORT_RUN) {
          await sortRun(track, start, count)

          return
        }

        const sortFiles = await getSortFiles(trackId, track)

        // Seed the first sort file with independently sorted, bounded runs.
        track.externalSort = true
        let source: SortFileKind = FRAGMENT_SAMPLE_FILE_KIND.sortA
        let destination: SortFileKind = FRAGMENT_SAMPLE_FILE_KIND.sortB

        for (let offset = 0; offset < count; offset += SORT_RUN) {
          const length = Math.min(SORT_RUN, count - offset)
          const run = await sortRun(track, start + offset, length)

          await transferFileBytes(
            sortFiles[source],
            new Uint8Array(run.buffer, run.byteOffset, run.byteLength),
            offset * 8,
            true,
          )
        }

        await sortFiles[source].truncate(count * 8)

        // Merge adjacent runs, doubling their width each pass. Alternate files
        // so output never overwrites timestamps still needed by input cursors.
        const leftPage = new Float64Array(IO_SIZE / 8)
        const rightPage = new Float64Array(IO_SIZE / 8)
        const output = new Float64Array(IO_SIZE / 8)
        const outputBytes = new Uint8Array(output.buffer)

        for (let width = SORT_RUN; width < count; width *= 2) {
          const outputFile = sortFiles[destination]
          const inputFile = sortFiles[source]
          let used = 0
          let written = 0

          await outputFile.truncate(0)

          for (let offset = 0; offset < count; offset += width * 2) {
            const middle = Math.min(offset + width, count)
            const end = Math.min(offset + width * 2, count)
            const left = createSortCursor(inputFile, leftPage, offset, middle)
            const right = createSortCursor(inputFile, rightPage, middle, end)

            while (left.has() || right.has()) {
              if (left.needsPage()) {
                await left.load()
              }

              if (right.needsPage()) {
                await right.load()
              }

              const cursor =
                !right.has() || (left.has() && left.peek() <= right.peek())
                  ? left
                  : right

              output[used++] = cursor.peek()
              cursor.advance()

              if (used === output.length) {
                await transferFileBytes(
                  outputFile,
                  outputBytes,
                  written * 8,
                  true,
                )
                written += used
                used = 0
              }
            }
          }

          // The last partial output page must reach disk before swapping files.
          if (used) {
            await transferFileBytes(
              outputFile,
              outputBytes.subarray(0, used * 8),
              written * 8,
              true,
            )
          }

          ;[source, destination] = [destination, source]
        }

        track.sortedFile = source
        track.sortedCount = count
      })
    },

    /**
     * Reads one sorted timestamp from memory or the cached external-sort page.
     *
     * @param trackId - Integer track identifier from 1 through 0xffffffff.
     * @param index - Zero-based integer position in the most recent sorted range.
     * @returns A promise resolving to the presentation timestamp in seconds.
     * @throws If the index is invalid or queued sort-file reading fails.
     */
    sorted(trackId: number, index: number) {
      return enqueueOperation(async () => {
        const track = await getTrack(trackId)

        if (!isInteger(index) || index < 0 || index >= track.sortedCount) {
          throw new RangeError('Invalid sorted timestamp reference.')
        }

        if (track.sortedCount <= SORT_RUN) {
          return readTimestamp(track.sortedMemory, index)
        }

        // Align the byte offset to a page so sequential timestamp lookups reuse
        // one disk read rather than reading an individual Float64 each time.
        const offset = Math.floor((index * 8) / IO_SIZE) * IO_SIZE

        if (track.sortedPage?.offset !== offset) {
          const bytes = new Uint8Array(
            Math.min(IO_SIZE, track.sortedCount * 8 - offset),
          )

          await transferFileBytes(
            (await getSortFiles(trackId, track))[track.sortedFile],
            bytes,
            offset,
            false,
          )
          track.sortedPage = {
            offset,
            timestamps: new Float64Array(bytes.buffer),
          }
        }

        return readTimestamp(
          track.sortedPage.timestamps,
          (index * 8 - offset) / 8,
        )
      })
    },

    /**
     * Reads a retained range from the file and any still-buffered suffix.
     *
     * @param trackId - Integer track identifier from 1 through 0xffffffff.
     * @param offset - Safe integer logical media offset at or after the retained base.
     * @param length - Integer byte count from 0 through 65536 within retained media.
     * @returns A promise resolving to a new buffer containing exactly length bytes.
     * @throws If the range is invalid or queued media I/O fails.
     */
    readMedia(trackId: number, offset: number, length: number) {
      return enqueueOperation(async () => {
        const track = await getTrack(trackId)

        if (
          !Number.isSafeInteger(offset) ||
          offset < track.mediaBase ||
          !isInteger(length) ||
          length < 0 ||
          length > IO_SIZE ||
          offset + length > track.mediaEnd
        ) {
          throw new RangeError('Invalid sample media read range.')
        }

        const bytes = new Uint8Array(length)
        const position = offset - track.mediaFileBase
        const onDisk = Math.max(
          0,
          Math.min(length, track.mediaWritten - position),
        )

        if (onDisk) {
          await transferFileBytes(
            track.files.media,
            onDisk === length ? bytes : bytes.subarray(0, onDisk),
            position,
            false,
          )
        }

        if (onDisk < length) {
          const start = position + onDisk - track.mediaWritten

          bytes.set(
            track.mediaBuffer.subarray(start, start + length - onDisk),
            onDisk,
          )
        }

        return bytes
      })
    },

    /**
     * Discards a consumed sample prefix and clears cached sort results.
     * Compacts each file when its discarded prefix is at least as large as its tail.
     *
     * @param trackId - Integer track identifier from 1 through 0xffffffff.
     * @param before - Exclusive logical sample ID boundary within the retained
     * range, including the next ID that append() would assign.
     * @returns A promise resolving when the release completes, including any compaction.
     * @throws If the boundary is invalid or queued compaction and truncation fail.
     */
    release(trackId: number, before: number) {
      return enqueueOperation(async () => {
        const track = await getTrack(trackId)

        if (
          !Number.isSafeInteger(before) ||
          before < track.base ||
          before > track.end
        ) {
          throw new RangeError('Invalid sample release range.')
        }

        if (before === track.base) {
          return
        }

        const last = await get(track, before - 1)
        const mediaBase = last.mediaOffset + last.size
        const releasedRecords = before - track.recordFileBase
        const retainedRecords = track.end - before
        const releasedMediaBytes = mediaBase - track.mediaFileBase
        const retainedMediaBytes = track.mediaEnd - mediaBase

        // Charge each moved byte to a byte discarded in this compaction.
        // Releases below the threshold only advance the logical read bounds.
        if (releasedRecords >= retainedRecords) {
          const page = track.pages[0]

          if (!retainedRecords) {
            if (track.recordBytes) {
              await track.files.records.truncate(0)
            }

            track.pages = []
            track.recordBytes = 0
          } else if (page && !track.recordBytes && track.pages.length === 1) {
            // A short fragment often leaves only the next keyframe queued.
            page.bytes.copyWithin(
              0,
              releasedRecords * RECORD_SIZE,
              (track.end - track.recordFileBase) * RECORD_SIZE,
            )
            page.dirty = true
          } else {
            for (const cached of track.pages) {
              await flushPage(track, cached)
            }

            await compactFile(
              track.files.records,
              releasedRecords * RECORD_SIZE,
              (track.end - track.recordFileBase) * RECORD_SIZE,
            )
            track.pages = []
            track.recordBytes = retainedRecords * RECORD_SIZE
          }

          track.recordFileBase = before
        }

        if (
          releasedMediaBytes > 0 &&
          releasedMediaBytes >= retainedMediaBytes
        ) {
          // Only move bytes already on disk. The pending suffix stays buffered.
          if (releasedMediaBytes >= track.mediaWritten) {
            if (track.mediaWritten) {
              await track.files.media.truncate(0)
            }

            track.mediaBuffer.copyWithin(
              0,
              releasedMediaBytes - track.mediaWritten,
              track.mediaUsed,
            )
            track.mediaUsed = retainedMediaBytes
            track.mediaWritten = 0
          } else {
            await compactFile(
              track.files.media,
              releasedMediaBytes,
              track.mediaWritten,
            )
            track.mediaWritten -= releasedMediaBytes
          }

          track.mediaFileBase = mediaBase
        }

        track.base = before
        track.mediaBase = mediaBase
        track.sortedCount = 0
        track.sortedPage = undefined

        if (track.externalSort && track.sortFiles) {
          await track.sortFiles[FRAGMENT_SAMPLE_FILE_KIND.sortA].truncate(0)
          await track.sortFiles[FRAGMENT_SAMPLE_FILE_KIND.sortB].truncate(0)
          track.externalSort = false
        }
      })
    },

    /**
     * Rejects new work, drains the queue, and attempts to close every backing file.
     * Buffered data is discarded and repeat calls share the same disposal promise.
     *
     * @returns A promise resolving when all opened files have closed successfully.
     * @throws The first close failure after every opened file has been attempted.
     */
    dispose,
  }
}
