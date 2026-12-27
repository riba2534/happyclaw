import { sessionIdOf, workspaceJidOf } from '@/lib/session-jid';
import type { MonitorGroupStatus } from '@/stores/monitor';

const states = {
  running: { priority: 0, label: '运行中', dot: 'success' },
  queued: { priority: 1, label: '排队中', dot: 'warning' },
  warm: { priority: 2, label: '保温中', dot: 'primary' },
  idle: { priority: 3, label: '空闲', dot: 'muted' },
} as const;

export function runState(group: MonitorGroupStatus) {
  if (group.queryInFlight) return states.running;
  if (group.pendingTasks > 0) return states.queued;
  return group.active ? states.warm : states.idle;
}

export function formatMonitorGroup(group: MonitorGroupStatus) {
  // Only the server's authorized workspaceFolder may be used for navigation.
  const folder = group.workspaceFolder;
  const jid = workspaceJidOf(group.jid);
  const laneId = sessionIdOf(group.jid);
  const workspace =
    group.workspaceName?.trim() ||
    folder ||
    `工作区 ${jid.replace(/^web:/, '').slice(0, 8)}`;
  const session =
    group.sessionName?.trim() || (laneId ? `会话 ${laneId.slice(0, 8)}` : null);
  return { folder, workspace, session };
}
