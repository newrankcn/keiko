#requires -Version 5.1
<# Legacy SEA Windows installer for Keiko; -CliOnly installs only the CLI without starting Gateway. #>
[CmdletBinding()]
param(
    [string] $Version,
    [string] $Channel,
    [string] $Registry = $(if ($env:KEIKO_REGISTRY) { $env:KEIKO_REGISTRY } else { '' }),
    [string] $InstallDir = $(Join-Path $env:LOCALAPPDATA 'Keiko'),
    [string] $BinDir,
    [switch] $NoModifyPath,
    [switch] $CliOnly,
    [string] $DataRoot
)
$ErrorActionPreference = 'Stop'
$keikoWork = $null

function Get-KeikoAuthorization([Uri] $Address) {
    # Match user npmrc per target URL so redirects never forward Authorization headers to another host.
    if ($env:KEIKO_REGISTRY_AUTH -and $Address.AbsoluteUri.StartsWith($Registry, [StringComparison]::Ordinal)) {
        return $env:KEIKO_REGISTRY_AUTH
    }
    $config = if ($env:NPM_CONFIG_USERCONFIG) { $env:NPM_CONFIG_USERCONFIG } else { Join-Path $env:USERPROFILE '.npmrc' }
    if (-not (Test-Path -LiteralPath $config -PathType Leaf)) { return $null }
    $realms = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
    foreach ($line in [IO.File]::ReadAllLines($config)) {
        if ($line -notmatch '^\s*(//[^=]+):(_authToken|_auth|username|_password)\s*=\s*(.*?)\s*$') { continue }
        $realm = $Matches[1].TrimEnd('/') + '/'
        if (-not $realms.ContainsKey($realm)) { $realms[$realm] = @{} }
        $realms[$realm][$Matches[2]] = $Matches[3]
    }
    $target = '//' + $Address.Authority + $Address.AbsolutePath
    $realm = $realms.Keys | Where-Object { $target.StartsWith($_, [StringComparison]::Ordinal) } | Sort-Object Length -Descending | Select-Object -First 1
    if (-not $realm) { return $null }
    $values = $realms[$realm]
    foreach ($key in @($values.Keys)) {
        $value = $values[$key]
        if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
            $value = $value.Substring(1, $value.Length - 2)
        }
        $values[$key] = [regex]::Replace($value, '\$\{([A-Za-z_][A-Za-z0-9_]*)\}', {
            param($match)
            $replacement = [Environment]::GetEnvironmentVariable($match.Groups[1].Value)
            if ($null -eq $replacement) { throw 'An npm authentication environment variable is missing' }
            return $replacement
        })
        if ($values[$key] -match '[\x00-\x1f\x7f]') { throw 'Invalid npm authentication value' }
    }
    if ($values['_authToken']) { return 'Bearer ' + $values['_authToken'] }
    if ($values['_auth']) {
        Assert-KeikoBase64 $values['_auth']
        $null = [Convert]::FromBase64String($values['_auth'])
        return 'Basic ' + $values['_auth']
    }
    if ($values.ContainsKey('username') -and $values.ContainsKey('_password')) {
        Assert-KeikoBase64 $values['_password']
        $password = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($values['_password']))
        if (-not $values['username'] -or $values['username'].Contains(':') -or $password -match '[\x00-\x1f\x7f]') { throw 'Invalid npm username or password' }
        return 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($values['username'] + ':' + $password))
    }
    throw 'The matching npm authentication configuration is incomplete'
}

function Assert-KeikoBase64([string] $Value) {
    if ($Value -notmatch '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$') { throw 'Invalid npm Basic authentication encoding' }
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

function Receive-KeikoFile([string] $Address, [string] $Destination) {
    $uri = [Uri] $Address
    for ($redirect = 0; $redirect -le 5; $redirect++) {
        if ($uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Fragment) { throw 'Downloads require HTTPS without embedded credentials' }
        $request = [Net.HttpWebRequest]::Create($uri)
        $request.AllowAutoRedirect = $false
        $request.Timeout = 120000
        $request.ReadWriteTimeout = 120000
        $request.Accept = 'application/json'
        $auth = Get-KeikoAuthorization $uri
        if ($auth) {
            if ($auth -notmatch '^(Bearer|Basic) [^\s\x00-\x1f\x7f]+$') { throw 'Invalid registry Authorization value' }
            $request.Headers['Authorization'] = $auth
        }
        try { $response = $request.GetResponse() }
        catch [Net.WebException] {
            $status = if ($_.Exception.Response) { [int] $_.Exception.Response.StatusCode } else { 'network failure' }
            if ($_.Exception.Response) { $_.Exception.Response.Close() }
            throw "Registry request failed ($status); check the registry, channel and user .npmrc"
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
                    $total += $count
                    if ($total -gt 536870912) { throw 'Registry download is too large' }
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
    # Validate archive paths and entry types before extraction; reject links, drive letters, and parent traversal.
    $entries = @(& tar.exe -tf $Archive)
    if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect archive paths' }
    $seen = @{}
    foreach ($entry in $entries) {
        $name = $entry -replace '^\./', '' -replace '/$', ''
        if (-not $name -or $name -eq '.') { continue }
        if ($name -match '^[\/]|[\\:<>"|?*\x00-\x1f\x7f]' -or @($name.Split('/') | Where-Object { $_ -eq '' -or $_ -eq '.' -or $_ -eq '..' -or $_ -match '[. ]$|^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)' }).Count -gt 0 -or
            ($Prefix -and $name -ne $Prefix -and -not $name.StartsWith($Prefix + '/')) -or $seen.ContainsKey($name)) {
            throw 'Archive contains an unsafe or duplicate path'
        }
        $seen[$name] = $true
    }
    $listing = @(& tar.exe -tvf $Archive)
    if ($LASTEXITCODE -ne 0 -or @($listing | Where-Object { $_ -notmatch '^[-d]' }).Count -gt 0) {
        throw 'Archive contains a link or special file'
    }
}

try {
    if ($env:OS -ne 'Windows_NT') { throw 'Use install.sh on macOS or Linux' }
    if (-not (Get-Command tar.exe -ErrorAction SilentlyContinue)) { throw 'Windows tar.exe is required' }
    if (-not $Registry) { throw 'Legacy SEA installer requires -Registry <https-url> or KEIKO_REGISTRY (for new installs use scripts/distribution/install.ps1)' }
    $Registry = $Registry.TrimEnd('/') + '/'
    $registryUri = [Uri] $Registry
    if ($registryUri.Scheme -ne 'https' -or $registryUri.UserInfo -or $registryUri.Query -or $registryUri.Fragment) { throw 'Registry must be an HTTPS URL without credentials, query or fragment' }
    $Registry = $registryUri.AbsoluteUri
    if (-not $Channel) {
        $Channel = 'stable'
        if ($Version -match '-([A-Za-z0-9_-]+)') {
            $Channel = $Matches[1]
            if ($Channel -match '^\d+$') { $Channel = 'next' }
        }
    }
    if ($Channel -ceq 'latest') { $Channel = 'stable' }
    if ($Channel -notmatch '^[A-Za-z][A-Za-z0-9._-]{0,127}$') { throw 'Invalid channel' }
    if ($Version) { Assert-KeikoVersion $Version }
    $architecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    try { $architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() } catch { }
    $arch = switch ($architecture.ToUpperInvariant()) { 'AMD64' { 'x64' }; 'X64' { 'x64' }; 'ARM64' { 'arm64' }; default { throw 'Only x64 and ARM64 Windows are supported' } }
    $InstallDir = [IO.Path]::GetFullPath($InstallDir)
    if (-not $BinDir) { $BinDir = Join-Path $InstallDir 'bin' }
    $BinDir = [IO.Path]::GetFullPath($BinDir)
    $expectedCommand = Join-Path $BinDir 'keiko.cmd'
    foreach ($command in @(Get-Command keiko -All -ErrorAction SilentlyContinue)) {
        $owned = (Test-Path -LiteralPath (Join-Path $InstallDir 'installation.json')) -or (Test-Path -LiteralPath (Join-Path $InstallDir 'installation-pending.json'))
        if ($command.CommandType -ne 'Application' -or $command.Source -ine $expectedCommand -or -not $owned) {
            throw "Another keiko command exists; remove it or resolve PATH first: $($command.Name)"
        }
    }
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    [Console]::OutputEncoding = New-Object Text.UTF8Encoding
    $OutputEncoding = [Console]::OutputEncoding
    $keikoWork = Join-Path ([IO.Path]::GetTempPath()) ('keiko-install-' + [Guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $keikoWork
    $metadataFile = Join-Path $keikoWork 'metadata.json'
    if (-not $Version) {
        $tag = if ($Channel -ceq 'stable') { 'latest' } else { $Channel }
        # Read dist-tags from full package metadata for registries that do not serve /package/channel routes.
        Receive-KeikoFile ($Registry + 'keiko') $metadataFile
        $metadata = Read-KeikoJson $metadataFile
        if ($metadata.name -cne 'keiko' -or $metadata.'dist-tags' -isnot [PSCustomObject]) { throw 'Invalid Keiko version metadata' }
        $targetVersion = ($metadata.'dist-tags'.PSObject.Properties | Where-Object { $_.Name -ceq $tag }).Value
        if ($targetVersion -isnot [string]) { throw 'Requested Keiko channel is unavailable' }
        $Version = $targetVersion
        Assert-KeikoVersion $Version
    }
    $packageName = '@keiko/native-win32-' + $arch
    # Select the exact platform package version record so tarball URL and checksum come from the same entry.
    Receive-KeikoFile ($Registry + $packageName.Replace('/', '%2F')) $metadataFile
    $packageMetadata = Read-KeikoJson $metadataFile
    $metadata = $packageMetadata.versions.$Version
    if ($packageMetadata.name -cne $packageName -or -not $metadata -or $metadata.name -cne $packageName -or $metadata.version -cne $Version -or -not $metadata.dist.tarball) { throw 'Platform package metadata does not match' }
    $integrity = @($metadata.dist.integrity -split '\s+')
    $token = $integrity | Where-Object { $_ -like 'sha512-*' } | Select-Object -First 1
    $algorithm = 'SHA512'
    if (-not $token) { $token = $integrity | Where-Object { $_ -like 'sha256-*' } | Select-Object -First 1; $algorithm = 'SHA256' }
    if (-not $token) {
        $algorithm = 'SHA1'
        $expected = $metadata.dist.shasum
        if ($expected -notmatch '^[a-fA-F0-9]{40}$') { throw 'Platform archive checksum is missing' }
        $expected = $expected.ToLowerInvariant()
    } else {
        $expected = $token.Substring($token.IndexOf('-') + 1)
        if ($expected -notmatch '^[A-Za-z0-9+/]+={0,2}$') { throw 'Invalid platform archive checksum' }
    }
    Write-Host "Keiko: preparing $Version (win32-$arch)"
    $archive = Join-Path $keikoWork 'package.tgz'
    Receive-KeikoFile $metadata.dist.tarball $archive
    $hash = [Security.Cryptography.HashAlgorithm]::Create($algorithm)
    $stream = [IO.File]::OpenRead($archive)
    try { $bytes = $hash.ComputeHash($stream) } finally { $stream.Dispose(); $hash.Dispose() }
    $actual = if ($algorithm -eq 'SHA1') { [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant() } else { [Convert]::ToBase64String($bytes) }
    if ($actual -cne $expected) { throw 'Platform archive checksum mismatch' }
    Test-KeikoArchive $archive 'package'
    $outer = Join-Path $keikoWork 'outer'
    $null = New-Item -ItemType Directory -Path $outer
    & tar.exe -xf $archive -C $outer
    if ($LASTEXITCODE -ne 0) { throw 'Cannot extract platform package' }
    $packageRoot = Join-Path $outer 'package'
    $package = Read-KeikoJson (Join-Path $packageRoot 'package.json')
    $distribution = Read-KeikoJson (Join-Path $packageRoot 'artifact\distribution.json')
    if ($package.name -cne $packageName -or $package.version -cne $Version -or $distribution.version -cne $Version -or $distribution.platform -cne 'win32' -or $distribution.arch -cne $arch -or $distribution.archiveSha256 -cnotmatch '^[a-f0-9]{64}$') { throw 'Extracted platform package does not match' }
    $payload = Join-Path $packageRoot 'artifact\payload.tar.gz'
    if ((Get-FileHash -LiteralPath $payload -Algorithm SHA256).Hash.ToLowerInvariant() -cne $distribution.archiveSha256) { throw 'Payload checksum mismatch' }
    Test-KeikoArchive $payload
    $root = Join-Path $keikoWork 'payload'
    $null = New-Item -ItemType Directory -Path $root
    & tar.exe -xf $payload -C $root
    if ($LASTEXITCODE -ne 0) { throw 'Cannot extract native payload' }
    $manifest = Read-KeikoJson (Join-Path $root 'native-manifest.json')
    if ($manifest.version -cne $Version -or $manifest.digest -cne $distribution.digest) { throw 'Native manifest does not match the distribution' }
    $arguments = @('__install-cli', '--install-dir', $InstallDir, '--bin-dir', $BinDir, '--channel', $Channel, '--registry', $Registry, '--json')
    if ($NoModifyPath) { $arguments += '--no-modify-path' }
    if ($CliOnly) { $arguments += '--cli-only' }
    if ($DataRoot) { $arguments += @('--data-root', $DataRoot) }
    $result = & (Join-Path $root 'keiko.exe') @arguments
    if ($LASTEXITCODE -ne 0) { throw "Installation failed: $result" }
    if (-not $NoModifyPath) { $env:PATH = $BinDir + ';' + $env:PATH }
    Write-Host "Keiko $Version installed. Command: $expectedCommand"
    if (-not $CliOnly) {
        $installed = $result | ConvertFrom-Json
        Write-Host ("Gateway: " + $installed.gateway.state)
        if ($installed.gateway.url) { Write-Host ("Local access: " + $installed.gateway.url) }
    }
} catch {
    Write-Error ("Keiko: " + $_.Exception.Message) -ErrorAction Continue
    exit 1
} finally {
    if ($keikoWork -and (Test-Path -LiteralPath $keikoWork)) {
        Remove-Item -LiteralPath $keikoWork -Recurse -Force -ErrorAction SilentlyContinue
    }
}
