import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, test, vi } from 'vitest';

const tmpDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'system-settings-normalize-'),
);
process.env.CONTAINER_TIMEOUT = '-5';
process.env.MAX_CONCURRENT_CONTAINERS = '999';
process.env.ADMIN_HOST_ONLY_MODE = 'true';
process.env.TURN_TRACE_RETENTION_DAYS = '7';

vi.mock('../src/config.js', () => ({
  ASSISTANT_NAME: 'HappyClaw',
  DATA_DIR: tmpDir,
}));

const warn = vi.fn();
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
}));

const runtime = await import('../src/runtime-config.js');

afterAll(() => {
  delete process.env.CONTAINER_TIMEOUT;
  delete process.env.MAX_CONCURRENT_CONTAINERS;
  delete process.env.ADMIN_HOST_ONLY_MODE;
  delete process.env.TURN_TRACE_RETENTION_DAYS;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('system settings normalization', () => {
  test('env, API save, and file reads share the same bounds', () => {
    const fromEnv = runtime.getSystemSettings();
    expect(fromEnv.containerTimeout).toBe(60_000);
    expect(fromEnv.maxConcurrentContainers).toBe(100);
    expect(fromEnv.adminHostOnlyMode).toBe(true);
    expect(fromEnv.turnTraceRetentionDays).toBe(7);
    expect(fromEnv.endedSessionRetentionDays).toBe(30);

    const saved = runtime.saveSystemSettings({
      mainAgentAutoCompactPercentage: 95,
    } as any);
    expect(saved.mainAgentAutoCompactPercentage).toBe(90);

    // 0 keeps the data for good; a negative value must not mean "all of it".
    const kept = runtime.saveSystemSettings({
      turnTraceRetentionDays: 0,
      endedSessionRetentionDays: -1,
    });
    expect(kept.turnTraceRetentionDays).toBe(0);
    expect(kept.endedSessionRetentionDays).toBe(0);

    const settingsFile = path.join(tmpDir, 'config', 'system-settings.json');
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({ ...saved, loginLockoutMinutes: 999_999 }),
    );
    const future = new Date(Date.now() + 2_000);
    fs.utimesSync(settingsFile, future, future);
    expect(runtime.getSystemSettings().loginLockoutMinutes).toBe(1_440);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        invalidFields: expect.arrayContaining(['loginLockoutMinutes']),
      }),
      'Normalized invalid system settings',
    );
  });
});
