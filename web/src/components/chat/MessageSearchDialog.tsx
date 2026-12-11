import { useMemo, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog';
import { Kbd } from '@/components/ui/kbd';
import { indexMessages, searchMessages } from '@/lib/message-search';
import type { Message } from '@/stores/chat';
import { useIsPhone } from '../layout/phone';

interface MessageSearchDialogProps {
  open: boolean;
  messages: readonly Message[];
  hasMore: boolean;
  onLoadMore: () => Promise<boolean>;
  onClose: () => void;
  onJump: (messageId: string) => void;
}

const PAGE_SIZE = 30;
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function messageTime(value: string) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? timeFormat.format(time) : '';
}

export function MessageSearchDialog({
  open,
  messages,
  hasMore,
  onLoadMore,
  onClose,
  onJump,
}: MessageSearchDialogProps) {
  const isPhone = useIsPhone();
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [pageState, setPageState] = useState<'idle' | 'loading' | 'failed'>(
    'idle',
  );
  const entries = useMemo(() => indexMessages(messages), [messages]);
  const hits = useMemo(() => searchMessages(entries, query), [entries, query]);
  const searching = !!query.trim();

  async function loadEarlier() {
    setPageState('loading');
    setPageState((await onLoadMore()) ? 'idle' : 'failed');
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        showCloseButton={isPhone}
        autoFocusOnPhone
        className="top-[15%] max-h-[82dvh] translate-y-0 grid-rows-[minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-xl p-0 sm:max-w-xl phone:h-[calc(var(--vvh,100dvh)-3rem)]"
      >
        <DialogTitle className="sr-only">查找消息</DialogTitle>
        <DialogDescription className="sr-only">
          在当前会话中选择一条提问或回复，跳到对应的消息。
        </DialogDescription>
        <Command label="搜索提问和回复" loop shouldFilter={false}>
          <CommandInput
            value={query}
            onValueChange={(value) => {
              setQuery(value);
              setLimit(PAGE_SIZE);
            }}
            placeholder="搜索提问和回复…"
            enterKeyHint="go"
            className="phone:pr-8"
            trailing={isPhone ? undefined : <Kbd>Esc</Kbd>}
          />
          <div
            role="status"
            className="shrink-0 px-4 pt-2.5 pb-1 text-caption text-muted-foreground"
          >
            {searching ? `${hits.length} 条匹配消息` : '最近提问'}
          </div>
          <CommandList
            label={searching ? '匹配消息' : '最近提问'}
            className="phone:max-h-none phone:flex-1"
          >
            <CommandEmpty>
              {searching ? '没有找到匹配的消息' : '没有可显示的提问'}
            </CommandEmpty>
            {hits.slice(0, limit).map((hit) => (
              <CommandItem
                key={hit.id}
                value={hit.id}
                onSelect={() => onJump(hit.id)}
                className="h-auto flex-col items-stretch gap-0.5 py-2 phone:h-auto"
              >
                <span className="flex items-center justify-between gap-2 text-caption text-muted-foreground">
                  {hit.reply ? '回复' : '提问'}
                  <time dateTime={hit.timestamp}>
                    {messageTime(hit.timestamp)}
                  </time>
                </span>
                <span className="line-clamp-2 break-words">
                  {hit.before}
                  {hit.match && (
                    <mark className="rounded-xs bg-primary/15 font-medium text-primary-text">
                      {hit.match}
                    </mark>
                  )}
                  {hit.after}
                </span>
              </CommandItem>
            ))}
          </CommandList>
        </Command>
        <div className="flex min-h-10 items-center justify-between gap-2 border-t border-surface-border pr-2 pl-4 text-caption text-muted-foreground phone:min-h-12">
          {pageState === 'failed' && hasMore ? (
            <span role="alert" className="text-error">
              加载失败，请重试
            </span>
          ) : (
            <span>仅查找本会话已加载的消息</span>
          )}
          {hits.length > limit ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setLimit(limit + PAGE_SIZE)}
            >
              显示更多结果
            </Button>
          ) : hasMore ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pageState === 'loading'}
              onClick={loadEarlier}
            >
              {pageState === 'loading' ? '加载中…' : '加载更早的消息'}
            </Button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
