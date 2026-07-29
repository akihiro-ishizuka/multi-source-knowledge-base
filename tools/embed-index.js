#!/usr/bin/env node
/**
 * チャンクの埋め込み生成
 *
 *   node tools/embed-index.js --estimate    # 件数と所要時間・費用の見積もりだけ（生成しない）
 *   node tools/embed-index.js               # 未生成分だけ生成（既定はローカルモデル・課金なし）
 *   node tools/embed-index.js --limit 500   # 一部だけ生成して動作確認
 *   node tools/embed-index.js --model text-embedding-3-small   # OpenAI を使う（課金あり）
 *
 * 途中で止めても再開できる（入力ハッシュで未生成分を判定する）。
 * モデルを変えると入力ハッシュが変わるため、全件が生成し直しになる。
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import dotenv from 'dotenv';

import { openIndex, setMeta, indexStatus, DEFAULT_INDEX_PATH } from './lib/indexer.js';
import {
  DEFAULT_EMBEDDING_MODEL,
  modelConfig,
  createEmbedder,
  selectChunksToEmbed,
  saveEmbeddings,
} from './lib/embeddings.js';
import { estimateTokens } from './lib/chunker.js';

dotenv.config();

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** OpenAI の 100万トークンあたり単価（USD）。変わりうるので概算表示にのみ使う */
const PRICE_PER_MILLION = { 'text-embedding-3-small': 0.02, 'text-embedding-3-large': 0.13 };

/** ローカル推論の実測スループット（件/秒）。見積もり表示にのみ使う */
const LOCAL_RATE_PER_SECOND = 17;

const MAX_RETRIES = 4;

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--estimate') options.estimate = true;
    else if (arg === '--limit') options.limit = Number(argv[++i]);
    else if (arg === '--model') options.model = argv[++i];
    else if (arg === '--batch') options.batch = Number(argv[++i]);
    else if (arg === '--index') options.indexPath = argv[++i];
    else if (arg === '--help' || arg === '-h') options.help = true;
    else {
      console.error(`❌ 不明なオプション: ${arg}`);
      options.help = true;
    }
  }
  return options;
}

async function embedBatch(embed, batch, provider) {
  let lastError;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const vectors = await embed(batch.map((b) => b.input));
      return batch.map((b, i) => ({ ...b, vector: vectors[i] }));
    } catch (error) {
      lastError = error;
      // API 側の一時的な失敗のみ再試行する。ローカル推論は再試行しても直らない
      const retriable =
        provider === 'openai' && (error.status === 429 || (error.status >= 500 && error.status < 600));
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
    console.log('使用方法: node tools/embed-index.js [--estimate] [--limit n] [--model name] [--batch n]');
    process.exit(0);
  }

  const indexPath = options.indexPath || path.join(ROOT, DEFAULT_INDEX_PATH);
  if (!fs.existsSync(indexPath)) {
    console.error(`❌ 索引がありません: ${indexPath}\n   先に node tools/build-index.js を実行してください。`);
    process.exit(1);
  }

  const model = options.model || DEFAULT_EMBEDDING_MODEL;
  const config = modelConfig(model);
  const batchSize = options.batch || (config.provider === 'local' ? 16 : 100);
  const db = openIndex(indexPath);

  try {
    const pending = selectChunksToEmbed(db, model, options.limit);
    const totalTokens = pending.reduce((sum, p) => sum + estimateTokens(p.input), 0);

    console.log('📐 埋め込み生成');
    console.log(`   モデル: ${model}（${config.provider}）`);
    console.log(`   次元: ${config.dimensions ?? '(モデル依存)'}`);
    console.log(`   対象チャンク: ${pending.length.toLocaleString()}件`);

    if (config.provider === 'openai') {
      const price = PRICE_PER_MILLION[model];
      const cost = price ? (totalTokens / 1e6) * price : null;
      console.log(`   推定トークン: 約${totalTokens.toLocaleString()}`);
      console.log(
        cost !== null
          ? `   概算費用: 約 $${cost.toFixed(2)}（${price} USD / 1Mトークン換算）⚠️ 課金されます`
          : '   概算費用: 単価不明のため算出できません'
      );
    } else {
      const minutes = pending.length / LOCAL_RATE_PER_SECOND / 60;
      console.log(`   概算所要時間: 約${minutes.toFixed(0)}分（ローカルCPU・実測 ${LOCAL_RATE_PER_SECOND}件/秒）`);
      console.log('   費用: 0円（ローカル推論のため課金は発生しません）');
    }

    if (options.estimate) {
      console.log('\n--estimate のため生成は行いません。');
      return;
    }

    if (pending.length === 0) {
      console.log('\n生成対象がありません（全チャンクが最新です）。');
      return;
    }

    console.log('\n   モデルを読み込んでいます…（初回はダウンロードのため時間がかかります）');
    const embed = await createEmbedder(model);

    const startedAt = Date.now();
    let done = 0;
    let lastLog = 0;

    for (let i = 0; i < pending.length; i += batchSize) {
      const batch = pending.slice(i, i + batchSize);
      const embedded = await embedBatch(embed, batch, config.provider);
      saveEmbeddings(db, embedded, model);
      done += embedded.length;

      // 進捗は5秒ごとに出す（大量バッチでログが流れすぎないように）
      const elapsed = (Date.now() - startedAt) / 1000;
      if (elapsed - lastLog >= 5 || done === pending.length) {
        lastLog = elapsed;
        const rate = done / elapsed;
        const remaining = Math.round((pending.length - done) / (rate || 1));
        console.log(
          `   ${done.toLocaleString()}/${pending.length.toLocaleString()} 件 ` +
            `(${((done / pending.length) * 100).toFixed(1)}%) ` +
            `${rate.toFixed(1)}件/秒 残り約${Math.floor(remaining / 60)}分${remaining % 60}秒`
        );
      }
    }

    setMeta(db, 'embedding_model', model);
    setMeta(db, 'embedding_provider', config.provider);
    setMeta(db, 'embedding_updated_at', new Date().toISOString());

    const status = indexStatus(db);
    console.log('\n' + '='.repeat(60));
    console.log('✅ 埋め込み生成が完了しました');
    console.log(`   生成: ${done.toLocaleString()}件 / チャンク総数: ${status.chunks.toLocaleString()}件`);
    console.log(`   埋め込み済み: ${status.embeddedChunks.toLocaleString()}件`);
    console.log(`   所要時間: ${((Date.now() - startedAt) / 1000 / 60).toFixed(1)}分`);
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
