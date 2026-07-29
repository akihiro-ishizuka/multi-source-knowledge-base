#!/usr/bin/env node

// Gitリポジトリをクローンするスクリプト
// 使用方法: node download-git.js <repository> [オプション]

import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { dirname, join } from 'path';
import dotenv from 'dotenv';

import { hashBody, sha256 } from './tools/lib/frontmatter.js';
import { classifyDocument } from './tools/lib/metadata-schema.js';
import { docsRelativePath, recordDocument } from './tools/lib/doc-record.js';
import { newSyncSummary, recordSyncResult } from './tools/lib/sync-planner.js';
import { writeSyncReport, printSyncSummary } from './tools/lib/sync-report.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DOCS_DIR = join(__dirname, 'docs');

// 環境変数を読み込む
dotenv.config();

// デフォルト設定
const DEFAULT_OUTPUT_DIR = 'docs';

// リポジトリURLからリポジトリ名を抽出
export function extractRepoName(repository) {
  try {
    // SSH URLの場合: git@github.com:user/repo.git
    if (repository.startsWith('git@')) {
      const match = repository.match(/[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
      if (match) {
        return match[2];
      }
    }
    
    // HTTPS URLの場合: https://github.com/user/repo.git
    const url = new URL(repository);
    const pathParts = url.pathname.split('/').filter(p => p);
    if (pathParts.length > 0) {
      let repoName = pathParts[pathParts.length - 1];
      // .git拡張子を除去
      if (repoName.endsWith('.git')) {
        repoName = repoName.slice(0, -4);
      }
      return repoName;
    }
  } catch (error) {
    // URL解析エラーの場合は、最後の部分を抽出
    const parts = repository.split('/');
    if (parts.length > 0) {
      let repoName = parts[parts.length - 1];
      if (repoName.endsWith('.git')) {
        repoName = repoName.slice(0, -4);
      }
      return repoName;
    }
  }
  
  return 'repository';
}

// フォルダ名を安全にする
export function sanitizeFolderName(name) {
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
    sanitized = 'repo-' + sanitized;
  }
  
  return sanitized;
}

// HTTPS URLに認証情報を挿入
function addAuthToUrl(repository) {
  // SSH URLの場合はそのまま返す
  if (repository.startsWith('git@')) {
    return repository;
  }
  
  // HTTPS URLの場合
  if (repository.startsWith('https://')) {
    // 既に認証情報が含まれている場合はそのまま返す
    // https://token@github.com のような形式をチェック
    const atIndex = repository.indexOf('@');
    const protocolIndex = repository.indexOf('://');
    if (atIndex > 0 && atIndex > protocolIndex + 3) {
      return repository;
    }
    
    // 環境変数から認証情報を取得
    const gitToken = process.env.GIT_TOKEN;
    const gitUsername = process.env.GIT_USERNAME;
    const gitPassword = process.env.GIT_PASSWORD;
    
    if (gitToken) {
      // Personal Access Tokenを使用
      // https://github.com/user/repo.git -> https://token@github.com/user/repo.git
      return repository.replace('https://', `https://${gitToken}@`);
    } else if (gitUsername && gitPassword) {
      // ユーザー名とパスワードを使用
      return repository.replace('https://', `https://${gitUsername}:${gitPassword}@`);
    }
  }
  
  return repository;
}

/** git コマンドを実行する（出力を収集して返す） */
export function runGit(args, cwd, { quiet = false } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      // shell:false — 引数を shell に解釈させない。
      // 空白を含むパス（キャッシュ先やリポジトリURL）が壊れるのを防ぐ。
      child = spawn('git', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        cwd
      });
    } catch (spawnError) {
      resolve({ ok: false, code: null, stdout: '', stderr: `spawn failed: ${spawnError.message}` });
      return;
    }

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdout += d;
      if (!quiet) process.stdout.write(d);
    });
    child.stderr.on('data', (d) => {
      stderr += d;
      if (!quiet) process.stderr.write(d);
    });

    child.on('close', (code) => resolve({ ok: code === 0, code, stdout, stderr }));
    child.on('error', (error) =>
      resolve({ ok: false, code: null, stdout, stderr: `git の実行に失敗しました: ${error.message}` })
    );
  });
}

function explainGitFailure(stderr, branch) {
  if (
    stderr.includes('Authentication failed') ||
    stderr.includes('Permission denied') ||
    stderr.includes('could not read Username') ||
    stderr.includes('could not read Password')
  ) {
    console.error(`\n💡 プライベートリポジトリの場合、認証情報の設定が必要です:`);
    console.error(`   - SSH鍵認証: SSH URLを使用 (git@github.com:user/repo.git)`);
    console.error(`   - HTTPS認証: .envファイルに GIT_TOKEN を設定`);
  }
  if (branch && stderr.includes('not found')) {
    console.error(`\n💡 指定されたブランチ "${branch}" が存在しない可能性があります。`);
  }
}

/**
 * リポジトリのキャッシュを最新にする（無ければ shallow clone、あれば fetch）。
 *
 * Issue #2 Stage 2「全削除→再クローンを廃止し、data/git-cache/<name>/ に
 * クローンを保持して差分のみ反映する」の実装。
 *
 * @returns {{ok, cacheDir, before, after, fetched, cloned, error}}
 */
export async function updateGitCache(repository, branch, cacheName, { cacheRoot } = {}) {
  const root = cacheRoot || join(__dirname, 'data', 'git-cache');
  const cacheDir = join(root, cacheName);
  const authRepository = addAuthToUrl(repository);

  await fs.mkdir(root, { recursive: true });

  const isRepo = (await runGit(['rev-parse', '--git-dir'], cacheDir, { quiet: true })).ok;

  if (!isRepo) {
    // 壊れた残骸があれば掃除してから新規クローン
    await fs.rm(cacheDir, { recursive: true, force: true }).catch(() => {});
    console.log(`📥 キャッシュを新規作成します（shallow clone）: ${cacheDir}`);

    const args = ['clone', '--depth', '1'];
    if (branch) args.push('--branch', branch);
    args.push(authRepository, cacheDir);

    const result = await runGit(args, root);
    if (!result.ok) {
      explainGitFailure(result.stderr, branch);
      return { ok: false, cacheDir, cloned: true, error: `git clone に失敗しました (code ${result.code})` };
    }
    const after = await currentCommit(cacheDir);
    return { ok: true, cacheDir, before: null, after, cloned: true, fetched: false };
  }

  // --- 既存キャッシュを差分更新する ---
  const before = await currentCommit(cacheDir);

  // shallow のまま浅く取得する（足りる場合はこれで済ませる）
  const targetBranch = branch || (await defaultBranch(cacheDir));
  console.log(`🔄 キャッシュを更新します（shallow fetch）: ${cacheDir}`);

  const fetchResult = await runGit(['fetch', '--depth', '1', 'origin', targetBranch], cacheDir);
  if (!fetchResult.ok) {
    explainGitFailure(fetchResult.stderr, branch);
    return {
      ok: false,
      cacheDir,
      before,
      error: `git fetch に失敗しました (code ${fetchResult.code})`
    };
  }

  // 取得したコミットへ強制的に合わせる（キャッシュ側のローカル変更は保持しない）
  const resetResult = await runGit(['reset', '--hard', 'FETCH_HEAD'], cacheDir);
  if (!resetResult.ok) {
    return { ok: false, cacheDir, before, error: `git reset に失敗しました (code ${resetResult.code})` };
  }
  // fetch で残った不要ファイルを掃除（.git は保持される）
  await runGit(['clean', '-fdx'], cacheDir, { quiet: true });

  const after = await currentCommit(cacheDir);
  return { ok: true, cacheDir, before, after, cloned: false, fetched: true };
}

async function currentCommit(cacheDir) {
  const result = await runGit(['rev-parse', 'HEAD'], cacheDir, { quiet: true });
  return result.ok ? result.stdout.trim() : null;
}

async function defaultBranch(cacheDir) {
  const result = await runGit(['symbolic-ref', '--short', 'HEAD'], cacheDir, { quiet: true });
  return result.ok ? result.stdout.trim() : 'HEAD';
}

/**
 * 2 つのコミット間の変更ファイル一覧を返す。
 * shallow クローンで比較できない場合は null（＝差分不明）を返す。
 */
export async function diffFiles(cacheDir, before, after) {
  if (!before || !after) return null;
  if (before === after) return { added: [], modified: [], deleted: [] };

  const result = await runGit(['diff', '--name-status', `${before}`, `${after}`], cacheDir, { quiet: true });
  if (!result.ok) return null;

  const added = [];
  const modified = [];
  const deleted = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [status, ...rest] = line.split(/\t/);
    const file = rest[rest.length - 1];
    if (status.startsWith('A')) added.push(file);
    else if (status.startsWith('D')) deleted.push(file);
    else modified.push(file);
  }
  return { added, modified, deleted };
}

/** ディレクトリ配下のファイルを相対 POSIX パスで再帰的に集める（.git を除く） */
async function collectFiles(dir, prefix = '', out = []) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === '.git') continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await collectFiles(join(dir, entry.name), relative, out);
    } else if (entry.isFile()) {
      out.push(relative);
    }
  }
  return out;
}

async function readIfExists(file) {
  try {
    return await fs.readFile(file);
  } catch {
    return null;
  }
}

/**
 * キャッシュの内容を出力先へ反映する。
 *
 * 「全削除→再クローン」をやめ、内容が同じファイルには触れない。
 * 取得元から消えたファイルだけを削除し、その一覧を必ず報告する。
 *
 * @returns {{added: string[], updated: string[], unchanged: number, deleted: string[]}}
 */
export async function mirrorCacheToOutput(cacheDir, targetDir) {
  const cacheFiles = await collectFiles(cacheDir);
  const targetFiles = new Set(await collectFiles(targetDir));

  const added = [];
  const updated = [];
  const deleted = [];
  let unchanged = 0;

  for (const relative of cacheFiles) {
    const from = join(cacheDir, relative);
    const to = join(targetDir, relative);

    const [source, current] = await Promise.all([readIfExists(from), readIfExists(to)]);
    if (source === null) continue;

    if (current === null) {
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.writeFile(to, source);
      added.push(relative);
    } else if (!source.equals(current)) {
      await fs.writeFile(to, source);
      updated.push(relative);
    } else {
      unchanged++; // 内容が同じファイルには触れない（mtime も変えない）
    }
    targetFiles.delete(relative);
  }

  // 取得元から消えたファイルを削除する
  for (const relative of targetFiles) {
    await fs.rm(join(targetDir, relative), { force: true });
    deleted.push(relative);
  }

  await removeEmptyDirs(targetDir);

  return { added, updated, unchanged, deleted };
}

/** 空になったディレクトリを片付ける（出力先直下は残す） */
async function removeEmptyDirs(dir, isRoot = true) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await removeEmptyDirs(join(dir, entry.name), false);
    }
  }
  if (!isRoot) {
    const remaining = await fs.readdir(dir).catch(() => ['keep']);
    if (remaining.length === 0) await fs.rmdir(dir).catch(() => {});
  }
}

// メイン処理
async function main() {
  const args = process.argv.slice(2);
  
  if (args.length === 0) {
    console.error('使用方法: node download-git.js <repository> [オプション]');
    console.error('');
    console.error('オプション:');
    console.error('  --branch, -b <branch>        ブランチ名 (省略時はリポジトリのデフォルトブランチ)');
    console.error('  --output-dir, -o <dir>        出力ディレクトリ (デフォルト: docs/<repo-name>)');
    console.error('');
    console.error('例:');
    console.error('  node download-git.js https://github.com/user/repo.git');
    console.error('  node download-git.js https://github.com/user/repo.git --branch develop');
    console.error('  node download-git.js git@github.com:user/repo.git --output-dir docs/my-repo');
    process.exit(1);
  }
  
  const repository = args[0];
  let branch = null;
  let outputDir = null;
  
  // オプション解析
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if ((arg === '--branch' || arg === '-b') && i + 1 < args.length) {
      branch = args[++i];
    } else if ((arg === '--output-dir' || arg === '-o') && i + 1 < args.length) {
      outputDir = args[++i];
    }
  }
  
  // 出力ディレクトリが指定されていない場合は、リポジトリ名から自動生成
  if (!outputDir) {
    const repoName = extractRepoName(repository);
    const safeRepoName = sanitizeFolderName(repoName);
    outputDir = join(DEFAULT_OUTPUT_DIR, safeRepoName);
  } else {
    // outputDirが指定されている場合、docs/プレフィックスがない場合は追加
    if (!outputDir.startsWith('docs')) {
      outputDir = join('docs', outputDir);
    }
  }
  
  const cacheName = sanitizeFolderName(extractRepoName(repository)) + (branch ? `@${sanitizeFolderName(branch)}` : '');
  const targetDir = join(__dirname, outputDir);
  const summary = newSyncSummary('git');
  summary.command = process.argv.slice(1);
  summary.options = { repository, branch: branch || null, outputDir };

  try {
    console.log('🔧 Gitリポジトリの差分取得を開始');
    console.log(`   リポジトリ: ${repository}`);
    console.log(`   ブランチ: ${branch || '(リポジトリのデフォルト)'}`);
    console.log(`   出力先: ${outputDir}\n`);

    // 1. キャッシュを最新にする（無ければ clone、あれば shallow fetch）
    const cache = await updateGitCache(repository, branch, cacheName);
    if (!cache.ok) {
      summary.fullSyncSucceeded = false;
      recordSyncResult(summary, { path: outputDir, action: 'error', error: cache.error });
      throw new Error(cache.error);
    }

    summary.repository = repository;
    summary.commitBefore = cache.before;
    summary.commitAfter = cache.after;
    summary.cacheDir = path.relative(__dirname, cache.cacheDir).replace(/\\/g, '/');
    summary.cloned = cache.cloned;

    if (!cache.cloned && cache.before === cache.after) {
      console.log(`\n⏭️  取得元に変更はありません (${cache.after?.slice(0, 8)})`);
    } else {
      console.log(`\n📌 ${cache.before ? cache.before.slice(0, 8) : '(新規)'} → ${cache.after?.slice(0, 8)}`);
    }

    // コミット間の差分（shallow で比較できない場合は null）
    summary.commitDiff = await diffFiles(cache.cacheDir, cache.before, cache.after);

    // 2. 出力先へ反映する（内容が同じファイルには触れない）
    await fs.mkdir(targetDir, { recursive: true });
    const mirror = await mirrorCacheToOutput(cache.cacheDir, targetDir);

    summary.fullSyncSucceeded = true;
    summary.fileChanges = {
      added: mirror.added.length,
      updated: mirror.updated.length,
      unchanged: mirror.unchanged,
      deleted: mirror.deleted.length
    };
    summary.deletedFiles = mirror.deleted;

    // 未変更ファイルは件数だけ計上する（リポジトリ1件で数千件になり得るため一覧化しない）
    summary.totals.skipped += mirror.unchanged;

    for (const file of mirror.added) {
      recordSyncResult(summary, { path: `${outputDir}/${file}`, action: 'create' });
    }
    for (const file of mirror.updated) {
      recordSyncResult(summary, { path: `${outputDir}/${file}`, action: 'update' });
    }
    for (const file of mirror.deleted) {
      recordSyncResult(summary, {
        path: `${outputDir}/${file}`,
        action: 'missing',
        reason: '取得元のリポジトリから削除されました'
      });
    }

    // 3. Markdown を sync-state に記録する（frontmatter は書き換えない: 次回取得で消えるため）
    await recordMarkdownFiles(targetDir, repository, cache.after);

    console.log(`\n✅ 処理が完了しました`);
    console.log(
      `   追加: ${mirror.added.length} / 更新: ${mirror.updated.length} / ` +
        `変更なし: ${mirror.unchanged} / 削除: ${mirror.deleted.length}`
    );
    console.log(`   出力先: ${outputDir}`);
    console.log(`   キャッシュ: ${summary.cacheDir}`);

    summary.finishedAt = new Date().toISOString();
    printSyncSummary(summary, writeSyncReport(summary, { label: cacheName }));
  } catch (error) {
    console.error(`\n❌ エラー: ${error.message}`);
    summary.finishedAt = new Date().toISOString();
    try {
      writeSyncReport(summary, { label: cacheName });
    } catch {
      /* レポート出力の失敗で終了コードを変えない */
    }
    process.exit(1);
  }
}

/**
 * 出力先の Markdown を sync-state に記録する。
 *
 * git クローン由来のファイルには frontmatter を書き込まない
 * （次回の取得で消えるうえ、上流リポジトリの内容と乖離するため）。
 * メタデータは DB 側だけで管理する。
 */
async function recordMarkdownFiles(targetDir, repository, commit) {
  const relativeRoot = docsRelativePath(targetDir, DOCS_DIR);
  if (relativeRoot === null) return;

  const files = (await collectFiles(targetDir)).filter((f) => f.toLowerCase().endsWith('.md'));
  const now = new Date().toISOString();

  for (const file of files) {
    const relativePath = relativeRoot ? `${relativeRoot}/${file}` : file;
    const content = await fs.readFile(join(targetDir, file), 'utf-8').catch(() => null);
    if (content === null) continue;

    const classification = classifyDocument({
      relativePath,
      frontmatter: {},
      gitOutputDirs: [`docs/${relativeRoot}`]
    });

    recordDocument({
      path: relativePath,
      source: 'git',
      managed_by: 'git-sync',
      document_type: classification.document_type,
      status: classification.status,
      url: repository,
      source_key: `git:${repository}#${file}`,
      source_updated_at: commit || null,
      source_content_hash: sha256(content),
      local_content_hash: hashBody(content),
      downloaded_at: now,
      last_checked_at: now,
      sync_status: 'synced',
      sync_error: null
    });
  }
}

// スクリプトとして直接実行されたときだけ main を走らせる
// （テストや他モジュールから updateGitCache / mirrorCacheToOutput を import できるようにするため）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
