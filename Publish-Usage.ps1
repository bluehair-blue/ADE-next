param([Parameter(Mandatory)][string]$InputPath, [string]$DataDirectory = (Join-Path $PSScriptRoot 'data'))
# 사용량 파일 data/usage-<provider>.json을 검사해 원자적으로 쓴다. provider는 settings.json widget.usage의 id다.
$ErrorActionPreference='Stop'
# ConvertFrom-Json -DateKind가 PowerShell 7.5에서 생겼다. 그 전 버전은 시각을 지역 시각으로 바꿔 버린다.
if ($PSVersionTable.PSVersion -lt [version]'7.5') { throw "PowerShell 7.5 이상(pwsh)으로 실행하세요. 지금은 $($PSVersionTable.PSVersion)입니다." }
. (Join-Path $PSScriptRoot 'Control-State.ps1')
$value=Get-Content -Raw -LiteralPath $InputPath | ConvertFrom-Json -DateKind String
if ($value.schemaVersion -ne 1 -or $value.provider -isnot [string] -or $value.provider -cnotmatch '\A[a-z0-9][a-z0-9_-]{0,31}\z') { throw 'Invalid usage provider/schema' }
$kind='subscription'
if ($value.kind -ne $kind -or $value.status -notin @('ok','partial','needs_login','error')) { throw 'Invalid usage kind/status' }
$observed=[DateTimeOffset]::MinValue
if (-not [DateTimeOffset]::TryParse($value.observedAt,[ref]$observed) -or $observed -gt [DateTimeOffset]::Now.AddMinutes(5)) { throw 'Invalid observation time' }
if ($null -eq $value.windows -or $value.windows -isnot [array] -or $value.windows.Count -gt 4) { throw 'Invalid usage windows' }
$windows=@(foreach($window in $value.windows) {
    $percent=[double]$window.usedPercent
    if ($null -eq $window.usedPercent -or -not [double]::IsFinite($percent) -or $percent -lt 0 -or $percent -gt 100 -or [string]::IsNullOrWhiteSpace($window.label)) { throw 'Invalid usage percentage' }
    if ($window.resetAt) { $reset=[DateTimeOffset]::MinValue; if(-not [DateTimeOffset]::TryParse($window.resetAt,[ref]$reset)){throw 'Invalid reset time'} }
    [ordered]@{label=[string]$window.label;usedPercent=$percent;resetAt=$window.resetAt;resetLabel=$window.resetLabel}
})
if ($value.status -eq 'ok' -and -not $windows.Count) { throw 'Missing verified reading' }
if ($value.source -isnot [string] -or $value.source -cnotmatch '\A[a-z0-9_-]{1,64}\z') { throw 'Invalid source' }
if ($value.provider -eq 'claude' -and $value.source -ne 'claude_cli_usage') { throw 'Claude limits require official CLI source' }
if ($value.provider -eq 'agy' -and $value.source -ne 'agy_cli_usage') { throw 'AGY limits require official CLI source' }
if ([string]::IsNullOrWhiteSpace($value.detail) -or $value.detail.Length -gt 300) { throw 'Invalid detail' }
$result=[ordered]@{schemaVersion=1;provider=$value.provider;kind=$kind;status=$value.status;observedAt=$observed.ToString('o');windows=$windows;detail=[string]$value.detail;source=$value.source;checkedAt=[DateTimeOffset]::Now.ToString('o')}
$null=New-Item -ItemType Directory -Path $DataDirectory -Force
$lock=Enter-PriorityLock $DataDirectory
try {
    $path=Join-Path $DataDirectory ('usage-'+$value.provider+'.json')
    $prior=if(Test-Path -LiteralPath $path){Get-Content -Raw -LiteralPath $path | ConvertFrom-Json -DateKind String}else{$null}
    if ($prior -and $prior.observedAt -and [DateTimeOffset]::Parse($prior.observedAt) -gt $observed) { throw 'Refusing older usage reading' }
    if ($prior -and $value.status -in @('needs_login','error')) {
        foreach($field in @('observedAt','windows','detail')) { $result[$field]=$prior.$field }
    }
    Write-PriorityJson $result $path
} finally { $lock.ReleaseMutex();$lock.Dispose() }
[pscustomobject]@{provider=$value.provider;status=$result.status;observedAt=$result.observedAt;published=$true} | ConvertTo-Json -Compress
