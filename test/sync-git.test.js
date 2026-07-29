import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

import { updateGitCache, mirrorCacheToOutput, diffFiles, runGit } from '../download-git.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function git(args, cwd) {
  return new Promise((resolve, reject) => {
    // shell:false — コミットメッセージの空白が引数に分割されるのを防ぐ
    const child = spawn('git', args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`git ${args.join(' ')}: ${err}`))));
  });
}

/** テスト用の上流リポジトリを作る */
async function makeUpstream(dir) {
  fs.mkdirSync(dir, { recursive: true });
  await git(['init', '-b', 'main'], dir);
  await git(['config', 'user.email', 'test@example.com'], dir);
  await git(['config', 'user.name', 'Test'], dir);

  fs.writeFileSync(path.join(dir, 'README.md'), '# 最初\n');
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'a.md'), '# A\n');
  fs.writeFileSync(path.join(dir, 'docs', 'b.md'), '# B\n');
  await git(['add', '.'], dir);
  await git(['commit', '-m', 'first'], dir);
  return dir;
}

function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-git-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return {
    tmp,
    upstream: path.join(tmp, 'upstream'),
    cacheRoot: path.join(tmp, 'cache'),
    output: path.join(tmp, 'output'),
  };
}

test('初回はキャッシュに shallow clone して出力先へ反映する', async (t) => {
  const ctx = setup(t);
  await makeUpstream(ctx.upstream);

  const cache = await updateGitCache(ctx.upstream, 'main', 'repo', { cacheRoot: ctx.cacheRoot });
  assert.equal(cache.ok, true, cache.error);
  assert.equal(cache.cloned, true);
  assert.ok(cache.after, 'コミットが取れていない');
  assert.ok(fs.existsSync(path.join(cache.cacheDir, '.git')), 'キャッシュに .git が無い');

  fs.mkdirSync(ctx.output, { recursive: true });
  const mirror = await mirrorCacheToOutput(cache.cacheDir, ctx.output);

  assert.equal(mirror.added.length, 3);
  assert.equal(mirror.deleted.length, 0);
  assert.ok(fs.existsSync(path.join(ctx.output, 'docs', 'a.md')));
  assert.ok(!fs.existsSync(path.join(ctx.output, '.git')), '.git を出力先へコピーしてはいけない');
});

test('2回目は fetch で差分のみ反映し、未変更ファイルに触れない（受入条件1）', async (t) => {
  const ctx = setup(t);
  await makeUpstream(ctx.upstream);

  const first = await updateGitCache(ctx.upstream, 'main', 'repo', { cacheRoot: ctx.cacheRoot });
  fs.mkdirSync(ctx.output, { recursive: true });
  await mirrorCacheToOutput(first.cacheDir, ctx.output);

  const untouched = path.join(ctx.output, 'docs', 'b.md');
  const mtimeBefore = fs.statSync(untouched).mtimeMs;

  // 上流で a.md だけ変更
  await new Promise((r) => setTimeout(r, 15));
  fs.writeFileSync(path.join(ctx.upstream, 'docs', 'a.md'), '# A 更新\n');
  await git(['add', '.'], ctx.upstream);
  await git(['commit', '-m', 'update a'], ctx.upstream);

  const second = await updateGitCache(ctx.upstream, 'main', 'repo', { cacheRoot: ctx.cacheRoot });
  assert.equal(second.ok, true, second.error);
  assert.equal(second.cloned, false, '2回目に再クローンしている');
  assert.notEqual(second.before, second.after, 'コミットが進んでいない');

  const mirror = await mirrorCacheToOutput(second.cacheDir, ctx.output);

  assert.deepEqual(mirror.updated, ['docs/a.md']);
  assert.equal(mirror.added.length, 0);
  assert.equal(mirror.deleted.length, 0);
  assert.equal(mirror.unchanged, 2);
  assert.equal(fs.readFileSync(path.join(ctx.output, 'docs', 'a.md'), 'utf8'), '# A 更新\n');
  assert.equal(fs.statSync(untouched).mtimeMs, mtimeBefore, '未変更ファイルを書き換えた');
});

test('変更が無ければ何も書き換えない（受入条件5: 再実行の安定性）', async (t) => {
  const ctx = setup(t);
  await makeUpstream(ctx.upstream);

  const first = await updateGitCache(ctx.upstream, 'main', 'repo', { cacheRoot: ctx.cacheRoot });
  fs.mkdirSync(ctx.output, { recursive: true });
  await mirrorCacheToOutput(first.cacheDir, ctx.output);

  const before = Object.fromEntries(
    ['README.md', 'docs/a.md', 'docs/b.md'].map((f) => [f, fs.statSync(path.join(ctx.output, f)).mtimeMs])
  );

  await new Promise((r) => setTimeout(r, 15));
  const second = await updateGitCache(ctx.upstream, 'main', 'repo', { cacheRoot: ctx.cacheRoot });
  assert.equal(second.before, second.after, '変更が無いのにコミットが動いた');

  const mirror = await mirrorCacheToOutput(second.cacheDir, ctx.output);
  assert.equal(mirror.added.length + mirror.updated.length + mirror.deleted.length, 0);
  assert.equal(mirror.unchanged, 3);

  for (const [file, mtime] of Object.entries(before)) {
    assert.equal(fs.statSync(path.join(ctx.output, file)).mtimeMs, mtime, `${file} を書き換えた`);
  }
});

test('上流から消えたファイルだけを削除し一覧を返す', async (t) => {
  const ctx = setup(t);
  await makeUpstream(ctx.upstream);

  const first = await updateGitCache(ctx.upstream, 'main', 'repo', { cacheRoot: ctx.cacheRoot });
  fs.mkdirSync(ctx.output, { recursive: true });
  await mirrorCacheToOutput(first.cacheDir, ctx.output);

  await git(['rm', 'docs/b.md'], ctx.upstream);
  await git(['commit', '-m', 'remove b'], ctx.upstream);

  const second = await updateGitCache(ctx.upstream, 'main', 'repo', { cacheRoot: ctx.cacheRoot });
  const mirror = await mirrorCacheToOutput(second.cacheDir, ctx.output);

  assert.deepEqual(mirror.deleted, ['docs/b.md']);
  assert.ok(!fs.existsSync(path.join(ctx.output, 'docs', 'b.md')));
  assert.ok(fs.existsSync(path.join(ctx.output, 'docs', 'a.md')), '関係ないファイルまで消した');
});

test('新規ファイルの追加を反映する', async (t) => {
  const ctx = setup(t);
  await makeUpstream(ctx.upstream);

  const first = await updateGitCache(ctx.upstream, 'main', 'repo', { cacheRoot: ctx.cacheRoot });
  fs.mkdirSync(ctx.output, { recursive: true });
  await mirrorCacheToOutput(first.cacheDir, ctx.output);

  fs.mkdirSync(path.join(ctx.upstream, 'docs', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(ctx.upstream, 'docs', 'sub', 'c.md'), '# C\n');
  await git(['add', '.'], ctx.upstream);
  await git(['commit', '-m', 'add c'], ctx.upstream);

  const second = await updateGitCache(ctx.upstream, 'main', 'repo', { cacheRoot: ctx.cacheRoot });
  const mirror = await mirrorCacheToOutput(second.cacheDir, ctx.output);

  assert.deepEqual(mirror.added, ['docs/sub/c.md']);
  assert.equal(fs.readFileSync(path.join(ctx.output, 'docs', 'sub', 'c.md'), 'utf8'), '# C\n');
});

test('取得に失敗しても出力先を消さない（受入条件3）', async (t) => {
  const ctx = setup(t);
  await makeUpstream(ctx.upstream);

  const first = await updateGitCache(ctx.upstream, 'main', 'repo', { cacheRoot: ctx.cacheRoot });
  fs.mkdirSync(ctx.output, { recursive: true });
  await mirrorCacheToOutput(first.cacheDir, ctx.output);

  const before = fs.readdirSync(ctx.output);

  // 上流を消して取得を失敗させる
  fs.rmSync(ctx.upstream, { recursive: true, force: true });
  const failed = await updateGitCache(ctx.upstream, 'main', 'repo', { cacheRoot: ctx.cacheRoot });

  assert.equal(failed.ok, false, '失敗するはずが成功した');
  assert.deepEqual(fs.readdirSync(ctx.output), before, '取得失敗で出力先が変化した');
  assert.ok(fs.existsSync(path.join(ctx.output, 'docs', 'a.md')));
});

test('壊れたキャッシュは作り直す', async (t) => {
  const ctx = setup(t);
  await makeUpstream(ctx.upstream);

  const first = await updateGitCache(ctx.upstream, 'main', 'repo', { cacheRoot: ctx.cacheRoot });
  // .git を壊す
  fs.rmSync(path.join(first.cacheDir, '.git'), { recursive: true, force: true });

  const second = await updateGitCache(ctx.upstream, 'main', 'repo', { cacheRoot: ctx.cacheRoot });
  assert.equal(second.ok, true, second.error);
  assert.equal(second.cloned, true, '壊れたキャッシュを作り直していない');
  assert.ok(fs.existsSync(path.join(second.cacheDir, '.git')));
});

test('コミット間の差分ファイル一覧を取れる', async (t) => {
  const ctx = setup(t);
  await makeUpstream(ctx.upstream);

  // shallow だと比較できないため、比較可能な深さで取得する
  const cacheDir = path.join(ctx.cacheRoot, 'full');
  fs.mkdirSync(ctx.cacheRoot, { recursive: true });
  await runGit(['clone', ctx.upstream, cacheDir], ctx.cacheRoot, { quiet: true });
  const before = (await runGit(['rev-parse', 'HEAD'], cacheDir, { quiet: true })).stdout.trim();

  fs.writeFileSync(path.join(ctx.upstream, 'docs', 'a.md'), '# A2\n');
  fs.writeFileSync(path.join(ctx.upstream, 'NEW.md'), '# NEW\n');
  await git(['rm', 'docs/b.md'], ctx.upstream);
  await git(['add', '.'], ctx.upstream);
  await git(['commit', '-m', 'mixed'], ctx.upstream);

  await runGit(['fetch', 'origin'], cacheDir, { quiet: true });
  await runGit(['reset', '--hard', 'FETCH_HEAD'], cacheDir, { quiet: true });
  const after = (await runGit(['rev-parse', 'HEAD'], cacheDir, { quiet: true })).stdout.trim();

  const diff = await diffFiles(cacheDir, before, after);
  assert.deepEqual(diff.added, ['NEW.md']);
  assert.deepEqual(diff.modified, ['docs/a.md']);
  assert.deepEqual(diff.deleted, ['docs/b.md']);
});

test('同一コミットなら差分は空', async (t) => {
  const ctx = setup(t);
  await makeUpstream(ctx.upstream);
  const cache = await updateGitCache(ctx.upstream, 'main', 'repo', { cacheRoot: ctx.cacheRoot });
  assert.deepEqual(await diffFiles(cache.cacheDir, cache.after, cache.after), {
    added: [],
    modified: [],
    deleted: [],
  });
});

test('download-git.js に全削除の再クローンが残っていない（受入条件2）', async () => {
  const source = await fsp.readFile(path.join(ROOT, 'download-git.js'), 'utf8');
  // 出力先ディレクトリを丸ごと削除する処理が無いこと
  assert.ok(
    !/既存のディレクトリを削除中/.test(source),
    '「全削除→再クローン」の処理が残っている'
  );
  const rmCalls = source.match(/fs\.rm\([^)]*recursive[^)]*\)/g) || [];
  for (const call of rmCalls) {
    assert.ok(
      /cacheDir/.test(call),
      `出力先を再帰削除する処理が残っている: ${call}`
    );
  }
});
