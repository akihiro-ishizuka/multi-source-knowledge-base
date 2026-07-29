---
source: manual
managed_by: human
document_type: knowledge
status: active
---
# docs/knowledge — CATIA ナレッジベース

CATIA V5 に関する資料を集約したローカルルート。3系統＋生成物＋昇格手順で構成する。

| 層 | パス | 性質 | Git |
|---|---|---|---|
| 原本 | `B32doc/`（公式ヘルプ・約8万MD）, `catiadoc/`（COM/CAA API）, `memo/`（社内 Python マクロ） | 取得済み・大量・原則編集禁止（`memo/` は編集可） | 無視 |
| 生成 | `generated/b32doc/`（`build_index.py` の索引） | 再生成可能 | 無視 |
| 入口 | `knowledge-map.md`（手書きルーター） | エージェントの入口 | **追跡** |
| 昇格 | `curated/procedures/`（承認済み手順） | 人が整形・共有 | **追跡** |

## Git 管理の例外（重要）

リポジトリの `.gitignore` は `docs/` 全体を無視する。そのうち**このフォルダでは
`knowledge-map.md` と `curated/` だけを negation で追跡**している。
原本コーパスと `generated/`（80k 由来の生成索引）は**意図的に無視のまま**。

- コミット前に `git status` へ `B32doc/` や `generated/` が出ないことを確認する。
- `git add` は `docs/knowledge/knowledge-map.md` と `docs/knowledge/curated/` を明示指定する。
- 別マシンでは原本コーパスをローカルに用意し、`python tools/knowledge-curator/build_index.py`
  で `generated/` を再生成する。

## 使い方

まず [`knowledge-map.md`](knowledge-map.md) を入口に、質問タイプから系統を選ぶ。
索引の生成・昇格ツールは [`tools/knowledge-curator/`](../../tools/knowledge-curator/) を参照。
検索優先順位は `.cursor/rules/knowledge-base.mdc` に規定。
