import express from 'express';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import axios from 'axios';
import { OpenAI } from 'openai';
import { spawn } from 'child_process';
import { readFile, writeFile } from 'fs/promises';
import fs from 'fs/promises';
import { 
  vectorSearch, 
  hybridSearch, 
  findSimilarDocuments, 
  loadVectorDB,
  indexAllDocuments,
  indexDocumentsInFolder,
  removeFolderFromVectorDB,
  getDB
} from './vector-search.js';
import { 
  searchLocalDocuments, 
  getLocalDocument, 
  getDocStats 
} from './local-docs-search.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.CHAT_PORT || 3001;
const CONFIG_FILE = path.join(__dirname, 'batch-config.js');
const DOCS_DIR = path.join(__dirname, 'docs');

// 環境変数
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const ESA_TEAM_NAME = process.env.ESA_TEAM_NAME;
const ESA_ACCESS_TOKEN = process.env.ESA_ACCESS_TOKEN;
const ESA_API_BASE = `https://api.esa.io/v1/teams/${ESA_TEAM_NAME}`;

if (!OPENAI_API_KEY) {
  console.error('❌ OPENAI_API_KEY is not set');
  process.exit(1);
}

const openai = new OpenAI({ apiKey: OPENAI_API_KEY });

// ミドルウェア
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// CORS設定
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.sendStatus(200);
  } else {
    next();
  }
});

// esa APIで記事を検索
async function searchEsaArticles(query, limit = 5, category = null) {
  if (!ESA_TEAM_NAME || !ESA_ACCESS_TOKEN) {
    return [];
  }

  try {
    const params = {
      q: query,
      per_page: limit,
      sort: 'best_match'
    };
    
    if (category) {
      params.category = category;
    }

    const response = await axios.get(`${ESA_API_BASE}/posts`, {
      headers: {
        'Authorization': `Bearer ${ESA_ACCESS_TOKEN}`,
        'Content-Type': 'application/json'
      },
      params
    });

    return response.data.posts || [];
  } catch (error) {
    console.error('Error searching esa articles:', error.message);
    return [];
  }
}

// 最新記事を取得
async function getLatestEsaArticles(limit = 10, days = 7) {
  if (!ESA_TEAM_NAME || !ESA_ACCESS_TOKEN) {
    return [];
  }

  try {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - days);
    const cutoffDateStr = cutoffDate.toISOString().split('T')[0];

    const response = await axios.get(`${ESA_API_BASE}/posts`, {
      headers: {
        'Authorization': `Bearer ${ESA_ACCESS_TOKEN}`,
        'Content-Type': 'application/json'
      },
      params: {
        sort: 'updated',
        order: 'desc',
        per_page: limit,
        updated: `>=${cutoffDateStr}`
      }
    });

    return response.data.posts || [];
  } catch (error) {
    console.error('Error getting latest esa articles:', error.message);
    return [];
  }
}

// カテゴリ一覧を取得
async function getEsaCategories() {
  if (!ESA_TEAM_NAME || !ESA_ACCESS_TOKEN) {
    return [];
  }

  try {
    const response = await axios.get(`${ESA_API_BASE}/categories`, {
      headers: {
        'Authorization': `Bearer ${ESA_ACCESS_TOKEN}`,
        'Content-Type': 'application/json'
      }
    });

    return response.data.categories || [];
  } catch (error) {
    console.error('Error getting esa categories:', error.message);
    return [];
  }
}

// 記事の詳細を取得
async function getEsaArticleDetail(postNumber) {
  if (!ESA_TEAM_NAME || !ESA_ACCESS_TOKEN) {
    return null;
  }

  try {
    const response = await axios.get(`${ESA_API_BASE}/posts/${postNumber}`, {
      headers: {
        'Authorization': `Bearer ${ESA_ACCESS_TOKEN}`,
        'Content-Type': 'application/json'
      }
    });

    return response.data.post || null;
  } catch (error) {
    console.error(`Error getting esa article detail (${postNumber}):`, error.message);
    return null;
  }
}

// 記事のコメントを取得
async function getEsaArticleComments(postNumber) {
  if (!ESA_TEAM_NAME || !ESA_ACCESS_TOKEN) {
    return [];
  }

  try {
    const response = await axios.get(`${ESA_API_BASE}/posts/${postNumber}/comments`, {
      headers: {
        'Authorization': `Bearer ${ESA_ACCESS_TOKEN}`,
        'Content-Type': 'application/json'
      }
    });

    return response.data.comments || [];
  } catch (error) {
    console.error(`Error getting esa article comments (${postNumber}):`, error.message);
    return [];
  }
}

// コンテキストを構築
function buildContext(localResults, esaResults) {
  let context = '';

  if (localResults.length > 0) {
    context += '## ローカルドキュメント\n\n';
    for (const result of localResults) {
      context += `### ${result.title}\n`;
      context += `カテゴリ: ${result.category || 'なし'}\n`;
      if (result.similarity !== undefined) {
        context += `類似度スコア: ${(result.similarity * 100).toFixed(1)}%\n`;
      } else if (result.score !== undefined) {
        context += `スコア: ${result.score.toFixed(1)}\n`;
      }
      context += `ファイルパス: ${result.id || result.path}\n\n`;
      
      // 本文を全文表示（制限なし）
      const bodyText = result.body || '';
      if (bodyText) {
        context += `${bodyText}\n\n`;
      } else {
        // bodyが空の場合は警告を追加（デバッグ用）
        console.warn(`⚠️  本文が空です: ${result.id || result.path}`);
        context += `（注意: このドキュメントの本文を取得できませんでした）\n\n`;
      }
      context += '---\n\n';
    }
  }

  if (esaResults.length > 0) {
    context += '## esa記事\n\n';
    for (const result of esaResults) {
      context += `### ${result.name}\n`;
      context += `カテゴリ: ${result.category || 'なし'}\n`;
      context += `URL: ${result.url}\n`;
      if (result.updated_at) {
        context += `更新日時: ${result.updated_at}\n`;
      }
      context += '\n';
      
      // 記事の本文を全文表示（制限なし）
      const bodyText = result.full_body || result.body_md || result.body || '';
      if (bodyText) {
        context += `${bodyText}\n\n`;
      }
      
      // コメント情報がある場合は追加（全件・全文表示）
      if (result.comments && result.comments.length > 0) {
        context += `### コメント (${result.comments.length}件)\n\n`;
        for (const comment of result.comments) {
          if (comment.created_by) {
            context += `**${comment.created_by.screen_name || comment.created_by.name || 'Unknown'}** (${comment.created_at || ''}):\n`;
          }
          const commentBody = comment.body_md || comment.body || '';
          if (commentBody) {
            context += `${commentBody}\n\n`;
          }
        }
      }
      
      context += '---\n\n';
    }
  }

  return context;
}

// POST /api/chat - チャット応答（ストリーミング対応）
app.post('/api/chat', async (req, res) => {
  try {
    const { 
      message, 
      conversationHistory = [], 
      searchMode = 'hybrid', 
      useVectorSearch = true, 
      stream = true, 
      selectedFolders = [],
      includeFullBody = true,
      includeComments = true,
      includeLatest = false,
      category = null
    } = req.body;

    if (!message || message.trim().length === 0) {
      return res.status(400).json({ error: 'Message is required' });
    }

    let localResults = [];
    let esaResults = [];

    // 検索モードに応じて検索を実行
    // ローカル検索: hybridモード、localモード、またはesaモードで選択フォルダがある場合
    const shouldSearchLocal = searchMode === 'hybrid' || searchMode === 'local' || (searchMode === 'esa' && selectedFolders.length > 0);
    
    if (shouldSearchLocal) {
      if (useVectorSearch) {
        localResults = await hybridSearch(message, 5, selectedFolders);
      } else {
        localResults = await searchLocalDocuments(message, 5, selectedFolders);
      }
    }

    // esa API検索: hybridモードまたはesaモード
    if (searchMode === 'hybrid' || searchMode === 'esa') {
      esaResults = await searchEsaArticles(message, 5, category);
      
      // 記事詳細とコメントを取得（オプション）
      if (includeFullBody || includeComments) {
        const enrichedResults = await Promise.all(
          esaResults.slice(0, 3).map(async (result) => {
            const enriched = { ...result };
            
            if (includeFullBody && result.number) {
              const detail = await getEsaArticleDetail(result.number);
              if (detail) {
                enriched.body_md = detail.body_md || detail.body || '';
                enriched.full_body = detail.body_md || detail.body || '';
              }
            }
            
            if (includeComments && result.number) {
              const comments = await getEsaArticleComments(result.number);
              enriched.comments = comments;
            }
            
            return enriched;
          })
        );
        
        // 残りの結果を結合
        esaResults = [...enrichedResults, ...esaResults.slice(3)];
      }
      
      // 検索結果が少ない場合、最新記事も取得（オプション）
      if (includeLatest && esaResults.length < 3) {
        const latestArticles = await getLatestEsaArticles(3 - esaResults.length, 7);
        // 既存の結果と重複しないようにフィルタリング
        const existingNumbers = new Set(esaResults.map(r => r.number));
        const newArticles = latestArticles.filter(a => !existingNumbers.has(a.number));
        esaResults = [...esaResults, ...newArticles];
      }
    }

    // コンテキストを構築
    const context = buildContext(localResults, esaResults);
    const hasContext = localResults.length > 0 || esaResults.length > 0;

    // システムプロンプト
    let systemPrompt = `あなたはesaドキュメント環境の専門アシスタントです。
このシステムは、ローカルのMarkdownファイル（docs/ディレクトリ）とesa APIから取得した最新記事を検索して、その内容に基づいて回答を提供します。`;

    if (hasContext) {
      systemPrompt += `
以下のドキュメント情報が提供されています。これらの内容に基づいて、正確で有用な回答を提供してください。
- 回答には、可能な限り具体的な情報を含めてください
- 提供されたドキュメントの内容を引用して説明してください
- ドキュメントに記載されていない情報については、推測せずに「提供されたドキュメントには記載がありません」と答えてください`;
    } else {
      systemPrompt += `
現在、検索結果が見つかりませんでした。以下の情報を提供できます：
- ローカルのMarkdownファイル（docs/ディレクトリ内の3381件以上のドキュメント）
- esa APIから取得した最新記事
- ドキュメントの要約、QA、校正、翻訳、改善提案など

検索結果が見つからない場合は、ユーザーに以下のように説明してください：
「現在、検索結果が見つかりませんでした。別のキーワードで検索するか、具体的な質問内容を教えてください。」`;
    }

    // 会話履歴を構築（直近10往復まで = 20件）
    const recentHistory = conversationHistory.slice(-20);
    const userContent = hasContext 
      ? `${context}\n\n質問: ${message}`
      : `質問: ${message}\n\n注意: 現在、検索結果が見つかりませんでした。`;
    
    const messages = [
      { role: 'system', content: systemPrompt },
      ...recentHistory,
      { role: 'user', content: userContent }
    ];

    // OpenAI APIを呼び出し
    // GPT-5系では以下のパラメータが変更されています：
    // - temperature: 1のみサポート（それ以外はエラー）
    // - top_p, presence_penalty, frequency_penalty: 非対応
    // - max_tokens: 非推奨 → max_completion_tokens を使用
    // - reasoning_effort, verbosity: 新パラメータ（オプション）
    const chatModel = process.env.CHAT_MODEL || 'gpt-5-mini';
    const completionParams = {
      model: chatModel,
      messages: messages,
      max_completion_tokens: parseInt(process.env.MAX_COMPLETION_TOKENS) || 4000, // 推論トークンを含むため増やす
      stream: stream !== false, // デフォルトでストリーミング有効
    };

    // reasoning_effort と verbosity を環境変数から設定（オプション）
    // デフォルトは minimal にして推論トークンの消費を抑える
    completionParams.reasoning_effort = process.env.REASONING_EFFORT || 'minimal'; // minimal/low/medium/high
    if (process.env.VERBOSITY) {
      completionParams.verbosity = process.env.VERBOSITY; // low/medium/high
    }

    // ストリーミング対応
    if (completionParams.stream) {
      // SSE形式でストリーミングレスポンスを返す
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      // まず検索結果（ソース）を送信
      const sources = [
        ...localResults.map(r => ({
          title: r.title,
          type: 'local',
          path: r.id || r.path,
          category: r.category || '',
          url: r.metadata?.url || '',
          score: r.score || (r.similarity ? r.similarity * 100 : 0),
          similarity: r.similarity || (r.score ? r.score / 100 : 0),
        })),
        ...esaResults.map(r => ({
          title: r.name,
          type: 'esa',
          path: '',
          category: r.category || '',
          url: r.url || '',
          score: 0,
          similarity: 0,
        }))
      ];

      res.write(`data: ${JSON.stringify({ type: 'sources', sources, searchMode, vectorSearch: useVectorSearch, model: chatModel })}\n\n`);

      let fullAnswer = '';
      let usage = null;

      try {
        const stream = await openai.chat.completions.create(completionParams);
        
        for await (const chunk of stream) {
          const delta = chunk.choices[0]?.delta;
          if (delta?.content) {
            fullAnswer += delta.content;
            res.write(`data: ${JSON.stringify({ type: 'content', content: delta.content })}\n\n`);
          }

          // usage情報があれば保存
          if (chunk.usage) {
            usage = chunk.usage;
          }
        }

        // 最終的なusage情報を送信
        if (usage) {
          res.write(`data: ${JSON.stringify({ type: 'usage', usage })}\n\n`);
        }

        // 完了を通知
        res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
        res.end();
      } catch (streamError) {
        console.error('Streaming error:', streamError);
        res.write(`data: ${JSON.stringify({ type: 'error', error: streamError.message })}\n\n`);
        res.end();
      }

      return; // ストリーミングの場合はここで終了
    }

    // 非ストリーミング（フォールバック）
    const completion = await openai.chat.completions.create(completionParams);

    // デバッグ用ログ
    console.log('OpenAI API Response:', JSON.stringify(completion, null, 2));

    if (!completion.choices || completion.choices.length === 0) {
      throw new Error('No choices in completion response');
    }

    const choice = completion.choices[0];
    if (!choice) {
      throw new Error('No choice in completion response');
    }

    // GPT-5系では status: "incomplete" や finish_reason: "length" が返ることがある
    const finishReason = choice.finish_reason;
    const completionMessage = choice.message;
    
    if (!completionMessage) {
      throw new Error('No message in completion response');
    }

    let answer = completionMessage.content || '';
    
    // finish_reason: "length" で content が空の場合、推論トークンが上限に達した可能性
    if ((finishReason === 'length' || finishReason === 'incomplete') && (!answer || answer.trim().length === 0)) {
      const usage = completion.usage;
      const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens || 0;
      
      console.warn(`Response truncated: finish_reason=${finishReason}, reasoning_tokens=${reasoningTokens}`);
      
      // 推論トークンが上限に達した場合のエラーメッセージ
      answer = `⚠️ 回答の生成中にトークン制限に達しました（推論トークン: ${reasoningTokens}）。\n\n` +
               `以下の対策をお試しください：\n` +
               `1. より短い質問にする\n` +
               `2. 検索結果を絞り込む（より具体的なキーワードを使用）\n` +
               `3. 環境変数 MAX_COMPLETION_TOKENS を増やす（現在: ${completionParams.max_completion_tokens}）\n` +
               `4. 環境変数 REASONING_EFFORT=minimal を設定（既に設定済み）\n\n` +
               `参考資料は以下の通りです：`;
      
      // 参考資料だけでも返す
      const sources = [
        ...localResults.map(r => ({
          title: r.title,
          type: 'local',
          path: r.id || r.path,
          category: r.category || '',
          url: r.metadata?.url || '',
          score: r.score || (r.similarity ? r.similarity * 100 : 0),
          similarity: r.similarity || (r.score ? r.score / 100 : 0),
        })),
        ...esaResults.map(r => ({
          title: r.name,
          type: 'esa',
          path: '',
          category: r.category || '',
          url: r.url || '',
          score: 0,
          similarity: 0,
        }))
      ];

      return res.json({
        answer,
        sources,
        searchMode,
        vectorSearch: useVectorSearch,
        model: chatModel,
        stats: {
          localResults: localResults.length,
          esaResults: esaResults.length,
        },
        usage: {
          prompt_tokens: usage?.prompt_tokens || 0,
          completion_tokens: usage?.completion_tokens || 0,
          total_tokens: usage?.total_tokens || 0,
          reasoning_tokens: reasoningTokens,
        },
        warning: `Response truncated (finish_reason: ${finishReason})`,
      });
    }

    if (!answer || answer.trim().length === 0) {
      console.error('Answer is empty. Full response:', JSON.stringify(completion, null, 2));
      throw new Error('Answer content is empty');
    }

    const usage = completion.usage;

    // 検索結果がない場合の警告メッセージを追加
    let answerWithWarning = answer;
    if (localResults.length === 0 && esaResults.length === 0) {
      answerWithWarning = `⚠️ 検索結果が見つかりませんでした。\n\n${answer}\n\n💡 ヒント: 別のキーワードで検索するか、より具体的な質問を試してください。`;
    }

    // ソース情報を構築
    const sources = [
      ...localResults.map(r => ({
        title: r.title,
        type: 'local',
        path: r.id || r.path,
        category: r.category || '',
        url: r.metadata?.url || '',
        score: r.score || (r.similarity ? r.similarity * 100 : 0),
        similarity: r.similarity || (r.score ? r.score / 100 : 0),
      })),
      ...esaResults.map(r => ({
        title: r.name,
        type: 'esa',
        path: '',
        category: r.category || '',
        url: r.url || '',
        score: 0,
        similarity: 0,
      }))
    ];

    res.json({
      answer: answerWithWarning,
      sources,
      searchMode,
      vectorSearch: useVectorSearch,
      model: process.env.CHAT_MODEL || 'gpt-5-mini',
      stats: {
        localResults: localResults.length,
        esaResults: esaResults.length,
      },
      usage: {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        total_tokens: usage.total_tokens,
      },
    });
  } catch (error) {
    console.error('Error in /api/chat:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: error.message 
    });
  }
});

// POST /api/chat/stream - ストリーミングチャット（オプション）
app.post('/api/chat/stream', async (req, res) => {
  // ストリーミング実装は省略（必要に応じて後で実装）
  res.status(501).json({ error: 'Not implemented' });
});

// POST /api/vector/index - ベクトルDBインデックス化
app.post('/api/vector/index', async (req, res) => {
  try {
    const { forceReindex = false } = req.body;
    const vectorDB = await indexAllDocuments(forceReindex);
    
    res.json({
      success: true,
      documentCount: vectorDB.documents.length,
      lastUpdated: vectorDB.lastUpdated,
    });
  } catch (error) {
    console.error('Error in /api/vector/index:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: error.message 
    });
  }
});

// POST /api/vector/similar - 類似ドキュメント検索
app.post('/api/vector/similar', async (req, res) => {
  try {
    const { documentPath, topK = 5 } = req.body;

    if (!documentPath) {
      return res.status(400).json({ error: 'documentPath is required' });
    }

    const results = await findSimilarDocuments(documentPath, topK);

    res.json({
      results: results.map(r => ({
        id: r.id,
        title: r.title,
        category: r.category,
        similarity: r.similarity,
        score: r.score,
      })),
    });
  } catch (error) {
    console.error('Error in /api/vector/similar:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: error.message 
    });
  }
});

// GET /api/vector/stats - ベクトルDB統計
app.get('/api/vector/stats', (req, res) => {
  try {
    const vectorDB = loadVectorDB();

    res.json({
      documentCount: vectorDB.documents.length,
      lastUpdated: vectorDB.lastUpdated,
      model: vectorDB.model,
    });
  } catch (error) {
    console.error('Error in /api/vector/stats:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: error.message 
    });
  }
});

// GET /api/docs/stats - ドキュメント統計
app.get('/api/docs/stats', async (req, res) => {
  try {
    const stats = await getDocStats();
    res.json(stats);
  } catch (error) {
    console.error('Error in /api/docs/stats:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: error.message 
    });
  }
});

// GET /api/docs/:path(*) - 特定ドキュメント取得
app.get('/api/docs/:path(*)', async (req, res) => {
  try {
    const docPath = req.params.path;
    const document = await getLocalDocument(docPath);

    if (!document) {
      return res.status(404).json({ error: 'Document not found' });
    }

    res.json(document);
  } catch (error) {
    console.error('Error in /api/docs/:path:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: error.message 
    });
  }
});

// GET /api/health - ヘルスチェック
app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
});

// ===== バッチAPIエンドポイント =====

// バッチ設定を読み込む
async function loadConfig() {
  try {
    const configModule = await import(`file://${CONFIG_FILE}?update=${Date.now()}`);
    return configModule.batchConfigs || {};
  } catch (error) {
    try {
      const content = await readFile(CONFIG_FILE, 'utf-8');
      const match = content.match(/export const batchConfigs = ({[\s\S]*?});/);
      if (match) {
        const configStr = match[1];
        const cleaned = configStr.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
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
    
    // リクエストボディから値を取得
    const name = req.body.name;
    const categories = req.body.categories;
    const type = req.body.type;
    const url = req.body.url;
    const repository = req.body.repository; // Gitバッチ用
    const branch = req.body.branch; // Gitバッチ用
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
      branch: branch || '(なし)',
      urlType: typeof url,
      urlLength: url ? url.length : 0,
      categories: categories ? (Array.isArray(categories) ? `配列(${categories.length}件)` : '配列ではない') : 'なし'
    });
    
    if (!name) {
      return res.status(400).json({ error: 'バッチ名が必要です' });
    }

    const config = await loadConfig();
    
    // バッチタイプを判定
    const normalizedType = type ? String(type).trim() : '';
    console.log('バッチタイプ判定:', { 
      type, 
      typeValue: type,
      normalizedType: normalizedType,
      typeIsGit: normalizedType === 'git',
      url: url ? 'あり' : 'なし',
      repository: repository ? 'あり' : 'なし',
      repositoryValue: repository,
      urlValue: url,
      categories: categories ? (Array.isArray(categories) ? `配列(${categories.length}件)` : '配列ではない') : 'なし'
    });
    
    // Gitバッチの場合（typeが'git'を最優先でチェック）
    if (normalizedType === 'git') {
      console.log('✅ Gitバッチの条件分岐に入りました');
      const repoValue = repository;
      console.log('Gitバッチ処理 - repository値:', repoValue, 'typeof:', typeof repoValue);
      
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
    } else if (normalizedType === 'web') {
      // Web URLバッチの場合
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
    } else if (normalizedType === 'esa' || (categories && Array.isArray(categories) && categories.length > 0)) {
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
    
    console.log('バッチ実行リクエスト:', { batchName, batchType: typeof batch, isArray: Array.isArray(batch), batchTypeValue: batch?.type });
    
    // Gitバッチの場合
    if (typeof batch === 'object' && batch !== null && !Array.isArray(batch) && batch.type === 'git') {
      console.log('Gitバッチとして実行します');
      // download-batch.jsを実行（Gitバッチの処理はdownload-batch.jsで行う）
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
        
        // 出力先パスを抽出
        let outputPath = null;
        const patterns = [
          /出力先:\s*(docs[\/\\][^\n\r]+)/,
          /📁\s*出力先:\s*(docs[\/\\][^\n\r]+)/,
        ];
        
        for (const pattern of patterns) {
          const match = fullOutput.match(pattern);
          if (match) {
            outputPath = match[1].trim().replace(/\\/g, '/');
            break;
          }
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
      
      return; // Gitバッチの処理が完了したので、ここで終了
    }
    
    // Web URLバッチの場合
    if (typeof batch === 'object' && batch !== null && !Array.isArray(batch) && batch.type === 'web') {
      console.log('Web URLバッチとして実行します');
      // URLダウンロードAPIを直接呼び出す
      const { url, outputDir, maxDepth, delay } = batch;
      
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
      // 指定されていない場合は、バッチ名を使用
      const baseFolderName = outputDir && outputDir !== 'docs' 
        ? outputDir.replace(/^docs[\/\\]/, '').replace(/[\/\\].*$/, '') // docs/以降の最初のフォルダ名を取得
        : batchName;
      
      // フォルダ名を生成（日付時刻なし）
      const folderName = generateFolderName(baseFolderName);
      const finalOutputDir = path.join('docs', folderName);
      
      // 既存のフォルダがあればそれを使用（なければ新規作成）
      try {
        await fs.access(finalOutputDir);
        console.log('既存のフォルダを使用:', finalOutputDir);
      } catch (error) {
        // フォルダが存在しない場合は新規作成（download-web.jsが作成する）
        console.log('新しいフォルダを作成:', finalOutputDir);
      }
      
      const args = [
        'download-web.js',
        url,
        '--output-dir', finalOutputDir,
        '--max-depth', String(maxDepth || 3),
        '--delay', String(delay || 1000),
        '--concurrency', '5' // 並列ダウンロード数を5に設定
      ];
      
      console.log('download-web.jsを実行:', args);
      
      const child = spawn('node', args, {
        cwd: __dirname,
        shell: true
      });
      
      console.log('子プロセスを開始しました (PID:', child.pid, ')');

      let output = '';
      let errorOutput = '';

      child.stdout.on('data', (data) => {
        const text = data.toString();
        console.log('stdout:', text);
        output += text;
      });

      child.stderr.on('data', (data) => {
        const text = data.toString();
        console.error('stderr:', text);
        errorOutput += text;
      });

      // タイムアウト処理（30分）
      const timeout = setTimeout(() => {
        if (!res.headersSent) {
          console.error('タイムアウト: 30分経過しました');
          child.kill();
          res.status(500).json({ error: 'タイムアウト: 処理が30分を超えました' });
        }
      }, 30 * 60 * 1000);

      child.on('close', (code) => {
        clearTimeout(timeout);
        
        // 既にレスポンスが送信されている場合は何もしない
        if (res.headersSent) {
          console.log('レスポンスは既に送信済みです');
          return;
        }
        
        console.log('子プロセスが終了しました (終了コード:', code, ')');
        const fullOutput = output + errorOutput;
        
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
        
        if (!outputPath) {
          const lastSaveMatches = fullOutput.match(/保存しました:\s*([^\n\r]+)/g);
          if (lastSaveMatches && lastSaveMatches.length > 0) {
            const lastPath = lastSaveMatches[lastSaveMatches.length - 1].replace(/保存しました:\s*/, '');
            const pathMatch = lastPath.match(/(docs[\/\\][^\n\r]+)/);
            if (pathMatch) {
              outputPath = path.dirname(pathMatch[1]).replace(/\\/g, '/');
            }
          }
        }
        
        if (!outputPath) {
          outputPath = finalOutputDir;
        }
        
        console.log('レスポンスを返します:', { success: code === 0 || code === null, outputLength: fullOutput.length, outputPath });
        res.json({
          success: code === 0 || code === null, // nullも成功として扱う（Windowsの場合）
          exitCode: code,
          output: fullOutput,
          outputPath: outputPath
        });
      });

      child.on('error', (error) => {
        clearTimeout(timeout);
        console.error('子プロセスのエラー:', error);
        if (!res.headersSent) {
          res.status(500).json({ error: error.message });
        }
      });
      
      console.log('Web URLバッチの処理を開始しました');
      return; // Web URLバッチの処理が完了したので、ここで終了
    }

    // esaカテゴリバッチの場合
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
      
      // 出力先パスを抽出
      let outputPath = null;
      const patterns = [
        /出力先:\s*(docs[\/\\][^\n\r]+)/,
        /📁\s*出力先:\s*(docs[\/\\][^\n\r]+)/,
        /出力先:\s*(docs[\/\\][^\s\n\r]+)/
      ];
      
      for (const pattern of patterns) {
        const match = fullOutput.match(pattern);
        if (match) {
          outputPath = match[1].trim().replace(/\\/g, '/');
          break;
        }
      }
      
      if (!outputPath) {
        console.log('出力先パスの抽出に失敗しました。出力内容:', fullOutput.substring(0, 500));
      }
      
      res.json({
        success: code === 0 || code === null, // nullも成功として扱う（Windowsの場合）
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

    const finalOutputDir = outputDir || 'docs';
    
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
      const fullOutput = output + errorOutput;
      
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
      
      if (!outputPath) {
        const lastSaveMatches = fullOutput.match(/保存しました:\s*([^\n\r]+)/g);
        if (lastSaveMatches && lastSaveMatches.length > 0) {
          const lastPath = lastSaveMatches[lastSaveMatches.length - 1].replace(/保存しました:\s*/, '');
          const pathMatch = lastPath.match(/(docs[\/\\][^\n\r]+)/);
          if (pathMatch) {
            outputPath = path.dirname(pathMatch[1]).replace(/\\/g, '/');
          }
        }
      }
      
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
      res.status(500).json({ error: error.message });
    });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===== フォルダ管理APIエンドポイント =====

// GET /api/folders - フォルダ一覧を取得
app.get('/api/folders', async (req, res) => {
  try {
    // DOCS_DIRが存在するか確認
    try {
      await fs.access(DOCS_DIR);
    } catch (error) {
      // ディレクトリが存在しない場合は空配列を返す
      console.warn(`DOCS_DIR not found: ${DOCS_DIR}`);
      return res.json([]);
    }

    const folders = [];
    const entries = await fs.readdir(DOCS_DIR, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.isDirectory()) {
        const folderPath = path.join(DOCS_DIR, entry.name);
        const stats = await fs.stat(folderPath);
        
        // すべてのフォルダを対象（日付時刻形式の制限を削除）

        // フォルダ内のMarkdownファイル数をカウント（再帰的）
        let fileCount = 0;
        try {
          async function countMarkdownFiles(dir) {
            let count = 0;
            const entries = await fs.readdir(dir, { withFileTypes: true });
            for (const entry of entries) {
              const fullPath = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                count += await countMarkdownFiles(fullPath);
              } else if (entry.isFile() && entry.name.endsWith('.md')) {
                count++;
              }
            }
            return count;
          }
          fileCount = await countMarkdownFiles(folderPath);
        } catch (error) {
          console.error(`Error counting files in ${entry.name}:`, error);
          // エラーが発生しても続行（fileCountは0のまま）
        }

        // ベクトルDBからインデックス状態を確認
        const vectorDB = loadVectorDB();
        const folderPrefix = entry.name ? entry.name + '/' : '';
        const indexedDocs = (Array.isArray(vectorDB.documents) ? vectorDB.documents : []).filter(doc => {
          try {
            if (!doc || !doc.id || typeof doc.id !== 'string' || !folderPrefix) {
              return false;
            }
            return doc.id.startsWith(folderPrefix);
          } catch (error) {
            console.warn('ドキュメントフィルタリングエラー:', error, { doc, folderPrefix, entryName: entry.name });
            return false;
          }
        });
        const indexed = indexedDocs.length > 0;
        const indexedAt = indexedDocs.length > 0 
          ? indexedDocs[0].indexed_at 
          : null;

        // フォルダの作成日時を取得（日付時刻形式の場合は抽出、それ以外はファイルシステムの日時を使用）
        let createdAt = stats.birthtime || stats.mtime;
        const dateMatch = entry.name.match(/^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})_(.+)$/);
        if (dateMatch) {
          // 日付時刻形式のフォルダ名から日時を抽出
          const [, year, month, day, hour, minute, second] = dateMatch;
          createdAt = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}`);
        }

        folders.push({
          name: entry.name,
          path: `docs/${entry.name}`,
          createdAt: createdAt.toISOString(),
          fileCount,
          indexed,
          indexedAt,
          indexedCount: indexedDocs.length,
        });
      }
    }

    // 作成日時の降順でソート（新しいものから）
    folders.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    res.json(folders);
  } catch (error) {
    console.error('Error in /api/folders:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: error.message 
    });
  }
});

// POST /api/folders/:folderName/index - 指定フォルダをインデックス化
app.post('/api/folders/:folderName/index', async (req, res) => {
  try {
    const folderName = req.params.folderName;
    const { forceReindex = false } = req.body;

    if (!folderName) {
      return res.status(400).json({ error: 'フォルダ名が必要です' });
    }

    // folderNameだけを渡す（vector-search.js内でDOCS_DIRと結合される）
    const vectorDB = await indexDocumentsInFolder(folderName, forceReindex);
    
    // 安全にドキュメント数をカウント
    const documents = Array.isArray(vectorDB.documents) ? vectorDB.documents : [];
    const folderPrefix = folderName + '/';
    const documentCount = documents.filter(doc => {
      try {
        // doc、doc.id、folderNameのすべてが存在することを確認
        if (!doc || !doc.id || typeof doc.id !== 'string' || !folderName) {
          return false;
        }
        return doc.id.startsWith(folderPrefix);
      } catch (error) {
        console.warn('ドキュメントフィルタリングエラー:', error, { doc, folderName });
        return false;
      }
    }).length;
    
    res.json({
      success: true,
      folderName,
      documentCount,
      lastUpdated: vectorDB.lastUpdated,
      updatedCount: vectorDB.updatedCount || 0,
      skippedCount: vectorDB.skippedCount || 0,
    });
  } catch (error) {
    console.error('Error in /api/folders/:folderName/index:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: error.message 
    });
  }
});

// DELETE /api/folders/:folderName - 指定フォルダを削除
app.delete('/api/folders/:folderName', async (req, res) => {
  try {
    const folderName = req.params.folderName;
    const folderPath = path.join(__dirname, 'docs', folderName);

    // フォルダが存在するか確認
    try {
      const stats = await fs.stat(folderPath);
      if (!stats.isDirectory()) {
        return res.status(400).json({ error: 'Not a directory' });
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        return res.status(404).json({ error: 'Folder not found' });
      }
      throw error;
    }

    // ベクトルDBから該当エントリを削除
    const removedCount = removeFolderFromVectorDB(folderName);

    // 物理的なフォルダを削除
    await fs.rm(folderPath, { recursive: true, force: true });

    res.json({
      success: true,
      message: 'Folder deleted successfully',
      removedFromVectorDB: removedCount,
    });
  } catch (error) {
    console.error('Error in /api/folders/:folderName:', error);
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
});

// GET /api/folders/:folderName/documents - 指定フォルダ内のドキュメント情報を取得
app.get('/api/folders/:folderName/documents', async (req, res) => {
  try {
    const folderName = req.params.folderName;
    const vectorDB = loadVectorDB();
    const folderPrefix = folderName + '/';
    
    // フォルダ内のドキュメントを取得
    const documents = vectorDB.documents
      .filter(doc => doc && doc.id && typeof doc.id === 'string' && doc.id.startsWith(folderPrefix))
      .map(doc => ({
        id: doc.id,
        title: doc.title,
        category: doc.category || '',
        path: doc.id,
      }))
      .slice(0, 50); // 最大50件まで

    // カテゴリの一覧を取得
    const categories = [...new Set(documents.map(doc => doc.category).filter(c => c))];

    res.json({
      folderName,
      documents,
      categories,
      count: documents.length,
    });
  } catch (error) {
    console.error('Error in /api/folders/:folderName/documents:', error);
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
});

// ===== esa API拡張エンドポイント =====

// GET /api/esa/latest - 最新記事を取得
app.get('/api/esa/latest', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 10;
    const days = parseInt(req.query.days) || 7;
    
    const articles = await getLatestEsaArticles(limit, days);
    
    res.json({
      articles,
      count: articles.length,
      limit,
      days
    });
  } catch (error) {
    console.error('Error in /api/esa/latest:', error);
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
});

// GET /api/esa/categories - カテゴリ一覧を取得
app.get('/api/esa/categories', async (req, res) => {
  try {
    const categories = await getEsaCategories();
    
    res.json({
      categories,
      count: categories.length
    });
  } catch (error) {
    console.error('Error in /api/esa/categories:', error);
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
});

// GET /api/esa/posts/:post_number - 記事の詳細を取得
app.get('/api/esa/posts/:post_number', async (req, res) => {
  try {
    const postNumber = req.params.post_number;
    const article = await getEsaArticleDetail(postNumber);
    
    if (!article) {
      return res.status(404).json({
        error: 'Article not found'
      });
    }
    
    res.json({
      article
    });
  } catch (error) {
    console.error('Error in /api/esa/posts/:post_number:', error);
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
});

// GET /api/esa/posts/:post_number/comments - 記事のコメントを取得
app.get('/api/esa/posts/:post_number/comments', async (req, res) => {
  try {
    const postNumber = req.params.post_number;
    const comments = await getEsaArticleComments(postNumber);
    
    res.json({
      post_number: postNumber,
      comments,
      count: comments.length
    });
  } catch (error) {
    console.error('Error in /api/esa/posts/:post_number/comments:', error);
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
});

// ルートパスでchat.htmlを返す（チャットUI用）
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'chat.html'));
});

// バッチUIは /batch でアクセス可能
app.get('/batch', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

function isPortInUse(port, host) {
  return new Promise((resolve) => {
    const tester = net.createServer()
      .once('error', (err) => resolve(err.code === 'EADDRINUSE'))
      .once('listening', () => tester.close(() => resolve(false)))
      .listen(port, host);
  });
}

async function ensurePortAvailable(port) {
  for (const host of ['127.0.0.1', '::1']) {
    if (await isPortInUse(port, host)) {
      console.error(`❌ エラー: ポート ${port} は ${host} で既に使用されています。`);
      console.error('   別プロジェクト（例: project-effort-tracking-system の Vite）が起動している可能性があります。');
      console.error('   以下のいずれかの方法で解決してください:');
      console.error(`   1. 既存のプロセスを終了: netstat -ano | findstr :${port}`);
      console.error('   2. 別のポートを使用: 環境変数 CHAT_PORT を変更（例: CHAT_PORT=3002）');
      process.exit(1);
    }
  }
}

async function startServer() {
  await ensurePortAvailable(PORT);

  const server = app.listen({ port: PORT, host: '::', ipv6Only: false }, () => {
    const db = getDB();
    const countStmt = db.prepare('SELECT COUNT(*) as count FROM documents');
    const count = countStmt.get();
    const documentCount = count?.count || 0;

    const chatModel = process.env.CHAT_MODEL || 'gpt-5-mini';
    const summaryModel = process.env.SUMMARY_MODEL || 'gpt-5-nano';
    console.log(`🤖 Multi-Source Knowledge Base サーバー起動: http://localhost:${PORT}`);
    console.log(`📚 ベクトルDB: ${documentCount}件`);
    console.log(`🤖 チャットモデル: ${chatModel}`);
    console.log(`📝 要約モデル: ${summaryModel}`);
    console.log(`🔢 埋め込みモデル: text-embedding-3-small`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`❌ エラー: ポート ${PORT} は既に使用されています。`);
      console.error(`   1. 既存のプロセスを終了: netstat -ano | findstr :${PORT}`);
      console.error('   2. 別のポートを使用: 環境変数 CHAT_PORT を変更（例: CHAT_PORT=3002）');
      process.exit(1);
    } else {
      console.error('❌ サーバー起動エラー:', err);
      process.exit(1);
    }
  });
}

startServer();

