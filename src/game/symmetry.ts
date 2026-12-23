// Mirror helpers for side-bias tests. Owned by the lead.
//
// mirrorMatch reflects a state left<->right and swaps the teams, so home athlete i and away
// athlete i+5 trade places. A side-fair rule set satisfies, for any state s and intents:
//   mirrorMatch(step(s, intents)) ~= step(mirrorMatch(s), mirrorIntents(intents))
// up to the remaining asymmetries you are auditing (e.g. ID tiebreaks, controlled athlete).

import { COURT } from './config';
import type { AutoSwitchState, HumanIntents, Intent, MatchEvent, MatchState, Team, Vec } from './types';

/** Athletes per side; home IDs 1..5 map to away IDs 6..10. */
export const SIDE_SIZE = 5;

export const mirrorTeam = (t: Team): Team => (t === 'home' ? 'away' : 'home');
/** Reflect a position across the halfway line. */
export const mirrorPoint = (v: Vec): Vec => ({ x: COURT.width - v.x, y: v.y });
/** Reflect a direction or velocity. */
export const mirrorDir = (v: Vec): Vec => ({ x: v.x === 0 ? 0 : -v.x, y: v.y });
/** Home i <-> away i + SIDE_SIZE. */
export const mirrorId = (id: number): number => (id <= SIDE_SIZE ? id + SIDE_SIZE : id - SIDE_SIZE);
const mirrorIdOrNull = (id: number | null): number | null => (id === null ? null : mirrorId(id));

/** Mirror a cue event: teams and ids swap, x reflects, a score swaps sides. */
export function mirrorEvent(e: MatchEvent): MatchEvent {
  const out: MatchEvent = {
    ...e,
    team: e.team === null ? null : mirrorTeam(e.team),
    athleteId: e.athleteId === null ? null : mirrorId(e.athleteId),
    x: COURT.width - e.x,
  };
  if (e.otherId !== undefined) out.otherId = mirrorId(e.otherId);
  if (e.score !== undefined) out.score = { home: e.score.away, away: e.score.home };
  return out;
}

const mirrorAuto = (a: AutoSwitchState): AutoSwitchState => ({ ...a, candidateId: mirrorIdOrNull(a.candidateId) });

export function mirrorIntent(intent: Intent): Intent {
  const out: Intent = { move: mirrorDir(intent.move) };
  if (intent.action) out.action = intent.action;
  if (intent.sprint) out.sprint = true;
  return out;
}

/** Mirror a per-team human intent map: teams swap, move directions reflect. */
export function mirrorHumans(humans: HumanIntents): HumanIntents {
  const out: HumanIntents = {};
  for (const team of ['home', 'away'] as const) {
    const intent = humans[team];
    if (intent !== undefined) out[mirrorTeam(team)] = mirrorIntent(intent);
  }
  return out;
}

export function mirrorIntents(intents: ReadonlyMap<number, Intent>): Map<number, Intent> {
  return new Map([...intents].map(([id, i]) => [mirrorId(id), mirrorIntent(i)]));
}

/**
 * Deep mirrored copy: positions/velocities/facing reflected, teams and IDs swapped, score,
 * stats and difficulty swapped. Athletes are re-sorted by ID. `controlledId` is mirrored too,
 * so the controlled athlete ends up on the away side; use this for rules symmetry, not as a
 * playable state.
 */
export function mirrorMatch(s: Readonly<MatchState>): MatchState {
  const athletes = s.athletes
    .map((a) => ({
      ...a,
      id: mirrorId(a.id),
      team: mirrorTeam(a.team),
      position: mirrorPoint(a.position),
      facing: mirrorDir(a.facing),
      spawn: mirrorPoint(a.spawn),
      velocity: mirrorDir(a.velocity),
    }))
    .sort((a, b) => a.id - b.id);
  return {
    ...s,
    athletes,
    score: { home: s.score.away, away: s.score.home },
    lastScoringTeam: s.lastScoringTeam && mirrorTeam(s.lastScoringTeam),
    controlledId: { home: mirrorIdOrNull(s.controlledId.away), away: mirrorIdOrNull(s.controlledId.home) },
    passTargetId: { home: mirrorIdOrNull(s.passTargetId.away), away: mirrorIdOrNull(s.passTargetId.home) },
    difficulty: { home: s.difficulty.away, away: s.difficulty.home },
    ...(s.aiStyle ? { aiStyle: { home: s.aiStyle.away, away: s.aiStyle.home } } : {}),
    autoSwitch: { home: mirrorAuto(s.autoSwitch.away), away: mirrorAuto(s.autoSwitch.home) },
    idleTicks: { home: s.idleTicks.away, away: s.idleTicks.home },
    stats: { home: { ...s.stats.away }, away: { ...s.stats.home }, looseTicks: s.stats.looseTicks },
    events: s.events.map(mirrorEvent),
    ball: {
      ...s.ball,
      position: mirrorPoint(s.ball.position),
      velocity: mirrorDir(s.ball.velocity),
      carrierId: mirrorIdOrNull(s.ball.carrierId),
      intendedReceiverId: mirrorIdOrNull(s.ball.intendedReceiverId),
      pickupBlockedId: mirrorIdOrNull(s.ball.pickupBlockedId),
    },
  };
}
