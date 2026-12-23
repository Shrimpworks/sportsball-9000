// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONTROL_LEGEND, MATCH_TICKS, TICKS_PER_SECOND } from '../game/config';
import { RECONNECT_WINDOW_MS } from '../online/session';
import {
  HOWTO_HIDE_KEY,
  HOWTO_SEEN_KEY,
  RECONNECT_SECONDS,
  howToModel,
  markHowToShown,
  mountHowTo,
  setHowToHidden,
  shouldAutoShowHowTo,
  type HowToView,
  type StorageLike,
} from './howto';

const memory = (): StorageLike & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
};

describe('howToModel', () => {
  it('states the goal with the real match length and the right opponent', () => {
    const seconds = MATCH_TICKS / TICKS_PER_SECOND;
    const solo = howToModel({ online: false });
    expect(solo.goal).toContain(`${seconds}-second`);
    expect(solo.goal).toMatch(/computer/i);
    expect(solo.goal.length).toBeLessThan(110);
    const online = howToModel({ online: true });
    expect(online.goal).toContain(`${seconds}-second`);
    expect(online.goal).toMatch(/opponent/i);
    expect(online.goal).not.toMatch(/computer/i);
  });

  it('reads the controls from CONTROL_LEGEND (single source)', () => {
    expect(howToModel({ online: false }).controls).toEqual(CONTROL_LEGEND.map((c) => ({ keys: c.keys, label: c.label })));
    const rebind = [
      { keys: ['I', 'J', 'K', 'L'], label: 'move' },
      { keys: ['Q'], label: 'shoot' },
    ];
    expect(howToModel({ online: false }, rebind).controls).toEqual(rebind);
  });

  it('has a few short tips covering check, passing, stamina, the grace halo and the keeper catch', () => {
    const { tips } = howToModel({ online: false });
    expect(tips.length).toBeGreaterThanOrEqual(3);
    expect(tips.length).toBeLessThanOrEqual(5);
    const text = tips.join(' ').toLowerCase();
    for (const word of ['check', 'pass', 'stamina', 'halo', 'keeper']) expect(text).toContain(word);
    for (const tip of tips) expect(tip.length).toBeLessThan(110);
  });

  it('shows the online rules only online, and they match the real rules', () => {
    expect(howToModel({ online: false }).rules).toBeNull();
    const rules = howToModel({ online: true }).rules!;
    expect(rules.title).toBe('Online rules');
    const text = rules.items.join(' ');
    expect(text).toMatch(/no pause/i);
    expect(text).toMatch(/AFK/);
    expect(text).toContain(`${RECONNECT_SECONDS} s`);
    expect(text).toMatch(/forfeit/i);
    expect(text).toMatch(/rematch swaps sides/i);
    expect(text).toMatch(/host picks/i);
  });

  it('the reconnect window quoted to players is the real one', () => {
    expect(RECONNECT_SECONDS * 1000).toBe(RECONNECT_WINDOW_MS);
  });

  it('only the auto-shown host instance offers Do not show again, and the button label follows', () => {
    expect(howToModel({ online: true, auto: true })).toMatchObject({ dontShowAgain: true, closeLabel: 'Got it' });
    expect(howToModel({ online: true })).toMatchObject({ dontShowAgain: false, closeLabel: 'Back' });
    expect(howToModel({ online: false, auto: true }).dontShowAgain).toBe(false);
  });

  it('never names another game', () => {
    const m = howToModel({ online: true, auto: true });
    const text = JSON.stringify(m);
    expect(text).not.toMatch(/fifa|nintendo|sega|crunch|rocket|haxball/i);
  });
});

describe('auto-show storage rules', () => {
  it('shows once per browser session by default', () => {
    const storage = { session: memory(), local: memory() };
    expect(shouldAutoShowHowTo(storage)).toBe(true);
    markHowToShown(storage);
    expect(storage.session.data.get(HOWTO_SEEN_KEY)).toBe('1');
    expect(shouldAutoShowHowTo(storage)).toBe(false);
    expect(shouldAutoShowHowTo({ session: memory(), local: storage.local })).toBe(true); // a new session
  });

  it('Do not show again persists and can be undone', () => {
    const storage = { session: memory(), local: memory() };
    setHowToHidden(storage, true);
    expect(storage.local.data.get(HOWTO_HIDE_KEY)).toBe('1');
    expect(shouldAutoShowHowTo({ session: memory(), local: storage.local })).toBe(false);
    setHowToHidden(storage, false);
    expect(shouldAutoShowHowTo({ session: memory(), local: storage.local })).toBe(true);
  });

  it('survives unavailable or throwing storage', () => {
    const broken: StorageLike = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(() => shouldAutoShowHowTo({ session: broken, local: broken })).not.toThrow();
    expect(shouldAutoShowHowTo({ session: broken, local: broken })).toBe(true);
    expect(() => markHowToShown({ session: broken, local: broken })).not.toThrow();
    expect(() => setHowToHidden({ session: null, local: null }, true)).not.toThrow();
    expect(shouldAutoShowHowTo({ session: null, local: null })).toBe(true);
  });
});

describe('mountHowTo', () => {
  let host: HTMLElement;
  let view: HowToView;
  let onClose: ReturnType<typeof vi.fn<(info: { dontShowAgain: boolean }) => void>>;
  let opener: HTMLButtonElement;

  const q = <T extends HTMLElement = HTMLElement>(s: string): T => {
    const e = host.querySelector<T>(s);
    if (!e) throw new Error(`missing ${s}`);
    return e;
  };
  const visible = (e: HTMLElement): boolean => {
    for (let n: HTMLElement | null = e; n; n = n.parentElement) if (n.hidden) return false;
    return true;
  };
  const key = (k: string, init: KeyboardEventInit = {}, target: EventTarget = document.activeElement ?? document.body) => {
    const e = new KeyboardEvent('keydown', { key: k, code: k, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(e);
    return e;
  };

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    opener = document.createElement('button');
    opener.textContent = 'How to play';
    document.body.append(opener);
    opener.focus();
    onClose = vi.fn<(info: { dontShowAgain: boolean }) => void>();
    view = mountHowTo(host, { onClose });
  });
  afterEach(() => {
    view.destroy();
    host.remove();
    opener.remove();
  });

  it('is closed until opened, then a labelled modal dialog', () => {
    expect(view.isOpen).toBe(false);
    expect(visible(q('.howto'))).toBe(false);
    view.open({ online: false });
    expect(view.isOpen).toBe(true);
    const panel = q('.howto-panel');
    expect(panel.getAttribute('role')).toBe('dialog');
    expect(panel.getAttribute('aria-modal')).toBe('true');
    expect(host.querySelector(`#${panel.getAttribute('aria-labelledby')}`)!.textContent).toBe('How to play');
  });

  it('renders the controls as keycaps straight from CONTROL_LEGEND', () => {
    view.open({ online: false });
    const rows = [...host.querySelectorAll('.howto-controls li')];
    expect(rows).toHaveLength(CONTROL_LEGEND.length);
    rows.forEach((row, i) => {
      expect([...row.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual([...CONTROL_LEGEND[i]!.keys]);
      expect(row.textContent).toContain(CONTROL_LEGEND[i]!.label);
    });
  });

  it('follows a changed control table (rebinding later)', () => {
    view.destroy();
    view = mountHowTo(host, {}, [{ keys: ['Z'], label: 'dash' }]);
    view.open({ online: false });
    expect([...host.querySelectorAll('.howto-controls kbd')].map((k) => k.textContent)).toEqual(['Z']);
  });

  it('shows goal and tips, and the online rules box only online', () => {
    view.open({ online: false });
    expect(q('[data-howto="goal"]').textContent).toMatch(/computer/);
    expect(host.querySelectorAll('.howto-tips li').length).toBeGreaterThanOrEqual(3);
    expect(visible(q('[data-howto="rules"]'))).toBe(false);
    view.close();
    view.open({ online: true });
    expect(visible(q('[data-howto="rules"]'))).toBe(true);
    expect(host.querySelectorAll('[data-howto="rules"] li')).toHaveLength(howToModel({ online: true }).rules!.items.length);
    expect(q('[data-howto="goal"]').textContent).toMatch(/opponent/);
  });

  it('focuses the close button on open and gives focus back to the opener on close', () => {
    view.open({ online: false });
    expect(document.activeElement).toBe(q('[data-howto="close"]'));
    view.close();
    expect(view.isOpen).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('Esc closes, once, and is swallowed so nothing behind it reacts', () => {
    const behind = vi.fn();
    document.addEventListener('keydown', behind);
    view.open({ online: false });
    const e = key('Escape');
    expect(e.defaultPrevented).toBe(true);
    expect(view.isOpen).toBe(false);
    expect(behind).not.toHaveBeenCalled();
    key('Escape');
    document.removeEventListener('keydown', behind);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps other keys from reaching the page behind (R / Space must not toggle the lobby)', () => {
    const behind = vi.fn();
    document.addEventListener('keydown', behind);
    view.open({ online: true });
    key('r', { code: 'KeyR' });
    key(' ', { code: 'Space' });
    expect(behind).not.toHaveBeenCalled();
    view.close();
    key('r', { code: 'KeyR' });
    document.removeEventListener('keydown', behind);
    expect(behind).toHaveBeenCalledTimes(1);
  });

  it('the Back / Got it button closes', () => {
    view.open({ online: true });
    expect(q('[data-howto="close"]').textContent).toBe('Back');
    q<HTMLButtonElement>('[data-howto="close"]').click();
    expect(view.isOpen).toBe(false);
    view.open({ online: true, auto: true });
    expect(q('[data-howto="close"]').textContent).toBe('Got it');
  });

  it('traps Tab inside the dialog', () => {
    view.open({ online: true, auto: true });
    const check = q<HTMLInputElement>('[data-howto="dont-show"]');
    const close = q<HTMLButtonElement>('[data-howto="close"]');
    close.focus();
    expect(key('Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(check);
    expect(key('Tab', { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
    check.focus();
    key('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(close);
  });

  it('Do not show again is offered only to the auto instance and reported on close', () => {
    view.open({ online: true });
    expect(visible(q('[data-howto="dont-show-row"]'))).toBe(false);
    view.close();
    view.open({ online: true, auto: true });
    const check = q<HTMLInputElement>('[data-howto="dont-show"]');
    expect(visible(q('[data-howto="dont-show-row"]'))).toBe(true);
    expect(check.checked).toBe(false);
    check.click();
    view.close();
    expect(onClose).toHaveBeenLastCalledWith({ dontShowAgain: true });
    view.open({ online: true, auto: true });
    expect(q<HTMLInputElement>('[data-howto="dont-show"]').checked).toBe(false); // fresh each time
    q<HTMLButtonElement>('[data-howto="close"]').click();
    expect(onClose).toHaveBeenLastCalledWith({ dontShowAgain: false });
  });

  it('opening twice is harmless and close when closed does nothing', () => {
    view.close();
    expect(onClose).not.toHaveBeenCalled();
    view.open({ online: false });
    view.open({ online: false });
    expect(host.querySelectorAll('.howto')).toHaveLength(1);
    view.close();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('returns focus to an explicit opener even if a click never focused it', () => {
    document.body.focus();
    view.open({ online: false }, opener);
    view.close();
    expect(document.activeElement).toBe(opener);
  });

  it('does not restore focus to an opener that left the page', () => {
    view.open({ online: false });
    opener.remove();
    expect(() => view.close()).not.toThrow();
  });

  it('destroy removes the dialog and the key listener', () => {
    view.open({ online: false });
    view.destroy();
    expect(host.querySelector('.howto')).toBeNull();
    const behind = vi.fn();
    document.addEventListener('keydown', behind);
    key('r', { code: 'KeyR' });
    document.removeEventListener('keydown', behind);
    expect(behind).toHaveBeenCalledTimes(1);
  });
});
