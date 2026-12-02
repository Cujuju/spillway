# Restarts a dev app through its Start Menu link. It detaches first, so the app comes back even if the caller exits.
# The link's working directory is the repo; its arguments identify the launcher that is running the app.
param(
    # Link path under the Start Menu Programs folder, without ".lnk" (e.g. "Dev\MyApp").
    [Parameter(Mandatory)][string]$Link,
    # Time the caller's graceful quit gets before the app is force-stopped.
    [int]$GraceSeconds = 0,
    [switch]$Detached
)
$ErrorActionPreference = 'Stop'
# Covers a dev command draining and releasing locked binaries after its app exits.
$exitTimeoutSeconds = 60
$pollMs = 500
$path = Join-Path ([Environment]::GetFolderPath('Programs')) "$Link.lnk"
$log = Join-Path $env:TEMP "$($Link -replace '[\\/ ]', '-')-restart.log"
if (-not (Test-Path -LiteralPath $path)) { throw "Start Menu link not found: $path" }

if (-not $Detached) {
    $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"",
        '-Link', "`"$Link`"", '-GraceSeconds', $GraceSeconds, '-Detached')
    Start-Process powershell.exe -ArgumentList $argv -WindowStyle Hidden
    "Restarting $Link in the background; log: $log"
    exit 0
}

function Write-Log([string]$Message) { "$(Get-Date -Format s) $Message" | Add-Content -LiteralPath $log }
# A detached run has no console; the log is the only place a failure shows.
trap { Write-Log "failed: $_"; exit 1 }

$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
$repo = $shortcut.WorkingDirectory.TrimEnd('\')
if (-not $repo) { Write-Log "$path has no working directory"; exit 1 }
# conhost's own flag is the only part of the launcher's command line the link adds.
$launcherCommand = $shortcut.Arguments -replace '^--headless\s+', ''

# The repo's Electron (started from the link or a terminal) and the link's launcher processes.
function Get-RunningIds {
    $ids = @(Get-Process electron -ErrorAction Ignore | Where-Object { $_.Path -like "$repo\node_modules\*" } |
        ForEach-Object { $_.Id })
    if ($launcherCommand) {
        $ids += @(Get-CimInstance Win32_Process | Where-Object {
            $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($launcherCommand)
        } | ForEach-Object { $_.ProcessId })
    }
    $ids
}

# Stops each process and its descendants (the dev command, Electron and the app's own children).
function Stop-Tree([int[]]$Roots) {
    $children = @{}
    foreach ($p in Get-CimInstance Win32_Process) { $children[[int]$p.ParentProcessId] += @([int]$p.ProcessId) }
    $queue = [Collections.Generic.Queue[int]]::new([int[]]$Roots)
    $seen = [Collections.Generic.HashSet[int]]::new()
    while ($queue.Count) {
        $id = $queue.Dequeue()
        if ($id -eq $PID -or -not $seen.Add($id)) { continue }
        foreach ($child in @($children[$id])) { if ($child) { $queue.Enqueue($child) } }
        Stop-Process -Id $id -Force -ErrorAction Ignore
    }
}

function Wait-Exit([int]$Seconds) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-RunningIds) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds $pollMs }
    -not (Get-RunningIds)
}

Write-Log "restart requested for $repo"
if (-not (Wait-Exit $GraceSeconds)) {
    Write-Log 'force-stopping the app and its launcher'
    Stop-Tree @(Get-RunningIds)
}
if (-not (Wait-Exit $exitTimeoutSeconds)) {
    Write-Log "still running after $exitTimeoutSeconds s (ids: $((Get-RunningIds) -join ', ')); not relaunching"
    exit 1
}
Start-Process -FilePath $path
Write-Log 'relaunched from the Start Menu link'
