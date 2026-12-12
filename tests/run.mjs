/**
 * Attestor test suite.
 *
 * These tests are the PRODUCT CLAIM. Attestor exists to make an agent's
 * authority scoped and its history tamper-evident, so the suite attacks
 * those properties directly:
 *
 *   - a revoked permit authorises nothing
 *   - an expired permit authorises nothing
 *   - a permit's scope does not widen after issue
 *   - a permit's spend cap is enforced
 *   - a tampered attestation fails verification
 *   - a tampered audit row breaks the chain
 *   - a mutation without a key is refused
 *   - the service never moves money
 *
 * The suite runs against a REAL HTTP server on a scratch database. It does
 * not import the modules directly: a test that calls the function proves
 * nothing about what the HTTP surface does, and the HTTP surface is what
 * the MCP server and the renderer actually use.
 *
 * Usage: node tests/run.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PORT = Number(process.env.ATTESTOR_TEST_PORT || 8891);
const BASE = `http://127.0.0.1:${PORT}`;
const SCRATCH = path.join(os.tmpdir(), `attestor-test-${Date.now()}`);

fs.mkdirSync(SCRATCH, { recursive: true });

// POINT THIS PROCESS AT THE SCRATCH DATABASE BEFORE ANYTHING IMPORTS db.js.
//
// backend/lib/db.js resolves its database file from the environment AT IMPORT
// TIME. The tamper tests below import it directly to reach the storage
// layer - and if this process still points at the project database, those
// tests would rewrite the operator's REAL audit chain to prove that
// tampering is detected. The scratch path is set here, before the first
// import, so a direct import and the spawned server share one database.
process.env.ATTESTOR_DATA_DIR = SCRATCH;
process.env.ATTESTOR_DB = path.join(SCRATCH, 'test.db');
process.env.ATTESTOR_PORT = String(PORT);
process.env.ATTESTOR_API_KEY = 'att_test_bootstrap_key_0123456789';

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    failures.push(`${name}${detail ? ` - ${detail}` : ''}`);
    console.log(`  FAIL  ${name}${detail ? ` - ${detail}` : ''}`);
  }
}

async function api(pathname, { method = 'GET', body, key, headers = {} } = {}) {
  const h = { 'Content-Type': 'application/json', ...headers };
  if (key) h.Authorization = `Bearer ${key}`;
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, body: json };
}

// ---------------------------------------------------------------------------
// Start the server on a scratch database
// ---------------------------------------------------------------------------

const server = spawn(process.execPath, [path.join(ROOT, 'backend', 'server.js')], {
  env: {
    ...process.env,
    ATTESTOR_PORT: String(PORT),
    ATTESTOR_DATA_DIR: SCRATCH,
    ATTESTOR_DB: path.join(SCRATCH, 'test.db'),
    ATTESTOR_API_KEY: 'att_test_bootstrap_key_0123456789',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d.toString(); });
server.stderr.on('data', (d) => { serverLog += d.toString(); });

async function waitForHealth() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

const up = await waitForHealth();
if (!up) {
  console.error('The test server never came up. Its output:');
  console.error(serverLog);
  server.kill();
  process.exit(1);
}

const KEY = 'att_test_bootstrap_key_0123456789';

try {
  // -------------------------------------------------------------------------
  console.log('\n[1] health and identity');
  // -------------------------------------------------------------------------
  const health = await api('/api/health');
  check('health returns 200', health.status === 200, `got ${health.status}`);
  check('health reports the service name', health.body?.service === 'attestor');
  check('health states that no money moved', health.body?.moneyMoved === false);
  check('audit chain starts intact', health.body?.chain?.ok === true);

  const keyInfo = await api('/api/keys', { method: 'POST', body: { label: 'test' }, key: KEY });
  check('a key can be issued', keyInfo.status === 201, `got ${keyInfo.status}`);
  check('the issued key starts with att_', typeof keyInfo.body?.key === 'string' && keyInfo.body.key.startsWith('att_'));
  const issuedKey = keyInfo.body?.key;

  const keysList = await api('/api/keys', { key: KEY });
  check('the key store lists the issued key', (keysList.body?.keys ?? []).some((k) => k.label === 'test'));
  check('the key store never returns a secret', !(keysList.body?.keys ?? []).some((k) => k.key));

  // -------------------------------------------------------------------------
  console.log('\n[2] authentication');
  // -------------------------------------------------------------------------
  const noKey = await api('/api/agents', { method: 'POST', body: { name: 'x' } });
  check('a mutation without a key is refused', noKey.status === 401, `got ${noKey.status}`);
  check('the refusal names the missing credential', noKey.body?.code === 'NO_CREDENTIAL');

  const badKey = await api('/api/agents', { method: 'POST', body: { name: 'x' }, key: 'att_wrong_key' });
  check('a mutation with a wrong key is refused', badKey.status === 403, `got ${badKey.status}`);

  const readNoKey = await api('/api/agents');
  check('a read without a key is allowed', readNoKey.status === 200, `got ${readNoKey.status}`);

  // -------------------------------------------------------------------------
  console.log('\n[3] agents');
  // -------------------------------------------------------------------------
  const agentRes = await api('/api/agents', { method: 'POST', body: { name: 'Test Agent', kind: 'local' }, key: KEY });
  check('an agent can be created', agentRes.status === 201, `got ${agentRes.status}`);
  const agentId = agentRes.body?.id;
  check('the agent has an id', typeof agentId === 'string' && agentId.startsWith('agt_'));

  const badAgent = await api('/api/agents', { method: 'POST', body: { name: 'x', kind: 'nonsense' }, key: KEY });
  check('an unknown agent kind is refused', badAgent.status === 400, `got ${badAgent.status}`);

  const missingName = await api('/api/agents', { method: 'POST', body: { kind: 'local' }, key: KEY });
  check('an agent without a name is refused', missingName.status === 400, `got ${missingName.status}`);

  // -------------------------------------------------------------------------
  console.log('\n[4] permits - the authority model');
  // -------------------------------------------------------------------------
  const expiry = new Date(Date.now() + 3600_000).toISOString();
  const permitRes = await api('/api/permits', {
    method: 'POST',
    body: { agentId, aimSlot: 0, endpoint: '/predict', scope: ['read'], expiryAt: expiry, spendCap: 10, currency: 'USDC' },
    key: KEY,
  });
  check('a permit can be issued', permitRes.status === 201, `got ${permitRes.status}`);
  const permitId = permitRes.body?.id;
  check('the permit has an id', typeof permitId === 'string' && permitId.startsWith('prm_'));
  check('the permit carries a permit hash', typeof permitRes.body?.permitHash === 'string');

  const permitForGhost = await api('/api/permits', {
    method: 'POST',
    body: { agentId: 'agt_does_not_exist', aimSlot: 0, endpoint: '/predict', scope: ['read'], expiryAt: expiry },
    key: KEY,
  });
  check('a permit for a non-existent agent is refused', permitForGhost.status === 404, `got ${permitForGhost.status}`);

  const permitCheck = await api(`/api/permits/${permitId}/check`);
  check('a fresh permit permits', permitCheck.body?.permitted === true);
  check('the permit check names the reason', permitCheck.body?.reason === 'granted');

  const writeOnReadPermit = await api(`/api/permits/${permitId}/check?method=POST`);
  check('a read-only permit refuses a write', writeOnReadPermit.body?.permitted === false);
  check('the refusal reason is scope_mismatch', writeOnReadPermit.body?.reason === 'scope_mismatch');

  // Spend cap
  const overCap = await api(`/api/permits/${permitId}/check?amount=11`);
  check('the spend cap is enforced', overCap.body?.permitted === false);
  check('the spend cap refusal is named', overCap.body?.reason === 'spend_cap_exceeded');
  check('the remaining budget is reported', overCap.body?.remaining === 10);

  const underCap = await api(`/api/permits/${permitId}/check?amount=5`);
  check('a spend within the cap is permitted', underCap.body?.permitted === true);

  // Expiry
  const expiredRes = await api('/api/permits', {
    method: 'POST',
    body: { agentId, aimSlot: 1, endpoint: '/x', scope: ['read'], expiryAt: new Date(Date.now() - 1000).toISOString() },
    key: KEY,
  });
  const expiredCheck = await api(`/api/permits/${expiredRes.body.id}/check`);
  check('an expired permit refuses', expiredCheck.body?.permitted === false);
  check('the expiry refusal is named', expiredCheck.body?.reason === 'expired');

  // Revocation
  const revokeRes = await api(`/api/permits/${permitId}/revoke`, { method: 'POST', key: KEY });
  check('a permit can be revoked', revokeRes.status === 200, `got ${revokeRes.status}`);
  check('the revoked permit says so', revokeRes.body?.status === 'revoked');
  const revokedCheck = await api(`/api/permits/${permitId}/check`);
  check('a revoked permit authorises nothing', revokedCheck.body?.permitted === false);
  check('the revocation refusal is named', revokedCheck.body?.reason === 'revoked');

  // -------------------------------------------------------------------------
  console.log('\n[5] outcomes and attestations');
  // -------------------------------------------------------------------------
  // A RECEIPT MUST BE BACKED BY A LIVE PERMIT.
  //
  // The permit above was revoked on purpose, so it cannot back a receipt.
  // A fresh, active permit is issued for the outcome, and the refused
  // cases are asserted below.
  const outcomePermitRes = await api('/api/permits', {
    method: 'POST',
    body: { agentId, aimSlot: 0, endpoint: '/predict', scope: ['read'], expiryAt: expiry, spendCap: 10, currency: 'USDC' },
    key: KEY,
  });
  const outcomePermitId = outcomePermitRes.body?.id;
  check('a permit for the outcome is issued', typeof outcomePermitId === 'string');

  const outcomeOnRevoked = await api('/api/outcomes', {
    method: 'POST',
    body: { agentId, permitId, nodeLicence: 'lic_test_001', aimSlot: 0, endpoint: '/predict' },
    key: KEY,
  });
  check('a receipt cannot be backed by a revoked permit', outcomeOnRevoked.status === 409,
    `got ${outcomeOnRevoked.status}`);
  check('the revoked-permit refusal is named', outcomeOnRevoked.body?.code === 'PERMIT_NOT_ACTIVE',
    `code ${outcomeOnRevoked.body?.code}`);

  const outcomeOnExpired = await api('/api/outcomes', {
    method: 'POST',
    body: { agentId, permitId: expiredRes.body.id, nodeLicence: 'lic_test_001', aimSlot: 1, endpoint: '/x' },
    key: KEY,
  });
  check('a receipt cannot be backed by an expired permit', outcomeOnExpired.status === 409,
    `got ${outcomeOnExpired.status}`);
  check('the expired-permit refusal is named', outcomeOnExpired.body?.code === 'PERMIT_EXPIRED',
    `code ${outcomeOnExpired.body?.code}`);

  const otherAgentRes = await api('/api/agents', {
    method: 'POST',
    body: { name: 'other-agent', kind: 'local' },
    key: KEY,
  });
  const otherPermitRes = await api('/api/permits', {
    method: 'POST',
    body: { agentId: otherAgentRes.body.id, aimSlot: 0, endpoint: '/predict', scope: ['read'], expiryAt: expiry },
    key: KEY,
  });
  const outcomeOnOtherAgent = await api('/api/outcomes', {
    method: 'POST',
    body: { agentId, permitId: otherPermitRes.body.id, nodeLicence: 'lic_test_001', aimSlot: 0, endpoint: '/predict' },
    key: KEY,
  });
  check('a receipt cannot be backed by another agent\'s permit', outcomeOnOtherAgent.status === 409,
    `got ${outcomeOnOtherAgent.status}`);
  check('the wrong-agent refusal is named', outcomeOnOtherAgent.body?.code === 'PERMIT_AGENT_MISMATCH',
    `code ${outcomeOnOtherAgent.body?.code}`);

  const outcomeRes = await api('/api/outcomes', {
    method: 'POST',
    body: {
      agentId,
      permitId: outcomePermitId,
      nodeLicence: 'lic_test_001',
      aimSlot: 0,
      endpoint: '/predict',
      method: 'POST',
      requestHash: 'a'.repeat(64),
      resultHash: 'b'.repeat(64),
      priceDeclared: 1,
      priceCharged: 1,
      currency: 'USDC',
    },
    key: KEY,
  });
  check('an outcome can be recorded', outcomeRes.status === 201, `got ${outcomeRes.status} ${JSON.stringify(outcomeRes.body)}`);
  const outcomeId = outcomeRes.body?.id;
  check('the outcome is signed', typeof outcomeRes.body?.attestation?.signature === 'string');
  check('the signature algorithm is named', outcomeRes.body?.attestation?.algorithm === 'Ed25519');
  check('the outcome carries a chain hash', typeof outcomeRes.body?.chainHash === 'string');

  if (!outcomeId) {
    console.log('\nABORT: no outcome was recorded, so the attestation tests cannot run.');
    throw new Error('outcome creation failed');
  }

  const verifyRes = await api(`/api/outcomes/${outcomeId}/verify`);
  check('a fresh attestation verifies', verifyRes.body?.valid === true, `reason ${verifyRes.body?.reason}`);

  // Tamper with the payload and re-verify.
  const fetched = await api(`/api/outcomes/${outcomeId}`);
  const tampered = JSON.parse(JSON.stringify(fetched.body));
  tampered.attestation.payload.priceCharged = 999;
  const tamperedVerify = await (async () => {
    // Verify through a purpose-built check: re-sign against the tampered payload
    // using the server's own verifier would need a route, so exercise the
    // verifier directly against the tampered attestation.
    const mod = await import(pathToFileURL(path.join(ROOT, 'backend', 'lib', 'db.js')).href);
    return mod.verifyAttestation(tampered.attestation);
  })();
  check('a tampered payload fails verification', tamperedVerify.valid === false);
  check('the tamper failure is named', tamperedVerify.reason === 'signature_mismatch', `reason ${tamperedVerify.reason}`);

  const unknownSigner = await (async () => {
    const mod = await import(pathToFileURL(path.join(ROOT, 'backend', 'lib', 'db.js')).href);
    const clone = JSON.parse(JSON.stringify(fetched.body.attestation));
    clone.payload = { ...clone.payload, issuedBy: Buffer.from('not a key').toString('base64') };
    return mod.verifyAttestation(clone);
  })();
  check('an unknown signer is reported as such', unknownSigner.valid === false);
  check('the unknown signer failure is named', unknownSigner.reason === 'unknown_signer', `reason ${unknownSigner.reason}`);

  // -------------------------------------------------------------------------
  console.log('\n[6] deployment role and the prover seam');
  // -------------------------------------------------------------------------
  //
  // WHICH SIDE IS THIS INSTANCE ON? The same service is the buyer-side
  // client and the node-side witness; what differs is whose key signs and
  // whose observations are recorded. The role travels inside the signed
  // payload, so a verifier can tell the two kinds of evidence apart.

  const depDefault = await api('/api/deployment');
  check('the deployment role defaults to buyer', depDefault.body?.mode === 'buyer', `got ${depDefault.body?.mode}`);
  check('the default role is reported as undeclared', depDefault.body?.declared === false);
  check('the deployment route states what buyer-side evidence means',
    typeof depDefault.body?.meaning === 'string' && /buyer/i.test(depDefault.body.meaning));

  const depNoKey = await api('/api/deployment', { method: 'POST', body: { mode: 'node', nodeLicence: 'LIC-1' } });
  check('declaring a deployment role without a key is refused', depNoKey.status === 401, `got ${depNoKey.status}`);

  const depBadMode = await api('/api/deployment', { method: 'POST', body: { mode: 'carrier-pigeon' }, key: KEY });
  check('an unknown deployment mode is refused', depBadMode.status === 400, `got ${depBadMode.status}`);

  const depNoLicence = await api('/api/deployment', { method: 'POST', body: { mode: 'node' }, key: KEY });
  check('a node-side witness must name the node it witnesses', depNoLicence.status === 400, `got ${depNoLicence.status}`);
  check('the refusal explains why a node licence is required',
    /nodeLicence/i.test(depNoLicence.body?.error ?? ''), JSON.stringify(depNoLicence.body));

  // The declared licence and URL are stored, signed into every receipt and
  // shown to the operator. They were accepted with no type check and no
  // length bound at all, which made them a free-text field for anything
  // that could reach the renderer.
  const depLicenceType = await api('/api/deployment', { method: 'POST', body: { mode: 'node', nodeLicence: 12345 }, key: KEY });
  check('a non-string node licence is refused', depLicenceType.status === 400, `got ${depLicenceType.status}`);
  const depLicenceLong = await api('/api/deployment', {
    method: 'POST', body: { mode: 'node', nodeLicence: 'L'.repeat(500) }, key: KEY,
  });
  check('an unbounded node licence is refused', depLicenceLong.status === 400, `got ${depLicenceLong.status}`);
  const depLicenceEmpty = await api('/api/deployment', { method: 'POST', body: { mode: 'node', nodeLicence: '   ' }, key: KEY });
  check('a blank node licence is refused', depLicenceEmpty.status === 400, `got ${depLicenceEmpty.status}`);

  // The permit scope may name verbs OR action capabilities, so the entries
  // are not restricted to a vocabulary - but they are bounded, because the
  // scope is stored, hashed and shown.
  const scopeTooMany = await api('/api/permits', {
    method: 'POST',
    body: { agentId, aimSlot: 0, endpoint: '/x', scope: Array.from({ length: 40 }, (_, i) => `cap${i}`), expiryAt: expiry },
    key: KEY,
  });
  check('an unbounded scope list is refused', scopeTooMany.status === 400, `got ${scopeTooMany.status}`);
  const scopeTooLong = await api('/api/permits', {
    method: 'POST',
    body: { agentId, aimSlot: 0, endpoint: '/x', scope: ['x'.repeat(200)], expiryAt: expiry },
    key: KEY,
  });
  check('an unbounded scope entry is refused', scopeTooLong.status === 400, `got ${scopeTooLong.status}`);
  const noteTooLong = await api('/api/permits', {
    method: 'POST',
    body: { agentId, aimSlot: 0, endpoint: '/x', expiryAt: expiry, note: 'n'.repeat(2000) },
    key: KEY,
  });
  check('an unbounded permit note is refused', noteTooLong.status === 400, `got ${noteTooLong.status}`);
  const currencyTooLong = await api('/api/permits', {
    method: 'POST',
    body: { agentId, aimSlot: 0, endpoint: '/x', expiryAt: expiry, currency: 'C'.repeat(200) },
    key: KEY,
  });
  check('an unbounded currency is refused', currencyTooLong.status === 400, `got ${currencyTooLong.status}`);

  // The buyer-side receipt already recorded above must carry the buyer role.
  const buyerOutcome = await api(`/api/outcomes/${outcomeId}`);
  check('a receipt records the witness role', buyerOutcome.body?.witness?.mode === 'buyer',
    JSON.stringify(buyerOutcome.body?.witness));
  check('the witness role is inside the SIGNED payload',
    buyerOutcome.body?.attestation?.payload?.witness?.mode === 'buyer');

  const buyerVerify = await api(`/api/outcomes/${outcomeId}/verify`);
  check('verification reports which kind of evidence it is',
    /buyer-side/i.test(buyerVerify.body?.evidenceKind ?? ''), JSON.stringify(buyerVerify.body?.evidenceKind));
  check('verification states the role is a self-declaration',
    typeof buyerVerify.body?.caveat === 'string' && /own declaration/i.test(buyerVerify.body.caveat));

  // Now flip the instance to node-side and confirm the role moves into the
  // next receipt.
  const depNode = await api('/api/deployment', {
    method: 'POST',
    body: { mode: 'node', nodeLicence: 'LIC-NODE-1', nodeUrl: 'http://127.0.0.1:9' },
    key: KEY,
  });
  check('a node-side witness can be declared', depNode.body?.mode === 'node', `got ${depNode.body?.mode}`);
  check('the declared node licence is stored', depNode.body?.nodeLicence === 'LIC-NODE-1');

  const nodeOutcomeRes = await api('/api/outcomes', {
    method: 'POST',
    body: { agentId: agentId, nodeLicence: 'LIC-NODE-1', endpoint: '/x', method: 'POST', resultHash: 'h' },
    key: KEY,
  });
  check('a node-side receipt records the node role',
    nodeOutcomeRes.body?.witness?.mode === 'node', JSON.stringify(nodeOutcomeRes.body?.witness));
  check('a node-side receipt names the node it is about',
    nodeOutcomeRes.body?.witness?.nodeLicence === 'LIC-NODE-1');

  // A node-side witness must not sign a receipt about somebody else's node.
  const foreignOutcome = await api('/api/outcomes', {
    method: 'POST',
    body: { agentId: agentId, nodeLicence: 'SOMEONE-ELSES-NODE' },
    key: KEY,
  });
  check('a node-side witness refuses to attest about a different node',
    foreignOutcome.status === 409, `got ${foreignOutcome.status} ${JSON.stringify(foreignOutcome.body)}`);
  check('the refusal names the deployment mismatch', foreignOutcome.body?.code === 'DEPLOYMENT_MISMATCH',
    JSON.stringify(foreignOutcome.body));

  // The AIM call path enforces the same rule. It needs a LIVE permit - the
  // one from the permits section was revoked there on purpose, and the
  // permit check runs BEFORE the deployment check, so a revoked permit
  // would mask the behaviour under test.
  const livePermitRes = await api('/api/permits', {
    method: 'POST',
    body: { agentId, aimSlot: 0, endpoint: '/x', scope: ['read', 'write'], expiryAt: expiry, spendCap: 10, currency: 'USDC' },
    key: KEY,
  });
  check('a live permit exists for the deployment-mismatch test', livePermitRes.status === 201, `got ${livePermitRes.status}`);
  const livePermitId = livePermitRes.body?.id;
  const foreignCall = await api('/api/call/aim', {
    method: 'POST',
    body: {
      permitId: livePermitId,
      nodeUrl: 'http://127.0.0.1:9',
      nodeLicence: 'SOMEONE-ELSES-NODE',
      aimSlot: 0,
      endpoint: '/x',
      method: 'POST',
      payload: {},
    },
    key: KEY,
  });
  check('a node-side witness refuses to call a different node',
    foreignCall.status === 409, `got ${foreignCall.status} ${JSON.stringify(foreignCall.body)}`);
  check('the refusal names the deployment mismatch',
    foreignCall.body?.code === 'DEPLOYMENT_MISMATCH', JSON.stringify(foreignCall.body));

  // Put it back to buyer-side for the remaining sections.
  await api('/api/deployment', { method: 'POST', body: { mode: 'buyer' }, key: KEY });
  const depBack = await api('/api/deployment');
  check('the instance can be put back to buyer-side', depBack.body?.mode === 'buyer');

  // -------------------------------------------------------------------------
  // NODE-SIDE PLUG AND PLAY.
  //
  // The point of node mode is that the operator configures the node ONCE and
  // then everything works without repeating the configuration. These tests
  // prove exactly that: a node-side witness whose AIM call omits the node URL
  // still reaches its declared node, and a witness aimed at a node that is not
  // up yet is still correctly configured.
  // -------------------------------------------------------------------------
  const liveNode = await new Promise((resolve) => {
    const received = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        received.push({ method: req.method, url: req.url, body });
        if (req.url.endsWith('/info')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ licence: 'PLUG-LIC', name: 'Fake AIM Node' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: 'fake-prediction', costData: { estimated_cost: 0.25 } }));
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        received,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });

  const declareLive = await api('/api/deployment', {
    method: 'POST',
    body: { mode: 'node', nodeLicence: 'PLUG-LIC', nodeUrl: liveNode.url },
    key: KEY,
  });
  check('a node-side witness can be pointed at a live node', declareLive.status === 200, `got ${declareLive.status}`);
  check('the live node is reported as reachable', declareLive.body?.node?.reachable === true,
    JSON.stringify(declareLive.body?.node));
  check('the probe reads the node\'s own /info', declareLive.body?.node?.info?.licence === 'PLUG-LIC',
    JSON.stringify(declareLive.body?.node?.info));
  check('a node-side witness with a live node is READY', declareLive.body?.ready === true,
    `ready=${declareLive.body?.ready}`);

  const readiness = declareLive.body?.readiness ?? [];
  check('the readiness report has no missing pieces',
    readiness.length === 3 && !readiness.some((r) => /^MISSING/.test(r)),
    JSON.stringify(readiness));

  // THE PLUG-AND-PLAY PROOF: no nodeUrl is supplied, and the call still
  // reaches the declared node.
  const plugPermit = await api('/api/permits', {
    method: 'POST',
    body: { agentId, aimSlot: 0, endpoint: '/predict', scope: ['read', 'write'], expiryAt: expiry, spendCap: 10, currency: 'USDC' },
    key: KEY,
  });
  const plugPermitId = plugPermit.body?.id;
  const beforePlug = liveNode.received.length;
  const plugCall = await api('/api/call/aim', {
    method: 'POST',
    body: {
      permitId: plugPermitId,
      // NO nodeUrl AND NO nodeLicence - the declared ones must be used.
      aimSlot: 0,
      endpoint: '/predict',
      method: 'POST',
      payload: { input: 'plug and play' },
    },
    key: KEY,
  });
  check('a node-side call without a nodeUrl still succeeds', plugCall.status === 200,
    `got ${plugCall.status} ${JSON.stringify(plugCall.body)}`);
  check('the call reached the DECLARED node', liveNode.received.length > beforePlug,
    `${liveNode.received.length - beforePlug} new request(s) to the fake node`);
  check('the receipt is a node-side receipt',
    plugCall.body?.outcome?.witness?.mode === 'node', JSON.stringify(plugCall.body?.outcome?.witness));
  check('the receipt names the declared node licence',
    plugCall.body?.outcome?.witness?.nodeLicence === 'PLUG-LIC',
    JSON.stringify(plugCall.body?.outcome?.witness));

  // The spend counter moved, so the chain has to say so. Without an entry
  // an auditor could not tell a legitimate increment from an out-of-band
  // edit that lowered the counter to make room under the cap.
  const spendAudit = await api('/api/audit?limit=200');
  const spendEntry = (spendAudit.body?.entries ?? []).find(
    (e) => e.action === 'permit.spend' && e.detail?.permitId === plugPermitId);
  check('the spend increment is in the audit chain', !!spendEntry,
    `actions seen: ${[...new Set((spendAudit.body?.entries ?? []).map((e) => e.action))].join(', ')}`);
  check('the audit entry carries the cumulative spend after the call',
    spendEntry?.detail?.spendAfter === 0.25, JSON.stringify(spendEntry?.detail));
  check('the audit entry carries the cap it was measured against',
    spendEntry?.detail?.spendCap === 10, JSON.stringify(spendEntry?.detail));

  // A node that is not up is a CONFIGURATION that is still correct. It must
  // not be reported as a failure, because the node may simply not have
  // started yet - and nothing is rebuilt when it does.
  const declareDead = await api('/api/deployment', {
    method: 'POST',
    body: { mode: 'node', nodeLicence: 'PLUG-LIC', nodeUrl: 'http://127.0.0.1:1' },
    key: KEY,
  });
  check('declaring a node that is down is accepted, not refused', declareDead.status === 200,
    `got ${declareDead.status} ${JSON.stringify(declareDead.body)}`);
  check('a node that is down is reported as not reachable', declareDead.body?.node?.reachable === false);
  check('a node-side witness with a dead node is NOT ready', declareDead.body?.ready === false,
    `ready=${declareDead.body?.ready}`);
  check('the report says the configuration is still correct',
    (declareDead.body?.readiness ?? []).some((r) => /still correct/i.test(r)),
    JSON.stringify(declareDead.body?.readiness));

  await liveNode.close();

  // Put it back to buyer-side for the remaining sections.
  await api('/api/deployment', { method: 'POST', body: { mode: 'buyer' }, key: KEY });
  const plugDepBack = await api('/api/deployment');
  check('the instance can be put back to buyer-side', plugDepBack.body?.mode === 'buyer');
  check('a buyer-side instance reports no node of its own',
    plugDepBack.body?.node?.configured === false, JSON.stringify(plugDepBack.body?.node));

  // -------------------------------------------------------------------------
  // THE PROVER SEAM. Phase 1 is local redaction and is NOT zero-knowledge.
  // -------------------------------------------------------------------------
  const proverRes = await api('/api/prover');
  check('the prover seam reports an active scheme', typeof proverRes.body?.active === 'string');
  check('the Phase 1 prover is honestly NOT zero-knowledge', proverRes.body?.zk === false, `zk=${proverRes.body?.zk}`);
  check('the prover reports its disclosable fields', Array.isArray(proverRes.body?.disclosableFields));
  check('the prover states what it does not guarantee',
    (proverRes.body?.provers ?? []).some((p) => Array.isArray(p.doesNotGuarantee) && p.doesNotGuarantee.length > 0));

  const discloseFull = await api('/api/disclose', {
    method: 'POST',
    body: { outcomeId },
    key: KEY,
  });
  check('a disclosure can be produced', discloseFull.status === 200, `got ${discloseFull.status} ${JSON.stringify(discloseFull.body)}`);
  check('the disclosure is not zero-knowledge', discloseFull.body?.disclosure?.zk === false);
  check('the disclosure names its scheme', discloseFull.body?.disclosure?.scheme === 'local_redaction');
  check('the disclosure carries the issuer signature', typeof discloseFull.body?.signature === 'string');

  const disclosePartial = await api('/api/disclose', {
    method: 'POST',
    body: { outcomeId, fields: ['outcomeId', 'priceCharged'] },
    key: KEY,
  });
  const disclosed = disclosePartial.body?.disclosure?.disclosed ?? {};
  const withheld = disclosePartial.body?.disclosure?.withheld ?? [];
  check('a disclosure releases only the requested fields',
    Object.keys(disclosed).length === 2 && 'priceCharged' in disclosed && 'resultHash' in disclosed === false,
    JSON.stringify(Object.keys(disclosed)));
  check('a disclosure names what it withheld', withheld.length > 0 && !withheld.includes('priceCharged'));

  const discloseBadField = await api('/api/disclose', {
    method: 'POST',
    body: { outcomeId, fields: ['secretField'] },
    key: KEY,
  });
  check('a disclosure refuses a field it does not publish', discloseBadField.status === 400, `got ${discloseBadField.status}`);

  const discloseNoKey = await api('/api/disclose', { method: 'POST', body: { outcomeId } });
  check('a disclosure without a key is refused', discloseNoKey.status === 401, `got ${discloseNoKey.status}`);

  const discloseMissing = await api('/api/disclose', {
    method: 'POST',
    body: { outcomeId: 'out_does_not_exist' },
    key: KEY,
  });
  check('a disclosure of an unknown outcome is refused', discloseMissing.status === 404, `got ${discloseMissing.status}`);

  // -------------------------------------------------------------------------
  console.log('\n[7] price reconciliation');
  // -------------------------------------------------------------------------
  const declareRes = await api('/api/prices/declare', {
    method: 'POST',
    body: { nodeLicence: 'lic_test_001', aimSlot: 0, endpoint: '/predict', declaredPrice: 5, currency: 'USDC' },
    key: KEY,
  });
  check('a price can be declared', declareRes.status === 201, `got ${declareRes.status}`);

  const matchRes = await api('/api/prices/check?nodeLicence=lic_test_001&aimSlot=0&endpoint=/predict&observed=5');
  check('a matching price is a match', matchRes.body?.match === true);
  check('the match status is named', matchRes.body?.status === 'match');

  const overRes = await api('/api/prices/check?nodeLicence=lic_test_001&aimSlot=0&endpoint=/predict&observed=9');
  check('an overcharge is detected', overRes.body?.status === 'overcharge');
  check('an overcharge is not a match', overRes.body?.match === false);

  const underRes = await api('/api/prices/check?nodeLicence=lic_test_001&aimSlot=0&endpoint=/predict&observed=1');
  check('an undercharge is detected', underRes.body?.status === 'undercharge');

  const unverifiedRes = await api('/api/prices/check?nodeLicence=lic_unknown&aimSlot=9&endpoint=/x&observed=1');
  check('an undeclared price is unverified', unverifiedRes.body?.status === 'unverified');

  // -------------------------------------------------------------------------
  console.log('\n[8] the audit chain');
  // -------------------------------------------------------------------------
  const chainRes = await api('/api/audit/verify');
  check('the chain verifies after all those writes', chainRes.body?.ok === true, JSON.stringify(chainRes.body));

  const auditRes = await api('/api/audit?limit=5');
  check('the audit log is readable', Array.isArray(auditRes.body?.entries));
  check('the audit log has entries', (auditRes.body?.entries ?? []).length > 0);
  const first = auditRes.body?.entries?.[0];
  check('an audit entry links to the previous one', typeof first?.prevHash === 'string');
  check('an audit entry carries its own hash', typeof first?.hash === 'string');

  // Tamper with a row directly in the database and confirm the chain breaks.
  const dbMod = await import(pathToFileURL(path.join(ROOT, 'backend', 'lib', 'db.js')).href);
  const rowToBreak = dbMod.db.prepare('SELECT seq, detail FROM audit ORDER BY seq ASC LIMIT 1').get();
  dbMod.db.prepare('UPDATE audit SET detail = ? WHERE seq = ?').run('{"tampered":true}', rowToBreak.seq);
  const brokenRes = await api('/api/audit/verify');
  check('a tampered audit row breaks the chain', brokenRes.body?.ok === false);
  check('the break location is reported', typeof brokenRes.body?.brokenAt === 'number');

  const outcomeAfterBreak = await api(`/api/outcomes/${outcomeId}/verify`);
  check('an attestation is invalid once the chain is broken', outcomeAfterBreak.body?.valid === false);
  check('the chain break is the stated reason', outcomeAfterBreak.body?.reason === 'chain_broken', `reason ${outcomeAfterBreak.body?.reason}`);

  // Repair it so the rest of the suite sees a clean chain.
  dbMod.db.prepare('UPDATE audit SET detail = ? WHERE seq = ?').run(rowToBreak.detail, rowToBreak.seq);
  const repairedRes = await api('/api/audit/verify');
  check('the chain repairs when the row is restored', repairedRes.body?.ok === true);

  // A TRUNCATED CHAIN IS DETECTED.
  //
  // Deleting the last rows leaves a chain whose links all still verify - a
  // re-walk alone would call it healthy. The head of the chain is recorded
  // outside the chain, so the removal is caught.
  const tail = dbMod.db.prepare('SELECT * FROM audit ORDER BY seq DESC LIMIT 1').get();
  dbMod.db.prepare('DELETE FROM audit WHERE seq = ?').run(tail.seq);
  const truncatedRes = await api('/api/audit/verify');
  check('a truncated chain is reported as broken', truncatedRes.body?.ok === false,
    `ok ${truncatedRes.body?.ok} reason ${truncatedRes.body?.reason}`);
  check('the truncation is named', truncatedRes.body?.reason === 'chain_truncated',
    `reason ${truncatedRes.body?.reason}`);
  // Put the row back exactly as it was, so the chain is whole again.
  dbMod.db.prepare(
    `INSERT INTO audit (seq, ts, action, actor, detail, prev_hash, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(tail.seq, tail.ts, tail.action, tail.actor, tail.detail, tail.prev_hash, tail.hash);
  const afterRestore = await api('/api/audit/verify');
  check('the chain is whole again after the row is restored', afterRestore.body?.ok === true,
    `ok ${afterRestore.body?.ok} reason ${afterRestore.body?.reason}`);

  // -------------------------------------------------------------------------
  console.log('\n[9] proof-of-work evidence pack');
  // -------------------------------------------------------------------------
  const powRes = await api('/api/proof-of-work?nodeLicence=lic_test_001');
  check('the evidence pack is produced', powRes.status === 200, `got ${powRes.status}`);
  check('the pack reports uptime samples', typeof powRes.body?.uptime?.samples === 'number');
  check('the pack reports the chain state', typeof powRes.body?.evidence?.chainOk === 'boolean');
  check('the pack disclaims the tilling score', /does not compute the HyperCycle tilling score/i.test(powRes.body?.declaration ?? ''));

  // -------------------------------------------------------------------------
  console.log('\n[10] retention');
  // -------------------------------------------------------------------------
  const hb1 = await api('/api/retention/heartbeat', { method: 'POST', body: { installId: 'inst_test_1' }, key: KEY });
  check('a heartbeat is recorded', hb1.status === 200, `got ${hb1.status}`);
  check('the first day counts as active', hb1.body?.activeDays === 1);
  check('one day is not yet retained', hb1.body?.retained === false);

  const retentionRes = await api('/api/retention');
  check('retention is reported', typeof retentionRes.body?.installs === 'number');
  check('licences potential is installs x 1024', retentionRes.body?.licencesPotential === (retentionRes.body?.retainedInstalls ?? 0) * 1024);

  // -------------------------------------------------------------------------
  console.log('\n[11] the service never moves money');
  // -------------------------------------------------------------------------
  const routeSource = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
  const forbidden = [
    /app\.(post|get)\([^)]*\/pay/i,
    /app\.(post|get)\([^)]*\/settle/i,
    /app\.(post|get)\([^)]*\/transfer/i,
    /app\.(post|get)\([^)]*\/wallet/i,
    /\bawait\s+fetch\(['"`]https?:\/\/[^)]*(wallet|payment-provider|blockchain)/i,
  ];
  const offenders = forbidden.filter((re) => re.test(routeSource));
  check('no payment/settlement/transfer route exists', offenders.length === 0, `${offenders.length} offender(s)`);

  const callSource = fs.readFileSync(path.join(ROOT, 'addon', 'mcp', 'server.js'), 'utf8');
  const mcpForbidden = [
    /attestor_pay\b/, /attestor_settle\b/, /attestor_transfer\b/, /attestor_fund\b/,
  ];
  check('no MCP tool pays or settles', mcpForbidden.every((re) => !re.test(callSource)));

  const health2 = await api('/api/health');
  check('health still states that no money moved', health2.body?.moneyMoved === false);

  // -------------------------------------------------------------------------
  console.log('\n[12] origin guard');
  // -------------------------------------------------------------------------
  const foreign = await api('/api/health', { headers: { Origin: 'https://evil.example' } });
  check('a foreign origin is refused', foreign.status === 403, `got ${foreign.status}`);
  const own = await api('/api/health', { headers: { Origin: 'mosaic-addon://attestor' } });
  check('the add-on origin is allowed', own.status === 200, `got ${own.status}`);

  // -------------------------------------------------------------------------
  console.log('\n[13] exports');
  // -------------------------------------------------------------------------
  const csvRes = await fetch(`${BASE}/api/export/outcomes.csv`);
  const csvText = await csvRes.text();
  check('the CSV export works', csvRes.status === 200);
  check('the CSV export has a header row', csvText.startsWith('id,agentId,permitId'));
  check('the CSV export contains the outcome', csvText.includes(outcomeId));

  const auditExport = await fetch(`${BASE}/api/export/audit`);
  const auditText = await auditExport.text();
  check('the audit export works', auditExport.status === 200);
  check('the audit export states the chain status', auditText.includes('chain_ok='));

  // -------------------------------------------------------------------------
  console.log('\n[14] the MCP server speaks MCP');
  // -------------------------------------------------------------------------
  const mcp = spawn(process.execPath, [path.join(ROOT, 'addon', 'mcp', 'server.js')], {
    env: { ...process.env, ATTESTOR_API_BASE: BASE, ATTESTOR_API_KEY: KEY },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let mcpOut = '';
  mcp.stdout.on('data', (d) => { mcpOut += d.toString(); });
  mcp.stderr.on('data', () => {});

  const toolsPromise = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 15000);
    const scan = () => {
      // The server writes one JSON-RPC message per line. The initialize
      // reply carries id 1 and the tools/list reply carries id 2, so the
      // tools are found by looking for the TOOLS payload rather than by
      // matching a fixed id.
      for (const line of mcpOut.split('\n')) {
        const t = line.trim();
        if (!t.startsWith('{')) continue;
        try {
          const msg = JSON.parse(t);
          if (Array.isArray(msg.result?.tools)) {
            clearTimeout(timer);
            resolve(msg.result.tools);
            return;
          }
        } catch { /* partial line */ }
      }
    };
    mcp.stdout.on('data', scan);
    setTimeout(scan, 300);
  });

  mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })}\n`);
  setTimeout(() => {
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  }, 500);

  const tools = await toolsPromise;
  mcp.kill();
  check('the MCP server responds to initialize/tools/list', Array.isArray(tools), tools ? '' : `no tools payload; saw: ${mcpOut.slice(0, 200)}`);
  if (Array.isArray(tools)) {
    const names = tools.map((t) => t.name);
    check('the MCP server exposes attestor_status', names.includes('attestor_status'));
    check('the MCP server exposes attestor_permit_issue', names.includes('attestor_permit_issue'));
    check('the MCP server exposes attestor_verify_attestation', names.includes('attestor_verify_attestation'));
    check('the MCP server exposes attestor_proof_of_work', names.includes('attestor_proof_of_work'));
    check('the MCP server exposes attestor_retained_users', names.includes('attestor_retained_users'));
    check('the MCP server exposes attestor_deployment', names.includes('attestor_deployment'));
    check('the MCP server exposes attestor_disclose', names.includes('attestor_disclose'));
    check('the MCP server exposes attestor_deployment_set', names.includes('attestor_deployment_set'));
    const moneyTools = names.filter((n) => /pay|settle|transfer|fund/i.test(n));
    check('no MCP tool pays, settles or transfers', moneyTools.length === 0, moneyTools.join(', '));
    const schemaLeak = tools.some((t) => {
      const props = t.inputSchema?.properties ?? {};
      return 'apiKey' in props || 'authorization' in props || 'bearer' in props;
    });
    check('no MCP tool advertises a credential in its schema', !schemaLeak);
  }
} finally {
  server.kill();
  try {
    fs.rmSync(SCRATCH, { recursive: true, force: true });
  } catch { /* best effort */ }
}

// ---------------------------------------------------------------------------
console.log('\n--------------------------------------------------');
console.log(`Attestor test suite: ${passed} passed, ${failed} failed`);
if (failed) {
  console.log('\nFailures:');
  for (const f of failures) console.log(`  - ${f}`);
}
console.log('--------------------------------------------------');
process.exit(failed ? 1 : 0);
