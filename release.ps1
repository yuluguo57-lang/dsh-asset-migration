<#
.SYNOPSIS
  One-command release for dsh-asset-migration to GitHub.
.DESCRIPTION
  Check version/login/worktree -> test -> pack -> commit -> push -> tag -> create Release with tgz.
  Transport note: when `git push` cannot reach github.com (corporate networks, blocked 443),
  the script falls back to the GitHub Git Data REST API and publishes the exact local tree
  through gh's token. Branch, tag and Release end up identical either way.
  Requires package.json version to differ from the latest tag, unless -Force is used.
.PARAMETER Notes
  Release notes. Defaults to README.md contents.
.PARAMETER Title
  Release title. Defaults to "DSH asset migration v<version>".
.PARAMETER Force
  Delete the existing remote tag/Release before republishing the same version.
.PARAMETER DryRun
  Check, test and pack only. No commit, tag, push or Release.
.PARAMETER SelfTest
  Exercise the REST API push path against a throwaway branch, then delete it.
  Does not touch main, tags or Releases.
.EXAMPLE
  .\release.ps1 -Notes "Fix workspace mapping"
  .\release.ps1 -DryRun
  .\release.ps1 -SelfTest
#>
[CmdletBinding()]
param(
  [string]$Notes,
  [string]$Title,
  [switch]$Force,
  [switch]$DryRun,
  [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$script:Repo = 'yuluguo57-lang/dsh-asset-migration'
$script:ApiHeaders = $null
$script:Uploaded = @{}
$script:GitTransportOk = $false

function Fail($message) { throw $message }
function Step($message) { Write-Host "==> $message" -ForegroundColor Cyan }
function Note($message) { Write-Host "    $message" -ForegroundColor DarkGray }
function Invoke-Checked {
  param([string]$Exe, [string[]]$Arguments)
  & $Exe @Arguments
  if ($LASTEXITCODE -ne 0) { Fail "$Exe $($Arguments -join ' ') failed with exit $LASTEXITCODE" }
}

function New-TempPath {
  param([string]$Suffix = '.bin')
  return Join-Path ([System.IO.Path]::GetTempPath()) ("dsh-am-" + [guid]::NewGuid().ToString('N') + $Suffix)
}

# Runs a process with a hard timeout so a blocked connection cannot hang the release.
function Invoke-Process {
  param([string]$FileName, [string]$Arguments, [int]$TimeoutMs = 60000, [string]$WorkingDirectory)
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FileName
  $psi.Arguments = $Arguments
  if ($WorkingDirectory) { $psi.WorkingDirectory = $WorkingDirectory }
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $psi.StandardErrorEncoding = New-Object System.Text.UTF8Encoding($false)
  $process = [System.Diagnostics.Process]::Start($psi)
  $stdout = $process.StandardOutput.ReadToEndAsync()
  $stderr = $process.StandardError.ReadToEndAsync()
  if (-not $process.WaitForExit($TimeoutMs)) {
    try { $process.Kill($true) } catch { }
    return [pscustomobject]@{ TimedOut = $true; ExitCode = -1; Out = ''; Err = '' }
  }
  return [pscustomobject]@{ TimedOut = $false; ExitCode = $process.ExitCode; Out = $stdout.Result; Err = $stderr.Result }
}

function Initialize-Api {
  $token = (& gh auth token 2>$null)
  if (-not $token) { Fail 'gh has no token; run gh auth login first' }
  $script:ApiHeaders = @{
    Authorization          = "Bearer $($token.Trim())"
    Accept                 = 'application/vnd.github+json'
    'X-GitHub-Api-Version' = '2022-11-28'
    'User-Agent'           = 'dsh-asset-migration-release'
  }
  $remote = & git remote get-url origin 2>$null
  if ($remote -and ($remote -match 'github\.com[:/](?<slug>[^/]+/[^/]+?)(?:\.git)?/?$')) {
    $script:Repo = $matches['slug']
  }
  Note "API target: $script:Repo"
}

function Invoke-GitHub {
  param([string]$Method, [string]$Path, $Body, [switch]$AllowMissing)
  $request = @{
    Method      = $Method
    Uri         = "https://api.github.com/repos/$script:Repo$Path"
    Headers     = $script:ApiHeaders
    ContentType = 'application/json; charset=utf-8'
    TimeoutSec  = 90
  }
  if ($PSBoundParameters.ContainsKey('Body')) {
    $request.Body = ($Body | ConvertTo-Json -Depth 20 -Compress)
  }
  try {
    return Invoke-RestMethod @request
  } catch {
    $status = $null
    try { $status = [int]$_.Exception.Response.StatusCode } catch { }
    if ($AllowMissing -and $status -eq 404) { return $null }
    Fail "GitHub API $Method $Path failed (HTTP $status): $($_.ErrorDetails.Message)"
  }
}

# Reads raw bytes of a git object through cmd redirection to stay byte-exact.
function Get-GitObjectBytes {
  param([string]$Sha)
  $tmp = New-TempPath
  try {
    $line = [string]::Format('git cat-file blob {0} > "{1}"', $Sha, $tmp)
    & cmd.exe /c $line
    if ($LASTEXITCODE -ne 0) { Fail "git cat-file blob $Sha failed" }
    return [System.IO.File]::ReadAllBytes($tmp)
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
  }
}

# Returns the commit object text (headers + message) exactly as stored.
function Get-GitCommitText {
  param([string]$Sha)
  $tmp = New-TempPath '.txt'
  try {
    $line = [string]::Format('git cat-file commit {0} > "{1}"', $Sha, $tmp)
    & cmd.exe /c $line
    if ($LASTEXITCODE -ne 0) { Fail "git cat-file commit $Sha failed" }
    return [System.IO.File]::ReadAllText($tmp, (New-Object System.Text.UTF8Encoding($false)))
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
  }
}

# Publishes the local HEAD tree to a branch through the Git Data API.
# Byte-exact: blobs come from `git cat-file`, so the remote tree sha equals the local one.
function Push-ViaApi {
  param([string]$Branch)

  $localSha = (& git rev-parse HEAD).Trim()
  $localTree = (& git rev-parse 'HEAD^{tree}').Trim()

  $existing = Invoke-GitHub GET "/git/ref/heads/$Branch" -AllowMissing
  $remoteSha = $null
  if ($existing) { $remoteSha = [string]$existing.object.sha }

  if ($remoteSha -eq $localSha) {
    Note "remote $Branch already at $localSha"
    return $localSha
  }
  if ($remoteSha) {
    $ancestor = Invoke-Process -FileName 'git' -Arguments "merge-base --is-ancestor $remoteSha $localSha" -WorkingDirectory $script:Root
    if ($ancestor.TimedOut -or $ancestor.ExitCode -ne 0) {
      Fail "remote $Branch has commits missing locally ($remoteSha); fetch and merge before releasing"
    }
  }

  $remoteBlobs = @{}
  if ($remoteSha) {
    $remoteTree = Invoke-GitHub GET ('/git/trees/' + $remoteSha + '?recursive=1')
    foreach ($node in $remoteTree.tree) {
      if ($node.type -eq 'blob') { $remoteBlobs[[string]$node.path] = [string]$node.sha }
    }
  }

  $listing = & git ls-tree -r HEAD
  if ($LASTEXITCODE -ne 0) { Fail 'git ls-tree failed' }
  $entries = New-Object System.Collections.Generic.List[object]
  $reused = 0
  $uploaded = 0
  foreach ($line in $listing) {
    if (-not $line) { continue }
    $tab = $line.IndexOf("`t")
    if ($tab -lt 0) { continue }
    $meta = $line.Substring(0, $tab) -split ' '
    $path = $line.Substring($tab + 1)
    if ($meta[1] -ne 'blob') { continue }
    $mode = $meta[0]
    $sha = $meta[2]
    if ($remoteBlobs.ContainsKey($path) -and $remoteBlobs[$path] -eq $sha) {
      $reused++
    } elseif (-not $script:Uploaded.ContainsKey($sha)) {
      $bytes = Get-GitObjectBytes -Sha $sha
      $blob = Invoke-GitHub POST '/git/blobs' @{
        content  = [Convert]::ToBase64String($bytes)
        encoding = 'base64'
      }
      $script:Uploaded[$sha] = [string]$blob.sha
      $uploaded++
    }
    $finalSha = $sha
    if ($script:Uploaded.ContainsKey($sha)) { $finalSha = $script:Uploaded[$sha] }
    $entries.Add(@{ path = $path; mode = $mode; type = 'blob'; sha = $finalSha })
  }

  $treeResult = Invoke-GitHub POST '/git/trees' @{ tree = $entries.ToArray() }
  $treeSha = [string]$treeResult.sha
  if ($treeSha -ne $localTree) {
    Fail "uploaded tree $treeSha does not match local tree $localTree"
  }
  Note "tree $treeSha matches local ($reused unchanged, $uploaded uploaded)"

  $commitText = Get-GitCommitText -Sha $localSha
  $split = $commitText.IndexOf("`n`n")
  if ($split -lt 0) { Fail 'unexpected commit object layout' }
  $message = $commitText.Substring($split + 2)

  $authorName = (& git log -1 --format=%an).Trim()
  $authorEmail = (& git log -1 --format=%ae).Trim()
  $authorDate = (& git log -1 --format=%aI).Trim()
  $committerName = (& git log -1 --format=%cn).Trim()
  $committerEmail = (& git log -1 --format=%ce).Trim()
  $committerDate = (& git log -1 --format=%cI).Trim()

  $parents = @()
  if ($remoteSha) { $parents = @($remoteSha) }
  $commit = Invoke-GitHub POST '/git/commits' @{
    message   = $message
    tree      = $treeSha
    parents   = $parents
    author    = @{ name = $authorName; email = $authorEmail; date = $authorDate }
    committer = @{ name = $committerName; email = $committerEmail; date = $committerDate }
  }
  $newSha = [string]$commit.sha
  Note "commit $newSha"

  if ($remoteSha) {
    Invoke-GitHub PATCH "/git/refs/heads/$Branch" @{ sha = $newSha; force = $true } | Out-Null
  } else {
    Invoke-GitHub POST '/git/refs' @{ ref = "refs/heads/$Branch"; sha = $newSha } | Out-Null
  }
  Note "ref refs/heads/$Branch -> $newSha"
  if ($newSha -ne $localSha) {
    Write-Warning "remote commit $newSha differs from local $localSha (same tree). Run: git fetch origin $Branch; git reset --hard origin/$Branch"
  }
  return $newSha
}

function Remove-RemoteRef {
  param([string]$Ref)
  $current = Invoke-GitHub GET "/git/ref/$Ref" -AllowMissing
  if ($current) { Invoke-GitHub DELETE "/git/refs/$Ref" | Out-Null; Note "deleted $Ref" }
}

function Add-RemoteTagRef {
  param([string]$Tag, [string]$Sha)
  Invoke-GitHub POST '/git/refs' @{ ref = "refs/tags/$Tag"; sha = $Sha } | Out-Null
  Note "ref refs/tags/$Tag -> $Sha"
}

# Tries the normal transport first; a blocked or slow connection is not fatal.
function Try-GitPush {
  param([string[]]$Arguments, [int]$TimeoutMs = 45000)
  Step "git $($Arguments -join ' ')"
  $result = Invoke-Process -FileName 'git' -Arguments ($Arguments -join ' ') -TimeoutMs $TimeoutMs -WorkingDirectory $script:Root
  if ($result.TimedOut) {
    Write-Warning "git $($Arguments -join ' ') timed out after $([int]($TimeoutMs / 1000))s"
    return $false
  }
  if ($result.ExitCode -ne 0) {
    Write-Warning "git $($Arguments -join ' ') failed: $(($result.Err + $result.Out).Trim())"
    return $false
  }
  if ($result.Out.Trim()) { Note $result.Out.Trim() }
  return $true
}

$script:Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location $script:Root
$notesFile = $null
try {
  Step 'Checking tools and worktree'
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail 'git is required' }
  if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { Fail 'gh is required; run gh auth login first' }
  $dirty = & git status --porcelain --untracked-files=no
  if ($dirty) { Fail "Uncommitted changes found; commit them first:`n$dirty" }

  $pkg = Get-Content -Raw -LiteralPath (Join-Path $script:Root 'package.json') | ConvertFrom-Json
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
  Initialize-Api

  if ($SelfTest) {
    Step 'SelfTest: publishing HEAD through the REST API to a throwaway branch'
    $scratch = "release-selftest-$PID"
    $localTree = (& git rev-parse 'HEAD^{tree}').Trim()
    try {
      $sha = Push-ViaApi -Branch $scratch
      $remoteTree = [string](Invoke-GitHub GET "/git/commits/$sha").tree.sha
      if ($remoteTree -ne $localTree) { Fail "SelfTest failed: remote tree $remoteTree != local $localTree" }
      Note "SelfTest OK: branch $scratch carries tree $remoteTree"
    } finally {
      Remove-RemoteRef -Ref "heads/$scratch"
    }
    Write-Host 'SelfTest passed; nothing was released.' -ForegroundColor Green
    return
  }

  if (-not $Notes) { $Notes = Get-Content -Raw -LiteralPath (Join-Path $script:Root 'README.md') }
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
  $tgz = Join-Path $script:Root $tgzName
  if (-not (Test-Path -LiteralPath $tgz)) { Fail "Missing package artifact: $tgz" }
  $hash = (Get-FileHash -LiteralPath $tgz -Algorithm SHA256).Hash
  Step "Artifact $tgzName ($($pack.size) B, SHA256 $hash)"

  if ($DryRun) { Write-Host 'DryRun: skipped commit, tag, push and Release.' -ForegroundColor Yellow; return }

  Step 'Committing pending changes (if any)'
  $pending = & git status --porcelain
  if ($pending) {
    Invoke-Checked git @('add', '-A')
    Invoke-Checked git @('-c', 'core.autocrlf=false', 'commit', '-m', "chore: prepare release $tag")
  }

  if ($Force) {
    Step 'Force: removing old tag and Release'
    if (& gh release view $tag 2>$null) {
      Invoke-Checked gh @('release', 'delete', $tag, '--yes', '--repo', $script:Repo)
    }
    Remove-RemoteRef -Ref "tags/$tag"
    if (& git rev-parse -q --verify "refs/tags/$tag" 2>$null) {
      Invoke-Checked git @('tag', '-d', $tag)
    }
  }

  Step 'Pushing branch main'
  $mainSha = $null
  $script:GitTransportOk = Try-GitPush -Arguments @('push', 'origin', 'HEAD:main')
  if ($script:GitTransportOk) {
    $mainSha = (& git rev-parse HEAD).Trim()
  } else {
    Write-Warning 'git transport unavailable; publishing through the GitHub REST API'
    $mainSha = Push-ViaApi -Branch 'main'
  }

  Step "Tagging $tag"
  Invoke-Checked git @('tag', '-a', $tag, '-m', "Release $tag")
  if ($script:GitTransportOk) {
    $script:GitTransportOk = Try-GitPush -Arguments @('push', 'origin', $tag)
  }
  if (-not $script:GitTransportOk) {
    Remove-RemoteRef -Ref "tags/$tag"
    Add-RemoteTagRef -Tag $tag -Sha $mainSha
  }

  Step 'Creating GitHub Release with package'
  Invoke-Checked gh @('release', 'create', $tag, "$tgzName#$tgzName", '--title', $Title, '--notes-file', $notesFile, '--verify-tag', '--repo', $script:Repo)

  Step 'Release published'
  $url = & gh release view $tag --jq '.url' --repo $script:Repo
  Write-Host "Release: $url"
  Write-Host "SHA256:  $hash"
} finally {
  if ($notesFile -and (Test-Path -LiteralPath $notesFile)) { Remove-Item -LiteralPath $notesFile -Force }
  Pop-Location
}
