import { expect, test, type Page } from '@playwright/test';
import { openLanding, startSoloWithKeyboard, watchErrors } from './helpers';

// The controls legend under the court must never clip, stay fully on screen with a margin below it, and the
// court must end above it. Above 1000 px wide it is ONE row; below that it wraps (two rows, three on
// very narrow windows) and the reserved band grows with it. Checked on the landing screen and in a running match.

const SIZES = [
  { width: 1280, height: 720 },
  { width: 1366, height: 768 },
  { width: 1024, height: 600 },
  { width: 900, height: 600 }, // half a screen, or a small laptop window: wraps
  { width: 700, height: 600 }, // narrower still
] as const;

const ONE_ROW_ABOVE = 1000;

async function expectLegendFits(page: Page, viewport: { width: number; height: number }) {
  const legend = page.locator('.arena-legend');
  await expect(legend).toBeVisible();
  const box = (await legend.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(viewport.height - (box.y + box.height)).toBeGreaterThanOrEqual(8); // margin under the legend

  // Nothing is clipped: the legend does not scroll, and every entry sits fully inside the legend's own box.
  const clipped = await legend.evaluate((el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1);
  expect(clipped).toBe(false);
  const outside = await legend.locator('li:visible').evaluateAll((els, b) => {
    const box = b as { x: number; y: number; width: number; height: number };
    return els.filter((e) => {
      const r = e.getBoundingClientRect();
      return r.left < box.x - 1 || r.right > box.x + box.width + 1 || r.top < box.y - 1 || r.bottom > box.y + box.height + 1;
    }).length;
  }, box);
  expect(outside).toBe(0);

  const tops = await legend.locator('li:visible').evaluateAll((els) => [...new Set(els.map((e) => Math.round(e.getBoundingClientRect().top)))]);
  if (viewport.width > ONE_ROW_ABOVE) expect(tops).toHaveLength(1);
  else expect(tops.length).toBeLessThanOrEqual(3);

  // The court shrinks instead of overlapping the legend.
  const canvas = (await page.locator('.arena-court-stage canvas').boundingBox())!;
  expect(canvas.y + canvas.height).toBeLessThanOrEqual(box.y);
}

for (const viewport of SIZES) {
  test.describe(`legend layout at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test('landing: nothing clipped, inside the viewport, court above it', async ({ page }) => {
      const { errors } = watchErrors(page);
      await openLanding(page);
      await expectLegendFits(page, viewport);
      expect(errors).toEqual([]);
    });

    test('in a match: still nothing clipped, court above it', async ({ page }) => {
      const { errors } = watchErrors(page);
      await openLanding(page);
      await startSoloWithKeyboard(page);
      await expectLegendFits(page, viewport);
      expect(errors).toEqual([]);
    });
  });
}
