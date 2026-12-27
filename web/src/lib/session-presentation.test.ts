import { describe, expect, it } from 'vitest';
import type { AgentInfo } from '../types';
import { sessionListItems, visibleSessionItems } from './session-presentation';

function session(id: string, overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    id,
    name: id,
    prompt: '',
    status: 'idle',
    kind: 'conversation',
    created_at: '2026-01-01',
    ...overrides,
  };
}
const worker = (id: string) => session(id, { source_kind: 'work_item' });

describe('sessionListItems', () => {
  it('groups workers at the newest worker while keeping routers and conversations in place', () => {
    const manual = session('manual');
    const router = session('router', { source_kind: 'team_router' });
    const workers = [worker('new'), worker('old')];
    expect(sessionListItems([manual, workers[0], router, workers[1]])).toEqual([
      { kind: 'session', session: manual },
      { kind: 'work_items', group: { sessions: workers } },
      { kind: 'session', session: router },
    ]);
  });
  it('respects pins first, then automation membership, then the worker source', () => {
    const pin = { ...worker('pin'), pinned_at: '2026-02-01' };
    const automation = { automation_id: 'a', automation_name: 'daily' };
    const run = session('run', { source_kind: 'automation', ...automation });
    const pinnedRun = { ...run, id: 'pinnedRun', pinned_at: pin.pinned_at };
    const both = { ...worker('both'), ...automation };
    const other = worker('other');
    expect(sessionListItems([pin, pinnedRun, run, other, both])).toEqual([
      { kind: 'session', session: pin },
      { kind: 'session', session: pinnedRun },
      {
        kind: 'automation',
        group: { automationId: 'a', name: 'daily', sessions: [run, both] },
      },
      { kind: 'work_items', group: { sessions: [other] } },
    ]);
  });
});

describe('visibleSessionItems', () => {
  it('reveals selected and matching workers beyond the page without displacing other rows', () => {
    const items = sessionListItems([
      session('first', { pinned_at: '2026-02-02' }),
      { ...worker('pinned'), pinned_at: '2026-02-01' },
      session('another'),
      worker('task'),
    ]);
    expect(visibleSessionItems(items, 1)).toEqual([items[0]]);
    expect(visibleSessionItems(items, 1, 'pinned')).toEqual([
      items[0],
      items[1],
    ]);
    expect(visibleSessionItems(items, 1, 'task')).toEqual([items[0], items[3]]);
    expect(visibleSessionItems(items, 1, null, true)).toEqual([
      items[0],
      items[1],
      items[3],
    ]);
  });

  it.each([
    [0, 0, 8, 1],
    [8, 0, 8, 9],
    [8, 8, 8, 9],
    [5, 5, 5, 6],
    [15, 0, 8, 9],
    [15, 10, 8, 8],
    [5, 0, 5, 6],
    [15, 10, 12, 13],
  ])(
    'pages %i conversations with workers at %i and %i slots',
    (count, index, limit, length) => {
      const manual = Array.from({ length: count }, (_, i) =>
        session(String(i)),
      );
      const sessions = [...manual];
      sessions.splice(index, 0, worker('task'));
      const items = sessionListItems(sessions);
      const visible = visibleSessionItems(items, limit);
      expect(visible).toEqual(items.slice(0, length));
      expect(
        visible
          .filter((item) => item.kind === 'session')
          .map((item) => item.session),
      ).toEqual(manual.slice(0, limit));
    },
  );
});
