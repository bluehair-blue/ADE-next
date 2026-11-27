param(
 [Parameter(Position = 0, ValueFromRemainingArguments = $true)][string[]]$Path = @(),
 [string[]]$LiteralPath = @()
)

Add-Type -AssemblyName Microsoft.VisualBasic
# Files over the recycle bin's limit would trigger a permanent-delete prompt instead.
$sizeLimit = 1GB
$handedOff = $false
$failed = $false

$items = @(
 foreach ($p in $Path) {
  $found = @(Get-Item -Path $p -Force -ErrorAction SilentlyContinue)
  if (-not $found) { $found = @(Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue) }
  if ($found) { $found } else { Write-Output "없는 경로: $p" }
 }
 foreach ($p in $LiteralPath) {
  $found = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
  if ($found) { $found } else { Write-Output "없는 경로: $p" }
 }
)

foreach ($item in $items) {
 if ($item -is [string]) { $item; continue }
 if ($item.PSIsContainer) { "폴더는 사용자에게 건넵니다: $($item.FullName)"; $handedOff = $true; continue }
 if ($item.Length -gt $sizeLimit) { "1GB를 넘는 파일은 사용자에게 건넵니다: $($item.FullName)"; $handedOff = $true; continue }
 try {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($item.FullName, 'OnlyErrorDialogs', 'SendToRecycleBin')
  "휴지통으로 보냄: $($item.FullName)"
 } catch {
  "보내지 못함: $($item.FullName): $($_.Exception.Message)"
  $failed = $true
 }
}

if ($handedOff) { exit 3 }
if ($failed) { exit 1 }
