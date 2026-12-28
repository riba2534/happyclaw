import {
  createContext,
  memo,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useNavigate } from 'react-router-dom';
import { AnimatePresence, m } from 'motion/react';
import {
  ChevronRight,
  Folder,
  Link2,
  Pin,
  SlidersHorizontal,
  Timer,
} from 'lucide-react';
import { IconButton } from '../../common/IconButton';
import { SearchInput } from '../../common/SearchInput';
import {
  WORKSPACE_FOLD_LIMIT,
  setAgentGroupExpandedAll,
  sliceFoldableWorkspaces,
  useExpandedAgentGroups,
  useWorkspaceFilter,
} from '../../../lib/sidebar-workspace-fold';
import { useNewConversation } from '../../../hooks/useNewConversation';
import type { NewSessionOptions } from '../../../hooks/useSessionActions';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { TeamSessionTag } from '../../team/TeamSessionTag';
import { isTeamSession } from '../../../lib/team-mode';
import { useChatStore } from '../../../stores/chat';
import { useAuthStore } from '../../../stores/auth';
import { isWorkspaceRunning, useGroupsStore } from '../../../stores/groups';
import { useShellStore } from '../../../stores/shell';
import { useStableCallback } from '../../../hooks/useStableCallback';
import {
  openWorkspaceSession,
  type NavigateToPath,
} from '../../../lib/chat-navigation';
import {
  formatSessionTime,
  messagePreview,
  sessionActivityAt,
  sessionDisplayName,
  sessionListItems,
  visibleSessionItems,
  type AutomationSessionGroup,
} from '../../../lib/session-presentation';
import type { Automation } from '../../../lib/automation';
import {
  AutomationMenuItems,
  BoundAutomationMark,
  UnreadDot,
  useAutomationGroup,
  useBoundAutomations,
} from '../../automations/AutomationSessionBits';
import {
  type AgentWorkspaceSection,
  getAgentNavigationTargets,
} from '../../../utils/agent-product';
import type { AgentDisplayIdentity } from '../../../utils/agent-identity';
import type { AgentInfo, SessionWorktreeInfo } from '../../../types';
import { WorktreeBranchTag } from '../../chat/WorktreeBranchTag';
import { lazyImBindingDialog } from '../../common/lazy-dialogs';
import { useLongPress } from '../../../hooks/useLongPress';
import type { MenuAction } from '../../common/ResponsiveMenu';
import type { GroupEntry } from '../../../utils/group-utils';
import {
  AgentAvatar,
  AgentFoldToggle,
  WorkspaceFilterEmpty,
  useFilteredWorkspaces,
  RowMenu,
  WorkspaceRowMenu,
  profileIdOf,
  sectionIdentity,
  workspaceDisplayName,
  type WorkspaceMenuActions,
} from './WorkspaceTree';
import {
  RenameSessionDialog,
  useSessionRowActions,
  useWorkspaceSessions,
  WorkItemsGroupRow,
} from './workspace-sessions';

const ImBindingDialog = lazyImBindingDialog.Component;

/** Sessions shown under a workspace before 显示更多, as in cindy's projects. */
const INITIAL_VISIBLE = 5;
const NO_AUTOMATIONS: Automation[] = [];

/** One workspace header of the list, with what it shows and acts on. */
interface WorkspaceEntry {
  group: GroupEntry;
  label: string;
  /** The agent, shown after the name of one of its several workspaces. */
  agentName?: string;
  identity: AgentDisplayIdentity | null;
  agentId?: string;
  isHome: boolean;
}

type ListEntry =
  | WorkspaceEntry
  | { section: AgentWorkspaceSection; hiddenCount: number };

/** The list creates sessions itself; the page supplies the rest. */
export type PhoneWorkspaceActions = Omit<
  WorkspaceMenuActions,
  'onCreateSession'
>;

interface PhoneWorkspaceListProps {
  primary: AgentWorkspaceSection | null;
  custom: AgentWorkspaceSection[];
  actions: PhoneWorkspaceActions;
  /** Hidden under an open conversation: skip per-update work. */
  paused?: boolean;
}

const ListPausedContext = createContext(false);

/**
 * The phone home, after cindy's mobile list: one level where each workspace
 * header (collapsible, remembered like the desktop tree's) has its
 * conversations directly under it. Pinned workspaces come first, then the
 * primary agent's, then custom agents'. Workspace and session actions live
 * in each row's ⋯ menu.
 */
export function PhoneWorkspaceList({
  primary,
  custom,
  actions,
  paused = false,
}: PhoneWorkspaceListProps) {
  const navigate = useNavigate();
  const appearance = useAuthStore((s) => s.appearance);
  const username = useAuthStore((s) => s.user?.username);
  // Workspaces are open unless collapsed, and the choice is kept with the
  // desktop tree's.
  const expandedWorkspaces = useShellStore((s) => s.expandedWorkspaces);
  const setWorkspaceExpanded = useShellStore((s) => s.setWorkspaceExpanded);
  const revealWorkspace = useShellStore((s) => s.revealWorkspace);
  const { startNewConversation } = useNewConversation();

  const userId = useAuthStore((s) => s.user?.id);
  const totalWorkspaces = custom.reduce(
    (count, section) => count + section.items.length,
    primary?.items.length ?? 0,
  );
  const {
    filterButtonRef,
    onFilterKeyDown,
    filterQuery,
    setFilterQuery,
    filterManuallyOpen,
    setFilterManuallyOpen,
    showSearchBar,
    resetSearch,
  } = useWorkspaceFilter(userId, totalWorkspaces);
  const { primaryRows, customRows, isSearching } = useFilteredWorkspaces(
    primary,
    custom,
    filterQuery,
  );
  const expandedAgentGroups = useExpandedAgentGroups(userId);
  const currentGroupJid = useChatStore((s) => s.currentGroup);
  const runnerStates = useGroupsStore((s) => s.runnerStates);
  const unreadReplies = useChatStore((s) => s.unreadReplies);

  // Keep row props stable when only activity or fold preferences change.
  const entries = useMemo(() => {
    const byJid = new Map<string, WorkspaceEntry>();
    if (primary) {
      const identity = sectionIdentity(primary, appearance, true);
      for (const group of primaryRows) {
        const isHome = !!group.is_my_home;
        byJid.set(group.jid, {
          group,
          label: workspaceDisplayName(group, isHome, username),
          identity: isHome ? identity : null,
          isHome,
        });
      }
    }
    for (const { section, matchedItems } of customRows) {
      const identity = sectionIdentity(section, appearance, false);
      const single = section.items.length === 1;
      for (const group of matchedItems) {
        byJid.set(group.jid, {
          group,
          label: single ? section.name : group.name,
          agentName: single ? undefined : section.name,
          identity,
          agentId: profileIdOf(section),
          isHome: !!group.is_my_home,
        });
      }
    }
    return byJid;
  }, [primary, primaryRows, customRows, appearance, username]);

  const sections = useMemo(() => {
    const pinned: ListEntry[] = [];
    const primaryEntries: ListEntry[] = [];
    const customEntries: ListEntry[] = [];
    const add = (rows: ListEntry[], group: GroupEntry) =>
      (group.pinned_at && !group.is_my_home ? pinned : rows).push(
        entries.get(group.jid)!,
      );
    for (const group of primaryRows) add(primaryEntries, group);
    for (const { section, matchedItems } of customRows) {
      const { directGroup, workspaces } = getAgentNavigationTargets({
        ...section,
        items: matchedItems,
      });
      if (directGroup?.is_my_home) add(customEntries, directGroup);
      const slice = sliceFoldableWorkspaces(workspaces, {
        currentGroupJid,
        isRunning: (jid) => isWorkspaceRunning(runnerStates, jid),
        getUnread: (jid) => unreadReplies[jid] ?? 0,
        expandedAll: expandedAgentGroups.has(section.id),
        isSearching,
      });
      for (const group of slice.visible) add(customEntries, group);
      if (slice.collapsibleCount > 0) {
        customEntries.push({ section, hiddenCount: slice.hiddenCount });
      }
    }
    return [
      { title: '已固定', entries: pinned },
      { title: '主智能体', entries: primaryEntries },
      { title: '自定义智能体', entries: customEntries },
    ].filter((section) => section.entries.length > 0);
  }, [
    primaryRows,
    customRows,
    entries,
    currentGroupJid,
    runnerStates,
    unreadReplies,
    expandedAgentGroups,
    isSearching,
  ]);

  // `?sessions=1` or a new workspace: open it and bring it into view, once
  // per request. Going back to the list asks for nothing, so the list stays
  // where the user left it.
  const listRef = useRef<HTMLDivElement>(null);
  const reveal = useShellStore((s) => s.phoneHomeReveal);
  const clearReveal = useShellStore((s) => s.clearPhoneHomeReveal);
  useEffect(() => {
    if (!reveal) return;
    const owner =
      custom.find((section) =>
        section.items.some((group) => group.folder === reveal.folder),
      ) ?? primary;
    const group = owner?.items.find((item) => item.folder === reveal.folder);
    // A new workspace may not be listed yet: wait for it.
    if (!owner || !group) return;
    const visible = sections.some((section) =>
      section.entries.some(
        (entry) => 'group' in entry && entry.group.jid === group.jid,
      ),
    );
    // Retry after the target has mounted, then consume the request and scroll.
    if (!visible) {
      if (isSearching) resetSearch();
      else if (userId) setAgentGroupExpandedAll(userId, owner.id, true);
      return;
    }
    clearReveal();
    revealWorkspace(group.jid);
    // Not cancelled with the effect: clearing the request re-runs it.
    requestAnimationFrame(() =>
      listRef.current
        ?.querySelector(`[data-phone-workspace="${CSS.escape(reveal.folder)}"]`)
        ?.scrollIntoView({ block: 'start' }),
    );
  }, [
    reveal,
    primary,
    custom,
    sections,
    isSearching,
    resetSearch,
    userId,
    clearReveal,
    revealWorkspace,
  ]);

  const navigateTo = useStableCallback((to: string) => navigate(to));
  const toggleExpanded = useStableCallback((jid: string, expanded: boolean) =>
    setWorkspaceExpanded(jid, expanded),
  );
  const createWorkspaceSession = useStableCallback(
    (group: GroupEntry, options?: NewSessionOptions) =>
      startNewConversation({ target: { jid: group.jid }, create: options }),
  );
  const menuActions = useMemo<WorkspaceMenuActions>(
    () => ({ ...actions, onCreateSession: createWorkspaceSession }),
    [actions, createWorkspaceSession],
  );

  return (
    <ListPausedContext.Provider value={paused}>
      <div ref={listRef} data-hc-phone-workspace-list>
        {showSearchBar && totalWorkspaces > 0 && (
          <div
            data-hc-phone-workspace-search
            className="flex items-center gap-2 px-4 pt-3 pb-1"
            onKeyDown={onFilterKeyDown}
          >
            <SearchInput
              key={userId}
              value={filterQuery}
              onChange={setFilterQuery}
              placeholder="筛选工作区…"
              ariaLabel="筛选工作区"
              debounce={0}
              autoFocus={filterManuallyOpen}
              className="min-w-0 flex-1"
            />
            {filterManuallyOpen && totalWorkspaces <= WORKSPACE_FOLD_LIMIT && (
              <button
                type="button"
                onClick={resetSearch}
                className="flex h-11 shrink-0 cursor-pointer items-center px-1 text-body text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                取消
              </button>
            )}
          </div>
        )}
        {isSearching && sections.length === 0 && (
          <WorkspaceFilterEmpty onReset={resetSearch} />
        )}
        {sections.map((section, index) => (
          <section key={section.title} aria-label={section.title}>
            <div className="flex items-center justify-between px-4 pt-4 pb-1">
              <h2 className="text-label font-medium text-faint-foreground">
                {section.title}
              </h2>
              {index === 0 && !showSearchBar && totalWorkspaces > 1 && (
                <IconButton
                  ref={filterButtonRef}
                  label="筛选工作区"
                  icon={<SlidersHorizontal />}
                  size="icon-xs"
                  onClick={() => setFilterManuallyOpen(true)}
                  className="-my-0.5 text-muted-foreground"
                />
              )}
            </div>
            <ul>
              {section.entries.map((entry) =>
                'section' in entry ? (
                  <AgentFoldToggle
                    key={`fold:${entry.section.id}`}
                    userId={userId}
                    agentId={entry.section.id}
                    agentName={
                      custom.length > 1 ? entry.section.name : undefined
                    }
                    hiddenCount={entry.hiddenCount}
                    touch
                  />
                ) : (
                  <WorkspaceBlock
                    key={entry.group.jid}
                    entry={entry}
                    expanded={expandedWorkspaces[entry.group.jid] !== false}
                    onExpandedChange={toggleExpanded}
                    menuActions={menuActions}
                    navigate={navigateTo}
                  />
                ),
              )}
            </ul>
          </section>
        ))}
      </div>
    </ListPausedContext.Provider>
  );
}

const WorkspaceBlock = memo(function WorkspaceBlock({
  entry,
  expanded,
  onExpandedChange,
  menuActions,
  navigate,
}: {
  entry: WorkspaceEntry;
  expanded: boolean;
  onExpandedChange: (jid: string, expanded: boolean) => void;
  menuActions: WorkspaceMenuActions;
  navigate: NavigateToPath;
}) {
  const { group, label, agentName, identity, agentId, isHome } = entry;
  const contentId = useId();
  const isRunning = useGroupsStore((s) =>
    isWorkspaceRunning(s.runnerStates, group.jid),
  );
  // Unread replies are counted per workspace, not per session.
  const unread = useChatStore((s) => s.unreadReplies[group.jid] ?? 0);

  return (
    <li className="scroll-mt-14 list-none" data-phone-workspace={group.folder}>
      <div className="flex h-14 items-center gap-1 pr-2 pl-4">
        <button
          type="button"
          onClick={() => onExpandedChange(group.jid, !expanded)}
          aria-expanded={expanded}
          aria-controls={contentId}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {identity ? (
            <AgentAvatar identity={identity} touch />
          ) : (
            <span
              aria-hidden="true"
              className="grid size-6 shrink-0 place-items-center text-faint-foreground"
            >
              <Folder className="size-5" />
            </span>
          )}
          <span className="truncate text-base leading-7 font-medium text-foreground">
            {label}
          </span>
          {agentName && (
            <span className="max-w-[40%] shrink-0 truncate text-label text-faint-foreground">
              {agentName}
            </span>
          )}
          {group.pinned_at && !isHome && (
            <Pin
              className="size-3.5 shrink-0 text-faint-foreground"
              aria-label="已固定"
            />
          )}
          <ChevronRight
            aria-hidden="true"
            className={cn(
              'size-4 shrink-0 text-faint-foreground transition-transform duration-150 motion-reduce:transition-none',
              expanded && 'rotate-90',
            )}
          />
        </button>
        {isRunning ? (
          <Spinner
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-label="运行中"
          />
        ) : (
          unread > 0 && (
            <span
              role="img"
              aria-label={`${unread} 条未读回复`}
              className="size-2 shrink-0 rounded-full bg-primary"
            />
          )
        )}
        <WorkspaceRowMenu
          group={group}
          isHome={isHome}
          displayName={label}
          agentId={agentId}
          actions={menuActions}
          touch
          withCreateSession
        />
      </div>
      <AnimatePresence initial={false}>
        {expanded && (
          <m.div
            id={contentId}
            key="sessions"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="overflow-hidden"
          >
            <WorkspaceSessions group={group} navigate={navigate} />
          </m.div>
        )}
      </AnimatePresence>
    </li>
  );
});

/** The sessions of an open workspace, in list order. */
function WorkspaceSessions({
  group,
  navigate,
}: {
  group: GroupEntry;
  navigate: NavigateToPath;
}) {
  const { containerRef, sessions } = useWorkspaceSessions<HTMLUListElement>(
    group.jid,
    { paused: useContext(ListPausedContext) },
  );
  const boundTo = useBoundAutomations(group.jid);
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE);
  const [renameTarget, setRenameTarget] = useState<AgentInfo | null>(null);
  // The session whose binding dialog is open.
  const [bindingTarget, setBindingTarget] = useState<AgentInfo | null>(null);

  const items = useMemo(() => sessionListItems(sessions), [sessions]);
  // The list stays mounted behind the conversation. A worker opened from
  // search or a direct link should be visible when returning to the list.
  const selectedId = useChatStore((s) =>
    s.currentGroup === group.jid ? (s.activeAgentTab[group.jid] ?? null) : null,
  );
  const visible = visibleSessionItems(items, visibleCount, selectedId);
  const hidden = items.length - visible.length;
  const open = (sessionId: string) =>
    openWorkspaceSession(navigate, group, sessionId);
  const menuFor = useSessionRowActions(group, {
    onBind: setBindingTarget,
    onRename: setRenameTarget,
  });
  const renderSession = (session: AgentInfo) => {
    const running = session.status === 'running';
    return (
      <PhoneSessionRow
        key={session.id}
        title={sessionDisplayName(session)}
        preview={
          running ? '正在生成回复' : messagePreview(session) || '暂无消息'
        }
        time={formatSessionTime(sessionActivityAt(session))}
        busy={
          session.title_generating
            ? '正在生成标题'
            : running
              ? '正在生成回复'
              : undefined
        }
        pinned={!!session.pinned_at}
        linked={(session.linked_im_groups?.length ?? 0) > 0}
        worktree={session.worktree}
        automations={boundTo(session)}
        tag={
          isTeamSession(session) && (
            <TeamSessionTag workspaceJid={group.jid} session={session} />
          )
        }
        onOpen={() => open(session.id)}
        menu={menuFor(session)}
      />
    );
  };

  return (
    <ul ref={containerRef}>
      {visible.map((item) =>
        item.kind === 'work_items' ? (
          <WorkItemsGroupRow
            key="work_items"
            phone
            sessions={item.group.sessions}
            activeSessionId={selectedId}
            renderSession={renderSession}
          />
        ) : item.kind === 'automation' ? (
          <PhoneAutomationGroup
            key={`automation:${item.group.automationId}`}
            group={item.group}
            navigate={navigate}
          >
            {item.group.sessions.map(renderSession)}
          </PhoneAutomationGroup>
        ) : (
          renderSession(item.session)
        ),
      )}
      {sessions.length === 0 && (
        <li className="flex h-12 list-none items-center pl-13 text-body-lg text-faint-foreground">
          暂无会话
        </li>
      )}
      {hidden > 0 && (
        <li className="list-none">
          <button
            type="button"
            onClick={() => setVisibleCount((n) => n + 20)}
            className="flex h-12 w-full cursor-pointer items-center pl-13 text-body-lg text-muted-foreground outline-none active:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            显示更多（{hidden}）
          </button>
        </li>
      )}
      <RenameSessionDialog
        groupJid={group.jid}
        session={renameTarget}
        onClose={() => setRenameTarget(null)}
      />
      {bindingTarget && (
        <ImBindingDialog
          open
          groupJid={group.jid}
          agentId={bindingTarget.id}
          agent={bindingTarget}
          onClose={() => setBindingTarget(null)}
        />
      )}
    </ul>
  );
}

/**
 * A 78px conversation row: title (18/28) with the time at the top right,
 * a one-line preview (15/26) under it, and the ⋯ menu at the end of the
 * preview line. The whole row opens the conversation; holding it opens the
 * same menu.
 */
function PhoneSessionRow({
  title,
  preview,
  time,
  busy,
  pinned = false,
  linked = false,
  worktree,
  automations = NO_AUTOMATIONS,
  tag,
  onOpen,
  menu,
}: {
  title: string;
  preview: string;
  time: string;
  /** Shown as a spinner in place of the time while the session works. */
  busy?: string;
  pinned?: boolean;
  linked?: boolean;
  worktree?: SessionWorktreeInfo | null;
  /** Automations bound to this session, shown as a timer mark. */
  automations?: Automation[];
  /** Team mode's 团队路由 / #N 工作项 tag. */
  tag?: React.ReactNode;
  onOpen: () => void;
  menu?: MenuAction[][];
}) {
  const previewId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  // Fetched as the menu opens, so 会话绑定 opens its dialog in the same tap
  // that closes the sheet: one hands its history entry to the other.
  const openMenu = (open: boolean) => {
    if (open) void lazyImBindingDialog.preload();
    setMenuOpen(open);
  };
  const longPress = useLongPress(() => openMenu(true));
  return (
    // Indented to the workspace name, so the row reads as part of it.
    <li
      className="relative list-none pl-13 active:bg-surface-hover"
      {...(menu ? longPress : {})}
    >
      <div className="grid h-[78px] grid-cols-[minmax(0,1fr)_auto] grid-rows-[28px_26px] content-center items-center gap-x-2 border-b border-surface-border pr-2">
        <span className="flex min-w-0 items-center gap-1.5">
          {/* The button's box covers the row, so tapping anywhere opens it;
              only the menu sits above. */}
          <button
            type="button"
            onClick={onOpen}
            aria-describedby={previewId}
            className="min-w-0 cursor-pointer truncate text-left text-lg font-medium text-foreground outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring/40 focus-visible:after:ring-inset"
          >
            {title}
          </button>
          {pinned && (
            <Pin
              className="size-3.5 shrink-0 text-faint-foreground"
              aria-label="已置顶"
            />
          )}
          {worktree && (
            <WorktreeBranchTag
              worktree={worktree}
              compact
              className="max-w-28"
            />
          )}
          {linked && (
            <Link2
              className="size-3.5 shrink-0 text-faint-foreground"
              aria-label="已绑定消息渠道"
            />
          )}
          {tag}
          <BoundAutomationMark
            automations={automations}
            className="[&_svg]:size-3.5"
          />
        </span>
        {busy ? (
          <Spinner
            className="mr-1 size-3.5 justify-self-end text-muted-foreground"
            aria-label={busy}
          />
        ) : (
          <span className="mr-1 justify-self-end text-label text-faint-foreground tabular-nums">
            {time}
          </span>
        )}
        <span
          id={previewId}
          className="truncate text-body-lg text-muted-foreground"
        >
          {preview}
        </span>
        <span className="relative z-10 -my-2 justify-self-end">
          {menu && (
            <RowMenu
              label={`${title}的更多操作`}
              touch
              groups={menu}
              open={menuOpen}
              onOpenChange={openMenu}
            />
          )}
        </span>
      </div>
    </li>
  );
}

/** One automation's sessions under a collapsible row (collapsed by default). */
function PhoneAutomationGroup({
  group,
  navigate,
  children,
}: {
  group: AutomationSessionGroup;
  navigate: NavigateToPath;
  children: ReactNode;
}) {
  const contentId = useId();
  const { automation, name, running, expanded, toggle } =
    useAutomationGroup(group);
  return (
    <li className="list-none">
      <div className="flex h-14 items-center gap-2 border-b border-surface-border pr-2 pl-13">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={toggle}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <Timer
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground"
          />
          <span className="truncate text-body-lg font-medium text-foreground">
            {name}
          </span>
          <span className="shrink-0 text-label text-faint-foreground tabular-nums">
            {group.sessions.length}
          </span>
          <ChevronRight
            aria-hidden="true"
            className={cn(
              'size-4 shrink-0 text-faint-foreground transition-transform duration-150 motion-reduce:transition-none',
              expanded && 'rotate-90',
            )}
          />
        </button>
        {running ? (
          <Spinner
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-label="自动化运行中"
          />
        ) : (
          automation && <UnreadDot automation={automation} className="size-2" />
        )}
        {automation && (
          <RowMenu label={`${name}的更多操作`} touch>
            <AutomationMenuItems automation={automation} navigate={navigate} />
          </RowMenu>
        )}
      </div>
      {expanded && (
        <ul id={contentId} className="pl-4">
          {children}
        </ul>
      )}
    </li>
  );
}
