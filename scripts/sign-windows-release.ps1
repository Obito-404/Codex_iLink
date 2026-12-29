[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string] $ExecutablePath,

  [string] $ChecksumPath = "$ExecutablePath.sha256",

  [switch] $IfConfigured
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$resolvedExecutable = (Resolve-Path -LiteralPath $ExecutablePath).Path
if ($IfConfigured -and [string]::IsNullOrEmpty($env:WINDOWS_SIGNING_PFX_BASE64) -and
    [string]::IsNullOrEmpty($env:WINDOWS_SIGNING_PFX_PASSWORD)) {
  $actual = Get-AuthenticodeSignature -LiteralPath $resolvedExecutable
  if ($actual.Status -ne [System.Management.Automation.SignatureStatus]::NotSigned -or
      $null -ne $actual.SignerCertificate) {
    throw "Expected an unsigned SEA executable. Authenticode status $($actual.Status)."
  }
  Write-Warning "Windows executable is unsigned. Windows may report an unknown publisher."
  if ($env:GITHUB_OUTPUT) { Add-Content -LiteralPath $env:GITHUB_OUTPUT -Value 'authenticode=unsigned' }
  return
}
if ([string]::IsNullOrWhiteSpace($env:WINDOWS_SIGNING_PFX_BASE64) -or
    [string]::IsNullOrWhiteSpace($env:WINDOWS_SIGNING_PFX_PASSWORD)) {
  throw "Signing requires both WINDOWS_SIGNING_PFX_BASE64 and WINDOWS_SIGNING_PFX_PASSWORD."
}

$certificate = $null
try {
  $pfxBytes = [Convert]::FromBase64String($env:WINDOWS_SIGNING_PFX_BASE64)
  $certificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new(
    $pfxBytes,
    $env:WINDOWS_SIGNING_PFX_PASSWORD,
    [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
  )
  if (-not $certificate.HasPrivateKey) {
    throw "The Authenticode PFX does not include a private key."
  }

  $signature = Set-AuthenticodeSignature `
    -FilePath $resolvedExecutable `
    -Certificate $certificate `
    -HashAlgorithm SHA256 `
    -TimestampServer "http://timestamp.digicert.com"
  if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
    throw "Authenticode signing failed with status $($signature.Status)."
  }
  $actual = Get-AuthenticodeSignature -LiteralPath $resolvedExecutable
  if ($actual.Status -ne [System.Management.Automation.SignatureStatus]::Valid -or
      $actual.SignerCertificate.Thumbprint -ne $certificate.Thumbprint) {
    throw "The signed executable failed verification against the configured certificate."
  }

  $hash = (Get-FileHash -LiteralPath $resolvedExecutable -Algorithm SHA256).Hash.ToLowerInvariant()
  $fileName = Split-Path -Leaf $resolvedExecutable
  $checksumContent = "$hash  $fileName`n"
  [System.IO.File]::WriteAllText(
    [System.IO.Path]::GetFullPath($ChecksumPath),
    $checksumContent,
    [System.Text.UTF8Encoding]::new($false)
  )
  if ($env:GITHUB_OUTPUT) { Add-Content -LiteralPath $env:GITHUB_OUTPUT -Value 'authenticode=signed' }
  Write-Output "Authenticode signature valid. SHA-256 regenerated: $hash"
}
finally {
  if ($null -ne $certificate) {
    $certificate.Dispose()
  }
}
