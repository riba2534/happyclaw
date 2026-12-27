import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '@/api/client';
import { useVisibleInterval } from '@/hooks/useVisibleInterval';
import { Activity } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { SystemStatus } from '../../stores/monitor';
import { StatTile } from './StatTile';

interface SystemInfoProps {
  status: SystemStatus;
  /** Single-user host mode has no container image to report. */
  hostOnly?: boolean;
}

/** Extract semver-like version number from strings like "2.1.81 (Claude Code)" */
function extractVersion(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = raw.match(/(\d+\.\d+\.\d+)/);
  return match ? match[1] : null;
}

function VersionBadge({
  current,
  latest,
}: {
  current: string | null | undefined;
  latest: string | null | undefined;
}) {
  const installed = extractVersion(current);
  const available = extractVersion(latest);
  if (!installed || !available) return null;
  const comparison = available.localeCompare(installed, 'en', {
    numeric: true,
  });
  if (comparison < 0) return null;
  return comparison > 0 ? (
    <Badge variant="warning">可更新</Badge>
  ) : (
    <Badge variant="success">最新</Badge>
  );
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-5 items-center justify-between gap-2 text-caption tabular-nums">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
        {children}
      </span>
    </div>
  );
}

export function SystemInfo({ status, hostOnly }: SystemInfoProps) {
  const [connected, setConnected] = useState<boolean>();
  const requests = useRef({ issued: 0, applied: 0 });
  async function refreshChannel() {
    const requestId = ++requests.current.issued;
    let feishu: boolean | undefined;
    try {
      const channels = await api.get<Record<string, boolean>>(
        '/api/channel-accounts/status',
      );
      feishu = channels.feishu;
    } catch {
      feishu = undefined;
    }
    if (requestId <= requests.current.applied) return;
    requests.current.applied = requestId;
    setConnected(feishu);
  }
  useEffect(() => {
    const pending = requests.current;
    void refreshChannel();
    return () => {
      pending.applied = pending.issued;
    };
  }, []);
  useVisibleInterval(refreshChannel, 30000);

  const formatUptime = (seconds: number) => {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);

    if (hours > 0) {
      return `${hours}h ${minutes}m`;
    }
    return `${minutes}m`;
  };

  const versions = status.claudeCodeVersions;

  return (
    <StatTile
      label="系统与版本"
      icon={Activity}
      value={hostOnly ? '单人宿主机' : '多人模式'}
    >
      <div className="space-y-1.5">
        <InfoRow label="运行时间">
          <span className="tabular-nums">{formatUptime(status.uptime)}</span>
        </InfoRow>

        {versions !== undefined && (
          <>
            {versions?.latest && (
              <InfoRow label="最新版本">
                <Badge variant="neutral" className="max-w-full font-mono">
                  {versions.latest}
                </Badge>
              </InfoRow>
            )}
            <InfoRow label="宿主机">
              <span className="truncate font-mono">
                {extractVersion(versions?.host) || '未知'}
              </span>
              <VersionBadge
                current={versions?.host}
                latest={versions?.latest}
              />
            </InfoRow>
            {!hostOnly && (
              <InfoRow label="容器">
                <span className="truncate font-mono">
                  {versions?.container
                    ? extractVersion(versions.container) || versions.container
                    : '未构建'}
                </span>
                {versions?.container && (
                  <VersionBadge
                    current={versions.container}
                    latest={versions?.latest}
                  />
                )}
              </InfoRow>
            )}
          </>
        )}

        <InfoRow label="飞书连接">
          <Badge variant="outline" dot={connected ? 'success' : 'muted'}>
            {connected === undefined ? '未知' : connected ? '已连接' : '未连接'}
          </Badge>
        </InfoRow>
      </div>
    </StatTile>
  );
}
