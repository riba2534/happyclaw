import {
  Activity,
  FolderPlus,
  Hash,
  LayoutGrid,
  LogOut,
  Monitor,
  Moon,
  PanelLeft,
  Palette,
  SquarePen,
  Sun,
  Timer,
  Users,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { defaultFilter } from 'cmdk';
import type { AgentInfo, GroupInfo } from '../types';
import type { ColorScheme, Theme } from '../hooks/useTheme';
import { SHORTCUTS } from './shortcuts';
import { compareSessionsForList } from './session-order';
import { messagePreview, sessionDisplayName } from './session-presentation';
import { isHeldBackgroundAcknowledgement } from './message-presentation';
import { resolveSystemMessage } from './system-message-registry';
import { getAgentProfileDisplayName } from '../utils/agent-product';
import { compareWorkspaces, type GroupEntry } from '../utils/group-utils';

export type CommandAction =
  | { type: 'navigate'; to: string }
  | { type: 'newConversation' }
  | { type: 'createWorkspace' }
  | {
      type: 'createAutomation';
      /** From a session: prefilled with its workspace, bound to it. */
      from?: { workspaceJid: string; sessionJid: string };
    }
  | { type: 'toggleSidebar' }
  | { type: 'logout' }
  | { type: 'theme'; value: Theme }
  | { type: 'scheme'; value: ColorScheme }
  /** Expand a workspace and enter it, as clicking it in the sidebar does. */
  | { type: 'openWorkspace'; jid: string; folder: string }
  | {
      type: 'openSession';
      jid: string;
      folder: string;
      sessionId: string;
    };

export interface CommandItemSpec {
  id: string;
  label: string;
  /** Secondary text, e.g. the owning workspace. */
  hint?: string;
  keywords: string[];
  /** Only the matched part of a preview is shown, never a raw search field. */
  preview?: string;
  excerpt?: string;
  icon: LucideIcon;
  shortcut?: string;
  action: CommandAction;
}

export interface CommandGroupSpec {
  heading: string;
  items: CommandItemSpec[];
}

export interface CommandSourceInput {
  navItems: { path: string; label: string; icon: LucideIcon }[];
  settingsSections: {
    label: string;
    items: {
      key: string;
      label: string;
      icon: LucideIcon;
      keywords?: string[];
    }[];
  }[];
  groups: Record<string, GroupInfo>;
  agents: Record<string, AgentInfo[]>;
  canViewMonitor: boolean;
  canManageUsers: boolean;
  theme: Theme;
  colorScheme: ColorScheme;
  /** The session open on the chat page, if any. */
  currentSession?: { workspaceJid: string; sessionJid: string } | null;
  /** False for read-only guests: no create actions (conversation, workspace, automation). */
  canCreate?: boolean;
}

const THEME_LABELS: Record<Theme, string> = {
  light: '浅色',
  dark: '深色',
  system: '跟随系统',
};
const THEME_ICONS: Record<Theme, LucideIcon> = {
  light: Sun,
  dark: Moon,
  system: Monitor,
};
const SCHEME_LABELS: Record<ColorScheme, string> = {
  default: '经典绿',
  orange: '暖橙',
  neutral: '素白',
};

function workspaceLabel(group: GroupInfo): string {
  return group.is_my_home
    ? getAgentProfileDisplayName(group.agent_profile_name)
    : group.name;
}

function sessionPreview(agent: AgentInfo): string {
  const text = messagePreview(agent);
  // The list API has no sender field and can cut a message mid-block.
  if (
    !text ||
    text.startsWith('context_overflow:') ||
    resolveSystemMessage(text).text !== text ||
    isHeldBackgroundAcknowledgement(text)
  ) {
    return '';
  }
  return text
    .replace(
      /<(internal|process|thinking|system-reminder)>.*?(?:<\/\1>|$)/gi,
      ' ',
    )
    .replace(/<details>\s*<summary>💭.*?(?:<\/details>|$)/gi, ' ')
    .trim();
}

function excerptAt(text: string, index: number): string {
  const start = Math.max(0, index - 8);
  const end = index + 64;
  const excerpt = text
    .slice(start, end)
    .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
  return (start ? '…' : '') + excerpt + (end < text.length ? '…' : '');
}

// cmdk's recursive scorer gets expensive on repeated text. Scan message
// previews, long names and pasted queries once, in character order.
function inOrder(text: string, needle: string): boolean {
  if (needle.length > text.length) return false;
  let start = 0;
  for (const char of needle) {
    const index = text.indexOf(char, start);
    if (index === -1) return false;
    start = index + char.length;
  }
  return true;
}

/** Search the full set first. Equal scores keep the sidebar's pin/recency order. */
export function rankCommandGroups(
  groups: CommandGroupSpec[],
  search: string,
): CommandGroupSpec[] {
  const query = search.trim();
  if (!query) return groups;
  const needle = query.toLowerCase();
  const useScorer = query.length <= 24 && !/(.+)\1/u.test(needle);

  function match(item: CommandItemSpec) {
    const label = item.label.toLowerCase();
    if (label === needle) return { item, score: 5 };
    if (label.includes(needle)) return { item, score: 4 };
    const fields = [item.label, ...item.keywords].join(' ');
    const lowerFields = fields.toLowerCase();
    if (lowerFields.includes(needle)) return { item, score: 3 };
    const preview = item.preview?.toLowerCase();
    const index = preview?.indexOf(needle) ?? -1;
    if (item.preview && index >= 0) {
      return {
        item: { ...item, excerpt: excerptAt(item.preview, index) },
        score: 2,
      };
    }
    const score =
      useScorer && fields.length <= 96
        ? defaultFilter(fields, query)
        : Number(inOrder(lowerFields, needle));
    if (!score && preview && inOrder(lowerFields + ' ' + preview, needle)) {
      return { item: { ...item, excerpt: '匹配最近一条消息' }, score: 0.1 };
    }
    return { item, score };
  }

  return groups
    .map(({ heading, items }) => {
      const matches = items
        .map(match)
        .filter((m) => m.score > 0)
        .sort((a, b) => b.score - a.score);
      return {
        heading,
        best: matches[0]?.score ?? 0,
        items: matches.map((m) => m.item),
      };
    })
    .filter((group) => group.items.length > 0)
    .sort((a, b) => b.best - a.best);
}

/** Everything ⌘K can reach, grouped and ordered for display. */
export function buildCommandGroups(
  input: CommandSourceInput,
): CommandGroupSpec[] {
  const createActions: CommandItemSpec[] = [
    {
      id: 'action:new-conversation',
      label: '新对话',
      keywords: ['new', 'chat', '会话', '新建'],
      icon: SquarePen,
      shortcut: SHORTCUTS.newConversation,
      action: { type: 'newConversation' },
    },
    {
      id: 'action:create-workspace',
      label: '新建工作区',
      keywords: ['workspace', 'create'],
      icon: FolderPlus,
      action: { type: 'createWorkspace' },
    },
    {
      id: 'action:create-automation',
      label: '新建自动化',
      keywords: ['automation', 'schedule', 'cron', '定时', '计划'],
      icon: Timer,
      action: { type: 'createAutomation' },
    },
    ...(input.currentSession
      ? [
          {
            id: 'action:create-automation-from-session',
            label: '从此会话创建自动化',
            keywords: ['automation', 'schedule', '定时', '绑定', '会话'],
            icon: Timer,
            action: {
              type: 'createAutomation',
              from: input.currentSession,
            } as const,
          },
        ]
      : []),
  ];
  const actions: CommandItemSpec[] = [
    ...(input.canCreate === false ? [] : createActions),
    {
      id: 'action:toggle-sidebar',
      label: '切换侧边栏',
      keywords: ['sidebar', '收起', '展开'],
      icon: PanelLeft,
      shortcut: SHORTCUTS.toggleSidebar,
      action: { type: 'toggleSidebar' },
    },
  ];

  const pages: CommandItemSpec[] = input.navItems.map((item) => ({
    id: `page:${item.path}`,
    label: item.label,
    keywords: [item.path.replace('/', '')],
    icon: item.icon,
    action: { type: 'navigate', to: item.path },
  }));
  if (input.canViewMonitor) {
    pages.push({
      id: 'page:/monitor',
      label: '运行状态',
      keywords: ['monitor'],
      icon: Activity,
      action: { type: 'navigate', to: '/monitor' },
    });
  }
  if (input.canManageUsers) {
    pages.push({
      id: 'page:/users',
      label: '用户管理',
      keywords: ['users'],
      icon: Users,
      action: { type: 'navigate', to: '/users' },
    });
  }

  const groupEntries = Object.entries(input.groups);
  // Same order as the sidebar, so the first workspaces listed before typing
  // are the ones the user works in.
  const workspaces: CommandItemSpec[] = groupEntries
    .map(([jid, group]): GroupEntry => ({ ...group, jid }))
    .sort(compareWorkspaces)
    .map((group) => ({
      id: `workspace:${group.jid}`,
      label: workspaceLabel(group),
      hint: group.agent_profile_name || undefined,
      keywords: [group.folder, group.name, group.agent_profile_name || ''],
      icon: LayoutGrid,
      action: {
        type: 'openWorkspace',
        jid: group.jid,
        folder: group.folder,
      },
    }));

  const sessions = groupEntries
    .flatMap(([jid, group]) =>
      (input.agents[jid] || [])
        .filter((agent) => agent.kind === 'conversation')
        .map((agent) => ({ jid, group, agent })),
    )
    // The session lists' order: pinned first, then by recent activity.
    .sort((a, b) => compareSessionsForList(a.agent, b.agent))
    .map<CommandItemSpec>(({ jid, group, agent }) => ({
      id: `session:${jid}:${agent.id}`,
      label: sessionDisplayName(agent),
      hint: workspaceLabel(group),
      keywords: [workspaceLabel(group)],
      preview: sessionPreview(agent),
      icon: Hash,
      action: {
        type: 'openSession',
        jid,
        folder: group.folder,
        sessionId: agent.id,
      },
    }));

  const settings: CommandItemSpec[] = input.settingsSections.flatMap(
    (section) =>
      section.items.map((item) => ({
        id: `settings:${item.key}`,
        label: item.label,
        hint: section.label,
        keywords: ['设置', 'settings', item.key, ...(item.keywords ?? [])],
        icon: item.icon,
        action: {
          type: 'navigate',
          to: `/settings?tab=${item.key}`,
        } as const,
      })),
  );

  const appearance: CommandItemSpec[] = [
    ...(Object.keys(THEME_LABELS) as Theme[])
      .filter((value) => value !== input.theme)
      .map((value) => ({
        id: `theme:${value}`,
        label: `切换到${THEME_LABELS[value]}主题`,
        keywords: ['theme', '主题', '外观', value],
        icon: THEME_ICONS[value],
        action: { type: 'theme', value } as const,
      })),
    ...(Object.keys(SCHEME_LABELS) as ColorScheme[])
      .filter((value) => value !== input.colorScheme)
      .map((value) => ({
        id: `scheme:${value}`,
        label: `使用「${SCHEME_LABELS[value]}」配色`,
        keywords: ['color', '配色', '外观', value],
        icon: Palette,
        action: { type: 'scheme', value } as const,
      })),
    {
      id: 'action:logout',
      label: '退出登录',
      keywords: ['logout', 'sign out'],
      icon: LogOut,
      action: { type: 'logout' },
    },
  ];

  return [
    { heading: '操作', items: actions },
    { heading: '工作区', items: workspaces },
    { heading: '会话', items: sessions },
    { heading: '页面', items: pages },
    { heading: '设置', items: settings },
    { heading: '外观与账户', items: appearance },
  ].filter((group) => group.items.length > 0);
}
