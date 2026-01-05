param(
  [Parameter(Mandatory=$false)][string]$XlsmPath,
  [Parameter(Mandatory=$false)][string]$VbaDir
)

# UTF-8エンコーディング設定（文字化け対策）
try {
  # コンソールコードページをUTF-8に変更
  $OutputEncoding = [System.Text.Encoding]::UTF8
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  [Console]::InputEncoding = [System.Text.Encoding]::UTF8
  
  # コードページを変更（cmd経由）
  $codePage = cmd /c "chcp 65001"
  # コンソールバッファをクリアして再描画
  [Console]::Clear()
} catch {
  # エラーが発生しても続行
}

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Ensure-Dir($p) {
  if (!(Test-Path $p)) { 
    throw "Directory does not exist: $p"
  }
}

# Interactive input
Write-Host "=== Excel VBA Import Tool ===" -ForegroundColor Cyan
Write-Host ""

# XlsmPath input
if ([string]::IsNullOrEmpty($XlsmPath)) {
  Write-Host "Enter the path to the Excel file (.xlsm):" -ForegroundColor Yellow
  Write-Host "Example: .\workbook.xlsm or full path" -ForegroundColor Gray
  $XlsmPath = Read-Host "XlsmPath"
  
  if ([string]::IsNullOrWhiteSpace($XlsmPath)) {
    Write-Host "Error: Path is not entered." -ForegroundColor Red
    exit 1
  }
}

# VbaDir input
if ([string]::IsNullOrEmpty($VbaDir)) {
  Write-Host ""
  Write-Host "Enter the directory containing VBA files:" -ForegroundColor Yellow
  Write-Host "Example: .\excel\workbook\vba" -ForegroundColor Gray
  $VbaDir = Read-Host "VbaDir"
  
  if ([string]::IsNullOrWhiteSpace($VbaDir)) {
    Write-Host "Error: VBA directory is not entered." -ForegroundColor Red
    exit 1
  }
}

Write-Host ""
Write-Host "Configuration:" -ForegroundColor Green
Write-Host "  Excel file: $XlsmPath" -ForegroundColor White
Write-Host "  VBA directory: $VbaDir" -ForegroundColor White
Write-Host ""

# Confirmation prompt
$confirm = Read-Host "Execute? (Y/N)"
if ($confirm -ne "Y" -and $confirm -ne "y") {
  Write-Host "Cancelled." -ForegroundColor Yellow
  exit 0
}

Write-Host ""
Write-Host "Starting import..." -ForegroundColor Cyan
Write-Host ""

try {
  $XlsmPath = (Resolve-Path $XlsmPath).Path
} catch {
  Write-Host "Error: Excel file not found: $XlsmPath" -ForegroundColor Red
  exit 1
}

# Validate file extension
if (-not $XlsmPath.EndsWith('.xlsm', [System.StringComparison]::OrdinalIgnoreCase)) {
  Write-Host "Warning: File extension is not .xlsm" -ForegroundColor Yellow
  Write-Host "  File: $XlsmPath" -ForegroundColor Gray
  $continue = Read-Host "Continue anyway? (Y/N)"
  if ($continue -ne "Y" -and $continue -ne "y") {
    Write-Host "Cancelled." -ForegroundColor Yellow
    exit 0
  }
}

try {
  Ensure-Dir $VbaDir
  $VbaDir = (Resolve-Path $VbaDir).Path
} catch {
  Write-Host "Error: VBA directory not found: $VbaDir" -ForegroundColor Red
  exit 1
}

$excel = $null
$wb = $null

try {
  $excel = New-Object -ComObject Excel.Application
  $excel.Visible = $false
  $excel.DisplayAlerts = $false

  $wb = $excel.Workbooks.Open($XlsmPath, $false, $false)  # ReadOnly=false

  $vbproj = $wb.VBProject
  $components = $vbproj.VBComponents

  # VBAファイルを取得
  $vbaFiles = Get-ChildItem -Path $VbaDir -File -Include *.bas,*.cls,*.frm -ErrorAction SilentlyContinue

  foreach ($file in $vbaFiles) {
    $name = [System.IO.Path]::GetFileNameWithoutExtension($file.Name)
    $ext = $file.Extension.ToLower()

    try {
      # 既存コンポーネントを削除（存在する場合）
      $existing = $null
      foreach ($c in $components) {
        if ($c.Name -eq $name) {
          $existing = $c
          break
        }
      }

      if ($existing -ne $null) {
        $components.Remove($existing) | Out-Null
        Write-Host "  Removed existing component: $name" -ForegroundColor Yellow
      }

      # 新しいコンポーネントをインポート
      $components.Import($file.FullName) | Out-Null
      Write-Host "[OK] Imported: $($file.Name) -> $name" -ForegroundColor Green
    } catch {
      Write-Warning "[FAIL] Failed to import $($file.Name): $($_.Exception.Message)"
    }
  }

  # Save changes
  $wb.Save()
  Write-Host ""
  Write-Host "Import completed!" -ForegroundColor Green
  Write-Host "Saved to: $XlsmPath" -ForegroundColor Cyan

} finally {
  if ($wb -ne $null) { $wb.Close($true) | Out-Null }
  if ($excel -ne $null) { $excel.Quit() | Out-Null }

  # COM解放（Excelプロセス残り対策）
  if ($components -ne $null) { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($components) }
  if ($vbproj -ne $null)     { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($vbproj) }
  if ($wb -ne $null)         { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($wb) }
  if ($excel -ne $null)      { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($excel) }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}

