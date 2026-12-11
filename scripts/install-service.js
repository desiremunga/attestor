// Install the Attestor API as a logon-scheduled task so the Mosaic add-on's
// tab keeps working after the terminal that started it is closed, and after
// a reboot.
//
// Why a task and not a background process: a console app started from an
// interactive shell dies when that shell closes (CTRL_CLOSE_EVENT ->
// STATUS_CONTROL_C_EXIT, 0xC000013A). A task that "worked while you watched
// it" is dead the moment the window closes. The task launches the service
// through wscript.exe with a hidden window, so the service has no console of
// its own to be killed.
//
// Why PowerShell and not schtasks.exe: `schtasks /Create /SC ONLOGON` fails
// for a non-elevated user with "ERROR: Access is denied." Register-ScheduledTask
// with an explicit -User succeeds.
//
// Why these settings: DisallowStartIfOnBatteries and StopIfGoingOnBatteries
// both default to True, so on a laptop on battery the task records an
// attempted run and starts NOTHING, with no error anywhere.
//
// Usage: node scripts/install-service.js [--uninstall]
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const TASK_NAME = 'Attestor API';
const VBS = join(ROOT, 'scripts', 'attestor-service.vbs');
const PORT = Number(process.env.ATTESTOR_PORT || 8850);

function ps(script) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
  });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

if (process.argv.includes('--uninstall')) {
  const r = ps(`Unregister-ScheduledTask -TaskName '${TASK_NAME}' -Confirm:$false -ErrorAction SilentlyContinue; 'done'`);
  console.log(`[attestor-service] uninstalled (${r.stdout || r.stderr})`);
  process.exit(0);
}

if (!existsSync(VBS)) {
  console.error(`[attestor-service] launcher missing: ${VBS}`);
  process.exit(1);
}
mkdirSync(join(ROOT, 'data'), { recursive: true });

// Keep the launcher's pinned port in step with the installer's intent.
const vbsText = readFileSync(VBS, 'utf8');
const stamped = vbsText.replace(
  /env\("ATTESTOR_PORT"\)\s*=\s*"[^"]*"/i,
  `env("ATTESTOR_PORT") = "${PORT}"`,
);
if (stamped !== vbsText) {
  writeFileSync(VBS, stamped);
  console.log(`[attestor-service] launcher pinned to port ${PORT}`);
}

const user = process.env.USERNAME || 'User';
const domain = process.env.USERDOMAIN || 'LAPTOP-ICA3RMJD';

const script = `
$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute 'C:\\WINDOWS\\System32\\wscript.exe' -Argument '"${VBS}"'
$trigger = New-ScheduledTaskTrigger -AtLogOn -User '${domain}\\${user}'
$principal = New-ScheduledTaskPrincipal -UserId '${domain}\\${user}' -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName '${TASK_NAME}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
'task registered'
`;

const reg = ps(script);
if (reg.status !== 0) {
  console.error('[attestor-service] registration failed:', reg.stderr || reg.stdout);
  process.exit(1);
}
console.log(`[attestor-service] registered task '${TASK_NAME}' -> wscript.exe ${VBS}`);
console.log(`[attestor-service] the API listens on 127.0.0.1:${PORT} (loopback only)`);

// Start it now so the add-on tab works immediately, and verify it came up.
//
// CRITICAL: stop whatever is ALREADY listening on the port before starting.
// A stale server from an earlier session keeps the port and serves the OLD
// code - the add-on then talks to a build that no longer has the fixes.
//
// The kill must match the PORT, not the command line: on Windows a command
// line contains BACKSLASHES, so a filter written with forward slashes
// silently matches nothing and the old process survives.
const killOnPort = ps(`
$conn = Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue
if ($conn) {
  $pids = $conn | Select-Object -ExpandProperty OwningProcess -Unique
  foreach ($id in $pids) {
    Write-Host ("stopping pid " + $id + " listening on " + ${PORT})
    Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
  }
  Start-Sleep -Milliseconds 800
}
'none'
`);
if (killOnPort.stdout && killOnPort.stdout !== 'none') console.log(killOnPort.stdout);

const start = ps(`Start-ScheduledTask -TaskName '${TASK_NAME}'; 'started'`);
console.log(`[attestor-service] ${start.stdout || start.stderr}`);

// Poll the health endpoint.
let up = false;
for (let i = 0; i < 20; i += 1) {
  const probe = spawnSync(process.execPath, ['-e', `
    fetch('http://127.0.0.1:${PORT}/api/health')
      .then(r => r.json()).then(j => { console.log(JSON.stringify(j)); process.exit(0); })
      .catch(() => process.exit(1));
  `], { encoding: 'utf8' });
  if (probe.status === 0) {
    console.log(`[attestor-service] service is UP: ${probe.stdout.trim()}`);
    up = true;
    break;
  }
  spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},700)']);
}
if (!up) {
  console.error(`[attestor-service] the service did NOT come up on port ${PORT}.`);
  console.error('[attestor-service] check the task result:');
  const info = ps(`(Get-ScheduledTaskInfo -TaskName '${TASK_NAME}') | Format-List LastRunTime,LastTaskResult`);
  console.error(info.stdout);
  process.exit(1);
}
