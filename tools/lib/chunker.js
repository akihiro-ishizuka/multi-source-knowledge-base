/**
 * Markdown チャンカー
 *
 * Issue #2 Stage 3。検索結果に「出典・行番号」を添えるため、
 * チャンクは必ず元ファイルの行範囲（start_line / end_line）を持つ。
 *
 * 方針:
 *   - 見出し構造で切る。heading_path で文書内の位置が分かるようにする
 *   - 表とコードブロックは途中で切らない（切ると意味を失うため）
 *   - サイズは目安であって上限ではない。分割不能な塊（巨大な表など）は
 *     超過してでも 1 チャンクに保つ
 *   - 行番号は frontmatter を含むファイル全体での 1 始まり
 */

import crypto from 'crypto';

/** 既定値。実測で変えられるよう固定しない（Issue #2 Stage 3） */
export const DEFAULT_CHUNK_OPTIONS = {
  maxTokens: 800,
  // 埋め込みモデルの入力上限を超えないための強制分割しきい値
  hardMaxTokens: 4000,
  // 見出し直下が短すぎる場合に次の見出しと結合する下限
  minTokens: 40,
};

/**
 * トークン数を推定する。
 *
 * 正確なトークナイザは埋め込みモデル依存なので、ここでは
 * 「日本語＝ほぼ1文字1トークン」「英数字＝約4文字1トークン」の近似で足りる。
 * チャンク分割の目安にしか使わない。
 */
export function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    // CJK統合漢字・ひらがな・カタカナ・全角記号
    if (
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk + other / 4);
}

/** frontmatter を除いた本文と、その開始行（1始まり）を返す */
function splitFrontmatter(lines) {
  if (lines.length === 0 || !/^---[ \t]*$/.test(lines[0])) {
    return { bodyStartLine: 1, bodyLines: lines };
  }
  for (let i = 1; i < lines.length; i++) {
    if (/^---[ \t]*$/.test(lines[i])) {
      return { bodyStartLine: i + 2, bodyLines: lines.slice(i + 1) };
    }
  }
  return { bodyStartLine: 1, bodyLines: lines };
}

/**
 * 本文を「見出しで始まる節」に分ける。
 * コードブロック内の # は見出しとして扱わない。
 */
function splitIntoSections(bodyLines, bodyStartLine) {
  const sections = [];
  let current = { headings: [], lines: [], startLine: bodyStartLine };
  const headingStack = [];
  let inFence = false;
  let fenceMarker = null;

  const pushCurrent = () => {
    if (current.lines.length > 0 || current.headings.length > 0) sections.push(current);
  };

  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i];
    const lineNumber = bodyStartLine + i;

    // コードフェンスの開閉を追う
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceMarker = fence[1][0];
      } else if (fence[1][0] === fenceMarker) {
        inFence = false;
        fenceMarker = null;
      }
    }

    const heading = inFence ? null : line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      pushCurrent();
      const level = heading[1].length;
      const title = heading[2].trim();

      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, title });

      current = {
        headings: headingStack.map((h) => h.title),
        lines: [line],
        startLine: lineNumber,
      };
      continue;
    }

    current.lines.push(line);
  }
  pushCurrent();

  return sections.filter((s) => s.lines.join('').trim() !== '');
}

/**
 * 節が maxTokens を超える場合に、意味の塊を壊さない位置で分割する。
 * 分割候補は「空行の直後」で、表とコードブロックの内側は候補にしない。
 */
function splitSection(section, maxTokens) {
  const { lines, startLine } = section;

  if (estimateTokens(lines.join('\n')) <= maxTokens) {
    return [{ lines, startLine }];
  }

  // 分割してよい行（0始まりの index）を集める
  const breakable = new Set();
  let inFence = false;
  let fenceMarker = null;

  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i].match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceMarker = fence[1][0];
      } else if (fence[1][0] === fenceMarker) {
        inFence = false;
        fenceMarker = null;
      }
      continue;
    }
    if (inFence) continue;

    // 空行の次の行を分割候補にする
    if (i > 0 && lines[i - 1].trim() === '' && lines[i].trim() !== '') {
      // 表の途中（前後が表行）は候補にしない
      if (!isTableRow(lines[i])) breakable.add(i);
    }
  }

  const parts = [];
  let partStart = 0;

  for (let i = 1; i < lines.length; i++) {
    if (!breakable.has(i)) continue;
    const candidate = lines.slice(partStart, i);
    if (estimateTokens(candidate.join('\n')) >= maxTokens) {
      parts.push({ lines: candidate, startLine: startLine + partStart });
      partStart = i;
    }
  }
  parts.push({ lines: lines.slice(partStart), startLine: startLine + partStart });

  return parts.filter((p) => p.lines.join('').trim() !== '');
}

/**
 * 意味の塊を保っても収まらないチャンクを、行単位で強制的に切る。
 *
 * 巨大な表やログの貼り付けは分割候補が存在しないため、そのままだと
 * 埋め込みモデルの入力上限（text-embedding-3-small は 8191 トークン）を超える。
 * 検索できないチャンクを作らないための最後の手段。
 */
function enforceHardLimit(part, hardMaxTokens) {
  if (estimateTokens(part.lines.join('\n')) <= hardMaxTokens) return [part];

  const result = [];
  let buffer = [];
  let bufferStart = part.startLine;

  for (let i = 0; i < part.lines.length; i++) {
    buffer.push(part.lines[i]);
    if (estimateTokens(buffer.join('\n')) >= hardMaxTokens) {
      result.push({ lines: buffer, startLine: bufferStart, truncatedBlock: true });
      bufferStart = part.startLine + i + 1;
      buffer = [];
    }
  }
  if (buffer.length > 0) result.push({ lines: buffer, startLine: bufferStart, truncatedBlock: true });

  return result;
}

function isTableRow(line) {
  return /^\s*\|/.test(line);
}

/**
 * 重複チャンク抑制に使うハッシュ。
 *
 * 先頭の見出し行を除いた本文を正規化して取る。見出しが違うだけで
 * 中身が同じチャンク（定型の手順書きなど）を重複として扱えるようにするため。
 */
function contentHash(text) {
  const normalized = text
    .split('\n')
    .filter((line, index) => !(index === 0 && /^#{1,6}\s/.test(line)))
    .join('\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/** 末尾の空行を落として行範囲を締める */
function trimTrailingBlank(lines) {
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') end--;
  return lines.slice(0, end);
}

/**
 * Markdown をチャンクに分割する。
 *
 * @param {string} content  frontmatter を含むファイル全体
 * @param {{maxTokens?: number, minTokens?: number}} options
 * @returns {Array<{
 *   index: number, heading_path: string, text: string,
 *   start_line: number, end_line: number, token_estimate: number, content_hash: string
 * }>}
 */
export function chunkMarkdown(content, options = {}) {
  const { maxTokens, minTokens, hardMaxTokens } = { ...DEFAULT_CHUNK_OPTIONS, ...options };
  if (typeof content !== 'string' || content.trim() === '') return [];

  // 改行コードを正規化する（チャンク本文は LF 統一。行番号は元ファイルのまま）
  const lines = content.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const { bodyStartLine, bodyLines } = splitFrontmatter(lines);
  if (bodyLines.join('').trim() === '') return [];

  const sections = splitIntoSections(bodyLines, bodyStartLine);

  // 「見出し行だけで中身が無い節」を次の節に前置きとして送る。
  //
  // 結合はここだけに限定する。短いという理由で結合すると
  // heading_path が失われ、見出し構造を保つという目的が壊れるため。
  //
  // 連続する見出しだけの節（# A → ## B → ### C と続く形）は全て保持する。
  // 先頭だけを残すと途中の行が欠けて start_line / end_line が本文とずれる。
  const merged = [];
  let pendingHeadingOnly = [];

  for (const section of sections) {
    const hasContent = section.lines.slice(1).join('').trim() !== '';

    if (!hasContent) {
      pendingHeadingOnly.push(section);
      continue;
    }

    const entry = { ...section, lines: [...section.lines] };
    if (pendingHeadingOnly.length > 0) {
      // 節は行方向に連続しているので、そのまま前に連結すれば行範囲が保たれる
      entry.lines = [...pendingHeadingOnly.flatMap((s) => s.lines), ...entry.lines];
      entry.startLine = pendingHeadingOnly[0].startLine;
      pendingHeadingOnly = [];
    }
    merged.push(entry);
  }

  // 最後まで中身が無い見出しが残った場合はまとめて1チャンクにする
  if (pendingHeadingOnly.length > 0) {
    merged.push({
      ...pendingHeadingOnly[pendingHeadingOnly.length - 1],
      lines: pendingHeadingOnly.flatMap((s) => s.lines),
      startLine: pendingHeadingOnly[0].startLine,
    });
  }

  // minTokens は将来のチューニング用に受け取るが、構造保持を優先して結合には使わない
  void minTokens;

  const chunks = [];
  for (const section of merged) {
    const headingPath = section.headings.join(' > ');
    for (const rough of splitSection(section, maxTokens)) {
      for (const part of enforceHardLimit(rough, hardMaxTokens)) {
        const kept = trimTrailingBlank(part.lines);
        if (kept.join('').trim() === '') continue;

        const text = kept.join('\n');
        chunks.push({
          index: chunks.length,
          heading_path: headingPath,
          text,
          start_line: part.startLine,
          end_line: part.startLine + kept.length - 1,
          token_estimate: estimateTokens(text),
          content_hash: contentHash(text),
          // 意味の塊を保てず行単位で切った場合の目印
          ...(part.truncatedBlock ? { split_by_size: true } : {}),
        });
      }
    }
  }

  return chunks;
}
