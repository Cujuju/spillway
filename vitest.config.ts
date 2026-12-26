import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

// Shared CI runners are contended. Larger fixtures declare their own budget.
const CI_TEST_TIMEOUT_MS = 30_000;
// Keep disk-heavy fixtures from competing with other test files on Windows CI.
const WINDOWS_CI_WORKERS = 1;

// Every git a test spawns ignores the machine's config: global hooks cost seconds per commit on Windows (#512).
const EMPTY_GIT_CONFIG = join(tmpdir(), 'spillway-test-gitconfig');
writeFileSync(EMPTY_GIT_CONFIG, '');
const HERMETIC_GIT_ENV = {
  GIT_CONFIG_GLOBAL: EMPTY_GIT_CONFIG,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

export default defineConfig({
  resolve: { alias: { '@shared': resolve('src/shared'), '@': resolve('src/renderer/src') } },
  // `cujuju-source`: toolkit packages run from src/, as typecheck reads them. `browser`: Solid's reactive build, not its server renderer.
  ssr: { resolve: { conditions: ['cujuju-source', 'browser'] } },
  test: {
    include: ['src/**/*.test.ts', 'mobile/src/**/*.test.ts', 'scripts/**/*.test.mts', 'appVersion.test.ts'], environment: 'node',
    env: HERMETIC_GIT_ENV,
    setupFiles: ['src/main/vitest.setup.ts'],
    ...(process.env.CI ? { testTimeout: CI_TEST_TIMEOUT_MS } : {}),
    ...(process.env.CI && process.platform === 'win32' ? { maxWorkers: WINDOWS_CI_WORKERS } : {}),
  },
});
