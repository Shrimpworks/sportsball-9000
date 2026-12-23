import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, type Limits } from './config';
import { GateCore, LEASE_MS, freshGateState, utcDay } from './gate-core';

const mk = (over: Partial<Limits> = {}, start = Date.UTC(2026, 10, 26, 12, 0, 0)) => {
  const clock = { t: start };
  const core = new GateCore(freshGateState(), { ...DEFAULT_LIMITS, ...over }, () => clock.t);
  let n = 0;
  const admit = (ip: string, room: string) => core.admit(ip, room, `c${++n}`);
  return { core, clock, admit };
};

describe('daily match cap (free-tier protection)', () => {
  it('refuses NEW rooms with 503 busy once the cap is reached; joining a live room still works', () => {
    const { core, admit } = mk({ matchCapPerDay: 3 });
    expect(admit('a', 'ROOM2').ok).toBe(true); // creation while under the cap
    for (let i = 0; i < 3; i++) core.matchStarted();
    expect(core.busy).toBe(true);
    expect(admit('b', 'ROOM3')).toEqual({ ok: false, reason: 'busy', status: 503 });
    expect(admit('c', 'ROOM2').ok).toBe(true); // the opponent joining the existing room
    expect(core.peek('d', 'ROOM9')).toBe('busy');
    expect(core.peek('d', 'ROOM2')).toBe('ok');
  });
  it('the counter resets at 00:00 UTC', () => {
    const { core, clock, admit } = mk({ matchCapPerDay: 1 }, Date.UTC(2026, 10, 26, 23, 59, 0));
    core.matchStarted();
    expect(admit('a', 'ROOM2').ok).toBe(false);
    clock.t += 2 * 60_000; // 00:01 UTC next day
    expect(utcDay(clock.t)).toBe('2026-11-27');
    expect(core.stats().matchesToday).toBe(0);
    expect(admit('a', 'ROOM2').ok).toBe(true);
  });
  it('a cap of 0 is a kill switch', () => {
    const { admit } = mk({ matchCapPerDay: 0 });
    expect(admit('a', 'ROOM2')).toMatchObject({ ok: false, reason: 'busy' });
  });
  it('stats feed /health', () => {
    const { core, admit } = mk({ matchCapPerDay: 150 });
    admit('a', 'ROOM2');
    core.matchStarted();
    expect(core.stats()).toEqual({ matchesToday: 1, cap: 150, busy: false, rooms: 1, connections: 1 });
  });
});

describe('per-address and global room limits', () => {
  it('too many live rooms from one address', () => {
    const { admit } = mk({ maxLiveRoomsPerIp: 3 });
    for (const r of ['ROOM2', 'ROOM3', 'ROOM4']) expect(admit('a', r).ok).toBe(true);
    expect(admit('a', 'ROOM5')).toEqual({ ok: false, reason: 'ip-rooms', status: 429 });
    expect(admit('b', 'ROOM5').ok).toBe(true); // another address is unaffected
  });
  it('room creations per hour per address, recovering after the hour', () => {
    const { core, clock, admit } = mk({ maxRoomCreatesPerHourPerIp: 3, maxLiveRoomsPerIp: 100 });
    for (const r of ['ROOM2', 'ROOM3', 'ROOM4']) {
      expect(core.admit('a', r, r).ok).toBe(true);
      core.release(r);
    }
    expect(admit('a', 'ROOM5')).toEqual({ ok: false, reason: 'ip-rate', status: 429 });
    clock.t += 3_600_001;
    expect(admit('a', 'ROOM5').ok).toBe(true);
  });
  it('concurrent connections per address', () => {
    const { core, admit } = mk({ maxConnectionsPerIp: 2 });
    expect(admit('a', 'ROOM2').ok).toBe(true);
    expect(admit('a', 'ROOM2').ok).toBe(true);
    expect(admit('a', 'ROOM2')).toEqual({ ok: false, reason: 'ip-connections', status: 429 });
    core.release('c1');
    expect(admit('a', 'ROOM2').ok).toBe(true);
  });
  it('max rooms across the Worker', () => {
    const { admit } = mk({ maxRooms: 2, maxLiveRoomsPerIp: 100 });
    expect(admit('a', 'ROOM2').ok).toBe(true);
    expect(admit('b', 'ROOM3').ok).toBe(true);
    expect(admit('c', 'ROOM4')).toEqual({ ok: false, reason: 'rooms', status: 503 });
    expect(admit('c', 'ROOM3').ok).toBe(true); // joining an existing one still fine
  });
  it('closing a room frees its slot and its connection leases', () => {
    const { core, admit } = mk({ maxLiveRoomsPerIp: 1 });
    expect(admit('a', 'ROOM2').ok).toBe(true);
    expect(admit('a', 'ROOM3').ok).toBe(false);
    core.release('c1');
    expect(core.stats()).toMatchObject({ rooms: 0, connections: 0 });
    expect(admit('a', 'ROOM3').ok).toBe(true);
  });
  it('leaked leases heal themselves', () => {
    const { core, clock, admit } = mk({ maxLiveRoomsPerIp: 1 });
    admit('a', 'ROOM2');
    clock.t += LEASE_MS + 1;
    expect(core.stats()).toMatchObject({ rooms: 0, connections: 0 });
  });
});

describe('room-code guessing', () => {
  it('repeated invalid codes from one address get that address refused, others are fine', () => {
    const { core, admit } = mk({ badCodeLimit: 3 });
    expect(core.badCode('scanner')).toBe(true);
    expect(core.badCode('scanner')).toBe(true);
    expect(core.badCode('scanner')).toBe(false); // third strike
    expect(admit('scanner', 'ROOM2')).toEqual({ ok: false, reason: 'banned', status: 429 });
    expect(core.peek('scanner', 'ROOM2')).toBe('banned');
    expect(admit('someone-else', 'ROOM2').ok).toBe(true);
  });
  it('the ban expires with the window', () => {
    const { core, clock, admit } = mk({ badCodeLimit: 2, badCodeWindowMs: 60_000 });
    core.badCode('s');
    core.badCode('s');
    expect(admit('s', 'ROOM2').ok).toBe(false);
    clock.t += 61_000;
    expect(admit('s', 'ROOM2').ok).toBe(true);
  });
});

describe('state is plain JSON (persisted by the Durable Object)', () => {
  it('survives a serialise/restore round trip', () => {
    const { core, clock, admit } = mk({ matchCapPerDay: 5 });
    admit('a', 'ROOM2');
    core.matchStarted();
    const restored = new GateCore(JSON.parse(JSON.stringify(core.state)), { ...DEFAULT_LIMITS, matchCapPerDay: 5 }, () => clock.t);
    expect(restored.stats()).toEqual(core.stats());
  });
});

it('bounds strike history and releases only the matching lease even across room reuse', () => {
  const { core, admit } = mk({ badCodeLimit: 2 });
  for (let i = 0; i < 10; i++) core.badCode('a');
  expect(core.state.badCodes.a).toHaveLength(2);
  admit('b', 'ABCDE');
  admit('c', 'ABCDE');
  core.release('c1');
  expect(core.stats()).toMatchObject({ rooms: 1, connections: 1 });
  core.release('c2');
  admit('d', 'ABCDE');
  core.release('c2');
  expect(core.stats()).toMatchObject({ rooms: 1, connections: 1 });
  core.release('c3');
  expect(core.stats()).toMatchObject({ rooms: 0, connections: 0 });
});

it('bounds concurrent room handshakes across addresses while allowing reconnect overlap', () => {
  const { admit, core } = mk();
  for (let i = 0; i < 6; i++) expect(admit('client' + i, 'ABCDE').ok).toBe(true);
  expect(admit('other', 'ABCDE')).toMatchObject({ ok: false, reason: 'room-connections' });
  core.release('c1');
  expect(admit('other', 'ABCDE').ok).toBe(true);
});

it('bounds distinct history keys and restores capacity as windows expire', () => {
  const { core, clock, admit } = mk();
  for (let i = 0; i < 512; i++) {
    core.state.creates['source' + i] = [clock.t];
    core.state.badCodes['source' + i] = [clock.t];
  }
  expect(core.badCode('other')).toBe(false);
  expect(core.peek('other', 'ABCDE')).toBe('busy');
  expect(core.peek('source0', 'ABCDE')).toBe('ok');
  expect(admit('other', 'ABCDE')).toMatchObject({ ok: false, status: 503 });
  clock.t += 3_600_001;
  expect(core.badCode('other')).toBe(true);
  expect(admit('other', 'ABCDE').ok).toBe(true);
});
