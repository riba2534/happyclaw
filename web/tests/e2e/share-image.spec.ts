import { expect, test, type Page } from '@playwright/test';

// The share-image dialog over the share-image harness. On a phone the card is
// laid out at 390px and exported at 3x while that shows the whole reply at
// no less than the 720 card's 2x; longer replies fall back to the 720 card.
// A card one image could only hold below 2x is exported as several pages,
// each at 2x, cut between lines of text and numbered in the footer. A reply
// cut on any card fades out above the footer instead of running over it.

const PHONE_QUERY = '(max-width: 1023px) and (pointer: coarse)';

interface PageExport {
  imageWidth: number;
  imageHeight: number;
  /** Dark pixels in a footer strip left of its centred caption. */
  footerInk: number;
  /** Ink where the page number goes, right of the caption. */
  numberInk: number;
  /** Ink in the rows on either side of a cut, where the page continues. */
  cutInk: number;
}

interface Export {
  phone: boolean;
  viewportWidth: number;
  dialogWidth: number;
  cardWidth: number;
  clipped: boolean;
  faded: boolean;
  pages: PageExport[];
}

async function share(page: Page, reply: string): Promise<Export> {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    (route) => route.fulfill({ json: {} }),
  );
  await page.goto(`/tests/e2e/share-image-harness.html?reply=${reply}`);
  await expect(page.getByAltText(/^分享预览/).first()).toBeVisible({
    timeout: 60_000,
  });
  const dialogWidth = (await page.getByRole('dialog').boundingBox())!.width;
  const result = await page.evaluate(async (phoneQuery) => {
    const portal = Array.from(document.body.children).find(
      (node) => (node as HTMLElement).style.left === '-10000px',
    )!;
    const card = portal.firstElementChild as HTMLElement;
    const footer = card.lastElementChild as HTMLElement;
    const body = footer.previousElementSibling as HTMLElement;
    const cardRect = card.getBoundingClientRect();
    const header = body.getBoundingClientRect().top - cardRect.top;
    const footerHeight = footer.getBoundingClientRect().height;
    const imgs = Array.from(
      document.querySelectorAll<HTMLImageElement>('img[alt^="分享预览"]'),
    );

    const pages = [];
    for (const [i, img] of imgs.entries()) {
      await img.decode();
      const scale = img.naturalWidth / cardRect.width;
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const ink = (
        x0: number,
        x1: number,
        y0: number,
        y1: number,
        dark: number,
      ) => {
        const left = Math.ceil(x0 * scale);
        const top = Math.ceil(y0 * scale);
        const pixels = ctx.getImageData(
          left,
          top,
          Math.floor(x1 * scale) - left,
          Math.floor(y1 * scale) - top,
        ).data;
        let count = 0;
        for (let p = 0; p < pixels.length; p += 4) {
          if (pixels[p] + pixels[p + 1] + pixels[p + 2] < 3 * dark) count += 1;
        }
        return count;
      };
      const height = img.naturalHeight / scale;
      const footerTop = height - footerHeight;
      const right = cardRect.width - 24;
      // Body text starts 24px in; the footer caption is centred, well clear.
      const footerInk = ink(24, 46, footerTop + 3, height - 3, 160);
      const numberInk = ink(right - 40, right, footerTop + 3, height - 3, 220);
      let cutInk = 0;
      // A continued slice starts 20px under the header; one that continues
      // ends 20px above the footer.
      if (i > 0) cutInk += ink(24, right, header + 20, header + 21.5, 230);
      if (i < imgs.length - 1) {
        cutInk += ink(24, right, footerTop - 21.5, footerTop - 20, 230);
      }
      pages.push({
        imageWidth: img.naturalWidth,
        imageHeight: img.naturalHeight,
        footerInk,
        numberInk,
        cutInk,
      });
    }

    return {
      phone: matchMedia(phoneQuery).matches,
      viewportWidth: window.innerWidth,
      cardWidth: Math.round(cardRect.width),
      clipped: body.scrollHeight - body.clientHeight > 1,
      faded: Array.from(body.children).some((child) =>
        getComputedStyle(child).backgroundImage.includes('gradient'),
      ),
      pages,
    };
  }, PHONE_QUERY);
  return { ...result, dialogWidth };
}

/** Several 2x pages within the long side, cut cleanly, each numbered. */
function expectSharpPages(shared: Export) {
  expect(shared.pages.length).toBeGreaterThan(1);
  for (const page of shared.pages) {
    expect(page.imageWidth).toBe(shared.cardWidth * 2);
    expect(page.imageHeight).toBeLessThanOrEqual(16_384);
    expect(page.cutInk).toBe(0);
    expect(page.footerInk).toBe(0);
    expect(page.numberInk).toBeGreaterThan(0);
  }
}

test.describe('share image', () => {
  test.setTimeout(120_000);

  test('a short reply gets the phone card at 3x, the sheet spanning the phone', async ({
    page,
  }) => {
    const shared = await share(page, 'short');
    if (shared.phone) {
      expect(shared.dialogWidth).toBeCloseTo(shared.viewportWidth, 0);
      expect(shared.cardWidth).toBe(390);
      expect(shared.pages[0].imageWidth).toBe(390 * 3);
    } else {
      // The card plus the body padding and the preview ring.
      expect(shared.dialogWidth).toBeCloseTo(720 + 34, 0);
      expect(shared.cardWidth).toBe(720);
      expect(shared.pages[0].imageWidth).toBe(720 * 2);
    }
    expect(shared.pages).toHaveLength(1);
    expect(shared.pages[0].numberInk).toBe(0);
    expect(shared.clipped).toBe(false);
    expect(shared.faded).toBe(false);
    expect(shared.pages[0].footerInk).toBe(0);
  });

  test('a reply the phone card could only export below 2x gets the 720 card at 2x', async ({
    page,
  }) => {
    const shared = await share(page, 'medium');
    expect(shared.cardWidth).toBe(720);
    expect(shared.pages).toHaveLength(1);
    expect(shared.pages[0].imageWidth).toBe(720 * 2);
    expect(shared.clipped).toBe(false);
    expect(shared.pages[0].footerInk).toBe(0);
  });

  test('a reply too long for one 2x image is exported whole as 2x pages', async ({
    page,
  }) => {
    const shared = await share(page, 'long');
    expect(shared.cardWidth).toBe(720);
    expect(shared.clipped).toBe(false);
    expect(shared.faded).toBe(false);
    expectSharpPages(shared);

    // A page saves on its own, named by its number.
    const download = page.waitForEvent('download');
    await page
      .getByRole('figure')
      .nth(1)
      .getByRole('button', { name: '保存' })
      .click();
    expect((await download).suggestedFilename()).toMatch(/^share-\d+-2\.png$/);
  });

  test('a reply cut on any card fades out above the footer, not over it', async ({
    page,
  }) => {
    const shared = await share(page, 'huge');
    expect(
      await page.evaluate(() => document.documentElement.dataset.replyLength),
    ).toMatch(/^[12]\d{4}$/);
    expect(shared.cardWidth).toBe(720);
    expect(shared.clipped).toBe(true);
    expect(shared.faded).toBe(true);
    expectSharpPages(shared);
  });

  test('pictures past the cut stay out of every page’s footer', async ({
    page,
  }) => {
    const shared = await share(page, 'images');
    expect(shared.clipped).toBe(true);
    expectSharpPages(shared);
  });
});
