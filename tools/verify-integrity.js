#!/usr/bin/env node
/**
 * ローカル編集検知・取得元更新検知
 *
 * Issue #2 Stage 1。sync-state DB に記録された本文ハッシュと実ファイルを突き合わせ、
 * 「自動同期で上書きすると失われる変更」を検出する。
 *
 *   node tools/verify-integrity.js
 *   node tools/verify-integrity.js --no-update          # DB を書き換えず検査だけ
 *   node tools/verify-integrity.js --check-source esa   # esa 一覧と updated_at を比較
 *
 * 判定:
 *   ok              … DB の local_content_hash と一致
 *   modified_local  … 自動管理文書（managed_by ≠ human）の本文がローカルで変更された
 *   manual_edited   … 手書き文書が変更された（同期対象外なので警告ではない）
 *   metadata_changed… frontmatter だけ変わった（本文は不変）
 *   missing_local   … DB にあるがファイルが無い
 *   untracked       … ファイルはあるが DB に無い
 *
 * 設計原則5「削除誤判定の防止」:
 *   - ローカルにファイルが無いことは「取得元の欠落」ではない。missing_count は増やさない。
 *   - 取得元一覧に無いことも欠落確定ではない。notInListing（候補）として報告するだけで、
 *     sync_status: source_missing への遷移は行わない（Stage 2 の責務）。
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { hashBody, parseFrontmatter } from './lib/frontmatter.js';
import { isReferenceCorpus, toPosixPath } from './lib/metadata-schema.js';
import { openSyncState, DEFAULT_DB_PATH } from './lib/sync-state.js';
import { collectMarkdownFiles } from './backfill-metadata.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * DB の記録と実ファイルを突き合わせる。
 *
 * @param {Object} options
 *   docsDir      走査対象（既定 <repo>/docs）
 *   dbPath       sync-state DB
 *   updateDb     検出結果を sync_status に反映するか（既定 true）
 *   reportDir    レポート出力先（既定 <repo>/reports/verify）
 *   includeReferenceCorpus  参照コーパスも untracked 判定に含めるか（既定 false）
 *   checkSource  'esa' を渡すと取得元一覧と updated_at を比較する
 *   fetchEsaListing  テスト用の差し替え（() => Map<post_number, {updated_at}>）
 */
export async function runVerify(options = {}) {
  const docsDir = options.docsDir || path.join(ROOT, 'docs');
  const dbPath = options.dbPath || path.join(ROOT, DEFAULT_DB_PATH);
  const updateDb = options.updateDb !== false;
  const startedAt = new Date();

  if (!fs.existsSync(dbPath)) {
    throw new Error(
      `sync-state DB がありません: ${dbPath}\n先に tools/backfill-metadata.js --apply を実行してください。`
    );
  }

  const db = openSyncState(dbPath);
  const findings = [];
  const totals = {
    tracked: 0,
    ok: 0,
    modifiedLocal: 0,
    manualEdited: 0,
    metadataChanged: 0,
    missingLocal: 0,
    untracked: 0,
    remoteUpdated: 0,
    notInListing: 0,
    errors: 0,
  };

  let sourceComparison = null;

  try {
    const tracked = db.listDocuments();
    totals.tracked = tracked.length;
    const trackedPaths = new Set(tracked.map((row) => row.path));

    for (const row of tracked) {
      const absolute = path.join(docsDir, row.path);

      let content;
      try {
        content = fs.readFileSync(absolute, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') {
          totals.missingLocal++;
          findings.push({
            type: 'missing_local',
            path: row.path,
            source: row.source,
            managed_by: row.managed_by,
            note: 'DB に記録があるがローカルにファイルがありません（取得元の欠落とは限りません）',
          });
          // 設計原則5: ローカル欠落で取得元の欠落カウントを増やさない
          if (updateDb) db.upsertDocument({ path: row.path, sync_status: 'error', sync_error: 'local file missing' });
          continue;
        }
        totals.errors++;
        findings.push({ type: 'error', path: row.path, note: error.message });
        continue;
      }

      const actualBodyHash = hashBody(content);
      const expected = row.local_content_hash;

      if (!expected) {
        findings.push({
          type: 'unknown',
          path: row.path,
          note: 'local_content_hash が未記録のため比較できません',
        });
        continue;
      }

      const isManaged = row.managed_by && row.managed_by !== 'human';

      if (actualBodyHash === expected) {
        // 本文は一致。人間が frontmatter の業務状態だけ変えていないかを見る
        const fileStatus = parseFrontmatter(content).data.status;
        if (row.status && fileStatus && fileStatus !== row.status) {
          totals.metadataChanged++;
          findings.push({
            type: 'metadata_changed',
            path: row.path,
            source: row.source,
            managed_by: row.managed_by,
            note: `frontmatter の status が DB と異なります（DB: ${row.status} / ファイル: ${fileStatus}）`,
          });
          // 人間が変えた業務状態を正として DB を追従させる（設計原則1）
          if (updateDb) {
            db.upsertDocument({ path: row.path, status: fileStatus, sync_status: 'synced', sync_error: null });
          }
          continue;
        }
        totals.ok++;
        if (updateDb && isManaged && row.sync_status !== 'synced') {
          db.upsertDocument({ path: row.path, sync_status: 'synced', sync_error: null });
        }
        continue;
      }

      // 本文が変わっている
      if (isManaged) {
        totals.modifiedLocal++;
        findings.push({
          type: 'modified_local',
          path: row.path,
          source: row.source,
          managed_by: row.managed_by,
          expectedHash: expected,
          actualHash: actualBodyHash,
          note: '自動同期で上書きすると失われます',
        });
        if (updateDb) db.upsertDocument({ path: row.path, sync_status: 'modified_local' });
      } else {
        totals.manualEdited++;
        findings.push({
          type: 'manual_edited',
          path: row.path,
          source: row.source,
          managed_by: row.managed_by,
          expectedHash: expected,
          actualHash: actualBodyHash,
          note: '手書き文書のため同期対象外です',
        });
        if (updateDb) db.upsertDocument({ path: row.path, local_content_hash: actualBodyHash });
      }
    }

    // --- DB に無いファイル ---
    for (const relativePath of collectMarkdownFiles(docsDir)) {
      if (trackedPaths.has(relativePath)) continue;
      if (!options.includeReferenceCorpus && isReferenceCorpus(relativePath)) continue;
      totals.untracked++;
      findings.push({
        type: 'untracked',
        path: relativePath,
        note: 'sync-state に記録がありません（backfill 未実行、または新規に置かれたファイル）',
      });
    }

    // --- 取得元更新の検知（任意・ネットワーク） ---
    if (options.checkSource === 'esa') {
      const listing = options.fetchEsaListing
        ? await options.fetchEsaListing()
        : await fetchEsaListing();
      const esaDocs = tracked.filter((row) => row.source === 'esa' && row.post_number);
      sourceComparison = compareSourceUpdates(esaDocs, listing);
      totals.remoteUpdated = sourceComparison.remoteUpdated.length;
      totals.notInListing = sourceComparison.notInListing.length;

      for (const item of sourceComparison.remoteUpdated) {
        findings.push({
          type: 'remote_updated',
          path: item.path,
          source: 'esa',
          note: `取得元が更新されています（記録: ${item.recordedUpdatedAt} → 取得元: ${item.remoteUpdatedAt}）`,
        });
      }
      for (const item of sourceComparison.notInListing) {
        findings.push({ type: 'not_in_listing', path: item.path, source: 'esa', note: item.note });
      }
    }
  } finally {
    db.close();
  }

  const report = {
    generatedAt: startedAt.toISOString(),
    docsDir: toPosixPath(path.relative(ROOT, docsDir) || docsDir),
    dbPath: toPosixPath(path.relative(ROOT, dbPath) || dbPath),
    updateDb,
    checkSource: options.checkSource || null,
    totals,
    countsByType: countBy(findings, 'type'),
    sourceComparison,
    findings,
  };

  report.reportPath = writeReport(report, options.reportDir || path.join(ROOT, 'reports', 'verify'), startedAt);
  return report;
}

/**
 * 記録済みの updated_at と取得元一覧を比較する（純粋関数・ネットワーク非依存）。
 *
 * 設計原則5 に従い、一覧に無いものは notInListing（候補）として返すだけで、
 * ここで欠落を確定させない。
 *
 * @param {Array} tracked  DB の行（path / post_number / source_updated_at）
 * @param {Map<number, {updated_at: string}>} listing
 */
export function compareSourceUpdates(tracked, listing) {
  const remoteUpdated = [];
  const unchanged = [];
  const notInListing = [];
  const unknown = [];

  for (const row of tracked) {
    const remote = listing.get(Number(row.post_number));
    if (!remote) {
      notInListing.push({
        path: row.path,
        post_number: row.post_number,
        note:
          '取得元一覧に見つかりません（削除候補であって確定ではありません。' +
          'API失敗・ページネーション漏れ・カテゴリ移動・権限変更・WIP変化でも起こります）',
      });
      continue;
    }
    if (!row.source_updated_at) {
      unknown.push({ path: row.path, post_number: row.post_number, remoteUpdatedAt: remote.updated_at });
      continue;
    }

    const recorded = Date.parse(row.source_updated_at);
    const current = Date.parse(remote.updated_at);
    if (Number.isNaN(recorded) || Number.isNaN(current)) {
      unknown.push({ path: row.path, post_number: row.post_number, remoteUpdatedAt: remote.updated_at });
    } else if (current > recorded) {
      remoteUpdated.push({
        path: row.path,
        post_number: row.post_number,
        recordedUpdatedAt: row.source_updated_at,
        remoteUpdatedAt: remote.updated_at,
      });
    } else {
      unchanged.push({ path: row.path, post_number: row.post_number });
    }
  }

  return { remoteUpdated, unchanged, notInListing, unknown };
}

/**
 * esa の全記事一覧を取得して Map<post_number, {updated_at}> を返す。
 * ページネーションが途中で切れた場合は例外にする（欠落と誤認させないため）。
 */
async function fetchEsaListing() {
  const team = process.env.ESA_TEAM_NAME;
  const token = process.env.ESA_ACCESS_TOKEN;
  if (!team || !token) {
    throw new Error('ESA_TEAM_NAME / ESA_ACCESS_TOKEN が未設定のため取得元を確認できません');
  }

  const { default: fetch } = await import('node-fetch');
  const listing = new Map();
  let page = 1;

  while (page) {
    const url = `https://api.esa.io/v1/teams/${team}/posts?per_page=100&page=${page}`;
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) {
      throw new Error(
        `esa 一覧の取得に失敗しました (page ${page}): ${response.status} ${response.statusText}\n` +
          '一覧が不完全な状態で欠落判定を行わないため中断します。'
      );
    }
    const data = await response.json();
    for (const post of data.posts || []) {
      listing.set(post.number, { updated_at: post.updated_at });
    }
    page = data.next_page;
  }

  return listing;
}

function countBy(items, key) {
  const counts = {};
  for (const item of items) {
    counts[item[key]] = (counts[item[key]] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]));
}

function writeReport(report, reportDir, startedAt) {
  fs.mkdirSync(reportDir, { recursive: true });
  const stamp = startedAt.toISOString().replace(/[:.]/g, '-');
  const file = path.join(reportDir, `verify-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + '\n', 'utf8');
  return file;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-update') options.updateDb = false;
    else if (arg === '--check-source') options.checkSource = argv[++i];
    else if (arg === '--docs-dir') options.docsDir = argv[++i];
    else if (arg === '--db') options.dbPath = argv[++i];
    else if (arg === '--report-dir') options.reportDir = argv[++i];
    else if (arg === '--include-reference') options.includeReferenceCorpus = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else {
      console.error(`❌ 不明なオプション: ${arg}`);
      options.help = true;
    }
  }
  return options;
}

function printUsage() {
  console.log(`ローカル編集検知・取得元更新検知

使用方法:
  node tools/verify-integrity.js [オプション]

オプション:
  --no-update            検査のみ行い sync_status を書き換えない
  --check-source esa     esa の記事一覧と updated_at を比較する（要 .env）
  --include-reference    参照コーパスも untracked 判定に含める
  --docs-dir <dir>       走査対象（既定 docs）
  --db <path>            sync-state DB（既定 ${DEFAULT_DB_PATH}）
  --report-dir <dir>     レポート出力先（既定 reports/verify）

先に tools/backfill-metadata.js --apply で DB を作成しておく必要があります。`);
}

function printSummary(report) {
  const t = report.totals;
  console.log('');
  console.log('='.repeat(60));
  console.log('🔍 整合性検査');
  console.log(`   記録済み: ${t.tracked}件 / 一致: ${t.ok}件`);
  if (t.modifiedLocal > 0) console.log(`   ⚠️  自動管理文書のローカル編集: ${t.modifiedLocal}件（同期で失われます）`);
  if (t.metadataChanged > 0) console.log(`   ℹ️  メタデータのみ変更: ${t.metadataChanged}件`);
  if (t.manualEdited > 0) console.log(`   ℹ️  手書き文書の変更: ${t.manualEdited}件（同期対象外）`);
  if (t.missingLocal > 0) console.log(`   ⚠️  ローカルに無い: ${t.missingLocal}件`);
  if (t.untracked > 0) console.log(`   ℹ️  DB に無い: ${t.untracked}件`);
  if (report.checkSource) {
    console.log(`   取得元更新: ${t.remoteUpdated}件 / 一覧不在（候補）: ${t.notInListing}件`);
  }
  if (t.errors > 0) console.log(`   ❌ エラー: ${t.errors}件`);

  const shown = report.findings.filter((f) => f.type === 'modified_local').slice(0, 10);
  if (shown.length > 0) {
    console.log('\n   ローカル編集された自動管理文書（先頭10件）:');
    for (const f of shown) console.log(`     ${f.path}`);
  }

  console.log(`\n   レポート: ${toPosixPath(path.relative(ROOT, report.reportPath))}`);
  console.log('='.repeat(60));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    process.exit(0);
  }

  const report = await runVerify(options);
  printSummary(report);
  process.exit(report.totals.modifiedLocal > 0 || report.totals.errors > 0 ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('❌ エラー:', error.message);
    if (process.env.DEBUG) console.error(error.stack);
    process.exit(1);
  });
}
