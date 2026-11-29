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
.PARAMETER ApiOnly
  Skip `git push` entirely and publish through the REST API. Useful on networks
  that always block port 443 to github.com, and for testing that path.
.EXAMPLE
  .\release.ps1 -Notes "Fix workspace mapping"
  .\release.ps1 -DryRun
  .\release.ps1 -SelfTest
  .\release.ps1 -ApiOnly
#>
[CmdletBinding()]
param(
  [string]$Notes,
  [string]$Title,
  [switch]$Force,
  [switch]$DryRun,
  [switch]$SelfTest,
  [switch]$ApiOnly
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
  param([string]$FileName, [string]$Arguments, [int]$TimeoutMs = 60000, [string]$WorkingDirectory, [hashtable]$Environment)
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FileName
  $psi.Arguments = $Arguments
  if ($WorkingDirectory) { $psi.WorkingDirectory = $WorkingDirectory }
  if ($Environment) {
    foreach ($key in $Environment.Keys) { $psi.EnvironmentVariables[$key] = [string]$Environment[$key] }
  }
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

# Uploads every blob of one commit and returns the tree sha GitHub computed.
# Fails when that sha differs from the local tree, which would mean byte drift.
function Publish-Tree {
  param([string]$Commit, [string]$LocalTree)

  $listing = & git ls-tree -r $Commit
  if ($LASTEXITCODE -ne 0) { Fail "git ls-tree $Commit failed" }
  $entries = New-Object System.Collections.Generic.List[object]
  $uploaded = 0
  foreach ($line in $listing) {
    if (-not $line) { continue }
    $tab = $line.IndexOf("`t")
    if ($tab -lt 0) { continue }
    $meta = $line.Substring(0, $tab) -split ' '
    $path = $line.Substring($tab + 1)
    if ($meta[1] -ne 'blob') {
      Fail "unsupported tree entry ($($meta[1])) at $path"
    }
    $mode = $meta[0]
    $sha = $meta[2]
    if (-not $script:Uploaded.ContainsKey($sha)) {
      $bytes = Get-GitObjectBytes -Sha $sha
      $blob = Invoke-GitHub POST '/git/blobs' @{
        content  = [Convert]::ToBase64String($bytes)
        encoding = 'base64'
      }
      $returned = [string]$blob.sha
      if ($returned -ne $sha) {
        Fail "blob $path was stored as $returned but is $sha locally (line-ending or encoding drift)"
      }
      $script:Uploaded[$sha] = $returned
      $uploaded++
    }
    $entries.Add(@{ path = $path; mode = $mode; type = 'blob'; sha = $sha })
  }

  $treeResult = Invoke-GitHub POST '/git/trees' @{ tree = $entries.ToArray() }
  $treeSha = [string]$treeResult.sha
  if ($treeSha -ne $LocalTree) {
    Fail "uploaded tree $treeSha does not match local tree $LocalTree"
  }
  Note "tree $treeSha ($($entries.Count) files, $uploaded uploaded)"
  return $treeSha
}

# Publishes local commits to a branch through the Git Data API.
# Replays each commit with its original author, committer, dates and message, so the
# remote history keeps the same SHAs as the local one instead of collapsing to one commit.
function Push-ViaApi {
  param([string]$Branch)

  $localSha = (& git rev-parse HEAD).Trim()
  $existing = Invoke-GitHub GET "/git/ref/heads/$Branch" -AllowMissing
  $remoteSha = $null
  if ($existing) { $remoteSha = [string]$existing.object.sha }

  if ($remoteSha -eq $localSha) {
    Note "remote $Branch already at $localSha"
    return $localSha
  }

  $commits = @()
  if ($remoteSha) {
    $ancestor = Invoke-Process -FileName 'git' -Arguments "merge-base --is-ancestor $remoteSha $localSha" -WorkingDirectory $script:Root
    if ($ancestor.TimedOut -or $ancestor.ExitCode -ne 0) {
      Fail "remote $Branch has commits missing locally ($remoteSha); fetch and merge before releasing"
    }
    $commits = @(& git rev-list --reverse --topo-order "$remoteSha..HEAD")
    if ($LASTEXITCODE -ne 0) { Fail "git rev-list $remoteSha..HEAD failed" }
    if (-not $commits) { Fail "no commits between $remoteSha and HEAD" }
    Note "publishing $($commits.Count) commit(s) on top of $remoteSha"
  } else {
    # Branch does not exist yet: replay the whole local history so nothing is lost.
    $commits = @(& git rev-list --reverse --topo-order HEAD)
    if ($LASTEXITCODE -ne 0) { Fail 'git rev-list HEAD failed' }
    Note "branch $Branch does not exist; publishing $($commits.Count) commit(s) of history"
  }

  $published = @{}
  if ($remoteSha) { $published[$remoteSha] = $remoteSha }
  $last = $remoteSha

  foreach ($commit in $commits) {
    $text = Get-GitCommitText -Sha $commit
    $split = $text.IndexOf("`n`n")
    if ($split -lt 0) { Fail "unexpected commit object layout in $commit" }
    $headers = $text.Substring(0, $split)
    $message = $text.Substring($split + 2)

    $treeSha = ([regex]::Match($headers, '(?m)^tree ([0-9a-f]{40})$')).Groups[1].Value
    if (-not $treeSha) { Fail "commit $commit has no tree header" }
    $parentShas = @([regex]::Matches($headers, '(?m)^parent ([0-9a-f]{40})$') | ForEach-Object { $_.Groups[1].Value })

    $apiParents = New-Object System.Collections.Generic.List[string]
    foreach ($p in $parentShas) {
      if ($published.ContainsKey($p)) { $apiParents.Add($published[$p]) }
      elseif (-not $remoteSha) { continue }
      else { Fail "commit $commit has parent $p that is not published; merges cannot be replayed" }
    }

    $publishedTree = Publish-Tree -Commit $commit -LocalTree $treeSha

    $read = { param($format) [string](& git log -1 "--format=$format" $commit) }
    $commitBody = @{
      message   = $message
      tree      = $publishedTree
      parents   = $apiParents.ToArray()
      author    = @{ name = (& $read '%an').Trim(); email = (& $read '%ae').Trim(); date = (& $read '%aI').Trim() }
      committer = @{ name = (& $read '%cn').Trim(); email = (& $read '%ce').Trim(); date = (& $read '%cI').Trim() }
    }
    $created = Invoke-GitHub POST '/git/commits' $commitBody
    $newSha = [string]$created.sha
    $published[$commit] = $newSha
    $last = $newSha
    if ($newSha -eq $commit) {
      Note "commit $newSha (identical to local)"
    } else {
      Note "commit $newSha (local $commit, same tree)"
    }
  }

  if ($existing) {
    Invoke-GitHub PATCH "/git/refs/heads/$Branch" @{ sha = $last; force = $true } | Out-Null
  } else {
    Invoke-GitHub POST '/git/refs' @{ ref = "refs/heads/$Branch"; sha = $last } | Out-Null
  }
  Note "ref refs/heads/$Branch -> $last"

  if ($last -ne $localSha) {
    Write-Warning "remote $Branch is at $last but local HEAD is $localSha (same tree). Run: git fetch origin $Branch; git reset --hard origin/$Branch"
  }
  return $last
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

# Recreates the local annotated tag as a GitHub tag object so the remote tag keeps
# the same sha instead of degrading into a lightweight tag on the commit.
function Publish-TagObject {
  param([string]$Tag)

  $localTagSha = (& git rev-parse "refs/tags/$Tag").Trim()
  $commit = (& git rev-parse "refs/tags/$Tag^{commit}").Trim()

  $tmp = New-TempPath '.txt'
  try {
    $line = [string]::Format('git cat-file tag {0} > "{1}"', $Tag, $tmp)
    & cmd.exe /c $line
    if ($LASTEXITCODE -ne 0) { Fail "git cat-file tag $Tag failed" }
    $text = [System.IO.File]::ReadAllText($tmp, (New-Object System.Text.UTF8Encoding($false)))
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
  }

  $split = $text.IndexOf("`n`n")
  if ($split -lt 0) { Fail "unexpected tag object layout for $Tag" }
  $headers = $text.Substring(0, $split)
  $message = $text.Substring($split + 2)

  $taggerLine = ([regex]::Match($headers, '(?m)^tagger (.+) <(.+)> (\d+) ([+-]\d{4})$'))
  if (-not $taggerLine.Success) { Fail "tag $Tag has no parsable tagger line" }
  $taggerName = $taggerLine.Groups[1].Value
  $taggerEmail = $taggerLine.Groups[2].Value
  $taggerDate = [DateTimeOffset]::FromUnixTimeSeconds([long]$taggerLine.Groups[3].Value).ToOffset(
    [TimeSpan]::FromHours([int]$taggerLine.Groups[4].Value.Substring(0, 3))).ToString('yyyy-MM-ddTHH:mm:sszzz')

  $created = Invoke-GitHub POST '/git/tags' @{
    tag     = $Tag
    message = $message
    object  = $commit
    type    = 'commit'
    tagger  = @{ name = $taggerName; email = $taggerEmail; date = $taggerDate }
  }
  $remoteTagSha = [string]$created.sha
  if ($remoteTagSha -ne $localTagSha) {
    Note "tag object $remoteTagSha (local $localTagSha)"
    Write-Warning "remote tag object differs from local; run: git fetch origin --tags --force"
  } else {
    Note "tag object $remoteTagSha matches local"
  }
  Remove-RemoteRef -Ref "tags/$Tag"
  Add-RemoteTagRef -Tag $Tag -Sha $remoteTagSha
  return $remoteTagSha
}

# Quick TCP probe: a blocked port 443 fails in seconds instead of hanging git for a minute.
function Test-GitHubReachable {
  param([int]$TimeoutMs = 4000, [string]$HostName = 'github.com', [int]$Port = 443)
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $task = $client.ConnectAsync($HostName, $Port)
    if (-not $task.Wait($TimeoutMs)) { return $false }
    if ($task.IsFaulted) { return $false }
    return $client.Connected
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

# Tries the normal transport first; a blocked or slow connection is not fatal.
function Try-GitPush {
  param([string[]]$Arguments, [int]$TimeoutMs = 45000)
  if ($ApiOnly) {
    Note "git $($Arguments -join ' ') skipped (-ApiOnly)"
    return $false
  }
  if (-not $script:Reachable) {
    Note "git $($Arguments -join ' ') skipped (github.com:443 unreachable)"
    return $false
  }
  Step "git $($Arguments -join ' ')"
  # Never let a credential prompt hang the release: fail fast, then fall back to the API.
  $result = Invoke-Process -FileName 'git' -Arguments ($Arguments -join ' ') -TimeoutMs $TimeoutMs -WorkingDirectory $script:Root -Environment @{
    GIT_TERMINAL_PROMPT = '0'
    GCM_INTERACTIVE     = 'never'
    GIT_ASKPASS         = 'echo'
    SSH_ASKPASS         = 'echo'
  }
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
$script:Reachable = $false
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
  $script:Reachable = -not $ApiOnly -and (Test-GitHubReachable)
  if ($script:Reachable) { Note 'git transport: github.com:443 reachable' }
  elseif (-not $ApiOnly) { Write-Warning 'github.com:443 unreachable; publishing through the REST API only' }

  if ($SelfTest) {
    Step 'SelfTest: publishing HEAD through the REST API to a throwaway branch'
    $scratch = "release-selftest-$PID"
    $scratchTag = "selftest-$PID"
    try {
      $sha = Push-ViaApi -Branch $scratch
      $remote = Invoke-GitHub GET "/git/commits/$sha"
      $remoteTree = [string]$remote.tree.sha
      $remoteParents = ($remote.parents | ForEach-Object { [string]$_.sha }) -join ','
      $localTree = (& git rev-parse 'HEAD^{tree}').Trim()
      $localParents = (& git rev-parse 'HEAD^').Trim()
      if ($remoteTree -ne $localTree) { Fail "SelfTest failed: remote tree $remoteTree != local $localTree" }
      if ($remoteParents -ne $localParents) { Fail "SelfTest failed: remote parents [$remoteParents] != local [$localParents]" }
      Note "branch replay OK: tree $remoteTree, parent $remoteParents"

      Step 'SelfTest: recreating an annotated tag object'
      Invoke-Checked git @('tag', '-a', $scratchTag, '-m', "selftest $scratchTag")
      try {
        $localTag = (& git rev-parse "refs/tags/$scratchTag").Trim()
        $remoteTag = Publish-TagObject -Tag $scratchTag
        if ($remoteTag -ne $localTag) { Fail "SelfTest failed: tag object $remoteTag != local $localTag" }
        Note "tag object OK: $remoteTag"
      } finally {
        Remove-RemoteRef -Ref "tags/$scratchTag"
        & git tag -d $scratchTag | Out-Null
      }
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
  $localHead = (& git rev-parse HEAD).Trim()
  $script:GitTransportOk = Try-GitPush -Arguments @('push', 'origin', 'HEAD:main')
  if ($script:GitTransportOk) {
    Note "main -> $localHead"
  } else {
    Write-Warning 'git transport unavailable; publishing through the GitHub REST API'
    $mainSha = Push-ViaApi -Branch 'main'
    # Keep the local remote-tracking ref honest when no fetch is possible.
    Invoke-Checked git @('update-ref', 'refs/remotes/origin/main', $mainSha)
    $remoteMain = [string](Invoke-GitHub GET '/git/ref/heads/main').object.sha
    if ($remoteMain -ne $mainSha) { Fail "remote main is $remoteMain but $mainSha was published" }
    Note "verified refs/heads/main -> $remoteMain"
    $script:GitTransportOk = $false
  }

  Step "Tagging $tag"
  Invoke-Checked git @('tag', '-a', $tag, '-m', "Release $tag")
  if (-not $ApiOnly) {
    $script:GitTransportOk = Try-GitPush -Arguments @('push', 'origin', $tag)
  }
  if (-not $script:GitTransportOk) {
    $tagSha = Publish-TagObject -Tag $tag
    $remoteTag = [string](Invoke-GitHub GET "/git/ref/tags/$tag").object.sha
    if ($remoteTag -ne $tagSha) { Fail "remote tag $tag is $remoteTag but $tagSha was published" }
    Note "verified refs/tags/$tag -> $remoteTag"
  }

  Step 'Creating GitHub Release with package'
  Invoke-Checked gh @('release', 'create', $tag, "$tgzName#$tgzName", '--title', $Title, '--notes-file', $notesFile, '--verify-tag', '--repo', $script:Repo)

  Step 'Release published'
  # gh release view --jq needs --json on recent gh builds; read the same field from the API.
  $release = Invoke-GitHub GET "/releases/tags/$tag"
  $url = [string]$release.html_url
  $asset = @($release.assets) | Where-Object { $_.name -eq $tgzName } | Select-Object -First 1
  if (-not $asset) { Fail "Release $tag has no asset named $tgzName" }
  if ([int64]$asset.size -ne [int64]$pack.size) {
    Fail "uploaded asset is $($asset.size) B but the local package is $($pack.size) B"
  }
  Write-Host "Release: $url"
  Write-Host "Asset:   $($asset.name) ($($asset.size) B)"
  Write-Host "SHA256:  $hash"
} finally {
  if ($notesFile -and (Test-Path -LiteralPath $notesFile)) { Remove-Item -LiteralPath $notesFile -Force }
  Pop-Location
}
