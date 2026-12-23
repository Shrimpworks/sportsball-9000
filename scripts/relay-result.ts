import type { RollbackClient } from '../src/net/rollback-client';

type Seat = Pick<RollbackClient, 'endInfo'> & { sim: { hash(): string } | null };

// A local finish only queues the result. Keep pumping until the relay has compared both reports.
export function relayResult(home: Seat, away: Seat, timedOut: boolean): 'pending' | 'failed' | 'passed' {
  if (timedOut || [home, away].some(c => c.endInfo && c.endInfo.reason !== 'finished')) return 'failed';
  if (!home.endInfo || !away.endInfo) return 'pending';
  const hash = home.sim?.hash();
  return hash !== undefined && hash === away.sim?.hash() ? 'passed' : 'failed';
}
