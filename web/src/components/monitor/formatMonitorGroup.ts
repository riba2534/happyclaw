import type { MonitorGroupStatus } from '@/stores/monitor';

export function hasPending(group: MonitorGroupStatus) {
  return group.pendingTasks > 0 || group.pendingMessages;
}

export function runPriority(group: MonitorGroupStatus) {
  return group.active ? 0 : hasPending(group) ? 1 : 2;
}

export function formatMonitorGroup(group: MonitorGroupStatus) {
  const folder = group.workspaceFolder || group.groupFolder;
  const workspace =
    group.workspaceName?.trim() ||
    folder ||
    group.jid.split('#')[0].replace(/^web:/, '').slice(0, 8);
  const session =
    group.sessionName?.trim() ||
    (group.sessionId ? `会话 ${group.sessionId.slice(0, 8)}` : null);
  return { folder, workspace, session };
}
