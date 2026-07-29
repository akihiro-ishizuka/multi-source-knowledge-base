import test from 'node:test';
import assert from 'node:assert/strict';

import { findOrphanCandidates, resolveOrphansWithSource } from '../tools/verify-integrity.js';

const FM = (category, updated) =>
  `---\ntitle: "手順"\ncategory: "${category}"\nupdated_at: "${updated}"\npost_number: 100\n---\n\n本文\n`;

function reader(map) {
  return (p) => (p in map ? map[p] : null);
}

// ---------------------------------------------------------------------------
// 検出
// ---------------------------------------------------------------------------

test('同一バッチ出力先に同じ記事が複数あれば候補にする', () => {
  const tracked = [
    { path: 'batchA/新/手順.md', post_number: 100, downloaded_at: '2026-07-10T00:00:00Z' },
    { path: 'batchA/旧/手順.md', post_number: 100, downloaded_at: '2026-07-01T00:00:00Z' },
  ];
  const files = {
    'batchA/新/手順.md': FM('新', '2026-07-10'),
    'batchA/旧/手順.md': FM('旧', '2026-07-01'),
  };

  const [candidate] = findOrphanCandidates(tracked, reader(files));
  assert.equal(candidate.post_number, 100);
  assert.equal(candidate.keeper, 'batchA/新/手順.md');
  assert.deepEqual(candidate.orphans, ['batchA/旧/手順.md']);
  assert.equal(candidate.sameContent, true);
});

test('バッチ出力先が違う重複は候補にしない（別の原因なので混ぜない）', () => {
  const tracked = [
    { path: 'batchA/手順.md', post_number: 100 },
    { path: 'batchB/手順.md', post_number: 100 },
  ];
  const files = { 'batchA/手順.md': FM('x', '2026-07-10'), 'batchB/手順.md': FM('x', '2026-07-10') };
  assert.deepEqual(findOrphanCandidates(tracked, reader(files)), []);
});

test('1パスしかない記事は候補にしない', () => {
  const tracked = [{ path: 'batchA/手順.md', post_number: 100 }];
  assert.deepEqual(findOrphanCandidates(tracked, reader({ 'batchA/手順.md': FM('x', '2026-07-10') })), []);
});

test('post_number が無い文書は対象外', () => {
  const tracked = [
    { path: 'batchA/a.md', post_number: null },
    { path: 'batchA/b.md', post_number: null },
  ];
  assert.deepEqual(findOrphanCandidates(tracked, reader({})), []);
});

test('全て同着なら現行を決めず人間の確認に回す', () => {
  const tracked = [
    { path: 'batchA/x/手順.md', post_number: 100, downloaded_at: null },
    { path: 'batchA/y/手順.md', post_number: 100, downloaded_at: null },
  ];
  const files = {
    'batchA/x/手順.md': FM('x', '2026-07-10'),
    'batchA/y/手順.md': FM('y', '2026-07-10'),
  };

  const [candidate] = findOrphanCandidates(tracked, reader(files));
  assert.equal(candidate.keeper, null, '決め手が無いのに現行を決めてしまった');
  assert.deepEqual(candidate.orphans, [], '判断できないのに削除対象を出してはいけない');
});

test('本文が異なる場合は sameContent: false になる', () => {
  const tracked = [
    { path: 'batchA/新/手順.md', post_number: 100, downloaded_at: '2026-07-10T00:00:00Z' },
    { path: 'batchA/旧/手順.md', post_number: 100, downloaded_at: '2026-07-01T00:00:00Z' },
  ];
  const files = {
    'batchA/新/手順.md': FM('新', '2026-07-10') + '追記\n',
    'batchA/旧/手順.md': FM('旧', '2026-07-01'),
  };
  assert.equal(findOrphanCandidates(tracked, reader(files))[0].sameContent, false);
});

// ---------------------------------------------------------------------------
// 取得元での確定
// ---------------------------------------------------------------------------

function candidateFixture() {
  return [
    {
      post_number: 100,
      root: 'batchA',
      keeper: null,
      sameContent: true,
      files: [{ path: 'batchA/新/手順.md' }, { path: 'batchA/旧/手順.md' }],
      orphans: [],
      reason: '同着',
    },
  ];
}

test('取得元の現在のカテゴリから現行パスを確定する', async () => {
  const resolved = await resolveOrphansWithSource(candidateFixture(), async () => ({
    name: '手順',
    category: '新',
  }));

  assert.equal(resolved[0].keeper, 'batchA/新/手順.md');
  assert.deepEqual(resolved[0].orphans, ['batchA/旧/手順.md']);
  assert.match(resolved[0].reason, /再計算/);
});

test('取得元のパスがローカルのどれとも一致しなければ削除しない', async () => {
  const resolved = await resolveOrphansWithSource(candidateFixture(), async () => ({
    name: '手順',
    category: '全く別の場所',
  }));

  assert.equal(resolved[0].keeper, null);
  assert.deepEqual(resolved[0].orphans, [], '現行が無いのに全部消してはいけない');
  assert.match(resolved[0].reason, /再同期/);
});

test('取得元に記事が無ければ判断を保留する（設計原則5）', async () => {
  const resolved = await resolveOrphansWithSource(candidateFixture(), async () => null);

  assert.equal(resolved[0].keeper, null);
  assert.deepEqual(resolved[0].orphans, []);
  assert.match(resolved[0].reason, /判断しません/);
});

test('取得元への問い合わせが失敗したら判断を保留する', async () => {
  const resolved = await resolveOrphansWithSource(candidateFixture(), async () => {
    throw new Error('503 Service Unavailable');
  });

  assert.equal(resolved[0].keeper, null);
  assert.deepEqual(resolved[0].orphans, [], 'API 失敗で削除対象を出してはいけない');
  assert.match(resolved[0].reason, /失敗/);
});

test('カテゴリ名の記号は保存先と同じ規則でサニタイズされる', async () => {
  const candidates = [
    {
      post_number: 100,
      root: 'batchA',
      keeper: null,
      sameContent: true,
      files: [{ path: 'batchA/TMK様対応/設計支援ツール改修/概要.md' }, { path: 'batchA/TMK様対応/概要.md' }],
      orphans: [],
      reason: '',
    },
  ];

  const resolved = await resolveOrphansWithSource(candidates, async () => ({
    name: '概要',
    category: 'TMK様対応/設計支援ツール改修',
  }));

  assert.equal(resolved[0].keeper, 'batchA/TMK様対応/設計支援ツール改修/概要.md');
  assert.deepEqual(resolved[0].orphans, ['batchA/TMK様対応/概要.md']);
});
