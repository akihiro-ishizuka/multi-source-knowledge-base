/**
 * frontmatter 読み書き共通モジュール
 *
 * 設計上の絶対条件（Issue #2 設計原則6「Markdown本文・改行コード・文字コードを不要に変更しない」）:
 *   1. 更新対象キー以外は 1 バイトも変えない（本文・既存キー行・行末・BOM）
 *   2. 改行コードは行単位で元のまま保持する
 *      （esa 由来は「frontmatter=LF・本文=CRLF」の混在、catiadoc/B32doc は全 CRLF）
 *   3. 解釈できない値（ブロック配列・ネスト）は読むだけで、絶対に書き換えない
 *
 * このためパースは YAML ライブラリを使わず行単位で行い、更新は該当行の差し替えと
 * 閉じ区切り直前への追記だけで実現する。
 *
 * 既知の制限（意図的）:
 *   - 行末コメント（`key: value # comment`）は値の一部として扱う。docs/ 配下に実例が無く、
 *     推測で切り落とすと情報を失うため。
 *   - 複数行スカラー（`|` / `>`）とブロック配列は blockKeys に記録し data には出さない。
 */

import crypto from 'crypto';

const BOM = '﻿';

/** 区切り行（`---` の後は空白のみ許容） */
const DELIMITER_RE = /^---[ \t]*$/;

/** クォート無しで書ける語（YAML の真偽値・数値・特殊値と衝突しないもの） */
const PLAIN_SAFE_RE = /^[A-Za-z_][A-Za-z0-9_./-]*$/;
const YAML_RESERVED = new Set([
  'true', 'false', 'yes', 'no', 'on', 'off', 'null', 'nil', '~',
  'True', 'False', 'Yes', 'No', 'On', 'Off', 'Null', 'NULL', 'TRUE', 'FALSE',
]);

/**
 * 文字列を行に分割し、各行の本体と行末（EOL）を保持する。
 * 末尾に EOL が無い行の eol は ''。
 */
function splitLines(text) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      const hasCr = i > start && text[i - 1] === '\r';
      lines.push({
        content: text.slice(start, hasCr ? i - 1 : i),
        eol: hasCr ? '\r\n' : '\n',
      });
      start = i + 1;
    }
  }
  if (start < text.length) {
    lines.push({ content: text.slice(start), eol: '' });
  }
  return lines;
}

function joinLines(lines) {
  let out = '';
  for (const line of lines) out += line.content + line.eol;
  return out;
}

/** スカラー値の文字列表現をデコードする（クォート・インライン配列・数値・真偽値） */
function decodeScalar(raw) {
  const value = raw.trim();
  if (value === '') return '';

  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    const inner = value.slice(1, -1);
    return value[0] === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner;
  }

  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim();
    if (inner === '') return [];
    return inner.split(',').map((item) => decodeScalar(item));
  }

  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+$/.test(value)) return Number(value);
  if (/^-?\d*\.\d+$/.test(value)) return Number(value);

  return value;
}

/**
 * 値を YAML スカラーへ直列化する。
 * 列挙値（esa / esa-sync / active …）は素で、それ以外の文字列はダブルクォートで出す。
 */
export function serializeScalar(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) {
    // 既存 download-article.js の出力（tags: ["a", "b"] / tags: []）に合わせて要素は常にクォート
    return '[' + value.map((v) => (typeof v === 'string' ? quote(v) : serializeScalar(v))).join(', ') + ']';
  }
  const str = String(value);
  if (PLAIN_SAFE_RE.test(str) && !YAML_RESERVED.has(str)) return str;
  return quote(str);
}

function quote(str) {
  return '"' + str.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/**
 * frontmatter を解析する。
 *
 * @returns {{
 *   hasFrontmatter: boolean,
 *   bom: string,
 *   eol: string,              // frontmatter ブロックで支配的な EOL（追記時に使う）
 *   data: Object,             // 単一行スカラーのキーだけ
 *   keys: string[],           // frontmatter 内のキー出現順（ブロックキーも含む）
 *   blockKeys: Set<string>,   // ブロック値のため書き換え禁止のキー
 *   body: string,             // frontmatter を除いた本文（BOM を含まない）
 *   raw: string,              // 入力そのもの
 * }}
 */
export function parseFrontmatter(text) {
  const source = typeof text === 'string' ? text : '';
  const bom = source.startsWith(BOM) ? BOM : '';
  const rest = bom ? source.slice(BOM.length) : source;

  const empty = {
    hasFrontmatter: false,
    bom,
    eol: detectEol(rest),
    data: {},
    keys: [],
    blockKeys: new Set(),
    body: rest,
    raw: source,
  };

  const lines = splitLines(rest);
  if (lines.length === 0 || !DELIMITER_RE.test(lines[0].content) || lines[0].eol === '') {
    return empty;
  }

  let closeIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (DELIMITER_RE.test(lines[i].content)) {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex === -1) return empty; // 閉じ区切りが無ければ frontmatter とみなさない

  const blockLines = lines.slice(1, closeIndex);
  const data = {};
  const keys = [];
  const blockKeys = new Set();
  let lastKey = null;

  for (const line of blockLines) {
    const content = line.content;
    if (content.trim() === '') continue;

    if (/^\s/.test(content) || content.trimStart().startsWith('- ')) {
      // 継続行 → 直前のキーはブロック値
      if (lastKey) {
        blockKeys.add(lastKey);
        delete data[lastKey];
      }
      continue;
    }
    if (content.trimStart().startsWith('#')) continue; // コメント行

    const colon = content.indexOf(':');
    if (colon === -1) continue;

    const key = content.slice(0, colon).trim();
    if (!key) continue;
    const rawValue = content.slice(colon + 1);

    if (!keys.includes(key)) keys.push(key);
    lastKey = key;

    if (rawValue.trim() === '') {
      // 値が空 → 次行がブロックの可能性。確定するまでは空文字として扱い、
      // 継続行を見つけた時点で blockKeys へ移す。
      data[key] = '';
    } else if (/^[|>]/.test(rawValue.trim())) {
      blockKeys.add(key); // 複数行スカラー
    } else {
      data[key] = decodeScalar(rawValue);
    }
  }

  for (const key of blockKeys) delete data[key];

  const eol = dominantEol(blockLines, lines[0].eol);
  const bodyStart = lines.slice(0, closeIndex + 1).reduce((n, l) => n + l.content.length + l.eol.length, 0);

  return {
    hasFrontmatter: true,
    bom,
    eol,
    data,
    keys,
    blockKeys,
    body: rest.slice(bodyStart),
    raw: source,
  };
}

function detectEol(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/\n/g) || []).length - crlf;
  return crlf > lf ? '\r\n' : '\n';
}

function dominantEol(lines, fallback) {
  let crlf = 0;
  let lf = 0;
  for (const line of lines) {
    if (line.eol === '\r\n') crlf++;
    else if (line.eol === '\n') lf++;
  }
  if (crlf === 0 && lf === 0) return fallback || '\n';
  return crlf > lf ? '\r\n' : '\n';
}

/** 値が等価か（配列は要素ごとに比較） */
function sameValue(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  }
  return a === b;
}

/**
 * frontmatter のキーを設定する。値が既存と同じキーは行に触れない。
 *
 * @param {string} text
 * @param {Object} updates  値が undefined のキーは無視する
 * @returns {{
 *   text: string, changed: boolean, created: boolean,
 *   added: string[], updated: string[],
 *   skipped: Array<{key: string, reason: string}>,
 * }}
 */
export function setFrontmatterValues(text, updates) {
  const source = typeof text === 'string' ? text : '';
  const entries = Object.entries(updates || {}).filter(([, v]) => v !== undefined);

  const added = [];
  const updated = [];
  const skipped = [];

  if (entries.length === 0) {
    return { text: source, changed: false, created: false, added, updated, skipped };
  }

  const parsed = parseFrontmatter(source);
  const bom = parsed.bom;
  const rest = bom ? source.slice(BOM.length) : source;

  // --- frontmatter が無い場合は新規作成 ---
  if (!parsed.hasFrontmatter) {
    const eol = parsed.eol;
    let block = '---' + eol;
    for (const [key, value] of entries) {
      block += `${key}: ${serializeScalar(value)}${eol}`;
      added.push(key);
    }
    // 閉じ区切りの後に空行を入れない: 本文を 1 バイトも変えないため
    // （受入条件「apply前後で本文ハッシュが一致する」を frontmatter 新規作成時にも満たす）
    block += '---' + eol;
    return {
      text: bom + block + rest,
      changed: true,
      created: true,
      added,
      updated,
      skipped,
    };
  }

  // --- 既存 frontmatter を行単位で更新 ---
  const lines = splitLines(rest);
  let closeIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (DELIMITER_RE.test(lines[i].content)) {
      closeIndex = i;
      break;
    }
  }

  const pending = [];
  for (const [key, value] of entries) {
    if (parsed.blockKeys.has(key)) {
      skipped.push({ key, reason: 'block-value' });
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(parsed.data, key)) {
      if (sameValue(parsed.data[key], value)) continue; // 同値 → 行に触れない
      const lineIndex = findKeyLine(lines, 1, closeIndex, key);
      if (lineIndex === -1) {
        skipped.push({ key, reason: 'line-not-found' });
        continue;
      }
      lines[lineIndex] = {
        content: `${key}: ${serializeScalar(value)}`,
        eol: lines[lineIndex].eol,
      };
      updated.push(key);
      continue;
    }
    pending.push([key, value]);
  }

  if (pending.length > 0) {
    const eol = parsed.eol;
    const insert = pending.map(([key, value]) => ({
      content: `${key}: ${serializeScalar(value)}`,
      eol,
    }));
    lines.splice(closeIndex, 0, ...insert);
    for (const [key] of pending) added.push(key);
  }

  const changed = added.length > 0 || updated.length > 0;
  return {
    text: changed ? bom + joinLines(lines) : source,
    changed,
    created: false,
    added,
    updated,
    skipped,
  };
}

function findKeyLine(lines, from, to, key) {
  for (let i = from; i < to; i++) {
    const content = lines[i].content;
    if (/^\s/.test(content)) continue;
    const colon = content.indexOf(':');
    if (colon === -1) continue;
    if (content.slice(0, colon).trim() === key) return i;
  }
  return -1;
}

/** frontmatter を除いた本文を返す */
export function bodyOf(text) {
  return parseFrontmatter(text).body;
}

/** 本文の SHA-256（frontmatter の変更に影響されない。backfill の非破壊検証に使う） */
export function hashBody(text) {
  return sha256(bodyOf(text));
}

/** 文字列全体の SHA-256 */
export function sha256(text) {
  return crypto.createHash('sha256').update(text ?? '', 'utf8').digest('hex');
}
