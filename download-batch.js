#!/usr/bin/env node

// 複数のカテゴリを一括ダウンロードするバッチスクリプト
// 使用方法: node download-batch.js [バッチ名]
// バッチ名を省略した場合は 'default' が使用されます

import { spawn } from 'child_process';
import { batchConfigs } from './batch-config.js';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// コマンドライン引数からバッチ名を取得（デフォルトは 'default'）
const batchName = process.argv[2] || 'default';

// フォルダ名を生成（バッチ名のみ）
function generateFolderName(batchName) {
  // バッチ名を安全なファイル名に変換
  const safeBatchName = batchName
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  
  return safeBatchName;
}

// バッチ設定を取得
const batchConfig = batchConfigs[batchName];

if (!batchConfig) {
  console.error(`❌ エラー: バッチ設定 "${batchName}" が見つかりません`);
  console.error(`   利用可能なバッチ設定: ${Object.keys(batchConfigs).join(', ')}`);
  console.error(`\n   batch-config.js を確認してください`);
  process.exit(1);
}

// バッチタイプを判定
const isEsaCategoryBatch = Array.isArray(batchConfig);
const isWebBatch = typeof batchConfig === 'object' && batchConfig !== null && batchConfig.type === 'web';
const isGitBatch = typeof batchConfig === 'object' && batchConfig !== null && batchConfig.type === 'git';

if (!isEsaCategoryBatch && !isWebBatch && !isGitBatch) {
  console.error(`❌ エラー: バッチ設定 "${batchName}" の形式が無効です`);
  console.error(`   esaカテゴリバッチ（配列）、webバッチ（type: "web"）、gitバッチ（type: "git"）のいずれかである必要があります`);
  process.exit(1);
}

// メイン処理
async function main() {
  // Gitバッチの場合
  if (isGitBatch) {
    const { repository, branch, outputDir } = batchConfig;
    
    if (!repository) {
      console.error(`❌ エラー: Gitバッチ "${batchName}" にリポジトリURLが指定されていません`);
      process.exit(1);
    }
    
    console.log(`📦 バッチ "${batchName}" を実行します（Gitリポジトリ）`);
    console.log(`   リポジトリ: ${repository}`);
    if (branch) {
      console.log(`   ブランチ: ${branch}`);
    }
    if (outputDir) {
      console.log(`   出力先: ${outputDir}`);
    }
    console.log('');
    
    try {
      const args = ['download-git.js', repository];
      if (branch) {
        args.push('--branch', branch);
      }
      if (outputDir) {
        args.push('--output-dir', outputDir);
      }
      
      await new Promise((resolve, reject) => {
        const child = spawn('node', args, {
          stdio: 'inherit',
          shell: true,
          cwd: __dirname
        });

        child.on('close', (code) => {
          if (code === 0) {
            resolve();
          } else {
            reject(new Error(`Gitクローンに失敗しました (終了コード: ${code})`));
          }
        });

        child.on('error', (error) => {
          reject(error);
        });
      });
      
      console.log('\n' + '='.repeat(60));
      console.log(`✅ バッチ処理が完了しました`);
      process.exit(0);
    } catch (error) {
      console.error(`\n❌ エラー: ${error.message}`);
      process.exit(1);
    }
    return;
  }
  
  // esaカテゴリバッチの場合（既存の処理）
  if (isEsaCategoryBatch) {
    const categories = batchConfig;
    const folderName = generateFolderName(batchName);
    const outputDir = join('docs', folderName);
    
    console.log(`📦 バッチ "${batchName}" を実行します`);
    console.log(`📁 出力先: ${outputDir}`);
    console.log(`📋 ダウンロード対象: ${categories.length}個のカテゴリ\n`);

    // 各カテゴリを順次ダウンロード
    let successCount = 0;
    let failCount = 0;

    for (let i = 0; i < categories.length; i++) {
      const categoryPath = categories[i];
      const index = i + 1;
      
      console.log(`\n[${index}/${categories.length}] 📁 カテゴリをダウンロード中: ${categoryPath}`);
      console.log('─'.repeat(60));
      
      try {
        await new Promise((resolve, reject) => {
          const child = spawn('node', [
            'download-article.js', 
            '--category', 
            categoryPath,
            '--output-dir',
            outputDir
          ], {
            stdio: 'inherit',
            shell: true,
            cwd: __dirname
          });

          child.on('close', (code) => {
            if (code === 0) {
              successCount++;
              resolve();
            } else {
              failCount++;
              console.error(`⚠️  カテゴリ "${categoryPath}" のダウンロードに失敗しました (終了コード: ${code})`);
              resolve(); // エラーがあっても次のカテゴリに進む
            }
          });

          child.on('error', (error) => {
            failCount++;
            console.error(`❌ エラー: ${error.message}`);
            reject(error);
          });
        });
      } catch (error) {
        failCount++;
        console.error(`❌ 予期しないエラー: ${error.message}`);
      }
    }

    // 結果を表示
    console.log('\n' + '='.repeat(60));
    console.log(`✅ バッチ処理が完了しました`);
    console.log(`   成功: ${successCount}個`);
    console.log(`   失敗: ${failCount}個`);
    console.log(`   合計: ${categories.length}個`);
    console.log(`   出力先: ${outputDir}`);

    process.exit(failCount > 0 ? 1 : 0);
    return;
  }
  
  // Webバッチの場合
  if (isWebBatch) {
    const { url, outputDir, maxDepth, delay } = batchConfig;

    if (!url) {
      console.error(`❌ エラー: Webバッチ "${batchName}" にURLが指定されていません`);
      process.exit(1);
    }

    // 出力先はバッチ設定値を尊重（未指定時は docs/<バッチ名> を生成）
    const finalOutputDir = outputDir || join('docs', generateFolderName(batchName));

    console.log(`📦 バッチ "${batchName}" を実行します（Webサイト）`);
    console.log(`   URL: ${url}`);
    console.log(`   出力先: ${finalOutputDir}\n`);

    try {
      await new Promise((resolve, reject) => {
        const child = spawn('node', [
          'download-web.js',
          url,
          '--output-dir', finalOutputDir,
          '--max-depth', String(maxDepth || 3),
          '--delay', String(delay || 1000),
          '--concurrency', '5'
        ], {
          stdio: 'inherit',
          shell: true,
          cwd: __dirname
        });

        child.on('close', (code) => {
          if (code === 0) {
            resolve();
          } else {
            reject(new Error(`Webダウンロードに失敗しました (終了コード: ${code})`));
          }
        });

        child.on('error', (error) => {
          reject(error);
        });
      });

      console.log('\n' + '='.repeat(60));
      console.log(`✅ バッチ処理が完了しました`);
      console.log(`   出力先: ${finalOutputDir}`);
      process.exit(0);
    } catch (error) {
      console.error(`\n❌ エラー: ${error.message}`);
      process.exit(1);
    }
  }
}

main();

