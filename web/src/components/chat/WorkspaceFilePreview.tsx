import {
  lazy,
  Suspense,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Check,
  Code,
  Copy,
  Download,
  Eye,
  FileText,
  Loader2,
  Music,
  Table2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { IconButton } from '@/components/common/IconButton';
import {
  SegmentedControl,
  type SegmentedOption,
} from '@/components/common/SegmentedControl';
import { ScrollEdgeAffordance } from '@/components/common/ScrollEdgeAffordance';
import { useMediaFailure } from '@/hooks/useMediaFailure';
import { useScrollIsolation } from '@/hooks/useScrollIsolation';
import { useWorkspaceFileScope, type FileEntry } from '../../stores/files';
import { workspaceJidOf } from '../../lib/session-jid';
import {
  classifyFilePreview,
  clipSource,
  fileFormatBadge,
  formatJsonPretty,
  highlightLanguageForFile,
  isTsvFile,
  parseDelimitedTable,
  type FilePreviewKind,
} from '../../lib/file-preview';
import { fileErrorMessage } from '../../lib/file-errors';
import { buildWorkspaceFileUrl } from '../../utils/markdownImageSrc';
import { copyToClipboard } from '../../utils/clipboard';
import { ImageLightbox } from './ImageLightbox';
import { MediaOverlay, OfficePreview, PdfPreview } from './OfficePreview';
import {
  PREVIEW_FRAME_CLASS,
  PREVIEW_SHELL_CLASS,
  PreviewDialog,
} from './PreviewDialog';
import { PreviewNotice } from './PreviewNotice';

const HighlightedCodeBlock = lazy(() =>
  import('./HighlightedCodeBlock').then((m) => ({
    default: m.HighlightedCodeBlock,
  })),
);

const LazyMarkdownRenderer = lazy(() =>
  import('./MarkdownRenderer').then((m) => ({
    default: m.MarkdownRenderer,
  })),
);

const PREVIEW_HEADER_CLASS =
  'grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2 border-b border-surface-border px-3 py-2 sm:flex sm:h-12 sm:justify-between sm:gap-2 sm:px-4 sm:py-0';
const PREVIEW_FOOTER_CLASS =
  'hidden shrink-0 border-t border-surface-border px-4 py-1.5 text-caption text-muted-foreground sm:flex sm:items-center sm:justify-between';

const MARKDOWN_VIEW_OPTIONS: SegmentedOption<'rich' | 'raw'>[] = [
  { value: 'rich', label: '预览', icon: Eye },
  { value: 'raw', label: '源码', icon: Code },
];

const CSV_VIEW_OPTIONS: SegmentedOption<'rich' | 'raw'>[] = [
  { value: 'rich', label: '表格', icon: Table2 },
  { value: 'raw', label: '源码', icon: Code },
];

const JSON_VIEW_OPTIONS: SegmentedOption<'rich' | 'raw'>[] = [
  { value: 'rich', label: '格式化', icon: Eye },
  { value: 'raw', label: '原样', icon: Code },
];

export interface WorkspaceFilePreviewProps {
  groupJid: string;
  filePath: string;
  fileName: string;
  agentId?: string;
  downloading?: boolean;
  onClose: () => void;
  onDownload: () => void;
}

/** What `/files/content/` alone refuses. */
const TEXT_PREVIEW_ERRORS: Record<number, string> = {
  400: '此文件暂不支持在线文本预览',
  413: '文件超过 10 MB，无法在线预览，请下载后查看',
};

/**
 * A file's text from `/files/content/`, which caps the size. There is no
 * falling back to `/files/preview/`: it streams a file of any size.
 * The server returns `Cache-Control: private, no-cache` + weak `ETag`, so the
 * browser's native HTTP cache handles `If-None-Match` / `304` revalidation
 * without showing stale content.
 */
async function fetchTextForPreview(
  baseJid: string,
  filePath: string,
  agentId: string | undefined,
  signal: AbortSignal,
): Promise<string> {
  let status = 0;
  try {
    const res = await fetch(
      buildWorkspaceFileUrl('content', filePath, baseJid, agentId),
      { credentials: 'include', signal },
    );
    if (res.ok) return ((await res.json()) as { content: string }).content;
    status = res.status;
  } catch {
    // No answer, or one cut off midway.
  }
  throw new Error(
    fileErrorMessage(
      status,
      TEXT_PREVIEW_ERRORS[status] ?? `加载文件失败 (${status})`,
    ),
  );
}

function CsvTablePreview({ raw, tsv }: { raw: string; tsv: boolean }) {
  const parsed = useMemo(
    () => parseDelimitedTable(raw, tsv ? '\t' : ','),
    [raw, tsv],
  );

  if (parsed.headers.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-body text-muted-foreground">
        表格为空
      </div>
    );
  }

  return (
    <div className="space-y-2" data-hc-csv-preview="">
      {/* No scroll container of its own, so the header sticks in the pane;
          its offset undoes the pane's padding (p-4 sm:p-5), and it stays above
          the pane's edge fade. */}
      <div className="w-max min-w-full overflow-clip rounded-lg border border-surface-border">
        <table className="min-w-full border-separate border-spacing-0 text-left font-sans text-caption">
          <thead className="sticky -top-4 z-20 bg-muted sm:-top-5">
            <tr>
              <th className="w-10 border-r border-b border-surface-border px-2.5 py-2 text-right font-mono text-micro font-medium text-faint-foreground select-none">
                #
              </th>
              {parsed.headers.map((header, idx) => (
                <th
                  key={idx}
                  className="border-b border-surface-border px-3 py-2 font-medium whitespace-nowrap text-foreground"
                >
                  {header || `列 ${idx + 1}`}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {parsed.rows.map((row, rowIdx) => (
              <tr
                key={rowIdx}
                className="odd:bg-transparent even:bg-muted/25 hover:bg-surface-hover/60"
              >
                <td className="border-r border-b border-surface-border px-2.5 py-1.5 text-right font-mono text-micro text-faint-foreground select-none">
                  {rowIdx + 1}
                </td>
                {row.map((cell, cellIdx) => (
                  <td
                    key={cellIdx}
                    className="max-w-[20rem] border-b border-surface-border px-3 py-1.5 align-top whitespace-nowrap text-foreground"
                  >
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-micro text-muted-foreground">
        {parsed.truncated
          ? `已显示前 ${parsed.rows.length} 行（共 ${parsed.totalRows} 行），完整数据请下载原文件。`
          : `共 ${parsed.totalRows} 行 × ${parsed.headers.length} 列`}
      </p>
    </div>
  );
}

function RichTextFilePreview({
  baseJid,
  filePath,
  fileName,
  kind,
  agentId,
  downloading = false,
  onClose,
  onDownload,
}: {
  baseJid: string;
  filePath: string;
  fileName: string;
  kind: Extract<FilePreviewKind, 'markdown' | 'csv' | 'json' | 'code' | 'text'>;
  agentId?: string;
  downloading?: boolean;
  onClose: () => void;
  onDownload: () => void;
}) {
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'rich' | 'raw'>('rich');
  const [copied, setCopied] = useState(false);
  const overlayRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useScrollIsolation(overlayRef);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setContent(null);
    setViewMode('rich');

    fetchTextForPreview(baseJid, filePath, agentId, controller.signal)
      .then((text) => {
        if (!controller.signal.aborted) {
          setContent(text);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : '加载文件内容失败');
        setLoading(false);
      });

    return () => controller.abort();
  }, [baseJid, filePath, agentId]);

  const deferredContent = useDeferredValue(content);
  const deferredViewMode = useDeferredValue(viewMode);

  const jsonResult = useMemo(
    () =>
      kind === 'json' && deferredContent !== null
        ? formatJsonPretty(deferredContent)
        : null,
    [kind, deferredContent],
  );

  const badge = fileFormatBadge(fileName);
  const language = highlightLanguageForFile(fileName);

  const toggleOptions =
    kind === 'markdown'
      ? MARKDOWN_VIEW_OPTIONS
      : kind === 'csv'
        ? CSV_VIEW_OPTIONS
        : kind === 'json' && jsonResult?.valid
          ? JSON_VIEW_OPTIONS
          : null;

  const displayedText =
    kind === 'json' && deferredViewMode === 'rich' && jsonResult?.valid
      ? jsonResult.formatted
      : (deferredContent ?? '');
  const isDeferredStale =
    deferredContent !== content || deferredViewMode !== viewMode;
  const showsSource =
    deferredViewMode === 'raw' || (kind !== 'markdown' && kind !== 'csv');
  const source = useMemo(
    () => (showsSource ? clipSource(displayedText) : { text: '' }),
    [showsSource, displayedText],
  );

  const handleCopy = async () => {
    if (deferredContent === null || isDeferredStale) return;
    try {
      await copyToClipboard(displayedText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('复制失败');
    }
  };

  return (
    <PreviewDialog
      ref={overlayRef}
      title={fileName}
      onClose={onClose}
      overlayClassName="bg-black/55"
      className={PREVIEW_FRAME_CLASS}
    >
      <div className={PREVIEW_SHELL_CLASS} onClick={(e) => e.stopPropagation()}>
        {/* Header: 2 rows on narrow phones so the filename never gets crushed; 1 row on desktop. */}
        <div className={PREVIEW_HEADER_CLASS} data-hc-preview-toolbar="">
          <div className="flex min-w-0 items-center gap-2 sm:flex-1">
            <FileText
              className="size-4 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
            <span
              className="truncate text-title-sm text-foreground"
              title={fileName}
            >
              {fileName}
            </span>
            {badge && (
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-micro font-medium tracking-wide text-muted-foreground">
                {badge}
              </span>
            )}
          </div>

          <IconButton
            label="关闭预览"
            hideTooltip
            icon={<X className="size-4.5" />}
            size="icon"
            onClick={onClose}
            className="justify-self-end text-muted-foreground pointer-coarse:size-11 sm:order-3"
          />

          <div className="col-span-2 flex min-w-0 items-center justify-between gap-1.5 sm:order-2 sm:col-span-1 sm:shrink-0 sm:justify-end">
            <div className="min-w-0">
              {toggleOptions && !loading && !error && (
                <SegmentedControl
                  size="sm"
                  options={toggleOptions}
                  value={viewMode}
                  onChange={(next) =>
                    setViewMode(next === 'raw' ? 'raw' : 'rich')
                  }
                  label="预览模式"
                />
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {content !== null && !loading && !error && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleCopy}
                  disabled={isDeferredStale}
                  aria-label="复制内容"
                  className="pointer-coarse:min-h-10"
                >
                  {copied ? (
                    <Check
                      className="size-3.5 text-primary-text"
                      aria-hidden="true"
                    />
                  ) : (
                    <Copy className="size-3.5" aria-hidden="true" />
                  )}
                  <span>{copied ? '已复制' : '复制'}</span>
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                onClick={onDownload}
                disabled={downloading}
                aria-label="下载原文件"
                className="pointer-coarse:min-h-10"
              >
                {downloading ? (
                  <Loader2
                    className="size-3.5 animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <Download className="size-3.5" aria-hidden="true" />
                )}
                <span>{downloading ? '下载中' : '下载'}</span>
              </Button>
            </div>
          </div>
        </div>

        {/* Body */}
        <div className="relative min-h-0 flex-1">
          <div
            ref={scrollRef}
            data-testid="workspace-file-preview-scroll"
            className="hc-scroll-pane h-full overflow-auto p-4 sm:p-5"
          >
            {showsSource && source.notice && (
              <p className="mb-3 text-caption text-muted-foreground">
                {source.notice}
              </p>
            )}
            {loading ? (
              <div className="flex h-full items-center justify-center gap-2 text-body text-muted-foreground">
                <Loader2 className="size-5 animate-spin" aria-hidden="true" />
                <span>正在加载预览...</span>
              </div>
            ) : error ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
                <PreviewNotice message={error} onDownload={onDownload} />
              </div>
            ) : kind === 'markdown' && deferredViewMode === 'rich' ? (
              <div data-preview-select-root data-hc-markdown-preview="">
                <Suspense
                  fallback={
                    <pre className="font-mono text-body whitespace-pre-wrap text-foreground">
                      {deferredContent}
                    </pre>
                  }
                >
                  <LazyMarkdownRenderer
                    content={deferredContent ?? ''}
                    groupJid={baseJid}
                    variant="docs"
                  />
                </Suspense>
              </div>
            ) : kind === 'csv' && deferredViewMode === 'rich' ? (
              <CsvTablePreview
                raw={deferredContent ?? ''}
                tsv={isTsvFile(fileName)}
              />
            ) : kind !== 'text' ? (
              <Suspense
                fallback={
                  <pre className="font-mono text-label whitespace-pre text-foreground">
                    {source.text}
                  </pre>
                }
              >
                <HighlightedCodeBlock
                  content={source.text}
                  language={
                    kind === 'markdown'
                      ? 'markdown'
                      : kind === 'json'
                        ? 'json'
                        : language
                  }
                />
              </Suspense>
            ) : (
              <pre
                data-preview-select-root
                className="font-mono text-body break-words whitespace-pre-wrap text-foreground"
              >
                {source.text}
              </pre>
            )}
          </div>
          <ScrollEdgeAffordance scrollRef={scrollRef} />
        </div>

        <div className={PREVIEW_FOOTER_CLASS}>
          <span className="truncate">{filePath}</span>
          <span>Esc 关闭</span>
        </div>
      </div>
    </PreviewDialog>
  );
}

function SvgFilePreview({
  baseJid,
  filePath,
  fileName,
  agentId,
  onClose,
  onDownload,
}: {
  baseJid: string;
  filePath: string;
  fileName: string;
  agentId?: string;
  onClose: () => void;
  onDownload: () => void;
}) {
  const [svgDataUrl, setSvgDataUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchTextForPreview(baseJid, filePath, agentId, controller.signal)
      .then((text) => {
        if (!controller.signal.aborted) {
          setSvgDataUrl(
            `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`,
          );
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'SVG 预览加载失败');
      });
    return () => controller.abort();
  }, [baseJid, filePath, agentId]);

  if (svgDataUrl) {
    return (
      <ImageLightbox
        images={[svgDataUrl]}
        names={[fileName]}
        initialIndex={0}
        onClose={onClose}
      />
    );
  }

  return (
    <MediaOverlay onClose={onClose} fileName={fileName} card>
      {error ? (
        <PreviewNotice
          fileName={fileName}
          message={error}
          onDownload={onDownload}
        />
      ) : (
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      )}
    </MediaOverlay>
  );
}

/**
 * Unified in-app workspace file previewer shared by chat Markdown links,
 * `send_file` attachment cards, and the file panel.
 */
export function WorkspaceFilePreview({
  groupJid,
  filePath,
  fileName,
  agentId,
  downloading = false,
  onClose,
  onDownload,
}: WorkspaceFilePreviewProps) {
  const baseJid = workspaceJidOf(groupJid);
  const fileScopeAgentId = useWorkspaceFileScope(baseJid);
  const effectiveAgentId = agentId || fileScopeAgentId;
  const previewUrl = buildWorkspaceFileUrl(
    'preview',
    filePath,
    baseJid,
    effectiveAgentId,
  );

  const { failure, onError } = useMediaFailure(
    previewUrl,
    '浏览器无法播放这个文件，请下载后查看',
  );

  const fileEntry: FileEntry = {
    name: fileName,
    path: filePath,
    type: 'file',
    size: 0,
    modifiedAt: '',
    isSystem: false,
  };

  const kind = classifyFilePreview(fileName);

  if (kind === 'image') {
    if (fileName.toLowerCase().endsWith('.svg')) {
      return (
        <SvgFilePreview
          baseJid={baseJid}
          filePath={filePath}
          fileName={fileName}
          agentId={effectiveAgentId}
          onClose={onClose}
          onDownload={onDownload}
        />
      );
    }
    return (
      <ImageLightbox
        images={[previewUrl]}
        names={[fileName]}
        initialIndex={0}
        onClose={onClose}
      />
    );
  }

  if (kind === 'pdf') {
    return (
      <PdfPreview
        src={previewUrl}
        file={fileEntry}
        onClose={onClose}
        onDownload={onDownload}
      />
    );
  }

  if (kind === 'office') {
    return (
      <OfficePreview
        groupJid={baseJid}
        file={fileEntry}
        agentId={effectiveAgentId}
        onClose={onClose}
        onDownload={onDownload}
      />
    );
  }

  if (kind === 'video' && failure) {
    return (
      <MediaOverlay onClose={onClose} fileName={fileName} card>
        <PreviewNotice
          fileName={fileName}
          message={failure}
          onDownload={onDownload}
        />
      </MediaOverlay>
    );
  }

  if (kind === 'video') {
    return (
      <MediaOverlay
        onClose={onClose}
        fileName={fileName}
        bgOpacity="90"
        action={
          <Button
            type="button"
            size="sm"
            onClick={onDownload}
            disabled={downloading}
            aria-label="下载原文件"
            className="pointer-coarse:min-h-11"
          >
            {downloading ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <Download className="size-4" aria-hidden="true" />
            )}
            {downloading ? '下载中' : '下载'}
          </Button>
        }
      >
        <video
          src={previewUrl}
          onError={onError}
          controls
          autoPlay
          playsInline
          tabIndex={0}
          className="max-h-[85vh] max-w-[90vw] rounded-lg"
          onClick={(e) => e.stopPropagation()}
        />
      </MediaOverlay>
    );
  }

  if (kind === 'audio') {
    return (
      <PreviewDialog
        title={`播放 ${fileName}`}
        onClose={onClose}
        overlayClassName="bg-black/60"
        className="top-1/2 left-1/2 w-[min(92vw,24rem)] -translate-x-1/2 -translate-y-1/2"
      >
        <div
          className="flex flex-col items-center gap-4 rounded-xl border border-surface-border bg-surface-raised p-6 shadow-floating"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex w-full items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Music
                className="size-4 shrink-0 text-primary-text"
                aria-hidden="true"
              />
              <span className="truncate text-title-sm text-foreground">
                {fileName}
              </span>
            </div>
            <IconButton
              label="关闭预览"
              hideTooltip
              icon={<X className="size-4" />}
              size="icon-sm"
              onClick={onClose}
              className="text-muted-foreground"
            />
          </div>
          {failure ? (
            <p className="text-body text-foreground">{failure}</p>
          ) : (
            <audio
              src={previewUrl}
              onError={onError}
              controls
              autoPlay
              tabIndex={0}
              className="w-full"
            />
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onDownload}
            disabled={downloading}
            className="w-full pointer-coarse:min-h-11"
          >
            {downloading ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <Download className="size-4" aria-hidden="true" />
            )}
            {downloading ? '下载中' : '下载原文件'}
          </Button>
        </div>
      </PreviewDialog>
    );
  }

  if (
    kind === 'markdown' ||
    kind === 'csv' ||
    kind === 'json' ||
    kind === 'code' ||
    kind === 'text'
  ) {
    return (
      <RichTextFilePreview
        baseJid={baseJid}
        filePath={filePath}
        fileName={fileName}
        kind={kind}
        agentId={effectiveAgentId}
        downloading={downloading}
        onClose={onClose}
        onDownload={onDownload}
      />
    );
  }

  return (
    <MediaOverlay onClose={onClose} fileName={fileName} card>
      <PreviewNotice
        icon={FileText}
        fileName={fileName}
        message="此文件类型暂不支持在线预览，请直接下载查看。"
        onDownload={onDownload}
      />
    </MediaOverlay>
  );
}
