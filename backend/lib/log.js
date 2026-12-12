/**
 * A log file for the service, because the service has no console.
 *
 * The Attestor API is launched by a logon-scheduled task through
 * wscript.exe with a hidden window. That is what keeps it alive after the
 * terminal that started it closes - but it also means EVERYTHING the
 * process prints goes nowhere.
 *
 * That is not a cosmetic problem. The commonest way to fail is the port
 * already being held by an orphaned process from an earlier run: the new
 * process dies with EADDRINUSE, the old one keeps serving the OLD code,
 * and health checks still answer 200. An operator who restarts the service
 * the obvious way sees a healthy service and is wrong, with no error
 * anywhere to contradict them.
 *
 * So every console line is teed to data/attestor-service.log. Writing it
 * from inside the process avoids touching the launcher, which is the part
 * that is hard to test.
 *
 * The log is best-effort: if it cannot be written, the service still runs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const DATA_DIR = process.env.ATTESTOR_DATA_DIR || path.join(ROOT, 'data');
export const LOG_FILE = path.join(DATA_DIR, 'attestor-service.log');

const MAX_LOG_BYTES = 8 * 1024 * 1024;

function rotateIfNeeded() {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size > MAX_LOG_BYTES) {
      fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    }
  } catch {
    // No log yet, or it cannot be read. Either way there is nothing to do.
  }
}

function append(level, args) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    rotateIfNeeded();
    const text = args
      .map((a) => {
        if (typeof a === 'string') return a;
        if (a instanceof Error) return a.stack || a.message;
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(' ');
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} [${level}] ${text}\n`, 'utf8');
  } catch {
    // A log that cannot be written must never take the service down.
  }
}

let installed = false;

/** Tee console output to the log file. Safe to call more than once. */
export function installLogTee() {
  if (installed) return;
  installed = true;
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      try {
        original(...args);
      } catch {
        // A closed stdout must not break the service.
      }
      append(level, args);
    };
  }
  append('log', [`service logging to ${LOG_FILE}`]);
}

export default installLogTee;

// Installed at import time on purpose: the tee has to be in place before
// anything else in the process can print, and an import is the only thing
// that runs early enough to guarantee that.
installLogTee();
