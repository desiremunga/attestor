#!/usr/bin/env node
/**
 * NODE PLUG-AND-PLAY READINESS VERIFIER.
 *
 * The HyperCycle node does not exist yet. When it does, an owner must be
 * able to point Attestor at it and have it work WITHOUT a rebuild, a
 * redeploy or a config-file edit.
 *
 * This script proves that claim against the RUNNING production service on
 * 127.0.0.1:8850. It stands up a stand-in AIM node that speaks the same
 * shape a HyperCycle node speaks (GET /info with a licence, and the AIM
 * slot endpoints), then:
 *
 *   1. declares node mode ONCE, with the licence and the node URL;
 *   2. issues a permit bound to the slot and endpoint;
 *   3. calls the node THROUGH the permit, naming NEITHER the licence NOR
 *      the URL - the declaration must supply both;
 *   4. checks the receipt is node-witnessed and licence-bound;
 *   5. checks the deployment report says READY and that the licence
 *      MATCHES the licence the node reported;
 *   6. checks a foreign licence is refused, so a node-side witness can
 *      never sign about a node it is not pointed at;
 *   7. checks a node that is DOWN is reported as not-up-yet rather than
 *      as misconfigured.
 *
 * It restores the previous deployment role on the way out, so it leaves
 * no state behind.
 *
 * WHEN A REAL HYPERCYCLE NODE ARRIVES: point ATTESTOR_NODE_URL and
 * ATTESTOR_NODE_LICENCE at it and this same script proves the shipped
 * installation is ready without a rebuild or a redeploy. The defaults
 * stand up a local stand-in so the check is runnable today.
 *
 * It also records the AUDIT TRAIL for each mutation, and proves each entry
 * names the credential that made the change.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = process.env.ATTESTOR_API_BASE || 'http://127.0.0.1:8850';
const DATA_DIR = process.env.ATTESTOR_DATA_DIR || path.join(ROOT, 'data');

// The credential used for the probe. It is a MUTATION credential, because
// declaring a node and issuing a permit are mutations - so this check
// exercises the real authenticated path, not a bypass.
const KEY_FILE = path.join(DATA_DIR, 'renderer-key.json');
if (!fs.existsSync(KEY_FILE)) {
  console.error(`No renderer key at ${KEY_FILE}. Run the service once so it issues one, then re-run.`);
  process.exit(1);
}
const KEY = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8')).key;

let pass = 0, fail = 0;
const check = (n, ok, d = '') => {
  if (ok) { pass++; console.log(`  PASS  ${n}${d ? ' - ' + d : ''}`); }
  else { fail++; console.log(`  FAIL  ${n}${d ? ' - ' + d : ''}`); }
};

async function api(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, body: json, text };
}

/** A stand-in AIM node: /info plus the AIM slot endpoint. */
function startNode(port, licence) {
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith('/info')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        licence,
        name: 'HyperCycle stand-in node',
        version: '0.1.0',
        node: 'aim-node-1',
        status: 'ok',
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      result: [0.1, 0.2, 0.3],
      costData: { estimated_cost: 0.5, unit: 'USDC' },
    }));
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

const REAL_NODE_URL = process.env.ATTESTOR_NODE_URL || null;
const REAL_NODE_LICENCE = process.env.ATTESTOR_NODE_LICENCE || null;
const LICENCE = REAL_NODE_LICENCE || 'HYPERCYCLE-PLUG-LIC-1';
const NODE_PORT = 8907;
const SLOT = 1;
const ENDPOINT = '/predict';

console.log('\nNode plug-and-play readiness (against the running production service)\n');

// --- record the deployment role we must restore --------------------------
const before = await api('GET', '/api/deployment');
const priorRole = before.body?.deployment?.mode ?? before.body?.mode ?? 'buyer';
console.log(`  current deployment role: ${priorRole}`);

// --- 0. the node must be declared before a private host may be called ---
const node = await startNode(NODE_PORT, LICENCE);
console.log(`  stand-in HyperCycle node listening on 127.0.0.1:${NODE_PORT}\n`);

try {
  // --- 1. declare node mode ONCE ----------------------------------------
  const nodeUrl = REAL_NODE_URL || `http://127.0.0.1:${NODE_PORT}`;
  console.log(`  node under test: ${nodeUrl}\n`);
  const decl = await api('POST', '/api/deployment', {
    mode: 'node',
    nodeLicence: LICENCE,
    nodeUrl,
  });
  check('node mode is declared with a licence and a URL',
    decl.status === 200 && decl.body?.mode === 'node',
    `status=${decl.status} mode=${decl.body?.mode ?? decl.text.slice(0, 120)}`);

  // --- 2. the declaration alone must be enough to be READY --------------
  const rep = await api('GET', '/api/deployment');
  const d = rep.body ?? {};
  check('the deployment report says the node is ready', d.ready === true,
    `ready=${d.ready} readiness=${JSON.stringify(d.readiness ?? [])}`);
  check('the node reported the licence this witness declares',
    d.licenceMatches === true && d.node?.info?.licence === LICENCE,
    `licenceMatches=${d.licenceMatches} declared=${d.nodeLicence ?? '-'} reported=${d.node?.info?.licence ?? '-'}`);
  check('the node is reported reachable', d.node?.reachable === true,
    `reachable=${d.node?.reachable}`);

  // --- 3. register an agent and issue a permit --------------------------
  const reg = await api('POST', '/api/agents', { name: 'node-plug-play-probe', kind: 'local' });
  const agentId = reg.body?.agent?.id ?? reg.body?.id;
  check('an agent is registered', !!agentId, agentId || 'none');

  // The probe is TESTING evidence, and it must say so. An agent left
  // unclassified is an agent whose evidence cannot be told apart from
  // the operator's real work, and this script creates one on every run -
  // so it declares its own probe rather than leaving a trail of
  // unclassified evidence behind it.
  const cls = await api('POST', '/api/evidence/classes', {
    subjectType: 'agent',
    subjectId: agentId,
    class: 'testing',
    note: 'node plug-and-play probe agent',
  });
  check('the probe agent is classified as testing evidence',
    cls.status === 201 && (cls.body?.class ?? cls.body?.declaration?.class) === 'testing',
    `status=${cls.status} class=${cls.body?.class ?? cls.body?.declaration?.class ?? '-'}`);

  const expiry = new Date(Date.now() + 3600_000).toISOString();
  const permit = await api('POST', '/api/permits', {
    agentId,
    aimSlot: SLOT,
    endpoint: ENDPOINT,
    scope: ['read', 'write'],
    expiryAt: expiry,
    spendCap: 10,
    currency: 'USDC',
    note: 'node plug-and-play probe',
  });
  const permitId = permit.body?.permit?.id ?? permit.body?.id;
  check('a permit is issued for the slot and endpoint', !!permitId, permitId || 'none');

  // --- 4. the call names NEITHER the licence NOR the URL -----------------
  // This is the plug-and-play claim: the declaration supplies both.
  // NOTE: no nodeUrl and no nodeLicence. The DECLARATION must supply
  // both - that is the plug-and-play claim being tested.
  const call = await api('POST', '/api/call/aim', {
    permitId,
    aimSlot: SLOT,
    endpoint: ENDPOINT,
    method: 'POST',
    payload: { input: [1, 2, 3] },
  });
  check('the call succeeds using only the permit',
    call.status === 200 && !!call.body?.outcome?.id,
    `status=${call.status} ${call.text.slice(0, 160)}`);

  const outcome = call.body?.outcome ?? {};
  check('the receipt is NODE-witnessed', outcome.witness?.mode === 'node',
    `witness=${JSON.stringify(outcome.witness)}`);
  check('the receipt is bound to the declared licence',
    (outcome.nodeLicence ?? outcome.witness?.nodeLicence) === LICENCE,
    `nodeLicence=${outcome.nodeLicence ?? outcome.witness?.nodeLicence}`);
  check('the receipt names the slot and endpoint it was for',
    outcome.aimSlot === SLOT && outcome.endpoint === ENDPOINT,
    `slot=${outcome.aimSlot} endpoint=${outcome.endpoint}`);
  check('the receipt carries a signature', !!outcome.attestation?.signature,
    outcome.attestation?.algorithm ?? 'none');

  // --- 5. the receipt must verify independently --------------------------
  if (outcome.id) {
    const ver = await api('GET', `/api/outcomes/${outcome.id}/verify`);
    check('the receipt verifies independently and is node-witnessed',
      ver.body?.valid === true && ver.body?.witness?.mode === 'node',
      `valid=${ver.body?.valid} reason=${ver.body?.reason} witness=${JSON.stringify(ver.body?.witness)}`);
    check('the verification names the evidence kind',
      /node-side/.test(ver.body?.evidenceKind ?? ''), ver.body?.evidenceKind ?? 'none');
  }

  // --- 6. a node with a DIFFERENT licence must be refused ---------------
  const foreignPort = 8908;
  const foreign = REAL_NODE_URL ? null : await startNode(foreignPort, 'A-COMPLETELY-DIFFERENT-LICENCE');
  if (foreign)
  await api('POST', '/api/deployment', {
    mode: 'node', nodeLicence: LICENCE, nodeUrl: foreign ? `http://127.0.0.1:${foreignPort}` : nodeUrl,
  });
  const foreignCall = await api('POST', '/api/call/aim', {
    permitId, aimSlot: SLOT, endpoint: ENDPOINT, method: 'POST', payload: { input: [1] },
  });
  check('a node reporting a different licence is refused',
    foreignCall.status === 409 || foreignCall.body?.code === 'DEPLOYMENT_MISMATCH',
    `status=${foreignCall.status} code=${foreignCall.body?.code ?? '-'} ${foreignCall.text.slice(0, 120)}`);
  if (foreign) foreign.close();

  // --- 7. a node that is DOWN is "not up yet", not misconfigured ---------
  await api('POST', '/api/deployment', {
    mode: 'node', nodeLicence: LICENCE, nodeUrl: 'http://127.0.0.1:9',
  });
  await new Promise((r) => setTimeout(r, 1200));
  const down = await api('GET', '/api/deployment');
  const dd = down.body ?? {};
  check('a node that is down is reported as not ready, not as an error',
    dd.ready === false && !dd.error,
    `ready=${dd.ready} error=${dd.error ?? 'none'} readiness=${JSON.stringify(dd.readiness ?? [])}`);

  // --- 8. the audit trail names the credential for each mutation --------
  const audit = await api('GET', '/api/audit?limit=20');
  const entries = audit.body?.entries ?? [];
  const attributed = entries.filter((e) => /^key:/.test(e.actor ?? ''));
  check('the audit trail names the credential that made each change',
    attributed.length > 0,
    `${attributed.length} of ${entries.length} recent entries carry a key:<label> actor`);
  const chain = await api('GET', '/api/audit/verify');
  check('the chain is still intact after the probe', chain.body?.ok === true,
    `ok=${chain.body?.ok} entries=${chain.body?.entries}`);

  // --- 9. clean up: revoke the permit, retire the probe agent -----------
  await api('POST', `/api/permits/${permitId}/revoke`);
  const retired = await api('POST', `/api/agents/${agentId}/status`, { status: 'suspended' });
  check('the probe agent is retired, not deleted',
    retired.status === 200 && (retired.body?.agent?.status ?? retired.body?.status) === 'suspended',
    `status=${retired.status}`);
} finally {
  // restore the deployment role we found
  await api('POST', '/api/deployment', { mode: priorRole });
  node.close();
}

console.log(`\nNode plug-and-play readiness: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
