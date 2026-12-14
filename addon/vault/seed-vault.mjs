#!/usr/bin/env node
/**
 * Attestor -> Mosaic Vault seeder.
 *
 * Writes the "Attestor" knowledge box into the Mosaic Vault so the agent
 * can read what Attestor is, how to use it, and what it will and will not
 * do, without the operator having to explain it.
 *
 * WHAT IS WRITTEN: policy material, tool contracts, and pointers. Never
 * patient records, never private keys, never access codes, never plaintext
 * clinical text, never raw outcome payloads. The box describes the SERVICE;
 * the service holds the DATA.
 *
 * WHY THE WRITE GOES THROUGH THE APP: the sanctioned mutation path is the
 * preload bridge (window.electronAPI.vault.addBox / addEntry). Writing
 * vault.json directly is unsafe while Mosaic is running, because the app
 * rewrites vault.json wholesale on every change and would discard the
 * write. So:
 *
 *   - Mosaic running WITH a CDP port -> drive the live renderer over CDP.
 *   - Mosaic not running               -> write the files directly, in
 *                                          Mosaic's own shapes.
 *
 * Usage:
 *   node addon/vault/seed-vault.mjs            # seed (live if CDP is up)
 *   node addon/vault/seed-vault.mjs --verify   # verify only, change nothing
 *   node addon/vault/seed-vault.mjs --offline  # force the direct file path
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const VAULT_DIR = path.join(APPDATA, 'mosaic-companion');
const VAULT_INDEX = path.join(VAULT_DIR, 'vault.json');
const VAULT_CONTENT_DIR = path.join(VAULT_DIR, 'vault-content');
const AGENTS_FILE = path.join(VAULT_DIR, 'ai-agents.json');
const CDP_PORT = Number(process.env.MOSAIC_CDP_PORT || 9333);

const BOX_NAME = 'Attestor';
const BOX_DESCRIPTION =
  'Attestor - local authority for Mosaic agents. Scoped permits bound to a slot and endpoint, expiry, revocation, ' +
  'spend caps enforced before the call, signed receipts, a hash-chained audit with an external head anchor, ' +
  'price reconciliation, selective disclosure that is local redaction and NOT zero-knowledge, and an honest ' +
  'statement of what it cannot yet prove. Local-only: loopback API on 8850, no money moves, no chain signing.';

const API_BASE = 'http://127.0.0.1:8850';

// ---------------------------------------------------------------------------
// The content. One labelled entry per topic.
//
// NOTHING HERE IS A SECRET. No keys, no patient records, no clinical text.
// The box tells the agent HOW to use Attestor, not WHAT it has seen.
// ---------------------------------------------------------------------------

const ENTRIES = [
  {
    label: 'What Attestor is',
    content: [
      'Attestor is a local authority and evidence plane for AI agents. It answers one question that every other',
      'add-on has to guess at: WAS THIS AGENT ACTUALLY ALLOWED TO DO THAT?',
      '',
      'It issues SCOPED PERMITS - an agent identity, an AIM slot, an endpoint or operation, an expiry, a spend cap,',
      'a currency - and it enforces them AT THE ACCESS POINT, not merely on paper. It then records what happened,',
      'signs a receipt, and chains every mutation into a tamper-evident audit log.',
      '',
      'THE DESIGN RULE: A PERMIT IS CHECKED BEFORE A GATED CALL, AND THE OUTCOME IS RECORDED AFTERWARDS.',
      'A permit that is only displayed is a suggestion. A permit that is checked is authority.',
      '',
      'Where things live:',
      `Service root    : ${ROOT}`,
      `Machine API     : ${API_BASE} (loopback only)`,
      `Mosaic add-on  : ${path.join(ROOT, 'addon', 'mosaic-addon', 'attestor')}`,
      `MCP server     : ${path.join(ROOT, 'addon', 'mcp', 'server.js')}`,
      '',
      'Attestor is INFRASTRUCTURE, not a vertical application. Other Mosaic add-ons are expected to consume its',
      'permits, receipts and verification service rather than reimplement authorization and audit.',
    ].join('\n'),
  },
  {
    label: 'How to use the Attestor MCP tools',
    content: [
      'Attestor is exposed to the agent as a small, focused MCP server. These are the tools, and these are',
      'the EXACT names - the server serves no others. NINETEEN tools in total: ten read-only and nine that',
      'require an API key.',
      '',
      'REGISTRATION (do this first):',
      '- attestor_agents - list the registered agents.',
      '- attestor_agent_register - register an agent so it can hold permits. A permit can only be issued to a',
      '  REGISTERED agent, so this comes before attestor_permit_issue. It requires an API key.',
      '',
      'READ-ONLY TOOLS:',
      '- attestor_agents - list the registered agents. This one is read-only, so it needs no key.',
      '- attestor_status - service health, audit-chain integrity and record counts. Use this first to confirm',
      '  the service is up and the hash-linked audit chain is intact.',
      '- attestor_audit - the recent audit-chain entries with the ACTING CREDENTIAL behind each one, the',
      '  EVIDENCE CLASS, the detail, the chain hash and the chain-integrity verdict. Use this to answer "who',
      '  changed this" and "has the record been altered" from the record itself rather than by inference. The',
      '  actor is the VERIFIED key that made the change; a caller-agent id in the detail is a CLIENT CLAIM and',
      '  is labelled as one. It takes an optional class filter (production, testing, unclassified) so real',
      '  operator work can be read apart from test activity; the filter is applied BEFORE the row limit, so a',
      '  filtered list is the whole matching population and not a page of it.',
      '- attestor_permit_check - whether a permit currently authorises an action, with the reason and the',
      '  remaining spend against the cap.',
      '- attestor_receipts - list attested outcomes, filterable by agent, permit or node licence.',
      '- attestor_verify_attestation - verify a signed outcome attestation and report the signer.',
      '- attestor_price_check - reconcile an observed price against the price a node licence declared for a',
      '  slot and endpoint: match, overcharge, undercharge or unverified.',
      '- attestor_proof_of_work - the proof-of-n-squared-work EVIDENCE PACK for a node licence over a window.',
      '  It CORROBORATES the operator\'s own performance claim. It does NOT compute the HyperCycle tilling',
      '  score, and no tilling score may be derived from it. Never present it as one.',
      '- attestor_retained_users - the licence-custody retention metric: installs, retained installs and',
      '  licencesPotential (retained installs x 1024). Licence custody itself is NOT implemented; this only',
      '  measures the input to it.',
      '- attestor_deployment - which side this instance is on: "buyer" (it observes a node it calls, so its',
      '  receipts are the BUYER\'s evidence of what the node returned) or "node" (it IS the operator\'s own',
      '  witness, so its receipts are the NODE\'s evidence of what it executed). The role is signed into every',
      '  receipt, so a verifier can tell which kind of evidence it holds. It is the witness\'s OWN declaration,',
      '  not a third-party fact - never present it as proof that the witness really is the node.',
      '',
      'TOOLS THAT REQUIRE AN API KEY (nine of them):',
      '- attestor_disclose - produce a SELECTIVE DISCLOSURE of one attested outcome: release only the fields',
      '  the counterparty needs, plus the issuer\'s signature over the FULL record so the recipient can check',
      '  the disclosed fields. The Phase 1 scheme is local redaction and is NOT zero-knowledge: it proves what',
      '  was DISCLOSED, not what was WITHHELD. Never call it a zero-knowledge proof or a Midnight proof. It',
      '  needs a key because the API authenticates every call that hands out a signature.',
      '- attestor_agent_register - register an agent so it can hold permits. A permit can only be issued to a',
      '  REGISTERED agent, so this comes before attestor_permit_issue. Returns the generated agent id.',
      '- attestor_agent_set_status - retire or restore an agent. An agent that holds evidence can never be',
      '  DELETED - the evidence is never deleted - so suspension is how it is put down: its permits and',
      '  outcomes are kept, but it authorises nothing and is issued no new permits. Reversible.',
      '- attestor_permit_issue - issue a scoped permit (agent, AIM slot, endpoint, scope, expiry, spend cap).',
      '- attestor_permit_revoke - revoke a permit. Immediate and irreversible. A revoked permit is retained',
      '  with evidence; it is never deleted.',
      '- attestor_attest_outcome - record an attested outcome against a permit, producing the signed receipt.',
      '- attestor_call_aim - call a HyperCycle AIM node THROUGH the permit check, so enforcement is not',
      '  optional. Attestor verifies the permit first, then calls the node, then records and signs the',
      '  outcome - the receipt is produced BY CONSTRUCTION rather than asserted afterwards.',
      '- attestor_evidence_class_set - declare whether a credential or an agent belongs to PRODUCTION or',
      '  TESTING evidence, so real operator work can be read apart from test activity. THE CLASS IS THE',
      '  OPERATOR\'S EXPLICIT DECISION and is NEVER inferred from a credential\'s or an agent\'s name: a',
      '  credential called "mcp-integration" is NOT automatically test, and one called "bootstrap" is NOT',
      '  automatically production. A label says which CONSUMER the credential is for, not what the operator was',
      '  doing with it. The declaration is stored against the subject\'s STABLE id, so a later credential taking',
      '  an old label cannot reclassify the old evidence. class "unclassified" withdraws a declaration. NO HISTORY',
      '  IS REWRITTEN: an entry\'s class is derived at read time from the credential that made it, and entries',
      '  written before credential attribution existed stay unclassified for ever - the absence of a proven',
      '  credential is not proof of test activity. A permit and an outcome inherit the class of their agent.',
      '  The change is itself audited, naming the credential that made it.',
      '- attestor_deployment_set - declare which side this instance is on: "buyer" or "node". In "node"',
      '  mode the nodeLicence is REQUIRED, and the instance will then refuse to sign a receipt about any',
      '  other node. The role is signed into every NEW receipt; existing receipts keep the role they were',
      '  signed with.',
      '- NODE MODE IS PLUG AND PLAY: once attestor_deployment_set has declared the node licence and the node',
      '  URL, attestor_call_aim needs NO nodeUrl - it defaults to the declared node. The read-only',
      '  attestor_deployment and the key-requiring attestor_deployment_set report whether that node is LIVE',
      '  (it answered /info) or merely DOWN. A',
      '  node that is down is a CORRECT configuration, not an error: the same installation produces evidence',
      '  as soon as the node starts, with nothing rebuilt, redeployed or re-declared. Do not report a down',
      '  node as a failed configuration.',
      '',
      'THE CORRECT RHYTHM FOR A GATED CALL:',
      '1. attestor_permit_check - is this permit live, and does it cover this action?',
      '2. attestor_call_aim - make the call THROUGH the permit. Do not call the node directly.',
      '3. if you could not use attestor_call_aim, use attestor_attest_outcome to record what happened',
      '   separately, including the declared price.',
      '4. if it failed, record the failure too, so the record is complete.',
      'Skipping step 1 means the permit is decorative. Skipping step 2 means nothing stops the call being',
      'made out of band. Skipping step 3 means no receipt can be produced.',
    ].join('\n'),
  },
  {
    label: 'What Attestor will never do',
    content: [
      'These are hard limits, not current gaps. They are not planned features and they should not be promised.',
      '',
      '- IT NEVER MOVES MONEY. It does not transfer funds, settle payments, sign blockchain transactions or execute',
      '  payouts. A 402 Payment Required response is recorded as a PRICE OBSERVATION, not as a payment.',
      '- IT NEVER SIGNS FOR A SETTLEMENT LAYER. Attestor signs receipts and attestations with the LOCAL',
      '  SERVICE IDENTITY key, not with an agent key. An agent may register a public key, but that key is',
      '  recorded metadata and is never a signer. A chain-level attestation is a different artefact and must',
      '  not be presented as if it were this one.',
      '- IT NEVER HOLDS PATIENT RECORDS OR SENSITIVE CONTENT. The Vault box holds policy and pointers only.',
      '- IT NEVER DELETES EVIDENCE. Revocation sets a state and keeps the record. Child rows are removed explicitly,',
      '  never by a silent database cascade that would orphan the evidence.',
      '- IT NEVER GRANTS UNBOUNDED AUTHORITY BY ACCIDENT. There is no wildcard permit and no wildcard scope: a',
      '  scope grants exactly the verbs it names and nothing else. A spend cap is checked BEFORE the call it',
      '  authorises. An OMITTED cap means deliberately unlimited, but a BLANK cap is a client error - a blank',
      '  field is never silently read as zero and never silently read as unlimited.',
      '',
      'The audit log is HASH CHAINED. Every mutation writes an entry whose hash covers the previous entry, so a',
      'tampered row is detectable by attestor_verify_attestation. The chain also keeps an external head anchor',
      '(entry count plus head hash, written in the same transaction as the entry), so a DELETED TAIL or a fully',
      'rewritten chain is reported as broken rather than as intact. Every mutation, including a retention',
      'heartbeat and an agent removal, appends an audit entry.',
    ].join('\n'),
  },
  {
    label: 'Permits, receipts and the evidence model',
    content: [
      'A PERMIT is the authority. It binds:',
      '- the agent identity (and the identity it acts under)',
      '- the AIM slot and endpoint or operation',
      '- a capability set: read, write, or a specific action such as predict or call',
      '- an expiry, after which it simply stops working',
      '- a spend cap and a currency',
      '- revocability, held by the issuer',
      '',
      'A RECEIPT is the evidence. It is produced after a permitted action and is signed with the LOCAL SERVICE',
      'IDENTITY Ed25519 key - NOT with the agent key. It can be checked independently by anyone holding the',
      'receipt, without access to the service. The receipt carries the signed payload, the signature, the',
      'algorithm, the witness role and the price verdict.',
      '',
      'An OUTCOME ATTESTATION adds the commercial dimension: the declared price for the outcome, the observed',
      'result, and a price reconciliation against the declared price_per_outcome.',
      '',
      'A PRICE DECLARATION states what an outcome costs. Reconciliation compares the declared price with what was',
      'observed and flags a mismatch. Attestor does not enforce the price, it PROVES it, so a price claim can be',
      'audited later.',
      '',
      'SELECTIVE DISCLOSURE is designed for now and proven later. A disclosure artefact reveals only the fields a',
      'requester is entitled to see, plus the issuer signature over the FULL record, so a user can show that a',
      'permit existed without showing everything else. PHASE 1 IS LOCAL REDACTION, NOT ZERO-KNOWLEDGE: it proves',
      'what was DISCLOSED, not what was WITHHELD. Never describe it as a zero-knowledge proof, a Midnight proof or',
      'a privacy guarantee. A real prover registers behind the same interface later without changing the API,',
      'the MCP tools or the renderer.',
      '',
      'THE WITNESS ROLE IS A SELF-DECLARATION. The role - buyer or node - is the witness own statement, signed',
      'into every receipt so a verifier can tell which kind of evidence it holds. A valid signature proves the',
      'signer said it; it does NOT independently prove the signer really is the named node. Never present the',
      'role as proof of node identity.',
      '',
      'A PERMIT IS BOUND TO ITS SLOT AND ENDPOINT. It authorises one AIM slot and one endpoint. The cap is',
      'authorised against the price DECLARED for that exact node licence, slot and endpoint, before the node is',
      'called, and the check-call-settle sequence is serialised so two concurrent calls cannot both spend the',
      'same headroom.',
    ].join('\n'),
  },
  {
    label: 'Relationship to HyperCycle, Midnight and Mosaic',
    content: [
      'Attestor sits deliberately across three ecosystems, and is careful about which is authoritative for what.',
      '',
      'MOSAIC is the runtime. It provides the add-on surface, the AIM node tools, the Vault, the MCP plugin, the',
      'agent workflows and the payment convention where an outcome carries a declared price_per_outcome. Attestor',
      'is a Mosaic add-on and a local service, and it follows those conventions rather than inventing new ones.',
      '',
      'HYPERCYCLE is the economic authority, and Attestor does NOT impersonate it. In the HyperCycle model a node',
      'factory is an on-chain capital and licence entity: the factory is an ERC-1155 on Ethereum, the ANFE is an',
      'ERC-721 on Base, licences are held at Level 10+, and the canonical Tilling score comes from proof of n-squared',
      'work - uptime times computation times reputation. THAT score belongs to HyperCycle, and it is HyperCycle\'s',
      'record uptime, calls served, success rates and price reconciliation as CORROBORATING EVIDENCE, but it must',
      'never present its own count as the canonical score.',
      '',
      'MIDNIGHT is the future identity and proof plane. Selective disclosure and zero-knowledge proofs belong there.',
      'Phase 1 is designed so those can be added without a redesign, and Phase 1 does not depend on a prover being',
      'available. Midnight Passport was assessed and is not a buildable product dependency.',
      '',
      'The three planes are deliberately SEPARATE:',
      '1. Local authority and signed permits - present now.',
      '2. Midnight identity and selective disclosure - designed now, proven later.',
      '3. HyperCycle settlement and economics - later.',
      '',
      'NO LIVE EXTERNAL DEPENDENCY. Attestor does not require the HyperInsight API, TODA/IP or any hosted service to',
      'operate, so there is no credential path and no upstream outage risk.',
    ].join('\n'),
  },
  {
    label: 'What Attestor cannot prove today',
    content: [
      'These are the limits of the CURRENT build, stated so the agent does not overclaim. They are honest',
      'limits, not defects, and none of them is planned work hiding behind a date.',
      '',
      '- THERE IS NO LIVE HYPERCYCLE NODE ON THIS MACHINE. Node-side behaviour is implemented and tested against',
      '  a stand-in AIM node. The node-side path is plug-and-play by construction - the operator declares the',
      '  node once - but it has not been proven against a production node.',
      '- PHASE 1 DISCLOSURE IS NOT ZERO-KNOWLEDGE. Midnight proving is Phase 2 and is not available.',
      '- THE OUTBOUND CALL GUARD CHECKS THE LITERAL HOST ONLY. A public hostname that resolves to a private',
      '  address, or DNS rebinding, is not detected. A private or local node URL is allowed only when the',
      '  operator has declared it.',
      '- THE PERMIT LOCK IS IN-PROCESS. It is correct for one loopback service. A multi-process deployment',
      '  would need the lock to become a conditional database update.',
      '- NO INDEPENDENT PENETRATION TEST AND NO FORMAL STANDARDS-CONFORMANCE TEST exists for x402, AP2, Visa,',
      '  Mastercard, MCP payment extensions or the IETF drafts.',
      '- ATTESTOR DOES NOT COMPUTE THE CANONICAL HYPERCYCLE TILLING SCORE. Its counts corroborate; they never',
      '  replace the node own record.',
      '- THE WITNESS ROLE IS A DECLARATION, NOT PROOF OF NODE IDENTITY (see the evidence-model entry).',
    ].join('\n'),
  },
  {
    label: 'Operating Attestor',
    content: [
      'The service runs as a Windows scheduled task called "Attestor API", launched at logon by a hidden wscript',
      'host. It listens on 127.0.0.1:8850 and refuses to serve anything but loopback.',
      '',
      'Commands:',
      '  node backend/server.js              - run the API in the foreground (development only - the service',
      '                                         already runs as the scheduled task, and starting a second one',
      '                                         collides on port 8850)',
      '  node scripts/service-control.js status|stop|start|restart - the service lifecycle. Use this rather',
      '                                         than schtasks /End, which ends the task but ORPHANS the node',
      '                                         process and leaves the OLD code serving the port.',
      '  node scripts/install-service.js     - install or restart the scheduled task',
      '  node addon/mcp/setup.js             - register or refresh the MCP plugin entry',
      '  node addon/scripts/install-addon.js - install the add-on into Mosaic',
      '  node addon/vault/seed-vault.mjs     - seed this box',
      '  node scripts/reload-addon.mjs       - reload the add-on tab in Mosaic and prove the change landed',
      '',
      'TESTS (each suite uses its own scratch database and its own port, so none of them can touch production',
      'evidence):',
      '  npm run test:all                   - every suite below (411 checks at present: 159 integration and',
      '                                         security, 68 MCP end-to-end, 63 API hardening, 68 evidence class,',
      '                                         13 takeover guard, 14 route sweep, 12 node-URL, 14 spend-cap)',
      '  npm test                           - the integration and security suite alone',
      '  npm run test:mcp                   - the MCP end-to-end suite',
      '  npm run test:api-hardening         - the HTTP edge suite (SSRF, endpoint escape, licence agreement,',
      '                                         permit binding, malformed input, agent removal, audit actor',
      '                                         attribution)',
      '  npm run test:evidence-class        - the production vs testing classification suite',
      '  npm run test:nodeurl               - the node-URL surface',
      '  npm run test:spendcap              - the spend cap, including the concurrent-call case',
      '  npm run test:routes                - the route sweep',
      '',
      'CREDENTIALS. The API needs a bearer key for mutations; reads are open on loopback. The renderer has no',
      'filesystem access, so the operator pastes the key into the add-on, which keeps it in that add-on\'s own',
      'partitioned local storage. The key is never written into the add-on configuration, the manifest or the',
      'Mosaic plugin registration. Keys are stored in the service as SHA-256 hashes; the plaintext is shown once',
      'at issue and is not recoverable.',
      '',
      'THE RENDERER DEGRADES HONESTLY. With no key saved the add-on still shows live counts and panels and is',
      'read-only, rather than failing blank. Mutations fail loudly with a 401 or 403 rather than pretending to work.',
    ].join('\n'),
  },
];

// ---------------------------------------------------------------------------
// Direct file path - used only when Mosaic is NOT running.
// ---------------------------------------------------------------------------

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function findOrCreateBox() {
  const index = readJson(VAULT_INDEX, { boxes: [] });
  if (!Array.isArray(index.boxes)) index.boxes = [];
  const existing = index.boxes.find((b) => b.name && b.name.toLowerCase() === BOX_NAME.toLowerCase());
  if (existing) {
    // THE DESCRIPTION IS PART OF THE CONTENT, AND IT GOES STALE THE MOMENT
    // THE CONTENT CHANGES.
    //
    // The description is what the agent reads BEFORE deciding to open the
    // box, so a description that still describes the previous version of
    // the box is worse than no description at all - it tells the agent the
    // box is about something it no longer covers. A seeder that sets the
    // description only when it CREATES the box leaves the old text in
    // place forever, because re-seeding finds the box by name and takes
    // the "already exists" branch.
    if (existing.description !== BOX_DESCRIPTION) {
      existing.description = BOX_DESCRIPTION;
      existing.updatedAt = Date.now();
    }
    return { index, box: existing, created: false };
  }

  const now = Date.now();
  const box = {
    id: `box-${now}`,
    name: BOX_NAME,
    description: BOX_DESCRIPTION,
    sourceType: 'manual',
    createdAt: now,
    updatedAt: now,
  };
  index.boxes.push(box);
  return { index, box, created: true };
}

function writeBoxContent(box, entries) {
  fs.mkdirSync(VAULT_CONTENT_DIR, { recursive: true });
  const file = path.join(VAULT_CONTENT_DIR, `${box.id}.json`);
  const existing = readJson(file, null);
  const prior = existing && Array.isArray(existing.entries) ? existing.entries : [];
  const now = Date.now();

  // Upsert by label - appending unconditionally would duplicate the whole
  // box on every seed run.
  const merged = [];
  for (const e of entries) {
    const match = prior.find((p) => p.label === e.label);
    merged.push({
      id: match ? match.id : `entry-${now}-${merged.length}`,
      label: e.label,
      content: e.content,
      createdAt: match ? match.createdAt : now,
      updatedAt: now,
    });
  }

  // A LABEL THAT CHANGED OR WAS DROPPED LEAVES AN ORPHAN BEHIND.
  //
  // Upserting by label only ever ADDS or UPDATES. If a topic is renamed or
  // removed, the old entry stops matching anything and stays in the box
  // forever, so the box ends up holding two versions of the same thing and
  // the entry count no longer matches the topic list. The incoming set is
  // authoritative, so anything not in it is deleted.
  const incomingLabels = new Set(entries.map((e) => e.label));
  const orphans = prior.filter((p) => !incomingLabels.has(p.label));

  writeJson(file, { boxId: box.id, entries: merged });
  return { file, entries: merged, orphans };
}

function grantToAgents(box) {
  const agents = readJson(AGENTS_FILE, []);
  if (!Array.isArray(agents)) return [];
  // Only agents that already carry a boxAccess list are grant targets: an
  // agent with no list at all is not opted into the Vault, and guessing a
  // target here would silently widen an agent's reach.
  const targets = agents.filter((a) => a && a.isActive === true && Array.isArray(a.boxAccess) && a.boxAccess.length > 0);
  const changed = [];
  for (const a of targets) {
    if (!a.boxAccess.includes(box.id)) {
      a.boxAccess.push(box.id);
      changed.push(a.id);
    }
  }
  if (changed.length) writeJson(AGENTS_FILE, agents);
  return targets.map((a) => ({ id: a.id, name: a.name, added: changed.includes(a.id) }));
}

function seedDirect() {
  const { index, box, created } = findOrCreateBox();
  writeJson(VAULT_INDEX, index);
  const { file, entries } = writeBoxContent(box, ENTRIES);
  const grants = grantToAgents(box);
  return { box, created, file, entries, grants };
}

// ---------------------------------------------------------------------------
// Live path - drive the running renderer over CDP, through the preload bridge.
// ---------------------------------------------------------------------------

async function detectCdp() {
  try {
    const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`, { signal: AbortSignal.timeout(1500) });
    const targets = await res.json();
    return { ok: true, targets };
  } catch {
    return { ok: false, targets: [] };
  }
}

function cdpTargets() {
  const list = process.env.MOSAIC_CDP_TARGETS || 'mosaic-companion';
  return list.split(',').map((s) => s.trim()).filter(Boolean);
}

async function cdpCall(wsUrl, method, params) {
  const { WebSocket } = await import('node:worker_threads').then(() => ({ WebSocket: globalThis.WebSocket }));
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const id = Math.floor(Math.random() * 1e9);
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`CDP ${method} timed out`));
    }, 15000);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ id, method, params })));
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id !== id) return;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
      else resolve(msg.result);
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error(`CDP ${method}: socket error`));
    });
  });
}

async function cdpEval(wsUrl, expression) {
  const res = await cdpCall(wsUrl, 'Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || 'evaluation threw');
  }
  return res.result?.value;
}

async function seedLive(cdp) {
  // The whole seeding runs inside the renderer, where the preload bridge
  // lives. It returns a summary that names every box, entry and grant.
  const script = `(async () => {
    const ENTRIES = ${JSON.stringify(ENTRIES)};
    const BOX_NAME = ${JSON.stringify(BOX_NAME)};
    const BOX_DESCRIPTION = ${JSON.stringify(BOX_DESCRIPTION)};
    const api = window.electronAPI;
    if (!api || !api.vault) return { error: 'no vault bridge on this target' };

    const boxes = await api.vault.getBoxes();
    let box = (boxes || []).find(b => (b.name || '').toLowerCase() === BOX_NAME.toLowerCase());
    let created = false;
    if (!box) {
      // addBox resolves with a STATUS object, not the box, and it refuses a
      // duplicate name. So call it, then re-read the index and find the box
      // by name - that also covers the case where it already existed.
      const res = await api.vault.addBox({ name: BOX_NAME, description: BOX_DESCRIPTION, sourceType: 'manual' });
      const after = await api.vault.getBoxes();
      box = (after || []).find(b => (b.name || '').toLowerCase() === BOX_NAME.toLowerCase());
      if (!box) return { error: 'addBox did not create the box: ' + JSON.stringify(res) };
      created = true;
    }
    if (!box.id) return { error: 'box has no id' };

    // REFRESH THE DESCRIPTION ON AN EXISTING BOX.
    //
    // The description is what the agent reads before it decides to open the
    // box. A box whose content grew while its description still names the
    // old topics tells the agent the box is about something it no longer
    // covers. The app owns the description, so it is written through the
    // bridge, not by editing the index file.
    if (!created && (box.description || '') !== BOX_DESCRIPTION) {
      try {
        const upd = await api.vault.updateBox(box.id, { description: BOX_DESCRIPTION });
        box.description = BOX_DESCRIPTION;
        void upd;
      } catch (e) {
        // A bridge without updateBox is not a failure of the seed; the
        // entries still land. Say so rather than pretending it updated.
        console.warn('  note: the vault bridge has no updateBox, so the box description was not refreshed');
      }
    }

    const existing = await api.vault.getBoxContent(box.id);
    const prior = (existing && existing.entries) || [];
    const results = [];
    for (const e of ENTRIES) {
      const match = prior.find(p => p.label === e.label);
      if (match) {
        await api.vault.updateEntry(box.id, match.id, { label: e.label, content: e.content });
        results.push({ label: e.label, action: 'updated' });
      } else {
        await api.vault.addEntry(box.id, { label: e.label, content: e.content });
        results.push({ label: e.label, action: 'added' });
      }
    }

    // DELETE THE ORPHANS.
    //
    // Upserting by label never removes anything, so a renamed or dropped
    // topic leaves the previous entry in the box and the count drifts.
    // The incoming set is authoritative.
    const incomingLabels = new Set(ENTRIES.map(e => e.label));
    for (const p of prior) {
      if (incomingLabels.has(p.label)) continue;
      try {
        await api.vault.deleteEntry(box.id, p.id);
        results.push({ label: p.label, action: 'deleted' });
      } catch (e) {
        results.push({ label: p.label, action: 'delete-failed' });
      }
    }

    const after = await api.vault.getBoxContent(box.id);

    // Grant the box to the agents that already carry a boxAccess list and
    // are active. An agent with NO list at all has not opted into the Vault,
    // so guessing a target there would silently widen its reach. The grant
    // lives on the agent record - there is no per-box ACL to write instead.
    const ai = window.electronAPI.aiAgents;
    const grants = [];
    if (ai && typeof ai.get === 'function' && typeof ai.update === 'function') {
      const all = await ai.get();
      const list = Array.isArray(all) ? all : (all && Array.isArray(all.agents) ? all.agents : []);
      for (const a of list) {
        if (!a || a.isActive !== true) continue;
        if (!Array.isArray(a.boxAccess) || a.boxAccess.length === 0) continue;
        if (a.boxAccess.includes(box.id)) { grants.push({ id: a.id, added: false }); continue; }
        const res = await ai.update(a.id, { boxAccess: [...a.boxAccess, box.id] });
        grants.push({ id: a.id, added: !(res && res.success === false) });
      }
    }

    return {
      created,
      box: { id: box.id, name: box.name },
      entries: results,
      entryCount: (after && after.entries) ? after.entries.length : 0,
      state: after && after.state,
      grants
    };
  })()`;

  for (const t of cdp.targets) {
    const url = t.url || '';
    const wanted = cdpTargets();
    // The renderer target is the packaged app's index.html. Match on the
    // app folder so a file:// URL still resolves, and never target a
    // non-page target.
    if (t.type !== 'page') continue;
    if (!wanted.some((w) => url.includes(w))) continue;
    const value = await cdpEval(t.webSocketDebuggerUrl, script);
    if (value && !value.error) return value;
    if (value && value.error) console.error(`  target ${url}: ${value.error}`);
  }
  throw new Error('no Mosaic renderer target accepted the seeding script');
}

// ---------------------------------------------------------------------------
// Verification - reads only, never changes anything.
// ---------------------------------------------------------------------------

async function verify() {
  const results = [];
  const index = readJson(VAULT_INDEX, { boxes: [] });
  const box = (index.boxes || []).find((b) => (b.name || '').toLowerCase() === BOX_NAME.toLowerCase());
  results.push({
    check: 'box exists in the vault index',
    verdict: box ? 'PASS' : 'FAIL',
    detail: box ? `${box.name} (${box.id})` : 'no box named Attestor',
  });
  if (!box) return { results, box: null };

  const file = path.join(VAULT_CONTENT_DIR, `${box.id}.json`);
  const content = readJson(file, null);
  const entries = content && Array.isArray(content.entries) ? content.entries : [];
  results.push({
    check: 'box content file parses and holds entries',
    verdict: entries.length ? 'PASS' : 'FAIL',
    detail: `${entries.length} entries in ${path.basename(file)}`,
  });

  const labels = entries.map((e) => e.label);
  const missing = ENTRIES.map((e) => e.label).filter((l) => !labels.includes(l));
  results.push({
    check: 'every expected topic is present',
    verdict: missing.length ? 'FAIL' : 'PASS',
    detail: missing.length ? `missing: ${missing.join(', ')}` : `${labels.length} topics seeded`,
  });

  // The security-relevant check: nothing secret in the box.
  const blob = JSON.stringify(entries);
  const leaks = [];
  if (/\batt_[0-9a-f]{16,}/i.test(blob)) leaks.push('an API key');
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(blob)) leaks.push('a private key');
  // A card number is 13-19 digits, optionally grouped in 4s by spaces or
  // hyphens. Grouped-only, so a bare epoch-ms timestamp or a price does
  // not trip the check.
  const cardish = blob.match(/\b\d{4}(?:[ -]\d{4}){3,4}\b/g) || [];
  if (cardish.length) leaks.push(`a card-like number (${cardish[0]})`);
  // A bare run of 13+ digits is only a problem when it is not a known
  // non-secret shape: an epoch-ms timestamp is 13 digits, so check Luhn-free
  // heuristics instead of a blanket digit count.
  const longBare = (blob.match(/\b\d{13,19}\b/g) || []).filter((d) => {
    // epoch-ms timestamps and box ids are legitimate
    if (d.startsWith('179') || d.startsWith('178')) return false;
    return true;
  });
  if (longBare.length) leaks.push(`a long bare number (${longBare[0]})`);
  results.push({
    check: 'the box carries no credential or sensitive record',
    verdict: leaks.length ? 'LEAK' : 'PASS',
    detail: leaks.length ? `contains ${leaks.join(', ')}` : 'policy material and pointers only',
  });

  const agents = readJson(AGENTS_FILE, []);
  const granted = (Array.isArray(agents) ? agents : []).filter(
    (a) => a && Array.isArray(a.boxAccess) && a.boxAccess.includes(box.id),
  );
  results.push({
    check: 'at least one agent can read the box',
    verdict: granted.length ? 'PASS' : 'WARN',
    detail: granted.length ? granted.map((a) => a.name || a.id).join(', ') : 'no agent carries the grant',
  });

  return { results, box, granted };
}

// ---------------------------------------------------------------------------

async function main() {
  const verifyOnly = process.argv.includes('--verify');
  const forceOffline = process.argv.includes('--offline');

  if (!verifyOnly) {
    const cdp = await detectCdp();
    if (cdp.ok && !forceOffline) {
      console.log(`Mosaic is running with a CDP port on ${CDP_PORT} - writing through the app.`);
      const live = await seedLive(cdp);
      if (!live || live.error) {
        console.error(`  live seeding failed: ${live && live.error ? live.error : 'unknown error'}`);
        process.exitCode = 1;
        return;
      }
      console.log(`Box            : ${live.box.name} (${live.box.id})${live.created ? ' [created]' : ' [existing]'}`);
      console.log(`Entries       : ${live.entryCount} (state: ${live.state})`);
      for (const e of live.entries) console.log(`  - ${e.label} [${e.action}]`);
    } else {
      console.log('Mosaic is not running - writing the vault files directly, in Mosaic\'s own shapes.');
      const seeded = seedDirect();
      console.log(`Box            : ${seeded.box.name} (${seeded.box.id})${seeded.created ? ' [created]' : ' [existing, filled]'}`);
      console.log(`Content file   : ${seeded.file}`);
      console.log(`Entries written: ${seeded.entries.length}`);
      for (const e of seeded.entries) console.log(`  - ${e.label}`);
      console.log(
        `Granted to     : ${seeded.grants.length ? seeded.grants.map((a) => `${a.id} (${a.name})`).join(', ') : 'none - no active agent carries a boxAccess list'}`,
      );
    }
  }

  const v = await verify();
  console.log('');
  console.log(`Verification of box "${v.box ? v.box.name : BOX_NAME}":`);
  for (const r of v.results) console.log(`  [${r.verdict}] ${r.check} - ${r.detail}`);
  const bad = v.results.filter((r) => r.verdict === 'FAIL' || r.verdict === 'LEAK');
  console.log('');
  if (bad.length) {
    console.error(`FAILED: ${bad.length} check(s) did not pass.`);
    process.exitCode = 1;
  } else {
    console.log('All vault checks passed.');
  }
}

main().catch((err) => {
  console.error(`[attestor-vault] ${err && err.message ? err.message : err}`);
  process.exitCode = 1;
});
