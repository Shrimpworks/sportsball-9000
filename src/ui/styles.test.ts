import { describe, expect, it } from 'vitest';

// The project has no @types/node; read the file through process.getBuiltinModule.
// (`?raw` would be empty here: vitest does not process CSS.)
type Fs = { readFileSync(p: string, enc: 'utf8'): string };
const fs = (globalThis as unknown as { process: { getBuiltinModule(id: 'node:fs'): Fs } }).process.getBuiltinModule('node:fs');
const css = fs.readFileSync(new URL('./styles.css', import.meta.url).pathname, 'utf8');

// A merge slip once left a `@media` block unclosed, which nested the whole device-gate stylesheet inside it so
// the gate only styled at <= 640px wide. These guards catch an unbalanced stylesheet and that kind of nesting.
const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');

describe('styles.css structure', () => {
  it('is read (not empty)', () => {
    expect(css.length).toBeGreaterThan(10_000);
    expect(stripped).toContain('.device-gate');
  });

  it('an aria-disabled button (Rematch while waiting, kept focusable) looks disabled like a disabled one', () => {
    expect(stripped).toMatch(/\.arena-button:disabled,\s*\.arena-button\[aria-disabled='true'\]\s*\{[^}]*opacity: 0\.55/);
  });

  it('has balanced braces', () => {
    const open = (stripped.match(/\{/g) ?? []).length;
    const close = (stripped.match(/\}/g) ?? []).length;
    expect(open).toBe(close);
  });

  it('every section banner comment starts at the top level (nothing swallows the section after it)', () => {
    // Depth at each `/* ---- Section ---- */` banner in the ORIGINAL text (comments included): must be 0.
    const banners = [...css.matchAll(/\/\* ---- [^*]+ ---- \*\//g)].map((m) => ({ name: m[0], at: m.index! }));
    expect(banners.length).toBeGreaterThan(5);
    for (const banner of banners) {
      const before = css.slice(0, banner.at).replace(/\/\*[\s\S]*?\*\//g, '');
      const depth = (before.match(/\{/g) ?? []).length - (before.match(/\}/g) ?? []).length;
      expect(depth, `${banner.name} is nested inside an unclosed block`).toBe(0);
    }
  });

  it('the device-gate rules are top-level (they must style a tablet wider than 640px)', () => {
    const at = css.indexOf('.device-gate {');
    expect(at).toBeGreaterThan(0);
    const before = css.slice(0, at).replace(/\/\*[\s\S]*?\*\//g, '');
    expect((before.match(/\{/g) ?? []).length - (before.match(/\}/g) ?? []).length).toBe(0);
  });

  it('never nests rules deeper than one @media level', () => {
    let depth = 0;
    let max = 0;
    for (const ch of stripped) {
      if (ch === '{') max = Math.max(max, ++depth);
      else if (ch === '}') depth -= 1;
      expect(depth).toBeGreaterThanOrEqual(0);
    }
    expect(depth).toBe(0);
    expect(max).toBeLessThanOrEqual(2);
  });
});
