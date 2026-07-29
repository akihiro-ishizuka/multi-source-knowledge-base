/**
 * チャンクの埋め込み生成と保存
 *
 * Issue #2 Stage 3。以下を明示・記録する:
 *   - 保存形式: Float32 のリトルエンディアン BLOB（JSON文字列より小さく、読み出しも速い）
 *   - 類似度計算: 事前に L2 正規化して保存し、検索時は内積のみで済ませる
 *   - 再埋め込み条件: モデル / 次元 / 入力テキストのいずれかが変われば作り直す
 */

import crypto from 'crypto';

/**
 * 埋め込みモデルの定義。
 *
 * local はローカル CPU で動き課金が発生しない。openai は API 課金がある。
 * e5 系は文書と質問で接頭辞を変える必要があるため、モデルごとに持たせる。
 */
export const EMBEDDING_MODELS = {
  // e5 系はモデルの入力窓が 512 トークン。日本語はほぼ1文字1トークンなので
  // それ以上渡してもモデル側で切り捨てられ、処理時間だけが伸びる。
  // 実測: 2000文字 7.2件/秒 → 512文字 17.2件/秒（全件 120分 → 50分）
  'Xenova/multilingual-e5-small': {
    provider: 'local',
    dimensions: 384,
    passagePrefix: 'passage: ',
    queryPrefix: 'query: ',
    maxInputChars: 512,
  },
  'Xenova/multilingual-e5-base': {
    provider: 'local',
    dimensions: 768,
    passagePrefix: 'passage: ',
    queryPrefix: 'query: ',
    maxInputChars: 512,
  },
  'text-embedding-3-small': {
    provider: 'openai',
    dimensions: 1536,
    passagePrefix: '',
    queryPrefix: '',
    maxInputChars: 16000,
  },
  'text-embedding-3-large': {
    provider: 'openai',
    dimensions: 3072,
    passagePrefix: '',
    queryPrefix: '',
    maxInputChars: 16000,
  },
};

/**
 * 既定の埋め込みモデル。
 * 課金を伴わないローカルモデルを既定にする（OpenAI を使う場合は明示指定する）。
 */
export const DEFAULT_EMBEDDING_MODEL =
  process.env.KB_EMBEDDING_MODEL || 'Xenova/multilingual-e5-small';

export function modelConfig(model) {
  return (
    EMBEDDING_MODELS[model] || {
      provider: model.startsWith('text-embedding-') ? 'openai' : 'local',
      dimensions: null,
      passagePrefix: '',
      queryPrefix: '',
      maxInputChars: 2000,
    }
  );
}

/** 埋め込みに与える入力テキストを作る（見出し文脈を含めて意味を補強する） */
export function embeddingInput(chunk, model = DEFAULT_EMBEDDING_MODEL) {
  const config = modelConfig(model);
  const parts = [];
  if (chunk.title) parts.push(chunk.title);
  if (chunk.heading_path) parts.push(chunk.heading_path);
  parts.push(chunk.text);
  const body = parts.join('\n').slice(0, config.maxInputChars);
  return config.passagePrefix + body;
}

/** 検索クエリ側の入力を作る（e5 系は文書と接頭辞が異なる） */
export function queryInput(query, model = DEFAULT_EMBEDDING_MODEL) {
  const config = modelConfig(model);
  return config.queryPrefix + String(query).slice(0, config.maxInputChars);
}

/** 再埋め込みの要否を決めるためのハッシュ（モデルが変われば作り直す） */
export function embeddingInputHash(chunk, model) {
  return crypto.createHash('sha256').update(`${model}\n${embeddingInput(chunk, model)}`, 'utf8').digest('hex');
}

/**
 * 埋め込みを作る関数を用意する。
 *
 * local: transformers.js で CPU 推論する。課金は発生しない。
 *        初回はモデル（約100MB）を取得するため時間がかかる。
 * openai: API を呼ぶ。課金が発生する。
 *
 * @returns {(texts: string[]) => Promise<number[][]>}
 */
export async function createEmbedder(model = DEFAULT_EMBEDDING_MODEL) {
  const config = modelConfig(model);

  if (config.provider === 'local') {
    const { pipeline } = await import('@huggingface/transformers');
    const extractor = await pipeline('feature-extraction', model, { dtype: 'q8' });

    return async (texts) => {
      const output = await extractor(texts, { pooling: 'mean', normalize: true });
      const [count, dimensions] = output.dims;
      const vectors = [];
      for (let i = 0; i < count; i++) {
        vectors.push(Array.from(output.data.slice(i * dimensions, (i + 1) * dimensions)));
      }
      return vectors;
    };
  }

  if (!process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY が設定されていません');
  }
  const { OpenAI } = await import('openai');
  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

  return async (texts) => {
    const response = await openai.embeddings.create({ model, input: texts });
    return response.data.map((d) => d.embedding);
  };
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
    pending.push({ id: row.id, input: embeddingInput(row, model), inputHash });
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
