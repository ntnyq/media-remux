/* oxlint-disable no-await-in-loop -- Benchmark runs and fixture writes must finish before the next measurement. */
import {
  MEDIA_JOB_OPERATION,
  REMUX_TRACK_SELECTION,
  runMediaJob,
  type RemuxProgress,
} from 'media-remux'

/**
 * Runs serially to avoid overlapping Workers and disk contention.
 * Input loading is deliberately excluded from the timer.
 *
 * @param inputs - Named media Blobs to benchmark.
 * @param rounds - Number of serial runs for each input.
 * @returns Browser information and timing rows for every run.
 */
export async function benchmark(
  inputs: { name: string; blob: Blob }[],
  rounds = 3,
) {
  const output = document.querySelector('#result')!
  const rows = []
  const root = await navigator.storage.getDirectory()
  const directoryName = `media-remux-benchmark-${crypto.randomUUID()}`
  const directory = await root.getDirectoryHandle(directoryName, {
    create: true,
  })

  try {
    for (const { name, blob } of inputs) {
      // Stage outside the timer so packet reads use an OPFS-backed File.
      const handle = await directory.getFileHandle('input.media', {
        create: true,
      })
      const writer = await handle.createWritable()

      await writer.write(blob)
      await writer.close()
      const input = await handle.getFile()

      for (let round = 0; round < rounds; round++) {
        const started = performance.now()
        const phases: Partial<Record<RemuxProgress['phase'], number>> = {}
        const result = await runMediaJob(
          {
            operation: MEDIA_JOB_OPERATION.remux,
            input,
            tracks: REMUX_TRACK_SELECTION.all,
          },
          {
            createWorker() {
              return new Worker(new URL('./worker.ts', import.meta.url), {
                type: 'module',
              })
            },
            onProgress(event) {
              phases[event.phase] ??= performance.now() - started
            },
          },
        )
        const elapsedMs = performance.now() - started

        await result.dispose()
        rows.push({
          name,
          round: round + 1,
          inputBytes: blob.size,
          outputBytes: result.file.size,
          payloadBytes: result.bytesProcessed,
          elapsedMs,
          inspectMs: (phases.remux ?? elapsedMs) - (phases.inspect ?? 0),
          copyMs: (phases.finalize ?? elapsedMs) - (phases.remux ?? 0),
          finalizeMs: elapsedMs - (phases.finalize ?? elapsedMs),
          mibPerSecond: blob.size / 1024 ** 2 / (elapsedMs / 1000),
          duration: result.duration,
        })
        output.textContent = JSON.stringify(
          { status: 'running', rows },
          null,
          2,
        )
      }
    }
  } finally {
    await root.removeEntry(directoryName, { recursive: true })
  }

  const report = {
    status: 'passed',
    inputStorage: 'opfs',
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency,
    rows,
  }

  output.textContent = JSON.stringify(report, null, 2)

  return report
}

document.querySelector('#run')?.addEventListener('click', async () => {
  const inputs = Array.from(
    document.querySelector<HTMLInputElement>('#files')?.files ?? [],
  ).map(blob => ({
    name: blob.name,
    blob,
  }))

  try {
    await benchmark(inputs)
  } catch (error) {
    document.querySelector('#result')!.textContent = JSON.stringify({
      status: 'failed',
      message: String(error),
      stack: error instanceof Error ? error.stack : undefined,
    })
  }
})
