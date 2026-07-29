#!/usr/bin/env node

import fetch from 'node-fetch';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { URL } from 'url';
import TurndownService from 'turndown';
import * as cheerio from 'cheerio';

import { hashBody, sha256 } from './tools/lib/frontmatter.js';
import { classifyDocument } from './tools/lib/metadata-schema.js';
import { docsRelativePath, recordDocument } from './tools/lib/doc-record.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DOCS_DIR = path.join(__dirname, 'docs');

// 設定
const DEFAULT_OUTPUT_DIR = 'docs';
const DEFAULT_MAX_DEPTH = 3;
const DEFAULT_DELAY = 1000; // リクエスト間の待機時間（ミリ秒）
const DEFAULT_CONCURRENCY = 5; // 並列ダウンロード数

// グローバル変数
const downloadedUrls = new Set();
const urlQueue = [];
let processedCount = 0;
let errorCount = 0;
let isProcessing = true;

// TurndownServiceの設定
const turndownService = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  emDelimiter: '*',
  strongDelimiter: '**',
});

// ファイル名を安全にする（既存の関数を再利用）
function sanitizeFileName(name) {
  if (!name) return 'untitled';
  
  const windowsReservedNames = [
    'CON', 'PRN', 'AUX', 'NUL',
    'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
    'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'
  ];
  
  let sanitized = name
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  
  if (!sanitized) return 'untitled';
  
  const upperName = sanitized.toUpperCase();
  const isReserved = windowsReservedNames.some(reserved => {
    return upperName === reserved || upperName.startsWith(reserved + '.');
  });
  
  if (isReserved) {
    sanitized = 'file-' + sanitized;
  }
  
  const maxBytes = 255;
  const encoder = new TextEncoder();
  const bytes = encoder.encode(sanitized);
  
  if (bytes.length > maxBytes) {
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

// URLからパスを生成
function urlToPath(baseUrl, targetUrl, baseDomain) {
  try {
    const url = new URL(targetUrl, baseUrl);
    const base = new URL(baseDomain);
    
    // 同じドメインかチェック
    if (url.hostname !== base.hostname) {
      return null;
    }
    
    // パスを取得
    let urlPath = url.pathname;
    if (urlPath.endsWith('/')) {
      urlPath = urlPath.slice(0, -1);
    }
    if (!urlPath) {
      urlPath = '/index';
    }
    
    // クエリパラメータとハッシュを除去
    return urlPath;
  } catch (error) {
    return null;
  }
}

// HTMLからMarkdownに変換
function htmlToMarkdown(html, baseUrl) {
  const $ = cheerio.load(html);
  
  // 相対URLを絶対URLに変換
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    if (href && !href.startsWith('http') && !href.startsWith('mailto:') && !href.startsWith('#')) {
      try {
        const absoluteUrl = new URL(href, baseUrl).href;
        $(el).attr('href', absoluteUrl);
      } catch (error) {
        // URL変換エラーは無視
      }
    }
  });
  
  // 画像の相対URLを絶対URLに変換
  $('img[src]').each((_, el) => {
    const src = $(el).attr('src');
    if (src && !src.startsWith('http') && !src.startsWith('data:')) {
      try {
        const absoluteUrl = new URL(src, baseUrl).href;
        $(el).attr('src', absoluteUrl);
      } catch (error) {
        // URL変換エラーは無視
      }
    }
  });
  
  // 不要な要素を削除
  $('script, style, nav, header, footer, aside, .sidebar, .navigation').remove();
  
  // Markdownに変換
  const markdown = turndownService.turndown($.html());
  return markdown;
}

// ページからリンクを抽出
function extractLinks(html, baseUrl, baseDomain) {
  const $ = cheerio.load(html);
  const links = new Set();
  
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    
    try {
      const absoluteUrl = new URL(href, baseUrl).href;
      const url = new URL(absoluteUrl);
      
      // 同じドメインのみ
      if (url.hostname === new URL(baseDomain).hostname) {
        // フラグメントを除去
        url.hash = '';
        links.add(url.href);
      }
    } catch (error) {
      // URL解析エラーは無視
    }
  });
  
  return Array.from(links);
}

// ページをダウンロード
async function downloadPage(url, outputDir, baseDomain, depth, maxDepth) {
  // 制限チェック
  if (depth > maxDepth) {
    return null;
  }
  
  // 既にダウンロード済みかチェック
  if (downloadedUrls.has(url)) {
    return null;
  }
  
  try {
    console.log(`📥 ダウンロード中 (depth: ${depth}): ${url}`);
    
    let response;
    try {
      // タイムアウト制御用のAbortController
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 30000); // 30秒でタイムアウト
      
      response = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        },
        signal: controller.signal
      });
      
      clearTimeout(timeoutId);
    } catch (fetchError) {
      // ネットワークエラーの詳細を表示
      const errorMessage = fetchError.message || 'Unknown error';
      const errorCode = fetchError.code || (fetchError.name === 'AbortError' ? 'TIMEOUT' : 'UNKNOWN');
      
      if (fetchError.name === 'AbortError') {
        console.error(`❌ タイムアウト: ${url}`);
        console.error(`   30秒以内に応答がありませんでした`);
      } else {
        console.error(`❌ ネットワークエラー: ${url}`);
        console.error(`   エラーコード: ${errorCode}`);
        console.error(`   エラーメッセージ: ${errorMessage}`);
        if (fetchError.cause) {
          console.error(`   原因: ${fetchError.cause}`);
        }
      }
      errorCount++;
      return null;
    }
    
    if (!response.ok) {
      console.error(`❌ HTTP ${response.status}: ${url}`);
      console.error(`   ステータステキスト: ${response.statusText}`);
      errorCount++;
      return null;
    }
    
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('text/html')) {
      console.log(`⏭️  スキップ (HTML以外): ${url}`);
      return null;
    }
    
    const html = await response.text();
    const $ = cheerio.load(html);
    
    // タイトルを取得
    const title = $('title').text().trim() || 
                  $('h1').first().text().trim() || 
                  path.basename(new URL(url).pathname) || 
                  'untitled';
    
    // Markdownに変換
    const markdown = htmlToMarkdown(html, url);
    
    // パスを生成
    const urlPath = urlToPath(url, url, baseDomain);
    if (!urlPath) {
      return null;
    }
    
    // ディレクトリ構造を作成
    const pathParts = urlPath.split('/').filter(p => p);
    const fileName = sanitizeFileName(pathParts.pop() || 'index');
    const dirParts = pathParts.map(p => sanitizeFileName(p));
    
    const dirPath = dirParts.length > 0
      ? path.join(__dirname, outputDir, ...dirParts)
      : path.join(__dirname, outputDir);
    
    await fs.mkdir(dirPath, { recursive: true });
    
    const filePath = path.join(dirPath, `${fileName}.md`);
    
    // 既にファイルが存在するかチェック
    let isExistingFile = false;
    try {
      await fs.access(filePath);
      isExistingFile = true;
      console.log(`⏭️  既存ファイルをスキップ: ${filePath}`);
      // 既存ファイルでもリンク抽出のために続行（ファイルは上書きしない）
    } catch (error) {
      // ファイルが存在しない場合は続行
    }
    
    // リンクを抽出してキューに追加（既存ファイルでも新しいリンクを発見するため）
    if (depth < maxDepth) {
      const links = extractLinks(html, url, baseDomain);
      for (const link of links) {
        if (!downloadedUrls.has(link)) {
          urlQueue.push({ url: link, depth: depth + 1 });
        }
      }
    }
    
    const relativePath = docsRelativePath(filePath, DOCS_DIR);
    const etag = response.headers.get('etag');
    const lastModified = response.headers.get('last-modified');

    // 既存ファイルの場合は、ファイルを上書きせずに終了
    // （Stage 1 では上書き挙動を変えない。ただし Stage 2 の条件付きGET が使えるよう
    //   ETag / Last-Modified と取得元ハッシュだけは記録しておく。）
    if (isExistingFile) {
      if (relativePath) {
        recordDocument({
          path: relativePath,
          source: 'web',
          managed_by: 'web-sync',
          url,
          source_key: `web:${url}`,
          source_content_hash: sha256(markdown),
          etag,
          last_modified: lastModified,
          last_checked_at: new Date().toISOString()
        });
      }
      downloadedUrls.add(url);
      return filePath;
    }

    // 統一スキーマのメタデータ
    const classification = classifyDocument({
      relativePath: relativePath || `${fileName}.md`,
      frontmatter: { source: 'web', url }
    });

    // フロントマターを生成
    const frontMatter = `---
title: ${JSON.stringify(title)}
url: ${JSON.stringify(url)}
date: ${new Date().toISOString().split('T')[0]}
source: web
managed_by: web-sync
document_type: ${classification.document_type}
status: ${classification.status}
---

`;

    const content = frontMatter + markdown;

    await fs.writeFile(filePath, content, 'utf-8');

    if (relativePath) {
      recordDocument({
        path: relativePath,
        source: 'web',
        managed_by: 'web-sync',
        document_type: classification.document_type,
        status: classification.status,
        title,
        url,
        source_key: `web:${url}`,
        source_content_hash: sha256(markdown),
        local_content_hash: hashBody(content),
        etag,
        last_modified: lastModified,
        downloaded_at: new Date().toISOString(),
        last_checked_at: new Date().toISOString(),
        sync_status: 'synced',
        sync_error: null
      });
    }
    
    console.log(`✅ 保存しました: ${filePath}`);
    console.log(`   タイトル: ${title}`);
    console.log(`   URL: ${url}\n`);
    
    downloadedUrls.add(url);
    processedCount++;
    
    return filePath;
  } catch (error) {
    // エラーの詳細情報を表示
    console.error(`❌ エラー: ${url}`);
    console.error(`   エラーメッセージ: ${error.message || 'Unknown error'}`);
    if (error.code) {
      console.error(`   エラーコード: ${error.code}`);
    }
    if (error.stack && process.env.DEBUG) {
      console.error(`   スタックトレース: ${error.stack}`);
    }
    errorCount++;
    return null;
  }
}

// メイン処理
async function main() {
  const args = process.argv.slice(2);
  
  if (args.length === 0) {
    console.error('使用方法: node download-web.js <URL> [オプション]');
    console.error('');
    console.error('オプション:');
    console.error('  --output-dir, -o <dir>     出力ディレクトリ (デフォルト: docs)');
    console.error('  --max-depth, -d <num>      最大深度 (デフォルト: 3)');
    console.error('  --delay <ms>               リクエスト間の待機時間 (デフォルト: 1000)');
    console.error('  --concurrency, -c <num>    並列ダウンロード数 (デフォルト: 5)');
    process.exit(1);
  }
  
  const startUrl = args[0];
  let outputDir = DEFAULT_OUTPUT_DIR;
  let maxDepth = DEFAULT_MAX_DEPTH;
  let delay = DEFAULT_DELAY;
  let concurrency = DEFAULT_CONCURRENCY;
  
  // オプション解析
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if ((arg === '--output-dir' || arg === '-o') && i + 1 < args.length) {
      outputDir = args[++i];
    } else if ((arg === '--max-depth' || arg === '-d') && i + 1 < args.length) {
      maxDepth = parseInt(args[++i], 10) || DEFAULT_MAX_DEPTH;
    } else if (arg === '--delay' && i + 1 < args.length) {
      const delayValue = parseInt(args[++i], 10);
      delay = Number.isNaN(delayValue) ? DEFAULT_DELAY : delayValue;
    } else if ((arg === '--concurrency' || arg === '-c') && i + 1 < args.length) {
      concurrency = parseInt(args[++i], 10) || DEFAULT_CONCURRENCY;
    }
  }
  
  try {
    console.log('🌐 Webページの再帰的ダウンロードを開始');
    console.log(`   開始URL: ${startUrl}`);
    
    // URLの検証
    let baseUrl;
    try {
      baseUrl = new URL(startUrl);
    } catch (error) {
      console.error(`❌ 無効なURL: ${startUrl}`);
      console.error(`   エラー: ${error.message}`);
      process.exit(1);
    }
    
    const baseDomain = `${baseUrl.protocol}//${baseUrl.hostname}`;
    
    console.log(`   出力先: ${outputDir}`);
    console.log(`   最大深度: ${maxDepth}`);
    console.log(`   最大ページ数: 無制限`);
    console.log(`   待機時間: ${delay}ms`);
    console.log(`   並列数: ${concurrency}\n`);
    
    // 最初のURLをキューに追加
    urlQueue.push({ url: startUrl, depth: 0 });
    
    // 並列ダウンロード処理
    const activeDownloads = new Set();
    let lastActivityTime = Date.now();
    const IDLE_TIMEOUT = 2000; // 2秒間アイドル状態が続いたら終了
    
    async function processQueue() {
      while (isProcessing || urlQueue.length > 0 || activeDownloads.size > 0) {
        // キューが空でアクティブなダウンロードもない場合
        if (urlQueue.length === 0 && activeDownloads.size === 0) {
          // アイドル状態が一定時間続いたら処理を終了
          const idleTime = Date.now() - lastActivityTime;
          if (idleTime > IDLE_TIMEOUT) {
            isProcessing = false;
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 100));
          continue;
        }
        
        // 並列数の上限に達している場合は待機
        if (activeDownloads.size >= concurrency || urlQueue.length === 0) {
          await new Promise(resolve => setTimeout(resolve, 50));
          continue;
        }
        
        const item = urlQueue.shift();
        if (!item) {
          await new Promise(resolve => setTimeout(resolve, 50));
          continue;
        }
        
        const { url, depth } = item;
        activeDownloads.add(url);
        lastActivityTime = Date.now();
        
        // 非同期でダウンロードを開始
        downloadPage(url, outputDir, baseDomain, depth, maxDepth)
          .then(() => {
            // ダウンロード完了後の待機（レート制限対策）
            return new Promise(resolve => setTimeout(resolve, delay));
          })
          .finally(() => {
            activeDownloads.delete(url);
            lastActivityTime = Date.now();
          })
          .catch(err => {
            // エラーはdownloadPage内で処理されているので、ここではログのみ
            console.error(`ダウンロードエラー: ${url}`, err.message);
          });
      }
    }
    
    // 複数のワーカーを起動（並列処理を効率化）
    const workers = [];
    for (let i = 0; i < concurrency; i++) {
      workers.push(processQueue());
    }
    
    // すべてのワーカーが完了するまで待機
    await Promise.all(workers);
    
    // 処理完了をマーク
    isProcessing = false;
    
    console.log('\n✅ ダウンロード完了');
    console.log(`   処理済み: ${processedCount}ページ`);
    console.log(`   エラー: ${errorCount}件`);
    console.log(`   残りキュー: ${urlQueue.length}件`);
    
    // エラーがあっても正常終了（エラーカウントを表示）
    if (errorCount > 0 && processedCount === 0) {
      // 1ページもダウンロードできなかった場合はエラー終了
      process.exit(1);
    }
    
  } catch (error) {
    console.error('❌ エラー:', error.message);
    console.error(error.stack);
    process.exit(1);
  }
}

// スクリプトとして直接実行されたときだけ main を走らせる
// （テストや他モジュールから import できるようにするため）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

