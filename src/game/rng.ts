// Seeded randomness. Owned by the lead.
//
// The AI must not mutate MatchState, so it draws noise statelessly with `noise(seed, ...keys)`
// keyed by e.g. (state.seed, state.tick, athleteId, channel). Batch tools use `createRng`.

/** Mix 32-bit integers into one well-distributed 32-bit hash. */
function mix(h: number, k: number): number {
  k = Math.imul(k, 0xcc9e2d51);
  k = (k << 15) | (k >>> 17);
  k = Math.imul(k, 0x1b873593);
  h ^= k;
  h = (h << 13) | (h >>> 19);
  return (Math.imul(h, 5) + 0xe6546b64) | 0;
}

function finalize(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Deterministic value in [0, 1) for a seed and integer keys. Pure; same inputs, same output. */
export function noise(seed: number, ...keys: number[]): number {
  let h = seed | 0;
  for (const k of keys) h = mix(h, k | 0);
  return finalize(h ^ keys.length) / 4294967296;
}

/** Deterministic value in [-1, 1). */
export function signedNoise(seed: number, ...keys: number[]): number {
  return noise(seed, ...keys) * 2 - 1;
}

/** Sequential PRNG (mulberry32) returning [0, 1). For batch runners and seeding. */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fresh 32-bit seed from a [0, 1) random source (e.g. Math.random in the browser). */
export function randomSeed(random: () => number): number {
  return Math.floor(random() * 4294967296) >>> 0;
}
