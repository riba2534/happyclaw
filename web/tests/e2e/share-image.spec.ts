import { expect, test, type Page } from '@playwright/test';

// The share-image dialog over the share-image harness. On a phone the card is
// laid out at 390px and exported at 3x while it is whole and short enough;
// longer replies fall back to the 720 card at 2x. However long the reply,
// it is exported as one image at that ratio, with copy and save at the
// bottom of the dialog. A reply cut on any card fades out above the footer
// instead of running over it.

const PHONE_QUERY = '(max-width: 1023px) and (pointer: coarse)';
// The long side one canvas holds on desktop (16384 px): the 720 card at 2x
// reaches it at this height.
const ONE_CANVAS_AT_2X = 8192;

interface Export {
  phone: boolean;
  viewportWidth: number;
  dialogWidth: number;
  cardWidth: number;
  cardHeight: number;
  imageWidth: number;
  imageHeight: number;
  previews: number;
  clipped: boolean;
  faded: boolean;
  /** Dark pixels in a footer strip left of its centred caption. */
  footerInk: number;
}

async function share(page: Page, reply: string): Promise<Export> {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    (route) => route.fulfill({ json: {} }),
  );
  await page.goto(`/tests/e2e/share-image-harness.html?reply=${reply}`);
  await expect(page.getByAltText('分享预览')).toBeVisible({ timeout: 60_000 });
  const dialogWidth = (await page.getByRole('dialog').boundingBox())!.width;
  const result = await page.evaluate(async (phoneQuery) => {
    const portal = Array.from(document.body.children).find(
      (node) => (node as HTMLElement).style.left === '-10000px',
    )!;
    const card = portal.firstElementChild as HTMLElement;
    const footer = card.lastElementChild as HTMLElement;
    const body = footer.previousElementSibling as HTMLElement;
    const img =
      document.querySelector<HTMLImageElement>('img[alt="分享预览"]')!;
    await img.decode();

    const cardRect = card.getBoundingClientRect();
    const footerRect = footer.getBoundingClientRect();
    const scaleX = img.naturalWidth / cardRect.width;
    const scaleY = img.naturalHeight / cardRect.height;
    // Body text starts 24px in; the footer caption is centred, well clear.
    const left = Math.ceil(24 * scaleX);
    const right = Math.floor(46 * scaleX);
    const top = Math.ceil((footerRect.top - cardRect.top + 3) * scaleY);
    const bottom = Math.floor((footerRect.bottom - cardRect.top - 3) * scaleY);
    // Only that strip: the whole image can be taller than a canvas allows.
    const canvas = document.createElement('canvas');
    canvas.width = right - left;
    canvas.height = bottom - top;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(
      img,
      left,
      top,
      canvas.width,
      canvas.height,
      0,
      0,
      canvas.width,
      canvas.height,
    );
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let footerInk = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] + pixels[i + 1] + pixels[i + 2] < 3 * 160) footerInk += 1;
    }

    return {
      phone: matchMedia(phoneQuery).matches,
      viewportWidth: window.innerWidth,
      cardWidth: Math.round(cardRect.width),
      cardHeight: cardRect.height,
      imageWidth: img.naturalWidth,
      imageHeight: img.naturalHeight,
      previews: document.querySelectorAll('[role="dialog"] img').length,
      clipped: body.scrollHeight - body.clientHeight > 1,
      faded: Array.from(body.children).some((child) =>
        getComputedStyle(child).backgroundImage.includes('gradient'),
      ),
      footerInk,
    };
  }, PHONE_QUERY);
  return { ...result, dialogWidth };
}

/** One image of the whole card at `ratio`, nothing over its footer. */
function expectOneImage(shared: Export, ratio: number) {
  expect(shared.previews).toBe(1);
  expect(shared.imageWidth).toBe(shared.cardWidth * ratio);
  expect(Math.abs(shared.imageHeight - shared.cardHeight * ratio)).toBeLessThan(
    ratio + 1,
  );
  expect(shared.footerInk).toBe(0);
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
      expectOneImage(shared, 3);
    } else {
      // The card plus the body padding and the preview ring.
      expect(shared.dialogWidth).toBeCloseTo(720 + 34, 0);
      expect(shared.cardWidth).toBe(720);
      expectOneImage(shared, 2);
    }
    expect(shared.clipped).toBe(false);
    expect(shared.faded).toBe(false);
  });

  test('a reply too tall for the phone card gets the 720 card at 2x', async ({
    page,
  }) => {
    const shared = await share(page, 'medium');
    expect(shared.cardWidth).toBe(720);
    expectOneImage(shared, 2);
    expect(shared.clipped).toBe(false);
  });

  test('a reply taller than one canvas holds at 2x is still one 2x image', async ({
    page,
    context,
    browserName,
  }) => {
    const shared = await share(page, 'long');
    expect(shared.cardWidth).toBe(720);
    expect(shared.cardHeight).toBeGreaterThan(ONE_CANVAS_AT_2X);
    expectOneImage(shared, 2);
    expect(shared.clipped).toBe(false);
    expect(shared.faded).toBe(false);

    // Copy and save are the dialog's last row, under the preview.
    const footer = page.locator('[data-slot="dialog-footer"]');
    await expect(footer.getByRole('button')).toHaveText([
      '复制图片',
      '保存图片',
    ]);
    const preview = (await page.getByAltText('分享预览').boundingBox())!;
    const copy = footer.getByRole('button', { name: '复制图片' });
    expect((await copy.boundingBox())!.y).toBeGreaterThan(
      Math.min(preview.y, page.viewportSize()!.height - 80),
    );

    if (browserName === 'chromium') {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await copy.click();
      await expect(
        footer.getByRole('button', { name: '已复制' }),
      ).toBeVisible();
      const copied = await page.evaluate(async () => {
        const [item] = await navigator.clipboard.read();
        const bitmap = await createImageBitmap(await item.getType('image/png'));
        return [bitmap.width, bitmap.height];
      });
      expect(copied).toEqual([shared.imageWidth, shared.imageHeight]);
    }

    const download = page.waitForEvent('download');
    await footer.getByRole('button', { name: '保存图片' }).click();
    expect((await download).suggestedFilename()).toMatch(/^share-\d+\.png$/);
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
    expectOneImage(shared, 2);
  });

  test('pictures past the cut stay out of the footer', async ({ page }) => {
    const shared = await share(page, 'images');
    expect(shared.clipped).toBe(true);
    expectOneImage(shared, 2);
  });
});
