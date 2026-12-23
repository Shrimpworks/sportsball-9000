// Records the two-human golden input log: both human slots driven by the AI's decisions for the two
// controlled athletes through a keyboard-human filter (see rollback-model.recordTrace). Only inputs
// are stored; expected hashes are computed live by e2e/determinism.spec.ts.
//   npx tsx scripts/golden-record.ts          -> src/net/golden/replay-1.json
import { PRESETS } from '../src/game/config';
import { b64encode, type GoldenFixture } from '../src/net/golden-replay';
import { recordTrace } from '../src/net/rollback-model';

type NodeProcess = { getBuiltinModule(id: 'node:fs'): { writeFileSync(path: string, data: string): void } };
const fs = (globalThis as unknown as { process: NodeProcess }).process.getBuiltinModule('node:fs');

const seed = 2026;
const presetIndex = 0;
const trace = recordTrace(seed, presetIndex);
const bytes: number[] = [];
for (let t = 0; t < trace.ticks; t += 1) bytes.push(trace.home[t]!, trace.away[t]!);
const fixture: GoldenFixture = {
  version: 1,
  note: 'Recorded two-human input log (both slots, human-like). Regenerate with: npx tsx scripts/golden-record.ts',
  setup: { presetId: PRESETS[presetIndex]!.id, seed, difficulty: { home: 'pro', away: 'pro' } },
  inputs: b64encode(bytes),
  ticks: trace.ticks,
};
fs.writeFileSync('src/net/golden/replay-1.json', `${JSON.stringify(fixture)}\n`);
console.log(`wrote src/net/golden/replay-1.json: ${fixture.ticks} ticks`);
