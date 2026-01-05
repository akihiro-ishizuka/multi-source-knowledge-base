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
    '議事録/設計効率化/チーム内定例',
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
    'maxDepth': 5,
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
  ]
};
