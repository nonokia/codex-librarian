/** Long bodies are found by, and shown as, their pieces. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitBody } from '../core/chunk.js';
import { Store } from '../store/store.js';
import { indexRepo } from '../app/index.js';
import { embedIndex, semanticSearch } from '../app/embed.js';
import { buildAskContext } from '../app/ask.js';
import type { EmbeddingProvider } from '../llm/embedding.js';

/** Vector = share of lines on the topic, so a detail drowns in a long body but not in its piece. */
const embedding: EmbeddingProvider = {
  model: 'fake',
  docPrefix: '',
  queryPrefix: '',
  embed: async (texts) =>
    texts.map((t) => {
      const lines = t.split('\n');
      const hits = lines.filter((l) => /rollback/.test(l)).length / lines.length;
      return Float32Array.from([hits, 1 - hits, 0.01]);
    }),
};

const filler = (n: number) => Array.from({ length: n }, (_, i) => `  step(${i}, "ordinary work on the list");`);
const LONG = [
  'export function applyAll() {',
  ...filler(60),
  '',
  ...Array.from({ length: 12 }, (_, i) => `  rollback(${i}); // rollback restores the previous copy of the file`),
  '',
  ...filler(300),
  '}',
].join('\n');

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'librarian-chunk-'));
  writeFileSync(join(root, 'a.ts'), `${LONG}\n`);
  writeFileSync(join(root, 'b.ts'), 'export function other() {\n  return 1;\n}\n');
  const store = new Store(':memory:');
  indexRepo(store, root);
  return { store, root };
}

test('splitBody covers a long body in order, and leaves a short one alone', () => {
  assert.deepEqual(splitBody('short\nbody'), []);
  const pieces = splitBody(LONG);
  assert.ok(pieces.length > 3);
  assert.equal(pieces.map((p) => p.text).join('\n'), LONG);
  assert.ok(pieces.every((p) => p.text.length <= 1300));
  assert.deepEqual(splitBody(LONG), pieces);
  // one line longer than the limit is kept whole
  assert.equal(splitBody('x'.repeat(5000)).length, 1);
});

test('a detail deep in a long function finds the function, and is shown as an excerpt', async () => {
  const { store, root } = repo();
  await embedIndex(store, () => root, embedding);
  assert.equal((await semanticSearch(store, embedding, 'rollback'))[0].name, 'applyAll');

  const ctx = (await buildAskContext(store, root, 'rollback', { embedding }))!;
  const cited = ctx.cited.find((c) => c.name === 'applyAll');
  assert.equal(cited?.excerpt, true);
  assert.match(ctx.body, /applyAll — a\.ts:1-\d+ \(抜粋/);
  assert.match(ctx.body, /rollback restores the previous copy/);
  assert.ok(ctx.body.length < LONG.length / 2);

  const without = (await buildAskContext(store, root, 'rollback', { embedding, chunks: false }))!;
  assert.doesNotMatch(without.body, /rollback restores/);
});

test('re-embedding an unchanged tree does nothing, and pieces of removed code are pruned', async () => {
  const { store, root } = repo();
  const first = await embedIndex(store, () => root, embedding);
  assert.ok(first.embedded > 4);
  assert.deepEqual(await embedIndex(store, () => root, embedding), {
    model: 'fake', embedded: 0, unchanged: first.embedded, pruned: 0, unreadable: 0,
  });
  writeFileSync(join(root, 'a.ts'), 'export function applyAll() {\n  return 0;\n}\n');
  indexRepo(store, root);
  const again = await embedIndex(store, () => root, embedding);
  assert.equal(again.pruned, first.embedded - 2);
  assert.deepEqual(store.nearestChunks(Float32Array.from([1, 0, 0])), []);
});

test('a piece whose lines changed after embed is not shown', async () => {
  const { store, root } = repo();
  await embedIndex(store, () => root, embedding);
  writeFileSync(join(root, 'a.ts'), `${LONG.replaceAll('previous copy', 'PREVIOUS copy')}\n`);
  const ctx = (await buildAskContext(store, root, 'rollback', { embedding }))!;
  assert.doesNotMatch(ctx.body, /rollback restores/);
});
