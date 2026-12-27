import { defineConfig } from 'vitest/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Override the deployment's environment before any config imports (which can
// create a session secret), with fresh sibling roots even for parallel runs.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'happyclaw-vitest-'));
process.once('exit', () =>
  fs.rmSync(scratch, { recursive: true, force: true }),
);

// Scope vitest's root-level discovery to project tests only.
// `data/` holds the user's agent scratch workspaces (gitignored) which can
// contain nested projects with their own test suites; vitest does not respect
// .gitignore, so we must exclude explicitly.
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./web/src', import.meta.url)),
      react: fileURLToPath(
        new URL('./web/node_modules/react', import.meta.url),
      ),
      'react-dom': fileURLToPath(
        new URL('./web/node_modules/react-dom', import.meta.url),
      ),
      'react-router-dom': fileURLToPath(
        new URL('./web/node_modules/react-router-dom', import.meta.url),
      ),
    },
  },
  test: {
    setupFiles: ['./tests/setup/keychain-default-store.ts'],
    // Runtime state that would otherwise default into the real data/ dir.
    env: {
      HAPPYCLAW_CODEX_INSTALLATION_ID_FILE: '',
      HAPPYCLAW_WORKSPACE_ROOT: path.join(scratch, 'workspaces'),
      HAPPYCLAW_DATA_DIR: path.join(scratch, 'data'),
      HAPPYCLAW_MIGRATION_BACKUP_DIR: '',
    },
    // An override can also put runtime workspaces in a non-default folder
    // inside the checkout. Never discover tests in those nested projects.
    include: [
      '{tests,web/src,web/tests,container/agent-runner/tests}/**/*.{test,spec}.?(c|m)[jt]s?(x)',
    ],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      'data/**',
      '.claude/**',
      'web/tests/e2e/**',
    ],
  },
});
