import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';

const DEFAULT_DATA_DIR = path.resolve('data');

async function load(value: string | undefined) {
  vi.resetModules();
  vi.stubEnv('HAPPYCLAW_DATA_DIR', value);
  // config.ts would otherwise create a real session secret on import.
  vi.stubEnv('WEB_SESSION_SECRET', 'test-only');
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

  test('a filesystem root is never a data directory', async () => {
    await expect(load('/var/..')).rejects.toThrow(/Invalid HAPPYCLAW_DATA_DIR/);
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

  test('the service and offline commands use the same quoted .env path', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-offline-'));
    const external = path.join(tmp, 'external data');
    const cwd = path.join(tmp, 'install');
    const env = { PATH: process.env.PATH, HOME: tmp, LOG_LEVEL: 'silent' };
    const run = (script: string, ...args: string[]) =>
      execFileSync(
        process.execPath,
        [
          path.resolve('node_modules/tsx/dist/cli.mjs'),
          path.resolve(script),
          ...args,
        ],
        {
          cwd,
          env,
          encoding: 'utf8',
        },
      );
    try {
      fs.mkdirSync(cwd);
      fs.writeFileSync(
        path.join(cwd, '.env'),
        `export HAPPYCLAW_DATA_DIR=" ${external} " # installed here\n`,
      );
      const config = path.resolve('src/config.ts');
      const load = path.resolve('src/load-env.ts');
      expect(
        execFileSync(
          process.execPath,
          [
            '--import',
            path.resolve('node_modules/tsx/dist/loader.mjs'),
            '--input-type=module',
            '-e',
            `import '${load}'; import { DATA_DIR } from '${config}'; process.stdout.write(DATA_DIR);`,
          ],
          { cwd, env, encoding: 'utf8' },
        ),
      ).toBe(external);
      expect(
        fs.existsSync(path.join(external, 'config', 'session-secret.key')),
      ).toBe(true);
      expect(run('src/reset-admin.ts', 'tester', 'test-password')).toContain(
        'Created admin account: tester',
      );
      expect(run('src/reset-admin.ts', 'tester', 'test-password')).toContain(
        'Reset admin account: tester',
      );
      const check = JSON.parse(
        run('scripts/legacy-main-session-report.ts', '--check'),
      );
      expect(check).toMatchObject({
        readOnly: true,
        database: path.join(external, 'db', 'messages.db'),
      });
      expect(run('scripts/externalize-message-images.ts')).toContain(
        path.join(external, 'attachments'),
      );
      const legacy = path.join(external, 'groups', 'user-global', 'test');
      fs.mkdirSync(legacy, { recursive: true });
      fs.writeFileSync(path.join(legacy, 'HEARTBEAT.md'), 'old');
      run('scripts/cleanup-heartbeat.ts');
      expect(fs.readdirSync(legacy)).toEqual([]);
      expect(fs.readdirSync(cwd)).toEqual(['.env']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test('standalone skill installation and catalog validation agree on the .env path', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-skill-data-'));
    const cwd = path.join(tmp, 'install');
    const external = path.join(tmp, 'external skills');
    const catalog = path.join(external, 'builtin-skills');
    const env = { HOME: tmp, TMPDIR: tmp, PATH: process.env.PATH };
    try {
      fs.mkdirSync(path.join(cwd, 'scripts'), { recursive: true });
      fs.copyFileSync(
        path.resolve('scripts/install-host-tools.sh'),
        path.join(cwd, 'scripts/install-host-tools.sh'),
      );
      fs.symlinkSync(path.resolve('src'), path.join(cwd, 'src'));
      fs.writeFileSync(
        path.join(cwd, '.env'),
        `HAPPYCLAW_DATA_DIR="${external}"\n`,
      );
      // Stop before the download. No network or installation in this test.
      const result = spawnSync(
        'bash',
        [
          '-c',
          'curl() { return 42; }; source "$0" skills',
          'scripts/install-host-tools.sh',
        ],
        {
          cwd,
          env,
          encoding: 'utf8',
        },
      );
      expect(result.status, result.stderr).toBe(42);
      expect(result.stdout).toContain(catalog);
      fs.mkdirSync(path.join(catalog, 'alpha'), { recursive: true });
      fs.writeFileSync(path.join(catalog, 'alpha', 'SKILL.md'), '# alpha');
      for (const action of ['write', 'validate']) {
        execFileSync(
          process.execPath,
          [path.resolve('scripts/builtin-skill-catalog.mjs'), action],
          { cwd, env },
        );
      }
      expect(fs.existsSync(path.join(catalog, '.catalog.json'))).toBe(true);
      expect(fs.existsSync(path.join(cwd, 'data'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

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
