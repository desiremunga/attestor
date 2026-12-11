// Probe EVERY route the API declares and fail on any 5xx.
//
// A happy-path suite only reaches the routes it was written for. A route that
// errors on an unusual-but-valid input - a filtered price list, a heartbeat
// with an empty body - returns 500 and is never noticed. Two such routes were
// found this way: the price list bound a row object to a statement expecting
// a single column, and the retention insert bound five values to four
// placeholders. Both had been "working" in the suite and were broken in the
// product.
//
// So: enumerate the routes from the source, call the read-only ones, and fail
// on any server error. Mutating routes are SKIPPED, never called - a health
// probe must not create, revoke or attest anything.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.ATTESTOR_ROUTE_TEST_PORT || 8894);
const API_BASE = `http://127.0.0.1:${PORT}`;
const SCRATCH = path.join(os.tmpdir(), `attestor-route-test-${Date.now()}`);
const KEY = 'att_route_probe_key_0123456789ab';

fs.mkdirSync(SCRATCH, { recursive: true });

// The sweep runs against ITS OWN service, on its own port, against its own
// scratch database. The heartbeat is a POST - it creates a retention row -
// and Attestor never deletes evidence, so a sweep against the operator's
// real database would leave a permanent row in a production audit chain for
// the sake of a health check. The suite creates it, so the suite cleans it up.
let service = null;
function stopService() {
  if (service) { try { service.kill(); } catch { /* gone */ } service = null; }
  try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* ignore */ }
}

const src = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const routes = [];
const re = /app\.(get|post|delete|put)\(\s*['"]([^'"]+)/g;
let m;
while ((m = re.exec(src))) routes.push({ method: m[1].toUpperCase(), path: m[2] });

let pass = 0;
let fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  [PASS] ${name}${detail ? ' - ' + detail : ''}`); }
  else { fail++; console.log(`  [FAIL] ${name}${detail ? ' - ' + detail : ''}`); }
};

console.log(`\nRoute sweep against ${API_BASE} (${routes.length} routes declared)\n`);

// --- start the scratch service -------------------------------------------
service = spawn(process.execPath, [path.join(ROOT, 'backend', 'server.js')], {
  env: {
    ...process.env,
    ATTESTOR_PORT: String(PORT),
    ATTESTOR_DATA_DIR: SCRATCH,
    ATTESTOR_DB: path.join(SCRATCH, 'route-test.db'),
    ATTESTOR_API_KEY: KEY,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serviceLog = '';
service.stdout.on('data', (d) => { serviceLog += d.toString(); });
service.stderr.on('data', (d) => { serviceLog += d.toString(); });

let up = false;
for (let i = 0; i < 60; i++) {
  try {
    const res = await fetch(`${API_BASE}/api/health`, { signal: AbortSignal.timeout(1000) });
    if (res.ok) { up = true; break; }
  } catch { /* not yet */ }
  await new Promise((r) => setTimeout(r, 250));
}
if (!up) {
  console.error('[attestor-routes] the scratch service never came up:');
  console.error(serviceLog.slice(-2000));
  stopService();
  process.exit(1);
}

const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` };
// Path params get a harmless placeholder that cannot exist.
const fill = (p) => p.replace(/:[A-Za-z_]+/g, 'probe_no_such_id');

const serverErrors = [];
for (const r of routes) {
  if (r.method !== 'GET') continue; // never call a mutating route from a probe
  let status = 0;
  let body = '';
  try {
    const res = await fetch(API_BASE + fill(r.path), { headers: H, signal: AbortSignal.timeout(8000) });
    status = res.status;
    body = (await res.text()).slice(0, 200);
  } catch (e) {
    status = 0;
    body = e.message;
  }
  if (status === 0 || String(status).startsWith('5')) {
    serverErrors.push(`${r.method} ${r.path} -> ${status} ${body}`);
  }
}

ok('no read-only route returns a server error', serverErrors.length === 0,
  serverErrors.length ? `${serverErrors.length} failing` : `${routes.length} routes, all answered`);

// A route that answers 5xx on a filtered query is the bug this catches, so
// assert the filtered forms explicitly too.
const filtered = [
  '/api/prices/declared?nodeLicence=lic_probe',
  '/api/prices/declared?aimSlot=2',
  '/api/prices/declared?endpoint=%2Fpredict',
  '/api/prices/check?nodeLicence=lic_probe&aimSlot=2&endpoint=%2Fpredict&observed=8',
  '/api/audit?limit=10',
];
for (const p of filtered) {
  let status = 0;
  let body = '';
  try {
    const res = await fetch(API_BASE + p, { headers: H, signal: AbortSignal.timeout(8000) });
    status = res.status;
    body = (await res.text()).slice(0, 160);
  } catch (e) {
    body = e.message;
  }
  ok(`filtered query answers 2xx: ${p}`,
    status >= 200 && status < 300,
    status === 0 ? body : `${status} ${body.slice(0, 90)}`);
}

// The heartbeat is a POST, so it is called here deliberately - it creates one
// retention row and is the route that had the placeholder bug.
const hb = await fetch(`${API_BASE}/api/retention/heartbeat`, {
  method: 'POST',
  headers: H,
  body: JSON.stringify({ installId: 'route_probe_install', userRef: 'route_probe' }),
});
ok('the retention heartbeat answers 2xx', hb.status >= 200 && hb.status < 300,
  `${hb.status} ${(await hb.text()).slice(0, 90)}`);

// And it must refuse a missing field with a 4xx, not a 500.
const hbBad = await fetch(`${API_BASE}/api/retention/heartbeat`, {
  method: 'POST',
  headers: H,
  body: JSON.stringify({}),
});
ok('the heartbeat refuses a missing installId with 4xx',
  hbBad.status >= 400 && hbBad.status < 500,
  `${hbBad.status} ${(await hbBad.text()).slice(0, 90)}`);

// The new POST routes are probed deliberately, with bodies that MUST be
// refused. A malformed body that produces a 500 instead of a 4xx is the
// exact class of defect this sweep exists to catch - the parameter-binding
// bug that hid behind a valid-looking route.
//
// `expect` lists the acceptable clean refusals. Where a probe hits an
// earlier validation first, more than one 4xx is acceptable - what matters
// is that the answer is a refusal and never a server error.
const postProbes = [
  { path: '/api/deployment', body: { mode: 'not-a-mode' }, expect: [400] },
  { path: '/api/deployment', body: {}, expect: [400] },
  { path: '/api/deployment', body: { mode: 'node' }, expect: [400] },
  { path: '/api/disclose', body: {}, expect: [400] },
  // The outcome does not exist, so the lookup refuses it before the field
  // list is ever examined. Both a 400 and a 404 are clean refusals.
  { path: '/api/disclose', body: { outcomeId: 'probe_no_such_id' }, expect: [400, 404] },
  { path: '/api/disclose', body: { outcomeId: 'probe_no_such_id', fields: 'not-an-array' }, expect: [400, 404] },
];
for (const probe of postProbes) {
  let status = 0;
  let body = '';
  try {
    const res = await fetch(`${API_BASE}${probe.path}`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify(probe.body),
      signal: AbortSignal.timeout(8000),
    });
    status = res.status;
    body = (await res.text()).slice(0, 160);
  } catch (e) {
    body = e.message;
  }
  ok(`POST ${probe.path} ${JSON.stringify(probe.body)} is refused cleanly`,
    probe.expect.includes(status),
    status === 0 ? body : `${status} ${body.slice(0, 90)}`);
}

stopService();

console.log('');
console.log(`${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
