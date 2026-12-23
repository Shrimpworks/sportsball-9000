// Plain-language summary of an online match from the dev logs.
//   npm run netlog -- ROOM [--dir /tmp/arena-net-logs] [--all] [--relay http://127.0.0.1:8787]
// Reads <dir>/<ROOM>-<role>-<start>.jsonl (newest per role unless --all) and relay-<ROOM>.jsonl
// (falls back to fetching the local relay's /debug/<ROOM>/log). See src/dev/netlog-summary.ts.

import { type ClientLog, parseLines, summarize } from '../src/dev/netlog-summary';

type NodeProcess = {
  argv: string[];
  stdout: { write(s: string): void };
  stderr: { write(s: string): void };
  exit(code: number): never;
  getBuiltinModule(id: 'node:fs'): {
    readdirSync(p: string): string[];
    readFileSync(p: string, enc: 'utf8'): string;
    existsSync(p: string): boolean;
  };
};
const process: NodeProcess = (globalThis as unknown as { process: NodeProcess }).process;
const fs = process.getBuiltinModule('node:fs');

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const room = args.find((a) => /^[A-Z0-9]{5,6}$/i.test(a))?.toUpperCase();
if (!room) {
  process.stderr.write('usage: npm run netlog -- ROOM [--dir DIR] [--all] [--relay URL]\n');
  process.exit(2);
}
const dir = flag('--dir') ?? '/tmp/arena-net-logs';
const all = args.includes('--all');
const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
const mine = files.filter((f) => f.startsWith(`${room}-`) && f.endsWith('.jsonl')).sort();
// newest start per role unless --all
const picked = new Map<string, string>();
for (const f of mine) picked.set(all ? f : f.split('-')[1]!, f);
const clients: ClientLog[] = [...picked.values()].map((f) => ({ name: f, entries: parseLines(fs.readFileSync(`${dir}/${f}`, 'utf8')) }));

let relayText = fs.existsSync(`${dir}/relay-${room}.jsonl`) ? fs.readFileSync(`${dir}/relay-${room}.jsonl`, 'utf8') : '';
// Prefer the live relay log (fresher than the last upload). Try the playtest relay (8787) and the dev relay (8788).
const relayUrls = flag('--relay') ? [flag('--relay')!] : ['http://127.0.0.1:8787', 'http://127.0.0.1:8788'];
for (const relayUrl of relayUrls) {
  try {
    const r = await fetch(`${relayUrl}/debug/${room}/log`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) {
      const t = await r.text();
      if (t.length > relayText.length) relayText = t;
    }
  } catch {
    /* relay not running: use the uploaded file */
  }
}
if (clients.length === 0 && !relayText) {
  process.stderr.write(`no logs for room ${room} in ${dir}\n`);
  process.exit(1);
}
process.stdout.write(summarize(room, clients, parseLines(relayText)) + '\n');
