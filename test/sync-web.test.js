import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

import { extractLinksFromMarkdown } from '../download-web.js';
import { openSyncState } from '../tools/lib/sync-state.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// Markdown からのリンク抽出（304 時にクロールを継続するために使う）
// ---------------------------------------------------------------------------

test('保存済み Markdown から同一ドメインのリンクを抽出する', () => {
  const md = [
    '[内部](http://example.com/a)',
    '[別ドメイン](http://other.com/b)',
    '<http://example.com/c>',
    '[フラグメント付き](http://example.com/d#sec)',
    '![画像](http://example.com/img.png)',
  ].join('\n');

  const links = extractLinksFromMarkdown(md, 'http://example.com');
  assert.ok(links.includes('http://example.com/a'));
  assert.ok(links.includes('http://example.com/c'));
  assert.ok(links.includes('http://example.com/d'), 'フラグメントを除去していない');
  assert.ok(!links.some((l) => l.includes('other.com')), '別ドメインを拾った');
});

test('リンクが無ければ空配列', () => {
  assert.deepEqual(extractLinksFromMarkdown('# 見出しだけ', 'http://example.com'), []);
});

// ---------------------------------------------------------------------------
// 実 HTTP サーバを立てて条件付きGETを検証する
// ---------------------------------------------------------------------------

/**
 * ETag と本文を差し替えられるテスト用サーバ。
 * If-None-Match が現在の ETag と一致したら 304 を返す。
 */
function startServer(state) {
  const server = http.createServer((req, res) => {
    state.requests.push({ url: req.url, headers: req.headers });

    if (req.url !== '/' && req.url !== '/index.html') {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end('<html><body>not found</body></html>');
      return;
    }

    if (state.status && state.status !== 200) {
      res.writeHead(state.status, { 'Content-Type': 'text/html' });
      res.end('<html><body>error</body></html>');
      return;
    }

    if (req.headers['if-none-match'] && req.headers['if-none-match'] === state.etag) {
      res.writeHead(304, { ETag: state.etag });
      res.end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ETag: state.etag });
    res.end(`<html><head><title>${state.title}</title></head><body>${state.body}</body></html>`);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/** download-web.js を子プロセスで実行する（グローバル状態を持つため毎回新しいプロセスで） */
function runDownloadWeb({ url, outputDir, dbPath, extraArgs = [] }) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [path.join(ROOT, 'download-web.js'), url, '--output-dir', outputDir, '--max-depth', '1', '--delay', '0', '--concurrency', '1', ...extraArgs],
      {
        cwd: ROOT,
        env: { ...process.env, KB_SYNC_STATE_PATH: dbPath },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

test('条件付きGETで未変更ページを上書きしない（受入条件1・3）', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-web-'));
  const outputDir = 'docs/_test_sync_web';
  const outputAbs = path.join(ROOT, outputDir);
  const dbPath = path.join(tmp, 'sync-state.sqlite');

  const state = { etag: '"v1"', title: 'ページ1', body: '<p>最初の本文</p>', requests: [], status: 200 };
  const { server, port } = await startServer(state);
  const url = `http://127.0.0.1:${port}/`;

  t.after(() => {
    server.close();
    fs.rmSync(outputAbs, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // --- 1回目: 新規保存 ---
  const first = await runDownloadWeb({ url, outputDir, dbPath });
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /保存しました/);

  const files = fs.readdirSync(outputAbs).filter((f) => f.endsWith('.md'));
  assert.equal(files.length, 1);
  const filePath = path.join(outputAbs, files[0]);
  const contentAfterFirst = fs.readFileSync(filePath, 'utf8');
  const mtimeAfterFirst = fs.statSync(filePath).mtimeMs;

  assert.ok(contentAfterFirst.includes('最初の本文'));
  assert.ok(contentAfterFirst.includes('managed_by: web-sync'));

  // DB に ETag が記録されている
  const db1 = openSyncState(dbPath);
  const rows1 = db1.listDocuments();
  assert.equal(rows1.length, 1);
  assert.equal(rows1[0].etag, '"v1"');
  db1.close();

  // --- 2回目: ETag 一致で 304 ---
  await new Promise((r) => setTimeout(r, 15));
  const second = await runDownloadWeb({ url, outputDir, dbPath });
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /304/, '条件付きGETが効いていない');

  assert.equal(fs.readFileSync(filePath, 'utf8'), contentAfterFirst);
  assert.equal(fs.statSync(filePath).mtimeMs, mtimeAfterFirst, '未変更なのに書き換えた');

  // サーバ側で If-None-Match を受け取っている
  const conditional = state.requests.filter((r) => r.headers['if-none-match']);
  assert.ok(conditional.length > 0, 'If-None-Match を送っていない');

  // --- 3回目: 取得元が変わったら更新する ---
  state.etag = '"v2"';
  state.body = '<p>更新後の本文</p>';
  const third = await runDownloadWeb({ url, outputDir, dbPath });
  assert.equal(third.code, 0, third.err);

  const updated = fs.readFileSync(filePath, 'utf8');
  assert.ok(updated.includes('更新後の本文'), '取得元更新が反映されていない');

  const db2 = openSyncState(dbPath);
  assert.equal(db2.getDocument(rows1[0].path).etag, '"v2"');
  db2.close();
});

test('ローカル編集があれば取得元更新でも上書きしない（受入条件2）', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-web-'));
  const outputDir = 'docs/_test_sync_web_conflict';
  const outputAbs = path.join(ROOT, outputDir);
  const dbPath = path.join(tmp, 'sync-state.sqlite');

  const state = { etag: '"v1"', title: 'ページ', body: '<p>本文</p>', requests: [], status: 200 };
  const { server, port } = await startServer(state);
  const url = `http://127.0.0.1:${port}/`;

  t.after(() => {
    server.close();
    fs.rmSync(outputAbs, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await runDownloadWeb({ url, outputDir, dbPath });
  const filePath = path.join(outputAbs, fs.readdirSync(outputAbs).find((f) => f.endsWith('.md')));

  // ローカルで編集
  fs.writeFileSync(filePath, fs.readFileSync(filePath, 'utf8') + '\n\nローカル追記\n');
  const edited = fs.readFileSync(filePath, 'utf8');

  // 取得元も変更
  state.etag = '"v2"';
  state.body = '<p>取得元も更新</p>';

  const result = await runDownloadWeb({ url, outputDir, dbPath });
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /競合/);
  assert.equal(fs.readFileSync(filePath, 'utf8'), edited, 'ローカル編集を上書きした');

  const db = openSyncState(dbPath);
  assert.equal(db.listDocuments()[0].sync_status, 'conflict');
  db.close();

  // --force なら取得元を優先する
  const forced = await runDownloadWeb({ url, outputDir, dbPath, extraArgs: ['--force'] });
  assert.equal(forced.code, 0, forced.err);
  assert.ok(fs.readFileSync(filePath, 'utf8').includes('取得元も更新'));
});

test('HTTP 失敗でローカルファイルを消さない（受入条件3）', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-web-'));
  const outputDir = 'docs/_test_sync_web_error';
  const outputAbs = path.join(ROOT, outputDir);
  const dbPath = path.join(tmp, 'sync-state.sqlite');

  const state = { etag: '"v1"', title: 'ページ', body: '<p>本文</p>', requests: [], status: 200 };
  const { server, port } = await startServer(state);
  const url = `http://127.0.0.1:${port}/`;

  t.after(() => {
    server.close();
    fs.rmSync(outputAbs, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await runDownloadWeb({ url, outputDir, dbPath });
  const filePath = path.join(outputAbs, fs.readdirSync(outputAbs).find((f) => f.endsWith('.md')));
  const before = fs.readFileSync(filePath, 'utf8');

  // サーバが 500 を返すようにする
  state.status = 500;
  const result = await runDownloadWeb({ url, outputDir, dbPath });

  assert.ok(fs.existsSync(filePath), 'HTTP 失敗でファイルが消えた');
  assert.equal(fs.readFileSync(filePath, 'utf8'), before, 'HTTP 失敗でファイルが変わった');

  const db = openSyncState(dbPath);
  const row = db.listDocuments()[0];
  assert.notEqual(row.sync_status, 'source_missing', 'HTTP 失敗を削除扱いにした');
  assert.match(row.sync_error || '', /500/);
  db.close();
});
