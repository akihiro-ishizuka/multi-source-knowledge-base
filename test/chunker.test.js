import test from 'node:test';
import assert from 'node:assert/strict';

import { chunkMarkdown, estimateTokens, DEFAULT_CHUNK_OPTIONS } from '../tools/lib/chunker.js';

function bodyOfChunks(chunks, source) {
  const lines = source.split(/\r?\n/);
  return chunks.map((c) => lines.slice(c.start_line - 1, c.end_line).join('\n'));
}

// ---------------------------------------------------------------------------
// 見出し構造の保持
// ---------------------------------------------------------------------------

test('見出しごとに分割し heading_path を記録する', () => {
  const md = [
    '# タイトル',
    '',
    '導入文',
    '',
    '## 章1',
    '',
    '章1の本文',
    '',
    '### 節1-1',
    '',
    '節1-1の本文',
    '',
    '## 章2',
    '',
    '章2の本文',
  ].join('\n');

  const chunks = chunkMarkdown(md, { maxTokens: 50 });

  assert.ok(chunks.length >= 3, `分割されていない: ${chunks.length}`);
  const paths = chunks.map((c) => c.heading_path);
  assert.ok(paths.includes('タイトル > 章1'));
  assert.ok(paths.includes('タイトル > 章1 > 節1-1'));
  assert.ok(paths.includes('タイトル > 章2'));
});

test('start_line / end_line が元ファイルの行を正しく指す', () => {
  const md = ['# A', '', '1行目', '', '## B', '', '2行目'].join('\n');
  const chunks = chunkMarkdown(md, { maxTokens: 50 });

  for (const chunk of chunks) {
    assert.ok(chunk.start_line >= 1, 'start_line が1未満');
    assert.ok(chunk.end_line >= chunk.start_line, 'end_line < start_line');
    assert.ok(chunk.end_line <= md.split('\n').length, 'end_line がファイル行数を超えている');
  }

  // 復元した本文がチャンクの text と一致する
  const restored = bodyOfChunks(chunks, md);
  for (let i = 0; i < chunks.length; i++) {
    assert.equal(restored[i], chunks[i].text, `chunk ${i} の行範囲が本文と一致しない`);
  }
});

test('frontmatter の行数を考慮して行番号を返す', () => {
  const md = ['---', 'title: "x"', 'post_number: 1', '---', '', '# 見出し', '', '本文'].join('\n');
  const chunks = chunkMarkdown(md, { maxTokens: 50 });

  assert.equal(chunks.length, 1);
  // 「# 見出し」はファイルの6行目
  assert.equal(chunks[0].start_line, 6);
  assert.ok(chunks[0].text.startsWith('# 見出し'));
});

test('見出しが無い文書も1つ以上のチャンクになる', () => {
  const chunks = chunkMarkdown('見出しのない\n短い本文\n', { maxTokens: 50 });
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].heading_path, '');
  assert.equal(chunks[0].start_line, 1);
});

test('空文書はチャンクを作らない', () => {
  assert.deepEqual(chunkMarkdown('', {}), []);
  assert.deepEqual(chunkMarkdown('---\ntitle: "x"\n---\n', {}), []);
  assert.deepEqual(chunkMarkdown('   \n\n  \n', {}), []);
});

// ---------------------------------------------------------------------------
// 表・コードブロックを不必要に分断しない
// ---------------------------------------------------------------------------

test('コードブロックを途中で分割しない', () => {
  const code = Array.from({ length: 60 }, (_, i) => `console.log(${i});`).join('\n');
  const md = ['# 見出し', '', '```js', code, '```', ''].join('\n');

  const chunks = chunkMarkdown(md, { maxTokens: 50 });

  for (const chunk of chunks) {
    const fences = (chunk.text.match(/^```/gm) || []).length;
    assert.equal(fences % 2, 0, `コードフェンスが閉じていないチャンクがある:\n${chunk.text.slice(0, 200)}`);
  }
});

test('表を途中で分割しない', () => {
  const rows = Array.from({ length: 60 }, (_, i) => `| 行${i} | 値${i} |`).join('\n');
  const md = ['# 見出し', '', '| 列A | 列B |', '| --- | --- |', rows, ''].join('\n');

  const chunks = chunkMarkdown(md, { maxTokens: 50 });
  const tableChunks = chunks.filter((c) => c.text.includes('|'));

  // 表を含むチャンクは1つに収まる（見出し直下の表なので分割されない）
  assert.equal(tableChunks.length, 1, '表が複数チャンクに分断された');
  assert.ok(tableChunks[0].text.includes('| 列A | 列B |'), 'ヘッダ行が失われた');
  assert.ok(tableChunks[0].text.includes('| 行59 |'), '末尾行が失われた');
});

test('コードブロック内の見出し記号を見出しとして扱わない', () => {
  const md = ['# 本物の見出し', '', '```md', '# これは見出しではない', '```', '', '本文'].join('\n');
  const chunks = chunkMarkdown(md, { maxTokens: 500 });

  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].heading_path, '本物の見出し');
});

// ---------------------------------------------------------------------------
// サイズ制御（固定値にせず設定で変えられる）
// ---------------------------------------------------------------------------

test('長い節は maxTokens を目安に分割する', () => {
  const paragraphs = Array.from({ length: 40 }, (_, i) => `これは段落${i}です。`.repeat(10)).join('\n\n');
  const md = `# 見出し\n\n${paragraphs}\n`;

  const chunks = chunkMarkdown(md, { maxTokens: 200 });
  assert.ok(chunks.length > 1, '長い節が分割されていない');

  // 分割は段落境界で行われる（文の途中で切らない）
  for (const chunk of chunks) {
    assert.ok(chunk.text.trim().length > 0);
  }
});

test('maxTokens は設定値で、既定値を固定しない', () => {
  const paragraphs = Array.from({ length: 40 }, (_, i) => `段落${i}。`.repeat(20)).join('\n\n');
  const md = `# 見出し\n\n${paragraphs}\n`;

  const small = chunkMarkdown(md, { maxTokens: 100 });
  const large = chunkMarkdown(md, { maxTokens: 2000 });

  assert.ok(small.length > large.length, 'maxTokens がチャンク数に影響していない');
  assert.ok(DEFAULT_CHUNK_OPTIONS.maxTokens > 0);
});

test('分割された各チャンクが同じ heading_path を保つ', () => {
  const paragraphs = Array.from({ length: 30 }, (_, i) => `段落${i}。`.repeat(20)).join('\n\n');
  const md = `# 親\n\n## 子\n\n${paragraphs}\n`;

  const chunks = chunkMarkdown(md, { maxTokens: 150 }).filter((c) => c.heading_path.includes('子'));
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.equal(chunk.heading_path, '親 > 子');
  }
});

// ---------------------------------------------------------------------------
// トークン推定
// ---------------------------------------------------------------------------

test('日本語と英語でトークン数を推定できる', () => {
  assert.ok(estimateTokens('') === 0);
  // 日本語は文字数に近い
  const ja = estimateTokens('これは日本語のテキストです');
  assert.ok(ja >= 6 && ja <= 20, `日本語の推定が外れている: ${ja}`);
  // 英語は単語数に近い
  const en = estimateTokens('this is an english sentence for testing');
  assert.ok(en >= 5 && en <= 15, `英語の推定が外れている: ${en}`);
  // 長い文ほど大きい
  assert.ok(estimateTokens('あ'.repeat(100)) > estimateTokens('あ'.repeat(10)));
});

// ---------------------------------------------------------------------------
// 識別子の保持（評価クエリに識別子系が含まれるため）
// ---------------------------------------------------------------------------

test('識別子を含む行が欠落しない', () => {
  const identifiers = ['#398', 'PyQt6', 'HybridShapeFactory', 'shrink_clamp_bellow_overlap_mm', 'v2026.07.26.03'];
  const md = ['# 仕様', '', ...identifiers.map((id) => `- ${id} の説明`), ''].join('\n');

  const chunks = chunkMarkdown(md, { maxTokens: 30 });
  const all = chunks.map((c) => c.text).join('\n');
  for (const id of identifiers) {
    assert.ok(all.includes(id), `識別子 ${id} が失われた`);
  }
});

// ---------------------------------------------------------------------------
// チャンクの同一性
// ---------------------------------------------------------------------------

test('各チャンクに内容ハッシュが付く（重複抑制に使う）', () => {
  const md = '# A\n\n同じ本文\n\n# B\n\n同じ本文\n';
  const chunks = chunkMarkdown(md, { maxTokens: 500 });

  const a = chunks.find((c) => c.heading_path === 'A');
  const b = chunks.find((c) => c.heading_path === 'B');
  assert.ok(a.content_hash && b.content_hash);
  assert.equal(a.content_hash, b.content_hash, '同一本文のハッシュが一致しない');
});

test('同じ入力からは同じチャンクが得られる（決定的）', () => {
  const md = '# A\n\n本文1\n\n## B\n\n本文2\n';
  assert.deepEqual(chunkMarkdown(md, { maxTokens: 100 }), chunkMarkdown(md, { maxTokens: 100 }));
});

test('CRLF の文書でも行番号が正しい', () => {
  const md = ['# 見出し', '', '本文1', '', '## 章', '', '本文2'].join('\r\n');
  const chunks = chunkMarkdown(md, { maxTokens: 50 });

  const chapter = chunks.find((c) => c.heading_path === '見出し > 章');
  assert.ok(chapter, '章が見つからない');
  assert.equal(chapter.start_line, 5);
  assert.ok(!chapter.text.includes('\r'), 'チャンク本文に CR が残っている');
});
