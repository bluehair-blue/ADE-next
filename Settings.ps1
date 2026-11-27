# settings/settings.json을 읽는다. 점으로 불러 쓴다: . (Join-Path <저장소 루트> 'Settings.ps1')
# 규칙은 ADE/src/settings.mjs와 같다(환경변수 → settings.json → 기본값). 한쪽을 고치면 다른 쪽도 고친다.
$script:CodexNextRepoRoot = [IO.Path]::GetFullPath($PSScriptRoot)

function Resolve-CodexNextPath([string]$Value) {
    $text = [Environment]::ExpandEnvironmentVariables($Value)
    if ($text -eq '~' -or $text -match '^~[\\/]') {
        $userHome = if ($env:USERPROFILE) { $env:USERPROFILE } elseif ($env:HOME) { $env:HOME } else { [Environment]::GetFolderPath('UserProfile') }
        $text = $userHome + $text.Substring(1)
    }
    # 드라이브 없이 \로 시작하는 경로는 Node의 path.resolve처럼 저장소의 드라이브에서 푼다.
    if ($text -match '^[\/](?![\/])') { $text = [IO.Path]::GetPathRoot($script:CodexNextRepoRoot).TrimEnd('\') + $text }
    $full = [IO.Path]::GetFullPath([IO.Path]::Combine($script:CodexNextRepoRoot, $text))
    # Node의 path.resolve처럼 드라이브 루트가 아니면 끝의 구분자를 뗀다.
    if ($full.Length -gt 3) { $full = $full.TrimEnd('\', '/') }
    return $full
}

function Get-CodexNextSettingsDir {
    if ($env:CODEXNEXT_SETTINGS_DIR) { return Resolve-CodexNextPath $env:CODEXNEXT_SETTINGS_DIR }
    # node --test로 도는 검사는 지정하지 않으면 사용자의 설정을 읽지 않는다.
    if ($env:NODE_TEST_CONTEXT) { return $null }
    return Join-Path $script:CodexNextRepoRoot 'settings'
}

# Node의 filled와 같다: null과 빈 글자만 빈 값이다. ConvertFrom-Json의 객체는 글자로 바꾸면 빈 글자가 되므로 글자로 비교하지 않는다.
function Test-CodexNextFilled($Value) { if ($Value -is [string]) { return $Value -ne '' } return $null -ne $Value }

function ConvertTo-CodexNextPort($Value, [string]$Source) {
    $port = 0
    if ("$Value" -notmatch '^\d+$' -or -not [int]::TryParse("$Value", [ref]$port) -or $port -gt 65535) {
        throw "${Source}: 포트는 0~65535의 정수여야 합니다."
    }
    return $port
}

function Get-CodexNextSettings {
    $dir = Get-CodexNextSettingsDir
    $file = $null
    if ($dir) {
        $path = Join-Path $dir 'settings.json'
        if (Test-Path -LiteralPath $path -PathType Leaf) {
            try { $file = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json }
            catch { throw "${path}: $($_.Exception.Message)" }
            if ($file -isnot [pscustomobject]) { throw "${path}: 최상위는 객체여야 합니다." }
        }
    }
    $fromFile = { param($name) if ($file -and $file.PSObject.Properties[$name]) { $file.$name } else { $null } }

    $runtimeValue = if (Test-CodexNextFilled $env:ADE_RUNTIME_DIR) { $env:ADE_RUNTIME_DIR } elseif (Test-CodexNextFilled (& $fromFile 'runtimeDir')) { & $fromFile 'runtimeDir' } else { 'runtime' }
    $runtimeDir = Resolve-CodexNextPath $runtimeValue

    $port = if (Test-CodexNextFilled $env:ADE_PORT) { ConvertTo-CodexNextPort $env:ADE_PORT 'ADE_PORT' } elseif (Test-CodexNextFilled (& $fromFile 'port')) { ConvertTo-CodexNextPort (& $fromFile 'port') 'settings.json port' } else { 47950 }

    $ownMcp = if ($dir) { Join-Path $dir 'mcp-config.toml' } else { $null }
    $mcpConfigPath = if (Test-CodexNextFilled $env:ADE_MCP_CONFIG) { Resolve-CodexNextPath $env:ADE_MCP_CONFIG } elseif ($ownMcp -and (Test-Path -LiteralPath $ownMcp -PathType Leaf)) { $ownMcp } else { Join-Path $runtimeDir 'mcp-config.toml' }

    $policyValue = & $fromFile 'policyFile'
    $policyFile = if (Test-CodexNextFilled $policyValue) { Resolve-CodexNextPath $policyValue } else { $null }
    $skillsValue = & $fromFile 'skillsDir'
    $skillsDir = if (Test-CodexNextFilled $skillsValue) { Resolve-CodexNextPath $skillsValue } else { $null }

    return [pscustomobject][ordered]@{
        settingsDir   = $dir
        runtimeDir    = $runtimeDir
        port          = $port
        mcpConfigPath = $mcpConfigPath
        policyFile    = $policyFile
        skillsDir     = $skillsDir
        projects      = Get-CodexNextProjects (& $fromFile 'projects') ([bool]($file -and $file.PSObject.Properties['projects']))
    }
}

function Get-CodexNextText($Value, [string]$Name) {
    if ($Value -isnot [string] -or -not $Value.Trim()) { throw "settings.json ${Name}: 비어 있지 않은 글자여야 합니다." }
    return $Value
}

function Get-CodexNextList($Value, [string]$Name, [scriptblock]$Item) {
    if (-not (Test-CodexNextFilled $Value)) { return , @() }
    if ($Value -isnot [array]) { throw "settings.json ${Name}: 배열이어야 합니다." }
    $out = @()
    for ($i = 0; $i -lt $Value.Count; $i++) { $out += , (& $Item $Value[$i] "$Name[$i]") }
    return , $out
}

# 프로젝트를 찾는 자리. 폴더 목록(roots)은 바로 아래 폴더를, nested에 적은 하위 폴더는 한 단계 더 들어가 그 아래 폴더를 프로젝트로 본다.
function Get-CodexNextProjects($Projects, [bool]$Present) {
    if ($null -eq $Projects -and -not $Present) { $Projects = [pscustomobject]@{} }
    if ($Projects -isnot [pscustomobject]) { throw 'settings.json projects: 객체여야 합니다.' }
    $text = { param($value, $name) Get-CodexNextText $value $name }
    $workspace = if (Test-CodexNextFilled $env:ADE_LIBRARY_ROOT) { $env:ADE_LIBRARY_ROOT } else { $Projects.workspaceRoot }
    $roots = Get-CodexNextList $Projects.roots 'projects.roots' {
        param($entry, $name)
        $root = if ($entry -is [string]) { [pscustomobject]@{ path = $entry } } else { $entry }
        if ($root -isnot [pscustomobject]) { throw "settings.json ${name}: 경로 글자나 {path, category, nested} 객체여야 합니다." }
        $full = Resolve-CodexNextPath (Get-CodexNextText $root.path "$name.path")
        [pscustomobject][ordered]@{
            path     = $full
            category = if (Test-CodexNextFilled $root.category) { Get-CodexNextText $root.category "$name.category" } else { $leaf = Split-Path -Leaf $full; if ($leaf) { $leaf } else { $full } }
            nested   = Get-CodexNextList $root.nested "$name.nested" $text
        }
    }
    $newProjectDir = if (Test-CodexNextFilled $Projects.newProjectDir) { Resolve-CodexNextPath (Get-CodexNextText $Projects.newProjectDir 'projects.newProjectDir') } elseif ($roots.Count) { $roots[0].path } else { $null }
    return [pscustomobject][ordered]@{
        workspaceRoot = if (Test-CodexNextFilled $workspace) { Resolve-CodexNextPath $workspace } else { $null }
        roots         = $roots
        paths         = Get-CodexNextList $Projects.paths 'projects.paths' { param($entry, $name) Resolve-CodexNextPath (Get-CodexNextText $entry $name) }
        newProjectDir = $newProjectDir
        notes         = if (Test-CodexNextFilled $Projects.notes) { Get-CodexNextText $Projects.notes 'projects.notes' } else { $null }
        indexSkip     = Get-CodexNextList $Projects.indexSkip 'projects.indexSkip' $text
    }
}
