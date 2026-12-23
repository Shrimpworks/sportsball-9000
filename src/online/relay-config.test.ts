import { describe, expect, it } from 'vitest';
import { DEFAULT_RELAY_URL, relayUrl } from './relay-config';

const loc = (protocol: string, host: string) => ({ protocol, host, hostname: host.replace(/:\d+$/, '') });

describe('relay URL', () => {
  it('uses the same origin on a real host (one Worker serves site and relay)', () => {
    expect(relayUrl(loc('https:', 'sportsball.example.org'), '')).toBe('wss://sportsball.example.org');
    expect(relayUrl(loc('http:', 'example.test:8080'), '')).toBe('ws://example.test:8080');
  });
  it('defaults to wrangler dev on localhost', () => {
    expect(relayUrl(loc('http:', 'localhost:5173'), '')).toBe(DEFAULT_RELAY_URL);
    expect(relayUrl(loc('http:', '127.0.0.1:4173'), '')).toBe(DEFAULT_RELAY_URL);
    expect(relayUrl(undefined, '')).toBe(DEFAULT_RELAY_URL);
  });
  it('VITE_RELAY_URL wins everywhere and loses trailing slashes', () => {
    expect(relayUrl(loc('https:', 'x.example'), 'wss://relay.example/')).toBe('wss://relay.example');
  });
});
