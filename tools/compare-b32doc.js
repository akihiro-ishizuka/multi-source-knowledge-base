#!/usr/bin/env node
/**
 * Stage 4: B32doc 検索方式の実測比較
 *
 * Issue #2 の指示により、測定なしで方式を決めない。次の3方式を実測する。
 *
 *   方式1: 既存 JSONL 索引を維持（現状）
 *   方式2: 実務資料とは別の FTS5 DB（data/reference-index.sqlite）
 *   方式3: 実務資料と同一の FTS5 DB
 *
 * 比較項目: 検索精度 / 応答時間 / 索引時間 / DBサイズ / 実務検索へのノイズ / 更新運用
 *
 *   node tools/compare-b32doc.js               # 全方式を比較（索引構築を含む）
 *   node tools/compare-b32doc.js --limit 2000  # 一部だけで動作確認
 *   node tools/compare-b32doc.js --skip-build  # 既に作った索引を使って評価だけ
 *
 * 「実務検索へのノイズ」は eval/queries.jsonl の実務クエリを方式3の索引で
 * 実行し、B32doc を混ぜる前後で Recall@5 がどう変わるかで測る。
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { openSyncState, DEFAULT_DB_PATH } from './lib/sync-state.js';
import {
  openIndex,
  indexDocument,
  rebuildFts,
  buildIndex,
  indexStatus,
  resolveCanonicalPaths,
  selectIndexTargets,
  DEFAULT_INDEX_PATH,
} from './lib/indexer.js';
import { keywordSearch } from './lib/search-engine.js';
import { selectB32docTargets, extractedContent } from './lib/b32doc-filter.js';
import { parseFrontmatter } from './lib/frontmatter.js';
import { loadQueries, recallAtK, reciprocalRank } from './eval-search.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const B32DOC_ROOT = 'docs/knowledge/B32doc/md_out/online/Japanese';
const TOKENIZER = 'trigram';

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--limit') options.limit = Number(argv[++i]);
    else if (arg === '--skip-build') options.skipBuild = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
  }
  return options;
}

function dbSizeMb(file) {
  try {
    return Number((fs.statSync(file).size / 1024 / 1024).toFixed(1));
  } catch {
    return null;
  }
}

function removeDb(file) {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
}

/** B32doc を索引に取り込む */
function indexB32doc(db, targets) {
  const startedAt = Date.now();
  let chunks = 0;
  for (const target of targets) {
    const result = indexDocument(db, {
      row: target,
      content: target.content,
      canonicalPath: target.path,
    });
    chunks += result.chunks;
  }
  rebuildFts(db, [TOKENIZER]);
  return { elapsedMs: Date.now() - startedAt, chunks };
}

/**
 * B32doc 用の評価クエリを作る（既知アイテム検索）。
 *
 * 実務クエリと違い B32doc の正解セットは人手で用意していない。
 * カタログの文書タイトルをクエリにし、その文書を正解とする方式で
 * 「その文書を引き当てられるか」を測る。方式間の比較には十分。
 */
/**
 * 本文の内容で引くクエリを作る。
 *
 * タイトル検索だけで比べると、タイトル・要約を索引している方式1に有利になる。
 * 「本文に書かれている内容を探す」問い方も測らないと方式の優劣を判断できない。
 * 本文中の実際の文から語を取り出してクエリにする。
 */
function buildContentQueries(targets, indexedPaths, count = 40) {
  const pool = targets.filter((t) => indexedPaths.has(t.path));
  const step = Math.max(1, Math.floor(pool.length / count));
  const queries = [];

  for (let i = 0; i < pool.length && queries.length < count; i += step) {
    const target = pool[i];
    const extracted = extractedContent(parseFrontmatter(target.content).body);

    // 見出し・箇条書き記号を除いた、十分な長さの本文行を選ぶ
    const line = extracted
      .split('\n')
      .map((l) => l.replace(/^[#\-*>|\s]+/, '').trim())
      .filter((l) => l.length >= 25 && l.length <= 120 && !/^[A-Za-z0-9_.\s]+$/.test(l))
      .sort((a, b) => b.length - a.length)[0];

    if (!line) continue;
    queries.push({
      id: `b32c-${queries.length + 1}`,
      query: line.slice(0, 80),
      relevant: [{ path: target.path }],
    });
  }
  return queries;
}

function buildReferenceQueries(catalogEntries, indexedPaths, count = 40) {
  // クエリはカタログのタイトルを使う。3方式が同じ文書・同じクエリを見ないと
  // 索引方式の比較にならない（ファイル名を使うと方式1だけ不利になる）。
  const pool = catalogEntries.filter((e) => indexedPaths.has(e.path) && String(e.title || '').trim().length >= 6);
  const step = Math.max(1, Math.floor(pool.length / count));
  const queries = [];
  for (let i = 0; i < pool.length && queries.length < count; i += step) {
    const entry = pool[i];
    queries.push({
      id: `b32-${queries.length + 1}`,
      query: String(entry.title).trim(),
      relevant: [{ path: entry.path }],
    });
  }
  return queries;
}

/** 方式1: 既存 JSONL 索引をタイトル・要約・タグの一致で検索する */
function searchJsonlIndex(entries, query, limit = 10) {
  const lowered = query.toLowerCase();
  const terms = lowered.split(/\s+/).filter(Boolean);
  const scored = [];

  for (const entry of entries) {
    const haystack = [entry.title, entry.summary, (entry.tags || []).join(' '), entry.module]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    let score = 0;
    if (haystack.includes(lowered)) score += 10;
    for (const term of terms) if (haystack.includes(term)) score += 1;
    // JSONL の path はワークスペース相対（docs/ 始まり）。
    // 正解セットは docs/ からの相対パスなので揃える。
    if (score > 0) {
      scored.push({ path: String(entry.path).replace(/^docs\//, ''), title: entry.title, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

function measure(searchFn, queries) {
  let recall5 = 0;
  let mrr = 0;
  let ms = 0;
  let zero = 0;

  for (const q of queries) {
    const started = process.hrtime.bigint();
    const results = searchFn(q.query);
    ms += Number(process.hrtime.bigint() - started) / 1e6;
    if (results.length === 0) zero++;
    recall5 += recallAtK(results, q.relevant, 5);
    mrr += reciprocalRank(results, q.relevant);
  }
  const n = queries.length || 1;
  return { recall5: recall5 / n, mrr: mrr / n, avgMs: ms / n, zeroHits: zero };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('使用方法: node tools/compare-b32doc.js [--limit n] [--skip-build]');
    process.exit(0);
  }

  const docsDir = path.join(ROOT, 'docs');
  const workQueries = loadQueries(path.join(ROOT, 'eval', 'queries.jsonl'));

  console.log('📚 B32doc を走査しています…');
  const scanStarted = Date.now();
  const { targets, scanned, excluded } = selectB32docTargets(path.join(ROOT, B32DOC_ROOT), {
    docsDir,
    limit: options.limit,
  });
  const scanMs = Date.now() - scanStarted;
  console.log(`   走査 ${scanned.toLocaleString()}件 → 索引対象 ${targets.length.toLocaleString()}件（${(scanMs / 1000).toFixed(1)}秒）`);
  console.log(`   除外: ${JSON.stringify(excluded)}\n`);

  // 方式1のカタログを読む。評価クエリはここのタイトルを使い、
  // 3方式が同じ文書・同じクエリを見るようにする。
  const catalogFile = path.join(ROOT, 'docs/knowledge/generated/b32doc/catalog/procedures-index.jsonl');
  const catalogEntries = fs.existsSync(catalogFile)
    ? fs
        .readFileSync(catalogFile, 'utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => {
          const entry = JSON.parse(line);
          return { ...entry, path: String(entry.path).replace(/^docs\//, '') };
        })
    : [];

  const indexedPaths = new Set(targets.map((t) => t.path));
  const referenceQueries = buildReferenceQueries(catalogEntries, indexedPaths);
  const contentQueries = buildContentQueries(targets, indexedPaths);
  console.log(
    `   B32doc 評価クエリ: タイトル ${referenceQueries.length}件 / 本文内容 ${contentQueries.length}件\n`
  );

  const results = {};

  // ---- 方式1: 既存 JSONL 索引 ----
  const jsonlPath = path.join(ROOT, 'docs/knowledge/generated/b32doc/catalog/procedures-index.jsonl');
  const reportPath = path.join(ROOT, 'docs/knowledge/generated/b32doc/stats/build-report.json');
  if (fs.existsSync(jsonlPath)) {
    const entries = fs
      .readFileSync(jsonlPath, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));

    const report = fs.existsSync(reportPath) ? JSON.parse(fs.readFileSync(reportPath, 'utf8')) : null;
    const buildMs = report
      ? new Date(report.finished_at).getTime() - new Date(report.started_at).getTime()
      : null;

    results.jsonl = {
      label: '方式1: 既存JSONL索引',
      documents: entries.length,
      chunks: null,
      buildMs,
      sizeMb: dbSizeMb(jsonlPath),
      ...measure((q) => searchJsonlIndex(entries, q), referenceQueries),
      content: measure((q) => searchJsonlIndex(entries, q), contentQueries),
      workImpact: 'なし（実務資料の索引と完全に分離されている）',
      updateOps: 'build_index.py を別途実行（Python・増分対応あり）',
    };
  } else {
    results.jsonl = { label: '方式1: 既存JSONL索引', error: 'JSONL 索引が見つかりません' };
  }

  // ---- 方式2: 別 FTS5 DB ----
  const referenceIndexPath = path.join(ROOT, 'data', 'reference-index.sqlite');
  if (!options.skipBuild) removeDb(referenceIndexPath);
  const refDb = openIndex(referenceIndexPath, { tokenizers: [TOKENIZER] });
  let refBuild = { elapsedMs: 0, chunks: 0 };
  if (!options.skipBuild) {
    console.log('🔨 方式2: 別 FTS5 DB を構築しています…');
    refBuild = indexB32doc(refDb, targets);
    console.log(`   ${(refBuild.elapsedMs / 1000).toFixed(1)}秒 / チャンク ${refBuild.chunks.toLocaleString()}件\n`);
  }
  const refStatus = indexStatus(refDb);
  results.separate = {
    label: '方式2: 別FTS5 DB',
    documents: refStatus.documents,
    chunks: refStatus.chunks,
    buildMs: refBuild.elapsedMs,
    sizeMb: dbSizeMb(referenceIndexPath),
    ...measure((q) => keywordSearch(refDb, q, { tokenizer: TOKENIZER, candidateLimit: 20 }), referenceQueries),
    content: measure((q) => keywordSearch(refDb, q, { tokenizer: TOKENIZER, candidateLimit: 20 }), contentQueries),
    workImpact: 'なし（実務検索は別DBを引くため影響しない）',
    updateOps: 'build-index.js に対象を足すだけ（Node で完結）',
  };
  refDb.close();

  // ---- 方式3: 実務資料と同一 DB ----
  const combinedPath = path.join(ROOT, 'data', 'combined-index.sqlite');
  if (!options.skipBuild) removeDb(combinedPath);
  const combinedDb = openIndex(combinedPath, { tokenizers: [TOKENIZER] });
  let combinedBuild = { elapsedMs: 0, chunks: 0 };

  if (!options.skipBuild) {
    console.log('🔨 方式3: 実務資料 + B32doc を同一 DB に構築しています…');
    const syncState = openSyncState(path.join(ROOT, DEFAULT_DB_PATH));
    const workStarted = Date.now();
    buildIndex({ docsDir, syncState, db: combinedDb, tokenizers: [TOKENIZER] });
    const workMs = Date.now() - workStarted;
    syncState.close();

    combinedBuild = indexB32doc(combinedDb, targets);
    combinedBuild.elapsedMs += workMs;
    console.log(`   ${(combinedBuild.elapsedMs / 1000).toFixed(1)}秒\n`);
  }

  const combinedStatus = indexStatus(combinedDb);
  const combinedRef = measure(
    (q) => keywordSearch(combinedDb, q, { tokenizer: TOKENIZER, candidateLimit: 20 }),
    referenceQueries
  );
  const combinedContent = measure(
    (q) => keywordSearch(combinedDb, q, { tokenizer: TOKENIZER, candidateLimit: 20 }),
    contentQueries
  );

  // 実務クエリへのノイズを測る（B32doc を混ぜた索引で実務クエリを引く）
  const workOnCombined = measure(
    (q) => foldByDocument(keywordSearch(combinedDb, q, { tokenizer: TOKENIZER, candidateLimit: 60 })),
    workQueries
  );
  combinedDb.close();

  // 比較の基準: B32doc を含まない現行の実務索引
  const workDb = openIndex(path.join(ROOT, DEFAULT_INDEX_PATH), { tokenizers: [TOKENIZER] });
  const workBaseline = measure(
    (q) => foldByDocument(keywordSearch(workDb, q, { tokenizer: TOKENIZER, candidateLimit: 60 })),
    workQueries
  );
  workDb.close();

  results.combined = {
    label: '方式3: 同一FTS5 DB',
    documents: combinedStatus.documents,
    chunks: combinedStatus.chunks,
    buildMs: combinedBuild.elapsedMs,
    sizeMb: dbSizeMb(combinedPath),
    ...combinedRef,
    content: combinedContent,
    workImpact: {
      baselineRecall5: workBaseline.recall5,
      combinedRecall5: workOnCombined.recall5,
      delta: workOnCombined.recall5 - workBaseline.recall5,
      baselineMs: workBaseline.avgMs,
      combinedMs: workOnCombined.avgMs,
    },
    updateOps: '実務資料の再索引と同時に走る（B32doc の更新が実務検索の索引時間に乗る）',
  };

  // ---- 出力 ----
  console.log('='.repeat(78));
  console.log('B32doc 検索方式の実測比較');
  console.log('='.repeat(78));
  console.log('                          タイトル検索        本文内容検索');
  console.log('方式                  文書数  索引時間  DBサイズ  R@5   MRR    R@5   MRR   平均ms');
  for (const key of ['jsonl', 'separate', 'combined']) {
    const r = results[key];
    if (r.error) {
      console.log(`${r.label.padEnd(22)}${r.error}`);
      continue;
    }
    console.log(
      r.label.padEnd(22) +
        String(r.documents ?? '-').padStart(6) +
        (r.buildMs !== null ? (r.buildMs / 1000).toFixed(0) + '秒' : '-').padStart(9) +
        (r.sizeMb !== null ? r.sizeMb + 'MB' : '-').padStart(10) +
        r.recall5.toFixed(3).padStart(7) +
        r.mrr.toFixed(3).padStart(7) +
        (r.content ? r.content.recall5.toFixed(3) : '-').padStart(7) +
        (r.content ? r.content.mrr.toFixed(3) : '-').padStart(7) +
        r.avgMs.toFixed(1).padStart(8)
    );
  }

  console.log('\n--- 実務検索へのノイズ（実務クエリ22件） ---');
  const impact = results.combined.workImpact;
  console.log(`  B32doc なし（現行）: Recall@5 ${impact.baselineRecall5.toFixed(3)} / ${impact.baselineMs.toFixed(1)}ms`);
  console.log(`  B32doc 混在（方式3）: Recall@5 ${impact.combinedRecall5.toFixed(3)} / ${impact.combinedMs.toFixed(1)}ms`);
  console.log(
    `  差分: ${impact.delta >= 0 ? '+' : ''}${impact.delta.toFixed(3)}` +
      (impact.delta < -0.01 ? '  ⚠️ 実務検索の精度が落ちています' : '  （実用上の劣化なし）')
  );

  console.log('\n--- 更新運用 ---');
  for (const key of ['jsonl', 'separate', 'combined']) {
    if (!results[key].error) console.log(`  ${results[key].label}: ${results[key].updateOps}`);
  }

  const reportDir = path.join(ROOT, 'reports', 'eval');
  fs.mkdirSync(reportDir, { recursive: true });
  const file = path.join(reportDir, `b32doc-compare-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        b32doc: { scanned, indexed: targets.length, excluded, scanMs },
        referenceQueries: referenceQueries.length,
        workQueries: workQueries.length,
        results,
      },
      null,
      2
    ) + '\n'
  );
  console.log(`\nレポート: ${path.relative(ROOT, file).replace(/\\/g, '/')}`);
  console.log('='.repeat(78));
}

/** 同一文書の複数チャンクを1件に畳む */
function foldByDocument(rows, limit = 10) {
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const key = row.post_number ? `post:${row.post_number}` : `path:${row.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('❌ エラー:', error.message);
    if (process.env.DEBUG) console.error(error.stack);
    process.exit(1);
  });
}
