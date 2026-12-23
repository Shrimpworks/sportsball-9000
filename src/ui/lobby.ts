// Reusable online lobby overlay: connecting, waiting (invite link), ready-up and the 3-2-1.
//
// Same split as screens.ts: `lobbyModel` is the pure state -> copy mapping, `mountLobby` builds
// the DOM once and only patches text and visibility, so a focused button survives every render.
// The relay owns the timers; it sends REMAINING milliseconds, never wall-clock times, so the
// host stamps each snapshot with `lobbyAt` (the page clock when it arrived) and calls
// `lobbyModel` with `now` on the same clock, e.g. once per animation frame, then `setModel`.
import { CONTROL_LEGEND } from '../game/config';
import type { Difficulty, Team } from '../game/types';
import { LOBBY_TIMEOUT_MS } from '../net/room-code';
import { DIFFICULTY_LABELS } from './screens';

/** Auto-start deadline after both players are present (matches the relay). */
export const AUTO_START_MS = 15_000;
/** All-ready kickoff countdown (matches the relay). */
export const COUNTDOWN_MS = 3000;
/** What the host is told about the relay's lobby timeout (one shared constant, so the copy cannot drift). */
export const LOBBY_TIMEOUT_MINUTES = Math.round(LOBBY_TIMEOUT_MS / 60_000);

export type LobbyPhase = 'connecting' | 'waiting' | 'readyup' | 'countdown' | 'error';
export type LobbySeat = { present: boolean; ready: boolean };

/** The relay's lobby snapshot (structurally the protocol's LobbyMessage). */
export type LobbySnapshot = {
  phase: 'waiting' | 'readyup' | 'countdown';
  seats: Record<Team, LobbySeat>;
  /** Auto-start time left when the snapshot arrived (relative, receiver-clock independent). */
  remainingMs: number;
  /** Countdown only: time until kickoff when the snapshot arrived. */
  startsInMs?: number;
};

/** Everything the lobby needs; the host passes its client fields straight in. */
export type LobbyInput = {
  /** Client connection state: 'connecting' | 'lobby' | 'playing' | 'finished' | 'ended'. */
  state: string;
  /** Your seat; null before the relay assigns one. */
  side: Team | null;
  room: string;
  /** Invite link to share. */
  link: string;
  /** Newest lobby snapshot, or null before the first one. */
  lobby: LobbySnapshot | null;
  /** Page clock reading when `lobby` arrived. */
  lobbyAt: number;
  /** Page clock reading now (same clock as `lobbyAt`). */
  now: number;
  /** A connection or room error; shown instead of the lobby. */
  error?: string | null;
  /** Length of the auto-start window, for the progress bar. Default AUTO_START_MS. */
  totalMs?: number;
  teams?: Record<Team, { name: string; color: string }>;
  /** The host's AI level for the other eight athletes (from the relay's lobby snapshot). */
  ai?: Difficulty;
  /** This lobby follows an accepted rematch (the sides just swapped; the relay counts down without a ready-up). */
  rematch?: boolean;
  /** Who created the room. A guest waiting alone (the host dropped out) gets no invite to share. Default: host. */
  role?: 'host' | 'guest';
};

export type LobbyCard = {
  team: Team;
  name: string;
  color: string | null;
  you: boolean;
  present: boolean;
  ready: boolean;
  status: 'Not here yet' | 'Here' | 'Ready';
};

export type LobbyModel = {
  /** False once the match is playing (or over): hide the overlay. */
  visible: boolean;
  phase: LobbyPhase;
  title: string;
  room: string;
  link: string;
  side: { label: 'Home' | 'Away'; attacks: 'left' | 'right' } | null;
  /** 'AI teammates: Pro' while the room exists (waiting, ready-up, countdown); null otherwise. */
  ai: string | null;
  showInvite: boolean;
  /** The room code shown large next to the invite link (waiting, host only), or null. */
  code: string | null;
  showCards: boolean;
  cards: LobbyCard[];
  timer: { seconds: number; label: string; fraction: number } | null;
  countdown: number | null;
  button: { label: string; pressed: boolean; disabled: boolean } | null;
  hint: string;
  /** The rematch countdown (sides swapped, no ready-up). */
  rematch: boolean;
};

const clamp01 = (n: number): number => (n < 0 ? 0 : n > 1 ? 1 : n);

/** Time left on a relay-supplied deadline. A clock that ran backwards counts as no time passed. */
const remaining = (ms: number, receivedAt: number, now: number): number =>
  Math.max(0, ms - Math.max(0, now - receivedAt));

/** Pure view-model. `visible` is false once the match is playing or over. */
export function lobbyModel(input: LobbyInput): LobbyModel {
  const { side, lobby, now } = input;
  const error = input.error ?? null;
  const phase: LobbyPhase = error
    ? 'error'
    : input.state === 'connecting' || (input.state === 'lobby' && !lobby)
      ? 'connecting'
      : input.state === 'lobby' && lobby
        ? lobby.phase
        : 'connecting';
  const visible = error !== null || input.state === 'connecting' || input.state === 'lobby';
  const seats: Record<Team, LobbySeat> = lobby?.seats ?? {
    home: { present: false, ready: false },
    away: { present: false, ready: false },
  };
  const mine = side ? seats[side] : null;
  const teams: Team[] = ['home', 'away'];
  const cards = teams.map<LobbyCard>((team) => {
    const seat = seats[team];
    return {
      team,
      name: input.teams?.[team].name ?? (team === 'home' ? 'Home' : 'Away'),
      color: input.teams?.[team].color ?? null,
      you: team === side,
      present: seat.present,
      ready: seat.present && seat.ready,
      status: !seat.present ? 'Not here yet' : seat.ready ? 'Ready' : 'Here',
    };
  });

  const title =
    phase === 'connecting'
      ? 'Connecting…'
      : phase === 'waiting'
        ? 'Waiting for opponent'
        : phase === 'readyup'
          ? 'Opponent joined'
          : phase === 'countdown'
            ? input.rematch
              ? 'Rematch starting…'
              : 'Starting…'
            : error!;

  const inReady = phase === 'readyup' || phase === 'countdown';
  const left = lobby ? remaining(lobby.remainingMs, input.lobbyAt, now) : 0;
  const seconds = Math.ceil(left / 1000);
  const total = input.totalMs ?? AUTO_START_MS;
  const countdown =
    phase === 'countdown'
      ? Math.max(1, Math.ceil(remaining(lobby?.startsInMs ?? COUNTDOWN_MS, input.lobbyAt, now) / 1000))
      : null;

  let hint = '';
  if (phase === 'readyup') {
    hint = mine?.ready
      ? 'You are ready. Press R again to undo.'
      : 'Press R, Enter or Space when you are ready.';
  } else if (phase === 'countdown') {
    hint = input.rematch ? 'Sides swapped. Hands on the keys.' : 'Hands on the keys.';
  } else if (phase === 'waiting') {
    hint =
      input.role === 'guest'
        ? 'The host left the room. Waiting for them to come back.'
        : `Send your friend the link, or the code to type under Play Online, Join a room. The room closes if nobody joins within ${LOBBY_TIMEOUT_MINUTES} minutes.`;
  }

  return {
    visible,
    phase,
    title,
    room: input.room,
    link: input.link,
    side: side ? { label: side === 'home' ? 'Home' : 'Away', attacks: side === 'home' ? 'right' : 'left' } : null,
    ai: input.ai && (phase === 'waiting' || phase === 'readyup' || phase === 'countdown') ? `AI teammates: ${DIFFICULTY_LABELS[input.ai]}` : null,
    showInvite: phase === 'waiting' && input.role !== 'guest',
    code: phase === 'waiting' && input.role !== 'guest' && input.room ? input.room : null,
    showCards: inReady,
    cards,
    timer:
      phase === 'readyup'
        ? { seconds, label: `Auto-start in ${seconds} s`, fraction: clamp01(left / total) }
        : null,
    countdown,
    // A rematch countdown needs no Ready button: both players already accepted on the result screen.
    button:
      inReady && mine && !(phase === 'countdown' && input.rematch)
        ? { label: 'Ready', pressed: mine.ready, disabled: phase === 'countdown' }
        : null,
    hint,
    rematch: phase === 'countdown' && input.rematch === true,
  };
}

export interface LobbyCallbacks {
  /** The player asked for this ready state (a toggle: the opposite of the current one). */
  onReady(next: boolean): void;
  /**
   * Copy the invite link. Optional: without it the view copies `model.link` to the clipboard.
   * A rejected promise shows the manual-copy fallback.
   */
  onCopy?(): void | Promise<void>;
  /** Show a 'Leave room' button that calls this. Absent = no button. */
  onLeave?(): void;
  /** Show a 'How to play' button that calls this. Absent = no button. */
  onHowTo?(button: HTMLElement): void;
  /** Sound toggles shown under the lobby buttons (mounted by the caller, destroyed with the lobby). */
  sound?: { root: HTMLElement; destroy(): void };
}

export interface LobbyView {
  /** Show a model. Cheap and idempotent: call it every animation frame. */
  setModel(model: LobbyModel): void;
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

const COPIED_MS = 1800;

/**
 * The manual-copy hint when the clipboard refuses: Command-C on Apple keyboards (every Safari player is on one),
 * Ctrl+C everywhere else. `platform` is navigator.platform (deprecated but present in every engine), with
 * navigator.userAgentData.platform where only that exists.
 */
export function copyShortcutHint(platform: string): string {
  return /^(Mac|iPhone|iPad|iPod)|^macOS$/i.test(platform.trim()) ? 'Press ⌘C' : 'Press Ctrl+C';
}
const INTERACTIVE = 'a, button, input, select, textarea, summary, [contenteditable="true"]';

let mountCount = 0;

export function mountLobby(host: HTMLElement, callbacks: LobbyCallbacks): LobbyView {
  mountCount += 1;
  const uid = `lobby-${mountCount}`;
  const doc = host.ownerDocument;

  // ---- DOM, built once ----
  const room = el('p', { class: 'lobby-room', 'data-lobby': 'room' });
  const title = el('h2', { class: 'lobby-title', id: `${uid}-title`, 'data-lobby': 'title' });
  const side = el('p', { class: 'lobby-side', 'data-lobby': 'side' });
  const aiLine = el('p', { class: 'lobby-ai', 'data-lobby': 'ai', hidden: true });
  const inviteUrl = el('input', {
    class: 'lobby-invite-url',
    type: 'text',
    readonly: true,
    'aria-label': 'Invite link',
    'data-lobby': 'invite-url',
  });
  inviteUrl.readOnly = true;
  const copyButton = el('button', { type: 'button', class: 'arena-button arena-button--secondary lobby-copy', 'data-lobby': 'copy' }, 'Copy link');
  const bigCode = el('p', { class: 'lobby-code', 'data-lobby': 'code' });
  const invite = el(
    'div',
    { class: 'lobby-share', 'data-lobby': 'invite', hidden: true },
    el('p', { class: 'lobby-code-label' }, 'Room code'),
    bigCode,
    el('div', { class: 'lobby-invite' }, inviteUrl, copyButton),
  );

  const cardNodes = new Map<Team, { root: HTMLElement; name: HTMLElement; you: HTMLElement; status: HTMLElement }>();
  const cardsRoot = el('div', { class: 'lobby-cards', 'data-lobby': 'cards', hidden: true });
  for (const team of ['home', 'away'] as const) {
    const name = el('span', { class: 'lobby-card-name' });
    const you = el('span', { class: 'lobby-you' });
    const status = el('span', { class: 'lobby-card-status' });
    const root = el('div', { class: 'lobby-card', 'data-lobby-card': team }, el('div', { class: 'lobby-card-head' }, name, you), status);
    cardNodes.set(team, { root, name, you, status });
    cardsRoot.append(root);
  }

  const timerText = el('p', { class: 'lobby-timer-text', 'data-lobby': 'timer-text' });
  const bar = el('div', { class: 'lobby-bar', 'data-lobby': 'bar', 'aria-hidden': 'true' }, el('div', { class: 'lobby-bar-fill' }));
  const timer = el('div', { class: 'lobby-timer', 'data-lobby': 'timer', hidden: true }, timerText, bar);
  const countdownNode = el('p', { class: 'lobby-countdown', 'data-lobby': 'countdown', hidden: true });
  // One fixed-height slot holds the timer or the countdown, so nothing jumps between them.
  const slot = el('div', { class: 'lobby-slot' }, timer, countdownNode);

  const readyButton = el('button', { type: 'button', class: 'arena-button lobby-ready', 'data-lobby': 'ready', 'data-sound': 'ready', hidden: true }, 'Ready');
  const hint = el('p', { class: 'lobby-hint', 'data-lobby': 'hint' });
  const howToButton = el(
    'button',
    { type: 'button', class: 'arena-button arena-button--secondary lobby-leave', 'data-lobby': 'howto', hidden: !callbacks.onHowTo },
    'How to play',
  );
  const leaveButton = el(
    'button',
    { type: 'button', class: 'arena-button arena-button--secondary lobby-leave', 'data-lobby': 'leave', hidden: !callbacks.onLeave },
    'Leave room',
  );
  const controls = el(
    'ul',
    { class: 'lobby-controls', 'aria-label': 'Controls' },
    ...CONTROL_LEGEND.map((entry) =>
      el(
        'li',
        {},
        el('span', { class: 'arena-keys' }, ...entry.keys.map((k) => el('kbd', {}, k))),
        ' ',
        entry.label,
      ),
    ),
  );
  const announce = el('p', { class: 'arena-sr', 'data-lobby': 'announce', 'aria-live': 'polite', 'aria-atomic': 'true' });

  const root = el(
    'div',
    { class: 'lobby', role: 'dialog', 'aria-labelledby': `${uid}-title`, hidden: true },
    el('div', { class: 'lobby-panel' }, room, title, side, aiLine, invite, cardsRoot, slot, readyButton, hint, el('div', { class: 'lobby-actions' }, howToButton, leaveButton), ...(callbacks.sound ? [callbacks.sound.root] : []), controls, announce),
  );
  host.append(root);

  // ---- behaviour ----
  let latest: LobbyModel | null = null;
  let currentPhase: LobbyPhase | null = null;
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;

  const setText = (node: HTMLElement, text: string): void => {
    if (node.textContent !== text) node.textContent = text;
  };
  const setHidden = (node: HTMLElement, hidden: boolean): void => {
    if (node.hidden !== hidden) node.hidden = hidden;
  };

  const canToggle = (): boolean =>
    !destroyed && latest !== null && latest.visible && latest.phase === 'readyup' && latest.button !== null && !latest.button.disabled;
  const toggleReady = (): void => {
    if (canToggle()) callbacks.onReady(!latest!.button!.pressed);
  };

  const onReadyClick = (): void => toggleReady();

  const copyAction = (): void | Promise<void> => {
    if (callbacks.onCopy) return callbacks.onCopy();
    const text = latest?.link ?? '';
    return navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error('no clipboard'));
  };
  const setCopyLabel = (label: string): void => setText(copyButton, label);
  const onCopy = (): void => {
    if (copiedTimer) clearTimeout(copiedTimer);
    Promise.resolve(copyAction()).then(
      () => {
        setCopyLabel('Copied');
        copiedTimer = setTimeout(() => setCopyLabel('Copy link'), COPIED_MS);
      },
      () => {
        inviteUrl.focus();
        inviteUrl.select();
        const nav = doc.defaultView?.navigator as (Navigator & { userAgentData?: { platform?: string } }) | undefined;
        setCopyLabel(copyShortcutHint(nav?.platform || nav?.userAgentData?.platform || ''));
        copiedTimer = setTimeout(() => setCopyLabel('Copy link'), COPIED_MS);
      },
    );
  };
  const onInviteFocus = (): void => inviteUrl.select();

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!canToggle() || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (event.code === 'KeyR') {
      event.preventDefault();
      toggleReady();
    } else if (event.code === 'Enter' || event.code === 'Space') {
      // On a focused control the browser already turns these into a click; handle them only
      // when focus is elsewhere (the page body), so the button never fires twice.
      if (target?.closest(INTERACTIVE)) return;
      event.preventDefault();
      toggleReady();
    }
  };

  const onLeaveClick = (): void => callbacks.onLeave?.();
  const onHowToClick = (): void => callbacks.onHowTo?.(howToButton);
  howToButton.addEventListener('click', onHowToClick);
  leaveButton.addEventListener('click', onLeaveClick);
  readyButton.addEventListener('click', onReadyClick);
  copyButton.addEventListener('click', onCopy);
  inviteUrl.addEventListener('focus', onInviteFocus);
  doc.addEventListener('keydown', onKeyDown);

  const announceText = (m: LobbyModel): string => {
    switch (m.phase) {
      case 'connecting':
        return 'Connecting';
      case 'waiting':
        return `Waiting for an opponent in room ${m.room}`;
      case 'readyup':
        return `Opponent joined. ${m.button?.pressed ? 'You are ready.' : 'Press R when you are ready.'}`;
      case 'countdown':
        return m.rematch && m.side ? `Rematch starting. Sides swapped: you are ${m.side.label}.` : 'Match starting';
      default:
        return m.title;
    }
  };

  const view: LobbyView = {
    setModel(model: LobbyModel): void {
      if (destroyed) return;
      latest = model;
      if (!model.visible) {
        currentPhase = null; // the next visible phase counts as entering (and takes focus)
        setHidden(root, true);
        return;
      }
      const entering = model.phase !== currentPhase;
      currentPhase = model.phase;
      setHidden(root, false);
      root.dataset.phase = model.phase;

      setText(room, model.room ? `Room ${model.room}` : '');
      setText(title, model.title);
      setText(
        side,
        model.side ? `You are ${model.side.label} · you attack ${model.side.attacks === 'right' ? 'right →' : '← left'}` : '',
      );
      setHidden(aiLine, model.ai === null);
      if (model.ai !== null) setText(aiLine, model.ai);
      setHidden(invite, !model.showInvite);
      setText(bigCode, model.code ?? '');
      if (model.code) bigCode.setAttribute('aria-label', `Room code ${[...model.code].join(' ')}`);
      if (inviteUrl.value !== model.link) inviteUrl.value = model.link;

      setHidden(cardsRoot, !model.showCards);
      for (const card of model.cards) {
        const n = cardNodes.get(card.team)!;
        setText(n.name, card.name);
        setText(n.you, card.you ? 'You' : '');
        setText(n.status, card.status);
        n.root.dataset.present = String(card.present);
        n.root.dataset.ready = String(card.ready);
        if (card.color) n.root.style.setProperty('--team-color', card.color);
      }

      setHidden(slot, !model.showCards);
      setHidden(timer, model.timer === null);
      if (model.timer) {
        setText(timerText, model.timer.label);
        const fraction = String(Math.round(model.timer.fraction * 1000) / 1000);
        if (bar.style.getPropertyValue('--fraction') !== fraction) bar.style.setProperty('--fraction', fraction);
      }
      setHidden(countdownNode, model.countdown === null);
      if (model.countdown !== null) setText(countdownNode, String(model.countdown));

      setHidden(readyButton, model.button === null);
      if (model.button) {
        setText(readyButton, model.button.pressed ? 'Ready ✓' : model.button.label);
        readyButton.setAttribute('aria-pressed', String(model.button.pressed));
        if (readyButton.disabled !== model.button.disabled) readyButton.disabled = model.button.disabled;
      }
      setText(hint, model.hint);
      setText(announce, announceText(model));

      if (entering) {
        const target = model.phase === 'readyup' ? readyButton : model.phase === 'waiting' ? copyButton : null;
        if (target) target.focus({ preventScroll: true });
        else if (doc.activeElement instanceof HTMLElement && root.contains(doc.activeElement)) doc.activeElement.blur();
      }
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      if (copiedTimer !== null) clearTimeout(copiedTimer);
      leaveButton.removeEventListener('click', onLeaveClick);
      howToButton.removeEventListener('click', onHowToClick);
      readyButton.removeEventListener('click', onReadyClick);
      copyButton.removeEventListener('click', onCopy);
      inviteUrl.removeEventListener('focus', onInviteFocus);
      doc.removeEventListener('keydown', onKeyDown);
      callbacks.sound?.destroy();
      root.remove();
    },
  };
  return view;
}
