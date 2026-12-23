// Rollback scenario grid. Usage:
//   npx tsx scripts/rollback-grid.ts [--quick] [--core] [--matches N] [--transport udp|tcp] [--out file]
// --core runs the lead's real rollback core (RollbackClient + rollback-mode relay); default is the reference peer.
// --quick: RTT 30/150 x jitter 0/50 x loss 0/5%, one match (about 15 s). Full: RTT 30/80/150/250 x
// jitter 0/20/50 x loss 0/2/5%, 2 matches per cell (a few minutes). Exit code 1 if any oracle or hash check fails.

import { runCoreMatch } from '../src/net/rollback-core-run';
import { FULL_GRID, QUICK_GRID, renderGrid, renderVsSpike, runGrid } from '../src/net/rollback-grid';

type NodeProcess = {
  argv: string[];
  stderr: { write(s: string): void; isTTY?: boolean };
  exit(code: number): never;
  getBuiltinModule(id: 'node:fs'): { writeFileSync(path: string, data: string): void };
};
const process: NodeProcess = (globalThis as unknown as { process: NodeProcess }).process;
const fs = process.getBuiltinModule('node:fs');
const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const quick = process.argv.includes('--quick');
const grid = quick ? QUICK_GRID : FULL_GRID;
const matches = Number(arg('matches') ?? (quick ? 1 : 2));
const transport = (arg('transport') ?? 'udp') as 'udp' | 'tcp';
const core = process.argv.includes('--core');
const t0 = Date.now();
const cells = runGrid(
  { ...grid, matches, transport, ...(core ? { runMatch: runCoreMatch } : {}), onCell: (d, t) => process.stderr.isTTY && process.stderr.write(`\r${d}/${t} cells`) },
);
if (process.stderr.isTTY) process.stderr.write('\n');
const md = [renderGrid(cells, `${core ? 'Real rollback core via relay' : 'Reference peer, peer-to-peer'} (${transport === 'udp' ? 'unordered' : 'ordered'} links, delay 2, window 8, ${matches} match(es) per cell)`), renderVsSpike(cells)].join('\n');
console.log(md);
console.log(`(${((Date.now() - t0) / 1000).toFixed(1)} s)`);
const out = arg('out');
if (out) fs.writeFileSync(out, `${md}\n`);
if (cells.some((c) => c.oracleFailures > 0 || c.desyncs > 0)) process.exit(1);
