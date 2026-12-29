import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from 'react';
import { useAuthStore } from '../stores/auth';
import { registerUserScopedReset } from '../stores/user-scope';
import { useStableCallback } from '../hooks/useStableCallback';
import { useChatStore } from '../stores/chat';
import { isWorkspaceRunning, useGroupsStore } from '../stores/groups';
import type { AgentInfo } from '../types';
import {
  getAgentNavigationTargets,
  getPrimaryAgentWorkspaceRows,
  type AgentWorkspaceSection,
} from '../utils/agent-product';
import type { GroupEntry } from '../utils/group-utils';
import { mostRecentSession } from './session-entry';
import { sessionActivityAt } from './session-order';

export const WORKSPACE_FOLD_LIMIT = 5;

interface FoldOptions {
  currentGroupJid: string | null;
  revealedJid?: string;
  retained?: ReadonlySet<string> | null;
  sessions?: Record<string, AgentInfo[]>;
  isRunning: (jid: string) => boolean;
  getUnread: (jid: string) => number;
  expandedAll: boolean;
  isSearching: boolean;
  limit?: number;
}

export function sliceFoldableWorkspaces(
  workspaces: GroupEntry[],
  {
    currentGroupJid,
    revealedJid,
    retained,
    sessions,
    isRunning,
    getUnread,
    expandedAll,
    isSearching,
    limit = WORKSPACE_FOLD_LIMIT,
  }: FoldOptions,
) {
  const all = { visible: workspaces, hiddenCount: 0, collapsibleCount: 0 };
  if (isSearching || workspaces.length <= limit) return all;

  const keep = new Set<string>();
  const remaining: GroupEntry[] = [];
  for (const workspace of workspaces) {
    const { jid, pinned_at } = workspace;
    if (
      jid === currentGroupJid ||
      jid === revealedJid ||
      (!expandedAll && retained?.has(jid)) ||
      pinned_at ||
      isRunning(jid) ||
      getUnread(jid) > 0
    ) {
      keep.add(jid);
    } else {
      remaining.push(workspace);
    }
  }
  // Activity determines membership only. Keep the sidebar's original order.
  if (keep.size < limit) {
    // Incoming messages update the cached conversation before the next group
    // refresh. An older, partially loaded list must not lower group activity.
    const recent = remaining.map(({ jid, lastMessageTime, added_at }) => {
      const session = mostRecentSession(sessions?.[jid] ?? []);
      return {
        jid,
        time: Math.max(
          Date.parse(lastMessageTime || added_at) || 0,
          session ? Date.parse(sessionActivityAt(session)) || 0 : 0,
        ),
      };
    });
    recent.sort((a, b) => b.time - a.time);
    for (const { jid } of recent.slice(0, limit - keep.size)) keep.add(jid);
  }
  const collapsedVisible = workspaces.filter(({ jid }) => keep.has(jid));
  const collapsibleCount = workspaces.length - collapsedVisible.length;
  if (collapsibleCount <= 0) return all;
  return expandedAll
    ? { ...all, collapsibleCount }
    : {
        visible: collapsedVisible,
        hiddenCount: collapsibleCount,
        collapsibleCount,
      };
}

// A search, menu or dialog is mounted inside its workspace, even when its
// content renders in a portal. Keep rows in place until the interaction ends.
export const HoldWorkspaceRows = createContext<(() => () => void) | null>(null);

export function useHoldWorkspaceRows(open: boolean) {
  const hold = useContext(HoldWorkspaceRows);
  useLayoutEffect(() => {
    if (open && hold) return hold();
  }, [open, hold]);
}

export function useWorkspaceFolds(
  rows: { section: AgentWorkspaceSection; matchedItems: GroupEntry[] }[],
  isSearching: boolean,
  revealedJid?: string,
) {
  const enabled =
    !isSearching &&
    rows.some(({ matchedItems }) => matchedItems.length > WORKSPACE_FOLD_LIMIT);
  const currentGroupJid = useChatStore((s) => s.currentGroup);
  const sessions = useChatStore((s) => (enabled ? s.agents : undefined));
  const unread = useChatStore((s) => (enabled ? s.unreadReplies : undefined));
  const runners = useGroupsStore((s) => s.runnerStates);
  const expanded = useExpandedAgentGroups();
  // Each snapshot includes rows already held. Closing a menu must restore
  // an ongoing session search's snapshot rather than release its rows.
  const [holds, setHolds] = useState<ReadonlySet<string>[]>([]);
  const retained = holds.at(-1);
  // Activity updates need not scan the runner map again.
  const targets = useMemo(
    () =>
      rows.map(({ section, matchedItems }) => {
        const { directGroup, workspaces } = getAgentNavigationTargets({
          ...section,
          items: matchedItems,
        });
        const running = new Set(
          matchedItems
            .filter(({ jid }) => isWorkspaceRunning(runners, jid))
            .map(({ jid }) => jid),
        );
        return { section, directGroup, workspaces, running };
      }),
    [rows, runners],
  );
  const groups = useMemo(
    () =>
      targets.map(({ section, directGroup, workspaces, running }) => ({
        section,
        directGroup,
        count: workspaces.length,
        running: running.size,
        ...sliceFoldableWorkspaces(workspaces, {
          currentGroupJid,
          revealedJid,
          retained,
          sessions,
          isRunning: (jid) => running.has(jid),
          getUnread: (jid) => unread?.[jid] ?? 0,
          expandedAll: expanded.has(section.id),
          isSearching,
        }),
      })),
    [
      targets,
      currentGroupJid,
      revealedJid,
      retained,
      sessions,
      unread,
      expanded,
      isSearching,
    ],
  );
  const holdRows = useStableCallback(() => {
    const snapshot = new Set(
      groups.flatMap(({ visible }) => visible.map(({ jid }) => jid)),
    );
    setHolds((current) => [...current, snapshot]);
    return () =>
      setHolds((current) => current.filter((held) => held !== snapshot));
  });
  return { groups, holdRows: enabled ? holdRows : null };
}

export function isWorkspaceSearchActive(query: string): boolean {
  return query.trim().length > 0;
}

export function shouldShowWorkspaceSearchBar({
  totalWorkspaces,
  query,
  manualOpen,
  threshold,
}: {
  totalWorkspaces: number;
  query: string;
  manualOpen?: boolean;
  threshold?: number;
}): boolean {
  return (
    totalWorkspaces > (threshold ?? WORKSPACE_FOLD_LIMIT) ||
    manualOpen === true ||
    isWorkspaceSearchActive(query)
  );
}

export function matchesWorkspaceSearch(
  group: GroupEntry,
  {
    displayName,
    agentName,
    query,
  }: { displayName: string; agentName?: string; query: string },
): boolean {
  const needle = query.trim().toLowerCase();
  // Host-generated flow-<timestamp>-<random> folders are routing ids.
  const folder = group.folder.startsWith('flow-') ? '' : group.folder;
  return [displayName, group.name, folder, agentName ?? ''].some((field) =>
    field.toLowerCase().includes(needle),
  );
}

let clearEscapeRepeatGuard: (() => void) | null = null;

function suppressEscapeRepeatsUntilKeyUp(): void {
  clearEscapeRepeatGuard?.();
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const cleanup = () => {
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('blur', cleanup);
    if (clearEscapeRepeatGuard === cleanup) clearEscapeRepeatGuard = null;
  };
  const onKeyDown = (event: globalThis.KeyboardEvent) => {
    if (event.key === 'Escape' && event.repeat) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      return;
    }
    // Any fresh non-repeat key ends the guard so deliberate later Escape works.
    cleanup();
  };
  const onKeyUp = (event: globalThis.KeyboardEvent) => {
    if (event.key === 'Escape') cleanup();
  };
  clearEscapeRepeatGuard = cleanup;
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('blur', cleanup);
}

export function useWorkspaceFilter(
  userId: string | undefined,
  totalWorkspaces: number,
) {
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  const [owner, setOwner] = useState(userId);
  const [filterQuery, setFilterQuery] = useState('');
  const [filterManuallyOpen, setFilterManuallyOpen] = useState(false);
  const resetSearch = useCallback(() => {
    setFilterQuery('');
    setFilterManuallyOpen(false);
  }, []);
  // Reset before rendering the next account's children.
  if (owner !== userId) {
    setOwner(userId);
    resetSearch();
  }
  const showSearchBar = shouldShowWorkspaceSearchBar({
    totalWorkspaces,
    query: filterQuery,
    manualOpen: filterManuallyOpen,
  });
  const onFilterKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    // Escape here must never reach the page's stop-conversation shortcut.
    event.stopPropagation();
    event.nativeEvent.stopImmediatePropagation?.();
    // Preserve IME candidate cancellation without discarding the filter.
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      return;
    }
    event.preventDefault();
    suppressEscapeRepeatsUntilKeyUp();

    const input = event.currentTarget.querySelector('input');
    if (filterQuery) {
      setFilterQuery('');
      if (totalWorkspaces <= WORKSPACE_FOLD_LIMIT && !filterManuallyOpen) {
        requestAnimationFrame(() => filterButtonRef.current?.focus());
      } else {
        input?.focus();
      }
    } else if (filterManuallyOpen) {
      resetSearch();
      requestAnimationFrame(() => filterButtonRef.current?.focus());
    } else {
      input?.blur();
    }
  };

  return {
    filterButtonRef,
    onFilterKeyDown,
    filterQuery,
    setFilterQuery,
    filterManuallyOpen,
    setFilterManuallyOpen,
    resetSearch,
    showSearchBar,
  };
}

const FOLD_PREFIX = 'happyclaw:sidebar-workspace-fold:v1:';
const HIDDEN_PREFIX = 'happyclaw:sidebar-workspace-hidden:v1:';
const empty: ReadonlySet<string> = new Set();

function createUserScopedSetStore(prefix: string) {
  const snapshotCache = new Map<string, ReadonlySet<string>>();
  const listeners = new Set<() => void>();

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function emitChange() {
    for (const listener of listeners) listener();
  }

  function storageKey(userId?: string | null): string | null {
    const owner = userId?.trim();
    return owner ? prefix + encodeURIComponent(owner) : null;
  }

  function snapshot(key: string | null): ReadonlySet<string> {
    if (!key) return empty;
    const cached = snapshotCache.get(key);
    if (cached) return cached;
    let ids = empty;
    try {
      const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
      if (Array.isArray(value)) {
        ids = new Set(
          value.filter((id): id is string => typeof id === 'string' && !!id),
        );
      }
    } catch {
      // Invalid JSON or storage disabled.
    }
    snapshotCache.set(key, ids);
    return ids;
  }

  function write(key: string, ids: ReadonlySet<string>) {
    try {
      if (ids.size) localStorage.setItem(key, JSON.stringify([...ids]));
      else localStorage.removeItem(key);
    } catch {
      // Keep toggles usable in memory when storage is unavailable.
    }
    snapshotCache.set(key, ids);
    emitChange();
  }

  function read(userId?: string | null): string[] {
    return [...snapshot(storageKey(userId))];
  }

  function setMember(
    userId: string | null | undefined,
    id: string,
    present: boolean,
  ): void {
    const key = storageKey(userId);
    if (!key || !id) return;
    const ids = new Set(snapshot(key));
    if (ids.has(id) === present) return;
    if (present) ids.add(id);
    else ids.delete(id);
    write(key, ids);
  }

  function toggleMember(
    userId: string | null | undefined,
    id: string,
  ): boolean {
    const key = storageKey(userId);
    if (!key || !id) return false;
    const next = !snapshot(key).has(id);
    setMember(userId, id, next);
    return next;
  }

  function clear(userId?: string | null): void {
    const key = storageKey(userId);
    if (key) write(key, empty);
  }

  function resetCache(): void {
    snapshotCache.clear();
    emitChange();
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('storage', ({ key }) => {
      if (key === null) snapshotCache.clear();
      else if (key.startsWith(prefix)) snapshotCache.delete(key);
      else return;
      emitChange();
    });
  }

  function useSnapshot(): ReadonlySet<string> {
    const key = useAuthStore((s) => storageKey(s.user?.id));
    return useSyncExternalStore(
      subscribe,
      () => snapshot(key),
      () => empty,
    );
  }

  return {
    storageKey,
    read,
    setMember,
    toggleMember,
    clear,
    resetCache,
    useSnapshot,
  };
}

const foldStore = createUserScopedSetStore(FOLD_PREFIX);
const hiddenStore = createUserScopedSetStore(HIDDEN_PREFIX);

registerUserScopedReset(() => {
  clearEscapeRepeatGuard?.();
  foldStore.resetCache();
  hiddenStore.resetCache();
});

export function workspaceFoldStorageKey(userId?: string | null): string | null {
  return foldStore.storageKey(userId);
}

export function readExpandedAgentGroups(userId?: string | null): string[] {
  return foldStore.read(userId);
}

export function setAgentGroupExpandedAll(
  userId: string | null | undefined,
  agentId: string,
  expandedAll: boolean,
): void {
  foldStore.setMember(userId, agentId, expandedAll);
}

export function toggleAgentGroupExpandedAll(
  userId: string | null | undefined,
  agentId: string,
): boolean {
  return foldStore.toggleMember(userId, agentId);
}

export function clearExpandedAgentGroups(userId?: string | null): void {
  foldStore.clear(userId);
}

function useExpandedAgentGroups(): ReadonlySet<string> {
  return foldStore.useSnapshot();
}

export function workspaceHiddenStorageKey(
  userId?: string | null,
): string | null {
  return hiddenStore.storageKey(userId);
}

export function readHiddenWorkspaces(userId?: string | null): string[] {
  return hiddenStore.read(userId);
}

export function setWorkspaceHidden(
  userId: string | null | undefined,
  jid: string,
  hidden: boolean,
): void {
  hiddenStore.setMember(userId, jid, hidden);
}

export function toggleWorkspaceHidden(
  userId: string | null | undefined,
  jid: string,
): boolean {
  return hiddenStore.toggleMember(userId, jid);
}

export function clearHiddenWorkspaces(userId?: string | null): void {
  hiddenStore.clear(userId);
}

export function useHiddenWorkspaces(): ReadonlySet<string> {
  return hiddenStore.useSnapshot();
}

export function isWorkspaceLocallyHidden(
  group: Pick<GroupEntry, 'jid' | 'is_my_home'>,
  hiddenJids: ReadonlySet<string>,
): boolean {
  return !group.is_my_home && hiddenJids.has(group.jid);
}

export interface HiddenWorkspaceItem {
  group: GroupEntry;
  /** Display name override when the row represents a single-workspace agent. */
  label?: string;
  /** Owning custom agent name when the agent has multiple workspaces. */
  agentName?: string;
  /** Owning custom agent profile id when the row stands for the whole agent. */
  agentId?: string;
  section: AgentWorkspaceSection;
  isPrimary: boolean;
}

export function filterWorkspacePartitions({
  primary,
  custom,
  query,
  hiddenJids,
  getPrimaryDisplayName,
}: {
  primary: AgentWorkspaceSection | null;
  custom: AgentWorkspaceSection[];
  query: string;
  hiddenJids: ReadonlySet<string>;
  getPrimaryDisplayName: (group: GroupEntry, isHome: boolean) => string;
}) {
  const isSearching = isWorkspaceSearchActive(query);
  const primaryAll = primary ? getPrimaryAgentWorkspaceRows(primary) : [];
  const primaryDirect = primary
    ? getAgentNavigationTargets(primary).directGroup
    : null;
  const hiddenItems: HiddenWorkspaceItem[] = [];

  const primaryRows: GroupEntry[] = [];
  if (primary) {
    for (let index = 0; index < primaryAll.length; index++) {
      const row = primaryAll[index];
      const original = index === 0 ? (primaryDirect ?? row) : row;
      const hidden = isWorkspaceLocallyHidden(row, hiddenJids);
      if (hidden) {
        hiddenItems.push({
          group: row,
          section: primary,
          isPrimary: true,
        });
      }
      if (isSearching) {
        if (
          matchesWorkspaceSearch(original, {
            displayName: getPrimaryDisplayName(row, !!row.is_my_home),
            agentName: primary.name,
            query,
          })
        ) {
          primaryRows.push(row);
        }
      } else if (!hidden) {
        primaryRows.push(row);
      }
    }
  }

  const customRows: {
    section: AgentWorkspaceSection;
    matchedItems: GroupEntry[];
  }[] = [];
  for (const section of custom) {
    const single = section.items.length === 1;
    const agentId =
      single && section.id !== '__default__' ? section.id : undefined;
    const matchedItems: GroupEntry[] = [];
    for (const group of section.items) {
      const hidden = isWorkspaceLocallyHidden(group, hiddenJids);
      if (hidden) {
        hiddenItems.push({
          group,
          label: single ? section.name : undefined,
          agentName: single ? undefined : section.name,
          agentId,
          section,
          isPrimary: false,
        });
      }
      if (isSearching) {
        if (
          matchesWorkspaceSearch(group, {
            displayName: single ? section.name : group.name,
            agentName: section.name,
            query,
          })
        ) {
          matchedItems.push(group);
        }
      } else if (!hidden) {
        matchedItems.push(group);
      }
    }
    if (matchedItems.length > 0) {
      customRows.push({ section, matchedItems });
    }
  }

  return { primaryRows, customRows, hiddenItems, hiddenJids, isSearching };
}
