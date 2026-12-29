// @vitest-environment happy-dom

import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { resetUserScopedStores } from '../stores/user-scope';
import type { GroupEntry } from '../utils/group-utils';
import {
  WORKSPACE_FOLD_LIMIT,
  clearExpandedAgentGroups,
  clearHiddenWorkspaces,
  filterWorkspacePartitions,
  isWorkspaceLocallyHidden,
  isWorkspaceSearchActive,
  matchesWorkspaceSearch,
  readExpandedAgentGroups,
  readHiddenWorkspaces,
  setAgentGroupExpandedAll,
  setWorkspaceHidden,
  shouldShowWorkspaceSearchBar,
  sliceFoldableWorkspaces,
  toggleAgentGroupExpandedAll,
  toggleWorkspaceHidden,
  workspaceFoldStorageKey,
  workspaceHiddenStorageKey,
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

describe('per-account local hidden workspaces', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', new Storage());
  });

  afterEach(() => {
    resetUserScopedStores();
    vi.unstubAllGlobals();
  });

  test('normalizes owners, deduplicates jids, stays isolated from fold keys and removes empty keys', () => {
    expect(workspaceHiddenStorageKey(' a/b ')).toBe(
      'happyclaw:sidebar-workspace-hidden:v1:a%2Fb',
    );
    const key = workspaceHiddenStorageKey('user-a')!;
    localStorage.setItem(key, '["web:w1",null,42,"web:w1"]');
    setAgentGroupExpandedAll('user-a', 'design', true);
    setWorkspaceHidden('user-a', 'web:w1', true);
    setWorkspaceHidden(' user-a ', 'web:w2', true);
    expect(localStorage.getItem(key)).toBe('["web:w1","web:w2"]');
    expect(readHiddenWorkspaces('user-b')).toEqual([]);
    expect(toggleWorkspaceHidden('user-b', 'web:w2')).toBe(true);
    clearHiddenWorkspaces('user-a');
    expect(localStorage.getItem(key)).toBeNull();
    expect(readExpandedAgentGroups('user-a')).toEqual(['design']);
    expect(readHiddenWorkspaces('user-b')).toEqual(['web:w2']);
    expect(toggleWorkspaceHidden('user-b', 'web:w2')).toBe(false);
    expect(
      localStorage.getItem(workspaceHiddenStorageKey('user-b')!),
    ).toBeNull();
  });

  test.each([null, undefined, '', '  '])(
    'no anonymous bucket for %j',
    (owner) => {
      const before = localStorage.length;
      expect(workspaceHiddenStorageKey(owner)).toBeNull();
      setWorkspaceHidden(owner, 'web:w1', true);
      expect(toggleWorkspaceHidden(owner, 'web:w2')).toBe(false);
      expect(readHiddenWorkspaces(owner)).toEqual([]);
      expect(localStorage.length).toBe(before);
    },
  );

  test('resets snapshots without deleting persisted hidden preferences', () => {
    const key = workspaceHiddenStorageKey('user-a')!;
    localStorage.setItem(key, '{');
    expect(readHiddenWorkspaces('user-a')).toEqual([]);
    localStorage.setItem(key, '["web:w1"]');
    resetUserScopedStores();
    expect(readHiddenWorkspaces('user-a')).toEqual(['web:w1']);
  });
});

describe('filterWorkspacePartitions with local hide', () => {
  const home: GroupEntry = {
    jid: 'web:home',
    name: 'Main',
    folder: 'main',
    is_my_home: true,
    added_at: '2026-01-01',
    interaction_mode: 'assistant',
  };
  const primaryExtra: GroupEntry = {
    jid: 'web:p1',
    name: 'Primary Notes',
    folder: 'flow-abc123-def4',
    added_at: '2026-01-02',
    interaction_mode: 'assistant',
  };
  const soloWs: GroupEntry = {
    jid: 'web:solo',
    name: 'Solo WS',
    folder: 'solo',
    added_at: '2026-01-03',
    interaction_mode: 'assistant',
    agent_profile_id: 'solo-agent',
    agent_profile_name: 'Solo Agent',
  };
  const multi1: GroupEntry = {
    jid: 'web:m1',
    name: 'Alpha',
    folder: 'flow-999-xyz',
    added_at: '2026-01-04',
    interaction_mode: 'assistant',
    agent_profile_id: 'design',
    agent_profile_name: 'Design',
  };
  const multi2: GroupEntry = {
    jid: 'web:m2',
    name: 'Beta',
    folder: 'beta',
    added_at: '2026-01-05',
    interaction_mode: 'assistant',
    agent_profile_id: 'design',
    agent_profile_name: 'Design',
  };

  const primary = {
    id: '__default__',
    name: 'HappyClaw',
    isDefault: true,
    items: [home, primaryExtra],
  };
  const custom = [
    {
      id: 'solo-agent',
      name: 'Solo Agent',
      isDefault: false,
      items: [soloWs],
    },
    {
      id: 'design',
      name: 'Design',
      isDefault: false,
      items: [multi1, multi2],
    },
  ];

  test('never hides home even if its jid is stored, ignores stale jids, and preserves metadata', () => {
    const hiddenJids = new Set([
      'web:home',
      'web:p1',
      'web:solo',
      'web:m1',
      'web:deleted',
    ]);
    expect(isWorkspaceLocallyHidden(home, hiddenJids)).toBe(false);
    expect(isWorkspaceLocallyHidden(primaryExtra, hiddenJids)).toBe(true);

    const res = filterWorkspacePartitions({
      primary,
      custom,
      query: '',
      hiddenJids,
      getPrimaryDisplayName: (row, isHome) =>
        isHome ? '我的工作区' : row.name,
    });

    expect(res.primaryRows.map((g) => g.jid)).toEqual(['web:home']);
    expect(res.customRows.map((r) => r.section.id)).toEqual(['design']);
    expect(res.customRows[0].matchedItems.map((g) => g.jid)).toEqual([
      'web:m2',
    ]);
    expect(
      res.hiddenItems.map((item) => ({
        jid: item.group.jid,
        label: item.label,
        agentName: item.agentName,
        agentId: item.agentId,
        isPrimary: item.isPrimary,
      })),
    ).toEqual([
      {
        jid: 'web:p1',
        label: undefined,
        agentName: undefined,
        agentId: undefined,
        isPrimary: true,
      },
      {
        jid: 'web:solo',
        label: 'Solo Agent',
        agentName: undefined,
        agentId: 'solo-agent',
        isPrimary: false,
      },
      {
        jid: 'web:m1',
        label: undefined,
        agentName: 'Design',
        agentId: undefined,
        isPrimary: false,
      },
    ]);
  });

  test('search includes hidden workspaces by user-facing names while ignoring internal flow-* folders', () => {
    const hiddenJids = new Set(['web:p1', 'web:m1']);
    const search = (query: string) =>
      filterWorkspacePartitions({
        primary,
        custom,
        query,
        hiddenJids,
        getPrimaryDisplayName: (row, isHome) =>
          isHome ? '我的工作区' : row.name,
      });

    const byName = search('alpha');
    expect(byName.isSearching).toBe(true);
    expect(byName.customRows).toHaveLength(1);
    expect(byName.customRows[0].matchedItems.map((g) => g.jid)).toEqual([
      'web:m1',
    ]);

    const byPrimaryName = search('Primary Notes');
    expect(byPrimaryName.primaryRows.map((g) => g.jid)).toEqual(['web:p1']);

    const byGeneratedFolder = search('abc123');
    expect(byGeneratedFolder.primaryRows).toEqual([]);
    expect(byGeneratedFolder.customRows).toEqual([]);

    const byFlowPrefix = search('flow-999');
    expect(byFlowPrefix.primaryRows).toEqual([]);
    expect(byFlowPrefix.customRows).toEqual([]);
  });
});
