#!/usr/bin/env node
/**
 * FTS5 tokenizer の実測比較
 *
 * Issue #2 Stage 3「tokenizer は trigram に固定せず実データで比較」の実施。
 * eval/queries.jsonl の実務クエリで unicode61 / trigram を比較する。
 *
 *   node tools/compare-tokenizers.js
 *
 * 正解は post_number 単位で判定する（同一記事が複数パスに重複しているため）。
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { openIndex, ftsTableName, DEFAULT_INDEX_PATH, DEFAULT_TOKENIZERS } from './lib/indexer.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 質問文から検索語を取り出す。
 *
 * 日本語は空白で区切られないため、質問文をそのまま渡すと文全体が1語として
 * 扱われて一致しない。漢字・カタカナの連なりと ASCII 語・識別子に分解する。
 */
export function extractQueryTerms(query) {
  const text = String(query);
  const terms = [];

  // 識別子（#398 / v2026.07.26.03 / shrink_clamp_bellow_overlap_mm / Selection.Search）
  for (const m of text.matchAll(/#\d+/g)) terms.push(m[0]);
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9_]*(?:[._][A-Za-z0-9_]+)+/g)) terms.push(m[0]);
  // 単独の英単語・型番
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9]*/g)) terms.push(m[0]);
  // 漢字の連なり
  for (const m of text.matchAll(/[一-鿿]{2,}/g)) terms.push(m[0]);
  // カタカナの連なり
  for (const m of text.matchAll(/[ァ-ヶー]{2,}/g)) terms.push(m[0]);
  // 寸法表記（φ9 など）
  for (const m of text.matchAll(/[φΦ]\s*[\d.]+/g)) terms.push(m[0].replace(/\s+/g, ''));

  // 内容を持たない語を落とす（質問の言い回しに現れるだけの語）
  const stop = new Set([
    'どう', 'どこ', 'なぜ', 'いつ', '場合', '方法', '手段', '内容', '対応',
    'よい', 'ある', 'する', 'いる', 'こと', 'もの', 'ため',
  ]);

  return [...new Set(terms)].filter((t) => t.length >= 2 && !stop.has(t));
}

/** FTS5 のクエリ構文を壊さないようにクエリ語を安全化する */
export function toMatchExpression(query, tokenizer) {
  const trimmed = String(query).trim();
  if (!trimmed) return '""';

  const quote = (t) => `"${t.replace(/"/g, '""')}"`;
  const terms = extractQueryTerms(trimmed);

  if (tokenizer === 'trigram') {
    // trigram は3文字未満を索引できないため、短い語は落とす
    const usable = terms.filter((t) => t.length >= 3);
    if (usable.length === 0) return quote(trimmed);
    return usable.map(quote).join(' OR ');
  }

  // unicode61: 語単位の一致。日本語は語の切れ目が無いため長い連なりのまま照合される
  if (terms.length === 0) return quote(trimmed);
  return terms.map(quote).join(' OR ');
}

/** 1クエリを検索して上位を返す */
export function searchFts(db, tokenizer, query, limit = 20) {
  const table = ftsTableName(tokenizer);
  const expression = toMatchExpression(query, tokenizer);

  const sql = `
    SELECT c.path, c.heading_path, c.start_line, c.end_line,
           d.post_number, d.title, d.status,
           bm25(${table}, 1.0, 2.0, 3.0) AS score
      FROM ${table}
      JOIN chunks   c ON c.id = ${table}.rowid
      JOIN documents d ON d.path = c.path
     WHERE ${table} MATCH ?
     ORDER BY score
     LIMIT ?`;

  try {
    return db.prepare(sql).all(expression, limit);
  } catch (error) {
    return { error: error.message };
  }
}

/** 文書単位に畳む（同一記事の複数チャンク・複数パスを1件にする） */
export function foldToDocuments(rows, limit = 10) {
  const seen = new Set();
  const results = [];
  for (const row of rows) {
    // 同一記事は post_number、無ければパスで同一視する
    const key = row.post_number ? `post:${row.post_number}` : `path:${row.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(row);
    if (results.length >= limit) break;
  }
  return results;
}

// --- 評価指標 ---

function isRelevant(row, relevant) {
  return relevant.some((r) =>
    r.post_number ? r.post_number === row.post_number : r.path === row.path
  );
}

export function recallAtK(results, relevant, k) {
  const top = results.slice(0, k);
  const found = relevant.filter((r) =>
    top.some((row) => (r.post_number ? r.post_number === row.post_number : r.path === row.path))
  );
  return relevant.length === 0 ? 0 : found.length / relevant.length;
}

export function reciprocalRank(results, relevant) {
  for (let i = 0; i < results.length; i++) {
    if (isRelevant(results[i], relevant)) return 1 / (i + 1);
  }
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

export function loadQueries(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

async function main() {
  const indexPath = path.join(ROOT, DEFAULT_INDEX_PATH);
  const queriesPath = path.join(ROOT, 'eval', 'queries.jsonl');

  if (!fs.existsSync(indexPath)) {
    console.error(`❌ 索引がありません: ${indexPath}\n   先に node tools/build-index.js を実行してください。`);
    process.exit(1);
  }

  const queries = loadQueries(queriesPath);
  const db = openIndex(indexPath, { tokenizers: DEFAULT_TOKENIZERS });
  const tokenizers = db.tokenizers;

  const summary = {};
  const perQuery = [];

  for (const tokenizer of tokenizers) {
    summary[tokenizer] = { recall5: 0, mrr: 0, ndcg10: 0, ms: 0, errors: 0, zeroHits: 0 };
  }

  for (const q of queries) {
    const row = { id: q.id, query: q.query, type: q.type, results: {} };

    for (const tokenizer of tokenizers) {
      const started = process.hrtime.bigint();
      const raw = searchFts(db, tokenizer, q.query, 50);
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;

      if (raw.error) {
        summary[tokenizer].errors++;
        row.results[tokenizer] = { error: raw.error };
        continue;
      }

      const folded = foldToDocuments(raw, 10);
      const r5 = recallAtK(folded, q.relevant, 5);
      const rr = reciprocalRank(folded, q.relevant);
      const nd = ndcgAtK(folded, q.relevant, 10);

      summary[tokenizer].recall5 += r5;
      summary[tokenizer].mrr += rr;
      summary[tokenizer].ndcg10 += nd;
      summary[tokenizer].ms += elapsed;
      if (folded.length === 0) summary[tokenizer].zeroHits++;

      row.results[tokenizer] = {
        recall5: r5,
        rr,
        ndcg10: nd,
        ms: Number(elapsed.toFixed(1)),
        hits: folded.length,
        top: folded.slice(0, 3).map((f) => ({ post_number: f.post_number, title: f.title })),
      };
    }
    perQuery.push(row);
  }

  const n = queries.length;
  console.log('\n' + '='.repeat(74));
  console.log('FTS5 tokenizer 実測比較  （クエリ ' + n + '件）');
  console.log('='.repeat(74));
  console.log('tokenizer    Recall@5   MRR     nDCG@10  平均ms   0件   エラー');
  for (const tokenizer of tokenizers) {
    const s = summary[tokenizer];
    console.log(
      tokenizer.padEnd(12) +
        (s.recall5 / n).toFixed(3).padStart(8) +
        (s.mrr / n).toFixed(3).padStart(8) +
        (s.ndcg10 / n).toFixed(3).padStart(9) +
        (s.ms / n).toFixed(1).padStart(8) +
        String(s.zeroHits).padStart(6) +
        String(s.errors).padStart(8)
    );
  }

  // 種別ごとの内訳（識別子と自然文で傾向が違うはず）
  console.log('\n--- 種別ごとの Recall@5 ---');
  for (const type of ['identifier', 'natural']) {
    const subset = perQuery.filter((r) => r.type === type);
    if (subset.length === 0) continue;
    const line = tokenizers
      .map((t) => {
        const avg = subset.reduce((a, r) => a + (r.results[t]?.recall5 || 0), 0) / subset.length;
        return `${t}=${avg.toFixed(3)}`;
      })
      .join('  ');
    console.log(`  ${type.padEnd(11)} (${subset.length}件)  ${line}`);
  }

  console.log('\n--- クエリ別 Recall@5 ---');
  for (const r of perQuery) {
    const line = tokenizers.map((t) => `${t.slice(0, 4)}=${(r.results[t]?.recall5 ?? 0).toFixed(2)}`).join(' ');
    console.log(`  ${r.id} ${line}  ${r.query.slice(0, 40)}`);
  }

  const reportDir = path.join(ROOT, 'reports', 'eval');
  fs.mkdirSync(reportDir, { recursive: true });
  const file = path.join(reportDir, `tokenizer-compare-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        queries: n,
        summary: Object.fromEntries(
          tokenizers.map((t) => [
            t,
            {
              recall5: summary[t].recall5 / n,
              mrr: summary[t].mrr / n,
              ndcg10: summary[t].ndcg10 / n,
              avgMs: summary[t].ms / n,
              zeroHits: summary[t].zeroHits,
              errors: summary[t].errors,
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
  console.log('='.repeat(74));

  db.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('❌ エラー:', error.message);
    if (process.env.DEBUG) console.error(error.stack);
    process.exit(1);
  });
}
