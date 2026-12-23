// Away view flip (presentation only). The simulation always has home attacking right (x = 960)
// and away attacking left (x = 0). When the LOCAL player sits on the away seat, the court is drawn
// mirrored left-right, so they also attack to the right, with the same controls and UI as home.
// This module is the single definition of that mirror for the view; the input side mirrors move.x
// with the symmetry helpers in src/game/symmetry.ts.
import { COURT } from '../game/config';
import type { Team, Vec } from '../game/types';

/** The view is mirrored only for the away seat (spectate and solo have no local side). */
export const isFlipped = (localSide: Team | undefined): boolean => localSide === 'away';

/** Court x in the view: 960 - x when flipped. */
export const flipX = (x: number, flipped: boolean): number => (flipped ? COURT.width - x : x);

/** A court-space point in the view. */
export const flipPoint = (p: Vec, flipped: boolean): Vec =>
  flipped ? { x: COURT.width - p.x, y: p.y } : { x: p.x, y: p.y };

/** A direction or offset (no translation): x changes sign when flipped. */
export const flipDir = (d: Vec, flipped: boolean): Vec =>
  flipped ? { x: -d.x, y: d.y } : { x: d.x, y: d.y };

/** Which side of the screen a goal is drawn on when the net at sim x=0 / x=960 flashes. */
export const goalSide = (scoringTeam: Team, flipped: boolean): 'left' | 'right' =>
  (scoringTeam === 'home') !== flipped ? 'right' : 'left';
