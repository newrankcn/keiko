#requires -Version 5.1
<# Keiko service installer v2: resolves shared channel/manifest metadata and delegates installation to the bundled Node/CLI. #>
[CmdletBinding()]
param(
    [string] $Source,
    [string] $Version,
    [string] $Channel = 'stable',
    [string] $Registry,
    [string] $InstallDir = $(Join-Path $env:LOCALAPPDATA 'KeikoService'),
    [string] $BinDir,
    [string] $DataRoot,
    [switch] $CliOnly,
    [switch] $NoModifyPath
)
$ErrorActionPreference = 'Stop'
$keikoWork = $null
$script:KeikoDefaultSource = 'github'
$script:KeikoDownloadLimit = 16777216L

function Get-KeikoAuthorization([Uri] $Address) {
    # Only explicit Keiko HTTP credentials apply to requests under the download root; never read npmrc or forward auth elsewhere.
    if ($env:KEIKO_REGISTRY_AUTH -and $Address.AbsoluteUri.StartsWith($Registry, [StringComparison]::Ordinal)) {
        return $env:KEIKO_REGISTRY_AUTH
    }
    return $null
}

function Assert-KeikoVersion([string] $Value) {
    # Enforce the same strict SemVer grammar as the release pipeline (no ranges, build metadata, or leading numeric zeros).
    if ($Value.Length -gt 256 -or $Value -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$') { throw 'Specify a complete SemVer without build metadata' }
    $prerelease = $Matches[4]
    if ($prerelease) {
        foreach ($part in $prerelease.Split('.')) {
            if ($part -match '^\d+$' -and $part.Length -gt 1 -and $part.StartsWith('0')) { throw 'Numeric prerelease identifiers must not have leading zeros' }
        }
    }
}

function Resolve-KeikoPresetSource([string] $Name) {
    switch -CaseSensitive ($Name) {
        'github' { return 'https://github.com/newrankcn/keiko/releases/' }
        'newrankcn' { return 'https://niop-github-obj.newrank.cn/keiko/releases/' }
        default { return $null }
    }
}

function Test-KeikoGitHubReleasesSource([string] $Source) {
    return ($Source -cmatch '^https://github\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/releases/$') -and
        ($Source -notlike '*/./*') -and ($Source -notlike '*/../*')
}

function Resolve-KeikoDistributionUrl([string] $Source, [string] $Relative, [string] $Target, [string] $ChannelName, [string] $ResolvedVersion) {
    if (-not (Test-KeikoGitHubReleasesSource $Source)) {
        return $Source + $Relative
    }
    if ($Relative -ceq ($Target + '/channels/' + $ChannelName + '.json')) {
        return $Source + 'download/channels/channel-' + $Target + '-' + $ChannelName + '.json'
    }
    if ($ResolvedVersion -and $Relative -ceq ($Target + '/' + $ResolvedVersion + '/manifest.json')) {
        return $Source + 'download/v' + $ResolvedVersion + '/manifest-' + $Target + '.json'
    }
    if ($ResolvedVersion -and $Relative.StartsWith($Target + '/' + $ResolvedVersion + '/', [StringComparison]::Ordinal)) {
        $assetName = $Relative.Substring(($Target + '/' + $ResolvedVersion + '/').Length)
        return $Source + 'download/v' + $ResolvedVersion + '/' + $assetName
    }
    throw ('Unsupported GitHub Releases object path: ' + $Relative)
}

function Receive-KeikoFile([string] $Address, [string] $Destination, [string] $Accept = 'application/json, */*') {
    $uri = [Uri] $Address
    $clock = [Diagnostics.Stopwatch]::StartNew()
    for ($redirect = 0; $redirect -le 5; $redirect++) {
        if ($clock.Elapsed.TotalMinutes -ge 30) { throw 'Download exceeded total time limit' }
        if ($uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Fragment) { throw 'Downloads require HTTPS without embedded credentials' }
        $request = [Net.HttpWebRequest]::Create($uri)
        $request.AllowAutoRedirect = $false
        $request.Timeout = 30000
        $request.ReadWriteTimeout = 60000
        $request.Accept = $Accept
        $request.UserAgent = 'keiko-installer'
        $auth = Get-KeikoAuthorization $uri
        if ($auth) {
            if ($auth -notmatch '^(Bearer|Basic) [^\s\x00-\x1f\x7f]+$') { throw 'Invalid registry Authorization value' }
            $request.Headers['Authorization'] = $auth
        }
        try { $response = $request.GetResponse() }
        catch [Net.WebException] {
            $status = if ($_.Exception.Response) { [int] $_.Exception.Response.StatusCode } else { 'network failure' }
            if ($_.Exception.Response) { $_.Exception.Response.Close() }
            throw "Download request failed ($status); check source access permissions and availability of the selected release files"
        }
        try {
            if ([int] $response.StatusCode -in @(301, 302, 303, 307, 308)) {
                $location = $response.Headers['Location']
                if (-not $location) { throw 'Redirect has no destination' }
                $uri = New-Object Uri($uri, $location)
                continue
            }
            $inputStream = $response.GetResponseStream()
            $outputStream = [IO.File]::Create($Destination)
            try {
                $buffer = New-Object byte[] 65536
                $total = 0L
                while (($count = $inputStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
                    if ($clock.Elapsed.TotalMinutes -ge 30) { throw 'Download exceeded total time limit' }
                    $total += $count
                    if ($total -gt $script:KeikoDownloadLimit) { throw 'Registry download is too large' }
                    $outputStream.Write($buffer, 0, $count)
                }
            }
            finally { $inputStream.Dispose(); $outputStream.Dispose() }
            return
        } finally { $response.Close() }
    }
    throw 'Too many registry redirects'
}

function Read-KeikoJson([string] $File) {
    try { return [IO.File]::ReadAllText($File, [Text.Encoding]::UTF8) | ConvertFrom-Json }
    catch { throw 'Invalid downloaded JSON metadata' }
}

function Test-KeikoArchive([string] $Archive, [string] $Prefix = '') {
    # Validate archive paths and entry types before extraction; use native loops instead of Where-Object pipes for 10,000+ entries.
    $entries = @(& tar.exe -tf $Archive)
    if ($entries.Count -gt 100000) { throw 'Archive has too many paths' }
    if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect archive paths' }
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in $entries) {
        $name = $entry -replace '^\./', '' -replace '/$', ''
        if (-not $name -or $name -eq '.') { continue }
        if ($name -match '^[\/]|[\\:%<>"|?*\x00-\x1f\x7f]' -or ($Prefix -and $name -ne $Prefix -and -not $name.StartsWith($Prefix + '/')) -or -not $seen.Add($name)) {
            throw 'Archive contains an unsafe or duplicate path'
        }
        foreach ($part in $name.Split('/')) {
            if ($part -eq '' -or $part -eq '.' -or $part -eq '..' -or $part -match '[. ]$|^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)') {
                throw 'Archive contains an unsafe or duplicate path'
            }
        }
    }
    $listing = @(& tar.exe -tvf $Archive)
    if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect archive entry types' }
    foreach ($line in $listing) {
        if ($line -and $line[0] -ne '-' -and $line[0] -ne 'd') {
            throw 'Archive contains a link or special file'
        }
    }
}


try {
    if ($env:OS -ne 'Windows_NT') { throw 'Use install.sh on macOS or Linux' }
    if (-not (Get-Command tar.exe -ErrorAction SilentlyContinue)) { throw 'Windows tar.exe is required' }
    if ($Source -and $Registry) { throw 'Cannot specify both -Source and -Registry' }
    if ($Source) {
        $resolved = Resolve-KeikoPresetSource $Source
        if (-not $resolved) { throw ('Unknown source: ' + $Source + ' (supported: github, newrankcn)') }
        $Registry = $resolved
    } elseif ($Registry) {
        $resolved = Resolve-KeikoPresetSource $Registry
        if ($resolved) { $Registry = $resolved }
    } elseif ($env:KEIKO_REGISTRY) {
        $resolved = Resolve-KeikoPresetSource $env:KEIKO_REGISTRY
        $Registry = if ($resolved) { $resolved } else { $env:KEIKO_REGISTRY }
    } elseif ($env:KEIKO_SOURCE) {
        $resolved = Resolve-KeikoPresetSource $env:KEIKO_SOURCE
        if (-not $resolved) { throw ('Unknown KEIKO_SOURCE: ' + $env:KEIKO_SOURCE + ' (supported: github, newrankcn)') }
        $Registry = $resolved
    } else {
        $resolved = Resolve-KeikoPresetSource $script:KeikoDefaultSource
        if (-not $resolved) { throw ('Unknown default source: ' + $script:KeikoDefaultSource) }
        $Registry = $resolved
    }
    $Registry = $Registry.TrimEnd('/') + '/'
    $uri = [Uri] $Registry
    if ($uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or -not $uri.Host) { throw 'Invalid HTTPS distribution root' }
    $Registry = $uri.AbsoluteUri
    if ($Channel -ceq 'latest') { $Channel = 'stable' }
    if ($Channel -notmatch '^[A-Za-z][A-Za-z0-9._-]{0,127}$') { throw 'Invalid channel' }
    if ($Version) { Assert-KeikoVersion $Version }
    $architecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    try { $architecture = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() } catch { }
    $arch = switch ($architecture.ToUpperInvariant()) { 'AMD64' { 'x64' }; 'X64' { 'x64' }; 'ARM64' { 'arm64' }; default { throw 'Only x64 and ARM64 are supported' } }
    $target = 'win32-' + $arch
    $InstallDir = [IO.Path]::GetFullPath($InstallDir)
    if (-not $BinDir) { $BinDir = Join-Path $InstallDir 'bin' }
    $BinDir = [IO.Path]::GetFullPath($BinDir)
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $keikoWork = Join-Path ([IO.Path]::GetTempPath()) ('keiko-service-install-' + [Guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($keikoWork) | Out-Null
    # Restrict temporary downloads and pinned metadata to the current user account.
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $keikoWork -AclObject $acl
    $expectedManifestDigest = $null
    if (-not $Version) {
        $channelFile = Join-Path $keikoWork 'channel.json'
        $channelUrl = Resolve-KeikoDistributionUrl $Registry ($target + '/channels/' + $Channel + '.json') $target $Channel $null
        Receive-KeikoFile $channelUrl $channelFile
        $pointer = Read-KeikoJson $channelFile
        if ($pointer.schemaVersion -ne 2 -or $pointer.target -cne $target -or $pointer.channel -cne $Channel -or -not $pointer.service) { throw 'Unknown channel format or target' }
        $pointer = $pointer.service
        $Version = $pointer.serviceVersion
        Assert-KeikoVersion $Version
        if ($pointer.manifest.path -cne ($target + '/' + $Version + '/manifest.json') -or $pointer.manifest.sha256 -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid channel manifest identity' }
        $expectedManifestDigest = $pointer.manifest.sha256
    }
    $manifestPath = $target + '/' + $Version + '/manifest.json'
    $manifestFile = Join-Path $keikoWork 'manifest.json'
    $manifestUrl = Resolve-KeikoDistributionUrl $Registry $manifestPath $target $Channel $Version
    Receive-KeikoFile $manifestUrl $manifestFile
    $manifestDigest = (Get-FileHash -LiteralPath $manifestFile -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($expectedManifestDigest -and $manifestDigest -cne $expectedManifestDigest) { throw 'Manifest digest differs from selected channel' }
    $index = Read-KeikoJson $manifestFile
    if ($index.schemaVersion -ne 2 -or $index.target -cne $target -or $index.version -cne $Version -or -not $index.service) { throw 'Unknown platform manifest, version or target' }
    $manifest = $index.service
    if ($manifest.schemaVersion -ne 1 -or $manifest.kind -cne 'service' -or $manifest.target -cne $target -or $manifest.serviceVersion -cne $Version -or
        $manifest.controlProtocol.minimum -ne 1 -or $manifest.controlProtocol.maximum -ne 1 -or @($manifest.artifacts).Count -ne 1) { throw 'Unknown manifest, version, target or protocol' }
    $artifact = $manifest.artifacts[0]
    $archivePath = $target + '/' + $Version + '/keiko-' + $Version + '-' + $target + '.zip'
    if ($artifact.path -cne $archivePath -or $artifact.sha256 -cnotmatch '^[a-f0-9]{64}$' -or $artifact.size -le 0 -or $artifact.size -gt 2147483648L -or
        @($artifact.purpose | Where-Object { $_ -ceq 'install' }).Count -ne 1) { throw 'Invalid full archive identity or purpose' }
    $archive = Join-Path $keikoWork 'service.zip'
    $script:KeikoDownloadLimit = [long] $artifact.size
    Write-Host ("Keiko: downloading $Version ($target)...")
    $archiveUrl = Resolve-KeikoDistributionUrl $Registry $archivePath $target $Channel $Version
    Receive-KeikoFile $archiveUrl $archive 'application/octet-stream, */*'
    if ((Get-Item -LiteralPath $archive).Length -ne $artifact.size -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -cne $artifact.sha256) { throw 'Archive size or digest mismatch' }
    Write-Host 'Keiko: extracting verified archive...'
    Test-KeikoArchive $archive
    $root = Join-Path $keikoWork 'payload'
    [IO.Directory]::CreateDirectory($root) | Out-Null
    & tar.exe -xf $archive -C $root
    if ($LASTEXITCODE -ne 0) { throw 'Complete archive extraction failed' }
    # Archive SHA-256 is already verified; check bundle metadata identity and core entrypoints without hashing 12,000+ files individually.
    $bundleFile = Get-Item -LiteralPath (Join-Path $root 'keiko-service.json') -Force
    if ($bundleFile.PSIsContainer -or ($bundleFile.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $bundleFile.Length -gt 16777216) { throw 'Invalid complete bundle description' }
    $bundle = Read-KeikoJson $bundleFile.FullName
    if ($bundle.schemaVersion -ne 1 -or $bundle.kind -cne 'service' -or $bundle.target -cne $target -or $bundle.serviceVersion -cne $Version -or
        $bundle.node.path -cne 'runtime/node.exe' -or $bundle.cli -cne 'app/dist/cli.js' -or @($bundle.files).Count -eq 0 -or @($bundle.files).Count -gt 100000) { throw 'Invalid complete bundle identity' }
    foreach ($field in @('sourceSha256', 'businessSha256', 'dependencySnapshotSha256')) { if ($bundle.$field -cne $manifest.$field) { throw 'Bundle source identity mismatch' } }
    if ($bundle.ripgrep.path -cne 'app/native-tools/ripgrep/rg.exe') { throw 'Invalid bundled rg entry' }
    foreach ($rel in @('runtime/node.exe', 'app/dist/cli.js', $bundle.ripgrep.path, 'dependency-snapshot.json')) {
        if (-not $rel) { throw 'Bundle lacks mandatory entry path' }
        $stat = Get-Item -LiteralPath (Join-Path $root $rel) -Force
        if ($stat.PSIsContainer -or ($stat.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw ('Invalid core bundle resource: ' + $rel) }
    }
    $selection = @{ source = $Registry; channel = $Channel; manifest = $manifest; manifestPath = $manifestPath; manifestSha256 = $manifestDigest }
    $selectionFile = Join-Path $keikoWork 'selection.json'
    [IO.File]::WriteAllText($selectionFile, ($selection | ConvertTo-Json -Depth 64 -Compress), (New-Object Text.UTF8Encoding($false)))
    $arguments = @((Join-Path $root 'app/dist/cli.js'), '__install-service', '--selection-file', $selectionFile, '--install-dir', $InstallDir, '--bin-dir', $BinDir)
    if ($CliOnly) { $arguments += '--cli-only' }
    if ($DataRoot) { $arguments += @('--data-root', $DataRoot) }
    $nodeEnvironment = @{}
    foreach ($key in @('NODE_OPTIONS', 'NODE_PATH', 'NODE_REPL_EXTERNAL_MODULE')) {
        $nodeEnvironment[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
        [Environment]::SetEnvironmentVariable($key, $null, 'Process')
    }
    try {
        & (Join-Path $root 'runtime/node.exe') @arguments
        if ($LASTEXITCODE -ne 0) { throw 'Service installation did not complete; inspect the retained installation transaction' }
    } finally {
        foreach ($key in $nodeEnvironment.Keys) { [Environment]::SetEnvironmentVariable($key, $nodeEnvironment[$key], 'Process') }
    }
    if (-not $NoModifyPath) {
        $current = [string] [Environment]::GetEnvironmentVariable('Path', 'User')
        if (-not @($current.Split(';') | Where-Object { $_.TrimEnd('\') -ieq $BinDir.TrimEnd('\') }).Count) {
            [Environment]::SetEnvironmentVariable('Path', ($BinDir + ';' + $current), 'User')
        }
        if (-not @($env:PATH.Split(';') | Where-Object { $_.TrimEnd('\') -ieq $BinDir.TrimEnd('\') }).Count) { $env:PATH = $BinDir + ';' + $env:PATH }
    }
    Write-Host ('Keiko command: ' + (Join-Path $BinDir 'keiko.cmd'))
} finally {
    if ($keikoWork -and (Test-Path -LiteralPath $keikoWork)) { Remove-Item -LiteralPath $keikoWork -Recurse -Force }
}
