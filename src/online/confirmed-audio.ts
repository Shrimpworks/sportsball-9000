import { SMALL_CUE_MAX_LAG_TICKS, type AudioView } from '../audio/director';
import type { MatchState } from '../game/types';
import type { Rollback } from '../net/rollback';

type Timeline = Pick<Rollback, 'presentationTick' | 'savedState' | 'knownThrough'>;

/** The simulation can run ahead, stand still, or replace its whole predicted tail.
 * Publish only the immutable prefix. In particular, don't feed speculative frames
 * to the shot reader between confirmations: that would cancel a scheduled voice. */
export class ConfirmedAudio {
  private timeline?: Timeline;
  private seed?: number;
  private tick = -1;

  constructor(private readonly send: (view: AudioView) => void) {}

  update(view: AudioView, timeline?: Timeline | null): void {
    const live = view.state;
    if (!timeline || !live) {
      this.timeline = undefined;
      if (view.scene !== 'reconnecting') this.seed = undefined;
      this.send(view);
      return;
    }
    if (this.seed !== live.seed) {
      this.seed = live.seed;
      this.timeline = timeline;
      this.tick = -1;
    }
    const end = Math.min(live.tick, timeline.presentationTick);
    const result = view.scene === 'result';
    // A reconnect may fast-forward seconds of history across many worker turns.
    // Drop that entire backlog, then establish a quiet baseline at the live edge.
    if (!result && timeline.knownThrough() - live.tick > 30) {
      this.timeline = undefined;
      return;
    }
    // A replacement simulation starts at zero, possibly before the relay
    // log arrives. Don't present old ticks or mistake them for a rematch.
    const resuming = this.timeline !== timeline;
    if (resuming && end < this.tick) return;
    const start = this.tick + 1;
    const at = (tick: number) => tick === live.tick ? live : timeline.savedState(tick) as Readonly<MatchState> | undefined;
    // Validate the whole batch before emitting anything. A resync can replace the ring.
    const batch: Readonly<MatchState>[] = [];
    if (!resuming && end - start <= SMALL_CUE_MAX_LAG_TICKS) {
      for (let t = start; t <= end; t++) {
        const state = at(t);
        if (state?.tick !== t) break;
        batch.push(state);
      }
    }
    if (resuming || (start <= end && batch.length !== end - start + 1)) {
      const latest = at(end);
      if (latest?.tick !== end) return;
      this.timeline = timeline;
      this.send({ ...view, state: latest, confirmedTick: end, discontinuity: true });
      this.tick = end;
      return;
    }
    for (const state of batch) {
      const last = state.tick === end;
      this.send({ ...view, state, confirmedTick: state.tick, scene: last ? view.scene : 'match', peerReady: last && view.peerReady });
      this.tick = state.tick;
    }
    // Result/rematch UI can change even after the clock has stopped.
    if (result && start > end && end === live.tick) this.send({ ...view, confirmedTick: end });
  }
}
