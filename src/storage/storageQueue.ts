/**
 * Serializes operations for one store. A failed operation prevents subsequent
 * work, while disposal can still drain the queue and close the store's files.
 *
 * @param closedMessage - Diagnostic for operations submitted after disposal starts.
 * @param closeFiles - Releases the store's files once all accepted work has settled.
 * @returns A typed operation queue and a shared disposal function.
 */
export function createStorageQueue(
  closedMessage: string,
  closeFiles: () => Promise<void>,
) {
  let queue = Promise.resolve()
  let failure: { error: unknown } | undefined
  let disposal: Promise<void> | undefined

  /**
   * Runs an operation after all preceding operations have succeeded.
   *
   * @template Result - Successful operation result.
   * @param operation - Deferred work for this store.
   * @returns A promise resolving to the operation result.
   * @throws The first operation failure, or InvalidStateError after disposal starts.
   */
  function enqueueOperation<Result>(
    operation: () => Promise<Result>,
  ): Promise<Result> {
    if (disposal) {
      return Promise.reject(
        new DOMException(closedMessage, 'InvalidStateError'),
      )
    }

    const result = queue.then(() => {
      if (failure) {
        throw failure.error
      }

      return operation()
    })

    // The tail must settle successfully even when the caller receives a rejection.
    queue = result.then(
      () => undefined,
      (error: unknown) => {
        failure ??= { error }
      },
    )

    return result
  }

  /**
   * Stops accepting work and closes files after previously accepted operations.
   *
   * @returns The same completion promise for all disposal attempts.
   * @throws If closing the backing files fails.
   */
  function dispose() {
    return (disposal ??= queue.then(closeFiles))
  }

  return {
    enqueueOperation,
    dispose,
  }
}
