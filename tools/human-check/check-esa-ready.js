#!/usr/bin/env node

/**
 * check-esa-ready.js
 * 
 * esa.ioに投稿する前に、Markdownファイルをチェックするツール
 * 
 * 重要ルール:
 * - exit code は常に 0（警告のみ、止めない）
 * - ERROR/WARN/INFO を出力
 * - 1ファイルにつき上位N件まで（ERROR 20, WARN 50, INFO 50）
 */

import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '../..');

// 語彙リスト
const ERROR_WORDS = [
  'クソ', 'くそ', 'クソコード', 'クソ仕様',
  '無能', 'バカ', 'アホ', '馬鹿', '阿呆',
  '終わってる', '終わってる', '終わり',
  '死ね', '消えろ', '殺す',
  '使えない', '使えねー',
  'ダメ', 'だめ', '駄目'
];

const WARN_WORDS = [
  '最悪', 'さいあく',
  'イライラ', 'いらいら',
  'ムカつく', 'むかつく', 'ムカムカ',
  '怒り', '怒る', '怒った',
  '絶望', '絶望的',
  '諦め', '諦める', '諦めた',
  'しんどい', 'だるい', '疲れた', '疲れる',
  '面倒', 'めんどくさい', '面倒くさい',
  '嫌', '嫌い', '嫌だ',
  'うざい', 'ウザい',
  'やばい', 'ヤバい',
  'キレる', 'キレそう',
  'ストレス', 'ストレス溜まる'
];

const BLAME_PATTERNS = [
  /のせいで/,
  /のせい/,
  /が悪い/,
  /がダメ/,
  /が使えない/,
  /が原因/,
  /の責任/,
  /のミス/,
  /の失敗/
];

// 機密情報パターン
const SECRET_PATTERNS = [
  /sk-[a-zA-Z0-9]{20,}/,  // OpenAI API key
  /ESA_ACCESS_TOKEN\s*=\s*[^\s]+/i,
  /OPENAI_API_KEY\s*=\s*[^\s]+/i,
  /Bearer\s+[a-zA-Z0-9\-_\.]+/i,
  /Authorization:\s*[^\s]+/i,
  /Cookie:\s*[^\s]+/i
];

// ローカル情報パターン
const LOCAL_INFO_PATTERNS = [
  /AWS\d+/,
  /\b\d{1,3}(\.\d{1,3}){3}\b/,  // IP address
  /C:\\Users\\[^\s]+/i,
  /\/Users\/[^\s]+/i
];

// 因果接続語
const CAUSAL_WORDS = [
  'なぜ', '理由', '背景', '経緯', 'つまり', '要するに',
  '一方で', 'しかし', 'ところが', 'だが', 'でも',
  'なぜなら', 'というのも', 'というのは'
];

// 結論系の語
const CONCLUSION_WORDS = [
  '結論', '対応', '方針', '決定', 'やること', 'やらないこと',
  '対応策', '対策', '解決', '対応方法'
];

// 人が見る前提のキーワード
const HUMAN_IN_LOOP_KEYWORDS = [
  '人が見る', '目視', '確認', 'チェック', '見て', '見る'
];

// 人が見る前提の必要な要素
const HUMAN_IN_LOOP_REQUIRED = [
  '見るもの', '判定', '基準', 'OK', 'NG', '観点',
  'チェック項目', '表示', 'UI', '項目', '判断', '確認項目'
];

// 出力制限
const MAX_ERRORS = 20;
const MAX_WARNINGS = 50;
const MAX_INFO = 50;

// 除外パターン
const EXCLUDE_PATTERNS = [
  /README\.md$/i,
  /node_modules/,
  /\.git/
];

/**
 * ファイルが除外対象かチェック
 */
function shouldExclude(filePath) {
  return EXCLUDE_PATTERNS.some(pattern => pattern.test(filePath));
}

/**
 * Markdownファイルを再帰的に取得
 */
function getAllMarkdownFiles(dir, fileList = []) {
  const files = readdirSync(dir);
  
  for (const file of files) {
    const filePath = join(dir, file);
    const stat = statSync(filePath);
    
    if (stat.isDirectory()) {
      getAllMarkdownFiles(filePath, fileList);
    } else if (file.endsWith('.md')) {
      if (!shouldExclude(filePath)) {
        fileList.push(filePath);
      }
    }
  }
  
  return fileList;
}

/**
 * フロントマターを解析
 */
function parseFrontmatter(content) {
  const frontmatterRegex = /^---\s*\n([\s\S]*?)\n---\s*\n/;
  const match = content.match(frontmatterRegex);
  
  if (match) {
    const frontmatter = {};
    const lines = match[1].split('\n');
    for (const line of lines) {
      const colonIndex = line.indexOf(':');
      if (colonIndex > 0) {
        const key = line.substring(0, colonIndex).trim();
        const value = line.substring(colonIndex + 1).trim();
        frontmatter[key] = value;
      }
    }
    return { frontmatter, body: content.substring(match[0].length) };
  }
  
  return { frontmatter: {}, body: content };
}

/**
 * チェック結果を格納するクラス
 */
class CheckResults {
  constructor() {
    this.errors = [];
    this.warnings = [];
    this.infos = [];
  }
  
  addError(category, line, message) {
    if (this.errors.length < MAX_ERRORS) {
      this.errors.push({ category, line, message });
    }
  }
  
  addWarning(category, line, message) {
    if (this.warnings.length < MAX_WARNINGS) {
      this.warnings.push({ category, line, message });
    }
  }
  
  addInfo(category, line, message) {
    if (this.infos.length < MAX_INFO) {
      this.infos.push({ category, line, message });
    }
  }
  
  hasIssues() {
    return this.errors.length > 0 || this.warnings.length > 0 || this.infos.length > 0;
  }
}

/**
 * 1. 機密・漏洩リスクチェック
 */
function checkSecrets(content, lines, results) {
  // ERROR: キーっぽいパターン
  SECRET_PATTERNS.forEach((pattern, index) => {
    lines.forEach((line, lineNum) => {
      if (pattern.test(line)) {
        results.addError('secret', lineNum + 1, `looks like API key or token: "${line.trim().substring(0, 50)}"`);
      }
    });
  });
  
  // WARN: ローカル情報
  lines.forEach((line, lineNum) => {
    if (LOCAL_INFO_PATTERNS.some(pattern => pattern.test(line))) {
      results.addWarning('local-info', lineNum + 1, `contains local path/IP/identifier: "${line.trim().substring(0, 50)}"`);
    }
  });
}

/**
 * 2. 未整理・感情混入チェック
 */
function checkEmotion(content, lines, results) {
  // ERROR: 罵倒・攻撃語
  lines.forEach((line, lineNum) => {
    ERROR_WORDS.forEach(word => {
      if (line.includes(word)) {
        results.addError('tone', lineNum + 1, `contains offensive word "${word}"`);
      }
    });
  });
  
  // WARN: 強い感情語
  lines.forEach((line, lineNum) => {
    WARN_WORDS.forEach(word => {
      if (line.includes(word)) {
        results.addWarning('emotion', lineNum + 1, `contains strong emotion word "${word}"`);
      }
    });
  });
  
  // WARN: 責任追及
  lines.forEach((line, lineNum) => {
    BLAME_PATTERNS.forEach(pattern => {
      if (pattern.test(line)) {
        results.addWarning('tone', lineNum + 1, `blame phrasing: "${line.trim().substring(0, 50)}"`);
      }
    });
  });
}

/**
 * 3. 文書としての最低限チェック
 */
function checkDocumentStructure(content, lines, results) {
  const hasH1 = /^#\s+/.test(content);
  const h2Count = (content.match(/^##\s+/gm) || []).length;
  const listCount = (content.match(/^[\s]*[-*]\s+/gm) || []).length + (content.match(/^[\s]*\d+\.\s+/gm) || []).length;
  
  if (!hasH1) {
    results.addWarning('structure', 1, 'no H1 title found');
  }
  
  if (h2Count === 0) {
    results.addWarning('structure', 1, 'no H2 sections found (too few headings)');
  }
  
  if (listCount === 0) {
    results.addWarning('structure', 1, 'no list items found');
  }
  
  // INFO: 長い段落
  const paragraphs = content.split(/\n\n+/);
  paragraphs.forEach((para, index) => {
    if (para.length > 800 && !para.startsWith('#')) {
      const lineNum = content.substring(0, content.indexOf(para)).split('\n').length;
      results.addInfo('structure', lineNum, `paragraph too long (${para.length} chars)`);
    }
  });
  
  // INFO: 極端に長い行
  lines.forEach((line, lineNum) => {
    if (line.length > 2000) {
      results.addInfo('structure', lineNum + 1, `line too long (${line.length} chars) - possible copy-paste accident`);
    }
  });
}

/**
 * 4. Why過多チェック
 */
function checkWhyOveruse(content, lines, results) {
  const causalCount = CAUSAL_WORDS.reduce((count, word) => {
    return count + (content.match(new RegExp(word, 'g')) || []).length;
  }, 0);
  
  const conclusionCount = CONCLUSION_WORDS.reduce((count, word) => {
    return count + (content.match(new RegExp(word, 'g')) || []).length;
  }, 0);
  
  if (causalCount > 15) {
    results.addWarning('why-overuse', 1, `too many causal connections (${causalCount} occurrences) - consider moving to Obsidian`);
  }
  
  if (conclusionCount === 0 && causalCount > 5) {
    results.addWarning('why-overuse', 1, 'has background/context but no conclusion section');
  }
  
  // INFO: 一人称が多い
  const firstPersonCount = (content.match(/\b(私|自分|俺|僕)\b/g) || []).length;
  if (firstPersonCount > 5) {
    results.addInfo('tone', 1, `many first-person references (${firstPersonCount}) - consider if this should be official document`);
  }
}

/**
 * 5. 人が見る前提の書き方チェック
 */
function checkHumanInLoop(content, lines, results) {
  lines.forEach((line, lineNum) => {
    if (HUMAN_IN_LOOP_KEYWORDS.some(keyword => line.includes(keyword))) {
      // ±20行以内をチェック
      const startLine = Math.max(0, lineNum - 20);
      const endLine = Math.min(lines.length, lineNum + 21);
      const context = lines.slice(startLine, endLine).join('\n');
      
      const hasRequired = HUMAN_IN_LOOP_REQUIRED.some(keyword => context.includes(keyword));
      
      if (!hasRequired) {
        results.addWarning('hil', lineNum + 1, `"人が見る" without criteria nearby - add: what to check, criteria, where to record`);
      }
    }
  });
}

/**
 * 6. 参照の整合チェック
 */
function checkReferences(content, lines, results) {
  // WARN: コード参照があるのにパスが曖昧
  const codeRefPattern = /(src\/|main_window\.py|\.py|\.js|\.ts)/;
  const hasFileRef = /File:\s*[^\s]+/.test(content);
  
  if (codeRefPattern.test(content) && !hasFileRef) {
    results.addWarning('reference', 1, 'code references found but no explicit file paths');
  }
  
  // WARN: 仕様に「リンク」と書いてあるのにURLが無い
  if (/リンク|link/i.test(content) && !/https?:\/\//.test(content)) {
    results.addWarning('reference', 1, 'mentions "link" but no URL found');
  }
  
  // INFO: esa記事番号があるのにURLが無い
  if (/esa\s*#\d+/i.test(content) && !/https?:\/\/[^\s]*esa/i.test(content)) {
    results.addInfo('reference', 1, 'esa article number found but no URL');
  }
}

/**
 * ファイルをチェック
 */
function checkFile(filePath) {
  const results = new CheckResults();
  
  try {
    const content = readFileSync(filePath, 'utf-8');
    const { frontmatter, body } = parseFrontmatter(content);
    const lines = body.split('\n');
    
    // 各チェックを実行
    checkSecrets(body, lines, results);
    checkEmotion(body, lines, results);
    checkDocumentStructure(body, lines, results);
    checkWhyOveruse(body, lines, results);
    checkHumanInLoop(body, lines, results);
    checkReferences(body, lines, results);
    
    return results;
  } catch (error) {
    console.error(`Error reading ${filePath}: ${error.message}`);
    return null;
  }
}

/**
 * 結果を出力
 */
function printResults(filePath, results, severityFilter = null) {
  if (!results || !results.hasIssues()) {
    return;
  }
  
  const relPath = relative(PROJECT_ROOT, filePath);
  let hasOutput = false;
  
  // ERROR
  if (!severityFilter || severityFilter === 'ERROR') {
    results.errors.forEach(({ category, line, message }) => {
      console.log(`  ERROR ${category} line ${line}: ${message}`);
      hasOutput = true;
    });
  }
  
  // WARN
  if (!severityFilter || severityFilter === 'WARN' || severityFilter === 'ERROR') {
    results.warnings.forEach(({ category, line, message }) => {
      console.log(`  WARN  ${category} line ${line}: ${message}`);
      hasOutput = true;
    });
  }
  
  // INFO
  if (!severityFilter || severityFilter === 'INFO') {
    results.infos.forEach(({ category, line, message }) => {
      console.log(`  INFO  ${category} line ${line}: ${message}`);
      hasOutput = true;
    });
  }
  
  if (hasOutput) {
    console.log(relPath);
  }
}

/**
 * メイン処理
 */
function main() {
  const args = process.argv.slice(2);
  
  let targetPath = join(PROJECT_ROOT, 'docs');
  let severityFilter = null;
  let jsonOutput = false;
  
  // 引数解析
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--path' && args[i + 1]) {
      targetPath = join(PROJECT_ROOT, args[i + 1]);
      i++;
    } else if (args[i] === '--severity' && args[i + 1]) {
      severityFilter = args[i + 1].toUpperCase();
      i++;
    } else if (args[i] === '--json') {
      jsonOutput = true;
    }
  }
  
  // ファイル取得
  let files = [];
  try {
    const stat = statSync(targetPath);
    if (stat.isFile()) {
      files = [targetPath];
    } else {
      files = getAllMarkdownFiles(targetPath);
    }
  } catch (error) {
    console.error(`Error accessing path: ${error.message}`);
    process.exit(0); // exit code 0
  }
  
  // チェック実行
  const allResults = {};
  for (const file of files) {
    const results = checkFile(file);
    if (results) {
      allResults[file] = results;
    }
  }
  
  // 出力
  if (jsonOutput) {
    const json = {};
    for (const [file, results] of Object.entries(allResults)) {
      if (results.hasIssues()) {
        json[relative(PROJECT_ROOT, file)] = {
          errors: results.errors,
          warnings: results.warnings,
          infos: results.infos
        };
      }
    }
    console.log(JSON.stringify(json, null, 2));
  } else {
    for (const [file, results] of Object.entries(allResults)) {
      printResults(file, results, severityFilter);
    }
  }
  
  // 常に exit code 0
  process.exit(0);
}

main();
