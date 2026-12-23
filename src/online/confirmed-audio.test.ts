import { describe, expect, it } from 'vitest';
import { AudioDirector, type AudioView } from '../audio/director';
import { ShotReader } from '../audio/reactions';
import { PRESETS } from '../game/config';
import { createMatch } from '../game/match';
import { ConfirmedAudio } from './confirmed-audio';

function history(seed = 12) {
  const states = Array.from({ length: 100 }, (_, tick) => {
    const state = createMatch(PRESETS[0]!, { seed });
    state.tick = tick;
    state.ticksRemaining -= tick;
    return state;
  });
  return {
    states,
    presentationTick: 0,
    knownThrough() { return this.presentationTick; },
    savedState(tick: number) { return states[tick]; },
  };
}

function listen() {
  const sounds: string[] = [];
  const ticks: number[] = [];
  const director = new AudioDirector({
    cue: id => sounds.push(id), music() {}, crowd() {},
  }, id => { if (id) sounds.push(id); });
  const reader = new ShotReader();
  const audio = new ConfirmedAudio(view => {
    director.update(view);
    if (view.state) ticks.push(view.state.tick);
    const call = reader.update(view);
    if (call) sounds.push(call);
  });
  const push = (line: ReturnType<typeof history>, end: number, live = end, scene: AudioView['scene'] = 'match') => {
    line.presentationTick = end;
    audio.update({ scene, state: line.states[live], confirmedTick: end }, line);
  };
  return { audio, push, sounds, ticks };
}

describe('confirmed online playback', () => {
  it('keeps the opening whistle and music armed when both timelines start at zero', () => {
    const { audio, push, sounds } = listen();
    push(history(), 0);
    audio.update({ scene: 'reconnecting' });
    const resumed = history();
    push(resumed, 0);
    expect(sounds).toEqual([]);
    push(resumed, 1);
    push(resumed, 1);
    expect(sounds).toEqual(['whistleKickoff', 'kickoff']);
  });

  it.each([true, false])('never replays the opening or the resume tick (reconnecting frame: %s)', reconnecting => {
    const { audio, push, sounds, ticks } = listen();
    const first = history();
    const resumed = history();
    for (const line of [first, resumed]) {
      for (const tick of [2, 9, 10]) {
        line.states[tick]!.events = [{ tick, type: 'check', team: 'away', athleteId: 2, x: 400, y: 200 }];
      }
    }
    push(first, 7);
    if (reconnecting) audio.update({ scene: 'reconnecting' });
    // The resumed start can arrive before the relay's input log.
    push(resumed, 2);
    push(resumed, 9);
    push(resumed, 10);
    push(resumed, 10);
    expect(ticks).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 9, 10]);
    expect(sounds).toEqual(['whistleKickoff', 'kickoff', 'check', 'check']);
  });

  it('retains a shot across prediction gaps and reads the intermediate wall hit exactly once', () => {
    const line = history();
    const { push, sounds, ticks } = listen();
    const shot = line.states[2]!;
    shot.events = [{ type: 'shot', tick: 2, athleteId: 1, team: 'home', x: 928, y: 355 }];
    for (const t of [2, 3, 4]) {
      const ball = line.states[t]!.ball;
      ball.carrierId = null;
      ball.position = { x: [942, 956, 952][t - 2]!, y: 355 };
      ball.velocity = { x: t === 4 ? -10 : 14, y: 0 };
    }
    line.states[7]!.events = [{ type: 'check', tick: 7, athleteId: 2, team: 'away', x: 900, y: 355 }];
    push(line, 2, 7);
    push(line, 2, 7);
    push(line, 1, 6);
    line.states[7]!.events = [];
    push(line, 8);
    push(line, 8);
    expect(ticks).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(sounds).toEqual(['whistleKickoff', 'kickoff', 'shot', 'bounce', 'miss']);
  });

  it('crosses halfway once in a batch and handles final whistle and result without a repeat', () => {
    const line = history();
    const { push, sounds } = listen();
    line.states.forEach(s => { s.ticksRemaining = Math.max(0, 2703 - s.tick); });
    push(line, 1, 5);
    push(line, 6, 9);
    push(line, 6, 9);
    const end = line.states[8]!;
    end.phase = 'finished';
    end.ticksRemaining = 0;
    end.events = [{ tick: 8, type: 'fullTime', team: null, athleteId: null, x: 0, y: 0 }];
    push(line, 8, 8, 'result');
    push(line, 8, 8, 'result');
    expect(sounds).toEqual(['whistleKickoff', 'kickoff', 'halfway', 'whistleFullTime', 'draw']);
  });

  it('retains the turnover and the counter cooldown across batched confirmations', () => {
    const line = history();
    const { push, sounds } = listen();
    for (const state of line.states) {
      const runner = state.athletes.find(a => a.role === 'field' && a.team === 'home')!;
      const opponents = state.athletes.filter(a => a.role === 'field' && a.team === 'away');
      for (const defender of opponents) defender.position.x = 350;
      const progress = state.tick % 45;
      state.ball.carrierId = progress === 0 ? opponents[0]!.id : runner.id;
      runner.position = { x: 400 + 6 * progress, y: 270 };
      runner.velocity.x = 3;
    }
    for (let end = 0; end <= 90; end += 5) {
      push(line, end, end + 4);
      push(line, end, end + 5);
    }
    expect(sounds.filter(id => id === 'counter')).toHaveLength(1);
  });

  it('skips catch-up, missing history and stale events, and starts fresh after the lobby', () => {
    const line = history();
    const { push, audio, sounds } = listen();
    line.knownThrough = () => 80;
    push(line, 8);
    line.states[80]!.events = [{ tick: 80, type: 'goal', team: 'home', athleteId: 1, x: 960, y: 270 }];
    push(line, 80);
    delete line.states[81];
    push(line, 82);
    expect(sounds).toEqual([]);
    audio.update({ scene: 'lobby' });
    push(history(13), 2);
    expect(sounds).toEqual(['whistleKickoff', 'kickoff']);
  });
});
