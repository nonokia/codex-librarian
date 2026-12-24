/** Question → context (app/ask.ts): seed selection and the seed allowance. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../store/store.js';
import { indexRepo } from '../app/index.js';
import { embedIndex } from '../app/embed.js';
import { answer, buildAskContext } from '../app/ask.js';
import type { EmbeddingProvider } from '../llm/embedding.js';

const embedding: EmbeddingProvider = {
  model: 'fake',
  docPrefix: '',
  queryPrefix: '',
  embed: async (texts) =>
    texts.map((t) => Float32Array.from([/invoice|請求/i.test(t) ? 1 : 0, /weather|天気/i.test(t) ? 1 : 0, 0.1])),
};

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'librarian-ask-'));
  writeFileSync(join(root, 'a.ts'), 'export function invoiceTotal(n: number) {\n  return n;\n}\n');
  writeFileSync(join(root, 'b.ts'), `export function weatherToday() {\n  return "${'x'.repeat(500)}";\n}\n`);
  const store = new Store(':memory:');
  indexRepo(store, root);
  return { store, root };
}

test('a question without identifiers needs the semantic seeds', async () => {
  const { store, root } = repo();
  assert.equal(await buildAskContext(store, root, '請求の合計はどこ?'), null);
  await embedIndex(store, () => root, embedding);
  const ctx = await buildAskContext(store, root, '請求の合計はどこ?', { embedding });
  assert.equal(ctx?.cited[0].name, 'invoiceTotal');
  assert.equal(ctx?.seeding, 'lexical+semantic');
});

test('an identifier in the question outranks semantic neighbors', async () => {
  const { store, root } = repo();
  await embedIndex(store, () => root, embedding);
  const ctx = await buildAskContext(store, root, 'weatherToday と請求の関係は?', { embedding });
  assert.equal(ctx?.cited[0].name, 'weatherToday');
});

test('a seed larger than the allowance is reduced to a signature card, and marked', async () => {
  const { store, root } = repo();
  const ctx = await buildAskContext(store, root, 'weatherToday は何を返す?', { budget: 100 });
  assert.equal(ctx?.cited[0].reduced, true);
  assert.match(ctx!.request.messages[0].content, /シグネチャのみ/);
  assert.doesNotMatch(ctx!.request.messages[0].content, /xxxx/);
});

test('answer returns the text and refuses to pass a refusal off as an answer', async () => {
  const { store, root } = repo();
  const ctx = (await buildAskContext(store, root, 'invoiceTotal とは?'))!;
  const provider = (refused: boolean) => ({ name: 'f', model: 'f', complete: async () => ({ text: 'ok', refused }) });
  assert.equal(await answer(ctx, provider(false)), 'ok');
  await assert.rejects(answer(ctx, provider(true)), /declined/);
});

test('test helpers neither seed a question nor crowd its context', async () => {
  const { store, root } = repo();
  writeFileSync(
    join(root, 'a.test.ts'),
    "import { invoiceTotal } from './a';\nexport function invoiceFixture() {\n  return invoiceTotal(1);\n}\n"
  );
  indexRepo(store, root);
  await embedIndex(store, () => root, embedding);
  const names = async (q: string) =>
    (await buildAskContext(store, root, q, { embedding }))!.cited.map((c) => c.name);
  assert.ok(!(await names('請求の合計はどこ?')).includes('invoiceFixture'));
  // naming a test symbol asks about tests, so they stay
  assert.ok((await names('invoiceFixture は何をする?')).includes('invoiceFixture'));
});
