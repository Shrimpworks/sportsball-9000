// Phaser court view (Worker C).
//
// Passive: render() stores the latest read-only snapshot and redraws it. Phaser owns
// no input and no match ticks; the browser driver is the only source of advancement.
// describeCourt() is the pure state -> picture mapping and is what tests pin down.
// With a RenderFrame it draws lerp(prev, current, alpha) so motion is smooth between ticks.
import * as Phaser from 'phaser';
import {
  ATHLETE_RADIUS,
  COURT,
  FIRST_TOUCH_GRACE_TICKS,
  FULL_STAMINA,
  GOAL_BOTTOM,
  GOAL_CREASE_MARGIN,
  GOAL_TOP,
} from '../game/config';
import { HITBOX } from '../game/match';
import { createSmoother, type SmoothingView } from './smoothing';
import { flipDir, flipPoint, goalSide, isFlipped } from './flip';
import { keeperHoldView } from './keeper';
import type { CourtView, MatchState, RenderFrame, Team, Vec } from '../game/types';

/** Logical world = court plus a margin that holds the goal nets and boards. */
const MARGIN = 28;
export const WORLD = {
  width: COURT.width + MARGIN * 2,
  height: COURT.height + MARGIN * 2,
  offsetX: MARGIN,
  offsetY: MARGIN,
} as const;

/** Backing-store multiplier so text and edges stay crisp on high-DPI laptops. */
const RENDER_SCALE = 2;

/**
 * Athlete body radius in logical units: the shared ATHLETE_RADIUS the simulation uses for
 * collision, pickup and checks, so the drawn body is the real hit area. Every kit shape fits
 * inside this circle; only the shape inside differs.
 */
export const BODY_RADIUS = ATHLETE_RADIUS;
/** Drawn ball = the simulation's ball hitbox (pickup reach = body + ball). */
export const BALL_RADIUS = HITBOX.ballRadius;
const GOAL_DEPTH = 20;
const BOARD = 6;

const PALETTE = {
  page: 0x111418,
  floor: 0x1d2a24,
  floorBand: 0x21302a,
  lines: 0xdfe7e2,
  boards: 0x8c99a6,
  net: 0x0b0e11,
  ball: 0xffffff,
  ballEdge: 0x000000,
  control: 0xffd23f,
  target: 0xffffff,
  keeperEdge: 0x0b0e11,
  shadow: 0x000000,
  meterBack: 0x0b0e11,
  grace: 0x59e6ff,
  debugTrail: 0xff7ad9,
  debugLane: 0xffffff,
  debugReach: 0xb8c4cf,
} as const;

/** Depth order: court < tokens < numbers < markers < ball < cue. */
const DEPTH = {
  court: 0,
  tokens: 10,
  numbers: 11,
  markers: 12,
  debug: 15,
  ball: 20,
  cue: 30,
} as const;

export type Kit = 'disc' | 'hex';

/** Body outline relative to the athlete center. Its bounding circle is BODY_RADIUS. */
export type BodyShape =
  | { kind: 'circle'; radius: number }
  | { kind: 'polygon'; points: readonly Vec[] };

export type TokenSpec = {
  id: number;
  team: Team;
  x: number;
  y: number;
  facing: Vec;
  color: string;
  kit: Kit;
  /** Footprint radius (= BODY_RADIUS). */
  radius: number;
  /** Outer boundary of the body; touches the footprint circle. */
  shape: BodyShape;
  /** Edge stroke width, drawn inside the boundary. */
  edgeWidth: number;
  number: number;
  keeper: boolean;
  controlled: boolean;
  passTarget: boolean;
  recovering: boolean;
  carrier: boolean;
  /** 0..1 sprint stamina (drawn as a meter on the controlled athlete). */
  stamina: number;
  /** Controlled athlete is sprinting (see createSprintTracker). Always false for others. */
  sprinting: boolean;
  /** 0..1 first-touch grace left (1 = just caught the pass, 0 = unprotected). */
  grace: number;
  /** 0..1 of the keeper hold left, only on the local seat's controlled, holding keeper; else 0. */
  hold: number;
};

export type DescribeOptions = {
  /** Interpolate between the previous tick and the current state. */
  frame?: RenderFrame;
  /** Whether the controlled athlete is sprinting this tick. */
  sprinting?: boolean;
  /** Recent ball path in court space (createTrailTracker); drawn only with frame.debug. */
  trail?: readonly Vec[];
  /** Rollback visual smoothing (smoothing.ts); absent = draw exactly the state. */
  smoothing?: SmoothingView;
};

/** Spectate debug overlay, in world space. Only built when frame.debug is true. */
export type DebugScene = {
  /** Recent ball positions, oldest first. */
  trail: Vec[];
  /** Pass in flight: from the ball to the intended receiver. */
  passLane: { from: Vec; to: Vec; receiverId: number } | null;
  /** Check reach (HITBOX.checkRange) around every athlete. `grace` = cannot be checked now. */
  checkCircles: { id: number; team: Team; x: number; y: number; radius: number; grace: boolean }[];
};

export type CourtScene = {
  tokens: TokenSpec[];
  ball: { x: number; y: number; carried: boolean };
  /** `side` is the net that flashes, as seen by the local player (mirrored for the away seat). */
  goalCue: { text: string; team: Team; color: string; side: 'left' | 'right' } | null;
  debug: DebugScene | null;
};

const KIT: Record<Team, Kit> = { home: 'disc', away: 'hex' };

/** Flat-top hexagon with every vertex on the footprint circle. */
const HEX_POINTS: readonly Vec[] = Array.from({ length: 6 }, (_, i) => ({
  x: BODY_RADIUS * Math.cos((Math.PI / 3) * i),
  y: BODY_RADIUS * Math.sin((Math.PI / 3) * i),
}));

const SHAPES: Record<Kit, BodyShape> = {
  disc: { kind: 'circle', radius: BODY_RADIUS },
  hex: { kind: 'polygon', points: HEX_POINTS },
};

const EDGE = { field: 2, keeper: 3.5 } as const;

/** Shirt number within the athlete's side: keeper 1, outfielders 2-5 by stable ID. */
export function jerseyNumber(state: Readonly<MatchState>, id: number): number {
  const athlete = state.athletes.find((a) => a.id === id);
  if (!athlete) return 0;
  const side = state.athletes
    .filter((a) => a.team === athlete.team)
    .slice()
    .sort((a, b) => (a.role === b.role ? a.id - b.id : a.role === 'keeper' ? -1 : 1));
  return side.findIndex((a) => a.id === id) + 1;
}

const clamp01 = (n: number): number => (n < 0 ? 0 : n > 1 ? 1 : n);

/** Remaining first-touch grace as 0..1 (fades as the countdown runs out). */
export function graceStrength(graceTicks: number): number {
  return clamp01(graceTicks / FIRST_TOUCH_GRACE_TICKS);
}

const TRAIL_MAX_POINTS = 90;
/** A ball jump bigger than any real tick of travel means a kickoff reset, not motion. */
const TRAIL_TELEPORT = 80;

/**
 * The court's own ball-path history for the debug overlay (the match state keeps none).
 * One point per simulation tick, not per render frame; cleared on a new match, a rewound tick,
 * any non-playing phase (goal stoppage) and a kickoff teleport. Returns copies, court space.
 */
export function createTrailTracker(maxPoints: number = TRAIL_MAX_POINTS): {
  update(state: Readonly<MatchState>): Vec[];
  reset(): void;
} {
  let points: Vec[] = [];
  let lastState: Readonly<MatchState> | null = null;
  let lastTick = -1;
  return {
    update(state) {
      if (state !== lastState || state.tick < lastTick || state.phase !== 'playing') {
        points = [];
        lastState = state;
        lastTick = state.tick;
        if (state.phase !== 'playing') return [];
      }
      if (state.tick !== lastTick || points.length === 0) {
        const p = state.ball.position;
        const last = points.at(-1);
        if (last && Math.hypot(p.x - last.x, p.y - last.y) > TRAIL_TELEPORT) points = [];
        points.push({ x: p.x, y: p.y });
        if (points.length > maxPoints) points.splice(0, points.length - maxPoints);
        lastTick = state.tick;
      }
      return points.map((q) => ({ x: q.x, y: q.y }));
    },
    reset() {
      points = [];
      lastState = null;
      lastTick = -1;
    },
  };
}

/** Linear interpolation from `prev` to `current`; missing `prev` draws `current`. */
export function lerpVec(prev: Vec | undefined, current: Vec, alpha: number): Vec {
  if (!prev) return { x: current.x, y: current.y };
  const t = clamp01(alpha);
  if (t === 1) return { x: current.x, y: current.y };
  return { x: prev.x + (current.x - prev.x) * t, y: prev.y + (current.y - prev.y) * t };
}

export function describeCourt(
  state: Readonly<MatchState>,
  options: DescribeOptions = {},
): CourtScene {
  const { preset, ball } = state;
  const { frame, sprinting = false, smoothing } = options;
  // AI-vs-AI: no human, so no control ring, pass target or sprint cue.
  const human = frame?.spectate !== true;
  // Online play: the ring, pass target and sprint cue follow the LOCAL player's seat (default home).
  const local: Team = frame?.localSide ?? 'home';
  // Away seat: everything is computed in sim space, then drawn mirrored (see flip.ts).
  const flipped = isFlipped(frame?.localSide);
  const holdView = human ? keeperHoldView(state, local) : null;
  const world = (p: Vec): Vec => {
    const f = flipPoint(p, flipped);
    return { x: f.x + WORLD.offsetX, y: f.y + WORLD.offsetY };
  };
  const at = (prev: Vec | undefined, current: Vec): Vec =>
    frame ? lerpVec(prev, current, frame.alpha) : current;
  const simPos = new Map<number, Vec>();
  const tokens = state.athletes.map<TokenSpec>((a) => {
    const base = at(frame?.prev.athletes.get(a.id), a.position);
    const shift = smoothing?.athleteOffsets.get(a.id);
    const p = shift ? { x: base.x + shift.x, y: base.y + shift.y } : base;
    simPos.set(a.id, p);
    const w = world(p);
    return {
      id: a.id,
      team: a.team,
      x: w.x,
      y: w.y,
      facing: flipDir(a.facing, flipped),
      color: preset[a.team].color,
      kit: KIT[a.team],
      radius: BODY_RADIUS,
      shape: SHAPES[KIT[a.team]],
      edgeWidth: a.role === 'keeper' ? EDGE.keeper : EDGE.field,
      number: jerseyNumber(state, a.id),
      keeper: a.role === 'keeper',
      controlled: human && a.id === state.controlledId[local],
      passTarget: human && a.id === state.passTargetId[local],
      recovering: a.recoveryTicks > 0,
      carrier: a.id === ball.carrierId,
      stamina: a.stamina,
      sprinting: human && sprinting && a.id === state.controlledId[local],
      grace: graceStrength(a.graceTicks),
      hold: holdView && a.id === state.controlledId[local] ? holdView.fraction : 0,
    };
  });
  let ballAt = at(frame?.prev.ball, ball.position);
  if (smoothing) {
    const carrierPos = ball.carrierId === null ? undefined : simPos.get(ball.carrierId);
    if (carrierPos && smoothing.carriedDir) {
      // Carried: the carrier's displayed position plus the eased carry direction.
      ballAt = {
        x: carrierPos.x + smoothing.carriedDir.x * HITBOX.carryOffset,
        y: carrierPos.y + smoothing.carriedDir.y * HITBOX.carryOffset,
      };
    } else {
      ballAt = { x: ballAt.x + smoothing.ballOffset.x, y: ballAt.y + smoothing.ballOffset.y };
    }
  }
  const goalCue =
    state.phase === 'goal' && state.lastScoringTeam
      ? {
          text: `GOAL! ${preset[state.lastScoringTeam].name}`,
          team: state.lastScoringTeam,
          color: preset[state.lastScoringTeam].color,
          side: goalSide(state.lastScoringTeam, flipped),
        }
      : null;
  const ballWorld = world(ballAt);
  return {
    tokens,
    ball: { ...ballWorld, carried: ball.carrierId !== null },
    goalCue,
    debug: frame?.debug === true ? describeDebug(state, tokens, ballWorld, options.trail ?? [], world) : null,
  };
}

function describeDebug(
  state: Readonly<MatchState>,
  tokens: readonly TokenSpec[],
  ballWorld: Vec,
  trail: readonly Vec[],
  world: (p: Vec) => Vec,
): DebugScene {
  const receiver =
    state.ball.carrierId === null && state.ball.intendedReceiverId !== null
      ? tokens.find((t) => t.id === state.ball.intendedReceiverId)
      : undefined;
  return {
    trail: trail.map((p) => world(p)),
    passLane: receiver
      ? { from: ballWorld, to: { x: receiver.x, y: receiver.y }, receiverId: receiver.id }
      : null,
    checkCircles: tokens.map((t) => ({
      id: t.id,
      team: t.team,
      x: t.x,
      y: t.y,
      radius: HITBOX.checkRange,
      grace: t.grace > 0,
    })),
  };
}

/**
 * Infers sprinting for the controlled athlete from its stamina falling tick to tick (only
 * sprint drains stamina). The answer is held between ticks so extra render frames do not
 * flicker, and resets on a new match or a control switch.
 */
export function createSprintTracker(): { update(state: Readonly<MatchState>, side?: Team): boolean } {
  let lastState: Readonly<MatchState> | null = null;
  let lastId = -1;
  let lastTick = -1;
  let lastStamina = FULL_STAMINA;
  let sprinting = false;
  return {
    update(state, side: Team = 'home') {
      const athlete = state.athletes.find((a) => a.id === state.controlledId[side]);
      if (!athlete) return false;
      if (state !== lastState || athlete.id !== lastId || state.tick < lastTick) {
        lastState = state;
        lastId = athlete.id;
        lastTick = state.tick;
        lastStamina = athlete.stamina;
        sprinting = false;
        return false;
      }
      if (state.tick !== lastTick) {
        sprinting = athlete.stamina < lastStamina - 1e-9;
        lastTick = state.tick;
        lastStamina = athlete.stamina;
      }
      return sprinting;
    },
  };
}

const STAMINA_COLORS = { ok: '#5ee08a', warn: '#ffb020', empty: '#ff5c5c' } as const;

/** Stamina meter color: healthy above half, warning above a fifth, empty below. */
export function staminaColor(stamina: number): string {
  if (stamina > 0.5) return STAMINA_COLORS.ok;
  if (stamina > 0.2) return STAMINA_COLORS.warn;
  return STAMINA_COLORS.empty;
}

const hex = (color: string): number => Number.parseInt(color.replace('#', ''), 16);

/** Relative luminance check: dark text on light kits, light text on dark kits. */
function inkFor(color: string): string {
  const n = hex(color);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return 0.299 * r + 0.587 * g + 0.114 * b > 160 ? '#0b0e11' : '#ffffff';
}

function drawCourt(g: Phaser.GameObjects.Graphics): void {
  const { offsetX: ox, offsetY: oy } = WORLD;
  const { width: w, height: h } = COURT;
  const mouth = GOAL_BOTTOM - GOAL_TOP;

  // Boards around the floor.
  g.fillStyle(PALETTE.boards, 1);
  g.fillRoundedRect(ox - BOARD, oy - BOARD, w + BOARD * 2, h + BOARD * 2, 10);

  // Floor with subtle bands so motion reads against it.
  g.fillStyle(PALETTE.floor, 1);
  g.fillRect(ox, oy, w, h);
  g.fillStyle(PALETTE.floorBand, 1);
  for (let i = 1; i < 8; i += 2) g.fillRect(ox + (w / 8) * i, oy, w / 8, h);

  // Goal nets cut through the boards; mouth spans GOAL_TOP..GOAL_BOTTOM.
  g.fillStyle(PALETTE.net, 1);
  g.fillRect(ox - GOAL_DEPTH, GOAL_TOP + oy, GOAL_DEPTH, mouth);
  g.fillRect(ox + w, GOAL_TOP + oy, GOAL_DEPTH, mouth);
  g.lineStyle(1, PALETTE.lines, 0.25);
  for (let y = GOAL_TOP + 8; y < GOAL_BOTTOM; y += 8) {
    g.lineBetween(ox - GOAL_DEPTH, y + oy, ox, y + oy);
    g.lineBetween(ox + w, y + oy, ox + w + GOAL_DEPTH, y + oy);
  }

  // Markings.
  g.lineStyle(3, PALETTE.lines, 0.8);
  g.strokeRect(ox, oy, w, h);
  g.lineBetween(ox + w / 2, oy, ox + w / 2, oy + h);
  g.strokeCircle(ox + w / 2, oy + h / 2, 70);
  g.fillStyle(PALETTE.lines, 0.8);
  g.fillCircle(ox + w / 2, oy + h / 2, 4);
  // Goal creases.
  g.strokeRect(ox, GOAL_TOP + oy - GOAL_CREASE_MARGIN, 70, mouth + 2 * GOAL_CREASE_MARGIN);
  g.strokeRect(ox + w - 70, GOAL_TOP + oy - GOAL_CREASE_MARGIN, 70, mouth + 2 * GOAL_CREASE_MARGIN);

  // Posts.
  g.fillStyle(PALETTE.lines, 1);
  for (const x of [ox, ox + w]) {
    g.fillCircle(x, GOAL_TOP + oy, 4);
    g.fillCircle(x, GOAL_BOTTOM + oy, 4);
  }
}

/** Body drawn strictly inside its footprint: fill to the boundary, stroke inset by half its width. */
function drawToken(g: Phaser.GameObjects.Graphics, t: TokenSpec): void {
  const alpha = t.recovering ? 0.45 : 1;
  const w = t.edgeWidth;
  g.fillStyle(hex(t.color), alpha);
  g.lineStyle(w, t.keeper ? PALETTE.keeperEdge : PALETTE.lines, alpha);
  if (t.shape.kind === 'circle') {
    g.fillCircle(t.x, t.y, t.shape.radius);
    g.strokeCircle(t.x, t.y, t.shape.radius - w / 2);
  } else {
    // Phaser 4 types fillPoints/strokePoints as Vector2[], but both only read .x and .y, so plain points are fine.
    const outer = t.shape.points.map((p) => ({ x: t.x + p.x, y: t.y + p.y })) as Phaser.Math.Vector2[];
    const k = (t.radius - w / 2) / t.radius;
    const inset = t.shape.points.map((p) => ({ x: t.x + p.x * k, y: t.y + p.y * k })) as Phaser.Math.Vector2[];
    g.fillPoints(outer, true);
    g.strokePoints(inset, true);
  }
}

function drawMarkers(g: Phaser.GameObjects.Graphics, t: TokenSpec): void {
  if (t.grace > 0) {
    // First-touch grace: a cyan halo hugging the body that fades as the protection runs out.
    const r = BODY_RADIUS + 3.5;
    g.fillStyle(PALETTE.grace, 0.14 * t.grace);
    g.fillCircle(t.x, t.y, r);
    g.lineStyle(2.5, PALETTE.grace, 0.35 + 0.65 * t.grace);
    g.strokeCircle(t.x, t.y, r);
  }
  if (t.controlled) {
    const r = BODY_RADIUS + 7;
    g.lineStyle(4, PALETTE.control, 1);
    g.strokeCircle(t.x, t.y, r);
    // Facing chevron just outside the ring.
    const fx = t.facing.x || 1;
    const fy = t.facing.y;
    const len = Math.hypot(fx, fy) || 1;
    const ux = fx / len;
    const uy = fy / len;
    const tipX = t.x + ux * (r + 10);
    const tipY = t.y + uy * (r + 10);
    const baseX = t.x + ux * (r + 2);
    const baseY = t.y + uy * (r + 2);
    g.fillStyle(PALETTE.control, 1);
    g.fillTriangle(tipX, tipY, baseX - uy * 6, baseY + ux * 6, baseX + uy * 6, baseY - ux * 6);
    if (t.sprinting) {
      // Speed streaks trailing opposite the facing direction.
      g.lineStyle(3, PALETTE.control, 0.75);
      for (const side of [-7, 0, 7]) {
        const sx = t.x - ux * (r + 4) - uy * side;
        const sy = t.y - uy * (r + 4) + ux * side;
        const len2 = side === 0 ? 16 : 10;
        g.lineBetween(sx, sy, sx - ux * len2, sy - uy * len2);
      }
    }
    if (t.hold > 0) {
      // Keeper hold timer: a bar under the held keeper that drains over the hold (green, amber, red).
      const w = 34;
      const h = 5;
      const top = t.y + r + 6;
      g.fillStyle(PALETTE.meterBack, 0.85);
      g.fillRect(t.x - w / 2 - 1, top - 1, w + 2, h + 2);
      g.fillStyle(hex(staminaColor(t.hold)), 1);
      g.fillRect(t.x - w / 2, top, w * clamp01(t.hold), h);
    }
    if (t.sprinting || t.stamina < FULL_STAMINA - 1e-6) {
      // Stamina meter under the token (below the hold bar when both show).
      const w = 34;
      const h = 5;
      const top = t.y + r + (t.hold > 0 ? 15 : 6);
      g.fillStyle(PALETTE.meterBack, 0.85);
      g.fillRect(t.x - w / 2 - 1, top - 1, w + 2, h + 2);
      g.fillStyle(hex(staminaColor(t.stamina)), 1);
      g.fillRect(t.x - w / 2, top, w * clamp01(t.stamina), h);
    }
  }
  if (t.passTarget) {
    // Dashed outline: distinct from the solid control ring.
    const r = BODY_RADIUS + 6;
    const dashes = 12;
    g.lineStyle(3, PALETTE.target, 0.95);
    for (let i = 0; i < dashes; i += 1) {
      const a0 = (i / dashes) * Math.PI * 2;
      g.beginPath();
      g.arc(t.x, t.y, r, a0, a0 + (Math.PI * 2) / dashes / 2);
      g.strokePath();
    }
  }
}

function drawBall(g: Phaser.GameObjects.Graphics, ball: CourtScene['ball']): void {
  g.fillStyle(PALETTE.shadow, 0.4);
  g.fillCircle(ball.x + 2, ball.y + 3, BALL_RADIUS);
  g.fillStyle(PALETTE.ball, 1);
  g.fillCircle(ball.x, ball.y, BALL_RADIUS);
  g.lineStyle(2.5, PALETTE.ballEdge, 1);
  g.strokeCircle(ball.x, ball.y, BALL_RADIUS);
}

function drawDebug(g: Phaser.GameObjects.Graphics, debug: DebugScene | null): void {
  g.clear();
  if (!debug) return;
  for (const c of debug.checkCircles) {
    g.lineStyle(c.grace ? 2 : 1, c.grace ? PALETTE.grace : PALETTE.debugReach, c.grace ? 0.9 : 0.28);
    g.strokeCircle(c.x, c.y, c.radius);
  }
  // Carrier / ball path: fades toward the oldest point.
  const n = debug.trail.length;
  for (let i = 1; i < n; i += 1) {
    const a = debug.trail[i - 1]!;
    const b = debug.trail[i]!;
    g.lineStyle(2.5, PALETTE.debugTrail, 0.15 + 0.8 * (i / n));
    g.lineBetween(a.x, a.y, b.x, b.y);
  }
  if (debug.passLane) {
    const { from, to } = debug.passLane;
    g.lineStyle(2, PALETTE.debugLane, 0.9);
    g.lineBetween(from.x, from.y, to.x, to.y);
    g.lineStyle(2, PALETTE.debugLane, 0.9);
    g.strokeCircle(to.x, to.y, BODY_RADIUS + 9);
  }
}

type Layers = {
  debug: Phaser.GameObjects.Graphics;
  tokens: Phaser.GameObjects.Graphics;
  markers: Phaser.GameObjects.Graphics;
  ball: Phaser.GameObjects.Graphics;
  goalFlash: Phaser.GameObjects.Graphics;
  numbers: Map<number, Phaser.GameObjects.Text>;
  cue: Phaser.GameObjects.Text;
  scene: Phaser.Scene;
};

const textStyle = (size: number, color: string): Phaser.Types.GameObjects.Text.TextStyle => ({
  fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
  fontSize: `${size}px`,
  fontStyle: 'bold',
  color,
});

function paint(layers: Layers, state: Readonly<MatchState>, options: DescribeOptions): void {
  const picture = describeCourt(state, options);
  layers.tokens.clear();
  layers.markers.clear();
  layers.ball.clear();
  layers.goalFlash.clear();
  drawDebug(layers.debug, picture.debug);

  const seen = new Set<number>();
  for (const t of picture.tokens) {
    drawToken(layers.tokens, t);
    drawMarkers(layers.markers, t);
    seen.add(t.id);
    let label = layers.numbers.get(t.id);
    if (!label) {
      label = layers.scene.add
        .text(t.x, t.y, '', textStyle(13, '#ffffff'))
        .setOrigin(0.5, 0.5)
        .setDepth(DEPTH.numbers)
        .setResolution(RENDER_SCALE);
      layers.numbers.set(t.id, label);
    }
    const text = String(t.number);
    if (label.text !== text) label.setText(text);
    const ink = inkFor(t.color);
    // Text setters re-rasterize; only touch them when the value changes.
    if (label.style.color !== ink) label.setColor(ink);
    label.setPosition(t.x, t.y + 0.5);
    label.setAlpha(t.recovering ? 0.6 : 1);
    label.setVisible(true);
  }
  for (const [id, label] of layers.numbers) if (!seen.has(id)) label.setVisible(false);

  drawBall(layers.ball, picture.ball);

  if (picture.goalCue) {
    const { offsetX: ox, offsetY: oy } = WORLD;
    const x = picture.goalCue.side === 'right' ? ox + COURT.width : ox - GOAL_DEPTH;
    layers.goalFlash.fillStyle(hex(picture.goalCue.color), 0.85);
    layers.goalFlash.fillRect(x, GOAL_TOP + oy, GOAL_DEPTH, GOAL_BOTTOM - GOAL_TOP);
    if (layers.cue.text !== picture.goalCue.text || layers.cue.style.stroke !== picture.goalCue.color) {
      layers.cue.setText(picture.goalCue.text);
      layers.cue.setStroke(picture.goalCue.color, 8);
    }
    layers.cue.setVisible(true);
  } else {
    layers.cue.setVisible(false);
  }
}

/** Mount the court canvas into `host` (the session passes its .arena-court layer). */
export function mountCourt(host: HTMLElement): CourtView {
  const wrapper = document.createElement('div');
  wrapper.className = 'arena-court-stage';
  host.append(wrapper);

  let latest: Readonly<MatchState> | null = null;
  let latestOptions: DescribeOptions = {};
  const sprint = createSprintTracker();
  const smoother = createSmoother();
  const trail = createTrailTracker();
  let layers: Layers | null = null;
  let destroyed = false;

  const game = new Phaser.Game({
    type: Phaser.AUTO,
    parent: wrapper,
    backgroundColor: PALETTE.page,
    banner: false,
    // Passive view: the lead's keyboard handler owns input, the driver owns time.
    input: { keyboard: false, mouse: false, touch: false, gamepad: false },
    audio: { noAudio: true },
    render: { antialias: true },
    scale: {
      mode: Phaser.Scale.FIT,
      autoCenter: Phaser.Scale.CENTER_BOTH,
      width: WORLD.width * RENDER_SCALE,
      height: WORLD.height * RENDER_SCALE,
    },
    scene: {
      key: 'court',
      create(this: Phaser.Scene) {
        const cam = this.cameras.main;
        cam.setZoom(RENDER_SCALE);
        cam.centerOn(WORLD.width / 2, WORLD.height / 2);
        drawCourt(this.add.graphics().setDepth(DEPTH.court));
        layers = {
          scene: this,
          tokens: this.add.graphics().setDepth(DEPTH.tokens),
          markers: this.add.graphics().setDepth(DEPTH.markers),
          debug: this.add.graphics().setDepth(DEPTH.debug),
          goalFlash: this.add.graphics().setDepth(DEPTH.markers),
          ball: this.add.graphics().setDepth(DEPTH.ball),
          numbers: new Map(),
          cue: this.add
            .text(WORLD.width / 2, WORLD.height / 2 - 90, '', textStyle(44, '#ffffff'))
            .setOrigin(0.5, 0.5)
            .setDepth(DEPTH.cue)
            .setResolution(RENDER_SCALE)
            .setVisible(false),
        };
        if (latest) paint(layers, latest, latestOptions);
      },
    },
  });

  return {
    render(state: Readonly<MatchState>, frame?: RenderFrame): void {
      if (destroyed) return;
      latest = state;
      latestOptions = {
        frame,
        sprinting: sprint.update(state, frame?.localSide ?? 'home'),
        // The path is only kept while the overlay is on, so toggling it on starts fresh.
        trail: frame?.debug === true ? trail.update(state) : undefined,
        smoothing: frame?.smoothing ? smoother.update(state, frame.smoothing, performance.now()) : undefined,
      };
      if (!frame?.smoothing) smoother.reset();
      if (frame?.debug !== true) trail.reset();
      if (layers) paint(layers, state, latestOptions);
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      layers = null;
      latest = null;
      game.destroy(true);
      wrapper.remove();
    },
  };
}
