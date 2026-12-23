import { expect, test } from '@playwright/test';
import { clockSeconds, openLanding, screen, startSoloWithKeyboard, visibleClock, watchErrors } from './helpers';

test.describe('solo match (production build)', () => {
  test('landing shows the difficulty picker and the three entry points', async ({ page }) => {
    const { errors } = watchErrors(page);
    await openLanding(page);
    const levels = page.locator('[data-landing="difficulty"] input[type="radio"]');
    await expect(levels).toHaveCount(5);
    await expect(levels.nth(1)).toBeChecked(); // amateur is the default opponent
    const landing = screen(page, 'landing');
    await expect(landing.getByRole('button', { name: 'Start Match' })).toBeVisible();
    await expect(landing.getByRole('button', { name: 'Watch AI vs AI' })).toBeVisible();
    await expect(landing.getByRole('button', { name: 'Play Online' })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('Start Match with the keyboard; the clock counts down', async ({ page }) => {
    const { errors } = watchErrors(page);
    await openLanding(page);
    await startSoloWithKeyboard(page);
    await expect(visibleClock(page)).toHaveText(/^1:(30|29)$/);
    const start = await clockSeconds(page);
    await expect.poll(() => clockSeconds(page), { timeout: 15_000 }).toBeLessThan(start);
    expect(errors).toEqual([]);
  });

  test('pause menu: Esc opens it, Resume continues, Restart restarts, Change setup returns to landing', async ({ page }) => {
    const { errors } = watchErrors(page);
    await openLanding(page);
    await startSoloWithKeyboard(page);
    await expect.poll(() => clockSeconds(page)).toBeLessThanOrEqual(88);

    await page.keyboard.press('Escape');
    const paused = screen(page, 'paused');
    await expect(paused).toBeVisible();
    for (const name of ['Resume', 'Restart match', 'Change setup']) {
      await expect(paused.getByRole('button', { name })).toBeVisible();
    }
    // The match clock stands still while paused (a negative check, so it needs a short real wait).
    const frozen = await clockSeconds(page);
    await page.waitForTimeout(2200);
    expect(await clockSeconds(page)).toBe(frozen);

    await paused.getByRole('button', { name: 'Resume' }).click();
    await expect(paused).toBeHidden();
    await expect.poll(() => clockSeconds(page), { timeout: 15_000 }).toBeLessThan(frozen);

    await page.keyboard.press('Escape');
    await expect(paused).toBeVisible();
    await paused.getByRole('button', { name: 'Restart match' }).click();
    await expect(paused).toBeHidden();
    await expect(visibleClock(page)).toHaveText(/^1:(30|29)$/);

    await page.keyboard.press('Escape');
    await paused.getByRole('button', { name: 'Change setup' }).click();
    await expect(screen(page, 'landing')).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('movement, sprint, pass, shoot and switch keys leave the page healthy', async ({ page }) => {
    const { errors } = watchErrors(page);
    await openLanding(page);
    await startSoloWithKeyboard(page);
    for (const key of ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight']) {
      await page.keyboard.down(key);
      await page.keyboard.down('ShiftLeft');
      await page.keyboard.press('Space');
      await page.keyboard.press('KeyJ');
      await page.keyboard.press('KeyK');
      await page.keyboard.press('KeyL');
      await page.keyboard.press('KeyE');
      await page.keyboard.up('ShiftLeft');
      await page.keyboard.up(key);
    }
    // Still playing: no pause menu, clock still running.
    await expect(screen(page, 'paused')).toBeHidden();
    const t = await clockSeconds(page);
    await expect.poll(() => clockSeconds(page), { timeout: 15_000 }).toBeLessThan(t);
    expect(errors).toEqual([]);
  });
});
