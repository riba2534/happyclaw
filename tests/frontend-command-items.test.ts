import { describe, expect, test } from 'vitest';
import {
  buildCommandGroups,
  rankCommandGroups,
} from '../web/src/lib/command-items';
import type { AgentInfo, GroupInfo } from '../web/src/types';

// Icons are opaque to the builder; any component stands in for lucide here.
const Bot = (() => null) as never;
const Settings = (() => null) as never;

const group = (overrides: Partial<GroupInfo>): GroupInfo =>
  ({
    name: 'Workspace',
    folder: 'ws',
    added_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }) as GroupInfo;

const session = (id: string, at: string, name = id): AgentInfo => ({
  id,
  name,
  prompt: '',
  status: 'idle',
  kind: 'conversation',
  created_at: at,
});

const base = {
  navItems: [{ path: '/agent-profiles', label: '智能体', icon: Bot }],
  settingsSections: [
    {
      label: '账户设置',
      items: [
        { key: 'profile', label: '个人资料', icon: Settings },
        {
          key: 'security',
          label: '安全与设备',
          icon: Settings,
          keywords: ['密码'],
        },
      ],
    },
  ],
  groups: {
    'web:main': group({
      name: 'admin Home',
      folder: 'main',
      is_my_home: true,
      agent_profile_name: 'Default Agent',
    }),
    'web:b': group({ name: '前端重构', folder: 'flow-b' }),
  },
  agents: {
    'web:main': [
      session('old', '2026-01-01T00:00:00.000Z', '旧会话'),
      session('new', '2026-03-01T00:00:00.000Z', '新会话'),
      { ...session('task', '2026-04-01T00:00:00.000Z'), kind: 'task' as const },
    ],
  },
  canViewMonitor: false,
  canManageUsers: true,
  theme: 'light' as const,
  colorScheme: 'orange' as const,
};

describe('command palette items', () => {
  test('groups actions, workspaces, sessions, pages, settings and appearance', () => {
    const groups = buildCommandGroups(base);
    expect(groups.map((g) => g.heading)).toEqual([
      '操作',
      '工作区',
      '会话',
      '页面',
      '设置',
      '外观与账户',
    ]);
  });

  test('orders workspaces like the sidebar: home, pinned, then recent', () => {
    const workspaces = buildCommandGroups({
      ...base,
      groups: {
        'web:old': group({
          name: '旧工作区',
          lastMessageTime: '2026-01-02T00:00:00.000Z',
        }),
        'web:pinned': group({
          name: '置顶工作区',
          pinned_at: '2026-01-01T00:00:00.000Z',
          lastMessageTime: '2026-01-01T00:00:00.000Z',
        }),
        'web:recent': group({
          name: '最近工作区',
          lastMessageTime: '2026-03-01T00:00:00.000Z',
        }),
        'web:main': base.groups['web:main'],
      },
    }).find((g) => g.heading === '工作区')!;
    expect(workspaces.items.map((item) => item.label)).toEqual([
      'HappyClaw',
      '置顶工作区',
      '最近工作区',
      '旧工作区',
    ]);
  });

  test('lists conversation sessions newest first and labels the home workspace', () => {
    const sessions = buildCommandGroups(base).find(
      (g) => g.heading === '会话',
    )!;
    expect(sessions.items.map((item) => item.label)).toEqual([
      '新会话',
      '旧会话',
    ]);
    expect(sessions.items[0].hint).toBe('HappyClaw');
    expect(sessions.items[0].action).toEqual({
      type: 'openSession',
      jid: 'web:main',
      folder: 'main',
      sessionId: 'new',
    });
  });

  test('finds an old exact title before recent partial hits, only in visible workspaces', () => {
    const at = '2026-01-01T00:00:00.000Z';
    const groups = buildCommandGroups({
      ...base,
      agents: {
        'web:main': Array.from({ length: 70 }, (_, n) =>
          session(String(n), '2026-05-01T00:00:00.000Z', `重构 API ${n}`),
        ),
        'web:b': [
          session('target', at, '重构 API'),
          { ...session('worker', at, '重构 API'), kind: 'spawn' },
        ],
        'web:gone': [session('stale', at, '重构 API')],
      },
    });
    const hits = rankCommandGroups(groups, '  重构 api  ')[0].items;
    expect(hits).toHaveLength(71);
    expect(hits[0].action).toEqual({
      type: 'openSession',
      jid: 'web:b',
      folder: 'flow-b',
      sessionId: 'target',
    });
    expect(rankCommandGroups(groups, '  ')).toBe(groups);
  });

  test('shows the matching preview in context without indexing private or system text', () => {
    const latest = (content: string) => ({ content, timestamp: '' });
    const groups = buildCommandGroups({
      ...base,
      agents: {
        'web:main': [
          {
            ...session('opaque-123', '', '进度'),
            prompt: '隐藏指令',
            latest_message: latest(
              'a'.repeat(12000) +
                '已经\n核对月报<internal>隐藏内容</internal>。',
            ),
          },
          {
            ...session('handoff', ''),
            latest_message: latest('[HAPPYCLAW_FRESH_WINDOW_HANDOFF] 隐藏摘要'),
          },
          {
            ...session('cut', ''),
            latest_message: latest('<process>隐藏过程'),
          },
          {
            ...session('folded', ''),
            latest_message: latest(
              '<details>\n<summary>💭 Reasoning</summary>\n\n隐藏思考\n\n</details>\n\n结论在此',
            ),
          },
        ],
      },
    });
    const first = (query: string) =>
      rankCommandGroups(groups, query)[0]?.items[0];
    expect(first('核对月报')).toMatchObject({
      label: '进度',
      hint: 'HappyClaw',
      excerpt: expect.stringContaining('已经 核对月报'),
    });
    expect(first('核对月报')?.excerpt).not.toContain('隐藏');
    expect(first('核月报')?.excerpt).toBeTruthy();
    expect(first('a'.repeat(10000))?.excerpt?.length).toBeLessThan(100);
    expect(first('a'.repeat(10000) + 'b')).toBeUndefined();
    expect(first('隐藏')).toBeUndefined();
    expect(first('结论在此')?.excerpt).toBe('结论在此');
    expect(first('opaque-123')).toBeUndefined();
  });

  test('retains keyword and fuzzy navigation outside the session list', () => {
    const groups = buildCommandGroups(base);
    expect(rankCommandGroups(groups, '密码')[0].items[0].label).toBe(
      '安全与设备',
    );
    expect(rankCommandGroups(groups, '前重')[0].items[0].label).toBe(
      '前端重构',
    );
  });

  test('respects permissions and omits the active theme and scheme', () => {
    const groups = buildCommandGroups(base);
    const pages = groups.find((g) => g.heading === '页面')!.items;
    expect(pages.some((item) => item.id === 'page:/users')).toBe(true);
    expect(pages.some((item) => item.id === 'page:/monitor')).toBe(false);
    const appearance = groups.find((g) => g.heading === '外观与账户')!.items;
    expect(appearance.some((item) => item.id === 'theme:light')).toBe(false);
    expect(appearance.some((item) => item.id === 'scheme:orange')).toBe(false);
    const settings = groups.find((g) => g.heading === '设置')!.items;
    expect(settings[0].action).toEqual({
      type: 'navigate',
      to: '/settings?tab=profile',
    });
    // Section keywords make ⌘K find "密码" under 安全与设备.
    expect(
      settings.find((item) => item.id === 'settings:security')?.keywords,
    ).toContain('密码');
  });

  test('offers 新建自动化, and 从此会话创建自动化 on a session', () => {
    const actions = (input: Parameters<typeof buildCommandGroups>[0]) =>
      buildCommandGroups(input).find((g) => g.heading === '操作')!.items;
    expect(actions(base).map((item) => item.label)).toContain('新建自动化');
    expect(actions(base).map((item) => item.label)).not.toContain(
      '从此会话创建自动化',
    );
    const fromSession = actions({
      ...base,
      currentSession: {
        workspaceJid: 'web:main',
        sessionJid: 'web:main#agent:new',
      },
    }).find((item) => item.label === '从此会话创建自动化');
    expect(fromSession?.action).toEqual({
      type: 'createAutomation',
      from: { workspaceJid: 'web:main', sessionJid: 'web:main#agent:new' },
    });
  });
});
