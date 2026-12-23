// DEV MODE menu (docs/dev-mode.md): a small DEV button on the title screen, the online menu and lobby, the pause
// menu and the phone gate, opening a "DEV / STAGING ONLY" panel built from the registry; plus the in-match badge and
// the net stats overlay. Loaded lazily by main.ts only when `__DEV_MODE__` (dev server, staging build), and shown
// only after the server's /health says this is not production. Its CSS is injected here, so production CSS has none.
import { relayUrl } from '../online/relay-config';
import type { DevParams } from '../net/protocol';
import {
  DEV_MODE_ATTR,
  DEV_MODE_TITLE,
  DEV_SETTINGS,
  describeValue,
  devStore,
  matchBadge,
  type DevSetting,
  type DevStore,
} from './registry';

/** What other modules read from a DEV MODE page (app.ts sends `matchParams()` as the host's dev settings). */
export type DevHandle = { store: DevStore; matchParams(): DevParams | undefined; open(): void };
declare global {
  interface Window {
    __arenaDev?: DevHandle;
  }
}

/** Minimal view of the online session the overlays read (exposed as window.__online on DEV MODE builds). */
type OnlineProbe = {
  client: {
    state: string;
    rttMs: number | null;
    epoch: number;
    stats: { resyncs: number };
    params: { dev?: DevParams } | null;
    rb: { tick: number; stats: { rollbacks: number; depthSum: number; maxDepth: number } } | null;
  } | null;
};

/** The relay's /health: show the menu only when it does NOT say production (belt and braces next to the build flag). */
export async function environmentAllowsDevMode(fetcher: typeof fetch, healthUrl: string, devServer: boolean): Promise<boolean> {
  try {
    const res = await fetcher(healthUrl, { cache: 'no-store', signal: AbortSignal.timeout(3000) });
    const body = (await res.json()) as { environment?: unknown };
    return typeof body.environment === 'string' && body.environment !== 'production';
  } catch {
    return devServer; // no relay running: fine on `npm run dev`, hidden anywhere else
  }
}

export const healthUrlFor = (relay: string): string => `${relay.replace(/^ws/, 'http')}/health`;

/** Net stats lines for the overlay, from the online client (null outside an online match). */
export function netStatsLines(probe: OnlineProbe | undefined): string[] | null {
  const c = probe?.client;
  if (!c?.rb || c.state !== 'playing') return null;
  const s = c.rb.stats;
  const avg = s.rollbacks > 0 ? (s.depthSum / s.rollbacks).toFixed(1) : '0';
  return [
    `tick ${c.rb.tick}`,
    `rollbacks ${s.rollbacks} · avg ${avg} · max ${s.maxDepth}`,
    `RTT ${c.rttMs === null ? '—' : `${Math.round(c.rttMs)} ms`}`,
    c.stats.resyncs === 0 ? 'hash ok (0 resyncs)' : `hash resynced ${c.stats.resyncs}× (epoch ${c.epoch})`,
  ];
}

const CSS = `
.dev-mode-button{pointer-events:auto;padding:4px 10px;border:2px dashed #ff8a3d;border-radius:8px;background:#1a2027;color:#ff8a3d;font-weight:800;font-size:12px;line-height:1.4;font-family:inherit;letter-spacing:.08em;cursor:pointer}
.dev-mode-button:focus-visible{outline:3px solid var(--focus,#ffd23f);outline-offset:3px}
.dev-mode-overlay{position:fixed;inset:0;z-index:70;display:grid;place-items:center;padding:16px;background:rgba(10,12,15,.72)}
.dev-mode-panel{box-sizing:border-box;width:min(560px,100%);max-height:calc(100vh - 32px);overflow:auto;padding:20px 22px;border:2px dashed #ff8a3d;border-radius:14px;background:var(--panel,#1a2027);color:var(--ink,#f2f4f7);font-family:inherit}
.dev-mode-title{margin:0;color:#ff8a3d;font-size:20px;font-weight:900;letter-spacing:.06em}
.dev-mode-sub{margin:4px 0 14px;color:var(--ink-dim,#a9b3bd);font-size:13px}
.dev-mode-list{display:grid;gap:10px;margin:0 0 16px;padding:0;list-style:none}
.dev-mode-item{display:grid;grid-template-columns:1fr auto;gap:2px 12px;align-items:center;padding:10px 12px;border:1px solid var(--panel-edge,#2e3742);border-radius:10px}
.dev-mode-item[data-unavailable]{opacity:.6}
.dev-mode-label{font-weight:800;font-size:15px}
.dev-mode-scope{margin-left:8px;padding:1px 6px;border-radius:6px;background:#2e3742;color:var(--ink-dim,#a9b3bd);font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em}
.dev-mode-desc{grid-column:1/-1;margin:0;color:var(--ink-dim,#a9b3bd);font-size:13px}
.dev-mode-control select,.dev-mode-control button{font:inherit;font-size:14px;font-weight:700;padding:4px 10px;border-radius:8px;border:1px solid var(--panel-edge,#2e3742);background:#11161b;color:var(--ink,#f2f4f7)}
.dev-mode-control input{width:20px;height:20px;accent-color:#ff8a3d}
.dev-mode-active{margin:0 0 12px;font-size:13px;color:#ff8a3d;font-weight:700}
.dev-mode-actions{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap}
.dev-mode-actions .arena-button{min-width:0;padding:8px 18px;font-size:15px}
/* One slot for the DEV button, badge and stats: just BELOW the HUD band (--hud-h), never inside it, so nothing covers the
   team names, score or clock at any width (e2e/dev-mode-layout.spec.ts). */
.dev-mode-corner{position:fixed;top:calc(var(--hud-h,64px) + 6px);right:12px;z-index:60;display:flex;flex-direction:column;align-items:flex-end;gap:6px;pointer-events:none}
.dev-mode-corner>[hidden]{display:none}
.dev-mode-badge{margin:0;padding:3px 9px;border:1px dashed #ff8a3d;border-radius:8px;background:rgba(26,32,39,.92);color:#ff8a3d;font-weight:800;font-size:12px;line-height:1.4;font-family:inherit;pointer-events:none}
.dev-mode-stats{margin:0;padding:6px 9px;border-radius:8px;background:rgba(10,12,15,.82);color:#cfe3ff;font:12px/1.45 ui-monospace,Menlo,Consolas,monospace;white-space:pre;pointer-events:none}
`;

const visible = (el: Element | null): boolean =>
  !!el && (typeof (el as HTMLElement).checkVisibility === 'function' ? (el as HTMLElement).checkVisibility() : (el as HTMLElement).offsetParent !== null);

/** Where the DEV button shows: menus only (title, online menu and lobby, pause, result, phone gate), never mid-play. */
const MENU_SELECTORS = ['[data-screen="landing"]', '[data-screen="paused"]', '[data-screen="result"]', '[data-online="menu"]', '[data-online="join"]', '[data-online="result"]', '.lobby', '.device-gate'];
/** A match is on screen (solo or online): where the badge and the net stats belong. */
const MATCH_SELECTORS = ['[data-online="match"]', '[data-hud="clock"]'];

export type MountOptions = { doc: Document; store: DevStore; online: () => OnlineProbe | undefined; openAudioDebug?: () => void };

export function mountDevMode(o: MountOptions): { destroy(): void; refresh(): void; open(): void } {
  const { doc, store } = o;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string)[]) => {
    const n = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    n.append(...kids);
    return n;
  };
  const style = el('style', { [DEV_MODE_ATTR]: 'style' }, CSS);
  doc.head.append(style);

  const button = el('button', { type: 'button', class: 'dev-mode-button', [DEV_MODE_ATTR]: 'button', 'aria-haspopup': 'dialog' }, 'DEV');
  const badge = el('p', { class: 'dev-mode-badge', [DEV_MODE_ATTR]: 'badge', role: 'status' });
  const stats = el('pre', { class: 'dev-mode-stats', [DEV_MODE_ATTR]: 'net-stats', 'aria-label': 'Net stats' });
  badge.hidden = true;
  stats.hidden = true;
  button.hidden = true;

  // ---- panel ----
  const titleId = 'dev-mode-title';
  const activeLine = el('p', { class: 'dev-mode-active', [DEV_MODE_ATTR]: 'active', 'aria-live': 'polite' });
  const list = el('ul', { class: 'dev-mode-list' });
  const reset = el('button', { type: 'button', class: 'arena-button arena-button--secondary', [DEV_MODE_ATTR]: 'reset' }, 'Reset all');
  const close = el('button', { type: 'button', class: 'arena-button', [DEV_MODE_ATTR]: 'close' }, 'Close');
  const panel = el(
    'section',
    { class: 'dev-mode-panel', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId, [DEV_MODE_ATTR]: 'panel' },
    el('h2', { class: 'dev-mode-title', id: titleId }, DEV_MODE_TITLE),
    el('p', { class: 'dev-mode-sub' }, 'Settings for testing on staging and local dev builds. Not in production. Saved in this browser.'),
    activeLine,
    list,
    el('div', { class: 'dev-mode-actions' }, reset, close),
  );
  const overlay = el('div', { class: 'dev-mode-overlay', [DEV_MODE_ATTR]: 'overlay' }, panel);
  overlay.hidden = true;
  const corner = el('div', { class: 'dev-mode-corner', [DEV_MODE_ATTR]: 'corner' }, button, badge, stats);
  doc.body.append(corner, overlay);

  const controls = new Map<string, HTMLInputElement | HTMLSelectElement>();
  const row = (s: DevSetting): HTMLLIElement => {
    const id = `dev-mode-${s.id}`;
    const scope = el('span', { class: 'dev-mode-scope' }, s.scope === 'match' ? 'Match · both players' : 'This browser');
    const label = el('label', { class: 'dev-mode-label', for: id }, s.label, scope);
    const desc = el('p', { class: 'dev-mode-desc', id: `${id}-desc` }, s.unavailable ? `${s.description} ${s.unavailable}` : s.description);
    let control: HTMLElement;
    if (s.type === 'toggle') {
      const input = el('input', { type: 'checkbox', id, 'aria-describedby': `${id}-desc` });
      input.addEventListener('change', () => {
        store.set(s.id, input.checked);
        sync();
      });
      controls.set(s.id, input);
      control = input;
    } else if (s.type === 'select') {
      const select = el('select', { id, 'aria-describedby': `${id}-desc` }, ...s.options.map((opt) => el('option', { value: opt.value }, opt.label)));
      select.addEventListener('change', () => {
        store.set(s.id, select.value);
        sync();
      });
      controls.set(s.id, select);
      control = select;
    } else {
      const b = el('button', { type: 'button', id, 'aria-describedby': `${id}-desc` }, s.actionLabel);
      b.addEventListener('click', () => {
        if (s.id === 'audioDebug') o.openAudioDebug?.();
      });
      control = b;
    }
    if (s.unavailable) {
      control.setAttribute('disabled', '');
      control.setAttribute('aria-disabled', 'true');
    }
    const li = el('li', { class: 'dev-mode-item', [DEV_MODE_ATTR]: `setting-${s.id}` }, label, el('span', { class: 'dev-mode-control' }, control), desc);
    if (s.unavailable) li.setAttribute('data-unavailable', '');
    return li;
  };
  list.append(...DEV_SETTINGS.map(row));

  const sync = (): void => {
    for (const [id, c] of controls) {
      const v = store.get(id);
      if (c instanceof HTMLInputElement) c.checked = v === true;
      else c.value = String(v);
    }
    const active = store.active();
    activeLine.textContent = active.length === 0 ? 'Nothing active: everything is at its default.' : `Active: ${active.map((a) => describeValue(a.setting, a.value)).join(', ')}`;
    button.textContent = active.length > 0 ? `DEV · ${active.length}` : 'DEV';
    button.setAttribute('aria-label', active.length > 0 ? `DEV settings, ${active.length} active` : 'DEV settings');
  };

  // Esc closes the panel wherever focus is (WebKit does not focus a checkbox or button on click, so focus can sit
  // on the page body while the panel is open), and it never reaches the game.
  const onDocKey = (e: KeyboardEvent): void => {
    if (overlay.hidden || e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    hide();
  };
  const open = (): void => {
    sync();
    overlay.hidden = false;
    doc.addEventListener('keydown', onDocKey, true);
    (panel.querySelector<HTMLElement>('input:not([disabled]), select:not([disabled]), button:not([disabled])') ?? close).focus();
  };
  const hide = (): void => {
    overlay.hidden = true;
    doc.removeEventListener('keydown', onDocKey, true);
    // Back to the DEV button that opens it (a clicked button is not focused in WebKit, so "where focus was" can be the body).
    if (!button.hidden) button.focus({ preventScroll: true });
  };
  button.addEventListener('click', open);
  close.addEventListener('click', hide);
  reset.addEventListener('click', () => {
    store.resetAll();
    sync();
  });
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) hide();
  });
  // Keys inside the panel stay in the panel (the game never sees them); Esc closes; Tab cycles.
  overlay.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Tab') {
      const items = [...panel.querySelectorAll<HTMLElement>('input, select, button')].filter((x) => !x.hasAttribute('disabled'));
      const i = items.indexOf(doc.activeElement as HTMLElement);
      const next = e.shiftKey ? items[(i - 1 + items.length) % items.length] : items[(i + 1) % items.length];
      e.preventDefault();
      next?.focus();
    }
  });

  const refresh = (): void => {
    const menu = MENU_SELECTORS.some((sel) => [...doc.querySelectorAll(sel)].some(visible));
    const match = !menu && MATCH_SELECTORS.some((sel) => [...doc.querySelectorAll(sel)].some(visible));
    button.hidden = !menu;
    const probe = o.online();
    const roomDev = probe?.client?.params?.dev;
    const local = store.active().filter((a) => a.setting.scope === 'local');
    // Every player in an online room sees the room's dev settings (from the relay's start params, not their own panel).
    const text = matchBadge(roomDev) ?? (probe?.client ? null : matchBadge(store.matchParams())) ?? (local.length > 0 ? `DEV: ${local.map((a) => describeValue(a.setting, a.value)).join(', ')}` : null);
    badge.hidden = !match || text === null;
    if (text !== null && badge.textContent !== text) badge.textContent = text;
    const lines = store.get('netStats') === true && match ? netStatsLines(probe) : null;
    stats.hidden = lines === null;
    if (lines) stats.textContent = lines.join('\n');
  };
  sync();
  refresh();

  return {
    refresh,
    open,
    destroy() {
      doc.removeEventListener('keydown', onDocKey, true);
      for (const n of [corner, overlay, style]) n.remove();
    },
  };
}

/** Entry point (main.ts, DEV MODE builds only). */
export async function installDevMode(win: Window, opts: { openAudioDebug?: () => void } = {}): Promise<void> {
  const allowed = await environmentAllowsDevMode(win.fetch.bind(win), healthUrlFor(relayUrl()), import.meta.env.DEV);
  if (!allowed) return;
  let storage: Storage | null = null;
  try {
    storage = win.localStorage;
  } catch {
    /* blocked: settings last for this page */
  }
  const store = devStore(storage);
  const view = mountDevMode({
    doc: win.document,
    store,
    online: () => (win as unknown as { __online?: OnlineProbe }).__online,
    ...(opts.openAudioDebug ? { openAudioDebug: opts.openAudioDebug } : {}),
  });
  win.__arenaDev = { store, matchParams: () => store.matchParams(), open: view.open };
  win.setInterval(view.refresh, 250);
}
