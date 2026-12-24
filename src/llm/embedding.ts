/**
 * Embedding provider abstraction (ADR-11) — the vector counterpart of
 * provider.ts, under the same trust model as ADR-10: everything
 * environment-specific arrives via env, selection is explicit, and there is
 * no default endpoint. Indexed source text is sent to whatever
 * EMBEDDING_BASE_URL names, so that choice must never be implicit.
 *
 * The one built-in speaks the OpenAI-compatible /embeddings shape, which local
 * model servers expose too. Uses global fetch — no SDK dependency.
 */
import { LlmAuthError } from './provider.js';

export interface EmbeddingProvider {
  readonly model: string;
  /** prepended to indexed text; part of the vector space's identity */
  readonly docPrefix: string;
  /** prepended to questions (asymmetric models want a different instruction) */
  readonly queryPrefix: string;
  /** the same, for questions matched against documents instead of code */
  readonly docsQueryPrefix?: string;
  /** one vector per input, in input order; prefixes are the caller's job */
  embed(texts: string[]): Promise<Float32Array[]>;
}

export interface ResolveEmbeddingOptions {
  model?: string;
  /** test seam; defaults to process.env */
  env?: Record<string, string | undefined>;
  /** test seam */
  fetchImpl?: typeof fetch;
}

export function resolveEmbeddingProvider(opts: ResolveEmbeddingOptions = {}): EmbeddingProvider {
  const env = opts.env ?? process.env;
  const baseUrl = env.EMBEDDING_BASE_URL?.replace(/\/+$/, '');
  const model = opts.model ?? env.EMBEDDING_MODEL;
  if (!baseUrl || !model) {
    throw new Error(
      '意味検索には EMBEDDING_BASE_URL(OpenAI 互換 API のルート、通常 /v1 で終わる)と ' +
        'EMBEDDING_MODEL(または --model)が必要です — 既定の送信先は持ちません(ADR-11)'
    );
  }
  const apiKey = env.EMBEDDING_API_KEY;
  const doFetch = opts.fetchImpl ?? fetch;

  return {
    model,
    docPrefix: env.EMBEDDING_DOC_PREFIX ?? '',
    queryPrefix: env.EMBEDDING_QUERY_PREFIX ?? '',
    docsQueryPrefix: env.EMBEDDING_DOCS_QUERY_PREFIX,
    async embed(texts) {
      if (texts.length === 0) return [];
      const res = await doFetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ model, input: texts }),
      });
      if (res.status === 401 || res.status === 403) {
        throw new LlmAuthError(
          `埋め込みエンドポイントが認証を拒否しました(HTTP ${res.status})。EMBEDDING_API_KEY を確認してください。`
        );
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`埋め込みエンドポイントがエラーを返しました(HTTP ${res.status}): ${body.slice(0, 300)}`);
      }
      const data = (await res.json()) as { data?: { index: number; embedding: number[] }[] };
      const out = new Array<Float32Array | undefined>(texts.length).fill(undefined);
      for (const d of data.data ?? []) out[d.index] = Float32Array.from(d.embedding);
      const dim = out[0]?.length ?? 0;
      if (dim === 0 || out.some((v) => v?.length !== dim)) {
        throw new Error('埋め込みエンドポイントの応答が入力と対応していません(件数または次元の不一致)');
      }
      return out as Float32Array[];
    },
  };
}
