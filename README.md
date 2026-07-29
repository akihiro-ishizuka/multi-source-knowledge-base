# Multi-Source Knowledge Base

複数のソース（esa、Webページ、CATIAドキュメントなど）からドキュメントを収集し、Markdown形式でローカルに保存・管理するためのナレッジベースシステムです。ベクトル検索とAIチャット機能を備えています。

## ディレクトリ構成

```
.
├── .cursor/
│   ├── mcp.json             # Cursor MCP設定（esa MCPサーバー）
│   └── run-esa-mcp.js       # .envのESA_ACCESS_TOKENを読んでesa MCPを起動するラッパー
├── docs/                    # ドキュメントファイル（.gitignore対象）
├── bk/                      # バックアップ・一時ファイル（.gitignore対象）
├── data/                    # ランタイムデータ（ベクトルDB等、.gitignore対象）
├── scripts/                 # VBA管理スクリプト
├── public/                  # Web UI用の静的ファイル
│   ├── index.html           # 統合管理画面（バッチ管理・フォルダ管理・AIチャット）
│   └── chat.html            # Knowledge Base Chat UI（旧版、非推奨）
├── download-article.js      # esa記事ダウンローダー
├── download-category.js     # 単一カテゴリダウンロード用スクリプト
├── download-batch.js        # 複数カテゴリ一括ダウンロード用スクリプト
├── download-web.js          # Webページ再帰的ダウンローダー
├── download-git.js          # Gitリポジトリクローンスクリプト
├── batch-config.js          # バッチ設定ファイル
├── batch-ui-server.js       # バッチ管理UI用Webサーバー
├── chat-server.js           # Knowledge Base Chatサーバー（統合管理画面）
├── vector-search.js         # ベクトル検索エンジン
├── local-docs-search.js     # ローカルドキュメント検索
├── tools/
│   ├── lib/                 # 共通モジュール
│   │   ├── frontmatter.js   # frontmatter 読み書き（本文・改行コードを変えない）
│   │   ├── metadata-schema.js  # メタデータスキーマと由来推定
│   │   ├── sync-state.js    # sync-state DB（機械管理情報）
│   │   ├── doc-record.js    # ダウンローダから DB へ記録する補助
│   │   ├── sync-planner.js  # 差分同期の判定ロジック（純粋関数）
│   │   ├── sync-report.js   # 同期結果レポートの出力
│   │   ├── chunker.js       # Markdown 構造を保持したチャンク分割
│   │   ├── indexer.js       # 検索索引の構築
│   │   ├── search-engine.js # 統合検索（RRF + ブースト + 重複排除）
│   │   └── embeddings.js    # 埋め込みの生成・保存形式
│   ├── backfill-metadata.js # 既存文書へのメタデータ補完
│   ├── verify-integrity.js  # ローカル編集検知・取り残し検出
│   ├── build-index.js       # 検索索引の構築
│   ├── embed-index.js       # 埋め込み生成（課金あり）
│   ├── eval-search.js       # 検索品質の評価
│   ├── find-duplicates.js   # 重複文書の検出
│   ├── check-contradictions.js # 矛盾候補の検出
│   ├── compare-b32doc.js    # B32doc 検索方式の実測比較
│   ├── compare-tokenizers.js   # FTS5 tokenizer の実測比較
│   ├── kb-download-mcp.js   # ダウンロード MCP サーバー
│   └── kb-search-mcp.js     # 検索 MCP サーバー
├── test/                    # テスト（node --test）
├── eval/queries.jsonl       # 検索評価クエリ
├── data/sync-state.sqlite   # 同期状態DB（自動生成、.gitignore対象）
├── data/kb-index.sqlite     # 実務資料の検索索引（自動生成、.gitignore対象）
├── data/reference-index.sqlite  # 参照コーパス（B32doc）の検索索引（.gitignore対象）
├── data/git-cache/          # Gitリポジトリのクローン保持先（差分取得用、.gitignore対象）
├── reports/                 # 生成レポート（.gitignore対象）
├── package.json
├── env.example.txt          # 環境変数のサンプル
└── README.md
```

## セットアップ

1. 依存関係のインストール:
```bash
npm install
```

2. 環境変数の設定:
`env.example.txt`を`.env`にコピーし、実際の値を設定してください:

```bash
# Windows (PowerShell)
Copy-Item env.example.txt .env

# Linux/Mac
cp env.example.txt .env
```

`.env`ファイルを編集して、以下を設定してください:

```env
ESA_TEAM_NAME=your-team-name
ESA_ACCESS_TOKEN=your-access-token
OPENAI_API_KEY=your-openai-key
```

- `ESA_TEAM_NAME`: esaのチーム名（URLのサブドメイン部分）
  - 例: `https://your-team.esa.io` の場合、`your-team` を設定
- `ESA_ACCESS_TOKEN`: esaのPersonal Access Token
  - 取得方法: https://your-team.esa.io/user/applications
- `OPENAI_API_KEY`: OpenAI APIキー（AI Chat機能を使用する場合に必須）
  - 取得方法: https://platform.openai.com/api-keys

### Cursor での esa MCP（任意）

このリポジトリには [esa 公式のローカル MCP サーバー](https://github.com/esaio/esa-mcp-server) 用の設定が含まれています。Cursor の AI から esa の記事検索・作成・更新などが可能になります。

- **設定**: [.cursor/mcp.json](.cursor/mcp.json) が [.cursor/run-esa-mcp.js](.cursor/run-esa-mcp.js) を起動し、そのラッパーが **プロジェクトルートの `.env` の `ESA_ACCESS_TOKEN`** を読み込んで esa MCP サーバーに渡します。別途環境変数を設定する必要はありません。
- **前提**: Node.js と npm がインストール済みで、`npx` が利用できること。`.env` に `ESA_ACCESS_TOKEN` が設定されていること（上記「環境変数の設定」と同じ）。
- 設定変更後は Cursor の再起動が必要な場合があります。

## 使い方

### 記事のダウンロード

記事は**esaのカテゴリ階層と同じディレクトリ構造**で`docs/`に保存されます。

#### 1. 記事番号を指定してダウンロード

```bash
npm run download:post 561
# または
node download-article.js --post 561
```

#### 2. カテゴリパスでダウンロード（推奨）

特定のカテゴリ配下のすべての記事をダウンロードします。

```bash
# 方法1: npmスクリプト経由（文字エンコーディング問題を回避）
npm run download:category "議事録/設計効率化/TS様・TMK様案件定例/"

# 方法2: 直接実行（PowerShellでは文字化けする可能性あり）
node download-article.js --category "議事録/設計効率化/TS様・TMK様案件定例/"
```

**カテゴリパスを直接指定する方法:**

`download-category.js`ファイルを編集して、カテゴリパスを指定してから実行：

```bash
# download-category.jsのCATEGORY_PATHを編集後
npm run download:ts-tmk
```

#### 3. 検索クエリでダウンロード

```bash
npm run download:search "MCP"
# または
node download-article.js --search "MCP"
```

#### 4. 最近の記事をダウンロード

```bash
node download-article.js --search ""
```

#### 5. Gitリポジトリをクローン

Gitリポジトリをクローンして`docs/`ディレクトリに保存します。

```bash
# 基本的な使用方法
node download-git.js https://github.com/user/repo.git

# ブランチ指定
node download-git.js https://github.com/user/repo.git --branch develop

# 出力先指定
node download-git.js git@github.com:user/repo.git --output-dir docs/my-repo
```

**オプション:**

- `--branch, -b <branch>`: ブランチ名（デフォルト: `main`）
- `--output-dir, -o <dir>`: 出力ディレクトリ（デフォルト: `docs/<repo-name>`）

**機能:**

- HTTPS/SSH URL対応
- 認証情報の自動設定（.envファイルから）
- `data/git-cache/` にクローンを保持し、2回目以降は shallow fetch で差分のみ反映
- 内容が同じファイルには触れず、上流から消えたファイルだけを削除（全削除→再クローンは廃止）

**認証設定（プライベートリポジトリの場合）:**

`.env`ファイルに以下を追加:

```env
# Personal Access Tokenを使用する場合
GIT_TOKEN=your_personal_access_token

# または、ユーザー名とパスワードを使用する場合
GIT_USERNAME=your_username
GIT_PASSWORD=your_password
```

#### 6. Webページを再帰的にダウンロード

Webページを再帰的にダウンロードしてMarkdown形式で保存します。

```bash
# 基本的な使用方法
node download-web.js https://example.com/docs

# オプション指定
node download-web.js https://example.com/docs --output-dir docs --max-depth 3 --delay 1000
```

**オプション:**

- `--output-dir, -o <dir>`: 出力ディレクトリ（デフォルト: `docs`）
- `--max-depth, -d <num>`: 最大深度（デフォルト: `3`）
- `--delay <ms>`: リクエスト間の待機時間（デフォルト: `1000`ミリ秒）

**機能:**

- 指定したURLから開始して、同じドメイン内のリンクを再帰的にダウンロード
- HTMLをMarkdown形式に自動変換
- フロントマター（メタデータ）を自動生成
- ETag / Last-Modified による条件付きGET（未変更ページは取得も上書きもしない）
- 相対URLを絶対URLに自動変換

#### 7. 定義済みバッチで一括ダウンロード（バッチ機能）

`batch-config.js` に定義した名前付きバッチで、esa カテゴリ・Web サイト・Git リポジトリのダウンロードをまとめて実行できます。

**バッチの3つの型**（実在する定義からの抜粋）:

```javascript
export const batchConfigs = {
  // 1) esa カテゴリバッチ: カテゴリパスの配列（docs/<バッチ名>/ に保存）
  '蛇腹形状の自動設計': [
    '設計効率化/三桜工業様/蛇腹形状の自動設計',
    '議事録/設計効率化/三桜工業様定例'
  ],

  // 2) Web バッチ: URL を再帰クロールして Markdown 保存
  'catiadoc': {
    'type': "web",
    'url': "http://catiadoc.free.fr/online/interfaces/CAAHomeIdx.htm",
    'outputDir': "docs/catiadoc",
    'maxDepth': 10,
    'delay': 1000
  },

  // 3) Git バッチ: リポジトリを --depth 1 でクローン
  'catia-flotherm-prep': {
    'type': "git",
    'repository': "https://github.com/abist-co-ltd/catia-flotherm-prep",
    'branch': "main",
    'outputDir': "docs/catia-flotherm-prep"
  },
};
```

**実行方法**（バッチ名は必須。省略すると存在しない `default` を探してエラーになります）:

```bash
# npm run 経由（PowerShell での文字化けを避けられるため推奨）
npm run download:batch -- 蛇腹形状の自動設計

# または直接実行
node download-batch.js 蛇腹形状の自動設計
```

バッチ実行時は、各カテゴリ（または Web/Git ダウンロード）が順次実行され、進捗状況と結果が表示されます。

**AI エージェントから使う（MCP・推奨）:**

Cursor / Claude Code のエージェントは `kb-download` MCP サーバー（`tools/kb-download-mcp.js`、`.cursor/mcp.json` と `.mcp.json` に登録済み）経由でダウンロード／バッチ実行をツール呼び出しできます。ターミナルでコマンドを打つ代わりに、チャットで「利用可能なバッチを一覧して」「`蛇腹形状の自動設計` バッチを実行して」のように依頼してください。

- 提供ツール: `list_batches` / `run_batch` / `download_esa_post` / `download_esa_category` / `download_esa_search` / `download_web` / `download_git`
- 実行系ツールの応答は `{ok, exitCode, command, outputDir, stdoutTail, stderrTail, error}` の JSON テキスト（`list_batches` のみ `{ok, count, batches}`）
- エージェント向けの使い分けガイド: `.claude/skills/downloading-kb-docs/SKILL.md`

#### 8. 統合管理画面（推奨）

バッチ管理、フォルダ管理、AIチャットを統合した管理画面が利用できます。

**起動方法:**

```bash
npm run chat
```

ブラウザで `http://localhost:3001` にアクセスすると、統合管理画面が表示されます。

**機能:**

**📦 バッチ管理（左パネル）:**
- 📋 バッチ設定の一覧表示
- ➕ 新しいバッチ設定の追加
- ✏️ 既存バッチ設定の編集
- 🗑️ バッチ設定の削除
- ▶️ バッチの実行（実行結果をリアルタイムで表示）

**📁 フォルダ管理（中央パネル）:**
- 📂 `docs/`ディレクトリ内のフォルダ一覧表示
- 🔍 フォルダ単位でのインデックス化（ベクトルDB）
- 🗑️ フォルダ単位でのベクトルDB削除
- ✅ フォルダ選択（AIチャットの検索対象に設定）

**🤖 AIチャット（右パネル）:**
- 💬 自然言語での質問応答
- 🔄 検索モード切り替え（ハイブリッド/ローカル/esa）
- 📊 統計情報表示
- 🔄 ストリーミング表示
- 📝 Markdownレンダリング（コードハイライト、Mermaid図、PlantUML図対応）

**使い方:**

1. **バッチ管理**: 左パネルでバッチを追加・編集・実行
2. **フォルダ選択**: 中央パネルで検索対象のフォルダを選択（複数選択可能）
3. **AIチャット**: 右パネルで質問を入力して検索・回答を取得

**注意:** 旧版のバッチ管理UI（`npm run ui`）も利用可能ですが、統合管理画面（`npm run chat`）の使用を推奨します。

### 手動でのドキュメント管理

`docs/`ディレクトリ内のMarkdownファイルを編集・追加することで、ドキュメントを管理できます。

### Knowledge Base Chat（統合管理画面）

ローカルのMarkdownファイルとesa APIから取得した最新記事に対して、AIチャットで自然言語検索ができるシステムです。統合管理画面として、バッチ管理・フォルダ管理・AIチャット機能を提供します。

**起動方法:**

```bash
# 統合管理画面を起動（推奨）
npm run chat

# または、UIとチャットを同時に起動（開発用）
npm run dev
```

ブラウザで `http://localhost:3001` にアクセスすると、統合管理画面が表示されます。

**注意:** `npm run dev` を実行すると、バッチ管理UI（ポート3000）と統合管理画面（ポート3001）が同時に起動します。通常は `npm run chat` のみで十分です。

**機能:**

- 🔍 **ハイブリッド検索**: ベクトル検索（セマンティック検索）とキーワード検索を組み合わせた検索
- 📁 **ローカル検索**: `docs/`ディレクトリ内のMarkdownファイルを検索
- ☁️ **esa API検索**: esa APIから最新記事を検索
- 💬 **AIチャット**: OpenAI APIを使用した自然言語での質問応答
- 📊 **統計情報**: ドキュメント数、カテゴリ数、ベクトルDBの状態を表示
- 🔄 **ストリーミング**: リアルタイムで回答をストリーミング表示

**検索モード:**

- **ハイブリッド** (hybrid): ローカル検索とesa API検索の両方を実行
- **ローカル** (local): ローカルドキュメントのみ検索
- **esa** (esa): esa API検索のみ実行

**ベクトル検索:**

- ベクトル検索を有効にすると、セマンティック検索（意味検索）が可能になります
- ベクトル検索を無効にすると、キーワードマッチング検索のみが実行されます

## Knowledge Base Chat 技術仕様

### アーキテクチャ

システムは以下の3つの主要コンポーネントで構成されます：

1. **ベクトル検索エンジン** (`vector-search.js`) - セマンティック検索
2. **ローカルドキュメント検索** (`local-docs-search.js`) - キーワード検索
3. **チャットサーバー** (`chat-server.js`) - API統合と応答生成

### 技術仕様

#### 使用モデル

- **チャットモデル**: `gpt-5-mini` (デフォルト、環境変数 `CHAT_MODEL` で変更可能)
- **要約モデル**: `gpt-5-nano` (デフォルト、環境変数 `SUMMARY_MODEL` で変更可能)
- **埋め込みモデル**: `text-embedding-3-small` (固定)

#### ベクトル検索

- **埋め込み生成**: OpenAI APIの `text-embedding-3-small` モデルを使用
- **テキスト制限**: 8000文字まで（超過分は切り詰め）
- **ベクトルDB**: `data/vector-db.sqlite`（**現在は空。索引は未生成**）
- **類似度計算**: コサイン類似度を使用
- **ハイブリッド検索**: ベクトル検索（70%）+ キーワード検索（30%）のスコアを組み合わせ

#### 検索機能

- **ローカル検索**: `docs/`ディレクトリ内の`.md`ファイルを再帰的にスキャン
- **フロントマターパース**: YAMLフロントマターを自動解析
- **スコアリング**: タイトル完全一致（+10点）+ キーワード出現回数
- **検索結果数**: デフォルトで上位5件を取得

#### APIエンドポイント

| メソッド | パス | 説明 |
|---------|------|------|
| POST | `/api/chat` | チャット応答（ストリーミング対応） |
| POST | `/api/vector/index` | ベクトルDBインデックス化 |
| POST | `/api/vector/similar` | 類似ドキュメント検索 |
| GET | `/api/vector/stats` | ベクトルDB統計 |
| GET | `/api/docs/stats` | ドキュメント統計 |
| GET | `/api/docs/:path(*)` | 特定ドキュメント取得 |
| GET | `/api/health` | ヘルスチェック |
| GET | `/api/folders` | フォルダ一覧取得 |
| POST | `/api/folders/:folderName/index` | 指定フォルダをインデックス化 |
| DELETE | `/api/folders/:folderName` | 指定フォルダを削除 |
| GET | `/api/esa/latest` | esa最新記事取得 |
| GET | `/api/esa/categories` | esaカテゴリ一覧取得 |
| GET | `/api/esa/posts/:post_number` | esa記事詳細取得 |
| GET | `/api/esa/posts/:post_number/comments` | esa記事コメント取得 |

#### リクエスト形式 (`/api/chat`)

```json
{
  "message": "質問文",
  "conversationHistory": [{"role": "user", "content": "..."}, ...],
  "searchMode": "hybrid" | "local" | "esa",
  "useVectorSearch": true | false,
  "stream": true | false,
  "selectedFolders": ["folder1", "folder2"],
  "includeFullBody": true | false,
  "includeComments": true | false,
  "includeLatest": true | false,
  "category": "カテゴリパス"
}
```

#### レスポンス形式

```json
{
  "answer": "AI回答",
  "sources": [{
    "title": "...",
    "type": "local" | "esa",
    "path": "relative/path.md",
    "category": "...",
    "url": "https://...",
    "score": 85,
    "similarity": 0.85
  }],
  "searchMode": "hybrid",
  "vectorSearch": true,
  "model": "gpt-5-mini",
  "stats": {"localResults": 3, "esaResults": 2},
  "usage": {
    "prompt_tokens": 1200,
    "completion_tokens": 300,
    "total_tokens": 1500,
    "reasoning_tokens": 0
  }
}
```

### 環境変数

`.env`ファイルに以下の環境変数を設定してください：

```env
# esa API設定
ESA_TEAM_NAME=your-team-name
ESA_ACCESS_TOKEN=your-access-token

# OpenAI API設定（必須）
OPENAI_API_KEY=your-openai-key

# モデル設定（オプション）
CHAT_MODEL=gpt-5-mini        # チャット用モデル（デフォルト: gpt-5-mini）
SUMMARY_MODEL=gpt-5-nano     # 要約用モデル（デフォルト: gpt-5-nano）

# GPT-5系のパラメータ設定（オプション）
REASONING_EFFORT=minimal      # 推論の深度: minimal/low/medium/high（デフォルト: minimal）
VERBOSITY=medium             # 説明の詳細度: low/medium/high（デフォルト: 未設定）
MAX_COMPLETION_TOKENS=4000   # 最大完了トークン数（デフォルト: 4000）

# サーバー設定（オプション）
CHAT_PORT=3001               # チャットサーバーのポート（デフォルト: 3001）
```

### 制約事項

#### GPT-5系モデルの制約

- **temperature**: `1` のみサポート（それ以外の値はエラー）
- **top_p, presence_penalty, frequency_penalty**: 非対応
- **max_tokens**: 非推奨 → `max_completion_tokens` を使用
- **reasoning_effort**: 新パラメータ（オプション、デフォルト: `minimal`）
- **verbosity**: 新パラメータ（オプション）

#### トークン制限

- **推論トークン**: GPT-5系では推論トークンが消費される場合があります
- **finish_reason**: `length` または `incomplete` の場合、トークン制限に達した可能性があります
- **対策**: 
  - より短い質問にする
  - 検索結果を絞り込む（より具体的なキーワードを使用）
  - `MAX_COMPLETION_TOKENS` を増やす
  - `REASONING_EFFORT=minimal` を設定（推論トークンの消費を抑える）

#### APIレート制限

- **OpenAI API**: 埋め込み生成時、10件ごとに1秒待機（レート制限対策）
- **esa API**: esa APIのレート制限に注意（大量検索時）

#### 会話履歴

- **保持数**: 直近10往復（20件）まで保持
- **コンテキスト構築**: 検索結果の上位3-5件のみを使用

#### ベクトルDB

- **インデックス化**: 初回実行時または `forceReindex=true` で全ドキュメントをインデックス化
- **増分更新**: 既存のベクトルDBがある場合、新規ファイルのみインデックス化
- **フォルダ単位インデックス化**: 特定フォルダのみをインデックス化可能
- **永続化**: `data/vector-db.sqlite` に保存（SQLite形式）

> **この旧ベクトル検索（[vector-search.js](vector-search.js)）は現在使われていません。**
> 索引は空で、CRLF の frontmatter を解析できない不具合も残っています。
> 検索は `kb-search` MCP（`data/kb-index.sqlite`）に移行済みです。
> [chat-server.js](chat-server.js) が 8 つの関数を import しているため、
> `vector-search.js` の削除は chat-server.js の移行とセットで行う必要があります。
- **旧形式対応**: `vector-db.json`から自動マイグレーション

#### 検索制限

- **テキスト長**: 埋め込み生成時、8000文字を超える場合は切り詰め
- **検索結果数**: デフォルトで上位5件を取得（`topK` パラメータで変更可能）
- **コンテキストサイズ**: 検索結果の本文は最初の500文字のみ使用（esa記事は最大5000文字）

### ベクトルDBのインデックス化

初回使用時またはドキュメントを追加した後、ベクトルDBをインデックス化する必要があります：

```bash
# 全ドキュメントをインデックス化（強制再インデックス）
npm run index

# または、Node.jsで直接実行
node -e "import('./vector-search.js').then(m => m.indexAllDocuments(true))"
```

Web UIからもインデックス化が可能です（フォルダ単位でのインデックス化も対応）。

## 文書メタデータと同期状態の管理

### 二層構造

文書に関する情報は、置き場所を 2 つに分けています。

| 置き場所 | 内容 | 理由 |
| --- | --- | --- |
| Markdown の frontmatter | 人間が読んで意味のある属性（`source` / `managed_by` / `document_type` / `status` など） | Cursor で開いたときにその場で分かる |
| `data/sync-state.sqlite` | 機械管理情報（本文ハッシュ・取得日時・ETag・欠落カウント・埋め込み情報など） | frontmatter に書くと差分が汚れ、人間が読む意味も無い |

**業務状態と同期状態は別物として扱います。**

- `status`（`active` / `deprecated` / `archived`）は**人間が決める業務状態**。同期処理は変更しません。
- `sync_status`（`synced` / `modified_local` / `conflict` / `source_missing` / `error`）は**同期処理が決める状態**で、DB 側にのみ持ちます。

### frontmatter のキー

```yaml
source: esa | web | git | manual          # 文書の由来
managed_by: esa-sync | web-sync | git-sync | human   # 誰がこのファイルを管理するか
document_type: meeting | specification | knowledge | memo | reference
status: active | deprecated | archived     # 業務状態（人間が決める）
```

`managed_by: human` の文書は自動同期の対象外です。それ以外は同期で上書きされる可能性があります。

### 既存文書へのメタデータ補完

```bash
# 1. まず dry-run で分類結果と根拠を確認する（ファイルにも DB にも書き込まない）
node tools/backfill-metadata.js --dry-run

# 2. 内容を確認したうえで適用する（バックアップの併用を強く推奨）
node tools/backfill-metadata.js --apply --backup-dir bk/backfill-20260729

# 対象を絞る
node tools/backfill-metadata.js --dry-run --include チーム内定例 --exclude Archived
```

書き込まれるのは `source` / `managed_by` / `document_type` / `status` の 4 キーだけで、**本文と既存キーは 1 バイトも変更しません**（書き込み後に読み直して本文ハッシュを照合し、一致しなければ自動で元に戻します）。

既定では次を書き換え対象から外し、DB 側にだけ記録します。

- `docs/knowledge/B32doc` / `docs/knowledge/catiadoc` / `docs/knowledge/generated`（参照コーパス。実務資料と分けるため）
- git バッチの出力先（次回クローンで消えるうえ、上流リポジトリの内容と乖離するため）

### 整合性の検査

```bash
# ローカル編集の検知（DB の sync_status も更新する）
node tools/verify-integrity.js

# 検査のみ（DB を書き換えない）
node tools/verify-integrity.js --no-update

# esa の一覧と updated_at を比較して「取得元が更新された文書」を洗い出す
node tools/verify-integrity.js --check-source esa
```

結果は `reports/verify/` に JSON で残ります。

**取得元一覧に無いことを削除と判定しません。** API 失敗・ページネーション漏れ・カテゴリ移動・権限変更・WIP 変化のいずれでも同じ症状になるため、「削除候補（`not_in_listing`）」として報告するだけです。

### テスト

```bash
npm test
```

## 差分同期

すべてのソースで「取得元が変わったか」と「ローカルが編集されたか」を突き合わせ、必要なときだけ書き込みます。

|  | ローカル未編集 | ローカル編集あり |
| --- | --- | --- |
| **取得元 未変更** | `unchanged`（書かない） | `local_modified`（**上書きしない**） |
| **取得元 更新** | `update`（書く） | `conflict`（**自動上書きしない**） |

判断材料が足りないときは書かない側に倒します（記録が無い既存ファイルは `adopt`、本文ハッシュが未記録なら `unknown_local`）。

`conflict` を取得元で上書きしたい場合だけ `--force` を付けます。

### ソース別の仕組み

| ソース | 変更検知 | 備考 |
| --- | --- | --- |
| esa | `body_md` の本文ハッシュ（無ければ `updated_at`） | 生成結果が既存と同一なら書かない |
| Web | ETag / Last-Modified による条件付きGET → 本文ハッシュ | 304 のときは保存済み Markdown からリンクを辿ってクロールを継続 |
| Git | `data/git-cache/<name>/` に保持したクローンを shallow fetch | 内容比較で反映。上流から消えたファイルのみ削除 |

```bash
# esa: 差分同期（--dry-run で書き込まずに判定だけ確認できる）
node download-article.js --category "設計効率化/メモ" --output-dir docs/設計効率化メモ --dry-run
node download-article.js --category "設計効率化/メモ" --output-dir docs/設計効率化メモ

# Web: 条件付きGET
node download-web.js https://example.com --output-dir docs/example

# Git: キャッシュ経由の差分反映
node download-git.js https://github.com/user/repo --output-dir docs/repo

# 競合を取得元で上書きする
node download-article.js --category "..." --output-dir "..." --force
```

同期結果は `reports/sync/` に JSON で残ります（`added` / `updated` / `skipped` / `conflict` / `missing` / `error` と、各文書の判定理由・実行時の指定）。MCP 経由で実行した場合は応答の `sync` に同じ集計が入ります。

### 削除の判定について

**取得元一覧に無いことを削除と判定しません。** API 失敗・ページネーション漏れ・カテゴリ移動・権限変更・WIP 変化のいずれでも同じ症状になるためです。

`sync_status: source_missing` にするのは次の 3 条件をすべて満たしたときだけです。

1. 全件同期が正常終了している
2. 連続不在回数が閾値以上（既定 3 回、`KB_MISSING_THRESHOLD` で変更可）
3. 記事ID個別取得でも取得できない

この場合でも業務状態 `status` は変更しません（`deprecated` にするかは人間の判断）。

`--post` / `--search` は全件一覧ではないため、欠落判定の前提を満たさないものとして記録されます（`fullSyncSucceeded: false`）。

## ナレッジベース検索

`data/kb-index.sqlite` に全文検索索引を作り、出典（パス・行番号）付きで検索します。

```bash
npm run index:kb          # 索引を構築（約30秒・課金なし）
npm run eval              # 検索品質を評価
npm run embed:kb -- --estimate   # 埋め込み生成の件数と概算費用だけ確認
npm run embed:kb          # 埋め込みを生成（OpenAI API・課金あり）
```

### 使い方（Claude Code / Cursor）

`kb-search` MCP を `.mcp.json` と `.cursor/mcp.json` に登録済みです。

| ツール | 用途 |
| --- | --- |
| `search_kb` | 検索する。質問文をそのまま渡してよい（日本語の語分割はツール側で行う） |
| `get_document` | 原文を行番号付きで読む |
| `get_chunk` | 検索結果のチャンクを読む |
| `index_status` | 索引の状態を見る |

手順は [.claude/skills/searching-kb/SKILL.md](.claude/skills/searching-kb/SKILL.md) に標準化しています。**回答には必ず出典（パスと行番号）を添えます。**

### 仕組み

| 層 | 方式 |
| --- | --- |
| チャンク分割 | Markdown の見出し構造を保持。表・コードブロックは分断しない。約800トークン目安（設定可） |
| 全文検索 | FTS5 + BM25。tokenizer は **trigram**（実測で決定。下記） |
| 短い語の補助 | 2文字の日本語（蛇腹・要件・図面など）は trigram が索引できないため LIKE で補う |
| ベクトル検索 | チャンク単位・Float32 BLOB・L2正規化して内積で比較（埋め込みがある場合のみ） |
| 統合 | RRF + タイトル/識別子の完全一致ブースト + `status: active` 優先 |
| 重複排除 | content_hash → post_number（同一記事の別パス）→ 1文書あたりチャンク数上限 |

### 出典の信頼性

検索結果の `index_stale` が `true` のとき、索引後にファイルが変わっているため**行番号を信用してはいけません**。`get_document` で読み直してください。索引時の本文ハッシュと現在のファイルを比較して判定しています。

### tokenizer の実測比較

Issue #2 の指示に従い、trigram に固定せず実データ（評価クエリ22件）で比較しました。

| tokenizer | Recall@5 | MRR | nDCG@10 | 平均ms |
| --- | ---: | ---: | ---: | ---: |
| unicode61 | 0.538 | 0.504 | 0.495 | 11.3 |
| **trigram** | **0.795** | **0.732** | **0.753** | 23.0 |

識別子6件では trigram 1.000 / unicode61 0.889、日本語自然文16件では trigram 0.719 / unicode61 0.406。**trigram を採用**しました。

測定して分かった重要な点として、**tokenizer の選択よりクエリ側の語分割の影響が大きい**です。日本語は空白で区切られないため質問文をそのまま渡すと文全体が1語として扱われ、当初は trigram 0.318 / unicode61 0.379 しか出ませんでした。漢字・カタカナの連なりと ASCII 識別子に分解する処理を入れて上表の値になっています。

### 重複・矛盾の点検

```bash
npm run duplicates       # 重複文書を検出 → reports/duplicates.md
npm run contradictions   # 矛盾候補を検出 → reports/contradictions.md
```

**どちらも変更は行いません。** 統合・修正の判断は人間が行います。

重複は3種類に分けて報告します。

| 種類 | 判定 |
| --- | --- |
| 同一記事の複製 | 同じ `post_number` が複数パスにある（バッチ間のカテゴリ重複。検索では畳んでいる） |
| 本文が完全一致 | 別記事なのに本文ハッシュが同じ |
| 内容が近い | 短い方の文書のチャンクの50%以上が、もう片方に類似度0.97以上で存在する |

週次議事録や「◯◯時点」のスナップショットは内容が大きく重なりますが統合対象ではないため、時系列として別掲します。

矛盾候補は「ほぼ同一の文（類似度0.99以上）なのに数値・否定表現・状態語が食い違う」箇所に限定しています。**候補の多くは正当な差**（別ケースの例、別月の実績値、記述量の差）なので、気付きのきっかけとして使ってください。日付の違いと時系列文書は差が出て当然なので除外しています。

### 議事録から恒久知識を起こす

議事録が全体の90%（3,115件）を占めており、決定事項や手順が埋もれています。[.claude/skills/promoting-knowledge/SKILL.md](.claude/skills/promoting-knowledge/SKILL.md) に手順を標準化しました。草案までを作り、登録するかは人間が判断します。

### コーパスの分離

実務資料と CATIA 原本（B32doc）は**別の索引**に持ちます。Stage 4 で3方式を実測した結果、同じ索引に混ぜても精度は変わらず、索引時間が 2.4倍・DBサイズが +155MB 増えるだけでした。

```bash
npm run index:kb                        # 実務資料（data/kb-index.sqlite）
node tools/build-index.js --reference   # CATIA原本（data/reference-index.sqlite）
```

`search_kb` の `corpus` で切り替えます（既定は `work`）。

```
search_kb(query: "スケッチの拘束", corpus: "reference")
```

| コーパス | 内容 | 件数 | 得意 |
| --- | --- | ---: | --- |
| `work` | esa・web・git・手書き | 3,467文書 | 実務の質問全般（ベクトル検索あり） |
| `reference` | CATIA原本（B32doc の日本語HTML） | 7,563文書 | 本文の内容で引く（Recall@5 0.850） |

**タイトルが分かっている CATIA 文書を探すなら、`docs/knowledge/generated/b32doc/` のカタログ（`procedures-index.jsonl`）の方が精度が高い**です（Recall@5 0.950 対 0.725）。両者は補完関係なので併用してください。

catiadoc（1,313件）と B32doc の英語ドキュメントは、どちらの索引にも含めていません。

## docs/ の扱いと履歴について

**`docs/` は Git 管理外です。** `.gitignore` の `docs/*` により、追跡しているのは `docs/knowledge/README.md` と `docs/knowledge/knowledge-map.md` の 2 件だけです。

したがって次のことが言えます。

- **ダウンロードした文書の履歴は Git に残りません。** 文書の履歴は取得元（esa の記事履歴など）が正本です。
- ローカルの `docs/` は「再取得可能な作業コピー」として扱ってください。
- `backfill-metadata.js --apply` は Git で取り消せません。`--backup-dir` が唯一の復旧手段です。
- `data/sync-state.sqlite` も `.gitignore` 対象で共有されません。消えても `backfill-metadata.js --apply` と `verify-integrity.js` で再構築できる情報しか持たせていません。

### 月別フォルダについて

以前 `docs/` 直下にあった月別フォルダ（2025年12月〜2026年07月）は削除済みです。**再生成されません。**

出力先フォルダ名を決めているのは次の 4 箇所だけで、いずれもバッチ名・URL のホスト名・リポジトリ名から作っており、日付を含めません。

| ファイル | 関数 |
| --- | --- |
| `download-batch.js` | `generateFolderName()` |
| `batch-ui-server.js` | `generateFolderName()` |
| `chat-server.js` | `generateFolderName()` |
| `tools/kb-download-mcp.js` | `safeName()` |

この性質は `test/downloaders.test.js` の受入条件6テストで継続的に検証しています（フォルダ名生成関数と出力先を決める行に日付 API が現れないことを確認）。

## 機能

### 記事ダウンロード機能

- ✅ esa APIから記事を取得
- ✅ Markdown形式で保存
- ✅ フロントマター（メタデータ）を自動生成
- ✅ 記事番号指定でのダウンロード
- ✅ カテゴリパス指定での一括ダウンロード
- ✅ 検索クエリでの一括ダウンロード
- ✅ **Webページの再帰的ダウンロード**（HTML→Markdown変換）
- ✅ **Gitリポジトリのクローン**（ドキュメントソースとしてのGitリポジトリ対応）
- ✅ **複数カテゴリの一括ダウンロード（バッチ機能）**
- ✅ **統合管理画面によるバッチ設定の管理（追加・編集・実行）**
- ✅ esaのカテゴリ階層と同じディレクトリ構造で保存
- ✅ 既存ファイルの上書き防止（オプション）
- ✅ ダウンロード進捗の表示

### Knowledge Base Chat機能

- ✅ **統合管理画面**: バッチ管理・フォルダ管理・AIチャットを統合したUI
- ✅ **ハイブリッド検索**: ベクトル検索（セマンティック検索）+ キーワード検索
- ✅ **ローカルドキュメント検索**: `docs/`ディレクトリ内のMarkdownファイルを検索
- ✅ **esa API検索**: esa APIから最新記事を検索
- ✅ **AIチャット**: OpenAI APIを使用した自然言語での質問応答
- ✅ **ストリーミング**: リアルタイムで回答をストリーミング表示
- ✅ **ベクトルDB**: 埋め込みベクトルを永続化（SQLite形式）して高速検索
- ✅ **フォルダ管理**: フォルダ単位でのインデックス化・削除・選択
- ✅ **統計情報**: ドキュメント数、カテゴリ数、ベクトルDBの状態を表示
- ✅ **Markdownレンダリング**: コードハイライト、Mermaid図、PlantUML図対応

## 注意事項

### 記事ダウンロード

- 大量の記事をダウンロードする場合、esa APIのレート制限に注意してください
- `docs/`ディレクトリには、esaのカテゴリ階層と同じ構造で記事が保存されます
- 既存のMarkdownファイルを手動で編集・追加することも可能です

### Knowledge Base Chat

- **初回使用時**: ベクトルDBのインデックス化が必要です（`npm run index` を実行）
- **OpenAI APIキー**: AI Chat機能を使用するには、`.env`ファイルに`OPENAI_API_KEY`を設定する必要があります
- **トークン消費**: OpenAI APIの使用により、トークンが消費されます。大量の検索や長い会話はコストがかかる可能性があります
- **ベクトルDB更新**: ドキュメントを追加・更新した後は、ベクトルDBを再インデックス化することを推奨します
- **GPT-5系モデル**: GPT-5系モデルを使用する場合、`temperature=1`のみサポート、`max_completion_tokens`を使用するなどの制約があります
- **推論トークン**: GPT-5系では推論トークンが消費される場合があり、回答が途中で切れる可能性があります

## トラブルシューティング

### 文字化けが発生する場合

PowerShellで直接実行する場合、文字エンコーディングの問題で文字化けが発生する可能性があります。`npm run`コマンドを使用することで、この問題を回避できます。

### 環境変数が読み込まれない場合

`.env`ファイルがプロジェクトルートに存在することを確認してください。また、ファイル名が`.env`（先頭にドット）であることを確認してください。

### バッチ実行が途中で止まる場合

esa APIのレート制限に達している可能性があります。しばらく待ってから再実行してください。

### Knowledge Base Chatが起動しない場合

- `.env`ファイルに`OPENAI_API_KEY`が設定されているか確認してください
- ポート3001が既に使用されている場合は、環境変数`CHAT_PORT`で別のポートを指定してください
- ベクトルDBが存在しない場合は、`npm run index`でインデックス化を実行してください

### ベクトル検索の結果が不正確な場合

- ベクトルDBを再インデックス化してください（`npm run index`）
- 検索クエリをより具体的にしてください
- キーワード検索（`useVectorSearch=false`）を試してください

### 回答が途中で切れる場合

- トークン制限に達している可能性があります
- 環境変数`MAX_COMPLETION_TOKENS`を増やしてください（デフォルト: 4000）
- 環境変数`REASONING_EFFORT=minimal`を設定して推論トークンの消費を抑えてください
- より短い質問にするか、検索結果を絞り込んでください

