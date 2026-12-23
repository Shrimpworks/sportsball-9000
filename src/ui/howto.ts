// "How to play": a short, friendly modal. Pure model (`howToModel`) + DOM view (`mountHowTo`),
// like lobby.ts. Controls come from CONTROL_LEGEND (single source, so a rebind table change
// updates the panel). Used by the landing button (screens.ts) and, with the online rules box, by the
// online lobby (online.ts), where the host also sees it once per session.
import { CONTROL_LEGEND, MATCH_TICKS, TICKS_PER_SECOND } from '../game/config';

/** Matches RECONNECT_WINDOW_MS in src/online/session.ts (checked by a test). */
export const RECONNECT_SECONDS = 30;

export type ControlEntry = { keys: readonly string[]; label: string };
export type HowToOptions = {
  /** Show the online rules box and the opponent wording. */
  online: boolean;
  /** The automatic host showing: offers "Do not show again" and says "Got it". */
  auto?: boolean;
};

export type HowToModel = {
  title: string;
  goal: string;
  controls: ControlEntry[];
  tips: string[];
  rules: { title: string; items: string[] } | null;
  dontShowAgain: boolean;
  closeLabel: string;
};

const TIPS = [
  'Get close to the ball carrier and check to knock the ball loose.',
  'Pass to the teammate with the dashed ring: that is who gets the ball.',
  'Sprinting drains your stamina bar. Ease off to refill it.',
  'A glowing halo means a receiver just caught a pass and cannot be checked for a moment.',
  'When your keeper catches the ball you control it for a few seconds: aim, then pass or clear.',
];

export function howToModel(options: HowToOptions, controls: readonly ControlEntry[] = CONTROL_LEGEND): HowToModel {
  const seconds = Math.round(MATCH_TICKS / TICKS_PER_SECOND);
  return {
    title: 'How to play',
    goal: `Score more goals than ${options.online ? 'your opponent' : 'the computer'} before the ${seconds}-second clock runs out.`,
    controls: controls.map((c) => ({ keys: c.keys, label: c.label })),
    tips: [...TIPS],
    rules: options.online
      ? {
          title: 'Online rules',
          items: [
            'There is no pause online.',
            'If you go AFK, your athlete stands still.',
            `If you disconnect, you have ${RECONNECT_SECONDS} s to reconnect before you forfeit.`,
            'A rematch swaps sides.',
            'The host picks the AI teammates level.',
          ],
        }
      : null,
    dontShowAgain: options.online && options.auto === true,
    closeLabel: options.auto ? 'Got it' : 'Back',
  };
}

// ---- auto-show rules (host only): once per browser session, unless "Do not show again" ----

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export type HowToStorage = { session: StorageLike | null; local: StorageLike | null };

export const HOWTO_SEEN_KEY = 'arena:howto:seen';
export const HOWTO_HIDE_KEY = 'arena:howto:hide';

const safe = <T>(fn: () => T, fallback: T): T => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

/** The page's real storages; either may be missing or blocked. */
export function browserStorage(win: Window = window): HowToStorage {
  return {
    session: safe(() => win.sessionStorage, null),
    local: safe(() => win.localStorage, null),
  };
}

export function shouldAutoShowHowTo(storage: HowToStorage): boolean {
  if (safe(() => storage.local?.getItem(HOWTO_HIDE_KEY) === '1', false)) return false;
  return !safe(() => storage.session?.getItem(HOWTO_SEEN_KEY) === '1', false);
}

export function markHowToShown(storage: HowToStorage): void {
  safe(() => storage.session?.setItem(HOWTO_SEEN_KEY, '1'), undefined);
}

export function setHowToHidden(storage: HowToStorage, hidden: boolean): void {
  safe(() => (hidden ? storage.local?.setItem(HOWTO_HIDE_KEY, '1') : storage.local?.removeItem(HOWTO_HIDE_KEY)), undefined);
}

// ---- DOM ----

export interface HowToHooks {
  /** The dialog closed. `dontShowAgain` is only ever true for the auto instance. */
  onClose?(info: { dontShowAgain: boolean }): void;
}

export interface HowToView {
  /**
   * Open the dialog; focus goes to its button and returns to `returnFocus` (default: whatever
   * had focus) on close. Pass the clicked button: a mouse click does not focus it in every browser.
   */
  open(options: HowToOptions, returnFocus?: HTMLElement | null): void;
  close(): void;
  readonly isOpen: boolean;
  destroy(): void;
}

type Props = Record<string, string | boolean>;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = String(value);
    else if (key === 'hidden') node.hidden = Boolean(value);
    else node.setAttribute(key, String(value));
  }
  node.append(...children);
  return node;
}

let mountCount = 0;

export function mountHowTo(
  host: HTMLElement,
  hooks: HowToHooks = {},
  controls: readonly ControlEntry[] = CONTROL_LEGEND,
): HowToView {
  mountCount += 1;
  const uid = `howto-${mountCount}`;
  const doc = host.ownerDocument;
  const win = doc.defaultView;

  const title = el('h2', { class: 'howto-title', id: `${uid}-title` });
  const goal = el('p', { class: 'howto-goal', 'data-howto': 'goal' });
  const controlsList = el('ul', { class: 'howto-controls' });
  const tipsList = el('ul', { class: 'howto-tips' });
  const rulesTitle = el('h3', { class: 'howto-heading' });
  const rulesList = el('ul', { class: 'howto-rules-list' });
  const rules = el('section', { class: 'howto-rules', 'data-howto': 'rules', hidden: true }, rulesTitle, rulesList);
  const dontShow = el('input', { type: 'checkbox', id: `${uid}-hide`, 'data-howto': 'dont-show' });
  const dontShowRow = el(
    'label',
    { class: 'howto-hide', for: `${uid}-hide`, 'data-howto': 'dont-show-row', hidden: true },
    dontShow,
    ' Do not show this again',
  );
  const closeButton = el('button', { type: 'button', class: 'arena-button howto-close', 'data-howto': 'close' }, 'Back');

  const panel = el(
    'div',
    { class: 'howto-panel', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': `${uid}-title` },
    title,
    goal,
    el(
      'div',
      { class: 'howto-columns' },
      el('section', {}, el('h3', { class: 'howto-heading' }, 'Controls'), controlsList),
      el('section', {}, el('h3', { class: 'howto-heading' }, 'Tips'), tipsList),
    ),
    rules,
    el('div', { class: 'howto-footer' }, dontShowRow, closeButton),
  );
  const root = el('div', { class: 'howto', hidden: true }, panel);
  host.append(root);

  let open = false;
  let opener: HTMLElement | null = null;
  let destroyed = false;

  const focusables = (): HTMLElement[] =>
    [dontShow, closeButton].filter((n) => !n.disabled && !n.closest('[hidden]'));

  const render = (options: HowToOptions): void => {
    const m = howToModel(options, controls);
    title.textContent = m.title;
    goal.textContent = m.goal;
    controlsList.replaceChildren(
      ...m.controls.map((c) =>
        el('li', {}, el('span', { class: 'arena-keys' }, ...c.keys.map((k) => el('kbd', {}, k))), ' ', c.label),
      ),
    );
    tipsList.replaceChildren(...m.tips.map((t) => el('li', {}, t)));
    rules.hidden = m.rules === null;
    rulesTitle.textContent = m.rules?.title ?? '';
    rulesList.replaceChildren(...(m.rules?.items ?? []).map((t) => el('li', {}, t)));
    dontShowRow.hidden = !m.dontShowAgain;
    dontShow.checked = false;
    closeButton.textContent = m.closeLabel;
  };

  const close = (): void => {
    if (!open || destroyed) return;
    open = false;
    const dontShowAgain = !dontShowRow.hidden && dontShow.checked;
    root.hidden = true;
    const back = opener;
    opener = null;
    if (back && back.isConnected) back.focus({ preventScroll: true });
    hooks.onClose?.({ dontShowAgain });
  };

  // Capture phase on the window: while the dialog is open it owns the keyboard, so keys that
  // other screens listen for at the document (R to ready up, Enter, Space) never reach them.
  const onKeyDown = (event: KeyboardEvent): void => {
    if (!open) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'Tab') {
      const items = focusables();
      const first = items[0];
      const last = items.at(-1);
      if (first && last) {
        const active = doc.activeElement;
        if (event.shiftKey && (active === first || !panel.contains(active))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (active === last || !panel.contains(active))) {
          event.preventDefault();
          first.focus();
        }
      }
      event.stopPropagation();
      return;
    }
    event.stopPropagation();
  };

  const onClose = (): void => close();
  closeButton.addEventListener('click', onClose);
  win?.addEventListener('keydown', onKeyDown, true);

  return {
    open(options: HowToOptions, returnFocus?: HTMLElement | null): void {
      if (destroyed) return;
      if (!open) opener = returnFocus ?? (doc.activeElement instanceof HTMLElement ? doc.activeElement : null);
      render(options);
      open = true;
      root.hidden = false;
      closeButton.focus({ preventScroll: true });
    },
    close,
    get isOpen(): boolean {
      return open;
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      open = false;
      closeButton.removeEventListener('click', onClose);
      win?.removeEventListener('keydown', onKeyDown, true);
      root.remove();
    },
  };
}
