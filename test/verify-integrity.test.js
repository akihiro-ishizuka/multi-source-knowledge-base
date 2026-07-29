import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { runVerify, compareSourceUpdates } from '../tools/verify-integrity.js';
import { runBackfill } from '../tools/backfill-metadata.js';
import { openSyncState } from '../tools/lib/sync-state.js';

const FIXTURES = {
  'チーム内定例/設計効率化/定例.md':
    '---\ntitle: "定例"\npost_number: 5100\n---\n\n本文\r\n',
  'チーム内定例/設計効率化/別の記事.md':
    '---\ntitle: "別"\npost_number: 5101\n---\n\n本文2\r\n',
  '議事録/手書き.md': '---\ntitle: "手書き"\n---\n\n手書き本文\n',
};

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-'));
  const docsDir = path.join(root, 'docs');
  const opened = [];
  t.after(() => {
    for (const db of opened) {
      try {
        db.close();
      } catch {
        /* 既に閉じている */
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  for (const [rel, content] of Object.entries(FIXTURES)) {
    const file = path.join(docsDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  const ctx = {
    root,
    docsDir,
    dbPath: path.join(root, 'sync-state.sqlite'),
    reportDir: path.join(root, 'reports'),
    openDb() {
      const db = openSyncState(ctx.dbPath);
      opened.push(db);
      return db;
    },
    write(rel, content) {
      fs.writeFileSync(path.join(docsDir, rel), content);
    },
    read(rel) {
      return fs.readFileSync(path.join(docsDir, rel), 'utf8');
    },
    remove(rel) {
      fs.rmSync(path.join(docsDir, rel));
    },
  };
  return ctx;
}

/** backfill --apply で DB を作ってから検査する（実運用と同じ順序） */
async function seed(ctx) {
  await runBackfill({
    docsDir: ctx.docsDir,
    dbPath: ctx.dbPath,
    reportDir: ctx.reportDir,
    batchConfigs: {},
    apply: true,
  });
}

function verifyOptions(ctx, overrides = {}) {
  return {
    docsDir: ctx.docsDir,
    dbPath: ctx.dbPath,
    reportDir: ctx.reportDir,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 受入条件4: 自動管理文書のローカル変更を検出できる
// ---------------------------------------------------------------------------

test('変更が無ければ ok と報告する', async (t) => {
  const ctx = setup(t);
  await seed(ctx);

  const report = await runVerify(verifyOptions(ctx));
  assert.equal(report.totals.tracked, 3);
  assert.equal(report.totals.ok, 3);
  assert.equal(report.totals.modifiedLocal, 0);
  assert.equal(report.totals.missingLocal, 0);
  assert.equal(report.totals.untracked, 0);
});

test('自動管理文書の本文編集を modified_local として検出する（受入条件4）', async (t) => {
  const ctx = setup(t);
  await seed(ctx);

  ctx.write('チーム内定例/設計効率化/定例.md', ctx.read('チーム内定例/設計効率化/定例.md') + '追記\r\n');

  const report = await runVerify(verifyOptions(ctx));
  assert.equal(report.totals.modifiedLocal, 1);

  const found = report.findings.find((f) => f.path === 'チーム内定例/設計効率化/定例.md');
  assert.equal(found.type, 'modified_local');
  assert.equal(found.managed_by, 'esa-sync');
  assert.ok(found.expectedHash && found.actualHash && found.expectedHash !== found.actualHash);
});

test('frontmatter だけの変更はローカル編集として扱わない', async (t) => {
  const ctx = setup(t);
  await seed(ctx);

  // 人間が業務状態を変えただけ（本文は不変）
  ctx.write(
    'チーム内定例/設計効率化/定例.md',
    ctx.read('チーム内定例/設計効率化/定例.md').replace('status: active', 'status: deprecated')
  );

  const report = await runVerify(verifyOptions(ctx));
  assert.equal(report.totals.modifiedLocal, 0, 'メタデータ更新を本文編集と誤検知した');
  assert.equal(report.totals.metadataChanged, 1);
});

test('手書き文書の編集は modified_local にしない（管理対象外）', async (t) => {
  const ctx = setup(t);
  await seed(ctx);

  ctx.write('議事録/手書き.md', ctx.read('議事録/手書き.md') + '追記\n');

  const report = await runVerify(verifyOptions(ctx));
  assert.equal(report.totals.modifiedLocal, 0);
  assert.equal(report.totals.manualEdited, 1, '手書き文書の変更は別枠で報告する');
});

// ---------------------------------------------------------------------------
// ファイルの欠落・未追跡
// ---------------------------------------------------------------------------

test('DB にあってファイルが無い場合は missing_local として報告する', async (t) => {
  const ctx = setup(t);
  await seed(ctx);
  ctx.remove('チーム内定例/設計効率化/定例.md');

  const report = await runVerify(verifyOptions(ctx));
  assert.equal(report.totals.missingLocal, 1);
  const found = report.findings.find((f) => f.type === 'missing_local');
  assert.equal(found.path, 'チーム内定例/設計効率化/定例.md');
});

test('ローカル欠落だけでは source_missing にしない（設計原則5）', async (t) => {
  const ctx = setup(t);
  await seed(ctx);
  ctx.remove('チーム内定例/設計効率化/定例.md');

  await runVerify(verifyOptions(ctx));

  const db = ctx.openDb();
  const row = db.getDocument('チーム内定例/設計効率化/定例.md');
  assert.notEqual(row.sync_status, 'source_missing');
  assert.equal(row.missing_count, 0, 'ローカル欠落で取得元の欠落カウントを増やしてはいけない');
});

test('DB に無いファイルは untracked として報告する', async (t) => {
  const ctx = setup(t);
  await seed(ctx);
  ctx.write('議事録/新しい手書き.md', '# 新規\n\n本文\n');

  const report = await runVerify(verifyOptions(ctx));
  assert.equal(report.totals.untracked, 1);
  assert.equal(report.findings.find((f) => f.type === 'untracked').path, '議事録/新しい手書き.md');
});

test('参照コーパスは既定で untracked に数えない', async (t) => {
  const ctx = setup(t);
  await seed(ctx);
  fs.mkdirSync(path.join(ctx.docsDir, 'knowledge/B32doc/md_out'), { recursive: true });
  ctx.write('knowledge/B32doc/md_out/x.md', '---\r\nhash: sha1:x\r\n---\r\n本文\r\n');

  const report = await runVerify(verifyOptions(ctx));
  assert.equal(report.totals.untracked, 0);
});

// ---------------------------------------------------------------------------
// DB への反映
// ---------------------------------------------------------------------------

test('検出結果を sync_status に反映する', async (t) => {
  const ctx = setup(t);
  await seed(ctx);
  ctx.write('チーム内定例/設計効率化/定例.md', ctx.read('チーム内定例/設計効率化/定例.md') + '追記\r\n');

  await runVerify(verifyOptions(ctx));

  const db = ctx.openDb();
  assert.equal(db.getDocument('チーム内定例/設計効率化/定例.md').sync_status, 'modified_local');
  assert.equal(db.getDocument('チーム内定例/設計効率化/別の記事.md').sync_status, 'synced');
});

test('--no-update を指定すると DB を書き換えない', async (t) => {
  const ctx = setup(t);
  await seed(ctx);
  ctx.write('チーム内定例/設計効率化/定例.md', ctx.read('チーム内定例/設計効率化/定例.md') + '追記\r\n');

  await runVerify(verifyOptions(ctx, { updateDb: false }));

  const db = ctx.openDb();
  assert.equal(db.getDocument('チーム内定例/設計効率化/定例.md').sync_status, 'synced');
});

test('レポートを reports/ に出力する', async (t) => {
  const ctx = setup(t);
  await seed(ctx);

  const report = await runVerify(verifyOptions(ctx));
  assert.ok(fs.existsSync(report.reportPath));
  const saved = JSON.parse(fs.readFileSync(report.reportPath, 'utf8'));
  assert.equal(saved.totals.tracked, 3);
});

// ---------------------------------------------------------------------------
// 取得元更新の検知（ネットワークは注入して検証する）
// ---------------------------------------------------------------------------

test('取得元の updated_at が新しければ remote_updated として検出する', () => {
  const tracked = [
    { path: 'a.md', source: 'esa', post_number: 5100, source_updated_at: '2026-07-01T00:00:00+09:00' },
    { path: 'b.md', source: 'esa', post_number: 5101, source_updated_at: '2026-07-01T00:00:00+09:00' },
    { path: 'c.md', source: 'esa', post_number: 5102, source_updated_at: null },
  ];
  const remote = new Map([
    [5100, { updated_at: '2026-07-25T00:00:00+09:00' }], // 更新あり
    [5101, { updated_at: '2026-07-01T00:00:00+09:00' }], // 変化なし
    // 5102 は一覧に無い
  ]);

  const result = compareSourceUpdates(tracked, remote);

  assert.deepEqual(result.remoteUpdated.map((r) => r.path), ['a.md']);
  assert.deepEqual(result.unchanged.map((r) => r.path), ['b.md']);
  // 一覧不在は「候補」であって欠落確定ではない
  assert.deepEqual(result.notInListing.map((r) => r.path), ['c.md']);
});

test('取得元一覧に無いだけでは欠落と判定しない（設計原則5）', () => {
  const tracked = [{ path: 'a.md', source: 'esa', post_number: 1, source_updated_at: '2026-07-01T00:00:00+09:00' }];
  const result = compareSourceUpdates(tracked, new Map());

  assert.equal(result.notInListing.length, 1);
  assert.equal(result.sourceMissing, undefined, 'source_missing を確定させてはいけない');
  assert.equal(result.notInListing[0].note.includes('候補'), true);
});

test('source_updated_at が未記録なら更新扱いにしない', () => {
  const tracked = [{ path: 'a.md', source: 'esa', post_number: 1, source_updated_at: null }];
  const remote = new Map([[1, { updated_at: '2026-07-25T00:00:00+09:00' }]]);

  const result = compareSourceUpdates(tracked, remote);
  assert.equal(result.remoteUpdated.length, 0);
  assert.equal(result.unknown.length, 1);
});
