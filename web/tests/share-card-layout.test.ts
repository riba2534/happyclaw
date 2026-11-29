import { describe, expect, it } from 'vitest';
import {
  SHARE_PAGE_GAP,
  canvasLimits,
  exportPixelRatio,
  maxImageHeight,
  planShareCardExport,
  planSharePages,
  type ShareImagePage,
} from '../src/components/chat/share-card-layout';

const ios = canvasLimits(true);
const android = canvasLimits(false);
const card = (width: number, height: number, clipped = false) => ({
  width,
  height,
  clipped,
});

describe('exportPixelRatio', () => {
  it('keeps the preferred ratio while the canvas fits', () => {
    expect(exportPixelRatio(720, 3000, 2, android)).toBe(2);
    expect(exportPixelRatio(390, 2000, 3, ios)).toBe(3);
  });

  it('stays within the long side html-to-image would scale down to', () => {
    expect(exportPixelRatio(720, 12_000, 2, android)).toBeCloseTo(
      16_384 / 12_000,
    );
  });

  it('stays within iOS Safari’s canvas area and long side', () => {
    expect(exportPixelRatio(390, 5184, 3, ios)).toBeCloseTo(
      Math.sqrt(14_000_000 / (390 * 5184)),
    );
    expect(exportPixelRatio(390, 11_975, 3, ios)).toBeCloseTo(14_000 / 11_975);
  });
});

describe('planShareCardExport', () => {
  it('exports a desktop card at 2x', () => {
    expect(planShareCardExport(card(720, 3000), false, android)).toEqual({
      pixelRatio: 2,
    });
  });

  it('keeps a short reply’s phone card at 3x', () => {
    expect(planShareCardExport(card(390, 3000), true, android)).toEqual({
      pixelRatio: 3,
    });
    expect(planShareCardExport(card(390, 3000), true, ios)).toEqual({
      pixelRatio: 3,
    });
  });

  it('keeps the phone card while iOS still allows at least 2x', () => {
    const plan = planShareCardExport(card(390, 5184), true, ios);
    expect(plan.relayoutWidth).toBeUndefined();
    expect(plan.pixelRatio).toBeGreaterThan(2);
    expect(plan.pixelRatio).toBeLessThan(3);
  });

  it('lays a phone card that cuts the reply out at 720', () => {
    expect(
      planShareCardExport(card(390, 20_108, true), true, android),
    ).toMatchObject({ relayoutWidth: 720 });
  });

  it('lays a phone card out at 720 once its long side drops it below 2x', () => {
    // iOS: 14000 / 11975 ≈ 1.17x; Android: 16384 / 9000 ≈ 1.82x.
    expect(planShareCardExport(card(390, 11_975), true, ios)).toMatchObject({
      relayoutWidth: 720,
    });
    expect(planShareCardExport(card(390, 9000), true, android)).toMatchObject({
      relayoutWidth: 720,
    });
  });

  it('exports the 720 fallback like the desktop card, cut or not', () => {
    expect(planShareCardExport(card(720, 6000), true, android)).toEqual({
      pixelRatio: 2,
    });
    expect(planShareCardExport(card(720, 20_100, true), true, ios)).toEqual({
      pixelRatio: 2,
      pageHeight: maxImageHeight(720, 2, ios),
    });
  });

  it('splits a card one image could only hold below 2x into 2x pages', () => {
    // The reply behind this fix: 720 × 18255 went out as one 0.9x image.
    expect(planShareCardExport(card(720, 18_255), false, android)).toEqual({
      pixelRatio: 2,
      pageHeight: 8192,
    });
    // iOS runs out of canvas area first.
    expect(planShareCardExport(card(720, 6000), false, ios)).toEqual({
      pixelRatio: 2,
      pageHeight: Math.floor(14_000_000 / (720 * 4)),
    });
    // Right at the limit it is still one image.
    expect(planShareCardExport(card(720, 8192), false, android)).toEqual({
      pixelRatio: 2,
    });
  });

  it('treats a phone card a table widened to 720 or more as the default card', () => {
    expect(planShareCardExport(card(900, 3000), true, android)).toEqual({
      pixelRatio: 2,
    });
  });
});

describe('planSharePages', () => {
  // Header 0–64, content 64–(height − 40), footer 40.
  const sections = (height: number) => ({
    height,
    contentTop: 64,
    contentBottom: height - 40,
  });
  /** Text lines 24px tall every 30px, a 20px paragraph gap every 10 lines. */
  const lines = (top: number, bottom: number) => {
    const spans: Array<[number, number]> = [];
    let y = top;
    for (let i = 0; y + 24 <= bottom; i += 1) {
      spans.push([y, y + 24]);
      y += i % 10 === 9 ? 50 : 30;
    }
    return spans;
  };
  const contentSlices = (pages: ShareImagePage[]) =>
    pages.map((page) => page.segments[1]);
  const insideSpan = (y: number, spans: Array<[number, number]>) =>
    spans.some(([a, b]) => y > a + 0.01 && y < b - 0.01);

  it('keeps a card within the page height, or with none, as one page', () => {
    const one = [{ height: 5000, segments: [{ from: 0, to: 5000, at: 0 }] }];
    expect(planSharePages(sections(5000), [], undefined)).toEqual(one);
    expect(planSharePages(sections(5000), [], 5000)).toEqual(one);
  });

  it('cuts only between lines, every page within the page height', () => {
    const card = sections(18_255);
    const spans = lines(84, card.contentBottom - 20);
    const pages = planSharePages(card, spans, 8192);

    expect(pages).toHaveLength(3);
    for (const page of pages) expect(page.height).toBeLessThanOrEqual(8192);
    const slices = contentSlices(pages);
    expect(slices[0].from).toBe(64);
    expect(slices.at(-1)!.to).toBe(card.contentBottom);
    for (let i = 1; i < slices.length; i += 1) {
      expect(slices[i].from).toBe(slices[i - 1].to);
      expect(insideSpan(slices[i].from, spans)).toBe(false);
    }
  });

  it('balances the pages instead of filling all but the last', () => {
    const card = sections(18_255);
    const heights = planSharePages(
      card,
      lines(84, card.contentBottom - 20),
      8192,
    ).map((page) => page.height);
    expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(2000);
  });

  it('prefers a paragraph gap to a gap between lines', () => {
    const card = sections(18_255);
    const spans = lines(84, card.contentBottom - 20);
    const paragraphGaps = new Set<number>();
    for (let i = 1; i < spans.length; i += 1) {
      if (spans[i][0] - spans[i - 1][1] > 6) paragraphGaps.add(i);
    }
    for (const { from } of contentSlices(
      planSharePages(card, spans, 8192),
    ).slice(1)) {
      const next = spans.findIndex(([a]) => a >= from);
      expect(paragraphGaps.has(next)).toBe(true);
    }
  });

  it('repeats the header and footer, with a gap where a page continues', () => {
    const card = sections(12_000);
    const pages = planSharePages(card, lines(84, 11_940), 8192);
    expect(pages).toHaveLength(2);
    const [first, last] = pages;
    expect(first.segments[0]).toEqual({ from: 0, to: 64, at: 0 });
    expect(last.segments[0]).toEqual({ from: 0, to: 64, at: 0 });
    // First page: content straight under the header, a gap above the footer.
    expect(first.segments[1].at).toBe(64);
    const firstFooter = first.segments[2];
    expect(firstFooter.from).toBe(card.contentBottom);
    expect(firstFooter.at).toBeCloseTo(
      64 + first.segments[1].to - first.segments[1].from + SHARE_PAGE_GAP,
    );
    expect(first.height).toBeCloseTo(firstFooter.at + 40);
    // Last page: a gap under the header, the footer right after the content.
    expect(last.segments[1].at).toBe(64 + SHARE_PAGE_GAP);
    expect(last.segments[2].at).toBeCloseTo(
      64 + SHARE_PAGE_GAP + last.segments[1].to - last.segments[1].from,
    );
  });

  it('keeps every page within even a very small page height', () => {
    const card = sections(6000);
    const pages = planSharePages(card, lines(84, 5940), 300);
    for (const page of pages) expect(page.height).toBeLessThanOrEqual(300);
    expect(contentSlices(pages).at(-1)!.to).toBe(card.contentBottom);
  });

  it('cuts through a picture taller than a page, as it must', () => {
    const card = sections(20_000);
    const pages = planSharePages(card, [[100, 19_900]], 4861);
    for (const page of pages) expect(page.height).toBeLessThanOrEqual(4861);
    const slices = contentSlices(pages);
    expect(slices.at(-1)!.to).toBe(card.contentBottom);
  });
});
