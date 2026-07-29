#!/usr/bin/env node
/**
 * 検索品質の評価
 *
 * Issue #2 Stage 3。eval/queries.jsonl の実務クエリで方式を比較する。
 *
 *   node tools/eval-search.js
 *
 * 比較する方式:
 *   bm25_raw   FTS5 のみ（ブースト・重複排除なし）
 *   hybrid     統合検索（BM25 + ブースト + 重複排除、埋め込みがあればベクトルも）
 *   vector     ベクトルのみ（埋め込みが必要）
 *   legacy     旧 vector-search.js（旧DBに索引が必要）
 *
 * 正解は post_number 単位で判定する（同一記事が複数パスに重複しているため）。
 * 実行できない方式は理由を明記してスキップする（黙って落とさない）。
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import dotenv from 'dotenv';

import { openIndex, indexStatus, DEFAULT_INDEX_PATH } from './lib/indexer.js';
import { search, keywordSearch } from './lib/search-engine.js';
import { DEFAULT_EMBEDDING_MODEL, createEmbedder, queryInput, normalize } from './lib/embeddings.js';

dotenv.config();

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadQueries(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function isRelevant(row, relevant) {
  return relevant.some((r) => (r.post_number ? r.post_number === row.post_number : r.path === row.path));
}

export function recallAtK(results, relevant, k) {
  const top = results.slice(0, k);
  const found = relevant.filter((r) =>
    top.some((row) => (r.post_number ? r.post_number === row.post_number : r.path === row.path))
  );
  return relevant.length === 0 ? 0 : found.length / relevant.length;
}

export function reciprocalRank(results, relevant) {
  for (let i = 0; i < results.length; i++) if (isRelevant(results[i], relevant)) return 1 / (i + 1);
  return 0;
}

export function ndcgAtK(results, relevant, k) {
  let dcg = 0;
  for (let i = 0; i < Math.min(k, results.length); i++) {
    if (isRelevant(results[i], relevant)) dcg += 1 / Math.log2(i + 2);
  }
  let idcg = 0;
  for (let i = 0; i < Math.min(k, relevant.length); i++) idcg += 1 / Math.log2(i + 2);
  return idcg === 0 ? 0 : dcg / idcg;
}

/**
 * 文書単位に畳む。
 *
 * 指標は文書単位で測る。統合検索は同一文書のチャンクを最大2件返すため、
 * 畳まずに計測すると同じ正解文書を二重に数えて nDCG が 1 を超える。
 */
function foldToDocuments(rows, limit = 10) {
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

/**
 * 直近の評価結果を読む（前回比の表示に使う）。
 * 壊れたレポートは無視して、読めた中で最も新しいものを返す。
 */
export function loadPreviousEval(reportDir) {
  let files;
  try {
    files = fs.readdirSync(reportDir).filter((f) => f.startsWith('eval-') && f.endsWith('.json'));
  } catch {
    return null;
  }

  const sorted = files
    .map((f) => ({ file: f, path: path.join(reportDir, f) }))
    .sort((a, b) => b.file.localeCompare(a.file));

  for (const entry of sorted) {
    try {
      const report = JSON.parse(fs.readFileSync(entry.path, 'utf8'));
      if (report.summary) return report;
    } catch {
      // 壊れたレポートは飛ばす
    }
  }
  return null;
}

async function embedQuery(embed, model, query) {
  const [vector] = await embed([queryInput(query, model)]);
  return normalize(vector);
}

async function main() {
  const indexPath = path.join(ROOT, DEFAULT_INDEX_PATH);
  const queriesPath = path.join(ROOT, 'eval', 'queries.jsonl');
  const docsDir = path.join(ROOT, 'docs');

  if (!fs.existsSync(indexPath)) {
    console.error(`❌ 索引がありません: ${indexPath}`);
    process.exit(1);
  }

  const queries = loadQueries(queriesPath);
  const db = openIndex(indexPath);
  const status = indexStatus(db);

  // --- 実行できる方式を判定する ---
  const methods = [
    { key: 'bm25_raw', label: 'BM25のみ', available: true },
    { key: 'hybrid', label: '統合検索', available: true },
  ];

  const skipped = [];
  if (status.embeddedChunks > 0) {
    methods.push({ key: 'vector', label: 'ベクトルのみ', available: true });
  } else {
    skipped.push({
      key: 'vector',
      reason: `埋め込みが0件です（chunks ${status.chunks}件）。tools/embed-index.js の実行が必要です`,
    });
  }

  const legacyDb = path.join(ROOT, 'data', 'vector-db.sqlite');
  let legacyCount = 0;
  try {
    const { default: Database } = await import('better-sqlite3');
    const ldb = new Database(legacyDb, { readonly: true });
    legacyCount = ldb.prepare('SELECT COUNT(*) AS n FROM documents').get().n;
    ldb.close();
  } catch {
    legacyCount = 0;
  }
  if (legacyCount > 0) {
    methods.push({ key: 'legacy', label: '旧vector-search', available: true });
  } else {
    skipped.push({
      key: 'legacy',
      reason: `旧DB（data/vector-db.sqlite）に索引がありません（documents ${legacyCount}件）。旧方式との比較は実行できません`,
    });
  }

  // ベクトル系を使う場合だけ埋め込み器を用意する（索引に使ったモデルと同じものを使う）
  let embed = null;
  const embeddingModel = status.embeddingModel || DEFAULT_EMBEDDING_MODEL;
  if (methods.some((m) => m.key === 'vector')) {
    try {
      console.log(`   クエリ埋め込みモデルを読み込んでいます: ${embeddingModel}`);
      embed = await createEmbedder(embeddingModel);
    } catch (error) {
      skipped.push({ key: 'vector', reason: `埋め込み器を用意できません: ${error.message}` });
      methods.splice(
        methods.findIndex((m) => m.key === 'vector'),
        1
      );
    }
  }

  const totals = {};
  for (const m of methods) totals[m.key] = { recall5: 0, mrr: 0, ndcg10: 0, ms: 0, zero: 0, errors: 0 };
  const perQuery = [];

  for (const q of queries) {
    const row = { id: q.id, query: q.query, type: q.type, results: {} };

    let queryVector = null;
    if (embed) {
      try {
        queryVector = await embedQuery(embed, embeddingModel, q.query);
      } catch (error) {
        row.embedError = error.message;
      }
    }

    for (const method of methods) {
      const started = process.hrtime.bigint();
      let results = [];

      try {
        if (method.key === 'bm25_raw') {
          results = foldToDocuments(keywordSearch(db, q.query, { candidateLimit: 60 }), 10);
        } else if (method.key === 'hybrid') {
          // 同一文書の複数チャンクは1件に畳んでから測る（他方式と同じ土俵にする）
          const raw = search({ db, query: q.query, queryVector, docsDir, options: { limit: 20 } }).results;
          results = foldToDocuments(raw, 10);
        } else if (method.key === 'vector') {
          if (!queryVector) throw new Error('クエリの埋め込みを作れませんでした');
          const { vectorSearch } = await import('./lib/search-engine.js');
          results = foldToDocuments(vectorSearch(db, queryVector, { candidateLimit: 60 }), 10);
        }
      } catch (error) {
        totals[method.key].errors++;
        row.results[method.key] = { error: error.message };
        continue;
      }

      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      const r5 = recallAtK(results, q.relevant, 5);
      const rr = reciprocalRank(results, q.relevant);
      const nd = ndcgAtK(results, q.relevant, 10);

      totals[method.key].recall5 += r5;
      totals[method.key].mrr += rr;
      totals[method.key].ndcg10 += nd;
      totals[method.key].ms += elapsed;
      if (results.length === 0) totals[method.key].zero++;

      row.results[method.key] = {
        recall5: r5,
        rr,
        ndcg10: nd,
        ms: Number(elapsed.toFixed(1)),
        hits: results.length,
        top: results.slice(0, 3).map((r) => ({ post_number: r.post_number, title: r.title })),
      };
    }
    perQuery.push(row);
  }

  const n = queries.length;
  console.log('\n' + '='.repeat(72));
  console.log(`検索品質の比較  （クエリ ${n}件・正解は post_number 単位）`);
  console.log('='.repeat(72));
  console.log(`索引: 文書 ${status.documents}件 / チャンク ${status.chunks}件 / 埋め込み ${status.embeddedChunks}件`);
  console.log(`DBサイズ: ${(fs.statSync(indexPath).size / 1024 / 1024).toFixed(1)} MB\n`);

  console.log('方式             Recall@5   MRR     nDCG@10  平均ms   0件');
  for (const m of methods) {
    const t = totals[m.key];
    console.log(
      m.label.padEnd(16) +
        (t.recall5 / n).toFixed(3).padStart(8) +
        (t.mrr / n).toFixed(3).padStart(8) +
        (t.ndcg10 / n).toFixed(3).padStart(9) +
        (t.ms / n).toFixed(1).padStart(8) +
        String(t.zero).padStart(6)
    );
  }

  if (skipped.length > 0) {
    console.log('\n--- 実行できなかった方式 ---');
    for (const s of skipped) console.log(`  ${s.key}: ${s.reason}`);
  }

  console.log('\n--- 種別ごとの Recall@5 ---');
  for (const type of ['identifier', 'natural']) {
    const subset = perQuery.filter((r) => r.type === type);
    if (subset.length === 0) continue;
    const line = methods
      .map((m) => {
        const avg = subset.reduce((a, r) => a + (r.results[m.key]?.recall5 || 0), 0) / subset.length;
        return `${m.label}=${avg.toFixed(3)}`;
      })
      .join('  ');
    console.log(`  ${type.padEnd(11)} (${subset.length}件)  ${line}`);
  }

  console.log('\n--- クエリ別 ---');
  for (const r of perQuery) {
    const line = methods.map((m) => `${m.key.slice(0, 6)}=${(r.results[m.key]?.recall5 ?? 0).toFixed(2)}`).join(' ');
    console.log(`  ${r.id} ${line}  ${r.query.slice(0, 38)}`);
  }

  // 前回の結果と比べて悪化を見つけられるようにする
  const reportDir = path.join(ROOT, 'reports', 'eval');
  fs.mkdirSync(reportDir, { recursive: true });

  const previous = loadPreviousEval(reportDir);
  if (previous) {
    console.log('\n--- 前回比 ---');
    console.log(`  前回: ${previous.generatedAt}`);
    for (const m of methods) {
      const before = previous.summary?.[m.key];
      if (!before) {
        console.log(`  ${m.label}: 前回は測定していません`);
        continue;
      }
      const after = totals[m.key].recall5 / n;
      const delta = after - before.recall5;
      const mark = delta < -0.01 ? ' ⚠️ 悪化' : delta > 0.01 ? ' 改善' : '';
      console.log(
        `  ${m.label}: Recall@5 ${before.recall5.toFixed(3)} → ${after.toFixed(3)} ` +
          `(${delta >= 0 ? '+' : ''}${delta.toFixed(3)})${mark}`
      );
    }
  }

  const file = path.join(reportDir, `eval-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        index: status,
        indexSizeMb: Number((fs.statSync(indexPath).size / 1024 / 1024).toFixed(1)),
        queries: n,
        methods: methods.map((m) => m.key),
        skipped,
        summary: Object.fromEntries(
          methods.map((m) => [
            m.key,
            {
              recall5: totals[m.key].recall5 / n,
              mrr: totals[m.key].mrr / n,
              ndcg10: totals[m.key].ndcg10 / n,
              avgMs: totals[m.key].ms / n,
              zeroHits: totals[m.key].zero,
              errors: totals[m.key].errors,
            },
          ])
        ),
        perQuery,
      },
      null,
      2
    ) + '\n'
  );
  console.log(`\nレポート: ${path.relative(ROOT, file).replace(/\\/g, '/')}`);
  console.log('='.repeat(72));

  db.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('❌ エラー:', error.message);
    if (process.env.DEBUG) console.error(error.stack);
    process.exit(1);
  });
}
