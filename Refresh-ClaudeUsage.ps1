param([string]$DataDirectory=(Join-Path $PSScriptRoot 'data'))
# Claude Code 구독의 사용률을 읽어 data/usage-claude.json에 게시한다. 모델을 부르지 않는다. 켜는 법은 안내/할 일 형식.md의 'Claude 사용량'.
$ErrorActionPreference='Stop'
if ($PSVersionTable.PSVersion -lt [version]'7.5') { throw "PowerShell 7.5 이상(pwsh)으로 실행하세요. 지금은 $($PSVersionTable.PSVersion)입니다." }
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'cli-usage\node_modules\@anthropic-ai\claude-agent-sdk'))) { throw "먼저 npm ci --prefix cli-usage를 실행하세요." }
. (Join-Path $PSScriptRoot 'Control-State.ps1')
$candidate=Join-Path $env:TEMP ('claude-cli-'+[Guid]::NewGuid().ToString('N')+'.json')
try {
    $null=& node (Join-Path $PSScriptRoot 'cli-usage\read-claude.mjs') $candidate
    if($LASTEXITCODE -eq 0){
        & (Join-Path $PSScriptRoot 'Publish-Usage.ps1') -InputPath $candidate -DataDirectory $DataDirectory
    }else{
        $failure=@{schemaVersion=1;provider='claude';kind='subscription';status='error';observedAt=[DateTimeOffset]::Now.ToString('o');windows=@();detail='CLI 조회 실패';source='claude_cli_usage'}
        Write-PriorityJson $failure $candidate
        & (Join-Path $PSScriptRoot 'Publish-Usage.ps1') -InputPath $candidate -DataDirectory $DataDirectory
        throw 'Claude official CLI usage refresh failed; last verified value preserved'
    }
} finally {
    Remove-Item -LiteralPath $candidate -Force -ErrorAction SilentlyContinue
}
