import { useState } from 'react';
import { toast } from 'sonner';

import { downloadErrorMessage } from '../lib/file-errors';
import { downloadFromUrl } from '../utils/download';

/** Download a workspace file, one request at a time, and say why it failed. */
export function useWorkspaceDownload(url: string | undefined, name: string) {
  const [downloading, setDownloading] = useState(false);
  const download = () => {
    if (!url || downloading) return;
    setDownloading(true);
    // iOS and an installed app ignore a link's `download`.
    void downloadFromUrl(new URL(url, window.location.href).href, name)
      .catch((err: unknown) => {
        toast.error(downloadErrorMessage(err));
      })
      .finally(() => {
        setDownloading(false);
      });
  };
  return { downloading, download };
}
