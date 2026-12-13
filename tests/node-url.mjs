/**
 * THE NODE-URL SURFACE.
 *
 * The declared node URL is the one place operator input is turned into an
 * outbound request, so it gets its own permanent regression test rather
 * than being folded into the general suite.
 *
 * It runs against its OWN server and its OWN database on its OWN port, so
 * it can never touch production evidence.
 *
 * Questions:
 *   1. Is the declared node URL validated at all?
 *   2. Can the report be used to read whatever service it is pointed at?
 *   3. Is a fetch that never returns bounded?
 *   4. Does the service notice when the node that answers is not the node
 *      this witness declares?
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 8897;
const BASE = `http://127.0.0.1:${PORT}`;
// THE SCRATCH DIRECTORY IS DERIVED FROM THIS REPO, NEVER HARDCODED.
//
// A hardcoded absolute path means the suite writes its scratch database and
// its scratch signing identity into WHATEVER installation happens to live at
// that path - so running the suite from a fresh clone writes into someone
// else's production data directory, next to the real audit chain. The
// scratch directory is derived from the repo that is running the test.
const SCRATCH = path.join(ROOT, 'test-scratch', 'node-url');
const BOOT = 'att_probe_node_0123456789abcdef';

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  PASS  ${name}${detail ? ' - ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' - ' + detail : ''}`); }
}

function startServer() {
  const p = spawn(process.execPath, [path.join(ROOT, 'backend', 'server.js')], {
    env: { ...process.env, ATTESTOR_PORT: String(PORT), ATTESTOR_DATA_DIR: SCRATCH,
           ATTESTOR_DB: path.join(SCRATCH, 'probe.db'), ATTESTOR_API_KEY: BOOT },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stdout.on('data', () => {}); p.stderr.on('data', () => {});
  return p;
}
async function waitUp() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return true; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}
async function api(method, p, { body, key } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key) headers['Authorization'] = `Bearer ${key}`;
  const res = await fetch(`${BASE}${p}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* not json */ }
  return { status: res.status, body: json };
}
const declare = (nodeUrl, nodeLicence = 'PLUG-LIC') =>
  api('POST', '/api/deployment', { body: { mode: 'node', nodeUrl, nodeLicence }, key: BOOT });

async function main() {
  fs.rmSync(SCRATCH, { recursive: true, force: true });
  fs.mkdirSync(SCRATCH, { recursive: true });

  // Accepts the connection and NEVER answers.
  const blackhole = http.createServer(() => { /* deliberately silent */ });
  await new Promise((r) => blackhole.listen(8898, '127.0.0.1', r));

  // Answers, and includes fields that are NOT part of a node's identity.
  let hit = 0;
  const echo = http.createServer((req, res) => {
    hit += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      licence: 'PLUG-LIC', name: 'Fake AIM Node',
      secretField: 'SUPERSECRET-INTERNAL-PAYLOAD',
      dbPassword: 'hunter2',
    }));
  });
  await new Promise((r) => echo.listen(8899, '127.0.0.1', r));

  const svc = startServer();
  if (!await waitUp()) { console.log('service did not start'); process.exit(2); }

  // --- 1. is the URL validated? ---
  const junk = await declare('not-a-url');
  check('1a a malformed node URL is rejected at declaration',
    junk.status === 400, `status=${junk.status}`);

  const fileUrl = await declare('file:///C:/Windows/win.ini');
  check('1b a file:// node URL is rejected at declaration',
    fileUrl.status === 400, `status=${fileUrl.status}`);

  const creds = await declare('http://user:pass@127.0.0.1:8899');
  check('1c a node URL carrying credentials is rejected',
    creds.status === 400, `status=${creds.status}`);

  const query = await declare('http://127.0.0.1:8899?a=b');
  check('1d a node URL with a query string is rejected',
    query.status === 400, `status=${query.status}`);

  const dataUrl = await declare('data:text/plain,hello');
  check('1e a data: node URL is rejected',
    dataUrl.status === 400, `status=${dataUrl.status}`);

  // --- 2. can the report read the target's body? ---
  hit = 0;
  await declare('http://127.0.0.1:8899/anything');
  const report = await api('GET', '/api/deployment');
  const serialised = JSON.stringify(report.body);
  check('2a the target was really fetched', hit > 0, `hit ${hit} time(s)`);
  check('2b non-identity fields of the target are NOT passed through',
    !serialised.includes('SUPERSECRET-INTERNAL-PAYLOAD') && !serialised.includes('hunter2'),
    'the report carries only the node identity fields');
  check('2c the node identity IS reported',
    report.body?.node?.info?.licence === 'PLUG-LIC',
    `licence=${report.body?.node?.info?.licence}`);

  // --- 3. is a fetch that never returns bounded? ---
  const t0 = Date.now();
  await declare('http://127.0.0.1:8898/hang');
  const elapsed = Date.now() - t0;
  check('3a a target that never answers is bounded by a timeout',
    elapsed < 9000, `the declaration took ${elapsed}ms`);

  // --- 4. does the service notice a node that is not the declared node? ---
  await declare('http://127.0.0.1:8899', 'PLUG-LIC');
  const good = await api('GET', '/api/deployment');
  check('4a a matching licence is reported as matching and ready',
    good.body?.licenceMatches === true && good.body?.ready === true,
    `licenceMatches=${good.body?.licenceMatches} ready=${good.body?.ready}`);

  await declare('http://127.0.0.1:8899', 'SOME-OTHER-LICENCE');
  const bad = await api('GET', '/api/deployment');
  check('4b a node that answers with a different licence is NOT reported as ready',
    bad.body?.licenceMatches === false && bad.body?.ready === false,
    `licenceMatches=${bad.body?.licenceMatches} ready=${bad.body?.ready}`);
  check('4c the mismatch is explained in the readiness notes',
    (bad.body?.readiness || []).some((r) => /MISMATCH/.test(r)),
    (bad.body?.readiness || []).find((r) => /MISMATCH/.test(r))?.slice(0, 90) || 'no mismatch note');

  blackhole.close(); echo.close();
  svc.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));

  console.log('\n--------------------------------------------------');
  console.log(`Node-URL probe: ${pass} passed, ${fail} failed`);
  console.log('--------------------------------------------------');
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error('crashed:', e); process.exit(2); });
