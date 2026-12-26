import { useState } from 'react';
import { toast } from 'sonner';

import { DownloadError, downloadFromUrl } from '../utils/download';

/** Download a workspace file, one request at a time, and say why it failed. */
export function useWorkspaceDownload(url: string | undefined, name: string) {
  const [downloading, setDownloading] = useState(false);
  const download = () => {
    if (!url || downloading) return;
    setDownloading(true);
    // iOS and an installed app ignore a link's `download`.
    void downloadFromUrl(new URL(url, window.location.href).href, name)
      .catch((err: unknown) => {
        if (err instanceof DownloadError && err.status === 404) {
          toast.error('文件不存在或已被移除');
          return;
        }
        toast.error(err instanceof Error ? err.message : '下载失败');
      })
      .finally(() => {
        setDownloading(false);
      });
  };
  return { downloading, download };
}
