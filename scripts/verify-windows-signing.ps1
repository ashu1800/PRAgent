param(
    [Parameter(Mandatory)][string]$Msi,
    [Parameter(Mandatory)][string]$Setup,
    [Parameter(Mandatory)][string]$Cli
)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($env:WINDOWS_PUBLISHER)) {
    throw 'Missing WINDOWS_PUBLISHER'
}
foreach ($file in @($Msi, $Setup, $Cli)) {
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode') {
        throw "Invalid Authenticode signature on $file ($($signature.Status))"
    }
    if (!$signature.TimeStamperCertificate) {
        throw "Missing Authenticode timestamp on $file"
    }
    $publisher = $signature.SignerCertificate.GetNameInfo('SimpleName', $false)
    if ($publisher -cne $env:WINDOWS_PUBLISHER) {
        throw "Unexpected Authenticode publisher on $file ($publisher)"
    }
    Write-Host "Verified timestamped Authenticode signature on $file ($publisher)"
}
