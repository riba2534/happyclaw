import {
  useCallback,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from 'react';
import { useAuthStore } from '../stores/auth';
import { registerUserScopedReset } from '../stores/user-scope';
import { compareByLastActivity, type GroupEntry } from '../utils/group-utils';

export const WORKSPACE_FOLD_LIMIT = 5;

interface FoldOptions {
  currentGroupJid: string | null;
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
    for (const group of remaining
      .sort(compareByLastActivity)
      .slice(0, limit - keep.size)) {
      keep.add(group.jid);
    }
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
  return [displayName, group.name, group.folder, agentName ?? ''].some(
    (field) => field.toLowerCase().includes(needle),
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

const PREFIX = 'happyclaw:sidebar-workspace-fold:v1:';
const empty: ReadonlySet<string> = new Set();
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

registerUserScopedReset(() => {
  clearEscapeRepeatGuard?.();
  snapshotCache.clear();
  emitChange();
});

if (typeof window !== 'undefined') {
  window.addEventListener('storage', ({ key }) => {
    if (key === null) snapshotCache.clear();
    else if (key.startsWith(PREFIX)) snapshotCache.delete(key);
    else return;
    emitChange();
  });
}

export function workspaceFoldStorageKey(userId?: string | null): string | null {
  const owner = userId?.trim();
  return owner ? PREFIX + encodeURIComponent(owner) : null;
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

export function readExpandedAgentGroups(userId?: string | null): string[] {
  return [...snapshot(workspaceFoldStorageKey(userId))];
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

export function setAgentGroupExpandedAll(
  userId: string | null | undefined,
  agentId: string,
  expandedAll: boolean,
): void {
  const key = workspaceFoldStorageKey(userId);
  if (!key || !agentId) return;
  const ids = new Set(snapshot(key));
  if (ids.has(agentId) === expandedAll) return;
  if (expandedAll) ids.add(agentId);
  else ids.delete(agentId);
  write(key, ids);
}

export function toggleAgentGroupExpandedAll(
  userId: string | null | undefined,
  agentId: string,
): boolean {
  const key = workspaceFoldStorageKey(userId);
  if (!key || !agentId) return false;
  const expanded = !snapshot(key).has(agentId);
  setAgentGroupExpandedAll(userId, agentId, expanded);
  return expanded;
}

export function clearExpandedAgentGroups(userId?: string | null): void {
  const key = workspaceFoldStorageKey(userId);
  if (key) write(key, empty);
}

function useStorageKey(overrideUserId?: string | null) {
  const userId = useAuthStore((s) =>
    overrideUserId === undefined ? s.user?.id : overrideUserId,
  );
  return workspaceFoldStorageKey(userId);
}

export function useAgentGroupExpandedAll(
  agentId: string,
  overrideUserId?: string | null,
): boolean {
  const key = useStorageKey(overrideUserId);
  return useSyncExternalStore(
    subscribe,
    () => snapshot(key).has(agentId),
    () => false,
  );
}

export function useExpandedAgentGroups(
  overrideUserId?: string | null,
): ReadonlySet<string> {
  const key = useStorageKey(overrideUserId);
  return useSyncExternalStore(
    subscribe,
    () => snapshot(key),
    () => empty,
  );
}
