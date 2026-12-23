// DEV ONLY: renders the court and screens from the golden fixture, no simulation.
// Open http://localhost:5173/fixture.html?screen=match&scene=turnover under `npm run dev`.
// Not part of the production build (vite builds index.html only).
import '../ui/styles.css';
import { PRESETS } from '../game/config';
import { fixtureMatch } from '../game/fixture';
import type { MatchState, Screen } from '../game/types';
import { mountCourt } from '../ui/court';
import { mountScreens } from '../ui/screens';

const params = new URLSearchParams(location.search);
const screen = (params.get('screen') ?? 'match') as Screen;
const scene = params.get('scene') ?? 'kickoff';
const preset = PRESETS[Number(params.get('preset') ?? 0)] ?? PRESETS[0]!;

const state: MatchState = fixtureMatch(preset);
const at = (id: number) => state.athletes.find((a) => a.id === id)!;

if (scene === 'turnover') {
  // Clustered contest near midfield: away carrier checked, ball loose among four players.
  Object.assign(at(2).position, { x: 470, y: 262 });
  Object.assign(at(3).position, { x: 455, y: 290 });
  Object.assign(at(7).position, { x: 492, y: 270 });
  Object.assign(at(8).position, { x: 485, y: 300 });
  at(7).recoveryTicks = 20;
  state.ball.position = { x: 478, y: 286 };
  state.ball.velocity = { x: 2, y: 1 };
  state.ball.pickupBlockedId = 7;
  state.ball.pickupBlockedTicks = 12;
  state.passTargetId.home = 4;
  state.score = { home: 1, away: 1 };
  state.ticksRemaining = 47 * 60 + 12;
} else if (scene === 'goal') {
  state.phase = 'goal';
  state.stoppageTicks = 30;
  state.score = { home: 2, away: 1 };
  state.lastScoringTeam = 'home';
  state.ball.position = { x: 962, y: 270 };
} else if (scene === 'final') {
  state.phase = 'finished';
  state.ticksRemaining = 0;
  state.score = { home: 2, away: 1 };
}

const host = document.querySelector<HTMLElement>('#app')!;
const court = mountCourt(host);
const screens = mountScreens(host, {
  start: () => console.info('[fixture] start'),
  resume: () => console.info('[fixture] resume'),
  watch: () => console.info('[fixture] watch'),
  restart: () => console.info('[fixture] restart'),
  setup: () => console.info('[fixture] setup'),
});

const draw = () => {
  court.render(state);
  screens.render(screen, screen === 'landing' ? null : state);
  requestAnimationFrame(draw);
};
draw();
