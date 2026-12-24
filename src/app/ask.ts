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
import { selectSections, type DocsMode } from './docs.js';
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
  /** a document section, not code (ADR-12 proposal) */
  doc?: boolean;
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
  /**
   * How document sections join the context, in a budget of their own.
   * Default: search. No effect without `embedding` or ingested docs.
   */
  docs?: DocsMode | 'off';
}

const DOC_LABEL = { spec: '仕様', decision: '設計判断', proposal: '変更提案', doc: '文書' } as const;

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

  const docs: string[] = [];
  const mode = opts.docs ?? 'search';
  if (opts.embedding && mode !== 'off' && store.hasDocs(opts.repo)) {
    const { docsQueryPrefix, queryPrefix } = opts.embedding;
    const [vector] = await opts.embedding.embed([(docsQueryPrefix ?? queryPrefix) + question]);
    for (const d of selectSections(store, vector, symbols, mode, { repo: opts.repo })) {
      const title = d.heading || d.file;
      cited.push({ name: title, file: d.file, span: d.span, doc: true });
      docs.push(
        `### ${title} — ${d.file}:${d.span[0]}-${d.span[1]} (${DOC_LABEL[d.kind]}${d.retired ? '・過去の記録' : ''})\n${d.text}`
      );
    }
  }
  if (sections.length === 0 && docs.length === 0) return null;

  return {
    cited,
    seeding: opts.embedding ? 'lexical+semantic' : 'lexical',
    request: {
      maxTokens: 4096,
      system:
        'あなたはコードベースの司書である。与えられたコード文脈だけを根拠に、簡潔な日本語で質問に答える。' +
        '文脈に無いことは推測せず「文脈に無い」と言う。根拠にしたシンボル名を文中で挙げる。' +
        '「(シグネチャのみ)」と付いた文脈は本体ではなく宣言だけなので、実装の断定には使わない。' +
        (docs.length > 0
          ? '文書は意図や理由の根拠、コードは現在の動作の根拠として使う。両者が食い違うときはその旨を述べる。' +
            '「過去の記録」と付いた文書は、現在も有効とは限らない。'
          : ''),
      messages: [
        {
          role: 'user',
          content: [
            `質問: ${question}`,
            ...(sections.length > 0 ? [`## コード文脈(グラフ近傍)\n\n${sections.join('\n\n')}`] : []),
            ...(docs.length > 0 ? [`## 文書\n\n${docs.join('\n\n')}`] : []),
          ].join('\n\n'),
        },
      ],
    },
  };
}

export async function answer(context: AskContext, provider: LlmProvider): Promise<string> {
  const response = await provider.complete(context.request);
  if (response.refused) throw new Error('the model declined this question');
  return response.text;
}

export interface DocsCase {
  id: string;
  question: string;
  /** the question names a symbol or file — where links should help most */
  namesCode?: boolean;
  /** passages that answer it; any one of them is enough */
  evidence: { file: string; contains: string }[];
}

/** Share of questions whose answering passage reached the context (ADR-4). */
export async function evalDocs(
  store: Store,
  roots: RootResolver,
  embedding: EmbeddingProvider,
  cases: DocsCase[],
  opts: { repo?: string } = {}
) {
  const squash = (t: string) => t.replace(/\s+/g, '');
  const modes = ['off', 'search', 'mention', 'links'] as const;
  const results: { id: string; namesCode: boolean; found: Record<string, boolean>; chars: Record<string, number> }[] = [];
  for (const c of cases) {
    if (!c.question || !c.evidence?.length) throw new Error(`docs case ${c.id}: need question and evidence[]`);
    const found: Record<string, boolean> = {};
    const chars: Record<string, number> = {};
    for (const docs of modes) {
      const ctx = await buildAskContext(store, roots, c.question, { embedding, repo: opts.repo, docs });
      const content = ctx?.request.messages[0].content ?? '';
      // the question itself must not count as evidence
      const text = squash(content.slice(content.indexOf('\n\n')));
      found[docs] = c.evidence.some((e) => text.includes(squash(e.contains)));
      chars[docs] = content.length;
    }
    results.push({ id: c.id, namesCode: c.namesCode ?? false, found, chars });
  }
  const summary = Object.fromEntries(
    modes.map((m) => {
      const hits = (rs: typeof results) => `${rs.filter((r) => r.found[m]).length}/${rs.length}`;
      return [
        m,
        {
          all: hits(results),
          namesCode: hits(results.filter((r) => r.namesCode)),
          avgChars: Math.round(results.reduce((n, r) => n + r.chars[m], 0) / (results.length || 1)),
        },
      ];
    })
  );
  return { model: embedding.model, summary, cases: results };
}
