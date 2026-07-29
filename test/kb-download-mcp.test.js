import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * MCP サーバを stdio で起動し、JSON-RPC を1往復させる。
 * stdout は JSON-RPC 専用なので、混入があればここで壊れる（それ自体が回帰検知になる）。
 */
function callMcp(requests, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'tools', 'kb-download-mcp.js')], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timeout\nstdout:\n${out}\nstderr:\n${err}`));
    }, timeoutMs);

    child.on('close', () => {
      clearTimeout(timer);
      const messages = out
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch (e) {
            throw new Error(`stdout に JSON-RPC 以外が混入している: ${line}`);
          }
        });
      resolve({ messages, stderr: err });
    });

    for (const request of requests) {
      child.stdin.write(JSON.stringify(request) + '\n');
    }
    // 応答を受け取る猶予を与えてから閉じる
    setTimeout(() => child.stdin.end(), 3000);
  });
}

const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0.0' },
  },
};

const INITIALIZED = { jsonrpc: '2.0', method: 'notifications/initialized' };

test('MCP サーバが起動して tools/list を返す', async () => {
  const { messages } = await callMcp([INIT, INITIALIZED, { jsonrpc: '2.0', id: 2, method: 'tools/list' }]);

  const list = messages.find((m) => m.id === 2);
  assert.ok(list, 'tools/list の応答が無い');
  const names = list.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'download_esa_category',
    'download_esa_post',
    'download_esa_search',
    'download_git',
    'download_web',
    'list_batches',
    'run_batch',
  ]);
});

test('ツール説明が差分同期の挙動を正しく伝えている', async () => {
  const { messages } = await callMcp([INIT, INITIALIZED, { jsonrpc: '2.0', id: 2, method: 'tools/list' }]);
  const tools = Object.fromEntries(messages.find((m) => m.id === 2).result.tools.map((t) => [t.name, t.description]));

  // 差分同期の導入で事実が変わった記述が残っていないこと
  assert.ok(
    !/既存フォルダは削除されて置き換わる/.test(tools.download_git),
    'download_git の説明に「全削除→再クローン」の記述が残っている'
  );
  assert.ok(
    !/既存ファイルは上書きされない/.test(tools.download_web),
    'download_web の説明に「既存ファイルは上書きされない」が残っている'
  );
  assert.match(tools.download_git, /差分/);
  assert.match(tools.download_web, /条件付きGET|ETag/);
  assert.match(tools.download_esa_category, /sync\.totals/);
});

test('list_batches が batch-config.js の一覧を返す', async () => {
  const { messages } = await callMcp([
    INIT,
    INITIALIZED,
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_batches', arguments: {} } },
  ]);

  const response = messages.find((m) => m.id === 2);
  assert.ok(response, 'list_batches の応答が無い');
  const payload = JSON.parse(response.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.ok(payload.count > 0);
  assert.ok(payload.batches.some((b) => b.type === 'git'));
  assert.ok(payload.batches.some((b) => b.type === 'web'));
  assert.ok(payload.batches.some((b) => b.type === 'esa'));
});

test('存在しないバッチ名はエラーとして返す', async () => {
  const { messages } = await callMcp([
    INIT,
    INITIALIZED,
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'run_batch', arguments: { batch: '存在しないバッチ' } },
    },
  ]);

  const response = messages.find((m) => m.id === 2);
  const payload = JSON.parse(response.result.content[0].text);
  assert.equal(payload.ok, false);
  assert.match(payload.error, /存在しません/);
});

test('応答契約に sync を組み立てる関数がある', () => {
  const source = fs.readFileSync(path.join(ROOT, 'tools', 'kb-download-mcp.js'), 'utf8');
  assert.match(source, /collectSyncSummary/);
  assert.match(source, /runWithSyncSummary/);
  // 全ダウンロードツールが差分サマリ付きで実行される
  assert.equal((source.match(/return runWithSyncSummary\(/g) || []).length, 6);
});
