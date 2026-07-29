#!/usr/bin/env node
/**
 * kb-search MCP サーバー
 *
 * Issue #2 Stage 3。ナレッジベースを検索し、出典（パス・行番号）付きで返す。
 *
 * 登録:
 *   .mcp.json / .cursor/mcp.json:
 *     "kb-search": { "command": "node", "args": ["tools/kb-search-mcp.js"] }
 *
 * 【厳守】stdout は JSON-RPC 専用。ログは必ず console.error（stderr）へ。
 *
 * 回答の根拠を保証するための設計:
 *   - 検索結果には必ず path / start_line / end_line を含める
 *   - 索引時の本文と現在のファイルが食い違えば index_stale: true を立てる。
 *     true のときは行番号を信用せず get_document で読み直すこと
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { openIndex, indexStatus, DEFAULT_INDEX_PATH } from './lib/indexer.js';
import { search } from './lib/search-engine.js';
import { parseFrontmatter, hashBody } from './lib/frontmatter.js';
import { DEFAULT_EMBEDDING_MODEL, createEmbedder, queryInput, normalize } from './lib/embeddings.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOCS_DIR = path.join(ROOT, 'docs');
const INDEX_PATH = path.join(ROOT, DEFAULT_INDEX_PATH);

let db = null;
function getDb() {
  if (!db) {
    if (!fs.existsSync(INDEX_PATH)) {
      throw new Error(
        `索引がありません: ${DEFAULT_INDEX_PATH}\nnode tools/build-index.js を実行してください。`
      );
    }
    db = openIndex(INDEX_PATH);
  }
  return db;
}

function ok(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

function fail(message) {
  return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }, null, 2) }], isError: true };
}

/**
 * ベクトル検索を使えるならクエリを埋め込む。使えなければ null（全文検索のみで動く）。
 *
 * 索引に使ったモデルと同じモデルで埋め込む必要がある。
 * ローカルモデルは初回読み込みに時間がかかるため、プロセス内で使い回す。
 */
let cachedEmbedder = null;
async function embedQuery(query) {
  const status = indexStatus(getDb());
  if (status.embeddedChunks === 0) return null;

  const model = status.embeddingModel || DEFAULT_EMBEDDING_MODEL;
  try {
    if (!cachedEmbedder || cachedEmbedder.model !== model) {
      cachedEmbedder = { model, embed: await createEmbedder(model) };
    }
    const [vector] = await cachedEmbedder.embed([queryInput(query, model)]);
    return normalize(vector);
  } catch (error) {
    console.error(`[kb-search] クエリの埋め込みに失敗（全文検索のみで続行）: ${error.message}`);
    return null;
  }
}

const server = new McpServer({ name: 'kb-search', version: '1.0.0' });

server.registerTool(
  'search_kb',
  {
    description:
      'ナレッジベースを検索し、出典（パス・行番号）付きで返す。' +
      '全文検索（FTS5/BM25）を基本とし、埋め込みがある場合はベクトル検索と RRF で統合する。' +
      '結果の index_stale が true の場合、索引後にファイルが変わっているため行番号を信用せず get_document で読み直すこと。' +
      '同一記事が複数パスに存在する場合は1件に畳み、other_paths に残りを示す。',
    inputSchema: {
      query: z.string().min(1).describe('検索したい質問または識別子（日本語自然文可）'),
      limit: z.number().int().min(1).max(50).optional().describe('返す件数（既定10）'),
      source: z.enum(['esa', 'web', 'git', 'manual']).optional().describe('由来で絞る'),
      document_type: z
        .enum(['meeting', 'specification', 'knowledge', 'memo', 'reference'])
        .optional()
        .describe('文書種類で絞る'),
      status: z.enum(['active', 'deprecated', 'archived']).optional().describe('業務状態で絞る'),
      path_prefix: z.string().optional().describe('docs/ からの相対パス接頭辞で絞る'),
    },
  },
  async ({ query, limit, source, document_type, status, path_prefix }) => {
    try {
      const queryVector = await embedQuery(query);
      const result = search({
        db: getDb(),
        query,
        queryVector,
        docsDir: DOCS_DIR,
        options: {
          limit: limit ?? 10,
          source,
          documentType: document_type,
          status,
          pathPrefix: path_prefix,
        },
      });

      return ok({
        ok: true,
        count: result.results.length,
        results: result.results,
        diagnostics: result.diagnostics,
        note:
          'index_stale: true の結果は行番号が陳腐化しています。get_document で原文を確認してください。' +
          (result.diagnostics.vectorAvailable
            ? ''
            : ' 埋め込みが未生成のため全文検索のみで検索しています。'),
      });
    } catch (error) {
      return fail(error.message);
    }
  }
);

server.registerTool(
  'get_document',
  {
    description:
      '文書の原文を取得する。検索結果の行番号が陳腐化している場合や、前後の文脈を確認したい場合に使う。' +
      '行範囲を指定すると該当部分だけを行番号付きで返す。',
    inputSchema: {
      path: z.string().min(1).describe('docs/ からの相対パス'),
      start_line: z.number().int().min(1).optional().describe('開始行（1始まり）'),
      end_line: z.number().int().min(1).optional().describe('終了行'),
      context: z.number().int().min(0).max(50).optional().describe('前後に含める行数（既定0）'),
    },
  },
  async ({ path: relativePath, start_line, end_line, context }) => {
    try {
      const absolute = path.join(DOCS_DIR, relativePath);
      if (!absolute.startsWith(DOCS_DIR)) return fail('docs/ の外は参照できません');

      const content = fs.readFileSync(absolute, 'utf8');
      const lines = content.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
      const fm = parseFrontmatter(content).data;

      const indexed = getDb().prepare('SELECT document_hash, indexed_at FROM documents WHERE path = ?').get(relativePath);
      const currentHash = hashBody(content);

      let body = content;
      let range = null;
      if (start_line) {
        const pad = context ?? 0;
        const from = Math.max(1, start_line - pad);
        const to = Math.min(lines.length, (end_line ?? start_line) + pad);
        body = lines
          .slice(from - 1, to)
          .map((line, i) => `${String(from + i).padStart(5)} | ${line}`)
          .join('\n');
        range = { from, to };
      }

      return ok({
        ok: true,
        path: relativePath,
        title: fm.title ?? null,
        url: fm.url ?? null,
        status: fm.status ?? null,
        source: fm.source ?? null,
        updated_at: fm.updated_at ?? null,
        post_number: fm.post_number ?? null,
        total_lines: lines.length,
        range,
        index_stale: indexed ? indexed.document_hash !== currentHash : true,
        indexed_at: indexed?.indexed_at ?? null,
        content: body,
      });
    } catch (error) {
      return fail(error.message);
    }
  }
);

server.registerTool(
  'get_chunk',
  {
    description: '検索結果の chunk_id からチャンク本文とその行範囲を取得する。',
    inputSchema: {
      chunk_id: z.number().int().positive().describe('search_kb が返した chunk_id'),
    },
  },
  async ({ chunk_id }) => {
    try {
      const row = getDb()
        .prepare(
          `SELECT c.*, d.title AS doc_title, d.url, d.status, d.source, d.post_number,
                  d.document_hash, d.indexed_at
             FROM chunks c JOIN documents d ON d.path = c.path
            WHERE c.id = ?`
        )
        .get(chunk_id);
      if (!row) return fail(`chunk_id ${chunk_id} は存在しません`);

      let indexStale = true;
      try {
        indexStale = hashBody(fs.readFileSync(path.join(DOCS_DIR, row.path), 'utf8')) !== row.document_hash;
      } catch {
        indexStale = true;
      }

      return ok({
        ok: true,
        chunk_id,
        path: row.path,
        title: row.doc_title,
        heading_path: row.heading_path,
        start_line: row.start_line,
        end_line: row.end_line,
        url: row.url,
        status: row.status,
        source: row.source,
        post_number: row.post_number,
        indexed_at: row.indexed_at,
        index_stale: indexStale,
        text: row.text,
      });
    } catch (error) {
      return fail(error.message);
    }
  }
);

server.registerTool(
  'index_status',
  {
    description:
      '索引の状態（文書数・チャンク数・埋め込み数・tokenizer・最終索引日時）を返す。' +
      '検索結果が不自然なときや、索引が最新かを確認したいときに使う。',
  },
  async () => {
    try {
      const status = indexStatus(getDb());
      const sizeMb = Number((fs.statSync(INDEX_PATH).size / 1024 / 1024).toFixed(1));
      return ok({
        ok: true,
        ...status,
        indexSizeMb: sizeMb,
        vectorSearchAvailable: status.embeddedChunks > 0,
        note:
          status.embeddedChunks === 0
            ? '埋め込みが未生成のため全文検索のみで動作しています（tools/embed-index.js で生成できます）'
            : undefined,
      });
    } catch (error) {
      return fail(error.message);
    }
  }
);

await server.connect(new StdioServerTransport());
console.error('[kb-search] MCP server started (index: ' + INDEX_PATH + ')');
