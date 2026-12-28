// @vitest-environment happy-dom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { MemoryConsolidateDialog } from './MemoryConsolidateDialog';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ api: { get, post } }));
function recent(...labels: string[]) {
  return {
    storeRevision: 10,
    recent: labels.map((label, index) => ({
      undoId: 'server-' + index,
      action: 'merge',
      label,
      createdAt: '2026-10-01T00:00:00Z',
    })),
  };
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const onMutated = vi.fn();
const path = '/api/memory/workspaces/web%3Aa/consolidate/';
const source = (
  id: string,
  extra?: { validFrom?: string; validUntil?: string; expiresAt?: string },
) => ({
  id,
  kind: 'fact',
  content: 'original ' + id,
  title: 'title ' + id,
  revision: 3,
  expectedRevision: 3,
  updatedAt: '2026-10-01T00:00:00Z',
  ...extra,
});
const proposedItem = {
  kind: 'decision',
  title: 'unified',
  content: 'new version',
};
const preview = {
  workspaceJid: 'web:a',
  storeRevision: 4,
  analyzedCount: 4,
  scannedCount: 500,
  truncated: true,
  filteredSecretCount: 1,
  summary: '',
  model: 'test',
  suggestions: [
    {
      id: 'a',
      category: 'duplicate',
      action: 'merge',
      reason: 'same meaning',
      sourceItems: [source('one'), source('two')],
      proposedItem,
    },
    {
      id: 'b',
      category: 'conflict',
      action: 'update',
      reason: 'new evidence',
      sourceItems: [source('three')],
      proposedItem,
    },
    {
      id: 'c',
      category: 'outdated',
      action: 'forget',
      reason: 'obsolete',
      sourceItems: [
        source('four', {
          validFrom: '2026-01-01T00:00:00',
          validUntil: '2026-03-31T23:59:59Z',
          expiresAt: '2026-04-01T00:00:00Z',
        }),
      ],
      proposedItem: null,
    },
  ],
};
const success = (...ids: string[]) => ({
  applied: ids.map((id) => ({
    id,
    action: preview.suggestions.find((s) => s.id === id)?.action,
    undoId: 'undo-' + id,
  })),
  conflicts: [],
  rejected: [],
});
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  get.mockReset().mockResolvedValue(recent());
  post.mockReset().mockResolvedValue(preview);
  onMutated.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
function render(workspaceJid = 'web:a', open = true, ownerId = 'alice') {
  return act(async () =>
    root.render(
      <StrictMode>
        <MemoryConsolidateDialog
          ownerId={ownerId}
          open={open}
          workspaceJid={workspaceJid}
          onOpenChange={vi.fn()}
          onMutated={onMutated}
        />
      </StrictMode>,
    ),
  );
}
const text = () => document.body.textContent;
async function click(label: string) {
  const button = Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent === label,
  );
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}
test('opens with analysis, category badges, source metadata and diffs', async () => {
  await render('web:a', false);
  expect(post).not.toHaveBeenCalled();
  await render();
  expect(get).toHaveBeenCalledExactlyOnceWith(path + 'recent');
  expect(post).toHaveBeenCalledExactlyOnceWith(
    path + 'preview',
    undefined,
    195_000,
  );
  expect(text()).toContain('已扫描 500');
  expect(text()).toContain('未覆盖全部');
  for (const value of [
    '重复',
    '冲突',
    '过时',
    '合并',
    '更新',
    '遗忘',
    '修改前（来源条目）',
    '修改后（建议结果）',
    'original one',
    'title two',
    'r3',
    'new version',
    '该条目将被遗忘',
    '已过滤 1',
    `生效起 ${new Date('2026-01-01T00:00:00Z').toLocaleString()}`,
    '生效至',
    '过期于',
  ])
    expect(text()).toContain(value);
});
test('applies a merge with both revisions and undoes it with only the server receipt', async () => {
  await render();
  post.mockResolvedValueOnce(success('a'));
  get.mockResolvedValueOnce(recent('title one'));
  await click('确认应用');
  expect(post).toHaveBeenLastCalledWith(path + 'apply', {
    operations: [
      {
        id: 'a',
        category: 'duplicate',
        action: 'merge',
        reason: 'same meaning',
        sources: [
          { itemId: 'one', expectedRevision: 3 },
          { itemId: 'two', expectedRevision: 3 },
        ],
        proposedItem,
      },
    ],
  });
  expect(text()).not.toContain('same meaning');
  expect(text()).toContain('title one');
  expect(onMutated).toHaveBeenCalledOnce();
  post.mockResolvedValueOnce({
    storeRevision: 8,
    restoredItemIds: ['one', 'two'],
  });
  await click('撤销');
  expect(post).toHaveBeenLastCalledWith(path + 'undo', { undoId: 'server-0' });
  expect(text()).toContain('已撤销');
  expect(onMutated).toHaveBeenCalledTimes(2);
});

test('retains earlier undo buttons and shows conflicts without replaying old content', async () => {
  await render();
  post.mockResolvedValueOnce(success('a')).mockResolvedValueOnce(success('b'));
  get
    .mockResolvedValueOnce(recent('第一项'))
    .mockResolvedValueOnce(recent('第二项', '第一项'));
  await click('确认应用');
  await click('确认应用');
  expect(
    Array.from(document.querySelectorAll('button')).filter(
      (b) => b.textContent === '撤销',
    ),
  ).toHaveLength(2);
  post.mockRejectedValueOnce({
    status: 409,
    body: { message: '记忆已更改，无法撤销' },
  });
  await click('撤销');
  expect(text()).toContain('记忆已更改，无法撤销');
  expect(onMutated).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenCalledTimes(4);
});
test('reopens after a lost apply response with server labels and no paid preview', async () => {
  await render();
  post.mockRejectedValueOnce(new Error('lost response'));
  get.mockResolvedValue(recent('第一条', '第二条'));
  await click('确认应用');
  expect(text()).toContain('第一条');
  await render('web:a', false);
  await render();
  expect(post).toHaveBeenCalledTimes(2);
  expect(text()).toContain('第一条');
  expect(text()).toContain('第二条');
  get.mockResolvedValue(recent());
  post.mockResolvedValueOnce({ storeRevision: 11 });
  await click('撤销');
  expect(post).toHaveBeenLastCalledWith(path + 'undo', { undoId: 'server-0' });
  expect(post).toHaveBeenCalledTimes(3);
  await click('开始分析');
  expect(post.mock.lastCall?.[0]).toBe(path + 'preview');
});

test('failed receipt reads never start paid analysis, including on focus or retry', async () => {
  get.mockRejectedValueOnce(new Error('failed to load'));
  await render();
  expect(text()).toContain('failed to load');
  expect(post).not.toHaveBeenCalled();
  await click('重新读取');
  expect(post).not.toHaveBeenCalled();
  expect(text()).toContain('开始分析');
  get.mockResolvedValueOnce(recent('另一个标签页'));
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(text()).toContain('另一个标签页');
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(text()).not.toContain('另一个标签页');
  expect(post).not.toHaveBeenCalled();
});

test('ignores stale receipt replies across account and workspace switches', async () => {
  let finish!: (result: ReturnType<typeof recent>) => void;
  get
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce(recent('新账号'));
  await render();
  await render('web:a', true, 'bob');
  await act(async () => finish(recent('旧账号')));
  expect(text()).toContain('新账号');
  expect(text()).not.toContain('旧账号');
  expect(post).not.toHaveBeenCalled();
  await render('web:b', true, 'bob');
  expect(get.mock.lastCall?.[0]).toContain('web%3Ab/consolidate/recent');
  expect(text()).not.toContain('新账号');
  expect(post).toHaveBeenCalledOnce();
});

test('reopening after navigation recovers a committed batch before its delayed response', async () => {
  await render();
  let finish!: (result: ReturnType<typeof success>) => void;
  post.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await click('确认应用');
  await render('web:a', false);
  get.mockResolvedValueOnce(recent('服务端已提交'));
  await render();
  await act(async () => finish(success('a')));
  expect(text()).toContain('服务端已提交');
  expect(text()).not.toContain('title one');
  expect(post).toHaveBeenCalledTimes(2);
  expect(onMutated).not.toHaveBeenCalled();
});

test('renders completed chunks while the next request is still pending', async () => {
  const large = { ...proposedItem, content: '文'.repeat(10000) };
  let finish!: (result: ReturnType<typeof success>) => void;
  post
    .mockResolvedValueOnce({
      ...preview,
      suggestions: preview.suggestions
        .slice(0, 2)
        .map((s) => ({ ...s, proposedItem: large })),
    })
    .mockResolvedValueOnce(success('a'))
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
  await render();
  await click('全选');
  await click('应用已选 (2)');
  expect(text()).toContain('已应用 1');
  expect(text()).toContain('撤销');
  expect(text()).not.toContain('same meaning');
  await act(async () => finish(success('b')));
  expect(text()).toContain('已应用 2');
  expect(onMutated).toHaveBeenCalledOnce();
});
test('applies only checked cards together', async () => {
  await render();
  await click('全选');
  await act(async () =>
    document
      .querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1]
      .click(),
  );
  post.mockResolvedValueOnce(success('a', 'c'));
  await click('应用已选 (2)');
  expect(
    post.mock.calls[1][1].operations.map((o: { id: string }) => o.id),
  ).toEqual(['a', 'c']);
  expect(text()).toContain('new evidence');
  expect(text()).not.toContain('obsolete');
});
test('skips without writing', async () => {
  await render();
  await click('跳过');
  expect(text()).not.toContain('same meaning');
  expect(post).toHaveBeenCalledOnce();
});
test('keeps conflicted suggestions and refreshes revisions', async () => {
  await render();
  post.mockResolvedValueOnce({
    ...success(),
    conflicts: [{ itemId: 'wmi_old', expectedRevision: 3, currentRevision: 4 }],
  });
  await click('确认应用');
  expect(text()).toContain('版本冲突：wmi_old，预期 r3，当前 r4');
  expect(text()).toContain('same meaning');
  await click('重新分析');
  expect(post.mock.calls[2][0]).toBe(path + 'preview');
  expect(text()).not.toContain('版本冲突');
});
test('retries errors and reports empty filtered results', async () => {
  post
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce({ ...preview, suggestions: [] });
  await render();
  expect(text()).toContain('unavailable');
  await click('重试分析');
  expect(text()).toContain('暂无待处理');
  expect(text()).toContain('已分析 4');
  expect(text()).toContain('已过滤 1');
});
test('ignores a late preview from another workspace', async () => {
  let finish!: (v: typeof preview) => void;
  post
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce({
      ...preview,
      workspaceJid: 'web:b',
      suggestions: [],
    });
  await render();
  expect(text()).toContain('正在分析');
  await render('web:b');
  await act(async () => finish(preview));
  expect(text()).not.toContain('same meaning');
  expect(text()).toContain('暂无待处理');
});

test('splits UTF-8 bodies between operations and combines feedback once', async () => {
  const large = { ...proposedItem, title: null, content: '文'.repeat(10000) };
  post
    .mockResolvedValueOnce({
      ...preview,
      suggestions: preview.suggestions.map((s) =>
        s.proposedItem ? { ...s, proposedItem: large } : s,
      ),
    })
    .mockResolvedValueOnce(success('a'))
    .mockResolvedValueOnce({
      ...success(),
      conflicts: [{ itemId: 'three', expectedRevision: 3, currentRevision: 4 }],
      rejected: [{ message: '无法遗忘' }],
    });
  await render();
  expect(text()).toContain('无标题记忆');
  await click('全选');
  await click('应用已选 (3)');
  const calls = post.mock.calls.slice(1);
  expect(calls).toHaveLength(2);
  for (const [url, body] of calls) {
    expect(url).toBe(path + 'apply');
    expect(
      new TextEncoder().encode(JSON.stringify(body)).length,
    ).toBeLessThanOrEqual(48 * 1024);
  }
  expect(calls[0][1].operations).toMatchObject([
    { id: 'a', sources: [{ itemId: 'one' }, { itemId: 'two' }] },
  ]);
  expect(calls[1][1].operations).toMatchObject([{ id: 'b' }, { id: 'c' }]);
  expect(text()).toContain('已应用 1');
  expect(text()).toContain('版本冲突：three');
  expect(text()).toContain('未应用：无法遗忘');
  expect(text()).not.toContain('same meaning');
  expect(onMutated).toHaveBeenCalledOnce();
});

test('associates conflict and rejection feedback with the affected suggestion cards', async () => {
  post.mockResolvedValueOnce(preview).mockResolvedValueOnce({
    ...success('a'),
    conflicts: [
      {
        id: 'b',
        itemId: 'three',
        expectedRevision: 3,
        currentRevision: 5,
        message: 'stale',
      },
    ],
    rejected: [
      {
        id: 'c',
        code: 'contains_secret',
        message: '建议包含敏感凭据',
      },
    ],
  });
  await render();
  await click('全选');
  await click('应用已选 (3)');
  const cardB = document.querySelector<HTMLElement>(
    'article[data-suggestion-id="b"]',
  );
  const cardC = document.querySelector<HTMLElement>(
    'article[data-suggestion-id="c"]',
  );
  expect(cardB?.textContent).toContain('版本冲突：预期 r3，当前 r5');
  expect(cardB?.textContent).not.toContain('建议包含敏感凭据');
  expect(cardC?.textContent).toContain('未应用：建议包含敏感凭据');
  expect(cardC?.textContent).not.toContain('版本冲突');
});
