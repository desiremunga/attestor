// Start, stop and restart the Attestor API service.
//
// WHY THIS EXISTS
//
// The service runs as a logon-scheduled task that launches it through
// wscript.exe with a hidden window. That is the right way to keep it alive
// after the terminal that started it closes - but it has a sharp edge:
//
//   `schtasks /End /TN "Attestor API"` ends the TASK, not the PROCESS.
//
// wscript.exe starts node.exe and exits immediately, so node is a child of
// wscript, not of the task. Ending the task leaves that node process
// running, still holding 127.0.0.1:8850. The next start then fails with
// EADDRINUSE and exits, while the ORPHAN keeps serving the OLD CODE. An
// operator who restarts this way sees a healthy service and is wrong.
//
// So a stop here means: find whatever is LISTENING on the port and kill
// that, then end the task. The check is by PORT, not by command line - on
// Windows a command line contains BACKSLASHES, so a filter written with
// forward slashes silently matches nothing.
//
// Usage:
//   node scripts/service-control.js status
//   node scripts/service-control.js stop
//   node scripts/service-control.js start
//   node scripts/service-control.js restart
import { spawnSync } from 'node:child_process';
import { foreignOwner, TASK_NAME } from './service-identity.js';

const PORT = Number(process.env.ATTESTOR_PORT || 8850);
const BASE = `http://127.0.0.1:${PORT}`;

function ps(script) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
  });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

/** The PID listening on the API port, or null. */
function listenerPid() {
  const r = ps(
    `(Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue | ` +
    `Select-Object -First 1 -ExpandProperty OwningProcess)`,
  );
  const pid = Number(r.stdout);
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

/** Process start time, so a restart can be PROVEN to have replaced the old one. */
function processStarted(pid) {
  const r = ps(
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue | ` +
    `ForEach-Object { $_.CreationDate })`,
  );
  return r.stdout || '';
}

async function health() {
  try {
    const res = await fetch(`${BASE}/api/health`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function waitUp(tries = 24) {
  for (let i = 0; i < tries; i++) {
    const h = await health();
    if (h) return h;
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

function stop() {
  // Refuse to stop ANOTHER installation's service.
  //
  // Stopping is by PORT, so without this guard a control script run from a
  // different checkout kills the live instance and leaves the operator with
  // nothing running at all.
  const foreign = foreignOwner(PORT);
  if (foreign) {
    console.error(`[attestor-service] REFUSING to stop ${foreign.what} - it belongs to another installation: ${foreign.root}`);
    process.exit(1);
  }
  const pid = listenerPid();
  if (pid) {
    ps(`Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`);
    console.log(`[attestor-service] stopped pid ${pid} (was listening on ${PORT})`);
  } else {
    console.log(`[attestor-service] nothing was listening on ${PORT}`);
  }
  ps(`Stop-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue`);
  // Give the socket time to be released before anything tries to bind it.
  spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},900)']);
}

async function start() {
  const r = ps(`Start-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue; 'started'`);
  console.log(`[attestor-service] ${r.stdout || r.stderr}`);
  const h = await waitUp();
  if (!h) {
    console.error(`[attestor-service] the service did NOT come up on port ${PORT}.`);
    const log = 'data/attestor-service.log';
    console.error(`[attestor-service] tail of ${log}:`);
    try {
      const { readFileSync } = await import('node:fs');
      const text = readFileSync(log, 'utf8').split('\n').slice(-25).join('\n');
      console.error(text);
    } catch (e) {
      console.error(`[attestor-service] (no log file yet: ${e.message})`);
    }
    process.exitCode = 1;
    return null;
  }
  const pid = listenerPid();
  console.log(`[attestor-service] service is UP on ${BASE} (pid ${pid}, started ${processStarted(pid)})`);
  console.log(`[attestor-service] chain ok=${h.chain?.ok} entries=${h.chain?.entries} moneyMoved=${h.moneyMoved}`);
  return h;
}

async function main() {
  const cmd = process.argv[2] || 'status';
  if (cmd === 'status') {
    const pid = listenerPid();
    const h = await health();
    console.log(`[attestor-service] port ${PORT}: ${pid ? `pid ${pid} (started ${processStarted(pid)})` : 'not listening'}`);
    console.log(`[attestor-service] health: ${h ? JSON.stringify(h.chain) + ` moneyMoved=${h.moneyMoved}` : 'NO ANSWER'}`);
    return;
  }
  if (cmd === 'stop') return stop();
  if (cmd === 'start') return void (await start());
  if (cmd === 'restart') {
    const before = listenerPid();
    console.log(`[attestor-service] restarting (was pid ${before ?? 'none'})`);
    stop();
    await start();
    const after = listenerPid();
    if (before && after && before === after) {
      console.error(`[attestor-service] the old process ${before} is still serving - the restart did NOT take effect.`);
      process.exitCode = 1;
    }
    return;
  }
  console.error(`[attestor-service] unknown command '${cmd}'. Use status | stop | start | restart.`);
  process.exitCode = 2;
}

main();
