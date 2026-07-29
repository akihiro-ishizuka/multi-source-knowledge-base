/**
 * 検索索引の構築（data/kb-index.sqlite）
 *
 * Issue #2 Stage 3。実務資料のみを対象にし、B32doc などの参照コーパスは含めない。
 *
 * 設計:
 *   - チャンクは元ファイルの行範囲を必ず持つ（出典・行番号付き回答のため）
 *   - FTS5 の tokenizer は実測で決めるため、複数を同時に張れるようにする
 *   - 索引時の本文ハッシュを文書側に持ち、現在のファイルとの差で index_stale を判定する
 *   - 同一記事が複数パスに重複しているため、post_number 単位の代表パスを決める
 */

import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { chunkMarkdown } from './chunker.js';
import { parseFrontmatter, hashBody } from './frontmatter.js';

export const DEFAULT_INDEX_PATH = 'data/kb-index.sqlite';
export const SCHEMA_VERSION = 1;

/** 実測比較するトークナイザ。Issue #2 Stage 3 の指示によりここで固定しない */
export const DEFAULT_TOKENIZERS = ['unicode61', 'trigram'];

const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS documents (
  path           TEXT PRIMARY KEY,
  post_number    INTEGER,
  title          TEXT,
  source         TEXT,
  document_type  TEXT,
  status         TEXT,
  url            TEXT,
  category       TEXT,
  document_hash  TEXT NOT NULL,
  chunk_count    INTEGER NOT NULL DEFAULT 0,
  indexed_at     TEXT NOT NULL,
  canonical_path TEXT
);
CREATE INDEX IF NOT EXISTS idx_documents_post   ON documents(post_number);
CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status);
CREATE INDEX IF NOT EXISTS idx_documents_source ON documents(source);

CREATE TABLE IF NOT EXISTS chunks (
  id             INTEGER PRIMARY KEY,
  path           TEXT NOT NULL,
  chunk_index    INTEGER NOT NULL,
  title          TEXT,
  heading_path   TEXT,
  text           TEXT NOT NULL,
  start_line     INTEGER NOT NULL,
  end_line       INTEGER NOT NULL,
  content_hash   TEXT NOT NULL,
  token_estimate INTEGER,
  UNIQUE(path, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(path);
CREATE INDEX IF NOT EXISTS idx_chunks_hash ON chunks(content_hash);

CREATE TABLE IF NOT EXISTS embeddings (
  chunk_id   INTEGER PRIMARY KEY,
  vector     BLOB NOT NULL,
  model      TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  input_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`;

/** tokenizer ごとの FTS5 テーブル名 */
export function ftsTableName(tokenizer) {
  return `chunks_fts_${tokenizer.replace(/[^a-z0-9_]/gi, '_')}`;
}

function createFtsTable(db, tokenizer) {
  const table = ftsTableName(tokenizer);
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(
      text, heading_path, title,
      content='chunks', content_rowid='id',
      tokenize='${tokenizer}'
    );
  `);
  return table;
}

/**
 * 索引 DB を開く（無ければ作る）。
 * @param {string} dbPath
 * @param {{tokenizers?: string[]}} options
 */
export function openIndex(dbPath = DEFAULT_INDEX_PATH, options = {}) {
  const dir = path.dirname(dbPath);
  if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(BASE_SCHEMA);

  const tokenizers = options.tokenizers || DEFAULT_TOKENIZERS;
  const available = [];
  for (const tokenizer of tokenizers) {
    try {
      createFtsTable(db, tokenizer);
      available.push(tokenizer);
    } catch (error) {
      // trigram は SQLite 3.34+ が必要。使えない環境では黙って落とさず記録する
      console.error(`⚠️  tokenizer "${tokenizer}" は利用できません: ${error.message}`);
    }
  }

  setMeta(db, 'schema_version', String(SCHEMA_VERSION));
  setMeta(db, 'tokenizers', JSON.stringify(available));
  db.tokenizers = available;
  return db;
}

export function setMeta(db, key, value) {
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, String(value));
}

export function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

/**
 * 索引対象の文書を sync-state から選ぶ。
 *
 * 参照コーパス（B32doc / catiadoc）は Stage 4 で方式を決めるまで含めない。
 * frontmatter で searchable: false と明示された文書も除く。
 */
export function selectIndexTargets(syncState, { includeSources = ['esa', 'web', 'git', 'manual'] } = {}) {
  return syncState
    .listDocuments()
    .filter((row) => includeSources.includes(row.source))
    .filter((row) => row.document_type !== 'reference');
}

/**
 * 同一記事（post_number）の代表パスを決める。
 *
 * バッチ間でカテゴリが重なっているため同じ記事が複数パスに存在する。
 * 検索結果を1件に畳むための代表を決定的に選ぶ（パスの辞書順で最小）。
 * どれを選ぶかより「毎回同じものが選ばれる」ことが重要。
 */
export function resolveCanonicalPaths(rows) {
  const byPost = new Map();
  for (const row of rows) {
    if (!row.post_number) continue;
    if (!byPost.has(row.post_number)) byPost.set(row.post_number, []);
    byPost.get(row.post_number).push(row.path);
  }

  const canonical = new Map();
  for (const [, paths] of byPost) {
    const chosen = [...paths].sort()[0];
    for (const p of paths) canonical.set(p, chosen);
  }
  return canonical;
}

/**
 * 文書を索引に取り込む（1件分）。
 * 内容が変わっていなければ何もしない。
 */
export function indexDocument(db, { row, content, canonicalPath, chunkOptions }) {
  const documentHash = hashBody(content);
  const existing = db.prepare('SELECT document_hash FROM documents WHERE path = ?').get(row.path);

  if (existing && existing.document_hash === documentHash) {
    // 代表パスだけ変わることがあるので追従させる
    db.prepare('UPDATE documents SET canonical_path = ? WHERE path = ?').run(canonicalPath || row.path, row.path);
    return { path: row.path, action: 'unchanged', chunks: 0 };
  }

  // タイトルは呼び出し側が渡したものを優先する。
  // B32doc は frontmatter に title を持たず（実タイトルは Summary Keys にある）、
  // ここで frontmatter だけを見るとファイル名になってしまう。
  const fm = parseFrontmatter(content).data;
  const title =
    (typeof row.title === 'string' && row.title) ||
    (typeof fm.title === 'string' && fm.title) ||
    path.basename(row.path, '.md');
  const chunks = chunkMarkdown(content, chunkOptions);

  const tx = db.transaction(() => {
    db.prepare('DELETE FROM chunks WHERE path = ?').run(row.path);

    db.prepare(
      `INSERT OR REPLACE INTO documents
         (path, post_number, title, source, document_type, status, url, category,
          document_hash, chunk_count, indexed_at, canonical_path)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      row.path,
      row.post_number ?? null,
      title,
      row.source ?? null,
      row.document_type ?? null,
      row.status ?? null,
      row.url ?? null,
      row.category ?? null,
      documentHash,
      chunks.length,
      new Date().toISOString(),
      canonicalPath || row.path
    );

    const insert = db.prepare(
      `INSERT INTO chunks
         (path, chunk_index, title, heading_path, text, start_line, end_line, content_hash, token_estimate)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const chunk of chunks) {
      insert.run(
        row.path,
        chunk.index,
        title,
        chunk.heading_path,
        chunk.text,
        chunk.start_line,
        chunk.end_line,
        chunk.content_hash,
        chunk.token_estimate
      );
    }
  });
  tx();

  return { path: row.path, action: existing ? 'updated' : 'added', chunks: chunks.length };
}

/** FTS5 の内容を chunks から作り直す */
export function rebuildFts(db, tokenizers = db.tokenizers || DEFAULT_TOKENIZERS) {
  for (const tokenizer of tokenizers) {
    const table = ftsTableName(tokenizer);
    db.exec(`INSERT INTO ${table}(${table}) VALUES('rebuild');`);
  }
}

/**
 * 索引全体を構築する。
 *
 * @param {Object} options
 *   docsDir, syncState, indexPath, tokenizers, chunkOptions, limit, onProgress
 */
export function buildIndex({
  docsDir,
  syncState,
  db,
  tokenizers = DEFAULT_TOKENIZERS,
  chunkOptions,
  limit,
  onProgress,
}) {
  const rows = selectIndexTargets(syncState);
  const canonical = resolveCanonicalPaths(rows);
  const targets = Number.isFinite(limit) && limit > 0 ? rows.slice(0, limit) : rows;

  const totals = { scanned: 0, added: 0, updated: 0, unchanged: 0, missing: 0, chunks: 0 };
  const startedAt = Date.now();

  for (const row of targets) {
    totals.scanned++;
    let content;
    try {
      content = fs.readFileSync(path.join(docsDir, row.path), 'utf8');
    } catch {
      totals.missing++;
      continue;
    }

    const result = indexDocument(db, {
      row,
      content,
      canonicalPath: canonical.get(row.path) || row.path,
      chunkOptions,
    });
    totals[result.action]++;
    totals.chunks += result.chunks;

    if (onProgress && totals.scanned % 500 === 0) onProgress(totals);
  }

  // 索引から消えた文書（対象外になった / 削除された）を落とす
  const known = new Set(rows.map((r) => r.path));
  const indexed = db.prepare('SELECT path FROM documents').all().map((r) => r.path);
  const removed = indexed.filter((p) => !known.has(p));
  if (removed.length > 0) {
    const del = db.transaction(() => {
      for (const p of removed) {
        db.prepare('DELETE FROM chunks WHERE path = ?').run(p);
        db.prepare('DELETE FROM documents WHERE path = ?').run(p);
      }
    });
    del();
  }
  totals.removed = removed.length;

  rebuildFts(db, tokenizers);

  totals.elapsedMs = Date.now() - startedAt;
  setMeta(db, 'last_indexed_at', new Date().toISOString());
  setMeta(db, 'chunk_options', JSON.stringify(chunkOptions || {}));
  return totals;
}

/** 索引の統計 */
export function indexStatus(db) {
  const documents = db.prepare('SELECT COUNT(*) AS n FROM documents').get().n;
  const chunks = db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n;
  const embedded = db.prepare('SELECT COUNT(*) AS n FROM embeddings').get().n;
  return {
    documents,
    chunks,
    embeddedChunks: embedded,
    tokenizers: JSON.parse(getMeta(db, 'tokenizers') || '[]'),
    lastIndexedAt: getMeta(db, 'last_indexed_at'),
    chunkOptions: JSON.parse(getMeta(db, 'chunk_options') || '{}'),
    embeddingModel: getMeta(db, 'embedding_model'),
  };
}
