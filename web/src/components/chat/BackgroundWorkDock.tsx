import { memo, useEffect, useMemo, useState } from 'react';
import {
  useInRouterContext,
  useNavigate,
  type NavigateFunction,
} from 'react-router-dom';
import {
  Bot,
  ChevronDown,
  ChevronUp,
  GitBranch,
  Layers,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  PanelRight,
  Plug,
  Radio,
  Square,
  Terminal,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { IconButton } from '@/components/common/IconButton';
import {
  ResponsiveMenu,
  type MenuAction,
} from '@/components/common/ResponsiveMenu';
import { cn } from '@/lib/utils';
import { useIsPhone } from '../layout/phone';
import { useTick } from '../../hooks/useTick';
import { openWorkspaceSession } from '../../lib/chat-navigation';
import {
  BACKGROUND_DOCK_AUTO_EXPAND_MAX,
  createDockExpandState,
  isDockExpanded,
  isSubagentTaskType,
  reconcileDockExpandState,
  sdkKindLabel,
  selectDockBackgroundItems,
  summarizeBackgroundItems,
  type DockExpandState,
  type UnifiedBackgroundItem,
} from '../../lib/background-work';
import { formatRunElapsed } from '../../lib/run-phase';
import { workStageVariant } from '../../lib/team-mode';
import { useIsGuest } from '../../stores/auth';
import {
  EMPTY_BACKGROUND_TASKS,
  useBackgroundTasksStore,
  type SessionBackgroundTask,
} from '../../stores/background-tasks';
import { useShellStore } from '../../stores/shell';
import { useWorkItemsStore } from '../../stores/work-items';
import type { WorkMode } from '../../work-items';
import { confirmWorkItemAction } from '../team/work-item-actions';

function sdkKindIcon(taskType: string) {
  if (taskType.startsWith('mcp_')) return Plug;
  if (taskType === 'local_bash') return Terminal;
  if (taskType === 'monitor' || taskType.startsWith('monitor_')) return Radio;
  if (taskType === 'local_workflow') return GitBranch;
  if (isSubagentTaskType(taskType)) return Bot;
  return Layers;
}

function sdkBadgeVariant(
  status: SessionBackgroundTask['status'],
): 'info' | 'success' | 'error' | 'neutral' {
  switch (status) {
    case 'running':
      return 'info';
    case 'completed':
      return 'success';
    case 'failed':
      return 'error';
    case 'stopped':
      return 'neutral';
  }
}

function UnifiedDockRow({
  groupJid,
  sessionId,
  entry,
  nowMs,
  navigate,
}: {
  groupJid: string;
  sessionId: string;
  entry: UnifiedBackgroundItem;
  nowMs: number;
  navigate: NavigateFunction | null;
}) {
  const isPhone = useIsPhone();
  const workItem = entry.workItem;
  const sdkTask = entry.sdkTask;
  const busy = useWorkItemsStore((s) =>
    workItem ? !!s.busy[workItem.id] : false,
  );

  if (workItem) {
    const stoppable = workItem.status === 'open';
    const openWorker = () =>
      navigate &&
      openWorkspaceSession(
        navigate,
        { jid: workItem.workspaceJid, folder: workItem.workspaceFolder },
        workItem.agentId,
      );
    const stopWorker = () => void confirmWorkItemAction(workItem, 'stop');

    return (
      <div
        role="listitem"
        data-bg-dock-item={entry.key}
        data-bg-kind="delegated"
        className="flex min-h-11 items-center gap-2.5 px-3 py-2"
      >
        <div className="flex size-5 shrink-0 items-center justify-center">
          {entry.status === 'running' ? (
            <Loader2
              className="size-3.5 animate-spin text-primary-text motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : (
            <span
              aria-hidden="true"
              className={cn(
                'size-2 rounded-full',
                entry.status === 'attention'
                  ? 'bg-warning'
                  : entry.status === 'failed'
                    ? 'bg-error'
                    : entry.status === 'completed'
                      ? 'bg-success'
                      : 'bg-faint-foreground',
              )}
            />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-label font-medium text-foreground">
              {entry.title}
            </span>
            <Badge variant={workStageVariant(workItem)}>
              {entry.statusLabel}
            </Badge>
          </div>
          {entry.subtitle && (
            <p
              title={entry.subtitle}
              className="mt-0.5 truncate text-caption text-muted-foreground"
            >
              {entry.subtitle}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {isPhone ? (
            <ResponsiveMenu
              title={entry.title}
              groups={[
                [
                  {
                    label: '查看 Worker 会话',
                    icon: MessageSquare,
                    disabled: !navigate,
                    onSelect: openWorker,
                  },
                ],
                stoppable
                  ? [
                      {
                        label: '停止',
                        icon: Square,
                        destructive: true,
                        disabled: busy,
                        onSelect: stopWorker,
                      } satisfies MenuAction,
                    ]
                  : [],
              ]}
              trigger={
                <IconButton
                  label={`${entry.title} 的操作`}
                  icon={<MoreHorizontal />}
                  hideTooltip
                  className="text-muted-foreground"
                />
              }
            />
          ) : (
            <>
              <Button
                variant="ghost"
                size="xs"
                disabled={!navigate}
                onClick={openWorker}
              >
                查看
              </Button>
              {stoppable && (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  onClick={stopWorker}
                  className="text-error hover:text-error"
                >
                  停止
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  if (!sdkTask) return null;

  const KindIcon = sdkKindIcon(sdkTask.taskType);
  const elapsedSec = Math.max(
    0,
    Math.floor(((sdkTask.endedAt ?? nowMs) - sdkTask.startedAt) / 1000),
  );
  const openOutput = () =>
    useShellStore
      .getState()
      .requestBackgroundPanel(groupJid, sessionId, sdkTask.id);
  const isSubagentOrWorkflow =
    isSubagentTaskType(sdkTask.taskType) ||
    sdkTask.taskType === 'local_workflow';

  return (
    <div
      role="listitem"
      data-bg-dock-item={entry.key}
      data-bg-kind="sdk"
      className="flex min-h-11 items-center gap-1.5 px-2 py-1"
    >
      <button
        type="button"
        onClick={openOutput}
        className="flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none pointer-coarse:min-h-11"
      >
        <div className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
          {sdkTask.status === 'running' ? (
            <Loader2
              className="size-3.5 animate-spin text-primary-text motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : (
            <KindIcon className="size-3.5" aria-hidden="true" />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-label font-medium text-foreground">
              {sdkTask.title}
            </span>
            <Badge variant="neutral">{sdkKindLabel(sdkTask.taskType)}</Badge>
            {sdkTask.status !== 'running' && (
              <Badge variant={sdkBadgeVariant(sdkTask.status)}>
                {entry.statusLabel}
              </Badge>
            )}
          </div>
          {entry.subtitle && (
            <p
              title={entry.subtitle}
              className="mt-0.5 truncate text-caption text-muted-foreground"
            >
              {entry.subtitle}
            </p>
          )}
        </div>

        <span className="shrink-0 text-micro text-muted-foreground tabular-nums">
          {formatRunElapsed(elapsedSec)}
        </span>
      </button>

      <Button
        variant="ghost"
        size="xs"
        onClick={openOutput}
        className="shrink-0"
      >
        {isSubagentOrWorkflow ? '查看' : '输出'}
      </Button>
    </div>
  );
}

interface BackgroundWorkDockProps {
  groupJid: string;
  sessionId: string;
  workMode?: WorkMode;
  personWroteAt: number;
}

function RoutedDock(props: BackgroundWorkDockProps) {
  const navigate = useNavigate();
  return <BackgroundWorkDockInner {...props} navigate={navigate} />;
}

/**
 * Unified composer-docked background work shelf aggregating delegated Workers
 * (multi-task workspaces) and read-only SDK background tasks (local_bash,
 * monitor, subagents, workflows).
 *
 * - 1-2 items expand by default; >=3 collapse into a single summary bar with a
 *   bounded scrollable list so parallel tasks never crowd the transcript.
 * - Guests never mount or fetch background tasks / work items.
 */
export const BackgroundWorkDock = memo(function BackgroundWorkDock(
  props: BackgroundWorkDockProps,
) {
  return useInRouterContext() ? (
    <RoutedDock {...props} />
  ) : (
    <BackgroundWorkDockInner {...props} navigate={null} />
  );
});

function BackgroundWorkDockInner({
  groupJid,
  sessionId,
  workMode,
  personWroteAt,
  navigate,
}: BackgroundWorkDockProps & { navigate: NavigateFunction | null }) {
  const isGuest = useIsGuest();
  const includeDelegated = workMode === 'multi' && !isGuest;
  const ensureWorkspace = useWorkItemsStore((s) => s.ensureWorkspace);

  useEffect(() => {
    if (!includeDelegated) return;
    ensureWorkspace(groupJid, true);
  }, [groupJid, includeDelegated, ensureWorkspace]);

  const workItemsRecord = useWorkItemsStore((s) => s.items);
  const sdkTasks = useBackgroundTasksStore(
    (s) => s.tasksBySession[sessionId] ?? EMPTY_BACKGROUND_TASKS,
  );

  const items = useMemo(() => {
    if (isGuest) return [];
    return selectDockBackgroundItems({
      workItems: includeDelegated ? Object.values(workItemsRecord) : [],
      sdkTasks,
      sessionId,
      personWroteAt,
      includeDelegated,
    });
  }, [
    isGuest,
    includeDelegated,
    workItemsRecord,
    sdkTasks,
    sessionId,
    personWroteAt,
  ]);

  const summary = useMemo(() => summarizeBackgroundItems(items), [items]);
  const hasRunningSdk = useMemo(
    () => items.some((i) => i.kind === 'sdk' && i.status === 'running'),
    [items],
  );
  const nowMs = useTick(hasRunningSdk);

  const [expandState, setExpandState] = useState<DockExpandState>(() =>
    createDockExpandState(items.length),
  );

  useEffect(() => {
    setExpandState(createDockExpandState(items.length));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset only on session switch
  }, [sessionId]);

  useEffect(() => {
    setExpandState((prev) => reconcileDockExpandState(prev, items.length));
  }, [items.length]);

  const reconciledState = reconcileDockExpandState(expandState, items.length);
  const expanded = isDockExpanded(reconciledState, items.length);

  if (isGuest || items.length === 0) return null;

  const toggleDrawer = () => {
    setExpandState({
      bucket: reconciledState.bucket,
      manualOverride: !expanded,
    });
  };

  const openPanel = () => {
    useShellStore.getState().requestBackgroundPanel(groupJid, sessionId);
  };

  const hasActive = summary.running > 0 || summary.attention > 0;
  const isOverflowList = items.length > BACKGROUND_DOCK_AUTO_EXPAND_MAX;

  return (
    <section
      aria-label="后台任务"
      data-testid="background-work-dock"
      data-expanded={String(expanded)}
      data-item-count={items.length}
      className="mb-1.5 font-sans"
    >
      <div className="overflow-hidden rounded-xl bg-surface-raised/95 shadow-card ring-1 ring-surface-border backdrop-blur-sm">
        <div
          className={cn(
            'flex min-h-9 items-center gap-1.5 px-2.5 py-1 transition-colors',
            expanded && 'border-b border-surface-border',
          )}
        >
          <button
            type="button"
            data-testid="background-work-dock-toggle"
            aria-expanded={expanded}
            onClick={toggleDrawer}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-0.5 text-left text-caption outline-none focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11"
          >
            {summary.running > 0 ? (
              <Loader2
                className="size-3.5 shrink-0 animate-spin text-primary-text motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <Layers
                className={cn(
                  'size-3.5 shrink-0',
                  summary.attention > 0
                    ? 'text-warning'
                    : summary.failed > 0
                      ? 'text-error'
                      : 'text-muted-foreground',
                )}
                aria-hidden="true"
              />
            )}
            <span className="shrink-0 font-medium text-foreground">
              后台任务
            </span>
            <span className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-muted-foreground tabular-nums">
              {summary.attention > 0 && (
                <span className="font-medium text-warning">
                  · {summary.attention} 个等你处理
                </span>
              )}
              {summary.failed > 0 && (
                <span className="font-medium text-error">
                  · {summary.failed} 个失败
                </span>
              )}
              {summary.running > 0 && <span>· {summary.running} 个进行中</span>}
              {!hasActive && summary.failed === 0 && (
                <span>· {summary.total} 个已结束</span>
              )}
            </span>
            <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-micro text-faint-foreground">
              <span className="hidden sm:inline">
                {expanded ? '收起' : `展开 (${items.length})`}
              </span>
              {expanded ? (
                <ChevronDown className="size-3.5" aria-hidden="true" />
              ) : (
                <ChevronUp className="size-3.5" aria-hidden="true" />
              )}
            </span>
          </button>

          <IconButton
            label="在侧栏打开后台任务"
            icon={<PanelRight />}
            size="icon-xs"
            onClick={openPanel}
            className="text-muted-foreground"
          />
        </div>

        {expanded && (
          <div
            data-testid="background-work-dock-list"
            className={cn(
              isOverflowList &&
                'max-h-[min(36vh,20rem)] overflow-y-auto hc-scroll-pane phone:max-h-[28vh]',
            )}
          >
            <div
              role="list"
              aria-label="后台任务列表"
              className="divide-y divide-surface-border"
            >
              {items.map((entry) => (
                <UnifiedDockRow
                  key={entry.key}
                  groupJid={groupJid}
                  sessionId={sessionId}
                  entry={entry}
                  nowMs={nowMs}
                  navigate={navigate}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
