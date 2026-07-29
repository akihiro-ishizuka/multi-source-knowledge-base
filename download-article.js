#!/usr/bin/env node

import fetch from 'node-fetch';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import dotenv from 'dotenv';

import { parseFrontmatter, hashBody, sha256 } from './tools/lib/frontmatter.js';
import { classifyDocument } from './tools/lib/metadata-schema.js';
import { docsRelativePath, recordDocument, getRecord, getSyncState } from './tools/lib/doc-record.js';
import {
  decideSyncAction,
  decideMissingCandidate,
  newSyncSummary,
  recordSyncResult
} from './tools/lib/sync-planner.js';
import { writeSyncReport, printSyncSummary } from './tools/lib/sync-report.js';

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

// 注: 既存ファイルから「人間が決めた値」を引き継ぐ処理は humanManagedFrom() にある。
// 業務状態（status）と文書種類（document_type）は人間の判断で設定されるため、
// 同期のたびに推定値へ戻してしまわないよう既存値を優先する（設計原則1）。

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

// 記事の保存先パスを決める（保存せずにパスだけ必要な場面でも使う）
export function resolvePostPath(postData, outputDir = 'docs') {
  const fileName = sanitizeFileName(postData.name || `post-${postData.number}`);
  const categoryDir = postData.category ? sanitizeCategoryPath(postData.category) : '';
  const dirPath = categoryDir
    ? path.join(__dirname, outputDir, categoryDir)
    : path.join(__dirname, outputDir);
  return { dirPath, filePath: path.join(dirPath, `${fileName}.md`) };
}

/**
 * 記事を保存する（差分同期）。
 *
 * 取得元とローカルの両方を見て、上書きしてよいかを sync-planner に判定させる。
 * 未変更なら書かない。ローカル編集があれば上書きしない（conflict）。
 *
 * @param {Object} options  {force, dryRun}
 * @returns {{path, action, write, reason, filePath, postNumber, title}}
 */
export async function savePost(post, outputDir = 'docs', options = {}) {
  const postData = post.post || post;
  const { dirPath, filePath } = resolvePostPath(postData, outputDir);
  const relativePath = docsRelativePath(filePath, DOCS_DIR);
  const bodyMd = postData.body_md || postData.body || '';

  // --- 現在のローカル状態と記録を集める ---
  const existing = await readFileIfExists(filePath);
  const record = relativePath ? getRecord(relativePath) : null;

  const decision = decideSyncAction({
    remote: { contentHash: sha256(bodyMd), updatedAt: postData.updated_at || null },
    record,
    local: { exists: existing !== null, bodyHash: existing === null ? null : hashBody(existing) },
    force: options.force === true
  });

  const item = {
    path: relativePath,
    filePath,
    postNumber: postData.number ?? null,
    title: postData.name || '',
    action: decision.action,
    reason: decision.reason
  };

  // --- 書かない場合は記録だけ更新して終了 ---
  //
  // source_updated_at / source_content_hash は「最後に同期できた取得元の状態」を表す。
  // 書き込まなかったときに更新すると、次回は「取得元は未変更」と判定され、
  // 競合やローカル編集が解消したように見えてしまう。そのため触らない。
  if (!decision.write) {
    if (relativePath && !options.dryRun) {
      recordDocument({
        path: relativePath,
        last_checked_at: new Date().toISOString(),
        sync_status: syncStatusFor(decision.action),
        ...(decision.action === 'adopt' ? adoptFields(postData, relativePath, existing) : {})
      });
    }
    logSkip(item);
    return item;
  }

  // 統一スキーマのメタデータを決定（既存ファイルの人間管理キーは引き継ぐ）
  const preserved = existing === null ? {} : humanManagedFrom(existing);
  const classification = classifyDocument({
    relativePath: relativePath || path.basename(filePath),
    frontmatter: { post_number: postData.number, category: postData.category, ...preserved }
  });
  const metadata = {
    source: 'esa',
    managed_by: 'esa-sync',
    document_type: preserved.document_type || classification.document_type,
    status: preserved.status || classification.status
  };

  const content = generateFrontMatter(postData, metadata) + bodyMd;

  // 生成結果が既存ファイルと 1 バイトも変わらないなら書かない。
  //
  // source_content_hash が未記録（backfill で作った記録など）の場合、判定は
  // updated_at にフォールバックする。frontmatter の updated_at は日付のみに
  // 丸められているため、取得元の完全な updated_at と比べると常に「新しい」と
  // 出てしまう。ここで実体を比較することで、無意味な全件書き換えを防ぐ。
  if (existing !== null && content === existing) {
    item.action = 'unchanged';
    item.reason = '取得元の内容が現在のファイルと同一のため書き込みませんでした';
    if (relativePath && !options.dryRun) {
      recordDocument({
        path: relativePath,
        source_updated_at: postData.updated_at || null,
        source_content_hash: sha256(bodyMd),
        local_content_hash: hashBody(existing),
        last_checked_at: new Date().toISOString(),
        missing_count: 0,
        missing_since: null,
        sync_status: 'synced',
        sync_error: null
      });
    }
    logSkip(item);
    return item;
  }

  if (options.dryRun) {
    console.log(`📝 [dry-run] ${decision.action}: ${filePath}`);
    return item;
  }

  await fs.mkdir(dirPath, { recursive: true });
  await fs.writeFile(filePath, content, 'utf-8');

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
      missing_count: 0,
      missing_since: null,
      sync_status: 'synced',
      sync_error: null
    });
  }

  const label = decision.action === 'create' ? '保存' : '更新';
  console.log(`✅ 記事を${label}しました: ${filePath}`);
  console.log(`   タイトル: ${postData.name}`);
  console.log(`   カテゴリ: ${postData.category || '(なし)'}`);
  console.log(`   記事番号: ${postData.number}`);
  console.log(`   URL: ${postData.url || ''}\n`);

  return item;
}

function logSkip(item) {
  const icon = item.action === 'conflict' ? '⚠️ ' : '⏭️ ';
  const label = {
    unchanged: '変更なし',
    local_modified: 'ローカル編集あり（上書きしません）',
    conflict: '競合（取得元更新 + ローカル編集。上書きしません）',
    adopt: '記録が無いため記録のみ作成',
    unknown_local: 'ローカル編集の有無が不明のため上書きしません'
  }[item.action] || item.action;
  console.log(`${icon} ${label}: ${item.filePath}`);
}

/** 書かないときの sync_status */
function syncStatusFor(action) {
  if (action === 'conflict') return 'conflict';
  if (action === 'local_modified') return 'modified_local';
  return 'synced';
}

/** adopt（記録が無い既存ファイル）のときに埋める最低限の情報 */
function adoptFields(postData, relativePath, existing) {
  return {
    source: 'esa',
    managed_by: 'esa-sync',
    title: postData.name || '',
    url: postData.url || '',
    category: postData.category || '',
    post_number: postData.number ?? null,
    source_key: postData.number ? `esa:${postData.number}` : null,
    source_content_hash: null, // ローカルが取得元と一致する保証が無いので入れない
    local_content_hash: existing === null ? null : hashBody(existing)
  };
}

async function readFileIfExists(filePath) {
  try {
    return await fs.readFile(filePath, 'utf-8');
  } catch {
    return null;
  }
}

function humanManagedFrom(content) {
  const { data } = parseFrontmatter(content);
  const preserved = {};
  if (typeof data.status === 'string' && data.status) preserved.status = data.status;
  if (typeof data.document_type === 'string' && data.document_type) preserved.document_type = data.document_type;
  return preserved;
}

/** 連続不在が何回続いたら個別取得で確認するか */
const MISSING_THRESHOLD = Number(process.env.KB_MISSING_THRESHOLD) || 3;

/**
 * 取得元一覧に無くなった文書を扱う（設計原則5「削除誤判定の防止」）。
 *
 * 一覧不在は削除の証拠にならない（カテゴリ移動・権限変更・WIP変化でも起きる）。
 * ここでは missing_count を増やすだけで、閾値に達したものだけ記事ID個別取得で確認し、
 * それも失敗した場合にのみ sync_status: source_missing にする。
 * 業務状態 status（deprecated 等）は変更しない。
 */
async function detectMissingPosts({
  summary,
  seenPostNumbers,
  expectedPaths,
  outputDir,
  categoryPath,
  pruneOrphans = false
}) {
  const db = getSyncState();
  if (!db) return;
  summary.orphans = summary.orphans || [];

  const pathPrefix = docsRelativePath(path.join(__dirname, outputDir), DOCS_DIR) ?? '';
  let tracked;
  try {
    tracked = db.listDocuments({
      source: 'esa',
      ...(pathPrefix ? { pathPrefix } : {}),
      categoryPrefix: categoryPath
    });
  } catch (error) {
    console.error(`⚠️  欠落判定のための一覧取得に失敗しました: ${error.message}`);
    return;
  }

  for (const row of tracked) {
    // --- 取得元にはあるが、保存先パスが変わった（カテゴリ移動・リネーム）---
    //
    // 一覧に post_number があるだけでは「その場所のファイルが正しい」ことにならない。
    // 旧パスのファイルは取り残され、古い内容のまま検索に出てしまう。
    if (row.post_number && expectedPaths.has(row.post_number)) {
      const expected = expectedPaths.get(row.post_number);
      if (expected && row.path !== expected) {
        recordSyncResult(summary, {
          path: row.path,
          postNumber: row.post_number,
          action: 'orphan',
          reason: `取得元でカテゴリが変わり、現在の保存先は ${expected} です。この旧パスのファイルは取り残しです`,
          expectedPath: expected
        });
        summary.orphans.push({ path: row.path, postNumber: row.post_number, expectedPath: expected });

        if (pruneOrphans) {
          try {
            await fs.rm(path.join(DOCS_DIR, row.path), { force: true });
            db.deleteDocument(row.path);
            console.log(`🗑️  取り残しを削除しました: ${row.path}`);
          } catch (error) {
            console.error(`⚠️  取り残しの削除に失敗しました (${row.path}): ${error.message}`);
          }
        }
        continue;
      }
    }

    if (!row.post_number || seenPostNumbers.has(row.post_number)) {
      if (row.missing_count > 0) db.clearMissing(row.path);
      continue;
    }

    const missingCount = db.markMissing(row.path);

    // 閾値未満のうちは個別取得もしない（API 呼び出しを増やさない）
    if (missingCount < MISSING_THRESHOLD) {
      recordSyncResult(summary, {
        path: row.path,
        postNumber: row.post_number,
        action: 'missing',
        reason: decideMissingCandidate({
          fullSyncSucceeded: summary.fullSyncSucceeded,
          missingCount,
          individualFetchFailed: true,
          threshold: MISSING_THRESHOLD
        }).reason
      });
      continue;
    }

    // 閾値に達したので記事ID個別取得で確認する
    let individualFetchFailed = false;
    let fetchError = null;
    try {
      await getPost(row.post_number);
    } catch (error) {
      individualFetchFailed = true;
      fetchError = error.message;
    }

    const verdict = decideMissingCandidate({
      fullSyncSucceeded: summary.fullSyncSucceeded,
      missingCount,
      individualFetchFailed,
      threshold: MISSING_THRESHOLD
    });

    if (verdict.sourceMissing) {
      // status は変えない。業務判断は人間が行う（設計原則1）
      db.upsertDocument({
        path: row.path,
        sync_status: 'source_missing',
        sync_error: fetchError
      });
    } else if (!individualFetchFailed) {
      // 一覧に出ないだけで記事は存在する → 欠落カウントを戻す
      db.clearMissing(row.path);
    }

    recordSyncResult(summary, {
      path: row.path,
      postNumber: row.post_number,
      action: 'missing',
      reason: verdict.reason,
      sourceMissing: verdict.sourceMissing,
      missingCount
    });
  }
}

/** サマリを閉じてレポート出力と表示を行う */
function finishSync(summary, label, syncOptions) {
  summary.finishedAt = new Date().toISOString();
  if (syncOptions?.dryRun) {
    printSyncSummary(summary, null);
    return null;
  }
  const reportPath = writeSyncReport(summary, { label });
  printSyncSummary(summary, reportPath);
  return reportPath;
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

  // エラー時にもレポートを残せるよう、実行中のサマリを main スコープで保持する
  let activeSummary = null;
  let activeSummaryLabel = null;

  // 差分同期のオプション
  const syncOptions = {
    force: args.includes('--force'),
    dryRun: args.includes('--dry-run'),
    // 取得元でカテゴリが変わり旧パスに取り残されたファイルを削除する
    pruneOrphans: args.includes('--prune-orphans')
  };
  if (syncOptions.dryRun) {
    console.log('🔎 dry-run: ファイルにも DB にも書き込みません\n');
  }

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
      const summary = newSyncSummary('esa');
      activeSummary = summary;
      summary.command = process.argv.slice(1);
      summary.options = { outputDir, ...syncOptions };
      // 1件取得は全件同期ではないので、欠落判定の前提を満たさない
      summary.fullSyncSucceeded = false;

      const response = await getPost(postNumber);
      recordSyncResult(summary, await savePost(response, outputDir, syncOptions));

      activeSummaryLabel = `post-${postNumber}`;
      finishSync(summary, activeSummaryLabel, syncOptions);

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

      const summary = newSyncSummary('esa');
      activeSummary = summary;
      activeSummaryLabel = categoryPath; // 失敗時のレポート名にも使う
      summary.command = process.argv.slice(1);
      summary.options = { outputDir, category: categoryPath, ...syncOptions };

      let allPosts = [];
      let listingSucceeded = false;

      for (const query of queries) {
        console.log(`📁 カテゴリを検索中: ${query}\n`);
        // 一覧取得が途中で失敗したら例外になる。欠落判定の前提が崩れるため握りつぶさない
        const response = await searchPosts(query);
        listingSucceeded = true;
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
        // 0件でも「カテゴリごと消えた」とは判定しない（設計原則5）
        summary.fullSyncSucceeded = listingSucceeded;
        summary.note = '一覧が0件でした。カテゴリ名の誤りの可能性があるため欠落判定は行いません';
        activeSummaryLabel = categoryPath;
      finishSync(summary, categoryPath, syncOptions);
        return;
      }

      for (const post of allPosts) {
        recordSyncResult(summary, await savePost({ post }, outputDir, syncOptions));
      }

      summary.fullSyncSucceeded = listingSucceeded;

      // 一覧に無くなった文書の扱い（設計原則5: 一覧不在だけでは欠落にしない）
      if (!syncOptions.dryRun) {
        // 各記事の「現在あるべき保存先」を作る。旧パスの取り残し検出に使う
        const expectedPaths = new Map();
        for (const post of allPosts) {
          const rel = docsRelativePath(resolvePostPath(post, outputDir).filePath, DOCS_DIR);
          if (rel) expectedPaths.set(post.number, rel);
        }

        await detectMissingPosts({
          summary,
          seenPostNumbers: new Set(allPosts.map((p) => p.number)),
          expectedPaths,
          outputDir,
          categoryPath,
          pruneOrphans: syncOptions.pruneOrphans
        });
      }

      console.log(`✅ 合計 ${allPosts.length}件の記事を処理しました`);
      activeSummaryLabel = categoryPath;
      finishSync(summary, categoryPath, syncOptions);

    } else if (args.includes('--search') || args.includes('-s')) {
      // 検索クエリでダウンロード
      const queryIndex = args.findIndex(arg => arg === '--search' || arg === '-s');
      const query = args[queryIndex + 1] || '';

      console.log(`🔍 記事を検索中: "${query}"\n`);
      const summary = newSyncSummary('esa');
      activeSummary = summary;
      summary.command = process.argv.slice(1);
      summary.options = { outputDir, query, ...syncOptions };
      // 検索結果は全件一覧ではないので、欠落判定の前提を満たさない
      summary.fullSyncSucceeded = false;

      const response = await searchPosts(query);
      const posts = response.posts || [];

      if (posts.length === 0) {
        console.log('⚠️  記事が見つかりませんでした');
        activeSummaryLabel = `search-${query}`;
      finishSync(summary, activeSummaryLabel, syncOptions);
        return;
      }

      console.log(`📋 ${posts.length}件の記事が見つかりました\n`);

      for (const post of posts) {
        recordSyncResult(summary, await savePost({ post }, outputDir, syncOptions));
      }

      console.log(`✅ 合計 ${posts.length}件の記事を処理しました`);
      activeSummaryLabel = `search-${query}`;
      finishSync(summary, activeSummaryLabel, syncOptions);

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
    if (process.env.DEBUG && error.stack) {
      console.error(error.stack);
    }

    // API 失敗でもレポートを残す。
    // 「全件同期が正常終了していない」ことを記録しておかないと、
    // 次回の欠落判定が不完全な一覧を前提にしてしまう（設計原則5）。
    if (activeSummary) {
      activeSummary.fullSyncSucceeded = false;
      activeSummary.finishedAt = new Date().toISOString();
      recordSyncResult(activeSummary, { path: null, action: 'error', error: error.message });
      try {
        const reportPath = writeSyncReport(activeSummary, { label: activeSummaryLabel || 'error' });
        console.error(`   レポート: ${path.relative(__dirname, reportPath).replace(/\\/g, '/')}`);
      } catch {
        /* レポート出力の失敗で終了コードを変えない */
      }
    }
    process.exit(1);
  }
}

// スクリプトとして直接実行されたときだけ main を走らせる。
// （テストや他モジュールから savePost / generateFrontMatter を import できるようにするため）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

