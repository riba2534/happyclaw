import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  ChevronsUpDown,
  PanelLeft,
  Plus,
  Search,
  SlidersHorizontal,
  SquarePen,
} from 'lucide-react';
import { useChatStore } from '../../stores/chat';
import { useAuthStore, useIsGuest } from '../../stores/auth';
import { useBillingStore } from '../../stores/billing';
import { useShellStore } from '../../stores/shell';
import { useClearWorkspace } from '../../hooks/useClearWorkspace';
import { useDeleteWorkspace } from '../../hooks/useDeleteWorkspace';
import { useNewConversation } from '../../hooks/useNewConversation';
import type { NewSessionOptions } from '../../hooks/useSessionActions';
import { useWorkspaceTree } from '../../hooks/useWorkspaceTree';
import { useStableCallback } from '../../hooks/useStableCallback';
import { ConfirmDialog } from '@/components/common';
import { EmojiAvatar } from '../common/EmojiAvatar';
import { SearchInput } from '../common/SearchInput';
import { useWorkspaceFilter } from '../../lib/sidebar-workspace-fold';
import { IconButton } from '../common/IconButton';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { AccountMenuItems, GuestBadge } from './AccountMenu';
import { DeleteWorkspaceDialog } from '../chat/DeleteWorkspaceDialog';
import { RenameDialog } from '../chat/RenameDialog';
import {
  lazyBugReportDialog,
  lazyCreateContainerDialog,
} from '../common/lazy-dialogs';
import { preloadWhenIdle, useOpenedOnce } from '../../lib/preloaded-component';
import { SkeletonCardList } from '@/components/common/Skeletons';
import { cn } from '@/lib/utils';
import { SHORTCUTS } from '@/lib/shortcuts';
import { enterWorkspace } from '../../lib/chat-navigation';
import { filterNavItems } from './nav-items';
import { withBasePath } from '../../utils/url';
import { SidebarItem } from './sidebar/SidebarItem';
import { WorkspaceTree } from './sidebar/WorkspaceTree';
import { SessionTreeList } from './sidebar/SessionTreeList';
import { SidebarResizeHandle } from './sidebar/SidebarResizeHandle';
import type { GroupEntry } from '../../utils/group-utils';

const BugReportDialog = lazyBugReportDialog.Component;

/**
 * Desktop app sidebar: brand/account menu, primary actions, page navigation
 * and the workspace → session tree. Collapses to an icon rail (⌘B) and can be
 * resized by dragging its edge.
 */
export function UnifiedSidebar() {
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const asideRef = useRef<HTMLElement>(null);

  const user = useAuthStore((s) => s.user);
  const isGuest = useIsGuest();
  const appearance = useAuthStore((s) => s.appearance);
  const billingEnabled = useBillingStore((s) => s.billingEnabled);
  const width = useShellStore((s) => s.sidebarWidth);
  const collapsed = useShellStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useShellStore((s) => s.toggleSidebar);
  const expandedWorkspaces = useShellStore((s) => s.expandedWorkspaces);
  const setWorkspaceExpanded = useShellStore((s) => s.setWorkspaceExpanded);
  const revealWorkspace = useShellStore((s) => s.revealWorkspace);
  // The dialog itself lives in AppLayout, so phones and the palette reach it.
  const setCreateOpen = useShellStore((s) => s.setCreateWorkspaceOpen);
  const setPaletteOpen = useShellStore((s) => s.setPaletteOpen);
  useEffect(
    () =>
      preloadWhenIdle(
        lazyCreateContainerDialog.preload,
        lazyBugReportDialog.preload,
      ),
    [],
  );
  const { startNewConversation, creatingSession } = useNewConversation();
  const [showBugReport, setShowBugReport] = useState(false);
  const bugReportMounted = useOpenedOnce(showBugReport);
  const [renameState, setRenameState] = useState({
    open: false,
    jid: '',
    name: '',
  });

  const appName = appearance?.appName || 'HappyClaw';
  const userInitial = (user?.display_name ||
    user?.username ||
    '?')[0].toUpperCase();
  const navItems = useMemo(
    () => filterNavItems(billingEnabled, isGuest),
    [billingEnabled, isGuest],
  );

  // 窄 selector：整 store 订阅会让侧边栏跟着流式输出每帧重渲染。
  const currentGroup = useChatStore((s) => s.currentGroup);
  const loading = useChatStore((s) => s.loading);
  const togglePin = useChatStore((s) => s.togglePin);
  const { allGroups, agentSections, agentPartitions } = useWorkspaceTree();
  const {
    filterButtonRef,
    onFilterKeyDown,
    filterQuery,
    setFilterQuery,
    filterManuallyOpen,
    setFilterManuallyOpen,
    showSearchBar,
    resetSearch,
  } = useWorkspaceFilter(user?.id, allGroups.length);
  const {
    clearState,
    clearMessage,
    clearLoading,
    openClear,
    closeClear,
    handleClearConfirm,
  } = useClearWorkspace();
  const {
    deleteState,
    deleteLoading,
    openDelete,
    closeDelete,
    handleDeleteConfirm,
  } = useDeleteWorkspace({
    onDeleted: () => {
      const nextJid = useChatStore.getState().currentGroup;
      const nextFolder = nextJid
        ? useChatStore.getState().groups[nextJid]?.folder
        : null;
      navigate(nextFolder ? `/chat/${nextFolder}` : '/chat');
    },
  });

  const isChatRoute = location.pathname.startsWith('/chat');
  const activeSessionId = isChatRoute ? searchParams.get('agent') : null;
  const currentGroupJid = isChatRoute ? currentGroup : null;

  // The tree and its rows are memoized; hand them stable callbacks. Opening
  // a workspace expands it because it becomes current, without persisting.
  const selectWorkspace = useStableCallback((group: GroupEntry) =>
    enterWorkspace(navigate, group),
  );
  const isExpanded = useCallback(
    (group: GroupEntry) =>
      expandedWorkspaces[group.jid] ?? group.jid === currentGroupJid,
    [expandedWorkspaces, currentGroupJid],
  );
  const renameWorkspace = useStableCallback((jid: string, name: string) =>
    setRenameState({ open: true, jid, name }),
  );
  const clearWorkspace = useStableCallback(openClear);
  const deleteWorkspace = useStableCallback(openDelete);
  const pinWorkspace = useStableCallback((jid: string) => togglePin(jid));
  const toggleExpanded = useStableCallback(
    (group: GroupEntry, expanded: boolean) =>
      setWorkspaceExpanded(group.jid, expanded),
  );
  const navigateTo = useStableCallback((to: string) => navigate(to));
  // "+" on a workspace row: a new conversation there (or the blank one it
  // already has); the new-session dialog (新建会话…, 新建独立 worktree 会话…)
  // always creates one.
  const createWorkspaceSession = useStableCallback(
    async (group: GroupEntry, options?: NewSessionOptions) => {
      revealWorkspace(group.jid);
      return startNewConversation({
        target: { jid: group.jid },
        create: options,
      });
    },
  );
  const createAgentWorkspace = useStableCallback((agentId: string) =>
    setCreateOpen(true, agentId),
  );
  const openAgent = useStableCallback((agentId: string) =>
    navigate(`/agent-profiles?agent=${encodeURIComponent(agentId)}`),
  );
  // Called while the tree renders, so it must not read state through a
  // ref: the row passes in whether it is current.
  const renderSessions = useCallback(
    (
      group: GroupEntry,
      isCurrent: boolean,
      sessionId: string | null,
      depth: number,
    ) => (
      <SessionTreeList
        group={group}
        isCurrent={isCurrent}
        activeSessionId={sessionId}
        depth={depth}
        navigate={navigateTo}
      />
    ),
    [navigateTo],
  );

  return (
    <>
      <nav
        ref={asideRef}
        aria-label="主导航"
        data-collapsed={collapsed || undefined}
        style={{ '--sidebar-width': `${width}px` } as CSSProperties}
        className="group/sidebar relative flex h-full w-(--sidebar-width) shrink-0 flex-col bg-sidebar text-sidebar-foreground transition-[width] duration-200 ease-snappy data-[collapsed=true]:w-13 data-[resizing=true]:transition-none"
      >
        {/* Brand / account */}
        <div
          className={cn(
            'flex h-12 shrink-0 items-center gap-1 px-2',
            collapsed && 'justify-center px-0',
          )}
        >
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className={cn(
                  'flex h-8 min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40 aria-expanded:bg-surface-hover',
                  collapsed ? 'w-8 justify-center px-0' : 'flex-1',
                )}
                aria-label={`${appName} 账户菜单`}
              >
                <img
                  src={
                    appearance?.brandIconUrl
                      ? withBasePath(appearance.brandIconUrl)
                      : `${import.meta.env.BASE_URL}icons/icon-192.png`
                  }
                  alt={appName}
                  className="size-5 shrink-0 rounded-[5px] object-cover"
                />
                {!collapsed &&
                  (appearance?.brandBannerUrl ? (
                    <img
                      src={withBasePath(appearance.brandBannerUrl)}
                      alt=""
                      className="h-4.5 max-w-[9rem] min-w-0 object-contain object-left"
                    />
                  ) : (
                    <span className="min-w-0 truncate text-body font-semibold text-foreground">
                      {appName}
                    </span>
                  ))}
                {!collapsed && (
                  <ChevronsUpDown className="ml-auto size-3.5 shrink-0 text-faint-foreground" />
                )}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-60">
              <DropdownMenuLabel className="flex items-center gap-2.5 py-1.5">
                <EmojiAvatar
                  imageUrl={user?.avatar_url}
                  emoji={user?.avatar_emoji}
                  color={user?.avatar_color}
                  fallbackChar={userInitial}
                  size="sm"
                  className="size-7"
                />
                <span className="min-w-0">
                  <span className="block truncate text-body font-medium text-foreground">
                    {user?.display_name || user?.username}
                  </span>
                  <span className="block truncate text-caption font-normal">
                    @{user?.username}
                  </span>
                  <GuestBadge className="mt-1" />
                </span>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <AccountMenuItems onReportBug={() => setShowBugReport(true)} />
            </DropdownMenuContent>
          </DropdownMenu>
          {!collapsed && (
            <IconButton
              label="收起侧边栏"
              shortcut={SHORTCUTS.toggleSidebar}
              icon={<PanelLeft />}
              onClick={toggleSidebar}
              className="text-muted-foreground"
            />
          )}
        </div>

        {/* Primary actions + pages */}
        <div className={cn('flex flex-col gap-px px-2', collapsed && 'px-0')}>
          {collapsed && (
            <SidebarItem
              icon={PanelLeft}
              label="展开侧边栏"
              shortcut={SHORTCUTS.toggleSidebar}
              onClick={toggleSidebar}
              collapsed
            />
          )}
          <SidebarItem
            icon={Search}
            label="搜索"
            shortcut={SHORTCUTS.commandPalette}
            shortcutAlwaysVisible
            onClick={() => setPaletteOpen(true)}
            collapsed={collapsed}
          />
          {!isGuest && (
            <SidebarItem
              icon={SquarePen}
              label="新对话"
              shortcut={SHORTCUTS.newConversation}
              onClick={() => void startNewConversation()}
              disabled={creatingSession}
              collapsed={collapsed}
            />
          )}
          <div className="my-1.5" />
          {navItems.map(({ path, icon, label }) => (
            <SidebarItem
              key={path}
              icon={icon}
              label={label}
              to={path}
              active={location.pathname.startsWith(path)}
              collapsed={collapsed}
            />
          ))}
        </div>

        {/* Workspace tree */}
        <div
          className={cn(
            'mt-4 flex min-h-0 flex-1 flex-col',
            collapsed && 'invisible',
          )}
          aria-hidden={collapsed || undefined}
          inert={collapsed || undefined}
        >
          <div className="flex h-7 shrink-0 items-center justify-between pr-2 pl-4">
            <span className="text-caption font-medium text-muted-foreground">
              工作区
            </span>
            <div className="flex items-center gap-0.5">
              {!showSearchBar && allGroups.length > 1 && (
                <IconButton
                  ref={filterButtonRef}
                  label="筛选工作区"
                  icon={<SlidersHorizontal />}
                  size="icon-xs"
                  onClick={() => setFilterManuallyOpen(true)}
                  className="text-muted-foreground"
                />
              )}
              {isGuest ? (
                <GuestBadge />
              ) : (
                <IconButton
                  label="新建工作区"
                  icon={<Plus />}
                  size="icon-xs"
                  onClick={() => setCreateOpen(true)}
                  className="text-muted-foreground"
                />
              )}
            </div>
          </div>
          {showSearchBar && allGroups.length > 0 && (
            <div className="shrink-0 px-3 py-1" onKeyDown={onFilterKeyDown}>
              <SearchInput
                key={user?.id}
                value={filterQuery}
                onChange={setFilterQuery}
                placeholder="筛选工作区…"
                ariaLabel="筛选工作区"
                debounce={0}
                autoFocus={filterManuallyOpen}
                className="[&_input]:h-8 [&_input]:text-caption"
              />
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-1 pb-3">
            {loading && allGroups.length === 0 ? (
              <SkeletonCardList count={6} compact />
            ) : agentSections.length === 0 ? (
              <p className="px-2 py-6 text-center text-caption text-muted-foreground">
                {isGuest ? '暂无可查看的工作区' : '暂无智能体工作区'}
              </p>
            ) : (
              <WorkspaceTree
                variant="sidebar"
                searchQuery={filterQuery}
                onResetSearch={resetSearch}
                primary={agentPartitions.primary}
                custom={agentPartitions.custom}
                currentGroupJid={currentGroupJid}
                activeSessionId={activeSessionId}
                onSelect={selectWorkspace}
                // Guests only browse: no rename, delete, pin, new session,
                // new workspace or agent links.
                onRename={isGuest ? undefined : renameWorkspace}
                onClearHistory={clearWorkspace}
                onDelete={isGuest ? undefined : deleteWorkspace}
                onTogglePin={isGuest ? undefined : pinWorkspace}
                onCreateSession={isGuest ? undefined : createWorkspaceSession}
                onCreateWorkspace={isGuest ? undefined : createAgentWorkspace}
                onOpenAgent={isGuest ? undefined : openAgent}
                isExpanded={isExpanded}
                onToggleExpanded={toggleExpanded}
                renderSessions={renderSessions}
              />
            )}
          </div>
        </div>

        <SidebarResizeHandle targetRef={asideRef} />
      </nav>

      {bugReportMounted && (
        <BugReportDialog
          open={showBugReport}
          onClose={() => setShowBugReport(false)}
        />
      )}
      <RenameDialog
        open={renameState.open}
        jid={renameState.jid}
        currentName={renameState.name}
        onClose={() => setRenameState({ open: false, jid: '', name: '' })}
      />
      <ConfirmDialog
        open={clearState.open}
        onClose={closeClear}
        onConfirm={handleClearConfirm}
        title="重建工作区"
        message={clearMessage}
        confirmText="确认重建"
        confirmVariant="danger"
        loading={clearLoading}
      />
      <DeleteWorkspaceDialog
        state={deleteState}
        onClose={closeDelete}
        onConfirm={handleDeleteConfirm}
        loading={deleteLoading}
      />
    </>
  );
}
