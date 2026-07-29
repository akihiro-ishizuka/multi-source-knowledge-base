import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SOURCES,
  MANAGED_BY,
  STATUSES,
  SYNC_STATUSES,
  DOCUMENT_TYPES,
  FRONTMATTER_KEY_ORDER,
  classifyDocument,
  validateMetadata,
  isReferenceCorpus,
  toPosixPath,
} from '../tools/lib/metadata-schema.js';

const GIT_DIRS = ['docs/catia-macro-generator', 'docs/catia-flotherm-prep'];

function classify(relativePath, frontmatter = {}) {
  return classifyDocument({ relativePath, frontmatter, gitOutputDirs: GIT_DIRS });
}

// ---------------------------------------------------------------------------
// 由来推定（Issue #2 Stage 1: post_number→esa / source: web→web / gitバッチ出力先→git / それ以外→manual）
// ---------------------------------------------------------------------------

test('post_number があれば esa と判定する', () => {
  const r = classify('チーム内定例/議事録/2026_07_23.md', { post_number: 4744, title: 'x' });
  assert.equal(r.source, 'esa');
  assert.equal(r.managed_by, 'esa-sync');
  assert.match(r.reasons.join(' '), /post_number/);
});

test('source: web があれば web と判定する', () => {
  const r = classify('knowledge/catiadoc/online/x.htm.md', { source: 'web', url: 'http://x' });
  assert.equal(r.source, 'web');
  assert.equal(r.managed_by, 'web-sync');
  assert.match(r.reasons.join(' '), /source: web/);
});

test('git バッチ出力先配下は git と判定する', () => {
  const r = classify('catia-macro-generator/README.md', {});
  assert.equal(r.source, 'git');
  assert.equal(r.managed_by, 'git-sync');
  assert.match(r.reasons.join(' '), /git/);
});

test('どの条件にも当たらなければ manual と判定する', () => {
  const r = classify('議事録/手書きメモ.md', {});
  assert.equal(r.source, 'manual');
  assert.equal(r.managed_by, 'human');
});

test('frontmatter が無い手書き文書を自動管理と誤分類しない（受入条件3）', () => {
  for (const p of [
    'superpowers/plans/2026-07-01-x.md',
    '2026-07-01.md',
    '議事録/設計効率化/三桜工業様定例/2026_07_23_三桜工業様定例.md',
  ]) {
    const r = classify(p, {});
    assert.equal(r.source, 'manual', `${p} が manual にならなかった`);
    assert.equal(r.managed_by, 'human');
  }
});

test('post_number が数値でない場合は esa と判定しない', () => {
  for (const value of ['', null, 'なし', '#398 の話', false, {}]) {
    const r = classify('メモ.md', { post_number: value });
    assert.equal(r.source, 'manual', `post_number=${JSON.stringify(value)} で esa 判定された`);
  }
});

test('source: web 以外の source 値では web と判定しない', () => {
  assert.equal(classify('x.md', { source: 'website' }).source, 'manual');
  assert.equal(classify('x.md', { source: 'Web' }).source, 'web'); // 大小文字は許容
});

test('既存 frontmatter の source を優先し、矛盾は理由に残す', () => {
  const r = classify('チーム内定例/x.md', { source: 'manual', post_number: 4744 });
  assert.equal(r.source, 'manual');
  assert.match(r.reasons.join(' '), /既存の source/);
  assert.equal(r.conflict, true);
});

// ---------------------------------------------------------------------------
// document_type / status の推定
// ---------------------------------------------------------------------------

test('議事録・定例パスは meeting と推定する', () => {
  assert.equal(classify('議事録/設計効率化/三桜工業様定例/2026_07_23.md', { post_number: 1 }).document_type, 'meeting');
  assert.equal(classify('チーム内定例/設計効率化/x.md', { post_number: 1 }).document_type, 'meeting');
});

test('メモパスは memo と推定する', () => {
  assert.equal(classify('設計効率化メモ/CATIAマクロ/x.md', { post_number: 1 }).document_type, 'memo');
  assert.equal(classify('knowledge/memo/x.md', { post_number: 1 }).document_type, 'memo');
});

test('要件・仕様パスは specification と推定する', () => {
  assert.equal(classify('蛇腹形状の自動設計/要件/REQ-001.md', { post_number: 1 }).document_type, 'specification');
  assert.equal(classify('x/仕様書/y.md', { post_number: 1 }).document_type, 'specification');
});

test('参照コーパスは reference と推定する', () => {
  assert.equal(classify('knowledge/B32doc/md_out/x.md', {}).document_type, 'reference');
  assert.equal(classify('knowledge/catiadoc/x.md', { source: 'web' }).document_type, 'reference');
});

test('それ以外は knowledge と推定する', () => {
  assert.equal(classify('蛇腹形状の自動設計/設計効率化/x.md', { post_number: 1 }).document_type, 'knowledge');
});

test('status は既定 active、Archived 配下は archived と推定する', () => {
  assert.equal(classify('チーム内定例/設計効率化/x.md', { post_number: 1 }).status, 'active');
  const archived = classify('チーム内定例/Archived/設計効率化/x.md', { post_number: 1 });
  assert.equal(archived.status, 'archived');
  assert.match(archived.reasons.join(' '), /Archived/);
});

test('既存 frontmatter の status は上書きしない', () => {
  const r = classify('チーム内定例/Archived/x.md', { post_number: 1, status: 'active' });
  assert.equal(r.status, 'active');
});

// ---------------------------------------------------------------------------
// 参照コーパス判定・パス正規化
// ---------------------------------------------------------------------------

test('参照コーパスはファイル書き換え対象外', () => {
  assert.equal(isReferenceCorpus('knowledge/B32doc/md_out/x.md'), true);
  assert.equal(isReferenceCorpus('knowledge/catiadoc/x.md'), true);
  assert.equal(isReferenceCorpus('knowledge/generated/b32doc/x.md'), true);
  assert.equal(isReferenceCorpus('knowledge/memo/x.md'), false);
  assert.equal(isReferenceCorpus('チーム内定例/x.md'), false);
});

test('Windows 区切りを POSIX に正規化する', () => {
  assert.equal(toPosixPath('docs\\チーム内定例\\x.md'), 'docs/チーム内定例/x.md');
  assert.equal(toPosixPath('docs/チーム内定例/x.md'), 'docs/チーム内定例/x.md');
});

// ---------------------------------------------------------------------------
// スキーマ検証
// ---------------------------------------------------------------------------

test('列挙値の定義が Issue #2 の設計原則と一致する', () => {
  assert.deepEqual(SOURCES, ['esa', 'web', 'git', 'manual']);
  assert.deepEqual(MANAGED_BY, ['esa-sync', 'web-sync', 'git-sync', 'human']);
  assert.deepEqual(DOCUMENT_TYPES, ['meeting', 'specification', 'knowledge', 'memo', 'reference']);
  assert.deepEqual(STATUSES, ['active', 'deprecated', 'archived']);
  assert.deepEqual(SYNC_STATUSES, ['synced', 'modified_local', 'conflict', 'source_missing', 'error']);
});

test('frontmatter のキー順が定義されている', () => {
  assert.deepEqual(FRONTMATTER_KEY_ORDER.slice(-4), ['source', 'managed_by', 'document_type', 'status']);
});

test('validateMetadata は不正な列挙値を検出する', () => {
  assert.deepEqual(validateMetadata({ source: 'esa', managed_by: 'esa-sync', status: 'active' }).errors, []);
  const bad = validateMetadata({ source: 'esa2', status: 'ACTIVE', document_type: 'note' });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 3);
  assert.match(bad.errors.join(' '), /source/);
});

test('validateMetadata は source と managed_by の不整合を検出する', () => {
  const r = validateMetadata({ source: 'esa', managed_by: 'human' });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /managed_by/);
});
