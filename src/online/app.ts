// Play Online runtime (lead): mounts the court, the normal match HUD and the online screens into one
// container inside the app host, drives the match from a Web Worker timer (not requestAnimationFrame, so
// a background tab keeps ticking and heartbeating) and renders from rAF. Returns a teardown function.

import { ConfirmedAudio } from './confirmed-audio';
import { mountInput } from '../input';
import { MatchSim, matchSimVersion } from '../net/match-sim';
import { TICK_MS } from '../net/protocol';
import { WebSocketTransport } from '../net/ws-transport';
import type { RenderFrame, ScreenActions, Team } from '../game/types';
import type { AudioView } from '../audio/director';
import { lobbyModel } from '../ui/lobby';
import { mountCourt } from '../ui/court';
import { mountScreens } from '../ui/screens';
import { relayUrl } from './relay-config';
import { OnlineSession } from './session';
import type { OnlineUi } from './types';
import type { OnlineActions } from './types';

export type OnlineAppOptions = {
  /** Landing screen is shown again after this. */
  exit(): void;
  /** Open straight into joining this code (?join=CODE). */
  joinCode?: string;
  /** The online screens (worker C: src/ui/online.ts mountOnline). */
  mountUi(host: HTMLElement, actions: OnlineActions): OnlineUi;
  /** Sound (presentation only), pushed from the worker tick so a background tab still hears the kickoff. */
  audio?: { update(view: AudioView): void };
};

const NOOP_SCREEN_ACTIONS: ScreenActions = { start() {}, resume() {}, watch() {}, restart() {}, setup() {} };

export function mountOnlineApp(host: HTMLElement, opts: OnlineAppOptions): () => void {
  const doc = host.ownerDocument;
  const win = doc.defaultView ?? window;
  const root = doc.createElement('div');
  root.className = 'arena-online-root';
  Object.assign(root.style, { position: 'absolute', inset: '0' });
  host.append(root);

  const court = mountCourt(root);
  const hud = mountScreens(root, NOOP_SCREEN_ACTIONS);
  const input = mountInput(win, { clearOnBlur: false });
  input.setPlaying(false);
  // Keys are cleared only when the document REALLY lost focus (panels fire spurious blur events).
  const onBlur = (): void => void win.setTimeout(() => !doc.hasFocus() && input.clear(), 150);
  win.addEventListener('blur', onBlur);

  const t0 = performance.now();
  const base = new URL('.', win.location.href).href;
  const session = new OnlineSession({
    now: () => performance.now() - t0,
    relayUrl: relayUrl(),
    makeTransport: (url) => new WebSocketTransport(url),
    probe: async (url) => {
      try {
        return (await fetch(url, { signal: AbortSignal.timeout(3000) })).status;
      } catch {
        return null;
      }
    },
    storage: win.localStorage,
    inviteBase: base,
    random: () => win.crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32,
    simVersion: matchSimVersion(),
    createSim: (p) => new MatchSim(p),
    sampleInput: () => {
      // Exhaustion or a change of controlled athlete ends a latched sprint (src/input.ts).
      const st = session.sim?.state;
      const side = session.localSide;
      const me = st && side ? st.athletes.find((a) => a.id === st.controlledId[side]) : undefined;
      if (me) input.noteControlled(me.id, me.stamina);
      return input.sample();
    },
    setPlaying: (on) => input.setPlaying(on),
    hasFocus: () => doc.hasFocus(),
    exit: () => opts.exit(),
    // DEV MODE: the host's 'match'-scope dev settings from the DEV panel (removed from production builds).
    ...(__DEV_MODE__ ? { devParams: () => win.__arenaDev?.matchParams() } : {}),
  });
  const ui = opts.mountUi(root, session.actions);
  // Dev-only read access for scripted browser checks; stripped from production builds.
  // DEV MODE builds (dev server, staging) also need it: the DEV menu's net stats and badge read it.
  if (import.meta.env.DEV || __DEV_MODE__) (win as unknown as { __online?: OnlineSession }).__online = session;
  session.open(opts.joinCode);

  // Click anywhere gives the page keyboard focus (needed before the first key press).
  const takeFocus = (): void => {
    win.focus();
  };
  win.addEventListener('pointerdown', takeFocus);

  const audio = new ConfirmedAudio((view) => opts.audio?.update(view));
  const audioView = (): AudioView => {
    const v = session.view();
    const sim = session.sim;
    const side = session.localSide;
    const confirmedTick = session.client?.rb?.authoritative ?? 0;
    // Rebinding drops the simulation until the resumed start. Even a joined
    // acknowledgement can look like a lobby for a frame during that interval.
    if (!sim && session.client?.params && (v.kind === 'lobby' || (v.kind === 'problem' && v.problem.kind === 'reconnecting'))) {
      return { scene: 'reconnecting' };
    }
    if (sim && (v.kind === 'match' || (v.kind === 'problem' && v.problem.kind === 'peer-gone'))) {
      return { scene: 'match', state: sim.state, localSide: side, confirmedTick };
    }
    if (sim && v.kind === 'result') {
      return { scene: 'result', state: sim.state, localSide: side, confirmedTick, peerReady: v.result.rematch === 'opponent-ready' };
    }
    if (v.kind === 'lobby') {
      const peer: Team | null = side === 'home' ? 'away' : side === 'away' ? 'home' : null;
      const seat = peer ? v.input.lobby?.seats[peer] : undefined;
      return { scene: 'lobby', countdown: lobbyModel(v.input).countdown, peerReady: !!(seat?.present && seat.ready) };
    }
    return { scene: 'menu' };
  };
  let lastAudioAt = 0;

  // Fixed 60 Hz stepping from a worker timer.
  let acc = 0;
  let last = performance.now();
  const drive = (): void => {
    const t = performance.now();
    acc += Math.min(t - last, 250);
    last = t;
    session.pump();
    let n = 0;
    while (acc >= TICK_MS && n < 20) {
      acc -= TICK_MS;
      session.step();
      n++;
    }
    if (acc > TICK_MS * 20) acc = 0;
    if (opts.audio && (n > 0 || t - lastAudioAt > 50)) {
      lastAudioAt = t;
      audio.update(audioView(), session.client?.rb);
    }
  };
  const ticker = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 8);'], { type: 'text/javascript' })));
  ticker.onmessage = drive;

  let raf = 0;
  const render = (): void => {
    session.observe();
    const sim = session.sim;
    const side = session.localSide;
    if (sim && session.client?.rb) {
      const state = sim.state;
      const frame: RenderFrame = {
        alpha: 0,
        prev: { athletes: new Map(state.athletes.map((a) => [a.id, { ...a.position }])), ball: { ...state.ball.position } },
        smoothing: { carriedBall: true, athleteBlendTicks: 6 },
        ...(side ? { localSide: side } : {}),
      };
      court.render(state, frame);
      hud.render('match', state, { mode: 'play', speed: 1, difficulty: state.difficulty.home, online: true, ...(side === 'away' ? { viewSide: 'away' as const } : {}) });
    }
    ui.setView(session.view());
    raf = win.requestAnimationFrame(render);
  };
  raf = win.requestAnimationFrame(render);

  return () => {
    win.cancelAnimationFrame(raf);
    ticker.terminate();
    win.removeEventListener('blur', onBlur);
    win.removeEventListener('pointerdown', takeFocus);
    session.destroy();
    ui.destroy();
    hud.destroy();
    court.destroy();
    input.destroy();
    root.remove();
  };
}
