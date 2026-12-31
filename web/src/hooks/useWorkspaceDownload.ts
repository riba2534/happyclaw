import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { downloadErrorMessage } from '../lib/file-errors';
import { downloadFromUrl, type DownloadProgress } from '../utils/download';

/** Download a workspace file, one request at a time, and say why it failed. */
export function useWorkspaceDownload(url: string | undefined, name: string) {
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const download = () => {
    if (!url || downloading) return;
    const resolvedUrl = new URL(url, window.location.href).href;
    setDownloading(true);
    setProgress(null);
    // Workspace download endpoints have a cheap HEAD handler, so desktop
    // browsers can hand attachment URLs straight to the native downloader;
    // iOS and installed PWAs stream via fetch with live progress.
    void downloadFromUrl(resolvedUrl, name, {
      nativeAttachment: true,
      onProgress: (next) => {
        if (mountedRef.current) setProgress(next);
      },
    })
      .catch((err: unknown) => {
        toast.error(downloadErrorMessage(err));
      })
      .finally(() => {
        if (mountedRef.current) {
          setDownloading(false);
          setProgress(null);
        }
      });
  };
  return { downloading, progress, download };
}
