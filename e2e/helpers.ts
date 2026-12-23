import { expect, type Page } from '@playwright/test';
import { RESULT_INPUT_GUARD_MS } from '../src/ui/screens';

/** Collects uncaught page errors and console errors; assert `.errors` is empty at the end of a test. */
export function watchErrors(page: Page): { errors: string[] } {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
  });
  return { errors };
}

/** The match clock that is on screen (online mounts its own HUD while the landing HUD stays hidden in the DOM). */
export const visibleClock = (page: Page) => page.locator('[data-hud="clock"]:visible');

/** Seconds left on the match clock, from the HUD text "M:SS". */
export async function clockSeconds(page: Page): Promise<number> {
  const text = (await visibleClock(page).textContent()) ?? '';
  const m = /^(\d+):(\d{2})$/.exec(text.trim());
  if (!m) throw new Error(`unexpected clock text "${text}"`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export const screen = (page: Page, name: 'landing' | 'paused' | 'result') => page.locator(`[data-screen="${name}"]`);

/** Landing visible and ready (the app is mounted and the Start button exists). */
export async function openLanding(page: Page): Promise<void> {
  await page.goto('/');
  await expect(screen(page, 'landing')).toBeVisible();
}

/** Start a solo match with the keyboard (focus is on Start Match when the landing opens). */
export async function startSoloWithKeyboard(page: Page): Promise<void> {
  await expect(screen(page, 'landing').locator('[data-action="start"]')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(screen(page, 'landing')).toBeHidden();
}

/**
 * Result screens ignore clicks for RESULT_INPUT_GUARD_MS after they appear (so a stray key press at the
 * final whistle cannot trigger Play Again or Rematch). This is the one place a fixed wait is correct:
 * there is no DOM signal for the guard, and the constant comes from the app so the two cannot drift.
 */
export async function waitOutResultGuard(page: Page): Promise<void> {
  await page.waitForTimeout(RESULT_INPUT_GUARD_MS + 150);
}
