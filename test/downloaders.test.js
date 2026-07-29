import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { generateFrontMatter, sanitizeFileName, sanitizeCategoryPath } from '../download-article.js';
import { parseFrontmatter } from '../tools/lib/frontmatter.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const POST = {
  name: '3 設計型再構築（Pad ベース外殻、ソリッド成立）',
  created_at: '2026-04-22T10:00:00+09:00',
  updated_at: '2026-04-23T11:00:00+09:00',
  created_by: { screen_name: 'abist_ishizuka' },
  updated_by: { screen_name: 'abist_ishizuka' },
  category: 'Archived/設計効率化/トヨタ自動車様',
  tags: ['CATIA', '検証'],
  number: 4744,
  url: 'https://abist.esa.io/posts/4744',
  body_md: '# 見出し\r\n\r\n本文\r\n',
};

// ---------------------------------------------------------------------------
// 回帰: 既存キーの並びと表記を変えない
// ---------------------------------------------------------------------------

test('メタデータ無しの出力は従来と完全に一致する（回帰）', () => {
  const expected =
    '---\n' +
    'title: "3 設計型再構築（Pad ベース外殻、ソリッド成立）"\n' +
    'date: "2026-04-22"\n' +
    'updated_at: "2026-04-23"\n' +
    'author: "abist_ishizuka"\n' +
    'updated_by: "abist_ishizuka"\n' +
    'category: "Archived/設計効率化/トヨタ自動車様"\n' +
    'tags: ["CATIA", "検証"]\n' +
    'post_number: 4744\n' +
    'url: "https://abist.esa.io/posts/4744"\n' +
    '---\n\n';
  assert.equal(generateFrontMatter(POST), expected);
});

test('空の値は従来通り出力しない（回帰）', () => {
  const fm = generateFrontMatter({ name: 'x', number: 1, tags: [] });
  assert.ok(!fm.includes('author:'));
  assert.ok(!fm.includes('category:'));
  assert.ok(fm.includes('tags: []'), '空配列は従来通り出力する');
});

test('タイトル内のダブルクォートを従来通りエスケープする（回帰）', () => {
  const fm = generateFrontMatter({ name: 'say "hi"', number: 1 });
  assert.ok(fm.includes('title: "say \\"hi\\""'));
});

// ---------------------------------------------------------------------------
// 統一スキーマ
// ---------------------------------------------------------------------------

test('統一スキーマの4キーを末尾に追記する', () => {
  const fm = generateFrontMatter(POST, {
    source: 'esa',
    managed_by: 'esa-sync',
    document_type: 'knowledge',
    status: 'archived',
  });
  const parsed = parseFrontmatter(fm);

  assert.deepEqual(parsed.keys, [
    'title', 'date', 'updated_at', 'author', 'updated_by', 'category', 'tags',
    'post_number', 'url', 'source', 'managed_by', 'document_type', 'status',
  ]);
  // 列挙値はクォートしない
  assert.ok(fm.includes('source: esa\n'));
  assert.ok(fm.includes('managed_by: esa-sync\n'));
  assert.ok(fm.includes('document_type: knowledge\n'));
  assert.ok(fm.includes('status: archived\n'));
  assert.ok(!fm.includes('source: "esa"'), '列挙値がクォートされている');
});

test('生成した frontmatter を共通モジュールで解析できる', () => {
  const fm = generateFrontMatter(POST, { source: 'esa', managed_by: 'esa-sync', status: 'active' });
  const parsed = parseFrontmatter(fm + POST.body_md);
  assert.equal(parsed.data.post_number, 4744);
  assert.equal(parsed.data.source, 'esa');
  assert.deepEqual(parsed.data.tags, ['CATIA', '検証']);
  assert.equal(parsed.body, '\n' + POST.body_md);
});

// ---------------------------------------------------------------------------
// 回帰: ファイル名・カテゴリのサニタイズ
// ---------------------------------------------------------------------------

test('ファイル名サニタイズが従来通り動く（回帰）', () => {
  assert.equal(sanitizeFileName('a/b:c*d'), 'a-b-c-d');
  assert.equal(sanitizeFileName('  空白  区切り '), '空白-区切り');
  assert.equal(sanitizeFileName('CON'), 'file-CON');
  assert.equal(sanitizeFileName(''), 'untitled');
  assert.equal(sanitizeCategoryPath('議事録/設計効率化/TS様'), '議事録/設計効率化/TS様');
  assert.equal(sanitizeCategoryPath(''), '');
});

// ---------------------------------------------------------------------------
// 受入条件6: 月別フォルダが再生成されない
// ---------------------------------------------------------------------------

test('フォルダ名生成に日付が混入しない（受入条件6）', () => {
  const targets = [
    'download-batch.js',
    'batch-ui-server.js',
    'chat-server.js',
    'tools/kb-download-mcp.js',
  ];

  for (const file of targets) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    // フォルダ名生成関数の本体に日付 API が現れないこと
    const matches = source.match(/function (generateFolderName|safeName)\s*\([^)]*\)\s*\{[\s\S]*?\n\s*\}/g) || [];
    assert.ok(matches.length > 0, `${file} にフォルダ名生成関数が見つからない`);
    for (const body of matches) {
      assert.ok(
        !/getFullYear|getMonth|toISOString|Date\.now|new Date/.test(body),
        `${file} のフォルダ名生成に日付 API が含まれる`
      );
    }
  }
});

test('リポジトリ内に日付ベースのフォルダ名を作るコードが無い（受入条件6）', () => {
  const files = [
    'download-batch.js', 'download-article.js', 'download-web.js', 'download-git.js',
    'batch-ui-server.js', 'chat-server.js', 'tools/kb-download-mcp.js',
  ];

  for (const file of files) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const line of source.split(/\r?\n/)) {
      if (!/(outputDir|folderName|dirPath|finalOutputDir)\s*=/.test(line)) continue;
      assert.ok(
        !/getFullYear|getMonth|new Date|Date\.now/.test(line),
        `${file} に日付から出力先を作る行がある: ${line.trim()}`
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 直接実行でなければ main が走らないこと（import 可能性）
// ---------------------------------------------------------------------------

test('download-article.js / download-web.js は import しても main を実行しない', () => {
  for (const file of ['download-article.js', 'download-web.js']) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.ok(
      /import\.meta\.url === pathToFileURL\(process\.argv\[1\]\)\.href/.test(source),
      `${file} に直接実行ガードが無い`
    );
    assert.ok(!/^main\(\);$/m.test(source), `${file} が無条件に main() を呼んでいる`);
  }
});
