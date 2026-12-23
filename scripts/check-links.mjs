#!/usr/bin/env node
// Relative link check for the Markdown docs.
//
//   npm run check:links        check every *.md file Git tracks or would track (not ignored); exit 1 and list each broken link
//
// Checks Markdown links and images ([text](target), ![alt](target), [ref]: target) and HTML src/href attributes
// whose target is a relative path: the file or folder must exist, and a #fragment pointing into a Markdown file
// must match one of its headings (GitHub's anchor rules). External links (http, https, mailto, ...) are skipped,
// so the check is offline, fast and never flaky. Fenced code blocks and inline code are ignored.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---- pure parts ----

/** Blanks fenced code blocks (and inline code spans unless `inline` is false). Keeps line numbers. */
export function stripCode(markdown, { inline = true } = {}) {
  const lines = markdown.split('\n');
  let fence = null;
  const out = lines.map((line) => {
    const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length && line.trim() === open[1]) fence = null;
      return '';
    }
    if (open) {
      fence = open[1];
      return '';
    }
    return inline ? line.replace(/(`+)[\s\S]*?\1/g, (m) => ' '.repeat(m.length)) : line;
  });
  return out.join('\n');
}

/** Link targets with their 1-based line numbers. */
export function extractLinks(markdown) {
  const found = [];
  const text = stripCode(markdown);
  text.split('\n').forEach((line, i) => {
    const push = (target) => found.push({ target: target.trim(), line: i + 1 });
    // Inline links and images: ](target) or ](<target>) with an optional "title".
    for (const m of line.matchAll(/\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)) push(m[1].replace(/^<|>$/g, ''));
    // Reference definitions: [label]: target
    const ref = /^\s{0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/.exec(line);
    if (ref) push(ref[1].replace(/^<|>$/g, ''));
    // HTML attributes.
    for (const m of line.matchAll(/\b(?:src|href)\s*=\s*"([^"]+)"/g)) push(m[1]);
  });
  return found;
}

/** True for targets this check does not resolve on disk (URLs with a scheme, protocol-relative URLs). */
export const isExternal = (target) => /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//');

// Split only at complete tags and comments. Quoted attributes can contain angle brackets.
const attribute = /[a-z_:][\w:.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'`=<>]+))?/;
const headingMarkup = new RegExp(String.raw`<!--.*?-->|</[a-z][a-z0-9-]*\s*>|<[a-z][a-z0-9-]*(?:\s+${attribute.source})*\s*/?>`, 'i');

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to hyphens, repeats numbered -1, -2, ... */
export function headingAnchors(markdown) {
  const anchors = new Set();
  const seen = new Map();
  for (const line of stripCode(markdown, { inline: false }).split('\n')) {
    const m = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const base = m[1]
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1') // links and images keep their text
      .split(headingMarkup)
      // Join only anchor characters so surrounding text cannot form new markup.
      .map((text) => text.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-'))
      .join('');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }
  // Explicit HTML anchors: <a id="x"> or name="x".
  for (const m of markdown.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) anchors.add(m[1]);
  return anchors;
}

/**
 * Checks the links of one file. `readFile(path)` returns a file's text, `exists(path)` and `isDir(path)` inspect
 * the tree; paths are relative to the repository root. Returns { line, target, reason } for each broken link.
 */
export function checkFile(file, { readFile, exists, isDir }) {
  const problems = [];
  const anchorCache = new Map();
  const anchorsOf = (path) => {
    if (!anchorCache.has(path)) anchorCache.set(path, headingAnchors(readFile(path)));
    return anchorCache.get(path);
  };
  for (const { target, line } of extractLinks(readFile(file))) {
    if (!target || isExternal(target)) continue;
    const [rawPath, ...rest] = target.split('#');
    let fragment = rest.join('#');
    let path = rawPath.split('?')[0];
    try {
      path = decodeURIComponent(path);
      fragment = decodeURIComponent(fragment);
    } catch {
      problems.push({ line, target, reason: 'bad URL encoding' });
      continue;
    }
    const resolved = path === '' ? file : normalize(join(dirname(file), path));
    if (path.startsWith('/') || resolved.startsWith('..')) {
      problems.push({ line, target, reason: 'points outside the repository' });
      continue;
    }
    if (!exists(resolved)) {
      problems.push({ line, target, reason: 'file not found' });
      continue;
    }
    if (fragment && resolved.endsWith('.md') && !isDir(resolved)) {
      const anchor = fragment.toLowerCase();
      if (!/^L\d+/i.test(fragment) && !anchorsOf(resolved).has(anchor)) problems.push({ line, target, reason: `no heading #${fragment}` });
    }
  }
  return problems;
}

// ---- CLI ----

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  const root = resolve(fileURLToPath(import.meta.url), '../..');
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.md'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const abs = (p) => join(root, p);
  const io = {
    readFile: (p) => readFileSync(abs(p), 'utf8'),
    exists: (p) => existsSync(abs(p)),
    isDir: (p) => statSync(abs(p)).isDirectory(),
  };
  let broken = 0;
  for (const file of files) {
    if (!existsSync(abs(file))) continue; // deleted in the working tree
    for (const p of checkFile(file, io)) {
      broken += 1;
      console.error(`${relative(root, abs(file))}:${p.line}: ${p.target} (${p.reason})`);
    }
  }
  if (broken) {
    console.error(`check-links: ${broken} broken relative link${broken === 1 ? '' : 's'} in ${files.length} Markdown files`);
    process.exitCode = 1;
  } else {
    console.log(`check-links: ${files.length} Markdown files, no broken relative links`);
  }
}
