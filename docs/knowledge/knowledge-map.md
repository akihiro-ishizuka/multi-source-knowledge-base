---
title: "CATIA ナレッジベース ルーティングマップ"
updated_at: "2026-07-01"
category: "knowledge/router"
source: manual
managed_by: human
document_type: knowledge
status: active
---

# CATIA ナレッジベース ルーティングマップ

> これは **手書きのルーター（入口）** です。生成索引そのものではありません。
> エージェントは質問の種類からまずここで「どの系統を先に見るか」を決めます。
> **蛇腹要件に関する質問は本マップより `.cursor/rules/jabara-claude-response-strict.mdc` が優先。**

## 3系統

| 系統 | 場所 | 内容 | 言語 | いつ使う |
|---|---|---|---|---|
| B32doc 操作手順 | `docs/knowledge/generated/b32doc/catalog/procedures-index.jsonl`（原本は `docs/knowledge/B32doc/md_out/online/Japanese/<MODULE>_C2/`） | CATIA V5 の GUI 操作手順（V5-6R2022 頃） | ja / mixed | 「CATIA の画面でどう操作するか」 |
| catiadoc interfaces | `docs/knowledge/catiadoc/online/interfaces/` | CAA/COM API・オブジェクトモデル定義 | en | 「API / オブジェクト / メソッド / enum の定義」 |
| Python マクロ memo | `docs/knowledge/memo/設計効率化/CATIAマクロ（Python）/` | pywin32/COM の実践レシピ・社内ノウハウ | ja | 「Python で CATIA マクロを書く」 |

## 質問タイプ別の探索優先度

| 質問タイプ | 探索順 |
|---|---|
| GUI 操作手順 | B32doc 索引（workbench で絞り込み）→ 原本 MD |
| マクロ / 自動化（Python・COM） | memo → catiadoc interfaces → B32doc（概念） |
| API / オブジェクト定義 | catiadoc interfaces → B32doc |
| 一般概念・用語 | B32doc |

## モジュール早見表（B32doc）

`module_short` は索引 `id` の接頭辞（`prtug/prtugbt0501` の `prtug`）。
最新の件数は `docs/knowledge/generated/b32doc/catalog/modules.json` を参照。

| module_short | workbench | 代表的な質問 |
|---|---|---|
| basug | Infrastructure | 起動・保存・選択・測定 |
| prtug | Part Design | パッド・ポケット・フィレット |
| sdgug | Generative Shape Design | Sweep・Join・Extract |
| pstug / asmug | Assembly Design | 拘束・インスタンス |
| draug | Drafting | 2D 図面 |
| itfug / bascuitf | Data Exchange | STEP / IGES |
| kinug | DMU Kinematics | 機構 |

> `modules.json` の `unknown_modules`（workbench 未マップだが索引ページを持つモジュール）は
> `tools/knowledge-curator/module_dictionary.py` に追記して早見表を拡充できる。

## 例クエリ

```bash
# workbench で絞る
rg -N '"workbench":"Part Design"' docs/knowledge/generated/b32doc/catalog/procedures-index.jsonl

# タイトル・見出しで探す（jq）
jq -c 'select((.title|test("パッド")) or (.headings[]?|test("パッド")))' \
  docs/knowledge/generated/b32doc/catalog/procedures-index.jsonl

# id から原本 path を解決して開く
jq -r 'select(.id=="prtug/prtugbt0501").path' \
  docs/knowledge/generated/b32doc/catalog/procedures-index.jsonl

# マクロ（memo）
rg -l "STL|CATPart|GetActiveObject" docs/knowledge/memo

# API（catiadoc）
rg -l "DraftDomain" docs/knowledge/catiadoc/online/interfaces
```

> `jq` が無い環境では python でも代替可:
> `python -c "import json;[print(r['id'],r['path']) for l in open('docs/knowledge/generated/b32doc/catalog/procedures-index.jsonl',encoding='utf-8') for r in [json.loads(l)] if 'パッド' in r['title']]"`

## 回答時のルール

- 重要な主張には **`id` + `path`（+ 見出し）** を根拠として付ける。
- 系統をまたぐときは上表のフォールバック順に従う。
- 索引が無い / 古い場合は `python tools/knowledge-curator/build_index.py` の実行を促す。
- 繰り返し参照する手順は `python tools/knowledge-curator/promote.py --id <id>` で
  `docs/knowledge/curated/procedures/` へ昇格し、人が整形する。
