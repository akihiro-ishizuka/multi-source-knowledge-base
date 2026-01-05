param(
  [Parameter(Mandatory=$false)][string]$XlsmPath,
  [Parameter(Mandatory=$false)][string]$OutDir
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
  if (!(Test-Path $p)) { New-Item -ItemType Directory -Path $p | Out-Null }
}

# Interactive input
Write-Host "=== Excel VBA Export Tool ===" -ForegroundColor Cyan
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

# OutDir input
if ([string]::IsNullOrEmpty($OutDir)) {
  Write-Host ""
  Write-Host "Enter the output directory:" -ForegroundColor Yellow
  Write-Host "Example: .\excel\workbook\vba" -ForegroundColor Gray
  $OutDir = Read-Host "OutDir"
  
  if ([string]::IsNullOrWhiteSpace($OutDir)) {
    Write-Host "Error: Output directory is not entered." -ForegroundColor Red
    exit 1
  }
}

Write-Host ""
Write-Host "Configuration:" -ForegroundColor Green
Write-Host "  Excel file: $XlsmPath" -ForegroundColor White
Write-Host "  Output base directory: $OutDir" -ForegroundColor White
Write-Host "  (VBA files will be saved in a subfolder named after the Excel file)" -ForegroundColor Gray
Write-Host ""

# Confirmation prompt
$confirm = Read-Host "Execute? (Y/N)"
if ($confirm -ne "Y" -and $confirm -ne "y") {
  Write-Host "Cancelled." -ForegroundColor Yellow
  exit 0
}

Write-Host ""
Write-Host "Starting export..." -ForegroundColor Cyan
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

# Create subdirectory based on Excel file name
$excelFileName = [System.IO.Path]::GetFileNameWithoutExtension($XlsmPath)
# Sanitize folder name (replace invalid characters)
$safeFolderName = $excelFileName -replace '[\\/:*?"<>|]', '_'
$vbaOutDir = Join-Path $OutDir $safeFolderName

Ensure-Dir $OutDir
$OutDir = (Resolve-Path $OutDir).Path
Ensure-Dir $vbaOutDir
$vbaOutDir = (Resolve-Path $vbaOutDir).Path

Write-Host "VBA files will be exported to: $vbaOutDir" -ForegroundColor Cyan
Write-Host ""

$excel = $null
$wb = $null

try {
  $excel = New-Object -ComObject Excel.Application
  $excel.Visible = $false
  $excel.DisplayAlerts = $false

  $wb = $excel.Workbooks.Open($XlsmPath, $false, $true)  # ReadOnly=true

  $vbproj = $wb.VBProject
  $components = $vbproj.VBComponents

  # 既存出力を掃除（Git差分を綺麗にする）
  Get-ChildItem -Path $vbaOutDir -File -Include *.bas,*.cls,*.frm,*.frx -ErrorAction SilentlyContinue | Remove-Item -Force

  foreach ($c in $components) {
    $type = $c.Type
    $name = $c.Name

    # VBComponentType:
    # 1=Standard Module(.bas), 2=Class Module(.cls), 3=MSForm(.frm+.frx),
    # 100=Document(ThisWorkbook/Sheet) -> .clsでexport可能
    $ext = switch ($type) {
      1 { ".bas" }
      2 { ".cls" }
      3 { ".frm" }
      100 { ".cls" }
      default { ".txt" } # 念のため
    }

    # ファイル名の安全化
    $safe = ($name -replace "[\\/:*?`"<>|]", '_')
    $outPath = Join-Path $vbaOutDir ($safe + $ext)

    try {
      $c.Export($outPath)
      Write-Host "[OK] Exported: $name -> $outPath" -ForegroundColor Green
    } catch {
      Write-Warning "[FAIL] Failed: $name ($type) : $($_.Exception.Message)"
    }
  }

  Write-Host ""
  Write-Host "Export completed!" -ForegroundColor Green

} finally {
  if ($wb -ne $null) { $wb.Close($false) | Out-Null }
  if ($excel -ne $null) { $excel.Quit() | Out-Null }

  # COM解放（Excelプロセス残り対策）
  if ($components -ne $null) { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($components) }
  if ($vbproj -ne $null)     { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($vbproj) }
  if ($wb -ne $null)         { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($wb) }
  if ($excel -ne $null)      { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($excel) }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}

