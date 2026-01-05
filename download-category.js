#!/usr/bin/env node

// カテゴリパスを直接指定してダウンロードするスクリプト
// 使用方法: node download-category.js

import { spawn } from 'child_process';

// カテゴリパスをここに指定してください
const CATEGORY_PATH = '議事録/設計効率化/TS様・TMK様案件定例/';

// download-article.jsを実行
const child = spawn('node', ['download-article.js', '--category', CATEGORY_PATH], {
  stdio: 'inherit',
  shell: true
});

child.on('close', (code) => {
  process.exit(code || 0);
});

