// DEV MODE layout (docs/dev-mode.md): the DEV button, badge and net stats never cover HUD content (team names and
// swatches, YOU tags, level, score, clock) on any screen, at the sizes players use. Runs on the dev server, which
// is a DEV MODE build (the production build has no DEV menu at all: e2e/dev-mode.spec.ts).
import { expect, test, type Page } from '@playwright/test';
import { DEV_PORT } from '../playwright.config';

const SIZES = [
  [1280, 720],
  [1366, 768],
  [1024, 600],
  [900, 600],
  [700, 600],
] as const;
const HUD_PARTS = ['home-swatch', 'home-name', 'home-you', 'home-level', 'score', 'clock', 'away-level', 'away-you', 'away-name', 'away-swatch'];

type Box = { x: number; y: number; width: number; height: number };
const intersects = (a: Box, b: Box): boolean => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Visible boxes of the DEV elements and of the HUD parts, read in one go from the page. */
async function boxes(page: Page): Promise<{ dev: (Box & { part: string })[]; hud: (Box & { part: string })[] }> {
  return page.evaluate((parts) => {
    const shown = (el: Element) => (el as HTMLElement).checkVisibility?.() ?? (el as HTMLElement).offsetParent !== null;
    const box = (el: Element, part: string) => {
      const r = el.getBoundingClientRect();
      return { part, x: r.x, y: r.y, width: r.width, height: r.height };
    };
    const dev = ['button', 'badge', 'net-stats']
      .flatMap((p) => [...document.querySelectorAll(`[data-dev-mode="${p}"]`)].filter(shown).map((el) => box(el, p)))
      .filter((b) => b.width > 0 && b.height > 0);
    const hud = parts
      .flatMap((p) => [...document.querySelectorAll(`[data-hud="${p}"]`)].filter(shown).map((el) => box(el, p)))
      .filter((b) => b.width > 0 && b.height > 0);
    return { dev, hud };
  }, HUD_PARTS);
}

/** At every size: the expected DEV element is on screen, inside the viewport, and touches no HUD part. */
async function checkAllSizes(page: Page, screenName: string, expectDev: 'button' | 'badge'): Promise<void> {
  for (const [width, height] of SIZES) {
    await page.setViewportSize({ width, height });
    await expect(page.locator(`[data-dev-mode="${expectDev}"]`)).toBeVisible();
    await page.waitForTimeout(100); // let the layout settle after the resize
    const { dev, hud } = await boxes(page);
    expect(dev.map((d) => d.part), `${screenName} ${width}x${height}`).toContain(expectDev);
    for (const d of dev) {
      expect(d.x >= 0 && d.y >= 0 && d.x + d.width <= width && d.y + d.height <= height, `${screenName} ${width}x${height}: DEV ${d.part} inside the viewport`).toBe(true);
      for (const h of hud) {
        expect(intersects(d, h), `${screenName} ${width}x${height}: DEV ${d.part} ${JSON.stringify(d)} covers HUD ${h.part} ${JSON.stringify(h)}`).toBe(false);
      }
    }
  }
}

test.describe('DEV MODE controls never cover the HUD', () => {
  test.beforeEach(async ({ page }) => {
    // A 'match' setting is on, so the in-match badge shows (and the button reads "DEV · 1", its widest form).
    await page.addInitScript(() => localStorage.setItem('sportsball9000.dev.v1', JSON.stringify({ v: 1, values: { aiStyle: 'attacking' } })));
  });

  test('title, in-match, pause and result screens at 1280x720, 1366x768, 1024x600, 900x600 and 700x600', async ({ page }) => {
    test.setTimeout(90_000);
    await page.goto(`http://127.0.0.1:${DEV_PORT}/`);
    await expect(page.locator('[data-screen="landing"]')).toBeVisible();
    await checkAllSizes(page, 'title', 'button');

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator('[data-screen="landing"]').getByRole('button', { name: 'Start Match' }).click();
    await expect(page.locator('[data-hud="clock"]:visible')).toBeVisible();
    await checkAllSizes(page, 'in-match', 'badge');
    await expect(page.locator('[data-dev-mode="badge"]')).toHaveText('DEV: AI style: Attacking');

    await page.keyboard.press('Escape');
    await expect(page.locator('[data-screen="paused"]')).toBeVisible();
    await checkAllSizes(page, 'pause', 'button');

    await page.locator('[data-screen="paused"]').getByRole('button', { name: 'Resume' }).click();
    await expect(page.locator('[data-screen="paused"]')).toBeHidden();
    // Jump to full time through the dev handle (the same state the 90 s clock reaches), then the result screen.
    await page.evaluate(() => {
      (window as unknown as { __arena: { state: { ticksRemaining: number } } }).__arena.state.ticksRemaining = 2;
    });
    await expect(page.locator('[data-screen="result"]')).toBeVisible({ timeout: 10_000 });
    await checkAllSizes(page, 'result', 'button');
  });

  test('the online lobby at the same sizes', async ({ page }) => {
    await page.goto(`http://127.0.0.1:${DEV_PORT}/`);
    await page.getByRole('button', { name: 'Play Online' }).click();
    await page.getByRole('button', { name: 'Host a room' }).click();
    await expect(page.locator('[data-lobby="title"]')).toHaveText('Waiting for opponent');
    if (await page.getByRole('dialog', { name: 'How to play' }).isVisible().catch(() => false)) await page.keyboard.press('Escape');
    await checkAllSizes(page, 'lobby', 'button');
  });
});
