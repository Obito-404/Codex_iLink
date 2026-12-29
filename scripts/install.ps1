[CmdletBinding()]
param(
  [ValidateSet("stable", "preview")]
  [string] $Channel = "stable",

  [string] $Version
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Assert-ILinkDownload([string] $Executable, [string] $Checksum) {
  $assetName = Split-Path -Leaf $Executable
  $checksumText = (Get-Content -LiteralPath $Checksum -Raw).Trim()
  $tokens = $checksumText -split "\s+"
  if ($tokens.Count -ne 2 -or $tokens[0] -notmatch "^[a-f0-9]{64}$" -or $tokens[1] -cne $assetName) {
    throw "Release checksum is invalid."
  }
  $expectedHash = $tokens[0].ToLowerInvariant()
  $actualHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Executable).Hash.ToLowerInvariant()
  if ($actualHash -ne $expectedHash) {
    throw "SHA-256 verification failed."
  }

  $signature = Get-AuthenticodeSignature -LiteralPath $Executable
  if ($signature.Status -eq [System.Management.Automation.SignatureStatus]::NotSigned -and
      $null -eq $signature.SignerCertificate) {
    Write-Warning "This executable is unsigned. SHA-256 matched, but Windows cannot verify the publisher."
  } elseif ($signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
    throw "Authenticode verification failed: $($signature.Status)."
  }
}

if ($Channel -eq "preview") {
  if ([string]::IsNullOrWhiteSpace($Version)) {
    throw "Preview installation requires an explicit -Version (for example 0.1.0-rc.4)."
  }
  $previewVersionPattern = '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*$'
  if ($Version -notmatch $previewVersionPattern) {
    throw "Preview -Version must be a prerelease SemVer without the v prefix or +build metadata."
  }
} elseif (-not [string]::IsNullOrWhiteSpace($Version)) {
  throw "-Version is only valid with -Channel preview; stable always installs releases/latest."
}

$repository = "Obito-404/Codex_iLink"
$assetName = "codex-ilink-x86_64-pc-windows-msvc.exe"
$checksumName = "$assetName.sha256"
$releaseBase = if ($Channel -eq "preview") {
  "https://github.com/$repository/releases/download/v$Version"
} else {
  "https://github.com/$repository/releases/latest/download"
}
$installDirectory = Join-Path ([Environment]::GetFolderPath("LocalApplicationData")) "Programs\Codex-iLink"
$destination = Join-Path $installDirectory "ilink.exe"
$downloadDirectory = Join-Path ([IO.Path]::GetTempPath()) "codex-ilink-install-$([Guid]::NewGuid().ToString('N'))"

New-Item -ItemType Directory -Path $downloadDirectory | Out-Null
try {
  $downloadedExecutable = Join-Path $downloadDirectory $assetName
  $downloadedChecksum = Join-Path $downloadDirectory $checksumName
  Write-Host "Downloading Codex iLink..."
  Invoke-WebRequest -UseBasicParsing -Uri "$releaseBase/$assetName" -OutFile $downloadedExecutable
  Invoke-WebRequest -UseBasicParsing -Uri "$releaseBase/$checksumName" -OutFile $downloadedChecksum

  Assert-ILinkDownload -Executable $downloadedExecutable -Checksum $downloadedChecksum

  if (Test-Path -LiteralPath $destination) {
    try {
      & $destination stop | Out-Null
    } catch {
      Write-Warning "The previous Bridge could not be stopped automatically."
    }
  }

  New-Item -ItemType Directory -Path $installDirectory -Force | Out-Null
  $stagedDestination = Join-Path $installDirectory "ilink.exe.new"
  Copy-Item -LiteralPath $downloadedExecutable -Destination $stagedDestination -Force
  Move-Item -LiteralPath $stagedDestination -Destination $destination -Force

  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $pathEntries = @($userPath -split ";" | Where-Object { $_.Trim() })
  if (-not ($pathEntries | Where-Object { $_.TrimEnd("\") -ieq $installDirectory.TrimEnd("\") })) {
    $updatedPath = if ($userPath) { "$installDirectory;$userPath" } else { $installDirectory }
    [Environment]::SetEnvironmentVariable("Path", $updatedPath, "User")
  }
  if (-not (($env:Path -split ";") | Where-Object { $_.TrimEnd("\") -ieq $installDirectory.TrimEnd("\") })) {
    $env:Path = "$installDirectory;$env:Path"
  }

  Write-Host "Codex iLink installed: $destination"
  Write-Host "Next: reopen Codex Desktop and PowerShell, then run 'ilink setup'."
} finally {
  if (Test-Path -LiteralPath $downloadDirectory) {
    Remove-Item -LiteralPath $downloadDirectory -Recurse -Force
  }
}
