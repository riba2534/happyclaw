import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useBeforeUnload,
  useBlocker,
  useLocation,
  useNavigate,
  useSearchParams,
  type BlockerFunction,
} from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Check,
  CheckCircle2,
  CircleDotDashed,
  FileText,
  History,
  Hourglass,
  Lightbulb,
  Loader2,
  MessageSquareText,
  Plus,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, apiFetch } from '../api/client';
import { useAuthStore, useIsGuest } from '../stores/auth';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { cn } from '@/lib/utils';
import { errorMessageOr } from '@/utils/error';
import { randomUuid } from '@/utils/random-uuid';
import { createUnsavedNavigationGuard } from '@/utils/unsaved-navigation';
import { confirmDialog } from '@/stores/confirm';
import {
  ConfirmDialog,
  EmptyState,
  IconButton,
  ListGroup,
  PageContainer,
  PageHeader,
  SegmentedControl,
} from '@/components/common';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import {
  PhoneBarButton,
  PhonePageHeader,
} from '@/components/layout/PhonePageHeader';
import { useIsPhone } from '@/components/layout/phone';
import { MemoryConsolidateDialog } from '@/features/workspace-memory/MemoryConsolidateDialog';
import {
  KIND_META,
  WORKSPACE_MEMORY_KINDS,
  memoryConflictBody,
  memoryDuplicateFrom,
  memoryItemPath,
  memoryItemsPath,
  memoryKindCounts,
  memoryProposalAnswerPath,
  memoryVersionsPath,
  revisionConflictFrom,
  type RevisionConflict,
  type WorkspaceMemoryCollection,
  type WorkspaceMemoryItem,
  type WorkspaceMemoryItemResult,
  type WorkspaceMemoryKind,
  type WorkspaceMemoryProvenance,
  type WorkspaceMemorySearchResult,
  type WorkspaceMemoryVersion,
  type WorkspaceMemoryVersionsResult,
  type WorkspaceSummary,
} from '@/features/workspace-memory/model';

type KindFilter = 'all' | WorkspaceMemoryKind;
/** Memory in effect, or proposals waiting for the owner's answer. */
type StatusView = 'active' | 'proposed';

interface Draft {
  kind: WorkspaceMemoryKind;
  title: string;
  content: string;
  sessionId: string;
}

const EMPTY_DRAFT: Draft = {
  kind: 'fact',
  title: '',
  content: '',
  sessionId: '',
};

const KIND_ICONS: Record<WorkspaceMemoryKind, typeof FileText> = {
  fact: FileText,
  decision: CheckCircle2,
  lesson: Lightbulb,
  open_loop: CircleDotDashed,
};

const SOURCE_TYPE_LABELS: Record<string, string> = {
  web_user: 'Web 用户',
  agent_runtime: 'Agent Runtime',
  scheduled_task: '自动化',
  migration: '迁移',
};

const CHANGE_TYPE_LABELS: Record<string, string> = {
  create: '创建',
  update: '更新',
  forget: '忘记',
};

function restorePayload(
  version: WorkspaceMemoryVersion,
  expectedRevision: number,
) {
  const { kind, title, content } = version;
  return {
    expectedRevision,
    kind,
    title,
    content,
    provenance: { observedAt: new Date().toISOString() },
  };
}

function exceedsRestoreLimit(payload: ReturnType<typeof restorePayload>) {
  return (
    new TextEncoder().encode(JSON.stringify(payload)).byteLength > 60 * 1024
  );
}

function matchesQuery(item: WorkspaceMemoryItem, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  return (
    !needle ||
    `${item.title ?? ''}\n${item.content}`.toLocaleLowerCase().includes(needle)
  );
}

function formatTime(value: string | null | undefined): string {
  if (!value) return '未记录';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString('zh-CN');
}

function provenanceLabel(source: WorkspaceMemoryProvenance): string {
  const typeLabel =
    SOURCE_TYPE_LABELS[source.sourceType] || source.sourceType || '未知来源';
  if (source.sessionId) return `${typeLabel} · Session ${source.sessionId}`;
  if (source.sourceId) return `${typeLabel} · ${source.sourceId}`;
  return typeLabel;
}

function MemoryKindBadge({ kind }: { kind: WorkspaceMemoryKind }) {
  const Icon = KIND_ICONS[kind];
  return (
    <Badge variant="neutral">
      <Icon />
      {KIND_META[kind].label}
    </Badge>
  );
}

function MemoryListItem({
  item,
  active,
  snippet,
  onSelect,
}: {
  item: WorkspaceMemoryItem;
  active: boolean;
  snippet?: string;
  onSelect: (item: WorkspaceMemoryItem) => void;
}) {
  const Icon = KIND_ICONS[item.kind];
  return (
    <div role="listitem">
      <button
        type="button"
        onClick={() => onSelect(item)}
        aria-current={active || undefined}
        data-selected={active || undefined}
        className={cn(
          'flex w-full items-start gap-3 px-4 py-3 text-left outline-none transition-colors duration-100 hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset',
          active && 'bg-surface-selected hover:bg-surface-selected',
        )}
      >
        <Icon
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-muted-foreground"
        />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-body font-medium text-foreground">
              {item.title?.trim() ||
                item.content.split('\n')[0] ||
                '无标题记忆'}
            </span>
            <span className="shrink-0 text-micro text-faint-foreground tabular-nums">
              r{item.revision}
            </span>
          </div>
          <p className="mt-0.5 line-clamp-2 text-caption text-muted-foreground">
            {snippet || item.content}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-x-1.5 text-micro text-faint-foreground">
            <span>{KIND_META[item.kind].label}</span>
            <span aria-hidden="true">·</span>
            <span className="truncate">{provenanceLabel(item.provenance)}</span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">
              {formatTime(item.provenance.observedAt || item.updatedAt)}
            </span>
          </div>
        </div>
      </button>
    </div>
  );
}

/** History state of the step from the memory list to one item. */
const FROM_MEMORY_LIST = { memoryList: true };

export function MemoryPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigationGuardRef = useRef(createUnsavedNavigationGuard());
  const setAllowedSearchParams = useCallback(
    (
      next: URLSearchParams,
      options: { replace?: boolean; state?: unknown } = {},
    ) => {
      const serialized = next.toString();
      const token = navigationGuardRef.current.allowNext({
        pathname: location.pathname,
        search: serialized ? `?${serialized}` : '',
        hash: location.hash,
      });
      setSearchParams(next, options);
      queueMicrotask(() => navigationGuardRef.current.cancelAllowance(token));
    },
    [location.hash, location.pathname, setSearchParams],
  );
  const requestedWorkspace = searchParams.get('workspace');
  const requestedItem = searchParams.get('item');
  const legacyFolder = searchParams.get('folder');
  const isMobile = useMediaQuery('(max-width: 1023px)');
  const isPhone = useIsPhone();

  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [selectedWorkspaceJid, setSelectedWorkspaceJid] = useState('');
  const [workspaceLoading, setWorkspaceLoading] = useState(true);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);

  const [items, setItems] = useState<WorkspaceMemoryItem[]>([]);
  const [storeRevision, setStoreRevision] = useState<number | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const [statusView, setStatusView] = useState<StatusView>('active');
  const [proposalCount, setProposalCount] = useState<{
    count: number;
    more: boolean;
  } | null>(null);
  const [answering, setAnswering] = useState<'confirm' | 'reject' | null>(null);
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [query, setQuery] = useState('');
  const queryRef = useRef('');
  const kindFilterRef = useRef<KindFilter>('all');
  queryRef.current = query;
  kindFilterRef.current = kindFilter;
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<
    WorkspaceMemorySearchResult['hits'] | null
  >(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedItem, setSelectedItem] = useState<WorkspaceMemoryItem | null>(
    null,
  );
  const [versions, setVersions] = useState<WorkspaceMemoryVersion[]>([]);
  const [versionNextCursor, setVersionNextCursor] = useState<string | null>(
    null,
  );
  const [loadingMoreVersions, setLoadingMoreVersions] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<RevisionConflict | null>(null);
  // Below the desktop width the list and one item are two screens; the
  // item's `?item=` is a history step, so back returns to the list.
  const showDetail = isMobile && !!requestedItem;

  const [consolidateOpen, setConsolidateOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createDraft, setCreateDraft] = useState<Draft>(EMPTY_DRAFT);
  const [creating, setCreating] = useState(false);
  const createIdempotencyKey = useRef('');

  const [forgetOpen, setForgetOpen] = useState(false);
  const [forgetting, setForgetting] = useState(false);

  const activeWorkspaceRef = useRef('');
  const workspaceEpochRef = useRef(0);
  const detailTargetRef = useRef<string | null>(null);
  const listGenerationRef = useRef(0);
  const searchGenerationRef = useRef(0);
  const detailGenerationRef = useRef(0);
  const versionsGenerationRef = useRef(0);
  const createGenerationRef = useRef(0);
  const saveGenerationRef = useRef(0);
  const forgetGenerationRef = useRef(0);
  const answerGenerationRef = useRef(0);
  // One answer in flight at a time; a repeated answer to the same revision
  // reuses its idempotency key, so the server replays instead of conflicting.
  const answerInFlightRef = useRef(false);
  const answerKeysRef = useRef(new Map<string, string>());

  const selectedWorkspace = useMemo(
    () =>
      workspaces.find((workspace) => workspace.jid === selectedWorkspaceJid),
    [selectedWorkspaceJid, workspaces],
  );
  // Read-only guests view memory but never create, edit or forget it.
  const isGuest = useIsGuest();
  const ownerId = useAuthStore((state) => state.user?.id);
  const canModify = !isGuest && selectedWorkspace?.can_modify === true;
  const proposedView = statusView === 'proposed';
  // The proposals view holds the list the counter would count.
  const proposals = proposedView
    ? { count: items.length, more: nextCursor !== null }
    : proposalCount;

  const visibleItems = useMemo(() => {
    if (proposedView) {
      // Proposals are few and never indexed for search: filter them here.
      return items.filter(
        (item) =>
          (kindFilter === 'all' || item.kind === kindFilter) &&
          matchesQuery(item, query),
      );
    }
    if (searchHits) return searchHits.map((hit) => hit.item);
    if (kindFilter === 'all') return items;
    return items.filter((item) => item.kind === kindFilter);
  }, [items, kindFilter, proposedView, query, searchHits]);
  const counts = useMemo(() => memoryKindCounts(items), [items]);
  const dirty = useMemo(() => {
    if (!selectedItem) return false;
    return (
      draft.kind !== selectedItem.kind ||
      draft.title !== (selectedItem.title || '') ||
      draft.content !== selectedItem.content
    );
  }, [draft, selectedItem]);
  const shouldBlockNavigation = useCallback<BlockerFunction>(
    ({ currentLocation, nextLocation }) =>
      navigationGuardRef.current.shouldBlock(
        dirty,
        currentLocation,
        nextLocation,
      ),
    [dirty],
  );
  const navigationBlocker = useBlocker(shouldBlockNavigation);

  useBeforeUnload(
    useCallback(
      (event) => {
        if (!dirty) return;
        event.preventDefault();
        event.returnValue = '';
      },
      [dirty],
    ),
  );

  useEffect(() => {
    if (navigationBlocker.state !== 'blocked') return;
    if (window.confirm('当前记忆有未保存修改，离开页面会丢失。是否继续？')) {
      navigationBlocker.proceed();
    } else {
      navigationBlocker.reset();
    }
  }, [navigationBlocker]);

  const syncSelectedItem = useCallback((item: WorkspaceMemoryItem | null) => {
    detailTargetRef.current = item?.id || null;
    setSelectedItem(item);
    setSelectedId(item?.id || null);
    setDraft(
      item
        ? {
            kind: item.kind,
            title: item.title || '',
            content: item.content,
            sessionId: item.provenance.sessionId || '',
          }
        : EMPTY_DRAFT,
    );
    setConflict(null);
  }, []);

  const isCurrentWorkspace = useCallback(
    (workspaceJid: string, epoch: number) =>
      activeWorkspaceRef.current === workspaceJid &&
      workspaceEpochRef.current === epoch,
    [],
  );

  const activateWorkspace = useCallback(
    (workspaceJid: string) => {
      if (activeWorkspaceRef.current === workspaceJid) {
        setSelectedWorkspaceJid(workspaceJid);
        return;
      }

      activeWorkspaceRef.current = workspaceJid;
      workspaceEpochRef.current += 1;
      detailTargetRef.current = null;
      listGenerationRef.current += 1;
      searchGenerationRef.current += 1;
      detailGenerationRef.current += 1;
      versionsGenerationRef.current += 1;
      createGenerationRef.current += 1;
      saveGenerationRef.current += 1;
      forgetGenerationRef.current += 1;
      answerGenerationRef.current += 1;

      setSelectedWorkspaceJid(workspaceJid);
      setProposalCount(null);
      setAnswering(null);
      setItems([]);
      setStoreRevision(null);
      setNextCursor(null);
      setListLoading(false);
      setLoadingMore(false);
      setListError(null);
      setSearchHits(null);
      setSearching(false);
      setQuery('');
      syncSelectedItem(null);
      setVersions([]);
      setVersionNextCursor(null);
      setLoadingMoreVersions(false);
      setDetailLoading(false);
      setConsolidateOpen(false);
      setCreateOpen(false);
      setCreating(false);
      setForgetOpen(false);
      setForgetting(false);
      setSaving(false);
    },
    [syncSelectedItem],
  );

  const updateWorkspaceParam = useCallback(
    (workspaceJid: string) => {
      const next = new URLSearchParams(searchParams);
      next.delete('folder');
      next.set('workspace', workspaceJid);
      setAllowedSearchParams(next, { replace: true });
    },
    [searchParams, setAllowedSearchParams],
  );

  // Load the workspace list once. Selection follows the URL in the effect
  // below; keying the fetch on the URL param refetched the list right after
  // the page wrote the default workspace into it.
  const [workspacesLoaded, setWorkspacesLoaded] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setWorkspaceLoading(true);
    api
      .get<{ workspaces: WorkspaceSummary[] }>('/api/workspaces')
      .then(({ workspaces: loaded }) => {
        if (cancelled) return;
        setWorkspaces(
          loaded.filter((workspace) => workspace.status === 'active'),
        );
        setWorkspaceError(null);
        setWorkspacesLoaded(true);
      })
      .catch((error) => {
        if (!cancelled) {
          setWorkspaceError(errorMessageOr(error, '工作区加载失败'));
        }
      })
      .finally(() => {
        if (!cancelled) setWorkspaceLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!workspacesLoaded) return;
    const requested = requestedWorkspace
      ? workspaces.find((workspace) => workspace.jid === requestedWorkspace)
      : undefined;
    const legacy = legacyFolder
      ? workspaces.find((workspace) => workspace.folder === legacyFolder)
      : undefined;
    const next =
      requested ||
      legacy ||
      workspaces.find((workspace) => workspace.is_home) ||
      workspaces[0];
    activateWorkspace(next?.jid || '');
    if (next && next.jid !== requestedWorkspace) {
      updateWorkspaceParam(next.jid);
    }
  }, [
    activateWorkspace,
    legacyFolder,
    requestedWorkspace,
    updateWorkspaceParam,
    workspaces,
    workspacesLoaded,
  ]);

  const loadItems = useCallback(
    async (options?: { append?: boolean; cursor?: string | null }) => {
      const workspaceJid = selectedWorkspaceJid;
      const workspaceEpoch = workspaceEpochRef.current;
      if (!workspaceJid || !isCurrentWorkspace(workspaceJid, workspaceEpoch)) {
        setItems([]);
        return;
      }
      const append = options?.append === true;
      const requestGeneration = ++listGenerationRef.current;
      append ? setLoadingMore(true) : setListLoading(true);
      try {
        const params = new URLSearchParams({
          status: statusView,
          limit: '100',
        });
        if (options?.cursor) params.set('cursor', options.cursor);
        const data = await api.get<WorkspaceMemoryCollection>(
          `${memoryItemsPath(workspaceJid)}?${params}`,
        );
        if (
          !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
          listGenerationRef.current !== requestGeneration
        ) {
          return;
        }
        setStoreRevision(data.storeRevision);
        setNextCursor(data.nextCursor);
        setItems((current) =>
          append ? [...current, ...data.items] : data.items,
        );
        setListError(null);
      } catch (error) {
        if (
          !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
          listGenerationRef.current !== requestGeneration
        ) {
          return;
        }
        setListError(errorMessageOr(error, '工作区记忆加载失败'));
      } finally {
        if (
          isCurrentWorkspace(workspaceJid, workspaceEpoch) &&
          listGenerationRef.current === requestGeneration
        ) {
          append ? setLoadingMore(false) : setListLoading(false);
        }
      }
    },
    [isCurrentWorkspace, selectedWorkspaceJid, statusView],
  );

  useEffect(() => {
    if (selectedWorkspaceJid) void loadItems();
  }, [selectedWorkspaceJid, loadItems]);

  const loadProposalCount = useCallback(async () => {
    const workspaceJid = activeWorkspaceRef.current;
    const workspaceEpoch = workspaceEpochRef.current;
    if (!workspaceJid) return;
    try {
      const params = new URLSearchParams({
        status: 'proposed',
        limit: '100',
      });
      const data = await api.get<WorkspaceMemoryCollection>(
        `${memoryItemsPath(workspaceJid)}?${params}`,
      );
      if (!isCurrentWorkspace(workspaceJid, workspaceEpoch)) return;
      setProposalCount({
        count: data.items.length,
        more: data.nextCursor !== null,
      });
    } catch {
      // The counter is a hint; the list itself reports load failures.
    }
  }, [isCurrentWorkspace]);

  useEffect(() => {
    if (selectedWorkspaceJid && !proposedView) void loadProposalCount();
  }, [selectedWorkspaceJid, loadProposalCount, proposedView]);

  const loadSearch = useCallback(
    async (options?: { query?: string; kind?: KindFilter }) => {
      const trimmed = (options?.query ?? queryRef.current).trim();
      const requestedKind = options?.kind ?? kindFilterRef.current;
      const workspaceJid = activeWorkspaceRef.current;
      const workspaceEpoch = workspaceEpochRef.current;
      if (
        !trimmed ||
        !workspaceJid ||
        !isCurrentWorkspace(workspaceJid, workspaceEpoch)
      ) {
        searchGenerationRef.current += 1;
        setSearchHits(null);
        setSearching(false);
        return;
      }

      const requestGeneration = ++searchGenerationRef.current;
      setSearching(true);
      try {
        const params = new URLSearchParams({ q: trimmed, limit: '100' });
        if (requestedKind !== 'all') params.set('kind', requestedKind);
        const data = await api.get<WorkspaceMemorySearchResult>(
          `${memoryItemsPath(workspaceJid)}/search?${params}`,
        );
        if (
          !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
          searchGenerationRef.current !== requestGeneration
        ) {
          return;
        }
        setStoreRevision(data.storeRevision);
        setSearchHits(data.hits);
      } catch (error) {
        if (
          !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
          searchGenerationRef.current !== requestGeneration
        ) {
          return;
        }
        setSearchHits([]);
        toast.error(errorMessageOr(error, '搜索工作区记忆失败'));
      } finally {
        if (
          isCurrentWorkspace(workspaceJid, workspaceEpoch) &&
          searchGenerationRef.current === requestGeneration
        ) {
          setSearching(false);
        }
      }
    },
    [isCurrentWorkspace],
  );

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed || !selectedWorkspaceJid || proposedView) {
      searchGenerationRef.current += 1;
      setSearchHits(null);
      setSearching(false);
      return;
    }
    const timer = window.setTimeout(() => {
      void loadSearch({ query: trimmed, kind: kindFilter });
    }, 280);
    return () => {
      window.clearTimeout(timer);
      // Invalidate a request that may already have started before dependencies
      // changed, so it cannot briefly repaint results for the previous query.
      searchGenerationRef.current += 1;
    };
  }, [kindFilter, loadSearch, query, selectedWorkspaceJid, proposedView]);

  const refreshMemoryView = useCallback(async () => {
    const refreshes: Promise<void>[] = [loadItems()];
    if (!proposedView) {
      refreshes.push(loadProposalCount());
      if (queryRef.current.trim()) refreshes.push(loadSearch());
    }
    await Promise.all(refreshes);
  }, [loadItems, loadProposalCount, loadSearch, proposedView]);

  const clearSelection = useCallback(() => {
    syncSelectedItem(null);
    setVersions([]);
  }, [syncSelectedItem]);

  const loadDetail = useCallback(
    async (
      itemId: string,
      options?: { discardDraft?: boolean; followStatus?: boolean },
    ) => {
      const workspaceJid = selectedWorkspaceJid;
      const workspaceEpoch = workspaceEpochRef.current;
      if (!workspaceJid || !isCurrentWorkspace(workspaceJid, workspaceEpoch)) {
        return;
      }
      if (dirty && !options?.discardDraft) {
        const shouldDiscard = window.confirm(
          '当前有未保存修改，切换记忆会丢失这些修改。是否继续？',
        );
        if (!shouldDiscard) return;
      }
      const requestGeneration = ++detailGenerationRef.current;
      const versionsGeneration = ++versionsGenerationRef.current;
      saveGenerationRef.current += 1;
      forgetGenerationRef.current += 1;
      answerGenerationRef.current += 1;
      setAnswering(null);
      detailTargetRef.current = itemId;
      setSelectedId(itemId);
      setSelectedItem(null);
      setDraft(EMPTY_DRAFT);
      setConflict(null);
      setVersions([]);
      setVersionNextCursor(null);
      setLoadingMoreVersions(false);
      setSaving(false);
      setForgetOpen(false);
      setForgetting(false);
      setDetailLoading(true);
      try {
        const [itemData, versionData] = await Promise.all([
          api.get<WorkspaceMemoryItemResult>(
            memoryItemPath(workspaceJid, itemId),
          ),
          api.get<WorkspaceMemoryVersionsResult>(
            `${memoryVersionsPath(workspaceJid, itemId)}?limit=20`,
          ),
        ]);
        if (
          !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
          detailGenerationRef.current !== requestGeneration ||
          versionsGenerationRef.current !== versionsGeneration ||
          detailTargetRef.current !== itemId
        ) {
          return;
        }
        syncSelectedItem(itemData.item);
        // Opened from a link: show the list that holds the item.
        if (
          options?.followStatus &&
          (itemData.item.status === 'active' ||
            itemData.item.status === 'proposed')
        ) {
          setStatusView(itemData.item.status);
        }
        setVersions(versionData.versions);
        setVersionNextCursor(versionData.nextCursor);
        setStoreRevision(
          Math.max(itemData.storeRevision, versionData.storeRevision),
        );
      } catch (error) {
        if (
          !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
          detailGenerationRef.current !== requestGeneration ||
          detailTargetRef.current !== itemId
        ) {
          return;
        }
        toast.error(errorMessageOr(error, '记忆详情加载失败'));
      } finally {
        if (
          isCurrentWorkspace(workspaceJid, workspaceEpoch) &&
          detailGenerationRef.current === requestGeneration &&
          detailTargetRef.current === itemId
        ) {
          setDetailLoading(false);
        }
      }
    },
    [dirty, isCurrentWorkspace, selectedWorkspaceJid, syncSelectedItem],
  );

  const loadMoreVersions = useCallback(async () => {
    if (!selectedWorkspaceJid || !selectedItem || !versionNextCursor) return;
    const workspaceJid = selectedWorkspaceJid;
    const workspaceEpoch = workspaceEpochRef.current;
    const itemId = selectedItem.id;
    if (!isCurrentWorkspace(workspaceJid, workspaceEpoch)) return;

    const requestGeneration = ++versionsGenerationRef.current;
    setLoadingMoreVersions(true);
    try {
      const params = new URLSearchParams({
        limit: '20',
        cursor: versionNextCursor,
      });
      const data = await api.get<WorkspaceMemoryVersionsResult>(
        `${memoryVersionsPath(workspaceJid, itemId)}?${params}`,
      );
      if (
        !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
        versionsGenerationRef.current !== requestGeneration ||
        detailTargetRef.current !== itemId
      ) {
        return;
      }
      setVersions((current) => [...current, ...data.versions]);
      setVersionNextCursor(data.nextCursor);
      setStoreRevision(data.storeRevision);
    } catch (error) {
      if (
        !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
        versionsGenerationRef.current !== requestGeneration ||
        detailTargetRef.current !== itemId
      ) {
        return;
      }
      toast.error(errorMessageOr(error, '修订记录加载失败'));
    } finally {
      if (
        isCurrentWorkspace(workspaceJid, workspaceEpoch) &&
        versionsGenerationRef.current === requestGeneration &&
        detailTargetRef.current === itemId
      ) {
        setLoadingMoreVersions(false);
      }
    }
  }, [
    isCurrentWorkspace,
    selectedItem,
    selectedWorkspaceJid,
    versionNextCursor,
  ]);

  // A link to one item (a chat's memory receipt) opens it once.
  const openedItemRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      !requestedItem ||
      openedItemRef.current === requestedItem ||
      !selectedWorkspaceJid ||
      (requestedWorkspace && requestedWorkspace !== selectedWorkspaceJid)
    ) {
      return;
    }
    openedItemRef.current = requestedItem;
    if (!isMobile) {
      const next = new URLSearchParams(searchParams);
      next.delete('item');
      setAllowedSearchParams(next, { replace: true });
    }
    void loadDetail(requestedItem, { discardDraft: true, followStatus: true });
  }, [
    isMobile,
    loadDetail,
    requestedItem,
    requestedWorkspace,
    searchParams,
    selectedWorkspaceJid,
    setAllowedSearchParams,
  ]);

  // Back from an item to the list leaves nothing selected, and forward
  // opens the item again.
  const itemParamRef = useRef(requestedItem);
  useEffect(() => {
    const previous = itemParamRef.current;
    itemParamRef.current = requestedItem;
    if (!isMobile || requestedItem || !previous) return;
    openedItemRef.current = null;
    clearSelection();
  }, [clearSelection, isMobile, requestedItem]);

  const openedFromList =
    (location.state as typeof FROM_MEMORY_LIST | null)?.memoryList === true;
  /** Shows an item: on the list screen a step forward, else in place. */
  const openItem = (itemId: string, options?: { discardDraft?: boolean }) => {
    if (isMobile && requestedItem !== itemId) {
      openedItemRef.current = itemId;
      const next = new URLSearchParams(searchParams);
      next.set('item', itemId);
      setAllowedSearchParams(
        next,
        requestedItem
          ? { replace: true, state: location.state }
          : { state: FROM_MEMORY_LIST },
      );
    }
    void loadDetail(itemId, options);
  };
  /** Below the desktop width: from an item back to the list. */
  const closeDetailView = async (options?: { confirmed?: boolean }) => {
    if (!requestedItem) return;
    if (openedFromList) {
      // The unsaved-changes blocker asks before this lands.
      navigate(-1);
      return;
    }
    if (
      !options?.confirmed &&
      dirty &&
      !(await confirmDialog({
        title: '放弃未保存的修改？',
        message: '返回列表会丢失当前记忆的未保存修改。',
        confirmText: '放弃修改',
        variant: 'danger',
      }))
    ) {
      return;
    }
    const next = new URLSearchParams(searchParams);
    next.delete('item');
    setAllowedSearchParams(next, { replace: true });
  };

  const changeStatusView = async (next: StatusView) => {
    if (next === statusView) return;
    if (
      dirty &&
      !(await confirmDialog({
        title: '放弃未保存的修改？',
        message: '切换列表会丢失当前记忆的未保存修改。',
        confirmText: '放弃修改',
        variant: 'danger',
      }))
    ) {
      return;
    }
    clearSelection();
    setSearchHits(null);
    setItems([]);
    setNextCursor(null);
    setStatusView(next);
  };

  const handleAnswer = async (answer: 'confirm' | 'reject') => {
    if (
      answerInFlightRef.current ||
      !selectedWorkspaceJid ||
      selectedItem?.status !== 'proposed'
    ) {
      return;
    }
    answerInFlightRef.current = true;
    const workspaceJid = selectedWorkspaceJid;
    const workspaceEpoch = workspaceEpochRef.current;
    const item = selectedItem;
    if (
      answer === 'reject' &&
      !(await confirmDialog({
        title: '拒绝这条待确认记忆？',
        message:
          '拒绝后它不会成为工作区记忆，也不会被未来 Session 召回；修订记录会保留。',
        confirmText: '拒绝',
        variant: 'danger',
      }))
    ) {
      answerInFlightRef.current = false;
      return;
    }
    const answerKey = `${item.id}:${item.revision}:${answer}`;
    const idempotencyKey = answerKeysRef.current.get(answerKey) ?? randomUuid();
    answerKeysRef.current.set(answerKey, idempotencyKey);
    const requestGeneration = ++answerGenerationRef.current;
    const isCurrent = () =>
      isCurrentWorkspace(workspaceJid, workspaceEpoch) &&
      answerGenerationRef.current === requestGeneration &&
      detailTargetRef.current === item.id;
    setAnswering(answer);
    setConflict(null);
    try {
      const result = await api.post<WorkspaceMemoryItemResult>(
        memoryProposalAnswerPath(workspaceJid, item.id, answer),
        {
          expectedRevision: item.revision,
          idempotencyKey,
          provenance: { observedAt: new Date().toISOString() },
        },
      );
      if (!isCurrent()) return;
      setStoreRevision(result.storeRevision);
      if (answer === 'confirm') {
        toast.success('已确认，这条记忆会参与之后的召回');
        syncSelectedItem(result.item);
      } else {
        toast.success('已拒绝这条待确认记忆');
        clearSelection();
        void closeDetailView({ confirmed: true });
      }
      await refreshMemoryView();
      if (answer === 'confirm' && isCurrent()) {
        await loadDetail(item.id, { discardDraft: true });
      }
    } catch (error) {
      if (!isCurrent()) return;
      const nextConflict = revisionConflictFrom(error);
      const duplicate = memoryDuplicateFrom(error);
      if (nextConflict) {
        setConflict(nextConflict);
      } else if (duplicate) {
        toast.error(
          `已有同一规范键的记忆「${duplicate.title || duplicate.id}」，请先修改它或拒绝这条`,
        );
      } else if (memoryConflictBody(error, 'not_proposed')) {
        toast.error('这条记忆已不在待确认状态，请刷新后查看');
      } else {
        toast.error(
          errorMessageOr(
            error,
            answer === 'confirm' ? '确认记忆失败' : '拒绝记忆失败',
          ),
        );
      }
    } finally {
      answerInFlightRef.current = false;
      if (answerGenerationRef.current === requestGeneration) {
        setAnswering(null);
      }
    }
  };

  const handleWorkspaceChange = (workspaceJid: string) => {
    if (
      dirty &&
      !window.confirm('当前有未保存修改，切换工作区会丢失。是否继续？')
    ) {
      return;
    }
    activateWorkspace(workspaceJid);
    if (requestedItem && isMobile) {
      const next = new URLSearchParams(searchParams);
      next.delete('folder');
      next.delete('item');
      next.set('workspace', workspaceJid);
      setAllowedSearchParams(next, { replace: true });
      return;
    }
    updateWorkspaceParam(workspaceJid);
  };

  const openCreate = () => {
    createIdempotencyKey.current = randomUuid();
    setCreateDraft(EMPTY_DRAFT);
    setCreateOpen(true);
  };

  const handleCreate = async () => {
    if (!selectedWorkspaceJid || !createDraft.content.trim()) return;
    const workspaceJid = selectedWorkspaceJid;
    const workspaceEpoch = workspaceEpochRef.current;
    if (!isCurrentWorkspace(workspaceJid, workspaceEpoch)) return;
    const requestGeneration = ++createGenerationRef.current;
    setCreating(true);
    try {
      const result = await api.post<WorkspaceMemoryItemResult>(
        memoryItemsPath(workspaceJid),
        {
          kind: createDraft.kind,
          content: createDraft.content.trim(),
          ...(createDraft.title.trim()
            ? { title: createDraft.title.trim() }
            : {}),
          provenance: {
            observedAt: new Date().toISOString(),
            ...(createDraft.sessionId.trim()
              ? { sessionId: createDraft.sessionId.trim() }
              : {}),
          },
          idempotencyKey: createIdempotencyKey.current,
        },
      );
      if (
        !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
        createGenerationRef.current !== requestGeneration
      ) {
        return;
      }
      setCreateOpen(false);
      setStoreRevision(result.storeRevision);
      toast.success('已添加到当前工作区记忆');
      await refreshMemoryView();
      if (
        !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
        createGenerationRef.current !== requestGeneration
      ) {
        return;
      }
      openItem(result.item.id, { discardDraft: true });
    } catch (error) {
      if (
        !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
        createGenerationRef.current !== requestGeneration
      ) {
        return;
      }
      toast.error(errorMessageOr(error, '创建工作区记忆失败'));
    } finally {
      if (createGenerationRef.current === requestGeneration) {
        setCreating(false);
      }
    }
  };

  const handleSave = async (version?: WorkspaceMemoryVersion) => {
    if (
      !selectedWorkspaceJid ||
      !selectedItem ||
      (!version && !draft.content.trim())
    )
      return;
    const workspaceJid = selectedWorkspaceJid;
    const workspaceEpoch = workspaceEpochRef.current;
    const itemId = selectedItem.id;
    if (!isCurrentWorkspace(workspaceJid, workspaceEpoch)) return;
    const restore = version && restorePayload(version, selectedItem.revision);
    if (version && restore) {
      if (
        exceedsRestoreLimit(restore) ||
        !canModify ||
        selectedItem.status !== 'active' ||
        version.status !== 'active' ||
        !(await confirmDialog({
          title: `恢复到 r${version.revision}？`,
          message:
            '当前标题、类型和内容将被替换，未保存的编辑会丢失。此次恢复将生成新修订。',
          confirmText: '恢复此版本',
        })) ||
        !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
        detailTargetRef.current !== itemId
      )
        return;
    }
    const requestGeneration = ++saveGenerationRef.current;
    setSaving(true);
    setConflict(null);
    try {
      const result = await api.patch<WorkspaceMemoryItemResult>(
        memoryItemPath(workspaceJid, itemId),
        restore ?? {
          expectedRevision: selectedItem.revision,
          kind: draft.kind,
          title: draft.title.trim() || null,
          content: draft.content.trim(),
          provenance: {
            observedAt: new Date().toISOString(),
          },
        },
      );
      if (
        !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
        saveGenerationRef.current !== requestGeneration ||
        detailTargetRef.current !== itemId
      ) {
        return;
      }
      // The owner's edit makes a proposal active memory (memory-store).
      toast.success(
        selectedItem.status === 'proposed'
          ? '已保存并确认，这条记忆会参与之后的召回'
          : `已保存 revision ${result.item.revision}`,
      );
      setStoreRevision(result.storeRevision);
      syncSelectedItem(result.item);
      await refreshMemoryView();
      if (
        !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
        saveGenerationRef.current !== requestGeneration ||
        detailTargetRef.current !== itemId
      ) {
        return;
      }
      await loadDetail(result.item.id, { discardDraft: true });
    } catch (error) {
      if (
        !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
        saveGenerationRef.current !== requestGeneration ||
        detailTargetRef.current !== itemId
      ) {
        return;
      }
      const nextConflict = revisionConflictFrom(error);
      if (nextConflict) {
        setConflict(nextConflict);
      } else {
        toast.error(errorMessageOr(error, '保存工作区记忆失败'));
      }
    } finally {
      if (saveGenerationRef.current === requestGeneration) {
        setSaving(false);
      }
    }
  };

  const handleForget = async () => {
    if (!selectedWorkspaceJid || !selectedItem) return;
    const workspaceJid = selectedWorkspaceJid;
    const workspaceEpoch = workspaceEpochRef.current;
    const itemId = selectedItem.id;
    if (!isCurrentWorkspace(workspaceJid, workspaceEpoch)) return;
    const requestGeneration = ++forgetGenerationRef.current;
    setForgetting(true);
    try {
      await apiFetch<WorkspaceMemoryItemResult>(
        memoryItemPath(workspaceJid, itemId),
        {
          method: 'DELETE',
          body: JSON.stringify({
            expectedRevision: selectedItem.revision,
            reason: 'Forgotten from Workspace Memory UI',
            provenance: {
              observedAt: new Date().toISOString(),
            },
          }),
        },
      );
      if (
        !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
        forgetGenerationRef.current !== requestGeneration ||
        detailTargetRef.current !== itemId
      ) {
        return;
      }
      setForgetOpen(false);
      toast.success('已忘记这条工作区记忆');
      clearSelection();
      void closeDetailView({ confirmed: true });
      await refreshMemoryView();
    } catch (error) {
      if (
        !isCurrentWorkspace(workspaceJid, workspaceEpoch) ||
        forgetGenerationRef.current !== requestGeneration ||
        detailTargetRef.current !== itemId
      ) {
        return;
      }
      const nextConflict = revisionConflictFrom(error);
      if (nextConflict) {
        setForgetOpen(false);
        setConflict(nextConflict);
      } else {
        toast.error(errorMessageOr(error, '忘记工作区记忆失败'));
      }
    } finally {
      if (forgetGenerationRef.current === requestGeneration) {
        setForgetting(false);
      }
    }
  };

  const reloadAfterConflict = async () => {
    if (!selectedItem) return;
    await loadDetail(selectedItem.id, { discardDraft: true });
  };

  // A search without hits clears the detail pane, unless it holds unsaved
  // edits; the selection comes back once the query changes.
  const shownItem = searchHits?.length === 0 && !dirty ? null : selectedItem;

  const itemSnippet = (itemId: string): string | undefined =>
    searchHits?.find((hit) => hit.item.id === itemId)?.snippet;

  const kindOptions = [
    {
      value: 'all' as KindFilter,
      label: `全部 ${items.length}${nextCursor ? '+' : ''}`,
    },
    ...WORKSPACE_MEMORY_KINDS.map((kind) => ({
      value: kind as KindFilter,
      label: `${KIND_META[kind].label} ${counts[kind]}${nextCursor ? '+' : ''}`,
      icon: KIND_ICONS[kind],
    })),
  ];

  const workspaceSelect = (triggerClassName: string) => (
    <Select
      value={selectedWorkspaceJid}
      onValueChange={handleWorkspaceChange}
      disabled={workspaceLoading || workspaces.length === 0}
    >
      <SelectTrigger id="memory-workspace" className={triggerClassName}>
        <SelectValue placeholder="选择工作区" />
      </SelectTrigger>
      <SelectContent position="popper" align="end">
        {workspaces.map((workspace) => (
          <SelectItem key={workspace.jid} value={workspace.jid}>
            {workspace.name}
            {workspace.is_home ? ' · Home' : ''}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  const canEditShown = canModify && !!shownItem;
  // A phone's top bar: 新建 on the list; on an item 保存, the rest behind ⋯.
  const phoneHeader = !isPhone ? null : showDetail ? (
    <PhonePageHeader
      title={shownItem?.title || '记忆详情'}
      onBack={() => void closeDetailView()}
      action={
        canEditShown && (
          <Button
            size="sm"
            onClick={() => void handleSave()}
            disabled={!dirty || !draft.content.trim() || saving}
            className="mr-1"
          >
            {saving ? <Loader2 className="animate-spin" /> : <Save />}
            {shownItem.status === 'proposed' ? '保存并确认' : '保存'}
          </Button>
        )
      }
      menu={
        canEditShown
          ? {
              title: shownItem.title || '记忆',
              groups:
                shownItem.status === 'proposed'
                  ? [
                      [
                        {
                          label: '确认',
                          icon: Check,
                          onSelect: () => void handleAnswer('confirm'),
                          disabled: answering !== null || dirty || saving,
                        },
                      ],
                      [
                        {
                          label: '拒绝',
                          icon: X,
                          destructive: true,
                          onSelect: () => void handleAnswer('reject'),
                          disabled: answering !== null,
                        },
                      ],
                    ]
                  : [
                      [
                        {
                          label: '忘记',
                          icon: Trash2,
                          destructive: true,
                          onSelect: () => setForgetOpen(true),
                        },
                      ],
                    ],
            }
          : undefined
      }
    />
  ) : (
    <PhonePageHeader
      title="记忆"
      action={
        !isGuest && (
          <PhoneBarButton
            label="新建记忆"
            icon={<Plus className="size-5" />}
            onClick={openCreate}
            disabled={!selectedWorkspaceJid || !canModify}
          />
        )
      }
      menu={{
        title: '记忆',
        groups: [
          [
            ...(!isGuest && canModify
              ? [
                  {
                    label: '整理记忆',
                    icon: Sparkles,
                    onSelect: () => setConsolidateOpen(true),
                    disabled: dirty || saving,
                  },
                ]
              : []),
            {
              label: '刷新',
              icon: RefreshCw,
              onSelect: () => void refreshMemoryView(),
              disabled: listLoading || searching,
            },
          ],
        ],
      }}
    />
  );

  return (
    <PageContainer
      size="wide"
      className="space-y-5 phone:space-y-3 phone:pt-1"
      data-memory-v2="true"
    >
      {phoneHeader}
      {ownerId && canModify && selectedWorkspaceJid && (
        <MemoryConsolidateDialog
          ownerId={ownerId}
          workspaceJid={selectedWorkspaceJid}
          open={consolidateOpen}
          onOpenChange={setConsolidateOpen}
          onMutated={() => {
            detailGenerationRef.current++;
            versionsGenerationRef.current++;
            setDetailLoading(false);
            clearSelection();
            if (requestedItem) {
              openedItemRef.current = null;
              const next = new URLSearchParams(searchParams);
              next.delete('item');
              setAllowedSearchParams(next, { replace: true });
            }
            void refreshMemoryView();
          }}
        />
      )}
      {/* A phone names the page in its top bar; the list starts right
          under the workspace picker. */}
      {isPhone ? (
        !showDetail && (
          <div className="space-y-1">
            <Label htmlFor="memory-workspace" className="sr-only">
              工作区
            </Label>
            {workspaceSelect('w-full')}
            {selectedWorkspace && !canModify && (
              <p className="px-1 text-caption text-muted-foreground">
                只读：你可以查看该工作区，但不能修改它。
              </p>
            )}
          </div>
        )
      ) : (
        <div>
          <PageHeader
            title="记忆"
            subtitle="沉淀当前工作区跨 Session 可复用的事实、决策、经验和待跟进事项。"
            className="flex-col gap-3 sm:flex-row"
            actions={
              <>
                <Label htmlFor="memory-workspace" className="sr-only">
                  工作区
                </Label>
                {workspaceSelect('w-48 sm:w-56')}
                {!isGuest && canModify && (
                  <Button
                    variant="outline"
                    disabled={dirty || saving}
                    onClick={() => setConsolidateOpen(true)}
                  >
                    <Sparkles />
                    整理记忆
                  </Button>
                )}
                {!isGuest && (
                  <Button
                    onClick={openCreate}
                    disabled={!selectedWorkspaceJid || !canModify}
                  >
                    <Plus />
                    新建记忆
                  </Button>
                )}
              </>
            }
          />
          {selectedWorkspace && (
            <div className="mt-2 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-caption text-muted-foreground">
              <span className="font-medium text-foreground">
                {selectedWorkspace.name}
              </span>
              <span aria-hidden="true">·</span>
              <span>{selectedWorkspace.agent_profile?.name || '主智能体'}</span>
              <span aria-hidden="true">·</span>
              <span>{canModify ? '可编辑' : '只读'}</span>
              {storeRevision !== null && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">
                    Store revision {storeRevision}
                  </span>
                </>
              )}
            </div>
          )}
        </div>
      )}

      <div className="flex items-start gap-3 rounded-xl bg-surface-raised px-4 py-3 ring-1 ring-surface-border phone:hidden">
        <MessageSquareText className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0">
          <div className="text-label text-foreground">
            Workspace Memory 与 Session 历史彼此独立
          </div>
          <p className="mt-0.5 text-caption text-muted-foreground">
            Session 保留一段对话的上下文；这里仅保存经过提炼、可跨 Session
            使用的工作区知识。忘记一条工作区记忆不会删除聊天历史。
          </p>
        </div>
      </div>

      {workspaceError && (
        <div
          role="alert"
          className="rounded-lg bg-destructive/10 px-4 py-3 text-body text-destructive"
        >
          {workspaceError}
        </div>
      )}

      {!workspaceLoading && !workspaceError && workspaces.length === 0 && (
        <div className="rounded-xl bg-surface-raised ring-1 ring-surface-border">
          <EmptyState
            icon={BookOpen}
            title="还没有工作区"
            description="创建工作区后，才能沉淀该工作区的长期记忆。"
          />
        </div>
      )}

      {selectedWorkspaceJid && (
        <>
          <div
            className={cn(
              'flex flex-col gap-2 sm:flex-row sm:items-center',
              isPhone && showDetail && 'hidden',
            )}
          >
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                className="pr-8 pl-8"
                placeholder="搜索当前工作区的记忆"
                aria-label="搜索当前工作区的记忆"
              />
              {searching && (
                <Loader2 className="absolute top-1/2 right-2.5 size-4 -translate-y-1/2 animate-spin text-muted-foreground" />
              )}
            </div>
            <div className="flex min-w-0 items-center gap-2">
              <SegmentedControl
                label="按类别筛选"
                value={kindFilter}
                options={kindOptions}
                onChange={setKindFilter}
                className="min-w-0 flex-1 sm:flex-none"
              />
              <Button
                variant="outline"
                className="shrink-0 phone:hidden"
                onClick={() => void refreshMemoryView()}
                disabled={listLoading || searching}
              >
                <RefreshCw
                  className={cn((listLoading || searching) && 'animate-spin')}
                />
                刷新
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[20rem_minmax(0,1fr)]">
            {(!isMobile || !showDetail) && (
              <section aria-label="记忆列表" className="min-w-0 space-y-2">
                <div className="flex items-center justify-between gap-2 px-1">
                  <h2 className="sr-only">
                    {proposedView
                      ? '待确认的记忆'
                      : kindFilter === 'all'
                        ? '全部工作区记忆'
                        : KIND_META[kindFilter].label}
                  </h2>
                  <SegmentedControl
                    label="按状态筛选"
                    size="sm"
                    value={statusView}
                    options={[
                      { value: 'active' as StatusView, label: '已生效' },
                      {
                        value: 'proposed' as StatusView,
                        label: proposals?.count
                          ? `待确认 ${proposals.count}${proposals.more ? '+' : ''}`
                          : '待确认',
                        icon: Hourglass,
                      },
                    ]}
                    onChange={(next) => void changeStatusView(next)}
                  />
                  <span className="text-caption text-muted-foreground tabular-nums">
                    {proposedView
                      ? `${visibleItems.length} 条待确认`
                      : searchHits
                        ? `${searchHits.length} 条搜索结果`
                        : `${visibleItems.length} 条活跃记忆`}
                  </span>
                </div>

                {listError && (
                  <div
                    role="alert"
                    className="rounded-lg bg-destructive/10 px-3 py-2 text-caption text-destructive"
                  >
                    {listError}
                  </div>
                )}

                {visibleItems.length === 0 ? (
                  <div className="rounded-xl bg-surface-raised ring-1 ring-surface-border">
                    {listLoading ? (
                      <div className="flex items-center justify-center gap-2 py-12 text-body text-muted-foreground">
                        <Loader2 className="size-4 animate-spin" />
                        正在加载工作区记忆
                      </div>
                    ) : (
                      <EmptyState
                        icon={proposedView ? Hourglass : BookOpen}
                        variant={query.trim() ? 'search' : 'empty'}
                        title={
                          query.trim()
                            ? '没有匹配的记忆'
                            : proposedView
                              ? '没有待确认的记忆'
                              : '这个工作区还没有记忆'
                        }
                        description={
                          query.trim()
                            ? '换一个关键词，或清除类别筛选后重试。'
                            : proposedView
                              ? '群聊成员的对话或自动化写入的记忆会先出现在这里，由你确认后才会生效。'
                              : canModify
                                ? '创建第一条事实、决策、经验或待跟进事项。'
                                : '你可以查看该工作区，但不能修改它。'
                        }
                      />
                    )}
                  </div>
                ) : (
                  <ListGroup className="max-h-[620px] overflow-y-auto phone:max-h-none phone:overflow-visible">
                    {visibleItems.map((item) => (
                      <MemoryListItem
                        key={item.id}
                        item={item}
                        active={item.id === selectedId}
                        snippet={itemSnippet(item.id)}
                        onSelect={(next) => openItem(next.id)}
                      />
                    ))}
                  </ListGroup>
                )}

                {!searchHits && !proposedView && nextCursor && (
                  <Button
                    variant="ghost"
                    className="w-full"
                    disabled={loadingMore}
                    onClick={() =>
                      void loadItems({ append: true, cursor: nextCursor })
                    }
                  >
                    {loadingMore && <Loader2 className="animate-spin" />}
                    加载更多
                  </Button>
                )}
              </section>
            )}

            {(!isMobile || showDetail) && (
              <section
                aria-label="记忆详情"
                className="min-w-0 overflow-hidden rounded-xl bg-surface-raised ring-1 ring-surface-border"
              >
                {((isMobile && !isPhone) || shownItem) && (
                  <div className="flex min-h-12 flex-wrap items-center gap-2 border-b border-surface-border px-3 py-2">
                    {isMobile && !isPhone && (
                      <IconButton
                        label="返回记忆列表"
                        icon={<ArrowLeft />}
                        onClick={() => void closeDetailView()}
                      />
                    )}
                    {shownItem && (
                      <>
                        <MemoryKindBadge kind={shownItem.kind} />
                        <Badge
                          variant="outline"
                          className="tabular-nums phone:hidden"
                        >
                          Revision {shownItem.revision}
                        </Badge>
                        {shownItem.status === 'proposed' && (
                          <Badge variant="warning">
                            <Hourglass />
                            待确认
                          </Badge>
                        )}
                        {dirty && (
                          <span className="text-caption text-warning">
                            有未保存修改
                          </span>
                        )}
                        {canModify && !isPhone && (
                          <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
                            {shownItem.status === 'proposed' ? (
                              <>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="text-muted-foreground hover:text-destructive"
                                  onClick={() => void handleAnswer('reject')}
                                  disabled={answering !== null}
                                >
                                  {answering === 'reject' ? (
                                    <Loader2 className="animate-spin" />
                                  ) : (
                                    <X />
                                  )}
                                  拒绝
                                </Button>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => void handleAnswer('confirm')}
                                  disabled={
                                    answering !== null || dirty || saving
                                  }
                                  title={
                                    dirty ? '请先保存修改，再确认' : undefined
                                  }
                                >
                                  {answering === 'confirm' ? (
                                    <Loader2 className="animate-spin" />
                                  ) : (
                                    <Check />
                                  )}
                                  确认
                                </Button>
                              </>
                            ) : (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="text-muted-foreground hover:text-destructive"
                                onClick={() => setForgetOpen(true)}
                              >
                                <Trash2 />
                                忘记
                              </Button>
                            )}
                            <Button
                              size="sm"
                              onClick={() => void handleSave()}
                              disabled={
                                !dirty || !draft.content.trim() || saving
                              }
                            >
                              {saving ? (
                                <Loader2 className="animate-spin" />
                              ) : (
                                <Save />
                              )}
                              {shownItem.status === 'proposed'
                                ? '保存并确认'
                                : '保存 revision'}
                            </Button>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {detailLoading && !selectedItem && (
                  <div className="flex items-center justify-center gap-2 py-16 text-body text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" />
                    正在加载记忆详情
                  </div>
                )}

                {!shownItem && !detailLoading && (
                  <EmptyState
                    icon={FileText}
                    title="选择一条工作区记忆"
                    description="查看来源与修订记录，或在有权限时编辑和忘记它。"
                    className="py-16"
                  />
                )}

                {shownItem && (
                  <div className="space-y-5 p-4 sm:p-5">
                    <h2 className="text-title text-foreground">
                      {shownItem.title || '无标题记忆'}
                    </h2>

                    {conflict && (
                      <div
                        role="alert"
                        className="flex items-start gap-2.5 rounded-lg bg-warning/10 px-4 py-3"
                      >
                        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
                        <div className="min-w-0 flex-1">
                          <div className="text-label text-foreground">
                            保存冲突：这条记忆已被其他会话更新
                          </div>
                          <p className="mt-1 text-caption leading-5 text-muted-foreground">
                            你的草稿仍保留在编辑框中。当前服务端 revision{' '}
                            {conflict.currentRevision ?? '未知'}，store revision{' '}
                            {conflict.storeRevision ?? '未知'}
                            。加载最新版会覆盖当前草稿。
                          </p>
                          <Button
                            variant="outline"
                            size="sm"
                            className="mt-2.5"
                            onClick={() => void reloadAfterConflict()}
                          >
                            <RefreshCw />
                            加载服务端最新版
                          </Button>
                        </div>
                      </div>
                    )}

                    <dl className="grid gap-x-6 gap-y-3 rounded-lg px-4 py-3 ring-1 ring-surface-border sm:grid-cols-3">
                      <div className="min-w-0">
                        <dt className="text-caption text-muted-foreground">
                          来源
                        </dt>
                        <dd className="mt-0.5 text-body break-all text-foreground">
                          {provenanceLabel(shownItem.provenance)}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-caption text-muted-foreground">
                          观察时间
                        </dt>
                        <dd className="mt-0.5 text-body text-foreground tabular-nums">
                          {formatTime(
                            shownItem.provenance.observedAt ||
                              shownItem.createdAt,
                          )}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-caption text-muted-foreground">
                          最近修订
                        </dt>
                        <dd className="mt-0.5 text-body text-foreground tabular-nums">
                          r{shownItem.revision} ·{' '}
                          {formatTime(shownItem.updatedAt)}
                        </dd>
                      </div>
                    </dl>

                    <div className="grid gap-4 sm:grid-cols-[11rem_minmax(0,1fr)]">
                      <div className="space-y-1.5">
                        <Label htmlFor="memory-kind" className="text-label">
                          类别
                        </Label>
                        <Select
                          value={draft.kind}
                          onValueChange={(value) =>
                            setDraft((current) => ({
                              ...current,
                              kind: value as WorkspaceMemoryKind,
                            }))
                          }
                          disabled={!canModify || saving}
                        >
                          <SelectTrigger id="memory-kind" className="w-full">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {WORKSPACE_MEMORY_KINDS.map((kind) => (
                              <SelectItem key={kind} value={kind}>
                                {KIND_META[kind].label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="memory-title" className="text-label">
                          标题
                        </Label>
                        <Input
                          id="memory-title"
                          value={draft.title}
                          onChange={(event) =>
                            setDraft((current) => ({
                              ...current,
                              title: event.target.value,
                            }))
                          }
                          disabled={!canModify || saving}
                          placeholder="简短描述这条记忆"
                        />
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="memory-content" className="text-label">
                        内容
                      </Label>
                      <Textarea
                        id="memory-content"
                        className="min-h-52 resize-y text-body leading-6"
                        value={draft.content}
                        onChange={(event) =>
                          setDraft((current) => ({
                            ...current,
                            content: event.target.value,
                          }))
                        }
                        disabled={!canModify || saving}
                      />
                    </div>

                    <section className="space-y-2 border-t border-surface-border pt-5">
                      <h3 className="flex items-center gap-2 text-title-sm text-foreground">
                        <History className="size-4 text-muted-foreground" />
                        修订记录
                      </h3>
                      {versions.length === 0 ? (
                        <p className="text-caption text-muted-foreground">
                          暂无可用修订记录。
                        </p>
                      ) : (
                        <>
                          <div className="divide-y divide-surface-border overflow-hidden rounded-lg ring-1 ring-surface-border">
                            {versions.map((version) => {
                              const tooLarge =
                                version.status === 'active' &&
                                exceedsRestoreLimit(
                                  restorePayload(version, shownItem.revision),
                                );
                              return (
                                <div
                                  key={version.revision}
                                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2"
                                >
                                  <Badge
                                    variant="outline"
                                    className="tabular-nums"
                                  >
                                    r{version.revision}
                                  </Badge>
                                  <span className="text-label text-foreground">
                                    {CHANGE_TYPE_LABELS[version.changeType] ||
                                      version.changeType}
                                  </span>
                                  <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">
                                    {provenanceLabel(version.provenance)}
                                  </span>
                                  <span className="text-caption text-muted-foreground tabular-nums">
                                    {formatTime(version.createdAt)}
                                  </span>
                                  {canModify &&
                                    shownItem.status === 'active' &&
                                    version.revision !== shownItem.revision &&
                                    version.status === 'active' && (
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        disabled={saving || tooLarge}
                                        title={
                                          tooLarge
                                            ? '此版本超过单次恢复请求的大小限制（60 KiB）'
                                            : undefined
                                        }
                                        onClick={() => void handleSave(version)}
                                      >
                                        恢复此版本
                                      </Button>
                                    )}
                                </div>
                              );
                            })}
                          </div>
                          {versionNextCursor && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="w-full"
                              disabled={loadingMoreVersions}
                              onClick={() => void loadMoreVersions()}
                            >
                              {loadingMoreVersions && (
                                <Loader2 className="animate-spin" />
                              )}
                              加载更多修订
                            </Button>
                          )}
                        </>
                      )}
                    </section>
                  </div>
                )}
              </section>
            )}
          </div>
        </>
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新建工作区记忆</DialogTitle>
            <DialogDescription>
              这条记忆只属于 {selectedWorkspace?.name || '当前工作区'}
              ，不会在不同工作区之间共享。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="create-memory-kind" className="text-label">
                类别
              </Label>
              <Select
                value={createDraft.kind}
                onValueChange={(value) =>
                  setCreateDraft((current) => ({
                    ...current,
                    kind: value as WorkspaceMemoryKind,
                  }))
                }
                disabled={creating}
              >
                <SelectTrigger id="create-memory-kind" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {WORKSPACE_MEMORY_KINDS.map((kind) => (
                    <SelectItem key={kind} value={kind}>
                      {KIND_META[kind].label} · {KIND_META[kind].description}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="create-memory-title" className="text-label">
                标题（可选）
              </Label>
              <Input
                id="create-memory-title"
                value={createDraft.title}
                onChange={(event) =>
                  setCreateDraft((current) => ({
                    ...current,
                    title: event.target.value,
                  }))
                }
                disabled={creating}
                placeholder="例如：采用 SQLite 作为 canonical store"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="create-memory-content" className="text-label">
                内容
              </Label>
              <Textarea
                id="create-memory-content"
                className="min-h-36"
                value={createDraft.content}
                onChange={(event) =>
                  setCreateDraft((current) => ({
                    ...current,
                    content: event.target.value,
                  }))
                }
                disabled={creating}
                placeholder="写下可供未来 Session 复用的结论和必要背景。"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="create-memory-session" className="text-label">
                来源 Session ID（可选）
              </Label>
              <Input
                id="create-memory-session"
                value={createDraft.sessionId}
                onChange={(event) =>
                  setCreateDraft((current) => ({
                    ...current,
                    sessionId: event.target.value,
                  }))
                }
                disabled={creating}
                placeholder="用于回溯产生这条记忆的 Session"
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setCreateOpen(false)}
              disabled={creating}
            >
              取消
            </Button>
            <Button
              onClick={() => void handleCreate()}
              disabled={!createDraft.content.trim() || creating}
            >
              {creating && <Loader2 className="animate-spin" />}
              创建
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={forgetOpen}
        onClose={() => {
          if (!forgetting) setForgetOpen(false);
        }}
        onConfirm={() => void handleForget()}
        title="忘记这条工作区记忆？"
        message={`它将从未来 Session 的 Workspace Memory 检索中移除，但不会删除来源 Session 或聊天历史。此操作使用当前 revision ${selectedItem?.revision ?? '—'}，若内容已更新会先提示冲突。`}
        confirmText="确认忘记"
        confirmVariant="danger"
        loading={forgetting}
      />
    </PageContainer>
  );
}
