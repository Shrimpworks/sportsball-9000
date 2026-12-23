// Play Online screens (contract: src/online/types.ts). One overlay view driven by `OnlineView`:
// the session calls `setView` every frame, the DOM is built once and patched in place, and focus
// only moves when the screen (or the kind of problem) changes. The UI never talks to the network:
// it only calls `OnlineActions`. The lobby is lobby.ts, mounted inside this overlay.
import { DEFAULT_DIFFICULTY, DIFFICULTIES } from '../game/config';
import type { Difficulty, Team } from '../game/types';
import { parseJoinInput, ROOM_CODE_ERROR } from '../net/room-code';
import type {
  ConnectionQuality,
  OnlineActions,
  OnlineHud,
  OnlineProblem,
  OnlineResultView,
  OnlineUi,
  OnlineView,
} from '../online/types';
import {
  browserStorage,
  markHowToShown,
  mountHowTo,
  setHowToHidden,
  shouldAutoShowHowTo,
  type HowToStorage,
  type HowToView,
} from './howto';
import { lobbyModel, mountLobby, type LobbyModel, type LobbyView } from './lobby';
import { DIFFICULTY_LABELS, RESULT_INPUT_GUARD_MS, resultHeadline } from './screens';

export const SWAP_NOTE = 'Sides swap for the rematch.';

/** Result-screen status lines (an aria-live region, so a screen reader hears the other player's request). */
export const REMATCH_COPY = {
  opponentReady: 'Opponent wants a rematch. Press Rematch to accept.',
  waiting: 'Waiting for your opponent to accept',
  waitingButton: 'Waiting for opponent…',
  opponentLeft: 'Opponent left the room',
  reconnecting: 'Connection lost. Reconnecting…',
  closed: 'The room has closed, so a rematch is not possible',
} as const;

export const CHROMIUM_NOTICE =
  'Online play works best in Chrome or Edge. Safari and Firefox are not fully tested yet.';

// ---- pure copy ----

export type ProblemAction = 'retry' | 'openJoin' | 'leave' | 'refresh' | 'host' | 'menu';
export type ProblemCopy = {
  title: string;
  body: string;
  primary: { label: string; action: ProblemAction };
  secondary: { label: string; action: ProblemAction } | null;
};

const seconds = (n: number): string => `${Math.max(0, Math.ceil(Number.isFinite(n) ? n : 0))} s`;

const HOST_OWN = { label: 'Host your own room', action: 'host' } as const;
const ANOTHER_CODE = { label: 'Try another code', action: 'openJoin' } as const;
const MENU = { label: 'Back to menu', action: 'menu' } as const;

/** Player-facing copy for every problem kind: what happened, then what to do next. */
export function problemCopy(problem: OnlineProblem): ProblemCopy {
  switch (problem.kind) {
    case 'bad-code':
      return {
        title: 'That room code is not valid',
        body: ROOM_CODE_ERROR,
        primary: ANOTHER_CODE,
        secondary: MENU,
      };
    case 'room-not-found':
      return {
        title: `No game found for ${problem.code}`,
        body: 'Nobody is hosting a room with that code right now. Check the code with your friend: it may have a typo, or the room may have closed.',
        primary: { label: 'Edit the code', action: 'openJoin' },
        secondary: { label: 'Try again', action: 'retry' },
      };
    case 'room-full':
      return {
        title: 'This room already has two players',
        body: 'Only two people can play in a room, and both seats are taken. Ask your friend for a new code, or host your own room.',
        primary: HOST_OWN,
        secondary: ANOTHER_CODE,
      };
    case 'in-match':
      return {
        title: 'A match is already being played in this room',
        body: 'Both players are in the middle of a match, and only two people can play. Ask your friend for a new code once they finish, or host your own room.',
        primary: HOST_OWN,
        secondary: ANOTHER_CODE,
      };
    case 'match-ended':
      return {
        title: 'This match has ended',
        body: 'The match in this room is over, and the room cannot take new players. Ask your friend to host a new room and send you its code.',
        primary: HOST_OWN,
        secondary: ANOTHER_CODE,
      };
    case 'unreachable':
      return {
        title: 'Couldn’t reach the game server',
        body: 'Check your internet connection, then try again.',
        primary: { label: 'Try again', action: 'retry' },
        secondary: MENU,
      };
    case 'rate-limited':
      return {
        title: 'Too many tries',
        body: 'This network made too many attempts in a short time. Wait a minute, then try again.',
        primary: { label: 'Try again', action: 'retry' },
        secondary: MENU,
      };
    case 'reconnecting':
      return {
        title: 'Reconnecting…',
        body: `${seconds(problem.secondsLeft)} left to get back into the match.`,
        primary: { label: 'Leave match', action: 'leave' },
        secondary: null,
      };
    case 'forfeit-loss':
      return {
        title: 'Connection lost: match forfeited',
        body: 'You can start a new match from the menu.',
        primary: MENU,
        secondary: null,
      };
    case 'peer-gone':
      return {
        title: 'Opponent disconnected',
        body: `They have ${seconds(problem.secondsLeft)} to reconnect.`,
        primary: { label: 'Leave match', action: 'leave' },
        secondary: null,
      };
    case 'forfeit-win':
      return {
        title: 'You win by forfeit',
        body: 'Your opponent did not come back.',
        primary: MENU,
        secondary: null,
      };
    case 'version':
      return {
        title: 'Game version mismatch',
        body: 'Your game version differs from your opponent. Refresh to update.',
        primary: { label: 'Refresh', action: 'refresh' },
        secondary: MENU,
      };
    case 'busy':
      return {
        title: 'Servers busy',
        body: 'A lot of people are playing right now. Please try again in a little while.',
        primary: { label: 'Try again', action: 'retry' },
        secondary: MENU,
      };
    case 'room-timeout':
      return {
        title: 'Room closed',
        body: 'The room was idle for too long, so it was closed. Start a new room from the menu.',
        primary: MENU,
        secondary: null,
      };
    case 'aborted':
      return {
        title: 'Match cancelled',
        body: 'The two games got out of sync, so the match was cancelled. Start a new match from the menu.',
        primary: MENU,
        secondary: null,
      };
  }
}

export const PING_LABELS: Record<ConnectionQuality, string> = {
  good: 'Good connection',
  fair: 'Fair connection',
  poor: 'Poor connection',
  unknown: 'Measuring connection',
};

/** Badge, ping readout and banners for the in-match overlay. */
export function hudCopy(hud: OnlineHud): {
  badge: string;
  ping: string;
  quality: ConnectionQuality;
  opponentBanner: string | null;
  needsFocus: boolean;
} {
  return {
    badge: `Online · room ${hud.room} · you are ${hud.side === 'home' ? 'HOME' : 'AWAY'}`,
    ping: hud.rttMs === null || !Number.isFinite(hud.rttMs) ? '— ms' : `${Math.round(hud.rttMs)} ms`,
    quality: hud.quality,
    opponentBanner:
      hud.opponent === 'silent' ? 'Opponent not responding…' : hud.opponent === 'gone' ? 'Opponent disconnected' : null,
    needsFocus: !hud.hasFocus,
  };
}

/** Result copy from your seat. `rows` are the sim's home/away stat columns; yours goes first. */
export function resultCopy(result: OnlineResultView): {
  headline: string;
  score: string;
  rows: { label: string; you: string; them: string }[];
  note: string;
  /** Rematch swaps seats; null when no rematch is possible. */
  swapNote: string | null;
  /** False when the opponent left or the room closed: Rematch is hidden and focus goes to Leave room. */
  canRematch: boolean;
  /** Rematch is shown but does nothing: you already asked, or the result screen is reconnecting. */
  rematchBlocked: boolean;
  rematchLabel: string;
} {
  const mine = result.side;
  const other: Team = mine === 'home' ? 'away' : 'home';
  const rows = result.rows.map((r) => ({ label: r.label, you: r[mine], them: r[other] }));
  const connection = result.connection;
  // Our own connection first (a dropped socket makes the opponent's presence stale), then the opponent, then the handshake.
  const note =
    connection === 'closed'
      ? REMATCH_COPY.closed
      : connection === 'reconnecting'
        ? REMATCH_COPY.reconnecting
        : result.opponentLeft
          ? REMATCH_COPY.opponentLeft
          : result.rematch === 'opponent-ready'
            ? REMATCH_COPY.opponentReady
            : result.rematch === 'waiting'
              ? REMATCH_COPY.waiting
              : result.forfeit
                ? 'The match ended by forfeit'
                : '';
  const canRematch = connection !== 'closed' && (connection === 'reconnecting' || !result.opponentLeft);
  const waiting = result.rematch === 'waiting';
  return {
    headline: resultHeadline(result.score, 'play', undefined, mine),
    score: `${result.score[mine]}–${result.score[other]}`,
    rows,
    note,
    swapNote: canRematch ? SWAP_NOTE : null,
    canRematch,
    rematchBlocked: waiting || connection === 'reconnecting',
    rematchLabel: waiting ? REMATCH_COPY.waitingButton : 'Rematch',
  };
}

// ---- DOM ----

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

const button = (label: string, action: string, secondary = false): HTMLButtonElement =>
  el('button', { type: 'button', class: `arena-button${secondary ? ' arena-button--secondary' : ''}`, 'data-online-action': action }, label);

export type OnlineUiOptions = {
  /** Version-mismatch "Refresh". Default: reload the page. */
  reload?: () => void;
  /** Where the host's 'how to play' remembers it was shown (default: the page's storages). */
  storage?: HowToStorage;
  /** Sound toggles for the lobby (src/ui/sound-controls.ts). Omit for none. */
  sound?: () => { root: HTMLElement; destroy(): void };
};

let mountCount = 0;

export function mountOnline(host: HTMLElement, actions: OnlineActions, options: OnlineUiOptions = {}): OnlineUi {
  mountCount += 1;
  const uid = `online-${mountCount}`;
  const doc = host.ownerDocument;

  const storage = options.storage ?? browserStorage(doc.defaultView ?? window);
  const howTo: HowToView = mountHowTo(host, {
    onClose: ({ dontShowAgain }) => {
      if (dontShowAgain) setHowToHidden(storage, true);
    },
  });
  const lobbyView: LobbyView = mountLobby(host, {
    onReady: (next) => actions.ready(next),
    onLeave: () => actions.leave(),
    onHowTo: (button) => howTo.open({ online: true }, button),
    ...(options.sound ? { sound: options.sound() } : {}),
  });
  const noLobby: LobbyModel = lobbyModel({ state: 'playing', side: null, room: '', link: '', lobby: null, lobbyAt: 0, now: 0 });

  // ---- menu ----
  const aiSelect = el(
    'select',
    { class: 'online-ai-select', id: `${uid}-ai`, 'data-online': 'ai-level' },
    ...DIFFICULTIES.map((level) => el('option', { value: level }, DIFFICULTY_LABELS[level])),
  );
  aiSelect.value = DEFAULT_DIFFICULTY; // the same default as the solo opponent
  const aiRow = el(
    'div',
    { class: 'online-ai' },
    el('label', { class: 'online-label', for: `${uid}-ai` }, 'AI teammates'),
    aiSelect,
  );
  const hostButton = button('Host a room', 'host');
  const joinMenuButton = button('Join a room', 'open-join');
  const menuBack = button('Back', 'back', true);
  const notice = el('p', { class: 'online-notice', 'data-online': 'browser-notice' }, CHROMIUM_NOTICE);
  const menu = el(
    'section',
    { class: 'online-panel', 'data-online': 'menu', role: 'dialog', 'aria-labelledby': `${uid}-menu`, hidden: true },
    el('h2', { class: 'arena-heading', id: `${uid}-menu` }, 'Play Online'),
    el('p', { class: 'arena-blurb' }, 'Two players. Host a room and share the code, or join a friend’s room.'),
    aiRow,
    el('div', { class: 'online-menu', role: 'group', 'aria-label': 'Online options', 'data-nav': '' }, hostButton, joinMenuButton, menuBack),
    notice,
  );

  // ---- join ----
  const codeInput = el('input', {
    class: 'online-code-input',
    id: `${uid}-code`,
    type: 'text',
    inputmode: 'text',
    autocomplete: 'off',
    autocapitalize: 'characters',
    spellcheck: 'false',
    maxlength: '200',
    placeholder: 'K7QXM',
    'aria-describedby': `${uid}-msg`,
    'data-online': 'code',
  });
  const codeMessage = el('p', { class: 'online-message', id: `${uid}-msg`, role: 'alert', 'data-online': 'message' });
  const joinSubmit = el('button', { type: 'submit', class: 'arena-button', 'data-online-action': 'join', disabled: true }, 'Join');
  const joinBack = button('Back', 'back', true);
  const joinForm = el(
    'form',
    { class: 'online-form', novalidate: true },
    el('label', { class: 'online-label', for: `${uid}-code` }, 'Room code'),
    codeInput,
    codeMessage,
    el('div', { class: 'arena-actions', 'data-nav': '' }, joinSubmit, joinBack),
  );
  const join = el(
    'section',
    { class: 'online-panel', 'data-online': 'join', role: 'dialog', 'aria-labelledby': `${uid}-join`, hidden: true },
    el('h2', { class: 'arena-heading', id: `${uid}-join` }, 'Join a room'),
    el('p', { class: 'arena-blurb' }, 'Type the room code or paste the invite link.'),
    joinForm,
  );

  // ---- match overlay ----
  const badge = el('span', { class: 'online-badge', 'data-online': 'badge' });
  const pingDot = el('span', { class: 'online-ping-dot', 'aria-hidden': 'true' });
  const pingText = el('span', { class: 'online-ping-text' });
  const ping = el('span', { class: 'online-ping', 'data-online': 'ping', role: 'img' }, pingDot, pingText);
  const focusBanner = el('p', { class: 'online-banner online-banner--warn', 'data-online': 'needs-focus', role: 'status', hidden: true }, 'Click the game to give it focus');
  const oppBanner = el('p', { class: 'online-banner', 'data-online': 'opponent-banner', role: 'status', hidden: true });
  const chrome = el('div', { class: 'online-chrome', 'data-online': 'match', hidden: true }, el('div', { class: 'online-status' }, badge, ping), focusBanner, oppBanner);

  // ---- result ----
  const rTitle = el('h2', { class: 'arena-heading', id: `${uid}-result`, 'data-online': 'headline' });
  const rScore = el('strong', { class: 'arena-final-score', 'data-online': 'score' });
  const statCells = [0, 1, 2, 3].map(() => ({ you: el('td'), label: el('th', { scope: 'row' }), them: el('td') }));
  const stats = el(
    'table',
    { class: 'arena-stats', 'data-online': 'stats' },
    el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'You'), el('th', { scope: 'col' }, el('span', { class: 'arena-sr' }, 'Stat')), el('th', { scope: 'col' }, 'Opponent'))),
    el('tbody', {}, ...statCells.map((c) => el('tr', {}, c.you, c.label, c.them))),
  );
  const rematchButton = button('Rematch', 'rematch');
  rematchButton.dataset.sound = 'ready';
  const leaveButton = button('Leave room', 'leave', true);
  // Always in the tree (never `hidden`), so assistive tech announces each new status, e.g. the opponent's request.
  const rNote = el('p', { class: 'online-notice', 'data-online': 'rematch-note', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
  const rSwap = el('p', { class: 'online-notice', 'data-online': 'swap-note' }, SWAP_NOTE);
  const result = el(
    'section',
    { class: 'online-panel', 'data-online': 'result', role: 'dialog', 'aria-labelledby': `${uid}-result`, hidden: true },
    rTitle,
    el('p', { class: 'arena-final' }, rScore),
    stats,
    rNote,
    rSwap,
    el('div', { class: 'arena-actions', 'data-nav': '' }, rematchButton, leaveButton),
  );

  // ---- problem ----
  const pTitle = el('h2', { class: 'arena-heading', id: `${uid}-problem`, 'data-online': 'problem-title' });
  const pBody = el('p', { class: 'arena-blurb', 'data-online': 'problem-body' });
  const pPrimary = button('', 'primary');
  const pSecondary = button('', 'secondary', true);
  const problem = el(
    'section',
    { class: 'online-panel', 'data-online': 'problem', role: 'alertdialog', 'aria-labelledby': `${uid}-problem`, hidden: true },
    pTitle,
    pBody,
    el('div', { class: 'arena-actions', 'data-nav': '' }, pPrimary, pSecondary),
  );

  const announce = el('p', { class: 'arena-sr', 'data-online': 'announce', 'aria-live': 'polite', 'aria-atomic': 'true' });
  const root = el('div', { class: 'online', hidden: true }, menu, join, result, problem, chrome, announce);
  host.append(root);

  // ---- behaviour ----
  let latest: OnlineView = { kind: 'hidden' };
  let currentKind: OnlineView['kind'] | null = null;
  let autoHowToChecked = false;
  let currentKey = '';
  let appliedCode: string | null = null;
  let resultEnteredAt = Number.NEGATIVE_INFINITY;
  let problemActions: { primary: ProblemAction; secondary: ProblemAction | null } = { primary: 'leave', secondary: null };
  let destroyed = false;

  const setText = (n: HTMLElement, text: string): void => {
    if (n.textContent !== text) n.textContent = text;
  };
  const setHidden = (n: HTMLElement, hidden: boolean): void => {
    if (n.hidden !== hidden) n.hidden = hidden;
  };

  const run = (action: ProblemAction): void => {
    if (action === 'retry') actions.retry();
    else if (action === 'openJoin') actions.openJoin();
    else if (action === 'leave') actions.leave();
    else if (action === 'menu') actions.menu();
    else if (action === 'host') actions.host();
    else if (options.reload) options.reload();
    else doc.defaultView?.location.reload();
  };

  /** What the join field currently allows. */
  const joinState = (): { parsed: ReturnType<typeof parseJoinInput>; busy: boolean; hostError: string | null } => ({
    parsed: parseJoinInput(codeInput.value),
    busy: latest.kind === 'join' && latest.busy,
    hostError: latest.kind === 'join' ? latest.error : null,
  });

  /** Set once the player pressed Enter / Join or left the field: only then is "too short" worth saying. */
  let joinTouched = false;

  /** Normalize the field (uppercase, pasted link -> code) and refresh the message and Join state. */
  const syncJoin = (): void => {
    const first = parseJoinInput(codeInput.value);
    if (first.code !== '' && codeInput.value !== first.code) codeInput.value = first.code;
    const { parsed, busy, hostError } = joinState();
    if (parsed.code === '') joinTouched = false;
    const parseError = parsed.incomplete && !joinTouched ? null : parsed.error;
    const message = parseError ?? hostError ?? '';
    setText(codeMessage, message);
    if (message) codeInput.setAttribute('aria-invalid', 'true');
    else codeInput.removeAttribute('aria-invalid');
    const disabled = busy || !parsed.valid;
    if (joinSubmit.disabled !== disabled) joinSubmit.disabled = disabled;
    setText(joinSubmit, busy ? 'Joining…' : 'Join');
  };

  const submitJoin = (): void => {
    const { parsed, busy } = joinState();
    if (parsed.valid && !busy) actions.join(codeInput.value);
    else if (!parsed.valid && parsed.code !== '') {
      joinTouched = true; // Enter on an unfinished code says what is missing
      syncJoin();
    }
  };

  const onInput = (): void => syncJoin();
  // A disabled Join button blocks the browser's implicit submit, so Enter on an unfinished code would do nothing:
  // handle it here and say what is missing.
  const onCodeKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' || event.isComposing || !joinSubmit.disabled) return;
    event.preventDefault();
    submitJoin();
  };
  const onCodeBlur = (): void => {
    if (codeInput.value.trim() === '' || latest.kind !== 'join') return;
    joinTouched = true;
    syncJoin();
  };
  // Enter in the field submits when valid (a disabled Join button would block native submit).
  const onSubmit = (event: Event): void => {
    event.preventDefault();
    submitJoin();
  };

  const resultGuarded = (): boolean =>
    currentKind === 'result' && Date.now() - resultEnteredAt < RESULT_INPUT_GUARD_MS;

  const onClick = (event: Event): void => {
    const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('[data-online-action]') : null;
    if (!target || !root.contains(target) || target.disabled || target.getAttribute('aria-disabled') === 'true') return;
    switch (target.dataset.onlineAction) {
      case 'host':
        actions.host(aiSelect.value as Difficulty);
        break;
      case 'open-join':
        actions.openJoin();
        break;
      case 'back':
        actions.back();
        break;
      case 'rematch':
        if (!resultGuarded()) actions.rematch();
        break;
      case 'leave':
        if (!resultGuarded()) actions.leave();
        break;
      case 'primary':
        run(problemActions.primary);
        break;
      case 'secondary':
        if (problemActions.secondary) run(problemActions.secondary);
        break;
      default:
        break;
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (destroyed) return;
    const inSelect = event.target instanceof HTMLSelectElement; // Esc closes the open list
    if (event.key === 'Escape' && !inSelect && (latest.kind === 'menu' || latest.kind === 'join')) {
      event.preventDefault();
      actions.back();
      return;
    }
    const t = event.target instanceof Element ? event.target : null;
    const current = t instanceof HTMLButtonElement ? t : null;
    const group = current?.closest('[data-nav]');
    if (!current || !group || !root.contains(current)) return;
    const buttons = [...group.querySelectorAll<HTMLButtonElement>('button')].filter((b) => !b.hidden && !b.disabled);
    const i = buttons.indexOf(current);
    if (i < 0) return;
    const n = buttons.length;
    const next =
      event.key === 'ArrowDown' || event.key === 'ArrowRight'
        ? buttons[(i + 1) % n]
        : event.key === 'ArrowUp' || event.key === 'ArrowLeft'
          ? buttons[(i - 1 + n) % n]
          : event.key === 'Home'
            ? buttons[0]
            : event.key === 'End'
              ? buttons[n - 1]
              : undefined;
    if (!next) return;
    event.preventDefault();
    next.focus({ preventScroll: true });
  };

  root.addEventListener('click', onClick);
  root.addEventListener('keydown', onKeyDown);
  codeInput.addEventListener('input', onInput);
  codeInput.addEventListener('blur', onCodeBlur);
  codeInput.addEventListener('keydown', onCodeKeyDown);
  joinForm.addEventListener('submit', onSubmit);

  const panels: Record<string, HTMLElement> = { menu, join, result, problem };

  const announceFor = (v: OnlineView): string => {
    switch (v.kind) {
      case 'menu':
        return 'Play online';
      case 'join':
        return 'Join a room';
      case 'problem':
        return problemCopy(v.problem).title;
      case 'result':
        return resultCopy(v.result).headline;
      default:
        return '';
    }
  };

  const focusFor = (v: OnlineView): HTMLElement | null => {
    switch (v.kind) {
      case 'menu':
        return hostButton;
      case 'join':
        return codeInput;
      case 'problem':
        return pPrimary;
      case 'result':
        return resultCopy(v.result).canRematch ? rematchButton : leaveButton;
      default:
        return null;
    }
  };

  return {
    setView(view: OnlineView): void {
      if (destroyed) return;
      latest = view;
      const kind = view.kind;
      // A new kind of problem re-focuses; a ticking countdown of the same kind does not.
      const key = view.kind === 'problem' ? `problem:${view.problem.kind}` : kind;
      const entering = key !== currentKey;
      const enteringKind = kind !== currentKind;
      currentKey = key;
      currentKind = kind;

      setHidden(root, kind === 'hidden');
      const lobbyNow = view.kind === 'lobby' ? lobbyModel(view.input) : noLobby;
      lobbyView.setModel(lobbyNow);
      // The player who CREATED the room (not whoever holds the Home seat: a rematch swaps seats) sees 'how to play'
      // once per session when their lobby first appears. It never opens over a kickoff countdown (a rematch goes
      // straight into one), and the guest is never interrupted by it.
      if (view.kind === 'lobby') {
        if (!autoHowToChecked && view.role === 'host' && (lobbyNow.phase === 'waiting' || lobbyNow.phase === 'readyup')) {
          autoHowToChecked = true;
          if (shouldAutoShowHowTo(storage)) {
            markHowToShown(storage);
            howTo.open({ online: true, auto: true });
          }
        }
      } else if (howTo.isOpen) {
        howTo.close();
      }
      for (const [name, panel] of Object.entries(panels)) setHidden(panel, name !== kind);
      setHidden(chrome, kind !== 'match');
      root.dataset.screen = kind;

      if (view.kind === 'menu') setHidden(notice, !view.chromiumNotice);

      if (view.kind === 'join') {
        if (enteringKind) {
          appliedCode = null;
          joinTouched = false;
        }
        if (view.code !== appliedCode) {
          appliedCode = view.code;
          codeInput.value = view.code;
        }
        syncJoin();
      } else {
        appliedCode = null;
      }

      if (view.kind === 'match') {
        const c = hudCopy(view.hud);
        setText(badge, c.badge);
        setText(pingText, c.ping);
        ping.dataset.quality = c.quality;
        ping.setAttribute('aria-label', `${PING_LABELS[c.quality]}, ${c.ping}`);
        setHidden(focusBanner, !c.needsFocus);
        setHidden(oppBanner, c.opponentBanner === null);
        if (c.opponentBanner) setText(oppBanner, c.opponentBanner);
      }

      if (view.kind === 'result') {
        if (enteringKind) resultEnteredAt = Date.now();
        const c = resultCopy(view.result);
        setText(rTitle, c.headline);
        setText(rScore, c.score);
        statCells.forEach((cell, i) => {
          const row = c.rows[i];
          setText(cell.you, row?.you ?? '');
          setText(cell.label, row?.label ?? '');
          setText(cell.them, row?.them ?? '');
        });
        const waiting = view.result.rematch === 'waiting';
        // Rematch went away (the opponent left, the room closed) while it had focus: hand focus to Leave room.
        if (!c.canRematch && doc.activeElement === rematchButton) leaveButton.focus({ preventScroll: true });
        setHidden(rematchButton, !c.canRematch);
        setText(rematchButton, c.rematchLabel);
        rematchButton.setAttribute('aria-pressed', String(waiting));
        // aria-disabled (not `disabled`) keeps the focused button focused, so the keyboard user stays in the actions.
        if (c.rematchBlocked) rematchButton.setAttribute('aria-disabled', 'true');
        else rematchButton.removeAttribute('aria-disabled');
        setText(rNote, c.note);
        setHidden(rSwap, c.swapNote === null);
      }

      if (view.kind === 'problem') {
        const c = problemCopy(view.problem);
        problemActions = { primary: c.primary.action, secondary: c.secondary?.action ?? null };
        setText(pTitle, c.title);
        setText(pBody, c.body);
        setText(pPrimary, c.primary.label);
        setHidden(pSecondary, c.secondary === null);
        if (c.secondary) setText(pSecondary, c.secondary.label);
      }

      setText(announce, announceFor(view));

      if (entering) {
        const target = focusFor(view);
        if (target) target.focus({ preventScroll: true });
        else if (doc.activeElement instanceof HTMLElement && root.contains(doc.activeElement)) doc.activeElement.blur();
      }
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      root.removeEventListener('click', onClick);
      root.removeEventListener('keydown', onKeyDown);
      codeInput.removeEventListener('input', onInput);
      codeInput.removeEventListener('blur', onCodeBlur);
      codeInput.removeEventListener('keydown', onCodeKeyDown);
      joinForm.removeEventListener('submit', onSubmit);
      howTo.destroy();
      lobbyView.destroy();
      root.remove();
    },
  };
}
