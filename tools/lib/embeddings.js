/**
 * チャンクの埋め込み生成と保存
 *
 * Issue #2 Stage 3。以下を明示・記録する:
 *   - 保存形式: Float32 のリトルエンディアン BLOB（JSON文字列より小さく、読み出しも速い）
 *   - 類似度計算: 事前に L2 正規化して保存し、検索時は内積のみで済ませる
 *   - 再埋め込み条件: モデル / 次元 / 入力テキストのいずれかが変われば作り直す
 */

import crypto from 'crypto';

/** 既定の埋め込みモデル。設定で変えられるよう固定しない */
export const DEFAULT_EMBEDDING_MODEL = process.env.KB_EMBEDDING_MODEL || 'text-embedding-3-small';

/** 埋め込みに与える入力テキストを作る（見出し文脈を含めて意味を補強する） */
export function embeddingInput(chunk) {
  const parts = [];
  if (chunk.title) parts.push(chunk.title);
  if (chunk.heading_path) parts.push(chunk.heading_path);
  parts.push(chunk.text);
  return parts.join('\n');
}

/** 再埋め込みの要否を決めるためのハッシュ */
export function embeddingInputHash(chunk, model) {
  return crypto.createHash('sha256').update(`${model}\n${embeddingInput(chunk)}`, 'utf8').digest('hex');
}

/** ベクトルを L2 正規化する（検索時の類似度計算を内積だけにするため） */
export function normalize(vector) {
  let sum = 0;
  for (const v of vector) sum += v * v;
  const norm = Math.sqrt(sum);
  if (norm === 0) return Float32Array.from(vector);
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = vector[i] / norm;
  return out;
}

/** Float32Array → BLOB */
export function toBlob(vector) {
  const f32 = vector instanceof Float32Array ? vector : Float32Array.from(vector);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

/** BLOB → Float32Array */
export function fromBlob(blob) {
  // Buffer の byteOffset が 4 の倍数とは限らないためコピーしてから読む
  const copy = Buffer.from(blob);
  return new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4);
}

/** 正規化済みベクトル同士のコサイン類似度（＝内積） */
export function dot(a, b) {
  if (a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

/**
 * 埋め込みがまだ無い / 入力が変わったチャンクを選ぶ。
 * @returns {Array<{id, input, inputHash}>}
 */
export function selectChunksToEmbed(db, model, limit) {
  const rows = db
    .prepare(
      `SELECT c.id, c.title, c.heading_path, c.text,
              e.input_hash AS existing_hash, e.model AS existing_model
         FROM chunks c
         LEFT JOIN embeddings e ON e.chunk_id = c.id
        ORDER BY c.id`
    )
    .all();

  const pending = [];
  for (const row of rows) {
    const inputHash = embeddingInputHash(row, model);
    if (row.existing_hash === inputHash && row.existing_model === model) continue;
    pending.push({ id: row.id, input: embeddingInput(row), inputHash });
    if (Number.isFinite(limit) && limit > 0 && pending.length >= limit) break;
  }
  return pending;
}

/** 埋め込みを保存する */
export function saveEmbeddings(db, items, model) {
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO embeddings (chunk_id, vector, model, dimensions, input_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  const now = new Date().toISOString();
  const tx = db.transaction((rows) => {
    for (const row of rows) {
      const normalized = normalize(row.vector);
      stmt.run(row.id, toBlob(normalized), model, normalized.length, row.inputHash, now);
    }
  });
  tx(items);
}

/**
 * 全チャンクのベクトルを読み込む（線形走査用）。
 * 数万件までは Node 側の総当たりで十分に速い。足りなければ別方式を検討する。
 */
export function loadVectors(db, { pathFilter } = {}) {
  const sql = pathFilter
    ? `SELECT e.chunk_id, e.vector, c.path FROM embeddings e JOIN chunks c ON c.id = e.chunk_id WHERE c.path LIKE ?`
    : `SELECT e.chunk_id, e.vector FROM embeddings e`;
  const rows = pathFilter ? db.prepare(sql).all(pathFilter) : db.prepare(sql).all();
  return rows.map((row) => ({ chunkId: row.chunk_id, vector: fromBlob(row.vector) }));
}
