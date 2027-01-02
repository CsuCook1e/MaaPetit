import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const fromRoot = (relativePath: string): string =>
  fileURLToPath(new URL(relativePath, import.meta.url));

/**
 * Frontend unit tests run in a plain Node environment.
 *
 * appStore.ts pulls in modules that touch `window`/`localStorage`, so those are
 * redirected to the small stubs in tests/stubs. It uses no service: a test of the
 * store needs no stand-in for one.
 * `@/i18n` is the real module (synchronous init, no localStorage required).
 * `@/stores/configFile` and `@/stores/credentials`
 * are mocked per-test with `vi.mock` instead, because the sanitize test needs
 * the real configFile implementation.
 */
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@\/themes$/, replacement: fromRoot('./tests/stubs/themes.ts') },
      {
        find: /^@\/stores\/appearanceStorage$/,
        replacement: fromRoot('./tests/stubs/appearanceStorage.ts'),
      },
      { find: /^@\/utils\/logStdout$/, replacement: fromRoot('./tests/stubs/logStdout.ts') },
      { find: /^@resource-data\//, replacement: fromRoot('../resource/data/') },
      { find: /^@\//, replacement: fromRoot('./src/') },
    ],
  },
  define: {
    __MXU_VERSION__: JSON.stringify('test'),
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    setupFiles: ['./tests/setup.ts'],
    restoreMocks: true,
  },
});
