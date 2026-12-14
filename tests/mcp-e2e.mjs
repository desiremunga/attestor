#!/usr/bin/env node
/**
 * End-to-end check of the Attestor MCP server, exactly as Mosaic runs it:
 * spawn the server over stdio, speak MCP to it, and call the real tools
 * against the running API.
 *
 * This is the "does the agent actually get what it needs" test, not a unit
 * test of the tool implementations.
 *
 * The tool names below are the ones the server ACTUALLY exposes. They are
 * asserted first, so a rename fails loudly here rather than silently in the
 * assistant's hands.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SERVER_DESCRIPTION } from '../addon/mcp/description.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_SERVER = path.join(ROOT, 'addon', 'mcp', 'server.js');

/*
 * THE SUITE RUNS AGAINST ITS OWN SCRATCH SERVICE.
 *
 * Attestor never deletes evidence - revocation sets a state and keeps the
 * record. So a test that ran against the operator's real database would
 * leave permanent, deliberately untidy rows in the production audit chain:
 * revoked permits, test agents and test receipts that could never be
 * cleaned up. That is the correct behaviour for the PRODUCT and the wrong
 * behaviour for a TEST.
 *
 * So this suite spawns its own API on its own port, against its own
 * scratch database, and drives the MCP server against that. The operator's
 * service and its data are never touched.
 */
const PORT = Number(process.env.ATTESTOR_MCP_TEST_PORT || 8893);
const API_BASE = `http://127.0.0.1:${PORT}`;
const SCRATCH = path.join(os.tmpdir(), `attestor-mcp-test-${Date.now()}`);
const BOOTSTRAP_KEY = 'att_test_bootstrap_key_0123456789';

fs.mkdirSync(SCRATCH, { recursive: true });

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  [PASS] ${name}${detail ? ' - ' + detail : ''}`); }
  else { fail++; console.log(`  [FAIL] ${name}${detail ? ' - ' + detail : ''}`); }
}

/**
 * A stand-in HyperCycle AIM node.
 *
 * It exists so the enforcement path can be tested for real: Attestor checks
 * the permit, then calls THIS server, then records what came back. The node
 * is a plain HTTP server - it has no permit logic at all, which is the point.
 * If Attestor failed to check the permit first, the node would still answer,
 * and the revoked-permit case below would catch it.
 */
function startFakeAimNode() {
  return new Promise((resolve) => {
    const received = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        received.push({ method: req.method, url: req.url, body });
        if (req.url.endsWith('/info')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ licence: 'fake-licence', name: 'Fake AIM Node' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: 'fake-prediction', costData: { estimated_cost: 0.25 } }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        received,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

let service = null;
let scratchDir = SCRATCH;

function stopService() {
  if (service) {
    try { service.kill(); } catch { /* already gone */ }
    service = null;
  }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

async function main() {
  // --- the scratch service -------------------------------------------------

  service = spawn(process.execPath, [path.join(ROOT, 'backend', 'server.js')], {
    env: {
      ...process.env,
      ATTESTOR_PORT: String(PORT),
      ATTESTOR_DATA_DIR: SCRATCH,
      ATTESTOR_DB: path.join(SCRATCH, 'test.db'),
      ATTESTOR_API_KEY: BOOTSTRAP_KEY,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serviceLog = '';
  service.stdout.on('data', (d) => { serviceLog += d.toString(); });
  service.stderr.on('data', (d) => { serviceLog += d.toString(); });

  // Wait for the service to answer before driving it.
  let up = false;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${API_BASE}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) { up = true; break; }
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!up) {
    console.error('[attestor-mcp-e2e] the scratch service never came up:');
    console.error(serviceLog.slice(-2000));
    stopService();
    process.exitCode = 1;
    return;
  }

  const node = await startFakeAimNode();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_SERVER],
    env: {
      ...process.env,
      ATTESTOR_API_BASE: API_BASE,
      ATTESTOR_API_KEY: BOOTSTRAP_KEY,
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'attestor-e2e', version: '1.0.0' });
  await client.connect(transport);

  const { tools } = await client.listTools();
  console.log('\nMCP tools exposed:');
  for (const t of tools) console.log(`  - ${t.name}`);
  console.log('');

  const names = tools.map((t) => t.name);

  // The names the server ACTUALLY exposes. Asserted first: a rename must
  // fail here, not silently in the assistant's hands.
  const expected = [
    'attestor_status',
    'attestor_agent_register',
    'attestor_agent_set_status',
    'attestor_agents',
    'attestor_audit',
    'attestor_permit_issue',
    'attestor_permit_check',
    'attestor_permit_revoke',
    'attestor_attest_outcome',
    'attestor_verify_attestation',
    'attestor_receipts',
    'attestor_price_check',
    'attestor_proof_of_work',
    'attestor_retained_users',
    'attestor_call_aim',
    'attestor_deployment',
    'attestor_disclose',
    'attestor_deployment_set',
    'attestor_evidence_class_set',
  ];
  const missing = expected.filter((n) => !names.includes(n));
  const extra = names.filter((n) => !expected.includes(n));
  check('the expected tool set is exposed', missing.length === 0,
    missing.length ? `missing: ${missing.join(', ')}` : `${expected.length}/${expected.length} tools`);
  check('no unexpected tools are exposed', extra.length === 0,
    extra.length ? `unexpected: ${extra.join(', ')}` : 'the surface is exactly the documented set');

  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content || []).map((c) => c.text || '').join('\n');
    return { text, isError: !!res.isError };
  };

  const AGENT_NAME = 'e2e-agent';
  const SLOT = 7;

  // --- status ---------------------------------------------------------------

  console.log('Service status:');
  const status = await call('attestor_status', {});
  check('attestor_status reports the service', !status.isError && /Attestor/.test(status.text),
    status.isError ? status.text.slice(0, 160) : status.text.split('\n')[0]);
  check('attestor_status reports the audit chain as intact',
    !status.isError && /INTACT/.test(status.text),
    (status.text.match(/Audit chain:.*/) || [''])[0]);

  // --- registration ---------------------------------------------------------
  // A permit can only be issued to a REGISTERED agent, so registration comes
  // first. The agent id is generated, so it is read back from the result.

  console.log('\nAgent registration:');
  const registered = await call('attestor_agent_register', { name: AGENT_NAME, kind: 'service' });
  check('attestor_agent_register registers an agent',
    !registered.isError && /REGISTERED/.test(registered.text),
    registered.isError ? registered.text.slice(0, 200) : (registered.text.match(/Agent \S+/) || [''])[0]);
  const AGENT = (registered.text.match(/Agent (agt_\S+)/) || [])[1];
  check('the registered agent carries an id', !!AGENT, AGENT || 'none');

  const agentList = await call('attestor_agents', {});
  check('attestor_agents lists the registered agent',
    !agentList.isError && AGENT && agentList.text.includes(AGENT),
    agentList.isError ? agentList.text.slice(0, 160) : agentList.text.split('\n')[0]);

  // --- the evidence surface --------------------------------------------------
  //
  // The audit chain is the product's central claim, and it must be readable
  // through the SAME path an agent uses. These checks prove the chain names
  // the credential that made each change, rather than a generic actor.

  const audit = await call('attestor_audit', { limit: 10 });
  check('attestor_audit returns the audit chain',
    !audit.isError && /INTACT|BROKEN/.test(audit.text),
    audit.isError ? audit.text.slice(0, 200) : (audit.text.match(/Audit chain: [^.]+\./) || [''])[0]);

  check('attestor_audit names the acting credential',
    !audit.isError && /actor: key:[A-Za-z0-9._-]+/.test(audit.text),
    audit.isError ? audit.text.slice(0, 200)
      : ((audit.text.match(/actor: \S+/) || [''])[0] || 'no actor line'));

  check('attestor_audit shows the chain hash for each entry',
    !audit.isError && /hash: [0-9a-f]{16,}/.test(audit.text),
    audit.isError ? audit.text.slice(0, 200)
      : ((audit.text.match(/hash: \S+/) || [''])[0] || 'no hash line'));

  // --- the evidence class ---------------------------------------------------
  //
  // The chain records WHO changed something. It does not record whether
  // that was real operator work or test activity, so the class is an
  // explicit DECLARATION the operator makes. These checks drive the
  // declaration through MCP and then read the chain back through the class
  // filter, which is the path an assistant would actually use.

  console.log('\nEvidence classes:');
  const declared = await call('attestor_evidence_class_set', {
    subjectType: 'credential',
    subjectId: 'bootstrap',
    class: 'testing',
    note: 'end-to-end MCP test harness',
  });
  check('attestor_evidence_class_set declares a class',
    !declared.isError && /classified TESTING/i.test(declared.text),
    declared.isError ? declared.text.slice(0, 200) : declared.text.split('\n')[0]);
  check('the declaration names the subject by its stable id',
    !declared.isError && /subject id : \S+/.test(declared.text),
    declared.isError ? declared.text.slice(0, 200)
      : ((declared.text.match(/subject id : \S+/) || [''])[0] || 'no id line'));

  const classified = await call('attestor_audit', { limit: 20, class: 'testing' });
  check('attestor_audit filters by evidence class',
    !classified.isError && /Evidence class filter: testing only/.test(classified.text),
    classified.isError ? classified.text.slice(0, 200)
      : ((classified.text.match(/Evidence class filter: .+/) || [''])[0] || 'no filter line'));
  check('every filtered entry carries the requested class',
    !classified.isError && /class: testing/.test(classified.text)
      && !/class: (production|unclassified)/.test(classified.text),
    classified.isError ? classified.text.slice(0, 200)
      : `${(classified.text.match(/class: \S+/g) || []).length} class lines`);

  // The pre-attribution entries (the key.issue rows written by the
  // service itself) have NO credential behind them, so they are
  // unclassified for ever - they are never back-filled to production.
  const unclassified = await call('attestor_audit', { limit: 20, class: 'unclassified' });
  check('entries with no credential stay unclassified',
    !unclassified.isError && /class: unclassified/.test(unclassified.text)
      && !/class: (production|testing)/.test(unclassified.text),
    unclassified.isError ? unclassified.text.slice(0, 200)
      : `${(unclassified.text.match(/class: \S+/g) || []).length} class lines`);

  const withdrawn = await call('attestor_evidence_class_set', {
    subjectType: 'credential',
    subjectId: 'bootstrap',
    class: 'unclassified',
  });
  check('attestor_evidence_class_set withdraws a declaration',
    !withdrawn.isError && /WITHDRAWN/.test(withdrawn.text),
    withdrawn.isError ? withdrawn.text.slice(0, 200) : withdrawn.text.split('\n')[0]);

  const chainAfter = await call('attestor_audit', { limit: 20, action: 'evidence.class' });
  check('the class change is on the audit chain',
    !chainAfter.isError && /evidence\.class/.test(chainAfter.text),
    chainAfter.isError ? chainAfter.text.slice(0, 200)
      : ((chainAfter.text.match(/actor: \S+/) || [''])[0] || 'no actor line'));

  // --- the enforcement path -------------------------------------------------

  console.log('\nEnforcement at the access point:');
  const issued = await call('attestor_permit_issue', {
    agentId: AGENT,
    aimSlot: SLOT,
    endpoint: '/predict',
    scope: ['read', 'write'],
    expiryAt: '2028-01-01T00:00:00Z',
    spendCap: 10,
    currency: 'USDC',
    note: 'end-to-end MCP test',
  });
  check('attestor_permit_issue issues a permit', !issued.isError && /ISSUED/.test(issued.text),
    issued.isError ? issued.text.slice(0, 200) : (issued.text.match(/Permit \S+/) || [''])[0]);
  const permitId = (issued.text.match(/Permit (prm_\S+)/) || [])[1];
  check('the issued permit carries an id', !!permitId, permitId || 'none');

  const checked = await call('attestor_permit_check', { permitId, method: 'POST' });
  check('attestor_permit_check confirms a live permit',
    !checked.isError && /PERMITTED/.test(checked.text) && !/NOT PERMITTED/.test(checked.text),
    (checked.text.match(/Permit \S+: [A-Z ]+ - reason \S+/) || [''])[0]);

  // THE OPERATOR DECLARES THE NODE THIS INSTANCE MAY CALL.
  //
  // A private or local address is only callable once the operator has
  // declared it, so a caller cannot point a call at some other internal
  // service this machine happens to be able to reach.
  await fetch(`${API_BASE}/api/deployment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${BOOTSTRAP_KEY}` },
    body: JSON.stringify({ mode: 'buyer', nodeUrl: node.url }),
  });

  // THE CORE CALL: the node is called THROUGH the permit, and the outcome is
  // attested by construction.
  const called = await call('attestor_call_aim', {
    permitId,
    nodeUrl: node.url,
    nodeLicence: 'fake-licence',
    aimSlot: SLOT,
    endpoint: '/predict',
    method: 'POST',
    payload: { input: 'hello' },
  });
  check('attestor_call_aim calls the node under the permit',
    !called.isError && /attested/i.test(called.text),
    called.isError ? called.text.slice(0, 200) : (called.text.match(/outcome\s+: \S+/) || [''])[0]);
  check('the fake node actually received the call', node.received.length > 0,
    `${node.received.length} request(s) to the node`);
  const outcomeId = (called.text.match(/outcome\s+: (out_\S+)/) || [])[1];
  check('the call produced an attested outcome', !!outcomeId, outcomeId || 'none');

  // The negative case: a revoked permit must stop the call BEFORE the node.
  const revoked = await call('attestor_permit_revoke', { permitId });
  check('attestor_permit_revoke revokes the permit',
    !revoked.isError && /REVOKED/.test(revoked.text),
    revoked.isError ? revoked.text.slice(0, 200) : (revoked.text.match(/Permit \S+ REVOKED/) || [''])[0]);

  const before = node.received.length;
  const blocked = await call('attestor_call_aim', {
    permitId,
    nodeUrl: node.url,
    nodeLicence: 'fake-licence',
    aimSlot: SLOT,
    endpoint: '/predict',
    method: 'POST',
    payload: { input: 'should not arrive' },
  });
  check('a revoked permit is refused', blocked.isError && /PERMIT_DENIED|does not authorise/i.test(blocked.text),
    blocked.text.split('\n').find((l) => /code|message/.test(l)) || blocked.text.slice(0, 160));
  check('the refused call never reached the node', node.received.length === before,
    `node requests stayed at ${node.received.length}`);

  const afterRevoke = await call('attestor_permit_check', { permitId });
  check('a revoked permit no longer passes the check',
    !afterRevoke.isError && /NOT PERMITTED/.test(afterRevoke.text),
    (afterRevoke.text.match(/Permit \S+: [A-Z ]+ - reason \S+/) || [''])[0]);

  // --- the attestation and the evidence -------------------------------------

  console.log('\nAttestation and evidence:');
  if (outcomeId) {
    const verified = await call('attestor_verify_attestation', { outcomeId });
    check('attestor_verify_attestation validates the signature',
      !verified.isError && /VALID/.test(verified.text) && !/NOT VALID/.test(verified.text),
      (verified.text.match(/Attestation for outcome \S+: [A-Z ]+ - reason \S+/) || [''])[0]);
  } else {
    check('attestor_verify_attestation validates the signature', false, 'no outcome to verify');
  }

  const receipts = await call('attestor_receipts', { agentId: AGENT });
  check('attestor_receipts lists the attested outcome',
    !receipts.isError && receipts.text.includes(outcomeId || 'out_'),
    receipts.isError ? receipts.text.slice(0, 160) : receipts.text.split('\n')[0]);

  const prices = await call('attestor_price_check', {
    nodeLicence: 'fake-licence',
    aimSlot: SLOT,
    endpoint: '/predict',
    observed: 0.25,
    tolerancePct: 0,
  });
  check('attestor_price_check reconciles an observed price',
    !prices.isError && /status/i.test(prices.text),
    prices.isError ? prices.text.slice(0, 160) : (prices.text.match(/status\s+: \S+/) || [''])[0]);
  check('the price tool states that Attestor never pays',
    /never pays/i.test(prices.text), 'no payment language confirmed');

  const pow = await call('attestor_proof_of_work', { nodeLicence: 'fake-licence' });
  check('attestor_proof_of_work returns an evidence pack',
    !pow.isError && /Proof-of-n²-work/.test(pow.text),
    pow.isError ? pow.text.slice(0, 160) : 'evidence pack returned');
  check('the evidence pack refuses to be called a tilling score',
    /does not compute the HyperCycle tilling score/i.test(pow.text),
    'the disclaimer is present');

  const retention = await call('attestor_retained_users', {});
  check('attestor_retained_users reports the retention metric',
    !retention.isError && /licencesPotential/.test(retention.text),
    retention.isError ? retention.text.slice(0, 160) : (retention.text.match(/licencesPotential\s+: \S+/) || [''])[0]);

  // --- deployment role and disclosure --------------------------------------

  console.log('\nDeployment role and the prover seam:');
  const deployment = await call('attestor_deployment', {});
  check('attestor_deployment reports the deployment mode',
    !deployment.isError && /Deployment mode/i.test(deployment.text),
    deployment.isError ? deployment.text.slice(0, 160) : (deployment.text.match(/Deployment mode:.*/) || [''])[0]);
  check('attestor_deployment names the buyer-side default',
    /BUYER/i.test(deployment.text),
    (deployment.text.match(/Deployment mode:.*/) || [''])[0]);
  check('attestor_deployment reports the proof scheme',
    /Proof scheme/i.test(deployment.text),
    (deployment.text.match(/Proof scheme:.*/) || [''])[0]);
  check('attestor_deployment says the Phase 1 scheme is not zero-knowledge',
    /NOT zero-knowledge/i.test(deployment.text),
    (deployment.text.match(/Proof scheme:.*/) || [''])[0]);
  check('attestor_deployment states the role is a self-declaration',
    /own declaration/i.test(deployment.text),
    'the caveat is present');

  const disclosure = await call('attestor_disclose', {
    outcomeId: outcomeId,
    fields: ['outcomeId', 'priceCharged'],
  });
  check('attestor_disclose produces a disclosure',
    !disclosure.isError && /Disclosure for outcome/i.test(disclosure.text),
    disclosure.isError ? disclosure.text.slice(0, 160) : (disclosure.text.match(/Disclosure for outcome.*/) || [''])[0]);
  check('attestor_disclose releases only the requested fields',
    /priceCharged/.test(disclosure.text) && !/resultHash\s+:/.test(disclosure.text),
    'the withheld fields are absent');
  check('attestor_disclose names what it withheld',
    /Withheld:/.test(disclosure.text),
    (disclosure.text.match(/Withheld:.*/) || [''])[0]);
  check('attestor_disclose does not claim to be zero-knowledge',
    /NOT zero-knowledge/i.test(disclosure.text),
    'the scheme is labelled honestly');
  check('attestor_disclose publishes the signature it advertises',
    /signature\s*:\s*\S+/.test(disclosure.text),
    (disclosure.text.match(/signature\s*:.*/) || [''])[0]);
  check('attestor_disclose names the signature algorithm',
    /algorithm\s*:\s*\S+/.test(disclosure.text),
    (disclosure.text.match(/algorithm\s*:.*/) || [''])[0]);

  // The verification tool reports the HTTP status of the check it made and
  // the kind of evidence it is looking at, so a caller can tell a 403 from
  // a 404 without reading prose.
  const missingOutcome = await call('attestor_verify_attestation', { outcomeId: 'out_does_not_exist' });
  check('a missing outcome is reported with its HTTP status',
    /status\s*:\s*404/.test(missingOutcome.text), (missingOutcome.text.match(/status\s*:.*/) || [''])[0]);
  check('a missing outcome is reported with its code',
    /code\s*:\s*NOT_FOUND/.test(missingOutcome.text), (missingOutcome.text.match(/code\s*:.*/) || [''])[0]);
  if (outcomeId) {
    const verifyDetail = await call('attestor_verify_attestation', { outcomeId });
    check('the verification reports the witness mode',
      /witness\s+mode\s*:\s*\S+/i.test(verifyDetail.text), (verifyDetail.text.match(/witness mode.*/i) || [''])[0]);
    check('the verification reports the evidence kind',
      /evidence\s+kind\s*:\s*\S+/i.test(verifyDetail.text), (verifyDetail.text.match(/evidence kind.*/i) || [''])[0]);
  }

  // Declaring the role changes what the receipts say, so it is exercised and
  // then put back. The role is checked through attestor_deployment, which is
  // what an operator or an agent would actually read.
  const setNode = await call('attestor_deployment_set', {
    mode: 'node',
    nodeLicence: 'e2e-node-licence',
  });
  check('attestor_deployment_set declares a node-side witness',
    !setNode.isError && /DECLARED: NODE/i.test(setNode.text),
    setNode.isError ? setNode.text.slice(0, 160) : (setNode.text.match(/Deployment role.*/) || [''])[0]);
  check('attestor_deployment_set states the node restriction',
    /refuse to sign a receipt about any other node/i.test(setNode.text),
    'the restriction is stated');
  check('attestor_deployment_set calls the role a self-declaration',
    /OWN declaration/i.test(setNode.text),
    'the caveat is present');

  const afterSet = await call('attestor_deployment', {});
  check('the declared role is reported back',
    /Deployment mode: NODE/i.test(afterSet.text),
    (afterSet.text.match(/Deployment mode:.*/) || [''])[0]);

  const setBack = await call('attestor_deployment_set', { mode: 'buyer' });
  check('the role can be set back to buyer-side',
    !setBack.isError && /DECLARED: BUYER/i.test(setBack.text),
    setBack.isError ? setBack.text.slice(0, 160) : (setBack.text.match(/Deployment role.*/) || [''])[0]);

  // --- node-side plug and play ---------------------------------------------
  //
  // THE POINT OF NODE MODE: the operator configures the node ONCE and then
  // every call works without repeating the configuration. The proof is a call
  // that omits the node URL entirely and still reaches the declared node.
  console.log('\nNode-side plug and play:');

  const declareNode = await call('attestor_deployment_set', {
    mode: 'node',
    nodeLicence: 'fake-licence',
    nodeUrl: node.url,
  });
  check('a node-side witness can be pointed at a live node',
    !declareNode.isError && /DECLARED: NODE/i.test(declareNode.text),
    declareNode.isError ? declareNode.text.slice(0, 160) : (declareNode.text.match(/Deployment role.*/) || [''])[0]);
  check('the operator is told the node is LIVE',
    /Node status: LIVE/i.test(declareNode.text),
    (declareNode.text.match(/Node status:.*/) || [''])[0]);
  check('a live node means the witness is producing evidence now',
    /produce evidence now/i.test(declareNode.text),
    'the readiness line is present');

  const plugPermit = await call('attestor_permit_issue', {
    agentId: AGENT,
    aimSlot: SLOT,
    endpoint: '/predict',
    scope: ['read', 'write'],
    expiryAt: '2028-01-01T00:00:00Z',
    spendCap: 10,
    currency: 'USDC',
  });
  const plugPermitId = (plugPermit.text.match(/Permit (prm_\S+)/) || [])[1];
  check('a permit is issued for the node-side call', !!plugPermitId, plugPermitId || 'none');

  const beforePlug = node.received.length;
  const plugCall = await call('attestor_call_aim', {
    permitId: plugPermitId,
    // NO nodeUrl AND NO nodeLicence - the declared ones must be used.
    aimSlot: SLOT,
    endpoint: '/predict',
    method: 'POST',
    payload: { input: 'plug and play' },
  });
  check('a node-side call with NO nodeUrl still succeeds',
    !plugCall.isError && /attested/i.test(plugCall.text),
    plugCall.isError ? plugCall.text.slice(0, 200) : (plugCall.text.match(/outcome\s+: \S+/) || [''])[0]);
  check('the call reached the DECLARED node', node.received.length > beforePlug,
    `${node.received.length - beforePlug} new request(s) to the fake node`);
  check('the receipt is a node-side receipt',
    /witness\s+:\s+node/i.test(plugCall.text),
    (plugCall.text.match(/witness\s+:.*/) || [''])[0]);
  check('the receipt names the declared node licence',
    /fake-licence/.test(plugCall.text),
    'the licence is in the receipt');

  // A node that is down is still a CORRECT configuration. The operator has to
  // be able to tell "not up yet" apart from "misconfigured", because nothing
  // is rebuilt when the node finally starts.
  const declareDead = await call('attestor_deployment_set', {
    mode: 'node',
    nodeLicence: 'fake-licence',
    nodeUrl: 'http://127.0.0.1:1',
  });
  check('declaring a node that is down is accepted',
    !declareDead.isError && /DECLARED: NODE/i.test(declareDead.text),
    declareDead.isError ? declareDead.text.slice(0, 160) : 'accepted');
  check('the operator is told the node is NOT RESPONDING',
    /Node status: NOT RESPONDING/i.test(declareDead.text),
    (declareDead.text.match(/Node status:.*/) || [''])[0]);
  check('a node that is down is reported as not an error',
    /Nothing is\s+rebuilt, redeployed or re-declared/i.test(declareDead.text),
    'the reassurance line is present');

  await call('attestor_deployment_set', { mode: 'buyer' });

  // --- the safety property --------------------------------------------------

  console.log('\nSafety property:');
  const allText = [status.text, issued.text, called.text, receipts.text, prices.text, pow.text, deployment.text, disclosure.text, setNode.text, setBack.text, declareNode.text, plugCall.text, declareDead.text].join('\n');
  check('no tool claims it moved money',
    !/(transferred funds|settled the payment|payment sent|money moved)/i.test(allText),
    'no false money-movement claim');
  check('no tool claims a zero-knowledge proof',
    !/(is a zero-knowledge proof|zero-knowledge proof produced|zk proof)/i.test(allText),
    'the Phase 1 scheme is not described as ZK');

  // --- the registration must never drift from the server ------------------
  // The tool set is asserted above. But the MCP REGISTRATION DESCRIPTION and
  // the Vault box both name the tools in prose, and an agent reads that prose
  // before choosing a tool. If the server's tools are renamed and the prose
  // is not, the agent is told to call tools that no longer exist - and that
  // fails silently, in a live conversation, as a confusing error.
  // So: every attestor_* name in the registration must be a real tool.
  // The description the registration CARRIES lives in addon/mcp/description.js,
  // so this check runs on EVERY machine - including one with no Mosaic
  // Companion installed, which is where a CI runner lives. It used to be
  // readable only from the operator's installed registration, so on any
  // other machine the check had nothing to read and could only fail.
  const sharedNames = [...new Set([...SERVER_DESCRIPTION.matchAll(/attestor_[a-z_]+/g)].map((m) => m[0]))];
  const sharedUnknown = sharedNames.filter((n) => !names.includes(n));
  check('the registration description names only real tools',
    sharedNames.length > 0 && sharedUnknown.length === 0,
    sharedUnknown.length
      ? `stale names: ${sharedUnknown.join(', ')}`
      : `${sharedNames.length} names, all of them real tools`);

  // The INSTALLED registration is checked too, wherever there is one. A
  // registration that predates a rename is the drift that actually bites
  // the operator, so it is worth the second look - but a machine without
  // Mosaic Companion simply has no installed registration to look at, and
  // that is not a failure.
  //
  // The path is resolved the way the installer resolves it, so the test
  // reads exactly where the registration was written.
  let installed = '';
  let installedError = null;
  try {
    const pluginsPath = path.join(
      process.env.APPDATA ?? '',
      'mosaic-companion',
      'mcp-plugins.json',
    );
    const plugins = JSON.parse(fs.readFileSync(pluginsPath, 'utf8'));
    const list = Array.isArray(plugins) ? plugins : (plugins.servers || plugins.plugins || []);
    const entry = list.find((p) => p.name === 'attestor' || p.id === 'attestor');
    installed = (entry && entry.description) || '';
  } catch (err) {
    // A missing file means Mosaic Companion is not installed here. That is
    // not a failure; an unreadable or malformed one is.
    installedError = err.code === 'ENOENT' ? null : err.message;
  }
  if (installedError) {
    check('the installed MCP registration names only real tools', false, installedError);
  } else if (installed) {
    const installedNames = [...new Set([...installed.matchAll(/attestor_[a-z_]+/g)].map((m) => m[0]))];
    const installedUnknown = installedNames.filter((n) => !names.includes(n));
    check('the installed MCP registration names only real tools',
      installedUnknown.length === 0,
      installedUnknown.length
        ? `stale names: ${installedUnknown.join(', ')}`
        : `${installedNames.length} names, all of them real tools`);
  } else {
    // No Mosaic Companion on this machine, so there is no installed
    // registration that could drift. The assertion holds vacuously, and is
    // counted so the suite total is the same on every machine.
    check('the installed MCP registration names only real tools',
      true,
      'no Mosaic Companion on this machine, so there is no installed registration to drift');
  }

  await client.close();
  await node.close();
  stopService();

  console.log('');
  console.log(`${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`[attestor-mcp-e2e] ${err && err.message ? err.message : err}`);
  stopService();
  process.exitCode = 1;
});
