import { expect, test } from '@playwright/test';
import { clockSeconds, openLanding, screen, visibleClock, waitOutResultGuard, watchErrors } from './helpers';

test.describe('spectate (AI vs AI)', () => {
  test('8x reaches the result screen with stats; Watch Again starts a fresh match; Change setup returns', { tag: '@cpu-heavy' }, async ({ page }) => {
    test.setTimeout(90_000);
    const { errors } = watchErrors(page);
    await openLanding(page);
    await screen(page, 'landing').getByRole('button', { name: 'Watch AI vs AI' }).click();
    await expect(screen(page, 'landing')).toBeHidden();

    const speed = page.locator('[data-hud="speed"]');
    await expect(speed).toBeVisible();
    await page.keyboard.press('Digit8');
    await expect(speed).toHaveText('8×');

    const result = screen(page, 'result');
    await expect(result).toBeVisible({ timeout: 45_000 }); // 90 s of play at 8x is about 11 to 15 s
    await expect(result.locator('[data-result="headline"]')).not.toBeEmpty();
    await expect(result.locator('[data-result="score"]')).toHaveText(/^\d+\s*[–-]\s*\d+$/);
    const rows = result.locator('[data-result="stats"] tbody tr');
    expect(await rows.count()).toBeGreaterThanOrEqual(4);
    await expect(result.getByRole('button', { name: 'Watch Again' })).toBeVisible();
    await expect(result.getByRole('button', { name: 'Change setup' })).toBeVisible();

    // A second match starts fresh and plays.
    await waitOutResultGuard(page);
    await result.getByRole('button', { name: 'Watch Again' }).click();
    await expect(result).toBeHidden();
    await expect(visibleClock(page)).toHaveText(/^1:(30|29|28|27)$/);
    const t = await clockSeconds(page);
    await expect.poll(() => clockSeconds(page), { timeout: 15_000 }).toBeLessThanOrEqual(t);
    await expect(result).toBeVisible({ timeout: 45_000 });

    await waitOutResultGuard(page);
    await result.getByRole('button', { name: 'Change setup' }).click();
    await expect(screen(page, 'landing')).toBeVisible();
    expect(errors).toEqual([]);
  });
});
