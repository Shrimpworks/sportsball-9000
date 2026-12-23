import { describe, expect, it } from 'vitest';
import { checkFile, extractLinks, headingAnchors, isExternal, stripCode } from './check-links.mjs';

const tree = (files: Record<string, string>, dirs: string[] = []) => ({
  readFile: (p: string) => {
    const text = files[p];
    if (text === undefined) throw new Error(`no file ${p}`);
    return text;
  },
  exists: (p: string) => p in files || dirs.includes(p),
  isDir: (p: string) => dirs.includes(p),
});

describe('extractLinks', () => {
  it('finds inline links, images, reference definitions and HTML src/href with line numbers', () => {
    const md = ['See [a](docs/a.md) and ![b](img/b.png "title").', '', '[ref]: ../c.md', '<img src="docs/x.webp" alt="">'].join('\n');
    expect(extractLinks(md)).toEqual([
      { target: 'docs/a.md', line: 1 },
      { target: 'img/b.png', line: 1 },
      { target: '../c.md', line: 3 },
      { target: 'docs/x.webp', line: 4 },
    ]);
  });

  it('ignores fenced code blocks and inline code', () => {
    const md = ['```md', '[x](missing.md)', '```', 'Use `[y](also-missing.md)` here, [z](real.md).'].join('\n');
    expect(extractLinks(md).map((l) => l.target)).toEqual(['real.md']);
    expect(stripCode(md).split('\n')).toHaveLength(4);
  });
});

describe('isExternal', () => {
  it('skips URLs with a scheme and protocol-relative URLs, keeps relative paths', () => {
    expect(isExternal('https://example.com')).toBe(true);
    expect(isExternal('mailto:example@example.invalid')).toBe(true);
    expect(isExternal('//cdn.example.com/a.js')).toBe(true);
    expect(isExternal('docs/a.md')).toBe(false);
    expect(isExternal('#section')).toBe(false);
  });
});

describe('headingAnchors', () => {
  it('follows GitHub anchor rules, numbering repeats', () => {
    const anchors = headingAnchors(['# How it works', '## Play (staging)', '## Notes', '## Notes', '### `npm` & you'].join('\n'));
    expect([...anchors]).toEqual(['how-it-works', 'play-staging', 'notes', 'notes-1', 'npm--you']);
  });

  it('keeps literal text around nested angle brackets and skips complete tags', () => {
    const md = ['# <scr<script>ipt>', '# A < B <i>and</i> C > D', '# <span title="a > b">Notes</span>'].join('\n');
    expect([...headingAnchors(md)]).toEqual(['script', 'a--b-and-c--d', 'notes']);
  });

  it('distinguishes adjacent comparisons from attributes, comments and self-closing tags', () => {
    const md = ['# x<y && z>w', '# <span hidden data-id=1>One</span><!-- note --><br/>Two'].join('\n');
    expect([...headingAnchors(md)]).toEqual(['xy--zw', 'onetwo']);
  });

  it('keeps Markdown labels, inline code, duplicate numbering and explicit anchors', () => {
    const heading = '## <em>[Café](guide.md)</em> ![Logo](logo.png) `v2_0`';
    const md = [heading, heading, '```', '# Hidden', '```', '<a id="intro"></a>', '<a name="legacy"></a>'].join('\n');
    expect([...headingAnchors(md)]).toEqual(['café-logo-v2_0', 'café-logo-v2_0-1', 'intro', 'legacy']);
  });
});

describe('checkFile', () => {
  it('resolves comparison text in headings and rejects the truncated fragment', () => {
    const files = {
      'README.md': '[full](math.md#2--3-and-4--1) [truncated](math.md#2--1)',
      'math.md': '## 2 < 3 and 4 > 1',
    };
    expect(checkFile('README.md', tree(files))).toEqual([
      { line: 1, target: 'math.md#2--1', reason: 'no heading #2--1' },
    ]);
  });

  it('reports missing files, missing headings and paths outside the repository', () => {
    const files = {
      'README.md': '# Top\n[ok](docs/a.md#intro) [dir](docs) [self](#top) [bad](docs/none.md) [anchor](docs/a.md#nope) [up](../x.md) [line](src/x.ts#L3)',
      'docs/a.md': '## Intro',
      'src/x.ts': '',
    };
    expect(checkFile('README.md', tree(files, ['docs']))).toEqual([
      { line: 2, target: 'docs/none.md', reason: 'file not found' },
      { line: 2, target: 'docs/a.md#nope', reason: 'no heading #nope' },
      { line: 2, target: '../x.md', reason: 'points outside the repository' },
    ]);
  });

  it('reports a malformed escape in the path or the fragment instead of throwing', () => {
    const files = { 'README.md': '[a](bad%zz.md) [b](docs/a.md#bad%zz)', 'docs/a.md': '## Intro' };
    expect(checkFile('README.md', tree(files))).toEqual([
      { line: 1, target: 'bad%zz.md', reason: 'bad URL encoding' },
      { line: 1, target: 'docs/a.md#bad%zz', reason: 'bad URL encoding' },
    ]);
  });

  it('resolves links relative to the linking file and decodes URL escapes', () => {
    const files = { 'docs/a.md': '[up](../README.md) [space](my%20file.md)', 'README.md': '', 'docs/my file.md': '' };
    expect(checkFile('docs/a.md', tree(files))).toEqual([]);
  });
});
