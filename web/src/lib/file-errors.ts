import { DownloadError } from '../utils/download';

/** Wording shared by every way a workspace file is opened; 0: no answer. */
const FILE_ERRORS: Record<number, string> = {
  0: '网络连接失败，请检查网络后重试',
  401: '登录已过期，请重新登录',
  403: '没有权限查看此文件',
  404: '文件不存在或已被移除',
};

export const IMAGE_UNDECODABLE = '图片无法显示，请下载后查看';

export function fileErrorMessage(
  status: number | undefined,
  fallback: string,
): string {
  return FILE_ERRORS[status ?? -1] ?? fallback;
}

/** Why a download failed. A dropped connection rejects with a TypeError. */
export function downloadErrorMessage(err: unknown): string {
  if (err instanceof DownloadError) {
    return fileErrorMessage(err.status, `下载失败 (${err.status})`);
  }
  return fileErrorMessage(
    err instanceof TypeError ? 0 : undefined,
    '下载失败，请稍后重试',
  );
}

/** What HEAD answers for a file URL: its status, or 0 without an answer. */
export function headStatus(url: string, signal?: AbortSignal): Promise<number> {
  return fetch(url, { method: 'HEAD', credentials: 'include', signal }).then(
    (res) => res.status,
    () => 0,
  );
}
