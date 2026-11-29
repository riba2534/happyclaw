// The share card's layout widths and how sharply each layout can be exported,
// kept free of the DOM so the phone fallback can be tested on its own.

export const SHARE_CARD_DEFAULT_WIDTH = 720;
// A phone's card: as wide as its sheet, so the preview is read at about 1:1
// and the image suits the phone it is shared from.
export const SHARE_CARD_PHONE_WIDTH = 390;
export const SHARE_CARD_MAX_WIDTH = 1200;
export const SHARE_CARD_PADDING = 48; // 24px * 2

export const DEFAULT_EXPORT_PIXEL_RATIO = 2;
// The phone card is narrower; three device pixels keep it as sharp as the
// 720px card's two.
export const PHONE_EXPORT_PIXEL_RATIO = 3;
const MIN_EXPORT_PIXEL_RATIO = 0.6;

export interface CanvasLimits {
  maxPixels: number;
  maxSide: number;
}

/**
 * The largest canvas an export can use. iOS Safari caps the area and the long
 * side; elsewhere html-to-image scales any side above 16384 down itself.
 */
export function canvasLimits(ios: boolean): CanvasLimits {
  return ios
    ? { maxPixels: 14_000_000, maxSide: 14_000 }
    : { maxPixels: 48_000_000, maxSide: 16_384 };
}

/** The card as laid out at one width. */
export interface ShareCardBox {
  width: number;
  height: number;
  /** The reply is taller than the content area allows, so its end is cut. */
  clipped: boolean;
}

/** The ratio a `width` × `height` card actually exports at, `preferred` at most. */
export function exportPixelRatio(
  width: number,
  height: number,
  preferred: number,
  limits: CanvasLimits,
): number {
  let ratio = preferred;
  if (width * height * ratio * ratio > limits.maxPixels) {
    ratio = Math.sqrt(limits.maxPixels / Math.max(width * height, 1));
  }
  ratio = Math.min(ratio, limits.maxSide / Math.max(width, height, 1));
  return Math.max(MIN_EXPORT_PIXEL_RATIO, Math.min(preferred, ratio));
}

/** The tallest card, in CSS px, that one image holds at `ratio`. */
export function maxImageHeight(
  width: number,
  ratio: number,
  limits: CanvasLimits,
): number {
  return Math.floor(
    Math.min(
      limits.maxSide / ratio,
      limits.maxPixels / (Math.max(width, 1) * ratio * ratio),
    ),
  );
}

export interface ShareCardPlan {
  /** The ratio to export the measured card at. */
  pixelRatio: number;
  /** Lay the card out at this width and plan again instead of exporting it. */
  relayoutWidth?: number;
  /**
   * One image would drop below 2x: export the card as pages no taller than
   * this (CSS px), each at `pixelRatio`.
   */
  pageHeight?: number;
}

/**
 * How to export a measured card. A phone card narrower than the default one
 * is about 1.6× as tall, so a long reply soon gets cut or hits the canvas's
 * long side; it is kept only while it shows the whole reply at no less than
 * the default card's 2x, and otherwise falls back to the default width. A
 * card that one image could only hold below 2x is split into pages at 2x.
 */
export function planShareCardExport(
  card: ShareCardBox,
  phone: boolean,
  limits: CanvasLimits,
): ShareCardPlan {
  const phoneLayout = phone && card.width < SHARE_CARD_DEFAULT_WIDTH;
  const preferred = phoneLayout
    ? PHONE_EXPORT_PIXEL_RATIO
    : DEFAULT_EXPORT_PIXEL_RATIO;
  const pixelRatio = exportPixelRatio(
    card.width,
    card.height,
    preferred,
    limits,
  );
  if (
    phoneLayout &&
    (card.clipped || pixelRatio < DEFAULT_EXPORT_PIXEL_RATIO)
  ) {
    return { pixelRatio, relayoutWidth: SHARE_CARD_DEFAULT_WIDTH };
  }
  if (pixelRatio < DEFAULT_EXPORT_PIXEL_RATIO) {
    return {
      pixelRatio: preferred,
      pageHeight: maxImageHeight(card.width, preferred, limits),
    };
  }
  return { pixelRatio };
}

/** Where the card's content area lies, in CSS px from the card's top. */
export interface ShareCardSections {
  height: number;
  /** The header's bottom edge. */
  contentTop: number;
  /** The footer's top edge. */
  contentBottom: number;
}

/** The card's rows `from`–`to`, drawn from row `at` of a page down. */
export interface ShareImageSegment {
  from: number;
  to: number;
  at: number;
}

export interface ShareImagePage {
  /** CSS px. */
  height: number;
  /** Header, a slice of the content, footer: the footer comes last. */
  segments: ShareImageSegment[];
}

/**
 * The space a page leaves above and below its slice of the reply where it
 * continues from or onto another page, as the content area's own padding.
 */
export const SHARE_PAGE_GAP = 20;
// A cut looks for its widest free gap this far back from an even split.
const CUT_WINDOW = 0.25;
// A page that ends in a gap before the window is at least half this long.
const MIN_PAGE_CONTENT = 200;

/** The rows between `top` and `bottom` that no span covers. */
function freeGaps(
  spans: ReadonlyArray<readonly [number, number]>,
  top: number,
  bottom: number,
): Array<[number, number]> {
  const clipped = spans
    .map(([a, b]) => [Math.max(a, top), Math.min(b, bottom)] as const)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  const gaps: Array<[number, number]> = [];
  let y = top;
  for (const [a, b] of clipped) {
    if (a > y) gaps.push([y, a]);
    y = Math.max(y, b);
  }
  if (bottom > y) gaps.push([y, bottom]);
  return gaps;
}

/**
 * Where to end a page that starts at `start`: in the widest free gap between
 * three quarters of an even split of what is left and `start + room`, closest
 * to the even split among equals; else the last gap before `start + room`;
 * else (one picture or line taller than a page) at `start + room`.
 */
function chooseCut(
  gaps: ReadonlyArray<readonly [number, number]>,
  start: number,
  end: number,
  room: number,
): number {
  const remaining = end - start;
  const ideal = start + remaining / Math.ceil(remaining / room);
  const limit = start + room;
  const floor = ideal - (ideal - start) * CUT_WINDOW;
  let best: { y: number; size: number } | undefined;
  for (const [a, b] of gaps) {
    if (b <= floor || a >= limit) continue;
    const y = Math.min(Math.max((a + b) / 2, floor, a), limit, b);
    const size = Math.round(b - a);
    if (
      !best ||
      size > best.size ||
      (size === best.size && Math.abs(y - ideal) < Math.abs(best.y - ideal))
    ) {
      best = { y, size };
    }
  }
  if (best) return best.y;
  for (let i = gaps.length - 1; i >= 0; i -= 1) {
    const [a, b] = gaps[i];
    if (a >= limit) continue;
    const y = Math.min((a + b) / 2, limit);
    if (y > start + Math.min(room, MIN_PAGE_CONTENT) / 2) return y;
    break;
  }
  return limit;
}

/**
 * The pages a card is exported as. A card within `pageHeight` (or with none)
 * is one page. A taller one is split in its content area, between the
 * `solid` spans (text lines and pictures, in CSS px from the card's top) where
 * it can, each page repeating the header and footer.
 */
export function planSharePages(
  sections: ShareCardSections,
  solid: ReadonlyArray<readonly [number, number]>,
  pageHeight?: number,
): ShareImagePage[] {
  const { height, contentTop, contentBottom } = sections;
  if (pageHeight === undefined || height <= pageHeight) {
    return [{ height, segments: [{ from: 0, to: height, at: 0 }] }];
  }
  const footer = height - contentBottom;
  const room = Math.max(
    1,
    pageHeight - contentTop - footer - 2 * SHARE_PAGE_GAP,
  );
  const gaps = freeGaps(solid, contentTop, contentBottom);
  const slices: Array<[number, number]> = [];
  let start = contentTop;
  while (contentBottom - start > room) {
    const cut = chooseCut(gaps, start, contentBottom, room);
    slices.push([start, cut]);
    start = cut;
  }
  slices.push([start, contentBottom]);

  return slices.map(([from, to], i) => {
    const at = contentTop + (i > 0 ? SHARE_PAGE_GAP : 0);
    const footerAt =
      at + (to - from) + (i < slices.length - 1 ? SHARE_PAGE_GAP : 0);
    return {
      height: footerAt + footer,
      segments: [
        { from: 0, to: contentTop, at: 0 },
        { from, to, at },
        { from: contentBottom, to: height, at: footerAt },
      ],
    };
  });
}
