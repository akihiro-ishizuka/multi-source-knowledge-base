import fs from 'fs/promises';
import { existsSync, mkdirSync, copyFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { OpenAI } from 'openai';
import dotenv from 'dotenv';
import Database from 'better-sqlite3';
import { searchLocalDocuments } from './local-docs-search.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const VECTOR_DB_PATH = path.join(__dirname, 'vector-db.json');
const DATA_DIR = path.join(__dirname, 'data');
const LEGACY_SQLITE_PATH = path.join(__dirname, 'vector-db.sqlite');
const SQLITE_DB_PATH = path.join(DATA_DIR, 'vector-db.sqlite');
const DOCS_DIR = path.join(__dirname, 'docs');
const MAX_TEXT_LENGTH = 16000; // 約4000トークン（8192トークン制限に対して安全マージンあり）
const BATCH_SIZE = 20; // 並列処理のバッチサイズ
const BATCH_DELAY = 100; // バッチ間の待機時間（ミリ秒）

if (!OPENAI_API_KEY) {
  throw new Error('OPENAI_API_KEY is not set in environment variables');
}

const openai = new OpenAI({ apiKey: OPENAI_API_KEY });

// SQLiteデータベース接続（シングルトン）
let dbInstance = null;

// SQLiteデータベースを初期化
function initVectorDB() {
  if (dbInstance) {
    return dbInstance;
  }

  mkdirSync(DATA_DIR, { recursive: true });
  if (!existsSync(SQLITE_DB_PATH) && existsSync(LEGACY_SQLITE_PATH)) {
    copyFileSync(LEGACY_SQLITE_PATH, SQLITE_DB_PATH);
  }

  dbInstance = new Database(SQLITE_DB_PATH);
  
  // スキーマ作成
  dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      title TEXT,
      category TEXT,
      embedding TEXT,
      metadata TEXT,
      indexed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_category ON documents(category);
    CREATE INDEX IF NOT EXISTS idx_indexed_at ON documents(indexed_at);
    
    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  return dbInstance;
}

// データベース接続を取得
export function getDB() {
  if (!dbInstance) {
    initVectorDB();
  }
  return dbInstance;
}

// ベクトルDBを読み込む（SQLite実装）
export function loadVectorDB(forceReload = false) {
  const db = getDB();
  
  try {
    // メタデータを取得
    const metaStmt = db.prepare('SELECT value FROM metadata WHERE key = ?');
    const lastUpdated = metaStmt.get('lastUpdated')?.value || null;
    const model = metaStmt.get('model')?.value || 'text-embedding-3-small';
    
    // 全ドキュメントを取得（必要に応じてフィルタリング可能）
    const stmt = db.prepare('SELECT id, title, category, embedding, metadata, indexed_at FROM documents');
    const rows = stmt.all();
    
    // ドキュメントをパース
    const documents = rows.map(row => ({
      id: row.id,
      title: row.title || '',
      category: row.category || '',
      embedding: JSON.parse(row.embedding || '[]'),
      metadata: JSON.parse(row.metadata || '{}'),
      indexed_at: row.indexed_at || null
    }));
    
    return {
      documents,
      lastUpdated,
      model
    };
  } catch (error) {
    console.error('❌ ベクトルDBの読み込みに失敗しました:', error.message);
    return { documents: [], lastUpdated: null, model: 'text-embedding-3-small' };
  }
}

// ベクトルDBを保存する（SQLite実装）
async function saveVectorDB(data) {
  const db = getDB();
  
  try {
    // トランザクション開始
    const transaction = db.transaction(() => {
      // メタデータを保存
      const metaStmt = db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)');
      if (data.lastUpdated) {
        metaStmt.run('lastUpdated', data.lastUpdated);
      }
      if (data.model) {
        metaStmt.run('model', data.model);
      }
      
      // ドキュメントを保存（INSERT OR REPLACE）
      const insertStmt = db.prepare(`
        INSERT OR REPLACE INTO documents (id, title, category, embedding, metadata, indexed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      
      for (const doc of data.documents) {
        // bodyフィールドを除外（既に除外されている可能性があるが、念のため）
        const { body, ...docWithoutBody } = doc;
        
        insertStmt.run(
          doc.id,
          doc.title || '',
          doc.category || '',
          JSON.stringify(doc.embedding || []),
          JSON.stringify(doc.metadata || {}),
          doc.indexed_at || new Date().toISOString()
        );
      }
    });
    
    transaction();
    
    return Promise.resolve();
  } catch (error) {
    console.error('❌ ベクトルDBの保存に失敗しました:', error.message);
    throw error;
  }
}

// 連続する空行を1つにまとめる
function collapseEmptyLines(text) {
  // 3つ以上の連続する改行を2つの改行（1空行）に置換
  return text.replace(/\n{3,}/g, '\n\n');
}

// テキストを安全な長さに切り詰める（改行位置で区切る）
function truncateText(text, maxLength) {
  if (text.length <= maxLength) {
    return text;
  }
  
  let truncated = text.substring(0, maxLength);
  const lastNewline = truncated.lastIndexOf('\n');
  
  // 最後の改行が90%以降にあれば、そこまでで切る
  if (lastNewline > maxLength * 0.9) {
    truncated = truncated.substring(0, lastNewline);
  }
  
  return truncated.trim();
}

// 埋め込みベクトルを生成
export async function getEmbedding(text) {
  if (!text || text.trim().length === 0) {
    throw new Error('Text is empty');
  }

  // 段階的に短縮して再試行
  const lengths = [MAX_TEXT_LENGTH, 8000, 4000, 2000];
  
  for (let i = 0; i < lengths.length; i++) {
    const maxLength = lengths[i];
    const truncatedText = truncateText(text, maxLength);
    
    try {
      const response = await openai.embeddings.create({
        model: 'text-embedding-3-small',
        input: truncatedText,
      });

      if (i > 0) {
        console.warn(`⚠️  テキストを${maxLength}文字に短縮して処理しました（元: ${text.length}文字）`);
      }
      
      return response.data[0].embedding;
    } catch (error) {
      // トークン数超過エラーの場合、次の短い長さで再試行
      if (error.status === 400 && error.message && error.message.includes('maximum context length')) {
        if (i < lengths.length - 1) {
          // 次の短い長さで再試行
          continue;
        } else {
          // 最後の試行でも失敗した場合
          console.error(`❌ テキストが長すぎて処理できませんでした: ${text.length}文字（最小長: ${lengths[lengths.length - 1]}文字でも失敗）`);
          throw new Error(`Text too long even after truncation: ${text.length} chars`);
        }
      }
      // その他のエラーはそのままスロー
      throw error;
    }
  }
  
  // ここには到達しないはず
  throw new Error('Unexpected error in getEmbedding');
}

// フロントマターをパース
function parseFrontMatter(content) {
  const frontMatterRegex = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;
  const match = content.match(frontMatterRegex);

  if (!match) {
    return { metadata: {}, body: content };
  }

  const metadataText = match[1];
  const body = match[2];

  const metadata = {};
  const lines = metadataText.split('\n');
  
  for (const line of lines) {
    const colonIndex = line.indexOf(':');
    if (colonIndex === -1) continue;

    const key = line.substring(0, colonIndex).trim();
    let value = line.substring(colonIndex + 1).trim();

    // クォートを削除
    if ((value.startsWith('"') && value.endsWith('"')) || 
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }

    // 配列のパース
    if (value.startsWith('[') && value.endsWith(']')) {
      value = value.slice(1, -1).split(',').map(v => v.trim().replace(/^["']|["']$/g, ''));
    }

    metadata[key] = value;
  }

  return { metadata, body };
}

// ファイルを再帰的にスキャン
async function scanDocuments(dir, baseDir = dir) {
  const documents = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relativePath = path.relative(baseDir, fullPath);

    if (entry.isDirectory()) {
      const subDocs = await scanDocuments(fullPath, baseDir);
      documents.push(...subDocs);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      try {
        const content = await fs.readFile(fullPath, 'utf-8');
        const { metadata, body } = parseFrontMatter(content);
        
        documents.push({
          path: fullPath,
          relativePath: relativePath.replace(/\\/g, '/'),
          metadata,
          body: body.trim(),
        });
      } catch (error) {
        console.error(`Error reading file ${fullPath}:`, error.message);
      }
    }
  }

  return documents;
}

// 全ドキュメントをインデックス化
export async function indexAllDocuments(forceReindex = false) {
  console.log('📚 ドキュメントのインデックス化を開始...');
  
  const db = getDB();
  const existingDocs = new Map();
  
  if (!forceReindex) {
    // SQLiteから既存ドキュメントを取得
    const stmt = db.prepare('SELECT id, indexed_at FROM documents');
    const rows = stmt.all();
    for (const row of rows) {
      existingDocs.set(row.id, { indexed_at: row.indexed_at });
    }
  }

  const files = await scanDocuments(DOCS_DIR);
  console.log(`📄 ${files.length}件のMarkdownファイルを発見`);

  const newDocuments = [];
  let processed = 0;
  let skipped = 0;
  let updated = 0;

  // まず、スキップ対象のファイルを分離
  const filesToProcess = [];
  for (const file of files) {
    const existingDoc = existingDocs.get(file.relativePath);
    
    // 既存のドキュメントで、ファイルが変更されていない場合はスキップ
    if (!forceReindex && existingDoc) {
      try {
        const stats = await fs.stat(file.path);
        const fileModified = stats.mtime.toISOString();
        
        if (existingDoc.indexed_at && existingDoc.indexed_at >= fileModified) {
          newDocuments.push(existingDoc);
          skipped++;
          // 100件ごとにスキップ状況を表示
          if (skipped % 100 === 0) {
            console.log(`⏭️  ${skipped}件スキップ済み（既にインデックス化済み）...`);
          }
          continue;
        }
      } catch (error) {
        // ファイルが存在しない場合は新規作成として扱う
      }
    }

    const bodyWithCollapsedLines = collapseEmptyLines(file.body.trim());
    const text = `${file.metadata.title || ''}\n${bodyWithCollapsedLines}`.trim();
    if (text.length === 0) {
      skipped++;
      continue;
    }

    filesToProcess.push(file);
  }

  console.log(`🚀 ${filesToProcess.length}件を並列処理します（バッチサイズ: ${BATCH_SIZE}）`);

  // バッチに分割して並列処理
  for (let i = 0; i < filesToProcess.length; i += BATCH_SIZE) {
    const batch = filesToProcess.slice(i, i + BATCH_SIZE);
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;
    const totalBatches = Math.ceil(filesToProcess.length / BATCH_SIZE);

    // バッチを並列処理
    const batchResults = await Promise.all(
      batch.map(async (file) => {
        try {
          const bodyWithCollapsedLines = collapseEmptyLines(file.body.trim());
          const text = `${file.metadata.title || ''}\n${bodyWithCollapsedLines}`.trim();
          const embedding = await getEmbedding(text);

          return {
            id: file.relativePath,
            title: file.metadata.title || path.basename(file.path, '.md'),
            category: file.metadata.category || '',
            embedding,
            // bodyフィールドは保存しない（メモリ節約のため、必要なら元ファイルから読み込む）
            metadata: file.metadata,
            indexed_at: new Date().toISOString(),
          };
        } catch (error) {
          console.error(`❌ エラー: ${file.relativePath}:`, error.message);
          return null;
        }
      })
    );

    // 成功した結果を追加
    const successfulResults = batchResults.filter(r => r !== null);
    newDocuments.push(...successfulResults);
    processed += successfulResults.length;
    updated += successfulResults.length;

    // 進捗表示
    console.log(`📊 バッチ ${batchNum}/${totalBatches} 完了: ${processed}/${filesToProcess.length}件処理済み`);

    // 5000件ごとに中間保存（データ損失を防ぐ、頻度を下げてメモリ使用量を削減）
    // newDocuments.lengthで判断（スキップされたファイルも含む）
    const lastSavedCount = Math.floor((newDocuments.length - successfulResults.length) / 5000) * 5000;
    const currentCount = Math.floor(newDocuments.length / 5000) * 5000;
    if (currentCount > lastSavedCount || i + BATCH_SIZE >= filesToProcess.length) {
      try {
        const tempVectorDB = {
          documents: newDocuments,
          lastUpdated: new Date().toISOString(),
          model: 'text-embedding-3-small',
        };
        
        await saveVectorDB(tempVectorDB);
        console.log(`💾 中間保存完了: ${newDocuments.length}件（処理済み: ${processed}件、スキップ: ${skipped}件）、合計${tempVectorDB.documents.length}件`);
      } catch (error) {
        if (error.message && error.message.includes('too large')) {
          console.warn(`⚠️  中間保存をスキップしました（データが大きすぎます）。最終保存時に保存されます。`);
        } else {
          console.error(`❌ 中間保存エラー:`, error.message);
        }
      }
    }

    // バッチ間の待機（レート制限対策）
    if (i + BATCH_SIZE < filesToProcess.length) {
      await new Promise(resolve => setTimeout(resolve, BATCH_DELAY));
    }
  }

  const vectorDB = {
    documents: newDocuments,
    lastUpdated: new Date().toISOString(),
    model: 'text-embedding-3-small',
  };

  await saveVectorDB(vectorDB);

  console.log(`✅ インデックス化完了:`);
  console.log(`   - 新規/更新: ${updated}件`);
  console.log(`   - スキップ: ${skipped}件`);
  console.log(`   - 合計: ${newDocuments.length}件`);

  return vectorDB;
}

// コサイン類似度を計算
function cosineSimilarity(vecA, vecB) {
  if (vecA.length !== vecB.length) {
    throw new Error('Vectors must have the same length');
  }

  const dotProduct = vecA.reduce((sum, a, i) => sum + a * vecB[i], 0);
  const magnitudeA = Math.sqrt(vecA.reduce((sum, a) => sum + a * a, 0));
  const magnitudeB = Math.sqrt(vecB.reduce((sum, b) => sum + b * b, 0));

  if (magnitudeA === 0 || magnitudeB === 0) {
    return 0;
  }

  return dotProduct / (magnitudeA * magnitudeB);
}

// ベクトル検索（SQLite実装）
export async function vectorSearch(query, topK = 5, selectedFolders = [], bodyLimit = null) {
  const db = getDB();
  
  // フォルダフィルタリング用のWHERE句を構築
  let whereClause = '';
  const params = [];
  
  if (selectedFolders && selectedFolders.length > 0) {
    const conditions = selectedFolders.map(folder => {
      params.push(folder + '/%');
      return 'id LIKE ?';
    });
    whereClause = 'WHERE ' + conditions.join(' OR ');
  }
  
  // ドキュメントを取得
  const stmt = db.prepare(`SELECT id, title, category, embedding, metadata, indexed_at FROM documents ${whereClause}`);
  const rows = whereClause ? stmt.all(...params) : stmt.all();
  
  if (rows.length === 0) {
    return [];
  }
  
  // ドキュメントをパース
  const documents = rows.map(row => ({
    id: row.id,
    title: row.title || '',
    category: row.category || '',
    embedding: JSON.parse(row.embedding || '[]'),
    metadata: JSON.parse(row.metadata || '{}'),
    indexed_at: row.indexed_at || null
  }));
  
  const queryEmbedding = await getEmbedding(query);
  
  const results = documents.map(doc => {
    const similarity = cosineSimilarity(queryEmbedding, doc.embedding);
    return {
      ...doc,
      similarity,
      score: similarity * 100, // パーセンテージに変換
    };
  });
  
  // 類似度でソート
  results.sort((a, b) => b.similarity - a.similarity);
  
  // 本文を読み込む件数を決定（bodyLimitが指定されていない場合はtopKを使用）
  const bodyReadLimit = bodyLimit !== null ? bodyLimit : topK;
  
  // 上位bodyReadLimit件の本文をファイルから読み込む
  const topResults = results.slice(0, bodyReadLimit);
  const resultsWithBody = await Promise.all(
    topResults.map(async (result) => {
      try {
        const fullPath = path.join(DOCS_DIR, result.id);
        const content = await fs.readFile(fullPath, 'utf-8');
        const { metadata, body } = parseFrontMatter(content);
        const bodyText = collapseEmptyLines(body.trim());
        
        // デバッグログ（必要に応じて有効化）
        // console.log(`📄 ファイル読み込み成功: ${result.id}, 本文の長さ: ${bodyText.length}文字`);
        
        return {
          ...result,
          body: bodyText,
          metadata: { ...result.metadata, ...metadata }, // ファイルから読み込んだメタデータで更新
        };
      } catch (error) {
        // ファイルが読み込めない場合はbodyなしで返す
        console.warn(`⚠️  ファイル読み込みエラー (${result.id}):`, error.message);
        return {
          ...result,
          body: '',
        };
      }
    })
  );
  
  // 本文を読み込んだ結果と、読み込んでいない結果を結合
  const resultsWithoutBody = results.slice(bodyReadLimit).map(result => ({
    ...result,
    body: '', // 本文は読み込まない
  }));
  
  // 最終的にtopK件を返す（本文が読み込まれているもの優先）
  return [...resultsWithBody, ...resultsWithoutBody].slice(0, topK);
}

// ハイブリッド検索（ベクトル70% + キーワード3%）
export async function hybridSearch(query, topK = 5, selectedFolders = []) {
  // ベクトル検索（topK * 2件取得し、その全ての本文を読み込む）
  const vectorResults = await vectorSearch(query, topK * 2, selectedFolders, topK * 2);
  
  // キーワード検索
  const keywordResults = await searchLocalDocuments(query, topK * 2, selectedFolders);

  // キーワード結果をマップに変換（スコアを正規化、bodyも含める）
  const keywordMap = new Map();
  const keywordBodyMap = new Map(); // bodyを保存
  const maxKeywordScore = keywordResults.length > 0 
    ? Math.max(...keywordResults.map(r => r.score || 0))
    : 1;

  for (const result of keywordResults) {
    const normalizedScore = maxKeywordScore > 0 
      ? (result.score || 0) / maxKeywordScore 
      : 0;
    const resultId = result.id || result.path;
    keywordMap.set(resultId, normalizedScore);
    // bodyが存在する場合は保存
    if (result.body) {
      keywordBodyMap.set(resultId, result.body);
    }
  }

  // ハイブリッドスコアを計算
  const hybridResults = vectorResults.map(result => {
    const keywordScore = keywordMap.get(result.id) || 0;
    const hybridScore = (result.similarity * 0.7) + (keywordScore * 0.03);
    
    // bodyが存在しない場合、キーワード検索結果から取得を試みる
    let body = result.body || '';
    if (!body && keywordBodyMap.has(result.id)) {
      body = keywordBodyMap.get(result.id);
    }
    
    return {
      ...result,
      body: body, // bodyを確実に含める
      keywordScore,
      hybridScore,
      score: hybridScore * 100,
    };
  });

  // ハイブリッドスコアでソート
  hybridResults.sort((a, b) => b.hybridScore - a.hybridScore);

  return hybridResults.slice(0, topK);
}

// 類似ドキュメントを検索（SQLite実装）
export async function findSimilarDocuments(documentPath, topK = 5) {
  const db = getDB();
  
  // 対象ドキュメントを取得
  const targetStmt = db.prepare('SELECT id, title, category, embedding, metadata, indexed_at FROM documents WHERE id = ?');
  const targetRow = targetStmt.get(documentPath);
  
  if (!targetRow) {
    return [];
  }
  
  const targetDoc = {
    id: targetRow.id,
    title: targetRow.title || '',
    category: targetRow.category || '',
    embedding: JSON.parse(targetRow.embedding || '[]'),
    metadata: JSON.parse(targetRow.metadata || '{}'),
    indexed_at: targetRow.indexed_at || null
  };
  
  // 他の全ドキュメントを取得
  const stmt = db.prepare('SELECT id, title, category, embedding, metadata, indexed_at FROM documents WHERE id != ?');
  const rows = stmt.all(documentPath);
  
  const results = rows.map(row => {
    const doc = {
      id: row.id,
      title: row.title || '',
      category: row.category || '',
      embedding: JSON.parse(row.embedding || '[]'),
      metadata: JSON.parse(row.metadata || '{}'),
      indexed_at: row.indexed_at || null
    };
    
    const similarity = cosineSimilarity(targetDoc.embedding, doc.embedding);
    return {
      ...doc,
      similarity,
      score: similarity * 100,
    };
  });
  
  results.sort((a, b) => b.similarity - a.similarity);
  
  return results.slice(0, topK);
}

// 指定フォルダ内のドキュメントのみをインデックス化
export async function indexDocumentsInFolder(folderPath, forceReindex = false) {
  console.log(`📚 フォルダのインデックス化を開始: ${folderPath}`);
  
  // folderPathはフォルダ名のみ、または相対パス（docs/...）
  // 絶対パスの場合はそのまま、それ以外はDOCS_DIRと結合
  let fullFolderPath;
  if (path.isAbsolute(folderPath)) {
    fullFolderPath = folderPath;
  } else if (folderPath.startsWith('docs/') || folderPath.startsWith('docs\\')) {
    // docs/で始まる場合は、DOCS_DIRと結合（docs部分を除去）
    const relativePath = folderPath.replace(/^docs[\/\\]/, '');
    fullFolderPath = path.join(DOCS_DIR, relativePath);
  } else {
    // フォルダ名のみの場合は、DOCS_DIRと結合
    fullFolderPath = path.join(DOCS_DIR, folderPath);
  }
  
  // フォルダが存在するか確認
  try {
    const stats = await fs.stat(fullFolderPath);
    if (!stats.isDirectory()) {
      throw new Error(`${folderPath} is not a directory`);
    }
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`Folder not found: ${fullFolderPath} (original: ${folderPath})`);
    }
    throw error;
  }

  const db = getDB();
  const existingDocs = new Map();
  
  if (!forceReindex) {
    // SQLiteから既存ドキュメントを取得（このフォルダに属するもののみ）
    const folderName = folderPath.replace(/^docs[\/\\]/, '').replace(/\\/g, '/');
    const folderPrefix = folderName + '/';
    const stmt = db.prepare('SELECT id, indexed_at FROM documents WHERE id LIKE ? OR id = ?');
    const rows = stmt.all(folderPrefix + '%', folderName);
    for (const row of rows) {
      existingDocs.set(row.id, { indexed_at: row.indexed_at });
    }
  }

  const files = await scanDocuments(fullFolderPath, fullFolderPath);
  console.log(`📄 ${files.length}件のMarkdownファイルを発見`);

  const newDocuments = [];
  let processed = 0;
  let skipped = 0;
  let updated = 0;

  // まず、スキップ対象のファイルを分離
  const filesToProcess = [];
  for (const file of files) {
    const relativePath = path.relative(DOCS_DIR, file.path).replace(/\\/g, '/');
    const existingDoc = existingDocs.get(relativePath);
    
    // 既存のドキュメントで、ファイルが変更されていない場合はスキップ
    if (!forceReindex && existingDoc) {
      try {
        const stats = await fs.stat(file.path);
        const fileModified = stats.mtime.toISOString();
        
        if (existingDoc.indexed_at && existingDoc.indexed_at >= fileModified) {
          newDocuments.push(existingDoc);
          skipped++;
          // 100件ごとにスキップ状況を表示
          if (skipped % 100 === 0) {
            console.log(`⏭️  ${skipped}件スキップ済み（既にインデックス化済み）...`);
          }
          continue;
        }
      } catch (error) {
        // ファイルが存在しない場合は新規作成として扱う
      }
    }

    const bodyWithCollapsedLines = collapseEmptyLines(file.body.trim());
    const text = `${file.metadata.title || ''}\n${bodyWithCollapsedLines}`.trim();
    if (text.length === 0) {
      skipped++;
      continue;
    }

    filesToProcess.push({ file, relativePath });
  }

  // スキップされたファイルが多い場合、最初に中間保存
  if (newDocuments.length >= 5000) {
    try {
      // SQLiteに直接保存（既存データは保持される）
      const insertStmt = db.prepare(`
        INSERT OR REPLACE INTO documents (id, title, category, embedding, metadata, indexed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      
      const transaction = db.transaction(() => {
        for (const doc of newDocuments) {
          insertStmt.run(
            doc.id,
            doc.title || '',
            doc.category || '',
            JSON.stringify(doc.embedding || []),
            JSON.stringify(doc.metadata || {}),
            doc.indexed_at || new Date().toISOString()
          );
        }
      });
      
      transaction();
      console.log(`💾 初期中間保存完了: ${newDocuments.length}件（スキップ: ${skipped}件）`);
    } catch (error) {
      console.error(`❌ 初期中間保存エラー:`, error.message);
    }
  }

  console.log(`🚀 ${filesToProcess.length}件を並列処理します（バッチサイズ: ${BATCH_SIZE}）`);

  // バッチに分割して並列処理
  for (let i = 0; i < filesToProcess.length; i += BATCH_SIZE) {
    const batch = filesToProcess.slice(i, i + BATCH_SIZE);
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;
    const totalBatches = Math.ceil(filesToProcess.length / BATCH_SIZE);

    // バッチを並列処理
    const batchResults = await Promise.all(
      batch.map(async ({ file, relativePath }) => {
        try {
          const bodyWithCollapsedLines = collapseEmptyLines(file.body.trim());
          const text = `${file.metadata.title || ''}\n${bodyWithCollapsedLines}`.trim();
          const embedding = await getEmbedding(text);

          return {
            id: relativePath,
            title: file.metadata.title || path.basename(file.path, '.md'),
            category: file.metadata.category || '',
            embedding,
            // bodyフィールドは保存しない（メモリ節約のため、必要なら元ファイルから読み込む）
            metadata: file.metadata,
            indexed_at: new Date().toISOString(),
          };
        } catch (error) {
          console.error(`❌ エラー: ${relativePath}:`, error.message);
          return null;
        }
      })
    );

    // 成功した結果を追加
    const successfulResults = batchResults.filter(r => r !== null);
    newDocuments.push(...successfulResults);
    processed += successfulResults.length;
    updated += successfulResults.length;

    // 進捗表示
    console.log(`📊 バッチ ${batchNum}/${totalBatches} 完了: ${processed}/${filesToProcess.length}件処理済み`);

    // 5000件ごとに中間保存（データ損失を防ぐ、頻度を下げてメモリ使用量を削減）
    // newDocuments.lengthで判断（スキップされたファイルも含む）
    const lastSavedCount = Math.floor((newDocuments.length - successfulResults.length) / 5000) * 5000;
    const currentCount = Math.floor(newDocuments.length / 5000) * 5000;
    if (currentCount > lastSavedCount || i + BATCH_SIZE >= filesToProcess.length) {
      try {
        // SQLiteに直接保存（既存データは保持される）
        const insertStmt = db.prepare(`
          INSERT OR REPLACE INTO documents (id, title, category, embedding, metadata, indexed_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        
        const transaction = db.transaction(() => {
          for (const doc of newDocuments) {
            insertStmt.run(
              doc.id,
              doc.title || '',
              doc.category || '',
              JSON.stringify(doc.embedding || []),
              JSON.stringify(doc.metadata || {}),
              doc.indexed_at || new Date().toISOString()
            );
          }
        });
        
        transaction();
        console.log(`💾 中間保存完了: ${newDocuments.length}件（処理済み: ${processed}件、スキップ: ${skipped}件）`);
      } catch (error) {
        console.error(`❌ 中間保存エラー:`, error.message);
      }
    }

    // バッチ間の待機（レート制限対策）
    if (i + BATCH_SIZE < filesToProcess.length) {
      await new Promise(resolve => setTimeout(resolve, BATCH_DELAY));
    }
  }

  // SQLiteに直接保存（既存データは保持される）
  const insertStmt = db.prepare(`
    INSERT OR REPLACE INTO documents (id, title, category, embedding, metadata, indexed_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  
  const transaction = db.transaction(() => {
    for (const doc of newDocuments) {
      insertStmt.run(
        doc.id,
        doc.title || '',
        doc.category || '',
        JSON.stringify(doc.embedding || []),
        JSON.stringify(doc.metadata || {}),
        doc.indexed_at || new Date().toISOString()
      );
    }
    
    // メタデータを更新
    const metaStmt = db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)');
    metaStmt.run('lastUpdated', new Date().toISOString());
    metaStmt.run('model', 'text-embedding-3-small');
  });
  
  transaction();
  
  const vectorDB = {
    documents: newDocuments,
    lastUpdated: new Date().toISOString(),
    model: 'text-embedding-3-small',
    updatedCount: updated,
    skippedCount: skipped,
  };

  console.log(`✅ フォルダのインデックス化完了:`);
  console.log(`   - 新規/更新: ${updated}件`);
  console.log(`   - スキップ: ${skipped}件`);
  console.log(`   - 合計: ${newDocuments.length}件`);

  return vectorDB;
}

// ベクトルDBから指定フォルダのエントリを削除（SQLite実装）
export function removeFolderFromVectorDB(folderPath) {
  const db = getDB();
  
  // folderPathからフォルダ名を抽出（docs/...の形式の場合は除去）
  const folderName = folderPath.replace(/^docs[\/\\]/, '').replace(/\\/g, '/');
  const folderPrefix = folderName + '/';
  
  // 削除前の件数を取得
  const beforeStmt = db.prepare('SELECT COUNT(*) as count FROM documents WHERE id LIKE ? OR id = ?');
  const beforeCount = beforeStmt.get(folderPrefix + '%', folderName)?.count || 0;
  
  // 削除実行
  const deleteStmt = db.prepare('DELETE FROM documents WHERE id LIKE ? OR id = ?');
  const result = deleteStmt.run(folderPrefix + '%', folderName);
  
  const removedCount = result.changes;
  
  if (removedCount > 0) {
    // メタデータを更新
    const metaStmt = db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)');
    metaStmt.run('lastUpdated', new Date().toISOString());
    
    console.log(`🗑️ ベクトルDBから ${removedCount}件のエントリを削除しました`);
  }
  
  return removedCount;
}

