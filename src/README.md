# src/ レイヤ構造

依存は一方向 DAG(循環なし、self-index の Imports 集計で検証可能):

```
protocol/  →  extractors/  →  app/  →  cli.ts
   ↓                            ↑
store/  ←──── core/ ───────────┤
                                │
              llm/  ───────────┘   (web/ も親 dist/ 経由で llm/ を参照)
```

- **protocol/** — 抽出器⇄store の交換契約(公開面 = プラグイン ABI、issue #22 / ADR-7)。
  `extractor.ts`(Extractor インターフェース、symbolId)+ SCIP+ 一式(`scip.ts` /
  `scip-ingest.ts` / `scip-emit.ts` / `scip-export.ts`)+ 封筒の JSON Schema
  (`scip-plus.schema.json`)+ `--capabilities` の型(`Capabilities` / `parseCapabilities`)。
  ワイヤ契約はここに閉じ、その**消費者**(spawn/ingest)は extractors/ に置く。
- **extractors/** — 言語別の Extractor 実装。`ts.ts`(TypeScript Compiler API、
  in-process)、`subprocess.ts`(汎用サブプロセスランナー = spawn/ingest/degrade +
  capabilities 交渉)、`go.ts` / `php.ts`(そのランナーへ resolver を渡す薄い
  リファレンスプラグイン、`go-extractor/` / `php-extractor/` を起動)。
- **core/** — 決定的ロジック。LLM にも子プロセスにも触らない。`diff.ts` /
  `retrieval.ts` / `contextpack.ts` / `map.ts`。
- **llm/** — LLM プロバイダ抽象(issue #42 / ADR-10)。`provider.ts`(`LlmRequest` /
  `LlmResponse` / `LlmProvider` と型付きエラー)、`registry.ts`(`LLM_PROVIDER` env に
  よる明示選択 — 既定 anthropic、暗黙フォールバックなし)、`providers/`(anthropic /
  openai-compatible の 2 ビルトイン)。他の src レイヤに依存しない葉。プロバイダ名を
  知るのはこのディレクトリだけで、消費者(`app/review.ts`、web の ask route)は
  抽象と registry のみ import する。
- **store/** — `store.ts`(SQLite、`node:sqlite`)。
- **app/** — ディスパッチと外側のオーケストレーション。`index.ts`(ファイル発見・
  拡張子ルーティング・`indexRepo`/`importScip`)、`registry.ts`(ビルトイン +
  `.librarian/extractors.json` の合成・上書き)、`link.ts`(repo 間 import 解決 —
  明示宣言を入力に unresolved エッジを再解決、ADR-8)、`review.ts`(LLM レビュー生成 —
  プロバイダは `llm/` の registry が解決、ADR-10)、
  `embed.ts`(埋め込みの生成と自然文検索、ADR-11 — 接続は `llm/embedding.ts`)、
  `docs.ts`(Markdown 文書の取り込みと選択、ADR-12 — 分割は `core/markdown.ts`。長いコードの分割は `core/chunk.ts`)、
  `eval.ts`(ADR-4 評価ハーネス)、`loop.ts`(自己改善ループ)。
- **cli.ts** — エントリポイント(`dist/cli.js` は不変)。

## 意図的逸脱

`core/retrieval.ts` は `store/store.ts` に直接依存する(k-hop 展開の一部が
再帰 CTE として SQL 側に住む — ADR-1 の意図的な帰結)。クリーンアーキテクチャの
依存性ルールを期待する読者には嘘になるが、単一 SQLite・ローカル完結の原則の上で
不要な Repository 抽象を足すよりこちらを選んでいる(issue #21 の設計討議)。
