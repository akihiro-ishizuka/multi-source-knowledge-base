import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decideSyncAction,
  decideMissingCandidate,
  SYNC_ACTIONS,
  newSyncSummary,
  recordSyncResult,
} from '../tools/lib/sync-planner.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

function decide(overrides = {}) {
  return decideSyncAction({
    remote: { contentHash: HASH_A, updatedAt: '2026-07-01T00:00:00+09:00' },
    record: {
      source_content_hash: HASH_A,
      source_updated_at: '2026-07-01T00:00:00+09:00',
      local_content_hash: HASH_B,
    },
    local: { exists: true, bodyHash: HASH_B },
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// 受入条件: 未変更文書を上書きしない
// ---------------------------------------------------------------------------

test('取得元もローカルも変わっていなければ unchanged', () => {
  const r = decide();
  assert.equal(r.action, 'unchanged');
  assert.equal(r.write, false, '未変更文書を上書きしてはいけない');
});

test('ローカルにファイルが無ければ create', () => {
  const r = decide({ local: { exists: false } });
  assert.equal(r.action, 'create');
  assert.equal(r.write, true);
});

test('記録が無い既存ファイルは adopt（記録を作るが上書きしない）', () => {
  const r = decide({ record: null });
  assert.equal(r.action, 'adopt');
  assert.equal(r.write, false, '記録が無いだけで上書きしてはいけない');
  assert.match(r.reason, /記録/);
});

// ---------------------------------------------------------------------------
// 取得元更新
// ---------------------------------------------------------------------------

test('取得元の本文が変わりローカルが未編集なら update', () => {
  const r = decide({ remote: { contentHash: HASH_C, updatedAt: '2026-07-25T00:00:00+09:00' } });
  assert.equal(r.action, 'update');
  assert.equal(r.write, true);
});

test('updated_at だけ新しく本文ハッシュが同じなら unchanged（本文優先）', () => {
  const r = decide({ remote: { contentHash: HASH_A, updatedAt: '2026-07-25T00:00:00+09:00' } });
  assert.equal(r.action, 'unchanged');
  assert.equal(r.write, false);
});

test('取得元ハッシュが未記録なら updated_at で判定する', () => {
  const older = decide({
    record: { source_content_hash: null, source_updated_at: '2026-07-01T00:00:00+09:00', local_content_hash: HASH_B },
    remote: { contentHash: HASH_C, updatedAt: '2026-07-25T00:00:00+09:00' },
  });
  assert.equal(older.action, 'update');

  const same = decide({
    record: { source_content_hash: null, source_updated_at: '2026-07-25T00:00:00+09:00', local_content_hash: HASH_B },
    remote: { contentHash: HASH_C, updatedAt: '2026-07-25T00:00:00+09:00' },
  });
  assert.equal(same.action, 'unchanged');
});

// ---------------------------------------------------------------------------
// 受入条件: ローカル編集を自動上書きしない
// ---------------------------------------------------------------------------

test('ローカルが編集され取得元が未変更なら local_modified（上書きしない）', () => {
  const r = decide({ local: { exists: true, bodyHash: HASH_C } });
  assert.equal(r.action, 'local_modified');
  assert.equal(r.write, false);
});

test('ローカル編集 かつ 取得元更新 なら conflict（自動上書きしない）', () => {
  const r = decide({
    local: { exists: true, bodyHash: HASH_C },
    remote: { contentHash: HASH_C, updatedAt: '2026-07-25T00:00:00+09:00' },
  });
  assert.equal(r.action, 'conflict');
  assert.equal(r.write, false, 'conflict を自動上書きしてはいけない');
  assert.match(r.reason, /取得元.*ローカル|ローカル.*取得元/);
});

test('force を指定したときだけ conflict を上書きできる', () => {
  const r = decideSyncAction({
    remote: { contentHash: HASH_C, updatedAt: '2026-07-25T00:00:00+09:00' },
    record: { source_content_hash: HASH_A, source_updated_at: '2026-07-01T00:00:00+09:00', local_content_hash: HASH_B },
    local: { exists: true, bodyHash: HASH_C },
    force: true,
  });
  assert.equal(r.action, 'conflict_overwritten');
  assert.equal(r.write, true);
});

test('local_content_hash が未記録ならローカル編集と断定しない', () => {
  const r = decide({
    record: { source_content_hash: HASH_A, source_updated_at: '2026-07-01T00:00:00+09:00', local_content_hash: null },
    local: { exists: true, bodyHash: HASH_C },
  });
  assert.notEqual(r.action, 'conflict');
  assert.equal(r.action, 'unknown_local');
  assert.equal(r.write, false, '判断できないときは書かない');
});

// ---------------------------------------------------------------------------
// 受入条件: HTTP/API失敗を削除扱いしない（設計原則5）
// ---------------------------------------------------------------------------

test('全件同期が正常終了していなければ欠落候補にしない', () => {
  const r = decideMissingCandidate({
    fullSyncSucceeded: false,
    missingCount: 5,
    individualFetchFailed: true,
    threshold: 3,
  });
  assert.equal(r.sourceMissing, false);
  assert.match(r.reason, /全件同期/);
});

test('連続不在が閾値未満なら欠落候補のまま', () => {
  const r = decideMissingCandidate({
    fullSyncSucceeded: true,
    missingCount: 2,
    individualFetchFailed: true,
    threshold: 3,
  });
  assert.equal(r.sourceMissing, false);
  assert.match(r.reason, /連続不在/);
});

test('記事ID個別取得で取得できたなら欠落ではない', () => {
  const r = decideMissingCandidate({
    fullSyncSucceeded: true,
    missingCount: 9,
    individualFetchFailed: false,
    threshold: 3,
  });
  assert.equal(r.sourceMissing, false);
  assert.match(r.reason, /個別取得/);
});

test('3条件すべて満たしたときだけ source_missing にする', () => {
  const r = decideMissingCandidate({
    fullSyncSucceeded: true,
    missingCount: 3,
    individualFetchFailed: true,
    threshold: 3,
  });
  assert.equal(r.sourceMissing, true);
});

test('source_missing でも業務状態 status は変更しない', () => {
  const r = decideMissingCandidate({
    fullSyncSucceeded: true,
    missingCount: 3,
    individualFetchFailed: true,
    threshold: 3,
  });
  assert.equal(r.changeStatus, false, 'deprecated への変更は人間判断');
});

// ---------------------------------------------------------------------------
// 受入条件: added/updated/skipped/conflict/missing/error を記録
// ---------------------------------------------------------------------------

test('同期サマリが必要な区分をすべて持つ', () => {
  const summary = newSyncSummary('esa');
  for (const key of ['added', 'updated', 'skipped', 'conflict', 'missing', 'error']) {
    assert.ok(key in summary.totals, `totals.${key} が無い`);
  }
  assert.equal(summary.source, 'esa');
  assert.ok(Array.isArray(summary.items));
});

test('判定結果をサマリへ集計できる', () => {
  const summary = newSyncSummary('esa');
  recordSyncResult(summary, { path: 'a.md', action: 'create' });
  recordSyncResult(summary, { path: 'b.md', action: 'update' });
  recordSyncResult(summary, { path: 'c.md', action: 'unchanged' });
  recordSyncResult(summary, { path: 'd.md', action: 'local_modified' });
  recordSyncResult(summary, { path: 'e.md', action: 'conflict' });
  recordSyncResult(summary, { path: 'f.md', action: 'error', error: 'boom' });

  assert.deepEqual(summary.totals, {
    added: 1,
    updated: 1,
    skipped: 2, // unchanged + local_modified
    conflict: 1,
    missing: 0,
    error: 1,
  });
  assert.equal(summary.items.length, 6);
  assert.equal(summary.items.find((i) => i.path === 'f.md').error, 'boom');
});

test('全ての行動が既知の区分に対応づく', () => {
  const summary = newSyncSummary('esa');
  for (const action of SYNC_ACTIONS) {
    recordSyncResult(summary, { path: `${action}.md`, action });
  }
  const counted = Object.values(summary.totals).reduce((a, b) => a + b, 0);
  assert.equal(counted, SYNC_ACTIONS.length, '未分類の行動がある');
});

// ---------------------------------------------------------------------------
// 受入条件: 同じ同期を再実行しても結果が安定する
// ---------------------------------------------------------------------------

test('update 後の状態で再判定すると unchanged になる（再実行の安定性）', () => {
  // 1回目: 取得元が更新された
  const first = decide({ remote: { contentHash: HASH_C, updatedAt: '2026-07-25T00:00:00+09:00' } });
  assert.equal(first.action, 'update');

  // 書き込み後に記録されるであろう値で再判定
  const nextRecord = {
    source_content_hash: HASH_C,
    source_updated_at: '2026-07-25T00:00:00+09:00',
    local_content_hash: 'written-body-hash',
  };
  const second = decideSyncAction({
    remote: { contentHash: HASH_C, updatedAt: '2026-07-25T00:00:00+09:00' },
    record: nextRecord,
    local: { exists: true, bodyHash: 'written-body-hash' },
  });
  assert.equal(second.action, 'unchanged');
  assert.equal(second.write, false);
});
