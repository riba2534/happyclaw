import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ChevronDown } from 'lucide-react';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from '@/components/ui/command';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog';
import { useIsPhone } from '../layout/phone';
import { Kbd } from '@/components/ui/kbd';
import { Shortcut } from '@/components/common/Shortcut';
import { SHORTCUTS } from '@/lib/shortcuts';
import { useAuthStore } from '../../stores/auth';
import { useBillingStore } from '../../stores/billing';
import { useChatStore } from '../../stores/chat';
import { useShellStore } from '../../stores/shell';
import { useAutomationsStore } from '../../stores/automations';
import { sessionJidOf } from '../../lib/session-jid';
import { useTheme } from '../../hooks/useTheme';
import { useNewConversation } from '../../hooks/useNewConversation';
import { filterNavItems } from '../layout/nav-items';
import { useIsSingleUserHost } from '../../lib/deployment-mode';
import { getSettingsSections } from '../settings/SettingsNav';
import {
  buildCommandGroups,
  rankCommandGroups,
  type CommandAction,
  type CommandGroupSpec,
} from '../../lib/command-items';
import {
  enterWorkspace,
  openWorkspaceSession,
} from '../../lib/chat-navigation';

const EMPTY_QUERY_LIMIT = 12;
const SEARCH_LIMIT = 30;

/** ⌘K palette: jump to pages, workspaces, sessions and settings, or run actions. */
export function CommandPalette({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  // A phone has no sidebar to toggle and no keyboard to hint at.
  const isPhone = useIsPhone();
  const user = useAuthStore((s) => s.user);
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const billingEnabled = useBillingStore((s) => s.billingEnabled);
  const singleUserHost = useIsSingleUserHost();
  const groups = useChatStore((s) => s.groups);
  const agents = useChatStore((s) => s.agents);
  const currentGroup = useChatStore((s) => s.currentGroup);
  // The open session, from the chat page's own URL (`?agent=`).
  const currentSession = useMemo(() => {
    if (!location.pathname.startsWith('/chat') || !currentGroup) return null;
    const agentId = new URLSearchParams(location.search).get('agent');
    return agentId
      ? {
          workspaceJid: currentGroup,
          sessionJid: sessionJidOf(currentGroup, agentId),
        }
      : null;
  }, [location.pathname, location.search, currentGroup]);
  const loadAgents = useChatStore((s) => s.loadAgents);
  const toggleSidebar = useShellStore((s) => s.toggleSidebar);
  const setCreateWorkspaceOpen = useShellStore((s) => s.setCreateWorkspaceOpen);
  const { theme, colorScheme, setTheme, setColorScheme } = useTheme();
  const [search, setSearch] = useState('');
  const [limits, setLimits] = useState<Record<string, number>>({});
  useEffect(() => {
    if (!open) {
      setSearch('');
      setLimits({});
    }
  }, [open]);
  const { startNewConversation } = useNewConversation();

  // Sessions load lazily per workspace; make sure the likely targets
  // (current and home workspace) are searchable when the palette opens.
  useEffect(() => {
    if (!open) return;
    const home = Object.entries(groups).find(([, g]) => g.is_my_home)?.[0];
    for (const jid of new Set([currentGroup, home])) {
      if (jid) void loadAgents(jid);
    }
  }, [open, currentGroup, groups, loadAgents]);

  const commandGroups = useMemo(() => {
    if (!open) return [];
    const isAdmin = user?.role === 'admin';
    const isGuest = user?.role === 'guest';
    const canManageUsers = !singleUserHost && hasPermission('manage_users');
    const built = buildCommandGroups({
      navItems: filterNavItems(billingEnabled, isGuest),
      settingsSections: getSettingsSections({
        canManageSystemConfig: hasPermission('manage_system_config'),
        canManageBilling: hasPermission('manage_billing'),
        canManageUsers,
        isAdmin,
        isGuest,
        singleUserHost,
      }),
      canCreate: !isGuest,
      groups,
      agents,
      canViewMonitor: hasPermission('manage_system_config'),
      canManageUsers,
      theme,
      colorScheme,
      currentSession,
    });
    if (!isPhone) return built;
    return built
      .map((group) => ({
        ...group,
        items: group.items.filter(
          (item) => item.action.type !== 'toggleSidebar',
        ),
      }))
      .filter((group) => group.items.length > 0);
  }, [
    open,
    isPhone,
    agents,
    currentSession,
    billingEnabled,
    singleUserHost,
    colorScheme,
    groups,
    hasPermission,
    theme,
    user?.role,
  ]);

  // cmdk mounts every item it receives. Page the ranked groups independently.
  const ranked = useMemo(
    () => rankCommandGroups(commandGroups, search),
    [commandGroups, search],
  );

  const run = (action: CommandAction) => {
    onOpenChange(false);
    switch (action.type) {
      case 'navigate':
        navigate(action.to);
        break;
      case 'openWorkspace':
        enterWorkspace(navigate, { jid: action.jid, folder: action.folder });
        break;
      case 'openSession':
        openWorkspaceSession(
          navigate,
          { jid: action.jid, folder: action.folder },
          action.sessionId,
        );
        break;
      case 'newConversation':
        void startNewConversation();
        break;
      case 'createWorkspace':
        setCreateWorkspaceOpen(true);
        break;
      case 'createAutomation':
        useAutomationsStore.getState().openCreateForm(
          action.from
            ? {
                workspaceJid: action.from.workspaceJid,
                targetSessionJid: action.from.sessionJid,
              }
            : {},
        );
        break;
      case 'toggleSidebar':
        toggleSidebar();
        break;
      case 'theme':
        setTheme(action.value);
        break;
      case 'scheme':
        setColorScheme(action.value);
        break;
      case 'logout':
        void useAuthStore
          .getState()
          .logout()
          .then(() => navigate('/login'));
        break;
    }
  };

  const renderGroup = ({ heading, items }: CommandGroupSpec) => {
    const shortList = heading === '工作区' || heading === '会话';
    const initial = shortList ? EMPTY_QUERY_LIMIT : items.length;
    const limit = limits[heading] ?? (search.trim() ? SEARCH_LIMIT : initial);
    const expand = () =>
      setLimits((prev) => ({ ...prev, [heading]: limit + SEARCH_LIMIT }));
    return (
      <CommandGroup key={heading} heading={heading}>
        {items.slice(0, limit + 1).map((item, index) => {
          // Keep the first hidden option's identity so Enter leaves the
          // keyboard selection on the first newly revealed result.
          if (index === limit) {
            return (
              <CommandItem
                key={item.id}
                value={item.id}
                onSelect={expand}
                className="text-muted-foreground"
              >
                <ChevronDown />
                显示更多{heading}（{items.length - limit}）
              </CommandItem>
            );
          }
          return (
            <CommandItem
              key={item.id}
              value={item.id}
              className={item.excerpt ? 'h-14 phone:h-14' : undefined}
              onSelect={() => run(item.action)}
            >
              <item.icon />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2.5">
                  <span className="min-w-0 truncate">{item.label}</span>
                  {item.hint && (
                    <span className="max-w-[45%] truncate text-caption text-faint-foreground">
                      {item.hint}
                    </span>
                  )}
                </span>
                {item.excerpt && (
                  <span className="block truncate text-caption text-muted-foreground">
                    {item.excerpt}
                  </span>
                )}
              </span>
              {item.shortcut && !isPhone && (
                <CommandShortcut>
                  <Shortcut keys={item.shortcut} />
                </CommandShortcut>
              )}
            </CommandItem>
          );
        })}
      </CommandGroup>
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* On a phone a bottom sheet nearly the height of the visible
          viewport, its search focused like a single-field prompt. */}
      <DialogContent
        showCloseButton={isPhone}
        autoFocusOnPhone
        className="top-[18%] translate-y-0 gap-0 overflow-hidden rounded-xl p-0 sm:max-w-xl phone:h-[calc(var(--vvh,100dvh)-3rem)] phone:grid-rows-[minmax(0,1fr)]"
      >
        <DialogTitle className="sr-only">命令面板</DialogTitle>
        <DialogDescription className="sr-only">
          搜索页面、工作区、会话或操作
        </DialogDescription>
        {/* Leave Ctrl+K to the global toggle instead of cmdk's move-up binding. */}
        <Command
          loop
          vimBindings={false}
          shouldFilter={false}
          label="搜索页面、工作区、会话或操作"
        >
          <CommandInput
            value={search}
            onValueChange={(value) => {
              setSearch(value);
              setLimits({});
            }}
            placeholder="搜索页面、工作区、会话或操作…"
            enterKeyHint="go"
            className="phone:pr-8"
            trailing={isPhone ? undefined : <Kbd>Esc</Kbd>}
          />
          <CommandList
            label="搜索结果"
            className="phone:max-h-none phone:flex-1"
          >
            <CommandEmpty>没有找到匹配的结果</CommandEmpty>
            {ranked.map(renderGroup)}
          </CommandList>
          <div className="flex h-9 shrink-0 items-center gap-4 border-t phone:hidden border-surface-border px-4 text-caption text-muted-foreground">
            <span className="flex items-center gap-1.5">
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd>
              选择
            </span>
            <span className="flex items-center gap-1.5">
              <Kbd>↵</Kbd>
              打开
            </span>
            <span className="ml-auto flex items-center gap-1.5">
              <Shortcut keys={SHORTCUTS.commandPalette} />
              打开/关闭
            </span>
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
