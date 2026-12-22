# Test dei wrapper veri in processi separati. Gli EXE fixture simulano version/device,
# senza modelli, driver o processi NPU reali. PowerShell 5.1 fornisce il compilatore C#.
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { Write-Host 'ENTRYPOINT_TESTS=SKIP (Windows wrappers)'; exit 0 }
$root = Join-Path ([IO.Path]::GetTempPath()) ('hexagon-entry-tests-' + [guid]::NewGuid().ToString('N'))
$repo = Split-Path $PSScriptRoot -Parent
$checkout = Join-Path $root 'checkout with spaces'
$profile = Join-Path $root 'user profile'
$appdata = Join-Path $root 'local appdata'
$genie = Join-Path $appdata 'GenieX CLI'
$runtime = Join-Path $genie 'llama_cpp'
$bin = Join-Path $profile 'llama-cpp\llama-bin-win-cpu-arm64'
$models = Join-Path $profile '.cache\geniex\models'
$savedProfile = $env:USERPROFILE; $savedAppData = $env:LOCALAPPDATA
$savedMarker = $env:HEXAGON_TEST_MARKER
$savedExit = $env:HEXAGON_TEST_EXIT; $savedFixture = $env:HEXAGON_TEST_FIXTURE
$shell = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
foreach ($path in @($checkout,$runtime,$models)) { [void][IO.Directory]::CreateDirectory($path) }
function Run-Entry([string]$Arguments) {
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $shell; $start.Arguments = $Arguments
    $start.UseShellExecute = $false; $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync(); $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(60000)) { $process.Kill(); throw 'Entry point timed out' }
        $process.WaitForExit()
        return @{ Code=$process.ExitCode; Output=$stdout.Result; Error=$stderr.Result }
    } finally { $process.Dispose() }
}
try {
    foreach ($name in @('launch-hexagon.ps1','launch-hermes.ps1','sync-geniex.ps1')) {
        Copy-Item -LiteralPath (Join-Path $repo $name) -Destination $checkout
    }
    $pluginDistDest = Join-Path $checkout 'plugins\hexagon-runtime\dist'
    $pluginScriptsDest = Join-Path $checkout 'plugins\hexagon-runtime\assets\scripts'
    [void][IO.Directory]::CreateDirectory($pluginDistDest)
    [void][IO.Directory]::CreateDirectory($pluginScriptsDest)
    Copy-Item -Path (Join-Path $repo 'plugins\hexagon-runtime\dist\*') -Destination $pluginDistDest -Recurse -Force
    Copy-Item -Path (Join-Path $repo 'plugins\hexagon-runtime\assets\scripts\*') -Destination $pluginScriptsDest -Recurse -Force
    Copy-Item -LiteralPath (Join-Path $repo 'plugins\hexagon-runtime\assets\hardware-policy.json') -Destination (Join-Path $checkout 'plugins\hexagon-runtime\assets\hardware-policy.json')
    $fixture = Join-Path $root 'fixture.exe'
    Add-Type -TypeDefinition @'
using System;
using System.IO;
public class HexagonExecutableFixture {
    public static int Main(string[] args) {
        if (Array.IndexOf(args, "--version") >= 0) {
            Console.WriteLine("GenieX CLI Version: 0.10.0\nLlamaCPP Runtime Hash: 19cce6919\nversion: 11938 (19cce6919)");
        } else if (Array.IndexOf(args, "--list-devices") >= 0) {
            Console.WriteLine("HTP0 GPUOpenCL");
        } else {
            File.WriteAllText(Environment.GetEnvironmentVariable("HEXAGON_TEST_MARKER"), String.Join("\n", args));
            if (Environment.GetEnvironmentVariable("HEXAGON_TEST_EXIT") == "7") return 7;
        }
        return 0;
    }
}
'@ -OutputAssembly $fixture -OutputType ConsoleApplication
    Copy-Item -LiteralPath $fixture -Destination (Join-Path $genie 'geniex.exe')
    foreach ($name in @('ggml.dll','ggml-hexagon.dll','ggml-opencl.dll','libggml-htp-v81.so','libggml-htp.cat')) {
        [IO.File]::WriteAllText((Join-Path $runtime $name), 'fixture-' + $name)
    }
    # Stub SOLO dei confini esterni; la transazione e il wrapper sono quelli di produzione.
    $overrides = @'
function Get-LlamaReleaseAsset($Commit) { return @{ Commit=$Commit } }
function Get-RuntimeArchive($Asset, $Destination) { [IO.File]::WriteAllText($Destination, 'fixture') }
function Expand-RuntimeArchive($Archive,$Destination) {
    foreach($name in @('llama-server.exe','llama-cli.exe','llama-bench.exe')) { Copy-Item -LiteralPath $env:HEXAGON_TEST_FIXTURE -Destination (Join-Path $Destination $name) }
}
function Assert-Arm64Executable($Path) { } # L'architettura e' provata separatamente con fixture PE in runtime-update.ps1.
function Get-RuntimeProcesses($Directory) { return @() }
'@
    Add-Content -LiteralPath (Join-Path $checkout 'plugins\hexagon-runtime\assets\scripts\runtime-update.psm1') -Value $overrides
    $env:HEXAGON_TEST_FIXTURE = $fixture
    $env:USERPROFILE = $profile; $env:LOCALAPPDATA = $appdata
    $env:HEXAGON_TEST_MARKER = Join-Path $root 'server-started.txt'
    # GGUF minimo ma con teste/KV e contesto validi per il launcher.
    $writer = New-Object IO.BinaryWriter([IO.File]::Create((Join-Path $models 'fixture.gguf')))
    try {
        function Write-String($Writer, [string]$Value) {
            $data = [Text.Encoding]::UTF8.GetBytes($Value); $Writer.Write([uint64]$data.Length); $Writer.Write($data)
        }
        $writer.Write([Text.Encoding]::ASCII.GetBytes('GGUF')); $writer.Write([uint32]3)
        $writer.Write([uint64]0); $writer.Write([uint64]7)
        Write-String $writer 'general.architecture'; $writer.Write([uint32]8); Write-String $writer 'llama'
        foreach ($entry in @(@('general.file_type',2),@('llama.context_length',8192),@('llama.embedding_length',4096),
                             @('llama.block_count',32),@('llama.attention.head_count',32),@('llama.attention.head_count_kv',8))) {
            Write-String $writer $entry[0]; $writer.Write([uint32]4); $writer.Write([uint32]$entry[1])
        }
    } finally { $writer.Dispose() }
    $result = Run-Entry ('-NoProfile -File "' + (Join-Path $checkout 'launch-hexagon.ps1') + '" -ListOnly -Json')
    $inventory = $result.Output | ConvertFrom-Json
    if ($result.Code -ne 0 -or @($inventory.models).Count -ne 1) { throw "JSON inventory failed: $($result.Output) $($result.Error)" }
    $result = Run-Entry ('-NoProfile -File "' + (Join-Path $checkout 'launch-hexagon.ps1') + '" -Mode Router -DryRun -Json')
    $plan = $result.Output | ConvertFrom-Json
    if ($result.Code -ne 0 -or $plan.models[0].alias -ne 'fixture') { throw "JSON preview failed: $($result.Output) $($result.Error)" }
    if (Test-Path (Join-Path $checkout 'hexagon-models.ini')) { throw 'JSON preview wrote the INI' }
    if (Test-Path $env:HEXAGON_TEST_MARKER) { throw 'JSON preview started the server' }
    Write-Host 'PASS JSON inventory and router preview have no filesystem or process side effects'

    $result = Run-Entry ('-NoProfile -File "' + (Join-Path $checkout 'launch-hexagon.ps1') + '" -Mode Router')
    if ($result.Code -ne 0 -or -not (Test-Path $env:HEXAGON_TEST_MARKER)) { throw "First launch failed: $($result.Output) $($result.Error)" }
    if (-not (Test-Path (Join-Path $bin 'hexagon-runtime.json'))) { throw 'First launch skipped installation' }
    Write-Host 'PASS real launcher first boot with absent llama.cpp directory'

    $env:HEXAGON_TEST_EXIT = '7'
    $result = Run-Entry ('-NoProfile -File "' + (Join-Path $checkout 'launch-hexagon.ps1') + '" -Model fixture.gguf')
    if ($result.Code -ne 7) { throw "Direct server exit code lost: $($result.Code) $($result.Output) $($result.Error)" }
    $env:HEXAGON_TEST_EXIT = $savedExit
    Write-Host 'PASS direct launcher propagates server exit code'

    $ps7Shadow = Join-Path $root 'PowerShell\7\Modules\Microsoft.PowerShell.Utility'
    [void][IO.Directory]::CreateDirectory($ps7Shadow)
    [IO.File]::WriteAllText((Join-Path $ps7Shadow 'Microsoft.PowerShell.Utility.psd1'), "@{ ModuleVersion = '7.0.0.0' }`r`n")
    $savedModPath = $env:PSModulePath
    try {
        $env:PSModulePath = (Join-Path $root 'PowerShell\7\Modules') + ';' + $savedModPath
        $result = Run-Entry ('-NoProfile -File "' + (Join-Path $checkout 'sync-geniex.ps1') + '" -CheckOnly')
        if ($result.Code -ne 0) { throw "sync-geniex.ps1 failed under shadowed PSModulePath: $($result.Output) $($result.Error)" }
    } finally {
        $env:PSModulePath = $savedModPath
    }
    Write-Host 'PASS sync-geniex.ps1 works even when PSModulePath shadows Get-FileHash'

    Remove-Item -LiteralPath (Join-Path $genie 'geniex.exe') -Force
    if (Test-Path $env:HEXAGON_TEST_MARKER) { Remove-Item -LiteralPath $env:HEXAGON_TEST_MARKER -Force }
    $result = Run-Entry ('-NoProfile -File "' + (Join-Path $checkout 'launch-hexagon.ps1') + '" -Mode Router -SkipSync')
    if ($result.Code -ne 0 -or -not (Test-Path $env:HEXAGON_TEST_MARKER)) { throw "SkipSync launch failed without GenieX: $($result.Output) $($result.Error)" }
    $result = Run-Entry ('-NoProfile -File "' + (Join-Path $checkout 'launch-hexagon.ps1') + '" -SkipSync -CheckRuntime')
    if ($result.Code -eq 0) { throw 'SkipSync combined with CheckRuntime should fail' }
    Write-Host 'PASS launch-hexagon.ps1 -SkipSync runs standalone binary without GenieX sync'

    # Verifica launch-hermes.ps1: rilevamento drift, -SkipSync, grafting reale e guardia ServerRunning
    $hermesHome = Join-Path $profile '.hermes'
    $hermesBin = Join-Path $checkout '.venv\Scripts'
    [void][IO.Directory]::CreateDirectory($hermesHome)
    [void][IO.Directory]::CreateDirectory($hermesBin)
    [IO.File]::WriteAllText((Join-Path $hermesHome '.env'), "OPENAI_BASE_URL=http://127.0.0.1:8080/v1`r`n")
    [IO.File]::WriteAllText((Join-Path $hermesHome 'config.yaml'), "model:`r`n  default: test`r`n")
    [IO.File]::WriteAllText((Join-Path $checkout 'llama-swap.yaml'), "macros:`r`n  `"llama-bin`": '`${env.USERPROFILE}\llama-cpp\llama-bin-win-cpu-arm64\llama-server.exe'`r`n")
    $fixtureNew = Join-Path $root 'fixture-new.exe'
    Add-Type -TypeDefinition @'
using System;
using System.IO;
public class HexagonExecutableFixtureNew {
    public static int Main(string[] args) {
        if (Array.IndexOf(args, "--version") >= 0) {
            Console.WriteLine("GenieX CLI Version: 0.14.0\nLlamaCPP Runtime Hash: deadbeef\nversion: 13565 (deadbeef)");
        } else if (Array.IndexOf(args, "--list-devices") >= 0) {
            Console.WriteLine("HTP0 GPUOpenCL");
        } else {
            File.WriteAllText(Environment.GetEnvironmentVariable("HEXAGON_TEST_MARKER"), String.Join("\n", args));
        }
        return 0;
    }
}
'@ -OutputAssembly $fixtureNew -OutputType ConsoleApplication
    Copy-Item -LiteralPath $fixtureNew -Destination (Join-Path $genie 'geniex.exe') -Force
    Copy-Item -LiteralPath $fixtureNew -Destination (Join-Path $hermesBin 'hermes.exe') -Force
    [IO.File]::WriteAllText((Join-Path $runtime 'ggml.dll'), 'fixture-ggml.dll-v2')
    $env:HEXAGON_TEST_FIXTURE = $fixtureNew

    $listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $testPort = ([Net.IPEndPoint]$listener.LocalEndpoint).Port
    $listener.Stop()

    $result = Run-Entry ('-NoProfile -File "' + (Join-Path $checkout 'launch-hermes.ps1') + '" -CheckOnly -Port ' + $testPort)
    if ($result.Code -ne 0 -or $result.Output -notmatch 'Disallineato' -or $result.Output -notmatch 'deadbeef' -or $result.Output -notmatch '19cce6919') {
        throw "launch-hermes -CheckOnly failed to report drift: $($result.Output) $($result.Error)"
    }
    $beforeManifest = Get-Content -LiteralPath (Join-Path $bin 'hexagon-runtime.json') -Raw | ConvertFrom-Json
    if ($beforeManifest.GenieXCommit -ne '19cce6919') { throw 'launch-hermes -CheckOnly modified runtime' }
    Write-Host 'PASS launch-hermes.ps1 -CheckOnly detects GenieX drift without modifying runtime'

    $result = Run-Entry ('-NoProfile -File "' + (Join-Path $checkout 'launch-hermes.ps1') + '" -SkipSync -CheckOnly -Port ' + $testPort)
    if ($result.Code -ne 0 -or $result.Output -notmatch '-SkipSync') {
        throw "launch-hermes -SkipSync failed: $($result.Output) $($result.Error)"
    }
    Write-Host 'PASS launch-hermes.ps1 -SkipSync bypasses GenieX sync'

    $serverListener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 0)
    $serverListener.Start()
    $onlinePort = ([Net.IPEndPoint]$serverListener.LocalEndpoint).Port
    $rs = [Management.Automation.Runspaces.RunspaceFactory]::CreateRunspace()
    $rs.Open()
    $ps = [Management.Automation.PowerShell]::Create()
    $ps.Runspace = $rs
    [void]$ps.AddScript({
        param($Listener)
        $body = [Text.Encoding]::UTF8.GetBytes('{"data":[]}')
        $header = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 200 OK`r`nContent-Type: application/json`r`nContent-Length: $($body.Length)`r`nConnection: close`r`n`r`n")
        try {
            while ($true) {
                $client = $Listener.AcceptTcpClient()
                try {
                    $stream = $client.GetStream()
                    $stream.ReadTimeout = 2000
                    $buf = New-Object byte[] 4096
                    try { [void]$stream.Read($buf, 0, $buf.Length) } catch { }
                    $stream.Write($header, 0, $header.Length)
                    $stream.Write($body, 0, $body.Length)
                    $stream.Flush()
                } finally { $client.Dispose() }
            }
        } catch { }
    }).AddArgument($serverListener)
    $asyncHandle = $ps.BeginInvoke()
    try {
        $result = Run-Entry ('-NoProfile -File "' + (Join-Path $checkout 'launch-hermes.ps1') + '" -Port ' + $onlinePort + ' -WorkDir "' + $checkout + '"')
        if ($result.Code -ne 0 -or $result.Output -notmatch 'Disallineato' -or $result.Output -notmatch 'deadbeef') {
            throw "launch-hermes auto-sync failed: $($result.Output) $($result.Error)"
        }
        $afterManifest = Get-Content -LiteralPath (Join-Path $bin 'hexagon-runtime.json') -Raw | ConvertFrom-Json
        if ($afterManifest.GenieXCommit -ne 'deadbeef') {
            throw "launch-hermes did not update runtime manifest: $($afterManifest.GenieXCommit)"
        }
        Write-Host 'PASS launch-hermes.ps1 detects and grafts updated GenieX runtime'

        $spyDir = Join-Path $root 'hermes spy'
        $spyLog = Join-Path $root 'spy-calls.txt'
        [void][IO.Directory]::CreateDirectory($spyDir)
        [void][IO.Directory]::CreateDirectory((Join-Path $spyDir '.venv\Scripts'))
        Copy-Item -LiteralPath (Join-Path $repo 'launch-hermes.ps1') -Destination $spyDir
        Copy-Item -LiteralPath (Join-Path $checkout 'llama-swap.yaml') -Destination $spyDir
        Copy-Item -LiteralPath $fixtureNew -Destination (Join-Path $spyDir '.venv\Scripts\hermes.exe') -Force
        [IO.File]::WriteAllText((Join-Path $spyDir 'sync-geniex.ps1'), @"
param([string]`$BinPath, [string]`$GenieXDir, [switch]`$Apply, [switch]`$NoStopServer, [switch]`$CheckOnly, [switch]`$Json)
Add-Content -LiteralPath '$($spyLog.Replace("'","''"))' -Value ("Apply=`$Apply CheckOnly=`$CheckOnly NoStopServer=`$NoStopServer")
if (`$CheckOnly) {
    '{"Aligned":false,"CommitAligned":false,"FrontendOk":false,"GenieFilesOk":false,"GenieXCommit":"deadbeef","FrontendCommit":"19cce6919","MissingFiles":[],"StaleFiles":["ggml.dll"],"ServerRunning":true,"ProcessCount":1}'
    exit 0
}
exit 99
"@)
        $result = Run-Entry ('-NoProfile -File "' + (Join-Path $spyDir 'launch-hermes.ps1') + '" -Port ' + $onlinePort + ' -WorkDir "' + $spyDir + '"')
        $spyText = Get-Content -LiteralPath $spyLog -Raw
        if ($result.Code -ne 0 -or $spyText -match 'Apply=True' -or $result.Output -notmatch 'llama-server\.exe attivo') {
            throw "launch-hermes should skip -Apply when llama-server is active under llama-swap: $($result.Output) $spyText"
        }
        Write-Host 'PASS launch-hermes.ps1 avoids killing active llama-server under llama-swap'
    } finally {
        $serverListener.Stop()
        try { [void]$ps.EndInvoke($asyncHandle) } catch { }
        $ps.Dispose()
        $rs.Dispose()
    }
    Write-Host 'ENTRYPOINT_TESTS=PASS (9 Windows process scenarios)'
} finally {
    $env:USERPROFILE=$savedProfile; $env:LOCALAPPDATA=$savedAppData
    $env:HEXAGON_TEST_MARKER=$savedMarker
    $env:HEXAGON_TEST_FIXTURE=$savedFixture; $env:HEXAGON_TEST_EXIT=$savedExit
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
