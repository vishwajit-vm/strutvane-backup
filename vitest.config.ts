import { defineConfig, mergeConfig } from 'vitest/config'
import { sharedConfig } from './vitest.shared.ts'

// Every suite runs without Docker: SQLite (`node:sqlite`, through the framework's real driver) and
// PGlite (real PostgreSQL in WebAssembly) run in process; the HTTP tests boot a real Application.
export default mergeConfig(
  sharedConfig,
  defineConfig({
    test: {
      testTimeout: 30_000,
      hookTimeout: 60_000,
    },
  }),
)
