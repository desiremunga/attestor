/**
 * EVIDENCE CLASSES - separating test activity from real operator activity.
 *
 * The database holds both. A probe, a harness and a verifier leave records
 * that look exactly like an operator's records, and a console that shows
 * them together cannot be read: every entry looks unexplained.
 *
 * The class is an explicit DECLARATION by the operator, and this suite is
 * about the properties that declaration must have:
 *
 *   E1  Does a declaration require a credential?
 *   E2  Is an unknown class or subject type a client error, not a 500?
 *   E3  Can a declaration be made about a subject that does not exist?
 *   E4  Does a declaration reach the audit chain, attributed to the
 *       credential that made it?
 *   E5  Is the class of a chain entry DERIVED from its credential?
 *   E6  Does the class filter apply BEFORE the row limit, so it does not
 *       report a short list as if it were the whole population?
 *   E7  Are historical entries left alone - is the chain still intact and
 *       are the original actors unchanged?
 *   E8  Do permits and outcomes carry the class of the agent they belong
 *       to, so one filter separates a test agent's evidence?
 *   E9  Can a declaration be withdrawn, and is the withdrawal audited?
 *
 * It runs against its OWN server, its OWN database and its OWN ports, so it
 * can never touch production evidence.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRATCH = path.join(ROOT, 'test-scratch', 'evidence-class');
const PORT = 8906;
const BOOT = 'att_evidence_class_0123456789abcdef';

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  PASS  ${name}${detail ? ' - ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' - ' + detail : ''}`); }
}

fs.rmSync(SCRATCH, { recursive: true, force: true });
fs.mkdirSync(SCRATCH, { recursive: true });

const svc = spawn(process.execPath, [path.join(ROOT, 'backend', 'server.js')], {
  env: {
    ...process.env,
    ATTESTOR_PORT: String(PORT),
    ATTESTOR_DATA_DIR: SCRATCH,
    ATTESTOR_DB: path.join(SCRATCH, 'evidence-class.db'),
    ATTESTOR_API_KEY: BOOT,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let svcLog = '';
svc.stdout.on('data', (d) => { svcLog += d.toString(); });
svc.stderr.on('data', (d) => { svcLog += d.toString(); });

const BASE = `http://127.0.0.1:${PORT}`;

async function waitForService() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`service did not start on ${PORT}\n${svcLog}`);
}

async function api(method, p, body, key) {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  return { status: res.status, body: parsed, text };
}

try {
  await waitForService();

  const bootSecret = BOOT;

  // ---- E1: a declaration requires a credential ----------------------------
  const noKey = await api('POST', '/api/evidence/classes', {
    subjectType: 'credential', subjectId: 'bootstrap', class: 'production',
  });
  check('E1 declaring a class without a credential is refused',
    noKey.status === 401, `got ${noKey.status} ${noKey.body?.code ?? ''}`);

  // A second credential, so there is more than one label to classify.
  const issued = await api('POST', '/api/keys', { label: 'test-harness' }, bootSecret);
  check('E1 a second credential could be issued', issued.status === 201,
    `got ${issued.status}`);
  const harnessSecret = issued.body?.key;
  const harnessKeyId = issued.body?.id;
  check('E1 the issued credential has a stable id', !!harnessKeyId, `id ${harnessKeyId}`);

  // ---- E2: an unknown class or subject type is a client error ------------
  const badClass = await api('POST', '/api/evidence/classes', {
    subjectType: 'credential', subjectId: 'bootstrap', class: 'productionn',
  }, bootSecret);
  check('E2 an unknown class is a 4xx, not a 500',
    badClass.status === 400 && badClass.status < 500, `got ${badClass.status}`);

  const badType = await api('POST', '/api/evidence/classes', {
    subjectType: 'banana', subjectId: 'bootstrap', class: 'production',
  }, bootSecret);
  check('E2 an unknown subject type is a 4xx, not a 500',
    badType.status === 400 && badType.status < 500, `got ${badType.status}`);

  const badAuditClass = await api('GET', '/api/audit?class=banana');
  check('E2 an unknown class on the audit filter is a 4xx, not a 500',
    badAuditClass.status === 400 && badAuditClass.status < 500, `got ${badAuditClass.status}`);

  // ---- E3: a subject that does not exist cannot be classified ------------
  const ghostAgent = await api('POST', '/api/evidence/classes', {
    subjectType: 'agent', subjectId: 'agt_does_not_exist', class: 'testing',
  }, bootSecret);
  check('E3 an agent that does not exist cannot be classified',
    ghostAgent.status === 404, `got ${ghostAgent.status}`);

  const ghostCredential = await api('POST', '/api/evidence/classes', {
    subjectType: 'credential', subjectId: 'no-such-label', class: 'testing',
  }, bootSecret);
  check('E3 a credential label that does not exist cannot be classified',
    ghostCredential.status === 404, `got ${ghostCredential.status}`);

  // ---- E4: the declaration is audited and attributed ----------------------
  const declare = await api('POST', '/api/evidence/classes', {
    subjectType: 'credential', subjectId: 'test-harness', class: 'testing',
    note: 'test harness credential',
  }, bootSecret);
  check('E4 a declaration is accepted', declare.status === 201, `got ${declare.status}`);
  check('E4 the declaration records the class it set',
    declare.body?.class === 'testing', `class ${declare.body?.class}`);

  const auditAfter = await api('GET', '/api/audit?action=evidence.class');
  const classEntries = (auditAfter.body?.entries ?? []).filter((e) => e.action === 'evidence.class');
  check('E4 the declaration wrote an audit entry', classEntries.length === 1,
    `${classEntries.length} entries`);
  check('E4 the audit entry names the acting credential, not a generic actor',
    classEntries[0]?.actor === 'key:bootstrap', `actor ${classEntries[0]?.actor}`);
  // The subject is stored and named by its STABLE ID. The label is
  // recorded alongside it so a reader can tell which credential it was,
  // but the id is what the declaration hangs on.
  check('E4 the audit entry names the subject by its stable id',
    classEntries[0]?.detail?.subjectId === harnessKeyId,
    `subjectId ${classEntries[0]?.detail?.subjectId}`);
  check('E4 the audit entry names the subject label too',
    classEntries[0]?.detail?.subjectLabel === 'test-harness',
    `subjectLabel ${classEntries[0]?.detail?.subjectLabel}`);
  check('E4 the audit entry names the class',
    classEntries[0]?.detail?.class === 'testing',
    `class ${classEntries[0]?.detail?.class}`);

  // ---- E5: the class of an entry is DERIVED from its credential ----------
  // An entry made by the harness credential is testing; one made by the
  // bootstrap credential is not.
  const agentMade = await api('POST', '/api/agents', { name: 'probe-agent' }, harnessSecret);
  check('E5 the harness credential could create an agent', agentMade.status === 201,
    `got ${agentMade.status}`);
  const agentId = agentMade.body?.id;

  const entries = (await api('GET', '/api/audit')).body?.entries ?? [];
  const harnessEntry = entries.find((e) => e.action === 'agent.create'
    && e.detail?.agentId === agentId);
  check('E5 an entry made by a declared testing credential is testing',
    harnessEntry?.evidenceClass === 'testing', `class ${harnessEntry?.evidenceClass}`);
  check('E5 the entry still names its credential label',
    harnessEntry?.credentialLabel === 'test-harness', `label ${harnessEntry?.credentialLabel}`);

  const bootEntry = entries.find((e) => e.action === 'evidence.class');
  check('E5 an entry made by an undeclared credential is unclassified',
    bootEntry?.evidenceClass === 'unclassified', `class ${bootEntry?.evidenceClass}`);

  // ---- E6: the filter applies BEFORE the limit ---------------------------
  // More entries than the limit exist, so a filter that ran after the limit
  // would report a short list as if it were the whole population.
  for (let i = 0; i < 12; i++) {
    await api('POST', '/api/agents', { name: `probe-${i}` }, harnessSecret);
  }
  const testingAllRes = await api('GET', '/api/audit?class=testing&limit=1000');
  const testingAll = testingAllRes.body?.entries ?? [];
  // The STATUS is asserted, not just the length. A body that is not the
  // expected shape reads as an empty list, which would let a broken query
  // pass as "there are no testing entries" - the failure this suite
  // exists to catch.
  check('E6 the class filter query succeeds', testingAllRes.status === 200,
    `got ${testingAllRes.status} ${testingAllRes.text?.slice(0, 160)}`);
  check('E6 the class filter returns every matching entry, not just the newest page',
    testingAll.length > 3, `${testingAll.length} testing entries`);
  const testingCappedRes = await api('GET', '/api/audit?class=testing&limit=3');
  const testingCapped = testingCappedRes.body?.entries ?? [];
  check('E6 the limit still bounds the result',
    testingCappedRes.status === 200 && testingCapped.length === 3,
    `${testingCapped.length} entries, status ${testingCappedRes.status}`);
  check('E6 every returned entry really is of the requested class',
    testingCapped.every((e) => e.evidenceClass === 'testing'), 'a mismatched class');

  // The filter must not be a switch: a blank class means "not filtering".
  const blankRes = await api('GET', '/api/audit?class=');
  const blankFilter = blankRes.body?.entries ?? [];
  const noFilter = (await api('GET', '/api/audit')).body?.entries ?? [];
  check('E6 a blank class filter query succeeds', blankRes.status === 200, `got ${blankRes.status}`);
  check('E6 a blank class filter is no filter at all',
    blankFilter.length === noFilter.length, `${blankFilter.length} vs ${noFilter.length}`);

  // ---- E7: history is not rewritten --------------------------------------
  // The declaration happened AFTER those entries were written, and they
  // must still be there with their original actors.
  const before = entries.find((e) => e.action === 'agent.create' && e.detail?.agentId === agentId);
  const after = (await api('GET', '/api/audit?limit=1000')).body?.entries ?? [];
  const still = after.find((e) => e.seq === before?.seq);
  check('E7 the historical entry is still on record', !!still, `seq ${before?.seq}`);
  check('E7 its original actor is unchanged', still?.actor === before?.actor,
    `${still?.actor} vs ${before?.actor}`);
  check('E7 its hash is unchanged', still?.hash === before?.hash,
    `${still?.hash} vs ${before?.hash}`);

  const verify = await api('GET', '/api/audit/verify');
  check('E7 the chain still verifies after the declarations',
    verify.body?.ok === true, `ok ${verify.body?.ok} brokenAt ${verify.body?.brokenAt}`);

  // ---- E8: permits and outcomes carry their agent's class ----------------
  const declareAgent = await api('POST', '/api/evidence/classes', {
    subjectType: 'agent', subjectId: agentId, class: 'testing',
    note: 'probe agent',
  }, bootSecret);
  check('E8 an agent can be classified', declareAgent.status === 201, `got ${declareAgent.status}`);

  const agents = (await api('GET', '/api/agents')).body?.agents ?? [];
  const classified = agents.find((a) => a.id === agentId);
  check('E8 the agent list carries the class',
    classified?.evidenceClass === 'testing', `class ${classified?.evidenceClass}`);

  const permit = await api('POST', '/api/permits', {
    agentId,
    aimSlot: 1,
    endpoint: '/predict',
    scope: ['read'],
    expiryAt: '2030-01-01T00:00:00Z',
    spendCap: 0,
  }, bootSecret);
  check('E8 a permit could be issued', permit.status === 201, `got ${permit.status}`);
  const permitListed = (await api('GET', '/api/permits')).body?.permits ?? [];
  const listedPermit = permitListed.find((p) => p.id === permit.body?.id);
  check('E8 the permit carries the class of its agent',
    listedPermit?.evidenceClass === 'testing', `class ${listedPermit?.evidenceClass}`);

  // ---- E9: a declaration can be withdrawn, and the withdrawal is audited -
  const withdraw = await api('DELETE', '/api/evidence/classes/credential/test-harness', undefined, bootSecret);
  check('E9 a declaration can be withdrawn', withdraw.status === 200, `got ${withdraw.status}`);
  check('E9 the withdrawal is reported as unclassified',
    withdraw.body?.class === 'unclassified', `class ${withdraw.body?.class}`);

  const afterWithdraw = (await api('GET', '/api/audit?action=evidence.class')).body?.entries ?? [];
  const withdrawal = afterWithdraw.find((e) => e.detail?.class === 'unclassified'
    && e.detail?.subjectId === harnessKeyId);
  check('E9 the withdrawal is audited', !!withdrawal, 'no withdrawal entry');
  check('E9 the withdrawal names the previous class',
    withdrawal?.detail?.previous === 'testing', `previous ${withdrawal?.detail?.previous}`);

  const withdrawnEntries = (await api('GET', '/api/audit?action=agent.create')).body?.entries ?? [];
  const probeEntry = withdrawnEntries.find((e) => e.detail?.agentId === agentId);
  check('E9 a withdrawn declaration no longer classifies the credential',
    probeEntry?.evidenceClass === 'unclassified', `class ${probeEntry?.evidenceClass}`);

  const withdrawMissing = await api('DELETE', '/api/evidence/classes/credential/nothing-here', undefined, bootSecret);
  check('E9 withdrawing a declaration that does not exist is a 404',
    withdrawMissing.status === 404, `got ${withdrawMissing.status}`);

  // ---- E10: the declaration hangs on the ID, not on the label ------------
  // A label can be TAKEN AGAIN: a credential is revoked and a new one is
  // issued with the same name. A declaration keyed on the label would then
  // silently reclassify the OLD credential's evidence - the old probes
  // would start reading as production, or vice versa. This is the failure
  // the id-keyed storage exists to prevent, so it is tested.
  const reissued = await api('POST', '/api/keys', { label: 'test-harness' }, bootSecret);
  const reissuedSecret = reissued.body?.key;
  const reissuedId = reissued.body?.id;
  check('E10 a credential can reuse a label', reissued.status === 201
    && reissuedId && reissuedId !== harnessKeyId,
    `got ${reissued.status} id ${reissuedId}`);

  // Classify the NEW credential, by its own id.
  const classifyNew = await api('POST', '/api/evidence/classes', {
    subjectType: 'credential', subjectId: reissuedId, class: 'production',
    note: 'the new credential takes the same name',
  }, bootSecret);
  check('E10 the new credential can be classified by its id',
    classifyNew.status === 201, `got ${classifyNew.status}`);
  check('E10 the declaration is stored against the new id',
    classifyNew.body?.subjectId === reissuedId,
    `subjectId ${classifyNew.body?.subjectId}`);

  // The OLD credential's evidence must keep its own class. Its label is
  // the same, so a label-keyed declaration would have moved it.
  const afterReissue = (await api('GET', '/api/audit?limit=1000')).body?.entries ?? [];
  const oldProbe = afterReissue.find((e) => e.action === 'agent.create'
    && e.detail?.agentId === agentId);
  check('E10 the old credential\'s evidence keeps its own class',
    oldProbe?.evidenceClass === 'unclassified',
    `class ${oldProbe?.evidenceClass} (the old declaration was withdrawn)`);

  const oldProbeStillUnclassified = afterReissue.find((e) => e.action === 'agent.create'
    && e.detail?.agentId === agentId && e.detail?.name === 'probe-agent');
  check('E10 the old entry was not relabelled by the new credential',
    oldProbeStillUnclassified?.credentialLabel === 'test-harness'
      && oldProbeStillUnclassified?.evidenceClass === 'unclassified',
    `label ${oldProbeStillUnclassified?.credentialLabel} class ${oldProbeStillUnclassified?.evidenceClass}`);

  // And the NEW credential's own entries carry the new class.
  const newAgent = await api('POST', '/api/agents', { name: 'new-credential-agent' }, reissuedSecret);
  check('E10 the new credential can act', newAgent.status === 201, `got ${newAgent.status}`);
  const afterNew = (await api('GET', '/api/audit?limit=1000')).body?.entries ?? [];
  const newEntry = afterNew.find((e) => e.action === 'agent.create'
    && e.detail?.agentId === newAgent.body?.id);
  check('E10 the new credential\'s evidence carries the new class',
    newEntry?.evidenceClass === 'production',
    `class ${newEntry?.evidenceClass}`);

  // A label that TWO live credentials share is ambiguous, and an ambiguous
  // reference must be REFUSED rather than resolved to whichever one was
  // found first.
  const ambiguous = await api('POST', '/api/evidence/classes', {
    subjectType: 'credential', subjectId: 'test-harness', class: 'testing',
  }, bootSecret);
  check('E10 an ambiguous label is refused with a 409',
    ambiguous.status === 409, `got ${ambiguous.status} ${ambiguous.body?.code ?? ''}`);

  // ---- the listing route -------------------------------------------------
  const listing = await api('GET', '/api/evidence/classes');
  check('the declaration listing is readable', listing.status === 200, `got ${listing.status}`);
  check('the listing names the subject and the class',
    (listing.body?.classes ?? []).some((c) => c.subjectType === 'agent' && c.subjectId === agentId),
    JSON.stringify(listing.body?.classes));

  // ---- E11: the honest per-class counts ----------------------------------
  //
  // The counts must be over the WHOLE chain. A console that divides the
  // entries it happens to have loaded by the total reports a share of a
  // slice as if it were a share of the population, so the denominator
  // comes from the service.
  const counts = listing.body?.counts;
  check('E11 the listing carries per-class counts', !!counts, `counts ${JSON.stringify(counts)}`);
  check('E11 the counts add up to the whole chain',
    counts && counts.total === counts.production + counts.testing + counts.unclassified,
    `total ${counts?.total}`);
  check('E11 the counts cover every entry in the chain',
    counts && counts.total === (await api('GET', '/api/audit?limit=1000')).body?.entries?.length,
    `counts ${counts?.total} chain ${(await api('GET', '/api/audit?limit=1000')).body?.entries?.length}`);
  // The credential that is still declared carries the class it was given,
  // so it must appear in that class's count and not in the others.
  check('E11 a classified credential is counted in its class',
    counts && (counts.production + counts.testing) >= 1,
    `production ${counts?.production} testing ${counts?.testing}`);
  check('E11 the entries with no proven credential stay unclassified',
    counts && counts.unclassified >= 1, `unclassified ${counts?.unclassified}`);

  // ---- E12: the class filter on the other evidence lists ------------------
  //
  // The same control must mean the same thing on every list, so the
  // agents, permits and outcomes lists all answer `?class=`.
  const agentsAll = await api('GET', '/api/agents');
  const agentsTesting = await api('GET', '/api/agents?class=testing');
  check('E12 the agents list accepts a class filter', agentsTesting.status === 200,
    `got ${agentsTesting.status}`);
  check('E12 every returned agent is of the requested class',
    (agentsTesting.body?.agents ?? []).every((a) => a.evidenceClass === 'testing'),
    JSON.stringify((agentsTesting.body?.agents ?? []).map((a) => a.evidenceClass)));
  check('E12 the class filter actually NARROWS the agents list',
    (agentsTesting.body?.agents ?? []).length < (agentsAll.body?.agents ?? []).length,
    `testing ${(agentsTesting.body?.agents ?? []).length} of ${(agentsAll.body?.agents ?? []).length}`);

  const permitsTesting = await api('GET', '/api/permits?class=testing');
  check('E12 the permits list accepts a class filter', permitsTesting.status === 200,
    `got ${permitsTesting.status}`);
  check('E12 every returned permit is of the requested class',
    (permitsTesting.body?.permits ?? []).every((p) => p.evidenceClass === 'testing'),
    JSON.stringify((permitsTesting.body?.permits ?? []).map((p) => p.evidenceClass)));
  check('E12 the testing permit is in the testing list',
    (permitsTesting.body?.permits ?? []).some((p) => p.id === permit.body?.id),
    `permits ${JSON.stringify((permitsTesting.body?.permits ?? []).map((p) => p.id))}`);

  const permitsProduction = await api('GET', '/api/permits?class=production');
  check('E12 the production permit list does not contain the testing permit',
    !(permitsProduction.body?.permits ?? []).some((p) => p.id === permit.body?.id),
    `permits ${JSON.stringify((permitsProduction.body?.permits ?? []).map((p) => p.id))}`);

  const outcomesTesting = await api('GET', '/api/outcomes?class=testing');
  check('E12 the outcomes list accepts a class filter', outcomesTesting.status === 200,
    `got ${outcomesTesting.status}`);
  check('E12 every returned outcome is of the requested class',
    (outcomesTesting.body?.outcomes ?? []).every((o) => o.evidenceClass === 'testing'),
    JSON.stringify((outcomesTesting.body?.outcomes ?? []).map((o) => o.evidenceClass)));

  // A class outside the vocabulary is a CLIENT error on every list - not a
  // 500, and not a silently empty list that reads like "there is none".
  for (const route of ['/api/agents', '/api/permits', '/api/outcomes', '/api/audit']) {
    const badClass = await api('GET', `${route}?class=nonsense`);
    check(`E12 ${route} refuses an unknown class with a 4xx`,
      badClass.status >= 400 && badClass.status < 500, `got ${badClass.status}`);
  }

  // A blank class filter is NO filter, on every list.
  const permitsBlank = await api('GET', '/api/permits?class=');
  const permitsNone = await api('GET', '/api/permits');
  check('E12 a blank class filter is no filter at all',
    permitsBlank.status === 200
      && (permitsBlank.body?.permits ?? []).length === (permitsNone.body?.permits ?? []).length,
    `blank ${(permitsBlank.body?.permits ?? []).length} none ${(permitsNone.body?.permits ?? []).length}`);
} finally {
  svc.kill();
}

console.log(`\nEvidence-class probe: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
