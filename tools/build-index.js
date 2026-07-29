#!/usr/bin/env node
/**
 * 検索索引の構築
 *
 *   node tools/build-index.js                      # FTS5 のみ（課金なし）
 *   node tools/build-index.js --tokenizer trigram  # 特定の tokenizer だけ張る
 *   node tools/build-index.js --limit 200          # 動作確認用
 *
 * 埋め込みの生成は tools/embed-index.js（課金あり）で別途行う。
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { openSyncState, DEFAULT_DB_PATH } from './lib/sync-state.js';
import {
  openIndex,
  buildIndex,
  indexDocument,
  rebuildFts,
  indexStatus,
  DEFAULT_INDEX_PATH,
  DEFAULT_TOKENIZERS,
} from './lib/indexer.js';
import { selectB32docTargets } from './lib/b32doc-filter.js';

/** 参照コーパス（B32doc）の索引。実務資料とは別 DB に持つ（Stage 4 の実測による） */
const REFERENCE_INDEX_PATH = 'data/reference-index.sqlite';
const B32DOC_ROOT = 'docs/knowledge/B32doc/md_out/online/Japanese';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const options = { tokenizers: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tokenizer') options.tokenizers.push(argv[++i]);
    else if (arg === '--index') options.indexPath = argv[++i];
    else if (arg === '--db') options.dbPath = argv[++i];
    else if (arg === '--docs-dir') options.docsDir = argv[++i];
    else if (arg === '--max-tokens') options.maxTokens = Number(argv[++i]);
    else if (arg === '--limit') options.limit = Number(argv[++i]);
    else if (arg === '--rebuild') options.rebuild = true;
    else if (arg === '--reference') options.reference = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else {
      console.error(`❌ 不明なオプション: ${arg}`);
      options.help = true;
    }
  }
  return options;
}

function printUsage() {
  console.log(`検索索引の構築

使用方法:
  node tools/build-index.js [オプション]

オプション:
  --tokenizer <name>   FTS5 tokenizer（複数指定可。既定 ${DEFAULT_TOKENIZERS.join(' / ')}）
  --index <path>       索引 DB（既定 ${DEFAULT_INDEX_PATH}）
  --db <path>          sync-state DB（既定 ${DEFAULT_DB_PATH}）
  --docs-dir <dir>     走査対象（既定 docs）
  --max-tokens <n>     チャンクの目安トークン数（既定 800）
  --limit <n>          処理件数の上限
  --rebuild            索引を作り直す（既存 DB を削除してから構築）
  --reference          参照コーパス（B32doc）を data/reference-index.sqlite に索引する
                       実務資料とは別 DB。kb-search の corpus: "reference" で引ける

埋め込みは含みません（tools/embed-index.js で別途生成）。`);
}

/**
 * 参照コーパス（B32doc）を別 DB に索引する。
 *
 * 実務資料と同じ DB に入れても精度は変わらず、索引時間が2.4倍・
 * DBサイズが +155MB になるだけだった（Stage 4 の実測）。別に持つ。
 */
async function buildReferenceIndex(options) {
  const docsDir = options.docsDir || path.join(ROOT, 'docs');
  const indexPath = options.indexPath || path.join(ROOT, REFERENCE_INDEX_PATH);
  const tokenizers = options.tokenizers.length > 0 ? options.tokenizers : DEFAULT_TOKENIZERS;

  if (options.rebuild) {
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(indexPath + suffix, { force: true });
    console.log('🗑️  既存の参照索引を削除しました');
  }

  console.log('📚 参照コーパス（B32doc）を索引します');
  console.log(`   索引: ${path.relative(ROOT, indexPath).replace(/\\/g, '/')}`);

  const scanStarted = Date.now();
  const { targets, scanned, excluded } = selectB32docTargets(path.join(ROOT, B32DOC_ROOT), {
    docsDir,
    limit: options.limit,
  });
  console.log(
    `   走査 ${scanned.toLocaleString()}件 → 索引対象 ${targets.length.toLocaleString()}件` +
      `（${((Date.now() - scanStarted) / 1000).toFixed(1)}秒）`
  );
  console.log(`   除外: ${JSON.stringify(excluded)}\n`);

  const db = openIndex(indexPath, { tokenizers });
  try {
    const startedAt = Date.now();
    let chunks = 0;
    let done = 0;

    for (const target of targets) {
      const result = indexDocument(db, {
        row: target,
        content: target.content,
        canonicalPath: target.path,
        chunkOptions: options.maxTokens ? { maxTokens: options.maxTokens } : undefined,
      });
      chunks += result.chunks;
      if (++done % 2000 === 0) console.log(`   ${done}件処理（チャンク ${chunks}）`);
    }
    rebuildFts(db, db.tokenizers);

    const status = indexStatus(db);
    console.log('\n' + '='.repeat(60));
    console.log('✅ 参照索引の構築が完了しました');
    console.log(`   文書: ${status.documents}件 / チャンク: ${status.chunks}件`);
    console.log(`   所要時間: ${((Date.now() - startedAt) / 1000).toFixed(1)}秒`);
    console.log(`   DBサイズ: ${(fs.statSync(indexPath).size / 1024 / 1024).toFixed(1)} MB`);
    console.log('\n   kb-search MCP から corpus: "reference" で検索できます。');
    console.log('='.repeat(60));
  } finally {
    db.close();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    process.exit(0);
  }

  if (options.reference) {
    await buildReferenceIndex(options);
    return;
  }

  const docsDir = options.docsDir || path.join(ROOT, 'docs');
  const indexPath = options.indexPath || path.join(ROOT, DEFAULT_INDEX_PATH);
  const dbPath = options.dbPath || path.join(ROOT, DEFAULT_DB_PATH);
  const tokenizers = options.tokenizers.length > 0 ? options.tokenizers : DEFAULT_TOKENIZERS;

  if (!fs.existsSync(dbPath)) {
    console.error(`❌ sync-state DB がありません: ${dbPath}`);
    console.error('   先に tools/backfill-metadata.js --apply を実行してください。');
    process.exit(1);
  }

  if (options.rebuild) {
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(indexPath + suffix, { force: true });
    }
    console.log('🗑️  既存の索引を削除しました');
  }

  const syncState = openSyncState(dbPath);
  const db = openIndex(indexPath, { tokenizers });

  console.log('📚 索引を構築します');
  console.log(`   索引: ${path.relative(ROOT, indexPath).replace(/\\/g, '/')}`);
  console.log(`   tokenizer: ${db.tokenizers.join(' / ')}`);
  console.log(`   チャンク目安: ${options.maxTokens || 800} トークン\n`);

  try {
    const totals = buildIndex({
      docsDir,
      syncState,
      db,
      tokenizers: db.tokenizers,
      chunkOptions: options.maxTokens ? { maxTokens: options.maxTokens } : undefined,
      limit: options.limit,
      onProgress: (t) => console.log(`   ${t.scanned}件処理（チャンク ${t.chunks}）`),
    });

    const status = indexStatus(db);
    const sizeMb = (fs.statSync(indexPath).size / 1024 / 1024).toFixed(1);

    console.log('\n' + '='.repeat(60));
    console.log('✅ 索引構築が完了しました');
    console.log(`   走査: ${totals.scanned}件`);
    console.log(`   追加: ${totals.added} / 更新: ${totals.updated} / 変更なし: ${totals.unchanged}`);
    console.log(`   索引から削除: ${totals.removed} / ファイル欠落: ${totals.missing}`);
    console.log(`   文書: ${status.documents}件 / チャンク: ${status.chunks}件`);
    console.log(`   所要時間: ${(totals.elapsedMs / 1000).toFixed(1)}秒`);
    console.log(`   DBサイズ: ${sizeMb} MB`);
    console.log('='.repeat(60));
  } finally {
    db.close();
    syncState.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('❌ エラー:', error.message);
    if (process.env.DEBUG) console.error(error.stack);
    process.exit(1);
  });
}
