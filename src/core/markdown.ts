/** Markdown → retrievable sections (ADR-12 proposal). Pure and deterministic. */
import type { DocKind } from '../store/store.js';

export interface MarkdownSection {
  /** enclosing headings, outermost first; empty before the first heading */
  headings: string[];
  /** 1-based, inclusive */
  span: [number, number];
  text: string;
}

/** Long sections are cut at blank lines near this size, so each piece embeds well. */
const MAX_CHARS = 800;

export function splitMarkdown(source: string): MarkdownSection[] {
  const lines = source.split(/\r?\n/);
  const out: MarkdownSection[] = [];
  const stack: { level: number; title: string }[] = [];
  let start = 0;
  let size = 0;
  let fence: string | null = null;

  const flush = (end: number) => {
    let from = start;
    let to = end;
    while (from < to && !lines[from].trim()) from++;
    while (to > from && !lines[to - 1].trim()) to--;
    if (to > from) {
      out.push({ headings: stack.map((h) => h.title), span: [from + 1, to], text: lines.slice(from, to).join('\n') });
    }
    start = end;
    size = 0;
  };

  let i = 0;
  if (lines[0] === '---') {
    const close = lines.indexOf('---', 1);
    if (close > 0) i = start = close + 1;
  }
  for (; i < lines.length; i++) {
    const line = lines[i];
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && fence === null) fence = mark;
    else if (mark && fence !== null && mark[0] === fence[0] && mark.length >= fence.length) fence = null;

    const heading = fence === null ? /^(#{1,6})\s+(.+?)\s*#*$/.exec(line) : null;
    if (heading) {
      flush(i);
      while (stack.length > 0 && stack[stack.length - 1].level >= heading[1].length) stack.pop();
      stack.push({ level: heading[1].length, title: heading[2] });
      start = i + 1; // the title travels in `headings`
      continue;
    }
    if (fence === null && !line.trim() && size >= MAX_CHARS) flush(i);
    size += line.length + 1;
  }
  flush(lines.length);
  return out;
}

/** What a document claims to be, from its path alone. */
export function docKind(path: string): DocKind {
  if (/(^|\/)(adrs?|decisions?)(\/|[-_.])/i.test(path)) return 'decision';
  if (/(^|\/)(changes|proposals?|rfcs?)(\/|[-_.])/i.test(path)) return 'proposal';
  if (/(^|\/)specs?(\/|\.)/i.test(path)) return 'spec';
  return 'doc';
}

/** Archived by location, or declared so in a status line near the top. */
export function isRetired(path: string, source: string): boolean {
  if (/(^|\/)(archived?|deprecated|superseded)\//i.test(path)) return true;
  // punctuation is spelled out because \W also matches Japanese letters
  const status = /^[\s>*|-]*(?:status|ステータス|状態)[\s:\uFF1A*|]+(.*)$/im.exec(source.slice(0, 1500))?.[1] ?? '';
  return /^(superseded|deprecated|rejected|withdrawn|廃止|却下|置き換え)/i.test(status);
}
