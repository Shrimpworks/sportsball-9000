// DEV MODE (docs/dev-mode.md): the menu is compiled out of the production build (vite preview) and present on the
// dev server (the same code a VITE_DEV_MODE=1 staging build ships), where the local relay reports `development`.
import { expect, test } from '@playwright/test';
import { DEV_PORT } from '../playwright.config';
import { openLanding, screen, watchErrors } from './helpers';

const dev = (page: import('@playwright/test').Page, part: string) => page.locator(`[data-dev-mode="${part}"]`);

test('the production build has no DEV menu at all', async ({ page }) => {
  watchErrors(page);
  await openLanding(page);
  await page.waitForTimeout(1500); // longer than the menu's /health check would take
  await expect(page.locator('[data-dev-mode]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^DEV/ })).toHaveCount(0);
});

test('dev build: the DEV button on the title screen opens the panel; settings persist, show as active, and reset', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(`http://127.0.0.1:${DEV_PORT}/`);
  await expect(screen(page, 'landing')).toBeVisible();
  const button = page.getByRole('button', { name: 'DEV settings' });
  await expect(button).toBeVisible();
  await button.click();
  const panel = page.getByRole('dialog', { name: 'DEV / STAGING ONLY' });
  await expect(panel).toBeVisible();
  // Live with the audio PR: opens the audio debug panel (diagnostics, Test sound) next to the DEV panel.
  await expect(panel.getByLabel('Audio debug panel')).toBeEnabled();
  await panel.getByLabel('Audio debug panel').click();
  await expect(page.locator('[data-audio-debug]')).toBeVisible();
  await expect(page.locator('[data-audio-test]')).toBeVisible();
  await expect(page.locator('[data-audio-timing]')).toContainText('phase');
  await panel.getByLabel('Net stats overlay').check();
  await expect(dev(page, 'active')).toHaveText('Active: Net stats overlay');
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(page.getByRole('button', { name: 'DEV settings, 1 active' })).toBeFocused();

  await page.reload();
  await page.getByRole('button', { name: 'DEV settings, 1 active' }).click();
  await expect(page.getByRole('dialog', { name: 'DEV / STAGING ONLY' }).getByLabel('Net stats overlay')).toBeChecked();
  await page.getByRole('button', { name: 'Reset all' }).click();
  await expect(dev(page, 'active')).toHaveText('Nothing active: everything is at its default.');
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('button', { name: 'DEV settings' })).toBeVisible();

  // AI style (a 'match' setting): picked here, applied to the next solo match, and named in the in-match badge.
  await page.getByRole('button', { name: 'DEV settings' }).click();
  await page.getByRole('dialog', { name: 'DEV / STAGING ONLY' }).getByLabel('AI style').selectOption('attacking');
  await page.keyboard.press('Escape');
  // Hidden during play, back on the pause menu.
  await screen(page, 'landing').getByRole('button', { name: 'Start Match' }).click();
  await expect(screen(page, 'landing')).toBeHidden();
  await expect(page.getByRole('button', { name: /^DEV settings/ })).toBeHidden();
  await expect(dev(page, 'badge')).toHaveText('DEV: AI style: Attacking');
  expect(await page.evaluate(() => (window as unknown as { __arena: { state: { aiStyle?: unknown } } }).__arena.state.aiStyle)).toEqual({ home: 'standard', away: 'attacking' });
  await page.keyboard.press('Escape');
  await expect(screen(page, 'paused')).toBeVisible();
  await expect(page.getByRole('button', { name: 'DEV settings, 1 active' })).toBeVisible();
  expect(errors.errors).toEqual([]);
});
