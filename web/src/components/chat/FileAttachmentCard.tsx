import { useState } from 'react';
import { Download, Eye, FileText, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useWorkspaceDownload } from '@/hooks/useWorkspaceDownload';
import { fileFormatBadge, isPreviewableFileName } from '../../lib/file-preview';
import { useWorkspaceFileScope } from '../../stores/files';
import { buildWorkspaceFileUrl } from '../../utils/markdownImageSrc';
import { WorkspaceFilePreview } from './WorkspaceFilePreview';

export interface FileAttachmentItem {
  type: 'file';
  path: string;
  name: string;
  size?: number;
  agentId?: string;
}

function formatAttachmentSize(bytes?: number): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function parentDirOf(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  if (slash <= 0) return null;
  return normalized.slice(0, slash);
}

/**
 * Clickable file card for `type: 'file'` message attachments (produced by
 * `send_file`).
 * - Previewable files (PDF, Office, Markdown, CSV/TSV, JSON, code, text,
 *   images, video, audio): clicking the card body opens the in-app
 *   WorkspaceFilePreview, while the right-hand button triggers a direct
 *   download.
 * - Non-previewable files (archives, binaries): the whole card is a direct
 *   download link.
 */
export function FileAttachmentCard({
  file,
  groupJid,
}: {
  file: FileAttachmentItem;
  groupJid: string;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const fileScopeAgentId = useWorkspaceFileScope(groupJid);
  const effectiveAgentId = file.agentId || fileScopeAgentId;
  const downloadUrl = buildWorkspaceFileUrl(
    'download',
    file.path,
    groupJid,
    effectiveAgentId,
  );
  const previewable = isPreviewableFileName(file.name);
  const ext = fileFormatBadge(file.name);
  const sizeText = formatAttachmentSize(file.size);
  const parentDir = parentDirOf(file.path);
  const metaParts = [ext, sizeText, parentDir].filter(Boolean);

  const { downloading, progress, download } = useWorkspaceDownload(
    downloadUrl,
    file.name,
  );
  const downloadLabel = downloading
    ? progress?.percent != null
      ? `下载中 ${progress.percent}%`
      : '下载中'
    : '下载';

  const handleDownloadLinkClick = (
    event: React.MouseEvent<HTMLAnchorElement>,
  ) => {
    if (
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      event.button !== 0
    ) {
      return;
    }
    event.preventDefault();
    download();
  };

  if (!previewable) {
    return (
      <a
        href={downloadUrl}
        download={file.name}
        onClick={handleDownloadLinkClick}
        aria-label={`下载文件 ${file.name}`}
        data-hc-file-attachment=""
        className={cn(
          'group/file flex max-w-sm min-w-0 items-center gap-3 rounded-xl border border-surface-border bg-surface-raised px-3.5 py-2.5 font-sans text-left transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none',
          downloading && 'opacity-75',
        )}
      >
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <FileText className="size-4.5" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span
            className="block truncate text-label font-medium text-foreground"
            title={file.name}
          >
            {file.name}
          </span>
          {metaParts.length > 0 && (
            <span className="mt-0.5 block truncate text-micro text-muted-foreground">
              {metaParts.join(' · ')}
            </span>
          )}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-caption font-medium text-primary-text transition-colors group-hover/file:bg-background/60">
          {downloading ? (
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Download className="size-3.5" aria-hidden="true" />
          )}
          <span>{downloadLabel}</span>
        </span>
      </a>
    );
  }

  return (
    <>
      <div
        data-hc-file-attachment=""
        className="flex max-w-sm min-w-0 items-stretch overflow-hidden rounded-xl border border-surface-border bg-surface-raised font-sans"
      >
        <button
          type="button"
          onClick={() => setPreviewOpen(true)}
          aria-label={`预览文件 ${file.name}`}
          data-hc-file-preview-trigger=""
          className="group/preview flex min-w-0 flex-1 cursor-pointer items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none focus-visible:ring-inset"
        >
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground transition-colors group-hover/preview:text-foreground">
            <FileText className="size-4.5" aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1">
            <span
              className="block truncate text-label font-medium text-foreground"
              title={file.name}
            >
              {file.name}
            </span>
            <span className="mt-0.5 flex items-center gap-1.5 truncate text-micro text-muted-foreground">
              <Eye className="size-3 shrink-0 opacity-70" aria-hidden="true" />
              <span className="truncate">
                {metaParts.length > 0 ? metaParts.join(' · ') : '点击预览'}
              </span>
            </span>
          </span>
        </button>
        <a
          href={downloadUrl}
          download={file.name}
          onClick={handleDownloadLinkClick}
          aria-label={`下载文件 ${file.name}`}
          data-hc-file-download-trigger=""
          className={cn(
            'inline-flex shrink-0 items-center gap-1 border-l border-surface-border px-3 text-caption font-medium text-primary-text transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none focus-visible:ring-inset pointer-coarse:min-w-14 pointer-coarse:justify-center',
            downloading && 'opacity-75',
          )}
        >
          {downloading ? (
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Download className="size-3.5" aria-hidden="true" />
          )}
          <span>{downloadLabel}</span>
        </a>
      </div>
      {previewOpen && (
        <WorkspaceFilePreview
          groupJid={groupJid}
          filePath={file.path}
          fileName={file.name}
          agentId={effectiveAgentId}
          downloading={downloading}
          onClose={() => setPreviewOpen(false)}
          onDownload={download}
        />
      )}
    </>
  );
}
