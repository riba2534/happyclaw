import { useState, useEffect, useRef } from 'react';
import { api } from '@/api/client';
import { apiErrorBody, errorMessageOr } from '@/utils/error';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Spinner } from '@/components/ui/spinner';
import {
  KIND_META,
  memoryConsolidatePreviewPath,
  memoryConsolidateApplyPath,
  type MemoryConsolidationSuggestion as Suggestion,
  type MemoryConsolidationApplyOperation,
  type MemoryConsolidationApplyResult,
  type MemoryConsolidationPreviewResult,
  type MemoryConsolidationProposedItem,
} from './model';

const categories = {
  duplicate: ['重复', 'warning'],
  conflict: ['冲突', 'error'],
  outdated: ['过时', 'neutral'],
} as const;
const actions = { merge: '合并', update: '更新', forget: '遗忘' };
interface Props {
  workspaceJid: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onMutated: () => void;
}

function MemoryText({ item }: { item: MemoryConsolidationProposedItem }) {
  return (
    <div className="space-y-1">
      <Badge variant="outline">{KIND_META[item.kind].label}</Badge>{' '}
      {item.title?.trim() ? (
        <strong>{item.title}</strong>
      ) : (
        <span className="text-muted-foreground">无标题记忆</span>
      )}
      <p className="whitespace-pre-wrap">{item.content}</p>
    </div>
  );
}

const OFFSET_FREE_ISO_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

function formatValidityTimestamp(value: string): string {
  const trimmed = value.trim();
  const normalized = OFFSET_FREE_ISO_RE.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

function formatValidityMeta(item: Suggestion['sourceItems'][number]): string[] {
  const parts: string[] = [];
  if (item.validFrom) {
    parts.push(`生效起 ${formatValidityTimestamp(item.validFrom)}`);
  }
  if (item.validUntil) {
    parts.push(`生效至 ${formatValidityTimestamp(item.validUntil)}`);
  }
  if (item.expiresAt) {
    parts.push(`过期于 ${formatValidityTimestamp(item.expiresAt)}`);
  }
  return parts;
}

function Diff({ suggestion }: { suggestion: Suggestion }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="min-w-0 space-y-2 rounded-lg border border-surface-border bg-surface-selected p-3">
        <h4 className="text-caption text-muted-foreground">
          修改前（来源条目）
        </h4>
        <div className="divide-y divide-surface-border">
          {suggestion.sourceItems.map((item) => {
            const validity = formatValidityMeta(item);
            return (
              <div
                key={item.id}
                className="space-y-1 py-2 first:pt-0 last:pb-0"
              >
                <MemoryText item={item} />
                <p className="text-caption text-faint-foreground">
                  r{item.revision} · {new Date(item.updatedAt).toLocaleString()}
                </p>
                {validity.length > 0 && (
                  <p className="text-caption text-muted-foreground">
                    {validity.join(' · ')}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </div>
      <div className="min-w-0 space-y-2 rounded-lg border border-surface-border bg-primary/10 p-3">
        <h4 className="text-caption text-primary-text">修改后（建议结果）</h4>
        {suggestion.proposedItem ? (
          <MemoryText item={suggestion.proposedItem} />
        ) : (
          <p className="text-warning">
            该条目将被遗忘（仍保留修订记录与审计日志）
          </p>
        )}
        {suggestion.action === 'merge' && (
          <p className="text-caption text-muted-foreground">
            保留第一条记忆，遗忘其余来源条目。
          </p>
        )}
      </div>
    </div>
  );
}

function operation({
  id,
  category,
  action,
  reason,
  sourceItems,
  proposedItem,
}: Suggestion): MemoryConsolidationApplyOperation {
  return {
    id,
    category,
    action,
    reason,
    proposedItem,
    sources: sourceItems.map(({ id, expectedRevision }) => ({
      itemId: id,
      expectedRevision,
    })),
  };
}

const MAX_APPLY_BODY_BYTES = 48 * 1024;

function applyBatches(items: Suggestion[]) {
  const encoder = new TextEncoder();
  const emptyBytes = encoder.encode(JSON.stringify({ operations: [] })).length;
  const batches: MemoryConsolidationApplyOperation[][] = [];
  let batch: MemoryConsolidationApplyOperation[] = [];
  let bytes = emptyBytes;
  for (const op of items.map(operation)) {
    const size = encoder.encode(JSON.stringify(op)).length;
    if (emptyBytes + size > MAX_APPLY_BODY_BYTES)
      throw new Error('单条建议过大，请重新分析');
    if (batch.length && bytes + 1 + size > MAX_APPLY_BODY_BYTES) {
      batches.push(batch);
      batch = [];
      bytes = emptyBytes;
    }
    bytes += size + (batch.length ? 1 : 0);
    batch.push(op);
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export function MemoryConsolidateDialog(props: Props) {
  return props.open ? <Review key={props.workspaceJid} {...props} /> : null;
}

function Review({ workspaceJid, onOpenChange, onMutated }: Props) {
  const [preview, setPreview] = useState<MemoryConsolidationPreviewResult>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<MemoryConsolidationApplyResult>();
  const generation = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const current = ++generation.current;
    setPreview(undefined);
    setError('');
    setSelected([]);
    setFeedback(undefined);
    async function analyze() {
      if (current !== generation.current) return;
      try {
        const data = await api.post<MemoryConsolidationPreviewResult>(
          memoryConsolidatePreviewPath(workspaceJid),
          undefined,
          75000,
        );
        if (current === generation.current) setPreview(data);
      } catch (err) {
        if (current === generation.current)
          setError(
            errorMessageOr(apiErrorBody(err), errorMessageOr(err, '分析失败')),
          );
      }
    }
    // Defer the paid request until the effect survives Strict Mode's cleanup.
    queueMicrotask(() => void analyze());
    return () => {
      generation.current++;
    };
  }, [workspaceJid, attempt]);

  const pending = preview?.suggestions ?? [];
  const chosen = pending.filter((s) => selected.includes(s.id));
  const conflictsBySuggestion = new Map<
    string,
    MemoryConsolidationApplyResult['conflicts']
  >();
  const rejectedBySuggestion = new Map<
    string,
    MemoryConsolidationApplyResult['rejected']
  >();
  if (feedback) {
    for (const c of feedback.conflicts) {
      const targetIds = c.id
        ? [c.id]
        : pending
            .filter((s) => s.sourceItems.some((item) => item.id === c.itemId))
            .map((s) => s.id);
      for (const tid of targetIds) {
        const list = conflictsBySuggestion.get(tid) ?? [];
        list.push(c);
        conflictsBySuggestion.set(tid, list);
      }
    }
    for (const r of feedback.rejected) {
      if (!r.id) continue;
      const list = rejectedBySuggestion.get(r.id) ?? [];
      list.push(r);
      rejectedBySuggestion.set(r.id, list);
    }
  }
  function dismiss(ids: Set<string | undefined>) {
    setPreview(
      (prev) =>
        prev && {
          ...prev,
          suggestions: prev.suggestions.filter((s) => !ids.has(s.id)),
        },
    );
    setSelected((prev) => prev.filter((id) => !ids.has(id)));
  }
  async function apply(items: Suggestion[]) {
    const current = generation.current;
    setBusy(true);
    setError('');
    setFeedback(undefined);
    const result: MemoryConsolidationApplyResult = {
      storeRevision: 0,
      applied: [],
      conflicts: [],
      rejected: [],
    };
    try {
      for (const operations of applyBatches(items)) {
        const chunk = await api.post<MemoryConsolidationApplyResult>(
          memoryConsolidateApplyPath(workspaceJid),
          { operations },
        );
        if (current !== generation.current) return;
        result.storeRevision = chunk.storeRevision;
        result.applied.push(...chunk.applied);
        result.conflicts.push(...chunk.conflicts);
        result.rejected.push(...chunk.rejected);
      }
    } catch (err) {
      if (current === generation.current)
        setError(
          errorMessageOr(apiErrorBody(err), errorMessageOr(err, '应用失败')),
        );
    } finally {
      if (current === generation.current) {
        setBusy(false);
        if (
          result.applied.length ||
          result.conflicts.length ||
          result.rejected.length
        ) {
          dismiss(new Set(result.applied.map((a) => a.id)));
          setFeedback(result);
          if (listRef.current) listRef.current.scrollTop = 0;
          if (result.applied.length) onMutated();
        }
      }
    }
  }
  const retry = () => setAttempt((n) => n + 1);
  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!busy) onOpenChange(value);
      }}
    >
      <DialogContent className="flex max-h-[90dvh] flex-col sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>整理记忆</DialogTitle>
          <DialogDescription>
            仅分析当前工作区已生效的记忆。请核对每条建议，确认后才会修改。
          </DialogDescription>
        </DialogHeader>
        {error && (
          <div role="alert" className="rounded-lg bg-error/10 p-3 text-error">
            {error}{' '}
            {!preview && (
              <Button variant="outline" onClick={retry}>
                重试分析
              </Button>
            )}
          </div>
        )}
        {!preview && !error && (
          <div className="flex items-center justify-center gap-2 py-10">
            <Spinner />
            正在分析工作区记忆…
          </div>
        )}
        {preview && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-caption">
              已分析 {preview.analyzedCount} 条记忆
              {Object.entries(categories).map(([key, [label, variant]]) => (
                <Badge key={key} variant={variant}>
                  {label} {pending.filter((s) => s.category === key).length}
                </Badge>
              ))}
              {preview.filteredSecretCount > 0 && (
                <span className="text-warning">
                  已过滤 {preview.filteredSecretCount} 条含敏感凭据的记忆或建议
                </span>
              )}
            </div>
            <div
              ref={listRef}
              className="min-h-0 space-y-3 overflow-y-auto text-sm [overflow-wrap:anywhere]"
            >
              {feedback && (
                <div
                  role="status"
                  className="space-y-1 rounded-lg bg-surface-selected p-3"
                >
                  <p>已应用 {feedback.applied.length} 条建议</p>
                  {!!feedback.applied.length && (
                    <p className="text-muted-foreground">
                      所有变更均已记录。仍生效的条目可随时从修订记录恢复旧版本。
                    </p>
                  )}
                  {feedback.conflicts.map((c) => (
                    <p key={c.itemId} className="text-warning">
                      版本冲突：{c.itemId}，预期 r{c.expectedRevision}，当前{' '}
                      {c.currentRevision === null
                        ? '已不存在'
                        : 'r' + c.currentRevision}
                      ，请重新分析。
                    </p>
                  ))}
                  {feedback.rejected.map((r, i) => (
                    <p key={i} className="text-error">
                      未应用：{r.message}
                    </p>
                  ))}
                </div>
              )}
              {!pending.length && (
                <p className="py-6 text-center text-muted-foreground">
                  暂无待处理的整理建议
                </p>
              )}
              {pending.map((s) => {
                const cardConflicts = conflictsBySuggestion.get(s.id) ?? [];
                const cardRejected = rejectedBySuggestion.get(s.id) ?? [];
                const cardBorder = cardRejected.length
                  ? 'border-error/50'
                  : cardConflicts.length
                    ? 'border-warning/50'
                    : 'border-surface-border';
                return (
                  <article
                    key={s.id}
                    data-suggestion-id={s.id}
                    className={`space-y-3 rounded-xl border ${cardBorder} bg-surface-raised p-4`}
                  >
                    {(cardConflicts.length > 0 || cardRejected.length > 0) && (
                      <div
                        role="alert"
                        className="space-y-1 rounded-lg bg-surface-selected px-3 py-2 text-caption"
                      >
                        {cardConflicts.map((c, idx) => (
                          <p
                            key={`${c.itemId}-${idx}`}
                            className="text-warning"
                          >
                            版本冲突：预期 r{c.expectedRevision}，当前{' '}
                            {c.currentRevision === null
                              ? '已不存在'
                              : 'r' + c.currentRevision}
                            ，请重新分析。
                          </p>
                        ))}
                        {cardRejected.map((r, idx) => (
                          <p key={idx} className="text-error">
                            未应用：{r.message}
                          </p>
                        ))}
                      </div>
                    )}
                    <div className="flex items-center gap-2">
                      <Checkbox
                        aria-label={'选择建议：' + s.reason}
                        disabled={busy}
                        checked={selected.includes(s.id)}
                        onCheckedChange={(value) =>
                          setSelected((prev) =>
                            value
                              ? [...prev, s.id]
                              : prev.filter((id) => id !== s.id),
                          )
                        }
                      />
                      <Badge variant={categories[s.category][1]}>
                        {categories[s.category][0]}
                      </Badge>
                      <Badge
                        variant={s.action === 'forget' ? 'destructive' : 'info'}
                      >
                        {actions[s.action]}
                      </Badge>
                    </div>
                    <p>{s.reason}</p>
                    <Diff suggestion={s} />
                    <div className="flex justify-end gap-2">
                      <Button
                        disabled={busy}
                        variant="ghost"
                        size="sm"
                        onClick={() => dismiss(new Set([s.id]))}
                      >
                        跳过
                      </Button>
                      <Button
                        disabled={busy}
                        variant="outline"
                        size="sm"
                        onClick={() => void apply([s])}
                      >
                        确认应用
                      </Button>
                    </div>
                  </article>
                );
              })}
            </div>
            <DialogFooter className="flex-wrap">
              <Button disabled={busy} variant="outline" onClick={retry}>
                重新分析
              </Button>
              {!!pending.length && (
                <>
                  <Button
                    disabled={busy}
                    variant="ghost"
                    onClick={() =>
                      setSelected(
                        chosen.length === pending.length
                          ? []
                          : pending.map((s) => s.id),
                      )
                    }
                  >
                    {chosen.length === pending.length ? '取消全选' : '全选'}
                  </Button>
                  <Button
                    disabled={busy || !chosen.length}
                    onClick={() => void apply(chosen)}
                  >
                    {busy && <Spinner />}应用已选 ({chosen.length})
                  </Button>
                </>
              )}
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
