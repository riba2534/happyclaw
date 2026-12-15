import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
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
import { useScrollIsolation } from '@/hooks/useScrollIsolation';
import { useFileStore, type FileEntry } from '../../stores/files';
import { workspaceJidOf } from '../../lib/session-jid';
import {
  classifyFilePreview,
  fileFormatBadge,
  formatJsonPretty,
  highlightLanguageForFile,
  isTsvFile,
  parseDelimitedTable,
  type FilePreviewKind,
} from '../../lib/file-preview';
import { buildWorkspaceFileUrl } from '../../utils/markdownImageSrc';
import { copyToClipboard } from '../../utils/clipboard';
import { DownloadError, downloadFromUrl } from '../../utils/download';
import { withBasePath } from '../../utils/url';
import { toBase64Url } from '../../stores/files';
import { ImageLightbox } from './ImageLightbox';
import { MediaOverlay, OfficePreview, PdfPreview } from './OfficePreview';
import { PreviewDialog } from './PreviewDialog';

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

const PREVIEW_FRAME_CLASS =
  'inset-0 h-[100dvh] w-screen sm:left-1/2 sm:top-1/2 sm:h-[90vh] sm:w-[calc(100vw-2rem)] sm:max-w-4xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:supports-[height:100dvh]:h-[90dvh]';
const PREVIEW_SHELL_CLASS =
  'flex h-full w-full flex-col bg-surface-raised [--md-table-bg:var(--surface-raised)] sm:animate-in sm:rounded-xl sm:shadow-floating sm:ring-1 sm:ring-foreground/10 sm:duration-200 sm:zoom-in-95';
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
  onClose: () => void;
  onDownload?: () => void;
}

function buildContentUrl(
  baseJid: string,
  filePath: string,
  agentId?: string,
): string {
  const encoded = toBase64Url(filePath);
  const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
  return withBasePath(
    `/api/groups/${encodeURIComponent(baseJid)}/files/content/${encoded}${query}`,
  );
}

/**
 * Fetch text content for preview: prefers the structured `/files/content/`
 * JSON endpoint and falls back to `/files/preview/` plain text when a file has
 * an extension outside TEXT_EXTENSIONS or in lightweight preview mocks.
 */
async function fetchTextForPreview(
  baseJid: string,
  filePath: string,
  previewUrl: string,
  agentId: string | undefined,
  signal: AbortSignal,
): Promise<string> {
  const contentUrl = buildContentUrl(baseJid, filePath, agentId);
  const contentRes = await fetch(contentUrl, {
    credentials: 'include',
    signal,
  });
  if (contentRes.ok) {
    const data = (await contentRes.json()) as { content?: unknown };
    if (typeof data.content === 'string') return data.content;
  }

  // Fallback to `/files/preview/` when `/files/content/` does not support the
  // extension (400) or is not mocked (404).
  if (contentRes.status === 400 || contentRes.status === 404) {
    const previewRes = await fetch(previewUrl, {
      credentials: 'include',
      signal,
    });
    if (previewRes.ok) {
      const ct = (previewRes.headers.get('content-type') || '').toLowerCase();
      if (
        !ct ||
        ct.startsWith('text/') ||
        ct.includes('json') ||
        ct.includes('xml') ||
        ct.includes('javascript') ||
        ct.includes('yaml')
      ) {
        return await previewRes.text();
      }
    }
  }

  if (contentRes.status === 404) {
    throw new Error('文件不存在或已被移除');
  }
  if (contentRes.status === 403) {
    throw new Error('没有权限查看此文件');
  }
  throw new Error('此文件暂不支持在线文本预览');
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
      <div className="overflow-x-auto rounded-lg border border-surface-border">
        <table className="min-w-full border-separate border-spacing-0 text-left font-sans text-caption">
          <thead className="sticky top-0 z-10 bg-muted/80 backdrop-blur-xs">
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
  previewUrl,
  agentId,
  onClose,
  onDownload,
}: {
  baseJid: string;
  filePath: string;
  fileName: string;
  kind: Extract<FilePreviewKind, 'markdown' | 'csv' | 'json' | 'code' | 'text'>;
  previewUrl: string;
  agentId?: string;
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

    fetchTextForPreview(
      baseJid,
      filePath,
      previewUrl,
      agentId,
      controller.signal,
    )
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
  }, [baseJid, filePath, previewUrl, agentId]);

  const jsonResult = useMemo(
    () =>
      kind === 'json' && content !== null ? formatJsonPretty(content) : null,
    [kind, content],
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
    kind === 'json' && viewMode === 'rich' && jsonResult?.valid
      ? jsonResult.formatted
      : (content ?? '');

  const handleCopy = async () => {
    if (content === null) return;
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
                aria-label="下载原文件"
                className="pointer-coarse:min-h-10"
              >
                <Download className="size-3.5" aria-hidden="true" />
                <span>下载</span>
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
            {loading ? (
              <div className="flex h-full items-center justify-center gap-2 text-body text-muted-foreground">
                <Loader2 className="size-5 animate-spin" aria-hidden="true" />
                <span>正在加载预览...</span>
              </div>
            ) : error ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 text-center text-muted-foreground">
                <AlertCircle
                  className="size-8 text-faint-foreground"
                  aria-hidden="true"
                />
                <p className="text-body text-foreground">{error}</p>
                <Button type="button" onClick={onDownload}>
                  <Download className="size-4" aria-hidden="true" />
                  下载原文件
                </Button>
              </div>
            ) : kind === 'markdown' && viewMode === 'rich' ? (
              <div data-preview-select-root data-hc-markdown-preview="">
                <Suspense
                  fallback={
                    <pre className="font-mono text-body whitespace-pre-wrap text-foreground">
                      {content}
                    </pre>
                  }
                >
                  <LazyMarkdownRenderer
                    content={content ?? ''}
                    groupJid={baseJid}
                    variant="docs"
                  />
                </Suspense>
              </div>
            ) : kind === 'csv' && viewMode === 'rich' ? (
              <CsvTablePreview raw={content ?? ''} tsv={isTsvFile(fileName)} />
            ) : kind === 'code' ||
              kind === 'json' ||
              (kind === 'markdown' && viewMode === 'raw') ||
              (kind === 'csv' && viewMode === 'raw') ? (
              <Suspense
                fallback={
                  <pre className="font-mono text-[13px] leading-5 whitespace-pre text-foreground">
                    {displayedText}
                  </pre>
                }
              >
                <HighlightedCodeBlock
                  content={displayedText}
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
                {content}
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
  previewUrl,
  agentId,
  onClose,
  onDownload,
}: {
  baseJid: string;
  filePath: string;
  fileName: string;
  previewUrl: string;
  agentId?: string;
  onClose: () => void;
  onDownload: () => void;
}) {
  const [svgDataUrl, setSvgDataUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetchTextForPreview(
      baseJid,
      filePath,
      previewUrl,
      agentId,
      controller.signal,
    )
      .then((text) => {
        if (!controller.signal.aborted) {
          setSvgDataUrl(
            `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`,
          );
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [baseJid, filePath, previewUrl, agentId]);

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
    <MediaOverlay
      onClose={onClose}
      fileName={fileName}
      action={
        <Button
          type="button"
          size="sm"
          onClick={onDownload}
          className="pointer-coarse:min-h-11"
        >
          <Download className="size-4" aria-hidden="true" />
          下载
        </Button>
      }
    >
      <div
        className="flex w-[min(90vw,22rem)] flex-col items-center gap-3 rounded-xl bg-surface-raised p-6 text-center"
        onClick={(e) => e.stopPropagation()}
      >
        {failed ? (
          <>
            <AlertCircle
              className="size-8 text-faint-foreground"
              aria-hidden="true"
            />
            <p className="text-body text-foreground">SVG 预览加载失败</p>
            <Button type="button" onClick={onDownload}>
              <Download className="size-4" aria-hidden="true" />
              下载原文件
            </Button>
          </>
        ) : (
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        )}
      </div>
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
  onClose,
  onDownload,
}: WorkspaceFilePreviewProps) {
  const baseJid = workspaceJidOf(groupJid);
  const fileScopeAgentId = useFileStore((s) =>
    baseJid ? s.fileScope[baseJid] : undefined,
  );
  const effectiveAgentId = agentId || fileScopeAgentId;
  const previewUrl = buildWorkspaceFileUrl(
    'preview',
    filePath,
    baseJid,
    effectiveAgentId,
  );
  const downloadUrl = buildWorkspaceFileUrl(
    'download',
    filePath,
    baseJid,
    effectiveAgentId,
  );

  const handleDownload =
    onDownload ??
    (() => {
      void downloadFromUrl(
        new URL(downloadUrl, window.location.href).href,
        fileName,
      ).catch((err: unknown) => {
        if (err instanceof DownloadError && err.status === 404) {
          toast.error('文件不存在或已被移除');
          return;
        }
        toast.error(err instanceof Error ? err.message : '下载失败');
      });
    });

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
          previewUrl={previewUrl}
          agentId={effectiveAgentId}
          onClose={onClose}
          onDownload={handleDownload}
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
        onDownload={handleDownload}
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
        onDownload={handleDownload}
      />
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
            onClick={handleDownload}
            aria-label="下载原文件"
            className="pointer-coarse:min-h-11"
          >
            <Download className="size-4" aria-hidden="true" />
            下载
          </Button>
        }
      >
        <video
          src={previewUrl}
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
          <audio
            src={previewUrl}
            controls
            autoPlay
            tabIndex={0}
            className="w-full"
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleDownload}
            className="w-full pointer-coarse:min-h-11"
          >
            <Download className="size-4" aria-hidden="true" />
            下载原文件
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
        previewUrl={previewUrl}
        agentId={effectiveAgentId}
        onClose={onClose}
        onDownload={handleDownload}
      />
    );
  }

  return (
    <MediaOverlay onClose={onClose} fileName={fileName}>
      <div
        className="flex w-[min(90vw,24rem)] flex-col items-center gap-3 rounded-xl bg-surface-raised p-6 text-center shadow-floating"
        onClick={(e) => e.stopPropagation()}
      >
        <FileText className="size-8 text-muted-foreground" aria-hidden="true" />
        <p className="max-w-full truncate text-body font-medium text-foreground">
          {fileName}
        </p>
        <p className="text-caption text-muted-foreground">
          此文件类型暂不支持在线预览，请直接下载查看。
        </p>
        <Button
          type="button"
          onClick={handleDownload}
          className="pointer-coarse:min-h-11"
        >
          <Download className="size-4" aria-hidden="true" />
          下载原文件
        </Button>
      </div>
    </MediaOverlay>
  );
}
