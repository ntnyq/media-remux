import { expect, test } from 'vitest'
import { remuxVideoOnly, runBrowserCheck } from './run'

test('OPFS: remux video only and clean up Worker files', async () => {
  const result = await runBrowserCheck(remuxVideoOnly)

  expect(result.duration).toBeCloseTo(2, 3)
})
