# 意味検索のベースライン(ADR-11)

日付: 2026-12-24 / 環境: Mac mini (M6, 32GB)、ローカルのモデルサーバ、sqlite-vec 0.1.9

## 1. 自然文検索(`librarian eval-search`)

対象はこのリポジトリの `src/` + `web/`(728 シンボル)、正解セットは
`eval/golden/search-self.json`(識別子を含まない日本語の質問 24 件、検索を動かす前に作成)。

| モデル | 接頭辞 | hit@1 | hit@5 | hit@10 | MRR | embed 時間 |
|---|---|---|---|---|---|---|
| **embeddinggemma** | あり | **75.0%** | **95.8%** | 95.8% | **0.833** | 11 秒 |
| embeddinggemma | なし | 45.8% | 79.2% | 91.7% | 0.597 | 10 秒 |
| qwen3-embedding:0.6b | あり(質問側) | 41.7% | 79.2% | 83.3% | 0.580 | 26 秒 |
| qwen3-embedding:0.6b | なし | 41.7% | 66.7% | 75.0% | 0.530 | 20 秒 |
| bge-m3 | なし | 41.7% | 66.7% | 70.8% | 0.522 | 26 秒 |
| 語句一致(Web の ask route の方式) | — | — | 4.2%(1/24) | — | — | — |

- **接頭辞はモデルの一部として扱う。** 同じ embeddinggemma でも有無で hit@1 が 29 ポイント違う。
- 語句一致は識別子を含む質問のための方式なので、この比較は「識別子を知らずに聞く」場合の差。
- 近傍検索は 1 回約 9 ms(728 ベクトル、線形走査)。db は 740 KB → 4.0 MB。

## 2. 差分への補完(`eval --semantic`)

embeddinggemma、予算 8,000 字。グラフ展開で余った予算にだけ、最大 5 件を足す。

| golden | グラフのみ | + 意味検索 | 平均文字数 | 乱数ベクトルでの増分(20 回平均 / 最大) |
|---|---|---|---|---|
| php | 37/42 | **40/42** | 3,674 → 5,547 | +0.90 / +3 |
| go | 45/47 | **47/47** | 4,065 → 5,112 | +0.35 / +1 |
| python | 40/42 | **42/42** | 4,193 → 5,188 | +0.35 / +1 |
| dockerfile | 10/11 | 11/11 | 294 → 688 | +1.00 / +1 |
| weather-you-travel | 40/46 | 40/46 | 7,903 → 7,930 | 未計測 |
| k8s / ansible / gradle / terraform / sql | 満点 | 満点 | 増加 | 未計測 |

- php / go / python の増分は、乱数ベクトルの平均を上回る。
- **dockerfile の +1 は効果ではない。** シンボルが 10 個しかなく、何を足しても当たる。
- weather-you-travel は予算がグラフ文脈でほぼ埋まり、足す余地が無い。予算 16,000 字では
  グラフのみで 45/46 になるので、ここでの制約は意味検索ではなく予算。
- 増分には文字数の増加が伴う。レビュー品質への影響は測っていない。

このため `--semantic` は **既定で無効** のままにする。

## 限界

- 質問セットは 24 件・1 リポジトリで、作成者は実装者と同じ。モデルの一般的な優劣は主張しない。
- 接頭辞は「なし」と 1 種類だけを比較した。
- fixture は 10〜66 シンボルと小さい。実規模のリポジトリでの補完の効果は未検証。

## 再現

```bash
export EMBEDDING_BASE_URL=…/v1 EMBEDDING_MODEL=embeddinggemma
export EMBEDDING_DOC_PREFIX='title: none | text: ' EMBEDDING_QUERY_PREFIX='task: code retrieval | query: '
librarian index . --db /tmp/s.db --include src --include web
librarian embed --db /tmp/s.db
librarian eval-search eval/golden/search-self.json --db /tmp/s.db --pretty
```
