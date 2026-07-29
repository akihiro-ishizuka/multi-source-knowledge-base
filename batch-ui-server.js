#!/usr/bin/env node

// バッチ設定管理UI用のWebサーバー
// 使用方法: node batch-ui-server.js

import express from 'express';
import { readFile, writeFile, readdir, stat, access } from 'fs/promises';
import { fileURLToPath } from 'url';
import { dirname, join, dirname as pathDirname } from 'path';
import { spawn } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const CONFIG_FILE = join(__dirname, 'batch-config.js');

app.use(express.json());
app.use(express.static(join(__dirname, 'public')));

// バッチ設定を読み込む
async function loadConfig() {
  try {
    // 動的インポートを使用（ESモジュール対応）
    const configModule = await import(`file://${CONFIG_FILE}?update=${Date.now()}`);
    return configModule.batchConfigs || {};
  } catch (error) {
    // 動的インポートが失敗した場合、ファイルを直接読み込んでパース
    try {
      const content = await readFile(CONFIG_FILE, 'utf-8');
      // export const batchConfigs = {...} の部分を抽出
      const match = content.match(/export const batchConfigs = ({[\s\S]*?});/);
      if (match) {
        // 安全に評価するために、オブジェクトリテラルを評価
        const configStr = match[1];
        // コメントを削除
        const cleaned = configStr.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
        // 関数として評価（安全）
        const func = new Function('return ' + cleaned);
        return func();
      }
    } catch (parseError) {
      console.error('設定ファイルのパースエラー:', parseError);
    }
    console.error('設定ファイルの読み込みエラー:', error);
    return {};
  }
}

// バッチ設定を保存する
async function saveConfig(config) {
  // JavaScriptオブジェクトリテラル形式に変換
  function formatConfig(obj, indent = 0) {
    const spaces = '  '.repeat(indent);
    if (Array.isArray(obj)) {
      if (obj.length === 0) return '[]';
      const items = obj.map(item => 
        `${spaces}  '${String(item).replace(/'/g, "\\'")}'`
      ).join(',\n');
      return `[\n${items}\n${spaces}]`;
    }
    if (typeof obj === 'object' && obj !== null) {
      const entries = Object.entries(obj);
      if (entries.length === 0) return '{}';
      const items = entries.map(([key, value]) => {
        let formattedValue;
        if (Array.isArray(value)) {
          formattedValue = formatConfig(value, indent + 1);
        } else if (typeof value === 'object' && value !== null) {
          // オブジェクト形式（Web URLバッチなど）
          formattedValue = formatConfig(value, indent + 1);
        } else if (typeof value === 'string') {
          // 文字列はエスケープしてJSON形式で
          formattedValue = JSON.stringify(value);
        } else {
          // 数値、boolean、nullなど
          formattedValue = JSON.stringify(value);
        }
        return `${spaces}  '${key.replace(/'/g, "\\'")}': ${formattedValue}`;
      }).join(',\n');
      return `{\n${items}\n${spaces}}`;
    }
    return JSON.stringify(obj);
  }

  let content = `#!/usr/bin/env node

// バッチダウンロード用の設定ファイル
// 複数のカテゴリパスを配列で定義してください

export const batchConfigs = ${formatConfig(config)};
`;

  try {
    await writeFile(CONFIG_FILE, content, 'utf-8');
    console.log('設定ファイルを保存しました:', CONFIG_FILE);
  } catch (error) {
    console.error('設定ファイルの保存エラー:', error);
    throw error;
  }
}

// API: バッチ設定一覧を取得
app.get('/api/batches', async (req, res) => {
  try {
    const config = await loadConfig();
    res.json(config);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// API: バッチ設定を取得
app.get('/api/batches/:name', async (req, res) => {
  try {
    const config = await loadConfig();
    const batchName = req.params.name;
    if (config[batchName]) {
      const batch = config[batchName];
      // Web URLバッチまたはGitバッチの場合（オブジェクト形式）
      if (typeof batch === 'object' && batch !== null && !Array.isArray(batch)) {
        res.json({ name: batchName, ...batch });
      } else {
        // esaカテゴリバッチの場合（配列形式）
        res.json({ name: batchName, categories: batch });
      }
    } else {
      res.status(404).json({ error: 'バッチが見つかりません' });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// API: バッチ設定を追加/更新
app.post('/api/batches', async (req, res) => {
  try {
    // デバッグ用ログ：リクエストボディ全体を出力
    console.log('バッチ保存リクエスト（全体）:', JSON.stringify(req.body, null, 2));
    
    // リクエストボディから値を取得（repositoryは直接req.bodyから取得）
    const name = req.body.name;
    const categories = req.body.categories;
    const type = req.body.type;
    const url = req.body.url;
    const repository = req.body.repository; // 直接取得
    const branch = req.body.branch;
    const outputDir = req.body.outputDir;
    const maxDepth = req.body.maxDepth;
    const delay = req.body.delay;
    
    // デバッグ用ログ
    console.log('バッチ保存リクエスト（分解後）:', { 
      name, 
      type, 
      typeType: typeof type,
      url, 
      repository: repository || '(なし)',
      repositoryType: typeof repository,
      repositoryValue: repository,
      branch: branch || '(なし)',
      branchValue: branch,
      outputDir: outputDir || '(なし)',
      outputDirValue: outputDir,
      urlType: typeof url,
      urlLength: url ? url.length : 0,
      categories: categories ? (Array.isArray(categories) ? `配列(${categories.length}件)` : '配列ではない') : 'なし',
      reqBodyKeys: Object.keys(req.body),
      reqBodyRepository: req.body.repository
    });
    
    if (!name) {
      return res.status(400).json({ error: 'バッチ名が必要です' });
    }

    const config = await loadConfig();
    
    // バッチタイプを判定
    console.log('バッチタイプ判定:', { 
      type, 
      typeValue: type,
      typeIsGit: type === 'git',
      typeIsString: typeof type === 'string',
      typeTrimmed: type ? String(type).trim() : '(なし)',
      url: url ? 'あり' : 'なし',
      repository: repository ? 'あり' : 'なし',
      repositoryValue: repository,
      reqBodyRepository: req.body.repository,
      urlValue: url,
      categories: categories ? (Array.isArray(categories) ? `配列(${categories.length}件)` : '配列ではない') : 'なし'
    });
    
    // Gitバッチの場合（typeが'git'を最優先でチェック）
    // typeを文字列として比較（念のためtrimも実行）
    const normalizedType = type ? String(type).trim() : '';
    console.log('normalizedType:', normalizedType, '=== "git":', normalizedType === 'git');
    
    if (normalizedType === 'git') {
      console.log('✅ Gitバッチの条件分岐に入りました');
      // Gitバッチの場合
      // repositoryがreq.bodyに含まれているか確認（直接req.bodyから取得）
      const repoValue = req.body.repository;
      console.log('Gitバッチ処理 - repository値:', repoValue, 'typeof:', typeof repoValue);
      console.log('req.body全体:', JSON.stringify(req.body, null, 2));
      
      if (!repoValue || typeof repoValue !== 'string') {
        return res.status(400).json({ error: 'リポジトリURLが必要です' });
      }
      
      const trimmedRepository = repoValue.trim();
      if (!trimmedRepository) {
        return res.status(400).json({ error: 'リポジトリURLが空です' });
      }
      
      // outputDirが空文字列またはnullの場合はnullに変換
      const finalOutputDir = (outputDir && typeof outputDir === 'string' && outputDir.trim() !== '') 
        ? outputDir.trim() 
        : null;
      
      // branch 未入力時はフィールド自体を保存しない（リポジトリのデフォルトブランチを使う）
      const trimmedBranch = (branch && typeof branch === 'string') ? branch.trim() : '';
      config[name] = {
        type: 'git',
        repository: trimmedRepository,
        ...(trimmedBranch ? { branch: trimmedBranch } : {}),
        outputDir: finalOutputDir
      };
      console.log('Gitバッチとして保存:', JSON.stringify(config[name], null, 2));
    } else if (type === 'web') {
      const trimmedUrl = url ? String(url).trim() : '';
      if (!trimmedUrl) {
        return res.status(400).json({ error: 'URLが必要です' });
      }
      config[name] = {
        type: 'web',
        url: trimmedUrl,
        outputDir: outputDir || 'docs',
        maxDepth: maxDepth || 3,
        delay: delay || 1000
      };
      console.log('Web URLバッチとして保存:', config[name]);
    } else if (type === 'esa' || (categories && Array.isArray(categories) && categories.length > 0)) {
      // esaカテゴリバッチの場合
      if (!categories || !Array.isArray(categories)) {
        return res.status(400).json({ error: 'バッチ名とカテゴリ配列が必要です' });
      }
      if (categories.length === 0) {
        return res.status(400).json({ error: 'カテゴリが1つ以上必要です' });
      }
      config[name] = categories;
      console.log('esaカテゴリバッチとして保存:', config[name]);
    } else {
      return res.status(400).json({ 
        error: `無効なバッチタイプです。type: ${type || '未指定'}, url: ${url ? 'あり' : 'なし'}, repository: ${repository ? 'あり' : 'なし'}, categories: ${categories ? (Array.isArray(categories) ? `配列(${categories.length}件)` : '配列ではない') : 'なし'}` 
      });
    }
    
    try {
      await saveConfig(config);
      console.log('バッチ設定を保存しました:', name);
      res.json({ success: true, message: 'バッチ設定を保存しました' });
    } catch (saveError) {
      console.error('バッチ設定の保存エラー:', saveError);
      res.status(500).json({ error: `設定の保存に失敗しました: ${saveError.message}` });
    }
  } catch (error) {
    console.error('バッチ保存APIエラー:', error);
    res.status(500).json({ error: error.message });
  }
});

// API: バッチ設定を削除
app.delete('/api/batches/:name', async (req, res) => {
  try {
    const batchName = req.params.name;
    const config = await loadConfig();
    
    if (!config[batchName]) {
      return res.status(404).json({ error: 'バッチが見つかりません' });
    }

    delete config[batchName];
    await saveConfig(config);
    res.json({ success: true, message: 'バッチ設定を削除しました' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// API: バッチを実行
app.post('/api/batches/:name/run', async (req, res) => {
  try {
    const batchName = req.params.name;
    const config = await loadConfig();
    
    if (!config[batchName]) {
      return res.status(404).json({ error: 'バッチが見つかりません' });
    }

    const batch = config[batchName];
    
    // Web URLバッチの場合
    if (typeof batch === 'object' && batch !== null && !Array.isArray(batch) && batch.type === 'web') {
      // URLダウンロードAPIにリダイレクト
      return req.app._router.handle(
        { ...req, method: 'POST', url: '/api/web/download', body: batch },
        res
      );
    }

    // Gitバッチまたはesaカテゴリバッチの場合
    // バッチ実行を開始（非同期）
    const child = spawn('node', ['download-batch.js', batchName], {
      cwd: __dirname,
      shell: true
    });

    let output = '';
    let errorOutput = '';

    child.stdout.on('data', (data) => {
      output += data.toString();
    });

    child.stderr.on('data', (data) => {
      errorOutput += data.toString();
    });

    child.on('close', (code) => {
      const fullOutput = output + errorOutput;
      
      // 出力先パスを抽出（「出力先: docs/...」または「出力先: docs\...」の形式から）
      let outputPath = null;
      // スラッシュとバックスラッシュの両方に対応、より柔軟なマッチング
      const patterns = [
        /出力先:\s*(docs[\/\\][^\n\r]+)/,  // 「出力先: docs/...」または「出力先: docs\...」
        /📁\s*出力先:\s*(docs[\/\\][^\n\r]+)/,  // 「📁 出力先: docs/...」
        /出力先:\s*(docs[\/\\][^\s\n\r]+)/  // より柔軟なマッチング
      ];
      
      for (const pattern of patterns) {
        const match = fullOutput.match(pattern);
        if (match) {
          outputPath = match[1].trim().replace(/\\/g, '/');
          break;
        }
      }
      
      // デバッグ用ログ（本番環境では削除可能）
      if (!outputPath) {
        console.log('出力先パスの抽出に失敗しました。出力内容:', fullOutput.substring(0, 500));
      }
      
      res.json({
        success: code === 0,
        exitCode: code,
        output: fullOutput,
        outputPath: outputPath
      });
    });

    child.on('error', (error) => {
      res.status(500).json({ error: error.message });
    });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// API: URLからWebページをダウンロード
app.post('/api/web/download', async (req, res) => {
  try {
    const { url, outputDir, maxDepth, delay } = req.body;
    
    if (!url) {
      return res.status(400).json({ error: 'URLが必要です' });
    }

    // フォルダ名を生成（バッチ名のみ、日付時刻なし）
    function generateFolderName(folderName) {
      // フォルダ名を安全なファイル名に変換
      const safeFolderName = folderName
        .replace(/[<>:"/\\|?*]/g, '-')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
      
      return safeFolderName;
    }

    // outputDirが指定されている場合、そのフォルダ名を使用
    // 指定されていない場合は、URLのホスト名を使用
    let baseFolderName;
    if (outputDir && outputDir !== 'docs') {
      baseFolderName = outputDir.replace(/^docs[\/\\]/, '').replace(/[\/\\].*$/, '');
    } else {
      try {
        const urlObj = new URL(url);
        baseFolderName = urlObj.hostname.replace(/^www\./, '');
      } catch (e) {
        baseFolderName = 'web-download';
      }
    }
    
    // フォルダ名を生成（日付時刻なし）
    const folderName = generateFolderName(baseFolderName);
    const finalOutputDir = join('docs', folderName);
    
    // 既存のフォルダがあればそれを使用（なければ新規作成）
    try {
      await access(finalOutputDir);
      console.log('既存のフォルダを使用:', finalOutputDir);
    } catch (error) {
      // フォルダが存在しない場合は新規作成（download-web.jsが作成する）
      console.log('新しいフォルダを作成:', finalOutputDir);
    }
    
    // download-web.jsを実行
    const args = [
      'download-web.js',
      url,
      '--output-dir', finalOutputDir,
      '--max-depth', String(maxDepth || 3),
      '--delay', String(delay || 1000),
      '--concurrency', '5' // 並列ダウンロード数を5に設定
    ];
    
    const child = spawn('node', args, {
      cwd: __dirname,
      shell: true
    });

    let output = '';
    let errorOutput = '';

    child.stdout.on('data', (data) => {
      output += data.toString();
    });

    child.stderr.on('data', (data) => {
      errorOutput += data.toString();
    });

    child.on('close', (code) => {
      // 既にレスポンスが送信されている場合は何もしない
      if (res.headersSent) {
        console.log('レスポンスは既に送信済みです');
        return;
      }
      
      const fullOutput = output + errorOutput;
      
      // 出力先パスを抽出
      let outputPath = null;
      const patterns = [
        /保存しました:\s*(docs[\/\\][^\n\r]+)/,
        /✅\s*保存しました:\s*(docs[\/\\][^\n\r]+)/,
      ];
      
      for (const pattern of patterns) {
        const match = fullOutput.match(pattern);
        if (match) {
          outputPath = match[1].trim().replace(/\\/g, '/');
          break;
        }
      }
      
      // 最後に保存されたファイルのパスからフォルダを抽出
      if (!outputPath) {
        const lastSaveMatches = fullOutput.match(/保存しました:\s*([^\n\r]+)/g);
        if (lastSaveMatches && lastSaveMatches.length > 0) {
          const lastPath = lastSaveMatches[lastSaveMatches.length - 1].replace(/保存しました:\s*/, '');
          const pathMatch = lastPath.match(/(docs[\/\\][^\n\r]+)/);
          if (pathMatch) {
            outputPath = pathDirname(pathMatch[1]).replace(/\\/g, '/');
          }
        }
      }
      
      // 出力先が見つからない場合はデフォルトを使用
      if (!outputPath) {
        outputPath = finalOutputDir;
      }
      
      res.json({
        success: code === 0 || code === null, // nullも成功として扱う（Windowsの場合）
        exitCode: code,
        output: fullOutput,
        outputPath: outputPath
      });
    });

    child.on('error', (error) => {
      if (!res.headersSent) {
        res.status(500).json({ error: error.message });
      }
    });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ルートパスでindex.htmlを返す
app.get('/', (req, res) => {
  res.sendFile(join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`🚀 バッチ管理UIサーバーが起動しました`);
  console.log(`   http://localhost:${PORT} でアクセスできます`);
});

