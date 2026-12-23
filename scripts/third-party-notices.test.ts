// Guards the shipped third-party notices: the generator reads the lockfile and installed packages, fails on
// non-permissive or unknown licenses, and `vite build` writes THIRD_PARTY_NOTICES.txt plus a license header on the chunk
// that contains Phaser.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'vite';
import {
  AUDIO_LICENSES,
  NOTICES_FILE,
  bannerFor,
  checkAudioEntry,
  collectAudioAssets,
  checkLicense,
  collectShippedPackages,
  lockPathFromFile,
  packageNameFromLockPath,
  packagesForModules,
  renderNotices,
  type AudioAsset,
  type ShippedPackage,
} from './third-party-notices.mjs';

// The project has no @types/node; Node built-ins come from process.getBuiltinModule.
type Builtins = { getBuiltinModule(id: string): unknown };
const proc = (globalThis as unknown as { process: Builtins }).process;
const fs = proc.getBuiltinModule('node:fs') as {
  existsSync(p: string): boolean;
  mkdirSync(p: string, o?: { recursive: boolean }): void;
  mkdtempSync(prefix: string): string;
  readdirSync(p: string): string[];
  readFileSync(p: string, enc: 'utf8'): string;
  realpathSync(p: string): string;
  rmSync(p: string, o: { recursive: boolean; force: boolean }): void;
  writeFileSync(p: string, data: string): void;
};
const { join } = proc.getBuiltinModule('node:path') as { join(...parts: string[]): string };
const { tmpdir } = proc.getBuiltinModule('node:os') as { tmpdir(): string };

const repoRoot = fs.realpathSync(new URL('..', import.meta.url).pathname);
const MIT = 'The MIT License (MIT)\n\nCopyright (c) 2020 Example Person\n\nPermission is hereby granted, free of charge...';
const temps: string[] = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'notices-'));
  temps.push(dir);
  return dir;
};
afterAll(() => temps.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

type FakePkg = { path: string; version?: string; license?: unknown; dev?: boolean; files?: Record<string, string>; deps?: Record<string, string> };
/** A tiny project: package-lock.json plus node_modules/<pkg>/{package.json, files}. */
function fakeProject(pkgs: FakePkg[]): string {
  const root = tempDir();
  const packages: Record<string, unknown> = { '': { name: 'game', version: '1.0.0' } };
  for (const p of pkgs) {
    const name = packageNameFromLockPath(p.path);
    const version = p.version ?? '1.0.0';
    packages[p.path] = { version, license: p.license, ...(p.dev ? { dev: true } : {}), ...(p.deps ? { dependencies: p.deps } : {}) };
    const dir = join(root, ...p.path.split('/'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, license: p.license }));
    for (const [file, text] of Object.entries(p.files ?? { LICENSE: MIT })) fs.writeFileSync(join(dir, file), text);
  }
  fs.writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages }));
  return root;
}

describe('checkLicense', () => {
  it('accepts permissive SPDX ids and expressions', () => {
    for (const ok of ['MIT', 'ISC', 'BSD-3-Clause', 'Apache-2.0', '0BSD', 'MIT OR Apache-2.0', '(MIT OR GPL-3.0)', 'MIT AND ISC']) expect(checkLicense(ok), ok).toBeNull();
  });
  it('rejects copyleft, unknown, missing and unparseable licenses', () => {
    for (const bad of ['GPL-3.0', 'LGPL-2.1', 'MPL-2.0', 'UNLICENSED', 'SEE LICENSE IN LICENSE', 'MIT AND GPL-3.0', 'GPL-2.0 OR LGPL-3.0', '(MIT OR ISC) AND GPL-3.0', '', undefined, null, { type: 'MIT' }]) {
      expect(checkLicense(bad), String(bad)).not.toBeNull();
    }
  });
});

describe('lockfile paths', () => {
  it('maps lockfile paths and module files to package names and lock paths', () => {
    expect(packageNameFromLockPath('node_modules/phaser')).toBe('phaser');
    expect(packageNameFromLockPath('node_modules/a/node_modules/@s/b')).toBe('@s/b');
    expect(lockPathFromFile('node_modules/phaser/dist/phaser.esm.js')).toBe('node_modules/phaser');
    expect(lockPathFromFile('node_modules/a/node_modules/@s/b/x.js?commonjs-es-import')).toBe('node_modules/a/node_modules/@s/b');
    expect(lockPathFromFile('src/main.ts')).toBeNull();
  });
});

describe('collectShippedPackages', () => {
  it('lists runtime packages with full license and NOTICE text, and excludes dev-only tools', () => {
    const root = fakeProject([
      { path: 'node_modules/b-lib', license: 'Apache-2.0', files: { LICENSE: 'Apache License\nVersion 2.0', NOTICE: 'b-lib\nCopyright 2021 B Corp' } },
      { path: 'node_modules/a-lib', license: 'MIT', deps: { 'b-lib': '^1.0.0' } },
      { path: 'node_modules/dev-tool', license: 'MPL-2.0', dev: true },
    ]);
    const pkgs = collectShippedPackages({ root });
    expect(pkgs.map((p) => p.name)).toEqual(['a-lib', 'b-lib']);
    expect(pkgs[0]).toMatchObject({ license: 'MIT', copyright: ['Copyright (c) 2020 Example Person'], dependencies: ['node_modules/b-lib'] });
    expect(pkgs[0]!.licenseFiles[0]!.text).toBe(MIT);
    const text = renderNotices(pkgs);
    expect(text).toContain('Apache License\nVersion 2.0');
    expect(text).toContain('[NOTICE]\n\nb-lib\nCopyright 2021 B Corp');
    expect(text).not.toContain('dev-tool');
  });

  it('fails on a non-permissive, unknown or undeclared license, a missing LICENSE file, or a version out of sync', () => {
    const cases: [FakePkg, RegExp][] = [
      [{ path: 'node_modules/x', license: 'GPL-3.0' }, /x 1\.0\.0: license "GPL-3\.0" is not on the permissive allowlist/],
      [{ path: 'node_modules/x', license: 'SEE LICENSE IN EULA' }, /not on the permissive allowlist/],
      [{ path: 'node_modules/x' }, /x 1\.0\.0: no license declared/],
      [{ path: 'node_modules/x', license: 'MIT', files: { 'README.md': 'hi' } }, /no LICENSE file/],
    ];
    for (const [pkg, message] of cases) expect(() => collectShippedPackages({ root: fakeProject([pkg]) })).toThrow(message);

    const root = fakeProject([{ path: 'node_modules/x', license: 'MIT' }]);
    const lock = JSON.parse(fs.readFileSync(join(root, 'package-lock.json'), 'utf8'));
    lock.packages['node_modules/x'].version = '2.0.0';
    fs.writeFileSync(join(root, 'package-lock.json'), JSON.stringify(lock));
    expect(() => collectShippedPackages({ root })).toThrow(/installed 1\.0\.0 but package-lock\.json has 2\.0\.0/);
  });

  it('reads this repo: phaser and eventemitter3, both MIT, with their own license files', () => {
    const pkgs = collectShippedPackages({ root: repoRoot });
    expect(pkgs.map((p) => `${p.name}@${p.version} ${p.license}`)).toEqual(['eventemitter3@5.0.4 MIT', 'phaser@4.2.1 MIT']);
    expect(pkgs.find((p) => p.name === 'phaser')!.licenseFiles[0]!.text).toBe(fs.readFileSync(join(repoRoot, 'node_modules/phaser/LICENSE.md'), 'utf8').replace(/\r\n?/g, '\n').trim());
    const lock = JSON.parse(fs.readFileSync(join(repoRoot, 'package-lock.json'), 'utf8')) as { packages: Record<string, { dev?: boolean }> };
    const devOnly = Object.keys(lock.packages).filter((k) => lock.packages[k]!.dev).map(packageNameFromLockPath);
    expect(devOnly).toEqual(expect.arrayContaining(['vite', 'vitest', 'lightningcss']));
    for (const name of devOnly) expect(pkgs.map((p) => p.name)).not.toContain(name);
  });

  it('THIRD_PARTY_NOTICES.md lists the same shipped packages as the lockfile', () => {
    const md = fs.readFileSync(join(repoRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8');
    const section = md.split('## Shipped in the game bundle')[1]!.split('\n## ')[0]!;
    const rows = [...section.matchAll(/^\| (\S+) \| (\S+) \| (.+?) \|$/gm)].map((m) => `${m[1]}@${m[2]} ${m[3]}`).filter((r) => !r.startsWith('Package@') && !r.startsWith('---'));
    expect(rows.sort()).toEqual(collectShippedPackages({ root: repoRoot }).map((p) => `${p.name}@${p.version} ${p.license}`));
  });
});

describe('renderNotices and bannerFor', () => {
  const pkg = (name: string, version = '1.0.0'): ShippedPackage => ({
    lockPath: `node_modules/${name}`, name, version, license: 'MIT', source: null, copyright: [`Copyright (c) 2020 ${name} authors`],
    licenseFiles: [{ name: 'LICENSE', text: MIT }], noticeFiles: [], dependencies: [],
  });

  it('is deterministic: same text whatever the input order, LF endings, no dates', () => {
    const a = renderNotices([pkg('zeta'), pkg('alpha'), pkg('mid')]);
    expect(renderNotices([pkg('mid'), pkg('zeta'), pkg('alpha')])).toBe(a);
    expect(a.indexOf('alpha 1.0.0')).toBeLessThan(a.indexOf('mid 1.0.0'));
    expect(a).not.toMatch(/\r|\b20\d\d-\d\d-\d\d\b/);
    expect(a.endsWith('\n')).toBe(true);
  });

  it('builds a /*! @license */ banner that cannot close early', () => {
    const banner = bannerFor([{ ...pkg('evil'), copyright: ['Copyright (c) 2020 a */ alert(1) /*'] }]);
    expect(banner.startsWith('/*! @license\n')).toBe(true);
    expect(banner.match(/\*\//g)).toHaveLength(1);
    expect(banner).toContain(NOTICES_FILE);
    expect(bannerFor([])).toBe('');
  });

  it('attributes a chunk to its packages plus their runtime dependencies, and reports unknown node_modules code', () => {
    const root = '/repo';
    const phaser = { ...pkg('phaser'), dependencies: ['node_modules/eventemitter3'] };
    const pkgs = [phaser, pkg('eventemitter3')];
    const ids = ['/repo/src/main.ts', '/repo/node_modules/phaser/dist/phaser.esm.js', '\0vite/preload-helper.js'];
    expect(packagesForModules(ids, pkgs, root)).toEqual({ packages: [pkgs[1], phaser], unknown: [] });
    expect(packagesForModules(['/repo/src/main.ts'], pkgs, root).packages).toEqual([]);
    expect(packagesForModules(['/repo/node_modules/vitest/dist/index.js'], pkgs, root).unknown).toEqual(['vitest']);
  });
});

describe('audio assets (src/audio/credits.json <-> public/audio/)', () => {
  const entry = (over: Partial<AudioAsset> = {}): AudioAsset => ({
    id: 'thud',
    file: 'public/audio/thud.mp3',
    title: 'Thud',
    author: 'Someone',
    source: 'https://example.org/thud',
    license: 'CC0-1.0',
    licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
    attribution: '"Thud" by Someone, CC0',
    changes: 'trimmed',
    checked: '2026-11-28',
    evidence: 'docs/thud.txt',
    ...over,
  });
  const repo = (credits: unknown, files: string[], evidence = ['docs/thud.txt']): string => {
    const root = tempDir();
    fs.mkdirSync(join(root, 'src/audio'), { recursive: true });
    fs.mkdirSync(join(root, 'public/audio'), { recursive: true });
    fs.mkdirSync(join(root, 'docs'), { recursive: true });
    if (credits !== undefined) fs.writeFileSync(join(root, 'src/audio/credits.json'), JSON.stringify(credits));
    for (const f of files) fs.writeFileSync(join(root, 'public/audio', f), 'x');
    for (const f of evidence) fs.writeFileSync(join(root, f), 'licence text');
    return root;
  };

  it('this repo: every credits.json entry has its file and evidence, and every file in public/audio has an entry', () => {
    const audio = collectAudioAssets({ root: repoRoot });
    expect(audio.length).toBeGreaterThan(0);
    const files = fs.readdirSync(join(repoRoot, 'public/audio')).filter((f) => /\.(mp3|ogg|opus|m4a|wav)$/.test(f)).sort();
    expect(audio.map((a) => a.file.replace('public/audio/', '')).sort()).toEqual(files);
    for (const a of audio) {
      expect(checkAudioEntry(a)).toEqual([]);
      expect(fs.existsSync(join(repoRoot, a.evidence))).toBe(true);
    }
  });

  it('THIRD_PARTY_NOTICES.md lists the same audio assets as credits.json', () => {
    const md = fs.readFileSync(join(repoRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8');
    const section = md.split('## Audio assets')[1]!.split('\n## ')[0]!;
    const rows = [...section.matchAll(/^\| `([^`]+)` \|[^|]+\| ([^|]+) \| ([^|]+) \|/gm)].map((m) => [m[1], m[2]!.trim(), m[3]!.trim()]);
    expect(rows).toEqual(collectAudioAssets({ root: repoRoot }).map((a) => [a.id, a.author, a.license]));
  });

  it('only allowlisted licenses: no BY-SA, NC, ND or unknown', () => {
    expect(AUDIO_LICENSES).toEqual(['CC0-1.0', 'CC-BY-4.0', 'CC-BY-3.0', 'OGA-BY-3.0']);
    for (const bad of ['CC-BY-SA-4.0', 'CC-BY-NC-4.0', 'CC-BY-ND-4.0', 'GPL-3.0', 'Pixabay', '']) {
      expect(checkAudioEntry(entry({ license: bad })).join(' '), bad).toMatch(/license|missing/);
    }
    expect(checkAudioEntry(entry())).toEqual([]);
    expect(checkAudioEntry({ id: 'x' }).length).toBeGreaterThan(5);
  });

  it('fails when a file has no entry, an entry has no file, evidence is missing, or the license is not allowed', () => {
    expect(collectAudioAssets({ root: repo([entry()], ['thud.mp3']) })).toHaveLength(1);
    expect(() => collectAudioAssets({ root: repo([entry()], ['thud.mp3', 'extra.mp3']) })).toThrow(/extra\.mp3: no entry/);
    expect(() => collectAudioAssets({ root: repo([entry()], []) })).toThrow(/thud\.mp3 does not exist/);
    expect(() => collectAudioAssets({ root: repo([entry()], ['thud.mp3'], []) })).toThrow(/evidence docs\/thud\.txt does not exist/);
    expect(() => collectAudioAssets({ root: repo([entry({ license: 'CC-BY-NC-4.0' })], ['thud.mp3']) })).toThrow(/allowlist/);
    expect(() => collectAudioAssets({ root: repo(undefined, ['orphan.mp3']) })).toThrow(/orphan\.mp3: no entry/);
    expect(collectAudioAssets({ root: repo(undefined, []) })).toEqual([]);
  });

  it('renders a deterministic Audio assets section after the packages', () => {
    const a = [entry({ id: 'zap', title: 'Zap' }), entry()];
    const text = renderNotices([], a);
    expect(text).toBe(renderNotices([], [...a].reverse()));
    expect(text).toContain('Audio assets\n------------');
    expect(text.indexOf('thud ')).toBeLessThan(text.indexOf('zap '));
    expect(text).toContain('Thud (audio/thud.mp3)\nAuthor: Someone\nSource: https://example.org/thud\nLicense: CC0-1.0 (https://creativecommons.org/publicdomain/zero/1.0/)');
    expect(text).toContain('Credit: "Thud" by Someone, CC0');
    expect(renderNotices([])).not.toContain('Audio assets');
  });
});

describe('vite build', () => {
  let outDir = '';
  beforeAll(async () => {
    outDir = tempDir();
    await build({ root: repoRoot, configFile: join(repoRoot, 'vite.config.ts'), logLevel: 'silent', build: { outDir, emptyOutDir: true } });
  }, 60_000);

  it(`writes ${NOTICES_FILE} at the site root with the generated notices`, () => {
    const file = join(outDir, NOTICES_FILE);
    expect(fs.existsSync(file)).toBe(true);
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toBe(renderNotices(collectShippedPackages({ root: repoRoot }), collectAudioAssets({ root: repoRoot })));
    expect(text).toContain('Audio assets');
    expect(text).toContain('Credit: "CRWDCheer_Cheering, Whistling, No Clapping" by ShangusBurger');
    expect(text).toContain('phaser 4.2.1');
    expect(text).toContain('eventemitter3 5.0.4');
    expect(text).toContain('Copyright (c) 2026 Richard Davey, Phaser Studio Inc.');
    expect(text).toContain('THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND');
    for (const dev of ['vite', 'vitest', 'typescript', 'lightningcss', 'wrangler']) expect(text).not.toMatch(new RegExp(`^${dev} `, 'm'));
    // Workers Static Assets serves everything in dist/ unless dist/.assetsignore excludes it.
    expect(fs.existsSync(join(outDir, '.assetsignore'))).toBe(false);
  });

  it('keeps a license header on the chunk that contains Phaser (added after minification)', () => {
    const assets = join(outDir, 'assets');
    const chunks = fs.readdirSync(assets).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(join(assets, f), 'utf8'));
    const phaserChunks = chunks.filter((c) => c.includes('Phaser v') || c.length > 500_000);
    expect(phaserChunks.length).toBeGreaterThan(0);
    for (const code of phaserChunks) {
      expect(code.startsWith('/*! @license\n')).toBe(true);
      const header = code.slice(0, code.indexOf('*/') + 2);
      expect(header).toContain('phaser 4.2.1 (MIT) Copyright (c) 2026 Richard Davey, Phaser Studio Inc.');
      expect(header).toContain('eventemitter3 5.0.4 (MIT) Copyright (c) 2014 Arnout Kazemier');
      expect(header).toContain(NOTICES_FILE);
    }
  });
});
