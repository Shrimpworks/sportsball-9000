import { describe, expect, it } from 'vitest';
import { netlogMiddleware } from './netlog-middleware';

type NodeLike = {
  getBuiltinModule(id: 'node:http'): {
    createServer(h: (req: unknown, res: unknown) => void): { listen(p: number, h: string, cb: () => void): void; address(): { port: number }; close(): void };
  };
  getBuiltinModule(id: 'node:fs'): { mkdtempSync(p: string): string; readFileSync(p: string, e: 'utf8'): string; existsSync(p: string): boolean; readdirSync(p: string): string[] };
  getBuiltinModule(id: 'node:os'): { tmpdir(): string };
};
const proc = (globalThis as unknown as { process: NodeLike }).process;

async function withServer<T>(fn: (base: string, dir: string) => Promise<T>): Promise<T> {
  const fs = proc.getBuiltinModule('node:fs');
  const dir = fs.mkdtempSync(`${proc.getBuiltinModule('node:os').tmpdir()}/netlog-test-`) + '/logs'; // dir does not exist yet
  const mw = netlogMiddleware(dir);
  const server = proc.getBuiltinModule('node:http').createServer((req, res) => mw(req as never, res as never, () => ((res as { statusCode: number; end(s: string): void }).statusCode = 404, (res as { end(s: string): void }).end('next'))));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`, dir);
  } finally {
    server.close();
  }
}

describe('netlog dev middleware', () => {
  it('creates the dir and appends batches to <room>-<role>-<start>.jsonl', async () => {
    await withServer(async (base, dir) => {
      const fs = proc.getBuiltinModule('node:fs');
      const r1 = await fetch(`${base}/__netlog/ABCDE/host?s=1700000000000`, { method: 'POST', body: '{"type":"a"}\n' });
      expect(r1.status).toBe(204);
      const r2 = await fetch(`${base}/__netlog/ABCDE/host?s=1700000000000`, { method: 'POST', body: '{"type":"b"}\n' });
      expect(r2.status).toBe(204);
      expect(fs.readFileSync(`${dir}/ABCDE-host-1700000000000.jsonl`, 'utf8')).toBe('{"type":"a"}\n{"type":"b"}\n');
    });
  });
  it('relay uploads overwrite relay-<room>.jsonl', async () => {
    await withServer(async (base, dir) => {
      const fs = proc.getBuiltinModule('node:fs');
      await fetch(`${base}/__netlog/ABCDE/relay?s=1700000000000&replace=1`, { method: 'POST', body: 'one\n' });
      await fetch(`${base}/__netlog/ABCDE/relay?s=1700000000000&replace=1`, { method: 'POST', body: 'two\n' });
      expect(fs.readFileSync(`${dir}/relay-ABCDE.jsonl`, 'utf8')).toBe('two\n');
    });
  });
  it('rejects bad input and passes other routes through', async () => {
    await withServer(async (base, dir) => {
      const fs = proc.getBuiltinModule('node:fs');
      expect((await fetch(`${base}/__netlog/ABCDE/host?s=abc`, { method: 'POST', body: 'x' })).status).toBe(400);
      expect((await fetch(`${base}/__netlog/ABCDE/host?s=1700000000000`)).status).toBe(405);
      expect((await fetch(`${base}/__netlog/../../etc/passwd?s=1700000000000`, { method: 'POST', body: 'x' })).status).toBe(404); // not a netlog route
      expect((await fetch(`${base}/__netlog/abcde/ho%2Fst?s=1700000000000`, { method: 'POST', body: 'x' })).status).toBe(404);
      expect((await fetch(`${base}/other`)).status).toBe(404);
      expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
    });
  });
});
