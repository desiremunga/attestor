// WHAT INSTALLATION AM I?
//
// These helpers answer one question: is the Attestor service on this machine
// MINE, or is it another installation's?
//
// WHY IT MATTERS
//
// The service is a logon-scheduled task named "Attestor API" that listens on
// a loopback port. Both names are FIXED - a scheduled task name and a port
// are machine-wide resources, and one of each per machine is the design.
//
// That means a SECOND checkout of this repository, run from a different
// directory, is not a second installation: it is an attempt to take over
// the first one. Without a guard, `node scripts/install-service.js` in a
// clean clone re-registers the task to point at the clone and kills
// whatever was listening on the port - so the live instance is silently
// replaced by a build with an empty database, and the operator is looking
// at a service that came up successfully while holding NONE of the
// evidence.
//
// So the guard is: before taking anything over, find out who owns it, and
// REFUSE if it is somebody else - unless the operator says, in as many
// words, that the takeover is what they meant.
//
// The parsing is kept as PURE functions so it can be tested without
// touching a scheduled task or a running process.
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, '..');
// The task name is machine-wide, so there is ONE of them per machine BY
// DESIGN. A second copy beside the first needs its OWN task name as well
// as its own port - hence the override, which is how a side-by-side
// installation is done.
export const TASK_NAME = process.env.ATTESTOR_TASK_NAME || 'Attestor API';
export const PORT = Number(process.env.ATTESTOR_PORT || 8850);

/**
 * The install root implied by a command line or a task action.
 *
 * Both point at a file INSIDE the install: the service is started as
 * `<node> "<root>\backend\server.js"` and the task launches
 * `wscript.exe "<root>\scripts\attestor-service.vbs"`. So the root is the
 * directory that holds the well-known sub-path.
 *
 * Returns null when the text does not name an Attestor install at all.
 */
export function rootFromPath(text) {
  if (!text || typeof text !== 'string') return null;
  // Backslashes only: a Windows path is quoted with backslashes, and a
  // forward-slash form is not what the OS reports.
  const m = text.match(/([^"\s]*[\\/])backend[\\/]server\.js/i)
    || text.match(/([^"\s]*[\\/])scripts[\\/]attestor-service\.vbs/i);
  if (!m) return null;
  const dir = m[1];
  // Strip the trailing separator the capture left behind.
  return dir.replace(/[\\/]+$/, '');
}

/**
 * The install root implied by a running process's command line.
 */
export function rootFromCommandLine(commandLine) {
  return rootFromPath(commandLine);
}

/**
 * The install root implied by a scheduled task's action.
 *
 * The action looks like:
 *   C:\WINDOWS\System32\wscript.exe "C:\...\attestor\scripts\attestor-service.vbs"
 */
export function rootFromTaskAction(action) {
  return rootFromPath(action);
}

/**
 * Are these two roots the same directory?
 *
 * Windows paths are case-insensitive, so `C:\Attestor` and `c:\attestor`
 * are the same place.
 */
export function sameRoot(a, b) {
  if (!a || !b) return false;
  const norm = (s) => s.replace(/[\\/]+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

function ps(script) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
  });
  return (r.stdout || '').trim();
}

/** The action of the registered task, or null if there is no such task. */
export function registeredTaskAction() {
  const out = ps(
    `(Get-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue | ` +
    `ForEach-Object { $_.Actions[0].Execute + ' ' + $_.Actions[0].Arguments })`,
  );
  return out || null;
}

/** The root of the install that owns the task, or null. */
export function taskOwnerRoot() {
  return rootFromTaskAction(registeredTaskAction());
}

/** The command line of the process listening on the port, or null. */
export function portHolderCommandLine(port = PORT) {
  return ps(
    `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ` +
    `Select-Object -First 1 -ExpandProperty OwningProcess; ` +
    `if ($c) { (Get-CimInstance Win32_Process -Filter "ProcessId=$c" -ErrorAction SilentlyContinue | ` +
    `ForEach-Object { $_.CommandLine }) }`,
  ) || null;
}

/** The root of the install that is serving the port, or null. */
export function portOwnerRoot(port = PORT) {
  return rootFromCommandLine(portHolderCommandLine(port));
}

/**
 * Is another installation already on this machine?
 *
 * Returns null when this install owns everything, or a description of the
 * foreign owner when it does not.
 */
export function foreignOwner(port = PORT) {
  const taskRoot = taskOwnerRoot();
  if (taskRoot && !sameRoot(taskRoot, ROOT)) {
    return { what: `the scheduled task '${TASK_NAME}'`, root: taskRoot };
  }
  const portRoot = portOwnerRoot(port);
  if (portRoot && !sameRoot(portRoot, ROOT)) {
    return { what: `the service on port ${port}`, root: portRoot };
  }
  return null;
}
