import {
  isRemuxError,
  MEDIA_JOB_OPERATION,
  REMUX_TRACK_SELECTION,
  runMediaJob,
  type MediaJob,
  type MediaJobOptions,
  type RemuxErrorCode,
  type RemuxInput,
  type RemuxProgress,
} from 'media-remux'

type BrowserOptions = Required<
  Pick<MediaJobOptions, 'createWorker' | 'directory'>
>

interface BrowserCheck {
  name: string
  supported: boolean
  run: (options: BrowserOptions) => Promise<Record<string, unknown>>
}

interface PlaybackOptions {
  label: string
  playToEnd?: boolean
  seekAfterPlayback?: number
  waitForInitialFrame?: boolean
  timeoutMs?: number
  onFrame?: (time: number, metadata: VideoFrameCallbackMetadata) => void
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(message)
  }
}

async function fixture(name: string) {
  const response = await fetch(`/tests/fixtures/${name}`)

  assert(response.ok, `Cannot load fixture ${name}`)

  return response.blob()
}

async function listNames(directory: FileSystemDirectoryHandle) {
  const names = []

  for await (const name of directory.keys()) {
    names.push(name)
  }

  return names.toSorted()
}

async function playbackTiming(
  file: Blob,
  {
    label,
    playToEnd = false,
    seekAfterPlayback,
    onFrame,
    waitForInitialFrame = true,
    timeoutMs = 10_000,
  }: PlaybackOptions,
) {
  const video = document.createElement('video')

  video.muted = true
  video.preload = 'auto'
  document.body.append(video)
  const url = URL.createObjectURL(file)
  let timer
  let callback: number | undefined

  try {
    const { promise: frame, resolve } = Promise.withResolvers<number>()
    const { promise: failed, reject } = Promise.withResolvers<never>()
    const ended = playToEnd
      ? new Promise(done => {
          video.addEventListener('ended', done, { once: true })
        })
      : null

    timer = setTimeout(
      () =>
        reject(
          new Error(
            `${label}: playback timed out at ${video.currentTime}s of ${video.duration}s (readyState ${video.readyState}, paused ${video.paused})`,
          ),
        ),
      timeoutMs,
    )

    function observeFrame(_: number, metadata: VideoFrameCallbackMetadata) {
      resolve(metadata.mediaTime)

      if (onFrame) {
        onFrame(metadata.mediaTime, metadata)
        callback = video.requestVideoFrameCallback(observeFrame)
      }
    }

    callback = video.requestVideoFrameCallback(observeFrame)
    video.addEventListener(
      'error',
      () => reject(new Error(video.error?.message ?? 'Playback failed')),
      { once: true },
    )
    video.src = url

    // Capture the initial frame while paused so playback cannot advance past it.
    if (waitForInitialFrame) {
      await Promise.race([frame, failed])
    }

    const [firstFrame] = await Promise.race([
      Promise.all([frame, video.play(), ended]),
      failed,
    ])

    if (playToEnd && 'webkitAudioDecodedByteCount' in video) {
      assert(
        typeof video.webkitAudioDecodedByteCount === 'number' &&
          video.webkitAudioDecodedByteCount > 0,
        'No audio was decoded',
      )
    }

    let seekFrame: number | undefined

    if (seekAfterPlayback !== undefined) {
      video.pause()
      video.cancelVideoFrameCallback(callback)

      const nextFrame = new Promise<number>(done => {
        callback = video.requestVideoFrameCallback((_, metadata) => {
          done(metadata.mediaTime)
        })
      })

      video.currentTime = seekAfterPlayback
      seekFrame = await Promise.race([nextFrame, failed])
    }

    return {
      firstFrame,
      seekFrame,
      duration: video.duration,
    }
  } finally {
    clearTimeout(timer)

    if (callback !== undefined) {
      video.cancelVideoFrameCallback(callback)
    }

    video.pause()
    video.removeAttribute('src')
    video.load()
    video.remove()
    URL.revokeObjectURL(url)
  }
}

async function verifyAv1Splice(
  video: Blob,
  audio: Blob,
  options: MediaJobOptions,
) {
  const clip = await runMediaJob(
    { operation: MEDIA_JOB_OPERATION.combine, video, audio },
    options,
  )

  try {
    const joined = await runMediaJob(
      { operation: MEDIA_JOB_OPERATION.concat, inputs: [clip.file, clip.file] },
      options,
    )

    try {
      const expectedResume = clip.duration
      let lastBefore: number | undefined
      let firstAfter: number | undefined

      // Frame callbacks can skip the first frames after the gap when the main
      // thread is busy. Seek while paused to check the splice timestamp separately.
      const timing = await playbackTiming(joined.file, {
        label: 'av1-splice-gap',
        playToEnd: true,
        waitForInitialFrame: false,
        seekAfterPlayback: expectedResume,
        onFrame(timestamp) {
          if (timestamp < expectedResume) {
            lastBefore = timestamp
          } else {
            firstAfter ??= timestamp
          }
        },
      })
      const { seekFrame: resumedAt, ...actual } = timing

      assert(
        lastBefore !== undefined &&
          firstAfter !== undefined &&
          expectedResume - lastBefore > 0.8,
        `AV1 playback did not retain the gap at ${expectedResume}s (observed ${lastBefore}s to ${firstAfter}s)`,
      )
      // Allow several missed callbacks at 30000/1001 fps during playback.
      assert(
        firstAfter - expectedResume < 0.2,
        `AV1 playback resumed at ${firstAfter}s, expected ${expectedResume}s`,
      )
      assert(
        resumedAt !== undefined && Math.abs(resumedAt - expectedResume) < 0.04,
        `AV1 splice frame at ${resumedAt}s differs from ${expectedResume}s`,
      )
      assert(
        Math.abs(actual.duration - joined.duration) < 0.001,
        'AV1 browser duration lost the presentation tail',
      )

      return {
        playback: 'av1-splice-gap',
        resumedAt,
        ...actual,
      }
    } finally {
      await joined.dispose()
    }
  } finally {
    await clip.dispose()
  }
}

function estimateFrequency(samples: Float32Array, sampleRate: number) {
  let crossings = 0
  let previous: number | undefined

  for (const sample of samples) {
    if (previous !== undefined && previous <= 0 && sample > 0) {
      crossings++
    }

    previous = sample
  }

  return (crossings * sampleRate) / samples.length
}

async function verifyEditedAudio(
  context: AudioContext,
  options: MediaJobOptions,
  normalizeAudio: boolean,
) {
  const input = await fixture('audio-edited-head.m4a')
  const job: MediaJob = normalizeAudio
    ? {
        operation: MEDIA_JOB_OPERATION.concat,
        inputs: [input, input],
        normalizeAudio,
      }
    : { operation: MEDIA_JOB_OPERATION.remux, input }
  const result = await runMediaJob(job, options)

  try {
    const decoded = await context.decodeAudioData(
      await result.file.arrayBuffer(),
    )
    const expectedDuration = normalizeAudio ? 2 : 1

    assert(
      Math.abs(result.duration - expectedDuration) < 0.001 &&
        Math.abs(decoded.duration - expectedDuration) < 0.0001,
      `AAC head edit changed playback duration to ${decoded.duration} seconds`,
    )

    const pcm = decoded.getChannelData(0)

    for (const start of normalizeAudio ? [0.01, 1.01] : [0.01]) {
      const window = pcm.subarray(
        Math.round(start * decoded.sampleRate),
        Math.round((start + 0.03) * decoded.sampleRate),
      )
      const frequency = estimateFrequency(window, decoded.sampleRate)

      assert(
        Math.abs(frequency - 990) < 70,
        `AAC head edit played the wrong tone at ${start}s (${frequency} Hz)`,
      )
    }

    return {
      playback: normalizeAudio
        ? 'edited-audio-normalized'
        : 'edited-audio-copy',
      duration: decoded.duration,
    }
  } finally {
    await result.dispose()
  }
}

async function verifyMkvPreroll(
  context: AudioContext,
  options: MediaJobOptions,
) {
  const preroll = await fixture('aac-preroll.mkv')
  const joined = await runMediaJob(
    {
      operation: MEDIA_JOB_OPERATION.concat,
      inputs: [preroll, preroll],
      normalizeAudio: true,
    },
    options,
  )

  try {
    const decoded = await context.decodeAudioData(
      await joined.file.arrayBuffer(),
    )

    assert(
      Math.abs(joined.duration - 4.096) < 0.0001 &&
        Math.abs(decoded.duration - 4.096) < 0.0001,
      'Normalized MKV playback included AAC preroll',
    )

    return {
      playback: 'mkv-preroll-normalized',
      duration: decoded.duration,
    }
  } finally {
    await joined.dispose()
  }
}

async function verifyOffsetAudio(
  context: AudioContext,
  options: MediaJobOptions,
  video: Blob,
) {
  const offsetAudio = await runMediaJob(
    {
      operation: MEDIA_JOB_OPERATION.combine,
      video,
      audio: await fixture('audio-edited-head.m4a'),
      normalizeAudio: true,
      timeline: { audioOffset: 0.25 },
    },
    options,
  )

  try {
    const decoded = await context.decodeAudioData(
      await offsetAudio.file.arrayBuffer(),
    )
    const pcm = decoded.getChannelData(0)
    const peak = (start: number, end: number) =>
      pcm
        .subarray(
          Math.round(start * decoded.sampleRate),
          Math.round(end * decoded.sampleRate),
        )
        .reduce((max, sample) => Math.max(max, Math.abs(sample)), 0)

    assert(peak(0.1, 0.2) < 0.005, 'Audio started before the specified offset')
    assert(
      peak(0.28, 0.32) > 0.03,
      'Audio was silent after the specified offset',
    )

    return {
      playback: 'offset-normalized-audio',
    }
  } finally {
    await offsetAudio.dispose()
  }
}

async function verifyMixedAudio(
  context: AudioContext,
  options: MediaJobOptions,
  video: Blob,
) {
  const [aac48, aac44] = await Promise.all([
    fixture('progressive.mp4'),
    fixture('progressive-two-audio.mp4'),
  ])
  const result = await runMediaJob(
    {
      operation: MEDIA_JOB_OPERATION.concat,
      inputs: [video, aac48, video, aac44, video],
      tracks: REMUX_TRACK_SELECTION.videoWithOptionalAudio,
      normalizeAudio: true,
    },
    options,
  )
  const expected: [number, number][] = [
    [1, 0],
    [3, 440],
    [5, 0],
    [6.3, 660],
    [7.5, 0],
  ]
  const observed = []

  try {
    const decoded = await context.decodeAudioData(
      await result.file.arrayBuffer(),
    )
    const pcm = decoded.getChannelData(0)
    const { duration } = await playbackTiming(result.file, {
      label: 'normalized-mixed-audio',
      playToEnd: true,
      timeoutMs: 30_000,
    })

    assert(
      Math.abs(duration - result.duration) < 0.005,
      `Normalized audio duration ${duration} differs from the job duration ${result.duration}`,
    )

    for (const [timestamp, frequency] of expected) {
      const end = Math.round(timestamp * decoded.sampleRate)
      const samples = pcm.subarray(end - 2048, end)

      assert(samples.length === 2048, `Missing audio at ${timestamp} seconds`)

      const pitch = estimateFrequency(samples, decoded.sampleRate)
      const rms = Math.sqrt(
        samples.reduce((sum, sample) => sum + sample * sample, 0) /
          samples.length,
      )

      assert(
        frequency === 0
          ? rms < 0.002
          : rms > 0.01 && Math.abs(pitch - frequency) < 30,
        `Unexpected audio level or pitch at ${timestamp} seconds`,
      )
      observed.push({ timestamp, rms, frequency: pitch })
    }

    return {
      playback: 'normalized-mixed-audio',
      duration,
      observed,
    }
  } finally {
    await result.dispose()
  }
}

async function verifyMp3Preroll(
  context: AudioContext,
  options: MediaJobOptions,
) {
  const mp3 = await runMediaJob(
    {
      operation: MEDIA_JOB_OPERATION.remux,
      input: await fixture('leading-delta-mp3.mp4'),
      normalizeAudio: true,
    },
    options,
  )

  try {
    const decoded = await context.decodeAudioData(await mp3.file.arrayBuffer())
    const pcm = decoded.getChannelData(0)
    const rms = (start: number, end: number) => {
      const range = pcm.subarray(
        Math.round(start * decoded.sampleRate),
        Math.round(end * decoded.sampleRate),
      )

      return Math.sqrt(
        range.reduce((sum, sample) => sum + sample * sample, 0) / range.length,
      )
    }
    const before = rms(0.002, 0.015)
    const firstFrame = rms(0.023, 0.042)

    assert(before < 0.005, 'MP3 preroll leaked into the retained timeline')
    assert(firstFrame > 0.04, 'First retained MP3 frame decoded as silence')

    return {
      playback: 'normalized-mp3-preroll',
      before,
      firstFrame,
    }
  } finally {
    await mp3.dispose()
  }
}

export async function runBrowserCheck<T>(
  run: (options: BrowserOptions) => Promise<T>,
) {
  const root = await navigator.storage.getDirectory()
  const directoryName = `media-remux-browser-test-${crypto.randomUUID()}`
  const directory = await root.getDirectoryHandle(directoryName, {
    create: true,
  })
  const createWorker = () =>
    new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })

  try {
    return await run({ createWorker, directory })
  } finally {
    await root.removeEntry(directoryName, { recursive: true })
  }
}

async function verifyOpfs(
  job: MediaJob,
  { createWorker, directory }: BrowserOptions,
) {
  const progress: RemuxProgress[] = []
  const result = await runMediaJob(job, {
    createWorker,
    directory,
    onProgress: event => progress.push(event),
  })

  assert(result.file.size > 1000, 'Output is empty')
  assert(
    progress.some(event => event.phase === 'finalize'),
    'Missing finalization progress',
  )
  const names = await listNames(directory)

  assert(
    names.length === 1 && names[0] !== undefined && names[0] !== '',
    'Unexpected job directory count',
  )
  const temporary = await directory.getDirectoryHandle(names[0])
  const files = await listNames(temporary)

  assert(
    files.length === 1 && files[0] === 'output.mp4',
    'Expected only output.mp4 after completion',
  )
  const outputBytes = new Uint8Array(
    await result.file.slice(4, 8).arrayBuffer(),
  )

  assert(new TextDecoder().decode(outputBytes) === 'ftyp', 'Output is not MP4')
  await result.dispose()
  assert((await listNames(directory)).length === 0, 'dispose left files behind')
  await result.dispose()

  return {
    operation: job.operation,
    size: result.file.size,
    duration: result.duration,
  }
}

export async function remuxVideoOnly(options: BrowserOptions) {
  const input = await fixture('video.mp4')

  return verifyOpfs({ operation: MEDIA_JOB_OPERATION.remux, input }, options)
}

export async function browserChecks() {
  const checks: BrowserCheck[] = []

  function add(name: string, run: BrowserCheck['run'], supported = true) {
    checks.push({ name, run, supported })
  }

  const video = await fixture('video.mp4')
  const audio = await fixture('audio.m4a')
  const flv = await fixture('progressive.flv')
  const ac3 = await fixture('progressive-ac3.mp4')
  const jobs: [string, MediaJob][] = [
    [
      'combine video and audio',
      { operation: MEDIA_JOB_OPERATION.combine, video, audio },
    ],
    ['remux AAC', { operation: MEDIA_JOB_OPERATION.remux, input: audio }],
    ['remux AC-3', { operation: MEDIA_JOB_OPERATION.remux, input: ac3 }],
    [
      'concatenate FLV',
      {
        operation: MEDIA_JOB_OPERATION.concat,
        inputs: [flv, flv],
        tracks: REMUX_TRACK_SELECTION.videoWithOptionalAudio,
      },
    ],
  ]

  for (const [name, job] of jobs) {
    add(`OPFS: ${name}`, options => verifyOpfs(job, options))
  }

  const vfr = await fixture('vfr-bframes.mp4')
  const vfrFlv = await fixture('vfr-bframes.flv')
  const mpegTs = await fixture('continuous-av.mpegts')
  const segmentStart = 5076
  const tsPacketSize = 188
  const tsBytes = new Uint8Array(await mpegTs.arrayBuffer())

  for (
    let offset = segmentStart + 3;
    offset < tsBytes.length;
    offset += tsPacketSize
  ) {
    const header = tsBytes[offset]!

    tsBytes[offset] = (header & 0xf0) | ((header + 1) & 15)
  }

  const segmentedTs = {
    blob: new Blob([tsBytes]),
    segmentOffsets: [0, segmentStart],
    allowContinuityCounterReset: true,
  }
  const tsVideoStart = (15000 - 12910) / 90000
  const fragmentedAudio = await fixture('subtitle-first.mp4')
  const playbackCases: [string, MediaJob, number, boolean?][] = [
    ['cfr-av', { operation: MEDIA_JOB_OPERATION.combine, video, audio }, 0],
    [
      'vfr-av',
      { operation: MEDIA_JOB_OPERATION.combine, video: vfr, audio },
      0.4,
    ],
    [
      'vfr-flv-av',
      { operation: MEDIA_JOB_OPERATION.combine, video: vfrFlv, audio },
      0.4,
    ],
    ['vfr-remux', { operation: MEDIA_JOB_OPERATION.remux, input: vfr }, 0],
    [
      'leading-delta-av-remux',
      {
        operation: MEDIA_JOB_OPERATION.remux,
        input: await fixture('leading-delta-av.mp4'),
      },
      0,
      true,
    ],
    [
      'mp3-flv-remux',
      {
        operation: MEDIA_JOB_OPERATION.remux,
        input: await fixture('progressive-mp3.flv'),
      },
      0,
      true,
    ],
    [
      'mkv-remux',
      {
        operation: MEDIA_JOB_OPERATION.remux,
        input: await fixture('progressive.mkv'),
      },
      0,
      true,
    ],
    [
      'mpeg-ts-remux',
      {
        operation: MEDIA_JOB_OPERATION.remux,
        input: mpegTs,
      },
      tsVideoStart,
      true,
    ],
    [
      'segmented-mpeg-ts-remux',
      { operation: MEDIA_JOB_OPERATION.remux, input: segmentedTs },
      tsVideoStart,
      true,
    ],
    [
      'segmented-mpeg-ts-combine',
      {
        operation: MEDIA_JOB_OPERATION.combine,
        video: segmentedTs,
        audio: segmentedTs,
      },
      tsVideoStart,
      true,
    ],
    [
      'mixed-container-combine',
      {
        operation: MEDIA_JOB_OPERATION.combine,
        video: segmentedTs,
        audio: fragmentedAudio,
      },
      1 / 6,
    ],
    [
      'aligned-mixed-container-combine',
      {
        operation: MEDIA_JOB_OPERATION.combine,
        video: segmentedTs,
        audio: fragmentedAudio,
        timeline: 'align-starts',
      },
      0,
    ],
    [
      'vfr-mp4-flv',
      { operation: MEDIA_JOB_OPERATION.concat, inputs: [vfr, vfrFlv] },
      0,
    ],
    [
      'vfr-flv-mp4',
      { operation: MEDIA_JOB_OPERATION.concat, inputs: [vfrFlv, vfr] },
      0,
    ],
  ]

  const av1 = document
    .createElement('video')
    .canPlayType('video/mp4; codecs="av01.0.00M.10"')
    ? await fixture('av1-main10.mp4')
    : null

  if (av1) {
    playbackCases.push([
      'av1-av',
      {
        operation: MEDIA_JOB_OPERATION.combine,
        video: av1,
        audio,
      },
      0,
    ])
  }

  for (const [label, job, firstFrame, playToEnd = false] of playbackCases) {
    add(label, async options => {
      const result = await runMediaJob(job, options)

      try {
        const actual = await playbackTiming(result.file, {
          label,
          playToEnd,
          // AV1 can require active playback before Chrome presents a frame.
          waitForInitialFrame: label !== 'av1-av',
        })

        assert(
          Math.abs(actual.firstFrame - firstFrame) < 0.00005,
          `${label}: first-frame timestamp ${actual.firstFrame} differs from ${firstFrame}`,
        )
        assert(
          Math.abs(actual.duration - result.duration) < 0.001,
          `${label}: browser duration ${actual.duration} differs from job duration ${result.duration}`,
        )

        return {
          playback: label,
          ...actual,
        }
      } finally {
        await result.dispose()
      }
    })
  }

  const switchedTs = await fixture('rendition-switch.mpegts')
  const renditionCases = [
    {
      label: 'mpeg-ts-rendition-switches',
      blob: switchedTs,
      segmentOffsets: [0, 31396, 51888],
      widths: [96, 48, 96],
    },
    {
      label: 'mpeg-ts-rendition-upshift',
      blob: switchedTs.slice(31396),
      segmentOffsets: [0, 51888 - 31396],
      widths: [48, 96],
    },
  ]

  for (const { label, blob, segmentOffsets, widths } of renditionCases) {
    add(label, async options => {
      const renditionSwitches = segmentOffsets
        .slice(1)
        .map((_, index) => index + 1)
      const switching = runMediaJob(
        {
          operation: MEDIA_JOB_OPERATION.remux,
          input: {
            blob,
            segmentOffsets,
            allowContinuityCounterReset: true,
            renditionSwitches,
          },
        },
        options,
      )

      renditionSwitches.length = 0

      const switched = await switching

      try {
        const observedWidths: number[] = []
        const actual = await playbackTiming(switched.file, {
          label,
          playToEnd: true,
          onFrame(_, { width }) {
            if (width !== observedWidths.at(-1)) {
              observedWidths.push(width)
            }
          },
        })

        assert(
          observedWidths.join() === widths.join(),
          `Expected AVC frame widths ${widths.join()}, got ${observedWidths.join()}`,
        )

        return {
          playback: label,
          ...actual,
        }
      } finally {
        await switched.dispose()
      }
    })
  }

  if (av1) {
    add('av1-splice-gap', options => verifyAv1Splice(av1, audio, options))
  }

  const encoderConfig = {
    codec: 'mp4a.40.2',
    sampleRate: 48_000,
    numberOfChannels: 2,
    bitrate: 160_000,
  }

  const hasAudio = typeof AudioContext !== 'undefined'
  const hasAac =
    hasAudio &&
    typeof AudioEncoder !== 'undefined' &&
    (await AudioEncoder.isConfigSupported(encoderConfig)).supported === true
  const hasMp3 =
    hasAac &&
    typeof AudioDecoder !== 'undefined' &&
    (
      await AudioDecoder.isConfigSupported({
        codec: 'mp3',
        sampleRate: 44_100,
        numberOfChannels: 1,
      })
    ).supported === true

  function addAudio(
    name: string,
    supported: boolean,
    run: (
      context: AudioContext,
      options: BrowserOptions,
    ) => Promise<Record<string, unknown>>,
  ) {
    add(
      name,
      async options => {
        const context = new AudioContext()

        try {
          return await run(context, options)
        } finally {
          await context.close()
        }
      },
      supported,
    )
  }

  addAudio('edited-audio-copy', hasAudio, (context, options) =>
    verifyEditedAudio(context, options, false),
  )
  addAudio('edited-audio-normalized', hasAac, (context, options) =>
    verifyEditedAudio(context, options, true),
  )
  addAudio('mkv-preroll-normalized', hasAac, verifyMkvPreroll)
  addAudio('offset-normalized-audio', hasAac, (context, options) =>
    verifyOffsetAudio(context, options, video),
  )
  addAudio('normalized-mixed-audio', hasAac, (context, options) =>
    verifyMixedAudio(context, options, video),
  )
  addAudio('normalized-mp3-preroll', hasMp3, verifyMp3Preroll)

  add('fractional-av-round-trip', async options => {
    const fractionalAv = await fixture('fractional-av.mp4')
    const concatenated = await runMediaJob(
      {
        operation: MEDIA_JOB_OPERATION.concat,
        inputs: Array.from({ length: 16 }, () => fractionalAv),
      },
      options,
    )

    try {
      assert(
        concatenated.file.size > 1024 * 1024,
        'Fractional A/V output did not flush its initial OPFS page',
      )
      const repeated = await runMediaJob(
        { operation: MEDIA_JOB_OPERATION.remux, input: concatenated.file },
        options,
      )

      try {
        assert(
          repeated.bytesProcessed === concatenated.bytesProcessed &&
            Math.abs(repeated.duration - concatenated.duration) < 0.001,
          'Fractional A/V changed during repeated remux',
        )

        return {
          operation: 'fractional-av-round-trip',
          size: concatenated.file.size,
        }
      } finally {
        await repeated.dispose()
      }
    } finally {
      await concatenated.dispose()
    }
  })

  for (const mutation of [
    'inputs',
    'options',
    'inherited-job',
    'inherited-options',
  ]) {
    add(`captured job: ${mutation}`, async ({ createWorker, directory }) => {
      const inputs = [audio, audio]
      const job: MediaJob =
        mutation === 'inherited-job'
          ? Object.create({ operation: MEDIA_JOB_OPERATION.concat, inputs })
          : { operation: MEDIA_JOB_OPERATION.concat, inputs }
      const options: BrowserOptions =
        mutation === 'inherited-options'
          ? Object.create({ createWorker, directory })
          : { createWorker, directory }
      const pending = runMediaJob(job, options)

      if (mutation === 'inputs') {
        inputs.length = 0
      } else if (mutation === 'options') {
        options.createWorker = () => {
          throw new Error(
            'Changed Worker factory must not affect an active job',
          )
        }
      }

      const result = await pending

      assert(
        Math.abs(result.duration - 3.6) < 0.001,
        'Active job lost its submitted inputs',
      )
      await result.dispose()
      assert(
        (await listNames(directory)).length === 0,
        'Captured job left temporary files',
      )

      return {
        capturedJob: mutation,
        cleanup: 'clean',
      }
    })
  }

  const lostTsPacket = 6956

  const invalidInputs: [string, RemuxInput, string, RemuxErrorCode][] = [
    [
      'truncated',
      video.slice(0, video.size - 1),
      'sample payload',
      'INVALID_INPUT',
    ],
    ['no-video', audio, 'required video track', 'MISSING_REQUIRED_TRACK'],
    [
      'cut-mp3',
      await fixture('leading-delta-mp3.mp4'),
      'normalizeAudio',
      'UNSUPPORTED_MEDIA_FEATURE',
    ],
    [
      'segmented-mpeg-ts-packet-loss',
      {
        ...segmentedTs,
        blob: new Blob([
          tsBytes.subarray(0, lostTsPacket),
          tsBytes.subarray(lostTsPacket + tsPacketSize),
        ]),
      },
      'continuity counter is out of sequence. (segment 1, PID 257, byte offset 6956)',
      'INVALID_INPUT',
    ],
  ]

  for (const [label, input, message, code] of invalidInputs) {
    add(`invalid input: ${label}`, async ({ createWorker, directory }) => {
      let failure

      try {
        await runMediaJob(
          {
            operation: MEDIA_JOB_OPERATION.remux,
            input,
            tracks: REMUX_TRACK_SELECTION.videoWithOptionalAudio,
          },
          { createWorker, directory },
        )
      } catch (error) {
        failure = error
      }

      assert(
        isRemuxError(failure) &&
          failure.code === code &&
          failure.message.includes(message),
        `Invalid ${label} input did not preserve its media error`,
      )
      assert(
        (await listNames(directory)).length === 0,
        'Invalid input left temporary files',
      )

      return {
        invalidInput: label,
        code,
        cleanup: 'clean',
      }
    })
  }

  add('cancellation', async ({ createWorker, directory }) => {
    const controller = new AbortController()

    try {
      await runMediaJob(
        {
          operation: MEDIA_JOB_OPERATION.concat,
          inputs: Array.from({ length: 25 }, () => video),
        },
        {
          createWorker,
          directory,
          signal: controller.signal,
          onProgress(event) {
            if (event.phase === 'remux') {
              controller.abort(new DOMException('test abort', 'AbortError'))
            }
          },
        },
      )

      throw new Error('Cancellation did not reject')
    } catch (error) {
      if (!(
        error instanceof DOMException &&
        error.name === 'AbortError' &&
        !isRemuxError(error)
      )) {
        throw error
      }
    }

    assert(
      (await listNames(directory)).length === 0,
      'Cancellation left temporary files',
    )

    return {
      cancellation: 'clean',
    }
  })

  const failures: [string, () => Worker][] = [
    [
      'factory failure',
      () => {
        throw new Error('factory failure')
      },
    ],
    [
      'startup failure',
      () => {
        const worker = new Worker(new URL('./crash.ts', import.meta.url), {
          type: 'module',
        })

        worker.addEventListener('error', event => event.preventDefault(), {
          once: true,
        })

        return worker
      },
    ],
  ]

  for (const [name, createWorker] of failures) {
    add(`Worker ${name}`, async ({ directory }) => {
      let failure

      try {
        await runMediaJob(
          { operation: MEDIA_JOB_OPERATION.remux, input: video },
          { createWorker, directory },
        )
      } catch (error) {
        failure = error
      }

      assert(
        failure instanceof Error && failure.message.includes(name),
        `Unexpected Worker error: ${String(failure)}`,
      )
      assert(
        (await listNames(directory)).length === 0,
        'Failed Worker left files',
      )

      return {
        workerFailure: 'clean',
      }
    })
  }

  add('concurrent jobs', async ({ createWorker, directory }) => {
    // Two simultaneous jobs must use exclusive files and leave no locks behind.
    const concurrent = await Promise.all(
      [1, 2].map(() =>
        runMediaJob(
          { operation: MEDIA_JOB_OPERATION.remux, input: audio },
          { createWorker, directory },
        ),
      ),
    )

    await Promise.all(concurrent.map(result => result.dispose()))
    assert(
      (await listNames(directory)).length === 0,
      'Concurrent jobs left files',
    )

    return {
      concurrency: 'clean',
    }
  })

  return checks
}
