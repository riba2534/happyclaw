import { useNavigate } from 'react-router-dom';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { useIsGuest } from '../../stores/auth';
import { useWorkItemForSession } from '../../stores/work-items';
import { workItemHref, workOriginWords } from '../../lib/team-mode';
import type { AgentInfo } from '../../types';

/**
 * 「团队路由」 or 「#N 工作项」 on a team-mode session (`isTeamSession`) in the
 * session tree, 「#N 后台任务」 on a delegated task's worker. A work item's
 * tag opens its detail.
 */
export function TeamSessionTag({
  workspaceJid,
  session,
  className,
}: {
  workspaceJid: string;
  session: Pick<AgentInfo, 'id' | 'source_kind' | 'work_item_origin'>;
  className?: string;
}) {
  const navigate = useNavigate();
  const isWorker = session.source_kind === 'work_item';
  const isGuest = useIsGuest();
  const item = useWorkItemForSession(
    workspaceJid,
    session.id,
    isWorker && !isGuest,
  );
  const origin = isGuest
    ? undefined
    : (item?.origin ?? session.work_item_origin);
  const noun = origin ? workOriginWords({ origin }).noun : '工作项';
  if (!item)
    return (
      <Badge variant="outline" className={cn('shrink-0', className)}>
        {isWorker ? noun : '团队路由'}
      </Badge>
    );
  return (
    <Badge
      asChild
      variant="outline"
      className={cn(
        'relative z-10 shrink-0 cursor-pointer pointer-coarse:overflow-visible pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-3',
        className,
      )}
    >
      <button
        type="button"
        aria-label={`打开${noun} #${item.seq}`}
        onClick={(event) => {
          event.stopPropagation();
          navigate(workItemHref(item.id));
        }}
      >
        #{item.seq} {noun}
      </button>
    </Badge>
  );
}
