// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GAME_NAME } from '../game/config';
import { gateForWindow, mountDeviceGate, type GateWindow } from './device-gate';

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const fakeWindow = (over: Partial<GateWindow> & { search?: string } = {}): GateWindow => ({
  navigator: { userAgent: IPHONE_UA, maxTouchPoints: 5 },
  matchMedia: (q: string) => ({ matches: ['(pointer: coarse)', '(any-pointer: coarse)', '(hover: none)'].includes(q) }),
  location: { search: over.search ?? '', origin: 'https://play.example.com' },
  ...over,
});

describe('gateForWindow', () => {
  it('gates a phone', () => {
    expect(gateForWindow(fakeWindow())).toMatchObject({ reason: 'phone', invite: null });
  });

  it('lets a desktop through', () => {
    const w = fakeWindow({ navigator: { userAgent: DESKTOP_UA, maxTouchPoints: 0 }, matchMedia: () => ({ matches: false }) });
    expect(gateForWindow(w)).toBeNull();
  });

  it('?device=ignore bypasses the gate (QA only)', () => {
    expect(gateForWindow(fakeWindow({ search: '?device=ignore' }))).toBeNull();
    expect(gateForWindow(fakeWindow({ search: '?foo=1&device=ignore' }))).toBeNull();
    expect(gateForWindow(fakeWindow({ search: '?device=other' }))).not.toBeNull();
  });

  it('keeps a valid ?join=CODE as an invite with a link to open on a computer', () => {
    const gate = gateForWindow(fakeWindow({ search: '?join=k7qxm' }))!;
    expect(gate.invite).toEqual({ code: 'K7QXM', link: 'https://play.example.com/?join=K7QXM' });
  });

  it('ignores an invalid join code (no invite block)', () => {
    expect(gateForWindow(fakeWindow({ search: '?join=K0QXM' }))!.invite).toBeNull();
    expect(gateForWindow(fakeWindow({ search: '?join=' }))!.invite).toBeNull();
  });

  it('reads navigator.userAgentData.mobile when present', () => {
    const w = fakeWindow({
      navigator: { userAgent: DESKTOP_UA, maxTouchPoints: 5, userAgentData: { mobile: true } },
    });
    expect(gateForWindow(w)).toMatchObject({ reason: 'phone' });
  });
});

describe('mountDeviceGate', () => {
  let host: HTMLElement;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
  });
  afterEach(() => host.remove());

  it('renders an accessible, readable message with the game name and no canvas', () => {
    mountDeviceGate(host, { reason: 'phone', invite: null });
    const h1 = host.querySelector('h1')!;
    expect(h1.textContent).toBe(`${GAME_NAME} is not playable on this device yet`);
    const text = host.textContent!;
    expect(text).toContain(`${GAME_NAME} needs a keyboard and a larger screen.`);
    expect(text).toContain('It is not playable on phones or tablets yet.');
    expect(text).toContain('Please open it on a desktop or laptop (Chrome or Edge).');
    expect(host.querySelector('canvas')).toBeNull();
    expect(host.querySelector('main, [role="main"], section')).not.toBeNull();
    expect(host.querySelector('[data-gate="invite"]')).toBeNull();
  });

  it('adds a device-specific line', () => {
    const line = (reason: 'phone' | 'tablet' | 'touch-only') => {
      host.replaceChildren();
      mountDeviceGate(host, { reason, invite: null });
      return host.querySelector('[data-gate="device"]')!.textContent;
    };
    expect(line('phone')).toMatch(/phone/i);
    expect(line('tablet')).toMatch(/tablet/i);
    expect(line('touch-only')).toMatch(/touch/i);
  });

  it('for an invite shows the room code, the link and a Copy button that copies it', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    mountDeviceGate(host, { reason: 'phone', invite: { code: 'K7QXM', link: 'https://play.example.com/?join=K7QXM' } });
    expect(host.querySelector('[data-gate="code"]')!.textContent).toBe('K7QXM');
    const link = host.querySelector<HTMLInputElement>('[data-gate="link"]')!;
    expect(link.value).toBe('https://play.example.com/?join=K7QXM');
    expect(link.readOnly).toBe(true);
    const copy = host.querySelector<HTMLButtonElement>('[data-gate="copy"]')!;
    expect(copy.type).toBe('button');
    copy.click();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith('https://play.example.com/?join=K7QXM');
    expect(copy.textContent).toBe('Copied');
    expect(host.textContent).toMatch(/on a computer, open this link, or choose Play Online, then Join a room, and type the code/i);
  });

  it('falls back to selecting the link when copying is blocked', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockRejectedValue(new Error('no')) }, configurable: true });
    mountDeviceGate(host, { reason: 'phone', invite: { code: 'K7QXM', link: 'https://x.test/?join=K7QXM' } });
    const copy = host.querySelector<HTMLButtonElement>('[data-gate="copy"]')!;
    copy.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(copy.textContent).toBe('Press and hold the link to copy it');
  });

  it('destroy removes the page', () => {
    const gate = mountDeviceGate(host, { reason: 'tablet', invite: null });
    gate.destroy();
    expect(host.querySelector('.device-gate')).toBeNull();
  });
});
