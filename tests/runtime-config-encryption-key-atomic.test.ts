import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'runtime-config-key-atomic-'),
);

vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const runtimeConfig = await import('../src/runtime-config.js');
const channelSecrets = await import('../src/channel-account-secrets.js');

const configDir = path.join(root, 'config');
const keyFile = path.join(configDir, 'claude-provider.key');

function decryptChannelPayload(
  keyHex: string,
  payload: { iv: string; tag: string; data: string },
): Record<string, string> {
  const key = Buffer.from(keyHex.trim(), 'hex');
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(payload.iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  return JSON.parse(
    Buffer.concat([
      decipher.update(Buffer.from(payload.data, 'base64')),
      decipher.final(),
    ]).toString('utf8'),
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(configDir, { recursive: true, force: true });
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  for (const provider of runtimeConfig.getProviders()) {
    runtimeConfig.deleteProvider(provider.id);
  }
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('runtime-config getOrCreateEncryptionKey atomic creation', () => {
  test('first creation publishes 0o600 key with no .tmp leftovers and round-trips secrets', () => {
    expect(fs.existsSync(keyFile)).toBe(false);

    const created = runtimeConfig.createProvider({
      name: 'FirstKeyProbe',
      type: 'third_party',
      anthropicBaseUrl: 'https://example.test',
      anthropicAuthToken: 'first-secret-token',
      enabled: false,
    });

    expect(fs.existsSync(keyFile)).toBe(true);
    const keyHex = fs.readFileSync(keyFile, 'utf8').trim();
    expect(keyHex).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== 'win32') {
      expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    }
    expect(
      fs.readdirSync(configDir).filter((entry) => entry.endsWith('.tmp')),
    ).toEqual([]);

    const reloaded = runtimeConfig
      .getProviders()
      .find((provider) => provider.id === created.id);
    expect(reloaded?.anthropicAuthToken).toBe('first-secret-token');
  });

  test('TOCTOU create after channel publish adopts existing key without overwriting it', () => {
    const ref = channelSecrets.channelAccountSecretRef('key-atomic-probe');
    channelSecrets.saveChannelAccountSecret(ref, {
      botToken: 'secret-channel-token',
    });
    const published = fs.readFileSync(keyFile, 'utf8');
    const secretPath = path.join(
      configDir,
      'channel-accounts',
      'key-atomic-probe.json',
    );
    const ciphertext = JSON.parse(fs.readFileSync(secretPath, 'utf8')) as {
      iv: string;
      tag: string;
      data: string;
    };

    // Simulate lost race: existsSync observed false, file is now present.
    const realExistsSync = fs.existsSync.bind(fs);
    vi.spyOn(fs, 'existsSync').mockImplementation((target) => {
      if (path.resolve(String(target)) === path.resolve(keyFile)) return false;
      return realExistsSync(target);
    });

    const created = runtimeConfig.createProvider({
      name: 'RaceProbe',
      type: 'third_party',
      anthropicBaseUrl: 'https://example.test',
      anthropicAuthToken: 'fake-token',
      enabled: false,
    });

    const after = fs.readFileSync(keyFile, 'utf8');
    expect(after).toBe(published);
    expect(decryptChannelPayload(after, ciphertext).botToken).toBe(
      'secret-channel-token',
    );
    expect(channelSecrets.loadChannelAccountSecret(ref)?.botToken).toBe(
      'secret-channel-token',
    );
    expect(
      runtimeConfig
        .getProviders()
        .find((provider) => provider.id === created.id)?.anthropicAuthToken,
    ).toBe('fake-token');
    expect(
      fs.readdirSync(configDir).filter((entry) => entry.endsWith('.tmp')),
    ).toEqual([]);
  });

  test('non-EEXIST linkSync error propagates and cleans up its temp key file', () => {
    const linkSpy = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied'), {
        code: 'EACCES',
      });
    });

    try {
      expect(() =>
        runtimeConfig.createProvider({
          name: 'LinkFailProbe',
          type: 'third_party',
          anthropicBaseUrl: 'https://example.test',
          anthropicAuthToken: 'should-not-persist',
          enabled: false,
        }),
      ).toThrow('EACCES');
    } finally {
      linkSpy.mockRestore();
    }

    expect(fs.existsSync(keyFile)).toBe(false);
    expect(
      fs.readdirSync(configDir).filter((entry) => entry.endsWith('.tmp')),
    ).toEqual([]);
  });
});
