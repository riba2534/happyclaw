import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

const TEST_ROOT =
  process.env.HAPPYCLAW_MOUNT_SECURITY_STRICT_TEST_DIR ??
  (() => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'happyclaw-mount-security-strict-'),
    );
    process.env.HAPPYCLAW_MOUNT_SECURITY_STRICT_TEST_DIR = dir;
    return dir;
  })();
const allowlistPath = path.join(TEST_ROOT, 'mount-allowlist.json');
const allowedRoot = path.join(TEST_ROOT, 'allowed');
const outsideRoot = path.join(TEST_ROOT, 'outside');

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    MOUNT_ALLOWLIST_PATH: path.join(
      process.env.HAPPYCLAW_MOUNT_SECURITY_STRICT_TEST_DIR!,
      'mount-allowlist.json',
    ),
  };
});

vi.mock('../src/logger.js', () => ({
  logger: {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  },
}));

type AllowedRootInput = {
  path: string;
  allowReadWrite: boolean;
  description?: string;
  nfsDirectMount?: unknown;
  allowedUserIds?: unknown;
};

function writePolicy(
  roots: AllowedRootInput[],
  blockedPatterns: string[] = ['blocked'],
  storageSources?: unknown[],
): void {
  fs.writeFileSync(
    allowlistPath,
    JSON.stringify({
      allowedRoots: roots,
      blockedPatterns,
      nonMainReadOnly: false,
      ...(storageSources ? { storageSources } : {}),
    }),
  );
}

async function loadStrictValidator() {
  vi.resetModules();
  const security = await import('../src/mount-security.js');
  return {
    validate: security.validateAdditionalMountsStrict,
    ValidationError: security.AdditionalMountValidationError,
    canOwnerUse: security.canOwnerUseAdditionalMounts,
  };
}

function mount(
  hostPath: string,
  containerPath: string,
  readonly: boolean = true,
) {
  return { hostPath, containerPath, readonly };
}

beforeAll(() => {
  fs.mkdirSync(allowedRoot, { recursive: true });
  fs.mkdirSync(outsideRoot, { recursive: true });
});

beforeEach(() => {
  fs.rmSync(allowlistPath, { force: true });
});

describe.sequential('validateAdditionalMountsStrict', () => {
  test('returns canonical runtime and persistence forms', async () => {
    const source = path.join(allowedRoot, 'canonical');
    fs.mkdirSync(source, { recursive: true });
    writePolicy([{ path: allowedRoot, allowReadWrite: false }]);
    const { validate } = await loadStrictValidator();

    const result = validate(
      [
        mount(
          path.join(allowedRoot, '..', path.basename(allowedRoot), 'canonical'),
          'project/data',
        ),
      ],
      'canonical-workspace',
      false,
    );

    expect(result).toEqual([
      {
        hostPath: fs.realpathSync(source),
        containerPath: '/workspace/extra/project/data',
        readonly: true,
        persisted: {
          hostPath: fs.realpathSync(source),
          containerPath: 'project/data',
          readonly: true,
        },
      },
    ]);
  });

  test.each([
    null,
    {},
    'mounts',
    [null],
    [{}],
    [{ hostPath: 42, containerPath: 'target', readonly: true }],
    [{ hostPath: allowedRoot, readonly: true }],
    [{ hostPath: allowedRoot, containerPath: 42, readonly: true }],
    [{ hostPath: allowedRoot, containerPath: 'target', readonly: 'yes' }],
    [{ hostPath: allowedRoot, containerPath: 'target', extra: true }],
  ])('rejects malformed persisted shape %#', async (raw) => {
    writePolicy([{ path: allowedRoot, allowReadWrite: false }]);
    const { validate, ValidationError } = await loadStrictValidator();

    expect(() => validate(raw, 'malformed-workspace', false)).toThrow(
      ValidationError,
    );
  });

  test('rejects an invalid allowlist instead of widening access', async () => {
    fs.writeFileSync(
      allowlistPath,
      JSON.stringify({
        allowedRoots: [{ path: allowedRoot, allowReadWrite: 'yes' }],
        blockedPatterns: [],
        nonMainReadOnly: false,
      }),
    );
    const { validate, ValidationError } = await loadStrictValidator();

    expect(() =>
      validate([mount(allowedRoot, 'target')], 'invalid-policy', false),
    ).toThrow(ValidationError);
  });

  test.each(['/proc', '/sys', '/dev', '/run'])(
    'hard-denies privileged source %s even when root is allowlisted',
    async (privilegedPath) => {
      if (!fs.existsSync(privilegedPath)) return;
      writePolicy([{ path: '/', allowReadWrite: true }], []);
      const { validate, ValidationError } = await loadStrictValidator();

      expect(() =>
        validate(
          [mount(privilegedPath, path.basename(privilegedPath))],
          'hard-deny-workspace',
          false,
        ),
      ).toThrow(ValidationError);
    },
  );

  test('rejects read-write instead of silently downgrading it', async () => {
    const source = path.join(allowedRoot, 'readonly-root');
    fs.mkdirSync(source, { recursive: true });
    writePolicy([{ path: allowedRoot, allowReadWrite: false }]);
    const { validate, ValidationError } = await loadStrictValidator();

    expect(() =>
      validate(
        [mount(source, 'readonly-root', false)],
        'readonly-workspace',
        false,
      ),
    ).toThrow(ValidationError);
  });

  test.each([
    ['colon', path.join(allowedRoot, 'colon:name')],
    ['control character', path.join(allowedRoot, 'control\u0007name')],
  ])('rejects a host path containing a %s', async (_label, hostPath) => {
    fs.mkdirSync(hostPath, { recursive: true });
    writePolicy([{ path: allowedRoot, allowReadWrite: false }]);
    const { validate, ValidationError } = await loadStrictValidator();

    expect(() =>
      validate(
        [mount(hostPath, 'unsafe-host-path')],
        'unsafe-host-path-workspace',
        false,
      ),
    ).toThrow(ValidationError);
  });

  test('is all-or-nothing when one of several mounts is invalid', async () => {
    const valid = path.join(allowedRoot, 'valid-in-batch');
    const invalid = path.join(allowedRoot, 'missing-in-batch');
    fs.mkdirSync(valid, { recursive: true });
    fs.rmSync(invalid, { recursive: true, force: true });
    writePolicy([{ path: allowedRoot, allowReadWrite: false }]);
    const { validate, ValidationError } = await loadStrictValidator();

    expect(() =>
      validate(
        [mount(valid, 'valid'), mount(invalid, 'invalid')],
        'atomic-workspace',
        false,
      ),
    ).toThrow(ValidationError);
  });

  test('hot-reloads a tightened allowlist in the same process', async () => {
    const source = path.join(allowedRoot, 'hot-reload');
    fs.mkdirSync(source, { recursive: true });
    writePolicy([{ path: allowedRoot, allowReadWrite: false }]);
    const { validate, ValidationError } = await loadStrictValidator();

    expect(
      validate([mount(source, 'hot-reload')], 'hot-reload-workspace', false),
    ).toHaveLength(1);

    writePolicy([{ path: outsideRoot, allowReadWrite: false }]);
    const future = new Date(Date.now() + 2_000);
    fs.utimesSync(allowlistPath, future, future);

    expect(() =>
      validate([mount(source, 'hot-reload')], 'hot-reload-workspace', false),
    ).toThrow(ValidationError);
  });

  test('revalidation fails after a previously valid directory is deleted', async () => {
    const source = path.join(allowedRoot, 'deleted-after-validation');
    fs.mkdirSync(source, { recursive: true });
    writePolicy([{ path: allowedRoot, allowReadWrite: false }]);
    const { validate, ValidationError } = await loadStrictValidator();
    const mounts = [mount(source, 'deleted')];

    expect(validate(mounts, 'deleted-workspace', false)).toHaveLength(1);
    fs.rmSync(source, { recursive: true, force: true });

    expect(() => validate(mounts, 'deleted-workspace', false)).toThrow(
      ValidationError,
    );
  });

  test('revalidation fails after a directory is replaced by an escaping symlink', async () => {
    const source = path.join(allowedRoot, 'replaced-after-validation');
    const outside = path.join(outsideRoot, 'replacement-target');
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    writePolicy([{ path: allowedRoot, allowReadWrite: false }]);
    const { validate, ValidationError } = await loadStrictValidator();
    const mounts = [mount(source, 'replaced')];

    expect(validate(mounts, 'replaced-workspace', false)).toHaveLength(1);
    fs.rmSync(source, { recursive: true, force: true });
    fs.symlinkSync(outside, source, 'dir');

    expect(() => validate(mounts, 'replaced-workspace', false)).toThrow(
      ValidationError,
    );
  });

  test('resolves a storage-source mount next to a host directory', async () => {
    const source = path.join(allowedRoot, 'beside-storage');
    fs.mkdirSync(source, { recursive: true });
    writePolicy(
      [{ path: allowedRoot, allowReadWrite: false }],
      ['blocked'],
      [
        {
          id: 'nas',
          type: 'nfs',
          server: 'nas.lan',
          exportPath: '/export',
          allowReadWrite: true,
        },
      ],
    );
    const { validate } = await loadStrictValidator();

    expect(
      validate(
        [
          mount(source, 'local'),
          {
            source: 'nas',
            subPath: 'team/a/',
            containerPath: 'nas/team',
            readonly: false,
          },
        ],
        'storage-workspace',
        false,
      )[1],
    ).toEqual({
      hostPath: 'nfs://nas.lan/export/team/a',
      containerPath: '/workspace/extra/nas/team',
      readonly: false,
      storage: {
        type: 'nfs',
        server: 'nas.lan',
        device: '/export/team/a',
        options: 'nfsvers=3,proto=tcp,hard,nolock',
      },
      persisted: {
        source: 'nas',
        subPath: 'team/a',
        containerPath: 'nas/team',
        readonly: false,
      },
    });
  });

  test.each([
    [{ source: 'missing', containerPath: 'x' }],
    [{ source: 'nas', containerPath: 'x', hostPath: '/tmp' }],
    [{ source: 'nas', subPath: '../up', containerPath: 'x' }],
    [{ source: 'nas', containerPath: '/abs' }],
    [{ source: 'nas', subPath: 7, containerPath: 'x' }],
    [{ source: 'nas', subPath: 'alice/.ssh', containerPath: 'x' }],
    [{ source: 'nas', subPath: 'team/credentials/a', containerPath: 'x' }],
    [{ source: 'nas', subPath: 'team/blocked', containerPath: 'x' }],
  ])('rejects an invalid storage-source mount %#', async (raw) => {
    writePolicy(
      [{ path: allowedRoot, allowReadWrite: false }],
      ['blocked'],
      [
        {
          id: 'nas',
          type: 'nfs',
          server: 'nas.lan',
          exportPath: '/export',
          allowReadWrite: true,
        },
      ],
    );
    const { validate, ValidationError } = await loadStrictValidator();
    expect(() => validate([raw], 'bad-storage', false)).toThrow(
      ValidationError,
    );
  });

  test('a storage source removed from the allowlist stops old workspaces', async () => {
    const policy = (sources: unknown[]) =>
      writePolicy(
        [{ path: allowedRoot, allowReadWrite: false }],
        ['blocked'],
        sources,
      );
    policy([
      {
        id: 'nas',
        type: 'nfs',
        server: 'nas.lan',
        exportPath: '/e',
        allowReadWrite: false,
      },
    ]);
    const { validate, ValidationError } = await loadStrictValidator();
    const mounts = [{ source: 'nas', containerPath: 'nas' }];
    expect(validate(mounts, 'storage-revoked', false)).toHaveLength(1);
    policy([]);
    expect(() => validate(mounts, 'storage-revoked', false)).toThrow(
      ValidationError,
    );
  });

  test('host directories stay binds unless their allowed root opts into NFS direct mounts', async () => {
    const plain = path.join(allowedRoot, 'nfs-plain');
    const direct = path.join(allowedRoot, 'nfs-direct', 'proj');
    fs.mkdirSync(plain, { recursive: true });
    fs.mkdirSync(direct, { recursive: true });
    const directRoot = path.join(allowedRoot, 'nfs-direct');
    writePolicy([
      { path: allowedRoot, allowReadWrite: false },
      { path: directRoot, allowReadWrite: false, nfsDirectMount: true },
    ]);
    const { validate } = await loadStrictValidator();

    const [plainMount, directMount] = validate(
      [mount(plain, 'plain'), mount(direct, 'direct')],
      'nfs-direct-workspace',
      false,
    );
    expect(plainMount).not.toHaveProperty('nfsDirectMountRoot');
    expect(directMount.nfsDirectMountRoot).toBe(directRoot);
    // The switch lives in the allowlist only, never in the workspace config.
    expect(directMount.persisted).toEqual({
      hostPath: fs.realpathSync(direct),
      containerPath: 'direct',
      readonly: true,
    });
  });

  test('rejects an allowlist whose nfsDirectMount is not a boolean', async () => {
    const source = path.join(allowedRoot, 'nfs-flag');
    fs.mkdirSync(source, { recursive: true });
    writePolicy([
      { path: allowedRoot, allowReadWrite: false, nfsDirectMount: 'yes' },
    ]);
    const { validate, ValidationError } = await loadStrictValidator();
    expect(() =>
      validate([mount(source, 'flag')], 'nfs-flag-workspace', false),
    ).toThrow(ValidationError);
  });

  test('members may use host directories only under roots that list them', async () => {
    const memberRoot = path.join(allowedRoot, 'members', 'swg');
    const memberDir = path.join(memberRoot, 'work');
    const sharedDir = path.join(allowedRoot, 'members-shared');
    fs.mkdirSync(memberDir, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });
    writePolicy([
      { path: allowedRoot, allowReadWrite: true },
      {
        path: memberRoot,
        allowReadWrite: true,
        allowedUserIds: [' member-1 '],
      },
    ]);
    const { validate, canOwnerUse } = await loadStrictValidator();

    const own = validate(
      [mount(memberDir, 'nas', false)],
      'member-workspace',
      true,
    );
    expect(own[0].allowedUserIds).toEqual(['member-1']);
    // The member list stays in the allowlist, never in the workspace config.
    expect(own[0].persisted).toEqual({
      hostPath: fs.realpathSync(memberDir),
      containerPath: 'nas',
      readonly: false,
    });
    const mixed = validate(
      [mount(memberDir, 'nas'), mount(sharedDir, 'shared')],
      'member-workspace',
      true,
    );

    const member = {
      id: 'member-1',
      role: 'member',
      status: 'active',
    } as const;
    expect(canOwnerUse(member, own)).toBe(true);
    expect(canOwnerUse(member, mixed)).toBe(false);
    expect(canOwnerUse({ ...member, id: 'member-2' }, own)).toBe(false);
    expect(canOwnerUse({ ...member, status: 'disabled' }, own)).toBe(false);
    expect(canOwnerUse({ ...member, role: 'guest' }, own)).toBe(false);
    expect(canOwnerUse({ role: 'member', status: 'active' }, own)).toBe(false);
    expect(canOwnerUse(undefined, own)).toBe(false);
    expect(
      canOwnerUse({ id: 'admin-1', role: 'admin', status: 'active' }, mixed),
    ).toBe(true);
    expect(
      canOwnerUse({ id: 'admin-1', role: 'admin', status: 'disabled' }, own),
    ).toBe(false);
  });

  test('storage sources stay administrator-only for members', async () => {
    const { canOwnerUse } = await loadStrictValidator();
    const storageMount = {
      hostPath: 'nfs://nas/export',
      containerPath: '/workspace/extra/nas',
      readonly: true,
      storage: { type: 'nfs' },
      allowedUserIds: ['member-1'],
      persisted: { source: 'nas', containerPath: 'nas', readonly: true },
    } as unknown as Parameters<typeof canOwnerUse>[1][number];
    expect(
      canOwnerUse({ id: 'member-1', role: 'member', status: 'active' }, [
        storageMount,
      ]),
    ).toBe(false);
  });

  test('rejects an allowlist whose allowedUserIds is not a list of ids', async () => {
    const source = path.join(allowedRoot, 'member-flag');
    fs.mkdirSync(source, { recursive: true });
    for (const allowedUserIds of ['member-1', [''], [42]]) {
      writePolicy([
        { path: allowedRoot, allowReadWrite: false, allowedUserIds },
      ]);
      const { validate, ValidationError } = await loadStrictValidator();
      expect(() =>
        validate([mount(source, 'flag')], 'member-flag-workspace', false),
      ).toThrow(ValidationError);
    }
  });
});
