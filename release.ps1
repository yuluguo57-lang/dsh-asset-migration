<#
.SYNOPSIS
  One-command release for dsh-asset-migration to GitHub.
.DESCRIPTION
  Check version/login/worktree -> test -> pack -> commit -> tag -> push -> create Release with tgz.
  Requires package.json version to differ from the latest tag, unless -Force is used.
.PARAMETER Notes
  Release notes. Defaults to README.md contents.
.PARAMETER Title
  Release title. Defaults to "DSH asset migration v<version>".
.PARAMETER Force
  Delete the existing remote tag/Release before republishing the same version.
.PARAMETER DryRun
  Check, test and pack only. No commit, tag, push or Release.
.EXAMPLE
  .\release.ps1 -Notes "Fix workspace mapping"
  .\release.ps1 -DryRun
#>
[CmdletBinding()]
param(
  [string]$Notes,
  [string]$Title,
  [switch]$Force,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Fail($message) { throw $message }
function Step($message) { Write-Host "==> $message" -ForegroundColor Cyan }
function Invoke-Checked {
  param([string]$Exe, [string[]]$Arguments)
  & $Exe @Arguments
  if ($LASTEXITCODE -ne 0) { Fail "$Exe $($Arguments -join ' ') failed with exit $LASTEXITCODE" }
}

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location $root
$notesFile = $null
try {
  Step 'Checking tools and worktree'
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail 'git is required' }
  if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { Fail 'gh is required; run gh auth login first' }
  $dirty = & git status --porcelain --untracked-files=no
  if ($dirty) { Fail "Uncommitted changes found; commit them first:`n$dirty" }

  $pkg = Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json
  $version = [string]$pkg.version
  if ($version -notmatch '^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$') { Fail "Invalid version in package.json: $version" }
  $tag = "v$version"

  $remote = & git remote get-url origin 2>$null
  if (-not $remote) { Fail 'No origin remote configured' }
  if ($remote -notmatch 'github\.com[:/]yuluguo57-lang/dsh-asset-migration') {
    Write-Warning "origin is not the expected repository: $remote"
  }
  $login = & gh api user --jq '.login' 2>$null
  if (-not $login) { Fail 'gh is not authenticated; run gh auth login first' }

  $latest = (& git tag --list 'v*' --sort=-v:refname | Select-Object -First 1)
  if ($latest) {
    $ahead = [int](& git rev-list --count "$latest..HEAD")
    if ($tag -eq $latest -and -not $Force) {
      if ($ahead -eq 0) { Fail "No new commits since $latest; nothing to release. Use -Force to republish." }
      Fail "Tag $tag already exists. Bump package.json version or use -Force."
    }
  }
  if (& git rev-parse -q --verify "refs/tags/$tag" 2>$null -and -not $Force) {
    Fail "Local tag $tag exists. Bump version or use -Force."
  }

  Step "Version $version (tag $tag), account $login"
  if (-not $Notes) { $Notes = Get-Content -Raw -LiteralPath (Join-Path $root 'README.md') }
  if (-not $Title) { $Title = "DSH asset migration v$version" }
  $notesFile = Join-Path ([System.IO.Path]::GetTempPath()) "dsh-am-release-notes-$PID.md"
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($notesFile, [string]$Notes, $utf8NoBom)

  Step 'Running tests'
  Invoke-Checked node @('--test')

  Step 'Packing npm tgz'
  $packJson = & npm.cmd pack --json | Out-String
  if ($LASTEXITCODE -ne 0) { Fail "npm pack failed with exit $LASTEXITCODE" }
  $pack = ($packJson | ConvertFrom-Json)[0]
  $tgzName = [string]$pack.filename
  $tgz = Join-Path $root $tgzName
  if (-not (Test-Path -LiteralPath $tgz)) { Fail "Missing package artifact: $tgz" }
  $hash = (Get-FileHash -LiteralPath $tgz -Algorithm SHA256).Hash
  Step "Artifact $tgzName ($($pack.size) B, SHA256 $hash)"

  if ($DryRun) { Write-Host 'DryRun: skipped commit, tag, push and Release.' -ForegroundColor Yellow; return }

  Step 'Committing pending changes (if any)'
  $pending = & git status --porcelain
  if ($pending) {
    Invoke-Checked git @('add', '-A')
    Invoke-Checked git @('commit', '-m', "chore: prepare release $tag")
  }

  if ($Force) {
    Step 'Force: removing old tag and Release'
    if (& gh release view $tag 2>$null) {
      Invoke-Checked gh @('release', 'delete', $tag, '--yes', '--repo', 'yuluguo57-lang/dsh-asset-migration')
    }
    if (& git ls-remote --tags origin "refs/tags/$tag" 2>$null) {
      Invoke-Checked git @('push', 'origin', ":$tag")
      Invoke-Checked git @('tag', '-d', $tag)
    }
  }

  Step 'Tagging and pushing'
  Invoke-Checked git @('tag', '-a', $tag, '-m', "Release $tag")
  Invoke-Checked git @('push', 'origin', 'HEAD:main')
  Invoke-Checked git @('push', 'origin', $tag)

  Step 'Creating GitHub Release with package'
  Invoke-Checked gh @('release', 'create', $tag, "$tgzName#$tgzName", '--title', $Title, '--notes-file', $notesFile, '--verify-tag', '--repo', 'yuluguo57-lang/dsh-asset-migration')

  Step 'Release published'
  $url = & gh release view $tag --jq '.url' --repo 'yuluguo57-lang/dsh-asset-migration'
  Write-Host "Release: $url"
  Write-Host "SHA256:  $hash"
} finally {
  if ($notesFile -and (Test-Path -LiteralPath $notesFile)) { Remove-Item -LiteralPath $notesFile -Force }
  Pop-Location
}
