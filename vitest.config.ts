import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globals: false,
    // Keep room for child processes and durable filesystem tests on Windows CI.
    maxWorkers: process.env.CI === 'true' && process.platform === 'win32' ? 2 : undefined,
  },
})
