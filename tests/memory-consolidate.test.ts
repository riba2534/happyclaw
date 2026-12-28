import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { MemoryConsolidationApplyOperation as Operation } from '../src/memory-consolidate.js';
import type { WorkspaceMemoryActor } from '../src/memory-service.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'consolidate-'));
const actor: WorkspaceMemoryActor = { id: 'alice', role: 'member' };
let user = actor;
let workspaceJid: string;
let sequence = 0;
const query = vi.fn();
const binding = vi.fn();
vi.mock('../src/config.js', async (original) => ({
  ...(await original<object>()),
  STORE_DIR: root,
  GROUPS_DIR: root,
  DATA_DIR: root,
}));
vi.mock('../src/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/runtime-config.js', async (original) => ({
  ...(await original<object>()),
  getSystemSettings: () => ({ billingEnabled: false }),
}));
vi.mock('../src/container-runner.js', () => ({
  resolveModelBinding: binding,
  modelBindingError: () => null,
}));
vi.mock('../src/sdk-query.js', () => ({ sdkQueryWithUsage: query }));
vi.mock('../src/middleware/auth.js', () => ({
  verifySessionFromHeaders: () => ({ token: 'session' }),
  authMiddleware: async (c: any, next: any) => {
    c.set('user', user);
    await next();
  },
}));
vi.mock('../src/web-context.js', () => ({
  getCachedSessionWithUser: () => ({
    user_id: user.id,
    role: user.role,
    expires_at: '2099-01-01T00:00:00Z',
  }),
}));
vi.mock('../src/guest-accounts.js', () => ({
  getGuestAccountState: () => ({ valid: true }),
}));
const db = await import('../src/db.js');
const service = await import('../src/memory-service.js');
const store = await import('../src/memory-store.js');
const {
  previewWorkspaceMemoryConsolidation: preview,
  applyWorkspaceMemoryConsolidation: apply,
  detectSensitiveSecret,
} = await import('../src/memory-consolidate.js');
const { guestGuardMiddleware } =
  await import('../src/middleware/guest-guard.js');
const app = new Hono();
app.use('/api/*', guestGuardMiddleware);
app.route('/api/memory', (await import('../src/routes/memory.js')).default);
let probe: Database.Database;
beforeAll(() => {
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: actor.id,
    username: actor.id,
    display_name: actor.id,
    password_hash: 'unused',
    role: 'member',
    status: 'active',
    created_at: now,
    updated_at: now,
  });
  probe = new Database(path.join(root, 'messages.db'), { readonly: true });
});
afterAll(() => {
  probe.close();
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  user = actor;
  workspaceJid = 'web:consolidate-' + ++sequence;
  db.setRegisteredGroup(workspaceJid, {
    name: workspaceJid,
    folder: workspaceJid.slice(4),
    added_at: new Date().toISOString(),
    created_by: actor.id,
    is_home: false,
  });
});
const context = () => ({
  workspaceJid,
  actor,
  sourceType: 'web_user' as const,
});
function create(content: string, proposal = false) {
  return service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    content,
    proposal,
  }).item.id;
}
function item(itemId: string) {
  return service.getWorkspaceMemory({ ...context(), itemId }).item;
}
const replacement = {
  kind: 'decision' as const,
  title: 'New',
  content: 'new content',
};
function op(action: Operation['action'], ...ids: string[]): Operation {
  return {
    id: ids[0],
    action,
    category: action === 'merge' ? 'duplicate' : 'outdated',
    reason: 'superseded',
    sources: ids.map((itemId) => ({ itemId, expectedRevision: 1 })),
    proposedItem: action === 'forget' ? null : replacement,
  };
}
function post(route: string, body?: unknown) {
  return app.request(
    '/api/memory/workspaces/' +
      encodeURIComponent(workspaceJid) +
      '/consolidate/' +
      route,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
}
const response = (...suggestions: unknown[]) => ({
  text: JSON.stringify({ suggestions }),
  usage: null,
  model: 'fast',
});
const update = {
  category: 'conflict',
  action: 'update',
  sources: ['m1'],
  reason: 'new evidence',
  proposedItem: replacement,
};

test('only the owner can analyze and apply, including behind the guest guard', async () => {
  const operations = [op('forget', create('private'))];
  for (const other of [
    { id: 'alice', role: 'guest' },
    { id: 'bob', role: 'member' },
    { id: 'boss', role: 'admin' },
  ] as const) {
    user = other;
    const request = { workspaceJid, actor: user, operations };
    await expect(preview(request)).rejects.toMatchObject({ code: 'not_found' });
    expect(() => apply(request)).toThrow('Workspace memory not found');
    for (const endpoint of ['preview', 'apply'])
      expect((await post(endpoint, { operations })).status).toBe(
        user.role === 'guest' ? 403 : 404,
      );
  }
});
test('isolates proposals and platform items in both directions', async () => {
  const active = create('active fact');
  const proposed = create('private proposal', true);
  const reserved = store.mutateHappyClawOwnerAddressMemory({
    workspaceJid,
    preferredAddress: 'PrivateName',
    context: { actorId: actor.id, sourceType: 'web_user' },
  }).item.id;
  const result = await preview({
    ...context(),
    runModel: async (prompt) => {
      expect(prompt).not.toMatch(/PrivateName|private proposal/);
      return response(
        { ...update, sources: [proposed] },
        { ...update, sources: [reserved] },
        update,
      );
    },
  });
  expect(result.analyzedCount).toBe(1);
  expect(result.suggestions.map((s) => s.sourceItems[0].id)).toEqual([active]);
  const batch = apply({
    ...context(),
    operations: [op('merge', active, proposed), op('forget', reserved)],
  });
  expect(batch.rejected.map((r) => r.code)).toEqual([
    'non_active_source',
    'protected_system_item',
  ]);
  expect(item(active).revision).toBe(1);
  expect(item(proposed).status).toBe('proposed');
});
test('validates shape, distinct refs, no-ops, overlap and exact IDs', async () => {
  const a = create('A'),
    b = create('B');
  const merge = { ...update, action: 'merge' };
  const result = await preview({
    ...context(),
    runModel: async () =>
      response(
        null,
        merge,
        { ...merge, sources: [a, a] },
        { ...update, sources: [a, b] },
        { ...update, proposedItem: null },
        {
          ...update,
          sources: [a],
          proposedItem: { title: null, kind: 'fact', content: 'A' },
        },
        { ...merge, sources: [a, b] },
        update,
      ),
  });
  expect(result.suggestions).toHaveLength(1);
  expect(result.suggestions[0].sourceItems.map((s) => s.id)).toEqual([a, b]);
  expect(item(a).revision).toBe(1);
});
test('filters credentials in title, content and reason on preview and direct apply', async () => {
  const ids = ['A', 'B', 'C'].map((s) => create(s));
  const secrets = [
    { proposedItem: { ...replacement, title: 'sk-' + 'a'.repeat(28) } },
    { proposedItem: { ...replacement, content: 'ghp_' + 'b'.repeat(22) } },
    { reason: 'password=not-a-real-password' },
  ];
  const result = await preview({
    ...context(),
    runModel: async () =>
      response(...secrets.map((fields) => ({ ...update, ...fields }))),
  });
  expect(result).toMatchObject({ filteredSecretCount: 3, suggestions: [] });
  const batch = apply({
    ...context(),
    operations: ids.map((id, i) => ({ ...op('update', id), ...secrets[i] })),
  });
  expect(batch.rejected.map((r) => r.code)).toEqual([
    'contains_secret:sk_api_key',
    'contains_secret:github_token',
    'contains_secret:credential_assignment',
  ]);
  expect(ids.map((id) => item(id).revision)).toEqual([1, 1, 1]);
  expect(detectSensitiveSecret('password=your_password')).toBeNull();
});
test('accounts even a malformed response before parsing it', async () => {
  create('A');
  await expect(
    preview({
      ...context(),
      runModel: async () => ({
        text: 'bad json',
        model: 'test',
        usage: {
          inputTokens: 11,
          outputTokens: 2,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          costUSD: 0,
          durationMs: 1,
          numTurns: 1,
        },
      }),
    }),
  ).rejects.toMatchObject({ code: 'invalid_request' });
  for (const table of ['usage_events', 'usage_records']) {
    expect(
      probe
        .prepare(
          `SELECT * FROM ${table} WHERE source='memory_consolidate' AND group_folder=?`,
        )
        .get(workspaceJid.slice(4)),
    ).toMatchObject({
      event_id: expect.stringMatching(/^memory-consolidate:/),
      user_id: actor.id,
      input_tokens: 11,
    });
  }
});
test('updates, merges and forgets with snapshots, provenance and rollback', () => {
  const a = create('A'),
    b = create('B'),
    c = create('C'),
    d = create('D');
  const batch = apply({
    ...context(),
    operations: [
      op('update', a),
      op('merge', b, c),
      op('forget', d),
      op('forget', b),
    ],
  });
  expect(batch.rejected[0].code).toBe('duplicate_item_in_batch');
  expect(batch.applied.map((a) => a.forgottenItemIds)).toEqual([[], [c], [d]]);
  expect(item(b)).toMatchObject({
    ...replacement,
    revision: 2,
    provenance: { sourceId: 'memory_consolidate', sourceType: 'web_user' },
  });
  expect([item(c).status, item(d).status]).toEqual(['deleted', 'deleted']);
  expect(
    probe
      .prepare(
        "SELECT action FROM workspace_memory_audit_events WHERE source_id='memory_consolidate' AND workspace_jid=?",
      )
      .all(workspaceJid),
  ).toHaveLength(4);
  const { versions } = service.listWorkspaceMemoryVersions({
    ...context(),
    itemId: a,
  });
  expect(versions).toMatchObject([
    { revision: 2, ...replacement },
    { revision: 1, kind: 'fact', title: null, content: 'A' },
  ]);
  const { kind, title, content } = versions[1];
  expect(
    service.updateWorkspaceMemory({
      ...context(),
      itemId: a,
      expectedRevision: 2,
      kind,
      title,
      content,
    }).item,
  ).toMatchObject({ revision: 3, content: 'A' });
});
test('stale secondary blocks the entire merge while unrelated operations succeed', () => {
  const a = create('A'),
    b = create('B'),
    c = create('C');
  apply({ ...context(), operations: [op('update', b)] });
  const result = apply({
    ...context(),
    operations: [
      op('merge', a, b),
      op('forget', c),
      op('forget', 'wmi_missing'),
    ],
  });
  expect(result.conflicts).toMatchObject([
    { itemId: b, expectedRevision: 1, currentRevision: 2 },
    { currentRevision: null },
  ]);
  expect(item(a)).toMatchObject({ revision: 1, content: 'A' });
  expect(item(c).status).toBe('deleted');
  expect(
    apply({ ...context(), operations: [op('forget', b)] }).conflicts,
  ).toHaveLength(1);
  expect(item(b).status).toBe('active');
});
test('routes fail closed on missing binding, prefer smallFast, validate and apply', async () => {
  const id = create('A');
  binding.mockReturnValueOnce({ connectionMissing: true }).mockReturnValue({
    provider: {
      id: 'p',
      type: 'third_party',
      anthropicApiKey: 'test',
      roles: { smallFast: ' fast ' },
    },
    model: 'large',
  });
  expect((await post('preview')).status).toBe(400);
  expect(query).not.toHaveBeenCalled();
  query.mockResolvedValueOnce({
    ...response(update),
    usage: {
      inputTokens: 2,
      outputTokens: 1,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      costUSD: 0,
      durationMs: 1,
      numTurns: 1,
    },
  });
  const res = await post('preview');
  expect(res.status).toBe(200);
  expect(
    probe
      .prepare(
        'SELECT provider_id FROM usage_event_connections JOIN usage_events USING(event_id) WHERE group_folder=?',
      )
      .get(workspaceJid.slice(4)),
  ).toEqual({ provider_id: 'p' });
  expect(query).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ model: 'fast', customEnv: {} }),
  );
  expect(binding).toHaveBeenCalledWith(
    expect.anything(),
    { groupFolder: workspaceJid.slice(4) },
    { includeSession: false, ownerUserId: actor.id },
  );
  for (const operations of [
    [],
    [op('merge', id)],
    [op('merge', id, id)],
    Array(51).fill(op('forget', id)),
  ])
    expect((await post('apply', { operations })).status).toBe(400);
  expect((await post('apply', { operations: [op('update', id)] })).status).toBe(
    200,
  );
  expect(item(id).revision).toBe(2);
});

test('passes the workspace OAuth account and custom environment to the SDK', async () => {
  create('visible');
  const claudeOAuthCredentials = {
    accessToken: 'bound-access',
    refreshToken: 'bound-refresh',
    expiresAt: Date.now() + 3600000,
    scopes: ['user:inference'],
  };
  const customEnv = { TEST_BOUND_ONLY: 'bound' };
  binding.mockReturnValueOnce({
    provider: {
      id: 'bound',
      type: 'official',
      claudeOAuthCredentials,
      customEnv,
    },
    model: 'fast',
  });
  query.mockResolvedValueOnce(response(update));
  expect((await post('preview')).status).toBe(200);
  expect(query.mock.lastCall?.[1]).toMatchObject({
    providerId: 'bound',
    customEnv,
    providerConfig: { claudeOAuthCredentials },
  });
});

test('filters prefixed env-style and quoted-with-spaces credential assignments while keeping placeholders', async () => {
  const clean = create(
    'DISCORD_TOKEN=placeholder DB_PASSWORD=$DB_PASSWORD API_KEY=${API_KEY} SECRET=<your-secret>',
  );
  create('DISCORD_TOKEN=private-value-123');
  create('DB_PASSWORD=private-value-456');
  create('WEBHOOK_SECRET=private-value-789');
  create('DB_PASSWORD="correct horse battery staple"');
  create('DB_PASSWORD="$trongPassword123!"');
  create('API_KEY=ABCD_1234567890');
  create('DB_PASSWORD=${DB_PASSWORD:-private-value-123}');
  create('DB_PASSWORD=${PREFIX}private-value-456');
  create('DB_PASSWORD=${P:-"private-value-789"}');
  create('DB_PASSWORD=${YOUR_PASSWORD:-private-value-999}');
  create('DB_PASSWORD="placeholder"private-value-123');
  create('DB_PASSWORD=example-F7pns3jHq19');
  create('DB_PASSWORD="my private passphrase"。');
  create('DB_PASSWORD="my private passphrase".');
  create('https://example.com/?key=your_api_key!12345');
  create('https://example.com/?key=your_api_key&auth=private-value-123');
  let prompt = '';
  const res = await preview({
    ...context(),
    runModel: async (p) => {
      prompt = p;
      return response([]);
    },
  });
  expect(res.analyzedCount).toBe(1);
  expect(res.filteredSecretCount).toBe(16);
  expect(prompt).toContain(clean);
  expect(prompt).not.toContain('private-value-123');
  expect(prompt).not.toContain('private-value-456');
  expect(prompt).not.toContain('private-value-789');
  expect(prompt).not.toContain('correct horse battery staple');
  expect(prompt).not.toContain('$trongPassword123!');
  expect(prompt).not.toContain('ABCD_1234567890');

  for (const content of [
    'DB_PASSWORD="correct horse battery staple"',
    'DB_PASSWORD=${PREFIX}private-value-456',
    'DB_PASSWORD=${P:-"private-value-789"}',
  ]) {
    const applied = apply({
      ...context(),
      operations: [
        {
          ...op('update', clean),
          proposedItem: { kind: 'fact', title: 'config', content },
        },
      ],
    });
    expect(applied.applied).toHaveLength(0);
    expect(applied.rejected).toEqual([
      expect.objectContaining({
        code: 'contains_secret:credential_assignment',
      }),
    ]);
  }
});

test('a race after the primary update rolls back the merge including its audit events', () => {
  const a = create('A'),
    b = create('B'),
    c = create('C');
  const forget = vi
    .spyOn(service, 'forgetWorkspaceMemory')
    .mockImplementationOnce(() => {
      throw new service.WorkspaceMemoryServiceError(
        'revision_conflict',
        'changed',
        { currentRevision: 2 },
      );
    });
  try {
    const result = apply({
      ...context(),
      operations: [op('merge', a, b), op('update', c)],
    });
    expect(result.conflicts).toMatchObject([{ itemId: b, currentRevision: 2 }]);
    expect(item(a)).toMatchObject({ revision: 1, content: 'A' });
    expect(item(c).revision).toBe(2);
    expect(
      probe
        .prepare(
          'SELECT action FROM workspace_memory_audit_events WHERE item_id=?',
        )
        .all(a),
    ).toHaveLength(1);
  } finally {
    forget.mockRestore();
  }
});

test('paginates active items and caps the model input at 200', async () => {
  for (let i = 0; i < 201; i++) create('memory ' + i);
  const result = await preview({
    ...context(),
    runModel: async (prompt) => {
      expect(prompt).toContain('"ref":"m200"');
      expect(prompt).not.toContain('"ref":"m201"');
      return response({ ...update, sources: ['m200'] });
    },
  });
  expect(result.analyzedCount).toBe(200);
  expect(result.suggestions).toHaveLength(1);
});

test('excludes secret sources from prompts and refs, including when none remain', async () => {
  const hidden = create('{"api_key":"fake-credential-123"}');
  service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    title: "'password': 'hidden-test-value'",
    content: 'also private',
  });
  const runner = vi.fn();
  expect(await preview({ ...context(), runModel: runner })).toMatchObject({
    filteredSecretCount: 2,
    analyzedCount: 0,
    suggestions: [],
  });
  expect(runner).not.toHaveBeenCalled();
  const safe = create('visible');
  const result = await preview({
    ...context(),
    runModel: async (prompt) => {
      expect(prompt).not.toMatch(/fake-credential|hidden-test|also private/);
      expect(prompt).not.toContain(hidden);
      return response(
        { ...update, sources: [hidden] },
        { ...update, reason: 'password=another-test-value' },
        update,
      );
    },
  });
  expect(result).toMatchObject({
    filteredSecretCount: 3,
    analyzedCount: 1,
    suggestions: [{ sourceItems: [{ id: safe }] }],
  });
});

test.each([
  '{"token":"private-value-123"}',
  'secret=private-value-123',
  'token: private-value-123',
  "{'secret':'private-value-123'}",
])(
  'filters generic credentials in sources and suggestions: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create('token=YOUR_TOKEN');
    const placeholder = {
      ...replacement,
      content: '{"secret":"<placeholder>"}',
    };
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('private-value-123');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('YOUR_TOKEN');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          { ...update, proposedItem: placeholder },
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }], proposedItem: placeholder }],
    });
    const batch = apply({
      ...context(),
      operations: [
        op('update', hidden),
        { ...op('update', safe), proposedItem: unsafe },
      ],
    });
    expect(batch.rejected.map((r) => r.code)).toEqual(
      Array(2).fill('contains_secret:credential_assignment'),
    );
    expect(
      apply({
        ...context(),
        operations: [{ ...op('update', safe), proposedItem: placeholder }],
      }).applied,
    ).toHaveLength(1);
  },
);

test('skips sources whose serialized restore PATCH exceeds 48 KiB', async () => {
  const safe = create('文'.repeat(16000));
  const large = create('文'.repeat(16384));
  const result = await preview({
    ...context(),
    runModel: async (prompt) => {
      expect(prompt).not.toContain(large);
      expect(prompt).toContain(safe);
      return response({ ...update, sources: [large] }, update);
    },
  });
  expect(result).toMatchObject({
    analyzedCount: 1,
    filteredSecretCount: 0,
    suggestions: [{ sourceItems: [{ id: safe }] }],
  });
  expect(
    apply({ ...context(), operations: [op('update', large)] }).rejected,
  ).toMatchObject([{ code: 'source_too_large' }]);
});

test('quoted assignments are blocked on preview and apply but placeholders pass', async () => {
  const contents = [
    '{"api_key":"test-value-123"}',
    "{'password':'test-value-456'}",
    '{"access_token":"your_token"}',
  ];
  const ids = contents.map((_, i) => create('source ' + i));
  const proposed = contents.map((content) => ({ ...replacement, content }));
  const result = await preview({
    ...context(),
    runModel: async () =>
      response(
        ...ids.map((id, i) => ({
          ...update,
          sources: [id],
          proposedItem: proposed[i],
        })),
      ),
  });
  expect(result).toMatchObject({
    filteredSecretCount: 2,
    suggestions: [{ proposedItem: proposed[2] }],
  });
  const batch = apply({
    ...context(),
    operations: ids.map((id, i) => ({
      ...op('update', id),
      proposedItem: proposed[i],
    })),
  });
  expect(batch.rejected.map((r) => r.code)).toEqual(
    Array(2).fill('contains_secret:credential_assignment'),
  );
  expect(batch.applied).toMatchObject([{ id: ids[2] }]);
});

test('billing denial prevents both injected and bound model calls', async () => {
  create('paid analysis');
  const billing = await import('../src/billing.js');
  const check = vi.spyOn(billing, 'checkBillingAccessFresh').mockReturnValue({
    allowed: false,
    reason: '余额不足',
    balanceUsd: 0,
    minBalanceUsd: 1,
    planId: null,
    planName: null,
    subscriptionStatus: null,
  });
  const runModel = vi.fn();
  query.mockClear();
  try {
    await expect(preview({ ...context(), runModel })).rejects.toMatchObject({
      code: 'billing_access_denied',
    });
    expect(check).toHaveBeenCalledWith(actor.id, actor.role);
    expect(runModel).not.toHaveBeenCalled();
    const res = await post('preview');
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({
      error: 'billing_access_denied',
      message: expect.stringContaining('余额不足'),
    });
    expect(query).not.toHaveBeenCalled();
  } finally {
    check.mockRestore();
  }
});

test.each(['validFrom', 'validUntil', 'expiresAt'])(
  'rejects different %s bounds before preview and merge writes',
  async (field) => {
    const a = service.createWorkspaceMemory({
      ...context(),
      kind: 'fact',
      content: 'windowed',
      [field]: '2025-01-01T00:00:00Z',
    }).item.id;
    const b = create('unbounded');
    const result = await preview({
      ...context(),
      runModel: async () =>
        response({ ...update, action: 'merge', sources: [a, b] }),
    });
    expect(result.analyzedCount).toBe(2);
    expect(result.suggestions).toEqual([]);
    expect(
      apply({ ...context(), operations: [op('merge', a, b)] }),
    ).toMatchObject({
      applied: [],
      rejected: [{ code: 'incompatible_validity_window' }],
    });
    for (const id of [a, b])
      expect(item(id)).toMatchObject({ revision: 1, status: 'active' });
  },
);

test('skips oversized apply bodies without reserving their sources', async () => {
  create('original');
  const result = await preview({
    ...context(),
    runModel: async () =>
      response(
        {
          ...update,
          proposedItem: { ...replacement, content: '文'.repeat(17000) },
        },
        update,
      ),
  });
  expect(result.suggestions).toMatchObject([{ proposedItem: replacement }]);
});

test('bounds serialized prompt rows including JSON escaping and omits unused refs', async () => {
  for (let i = 0; i < 5; i++) create(i + '"'.repeat(16000));
  const result = await preview({
    ...context(),
    runModel: async (prompt) => {
      const rows = prompt.slice(prompt.lastIndexOf('\n') + 1);
      expect(rows.length).toBeLessThanOrEqual(80000);
      expect(JSON.parse(rows)).toHaveLength(2);
      return response({ ...update, sources: ['m3'] });
    },
  });
  expect(result).toMatchObject({ analyzedCount: 2, suggestions: [] });
});

test.each(['archived', 'home'])(
  'uses the runtime default profile for a stale %s mapping',
  async (mode) => {
    const folder = workspaceJid.slice(4);
    const main = db.getOrCreateDefaultAgentProfile(actor.id);
    db.updateAgentProfile(main.id, actor.id, {
      modelConfigId: 'default-config',
      model: 'default-model',
    });
    const other = db.createAgentProfile({
      ownerUserId: actor.id,
      name: 'Other ' + mode,
      modelConfigId: 'other-config',
    });
    if (mode === 'archived')
      expect(db.archiveAgentProfile(other.id, actor.id)).toBe('ok');
    db.assignWorkspaceAgentProfile(folder, other.id);
    if (mode === 'home')
      db.setRegisteredGroup(workspaceJid, {
        ...db.getRegisteredGroup(workspaceJid)!,
        is_home: true,
      });
    create('A');
    binding.mockReturnValueOnce({ connectionMissing: true });
    expect((await post('preview')).status).toBe(400);
    expect(binding).toHaveBeenLastCalledWith(
      { modelConfigId: 'default-config', model: 'default-model' },
      { groupFolder: folder },
      { includeSession: false, ownerUserId: actor.id },
    );
  },
);
