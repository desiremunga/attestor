/**
 * THE TAKEOVER GUARD.
 *
 * There is ONE Attestor service per machine. The scheduled task name and
 * the port are machine-wide resources, and the design has one of each.
 *
 * That means a second checkout of this repository is not a second
 * installation - it is an attempt to take over the first one. And the
 * failure mode is quiet: the installer re-registers the task to point at
 * the clone and stops whatever was listening on the port, so the live
 * instance is replaced by a build with an EMPTY database, and it reports
 * SUCCESS.
 *
 * These checks cover the guard's decisions, including the parsing that
 * decides WHO owns the task and the port.
 */
import {
  rootFromPath, rootFromCommandLine, rootFromTaskAction, sameRoot,
} from '../scripts/service-identity.js';

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  PASS  ${name}${detail ? ' - ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' - ' + detail : ''}`); }
}

// ---------------------------------------------------------------------------
// The parsing: whose install is this path?
// ---------------------------------------------------------------------------

const cmd = '"C:\\Program Files\\nodejs\\node.exe"  "C:\\Users\\analyst\\attestor\\backend\\server.js"';
const root = rootFromCommandLine(cmd);
check('a running service command line yields its install root',
  root === 'C:\\Users\\analyst\\attestor', String(root));

const action = 'C:\\WINDOWS\\System32\\wscript.exe "C:\\Users\\analyst\\attestor\\scripts\\attestor-service.vbs"';
const taskRoot = rootFromTaskAction(action);
check('a task action yields its install root',
  taskRoot === 'C:\\Users\\analyst\\attestor', String(taskRoot));

check('a clone path is recognised as a different install',
  rootFromCommandLine('"C:\\node.exe" "C:\\Users\\analyst\\attestor-scratch\\clone\\attestor\\backend\\server.js"')
    === 'C:\\Users\\analyst\\attestor-scratch\\clone\\attestor',
  'clone root');

check('a path with no Attestor file in it yields nothing',
  rootFromPath('C:\\Windows\\System32\\wscript.exe "C:\\other\\thing.vbs"') === null,
  String(rootFromPath('C:\\Windows\\System32\\wscript.exe "C:\\other\\thing.vbs"')));

check('an empty command line yields nothing', rootFromCommandLine('') === null);
check('a non-string yields nothing', rootFromCommandLine(null) === null);
check('a command line with a forward-slash path is still read',
  rootFromPath('"C:/Users/analyst/attestor/backend/server.js"') === 'C:/Users/analyst/attestor',
  String(rootFromPath('"C:/Users/analyst/attestor/backend/server.js"')));

// ---------------------------------------------------------------------------
// The comparison: is this the same place?
// ---------------------------------------------------------------------------

check('the same path is the same root', sameRoot('C:\\Attestor', 'C:\\Attestor'));
check('Windows paths are compared without regard to case',
  sameRoot('C:\\Attestor', 'c:\\attestor'));
check('a trailing separator does not make a different root',
  sameRoot('C:\\Attestor\\', 'C:\\Attestor'));
check('two different installs are not the same root',
  !sameRoot('C:\\Attestor', 'C:\\Attestor-scratch\\clean6\\attestor'));
check('a missing root is never the same root', !sameRoot(null, 'C:\\Attestor'));
check('two missing roots are never the same root', !sameRoot(null, null));

console.log(`\nTakeover-guard probe: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
