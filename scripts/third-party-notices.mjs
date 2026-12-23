#!/usr/bin/env node
// Third-party license notices for the shipped game bundle.
//
//   vite build                                  the Vite plugin below writes dist/THIRD_PARTY_NOTICES.txt and puts a
//                                               short license header on every chunk that contains third-party code
//   node scripts/third-party-notices.mjs        print the same notices text to stdout
//
// Audio assets (docs/audio.md): every file in public/audio/ needs an entry in src/audio/credits.json (source, author,
// license, changes, date checked, attribution) and vice versa; the license must be on AUDIO_LICENSES and the evidence
// text must exist. They are listed in an "Audio assets" section after the packages. Procedural sound is our own code.
//
// Shipped packages are the runtime (non-dev) entries of package-lock.json. Each one is read from node_modules (its
// package.json and its own LICENSE/NOTICE files), so the text is never typed by hand. Output is deterministic: sorted
// by name, LF line endings, no dates. The build fails when a shipped package is missing, out of sync with the
// lockfile, has no license file, or has a license outside PERMISSIVE_LICENSES, and when a chunk contains code from a
// package that is not a runtime dependency (a dev-only tool leaking into the bundle).
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const NOTICES_FILE = 'THIRD_PARTY_NOTICES.txt';

// SPDX ids we accept for code that players download. Anything else (GPL, LGPL, MPL, unknown, UNLICENSED, missing) fails.
export const PERMISSIVE_LICENSES = Object.freeze(['0BSD', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'CC0-1.0', 'ISC', 'MIT', 'Unlicense', 'Zlib']);

/** Licenses we accept for shipped audio files (no BY-SA, NC, ND, GPL or custom terms). */
export const AUDIO_LICENSES = Object.freeze(['CC0-1.0', 'CC-BY-4.0', 'CC-BY-3.0', 'OGA-BY-3.0']);
export const AUDIO_CREDITS = 'src/audio/credits.json';
export const AUDIO_DIR = 'public/audio';
const AUDIO_FILE = /\.(mp3|ogg|opus|m4a|wav|webm|flac)$/i;
const AUDIO_FIELDS = ['id', 'file', 'title', 'author', 'source', 'license', 'licenseUrl', 'attribution', 'changes', 'checked', 'evidence'];

const RULE = '-'.repeat(72);
const LICENSE_FILE = /^(licen[cs]e|copying)([.\-_].*)?$/i;
const NOTICE_FILE = /^notice([.\-_].*)?$/i;
const COPYRIGHT_LINE = /^\s*Copyright\s+(\(c\)|©|\d)/i;

// ---- pure parts ----

/** Returns null when an SPDX expression is acceptable, else the reason it is not. Simple AND / OR expressions only. */
export function checkLicense(expression) {
  if (typeof expression !== 'string' || !expression.trim()) return 'no license declared';
  const text = expression.trim().replace(/^\((.*)\)$/, '$1');
  if (/[()]/.test(text) || (/\sAND\s/.test(text) && /\sOR\s/.test(text))) return `unsupported license expression "${expression}"`;
  const ok = (id) => PERMISSIVE_LICENSES.includes(id.trim());
  if (/\sOR\s/.test(text)) return text.split(/\sOR\s/).some(ok) ? null : `no permissive option in "${expression}"`;
  const ids = text.split(/\sAND\s/);
  const bad = ids.filter((id) => !ok(id));
  return bad.length ? `license "${bad.join(', ')}" is not on the permissive allowlist` : null;
}

/** "node_modules/a/node_modules/@s/b" -> "@s/b". */
export function packageNameFromLockPath(lockPath) {
  const rest = lockPath.split('node_modules/').pop() ?? '';
  const parts = rest.split('/');
  return rest.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** "node_modules/a/node_modules/@s/b/dist/x.js?query" -> "node_modules/a/node_modules/@s/b" (null if not in node_modules). */
export function lockPathFromFile(relPath) {
  const p = relPath.replace(/\\/g, '/').replace(/[?#].*$/, '');
  const at = p.lastIndexOf('node_modules/');
  if (at < 0) return null;
  const name = packageNameFromLockPath(p.slice(at));
  const start = p.indexOf('node_modules/');
  return start < 0 || !name ? null : `${p.slice(start, at)}node_modules/${name}`;
}

const normalize = (text) => text.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trimEnd()).join('\n').trim();

export function copyrightLines(licenseText) {
  return licenseText.split('\n').filter((l) => COPYRIGHT_LINE.test(l) && !/\[yyyy\]/i.test(l)).map((l) => l.trim());
}

const sourceUrl = (pkg) => {
  const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  const url = typeof pkg.homepage === 'string' && pkg.homepage ? pkg.homepage : repo;
  if (typeof url !== 'string' || !url) return null;
  return url.replace(/^git\+/, '').replace(/^git:\/\//, 'https://').replace(/^git@([^:]+):/, 'https://$1/').replace(/\.git$/, '');
};

const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : a.version > b.version ? 1 : 0);

/** Returns the problems with a credits.json entry (empty when it is complete and allowed). */
export function checkAudioEntry(entry) {
  const problems = [];
  const id = entry && typeof entry.id === 'string' && entry.id ? entry.id : '(no id)';
  for (const f of AUDIO_FIELDS) if (!entry || typeof entry[f] !== 'string' || !entry[f].trim()) problems.push(`${id}: missing "${f}"`);
  if (entry && typeof entry.license === 'string' && !AUDIO_LICENSES.includes(entry.license)) {
    problems.push(`${id}: license "${entry.license}" is not on the audio allowlist (${AUDIO_LICENSES.join(', ')})`);
  }
  if (entry && typeof entry.checked === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(entry.checked)) problems.push(`${id}: "checked" must be YYYY-MM-DD`);
  return problems;
}

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The full notices text: header, summary table, then each package's license (and NOTICE) text in full. */
export function renderNotices(packages, audio = []) {
  const list = [...packages].sort(byName);
  const width = Math.max(0, ...list.map((p) => `${p.name} ${p.version}`.length));
  const out = [
    'Third-party software notices for Sportsball 9000',
    '=================================================',
    '',
    'The Sportsball 9000 game code is our own. The files your browser downloads also contain the',
    'third-party packages below. Each is used under its own license, reproduced in full here.',
    'Generated at build time from package-lock.json and the installed packages',
    '(scripts/third-party-notices.mjs); do not edit by hand.',
    '',
    'Packages',
    '--------',
    ...list.map((p) => `${`${p.name} ${p.version}`.padEnd(width)}  ${p.license}`),
  ];
  for (const p of list) {
    out.push('', RULE, `${p.name} ${p.version}`, `License: ${p.license}`);
    if (p.source) out.push(`Source: ${p.source}`);
    out.push(RULE);
    for (const file of p.licenseFiles) out.push('', ...(p.licenseFiles.length > 1 ? [`[${file.name}]`, ''] : []), file.text);
    for (const file of p.noticeFiles) out.push('', `[${file.name}]`, '', file.text);
  }
  const sounds = [...audio].sort(byId);
  if (sounds.length) {
    const idw = Math.max(...sounds.map((a) => a.id.length));
    const lw = Math.max(...sounds.map((a) => a.license.length));
    out.push(
      '',
      RULE,
      '',
      'Audio assets',
      '------------',
      'Sound effects and music are generated by our own code. These recorded files are used under their own licenses',
      '(src/audio/credits.json):',
      '',
      ...sounds.map((a) => `${a.id.padEnd(idw)}  ${a.license.padEnd(lw)}  ${a.author}`),
    );
    for (const a of sounds) {
      out.push(
        '',
        RULE,
        `${a.title} (${a.file.replace(/^public\//, '')})`,
        `Author: ${a.author}`,
        `Source: ${a.source}`,
        `License: ${a.license} (${a.licenseUrl})`,
        `Changes: ${a.changes}`,
        `Checked: ${a.checked}`,
        `Credit: ${a.attribution}`,
        RULE,
      );
    }
  }
  return `${out.join('\n')}\n`;
}

/** A short /*! @license *\/ header for a chunk; survives because it is added after minification. */
export function bannerFor(packages) {
  if (!packages.length) return '';
  const clean = (s) => s.replace(/\*\//g, '* /');
  const lines = [...packages].sort(byName).map((p) => {
    const holders = p.copyright.length ? ` ${p.copyright.join('; ')}` : '';
    return ` * ${clean(`${p.name} ${p.version} (${p.license})${holders}`)}`;
  });
  return ['/*! @license', ...lines, ` * Full license texts: ${NOTICES_FILE}`, ' */'].join('\n');
}

// ---- filesystem parts ----

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

function readTextFiles(dir, pattern) {
  return readdirSync(dir)
    .filter((name) => pattern.test(name))
    .sort()
    .map((name) => ({ name, text: normalize(readFileSync(join(dir, name), 'utf8')) }))
    .filter((f) => f.text);
}

/** Resolve a dependency name from a lockfile path the way Node does: nested node_modules first, then parents. */
function resolveLockPath(lockPackages, fromPath, depName) {
  let base = fromPath;
  for (;;) {
    const candidate = base ? `${base}/node_modules/${depName}` : `node_modules/${depName}`;
    if (lockPackages[candidate]) return candidate;
    if (!base) return null;
    const at = base.lastIndexOf('/node_modules/');
    base = at < 0 ? '' : base.slice(0, at);
  }
}

/**
 * Runtime packages from package-lock.json, read from the installed node_modules. Throws with every problem found.
 * Each entry: { lockPath, name, version, license, source, licenseFiles, noticeFiles, copyright, dependencies }.
 */
export function collectShippedPackages({ root = process.cwd() } = {}) {
  const lock = readJson(join(root, 'package-lock.json'));
  if (!lock.packages) throw new Error('package-lock.json has no "packages" map (lockfileVersion 2 or later is required)');
  const problems = [];
  const packages = [];
  for (const lockPath of Object.keys(lock.packages).sort()) {
    const entry = lock.packages[lockPath];
    if (!lockPath || entry.dev || entry.link || !lockPath.includes('node_modules/')) continue;
    const name = packageNameFromLockPath(lockPath);
    const dir = join(root, ...lockPath.split('/'));
    if (!existsSync(join(dir, 'package.json'))) {
      if (!entry.optional) problems.push(`${name}: not installed at ${lockPath} (run npm ci)`);
      continue;
    }
    const pkg = readJson(join(dir, 'package.json'));
    const license = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type ?? entry.license;
    const licenseFiles = readTextFiles(dir, LICENSE_FILE);
    if (pkg.version !== entry.version) problems.push(`${name}: installed ${pkg.version} but package-lock.json has ${entry.version} (run npm ci)`);
    const bad = checkLicense(license);
    if (bad) problems.push(`${name} ${pkg.version}: ${bad}`);
    if (!licenseFiles.length) problems.push(`${name} ${pkg.version}: no LICENSE file in the package`);
    packages.push({
      lockPath,
      name,
      version: pkg.version,
      license: license ?? 'UNKNOWN',
      source: sourceUrl(pkg),
      licenseFiles,
      noticeFiles: readTextFiles(dir, NOTICE_FILE),
      copyright: licenseFiles.flatMap((f) => copyrightLines(f.text)),
      dependencies: Object.keys({ ...entry.dependencies, ...entry.optionalDependencies, ...entry.peerDependencies })
        .sort()
        .map((dep) => resolveLockPath(lock.packages, lockPath, dep))
        .filter((p) => p && lock.packages[p] && !lock.packages[p].dev),
    });
  }
  if (problems.length) throw new Error(`Third-party license check failed:\n  ${problems.join('\n  ')}`);
  return packages;
}

/**
 * Audio files from src/audio/credits.json, checked against public/audio/ both ways. Throws with every problem found.
 * No credits file and no audio directory means no audio (an empty list).
 */
export function collectAudioAssets({ root = process.cwd() } = {}) {
  const creditsPath = join(root, AUDIO_CREDITS);
  const dir = join(root, AUDIO_DIR);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => AUDIO_FILE.test(f)).sort() : [];
  if (!existsSync(creditsPath)) {
    if (files.length) throw new Error(`Audio license check failed:\n  ${files.map((f) => `${AUDIO_DIR}/${f}: no entry in ${AUDIO_CREDITS}`).join('\n  ')}`);
    return [];
  }
  const entries = readJson(creditsPath);
  const problems = [];
  if (!Array.isArray(entries)) throw new Error(`${AUDIO_CREDITS} must be a JSON array`);
  const seen = new Set();
  for (const e of entries) {
    problems.push(...checkAudioEntry(e));
    if (!e || typeof e.file !== 'string') continue;
    if (seen.has(e.id)) problems.push(`${e.id}: duplicate id`);
    seen.add(e.id);
    if (!e.file.startsWith(`${AUDIO_DIR}/`)) problems.push(`${e.id}: file must be under ${AUDIO_DIR}/`);
    else if (!existsSync(join(root, ...e.file.split('/')))) problems.push(`${e.id}: ${e.file} does not exist`);
    if (typeof e.evidence === 'string' && e.evidence && !existsSync(join(root, ...e.evidence.split('/')))) problems.push(`${e.id}: evidence ${e.evidence} does not exist`);
  }
  const listed = new Set(entries.map((e) => e && e.file));
  for (const f of files) if (!listed.has(`${AUDIO_DIR}/${f}`)) problems.push(`${AUDIO_DIR}/${f}: no entry in ${AUDIO_CREDITS}`);
  if (problems.length) throw new Error(`Audio license check failed:\n  ${problems.join('\n  ')}`);
  return entries.map((e) => ({ ...e })).sort(byId);
}

/**
 * Shipped packages whose code is in a chunk, plus their runtime dependencies (a prebuilt dist file such as
 * phaser.esm.js inlines its own dependencies). Unknown node_modules packages are returned in `unknown`.
 */
export function packagesForModules(moduleIds, packages, root) {
  const byPath = new Map(packages.map((p) => [p.lockPath, p]));
  const found = new Set();
  const unknown = new Set();
  for (const id of moduleIds) {
    const file = id.replace(/^\0/, '').replace(/[?#].*$/, '');
    if (!file.includes('node_modules')) continue;
    const lockPath = lockPathFromFile(relative(root, file).split(sep).join('/'));
    if (!lockPath) continue;
    if (byPath.has(lockPath)) found.add(lockPath);
    else unknown.add(packageNameFromLockPath(lockPath));
  }
  const queue = [...found];
  while (queue.length) for (const dep of byPath.get(queue.shift())?.dependencies ?? []) if (!found.has(dep)) found.add(dep), queue.push(dep);
  return { packages: [...found].map((p) => byPath.get(p)).filter(Boolean).sort(byName), unknown: [...unknown].sort() };
}

// ---- Vite plugin ----

/** Emits THIRD_PARTY_NOTICES.txt into the build output and adds a license header to chunks with third-party code. */
export function thirdPartyNotices(options = {}) {
  let root = options.root;
  let packages = [];
  let audio = [];
  const chunkModules = (chunk) => chunk.moduleIds ?? Object.keys(chunk.modules ?? {});
  return {
    name: 'third-party-notices',
    apply: 'build',
    configResolved(config) {
      // Module ids are real paths, so compare against the real root (a checkout may sit behind a symlink).
      root = realpathSync(root ?? config.root);
    },
    buildStart() {
      try {
        packages = collectShippedPackages({ root });
        audio = collectAudioAssets({ root });
      } catch (err) {
        this.error(err instanceof Error ? err.message : String(err));
      }
    },
    outputOptions(options) {
      const previous = options.postBanner;
      return {
        ...options,
        // postBanner is added after renderChunk and minification, so the minifier cannot strip it.
        async postBanner(chunk) {
          const before = typeof previous === 'function' ? await previous(chunk) : previous ?? '';
          const banner = bannerFor(packagesForModules(chunkModules(chunk), packages, root).packages);
          return [banner, before].filter(Boolean).join('\n');
        },
      };
    },
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue;
        const { unknown } = packagesForModules(chunkModules(chunk), packages, root);
        if (unknown.length) this.error(`${chunk.fileName} contains code from ${unknown.join(', ')}, which is not a runtime dependency in package-lock.json`);
      }
      this.emitFile({ type: 'asset', fileName: NOTICES_FILE, source: renderNotices(packages, audio) });
    },
  };
}

// ---- CLI ----

// Run as a script, not when imported. Compare REAL paths: argv[1] keeps symlinks.
const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  try {
    const root = resolve(fileURLToPath(import.meta.url), '../..');
    process.stdout.write(renderNotices(collectShippedPackages({ root }), collectAudioAssets({ root })));
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
