import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseFrontmatter,
  setFrontmatterValues,
  serializeScalar,
  bodyOf,
  hashBody,
} from '../tools/lib/frontmatter.js';

// ---------------------------------------------------------------------------
// 実データを模した入力（docs/ 配下の実測パターン）
// ---------------------------------------------------------------------------

// esa: frontmatter は LF、本文は CRLF という混在（docs/チーム内定例 の実測パターン）
const ESA_MIXED =
  '---\n' +
  'title: "3 設計型再構築"\n' +
  'date: "2026-04-22"\n' +
  'tags: []\n' +
  'post_number: 4744\n' +
  'url: "https://abist.esa.io/posts/4744"\n' +
  '---\n' +
  '\n' +
  '# 見出し\r\n' +
  '\r\n' +
  '本文1行目\r\n';

// web(catiadoc) / B32doc: 全 CRLF
const WEB_CRLF =
  '---\r\n' +
  'title: "IDL API Deprecated Index"\r\n' +
  'url: "http://catiadoc.free.fr/x.htm"\r\n' +
  'date: 2026-01-06\r\n' +
  'source: web\r\n' +
  '---\r\n' +
  '\r\n' +
  '本文\r\n';

// B32doc: ブロック配列・ネストを含む（書き換え対象外だが壊してはいけない）
const B32DOC_BLOCK =
  '---\r\n' +
  'source_path: C:\\Temp\\docs\\B32doc\\Japanese\\X.logFWK\r\n' +
  "extracted_at: '2025-12-21T08:58:03.808142'\r\n" +
  'hash: sha1:95e1547bc81cb9b330f1e4fbd1606efb56a550be\r\n' +
  'tags:\r\n' +
  '  - catia\r\n' +
  '  - log\r\n' +
  'nested:\r\n' +
  '  a: 1\r\n' +
  '---\r\n' +
  '本文\r\n';

const NO_FRONTMATTER = '# 手書きメモ\n\n本文だけのファイル\n';

const EMPTY = '';

const BOM_DOC = '\uFEFF---\n' + 'title: "BOM付き"\n' + '---\n' + '本文\n';

// ---------------------------------------------------------------------------
// 1. 無変更ラウンドトリップ: 1バイトも変えない
// ---------------------------------------------------------------------------

test('無変更の setFrontmatterValues は入力とバイト単位で一致する', () => {
  for (const [name, input] of Object.entries({
    ESA_MIXED,
    WEB_CRLF,
    B32DOC_BLOCK,
    NO_FRONTMATTER,
    EMPTY,
    BOM_DOC,
  })) {
    assert.equal(setFrontmatterValues(input, {}).text, input, `${name} が変化した`);
  }
});

test('値を既存と同じにする更新でも入力とバイト単位で一致する', () => {
  const { text } = setFrontmatterValues(ESA_MIXED, { post_number: 4744 });
  assert.equal(text, ESA_MIXED);
});

// ---------------------------------------------------------------------------
// 2. パース: EOL / BOM / 値の型
// ---------------------------------------------------------------------------

test('混在改行の frontmatter を解析し EOL を保持する', () => {
  const fm = parseFrontmatter(ESA_MIXED);
  assert.equal(fm.hasFrontmatter, true);
  assert.equal(fm.eol, '\n');
  assert.equal(fm.bom, '');
  assert.equal(fm.data.title, '3 設計型再構築');
  assert.equal(fm.data.post_number, 4744);
  assert.deepEqual(fm.data.tags, []);
  assert.equal(fm.body, '\n# 見出し\r\n\r\n本文1行目\r\n');
});

test('CRLF の frontmatter を解析できる（現行 vector-search.js が失敗する形）', () => {
  const fm = parseFrontmatter(WEB_CRLF);
  assert.equal(fm.hasFrontmatter, true);
  assert.equal(fm.eol, '\r\n');
  assert.equal(fm.data.source, 'web');
  assert.equal(fm.data.title, 'IDL API Deprecated Index');
  assert.equal(fm.body, '\r\n本文\r\n');
});

test('frontmatter が無いファイルは本文全体を body として返す', () => {
  const fm = parseFrontmatter(NO_FRONTMATTER);
  assert.equal(fm.hasFrontmatter, false);
  assert.deepEqual(fm.data, {});
  assert.equal(fm.body, NO_FRONTMATTER);
});

test('BOM を保持する', () => {
  const fm = parseFrontmatter(BOM_DOC);
  assert.equal(fm.bom, '\uFEFF');
  assert.equal(fm.data.title, 'BOM付き');
  const { text } = setFrontmatterValues(BOM_DOC, { status: 'active' });
  assert.ok(text.startsWith('\uFEFF---\n'), 'BOM が先頭に残っていない');
  assert.equal(parseFrontmatter(text).body, '本文\n');
});

test('ブロック配列・ネストのキーはブロック値として記録され scalar 化されない', () => {
  const fm = parseFrontmatter(B32DOC_BLOCK);
  assert.equal(fm.data.hash, 'sha1:95e1547bc81cb9b330f1e4fbd1606efb56a550be');
  assert.equal(fm.data.extracted_at, '2025-12-21T08:58:03.808142');
  assert.equal(fm.blockKeys.has('tags'), true);
  assert.equal(fm.blockKeys.has('nested'), true);
  // ブロックキーは data に scalar として現れない
  assert.equal(fm.data.tags, undefined);
});

// ---------------------------------------------------------------------------
// 3. 更新: 本文非破壊・既存キー保持・追記位置
// ---------------------------------------------------------------------------

test('キー追加時に本文と既存キー行が一切変化しない', () => {
  const before = parseFrontmatter(ESA_MIXED);
  const { text, added, updated } = setFrontmatterValues(ESA_MIXED, {
    source: 'esa',
    managed_by: 'esa-sync',
    document_type: 'meeting',
    status: 'active',
  });
  const after = parseFrontmatter(text);

  assert.equal(after.body, before.body, '本文が変化した');
  assert.deepEqual(added, ['source', 'managed_by', 'document_type', 'status']);
  assert.deepEqual(updated, []);
  // 既存キーは値も並びも維持
  assert.equal(after.data.title, '3 設計型再構築');
  assert.equal(after.data.post_number, 4744);
  assert.deepEqual(after.keys.slice(0, 5), ['title', 'date', 'tags', 'post_number', 'url']);
  // 新規キーは末尾に追記される
  assert.deepEqual(after.keys.slice(5), ['source', 'managed_by', 'document_type', 'status']);
  // enum 値はクォートしない
  assert.ok(text.includes('\nsource: esa\n'), '列挙値がクォートされている');
});

test('既存キーの更新は該当行のみ差し替える', () => {
  const { text, updated, added } = setFrontmatterValues(WEB_CRLF, { source: 'web', status: 'active' });
  assert.deepEqual(updated, []); // source は同値なので更新扱いにしない
  assert.deepEqual(added, ['status']);

  const changed = setFrontmatterValues(WEB_CRLF, { title: '変更後' });
  assert.deepEqual(changed.updated, ['title']);
  assert.equal(parseFrontmatter(changed.text).data.title, '変更後');
  assert.equal(parseFrontmatter(changed.text).body, '\r\n本文\r\n');
  // CRLF が維持される
  assert.ok(changed.text.includes('title: "変更後"\r\n'));
});

test('追記時の EOL は frontmatter ブロックの EOL に従う', () => {
  const crlf = setFrontmatterValues(WEB_CRLF, { status: 'active' }).text;
  assert.ok(crlf.includes('status: active\r\n'), 'CRLF で追記されていない');

  const lf = setFrontmatterValues(ESA_MIXED, { status: 'active' }).text;
  assert.ok(lf.includes('status: active\n'), 'LF で追記されていない');
  assert.ok(!lf.includes('status: active\r\n'));
});

test('frontmatter が無いファイルには新規に frontmatter を作る', () => {
  const { text, created } = setFrontmatterValues(NO_FRONTMATTER, {
    source: 'manual',
    status: 'active',
  });
  assert.equal(created, true);
  assert.equal(text, '---\nsource: manual\nstatus: active\n---\n' + NO_FRONTMATTER);
  // 本文は 1 バイトも変わらない
  assert.equal(parseFrontmatter(text).body, NO_FRONTMATTER);
  assert.equal(hashBody(text), hashBody(NO_FRONTMATTER));
});

test('ブロック値のキーは更新せず skipped として報告する', () => {
  const { text, skipped } = setFrontmatterValues(B32DOC_BLOCK, { tags: ['x'] });
  assert.deepEqual(skipped, [{ key: 'tags', reason: 'block-value' }]);
  assert.equal(text, B32DOC_BLOCK, 'ブロック値を書き換えてしまった');
});

// ---------------------------------------------------------------------------
// 4. スカラー直列化
// ---------------------------------------------------------------------------

test('serializeScalar は安全な語のみ素で出しそれ以外はクォートする', () => {
  assert.equal(serializeScalar('esa'), 'esa');
  assert.equal(serializeScalar('esa-sync'), 'esa-sync');
  assert.equal(serializeScalar('2026-04-22'), '"2026-04-22"'); // 日付は文字列として保つ
  assert.equal(serializeScalar('true'), '"true"'); // YAML 真偽値との衝突を避ける
  assert.equal(serializeScalar('a: b'), '"a: b"');
  assert.equal(serializeScalar('say "hi"'), '"say \\"hi\\""');
  assert.equal(serializeScalar(true), 'true');
  assert.equal(serializeScalar(42), '42');
  assert.equal(serializeScalar(['a', 'b']), '["a", "b"]');
  assert.equal(serializeScalar([]), '[]');
});

// ---------------------------------------------------------------------------
// 5. 本文ハッシュ（backfill の検証で使う）
// ---------------------------------------------------------------------------

test('hashBody は frontmatter の変更に影響されない', () => {
  const withMeta = setFrontmatterValues(ESA_MIXED, { status: 'active' }).text;
  assert.equal(hashBody(withMeta), hashBody(ESA_MIXED));
  assert.equal(bodyOf(withMeta), bodyOf(ESA_MIXED));
});

test('hashBody は本文の変更を検出する', () => {
  assert.notEqual(hashBody(ESA_MIXED), hashBody(ESA_MIXED + '追記\r\n'));
});

test('hashBody は改行コードの違いを検出する', () => {
  assert.notEqual(hashBody('---\ntitle: a\n---\n本文\n'), hashBody('---\ntitle: a\n---\r\n本文\r\n'));
});
