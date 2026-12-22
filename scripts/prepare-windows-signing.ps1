# Configure Tauri's per-binary signing hook, including the NSIS uninstaller.
# Only the release build passes this override to `tauri build`.
$ErrorActionPreference = 'Stop'
$version = '1.0.151'
$expectedHash = '35375a4bc4e1102da729fc3d8d9925f774c3baae6b8b7ff6398d948ca9ab0d8a'
$dir = Join-Path $env:RUNNER_TEMP 'artifact-signing'
$archive = "$dir.zip"
$endpoint = $env:WINDOWS_SIGNING_ENDPOINT
if ($endpoint -notmatch '^https://[a-z0-9]+\.codesigning\.azure\.net/?$') {
    throw 'WINDOWS_SIGNING_ENDPOINT must be an Azure Artifact Signing regional endpoint'
}
$signTool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" |
    Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1
if (!$signTool -or [version]$signTool.Directory.Parent.Name -lt [version]'10.0.22621.0') {
    throw 'Windows SDK 10.0.22621 or later is required for Artifact Signing'
}

Invoke-WebRequest "https://api.nuget.org/v3-flatcontainer/microsoft.artifactsigning.client/$version/microsoft.artifactsigning.client.$version.nupkg" -OutFile $archive
if ((Get-FileHash -Algorithm SHA256 $archive).Hash -ne $expectedHash) {
    throw 'Unexpected Microsoft.ArtifactSigning.Client package digest'
}
Expand-Archive -LiteralPath $archive -DestinationPath $dir -Force
$dlib = (Get-Item (Join-Path $dir 'bin/x64/Azure.CodeSigning.Dlib.dll')).FullName
$metadata = Join-Path $dir 'metadata.json'
@{
    Endpoint = $endpoint
    CodeSigningAccountName = $env:WINDOWS_SIGNING_ACCOUNT
    CertificateProfileName = $env:WINDOWS_CERTIFICATE_PROFILE
    ExcludeCredentials = @('EnvironmentCredential', 'WorkloadIdentityCredential', 'ManagedIdentityCredential',
        'VisualStudioCredential', 'VisualStudioCodeCredential', 'AzurePowerShellCredential',
        'AzureDeveloperCliCredential', 'InteractiveBrowserCredential')
} | ConvertTo-Json | Set-Content -LiteralPath $metadata -Encoding utf8NoBOM

$command = @{
    cmd = $signTool.FullName
    args = @('sign', '/fd', 'SHA256', '/tr', 'http://timestamp.acs.microsoft.com', '/td', 'SHA256',
        '/dlib', $dlib, '/dmdf', $metadata, '%1')
}
New-Item -ItemType Directory -Force 'src-tauri/target' | Out-Null
@{ bundle = @{ windows = @{ signCommand = $command } } } | ConvertTo-Json -Depth 6 |
    Set-Content -LiteralPath 'src-tauri/target/windows-signing.json' -Encoding utf8NoBOM
