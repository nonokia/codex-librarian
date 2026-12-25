/** Which cited passages an answer names. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markNamed } from '../app/citations.js';
import type { Cited } from '../app/ask.js';

const code = (name: string, file = 'src/a.ts', span: [number, number] = [1, 9]): Cited => ({ name, file, span });
const doc = (name: string, file: string, span: [number, number] = [1, 9]): Cited => ({ name, file, span, doc: true });
const context = (cited: Cited[], docText = new Map<Cited, string>(), question = '') => ({ question, cited, docText });
const names = (answer: string, cited: Cited[]) => markNamed(answer, context(cited)).filter((c) => c.named).map((c) => c.name);

test('named symbols come first in order of mention, and nothing is dropped', () => {
  const cited = [code('openStore'), code('unused'), code('embedIndex')];
  const marked = markNamed('`embedIndex` が openStore() を呼ぶ。', context(cited));
  assert.deepEqual(marked.map((c) => [c.name, !!c.named]), [['embedIndex', true], ['openStore', true], ['unused', false]]);
  assert.equal(cited[0].named, undefined);
});

test('names match whole, and ordinary words only as code', () => {
  assert.deepEqual(names('embedIndexes を使う', [code('embedIndex')]), []);
  assert.deepEqual(names('the main title', [code('main'), code('title')]), []);
  assert.deepEqual(names('`main` と `title(x)`', [code('main'), code('title')]), ['main', 'title']);
});

test('a method is found bare or through an instance, not through another class', () => {
  const cited = [code('Store'), code('Store.embedAll'), code('Other.embedAll')];
  assert.deepEqual(names('`Store.embedAll` が行う', cited), ['Store.embedAll']);
  assert.deepEqual(names('`store.embedAll()` が行う', cited), ['Store.embedAll', 'Other.embedAll']);
});

test('names inside quoted code do not count', () => {
  assert.deepEqual(names('次のとおり。\n```ts\nhelperCall();\n```\n', [code('helperCall')]), []);
  assert.deepEqual(names('途中で切れた\n```ts\nhelperCall();', [code('helperCall')]), []);
});

test('a location counts when it lies mostly in the passage', () => {
  const cited = [code('one', 'src/a.ts', [1, 9]), code('two', 'src/a.ts', [10, 20])];
  assert.deepEqual(names('(src/a.ts:12-14)', cited), ['two']);
  assert.deepEqual(names('(src/a.ts:1-100)', cited), []);
  assert.deepEqual(names('src/a.ts にある', cited), []);
  assert.deepEqual(names('lib/src/a.ts:12', cited), []);
});

test('documents are named by path or heading, at the depth the answer gives', () => {
  const faq = doc('FAQ > Should I commit the `openspec/` folder?', 'docs/faq.md');
  assert.deepEqual(names('docs/faq.md を参照', [faq]), [faq.name]);
  assert.deepEqual(names('「Should I commit the openspec/ folder?」より', [faq]), [faq.name]);
  const outline = [doc('Concepts > Specs', 'c.md'), doc('Concepts > Specs > What a Spec Is', 'c.md'), doc('Notes > 方式', 'n.md')];
  assert.deepEqual(names('Concepts > Specs > What a Spec Is。この方式', outline), ['Concepts > Specs > What a Spec Is']);
  const scenario = doc('Spec > Requirement: Keep a binding > Scenario: Moved', 's.md');
  assert.deepEqual(names('「Spec > Requirement: Keep a binding」では', [scenario]), [scenario.name]);
});

test('a document is found by words copied from it, unless the question had them', () => {
  const why = doc('Why', 'docs/why.md');
  const text = new Map([[why, 'We keep one SQLite file because running a server is a burden for one person.']]);
  const marked = (answer: string, question = '') => !!markNamed(answer, context([why], text, question))[0].named;
  assert.equal(marked('理由は「one SQLite file because running a server is a burden」とあるため。'), true);
  assert.equal(marked('SQLite を 1 ファイルで使うため。'), false);
  const asked = 'why one SQLite file because running a server?';
  assert.equal(marked('one SQLite file because running a server', asked), false);
});
