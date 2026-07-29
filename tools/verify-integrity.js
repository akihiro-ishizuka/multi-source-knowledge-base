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
import { sanitizeCategoryPath, sanitizeFileName } from '../download-article.js';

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
    orphans: 0,
    orphansUndecidable: 0,
    errors: 0,
  };

  let sourceComparison = null;
  let orphanCandidates = [];
  const pruned = [];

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

    // --- リネーム・カテゴリ移動による取り残しの検出 ---
    orphanCandidates = findOrphanCandidates(tracked, (relativePath) => {
      try {
        return fs.readFileSync(path.join(docsDir, relativePath), 'utf8');
      } catch {
        return null;
      }
    });
    // 取得元に聞けるなら推測ではなく事実で確定させる
    if (options.checkSource === 'esa' && orphanCandidates.length > 0) {
      const fetchPost = options.fetchEsaPost || fetchEsaPost;
      await resolveOrphansWithSource(orphanCandidates, fetchPost);
    }

    totals.orphans = orphanCandidates.reduce((n, c) => n + c.orphans.length, 0);
    totals.orphansUndecidable = orphanCandidates.filter((c) => !c.keeper).length;

    for (const candidate of orphanCandidates) {
      for (const orphanPath of candidate.orphans) {
        findings.push({
          type: 'orphan',
          path: orphanPath,
          post_number: candidate.post_number,
          keeper: candidate.keeper,
          sameContent: candidate.sameContent,
          note:
            `同じ記事 #${candidate.post_number} が ${candidate.root} 配下の複数パスにあります。` +
            `現行は ${candidate.keeper} とみなしました` +
            (candidate.sameContent ? '（本文は同一）' : '（本文が異なり、この旧パスは古い版です）'),
        });
      }
      if (!candidate.keeper) {
        findings.push({
          type: 'orphan_undecidable',
          path: candidate.files.map((f) => f.path).join(' | '),
          post_number: candidate.post_number,
          note: candidate.reason,
        });
      }
    }

    // --- 取り残しの削除（明示指定時のみ）---
    if (options.pruneOrphans) {
      for (const candidate of orphanCandidates) {
        for (const orphanPath of candidate.orphans) {
          try {
            fs.rmSync(path.join(docsDir, orphanPath), { force: true });
            db.deleteDocument(orphanPath);
            pruned.push(orphanPath);
            console.log(`🗑️  取り残しを削除しました: ${orphanPath}`);
          } catch (error) {
            totals.errors++;
            findings.push({ type: 'error', path: orphanPath, note: `削除に失敗: ${error.message}` });
          }
        }
      }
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
    orphanCandidates,
    pruned,
    findings,
  };

  report.reportPath = writeReport(report, options.reportDir || path.join(ROOT, 'reports', 'verify'), startedAt);
  return report;
}

/**
 * 同じ記事が同一バッチ出力先の複数パスに存在する状態を検出する。
 *
 * esa でカテゴリ名を変更したり記事を移動すると、新しいパスに保存される一方で
 * 旧パスのファイルが残る。同期は post_number が一覧にあることしか見ないため、
 * 旧パスを「存在する」と判定してしまい、古い内容が残り続ける。
 *
 * ここでは「同一バッチ出力先の中に、同じ post_number のファイルが複数ある」ものを
 * 候補として挙げる。どれが現行かは updated_at（新しい方）で判断し、
 * 判断できない場合は keeper を null にして人間の確認に回す。
 *
 * @param {Array} tracked  DB の行
 * @param {(p: string) => (string|null)} readFile  本文取得（テスト差し替え用）
 */
export function findOrphanCandidates(tracked, readFile) {
  // バッチ出力先 → post_number → 行 の二段で束ねる
  const groups = new Map();
  for (const row of tracked) {
    if (!row.post_number) continue;
    const root = String(row.path).split('/')[0];
    if (!groups.has(root)) groups.set(root, new Map());
    const byPost = groups.get(root);
    if (!byPost.has(row.post_number)) byPost.set(row.post_number, []);
    byPost.get(row.post_number).push(row);
  }

  const candidates = [];
  for (const [root, byPost] of groups) {
    for (const [postNumber, rows] of byPost) {
      if (rows.length < 2) continue;

      const detailed = rows.map((row) => {
        const content = readFile(row.path);
        const data = content === null ? {} : parseFrontmatter(content).data;
        return {
          path: row.path,
          updated_at: typeof data.updated_at === 'string' ? data.updated_at : null,
          category: typeof data.category === 'string' ? data.category : null,
          downloaded_at: row.downloaded_at || null,
          bodyHash: content === null ? null : hashBody(content),
          exists: content !== null,
        };
      });

      // 現行として残すもの: updated_at が最新 → 同点なら downloaded_at が最新
      const sorted = [...detailed].sort((a, b) => {
        const byUpdated = String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
        if (byUpdated !== 0) return byUpdated;
        return String(b.downloaded_at || '').localeCompare(String(a.downloaded_at || ''));
      });

      const top = sorted[0];
      const allTied = sorted.every(
        (d) => d.updated_at === top.updated_at && d.downloaded_at === top.downloaded_at
      );
      // 決め手が無い（全て同着）場合は人間の確認に回す
      const keeper = allTied ? null : top.path;

      candidates.push({
        post_number: Number(postNumber),
        root,
        keeper,
        sameContent: new Set(detailed.map((d) => d.bodyHash)).size === 1,
        files: detailed,
        orphans: keeper ? detailed.filter((d) => d.path !== keeper).map((d) => d.path) : [],
        reason: keeper
          ? 'updated_at / downloaded_at が新しいものを現行とみなしました'
          : '全て同着で現行を機械判断できません。取得元を確認してください',
      });
    }
  }

  return candidates.sort((a, b) => a.root.localeCompare(b.root) || a.post_number - b.post_number);
}

/**
 * 取得元に現在のカテゴリを問い合わせて、どのパスが現行かを確定させる。
 *
 * ローカルの updated_at / downloaded_at だけでは決まらない（同着になる）ことが多い。
 * esa は記事ごとに現在の category を返すので、そこから保存先パスを再計算すれば
 * 「どれが現行でどれが取り残しか」を推測ではなく事実として決められる。
 *
 * @param {Array} candidates findOrphanCandidates の結果
 * @param {(postNumber:number)=>Promise<{name:string,category:string}|null>} fetchPost
 */
export async function resolveOrphansWithSource(candidates, fetchPost) {
  for (const candidate of candidates) {
    let post;
    try {
      post = await fetchPost(candidate.post_number);
    } catch (error) {
      candidate.reason = `取得元への問い合わせに失敗したため判断を保留します: ${error.message}`;
      candidate.keeper = null;
      candidate.orphans = [];
      continue;
    }

    if (!post) {
      // 取得元に無い＝削除された可能性。ここでは消さず保留する（設計原則5）
      candidate.reason = '取得元に記事が見つかりません。削除候補ですがここでは判断しません';
      candidate.keeper = null;
      candidate.orphans = [];
      continue;
    }

    const categoryDir = sanitizeCategoryPath(post.category || '');
    const fileName = sanitizeFileName(post.name || `post-${candidate.post_number}`);
    const expected = [candidate.root, categoryDir, `${fileName}.md`].filter(Boolean).join('/');

    const known = candidate.files.map((f) => f.path);
    if (known.includes(expected)) {
      candidate.keeper = expected;
      candidate.orphans = known.filter((p) => p !== expected);
      candidate.reason = '取得元の現在のカテゴリから保存先を再計算して確定しました';
    } else {
      // どのパスとも一致しない＝いずれも旧パス。消すと現行が無くなるので保留する
      candidate.keeper = null;
      candidate.orphans = [];
      candidate.reason =
        `取得元の現在の保存先は ${expected} で、ローカルのどのパスとも一致しません。` +
        '再同期してから削除してください';
    }
    candidate.expectedPath = expected;
  }
  return candidates;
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

    // backfill が作った記録は frontmatter 由来で日付のみ（YYYY-MM-DD）。
    // 取得元の完全な時刻と比べると必ず「新しい」と出てしまうため、
    // 記録側が日付のみのときは日付同士で比べる。
    const recordedIsDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(String(row.source_updated_at).trim());
    const remoteValue = recordedIsDateOnly
      ? String(remote.updated_at).slice(0, 10)
      : remote.updated_at;

    const recorded = Date.parse(row.source_updated_at);
    const current = Date.parse(remoteValue);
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

/**
 * esa の記事1件を取得して現在の名前とカテゴリを返す。
 * 404 は「取得元に無い」を意味するので null を返す（例外にしない）。
 */
async function fetchEsaPost(postNumber) {
  const team = process.env.ESA_TEAM_NAME;
  const token = process.env.ESA_ACCESS_TOKEN;
  if (!team || !token) {
    throw new Error('ESA_TEAM_NAME / ESA_ACCESS_TOKEN が未設定です');
  }

  const { default: fetch } = await import('node-fetch');
  const response = await fetch(`https://api.esa.io/v1/teams/${team}/posts/${postNumber}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`esa 記事 #${postNumber} の取得に失敗: ${response.status} ${response.statusText}`);
  }

  const post = await response.json();
  return { name: post.name, category: post.category };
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
    else if (arg === '--prune-orphans') options.pruneOrphans = true;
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
  --prune-orphans        リネーム・カテゴリ移動で取り残された旧パスのファイルを削除する
                         （既定は検出のみ。削除前に一覧を確認してください）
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
  if (t.orphans > 0) console.log(`   ⚠️  リネーム・移動による取り残し: ${t.orphans}件`);
  if (t.orphansUndecidable > 0) console.log(`   ⚠️  現行を機械判断できない重複: ${t.orphansUndecidable}件`);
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
