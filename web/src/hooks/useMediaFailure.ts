import { useState } from 'react';

import { fileErrorMessage, headStatus } from '../lib/file-errors';

/**
 * Why the `<img>`, `<video>` or `<audio>` showing `url` failed. Its error
 * event does not say, so the server is asked; `undecodable` is for a file
 * that is there but cannot be shown, and for a URL that is not ours to ask
 * (data:, blob:, another site).
 */
export function useMediaFailure(url: string, undecodable: string) {
  const [failed, setFailed] = useState<{ url: string; message: string }>();
  const onError = async () => {
    const { protocol, origin } = new URL(url, window.location.href);
    const status =
      protocol.startsWith('http') && origin === window.location.origin
        ? await headStatus(url)
        : undefined;
    setFailed({ url, message: fileErrorMessage(status, undecodable) });
  };
  return {
    failure: failed?.url === url ? failed.message : null,
    onError: () => void onError(),
  };
}
