import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  extractQueryTerms,
  identifierTerms,
  fuseRrf,
  applyBoosts,
  deduplicate,
  makeSnippet,
  checkIndexStale,
  keywordSearch,
  shortTermSearch,
  isPureIdentifierQuery,
  search,
} from '../tools/lib/search-engine.js';
import { openIndex, indexDocument, rebuildFts, resolveCanonicalPaths } from '../tools/lib/indexer.js';
import { hashBody } from '../tools/lib/frontmatter.js';

// ---------------------------------------------------------------------------
// クエリの語分割（日本語は空白で区切られない）
// ---------------------------------------------------------------------------

test('日本語の質問文から内容語を取り出す', () => {
  const terms = extractQueryTerms('CATIAの起動時間を短縮するにはどうすればよいか');
  assert.ok(terms.includes('CATIA'));
  assert.ok(terms.includes('起動時間'));
  assert.ok(terms.includes('短縮'));
  assert.ok(!terms.includes('どう'), '疑問表現を語として残してはいけない');
});

test('識別子を分解せずに保つ', () => {
  assert.ok(extractQueryTerms('shrink_clamp_bellow_overlap_mm').includes('shrink_clamp_bellow_overlap_mm'));
  assert.ok(extractQueryTerms('Selection.Search の文法').includes('Selection.Search'));
  assert.ok(extractQueryTerms('#398 の対応状況').includes('#398'));
});

test('カタカナ・寸法表記を拾う', () => {
  const terms = extractQueryTerms('コンボリュートチューブ φ9 の製品仕様');
  assert.ok(terms.some((t) => t.includes('コンボリュート')));
  assert.ok(terms.includes('φ9'));
});

test('識別子ブーストの対象を判別する', () => {
  const ids = identifierTerms('#398 と PySide6 と 起動時間');
  assert.ok(ids.includes('#398'));
  assert.ok(ids.includes('PySide6'));
  assert.ok(!ids.includes('起動時間'), '日本語を識別子扱いしてはいけない');
});

// ---------------------------------------------------------------------------
// RRF
// ---------------------------------------------------------------------------

test('両方の手法で上位のものが最上位になる', () => {
  const a = [{ chunk_id: 1 }, { chunk_id: 2 }, { chunk_id: 3 }];
  a.method = 'keyword';
  const b = [{ chunk_id: 3 }, { chunk_id: 1 }, { chunk_id: 9 }];
  b.method = 'vector';

  const fused = fuseRrf([a, b], 60);
  assert.equal(fused[0].row.chunk_id, 1, '両方で上位のものが最上位でない');
  assert.deepEqual(fused[0].sources.sort(), ['keyword', 'vector']);
  assert.equal(fused.length, 4);
});

test('片方にしか無い結果も残る', () => {
  const a = [{ chunk_id: 1 }];
  a.method = 'keyword';
  const fused = fuseRrf([a], 60);
  assert.equal(fused.length, 1);
});

// ---------------------------------------------------------------------------
// ブースト
// ---------------------------------------------------------------------------

test('タイトル完全一致と active でブーストする', () => {
  const entries = [
    { row: { title: '別の記事', text: '本文', heading_path: '', status: 'archived' }, score: 0.1, sources: [] },
    { row: { title: 'Unbend処理', text: '本文', heading_path: '', status: 'active' }, score: 0.1, sources: [] },
  ];
  const boosted = applyBoosts(entries, 'Unbend処理');
  assert.equal(boosted[0].row.title, 'Unbend処理');
  assert.ok(boosted[0].boosts.includes('title_exact'));
  assert.ok(boosted[0].boosts.includes('active'));
});

test('識別子が本文にあればブーストする', () => {
  const entries = [
    { row: { title: 'a', text: '無関係', heading_path: '', status: 'active' }, score: 0.1, sources: [] },
    { row: { title: 'b', text: 'shrink_clamp_bellow_overlap_mm を使う', heading_path: '', status: 'active' }, score: 0.1, sources: [] },
  ];
  const boosted = applyBoosts(entries, 'shrink_clamp_bellow_overlap_mm');
  assert.equal(boosted[0].row.title, 'b');
  assert.ok(boosted[0].boosts.some((b) => b.startsWith('identifier:')));
});

// ---------------------------------------------------------------------------
// 重複排除
// ---------------------------------------------------------------------------

test('同一内容のチャンクを1件に畳む', () => {
  const entries = [
    { row: { chunk_id: 1, path: 'a/x.md', content_hash: 'h1', post_number: 1 }, score: 3 },
    { row: { chunk_id: 2, path: 'b/x.md', content_hash: 'h1', post_number: 1 }, score: 2 },
  ];
  const result = deduplicate(entries, { maxChunksPerDocument: 2 });
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].otherPaths, ['b/x.md'], '畳んだ別パスを報告していない');
});

test('同一記事の別パスを1件に畳む（バッチ間の重複）', () => {
  const entries = [
    { row: { chunk_id: 1, path: 'チーム内定例/x.md', content_hash: 'h1', post_number: 100 }, score: 3 },
    { row: { chunk_id: 2, path: '蛇腹形状の自動設計/x.md', content_hash: 'h2', post_number: 100 }, score: 2 },
    { row: { chunk_id: 3, path: 'チーム内定例/x.md', content_hash: 'h3', post_number: 100 }, score: 1 },
  ];
  const result = deduplicate(entries, { maxChunksPerDocument: 2 });
  assert.equal(result.length, 2, '同一記事から上限を超えて返している');
  assert.ok(result.every((r) => r.row.post_number === 100));
});

test('1文書あたりのチャンク数を制限する', () => {
  const entries = [1, 2, 3, 4].map((i) => ({
    row: { chunk_id: i, path: 'a/x.md', content_hash: `h${i}`, post_number: 5 },
    score: 10 - i,
  }));
  assert.equal(deduplicate(entries, { maxChunksPerDocument: 2 }).length, 2);
  assert.equal(deduplicate(entries, { maxChunksPerDocument: 1 }).length, 1);
});

test('post_number が無い文書は代表パスで束ねる', () => {
  const entries = [
    { row: { chunk_id: 1, path: 'a/x.md', content_hash: 'h1', post_number: null, canonical_path: 'a/x.md' }, score: 2 },
    { row: { chunk_id: 2, path: 'a/y.md', content_hash: 'h2', post_number: null, canonical_path: 'a/y.md' }, score: 1 },
  ];
  assert.equal(deduplicate(entries, { maxChunksPerDocument: 1 }).length, 2, '別文書まで畳んでしまった');
});

// ---------------------------------------------------------------------------
// スニペット・鮮度
// ---------------------------------------------------------------------------

test('検索語の周辺を抜き出す', () => {
  const text = 'あ'.repeat(300) + '目的の語がここにある' + 'い'.repeat(300);
  const snippet = makeSnippet(text, '目的の語');
  assert.ok(snippet.includes('目的の語'), '検索語が含まれていない');
  assert.ok(snippet.length < 300);
});

test('索引後にファイルが変われば index_stale になる', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const content = '---\ntitle: "x"\n---\n\n本文\n';
  fs.writeFileSync(path.join(dir, 'a.md'), content);
  const indexedHash = hashBody(content);

  assert.equal(checkIndexStale(dir, 'a.md', indexedHash).indexStale, false);

  fs.writeFileSync(path.join(dir, 'a.md'), content + '追記\n');
  assert.equal(checkIndexStale(dir, 'a.md', indexedHash).indexStale, true);

  assert.equal(checkIndexStale(dir, '無い.md', indexedHash).indexStale, true, '読めない場合も stale にする');
});

// ---------------------------------------------------------------------------
// 索引を作って実際に検索する
// ---------------------------------------------------------------------------

function buildTestIndex(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kbidx-'));
  t.after(() => {
    try {
      db.close();
    } catch {
      /* 既に閉じている */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const db = openIndex(path.join(dir, 'kb.sqlite'), { tokenizers: ['trigram'] });
  const docs = [
    {
      row: { path: 'batchA/蛇腹/Unbend処理.md', post_number: 1, source: 'esa', document_type: 'knowledge', status: 'active' },
      content: '---\ntitle: "Unbend処理"\npost_number: 1\n---\n\n# Unbend処理\n\n蛇腹の展開は sheetmetal で行う。\n',
    },
    {
      row: { path: 'batchB/蛇腹/Unbend処理.md', post_number: 1, source: 'esa', document_type: 'knowledge', status: 'active' },
      content: '---\ntitle: "Unbend処理"\npost_number: 1\n---\n\n# Unbend処理\n\n蛇腹の展開は sheetmetal で行う。\n',
    },
    {
      row: { path: 'batchA/メモ/起動.md', post_number: 2, source: 'esa', document_type: 'memo', status: 'archived' },
      content: '---\ntitle: "CATIAの起動時間"\npost_number: 2\n---\n\n# 起動時間\n\nキャッシュを消すと速くなる。\n',
    },
  ];

  const canonical = resolveCanonicalPaths(docs.map((d) => d.row));
  for (const d of docs) {
    indexDocument(db, { row: d.row, content: d.content, canonicalPath: canonical.get(d.row.path) });
  }
  rebuildFts(db, ['trigram']);
  return db;
}

test('全文検索が3文字以上の日本語クエリでヒットする', (t) => {
  const db = buildTestIndex(t);
  const rows = keywordSearch(db, 'sheetmetal で展開する', { tokenizer: 'trigram' });
  assert.ok(rows.length > 0, '日本語クエリでヒットしていない');
  assert.ok(rows.some((r) => r.title === 'Unbend処理'));
});

test('trigram だけでは2文字の日本語を拾えない（補助検索が必要な理由）', (t) => {
  const db = buildTestIndex(t);
  // 「蛇腹」は2文字なので trigram の索引対象にならず MATCH では拾えない
  const rows = keywordSearch(db, '蛇腹', { tokenizer: 'trigram' });
  assert.equal(rows.length, 0, 'この前提が変わったら補助検索の要否を見直すこと');
});

test('補助検索が2文字の日本語を拾う', (t) => {
  const db = buildTestIndex(t);
  const rows = shortTermSearch(db, '蛇腹', { tokenizer: 'trigram' });
  assert.ok(rows.length > 0, '2文字語を補助検索で拾えていない');
  assert.ok(rows.some((r) => r.title === 'Unbend処理'));
});

test('統合検索は2文字語だけのクエリでも答えを返す', (t) => {
  const db = buildTestIndex(t);
  const { results, diagnostics } = search({ db, query: '蛇腹', options: { tokenizer: 'trigram' } });
  assert.ok(results.length > 0, '2文字語のクエリで0件になっている');
  assert.ok(diagnostics.shortTermCandidates > 0);
});

test('英数字だけのクエリでは補助検索を走らせない（全走査を避ける）', (t) => {
  const db = buildTestIndex(t);
  assert.equal(shortTermSearch(db, 'sheetmetal', { tokenizer: 'trigram' }).length, 0);
});

test('同一記事の重複パスが1件に畳まれる', (t) => {
  const db = buildTestIndex(t);
  const { results } = search({ db, query: 'sheetmetal', options: { tokenizer: 'trigram', limit: 10 } });

  const posts = results.map((r) => r.post_number);
  assert.equal(new Set(posts).size, posts.length, '同一記事が複数返っている');
  const unbend = results.find((r) => r.post_number === 1);
  assert.ok(unbend.other_paths.length >= 1, '畳んだ別パスを報告していない');
});

test('絞り込みが効く', (t) => {
  const db = buildTestIndex(t);
  const memoOnly = search({ db, query: '起動', options: { tokenizer: 'trigram', documentType: 'memo' } });
  assert.ok(memoOnly.results.every((r) => r.document_type === 'memo'));

  const pathOnly = search({ db, query: '蛇腹', options: { tokenizer: 'trigram', pathPrefix: 'batchB' } });
  assert.ok(pathOnly.results.every((r) => r.path.startsWith('batchB')));
});

test('検索結果に出典情報が揃っている', (t) => {
  const db = buildTestIndex(t);
  const { results } = search({ db, query: 'sheetmetal', options: { tokenizer: 'trigram' } });
  const r = results[0];
  for (const key of ['path', 'heading_path', 'start_line', 'end_line', 'snippet', 'status', 'source', 'document_hash', 'indexed_at', 'index_stale']) {
    assert.ok(key in r, `${key} が結果に含まれていない`);
  }
  assert.ok(r.start_line >= 1 && r.end_line >= r.start_line);
});

test('埋め込みが無くても全文検索だけで動く', (t) => {
  const db = buildTestIndex(t);
  const { results, diagnostics } = search({ db, query: 'sheetmetal', options: { tokenizer: 'trigram' } });
  assert.equal(diagnostics.vectorAvailable, false);
  assert.ok(results.length > 0);
});

// ---------------------------------------------------------------------------
// 識別子だけのクエリの扱い
// ---------------------------------------------------------------------------

test('識別子だけのクエリを判別する', () => {
  for (const q of ['#398', 'PySide6', 'shrink_clamp_bellow_overlap_mm', 'Selection.Search']) {
    assert.equal(isPureIdentifierQuery(q), true, `${q} が識別子クエリと判定されない`);
  }
  for (const q of ['蛇腹の要件', 'CATIAの起動時間を短縮する', 'PySide6 の採用理由', '']) {
    assert.equal(isPureIdentifierQuery(q), false, `${q} を識別子クエリと誤判定した`);
  }
});

test('識別子だけのクエリではベクトル検索を使わない', (t) => {
  const db = buildTestIndex(t);
  // 埋め込みが無い索引なので queryVector を渡しても使われないことだけ確認する
  const identifier = search({ db, query: 'sheetmetal', queryVector: new Float32Array(384), options: { tokenizer: 'trigram' } });
  assert.equal(identifier.diagnostics.identifierOnlyQuery, true);
  assert.equal(identifier.diagnostics.vectorCandidates, 0);

  const natural = search({ db, query: '蛇腹の展開について', options: { tokenizer: 'trigram' } });
  assert.equal(natural.diagnostics.identifierOnlyQuery, false);
});
