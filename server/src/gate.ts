// Gate Durable Object (SQLite-backed class, see wrangler.jsonc): one global instance (idFromName('gate')).
// A thin JSON-over-fetch shell around GateCore; state is persisted after every mutating call because an idle
// Gate is evicted from memory. Called a handful of times per match, never per game message.
import { type Env, parseLimits } from './config';
import { GateCore, type GateState, freshGateState } from './gate-core';

export type GateCommand =
  | { op: 'admit'; ip: string; room: string; connId: string }
  | { op: 'peek'; ip: string; room: string }
  | { op: 'release'; connId: string }
  | { op: 'matchStarted' }
  | { op: 'badCode'; ip: string }
  | { op: 'stats' };

export class Gate {
  private core: GateCore | null = null;

  constructor(
    private ctx: DurableObjectState,
    private env: Env,
  ) {}

  private async load(): Promise<GateCore> {
    if (!this.core) {
      const saved = await this.ctx.storage.get<GateState>('state');
      this.core = new GateCore(saved ?? freshGateState(), parseLimits(this.env), () => Date.now());
    }
    return this.core;
  }

  async fetch(request: Request): Promise<Response> {
    let cmd: GateCommand;
    try {
      cmd = (await request.json()) as GateCommand;
    } catch {
      return new Response('bad request', { status: 400 });
    }
    const core = await this.load();
    let body: unknown;
    let mutated = true;
    switch (cmd.op) {
      case 'admit':
        body = core.admit(cmd.ip, cmd.room, cmd.connId);
        break;
      case 'peek':
        body = { result: core.peek(cmd.ip, cmd.room) };
        mutated = false;
        break;
      case 'release':
        core.release(cmd.connId);
        body = { ok: true };
        break;
      case 'matchStarted':
        body = core.matchStarted();
        break;
      case 'badCode':
        body = { allowed: core.badCode(cmd.ip) };
        break;
      case 'stats':
        body = core.stats();
        mutated = false;
        break;
      default:
        return new Response('unknown op', { status: 400 });
    }
    if (mutated) await this.ctx.storage.put('state', core.state);
    return Response.json(body);
  }
}
