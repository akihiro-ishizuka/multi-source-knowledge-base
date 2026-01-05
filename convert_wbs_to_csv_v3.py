# -*- coding: utf-8 -*-
import re
import csv
from datetime import datetime

# WBSファイルを読み込む
with open('docs/TS様・TMK様案件/議事録/設計効率化/TS様・TMK様案件定例/WBS/2025_12_04時点.md', 'r', encoding='utf-8') as f:
    content = f.read()

# フェーズマッピング
phase_mapping = {
    '1. 設計・設計レビューフェーズ': '設計・設計レビュー',
    '2. ite1リリースフェーズ': 'ite1リリース',
    '3. ite2リリースフェーズ': 'ite2リリース',
    '4. ite3リリースフェーズ': 'ite3リリース',
    '5. 最終版リリースフェーズ': '最終版リリース'
}

# カテゴリから帳票名を推測
def get_output_from_category(category, task_name):
    """カテゴリ名とタスク名から出力帳票を推測"""
    outputs = []
    
    # カテゴリ名から判断
    if '設変書付図' in category or '設変書' in category:
        outputs.append('設変書付図')
    if '設計説明書' in category:
        outputs.append('設計説明書')
    if '外設申' in category:
        outputs.append('外設申')
    if 'テクコミ' in category or 'TCS' in category:
        outputs.append('テクコミシート')
    if '認証エビデンス' in category:
        outputs.append('認証エビデンス')
    if 'ページ数集計' in category:
        outputs.append('ページ数集計')
    
    # タスク名から判断
    if '設変書付図' in task_name:
        if '設変書付図' not in outputs:
            outputs.append('設変書付図')
    if '設計説明書' in task_name:
        if '設計説明書' not in outputs:
            outputs.append('設計説明書')
    if '外設申' in task_name:
        if '外設申' not in outputs:
            outputs.append('外設申')
    if 'テクコミ' in task_name or 'TCS' in task_name:
        if 'テクコミシート' not in outputs:
            outputs.append('テクコミシート')
    if '認証エビデンス' in task_name:
        if '認証エビデンス' not in outputs:
            outputs.append('認証エビデンス')
    
    # 共通機能や管理系のタスクは空
    if any(keyword in category for keyword in ['定例', 'レビュー', 'WBS', '既存システム', '設計・要件定義', '統合', 'リリース', '試行', 'F/B', '検収', 'マニュアル', '動画']):
        if not outputs:
            return ''
    
    # スタート画面、共通タブ、コードの確認などは全帳票に関連
    if any(keyword in category for keyword in ['スタート画面', '共通タブ', 'コードの確認']):
        return '全帳票'
    
    # 変更内容シート、添付図面などは複数帳票で使用
    if any(keyword in category for keyword in ['変更内容', '添付図面']):
        return '設変書付図、設計説明書、外設申、テクコミシート'
    
    return '、'.join(outputs) if outputs else ''

# 優先順位マッピング
priority_mapping = {
    '1（最優先）': '1',
    '最優先': '1',
    '2': '2',
    '3': '3',
    '4': '4',
    '5': '5',
    '-': ''
}

# 工数を時間に変換（hを数値に）
def parse_hours(hours_str):
    if not hours_str or hours_str == '-':
        return ''
    # "4h" -> 4, "0.5h" -> 0.5
    match = re.match(r'([\d.]+)h', hours_str)
    if match:
        return match.group(1)
    return hours_str

rows = []
current_phase = ''
current_category = ''
current_subcategory = ''

# セクションのパターン
phase_pattern = r'^### (\d+\. .*?フェーズ)'
category_pattern = r'^#### (\d+\.\d+ .*?)$'
subcategory_pattern = r'^##### (\d+\.\d+\.\d+ .*?)$'

lines = content.split('\n')
i = 0
while i < len(lines):
    line = lines[i]
    
    # フェーズを検出
    phase_match = re.match(phase_pattern, line)
    if phase_match:
        phase_name = phase_match.group(1)
        current_phase = phase_mapping.get(phase_name, phase_name.replace('フェーズ', '').strip())
        current_category = ''
        current_subcategory = ''
        i += 1
        continue
    
    # カテゴリを検出
    category_match = re.match(category_pattern, line)
    if category_match:
        category_name = category_match.group(1)
        # "2.2 スタート画面" -> "スタート画面"
        category_clean = re.sub(r'^\d+\.\d+\s+', '', category_name)
        current_category = category_clean
        current_subcategory = ''
        i += 1
        continue
    
    # サブカテゴリを検出
    subcategory_match = re.match(subcategory_pattern, line)
    if subcategory_match:
        subcategory_name = subcategory_match.group(1)
        # "3.2.1 No.4: 個人情報の自動入力" -> "No.4: 個人情報の自動入力"
        subcategory_clean = re.sub(r'^\d+\.\d+\.\d+\s+', '', subcategory_name)
        current_subcategory = subcategory_clean
        i += 1
        continue
    
    # テーブルヘッダーを検出
    if '| WBS ID | タスク名 |' in line:
        # テーブルの行を読み込む
        i += 2  # ヘッダーと区切り線をスキップ
        while i < len(lines):
            table_line = lines[i]
            if not table_line.strip() or table_line.startswith('---') or table_line.startswith('###') or table_line.startswith('####') or table_line.startswith('#####'):
                break
            if '|' in table_line and not table_line.startswith('|--------'):
                cells = [cell.strip() for cell in table_line.split('|')[1:-1]]
                if len(cells) >= 8:
                    wbs_id = cells[0]
                    task_name = cells[1]
                    completion_date = cells[2] if cells[2] and cells[2] != '-' else ''
                    assignee = cells[3]
                    priority = priority_mapping.get(cells[4], cells[4]) if cells[4] else ''
                    planned_hours = parse_hours(cells[5])
                    dependency = cells[6] if cells[6] and cells[6] != '-' else ''
                    milestone = cells[7] if cells[7] and cells[7] != '-' else ''
                    
                    # 機能No.を抽出（タスク名やカテゴリから）
                    function_no = ''
                    if 'No.' in current_subcategory:
                        match = re.search(r'No\.(\d+)', current_subcategory)
                        if match:
                            function_no = match.group(1)
                    elif 'No.' in task_name:
                        match = re.search(r'No\.(\d+)', task_name)
                        if match:
                            function_no = match.group(1)
                    
                    # ステータスを判定（完了日があるかどうか）
                    status = '完了' if completion_date else '未着手'
                    
                    # カテゴリ名を決定（サブカテゴリがあればそれを使用）
                    category = current_subcategory if current_subcategory else current_category
                    
                    # アウトプットを取得
                    output = get_output_from_category(category, task_name)
                    
                    # 備考に依存関係とマイルストーンを記載
                    notes = ''
                    if dependency:
                        notes += f'依存: {dependency}'
                    if milestone:
                        if notes:
                            notes += ' / '
                        notes += f'マイルストーン: {milestone}'
                    
                    # 開始日と完了日は現時点では空（計画段階）
                    start_date = ''
                    actual_start_date = ''
                    actual_completion_date = completion_date if completion_date else ''
                    actual_hours = ''
                    
                    row = [
                        wbs_id,                    # WBS ID
                        current_phase,              # フェーズ
                        category,                  # カテゴリ
                        task_name,                  # タスク名
                        function_no,                # 機能No.
                        priority,                   # 優先順位
                        planned_hours,              # 計画工数（時間）
                        start_date,                 # 開始日（計画）
                        completion_date,            # 完了日（計画）
                        assignee,                   # 担当者
                        status,                     # ステータス
                        actual_start_date,          # 開始日（実績）
                        actual_completion_date,     # 完了日（実績）
                        actual_hours,               # 実績工数
                        output,                     # アウトプット
                        notes                       # 備考
                    ]
                    rows.append(row)
            i += 1
        continue
    
    i += 1

# CSVファイルに出力
with open('WBS_2025_12_04.csv', 'w', encoding='utf-8-sig', newline='') as f:
    writer = csv.writer(f)
    writer.writerow([
        'WBS ID', 'フェーズ', 'カテゴリ', 'タスク名', '機能No.', '優先順位',
        '計画工数（時間）', '開始日', '完了日', '担当者', 'ステータス',
        '開始日', '完了日', '実績工数', 'アウトプット', '備考'
    ])
    writer.writerows(rows)

print(f'CSVファイルを作成しました: WBS_2025_12_04.csv (行数: {len(rows)})')

