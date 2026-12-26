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
    validateForOwner: security.validateOwnerAdditionalMounts,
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

  describe('member-owned workspaces', () => {
    const alice = { id: 'alice', role: 'member', status: 'active' } as const;
    const admin = { id: 'root', role: 'admin', status: 'active' } as const;
    const workspace = { name: 'member-workspace', is_home: false };
    const members = path.join(allowedRoot, 'members');
    const aliceRoot = path.join(members, 'alice');

    beforeEach(() => {
      fs.rmSync(members, { recursive: true, force: true });
      fs.mkdirSync(path.join(aliceRoot, 'work'), { recursive: true });
      fs.mkdirSync(path.join(members, 'bob'), { recursive: true });
    });

    const listing = (
      root: string,
      allowReadWrite = true,
      ids: string[] = ['alice'],
    ): AllowedRootInput => ({
      path: root,
      allowReadWrite,
      allowedUserIds: ids,
    });

    async function decide(
      hostPath: string,
      options: {
        readonly?: boolean;
        owner?: Parameters<
          Awaited<ReturnType<typeof loadStrictValidator>>['validateForOwner']
        >[2];
        isHome?: boolean;
      } = {},
    ): Promise<string> {
      const { validateForOwner, ValidationError } = await loadStrictValidator();
      try {
        const [validated] = validateForOwner(
          [mount(hostPath, 'nas', options.readonly ?? false)],
          { ...workspace, is_home: options.isHome ?? false },
          'owner' in options ? options.owner : alice,
        );
        return `${validated.hostPath}${validated.readonly ? ':ro' : ''}`;
      } catch (err) {
        expect(err).toBeInstanceOf(ValidationError);
        return (err as Error).message;
      }
    }

    test('may mount a root that lists the owner, stored without the member list', async () => {
      writePolicy([listing(aliceRoot, true, [' alice '])]);
      const { validateForOwner } = await loadStrictValidator();
      const [validated] = validateForOwner(
        [mount(aliceRoot, 'nas', false)],
        workspace,
        alice,
      );
      expect(validated.persisted).toEqual({
        hostPath: aliceRoot,
        containerPath: 'nas',
        readonly: false,
      });
    });

    test.each([
      ['a trailing slash', `${aliceRoot}/`],
      ['dot segments that stay on the root', `${aliceRoot}/work/..`],
    ])('accepts the root spelled with %s', async (_label, hostPath) => {
      writePolicy([listing(`${aliceRoot}/`)]);
      expect(await decide(hostPath)).toBe(aliceRoot);
    });

    test('may not mount a directory below the root, which another container could swap for a link', async () => {
      writePolicy([listing(aliceRoot)]);
      expect(await decide(path.join(aliceRoot, 'work'))).toMatch(
        /members can write to/,
      );
      // Members may reach a read-only root's directories some other way (SMB).
      writePolicy([listing(aliceRoot, false)]);
      expect(
        await decide(path.join(aliceRoot, 'work'), { readonly: true }),
      ).toMatch(/only an allowed root/);
      writePolicy([listing(aliceRoot)]);
      // An administrator still may.
      expect(await decide(path.join(aliceRoot, 'work'), { owner: admin })).toBe(
        path.join(aliceRoot, 'work'),
      );
    });

    test('may not climb out of the root with dot segments', async () => {
      writePolicy([
        listing(aliceRoot),
        listing(path.join(members, 'bob'), true, ['bob']),
      ]);
      expect(await decide(`${aliceRoot}/../bob`)).toMatch(/does not list/);
      expect(await decide(`${aliceRoot}/..`)).toMatch(/not under any/);
    });

    test('may not use a root swapped for a symbolic link, or configured through one', async () => {
      const outside = path.join(members, 'bob');
      writePolicy([listing(aliceRoot)]);
      fs.rmSync(aliceRoot, { recursive: true });
      fs.symlinkSync(outside, aliceRoot, 'dir');
      expect(await decide(aliceRoot)).toMatch(/configured by its real path/);
      expect(await decide(outside)).toMatch(/configured by its real path/);
      // Administrators keep resolving links as before.
      expect(await decide(aliceRoot, { owner: admin })).toBe(outside);
    });

    test('may not mount a root holding one that does not list the owner', async () => {
      const finance = path.join(aliceRoot, 'finance');
      writePolicy([listing(aliceRoot), listing(finance, true, ['bob'])]);
      // Counts even before the directory exists: it would appear in the mount.
      expect(await decide(aliceRoot)).toMatch(/does not list/);
      fs.mkdirSync(finance);
      expect(await decide(aliceRoot)).toMatch(/does not list/);
      expect(await decide(aliceRoot, { readonly: true })).toMatch(
        /does not list/,
      );
      expect(await decide(aliceRoot, { owner: admin })).toBe(aliceRoot);
    });

    test('may mount a root holding a read-only one only read-only', async () => {
      const archive = path.join(aliceRoot, 'archive');
      fs.mkdirSync(archive);
      writePolicy([listing(aliceRoot), listing(archive, false)]);
      expect(await decide(aliceRoot)).toMatch(/read-only allowed root/);
      expect(await decide(aliceRoot, { readonly: true })).toBe(
        `${aliceRoot}:ro`,
      );
    });

    test('may not mount a root below another that members can write to', async () => {
      const inner = path.join(aliceRoot, 'work');
      writePolicy([listing(aliceRoot), listing(inner)]);
      expect(await decide(aliceRoot)).toBe(aliceRoot);
      expect(await decide(inner)).toMatch(/members can write to/);
      // Another member writing above it could swap it just as well.
      writePolicy([listing(aliceRoot, true, ['bob']), listing(inner)]);
      expect(await decide(inner)).toMatch(/members can write to/);
      // Nobody but administrators reaches the outer root here.
      writePolicy([
        { path: allowedRoot, allowReadWrite: true },
        listing(inner),
      ]);
      expect(await decide(inner)).toBe(inner);
    });

    test('gets the strictest of duplicate entries for one directory', async () => {
      writePolicy([listing(aliceRoot), listing(`${aliceRoot}/`, false)]);
      expect(await decide(aliceRoot)).toMatch(/read-only allowed root/);
      writePolicy([listing(aliceRoot), listing(aliceRoot, true, ['bob'])]);
      expect(await decide(aliceRoot)).toMatch(/does not list/);
    });

    test('does not match another spelling of the root, and still sees nested roots spelled differently', async () => {
      const upper = path.join(members, 'ALICE');
      writePolicy([listing(aliceRoot)]);
      expect(await decide(upper)).toMatch(/does not exist|not under any/);

      // A case-insensitive file system answers for both spellings with one
      // inode. Stand in for it, since the test file system may not be one.
      const realStat = fs.statSync;
      const spy = vi
        .spyOn(fs, 'statSync')
        .mockImplementation(((target: string, ...rest: unknown[]) =>
          (realStat as any)(
            String(target).replace(upper, aliceRoot),
            ...rest,
          )) as typeof fs.statSync);
      try {
        writePolicy([
          listing(aliceRoot),
          listing(path.join(upper, 'finance'), true, ['bob']),
        ]);
        expect(await decide(aliceRoot)).toMatch(/does not list/);
      } finally {
        spy.mockRestore();
      }
    });

    test('is not the main workspace, even as the owner Home', async () => {
      const policy = JSON.parse(
        JSON.stringify({
          allowedRoots: [listing(aliceRoot)],
          blockedPatterns: [],
          nonMainReadOnly: true,
        }),
      );
      fs.writeFileSync(allowlistPath, JSON.stringify(policy));
      expect(await decide(aliceRoot, { isHome: true })).toMatch(
        /non-main workspaces/,
      );
      expect(await decide(aliceRoot, { isHome: true, readonly: true })).toBe(
        `${aliceRoot}:ro`,
      );
      expect(await decide(aliceRoot, { isHome: true, owner: admin })).toBe(
        aliceRoot,
      );
    });

    test.each([
      ['another member', { ...alice, id: 'bob' }],
      ['a member whose id differs in case', { ...alice, id: 'Alice' }],
      ['a disabled member', { ...alice, status: 'disabled' as const }],
      ['a deleted member', { ...alice, status: 'deleted' as const }],
      ['a guest', { ...alice, role: 'guest' as const }],
      ['a disabled administrator', { ...admin, status: 'disabled' as const }],
      ['no owner', undefined],
    ])('refuses %s', async (_label, owner) => {
      writePolicy([listing(aliceRoot)]);
      expect(await decide(aliceRoot, { owner })).toMatch(/allowedUserIds/);
    });

    test('takes a single directory name as the target', async () => {
      writePolicy([listing(aliceRoot)]);
      const { validateForOwner } = await loadStrictValidator();
      const at = (target: string, owner: typeof alice | typeof admin) =>
        validateForOwner([mount(aliceRoot, target)], workspace, owner);
      expect(at('nas', alice)).toHaveLength(1);
      expect(() => at('a/nas', alice)).toThrow(/single directory name/);
      expect(at('a/nas', admin)).toHaveLength(1);
    });

    test('refuses the whole set when one mount or a storage source is not allowed', async () => {
      writePolicy(
        [listing(aliceRoot), listing(path.join(members, 'bob'), true, ['bob'])],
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
      const { validateForOwner } = await loadStrictValidator();
      const storage = { source: 'nas', containerPath: 'share' };
      for (const extra of [mount(path.join(members, 'bob'), 'bob'), storage]) {
        expect(() =>
          validateForOwner([mount(aliceRoot, 'nas'), extra], workspace, alice),
        ).toThrow(/does not list|administrator owner/);
      }
      expect(validateForOwner([storage], workspace, admin)).toHaveLength(1);
    });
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
