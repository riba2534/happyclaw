import { useEffect, useRef, useState } from 'react';
import { Download, ExternalLink, FileText, Loader2, X } from 'lucide-react';
import { FileEntry, toBase64Url, workspaceFilesUrl } from '../../stores/files';
import { withBasePath } from '../../utils/url';
import { buildWorkspaceFileUrl } from '../../utils/markdownImageSrc';
import { fileErrorMessage, headStatus } from '../../lib/file-errors';
import { Button } from '@/components/ui/button';
import { IconButton } from '@/components/common/IconButton';
import { fileFormatBadge } from '@/lib/file-preview';
import { OFFICE_EXTENSIONS } from '@/lib/office-extensions';
import { PreviewDialog } from './PreviewDialog';
import { PreviewCard, PreviewNotice } from './PreviewNotice';

export function isOfficeFile(name: string): boolean {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  return OFFICE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

export function buildPreviewUrl(
  groupJid: string,
  filePath: string,
  route: 'preview' | 'office-preview' = 'preview',
): string {
  return withBasePath(
    workspaceFilesUrl(groupJid, `files/${route}/${toBase64Url(filePath)}`),
  );
}

// ─── Media Overlay (shared shell for image/pdf/video) ──────────

export function MediaOverlay({
  onClose,
  children,
  fileName,
  bgOpacity = '80',
  action,
  card = false,
}: {
  onClose: () => void;
  children: React.ReactNode;
  fileName: string;
  bgOpacity?: string;
  action?: React.ReactNode;
  /**
   * The children go in a card instead of being the media. No file name is
   * laid over it: that would cover the card's button.
   */
  card?: boolean;
}) {
  return (
    <PreviewDialog
      title={fileName}
      onClose={onClose}
      overlayClassName={bgOpacity === '90' ? 'bg-black/90' : 'bg-black/80'}
      className="left-1/2 top-1/2 max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2"
    >
      <div className="fixed top-4 right-4 z-10 flex items-center gap-1.5">
        {action}
        <IconButton
          label="关闭预览"
          hideTooltip
          icon={<X className="size-6" />}
          size="icon-lg"
          onClick={onClose}
          className="rounded-full bg-black/55 text-white/90 backdrop-blur-sm hover:bg-black/75 hover:text-white pointer-coarse:size-11"
        />
      </div>
      {card ? (
        <PreviewCard>{children}</PreviewCard>
      ) : (
        <>
          <div className="fixed bottom-4 left-1/2 max-w-[calc(100vw-2rem)] -translate-x-1/2 truncate rounded-full bg-black/60 px-3 py-1 text-caption text-white/90 backdrop-blur-sm">
            {fileName}
          </div>
          {children}
        </>
      )}
    </PreviewDialog>
  );
}

/**
 * HEAD's status for a file an iframe is about to load (null while asking):
 * the iframe would show an error answer's JSON as the document. The iframe
 * then loads the same URL, so the PDF keeps the response's CSP sandbox (a
 * blob: URL would not).
 */
function useHeadStatus(url: string | null): number | null {
  const [status, setStatus] = useState<number | null>(null);
  useEffect(() => {
    setStatus(null);
    if (!url) return;
    const controller = new AbortController();
    void headStatus(url, controller.signal).then((next) => {
      if (!controller.signal.aborted) setStatus(next);
    });
    return () => controller.abort();
  }, [url]);
  return status;
}

const isOk = (status: number | null) =>
  status !== null && status >= 200 && status < 300;

// ─── PDF Preview Overlay ────────────────────────────────────────

export function PdfPreview({
  src,
  file,
  checked = false,
  onClose,
  onDownload,
}: {
  src: string;
  file: FileEntry;
  /** The caller has already asked the server for `src`. */
  checked?: boolean;
  onClose: () => void;
  onDownload: (file: FileEntry) => void;
}) {
  const status = useHeadStatus(checked ? null : src);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [viewerLoadVersion, setViewerLoadVersion] = useState(0);
  const extBadge = fileFormatBadge(file.name);

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe || viewerLoadVersion === 0) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    const embeddedWindow = iframe.contentWindow;

    try {
      embeddedWindow?.addEventListener('keydown', handleKeyDown);
      iframe.dataset.escapeBridge = 'ready';
    } catch {
      // Some browser PDF viewers move their controls into an extension
      // process. The dialog close control remains available in that case.
    }
    return () => {
      try {
        embeddedWindow?.removeEventListener('keydown', handleKeyDown);
      } catch {
        // The embedded viewer may have navigated across origins while closing.
      }
    };
  }, [onClose, viewerLoadVersion]);

  return (
    <PreviewDialog
      title={file.name}
      onClose={onClose}
      overlayClassName="bg-black/80"
      className="left-1/2 top-1/2 h-[92dvh] w-[92vw] max-h-[calc(100dvh-1.5rem)] max-w-[calc(100vw-1.5rem)] -translate-x-1/2 -translate-y-1/2"
    >
      <div
        className="flex h-full w-full flex-col overflow-hidden rounded-xl border border-border bg-surface-raised shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div
          data-hc-preview-toolbar=""
          className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-surface-raised px-3 py-2 text-foreground sm:px-4"
        >
          <div className="flex min-w-0 items-center gap-2">
            <FileText
              aria-hidden="true"
              className="size-4 shrink-0 text-muted-foreground"
            />
            <span className="truncate text-body font-medium text-foreground">
              {file.name}
            </span>
            {extBadge && (
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-micro font-medium tracking-wide text-muted-foreground">
                {extBadge}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <a
              href={src}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="在新标签页打开"
              title="在新标签页打开"
              className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none pointer-coarse:size-11"
            >
              <ExternalLink aria-hidden="true" className="size-4" />
            </a>
            <Button
              type="button"
              size="sm"
              aria-label="下载原文件"
              onClick={() => onDownload(file)}
              className="pointer-coarse:min-h-11"
            >
              <Download aria-hidden="true" className="size-4" />
              <span>下载原文件</span>
            </Button>
            <IconButton
              label="关闭预览"
              hideTooltip
              icon={<X className="size-5" />}
              size="icon-lg"
              onClick={onClose}
              className="text-muted-foreground hover:bg-muted hover:text-foreground pointer-coarse:size-11"
            />
          </div>
        </div>
        {checked || isOk(status) ? (
          <iframe
            ref={iframeRef}
            src={src}
            title={file.name}
            className="min-h-0 w-full flex-1 bg-white"
            tabIndex={0}
            onLoad={() => setViewerLoadVersion((version) => version + 1)}
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            {status === null ? (
              <Loader2 className="size-6 animate-spin text-muted-foreground" />
            ) : (
              <PreviewNotice
                message={fileErrorMessage(status, `PDF 加载失败 (${status})`)}
                onDownload={() => onDownload(file)}
              />
            )}
          </div>
        )}
      </div>
    </PreviewDialog>
  );
}

// ─── Office Preview Overlay (server-side convert to PDF) ────────

/** A HEAD response has no body, so the status (one per error code) speaks. */
const OFFICE_PREVIEW_ERRORS: Record<number, string> = {
  400: '不支持预览这种文件',
  413: '文件太大，无法预览',
  501: '未配置 Office 预览转换器',
  502: '转换失败',
  503: '正在转换的文件较多，请稍后再试',
  504: '转换超时',
};

export function OfficePreview({
  groupJid,
  file,
  agentId,
  onClose,
  onDownload,
}: {
  groupJid: string;
  file: FileEntry;
  agentId?: string;
  onClose: () => void;
  onDownload: (file: FileEntry) => void;
}) {
  const url = agentId
    ? buildWorkspaceFileUrl('office-preview', file.path, groupJid, agentId)
    : buildPreviewUrl(groupJid, file.path, 'office-preview');

  // HEAD runs the conversion and reports how it went without sending the PDF,
  // which the iframe then gets from the server's cache.
  const status = useHeadStatus(url);

  if (isOk(status)) {
    return (
      <PdfPreview
        src={url}
        file={file}
        checked
        onClose={onClose}
        onDownload={onDownload}
      />
    );
  }

  return (
    <MediaOverlay onClose={onClose} fileName={file.name} card>
      {status === null ? (
        <>
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
          <p className="text-body text-foreground">正在转换为 PDF 预览...</p>
          <p className="text-caption text-muted-foreground">
            首次打开较大文件可能需要几十秒，之后会使用缓存。
          </p>
        </>
      ) : (
        <PreviewNotice
          fileName={file.name}
          message={`无法预览此文件：${fileErrorMessage(
            status,
            OFFICE_PREVIEW_ERRORS[status] ?? `Office 预览失败 (${status})`,
          )}`}
          onDownload={() => onDownload(file)}
        />
      )}
    </MediaOverlay>
  );
}
