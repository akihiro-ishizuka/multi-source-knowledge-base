import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  openSyncState,
  SCHEMA_VERSION,
  MACHINE_FIELDS,
} from '../tools/lib/sync-state.js';

/**
 * テスト用の一時ディレクトリを作り、後片付けを 1 本の after フックにまとめる。
 * Windows では DB を閉じる前にファイルを消すと EBUSY になるため、
 * 「開いた DB を全て閉じてからディレクトリを削除する」順序をここで保証する。
 */
function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-state-'));
  const opened = [];
  t.after(() => {
    for (const db of opened) {
      try {
        db.close();
      } catch {
        /* 既に閉じている */
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    /** DB を開き、後片付け対象として登録する */
    open(relative = 'sync-state.sqlite') {
      const db = openSyncState(path.join(dir, relative));
      opened.push(db);
      return db;
    },
  };
}

test('Issue #2 設計原則3 の機械管理情報を全て保持できる', (t) => {
  const db = tmpDir(t).open();

  const required = [
    'source_content_hash', 'local_content_hash', 'downloaded_at', 'last_checked_at',
    'etag', 'last_modified', 'missing_count', 'missing_since', 'sync_error',
    'indexed_at', 'embedding_model', 'embedding_dimensions', 'embedding_hash',
  ];
  for (const field of required) {
    assert.ok(MACHINE_FIELDS.includes(field), `${field} が MACHINE_FIELDS に無い`);
  }

  const columns = db.raw.prepare('PRAGMA table_info(documents)').all().map((c) => c.name);
  for (const field of required) {
    assert.ok(columns.includes(field), `documents.${field} 列が無い`);
  }
});

test('upsert と取得ができる', (t) => {
  const db = tmpDir(t).open();

  db.upsertDocument({
    path: 'チーム内定例/x.md',
    source: 'esa',
    managed_by: 'esa-sync',
    document_type: 'meeting',
    status: 'active',
    title: 'テスト',
    post_number: 4744,
    source_content_hash: 'aaa',
    local_content_hash: 'aaa',
    sync_status: 'synced',
  });

  const row = db.getDocument('チーム内定例/x.md');
  assert.equal(row.source, 'esa');
  assert.equal(row.post_number, 4744);
  assert.equal(row.sync_status, 'synced');
  assert.equal(row.missing_count, 0);
  assert.ok(row.created_at);
  assert.ok(row.updated_at);
});

test('Windows 区切りのパスは POSIX に正規化して保存する', (t) => {
  const db = tmpDir(t).open();

  db.upsertDocument({ path: 'チーム内定例\\a\\x.md', source: 'esa', managed_by: 'esa-sync' });
  assert.ok(db.getDocument('チーム内定例/a/x.md'));
  assert.ok(db.getDocument('チーム内定例\\a\\x.md'), '区切り違いでも同じ行を引ける');
  assert.equal(db.countDocuments(), 1);
});

test('同じ upsert を再実行しても行が増えず created_at が保たれる（冪等）', (t) => {
  const db = tmpDir(t).open();

  const rec = { path: 'a.md', source: 'esa', managed_by: 'esa-sync', local_content_hash: 'h1' };
  db.upsertDocument(rec);
  const first = db.getDocument('a.md');

  db.upsertDocument(rec);
  const second = db.getDocument('a.md');

  assert.equal(db.countDocuments(), 1);
  assert.equal(second.created_at, first.created_at);
});

test('部分更新は指定しなかった列を消さない', (t) => {
  const db = tmpDir(t).open();

  db.upsertDocument({
    path: 'a.md', source: 'esa', managed_by: 'esa-sync',
    etag: 'W/"1"', source_content_hash: 'src1', downloaded_at: '2026-07-29T00:00:00Z',
  });
  db.upsertDocument({ path: 'a.md', local_content_hash: 'loc1' });

  const row = db.getDocument('a.md');
  assert.equal(row.etag, 'W/"1"', 'etag が消えた');
  assert.equal(row.source_content_hash, 'src1');
  assert.equal(row.local_content_hash, 'loc1');
  assert.equal(row.source, 'esa');
});

test('未知のキーは無視して落ちない', (t) => {
  const db = tmpDir(t).open();
  db.upsertDocument({ path: 'a.md', source: 'esa', 危険なキー: 1, 'drop table': 'x' });
  assert.equal(db.getDocument('a.md').source, 'esa');
});

test('欠落カウントの増加とリセットができる（削除誤判定の防止に使う）', (t) => {
  const db = tmpDir(t).open();

  db.upsertDocument({ path: 'a.md', source: 'esa', managed_by: 'esa-sync' });
  assert.equal(db.markMissing('a.md', '2026-07-29T00:00:00Z'), 1);
  assert.equal(db.markMissing('a.md', '2026-07-30T00:00:00Z'), 2);

  let row = db.getDocument('a.md');
  assert.equal(row.missing_count, 2);
  assert.equal(row.missing_since, '2026-07-29T00:00:00Z', 'missing_since は初回のまま');
  assert.notEqual(row.sync_status, 'source_missing', '欠落カウントだけで source_missing にしない');

  db.clearMissing('a.md');
  row = db.getDocument('a.md');
  assert.equal(row.missing_count, 0);
  assert.equal(row.missing_since, null);
});

test('絞り込み一覧を取得できる', (t) => {
  const db = tmpDir(t).open();

  db.upsertDocument({ path: 'a.md', source: 'esa', managed_by: 'esa-sync', sync_status: 'synced' });
  db.upsertDocument({ path: 'b.md', source: 'web', managed_by: 'web-sync', sync_status: 'conflict' });
  db.upsertDocument({ path: 'c.md', source: 'manual', managed_by: 'human', sync_status: 'synced' });

  assert.equal(db.listDocuments().length, 3);
  assert.equal(db.listDocuments({ source: 'esa' }).length, 1);
  assert.equal(db.listDocuments({ sync_status: 'synced' }).length, 2);
  assert.equal(db.listDocuments({ managedOnly: true }).length, 2, 'manual を除外できる');
  assert.deepEqual(db.countsBySource(), { esa: 1, manual: 1, web: 1 });
});

test('DB を開き直しても内容が残り、スキーマ版が記録される', (t) => {
  const tmp = tmpDir(t);

  const db1 = tmp.open();
  db1.upsertDocument({ path: 'a.md', source: 'esa', managed_by: 'esa-sync' });
  assert.equal(db1.getMeta('schema_version'), String(SCHEMA_VERSION));
  db1.close();

  const db2 = tmp.open();
  assert.equal(db2.countDocuments(), 1);
  assert.equal(db2.getMeta('schema_version'), String(SCHEMA_VERSION));
});

test('親ディレクトリが無くても DB を作成できる', (t) => {
  const db = tmpDir(t).open(path.join('nested', 'deep', 'sync-state.sqlite'));
  db.upsertDocument({ path: 'a.md', source: 'manual', managed_by: 'human' });
  assert.equal(db.countDocuments(), 1);
});

test('削除ができる', (t) => {
  const db = tmpDir(t).open();
  db.upsertDocument({ path: 'a.md', source: 'esa', managed_by: 'esa-sync' });
  assert.equal(db.deleteDocument('a.md'), 1);
  assert.equal(db.getDocument('a.md'), undefined);
});
