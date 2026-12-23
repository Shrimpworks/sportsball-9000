// Event instrumentation for strategy analysis (Worker D). Read-only: observes MatchState
// before and after each fixed step of an AI-vs-AI match (same loop as runMatch) and derives
// passes, clearances, shots, checks, turnovers, counters and possession spells.

import { buildCpuIntents } from '../game/ai';
import { CENTER, COURT, GOAL_LINE_X, MATCH_TICKS, TICKS_PER_SECOND } from '../game/config';
import { createMatch, stepMatch } from '../game/match';
import type { Difficulty, Intent, MatchSetup, MatchState, Team, Vec } from '../game/types';

const IDLE: Intent = { move: { x: 0, y: 0 } };
const other = (t: Team): Team => (t === 'home' ? 'away' : 'home');
const dist = (a: Vec, b: Vec): number => Math.hypot(a.x - b.x, a.y - b.y);

/** Analysis geometry and windows (logical units, ticks). */
export const ZONES = {
  /** Own box: within this depth of the own goal line... */
  boxDepth: 150,
  /** ...and this far above or below the goal center. */
  boxHalfHeight: 160,
  /** Defensive third: depth from the own goal line. */
  defThird: COURT.width / 3,
  half: COURT.width / 2,
  attThird: (2 * COURT.width) / 3,
  /** Follow-up window after a turnover or clearance (5 s). */
  followTicks: 5 * TICKS_PER_SECOND,
  /** Counter: possession won in own half, shot within this many ticks without losing it (8 s). */
  counterTicks: 8 * TICKS_PER_SECOND,
  /** "Lost soon after a pass": the passing team lost possession within this many ticks (2 s). */
  retainTicks: 2 * TICKS_PER_SECOND,
  /** Build-out strip gate: a completed own-half pass whose receiver is checked within this many ticks. */
  stripTicks: 30,
  /** Carries shorter than this path length are ignored for straightness. */
  minCarryPath: 30,
  /** A receiver checked within this many ticks of receiving counts as "checked after receive". */
  receiveCheckTicks: TICKS_PER_SECOND,
  /** Counter path sampling for direction changes. */
  headingSample: 10,
  headingChangeRad: Math.PI / 6,
} as const;

/** Distance from `team`'s own goal line. */
export const depthOf = (team: Team, x: number): number => (team === 'home' ? x : COURT.width - x);
export type Zone = 'box' | 'defThird' | 'midfield' | 'attThird';
export function zoneOf(team: Team, p: Vec): Zone {
  const d = depthOf(team, p.x);
  if (d <= ZONES.boxDepth && Math.abs(p.y - CENTER.y) <= ZONES.boxHalfHeight) return 'box';
  if (d <= ZONES.defThird) return 'defThird';
  if (d < ZONES.attThird) return 'midfield';
  return 'attThird';
}
/** Court lane by absolute y: top / center / bottom thirds. */
export type Lane = 'top' | 'center' | 'bottom';
export const laneOf = (y: number): Lane => (y < COURT.height / 3 ? 'top' : y < (2 * COURT.height) / 3 ? 'center' : 'bottom');

export type PassEv = {
  team: Team;
  passerRole: 'field' | 'keeper';
  zone: Zone;
  /** Passer depth from own goal line at release. */
  depth: number;
  /** Passer to intended receiver at release. */
  targetDist: number;
  /** Receiver depth gain (positive = forward). */
  gain: number;
  oppToPasser: number;
  oppToReceiver: number;
  /** Nearest opponent to the collector when the ball is collected (NaN if never collected). */
  oppToReceiverArrival: number;
  outcome: 'complete' | 'teammate' | 'intercepted' | 'none';
  /** Intended receiver was checked off the ball within receiveCheckTicks of receiving. */
  checkedAfterReceive: boolean;
  /** Intended receiver was checked within stripTicks of receiving. */
  strip30: boolean;
  /** Receiver depth from its own goal line at the catch (NaN if not completed). */
  catchDepth: number;
  /** Passing team lost possession within retainTicks of the release. */
  lostSoon: boolean;
  /** Intended receiver was the passer's nearest outfield teammate at release. */
  nearestMate: boolean;
  /** Opponent shot within followTicks of the release. */
  oppShot: boolean;
};

export type ClearEv = {
  team: Team;
  collector: 'own' | 'opp' | 'none';
  /** Collection depth from the clearing team's goal line (NaN if none). */
  collectDepth: number;
  ticksToCollect: number;
  oppShot: boolean;
  oppGoal: boolean;
};

export type TurnCause =
  | 'pass intercepted'
  | 'checked after receiving'
  | 'checked while carrying'
  | 'clearance lost'
  | 'shot lost'
  | 'loose-ball fight';

export type TurnEv = {
  loser: Team;
  cause: TurnCause;
  /** Zone where the loser last had control, relative to the loser. */
  zone: Zone;
  gainerShot: boolean;
  gainerGoal: boolean;
};

export type ShotEv = {
  team: Team;
  dist: number;
  /** Angle off the goal's center axis, degrees. */
  angle: number;
  lane: Lane;
  outcome: 'goal' | 'keeper' | 'opp field' | 'own' | 'none';
  counter: boolean;
};

export type CounterEv = {
  team: Team;
  ticks: number;
  straight: number;
  pathLen: number;
  /** pathLen / straight; 1 = perfectly straight. */
  ratio: number;
  maxLateral: number;
  directionChanges: number;
  passes: number;
  carriers: number;
  /** Lane where the ball entered the attacking third (or the shot lane if it started there). */
  lane: Lane;
  shotDist: number;
  shotAngle: number;
  goal: boolean;
  /** At the shot: outfield teammates within 200 units of the shooter. */
  support: number;
  /** At the shot: opponents (incl. keeper) inside the triangle shooter-posts. */
  blockers: number;
  /** Std dev of the attacking team's outfield y at the counter's midpoint. */
  spreadY: number;
};

export type SpellEv = {
  team: Team;
  ticks: number;
  reachedMid: boolean;
  reachedAtt: boolean;
  /** Court lane where the ball first entered the attacking third (null if it never did). */
  entryLane: Lane | null;
  shot: boolean;
  end: 'turnover' | 'goal' | 'clock' | 'kickoff';
};

export type ScoreStateCounts = Record<'leading' | 'level' | 'trailing', { ticks: number; passes: number }>;

export type MatchEvents = {
  presetId: string;
  level: Difficulty;
  seed: number;
  score: Record<Team, number>;
  stats: MatchState['stats'];
  playingTicks: number;
  checkAttempts: Record<Team, number>;
  passes: PassEv[];
  clearances: ClearEv[];
  turnovers: TurnEv[];
  shots: ShotEv[];
  counters: CounterEv[];
  spells: SpellEv[];
  carryTicks: number[];
  /** Per carry run (path >= minCarryPath): displacement / path length. */
  carryStraightness: number[];
  /** Carrier velocity cosine to the opposing goal center, summed over carry ticks in the opponent half. */
  beeline: { sum: number; n: number };
  scoreState: Record<Team, ScoreStateCounts>;
};

type Release =
  | { kind: 'pass'; ev: PassEv; tick: number; receiverId: number | null; team: Team }
  | { kind: 'clear'; ev: ClearEv; tick: number; team: Team }
  | { kind: 'shot'; ev: ShotEv; tick: number; team: Team };

function nearestOpp(state: Readonly<MatchState>, team: Team, p: Vec): number {
  let best = Infinity;
  for (const a of state.athletes) if (a.team !== team) best = Math.min(best, dist(a.position, p));
  return best;
}

const goalCenter = (attacking: Team): Vec => ({ x: GOAL_LINE_X[attacking], y: CENTER.y });

function shotGeometry(team: Team, p: Vec): { dist: number; angle: number } {
  const g = goalCenter(team);
  const dx = Math.abs(g.x - p.x);
  return { dist: dist(p, g), angle: (Math.atan2(Math.abs(p.y - g.y), Math.max(dx, 1e-9)) * 180) / Math.PI };
}

/** Point in triangle (shooter, two posts). */
function inShotTriangle(team: Team, shooter: Vec, p: Vec): boolean {
  const gx = GOAL_LINE_X[team];
  const a = shooter;
  const b = { x: gx, y: CENTER.y - COURT.goalMouth / 2 };
  const c = { x: gx, y: CENTER.y + COURT.goalMouth / 2 };
  const s = (p1: Vec, p2: Vec, p3: Vec) => (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
  const d1 = s(p, a, b);
  const d2 = s(p, b, c);
  const d3 = s(p, c, a);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

/** Run one mirror-or-not AI-vs-AI match and extract events. Deterministic. */
export function analyzeMatch(setup: MatchSetup): MatchEvents {
  const state = createMatch(setup.preset, { difficulty: setup.difficulty, seed: setup.seed });
  const ev: MatchEvents = {
    presetId: setup.preset.id,
    level: setup.difficulty.home,
    seed: setup.seed,
    score: { home: 0, away: 0 },
    stats: state.stats,
    playingTicks: 0,
    checkAttempts: { home: 0, away: 0 },
    passes: [],
    clearances: [],
    turnovers: [],
    shots: [],
    counters: [],
    spells: [],
    carryTicks: [],
    carryStraightness: [],
    beeline: { sum: 0, n: 0 },
    scoreState: {
      home: { leading: { ticks: 0, passes: 0 }, level: { ticks: 0, passes: 0 }, trailing: { ticks: 0, passes: 0 } },
      away: { leading: { ticks: 0, passes: 0 }, level: { ticks: 0, passes: 0 }, trailing: { ticks: 0, passes: 0 } },
    },
  };
  const byId = (id: number | null) => (id === null ? null : state.athletes.find((a) => a.id === id) ?? null);

  let tick = 0;
  let poss: Team | null = null;
  let spell: (SpellEv & { start: number }) | null = null;
  let release: Release | null = null;
  const lastLoss: Record<Team, { cause: TurnCause; pos: Vec } | null> = { home: null, away: null };
  const lastReceive = new Map<number, number>();
  const passWatch: { ev: PassEv; receiverId: number; tick: number; team: Team }[] = [];
  const retainWatch: { ev: PassEv; team: Team; tick: number }[] = [];
  const oppShotWatch: { ev: PassEv; team: Team; tick: number }[] = [];
  const turnWatch: { ev: TurnEv; tick: number }[] = [];
  const clearWatch: { ev: ClearEv; team: Team; tick: number }[] = [];
  let counter: {
    team: Team;
    start: number;
    winPos: Vec;
    path: Vec[];
    passes: number;
    carriers: Set<number>;
    entryLane: Lane | null;
    mid: number[] | null;
  } | null = null;
  let carryStart: { id: number; tick: number; from: Vec; last: Vec; path: number } | null = null;
  const endCarry = () => {
    if (!carryStart) return;
    ev.carryTicks.push(tick - carryStart.tick);
    if (carryStart.path >= ZONES.minCarryPath) ev.carryStraightness.push(dist(carryStart.from, carryStart.last) / carryStart.path);
    carryStart = null;
  };
  const counterShots: [CounterEv, ShotEv][] = [];

  const closeSpell = (end: SpellEv['end']) => {
    if (spell) {
      const { start, ...rest } = spell;
      ev.spells.push({ ...rest, ticks: tick - start, end });
      spell = null;
    }
  };

  while (state.phase !== 'finished' && tick < MATCH_TICKS * 4) {
    const wasPlaying = state.phase === 'playing';
    const prevPhase = state.phase;
    const before = {
      carrier: byId(state.ball.carrierId),
      carrierPos: byId(state.ball.carrierId) ? { ...byId(state.ball.carrierId)!.position } : null,
      ball: { ...state.ball.position },
      score: { ...state.score },
      shots: { home: state.stats.home.shots, away: state.stats.away.shots },
      passes: { home: state.stats.home.passes, away: state.stats.away.passes },
      checks: { home: state.stats.home.checks, away: state.stats.away.checks },
      pos: new Map(state.athletes.map((a) => [a.id, { ...a.position }] as const)),
    };
    const intents = buildCpuIntents(state, { controlHome: true });
    if (wasPlaying) {
      for (const [id, it] of intents) {
        const a = byId(id);
        if (a && it.action === 'shootOrCheck' && state.ball.carrierId !== id && a.recoveryTicks === 0) ev.checkAttempts[a.team] += 1;
      }
    }
    stepMatch(state, intents.get(state.controlledId.home ?? -1) ?? IDLE, intents);
    tick += 1;

    if (prevPhase === 'goal' && state.phase === 'playing') {
      // Kickoff: possession resets.
      poss = null;
      release = null;
      counter = null;
      lastLoss.home = lastLoss.away = null;
    }
    if (!wasPlaying) continue;
    ev.playingTicks += 1;

    for (const t of ['home', 'away'] as const) {
      const diff = before.score[t] - before.score[other(t)];
      const st = diff > 0 ? 'leading' : diff < 0 ? 'trailing' : 'level';
      ev.scoreState[t][st].ticks += 1;
      if (state.stats[t].passes > before.passes[t]) ev.scoreState[t][st].passes += 1;
    }

    // ---- Releases (by the start-of-tick carrier) ----
    const b = before.carrier;
    const bPos = before.carrierPos;
    if (b && bPos) {
      const t = b.team;
      if (state.stats[t].passes > before.passes[t]) {
        // A pass collected on its release tick has already cleared intendedReceiverId.
        const rid = state.ball.intendedReceiverId ?? (state.ball.carrierId !== null && state.ball.carrierId !== b.id ? state.ball.carrierId : null);
        const rPos = rid !== null ? before.pos.get(rid)! : { x: NaN, y: NaN };
        const pass: PassEv = {
          team: t,
          passerRole: b.role,
          zone: zoneOf(t, bPos),
          depth: depthOf(t, bPos.x),
          targetDist: dist(bPos, rPos),
          gain: depthOf(t, rPos.x) - depthOf(t, bPos.x),
          oppToPasser: nearestOppAt(before.pos, state, t, bPos),
          oppToReceiver: nearestOppAt(before.pos, state, t, rPos),
          oppToReceiverArrival: NaN,
          outcome: 'none',
          checkedAfterReceive: false,
          strip30: false,
          catchDepth: NaN,
          lostSoon: false,
          nearestMate: rid !== null && nearestMateId(before.pos, state, b) === rid,
          oppShot: false,
        };
        ev.passes.push(pass);
        release = { kind: 'pass', ev: pass, tick, receiverId: rid, team: t };
        lastLoss[t] = { cause: 'pass intercepted', pos: bPos };
        retainWatch.push({ ev: pass, team: t, tick });
        oppShotWatch.push({ ev: pass, team: t, tick });
        if (counter && counter.team === t) counter.passes += 1;
      } else if (state.stats[t].shots > before.shots[t]) {
        if (b.role === 'keeper') {
          const clear: ClearEv = { team: t, collector: 'none', collectDepth: NaN, ticksToCollect: NaN, oppShot: false, oppGoal: false };
          ev.clearances.push(clear);
          release = { kind: 'clear', ev: clear, tick, team: t };
          lastLoss[t] = { cause: 'clearance lost', pos: bPos };
          clearWatch.push({ ev: clear, team: t, tick });
        } else {
          const g = shotGeometry(t, bPos);
          const shot: ShotEv = { team: t, dist: g.dist, angle: g.angle, lane: laneOf(bPos.y), outcome: 'none', counter: false };
          ev.shots.push(shot);
          release = { kind: 'shot', ev: shot, tick, team: t };
          lastLoss[t] = { cause: 'shot lost', pos: bPos };
          if (spell && spell.team === t) spell.shot = true;
          for (const w of turnWatch) if (w.ev.loser !== t && tick - w.tick <= ZONES.followTicks) w.ev.gainerShot = true;
          for (const w of clearWatch) if (w.team !== t && tick - w.tick <= ZONES.followTicks) w.ev.oppShot = true;
          for (const w of oppShotWatch) if (w.team !== t && tick - w.tick <= ZONES.followTicks) w.ev.oppShot = true;
          if (counter && counter.team === t) {
            const cev = finishCounter(state, counter, bPos, shot, tick);
            ev.counters.push(cev);
            counterShots.push([cev, shot]);
            shot.counter = true;
            counter = null;
          }
        }
      }
      if (state.stats[other(t)].checks > before.checks[other(t)]) {
        const recv = lastReceive.get(b.id);
        const after = recv !== undefined && tick - recv <= ZONES.receiveCheckTicks;
        lastLoss[t] = { cause: after ? 'checked after receiving' : 'checked while carrying', pos: bPos };
        for (const w of passWatch) {
          if (w.receiverId !== b.id) continue;
          if (tick - w.tick <= ZONES.receiveCheckTicks) w.ev.checkedAfterReceive = true;
          if (tick - w.tick <= ZONES.stripTicks) w.ev.strip30 = true;
        }
      }
    }

    // ---- Collections ----
    const c = byId(state.ball.carrierId);
    if (c && (!b || b.id !== c.id)) {
      endCarry();
      carryStart = { id: c.id, tick, from: { ...c.position }, last: { ...c.position }, path: 0 };
      const G = c.team;
      if (release) {
        const r = release;
        if (r.kind === 'pass') {
          r.ev.outcome = c.id === r.receiverId ? 'complete' : c.team === r.team ? 'teammate' : 'intercepted';
          r.ev.oppToReceiverArrival = nearestOpp(state, c.team, c.position);
          if (r.ev.outcome === 'complete') {
            r.ev.catchDepth = depthOf(c.team, c.position.x);
            lastReceive.set(c.id, tick);
            passWatch.push({ ev: r.ev, receiverId: c.id, tick, team: r.team });
          }
        } else if (r.kind === 'clear') {
          r.ev.collector = c.team === r.team ? 'own' : 'opp';
          r.ev.collectDepth = depthOf(r.team, c.position.x);
          r.ev.ticksToCollect = tick - r.tick;
        } else {
          r.ev.outcome = c.team === r.team ? 'own' : c.role === 'keeper' ? 'keeper' : 'opp field';
        }
        release = null;
      }
      if (poss !== G) {
        if (poss !== null) {
          const loss = lastLoss[poss];
          const turn: TurnEv = {
            loser: poss,
            cause: loss?.cause ?? 'loose-ball fight',
            zone: zoneOf(poss, loss?.pos ?? before.ball),
            gainerShot: false,
            gainerGoal: false,
          };
          ev.turnovers.push(turn);
          turnWatch.push({ ev: turn, tick });
          for (const w of retainWatch) if (w.team === poss && tick - w.tick <= ZONES.retainTicks) w.ev.lostSoon = true;
          closeSpell('turnover');
        } else {
          closeSpell('kickoff');
        }
        spell = { team: G, start: tick, ticks: 0, reachedMid: false, reachedAtt: false, entryLane: null, shot: false, end: 'turnover' };
        lastLoss[G] = null;
        counter =
          depthOf(G, c.position.x) <= ZONES.half
            ? { team: G, start: tick, winPos: { ...c.position }, path: [{ ...state.ball.position }], passes: 0, carriers: new Set([c.id]), entryLane: null, mid: null }
            : null;
        poss = G;
      } else if (counter) {
        counter.carriers.add(c.id);
      }
    }
    if (!c && b) endCarry();
    if (c && b && b.id === c.id && carryStart) {
      carryStart.path += dist(carryStart.last, c.position);
      carryStart.last = { ...c.position };
      const speed = Math.hypot(c.velocity.x, c.velocity.y);
      if (speed > 0.5 && depthOf(c.team, c.position.x) >= ZONES.half) {
        const g = goalCenter(c.team);
        const toGoal = { x: g.x - c.position.x, y: g.y - c.position.y };
        const L = Math.max(Math.hypot(toGoal.x, toGoal.y), 1e-9);
        ev.beeline.sum += (c.velocity.x * toGoal.x + c.velocity.y * toGoal.y) / (speed * L);
        ev.beeline.n += 1;
      }
    }

    // ---- Goals ----
    if (state.score.home !== before.score.home || state.score.away !== before.score.away) {
      const S: Team = state.score.home !== before.score.home ? 'home' : 'away';
      if (release && release.kind === 'shot') release.ev.outcome = 'goal';
      release = null;
      for (const w of turnWatch) if (w.ev.loser !== S && tick - w.tick <= ZONES.followTicks) w.ev.gainerGoal = true;
      for (const w of clearWatch) if (w.team !== S && tick - w.tick <= ZONES.followTicks) w.ev.oppGoal = true;
      counter = null;
      closeSpell('goal');
      poss = null;
      endCarry();
    }

    // ---- Per-tick tracking ----
    if (spell) {
      const d = depthOf(spell.team, state.ball.position.x);
      if (d >= ZONES.half) spell.reachedMid = true;
      if (d >= ZONES.attThird && !spell.reachedAtt) {
        spell.reachedAtt = true;
        spell.entryLane = laneOf(state.ball.position.y);
      }
    }
    if (counter) {
      if (tick - counter.start > ZONES.counterTicks) counter = null;
      else {
        counter.path.push({ ...state.ball.position });
        if (counter.entryLane === null && depthOf(counter.team, state.ball.position.x) >= ZONES.attThird) {
          counter.entryLane = laneOf(state.ball.position.y);
        }
        if (tick - counter.start === Math.round(ZONES.counterTicks / 4)) {
          counter.mid = state.athletes.filter((a) => a.team === counter!.team && a.role === 'field').map((a) => a.position.y);
        }
      }
    }
    // Expire watches.
    prune(turnWatch, tick);
    prune(clearWatch, tick);
    prune(oppShotWatch, tick);
    for (let i = retainWatch.length - 1; i >= 0; i -= 1) if (tick - retainWatch[i]!.tick > ZONES.retainTicks) retainWatch.splice(i, 1);
    for (let i = passWatch.length - 1; i >= 0; i -= 1) if (tick - passWatch[i]!.tick > ZONES.receiveCheckTicks) passWatch.splice(i, 1);
  }
  for (const [cev, shot] of counterShots) cev.goal = shot.outcome === 'goal';
  closeSpell('clock');
  ev.score = { ...state.score };
  ev.stats = JSON.parse(JSON.stringify(state.stats));
  return ev;
}

function prune(list: { tick: number }[], tick: number): void {
  for (let i = list.length - 1; i >= 0; i -= 1) if (tick - list[i]!.tick > ZONES.followTicks) list.splice(i, 1);
}

function nearestMateId(pos: ReadonlyMap<number, Vec>, state: Readonly<MatchState>, passer: { id: number; team: Team }): number | null {
  const p = pos.get(passer.id)!;
  let best: { id: number; d: number } | null = null;
  for (const a of state.athletes) {
    if (a.team !== passer.team || a.id === passer.id || a.role !== 'field') continue;
    const d = dist(pos.get(a.id)!, p);
    if (!best || d < best.d) best = { id: a.id, d };
  }
  return best?.id ?? null;
}

function nearestOppAt(pos: ReadonlyMap<number, Vec>, state: Readonly<MatchState>, team: Team, p: Vec): number {
  let best = Infinity;
  for (const a of state.athletes) if (a.team !== team) best = Math.min(best, dist(pos.get(a.id)!, p));
  return best;
}

function finishCounter(
  state: Readonly<MatchState>,
  c: { team: Team; start: number; winPos: Vec; path: Vec[]; passes: number; carriers: Set<number>; entryLane: Lane | null; mid: number[] | null },
  shotPos: Vec,
  shot: ShotEv,
  tick: number,
): CounterEv {
  const path = [...c.path, shotPos];
  let pathLen = 0;
  for (let i = 1; i < path.length; i += 1) pathLen += dist(path[i - 1]!, path[i]!);
  const straight = dist(c.winPos, shotPos);
  // Max lateral deviation from the straight line win -> shot.
  const dx = shotPos.x - c.winPos.x;
  const dy = shotPos.y - c.winPos.y;
  const L = Math.max(Math.hypot(dx, dy), 1e-9);
  let maxLateral = 0;
  for (const p of path) maxLateral = Math.max(maxLateral, Math.abs((p.x - c.winPos.x) * dy - (p.y - c.winPos.y) * dx) / L);
  // Heading changes over sampled points.
  let changes = 0;
  let prevHeading: number | null = null;
  for (let i = ZONES.headingSample; i < path.length; i += ZONES.headingSample) {
    const a = path[i - ZONES.headingSample]!;
    const p = path[i]!;
    if (dist(a, p) < 8) continue;
    const h = Math.atan2(p.y - a.y, p.x - a.x);
    if (prevHeading !== null) {
      let d = Math.abs(h - prevHeading);
      if (d > Math.PI) d = 2 * Math.PI - d;
      if (d > ZONES.headingChangeRad) changes += 1;
    }
    prevHeading = h;
  }
  const mates = state.athletes.filter((a) => a.team === c.team && a.role === 'field');
  const shooterMates = mates.filter((a) => dist(a.position, shotPos) > 1 && dist(a.position, shotPos) <= 200).length;
  const blockers = state.athletes.filter((a) => a.team !== c.team && inShotTriangle(c.team, shotPos, a.position)).length;
  const ys = c.mid ?? mates.map((a) => a.position.y);
  const meanY = ys.reduce((s, y) => s + y, 0) / Math.max(ys.length, 1);
  const spreadY = Math.sqrt(ys.reduce((s, y) => s + (y - meanY) ** 2, 0) / Math.max(ys.length, 1));
  return {
    team: c.team,
    ticks: tick - c.start,
    straight,
    pathLen,
    ratio: straight > 1 ? pathLen / straight : 1,
    maxLateral,
    directionChanges: changes,
    passes: c.passes,
    carriers: c.carriers.size,
    lane: c.entryLane ?? laneOf(shotPos.y),
    shotDist: shot.dist,
    shotAngle: shot.angle,
    /** Resolved at match end from the counter's shot outcome. */
    goal: false,
    support: shooterMates,
    blockers,
    spreadY,
  };
}
