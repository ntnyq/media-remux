import { expect, test, vi } from 'vitest'
import { runMediaJob } from '../../src'
import { installMediaWorker, type MediaWorkerScope } from '../../src/worker'

function jobDirectory() {
  const removeEntry = vi
    .fn<FileSystemDirectoryHandle['removeEntry']>()
    .mockResolvedValue(undefined)
  const directory = {
    async getDirectoryHandle() {
      return {
        async getFileHandle() {
          return {}
        },
        async getDirectoryHandle() {
          return {}
        },
      }
    },
    removeEntry,
  } as unknown as FileSystemDirectoryHandle

  return {
    directory,
    removeEntry,
  }
}

test('a request deserialization failure ends the job and consumes the Worker slot', async () => {
  const { directory, removeEntry } = jobDirectory()
  const listeners = new Map<string, (event: MessageEvent<unknown>) => void>()
  const terminate = vi.fn<Worker['terminate']>()
  const worker = Object.assign(new EventTarget(), {
    terminate,
    postMessage() {
      listeners.get('messageerror')?.(new MessageEvent('messageerror'))
      listeners.get('message')?.(new MessageEvent('message'))
    },
  })
  const postMessage = vi.fn<MediaWorkerScope['postMessage']>(data => {
    worker.dispatchEvent(new MessageEvent('message', { data }))
  })
  const uninstall = installMediaWorker({
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener(type, listener) {
      expect(listeners.get(type)).toBe(listener)
      listeners.delete(type)
    },
    postMessage,
  })

  await expect(
    runMediaJob(
      { operation: 'remux', input: new Blob(['media']) },
      { directory, createWorker: () => worker as unknown as Worker },
    ),
  ).rejects.toThrow('Cannot deserialize media Worker request.')
  expect(postMessage).toHaveBeenCalledTimes(1)
  expect(terminate).toHaveBeenCalledTimes(1)
  expect(removeEntry).toHaveBeenCalledTimes(1)
  uninstall()
  expect(listeners.size).toBe(0)
})

test('rolls back the first Worker listener if the second registration fails', () => {
  const failure = new Error('Registration failed')
  const removeEventListener = vi.fn<MediaWorkerScope['removeEventListener']>()

  expect(() =>
    installMediaWorker({
      addEventListener(type) {
        if (type === 'messageerror') {
          throw failure
        }
      },
      removeEventListener,
      postMessage: vi.fn<MediaWorkerScope['postMessage']>(),
    }),
  ).toThrow(failure)
  expect(removeEventListener).toHaveBeenCalledWith(
    'message',
    expect.any(Function),
  )
})

test('terminates the Worker once when cancelled during creation', async () => {
  const { directory, removeEntry } = jobDirectory()
  const controller = new AbortController()
  const terminate = vi.fn<Worker['terminate']>()
  const postMessage = vi.fn<Worker['postMessage']>()

  await expect(
    runMediaJob(
      { operation: 'remux', input: new Blob(['media']) },
      {
        directory,
        signal: controller.signal,
        createWorker() {
          controller.abort()

          return Object.assign(new EventTarget(), {
            terminate,
            postMessage,
          }) as unknown as Worker
        },
      },
    ),
  ).rejects.toMatchObject({ name: 'AbortError' })
  expect(postMessage).not.toHaveBeenCalled()
  expect(terminate).toHaveBeenCalledTimes(1)
  expect(removeEntry).toHaveBeenCalledTimes(1)
})

test('retries a transient OPFS cleanup error up to five times', async () => {
  vi.useFakeTimers()

  try {
    const failure = new Error('Could not open output')
    const locked = new DOMException(
      'Still locked',
      'NoModificationAllowedError',
    )
    const removeEntry = vi.fn<() => Promise<void>>().mockRejectedValue(locked)
    const directory = {
      async getDirectoryHandle() {
        return {
          async getFileHandle() {
            throw failure
          },
        }
      },
      removeEntry,
    } as unknown as FileSystemDirectoryHandle
    const result = runMediaJob(
      { operation: 'remux', input: new Blob(['media']) },
      { directory, createWorker: vi.fn<() => Worker>() },
    )

    await Promise.all([
      expect(result).rejects.toMatchObject({ errors: [failure, locked] }),
      vi.runAllTimersAsync(),
    ])
    expect(removeEntry).toHaveBeenCalledTimes(6)
  } finally {
    vi.useRealTimers()
  }
})

test('reports OPFS as unavailable when navigator has no directory method', async () => {
  vi.stubGlobal('navigator', { storage: {} })

  try {
    const createWorker = vi.fn<() => Worker>()

    await expect(
      runMediaJob(
        { operation: 'remux', input: new Blob(['media']) },
        { createWorker },
      ),
    ).rejects.toThrow(/OPFS is unavailable/u)
    expect(createWorker).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})
