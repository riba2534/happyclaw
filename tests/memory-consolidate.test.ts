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
function getRecent() {
  return app.request(
    `/api/memory/workspaces/${encodeURIComponent(workspaceJid)}/consolidate/recent`,
  );
}
async function recent() {
  const res = await getRecent();
  expect(res.status).toBe(200);
  return (await res.json()).recent;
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
    expect((await getRecent()).status).toBe(user.role === 'guest' ? 403 : 404);
    for (const endpoint of ['preview', 'apply'])
      expect((await post(endpoint, { operations })).status).toBe(
        user.role === 'guest' ? 403 : 404,
      );
  }
});
test('a former admin cannot consolidate a Host workspace they still own', async () => {
  const item = create('private fact');
  const { applied } = apply({ ...context(), operations: [op('update', item)] });
  db.setRegisteredGroup(workspaceJid, {
    ...db.getRegisteredGroup(workspaceJid)!,
    executionMode: 'host',
  });
  const runModel = vi.fn(async () => response());
  await expect(preview({ ...context(), runModel })).rejects.toMatchObject({
    code: 'not_found',
  });
  expect(runModel).not.toHaveBeenCalled();
  expect(
    (await post('apply', { operations: [op('forget', item)] })).status,
  ).toBe(404);
  expect((await post('undo', { undoId: applied[0].undoId })).status).toBe(404);
  expect((await getRecent()).status).toBe(404);
});

test('预览等待期间失去宿主机权限，不再返回建议和原始记忆', async () => {
  create('private fact');
  db.setRegisteredGroup(workspaceJid, {
    ...db.getRegisteredGroup(workspaceJid)!,
    executionMode: 'host',
  });
  db.updateUserFields(actor.id, { role: 'admin' });
  const runModel = vi.fn(async () => {
    db.updateUserFields(actor.id, { role: 'member' });
    return response(update);
  });
  try {
    await expect(
      preview({ workspaceJid, actor: { ...actor, role: 'admin' }, runModel }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(runModel).toHaveBeenCalledOnce();
  } finally {
    db.updateUserFields(actor.id, { role: actor.role });
  }
});

test('rechecks Host access when a preview finishes', async () => {
  create('private fact');
  await expect(
    preview({
      ...context(),
      runModel: async () => {
        db.setRegisteredGroup(workspaceJid, {
          ...db.getRegisteredGroup(workspaceJid)!,
          executionMode: 'host',
        });
        return response(update);
      },
    }),
  ).rejects.toMatchObject({ code: 'not_found' });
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
test('recovers lost apply responses from server history with original short labels', async () => {
  const a = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    title: '原始标题',
    content: '不应复制的正文',
  }).item.id;
  const b = create('另一条记忆\n第二行不应出现');
  const c = create('长'.repeat(120));
  await post('apply', {
    operations: [op('update', a), op('update', b), op('forget', c)],
  }); // Discard response.
  const res = await getRecent();
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toContain('no-store');
  const { recent: entries, storeRevision } = await res.json();
  expect(storeRevision).toBe(6);
  expect(entries).toMatchObject([
    { action: 'forget', label: '长'.repeat(79) + '…' },
    { action: 'update', label: '另一条记忆' },
    { action: 'update', label: '原始标题' },
  ]);
  expect(JSON.stringify(entries)).not.toMatch(/不应复制|第二行|new content/);
  const stored = probe
    .prepare(
      'SELECT response_json FROM workspace_memory_mutation_requests WHERE idempotency_key=?',
    )
    .get(entries[2].undoId);
  expect(JSON.stringify(stored)).not.toMatch(/原始标题|不应复制/);
  service.updateWorkspaceMemory({
    ...context(),
    itemId: b,
    expectedRevision: 2,
    content: 'hand edit',
  });
  expect((await post('undo', { undoId: entries[0].undoId })).status).toBe(200);
  expect(await recent()).toEqual([entries[2]]);
});

test('a new workspace owner cannot see or undo the previous owner’s receipts', async () => {
  const { applied } = apply({
    ...context(),
    operations: [op('forget', create('previous owner'))],
  });
  const now = new Date().toISOString();
  user = { id: 'new-owner', role: 'member' };
  db.createUser({
    id: user.id,
    username: user.id,
    display_name: user.id,
    password_hash: 'unused',
    role: user.role,
    status: 'active',
    created_at: now,
    updated_at: now,
  });
  db.setRegisteredGroup(workspaceJid, {
    ...db.getRegisteredGroup(workspaceJid)!,
    created_by: user.id,
  });
  expect(await recent()).toEqual([]);
  expect((await post('undo', { undoId: applied[0].undoId })).status).toBe(404);
});

test('recent returns the newest 12 eligible receipts, not just the newest 12 records', async () => {
  const ids = Array.from({ length: 15 }, (_, i) => create('entry ' + i));
  const { applied } = apply({
    ...context(),
    operations: ids.map((id) => op('update', id)),
  });
  expect(await recent()).toHaveLength(12);
  for (const id of ids.slice(12))
    service.updateWorkspaceMemory({
      ...context(),
      itemId: id,
      expectedRevision: 2,
      content: 'changed',
    });
  expect(await recent()).toMatchObject(
    applied
      .slice(0, 12)
      .reverse()
      .map(({ undoId }) => ({ undoId })),
  );
});

test('undo restores each applied operation independently and only once', async () => {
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
  const ids = batch.applied.map(({ undoId }) => undoId);
  expect(new Set(ids).size).toBe(3);
  for (const [index, restoredItemIds] of [
    [2, [d]],
    [0, [a]],
    [1, [b, c]],
  ] as const) {
    const undoId = ids[index];
    const res = await post('undo', { undoId });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ restoredItemIds });
    expect((await post('undo', { undoId })).status).toBe(409);
  }
  for (const [index, id] of [a, b, c, d].entries()) {
    expect(item(id)).toMatchObject({
      revision: 3,
      status: 'active',
      content: 'ABCD'[index],
      deletedAt: null,
      provenance: {
        sourceType: 'web_user',
        sourceId: 'memory_consolidate_undo',
      },
    });
    expect(
      service
        .listWorkspaceMemoryVersions({ ...context(), itemId: id })
        .versions.map((v) => v.revision),
    ).toEqual([3, 2, 1]);
  }
  expect(store.getWorkspaceMemoryStore(workspaceJid)?.revision).toBe(12);
  for (const table of [
    'workspace_memory_audit_events',
    'workspace_memory_outbox',
  ]) {
    expect(
      probe
        .prepare(
          `SELECT item_id FROM ${table} WHERE workspace_jid=? AND item_revision=3`,
        )
        .all(workspaceJid),
    ).toHaveLength(4);
  }
});

test('restores every merged id, window, key and index; PATCH still cannot undelete', async () => {
  const values = {
    ...context(),
    kind: 'lesson' as const,
    importance: 0.7,
    confidence: 0.8,
    validFrom: '2024-01-01T00:00:00Z',
    validUntil: '2098-01-01T00:00:00Z',
    expiresAt: '2099-01-01T00:00:00Z',
  };
  const originals = ['primary', 'second', 'third'].map(
    (title, index) =>
      service.createWorkspaceMemory({
        ...values,
        title,
        content: `${title} searchable`,
        canonicalKey: index === 1 ? 'Work_Key' : null,
      }).item,
  );
  const ids = originals.map((i) => i.id);
  const res = await post('apply', { operations: [op('merge', ...ids)] });
  const {
    applied: [change],
  } = await res.json();
  expect(change).toMatchObject({
    undoId: expect.any(String),
    updatedItem: { id: ids[0], canonicalKey: 'Work_Key' },
    forgottenItemIds: ids.slice(1),
  });
  expect(await recent()).toMatchObject([
    { undoId: change.undoId, action: 'merge', label: 'primary' },
  ]);
  const patch = await app.request(
    `/api/memory/workspaces/${encodeURIComponent(workspaceJid)}/items/${ids[1]}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 2,
        status: 'active',
        content: 'not history',
      }),
    },
  );
  expect(patch.status).toBe(409);
  expect(item(ids[1]).status).toBe('deleted');
  expect(
    (await post('undo', { undoId: change.undoId, content: 'not history' }))
      .status,
  ).toBe(400);
  expect((await post('undo', { undoId: change.undoId })).status).toBe(200);
  for (const { updatedAt, provenance, ...original } of originals) {
    expect(item(original.id)).toMatchObject({ ...original, revision: 3 });
  }
  for (const table of ['workspace_memory_fts', 'workspace_memory_recall_fts']) {
    expect(
      probe
        .prepare(
          `SELECT item_id FROM ${table} WHERE workspace_jid=? AND ${table} MATCH 'searchable'`,
        )
        .all(workspaceJid),
    ).toHaveLength(3);
  }
  expect(
    probe
      .prepare(
        'SELECT 1 FROM workspace_memory_tombstones WHERE workspace_jid=?',
      )
      .get(workspaceJid),
  ).toBeUndefined();
  service.forgetWorkspaceMemory({
    ...context(),
    itemId: ids[1],
    expectedRevision: 3,
  });
});

test('rejects merging different canonical keys in preview and apply', async () => {
  const ids = ['one', 'two'].map(
    (canonicalKey) =>
      service.createWorkspaceMemory({
        ...context(),
        kind: 'fact',
        canonicalKey,
        content: 'shared',
      }).item.id,
  );
  const result = await preview({
    ...context(),
    runModel: async () =>
      response({ ...update, action: 'merge', sources: ids }),
  });
  expect(result.suggestions).toEqual([]);
  const batch = apply({ ...context(), operations: [op('merge', ...ids)] });
  expect(batch.rejected).toMatchObject([
    { code: 'incompatible_canonical_key' },
  ]);
  expect(ids.map((id) => item(id).revision)).toEqual([1, 1]);
});

test('undo checks the actor and whole group, not user-supplied provenance or idempotency keys', async () => {
  const a = create('A'),
    b = create('B'),
    other = create('outside');
  const { undoId } = apply({ ...context(), operations: [op('merge', a, b)] })
    .applied[0];
  const fake = crypto.randomUUID();
  service.forgetWorkspaceMemory({
    ...context(),
    itemId: other,
    expectedRevision: 1,
    idempotencyKey: fake,
    provenance: { sourceId: 'memory_consolidate', sessionId: undoId },
  });
  expect((await post('undo', { undoId: fake })).status).toBe(404);
  expect(await recent()).toMatchObject([{ undoId }]);
  for (const otherUser of [
    { id: 'boss', role: 'admin' },
    { id: 'alice', role: 'guest' },
  ] as const) {
    user = otherUser;
    expect((await post('undo', { undoId })).status).toBe(
      otherUser.role === 'guest' ? 403 : 404,
    );
  }
  user = actor;
  service.updateWorkspaceMemory({
    ...context(),
    itemId: a,
    expectedRevision: 2,
    content: 'later',
  });
  expect((await post('undo', { undoId })).status).toBe(409);
  expect(item(a).content).toBe('later');
  expect(item(b).status).toBe('deleted');
  expect(item(other).status).toBe('deleted');
});

test('an undo receipt is scoped to the original memory store, even for the same owner', async () => {
  const id = create('source');
  const { undoId } = apply({ ...context(), operations: [op('forget', id)] })
    .applied[0];
  const original = workspaceJid;
  workspaceJid += '-other';
  db.setRegisteredGroup(workspaceJid, {
    ...db.getRegisteredGroup(original)!,
    folder: workspaceJid.slice(4),
  });
  expect((await post('undo', { undoId })).status).toBe(404);
  expect(await recent()).toEqual([]);
  workspaceJid = original;
  expect(await recent()).toMatchObject([{ undoId }]);
  expect(item(id).status).toBe('deleted');
  store.resetWorkspaceMemoryData(workspaceJid);
  expect((await post('undo', { undoId })).status).toBe(404);
});

test('undo never takes a canonical key from a newer memory', async () => {
  const b = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    content: 'old',
    canonicalKey: 'Work_Key',
  }).item.id;
  const { undoId } = apply({ ...context(), operations: [op('forget', b)] })
    .applied[0];
  const newer = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    content: 'new',
    canonicalKey: 'work-key',
  }).item;
  expect((await post('undo', { undoId })).status).toBe(409);
  expect(item(b).status).toBe('deleted');
  expect(item(newer.id)).toEqual(newer);
  expect(await recent()).toEqual([]);
});

test.each([
  'DELETE FROM workspace_memory_tombstones WHERE item_id=?',
  'DELETE FROM workspace_memory_versions WHERE revision=1 AND item_id=?',
  "UPDATE workspace_memory_items SET content='changed outside history' WHERE id=?",
  "UPDATE workspace_memory_provenance SET source_id='unrelated' WHERE revision=2 AND item_id=?",
  "UPDATE workspace_memory_versions SET actor_id='other' WHERE revision=2 AND item_id=?",
  "INSERT INTO workspace_memory_platform_items(item_id,namespace,created_at) VALUES (?, 'system', datetime('now'))",
])('a changed secondary rolls back all undo effects: %s', async (sql) => {
  const ids = ['A', 'B', 'C'].map((v) => create(v));
  const { undoId } = apply({ ...context(), operations: [op('merge', ...ids)] })
    .applied[0];
  const writer = new Database(path.join(root, 'messages.db'));
  try {
    writer.prepare(sql).run(ids[2]);
  } finally {
    writer.close();
  }
  expect(await recent()).toEqual([]);
  expect((await post('undo', { undoId })).status).toBe(409);
  expect(
    probe
      .prepare(
        'SELECT 1 FROM workspace_memory_items WHERE workspace_jid=? AND revision=2',
      )
      .all(workspaceJid),
  ).toHaveLength(3);
  expect(store.getWorkspaceMemoryStore(workspaceJid)?.revision).toBe(6);
  expect(
    probe
      .prepare('SELECT item_id FROM workspace_memory_fts WHERE workspace_jid=?')
      .all(workspaceJid),
  ).toEqual([{ item_id: ids[0] }]);
  expect(
    probe
      .prepare(
        'SELECT 1 FROM workspace_memory_audit_events WHERE workspace_jid=? AND item_revision=3',
      )
      .get(workspaceJid),
  ).toBeUndefined();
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
      anthropicModel: '',
      models: [],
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
      anthropicModel: 'fast',
      models: [{ id: 'fast' }],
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

test('a race after forgetting a secondary rolls back the merge including its audit events', () => {
  const a = create('A'),
    b = create('B'),
    c = create('C');
  const updatePrimary = vi
    .spyOn(service, 'updateWorkspaceMemory')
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
    expect(result.conflicts).toMatchObject([{ itemId: a, currentRevision: 2 }]);
    expect(item(b)).toMatchObject({
      revision: 1,
      content: 'B',
      status: 'active',
    });
    expect(item(c).revision).toBe(2);
    expect(
      probe
        .prepare(
          'SELECT action FROM workspace_memory_audit_events WHERE item_id=?',
        )
        .all(b),
    ).toHaveLength(1);
  } finally {
    updatePrimary.mockRestore();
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
  expect(result).toMatchObject({
    analyzedCount: 200,
    scannedCount: 200,
    truncated: true,
  });
  expect(result.suggestions).toHaveLength(1);
});

test('accepts fenced JSON, caps suggestions and reports complete coverage', async () => {
  const suggestions = Array.from({ length: 13 }, (_, i) => ({
    ...update,
    sources: [create('entry ' + i)],
  }));
  const result = await preview({
    ...context(),
    runModel: async () => ({
      ...response(),
      text: '```JSON\n' + response(...suggestions).text + '\n```',
    }),
  });
  expect(result.suggestions).toHaveLength(12);
  expect(result).toMatchObject({
    analyzedCount: 13,
    scannedCount: 13,
    truncated: false,
  });
});

test('prevents overlapping billed previews and releases the lock on timeout', async () => {
  create('A');
  binding.mockReturnValue({
    provider: {
      id: 'test',
      type: 'third_party',
      anthropicApiKey: 'test',
      anthropicModel: 'fast',
      models: [],
    },
    model: 'fast',
  });
  let finish!: (val: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  query.mockClear().mockReturnValueOnce(pending).mockResolvedValue(response());
  const first = post('preview');
  await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
  try {
    expect((await post('preview')).status).toBe(409);
    expect(query).toHaveBeenCalledOnce();
  } finally {
    finish({ ...response(), text: null, timedOut: true });
  }
  const timeout = await first;
  expect(timeout.status).toBe(504);
  expect(await timeout.json()).toMatchObject({
    error: 'preview_timeout',
    message: expect.stringContaining('超时'),
  });
  expect((await post('preview')).status).toBe(200);
  expect(query.mock.lastCall?.[1]).toMatchObject({ timeout: 180_000 });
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

test.each([
  ['sk', 'live', '0123456789abcdefghij1234'].join('_'),
  ['sk', 'test', '0123456789abcdefghij1234'].join('_'),
  ['rk', 'live', '0123456789abcdefghij1234'].join('_'),
  ['whsec', '0123456789abcdefghij1234'].join('_'),
])(
  'filters standalone Stripe credentials in preview and apply: %s',
  async (token) => {
    const hidden = create('Billing key ' + token);
    const safe = create('Stripe integration notes without keys');
    const unsafe = { ...replacement, content: 'Use ' + token };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain(token);
        expect(prompt).not.toContain(hidden);
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
    });
    const batch = apply({
      ...context(),
      operations: [
        op('update', hidden),
        { ...op('update', safe), proposedItem: unsafe },
      ],
    });
    expect(batch.rejected.map((r) => r.code)).toEqual(
      Array(2).fill('contains_secret:sk_api_key'),
    );
  },
);

test.each([
  'https://open.feishu.cn/open-apis/bot/v2/hook/12345678-1234-1234-1234-1234567890ab',
  'https://open.larksuite.com/open-apis/bot/v2/hook/12345678-1234-1234-1234-1234567890ab',
  'https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz1234',
  [
    'https://hooks.slack.com/services',
    'T12345678',
    'B12345678',
    'AbCdEfGhIjKlMnOpQrStUvWx',
  ].join('/'),
])(
  'filters credential-bearing webhook URLs in preview and apply: %s',
  async (url) => {
    const hidden = create('Notify via ' + url);
    const safe = create(
      'Docs https://open.feishu.cn/open-apis/bot/v2/hook/<webhook-id>',
    );
    const unsafe = { ...replacement, content: 'Hook ' + url };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('12345678-1234-1234-1234-1234567890ab');
        expect(prompt).not.toContain('AbCdEfGhIjKlMnOpQrStUvWx');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('<webhook-id>');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
    });
    const batch = apply({
      ...context(),
      operations: [
        op('update', hidden),
        { ...op('update', safe), proposedItem: unsafe },
      ],
    });
    expect(batch.rejected.map((r) => r.code)).toEqual(
      Array(2).fill('contains_secret:webhook_url'),
    );
  },
);

test.each([
  'https://acct.blob.core.windows.net/c/f?sv=2023-11-03&se=2027-01-01T00:00:00Z&sp=r&sig=AbCdEfGhIjKlMnOpQrStUvWxYz123456%3D',
  'https://bucket.s3.amazonaws.com/key?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=0123456789abcdef0123456789abcdef',
  'https://storage.googleapis.com/b/o?X-Goog-Signature=0123456789abcdef0123456789abcdef',
  'https://example.com/?%74oken=private-value-123456',
  'https://example.com/?token=%24uperSecret123',
  'https://example.com/#access_token=private-value-123456',
  'happyclaw://pair?server=https%3A%2F%2Fapp.example.com&code=AbCdEf0123456789_-abcdef01234567',
])('filters signed access URLs in preview and apply: %s', async (url) => {
  const hidden = create('Download from ' + url);
  const safe = create(
    'Template https://acct.blob.core.windows.net/c/f?sv=2023-11-03&sig=REDACTED and happyclaw://pair?server=https%3A%2F%2Fapp.example.com&code=REDACTED',
  );
  const unsafe = { ...replacement, content: 'Link ' + url };
  const result = await preview({
    ...context(),
    runModel: async (prompt) => {
      expect(prompt).not.toContain('AbCdEfGhIjKlMnOpQrStUvWxYz123456');
      expect(prompt).not.toContain('0123456789abcdef0123456789abcdef');
      expect(prompt).not.toContain('private-value-123456');
      expect(prompt).not.toContain('%24uperSecret123');
      expect(prompt).not.toContain('AbCdEf0123456789_-abcdef01234567');
      expect(prompt).not.toContain(hidden);
      expect(prompt).toContain('sig=REDACTED');
      return response(
        { ...update, sources: [hidden] },
        { ...update, proposedItem: unsafe },
        update,
      );
    },
  });
  expect(result).toMatchObject({
    analyzedCount: 1,
    filteredSecretCount: 2,
    suggestions: [{ sourceItems: [{ id: safe }] }],
  });
  const batch = apply({
    ...context(),
    operations: [
      op('update', hidden),
      { ...op('update', safe), proposedItem: unsafe },
    ],
  });
  expect(batch.rejected.map((r) => r.code)).toEqual(
    Array(2).fill('contains_secret:tokenized_url'),
  );
});

test.each([
  'postgresql://alice:private-value@db.example.com/app',
  'postgresql://alice:1234@db.example.com/app',
  'postgres://alice:private-value@db.example.com:5432/app?sslmode=require',
  'mysql://root:private-value@db.example.com:3306/app',
  'mongodb+srv://app:private-value@cluster.example.net/prod',
  'redis://:private-value@redis.example.com:6379/0',
  'redis://:1234@redis.example.com:6379/0',
  'jdbc:postgresql://alice:private-value@db.example.com/app',
  'https://opaque-access-credential-123456@git.example.com/repo.git',
  'https://7f3a9c2e1b4d8f0a@o123.ingest.sentry.io/456',
  'https://secret-token:@api.example.com/v1',
  'redis://opaque-access-credential-123456@redis.example.com:6379/0',
  'postgresql://admin:%24uperSecret123@db.example.com/app',
  'postgresql://admin:%24DB_PASS@db.example.com/app',
  'postgresql://admin:$uperSecret123@db.example.com/app',
])(
  'filters connection URI credentials in preview and direct apply: %s',
  async (uri) => {
    const hidden = create('Connect via ' + uri);
    const safe = create(
      'Template postgresql://alice:changeme@db.example.com/app, https://<token>@git.example.com/repo.git, ssh://git@github.com/org/repo.git, postgres://postgres@localhost:5432/app, and https://example.com:8080?email=alice@example.com',
    );
    const unsafe = { ...replacement, content: 'Use ' + uri };
    const placeholder = {
      ...replacement,
      content:
        'Use postgresql://alice:${DB_PASS}@db.example.com/app and https://${GIT_TOKEN}@git.example.com/repo.git',
    };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('private-value');
        expect(prompt).not.toContain(':1234@');
        expect(prompt).not.toContain('opaque-access-credential-123456');
        expect(prompt).not.toContain('7f3a9c2e1b4d8f0a');
        expect(prompt).not.toContain('secret-token:@');
        expect(prompt).not.toContain('uperSecret123');
        expect(prompt).not.toContain('%24DB_PASS');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('changeme@db.example.com');
        expect(prompt).toContain('ssh://git@github.com/org/repo.git');
        expect(prompt).toContain('postgres://postgres@localhost:5432/app');
        expect(prompt).toContain('email=alice@example.com');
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
      Array(2).fill('contains_secret:url_credentials'),
    );
    expect(
      apply({
        ...context(),
        operations: [{ ...op('update', safe), proposedItem: placeholder }],
      }).applied,
    ).toHaveLength(1);
  },
);

test.each([
  'Authorization: bearer opaque_token_value_1234567890',
  'Authorization: BEARER opaque_token_value_1234567890',
  'Header uses bEaReR opaque_token_value_1234567890',
])(
  'filters case-insensitive bearer credentials in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create('Authorization docs without token');
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('opaque_token_value_1234567890');
        expect(prompt).not.toContain(hidden);
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
    });
    const batch = apply({
      ...context(),
      operations: [
        op('update', hidden),
        { ...op('update', safe), proposedItem: unsafe },
      ],
    });
    expect(batch.rejected.map((r) => r.code)).toEqual(
      Array(2).fill('contains_secret:bearer_token'),
    );
  },
);

test.each([
  'Authorization: Bearer abcdef1234567890',
  'authorization: bearer short123',
  'Proxy-Authorization: BEARER short-tok',
  'Authorization: Token 0123456789abcdef0123456789abcdef',
  '{"Authorization": "Token 0123456789abcdef0123456789abcdef"}',
  'Authorization: Bot MTIzNDU2Nzg5MDEyMzQ1Njc4.GhIjKl.MnOpQrStUvWxYz0123456789_-',
  '{"authorization": "Bot opaque-discord-bot-credential"}',
  'Authorization: QQBot 102000001.opaque_qq_bot_token',
  'Authorization: opaque-raw-credential-123456',
  'curl -H "Authorization: opaque-raw-credential-123456" https://api.example.com',
  '{"Authorization": "opaque-raw-credential-123456"}',
])(
  'filters short Bearer and Token authorization headers in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create(
      'Authorization: Bearer REDACTED and Authorization: Bot <bot-token> and Authorization: QQBot placeholder and Authorization: read-only Discord queries',
    );
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('abcdef1234567890');
        expect(prompt).not.toContain('short123');
        expect(prompt).not.toContain('short-tok');
        expect(prompt).not.toContain('0123456789abcdef0123456789abcdef');
        expect(prompt).not.toContain('MTIzNDU2Nzg5MDEyMzQ1Njc4');
        expect(prompt).not.toContain('opaque-discord-bot-credential');
        expect(prompt).not.toContain('opaque_qq_bot_token');
        expect(prompt).not.toContain('opaque-raw-credential-123456');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('REDACTED');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
    });
    const batch = apply({
      ...context(),
      operations: [
        op('update', hidden),
        { ...op('update', safe), proposedItem: unsafe },
      ],
    });
    expect(batch.rejected.map((r) => r.code)).toEqual(
      Array(2).fill('contains_secret:bearer_auth'),
    );
  },
);

test.each([
  'Authorization: Basic dXNlcjpzZWNyZXQ=',
  'authorization: basic YWRtaW46c2VjcmV0',
  'Proxy-Authorization: BASIC dXNlcjpzZWNyZXQ=',
  '{"Authorization": "Basic dXNlcjpzZWNyZXQ="}',
  'curl -u alice:example-password-123 https://example.com',
  'curl -ualice:example-password-123 https://example.com',
  'curl https://example.com \\\n  -ualice:example-password-123',
  'curl --user alice:example-password-123 https://example.com',
  'curl --proxy-user=proxy:secret123 https://example.com',
  'curl -Uproxy:secret123 https://example.com',
  "curl -u 'alice:p@ssword123' https://example.com",
  "curl -u'alice:p@ssword123' https://example.com",
  'curl -u "alice:a/b@c123" https://example.com',
  'curl --user=alice:p@ss/123 https://example.com',
  '{"auths":{"registry.example.com":{"auth":"dXNlcjpzZWNyZXQ="}}}',
  '//registry.npmjs.org/:_auth=dXNlcjpzZWNyZXQ=',
])(
  'filters Basic authorization credentials in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create(
      'Authorization: Basic REDACTED, {"auth":"kerberos"}, and curl -u alice:changeme https://example.com',
    );
    const unsafe = { ...replacement, content };
    const placeholder = {
      ...replacement,
      content: 'Authorization: Basic placeholder',
    };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('dXNlcjpzZWNyZXQ=');
        expect(prompt).not.toContain('YWRtaW46c2VjcmV0');
        expect(prompt).not.toContain('example-password-123');
        expect(prompt).not.toContain('secret123');
        expect(prompt).not.toContain('p@ssword123');
        expect(prompt).not.toContain('a/b@c123');
        expect(prompt).not.toContain('p@ss/123');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('REDACTED');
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
      Array(2).fill('contains_secret:basic_auth'),
    );
    expect(
      apply({
        ...context(),
        operations: [{ ...op('update', safe), proposedItem: placeholder }],
      }).applied,
    ).toHaveLength(1);
  },
);

test.each([
  'https://api.telegram.org/bot123456789:AAabcdefghijklmnopqrstuvwxyz0123456/sendMessage',
  'https://api.telegram.org/file/bot123456789:AAabcdefghijklmnopqrstuvwxyz0123456/photos/file_0.jpg',
  'https://api.telegram.org/bot123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11/sendMessage',
  '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11',
])(
  'filters Telegram bot credentials embedded in API URLs in preview and apply: %s',
  async (url) => {
    const hidden = create('Webhook endpoint ' + url);
    const safe = create(
      'Telegram docs https://api.telegram.org/bot<token>/sendMessage',
    );
    const unsafe = { ...replacement, content: 'Call ' + url };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('AAabcdefghijklmnopqrstuvwxyz0123456');
        expect(prompt).not.toContain('ABC-DEF1234ghIkl-zyx57W2v1u123ew11');
        expect(prompt).not.toContain(hidden);
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
    });
    const batch = apply({
      ...context(),
      operations: [
        op('update', hidden),
        { ...op('update', safe), proposedItem: unsafe },
      ],
    });
    expect(batch.rejected.map((r) => r.code)).toEqual(
      Array(2).fill('contains_secret:telegram_bot_token'),
    );
  },
);

test('filters OpenPGP armored private key blocks in preview and direct apply', async () => {
  const pgpKey =
    '-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG\n\nlQOYBF...\n-----END PGP PRIVATE KEY BLOCK-----';
  const hidden = create(pgpKey);
  const safe = create(
    'Export public keys with gpg --armor --export user@example.com',
  );
  const unsafe = { ...replacement, content: pgpKey };
  const result = await preview({
    ...context(),
    runModel: async (prompt) => {
      expect(prompt).not.toContain('BEGIN PGP PRIVATE KEY BLOCK');
      expect(prompt).not.toContain(hidden);
      return response(
        { ...update, sources: [hidden] },
        { ...update, proposedItem: unsafe },
        update,
      );
    },
  });
  expect(result).toMatchObject({
    analyzedCount: 1,
    filteredSecretCount: 2,
    suggestions: [{ sourceItems: [{ id: safe }] }],
  });
  const batch = apply({
    ...context(),
    operations: [
      op('update', hidden),
      { ...op('update', safe), proposedItem: unsafe },
    ],
  });
  expect(batch.rejected.map((r) => r.code)).toEqual(
    Array(2).fill('contains_secret:pem_private_key'),
  );
});

test.each([
  'SSH_PASSPHRASE="correct horse battery staple"',
  'gpg_passphrase: private-pass-123',
  'passphrase is set to my-secret-pass',
  'pass phrase: correct-horse-42',
  'vault_passcode=9876',
  'DB_PASS=production-value-123',
  'REDIS_PASS=production-value-123',
  'REDISCLI_AUTH=Demo12345678',
  'AWS_BEARER_TOKEN_BEDROCK=opaque-bedrock-token-1234',
  'SSHPASS=my-ssh-pass',
  'db-pass: secret123',
  'PASS=secret123',
])(
  'filters passphrase and passcode credentials in preview and direct apply: %s',
  async (snippet) => {
    const hidden = create('Credentials: ' + snippet);
    const safe = create(
      'SSH_PASSPHRASE is stored in keychain, DB_PASS=${DB_PASS}, bypass=enabled, and passphrase: placeholder',
    );
    const unsafe = { ...replacement, content: snippet };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain(snippet);
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('stored in keychain');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  'password: |\n  correct-horse-battery-staple',
  'api_key: |-\n  opaque-api-key-123456',
  'passphrase: >\n  correct horse battery staple',
  'seed_phrase: |\n  alpha beta gamma delta',
])(
  'filters YAML block scalar credentials in preview and direct apply: %s',
  async (yamlSnippet) => {
    const hidden = create('Config:\n' + yamlSnippet);
    const safe = create(
      'Template:\npassword: |\n  placeholder\napi_key: |-\n  ${API_KEY}',
    );
    const unsafe = { ...replacement, content: yamlSnippet };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('correct-horse-battery-staple');
        expect(prompt).not.toContain('opaque-api-key-123456');
        expect(prompt).not.toContain('correct horse battery staple');
        expect(prompt).not.toContain('alpha beta gamma delta');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('${API_KEY}');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  '| Password | correct-horse-battery-staple |',
  '| **API Key** | `opaque-api-key-123456` |',
  '| 密码 | my-secret-pass |',
  '| Service | Password |\n| --- | --- |\n| Prod DB | correct-horse-battery-staple |',
])(
  'filters Markdown table credentials in preview and direct apply: %s',
  async (tableSnippet) => {
    const hidden = create('Settings:\n' + tableSnippet);
    const safe = create(
      'Docs:\n| Field | Value |\n| --- | --- |\n| Password | placeholder |\n| API Key | ${API_KEY} |\n\n| Service | Password |\n| --- | --- |\n| Prod DB | placeholder |',
    );
    const unsafe = { ...replacement, content: tableSnippet };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('correct-horse-battery-staple');
        expect(prompt).not.toContain('opaque-api-key-123456');
        expect(prompt).not.toContain('my-secret-pass');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('${API_KEY}');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  [['npm', '1234567890abcdefghijklmnopqr'].join('_'), 'npm_token'],
  ['__' + ['ghp', '1234567890abcdefghij'].join('_') + '__', 'github_token'],
  ['_' + ['npm', '1234567890abcdefghijklmnopqr'].join('_') + '_', 'npm_token'],
  [
    '__' + ['sk', 'proj', '1234567890abcdefghij'].join('-') + '__',
    'sk_api_key',
  ],
  [
    ['pypi', 'AgEIcHlwaS5vcmcCJDEyMzQ1Njc4OTBhYmNkZWZnaGlqa2xtbm9w'].join('-'),
    'pypi_token',
  ],
  [['hf', '1234567890abcdefghijklmnopqr'].join('_'), 'hf_token'],
  [
    ['lin', 'api', '0123456789abcdef0123456789abcdef'].join('_'),
    'linear_api_key',
  ],
  [
    ['hcgw', '0123456789abcdefghijklmnopqrstuvwxyzABCDEFG'].join('_'),
    'happyclaw_token',
  ],
  [
    ['hccmp', '0123456789abcdefghijklmnopqrstuvwxyzABCDEFG'].join('_'),
    'happyclaw_token',
  ],
  [
    ['ya29', 'a0AfH6SMBx0123456789abcdefghijklmnopqrstuvwxyz'].join('.'),
    'google_oauth_token',
  ],
  [['dckr', 'pat', '1234567890abcdefghijklmnopqr'].join('_'), 'docker_pat'],
  [
    ['SG', 'abcdefghijklmnop', '1234567890abcdefghijklmnop'].join('.'),
    'sendgrid_key',
  ],
  ['AS' + 'IA1234567890ABCDEF', 'aws_access_key'],
  ['AB' + 'SKQmVkcm9ja0FwaUtleVNhbXBsZTEyMzQ1Njc4OTA=', 'aws_bedrock_key'],
])(
  'filters standalone vendor access tokens in preview and direct apply: %s',
  async (token, expectedCode) => {
    const hidden = create('Deployment note using ' + token);
    const safe = create('Publish packages via npm publish with CI OIDC');
    const unsafe = { ...replacement, content: 'Use ' + token };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain(token);
        expect(prompt).not.toContain(hidden);
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
    });
    const batch = apply({
      ...context(),
      operations: [
        op('update', hidden),
        { ...op('update', safe), proposedItem: unsafe },
      ],
    });
    expect(batch.rejected.map((r) => r.code)).toEqual(
      Array(2).fill(`contains_secret:${expectedCode}`),
    );
  },
);

test.each([
  '数据库密码为： correct-horse-123',
  '数据库密码是: correct-horse-123',
  'The password is: correct-horse-123',
  'The password is set to: correct-horse-123',
  'The api key is: opaque-api-key-123456',
])(
  'filters credentials after prose labels followed by colons in preview and apply: %s',
  async (snippet) => {
    const hidden = create(snippet);
    const safe = create(
      'The password is: placeholder and 数据库密码为： 已脱敏',
    );
    const unsafe = { ...replacement, content: snippet };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('correct-horse-123');
        expect(prompt).not.toContain('opaque-api-key-123456');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('已脱敏');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  'machine example.com login alice password correct-horse-battery-staple',
  'machine api.example.com\n  login alice\n  password correct-horse-battery-staple',
  'default login deploy password secret123',
])(
  'filters netrc credentials in preview and direct apply: %s',
  async (netrcSnippet) => {
    const hidden = create(netrcSnippet);
    const safe = create(
      'machine example.com login alice password ${NETRC_PASS} and login uses password from keychain',
    );
    const unsafe = { ...replacement, content: netrcSnippet };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('correct-horse-battery-staple');
        expect(prompt).not.toContain('secret123');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('${NETRC_PASS}');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  'DefaultEndpointsProtocol=https;AccountName=example;AccountKey=AbCdEf1234567890+/==;EndpointSuffix=core.windows.net',
  'Endpoint=sb://example.servicebus.windows.net/;SharedAccessKeyName=Root;SharedAccessKey=AbCdEf1234567890+/==',
  'BlobEndpoint=https://example.blob.core.windows.net/;SharedAccessSignature=sv=2023-11-03&sig=AbCdEf1234567890',
])(
  'filters storage connection string credentials in preview and direct apply: %s',
  async (connStr) => {
    const hidden = create('Storage config: ' + connStr);
    const safe = create(
      'Template DefaultEndpointsProtocol=https;AccountName=example;AccountKey=placeholder;EndpointSuffix=core.windows.net and SharedAccessKey=${STORAGE_KEY}',
    );
    const unsafe = { ...replacement, content: connStr };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('AbCdEf1234567890');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('AccountKey=placeholder');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  'docker login -u alice -p my-private-password',
  'docker login registry.example.com \\\n  -u alice \\\n  -p my-private-password',
  "docker login -u alice -p 'p@ss word 123'",
  'podman login -u alice -pmy-private-password registry.example.com',
  'redis-cli -a my-private-password',
  'redis-cli -h cache.example.com \\\n  -a my-private-password',
  'redis-cli -p 6379 -a=my-private-password',
  'mysql -u root -pmy-private-password mydb',
  'sshpass -p my-private-password ssh alice@example.com',
  "sshpass -p 'abc;my-private-password' ssh alice@example.com",
  'docker login -u alice -p "foo&&my-private-password||bar"',
])(
  'filters command-specific short CLI credential flags in preview and apply: %s',
  async (cmd) => {
    const hidden = create('Run: ' + cmd);
    const safe = create(
      'Run: docker run -p 8080:80 nginx && docker login -u alice --password-stdin; mkdir -p /var/log/app; mysql -u root -p mydb; redis-cli -a ${REDIS_PASS}; ls -a /tmp',
    );
    const unsafe = { ...replacement, content: cmd };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('my-private-password');
        expect(prompt).not.toContain('p@ss word 123');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('docker run -p 8080:80');
        expect(prompt).toContain('mysql -u root -p mydb');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test('skips oversized items exceeding remaining prompt budget and still analyzes older shorter memories', async () => {
  const shortOlder = create('short older fact that fits remaining budget');
  // Create 3 newer 30,000-char memories (each under the 48KB restore cap):
  // two fit in the 80,000-char budget, the third exceeds the remaining budget,
  // and the older short memory must still be included instead of stopping early.
  for (let i = 0; i < 3; i++) {
    create(`large-${i}-` + 'a'.repeat(30_000));
  }
  let seenPrompt = '';
  const result = await preview({
    ...context(),
    runModel: async (prompt) => {
      seenPrompt = prompt;
      return response({ ...update, sources: ['m3'] });
    },
  });
  expect(seenPrompt).toContain('short older fact that fits remaining budget');
  expect(result).toMatchObject({
    analyzedCount: 3,
    suggestions: [{ sourceItems: [{ id: shortOlder }] }],
  });
});

test('filters kubeconfig client-key-data and base64-encoded private keys in preview and direct apply', async () => {
  const b64PrivateKey = Buffer.from(
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----',
  ).toString('base64');
  const b64PublicCert = Buffer.from(
    '-----BEGIN CERTIFICATE-----\nMIIDXTCCAkWgAwIBAgIJALa\n-----END CERTIFICATE-----',
  ).toString('base64');
  const hiddenKube = create('client-key-data: opaqueBase64KeyPayload123456==');
  const hiddenB64Pem = create('Encoded key blob: ' + b64PrivateKey);
  const safe = create(
    `certificate-authority-data: ${b64PublicCert}\nclient-key-data: placeholder`,
  );
  const unsafeKube = {
    ...replacement,
    content: 'client-key-data: opaqueBase64KeyPayload123456==',
  };
  const unsafeB64Pem = { ...replacement, content: b64PrivateKey };
  const result = await preview({
    ...context(),
    runModel: async (prompt) => {
      expect(prompt).not.toContain('opaqueBase64KeyPayload123456');
      expect(prompt).not.toContain(b64PrivateKey);
      expect(prompt).not.toContain(hiddenKube);
      expect(prompt).not.toContain(hiddenB64Pem);
      expect(prompt).toContain(b64PublicCert);
      return response(
        { ...update, sources: [hiddenKube] },
        { ...update, proposedItem: unsafeKube },
        { ...update, proposedItem: unsafeB64Pem },
        update,
      );
    },
  });
  expect(result).toMatchObject({
    analyzedCount: 1,
    filteredSecretCount: 4,
    suggestions: [{ sourceItems: [{ id: safe }] }],
  });
  const batch = apply({
    ...context(),
    operations: [
      op('update', hiddenKube),
      op('update', hiddenB64Pem),
      { ...op('update', safe), proposedItem: unsafeKube },
    ],
  });
  expect(batch.rejected.map((r) => r.code)).toEqual([
    'contains_secret:credential_assignment',
    'contains_secret:pem_private_key',
    'contains_secret:credential_assignment',
  ]);
  expect(
    apply({
      ...context(),
      operations: [{ ...op('update', safe), proposedItem: unsafeB64Pem }],
    }).rejected.map((r) => r.code),
  ).toEqual(['contains_secret:pem_private_key']);
});

test.each([
  '<password>hunter2</password>',
  '<apiKey>opaque-api-key-123456</apiKey>',
  '- name: DB_PASSWORD\n  value: hunter2',
  '- value: hunter2\n  name: DB_PASSWORD',
  '{"name": "API_KEY", "value": "opaque-api-key-123456"}',
  '{"value":"opaque-value-12345","name":"DB_PASSWORD"}',
])(
  'filters XML elements and paired name/value credentials in preview and direct apply: %s',
  async (snippet) => {
    const hidden = create('Config:\n' + snippet);
    const safe = create(
      '<password>placeholder</password>\n{"value":"production","name":"APP_ENV"}\n{"name":"DB_PASSWORD","value":"placeholder"}\n- name: DB_PASSWORD\n  valueFrom:\n    secretKeyRef:\n      name: db-secret\n- name: APP_ENV\n  value: production',
    );
    const unsafe = { ...replacement, content: snippet };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('hunter2');
        expect(prompt).not.toContain('opaque-api-key-123456');
        expect(prompt).not.toContain('opaque-value-12345');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('secretKeyRef');
        expect(prompt).toContain('APP_ENV');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test('filters memories whose canonicalKey labels credential content in preview and apply', async () => {
  const hiddenPass = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    canonicalKey: 'database_password',
    title: null,
    content: 'correct-horse-battery-staple',
  }).item.id;
  const hiddenApiKey = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    canonicalKey: 'db.api.key',
    title: null,
    content: 'opaque-key-value-123456',
  }).item.id;
  const safePlaceholder = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    canonicalKey: 'staging_password',
    title: null,
    content: 'placeholder',
  }).item.id;
  const unsafeReplacement = {
    kind: 'fact' as const,
    title: null,
    content: 'correct-horse-battery-staple',
  };
  const safeReplacement = {
    kind: 'fact' as const,
    title: null,
    content: 'REDACTED',
  };
  const result = await preview({
    ...context(),
    runModel: async (prompt) => {
      expect(prompt).not.toContain('correct-horse-battery-staple');
      expect(prompt).not.toContain('opaque-key-value-123456');
      expect(prompt).not.toContain(hiddenPass);
      expect(prompt).not.toContain(hiddenApiKey);
      expect(prompt).toContain(safePlaceholder);
      return response(
        { ...update, sources: [hiddenPass] },
        { ...update, sources: ['m1'], proposedItem: unsafeReplacement },
        { ...update, sources: ['m1'], proposedItem: safeReplacement },
      );
    },
  });
  expect(result).toMatchObject({
    analyzedCount: 1,
    filteredSecretCount: 3,
    suggestions: [
      {
        sourceItems: [{ id: safePlaceholder }],
        proposedItem: safeReplacement,
      },
    ],
  });
  const batch = apply({
    ...context(),
    operations: [
      op('update', hiddenPass),
      op('update', hiddenApiKey),
      { ...op('update', safePlaceholder), proposedItem: unsafeReplacement },
    ],
  });
  expect(batch.rejected.map((r) => r.code)).toEqual(
    Array(3).fill('contains_secret:credential_assignment'),
  );
  expect(
    apply({
      ...context(),
      operations: [
        { ...op('update', safePlaceholder), proposedItem: safeReplacement },
      ],
    }).applied,
  ).toHaveLength(1);
});

test('ignores legacy cross-owner agent profile mappings when resolving consolidation model', async () => {
  create('owner memory');
  const now = new Date().toISOString();
  db.createUser({
    id: 'bob-cross-owner',
    username: 'bob-cross-owner',
    display_name: 'Bob',
    password_hash: 'unused',
    role: 'member',
    status: 'active',
    created_at: now,
    updated_at: now,
  });
  const bobProfile = db.createAgentProfile({
    profileId: 'agent-bob-legacy',
    ownerUserId: 'bob-cross-owner',
    name: 'Bob Agent',
    identityPrompt: 'Bob',
    agentsPrompt: 'Bob',
    modelConfigId: 'bob-private-connection',
    model: 'bob-model',
  });
  const folder = workspaceJid.slice(4);
  db.assignWorkspaceAgentProfile(folder, bobProfile.id);
  binding.mockClear();
  binding.mockReturnValueOnce({
    source: 'owner_main',
    provider: {
      id: 'alice-connection',
      type: 'third_party',
      anthropicApiKey: 'test',
      anthropicModel: 'alice-model',
      models: ['alice-model'],
    },
    modelConfigId: 'alice-connection',
    model: 'alice-model',
  });
  query.mockResolvedValueOnce(response());
  expect((await post('preview')).status).toBe(200);
  expect(binding).toHaveBeenCalledWith(
    { modelConfigId: undefined, model: undefined },
    { groupFolder: folder },
    { includeSession: false, ownerUserId: actor.id },
  );
});

test('scans long separator runs in linear time without quadratic backtracking', () => {
  const started = Date.now();
  expect(detectSensitiveSecret('_'.repeat(32768))).toBeNull();
  expect(detectSensitiveSecret('-_'.repeat(16384))).toBeNull();
  expect(detectSensitiveSecret('-----BEGIN' + ' '.repeat(16000))).toBeNull();
  expect(
    detectSensitiveSecret('api key' + ' '.repeat(32000) + ': placeholder'),
  ).toBeNull();
  expect(
    detectSensitiveSecret('https://example.com/?a=' + '.'.repeat(32000) + 'x.'),
  ).toBeNull();
  expect(detectSensitiveSecret('token=x' + '}'.repeat(32000) + 'x}')).toBe(
    'credential_assignment',
  );
  expect(
    detectSensitiveSecret('_'.repeat(1000) + 'password=private-value-123'),
  ).toBe('credential_assignment');
  expect(Date.now() - started).toBeLessThan(250);
});

test('bounds total memories scanned during preview even when all are filtered', async () => {
  db.runImmediateTransaction(() => {
    for (let i = 0; i < 510; i++) {
      create('token=private-value-' + String(i).padStart(6, '0'));
    }
  });
  const runner = vi.fn();
  const result = await preview({ ...context(), runModel: runner });
  expect(result).toMatchObject({
    analyzedCount: 0,
    filteredSecretCount: 500,
    scannedCount: 500,
    truncated: true,
    suggestions: [],
  });
  expect(runner).not.toHaveBeenCalled();
});

test.each([
  'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  'secret_access_key: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  '{"secretAccessKey":"wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"}',
])(
  'filters AWS secret access key assignments in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create('AWS_SECRET_ACCESS_KEY=${AWS_SECRET_ACCESS_KEY}');
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain(
          'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        );
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('${AWS_SECRET_ACCESS_KEY}');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  '{"anthropicAuthToken":"private-value-123"}',
  '{"anthropicApiKey":"private-value-123"}',
  '{"claudeCodeOauthToken":"private-value-123"}',
  'ACCESS_KEY=private-value-123456',
  'accessKey: private-value-123456',
  'dbPassword=private-value-123',
])(
  'filters camelCase credential assignments in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create('tokenizer=private-value-123');
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('tokenizer=private-value-123');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  'DB_PASSWORD：correct-horse-battery-staple',
  'DB_PASSWORD＝correct-horse-battery-staple',
  'DB_PASSWORD：“correct horse battery staple”',
  'DB_PASSWORD：private-value-123，注意保密',
])(
  'filters credential assignments using Chinese punctuation in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create('DB_PASSWORD：changeme，不要提交');
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('correct-horse-battery-staple');
        expect(prompt).not.toContain('correct horse battery staple');
        expect(prompt).not.toContain('private-value-123');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('changeme');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  '数据库密码：correct-horse-123',
  '数据库密码是 correct-horse-123',
  '登录密码为 123456',
  '管理员口令=private-pass-456',
  'API密钥: secret-key-value-789',
  '访问令牌：“private-token-999”',
  'SSH私钥：private-ssh-value-111',
])(
  'filters Chinese credential labels in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create('数据库密码：见环境变量，测试密码为随机生成');
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('correct-horse-123');
        expect(prompt).not.toContain('123456');
        expect(prompt).not.toContain('private-pass-456');
        expect(prompt).not.toContain('secret-key-value-789');
        expect(prompt).not.toContain('private-token-999');
        expect(prompt).not.toContain('private-ssh-value-111');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('见环境变量');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  'Server=db;UID=alice;PWD=private-value-123',
  'db_pwd=private-value-123',
])(
  'filters abbreviated PWD password assignments in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create('Shell working dir PWD=/Users/alice/project');
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('private-value-123');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('/Users/alice/project');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  '**Password**: correct-horse-battery-staple',
  '**Password:** correct-horse-battery-staple',
  '__password__ = private-value-123',
  '_API_KEY_: private-value-123',
  '`DB_PASSWORD`: private-value-123',
  '**API key**: `private-value-123456`',
  '**数据库密码**：correct-horse-123',
])(
  'filters Markdown-formatted credentials in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create('**Password**: `changeme`');
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('correct-horse-battery-staple');
        expect(prompt).not.toContain('private-value-123');
        expect(prompt).not.toContain('correct-horse-123');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('changeme');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test('resolves SQLite timestamps per page, including for a cross-page merge suggestion', async () => {
  const items = db.runImmediateTransaction(() =>
    Array.from(
      { length: 101 },
      (_, i) =>
        service.createWorkspaceMemory({
          ...context(),
          kind: 'fact',
          content: `fact ${i}`,
          validFrom:
            i === 0 ? '2026-01-01  12:00:00' : '2026-01-01T20:00:00+08:00',
          validUntil: '2027-01-01T00:00:00Z',
          expiresAt: '2028-01-01T00:00:00Z',
        }).item.id,
    ),
  );
  const prepare = vi.spyOn(Database.prototype, 'prepare');
  try {
    const result = await preview({
      ...context(),
      runModel: async () =>
        response({
          ...update,
          action: 'merge',
          sources: [items[0], items[100]],
        }),
    });
    expect(result.analyzedCount).toBe(101);
    expect(result.suggestions[0].sourceItems.map((i) => i.validFrom)).toEqual([
      '2026-01-01T12:00:00.000Z',
      '2026-01-01T12:00:00.000Z',
    ]);
    expect(
      prepare.mock.calls.filter(([sql]) => /julianday\(/i.test(sql)).length,
    ).toBeLessThanOrEqual(2);
  } finally {
    prepare.mockRestore();
  }
});

test('does not turn dynamic SQLite time keywords into fixed preview dates', async () => {
  for (const validFrom of ['NOW', 'subsec', 'SubSecond']) {
    store.createWorkspaceMemoryItem({
      workspaceJid,
      value: { kind: 'fact', content: 'dynamic', validFrom },
      context: { actorId: actor.id, sourceType: 'migration' },
    });
  }
  const runModel = vi.fn(async () => response());
  expect(await preview({ ...context(), runModel })).toMatchObject({
    scannedCount: 3,
    analyzedCount: 0,
  });
  expect(runModel).not.toHaveBeenCalled();
});

test('normalizes multi-space SQLite timestamps and excludes unrepresentable validity fields from preview', async () => {
  const multiSpace = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    content: 'multi-space valid',
    validFrom: '2026-01-01  12:00:00',
  }).item.id;
  const unrepresentable = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    content: 'date-only-z invalid in sqlite',
    validFrom: '2026-01-01Z',
  }).item.id;
  const previewResult = await preview({
    ...context(),
    runModel: async (prompt) => {
      const rows = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
      expect(rows).toEqual([
        expect.objectContaining({
          id: multiSpace,
          validFrom: '2026-01-01T12:00:00.000Z',
        }),
      ]);
      expect(prompt).not.toContain(unrepresentable);
      return response(update);
    },
  });
  expect(previewResult.analyzedCount).toBe(1);
});

test.each([
  'Cookie: happyclaw_session=signed-session-payload.signature12345',
  'Cookie: __Host-happyclaw_session=signed-session-payload.signature12345',
  '__Host-happyclaw_session=signed-session-payload.signature12345',
  'Cookie: session=signed-session-payload.signature12345',
  'Set-Cookie: session=signed-session-payload.signature12345; HttpOnly; Path=/',
  'Cookie: connect.sid=signed-session-payload.signature12345',
  'Cookie: sessionid=signed-session-payload.signature12345',
  'Cookie: JSESSIONID=signed-session-payload.signature12345',
  'Cookie: PHPSESSID=signed-session-payload.signature12345',
])(
  'filters HappyClaw session cookies in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create('Cookie: theme=dark-mode-preference');
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('signed-session-payload.signature12345');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('theme=dark-mode-preference');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  '助记词：abandon ability able about above absent absorb abstract absurd abuse access accident',
  'Seed phrase: abandon ability able about above absent absorb abstract absurd abuse access accident',
  'Recovery phrase: alpha bravo charlie delta',
  'SEED_PHRASE="alpha bravo charlie delta"',
  'recovery_phrase=alpha bravo charlie delta',
  'seedPhrase: alpha bravo charlie delta',
])(
  'filters multi-word recovery phrases in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create('助记词：已脱敏，Seed phrase: <placeholder>');
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('abandon ability');
        expect(prompt).not.toContain('alpha bravo');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('已脱敏');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  'The database password is correct-horse-battery-staple.',
  'The database password is set to my-private-password.',
  'The login password is 123456',
  'The API key is secret_value_12345.',
  'The API key is set to secret_value_12345.',
  'The admin password is "correct horse battery staple"',
  'API Key 为 secret_value_12345',
  'token 是 secret_value_12345',
])(
  'filters English prose credential disclosures in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create(
      'The database password is stored in Vault and the API key is configured via env.',
    );
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('correct-horse-battery-staple');
        expect(prompt).not.toContain('my-private-password');
        expect(prompt).not.toContain('123456');
        expect(prompt).not.toContain('secret_value_12345');
        expect(prompt).not.toContain('correct horse battery staple');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('stored in Vault');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  'mysql --password private-value-123',
  'mysql --password 123456',
  'deploy --api-key private-value-123',
  'deploy --token "correct horse battery staple"',
])(
  'filters command-line credential flags in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create(
      'mysql --password $MYSQL_PWD --host=localhost and deploy --api-key changeme',
    );
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('private-value-123');
        expect(prompt).not.toContain('123456');
        expect(prompt).not.toContain('correct horse battery staple');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('$MYSQL_PWD');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  'Server=db;UID=alice;PWD={Example;Pass123}',
  'DB_PASSWORD={MySecret99}',
  'DB_PASSWORD=[MySecret99]',
])(
  'filters braced or bracketed real passwords while keeping template placeholders: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create(
      'DB_PASSWORD={DB_PASS}, API_KEY={{API_KEY}}, SECRET=[placeholder]',
    );
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('Example;Pass123');
        expect(prompt).not.toContain('MySecret99');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('{DB_PASS}');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test('没有已保存连接时沿用工作区指定的 OAuth 令牌和模型', async () => {
  create('A');
  const config = await import('../src/runtime-config.js');
  const global = vi.spyOn(config, 'getClaudeProviderConfig').mockReturnValue({
    anthropicBaseUrl: '',
    anthropicAuthToken: '',
    anthropicApiKey: '',
    claudeCodeOauthToken: 'host-account',
    claudeOAuthCredentials: null,
    anthropicModel: 'host-model',
    updatedAt: null,
  });
  const local = vi.spyOn(config, 'getContainerEnvConfig').mockReturnValue({
    claudeCodeOauthToken: 'workspace-account',
    anthropicModel: 'workspace-model',
    customEnv: { WORKSPACE_ONLY: 'ignored' },
  });
  try {
    binding.mockReturnValueOnce({ source: 'none', provider: null });
    query.mockResolvedValueOnce(response());
    expect((await post('preview')).status).toBe(200);
    expect(query).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        model: 'workspace-model',
        customEnv: {},
        providerConfig: expect.objectContaining({
          claudeCodeOauthToken: 'workspace-account',
        }),
      }),
    );
  } finally {
    local.mockRestore();
    global.mockRestore();
  }
});

test('supports environment-only deployments when binding source is none', async () => {
  create('A');
  const runtimeConfig = await import('../src/runtime-config.js');
  const envOnlySpy = vi
    .spyOn(runtimeConfig, 'getClaudeProviderConfig')
    .mockReturnValueOnce({
      anthropicBaseUrl: '',
      anthropicAuthToken: '',
      anthropicApiKey: 'env-only-api-key',
      claudeCodeOauthToken: '',
      claudeOAuthCredentials: null,
      anthropicModel: 'env-only-model',
      updatedAt: null,
    });
  try {
    binding.mockReturnValueOnce({
      source: 'none',
      provider: null,
      modelConfigId: null,
      model: null,
    });
    query.mockResolvedValueOnce(response());
    expect((await post('preview')).status).toBe(200);
    expect(query).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        model: 'env-only-model',
        providerConfig: expect.objectContaining({
          anthropicApiKey: 'env-only-api-key',
        }),
      }),
    );
  } finally {
    envOnlySpy.mockRestore();
  }
});

test.each([
  'DB_PASSWORD=Ab)1234567',
  'DB_PASSWORD=Ab]1234567',
  'DB_PASSWORD=Ab,1234567',
  'DB_PASSWORD=Ab;1234567',
])(
  'filters unquoted passwords containing delimiter characters in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create('(token=YOUR_TOKEN), DB_PASSWORD=[placeholder]');
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('1234567');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('YOUR_TOKEN');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  'PGPASSWORD=private-value-123456',
  'DBPASSWORD=123456',
  'MYAPIKEY=private-value-123456',
  'password=123456',
  '密码：123456',
  'Server=db;PWD=9876',
])(
  'filters explicitly labeled short and unseparated passwords in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create('password=none and 密码：见环境变量');
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('private-value-123456');
        expect(prompt).not.toContain('123456');
        expect(prompt).not.toContain('9876');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('password=none');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each(['2026-01-01T00:00:00+0000', '2026-01-01Z', '2026-01-01t00:00:00Z'])(
  'rejects merging SQLite-incompatible timestamp %s with recallable Z timestamp',
  async (nonSqliteTs) => {
    const nonSqlite = service.createWorkspaceMemory({
      ...context(),
      kind: 'fact',
      content: 'non-sqlite ts',
      validFrom: nonSqliteTs,
    }).item.id;
    const sqliteUtc = service.createWorkspaceMemory({
      ...context(),
      kind: 'fact',
      content: 'sqlite utc',
      validFrom: '2026-01-01T00:00:00Z',
    }).item.id;
    const previewResult = await preview({
      ...context(),
      runModel: async () =>
        response({
          ...update,
          action: 'merge',
          sources: [nonSqlite, sqliteUtc],
        }),
    });
    expect(previewResult.suggestions).toEqual([]);
    expect(
      apply({ ...context(), operations: [op('merge', nonSqlite, sqliteUtc)] })
        .rejected,
    ).toMatchObject([{ code: 'incompatible_validity_window' }]);
  },
);

test('interprets offset-free ISO validity timestamps as UTC like SQLite julianday', async () => {
  const utcEight = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    content: 'offset-free 08:00',
    validFrom: '2026-01-01T08:00:00',
  }).item.id;
  const utcZero = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    content: 'explicit 00:00Z',
    validFrom: '2026-01-01T00:00:00Z',
  }).item.id;
  const utcEightExplicit = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    content: 'explicit 08:00Z',
    validFrom: '2026-01-01T08:00:00Z',
  }).item.id;
  const previewResult = await preview({
    ...context(),
    runModel: async (prompt) => {
      const rows = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: utcEight,
            validFrom: '2026-01-01T08:00:00.000Z',
          }),
        ]),
      );
      return response(
        { ...update, action: 'merge', sources: [utcEight, utcZero] },
        { ...update, action: 'merge', sources: [utcEight, utcEightExplicit] },
      );
    },
  });
  expect(previewResult.suggestions).toHaveLength(1);
  expect(previewResult.suggestions[0].sourceItems.map((s) => s.id)).toEqual([
    utcEight,
    utcEightExplicit,
  ]);
  expect(
    apply({ ...context(), operations: [op('merge', utcEight, utcZero)] })
      .rejected,
  ).toMatchObject([{ code: 'incompatible_validity_window' }]);
  expect(
    apply({
      ...context(),
      operations: [op('merge', utcEight, utcEightExplicit)],
    }).applied,
  ).toHaveLength(1);
});

test('merges memories whose validity timestamps represent the same instant', async () => {
  const a = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    content: 'same window A',
    validFrom: '2026-01-01T00:00:00Z',
    expiresAt: '2026-06-01T00:00:00.000Z',
  }).item.id;
  const b = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    content: 'same window B',
    validFrom: '2026-01-01T08:00:00+08:00',
    expiresAt: '2026-06-01T00:00:00Z',
  }).item.id;
  const result = await preview({
    ...context(),
    runModel: async () =>
      response({ ...update, action: 'merge', sources: [a, b] }),
  });
  expect(result.suggestions).toHaveLength(1);
  expect(
    apply({ ...context(), operations: [op('merge', a, b)] }).applied,
  ).toHaveLength(1);
});

test('passes only bound provider customEnv to the host query', async () => {
  create('A');
  const runtimeConfig = await import('../src/runtime-config.js');
  const folder = workspaceJid.slice(4);
  runtimeConfig.saveContainerEnvConfig(folder, {
    customEnv: { ANTHROPIC_CUSTOM_HEADERS: 'X-Tenant: ws-1' },
  });
  binding.mockReturnValueOnce({
    source: 'agent',
    provider: {
      id: 'p-bound',
      type: 'third_party',
      anthropicApiKey: 'test',
      anthropicModel: 'model-a',
      models: [{ id: 'model-a' }],
      customEnv: { PROVIDER_FLAG: '1' },
    },
    model: 'model-a',
  });
  query.mockResolvedValueOnce(response());
  expect((await post('preview')).status).toBe(200);
  expect(query).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({
      providerId: 'p-bound',
      customEnv: { PROVIDER_FLAG: '1' },
      timeout: 180_000,
    }),
  );
  expect(query.mock.lastCall?.[1]).not.toHaveProperty('workspaceCustomEnv');
});

test.each([
  'API key: private-value-123456',
  'AWS secret access key: private-value-123456',
  'Client secret = private-value-123456',
  'Access token：private-value-123456',
])(
  'filters space-separated credential labels in preview and apply: %s',
  async (content) => {
    const hidden = create(content);
    const safe = create('API key: changeme');
    const unsafe = { ...replacement, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain('private-value-123456');
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('API key: changeme');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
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
  },
);

test.each([
  [
    'Database password:',
    'correct-horse-battery-staple',
    'credential_assignment',
  ],
  [
    'Database password',
    'correct horse battery staple',
    'credential_assignment',
  ],
  ['API key', 'private-value-123456', 'credential_assignment'],
  ['数据库密码', 'correct-horse-123', 'credential_assignment'],
  ['Authorization', 'Basic dXNlcjpzZWNyZXQ=', 'basic_auth'],
])(
  'filters credentials split across memory title and content in preview and apply: %s',
  async (title, content, expectedCode) => {
    const hidden = service.createWorkspaceMemory({
      ...context(),
      kind: 'fact',
      title,
      content,
    }).item.id;
    const safe = service.createWorkspaceMemory({
      ...context(),
      kind: 'fact',
      title: 'Database password policy',
      content: 'Rotate credentials quarterly via Vault',
    }).item.id;
    const unsafe = { kind: 'fact' as const, title, content };
    const result = await preview({
      ...context(),
      runModel: async (prompt) => {
        expect(prompt).not.toContain(content);
        expect(prompt).not.toContain(hidden);
        expect(prompt).toContain('Rotate credentials quarterly');
        return response(
          { ...update, sources: [hidden] },
          { ...update, proposedItem: unsafe },
          update,
        );
      },
    });
    expect(result).toMatchObject({
      analyzedCount: 1,
      filteredSecretCount: 2,
      suggestions: [{ sourceItems: [{ id: safe }] }],
    });
    const batch = apply({
      ...context(),
      operations: [
        op('update', hidden),
        { ...op('update', safe), proposedItem: unsafe },
      ],
    });
    expect(batch.rejected.map((r) => r.code)).toEqual(
      Array(2).fill(`contains_secret:${expectedCode}`),
    );
  },
);

test('blocks container workspace_env custom endpoints on host while allowing host workspaces and default-endpoint keys', async () => {
  create('A');
  const runtimeConfig = await import('../src/runtime-config.js');
  const folder = workspaceJid.slice(4);
  runtimeConfig.saveContainerEnvConfig(folder, {
    anthropicBaseUrl: 'https://workspace-gateway.example.com',
    anthropicAuthToken: 'ws-token',
    claudeCodeOauthToken: 'legacy-oauth-token',
    claudeOAuthCredentials: {
      accessToken: 'legacy-access',
      refreshToken: 'legacy-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    },
    anthropicModel: 'ws-model',
    customEnv: { WORKSPACE_ONLY: '1' },
  });
  // Container-mode workspace must not route custom anthropicBaseUrl through host sdkQuery.
  query.mockClear();
  binding.mockReturnValueOnce({
    source: 'workspace_env',
    provider: null,
    modelConfigId: null,
    model: null,
  });
  expect((await post('preview')).status).toBe(400);
  expect(query).not.toHaveBeenCalled();

  // Container-mode workspace with only an API key inherits the centrally configured
  // global endpoint and its connection customEnv via mergeClaudeEnvConfig.
  const globalSpy = vi
    .spyOn(runtimeConfig, 'getClaudeProviderConfig')
    .mockReturnValueOnce({
      anthropicBaseUrl: 'https://global-gateway.example.com',
      anthropicAuthToken: 'global-token',
      anthropicApiKey: '',
      claudeCodeOauthToken: '',
      claudeOAuthCredentials: null,
      anthropicModel: 'global-model',
      updatedAt: null,
    });
  const globalProviderSpy = vi
    .spyOn(runtimeConfig, 'getGlobalProvider')
    .mockReturnValue({
      id: 'global-gateway',
      name: 'Global Gateway',
      type: 'third_party',
      anthropicBaseUrl: 'https://global-gateway.example.com',
      anthropicAuthToken: 'global-token',
      anthropicApiKey: '',
      claudeCodeOauthToken: '',
      claudeOAuthCredentials: null,
      anthropicModel: 'global-model',
      customEnv: {
        ANTHROPIC_API_KEY: 'legacy-global-api-key',
        ANTHROPIC_AUTH_TOKEN: 'legacy-global-auth-token',
        ANTHROPIC_CUSTOM_HEADERS:
          'Authorization: Bearer global-header-secret\nX-Api-Key: global-key-secret\nX-Global-Gateway: required',
      },
      models: ['global-model'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
  try {
    runtimeConfig.saveContainerEnvConfig(folder, {
      anthropicApiKey: 'ws-official-key',
      anthropicModel: 'ws-model',
    });
    binding.mockReturnValueOnce({
      source: 'workspace_env',
      provider: null,
      modelConfigId: null,
      model: null,
    });
    query.mockResolvedValueOnce(response());
    expect((await post('preview')).status).toBe(200);
    expect(query).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        model: 'ws-model',
        customEnv: { ANTHROPIC_CUSTOM_HEADERS: 'X-Global-Gateway: required' },
        providerConfig: expect.objectContaining({
          anthropicBaseUrl: 'https://global-gateway.example.com',
          anthropicApiKey: 'ws-official-key',
          anthropicAuthToken: '',
        }),
      }),
    );
  } finally {
    globalSpy.mockRestore();
  }

  // Also works when global provider is the internal Codex subscription gateway:
  // workspace-supplied Anthropic API key must NOT inherit the internal Codex gateway URL.
  const { CODEX_GATEWAY_BASE_URL_PLACEHOLDER } =
    await import('../src/codex-gateway/types.js');
  const codexGlobalSpy = vi
    .spyOn(runtimeConfig, 'getClaudeProviderConfig')
    .mockReturnValueOnce({
      anthropicBaseUrl: CODEX_GATEWAY_BASE_URL_PLACEHOLDER,
      anthropicAuthToken: 'codex-provider-id',
      anthropicApiKey: '',
      claudeCodeOauthToken: '',
      claudeOAuthCredentials: null,
      anthropicModel: 'gpt-5.4',
      updatedAt: null,
    });
  try {
    binding.mockReturnValueOnce({
      source: 'workspace_env',
      provider: null,
      modelConfigId: null,
      model: null,
    });
    query.mockResolvedValueOnce(response());
    expect((await post('preview')).status).toBe(200);
    expect(query).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        model: 'ws-model',
        customEnv: {},
        providerConfig: expect.objectContaining({
          anthropicBaseUrl: '',
          anthropicApiKey: 'ws-official-key',
          anthropicAuthToken: '',
        }),
      }),
    );
  } finally {
    codexGlobalSpy.mockRestore();
  }

  // Also works when no global provider exists (getClaudeProviderConfig throws NoModelConnectionError).
  class NoModelConnectionError extends Error {}
  const noGlobalSpy = vi
    .spyOn(runtimeConfig, 'getClaudeProviderConfig')
    .mockImplementationOnce(() => {
      throw new NoModelConnectionError('还没有模型连接，请先在设置里添加模型');
    });
  try {
    binding.mockReturnValueOnce({
      source: 'workspace_env',
      provider: null,
      modelConfigId: null,
      model: null,
    });
    query.mockResolvedValueOnce(response());
    expect((await post('preview')).status).toBe(200);
    expect(query).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        model: 'ws-model',
        customEnv: {},
        providerConfig: expect.objectContaining({
          anthropicBaseUrl: '',
          anthropicApiKey: 'ws-official-key',
        }),
      }),
    );
  } finally {
    noGlobalSpy.mockRestore();
  }

  // Admin-owned host-execution workspace may use its custom workspace_env endpoint,
  // without forwarding global connection customEnv, while still stripping legacy OAuth credentials.
  user = { id: actor.id, role: 'admin' };
  db.updateUserFields(actor.id, { role: user.role });
  db.setRegisteredGroup(workspaceJid, {
    ...db.getRegisteredGroup(workspaceJid)!,
    executionMode: 'host',
  });
  runtimeConfig.saveContainerEnvConfig(folder, {
    anthropicBaseUrl: 'https://workspace-gateway.example.com',
    anthropicAuthToken: 'ws-token',
    claudeCodeOauthToken: 'legacy-oauth-token',
    claudeOAuthCredentials: {
      accessToken: 'legacy-access',
      refreshToken: 'legacy-refresh',
      expiresAt: Date.now() + 3600000,
      scopes: ['user:inference'],
    },
    anthropicModel: 'ws-model',
    customEnv: { WORKSPACE_ONLY: '1' },
  });
  try {
    binding.mockReturnValueOnce({
      source: 'workspace_env',
      provider: null,
      modelConfigId: null,
      model: null,
    });
    query.mockResolvedValueOnce(response());
    expect((await post('preview')).status).toBe(200);
    expect(query).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        model: 'ws-model',
        customEnv: {},
        timeout: 180_000,
        providerConfig: expect.objectContaining({
          anthropicBaseUrl: 'https://workspace-gateway.example.com',
          anthropicAuthToken: 'ws-token',
          anthropicModel: 'ws-model',
          claudeCodeOauthToken: '',
          claudeOAuthCredentials: null,
        }),
      }),
    );
    expect(query.mock.lastCall?.[1]).not.toHaveProperty('providerId');

    // Host workspace overriding ONLY anthropicBaseUrl must NOT forward global
    // credentials (API key / auth token / OAuth) to the custom workspace endpoint.
    const globalAuthSpy = vi
      .spyOn(runtimeConfig, 'getClaudeProviderConfig')
      .mockReturnValue({
        anthropicBaseUrl: 'https://global-gateway.example.com',
        anthropicAuthToken: 'global-secret-token',
        anthropicApiKey: 'global-secret-key',
        claudeCodeOauthToken: 'global-oauth-token',
        claudeOAuthCredentials: null,
        anthropicModel: 'global-model',
        updatedAt: null,
      });
    try {
      runtimeConfig.saveContainerEnvConfig(folder, {
        anthropicBaseUrl: 'https://workspace-endpoint-only.example.com',
        anthropicModel: 'ws-local-model',
      });
      binding.mockReturnValueOnce({
        source: 'workspace_env',
        provider: null,
        modelConfigId: null,
        model: null,
      });
      query.mockResolvedValueOnce(response());
      expect((await post('preview')).status).toBe(200);
      expect(query).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({
          model: 'ws-local-model',
          customEnv: {},
          providerConfig: expect.objectContaining({
            anthropicBaseUrl: 'https://workspace-endpoint-only.example.com',
            anthropicApiKey: '',
            anthropicAuthToken: '',
            claudeCodeOauthToken: '',
            claudeOAuthCredentials: null,
          }),
        }),
      );
    } finally {
      globalAuthSpy.mockRestore();
    }
  } finally {
    db.updateUserFields(actor.id, { role: actor.role });
    globalProviderSpy.mockRestore();
  }
});

test('falls back to provider default model when bound agent model is no longer offered', async () => {
  create('A');
  binding.mockReturnValueOnce({
    source: 'agent',
    provider: {
      id: 'p-catalog',
      type: 'third_party',
      anthropicApiKey: 'test',
      anthropicModel: 'current-default',
      models: [{ id: 'current-default' }],
    },
    model: 'removed-model',
  });
  query.mockResolvedValueOnce(response());
  expect((await post('preview')).status).toBe(200);
  expect(query).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({
      providerId: 'p-catalog',
      model: 'current-default',
    }),
  );
});

test('includes canonical validity window metadata and filters secrets inside validity timestamps', async () => {
  const windowed = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    title: 'Q1 窗口',
    content: '一季度有效配置',
    validFrom: '2026-01-01T00:00:00Z',
    validUntil: '2026-03-31T23:59:59Z',
    expiresAt: '2026-04-01T00:00:00Z',
  }).item.id;
  const hidden = service.createWorkspaceMemory({
    ...context(),
    kind: 'fact',
    title: '隐蔽时间窗',
    content: '普通正文',
    validFrom: '2026-01-01 (DB_PASSWORD=private-value-123)',
  }).item.id;
  const result = await preview({
    ...context(),
    runModel: async (prompt) => {
      expect(prompt).toContain('Current time:');
      expect(prompt).not.toContain('private-value-123');
      expect(prompt).not.toContain(hidden);
      const rows = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
      expect(rows).toEqual([
        expect.objectContaining({
          id: windowed,
          validFrom: '2026-01-01T00:00:00.000Z',
          validUntil: '2026-03-31T23:59:59.000Z',
          expiresAt: '2026-04-01T00:00:00.000Z',
        }),
      ]);
      return response(update);
    },
  });
  expect(result).toMatchObject({
    analyzedCount: 1,
    filteredSecretCount: 1,
    suggestions: [
      {
        sourceItems: [
          {
            id: windowed,
            validFrom: '2026-01-01T00:00:00.000Z',
            validUntil: '2026-03-31T23:59:59.000Z',
            expiresAt: '2026-04-01T00:00:00.000Z',
          },
        ],
      },
    ],
  });
  expect(
    apply({ ...context(), operations: [op('forget', hidden)] }).rejected,
  ).toMatchObject([{ code: 'contains_secret:credential_assignment' }]);
});

test('server history can undo even when the old content exceeds the PATCH size limit', async () => {
  const content = '文'.repeat(24000);
  const large = create(content);
  const result = await preview({
    ...context(),
    runModel: async () => response(update),
  });
  expect(result.suggestions).toMatchObject([{ sourceItems: [{ id: large }] }]);
  const { undoId } = apply({ ...context(), operations: [op('update', large)] })
    .applied[0];
  expect((await post('undo', { undoId })).status).toBe(200);
  expect(item(large).content).toBe(content);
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
