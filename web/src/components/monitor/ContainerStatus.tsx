import { Server } from 'lucide-react';
import { cn } from '@/lib/utils';
import { SystemStatus } from '../../stores/monitor';
import { StatTile } from './StatTile';

interface ContainerStatusProps {
  status: SystemStatus;
  /** Single-user host mode: every runner is a host process, with no cap. */
  hostOnly?: boolean;
}

export function ContainerStatus({ status, hostOnly }: ContainerStatusProps) {
  const activeTotal =
    status.activeTotal ??
    (status.activeHostProcesses ?? 0) + status.activeContainers;
  const maxConcurrent = status.maxConcurrentContainers;
  const percentage =
    maxConcurrent > 0 ? (100 * status.activeContainers) / maxConcurrent : 0;
  return (
    <StatTile label="运行负载" icon={Server} value={activeTotal}>
      <dl className="space-y-1.5 text-caption tabular-nums">
        {(hostOnly || status.activeHostProcesses !== undefined) && (
          <div className="flex min-h-5 items-center justify-between">
            <dt className="text-muted-foreground">宿主机进程</dt>
            <dd className="font-medium">
              {status.activeHostProcesses ?? activeTotal}
            </dd>
          </div>
        )}
        {!hostOnly && (
          <div className="flex min-h-5 items-center justify-between">
            <dt className="text-muted-foreground">Docker 容器</dt>
            <dd className="font-medium">
              {status.activeContainers} / {maxConcurrent}
            </dd>
          </div>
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
