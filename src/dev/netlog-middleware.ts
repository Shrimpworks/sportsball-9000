// DEV ONLY (Vite dev server): POST /__netlog/:room/:role?s=<startTimestamp>[&replace=1]
// appends the JSON-lines body to <dir>/<room>-<role>-<start>.jsonl; role "relay" with replace=1
// overwrites <dir>/relay-<room>.jsonl (the page uploads the relay's current log). Dir defaults to
// /tmp/arena-net-logs (env ARENA_NET_LOGS overrides). Never part of the production build.
// The project has no @types/node: the few Node APIs used are typed locally.

type Req = { method?: string; url?: string; on(ev: 'data', cb: (c: Uint8Array | string) => void): void; on(ev: 'end' | 'error', cb: () => void): void; destroy?: () => void };
type Res = { statusCode: number; setHeader(k: string, v: string): void; end(body?: string): void };
type Fs = {
  mkdirSync(p: string, o: { recursive: boolean }): void;
  appendFileSync(p: string, d: string): void;
  writeFileSync(p: string, d: string): void;
};
type NodeProcess = { env: Record<string, string | undefined>; getBuiltinModule(id: 'node:fs'): Fs };

export const DEFAULT_LOG_DIR = '/tmp/arena-net-logs';
const MAX_BODY = 5_000_000;
const ROUTE = /^\/__netlog\/([A-Z0-9]{5,6})\/([A-Za-z0-9_-]{1,16})\?(.*)$/;

export function netlogMiddleware(dir?: string): (req: Req, res: Res, next: () => void) => void {
  const proc = (globalThis as unknown as { process: NodeProcess }).process;
  const fs = proc.getBuiltinModule('node:fs');
  const root = dir ?? proc.env.ARENA_NET_LOGS ?? DEFAULT_LOG_DIR;
  let ready = false;
  return (req, res, next) => {
    const m = req.url ? ROUTE.exec(req.url) : null;
    if (!m) return next();
    if (req.method !== 'POST') {
      res.statusCode = 405;
      return res.end('POST only');
    }
    const [, room, role, query] = m as unknown as [string, string, string, string];
    const params = new URLSearchParams(query);
    const start = params.get('s') ?? '';
    if (!/^\d{6,16}$/.test(start)) {
      res.statusCode = 400;
      return res.end('bad start timestamp');
    }
    const chunks: string[] = [];
    let size = 0;
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      const text = typeof c === 'string' ? c : new TextDecoder().decode(c);
      size += text.length;
      if (size > MAX_BODY) {
        aborted = true;
        res.statusCode = 413;
        res.end('too large');
        return;
      }
      chunks.push(text);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        if (!ready) {
          fs.mkdirSync(root, { recursive: true });
          ready = true;
        }
        const body = chunks.join('');
        if (role === 'relay') fs.writeFileSync(`${root}/relay-${room}.jsonl`, body);
        else fs.appendFileSync(`${root}/${room}-${role}-${start}.jsonl`, body);
        res.statusCode = 204;
        res.end();
      } catch (e) {
        res.statusCode = 500;
        res.end(String(e));
      }
    });
    req.on('error', () => {
      res.statusCode = 400;
      res.end();
    });
  };
}
