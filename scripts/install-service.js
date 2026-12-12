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
import { foreignOwner, ROOT, TASK_NAME } from './service-identity.js';
// The launcher is GENERATED, not tracked. The tracked file is a template
// with placeholders, and the generated file embeds this machine's paths -
// so keeping them as two files means a git checkout can never restore a
// launcher pointing at somebody else's disk.
const VBS_TEMPLATE = join(ROOT, 'scripts', 'attestor-service.vbs.template');
const VBS = join(ROOT, 'scripts', 'attestor-service.vbs');
const PORT = Number(process.env.ATTESTOR_PORT || 8850);

// THE TAKEOVER GUARD.
//
// The scheduled task name and the port are machine-wide resources, and
// there is one of each per machine BY DESIGN. So a second checkout of this
// repository is not a second installation - it is an attempt to take over
// the first one.
//
// Without a guard, running the installer from a clean clone re-registers
// the task to point at the clone and stops whatever was listening on the
// port: the live instance is replaced by a build with an EMPTY database,
// and it reports success. The operator is left looking at a service that
// came up fine and holds none of the evidence.
//
// So the installer asks who owns the task and the port, and REFUSES when
// the answer is another installation. `--takeover` is the operator saying
// in as many words that this is what they meant.
if (!process.argv.includes('--takeover')) {
  const foreign = foreignOwner(PORT);
  if (foreign) {
    console.error('[attestor-service] REFUSING to take over another installation.');
    console.error(`[attestor-service]   ${foreign.what} belongs to: ${foreign.root}`);
    console.error(`[attestor-service]   this installation is:      ${ROOT}`);
    console.error('[attestor-service] One Attestor service runs per machine (the task name and the port are machine-wide).');
    console.error('[attestor-service] If you meant to replace that installation, run this again with --takeover.');
    console.error('[attestor-service] To run a second copy beside it, give it another port AND another task name:');
    console.error('[attestor-service]   ATTESTOR_PORT=8860 ATTESTOR_TASK_NAME="Attestor API (side)" node scripts/install-service.js');
    process.exit(1);
  }
}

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

if (!existsSync(VBS_TEMPLATE)) {
  console.error(`[attestor-service] launcher template missing: ${VBS_TEMPLATE}`);
  process.exit(1);
}
mkdirSync(join(ROOT, 'data'), { recursive: true });

// SUBSTITUTE THE LAUNCHER'S PLACEHOLDERS.
//
// The launcher is a TRACKED file, so it arrives on any machine carrying the
// placeholders below. If only the PORT is stamped, the install directory
// and the node.exe path keep pointing at the machine the file was written
// on: the task registers successfully and then launches nothing, and the
// health poll fails with no message explaining why.
//
// Every path is therefore derived at install time:
//   - the install directory  -> ROOT, wherever this repo actually lives
//   - the node executable    -> process.execPath, the node running THIS
//                               installer (not "node" from the PATH, which
//                               may be a different install)
//   - the port               -> PORT
const NODE_EXE = process.execPath;
const templateText = readFileSync(VBS_TEMPLATE, 'utf8');
const stamped = templateText
  .replace(/@@ROOT@@/g, ROOT)
  .replace(/@@NODE_EXE@@/g, NODE_EXE)
  .replace(/@@PORT@@/g, String(PORT));
const leftovers = stamped.match(/@@[A-Z_]+@@/g);
if (leftovers) {
  // An unsubstituted placeholder means the launcher would launch a path
  // that does not exist, and the task would fail with no message.
  console.error(`[attestor-service] launcher template has unknown placeholders: ${leftovers.join(', ')}`);
  process.exit(1);
}
const previous = existsSync(VBS) ? readFileSync(VBS, 'utf8') : null;
if (previous !== stamped) {
  writeFileSync(VBS, stamped, 'utf8');
  console.log(`[attestor-service] launcher written for ${ROOT} on port ${PORT}`);
  console.log(`[attestor-service] launcher runs ${NODE_EXE}`);
}

const user = process.env.USERNAME || 'User';
// The domain is NOT hardcoded. A launcher that names somebody else's
// domain registers a task whose trigger can never fire.
const domain = process.env.USERDOMAIN || '';
// The account string is built once and reused by BOTH the trigger and the
// principal. If they disagree, the task registers against one account and
// runs as another.
const account = domain ? `${domain}\\${user}` : user;

const script = `
$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute 'C:\\WINDOWS\\System32\\wscript.exe' -Argument '"${VBS}"'
$trigger = New-ScheduledTaskTrigger -AtLogOn -User '${account}'
$principal = New-ScheduledTaskPrincipal -UserId '${account}' -LogonType Interactive -RunLevel Limited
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
