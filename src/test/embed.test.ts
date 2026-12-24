/**
 * Semantic layer (ADR-11) with a fake provider — no model server needed.
 * The fake maps text to a bag-of-keywords vector, so "similar" is decidable
 * by reading the fixture.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store/store.js';
import { indexRepo } from '../app/index.js';
import { embedIndex, evalSearch, semanticSearch } from '../app/embed.js';
import { retrieveForDiff, SEMANTIC_VIA } from '../core/retrieval.js';
import { assembleReviewPack, renderReviewPack } from '../core/contextpack.js';
import { resolveEmbeddingProvider, type EmbeddingProvider } from '../llm/embedding.js';

const KEYWORDS = ['invoice', 'weather', 'total'];

function fake(model = 'fake'): EmbeddingProvider & { inputs: string[] } {
  const inputs: string[] = [];
  return {
    model,
    docPrefix: '',
    queryPrefix: '',
    inputs,
    async embed(texts) {
      inputs.push(...texts);
      return texts.map((t) => Float32Array.from([...KEYWORDS.map((k) => t.toLowerCase().split(k).length - 1), 0.1]));
    },
  };
}

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'librarian-embed-'));
  const write = (f: string, s: string) => writeFileSync(join(root, f), s);
  write('a.ts', 'export function invoiceTotal(n: number) {\n  return n; // invoice total\n}\n');
  write('b.ts', 'export function invoiceSum(n: number) {\n  return n + 0; // invoice total\n}\n');
  write('c.ts', 'export function weatherToday() {\n  return "weather";\n}\n');
  const store = new Store(':memory:');
  indexRepo(store, root);
  return { root, store, write, rootFor: () => root };
}

const hunk = [{ file: 'a.ts', ranges: [[1, 3]] as [number, number][] }];

test('embed is incremental: unchanged symbols are not sent again, deleted ones are pruned', async () => {
  const { root, store, write, rootFor } = repo();
  assert.equal((await embedIndex(store, rootFor, fake())).embedded, 3);

  const again = fake();
  assert.deepEqual(await embedIndex(store, rootFor, again), {
    model: 'fake', embedded: 0, unchanged: 3, pruned: 0, unreadable: 0,
  });
  assert.equal(again.inputs.length, 0);

  write('c.ts', 'export function weatherTomorrow() {\n  return "weather";\n}\n');
  indexRepo(store, root);
  const r = await embedIndex(store, rootFor, fake());
  assert.deepEqual([r.embedded, r.unchanged, r.pruned], [1, 2, 1]);
});

test('switching models re-embeds everything and searching with the wrong one is refused', async () => {
  const { store, rootFor } = repo();
  await assert.rejects(semanticSearch(store, fake(), 'weather'), /librarian embed/);
  await embedIndex(store, rootFor, fake('one'));
  await assert.rejects(semanticSearch(store, fake('two'), 'weather'), /re-run/);
  assert.equal((await embedIndex(store, rootFor, fake('two'))).embedded, 3);
  assert.equal((await semanticSearch(store, fake('two'), 'weather'))[0].name, 'weatherToday');
});

test('eval-search reports the rank of the first acceptable answer', async () => {
  const { store, rootFor } = repo();
  await embedIndex(store, rootFor, fake());
  const report = await evalSearch(store, fake(), [
    { id: 'hit', query: 'weather', expected: [{ file: 'c.ts', symbol: 'weatherToday' }] },
    { id: 'miss', query: 'weather', expected: [{ file: 'nope.ts' }] },
  ]);
  assert.deepEqual(report.cases.map((c) => c.rank), [1, null]);
  assert.deepEqual([report.aggregate.hitAt1, report.aggregate.mrr], [0.5, 0.5]);
});

test('--semantic adds unconnected look-alikes in their own section, and only when asked', async () => {
  const { store, rootFor } = repo();
  assert.throws(() => retrieveForDiff(store, rootFor, hunk, { semantic: true }), /librarian embed/);
  await embedIndex(store, rootFor, fake());

  const plain = retrieveForDiff(store, rootFor, hunk, { withSource: true });
  assert.equal(plain.items.length, 0, 'b.ts has no structural path to a.ts');
  assert.match(renderReviewPack(assembleReviewPack('', plain)), /類似実装セクションなし/);

  const pack = retrieveForDiff(store, rootFor, hunk, { withSource: true, semantic: true });
  assert.equal(pack.items[0].name, 'invoiceSum');
  assert.ok(pack.items.every((i) => i.via === SEMANTIC_VIA));
  const review = assembleReviewPack('', pack);
  assert.equal(review.similar?.[0].name, 'invoiceSum');
  assert.equal(review.related.length, 0);
});

test('the semantic stage spends only leftover budget', async () => {
  const { store, rootFor } = repo();
  await embedIndex(store, rootFor, fake());
  const pack = retrieveForDiff(store, rootFor, hunk, { semantic: true, budget: 10 });
  assert.equal(pack.items.length, 0);
  assert.equal(pack.usedChars, 0);
});

test('embedding provider: explicit config only, input order restored, mismatches rejected', async () => {
  assert.throws(() => resolveEmbeddingProvider({ env: {} }), /EMBEDDING_BASE_URL/);
  const env = { EMBEDDING_BASE_URL: 'http://x/v1/', EMBEDDING_MODEL: 'm' };
  let url = '';
  const reply = (data: unknown) =>
    (async (u: string) => {
      url = u;
      return new Response(JSON.stringify({ data }));
    }) as unknown as typeof fetch;
  const ok = resolveEmbeddingProvider({
    env,
    fetchImpl: reply([{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }]),
  });
  assert.deepEqual((await ok.embed(['a', 'b'])).map((v) => v[0]), [1, 2]);
  assert.equal(url, 'http://x/v1/embeddings');
  const short = resolveEmbeddingProvider({ env, fetchImpl: reply([{ index: 0, embedding: [1] }]) });
  await assert.rejects(short.embed(['a', 'b']), /対応していません/);
});
