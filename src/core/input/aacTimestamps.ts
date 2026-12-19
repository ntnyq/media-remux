/**
 * Restores the AAC sample clock between rounded container timestamps. Two
 * rounded timestamps can differ from their exact interval by less than one
 * tick. Larger deviations start a new run so real gaps remain visible.
 *
 * @param frameDuration - Duration of one AAC frame in seconds.
 * @param tick - Container timestamp resolution in seconds.
 * @returns A resolver for each block's timestamp and first frame index.
 */
export function createAacTimestampResolver(
  frameDuration: number,
  tick: number,
) {
  const roundingLimit = Math.min(tick, frameDuration / 2)
  let origin = 0
  let originSequence = 0

  return (timestamp: number, sequence: number) => {
    const expected = origin + (sequence - originSequence) * frameDuration

    if (sequence > 0 && Math.abs(timestamp - expected) + 1e-9 < roundingLimit) {
      return expected
    }

    origin = timestamp
    originSequence = sequence

    return timestamp
  }
}
