// Keyboard input -> Intent. Owned by the lead.
//
// Layout (CONTROL_LEGEND in config.ts):
//   WASD / arrows  move and aim         Shift  tap = toggle sprint, hold = sprint while held
//   Space          pass (with ball) / switch (without)
//   J              shoot (with ball) / check (without)
//   K              pass (explicit)      L      switch (explicit)
// Hidden aliases for shoot/check: E, Enter, NumpadEnter (not shown in any legend).
// The simulation resolves context (a pass from a non-carrier is a switch request).
//
// Movement and sprint are held state; action keys are edges (one action per physical press).
// The driver samples once per simulation tick; sampling consumes the pending edge.
//
// Sprint supports two styles (holding Shift together with W/A/S/D is awkward):
//   - HOLD Shift: sprint while it is down (the original behaviour, unchanged);
//   - TAP Shift (down and up within SPRINT_TAP_MS, no other mapped key pressed meanwhile): toggles a LATCHED
//     sprint. While latched, sprint applies whenever the player is moving. The latch clears when the player has
//     stood still for SPRINT_LATCH_GRACE_MS, when the controlled athlete is exhausted, when control moves to
//     another athlete (pass reception, manual or auto switch, keeper hand-off, kickoff; both via noteControlled),
//     on another tap, and whenever input is cleared (blur, pause, screen change, new match). Holding Shift is
//     unaffected: a held sprint carries on with whoever is controlled.
// This lives entirely in the input layer: Intent.sprint stays a plain boolean, so the simulation and the
// online input frames are unchanged.

import type { Action, Intent, Vec } from './game/types';

export interface InputHandle {
  /** Current movement, sprint, plus at most one pending action (consumed by this call). */
  sample(): Intent;
  /** The same intent WITHOUT consuming the pending action (diagnostics / HUD). */
  peek(): Intent;
  /** Currently held mapped key codes. */
  heldKeys(): string[];
  /** Drop held keys, pending edges and any latched sprint. */
  clear(): void;
  /**
   * The controlled athlete (id and stamina 0..1), reported each tick by the driver after stepping. A latched
   * sprint belongs to one athlete's run: it clears when that athlete is exhausted or control moves to another.
   */
  noteControlled(athleteId: number, stamina: number): void;
  /** Is sprint currently latched (toggled on by a Shift tap)? For HUD hints and diagnostics. */
  sprintLatched(): boolean;
  /** While playing, mapped keys are captured (no page scroll) and actions queue. */
  setPlaying(active: boolean): void;
  destroy(): void;
}

type Dir = 'up' | 'down' | 'left' | 'right';

const MOVE_KEYS: Readonly<Record<string, Dir>> = {
  KeyW: 'up',
  ArrowUp: 'up',
  KeyS: 'down',
  ArrowDown: 'down',
  KeyA: 'left',
  ArrowLeft: 'left',
  KeyD: 'right',
  ArrowRight: 'right',
};

/**
 * Physical key (KeyboardEvent.code) -> action: the one table to change, or later to rebind from
 * a lobby screen. CONTROL_LEGEND in config.ts must describe the primary keys here.
 */
export const ACTION_KEYS: Readonly<Record<string, Action>> = {
  Space: 'pass',
  KeyJ: 'shootOrCheck',
  KeyK: 'pass',
  KeyL: 'switch',
  // Hidden aliases for shoot/check (the old primary keys); never shown in a legend.
  KeyE: 'shootOrCheck',
  Enter: 'shootOrCheck',
  NumpadEnter: 'shootOrCheck',
};

/** Physical keys that sprint (hold) or toggle the sprint latch (tap). Rebindable later. */
export const SPRINT_KEYS: ReadonlySet<string> = new Set(['ShiftLeft', 'ShiftRight']);

/** A Shift press shorter than this (with no other key pressed meanwhile) is a TAP: it toggles the latched sprint. */
export const SPRINT_TAP_MS = 250;
/** A latched sprint ends once the player has not been moving for this long. */
export const SPRINT_LATCH_GRACE_MS = 400;

/** Highest priority first. */
export const ACTION_PRIORITY: readonly Action[] = ['switch', 'shootOrCheck', 'pass'];

/** Pure helper: unit vector (or zero) from held directions. */
export function moveFromDirs(dirs: ReadonlySet<Dir>): Vec {
  const x = (dirs.has('right') ? 1 : 0) - (dirs.has('left') ? 1 : 0);
  const y = (dirs.has('down') ? 1 : 0) - (dirs.has('up') ? 1 : 0);
  if (x === 0 && y === 0) return { x: 0, y: 0 };
  const len = Math.hypot(x, y);
  return { x: x / len, y: y / len };
}

export type KeyReport = {
  type: 'down' | 'up';
  code: string;
  repeat: boolean;
  /** Did mountInput act on it (held key added/removed or action queued)? */
  accepted: boolean;
  /** Why not accepted: 'modifier' | 'notPlaying' | 'repeat' | 'notHeld'. */
  reason?: string;
};

export type InputOptions = {
  /** DEV diagnostics: called for every MAPPED key event (never for unmapped keys). */
  onKey?: (r: KeyReport) => void;
  /** Clear held keys on window blur (default true). Online play handles blur itself. */
  clearOnBlur?: boolean;
  /** Monotonic clock in ms (default performance.now); tests inject a fake one. */
  now?: () => number;
};

export function mountInput(target: Window, options: InputOptions = {}): InputHandle {
  const clearOnBlur = options.clearOnBlur ?? true;
  const now = options.now ?? (() => performance.now());
  /** Held key codes (not directions) so W + ArrowUp release independently. */
  const held = new Set<string>();
  const pending = new Set<Action>();
  let playing = false;
  // Sprint latch (see the header comment).
  let latched = false;
  /** The Shift press that may turn out to be a tap: when it started, and whether another key was pressed meanwhile. */
  let tap: { at: number; tainted: boolean } | null = null;
  /** The last time the player was (or became) moving, for the latch grace. */
  let lastMoveAt = 0;
  /** The controlled athlete last reported by the driver (null until the first report after a clear). */
  let controlledId: number | null = null;

  const report = options.onKey;
  const onKeyDown = (e: KeyboardEvent): void => {
    const dir = MOVE_KEYS[e.code];
    const action = ACTION_KEYS[e.code];
    const sprint = SPRINT_KEYS.has(e.code);
    const mapped = !!dir || !!action || sprint;
    if (e.ctrlKey || e.metaKey || e.altKey) {
      if (mapped) report?.({ type: 'down', code: e.code, repeat: e.repeat, accepted: false, reason: 'modifier' });
      return;
    }
    if (!mapped) return;
    if (!playing) {
      report?.({ type: 'down', code: e.code, repeat: e.repeat, accepted: false, reason: 'notPlaying' });
      return;
    }
    e.preventDefault();
    if (!e.repeat) {
      if (sprint && !tap && !anyShiftHeld()) tap = { at: now(), tainted: false };
      else if (!sprint && tap) tap.tainted = true; // another key was pressed while Shift is down: Shift is being HELD, not tapped
    }
    if (dir || sprint) {
      held.add(e.code);
      report?.({ type: 'down', code: e.code, repeat: e.repeat, accepted: true });
    } else if (action && !e.repeat) {
      pending.add(action);
      report?.({ type: 'down', code: e.code, repeat: false, accepted: true });
    } else {
      report?.({ type: 'down', code: e.code, repeat: e.repeat, accepted: false, reason: 'repeat' });
    }
  };

  const onKeyUp = (e: KeyboardEvent): void => {
    if (report && (MOVE_KEYS[e.code] || ACTION_KEYS[e.code] || SPRINT_KEYS.has(e.code))) {
      const had = held.has(e.code) || !!ACTION_KEYS[e.code]; // action keys are edges, not held state
      report({ type: 'up', code: e.code, repeat: false, accepted: had, ...(had ? {} : { reason: 'notHeld' }) });
    }
    held.delete(e.code);
    if (SPRINT_KEYS.has(e.code) && tap && !anyShiftHeld()) {
      if (playing && !tap.tainted && now() - tap.at < SPRINT_TAP_MS) {
        latched = !latched;
        lastMoveAt = now();
      }
      tap = null;
    }
    if (playing && (MOVE_KEYS[e.code] || ACTION_KEYS[e.code] || SPRINT_KEYS.has(e.code))) {
      e.preventDefault();
    }
  };

  const anyShiftHeld = (): boolean => [...held].some((c) => SPRINT_KEYS.has(c));

  const clear = (): void => {
    held.clear();
    pending.clear();
    latched = false;
    tap = null;
    controlledId = null;
  };

  /** Directions currently held, and the sprint flag for this instant (also expires a latch that has gone stale). */
  const read = (): { dirs: Set<Dir>; sprint: boolean } => {
    const dirs = new Set<Dir>();
    for (const code of held) {
      const dir = MOVE_KEYS[code];
      if (dir) dirs.add(dir);
    }
    const t = now();
    const moving = moveFromDirs(dirs).x !== 0 || moveFromDirs(dirs).y !== 0;
    if (moving) lastMoveAt = t;
    else if (latched && t - lastMoveAt > SPRINT_LATCH_GRACE_MS) latched = false;
    return { dirs, sprint: anyShiftHeld() || (latched && moving) };
  };

  // Key-ups are lost when focus leaves; never let a key stick.
  const onBlur = (): void => {
    if (clearOnBlur) clear();
  };

  target.addEventListener('keydown', onKeyDown);
  target.addEventListener('keyup', onKeyUp);
  target.addEventListener('blur', onBlur);

  return {
    sample(): Intent {
      const { dirs, sprint } = read();
      const intent: Intent = { move: moveFromDirs(dirs) };
      const action = ACTION_PRIORITY.find((a) => pending.has(a));
      pending.clear();
      if (action) intent.action = action;
      if (sprint) intent.sprint = true;
      return intent;
    },
    peek(): Intent {
      const { dirs, sprint } = read();
      const intent: Intent = { move: moveFromDirs(dirs) };
      const action = ACTION_PRIORITY.find((a) => pending.has(a));
      if (action) intent.action = action;
      if (sprint) intent.sprint = true;
      return intent;
    },
    noteControlled(athleteId: number, stamina: number): void {
      // Control moved (pass received, switch, keeper hand-off, kickoff): the new athlete does not inherit the latch.
      if (controlledId !== null && athleteId !== controlledId) latched = false;
      controlledId = athleteId;
      if (latched && stamina <= 0) latched = false; // exhausted: the latch ends (the sim would otherwise restart the sprint on its own)
    },
    sprintLatched(): boolean {
      read(); // expires a stale latch first
      return latched;
    },
    heldKeys(): string[] {
      return [...held];
    },
    clear,
    setPlaying(active: boolean): void {
      playing = active;
      clear();
    },
    destroy(): void {
      target.removeEventListener('keydown', onKeyDown);
      target.removeEventListener('keyup', onKeyUp);
      target.removeEventListener('blur', onBlur);
      clear();
    },
  };
}
