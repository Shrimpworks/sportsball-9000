// Golden fixture: valid kickoff MatchState for lanes to build against before the engine exists.
// Test/dev only. Keep it out of the production Start path (use createMatch instead).

import {
  CENTER,
  createStats,
  DEFAULT_DIFFICULTY,
  FULL_STAMINA,
  KICKOFF_CONTROLLED_ID,
  KICKOFF_FACING,
  MATCH_TICKS,
  SPAWNS,
} from './config';
import type { Athlete, MatchPreset, MatchSetup, MatchState, Team } from './types';

const TEAMS: readonly Team[] = ['home', 'away'];

/** Fresh kickoff state: 0-0, full clock, loose ball at center, 5 athletes per side, IDs 1-10. */
export function fixtureMatch(
  preset: MatchPreset,
  setup: Partial<Omit<MatchSetup, 'preset'>> = {},
): MatchState {
  const athletes: Athlete[] = TEAMS.flatMap((team) =>
    SPAWNS[team].map((slot) => ({
      id: slot.id,
      team,
      role: slot.role,
      position: { ...slot.position },
      facing: { ...KICKOFF_FACING[team] },
      spawn: { ...slot.position },
      recoveryTicks: 0,
      graceTicks: 0,
      holdTicks: 0,
      velocity: { x: 0, y: 0 },
      stamina: FULL_STAMINA,
    })),
  );

  return {
    preset,
    phase: 'playing',
    ticksRemaining: MATCH_TICKS,
    stoppageTicks: 0,
    score: { home: 0, away: 0 },
    lastScoringTeam: null,
    athletes,
    controlledId: { home: KICKOFF_CONTROLLED_ID, away: null },
    // Striker faces right with every teammate behind: no forward target.
    passTargetId: { home: null, away: null },
    ball: {
      position: { ...CENTER },
      velocity: { x: 0, y: 0 },
      carrierId: null,
      intendedReceiverId: null,
      pickupBlockedId: null,
      pickupBlockedTicks: 0,
    },
    difficulty: setup.difficulty ?? { home: DEFAULT_DIFFICULTY, away: DEFAULT_DIFFICULTY },
    seed: setup.seed ?? 1,
    tick: 0,
    autoSwitch: { home: { candidateId: null, ticks: 0 }, away: { candidateId: null, ticks: 0 } },
    idleTicks: { home: 0, away: 0 },
    stats: createStats(),
    events: [],
  };
}
