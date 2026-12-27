import { Link } from 'react-router-dom';
import { Info } from 'lucide-react';
import { IconButton, InfoTip } from '@/components/common';
import { chatHref } from '@/lib/chat-navigation';
import type { MonitorGroupStatus } from '@/stores/monitor';
import { formatMonitorGroup, runState } from './formatMonitorGroup';
import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { ProviderSwitcher } from './ProviderSwitcher';

interface GroupStatusCardProps {
  group: MonitorGroupStatus;
}

export function GroupRunBadge({ group }: GroupStatusCardProps) {
  const { label, dot } = runState(group);
  return (
    <Badge variant="outline" dot={dot}>
      {label}
    </Badge>
  );
}

export function GroupIdentity({ group }: GroupStatusCardProps) {
  const { workspace, session, folder } = formatMonitorGroup(group);
  const host = group.executionMode === 'host';
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center gap-1.5 text-body font-medium text-foreground">
        <span
          className="min-w-0 whitespace-normal [overflow-wrap:anywhere] @[720px]:line-clamp-2"
          title={workspace}
        >
          {folder && group.sessionId ? (
            <Link
              className="hover:text-primary-text hover:underline"
              to={chatHref(folder, group.sessionId)}
              aria-label={session ? `${workspace} · ${session}` : workspace}
            >
              {workspace}
            </Link>
          ) : (
            workspace
          )}
        </span>
        <Badge variant={host ? 'info' : 'neutral'}>
          {host ? 'Host' : '容器'}
        </Badge>
        <InfoTip
          content={
            <code className="select-text whitespace-normal [overflow-wrap:anywhere]">
              {group.jid}
            </code>
          }
        >
          <IconButton
            label="查看会话标识"
            icon={<Info />}
            size="icon-xs"
            hideTooltip
          />
        </InfoTip>
      </div>
      {session && (
        <div
          className="whitespace-normal [overflow-wrap:anywhere] text-caption text-muted-foreground @[720px]:line-clamp-2"
          title={session}
        >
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
        <GroupRunBadge group={group} />
      </div>

      <dl className="mt-2 space-y-1 text-caption">
        <Field label="账号">{group.ownerUsername || '-'}</Field>
        <Field label="队列">{group.pendingTasks} 个任务</Field>
        <Field label="进程标识">
          <ProcessName group={group} />
        </Field>
        <Field label="Provider">
          <ProviderSwitcher group={group} />
        </Field>
      </dl>
    </div>
  );
}
