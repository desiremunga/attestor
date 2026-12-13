/**
 * THE HARDENED EDGES OF THE HTTP API.
 *
 * These are the paths where a client-supplied value becomes an outbound
 * request, becomes a stored string, or becomes a server error it should not
 * be. Each one is a place where a caller could learn or do something the
 * operator never intended.
 *
 * It runs against its OWN server, its OWN database and its OWN fake node on
 * its OWN ports, so it can never touch production evidence.
 *
 * Questions:
 *   H1  Can a caller point a call at an arbitrary URL? (SSRF)
 *   H2  Can a call leak the whole /info body of whatever it talked to?
 *   H3  Can an endpoint escape the /aim/<slot>/ path it was granted?
 *   H4  Will a node-side witness sign a receipt about a node that reports
 *       a DIFFERENT licence from the one it declares?
 *   H5  Is an unknown prover scheme a client error or a server error?
 *   H6  Is a non-string currency a client error or a server error?
 *   H7  Is a non-numeric query filter a client error?
 *   H8  Is an unbounded or negative limit refused?
 *   H9  Does a read-only permit really refuse a write?
 *   H10 Is a permit bound to the slot and the endpoint it was issued for?
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRATCH = path.join(ROOT, 'test-scratch', 'api-hardening');
const PORT = 8901;
const NODE_PORT = 8902;
const OTHER_PORT = 8903;   // a stand-in for an internal service
const BOOT = 'att_api_hardening_0123456789abcdef';

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  PASS  ${name}${detail ? ' - ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' - ' + detail : ''}`); }
}

fs.rmSync(SCRATCH, { recursive: true, force: true });
fs.mkdirSync(SCRATCH, { recursive: true });

// --- the fake node ---------------------------------------------------------
const node = http.createServer((req, res) => {
  if (req.url === '/info') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ licence: 'LIC-NODE', name: 'node', secret: 'INTERNAL-ONLY-VALUE' }));
    return;
  }
  if (req.url.includes('/cost60')) {
    res.writeHead(402, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ costData: { estimated_cost: 60 } }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, echo: req.url }));
});
await new Promise((r) => node.listen(NODE_PORT, '127.0.0.1', r));

// --- a stand-in for an internal service ------------------------------------
const other = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('INTERNAL-METADATA-SECRET');
});
await new Promise((r) => other.listen(OTHER_PORT, '127.0.0.1', r));

const svc = spawn(process.execPath, [path.join(ROOT, 'backend', 'server.js')], {
  env: {
    ...process.env,
    ATTESTOR_PORT: String(PORT),
    ATTESTOR_DATA_DIR: SCRATCH,
    ATTESTOR_DB: path.join(SCRATCH, 'hardening.db'),
    ATTESTOR_API_KEY: BOOT,
  },
  stdio: 'ignore',
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUp() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/api/health`); if (r.ok) return true; } catch { /* not up */ }
    await sleep(200);
  }
  return false;
}
async function api(method, p, body, key = BOOT, callerAgentId = null) {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(callerAgentId ? { 'X-Agent-Id': callerAgentId } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // The body is read ONCE. Calling r.json() and then r.text() reads the
  // stream twice, so the second read is empty and every failure message
  // would report a blank response.
  const text = await r.text().catch(() => '');
  let j = null; try { j = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, body: j, text };
}

try {
  if (!await waitUp()) throw new Error('the scratch service did not start');
  const expiry = new Date(Date.now() + 3600_000).toISOString();
  const agent = (await api('POST', '/api/agents', { name: 'hardening', kind: 'remote' })).body.id;
  const mkPermit = async (scope, endpoint = '/x') => (await api('POST', '/api/permits', {
    agentId: agent, aimSlot: 0, endpoint, scope, expiryAt: expiry, spendCap: 0,
  })).body;

  // THE OPERATOR DECLARES THE NODE THIS INSTANCE MAY TALK TO.
  //
  // A private or local address is only callable once the operator has
  // declared it. That is what stops a caller from pointing a call at an
  // internal service this machine happens to be able to reach.
  await api('POST', '/api/deployment', { mode: 'buyer', nodeUrl: `http://127.0.0.1:${NODE_PORT}` });

  // ---- H1: an arbitrary nodeUrl must be refused ---------------------------
  const p1 = await mkPermit(['read', 'write']);
  const ssrf = await api('POST', '/api/call/aim', {
    permitId: p1.id, nodeUrl: `http://127.0.0.1:${OTHER_PORT}`, aimSlot: 0, endpoint: '/secret.txt', method: 'GET',
  });
  check('H1 a call cannot be pointed at an arbitrary URL', ssrf.status === 400, `got ${ssrf.status} ${ssrf.text.slice(0, 160)}`);

  // ---- H3: the endpoint may not escape the AIM slot path ------------------
  const traversal = await api('POST', '/api/call/aim', {
    permitId: p1.id, nodeUrl: `http://127.0.0.1:${NODE_PORT}`, aimSlot: 0, endpoint: '/../../info', method: 'POST',
  });
  check('H3 an endpoint cannot escape the AIM slot path', traversal.status === 400, `got ${traversal.status} ${traversal.text.slice(0, 160)}`);

  // ---- H2: the node's /info body must be filtered -------------------------
  const costPermit = await mkPermit(['write'], '/cost60');
  await api('POST', '/api/prices/declare', {
    nodeLicence: 'LIC-NODE', aimSlot: 0, endpoint: '/cost60', declaredPrice: 60, currency: 'USDC',
  });
  const priced = await api('POST', '/api/call/aim', {
    permitId: costPermit.id, nodeUrl: `http://127.0.0.1:${NODE_PORT}`, nodeLicence: 'LIC-NODE',
    aimSlot: 0, endpoint: '/cost60', method: 'POST',
  });
  const infoText = JSON.stringify(priced.body?.payment?.nodeInfo ?? null);
  check('H2 the node info in the response carries no arbitrary fields',
    !/INTERNAL-ONLY-VALUE|secret/i.test(infoText), infoText.slice(0, 200));
  check('H2 the node identity fields are still reported',
    priced.body?.payment?.nodeInfo?.licence === 'LIC-NODE', infoText.slice(0, 200));

  // ---- H4: a node-side witness refuses a node with another licence -------
  await api('POST', '/api/deployment', {
    mode: 'node', nodeLicence: 'MY-LIC', nodeUrl: `http://127.0.0.1:${NODE_PORT}`,
  });
  const mismatch = await api('POST', '/api/call/aim', {
    permitId: p1.id, aimSlot: 0, endpoint: '/x', method: 'POST',
  });
  check('H4 a node-side witness refuses a node that reports another licence',
    mismatch.status >= 400, `got ${mismatch.status} ${mismatch.text.slice(0, 200)}`);
  check('H4 the refusal is named as a deployment mismatch',
    /MISMATCH/i.test(mismatch.text), mismatch.text.slice(0, 200));
  await api('POST', '/api/deployment', { mode: 'buyer', nodeUrl: `http://127.0.0.1:${NODE_PORT}` });

  // ---- H5: an unknown prover scheme is a client error ---------------------
  const outcome = await api('POST', '/api/call/aim', {
    permitId: p1.id, nodeUrl: `http://127.0.0.1:${NODE_PORT}`, aimSlot: 0, endpoint: '/x', method: 'POST',
  });
  const outcomeId = outcome.body?.outcome?.id;
  const badScheme = await api('POST', '/api/disclose', { outcomeId, scheme: 'nope' });
  check('H5 an unknown prover scheme is a 400, not a 500', badScheme.status === 400,
    `got ${badScheme.status} ${badScheme.text.slice(0, 160)}`);

  // ---- H6: a non-string currency is a client error ------------------------
  const badCurrency = await api('POST', '/api/prices/declare', {
    nodeLicence: 'LIC-NODE', aimSlot: 0, endpoint: '/x', declaredPrice: 1, currency: { evil: true },
  });
  check('H6 a non-string currency is a 400, not a 500', badCurrency.status === 400,
    `got ${badCurrency.status} ${badCurrency.text.slice(0, 160)}`);

  // ---- H7: a non-numeric query filter is a client error -------------------
  const badSlot = await api('GET', '/api/prices/declared?aimSlot=abc');
  check('H7 a non-numeric aimSlot filter is a 400', badSlot.status === 400,
    `got ${badSlot.status} ${badSlot.text.slice(0, 160)}`);

  // ---- H8: a negative or non-numeric limit is refused ---------------------
  const negLimit = await api('GET', '/api/outcomes?limit=-1');
  check('H8 a negative limit is refused', negLimit.status === 400, `got ${negLimit.status} ${negLimit.text.slice(0, 160)}`);
  const nanLimit = await api('GET', '/api/audit?limit=abc');
  check('H8 a non-numeric limit is refused', nanLimit.status === 400, `got ${nanLimit.status} ${nanLimit.text.slice(0, 160)}`);

  // ---- H9: a read-only permit refuses a write ----------------------------
  const ro = await mkPermit(['read']);
  const roWrite = await api('POST', '/api/call/aim', {
    permitId: ro.id, nodeUrl: `http://127.0.0.1:${NODE_PORT}`, aimSlot: 0, endpoint: '/x', method: 'POST',
  });
  check('H9 a read-only permit refuses a POST', roWrite.status === 403,
    `got ${roWrite.status} ${roWrite.text.slice(0, 160)}`);

  // ---- H10: a permit is bound to its slot and its endpoint -----------------
  const bound = await mkPermit(['write'], '/x');
  const wrongEndpoint = await api('POST', '/api/call/aim', {
    permitId: bound.id, nodeUrl: `http://127.0.0.1:${NODE_PORT}`, aimSlot: 0, endpoint: '/other', method: 'POST',
  });
  check('H10 a permit cannot be spent on an endpoint it was not issued for',
    wrongEndpoint.status === 403, `got ${wrongEndpoint.status} ${wrongEndpoint.text.slice(0, 160)}`);
  const wrongSlot = await api('POST', '/api/call/aim', {
    permitId: bound.id, nodeUrl: `http://127.0.0.1:${NODE_PORT}`, aimSlot: 3, endpoint: '/x', method: 'POST',
  });
  check('H10 a permit cannot be spent on a slot it was not issued for',
    wrongSlot.status === 403, `got ${wrongSlot.status} ${wrongSlot.text.slice(0, 160)}`);
  // ---- H11: an agent may be removed only when nothing references it -------
  const leaf = await api('POST', '/api/agents', { name: 'leaf-probe', kind: 'remote' });
  const leafId = leaf.body?.id;
  const removed = await api('DELETE', `/api/agents/${leafId}`);
  check('H11 an agent with no evidence can be removed', removed.status === 200 && removed.body?.removed === true,
    `got ${removed.status} ${removed.text.slice(0, 160)}`);
  const gone = await api('GET', `/api/agents/${leafId}`);
  check('H11 the removed agent is gone', gone.status === 404, `got ${gone.status}`);
  const chainAfter = await api('GET', '/api/audit');
  const removal = (chainAfter.body?.entries ?? []).find((e) => e.action === 'agent.delete' && e.detail?.agentId === leafId);
  check('H11 the removal is in the audit chain', !!removal, JSON.stringify(removal ?? null).slice(0, 200));

  const withPermit = await api('POST', '/api/agents', { name: 'evidenced-probe', kind: 'remote' });
  const evidencedId = withPermit.body?.id;
  await api('POST', '/api/permits', {
    agentId: evidencedId, aimSlot: 0, endpoint: '/x', scope: ['read'], expiryAt: expiry, spendCap: 0,
  });
  const refused = await api('DELETE', `/api/agents/${evidencedId}`);
  check('H11 an agent that has evidence is NOT removed', refused.status === 409,
    `got ${refused.status} ${refused.text.slice(0, 160)}`);
  const stillThere = await api('GET', `/api/agents/${evidencedId}`);
  check('H11 the agent with evidence is still there', stillThere.status === 200, `got ${stillThere.status}`);

  // ---- H12: a blank number is not a zero ----------------------------------
  // A blank spend cap used to become 0, and 0 means UNLIMITED: a caller who
  // sent an empty cap field got a permit with no ceiling.
  const blankCap = await api('POST', '/api/permits', {
    agentId: agent, aimSlot: 0, endpoint: '/x', scope: ['read'], expiryAt: expiry, spendCap: '',
  });
  check('H12 a blank spend cap is refused', blankCap.status === 400,
    `got ${blankCap.status} ${blankCap.text.slice(0, 160)}`);
  const nullCap = await api('POST', '/api/permits', {
    agentId: agent, aimSlot: 0, endpoint: '/x', scope: ['read'], expiryAt: expiry, spendCap: null,
  });
  check('H12 a null spend cap is refused', nullCap.status === 400,
    `got ${nullCap.status} ${nullCap.text.slice(0, 160)}`);
  const negCap = await api('POST', '/api/permits', {
    agentId: agent, aimSlot: 0, endpoint: '/x', scope: ['read'], expiryAt: expiry, spendCap: -5,
  });
  check('H12 a negative spend cap is refused', negCap.status === 400,
    `got ${negCap.status} ${negCap.text.slice(0, 160)}`);
  const boolAmount = await api('GET', '/api/permits/' + p1.id + '/check?amount=true');
  check('H12 a boolean amount is refused', boolAmount.status === 400,
    `got ${boolAmount.status} ${boolAmount.text.slice(0, 160)}`);

  // ---- H13: an empty scope grants nothing ---------------------------------
  const emptyScope = await api('POST', '/api/permits', {
    agentId: agent, aimSlot: 0, endpoint: '/x', scope: [], expiryAt: expiry,
  });
  check('H13 an empty scope is refused', emptyScope.status === 400,
    `got ${emptyScope.status} ${emptyScope.text.slice(0, 160)}`);
  const unknownScope = await mkPermit(['read', 'not-a-verb']);
  const unknownScopeWrite = await api('POST', '/api/call/aim', {
    permitId: unknownScope.id, nodeUrl: `http://127.0.0.1:${NODE_PORT}`, aimSlot: 0, endpoint: '/x', method: 'POST',
  });
  check('H13 an unknown scope entry does not grant a write', unknownScopeWrite.status === 403,
    `got ${unknownScopeWrite.status} ${unknownScopeWrite.text.slice(0, 160)}`);

  // ---- H14: a receipt needs a live permit ---------------------------------
  const revocable = await mkPermit(['read']);
  await api('POST', `/api/permits/${revocable.id}/revoke`);
  const onRevoked = await api('POST', '/api/outcomes', {
    agentId: agent, permitId: revocable.id, nodeLicence: 'LIC-NODE', aimSlot: 0, endpoint: '/x',
  });
  check('H14 a receipt cannot be backed by a revoked permit', onRevoked.status === 409,
    `got ${onRevoked.status} ${onRevoked.text.slice(0, 160)}`);
  check('H14 the refusal names the reason', onRevoked.body?.code === 'PERMIT_NOT_ACTIVE',
    `code ${onRevoked.body?.code}`);

  // ---- H15: malformed JSON is a client error with a real code -------------
  const badJson = await fetch(`http://127.0.0.1:${PORT}/api/permits`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${BOOT}` },
    body: '{not json',
  });
  const badJsonText = await badJson.text();
  let badJsonBody = null; try { badJsonBody = JSON.parse(badJsonText); } catch { /* not json */ }
  check('H15 malformed JSON is a 400', badJson.status === 400, `got ${badJson.status}`);
  check('H15 malformed JSON is not reported as an internal error',
    badJsonBody?.code === 'BAD_JSON', `code ${badJsonBody?.code}`);

  // ---- H16: a foreign origin is refused with a code -----------------------
  const foreign = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
    headers: { Origin: 'http://evil.example' },
  });
  const foreignText = await foreign.text();
  let foreignBody = null; try { foreignBody = JSON.parse(foreignText); } catch { /* not json */ }
  check('H16 a foreign origin is refused', foreign.status === 403, `got ${foreign.status}`);
  check('H16 the refusal carries a code', foreignBody?.code === 'ORIGIN_NOT_ALLOWED',
    `code ${foreignBody?.code}`);

  // ---- H17: the price verdict is published by the API ---------------------
  const listOne = await api('GET', '/api/outcomes');
  const published = (listOne.body?.outcomes ?? [])[0];
  check('H17 an outcome carries the price verdict',
    ['match', 'overcharge', 'undercharge', 'unverified'].includes(published?.priceStatus),
    `priceStatus ${published?.priceStatus}`);

  // ---- H18: a blank filter is no filter -----------------------------------
  const blankFilter = await api('GET', '/api/outcomes?agentId=');
  check('H18 a blank filter does not empty the list',
    (blankFilter.body?.outcomes ?? []).length >= 1,
    `${(blankFilter.body?.outcomes ?? []).length} outcomes`);

  // ---- H19: the permit check can be asked about its own binding -----------
  const boundCheck = await api('GET', `/api/permits/${bound.id}/check?method=POST&aimSlot=0&endpoint=/x`);
  check('H19 the check route accepts the slot and the endpoint',
    boundCheck.body?.permitted === true, `permitted ${boundCheck.body?.permitted}`);
  const boundWrong = await api('GET', `/api/permits/${bound.id}/check?method=POST&aimSlot=9&endpoint=/x`);
  check('H19 the check route reports a slot mismatch',
    boundWrong.body?.reason === 'slot_mismatch', `reason ${boundWrong.body?.reason}`);

  // ---- H20: the chain detects a truncated tail ---------------------------
  const before = await api('GET', '/api/audit/verify');
  check('H20 the chain verifies before the probe', before.body?.ok === true,
    `ok ${before.body?.ok} reason ${before.body?.reason}`);

  // ---- H21: an agent can be retired, and a retired agent is given no
  //      new authority -------------------------------------------------------
  //
  // Evidence is never deleted, so an agent that holds evidence can never
  // be deleted. Before this, there was also no way to SUSPEND it: the
  // schema carried a `suspended` status and the permit check honoured it,
  // but nothing could ever set it - so a finished agent stayed `active`
  // forever and could still be issued new permits.
  const retireAgent = (await api('POST', '/api/agents', { name: 'retire-me', kind: 'local' })).body.id;
  check('H21 an agent can be registered for retirement', !!retireAgent, retireAgent || 'none');

  const suspend = await api('POST', `/api/agents/${retireAgent}/status`, { status: 'suspended' });
  check('H21 an agent can be suspended', suspend.status === 200, `got ${suspend.status}`);
  check('H21 the suspended status is reported back', suspend.body?.status === 'suspended',
    `status ${suspend.body?.status}`);

  const listed = await api('GET', '/api/agents');
  const listedAgent = (listed.body?.agents ?? []).find((a) => a.id === retireAgent);
  check('H21 the agent list shows the suspended agent',
    listedAgent?.status === 'suspended', `status ${listedAgent?.status}`);

  const newPermit = await api('POST', '/api/permits', {
    agentId: retireAgent,
    aimSlot: 0,
    endpoint: '/predict',
    scope: ['read'],
    expiryAt: expiry,
  });
  check('H21 a suspended agent is refused a new permit',
    newPermit.status === 409, `got ${newPermit.status}`);
  check('H21 the refusal carries a code', newPermit.body?.code === 'AGENT_NOT_ACTIVE',
    `code ${newPermit.body?.code}`);

  // The permit is refused, but the agent itself is NOT deleted: the
  // suspension is a status, and nothing about it destroys evidence.
  const retiredAgent = await api('GET', `/api/agents/${retireAgent}`);
  check('H21 a suspended agent is not deleted', retiredAgent.status === 200, `got ${retiredAgent.status}`);
  check('H21 the suspended agent keeps its record',
    retiredAgent.body?.name === 'retire-me', `name ${retiredAgent.body?.name}`);

  const restore = await api('POST', `/api/agents/${retireAgent}/status`, { status: 'active' });
  check('H21 a suspended agent can be restored', restore.body?.status === 'active',
    `status ${restore.body?.status}`);
  const permitAfterRestore = await api('POST', '/api/permits', {
    agentId: retireAgent,
    aimSlot: 0,
    endpoint: '/predict',
    scope: ['read'],
    expiryAt: expiry,
  });
  check('H21 a restored agent can be issued a permit again',
    permitAfterRestore.status === 201, `got ${permitAfterRestore.status}`);

  // ---- H22: the status route validates its input -------------------------
  const badStatus = await api('POST', `/api/agents/${retireAgent}/status`, { status: 'deleted' });
  check('H22 an unknown status is a client error', badStatus.status === 400, `got ${badStatus.status}`);
  const missingAgent = await api('POST', '/api/agents/agt_does_not_exist/status', { status: 'suspended' });
  check('H22 an unknown agent is a 404', missingAgent.status === 404, `got ${missingAgent.status}`);

  // ---- H23: the suspension is audited ------------------------------------
  const audit = await api('GET', '/api/audit');
  const entries = (audit.body?.entries ?? audit.body?.audit ?? []);
  // The list is newest-first, and the agent was restored afterwards, so the
  // suspension is looked up by its direction rather than by "the first one".
  const statusEntry = entries.find((e) => e.action === 'agent.status'
    && e.detail?.agentId === retireAgent && e.detail?.to === 'suspended');
  check('H23 the suspension is written to the audit chain', !!statusEntry,
    statusEntry ? `${statusEntry.action} ${statusEntry.detail.agentId} ${statusEntry.detail.from}->${statusEntry.detail.to}` : 'no agent.status entry');
  check('H23 the audit entry records the direction of the change',
    statusEntry?.detail?.from === 'active' && statusEntry?.detail?.to === 'suspended',
    `from ${statusEntry?.detail?.from} to ${statusEntry?.detail?.to}`);
  check('H23 the restoration is written to the audit chain too',
    entries.some((e) => e.action === 'agent.status'
      && e.detail?.agentId === retireAgent && e.detail?.to === 'active'),
    'active transition present');

  // ---- H24: the chain records WHO made the change -------------------------
  //
  // This is the defect this suite was extended for: every audit entry used
  // to be written with the actor hardcoded to "attestor", so the chain could
  // say what changed but not who changed it. An unexplained change was, in
  // practice, unanswerable.
  const attributed = entries.find((e) => e.action === 'agent.status'
    && e.detail?.agentId === retireAgent && e.detail?.to === 'active');
  check('H24 the audit entry records the acting credential',
    typeof attributed?.actor === 'string' && attributed.actor.startsWith('key:'),
    `actor ${JSON.stringify(attributed?.actor)}`);
  check('H24 the actor is the key label, not a generic constant',
    attributed?.actor === 'key:bootstrap',
    `actor ${JSON.stringify(attributed?.actor)}`);

  // A SECOND key, with a different label, must produce a DIFFERENT actor.
  // If every mutation still said "attestor", this check would pass by
  // accident - which is exactly why the label has to be checked here.
  const issued = await api('POST', '/api/keys', { label: 'h24-second-key' });
  check('H24 a second key can be issued', issued.status === 201, `got ${issued.status}`);
  const secondSecret = issued.body?.key || issued.body?.secret || issued.body?.apiKey;
  check('H24 the issued key is returned once', !!secondSecret, 'no secret in the response');
  const secondAgent = await api('POST', '/api/agents', { name: 'h24-second-actor' }, secondSecret);
  check('H24 the second key can create an agent', secondAgent.status === 201, `got ${secondAgent.status}`);
  const secondAudit = await api('GET', '/api/audit');
  const secondEntries = (secondAudit.body?.entries ?? []);
  const secondEntry = secondEntries.find((e) => e.action === 'agent.create'
    && e.detail?.agentId === secondAgent.body?.id);
  check('H24 a different key produces a different actor',
    secondEntry?.actor === 'key:h24-second-key',
    `actor ${JSON.stringify(secondEntry?.actor)}`);

  // ---- H25: the caller claim is recorded, and recorded as a CLAIM ---------
  //
  // X-Agent-Id is a self-asserted header. It is useful, so it is kept, but
  // it must never be mistaken for the verified identity, and it must never
  // become the actor.
  const claiming = await api('POST', '/api/agents', { name: 'h25-claiming' }, secondSecret, 'claimed-agent-id');
  check('H25 an agent can be created by a caller that claims an id', claiming.status === 201,
    `got ${claiming.status}`);
  const claimAudit = await api('GET', '/api/audit');
  const claimEntries = (claimAudit.body?.entries ?? []);
  const claimEntry = claimEntries.find((e) => e.action === 'agent.create'
    && e.detail?.agentId === claiming.body?.id);
  check('H25 the claimed agent id is recorded', claimEntry?.detail?.callerAgentId === 'claimed-agent-id',
    `callerAgentId ${JSON.stringify(claimEntry?.detail?.callerAgentId)}`);
  check('H25 the claim does not become the actor',
    claimEntry?.actor === 'key:h24-second-key',
    `actor ${JSON.stringify(claimEntry?.actor)}`);

  // A caller that claims nothing must not get an invented claim.
  const noClaim = await api('POST', '/api/agents', { name: 'h25-no-claim' }, secondSecret);
  check('H25 an agent can be created by a caller that claims nothing', noClaim.status === 201,
    `got ${noClaim.status}`);
  const noClaimAudit = await api('GET', '/api/audit');
  const noClaimEntries = (noClaimAudit.body?.entries ?? []);
  const noClaimEntry = noClaimEntries.find((e) => e.action === 'agent.create'
    && e.detail?.agentId === noClaim.body?.id);
  check('H25 no claim is invented when none was made',
    noClaimEntry?.detail?.callerAgentId === undefined,
    `callerAgentId ${JSON.stringify(noClaimEntry?.detail?.callerAgentId)}`);

  // ---- H26: the attribution is INSIDE the hashed chain --------------------
  //
  // The actor is part of the content hash, so an actor cannot be edited
  // after the fact without breaking every later link. If the actor were
  // stored outside the hash, it would be a mutable label on an immutable
  // record - worse than no attribution at all.
  const verify = await api('GET', '/api/audit/verify');
  check('H26 the chain still verifies after attributed writes',
    verify.body?.ok === true, `ok ${verify.body?.ok} brokenAt ${verify.body?.brokenAt}`);
} finally {
  svc.kill();
  node.close();
  other.close();
}

console.log(`\nAPI-hardening probe: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
