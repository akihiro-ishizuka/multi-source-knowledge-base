param(
  [Parameter(Mandatory=$false)][string]$SourceCodeDir,
  [Parameter(Mandatory=$false)][string]$DestRepoRoot,
  [switch]$IncludeXlsmInGit,
  [switch]$DryRun
)

# UTF-8 encoding setup
try {
  $OutputEncoding = [System.Text.Encoding]::UTF8
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  [Console]::InputEncoding = [System.Text.Encoding]::UTF8
  $codePage = cmd /c "chcp 65001"
  [Console]::Clear()
} catch {
  # Continue on error
}

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Resolve-FullPath([string]$p) {
  if ([string]::IsNullOrWhiteSpace($p)) { throw "Path is empty." }
  return (Resolve-Path -LiteralPath $p).Path
}

function Ensure-Dir([string]$p) {
  if (!(Test-Path -LiteralPath $p)) {
    if ($DryRun) { Write-Host "[DRYRUN] mkdir $p" -ForegroundColor Gray }
    else { New-Item -ItemType Directory -Path $p | Out-Null }
  }
}

function Copy-ItemSafe([string]$src, [string]$dst) {
  $dstDir = Split-Path -Parent $dst
  Ensure-Dir $dstDir
  if ($DryRun) { Write-Host "[DRYRUN] copy `"$src`" -> `"$dst`"" -ForegroundColor Gray }
  else { Copy-Item -LiteralPath $src -Destination $dst -Force }
}

function Copy-TreeSafe([string]$srcDir, [string]$dstDir) {
  if (!(Test-Path -LiteralPath $srcDir)) { return }
  Ensure-Dir $dstDir
  if ($DryRun) { Write-Host "[DRYRUN] robocopy `"$srcDir`" `"$dstDir`" /MIR /COPY:DAT" -ForegroundColor Gray }
  else {
    # /MIR makes dst same as src (removes extra files)
    $null = robocopy $srcDir $dstDir /MIR /COPY:DAT /R:2 /W:1 /NFL /NDL /NP
  }
}

function Write-TextFile([string]$path, [string]$content) {
  $dir = Split-Path -Parent $path
  Ensure-Dir $dir
  if ($DryRun) { Write-Host "[DRYRUN] write $path" -ForegroundColor Gray }
  else { [System.IO.File]::WriteAllText($path, $content, [System.Text.UTF8Encoding]::new($false)) }
}

# Interactive input
Write-Host "=== Migrate to Git Layout Tool ===" -ForegroundColor Cyan
Write-Host ""

# SourceCodeDir input
if ([string]::IsNullOrEmpty($SourceCodeDir)) {
  Write-Host "Enter the source code directory path:" -ForegroundColor Yellow
  Write-Host "Example: C:\Temp\...\docs\...\コード" -ForegroundColor Gray
  $SourceCodeDir = Read-Host "SourceCodeDir"
  
  if ([string]::IsNullOrWhiteSpace($SourceCodeDir)) {
    Write-Host "Error: Source directory is not entered." -ForegroundColor Red
    exit 1
  }
}

# DestRepoRoot input
if ([string]::IsNullOrEmpty($DestRepoRoot)) {
  Write-Host ""
  Write-Host "Enter the destination repository root path:" -ForegroundColor Yellow
  Write-Host "Example: C:\Temp\joint-git-repo" -ForegroundColor Gray
  $DestRepoRoot = Read-Host "DestRepoRoot"
  
  if ([string]::IsNullOrWhiteSpace($DestRepoRoot)) {
    Write-Host "Error: Destination directory is not entered." -ForegroundColor Red
    exit 1
  }
}

# IncludeXlsmInGit option
if (-not $IncludeXlsmInGit) {
  Write-Host ""
  Write-Host "Include .xlsm files in Git? (Y/N)" -ForegroundColor Yellow
  Write-Host "  N = .xlsm files will be excluded from Git (recommended)" -ForegroundColor Gray
  $includeXlsm = Read-Host "IncludeXlsmInGit"
  if ($includeXlsm -eq "Y" -or $includeXlsm -eq "y") {
    $IncludeXlsmInGit = $true
  }
}

# DryRun option
if (-not $DryRun) {
  Write-Host ""
  Write-Host "Dry run (preview only, no actual copy)? (Y/N)" -ForegroundColor Yellow
  $dryRunInput = Read-Host "DryRun"
  if ($dryRunInput -eq "Y" -or $dryRunInput -eq "y") {
    $DryRun = $true
  }
}

Write-Host ""
Write-Host "Configuration:" -ForegroundColor Green
Write-Host "  Source directory: $SourceCodeDir" -ForegroundColor White
Write-Host "  Destination root: $DestRepoRoot" -ForegroundColor White
Write-Host "  Include .xlsm in Git: $IncludeXlsmInGit" -ForegroundColor White
Write-Host "  Dry run: $DryRun" -ForegroundColor White
Write-Host ""

# Confirmation prompt
$confirm = Read-Host "Execute? (Y/N)"
if ($confirm -ne "Y" -and $confirm -ne "y") {
  Write-Host "Cancelled." -ForegroundColor Yellow
  exit 0
}

Write-Host ""
Write-Host "Starting migration..." -ForegroundColor Cyan
Write-Host ""

try {
  $srcRoot = Resolve-FullPath $SourceCodeDir
} catch {
  Write-Host "Error: Source directory not found: $SourceCodeDir" -ForegroundColor Red
  exit 1
}

$dstRoot = $DestRepoRoot
if (!(Test-Path -LiteralPath $dstRoot)) { Ensure-Dir $dstRoot }
try {
  $dstRoot = Resolve-FullPath $dstRoot
} catch {
  Write-Host "Error: Cannot resolve destination path: $DestRepoRoot" -ForegroundColor Red
  exit 1
}

Write-Host "Source: $srcRoot" -ForegroundColor Cyan
Write-Host "Dest:   $dstRoot" -ForegroundColor Cyan
Write-Host ""

# --- 1) Create root folders ---
Write-Host "[1/7] Creating directory structure..." -ForegroundColor Yellow
$pythonDir = Join-Path $dstRoot "python"
$unityDir  = Join-Path $dstRoot "unity"
$toolsDir  = Join-Path $dstRoot "tools"
$excelDir  = Join-Path $dstRoot "excel"
$docsDir   = Join-Path $dstRoot "docs"
Ensure-Dir $pythonDir
Ensure-Dir $unityDir
Ensure-Dir $toolsDir
Ensure-Dir $excelDir
Ensure-Dir $docsDir

# --- 2) Copy Python *.py files to python/ ---
Write-Host "[2/7] Copying Python files..." -ForegroundColor Yellow
$pyFiles = Get-ChildItem -LiteralPath $srcRoot -File -Filter "*.py" -ErrorAction SilentlyContinue
if ($pyFiles) {
  $pyCount = 0
  foreach ($f in $pyFiles) {
    $dst = Join-Path $pythonDir $f.Name
    Copy-ItemSafe $f.FullName $dst
    $pyCount++
  }
  Write-Host "  Copied $pyCount Python file(s)" -ForegroundColor Green
} else {
  Write-Host "  No Python files found" -ForegroundColor Gray
}

# --- 3) Copy .bat files to tools/ ---
Write-Host "[3/7] Copying batch files..." -ForegroundColor Yellow
$batFiles = Get-ChildItem -LiteralPath $srcRoot -File -Filter "*.bat" -ErrorAction SilentlyContinue
if ($batFiles) {
  $batCount = 0
  foreach ($f in $batFiles) {
    $dst = Join-Path $toolsDir $f.Name
    Copy-ItemSafe $f.FullName $dst
    $batCount++
  }
  Write-Host "  Copied $batCount batch file(s)" -ForegroundColor Green
} else {
  Write-Host "  No batch files found" -ForegroundColor Gray
}

# --- 4) Copy Unity project to unity/JointProject (only required 3 folders) ---
Write-Host "[4/7] Copying Unity project..." -ForegroundColor Yellow
$srcUnity = Join-Path $srcRoot "JointProject"
$dstUnity = Join-Path $unityDir "JointProject"

if (Test-Path -LiteralPath $srcUnity) {
  $srcAssets         = Join-Path $srcUnity "Assets"
  $srcPackages       = Join-Path $srcUnity "Packages"
  $srcProjectSettings= Join-Path $srcUnity "ProjectSettings"

  $dstAssets          = Join-Path $dstUnity "Assets"
  $dstPackages        = Join-Path $dstUnity "Packages"
  $dstProjectSettings = Join-Path $dstUnity "ProjectSettings"

  Copy-TreeSafe $srcAssets $dstAssets
  Copy-TreeSafe $srcPackages $dstPackages
  Copy-TreeSafe $srcProjectSettings $dstProjectSettings

  # UserSettings is not copied (personal dependency)
  if (Test-Path -LiteralPath (Join-Path $srcUnity "UserSettings")) {
    Write-Host "  Skip: Unity UserSettings (personal settings)" -ForegroundColor Gray
  }
  Write-Host "  Unity project copied" -ForegroundColor Green
} else {
  Write-Host "  Unity project not found (skipped)" -ForegroundColor Gray
}

# --- 5) Copy Excel xlsm files to excel/book (isolated, recommended Git-excluded) ---
Write-Host "[5/7] Copying Excel files..." -ForegroundColor Yellow
$srcXlsm = Get-ChildItem -LiteralPath $srcRoot -File -Filter "*.xlsm" -ErrorAction SilentlyContinue
if ($srcXlsm) {
  $excelBookDir = Join-Path $excelDir "book"
  Ensure-Dir $excelBookDir

  $xlsmCount = 0
  foreach ($f in $srcXlsm) {
    if ($IncludeXlsmInGit) {
      Copy-ItemSafe $f.FullName (Join-Path $excelBookDir $f.Name)
    } else {
      # Copy but will be excluded by .gitignore (as distribution storage)
      Copy-ItemSafe $f.FullName (Join-Path $excelBookDir $f.Name)
    }
    $xlsmCount++
  }
  Write-Host "  Copied $xlsmCount Excel file(s) to excel/book/" -ForegroundColor Green

  # Note about VBA export
  $hint = @"
Excel is recommended to export VBA to .bas/.cls/.frm files
and place them in excel/<bookname>/vba/.
"@
  Write-TextFile (Join-Path $docsDir "excel_vba_note.txt") $hint
} else {
  Write-Host "  No Excel files found" -ForegroundColor Gray
}

# --- 6) Generate .gitignore and .gitattributes ---
Write-Host "[6/7] Generating .gitignore and .gitattributes..." -ForegroundColor Yellow
$gitignore = @"
# --- Unity generated (do not commit) ---
**/Library/
**/Temp/
**/Obj/
**/Build/
**/Builds/
**/Logs/
**/UserSettings/

# --- IDE ---
.vs/
.idea/
*.csproj.user

# --- Python ---
__pycache__/
*.pyc
.venv/
venv/
dist/
build/
*.egg-info/

# --- Outputs (recommend using output/ folder) ---
output/
outputs/
*.pdf
*.step
*.stp
*.iges
*.igs
*.CATDrawing
*.log
*.tmp

# --- Excel temp ---
~$*.xlsm
~$*.xlsx

"@

if (-not $IncludeXlsmInGit) {
  $gitignore += "`n# Excel binary (recommend exclude from Git)`n*.xlsm`n"
}

$gitattributes = @"
# Normalize text line endings for stable diffs
*.py  text eol=lf
*.cs  text eol=lf
*.bat text eol=crlf

# VBA exports (if you add them later)
*.bas text eol=lf
*.cls text eol=lf
*.frm text eol=lf
"@

Write-TextFile (Join-Path $dstRoot ".gitignore") $gitignore
Write-TextFile (Join-Path $dstRoot ".gitattributes") $gitattributes
Write-Host "  Generated .gitignore and .gitattributes" -ForegroundColor Green

# --- 7) Generate minimal README ---
Write-Host "[7/7] Generating README.md..." -ForegroundColor Yellow
$readme = @"
# Joint toolchain (python + unity + excel)

## Layout
- python/ : PDF / Drawing / STL convert / suggestion scripts
- unity/JointProject/ : Unity project (Assets, Packages, ProjectSettings)
- tools/ : bat scripts
- excel/book/ : xlsm (distribution / optional)
- output/ : generated files (ignored)

## Notes
- Unity: commit Assets/, Packages/, ProjectSettings/ and all *.meta files.
- Excel: recommended to export VBA to .bas/.cls/.frm and commit those.
"@
Write-TextFile (Join-Path $dstRoot "README.md") $readme
Write-Host "  Generated README.md" -ForegroundColor Green

Write-Host ""
Write-Host "[OK] Migration completed!" -ForegroundColor Green
Write-Host ""
Write-Host "Next steps:" -ForegroundColor Cyan
Write-Host "  cd `"$dstRoot`"" -ForegroundColor White
Write-Host "  git init" -ForegroundColor White
Write-Host "  git add ." -ForegroundColor White
Write-Host "  git commit -m `"initial import`"" -ForegroundColor White
Write-Host ""

