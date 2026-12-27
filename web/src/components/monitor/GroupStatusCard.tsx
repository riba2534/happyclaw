import { Link } from 'react-router-dom';
import { chatHref } from '@/lib/chat-navigation';
import type { MonitorGroupStatus } from '@/stores/monitor';
import { formatMonitorGroup } from './formatMonitorGroup';
import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { ProviderSwitcher } from './ProviderSwitcher';

interface GroupStatusCardProps {
  group: MonitorGroupStatus;
}

export function GroupRunBadge({ active }: { active: boolean }) {
  return active ? (
    <Badge variant="outline" dot="success">
      运行中
    </Badge>
  ) : (
    <Badge variant="outline" dot="muted">
      空闲
    </Badge>
  );
}

export function GroupIdentity({ group }: GroupStatusCardProps) {
  const { workspace, session, folder } = formatMonitorGroup(group);
  const host = group.executionMode === 'host';
  return (
    <div className="min-w-0" title={group.jid}>
      <div className="flex min-w-0 items-center gap-1.5 text-body font-medium text-foreground">
        {folder ? (
          <Link
            className="min-w-0 truncate hover:text-primary-text hover:underline"
            to={chatHref(folder, group.sessionId)}
          >
            {workspace}
          </Link>
        ) : (
          <span className="truncate">{workspace}</span>
        )}
        <Badge variant={host ? 'info' : 'neutral'}>
          {host ? 'Host' : '容器'}
        </Badge>
      </div>
      {session && (
        <div className="truncate text-caption text-muted-foreground">
          {session}
        </div>
      )}
    </div>
  );
}

export function ProcessName({ group }: GroupStatusCardProps) {
  const processName = group.displayName || group.containerName;
  return (
    <span
      className="block min-w-0 max-w-[160px] truncate font-mono text-micro"
      title={processName ?? undefined}
    >
      {processName || '-'}
    </span>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right text-foreground">
        {children}
      </dd>
    </div>
  );
}

/** Compact list row used for the group table on narrow screens. */
export function GroupStatusCard({ group }: GroupStatusCardProps) {
  return (
    <div role="listitem" className="px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <GroupIdentity group={group} />
        <GroupRunBadge active={group.active} />
      </div>

      <dl className="mt-2 space-y-1 text-caption">
        <Field label="账号">{group.ownerUsername || '-'}</Field>
        <Field label="队列">
          {group.pendingTasks} 个任务 /{' '}
          {group.pendingMessages ? '有新消息' : '无新消息'}
        </Field>
        <Field label="进程标识">
          <ProcessName group={group} />
        </Field>
        <Field label="Provider">
          <ProviderSwitcher
            groupFolder={group.workspaceFolder || group.groupFolder}
            currentProviderId={group.selectedProviderId}
            currentProviderName={group.selectedProviderName}
          />
        </Field>
      </dl>
    </div>
  );
}
