/**
 * Long bodies → embeddable pieces (hierarchical chunking, ADR-11). A symbol stays the
 * unit of the graph and of the answer; its pieces only decide whether it is
 * found, and which part of it is shown when the whole does not fit.
 */

export interface Chunk {
  /** 0-based line offsets from the first line of the body; `to` is exclusive */
  from: number;
  to: number;
  text: string;
}

/** Bodies up to this size embed well as one vector. */
const MIN_CHARS = 1200;
/** Target size of a piece; a cut waits for a blank line, but not past MAX. */
const TARGET_CHARS = 800;
const MAX_CHARS = 1200;

/** Deterministic, in order, covering every non-blank line. Empty when the body is short. */
export function splitBody(body: string): Chunk[] {
  if (body.length <= MIN_CHARS) return [];
  const lines = body.split('\n');
  const out: Chunk[] = [];
  let from = 0;
  let size = 0;
  const flush = (to: number) => {
    const text = lines.slice(from, to).join('\n');
    if (text.trim()) out.push({ from, to, text });
    from = to;
    size = 0;
  };
  lines.forEach((line, i) => {
    if (size > 0 && ((size >= TARGET_CHARS && !line.trim()) || size + line.length > MAX_CHARS)) flush(i);
    size += line.length + 1;
  });
  flush(lines.length);
  return out;
}
