import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ChevronRight,
  Layers,
  Link2,
  Pencil,
  Pin,
  PinOff,
  Timer,
  Trash2,
} from 'lucide-react';
import { PromptDialog } from '@/components/common/PromptDialog';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { isLiveStream, useChatStore } from '../../../stores/chat';
import { useIsGuest } from '../../../stores/auth';
import { useAutomationsStore } from '../../../stores/automations';
import { useSessionActions } from '../../../hooks/useSessionActions';
import {
  buildConversationSessions,
  isBindableSession,
  isNativeManagedSession,
} from '../../../lib/session-presentation';
import { sessionJidOf } from '../../../lib/session-jid';
import type { AgentInfo } from '../../../types';
import type { MenuAction } from '../../common/ResponsiveMenu';
import { sidebarRowClass } from './SidebarItem';

// Session lists shared by the desktop sidebar tree and the phone home list.

const EMPTY_AGENTS: AgentInfo[] = [];

/**
 * A workspace's sessions in list order. They are fetched once the element
 * behind `containerRef` scrolls into view: a workspace far down a long list
 * should not cost a request on every load. While `paused` (the list is
 * hidden) the running state is not recomputed per store update.
 */
export function useWorkspaceSessions<T extends Element>(
  groupJid: string,
  { paused = false }: { paused?: boolean } = {},
) {
  const loadAgents = useChatStore((s) => s.loadAgents);
  const agents = useChatStore((s) => s.agents[groupJid] ?? EMPTY_AGENTS);
  // A joined id string keeps streaming deltas from re-rendering the list:
  // it only changes when a session starts or stops answering.
  // A card frozen by a stop is not a running query.
  const lastActiveRef = useRef('');
  const activeQueryIds = useChatStore((s) => {
    if (paused) return lastActiveRef.current;
    return (lastActiveRef.current = (s.agents[groupJid] ?? EMPTY_AGENTS)
      .filter(
        (a) => s.agentWaiting[a.id] || isLiveStream(s.agentStreaming[a.id]),
      )
      .map((a) => a.id)
      .join(','));
  });

  const containerRef = useRef<T>(null);
  useEffect(() => {
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      void loadAgents(groupJid);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        void loadAgents(groupJid);
      },
      { rootMargin: '200px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [groupJid, loadAgents]);

  const sessions = useMemo(() => {
    const active = new Set(activeQueryIds ? activeQueryIds.split(',') : []);
    return buildConversationSessions(agents, (id) => active.has(id));
  }, [agents, activeQueryIds]);

  return { containerRef, sessions };
}

/** Team and delegated workers share one row. The session tags name their origins. */
export function WorkItemsGroupRow({
  sessions,
  activeSessionId,
  searching = false,
  phone = false,
  renderSession,
}: {
  sessions: AgentInfo[];
  activeSessionId: string | null;
  searching?: boolean;
  phone?: boolean;
  renderSession: (session: AgentInfo) => ReactNode;
}) {
  const contentId = useId();
  const activeIndex = sessions.findIndex((s) => s.id === activeSessionId);
  const containsActive = activeIndex >= 0;
  const [open, setOpen] = useState(containsActive);
  const [limit, setLimit] = useState(10);
  // Selecting a different worker reopens the group, a status update does not.
  useEffect(() => {
    if (containsActive) setOpen(true);
  }, [containsActive, activeSessionId]);

  // useWorkspaceSessions already excludes warm runners with no active query.
  const running = sessions.filter((s) => s.status === 'running').length;
  const expanded = searching || open;
  const visible = searching
    ? sessions.length
    : Math.max(limit, activeIndex + 1);
  const hidden = sessions.length - visible;
  return (
    <li className="list-none">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={expanded ? contentId : undefined}
        data-active={(!expanded && containsActive) || undefined}
        disabled={searching}
        onClick={() => setOpen((value) => !value)}
        className={
          phone
            ? 'flex h-14 w-full min-w-0 cursor-pointer items-center gap-2 border-b border-surface-border pr-2 pl-13 text-left outline-none active:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40'
            : cn(sidebarRowClass, 'ml-2 h-7 w-[calc(100%-0.5rem)] gap-1.5 pr-1')
        }
      >
        <Layers
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground phone:size-4"
        />
        <span className="truncate phone:text-body-lg phone:font-medium phone:text-foreground">
          工作项
        </span>
        <span className="shrink-0 text-micro text-faint-foreground tabular-nums phone:text-label">
          {sessions.length}
        </span>
        <ChevronRight
          aria-hidden="true"
          className={cn(
            'size-3 shrink-0 text-faint-foreground transition-transform duration-150 motion-reduce:transition-none phone:size-4',
            expanded && 'rotate-90',
          )}
        />
        {running > 0 && (
          <Spinner
            className="ml-auto size-3 shrink-0 text-muted-foreground phone:size-3.5"
            aria-label={`${running} 个工作项运行中`}
          />
        )}
      </button>
      {expanded && (
        <ul id={contentId} className="pl-3 phone:pl-4">
          {sessions.slice(0, visible).map(renderSession)}
          {hidden > 0 && (
            <li className="list-none">
              <button
                type="button"
                onClick={() => setLimit(visible + 20)}
                className={
                  phone
                    ? 'flex h-12 w-full cursor-pointer items-center pl-13 text-body-lg text-muted-foreground outline-none active:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40'
                    : cn(sidebarRowClass, 'ml-2 h-7 w-auto text-caption')
                }
              >
                显示更多（{hidden}）
              </button>
            </li>
          )}
        </ul>
      )}
    </li>
  );
}

interface SessionMenuHandlers {
  /** Whether the session is pinned, which names the pin action. */
  pinned: boolean;
  onRename?: () => void;
  onTogglePin?: () => void;
  onBind?: () => void;
  onCreateAutomation?: () => void;
  onDelete?: () => void;
}

/** A session row's ⋯ actions, the same in every list. */
function sessionMenuGroups({
  pinned,
  onRename,
  onTogglePin,
  onBind,
  onCreateAutomation,
  onDelete,
}: SessionMenuHandlers): MenuAction[][] {
  const organize: MenuAction[] = [];
  if (onRename) {
    organize.push({ label: '重命名', icon: Pencil, onSelect: onRename });
  }
  if (onTogglePin) {
    organize.push({
      label: pinned ? '取消置顶' : '置顶',
      icon: pinned ? PinOff : Pin,
      onSelect: onTogglePin,
    });
  }
  const connect: MenuAction[] = [];
  if (onBind) {
    connect.push({ label: '会话绑定', icon: Link2, onSelect: onBind });
  }
  if (onCreateAutomation) {
    connect.push({
      label: '从此会话创建自动化…',
      icon: Timer,
      onSelect: onCreateAutomation,
    });
  }
  const remove: MenuAction[] = onDelete
    ? [{ label: '删除', icon: Trash2, destructive: true, onSelect: onDelete }]
    : [];
  return [organize, connect, remove];
}

/**
 * Deleting a workspace's sessions (after confirmation): only for its owner,
 * never a guest; undefined when the viewer may not.
 */
export function useSessionDelete(group: { jid: string; can_modify?: boolean }) {
  const isGuest = useIsGuest();
  const { deleteSession } = useSessionActions();
  const allowed = !!group.can_modify && !isGuest;
  return useMemo(
    () =>
      allowed
        ? (session: AgentInfo) => deleteSession(group.jid, session.id)
        : undefined,
    [allowed, deleteSession, group.jid],
  );
}

/**
 * The ⋯ actions of a workspace's session rows: what the viewer may do to a
 * session. Guests may do none; pinning only needs a signed-in member, the
 * rest the workspace's owner. A channel topic's session is named by its
 * topic, so it is not renamed here. Binding and renaming open where the list
 * keeps their dialogs.
 */
export function useSessionRowActions(
  group: { jid: string; can_modify?: boolean },
  {
    onBind,
    onRename,
  }: {
    onBind: (session: AgentInfo) => void;
    onRename: (session: AgentInfo) => void;
  },
) {
  const isGuest = useIsGuest();
  const pinSession = useChatStore((s) => s.pinSession);
  const openCreateAutomation = useAutomationsStore((s) => s.openCreateForm);
  const deleteSession = useSessionDelete(group);
  const canModify = !!group.can_modify && !isGuest;

  return useCallback(
    (session: AgentInfo): MenuAction[][] | undefined => {
      if (isGuest) return undefined;
      return sessionMenuGroups({
        pinned: !!session.pinned_at,
        onRename:
          canModify && !isNativeManagedSession(session)
            ? () => onRename(session)
            : undefined,
        onTogglePin: () =>
          void pinSession(group.jid, session.id, !session.pinned_at),
        onBind:
          canModify && isBindableSession(session)
            ? () => onBind(session)
            : undefined,
        onCreateAutomation: canModify
          ? () =>
              openCreateAutomation({
                workspaceJid: group.jid,
                targetSessionJid: sessionJidOf(group.jid, session.id),
              })
          : undefined,
        onDelete: deleteSession && (() => deleteSession(session)),
      });
    },
    [
      isGuest,
      canModify,
      group.jid,
      onBind,
      onRename,
      pinSession,
      openCreateAutomation,
      deleteSession,
    ],
  );
}

/** Renames `session` (open while it is set). */
export function RenameSessionDialog({
  groupJid,
  session,
  onClose,
}: {
  groupJid: string;
  session: AgentInfo | null;
  onClose: () => void;
}) {
  const renameConversation = useChatStore((s) => s.renameConversation);
  return (
    <PromptDialog
      open={session !== null}
      title="重命名对话"
      label="对话名称"
      placeholder="输入新名称"
      defaultValue={session?.name ?? ''}
      onConfirm={(name) => {
        if (session) void renameConversation(groupJid, session.id, name);
      }}
      onClose={onClose}
    />
  );
}
