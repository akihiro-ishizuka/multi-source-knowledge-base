#!/usr/bin/env node
/**
 * プロジェクト直下の .env から環境変数を読み込み、公式 esa MCP サーバーを起動する。
 * @see https://github.com/esaio/esa-mcp-server
 *
 * Cursor の MCP 設定（.cursor/mcp.json）から
 *   "command": "node", "args": [".cursor/run-esa-mcp.js"]
 * で呼び出す（ワークスペースのカレントがリポジトリルートであること）。
 */
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import dotenv from 'dotenv';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, '..');

dotenv.config({ path: join(projectRoot, '.env') });

if (!process.env.ESA_ACCESS_TOKEN?.trim()) {
  console.error(
    '[run-esa-mcp] .env に ESA_ACCESS_TOKEN が設定されていません。' +
      ' https://github.com/esaio/esa-mcp-server の「用意する環境変数」を参照してください。',
  );
  process.exit(1);
}

const child = spawn('npx', ['-y', '@esaio/esa-mcp-server'], {
  cwd: projectRoot,
  env: {
    ...process.env,
    LANG: process.env.LANG || 'ja',
  },
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

child.on('error', (err) => {
  console.error('[run-esa-mcp]', err);
  process.exit(1);
});

child.on('close', (code) => {
  process.exit(code ?? 0);
});
