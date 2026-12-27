import { formatMonitorGroup } from './formatMonitorGroup';
import { ListOrdered } from 'lucide-react';
import { SystemStatus } from '../../stores/monitor';
import { StatTile } from './StatTile';

interface QueueStatusProps {
  status: SystemStatus;
}

export function QueueStatus({ status }: QueueStatusProps) {
  const groupsWithQueue = status.groups.filter(
    (group) => group.pendingTasks > 0,
  );
  const pendingTasks = groupsWithQueue.reduce(
    (total, group) => total + group.pendingTasks,
    0,
  );

  return (
    <StatTile
      label="有排队任务的会话"
      icon={ListOrdered}
      value={groupsWithQueue.length}
    >
      <div>
        <div className="text-caption text-muted-foreground">
          {pendingTasks
            ? `共 ${pendingTasks} 个任务待处理`
            : '当前无待处理任务'}
        </div>

        {groupsWithQueue.length > 0 && (
          <div className="mt-2 space-y-1">
            {groupsWithQueue.slice(0, 3).map((group) => {
              const { workspace, session } = formatMonitorGroup(group);
              const label = session ? `${workspace} · ${session}` : workspace;
              return (
                <div
                  key={group.jid}
                  className="flex items-center justify-between gap-2 text-caption"
                >
                  <span
                    title={label}
                    className="min-w-0 line-clamp-2 [overflow-wrap:anywhere] text-muted-foreground"
                  >
                    {label}
                  </span>
                  <span className="shrink-0 font-medium text-foreground tabular-nums">
                    {group.pendingTasks} 个任务
                  </span>
                </div>
              );
            })}
            {groupsWithQueue.length > 3 && (
              <div className="text-caption text-muted-foreground">
                还有 {groupsWithQueue.length - 3} 个会话
              </div>
            )}
          </div>
        )}
      </div>
    </StatTile>
  );
}
