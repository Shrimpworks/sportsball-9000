// Idle seat (an AFK, blurred or dropped online player gets neutral input from the relay): nobody
// plays for it. Its controlled athlete never moves, presses or switches by itself, but a carrier
// that runs INTO it at full force or head-on is still tackled (TUNING.tackle*).
import { describe, expect, it } from 'vitest';
import { buildCpuIntents } from './ai';
import { PRESETS } from './config';
import { createMatch, stepMatch, TUNING } from './match';
import { mirrorIntent, mirrorMatch } from './symmetry';
import type { Intent, MatchState, Team } from './types';

const IDLE: Intent = { move: { x: 0, y: 0 } };
const find = (s: MatchState, id: number) => s.athletes.find((a) => a.id === id)!;
const other = (t: Team): Team => (t === 'home' ? 'away' : 'home');

type Scene = {
  /** Lateral offset of the carrier's run from the defender's center. */
  offset?: number;
  /** Run direction, unit-ish; default straight at the defender's x (+x). */
  move?: { x: number; y: number };
  sprint?: boolean;
  /** The defender's seat has already been idle for idleSeatTicks. */
  aged?: boolean;
  /** Everyone else stays far away and still (isolates the rule from the AI). */
  isolated?: boolean;
};

/** Home (id 2) carries from (300, 270 + offset) toward away's controlled striker (id 7) at (520, 270). */
function scene(o: Scene = {}): MatchState {
  const s = createMatch(PRESETS[0]!, { seed: 7, difficulty: { home: 'pro', away: 'pro' }, humans: ['home', 'away'] });
  const car = find(s, 2);
  const def = find(s, 7);
  car.position = { x: 300, y: 270 + (o.offset ?? 0) };
  car.facing = { x: 1, y: 0 };
  def.position = { x: 520, y: 270 };
  def.facing = { x: -1, y: 0 };
  if (o.isolated !== false) {
    for (const a of s.athletes) {
      if (a.id === 2 || a.id === 7) continue;
      a.position = { x: a.team === 'home' ? 60 : 900, y: 40 + (a.id % 5) * 110 };
    }
  }
  s.ball.carrierId = 2;
  s.ball.position = { x: car.position.x + TUNING.carryOffset, y: car.position.y };
  if (o.aged !== false) s.idleTicks.away = TUNING.idleSeatTicks;
  return s;
}

type Run = { tackled: boolean; tackleTick: number | null; defenderMoved: number; awayControl: Set<number> };

/** Steps `ticks` with home running `move` while it holds the ball, away idle. */
function run(s: MatchState, o: Scene, ticks = 150, isolated = o.isolated !== false): Run {
  const p0 = { ...find(s, 7).position };
  const out: Run = { tackled: false, tackleTick: null, defenderMoved: 0, awayControl: new Set() };
  for (let t = 0; t < ticks && s.phase === 'playing'; t++) {
    const home: Intent = s.ball.carrierId === 2 ? { move: o.move ?? { x: 1, y: 0 }, sprint: o.sprint ?? true } : IDLE;
    const cpu = isolated
      ? new Map(s.athletes.filter((a) => a.id !== s.controlledId.home && a.id !== s.controlledId.away).map((a) => [a.id, IDLE] as const))
      : buildCpuIntents(s, { humans: ['home', 'away'] });
    const before = s.events.length;
    stepMatch(s, { home, away: IDLE }, cpu);
    out.awayControl.add(s.controlledId.away!);
    for (const e of s.events.slice(before)) {
      if (e.type === 'check' && e.athleteId === 7 && out.tackleTick === null) {
        out.tackled = true;
        out.tackleTick = s.tick;
      }
    }
  }
  const p1 = find(s, 7).position;
  out.defenderMoved = Math.sqrt((p1.x - p0.x) ** 2 + (p1.y - p0.y) ** 2);
  return out;
}

describe('idle seat: nobody plays for it', () => {
  it('becomes idle only after idleSeatTicks of fully neutral input, and any input ends it', () => {
    const s = createMatch(PRESETS[0]!, { seed: 3, humans: ['home', 'away'] });
    const cpu = () => buildCpuIntents(s, { humans: ['home', 'away'] });
    for (let t = 0; t < TUNING.idleSeatTicks - 1; t++) stepMatch(s, { home: { move: { x: 1, y: 0 } }, away: IDLE }, cpu());
    expect(s.idleTicks).toEqual({ home: 0, away: TUNING.idleSeatTicks - 1 });
    stepMatch(s, { home: IDLE, away: IDLE }, cpu());
    expect(s.idleTicks).toEqual({ home: 1, away: TUNING.idleSeatTicks });
    stepMatch(s, { home: IDLE, away: { move: { x: 0, y: 0 }, sprint: true } }, cpu()); // holding a key is input
    expect(s.idleTicks.away).toBe(0);
  });

  it('a seat the AI drives (spectate) is never idle', () => {
    const s = createMatch(PRESETS[0]!, { seed: 3 });
    for (let t = 0; t < 200; t++) {
      const i = buildCpuIntents(s, { controlHome: true });
      stepMatch(s, i.get(s.controlledId.home!) ?? IDLE, i);
    }
    expect(s.idleTicks.home).toBe(0);
  });

  it('the idle athlete does not move, press or switch while a carrier runs past it (full AI)', () => {
    const o = { offset: 60, isolated: false };
    const r = run(scene(o), o);
    expect(r.tackled).toBe(false);
    expect(r.defenderMoved).toBe(0);
    expect([...r.awayControl]).toEqual([7]);
  });

  it('over full matches the idle seat never self-propels and its control only moves on pickups, keeper hand-backs and kickoffs', () => {
    for (const seed of [1, 2, 3]) {
      const s = createMatch(PRESETS[seed % 2]!, { seed, difficulty: { home: 'pro', away: 'pro' }, humans: ['home', 'away'] });
      s.idleTicks.away = TUNING.idleSeatTicks;
      let autoHops = 0;
      for (let k = 0; k < 5400 && s.phase !== 'finished'; k++) {
        const playing = s.phase === 'playing';
        const ctl = find(s, s.controlledId.away!);
        const keeper = ctl.role === 'keeper';
        const speed0 = Math.sqrt(ctl.velocity.x ** 2 + ctl.velocity.y ** 2);
        const c = find(s, s.controlledId.home!);
        const dx = s.ball.position.x - c.position.x;
        const dy = s.ball.position.y - c.position.y;
        const l = Math.sqrt(dx * dx + dy * dy) || 1;
        const home: Intent = { move: { x: dx / l, y: dy / l }, sprint: true, ...(s.ball.carrierId === c.id && k % 45 === 0 ? { action: 'shootOrCheck' as const } : {}) };
        stepMatch(s, { home, away: IDLE }, buildCpuIntents(s, { humans: ['home', 'away'] }));
        if (!playing || s.phase !== 'playing') continue;
        if (s.controlledId.away === ctl.id) {
          const speed1 = Math.sqrt(ctl.velocity.x ** 2 + ctl.velocity.y ** 2);
          expect(speed1).toBeLessThanOrEqual(speed0 + 1e-9); // it only ever brakes
        } else if (s.ball.carrierId !== s.controlledId.away && !keeper) {
          autoHops++;
        }
      }
      expect(autoHops).toBe(0);
    }
  });
});

describe('idle seat: collision tackle', () => {
  it('tackles a carrier sprinting head-on into it (existing check knock: ball loose, carrier recovers)', () => {
    const s = scene();
    const r = run(s, {});
    expect(r.tackled).toBe(true);
    expect(r.defenderMoved).toBe(0);
    expect(s.stats.away.checks).toBe(1);
    expect(s.ball.carrierId).not.toBe(2);
  });

  it('the tackle happens at body contact and the carrier is put into check recovery', () => {
    const s = scene();
    let at: { dist: number } | null = null;
    for (let t = 0; t < 150 && !at; t++) {
      const before = s.events.length;
      const car = find(s, 2);
      stepMatch(s, { home: { move: { x: 1, y: 0 }, sprint: true }, away: IDLE }, new Map());
      if (s.events.slice(before).some((e) => e.type === 'check')) {
        at = { dist: find(s, 7).position.x - car.position.x };
      }
    }
    expect(at).not.toBeNull();
    expect(at!.dist).toBeLessThanOrEqual(TUNING.tackleContactRange);
    expect(find(s, 2).recoveryTicks).toBeGreaterThan(0);
  });

  it('tackles a plain (not sprinting) carry straight into it', () => {
    const o = { sprint: false };
    expect(run(scene(o), o).tackled).toBe(true);
  });

  it('does not tackle a carrier passing at a distance, or brushing past its shoulder at full sprint', () => {
    for (const offset of [60, 30, 20, -20]) {
      const o = { offset };
      expect(run(scene(o), o).tackled, `offset ${offset}`).toBe(false);
    }
  });

  it('does not tackle a carrier walking into it (below tackleClosingSpeed)', () => {
    const o = { move: { x: 0.6, y: 0 }, sprint: false };
    expect(run(scene(o), o).tackled).toBe(false);
  });

  it('a partial overlap tackles only at full force: sprint yes, plain carry no', () => {
    // 12 units off center: about 30 to 37 degrees off the line at contact, so closing speed is
    // above tackleClosingSpeed for a sprint (3.78) and below it for a plain carry (2.8).
    const sprint = { offset: 12, sprint: true };
    const plain = { offset: 12, sprint: false };
    expect(run(scene(sprint), sprint).tackled).toBe(true);
    expect(run(scene(plain), plain).tackled).toBe(false);
  });

  it('does not tackle when the carrier backs into it (ball side away from the defender)', () => {
    const s = scene({ offset: 0 });
    // Carrier ahead of the defender's line, sliding backward into it while facing away.
    const car = find(s, 2);
    car.position = { x: 480, y: 270 };
    car.velocity = { x: 3.5, y: 0 };
    car.facing = { x: -1, y: 0 };
    s.ball.position = { x: 480 - TUNING.carryOffset, y: 270 };
    let tackled = false;
    for (let t = 0; t < 20; t++) {
      const before = s.events.length;
      stepMatch(s, { home: { move: { x: 0, y: 0 } }, away: IDLE }, new Map());
      find(s, 2).facing = { x: -1, y: 0 };
      if (s.events.slice(before).some((e) => e.type === 'check')) tackled = true;
    }
    expect(tackled).toBe(false);
  });

  it('a seat that is not yet idle (stood still under 1.5 s) gets no passive tackle', () => {
    const o = { aged: false };
    expect(run(scene(o), o).tackled).toBe(false);
  });

  it('respects first-touch grace like a check', () => {
    const s = scene();
    find(s, 2).graceTicks = 1000;
    expect(run(s, {}).tackled).toBe(false);
  });

  it('is mirror-symmetric: the same run against an idle HOME seat tackles on the same tick', () => {
    const a = scene();
    const b = mirrorMatch(scene()); // home now idle (id 2 mirrored to id 7 ... and back)
    const ra = run(a, {});
    let tick: number | null = null;
    for (let t = 0; t < 150 && tick === null; t++) {
      const before = b.events.length;
      const carrier = b.ball.carrierId;
      const team: Team = carrier !== null && find(b, carrier).team === 'away' ? 'away' : 'home';
      const intent = carrier !== null ? mirrorIntent({ move: { x: 1, y: 0 }, sprint: true }) : IDLE;
      stepMatch(b, { [team]: intent, [other(team)]: IDLE } as Record<Team, Intent>, new Map());
      if (b.events.slice(before).some((e) => e.type === 'check')) tick = b.tick;
    }
    expect(ra.tackleTick).not.toBeNull();
    expect(tick).toBe(ra.tackleTick);
  });
});
