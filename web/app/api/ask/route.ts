import { NextRequest, NextResponse } from 'next/server';
import { openLibrarian } from '@/lib/librarian';
import { answer, buildAskContext, configuredEmbedding, markNamed, resolveProvider, LlmAuthError } from '@/lib/llm';
import type { AskContext } from '@/lib/llm';

const num = (v: string | undefined) => (v === undefined ? undefined : Number(v));

/**
 * Q&A over the graph (§4-④) — a thin shell over the parent's app/ask.ts, the
 * same pipeline `librarian ask` runs (ADR-5: no logic reimplemented here).
 * Semantic seeding is on when the index has embeddings and EMBEDDING_* is set;
 * a configured but failing endpoint is reported, never silently skipped.
 */
export async function POST(req: NextRequest) {
  const { question } = (await req.json()) as { question?: string };
  if (!question?.trim()) return NextResponse.json({ error: 'question required' }, { status: 400 });

  const { store, rootFor } = openLibrarian();
  let context: AskContext | null = null;
  try {
    const embedding = configuredEmbedding(store);
    context = await buildAskContext(store, rootFor, question, {
      embedding,
      budget: num(process.env.LIBRARIAN_ASK_BUDGET),
      oversizedFraction: num(process.env.LIBRARIAN_ASK_OVERSIZED_FRACTION),
    });
    if (!context) {
      return NextResponse.json({
        answer: null,
        cited: [],
        note:
          '質問に合うシンボルを特定できませんでした。' +
          (embedding
            ? '言い換えるか、関数名・コンポーネント名を含めてください。'
            : '関数名・コンポーネント名を含めるか、意味検索を有効にしてください(librarian embed と EMBEDDING_* の設定)。'),
      });
    }
    const text = await answer(context, resolveProvider());
    return NextResponse.json({ answer: text, cited: markNamed(text, context), seeding: context.seeding });
  } catch (err) {
    const auth = err instanceof LlmAuthError;
    const hint = context ? '(文脈の選定までは動いています — 下の「参照した蔵書」参照)' : '';
    return NextResponse.json(
      { error: `${(err as Error).message}${hint}`, cited: context?.cited ?? [] },
      { status: auth ? 503 : 502 }
    );
  }
}
