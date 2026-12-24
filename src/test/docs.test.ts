/** Documents as a source of "why" (ADR-12 proposal): splitting, storing, asking. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { docKind, isRetired, splitMarkdown } from '../core/markdown.js';
import { Store } from '../store/store.js';
import { indexRepo } from '../app/index.js';
import { ingestDocs } from '../app/docs.js';
import { embedIndex, semanticSearch } from '../app/embed.js';
import { buildAskContext, evalDocs } from '../app/ask.js';
import type { EmbeddingProvider } from '../llm/embedding.js';

const embedding: EmbeddingProvider = {
  model: 'fake',
  docPrefix: '',
  queryPrefix: '',
  embed: async (texts) =>
    texts.map((t) => Float32Array.from([/invoice|請求/i.test(t) ? 1 : 0, /cache|キャッシュ/i.test(t) ? 1 : 0, 0.1])),
};

test('splitMarkdown keeps the heading path and line spans, and ignores # inside fences', () => {
  const src = ['---', 'title: x', '---', 'intro', '# A', 'a', '## B', '```sh', '# not a heading', '```', '# C', 'c'].join('\n');
  assert.deepEqual(
    splitMarkdown(src).map((s) => [s.headings.join('>'), s.span]),
    [
      ['', [4, 4]],
      ['A', [6, 6]],
      ['A>B', [8, 10]],
      ['C', [12, 12]],
    ]
  );
});

test('a long section is cut at blank lines, never inside a paragraph or a fence', () => {
  const para = 'x'.repeat(900);
  const parts = splitMarkdown(`# A\n${para}\n\n\`\`\`\n${para}\n\n${para}\n\`\`\`\n\nend`);
  assert.deepEqual(parts.map((p) => p.span), [[2, 2], [4, 8], [10, 10]]);
});

test('kind and retirement come from the path and the status line', () => {
  assert.equal(docKind('docs/adr/0001-x.md'), 'decision');
  assert.equal(docKind('openspec/specs/a/spec.md'), 'spec');
  assert.equal(docKind('openspec/changes/a/specs/b/spec.md'), 'proposal');
  assert.equal(docKind('docs/guide.md'), 'doc');
  assert.ok(isRetired('changes/archive/a.md', ''));
  assert.ok(isRetired('a.md', '# T\n\n- Status: Superseded by 2\n'));
  assert.ok(isRetired('a.md', '- ステータス\uFF1A廃止\n'));
  assert.ok(!isRetired('a.md', 'Status: accepted\n\nrejected options follow'));
});

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'librarian-docs-'));
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'a.ts'), 'export function invoiceTotal(n: number) {\n  return n;\n}\n');
  writeFileSync(join(root, 'docs/why.md'), '# Why\n\nNo cache: totals must be fresh.\n');
  const store = new Store(':memory:');
  const name = indexRepo(store, root).repo;
  return { store, root, name };
}

test('ask cites documents in their own section, and only once they are embedded', async () => {
  const { store, root, name } = repo();
  await embedIndex(store, () => root, embedding);
  const ask = (docs?: boolean) => buildAskContext(store, root, 'invoiceTotal が値をキャッシュしないのはなぜ?', { embedding, docs });
  assert.ok(!(await ask())!.cited.some((c) => c.doc));

  ingestDocs(store, name, root);
  await embedIndex(store, () => root, embedding);
  const ctx = (await ask())!;
  assert.deepEqual(ctx.cited.filter((c) => c.doc).map((c) => [c.name, c.file, c.span]), [['Why', 'docs/why.md', [3, 3]]]);
  assert.match(ctx.request.messages[0].content, /## 文書[\s\S]*totals must be fresh/);
  assert.ok(!(await ask(false))!.cited.some((c) => c.doc));
});

test('sections never surface as symbols, and a deleted document leaves nothing behind', async () => {
  const { store, root, name } = repo();
  ingestDocs(store, name, root);
  const first = await embedIndex(store, () => root, embedding);
  assert.equal((await embedIndex(store, () => root, embedding)).unchanged, first.embedded);
  assert.deepEqual((await semanticSearch(store, embedding, 'cache')).map((h) => h.name), ['invoiceTotal']);

  rmSync(join(root, 'docs/why.md'));
  assert.equal(ingestDocs(store, name, root).sections, 0);
  assert.equal((await embedIndex(store, () => root, embedding)).pruned, 1);
});

test('questions use the docs prefix when one is configured', async () => {
  const { store, root, name } = repo();
  ingestDocs(store, name, root);
  await embedIndex(store, () => root, embedding);
  const seen: string[] = [];
  const spy = { ...embedding, docsQueryPrefix: 'DOCS ', embed: (t: string[]) => (seen.push(...t), embedding.embed(t)) };
  await buildAskContext(store, root, 'キャッシュ?', { embedding: spy });
  assert.deepEqual(seen, ['キャッシュ?', 'DOCS キャッシュ?']);
});

test('evalDocs counts a passage only when it is in the context, not in the question', async () => {
  const { store, root, name } = repo();
  ingestDocs(store, name, root);
  await embedIndex(store, () => root, embedding);
  const { summary } = await evalDocs(store, () => root, embedding, [
    { id: 'x', question: 'キャッシュは? totals must be fresh', evidence: [{ file: 'docs/why.md', contains: 'totals must\nbe fresh' }] },
  ]);
  assert.equal(summary['code'].all, '0/1');
  assert.equal(summary['code+docs'].all, '1/1');
});
