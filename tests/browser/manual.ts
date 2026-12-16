/* oxlint-disable no-await-in-loop -- Run browser checks serially. */
import { browserChecks, runBrowserCheck } from './run'

document.querySelector('#run')?.addEventListener('click', async () => {
  const output = document.querySelector('#result')!
  const checks = []

  output.textContent = 'Running'

  try {
    for (const check of await browserChecks()) {
      if (check.supported) {
        checks.push(await runBrowserCheck(check.run))
      }
    }

    output.textContent = JSON.stringify({ status: 'passed', checks }, null, 2)
  } catch (error) {
    output.textContent = JSON.stringify(
      {
        status: 'failed',
        message: String(error),
        stack: error instanceof Error ? error.stack : undefined,
        checks,
      },
      null,
      2,
    )
  }
})
