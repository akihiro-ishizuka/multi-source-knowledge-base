# knowledge-curator

CATIA V5 の大規模ヘルプ資料（B32doc・約8万MD）から、AI エージェントが
「質問タイプ → 正しい系統 → 具体的な原本ページ」へ素早く到達するための
**軽量な索引**と**ルーター**を生成するツール群。

- 原本・生成索引は `docs/knowledge/` 配下（**`.gitignore` 対象**、再生成可能）。
- 本ツール（`tools/knowledge-curator/`）と `.cursor/rules/knowledge-base.mdc` のみ Git 追跡。
- ただし手書きの入口 `docs/knowledge/knowledge-map.md` と `docs/knowledge/curated/` は
  `.gitignore` の negation で**例外的に追跡**する（下記「Git 管理」）。

## 構成

| ファイル | 役割 |
|---|---|
| `build_index.py` | B32doc を走査し `docs/knowledge/generated/b32doc/` に索引を生成 |
| `filters.py` | 索引化するか否かの判定（ノイズ除外） |
| `module_dictionary.py` | モジュールコード（`prtug_C2`）→ ワークベンチ名（Part Design） |
| `promote.py` | 索引済みページを `curated/procedures/` へ昇格（ドラフト生成、`--dry-run` 可） |
| `templates/knowledge-map.md` | `docs/knowledge/knowledge-map.md` の雛形 |
| `templates/curated-procedure.md` | 昇格ドラフトの front matter + 本文骨子 |

## 索引ビルド

```bash
# フル（初回・数十秒〜数分）
python tools/knowledge-curator/build_index.py --full

# 増分（未変更ファイルは開かず再利用。既定はこちら）
python tools/knowledge-curator/build_index.py
```

主なオプション: `--source` / `--output` / `--min-chars 200` / `--with-links` /
`--snippet-chars N` / `--emit-excluded` / `--limit N`（スモーク用）。

### 出力（`docs/knowledge/generated/b32doc/`）

```
catalog/procedures-index.jsonl   # 索引化ページ 1 行 = 1 JSON（id 昇順・full/増分でバイト同一）
catalog/modules.json             # モジュール一覧・ワークベンチ・件数・検証
stats/build-report.json          # 走査/索引/除外の件数・除外理由・未知モジュール
.build-state.json                # 増分用 stat キャッシュ
```

### 索引 1 行のスキーマ（抜粋）

`id`（`prtug/prtugbt0501`・hash 非依存で安定）, `module` / `module_short`,
`workbench` / `category_hint`, `source_name`, `title`（本文 Summary Keys 由来）,
`path`（原本 `.md` へのワークスペース相対）, `headings[]`, `summary`（概要・grep 不要の要約）,
`tags[]`, `language`, `content_chars`, `indexable`。

### 索引化ルール（`filters.py`）

`category == html` かつ `language ∈ {ja, mixed}` かつ本文が空 marker
`(抽出されたコンテンツなし)` でなく `--min-chars` 以上。パスに
`icons_C2 / images / samples / control / navigation` を含む、またはファイル名に
`toc.htm` / `default.htm` を含むものは除外。

## モジュール辞書の拡充

`build-report.json` の `unknown_modules`（索引ページを持つ未マップのモジュール）を見て、
`module_dictionary.py` の `MODULES` に `<code>_C2 → {workbench, category_hint}` を追記する。
未マップでも索引化は継続され、`workbench` は `null`（`module_short` で参照可能）。

## 昇格（curated へ）

```bash
python tools/knowledge-curator/promote.py --id prtug/prtugbt0501 --dry-run   # プレビュー
python tools/knowledge-curator/promote.py --id prtug/prtugbt0501             # 生成
```

`docs/knowledge/curated/procedures/<workbench-slug>/<name>.md` にドラフトを作る。
原本の本文を `## 自動抽出（要編集）` に入れるので、人が `## 手順` へ整形し、
front matter の `status` を `draft` → `reviewed` にして完成させる。既存は `--force` で上書き。
**原本（`B32doc/`）は編集しない。**

## Git 管理

`.gitignore` で `docs/` は全体無視。そのうち **追跡するのは 2 つだけ**:

- `docs/knowledge/knowledge-map.md`（手書きルーター）
- `docs/knowledge/curated/**`（承認済み手順）

生成索引 `generated/` と原本コーパスは**意図的に無視のまま**。
コミット前に `git status` へ `B32doc/` や `generated/` が出ないことを確認する。

## 依存

Python 3 標準ライブラリのみ（PyYAML 不要）。
