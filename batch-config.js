#!/usr/bin/env node

// バッチダウンロード用の設定ファイル
// 複数のカテゴリパスを配列で定義してください

export const batchConfigs = {
  '蛇腹形状の自動設計': [
    '設計効率化/三桜工業様/蛇腹形状の自動設計',
    '議事録/設計効率化/三桜工業様定例'
  ],
  '三桜工業様': [
    '設計効率化/三桜工業様',
    '議事録/設計効率化/三桜工業様定例'
  ],
  'チーム内定例': [
    '議事録/設計効率化',
    '設計効率化'
  ],
  'TS様・SUBARU様向け隙干渉チェックツール開発': [
    '議事録/設計効率化/TS様・SUBARU様向け隙干渉チェックツール開発機能拡張',
    '設計効率化/トヨタシステムズ様/SUBARU様/干渉チェックツール改修'
  ],
  'TS様・TMK様案件': [
    '議事録/設計効率化/TS様・TMK様案件定例',
    '設計効率化/トヨタシステムズ様/TMK様対応'
  ],
  'TS様・TMEJ様案件': [
    '議事録/設計効率化/TS様・TMEJ様案件定例',
    '設計効率化/トヨタシステムズ様/TMEJ様'
  ],
  'catiadoc': {
    'type': "web",
    'url': "http://catiadoc.free.fr/online/interfaces/CAAHomeIdx.htm",
    'outputDir': "docs/catiadoc",
    'maxDepth': 10,
    'delay': 1000
  },
  'C#ATIA': {
    'type': "web",
    'url': "https://kantoku.hatenablog.com/",
    'outputDir': "C#ATIA",
    'maxDepth': 3,
    'delay': 1000
  },
  '検図チェック自動化': [
    '設計効率化/三桜工業様/検図自動化',
    '議事録/設計効率化/三桜工業様定例'
  ],
  'catia-flotherm-prep': {
    'type': "git",
    'repository': "https://github.com/abist-co-ltd/catia-flotherm-prep",
    'branch': "main",
    'outputDir': "docs/catia-flotherm-prep"
  },
  '名古屋受託チーム×デジタル推進': [
    '名古屋受託フロー',
    '議事録/設計効率化/名古屋受託チーム×デジタル推進'
  ],
  '設計効率化メモ': [
    '設計効率化/メモ'
  ],
  'CATIAマクロ自動生成': [
    '設計効率化/トヨタ自動車様/CATIAマクロ自動生成'
  ],
  '休退職予測': [
    '設計効率化/アビスト/休退職予測'
  ],
  'catia-macro-generator': {
    'type': "git",
    'repository': "https://github.com/abist-co-ltd/catia-macro-generator",
    'branch': "main",
    'outputDir': "docs/catia-macro-generator"
  },
  'bellows-design-automation-tool_refactor_structure': {
    'type': "git",
    'repository': "https://github.com/abist-co-ltd/bellows-design-automation-tool",
    'branch': "refactor/structure",
    'outputDir': "docs/bellows-design-automation-tool_refactor_structure"
  },
  '検図自動化フェーズ2': [
    '設計効率化/三桜工業様/検図自動化/フェーズ2'
  ],
  'TS様・TMEJ様・打点配分ツール改修': [
    '設計効率化/トヨタシステムズ様/TMEJ様/打点配分ツール改修',
    '議事録/設計効率化/TS様・TMEJ様案件定例/打点配分ツール改修'
  ],
  'catia-macro-pipeline': {
    'type': "git",
    'repository': "https://github.com/abist-co-ltd/catia-macro-pipeline",
    'branch': "feature/governance-package",
    'outputDir': "docs/catia-macro-pipeline"
  },
  'catia-jabara-design-automation_next': {
    'type': "git",
    'repository': "https://github.com/abist-co-ltd/catia-jabara-design-automation",
    'branch': "next-2026-05",
    'outputDir': "catia-jabara-design-automation"
  }
};
