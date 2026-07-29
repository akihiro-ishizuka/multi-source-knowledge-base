import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { runBackfill, collectMarkdownFiles } from '../tools/backfill-metadata.js';
import { hashBody, parseFrontmatter } from '../tools/lib/frontmatter.js';
import { openSyncState } from '../tools/lib/sync-state.js';
import { resolveGitOutputDirs } from '../tools/lib/metadata-schema.js';

// ---------------------------------------------------------------------------
// フィクスチャ: docs/ 配下の実測パターンを再現する
// ---------------------------------------------------------------------------

const FIXTURES = {
  // esa: frontmatter=LF / 本文=CRLF の混在
  'チーム内定例/設計効率化/2026_07_23_定例.md':
    '---\ntitle: "定例"\ndate: "2026-07-23"\ntags: []\npost_number: 5100\nurl: "https://abist.esa.io/posts/5100"\n---\n\n# 議事\r\n決定事項\r\n',
  // esa: Archived 配下
  'チーム内定例/Archived/設計効率化/古い記事.md':
    '---\ntitle: "古い記事"\npost_number: 4744\n---\n\n本文\r\n',
  // esa: 要件文書
  '蛇腹形状の自動設計/要件/REQ-001.md':
    '---\ntitle: "要件"\npost_number: 4800\n---\n\n要件本文\n',
  // 手書き（frontmatter なし）
  'superpowers/plans/plan.md': '# 手書き計画\n\n本文だけ\n',
  // 手書き（frontmatter あり・post_number なし）
  '議事録/手書き議事録.md': '---\ntitle: "手書き"\n---\n\n本文\n',
  // web（全 CRLF・参照コーパス外なので既定の書き換え対象）
  'C-ATIA/blog/entry.md':
    '---\r\ntitle: "ブログ記事"\r\nurl: "https://kantoku.hatenablog.com/entry"\r\ndate: 2026-01-06\r\nsource: web\r\n---\r\n\r\n本文\r\n',
  // web だが参照コーパス配下（既定では対象外・DB のみ）
  'knowledge/catiadoc/online/x.htm.md':
    '---\r\ntitle: "CAA"\r\nurl: "http://catiadoc.free.fr/x.htm"\r\ndate: 2026-01-06\r\nsource: web\r\n---\r\n\r\n本文\r\n',
  // 参照コーパス（別スキーマ・ブロック配列）
  'knowledge/B32doc/md_out/a.md':
    '---\r\nsource_path: C:\\x\\a.logFWK\r\nhash: sha1:abc\r\ntags:\r\n  - catia\r\n---\r\n本文\r\n',
  // git クローン由来
  'catia-macro-generator/README.md': '# README\n\nリポジトリの中身\n',
};

const BATCH_CONFIGS = {
  'catia-macro-generator': {
    type: 'git',
    repository: 'https://github.com/abist-co-ltd/catia-macro-generator',
    outputDir: 'docs/catia-macro-generator',
  },
};

function setup(t, fixtures = FIXTURES) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-'));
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

  for (const [rel, content] of Object.entries(fixtures)) {
    const file = path.join(docsDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  return {
    root,
    docsDir,
    dbPath: path.join(root, 'sync-state.sqlite'),
    reportDir: path.join(root, 'reports'),
    backupDir: path.join(root, 'backup'),
    openDb() {
      const db = openSyncState(path.join(root, 'sync-state.sqlite'));
      opened.push(db);
      return db;
    },
    read(rel) {
      return fs.readFileSync(path.join(docsDir, rel), 'utf8');
    },
    snapshot() {
      return Object.fromEntries(
        collectMarkdownFiles(docsDir).map((rel) => [rel, fs.readFileSync(path.join(docsDir, rel), 'utf8')])
      );
    },
  };
}

function baseOptions(ctx, overrides = {}) {
  return {
    docsDir: ctx.docsDir,
    dbPath: ctx.dbPath,
    reportDir: ctx.reportDir,
    batchConfigs: BATCH_CONFIGS,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 走査
// ---------------------------------------------------------------------------

test('docs 配下の .md を相対 POSIX パスで再帰的に集める', (t) => {
  const ctx = setup(t);
  const files = collectMarkdownFiles(ctx.docsDir);
  assert.equal(files.length, Object.keys(FIXTURES).length);
  assert.ok(files.every((f) => !f.includes('\\')), 'Windows 区切りが残っている');
  assert.ok(files.includes('チーム内定例/設計効率化/2026_07_23_定例.md'));
});

// ---------------------------------------------------------------------------
// 受入条件1: dry-run で変更予定件数と分類根拠を出力できる
// ---------------------------------------------------------------------------

test('dry-run は変更予定件数と分類根拠を返す', async (t) => {
  const ctx = setup(t);
  const report = await runBackfill(baseOptions(ctx, { apply: false }));

  assert.equal(report.mode, 'dry-run');
  assert.equal(report.totals.scanned, 6, '既定では参照コーパスと git 配下を除外する');
  assert.equal(report.totals.willWrite, 6);
  assert.equal(report.skippedFilesTotal, 3, '除外件数が報告されていない');

  const entry = report.entries.find((e) => e.path === 'チーム内定例/設計効率化/2026_07_23_定例.md');
  assert.equal(entry.source, 'esa');
  assert.equal(entry.managed_by, 'esa-sync');
  assert.equal(entry.document_type, 'meeting');
  assert.equal(entry.status, 'active');
  assert.deepEqual(entry.added, ['source', 'managed_by', 'document_type', 'status']);
  assert.ok(entry.reasons.some((r) => r.includes('post_number')), '分類根拠が無い');

  // 件数集計
  assert.equal(report.countsBySource.esa, 3);
  assert.equal(report.countsBySource.manual, 2);
  assert.equal(report.countsBySource.web, 1);
  assert.ok(report.reasonCounts && Object.keys(report.reasonCounts).length > 0);
});

test('dry-run はファイルも DB も一切書き換えない', async (t) => {
  const ctx = setup(t);
  const before = ctx.snapshot();

  await runBackfill(baseOptions(ctx, { apply: false }));

  assert.deepEqual(ctx.snapshot(), before, 'dry-run でファイルが変化した');
  assert.equal(fs.existsSync(ctx.dbPath), false, 'dry-run で DB が作られた');
});

test('dry-run はレポートを reports/ に出力する', async (t) => {
  const ctx = setup(t);
  const report = await runBackfill(baseOptions(ctx, { apply: false }));

  assert.ok(report.reportPath, 'reportPath が無い');
  assert.ok(fs.existsSync(report.reportPath));
  const saved = JSON.parse(fs.readFileSync(report.reportPath, 'utf8'));
  assert.equal(saved.mode, 'dry-run');
  assert.equal(saved.totals.scanned, report.totals.scanned);
});

// ---------------------------------------------------------------------------
// 受入条件3: manual 文書を自動管理文書として誤分類しない
// ---------------------------------------------------------------------------

test('手書き文書を manual / human に分類する', async (t) => {
  const ctx = setup(t);
  const report = await runBackfill(baseOptions(ctx, { apply: false }));

  for (const p of ['superpowers/plans/plan.md', '議事録/手書き議事録.md']) {
    const entry = report.entries.find((e) => e.path === p);
    assert.equal(entry.source, 'manual', `${p} が manual でない`);
    assert.equal(entry.managed_by, 'human', `${p} が human でない`);
  }
});

// ---------------------------------------------------------------------------
// 除外・絞り込み
// ---------------------------------------------------------------------------

test('既定で参照コーパスと git 出力先を書き換え対象から外す', async (t) => {
  const ctx = setup(t);
  const report = await runBackfill(baseOptions(ctx, { apply: false }));
  const paths = report.entries.map((e) => e.path);
  assert.ok(!paths.includes('knowledge/B32doc/md_out/a.md'), 'B32doc が対象に入った');
  assert.ok(!paths.includes('knowledge/catiadoc/online/x.htm.md'), 'catiadoc が対象に入った');
  assert.ok(!paths.includes('catia-macro-generator/README.md'), 'git 配下が対象に入った');
  // 参照コーパス外の web 文書は既定で対象
  assert.ok(paths.includes('C-ATIA/blog/entry.md'));
});

test('--include で対象を絞れる', async (t) => {
  const ctx = setup(t);
  const report = await runBackfill(baseOptions(ctx, { apply: false, include: ['チーム内定例'] }));
  assert.equal(report.totals.scanned, 2);
  assert.ok(report.entries.every((e) => e.path.startsWith('チーム内定例/')));
});

test('--exclude で対象を除ける', async (t) => {
  const ctx = setup(t);
  const report = await runBackfill(
    baseOptions(ctx, { apply: false, exclude: ['チーム内定例', 'knowledge'] })
  );
  const paths = report.entries.map((e) => e.path);
  assert.ok(!paths.some((p) => p.startsWith('チーム内定例/')));
  assert.ok(!paths.some((p) => p.startsWith('knowledge/')));
});

test('--include を明示すれば参照コーパスも DB のみ対象にできる', async (t) => {
  const ctx = setup(t);
  const report = await runBackfill(
    baseOptions(ctx, { apply: false, include: ['knowledge/B32doc'] })
  );
  assert.equal(report.totals.scanned, 1);
  const entry = report.entries[0];
  assert.equal(entry.action, 'db-only', '参照コーパスをファイル書き換え対象にしてはいけない');
  assert.equal(entry.document_type, 'reference');
});

test('git 由来は明示指定しても db-only にする', async (t) => {
  const ctx = setup(t);
  const report = await runBackfill(
    baseOptions(ctx, { apply: false, include: ['catia-macro-generator'] })
  );
  assert.equal(report.entries[0].action, 'db-only');
  assert.equal(report.entries[0].source, 'git');
});

// ---------------------------------------------------------------------------
// 受入条件2: apply 前後で本文ハッシュが一致する
// ---------------------------------------------------------------------------

test('apply 後も全ファイルの本文ハッシュが一致する', async (t) => {
  const ctx = setup(t);
  const before = ctx.snapshot();

  const report = await runBackfill(baseOptions(ctx, { apply: true }));

  assert.equal(report.mode, 'apply');
  assert.equal(report.totals.written, 6);
  assert.equal(report.totals.bodyHashMismatch, 0);
  assert.equal(report.totals.errors, 0);

  for (const [rel,原文] of Object.entries(before)) {
    const 現在 = ctx.read(rel);
    assert.equal(hashBody(現在), hashBody(原文), `${rel} の本文が変化した`);
  }
});

test('apply は 4 キーだけを追記し既存キーと改行コードを保つ', async (t) => {
  const ctx = setup(t);
  await runBackfill(baseOptions(ctx, { apply: true }));

  // esa（frontmatter=LF / 本文=CRLF）
  const esa = ctx.read('チーム内定例/設計効率化/2026_07_23_定例.md');
  assert.ok(esa.includes('\nsource: esa\n'));
  assert.ok(esa.includes('\nmanaged_by: esa-sync\n'));
  assert.ok(esa.includes('\ndocument_type: meeting\n'));
  assert.ok(esa.includes('\nstatus: active\n'));
  assert.ok(esa.includes('# 議事\r\n'), '本文の CRLF が壊れた');
  const fm = parseFrontmatter(esa);
  assert.deepEqual(fm.keys, [
    'title', 'date', 'tags', 'post_number', 'url',
    'source', 'managed_by', 'document_type', 'status',
  ]);

  // web（全 CRLF）: 既存の source: web は書き換えない
  const web = ctx.read('C-ATIA/blog/entry.md');
  assert.ok(web.includes('source: web\r\n'));
  assert.ok(web.includes('managed_by: web-sync\r\n'), 'CRLF で追記されていない');
  assert.equal((web.match(/^source:/gm) || []).length, 1, 'source が重複した');

  // 手書き（frontmatter なし）→ 新規作成しても本文は不変
  const manual = ctx.read('superpowers/plans/plan.md');
  assert.equal(manual, '---\nsource: manual\nmanaged_by: human\ndocument_type: knowledge\nstatus: active\n---\n# 手書き計画\n\n本文だけ\n');
});

test('Archived 配下は status: archived になる', async (t) => {
  const ctx = setup(t);
  await runBackfill(baseOptions(ctx, { apply: true }));
  assert.ok(ctx.read('チーム内定例/Archived/設計効率化/古い記事.md').includes('status: archived'));
});

test('apply は sync-state DB に記録する', async (t) => {
  const ctx = setup(t);
  await runBackfill(baseOptions(ctx, { apply: true }));

  const db = ctx.openDb();
  assert.equal(db.countDocuments(), 6);

  const row = db.getDocument('チーム内定例/設計効率化/2026_07_23_定例.md');
  assert.equal(row.source, 'esa');
  assert.equal(row.post_number, 5100);
  assert.equal(row.title, '定例');
  assert.equal(row.local_content_hash, hashBody(ctx.read('チーム内定例/設計効率化/2026_07_23_定例.md')));
  assert.equal(row.sync_status, 'synced');
  // backfill は取得元を見ていないので source 側の情報は入れない
  assert.equal(row.source_content_hash, null);
});

test('db-only 対象はファイルを書かずに DB だけ記録する', async (t) => {
  const ctx = setup(t);
  const before = ctx.read('knowledge/B32doc/md_out/a.md');

  await runBackfill(baseOptions(ctx, { apply: true, include: ['knowledge/B32doc'] }));

  assert.equal(ctx.read('knowledge/B32doc/md_out/a.md'), before, 'B32doc を書き換えた');
  const db = ctx.openDb();
  const row = db.getDocument('knowledge/B32doc/md_out/a.md');
  assert.equal(row.document_type, 'reference');
  assert.equal(row.local_content_hash, hashBody(before));
});

test('--backup-dir で書き換え前のファイルを保全する', async (t) => {
  const ctx = setup(t);
  const before = ctx.read('チーム内定例/設計効率化/2026_07_23_定例.md');

  const report = await runBackfill(baseOptions(ctx, { apply: true, backupDir: ctx.backupDir }));

  assert.ok(report.backupDir);
  const backed = path.join(report.backupDir, 'チーム内定例/設計効率化/2026_07_23_定例.md');
  assert.ok(fs.existsSync(backed), 'バックアップが無い');
  assert.equal(fs.readFileSync(backed, 'utf8'), before, 'バックアップ内容が違う');
});

// ---------------------------------------------------------------------------
// 冪等性・再実行
// ---------------------------------------------------------------------------

test('apply を再実行してもファイルは変化しない（冪等）', async (t) => {
  const ctx = setup(t);
  await runBackfill(baseOptions(ctx, { apply: true }));
  const afterFirst = ctx.snapshot();

  const second = await runBackfill(baseOptions(ctx, { apply: true }));

  assert.deepEqual(ctx.snapshot(), afterFirst, '2 回目の apply でファイルが変化した');
  assert.equal(second.totals.written, 0);
  assert.equal(second.totals.unchanged, 6);
});

test('人間が変更した status を apply が上書きしない', async (t) => {
  const ctx = setup(t);
  await runBackfill(baseOptions(ctx, { apply: true }));

  const target = path.join(ctx.docsDir, 'チーム内定例/設計効率化/2026_07_23_定例.md');
  fs.writeFileSync(target, ctx.read('チーム内定例/設計効率化/2026_07_23_定例.md').replace('status: active', 'status: deprecated'));

  await runBackfill(baseOptions(ctx, { apply: true }));
  assert.ok(ctx.read('チーム内定例/設計効率化/2026_07_23_定例.md').includes('status: deprecated'));
});

// ---------------------------------------------------------------------------
// git 出力先の解決
// ---------------------------------------------------------------------------

test('batch-config.js の git バッチから出力先を解決する', () => {
  const dirs = resolveGitOutputDirs({
    a: { type: 'git', repository: 'https://github.com/x/repo-a.git', outputDir: 'docs/repo-a' },
    b: { type: 'git', repository: 'https://github.com/x/repo-b.git' },
    c: { type: 'git', repository: 'https://github.com/x/repo-c.git', outputDir: 'repo-c' },
    d: { type: 'web', url: 'http://x' },
    e: ['カテゴリ'],
  });
  assert.deepEqual(dirs.sort(), ['docs/repo-a', 'docs/repo-b', 'docs/repo-c']);
});
