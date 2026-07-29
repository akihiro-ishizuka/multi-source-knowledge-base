#!/usr/bin/env node
/**
 * 既存文書へのメタデータ補完（backfill）
 *
 * Issue #2 Stage 1。dry-run で分類結果と根拠を出し、人間が確認してから apply する。
 *
 *   node tools/backfill-metadata.js --dry-run
 *   node tools/backfill-metadata.js --apply --backup-dir bk/backfill-20260729
 *   node tools/backfill-metadata.js --dry-run --include チーム内定例 --exclude Archived
 *
 * 安全側の設計:
 *   - 既定は dry-run。--apply を明示しない限りファイルにも DB にも書かない。
 *   - 書き込むのは source / managed_by / document_type / status の 4 キーのみ。
 *     既に値があるキーには触れない（人間が決めた値を機械が上書きしない）。
 *   - 参照コーパス（B32doc / catiadoc 等）と git クローン由来は Markdown を書き換えず
 *     DB 側にだけ記録する（設計原則7 / git は次回クローンで消えるため）。
 *   - 書き込み後に必ずファイルを読み直して本文ハッシュを照合し、
 *     一致しなければその場で元に戻す（受入条件2）。
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { parseFrontmatter, setFrontmatterValues, hashBody } from './lib/frontmatter.js';
import {
  BACKFILL_KEYS,
  classifyDocument,
  isReferenceCorpus,
  resolveBatchOutputDirs,
  resolveGitOutputDirs,
  toPosixPath,
  validateMetadata,
} from './lib/metadata-schema.js';
import { openSyncState, DEFAULT_DB_PATH } from './lib/sync-state.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** docs 配下の .md を相対 POSIX パスで再帰的に集める */
export function collectMarkdownFiles(docsDir) {
  const results = [];
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), relative);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        results.push(relative);
      }
    }
  };
  walk(docsDir, '');
  results.sort();
  return results;
}

function matchesPrefix(relativePath, prefix) {
  const p = toPosixPath(prefix).replace(/^docs\//, '').replace(/\/$/, '');
  if (!p || p === '.') return true;
  return relativePath === p || relativePath.startsWith(p + '/');
}

/**
 * 1 文書分の処理計画を作る（ファイルは書かない）。
 * @returns {{path, action: 'write'|'db-only'|'unchanged'|'error', ...}}
 */
export function planDocument({ relativePath, content, gitOutputDirs }) {
  const fm = parseFrontmatter(content);
  const classification = classifyDocument({
    relativePath,
    frontmatter: fm.data,
    gitOutputDirs,
  });

  const desired = {
    source: classification.source,
    managed_by: classification.managed_by,
    document_type: classification.document_type,
    status: classification.status,
  };

  const validation = validateMetadata(desired);
  const preview = setFrontmatterValues(content, desired);

  // 参照コーパスと git クローン由来は Markdown を書き換えない
  const dbOnly = isReferenceCorpus(relativePath) || classification.source === 'git';

  let action;
  if (dbOnly) action = 'db-only';
  else if (preview.changed) action = 'write';
  else action = 'unchanged';

  return {
    path: relativePath,
    action,
    ...desired,
    added: preview.added,
    updated: preview.updated,
    skipped: preview.skipped,
    createdFrontmatter: preview.created,
    reasons: classification.reasons,
    conflict: classification.conflict,
    validationErrors: validation.errors,
    title: typeof fm.data.title === 'string' ? fm.data.title : null,
    url: typeof fm.data.url === 'string' ? fm.data.url : null,
    category: typeof fm.data.category === 'string' ? fm.data.category : null,
    postNumber: Number.isFinite(Number(fm.data.post_number)) ? Number(fm.data.post_number) : null,
    sourceUpdatedAt: typeof fm.data.updated_at === 'string' ? fm.data.updated_at : null,
    bodyHash: hashBody(content),
    nextContent: preview.text,
  };
}

/**
 * backfill を実行する。
 *
 * @param {Object} options
 *   docsDir      走査対象（既定 <repo>/docs）
 *   dbPath       sync-state DB（既定 <repo>/data/sync-state.sqlite）
 *   apply        true でファイル/DB に書き込む（既定 false = dry-run）
 *   include      対象に含めるパス接頭辞（docs/ 相対）。指定時は既定の除外を適用しない
 *   exclude      対象から外すパス接頭辞
 *   backupDir    書き換え前ファイルの保全先（apply 時のみ）
 *   reportDir    レポート出力先（既定 <repo>/reports/backfill）
 *   batchConfigs git 出力先の解決に使う（既定 batch-config.js）
 *   limit        処理件数の上限（動作確認用）
 */
export async function runBackfill(options = {}) {
  const docsDir = options.docsDir || path.join(ROOT, 'docs');
  const apply = options.apply === true;
  const include = (options.include || []).filter(Boolean);
  const explicitExclude = (options.exclude || []).filter(Boolean);
  const startedAt = new Date();

  const batchConfigs = options.batchConfigs ?? (await loadBatchConfigs());
  const gitOutputDirs = resolveGitOutputDirs(batchConfigs);

  // --include を明示した場合は既定の除外を適用しない（参照コーパスも DB 記録できるようにする）
  const defaultExclude =
    include.length > 0 ? [] : ['knowledge/B32doc', 'knowledge/catiadoc', 'knowledge/generated', ...gitOutputDirs];
  const exclude = [...defaultExclude, ...explicitExclude];

  const allFiles = collectMarkdownFiles(docsDir);
  let targets = allFiles.filter((f) => {
    if (include.length > 0 && !include.some((p) => matchesPrefix(f, p))) return false;
    if (exclude.some((p) => matchesPrefix(f, p))) return false;
    return true;
  });
  if (Number.isFinite(options.limit) && options.limit > 0) {
    targets = targets.slice(0, options.limit);
  }

  const entries = [];
  const totals = {
    scanned: 0,
    willWrite: 0,
    written: 0,
    unchanged: 0,
    dbOnly: 0,
    conflicts: 0,
    bodyHashMismatch: 0,
    errors: 0,
  };
  const errors = [];

  const db = apply ? openSyncState(options.dbPath || path.join(ROOT, DEFAULT_DB_PATH)) : null;
  const backupDir = apply && options.backupDir ? options.backupDir : null;

  try {
    for (const relativePath of targets) {
      const absolute = path.join(docsDir, relativePath);
      totals.scanned++;

      let plan;
      try {
        const content = fs.readFileSync(absolute, 'utf8');
        plan = planDocument({ relativePath, content, gitOutputDirs });

        if (plan.action === 'write') totals.willWrite++;
        if (plan.action === 'unchanged') totals.unchanged++;
        if (plan.action === 'db-only') totals.dbOnly++;
        if (plan.conflict) totals.conflicts++;

        if (apply) {
          if (plan.action === 'write') {
            if (backupDir) {
              const backupPath = path.join(backupDir, relativePath);
              fs.mkdirSync(path.dirname(backupPath), { recursive: true });
              fs.writeFileSync(backupPath, content);
            }

            fs.writeFileSync(absolute, plan.nextContent);

            // 受入条件2: 書き込み後に読み直して本文ハッシュを照合する
            const written = fs.readFileSync(absolute, 'utf8');
            const afterHash = hashBody(written);
            if (afterHash !== plan.bodyHash) {
              fs.writeFileSync(absolute, content); // その場で復旧
              totals.bodyHashMismatch++;
              totals.errors++;
              errors.push({ path: relativePath, error: '本文ハッシュ不一致のため書き込みを取り消しました' });
              plan.action = 'error';
            } else {
              totals.written++;
            }
          }

          if (plan.action !== 'error') {
            const localHash = plan.action === 'write' ? plan.bodyHash : hashBody(content);
            db.upsertDocument({
              path: relativePath,
              source: plan.source,
              managed_by: plan.managed_by,
              document_type: plan.document_type,
              status: plan.status,
              title: plan.title,
              url: plan.url,
              category: plan.category,
              post_number: plan.postNumber,
              source_key: sourceKeyFor(plan),
              source_updated_at: plan.sourceUpdatedAt,
              local_content_hash: localHash,
              last_checked_at: startedAt.toISOString(),
              sync_status: 'synced',
            });
          }
        }
      } catch (error) {
        totals.errors++;
        errors.push({ path: relativePath, error: error.message });
        plan = plan || { path: relativePath, action: 'error', reasons: [], added: [], updated: [] };
        plan.action = 'error';
      }

      // レポートには nextContent（全文）を含めない
      const { nextContent, ...reportable } = plan;
      entries.push(reportable);
    }
  } finally {
    if (db) db.close();
  }

  if (apply) totals.willWrite = 0;

  const report = {
    generatedAt: startedAt.toISOString(),
    mode: apply ? 'apply' : 'dry-run',
    docsDir: toPosixPath(path.relative(ROOT, docsDir) || docsDir),
    options: { include, exclude, backupDir, limit: options.limit ?? null },
    totals,
    countsBySource: countBy(entries, 'source'),
    countsByDocumentType: countBy(entries, 'document_type'),
    countsByStatus: countBy(entries, 'status'),
    countsByAction: countBy(entries, 'action'),
    reasonCounts: countReasons(entries),
    conflicts: entries.filter((e) => e.conflict).map((e) => ({ path: e.path, reasons: e.reasons })),
    validationErrors: entries
      .filter((e) => e.validationErrors && e.validationErrors.length > 0)
      .map((e) => ({ path: e.path, errors: e.validationErrors })),
    errors,
    // 自動同期の出力先配下にある manual 文書。同期対象と同じ場所にあるため
    // 「本当に手書きか / 同期漏れか」を人間が判断できるよう明示する。
    manualUnderSyncRoots: findManualUnderSyncRoots(entries, batchConfigs),
    skippedFilesTotal: allFiles.length - targets.length,
    entries,
  };

  report.backupDir = backupDir ? toPosixPath(path.relative(ROOT, backupDir) || backupDir) : null;
  report.reportPath = writeReport(report, options.reportDir || path.join(ROOT, 'reports', 'backfill'), startedAt);

  return report;
}

function sourceKeyFor(plan) {
  if (plan.source === 'esa' && plan.postNumber) return `esa:${plan.postNumber}`;
  if (plan.source === 'web' && plan.url) return `web:${plan.url}`;
  if (plan.source === 'git') return `git:${plan.path}`;
  return null;
}

/**
 * manual と判定された文書のうち、esa/web バッチの出力先配下にあるものを列挙する。
 * 「esa 形式の frontmatter を持つが post_number が無いローカル下書き」がここに出る。
 */
function findManualUnderSyncRoots(entries, batchConfigs) {
  const roots = resolveBatchOutputDirs(batchConfigs)
    .filter((b) => b.type !== 'git')
    .map((b) => ({ ...b, prefix: b.dir.replace(/^docs\//, '') }));

  const results = [];
  for (const entry of entries) {
    if (entry.source !== 'manual') continue;
    const root = roots.find((r) => entry.path === r.prefix || entry.path.startsWith(r.prefix + '/'));
    if (root) results.push({ path: entry.path, batch: root.name, batchType: root.type });
  }
  return results;
}

function countBy(entries, key) {
  const counts = {};
  for (const entry of entries) {
    const value = entry[key] ?? '(none)';
    counts[value] = (counts[value] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]));
}

function countReasons(entries) {
  const counts = {};
  for (const entry of entries) {
    for (const reason of entry.reasons || []) {
      // 「post_number=4744 → esa」のような可変部分をまとめる
      const key = reason.replace(/=\S+/g, '=*');
      counts[key] = (counts[key] || 0) + 1;
    }
  }
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]));
}

function writeReport(report, reportDir, startedAt) {
  fs.mkdirSync(reportDir, { recursive: true });
  const stamp = startedAt.toISOString().replace(/[:.]/g, '-');
  const file = path.join(reportDir, `backfill-${report.mode}-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + '\n', 'utf8');
  return file;
}

async function loadBatchConfigs() {
  try {
    const module = await import(pathToFileURL(path.join(ROOT, 'batch-config.js')).href);
    return module.batchConfigs || {};
  } catch (error) {
    console.error(`⚠️  batch-config.js を読み込めませんでした（git 判定を行いません）: ${error.message}`);
    return {};
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { apply: false, include: [], exclude: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--dry-run') options.apply = false;
    else if (arg === '--include') options.include.push(argv[++i]);
    else if (arg === '--exclude') options.exclude.push(argv[++i]);
    else if (arg === '--backup-dir') options.backupDir = argv[++i];
    else if (arg === '--docs-dir') options.docsDir = argv[++i];
    else if (arg === '--db') options.dbPath = argv[++i];
    else if (arg === '--report-dir') options.reportDir = argv[++i];
    else if (arg === '--limit') options.limit = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else {
      console.error(`❌ 不明なオプション: ${arg}`);
      options.help = true;
    }
  }
  return options;
}

function printUsage() {
  console.log(`既存文書へのメタデータ補完（backfill）

使用方法:
  node tools/backfill-metadata.js --dry-run [オプション]
  node tools/backfill-metadata.js --apply --backup-dir <dir> [オプション]

オプション:
  --dry-run             分類結果のみ出力（既定）
  --apply               ファイルと sync-state DB に書き込む
  --include <prefix>    対象を絞る（docs/ 相対・複数指定可）
                        ※指定すると既定の除外（B32doc/catiadoc/generated/git出力先）を適用しない
  --exclude <prefix>    対象から外す（複数指定可）
  --backup-dir <dir>    書き換え前のファイルを保全する（apply 時のみ）
  --docs-dir <dir>      走査対象（既定 docs）
  --db <path>           sync-state DB（既定 ${DEFAULT_DB_PATH}）
  --report-dir <dir>    レポート出力先（既定 reports/backfill）
  --limit <n>           処理件数の上限

書き込むキー: ${BACKFILL_KEYS.join(' / ')}（既に値があるキーには触れません）`);
}

function printSummary(report) {
  const t = report.totals;
  console.log('');
  console.log('='.repeat(60));
  console.log(`📋 backfill (${report.mode})`);
  console.log(`   走査: ${t.scanned}件 / 対象外: ${report.skippedFilesTotal}件`);
  if (report.mode === 'dry-run') {
    console.log(`   変更予定: ${t.willWrite}件 / 変更不要: ${t.unchanged}件 / DBのみ: ${t.dbOnly}件`);
  } else {
    console.log(`   書き込み: ${t.written}件 / 変更不要: ${t.unchanged}件 / DBのみ: ${t.dbOnly}件`);
  }
  if (t.conflicts > 0) console.log(`   ⚠️  既存値と推定の食い違い: ${t.conflicts}件`);
  if (t.bodyHashMismatch > 0) console.log(`   ❌ 本文ハッシュ不一致（書き込み取消）: ${t.bodyHashMismatch}件`);
  if (t.errors > 0) console.log(`   ❌ エラー: ${t.errors}件`);

  console.log('\n   由来:', formatCounts(report.countsBySource));
  console.log('   種類:', formatCounts(report.countsByDocumentType));
  console.log('   状態:', formatCounts(report.countsByStatus));

  console.log('\n   分類根拠の内訳:');
  for (const [reason, count] of Object.entries(report.reasonCounts).slice(0, 12)) {
    console.log(`     ${String(count).padStart(6)}  ${reason}`);
  }

  if (report.conflicts.length > 0) {
    console.log('\n   ⚠️  食い違いのある文書（先頭10件）:');
    for (const c of report.conflicts.slice(0, 10)) {
      console.log(`     ${c.path}`);
      for (const r of c.reasons.filter((r) => r.includes('優先'))) console.log(`        ${r}`);
    }
  }

  if (report.manualUnderSyncRoots.length > 0) {
    console.log(
      `\n   ℹ️  自動同期の出力先にある manual 文書: ${report.manualUnderSyncRoots.length}件` +
        '（esa 形式だが post_number が無いローカル下書きの可能性。同期対象外のままになります）'
    );
    for (const m of report.manualUnderSyncRoots.slice(0, 10)) {
      console.log(`     [${m.batch}] ${m.path}`);
    }
  }

  if (report.errors.length > 0) {
    console.log('\n   ❌ エラー（先頭10件）:');
    for (const e of report.errors.slice(0, 10)) console.log(`     ${e.path}: ${e.error}`);
  }

  console.log(`\n   レポート: ${toPosixPath(path.relative(ROOT, report.reportPath))}`);
  if (report.mode === 'dry-run') {
    console.log('\n   内容を確認したら --apply で適用してください（--backup-dir の併用を推奨）。');
  }
  console.log('='.repeat(60));
}

function formatCounts(counts) {
  const entries = Object.entries(counts);
  if (entries.length === 0) return '(なし)';
  return entries.map(([k, v]) => `${k}=${v}`).join(' / ');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    process.exit(options.help === true && process.argv.length > 2 ? 0 : 0);
  }

  const report = await runBackfill(options);
  printSummary(report);
  process.exit(report.totals.errors > 0 ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('❌ エラー:', error.message);
    if (process.env.DEBUG) console.error(error.stack);
    process.exit(1);
  });
}
