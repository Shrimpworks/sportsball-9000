// The shared parser understands both directions. At the Room boundary accept only
// client messages, and bind the first hello to this socket for its entire life.
import { HASH_INTERVAL, parseMessage } from '../../src/net/protocol';

const MAX_TICK = 60 * 60 * 24 * 60; // 24 hours at 60 Hz, the largest configurable match lifetime
const identifier = /^[a-zA-Z0-9_-]{8,128}$/;
const build = /^[a-zA-Z0-9_.:-]{1,96}$/;
const digest = /^[a-zA-Z0-9_-]{1,64}$/;

export class ClientFrames {
  private identity?: string;

  constructor(private readonly room: string) {}

  get greeted(): boolean { return this.identity !== undefined; }

  accept(raw: string, large: boolean, expectedSnapshot: number | null): boolean {
    // The large-frame exception is available only to a bound home seat during recovery.
    if (large && expectedSnapshot === null) return false;
    try {
      const m = parseMessage(raw);
      if (!m || (large && m.t !== 'snapshot') || (!this.greeted && m.t !== 'hello')) return false;
      switch (m.t) {
        case 'hello': {
          if (m.room !== this.room || !identifier.test(m.token) || !build.test(m.simVersion)) return false;
          const identity = JSON.stringify([m.token, m.role, m.simVersion]);
          this.identity ??= identity;
          return this.identity === identity;
        }
        case 'in':
          return !('side' in m) && !('echo' in m) && m.ack <= MAX_TICK && (m.tick ?? 0) <= MAX_TICK &&
            m.frames.every(([tick, code]) => tick <= MAX_TICK && (code & 15) <= 8);
        case 'hash':
          return m.tick > 0 && m.tick <= MAX_TICK && m.tick % HASH_INTERVAL === 0 && digest.test(m.h);
        case 'result':
          return m.tick <= MAX_TICK && digest.test(m.h);
        case 'snapshot': {
          if (expectedSnapshot === null || m.tick !== expectedSnapshot) return false;
          // The relay validates the checkpoint envelope. The game remains peer-simulated.
          const state = JSON.parse(m.state);
          return state?.tick === m.tick && Array.isArray(state.athletes) && state.athletes.length === 10 &&
            Array.isArray(state.events) && !!state.ball?.position && !!state.ball?.velocity;
        }
        case 'rematch':
          return !('want' in m);
        case 'ready':
        case 'leave':
        case 'ping':
          return true;
        default:
          return false;
      }
    } catch {
      return false;
    }
  }
}
