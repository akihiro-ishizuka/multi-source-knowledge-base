/**
 * 統合検索
 *
 * Issue #2 Stage 3。全文検索（FTS5/BM25）とベクトル検索を RRF で統合し、
 * タイトル・識別子の完全一致とアクティブ状態でブーストする。
 *
 * 埋め込みが無い環境でも全文検索だけで動く（ベクトルは任意）。
 *
 * 出典の信頼性:
 *   結果には必ず path / heading_path / start_line / end_line を含める。
 *   索引時の本文ハッシュと現在のファイルを比べ、食い違えば index_stale を立てて
 *   「行番号を信用してはいけない」ことを呼び出し側に伝える。
 */

import fs from 'fs';
import path from 'path';

import { hashBody } from './frontmatter.js';
import { ftsTableName } from './indexer.js';
import { dot, fromBlob } from './embeddings.js';

export const DEFAULT_SEARCH_OPTIONS = {
  limit: 10,
  // RRF の定数。順位差を緩やかにするための一般的な既定値
  rrfK: 60,
  // 1文書から返すチャンクの上限（同じ文書で埋め尽くさないため）
  maxChunksPerDocument: 2,
  // 候補として各手法から取る件数
  candidateLimit: 60,
  // ブースト量（RRF スコアに加算）
  titleBoost: 0.05,
  identifierBoost: 0.08,
  activeBoost: 0.01,
  tokenizer: 'trigram',
};

/**
 * 質問文から検索語を取り出す。
 * 日本語は空白で区切られないため、漢字・カタカナの連なりと ASCII 語に分解する。
 */
export function extractQueryTerms(query) {
  const text = String(query);
  const terms = [];

  for (const m of text.matchAll(/#\d+/g)) terms.push(m[0]);
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9_]*(?:[._][A-Za-z0-9_]+)+/g)) terms.push(m[0]);
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9]*/g)) terms.push(m[0]);
  for (const m of text.matchAll(/[一-鿿]{2,}/g)) terms.push(m[0]);
  for (const m of text.matchAll(/[ァ-ヶー]{2,}/g)) terms.push(m[0]);
  for (const m of text.matchAll(/[φΦ]\s*[\d.]+/g)) terms.push(m[0].replace(/\s+/g, ''));

  const stop = new Set([
    'どう', 'どこ', 'なぜ', 'いつ', '場合', '方法', '手段', '内容', '対応',
    'よい', 'ある', 'する', 'いる', 'こと', 'もの', 'ため',
  ]);

  return [...new Set(terms)].filter((t) => t.length >= 2 && !stop.has(t));
}

/** 識別子とみなせる語（完全一致ブーストの対象） */
export function identifierTerms(query) {
  return extractQueryTerms(query).filter(
    (t) => /^#\d+$/.test(t) || /[_.]/.test(t) || /^[A-Za-z][A-Za-z0-9]*$/.test(t)
  );
}

/**
 * 識別子だけのクエリか（`#398` / `PySide6` / `shrink_clamp_bellow_overlap_mm` など）。
 *
 * この種のクエリは「その語を含む文書」が欲しいのであって、意味が近い文書は要らない。
 * ベクトル検索を混ぜると完全一致が意味的近傍に薄められ、実測で
 * 識別子クエリの Recall@5 が 1.000 から 0.917 に落ちた。
 */
export function isPureIdentifierQuery(query) {
  const text = String(query).trim();
  if (!text) return false;
  // 日本語が含まれていれば自然文として扱う
  if (/[一-鿿ぁ-んァ-ヶ]/.test(text)) return false;

  const terms = extractQueryTerms(text);
  return terms.length > 0 && terms.every((t) => identifierTerms(text).includes(t));
}

function toMatchExpression(query, tokenizer) {
  const quote = (t) => `"${t.replace(/"/g, '""')}"`;
  const terms = extractQueryTerms(query);
  const usable = tokenizer === 'trigram' ? terms.filter((t) => t.length >= 3) : terms;
  if (usable.length === 0) return quote(String(query).trim() || ' ');
  return usable.map(quote).join(' OR ');
}

function buildFilterSql(filters) {
  const where = [];
  const params = [];
  if (filters.source) {
    where.push('d.source = ?');
    params.push(filters.source);
  }
  if (filters.documentType) {
    where.push('d.document_type = ?');
    params.push(filters.documentType);
  }
  if (filters.status) {
    where.push('d.status = ?');
    params.push(filters.status);
  }
  if (filters.pathPrefix) {
    where.push('c.path LIKE ?');
    params.push(`${String(filters.pathPrefix).replace(/\/$/, '')}%`);
  }
  return { sql: where.length ? ' AND ' + where.join(' AND ') : '', params };
}

/** 全文検索（BM25） */
export function keywordSearch(db, query, options = {}) {
  const opts = { ...DEFAULT_SEARCH_OPTIONS, ...options };
  const table = ftsTableName(opts.tokenizer);
  const filter = buildFilterSql(opts);

  const sql = `
    SELECT c.id AS chunk_id, c.path, c.chunk_index, c.title, c.heading_path,
           c.text, c.start_line, c.end_line, c.content_hash,
           d.post_number, d.status, d.source, d.document_type, d.url,
           d.document_hash, d.indexed_at, d.canonical_path,
           bm25(${table}, 1.0, 2.0, 3.0) AS bm25
      FROM ${table}
      JOIN chunks    c ON c.id = ${table}.rowid
      JOIN documents d ON d.path = c.path
     WHERE ${table} MATCH ?${filter.sql}
     ORDER BY bm25
     LIMIT ?`;

  return db.prepare(sql).all(toMatchExpression(query, opts.tokenizer), ...filter.params, opts.candidateLimit);
}

/**
 * 短い語の完全一致補助検索。
 *
 * FTS5 の trigram は3文字未満を索引できないため、「蛇腹」「要件」「図面」のような
 * 2文字の日本語が MATCH から丸ごと落ちる。業務上よく使う語がここに集中するので、
 * LIKE による部分一致で補う。全走査になるが対象は短い語のみで、件数も上限で抑える。
 */
export function shortTermSearch(db, query, options = {}) {
  const opts = { ...DEFAULT_SEARCH_OPTIONS, ...options };
  const short = extractQueryTerms(query).filter(
    (t) => t.length === 2 && /^[一-鿿ァ-ヶー]{2}$/.test(t)
  );
  if (short.length === 0) return [];

  const filter = buildFilterSql(opts);
  const conditions = short.map(() => '(c.text LIKE ? OR c.title LIKE ? OR c.heading_path LIKE ?)').join(' OR ');
  const params = short.flatMap((t) => [`%${t}%`, `%${t}%`, `%${t}%`]);

  // 一致した語数が多いチャンクを優先する
  const scoreExpression = short
    .map(() => '(CASE WHEN c.text LIKE ? OR c.title LIKE ? OR c.heading_path LIKE ? THEN 1 ELSE 0 END)')
    .join(' + ');
  const scoreParams = short.flatMap((t) => [`%${t}%`, `%${t}%`, `%${t}%`]);

  const sql = `
    SELECT c.id AS chunk_id, c.path, c.chunk_index, c.title, c.heading_path,
           c.text, c.start_line, c.end_line, c.content_hash,
           d.post_number, d.status, d.source, d.document_type, d.url,
           d.document_hash, d.indexed_at, d.canonical_path,
           (${scoreExpression}) AS term_hits
      FROM chunks c
      JOIN documents d ON d.path = c.path
     WHERE (${conditions})${filter.sql}
     ORDER BY term_hits DESC, length(c.text) ASC
     LIMIT ?`;

  return db.prepare(sql).all(...scoreParams, ...params, ...filter.params, opts.candidateLimit);
}

/**
 * ベクトルを1つの連続した Float32Array にまとめて保持する。
 *
 * 毎クエリで SQLite から全ベクトルを読み直すと 51,345件で 2.2秒かかっていた。
 * 内積計算自体は数十msで済むので、コストの大半は行の取り出しと BLOB の復号。
 * プロセス内で一度だけ読み、以降は使い回す。
 *
 * 索引が更新されたら作り直す必要があるため、埋め込み件数が変わったら破棄する。
 */
const vectorCache = new WeakMap();

function loadVectorMatrix(db) {
  const cached = vectorCache.get(db);
  const count = db.prepare('SELECT COUNT(*) AS n FROM embeddings').get().n;
  if (cached && cached.count === count) return cached;

  const rows = db.prepare('SELECT chunk_id, vector FROM embeddings ORDER BY chunk_id').all();
  if (rows.length === 0) {
    const empty = { count: 0, ids: [], matrix: null, dimensions: 0 };
    vectorCache.set(db, empty);
    return empty;
  }

  const dimensions = fromBlob(rows[0].vector).length;
  const matrix = new Float32Array(rows.length * dimensions);
  const ids = new Int32Array(rows.length);

  for (let i = 0; i < rows.length; i++) {
    ids[i] = rows[i].chunk_id;
    matrix.set(fromBlob(rows[i].vector), i * dimensions);
  }

  const entry = { count, ids, matrix, dimensions };
  vectorCache.set(db, entry);
  return entry;
}

/**
 * ベクトル検索（全チャンク線形走査）。
 * 埋め込みが1件も無ければ空配列を返す（全文検索だけで動く）。
 */
export function vectorSearch(db, queryVector, options = {}) {
  const opts = { ...DEFAULT_SEARCH_OPTIONS, ...options };
  if (!queryVector) return [];

  const { ids, matrix, dimensions, count } = loadVectorMatrix(db);
  if (count === 0 || queryVector.length !== dimensions) return [];

  // 上位 candidateLimit 件だけ必要なので、全件のスコア配列は作らず
  // 最小値を保持しながら選抜する
  const top = [];
  let worst = -Infinity;

  for (let i = 0; i < ids.length; i++) {
    const offset = i * dimensions;
    let score = 0;
    for (let d = 0; d < dimensions; d++) score += queryVector[d] * matrix[offset + d];

    if (top.length < opts.candidateLimit) {
      top.push({ chunkId: ids[i], score });
      if (top.length === opts.candidateLimit) {
        top.sort((a, b) => a.score - b.score);
        worst = top[0].score;
      }
    } else if (score > worst) {
      top[0] = { chunkId: ids[i], score };
      top.sort((a, b) => a.score - b.score);
      worst = top[0].score;
    }
  }

  top.sort((a, b) => b.score - a.score);
  if (top.length === 0) return [];

  // 選ばれたチャンクだけ本体を取り出す（全件 JOIN しない）
  const filter = buildFilterSql(opts);
  const placeholders = top.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT c.id AS chunk_id, c.path, c.chunk_index, c.title, c.heading_path, c.text,
              c.start_line, c.end_line, c.content_hash,
              d.post_number, d.status, d.source, d.document_type, d.url,
              d.document_hash, d.indexed_at, d.canonical_path
         FROM chunks    c
         JOIN documents d ON d.path = c.path
        WHERE c.id IN (${placeholders})${filter.sql}`
    )
    .all(...top.map((t) => t.chunkId), ...filter.params);

  const byId = new Map(rows.map((row) => [row.chunk_id, row]));
  const results = [];
  for (const { chunkId, score } of top) {
    const row = byId.get(chunkId);
    if (row) results.push({ ...row, similarity: score });
  }
  return results;
}

/**
 * RRF で複数のランキングを統合する。
 * スコアの絶対値が比較できない手法同士でも順位だけで混ぜられる。
 */
export function fuseRrf(rankings, k = 60) {
  const scores = new Map();
  for (const ranking of rankings) {
    ranking.forEach((row, index) => {
      const key = row.chunk_id;
      const current = scores.get(key) || { row, score: 0, sources: [] };
      current.score += 1 / (k + index + 1);
      current.sources.push(ranking.method);
      scores.set(key, current);
    });
  }
  return [...scores.values()].sort((a, b) => b.score - a.score);
}

/** タイトル・識別子の完全一致と active 状態でブーストする */
export function applyBoosts(entries, query, options = {}) {
  const opts = { ...DEFAULT_SEARCH_OPTIONS, ...options };
  const normalizedQuery = String(query).trim().toLowerCase();
  const identifiers = identifierTerms(query).map((t) => t.toLowerCase());

  for (const entry of entries) {
    const row = entry.row;
    const title = String(row.title || '').toLowerCase();
    const text = String(row.text || '').toLowerCase();
    const heading = String(row.heading_path || '').toLowerCase();
    entry.boosts = [];

    if (title === normalizedQuery || heading.endsWith(normalizedQuery)) {
      entry.score += opts.titleBoost;
      entry.boosts.push('title_exact');
    } else if (normalizedQuery && title.includes(normalizedQuery)) {
      entry.score += opts.titleBoost / 2;
      entry.boosts.push('title_partial');
    }

    for (const identifier of identifiers) {
      if (text.includes(identifier) || title.includes(identifier)) {
        entry.score += opts.identifierBoost;
        entry.boosts.push(`identifier:${identifier}`);
        break;
      }
    }

    if (row.status === 'active') {
      entry.score += opts.activeBoost;
      entry.boosts.push('active');
    }
  }

  return entries.sort((a, b) => b.score - a.score);
}

/**
 * 重複を落とす。
 *   1. 同一内容のチャンク（content_hash）
 *   2. 同一記事の別パス（post_number。バッチ間でカテゴリが重なるため実体が複数ある）
 *   3. 1文書あたりのチャンク数上限
 */
export function deduplicate(entries, options = {}) {
  const opts = { ...DEFAULT_SEARCH_OPTIONS, ...options };
  const seenContent = new Set();
  const perDocument = new Map();
  const results = [];
  const duplicatePaths = new Map();

  for (const entry of entries) {
    const row = entry.row;
    // 同一記事は post_number で束ねる。無ければ代表パスで束ねる
    const documentKey = row.post_number ? `post:${row.post_number}` : `path:${row.canonical_path || row.path}`;

    if (seenContent.has(row.content_hash)) {
      addDuplicatePath(duplicatePaths, documentKey, row.path);
      continue;
    }

    const used = perDocument.get(documentKey) || 0;
    if (used >= opts.maxChunksPerDocument) {
      addDuplicatePath(duplicatePaths, documentKey, row.path);
      continue;
    }

    seenContent.add(row.content_hash);
    perDocument.set(documentKey, used + 1);
    entry.documentKey = documentKey;
    results.push(entry);
  }

  for (const entry of results) {
    const others = duplicatePaths.get(entry.documentKey);
    entry.otherPaths = others ? [...others].filter((p) => p !== entry.row.path) : [];
  }

  return results;
}

function addDuplicatePath(map, key, value) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}

/** 検索語の周辺を抜き出したスニペット */
export function makeSnippet(text, query, maxLength = 240) {
  const terms = extractQueryTerms(query);
  const lower = String(text).toLowerCase();

  let position = -1;
  for (const term of terms) {
    const found = lower.indexOf(term.toLowerCase());
    if (found >= 0 && (position === -1 || found < position)) position = found;
  }
  if (position === -1) position = 0;

  const start = Math.max(0, position - Math.floor(maxLength / 3));
  const snippet = String(text).slice(start, start + maxLength).replace(/\s+/g, ' ').trim();
  return (start > 0 ? '…' : '') + snippet + (start + maxLength < text.length ? '…' : '');
}

/**
 * 索引時の本文と現在のファイルを比べ、行番号が信用できるかを判定する。
 * ファイルが読めない場合も stale 扱いにする（信用できないことに変わりはない）。
 */
export function checkIndexStale(docsDir, relativePath, indexedHash) {
  try {
    const current = hashBody(fs.readFileSync(path.join(docsDir, relativePath), 'utf8'));
    return { indexStale: current !== indexedHash, currentHash: current };
  } catch {
    return { indexStale: true, currentHash: null };
  }
}

/**
 * 統合検索を実行する。
 *
 * @param {Object} input
 *   db, query, queryVector（任意）, docsDir, options
 * @returns {{results: Array, diagnostics: Object}}
 */
export function search({ db, query, queryVector = null, docsDir, options = {} }) {
  const opts = { ...DEFAULT_SEARCH_OPTIONS, ...options };
  const startedAt = process.hrtime.bigint();

  const keyword = keywordSearch(db, query, opts);
  keyword.method = 'keyword';

  // trigram が索引できない2文字語を LIKE で補う
  const shortTerm = shortTermSearch(db, query, opts);
  shortTerm.method = 'short_term';

  // 識別子だけのクエリは完全一致が答え。意味的近傍を混ぜると薄まるので使わない
  const identifierOnly = isPureIdentifierQuery(query);
  const vector = identifierOnly ? [] : vectorSearch(db, queryVector, opts);
  vector.method = 'vector';

  const rankings = [keyword];
  if (shortTerm.length > 0) rankings.push(shortTerm);
  if (vector.length > 0) rankings.push(vector);

  const fused = fuseRrf(rankings, opts.rrfK);
  const boosted = applyBoosts(fused, query, opts);
  const deduped = deduplicate(boosted, opts).slice(0, opts.limit);

  const results = deduped.map((entry) => {
    const row = entry.row;
    const stale = docsDir
      ? checkIndexStale(docsDir, row.path, row.document_hash)
      : { indexStale: null, currentHash: null };

    return {
      path: row.path,
      title: row.title,
      heading_path: row.heading_path,
      start_line: row.start_line,
      end_line: row.end_line,
      snippet: makeSnippet(row.text, query),
      url: row.url,
      status: row.status,
      source: row.source,
      document_type: row.document_type,
      post_number: row.post_number,
      document_hash: row.document_hash,
      indexed_at: row.indexed_at,
      index_stale: stale.indexStale,
      score: Number(entry.score.toFixed(6)),
      matched_by: [...new Set(entry.sources)],
      boosts: entry.boosts,
      other_paths: entry.otherPaths,
      chunk_id: row.chunk_id,
    };
  });

  return {
    results,
    diagnostics: {
      query,
      terms: extractQueryTerms(query),
      tokenizer: opts.tokenizer,
      keywordCandidates: keyword.length,
      shortTermCandidates: shortTerm.length,
      vectorCandidates: vector.length,
      identifierOnlyQuery: identifierOnly,
      vectorAvailable: vector.length > 0,
      elapsedMs: Number(Number(process.hrtime.bigint() - startedAt) / 1e6).toFixed(1),
    },
  };
}
