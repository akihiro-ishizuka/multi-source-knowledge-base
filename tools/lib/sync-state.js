/**
 * sync-state DB
 *
 * Issue #2 設計原則3「機械管理情報はSQLite（sync-state）に置く」の実装。
 * frontmatter に書くと Git 差分が汚れ、人間が読む意味も無い情報をここへ集める。
 *
 * 設計上の前提:
 *   - この DB は「再構築可能」であること。data/ は .gitignore されており共有されないため、
 *     消えても backfill-metadata.js + verify-integrity.js で復元できる範囲の情報しか持たない。
 *   - path は docs/ からの相対パス（POSIX 区切り）を主キーにする。
 *   - local_content_hash は「本文（frontmatter を除く）」のハッシュ。
 *     frontmatter のメタデータ更新をローカル編集と誤検知しないため。
 */

import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

export const SCHEMA_VERSION = 1;

/** 既定の DB パス（リポジトリルートからの相対） */
export const DEFAULT_DB_PATH = 'data/sync-state.sqlite';

/** Issue #2 設計原則3 が列挙する機械管理情報 */
export const MACHINE_FIELDS = [
  'source_content_hash',
  'local_content_hash',
  'downloaded_at',
  'last_checked_at',
  'etag',
  'last_modified',
  'missing_count',
  'missing_since',
  'sync_error',
  'indexed_at',
  'embedding_model',
  'embedding_dimensions',
  'embedding_hash',
];

/** upsert で受け付ける列（これ以外のキーは無視する） */
export const WRITABLE_COLUMNS = [
  // 業務的な属性（frontmatter と同じ値の写し。検索・集計用）
  'source',
  'managed_by',
  'document_type',
  'status',
  'title',
  'url',
  'post_number',
  'category',
  'source_key',
  'source_updated_at',
  // 同期状態
  'sync_status',
  // 機械管理情報
  ...MACHINE_FIELDS,
];

const CREATE_SQL = `
CREATE TABLE IF NOT EXISTS documents (
  path                 TEXT PRIMARY KEY,
  source               TEXT,
  managed_by           TEXT,
  document_type        TEXT,
  status               TEXT,
  title                TEXT,
  url                  TEXT,
  post_number          INTEGER,
  category             TEXT,
  source_key           TEXT,
  source_updated_at    TEXT,
  sync_status          TEXT NOT NULL DEFAULT 'synced',
  source_content_hash  TEXT,
  local_content_hash   TEXT,
  downloaded_at        TEXT,
  last_checked_at      TEXT,
  etag                 TEXT,
  last_modified        TEXT,
  missing_count        INTEGER NOT NULL DEFAULT 0,
  missing_since        TEXT,
  sync_error           TEXT,
  indexed_at           TEXT,
  embedding_model      TEXT,
  embedding_dimensions INTEGER,
  embedding_hash       TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_documents_source      ON documents(source);
CREATE INDEX IF NOT EXISTS idx_documents_sync_status ON documents(sync_status);
CREATE INDEX IF NOT EXISTS idx_documents_status      ON documents(status);
CREATE INDEX IF NOT EXISTS idx_documents_source_key  ON documents(source_key);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`;

function toPosix(p) {
  return String(p ?? '').replace(/\\/g, '/');
}

/**
 * sync-state DB を開く（無ければ作成する）。
 * @param {string} dbPath
 * @returns {SyncState}
 */
export function openSyncState(dbPath = DEFAULT_DB_PATH) {
  return new SyncState(dbPath);
}

class SyncState {
  constructor(dbPath) {
    const dir = path.dirname(dbPath);
    if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });

    this.path = dbPath;
    this.raw = new Database(dbPath);
    this.raw.pragma('journal_mode = WAL');
    this.raw.exec(CREATE_SQL);

    const current = this.getMeta('schema_version');
    if (current === null) {
      this.setMeta('schema_version', String(SCHEMA_VERSION));
    } else if (Number(current) > SCHEMA_VERSION) {
      throw new Error(
        `sync-state DB のスキーマ版 ${current} は本コードの ${SCHEMA_VERSION} より新しいため開けません: ${dbPath}`
      );
    }
  }

  // --- meta ---

  getMeta(key) {
    const row = this.raw.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  setMeta(key, value) {
    this.raw.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, String(value));
  }

  // --- documents ---

  /**
   * 文書レコードを作成または部分更新する。
   * record に含まれない列は既存値を保持する（同期処理が段階的に情報を足せるようにするため）。
   * @param {Object} record  path 必須。他は WRITABLE_COLUMNS のうち渡した列だけ更新
   */
  upsertDocument(record) {
    const docPath = toPosix(record?.path);
    if (!docPath) throw new Error('upsertDocument: path は必須です');

    const now = new Date().toISOString();
    const fields = WRITABLE_COLUMNS.filter((c) => record[c] !== undefined);

    const existing = this.raw.prepare('SELECT path FROM documents WHERE path = ?').get(docPath);
    if (!existing) {
      const cols = ['path', ...fields, 'created_at', 'updated_at'];
      const sql = `INSERT INTO documents (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
      this.raw.prepare(sql).run(docPath, ...fields.map((c) => normalize(record[c])), now, now);
      return;
    }

    if (fields.length === 0) {
      this.raw.prepare('UPDATE documents SET updated_at = ? WHERE path = ?').run(now, docPath);
      return;
    }
    const sql = `UPDATE documents SET ${fields.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE path = ?`;
    this.raw.prepare(sql).run(...fields.map((c) => normalize(record[c])), now, docPath);
  }

  /** 複数レコードを 1 トランザクションで upsert する */
  upsertMany(records) {
    const tx = this.raw.transaction((rows) => {
      for (const row of rows) this.upsertDocument(row);
    });
    tx(records);
  }

  getDocument(docPath) {
    return this.raw.prepare('SELECT * FROM documents WHERE path = ?').get(toPosix(docPath));
  }

  /**
   * @param {{source?: string, sync_status?: string, status?: string, managedOnly?: boolean, pathPrefix?: string}} filter
   *   managedOnly: managed_by が human 以外（＝自動同期対象）だけに絞る
   */
  listDocuments(filter = {}) {
    const where = [];
    const params = [];
    if (filter.source) {
      where.push('source = ?');
      params.push(filter.source);
    }
    if (filter.sync_status) {
      where.push('sync_status = ?');
      params.push(filter.sync_status);
    }
    if (filter.status) {
      where.push('status = ?');
      params.push(filter.status);
    }
    if (filter.managedOnly) {
      where.push("managed_by IS NOT NULL AND managed_by <> 'human'");
    }
    if (filter.pathPrefix) {
      where.push('path LIKE ?');
      params.push(toPosix(filter.pathPrefix).replace(/\/$/, '') + '/%');
    }
    if (filter.categoryPrefix) {
      // esa のカテゴリは階層文字列。前方一致で下位カテゴリも含める
      where.push('(category = ? OR category LIKE ?)');
      const prefix = String(filter.categoryPrefix).replace(/\/$/, '');
      params.push(prefix, prefix + '/%');
    }
    const sql = `SELECT * FROM documents${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY path`;
    return this.raw.prepare(sql).all(...params);
  }

  countDocuments() {
    return this.raw.prepare('SELECT COUNT(*) AS n FROM documents').get().n;
  }

  countsBySource() {
    const rows = this.raw
      .prepare('SELECT source, COUNT(*) AS n FROM documents GROUP BY source ORDER BY source')
      .all();
    return Object.fromEntries(rows.map((r) => [r.source ?? '(none)', r.n]));
  }

  deleteDocument(docPath) {
    return this.raw.prepare('DELETE FROM documents WHERE path = ?').run(toPosix(docPath)).changes;
  }

  /**
   * 取得元一覧に見つからなかった回数を 1 増やす。
   *
   * Issue #2 設計原則5「削除誤判定の防止」に従い、ここでは sync_status を変えない。
   * source_missing への遷移は「全件同期の正常終了 + 連続不在 + 個別取得も失敗」を
   * 確認した呼び出し側（Stage 2）だけが行う。
   * @returns {number} 更新後の missing_count
   */
  markMissing(docPath, at = new Date().toISOString()) {
    const p = toPosix(docPath);
    this.raw
      .prepare(
        `UPDATE documents
            SET missing_count = missing_count + 1,
                missing_since = COALESCE(missing_since, ?),
                updated_at    = ?
          WHERE path = ?`
      )
      .run(at, new Date().toISOString(), p);
    const row = this.getDocument(p);
    return row ? row.missing_count : 0;
  }

  /** 取得元に再び見つかったので欠落カウントを消す */
  clearMissing(docPath) {
    this.raw
      .prepare(
        'UPDATE documents SET missing_count = 0, missing_since = NULL, updated_at = ? WHERE path = ?'
      )
      .run(new Date().toISOString(), toPosix(docPath));
  }

  close() {
    this.raw.close();
  }
}

/** better-sqlite3 が扱える型へ寄せる（boolean / 配列 / オブジェクトをそのまま渡すと落ちるため） */
function normalize(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'string') return value;
  if (Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}
