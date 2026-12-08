param([string]$DataDirectory=(Join-Path $PSScriptRoot 'data'))
# AGY 구독의 Gemini 사용률을 읽어 data/usage-agy.json에 게시한다. 모델을 부르지 않는다. 켜는 법은 안내/할 일 형식.md의 'AGY 사용량'.
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion -lt [version]'7.5') { throw "PowerShell 7.5 이상(pwsh)으로 실행하세요. 지금은 $($PSVersionTable.PSVersion)입니다." }
. (Join-Path $PSScriptRoot 'Control-State.ps1')
$candidate=Join-Path $env:TEMP ('agy-cli-'+[Guid]::NewGuid().ToString('N')+'.json')
try {
    $null=& node (Join-Path $PSScriptRoot 'cli-usage\read-agy.mjs') $candidate
    $code=$LASTEXITCODE
    if($code -eq 0 -and (Test-Path -LiteralPath $candidate)){
        & (Join-Path $PSScriptRoot 'Publish-Usage.ps1') -InputPath $candidate -DataDirectory $DataDirectory
    }else{
        $status=if($code -eq 2){'needs_login'}else{'error'}
        $detail=if($code -eq 2){'AGY 로그인 필요'}elseif($code -eq 3){'AGY 실행 파일 없음'}else{'CLI 조회 실패'}
        $failure=@{schemaVersion=1;provider='agy';kind='subscription';status=$status;observedAt=[DateTimeOffset]::Now.ToString('o');windows=@();detail=$detail;source='agy_cli_usage'}
        Write-PriorityJson $failure $candidate
        & (Join-Path $PSScriptRoot 'Publish-Usage.ps1') -InputPath $candidate -DataDirectory $DataDirectory
        throw "AGY official CLI usage refresh failed ($detail); last verified value preserved"
    }
} finally {
    Remove-Item -LiteralPath $candidate -Force -ErrorAction SilentlyContinue
}
