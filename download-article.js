#!/usr/bin/env node

import fetch from 'node-fetch';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import dotenv from 'dotenv';

import { parseFrontmatter, hashBody, sha256 } from './tools/lib/frontmatter.js';
import { classifyDocument } from './tools/lib/metadata-schema.js';
import { docsRelativePath, recordDocument } from './tools/lib/doc-record.js';

// .envファイルを読み込む
dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DOCS_DIR = path.join(__dirname, 'docs');

// 設定
const ESA_TEAM_NAME = process.env.ESA_TEAM_NAME || '';
const ESA_ACCESS_TOKEN = process.env.ESA_ACCESS_TOKEN || '';
const ESA_API_BASE = `https://api.esa.io/v1/teams/${ESA_TEAM_NAME}`;

// ヘルパー関数: ファイル名を安全にする
export function sanitizeFileName(name) {
  if (!name) return 'untitled';
  
  // Windowsの予約ファイル名（拡張子なし）
  const windowsReservedNames = [
    'CON', 'PRN', 'AUX', 'NUL',
    'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
    'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'
  ];
  
  // 特殊文字をサニタイズ
  let sanitized = name
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  
  // 空文字列になった場合はデフォルト名を返す
  if (!sanitized) return 'untitled';
  
  // Windows予約ファイル名のチェック（大文字小文字無視）
  const upperName = sanitized.toUpperCase();
  const isReserved = windowsReservedNames.some(reserved => {
    // 完全一致または拡張子付き（例: "CON.txt" → "CON"）
    return upperName === reserved || upperName.startsWith(reserved + '.');
  });
  
  // 予約名の場合はプレフィックスを追加
  if (isReserved) {
    sanitized = 'file-' + sanitized;
  }
  
  // ファイル名長制限（255バイト、UTF-8エンコーディングを考慮）
  const maxBytes = 255;
  const encoder = new TextEncoder();
  const bytes = encoder.encode(sanitized);
  
  if (bytes.length > maxBytes) {
    // バイト長を考慮して切り詰め
    let truncated = '';
    let truncatedBytes = 0;
    const suffix = '...';
    const suffixBytes = encoder.encode(suffix).length;
    const maxContentBytes = maxBytes - suffixBytes;
    
    for (const char of sanitized) {
      const charBytes = encoder.encode(char).length;
      if (truncatedBytes + charBytes > maxContentBytes) {
        break;
      }
      truncated += char;
      truncatedBytes += charBytes;
    }
    
    sanitized = truncated + suffix;
  }
  
  return sanitized;
}

// ヘルパー関数: カテゴリパスを安全なディレクトリ名に変換
export function sanitizeCategoryPath(categoryPath) {
  if (!categoryPath) return '';
  
  return categoryPath
    .split('/')
    .filter(part => part.trim() !== '')
    .map(part => sanitizeFileName(part))
    .join('/');
}

// ヘルパー関数: フロントマターを生成
//
// metadata には統一スキーマの4キー（source / managed_by / document_type / status）を渡す。
// 既存キーの並びと表記は従来のまま維持し、4キーは末尾に追記する
// （既にダウンロード済みの約3,400件で差分が末尾追記だけに収まるようにするため）。
export function generateFrontMatter(post, metadata = {}) {
  const frontMatter = {
    title: post.name || 'Untitled',
    date: post.created_at ? new Date(post.created_at).toISOString().split('T')[0] : '',
    updated_at: post.updated_at ? new Date(post.updated_at).toISOString().split('T')[0] : '',
    author: post.created_by?.screen_name || '',
    updated_by: post.updated_by?.screen_name || '',
    category: post.category || '',
    tags: post.tags || [],
    post_number: post.number || null,
    url: post.url || '',
    ...metadata
  };

  let yaml = '---\n';
  for (const [key, value] of Object.entries(frontMatter)) {
    if (value !== null && value !== undefined && value !== '') {
      if (Array.isArray(value)) {
        yaml += `${key}: [${value.map(v => `"${v}"`).join(', ')}]\n`;
      } else if (typeof value === 'string') {
        yaml += `${key}: ${METADATA_KEYS.has(key) ? value : `"${value.replace(/"/g, '\\"')}"`}\n`;
      } else {
        yaml += `${key}: ${value}\n`;
      }
    }
  }
  yaml += '---\n\n';
  return yaml;
}

// 統一スキーマの列挙値はクォートしない（Issue #2 の記法に合わせる）
const METADATA_KEYS = new Set(['source', 'managed_by', 'document_type', 'status']);

/**
 * 既存ファイルから「人間が決めた値」を引き継ぐ。
 *
 * esa 同期は本文を全上書きするが、業務状態（status）と文書種類（document_type）は
 * 人間の判断で設定される（設計原則1「業務状態と同期状態を分離する」）。
 * 再ダウンロードのたびに推定値へ戻してしまわないよう、既存値があればそれを優先する。
 */
async function readHumanManagedMetadata(filePath) {
  try {
    const existing = await fs.readFile(filePath, 'utf-8');
    const { data } = parseFrontmatter(existing);
    const preserved = {};
    if (typeof data.status === 'string' && data.status) preserved.status = data.status;
    if (typeof data.document_type === 'string' && data.document_type) preserved.document_type = data.document_type;
    return preserved;
  } catch {
    return {}; // 新規ファイル
  }
}

// 記事を取得
async function getPost(postNumber) {
  const url = `${ESA_API_BASE}/posts/${postNumber}`;
  const response = await fetch(url, {
    headers: {
      'Authorization': `Bearer ${ESA_ACCESS_TOKEN}`,
      'Content-Type': 'application/json'
    }
  });

  if (!response.ok) {
    throw new Error(`記事の取得に失敗しました: ${response.status} ${response.statusText}`);
  }

  return await response.json();
}

// 記事を検索（ページネーション対応）
async function searchPosts(query = '', options = {}) {
  const allPosts = [];
  let page = 1;
  let hasMore = true;
  const perPage = options.per_page || 100;

  while (hasMore) {
    const params = new URLSearchParams({
      q: query,
      per_page: perPage,
      page: page,
      ...options
    });

    const url = `${ESA_API_BASE}/posts?${params.toString()}`;
    const response = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${ESA_ACCESS_TOKEN}`,
        'Content-Type': 'application/json'
      }
    });

    if (!response.ok) {
      throw new Error(`記事の検索に失敗しました: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    const posts = data.posts || [];
    allPosts.push(...posts);

    // 次のページがあるかチェック
    hasMore = posts.length === perPage && data.next_page !== null;
    page++;
  }

  return { posts: allPosts };
}

// 記事を保存
export async function savePost(post, outputDir = 'docs') {
  const postData = post.post || post;
  const fileName = sanitizeFileName(postData.name || `post-${postData.number}`);

  // カテゴリパスに基づいてディレクトリ構造を作成
  let categoryDir = '';
  if (postData.category) {
    categoryDir = sanitizeCategoryPath(postData.category);
  }

  // ファイルパスを構築（カテゴリ階層を含む）
  const dirPath = categoryDir
    ? path.join(__dirname, outputDir, categoryDir)
    : path.join(__dirname, outputDir);
  const filePath = path.join(dirPath, `${fileName}.md`);

  // ディレクトリが存在しない場合は作成
  await fs.mkdir(dirPath, { recursive: true });

  // 統一スキーマのメタデータを決定（既存ファイルの人間管理キーは引き継ぐ）
  const relativePath = docsRelativePath(filePath, DOCS_DIR);
  const preserved = await readHumanManagedMetadata(filePath);
  const classification = classifyDocument({
    relativePath: relativePath || `${fileName}.md`,
    frontmatter: { post_number: postData.number, category: postData.category, ...preserved }
  });
  const metadata = {
    source: 'esa',
    managed_by: 'esa-sync',
    document_type: preserved.document_type || classification.document_type,
    status: preserved.status || classification.status
  };

  // フロントマターと本文を結合
  const frontMatter = generateFrontMatter(postData, metadata);
  const bodyMd = postData.body_md || postData.body || '';
  const content = frontMatter + bodyMd;

  // ファイルに保存
  await fs.writeFile(filePath, content, 'utf-8');

  // 同期状態を記録する（Stage 2 の差分同期がここを基準にする）
  if (relativePath) {
    recordDocument({
      path: relativePath,
      source: 'esa',
      managed_by: 'esa-sync',
      document_type: metadata.document_type,
      status: metadata.status,
      title: postData.name || '',
      url: postData.url || '',
      category: postData.category || '',
      post_number: postData.number ?? null,
      source_key: postData.number ? `esa:${postData.number}` : null,
      // esa API の updated_at をそのまま保持する（frontmatter は日付のみに丸めている）
      source_updated_at: postData.updated_at || null,
      source_content_hash: sha256(bodyMd),
      local_content_hash: hashBody(content),
      downloaded_at: new Date().toISOString(),
      last_checked_at: new Date().toISOString(),
      sync_status: 'synced',
      sync_error: null
    });
  }
  console.log(`✅ 記事を保存しました: ${filePath}`);
  console.log(`   タイトル: ${postData.name}`);
  console.log(`   カテゴリ: ${postData.category || '(なし)'}`);
  console.log(`   記事番号: ${postData.number}`);
  console.log(`   URL: ${postData.url || ''}\n`);

  return filePath;
}

// メイン処理
async function main() {
  // 環境変数のチェック
  if (!ESA_TEAM_NAME || !ESA_ACCESS_TOKEN) {
    console.error('❌ エラー: 環境変数が設定されていません');
    console.error('   .envファイルに以下を設定してください:');
    console.error('   ESA_TEAM_NAME=your-team-name');
    console.error('   ESA_ACCESS_TOKEN=your-access-token');
    process.exit(1);
  }

  const args = process.argv.slice(2);

  // 出力ディレクトリを取得（オプション）
  const outputDirIndex = args.findIndex(arg => arg === '--output-dir' || arg === '-o');
  const outputDir = outputDirIndex >= 0 && args[outputDirIndex + 1] 
    ? args[outputDirIndex + 1] 
    : 'docs';

  try {
    if (args.includes('--post') || args.includes('-p')) {
      // 記事番号を指定してダウンロード
      const postNumberIndex = args.findIndex(arg => arg === '--post' || arg === '-p');
      const postNumber = args[postNumberIndex + 1];

      if (!postNumber) {
        console.error('❌ エラー: 記事番号を指定してください');
        console.error('   使用例: npm run download:post 561');
        process.exit(1);
      }

      console.log(`📥 記事 #${postNumber} をダウンロード中...\n`);
      const response = await getPost(postNumber);
      await savePost(response, outputDir);

    } else if (args.includes('--category') || args.includes('-c')) {
      // カテゴリパスでダウンロード
      const categoryIndex = args.findIndex(arg => arg === '--category' || arg === '-c');
      let categoryPath = args[categoryIndex + 1];

      if (!categoryPath) {
        console.error('❌ エラー: カテゴリパスを指定してください');
        console.error('   使用例: node download-article.js --category "議事録/設計効率化/TS様・TMK様案件定例/"');
        process.exit(1);
      }

      // 末尾のスラッシュを削除（esa APIでは末尾スラッシュなしで検索）
      categoryPath = categoryPath.replace(/\/$/, '');

      // esa検索構文でカテゴリを指定（末尾スラッシュありとなしの両方を試す）
      const queries = [
        `category:"${categoryPath}/"`,
        `category:"${categoryPath}"`
      ];

      let allPosts = [];
      
      for (const query of queries) {
        console.log(`📁 カテゴリを検索中: ${query}\n`);
        const response = await searchPosts(query);
        const posts = response.posts || [];
        
        if (posts.length > 0) {
          console.log(`📋 ${posts.length}件の記事が見つかりました\n`);
          allPosts = posts;
          break;
        }
      }

      if (allPosts.length === 0) {
        console.log('⚠️  記事が見つかりませんでした');
        console.log('   カテゴリパスを確認してください: ' + categoryPath);
        return;
      }

      for (const post of allPosts) {
        await savePost({ post }, outputDir);
      }

      console.log(`✅ 合計 ${allPosts.length}件の記事をダウンロードしました`);

    } else if (args.includes('--search') || args.includes('-s')) {
      // 検索クエリでダウンロード
      const queryIndex = args.findIndex(arg => arg === '--search' || arg === '-s');
      const query = args[queryIndex + 1] || '';

      console.log(`🔍 記事を検索中: "${query}"\n`);
      const response = await searchPosts(query);
      const posts = response.posts || [];

      if (posts.length === 0) {
        console.log('⚠️  記事が見つかりませんでした');
        return;
      }

      console.log(`📋 ${posts.length}件の記事が見つかりました\n`);

      for (const post of posts) {
        await savePost({ post }, outputDir);
      }

      console.log(`✅ 合計 ${posts.length}件の記事をダウンロードしました`);

    } else {
      // 使用方法を表示
      console.log('📚 esa記事ダウンローダー\n');
      console.log('使用方法:');
      console.log('  1. 記事番号を指定してダウンロード:');
      console.log('     npm run download:post 561');
      console.log('     node download-article.js --post 561\n');
      console.log('  2. カテゴリパスでダウンロード:');
      console.log('     node download-article.js --category "議事録/設計効率化/TS様・TMK様案件定例/"\n');
      console.log('  3. 検索クエリでダウンロード:');
      console.log('     npm run download:search "MCP"');
      console.log('     node download-article.js --search "MCP"\n');
      console.log('  4. 最近の記事をダウンロード:');
      console.log('     node download-article.js --search ""\n');
      console.log('環境変数の設定:');
      console.log('  .envファイルに以下を設定してください:');
      console.log('  ESA_TEAM_NAME=your-team-name');
      console.log('  ESA_ACCESS_TOKEN=your-access-token');
    }
  } catch (error) {
    console.error('❌ エラー:', error.message);
    if (error.stack) {
      console.error(error.stack);
    }
    process.exit(1);
  }
}

// スクリプトとして直接実行されたときだけ main を走らせる。
// （テストや他モジュールから savePost / generateFrontMatter を import できるようにするため）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

