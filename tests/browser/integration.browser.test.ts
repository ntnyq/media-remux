import { expect, test } from 'vitest'
import { browserChecks, runBrowserCheck } from './run'

test.each(await browserChecks())('$name', async check => {
  expect(check.supported, `Missing codec support for ${check.name}`).toBe(true)
  await runBrowserCheck(check.run)
})
