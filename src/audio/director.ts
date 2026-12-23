// Audio director: turns what is on screen (scene, match state, tick-tagged MatchEvents) into sound cues.
// Pure and presentation only: it reads the state, never writes it, and talks to an AudioOut port, so it is
// unit-tested without Web Audio. Determinism is untouched: nothing here runs on the simulation step path.
//
// Online, ConfirmedAudio delivers corrected snapshots in order, including intermediate ball states.

import { eventsBetween } from '../game/match';
import { COURT, TICKS_PER_SECOND } from '../game/config';
import type { MatchEvent, MatchState, Team } from '../game/types';

export const CUE_IDS = [
  'pass',
  'shot',
  'clearance',
  'receive',
  'keeperCatch',
  'check',
  'bounce',
  'goalHorn',
  'cheer',
  'groan',
  'whistleKickoff',
  'whistleFullTime',
  'tick10',
  'staminaLow',
  'click',
  'ready',
  'countBeep',
  'countGo',
  'win',
  'lose',
  'draw',
] as const;
export type CueId = (typeof CUE_IDS)[number];

export type CueOptions = {
  /** A distinct event on the settled online timeline, already de-duplicated by tick. */
  confirmed?: boolean;
  /** Seconds from now. */
  delay?: number;
  /** -1 (left) .. 1 (right). */
  pan?: number;
  /** Extra linear gain. */
  gain?: number;
  /** 0..1 how hard (wall hits: from the ball's speed). Recipes use it for level and brightness. */
  intensity?: number;
};

export type Motif = 'kickoff' | 'goal' | 'countdown';
export type MusicTrack = 'menu' | 'match' | null;

/** What the director drives. The Web Audio engine implements it; tests record calls. */
export interface AudioOut {
  cue(id: CueId, options?: CueOptions): void;
  /** Desired music; called every update, the engine only acts on changes. */
  music(track: MusicTrack, intense: boolean): void;
  /** Crowd ambience bed level 0..1 (0 = off); called every update. */
  crowd(level: number): void;
}

export type AudioScene = 'menu' | 'lobby' | 'match' | 'paused' | 'reconnecting' | 'result';

export type AudioView = {
  scene: AudioScene;
  /** The match on screen (match, paused, result). */
  state?: Readonly<MatchState> | null;
  /** Whose ears: the local human's seat, or null when spectating (cheer for everyone). */
  localSide?: Team | null;
  /** Spectate speed multiplier (1 in play and online). Small cues are skipped above 2x. */
  speed?: number;
  /** Online only: ticks up to this one are final. Omit offline (every tick is final). */
  confirmedTick?: number;
  /** Establish the current scene without replaying past events after a reconnect. */
  discontinuity?: boolean;
  /** Lobby/rematch 3-2-1 number on screen, else null. */
  countdown?: number | null;
  /** The other player is ready (lobby) or asked for a rematch (result). */
  peerReady?: boolean;
};

/** Maximum age of a fresh presentation event, in ticks. */
export const SMALL_CUE_MAX_LAG_TICKS = 12;
/** Bound the event scan across sparse offline updates. */
const RESCAN_TICKS = 30;
/** Stamina at or below this plays the exhausted cue; it re-arms once stamina recovers past the second value. */
export const STAMINA_LOW = 0.05;
export const STAMINA_REARM = 0.25;
/** Free-ball speed (px per tick) below which a direction flip is not a bounce. */
const BOUNCE_MIN_SPEED = 2;
/** The last-10-seconds intensity window. */
export const FINAL_SECONDS = 10;
/** Delay between the full-time whistle and the result jingle. */
const JINGLE_DELAY_S = 1.4;

const BIG: ReadonlySet<MatchEvent['type']> = new Set(['goal', 'kickoff', 'fullTime']);

type Tracked = {
  /** The match's seed: its identity. Online, every rollback swaps in a fresh clone of the state object. */
  seed: number;
  /** Highest tick whose big cues were handled. */
  bigTick: number;
  /** Highest tick scanned for small cues. */
  smallTick: number;
  played: Map<string, number>;
  kickoffDone: boolean;
  countdownDone: boolean;
  lastSecond: number | null;
  staminaArmed: boolean;
  ball: { vx: number; vy: number; free: boolean; tick: number; carrier: number | null } | null;
  fullTimeTick: number | null;
};

export class AudioDirector {
  private match: Tracked | null = null;
  private scene: AudioScene | null = null;
  private lastCountdown: number | null = null;
  private peerReady = false;
  private resultJinglePlayed = false;

  constructor(
    private readonly out: AudioOut,
    private readonly motif?: (id: Motif | null, confirmedTick?: number) => void,
  ) {}

  /** Call once per frame (or per tick) with what is on screen. Idempotent for an unchanged view. */
  update(view: AudioView): void {
    const state = view.state ?? null;
    if (state && view.confirmedTick !== undefined && state.tick > view.confirmedTick) return;
    let phrase: Motif | null = null;
    const sceneChanged = view.scene !== this.scene;

    if (state && (view.scene === 'match' || view.scene === 'paused' || view.scene === 'result')) {
      this.track(state);
      if (view.discontinuity) {
        const m = this.match!;
        m.bigTick = m.smallTick = state.tick;
        // At tick zero the opening whistle and music are still ahead of us.
        if (state.tick > 0) m.kickoffDone = true;
        m.countdownDone = state.ticksRemaining <= FINAL_SECONDS * TICKS_PER_SECOND;
        m.lastSecond = null;
        m.ball = null;
        this.motif?.(null);
      } else phrase = this.matchCues(view, state);
    } else if (view.scene === 'menu' || view.scene === 'lobby') {
      this.match = null;
    }

    if (sceneChanged) {
      if (view.scene !== 'result') this.resultJinglePlayed = false;
      if (view.scene !== 'lobby') this.lastCountdown = null;
    }
    this.scene = view.scene;

    this.lobbyCues(view);
    if (view.scene === 'result' && state && !this.resultJinglePlayed) {
      this.resultJinglePlayed = true;
      const side = view.localSide ?? null;
      const { home, away } = state.score;
      // Spectating there is no "you": a decisive result gets the win fanfare.
      const id: CueId = home === away ? 'draw' : side === null || (side === 'home' ? home > away : away > home) ? 'win' : 'lose';
      this.out.cue(id, { delay: JINGLE_DELAY_S });
    }

    // Music and crowd bed follow the scene.
    const finalStretch =
      !!state && view.scene === 'match' && state.phase !== 'finished' && state.ticksRemaining <= FINAL_SECONDS * TICKS_PER_SECOND;
    // During play music comes from events. Other scenes use the menu loop.
    const track: MusicTrack = view.scene === 'match' ? 'match' : 'menu';
    this.out.music(track, finalStretch);
    // Select the track before sending an opening event. Never carry a phrase into full time.
    if (phrase && view.scene === 'match' && state && state.phase !== 'finished') {
      this.motif?.(phrase, view.confirmedTick === undefined ? undefined : state.tick);
    }
    const bed =
      view.scene === 'match' && state && state.phase !== 'finished'
        ? finalStretch || state.phase === 'goal'
          ? 0.85
          : 0.55
        : 0;
    this.out.crowd(bed);
  }

  /** Forget the match (teardown or leaving online). */
  reset(): void {
    this.motif?.(null);
    this.match = null;
    this.scene = null;
    this.lastCountdown = null;
    this.peerReady = false;
    this.resultJinglePlayed = false;
  }

  private track(state: Readonly<MatchState>): void {
    const m = this.match;
    // A new match: another seed (Play Again, Watch Again and online rematches all draw a new one), or the clock went
    // far back. NOT object identity: online, MatchSim.load() replaces the state with a clone on every rollback, and
    // treating that as a new match would replay small cues and skip unconfirmed big ones.
    if (!m || m.seed !== state.seed || state.tick + RESCAN_TICKS * 4 < m.smallTick) {
      this.motif?.(null);
      this.match = {
        seed: state.seed,
        bigTick: Math.max(-1, state.tick - 1),
        smallTick: Math.max(-1, state.tick - 1),
        played: new Map(),
        kickoffDone: false,
        countdownDone: state.ticksRemaining <= FINAL_SECONDS * TICKS_PER_SECOND,
        lastSecond: null,
        staminaArmed: true,
        ball: null,
        fullTimeTick: null,
      };
    }
  }

  private matchCues(view: AudioView, state: Readonly<MatchState>): Motif | null {
    let phrase: Motif | null = null;
    const m = this.match!;
    const online = view.confirmedTick !== undefined;
    const final = online ? Math.min(view.confirmedTick!, state.tick) : state.tick;
    const fast = (view.speed ?? 1) > 2;
    const local = view.localSide ?? null;
    const live = view.scene === 'match';

    // Opening whistle: the simulation only emits `kickoff` after goals, so the first one is ours.
    if (!m.kickoffDone && live && final >= 1 && state.phase === 'playing') {
      m.kickoffDone = true;
      if (state.tick <= TICKS_PER_SECOND) {
        this.out.cue('whistleKickoff');
        phrase = 'kickoff';
      }
    }

    // Big cues: final ticks only, each once.
    if (final > m.bigTick) {
      for (const e of eventsBetween(state, m.bigTick, final)) {
        if (!BIG.has(e.type)) continue;
        if (!this.once(m, `${e.type}:${e.tick}`, e.tick)) continue;
        this.bigCue(e, local, m);
        if (e.type === 'goal' || e.type === 'kickoff') phrase = e.type;
      }
      m.bigTick = final;
    }

    // A synced goal or kickoff takes precedence over a countdown crossing on the same frame.
    if (!m.countdownDone && state.ticksRemaining <= FINAL_SECONDS * TICKS_PER_SECOND) {
      m.countdownDone = true;
      if (live && state.phase === 'playing' && state.ticksRemaining > (FINAL_SECONDS - 1) * TICKS_PER_SECOND) {
        phrase ??= 'countdown';
      }
    }

    // Small cues: distinct events, de-duplicated; skipped at high spectate speed and while paused.
    if (live && !fast) {
      const from = Math.max(m.smallTick, state.tick - RESCAN_TICKS, -1);
      for (const e of eventsBetween(state, from, state.tick)) {
        if (BIG.has(e.type)) continue;
        if (e.tick < state.tick - SMALL_CUE_MAX_LAG_TICKS) continue;
        const key = `${e.type}:${e.tick}:${e.athleteId ?? -1}`;
        if (m.played.has(key)) continue;
        m.played.set(key, e.tick);
        this.smallCue(e, online);
      }
      this.derivedCues(state, local, m, online);
    }
    m.smallTick = Math.max(m.smallTick, state.tick);
    // Keep the de-dupe memory bounded.
    if (m.played.size > 256) for (const [k, t] of m.played) if (t < state.tick - 240) m.played.delete(k);
    return phrase;
  }

  private once(m: Tracked, key: string, tick: number): boolean {
    if (m.played.has(key)) return false;
    m.played.set(key, tick);
    return true;
  }

  private bigCue(e: MatchEvent, local: Team | null, m: Tracked): void {
    if (e.type === 'goal') {
      this.out.cue('goalHorn');
      const ours = local === null || e.team === local;
      this.out.cue(ours ? 'cheer' : 'groan', { delay: 0.15 });
    } else if (e.type === 'kickoff') {
      this.out.cue('whistleKickoff');
    } else if (e.type === 'fullTime') {
      this.motif?.(null);
      m.fullTimeTick = e.tick;
      this.out.cue('whistleFullTime');
    }
  }

  private smallCue(e: MatchEvent, confirmed: boolean): void {
    const pan = panOf(e.x);
    if (e.type === 'pass') this.out.cue('pass', { pan, confirmed });
    else if (e.type === 'shot') this.out.cue(e.clearance ? 'clearance' : 'shot', { pan, confirmed });
    else if (e.type === 'check') this.out.cue('check', { pan, confirmed });
    else if (e.type === 'receive') this.out.cue('receive', { pan, confirmed });
  }

  /** Cues the simulation has no event for, derived from consecutive states. */
  private derivedCues(state: Readonly<MatchState>, local: Team | null, m: Tracked, confirmed: boolean): void {
    // Ball bounce: a free ball reversing direction on an axis at speed.
    const b = state.ball;
    const free = b.carrierId === null;
    const prev = m.ball;
    if (prev && free && prev.free && state.tick > prev.tick && state.tick - prev.tick <= 6 && state.phase === 'playing') {
      const flipX = Math.sign(b.velocity.x) !== Math.sign(prev.vx) && Math.abs(prev.vx) > BOUNCE_MIN_SPEED && Math.abs(b.velocity.x) > 0.5;
      const flipY = Math.sign(b.velocity.y) !== Math.sign(prev.vy) && Math.abs(prev.vy) > BOUNCE_MIN_SPEED && Math.abs(b.velocity.y) > 0.5;
      if ((flipX || flipY) && this.once(m, `bounce:${state.tick}`, state.tick)) {
        this.out.cue('bounce', { confirmed, pan: panOf(b.position.x), intensity: bounceIntensity(Math.hypot(prev.vx, prev.vy)) });
      }
    }
    // Keeper catch: a keeper takes the ball (a save or a collected loose ball; a pass to the keeper is a receive).
    if (prev && b.carrierId !== null && b.carrierId !== prev.carrier && state.tick > prev.tick) {
      const k = state.athletes.find((a) => a.id === b.carrierId);
      const passed = state.events.some((e) => e.type === 'receive' && e.athleteId === b.carrierId && e.tick > state.tick - 8);
      if (k?.role === 'keeper' && !passed && this.once(m, `keeperCatch:${state.tick}`, state.tick)) {
        this.out.cue('keeperCatch', { confirmed, pan: panOf(b.position.x) });
      }
    }
    m.ball = { vx: b.velocity.x, vy: b.velocity.y, free, tick: state.tick, carrier: b.carrierId };

    // Last 10 seconds: a tick on every whole second.
    if (state.phase === 'playing' && state.ticksRemaining > 0) {
      const sec = Math.ceil(state.ticksRemaining / TICKS_PER_SECOND);
      if (sec <= FINAL_SECONDS && m.lastSecond !== null && sec < m.lastSecond) this.out.cue('tick10');
      m.lastSecond = sec;
    }

    // Exhausted sprint (the local controlled athlete only).
    if (local) {
      const id = state.controlledId[local];
      const me = id === null || id === undefined ? undefined : state.athletes.find((a) => a.id === id);
      if (me) {
        if (m.staminaArmed && me.stamina <= STAMINA_LOW) {
          m.staminaArmed = false;
          this.out.cue('staminaLow');
        } else if (!m.staminaArmed && me.stamina >= STAMINA_REARM) {
          m.staminaArmed = true;
        }
      }
    }
  }

  private lobbyCues(view: AudioView): void {
    const n = view.scene === 'lobby' || view.scene === 'result' ? view.countdown ?? null : null;
    if (n !== null && n !== this.lastCountdown) this.out.cue(n <= 1 ? 'countGo' : 'countBeep');
    this.lastCountdown = n;
    const peer = !!view.peerReady && (view.scene === 'lobby' || view.scene === 'result');
    if (peer && !this.peerReady) this.out.cue('ready');
    this.peerReady = peer;
  }
}

/** Ball speed (px per tick; a pass leaves at 9, a shot at 14) to a wall-hit intensity: soft, medium, hard. */
export function bounceIntensity(speed: number): number {
  return Math.max(0.15, Math.min(1, (speed - 2) / 10));
}

/** Court x to a gentle stereo position. */
export function panOf(x: number): number {
  const p = (x / COURT.width) * 2 - 1;
  return Math.max(-0.4, Math.min(0.4, p * 0.4));
}
