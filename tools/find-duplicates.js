#!/usr/bin/env node
/**
 * 重複文書の検出
 *
 * Issue #2 Stage 5。完全重複と近似重複を洗い出し、レビュー用のレポートを出す。
 *
 *   node tools/find-duplicates.js                 # 既定のしきい値で検出
 *   node tools/find-duplicates.js --threshold 0.9 # 近似重複のしきい値を変える
 *   node tools/find-duplicates.js --exact-only    # 完全重複のみ（埋め込み不要・高速）
 *
 * 【重要】このツールは何も変更しない。推奨アクションを示すだけで、
 * 統合・削除の判断は人間が行う。文書の取捨は業務判断であり機械が決めない。
 *
 * 検出する重複は3種類:
 *   same_article  同じ記事が複数パスにある（バッチ間でカテゴリが重なっている）
 *   identical     本文が完全に一致する別記事
 *   near          本文が近い別記事（埋め込みのコサイン類似度）
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { openIndex, indexStatus, DEFAULT_INDEX_PATH } from './lib/indexer.js';
import { fromBlob } from './lib/embeddings.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 近似重複とみなすコサイン類似度の下限。実データを見て調整できるよう固定しない */
export const DEFAULT_NEAR_THRESHOLD = 0.99;

/** チャンク同士を同一とみなす類似度 */
export const DEFAULT_CHUNK_THRESHOLD = 0.97;

/** 近似重複と認めるチャンク共有率（少ない方の文書を分母にする） */
export const DEFAULT_COVERAGE_THRESHOLD = 0.5;

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--threshold') options.threshold = Number(argv[++i]);
    else if (arg === '--exact-only') options.exactOnly = true;
    else if (arg === '--chunk-threshold') options.chunkThreshold = Number(argv[++i]);
    else if (arg === '--coverage') options.coverage = Number(argv[++i]);
    else if (arg === '--limit') options.limit = Number(argv[++i]);
    else if (arg === '--index') options.indexPath = argv[++i];
    else if (arg === '--out') options.out = argv[++i];
    else if (arg === '--help' || arg === '-h') options.help = true;
  }
  return options;
}

/**
 * 同一記事が複数パスに存在するものを集める。
 * バッチ間でカテゴリが重なっているために起きる（実体が複数ある）。
 */
export function findSameArticle(documents) {
  const byPost = new Map();
  for (const doc of documents) {
    if (!doc.post_number) continue;
    if (!byPost.has(doc.post_number)) byPost.set(doc.post_number, []);
    byPost.get(doc.post_number).push(doc);
  }

  const groups = [];
  for (const [postNumber, docs] of byPost) {
    if (docs.length < 2) continue;
    groups.push({
      type: 'same_article',
      key: `esa:${postNumber}`,
      title: docs[0].title,
      documents: docs.map((d) => ({ path: d.path, status: d.status })),
      sameContent: new Set(docs.map((d) => d.document_hash)).size === 1,
    });
  }
  return groups.sort((a, b) => b.documents.length - a.documents.length);
}

/**
 * 本文が完全に一致する別記事を集める（記事番号が違うのに中身が同じ）。
 * 同一記事の複製とは別物で、コピーして作られた文書がここに出る。
 */
export function findIdentical(documents) {
  const byHash = new Map();
  for (const doc of documents) {
    if (!doc.document_hash) continue;
    if (!byHash.has(doc.document_hash)) byHash.set(doc.document_hash, []);
    byHash.get(doc.document_hash).push(doc);
  }

  const groups = [];
  for (const [hash, docs] of byHash) {
    // 同じ記事番号だけの集まりは same_article として別に扱う
    const postNumbers = new Set(docs.map((d) => d.post_number ?? `path:${d.path}`));
    if (docs.length < 2 || postNumbers.size < 2) continue;

    groups.push({
      type: 'identical',
      key: hash.slice(0, 12),
      documents: docs.map((d) => ({
        path: d.path,
        title: d.title,
        post_number: d.post_number,
        status: d.status,
      })),
    });
  }
  return groups.sort((a, b) => b.documents.length - a.documents.length);
}

/**
 * 文書ごとの代表ベクトル（チャンク平均）を作る。
 *
 * チャンク同士を総当たりすると 51,345^2 になり現実的でない。
 * まず文書単位で候補を絞る。
 */
export function buildDocumentVectors(db, documents) {
  const rows = db
    .prepare(
      `SELECT c.path, e.vector
         FROM embeddings e
         JOIN chunks c ON c.id = e.chunk_id`
    )
    .all();

  const sums = new Map();
  let dimensions = 0;

  for (const row of rows) {
    const vector = fromBlob(row.vector);
    dimensions = vector.length;
    let entry = sums.get(row.path);
    if (!entry) {
      entry = { sum: new Float64Array(dimensions), count: 0 };
      sums.set(row.path, entry);
    }
    for (let i = 0; i < dimensions; i++) entry.sum[i] += vector[i];
    entry.count++;
  }

  const paths = [];
  const vectors = [];
  const known = new Map(documents.map((d) => [d.path, d]));

  for (const [docPath, entry] of sums) {
    if (!known.has(docPath)) continue;
    const centroid = new Float32Array(dimensions);
    let norm = 0;
    for (let i = 0; i < dimensions; i++) {
      centroid[i] = entry.sum[i] / entry.count;
      norm += centroid[i] * centroid[i];
    }
    norm = Math.sqrt(norm);
    if (norm === 0) continue;
    for (let i = 0; i < dimensions; i++) centroid[i] /= norm;

    paths.push(docPath);
    vectors.push(centroid);
  }

  return { paths, vectors, dimensions };
}

/** チャンク単位のベクトルを文書ごとにまとめて読む */
export function loadChunkVectors(db) {
  const rows = db
    .prepare(
      `SELECT c.path, e.vector
         FROM embeddings e
         JOIN chunks c ON c.id = e.chunk_id
        ORDER BY c.path, c.chunk_index`
    )
    .all();

  const byPath = new Map();
  for (const row of rows) {
    if (!byPath.has(row.path)) byPath.set(row.path, []);
    byPath.get(row.path).push(fromBlob(row.vector));
  }
  return byPath;
}

/**
 * 2文書がどれだけ同じ文章を共有しているかを測る。
 *
 * 文書ベクトル（チャンク平均）の類似度は、同じ分野の文書が軒並み 0.85〜0.95 に
 * 固まってしまい識別力が無い（実測: 全ペアの5%が 0.95 以上）。
 * 「片方のチャンクのうち、もう片方にほぼ同一のチャンクがある割合」を使うと
 * 「この文章が両方に載っている」という具体的な根拠になる。
 *
 * @returns {{coverage: number, matched: number, total: number, maxSimilarity: number}}
 */
export function chunkOverlap(chunksA, chunksB, chunkThreshold, dimensions) {
  if (!chunksA?.length || !chunksB?.length) {
    return { coverage: 0, matched: 0, total: 0, maxSimilarity: 0 };
  }

  // 短い方を走査して、その全チャンクが長い方に含まれるかを見る。
  // 長い方を走査して短い方の長さで割ると割合が1を超える。
  const [shorter, longer] =
    chunksA.length <= chunksB.length ? [chunksA, chunksB] : [chunksB, chunksA];

  let matched = 0;
  let maxSimilarity = 0;

  for (const a of shorter) {
    let best = 0;
    for (const b of longer) {
      let score = 0;
      for (let d = 0; d < dimensions; d++) score += a[d] * b[d];
      if (score > best) best = score;
      if (best >= 0.999) break;
    }
    if (best > maxSimilarity) maxSimilarity = best;
    if (best >= chunkThreshold) matched++;
  }

  return { coverage: matched / shorter.length, matched, total: shorter.length, maxSimilarity };
}

/**
 * 同じ系列の時系列文書か（週次議事録・「◯◯時点」のスナップショットなど）。
 *
 * これらは前回分を引き継いで書かれるため内容が大きく重なるが、
 * 統合すべき重複ではない。実データでは近似重複の大半がこれだった。
 */
export function isLikelySeries(docA, docB) {
  const dirA = docA.path.slice(0, docA.path.lastIndexOf('/'));
  const dirB = docB.path.slice(0, docB.path.lastIndexOf('/'));
  if (dirA !== dirB) return false;

  // タイトルから数字（日付・版番号）を抜いた残りが同じなら同一系列とみなす
  const normalize = (title) =>
    String(title || '')
      .replace(/[0-9０-９]/g, '')
      .replace(/[-_/年月日.\s]/g, '')
      .trim();

  const a = normalize(docA.title);
  const b = normalize(docB.title);
  return a.length > 0 && a === b;
}

/**
 * 近似重複を2段階で探す。
 *   1段目: 文書ベクトルで候補を絞る（安いが識別力は弱い）
 *   2段目: チャンク単位で共有割合を測る（高いが根拠になる）
 *
 * 同一記事の別パスと本文完全一致は別枠で扱うので除外する。
 */
export function findNearDuplicates(
  { paths, vectors, dimensions },
  documents,
  { candidateThreshold = 0.99, chunkThreshold = 0.97, coverageThreshold = 0.5, chunkVectors, onProgress } = {}
) {
  const byPath = new Map(documents.map((d) => [d.path, d]));
  const candidates = [];

  for (let i = 0; i < paths.length; i++) {
    const a = vectors[i];
    const docA = byPath.get(paths[i]);

    for (let j = i + 1; j < paths.length; j++) {
      const docB = byPath.get(paths[j]);
      if (docA.post_number && docA.post_number === docB.post_number) continue;
      if (docA.document_hash && docA.document_hash === docB.document_hash) continue;

      const b = vectors[j];
      let score = 0;
      for (let d = 0; d < dimensions; d++) score += a[d] * b[d];
      if (score >= candidateThreshold) candidates.push({ pathA: paths[i], pathB: paths[j], centroid: score });
    }
    if (onProgress && i % 1000 === 0) onProgress('candidate', i, paths.length, candidates.length);
  }

  const pairs = [];
  for (let k = 0; k < candidates.length; k++) {
    const { pathA, pathB, centroid } = candidates[k];
    const overlap = chunkOverlap(
      chunkVectors.get(pathA),
      chunkVectors.get(pathB),
      chunkThreshold,
      dimensions
    );
    if (overlap.coverage < coverageThreshold) continue;

    const docA = byPath.get(pathA);
    const docB = byPath.get(pathB);
    pairs.push({
      type: 'near',
      similarity: centroid,
      coverage: overlap.coverage,
      matchedChunks: overlap.matched,
      comparedChunks: overlap.total,
      maxChunkSimilarity: overlap.maxSimilarity,
      // 同じ系列の時系列文書は統合対象ではないので区別する
      likelySeries: isLikelySeries(docA, docB),
      documents: [
        { path: docA.path, title: docA.title, post_number: docA.post_number, status: docA.status },
        { path: docB.path, title: docB.title, post_number: docB.post_number, status: docB.status },
      ],
    });
    if (onProgress && k % 2000 === 0) onProgress('verify', k, candidates.length, pairs.length);
  }

  pairs.sort((a, b) => b.coverage - a.coverage || b.similarity - a.similarity);
  return {
    pairs: pairs.filter((p) => !p.likelySeries),
    seriesPairs: pairs.filter((p) => p.likelySeries),
    candidateCount: candidates.length,
  };
}

/** 推奨アクションを1行で示す（判断は人間が行う） */
function recommendation(group) {
  if (group.type === 'same_article') {
    return group.sameContent
      ? 'バッチ設定の対象カテゴリが重なっています。検索は代表パスに畳んでいるため実害はありませんが、片方のバッチを整理できます'
      : '同じ記事なのに内容が違います。片方が古い可能性があるため再同期して確認してください';
  }
  if (group.type === 'identical') {
    return '別記事なのに本文が完全一致しています。片方を残して他方から参照するか、統合を検討してください';
  }
  return '内容が近い別記事です。統合できるか、意図的に分けているかを確認してください';
}

function renderMarkdown(report) {
  const lines = [];
  lines.push('# 重複文書レポート');
  lines.push('');
  lines.push(`生成: ${report.generatedAt}`);
  lines.push('');
  lines.push('**このレポートは変更を行いません。** 統合・削除の判断は人間が行ってください。');
  lines.push('');
  lines.push('## 概要');
  lines.push('');
  lines.push('| 種類 | 件数 | 説明 |');
  lines.push('| --- | ---: | --- |');
  lines.push(`| 同一記事の複製 | ${report.totals.sameArticle} | 同じ記事が複数パスにある（バッチ間のカテゴリ重複） |`);
  lines.push(`| 本文が完全一致 | ${report.totals.identical} | 別記事なのに本文が同一 |`);
  lines.push(
    `| 内容が近い | ${report.totals.near} | チャンクの ${report.coverageThreshold * 100}% 以上を共有 |`
  );
  lines.push(
    `| 時系列の同一系列 | ${report.totals.series ?? 0} | 週次議事録・スナップショット等（統合対象外） |`
  );
  lines.push('');
  lines.push(`対象文書: ${report.documents}件 / 埋め込み: ${report.embeddedChunks}件`);
  lines.push('');
  lines.push('### 判定方法');
  lines.push('');
  lines.push(
    `文書ベクトルの平均は同じ分野の文書が軒並み 0.85〜0.95 に固まり識別力が無いため（実測: 全ペアの5%が0.95以上）、` +
      `2段階で判定しています。1段目で文書ベクトル ${report.threshold} 以上に絞り、` +
      `2段目で「短い方の文書のチャンクのうち、もう片方に類似度 ${report.chunkThreshold} 以上のチャンクがある割合」を測ります。` +
      `「この文章が両方に載っている」という具体的な根拠になります。`
  );
  lines.push('');

  const section = (title, groups, limit, note) => {
    lines.push(`## ${title}`);
    lines.push('');
    if (note) {
      lines.push(note);
      lines.push('');
    }
    if (groups.length === 0) {
      lines.push('該当なし。');
      lines.push('');
      return;
    }
    for (const group of groups.slice(0, limit)) {
      const heading =
        group.type === 'near'
          ? `${group.documents[0].title} — チャンク共有 ${group.matchedChunks}/${group.comparedChunks}（${(group.coverage * 100).toFixed(0)}%）`
          : group.title || group.key;
      lines.push(`### ${heading}`);
      lines.push('');
      for (const doc of group.documents) {
        const meta = [doc.post_number ? `#${doc.post_number}` : null, doc.status].filter(Boolean).join(' / ');
        lines.push(`- \`${doc.path}\`${meta ? ` （${meta}）` : ''}`);
      }
      lines.push('');
      lines.push(`推奨: ${recommendation(group)}`);
      lines.push('');
    }
    if (groups.length > limit) {
      lines.push(`_他 ${groups.length - limit}件は JSON レポートを参照してください。_`);
      lines.push('');
    }
  };

  section('本文が完全一致する別記事', report.identical, 30);
  section('内容が近い別記事', report.near, 30);
  section(
    '同一記事の複製（バッチ間のカテゴリ重複）',
    report.sameArticle,
    15,
    '検索では代表パスに畳んでいるため検索結果には影響しません。バッチ設定を整理する際の参考です。'
  );
  section(
    '時系列の同一系列（統合対象外）',
    report.series ?? [],
    10,
    '週次議事録や「◯◯時点」のスナップショットなど、前回分を引き継いで書かれる文書です。' +
      '内容は大きく重なりますが統合すべきものではないため、参考として別掲します。'
  );

  return lines.join('\n') + '\n';
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('使用方法: node tools/find-duplicates.js [--threshold 0.95] [--exact-only] [--out path]');
    process.exit(0);
  }

  const indexPath = options.indexPath || path.join(ROOT, DEFAULT_INDEX_PATH);
  if (!fs.existsSync(indexPath)) {
    console.error(`❌ 索引がありません: ${indexPath}\n   先に node tools/build-index.js を実行してください。`);
    process.exit(1);
  }

  const threshold = Number.isFinite(options.threshold) ? options.threshold : DEFAULT_NEAR_THRESHOLD;
  const db = openIndex(indexPath);

  try {
    const status = indexStatus(db);
    const documents = db
      .prepare('SELECT path, title, post_number, status, document_hash FROM documents ORDER BY path')
      .all();

    console.log(`📑 重複を検出します（文書 ${documents.length.toLocaleString()}件）`);

    const sameArticle = findSameArticle(documents);
    console.log(`   同一記事の複製: ${sameArticle.length}件`);

    const identical = findIdentical(documents);
    console.log(`   本文が完全一致: ${identical.length}件`);

    let near = [];
    let series = [];
    let candidateCount = 0;
    if (options.exactOnly) {
      console.log('   内容が近い文書: --exact-only のため検出しません');
    } else if (status.embeddedChunks === 0) {
      console.log('   内容が近い文書: 埋め込みが無いため検出できません（tools/embed-index.js が必要）');
    } else {
      console.log('   文書ベクトルを構築しています…');
      const vectors = buildDocumentVectors(db, documents);
      const chunkVectors = loadChunkVectors(db);

      console.log(
        `   1段目: ${vectors.paths.length.toLocaleString()}件を総当たりで絞り込み（文書ベクトル >= ${threshold}）`
      );
      const result = findNearDuplicates(vectors, documents, {
        candidateThreshold: threshold,
        chunkThreshold: options.chunkThreshold ?? DEFAULT_CHUNK_THRESHOLD,
        coverageThreshold: options.coverage ?? DEFAULT_COVERAGE_THRESHOLD,
        chunkVectors,
        onProgress: (phase, done, total, found) => {
          if (done > 0) console.log(`   ${phase === 'candidate' ? '1段目' : '2段目'} ${done}/${total}（${found}件）`);
        },
      });
      near = result.pairs;
      series = result.seriesPairs;
      candidateCount = result.candidateCount;
      console.log(
        `   2段目: 候補 ${candidateCount.toLocaleString()}組 → チャンク共有率 ` +
          `${options.coverage ?? DEFAULT_COVERAGE_THRESHOLD} 以上は ${near.length + series.length}組`
      );
    }

    const report = {
      generatedAt: new Date().toISOString(),
      threshold,
      chunkThreshold: options.chunkThreshold ?? DEFAULT_CHUNK_THRESHOLD,
      coverageThreshold: options.coverage ?? DEFAULT_COVERAGE_THRESHOLD,
      candidateCount,
      documents: documents.length,
      embeddedChunks: status.embeddedChunks,
      totals: {
        sameArticle: sameArticle.length,
        identical: identical.length,
        near: near.length,
        series: series.length,
      },
      sameArticle,
      identical,
      near,
      series,
    };

    const reportDir = path.join(ROOT, 'reports');
    fs.mkdirSync(reportDir, { recursive: true });
    const markdownPath = options.out || path.join(reportDir, 'duplicates.md');
    const jsonPath = markdownPath.replace(/\.md$/, '.json');

    fs.writeFileSync(markdownPath, renderMarkdown(report), 'utf8');
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

    console.log('\n' + '='.repeat(60));
    console.log('✅ 検出が完了しました（変更は行っていません）');
    console.log(`   同一記事の複製: ${report.totals.sameArticle}件`);
    console.log(`   本文が完全一致: ${report.totals.identical}件`);
    console.log(`   内容が近い    : ${report.totals.near}組`);
    console.log(`   時系列の同一系列: ${report.totals.series}組（統合対象外として別掲）`);
    console.log(`   レポート: ${path.relative(ROOT, markdownPath).replace(/\\/g, '/')}`);
    console.log('='.repeat(60));
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('❌ エラー:', error.message);
    if (process.env.DEBUG) console.error(error.stack);
    process.exit(1);
  });
}
