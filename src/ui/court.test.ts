// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ATHLETE_RADIUS,
  COURT,
  FIRST_TOUCH_GRACE_TICKS,
  GOAL_BOTTOM,
  GOAL_TOP,
  PRESETS,
} from '../game/config';
import { fixtureMatch } from '../game/fixture';
import type { MatchState, RenderFrame, Vec } from '../game/types';

// Phaser needs a real canvas; jsdom has none. Replace it with a recorder so the
// mount/draw path runs and we can inspect what was drawn.
type Call = { method: string; args: unknown[] };
type Recorder = { kind: string; calls: Call[]; depth: number; proxy: Record<string, unknown> };

const phaserState = vi.hoisted(() => ({
  configs: [] as Record<string, unknown>[],
  games: [] as { destroy: ReturnType<typeof import('vitest').vi.fn> }[],
}));

vi.mock('phaser', () => {
  class Game {
    config: Record<string, unknown>;
    destroy = vi.fn();
    constructor(config: Record<string, unknown>) {
      this.config = config;
      phaserState.configs.push(config);
      phaserState.games.push(this);
    }
  }
  return {
    AUTO: 0,
    Game,
    Scale: { FIT: 3, CENTER_BOTH: 1 },
  };
});

import { HITBOX, TUNING } from '../game/match';
import {
  BALL_RADIUS,
  BODY_RADIUS,
  WORLD,
  createSprintTracker,
  createTrailTracker,
  describeCourt,
  graceStrength,
  jerseyNumber,
  mountCourt,
  staminaColor,
} from './court';

function frameFrom(state: MatchState, alpha: number, shift: Vec): RenderFrame {
  return {
    alpha,
    prev: {
      athletes: new Map(
        state.athletes.map((a) => [a.id, { x: a.position.x - shift.x, y: a.position.y - shift.y }]),
      ),
      ball: { x: state.ball.position.x - shift.x, y: state.ball.position.y - shift.y },
    },
  };
}

const preset = PRESETS[0]!;

function makeRecorder(kind: string, all: Recorder[]): Recorder {
  const rec: Recorder = { kind, calls: [], depth: 0, proxy: {} };
  rec.proxy = new Proxy(
    {},
    {
      get(_t, prop: string) {
        return (...args: unknown[]) => {
          rec.calls.push({ method: prop, args });
          if (prop === 'setDepth') rec.depth = args[0] as number;
          return rec.proxy;
        };
      },
    },
  );
  all.push(rec);
  return rec;
}

function fakeScene(all: Recorder[]) {
  const camera = makeRecorder('camera', all);
  return {
    add: {
      graphics: () => makeRecorder('graphics', all).proxy,
      text: (...args: unknown[]) => {
        const r = makeRecorder('text', all);
        r.calls.push({ method: 'create', args });
        return r.proxy;
      },
    },
    cameras: { main: camera.proxy },
  };
}

function bootScene(all: Recorder[]) {
  const config = phaserState.configs.at(-1)!;
  const scene = config.scene as { create: (this: unknown) => void };
  scene.create.call(fakeScene(all));
}

describe('court layout', () => {
  it('fits the whole court and both goal nets inside the world', () => {
    expect(WORLD.width).toBeGreaterThan(COURT.width);
    expect(WORLD.height).toBeGreaterThan(COURT.height);
    expect(WORLD.offsetX).toBeGreaterThanOrEqual(20);
    expect(WORLD.width - WORLD.offsetX - COURT.width).toBe(WORLD.offsetX);
    expect(WORLD.height - WORLD.offsetY - COURT.height).toBe(WORLD.offsetY);
  });
});

describe('hitbox parity', () => {
  const boundingRadius = (shape: ReturnType<typeof describeCourt>['tokens'][number]['shape']) =>
    shape.kind === 'circle'
      ? shape.radius
      : Math.max(...shape.points.map((p) => Math.hypot(p.x, p.y)));

  it('draws bodies at the shared athlete radius the simulation uses', () => {
    expect(BODY_RADIUS).toBe(ATHLETE_RADIUS);
    expect(TUNING.athleteRadius).toBe(ATHLETE_RADIUS);
  });

  it('fits every kit shape, for both presets and teams, to the shared footprint', () => {
    for (const p of PRESETS) {
      const scene = describeCourt(fixtureMatch(p));
      for (const t of scene.tokens) {
        expect(t.radius).toBe(BODY_RADIUS);
        expect(boundingRadius(t.shape)).toBeCloseTo(BODY_RADIUS, 9);
        if (t.shape.kind === 'polygon') {
          expect(t.shape.points.length).toBeGreaterThanOrEqual(6);
          for (const pt of t.shape.points) expect(Math.hypot(pt.x, pt.y)).toBeCloseTo(BODY_RADIUS, 9);
        }
        // The edge stroke sits inside the footprint.
        expect(t.edgeWidth).toBeGreaterThan(0);
        expect(t.edgeWidth).toBeLessThan(BODY_RADIUS / 2);
      }
      const kinds = new Set(scene.tokens.map((t) => `${t.team}:${t.shape.kind}`));
      expect(kinds).toEqual(new Set(['home:circle', 'away:polygon']));
    }
  });
});

describe('jerseyNumber', () => {
  it('numbers each side 1-5 with the keeper as 1', () => {
    const s = fixtureMatch(preset);
    const home = s.athletes.filter((a) => a.team === 'home').map((a) => jerseyNumber(s, a.id));
    const away = s.athletes.filter((a) => a.team === 'away').map((a) => jerseyNumber(s, a.id));
    expect(home.sort()).toEqual([1, 2, 3, 4, 5]);
    expect(away.sort()).toEqual([1, 2, 3, 4, 5]);
    for (const a of s.athletes.filter((x) => x.role === 'keeper')) {
      expect(jerseyNumber(s, a.id)).toBe(1);
    }
  });
});

describe('describeCourt', () => {
  let s: MatchState;
  beforeEach(() => {
    s = fixtureMatch(preset);
  });

  it('has one token per athlete in team colors with distinct kit shapes', () => {
    const scene = describeCourt(s);
    expect(scene.tokens).toHaveLength(10);
    const home = scene.tokens.filter((t) => t.team === 'home');
    const away = scene.tokens.filter((t) => t.team === 'away');
    expect(new Set(home.map((t) => t.color))).toEqual(new Set([preset.home.color]));
    expect(new Set(away.map((t) => t.color))).toEqual(new Set([preset.away.color]));
    expect(new Set(home.map((t) => t.kit)).size).toBe(1);
    expect(home[0]!.kit).not.toBe(away[0]!.kit);
    expect(scene.tokens.filter((t) => t.keeper)).toHaveLength(2);
  });

  it('positions tokens in world space offset from court space', () => {
    const scene = describeCourt(s);
    const a = s.athletes[0]!;
    const t = scene.tokens.find((x) => x.id === a.id)!;
    expect(t.x).toBe(a.position.x + WORLD.offsetX);
    expect(t.y).toBe(a.position.y + WORLD.offsetY);
    expect(scene.ball.x).toBe(s.ball.position.x + WORLD.offsetX);
    expect(scene.ball.y).toBe(s.ball.position.y + WORLD.offsetY);
  });

  it('marks exactly the controlled athlete and the pass target', () => {
    s.passTargetId.home = 3;
    const scene = describeCourt(s);
    expect(scene.tokens.filter((t) => t.controlled).map((t) => t.id)).toEqual([s.controlledId.home]);
    expect(scene.tokens.filter((t) => t.passTarget).map((t) => t.id)).toEqual([3]);
    s.passTargetId.home = null;
    expect(describeCourt(s).tokens.some((t) => t.passTarget)).toBe(false);
  });

  it('flags recovering athletes and the carrier for a clustered turnover', () => {
    // Away 7 strips home 2 in a tight cluster near center.
    const home2 = s.athletes.find((a) => a.id === 2)!;
    const away7 = s.athletes.find((a) => a.id === 7)!;
    home2.position = { x: 470, y: 268 };
    away7.position = { x: 488, y: 272 };
    home2.recoveryTicks = 20;
    s.ball.position = { x: 500, y: 272 };
    s.ball.carrierId = 7;
    s.ball.pickupBlockedId = 2;
    const scene = describeCourt(s);
    expect(scene.tokens.find((t) => t.id === 2)!.recovering).toBe(true);
    expect(scene.tokens.find((t) => t.id === 7)!.recovering).toBe(false);
    expect(scene.tokens.find((t) => t.id === 7)!.carrier).toBe(true);
    expect(scene.tokens.filter((t) => t.carrier)).toHaveLength(1);
    expect(scene.ball.carried).toBe(true);
  });

  it('shows a goal cue only while the phase is goal', () => {
    expect(describeCourt(s).goalCue).toBeNull();
    s.phase = 'goal';
    s.lastScoringTeam = 'home';
    const cue = describeCourt(s).goalCue;
    expect(cue?.text).toMatch(/GOAL/);
    expect(cue?.team).toBe('home');
    expect(cue?.color).toBe(preset.home.color);
    s.phase = 'finished';
    expect(describeCourt(s).goalCue).toBeNull();
  });
});

describe('describeCourt interpolation', () => {
  let s: MatchState;
  beforeEach(() => {
    s = fixtureMatch(preset);
  });

  it('draws lerp(prev, current, alpha) for athletes and ball', () => {
    const scene = describeCourt(s, { frame: frameFrom(s, 0.25, { x: 8, y: -4 }) });
    const a = s.athletes[3]!;
    const t = scene.tokens.find((x) => x.id === a.id)!;
    expect(t.x).toBeCloseTo(a.position.x - 6 + WORLD.offsetX, 9);
    expect(t.y).toBeCloseTo(a.position.y + 3 + WORLD.offsetY, 9);
    expect(scene.ball.x).toBeCloseTo(s.ball.position.x - 6 + WORLD.offsetX, 9);
    expect(scene.ball.y).toBeCloseTo(s.ball.position.y + 3 + WORLD.offsetY, 9);
  });

  it('uses current positions without a frame, at alpha 1, or for unknown athletes', () => {
    const plain = describeCourt(s);
    const full = describeCourt(s, { frame: frameFrom(s, 1, { x: 8, y: 8 }) });
    expect(full.tokens.map((t) => [t.x, t.y])).toEqual(plain.tokens.map((t) => [t.x, t.y]));
    const frame = frameFrom(s, 0, { x: 8, y: 8 });
    (frame.prev.athletes as Map<number, Vec>).delete(4);
    const scene = describeCourt(s, { frame });
    expect(scene.tokens.find((t) => t.id === 4)!.x).toBe(plain.tokens.find((t) => t.id === 4)!.x);
    expect(scene.tokens.find((t) => t.id === 5)!.x).toBe(plain.tokens.find((t) => t.id === 5)!.x - 8);
  });

  it('clamps alpha into [0, 1]', () => {
    const below = describeCourt(s, { frame: frameFrom(s, -1, { x: 10, y: 0 }) });
    const above = describeCourt(s, { frame: frameFrom(s, 3, { x: 10, y: 0 }) });
    const plain = describeCourt(s);
    expect(below.ball.x).toBe(plain.ball.x - 10);
    expect(above.ball.x).toBe(plain.ball.x);
  });

  it('passes stamina through and marks only the controlled athlete as sprinting', () => {
    s.athletes.find((a) => a.id === s.controlledId.home)!.stamina = 0.35;
    const scene = describeCourt(s, { sprinting: true });
    const controlled = scene.tokens.find((t) => t.controlled)!;
    expect(controlled.stamina).toBe(0.35);
    expect(controlled.sprinting).toBe(true);
    expect(scene.tokens.filter((t) => t.sprinting)).toHaveLength(1);
    expect(describeCourt(s).tokens.some((t) => t.sprinting)).toBe(false);
  });
});

describe('first-touch grace cue', () => {
  it('maps remaining grace ticks to a 0..1 strength', () => {
    expect(graceStrength(0)).toBe(0);
    expect(graceStrength(-3)).toBe(0);
    expect(graceStrength(FIRST_TOUCH_GRACE_TICKS)).toBe(1);
    expect(graceStrength(FIRST_TOUCH_GRACE_TICKS * 5)).toBe(1);
    expect(graceStrength(FIRST_TOUCH_GRACE_TICKS / 2)).toBeCloseTo(0.5, 9);
    expect(graceStrength(1)).toBeGreaterThan(0);
  });

  it('flags every athlete with grace, on both teams, and fades with the countdown', () => {
    const s = fixtureMatch(preset);
    s.athletes.find((a) => a.id === 3)!.graceTicks = FIRST_TOUCH_GRACE_TICKS;
    s.athletes.find((a) => a.id === 8)!.graceTicks = 5;
    const scene = describeCourt(s);
    expect(scene.tokens.filter((t) => t.grace > 0).map((t) => t.id)).toEqual([3, 8]);
    expect(scene.tokens.find((t) => t.id === 3)!.grace).toBe(1);
    expect(scene.tokens.find((t) => t.id === 8)!.grace).toBeCloseTo(5 / FIRST_TOUCH_GRACE_TICKS, 9);
    expect(scene.tokens.find((t) => t.id === 2)!.grace).toBe(0);
  });

  it('shows in spectate and does not change the body footprint', () => {
    const s = fixtureMatch(preset);
    s.athletes.find((a) => a.id === 7)!.graceTicks = 10;
    const frame = { ...frameFrom(s, 0.5, { x: 0, y: 0 }), spectate: true };
    const scene = describeCourt(s, { frame });
    expect(scene.tokens.find((t) => t.id === 7)!.grace).toBeGreaterThan(0);
    for (const t of scene.tokens) expect(t.radius).toBe(BODY_RADIUS);
  });
});

describe('createTrailTracker', () => {
  const advance = (s: MatchState, x: number, y: number) => {
    s.tick += 1;
    s.ball.position = { x, y };
  };

  it('records one point per tick, not per render frame', () => {
    const s = fixtureMatch(preset);
    const tracker = createTrailTracker();
    tracker.update(s);
    advance(s, 500, 270);
    tracker.update(s);
    tracker.update(s); // extra render frame, same tick
    advance(s, 505, 270);
    const trail = tracker.update(s);
    expect(trail.map((p) => p.x)).toEqual([480, 500, 505]);
  });

  it('caps the history length', () => {
    const s = fixtureMatch(preset);
    const tracker = createTrailTracker(10);
    tracker.update(s);
    for (let i = 1; i <= 40; i += 1) {
      advance(s, 480 + i, 270);
      tracker.update(s);
    }
    const trail = tracker.update(s);
    expect(trail).toHaveLength(10);
    expect(trail.at(-1)!.x).toBe(520);
  });

  it('resets on a new match, a rewound tick, a stoppage, and a kickoff teleport', () => {
    const s = fixtureMatch(preset);
    const tracker = createTrailTracker();
    tracker.update(s);
    advance(s, 500, 270);
    advance(s, 510, 270);
    expect(tracker.update(s).length).toBeGreaterThanOrEqual(2);
    // New match object.
    const fresh = fixtureMatch(preset);
    expect(tracker.update(fresh)).toHaveLength(1);
    // Goal stoppage clears it and records nothing.
    advance(fresh, 900, 270);
    tracker.update(fresh);
    fresh.phase = 'goal';
    advance(fresh, 962, 270);
    expect(tracker.update(fresh)).toHaveLength(0);
    // Kickoff: back to playing with the ball teleported to center.
    fresh.phase = 'playing';
    advance(fresh, 480, 270);
    expect(tracker.update(fresh)).toHaveLength(1);
    // Teleport without a phase change (defensive).
    advance(fresh, 483, 270);
    tracker.update(fresh);
    advance(fresh, 100, 50);
    expect(tracker.update(fresh)).toHaveLength(1);
    // Rewound tick.
    fresh.tick = 0;
    expect(tracker.update(fresh)).toHaveLength(1);
  });

  it('returns copies so later ticks never mutate an earlier trail', () => {
    const s = fixtureMatch(preset);
    const tracker = createTrailTracker();
    const first = tracker.update(s);
    advance(s, 490, 270);
    tracker.update(s);
    expect(first).toHaveLength(1);
  });
});

describe('describeCourt debug overlay', () => {
  let s: MatchState;
  const debugFrame = (): RenderFrame => ({ ...frameFrom(s, 0, { x: 0, y: 0 }), spectate: true, debug: true });
  beforeEach(() => {
    s = fixtureMatch(preset);
  });

  it('is absent unless frame.debug is true', () => {
    expect(describeCourt(s).debug).toBeNull();
    expect(describeCourt(s, { frame: frameFrom(s, 0, { x: 0, y: 0 }) }).debug).toBeNull();
    expect(describeCourt(s, { frame: { ...debugFrame(), debug: false } }).debug).toBeNull();
    expect(describeCourt(s, { frame: debugFrame() }).debug).not.toBeNull();
  });

  it('draws a check-reach circle at the shared check range around every athlete', () => {
    const debug = describeCourt(s, { frame: debugFrame() }).debug!;
    expect(debug.checkCircles).toHaveLength(10);
    for (const c of debug.checkCircles) {
      expect(c.radius).toBe(HITBOX.checkRange);
      const a = s.athletes.find((x) => x.id === c.id)!;
      expect(c.x).toBe(a.position.x + WORLD.offsetX);
      expect(c.y).toBe(a.position.y + WORLD.offsetY);
    }
  });

  it('uses interpolated positions for the check circles', () => {
    const frame = { ...frameFrom(s, 0.5, { x: 20, y: 0 }), debug: true };
    const debug = describeCourt(s, { frame }).debug!;
    const a = s.athletes[2]!;
    expect(debug.checkCircles.find((c) => c.id === a.id)!.x).toBeCloseTo(a.position.x - 10 + WORLD.offsetX, 9);
  });

  it('highlights athletes under first-touch grace', () => {
    s.athletes.find((a) => a.id === 4)!.graceTicks = 12;
    const debug = describeCourt(s, { frame: debugFrame() }).debug!;
    expect(debug.checkCircles.filter((c) => c.grace).map((c) => c.id)).toEqual([4]);
  });

  it('draws the pass lane from the ball to the intended receiver while a pass is in flight', () => {
    expect(describeCourt(s, { frame: debugFrame() }).debug!.passLane).toBeNull();
    s.ball.intendedReceiverId = 3;
    s.ball.carrierId = null;
    s.ball.position = { x: 350, y: 220 };
    const lane = describeCourt(s, { frame: debugFrame() }).debug!.passLane!;
    const r = s.athletes.find((a) => a.id === 3)!;
    expect(lane.receiverId).toBe(3);
    expect(lane.from).toEqual({ x: 350 + WORLD.offsetX, y: 220 + WORLD.offsetY });
    expect(lane.to).toEqual({ x: r.position.x + WORLD.offsetX, y: r.position.y + WORLD.offsetY });
    // A carried ball is not a pass in flight.
    s.ball.carrierId = 2;
    expect(describeCourt(s, { frame: debugFrame() }).debug!.passLane).toBeNull();
  });

  it('offsets the supplied trail into world space', () => {
    const trail = [
      { x: 100, y: 100 },
      { x: 110, y: 100 },
    ];
    const debug = describeCourt(s, { frame: debugFrame(), trail }).debug!;
    expect(debug.trail).toEqual([
      { x: 100 + WORLD.offsetX, y: 100 + WORLD.offsetY },
      { x: 110 + WORLD.offsetX, y: 100 + WORLD.offsetY },
    ]);
    expect(describeCourt(s, { frame: debugFrame() }).debug!.trail).toEqual([]);
  });
});

describe('away view flip', () => {
  const awayFrame = (s: MatchState, over: Partial<RenderFrame> = {}): RenderFrame => ({
    ...frameFrom(s, 1, { x: 0, y: 0 }),
    localSide: 'away',
    ...over,
  });
  let s: MatchState;
  beforeEach(() => {
    s = fixtureMatch(preset);
    s.athletes.find((a) => a.id === 2)!.facing = { x: 0.6, y: -0.8 };
  });

  it('home view and no localSide draw identically', () => {
    const none = describeCourt(s, { frame: frameFrom(s, 1, { x: 0, y: 0 }) });
    const home = describeCourt(s, { frame: { ...frameFrom(s, 1, { x: 0, y: 0 }), localSide: 'home' } });
    expect(home).toEqual(none);
  });

  it('mirrors every athlete about the court centre; y, number, kit and colour are unchanged', () => {
    const plain = describeCourt(s, { frame: frameFrom(s, 1, { x: 0, y: 0 }) });
    const flipped = describeCourt(s, { frame: awayFrame(s) });
    for (const t of flipped.tokens) {
      const p = plain.tokens.find((x) => x.id === t.id)!;
      expect(t.x - WORLD.offsetX).toBeCloseTo(COURT.width - (p.x - WORLD.offsetX), 9);
      expect(t.y).toBe(p.y);
      expect(t.facing).toEqual({ x: -p.facing.x, y: p.facing.y });
      expect([t.number, t.kit, t.color, t.keeper, t.team]).toEqual([p.number, p.kit, p.color, p.keeper, p.team]);
    }
    expect(flipped.ball.x - WORLD.offsetX).toBeCloseTo(COURT.width - (plain.ball.x - WORLD.offsetX), 9);
    expect(flipped.ball.y).toBe(plain.ball.y);
  });

  it('draws the local (away) team on the left of the kickoff', () => {
    const flipped = describeCourt(s, { frame: awayFrame(s) });
    const mid = WORLD.offsetX + COURT.width / 2;
    expect(flipped.tokens.filter((t) => t.team === 'away' && !t.keeper).every((t) => t.x < mid)).toBe(true);
    expect(flipped.tokens.filter((t) => t.team === 'home' && !t.keeper).every((t) => t.x > mid)).toBe(true);
  });

  it('interpolates in sim space, then mirrors', () => {
    const frame = { ...frameFrom(s, 0.25, { x: 8, y: 0 }), localSide: 'away' as const };
    const sc = describeCourt(s, { frame });
    const a = s.athletes[3]!;
    const t = sc.tokens.find((x) => x.id === a.id)!;
    expect(t.x - WORLD.offsetX).toBeCloseTo(COURT.width - (a.position.x - 6), 9);
    expect(sc.ball.x - WORLD.offsetX).toBeCloseTo(COURT.width - (s.ball.position.x - 6), 9);
  });

  it('the control ring and pass target follow the LOCAL (away) player', () => {
    s.controlledId = { home: 2, away: 8 };
    s.passTargetId = { home: 3, away: 9 };
    const sc = describeCourt(s, { frame: awayFrame(s) });
    expect(sc.tokens.filter((t) => t.controlled).map((t) => t.id)).toEqual([8]);
    expect(sc.tokens.filter((t) => t.passTarget).map((t) => t.id)).toEqual([9]);
  });

  it('mirrors smoothing offsets and the carry direction', () => {
    const view = {
      athleteOffsets: new Map([[3, { x: 4, y: 1 }]]),
      carriedDir: null,
      ballOffset: { x: 3, y: -2 },
    };
    const plain = describeCourt(s, { smoothing: view, frame: frameFrom(s, 1, { x: 0, y: 0 }) });
    const flipped = describeCourt(s, { smoothing: view, frame: awayFrame(s) });
    const p3 = plain.tokens.find((t) => t.id === 3)!;
    const f3 = flipped.tokens.find((t) => t.id === 3)!;
    expect(f3.x - WORLD.offsetX).toBeCloseTo(COURT.width - (p3.x - WORLD.offsetX), 9);
    expect(f3.y).toBe(p3.y);
    expect(flipped.ball.x - WORLD.offsetX).toBeCloseTo(COURT.width - (plain.ball.x - WORLD.offsetX), 9);
    // A carried ball keeps its 16 unit distance from the carrier, in front of it on screen.
    s.ball.carrierId = 2;
    s.ball.position = { x: 400 + 16, y: 270 };
    const carried = describeCourt(s, {
      smoothing: { athleteOffsets: new Map(), carriedDir: { x: 1, y: 0 }, ballOffset: { x: 0, y: 0 } },
      frame: awayFrame(s),
    });
    const c = carried.tokens.find((t) => t.id === 2)!;
    expect(carried.ball.x).toBeCloseTo(c.x - HITBOX.carryOffset, 9); // mirrored: ball to the screen-left of home 2
    expect(Math.hypot(carried.ball.x - c.x, carried.ball.y - c.y)).toBeCloseTo(HITBOX.carryOffset, 9);
  });

  it('mirrors the debug overlay: trail, pass lane and check circles', () => {
    s.ball.intendedReceiverId = 3;
    s.ball.position = { x: 350, y: 220 };
    const trail = [{ x: 100, y: 100 }, { x: 110, y: 100 }];
    const frame = awayFrame(s, { debug: true });
    const d = describeCourt(s, { frame, trail }).debug!;
    expect(d.trail).toEqual([
      { x: COURT.width - 100 + WORLD.offsetX, y: 100 + WORLD.offsetY },
      { x: COURT.width - 110 + WORLD.offsetX, y: 100 + WORLD.offsetY },
    ]);
    const r = s.athletes.find((a) => a.id === 3)!;
    expect(d.passLane!.from.x).toBeCloseTo(COURT.width - 350 + WORLD.offsetX, 9);
    expect(d.passLane!.to.x).toBeCloseTo(COURT.width - r.position.x + WORLD.offsetX, 9);
    const c = d.checkCircles.find((x) => x.id === 3)!;
    expect(c.x).toBeCloseTo(COURT.width - r.position.x + WORLD.offsetX, 9);
  });

  it('flashes the net the away player sees: their scored goal on the right', () => {
    s.phase = 'goal';
    s.lastScoringTeam = 'away';
    expect(describeCourt(s, { frame: awayFrame(s) }).goalCue!.side).toBe('right');
    expect(describeCourt(s, { frame: frameFrom(s, 1, { x: 0, y: 0 }) }).goalCue!.side).toBe('left');
    s.lastScoringTeam = 'home';
    expect(describeCourt(s, { frame: awayFrame(s) }).goalCue!.side).toBe('left');
    expect(describeCourt(s, { frame: frameFrom(s, 1, { x: 0, y: 0 }) }).goalCue!.side).toBe('right');
  });

  it('is its own inverse: flipping the view twice is the home view', () => {
    const home = describeCourt(s, { frame: frameFrom(s, 1, { x: 0, y: 0 }) });
    const away = describeCourt(s, { frame: awayFrame(s) });
    for (const t of away.tokens) {
      const h = home.tokens.find((x) => x.id === t.id)!;
      expect(2 * WORLD.offsetX + COURT.width - t.x).toBeCloseTo(h.x, 9);
    }
  });
});

describe('keeper hold cue', () => {
  let host: HTMLElement;
  beforeEach(() => {
    phaserState.configs.length = 0;
    phaserState.games.length = 0;
    host = document.createElement('div');
    document.body.append(host);
  });
  afterEach(() => host.remove());
  const holding = (s: MatchState, team: 'home' | 'away', ticks: number) => {
    const keeper = s.athletes.find((a) => a.team === team && a.role === 'keeper')!;
    s.controlledId = { ...s.controlledId, [team]: keeper.id };
    s.ball.carrierId = keeper.id;
    keeper.holdTicks = ticks;
    return keeper;
  };
  const frame = (s: MatchState, over: Partial<RenderFrame> = {}): RenderFrame => ({
    ...frameFrom(s, 1, { x: 0, y: 0 }),
    ...over,
  });

  it('gives the controlled, holding keeper a hold fraction and nobody else', () => {
    const s = fixtureMatch(preset);
    const keeper = holding(s, 'home', TUNING.keeperHoldTicks / 2);
    const scene = describeCourt(s, { frame: frame(s) });
    const t = scene.tokens.find((x) => x.id === keeper.id)!;
    expect(t.controlled).toBe(true);
    expect(t.hold).toBeCloseTo(0.5, 9);
    expect(scene.tokens.filter((x) => x.hold > 0).map((x) => x.id)).toEqual([keeper.id]);
  });

  it('no hold cue when the holder is not under human control or while spectating', () => {
    const s = fixtureMatch(preset);
    const keeper = holding(s, 'away', 100); // away keeper holds, but home is the local seat
    expect(describeCourt(s, { frame: frame(s) }).tokens.find((x) => x.id === keeper.id)!.hold).toBe(0);
    const spectated = fixtureMatch(preset);
    const k = holding(spectated, 'home', 100);
    expect(describeCourt(spectated, { frame: frame(spectated, { spectate: true }) }).tokens.find((x) => x.id === k.id)!.hold).toBe(0);
  });

  it('follows the local seat on the away side, mirrored with the rest of the view', () => {
    const s = fixtureMatch(preset);
    const keeper = holding(s, 'away', 60);
    const home = describeCourt(s, { frame: frame(s) }).tokens.find((x) => x.id === keeper.id)!;
    const away = describeCourt(s, { frame: frame(s, { localSide: 'away' }) }).tokens.find((x) => x.id === keeper.id)!;
    expect(home.hold).toBe(0);
    expect(away.hold).toBeCloseTo(60 / TUNING.keeperHoldTicks, 9);
    expect(away.controlled).toBe(true);
    expect(away.x - WORLD.offsetX).toBeCloseTo(COURT.width - (keeper.position.x), 9);
  });

  it('draws a hold bar under the held keeper that shrinks with the time left', () => {
    const barWidth = (ticks: number): number => {
      const view = mountCourt(host);
      const all: Recorder[] = [];
      bootScene(all);
      const s = fixtureMatch(preset);
      const keeper = holding(s, 'home', ticks);
      view.render(s, frame(s));
      const markers = all.filter((r) => r.kind === 'graphics' && r.depth === 12)[0]!;
      const keeperX = keeper.position.x + WORLD.offsetX;
      const fills = markers.calls.filter(
        (c) => c.method === 'fillRect' && (c.args[0] as number) >= keeperX - 20 && (c.args[0] as number) <= keeperX + 1 && (c.args[3] as number) === 5,
      );
      view.destroy();
      return fills.length ? Math.max(...fills.map((c) => c.args[2] as number)) : 0;
    };
    const full = barWidth(TUNING.keeperHoldTicks);
    const half = barWidth(TUNING.keeperHoldTicks / 2);
    expect(full).toBeGreaterThan(0);
    expect(half).toBeCloseTo(full / 2, 6);
    expect(barWidth(0)).toBe(0);
  });
});

describe('describeCourt spectate', () => {
  it('hides the human control ring, pass target and sprint cue on spectate frames', () => {
    const s = fixtureMatch(preset);
    s.passTargetId.home = 3;
    const frame = { ...frameFrom(s, 0.5, { x: 0, y: 0 }), spectate: true };
    const scene = describeCourt(s, { frame, sprinting: true });
    expect(scene.tokens.some((t) => t.controlled)).toBe(false);
    expect(scene.tokens.some((t) => t.passTarget)).toBe(false);
    expect(scene.tokens.some((t) => t.sprinting)).toBe(false);
    const play = describeCourt(s, { frame: { ...frame, spectate: false } });
    expect(play.tokens.filter((t) => t.controlled)).toHaveLength(1);
    expect(play.tokens.filter((t) => t.passTarget)).toHaveLength(1);
  });
});

describe('staminaColor', () => {
  it('moves from healthy to warning to empty as stamina drains', () => {
    const full = staminaColor(1);
    const mid = staminaColor(0.35);
    const low = staminaColor(0.1);
    expect(new Set([full, mid, low]).size).toBe(3);
    expect(staminaColor(0.9)).toBe(full);
  });
});

describe('createSprintTracker', () => {
  const step = (s: MatchState, stamina: number) => {
    s.tick += 1;
    s.athletes.find((a) => a.id === s.controlledId.home)!.stamina = stamina;
  };

  it('reports sprinting while the controlled stamina drops tick to tick, held between ticks', () => {
    const s = fixtureMatch(preset);
    const tracker = createSprintTracker();
    expect(tracker.update(s)).toBe(false);
    step(s, 0.98);
    expect(tracker.update(s)).toBe(true);
    expect(tracker.update(s)).toBe(true); // extra render frame, same tick
    step(s, 0.96);
    expect(tracker.update(s)).toBe(true);
    step(s, 0.97);
    expect(tracker.update(s)).toBe(false);
    step(s, 0.97);
    expect(tracker.update(s)).toBe(false);
  });

  it('resets on a control switch and on a new match', () => {
    const s = fixtureMatch(preset);
    const tracker = createSprintTracker();
    tracker.update(s);
    step(s, 0.9);
    expect(tracker.update(s)).toBe(true);
    s.controlledId.home = 3;
    s.athletes.find((a) => a.id === 3)!.stamina = 0.5;
    s.tick += 1;
    expect(tracker.update(s)).toBe(false);
    const fresh = fixtureMatch(preset);
    fresh.athletes.find((a) => a.id === fresh.controlledId.home)!.stamina = 0.2;
    expect(tracker.update(fresh)).toBe(false);
  });
});

describe('ball hitbox parity', () => {
  it('draws the ball at the simulation ball radius', async () => {
    const { HITBOX } = await import('../game/match');
    expect(BALL_RADIUS).toBe(HITBOX.ballRadius);
    expect(HITBOX.athleteRadius + HITBOX.ballRadius).toBe(HITBOX.pickupRadius);
  });
});

describe('mountCourt', () => {
  let host: HTMLElement;
  beforeEach(() => {
    phaserState.configs.length = 0;
    phaserState.games.length = 0;
    host = document.createElement('div');
    document.body.append(host);
  });
  afterEach(() => host.remove());

  it('creates a passive Phaser game that fits the court without distortion', () => {
    const view = mountCourt(host);
    const wrapper = host.querySelector('.arena-court-stage');
    expect(wrapper).not.toBeNull();
    const config = phaserState.configs[0]!;
    expect(config.parent).toBe(wrapper);
    const scale = config.scale as Record<string, unknown>;
    expect(scale.mode).toBe(3); // FIT keeps aspect ratio
    expect(scale.autoCenter).toBe(1);
    expect((scale.width as number) / (scale.height as number)).toBeCloseTo(
      WORLD.width / WORLD.height,
      6,
    );
    // Phaser must not own input; the lead's keyboard handler does.
    expect(config.input).toMatchObject({ keyboard: false });
    view.destroy();
  });

  it('accepts renders before the scene boots and draws the latest state after', () => {
    const view = mountCourt(host);
    const s = fixtureMatch(preset);
    expect(() => view.render(s)).not.toThrow();
    const all: Recorder[] = [];
    bootScene(all);
    const circles = all.flatMap((r) =>
      r.calls.filter((c) => c.method === 'fillCircle').map((c) => ({ rec: r, args: c.args })),
    );
    const ball = circles.find(
      (c) =>
        c.args[0] === s.ball.position.x + WORLD.offsetX &&
        c.args[1] === s.ball.position.y + WORLD.offsetY &&
        c.args[2] === BALL_RADIUS,
    );
    expect(ball).toBeDefined();
    const tokenLayerDepths = all
      .filter((r) => r.kind === 'graphics' && r !== ball!.rec)
      .map((r) => r.depth);
    expect(ball!.rec.depth).toBeGreaterThan(Math.max(...tokenLayerDepths));
    view.destroy();
  });

  it('draws the ball at the interpolated position when given a frame', () => {
    const view = mountCourt(host);
    const all: Recorder[] = [];
    bootScene(all);
    const s = fixtureMatch(preset);
    view.render(s, frameFrom(s, 0.5, { x: 20, y: 10 }));
    const hit = all.some((r) =>
      r.calls.some(
        (c) =>
          c.method === 'fillCircle' &&
          c.args[0] === s.ball.position.x - 10 + WORLD.offsetX &&
          c.args[1] === s.ball.position.y - 5 + WORLD.offsetY &&
          c.args[2] === BALL_RADIUS,
      ),
    );
    expect(hit).toBe(true);
    view.destroy();
  });

  it('never paints a body beyond the shared footprint', () => {
    const view = mountCourt(host);
    const all: Recorder[] = [];
    bootScene(all);
    const s = fixtureMatch(preset);
    view.render(s);
    const tokenLayer = all.find((r) => r.kind === 'graphics' && r.depth === 10)!;
    const centers = s.athletes.map((a) => ({ x: a.position.x + WORLD.offsetX, y: a.position.y + WORLD.offsetY }));
    const reach = (x: number, y: number) => Math.min(...centers.map((c) => Math.hypot(x - c.x, y - c.y)));
    let shapes = 0;
    let lineWidth = 0;
    for (const c of tokenLayer.calls) {
      if (c.method === 'lineStyle') lineWidth = c.args[0] as number;
      if (c.method === 'fillCircle' || c.method === 'strokeCircle') {
        const [x, y, r] = c.args as number[];
        const outer = r! + (c.method === 'strokeCircle' ? lineWidth / 2 : 0);
        expect(reach(x!, y!) + outer).toBeLessThanOrEqual(BODY_RADIUS + 1e-9);
        shapes += 1;
      }
      if (c.method === 'fillPoints' || c.method === 'strokePoints') {
        const pts = c.args[0] as Vec[];
        const pad = c.method === 'strokePoints' ? lineWidth / 2 : 0;
        for (const pt of pts) expect(reach(pt.x, pt.y) + pad).toBeLessThanOrEqual(BODY_RADIUS + 1e-9);
        shapes += 1;
      }
      expect(['fillRect', 'fillRoundedRect', 'strokeRoundedRect', 'fillEllipse']).not.toContain(c.method);
    }
    expect(shapes).toBeGreaterThanOrEqual(s.athletes.length * 2);
    view.destroy();
  });

  describe('away view draw', () => {
    const flashX = (localSide: 'home' | 'away', scorer: 'home' | 'away') => {
      const view = mountCourt(host);
      const all: Recorder[] = [];
      bootScene(all);
      const s = fixtureMatch(preset);
      s.phase = 'goal';
      s.lastScoringTeam = scorer;
      view.render(s, { ...frameFrom(s, 1, { x: 0, y: 0 }), localSide });
      // goalFlash is the second markers-depth layer (depth 12).
      const flash = all.filter((r) => r.kind === 'graphics' && r.depth === 12)[1]!;
      const rect = flash.calls.find((c) => c.method === 'fillRect')!;
      view.destroy();
      return rect.args[0] as number;
    };

    it('flashes the net on the side the player sees', () => {
      const right = WORLD.offsetX + COURT.width;
      const left = WORLD.offsetX - 20;
      expect(flashX('home', 'home')).toBe(right);
      expect(flashX('home', 'away')).toBe(left);
      expect(flashX('away', 'away')).toBe(right); // the away player scores into the net on their right
      expect(flashX('away', 'home')).toBe(left);
    });
  });

  describe('rollback smoothing', () => {
    const tokenCircleXs = (all: Recorder[]) =>
      new Set(
        all
          .find((r) => r.kind === 'graphics' && r.depth === 10)!
          .calls.filter((c) => c.method === 'fillCircle')
          .map((c) => `${c.args[0]},${c.args[1]}`),
      );
    const run = (smoothing: RenderFrame['smoothing']) => {
      const view = mountCourt(host);
      const all: Recorder[] = [];
      bootScene(all);
      const s = fixtureMatch(preset);
      const home3 = s.athletes.find((a) => a.id === 3)!;
      const x0 = home3.position.x + WORLD.offsetX;
      const y0 = home3.position.y + WORLD.offsetY;
      const frame = (): RenderFrame => ({
        ...frameFrom(s, 1, { x: 0, y: 0 }),
        ...(smoothing ? { smoothing } : {}),
      });
      s.tick = 1;
      view.render(s, frame());
      s.tick = 2;
      home3.position.x += 10; // a rollback correction
      all.forEach((r) => (r.calls.length = 0));
      view.render(s, frame());
      const xs = tokenCircleXs(all);
      view.destroy();
      return { xs, at: (dx: number) => xs.has(`${x0 + dx},${y0}`) };
    };

    it('draws exactly the state when frame.smoothing is absent', () => {
      const { at } = run(undefined);
      expect(at(10)).toBe(true);
      expect(at(0)).toBe(false);
    });

    it('holds a corrected athlete where it was when frame.smoothing is set', () => {
      const { at } = run({ carriedBall: true, athleteBlendTicks: 6 });
      expect(at(0)).toBe(true);
      expect(at(10)).toBe(false);
    });
  });

  describe('debug layer', () => {
    const DEBUG_DEPTH = 15;
    const frameFor = (s: MatchState, debug: boolean | undefined): RenderFrame => ({
      ...frameFrom(s, 0, { x: 0, y: 0 }),
      spectate: true,
      ...(debug === undefined ? {} : { debug }),
    });
    const debugCalls = (all: Recorder[]) =>
      all.filter((r) => r.kind === 'graphics' && r.depth === DEBUG_DEPTH).flatMap((r) => r.calls);
    const drawCalls = (calls: Call[]) =>
      calls.filter((c) => !['clear', 'setDepth', 'lineStyle', 'fillStyle'].includes(c.method));

    it('draws nothing while the overlay is off, and wipes it when it turns off', () => {
      const view = mountCourt(host);
      const all: Recorder[] = [];
      bootScene(all);
      const s = fixtureMatch(preset);
      view.render(s, frameFor(s, undefined));
      view.render(s, frameFor(s, false));
      expect(drawCalls(debugCalls(all))).toHaveLength(0);
      view.render(s, frameFor(s, true));
      expect(drawCalls(debugCalls(all)).length).toBeGreaterThan(0);
      const before = debugCalls(all).length;
      view.render(s, frameFor(s, false));
      const after = debugCalls(all).slice(before);
      expect(after.some((c) => c.method === 'clear')).toBe(true);
      expect(drawCalls(after)).toHaveLength(0);
      view.destroy();
    });

    it('strokes a check-reach circle for every athlete and the carrier trail', () => {
      const view = mountCourt(host);
      const all: Recorder[] = [];
      bootScene(all);
      const s = fixtureMatch(preset);
      view.render(s, frameFor(s, true));
      for (let i = 1; i <= 5; i += 1) {
        s.tick += 1;
        s.ball.position = { x: s.ball.position.x + 6, y: s.ball.position.y };
        view.render(s, frameFor(s, true));
      }
      const calls = debugCalls(all);
      const reach = calls.filter((c) => c.method === 'strokeCircle' && c.args[2] === HITBOX.checkRange);
      expect(reach.length).toBeGreaterThanOrEqual(10);
      expect(calls.some((c) => c.method === 'lineBetween')).toBe(true);
      view.destroy();
    });

    it('draws the pass lane while a pass is in flight', () => {
      const view = mountCourt(host);
      const all: Recorder[] = [];
      bootScene(all);
      const s = fixtureMatch(preset);
      s.ball.intendedReceiverId = 3;
      s.ball.position = { x: 350, y: 220 };
      view.render(s, frameFor(s, true));
      const r = s.athletes.find((a) => a.id === 3)!;
      const lane = debugCalls(all).some(
        (c) =>
          c.method === 'lineBetween' &&
          c.args[0] === 350 + WORLD.offsetX &&
          c.args[1] === 220 + WORLD.offsetY &&
          c.args[2] === r.position.x + WORLD.offsetX &&
          c.args[3] === r.position.y + WORLD.offsetY,
      );
      expect(lane).toBe(true);
      view.destroy();
    });

    it('draws the grace halo outside the body, inside the marker layer', () => {
      const view = mountCourt(host);
      const all: Recorder[] = [];
      bootScene(all);
      const s = fixtureMatch(preset);
      s.athletes.find((a) => a.id === 7)!.graceTicks = FIRST_TOUCH_GRACE_TICKS;
      view.render(s, frameFor(s, false));
      const markers = all.find((r) => r.kind === 'graphics' && r.depth === 12)!;
      const a = s.athletes.find((x) => x.id === 7)!;
      const halo = markers.calls.filter(
        (c) =>
          c.method === 'strokeCircle' &&
          c.args[0] === a.position.x + WORLD.offsetX &&
          c.args[1] === a.position.y + WORLD.offsetY,
      );
      expect(halo.length).toBeGreaterThan(0);
      for (const c of halo) expect(c.args[2] as number).toBeGreaterThan(BODY_RADIUS);
      view.destroy();
    });
  });

  it('draws both goal mouths at the shared dimensions', () => {
    const view = mountCourt(host);
    const all: Recorder[] = [];
    bootScene(all);
    const rects = all.flatMap((r) => r.calls.filter((c) => c.method === 'fillRect'));
    const mouth = GOAL_BOTTOM - GOAL_TOP;
    const goalRects = rects.filter(
      (c) => c.args[1] === GOAL_TOP + WORLD.offsetY && c.args[3] === mouth,
    );
    const xs = goalRects.map((c) => c.args[0] as number);
    expect(xs.some((x) => x < WORLD.offsetX)).toBe(true);
    expect(xs.some((x) => x >= WORLD.offsetX + COURT.width)).toBe(true);
    view.destroy();
  });

  it('destroy tears down the game and its DOM', () => {
    const view = mountCourt(host);
    view.destroy();
    expect(phaserState.games[0]!.destroy).toHaveBeenCalledWith(true);
    expect(host.querySelector('.arena-court-stage')).toBeNull();
    expect(() => view.render(fixtureMatch(preset))).not.toThrow();
  });
});

describe('local seat marker (online play)', () => {
  it('draws the control ring and pass target for the LOCAL seat, not always home', () => {
    const state = fixtureMatch(PRESETS[0]!);
    state.controlledId = { home: 2, away: 7 };
    state.passTargetId = { home: null, away: 9 };
    const frame = { alpha: 0, prev: { athletes: new Map(), ball: { x: 0, y: 0 } }, localSide: 'away' as const };
    const scene = describeCourt(state, { frame });
    expect(scene.tokens.filter((t) => t.controlled).map((t) => t.id)).toEqual([7]);
    expect(scene.tokens.filter((t) => t.passTarget).map((t) => t.id)).toEqual([9]);
    const home = describeCourt(state, { frame: { ...frame, localSide: 'home' as const } });
    expect(home.tokens.filter((t) => t.controlled).map((t) => t.id)).toEqual([2]);
    expect(describeCourt(state).tokens.filter((t) => t.controlled).map((t) => t.id)).toEqual([2]);
  });
});
