/**
 * Which of the passages handed to the model does the answer point at? The model
 * is told to name its grounds, so this reads them back from the text: a symbol
 * by name, a document by path, heading, or words copied from it. No second
 * model call, same input → same output. Being named is not proof of being the
 * ground, and a passage that is only paraphrased stays unmarked.
 */
import type { AskContext, Cited } from './ask.js';

const WORD = '[A-Za-z0-9_$]';
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Headings are quoted with or without their markup, and with other spacing. */
const plain = (s: string) => s.replace(/[`*\s]/g, '').toLowerCase();
/** A shorter heading ("方式", "Specs") is too likely to be an ordinary word. */
const MIN_HEADING = 8;
/** Shared characters in a row that make a copied passage (docs/citations-baseline.md). */
export const MIN_QUOTE = 20;

/** Position of the first mention, or -1 — as for the two below. */
function named(name: string, prose: string): number {
  const id = escape(name);
  // an ordinary word ("title", "main") counts only when marked up as code
  return /[a-z][A-Z]|[_$\d.]|^[A-Z]{2}/.test(name)
    ? prose.search(new RegExp(`(?<!${WORD})${id}(?!${WORD})`))
    : prose.search(new RegExp(`\`(?:[\\w$.]*\\.)?${id}(?:\\([^\`]*\\))?\``));
}

/**
 * `file:12-34` lying mostly in the passage — a range that covers a whole class
 * does not point at each method in it. For a document, the path alone will do.
 */
function located(c: Cited, text: string): number {
  for (const m of text.matchAll(new RegExp(`(?<![\\w/.-])${escape(c.file)}(?![\\w/-])(?::(\\d+)(?:-(\\d+))?)?`, 'g'))) {
    if (!m[1]) {
      if (c.doc) return m.index;
      continue;
    }
    const from = Number(m[1]);
    const to = Number(m[2] ?? m[1]);
    const shared = Math.min(to, c.span[1]) - Math.max(from, c.span[0]) + 1;
    if (shared > 0 && shared * 2 >= to - from + 1) return m.index;
  }
  return -1;
}

/**
 * The passage's own heading, or its place in the outline ("A > B") — also that
 * of a section it lies in. A match that goes on with ">" names a deeper one.
 */
function heading(c: Cited, text: string): number {
  const trail = c.name.split(' > ').map(plain);
  const names = [trail[trail.length - 1], ...trail.slice(1).map((h, i) => `${trail[i]}>${h}`)];
  const squashed = plain(text);
  const hits = names
    .filter((n) => n.length >= MIN_HEADING)
    .map((n) => squashed.search(new RegExp(`${escape(n)}(?!>)`)))
    .filter((at) => at >= 0);
  return hits.length > 0 ? Math.min(...hits) : -1;
}

/** Where the answer copies a run of the document that the question did not already contain. */
export function quoted(text: string, answer: string, question: string, min = MIN_QUOTE): number {
  const [doc, said, asked] = [text, answer, question].map(plain);
  for (let i = 0; i + min <= said.length; i++) {
    const run = said.slice(i, i + min);
    if (doc.includes(run) && !asked.includes(run)) return i;
  }
  return -1;
}

/** The passages the answer names, marked and first (in order of mention); the rest keep their order. */
export function markNamed(answer: string, context: Pick<AskContext, 'question' | 'cited' | 'docText'>): Cited[] {
  const { question, cited, docText } = context;
  // quoted code mentions whatever it calls; only the prose says what it rests on
  const prose = answer.replace(/```[\s\S]*?(```|$)/g, (block) => ' '.repeat(block.length));
  // once `Store.embed` is read, its parts must not also count for `Store` or `Other.embed`
  const qualified = cited.filter((c) => !c.doc && c.name.includes('.')).map((c) => c.name);
  let rest = prose;
  for (const name of qualified) {
    rest = rest.replace(new RegExp(`(?<!${WORD})${escape(name)}(?!${WORD})`, 'g'), (m) => ' '.repeat(m.length));
  }
  const position = (c: Cited): number => {
    const hits = [located(c, answer)];
    if (c.doc) hits.push(heading(c, prose), quoted(docText.get(c) ?? '', answer, question));
    else if (c.name.includes('.')) hits.push(named(c.name, prose), named(c.name.slice(c.name.lastIndexOf('.') + 1), rest));
    else hits.push(named(c.name, rest));
    return Math.min(...hits.filter((h) => h >= 0), Infinity);
  };
  const ranked = cited.map((c) => ({ c, at: position(c) }));
  return [
    ...ranked
      .filter((r) => r.at < Infinity)
      .sort((a, b) => a.at - b.at)
      .map((r) => ({ ...r.c, named: true })),
    ...ranked.filter((r) => r.at === Infinity).map((r) => r.c),
  ];
}
