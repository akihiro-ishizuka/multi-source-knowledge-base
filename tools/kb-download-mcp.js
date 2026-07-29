#!/usr/bin/env node
/**
 * kb-download MCP サーバー
 *
 * AI エージェント（Cursor / Claude Code）から、既存の download-*.js を
 * MCP ツール呼び出しで実行するための stdio サーバー。
 *
 * 登録:
 *   .cursor/mcp.json / .mcp.json:
 *     "kb-download": { "command": "node", "args": ["tools/kb-download-mcp.js"] }
 *
 * 【厳守】stdout は JSON-RPC 専用。ログは必ず console.error（stderr）へ。
 * dotenv はここでは読み込まない（dotenv のログが stdout を汚すため。
 * 子スクリプトが cwd=リポジトリルートで自前の dotenv.config() により .env を読む）。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { spawn } from 'child_process';
import { stat } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const TAIL_LINES = 40;              // stdout/stderr の末尾保持行数
const TAIL_MAX_CHARS = 8000;        // tail の文字数上限
const MAX_BUFFER = 1024 * 1024;     // ストリームごとの蓄積上限（先頭から捨てる）
const TIMEOUT_MS = {
  esa: 10 * 60 * 1000,              // 単体 esa ダウンロード: 10分
  git: 15 * 60 * 1000,              // git クローン: 15分
  web: 30 * 60 * 1000,              // web クロール: 30分（chat-server.js と同値）
  batch: 60 * 60 * 1000,            // run_batch: 60分
};
// テスト・デバッグ用: 環境変数で全ツールのタイムアウトを一括上書き（ミリ秒）
const TIMEOUT_OVERRIDE_MS =
  Number(process.env.KB_DOWNLOAD_TIMEOUT_MS) > 0 ? Number(process.env.KB_DOWNLOAD_TIMEOUT_MS) : null;

function timeoutFor(kind) {
  return TIMEOUT_OVERRIDE_MS ?? TIMEOUT_MS[kind];
}

// download-batch.js の generateFolderName と同一ロジック
function safeName(name) {
  return name
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

// batch-config.js はユーザーが編集するため、更新時のみ再読み込みする。
// 毎回の cache-bust import は ESM ローダに永続キャッシュが溜まるため、mtime+size をキーにする。
let batchConfigCache = { key: null, configs: null };
async function loadBatchConfigs() {
  const file = join(ROOT, 'batch-config.js');
  const { mtimeMs, size } = await stat(file);
  const key = `${mtimeMs}:${size}`;
  if (!batchConfigCache.configs || batchConfigCache.key !== key) {
    const url = pathToFileURL(file).href + '?v=' + encodeURIComponent(key);
    batchConfigCache = { key, configs: (await import(url)).batchConfigs };
  }
  return batchConfigCache.configs;
}

function batchType(cfg) {
  if (Array.isArray(cfg)) return 'esa';
  if (cfg && typeof cfg === 'object' && cfg.type === 'web') return 'web';
  if (cfg && typeof cfg === 'object' && cfg.type === 'git') return 'git';
  return 'unknown';
}

// 以下2関数は download-git.js の extractRepoName / sanitizeFolderName と同一ロジック。
// 応答の outputDir 報告を実クローン先と一致させるための忠実な複製
// （download-git.js は import すると main() が走るため共有できない）。
const WINDOWS_RESERVED_NAMES = [
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
];

function sanitizeRepoFolderName(name) {
  if (!name) return 'untitled';
  let sanitized = name
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!sanitized) return 'untitled';
  const upperName = sanitized.toUpperCase();
  if (WINDOWS_RESERVED_NAMES.some((r) => upperName === r || upperName.startsWith(r + '.'))) {
    sanitized = 'repo-' + sanitized;
  }
  return sanitized;
}

function extractRepoName(repository) {
  try {
    if (repository.startsWith('git@')) {
      const match = repository.match(/[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
      if (match) {
        return match[2];
      }
    }
    const url = new URL(repository);
    const pathParts = url.pathname.split('/').filter((p) => p);
    if (pathParts.length > 0) {
      let repoName = pathParts[pathParts.length - 1];
      if (repoName.endsWith('.git')) {
        repoName = repoName.slice(0, -4);
      }
      return repoName;
    }
  } catch {
    const parts = repository.split('/');
    if (parts.length > 0) {
      let repoName = parts[parts.length - 1];
      if (repoName.endsWith('.git')) {
        repoName = repoName.slice(0, -4);
      }
      return repoName;
    }
  }
  return 'repository';
}

// download-git.js の出力先解決を再現（応答の outputDir 報告用）
function gitOutputDir(repository, outputDir) {
  if (outputDir) {
    return outputDir.startsWith('docs') ? outputDir : `docs/${outputDir}`;
  }
  return `docs/${sanitizeRepoFolderName(extractRepoName(repository))}`;
}

function tail(text) {
  const t = text.split(/\r?\n/).filter(Boolean).slice(-TAIL_LINES).join('\n');
  return t.length > TAIL_MAX_CHARS ? t.slice(-TAIL_MAX_CHARS) : t;
}

// プロセスツリーごと終了する。Windows の child.kill() は直接の子しか殺さないため、
// download-batch.js の孫プロセス（download-*.js や cmd.exe）が孤児として残り、
// 出力先へ書き込み続けたり stdout パイプを握って 'close' を止めたりするのを防ぐ。
function killTree(pid) {
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {}
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}

/**
 * 既存 download-*.js を実行して結果を収集する。
 * stdout/stderr は必ず pipe で捕捉する（inherit だと MCP の JSON-RPC を汚染する）。
 */
function runScript(script, args, timeoutMs) {
  const command = ['node', script, ...args];
  return new Promise((resolve) => {
    // node.exe 直接起動（shell:false）: URL の & や日本語引数のエスケープ問題を回避
    const child = spawn(process.execPath, [join(ROOT, script), ...args], {
      cwd: ROOT,                    // 子の dotenv.config() が ROOT/.env を読むために必須
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let out = '';
    let err = '';
    let timedOut = false;
    let settled = false;
    const clamp = (buf) => (buf.length > MAX_BUFFER ? buf.slice(-MAX_BUFFER) : buf);
    // チャンク境界でマルチバイト文字が分断されないよう StringDecoder に任せる
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out = clamp(out + d); });
    child.stderr.on('data', (d) => { err = clamp(err + d); });

    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timeoutResult = (exitCode) => ({
      ok: false,
      exitCode,
      command,
      stdoutTail: tail(out),
      stderrTail: tail(err),
      error: `timeout: ${timeoutMs >= 60000 ? Math.round(timeoutMs / 60000) + '分' : Math.round(timeoutMs / 1000) + '秒'}を超過したためプロセスツリーを終了しました`,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
      // 孫がパイプを保持し続けて 'close' が発火しない場合でも必ず応答を返し、
      // withLock のロックを解放するためのフォールバック
      const fallback = setTimeout(() => settle(timeoutResult(null)), 10000);
      fallback.unref?.();
    }, timeoutMs);

    child.on('error', (e) => {
      settle({
        ok: false, exitCode: null, command,
        stdoutTail: tail(out), stderrTail: tail(err),
        error: `spawn failed: ${e.message}`,
      });
    });

    child.on('close', (code) => {
      if (timedOut) {
        settle(timeoutResult(code));
        return;
      }
      settle({
        ok: code === 0,
        exitCode: code,
        command,
        stdoutTail: tail(out),
        stderrTail: tail(err),
        ...(code !== 0 ? { error: `exit code ${code}` } : {}),
      });
    });
  });
}

// 応答契約: {ok, exitCode, command, outputDir?, stdoutTail, stderrTail, error?}
function toResult(r, extra = {}) {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ...r, ...extra }, null, 2) }],
    isError: !r.ok,
  };
}

function errorResult(message) {
  return toResult({
    ok: false, exitCode: null, command: [],
    stdoutTail: '', stderrTail: '', error: message,
  });
}

// 同時実行ガード: グローバル1本。実行中は即時 busy 拒否
// （キュー待ちにするとエージェントが最長60分無言で待つことになるため）
let running = null; // { tool, startedAt }
async function withLock(tool, fn) {
  if (running) {
    return errorResult(
      `busy: "${running.tool}" が ${running.startedAt} から実行中です。完了を待ってから再試行してください。`
    );
  }
  running = { tool, startedAt: new Date().toISOString() };
  try {
    return await fn();
  } catch (e) {
    return errorResult(`internal error: ${e.message}`);
  } finally {
    running = null;
  }
}

const server = new McpServer({ name: 'kb-download', version: '1.0.0' });

server.registerTool(
  'list_batches',
  {
    description:
      'batch-config.js の定義済みダウンロードバッチ一覧（名前・型 esa/web/git・出力先）を JSON で返す。' +
      'run_batch の前に必ず呼び、正確なバッチ名（日本語・記号を含む）を確認すること。',
  },
  async () => {
    try {
      const configs = await loadBatchConfigs();
      const batches = Object.entries(configs).map(([name, cfg]) => {
        const type = batchType(cfg);
        if (type === 'esa') {
          return { name, type, categories: cfg, outputDir: `docs/${safeName(name)}` };
        }
        if (type === 'web') {
          return {
            name, type, url: cfg.url,
            outputDir: cfg.outputDir || `docs/${safeName(name)}`,
            maxDepth: cfg.maxDepth, delay: cfg.delay,
          };
        }
        if (type === 'git') {
          return {
            name, type, repository: cfg.repository, branch: cfg.branch,
            outputDir: gitOutputDir(cfg.repository || '', cfg.outputDir),
          };
        }
        return { name, type };
      });
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ ok: true, count: batches.length, batches }, null, 2),
        }],
      };
    } catch (e) {
      return errorResult(`batch-config.js の読み込みに失敗: ${e.message}`);
    }
  }
);

server.registerTool(
  'run_batch',
  {
    description:
      '定義済みバッチを実行する（esa/web/git を自動判別し download-batch.js に委譲）。' +
      'バッチ名は list_batches の name をそのまま渡す（推測で打たない）。最長60分ブロックする。',
    inputSchema: {
      batch: z.string().min(1).describe('batch-config.js のバッチ名（日本語・記号そのまま）'),
    },
  },
  async ({ batch }) => withLock('run_batch', async () => {
    const configs = await loadBatchConfigs();
    const cfg = configs[batch];
    if (!cfg) {
      return errorResult(
        `バッチ "${batch}" は存在しません。利用可能: ${Object.keys(configs).join(', ')}`
      );
    }
    const type = batchType(cfg);
    if (type === 'unknown') {
      return errorResult(`バッチ "${batch}" の形式が無効です（esa配列 / type:"web" / type:"git" のいずれかが必要）`);
    }
    const outputDir =
      type === 'esa' ? `docs/${safeName(batch)}`
      : type === 'web' ? (cfg.outputDir || `docs/${safeName(batch)}`)
      : gitOutputDir(cfg.repository || '', cfg.outputDir);
    const r = await runScript('download-batch.js', [batch], timeoutFor('batch'));
    return toResult(r, { outputDir, batchType: type });
  })
);

server.registerTool(
  'download_esa_post',
  {
    description:
      'esa 記事1件を記事番号指定でローカルにダウンロードする（download-article.js --post）。' +
      '.env の ESA_TEAM_NAME / ESA_ACCESS_TOKEN が必要。',
    inputSchema: {
      post: z.number().int().positive().describe('esa 記事番号'),
      outputDir: z.string().optional().describe('出力先ディレクトリ（既定 docs）'),
    },
  },
  async ({ post, outputDir }) => withLock('download_esa_post', async () => {
    const args = ['--post', String(post)];
    if (outputDir) args.push('--output-dir', outputDir);
    const r = await runScript('download-article.js', args, timeoutFor('esa'));
    return toResult(r, { outputDir: outputDir || 'docs' });
  })
);

server.registerTool(
  'download_esa_category',
  {
    description:
      'esa のカテゴリ配下の記事を一括ダウンロードする（download-article.js --category）。' +
      '.env の ESA_TEAM_NAME / ESA_ACCESS_TOKEN が必要。' +
      '注意: ヒット0件でも ok:true / exitCode 0 になるため、件数は stdoutTail で確認すること。',
    inputSchema: {
      category: z.string().min(1).describe('esa カテゴリパス（例: 設計効率化/三桜工業様/蛇腹形状の自動設計）'),
      outputDir: z.string().optional().describe('出力先ディレクトリ（既定 docs）'),
    },
  },
  async ({ category, outputDir }) => withLock('download_esa_category', async () => {
    const args = ['--category', category];
    if (outputDir) args.push('--output-dir', outputDir);
    const r = await runScript('download-article.js', args, timeoutFor('esa'));
    return toResult(r, { outputDir: outputDir || 'docs' });
  })
);

server.registerTool(
  'download_esa_search',
  {
    description:
      'esa を検索クエリでヒットした記事を一括ダウンロードする（download-article.js --search）。' +
      '.env の ESA_TEAM_NAME / ESA_ACCESS_TOKEN が必要。' +
      '注意: ヒット0件でも ok:true / exitCode 0 になるため、件数は stdoutTail で確認すること。',
    inputSchema: {
      query: z.string().min(1).describe('esa 検索クエリ'),
      outputDir: z.string().optional().describe('出力先ディレクトリ（既定 docs）'),
    },
  },
  async ({ query, outputDir }) => withLock('download_esa_search', async () => {
    const args = ['--search', query];
    if (outputDir) args.push('--output-dir', outputDir);
    const r = await runScript('download-article.js', args, timeoutFor('esa'));
    return toResult(r, { outputDir: outputDir || 'docs' });
  })
);

server.registerTool(
  'download_web',
  {
    description:
      'Web ページを再帰クロールして Markdown 化し保存する（download-web.js）。最長30分ブロックする。' +
      '既存ファイルは上書きされない。',
    inputSchema: {
      url: z.string().min(1).describe('開始 URL（http/https）'),
      outputDir: z.string().optional().describe('出力先ディレクトリ（既定 docs）'),
      maxDepth: z.number().int().min(1).max(10).optional().describe('クロール深度（既定 3）'),
      delay: z.number().int().min(0).optional().describe('リクエスト間隔 ms（既定 1000）'),
      concurrency: z.number().int().min(1).max(10).optional().describe('同時リクエスト数（既定 5）'),
    },
  },
  async ({ url, outputDir, maxDepth, delay, concurrency }) => withLock('download_web', async () => {
    if (!/^https?:\/\//i.test(url)) {
      return errorResult(`URL が不正です（http/https で始まる必要があります）: ${url}`);
    }
    const dir = outputDir || 'docs';
    // download-web.js は URL を先頭の位置引数として要求する
    const args = [
      url,
      '--output-dir', dir,
      '--max-depth', String(maxDepth ?? 3),
      '--delay', String(delay ?? 1000),
      '--concurrency', String(concurrency ?? 5),
    ];
    const r = await runScript('download-web.js', args, timeoutFor('web'));
    return toResult(r, { outputDir: dir });
  })
);

server.registerTool(
  'download_git',
  {
    description:
      'Git リポジトリを --depth 1 でクローンして docs/ 配下に配置する（download-git.js）。' +
      '注意: 出力先の既存フォルダは削除されて置き換わる。outputDir が "docs" 始まりでない場合は docs/ が前置される。' +
      'プライベートリポジトリは .env の GIT_TOKEN 等が必要。',
    inputSchema: {
      repository: z.string().min(1).describe('リポジトリ URL（https:// または git@ 形式）'),
      branch: z.string().optional().describe('ブランチ名（省略時はリポジトリのデフォルトブランチ）'),
      outputDir: z.string().optional().describe('出力先（既定 docs/<リポジトリ名>）'),
    },
  },
  async ({ repository, branch, outputDir }) => withLock('download_git', async () => {
    // download-git.js は repository を先頭の位置引数として要求する
    const args = [repository];
    if (branch) args.push('--branch', branch);
    if (outputDir) args.push('--output-dir', outputDir);
    const r = await runScript('download-git.js', args, timeoutFor('git'));
    return toResult(r, { outputDir: gitOutputDir(repository, outputDir) });
  })
);

await server.connect(new StdioServerTransport());
console.error('[kb-download] MCP server started (root: ' + ROOT + ')');
