// Keeper control, as the player sees it (pure). When a human seat's keeper gains the ball, the
// simulation hands that seat control of the keeper for at most TUNING.keeperHoldTicks, counting
// `Athlete.holdTicks` down. This reads that countdown for ONE seat, so the away seat works too.
import { TICKS_PER_SECOND } from '../game/config';
import { TUNING } from '../game/match';
import type { MatchState, Team } from '../game/types';

export type KeeperHoldView = {
  /** Ticks of control left. */
  ticks: number;
  /** Whole seconds left, rounded up (never 0 while holding). */
  seconds: number;
  /** 0..1 of the hold still available (1 = just caught it). */
  fraction: number;
};

/** The hold of `side`'s controlled keeper, or null (not a keeper, not holding, or play is stopped). */
export function keeperHoldView(state: Readonly<MatchState>, side: Team): KeeperHoldView | null {
  if (state.phase !== 'playing') return null;
  const id = state.controlledId[side];
  const keeper = id === null ? undefined : state.athletes.find((a) => a.id === id);
  if (!keeper || keeper.role !== 'keeper' || keeper.holdTicks <= 0) return null;
  const ticks = keeper.holdTicks;
  return {
    ticks,
    seconds: Math.ceil(ticks / TICKS_PER_SECOND),
    fraction: Math.min(1, ticks / TUNING.keeperHoldTicks),
  };
}
