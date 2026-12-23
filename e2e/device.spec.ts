import { devices, expect, test } from '@playwright/test';
import { openLanding, screen, watchErrors } from './helpers';

// Phones and tablets get a "not playable on this device yet" page instead of the game.
// Each project keeps its own engine (chromium, webkit or firefox), so the presets are used for their UA, viewport
// and touch flags only (Firefox ignores isMobile; detection works from the UA and pointer queries everywhere).
const { defaultBrowserType: _iphoneEngine, ...iPhone14 } = devices['iPhone 14'];
const { defaultBrowserType: _ipadEngine, ...iPad } = devices['iPad (gen 7)'];
const { defaultBrowserType: _pixelEngine, ...pixel7 } = devices['Pixel 7'];

const gate = (page: import('@playwright/test').Page) => page.locator('.device-gate');

async function expectGated(page: import('@playwright/test').Page, requests: string[]) {
  await expect(page.getByRole('heading', { level: 1 })).toContainText('is not playable on this device yet');
  await expect(gate(page)).toContainText('needs a keyboard and a larger screen');
  await expect(gate(page)).toContainText('Chrome or Edge');
  // The page is actually styled (a stylesheet slip once left it plain above 640 px wide, e.g. on an iPad).
  await expect(gate(page)).toHaveCSS('position', 'absolute');
  await expect(page.locator('.device-gate-card')).toHaveCSS('border-radius', '14px');
  await expect(page.locator('canvas')).toHaveCount(0); // no Phaser, no game
  await expect(page.locator('[data-screen="landing"]')).toHaveCount(0);
  // The game chunk (Phaser) is never even downloaded.
  expect(requests.filter((u) => /\/session-[\w-]+\.js/.test(u))).toEqual([]);
}

for (const [name, preset] of [
  ['iPhone 14', iPhone14],
  ['Pixel 7', pixel7],
  ['iPad', iPad],
] as const) {
  test.describe(`on ${name}`, () => {
    test.use(preset);

    test('shows the message and does not boot the game', async ({ page }) => {
      const { errors } = watchErrors(page);
      const requests: string[] = [];
      page.on('request', (r) => requests.push(r.url()));
      await page.goto('/');
      await expectGated(page, requests);
      expect(errors).toEqual([]);
    });

    test('an invite link shows the room code and a Copy button', async ({ page }) => {
      const requests: string[] = [];
      page.on('request', (r) => requests.push(r.url()));
      await page.goto('/?join=K7QXM');
      await expectGated(page, requests);
      await expect(page.locator('[data-gate="code"]')).toHaveText('K7QXM');
      await expect(page.locator('[data-gate="link"]')).toHaveValue(/\/\?join=K7QXM$/);
      await expect(page.getByRole('button', { name: 'Copy link' })).toBeVisible();
    });

    test('?device=ignore bypasses the gate (QA)', async ({ page }) => {
      await page.goto('/?device=ignore');
      await expect(screen(page, 'landing')).toBeVisible();
      await expect(gate(page)).toHaveCount(0);
    });
  });
}

// The gate stylesheet once ended up inside a max-width: 640px media block, so a tablet wider than that got an
// unstyled page. Check the styled layout at iPad widths, portrait and landscape.
for (const viewport of [
  { width: 768, height: 1024 },
  { width: 810, height: 1080 },
  { width: 1024, height: 768 },
]) {
  test.describe(`gate styling on a tablet at ${viewport.width}x${viewport.height}`, () => {
    test.use({ ...iPad, viewport });

    test('the card is centred and the text is styled, with an invite code', async ({ page }) => {
      await page.goto('/?join=ABCDE');
      await expect(page.getByRole('heading', { level: 1 })).toContainText('is not playable on this device yet');
      await expect(gate(page)).toHaveCSS('position', 'absolute');
      const card = page.locator('.device-gate-card');
      await expect(card).toHaveCSS('border-radius', '14px');
      const box = (await card.boundingBox())!;
      expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThanOrEqual(2); // centred horizontally
      expect(box.width).toBeLessThanOrEqual(480); // the card is capped, not stretched across the tablet
      await expect(page.getByRole('heading', { level: 1 })).toHaveCSS('font-size', '24px');
      await expect(page.locator('[data-gate="code"]')).toHaveCSS('font-size', '40px');
      await expect(page.locator('[data-gate="link"]')).toHaveCSS('border-radius', '8px');
    });
  });
}

// Touch laptops (a touch screen AND a mouse or trackpad) are covered by the unit tests: Playwright's hasTouch
// emulation also removes the fine pointer, so it cannot model one.
test.describe('on a desktop viewport', () => {
  test('the normal landing shows and there is no gate', async ({ page }) => {
    const { errors } = watchErrors(page);
    await openLanding(page);
    await expect(gate(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});
