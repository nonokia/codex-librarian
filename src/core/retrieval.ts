/**
 * Deterministic retrieval — stage 1 of the Context Engine (§4-③, ADR-3).
 *
 * No LLM here by design: seeds come from diff geometry, expansion is a
 * weighted BFS over resolved graph edges, and packing is greedy under a
 * character budget. Reproducible and cheap. The semantic stage (stage 2,
 * ADR-11) is opt-in and only ever *supplements* this: it spends the budget the
 * graph left over, on vectors already in the store — still no model call.
 *
 * The edge weights / decay / budget below are an unvalidated baseline: they
 * exist to be measured by the Phase-0 harness (eval.ts), not because they are
 * believed optimal.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FileRanges } from './diff.js';
import type { EdgeKind, ScoredSymbol, Store, SymbolRow } from '../store/store.js';

/**
 * A retrieval strategy: everything the deterministic expansion can vary.
 * The default carries the Phase-0-measured baseline values; PatternCache
 * (§4-⑤) stores per-diff-signature overrides that beat it on the harness.
 */
export interface Strategy {
  hops: number;
  decay: number;
  weights: Record<EdgeKind, number>;
  fileDamp: number;
}

export const DEFAULT_STRATEGY: Strategy = {
  hops: 2,
  decay: 0.65,
  weights: { calls: 1.0, dispatches: 0.85, extends: 0.9, references: 0.7, imports: 0.4 },
  fileDamp: 0.5,
};

export const DEFAULT_BUDGET = 8000;

/**
 * Where to read source text from (#11): a single root (single-repo db, the
 * historical shape) or a per-repo resolver backed by the repos table.
 */
export type RootResolver = string | ((repo: string) => string | null);

function rootOf(roots: RootResolver, repo: string): string | null {
  return typeof roots === 'function' ? roots(repo) : roots;
}

export function readSource(roots: RootResolver, s: SymbolRow): string {
  const root = rootOf(roots, s.repo);
  if (root === null) return '';
  try {
    const lines = readFileSync(join(root, s.file), 'utf8').split('\n');
    return lines.slice(s.spanStart - 1, s.spanEnd).join('\n');
  } catch {
    return '';
  }
}

export interface Seed {
  symbol: SymbolRow;
  via: 'span-overlap' | 'file-fallback';
}

export interface ContextItem {
  id: string;
  repo: string;
  name: string;
  kind: string;
  file: string;
  span: [number, number];
  score: number;
  /** e.g. "seed", "←calls", "→calls·→references" (path from nearest seed) */
  via: string;
  chars: number;
  text?: string;
  /** packed as a reduced signature+doc card, not full source (#41 demotion) */
  reduced?: boolean;
}

/**
 * Opt-in packing demotion (#41). When set, a candidate that does not fit — or
 * that alone would eat more than `fraction` of the *remaining* budget — is
 * packed as a reduced `reducedText(symbol)` card instead of being elided, so
 * every reachable symbol reaches the consumer as full source or a signature
 * card, never nothing. Off by default, so `librarian review`/eval pack exactly
 * as before (their golden output is unchanged).
 */
export interface Demote {
  fraction: number;
  /** `room`: characters left; a longer text is not packed */
  reducedText: (sym: SymbolRow, room: number) => string;
}

export interface ContextPack {
  seeds: ContextItem[];
  /** ranked, budget-packed non-seed context */
  items: ContextItem[];
  /** ranked items that did not fit the budget */
  elided: { id: string; name: string; file: string; score: number }[];
  unknownFiles: string[];
  budget: number;
  usedChars: number;
  /** diff signature + the strategy that produced this pack (§4-⑤ logging) */
  signature: string;
  strategy: Strategy;
  strategyFromCache: boolean;
  /** the semantic stage ran (its items carry via = SEMANTIC_VIA) */
  semantic?: boolean;
}

export const SEMANTIC_VIA = '≈similar';
/** Few on purpose: similarity always returns *something*, relevant or not. */
export const SEMANTIC_LIMIT = 5;

/**
 * Deterministic "shape of the diff" (§4-⑤: diffシグネチャ → 探索戦略).
 * Coarse on purpose so patterns repeat: seed kinds, top-level dirs (2 path
 * segments), whether tests are touched, and a bucketed seed count.
 */
export function diffSignature(seeds: Seed[], unknownFiles: string[]): string {
  const kinds = [...new Set(seeds.map((s) => s.symbol.kind))].sort();
  const dirs = [
    ...new Set(
      seeds.map((s) => s.symbol.file.split('/').slice(0, -1).slice(0, 2).join('/') || '.')
    ),
  ].sort();
  const tests = seeds.some(
    (s) =>
      s.symbol.kind === 'testblock' || /\.(test|spec)\.[jt]sx?$|_test\.go$|Test\.php$/.test(s.symbol.file)
  );
  const n = seeds.length;
  const bucket = n <= 1 ? '1' : n <= 2 ? '2' : n <= 5 ? '3-5' : '6+';
  const unknown = unknownFiles.length > 0 ? 1 : 0;
  return `k=${kinds.join(',')}|d=${dirs.join(',')}|t=${tests ? 1 : 0}|n=${bucket}|u=${unknown}`;
}

/**
 * Map diff hunks to seed symbols: span overlap first, module fallback second.
 * `repo` scopes path lookup when two repos in the db share a path (#11) —
 * a diff always belongs to one repository.
 */
export function seedsFromDiff(
  store: Store,
  hunks: FileRanges[],
  repo?: string
): { seeds: Seed[]; unknownFiles: string[] } {
  const seeds = new Map<string, Seed>();
  const unknownFiles: string[] = [];
  for (const { file, ranges } of hunks) {
    const symbols = store.symbolsInFile(file, repo);
    if (symbols.length === 0) {
      unknownFiles.push(file);
      continue;
    }
    const nonModule = symbols.filter((s) => s.kind !== 'module');
    let hit = false;
    for (const s of nonModule) {
      if (ranges.some(([a, b]) => s.spanStart <= b && s.spanEnd >= a)) {
        seeds.set(s.id, { symbol: s, via: 'span-overlap' });
        hit = true;
      }
    }
    if (!hit) {
      const mod = symbols.find((s) => s.kind === 'module');
      if (mod) seeds.set(mod.id, { symbol: mod, via: 'file-fallback' });
    }
  }
  return { seeds: [...seeds.values()], unknownFiles };
}

interface Candidate {
  symbol: SymbolRow;
  score: number;
  via: string;
}

/**
 * Weighted BFS from the seeds, then greedy packing by score until `budget`
 * characters of source are spent. Seeds are always included (and charged).
 */
export function expandContext(
  store: Store,
  roots: RootResolver,
  seeds: Seed[],
  opts: { strategy?: Strategy; hops?: number; budget?: number; withSource?: boolean; demote?: Demote; exclude?: (s: SymbolRow) => boolean } = {}
): ContextPack {
  const strategy = opts.strategy ?? DEFAULT_STRATEGY;
  const hops = opts.hops ?? strategy.hops;
  const budget = opts.budget ?? DEFAULT_BUDGET;

  const best = new Map<string, Candidate>();
  let frontier: Candidate[] = seeds.map((s) => ({ symbol: s.symbol, score: 1, via: 'seed' }));
  const seedIds = new Set(seeds.map((s) => s.symbol.id));
  for (const c of frontier) best.set(c.symbol.id, c);

  for (let depth = 0; depth < hops; depth++) {
    const next: Candidate[] = [];
    for (const cur of frontier) {
      const { out, in: inc } = store.edgesOf(cur.symbol.id);
      for (const [edges, dir] of [[out, '→'], [inc, '←']] as const) {
        for (const e of edges) {
          if (!e.resolved) continue;
          const otherId = dir === '→' ? e.toId! : e.fromId;
          const score = cur.score * strategy.weights[e.kind] * strategy.decay;
          const known = best.get(otherId);
          if (known && known.score >= score) continue;
          const sym = known?.symbol ?? store.symbolById(otherId);
          if (!sym) continue;
          const via = cur.via === 'seed' ? `${dir}${e.kind}` : `${cur.via}·${dir}${e.kind}`;
          const cand = { symbol: sym, score, via };
          best.set(otherId, cand);
          next.push(cand);
        }
      }
    }
    frontier = next;
  }

  const sourceOf = (s: SymbolRow): string => readSource(roots, s);

  const toItem = (c: Candidate, withSource: boolean): ContextItem => {
    const text = sourceOf(c.symbol);
    return {
      id: c.symbol.id,
      repo: c.symbol.repo,
      name: c.symbol.container ? `${c.symbol.container}.${c.symbol.name}` : c.symbol.name,
      kind: c.symbol.kind,
      file: c.symbol.file,
      span: [c.symbol.spanStart, c.symbol.spanEnd],
      score: Math.round(c.score * 1000) / 1000,
      via: c.via,
      chars: text.length,
      ...(withSource ? { text } : {}),
    };
  };

  const withSource = opts.withSource ?? false;
  const seedItems = seeds.map((s) => toItem({ symbol: s.symbol, score: 1, via: 'seed' }, withSource));
  // Seeds are NOT charged against the budget: the changed code is already
  // carried by the diff itself — the budget governs *retrieved* context only.
  // Charging seeds let hub-symbol diffs starve retrieval (Phase-0 report,
  // wyt-012).
  let used = 0;

  const pool = [...best.values()]
    .filter((c) => !seedIds.has(c.symbol.id) && !opts.exclude?.(c.symbol))
    .map((c) => ({ c, cost: sourceOf(c.symbol).length }));

  // Greedy packing with per-file diminishing returns: each item already
  // packed from a file halves the effective score of that file's remaining
  // candidates. Without this, swarms of cheap same-file items (test blocks)
  // crowd out structurally distinct context (Phase-0 report follow-up).
  // Ties break by cost asc (more context per char), then name (determinism).
  const items: ContextItem[] = [];
  const elided: ContextPack['elided'] = [];
  const perFile = new Map<string, number>();
  const demote = opts.demote;
  while (pool.length > 0) {
    let bestIdx = -1;
    let bestEff = -1;
    let bestCost = Infinity;
    for (let i = 0; i < pool.length; i++) {
      const { c, cost } = pool[i];
      const eff = c.score * strategy.fileDamp ** (perFile.get(c.symbol.file) ?? 0);
      if (
        eff > bestEff ||
        (eff === bestEff &&
          (cost < bestCost ||
            (cost === bestCost && c.symbol.name.localeCompare(pool[bestIdx].c.symbol.name) < 0)))
      ) {
        bestIdx = i;
        bestEff = eff;
        bestCost = cost;
      }
    }
    const [{ c, cost }] = pool.splice(bestIdx, 1);
    const item = toItem(c, withSource);
    const pack = (chars: number, text?: string) => {
      if (text !== undefined) {
        item.reduced = true;
        item.chars = chars;
        if (withSource) item.text = text;
      }
      items.push(item);
      used += chars;
      perFile.set(c.symbol.file, (perFile.get(c.symbol.file) ?? 0) + 1);
    };
    const remaining = budget - used;
    const oversized = demote !== undefined && cost > demote.fraction * remaining;
    if (cost <= remaining && !oversized) {
      pack(cost);
    } else if (demote) {
      // Full source is missing or too costly: pack the reduced card if it both
      // fits and actually saves space; otherwise take the full text if it still
      // fits at all; only truly elide when nothing fits (#41).
      const card = demote.reducedText(c.symbol, remaining);
      if (card.length > 0 && card.length < cost && card.length <= remaining) {
        pack(card.length, card);
      } else if (cost <= remaining) {
        pack(cost);
      } else {
        elided.push({ id: item.id, name: item.name, file: item.file, score: item.score });
      }
    } else {
      elided.push({ id: item.id, name: item.name, file: item.file, score: item.score });
    }
  }

  return {
    seeds: seedItems,
    items,
    elided,
    unknownFiles: [],
    budget,
    usedChars: used,
    signature: diffSignature(seeds, []),
    strategy,
    strategyFromCache: false,
  };
}

/**
 * Full pipeline: diff → seeds → (PatternCache lookup by signature, §4-⑤)
 * → weighted expansion. An explicit opts.strategy always wins; useCache
 * falls back to DEFAULT_STRATEGY on a cache miss — the deterministic
 * pipeline is the base, cached strategies are the learned overrides (ADR-3).
 */
export function retrieveForDiff(
  store: Store,
  roots: RootResolver,
  hunks: FileRanges[],
  opts: { strategy?: Strategy; useCache?: boolean; hops?: number; budget?: number; withSource?: boolean; repo?: string; semantic?: boolean } = {}
): ContextPack {
  const { seeds, unknownFiles } = seedsFromDiff(store, hunks, opts.repo);
  const signature = diffSignature(seeds, unknownFiles);

  let strategy = opts.strategy;
  let fromCache = false;
  if (!strategy && opts.useCache) {
    const cached = store.getPattern(signature);
    if (cached) {
      strategy = JSON.parse(cached.strategy) as Strategy;
      fromCache = true;
    }
  }

  const pack = expandContext(store, roots, seeds, { ...opts, strategy });
  pack.unknownFiles = unknownFiles;
  pack.signature = signature;
  pack.strategyFromCache = fromCache;
  if (opts.semantic) addSimilar(store, roots, pack, opts.withSource ?? false);
  return pack;
}

/**
 * Stage 2 (§4-③): fill leftover budget with symbols that read like the changed
 * ones but have no structural path to them. A candidate's score is its best
 * similarity to any seed; nothing the graph stage packed is displaced.
 */
function addSimilar(store: Store, roots: RootResolver, pack: ContextPack, withSource: boolean): void {
  if (!store.hasEmbeddings()) {
    throw new Error('--semantic needs embeddings — run `librarian embed` first');
  }
  pack.semantic = true;
  const have = new Set([...pack.seeds, ...pack.items].map((i) => i.id));
  const best = new Map<string, ScoredSymbol>();
  for (const seed of pack.seeds) {
    const near = store.nearestToSymbol(seed.id, { limit: have.size + SEMANTIC_LIMIT, excludeKinds: ['module'] });
    for (const s of near) {
      if (!have.has(s.id) && s.similarity > (best.get(s.id)?.similarity ?? -1)) best.set(s.id, s);
    }
  }
  const ranked = [...best.values()].sort((a, b) => b.similarity - a.similarity || (a.id < b.id ? -1 : 1));
  let added = 0;
  for (const s of ranked) {
    if (added >= SEMANTIC_LIMIT) break;
    const text = readSource(roots, s);
    if (text.length === 0 || text.length > pack.budget - pack.usedChars) continue;
    pack.items.push({
      id: s.id,
      repo: s.repo,
      name: s.container ? `${s.container}.${s.name}` : s.name,
      kind: s.kind,
      file: s.file,
      span: [s.spanStart, s.spanEnd],
      score: Math.round(s.similarity * 1000) / 1000,
      via: SEMANTIC_VIA,
      chars: text.length,
      ...(withSource ? { text } : {}),
    });
    pack.usedChars += text.length;
    added++;
  }
  // an elided graph candidate may have come back in as a similar one
  const packed = new Set(pack.items.map((i) => i.id));
  pack.elided = pack.elided.filter((e) => !packed.has(e.id));
}
