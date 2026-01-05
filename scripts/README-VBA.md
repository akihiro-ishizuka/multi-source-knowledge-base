# Excel VBA Git管理ガイド

Windows環境でExcel VBAをGit管理するためのスクリプト集です。

## 前提条件

**最重要**: Excelの設定で **「VBA プロジェクト オブジェクト モデルへの信頼アクセス」** をONにする必要があります。

設定方法:
1. Excelを開く
2. `ファイル` → `オプション` → `セキュリティセンター` → `セキュリティセンターの設定`
3. `マクロの設定` → `VBA プロジェクト オブジェクト モデルへの信頼アクセス` にチェックを入れる

この設定がOFFだと、エクスポート処理が権限エラーになります。

## スクリプト一覧

### 1. export-vba.ps1 / export-vba.bat

`.xlsm`ファイルから全VBAコンポーネントを自動エクスポートして`.bas/.cls/.frm`ファイルに出力します。

**使用方法（推奨：バッチファイル）:**

文字化けを防ぐため、バッチファイルを使用することを推奨します：

```cmd
.\scripts\export-vba.bat
```

**使用方法（対話式：PowerShell直接実行）:**

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\export-vba.ps1
```

実行すると、以下のプロンプトが表示されます：
- Excelファイル（.xlsm）のパスを入力
- 出力ディレクトリを入力
- 設定確認と実行確認

**使用方法（パラメータ指定）:**

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\export-vba.ps1 `
  -XlsmPath ".\蛇腹(UI修正版).xlsm" `
  -OutDir ".\excel\蛇腹_UI修正版\vba"
```

**出力されるファイル:**
- 標準モジュール → `.bas`
- クラス/ThisWorkbook/Sheet → `.cls`
- UserForm → `.frm` と `.frx`（自動で付く）

**機能:**
- 既存の出力ファイルを自動削除（Git差分を綺麗にする）
- ファイル名の安全化（不正な文字を`_`に置換）
- COMオブジェクトの適切な解放（Excelプロセス残り対策）

### 2. import-vba.ps1 / import-vba.bat

`.bas/.cls/.frm`ファイルから`.xlsm`ファイルにVBAコンポーネントをインポート（復元）します。

**使用方法（推奨：バッチファイル）:**

文字化けを防ぐため、バッチファイルを使用することを推奨します：

```cmd
.\scripts\import-vba.bat
```

**使用方法（対話式：PowerShell直接実行）:**

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\import-vba.ps1
```

実行すると、以下のプロンプトが表示されます：
- Excelファイル（.xlsm）のパスを入力
- VBAファイルが格納されているディレクトリを入力
- 設定確認と実行確認

**使用方法（パラメータ指定）:**

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\import-vba.ps1 `
  -XlsmPath ".\蛇腹(UI修正版).xlsm" `
  -VbaDir ".\excel\蛇腹_UI修正版\vba"
```

**機能:**
- 既存のコンポーネントを自動削除してからインポート（更新処理）
- 変更を自動保存
- COMオブジェクトの適切な解放

## Git運用のコツ

### ディレクトリ構造

出力フォルダを固定することを推奨します：

```
excel/
  └── <ブック名>/
      └── vba/
          ├── Module1.bas
          ├── Class1.cls
          ├── ThisWorkbook.cls
          ├── Sheet1.cls
          ├── UserForm1.frm
          └── UserForm1.frx
```

### 重要な注意事項

1. **`.frm`と`.frx`はセットでコミット**: UserFormは`.frm`（テキスト）と`.frx`（バイナリ）の両方が必要です。片方欠けると復元が崩れます。

2. **`.gitattributes`で改行を統一**: 差分が安定します。既に`.gitattributes`に設定済みです。

3. **`.xlsm`ファイルはバイナリ**: `.gitattributes`で`*.xlsm binary`として扱われます。大きなファイルの場合はGit LFSの使用を検討してください。

## テスト方法

### エクスポートの確認

1. UserFormがあるブックで実行
2. `vba/`ディレクトリに`.frm`と`.frx`が両方出力されることを確認
3. `.cls`に`ThisWorkbook`や`Sheet1`が出力されることを確認（ドキュメントモジュールも拾えている）

### インポートの確認

1. エクスポートしたVBAファイルを編集
2. `import-vba.ps1`でインポート
3. Excelで開いて変更が反映されていることを確認

## トラブルシューティング

### 権限エラーが発生する場合

- Excelの設定で「VBA プロジェクト オブジェクト モデルへの信頼アクセス」がONになっているか確認
- Excelが開いている場合は閉じてから再実行

### Excelプロセスが残る場合

- スクリプトはCOMオブジェクトの解放処理を含んでいますが、まれにプロセスが残ることがあります
- タスクマネージャーで`EXCEL.EXE`プロセスを確認し、必要に応じて終了してください

### ファイル名に不正な文字が含まれる場合

- スクリプトは自動的に`\ / : * ? " < > |`を`_`に置換します
- 元のモジュール名にこれらの文字が含まれている場合は注意してください

## 実行例

### 対話式実行（推奨：バッチファイル使用）

文字化けを防ぐため、バッチファイルを使用することを推奨します：

```cmd
# エクスポート（対話式）
.\scripts\export-vba.bat

# インポート（対話式）
.\scripts\import-vba.bat
```

### 対話式実行（PowerShell直接実行）

```powershell
# エクスポート（対話式）
powershell -ExecutionPolicy Bypass -File .\scripts\export-vba.ps1

# インポート（対話式）
powershell -ExecutionPolicy Bypass -File .\scripts\import-vba.ps1
```

実行例の出力：
```
=== Excel VBA エクスポートツール ===

Excelファイル（.xlsm）のパスを入力してください:
例: .\蛇腹(UI修正版).xlsm または フルパス
XlsmPath: .\蛇腹(UI修正版).xlsm

出力ディレクトリを入力してください:
例: .\excel\蛇腹_UI修正版\vba
OutDir: .\excel\蛇腹_UI修正版\vba

設定確認:
  Excelファイル: C:\Temp\multi-source-knowledge-base\蛇腹(UI修正版).xlsm
  出力先: C:\Temp\multi-source-knowledge-base\excel\蛇腹_UI修正版\vba

実行しますか？ (Y/N): Y

処理を開始します...

✓ Exported: Module1 -> C:\Temp\...\vba\Module1.bas
✓ Exported: ThisWorkbook -> C:\Temp\...\vba\ThisWorkbook.cls
...

エクスポートが完了しました！
```

### パラメータ指定実行

```powershell
# エクスポート（パラメータ指定）
powershell -ExecutionPolicy Bypass -File .\scripts\export-vba.ps1 `
  -XlsmPath ".\蛇腹(UI修正版).xlsm" `
  -OutDir ".\excel\蛇腹_UI修正版\vba"

# インポート（パラメータ指定）
powershell -ExecutionPolicy Bypass -File .\scripts\import-vba.ps1 `
  -XlsmPath ".\蛇腹(UI修正版).xlsm" `
  -VbaDir ".\excel\蛇腹_UI修正版\vba"
```

