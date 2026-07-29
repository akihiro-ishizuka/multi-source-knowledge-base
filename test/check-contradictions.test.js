import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractNumbers,
  hasNegation,
  findStateConflict,
  detectConflict,
  IGNORED_UNITS,
  STATE_TERMS,
} from '../tools/check-contradictions.js';

// ---------------------------------------------------------------------------
// 数値の抽出
// ---------------------------------------------------------------------------

test('単位付きの数値を取り出す', () => {
  const numbers = extractNumbers('板厚 2.5mm、達成率 87.6%、対象 12件');
  assert.deepEqual(
    numbers.map((n) => [n.value, n.unit]),
    [
      [2.5, 'mm'],
      [87.6, '%'],
      [12, '件'],
    ]
  );
});

test('日付の単位は無視する（週次報告で日が違うのは矛盾ではない）', () => {
  assert.deepEqual(extractNumbers('報告日 26日、期間 30日、3時間'), []);
  for (const unit of ['日', '月', '年', '時間', '分', '秒']) {
    assert.ok(IGNORED_UNITS.has(unit), `${unit} が無視対象になっていない`);
  }
});

test('単位の無い数値は拾わない', () => {
  assert.deepEqual(extractNumbers('項目 1 2 3'), []);
});

// ---------------------------------------------------------------------------
// 否定表現
// ---------------------------------------------------------------------------

test('否定表現を検出する', () => {
  assert.equal(hasNegation('この機能は対応できない'), true);
  assert.equal(hasNegation('未対応です'), true);
  assert.equal(hasNegation('この機能は対応済みです'), false);
});

// ---------------------------------------------------------------------------
// 状態語
// ---------------------------------------------------------------------------

test('状態語の対立を検出する', () => {
  const conflicts = findStateConflict('この項目は対応済です', 'この項目は未対応です');
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0], { a: '対応済', b: '未対応' });
});

test('一般語は状態語に含めない（部分一致でノイズになるため）', () => {
  const terms = STATE_TERMS.flat();
  for (const generic of ['する', 'しない', 'あり', 'なし', '可能', '不可']) {
    assert.ok(!terms.includes(generic), `${generic} は一般語なので状態語に含めてはいけない`);
  }
});

test('両方に肯定否定が混在していれば対立とみなさない', () => {
  assert.deepEqual(findStateConflict('対応済と未対応が混在', '未対応と対応済が混在'), []);
});

// ---------------------------------------------------------------------------
// 食い違いの総合判定
// ---------------------------------------------------------------------------

test('同じ単位の数値が違えば候補にする', () => {
  const reasons = detectConflict('板厚は 2.5mm とする', '板厚は 3.0mm とする');
  assert.equal(reasons.length, 1);
  assert.equal(reasons[0].kind, 'number');
  assert.match(reasons[0].detail, /2\.5mm/);
});

test('同じ値があれば食い違いとしない', () => {
  assert.deepEqual(detectConflict('板厚は 2.5mm', '板厚は 2.5mm です'), []);
});

test('単位が違えば比べない', () => {
  assert.deepEqual(detectConflict('長さ 30mm', '割合 30%'), []);
});

test('数値が多すぎるチャンク（表）は数値の食い違いを挙げない', () => {
  const many = Array.from({ length: 12 }, (_, i) => `${i + 1}件`).join(' ');
  const other = Array.from({ length: 12 }, (_, i) => `${i + 20}件`).join(' ');
  const reasons = detectConflict(many, other);
  assert.equal(
    reasons.filter((r) => r.kind === 'number').length,
    0,
    '表の値を総当たりで挙げると読めない量になる'
  );
});

test('同じ単位の食い違いは単位ごとに1件だけ挙げる', () => {
  const reasons = detectConflict('1mm と 2mm と 3mm', '9mm と 8mm と 7mm');
  assert.equal(reasons.filter((r) => r.kind === 'number').length, 1);
});

test('否定表現の有無が違えば候補にする', () => {
  const reasons = detectConflict('この機能は利用できる', 'この機能は利用できない');
  assert.ok(reasons.some((r) => r.kind === 'negation'));
});

test('食い違いが無ければ空を返す', () => {
  assert.deepEqual(detectConflict('通常の説明文です', '通常の説明文です'), []);
});
