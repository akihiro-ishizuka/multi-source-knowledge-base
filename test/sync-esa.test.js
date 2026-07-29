import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { savePost, resolvePostPath } from '../download-article.js';
import { hashBody, sha256 } from '../tools/lib/frontmatter.js';
import { openSyncState } from '../tools/lib/sync-state.js';
import { getSyncState } from '../tools/lib/doc-record.js';

/**
 * savePost は doc-record.js のプロセス内シングルトン DB を使う。
 * テスト用 DB は KB_SYNC_STATE_PATH で差し替えるが、シングルトンは 1 度しか
 * 開かれないため、このファイル全体で 1 つの DB / 1 つの docs ディレクトリを共有する。
 */
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-esa-'));
const DOCS_DIR = path.join(process.cwd(), 'docs');
const OUTPUT_DIR = 'docs/_test_sync_esa';
const OUTPUT_ABS = path.join(process.cwd(), OUTPUT_DIR);

process.env.KB_SYNC_STATE_PATH = path.join(TMP_ROOT, 'sync-state.sqlite');

test.after(() => {
  try {
    getSyncState()?.close();
  } catch {
    /* 既に閉じている */
  }
  fs.rmSync(OUTPUT_ABS, { recursive: true, force: true });
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

let counter = 0;
function makePost(overrides = {}) {
  counter += 1;
  return {
    name: `テスト記事${counter}`,
    created_at: '2026-07-01T10:00:00+09:00',
    updated_at: '2026-07-01T10:00:00+09:00',
    created_by: { screen_name: 'tester' },
    updated_by: { screen_name: 'tester' },
    category: '同期テスト',
    tags: [],
    number: 90000 + counter,
    url: `https://abist.esa.io/posts/${90000 + counter}`,
    body_md: `# 見出し${counter}\r\n\r\n本文\r\n`,
    ...overrides,
  };
}

function readSaved(post) {
  return fs.readFileSync(resolvePostPath(post, OUTPUT_DIR).filePath, 'utf8');
}

function relPathOf(post) {
  return path
    .relative(DOCS_DIR, resolvePostPath(post, OUTPUT_DIR).filePath)
    .replace(/\\/g, '/');
}

function dbRow(post) {
  return getSyncState().getDocument(relPathOf(post));
}

// ---------------------------------------------------------------------------
// 受入条件: 未変更文書を上書きしない
// ---------------------------------------------------------------------------

test('初回は create で保存する', async () => {
  const post = makePost();
  const result = await savePost({ post }, OUTPUT_DIR);
  assert.equal(result.action, 'create');
  assert.ok(fs.existsSync(resolvePostPath(post, OUTPUT_DIR).filePath));
  assert.equal(dbRow(post).sync_status, 'synced');
});

test('同じ内容を再同期しても unchanged でファイルに触れない（受入条件1）', async () => {
  const post = makePost();
  await savePost({ post }, OUTPUT_DIR);

  const filePath = resolvePostPath(post, OUTPUT_DIR).filePath;
  const before = fs.statSync(filePath).mtimeMs;
  const contentBefore = fs.readFileSync(filePath, 'utf8');

  await new Promise((r) => setTimeout(r, 15));
  const result = await savePost({ post }, OUTPUT_DIR);

  assert.equal(result.action, 'unchanged');
  assert.equal(fs.readFileSync(filePath, 'utf8'), contentBefore);
  assert.equal(fs.statSync(filePath).mtimeMs, before, '未変更なのにファイルを書き換えた');
});

test('updated_at だけ新しく本文が同じなら上書きしない', async () => {
  const post = makePost();
  await savePost({ post }, OUTPUT_DIR);
  const filePath = resolvePostPath(post, OUTPUT_DIR).filePath;
  const before = fs.statSync(filePath).mtimeMs;

  await new Promise((r) => setTimeout(r, 15));
  const result = await savePost({ post: { ...post, updated_at: '2026-07-25T10:00:00+09:00' } }, OUTPUT_DIR);

  assert.equal(result.action, 'unchanged');
  assert.equal(fs.statSync(filePath).mtimeMs, before);
});

test('取得元の本文が変わったら update する', async () => {
  const post = makePost();
  await savePost({ post }, OUTPUT_DIR);

  const updated = { ...post, body_md: '# 見出し\r\n\r\n更新後の本文\r\n', updated_at: '2026-07-25T10:00:00+09:00' };
  const result = await savePost({ post: updated }, OUTPUT_DIR);

  assert.equal(result.action, 'update');
  assert.ok(readSaved(post).includes('更新後の本文'));
  assert.equal(dbRow(post).source_content_hash, sha256(updated.body_md));
});

// ---------------------------------------------------------------------------
// 受入条件: ローカル編集を自動上書きしない
// ---------------------------------------------------------------------------

test('ローカル編集があり取得元が未変更なら上書きしない', async () => {
  const post = makePost();
  await savePost({ post }, OUTPUT_DIR);

  const filePath = resolvePostPath(post, OUTPUT_DIR).filePath;
  fs.writeFileSync(filePath, fs.readFileSync(filePath, 'utf8') + 'ローカル追記\r\n');
  const edited = fs.readFileSync(filePath, 'utf8');

  const result = await savePost({ post }, OUTPUT_DIR);

  assert.equal(result.action, 'local_modified');
  assert.equal(fs.readFileSync(filePath, 'utf8'), edited, 'ローカル編集を消した');
  assert.equal(dbRow(post).sync_status, 'modified_local');
});

test('ローカル編集 かつ 取得元更新 は conflict にして上書きしない（受入条件2）', async () => {
  const post = makePost();
  await savePost({ post }, OUTPUT_DIR);

  const filePath = resolvePostPath(post, OUTPUT_DIR).filePath;
  fs.writeFileSync(filePath, fs.readFileSync(filePath, 'utf8') + 'ローカル追記\r\n');
  const edited = fs.readFileSync(filePath, 'utf8');

  const updated = { ...post, body_md: '# 見出し\r\n\r\n取得元も更新\r\n', updated_at: '2026-07-25T10:00:00+09:00' };
  const result = await savePost({ post: updated }, OUTPUT_DIR);

  assert.equal(result.action, 'conflict');
  assert.equal(fs.readFileSync(filePath, 'utf8'), edited, 'conflict なのに上書きした');
  assert.equal(dbRow(post).sync_status, 'conflict');
});

test('conflict は再実行しても conflict のまま（取得元状態を勝手に進めない）', async () => {
  const post = makePost();
  await savePost({ post }, OUTPUT_DIR);

  const filePath = resolvePostPath(post, OUTPUT_DIR).filePath;
  fs.writeFileSync(filePath, fs.readFileSync(filePath, 'utf8') + 'ローカル追記\r\n');

  const updated = { ...post, body_md: '# 見出し\r\n\r\n取得元も更新\r\n', updated_at: '2026-07-25T10:00:00+09:00' };

  // 書き込まなかったのに source_content_hash を更新してしまうと、
  // 2回目は「取得元は未変更」と判定されて競合が消えたように見える
  assert.equal((await savePost({ post: updated }, OUTPUT_DIR)).action, 'conflict');
  assert.equal((await savePost({ post: updated }, OUTPUT_DIR)).action, 'conflict');
  assert.equal((await savePost({ post: updated }, OUTPUT_DIR)).action, 'conflict');
  assert.equal(dbRow(post).sync_status, 'conflict');
});

test('--force 相当を指定したときだけ conflict を上書きする', async () => {
  const post = makePost();
  await savePost({ post }, OUTPUT_DIR);

  const filePath = resolvePostPath(post, OUTPUT_DIR).filePath;
  fs.writeFileSync(filePath, fs.readFileSync(filePath, 'utf8') + 'ローカル追記\r\n');

  const updated = { ...post, body_md: '# 見出し\r\n\r\n取得元優先\r\n', updated_at: '2026-07-25T10:00:00+09:00' };
  const result = await savePost({ post: updated }, OUTPUT_DIR, { force: true });

  assert.equal(result.action, 'conflict_overwritten');
  assert.ok(fs.readFileSync(filePath, 'utf8').includes('取得元優先'));
  assert.equal(dbRow(post).sync_status, 'synced');
});

test('記録が無い既存ファイルは adopt で上書きしない', async () => {
  const post = makePost();
  const { dirPath, filePath } = resolvePostPath(post, OUTPUT_DIR);
  fs.mkdirSync(dirPath, { recursive: true });
  fs.writeFileSync(filePath, '---\ntitle: "手で置いた"\n---\n\n中身\n');
  const before = fs.readFileSync(filePath, 'utf8');

  const result = await savePost({ post }, OUTPUT_DIR);

  assert.equal(result.action, 'adopt');
  assert.equal(fs.readFileSync(filePath, 'utf8'), before, '記録が無いだけで上書きした');
  assert.equal(dbRow(post).local_content_hash, hashBody(before));
  assert.equal(dbRow(post).source_content_hash, null, '一致の保証が無い取得元ハッシュを入れてはいけない');
});

// ---------------------------------------------------------------------------
// dry-run
// ---------------------------------------------------------------------------

test('dry-run はファイルも DB も書き換えない', async () => {
  const post = makePost();
  const result = await savePost({ post }, OUTPUT_DIR, { dryRun: true });

  assert.equal(result.action, 'create');
  assert.equal(fs.existsSync(resolvePostPath(post, OUTPUT_DIR).filePath), false);
  assert.equal(dbRow(post), undefined);
});

// ---------------------------------------------------------------------------
// 受入条件: 同じ同期を再実行しても結果が安定する
// ---------------------------------------------------------------------------

test('3回連続で同期しても create → unchanged → unchanged で安定する', async () => {
  const post = makePost();
  const actions = [];
  for (let i = 0; i < 3; i++) {
    actions.push((await savePost({ post }, OUTPUT_DIR)).action);
  }
  assert.deepEqual(actions, ['create', 'unchanged', 'unchanged']);
});

test('update 後の再同期は unchanged になる', async () => {
  const post = makePost();
  await savePost({ post }, OUTPUT_DIR);

  const updated = { ...post, body_md: '# 変更\r\n', updated_at: '2026-07-25T10:00:00+09:00' };
  assert.equal((await savePost({ post: updated }, OUTPUT_DIR)).action, 'update');
  assert.equal((await savePost({ post: updated }, OUTPUT_DIR)).action, 'unchanged');
  assert.equal((await savePost({ post: updated }, OUTPUT_DIR)).action, 'unchanged');
});

// ---------------------------------------------------------------------------
// 人間が決めた値の保全
// ---------------------------------------------------------------------------

test('update しても人間が変えた status を維持する', async () => {
  const post = makePost();
  await savePost({ post }, OUTPUT_DIR);

  const filePath = resolvePostPath(post, OUTPUT_DIR).filePath;
  fs.writeFileSync(filePath, fs.readFileSync(filePath, 'utf8').replace('status: active', 'status: deprecated'));
  // 本文は変えていないので local_content_hash は一致したまま

  const updated = { ...post, body_md: '# 更新\r\n', updated_at: '2026-07-25T10:00:00+09:00' };
  const result = await savePost({ post: updated }, OUTPUT_DIR);

  assert.equal(result.action, 'update');
  const content = fs.readFileSync(filePath, 'utf8');
  assert.ok(content.includes('status: deprecated'), '同期が業務状態を戻した');
  assert.ok(content.includes('# 更新'), '本文が更新されていない');
});
