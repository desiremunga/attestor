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
    'attestor_agents',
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

  // --- the safety property --------------------------------------------------

  console.log('\nSafety property:');
  const allText = [status.text, issued.text, called.text, receipts.text, prices.text, pow.text].join('\n');
  check('no tool claims it moved money',
    !/(transferred funds|settled the payment|payment sent|money moved)/i.test(allText),
    'no false money-movement claim');

  // --- the registration must never drift from the server ------------------
  // The tool set is asserted above. But the MCP REGISTRATION DESCRIPTION and
  // the Vault box both name the tools in prose, and an agent reads that prose
  // before choosing a tool. If the server's tools are renamed and the prose
  // is not, the agent is told to call tools that no longer exist - and that
  // fails silently, in a live conversation, as a confusing error.
  // So: every attestor_* name in the registration must be a real tool.
  let descText = '';
  try {
    const pluginsPath = path.join(
      process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
      'mosaic-companion',
      'mcp-plugins.json',
    );
    const plugins = JSON.parse(fs.readFileSync(pluginsPath, 'utf8'));
    const list = Array.isArray(plugins) ? plugins : (plugins.servers || plugins.plugins || []);
    const entry = list.find((p) => p.name === 'attestor' || p.id === 'attestor');
    descText = (entry && entry.description) || '';
  } catch (err) {
    check('the MCP registration names only real tools', false,
      `could not read the MCP registration: ${err.message}`);
  }
  const named = [...new Set([...descText.matchAll(/attestor_[a-z_]+/g)].map((m) => m[0]))];
  const unknown = named.filter((n) => !names.includes(n));
  check('the MCP registration names only real tools',
    !!descText && unknown.length === 0,
    unknown.length
      ? `stale names: ${unknown.join(', ')}`
      : `${named.length} names, all of them real tools`);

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
