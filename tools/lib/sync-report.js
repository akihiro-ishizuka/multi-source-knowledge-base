/**
 * 同期結果レポートの出力
 *
 * Issue #2 Stage 2「同期結果を reports/sync/ に再現可能なJSONで記録」。
 *
 * 「再現可能」とは、後から見て何が起きたかを追える形で残すこと。
 * 判定結果（action）だけでなく、その理由（reason）と実行時の指定（command / options）も残す。
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * 同期サマリを reports/sync/ に書き出す。
 * @param {Object} summary  sync-planner.newSyncSummary() が作った器
 * @param {Object} options  {reportDir, label}
 * @returns {string} 書き出したファイルパス
 */
export function writeSyncReport(summary, options = {}) {
  const reportDir = options.reportDir || path.join(ROOT, 'reports', 'sync');
  fs.mkdirSync(reportDir, { recursive: true });

  summary.finishedAt = summary.finishedAt || new Date().toISOString();

  const stamp = summary.finishedAt.replace(/[:.]/g, '-');
  const label = sanitizeLabel(options.label || summary.source);
  const file = path.join(reportDir, `sync-${summary.source}-${label}-${stamp}.json`);

  fs.writeFileSync(file, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  return file;
}

function sanitizeLabel(label) {
  return String(label)
    .replace(/[<>:"/\\|?*\s]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80) || 'sync';
}

/** 同期サマリを人間向けに1行ずつ表示する */
export function printSyncSummary(summary, reportPath) {
  const t = summary.totals;
  console.log('');
  console.log('='.repeat(60));
  console.log(`🔄 同期結果 (${summary.source})`);
  console.log(
    `   追加: ${t.added} / 更新: ${t.updated} / 変更なし等: ${t.skipped} / ` +
      `競合: ${t.conflict} / 欠落候補: ${t.missing} / エラー: ${t.error}`
  );

  if (summary.fullSyncSucceeded === false) {
    console.log('   ⚠️  全件同期が正常終了していません（欠落判定は行いません）');
  }

  const conflicts = summary.items.filter((i) => i.action === 'conflict');
  if (conflicts.length > 0) {
    console.log('\n   ⚠️  競合（取得元更新 + ローカル編集。自動上書きしていません）:');
    for (const item of conflicts.slice(0, 10)) console.log(`     ${item.path || item.filePath}`);
    if (conflicts.length > 10) console.log(`     ...他 ${conflicts.length - 10}件`);
    console.log('     取得元を優先する場合は --force を付けて再実行してください。');
  }

  const localModified = summary.items.filter((i) => i.action === 'local_modified');
  if (localModified.length > 0) {
    console.log(`\n   ℹ️  ローカル編集のため上書きしなかった文書: ${localModified.length}件`);
  }

  const missing = summary.items.filter((i) => i.action === 'missing');
  if (missing.length > 0) {
    console.log('\n   ℹ️  取得元一覧に無い文書（削除確定ではありません）:');
    for (const item of missing.slice(0, 10)) {
      console.log(`     ${item.path} — ${item.reason}`);
    }
    if (missing.length > 10) console.log(`     ...他 ${missing.length - 10}件`);
  }

  const errors = summary.items.filter((i) => i.action === 'error');
  if (errors.length > 0) {
    console.log('\n   ❌ エラー:');
    for (const item of errors.slice(0, 10)) console.log(`     ${item.path || item.title}: ${item.error}`);
  }

  if (reportPath) {
    console.log(`\n   レポート: ${path.relative(ROOT, reportPath).replace(/\\/g, '/')}`);
  }
  console.log('='.repeat(60));
}
