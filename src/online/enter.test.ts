// @vitest-environment jsdom
// The landing screen's Play Online hook: hides the solo layers, hands the host to the online app, and
// returns to the landing screen on exit. Also: no Play Online without an online dependency.
import { describe, expect, it, vi } from 'vitest';
import type { ScreenActions } from '../game/types';
import { createSession, type SessionDeps } from '../session';

vi.mock('../ui/court', () => ({ mountCourt: vi.fn() }));

function build(online?: SessionDeps['online'], joinCode?: string) {
  const host = document.createElement('div');
  let actions: ScreenActions | null = null;
  const layer = (cls: string) => {
    const el = document.createElement('div');
    el.className = cls;
    host.append(el);
    return el;
  };
  const deps: SessionDeps = {
    engine: { createMatch: vi.fn(), stepMatch: vi.fn(), buildCpuIntents: vi.fn(() => new Map()) },
    input: { sample: vi.fn(), peek: vi.fn(), heldKeys: () => [], clear: vi.fn(), setPlaying: vi.fn(), destroy: vi.fn() } as never,
    mountCourt: () => (layer('arena-court'), { render: vi.fn(), destroy: vi.fn() }),
    mountScreens: (_h, a) => ((actions = a), layer('arena-screens'), { render: vi.fn(), destroy: vi.fn() }),
    ...(online ? { online } : {}),
  };
  const noop = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
  const session = createSession(host, deps, { window: noop, document: { ...noop, hidden: false }, requestFrame: () => 1, cancelFrame: vi.fn(), random: () => 0.5 }, { joinCode: joinCode ?? null });
  return { session, host, actions: () => actions! };
}

describe('Play Online entry', () => {
  it('is offered only when the online dependency exists', () => {
    expect(build().actions().playOnline).toBeUndefined();
    expect(build(() => () => {}).actions().playOnline).toBeTypeOf('function');
  });

  it('hides the solo layers while online and restores them on exit', async () => {
    let exit: () => void = () => {};
    const teardown = vi.fn();
    const online = vi.fn((_h: HTMLElement, o: { exit(): void; joinCode?: string }) => ((exit = o.exit), teardown));
    const { session, host, actions } = build(online);
    actions().playOnline!();
    expect(online).toHaveBeenCalledTimes(1);
    expect([...host.children].every((el) => (el as HTMLElement).style.display === 'none')).toBe(true);
    actions().playOnline!(); // already online: ignored
    expect(online).toHaveBeenCalledTimes(1);
    exit();
    await Promise.resolve();
    await Promise.resolve();
    expect(teardown).toHaveBeenCalledTimes(1);
    expect([...host.children].every((el) => (el as HTMLElement).style.display === '')).toBe(true);
    expect(session.screen).toBe('landing');
    session.destroy();
  });

  it('?join=CODE opens Play Online straight into that code', () => {
    const online = vi.fn(() => () => {});
    build(online, 'ABCDE');
    expect(online).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ joinCode: 'ABCDE' }));
  });
});
