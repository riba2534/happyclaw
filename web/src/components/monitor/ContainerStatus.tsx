import { Server } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { MonitorGroupStatus, SystemStatus } from '../../stores/monitor';
import { StatTile } from './StatTile';

interface ContainerStatusProps {
  status: SystemStatus;
  running: MonitorGroupStatus[];
  /** Single-user host mode: every runner is a host process, with no cap. */
  hostOnly: boolean;
}

export function ContainerStatus({
  status,
  running,
  hostOnly,
}: ContainerStatusProps) {
  const busyContainers = running.filter(
    (g) => g.executionMode === 'container',
  ).length;
  const warm = status.groups.filter(
    (g) => g.active && !g.queryInFlight && !g.pendingTasks,
  ).length;
  const maxConcurrent = status.maxConcurrentContainers;
  const percentage =
    maxConcurrent > 0 ? (100 * busyContainers) / maxConcurrent : 0;
  return (
    <StatTile label="运行中会话" icon={Server} value={running.length}>
      <dl className="space-y-1.5 text-caption tabular-nums">
        <div className="flex min-h-5 items-center justify-between">
          <dt className="text-muted-foreground">保温中会话</dt>
          <dd className="font-medium">{warm}</dd>
        </div>
        {status.activeHostProcesses !== undefined && (
          <div className="flex min-h-5 items-center justify-between">
            <dt className="text-muted-foreground">宿主机进程</dt>
            <dd className="font-medium">{status.activeHostProcesses}</dd>
          </div>
        )}
        {!hostOnly && (
          <>
            <div className="flex min-h-5 items-center justify-between">
              <dt className="text-muted-foreground">容器进程</dt>
              <dd className="font-medium">{status.activeContainers}</dd>
            </div>
            <div className="flex min-h-5 items-center justify-between">
              <dt className="text-muted-foreground">容器并发</dt>
              <dd className="font-medium">
                {busyContainers} / {maxConcurrent}
              </dd>
            </div>
          </>
        )}
      </dl>
      {!hostOnly && maxConcurrent > 0 && (
        <div className="mt-2 h-1.5 rounded-full bg-muted">
          <div
            className={cn(
              'h-full rounded-full transition-all duration-300',
              percentage > 80
                ? 'bg-error'
                : percentage > 60
                  ? 'bg-warning'
                  : 'bg-success',
            )}
            style={{ width: `${Math.min(100, percentage)}%` }}
          />
        </div>
      )}
    </StatTile>
  );
}
