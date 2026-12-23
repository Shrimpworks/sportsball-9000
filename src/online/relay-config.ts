// Where the relay lives.
//  - VITE_RELAY_URL (build time) wins: e2e and local development point it at `wrangler dev` (ws://127.0.0.1:8787).
//  - Otherwise, on a real host the relay is the SAME origin (one Worker serves the site and /ws/*):
//    wss://<host>/ws/<code>.
//  - On localhost without VITE_RELAY_URL the default is `wrangler dev --local` on port 8787.
export const DEFAULT_RELAY_URL = 'ws://127.0.0.1:8787';

type Loc = { protocol: string; host: string; hostname: string };

const isLocalHost = (h: string): boolean => h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';

export const relayUrl = (loc: Loc | undefined = typeof location === 'undefined' ? undefined : location, override?: string): string => {
  const v = override ?? (import.meta.env as Record<string, string | undefined>).VITE_RELAY_URL;
  if (v && v.trim() !== '') return v.trim().replace(/\/+$/, '');
  if (loc && !isLocalHost(loc.hostname)) return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}`;
  return DEFAULT_RELAY_URL;
};
