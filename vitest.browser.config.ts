import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    browser: {
      enabled: true,
      headless: true,
      instances: [
        {
          browser: 'chromium',
          provider: playwright({
            launchOptions: { channel: 'chrome' },
          }),
        },
        {
          browser: 'webkit',
          // WebKit needs persistent storage for OPFS. Vitest disables it for parallel files.
          fileParallelism: false,
          include: ['tests/browser/opfs.browser.test.ts'],
          provider: playwright({ persistentContext: true }),
        },
      ],
    },
    include: ['tests/browser/**/*.browser.test.ts'],
    testTimeout: 45_000,
  },
})
