import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DOCS_DIR = path.join(__dirname, 'docs');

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

// キーワード検索
export function searchLocalDocuments(query, limit = 10, selectedFolders = []) {
  // この関数は同期的に動作するため、事前にスキャンしたドキュメントが必要
  // 実際の実装では、ドキュメントをキャッシュするか、非同期でスキャンする必要がある
  // ここでは簡易実装として、毎回スキャンする（パフォーマンスは劣るが動作する）
  return new Promise(async (resolve) => {
    try {
      let files = await scanDocuments(DOCS_DIR);
      
      // 選択されたフォルダでフィルタリング
      if (selectedFolders && selectedFolders.length > 0) {
        files = files.filter(file => {
          const relativePath = path.relative(DOCS_DIR, file.path).replace(/\\/g, '/');
          return selectedFolders.some(folder => {
            const folderPrefix = folder + '/';
            return relativePath.startsWith(folderPrefix);
          });
        });
      }
      
      const queryLower = query.toLowerCase();
      const queryWords = queryLower.split(/\s+/).filter(w => w.length > 0);

      const results = files.map(file => {
        const title = (file.metadata.title || path.basename(file.path, '.md')).toLowerCase();
        const body = file.body.toLowerCase();
        
        // タイトル完全一致チェック
        const titleMatch = title.includes(queryLower) ? 1 : 0;
        
        // キーワード出現回数をカウント
        let keywordMatches = 0;
        for (const word of queryWords) {
          const titleCount = (title.match(new RegExp(word, 'g')) || []).length;
          const bodyCount = (body.match(new RegExp(word, 'g')) || []).length;
          keywordMatches += titleCount * 2 + bodyCount; // タイトルは2倍の重み
        }

        // スコアリング: titleMatch * 10 + keywordMatches
        const score = titleMatch * 10 + keywordMatches;

        return {
          id: file.relativePath,
          path: file.relativePath,
          title: file.metadata.title || path.basename(file.path, '.md'),
          category: file.metadata.category || '',
          body: file.body,
          metadata: file.metadata,
          score,
        };
      });

      // スコアでソート
      results.sort((a, b) => b.score - a.score);

      // スコアが0の結果を除外
      const filteredResults = results.filter(r => r.score > 0);

      resolve(filteredResults.slice(0, limit));
    } catch (error) {
      console.error('Error in searchLocalDocuments:', error);
      resolve([]);
    }
  });
}

// 特定のドキュメントを取得
export async function getLocalDocument(relativePath) {
  try {
    const fullPath = path.join(DOCS_DIR, relativePath);
    const content = await fs.readFile(fullPath, 'utf-8');
    const { metadata, body } = parseFrontMatter(content);

    return {
      id: relativePath,
      path: relativePath,
      title: metadata.title || path.basename(fullPath, '.md'),
      category: metadata.category || '',
      body,
      metadata,
    };
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

// カテゴリリストを取得
export async function getCategories() {
  try {
    const files = await scanDocuments(DOCS_DIR);
    const categories = new Set();

    for (const file of files) {
      if (file.metadata.category) {
        const categoryParts = file.metadata.category.split('/');
        for (let i = 1; i <= categoryParts.length; i++) {
          categories.add(categoryParts.slice(0, i).join('/'));
        }
      }
    }

    return Array.from(categories).sort();
  } catch (error) {
    console.error('Error in getCategories:', error);
    return [];
  }
}

// ドキュメント統計情報を取得
export async function getDocStats() {
  try {
    const files = await scanDocuments(DOCS_DIR);
    const categories = await getCategories();

    return {
      totalDocuments: files.length,
      totalCategories: categories.length,
      categories: categories,
    };
  } catch (error) {
    console.error('Error in getDocStats:', error);
    return {
      totalDocuments: 0,
      totalCategories: 0,
      categories: [],
    };
  }
}

