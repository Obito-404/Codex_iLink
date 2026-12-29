[CmdletBinding()]
param([Parameter(Mandatory = $true)][string] $Root)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
# A Node child of pwsh can inherit the PowerShell 7 modules in Windows PowerShell 5.
$env:PSModulePath = Join-Path $PSHOME 'Modules'
$env:GITHUB_OUTPUT = Join-Path $Root 'outputs.txt'
$env:WINDOWS_SIGNING_PFX_BASE64 = $null
$env:WINDOWS_SIGNING_PFX_PASSWORD = $null
$exe = Join-Path $Root 'test.exe'
$digest = "$exe.sha256"
[IO.File]::WriteAllText($exe, 'fixture')
$hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
[IO.File]::WriteAllText($digest, "$hash  test.exe")

function Assert-ILinkError([scriptblock] $Action, [string] $Expected) {
  try { & $Action } catch {
    if ($_.Exception.Message -notmatch $Expected) { throw }
    return
  }
  throw "Expected an error matching $Expected"
}

# Exercise the installer's actual verification function without running its
# download, Bridge shutdown, file replacement or user PATH update.
$ast = [scriptblock]::Create([IO.File]::ReadAllText((Resolve-Path 'scripts/install.ps1').Path)).Ast
$verify = $ast.Find({
  param($node)
  $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Assert-ILinkDownload'
}, $false)
. ([scriptblock]::Create($verify.Extent.Text))

function Get-AuthenticodeSignature([string] $LiteralPath) {
  if ($LiteralPath -ne $exe) { throw 'Unexpected signature target' }
  [pscustomobject]@{ Status = $fixtureStatus; SignerCertificate = $fixtureSigner }
}

$fixtureStatus = [System.Management.Automation.SignatureStatus]::NotSigned
$fixtureSigner = $null
$warning = Assert-ILinkDownload $exe $digest 3>&1
if ("$warning" -notmatch 'unsigned') { throw 'Expected unsigned installer warning' }
$warning = & ./scripts/sign-windows-release.ps1 -ExecutablePath $exe -IfConfigured 3>&1
if ("$warning" -notmatch 'unsigned' -or (Get-Content $env:GITHUB_OUTPUT -Raw).Trim() -ne 'authenticode=unsigned') {
  throw 'Missing unsigned release warning or status'
}
Assert-ILinkError { & ./scripts/sign-windows-release.ps1 $exe } 'requires both'
$fixtureSigner = 'unexpected'
Assert-ILinkError { Assert-ILinkDownload $exe $digest } 'verification failed'
$fixtureStatus = [System.Management.Automation.SignatureStatus]::HashMismatch
Assert-ILinkError { Assert-ILinkDownload $exe $digest } 'verification failed'
Assert-ILinkError { & ./scripts/sign-windows-release.ps1 $exe -IfConfigured } 'Expected an unsigned'
$fixtureStatus = [System.Management.Automation.SignatureStatus]::NotTrusted
Assert-ILinkError { Assert-ILinkDownload $exe $digest } 'verification failed'
$fixtureStatus = [System.Management.Automation.SignatureStatus]::Valid
Assert-ILinkDownload $exe $digest
[IO.File]::WriteAllText($digest, "$hash  other.exe")
Assert-ILinkError { Assert-ILinkDownload $exe $digest } 'checksum is invalid'
[IO.File]::WriteAllText($digest, "$hash  test.exe")
[IO.File]::WriteAllText($exe, 'different')
Assert-ILinkError { Assert-ILinkDownload $exe $digest } 'SHA-256 verification failed'

$env:WINDOWS_SIGNING_PFX_BASE64 = 'broken!'
Assert-ILinkError { & ./scripts/sign-windows-release.ps1 $exe -IfConfigured } 'requires both'
$env:WINDOWS_SIGNING_PFX_BASE64 = $null
$env:WINDOWS_SIGNING_PFX_PASSWORD = 'fake'
Assert-ILinkError { & ./scripts/sign-windows-release.ps1 $exe -IfConfigured } 'requires both'
$env:WINDOWS_SIGNING_PFX_BASE64 = 'broken!'
Assert-ILinkError { & ./scripts/sign-windows-release.ps1 $exe -IfConfigured } 'Base64|Base-64|FromBase64String'
if (@(Get-Content $env:GITHUB_OUTPUT).Count -ne 1) { throw 'Failure changed the signing output' }
