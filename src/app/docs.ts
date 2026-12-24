/**
 * Repository documents as a source of "why" (ADR-12 proposal).
 *
 * `librarian docs` stores Markdown sections next to the code graph and records
 * which code each one is tied to, always with the kind of evidence. Search
 * does not depend on those ties: most sections never name any code. Like
 * `link` and `embed` this is an explicit step — the ties depend on the symbols
 * and the git history, not on one file alone.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { isTest } from '../core/contextpack.js';
import { docKind, isRetired, splitMarkdown } from '../core/markdown.js';
import type { DocLink, DocSection, ScoredSection, Store } from '../store/store.js';
import { discoverSourceFiles } from './index.js';

const FIXTURE = /(^|\/)(tests?|__tests__|fixtures)\//;
/** a commit touching more code than this says little about any one file */
const MAX_COCHANGE_FILES = 10;

export interface DocsReport {
  repo: string;
  files: number;
  sections: number;
  /** sections naming code that exists / files tied by history alone or not */
  mentionLinks: number;
  sectionsWithMention: number;
  cochangeLinks: number;
  retiredSections: number;
}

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

  const resolveMentions = mentionResolver(store, repo);
  const sections: DocSection[] = [];
  const links: DocLink[] = [];
  const byFile = new Map<string, string[]>();
  for (const file of paths) {
    const source = readFileSync(join(root, file), 'utf8');
    const kind = docKind(file);
    const retired = isRetired(file, source);
    const nth = new Map<string, number>();
    const ids: string[] = [];
    for (const s of splitMarkdown(source)) {
      const heading = s.headings.join(' > ');
      const n = nth.get(heading) ?? 0;
      nth.set(heading, n + 1);
      const digest = createHash('sha256').update(JSON.stringify([repo, file, heading, n])).digest('hex');
      const id = `doc:${digest.slice(0, 20)}`;
      ids.push(id);
      sections.push({ id, repo, file, heading, kind, retired, span: s.span, text: s.text });
      for (const target of resolveMentions(`${heading}\n${s.text}`)) {
        links.push({ sectionId: id, target, evidence: 'mention' });
      }
    }
    byFile.set(file, ids);
  }
  const mentions = links.length;
  const code = new Set(store.listFiles(repo).map((f) => f.path));
  for (const [doc, files] of cochanges(root, new Set(paths), code)) {
    for (const sectionId of byFile.get(doc) ?? []) {
      for (const f of files) links.push({ sectionId, target: `file:${f}`, evidence: 'cochange' });
    }
  }
  store.replaceDocs(repo, sections, links);
  return {
    repo,
    files: paths.length,
    sections: sections.length,
    mentionLinks: mentions,
    sectionsWithMention: new Set(links.slice(0, mentions).map((l) => l.sectionId)).size,
    cochangeLinks: links.length - mentions,
    retiredSections: sections.filter((s) => s.retired).length,
  };
}

/** Text → code it names: an existing path, or a symbol name with one owner. */
function mentionResolver(store: Store, repo: string): (text: string) => Set<string> {
  const files = new Set<string>();
  const byBase = new Map<string, string | null>();
  const byName = new Map<string, string | null>();
  const claim = (map: Map<string, string | null>, key: string, value: string) =>
    map.set(key, map.has(key) ? null : value); // null: ambiguous, never linked
  for (const { path } of store.listFiles(repo)) {
    files.add(path);
    claim(byBase, path.slice(path.lastIndexOf('/') + 1), path);
    for (const s of store.symbolsInFile(path, repo)) {
      if (s.kind !== 'module' && !isTest(s)) claim(byName, s.name, s.id);
    }
  }
  return (text) => {
    const out = new Set<string>();
    for (const [raw] of text.matchAll(/[\w@.-]+(?:\/[\w@.-]+)*\.[A-Za-z]\w*/g)) {
      const path = raw.replace(/^(\.\/)+/, '');
      const hit = files.has(path) ? path : path.includes('/') ? null : byBase.get(path);
      if (hit) out.add(`file:${hit}`);
    }
    for (const [, name] of text.matchAll(/`(?:\w+\.)?([A-Za-z_$][\w$]{3,})(?:\([^`]*\))?`/g)) {
      const id = byName.get(name);
      if (id) out.add(`symbol:${id}`);
    }
    return out;
  };
}

/** doc → code files changed in the same commit. Empty outside a git work tree. */
function cochanges(root: string, docs: Set<string>, code: Set<string>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  let log: string;
  try {
    log = execFileSync(
      'git',
      ['-C', root, '-c', 'core.quotepath=off', 'log', '--no-merges', '--name-only', '--relative', '--format=%x1e'],
      { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }
    );
  } catch {
    return out;
  }
  for (const commit of log.split('\x1e')) {
    const files = commit.split('\n');
    const touched = files.filter((f) => code.has(f));
    if (touched.length === 0 || touched.length > MAX_COCHANGE_FILES) continue;
    for (const d of files.filter((f) => docs.has(f))) {
      const set = out.get(d) ?? new Set();
      for (const f of touched) set.add(f);
      out.set(d, set);
    }
  }
  return out;
}

/** search: by meaning only. mention / links: reserve slots for tied sections. */
export type DocsMode = 'search' | 'mention' | 'links';

const MAX_SECTIONS = 6;
const RESERVED = 2;
export const DOC_BUDGET = 6000;

/**
 * Sections for a question, best first. With links, up to RESERVED slots go to
 * the closest sections tied to the code in question; everything else, and the
 * budget, stays the same, so the modes are comparable.
 */
export function selectSections(
  store: Store,
  vector: Float32Array,
  seeds: { id: string; file: string; repo: string }[],
  mode: DocsMode,
  opts: { repo?: string; budget?: number } = {}
): ScoredSection[] {
  const ranked = store.nearestSections(vector, opts.repo);
  const picked = new Map<string, ScoredSection>();
  let left = opts.budget ?? DOC_BUDGET;
  const take = (from: ScoredSection[], max: number) => {
    for (const s of from) {
      if (picked.size >= max) return;
      if (picked.has(s.id) || s.text.length > left) continue;
      picked.set(s.id, s);
      left -= s.text.length;
    }
  };
  if (mode !== 'search') {
    const tied = store.sectionsLinkedTo(seeds, mode === 'links' ? ['mention', 'cochange'] : ['mention']);
    take(ranked.filter((s) => tied.has(s.id)), RESERVED);
  }
  take(ranked, MAX_SECTIONS);
  return [...picked.values()].sort((a, b) => b.similarity - a.similarity);
}
