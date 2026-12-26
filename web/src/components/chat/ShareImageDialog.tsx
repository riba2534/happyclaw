import { useState, useRef, useEffect, useCallback } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { Download, Copy, Check } from 'lucide-react';
import { toSvg } from 'html-to-image';
import { Message } from '../../stores/chat';
import { saveImageFile } from '../../utils/download';
import { showToast } from '../../utils/toast';
import { isIOSDevice } from '../../utils/url';
import { ShareCardRenderer } from './ShareCardRenderer';
import {
  SHARE_CARD_DEFAULT_WIDTH,
  SHARE_CARD_MAX_WIDTH,
  SHARE_CARD_PADDING,
  SHARE_CARD_PHONE_WIDTH,
  canvasLimits,
  exportPixelRatio,
  planShareCardExport,
  type ShareCardBox,
} from './share-card-layout';
import { canEncodePngInBands, encodePng } from '../../lib/png-encode';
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
  /** The message's attached pictures, shown above its text. */
  images?: string[];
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

/**
 * Draws the card and its image overlays, in CSS px, onto `ctx`; overlays
 * wholly outside `rows` are skipped.
 */
function paintCard(
  ctx: CanvasRenderingContext2D,
  svg: HTMLImageElement,
  overlays: LoadedOverlay[],
  width: number,
  height: number,
  rows: [number, number] = [0, height],
) {
  ctx.drawImage(svg, 0, 0, width, height);
  // In DOM order: a later image is drawn over an earlier one.
  for (const { overlay, img } of overlays) {
    if (overlay.y >= rows[1] || overlay.y + overlay.height <= rows[0]) continue;
    ctx.save();
    if (overlay.clip) {
      const [top, bottom] = overlay.clip;
      ctx.beginPath();
      ctx.rect(0, top, width, bottom - top);
      ctx.clip();
    }
    ctx.drawImage(img, overlay.x, overlay.y, overlay.width, overlay.height);
    ctx.restore();
  }
}

// Rows per band: a 1200px card at 2x makes a 2400 × 1024 canvas, far inside
// what iOS allows.
const BAND_ROWS = 1024;

/** The dialog closed while its image was still being drawn. */
class ShareImageCancelled extends Error {}

/**
 * The card as one PNG at `ratio`. The image is drawn a band of rows at a time
 * on a small canvas and encoded as it goes, so its height is not bound by the
 * largest canvas a browser allows. A browser without the encoder draws it on
 * one canvas, at a lower ratio where that canvas would be too large. Once
 * `wanted` turns false the next band stops the work.
 */
async function renderCardPng(
  card: HTMLElement,
  svg: HTMLImageElement,
  overlays: LoadedOverlay[],
  ratio: number,
  wanted: () => boolean,
): Promise<Blob> {
  const rect = card.getBoundingClientRect();
  const cssWidth = svg.naturalWidth || rect.width;
  const cssHeight = svg.naturalHeight || rect.height;
  const canvas = document.createElement('canvas');
  try {
    if (!canEncodePngInBands()) {
      const fallback = exportPixelRatio(
        cssWidth,
        cssHeight,
        ratio,
        canvasLimits(isIOSDevice()),
      );
      canvas.width = Math.round(cssWidth * fallback);
      canvas.height = Math.round(cssHeight * fallback);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法创建画布');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.scale(fallback, fallback);
      paintCard(ctx, svg, overlays, cssWidth, cssHeight);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/png'),
      );
      if (!blob) throw new Error('生成图片失败');
      return blob;
    }

    const width = Math.round(cssWidth * ratio);
    const height = Math.round(cssHeight * ratio);
    canvas.width = width;
    canvas.height = Math.min(BAND_ROWS, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('无法创建画布');
    return await encodePng(
      width,
      height,
      (y, count) => {
        if (!wanted()) throw new ShareImageCancelled();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, count);
        ctx.setTransform(ratio, 0, 0, ratio, 0, -y);
        paintCard(ctx, svg, overlays, cssWidth, cssHeight, [
          y / ratio,
          (y + count) / ratio,
        ]);
        return ctx.getImageData(0, 0, width, count).data;
      },
      BAND_ROWS,
    );
  } finally {
    // Let iOS reclaim the canvas right away.
    canvas.width = 0;
    canvas.height = 0;
  }
}

interface ShareImage {
  blob: Blob;
  url: string;
}

export function ShareImageDialog({
  onClose,
  message,
  images,
  agentName,
  agentAvatarUrl,
  agentAvatarEmoji,
  agentAvatarColor,
}: ShareImageDialogProps) {
  const [state, setState] = useState<GenerateState>('generating');
  const [image, setImage] = useState<ShareImage | null>(null);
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
    setImage(null);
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
      const imageOverlays = collectImageOverlays(el);
      const svg = await loadCardImage(
        await toSvg(el, {
          cacheBust: true,
          includeQueryParams: true,
          fetchRequestInit: { credentials: 'include' },
          backgroundColor: '#ffffff',
        }),
      );
      const blob = await renderCardPng(
        el,
        svg,
        await loadOverlays(imageOverlays),
        plan.pixelRatio,
        () => open.current,
      );
      // A URL only for an image the open dialog shows, so none outlives it.
      if (!open.current) return;
      setImage({ blob, url: URL.createObjectURL(blob) });
      setState('preview');
    } catch (err) {
      if (err instanceof ShareImageCancelled) return;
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

  useEffect(() => {
    if (!image) return;
    return () => URL.revokeObjectURL(image.url);
  }, [image]);

  const [copied, setCopied] = useState(false);

  const handleSave = () => {
    if (!image) return;
    const file = new File([image.blob], `share-${Date.now()}.png`, {
      type: image.blob.type,
    });
    // Within the tap: iOS opens the share sheet only there.
    saveImageFile(file).catch((err) => {
      console.error('Share image save failed:', err);
      showToast(
        '保存失败',
        err instanceof Error ? err.message : '图片保存出错，请重试',
      );
    });
  };

  const handleCopy = () => {
    if (!image) return;
    const failed = (err: unknown) => {
      console.error('Share image copy failed:', err);
      showToast('复制失败', '浏览器不支持复制图片到剪切板，请使用保存');
    };
    try {
      // Written within the tap, the image already in hand: Safari refuses a
      // clipboard write that follows an await.
      navigator.clipboard
        .write([new ClipboardItem({ [image.blob.type]: image.blob })])
        .then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        }, failed);
    } catch (err) {
      failed(err);
    }
  };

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
              将这条回复渲染为长图，可复制或保存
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

            {state === 'preview' && image && (
              <div className="flex justify-center">
                <img
                  src={image.url}
                  alt="分享预览"
                  className="block rounded-lg ring-1 ring-surface-border"
                  style={{
                    width: previewWidth ? `${previewWidth}px` : undefined,
                    maxWidth: '100%',
                    height: 'auto',
                  }}
                />
              </div>
            )}
          </div>

          {/* Footer */}
          {state === 'preview' && (
            <DialogFooter className="m-0 rounded-b-xl border-surface-border">
              <Button variant="outline" onClick={handleCopy}>
                {copied ? <Check className="text-success" /> : <Copy />}
                {copied ? '已复制' : '复制图片'}
              </Button>
              <Button onClick={handleSave}>
                <Download />
                保存图片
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
            images={images}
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
