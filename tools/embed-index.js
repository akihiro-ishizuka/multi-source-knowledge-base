#!/usr/bin/env node
/**
 * チャンクの埋め込み生成（OpenAI API・課金あり）
 *
 *   node tools/embed-index.js --estimate    # 件数と概算費用だけ表示（API を呼ばない）
 *   node tools/embed-index.js               # 未生成分だけ生成
 *   node tools/embed-index.js --limit 500   # 一部だけ生成して動作確認
 *
 * 途中で止めても再開できる（入力ハッシュで未生成分を判定する）。
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import dotenv from 'dotenv';

import { openIndex, setMeta, indexStatus, DEFAULT_INDEX_PATH } from './lib/indexer.js';
import {
  DEFAULT_EMBEDDING_MODEL,
  selectChunksToEmbed,
  saveEmbeddings,
} from './lib/embeddings.js';
import { estimateTokens } from './lib/chunker.js';

dotenv.config();

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** text-embedding-3-small の 100万トークンあたり単価（USD）。変わりうるので概算表示にのみ使う */
const PRICE_PER_MILLION = { 'text-embedding-3-small': 0.02, 'text-embedding-3-large': 0.13 };

const BATCH_SIZE = 100;
const MAX_RETRIES = 4;

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--estimate') options.estimate = true;
    else if (arg === '--limit') options.limit = Number(argv[++i]);
    else if (arg === '--model') options.model = argv[++i];
    else if (arg === '--index') options.indexPath = argv[++i];
    else if (arg === '--help' || arg === '-h') options.help = true;
    else {
      console.error(`❌ 不明なオプション: ${arg}`);
      options.help = true;
    }
  }
  return options;
}

async function embedBatch(openai, model, batch) {
  let lastError;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const response = await openai.embeddings.create({
        model,
        input: batch.map((b) => b.input),
      });
      return response.data.map((d, i) => ({ ...batch[i], vector: d.embedding }));
    } catch (error) {
      lastError = error;
      // レート制限・一時障害は待って再試行する
      const retriable = error.status === 429 || (error.status >= 500 && error.status < 600);
      if (!retriable || attempt === MAX_RETRIES - 1) break;
      const waitMs = 2 ** attempt * 1000;
      console.error(`   ⏳ ${error.status} のため ${waitMs}ms 待って再試行します`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastError;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('使用方法: node tools/embed-index.js [--estimate] [--limit n] [--model name]');
    process.exit(0);
  }

  const indexPath = options.indexPath || path.join(ROOT, DEFAULT_INDEX_PATH);
  if (!fs.existsSync(indexPath)) {
    console.error(`❌ 索引がありません: ${indexPath}\n   先に node tools/build-index.js を実行してください。`);
    process.exit(1);
  }

  const model = options.model || DEFAULT_EMBEDDING_MODEL;
  const db = openIndex(indexPath);

  try {
    const pending = selectChunksToEmbed(db, model, options.limit);
    const totalTokens = pending.reduce((sum, p) => sum + estimateTokens(p.input), 0);
    const price = PRICE_PER_MILLION[model];
    const cost = price ? (totalTokens / 1e6) * price : null;

    console.log('📐 埋め込み生成');
    console.log(`   モデル: ${model}`);
    console.log(`   対象チャンク: ${pending.length}件`);
    console.log(`   推定トークン: 約${totalTokens.toLocaleString()}`);
    if (cost !== null) console.log(`   概算費用: 約 $${cost.toFixed(2)}（${price} USD / 1Mトークン換算）`);
    else console.log('   概算費用: 単価不明のため算出できません');

    if (options.estimate) {
      console.log('\n--estimate のため API は呼びません。');
      return;
    }

    if (pending.length === 0) {
      console.log('\n生成対象がありません（全チャンクが最新です）。');
      return;
    }

    if (!process.env.OPENAI_API_KEY) {
      console.error('\n❌ OPENAI_API_KEY が設定されていません（.env を確認してください）');
      process.exit(1);
    }

    const { OpenAI } = await import('openai');
    const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

    console.log('');
    const startedAt = Date.now();
    let done = 0;

    for (let i = 0; i < pending.length; i += BATCH_SIZE) {
      const batch = pending.slice(i, i + BATCH_SIZE);
      const embedded = await embedBatch(openai, model, batch);
      saveEmbeddings(db, embedded, model);
      done += embedded.length;

      const elapsed = (Date.now() - startedAt) / 1000;
      const rate = done / elapsed;
      const remaining = Math.round((pending.length - done) / (rate || 1));
      console.log(
        `   ${done}/${pending.length} 件 (${((done / pending.length) * 100).toFixed(1)}%) ` +
          `残り約${remaining}秒`
      );
    }

    setMeta(db, 'embedding_model', model);
    setMeta(db, 'embedding_updated_at', new Date().toISOString());

    const status = indexStatus(db);
    console.log('\n' + '='.repeat(60));
    console.log('✅ 埋め込み生成が完了しました');
    console.log(`   生成: ${done}件 / チャンク総数: ${status.chunks}件`);
    console.log(`   埋め込み済み: ${status.embeddedChunks}件`);
    console.log(`   所要時間: ${((Date.now() - startedAt) / 1000).toFixed(1)}秒`);
    console.log(`   DBサイズ: ${(fs.statSync(indexPath).size / 1024 / 1024).toFixed(1)} MB`);
    console.log('='.repeat(60));
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('❌ エラー:', error.message);
    if (process.env.DEBUG) console.error(error.stack);
    process.exit(1);
  });
}
