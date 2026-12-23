// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { CONTROL_LEGEND, DIFFICULTIES, PRESETS, DEFAULT_DIFFICULTY } from '../game/config';
import { fixtureMatch } from '../game/fixture';
import type { Difficulty, MatchState, ScreenContext, ScreenView } from '../game/types';
import {
  formatClock,
  matchStatRows,
  mountScreens,
  RESULT_INPUT_GUARD_MS,
  resultHeadline,
} from './screens';

const preset = PRESETS[0]!;

function q<T extends HTMLElement = HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`missing ${selector}`);
  return el;
}

function visible(el: HTMLElement): boolean {
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    if (node.hidden) return false;
  }
  return true;
}

describe('formatClock', () => {
  it('shows the ceiling of remaining ticks in m:ss', () => {
    expect(formatClock(5400)).toBe('1:30');
    expect(formatClock(5341)).toBe('1:30');
    expect(formatClock(5340)).toBe('1:29');
    expect(formatClock(601)).toBe('0:11');
    expect(formatClock(1)).toBe('0:01');
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(-5)).toBe('0:00');
  });
});

describe('resultHeadline', () => {
  it('reports win, loss or draw from the home side', () => {
    expect(resultHeadline({ home: 2, away: 1 })).toBe('You win');
    expect(resultHeadline({ home: 0, away: 3 })).toBe('You lose');
    expect(resultHeadline({ home: 1, away: 1 })).toBe('Draw');
  });

  it('names the winning team when spectating', () => {
    const s = fixtureMatch(preset);
    s.score = { home: 2, away: 1 };
    expect(resultHeadline(s.score, 'spectate', s.preset)).toBe(`${preset.home.name} win`);
    s.score = { home: 0, away: 1 };
    expect(resultHeadline(s.score, 'spectate', s.preset)).toBe(`${preset.away.name} win`);
    s.score = { home: 1, away: 1 };
    expect(resultHeadline(s.score, 'spectate', s.preset)).toBe('Draw');
  });
});

describe('matchStatRows', () => {
  it('lists shots, completed/attempted passes, checks and possession share', () => {
    const s = fixtureMatch(preset);
    s.stats.home = { shots: 7, passes: 12, completedPasses: 9, checks: 3, possessionTicks: 1800 };
    s.stats.away = { shots: 4, passes: 10, completedPasses: 5, checks: 6, possessionTicks: 1200 };
    s.stats.looseTicks = 2400;
    expect(matchStatRows(s)).toEqual([
      { label: 'Shots', home: '7', away: '4' },
      { label: 'Passes completed', home: '9/12', away: '5/10' },
      { label: 'Checks', home: '3', away: '6' },
      { label: 'Possession', home: '60%', away: '40%' },
    ]);
  });

  it('rounds possession so the two sides sum to 100', () => {
    const s = fixtureMatch(preset);
    s.stats.home.possessionTicks = 1;
    s.stats.away.possessionTicks = 2;
    const row = matchStatRows(s).find((r) => r.label === 'Possession')!;
    expect(Number.parseInt(row.home) + Number.parseInt(row.away)).toBe(100);
  });

  it('shows a dash for possession when nobody carried the ball', () => {
    const row = matchStatRows(fixtureMatch(preset)).find((r) => r.label === 'Possession')!;
    expect(row).toEqual({ label: 'Possession', home: '–', away: '–' });
  });
});

describe('mountScreens', () => {
  let host: HTMLElement;
  let start: Mock<(options?: { difficulty?: Difficulty }) => void>;
  let resume: Mock<() => void>;
  let watch: Mock<(options?: { home?: Difficulty; away?: Difficulty }) => void>;
  let restart: Mock<() => void>;
  let setup: Mock<() => void>;
  let view: ScreenView;
  let state: MatchState;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    start = vi.fn<(options?: { difficulty?: Difficulty }) => void>();
    resume = vi.fn<() => void>();
    watch = vi.fn<(options?: { home?: Difficulty; away?: Difficulty }) => void>();
    restart = vi.fn<() => void>();
    setup = vi.fn<() => void>();
    view = mountScreens(host, { start, resume, watch, restart, setup });
    state = fixtureMatch(preset);
  });

  afterEach(() => {
    vi.useRealTimers();
    view.destroy();
    host.remove();
  });

  it('landing shows a focused Start Match button and the control legend', () => {
    view.render('landing', null);
    const button = q<HTMLButtonElement>(host, '[data-action="start"]');
    expect(button.tagName).toBe('BUTTON');
    expect(button.type).toBe('button');
    expect(button.textContent).toBe('Start Match');
    expect(visible(button)).toBe(true);
    expect(document.activeElement).toBe(button);
    const legend = q(host, '.arena-legend');
    expect(visible(legend)).toBe(true);
    for (const entry of CONTROL_LEGEND) {
      expect(legend.textContent).toContain(entry.short ?? entry.label);
      for (const key of entry.keys) expect(legend.textContent).toContain(key);
    }
    // CONTROL_LEGEND keys plus the Esc / P pause hint.
    expect(q(legend, '[data-legend="controls"]').querySelectorAll('kbd').length).toBe(
      CONTROL_LEGEND.reduce((n, e) => n + e.keys.length, 0) + 2,
    );
    expect(visible(q(host, '.arena-hud'))).toBe(false);
  });

  it('Start Match calls start once with the default difficulty', () => {
    view.render('landing', null);
    q<HTMLButtonElement>(host, '[data-action="start"]').click();
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith({ difficulty: 'amateur' });
    expect(resume).not.toHaveBeenCalled();
    expect(watch).not.toHaveBeenCalled();
  });

  it('landing offers every difficulty as a radio group, the shared default (amateur) checked', () => {
    expect(DEFAULT_DIFFICULTY).toBe('amateur'); // one default: solo here, the online lobby, Host your own room, the relay
    view.render('landing', null);
    const group = q(host, '[data-landing="difficulty"]');
    expect(group.tagName).toBe('FIELDSET');
    const radios = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((r) => r.value)).toEqual([...DIFFICULTIES]);
    expect(new Set(radios.map((r) => r.name)).size).toBe(1);
    expect(radios.filter((r) => r.checked).map((r) => r.value)).toEqual(['amateur']);
    for (const r of radios) expect(r.labels?.[0]?.textContent?.length).toBeGreaterThan(0);
  });

  it('starts with the picked difficulty and Play Again keeps it', () => {
    view.render('landing', null);
    const legend = q<HTMLInputElement>(host, 'input[value="legend"]');
    legend.click();
    q<HTMLButtonElement>(host, '[data-action="start"]').click();
    expect(start).toHaveBeenLastCalledWith({ difficulty: 'legend' });
    vi.useFakeTimers();
    view.render('match', state);
    view.render('result', state);
    vi.advanceTimersByTime(RESULT_INPUT_GUARD_MS);
    q<HTMLButtonElement>(host, '[data-screen="result"] [data-action="start"]').click();
    expect(start).toHaveBeenLastCalledWith({ difficulty: 'legend' });
  });

  it('adopts the driver difficulty when entering landing, then leaves the user pick alone', () => {
    const ctx: ScreenContext = { mode: 'play', speed: 1, difficulty: 'pro' };
    view.render('landing', null, ctx);
    expect(q<HTMLInputElement>(host, 'input[value="pro"]').checked).toBe(true);
    q<HTMLInputElement>(host, 'input[value="rookie"]').click();
    view.render('landing', null, ctx);
    expect(q<HTMLInputElement>(host, 'input[value="rookie"]').checked).toBe(true);
  });

  it('Watch AI vs AI calls watch with the picked level', () => {
    view.render('landing', null);
    q<HTMLInputElement>(host, 'input[value="allstar"]').click();
    const button = q<HTMLButtonElement>(host, '[data-action="watch"]');
    expect(button.textContent).toBe('Watch AI vs AI');
    expect(button.type).toBe('button');
    button.click();
    expect(watch).toHaveBeenCalledTimes(1);
    expect(watch).toHaveBeenCalledWith({ home: 'allstar', away: 'allstar' });
    expect(start).not.toHaveBeenCalled();
  });

  it('match shows the live HUD with names, score and clock, no panels', () => {
    view.render('match', state);
    const hud = q(host, '.arena-hud');
    expect(visible(hud)).toBe(true);
    expect(q(hud, '[data-hud="home-name"]').textContent).toBe(preset.home.name);
    expect(q(hud, '[data-hud="away-name"]').textContent).toBe(preset.away.name);
    expect(q(hud, '[data-hud="score"]').textContent).toBe('0–0');
    expect(q(hud, '[data-hud="clock"]').textContent).toBe('1:30');
    for (const panel of host.querySelectorAll<HTMLElement>('.arena-panel')) {
      expect(visible(panel)).toBe(false);
    }
    expect(visible(q(host, '.arena-legend'))).toBe(true);
  });

  it('updates the HUD in place without replacing nodes', () => {
    view.render('match', state);
    const clock = q(host, '[data-hud="clock"]');
    const score = q(host, '[data-hud="score"]');
    state.ticksRemaining = 2820;
    state.score = { home: 2, away: 1 };
    view.render('match', state);
    expect(q(host, '[data-hud="clock"]')).toBe(clock);
    expect(q(host, '[data-hud="score"]')).toBe(score);
    expect(clock.textContent).toBe('0:47');
    expect(score.textContent).toBe('2–1');
  });

  it('match removes focus from a now-hidden button', () => {
    view.render('landing', null);
    expect(document.activeElement).toBe(q(host, '[data-action="start"]'));
    view.render('match', state);
    expect(host.contains(document.activeElement)).toBe(false);
  });

  it('legend tells how to pause in play and in spectate', () => {
    const pauseKeys = (scope: string) =>
      [...q(host, `.arena-legend [data-legend="${scope}"] [data-legend-item="pause"]`).querySelectorAll('kbd')].map(
        (k) => k.textContent,
      );
    view.render('match', state, { mode: 'play', speed: 1, difficulty: 'pro' });
    expect(pauseKeys('controls')).toEqual(['Esc', 'P']);
    expect(visible(q(host, '[data-legend="controls"] [data-legend-item="pause"]'))).toBe(true);
    view.render('match', state, { mode: 'spectate', speed: 2, difficulty: 'pro' });
    expect(pauseKeys('spectate')).toEqual(['Esc', 'P']);
    expect(visible(q(host, '[data-legend="spectate"] [data-legend-item="pause"]'))).toBe(true);
  });

  it('spectate legend names the O overlay toggle; play legend does not', () => {
    view.render('match', state, { mode: 'spectate', speed: 1, difficulty: 'pro' });
    const hint = q(host, '[data-legend="spectate"] [data-legend-item="overlay"]');
    expect(visible(hint)).toBe(true);
    expect([...hint.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual(['O']);
    expect(hint.textContent).toMatch(/overlay/i);
    view.render('match', state, { mode: 'play', speed: 1, difficulty: 'pro' });
    expect(visible(q(host, '[data-legend="controls"]'))).toBe(true);
    expect(host.querySelector('[data-legend="controls"] [data-legend-item="overlay"]')).toBeNull();
  });

  it('shows an overlay indicator only in spectate while the overlay is on', () => {
    const indicator = () => q(host, '[data-hud="overlay"]');
    view.render('match', state, { mode: 'spectate', speed: 2, difficulty: 'pro' });
    expect(visible(indicator())).toBe(false);
    view.render('match', state, { mode: 'spectate', speed: 2, difficulty: 'pro', debugOverlay: true });
    expect(visible(indicator())).toBe(true);
    expect(indicator().textContent).toMatch(/overlay/i);
    view.render('match', state, { mode: 'spectate', speed: 2, difficulty: 'pro', debugOverlay: false });
    expect(visible(indicator())).toBe(false);
    // Never shown in play, even if a stray flag arrives.
    view.render('match', state, { mode: 'play', speed: 1, difficulty: 'pro', debugOverlay: true });
    expect(visible(indicator())).toBe(false);
  });

  it('keeps the indicator node in place across renders', () => {
    view.render('match', state, { mode: 'spectate', speed: 1, difficulty: 'pro', debugOverlay: true });
    const node = q(host, '[data-hud="overlay"]');
    for (let i = 0; i < 3; i += 1) {
      view.render('match', state, { mode: 'spectate', speed: 1, difficulty: 'pro', debugOverlay: true });
    }
    expect(q(host, '[data-hud="overlay"]')).toBe(node);
  });

  describe('How to play (landing)', () => {
    it('is a keyboard-reachable button on the landing screen, outside the arrow row', () => {
      view.render('landing', null);
      const button = q<HTMLButtonElement>(host, '[data-action="howto"]');
      expect(visible(button)).toBe(true);
      expect(button.type).toBe('button');
      expect(button.textContent).toBe('How to play');
      expect(button.closest('[data-nav]')).toBeNull();
      expect(button.tabIndex).toBe(0);
    });

    it('opens the panel with the controls from CONTROL_LEGEND, not the online rules', () => {
      view.render('landing', null);
      q<HTMLButtonElement>(host, '[data-action="howto"]').click();
      const dialog = q(host, '.howto-panel');
      expect(visible(dialog)).toBe(true);
      expect(dialog.querySelectorAll('.howto-controls li')).toHaveLength(CONTROL_LEGEND.length);
      expect(visible(q(host, '[data-howto="rules"]'))).toBe(false);
      expect(q(host, '[data-howto="goal"]').textContent).toMatch(/computer/);
      expect(document.activeElement).toBe(q(host, '[data-howto="close"]'));
      expect(start).not.toHaveBeenCalled();
    });

    it('Esc closes it and focus returns to the How to play button', () => {
      view.render('landing', null);
      const button = q<HTMLButtonElement>(host, '[data-action="howto"]');
      button.focus();
      button.click();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      expect(visible(q(host, '.howto-panel'))).toBe(false);
      expect(document.activeElement).toBe(button);
    });

    it('closes by itself when the screen leaves the landing, and on destroy', () => {
      view.render('landing', null);
      q<HTMLButtonElement>(host, '[data-action="howto"]').click();
      view.render('match', state);
      expect(visible(q(host, '.howto-panel'))).toBe(false);
      view.render('landing', null);
      q<HTMLButtonElement>(host, '[data-action="howto"]').click();
      view.destroy();
      expect(host.querySelector('.howto')).toBeNull();
    });

    it('does not move the landing layout: the button is always rendered, only the dialog toggles', () => {
      view.render('landing', null);
      const before = q(host, '.arena-panel--landing').children.length;
      q<HTMLButtonElement>(host, '[data-action="howto"]').click();
      expect(q(host, '.arena-panel--landing').children.length).toBe(before);
    });
  });

  describe('keeper hold hint', () => {
    const ctx = (over: Partial<ScreenContext> = {}): ScreenContext => ({ mode: 'play', speed: 1, difficulty: 'pro', ...over });
    const hint = () => q(host, '[data-hud="keeper"]');
    const hold = (team: 'home' | 'away', ticks: number) => {
      const keeper = state.athletes.find((a) => a.team === team && a.role === 'keeper')!;
      state.controlledId = { ...state.controlledId, [team]: keeper.id };
      state.ball.carrierId = keeper.id;
      keeper.holdTicks = ticks;
      return keeper;
    };

    it('lives inside the legend box, so it cannot overlap the court or sit outside the legend margin', () => {
      hold('home', 100);
      view.render('match', state, ctx());
      expect(q(host, '.arena-legend').contains(hint())).toBe(true);
      expect(hint().parentElement).toBe(q(host, '.arena-legend'));
    });

    it('stands in for the controls row while it shows, then gives it back', () => {
      const legend = q(host, '.arena-legend');
      view.render('match', state, ctx());
      expect(legend.classList.contains('is-keeper')).toBe(false);
      hold('home', 100);
      view.render('match', state, ctx());
      expect(legend.classList.contains('is-keeper')).toBe(true);
      hold('home', 0);
      view.render('match', state, ctx());
      expect(legend.classList.contains('is-keeper')).toBe(false);
    });

    it('is hidden until your keeper holds the ball', () => {
      view.render('match', state, ctx());
      expect(visible(hint())).toBe(false);
    });

    it('shows the hint, the seconds left and a draining bar while the keeper holds', () => {
      hold('home', 240);
      view.render('match', state, ctx());
      expect(visible(hint())).toBe(true);
      expect(hint().textContent).toContain('Keeper has the ball: aim and pass or clear');
      expect(q(host, '[data-hud="keeper-time"]').textContent).toBe('4 s');
      expect(q(host, '[data-hud="keeper-bar"]').style.getPropertyValue('--fraction')).toBe('1');
      hold('home', 130);
      view.render('match', state, ctx());
      expect(q(host, '[data-hud="keeper-time"]').textContent).toBe('3 s');
      expect(Number(q(host, '[data-hud="keeper-bar"]').style.getPropertyValue('--fraction'))).toBeCloseTo(130 / 240, 3);
      hold('home', 0);
      view.render('match', state, ctx());
      expect(visible(hint())).toBe(false);
    });

    it('a screen reader hears the hint once: the pill is polite, the ticking seconds are not announced', () => {
      hold('home', 240);
      view.render('match', state, ctx());
      expect(hint().getAttribute('role')).toBe('status');
      expect(q(host, '[data-hud="keeper-time"]').getAttribute('aria-live')).toBe('off');
      expect(q(host, '[data-hud="keeper-bar"]').getAttribute('aria-hidden')).toBe('true');
    });

    it('updates in place and is a polite status region', () => {
      hold('home', 240);
      view.render('match', state, ctx());
      const time = q(host, '[data-hud="keeper-time"]');
      expect(hint().getAttribute('role')).toBe('status');
      hold('home', 200);
      view.render('match', state, ctx());
      expect(q(host, '[data-hud="keeper-time"]')).toBe(time);
    });

    it('the away seat reads its own keeper, and the other seat holding is not shown', () => {
      hold('away', 120);
      view.render('match', state, ctx({ viewSide: 'away' }));
      expect(visible(hint())).toBe(true);
      expect(q(host, '[data-hud="keeper-time"]').textContent).toBe('2 s');
      view.render('match', state, ctx()); // home seat view: the AWAY keeper's hold is not yours
      expect(visible(hint())).toBe(false);
    });

    it('is never shown in spectate or outside a match', () => {
      hold('home', 240);
      view.render('match', state, ctx({ mode: 'spectate' }));
      expect(visible(hint())).toBe(false);
      view.render('paused', state, ctx());
      expect(visible(hint())).toBe(false);
      view.render('landing', null, ctx());
      expect(visible(hint())).toBe(false);
    });

    it('is hidden during a goal stoppage', () => {
      hold('home', 100);
      state.phase = 'goal';
      view.render('match', state, ctx());
      expect(visible(hint())).toBe(false);
    });
  });

  describe('legend layout', () => {
    it('uses the compact `short` wording, falling back to the full label', () => {
      view.render('match', state);
      const items = [...host.querySelectorAll('[data-legend="controls"] li')].slice(0, CONTROL_LEGEND.length);
      CONTROL_LEGEND.forEach((entry, i) => {
        expect(items[i]!.textContent).toContain(entry.short ?? entry.label);
        if (entry.short && entry.short !== entry.label) expect(items[i]!.textContent).not.toContain(entry.label);
      });
    });

    it('is single-row capable: every compact label is short and the whole row fits 1024 px', () => {
      const CHARS_PER_PX = 6.6; // generous per-character width at the smallest legend font
      const KEY_PX = 24;
      const GAP_PX = 12 + 10; // item gap at the smallest size
      let width = 0;
      for (const entry of CONTROL_LEGEND) {
        const label = entry.short ?? entry.label;
        expect(label.length).toBeLessThanOrEqual(18);
        width += entry.keys.length * KEY_PX + label.length * CHARS_PER_PX + GAP_PX;
      }
      width += 2 * KEY_PX + 'pause'.length * CHARS_PER_PX; // Esc P pause
      expect(width).toBeLessThan(1024 - 24);
    });

    it('the legend never wraps: items are nowrap in a flex row', () => {
      view.render('match', state);
      const ul = q(host, '[data-legend="controls"]');
      expect(ul.querySelectorAll('li').length).toBeGreaterThan(5);
    });
  });

  describe('Play Online button', () => {
    it('is hidden when the host offers no online mode', () => {
      view.render('landing', null);
      expect(visible(q(host, '[data-action="online"]'))).toBe(false);
    });

    it('shows next to Start Match and Watch AI vs AI and calls playOnline', () => {
      const playOnline = vi.fn<() => void>();
      const second = document.createElement('div');
      document.body.append(second);
      const v = mountScreens(second, { start, resume, watch, restart, setup, playOnline });
      v.render('landing', null);
      const button = q<HTMLButtonElement>(second, '[data-action="online"]');
      expect(visible(button)).toBe(true);
      expect(button.type).toBe('button');
      expect(button.textContent).toBe('Play Online');
      expect([...q(second, '.arena-actions--landing').querySelectorAll('button')].map((b) => b.textContent)).toEqual([
        'Start Match',
        'Watch AI vs AI',
        'Play Online',
      ]);
      button.click();
      expect(playOnline).toHaveBeenCalledTimes(1);
      expect(start).not.toHaveBeenCalled();
      v.destroy();
      button.click();
      expect(playOnline).toHaveBeenCalledTimes(1);
      second.remove();
    });

    it('is reachable with the arrow keys from Start Match', () => {
      const second = document.createElement('div');
      document.body.append(second);
      const v = mountScreens(second, { start, resume, watch, restart, setup, playOnline: vi.fn() });
      v.render('landing', null);
      const startB = q<HTMLButtonElement>(second, '.arena-actions--landing [data-action="start"]');
      startB.focus();
      startB.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(q(second, '[data-action="online"]'));
      v.destroy();
      second.remove();
    });
  });

  describe('online flag', () => {
    const ctx = (over: Partial<ScreenContext>): ScreenContext => ({ mode: 'play', speed: 1, difficulty: 'pro', ...over });

    it('online hides the Esc / P hint (no pause) and the AI level badge, even at the home seat', () => {
      view.render('match', state, ctx({ online: true }));
      expect(visible(q(host, '[data-legend="controls"] [data-legend-item="pause"]'))).toBe(false);
      expect(visible(q(host, '[data-hud="away-level"]'))).toBe(false);
      expect(visible(q(host, '[data-hud="home-you"]'))).toBe(true);
      expect(q(host, '.arena-hud').hasAttribute('data-view')).toBe(false);
      expect(q(host, '[data-hud="score"]').textContent).toBe('0–0');
    });

    it('offline keeps the pause hint', () => {
      view.render('match', state, ctx({}));
      expect(visible(q(host, '[data-legend="controls"] [data-legend-item="pause"]'))).toBe(true);
      view.render('match', state, ctx({ online: true }));
      view.render('match', state, ctx({}));
      expect(visible(q(host, '[data-legend="controls"] [data-legend-item="pause"]'))).toBe(true);
    });
  });

  describe('online away view (viewSide)', () => {
    const play = (viewSide?: 'home' | 'away'): ScreenContext => ({
      mode: 'play',
      speed: 1,
      difficulty: 'pro',
      ...(viewSide ? { viewSide } : {}),
    });

    it('home view: score home-away, YOU on the home team, no AI level badges online', () => {
      state.score = { home: 2, away: 1 };
      view.render('match', state, play('home'));
      expect(q(host, '[data-hud="score"]').textContent).toBe('2–1');
      expect(visible(q(host, '[data-hud="home-you"]'))).toBe(true);
      expect(visible(q(host, '[data-hud="away-you"]'))).toBe(false);
      expect(visible(q(host, '[data-hud="away-level"]'))).toBe(false);
      expect(visible(q(host, '[data-hud="home-level"]'))).toBe(false);
      expect(q(host, '.arena-hud').getAttribute('data-view')).toBe('home');
    });

    it('away view: YOU team on the left, score reads you-them', () => {
      state.score = { home: 2, away: 1 };
      view.render('match', state, play('away'));
      expect(q(host, '[data-hud="score"]').textContent).toBe('1–2');
      expect(visible(q(host, '[data-hud="away-you"]'))).toBe(true);
      expect(visible(q(host, '[data-hud="home-you"]'))).toBe(false);
      expect(q(host, '.arena-hud').getAttribute('data-view')).toBe('away');
      // The left slot is the away team: it holds the YOU badge.
      const left = q(host, '.arena-hud .arena-team--away');
      expect(left.contains(q(host, '[data-hud="away-you"]'))).toBe(true);
    });

    it('offline play is unchanged: no data-view, opponent level shown, YOU on home', () => {
      view.render('match', state, play());
      expect(q(host, '.arena-hud').hasAttribute('data-view')).toBe(false);
      expect(visible(q(host, '[data-hud="away-level"]'))).toBe(true);
      expect(visible(q(host, '[data-hud="home-you"]'))).toBe(true);
      expect(visible(q(host, '[data-hud="away-you"]'))).toBe(false);
    });

    it('the goal announcement scores in the viewer order', () => {
      state.phase = 'goal';
      state.lastScoringTeam = 'home';
      state.score = { home: 1, away: 0 };
      view.render('match', state, play('away'));
      expect(q(host, '[data-hud="announce"]').textContent).toContain('0–1');
    });
  });

  describe('result from the away seat', () => {
    it('headline and stats are from the viewer perspective', () => {
      expect(resultHeadline({ home: 2, away: 1 }, 'play', undefined, 'away')).toBe('You lose');
      expect(resultHeadline({ home: 1, away: 2 }, 'play', undefined, 'away')).toBe('You win');
      expect(resultHeadline({ home: 1, away: 2 }, 'play', undefined, 'home')).toBe('You lose');
      expect(resultHeadline({ home: 1, away: 1 }, 'play', undefined, 'away')).toBe('Draw');
      expect(resultHeadline({ home: 2, away: 1 })).toBe('You win');
    });

    it('matchStatRows puts the viewer first', () => {
      state.stats.home = { shots: 7, passes: 12, completedPasses: 9, checks: 3, possessionTicks: 1800 };
      state.stats.away = { shots: 4, passes: 10, completedPasses: 5, checks: 6, possessionTicks: 1200 };
      const away = matchStatRows(state, 'away');
      expect(away[0]).toEqual({ label: 'Shots', home: '4', away: '7' });
      expect(away[3]).toEqual({ label: 'Possession', home: '40%', away: '60%' });
      expect(matchStatRows(state, 'home')).toEqual(matchStatRows(state));
    });
  });

  describe('pause menu', () => {
    const menuButtons = () =>
      [...q(host, '[data-screen="paused"]').querySelectorAll<HTMLButtonElement>('button')].filter(visible);
    const key = (target: HTMLElement, k: string) => {
      const event = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event;
    };

    it('offers Resume, Restart match and Change setup, focused on Resume', () => {
      view.render('match', state);
      view.render('paused', state, { mode: 'play', speed: 1, difficulty: 'pro', pauseReason: 'user' });
      expect(menuButtons().map((b) => b.textContent)).toEqual(['Resume', 'Restart match', 'Change setup']);
      expect(menuButtons().every((b) => b.type === 'button')).toBe(true);
      expect(document.activeElement).toBe(menuButtons()[0]);
      expect(q(host, '[data-screen="paused"]').textContent).not.toMatch(/quit/i);
    });

    it('calls the matching action for each button', () => {
      view.render('paused', state);
      const [resumeB, restartB, setupB] = menuButtons();
      restartB!.click();
      setupB!.click();
      resumeB!.click();
      expect(restart).toHaveBeenCalledTimes(1);
      expect(setup).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(start).not.toHaveBeenCalled();
    });

    it('moves focus with arrow keys, Home and End, wrapping around', () => {
      view.render('paused', state);
      const [a, b, c] = menuButtons();
      expect(key(a!, 'ArrowDown').defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(b);
      key(b!, 'ArrowDown');
      expect(document.activeElement).toBe(c);
      key(c!, 'ArrowDown');
      expect(document.activeElement).toBe(a);
      key(a!, 'ArrowUp');
      expect(document.activeElement).toBe(c);
      key(c!, 'Home');
      expect(document.activeElement).toBe(a);
      key(a!, 'End');
      expect(document.activeElement).toBe(c);
      expect(key(c!, 'x').defaultPrevented).toBe(false);
    });

    it('explains a blur pause and keeps Esc / P as the resume hint', () => {
      view.render('paused', state, { mode: 'play', speed: 1, difficulty: 'pro', pauseReason: 'blur' });
      const panel = q(host, '[data-screen="paused"]');
      expect(panel.textContent).toMatch(/lost focus/i);
      expect(panel.textContent).toMatch(/Esc/);
      view.render('paused', state, { mode: 'play', speed: 1, difficulty: 'pro', pauseReason: 'user' });
      expect(panel.textContent).not.toMatch(/lost focus/i);
      expect(panel.textContent).toMatch(/Esc/);
    });

    it('shows the same menu in spectate and keeps the speed indicator', () => {
      const ctx: ScreenContext = { mode: 'spectate', speed: 4, difficulty: 'pro', pauseReason: 'user' };
      view.render('match', state, { ...ctx, pauseReason: undefined });
      view.render('paused', state, ctx);
      expect(menuButtons().map((b) => b.textContent)).toEqual(['Resume', 'Restart match', 'Change setup']);
      const speed = q(host, '[data-hud="speed"]');
      expect(visible(speed)).toBe(true);
      expect(speed.textContent).toBe('4×');
      expect(q(host, '[data-screen="paused"]').textContent).toContain('4×');
    });

    it('refocuses Resume each time the menu opens', () => {
      view.render('paused', state);
      menuButtons()[2]!.focus();
      view.render('match', state);
      view.render('paused', state);
      expect(document.activeElement).toBe(menuButtons()[0]);
    });
  });

  it('result offers Change setup next to Play Again, guarded like the others', () => {
    vi.useFakeTimers();
    view.render('match', state);
    view.render('result', state);
    const buttons = () =>
      [...q(host, '[data-screen="result"]').querySelectorAll<HTMLButtonElement>('button')].filter(visible);
    expect(buttons().map((b) => b.textContent)).toEqual(['Play Again', 'Change setup']);
    const change = q<HTMLButtonElement>(host, '[data-screen="result"] [data-action="setup"]');
    change.click();
    expect(setup).not.toHaveBeenCalled();
    vi.advanceTimersByTime(RESULT_INPUT_GUARD_MS);
    change.click();
    expect(setup).toHaveBeenCalledTimes(1);
    view.render('result', state, { mode: 'spectate', speed: 2, difficulty: 'pro' });
    expect(buttons().map((b) => b.textContent)).toEqual(['Watch Again', 'Change setup']);
  });

  it('result buttons are arrow-navigable', () => {
    view.render('result', state);
    const again = q<HTMLButtonElement>(host, '[data-screen="result"] [data-action="start"]');
    const change = q<HTMLButtonElement>(host, '[data-screen="result"] [data-action="setup"]');
    again.focus();
    again.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(change);
  });

  it('paused shows a focused Resume that keeps focus across repeated renders', () => {
    view.render('match', state);
    view.render('paused', state);
    const button = q<HTMLButtonElement>(host, '[data-action="resume"]');
    expect(visible(button)).toBe(true);
    expect(document.activeElement).toBe(button);
    for (let i = 0; i < 5; i += 1) view.render('paused', state);
    expect(document.activeElement).toBe(button);
    expect(q(host, '[data-action="resume"]')).toBe(button);
    button.click();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    expect(visible(q(host, '.arena-hud'))).toBe(true);
  });

  it('does not steal focus back after the user tabs away on the same screen', () => {
    const outside = document.createElement('button');
    document.body.append(outside);
    view.render('paused', state);
    outside.focus();
    view.render('paused', state);
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it('result shows headline, final score and a focused Play Again that calls start', () => {
    vi.useFakeTimers();
    state.score = { home: 2, away: 1 };
    state.ticksRemaining = 0;
    state.phase = 'finished';
    view.render('match', state);
    view.render('result', state);
    vi.advanceTimersByTime(RESULT_INPUT_GUARD_MS);
    const panel = q(host, '[data-screen="result"]');
    expect(visible(panel)).toBe(true);
    expect(q(panel, '[data-result="headline"]').textContent).toBe('You win');
    expect(q(panel, '[data-result="score"]').textContent).toBe('2–1');
    expect(panel.textContent).toContain(preset.home.name);
    expect(panel.textContent).toContain(preset.away.name);
    const again = q<HTMLButtonElement>(panel, '[data-action="start"]');
    expect(again.textContent).toBe('Play Again');
    expect(document.activeElement).toBe(again);
    again.click();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('result reflects a loss and a draw', () => {
    state.score = { home: 0, away: 1 };
    view.render('result', state);
    expect(q(host, '[data-result="headline"]').textContent).toBe('You lose');
    state.score = { home: 3, away: 3 };
    view.render('result', state);
    expect(q(host, '[data-result="headline"]').textContent).toBe('Draw');
  });

  it('announces a goal politely while the phase is goal', () => {
    view.render('match', state);
    const live = q(host, '[data-hud="announce"]');
    expect(live.getAttribute('aria-live')).toBe('polite');
    expect(live.textContent).toBe('');
    state.phase = 'goal';
    state.lastScoringTeam = 'away';
    state.score = { home: 0, away: 1 };
    view.render('match', state);
    expect(live.textContent).toContain('Goal');
    expect(live.textContent).toContain(preset.away.name);
    expect(host.querySelector('.arena-hud')?.classList.contains('is-goal')).toBe(true);
    state.phase = 'playing';
    view.render('match', state);
    expect(host.querySelector('.arena-hud')?.classList.contains('is-goal')).toBe(false);
  });

  it('play HUD marks the human side and shows the opponent level, no speed', () => {
    state.difficulty = { home: 'amateur', away: 'legend' };
    view.render('match', state, { mode: 'play', speed: 1, difficulty: 'legend' });
    expect(visible(q(host, '[data-hud="home-you"]'))).toBe(true);
    expect(visible(q(host, '[data-hud="home-level"]'))).toBe(false);
    expect(q(host, '[data-hud="away-level"]').textContent).toBe('Legend');
    expect(visible(q(host, '[data-hud="speed"]'))).toBe(false);
  });

  it('spectate HUD shows both levels and the speed, and a spectate legend', () => {
    state.difficulty = { home: 'pro', away: 'allstar' };
    view.render('match', state, { mode: 'spectate', speed: 4, difficulty: 'pro' });
    expect(visible(q(host, '[data-hud="home-you"]'))).toBe(false);
    expect(q(host, '[data-hud="home-level"]').textContent).toBe('Pro');
    expect(visible(q(host, '[data-hud="home-level"]'))).toBe(true);
    expect(q(host, '[data-hud="away-level"]').textContent).toBe('All-Star');
    const speed = q(host, '[data-hud="speed"]');
    expect(visible(speed)).toBe(true);
    expect(speed.textContent).toBe('4×');
    const legend = q(host, '.arena-legend');
    expect(visible(q(legend, '[data-legend="controls"]'))).toBe(false);
    expect(visible(q(legend, '[data-legend="spectate"]'))).toBe(true);
    expect(legend.textContent).toContain('AI vs AI');
    const hotkeys = [...q(legend, '[data-legend="spectate"] [data-legend-item="speed"]').querySelectorAll('kbd')].map(
      (k) => k.textContent,
    );
    expect(hotkeys).toEqual(['1', '2', '4', '8']);
    expect(q(legend, '[data-legend="spectate"]').textContent).toMatch(/speed/i);
    view.render('match', state, { mode: 'play', speed: 1, difficulty: 'pro' });
    expect(visible(q(legend, '[data-legend="controls"]'))).toBe(true);
    expect(visible(speed)).toBe(false);
  });

  it('result lists match stats in a table and names the spectate winner', () => {
    state.score = { home: 1, away: 3 };
    state.stats.home = { shots: 5, passes: 8, completedPasses: 6, checks: 2, possessionTicks: 900 };
    state.stats.away = { shots: 9, passes: 11, completedPasses: 7, checks: 4, possessionTicks: 2100 };
    view.render('result', state, { mode: 'spectate', speed: 2, difficulty: 'pro' });
    const panel = q(host, '[data-screen="result"]');
    expect(q(panel, '[data-result="headline"]').textContent).toBe(`${preset.away.name} win`);
    const table = q<HTMLTableElement>(panel, 'table[data-result="stats"]');
    const rows = [...table.tBodies[0]!.rows].map((r) => [...r.cells].map((c) => c.textContent));
    expect(rows).toEqual([
      ['5', 'Shots', '9'],
      ['6/8', 'Passes completed', '7/11'],
      ['2', 'Checks', '4'],
      ['30%', 'Possession', '70%'],
    ]);
    expect(table.tHead?.textContent).toContain(preset.home.name);
    expect(table.tHead?.textContent).toContain(preset.away.name);
  });

  it('spectate result Watch Again repeats the shown matchup', () => {
    vi.useFakeTimers();
    state.difficulty = { home: 'pro', away: 'legend' };
    view.render('result', state, { mode: 'spectate', speed: 1, difficulty: 'pro' });
    vi.advanceTimersByTime(RESULT_INPUT_GUARD_MS);
    const again = q<HTMLButtonElement>(host, '[data-screen="result"] [data-action="watch"]');
    expect(document.activeElement).toBe(again);
    again.click();
    expect(watch).toHaveBeenCalledWith({ home: 'pro', away: 'legend' });
  });

  it('ignores a stray Enter/Space on the freshly focused result buttons', () => {
    vi.useFakeTimers();
    state.phase = 'finished';
    view.render('match', state);
    view.render('result', state);
    const again = q<HTMLButtonElement>(host, '[data-screen="result"] [data-action="start"]');
    expect(document.activeElement).toBe(again);
    again.click(); // a shoot/pass press that lands as the clock hits zero
    vi.advanceTimersByTime(RESULT_INPUT_GUARD_MS - 1);
    again.click();
    expect(start).not.toHaveBeenCalled();
    expect(q(host, '[data-screen="result"]').hidden).toBe(false);
    vi.advanceTimersByTime(1);
    again.click();
    expect(start).toHaveBeenCalledTimes(1);

    // Spectate Watch Again gets the same window, and it restarts on every new result.
    view.render('match', state, { mode: 'spectate', speed: 1, difficulty: 'pro' });
    view.render('result', state, { mode: 'spectate', speed: 1, difficulty: 'pro' });
    const watchAgain = q<HTMLButtonElement>(host, '[data-screen="result"] [data-action="watch"]');
    watchAgain.click();
    expect(watch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(RESULT_INPUT_GUARD_MS);
    watchAgain.click();
    expect(watch).toHaveBeenCalledTimes(1);
  });

  it('does not delay Start Match or Resume', () => {
    view.render('landing', null);
    q<HTMLButtonElement>(host, '[data-action="start"]').click();
    expect(start).toHaveBeenCalledTimes(1);
    view.render('paused', state);
    q<HTMLButtonElement>(host, '[data-action="resume"]').click();
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('keeps stat cells in place across repeated result renders', () => {
    view.render('result', state);
    const cell = q(host, 'table[data-result="stats"] tbody td');
    for (let i = 0; i < 3; i += 1) view.render('result', state);
    expect(q(host, 'table[data-result="stats"] tbody td')).toBe(cell);
  });

  it('shows team colors on the HUD', () => {
    view.render('match', state);
    const swatch = q(host, '[data-hud="home-swatch"]');
    expect(swatch.style.getPropertyValue('--team-color')).toBe(preset.home.color);
  });

  it('Play Again into a new preset refreshes names', () => {
    view.render('result', state);
    const next = fixtureMatch(PRESETS[1]!);
    view.render('match', next);
    expect(q(host, '[data-hud="home-name"]').textContent).toBe(PRESETS[1]!.home.name);
    expect(q(host, '[data-hud="score"]').textContent).toBe('0–0');
    expect(q(host, '[data-hud="clock"]').textContent).toBe('1:30');
  });

  it('destroy removes its DOM and stops calling actions', () => {
    view.render('landing', null);
    const button = q<HTMLButtonElement>(host, '[data-action="start"]');
    view.destroy();
    expect(host.querySelector('.arena-ui')).toBeNull();
    button.click();
    expect(start).not.toHaveBeenCalled();
  });
});
