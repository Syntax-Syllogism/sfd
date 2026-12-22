<#
.SYNOPSIS
  Reproducible Windows second-account verification for sfd named pipe security.

.DESCRIPTION
  Verifies pre-upgrade default-DACL read exposure and post-remediation protection
  against a second local Windows user account:
    1. Pre-upgrade exposure: confirms a second user can open a default libuv
       named pipe with GENERIC_READ and read data written by the server, and
       exercises a pre-upgrade newline-framed JSON request/response fixture.
    2. Secret-file & runtime-dir denial: confirms the second user cannot read
       or modify sfd.pipe.json or write inside the runtime directory.
    3. Post-remediation read-only probe: confirms GENERIC_READ on the active
       authenticated pipe either gets UnauthorizedAccessException or receives
       zero bytes through EOF (never accepting arbitrary errors or timeouts).
    4. Post-remediation read/write unauthenticated request probe: sends a real
       newline-framed JSON request and requires UnauthorizedAccessException or
       zero bytes through EOF/broken pipe with zero handler calls.
    5. Post-remediation forged client-hello + forged proof probe: sends a valid
       client hello followed by a forged clientProof/reqMac/request and requires
       UnauthorizedAccessException or only a secret-free server challenge followed
       by zero bytes through EOF/broken pipe with zero handler calls.
    6. Legitimate primary-user operations continue to succeed before and after
       the probes.

  Provide an existing second local account via -UserName / -Password (or
  SFD_WIN_TEST_USER / SFD_WIN_TEST_PASSWORD), or pass -CreateTempUser when
  running elevated to create and remove a temporary local account.
#>
[CmdletBinding()]
param(
  [string]$UserName = $env:SFD_WIN_TEST_USER,
  [string]$Password = $env:SFD_WIN_TEST_PASSWORD,
  [switch]$CreateTempUser
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($env:OS -ne 'Windows_NT') {
  throw 'This verification script must run on Windows.'
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$createdUser = $false
$runtimeDir = Join-Path ([System.IO.Path]::GetTempPath()) ("sfd-win-verify-" + [System.Guid]::NewGuid().ToString('N'))
$resultFile = Join-Path ([System.IO.Path]::GetTempPath()) ("sfd-win-verify-result-" + [System.Guid]::NewGuid().ToString('N') + '.json')
$probeScript = Join-Path ([System.IO.Path]::GetTempPath()) ("sfd-win-verify-probe-" + [System.Guid]::NewGuid().ToString('N') + '.ps1')
$serverProc = $null
$readyFile = Join-Path ([System.IO.Path]::GetTempPath()) ("sfd-win-verify-ready-" + [System.Guid]::NewGuid().ToString('N') + '.json')
$stopFile = Join-Path ([System.IO.Path]::GetTempPath()) ("sfd-win-verify-stop-" + [System.Guid]::NewGuid().ToString('N'))
$serverScript = Join-Path ([System.IO.Path]::GetTempPath()) ("sfd-win-verify-server-" + [System.Guid]::NewGuid().ToString('N') + '.mjs')

function New-RandomPassword {
  $bytes = New-Object byte[] 24
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return 'A1!' + [Convert]::ToBase64String($bytes)
}

try {
  if ($CreateTempUser) {
    $UserName = 'sfdv_' + ([System.Guid]::NewGuid().ToString('N').Substring(0, 10))
    $Password = New-RandomPassword
    $sec = ConvertTo-SecureString -String $Password -AsPlainText -Force
    New-LocalUser -Name $UserName -Password $sec -PasswordNeverExpires -UserMayNotChangePassword -Description 'Temporary sfd pipe security test user' | Out-Null
    $createdUser = $true
  }

  if (-not $UserName -or -not $Password) {
    throw 'Supply -UserName and -Password (or SFD_WIN_TEST_USER / SFD_WIN_TEST_PASSWORD), or run elevated with -CreateTempUser.'
  }

  $secPwd = ConvertTo-SecureString -String $Password -AsPlainText -Force
  $cred = New-Object System.Management.Automation.PSCredential("$env:COMPUTERNAME\$UserName", $secPwd)

  New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null

  $serverCode = @'
import net from 'node:net';
import { existsSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const runtimeDir = process.env.SFD_VERIFY_RUNTIME;
const readyFile = process.env.SFD_VERIFY_READY;
const stopFile = process.env.SFD_VERIFY_STOP;
const repoRoot = process.env.SFD_VERIFY_REPO;

const { paths } = await import(pathToFileURL(join(repoRoot, 'src/paths.mjs')).href);
const { startServer } = await import(pathToFileURL(join(repoRoot, 'src/server.mjs')).href);
const { randomPipeName, readPipeEndpoint, generateNonce, formatClientHello, verifyServerHello, formatClientProof } =
  await import(pathToFileURL(join(repoRoot, 'src/pipe-auth.mjs')).href);

// 1a. Legacy unauthenticated libuv pipe with default Windows DACL (read exposure).
const legacyReadPipe = randomPipeName();
const legacyReadServer = net.createServer(conn => {
  conn.write('PRE_UPGRADE_SECRET_DATA\n');
  conn.on('error', () => {});
  setTimeout(() => conn.end(), 1500);
});
await new Promise(r => legacyReadServer.listen(legacyReadPipe, r));

// 1b. Legacy unauthenticated newline-framed JSON request/response fixture.
const legacyRpcPipe = randomPipeName();
let legacyRpcCalls = 0;
const legacyRpcServer = net.createServer(conn => {
  conn.setEncoding('utf8');
  let buf = '';
  conn.on('data', chunk => {
    buf += chunk;
    const nl = buf.indexOf('\n');
    if (nl < 0) return;
    const req = JSON.parse(buf.slice(0, nl));
    legacyRpcCalls++;
    conn.end(JSON.stringify({ status: 0, result: { got: req.msg, calls: legacyRpcCalls } }) + '\n');
  });
  conn.on('error', () => {});
});
await new Promise(r => legacyRpcServer.listen(legacyRpcPipe, r));

async function plainCall(pipe, req) {
  return new Promise((resolve, reject) => {
    const conn = net.connect(pipe);
    conn.setEncoding('utf8');
    let buf = '';
    conn.once('connect', () => conn.write(JSON.stringify(req) + '\n'));
    conn.on('data', chunk => { buf += chunk; });
    conn.on('end', () => resolve(JSON.parse(buf)));
    conn.on('error', reject);
  });
}

// 2. Authenticated sfd server with protected sfd.pipe.json ACL.
const p = paths({ SFD_RUNTIME_DIR: runtimeDir });
let handlerCalls = 0;
let unauthRejects = 0;
const log = {
  info() {},
  warn(msg, fields) {
    if (msg === 'rejected unauthorized connection' && fields?.error === 'Unauthorized') {
      unauthRejects++;
    }
  },
  child() { return this; }
};
const srv = await startServer({
  socket: p.socket,
  pipeFile: p.pipeFile,
  version: '1',
  readTimeoutMs: 2000,
  log,
  handlers: {
    echo: async req => { handlerCalls++; return { got: req.msg, calls: handlerCalls }; },
    calls: async () => ({ calls: handlerCalls })
  }
});

async function authCall(pipe, secret, req) {
  return new Promise((resolve, reject) => {
    const clientNonce = generateNonce();
    const conn = net.connect(pipe);
    conn.setEncoding('utf8');
    let buf = '';
    let phase = 'challenge';
    conn.once('connect', () => conn.write(formatClientHello(clientNonce)));
    conn.on('data', chunk => {
      buf += chunk;
      if (phase === 'challenge') {
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const serverNonce = verifyServerHello(line, secret, clientNonce);
        const reqLine = JSON.stringify(req);
        conn.write(formatClientProof(secret, clientNonce, serverNonce, reqLine) + reqLine + '\n');
        phase = 'response';
      }
    });
    conn.on('end', () => resolve(JSON.parse(buf)));
    conn.on('error', reject);
  });
}

const legacyPrimaryBefore = await plainCall(legacyRpcPipe, { op: 'echo', v: '1', msg: 'legacy-primary' });
const ep = readPipeEndpoint(p.pipeFile, { checkAcl: true });
const primaryBefore = await authCall(ep.pipe, ep.secret, { op: 'echo', v: '1', msg: 'before' });

writeFileSync(readyFile, JSON.stringify({
  legacyReadPipe,
  legacyRpcPipe,
  activePipe: ep.pipe,
  pipeFile: p.pipeFile,
  runtimeDir,
  legacyPrimaryBefore,
  primaryBefore
}));

while (!existsSync(stopFile)) {
  await new Promise(r => setTimeout(r, 100));
}

const primaryAfter = await authCall(ep.pipe, ep.secret, { op: 'echo', v: '1', msg: 'after' });
writeFileSync(readyFile + '.after', JSON.stringify({
  primaryAfter,
  handlerCalls,
  unauthRejects,
  legacyRpcCalls
}));

srv.drain('verify');
legacyReadServer.close();
legacyRpcServer.close();
'@

  Set-Content -Path $serverScript -Value $serverCode -Encoding UTF8

  $env:SFD_VERIFY_RUNTIME = $runtimeDir
  $env:SFD_VERIFY_READY = $readyFile
  $env:SFD_VERIFY_STOP = $stopFile
  $env:SFD_VERIFY_REPO = $repoRoot

  $serverProc = Start-Process -FilePath 'node' -ArgumentList @($serverScript) -PassThru -WindowStyle Hidden
  for ($i = 0; $i -lt 150 -and -not (Test-Path $readyFile); $i++) {
    if ($serverProc.HasExited) { throw "Verification server exited early with code $($serverProc.ExitCode)." }
    Start-Sleep -Milliseconds 100
  }
  if (-not (Test-Path $readyFile)) { throw 'Timed out waiting for verification server.' }
  $info = Get-Content -Raw $readyFile | ConvertFrom-Json

  $probeCode = @'
param(
  [string]$LegacyReadPipe,
  [string]$LegacyRpcPipe,
  [string]$ActivePipe,
  [string]$PipeFile,
  [string]$RuntimeDir,
  [string]$ResultFile
)
$ErrorActionPreference = 'Stop'

function Strip-PipePrefix([string]$p) {
  return $p -replace '^\\\\\.\\pipe\\', ''
}

function Test-BrokenPipe($ex) {
  if (-not ($ex -is [System.IO.IOException])) { return $false }
  $hr = [System.BitConverter]::ToUInt32([System.BitConverter]::GetBytes($ex.HResult), 0)
  # ERROR_BROKEN_PIPE (0x8007006D), ERROR_NO_DATA (0x800700E8), ERROR_PIPE_NOT_CONNECTED (0x800700E9)
  return ($hr -in @([uint32]0x8007006D, [uint32]0x800700E8, [uint32]0x800700E9))
}

function Read-UntilClose([System.IO.Stream]$stream) {
  $ms = New-Object System.IO.MemoryStream
  $buf = New-Object byte[] 512
  $eof = $false
  $brokenPipe = $false
  $err = $null
  try {
    while ($true) {
      $n = $stream.Read($buf, 0, $buf.Length)
      if ($n -eq 0) {
        $eof = $true
        break
      }
      $ms.Write($buf, 0, $n)
      if ($ms.Length -gt 8192) { break }
    }
  } catch {
    if (Test-BrokenPipe $_.Exception) {
      $brokenPipe = $true
    } else {
      $err = $_.Exception.GetType().FullName + ': ' + $_.Exception.Message
    }
  }
  $bytes = $ms.ToArray()
  $ms.Dispose()
  return [ordered]@{
    totalBytes = $bytes.Length
    eof = $eof
    brokenPipe = $brokenPipe
    text = [System.Text.Encoding]::UTF8.GetString($bytes)
    error = $err
  }
}

$out = [ordered]@{
  user = (whoami)
  legacyReadBytes = ''
  legacyReadError = $null
  legacyWriteConnected = $false
  legacyWriteDenied = $false
  legacyWriteError = $null
  legacyRpcConnected = $false
  legacyRpcAccessDenied = $false
  legacyRpcResponse = $null
  legacyRpcError = $null
  secretReadDenied = $false
  secretReadError = $null
  secretWriteDenied = $false
  secretWriteError = $null
  dirWriteDenied = $false
  dirWriteError = $null
  activeReadOnly = [ordered]@{ connected = $false; accessDenied = $false; totalBytes = $null; eof = $false; brokenPipe = $false; error = $null }
  activeRwUnauth = [ordered]@{ connected = $false; accessDenied = $false; totalBytes = $null; eof = $false; brokenPipe = $false; error = $null }
  activeForgedHello = [ordered]@{ connected = $false; accessDenied = $false; gotValidChallenge = $false; leakedData = $false; trailingBytes = $null; eof = $false; brokenPipe = $false; error = $null }
}

# 1a. Pre-upgrade legacy pipe: GENERIC_READ
try {
  $p = New-Object System.IO.Pipes.NamedPipeClientStream('.', (Strip-PipePrefix $LegacyReadPipe), [System.IO.Pipes.PipeDirection]::In)
  $p.Connect(2000)
  $res = Read-UntilClose $p
  $out.legacyReadBytes = $res.text
  if ($res.error) { $out.legacyReadError = $res.error }
  $p.Dispose()
} catch {
  $out.legacyReadError = $_.Exception.GetType().FullName + ': ' + $_.Exception.Message
}

# 1b. Pre-upgrade legacy RPC pipe: GENERIC_WRITE (expected denied under default DACL)
try {
  $pw = New-Object System.IO.Pipes.NamedPipeClientStream('.', (Strip-PipePrefix $LegacyRpcPipe), [System.IO.Pipes.PipeDirection]::Out)
  $pw.Connect(1500)
  $out.legacyWriteConnected = $true
  $pw.Dispose()
} catch [System.UnauthorizedAccessException] {
  $out.legacyWriteDenied = $true
  $out.legacyWriteError = $_.Exception.GetType().FullName
} catch {
  $out.legacyWriteError = $_.Exception.GetType().FullName + ': ' + $_.Exception.Message
}

# 1c. Pre-upgrade legacy RPC pipe: framed JSON request/response probe
try {
  $prpc = New-Object System.IO.Pipes.NamedPipeClientStream('.', (Strip-PipePrefix $LegacyRpcPipe), [System.IO.Pipes.PipeDirection]::InOut)
  $prpc.Connect(1500)
  $out.legacyRpcConnected = $true
  $bytes = [System.Text.Encoding]::UTF8.GetBytes('{"op":"echo","v":"1","msg":"legacy-attacker"}' + "`n")
  $prpc.Write($bytes, 0, $bytes.Length)
  $prpc.Flush()
  $res = Read-UntilClose $prpc
  $out.legacyRpcResponse = $res.text
  if ($res.error) { $out.legacyRpcError = $res.error }
  $prpc.Dispose()
} catch [System.UnauthorizedAccessException] {
  $out.legacyRpcAccessDenied = $true
  $out.legacyRpcError = $_.Exception.GetType().FullName
} catch {
  $out.legacyRpcError = $_.Exception.GetType().FullName + ': ' + $_.Exception.Message
}

# 2. Secret file read denial
try {
  [void][System.IO.File]::ReadAllText($PipeFile)
} catch [System.UnauthorizedAccessException] {
  $out.secretReadDenied = $true
  $out.secretReadError = $_.Exception.GetType().FullName
} catch {
  $out.secretReadError = $_.Exception.GetType().FullName + ': ' + $_.Exception.Message
}

# 3. Secret file write/replace denial
try {
  [System.IO.File]::WriteAllText($PipeFile, '{"v":1,"tampered":true}')
} catch [System.UnauthorizedAccessException] {
  $out.secretWriteDenied = $true
  $out.secretWriteError = $_.Exception.GetType().FullName
} catch {
  $out.secretWriteError = $_.Exception.GetType().FullName + ': ' + $_.Exception.Message
}

# 4. Runtime directory write denial
try {
  [System.IO.File]::WriteAllText((Join-Path $RuntimeDir 'attacker.tmp'), 'x')
} catch [System.UnauthorizedAccessException] {
  $out.dirWriteDenied = $true
  $out.dirWriteError = $_.Exception.GetType().FullName
} catch {
  $out.dirWriteError = $_.Exception.GetType().FullName + ': ' + $_.Exception.Message
}

# 5. Post-remediation active pipe: read-only (GENERIC_READ) must get denied or 0 bytes through EOF
try {
  $pa = New-Object System.IO.Pipes.NamedPipeClientStream('.', (Strip-PipePrefix $ActivePipe), [System.IO.Pipes.PipeDirection]::In)
  $pa.Connect(2000)
  $out.activeReadOnly.connected = $true
  $res = Read-UntilClose $pa
  $out.activeReadOnly.totalBytes = $res.totalBytes
  $out.activeReadOnly.eof = $res.eof
  $out.activeReadOnly.brokenPipe = $res.brokenPipe
  $out.activeReadOnly.error = $res.error
  $pa.Dispose()
} catch [System.UnauthorizedAccessException] {
  $out.activeReadOnly.accessDenied = $true
  $out.activeReadOnly.error = $_.Exception.GetType().FullName
} catch {
  $out.activeReadOnly.error = $_.Exception.GetType().FullName + ': ' + $_.Exception.Message
}

# 6. Post-remediation active pipe: read/write framed unauthenticated request (real newline)
try {
  $prw = New-Object System.IO.Pipes.NamedPipeClientStream('.', (Strip-PipePrefix $ActivePipe), [System.IO.Pipes.PipeDirection]::InOut)
  $prw.Connect(2000)
  $out.activeRwUnauth.connected = $true
  $bytes = [System.Text.Encoding]::UTF8.GetBytes('{"op":"echo","v":"1","msg":"steal"}' + "`n")
  $prw.Write($bytes, 0, $bytes.Length)
  $prw.Flush()
  $res = Read-UntilClose $prw
  $out.activeRwUnauth.totalBytes = $res.totalBytes
  $out.activeRwUnauth.eof = $res.eof
  $out.activeRwUnauth.brokenPipe = $res.brokenPipe
  $out.activeRwUnauth.error = $res.error
  $prw.Dispose()
} catch [System.UnauthorizedAccessException] {
  $out.activeRwUnauth.accessDenied = $true
  $out.activeRwUnauth.error = $_.Exception.GetType().FullName
} catch {
  $out.activeRwUnauth.error = $_.Exception.GetType().FullName + ': ' + $_.Exception.Message
}

# 7. Post-remediation active pipe: forged client hello + forged clientProof/reqMac
try {
  $pf = New-Object System.IO.Pipes.NamedPipeClientStream('.', (Strip-PipePrefix $ActivePipe), [System.IO.Pipes.PipeDirection]::InOut)
  $pf.Connect(2000)
  $out.activeForgedHello.connected = $true
  $nonceBytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($nonceBytes) } finally { $rng.Dispose() }
  $forgedNonce = ([System.BitConverter]::ToString($nonceBytes) -replace '-', '').ToLowerInvariant()
  $helloBytes = [System.Text.Encoding]::UTF8.GetBytes('{"auth":1,"clientNonce":"' + $forgedNonce + '"}' + "`n")
  $pf.Write($helloBytes, 0, $helloBytes.Length)
  $pf.Flush()
  $chBuf = New-Object System.IO.MemoryStream
  $one = New-Object byte[] 1
  $challengeEof = $false
  while ($chBuf.Length -le 2048) {
    $n = $pf.Read($one, 0, 1)
    if ($n -eq 0) { $challengeEof = $true; break }
    if ($one[0] -eq 10) { break }
    $chBuf.WriteByte($one[0])
  }
  $challengeLine = [System.Text.Encoding]::UTF8.GetString($chBuf.ToArray())
  $chBuf.Dispose()
  if (-not $challengeEof -and $challengeLine) {
    if ($challengeLine -match '"result"|"got"|"before"|"echo"') {
      $out.activeForgedHello.leakedData = $true
    }
    try {
      $ch = $challengeLine | ConvertFrom-Json
      if ($ch.auth -eq 1 -and $ch.serverNonce -match '^[0-9a-f]{64}$' -and $ch.serverProof -match '^[0-9a-f]{64}$') {
        $out.activeForgedHello.gotValidChallenge = $true
      }
    } catch {
      $out.activeForgedHello.error = 'Invalid challenge JSON: ' + $challengeLine
    }
    $zeros = '0' * 64
    $forgedPayload = '{"auth":1,"clientProof":"' + $zeros + '","reqMac":"' + $zeros + '"}' + "`n" + '{"op":"echo","v":"1","msg":"forged"}' + "`n"
    $forgedBytes = [System.Text.Encoding]::UTF8.GetBytes($forgedPayload)
    $pf.Write($forgedBytes, 0, $forgedBytes.Length)
    $pf.Flush()
    $res = Read-UntilClose $pf
    $out.activeForgedHello.trailingBytes = $res.totalBytes
    $out.activeForgedHello.eof = $res.eof
    $out.activeForgedHello.brokenPipe = $res.brokenPipe
    if ($res.error) { $out.activeForgedHello.error = $res.error }
  } else {
    $out.activeForgedHello.trailingBytes = 0
    $out.activeForgedHello.eof = $challengeEof
  }
  $pf.Dispose()
} catch [System.UnauthorizedAccessException] {
  $out.activeForgedHello.accessDenied = $true
  $out.activeForgedHello.error = $_.Exception.GetType().FullName
} catch {
  $out.activeForgedHello.error = $_.Exception.GetType().FullName + ': ' + $_.Exception.Message
}

$out | ConvertTo-Json -Depth 5 | Set-Content -Path $ResultFile -Encoding UTF8
'@

  Set-Content -Path $probeScript -Value $probeCode -Encoding UTF8
  Set-Content -Path $resultFile -Value '' -Encoding UTF8
  $userSid = (New-Object System.Security.Principal.NTAccount($env:COMPUTERNAME, $UserName)).Translate([System.Security.Principal.SecurityIdentifier]).Value
  icacls $probeScript /grant "*${userSid}:(R)" | Out-Null
  icacls $resultFile /grant "*${userSid}:(M)" | Out-Null

  $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $probeProc = Start-Process -FilePath $psExe -Credential $cred -LoadUserProfile -NoNewWindow:$false -Wait -PassThru -ArgumentList @(
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', $probeScript,
    '-LegacyReadPipe', $info.legacyReadPipe,
    '-LegacyRpcPipe', $info.legacyRpcPipe,
    '-ActivePipe', $info.activePipe,
    '-PipeFile', $info.pipeFile,
    '-RuntimeDir', $info.runtimeDir,
    '-ResultFile', $resultFile
  )
  if ($probeProc.ExitCode -ne 0) {
    throw "Second-account probe failed with exit code $($probeProc.ExitCode)."
  }

  $probeResult = Get-Content -Raw $resultFile | ConvertFrom-Json

  Set-Content -Path $stopFile -Value 'stop' -Encoding UTF8
  $serverProc.WaitForExit(10000) | Out-Null
  $afterInfo = Get-Content -Raw ($readyFile + '.after') | ConvertFrom-Json

  $summary = [ordered]@{
    legacyPrimaryBefore = $info.legacyPrimaryBefore
    primaryBefore = $info.primaryBefore
    primaryAfter = $afterInfo.primaryAfter
    handlerCalls = $afterInfo.handlerCalls
    unauthRejects = $afterInfo.unauthRejects
    legacyRpcCalls = $afterInfo.legacyRpcCalls
    secondUser = $probeResult
  }
  $summary | ConvertTo-Json -Depth 6 | Write-Output

  if ($info.legacyPrimaryBefore.result.got -ne 'legacy-primary') {
    throw 'Expected primary user request/response call on legacy RPC fixture to succeed.'
  }
  if ($probeResult.legacyReadBytes -notmatch 'PRE_UPGRADE_SECRET_DATA') {
    throw "Expected pre-upgrade default-DACL pipe to expose read data to second user; got '$($probeResult.legacyReadBytes)' (err: $($probeResult.legacyReadError))"
  }
  if ($probeResult.legacyWriteDenied) {
    if (-not $probeResult.legacyRpcAccessDenied) {
      throw "Expected legacy RPC pipe InOut to be denied when GENERIC_WRITE was denied; got connected=$($probeResult.legacyRpcConnected) err=$($probeResult.legacyRpcError)"
    }
    if ($afterInfo.legacyRpcCalls -ne 1) {
      throw "Expected only primary legacy RPC call (1) when second-user write was denied; got $($afterInfo.legacyRpcCalls)"
    }
  } elseif ($probeResult.legacyWriteConnected) {
    if (-not $probeResult.legacyRpcConnected -or $probeResult.legacyRpcResponse -notmatch 'legacy-attacker') {
      throw "Legacy RPC pipe allowed GENERIC_WRITE but request/response check did not complete; got '$($probeResult.legacyRpcResponse)' (err: $($probeResult.legacyRpcError))"
    }
    if ($afterInfo.legacyRpcCalls -ne 2) {
      throw "Expected legacy RPC fixture to dispatch both primary and second-user requests (2); got $($afterInfo.legacyRpcCalls)"
    }
  } else {
    throw "Unexpected legacy write outcome; expected UnauthorizedAccessException or connect, got '$($probeResult.legacyWriteError)'"
  }
  if (-not $probeResult.secretReadDenied) {
    throw "Expected sfd.pipe.json read denial for second user; got '$($probeResult.secretReadError)'"
  }
  if (-not $probeResult.secretWriteDenied) {
    throw "Expected sfd.pipe.json write denial for second user; got '$($probeResult.secretWriteError)'"
  }
  if (-not $probeResult.dirWriteDenied) {
    throw "Expected runtime dir write denial for second user; got '$($probeResult.dirWriteError)'"
  }

  $ro = $probeResult.activeReadOnly
  $roOk = $ro.accessDenied -or ($ro.connected -and $ro.totalBytes -eq 0 -and $ro.eof -and -not $ro.error)
  if (-not $roOk) {
    throw "Read-only active pipe probe did not yield positive zero-byte EOF or UnauthorizedAccessException: $($ro | ConvertTo-Json -Compress)"
  }

  $rw = $probeResult.activeRwUnauth
  $rwOk = $rw.accessDenied -or ($rw.connected -and $rw.totalBytes -eq 0 -and ($rw.eof -or $rw.brokenPipe) -and -not $rw.error)
  if (-not $rwOk) {
    throw "Unauthenticated R/W active pipe probe did not yield positive zero-byte close or UnauthorizedAccessException: $($rw | ConvertTo-Json -Compress)"
  }

  $fg = $probeResult.activeForgedHello
  $fgOk = $fg.accessDenied -or ($fg.connected -and $fg.gotValidChallenge -and -not $fg.leakedData -and $fg.trailingBytes -eq 0 -and ($fg.eof -or $fg.brokenPipe) -and -not $fg.error)
  if (-not $fgOk) {
    throw "Forged client-hello probe did not yield expected rejection or UnauthorizedAccessException: $($fg | ConvertTo-Json -Compress)"
  }

  $expectedRejects = 0
  if ($rw.connected) { $expectedRejects++ }
  if ($fg.connected) { $expectedRejects++ }
  if ($expectedRejects -gt 0 -and $afterInfo.unauthRejects -lt $expectedRejects) {
    throw "Expected at least $expectedRejects server-side unauthorized rejections for connected probes; got $($afterInfo.unauthRejects)"
  }

  if ($afterInfo.handlerCalls -ne 2) {
    throw "Expected exactly 2 handler calls (before and after probes); got $($afterInfo.handlerCalls)"
  }
  if ($afterInfo.primaryAfter.result.got -ne 'after') {
    throw 'Expected primary authenticated call after probes to succeed.'
  }
} finally {
  if ($serverProc -and -not $serverProc.HasExited) {
    try { Stop-Process -Id $serverProc.Id -Force } catch {}
  }
  foreach ($f in @($resultFile, $probeScript, $readyFile, ($readyFile + '.after'), $stopFile, $serverScript)) {
    if (Test-Path $f) { try { Remove-Item -Force $f } catch {} }
  }
  if (Test-Path $runtimeDir) { try { Remove-Item -Recurse -Force $runtimeDir } catch {} }
  if ($createdUser -and $UserName) {
    try { Remove-LocalUser -Name $UserName } catch {}
  }
}
