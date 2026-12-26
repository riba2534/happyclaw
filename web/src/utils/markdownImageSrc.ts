import { workspaceJidOf } from '../lib/session-jid';
import { toBase64Url } from '../stores/files';
import { withBasePath } from './url';

const ENCODED_BYTE_RUN = /(?:%[0-9a-f]{2})+/gi;
// decodeURI preserves most URI-reserved escapes, but not these seven.
const DECODE_URI_UNESCAPED_RESERVED = /(%(?:21|27|28|29|2a|5b|5d))/gi;
const DECODE_URI_UNESCAPED_RESERVED_EXACT = /^%(?:21|27|28|29|2a|5b|5d)$/i;

function decodeValidPrefixes(value: string): string {
  let decoded = '';
  let remaining = value;

  while (remaining) {
    let decodedLength = 0;
    for (let length = remaining.length; length > 0; length -= 3) {
      try {
        decoded += decodeURI(remaining.slice(0, length));
        decodedLength = length;
        break;
      } catch {
        // Try a shorter prefix so one malformed UTF-8 byte stays literal while
        // later valid UTF-8 in the same run can still be decoded.
      }
    }

    if (decodedLength === 0) {
      decoded += remaining.slice(0, 3);
      decodedLength = 3;
    }
    remaining = remaining.slice(decodedLength);
  }

  return decoded;
}

/**
 * Decode the percent-encoded UTF-8 produced by micromark without changing URI
 * reserved escapes or letting one malformed escape prevent later text from
 * being decoded.
 */
export function decodeMarkdownImagePath(value: string): string {
  return value.replace(ENCODED_BYTE_RUN, (run) =>
    run
      .split(DECODE_URI_UNESCAPED_RESERVED)
      .map((part) =>
        DECODE_URI_UNESCAPED_RESERVED_EXACT.test(part)
          ? part
          : decodeValidPrefixes(part),
      )
      .join(''),
  );
}

/** Absolute URLs, protocol-relative and root-relative paths are not files. */
const NON_WORKSPACE_URL = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i;

/**
 * Build a workspace file API URL from an already-decoded workspace-relative
 * path (e.g. a stored `file` message attachment path).
 */
export function buildWorkspaceFileUrl(
  kind: 'download' | 'preview' | 'office-preview' | 'content',
  relativePath: string,
  groupJid: string,
  agentId?: string,
): string {
  const baseJid = workspaceJidOf(groupJid);
  const encoded = toBase64Url(relativePath);
  const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
  return withBasePath(
    `/api/groups/${encodeURIComponent(baseJid)}/files/${kind}/${encoded}${query}`,
  );
}

function workspaceFileUrl(
  kind: 'download' | 'preview',
  path: string,
  groupJid: string,
  agentId?: string,
): string {
  return buildWorkspaceFileUrl(
    kind,
    decodeMarkdownImagePath(path),
    groupJid,
    agentId,
  );
}

/** Resolve a markdown image source to the local file download API. */
export function resolveMarkdownImageSrc(
  src: string,
  groupJid?: string,
  agentId?: string,
): string {
  if (!groupJid || !src) return src;
  if (NON_WORKSPACE_URL.test(src)) return src;
  return workspaceFileUrl('download', src, groupJid, agentId);
}

/** A relative link's path, without its query or fragment; null for others. */
function relativeLinkPath(href: string): string | null {
  if (!href || href.startsWith('#') || NON_WORKSPACE_URL.test(href)) {
    return null;
  }
  return href.replace(/[?#].*$/, '') || null;
}

/**
 * Extract the decoded workspace-relative path for a relative markdown link,
 * or null for in-page anchors, absolute URLs, and root-relative paths.
 */
export function resolveMarkdownRelativePath(href: string): string | null {
  const path = relativeLinkPath(href);
  return path === null ? null : decodeMarkdownImagePath(path);
}

/** A relative link as a workspace file URL; other links stay as they are. */
function workspaceLinkHref(
  kind: 'download' | 'preview',
  href: string,
  groupJid: string | undefined,
  agentId: string | undefined,
): string {
  const path = relativeLinkPath(href);
  return groupJid && path
    ? workspaceFileUrl(kind, path, groupJid, agentId)
    : href;
}

/**
 * Resolve a relative markdown link (`[报告](output/report.md)`) to the
 * workspace file preview API, which serves safe types inline and downloads
 * the rest. Left as is: in-page anchors, URLs with a scheme, protocol- and
 * root-relative paths, and any link without a workspace.
 */
export function resolveMarkdownLinkHref(
  href: string,
  groupJid?: string,
  agentId?: string,
): string {
  return workspaceLinkHref('preview', href, groupJid, agentId);
}

/**
 * Resolve a relative markdown link to the workspace file download API
 * (always served as an attachment with an RFC 5987 filename).
 */
export function resolveMarkdownDownloadHref(
  href: string,
  groupJid?: string,
  agentId?: string,
): string {
  return workspaceLinkHref('download', href, groupJid, agentId);
}
