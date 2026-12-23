// The ONE place that documents and applies the away-seat input mirror.
//
// The simulation is never mirrored: home attacks toward x = 960, away toward x = 0. Online, the away
// player's court is DRAWN mirrored (RenderFrame.localSide === 'away': x -> 960 - x) so both players see
// themselves attacking to the right with the same controls. So that "D" still moves right ON SCREEN,
// the away seat's intent is mirrored (move.x negated, via the sim's own symmetry helper) before it is
// sampled into the input frame. Everything downstream (frames on the wire, the sim) sees ordinary sim-space input.
import { mirrorIntent } from '../game/symmetry';
import type { Intent, Team } from '../game/types';

/** Convert what the local player pressed (screen space) into the sim-space intent for their seat. */
export const screenToSimIntent = (side: Team | null, intent: Intent): Intent => (side === 'away' ? mirrorIntent(intent) : intent);
