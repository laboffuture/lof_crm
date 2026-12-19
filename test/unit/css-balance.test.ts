// The style files are joined into one stylesheet (frontend/manifest.json → "styles"). A missing "}" in one file
// silently nests everything after it, e.g. the rules that let a pop-up form scroll, so every file must be balanced.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const root = new URL('../../frontend/', import.meta.url);
const files: string[] = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8')).styles;

/** Depth after the file, and where it first went below zero; comments and strings are skipped. */
function balance(css: string) {
  const s = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  let depth = 0,
    negative = -1;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth < 0 && negative < 0) negative = i;
  }
  return { depth, negative };
}

describe('style files', () => {
  it.each(files)('%s has balanced braces', (f) => {
    expect(balance(readFileSync(new URL('styles/' + f, root), 'utf8'))).toEqual({ depth: 0, negative: -1 });
  });
});
