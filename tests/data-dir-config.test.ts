import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';

const DEFAULT_DATA_DIR = path.resolve('data');

async function load(value: string | undefined) {
  vi.resetModules();
  vi.stubEnv('HAPPYCLAW_DATA_DIR', value);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { DATA_DIR, GROUPS_DIR, STORE_DIR } = await import('../src/config.js');
  return {
    dataDir: DATA_DIR,
    storeDir: STORE_DIR,
    groupsDir: GROUPS_DIR,
    warnings: warn.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes('HAPPYCLAW_DATA_DIR')),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('HAPPYCLAW_DATA_DIR', () => {
  test.each([undefined, '', '  '])(
    'unset (%j) keeps data/ inside the project',
    async (value) => {
      expect(await load(value)).toEqual({
        dataDir: DEFAULT_DATA_DIR,
        storeDir: path.join(DEFAULT_DATA_DIR, 'db'),
        groupsDir: path.join(DEFAULT_DATA_DIR, 'groups'),
        warnings: [],
      });
    },
  );

  test('an absolute path replaces DATA_DIR, STORE_DIR, and GROUPS_DIR, normalized', async () => {
    expect(await load(' /var/lib/happyclaw/../happyclaw/data ')).toEqual({
      dataDir: '/var/lib/happyclaw/data',
      storeDir: '/var/lib/happyclaw/data/db',
      groupsDir: '/var/lib/happyclaw/data/groups',
      warnings: [],
    });
  });

  test.each(['data-alt', './runtime/data', '~/happyclaw-data'])(
    'the relative path %j is reported and ignored',
    async (value) => {
      const result = await load(value);
      expect(result.dataDir).toBe(DEFAULT_DATA_DIR);
      expect(result.storeDir).toBe(path.join(DEFAULT_DATA_DIR, 'db'));
      expect(result.groupsDir).toBe(path.join(DEFAULT_DATA_DIR, 'groups'));
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain(value);
      expect(result.warnings[0]).toContain(DEFAULT_DATA_DIR);
    },
  );
});

describe('maintenance scripts honor HAPPYCLAW_DATA_DIR', () => {
  const scriptPath = path.resolve('scripts', 'deployment-mode.mjs');

  test('scripts/deployment-mode.mjs reads system-settings.json from HAPPYCLAW_DATA_DIR (env and .env) and ignores relative overrides', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-data-dir-test-'));
    try {
      const externalData = path.join(tmp, 'external-data');
      fs.mkdirSync(path.join(externalData, 'config'), { recursive: true });
      fs.writeFileSync(
        path.join(externalData, 'config', 'system-settings.json'),
        JSON.stringify({ deploymentMode: 'single_user_host' }),
      );

      const cleanEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
      };

      // 1) Process env override
      const fromEnv = execFileSync('node', [scriptPath, tmp], {
        env: { ...cleanEnv, HAPPYCLAW_DATA_DIR: externalData },
        encoding: 'utf8',
      }).trim();
      expect(fromEnv).toBe('single_user_host');

      // 2) .env override when process env is unset
      fs.writeFileSync(
        path.join(tmp, '.env'),
        `HAPPYCLAW_DATA_DIR=${externalData}\n`,
      );
      const fromDotEnv = execFileSync('node', [scriptPath, tmp], {
        env: cleanEnv,
        encoding: 'utf8',
      }).trim();
      expect(fromDotEnv).toBe('single_user_host');

      // 3) Relative override is ignored (falls back to <root>/data -> multi_user)
      const ignoredRelative = execFileSync('node', [scriptPath, tmp], {
        env: { ...cleanEnv, HAPPYCLAW_DATA_DIR: 'external-data' },
        encoding: 'utf8',
      }).trim();
      expect(ignoredRelative).toBe('multi_user');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
