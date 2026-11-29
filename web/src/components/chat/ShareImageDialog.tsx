import { useState, useRef, useEffect, useCallback } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { Download, Copy, Check } from 'lucide-react';
import { toSvg } from 'html-to-image';
import { Message } from '../../stores/chat';
import { saveImageFiles } from '../../utils/download';
import { showToast } from '../../utils/toast';
import { isIOSDevice } from '../../utils/url';
import { ShareCardRenderer } from './ShareCardRenderer';
import {
  SHARE_CARD_DEFAULT_WIDTH,
  SHARE_CARD_MAX_WIDTH,
  SHARE_CARD_PADDING,
  SHARE_CARD_PHONE_WIDTH,
  canvasLimits,
  planShareCardExport,
  planSharePages,
  type ShareCardBox,
  type ShareCardSections,
  type ShareImagePage,
} from './share-card-layout';
import { useIsPhone } from '../layout/phone';
import { resolveAgentDisplayIdentity } from '../../utils/agent-identity';
import { useAuthStore } from '../../stores/auth';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';

interface ShareImageDialogProps {
  onClose: () => void;
  message: Message;
  agentName?: string;
  agentAvatarUrl?: string | null;
  agentAvatarEmoji?: string | null;
  agentAvatarColor?: string | null;
}

type GenerateState = 'generating' | 'preview' | 'error';

interface ImageOverlay {
  src: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Rows (card coordinates) the image shows in: the reply's visible area. */
  clip?: [number, number];
}

/**
 * Wait for Mermaid diagrams and images inside the container to finish rendering.
 * Uses MutationObserver for DOM-based loaders (Mermaid placeholders) and explicit
 * load/error event listeners for images (since image loading does not produce DOM mutations).
 */
function waitForRenderComplete(container: HTMLElement): Promise<void> {
  return new Promise((resolve) => {
    let resolved = false;
    const finish = () => {
      if (resolved) return;
      resolved = true;
      observer.disconnect();
      clearTimeout(timeout);
      // Small extra delay to let SVG painting settle
      setTimeout(resolve, 300);
    };

    const observer = new MutationObserver(check);
    const timeout = setTimeout(finish, 5000);
    const watched = new WeakSet<HTMLImageElement>();

    function watchImage(img: HTMLImageElement) {
      if (watched.has(img) || img.complete) return;
      watched.add(img);
      const handler = () => check();
      img.addEventListener('load', handler, { once: true });
      img.addEventListener('error', handler, { once: true });
    }

    function check() {
      const loading = container.querySelectorAll(
        '.animate-pulse, [data-markdown-pending="true"]',
      );
      const images = container.querySelectorAll('img');
      images.forEach(watchImage);
      // `complete` is true once the image has either successfully loaded OR
      // errored out (settled state). Don't gate on `naturalWidth > 0` here —
      // a 404 image would otherwise stall the export until the 5s timeout
      // even though its load already finished.
      const allImagesLoaded = Array.from(images).every((img) => img.complete);
      if (loading.length === 0 && allImagesLoaded) {
        finish();
      }
    }

    observer.observe(container, { childList: true, subtree: true });
    check();
  });
}

/** Lays the card out at `width` once its content has rendered, and measures it. */
async function layOutCard(
  el: HTMLElement,
  width: number,
): Promise<ShareCardBox> {
  el.style.width = `${width}px`;
  await new Promise((r) => requestAnimationFrame(r));
  await waitForRenderComplete(el);
  const rect = el.getBoundingClientRect();
  const body = el.querySelector<HTMLElement>('[data-share-card-body]');
  return {
    width: Math.ceil(rect.width || el.scrollWidth || width),
    height: Math.ceil(rect.height || el.scrollHeight || 1),
    clipped: body ? body.scrollHeight - body.clientHeight > 1 : false,
  };
}

function decodeBase64Url(value: string): string | null {
  try {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    return decodeURIComponent(
      Array.from(atob(padded))
        .map((char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`)
        .join(''),
    );
  } catch {
    return null;
  }
}

function inferImageMimeType(src: string, fallback?: string): string {
  if (fallback?.startsWith('image/')) return fallback;

  const pathSegment = (() => {
    try {
      const url = new URL(src, window.location.href);
      const last = url.pathname.split('/').filter(Boolean).pop();
      return last ? decodeBase64Url(last) || last : '';
    } catch {
      const last = src.split('?')[0].split('/').filter(Boolean).pop();
      return last ? decodeBase64Url(last) || last : '';
    }
  })().toLowerCase();

  if (pathSegment.endsWith('.jpg') || pathSegment.endsWith('.jpeg'))
    return 'image/jpeg';
  if (pathSegment.endsWith('.webp')) return 'image/webp';
  if (pathSegment.endsWith('.gif')) return 'image/gif';
  if (pathSegment.endsWith('.svg')) return 'image/svg+xml';
  if (pathSegment.endsWith('.png')) return 'image/png';
  return 'image/png';
}

function blobToDataUrl(blob: Blob, src: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onloadend = () => resolve(String(reader.result || ''));
    const imageBlob = blob.type.startsWith('image/')
      ? blob
      : new Blob([blob], { type: inferImageMimeType(src, blob.type) });
    reader.readAsDataURL(imageBlob);
  });
}

const IMAGE_READY_TIMEOUT_MS = 4000;

async function waitForImageReady(img: HTMLImageElement): Promise<void> {
  if (img.complete && img.naturalWidth > 0) return;
  // Settled-but-broken (e.g. malformed data URL): don't block the dialog
  // waiting for events that will never come.
  if (img.complete) return;
  if (img.decode) {
    try {
      await img.decode();
      return;
    } catch {
      // Fall through to load/error listeners. Safari can reject decode() while
      // still completing the image normally.
    }
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    img.addEventListener('load', done, { once: true });
    img.addEventListener('error', done, { once: true });
    // Safety net: a corrupt data URL can leave the image in a state where
    // neither `load` nor `error` ever fires. Cap the wait so the share
    // dialog doesn't stall on a single bad inline.
    setTimeout(done, IMAGE_READY_TIMEOUT_MS);
  });
}

async function setImageSrcAndWait(
  img: HTMLImageElement,
  src: string,
): Promise<void> {
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    img.addEventListener('load', done, { once: true });
    img.addEventListener('error', done, { once: true });
    img.src = src;
    if (img.complete) resolve();
  });
  await waitForImageReady(img);
}

/**
 * html-to-image re-fetches <img> resources while cloning the card. In iOS PWA,
 * authenticated same-origin image URLs can render fine in the page but turn
 * into white boxes during that second pass. Inline them explicitly first.
 * Download endpoints return application/octet-stream, so force an image MIME
 * from the original filename before assigning data URLs.
 */
async function inlineImagesAsDataUrls(container: HTMLElement): Promise<void> {
  const images = Array.from(container.querySelectorAll('img'));
  await Promise.all(
    images.map(async (img) => {
      const src = img.currentSrc || img.src;
      if (!src || src.startsWith('data:') || src.startsWith('blob:')) return;

      try {
        const res = await fetch(src, { credentials: 'include' });
        if (!res.ok) return;
        const blob = await res.blob();
        img.srcset = '';
        await setImageSrcAndWait(img, await blobToDataUrl(blob, src));
      } catch {
        // Best effort: keep the original src so html-to-image can still try.
      }
    }),
  );
}

function getImageContentRect(
  img: HTMLImageElement,
  rootRect: DOMRect,
): ImageOverlay | null {
  const rect = img.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;

  const style = getComputedStyle(img);
  const borderLeft = parseFloat(style.borderLeftWidth || '0') || 0;
  const borderTop = parseFloat(style.borderTopWidth || '0') || 0;
  const borderRight = parseFloat(style.borderRightWidth || '0') || 0;
  const borderBottom = parseFloat(style.borderBottomWidth || '0') || 0;
  const width = Math.max(0, rect.width - borderLeft - borderRight);
  const height = Math.max(0, rect.height - borderTop - borderBottom);
  const src = img.currentSrc || img.src;
  if (!src || width <= 0 || height <= 0) return null;

  return {
    src,
    x: rect.left - rootRect.left + borderLeft,
    y: rect.top - rootRect.top + borderTop,
    width,
    height,
  };
}

function isSafeOverlayImageSrc(src: string): boolean {
  if (src.startsWith('data:') || src.startsWith('blob:')) return true;
  try {
    return new URL(src, window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

function isSafeImageOverlay(
  overlay: ImageOverlay | null,
): overlay is ImageOverlay {
  return overlay !== null && isSafeOverlayImageSrc(overlay.src);
}

/**
 * The card's images to paint over its SVG. One in the reply is kept to the
 * reply's visible area, and one wholly past a cut reply's end is left out:
 * the content area hides it, so it must not land on the footer.
 */
function collectImageOverlays(container: HTMLElement): ImageOverlay[] {
  const rootRect = container.getBoundingClientRect();
  const body = container.querySelector('[data-share-card-body]');
  const bodyRect = body?.getBoundingClientRect();
  return Array.from(container.querySelectorAll('img'))
    .map((img) => {
      const overlay = getImageContentRect(img, rootRect);
      if (!overlay || !body || !bodyRect || !body.contains(img)) return overlay;
      const clip: [number, number] = [
        bodyRect.top - rootRect.top,
        bodyRect.bottom - rootRect.top,
      ];
      if (overlay.y >= clip[1] || overlay.y + overlay.height <= clip[0]) {
        return null;
      }
      return { ...overlay, clip };
    })
    .filter(isSafeImageOverlay);
}

function loadOverlayImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load overlay image'));
    img.src = src;
  });
}

interface LoadedOverlay {
  overlay: ImageOverlay;
  img: HTMLImageElement;
}

/** The overlays whose image loads; a failed one keeps the SVG's own render. */
async function loadOverlays(
  overlays: ImageOverlay[],
): Promise<LoadedOverlay[]> {
  const loaded = await Promise.all(
    overlays.map((overlay) =>
      loadOverlayImage(overlay.src).then(
        (img) => ({ overlay, img }),
        () => null,
      ),
    ),
  );
  return loaded.filter((entry): entry is LoadedOverlay => entry !== null);
}

/** Loads the card's SVG the way html-to-image's own toCanvas does. */
function loadCardImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      img
        .decode()
        .catch(() => undefined)
        .then(() => requestAnimationFrame(() => resolve(img)));
    };
    img.onerror = () => reject(new Error('卡片渲染失败'));
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.src = url;
  });
}

function measureSections(card: HTMLElement): ShareCardSections {
  const rect = card.getBoundingClientRect();
  const body = card
    .querySelector('[data-share-card-body]')
    ?.getBoundingClientRect();
  return {
    height: rect.height,
    contentTop: body ? body.top - rect.top : 0,
    contentBottom: body ? body.bottom - rect.top : rect.height,
  };
}

// Drawn whole: a page break never runs through one of these.
// Inline code, keys and highlights add a box around their text.
const SOLID_SELECTOR =
  'img, svg, canvas, video, iframe, input, .katex, :not(pre) > code, kbd, mark';

/**
 * The rows of the reply a page break must not cut: each line of text and
 * each picture, formula or diagram, in CSS px from the card's top.
 */
function measureSolidSpans(card: HTMLElement): Array<[number, number]> {
  const body = card.querySelector('[data-share-card-body]');
  if (!body) return [];
  const origin = card.getBoundingClientRect().top;
  const spans: Array<[number, number]> = [];
  const add = (rect: DOMRect) => {
    if (rect.width > 0 && rect.height > 0) {
      spans.push([rect.top - origin, rect.bottom - origin]);
    }
  };
  const range = document.createRange();
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.nodeValue?.trim()) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) add(rect);
  }
  body.querySelectorAll(SOLID_SELECTOR).forEach((el) => {
    add(el.getBoundingClientRect());
  });
  return spans;
}

/** "2 / 3" at the right of the footer, in the caption's own type. */
function drawPageNumber(
  ctx: CanvasRenderingContext2D,
  card: HTMLElement,
  footer: { top: number; height: number },
  width: number,
  ratio: number,
  label: string,
) {
  const caption = card.querySelector('[data-share-card-caption]');
  if (!caption) return;
  const style = getComputedStyle(caption);
  ctx.font = `${style.fontWeight} ${parseFloat(style.fontSize) * ratio}px ${style.fontFamily}`;
  ctx.fillStyle = style.color;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText(
    label,
    (width - SHARE_CARD_PADDING / 2) * ratio,
    (footer.top + footer.height / 2) * ratio,
  );
}

/** Paints one page from the card's SVG and its image overlays as a PNG. */
async function paintPage(
  card: HTMLElement,
  svg: HTMLImageElement,
  overlays: LoadedOverlay[],
  page: ShareImagePage,
  ratio: number,
  pageLabel: string | null,
): Promise<Blob> {
  const width = svg.naturalWidth || card.getBoundingClientRect().width;
  const sourceHeight = svg.naturalHeight || Infinity;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.ceil(page.height * ratio);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建画布');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  for (const { from, to: end, at } of page.segments) {
    const to = Math.min(end, sourceHeight);
    if (to <= from) continue;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, at * ratio, canvas.width, (to - from) * ratio);
    ctx.clip();
    ctx.drawImage(
      svg,
      0,
      from,
      width,
      to - from,
      0,
      at * ratio,
      width * ratio,
      (to - from) * ratio,
    );
    // Overlays in DOM order: a later image is drawn over an earlier one.
    for (const { overlay, img } of overlays) {
      if (overlay.y + overlay.height <= from || overlay.y >= to) continue;
      ctx.save();
      if (overlay.clip) {
        const [top, bottom] = overlay.clip;
        ctx.beginPath();
        ctx.rect(
          0,
          (top - from + at) * ratio,
          canvas.width,
          (bottom - top) * ratio,
        );
        ctx.clip();
      }
      ctx.drawImage(
        img,
        overlay.x * ratio,
        (overlay.y - from + at) * ratio,
        overlay.width * ratio,
        overlay.height * ratio,
      );
      ctx.restore();
    }
    ctx.restore();
  }

  if (pageLabel) {
    const footer = page.segments[page.segments.length - 1];
    drawPageNumber(
      ctx,
      card,
      { top: footer.at, height: footer.to - footer.from },
      width,
      ratio,
      pageLabel,
    );
  }

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/png'),
  );
  // Let iOS reclaim the canvas before the next page takes its own.
  canvas.width = 0;
  canvas.height = 0;
  if (!blob) throw new Error('生成图片失败');
  return blob;
}

interface SharePage {
  blob: Blob;
  url: string;
}

export function ShareImageDialog({
  onClose,
  message,
  agentName,
  agentAvatarUrl,
  agentAvatarEmoji,
  agentAvatarColor,
}: ShareImageDialogProps) {
  const [state, setState] = useState<GenerateState>('generating');
  const [pages, setPages] = useState<SharePage[]>([]);
  const [previewWidth, setPreviewWidth] = useState<number | null>(null);
  const [clipped, setClipped] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const cardRef = useRef<HTMLDivElement>(null);
  const open = useRef(true);
  // Decided once: switching layouts mid-render would measure a stale card.
  const isPhone = useIsPhone();
  const [phone] = useState(isPhone);
  const baseWidth = phone ? SHARE_CARD_PHONE_WIDTH : SHARE_CARD_DEFAULT_WIDTH;
  const appearance = useAuthStore((state) => state.appearance);
  const agentIdentity = resolveAgentDisplayIdentity({
    agentName,
    messageSenderName: message.sender_name,
    avatarUrl: agentAvatarUrl,
    avatarEmoji: agentAvatarEmoji,
    avatarColor: agentAvatarColor,
    appearance,
  });
  const senderName = agentIdentity.name;

  const timestamp = new Date(message.timestamp)
    .toLocaleString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    .replace(/\//g, '-');

  const generate = useCallback(async () => {
    setState('generating');
    setPages([]);
    setPreviewWidth(null);
    setClipped(false);
    setErrorMsg('');

    // Wait a tick for offscreen card to mount
    await new Promise((r) => setTimeout(r, 100));

    const el = cardRef.current;
    if (!el) {
      setState('error');
      setErrorMsg('渲染容器未就绪');
      return;
    }

    try {
      // Phase 1: Expand card to measure natural table widths (no wrapping constraint)
      el.style.width = `${SHARE_CARD_MAX_WIDTH}px`;
      await new Promise((r) => requestAnimationFrame(r));

      await waitForRenderComplete(el);
      await inlineImagesAsDataUrls(el);
      await waitForRenderComplete(el);

      // Measure widest table to determine optimal card width
      const tables = el.querySelectorAll('table');
      let maxTableWidth = 0;
      tables.forEach((table) => {
        maxTableWidth = Math.max(maxTableWidth, table.scrollWidth);
      });

      // Phase 2: Set card to optimal width — fits tables while capping at max
      const limits = canvasLimits(isIOSDevice());
      let card = await layOutCard(
        el,
        Math.max(
          baseWidth,
          Math.min(maxTableWidth + SHARE_CARD_PADDING, SHARE_CARD_MAX_WIDTH),
        ),
      );
      let plan = planShareCardExport(card, phone, limits);
      if (plan.relayoutWidth) {
        // Phase 3: the phone card would cut the reply or export blurrier
        // than the default one; the default width shows more, sharper.
        card = await layOutCard(el, plan.relayoutWidth);
        plan = planShareCardExport(card, phone, limits);
      }
      flushSync(() => setClipped(card.clipped));
      setPreviewWidth(card.width);
      const layout = planSharePages(
        measureSections(el),
        plan.pageHeight ? measureSolidSpans(el) : [],
        plan.pageHeight,
      );
      const imageOverlays = collectImageOverlays(el);
      // One SVG of the whole card; every page draws its rows from it.
      const svg = await loadCardImage(
        await toSvg(el, {
          cacheBust: true,
          includeQueryParams: true,
          fetchRequestInit: { credentials: 'include' },
          backgroundColor: '#ffffff',
        }),
      );
      const overlays = await loadOverlays(imageOverlays);
      const blobs: Blob[] = [];
      for (const [i, page] of layout.entries()) {
        blobs.push(
          await paintPage(
            el,
            svg,
            overlays,
            page,
            plan.pixelRatio,
            layout.length > 1 ? `${i + 1} / ${layout.length}` : null,
          ),
        );
      }
      // URLs only for pages the open dialog shows, so none outlives it.
      if (!open.current) return;
      setPages(blobs.map((blob) => ({ blob, url: URL.createObjectURL(blob) })));
      setState('preview');
    } catch (err) {
      setState('error');
      setErrorMsg(err instanceof Error ? err.message : '生成图片失败');
    }
  }, [baseWidth, phone]);

  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  useEffect(() => {
    generate();
  }, [generate]);

  useEffect(
    () => () => pages.forEach((page) => URL.revokeObjectURL(page.url)),
    [pages],
  );

  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);

  /** Saves the pages at `indices`, or all of them. */
  const handleSave = (indices = pages.map((_, i) => i)) => {
    const stamp = Date.now();
    const files = indices.map(
      (i) =>
        new File(
          [pages[i].blob],
          pages.length > 1
            ? `share-${stamp}-${i + 1}.png`
            : `share-${stamp}.png`,
          { type: pages[i].blob.type },
        ),
    );
    // Within the tap: iOS opens the share sheet only there.
    saveImageFiles(files).catch((err) => {
      console.error('Share image save failed:', err);
      showToast(
        '保存失败',
        err instanceof Error ? err.message : '图片保存出错，请重试',
      );
    });
  };

  const handleCopy = (index: number) => {
    const page = pages[index];
    if (!page) return;
    const failed = (err: unknown) => {
      console.error('Share image copy failed:', err);
      showToast('复制失败', '浏览器不支持复制图片到剪切板，请使用保存');
    };
    try {
      // Written within the tap, the image already in hand: Safari refuses a
      // clipboard write that follows an await.
      navigator.clipboard
        .write([new ClipboardItem({ [page.blob.type]: page.blob })])
        .then(() => {
          setCopiedIndex(index);
          setTimeout(
            () =>
              setCopiedIndex((current) => (current === index ? null : current)),
            2000,
          );
        }, failed);
    } catch (err) {
      failed(err);
    }
  };

  const copyLabel = (index: number, idle: string) =>
    copiedIndex === index ? (
      <>
        <Check className="text-success" />
        已复制
      </>
    ) : (
      <>
        <Copy />
        {idle}
      </>
    );

  return (
    <>
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        {/* Hug the card: its width plus the body padding (2 × 16px) and the
            preview ring, capped to the viewport. A phone's bottom sheet
            spans the screen instead. */}
        <DialogContent
          className="flex max-h-[88vh] max-w-none flex-col gap-0 p-0 sm:max-w-none phone:w-full!"
          style={{
            width: `min(calc(100vw - 2rem), ${(previewWidth ?? baseWidth) + 34}px)`,
          }}
        >
          {/* Header */}
          <DialogHeader className="border-b border-surface-border px-4 py-3 pr-12">
            <DialogTitle>生成分享图片</DialogTitle>
            <DialogDescription className="sr-only">
              将这条回复渲染为图片，可复制或保存
            </DialogDescription>
          </DialogHeader>

          {/* Body */}
          <div className="min-h-0 flex-1 overflow-auto p-4">
            {state === 'generating' && (
              <div className="flex flex-col items-center justify-center gap-3 py-16">
                <Spinner className="size-5 text-muted-foreground" />
                <span className="text-body text-muted-foreground">
                  正在渲染图片...
                </span>
              </div>
            )}

            {state === 'error' && (
              <div className="flex flex-col items-center justify-center gap-3 py-16">
                <span className="text-body text-error">{errorMsg}</span>
                <Button variant="outline" onClick={generate}>
                  重试
                </Button>
              </div>
            )}

            {state === 'preview' && pages.length > 0 && (
              <div className="flex flex-col items-center gap-4">
                {pages.length > 1 && (
                  <p className="text-caption text-muted-foreground">
                    回复较长，已分成 {pages.length} 张图片，可逐张复制或保存
                  </p>
                )}
                {pages.map((page, i) => (
                  <figure
                    key={page.url}
                    className="flex w-full flex-col items-center gap-2"
                  >
                    {pages.length > 1 && (
                      <figcaption
                        className="flex w-full items-center justify-between"
                        style={{
                          maxWidth: previewWidth
                            ? `${previewWidth}px`
                            : undefined,
                        }}
                      >
                        <span className="text-caption text-muted-foreground">
                          {i + 1} / {pages.length}
                        </span>
                        <div className="flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => handleCopy(i)}
                          >
                            {copyLabel(i, '复制')}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => handleSave([i])}
                          >
                            <Download />
                            保存
                          </Button>
                        </div>
                      </figcaption>
                    )}
                    <img
                      src={page.url}
                      alt={
                        pages.length > 1
                          ? `分享预览 ${i + 1}/${pages.length}`
                          : '分享预览'
                      }
                      className="block rounded-lg ring-1 ring-surface-border"
                      style={{
                        width: previewWidth ? `${previewWidth}px` : undefined,
                        maxWidth: '100%',
                        height: 'auto',
                      }}
                    />
                  </figure>
                ))}
              </div>
            )}
          </div>

          {/* Footer */}
          {state === 'preview' && (
            <DialogFooter className="m-0 rounded-b-xl border-surface-border">
              {pages.length === 1 && (
                <Button variant="outline" onClick={() => handleCopy(0)}>
                  {copyLabel(0, '复制图片')}
                </Button>
              )}
              <Button onClick={() => handleSave()}>
                <Download />
                {pages.length > 1 ? `保存全部 ${pages.length} 张` : '保存图片'}
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>

      {/* Hidden render area — offscreen but still layouted/paintable for iOS
          PWA rasterization. Portaled outside the dialog so its open animation
          (a transform) never scales the card while it is being measured. */}
      {createPortal(
        <div
          aria-hidden="true"
          style={{
            position: 'fixed',
            left: -10000,
            top: 0,
            pointerEvents: 'none',
          }}
        >
          <ShareCardRenderer
            ref={cardRef}
            content={message.content}
            senderName={senderName}
            timestamp={timestamp}
            groupJid={message.chat_jid}
            aiImageUrl={agentIdentity.imageUrl}
            aiEmoji={agentIdentity.emoji}
            aiColor={agentIdentity.color}
            minWidth={baseWidth}
            clipped={clipped}
          />
        </div>,
        document.body,
      )}
    </>
  );
}
