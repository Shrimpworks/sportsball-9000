import { COURT, TICKS_PER_SECOND } from '../game/config';
import type { MatchEvent, MatchState, Team } from '../game/types';

type Possession = { team: Team; tick: number; id: number; vx: number; vy: number };
type Break = { team: Team; tick: number; start: number };

export class BreakReader {
  private last?: Possession;
  private run?: Break;

  reset(): void {
    this.last = undefined;
    this.run = undefined;
  }

  update(s: Readonly<MatchState>, events: readonly MatchEvent[]): 'counter' | 'tackle' | undefined {
    if (events.some((e) => e.type === 'shot' || e.type === 'kickoff')) {
      this.reset();
      return;
    }
    const previous = this.last;
    const check = events.find((e) => e.type === 'check');
    if (check) {
      this.run = undefined;
      if (previous && check.otherId === previous.id && s.tick - previous.tick <= 2 &&
          check.team !== previous.team && this.bigHit(s, check, previous)) return 'tackle';
    }
    const carrier = s.athletes.find((a) => a.id === s.ball.carrierId);
    if (!carrier) return;
    const { team, id, position, velocity } = carrier;
    this.last = { team, id, tick: s.tick, vx: velocity.x, vy: velocity.y };
    const forward = (x: number) => team === 'home' ? x : COURT.width - x;
    const depth = forward(position.x);
    if (previous && previous.team !== team) {
      this.run = s.tick - previous.tick <= TICKS_PER_SECOND && depth <= COURT.width / 2
        ? { team, tick: s.tick, start: depth } : undefined;
    }
    // Require progress faster than an ordinary 2.8-unit carry, including any
    // passes. A field player must still be driving forward in the central lane.
    const run = this.run;
    if (!run || run.team !== team || s.tick - run.tick > 2 * TICKS_PER_SECOND ||
        depth < COURT.width * 2 / 3 || depth - run.start < COURT.width / 4 ||
        depth - run.start <= 2.8 * (s.tick - run.tick) || (team === 'home' ? velocity.x : -velocity.x) <= 0 ||
        Math.abs(position.y - COURT.height / 2) > 120 || carrier.role !== 'field') return;
    const cover = s.athletes.filter((a) => a.team !== team && a.role === 'field' && forward(a.position.x) > depth);
    if (cover.length > 1) return;
    this.run = undefined;
    return 'counter';
  }

  private bigHit(s: Readonly<MatchState>, check: MatchEvent, victim: Possession): boolean {
    // knockLoose zeroes the victim's velocity. Use its last observed approach and
    // the checker's retained motion along the contact normal, not the spill speed.
    const a = s.athletes.find((player) => player.id === check.athleteId);
    if (!a) return false;
    const dx = check.x - a.position.x;
    const dy = check.y - a.position.y;
    const distance = Math.hypot(dx, dy);
    const closing = (a.velocity.x - victim.vx) * dx + (a.velocity.y - victim.vy) * dy;
    return distance > 0 && closing >= 1.5 * distance;
  }
}
