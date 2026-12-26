import path from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';

const DEFAULT_PATH = path.resolve('config', 'mount-allowlist.json');

async function load(value: string | undefined) {
  vi.resetModules();
  vi.stubEnv('MOUNT_ALLOWLIST_PATH', value);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { MOUNT_ALLOWLIST_PATH } = await import('../src/config.js');
  return {
    path: MOUNT_ALLOWLIST_PATH,
    warnings: warn.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes('MOUNT_ALLOWLIST_PATH')),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('MOUNT_ALLOWLIST_PATH', () => {
  test.each([undefined, '', '  '])(
    'unset (%j) keeps the file in the project',
    async (value) => {
      expect(await load(value)).toEqual({ path: DEFAULT_PATH, warnings: [] });
    },
  );

  test('an absolute path replaces it, normalized', async () => {
    expect(await load(' /etc/happyclaw/../happyclaw/mounts.json ')).toEqual({
      path: '/etc/happyclaw/mounts.json',
      warnings: [],
    });
  });

  test.each(['mounts.json', './config/other.json', '~/mounts.json'])(
    'the relative path %j is reported and ignored',
    async (value) => {
      const result = await load(value);
      expect(result.path).toBe(DEFAULT_PATH);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain(value);
      expect(result.warnings[0]).toContain(DEFAULT_PATH);
    },
  );
});
