import React, {
  createContext,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import ReactMarkdown, {
  defaultUrlTransform,
  type ExtraProps,
  type UrlTransform,
} from 'react-markdown';
import { Check, Copy, Download, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useIsPhone } from '../layout/phone';
import {
  DownloadError,
  downloadFromUrl,
  downloadTextFile,
} from '../../utils/download';
import { ImageLightbox } from './ImageLightbox';
import { isOfficeFile } from './OfficePreview';
import { WorkspaceFilePreview } from './WorkspaceFilePreview';
import { isPreviewableFileName } from '../../lib/file-preview';
import { useFileStore } from '../../stores/files';
import { workspaceJidOf } from '../../lib/session-jid';
import {
  decodeMarkdownImagePath,
  resolveMarkdownDownloadHref,
  resolveMarkdownImageSrc,
  resolveMarkdownLinkHref,
  resolveMarkdownRelativePath,
} from '../../utils/markdownImageSrc';
import { cn } from '@/lib/utils';
import { REMARK_REHYPE_OPTIONS } from '../../lib/markdown/pipeline';
import { useCopyFeedback } from '../../lib/markdown/use-copy-feedback';
import {
  csvFileName,
  readTable,
  toCsv,
  toTsv,
} from '../../lib/markdown/table-data';
import {
  RENDERED_CACHE_MAX_CHARS,
  rememberRendered,
  renderedCost,
} from '../../lib/markdown/rendered-cache';
import {
  rehypeStreamFade,
  syncStreamFade,
  type StreamFade,
} from '../../lib/markdown/rehype-stream-fade';

const MermaidDiagram = lazy(() =>
  import('./MermaidDiagram').then((module) => ({
    default: module.MermaidDiagram,
  })),
);

export interface MarkdownRendererProps {
  content: string;
  groupJid?: string;
  variant?: 'chat' | 'docs';
  /** During streaming, keep the parser deliberately lightweight. */
  streaming?: boolean;
  /** Force images to load in offscreen export contexts. */
  eagerImages?: boolean;
  /**
   * Drop the top margin of the first block and the bottom margin of the last
   * (default), so the content sits flush in its container. A reply rendered
   * as several consecutive renderers passes `false` to keep the margins
   * between its parts.
   */
  trimEdges?: boolean;
  /** Fade the words in as they arrive (the open block of a stream). */
  fade?: StreamFade;
  /**
   * The whole reply is final, so its text may wrap for looks (default:
   * neither streaming nor fading). A block that closed while the rest of
   * its reply streams is not: re-breaking its lines can change its height
   * and move the text arriving under it.
   */
  settled?: boolean;
  /**
   * Show 复制 and 下载 CSV under each table (default). A view that never
   * settles, such as a sub-agent's text tail, leaves them out.
   */
  tableTools?: boolean;
}

interface MarkdownContentProps extends MarkdownRendererProps {
  remarkPlugins: readonly unknown[];
  rehypePlugins: readonly unknown[];
  /** Names the plugin set; part of the rendered-tree cache key. */
  pipeline: string;
}

/** Look `key` up in an insertion-ordered LRU, creating it on a miss. */
function rememberRecent<V>(
  cache: Map<string, V>,
  limit: number,
  key: string,
  create: () => V,
): V {
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const value = create();
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value!);
  return value;
}

const COMPONENTS_CACHE_LIMIT = 50;
const componentsCache = new Map<string, MarkdownComponents>();

/**
 * Whether the surrounding Markdown is still streaming. Read through context
 * so element renderers don't depend on it: a block closing kept its DOM (and
 * the reader's selection and copy-button state) instead of rebuilding it.
 */
const MarkdownStreamingContext = createContext(false);

/** Inline raster and SVG images; SVG in `<img>` cannot run script. */
const DATA_IMAGE_URL =
  /^data:image\/(?:avif|bmp|gif|jpeg|jpg|png|svg\+xml|webp)[;,]/i;

/**
 * react-markdown's default drops every `data:` URL, while the sanitize
 * schema keeps `data:` image sources; allow exactly inline images.
 */
const markdownUrlTransform: UrlTransform = (url, key, node) =>
  key === 'src' && node.tagName === 'img' && DATA_IMAGE_URL.test(url)
    ? url
    : defaultUrlTransform(url);

interface Gallery {
  images: string[];
  names: (string | undefined)[];
  index: number;
}

/**
 * The images of the Markdown around `image`, in order, and where it is among
 * them: one viewer pages through a reply's images, as the attachments do.
 */
function markdownGallery(image: HTMLImageElement): Gallery {
  const root = image.closest('[data-markdown-root]');
  const all = root
    ? [...root.querySelectorAll<HTMLImageElement>('img[data-hc-md-image]')]
    : [image];
  return {
    images: all.map((img) => img.currentSrc || img.src),
    names: all.map((img) => img.dataset.hcMdName),
    index: Math.max(0, all.indexOf(image)),
  };
}

/**
 * The file name a Markdown image or link path ends in, decoded (the parser
 * percent-encodes it), to show and save it under.
 */
function markdownFileName(src: string): string | undefined {
  if (/^(?:data|blob):/i.test(src)) return undefined;
  const base = src
    .replace(/[?#].*$/, '')
    .split('/')
    .pop();
  return base ? decodeMarkdownImagePath(base) : undefined;
}

/**
 * The session whose worktree the workspace's files are read from (the file
 * panel's scope), or undefined for the workspace directory itself.
 */
function useWorkspaceFileScope(
  groupJid: string | undefined,
): string | undefined {
  const baseJid = workspaceJidOf(groupJid ?? '');
  return useFileStore((s) => (baseJid ? s.fileScope[baseJid] : undefined));
}

/**
 * An image in Markdown. A relative source is a workspace file, read from the
 * same file scope as a link's target.
 */
function MarkdownImage({
  src: rawSrc,
  groupJid,
  alt,
  title,
  width,
  height,
  loading,
}: {
  /** The source as the Markdown wrote it. */
  src: string;
  groupJid?: string;
  alt?: string;
  title?: string;
  width?: number | string;
  height?: number | string;
  loading?: 'lazy' | 'eager';
}) {
  const fileScopeAgentId = useWorkspaceFileScope(groupJid);
  const src = resolveMarkdownImageSrc(rawSrc, groupJid, fileScopeAgentId);
  // What saving it from the viewer names the file.
  const name = markdownFileName(rawSrc);
  const [gallery, setGallery] = useState<Gallery | null>(null);
  // Kept per URL: once the file scope changes, the image is tried again.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const open = (event: React.SyntheticEvent<HTMLImageElement>) =>
    setGallery(markdownGallery(event.currentTarget));

  if (!src) return null;
  if (failedSrc === src) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-1 bg-muted text-muted-foreground rounded text-sm">
        <svg
          className="w-4 h-4"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth="1.5"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="m2.25 15.75 5.159-5.159a2.25 2.25 0 0 1 3.182 0l5.159 5.159m-1.5-1.5 1.409-1.409a2.25 2.25 0 0 1 3.182 0l2.909 2.909M3.75 21h16.5A2.25 2.25 0 0 0 22.5 18.75V5.25A2.25 2.25 0 0 0 20.25 3H3.75A2.25 2.25 0 0 0 1.5 5.25v13.5Z"
          />
        </svg>
        {alt || '图片加载失败'}
      </span>
    );
  }

  return (
    <>
      <img
        src={src}
        alt={alt || ''}
        title={title}
        width={width}
        height={height}
        loading={loading}
        role="button"
        tabIndex={0}
        aria-label={alt ? `放大图片：${alt}` : '放大图片'}
        className="my-3 h-auto max-w-full cursor-zoom-in rounded-lg border border-surface-border transition-colors hover:border-foreground/25"
        style={{ maxHeight: '400px', objectFit: 'contain' }}
        data-hc-md-image=""
        data-hc-md-name={name}
        // A long press is the system image menu's, not the reply's menu.
        data-native-image-menu=""
        onClick={open}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            open(event);
          }
        }}
        onError={() => setFailedSrc(src)}
      />
      {gallery && (
        <ImageLightbox
          images={gallery.images}
          names={gallery.names}
          initialIndex={gallery.index}
          onClose={() => setGallery(null)}
        />
      )}
    </>
  );
}

function extractText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (React.isValidElement(node)) {
    return extractText((node.props as { children?: React.ReactNode }).children);
  }
  return '';
}

/**
 * On a phone a wide table scrolls sideways under its first column, so the
 * row it is reading stays named. Not in a shared image, which does not scroll.
 * The pinned cells paint `--md-table-bg`, the surface the reply sits on: a
 * container that is not the page background (a card, a sheet) sets it.
 */
const STICKY_FIRST_CELL =
  'phone:first:sticky phone:first:left-0 phone:first:z-1 phone:first:shadow-[inset_-1px_0_0_var(--surface-border)] [.share-card-content_&]:static';
const TH_CLASS = cn(
  'border-b border-surface-border px-3 py-2 text-start align-top text-caption font-medium whitespace-nowrap text-foreground/75',
  STICKY_FIRST_CELL,
  'phone:first:bg-[color-mix(in_srgb,var(--muted)_60%,var(--md-table-bg,var(--background)))]',
);
const TABLE_TOOL_CLASS =
  'inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none pointer-coarse:h-9 pointer-coarse:px-2.5';

/** Whether tables show their tools (`MarkdownRendererProps.tableTools`). */
const MarkdownTableToolsContext = createContext(true);

/**
 * A reply's table, with 复制 (tab-separated, so a spreadsheet paste splits it
 * into cells) and 下载 CSV under it, usable once the reply has settled.
 */
function MarkdownTable({ children }: { children: React.ReactNode }) {
  const streaming = useContext(MarkdownStreamingContext);
  const tools = useContext(MarkdownTableToolsContext);
  const tableRef = useRef<HTMLTableElement>(null);
  const { copied, copy } = useCopyFeedback();
  const rows = () => (tableRef.current ? readTable(tableRef.current) : []);
  const download = () =>
    downloadTextFile(toCsv(rows()), csvFileName(), 'text/csv;charset=utf-8');
  return (
    <div data-md-table="" className="group/table my-4">
      <HorizontalScroll
        as="div"
        className="max-w-full overflow-x-auto overflow-y-hidden overscroll-x-contain rounded-lg border border-surface-border [-webkit-overflow-scrolling:touch] [touch-action:pan-x_pan-y]"
      >
        <table
          ref={tableRef}
          className="min-w-full border-separate border-spacing-0 font-sans"
        >
          {children}
        </table>
      </HorizontalScroll>
      {/* Held, not left out, while the reply streams: the text under the
          table does not move down when the tools appear. */}
      {tools && (
        <div
          data-md-table-tools=""
          inert={streaming}
          className={cn(
            'mt-1 flex justify-end gap-0.5 font-sans text-caption text-muted-foreground opacity-0 transition-opacity select-none group-hover/table:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100 [.share-card-content_&]:hidden',
            streaming && 'invisible',
          )}
        >
          <button
            type="button"
            onClick={() => copy(toTsv(rows()))}
            aria-label="复制表格，可直接粘贴到表格软件"
            className={TABLE_TOOL_CLASS}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? '已复制' : '复制'}
          </button>
          <span className="sr-only" aria-live="polite">
            {copied ? '已复制表格' : ''}
          </span>
          <button
            type="button"
            onClick={download}
            aria-label="下载为 CSV"
            className={TABLE_TOOL_CLASS}
          >
            <Download size={13} />
            CSV
          </button>
        </div>
      )}
    </div>
  );
}

type ScrollFade = 'none' | 'start' | 'end' | 'both';

/**
 * A horizontal scroller (wide table, long code line) that fades the edge
 * hiding more content, so it reads as scrollable (globals.css
 * `[data-scroll-fade]`). Swipes on it never trigger swipe-back.
 */
function HorizontalScroll({
  as: Tag,
  className,
  children,
}: {
  as: 'div' | 'pre';
  className: string;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement & HTMLPreElement>(null);
  const [fade, setFade] = useState<ScrollFade>('none');

  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const hiddenStart = element.scrollLeft > 1;
      const hiddenEnd =
        element.scrollWidth - element.clientWidth - element.scrollLeft > 1;
      setFade(
        hiddenStart && hiddenEnd
          ? 'both'
          : hiddenStart
            ? 'start'
            : hiddenEnd
              ? 'end'
              : 'none',
      );
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    element.addEventListener('scroll', schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => {
      element.removeEventListener('scroll', schedule);
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <Tag
      ref={ref}
      className={className}
      data-scroll-fade={fade}
      data-swipe-back-ignore="true"
    >
      {children}
    </Tag>
  );
}

function MermaidFallback({ code }: { code: string }) {
  return (
    <div
      className="my-4 animate-pulse rounded-lg border border-border bg-muted p-4"
      data-markdown-pending="true"
    >
      <div className="mb-2 text-xs text-muted-foreground">正在加载图表…</div>
      <pre className="overflow-x-auto text-sm">
        <code className="language-mermaid">{code}</code>
      </pre>
    </div>
  );
}

/** Fenced code languages include `c++`, `c#` and `objective-c`. */
const CODE_LANGUAGE = /language-([\w+#.-]+)/;

function CodeBlock({
  className,
  children,
}: {
  className?: string;
  children?: React.ReactNode;
}) {
  const streaming = useContext(MarkdownStreamingContext);
  const { copied, copy } = useCopyFeedback();
  const lang = CODE_LANGUAGE.exec(className || '')?.[1];
  const codeString = extractText(children).replace(/\n$/, '');
  const diff = lang === 'diff';

  if (lang === 'mermaid') {
    return (
      <Suspense fallback={<MermaidFallback code={codeString} />}>
        <MermaidDiagram code={codeString} deferred={streaming} />
      </Suspense>
    );
  }

  return (
    <div className="group/code my-4 overflow-hidden rounded-lg border border-surface-border bg-(--code-block-bg) font-sans">
      <div className="flex h-8 items-center justify-between border-b border-surface-border px-3 text-caption text-muted-foreground select-none pointer-coarse:h-10">
        <span className="font-mono text-micro tracking-wide lowercase">
          {lang || 'text'}
        </span>
        <button
          type="button"
          onClick={() => copy(codeString)}
          aria-label={copied ? '已复制代码' : '复制代码'}
          className="-mr-1.5 inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-surface-hover hover:text-foreground pointer-coarse:-mr-2.5 pointer-coarse:h-10 pointer-coarse:px-2.5"
        >
          {copied ? <Check size={13} /> : <Copy size={13} />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <HorizontalScroll
        as="pre"
        className={cn(
          'overflow-x-auto overscroll-x-contain bg-transparent! py-3 font-mono text-[13px] leading-5',
          diff ? 'px-0' : 'px-3.5',
        )}
      >
        {/* A diff's code element holds the inline padding instead, so its
            line tints reach the block edges (globals.css). */}
        <code className={className}>{children}</code>
      </HorizontalScroll>
    </div>
  );
}

interface CodeElementProps {
  className?: string;
  children?: React.ReactNode;
  node?: { tagName?: string };
}

/** The `<code>` element a `<pre>` wraps, as react-markdown rendered it. */
function codeElementProps(children: React.ReactNode): CodeElementProps | null {
  const nodes = React.Children.toArray(children);
  if (nodes.length !== 1) return null;
  const [only] = nodes;
  if (!React.isValidElement<CodeElementProps>(only)) return null;
  return only.props.node?.tagName === 'code' ? only.props : null;
}

/**
 * Jump to an in-page target (footnotes) inside the same Markdown root
 * instead of navigating: footnote ids repeat across messages, sanitized HTML
 * gains a `user-content-` prefix that the link lacks, and a link such as
 * `#root` must never reach the app's own elements. Content that uses
 * footnotes renders as one root.
 */
function scrollToMarkdownAnchor(event: React.MouseEvent<HTMLAnchorElement>) {
  event.preventDefault();
  const href = event.currentTarget.getAttribute('href') ?? '';
  let id: string;
  try {
    id = decodeURIComponent(href.slice(1));
  } catch {
    id = href.slice(1);
  }
  const scope = event.currentTarget.closest('[data-markdown-root]');
  if (!id || !scope) return;
  for (const candidate of [id, `user-content-${id}`]) {
    const target = scope.querySelector(`[id="${CSS.escape(candidate)}"]`);
    if (!target) continue;
    const reduceMotion = window.matchMedia?.(
      '(prefers-reduced-motion: reduce)',
    ).matches;
    target.scrollIntoView({
      behavior: reduceMotion ? 'auto' : 'smooth',
      block: 'center',
    });
    return;
  }
}

/**
 * A link in Markdown. In-page links (footnotes) jump within the message, with
 * a finger-sized hit area; external links open in a new tab. Previewable
 * workspace files (images, PDF, Office, Markdown, CSV/TSV, JSON, code, text,
 * video, audio) open in the unified in-app WorkspaceFilePreview overlay on both
 * desktop and phone, while keeping a dedicated inline direct-download button
 * (and Cmd/Ctrl+click native behavior).
 */
function MarkdownLink({
  href,
  groupJid,
  children,
  ...rest
}: Omit<React.ComponentPropsWithoutRef<'a'>, 'className'> & {
  groupJid?: string;
}) {
  const isPhone = useIsPhone();
  const [preview, setPreview] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const inPage = href?.startsWith('#') ?? false;
  const baseJid = workspaceJidOf(groupJid ?? '');
  const fileScopeAgentId = useWorkspaceFileScope(groupJid);
  const relativePath =
    href && !inPage ? resolveMarkdownRelativePath(href) : null;
  const resolved =
    href && !inPage
      ? resolveMarkdownLinkHref(href, groupJid, fileScopeAgentId)
      : href;
  const workspaceFile =
    !!href && !inPage && resolved !== href && relativePath !== null;
  const name = (href && markdownFileName(href)) || '文件';
  const isOffice = workspaceFile && isOfficeFile(name);
  const previewable = workspaceFile && isPreviewableFileName(name);
  const downloadUrl =
    workspaceFile && href
      ? resolveMarkdownDownloadHref(href, groupJid, fileScopeAgentId)
      : resolved;
  const inApp = workspaceFile && (previewable || isPhone);
  const triggerDownload = () => {
    if (!downloadUrl || downloading) return;
    setDownloading(true);
    // iOS and an installed app ignore a link's `download`.
    void downloadFromUrl(new URL(downloadUrl, window.location.href).href, name)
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

  return (
    <>
      <a
        {...rest}
        href={isOffice ? downloadUrl : resolved}
        title={
          rest.title ??
          (inApp && !isPhone
            ? isOffice
              ? '点击预览（Cmd/Ctrl+点击下载原文件）'
              : '点击预览（Cmd/Ctrl+点击在新标签页打开）'
            : undefined)
        }
        {...(inPage
          ? { onClick: scrollToMarkdownAnchor, 'data-hc-anchor': '' }
          : inApp
            ? {
                onClick: (event: React.MouseEvent<HTMLAnchorElement>) => {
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
                  setPreview(true);
                },
              }
            : { target: '_blank', rel: 'noopener noreferrer' })}
        className={cn(
          'text-primary-text underline [overflow-wrap:anywhere] hover:text-primary-text',
          // A footnote mark is a few pixels wide: the finger gets 44.
          inPage &&
            "pointer-coarse:relative pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:size-11 pointer-coarse:after:-translate-1/2 pointer-coarse:after:content-['']",
        )}
      >
        {children}
      </a>
      {workspaceFile && downloadUrl && (
        <button
          type="button"
          onClick={triggerDownload}
          disabled={downloading}
          aria-label={`直接下载 ${name}`}
          title={`直接下载 ${name}`}
          data-hc-direct-download=""
          className={cn(
            'ml-1.5 inline-flex cursor-pointer items-center gap-0.5 rounded-md px-1.5 py-0.5 align-baseline font-sans text-caption font-medium text-muted-foreground ring-1 ring-surface-border transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none disabled:cursor-wait disabled:opacity-60 [.share-card-content_&]:hidden',
            "pointer-coarse:relative pointer-coarse:px-2 pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:size-11 pointer-coarse:after:-translate-1/2 pointer-coarse:after:content-['']",
          )}
        >
          {downloading ? (
            <Loader2
              className="size-3 shrink-0 animate-spin"
              aria-hidden="true"
            />
          ) : (
            <Download className="size-3 shrink-0" aria-hidden="true" />
          )}
          <span>下载</span>
        </button>
      )}
      {preview && baseJid && relativePath && (
        <WorkspaceFilePreview
          groupJid={baseJid}
          filePath={relativePath}
          fileName={name}
          agentId={fileScopeAgentId}
          onClose={() => setPreview(false)}
          onDownload={triggerDownload}
        />
      )}
    </>
  );
}

type MarkdownOptions = React.ComponentProps<typeof ReactMarkdown>;
type MarkdownComponents = NonNullable<MarkdownOptions['components']>;

/**
 * Element renderers for react-markdown, shared per variant and group. A
 * fresh object of inline components on every render gave every element a
 * new component type, so React tore down and rebuilt the whole rendered
 * Markdown on each streaming update (losing text selection and copy-button
 * state, and recreating ~1,000 DOM nodes per second). Sharing them across
 * mounts also keeps cached trees and fresh renders on the same types.
 */
function sharedMarkdownComponents(
  variant: 'chat' | 'docs',
  groupJid: string | undefined,
  eagerImages: boolean,
): MarkdownComponents {
  return rememberRecent(
    componentsCache,
    COMPONENTS_CACHE_LIMIT,
    [variant, groupJid ?? '', eagerImages].join('\0'),
    () => markdownComponents(variant, groupJid, eagerImages),
  );
}

const TASK_LIST_ITEM =
  'relative pl-6 [&_input]:absolute [&_input]:top-[0.4em] [&_input]:left-0 [&_input]:m-0 [&_input]:size-3.5 [&_input]:accent-primary';
const LIST_ITEM_PARAGRAPHS =
  '[&>p]:my-1 [&>p:first-child]:mt-0 [&>p:last-child]:mb-0';
const MINOR_HEADING =
  'mt-3 mb-1 text-[0.95em] leading-snug font-semibold text-foreground/75';

function markdownComponents(
  variant: 'chat' | 'docs',
  groupJid: string | undefined,
  eagerImages: boolean,
): MarkdownComponents {
  const tableTextClass = variant === 'chat' ? 'text-[0.95em]' : 'text-sm';
  const inlineCodeClass =
    variant === 'chat'
      ? 'bg-[var(--inline-code-bg)] text-[var(--inline-code-text)] px-1 py-px rounded-md text-[0.9em] leading-relaxed font-mono [overflow-wrap:anywhere]'
      : 'bg-[var(--inline-code-bg)] text-[var(--inline-code-text)] px-1 py-px rounded-md text-sm font-mono [overflow-wrap:anywhere]';
  return {
    // Block code is rendered from its `<pre>`, so a one-line fence without a
    // language is still a block; `code` only ever renders inline code.
    pre: ({ children }) => {
      const code = codeElementProps(children);
      return (
        <CodeBlock className={code?.className}>
          {code ? code.children : children}
        </CodeBlock>
      );
    },
    code: ({ children }) => <code className={inlineCodeClass}>{children}</code>,
    img: ({ src, alt, title, width, height }) =>
      typeof src === 'string' ? (
        <MarkdownImage
          src={src}
          groupJid={groupJid}
          alt={alt}
          title={title}
          width={width}
          height={height}
          loading={eagerImages ? 'eager' : 'lazy'}
        />
      ) : null,
    a: ({
      node: _node,
      href,
      children,
      className: _className,
      ...rest
    }: React.ComponentPropsWithoutRef<'a'> & ExtraProps) => (
      <MarkdownLink {...rest} href={href} groupJid={groupJid}>
        {children}
      </MarkdownLink>
    ),
    table: ({ children }) => <MarkdownTable>{children}</MarkdownTable>,
    thead: ({ children }) => <thead className="bg-muted/60">{children}</thead>,
    tbody: ({ children }) => <tbody>{children}</tbody>,
    tr: ({ children }) => (
      <tr className="[&:not(:last-child)>td]:border-b [&>td]:border-surface-border">
        {children}
      </tr>
    ),
    // GFM column alignment arrives as an inline `text-align` style.
    th: ({ children, style }) => (
      <th style={style} className={TH_CLASS}>
        {children}
      </th>
    ),
    td: ({ children, style }) => (
      <td
        style={style}
        className={cn(
          'min-w-[6rem] max-w-[28rem] px-3 py-2 text-start align-top whitespace-normal text-foreground [overflow-wrap:anywhere]',
          tableTextClass,
          STICKY_FIRST_CELL,
          'phone:first:bg-[var(--md-table-bg,var(--background))]',
        )}
      >
        {children}
      </td>
    ),
    // GFM task lists: no bullet, a small themed checkbox instead.
    ul: ({ children, className }) => (
      <ul
        className={
          className?.includes('contains-task-list')
            ? 'my-2 list-none space-y-1 pl-1'
            : 'my-2 list-disc space-y-1 pl-6 [ul_&]:list-[circle] [ul_ul_&]:list-[square]'
        }
      >
        {children}
      </ul>
    ),
    ol: ({ children, className, start }) => (
      <ol
        start={start}
        className={
          className?.includes('contains-task-list')
            ? 'my-2 list-none space-y-1 pl-1'
            : 'my-2 list-decimal space-y-1 pl-6'
        }
      >
        {children}
      </ol>
    ),
    // The checkbox sits in its own column, so wrapped text and nested lists
    // align with the item text instead of starting under the checkbox.
    li: ({ children, className, id }) => (
      <li
        id={id}
        className={cn(
          LIST_ITEM_PARAGRAPHS,
          className?.includes('task-list-item') && TASK_LIST_ITEM,
        )}
      >
        {children}
      </li>
    ),
    p: ({ children }) => <p className="my-2">{children}</p>,
    h1: ({ children, id }) => (
      <h1
        id={id}
        className="mt-6 mb-3 text-[1.35em] leading-tight font-semibold tracking-tight"
      >
        {children}
      </h1>
    ),
    // The footnote section's heading is visually hidden but kept for
    // screen readers.
    h2: ({ children, id, className }) =>
      className?.includes('sr-only') ? (
        <h2 id={id} className="sr-only">
          {children}
        </h2>
      ) : (
        <h2
          id={id}
          className="mt-5 mb-2.5 text-[1.2em] leading-tight font-semibold tracking-tight"
        >
          {children}
        </h2>
      ),
    h3: ({ children, id }) => (
      <h3
        id={id}
        className="mt-4 mb-2 text-[1.05em] leading-snug font-semibold"
      >
        {children}
      </h3>
    ),
    h4: ({ children, id }) => (
      <h4 id={id} className="mt-4 mb-1.5 text-[1em] leading-snug font-semibold">
        {children}
      </h4>
    ),
    h5: ({ children, id }) => (
      <h5 id={id} className={MINOR_HEADING}>
        {children}
      </h5>
    ),
    h6: ({ children, id }) => (
      <h6 id={id} className={MINOR_HEADING}>
        {children}
      </h6>
    ),
    blockquote: ({ children }) => (
      <blockquote className="my-4 border-l-2 border-foreground/15 pl-4 text-foreground/80">
        {children}
      </blockquote>
    ),
    hr: () => <hr className="my-6 border-surface-border" />,
    kbd: ({ children }) => (
      <kbd className="rounded border border-b-2 border-surface-border bg-muted px-1.5 py-px font-mono text-[0.85em] text-foreground">
        {children}
      </kbd>
    ),
    details: ({ children, open }) => (
      <details
        open={open}
        className="my-3 rounded-lg border border-surface-border px-3 py-2 pointer-coarse:pt-0 [&>*:last-child]:mb-0 [&[open]>summary]:mb-2"
      >
        {children}
      </details>
    ),
    summary: ({ children }) => (
      // A finger-high row on touch: the border box's top padding moves into it.
      <summary className="cursor-pointer font-medium select-none marker:text-muted-foreground pointer-coarse:py-2.5 pointer-coarse:leading-6">
        {children}
      </summary>
    ),
    section: ({ children, className }) =>
      className?.includes('footnotes') ? (
        <section
          data-footnotes=""
          className="mt-6 border-t border-surface-border pt-3 text-caption text-foreground/75 [&>ol]:my-0 [&>ol]:pl-5"
        >
          {children}
        </section>
      ) : (
        <section>{children}</section>
      ),
  };
}

export function MarkdownContent({
  content,
  groupJid,
  variant = 'chat',
  eagerImages = false,
  streaming = false,
  trimEdges = true,
  fade,
  settled = !streaming && !fade,
  tableTools = true,
  remarkPlugins,
  rehypePlugins,
  pipeline,
}: MarkdownContentProps) {
  const textSizeClass =
    variant === 'chat'
      ? 'text-body-lg leading-[1.7] text-foreground'
      : 'text-sm leading-6 text-foreground';
  const components = useMemo(
    () => sharedMarkdownComponents(variant, groupJid, eagerImages),
    [variant, groupJid, eagerImages],
  );
  const plugins = useMemo(
    () => (fade ? [...rehypePlugins, [rehypeStreamFade, fade]] : rehypePlugins),
    [rehypePlugins, fade],
  );
  const rootRef = useRef<HTMLDivElement>(null);
  // Every commit may mount word spans (a new word, or a re-read structure).
  useLayoutEffect(() => {
    if (fade && rootRef.current) syncStreamFade(rootRef.current);
  });
  const rendered = useMemo(() => {
    // react-markdown's sync renderer is a plain function of its options.
    const render = () =>
      ReactMarkdown({
        remarkPlugins: remarkPlugins as MarkdownOptions['remarkPlugins'],
        rehypePlugins: plugins as MarkdownOptions['rehypePlugins'],
        remarkRehypeOptions: REMARK_REHYPE_OPTIONS,
        urlTransform: markdownUrlTransform,
        components,
        children: content,
      });
    if (streaming || fade || content.length > RENDERED_CACHE_MAX_CHARS) {
      return render();
    }
    return rememberRendered(
      [pipeline, variant, groupJid ?? '', eagerImages, content].join('\0'),
      renderedCost(content, pipeline.includes('code')),
      render,
    );
  }, [
    content,
    components,
    remarkPlugins,
    plugins,
    pipeline,
    streaming,
    variant,
    groupJid,
    eagerImages,
  ]);

  return (
    <div
      ref={rootRef}
      data-markdown-root=""
      className={cn(
        textSizeClass,
        // Chat prose keeps a readable line length in full-width (compact)
        // layouts; the bubble layout is narrower than this already.
        variant === 'chat' &&
          'max-w-[46rem] [.share-card-content_&]:max-w-none',
        // Contain whatever paints outside the flow, such as a KaTeX
        // `\kern{-500em}` or `\raisebox`, without a new formatting context
        // (margins between block-rendered parts still collapse). The share
        // card lets wide tables overflow so it can grow to fit them.
        'overflow-clip [overflow-clip-margin:0.25rem] [.share-card-content_&]:overflow-visible',
        trimEdges && '[&>*:first-child]:mt-0 [&>*:last-child]:mb-0',
        // A settled reply wraps like edited text: no lone character or
        // punctuation on a paragraph's last line, headings in even lines.
        settled &&
          '[&_li]:text-pretty [&_p]:text-pretty [&_:is(h1,h2,h3,h4)]:text-balance',
      )}
    >
      <MarkdownStreamingContext.Provider value={streaming}>
        <MarkdownTableToolsContext.Provider value={tableTools}>
          {rendered}
        </MarkdownTableToolsContext.Provider>
      </MarkdownStreamingContext.Provider>
    </div>
  );
}
