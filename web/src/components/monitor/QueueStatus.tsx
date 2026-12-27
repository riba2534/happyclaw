import { formatMonitorGroup, hasPending } from './formatMonitorGroup';
import { ListOrdered } from 'lucide-react';
import { SystemStatus } from '../../stores/monitor';
import { StatTile } from './StatTile';

interface QueueStatusProps {
  status: SystemStatus;
}

export function QueueStatus({ status }: QueueStatusProps) {
  const groupsWithQueue = (status.groups ?? []).filter(hasPending);

  return (
    <StatTile
      label="队列与待处理"
      icon={ListOrdered}
      value={status.queueLength}
    >
      <div>
        <div className="text-caption text-muted-foreground">
          {groupsWithQueue.length
            ? `${groupsWithQueue.length} 个会话有待处理任务或消息`
            : '当前无待处理会话'}
        </div>

        {groupsWithQueue.length > 0 && (
          <div className="mt-2 space-y-1">
            {groupsWithQueue.slice(0, 3).map((group) => {
              const { workspace, session } = formatMonitorGroup(group);
              return (
                <div
                  key={group.jid}
                  className="flex items-center justify-between gap-2 text-caption"
                >
                  <span
                    title={group.jid}
                    className="min-w-0 truncate text-muted-foreground"
                  >
                    {session ? `${workspace} · ${session}` : workspace}
                  </span>
                  <span className="shrink-0 font-medium text-foreground tabular-nums">
                    {[
                      group.pendingTasks > 0 && `${group.pendingTasks} 任务`,
                      group.pendingMessages && '消息',
                    ]
                      .filter(Boolean)
                      .join(' + ')}
                  </span>
                </div>
              );
            })}
            {groupsWithQueue.length > 3 && (
              <div className="text-caption text-muted-foreground">
                还有 {groupsWithQueue.length - 3} 项
              </div>
            )}
          </div>
        )}
      </div>
    </StatTile>
  );
}
