// HTML screens and live HUD (Worker C).
//
// The DOM is built once at mount. render() only toggles visibility and patches text
// when a value changes, so a focused control survives per-frame renders. Focus moves
// only on screen transitions: to the primary button of landing, paused and result,
// and off any hidden control when play starts.
import {
  CONTROL_LEGEND,
  DEFAULT_DIFFICULTY,
  DIFFICULTIES,
  GAME_NAME,
  TICKS_PER_SECOND,
} from '../game/config';
import type {
  Difficulty,
  MatchPreset,
  MatchState,
  Screen,
  ScreenActions,
  ScreenContext,
  ScreenView,
  SessionMode,
  Team,
} from '../game/types';
import { mountHowTo, type HowToView } from './howto';
import type { SoundControlsView } from './sound-controls';
import { keeperHoldView } from './keeper';

export const DIFFICULTY_LABELS: Readonly<Record<Difficulty, string>> = {
  rookie: 'Rookie',
  amateur: 'Amateur',
  pro: 'Pro',
  allstar: 'All-Star',
  legend: 'Legend',
};

/** Remaining time as m:ss, using the ceiling of remaining ticks / 60. */
export function formatClock(ticksRemaining: number): string {
  const seconds = Math.max(0, Math.ceil(ticksRemaining / TICKS_PER_SECOND));
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** Final result: from the human (home) side in play, by team name when spectating. */
export function resultHeadline(
  score: Readonly<Record<Team, number>>,
  mode: SessionMode = 'play',
  preset?: Readonly<MatchPreset>,
  viewSide: Team = 'home',
): string {
  if (score.home === score.away) return 'Draw';
  const winner: Team = score.home > score.away ? 'home' : 'away';
  if (mode === 'spectate' && preset) return `${preset[winner].name} win`;
  return winner === viewSide ? 'You win' : 'You lose';
}

export type StatRow = { label: string; home: string; away: string };

const STAT_LABELS = ['Shots', 'Passes completed', 'Checks', 'Possession'] as const;

/** Result-screen stat rows from the simulation counters. Possession is the share of carried ticks. */
export function matchStatRows(state: Readonly<MatchState>, viewSide: Team = 'home'): StatRow[] {
  const rows = homeFirstRows(state);
  return viewSide === 'away' ? rows.map((r) => ({ label: r.label, home: r.away, away: r.home })) : rows;
}

function homeFirstRows(state: Readonly<MatchState>): StatRow[] {
  const { home, away } = state.stats;
  const carried = home.possessionTicks + away.possessionTicks;
  const homePct = carried > 0 ? Math.round((100 * home.possessionTicks) / carried) : null;
  const [shots, passes, checks, possession] = STAT_LABELS;
  return [
    { label: shots, home: String(home.shots), away: String(away.shots) },
    {
      label: passes,
      home: `${home.completedPasses}/${home.passes}`,
      away: `${away.completedPasses}/${away.passes}`,
    },
    { label: checks, home: String(home.checks), away: String(away.checks) },
    homePct === null
      ? { label: possession, home: '–', away: '–' }
      : { label: possession, home: `${homePct}%`, away: `${100 - homePct}%` },
  ];
}

/** `home–away`, or `you–them` from the away seat (the viewer's team is always on the left). */
const formatScore = (score: Readonly<Record<Team, number>>, viewSide: Team = 'home'): string =>
  viewSide === 'away' ? `${score.away}–${score.home}` : `${score.home}–${score.away}`;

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

function kbd(...keys: string[]): HTMLElement[] {
  return keys.map((k) => el('kbd', {}, k));
}

function buildLegend(): { legend: HTMLElement; controls: HTMLElement; spectate: HTMLElement; playPause: HTMLElement } {
  // Esc / P pause is handled by the driver in play and spectate; shown in both legends.
  const pauseHint = () =>
    el('span', { 'data-legend-item': 'pause' }, el('span', { class: 'arena-keys' }, ...kbd('Esc', 'P')), ' pause');
  const playPause = el('li', {}, pauseHint());
  const controls = el(
    'ul',
    { 'data-legend': 'controls' },
    ...CONTROL_LEGEND.map((entry) =>
      el('li', {}, el('span', { class: 'arena-keys' }, ...kbd(...entry.keys)), ' ', entry.short ?? entry.label),
    ),
    playPause,
  );
  const spectate = el(
    'p',
    { class: 'arena-legend-note', 'data-legend': 'spectate', hidden: true },
    'Watching AI vs AI · speed ',
    el('span', { class: 'arena-keys', 'data-legend-item': 'speed' }, ...kbd('1', '2', '4', '8')),
    ' · ',
    el(
      'span',
      { 'data-legend-item': 'overlay' },
      el('span', { class: 'arena-keys' }, ...kbd('O')),
      ' overlay',
    ),
    ' · ',
    pauseHint(),
  );
  const legend = el('footer', { class: 'arena-legend', 'aria-label': 'Controls' }, controls, spectate);
  return { legend, controls, spectate, playPause };
}

let mountCount = 0;

/** Mount the HTML layer into `host` (the session passes its .arena-screens layer). */
/**
 * After full time, ignore result-screen button activation for this long. Enter and Space are
 * gameplay keys (shoot/check, pass/switch); a press landing as the clock hits zero would
 * otherwise activate the freshly focused Play Again / Watch Again and skip the final score.
 */
export const RESULT_INPUT_GUARD_MS = 500;

export type ScreensOptions = {
  /** Sound controls: compact toggles on the title screen, the full set in the pause menu. Omit for none. */
  sound?: (variant: 'compact' | 'full') => SoundControlsView;
};

export function mountScreens(host: HTMLElement, actions: ScreenActions, options: ScreensOptions = {}): ScreenView {
  mountCount += 1;
  const uid = `arena-${mountCount}`;

  // ---- HUD ----
  const homeSwatch = el('span', { class: 'arena-swatch', 'data-hud': 'home-swatch', 'aria-hidden': 'true' });
  const awaySwatch = el('span', { class: 'arena-swatch', 'data-hud': 'away-swatch', 'aria-hidden': 'true' });
  const homeName = el('span', { class: 'arena-team-name', 'data-hud': 'home-name' });
  const awayName = el('span', { class: 'arena-team-name', 'data-hud': 'away-name' });
  const score = el('span', { class: 'arena-score', 'data-hud': 'score' }, '0–0');
  const clock = el('span', { class: 'arena-clock', 'data-hud': 'clock', role: 'timer' }, formatClock(0));
  const overlayBadge = el(
    'span',
    { class: 'arena-overlay-badge', 'data-hud': 'overlay', hidden: true },
    'Overlay',
  );
  const speed = el('span', { class: 'arena-speed', 'data-hud': 'speed', 'aria-label': 'Speed', hidden: true }, '1×');
  const homeYou = el('span', { class: 'arena-you', 'data-hud': 'home-you' }, 'You');
  const awayYou = el('span', { class: 'arena-you', 'data-hud': 'away-you', hidden: true }, 'You');
  const homeLevel = el('span', { class: 'arena-level', 'data-hud': 'home-level', hidden: true });
  const awayLevel = el('span', { class: 'arena-level', 'data-hud': 'away-level' });
  const announce = el('p', {
    class: 'arena-announce',
    'data-hud': 'announce',
    'aria-live': 'polite',
    'aria-atomic': 'true',
  });
  // Keeper control: while your keeper holds the ball (up to 4 s), say so and show the time left. It takes the
  // legend's own box for those seconds (see below), so it can never overlap the court or the legend.
  const keeperTime = el('span', { class: 'arena-keeper-time', 'data-hud': 'keeper-time', 'aria-live': 'off' });
  const keeperBar = el('div', { class: 'arena-keeper-bar', 'data-hud': 'keeper-bar', 'aria-hidden': 'true' }, el('div', { class: 'arena-keeper-fill' }));
  const keeperHint = el(
    'div',
    { class: 'arena-keeper', 'data-hud': 'keeper', role: 'status', hidden: true },
    el('span', { class: 'arena-keeper-text', 'data-hud': 'keeper-text' }, 'Keeper has the ball: aim and pass or clear'),
    keeperTime,
    keeperBar,
  );
  const hud = el(
    'header',
    { class: 'arena-hud', hidden: true },
    el(
      'div',
      { class: 'arena-team arena-team--home' },
      homeSwatch,
      homeName,
      homeYou,
      homeLevel,
    ),
    el('div', { class: 'arena-scoreboard' }, score, clock, speed, overlayBadge),
    el('div', { class: 'arena-team arena-team--away' }, awayYou, awayLevel, awayName, awaySwatch),
    announce,
  );

  // ---- Panels ----
  const startButton = el('button', { type: 'button', class: 'arena-button', 'data-action': 'start' }, 'Start Match');
  const watchButton = el(
    'button',
    { type: 'button', class: 'arena-button arena-button--secondary', 'data-action': 'watch' },
    'Watch AI vs AI',
  );
  const onlineButton = el(
    'button',
    { type: 'button', class: 'arena-button arena-button--secondary', 'data-action': 'online', hidden: !actions.playOnline },
    'Play Online',
  );
  const howToButton = el(
    'button',
    { type: 'button', class: 'arena-button arena-button--link', 'data-action': 'howto' },
    'How to play',
  );
  const radios = new Map<Difficulty, HTMLInputElement>();
  const levels = el(
    'fieldset',
    { class: 'arena-levels', 'data-landing': 'difficulty' },
    el('legend', {}, 'Opponent level'),
    ...DIFFICULTIES.map((level) => {
      const input = el('input', { type: 'radio', name: `${uid}-difficulty`, value: level });
      input.checked = level === DEFAULT_DIFFICULTY;
      radios.set(level, input);
      return el('label', { class: 'arena-level-option' }, input, el('span', {}, DIFFICULTY_LABELS[level]));
    }),
  );
  const landing = el(
    'section',
    { class: 'arena-panel arena-panel--landing', 'data-screen': 'landing', 'aria-labelledby': `${uid}-title`, hidden: true },
    el('h1', { id: `${uid}-title`, class: 'arena-title' }, GAME_NAME),
    el('p', { class: 'arena-blurb' }, 'One 90-second match against the computer. You attack right.'),
    levels,
    el('div', { class: 'arena-actions arena-actions--landing', 'data-nav': '' }, startButton, watchButton, onlineButton),
    el('div', { class: 'arena-howto-row' }, howToButton),
  );
  const landingSound = options.sound?.('compact') ?? null;
  if (landingSound) landing.append(landingSound.root);

  // ---- Pause menu: Resume, Restart match, Change setup (Quit would duplicate setup). ----
  const resumeButton = el('button', { type: 'button', class: 'arena-button', 'data-action': 'resume' }, 'Resume');
  const restartButton = el(
    'button',
    { type: 'button', class: 'arena-button arena-button--secondary', 'data-action': 'restart' },
    'Restart match',
  );
  const pauseSetupButton = el(
    'button',
    { type: 'button', class: 'arena-button arena-button--secondary', 'data-action': 'setup' },
    'Change setup',
  );
  const pauseNote = el('p', { class: 'arena-blurb', 'data-paused': 'note' });
  const pauseMeta = el('p', { class: 'arena-pause-meta', 'data-paused': 'spectate', hidden: true });
  const paused = el(
    'section',
    { class: 'arena-panel', 'data-screen': 'paused', role: 'dialog', 'aria-labelledby': `${uid}-paused`, hidden: true },
    el('h2', { id: `${uid}-paused`, class: 'arena-heading' }, 'Paused'),
    pauseMeta,
    pauseNote,
    el(
      'div',
      { class: 'arena-menu', role: 'group', 'aria-label': 'Pause menu', 'data-nav': '' },
      resumeButton,
      restartButton,
      pauseSetupButton,
    ),
  );
  const pauseSound = options.sound?.('full') ?? null;
  if (pauseSound) paused.append(pauseSound.root);

  const headline = el('h2', { id: `${uid}-result`, class: 'arena-heading', 'data-result': 'headline' }, 'Full time');
  const resultHome = el('span', { class: 'arena-team-name' });
  const resultAway = el('span', { class: 'arena-team-name' });
  const resultScore = el('strong', { class: 'arena-final-score', 'data-result': 'score' }, '0–0');
  const againButton = el('button', { type: 'button', class: 'arena-button', 'data-action': 'start' }, 'Play Again');
  const watchAgainButton = el(
    'button',
    { type: 'button', class: 'arena-button', 'data-action': 'watch', hidden: true },
    'Watch Again',
  );
  const resultSetupButton = el(
    'button',
    { type: 'button', class: 'arena-button arena-button--secondary', 'data-action': 'setup' },
    'Change setup',
  );
  const statHomeHead = el('th', { scope: 'col' });
  const statAwayHead = el('th', { scope: 'col' });
  const statCells = STAT_LABELS.map(() => ({ home: el('td'), away: el('td') }));
  const statsTable = el(
    'table',
    { class: 'arena-stats', 'data-result': 'stats' },
    el(
      'thead',
      {},
      el('tr', {}, statHomeHead, el('th', { scope: 'col' }, el('span', { class: 'arena-sr' }, 'Stat')), statAwayHead),
    ),
    el(
      'tbody',
      {},
      ...STAT_LABELS.map((label, i) => el('tr', {}, statCells[i]!.home, el('th', { scope: 'row' }, label), statCells[i]!.away)),
    ),
  );
  const result = el(
    'section',
    { class: 'arena-panel', 'data-screen': 'result', role: 'dialog', 'aria-labelledby': `${uid}-result`, hidden: true },
    headline,
    el('p', { class: 'arena-final' }, resultHome, ' ', resultScore, ' ', resultAway),
    statsTable,
    el('div', { class: 'arena-actions', 'data-nav': '' }, watchAgainButton, againButton, resultSetupButton),
  );

  const { legend, controls: legendControls, spectate: legendSpectate, playPause: playPauseHint } = buildLegend();
  legend.append(keeperHint);
  const root = el('div', { class: 'arena-ui' }, hud, landing, paused, result, legend);
  host.append(root);
  const howTo: HowToView = mountHowTo(host);

  let picked: Difficulty = DEFAULT_DIFFICULTY;
  let mode: SessionMode = 'play';
  /** Online seat shown on the left of the HUD; undefined offline. */
  let viewSide: Team | undefined;
  /** Matchup on screen, so Watch Again repeats it. */
  let shown: Readonly<Record<Team, Difficulty>> | null = null;

  const onPick = (event: Event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.checked) picked = target.value as Difficulty;
  };
  const onStart = () => actions.start({ difficulty: picked });
  const onWatch = () => actions.watch({ home: picked, away: picked });
  const onWatchAgain = () =>
    actions.watch(shown ? { home: shown.home, away: shown.away } : { home: picked, away: picked });
  const onResume = () => actions.resume();
  const onRestart = () => actions.restart();
  const onSetup = () => actions.setup();
  let resultEnteredAt = Number.NEGATIVE_INFINITY;
  const resultGuarded = (): boolean =>
    currentScreen === 'result' && Date.now() - resultEnteredAt < RESULT_INPUT_GUARD_MS;
  const onAgain = () => {
    if (!resultGuarded()) onStart();
  };
  const onWatchAgainGuarded = () => {
    if (!resultGuarded()) onWatchAgain();
  };
  const onResultSetup = () => {
    if (!resultGuarded()) onSetup();
  };
  // Arrow keys, Home and End move focus within a button row or menu ([data-nav]), wrapping.
  const onNavKey = (event: KeyboardEvent) => {
    const current = event.target;
    if (!(current instanceof HTMLButtonElement)) return;
    const group = current.closest('[data-nav]');
    if (!group) return;
    const buttons = [...group.querySelectorAll<HTMLButtonElement>('button')].filter(
      (b) => !b.hidden && !b.disabled,
    );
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
  levels.addEventListener('change', onPick);
  startButton.addEventListener('click', onStart);
  againButton.addEventListener('click', onAgain);
  const onOnline = () => actions.playOnline?.();
  const onHowTo = () => howTo.open({ online: false }, howToButton);
  howToButton.addEventListener('click', onHowTo);
  onlineButton.addEventListener('click', onOnline);
  watchButton.addEventListener('click', onWatch);
  watchAgainButton.addEventListener('click', onWatchAgainGuarded);
  resumeButton.addEventListener('click', onResume);
  restartButton.addEventListener('click', onRestart);
  pauseSetupButton.addEventListener('click', onSetup);
  resultSetupButton.addEventListener('click', onResultSetup);
  root.addEventListener('keydown', onNavKey);

  // ---- Render ----
  const panels: Partial<Record<Screen, { panel: HTMLElement; focus: () => HTMLElement }>> = {
    landing: { panel: landing, focus: () => startButton },
    paused: { panel: paused, focus: () => resumeButton },
    result: { panel: result, focus: () => (mode === 'spectate' ? watchAgainButton : againButton) },
  };

  let currentScreen: Screen | null = null;
  let destroyed = false;

  function pick(level: Difficulty) {
    picked = level;
    const radio = radios.get(level);
    if (radio && !radio.checked) radio.checked = true;
  }

  const setText = (node: HTMLElement, text: string) => {
    if (node.textContent !== text) node.textContent = text;
  };
  const setHidden = (node: HTMLElement, value: boolean) => {
    if (node.hidden !== value) node.hidden = value;
  };
  const setColor = (node: HTMLElement, color: string) => {
    if (node.style.getPropertyValue('--team-color') !== color) {
      node.style.setProperty('--team-color', color);
    }
  };

  function renderMode(context: ScreenContext | undefined) {
    mode = context?.mode ?? 'play';
    const spectating = mode === 'spectate';
    viewSide = spectating ? undefined : context?.viewSide;
    const online = !spectating && (context?.online === true || viewSide !== undefined);
    if (viewSide) {
      if (hud.getAttribute('data-view') !== viewSide) hud.setAttribute('data-view', viewSide);
    } else if (hud.hasAttribute('data-view')) {
      hud.removeAttribute('data-view');
    }
    setHidden(homeYou, spectating || viewSide === 'away');
    setHidden(awayYou, spectating || viewSide !== 'away');
    setHidden(awayLevel, !spectating && online); // online: no AI levels
    // Online play has no pause: drop the Esc / P hint from the controls legend.
    setHidden(playPauseHint, online);
    setHidden(homeLevel, !spectating);
    setHidden(speed, !spectating);
    setText(speed, `${context?.speed ?? 1}×`);
    setHidden(overlayBadge, !(spectating && context?.debugOverlay === true));
    setHidden(legendControls, spectating);
    setHidden(legendSpectate, !spectating);
    // Result: Watch Again in spectate, Play Again in play; Change setup in both.
    setHidden(watchAgainButton, !spectating);
    setHidden(againButton, spectating);
    // Pause menu context.
    setText(
      pauseNote,
      context?.pauseReason === 'blur'
        ? 'The window lost focus. Press Esc or P to resume.'
        : 'Press Esc or P to resume.',
    );
    setHidden(pauseMeta, !spectating);
    setText(pauseMeta, `AI vs AI · ${context?.speed ?? 1}×`);
  }

  function renderHud(state: Readonly<MatchState> | null) {
    if (!state) {
      setText(score, '–');
      setText(clock, formatClock(0));
      setText(announce, '');
      hud.classList.remove('is-goal');
      return;
    }
    const { preset } = state;
    setText(homeName, preset.home.name);
    setText(awayName, preset.away.name);
    setColor(homeSwatch, preset.home.color);
    setColor(awaySwatch, preset.away.color);
    setText(homeLevel, DIFFICULTY_LABELS[state.difficulty.home]);
    setText(awayLevel, DIFFICULTY_LABELS[state.difficulty.away]);
    setText(score, formatScore(state.score, viewSide));
    setText(clock, formatClock(state.ticksRemaining));
    const goal = state.phase === 'goal' && state.lastScoringTeam !== null;
    hud.classList.toggle('is-goal', goal);
    setText(
      announce,
      goal ? `Goal — ${preset[state.lastScoringTeam!].name}. ${formatScore(state.score, viewSide)}` : '',
    );
  }

  function renderKeeper(screen: Screen, state: Readonly<MatchState> | null) {
    const hold = screen === 'match' && mode !== 'spectate' && state ? keeperHoldView(state, viewSide ?? 'home') : null;
    setHidden(keeperHint, hold === null);
    // The hint stands in for the legend while it shows (same box, nothing moves): hide the controls row.
    legend.classList.toggle('is-keeper', hold !== null);
    if (!hold) return;
    setText(keeperTime, `${hold.seconds} s`);
    const fraction = String(Math.round(hold.fraction * 1000) / 1000);
    if (keeperBar.style.getPropertyValue('--fraction') !== fraction) keeperBar.style.setProperty('--fraction', fraction);
  }

  function renderResult(state: Readonly<MatchState> | null) {
    if (!state) {
      setText(headline, 'Full time');
      setText(resultScore, '–');
      setText(resultHome, '');
      setText(resultAway, '');
      return;
    }
    setText(headline, resultHeadline(state.score, mode, state.preset, viewSide ?? 'home'));
    setText(resultScore, formatScore(state.score));
    setText(statHomeHead, state.preset.home.name);
    setText(statAwayHead, state.preset.away.name);
    matchStatRows(state).forEach((row, i) => {
      setText(statCells[i]!.home, row.home);
      setText(statCells[i]!.away, row.away);
    });
    setText(resultHome, state.preset.home.name);
    setText(resultAway, state.preset.away.name);
    setColor(resultHome, state.preset.home.color);
    setColor(resultAway, state.preset.away.color);
  }

  return {
    render(screen: Screen, state: Readonly<MatchState> | null, context?: ScreenContext): void {
      if (destroyed) return;
      const entering = screen !== currentScreen;
      currentScreen = screen;
      if (entering && screen === 'result') resultEnteredAt = Date.now();
      if (screen !== 'landing' && howTo.isOpen) howTo.close();
      root.dataset.activeScreen = screen;
      renderMode(context);
      shown = state ? state.difficulty : shown;
      // Adopt the driver's level only on entering landing so a user pick is never overridden.
      if (entering && screen === 'landing' && context) pick(context.difficulty);

      setHidden(hud, screen === 'landing');
      renderHud(state);
      renderKeeper(screen, state);
      if (screen === 'result') renderResult(state);

      for (const [name, entry] of Object.entries(panels)) {
        setHidden(entry.panel, name !== screen);
      }

      if (!entering) return;
      const target = panels[screen]?.focus();
      if (target) {
        target.focus({ preventScroll: true });
      } else if (document.activeElement instanceof HTMLElement && root.contains(document.activeElement)) {
        document.activeElement.blur();
      }
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      levels.removeEventListener('change', onPick);
      startButton.removeEventListener('click', onStart);
      againButton.removeEventListener('click', onAgain);
      onlineButton.removeEventListener('click', onOnline);
      howToButton.removeEventListener('click', onHowTo);
      howTo.destroy();
      landingSound?.destroy();
      pauseSound?.destroy();
      watchButton.removeEventListener('click', onWatch);
      watchAgainButton.removeEventListener('click', onWatchAgainGuarded);
      resumeButton.removeEventListener('click', onResume);
      restartButton.removeEventListener('click', onRestart);
      pauseSetupButton.removeEventListener('click', onSetup);
      resultSetupButton.removeEventListener('click', onResultSetup);
      root.removeEventListener('keydown', onNavKey);
      root.remove();
    },
  };
}
