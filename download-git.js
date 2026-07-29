#!/usr/bin/env node

// Gitリポジトリをクローンするスクリプト
// 使用方法: node download-git.js <repository> [オプション]

import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// 環境変数を読み込む
dotenv.config();

// デフォルト設定
const DEFAULT_OUTPUT_DIR = 'docs';

// リポジトリURLからリポジトリ名を抽出
function extractRepoName(repository) {
  try {
    // SSH URLの場合: git@github.com:user/repo.git
    if (repository.startsWith('git@')) {
      const match = repository.match(/[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
      if (match) {
        return match[2];
      }
    }
    
    // HTTPS URLの場合: https://github.com/user/repo.git
    const url = new URL(repository);
    const pathParts = url.pathname.split('/').filter(p => p);
    if (pathParts.length > 0) {
      let repoName = pathParts[pathParts.length - 1];
      // .git拡張子を除去
      if (repoName.endsWith('.git')) {
        repoName = repoName.slice(0, -4);
      }
      return repoName;
    }
  } catch (error) {
    // URL解析エラーの場合は、最後の部分を抽出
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

// フォルダ名を安全にする
function sanitizeFolderName(name) {
  if (!name) return 'untitled';
  
  const windowsReservedNames = [
    'CON', 'PRN', 'AUX', 'NUL',
    'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
    'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'
  ];
  
  let sanitized = name
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  
  if (!sanitized) return 'untitled';
  
  const upperName = sanitized.toUpperCase();
  const isReserved = windowsReservedNames.some(reserved => {
    return upperName === reserved || upperName.startsWith(reserved + '.');
  });
  
  if (isReserved) {
    sanitized = 'repo-' + sanitized;
  }
  
  return sanitized;
}

// HTTPS URLに認証情報を挿入
function addAuthToUrl(repository) {
  // SSH URLの場合はそのまま返す
  if (repository.startsWith('git@')) {
    return repository;
  }
  
  // HTTPS URLの場合
  if (repository.startsWith('https://')) {
    // 既に認証情報が含まれている場合はそのまま返す
    // https://token@github.com のような形式をチェック
    const atIndex = repository.indexOf('@');
    const protocolIndex = repository.indexOf('://');
    if (atIndex > 0 && atIndex > protocolIndex + 3) {
      return repository;
    }
    
    // 環境変数から認証情報を取得
    const gitToken = process.env.GIT_TOKEN;
    const gitUsername = process.env.GIT_USERNAME;
    const gitPassword = process.env.GIT_PASSWORD;
    
    if (gitToken) {
      // Personal Access Tokenを使用
      // https://github.com/user/repo.git -> https://token@github.com/user/repo.git
      return repository.replace('https://', `https://${gitToken}@`);
    } else if (gitUsername && gitPassword) {
      // ユーザー名とパスワードを使用
      return repository.replace('https://', `https://${gitUsername}:${gitPassword}@`);
    }
  }
  
  return repository;
}

// Gitリポジトリをクローン
async function cloneRepository(repository, branch, outputDir) {
  return new Promise((resolve, reject) => {
    // 認証情報を追加したURLを取得
    const authRepository = addAuthToUrl(repository);
    
    // 既存のディレクトリが存在する場合は削除
    const targetDir = join(__dirname, outputDir);
    
    // クローンコマンドを構築（ブランチは明示指定されたときのみ渡す）
    const args = ['clone', '--depth', '1'];
    if (branch) {
      args.push('--branch', branch);
    }
    args.push(authRepository, targetDir);
    
    console.log(`📥 Gitリポジトリをクローン中...`);
    console.log(`   リポジトリ: ${repository}`);
    if (branch) {
      console.log(`   ブランチ: ${branch}`);
    }
    console.log(`   出力先: ${outputDir}`);
    
    // 既存ディレクトリの削除
    fs.access(targetDir)
      .then(() => {
        console.log(`🗑️  既存のディレクトリを削除中: ${targetDir}`);
        return fs.rm(targetDir, { recursive: true, force: true });
      })
      .catch(() => {
        // ディレクトリが存在しない場合は何もしない
      })
      .then(() => {
        // 親ディレクトリを作成
        const parentDir = path.dirname(targetDir);
        return fs.mkdir(parentDir, { recursive: true });
      })
      .then(() => {
        // Gitクローンを実行
        let child;
        try {
          child = spawn('git', args, {
            stdio: ['ignore', 'pipe', 'pipe'], // stdin: ignore, stdout: pipe, stderr: pipe
            shell: true,
            cwd: __dirname
          });
        } catch (spawnError) {
          const errorMsg = `Gitコマンドのspawnに失敗しました: ${spawnError.message}`;
          console.error(`❌ ${errorMsg}`);
          console.error(`\n💡 Gitがインストールされているか確認してください`);
          reject(new Error(errorMsg));
          return;
        }
        
        if (!child) {
          const errorMsg = 'Gitコマンドのspawnがnullを返しました';
          console.error(`❌ ${errorMsg}`);
          reject(new Error(errorMsg));
          return;
        }
        
        let output = '';
        let errorOutput = '';
        
        child.stdout.on('data', (data) => {
          const text = data.toString();
          process.stdout.write(text); // リアルタイムで出力
          output += text;
        });
        
        child.stderr.on('data', (data) => {
          const text = data.toString();
          process.stderr.write(text); // リアルタイムで出力
          errorOutput += text;
        });
        
        child.on('close', (code) => {
          if (code === 0) {
            console.log(`\n✅ クローンが完了しました: ${outputDir}`);
            resolve(outputDir);
          } else {
            const errorMsg = `Gitクローンに失敗しました (終了コード: ${code})`;
            console.error(`\n❌ ${errorMsg}`);
            if (errorOutput) {
              console.error(`   エラー出力: ${errorOutput.trim()}`);
            }
            
            // 認証エラーの可能性がある場合のヒント
            if (errorOutput.includes('Authentication failed') || 
                errorOutput.includes('Permission denied') ||
                errorOutput.includes('fatal: could not read Username') ||
                errorOutput.includes('fatal: could not read Password')) {
              console.error(`\n💡 プライベートリポジトリの場合、認証情報の設定が必要です:`);
              console.error(`   - SSH鍵認証: SSH URLを使用 (git@github.com:user/repo.git)`);
              console.error(`   - HTTPS認証: .envファイルに GIT_TOKEN を設定`);
            }
            
            // ブランチが見つからない場合のヒント（これは通常、クローン後にチェックアウトで処理される）
            if (errorOutput.includes('Remote branch') && errorOutput.includes('not found')) {
              console.error(`\n💡 指定されたブランチ "${branch}" が存在しません。`);
              console.error(`   リポジトリのデフォルトブランチを使用するか、正しいブランチ名を指定してください。`);
            }
            
            reject(new Error(errorMsg));
          }
        });
        
        child.on('error', (error) => {
          const errorMsg = `Gitコマンドの実行に失敗しました: ${error.message}`;
          console.error(`❌ ${errorMsg}`);
          console.error(`\n💡 Gitがインストールされているか確認してください`);
          reject(new Error(errorMsg));
        });
      })
      .catch((error) => {
        reject(error);
      });
  });
}

// メイン処理
async function main() {
  const args = process.argv.slice(2);
  
  if (args.length === 0) {
    console.error('使用方法: node download-git.js <repository> [オプション]');
    console.error('');
    console.error('オプション:');
    console.error('  --branch, -b <branch>        ブランチ名 (省略時はリポジトリのデフォルトブランチ)');
    console.error('  --output-dir, -o <dir>        出力ディレクトリ (デフォルト: docs/<repo-name>)');
    console.error('');
    console.error('例:');
    console.error('  node download-git.js https://github.com/user/repo.git');
    console.error('  node download-git.js https://github.com/user/repo.git --branch develop');
    console.error('  node download-git.js git@github.com:user/repo.git --output-dir docs/my-repo');
    process.exit(1);
  }
  
  const repository = args[0];
  let branch = null;
  let outputDir = null;
  
  // オプション解析
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if ((arg === '--branch' || arg === '-b') && i + 1 < args.length) {
      branch = args[++i];
    } else if ((arg === '--output-dir' || arg === '-o') && i + 1 < args.length) {
      outputDir = args[++i];
    }
  }
  
  // 出力ディレクトリが指定されていない場合は、リポジトリ名から自動生成
  if (!outputDir) {
    const repoName = extractRepoName(repository);
    const safeRepoName = sanitizeFolderName(repoName);
    outputDir = join(DEFAULT_OUTPUT_DIR, safeRepoName);
  } else {
    // outputDirが指定されている場合、docs/プレフィックスがない場合は追加
    if (!outputDir.startsWith('docs')) {
      outputDir = join('docs', outputDir);
    }
  }
  
  try {
    console.log('🔧 Gitリポジトリのクローンを開始');
    console.log(`   リポジトリ: ${repository}`);
    console.log(`   ブランチ: ${branch || '(リポジトリのデフォルト)'}`);
    console.log(`   出力先: ${outputDir}\n`);
    
    await cloneRepository(repository, branch, outputDir);
    
    console.log(`\n✅ 処理が完了しました`);
    console.log(`   出力先: ${outputDir}`);
    
  } catch (error) {
    console.error(`\n❌ エラー: ${error.message}`);
    process.exit(1);
  }
}

main();
