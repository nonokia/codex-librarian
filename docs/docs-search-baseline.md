# 文書検索のベースライン(ADR-12 案)

日付: 2026-12-25 / 埋め込み: embeddinggemma(ローカル)

文書に答えがある質問について、根拠の文が `librarian ask` の文脈に入った数。正解セットは実装前に作成。

## 結果

| 条件 | codex-librarian(16 問) | OpenSpec(14 問) | 合計 | 平均文字数(前者 / 後者) |
|---|---|---|---|---|
| (a) コードだけ | 0 | 0 | 0/30 | 10,926 / 13,885 |
| (b) 文書の検索を追加 | **13** | **12** | **25/30** | 15,821 / 17,527 |
| (c1) さらに紐づけ(言及) | 13 | 12 | 25/30 | 16,426 / 18,359 |
| (c2) さらに紐づけ(言及 + 同時変更) | 12 | 12 | 24/30 | 15,850 / 17,552 |

コード名を含む 12 問に限ると (b) 9、(c1) 10、(c2) 9。

- **紐づけは検索を上回らなかった。** c1 は 1 問を拾い、1 問を落とした。事前に決めた基準に従い採用しない。
  文書の枠は最大 6 節・6,000 字で全条件共通。紐づけ条件では、うち 2 節を紐づいた節に割り当てた。
- (a) が 0 なのは、文書に答えがある質問だけを集めたため。コードの質問への効果を示す数字ではない。

## 設定の選び方

分割サイズと質問側の接頭辞は codex-librarian の 16 問だけで選び、OpenSpec は確認にだけ使った。
値は、根拠の節が上位 6 件に入った数(文字数の予算は適用前)。

| 分割の目安 | code retrieval | search result | question answering |
|---|---|---|---|
| 1,500 字 | 8 | 10 | 11 |
| **800 字** | 9 | 11 | **13** |
| 400 字 | 8 | 10 | 12 |
| 段落ごと | 10 | 10 | 13 |

OpenSpec(800 字)では 3 つとも 12/14 で、上位 1 件に入った数は 7 / 9 / **10**。

## 限界

- 質問は 30 問で、作成者は実装者と同じ。1〜2 問の差に意味は無い。
- codex-librarian の数字は設定を選んだのと同じ質問で測っており、高めに出る。
- 測ったのは根拠が文脈に入ったかで、回答の正しさではない。
- 紐づけを試したのは質問応答だけ。差分レビューで関連文書を引く用途は未検証。
- 埋め込みは OpenSpec(文書 9,266 節とコード)で約 3 分かかった。

## 再現

```bash
export EMBEDDING_BASE_URL=…/v1 EMBEDDING_MODEL=embeddinggemma
export EMBEDDING_DOC_PREFIX='title: none | text: ' EMBEDDING_QUERY_PREFIX='task: code retrieval | query: '
export EMBEDDING_DOCS_QUERY_PREFIX='task: question answering | query: '
librarian index . --db /tmp/s.db --include src --include web
librarian docs --db /tmp/s.db && librarian embed --db /tmp/s.db
librarian eval-docs eval/golden/docs-self.json --db /tmp/s.db --pretty
```

(c1) と (c2) は、紐づけを含む実装のコミット「feat(docs): … with code links」でだけ再現できる。
