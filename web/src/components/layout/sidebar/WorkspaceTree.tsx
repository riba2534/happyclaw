import {
  Fragment,
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  HoldWorkspaceRows,
  WORKSPACE_FOLD_LIMIT,
  filterWorkspacePartitions,
  isWorkspaceLocallyHidden,
  toggleAgentGroupExpandedAll,
  useHiddenWorkspaces,
  useHoldWorkspaceRows,
  useWorkspaceFilter,
  useWorkspaceFolds,
} from '../../../lib/sidebar-workspace-fold';
import { IconButton } from '../../common/IconButton';
import { SearchInput } from '../../common/SearchInput';
import { AnimatePresence, m } from 'motion/react';
import {
  Bot,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  MoreHorizontal,
  Pencil,
  Pin,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { EmojiAvatar } from '../../common/EmojiAvatar';
import { useAuthStore, type AppearanceConfig } from '../../../stores/auth';
import { useChatStore } from '../../../stores/chat';
import { isWorkspaceRunning, useGroupsStore } from '../../../stores/groups';
import { useStableCallback } from '../../../hooks/useStableCallback';
import type { GroupEntry } from '../../../utils/group-utils';
import {
  type AgentWorkspaceSection,
  isAgentSectionCollapsible,
} from '../../../utils/agent-product';
import {
  type AgentDisplayIdentity,
  resolveAgentDisplayIdentity,
} from '../../../utils/agent-identity';
import { sidebarRowClass } from './SidebarItem';
import {
  HiddenWorkspacesSection,
  RestoreWorkspaceButton,
  toggleWorkspaceHiddenWithNotice,
  useHiddenSectionOpen,
} from './HiddenWorkspacesSection';
import { NewSessionDialog } from '../../chat/NewSessionDialog';
import type { NewSessionOptions } from '../../../hooks/useSessionActions';
import { useOpenedOnce } from '../../../lib/preloaded-component';
import { ActionSheet } from '../../common/ActionSheet';
import type { MenuAction } from '../../common/ResponsiveMenu';
import { useIsPhone } from '../phone';

const COLLAPSED_AGENTS_KEY = 'happyclaw:collapsed-agent-sections';

function readCollapsedAgents(): Set<string> {
  try {
    const value = JSON.parse(
      localStorage.getItem(COLLAPSED_AGENTS_KEY) || '[]',
    );
    return new Set(
      Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [],
    );
  } catch {
    return new Set();
  }
}

function persistAgentState(agentId: string, collapsed: boolean) {
  try {
    const ids = readCollapsedAgents();
    if (collapsed) ids.add(agentId);
    else ids.delete(agentId);
    localStorage.setItem(COLLAPSED_AGENTS_KEY, JSON.stringify([...ids]));
  } catch {
    // Private browsing or hardened policies may disable persistent storage.
  }
}

/**
 * The avatar shown for an agent. The primary agent falls back to the main
 * assistant avatar exactly like chat messages do; a custom agent without its
 * own avatar shows its initial so agents stay distinguishable in the tree.
 */
export function sectionIdentity(
  section: AgentWorkspaceSection,
  appearance: AppearanceConfig | null,
  primary: boolean,
): AgentDisplayIdentity {
  const lead =
    section.items.find(
      (item) =>
        item.agent_profile_avatar_url ||
        item.agent_profile_avatar_emoji ||
        item.agent_profile_avatar_color,
    ) ?? section.items[0];
  const identity = resolveAgentDisplayIdentity({
    agentName: section.name,
    avatarUrl: lead?.agent_profile_avatar_url,
    avatarEmoji: lead?.agent_profile_avatar_emoji,
    avatarColor: lead?.agent_profile_avatar_color,
    appearance: primary ? appearance : null,
  });
  const ownAvatar = !!(
    lead?.agent_profile_avatar_url || lead?.agent_profile_avatar_emoji
  );
  return primary || ownAvatar ? identity : { ...identity, imageUrl: undefined };
}

/** Workspaces without an agent profile are grouped under a synthetic id. */
export function profileIdOf(
  section: AgentWorkspaceSection,
): string | undefined {
  return section.id === '__default__' ? undefined : section.id;
}

export type WorkspaceTreeVariant = 'sidebar' | 'mobile';

export interface WorkspaceActions {
  onSelect: (group: GroupEntry) => void;
  onRename?: (jid: string, name: string) => void;
  onClearHistory: (jid: string, name: string) => void;
  onDelete?: (jid: string, name: string) => void;
  onTogglePin?: (jid: string) => void;
  /** Toggle recoverable local-only hidden state for a non-home workspace. */
  onToggleHidden?: (group: GroupEntry, displayName: string) => void;
  /**
   * Create a session in the workspace and open it; resolves whether it was
   * created. Options come from the new-session dialog.
   */
  onCreateSession?: (
    group: GroupEntry,
    options?: NewSessionOptions,
  ) => Promise<boolean>;
  /** Open the create-workspace dialog with this agent preselected. */
  onCreateWorkspace?: (agentProfileId: string) => void;
  /** Open the agent's settings. */
  onOpenAgent?: (agentProfileId: string) => void;
}

/** What a workspace row's ⋯ menu acts on. */
export type WorkspaceMenuActions = Omit<WorkspaceActions, 'onSelect'>;

interface WorkspaceTreeProps extends WorkspaceActions {
  variant: WorkspaceTreeVariant;
  matches: ReturnType<typeof useFilteredWorkspaces>;
  onResetSearch: () => void;
  primary: AgentWorkspaceSection | null;
  custom: AgentWorkspaceSection[];
  currentGroupJid: string | null;
  /** Session open in the canvas; passed only to the current workspace row. */
  activeSessionId?: string | null;
  /** Desktop only: whether a workspace row shows its nested sessions. */
  isExpanded?: (group: GroupEntry) => boolean;
  onToggleExpanded?: (group: GroupEntry, expanded: boolean) => void;
  renderSessions?: (
    group: GroupEntry,
    isCurrent: boolean,
    activeSessionId: string | null,
    depth: number,
  ) => ReactNode;
}

/**
 * Agent-first workspace navigation: the primary agent's workspaces, then each
 * custom agent. Desktop rows expand to show their sessions (Codex-style
 * projects → threads). An agent with a single workspace is one row, so its
 * sessions sit directly under the agent; the workspace level only appears
 * once an agent has several.
 */
export const WorkspaceTree = memo(function WorkspaceTree({
  variant,
  primary,
  custom,
  matches,
  onResetSearch,
  currentGroupJid,
  activeSessionId = null,
  isExpanded,
  onToggleExpanded,
  renderSessions,
  onSelect,
  onRename,
  onClearHistory,
  onDelete,
  onTogglePin,
  onToggleHidden,
  onCreateSession,
  onCreateWorkspace,
  onOpenAgent,
}: WorkspaceTreeProps) {
  const userId = useAuthStore((s) => s.user?.id);
  const runnerStates = useGroupsStore((s) => s.runnerStates);
  const { primaryRows, customRows, hiddenItems, hiddenJids, isSearching } =
    matches;
  const defaultToggleHidden = useStableCallback(
    (group: GroupEntry, displayName: string) => {
      toggleWorkspaceHiddenWithNotice(
        userId,
        group,
        displayName,
        isWorkspaceLocallyHidden(group, hiddenJids),
      );
    },
  );
  const resolvedToggleHidden =
    onToggleHidden ?? (userId ? defaultToggleHidden : undefined);
  // Rows are memoized and receive only primitives plus stable callbacks, so
  // switching session or workspace re-renders the rows whose state changed
  // instead of every row of a long tree.
  const actions = useMemo<WorkspaceActions>(
    () => ({
      onSelect,
      onRename,
      onClearHistory,
      onDelete,
      onTogglePin,
      onToggleHidden: resolvedToggleHidden,
      onCreateSession,
      onCreateWorkspace,
      onOpenAgent,
    }),
    [
      onSelect,
      onRename,
      onClearHistory,
      onDelete,
      onTogglePin,
      resolvedToggleHidden,
      onCreateSession,
      onCreateWorkspace,
      onOpenAgent,
    ],
  );
  const appearance = useAuthStore((s) => s.appearance);
  const primaryIdentity = useMemo(
    () => (primary ? sectionIdentity(primary, appearance, true) : null),
    [primary, appearance],
  );
  const customIdentities = useMemo(
    () =>
      new Map(
        custom.map((section) => [
          section.id,
          sectionIdentity(section, appearance, false),
        ]),
      ),
    [custom, appearance],
  );
  // A search can unmount any group. Keep the user's choice here and only
  // reveal the active agent when the selection changes in the unfiltered tree.
  const activeAgentId = useMemo(
    () =>
      custom.find((section) =>
        section.items.some((item) => item.jid === currentGroupJid),
      )?.id,
    [custom, currentGroupJid],
  );
  const [collapsedAgents, setCollapsedAgents] = useState(() => {
    const ids = readCollapsedAgents();
    if (activeAgentId) ids.delete(activeAgentId);
    return ids;
  });
  useEffect(() => {
    if (!activeAgentId) return;
    setCollapsedAgents((previous) => {
      if (!previous.has(activeAgentId)) return previous;
      const next = new Set(previous);
      next.delete(activeAgentId);
      return next;
    });
  }, [activeAgentId, currentGroupJid]);

  const toggleAgent = (id: string) => {
    const next = new Set(collapsedAgents);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setCollapsedAgents(next);
    persistAgentState(id, next.has(id));
  };

  const [hiddenOpen, setHiddenOpen, hasActiveHidden] = useHiddenSectionOpen(
    hiddenItems,
    hiddenJids,
    currentGroupJid,
    userId,
  );
  const hiddenRunningCount = useMemo(
    () =>
      hiddenItems.filter(({ group }) =>
        isWorkspaceRunning(runnerStates, group.jid),
      ).length,
    [hiddenItems, runnerStates],
  );

  const { groups, holdRows } = useWorkspaceFolds(customRows, isSearching);
  if (isSearching && !primaryRows.length && !customRows.length) {
    return <WorkspaceFilterEmpty onReset={onResetSearch} />;
  }
  const nested = !!renderSessions && variant !== 'mobile';
  const rowProps = (
    group: GroupEntry,
    options?: { showHiddenBadge?: boolean },
  ) => {
    const isActive = currentGroupJid === group.jid;
    const isHidden = isWorkspaceLocallyHidden(group, hiddenJids);
    return {
      variant,
      isActive,
      isHidden,
      showHiddenBadge: isHidden && (options?.showHiddenBadge ?? isSearching),
      expanded: nested && !!isExpanded?.(group),
      activeSessionId: isActive ? activeSessionId : null,
      onToggleExpanded,
      renderSessions,
      actions,
    };
  };

  return (
    <div className="flex flex-col gap-3">
      {primary && primaryRows.length > 0 && (
        <section aria-labelledby={`${variant}-primary-agent-heading`}>
          <h2
            id={`${variant}-primary-agent-heading`}
            className="px-2 pb-1 text-micro font-medium text-faint-foreground"
          >
            主智能体
          </h2>
          <ul data-hc-primary-agent-workspaces={primary.id}>
            {primaryRows.map((group) => (
              <WorkspaceRow
                key={group.jid}
                group={group}
                isHome={!!group.is_my_home}
                identity={group.is_my_home ? primaryIdentity : null}
                {...rowProps(group)}
              />
            ))}
          </ul>
        </section>
      )}
      {customRows.length > 0 && (
        <section aria-labelledby={`${variant}-custom-agent-heading`}>
          <h2
            id={`${variant}-custom-agent-heading`}
            className="px-2 pb-1 text-micro font-medium text-faint-foreground"
          >
            自定义智能体
          </h2>
          <ul>
            {groups.map((fold) => {
              const { section } = fold;
              const identity = customIdentities.get(section.id)!;
              if (section.items.length === 1) {
                const group = section.items[0];
                return (
                  <WorkspaceRow
                    key={group.jid}
                    group={group}
                    label={section.name}
                    agentId={profileIdOf(section)}
                    isHome={!!group.is_my_home}
                    identity={identity}
                    {...rowProps(group)}
                  />
                );
              }
              return (
                <AgentGroup
                  key={section.id}
                  fold={fold}
                  holdRows={holdRows}
                  identity={identity}
                  variant={variant}
                  currentGroupJid={currentGroupJid}
                  actions={actions}
                  storedExpanded={!collapsedAgents.has(section.id)}
                  onToggle={toggleAgent}
                  forceExpanded={isSearching}
                  renderWorkspace={(group) => (
                    <WorkspaceRow
                      key={group.jid}
                      group={group}
                      isHome={false}
                      identity={null}
                      depth={1}
                      {...rowProps(group)}
                    />
                  )}
                />
              );
            })}
          </ul>
        </section>
      )}
      {!isSearching && hiddenItems.length > 0 && (
        <HiddenWorkspacesSection
          count={hiddenItems.length}
          hasActive={hasActiveHidden}
          runningCount={hiddenRunningCount}
          open={hiddenOpen}
          onOpenChange={setHiddenOpen}
          variant={variant === 'mobile' ? 'narrow' : 'desktop'}
        >
          {hiddenItems.map((item) => {
            const identity = item.isPrimary
              ? null
              : item.label
                ? (customIdentities.get(item.section.id) ?? null)
                : null;
            return (
              <WorkspaceRow
                key={item.group.jid}
                group={item.group}
                label={item.label}
                subtitle={item.agentName}
                agentId={item.agentId}
                isHome={false}
                identity={identity}
                {...rowProps(item.group, { showHiddenBadge: false })}
              />
            );
          })}
        </HiddenWorkspacesSection>
      )}
    </div>
  );
});

export function useWorkspaceSearch(
  { primary, custom }: Pick<WorkspaceTreeProps, 'primary' | 'custom'>,
  selectedJid: string | null,
) {
  const userId = useAuthStore((s) => s.user?.id);
  const total = custom.reduce(
    (n, section) => n + section.items.length,
    primary?.items.length ?? 0,
  );
  const filter = useWorkspaceFilter(userId, total);
  const matches = useFilteredWorkspaces(primary, custom, filter.filterQuery);
  // Typing may intentionally hide the current workspace. Only a subsequent
  // navigation (including the command palette) should override the filter.
  const previous = useRef(selectedJid);
  const { resetSearch } = filter;
  useEffect(() => {
    if (previous.current === selectedJid) return;
    previous.current = selectedJid;
    if (!selectedJid || !matches.isSearching) return;
    const selected = (group: GroupEntry) => group.jid === selectedJid;
    if (
      !matches.primaryRows.some(selected) &&
      !matches.customRows.some(({ matchedItems }) =>
        matchedItems.some(selected),
      )
    ) {
      resetSearch();
    }
  }, [selectedJid, matches, resetSearch]);
  return {
    ...filter,
    matches,
    total,
    hiddenCount: matches.hiddenItems.length,
    userId,
  };
}

type WorkspaceSearch = ReturnType<typeof useWorkspaceSearch>;

export function WorkspaceFilterButton({
  filter,
  className,
}: {
  filter: WorkspaceSearch;
  className?: string;
}) {
  const {
    showSearchBar,
    total,
    hiddenCount,
    filterButtonRef,
    resetSearch,
    setFilterManuallyOpen,
  } = filter;
  if (
    total > WORKSPACE_FOLD_LIMIT ||
    (total <= 1 && hiddenCount === 0 && !showSearchBar)
  )
    return null;
  return (
    <IconButton
      ref={filterButtonRef}
      label={showSearchBar ? '关闭筛选' : '筛选工作区'}
      icon={showSearchBar ? <X /> : <SlidersHorizontal />}
      size="icon-xs"
      onClick={showSearchBar ? resetSearch : () => setFilterManuallyOpen(true)}
      className={cn('text-muted-foreground', className)}
    />
  );
}

export function WorkspaceFilterBar({
  filter,
  variant,
}: {
  filter: WorkspaceSearch;
  variant: 'desktop' | 'narrow' | 'phone';
}) {
  if (!filter.showSearchBar || !filter.total) return null;
  const phone = variant === 'phone';
  return (
    <div
      data-hc-phone-workspace-search={phone || undefined}
      className={
        phone
          ? 'flex items-center gap-2 px-4 pt-3 pb-1'
          : variant === 'desktop'
            ? 'shrink-0 px-3 py-1'
            : 'px-4 pb-2'
      }
      onKeyDown={filter.onFilterKeyDown}
    >
      <SearchInput
        key={filter.userId}
        value={filter.filterQuery}
        onChange={filter.setFilterQuery}
        placeholder="筛选工作区…"
        ariaLabel="筛选工作区"
        debounce={0}
        autoFocus={filter.filterManuallyOpen}
        className={cn(
          phone && 'min-w-0 flex-1',
          variant === 'desktop' && '[&_input]:h-8 [&_input]:text-caption',
        )}
      />
      {phone && filter.total <= WORKSPACE_FOLD_LIMIT && (
        <button
          type="button"
          onClick={filter.resetSearch}
          className="flex h-11 shrink-0 cursor-pointer items-center px-1 text-body text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          取消
        </button>
      )}
    </div>
  );
}

function useFilteredWorkspaces(
  primary: AgentWorkspaceSection | null,
  custom: AgentWorkspaceSection[],
  query: string,
) {
  const username = useAuthStore((s) => s.user?.username);
  const hiddenJids = useHiddenWorkspaces();
  return useMemo(
    () =>
      filterWorkspacePartitions({
        primary,
        custom,
        query,
        hiddenJids,
        getPrimaryDisplayName: (row, isHome) =>
          workspaceDisplayName(row, isHome, username),
      }),
    [primary, custom, query, username, hiddenJids],
  );
}

export function WorkspaceFilterEmpty({ onReset }: { onReset?: () => void }) {
  return (
    <div
      data-hc-filter-empty
      className="px-2 py-6 text-center text-caption text-muted-foreground"
    >
      <p>没有匹配的工作区</p>
      {onReset && (
        <button
          type="button"
          className="mt-1 cursor-pointer text-primary-text hover:underline"
          onClick={onReset}
        >
          重置筛选
        </button>
      )}
    </div>
  );
}

export function AgentFoldToggle({
  userId,
  agentId,
  hiddenCount,
  agentName,
  touch = false,
}: {
  userId?: string;
  agentId: string;
  hiddenCount: number;
  agentName?: string;
  touch?: boolean;
}) {
  const Chevron = hiddenCount ? ChevronDown : ChevronUp;
  return (
    <li className="list-none">
      <button
        type="button"
        data-hc-agent-fold-toggle={agentId}
        aria-expanded={hiddenCount === 0}
        onClick={() => toggleAgentGroupExpandedAll(userId, agentId)}
        className={cn(
          'flex w-full cursor-pointer items-center gap-1 rounded-md pr-2 text-muted-foreground outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40',
          touch ? 'h-11 pl-8 text-label' : 'h-7 pl-4 text-caption',
        )}
      >
        <Chevron aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="shrink-0">
          {hiddenCount
            ? `展开其余 ${hiddenCount} 个工作区`
            : '收起不活跃工作区'}
        </span>
        {agentName && (
          <span className="truncate text-faint-foreground">· {agentName}</span>
        )}
      </button>
    </li>
  );
}

export function AgentAvatar({
  identity,
  touch,
}: {
  identity: AgentDisplayIdentity;
  touch: boolean;
}) {
  return (
    <EmojiAvatar
      imageUrl={identity.imageUrl}
      emoji={identity.emoji}
      color={identity.color}
      fallbackChar={identity.fallbackChar}
      size="sm"
      className={touch ? 'size-6 text-sm' : 'size-5 text-xs'}
    />
  );
}

/**
 * Leading icon of a tree row. With `chevron`, hovering the row swaps the icon
 * for a disclosure chevron (Codex-style), so rows need no separate chevron
 * column; `onToggle` makes the slot its own expand/collapse button.
 */
function LeadingSlot({
  icon,
  chevron,
  expanded,
  label,
  onToggle,
  touch,
}: {
  icon: ReactNode;
  chevron: boolean;
  expanded: boolean;
  label?: string;
  onToggle?: () => void;
  touch: boolean;
}) {
  const content = chevron ? (
    <>
      <span className="grid place-items-center pointer-fine:group-hover/sidebar-row:hidden group-focus-visible/toggle:hidden">
        {icon}
      </span>
      <ChevronRight
        aria-hidden="true"
        className={cn(
          'hidden size-3.5 transition-transform duration-150 pointer-fine:group-hover/sidebar-row:block group-focus-visible/toggle:block',
          expanded && 'rotate-90',
        )}
      />
    </>
  ) : (
    icon
  );
  const className = cn(
    'grid shrink-0 place-items-center rounded text-faint-foreground',
    touch ? 'size-7' : 'size-6',
  );
  if (!onToggle) {
    return (
      <span aria-hidden="true" className={className}>
        {content}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      aria-label={label}
      className={cn(
        className,
        'group/toggle cursor-pointer outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40',
      )}
    >
      {content}
    </button>
  );
}

/** A custom agent with several workspaces: its row, then the workspaces. */
function AgentGroup({
  fold,
  holdRows,
  identity,
  variant,
  currentGroupJid,
  actions,
  storedExpanded,
  onToggle,
  forceExpanded,
  renderWorkspace,
}: {
  fold: ReturnType<typeof useWorkspaceFolds>['groups'][number];
  holdRows: ReturnType<typeof useWorkspaceFolds>['holdRows'];
  identity: AgentDisplayIdentity;
  variant: WorkspaceTreeVariant;
  currentGroupJid: string | null;
  actions: WorkspaceActions;
  storedExpanded: boolean;
  onToggle: (id: string) => void;
  forceExpanded: boolean;
  renderWorkspace: (group: GroupEntry) => ReactNode;
}) {
  const contentId = useId();
  const { section, directGroup, count, running } = fold;
  const collapsible = isAgentSectionCollapsible(section);
  const canToggle = collapsible && !forceExpanded;
  const expanded = forceExpanded || !collapsible || storedExpanded;

  const userId = useAuthStore((s) => s.user?.id);
  // An agent that owns the home workspace opens it from its own row, like
  // the primary agent; otherwise the row only expands and collapses.
  const homeGroup = directGroup?.is_my_home ? directGroup : null;
  const isDirectActive = !!homeGroup && homeGroup.jid === currentGroupJid;
  const canRebuild = !!homeGroup?.can_modify;
  const touch = variant === 'mobile';
  const profileId = profileIdOf(section);
  const hasAgentItems =
    !!profileId && (!!actions.onCreateWorkspace || !!actions.onOpenAgent);
  const hasMenu = canRebuild || hasAgentItems;

  const toggle = () => {
    if (canToggle) onToggle(section.id);
  };
  const toggleLabel = `${expanded ? '收起' : '展开'} ${section.name} 的工作区`;

  return (
    <li
      className="mb-0.5 list-none"
      data-hc-agent-group={section.id}
      data-collapsible={collapsible ? 'true' : 'false'}
    >
      <div
        data-active={isDirectActive || undefined}
        className={cn(
          sidebarRowClass,
          'gap-1 pr-1 pl-0.5 text-foreground',
          touch && 'h-11 pl-2 text-body-lg',
        )}
      >
        <LeadingSlot
          icon={<AgentAvatar identity={identity} touch={touch} />}
          chevron={canToggle && !touch}
          expanded={expanded}
          label={toggleLabel}
          onToggle={homeGroup && canToggle && !touch ? toggle : undefined}
          touch={touch}
        />
        <button
          type="button"
          onClick={() => (homeGroup ? actions.onSelect(homeGroup) : toggle())}
          aria-current={isDirectActive ? 'page' : undefined}
          aria-expanded={homeGroup || !collapsible ? undefined : expanded}
          aria-controls={homeGroup || !collapsible ? undefined : contentId}
          disabled={!homeGroup && !canToggle}
          aria-label={homeGroup || !canToggle ? undefined : toggleLabel}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left font-medium outline-none"
        >
          <span className="truncate">{section.name}</span>
        </button>
        {running > 0 && (
          <Spinner
            className="size-3 text-muted-foreground"
            aria-label={`${running} 个工作区运行中`}
          />
        )}
        <span
          className="shrink-0 px-1 text-micro text-faint-foreground tabular-nums"
          aria-label={`${count} 个工作区`}
        >
          {count}
        </span>
        {touch && canToggle && (
          <ChevronRight
            aria-hidden="true"
            className={cn(
              'size-4 text-faint-foreground transition-transform duration-150',
              expanded && 'rotate-90',
            )}
          />
        )}
        {hasMenu && (
          <RowMenu label={`${section.name}的更多操作`} touch={touch}>
            {profileId && actions.onCreateWorkspace && (
              <DropdownMenuItem
                onClick={() => actions.onCreateWorkspace!(profileId)}
              >
                <FolderPlus />
                新建工作区
              </DropdownMenuItem>
            )}
            {profileId && actions.onOpenAgent && (
              <DropdownMenuItem onClick={() => actions.onOpenAgent!(profileId)}>
                <Bot />
                智能体设置
              </DropdownMenuItem>
            )}
            {canRebuild && (
              <>
                {hasAgentItems && <DropdownMenuSeparator />}
                <DropdownMenuItem
                  onClick={() =>
                    actions.onClearHistory(homeGroup!.jid, section.name)
                  }
                >
                  <RotateCcw />
                  重建工作区
                </DropdownMenuItem>
              </>
            )}
          </RowMenu>
        )}
      </div>
      <AnimatePresence initial={false}>
        {expanded && (
          <m.ul
            id={contentId}
            key="workspaces"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="overflow-hidden"
          >
            <HoldWorkspaceRows.Provider value={holdRows}>
              {fold.visible.map(renderWorkspace)}
            </HoldWorkspaceRows.Provider>
            {fold.collapsibleCount > 0 && (
              <AgentFoldToggle
                userId={userId}
                agentId={section.id}
                hiddenCount={fold.hiddenCount}
                touch={touch}
              />
            )}
          </m.ul>
        )}
      </AnimatePresence>
    </li>
  );
}

const WorkspaceRow = memo(function WorkspaceRow({
  group,
  label,
  subtitle,
  agentId,
  isHome,
  isHidden = false,
  showHiddenBadge = false,
  identity,
  depth = 0,
  variant,
  isActive,
  expanded,
  activeSessionId,
  onToggleExpanded,
  renderSessions,
  actions,
}: {
  group: GroupEntry;
  /** Shown instead of the workspace name (an agent's single workspace). */
  label?: string;
  /** Subtle secondary context (e.g. owning agent name in the hidden list). */
  subtitle?: string;
  /** Set when the row stands for a whole agent with one workspace. */
  agentId?: string;
  isHome: boolean;
  isHidden?: boolean;
  showHiddenBadge?: boolean;
  /** Agent avatar for rows named after their agent; others show a folder. */
  identity: AgentDisplayIdentity | null;
  depth?: number;
  variant: WorkspaceTreeVariant;
  isActive: boolean;
  expanded: boolean;
  activeSessionId: string | null;
  onToggleExpanded?: (group: GroupEntry, expanded: boolean) => void;
  renderSessions?: (
    group: GroupEntry,
    isCurrent: boolean,
    activeSessionId: string | null,
    depth: number,
  ) => ReactNode;
  actions: WorkspaceActions;
}) {
  const currentUser = useAuthStore((s) => s.user);
  const isRunning = useGroupsStore((s) =>
    isWorkspaceRunning(s.runnerStates, group.jid),
  );
  const unread = useChatStore((s) => s.unreadReplies[group.jid] ?? 0);
  const touch = variant === 'mobile';
  const nested = !!renderSessions && !touch;

  const displayName =
    label ?? workspaceDisplayName(group, isHome, currentUser?.username);
  const canModify = !!group.can_modify;
  const icon = identity ? (
    <AgentAvatar identity={identity} touch={touch} />
  ) : expanded ? (
    <FolderOpen className="size-4" />
  ) : (
    <Folder className="size-4" />
  );

  return (
    <li className="list-none" data-hc-agent-group={agentId}>
      <div
        data-active={isActive && !expanded ? true : undefined}
        data-hc-hidden-workspace={isHidden ? 'true' : undefined}
        className={cn(
          sidebarRowClass,
          'gap-1 pr-1 pl-0.5',
          isActive ? 'text-foreground' : 'text-sidebar-foreground/85',
          !!identity && 'font-medium',
          depth > 0 && !touch && 'pl-3.5',
          touch && 'h-11 pl-2 text-body-lg',
          // Workspaces under a multi-workspace agent sit under its avatar.
          depth > 0 && touch && 'pl-8',
        )}
      >
        <LeadingSlot
          icon={icon}
          chevron={nested}
          expanded={expanded}
          label={`${expanded ? '收起' : '展开'} ${displayName} 的会话`}
          onToggle={
            nested ? () => onToggleExpanded?.(group, !expanded) : undefined
          }
          touch={touch}
        />
        <button
          type="button"
          onClick={() => actions.onSelect(group)}
          aria-current={isActive ? 'page' : undefined}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left outline-none"
        >
          <span className="truncate">{displayName}</span>
          {subtitle && (
            <span className="max-w-[38%] shrink-0 truncate text-micro text-faint-foreground">
              · {subtitle}
            </span>
          )}
          {showHiddenBadge && (
            <Badge variant="neutral" className="h-4 px-1 text-micro">
              已隐藏
            </Badge>
          )}
          {group.pinned_at && !isHome && (
            <Pin
              className="size-3 shrink-0 text-faint-foreground"
              aria-label="已固定"
            />
          )}
        </button>
        {isRunning ? (
          <Spinner
            className="size-3 text-muted-foreground"
            aria-label="运行中"
          />
        ) : unread > 0 && !isActive ? (
          <span className="min-w-4 shrink-0 rounded-full bg-primary/12 px-1 text-center text-micro font-medium text-primary-text tabular-nums">
            {unread > 99 ? '99+' : unread}
          </span>
        ) : null}
        {isHidden && actions.onToggleHidden && (
          <RestoreWorkspaceButton
            jid={group.jid}
            displayName={displayName}
            onRestore={() => actions.onToggleHidden!(group, displayName)}
            touch={touch}
          />
        )}
        {nested && canModify && actions.onCreateSession && (
          <CreateSessionButton
            label={`${createSessionLabel(group)}（${displayName}）`}
            onCreate={() => actions.onCreateSession!(group)}
          />
        )}
        <WorkspaceRowMenu
          group={group}
          isHome={isHome}
          isHidden={isHidden}
          displayName={displayName}
          agentId={agentId}
          actions={actions}
          touch={touch}
        />
      </div>
      {nested && (
        <AnimatePresence initial={false}>
          {expanded && (
            <m.div
              key="sessions"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="overflow-hidden"
            >
              {renderSessions!(group, isActive, activeSessionId, depth)}
            </m.div>
          )}
        </AnimatePresence>
      )}
    </li>
  );
});

/** The home workspace shows a friendly default until the user renames it. */
export function workspaceDisplayName(
  group: GroupEntry,
  isHome: boolean,
  username: string | undefined,
): string {
  const isDefaultName =
    !group.name || group.name === 'Main' || group.name === `${username} Home`;
  return isHome && isDefaultName ? '我的工作区' : group.name;
}

/** Topic workspaces get their sessions from the channel; a session created
 *  here is an extra Web-only one, and the label says so. */
export function createSessionLabel(group: GroupEntry): string {
  const isTopicWorkspace =
    group.conversation_nav_mode === 'vertical_threads' ||
    group.conversation_source === 'native_thread' ||
    group.conversation_source === 'feishu_thread';
  return isTopicWorkspace ? '新建 Web 会话' : '新建会话';
}

/**
 * The ⋯ menu of a workspace row, or nothing when it would be empty. With
 * `withCreateSession` it starts with 新建会话 (phones have no hover "+").
 */
export function WorkspaceRowMenu({
  group,
  isHome,
  isHidden = false,
  displayName,
  agentId,
  actions,
  touch = false,
  withCreateSession = false,
}: {
  group: GroupEntry;
  isHome: boolean;
  isHidden?: boolean;
  displayName: string;
  /** Set when the row stands for a whole agent or one of its workspaces. */
  agentId?: string;
  actions: WorkspaceMenuActions;
  touch?: boolean;
  withCreateSession?: boolean;
}) {
  const canModify = !!group.can_modify;
  const canPin = !isHome && !!actions.onTogglePin;
  const canToggleHide = !isHome && !!actions.onToggleHidden;
  const hasWorkspaceItems = canPin || canModify || canToggleHide;
  const hasAgentItems =
    !!agentId && (!!actions.onCreateWorkspace || !!actions.onOpenAgent);
  const canCreateSession =
    withCreateSession && canModify && !!actions.onCreateSession;
  // Worktrees are a host feature, so only those who can run on the host see
  // the option; the dialog explains when this workspace cannot have one.
  const canHost = useAuthStore((s) => s.user?.role === 'admin');
  const canCreateWorktreeSession =
    canModify && canHost && !!actions.onCreateSession;
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  // Which item opened the dialog; kept while it closes.
  const [newSessionWorktree, setNewSessionWorktree] = useState(false);
  const newSessionMounted = useOpenedOnce(newSessionOpen);
  useHoldWorkspaceRows(newSessionOpen);
  const openNewSession = (worktree: boolean) => {
    setNewSessionWorktree(worktree);
    setNewSessionOpen(true);
  };
  // The row stands for its agent, so name the workspace in its actions.
  const noun = agentId ? '工作区' : '';
  if (!hasWorkspaceItems && !hasAgentItems) return null;
  const create: MenuAction[] = [];
  if (canCreateSession) {
    create.push({
      label: createSessionLabel(group),
      icon: Plus,
      onSelect: () => void actions.onCreateSession!(group),
    });
  }
  // The dialog: a name and a model for anyone who may add a session here.
  if (canModify && actions.onCreateSession) {
    create.push({
      label: `${createSessionLabel(group)}…`,
      icon: SlidersHorizontal,
      onSelect: () => openNewSession(false),
    });
  }
  if (canCreateWorktreeSession) {
    create.push({
      label: '新建独立 worktree 会话…',
      icon: GitBranch,
      onSelect: () => openNewSession(true),
    });
  }
  const organize: MenuAction[] = [];
  if (canPin) {
    organize.push({
      label: group.pinned_at ? '取消固定' : '固定',
      icon: Pin,
      onSelect: () => actions.onTogglePin!(group.jid),
    });
  }
  if (canModify && actions.onRename) {
    organize.push({
      label: `重命名${noun}`,
      icon: Pencil,
      onSelect: () => actions.onRename!(group.jid, group.name),
    });
  }
  if (canToggleHide) {
    organize.push({
      label: isHidden ? '恢复显示' : '在本机隐藏',
      icon: isHidden ? Eye : EyeOff,
      onSelect: () => actions.onToggleHidden!(group, displayName),
    });
  }
  const manage: MenuAction[] = [];
  if (canModify) {
    manage.push({
      label: '重建工作区',
      icon: RotateCcw,
      onSelect: () => actions.onClearHistory(group.jid, displayName),
    });
    if (!isHome && actions.onDelete) {
      manage.push({
        label: `删除${noun}`,
        icon: Trash2,
        destructive: true,
        onSelect: () => actions.onDelete!(group.jid, group.name),
      });
    }
  }
  const agent: MenuAction[] = [];
  if (hasAgentItems && actions.onCreateWorkspace) {
    agent.push({
      label: '新建工作区',
      icon: FolderPlus,
      onSelect: () => actions.onCreateWorkspace!(agentId!),
    });
  }
  if (hasAgentItems && actions.onOpenAgent) {
    agent.push({
      label: '智能体设置',
      icon: Bot,
      onSelect: () => actions.onOpenAgent!(agentId!),
    });
  }
  const groups = [create, organize, manage, agent];
  return (
    <>
      <RowMenu
        label={`${displayName}的更多操作`}
        touch={touch}
        groups={groups}
      />
      {newSessionMounted && (
        <NewSessionDialog
          open={newSessionOpen}
          groupJid={group.jid}
          offerWorktree={newSessionWorktree}
          onClose={() => setNewSessionOpen(false)}
          onCreate={(options) => actions.onCreateSession!(group, options)}
        />
      )}
    </>
  );
}

/** Hover-revealed icon buttons at the end of a row (+, delete and ⋯). */
export const rowIconButtonClass =
  'grid size-6 shrink-0 cursor-pointer place-items-center rounded text-muted-foreground outline-none transition-opacity hover:bg-surface-hover hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/40 aria-expanded:opacity-100 disabled:cursor-default';
export const revealOnRowHover =
  'pointer-fine:opacity-0 pointer-fine:group-hover/sidebar-row:opacity-100';

/** "+" at the end of a workspace row: a new session, opened right away. */
function CreateSessionButton({
  label,
  onCreate,
}: {
  label: string;
  onCreate: () => Promise<unknown>;
}) {
  const [pending, setPending] = useState(false);
  return (
    <button
      type="button"
      aria-label={label}
      aria-busy={pending || undefined}
      disabled={pending}
      onClick={async (event) => {
        event.stopPropagation();
        setPending(true);
        try {
          await onCreate();
        } finally {
          setPending(false);
        }
      }}
      className={cn(rowIconButtonClass, !pending && revealOnRowHover)}
    >
      {pending ? <Spinner className="size-3.5" /> : <Plus className="size-4" />}
    </button>
  );
}

/** Menu actions as dropdown items, groups split by a separator. */
export function MenuActionItems({ groups }: { groups: MenuAction[][] }) {
  return groups
    .filter((items) => items.length > 0)
    .map((items, index) => (
      <Fragment key={items[0].label}>
        {index > 0 && <DropdownMenuSeparator />}
        {items.map(({ label, icon: Icon, onSelect, disabled, destructive }) => (
          <DropdownMenuItem
            key={label}
            disabled={disabled}
            variant={destructive ? 'destructive' : 'default'}
            onSelect={onSelect}
          >
            {Icon && <Icon />}
            {label}
          </DropdownMenuItem>
        ))}
      </Fragment>
    ));
}

/**
 * Hover-revealed "more" menu; always visible on touch screens.
 *
 * The Radix menu mounts on first use. Every mounted menu root adds document
 * listeners that run on each keystroke anywhere in the app, and a long tree
 * holds one per row: with ~4,000 rows each key press in the composer cost
 * ~200ms at 4x CPU throttle. Until then a plain button stands in, opening the
 * menu from the mouse or keyboard the way the Radix trigger does, and from a
 * finger on click, so a scroll that starts on it never opens it.
 *
 * Its items are `groups` (or dropdown items as `children`). On a phone,
 * `groups` open as a bottom action sheet instead of an anchored menu. `open`
 * and `onOpenChange` let the row open it too (a long press).
 */
export function RowMenu({
  label,
  touch = false,
  groups,
  open: openProp,
  onOpenChange,
  children,
}: {
  label: string;
  touch?: boolean;
  groups?: MenuAction[][];
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
}) {
  const [mountedState, setMounted] = useState(false);
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };
  // Radix notices keyboard use through a document listener that only exists
  // once the menu is mounted, so on the first keyboard open it focused the
  // menu itself instead of its first item. The mounted menu moves focus on.
  const openedByKeyboardRef = useRef(false);
  const pointerTypeRef = useRef('');
  // Touch rows get a 44px target around the 36px button.
  const className = cn(
    rowIconButtonClass,
    touch
      ? "relative size-9 before:absolute before:-inset-1 before:content-['']"
      : revealOnRowHover,
  );
  const icon = <MoreHorizontal className="size-4" />;

  if (mountedState || open) {
    return (
      <MountedRowMenu
        label={label}
        className={className}
        icon={icon}
        groups={groups}
        open={open}
        onOpenChange={setOpen}
        openedByKeyboardRef={openedByKeyboardRef}
      >
        {children}
      </MountedRowMenu>
    );
  }

  const openMenu = (byKeyboard: boolean) => {
    openedByKeyboardRef.current = byKeyboard;
    setMounted(true);
    setOpen(true);
  };
  return (
    <button
      type="button"
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={false}
      onClick={(event) => {
        event.stopPropagation();
        // A mouse opened it on pointerdown already.
        if (pointerTypeRef.current !== 'mouse') openMenu(false);
      }}
      onPointerDown={(event) => {
        pointerTypeRef.current = event.pointerType;
        if (event.pointerType !== 'mouse') return;
        if (event.button !== 0 || event.ctrlKey) return;
        event.preventDefault();
        openMenu(false);
      }}
      onKeyDown={(event) => {
        if (['Enter', ' ', 'ArrowDown'].includes(event.key)) {
          event.preventDefault();
          openMenu(true);
        }
      }}
      className={className}
    >
      {icon}
    </button>
  );
}

/**
 * RowMenu once used: a dropdown, or with `groups` on a phone a bottom action
 * sheet. Only mounted menus ask whether this is a phone, so a long tree's
 * rows add no media-query listeners.
 */
function MountedRowMenu({
  label,
  className,
  icon,
  groups,
  open,
  onOpenChange,
  openedByKeyboardRef,
  children,
}: {
  label: string;
  className: string;
  icon: ReactNode;
  groups?: MenuAction[][];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  openedByKeyboardRef: React.RefObject<boolean>;
  children?: ReactNode;
}) {
  const isPhone = useIsPhone();
  useHoldWorkspaceRows(open);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!content || !openedByKeyboardRef.current) return;
    openedByKeyboardRef.current = false;
    content
      .querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled])')
      ?.focus({ preventScroll: true });
  }, [content, openedByKeyboardRef]);
  const trigger = (
    <button
      type="button"
      onClick={(event) => event.stopPropagation()}
      aria-label={label}
      className={className}
    >
      {icon}
    </button>
  );
  if (groups && isPhone) {
    return (
      <ActionSheet
        open={open}
        onOpenChange={onOpenChange}
        title={label}
        groups={groups}
        trigger={trigger}
      />
    );
  }
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent ref={setContent} align="end" className="w-40">
        {groups ? <MenuActionItems groups={groups} /> : children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
