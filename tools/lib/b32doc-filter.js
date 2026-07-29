/**
 * B32doc の索引対象判定
 *
 * tools/knowledge-curator/filters.py の移植。
 * Stage 4 で「既存 JSONL 索引」と「FTS5」を比較するとき、
 * 対象の絞り込みが違うと索引方式の比較にならないため、同じ規則を使う。
 *
 * 元の判定と食い違いが出たら filters.py 側を正とすること。
 */

import fs from 'fs';
import path from 'path';

import { parseFrontmatter } from './frontmatter.js';

/** パスに含まれていたら除外するセグメント（アイコン・画像・サンプル・ナビゲーション） */
export const EXCLUDED_PATH_SEGMENTS = ['/icons_C2/', '/images/', '/samples/', '/control/', '/navigation/'];

/** ファイル名で除外する部分一致（目次・ランディングページ） */
export const NOISE_FILENAME_SUBSTR = ['toc.htm', 'default.htm'];

export const INDEXABLE_CATEGORIES = new Set(['html']);
export const INDEXABLE_LANGUAGES = new Set(['ja', 'mixed']);
export const EMPTY_CONTENT_MARKER = '(抽出されたコンテンツなし)';
export const MIN_CONTENT_CHARS = 200;

/** 本文を区切る固定セクション見出し（build_index.py の SECTION_HEADERS と同一） */
export const SECTION_HEADERS = new Set([
  '## Summary Keys',
  '## Extracted Content',
  '## Structured Data',
  '## Links',
]);

/**
 * 本文から `## Extracted Content` セクションを取り出す。
 *
 * B32doc の Markdown は `## Summary Keys` / `## Extracted Content` などの
 * セクションで構成されている。長さ判定は原本から抽出した本文にのみ掛ける
 * （build_index.py が `sections["## Extracted Content"]` を渡しているのに合わせる）。
 */
/**
 * 本文を行に分ける。
 *
 * B32doc は全て CRLF。JavaScript の正規表現では `.` が `\r` にマッチせず
 * （`\r` は行終端子）、行末に `\r` が残ったままだと `$` を含むパターンが
 * 一致しない。行に分ける時点で落としておく。
 */
function toLines(body) {
  return String(body || '')
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

export function extractedContent(body) {
  const lines = toLines(body);
  const start = lines.findIndex((line) => line.trim() === '## Extracted Content');
  if (start === -1) return '';

  // 区切りは固定セクション見出しのみ。抽出本文の中の ## 見出しでは切らない
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => SECTION_HEADERS.has(line.trim()));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n').replace(/^\n+|\n+$/g, '');
}

/**
 * `## Summary Keys` からタイトルと概要を取り出す。
 *
 * B32doc の frontmatter には title が無い（source_name などのみ）。
 * 実際のタイトルは Summary Keys セクションに書かれている。
 * これを拾わないと索引のタイトル欄がファイル名になり、
 * タイトル一致のブーストも検索も機能しない。
 */
export function extractSummaryKeys(body) {
  const lines = toLines(body);
  const start = lines.findIndex((line) => line.trim() === '## Summary Keys');
  if (start === -1) return { title: null, summary: null };

  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => SECTION_HEADERS.has(line.trim()));
  const section = end === -1 ? rest : rest.slice(0, end);

  let title = null;
  let summary = null;
  for (const line of section) {
    const titleMatch = line.match(/^\s*-\s*タイトル:\s*(.*)$/);
    if (titleMatch) {
      title = titleMatch[1].trim() || null;
      continue;
    }
    const summaryMatch = line.match(/^\s*-\s*概要:\s*(.*)$/);
    if (summaryMatch) summary = summaryMatch[1].trim() || null;
  }
  return { title, summary };
}

/**
 * 索引対象かを判定する。
 * @returns {{indexable: boolean, reason: string|null}}
 */
export function decideIndexable({ relPosix, sourceName, category, language, body }) {
  for (const segment of EXCLUDED_PATH_SEGMENTS) {
    if (relPosix.includes(segment)) return { indexable: false, reason: 'path_excluded' };
  }

  const name = String(sourceName || path.basename(relPosix)).toLowerCase();
  for (const substr of NOISE_FILENAME_SUBSTR) {
    if (name.includes(substr)) return { indexable: false, reason: 'toc_or_default' };
  }

  if (!INDEXABLE_CATEGORIES.has(String(category))) {
    return { indexable: false, reason: 'not_html_category' };
  }
  if (!INDEXABLE_LANGUAGES.has(String(language))) {
    return { indexable: false, reason: 'language_excluded' };
  }

  const extracted = extractedContent(body).trim();
  if (!extracted || extracted === EMPTY_CONTENT_MARKER) {
    return { indexable: false, reason: 'empty_content' };
  }
  if (extracted.length < MIN_CONTENT_CHARS) {
    return { indexable: false, reason: 'too_short' };
  }

  return { indexable: true, reason: null };
}

/**
 * B32doc を走査して索引対象を選ぶ。
 * @param {string} root  B32doc のルート（docs/knowledge/B32doc など）
 * @returns {{targets: Array, scanned: number, excluded: Object}}
 */
export function selectB32docTargets(root, { docsDir, limit } = {}) {
  const targets = [];
  const excluded = {};
  let scanned = 0;

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (Number.isFinite(limit) && limit > 0 && targets.length >= limit) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.toLowerCase().endsWith('.md')) continue;

      scanned++;
      let content;
      try {
        content = fs.readFileSync(full, 'utf8');
      } catch {
        excluded.read_error = (excluded.read_error || 0) + 1;
        continue;
      }

      const { data, body } = parseFrontmatter(content);
      const relPosix = path.relative(docsDir, full).split(path.sep).join('/');
      const decision = decideIndexable({
        relPosix: '/' + relPosix,
        sourceName: data.source_name,
        category: data.category,
        language: data.language,
        body,
      });

      if (!decision.indexable) {
        excluded[decision.reason] = (excluded[decision.reason] || 0) + 1;
        continue;
      }

      // タイトルは Summary Keys から取る（frontmatter には無い）
      const { title: summaryTitle } = extractSummaryKeys(body);

      targets.push({
        path: relPosix,
        title: summaryTitle || (typeof data.title === 'string' ? data.title : path.basename(full, '.md')),
        source: 'manual',
        document_type: 'reference',
        status: 'active',
        post_number: null,
        url: null,
        category: typeof data.category === 'string' ? data.category : null,
        content,
      });
    }
  };

  walk(root);
  return { targets, scanned, excluded };
}
