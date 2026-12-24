/**
 * Q&A over the code graph (§4-④), shared by `librarian ask` and the web ask
 * route: question → seed symbols → deterministic expansion (ADR-3) → answer.
 *
 * Seeds come from two sources. Identifiers written in the question are matched
 * against symbol names; when an embedding provider is supplied, the remaining
 * slots go to the symbols nearest in meaning (ADR-11), which is what makes a
 * question without any identifier answerable.
 */
import { expandContext, type ContextItem, type RootResolver, type Seed } from '../core/retrieval.js';
import { isTest } from '../core/contextpack.js';
import type { EmbeddingProvider } from '../llm/embedding.js';
import type { LlmProvider, LlmRequest } from '../llm/provider.js';
import type { Store, SymbolRow } from '../store/store.js';
import { semanticSearch } from './embed.js';

const MAX_SEEDS = 5;
export const DEFAULT_ASK_BUDGET = 9000;
const DEFAULT_OVERSIZED_FRACTION = 0.4;

export interface Cited {
  name: string;
  file: string;
  span: [number, number];
  /** handed to the model as a signature card, not full source (#41) */
  reduced?: boolean;
}

export interface AskContext {
  request: LlmRequest;
  cited: Cited[];
  seeding: 'lexical' | 'lexical+semantic';
}

export interface AskOptions {
  /** omit for identifier matching only */
  embedding?: EmbeddingProvider;
  repo?: string;
  budget?: number;
  /** a candidate above this share of the remaining budget becomes a card (#41) */
  oversizedFraction?: number;
}

/**
 * A reduced "signature card" — the form a symbol takes when its full source is
 * too big to pass in full (#41). Never silent: the prompt and the citation both
 * mark it as a reduction, so the model never mistakes a signature for the body.
 */
function signatureCard(sym: Pick<SymbolRow, 'kind' | 'name' | 'container' | 'signature' | 'doc'>): string {
  const lines = [`${sym.kind} ${sym.container ? `${sym.container}.` : ''}${sym.name}`];
  if (sym.signature) lines.push(sym.signature);
  if (sym.doc) lines.push(sym.doc);
  return lines.join('\n');
}

async function selectSeeds(store: Store, question: string, opts: AskOptions): Promise<SymbolRow[]> {
  const seeds = new Map<string, SymbolRow>();
  const add = (s: SymbolRow) => {
    if (seeds.size < MAX_SEEDS) seeds.set(s.id, s);
  };
  for (const term of new Set(question.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) ?? [])) {
    for (const s of store.findSymbols(term, 3, opts.repo)) {
      // partial matches ("markdown" → renderMapMarkdown) are a guess worth
      // making only when there is nothing better to fill the slots with
      if (s.kind !== 'module' && (!opts.embedding || s.name === term)) add(s);
    }
  }
  if (opts.embedding && seeds.size < MAX_SEEDS) {
    for (const s of await semanticSearch(store, opts.embedding, question, { limit: MAX_SEEDS, repo: opts.repo })) {
      add(s);
    }
  }
  return [...seeds.values()];
}

/** Everything up to the model call; null when the question matches no symbol. */
export async function buildAskContext(
  store: Store,
  roots: RootResolver,
  question: string,
  opts: AskOptions = {}
): Promise<AskContext | null> {
  const budget = opts.budget ?? DEFAULT_ASK_BUDGET;
  const symbols = await selectSeeds(store, question, opts);
  const seeds: Seed[] = symbols.map((symbol) => ({ symbol, via: 'span-overlap' as const }));
  const pack = expandContext(store, roots, seeds, {
    hops: 1,
    budget,
    withSource: true,
    // a hub's callers are mostly tests; they crowd out the code being asked
    // about — unless the question itself pointed at a test
    exclude: symbols.some(isTest) ? undefined : isTest,
    demote: {
      fraction: opts.oversizedFraction ?? DEFAULT_OVERSIZED_FRACTION,
      reducedText: signatureCard,
    },
  });

  // Seeds get an allowance of their own, equal to the budget. They must not
  // compete with retrieved context (#41), but unlike a diff's seeds nothing
  // else bounds them, and one large class would overflow a local model.
  let allowance = budget;
  const seedItems = pack.seeds.map((item, i): ContextItem => {
    if (item.chars <= allowance) {
      allowance -= item.chars;
      return item;
    }
    return { ...item, text: signatureCard(symbols[i]), reduced: true };
  });

  const cited: Cited[] = [];
  const sections: string[] = [];
  for (const item of [...seedItems, ...pack.items]) {
    if (!item.text) continue;
    cited.push({ name: item.name, file: item.file, span: item.span, ...(item.reduced ? { reduced: true } : {}) });
    const label = item.reduced ? ' (シグネチャのみ — 全文は予算超過で省略)' : '';
    sections.push(`### ${item.name} — ${item.file}:${item.span[0]}-${item.span[1]}${label}\n\`\`\`\n${item.text}\n\`\`\``);
  }
  if (sections.length === 0) return null;

  return {
    cited,
    seeding: opts.embedding ? 'lexical+semantic' : 'lexical',
    request: {
      maxTokens: 4096,
      system:
        'あなたはコードベースの司書である。与えられたコード文脈だけを根拠に、簡潔な日本語で質問に答える。' +
        '文脈に無いことは推測せず「文脈に無い」と言う。根拠にしたシンボル名を文中で挙げる。' +
        '「(シグネチャのみ)」と付いた文脈は本体ではなく宣言だけなので、実装の断定には使わない。',
      messages: [
        { role: 'user', content: `質問: ${question}\n\n## コード文脈(グラフ近傍)\n\n${sections.join('\n\n')}` },
      ],
    },
  };
}

export async function answer(context: AskContext, provider: LlmProvider): Promise<string> {
  const response = await provider.complete(context.request);
  if (response.refused) throw new Error('the model declined this question');
  return response.text;
}
