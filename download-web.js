#!/usr/bin/env node

import fetch from 'node-fetch';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { URL } from 'url';
import TurndownService from 'turndown';
import * as cheerio from 'cheerio';

import { hashBody, sha256, parseFrontmatter } from './tools/lib/frontmatter.js';
import { classifyDocument } from './tools/lib/metadata-schema.js';
import { docsRelativePath, recordDocument, getRecord } from './tools/lib/doc-record.js';
import { decideSyncAction, newSyncSummary, recordSyncResult } from './tools/lib/sync-planner.js';
import { writeSyncReport, printSyncSummary } from './tools/lib/sync-report.js';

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
// クロール全体の同期結果（reports/sync/ に出力する）
const syncSummary = newSyncSummary('web');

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

// URL から保存先パスを決める（条件付きGETのため fetch 前に必要）
export function resolveWebPath(url, outputDir, baseDomain) {
  const urlPath = urlToPath(url, url, baseDomain);
  if (!urlPath) return null;

  const pathParts = urlPath.split('/').filter(p => p);
  const fileName = sanitizeFileName(pathParts.pop() || 'index');
  const dirParts = pathParts.map(p => sanitizeFileName(p));

  const dirPath = dirParts.length > 0
    ? path.join(__dirname, outputDir, ...dirParts)
    : path.join(__dirname, outputDir);

  return { dirPath, filePath: path.join(dirPath, `${fileName}.md`), title: fileName };
}

// 保存済み Markdown からリンクを抽出する。
// 304 応答では本文が返らないため、クロールを継続するにはローカルの内容から辿る必要がある。
// 保存時に相対URLは絶対URLへ変換済みなので、同一ドメインのリンクをそのまま拾える。
export function extractLinksFromMarkdown(markdown, baseDomain) {
  const links = new Set();
  const host = new URL(baseDomain).hostname;
  const pattern = /\]\((https?:\/\/[^\s)]+)\)|<(https?:\/\/[^\s>]+)>/g;

  let match;
  while ((match = pattern.exec(markdown)) !== null) {
    const raw = match[1] || match[2];
    try {
      const parsed = new URL(raw);
      if (parsed.hostname !== host) continue;
      parsed.hash = '';
      links.add(parsed.href);
    } catch {
      // URL 解析エラーは無視
    }
  }
  return Array.from(links);
}

async function readFileIfExists(filePath) {
  try {
    return await fs.readFile(filePath, 'utf-8');
  } catch {
    return null;
  }
}

// ページをダウンロード
async function downloadPage(url, outputDir, baseDomain, depth, maxDepth, syncOptions = {}) {
  // 制限チェック
  if (depth > maxDepth) {
    return null;
  }

  // 既にダウンロード済みかチェック
  if (downloadedUrls.has(url)) {
    return null;
  }

  // 保存先とローカルの状態を先に把握する（条件付きGETの材料）
  const resolved = resolveWebPath(url, outputDir, baseDomain);
  if (!resolved) {
    return null;
  }
  const { dirPath, filePath } = resolved;
  const relativePath = docsRelativePath(filePath, DOCS_DIR);
  const record = relativePath ? getRecord(relativePath) : null;
  const existing = await readFileIfExists(filePath);

  try {
    console.log(`📥 ダウンロード中 (depth: ${depth}): ${url}`);

    let response;
    try {
      // タイムアウト制御用のAbortController
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 30000); // 30秒でタイムアウト

      // 条件付きGET: 前回の ETag / Last-Modified を送り、未変更なら 304 を返してもらう
      const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      };
      if (existing !== null && !syncOptions.force) {
        if (record?.etag) headers['If-None-Match'] = record.etag;
        if (record?.last_modified) headers['If-Modified-Since'] = record.last_modified;
      }

      response = await fetch(url, { headers, signal: controller.signal });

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
      recordSyncResult(syncSummary, {
        path: relativePath, url, action: 'error', error: fetchError.message || 'network error'
      });
      return null;
    }

    // --- 304 Not Modified: 取得元は未変更 ---
    if (response.status === 304) {
      console.log(`⏭️  変更なし (304): ${url}`);
      downloadedUrls.add(url);

      if (relativePath) {
        recordDocument({ path: relativePath, last_checked_at: new Date().toISOString() });
      }
      recordSyncResult(syncSummary, {
        path: relativePath, url, action: 'unchanged', reason: '条件付きGETで 304 Not Modified'
      });

      // 本文が返らないので、保存済み Markdown からリンクを辿ってクロールを継続する
      if (depth < maxDepth && existing !== null) {
        for (const link of extractLinksFromMarkdown(existing, baseDomain)) {
          if (!downloadedUrls.has(link)) {
            urlQueue.push({ url: link, depth: depth + 1 });
          }
        }
      }
      return filePath;
    }

    if (!response.ok) {
      console.error(`❌ HTTP ${response.status}: ${url}`);
      console.error(`   ステータステキスト: ${response.statusText}`);
      errorCount++;
      // HTTP 失敗を削除扱いにしない（設計原則5）。既存ファイルはそのまま残す
      if (relativePath) {
        recordDocument({
          path: relativePath,
          last_checked_at: new Date().toISOString(),
          sync_error: `HTTP ${response.status} ${response.statusText}`
        });
      }
      recordSyncResult(syncSummary, {
        path: relativePath, url, action: 'error', error: `HTTP ${response.status} ${response.statusText}`
      });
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

    // リンクを抽出してキューに追加（上書きしない場合でも新しいリンクを発見するため）
    if (depth < maxDepth) {
      const links = extractLinks(html, url, baseDomain);
      for (const link of links) {
        if (!downloadedUrls.has(link)) {
          urlQueue.push({ url: link, depth: depth + 1 });
        }
      }
    }

    downloadedUrls.add(url);

    const etag = response.headers.get('etag');
    const lastModified = response.headers.get('last-modified');

    // --- 差分判定 ---
    const decision = decideSyncAction({
      remote: { contentHash: sha256(markdown), updatedAt: lastModified || null },
      record,
      local: { exists: existing !== null, bodyHash: existing === null ? null : hashBody(existing) },
      force: syncOptions.force === true
    });

    // source_* / etag / last_modified は「最後に同期できた状態」を表す。
    // 書き込まなかったときに更新すると、次回の条件付きGETが 304 を返して
    // 競合やローカル編集が消えたように見えてしまうため、書いたときだけ更新する。
    const syncedState = {
      source: 'web',
      managed_by: 'web-sync',
      url,
      source_key: `web:${url}`,
      source_content_hash: sha256(markdown),
      etag,
      last_modified: lastModified,
      last_checked_at: new Date().toISOString(),
      sync_error: null
    };

    if (!decision.write) {
      if (relativePath) {
        recordDocument({
          path: relativePath,
          source: 'web',
          managed_by: 'web-sync',
          url,
          source_key: `web:${url}`,
          last_checked_at: new Date().toISOString(),
          sync_status: decision.action === 'conflict' ? 'conflict'
            : decision.action === 'local_modified' ? 'modified_local'
            : 'synced',
          ...(decision.action === 'adopt'
            ? { local_content_hash: existing === null ? null : hashBody(existing) }
            : {})
        });
      }
      logWebSkip(decision.action, filePath);
      recordSyncResult(syncSummary, { path: relativePath, url, action: decision.action, reason: decision.reason });
      return filePath;
    }

    // 統一スキーマのメタデータ（人間が決めた値は引き継ぐ）
    const preserved = existing === null ? {} : humanManagedFrom(existing);
    const classification = classifyDocument({
      relativePath: relativePath || path.basename(filePath),
      frontmatter: { source: 'web', url, ...preserved }
    });
    const documentType = preserved.document_type || classification.document_type;
    const status = preserved.status || classification.status;

    // date は初回取得日を保つ（再取得のたびに動かさない）
    const existingDate = existing === null ? null : parseFrontmatter(existing).data.date;
    const date = existingDate || new Date().toISOString().split('T')[0];

    const frontMatter = `---
title: ${JSON.stringify(title)}
url: ${JSON.stringify(url)}
date: ${date}
source: web
managed_by: web-sync
document_type: ${documentType}
status: ${status}
---

`;

    const content = frontMatter + markdown;

    // 生成結果が既存と 1 バイトも変わらないなら書かない
    if (existing !== null && content === existing) {
      if (relativePath) {
        recordDocument({
          ...syncedState,
          path: relativePath,
          local_content_hash: hashBody(existing),
          sync_status: 'synced'
        });
      }
      console.log(`⏭️  変更なし: ${filePath}`);
      recordSyncResult(syncSummary, {
        path: relativePath, url, action: 'unchanged', reason: '取得内容が現在のファイルと同一'
      });
      return filePath;
    }

    await fs.mkdir(dirPath, { recursive: true });
    await fs.writeFile(filePath, content, 'utf-8');

    if (relativePath) {
      recordDocument({
        ...syncedState,
        path: relativePath,
        document_type: documentType,
        status,
        title,
        local_content_hash: hashBody(content),
        downloaded_at: new Date().toISOString(),
        sync_status: 'synced'
      });
    }

    console.log(`✅ ${decision.action === 'create' ? '保存' : '更新'}しました: ${filePath}`);
    console.log(`   タイトル: ${title}`);
    console.log(`   URL: ${url}\n`);

    processedCount++;
    recordSyncResult(syncSummary, { path: relativePath, url, action: decision.action, reason: decision.reason });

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
    recordSyncResult(syncSummary, {
      path: relativePath, url, action: 'error', error: error.message || 'Unknown error'
    });
    return null;
  }
}

function logWebSkip(action, filePath) {
  const label = {
    unchanged: '⏭️  変更なし',
    local_modified: '⏭️  ローカル編集あり（上書きしません）',
    conflict: '⚠️  競合（取得元更新 + ローカル編集。上書きしません）',
    adopt: '⏭️  記録が無いため記録のみ作成',
    unknown_local: '⏭️  ローカル編集の有無が不明のため上書きしません'
  }[action] || action;
  console.log(`${label}: ${filePath}`);
}

function humanManagedFrom(content) {
  const { data } = parseFrontmatter(content);
  const preserved = {};
  if (typeof data.status === 'string' && data.status) preserved.status = data.status;
  if (typeof data.document_type === 'string' && data.document_type) preserved.document_type = data.document_type;
  return preserved;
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
  const syncOptions = { force: false };
  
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
    } else if (arg === '--force') {
      // 条件付きGETを行わず、ローカル編集があっても取得元で上書きする
      syncOptions.force = true;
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
        downloadPage(url, outputDir, baseDomain, depth, maxDepth, syncOptions)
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

    // クロールが最後まで走り切ったかを記録する（欠落判定の前提になる）
    syncSummary.fullSyncSucceeded = urlQueue.length === 0 && errorCount === 0;
    syncSummary.finishedAt = new Date().toISOString();
    syncSummary.options = { startUrl, outputDir, maxDepth, delay, concurrency, ...syncOptions };
    syncSummary.command = process.argv.slice(1);
    printSyncSummary(syncSummary, writeSyncReport(syncSummary, { label: new URL(startUrl).hostname }));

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

