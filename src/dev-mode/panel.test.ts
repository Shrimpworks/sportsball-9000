// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEV_MODE_TITLE, devStore, type DevStorage } from './registry';
import { environmentAllowsDevMode, healthUrlFor, mountDevMode, netStatsLines } from './index';
import { gateForWindow } from '../ui/device-gate';

const mem = (): DevStorage & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
};
const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const dev = (part: string) => q<HTMLElement>(`[data-dev-mode="${part}"]`);
// jsdom has no layout: treat an element as visible when nothing up its tree is `hidden`.
const showScreen = (attr: string) => {
  const n = document.createElement('div');
  n.setAttribute(attr.split('=')[0]!, attr.split('=')[1]!.replace(/"/g, ''));
  document.body.append(n);
  return n;
};

describe('DEV MODE panel', () => {
  let view: ReturnType<typeof mountDevMode>;
  let storage: ReturnType<typeof mem>;
  let online: { client: unknown } | undefined;
  beforeEach(() => {
    (HTMLElement.prototype as unknown as { checkVisibility: () => boolean }).checkVisibility = function (this: HTMLElement) {
      for (let n: HTMLElement | null = this; n; n = n.parentElement) if (n.hidden) return false;
      return this.isConnected;
    };
    storage = mem();
    online = undefined;
    view = mountDevMode({ doc: document, store: devStore(storage), online: () => online as never });
  });
  afterEach(() => {
    view.destroy();
    document.body.replaceChildren();
  });

  it('the DEV button shows on menus only (title, lobby, pause...), never mid-match', () => {
    view.refresh();
    expect(dev('button').hidden).toBe(true);
    const landing = showScreen('data-screen=landing');
    view.refresh();
    expect(dev('button').hidden).toBe(false);
    landing.hidden = true;
    showScreen('data-hud=clock');
    view.refresh();
    expect(dev('button').hidden).toBe(true);
  });

  it('opens a labelled "DEV / STAGING ONLY" dialog; toggles persist; Reset all; Esc closes and returns focus', () => {
    showScreen('data-screen=landing');
    view.refresh();
    dev('button').focus();
    dev('button').click();
    const panel = dev('panel');
    expect(dev('overlay').hidden).toBe(false);
    expect(panel.getAttribute('role')).toBe('dialog');
    expect(document.getElementById(panel.getAttribute('aria-labelledby')!)!.textContent).toBe(DEV_MODE_TITLE);
    const stats = q<HTMLInputElement>('#dev-mode-netStats');
    expect(document.activeElement).toBe(stats); // first usable control
    stats.click();
    expect(JSON.parse(storage.data.get('sportsball9000.dev.v1')!).values).toEqual({ netStats: true });
    expect(dev('active').textContent).toBe('Active: Net stats overlay');
    expect(dev('button').textContent).toBe('DEV · 1');
    dev('reset').click();
    expect(stats.checked).toBe(false);
    expect(dev('active').textContent).toMatch(/Nothing active/);
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    const leaked = vi.fn();
    window.addEventListener('keydown', leaked);
    stats.dispatchEvent(esc);
    window.removeEventListener('keydown', leaked);
    expect(leaked).not.toHaveBeenCalled(); // panel keys never reach the game
    expect(dev('overlay').hidden).toBe(true);
    expect(document.activeElement).toBe(dev('button'));
    // Esc also closes it when focus is outside the panel (WebKit does not focus a clicked checkbox).
    dev('button').click();
    (document.activeElement as HTMLElement).blur();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(dev('overlay').hidden).toBe(true);
  });

  it('the audio debug action is live; AI style is live; scopes are labelled', () => {
    expect(q<HTMLButtonElement>('#dev-mode-audioDebug').disabled).toBe(false);
    expect(dev('setting-audioDebug').textContent).toMatch(/Test sound/);
    const ai = q<HTMLSelectElement>('#dev-mode-aiStyle');
    expect(ai.disabled).toBe(false);
    expect([...ai.options].map((o) => o.value)).toEqual(['standard', 'attacking']);
    ai.value = 'attacking';
    ai.dispatchEvent(new Event('change'));
    expect(JSON.parse(storage.data.get('sportsball9000.dev.v1')!).values).toEqual({ aiStyle: 'attacking' });
    expect(dev('setting-aiStyle').textContent).toMatch(/Match · both players/);
    expect(dev('setting-netStats').textContent).toMatch(/This browser/);
  });

  it('in a match: the badge shows the room\'s dev settings for every player, and net stats when on', () => {
    showScreen('data-online=match');
    online = { client: { state: 'playing', rttMs: 41.6, epoch: 0, stats: { resyncs: 0 }, params: { dev: { aiStyle: 'attacking' } }, rb: { tick: 1200, stats: { rollbacks: 30, depthSum: 63, maxDepth: 6 } } } };
    view.refresh();
    expect(dev('badge').hidden).toBe(false);
    expect(dev('badge').textContent).toBe('DEV: AI style: Attacking'); // from the start params, not this browser's panel
    expect(dev('net-stats').hidden).toBe(true);
    devStore(storage).set('netStats', true);
    view.destroy();
    view = mountDevMode({ doc: document, store: devStore(storage), online: () => online as never });
    showScreen('data-online=match');
    view.refresh();
    expect(dev('net-stats').textContent).toBe('tick 1200\nrollbacks 30 · avg 2.1 · max 6\nRTT 42 ms\nhash ok (0 resyncs)');
  });

  it('no dev settings and nothing local on: no badge', () => {
    showScreen('data-online=match');
    online = { client: { state: 'playing', rttMs: null, epoch: 0, stats: { resyncs: 0 }, params: {}, rb: null } };
    view.refresh();
    expect(dev('badge').hidden).toBe(true);
  });
});

describe('DEV MODE gating helpers', () => {
  it('shows only when /health does not say production; unreachable = dev server only', async () => {
    const health = (environment: string) => vi.fn(async () => new Response(JSON.stringify({ ok: true, environment })));
    expect(await environmentAllowsDevMode(health('staging') as never, 'u', false)).toBe(true);
    expect(await environmentAllowsDevMode(health('development') as never, 'u', false)).toBe(true);
    expect(await environmentAllowsDevMode(health('production') as never, 'u', true)).toBe(false);
    const down = vi.fn(async () => { throw new Error('down'); });
    expect(await environmentAllowsDevMode(down as never, 'u', true)).toBe(true);
    expect(await environmentAllowsDevMode(down as never, 'u', false)).toBe(false);
    expect(healthUrlFor('wss://stage.example')).toBe('https://stage.example/health');
    expect(healthUrlFor('ws://127.0.0.1:8787')).toBe('http://127.0.0.1:8787/health');
  });

  it('net stats lines only during an online match', () => {
    expect(netStatsLines(undefined)).toBeNull();
    expect(netStatsLines({ client: { state: 'lobby', rttMs: null, epoch: 0, stats: { resyncs: 0 }, params: null, rb: null } })).toBeNull();
    expect(netStatsLines({ client: { state: 'playing', rttMs: null, epoch: 2, stats: { resyncs: 1 }, params: null, rb: { tick: 5, stats: { rollbacks: 0, depthSum: 0, maxDepth: 0 } } } })).toEqual([
      'tick 5',
      'rollbacks 0 · avg 0 · max 0',
      'RTT —',
      'hash resynced 1× (epoch 2)',
    ]);
  });

  it('the panel\'s phone-gate bypass lets a touch-only device through (DEV MODE builds)', () => {
    const phone = { navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148', maxTouchPoints: 5 }, matchMedia: (q: string) => ({ matches: q.includes('coarse') || q.includes('hover: none') }), location: { search: '', origin: 'https://x' } };
    expect(gateForWindow(phone)).not.toBeNull();
    const ls = mem();
    devStore(ls).set('deviceGateBypass', true);
    expect(gateForWindow({ ...phone, localStorage: ls as unknown as Storage })).toBeNull();
  });
});
