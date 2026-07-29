import test from 'node:test';
import assert from 'node:assert/strict';

import {
  findSameArticle,
  findIdentical,
  chunkOverlap,
  isLikelySeries,
  findNearDuplicates,
} from '../tools/find-duplicates.js';

function vec(values) {
  return Float32Array.from(values);
}

/** 単位ベクトルを作る（内積がそのまま類似度になるように） */
function unit(angle) {
  return vec([Math.cos(angle), Math.sin(angle)]);
}

// ---------------------------------------------------------------------------
// 同一記事の複製
// ---------------------------------------------------------------------------

test('同じ記事番号が複数パスにあれば検出する', () => {
  const docs = [
    { path: 'a/x.md', title: 'X', post_number: 1, document_hash: 'h1' },
    { path: 'b/x.md', title: 'X', post_number: 1, document_hash: 'h1' },
    { path: 'c/y.md', title: 'Y', post_number: 2, document_hash: 'h2' },
  ];
  const groups = findSameArticle(docs);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].documents.length, 2);
  assert.equal(groups[0].sameContent, true);
});

test('同じ記事なのに内容が違う場合を区別する', () => {
  const docs = [
    { path: 'a/x.md', title: 'X', post_number: 1, document_hash: 'h1' },
    { path: 'b/x.md', title: 'X', post_number: 1, document_hash: 'h2' },
  ];
  assert.equal(findSameArticle(docs)[0].sameContent, false);
});

test('記事番号が無い文書は同一記事判定の対象外', () => {
  const docs = [
    { path: 'a/x.md', post_number: null, document_hash: 'h1' },
    { path: 'b/y.md', post_number: null, document_hash: 'h1' },
  ];
  assert.deepEqual(findSameArticle(docs), []);
});

// ---------------------------------------------------------------------------
// 本文完全一致
// ---------------------------------------------------------------------------

test('別記事で本文が一致するものを検出する', () => {
  const docs = [
    { path: 'a/x.md', title: 'X', post_number: 1, document_hash: 'same' },
    { path: 'b/y.md', title: 'Y', post_number: 2, document_hash: 'same' },
  ];
  const groups = findIdentical(docs);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].documents.length, 2);
});

test('同一記事の複製は本文完全一致には数えない（別枠で扱う）', () => {
  const docs = [
    { path: 'a/x.md', title: 'X', post_number: 1, document_hash: 'same' },
    { path: 'b/x.md', title: 'X', post_number: 1, document_hash: 'same' },
  ];
  assert.deepEqual(findIdentical(docs), []);
});

// ---------------------------------------------------------------------------
// チャンク共有率
// ---------------------------------------------------------------------------

test('共有率は0〜1に収まる（長い方を走査すると1を超える）', () => {
  const shorter = [unit(0), unit(0.01)];
  const longer = [unit(0), unit(0.01), unit(0.02), unit(1.5)];

  const result = chunkOverlap(longer, shorter, 0.97, 2);
  assert.ok(result.coverage <= 1, `共有率が1を超えた: ${result.coverage}`);
  assert.equal(result.total, shorter.length, '短い方を分母にしていない');
});

test('全チャンクが一致すれば共有率1', () => {
  const chunks = [unit(0), unit(1)];
  const result = chunkOverlap(chunks, chunks, 0.97, 2);
  assert.equal(result.coverage, 1);
  assert.equal(result.matched, 2);
});

test('全く似ていなければ共有率0', () => {
  const a = [unit(0)];
  const b = [unit(Math.PI / 2)]; // 直交
  assert.equal(chunkOverlap(a, b, 0.97, 2).coverage, 0);
});

test('片方が空なら共有率0', () => {
  assert.equal(chunkOverlap([], [unit(0)], 0.97, 2).coverage, 0);
  assert.equal(chunkOverlap([unit(0)], [], 0.97, 2).coverage, 0);
});

// ---------------------------------------------------------------------------
// 時系列の同一系列
// ---------------------------------------------------------------------------

test('同じフォルダで日付だけ違う文書を時系列と判定する', () => {
  assert.equal(
    isLikelySeries(
      { path: '議事録/定例/2025_10_14_チーム内定例.md', title: '2025_10_14_チーム内定例' },
      { path: '議事録/定例/2025_11_11_チーム内定例.md', title: '2025_11_11_チーム内定例' }
    ),
    true
  );
  assert.equal(
    isLikelySeries(
      { path: '進捗/2025_12_25時点.md', title: '2025_12_25時点' },
      { path: '進捗/2026_01_13時点.md', title: '2026_01_13時点' }
    ),
    true
  );
});

test('フォルダが違えば時系列とみなさない', () => {
  assert.equal(
    isLikelySeries(
      { path: '納品/202601納品/操作手順.md', title: '操作手順' },
      { path: '納品/202602納品/操作手順.md', title: '操作手順' }
    ),
    false,
    '別フォルダの複製は統合検討の対象にすべき'
  );
});

test('タイトルの中身が違えば時系列とみなさない', () => {
  assert.equal(
    isLikelySeries(
      { path: '検討/A案.md', title: 'A案' },
      { path: '検討/B案.md', title: 'B案' }
    ),
    false
  );
});

// ---------------------------------------------------------------------------
// 2段階の近似重複検出
// ---------------------------------------------------------------------------

test('チャンク共有率が低ければ候補でも近似重複にしない', () => {
  const documents = [
    { path: 'a/x.md', title: 'X', post_number: 1, document_hash: 'h1' },
    { path: 'b/y.md', title: 'Y', post_number: 2, document_hash: 'h2' },
  ];
  // 文書ベクトルはほぼ同一だが、チャンクは似ていない
  const centroids = { paths: ['a/x.md', 'b/y.md'], vectors: [unit(0), unit(0.001)], dimensions: 2 };
  const chunkVectors = new Map([
    ['a/x.md', [unit(0)]],
    ['b/y.md', [unit(Math.PI / 2)]],
  ]);

  const result = findNearDuplicates(centroids, documents, {
    candidateThreshold: 0.9,
    chunkThreshold: 0.97,
    coverageThreshold: 0.5,
    chunkVectors,
  });
  assert.equal(result.candidateCount, 1, '1段目で候補になっていない');
  assert.equal(result.pairs.length, 0, '2段目で落とせていない');
});

test('チャンクを共有していれば近似重複として報告する', () => {
  const documents = [
    { path: 'a/x.md', title: '操作手順', post_number: 1, document_hash: 'h1' },
    { path: 'b/y.md', title: '操作手順', post_number: 2, document_hash: 'h2' },
  ];
  const centroids = { paths: ['a/x.md', 'b/y.md'], vectors: [unit(0), unit(0.001)], dimensions: 2 };
  const chunkVectors = new Map([
    ['a/x.md', [unit(0), unit(0.5)]],
    ['b/y.md', [unit(0), unit(0.5)]],
  ]);

  const result = findNearDuplicates(centroids, documents, {
    candidateThreshold: 0.9,
    chunkThreshold: 0.97,
    coverageThreshold: 0.5,
    chunkVectors,
  });
  assert.equal(result.pairs.length, 1);
  assert.equal(result.pairs[0].coverage, 1);
});

test('同一記事の別パスは近似重複に数えない', () => {
  const documents = [
    { path: 'a/x.md', title: 'X', post_number: 1, document_hash: 'h1' },
    { path: 'b/x.md', title: 'X', post_number: 1, document_hash: 'h2' },
  ];
  const centroids = { paths: ['a/x.md', 'b/x.md'], vectors: [unit(0), unit(0)], dimensions: 2 };
  const chunkVectors = new Map([
    ['a/x.md', [unit(0)]],
    ['b/x.md', [unit(0)]],
  ]);

  const result = findNearDuplicates(centroids, documents, {
    candidateThreshold: 0.9,
    chunkVectors,
  });
  assert.equal(result.candidateCount, 0);
});

test('時系列の同一系列は別枠に分ける', () => {
  const documents = [
    { path: '定例/2025_10_14_定例.md', title: '2025_10_14_定例', post_number: 1, document_hash: 'h1' },
    { path: '定例/2025_11_11_定例.md', title: '2025_11_11_定例', post_number: 2, document_hash: 'h2' },
  ];
  const centroids = {
    paths: ['定例/2025_10_14_定例.md', '定例/2025_11_11_定例.md'],
    vectors: [unit(0), unit(0.001)],
    dimensions: 2,
  };
  const chunkVectors = new Map([
    ['定例/2025_10_14_定例.md', [unit(0)]],
    ['定例/2025_11_11_定例.md', [unit(0)]],
  ]);

  const result = findNearDuplicates(centroids, documents, {
    candidateThreshold: 0.9,
    chunkVectors,
  });
  assert.equal(result.pairs.length, 0, '時系列を統合候補に混ぜてはいけない');
  assert.equal(result.seriesPairs.length, 1);
});
