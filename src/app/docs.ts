/**
 * Repository documents as a source of "why" (ADR-12 proposal).
 *
 * `librarian docs` stores Markdown sections next to the code graph; `embed`
 * then covers them, and `ask` finds them by meaning. Sections are not tied to
 * code: links were built and measured, and did not beat plain search
 * (docs/docs-search-baseline.md).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { docKind, isRetired, splitMarkdown } from '../core/markdown.js';
import type { DocSection, ScoredSection, Store } from '../store/store.js';
import { discoverSourceFiles } from './index.js';

const FIXTURE = /(^|\/)(tests?|__tests__|fixtures)\//;

export interface DocsReport {
  repo: string;
  files: number;
  sections: number;
  retiredSections: number;
}

/** Replace the repo's sections with what is on disk now. */
export function ingestDocs(
  store: Store,
  repo: string,
  root: string,
  opts: { include?: string[] } = {}
): DocsReport {
  const include = opts.include ?? [];
  const paths = discoverSourceFiles(root, ['.md', '.mdx'])
    .map((f) => relative(root, f).split(sep).join('/'))
    .filter((p) => !FIXTURE.test(p) && (include.length === 0 || include.some((prefix) => p.startsWith(prefix))));

  const sections: DocSection[] = [];
  for (const file of paths) {
    const source = readFileSync(join(root, file), 'utf8');
    const kind = docKind(file);
    const retired = isRetired(file, source);
    const nth = new Map<string, number>();
    for (const s of splitMarkdown(source)) {
      const heading = s.headings.join(' > ');
      const n = nth.get(heading) ?? 0;
      nth.set(heading, n + 1);
      // stable while the heading stands, so moved text keeps its vector
      const digest = createHash('sha256').update(JSON.stringify([repo, file, heading, n])).digest('hex');
      sections.push({ id: `doc:${digest.slice(0, 20)}`, repo, file, heading, kind, retired, span: s.span, text: s.text });
    }
  }
  store.replaceDocs(repo, sections);
  return { repo, files: paths.length, sections: sections.length, retiredSections: sections.filter((s) => s.retired).length };
}

const MAX_SECTIONS = 6;
const DOC_BUDGET = 6000;

/** The closest sections that fit, best first. */
export function selectSections(store: Store, vector: Float32Array, repo?: string): ScoredSection[] {
  const picked: ScoredSection[] = [];
  let left = DOC_BUDGET;
  for (const s of store.nearestSections(vector, repo)) {
    if (picked.length >= MAX_SECTIONS) break;
    if (s.text.length > left) continue;
    picked.push(s);
    left -= s.text.length;
  }
  return picked;
}
