/**
 * THE SPEND CAP.
 *
 * A permit's spend cap is one of the core promises of the whole system: a
 * caller that holds a permit cannot spend more than the cap allows. This
 * suite runs against its OWN server, its OWN database and its OWN fake node
 * on its OWN ports, so it can never touch production evidence.
 *
 * Questions:
 *   1. Is the cap tested BEFORE the node is called, or only after?
 *   2. Can concurrent calls on one permit push the cumulative spend past
 *      the cap?
 *   3. When the node charges more than the operator declared, is the
 *      breach visible in the chain or hidden in the numbers?
 *   4. Can a receipt be reconciled against a DIFFERENT node's declared
 *      price?
 *
 * Note on port 8900: the fake node binds it for the life of this suite.
 *
 * Three checks against a real scratch service and a real fake node:
 *
 *   C1  a call that would cross the cap is REFUSED BEFORE the node is called
 *   C2  N concurrent calls on one permit cannot push the cumulative spend
 *       past the cap
 *   C3  the node's observed cost is recorded, and a breach is stated in the
 *       chain rather than hidden
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRATCH = path.join(ROOT, 'test-scratch', 'spend-cap');
const PORT = 8899;
const NODE_PORT = 8900;

fs.rmSync(SCRATCH, { recursive: true, force: true });
fs.mkdirSync(SCRATCH, { recursive: true });

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}  ${detail}`); }
};

// --- a fake node that reports a price and counts the calls it received -----
const nodeHits = { n: 0 };
const nodeServer = spawn(process.execPath, ['-e', `
const http = require('http');
let hits = 0;
http.createServer((req, res) => {
  if (req.url.startsWith('/aim/')) {
    hits++;
    fs.writeFileSync(process.env.HITFILE, String(hits));
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.writeHead(402, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ costData: { estimated_cost: 7 }, txId: 'tx-' + hits }));
    });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ licence: 'LIC-NODE', slot: 0 }));
}).listen(${NODE_PORT}, '127.0.0.1');
`], { env: { ...process.env, HITFILE: path.join(SCRATCH, 'hits.txt') }, stdio: 'ignore' });

// --- the service ------------------------------------------------------------
const svc = spawn(process.execPath, [path.join(ROOT, 'backend/server.js')], {
  env: {
    ...process.env,
    ATTESTOR_PORT: String(PORT),
    ATTESTOR_DATA_DIR: SCRATCH,
    ATTESTOR_API_KEY: 'scratch-key-for-spend-cap',
  },
  stdio: 'ignore',
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitPort(p) {
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://127.0.0.1:${p}/api/health`); if (r.ok) return true; } catch { /* not up */ }
    await sleep(200);
  }
  return false;
}

async function api(method, p, body, key = 'scratch-key-for-spend-cap') {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j = null; try { j = await r.json(); } catch { /* not json */ }
  return { status: r.status, body: j };
}

try {
  if (!await waitPort(PORT)) throw new Error('the scratch service did not start');

  const agent = await api('POST', '/api/agents', { name: 'spend-cap-probe', kind: 'remote' });
  const agentId = agent.body.id;
  const expiry = new Date(Date.now() + 3600_000).toISOString();

  // THE OPERATOR DECLARES THE NODE. A private address is only callable once
  // the operator has declared it, so a caller cannot point a call at some
  // other internal service this machine can reach.
  await api('POST', '/api/deployment', { mode: 'buyer', nodeUrl: `http://127.0.0.1:${NODE_PORT}` });

  // The node licence + slot + endpoint the declaration is for.
  const LIC = 'LIC-NODE';
  const decl = await api('GET', '/api/prices/declared');
  const slot = 0;
  const endpoint = '/predict';

  // The declared price is 7 and the node charges 7.
  await api('POST', '/api/prices/declare', {
    nodeLicence: LIC, aimSlot: slot, endpoint, declaredPrice: 7, currency: 'USDC',
  });

  // ---- C1: a call that crosses the cap is refused BEFORE the node is called
  const p1 = await api('POST', '/api/permits', {
    agentId, aimSlot: slot, endpoint, scope: ['write'], expiryAt: expiry, spendCap: 10,
  });
  const permitId = p1.body.id;

  const first = await api('POST', '/api/call/aim', {
    permitId, nodeUrl: `http://127.0.0.1:${NODE_PORT}`, nodeLicence: LIC, aimSlot: slot, endpoint, method: 'POST',
  });
  check('the first call within the cap succeeds', first.status === 200, `got ${first.status} ${JSON.stringify(first.body)}`);
  check('the cap was tested against the declared price up front',
    first.body?.spendCap?.enforcedUpFront === true, JSON.stringify(first.body?.spendCap));
  const afterFirst = await api('GET', `/api/permits/${permitId}`);
  check('the observed cost was charged against the permit',
    Number(afterFirst.body?.spent) === 7, `spent=${afterFirst.body?.spent}`);

  const hitsBefore = Number(fs.readFileSync(path.join(SCRATCH, 'hits.txt'), 'utf8'));

  const second = await api('POST', '/api/call/aim', {
    permitId, nodeUrl: `http://127.0.0.1:${NODE_PORT}`, nodeLicence: LIC, aimSlot: slot, endpoint, method: 'POST',
  });
  check('a call that would cross the cap is refused', second.status === 403, `got ${second.status} ${JSON.stringify(second.body)}`);
  check('the refusal names the cap', /cap/i.test(second.body?.error ?? ''), JSON.stringify(second.body));
  const hitsAfter = Number(fs.readFileSync(path.join(SCRATCH, 'hits.txt'), 'utf8'));
  check('the node was NOT called for the refused request', hitsAfter === hitsBefore,
    `node hits went ${hitsBefore} -> ${hitsAfter}`);
  const afterSecond = await api('GET', `/api/permits/${permitId}`);
  check('the cumulative spend did not move past the cap',
    Number(afterSecond.body?.spent) === 7, `spent=${afterSecond.body?.spent}`);

  // ---- C2: concurrent calls cannot push the spend past the cap
  const p2 = await api('POST', '/api/permits', {
    agentId, aimSlot: slot, endpoint, scope: ['write'], expiryAt: expiry, spendCap: 10,
  });
  const concurrentPermit = p2.body.id;
  const results = await Promise.all(Array.from({ length: 6 }, () => api('POST', '/api/call/aim', {
    permitId: concurrentPermit, nodeUrl: `http://127.0.0.1:${NODE_PORT}`, nodeLicence: LIC,
    aimSlot: slot, endpoint, method: 'POST',
  })));
  const okCount = results.filter((r) => r.status === 200).length;
  const deniedCount = results.filter((r) => r.status === 403).length;
  check('of 6 concurrent calls on a cap of 10 with a price of 7, exactly one is allowed',
    okCount === 1, `allowed=${okCount} denied=${deniedCount} statuses=${results.map((r) => r.status).join(',')}`);
  check('the rest are refused', deniedCount === 5, `denied=${deniedCount}`);
  const afterConcurrent = await api('GET', `/api/permits/${concurrentPermit}`);
  check('the cumulative spend stayed within the cap under concurrency',
    Number(afterConcurrent.body?.spent) <= 10, `spent=${afterConcurrent.body?.spent}`);

  // ---- C3: a node that charges more than declared is recorded AND flagged
  const p3 = await api('POST', '/api/permits', {
    agentId, aimSlot: slot, endpoint: '/over', scope: ['write'], expiryAt: expiry, spendCap: 5,
  });
  // The operator declared 1; the node charges 7. The cap of 5 is enough to
  // authorise the DECLARED price, so the call goes out - and then the node
  // charges more than declared and the cap is breached.
  await api('POST', '/api/prices/declare', {
    nodeLicence: LIC, aimSlot: slot, endpoint: '/over', declaredPrice: 1, currency: 'USDC',
  });
  const over = await api('POST', '/api/call/aim', {
    permitId: p3.body.id, nodeUrl: `http://127.0.0.1:${NODE_PORT}`, nodeLicence: LIC,
    aimSlot: slot, endpoint: '/over', method: 'POST',
  });
  check('the over-declaring call is recorded', over.status === 200, `got ${over.status}`);
  const chain = await api('GET', '/api/audit');
  const spendRows = (chain.body?.entries ?? chain.body ?? []).filter((e) => e.action === 'permit.spend');
  const flagged = spendRows.filter((e) => e.detail?.capExceeded === true);
  check('the chain states that the cap was exceeded when the node charged more than declared',
    flagged.length >= 1, `spend rows=${spendRows.length} flagged=${flagged.length}`);

  // ---- the declaration must match the licence exactly
  // A FRESH permit, because p3 is now over its cap on purpose.
  const p4 = await api('POST', '/api/permits', {
    agentId, aimSlot: slot, endpoint, scope: ['write'], expiryAt: expiry, spendCap: 100,
  });
  const noLic = await api('POST', '/api/call/aim', {
    permitId: p4.body.id, nodeUrl: `http://127.0.0.1:${NODE_PORT}`,
    aimSlot: slot, endpoint, method: 'POST',
  });
  check('a call without a licence does not reconcile against another node\'s declaration',
    noLic.body?.reconciliation?.status === 'unverified', JSON.stringify(noLic.body?.reconciliation));
  check('the response says the cap could not be tested up front',
    noLic.body?.spendCap?.enforcedUpFront === false, JSON.stringify(noLic.body?.spendCap));
} finally {
  svc.kill();
  nodeServer.kill();
}

console.log(`\nSpend-cap probe: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
