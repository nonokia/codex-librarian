/**
 * Semantic layer orchestration (ADR-11): fill the store's vectors, and answer
 * natural-language searches from them.
 *
 * `embed` is a separate step from `index` for the same reason `link` is
 * (ADR-8): its result depends on something outside the tree — a model — and
 * indexing must stay deterministic and offline. It is incremental by content
 * hash, so re-running after `index` only pays for what changed.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveEmbeddingProvider, type EmbeddingProvider } from '../llm/embedding.js';
import { splitBody } from '../core/chunk.js';
import { isTest } from '../core/contextpack.js';
import type { ExpectedEntry } from './eval.js';
import type { ScoredSymbol, Store, SymbolChunk, SymbolRow } from '../store/store.js';

/** Per-symbol text cap: embedding models have short windows (often 2k tokens). */
const MAX_CHARS = 3000;
const BATCH = 32;

export interface EmbedReport {
  model: string;
  embedded: number;
  unchanged: number;
  pruned: number;
  /** symbols whose source file could not be read (nothing was embedded) */
  unreadable: number;
}

const title = (s: SymbolRow) => [`${s.kind} ${s.container ? `${s.container}.` : ''}${s.name}`, s.file];

function documentText(s: SymbolRow, lines: string[]): string {
  const head = title(s);
  if (s.doc) head.push(s.doc);
  return `${head.join('\n')}\n${lines.slice(s.spanStart - 1, s.spanEnd).join('\n')}`.slice(0, MAX_CHARS);
}

export const chunkHash = (text: string) => createHash('sha256').update(text).digest('hex');

export async function embedIndex(
  store: Store,
  rootFor: (repo: string) => string | null,
  provider: EmbeddingProvider,
  opts: { repo?: string } = {}
): Promise<EmbedReport> {
  store.beginEmbeddingSpace(JSON.stringify([provider.model, provider.docPrefix]));
  const report: EmbedReport = {
    model: provider.model,
    embedded: 0,
    unchanged: 0,
    pruned: store.pruneEmbeddings(),
    unreadable: 0,
  };
  const known = store.embeddingHashes();
  const pending: { id: string; hash: string; text: string }[] = [];
  const chunks: SymbolChunk[] = [];
  const queue = (id: string, body: string) => {
    const text = provider.docPrefix + body;
    const hash = createHash('sha256').update(text).digest('hex');
    if (known.get(id) === hash) report.unchanged++;
    else pending.push({ id, hash, text });
  };

  for (const f of store.listFiles(opts.repo)) {
    const all = store.symbolsInFile(f.path, f.repo);
    // a module spans its whole file: redundant next to the file's own symbols,
    // but the only handle on a file that declares none
    const declared = all.filter((s) => s.kind !== 'module');
    const symbols = declared.length > 0 ? declared : all;
    const root = rootFor(f.repo);
    let lines: string[];
    try {
      if (root === null) throw new Error('no root');
      lines = readFileSync(join(root, f.path), 'utf8').split('\n');
    } catch {
      report.unreadable += symbols.length;
      continue;
    }
    for (const s of symbols) {
      queue(s.id, documentText(s, lines));
      // a class or module is already divided: into its members
      if (s.kind === 'class' || s.kind === 'module' || isTest(s)) continue;
      for (const c of splitBody(lines.slice(s.spanStart - 1, s.spanEnd).join('\n'))) {
        const id = `chunk:${s.id}:${c.from}`;
        chunks.push({ id, symbolId: s.id, from: c.from, to: c.to, hash: chunkHash(c.text) });
        queue(id, `${title(s).join('\n')}\n${c.text}`);
      }
    }
  }
  for (const d of store.listSections(opts.repo)) {
    queue(d.id, `${d.file}\n${d.heading}\n${d.text}`.slice(0, MAX_CHARS));
  }

  store.replaceChunks(chunks, opts.repo);
  report.pruned += store.pruneEmbeddings();

  // each batch commits on its own, so an interrupted run resumes where it stopped
  for (let i = 0; i < pending.length; i += BATCH) {
    const batch = pending.slice(i, i + BATCH);
    const vectors = await provider.embed(batch.map((p) => p.text));
    store.putEmbeddings(batch.map((p, j) => ({ symbolId: p.id, hash: p.hash, vector: vectors[j] })));
    report.embedded += batch.length;
  }
  return report;
}

/**
 * The provider for optional semantic features: undefined unless the index has
 * vectors AND an endpoint is configured. Once both hold, failures are errors.
 */
export function configuredEmbedding(store: Store): EmbeddingProvider | undefined {
  return store.hasEmbeddings() && process.env.EMBEDDING_BASE_URL ? resolveEmbeddingProvider() : undefined;
}

/** Nearest symbols to a question. Test code is left out unless asked for. */
export async function semanticSearch(
  store: Store,
  provider: EmbeddingProvider,
  query: string,
  opts: { limit?: number; repo?: string; tests?: boolean } = {}
): Promise<ScoredSymbol[]> {
  store.assertEmbeddingSpace(JSON.stringify([provider.model, provider.docPrefix]));
  const [vector] = await provider.embed([provider.queryPrefix + query]);
  return nearestSymbols(store, vector, opts);
}

/** A symbol is as near as the nearest of its whole and its pieces. */
export function nearestSymbols(
  store: Store,
  vector: Float32Array,
  opts: { limit?: number; repo?: string; tests?: boolean; chunks?: boolean } = {}
): ScoredSymbol[] {
  const limit = opts.limit ?? 10;
  const exclude = opts.tests ? undefined : isTest;
  const best = new Map<string, ScoredSymbol>();
  for (const s of store.nearestToVector(vector, { limit, repo: opts.repo, exclude })) best.set(s.id, s);
  if (opts.chunks !== false) {
    let parents = 0;
    const seen = new Set<string>();
    for (const c of store.nearestChunks(vector, opts.repo)) {
      if (seen.has(c.symbolId)) continue;
      seen.add(c.symbolId);
      const s = store.symbolById(c.symbolId);
      if (!s || exclude?.(s)) continue;
      if (c.similarity > (best.get(s.id)?.similarity ?? -1)) best.set(s.id, { ...s, similarity: c.similarity });
      if (++parents >= limit) break;
    }
  }
  return [...best.values()].sort((a, b) => b.similarity - a.similarity || (a.id < b.id ? -1 : 1)).slice(0, limit);
}

export interface SearchCase {
  id: string;
  query: string;
  /** alternatives: surfacing any one of them answers the question */
  expected: ExpectedEntry[];
}

export interface SearchEvalReport {
  model: string;
  cases: { id: string; query: string; rank: number | null; top: string[] }[];
  aggregate: { cases: number; hitAt1: number; hitAt5: number; hitAt10: number; mrr: number };
}

/** Rank-based eval for questions (ADR-4): hit@k and MRR within the top 10. */
export async function evalSearch(
  store: Store,
  provider: EmbeddingProvider,
  cases: SearchCase[],
  opts: { repo?: string } = {}
): Promise<SearchEvalReport> {
  const results: SearchEvalReport['cases'] = [];
  for (const c of cases) {
    if (!c.query || !c.expected?.length) throw new Error(`search case ${c.id}: need query and expected[]`);
    const hits = await semanticSearch(store, provider, c.query, { limit: 10, repo: opts.repo });
    const at = hits.findIndex((h) =>
      c.expected.some(
        (e) => h.file === e.file && (!e.symbol || h.name === e.symbol) && (!e.repo || h.repo === e.repo)
      )
    );
    results.push({
      id: c.id,
      query: c.query,
      rank: at === -1 ? null : at + 1,
      top: hits.slice(0, 3).map((h) => `${h.file}#${h.name}`),
    });
  }
  const n = results.length || 1;
  const round = (x: number) => Math.round(x * 1000) / 1000;
  const hit = (k: number) => round(results.filter((r) => r.rank !== null && r.rank <= k).length / n);
  return {
    model: provider.model,
    cases: results,
    aggregate: {
      cases: results.length,
      hitAt1: hit(1),
      hitAt5: hit(5),
      hitAt10: hit(10),
      mrr: round(results.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / n),
    },
  };
}
