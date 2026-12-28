// @vitest-environment happy-dom

import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { resetUserScopedStores } from '../stores/user-scope';
import type { GroupEntry } from '../utils/group-utils';
import {
  WORKSPACE_FOLD_LIMIT,
  clearExpandedAgentGroups,
  isWorkspaceSearchActive,
  matchesWorkspaceSearch,
  readExpandedAgentGroups,
  setAgentGroupExpandedAll,
  shouldShowWorkspaceSearchBar,
  sliceFoldableWorkspaces,
  toggleAgentGroupExpandedAll,
  workspaceFoldStorageKey,
} from './sidebar-workspace-fold';

function groups(count: number): GroupEntry[] {
  return Array.from(
    { length: count },
    (_, i): GroupEntry => ({
      jid: String(i),
      name: `Project ${i}`,
      folder: `folder-${i}`,
      added_at: `2026-01-0${i + 1}`,
      interaction_mode: 'assistant',
    }),
  );
}

const options = {
  currentGroupJid: '0',
  isRunning: (jid: string) => jid === '2',
  getUnread: (jid: string) => (jid === '3' ? 2 : 0),
  expandedAll: false,
  isSearching: false,
};

describe('sliceFoldableWorkspaces', () => {
  test.each([0, 1, 5])('no disclosure for %i workspaces', (count) => {
    const items = groups(count);
    expect(WORKSPACE_FOLD_LIMIT).toBe(5);
    expect(sliceFoldableWorkspaces(items, options)).toEqual({
      visible: items,
      hiddenCount: 0,
      collapsibleCount: 0,
    });
  });

  test('backfills around priorities by activity without reordering or mutating input', () => {
    const items = groups(8);
    items[1].pinned_at = '2026-01-01';
    items[5].lastMessageTime = '2026-02-01';
    const input = [
      items[4],
      items[3],
      items[5],
      items[0],
      items[7],
      items[2],
      items[6],
      items[1],
    ];
    const original = [...input];
    const slice = sliceFoldableWorkspaces(input, options);
    expect(slice.visible.map((item) => item.jid)).toEqual([
      '3',
      '5',
      '0',
      '2',
      '1',
    ]);
    expect(slice.hiddenCount).toBe(3);
    expect(slice.collapsibleCount).toBe(3);
    expect(input).toEqual(original);
  });

  test('overlapping priorities occupy one slot and added_at ranks rows without messages', () => {
    const items = groups(7);
    items[0].pinned_at = '2026-01-01';
    const slice = sliceFoldableWorkspaces(items, {
      ...options,
      isRunning: (jid) => jid === '0',
      getUnread: () => 0,
      limit: 3,
    });
    expect(slice.visible).toEqual([items[0], items[5], items[6]]);
    expect(slice.hiddenCount).toBe(4);
  });

  test('all seven priorities survive a limit of five, even without any inactive rows', () => {
    const items = groups(9);
    for (const i of [1, 4, 5, 6]) items[i].pinned_at = '2026-01-01';
    const priorities = items.slice(0, 7);
    expect(sliceFoldableWorkspaces(items, options)).toEqual({
      visible: priorities,
      hiddenCount: 2,
      collapsibleCount: 2,
    });
    expect(sliceFoldableWorkspaces(priorities, options)).toEqual({
      visible: priorities,
      hiddenCount: 0,
      collapsibleCount: 0,
    });
  });

  test('expansion retains the collapse action, search suppresses it', () => {
    const items = groups(8);
    expect(
      sliceFoldableWorkspaces(items, { ...options, expandedAll: true }),
    ).toEqual({
      visible: items,
      hiddenCount: 0,
      collapsibleCount: 3,
    });
    expect(
      sliceFoldableWorkspaces(items, { ...options, isSearching: true }),
    ).toEqual({
      visible: items,
      hiddenCount: 0,
      collapsibleCount: 0,
    });
  });
});

describe('workspace search', () => {
  test('discloses the field above the threshold or on demand', () => {
    const input = { totalWorkspaces: 5, query: '  ' };
    expect(isWorkspaceSearchActive(input.query)).toBe(false);
    expect(shouldShowWorkspaceSearchBar(input)).toBe(false);
    expect(shouldShowWorkspaceSearchBar({ ...input, totalWorkspaces: 6 })).toBe(
      true,
    );
    expect(shouldShowWorkspaceSearchBar({ ...input, threshold: 4 })).toBe(true);
    expect(shouldShowWorkspaceSearchBar({ ...input, manualOpen: true })).toBe(
      true,
    );
    expect(shouldShowWorkspaceSearchBar({ ...input, query: ' a ' })).toBe(true);
  });

  test.each(['  ALiaS ', 'RoJec', ' FOLDER-0 ', ' agENT ', '  '])(
    'matches %j',
    (query) => {
      expect(
        matchesWorkspaceSearch(groups(1)[0], {
          displayName: 'Alias',
          agentName: 'My Agent',
          query,
        }),
      ).toBe(true);
    },
  );

  test('ignores generated folder ids without excluding user-facing names', () => {
    const group = { ...groups(1)[0], folder: 'flow-mxr5pyg1-q7w9' };
    const search = (query: string) =>
      matchesWorkspaceSearch(group, { displayName: 'Design', query });
    expect(search('flow')).toBe(false);
    expect(search('q7w9')).toBe(false);
    group.name = 'Workflow';
    expect(search('flow')).toBe(true);
  });

  test('missing agent name does not match unrelated queries', () => {
    expect(
      matchesWorkspaceSearch(groups(1)[0], {
        displayName: 'Alias',
        query: 'undefined',
      }),
    ).toBe(false);
  });
});

describe('per-account expansion', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', new Storage());
  });

  afterEach(() => {
    resetUserScopedStores();
    vi.unstubAllGlobals();
  });

  test('normalizes owners, deduplicates ids and removes empty keys independently', () => {
    expect(workspaceFoldStorageKey(' a/b ')).toBe(
      'happyclaw:sidebar-workspace-fold:v1:a%2Fb',
    );
    const key = workspaceFoldStorageKey('user-a')!;
    localStorage.setItem(key, '["dev",null,42,"dev"]');
    setAgentGroupExpandedAll('user-a', 'dev', true);
    setAgentGroupExpandedAll(' user-a ', 'qa', true);
    expect(localStorage.getItem(key)).toBe('["dev","qa"]');
    expect(readExpandedAgentGroups('user-b')).toEqual([]);
    expect(toggleAgentGroupExpandedAll('user-b', 'qa')).toBe(true);
    clearExpandedAgentGroups('user-a');
    expect(localStorage.getItem(key)).toBeNull();
    expect(readExpandedAgentGroups('user-b')).toEqual(['qa']);
    expect(toggleAgentGroupExpandedAll('user-b', 'qa')).toBe(false);
    expect(localStorage.getItem(workspaceFoldStorageKey('user-b')!)).toBeNull();
  });

  test.each([null, undefined, '', '  '])(
    'no anonymous bucket for %j',
    (owner) => {
      const before = localStorage.length;
      expect(workspaceFoldStorageKey(owner)).toBeNull();
      setAgentGroupExpandedAll(owner, 'dev', true);
      expect(toggleAgentGroupExpandedAll(owner, 'qa')).toBe(false);
      expect(readExpandedAgentGroups(owner)).toEqual([]);
      expect(localStorage.length).toBe(before);
    },
  );

  test('resets snapshots without deleting persisted preferences', () => {
    const key = workspaceFoldStorageKey('user-a')!;
    localStorage.setItem(key, '{');
    expect(readExpandedAgentGroups('user-a')).toEqual([]);
    localStorage.setItem(key, '["qa"]');
    resetUserScopedStores();
    expect(readExpandedAgentGroups('user-a')).toEqual(['qa']);
  });

  test('a failed write lasts only for the current user scope', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
    });
    setAgentGroupExpandedAll('user-a', 'dev', true);
    expect(readExpandedAgentGroups('user-a')).toEqual(['dev']);
    resetUserScopedStores();
    expect(readExpandedAgentGroups('user-a')).toEqual([]);
  });
});
