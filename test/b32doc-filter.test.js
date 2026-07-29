import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decideIndexable,
  extractedContent,
  extractSummaryKeys,
  MIN_CONTENT_CHARS,
} from '../tools/lib/b32doc-filter.js';

/** B32doc の実ファイルは全て CRLF。テストもその形で書く */
const CRLF = (lines) => lines.join('\r\n');

const SAMPLE = CRLF([
  '# Abaqus for CATIA V5 自動インタフェースを使用する例',
  '',
  '## Summary Keys',
  '',
  '- タイトル: Abaqus for CATIA V5 自動インタフェースを使用する例',
  '- 概要: この節の最後に示されているスクリプトは…',
  '',
  '## Extracted Content',
  '',
  'あ'.repeat(300),
  '',
  '## Links',
  '',
  '- http://example.com',
  '',
]);

// ---------------------------------------------------------------------------
// CRLF の扱い（実データは全て CRLF）
// ---------------------------------------------------------------------------

test('CRLF でも Summary Keys からタイトルを取り出せる', () => {
  const { title, summary } = extractSummaryKeys(SAMPLE);
  assert.equal(title, 'Abaqus for CATIA V5 自動インタフェースを使用する例');
  assert.match(summary, /スクリプト/);
});

test('LF でも同じ結果になる', () => {
  const lf = SAMPLE.replace(/\r/g, '');
  assert.deepEqual(extractSummaryKeys(lf), extractSummaryKeys(SAMPLE));
});

test('Summary Keys が無ければ null を返す', () => {
  assert.deepEqual(extractSummaryKeys('# 見出しだけ\r\n'), { title: null, summary: null });
});

// ---------------------------------------------------------------------------
// Extracted Content の切り出し
// ---------------------------------------------------------------------------

test('Extracted Content セクションだけを取り出す', () => {
  const extracted = extractedContent(SAMPLE);
  assert.ok(extracted.includes('あ'), '本文が取れていない');
  assert.ok(!extracted.includes('Summary Keys'), '前のセクションが混ざっている');
  assert.ok(!extracted.includes('http://example.com'), '次のセクションが混ざっている');
});

test('本文中の ## 見出しでは切らない（固定セクション見出しのみで区切る）', () => {
  const body = CRLF([
    '## Extracted Content',
    '',
    '本文の始まり',
    '',
    '## これは本文中の見出し',
    '',
    '続きの本文',
    '',
    '## Links',
    '',
    '- link',
  ]);
  const extracted = extractedContent(body);
  assert.ok(extracted.includes('続きの本文'), '本文中の見出しで切ってしまった');
  assert.ok(!extracted.includes('- link'));
});

test('Extracted Content が無ければ空文字', () => {
  assert.equal(extractedContent('## Summary Keys\r\n- タイトル: x\r\n'), '');
});

// ---------------------------------------------------------------------------
// 索引対象の判定（filters.py と同じ規則）
// ---------------------------------------------------------------------------

function decide(overrides = {}) {
  return decideIndexable({
    relPosix: '/knowledge/B32doc/md_out/online/Japanese/x_C2/a.htm.htm.abc.md',
    sourceName: 'a.htm',
    category: 'html',
    language: 'ja',
    body: SAMPLE,
    ...overrides,
  });
}

test('条件を満たせば索引対象', () => {
  assert.deepEqual(decide(), { indexable: true, reason: null });
});

test('ノイズディレクトリを除外する', () => {
  for (const segment of ['/icons_C2/', '/images/', '/samples/', '/control/', '/navigation/']) {
    const result = decide({ relPosix: `/knowledge/B32doc${segment}a.md` });
    assert.equal(result.reason, 'path_excluded', `${segment} を除外していない`);
  }
});

test('目次・ランディングページを除外する', () => {
  assert.equal(decide({ sourceName: 'prtugCATIAtoc.htm' }).reason, 'toc_or_default');
  assert.equal(decide({ sourceName: 'default.htm' }).reason, 'toc_or_default');
});

test('html 以外のカテゴリを除外する', () => {
  assert.equal(decide({ category: 'text' }).reason, 'not_html_category');
});

test('日本語以外を除外する', () => {
  assert.equal(decide({ language: 'en' }).reason, 'language_excluded');
  assert.equal(decide({ language: 'mixed' }).indexable, true, 'mixed は対象に含める');
});

test('本文が短すぎるものを除外する（判定は Extracted Content に対して行う）', () => {
  const short = CRLF(['## Extracted Content', '', 'あ'.repeat(MIN_CONTENT_CHARS - 1)]);
  assert.equal(decide({ body: short }).reason, 'too_short');

  const enough = CRLF(['## Extracted Content', '', 'あ'.repeat(MIN_CONTENT_CHARS)]);
  assert.equal(decide({ body: enough }).indexable, true);
});

test('Summary Keys が長くても Extracted Content が短ければ除外する', () => {
  const body = CRLF([
    '## Summary Keys',
    '',
    `- 概要: ${'あ'.repeat(500)}`,
    '',
    '## Extracted Content',
    '',
    '短い',
  ]);
  assert.equal(decide({ body }).reason, 'too_short', '長さ判定を本文全体に掛けている');
});

test('空コンテンツマーカーを除外する', () => {
  const body = CRLF(['## Extracted Content', '', '(抽出されたコンテンツなし)']);
  assert.equal(decide({ body }).reason, 'empty_content');
});
