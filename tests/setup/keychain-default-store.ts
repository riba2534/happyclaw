import { vi } from 'vitest';

// The default wrappers are the only production entry points that construct the
// real macOS Keychain store. Keep them inert for the test suite while retaining
// the concrete store and pure helpers for tests that inject a fake security
// command runner explicitly.
vi.mock('../../src/macos-keychain-credentials.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../src/macos-keychain-credentials.js')
    >();
  return {
    ...actual,
    syncClaudeKeychainOAuth: async (
      _configDir: string,
      options: Parameters<typeof actual.syncClaudeKeychainOAuth>[1],
    ) => actual.normalizeClaudeAiOauth(options.claudeAiOauth),
    removeClaudeKeychainOAuth: async () => {},
  };
});
