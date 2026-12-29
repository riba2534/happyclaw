import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { ChevronRight, EyeOff } from 'lucide-react';
import { toast } from 'sonner';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { setWorkspaceHidden } from '../../../lib/sidebar-workspace-fold';
import { useAuthStore } from '../../../stores/auth';
import type { GroupEntry } from '../../../utils/group-utils';

/**
 * Toggle a non-home workspace's local-only hidden state for the signed-in user.
 * Hiding posts a non-blocking toast with one-click undo so it is never confused
 * with deleting or stopping the workspace.
 */
export function toggleWorkspaceHiddenWithNotice(
  userId: string | undefined,
  group: Pick<GroupEntry, 'jid' | 'is_my_home'>,
  displayName: string,
  currentlyHidden: boolean,
): void {
  if (!userId || group.is_my_home) return;
  if (currentlyHidden) {
    setWorkspaceHidden(userId, group.jid, false);
    return;
  }
  setWorkspaceHidden(userId, group.jid, true);
  toast(`已在本机隐藏「${displayName}」`, {
    description: '仅隐藏当前浏览器的侧栏入口，不影响会话、记忆与运行状态',
    action: {
      label: '撤销',
      onClick: () => {
        if (useAuthStore.getState().user?.id === userId) {
          setWorkspaceHidden(userId, group.jid, false);
        }
      },
    },
  });
}

/**
 * Manages the disclosure state of the bottom "本机已隐藏 (N)" section:
 * - Starts collapsed unless the initial route already targets a hidden workspace.
 * - Auto-expands when navigating into a hidden workspace (URL, ⌘K, search),
 *   or once groups finish loading for a hidden initial route.
 * - Stays collapsed if the user explicitly hides the workspace they are already
 *   viewing, so hiding does not bounce the section open.
 * - Resets on account switch or once all hidden workspaces are restored.
 */
export function useHiddenSectionOpen(
  hiddenItems: { group: Pick<GroupEntry, 'jid'> }[],
  hiddenJids: ReadonlySet<string>,
  currentGroupJid: string | null,
  userId: string | undefined,
) {
  const hasActive =
    !!currentGroupJid &&
    hiddenItems.some(({ group }) => group.jid === currentGroupJid);
  const [open, setOpen] = useState(hasActive);
  const prevRef = useRef({
    group: currentGroupJid,
    hidden: hiddenJids,
    hasActive,
    userId,
  });

  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = {
      group: currentGroupJid,
      hidden: hiddenJids,
      hasActive,
      userId,
    };
    if (prev.userId !== userId) {
      setOpen(hasActive);
      return;
    }
    if (hiddenItems.length === 0) {
      setOpen(false);
      return;
    }
    if (
      hasActive &&
      (prev.group !== currentGroupJid ||
        (!prev.hasActive && prev.hidden === hiddenJids))
    ) {
      setOpen(true);
    }
  }, [currentGroupJid, hasActive, hiddenItems.length, hiddenJids, userId]);

  return [open, setOpen, hasActive] as const;
}

/** One-click restore action shown on hidden workspace rows and search hits. */
export function RestoreWorkspaceButton({
  jid,
  displayName,
  onRestore,
  touch = false,
}: {
  jid: string;
  displayName: string;
  onRestore: () => void;
  touch?: boolean;
}) {
  return (
    <button
      type="button"
      data-hc-restore-workspace={jid}
      aria-label={`恢复显示 ${displayName}`}
      onClick={(event) => {
        event.stopPropagation();
        onRestore();
      }}
      className={cn(
        'shrink-0 cursor-pointer rounded font-medium text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40',
        touch
          ? "relative flex h-9 items-center px-2 text-caption before:absolute before:-inset-x-0.5 before:-inset-y-1 before:content-['']"
          : 'px-1.5 py-0.5 text-micro',
      )}
    >
      恢复显示
    </button>
  );
}

/**
 * Restrained, collapsible recovery entry at the bottom of the workspace list
 * (shared across desktop sidebar, narrow window, and phone list).
 */
export function HiddenWorkspacesSection({
  count,
  hasActive,
  runningCount,
  open,
  onOpenChange,
  variant,
  headerTrailing,
  children,
}: {
  count: number;
  hasActive: boolean;
  runningCount: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  variant: 'desktop' | 'narrow' | 'phone';
  headerTrailing?: ReactNode;
  children: ReactNode;
}) {
  const contentId = useId();
  if (count <= 0) return null;
  const isPhone = variant === 'phone';
  const isNarrow = variant === 'narrow';

  return (
    <section
      aria-label="本机已隐藏的工作区"
      data-hc-hidden-workspaces-section
      className={cn(
        'border-t border-surface-border/70',
        isPhone ? 'mt-4 pt-2' : 'pt-2',
      )}
    >
      <div
        className={cn(
          'flex items-center gap-1',
          isPhone && 'pr-3 pl-2',
          isNarrow && 'px-0',
        )}
      >
        <button
          type="button"
          data-hc-hidden-workspaces-toggle
          aria-expanded={open}
          aria-controls={contentId}
          onClick={() => onOpenChange(!open)}
          className={cn(
            'flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left text-muted-foreground outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40',
            isPhone
              ? 'h-12 px-2 text-label font-medium'
              : isNarrow
                ? 'h-11 px-2 text-body font-medium'
                : 'h-8 px-2 text-caption',
          )}
        >
          <ChevronRight
            aria-hidden="true"
            className={cn(
              'size-3.5 shrink-0 text-faint-foreground transition-transform duration-150 motion-reduce:transition-none',
              open && 'rotate-90',
            )}
          />
          <EyeOff
            aria-hidden="true"
            className="size-3.5 shrink-0 text-faint-foreground"
          />
          <span className="min-w-0 truncate">本机已隐藏 ({count})</span>
          {!open && hasActive && (
            <span
              role="img"
              aria-label="包含当前工作区"
              className="size-1.5 shrink-0 rounded-full bg-primary"
            />
          )}
          {!open && runningCount > 0 && (
            <Spinner
              className="ml-auto size-3 shrink-0 text-muted-foreground"
              aria-label={`${runningCount} 个已隐藏工作区运行中`}
            />
          )}
        </button>
        {headerTrailing}
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <m.div
            id={contentId}
            key="hidden-workspaces"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="overflow-hidden"
          >
            <p
              className={cn(
                'text-micro text-faint-foreground',
                isPhone ? 'px-4 pb-1' : 'px-2 pb-1',
              )}
            >
              仅在本机浏览器隐藏，不影响会话、记忆与运行状态
            </p>
            <ul data-hc-hidden-workspaces-list>{children}</ul>
          </m.div>
        )}
      </AnimatePresence>
    </section>
  );
}
