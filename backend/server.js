/**
 * Attestor API server.
 *
 * ONE SURFACE, LOOPBACK ONLY. The Mosaic add-on renderer and the MCP server
 * both talk to this. Reads are open on loopback; every mutation requires a
 * bearer key, because the moment this port is bound to a non-loopback
 * address, an open mutation route would let anyone forge an attestation.
 *
 * THE RULES THIS FILE ENFORCES
 *
 *   1. The MCP server calls THIS API and never opens the database. The
 *      permission gate, the validation and the audit trail live here, so a
 *      tool that read SQLite directly would bypass all three and hand back
 *      data this API would have refused.
 *
 *   2. ATTESTOR NEVER MOVES MONEY. There is no route that pays a node,
 *      signs a transaction, transfers funds or settles an outcome. The only
 *      payment-shaped behaviour is SURFACING a `402 Payment Required` as a
 *      price observation. A relayed call that gets a 402 returns the cost
 *      estimate and stops.
 *
 *   3. Every mutation writes an audit entry into the hash-linked chain. A
 *      mutation that does not log is a bug, not a silent success.
 */
// The log tee is imported FIRST so it is in place before anything else in
// the process can print. The service runs with no console, so without this
// a startup failure would leave no trace anywhere.
import './lib/log.js';

import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  db, ROOT, loadIdentity, nowIso, newId, sha256, canonicalJson,
  audit, verifyChain, counts,
  createAgent, getAgent, listAgents, deleteAgent, setAgentStatus,
  getDeployment, setDeployment, DEPLOYMENT_MODES,
  createPermit, getPermit, listPermits, revokePermit, checkPermit, addSpend,
  createOutcome, getOutcome, listOutcomes, verifyAttestation,
  declarePrice, listPriceDeclarations, latestDeclaredPrice, reconcilePrice,
  touchRetention, retentionSummary, retentionDetail,
  issueApiKey, verifyApiKey, revokeApiKey, listApiKeys, registerApiKey,
  findApiKeyByHash, checkpoint, DATA_DIR, withActor,
  listAudit, listEvidenceClasses, setEvidenceClass, evidenceClassCounts,
  evidenceClassForSubject, resolveCredentialSubjectId,
  EVIDENCE_CLASSES, EVIDENCE_SUBJECT_TYPES,
} from './lib/db.js';
import { getProver, listProvers, DISCLOSABLE_FIELDS } from './lib/prover.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.ATTESTOR_PORT || 8850);
const ADDON_ID = 'attestor';
const ADDON_ORIGIN = `mosaic-addon://${ADDON_ID}`;
const VERSION = '0.1.0';

const ALLOWED_ORIGINS = new Set([
  ADDON_ORIGIN,
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
].concat(
  String(process.env.ATTESTOR_CORS_ORIGIN || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),
));

const identity = loadIdentity();

// ---------------------------------------------------------------------------
// API key
// ---------------------------------------------------------------------------

/**
 * THE BOOTSTRAP KEY.
 *
 * One key exists before anything else: the bootstrap key in data/api-key.json.
 * It is registered into the key store on first start, so from then on there
 * is ONE authority for keys - the database - and the file is only the
 * bootstrap credential that seeds it.
 *
 * If the bootstrap file is deleted but the store still holds the key, the
 * service keeps working: the file is a convenience, the store is the truth.
 */
const KEY_FILE = path.join(DATA_DIR, 'api-key.json');

function ensureKey() {
  if (fs.existsSync(KEY_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
      if (parsed && typeof parsed.key === 'string' && parsed.key.startsWith('att_')) {
        return parsed.key;
      }
    } catch {
      // fall through and reissue
    }
  }
  const key = `att_${crypto.randomBytes(24).toString('hex')}`;
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  fs.writeFileSync(
    KEY_FILE,
    `${JSON.stringify({ key, prefix: key.slice(0, 12), createdAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8',
  );
  try { fs.chmodSync(KEY_FILE, 0o600); } catch { /* Windows ACL governs */ }
  return key;
}

const BOOTSTRAP_KEY = process.env.ATTESTOR_API_KEY || ensureKey();

// Register the bootstrap key into the store so every credential is checked
// against the same table. A key already present is not re-issued.
//
// THE LOOKUP MUST IGNORE REVOCATION. If it used verifyApiKey, a bootstrap
// key that had been REVOKED would look absent, and the service would
// silently register it again as a fresh, active credential on the next
// start - so revoking the master key would be undone by a restart. That is
// the one key an operator is most likely to revoke (it is the seed of
// trust and it sits in a file on disk), so it must stay revoked.
if (!findApiKeyByHash(BOOTSTRAP_KEY)) {
  registerApiKey('bootstrap', BOOTSTRAP_KEY);
}

/**
 * Authenticate a request.
 *
 * The presented secret is checked against the key store by hash. The
 * bootstrap key is accepted as well, so a fresh install works before
 * anything has been issued.
 */
function requireKey(req, res, next) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) {
    return res.status(401).json({
      error: 'This operation requires an API key. Send "Authorization: Bearer <key>".',
      code: 'NO_CREDENTIAL',
    });
  }
  const record = verifyApiKey(token);
  if (!record) {
    return res.status(403).json({ error: 'Invalid or revoked API key.', code: 'BAD_CREDENTIAL' });
  }
  req.attestorKey = record;
  // ATTRIBUTE THE MUTATION.
  //
  // The key label is the verified identity of whoever is making this
  // change, so every audit entry written from here on records it. Without
  // this, the chain could say what changed but not who changed it, and an
  // unexplained change would be unanswerable.
  //
  // The X-Agent-Id header is a CLIENT CLAIM, so it is recorded separately
  // and named for what it is. It never becomes the actor, because a header
  // is not a credential.
  const callerAgentId = req.get('x-agent-id') || null;
  return withActor(`key:${record.label}`, callerAgentId, () => next());
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

/**
 * The origin guard.
 *
 * It runs FIRST on every path, including 404s. A foreign origin gets a 403
 * with NO Access-Control-Allow-Origin header at all - not merely a missing
 * header, which the browser would still refuse but a naive check would read
 * as "probably fine".
 *
 * The allowed origin is echoed from the request rather than hardcoded, so a
 * same-origin request is answered with the origin it actually sent.
 */
function corsGuard(req, res, next) {
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return res.status(403).json({
      error: 'Origin not allowed',
      code: 'ORIGIN_NOT_ALLOWED',
      origin,
    });
  }
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Agent-Id,X-Request-Id,X-Session-Id');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  return next();
}
app.use(corsGuard);

const wrap = (fn) => (req, res) => {
  Promise.resolve(fn(req, res)).catch((err) => {
    if (!res.headersSent) {
      res.status(err.status || 500).json({
        error: err.message || 'Internal error',
        code: err.code || 'INTERNAL',
      });
    }
  });
};

function bad(message, code = 'BAD_REQUEST', status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function num(value, field, { min = null, max = null, integer = false } = {}) {
  // A NUMBER IS A NUMBER, NOT A STRING THAT HAPPENS TO PARSE.
  //
  // Number('') is 0, Number(null) is 0 and Number(true) is 1, so an empty
  // field silently became a zero - and a zero spend cap means UNLIMITED.
  // A caller that sent a blank cap field got an unbounded permit. The
  // value is now checked before it is converted.
  if (typeof value === 'boolean') throw bad(`${field} must be a number.`);
  if (value === null || value === undefined) throw bad(`${field} is required.`);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') throw bad(`${field} must be a number.`);
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(trimmed)) {
      throw bad(`${field} must be a number.`);
    }
  }
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw bad(`${field} must be a number.`);
  }
  const n = Number(value);
  if (!Number.isFinite(n)) throw bad(`${field} must be a number.`);
  if (integer && !Number.isInteger(n)) throw bad(`${field} must be an integer.`);
  if (min !== null && n < min) throw bad(`${field} must be >= ${min}.`);
  if (max !== null && n > max) throw bad(`${field} must be <= ${max}.`);
  return n;
}

/**
 * A number read from a QUERY STRING.
 *
 * A query parameter that is absent, or present but empty, means "not
 * supplied" - an empty `?aimSlot=` is a blank box, not the number zero.
 * A value that IS supplied has to be a real number, so `?limit=abc` is a
 * client error rather than a silent default.
 */
function qnum(query, field, fallback, opts = {}) {
  const raw = query?.[field];
  if (raw === undefined || raw === null || raw === '') return fallback;
  return num(raw, field, opts);
}

function str(value, field, { max = 500 } = {}) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw bad(`${field} is required.`);
  }
  if (value.length > max) throw bad(`${field} must be at most ${max} characters.`);
  return value.trim();
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

app.get('/api/health', wrap(async (req, res) => {
  const chain = verifyChain();
  res.json({
    service: 'attestor',
    version: VERSION,
    port: PORT,
    signer: identity.publicKeyB64.slice(0, 16),
    chain: { ok: chain.ok, entries: chain.entries, brokenAt: chain.brokenAt ?? null },
    counts: counts(),
    moneyMoved: false,
  });
}));

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

app.post('/api/keys', requireKey, wrap(async (req, res) => {
  const label = str(req.body?.label ?? 'issued', 'label', { max: 80 });
  const issued = issueApiKey(label);
  // The plaintext secret is returned exactly once, to this caller.
  res.status(201).json(issued);
}));

app.get('/api/keys', requireKey, wrap(async (req, res) => {
  res.json({ keys: listApiKeys() });
}));

app.post('/api/keys/:id/revoke', requireKey, wrap(async (req, res) => {
  const revoked = revokeApiKey(req.params.id);
  if (!revoked) throw bad('No such key.', 'NOT_FOUND', 404);
  res.json(revoked);
}));

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

app.post('/api/agents', requireKey, wrap(async (req, res) => {
  const name = str(req.body?.name, 'name', { max: 120 });
  const kind = req.body?.kind ?? 'local';
  if (!['local', 'remote', 'service'].includes(kind)) {
    throw bad("kind must be one of: local, remote, service.");
  }
  const publicKey = req.body?.publicKey ?? null;
  if (publicKey !== null && typeof publicKey !== 'string') {
    throw bad('publicKey must be a base64 string.');
  }
  res.status(201).json(createAgent({ name, kind, publicKey }));
}));

app.delete('/api/agents/:id', requireKey, wrap(async (req, res) => {
  // Removal is explicit and leaf-only: an agent that anything references
  // is refused, so no evidence is ever orphaned by a cascade.
  const result = deleteAgent(req.params.id);
  if (!result.removed) {
    if (result.reason === 'not_found') throw bad('No such agent.', 'NOT_FOUND', 404);
    throw bad(
      `Agent ${req.params.id} has ${result.permitCount} permit(s) and ${result.outcomeCount} outcome(s). Evidence is never deleted: revoke its permits instead.`,
      'AGENT_HAS_EVIDENCE',
      409,
    );
  }
  res.json({ removed: true, agent: result.agent });
}));

app.post('/api/agents/:id/status', requireKey, wrap(async (req, res) => {
  // Retiring an agent is explicit and audited. An agent that holds
  // evidence can never be DELETED, so suspension is how it is put down:
  // every record stays, and the agent authorises nothing while suspended.
  const status = req.body?.status;
  if (status !== 'active' && status !== 'suspended') {
    throw bad('status must be "active" or "suspended".', 'BAD_STATUS', 400);
  }
  const agent = setAgentStatus(req.params.id, status);
  if (!agent) throw bad('No such agent.', 'NOT_FOUND', 404);
  res.json({
    agent,
    status: agent.status,
    effect:
      status === 'suspended'
        ? 'The agent is suspended. It authorises nothing: its permits no longer permit.'
        : 'The agent is active again.',
    note: 'Suspending an agent does not delete anything. Permits and outcomes are untouched.',
  });
}));

app.get('/api/agents', wrap(async (req, res) => {
  // The class filter is a FILTER, not a switch: a blank box means "not
  // filtering", and an unrecognised class is a 400 rather than a silently
  // empty list. It is applied in SQL before the limit, so the rows
  // returned are the rows that actually match.
  const requested = req.query.class === undefined || req.query.class === '' ? null : String(req.query.class);
  if (requested !== null && !EVIDENCE_CLASS_VALUES.includes(requested)) {
    throw bad('class must be one of: production, testing, unclassified.');
  }
  res.json({ agents: listAgents({ evidenceClass: requested }) });
}));

app.get('/api/agents/:id', wrap(async (req, res) => {
  const agent = getAgent(req.params.id);
  if (!agent) throw bad('No such agent.', 'NOT_FOUND', 404);
  res.json(agent);
}));

// ---------------------------------------------------------------------------
// Evidence classes
//
// SEPARATING TEST ACTIVITY FROM REAL OPERATOR ACTIVITY.
//
// The database holds both. A probe, a harness and a verifier leave records
// that look exactly like an operator's records, and a console that shows
// them together cannot be read: every entry looks unexplained.
//
// The class is an explicit DECLARATION by the operator, not something
// inferred from a credential's name. "mcp-integration" does not mean
// "test" - an operator may well drive a production workflow through the
// MCP integration, and a test harness may well hold the bootstrap key.
// So the operator says which is which, and the answer is stored with the
// reason, the credential that made the declaration, and the time.
//
// NOTHING HERE REWRITES HISTORY. The chain's rows are untouched; the class
// of an entry is derived at read time from the credential that made it.
// Every change to a declaration is itself an audited entry, so the
// classification is evidence rather than an annotation.
// ---------------------------------------------------------------------------

/**
 * The class vocabulary, shared by every list that accepts a class filter.
 *
 * The audit list, the agents list, the permits list and the outcomes list
 * all answer `?class=`, and they must answer it the same way - otherwise
 * the console shows two different meanings for one control.
 */
const EVIDENCE_CLASS_VALUES = ['production', 'testing', 'unclassified'];

/**
 * The class vocabulary, checked before it reaches storage.
 *
 * A class is either production or testing, or the explicit absence of a
 * declaration - which is named 'unclassified' rather than left blank, so
 * the console can say "nobody has classified this" instead of inventing a
 * fourth category.
 */
function evidenceClassInput(value) {
  const cls = str(value, 'class', { max: 20 });
  if (![...EVIDENCE_CLASSES, 'unclassified'].includes(cls)) {
    throw bad(`class must be one of: ${EVIDENCE_CLASSES.join(', ')}, or unclassified.`);
  }
  return cls;
}

function evidenceSubjectInput(value) {
  const subjectType = str(value, 'subjectType', { max: 20 });
  if (!EVIDENCE_SUBJECT_TYPES.includes(subjectType)) {
    throw bad(`subjectType must be one of: ${EVIDENCE_SUBJECT_TYPES.join(', ')}.`);
  }
  return subjectType;
}

/**
 * Resolve what the caller MEANT by a subject reference, to its stable id.
 *
 * A credential may be named by its id or by its label; an agent is named by
 * its id either way. The stored declaration is always against the id, so a
 * label that is taken again cannot reclassify the old credential's
 * evidence.
 */
function resolveSubjectId(subjectType, reference) {
  if (subjectType === 'agent') {
    const agent = getAgent(reference);
    if (!agent) throw bad(`No such agent: ${reference}.`, 'NOT_FOUND', 404);
    return agent.id;
  }
  let resolved = null;
  try {
    resolved = resolveCredentialSubjectId(reference);
  } catch (err) {
    if (err && err.code === 'AMBIGUOUS_SUBJECT') {
      throw bad(err.message, 'AMBIGUOUS_SUBJECT', 409);
    }
    throw err;
  }
  if (!resolved) throw bad(`No such credential: ${reference}.`, 'NOT_FOUND', 404);
  return resolved;
}

app.get('/api/evidence/classes', wrap(async (req, res) => {
  // Every declaration on record, with the class it gives a subject.
  //
  // The counts are over the WHOLE chain, not over the page the caller
  // loaded. A console that divides the entries it happens to have loaded
  // by the total reports a share of a slice as if it were a share of the
  // population, so the denominator comes from the service.
  res.json({ classes: listEvidenceClasses(), counts: evidenceClassCounts() });
}));

app.post('/api/evidence/classes', requireKey, wrap(async (req, res) => {
  const subjectType = evidenceSubjectInput(req.body?.subjectType);
  const subjectRef = str(req.body?.subjectId, 'subjectId', { max: 120 });
  const cls = evidenceClassInput(req.body?.class);
  const note = req.body?.note === undefined || req.body?.note === null
    ? null
    : str(req.body.note, 'note', { max: 500 });
  // The subject is resolved to its STABLE id before anything is written.
  //
  // An operator says "the mcp-integration credential"; the declaration is
  // stored against the key's id. A label that several live credentials
  // share is AMBIGUOUS and is refused with a 409 rather than resolved to
  // whichever one happened to be found first - guessing here would
  // classify the wrong credential's evidence.
  const subjectId = resolveSubjectId(subjectType, subjectRef);
  res.status(201).json(setEvidenceClass({ subjectType, subjectId, class: cls, note }));
}));

/**
 * Withdraw a declaration.
 *
 * "Unclassified" is a real answer, not the absence of one: an operator may
 * have classified a credential and then changed their mind, and the fact
 * that they withdrew it is worth keeping. The withdrawal is audited, and
 * the subject returns to the default.
 */
app.delete('/api/evidence/classes/:subjectType/:subjectId', requireKey, wrap(async (req, res) => {
  const subjectType = evidenceSubjectInput(req.params.subjectType);
  const subjectRef = str(req.params.subjectId, 'subjectId', { max: 120 });
  const subjectId = resolveSubjectId(subjectType, subjectRef);
  const existing = evidenceClassForSubject(subjectType, subjectId);
  if (!existing) {
    throw bad(`No declaration for ${subjectType} ${subjectId}.`, 'NOT_FOUND', 404);
  }
  res.json(setEvidenceClass({ subjectType, subjectId, class: 'unclassified', note: null }));
}));

// ---------------------------------------------------------------------------
// Deployment role
// ---------------------------------------------------------------------------

/*
 * WHICH SIDE IS THIS INSTANCE ON?
 *
 * The same service is the buyer-side client (it calls a node and records
 * what came back) and the node-side witness (it IS the operator's instance,
 * signing what it executed). Nothing about the code differs - what differs
 * is whose key signs and whose observations are recorded.
 *
 * Making the role explicit matters because the two produce DIFFERENT
 * EVIDENCE, and a recipient has to know which they hold. A buyer-side
 * receipt says "this buyer observed this node return this". A node-side
 * receipt says "this operator's own instance executed this". The first is
 * a third party's testimony about the node; the second is the node
 * testifying about itself.
 *
 * The role is the witness's OWN declaration. A verifier can check the
 * signature and read the declared role; it cannot independently prove the
 * witness really is the node. The API says so rather than letting the
 * word "attestation" imply more than it means.
 */

/*
 * IS THE DECLARED NODE LIVE?
 *
 * The node-side witness is only useful when the node it witnesses is
 * running. A node-side instance pointed at a node that is not up is not
 * broken - the node may simply not have started yet - but the operator has
 * to be able to SEE that, because a witness aimed at a dead node produces
 * no evidence.
 *
 * This is what makes the node-side mode plug-and-play: declare the node
 * once, and the panel reports whether that node is live and what it says
 * about itself. Nothing has to be rebuilt, redeployed or reconfigured when
 * the node comes up - the same installation simply starts producing
 * evidence.
 *
 * The probe is a GET on the node's own /info. It is a reachability check
 * and nothing more: it never calls an AIM slot, never prices anything and
 * never moves money.
 */
/*
 * THE NODE PROBE IS CACHED.
 *
 * The panel polls the deployment state, and every poll in node mode would
 * otherwise be a fresh GET /info on the node. A node that is DOWN takes the
 * full timeout to say so, so an uncached probe would queue up requests
 * against a node that is already struggling. The cache keeps the panel
 * responsive and keeps the pressure off the node.
 *
 * The TTL is short on purpose: an operator watching the panel wants to see
 * the node come up promptly, and 10 seconds is a good compromise between
 * that and not hammering a node.
 */
const NODE_PROBE_TTL_MS = 10_000;
const nodeProbeCache = new Map();

/*
 * WHAT COUNTS AS A NODE URL?
 *
 * The declared node URL is the one place operator input is turned into an
 * outbound request, so it is validated rather than assumed. It has to be a
 * full http or https URL: file:, data: and friends are refused outright,
 * because this service fetches a node over the network and nothing else.
 * A URL carrying credentials is refused too - credentials in a URL end up in
 * logs, and a node does not need them.
 */
function validateNodeUrl(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw bad('nodeUrl must be a string.');
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 2048) throw bad('nodeUrl is too long to be a URL.');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw bad('nodeUrl must be a full URL, for example http://127.0.0.1:9656.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw bad(`nodeUrl must be an http or https URL. "${parsed.protocol}" is not something this service will fetch.`);
  }
  if (parsed.username || parsed.password) {
    throw bad('nodeUrl must not carry a username or password.');
  }
  if (parsed.search || parsed.hash) {
    throw bad('nodeUrl must be a plain base URL with no query string or fragment.');
  }
  return trimmed.replace(/\/+$/, '');
}

/*
 * THE ENDPOINT MAY NOT LEAVE THE SLOT PATH.
 *
 * The call is made to <nodeUrl>/aim/<slot><endpoint>. If an endpoint can
 * contain '..', then '/aim/1/../../info' is normalised by the HTTP client
 * straight to '/info' - so a permit granted for one endpoint could read
 * any other path on the node. The endpoint is therefore a plain path
 * under the slot: no traversal, no query, no fragment, no percent
 * encoding (which is where encoded traversal hides).
 */
function validateEndpoint(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw bad('endpoint is required.');
  }
  const value = raw.trim();
  if (value.length > 200) throw bad('endpoint must be at most 200 characters.');
  if (!value.startsWith('/')) throw bad('endpoint must start with "/".');
  if (value.includes('//')) throw bad('endpoint must not contain "//".');
  if (value.includes('..')) throw bad('endpoint must not contain "..".');
  if (value.includes('%')) throw bad('endpoint must not be percent-encoded.');
  if (value.includes('?')) throw bad('endpoint must not contain a query string.');
  if (value.includes('#')) throw bad('endpoint must not contain a fragment.');
  if (value.includes('\\')) throw bad('endpoint must not contain a backslash.');
  return value;
}

/*
 * WHICH HOSTS MAY THIS SERVICE BE TOLD TO CALL?
 *
 * The node URL of a CALL is chosen by the caller, and the caller may be an
 * agent holding the MCP key. Without a rule, Attestor becomes a request
 * proxy for the operator's own network: a cloud metadata endpoint, a
 * database admin page, a service on the LAN.
 *
 * The rule is deliberately simple and does no DNS:
 *
 *   - a PUBLIC host may be called by anyone. Calling a node on the
 *     internet is the whole point of buyer mode.
 *   - a PRIVATE, LOOPBACK, LINK-LOCAL or CGNAT host may be called ONLY if
 *     the operator has declared exactly that node URL. The operator can
 *     approve a node on their own machine; a caller cannot invent one.
 *
 * The check is on the LITERAL host, so a public hostname that resolves to
 * a private address is NOT caught. That is a real limit and is stated
 * rather than hidden.
 */
function isPrivateHost(host) {
  const h = String(host || '').toLowerCase();
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')) return true;
  const bare = h.startsWith('[') ? h.slice(1, h.indexOf(']') > 0 ? h.indexOf(']') : undefined) : h;
  if (bare === '::1' || bare === '::') return true;
  const m = bare.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false; // a hostname: treated as public
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 127) return true;                       // loopback
  if (a === 10) return true;                        // private
  if (a === 192 && b === 168) return true;           // private
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 169 && b === 254) return true;           // link-local (cloud metadata)
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 0) return true;                         // "this network"
  return false;
}

function assertNodeAllowed(rawNodeUrl, declaredNodeUrl) {
  const url = validateNodeUrl(rawNodeUrl);
  if (!url) return null;
  if (!isPrivateHost(new URL(url).hostname)) return url;
  let declared = null;
  try { declared = validateNodeUrl(declaredNodeUrl); } catch { declared = null; }
  if (declared && declared === url) return url;
  throw bad(
    `This instance will not call ${url}: that is a private or local address the operator has not declared. Declare it as the node URL first, or call a node on the public internet.`,
    'NODE_NOT_DECLARED',
  );
}

/*
 * ONLY THE NODE'S IDENTITY IS PASSED ON.
 *
 * The probe fetches whatever the operator declared, so the response body
 * cannot be handed back verbatim: that would turn an open report endpoint
 * into a way of reading whatever service an operator pointed at. Only the
 * fields that identify a node are kept, each capped in length, so the
 * report says what the node is without carrying its whole response.
 */
const NODE_INFO_FIELDS = [
  'licence', 'name', 'version', 'node', 'nodeId', 'slot', 'aimSlot', 'status', 'id', 'operator',
];

function pickNodeInfo(parsed) {
  if (parsed === null || parsed === undefined) return null;
  if (typeof parsed === 'string') return { raw: parsed.slice(0, 200) };
  if (typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const out = {};
  for (const field of NODE_INFO_FIELDS) {
    const value = parsed[field];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') out[field] = value.slice(0, 200);
    else if (typeof value === 'number' || typeof value === 'boolean') out[field] = value;
  }
  return Object.keys(out).length ? out : null;
}

/*
 * A NODE THAT NEVER STOPS TALKING CANNOT FILL THE MEMORY.
 *
 * The probe reads the response body itself rather than asking fetch to
 * buffer all of it, and stops at a fixed limit. A misconfigured or hostile
 * endpoint that streams forever is cut off instead of growing the heap.
 */
const NODE_INFO_MAX_BYTES = 64 * 1024;

async function readBounded(res, limit = NODE_INFO_MAX_BYTES) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.length;
      if (total > limit) {
        chunks.push(value.slice(0, Math.max(0, limit - (total - value.length))));
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
  } catch {
    /* the stream broke; use whatever arrived */
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

async function probeNode(nodeUrl) {
  let base = '';
  try {
    base = validateNodeUrl(nodeUrl) || '';
  } catch (err) {
    return {
      configured: true,
      reachable: false,
      status: 0,
      error: err.message,
      note: 'The declared node URL is not a URL this service will fetch, so the node cannot be probed. Re-declare it as a full http or https URL.',
    };
  }
  if (!base) {
    return {
      configured: false,
      reachable: false,
      note: 'No node URL is declared, so this instance cannot report whether its node is live.',
    };
  }

  const cached = nodeProbeCache.get(base);
  if (cached && Date.now() - cached.at < NODE_PROBE_TTL_MS) {
    return { ...cached.value, cached: true };
  }

  const started = Date.now();
  let value;
  try {
    const res = await fetch(`${base}/info`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    const text = await readBounded(res);
    let info = null;
    try { info = pickNodeInfo(text ? JSON.parse(text) : null); } catch { info = { raw: text.slice(0, 200) }; }
    value = {
      configured: true,
      reachable: res.ok,
      status: res.status,
      latencyMs: Date.now() - started,
      info,
      note: res.ok
        ? 'The declared node answered /info.'
        : `The declared node answered /info with HTTP ${res.status}.`,
    };
  } catch (err) {
    value = {
      configured: true,
      reachable: false,
      status: 0,
      latencyMs: Date.now() - started,
      error: err.message,
      note: 'The declared node did not answer. It may not be running yet - this instance is still correctly configured and will work once it is.',
    };
  }
  nodeProbeCache.set(base, { at: Date.now(), value });
  return value;
}

/*
 * IS THE NODE-SIDE WITNESS READY TO PRODUCE EVIDENCE?
 *
 * Readiness is a report, not a gate. A node that is not up yet is not a
 * misconfiguration - the operator declares the node once, and the same
 * installation works the moment the node starts. Nothing is rebuilt,
 * redeployed or re-declared at that point.
 */
/*
 * DOES THE NODE THAT ANSWERED MATCH THE NODE THIS WITNESS DECLARES?
 *
 * A witness says which node it witnesses. If the node at the declared URL
 * reports a different licence, then something else answered, and calling
 * that "ready" would be a lie the operator cannot see. The comparison is
 * reported rather than enforced, because a node may simply not publish a
 * licence - in that case there is nothing to compare and no mismatch.
 */
function licenceAgreement(deployment, node) {
  const declared = deployment?.nodeLicence ? String(deployment.nodeLicence) : null;
  const observed = node?.info?.licence ? String(node.info.licence) : null;
  if (!declared || !observed) return null;
  return declared === observed;
}

function deploymentReadiness(deployment, node, licenceMatches = null) {
  if (deployment.mode !== 'node') return [];
  const notes = [
    deployment.nodeLicence
      ? 'The node licence this instance witnesses is declared.'
      : 'MISSING: declare the node licence this instance witnesses.',
    deployment.nodeUrl
      ? 'The node URL is declared, so calls default to it and cannot be aimed at another node.'
      : 'NOT DECLARED: calls must name their own node URL, and nothing stops this witness signing about a different node.',
    node.reachable
      ? 'The declared node is live and answered /info.'
      : 'The declared node did not answer. The configuration is still correct - it will produce evidence once the node is up.',
  ];
  if (licenceMatches === false) {
    notes.push(
      `MISMATCH: the node that answered reports licence "${node?.info?.licence}", but this instance declares it witnesses "${deployment.nodeLicence}". That is a different node, so this witness must not sign a receipt about it.`,
    );
  }
  return notes;
}

function deploymentReport(deployment, node, extra = {}) {
  const isNode = deployment.mode === 'node';
  const licenceMatches = licenceAgreement(deployment, node);
  return {
    ...deployment,
    ...extra,
    modes: DEPLOYMENT_MODES,
    node,
    licenceMatches,
    meaning: isNode
      ? 'This instance is the node operator\'s own witness. Its receipts are the node\'s evidence of what it executed.'
      : 'This instance observes a node it calls. Its receipts are the buyer\'s evidence of what the node returned.',
    caveat: 'The role is the instance\'s own declaration. It is signed into every receipt, so it cannot be changed after the fact, but a verifier cannot independently prove the witness really is the node.',
    ready: isNode ? !!(deployment.nodeLicence && node.reachable && licenceMatches !== false) : null,
    readiness: deploymentReadiness(deployment, node, licenceMatches),
  };
}

app.get('/api/deployment', wrap(async (req, res) => {
  const deployment = getDeployment();
  const node = deployment.mode === 'node'
    ? await probeNode(deployment.nodeUrl)
    : {
      configured: false,
      reachable: false,
      note: 'This is a buyer-side instance. It calls a node rather than being one, so there is no node of its own to report on.',
    };
  res.json(deploymentReport(deployment, node));
}));

app.post('/api/deployment', requireKey, wrap(async (req, res) => {
  const mode = str(req.body?.mode, 'mode', { max: 20 });
  if (!DEPLOYMENT_MODES.includes(mode)) {
    throw bad(`mode must be one of: ${DEPLOYMENT_MODES.join(', ')}.`);
  }
  // The licence is an operator-declared string that is stored, signed into
  // every receipt and shown to the operator. It was previously accepted with
  // no type check and no length bound at all.
  let nodeLicence = null;
  if (req.body?.nodeLicence !== null && req.body?.nodeLicence !== undefined) {
    if (typeof req.body.nodeLicence !== 'string') throw bad('nodeLicence must be a string.');
    const trimmedLicence = req.body.nodeLicence.trim();
    if (!trimmedLicence) throw bad('nodeLicence must not be empty.');
    if (trimmedLicence.length > 120) throw bad('nodeLicence must be at most 120 characters.');
    nodeLicence = trimmedLicence;
  }
  const nodeUrl = req.body?.nodeUrl ?? null;
  if (mode === 'node' && !nodeLicence) {
    throw bad('A node-side witness must declare the nodeLicence it witnesses. A node-side receipt that does not say which node it came from is not evidence about any node in particular.');
  }
  if (nodeUrl !== null && nodeUrl !== undefined && typeof nodeUrl !== 'string') {
    throw bad('nodeUrl must be a string.');
  }
  const safeNodeUrl = validateNodeUrl(nodeUrl);
  const stored = setDeployment({ mode, nodeLicence, nodeUrl: safeNodeUrl });
  // THE PROBE CACHE IS CLEARED WHEN THE DECLARATION CHANGES.
  //
  // The cache is keyed by the node URL, so a re-declaration that keeps the
  // same URL but changes the licence would otherwise keep serving the
  // previous answer - including the previous licence comparison - for the
  // rest of the TTL. The declaration is what the cache describes, so
  // changing it invalidates the cache.
  nodeProbeCache.clear();
  // Probe immediately, so the operator learns RIGHT NOW whether the node
  // they just pointed at is actually up. Declaring a dead node is still a
  // valid declaration - the answer says so rather than pretending it is a
  // failure.
  const node = mode === 'node'
    ? await probeNode(stored.nodeUrl)
    : { configured: false, reachable: false, note: 'This is a buyer-side instance.' };
  res.json(deploymentReport(stored, node));
}));

// ---------------------------------------------------------------------------
// The prover seam
// ---------------------------------------------------------------------------

app.get('/api/prover', wrap(async (req, res) => {
  const active = getProver();
  res.json({
    active: active.scheme,
    zk: active.zk,
    disclosableFields: DISCLOSABLE_FIELDS,
    provers: listProvers(),
    note: 'Phase 1 ships ONE prover: local_redaction, which is NOT zero-knowledge. It releases selected fields from a record the issuer already signed, and the disclosure carries that signature so the recipient can verify the disclosed fields. A zero-knowledge prover plugs into this same interface in Phase 2 - the routes, the MCP tools and the renderer do not change.',
  });
}));

app.post('/api/disclose', requireKey, wrap(async (req, res) => {
  const outcomeId = str(req.body?.outcomeId, 'outcomeId', { max: 80 });
  const outcome = getOutcome(outcomeId);
  if (!outcome) throw bad('No such outcome.', 'NOT_FOUND', 404);
  const fields = req.body?.fields;
  if (fields !== undefined && !Array.isArray(fields)) {
    throw bad('fields must be an array of field names.');
  }
  const attestation = outcome.attestation ?? outcome.attestationJson ?? null;
  const payload = attestation?.payload ?? attestation?.payloadJson ?? null;
  if (!payload) throw bad('This outcome carries no attestation to disclose.', 'BAD_REQUEST', 400);
  let prover;
  try {
    prover = getProver(req.body?.scheme ?? null);
  } catch (err) {
    throw bad(err.message, 'BAD_REQUEST', 400);
  }
  let disclosure;
  try {
    disclosure = prover.disclose(payload, fields);
  } catch (err) {
    throw bad(err.message, 'BAD_REQUEST', 400);
  }
  res.json({
    outcomeId,
    disclosure,
    // The signature covers the FULL payload, so a recipient can recompute the
    // hash and confirm the disclosed fields are the ones the issuer signed.
    // That is what makes this checkable rather than merely plausible.
    signature: attestation?.signature ?? null,
    algorithm: attestation?.algorithm ?? null,
    verifiable: 'Re-derive the hash over the full signed payload and verify the issuer\'s signature. The disclosed fields must match that payload.',
  });
}));

// ---------------------------------------------------------------------------
// Permits
// ---------------------------------------------------------------------------

app.post('/api/permits', requireKey, wrap(async (req, res) => {
  const agentId = str(req.body?.agentId, 'agentId', { max: 80 });
  const permitAgent = getAgent(agentId);
  if (!permitAgent) throw bad(`No agent "${agentId}".`, 'NOT_FOUND', 404);
  // A SUSPENDED AGENT IS NOT GIVEN NEW AUTHORITY.
  //
  // Suspension is how an agent that holds evidence is retired. If a new
  // permit could still be issued to it, retirement would mean nothing.
  if (permitAgent.status !== 'active') {
    throw bad(
      `Agent "${agentId}" is ${permitAgent.status}. It is not issued new permits.`,
      'AGENT_NOT_ACTIVE',
      409,
    );
  }
  const aimSlot = num(req.body?.aimSlot, 'aimSlot', { integer: true, min: 0 });
  const endpoint = str(req.body?.endpoint, 'endpoint', { max: 200 });
  // The scope is a list of capabilities: either verbs ('read', 'write') or
  // action names ('predict', 'call'). The entries are therefore not
  // restricted to a fixed vocabulary, but they are BOUNDED - a scope is
  // stored, hashed into the permit and shown to the operator, so an
  // unbounded list is a storage and display problem as well as a
  // capability one.
  let scope = ['read'];
  if (Array.isArray(req.body?.scope)) {
    const entries = req.body.scope.filter((s) => typeof s === 'string');
    if (entries.length > 32) throw bad('scope must have at most 32 entries.');
    if (entries.length === 0) {
      throw bad('scope must name at least one capability. An empty scope grants nothing.');
    }
    for (const entry of entries) {
      if (!entry.trim()) throw bad('a scope entry must not be empty.');
      if (entry.length > 64) throw bad('each scope entry must be at most 64 characters.');
    }
    scope = entries;
  }
  const expiryAt = str(req.body?.expiryAt, 'expiryAt', { max: 60 });
  if (Number.isNaN(Date.parse(expiryAt))) throw bad('expiryAt must be an ISO date.');
  // A CAP OF 0 MEANS UNLIMITED, SO THE VALUE MUST BE EXPLICIT.
  //
  // An absent field falls back to 0, which is a deliberate "no cap". An
  // explicit null is not the same as an absent field - it is a value the
  // caller sent - so it is refused rather than silently read as unlimited.
  const spendCap = req.body?.spendCap === undefined
    ? 0
    : num(req.body.spendCap, 'spendCap', { min: 0 });
  const currency = req.body?.currency == null ? 'USDC' : str(req.body.currency, 'currency', { max: 16 });
  const note = req.body?.note == null ? null : str(req.body.note, 'note', { max: 500 });
  res.status(201).json(createPermit({ agentId, aimSlot, endpoint, scope, expiryAt, spendCap, currency, note }));
}));

app.get('/api/permits', wrap(async (req, res) => {
  // A permit inherits its agent's class, so the class filter is the agent's
  // class. It is applied before the limit, in SQL.
  const requested = req.query.class === undefined || req.query.class === '' ? null : String(req.query.class);
  if (requested !== null && !EVIDENCE_CLASS_VALUES.includes(requested)) {
    throw bad('class must be one of: production, testing, unclassified.');
  }
  res.json({
    permits: listPermits({
      agentId: req.query.agentId === undefined || req.query.agentId === '' ? null : String(req.query.agentId),
      status: req.query.status === undefined || req.query.status === '' ? null : String(req.query.status),
      evidenceClass: requested,
      limit: qnum(req.query, 'limit', 200, { integer: true, min: 1, max: 1000 }),
    }),
  });
}));

app.get('/api/permits/:id', wrap(async (req, res) => {
  const permit = getPermit(req.params.id);
  if (!permit) throw bad('No such permit.', 'NOT_FOUND', 404);
  res.json(permit);
}));

app.post('/api/permits/:id/revoke', requireKey, wrap(async (req, res) => {
  const permit = revokePermit(req.params.id);
  if (!permit) throw bad('No such permit.', 'NOT_FOUND', 404);
  res.json(permit);
}));

app.get('/api/permits/:id/check', wrap(async (req, res) => {
  const amount = qnum(req.query, 'amount', 0, { min: 0 });
  const method = String(req.query.method ?? 'GET').toUpperCase();
  // THE PROBE MAY ASK ABOUT THE SLOT AND ENDPOINT THE PERMIT WAS GRANTED
  // FOR.
  //
  // The check route used to accept only a method and an amount, so a caller
  // asking "is this permit good?" got an answer that never looked at the
  // slot or the endpoint - the very things the permit binds. A caller that
  // wants the binding tested now passes them; a caller that does not gets
  // the unscoped answer, exactly as before.
  const aimSlot = qnum(req.query, 'aimSlot', null, { integer: true, min: 0 });
  const endpoint = req.query.endpoint ? String(req.query.endpoint) : null;
  const result = checkPermit(req.params.id, { method, amount, aimSlot, endpoint });
  if (!result.permit) throw bad('No such permit.', 'NOT_FOUND', 404);
  res.json(result);
}));

// ---------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------

app.post('/api/outcomes', requireKey, wrap(async (req, res) => {
  const body = req.body ?? {};
  const agentId = str(body.agentId, 'agentId', { max: 80 });
  if (!getAgent(agentId)) throw bad(`No agent "${agentId}".`, 'NOT_FOUND', 404);
  const permitId = body.permitId ?? null;
  if (permitId) {
    const permit = getPermit(permitId);
    if (!permit) throw bad(`No permit "${permitId}".`, 'NOT_FOUND', 404);
    // THE PERMIT MUST ACTUALLY BACK THIS RECEIPT.
    //
    // A receipt could name a permit that had been revoked, one that had
    // expired, or one belonging to a DIFFERENT agent - and the receipt
    // would be signed and stored all the same. The evidence would then
    // point at an authority that was not there.
    if (permit.status !== 'active') {
      throw bad(
        `Permit ${permitId} is ${permit.status}, so it cannot back a receipt.`,
        'PERMIT_NOT_ACTIVE',
        409,
      );
    }
    if (!Number.isFinite(Date.parse(permit.expiryAt))
        || Date.parse(permit.expiryAt) <= Date.now()) {
      throw bad(
        `Permit ${permitId} has expired, so it cannot back a receipt.`,
        'PERMIT_EXPIRED',
        409,
      );
    }
    if (permit.agentId !== agentId) {
      throw bad(
        `Permit ${permitId} was issued to agent ${permit.agentId}, not ${agentId}.`,
        'PERMIT_AGENT_MISMATCH',
        409,
      );
    }
  }
  // The witness role travels with every receipt, including one attested
  // directly rather than through the AIM call path.
  const deployment = getDeployment();
  // A node-side witness signs about ITS OWN node only - the same rule the
  // AIM call path enforces. Otherwise a node-side instance could sign a
  // receipt about somebody else's node and the receipt would still carry a
  // valid signature.
  if (deployment.mode === 'node'
    && deployment.nodeLicence
    && body.nodeLicence
    && body.nodeLicence !== deployment.nodeLicence) {
    throw bad(
      `This instance is a node-side witness for node licence ${deployment.nodeLicence}, so it cannot produce a receipt for ${body.nodeLicence}. A node-side receipt must be about the node its own instance runs.`,
      'DEPLOYMENT_MISMATCH',
      409,
    );
  }
  // EVERY STORED FIELD IS TYPED AND BOUNDED.
  //
  // These values are signed into the attestation, written to SQLite and
  // rendered in the add-on, so an unbounded string is a storage and
  // display problem as well as an evidence one.
  const optStr = (value, field, max) => {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string') throw bad(`${field} must be a string.`);
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.length > max) throw bad(`${field} must be at most ${max} characters.`);
    return trimmed;
  };
  const optNum = (value, field) => {
    if (value === null || value === undefined) return null;
    return num(value, field, { min: 0 });
  };
  const nodeLicence = optStr(body.nodeLicence, 'nodeLicence', 120);
  const aimSlot = body.aimSlot === null || body.aimSlot === undefined
    ? null
    : num(body.aimSlot, 'aimSlot', { integer: true, min: 0 });
  const endpoint = optStr(body.endpoint, 'endpoint', 200);
  const method = optStr(body.method, 'method', 10);
  if (method && !/^[A-Z]+$/.test(method.toUpperCase())) {
    throw bad('method must be an HTTP method name.');
  }
  const requestHash = optStr(body.requestHash, 'requestHash', 128);
  const resultHash = optStr(body.resultHash, 'resultHash', 128);
  const priceDeclared = optNum(body.priceDeclared, 'priceDeclared');
  const priceCharged = optNum(body.priceCharged, 'priceCharged');
  const currency = optStr(body.currency, 'currency', 16);
  const txId = optStr(body.txId, 'txId', 128);
  if (body.paymentRequired !== undefined && typeof body.paymentRequired !== 'boolean') {
    throw bad('paymentRequired must be a boolean.');
  }
  res.status(201).json(createOutcome({
    agentId,
    permitId,
    nodeLicence,
    aimSlot,
    endpoint,
    method,
    requestHash,
    resultHash,
    priceDeclared,
    priceCharged,
    currency,
    txId,
    paymentRequired: body.paymentRequired ?? false,
    witnessMode: deployment.mode,
    witnessNodeLicence: deployment.mode === 'node' ? (deployment.nodeLicence ?? body.nodeLicence ?? null) : null,
    witnessDeclared: deployment.declared,
  }, identity));
}));

app.get('/api/outcomes', wrap(async (req, res) => {
  // A BLANK FILTER IS NO FILTER.
  //
  // `?agentId=` used to be passed through as an empty string and matched
  // the empty string, so the list came back empty and looked like there
  // were no outcomes at all. A blank box means "not filtering".
  const filter = (value) => (value === undefined || value === null || value === '' ? null : String(value));
  // An outcome inherits its agent's class, so the class filter is the
  // agent's class. Applied before the limit, in SQL.
  const requested = filter(req.query.class);
  if (requested !== null && !EVIDENCE_CLASS_VALUES.includes(requested)) {
    throw bad('class must be one of: production, testing, unclassified.');
  }
  res.json({
    outcomes: listOutcomes({
      agentId: filter(req.query.agentId),
      permitId: filter(req.query.permitId),
      nodeLicence: filter(req.query.nodeLicence),
      evidenceClass: requested,
      limit: qnum(req.query, 'limit', 200, { integer: true, min: 1, max: 1000 }),
    }),
  });
}));

app.get('/api/outcomes/:id', wrap(async (req, res) => {
  const outcome = getOutcome(req.params.id);
  if (!outcome) throw bad('No such outcome.', 'NOT_FOUND', 404);
  res.json(outcome);
}));

app.get('/api/outcomes/:id/verify', wrap(async (req, res) => {
  const outcome = getOutcome(req.params.id);
  if (!outcome) throw bad('No such outcome.', 'NOT_FOUND', 404);
  // THE RECEIPT MUST BE SIGNED BY THIS SERVICE'S IDENTITY.
  //
  // A signature verifies against the key carried inside the payload, so
  // without this check any key at all would "verify" the receipt. Attestor
  // signs every receipt with its own identity, so that identity is the
  // expected signer.
  res.json(verifyAttestation(outcome.attestation, { expectedSigner: identity.publicKeyB64 }));
}));

// ---------------------------------------------------------------------------
// Relayed AIM call
// ---------------------------------------------------------------------------

/**
 * Perform an AIM call under a permit and attest the outcome.
 *
 * The 402 case is the interesting one: a HyperCycle node answers an
 * unauthenticated call with `402 Payment Required` and a cost estimate.
 * Attestor RECORDS that as a price observation and stops. It never signs a
 * transaction, never funds a node, and never settles anything. If the caller
 * wants the call to proceed past a 402, that is a different tool with a
 * different authority, and it does not exist here.
 */
app.post('/api/call/aim', requireKey, wrap(async (req, res) => {
  const permitId = str((req.body ?? {}).permitId, 'permitId', { max: 80 });
  return withPermitLock(permitId, () => runAimCall(req, res));
}));

// ---------------------------------------------------------------------------
// The spend cap is checked BEFORE the call and settled AFTER it, and the
// node round-trip sits in between. Without serialising the two, two
// concurrent calls on the same permit both read the same remaining
// headroom, both pass the check, and both spend it - so the cumulative
// spend can pass the cap that was supposed to stop it.
//
// This service is a single local process bound to loopback, so an
// in-process lock is sufficient to make the check and the settlement
// atomic with respect to one another. If this were ever run as several
// processes against one database, the lock would have to move into the
// database as a conditional UPDATE instead.
const permitLocks = new Map();
function withPermitLock(permitId, fn) {
  const previous = permitLocks.get(permitId) ?? Promise.resolve();
  // The stored promise never rejects, so one failed call does not poison
  // the queue for the next one.
  const next = previous.then(fn, fn);
  permitLocks.set(permitId, next.then(() => {}, () => {}));
  return next;
}

async function runAimCall(req, res) {
  const body = req.body ?? {};
  const permitId = str(body.permitId, 'permitId', { max: 80 });

  // WHICH SIDE IS MAKING THIS RECEIPT?
  //
  // A node-side witness is the operator's OWN instance. It may only attest
  // about the node it declared. Without this check a node-side instance
  // could sign a receipt about somebody else's node and the receipt would
  // still carry a valid signature - the signature would just be saying
  // something different from what a reader assumes it means.
  const deployment = getDeployment();

  // IN NODE MODE THE DECLARED NODE IS THE DEFAULT.
  //
  // This is what makes the node-side mode plug-and-play. The operator
  // configures the node ONCE - licence, URL, role - and every later call
  // goes to that node and names that licence without repeating either.
  // When the node comes up, nothing is rebuilt, redeployed or re-declared;
  // the same installation starts producing evidence.
  //
  // The declared node is the default in BOTH modes, and a private or local
  // address may only be called if the operator declared it. A caller that
  // names some other private host - a metadata service, a LAN admin page -
  // is refused rather than proxied.
  const nodeUrl = assertNodeAllowed(
    body.nodeUrl ?? deployment.nodeUrl ?? null,
    deployment.nodeUrl,
  );
  if (!nodeUrl) {
    throw bad('nodeUrl is required.');
  }
  const nodeLicence = body.nodeLicence ?? (deployment.mode === 'node' ? deployment.nodeLicence : null);
  const aimSlot = num(body.aimSlot, 'aimSlot', { integer: true, min: 0 });
  const endpoint = validateEndpoint(body.endpoint);
  const method = String(body.method ?? 'POST').toUpperCase();
  const payload = body.payload ?? {};
  const timeoutMs = num(body.timeoutMs ?? 15000, 'timeoutMs', { min: 1000, max: 120000 });

  // WHAT IS THIS CALL AUTHORISED TO COST?
  //
  // The cap used to be checked with an amount of zero, which only asks "has
  // this permit already gone over its cap?" - it never asked whether the
  // call about to be made would cross it. The cap therefore only bit on a
  // LATER call, never on the one that crossed it.
  //
  // The amount a call is authorised against is the DECLARED price for this
  // exact node licence, slot and endpoint - the operator's own statement of
  // what this endpoint should cost. It is the only figure known before the
  // node is called, and it is the figure the permit was granted against.
  // When there is no declaration there is no amount to test, so the cap
  // cannot be enforced up front; that is reported rather than pretended
  // away.
  const declaredForCap = latestDeclaredPrice({ nodeLicence, aimSlot, endpoint });
  const authorisedAmount = declaredForCap ? Number(declaredForCap.declaredPrice) : 0;

  const check = checkPermit(permitId, { method, amount: authorisedAmount, aimSlot, endpoint });
  if (!check.permitted) {
    const why = {
      spend_cap_exceeded: `the declared price ${authorisedAmount} for ${endpoint} would take the cumulative spend past the cap of ${check.permit?.spendCap}`,
      endpoint_mismatch: `the permit was granted for endpoint ${check.permit?.endpoint}, not ${endpoint}`,
      slot_mismatch: `the permit was granted for slot ${check.permit?.aimSlot}, not ${aimSlot}`,
    };
    const err = bad(
      `Permit does not authorise this call: ${why[check.reason] ?? check.reason}.`,
      check.reason === 'not_found' ? 'NOT_FOUND' : 'PERMIT_DENIED',
      check.reason === 'not_found' ? 404 : 403,
    );
    err.permitCheck = check;
    throw err;
  }

  if (deployment.mode === 'node') {
    if (deployment.nodeLicence && nodeLicence && nodeLicence !== deployment.nodeLicence) {
      throw bad(
        `This instance is a node-side witness for node licence ${deployment.nodeLicence}, so it cannot produce a receipt for ${nodeLicence}. A node-side receipt must be about the node its own instance runs.`,
        'DEPLOYMENT_MISMATCH',
        409,
      );
    }
    if (deployment.nodeUrl) {
      const declared = deployment.nodeUrl.replace(/\/+$/, '');
      const actual = nodeUrl.replace(/\/+$/, '');
      if (declared !== actual) {
        throw bad(
          `This instance is a node-side witness for ${declared}, so it cannot produce a receipt for ${actual}.`,
          'DEPLOYMENT_MISMATCH',
          409,
        );
      }
    }
    // THE NODE MUST REPORT THE LICENCE THIS INSTANCE WITNESSES.
    //
    // Declaring a licence is the operator's own statement about their node.
    // If the node at the declared URL reports a DIFFERENT licence, then a
    // receipt signed here would be evidence about a node this instance has
    // not named - so the call is refused rather than signed.
    if (deployment.nodeLicence) {
      let reported = null;
      try {
        const infoRes = await fetch(`${nodeUrl.replace(/\/+$/, '')}/info`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(5000),
        });
        if (infoRes.ok) {
          const infoText = await readBounded(infoRes);
          let parsed = null;
          try { parsed = infoText ? JSON.parse(infoText) : null; } catch { parsed = null; }
          reported = pickNodeInfo(parsed)?.licence ?? null;
        }
      } catch {
        reported = null;
      }
      if (reported && reported !== deployment.nodeLicence) {
        throw bad(
          `The node at ${nodeUrl} reports licence ${reported}, but this instance witnesses ${deployment.nodeLicence}. A receipt about a node this instance has not named would be evidence about the wrong node.`,
          'DEPLOYMENT_MISMATCH',
          409,
        );
      }
    }
  }

  const url = `${nodeUrl.replace(/\/+$/, '')}/aim/${aimSlot}${endpoint.startsWith('/') ? '' : '/'}${endpoint}`;
  const requestBody = JSON.stringify(payload ?? {});
  const requestHash = sha256(requestBody);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let observed = null;
  let paymentRequired = false;
  let costData = null;
  let nodeInfo = null;
  let status = 0;
  let responseBody = null;
  let txId = null;

  try {
    const response = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: method === 'GET' || method === 'HEAD' ? undefined : requestBody,
      signal: controller.signal,
    });
    status = response.status;
    // The node's own response is BOUNDED. A hostile or broken node that
    // streams without end must not be able to grow this process's memory.
    const text = await readBounded(response, 1024 * 1024);
    try { responseBody = text ? JSON.parse(text) : null; } catch { responseBody = text; }

    if (status === 402) {
      paymentRequired = true;
      costData = responseBody?.costData ?? responseBody?.cost ?? null;
      // The cost estimate is what a node publishes for this endpoint. It is
      // the observation Attestor records - never an instruction to pay.
      observed = readCost(costData);
      try {
        const infoRes = await fetch(`${nodeUrl.replace(/\/+$/, '')}/info`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(5000),
        });
        if (infoRes.ok) {
          const infoText = await readBounded(infoRes);
          let parsed = null;
          try { parsed = infoText ? JSON.parse(infoText) : null; } catch { parsed = null; }
          // Only the node's IDENTITY FIELDS are returned. Whatever else the
          // node chose to put in its /info body is neither the caller's
          // business nor evidence about anything.
          nodeInfo = pickNodeInfo(parsed);
        }
      } catch {
        nodeInfo = null;
      }
    } else {
      observed = readCost(responseBody?.costData ?? responseBody?.cost ?? null);
      txId = responseBody?.txId ?? responseBody?.tx_id ?? responseBody?.txIdReceived ?? null;
    }
  } catch (err) {
    clearTimeout(timer);
    const e = bad(
      `Could not reach the node at ${url}: ${err.message}`,
      'NODE_UNREACHABLE',
      502,
    );
    throw e;
  } finally {
    clearTimeout(timer);
  }

  const resultHash = sha256(canonicalJson(responseBody ?? null));

  // Reconcile the observed price against the declared one, if the operator
  // has declared a price for this endpoint.
  const reconciliation = reconcilePrice({
    nodeLicence,
    aimSlot,
    endpoint,
    observed,
  });

  const outcome = createOutcome({
    agentId: check.permit.agentId,
    permitId,
    nodeLicence,
    aimSlot,
    endpoint,
    method,
    requestHash,
    resultHash,
    priceDeclared: reconciliation.declaredPrice,
    priceCharged: observed,
    currency: reconciliation.currency ?? 'USDC',
    txId,
    paymentRequired,
    witnessMode: deployment.mode,
    witnessNodeLicence: deployment.mode === 'node' ? (deployment.nodeLicence ?? nodeLicence) : null,
    witnessDeclared: deployment.declared,
  }, identity);

  if (observed && check.permit.spendCap > 0) {
    // The cost is already a fact - the node charged it - so it is recorded
    // even when it breaches the cap, and the breach is flagged in the
    // chain rather than hidden.
    try {
      addSpend(permitId, observed, { recordBreach: true });
    } catch (err) {
      // The counter could not move, but the receipt above still stands and
      // the reason is recorded so the gap is visible rather than silent.
      audit('permit.spend_failed', 'attestor', {
        permitId,
        amount: observed,
        reason: err.message,
      });
    }
  }

  res.json({
    outcome,
    node: { url: nodeUrl, licence: nodeLicence, slot: aimSlot, endpoint },
    payment: paymentRequired
      ? { required: true, paid: false, costData, nodeInfo, note: 'Attestor never pays. This is a price observation only.' }
      : null,
    reconciliation,
    // How the spend cap was applied to THIS call, stated plainly. When there
    // is no declared price there is no amount to test the cap against, and
    // saying 'unlimited' would be a false reassurance.
    spendCap: {
      cap: check.permit.spendCap ?? 0,
      declaredPrice: declaredForCap ? Number(declaredForCap.declaredPrice) : null,
      authorisedAmount,
      enforcedUpFront: Boolean(declaredForCap) && Number(check.permit.spendCap) > 0,
      note: declaredForCap
        ? 'The cap was tested against the declared price before the node was called.'
        : 'No price has been declared for this node, slot and endpoint, so the cap could not be tested before the call. It was applied to the observed cost afterwards.',
    },
    nodeStatus: status,
  });
}

function readCost(costData) {
  if (costData === null || costData === undefined) return null;
  if (typeof costData === 'number') return costData;
  if (Array.isArray(costData)) {
    const first = costData[0];
    if (typeof first === 'number') return first;
    return first?.estimated_cost ?? first?.fixed ?? null;
  }
  if (typeof costData === 'object') {
    if (costData.estimated_cost !== undefined) return Number(costData.estimated_cost);
    if (costData.fixed !== undefined) return Number(costData.fixed);
    const values = Object.values(costData);
    if (values.length === 1) {
      const v = values[0];
      if (typeof v === 'number') return v;
      if (v && typeof v === 'object') {
        return v.estimated_cost ?? v.fixed ?? (Array.isArray(v.fixed) ? v.fixed[0] : null);
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------

app.post('/api/prices/declare', requireKey, wrap(async (req, res) => {
  const body = req.body ?? {};
  res.status(201).json(declarePrice({
    nodeLicence: str(body.nodeLicence, 'nodeLicence', { max: 200 }),
    aimSlot: num(body.aimSlot, 'aimSlot', { integer: true, min: 0 }),
    endpoint: validateEndpoint(body.endpoint),
    declaredPrice: num(body.declaredPrice, 'declaredPrice', { min: 0 }),
    currency: str(body.currency ?? 'USDC', 'currency', { max: 16 }),
  }));
}));

app.get('/api/prices/declared', wrap(async (req, res) => {
  res.json({
    declarations: listPriceDeclarations({
      nodeLicence: req.query.nodeLicence ?? null,
      aimSlot: qnum(req.query, 'aimSlot', null, { integer: true, min: 0 }),
      endpoint: req.query.endpoint ?? null,
    }),
  });
}));

app.get('/api/prices/check', wrap(async (req, res) => {
  const observed = qnum(req.query, 'observed', null, { min: 0 });
  const tolerancePct = qnum(req.query, 'tolerancePct', 0, { min: 0, max: 100 });
  res.json(reconcilePrice({
    nodeLicence: req.query.nodeLicence ?? null,
    aimSlot: qnum(req.query, 'aimSlot', null, { integer: true, min: 0 }),
    endpoint: req.query.endpoint ?? null,
    observed,
    tolerancePct,
  }));
}));

// ---------------------------------------------------------------------------
// Proof-of-n²-work evidence pack
// ---------------------------------------------------------------------------

app.get('/api/proof-of-work', wrap(async (req, res) => {
  const nodeLicence = req.query.nodeLicence ?? null;
  const from = req.query.from ?? null;
  const to = req.query.to ?? null;

  const outcomes = listOutcomes({ nodeLicence, limit: 1000 });
  const inWindow = outcomes.filter((o) => {
    if (from && Date.parse(o.createdAt) < Date.parse(from)) return false;
    if (to && Date.parse(o.createdAt) > Date.parse(to)) return false;
    return true;
  });

  const attested = inWindow.filter((o) => verifyAttestation(o.attestation).valid);
  const failed = inWindow.filter((o) => o.paymentRequired || !o.resultHash);
  const charged = inWindow.filter((o) => Number(o.priceCharged) > 0);

  // Uptime is sampled from the outcomes' own timestamps: the share of
  // attested outcomes that produced a result hash.
  const reachablePct = inWindow.length
    ? Math.round(((inWindow.length - failed.length) / inWindow.length) * 10000) / 100
    : 0;
  const successRatePct = inWindow.length
    ? Math.round((attested.length / inWindow.length) * 10000) / 100
    : 0;

  const chain = verifyChain();
  res.json({
    nodeLicence,
    window: { from, to },
    uptime: { samples: inWindow.length, reachablePct },
    computation: { calls: inWindow.length, outcomes: inWindow.length, attestedPct: successRatePct },
    reputation: {
      attestedOutcomes: attested.length,
      failedOutcomes: failed.length,
      successRatePct,
    },
    spend: { totalCharged: charged.reduce((sum, o) => sum + Number(o.priceCharged || 0), 0) },
    evidence: { chainOk: chain.ok, entries: chain.entries },
    declaration:
      'This pack corroborates an operator\'s own performance claim. It does not compute the HyperCycle tilling score and must not be presented as one.',
  });
}));

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

app.get('/api/audit', wrap(async (req, res) => {
  const limit = qnum(req.query, 'limit', 200, { integer: true, min: 1, max: 1000 });
  // The class filter is a FILTER, not a switch. An empty box means "not
  // filtering" - the same rule the permits and outcomes lists use - and an
  // unrecognised class is a 400 rather than a silently empty list.
  const requested = req.query.class === undefined || req.query.class === '' ? null : String(req.query.class);
  if (requested !== null && !EVIDENCE_CLASS_VALUES.includes(requested)) {
    throw bad('class must be one of: production, testing, unclassified.');
  }
  const action = req.query.action === undefined || req.query.action === '' ? null : String(req.query.action);
  res.json({ entries: listAudit({ limit, action, evidenceClass: requested }) });
}));

app.get('/api/audit/verify', wrap(async (req, res) => {
  res.json(verifyChain());
}));

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

app.post('/api/retention/heartbeat', requireKey, wrap(async (req, res) => {
  const installId = str(req.body?.installId, 'installId', { max: 120 });
  const detail = touchRetention(installId, req.body?.userRef ?? null);
  res.json(detail);
}));

app.get('/api/retention', wrap(async (req, res) => {
  res.json(retentionSummary());
}));

app.get('/api/retention/:installId', wrap(async (req, res) => {
  const detail = retentionDetail(req.params.installId);
  if (!detail) throw bad('No such install.', 'NOT_FOUND', 404);
  res.json(detail);
}));

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

app.get('/api/export/audit', wrap(async (req, res) => {
  const rows = db.prepare('SELECT * FROM audit ORDER BY seq ASC').all();
  const lines = rows.map((row) =>
    `${row.seq}\t${row.ts}\t${row.action}\t${row.actor}\t${row.detail}\t${row.prev_hash}\t${row.hash}`,
  );
  const chain = verifyChain();
  const header = `# Attestor audit export\n# chain_ok=${chain.ok} entries=${chain.entries} brokenAt=${chain.brokenAt ?? ''}\n`;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(`${header}${lines.join('\n')}\n`);
}));

app.get('/api/export/outcomes.csv', wrap(async (req, res) => {
  const outcomes = listOutcomes({ limit: 10000 });
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = 'id,agentId,permitId,nodeLicence,aimSlot,endpoint,method,priceDeclared,priceCharged,currency,txId,paymentRequired,createdAt,attestationSignature';
  const rows = outcomes.map((o) => [
    o.id, o.agentId, o.permitId, o.nodeLicence, o.aimSlot, o.endpoint, o.method,
    o.priceDeclared, o.priceCharged, o.currency, o.txId, o.paymentRequired, o.createdAt,
    o.attestation?.signature,
  ].map(esc).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.send(`${header}\n${rows.join('\n')}\n`);
}));

// ---------------------------------------------------------------------------
// Fallbacks
// ---------------------------------------------------------------------------

app.use((req, res) => {
  res.status(404).json({ error: `No route for ${req.method} ${req.path}`, code: 'NOT_FOUND' });
});

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (!res.headersSent) {
    // MALFORMED JSON IS A CLIENT ERROR, NOT AN INTERNAL ONE.
    //
    // A body-parser parse failure arrives with status 400 and no `code`,
    // so it used to be reported as code 'INTERNAL' - a 400 that claimed to
    // be a server fault. It is now named for what it is.
    const isParseError = err.type === 'entity.parse.failed'
      || (err instanceof SyntaxError && 'body' in err);
    res.status(isParseError ? 400 : (err.status || 500)).json({
      error: isParseError ? 'The request body is not valid JSON.' : (err.message || 'Internal error'),
      code: isParseError ? 'BAD_JSON' : (err.code || 'INTERNAL'),
    });
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

/**
 * A PORT CONFLICT IS A CLEAR ERROR, NOT A CRASH.
 *
 * The 'error' event on a listening server is otherwise unhandled, and Node
 * turns it into an unhandled 'error' event: a stack trace, a non-zero exit
 * and no explanation of what actually went wrong. The usual cause is a
 * stale server from an earlier session still holding the port, which then
 * serves the OLD code while the operator believes they restarted.
 */
const server = app.listen(PORT, '127.0.0.1', () => {
  // The startup line names the real bind address. A log claiming "loopback"
  // while the process binds every interface misleads the next operator about
  // the service's exposure.
  console.log(`[attestor] listening on http://127.0.0.1:${PORT}`);
  console.log(`[attestor] add-on origin allowed: ${ADDON_ORIGIN}`);
  console.log(`[attestor] signer: ${identity.publicKeyB64.slice(0, 16)}…`);
  console.log('[attestor] money moved: never. This service observes and attests; it does not pay.');
  audit('service.start', 'attestor', { port: PORT, version: VERSION });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `[attestor] port ${PORT} is already in use. Another Attestor (or a stale one) is holding it.`,
      '[attestor] find it with:',
      `[attestor]   powershell.exe -NoProfile -Command "Get-NetTCPConnection -LocalPort ${PORT} -State Listen | Select-Object -ExpandProperty OwningProcess -Unique"`,
      '[attestor] then stop that PID and start Attestor again.',
    );
    process.exit(1);
  }
  console.error('[attestor] server error:', err.message);
  process.exit(1);
});

/**
 * STDIN IS NOT A LIFECYCLE SIGNAL.
 *
 * An earlier version of this file shut the service down when stdin closed.
 * That is wrong for the deployment Attestor actually uses: the service is
 * launched by wscript.exe with a hidden window and no console, where stdin
 * is not a tty and reaches EOF (or errors) immediately. The service would
 * have killed itself seconds after every logon, and the add-on tab would
 * show a dead service with no error anywhere.
 *
 * So stdin is only guarded against CRASHING the process. It never ends it.
 * The lifecycle signals are SIGTERM and SIGINT, which is what a scheduled
 * task and a Ctrl+C actually send.
 */
for (const stream of [process.stdin, process.stdout, process.stderr]) {
  stream.on('error', () => {
    // A broken pipe on stdout/stderr is not fatal - it happens when the
    // parent console closes while the service keeps running.
  });
}

process.on('uncaughtException', (err) => {
  console.error('[attestor] uncaught exception:', err?.message ?? err);
  console.error('[attestor] the service stays up; the fault is logged and the chain continues.');
});

process.on('unhandledRejection', (reason) => {
  console.error('[attestor] unhandled rejection:', reason?.message ?? reason);
});

let closing = false;
function shutdown(reason) {
  if (closing) return;
  closing = true;
  console.log(`[attestor] shutting down (${reason})`);
  try {
    audit('service.stop', 'attestor', { reason });
    // Fold the write-ahead log into the main file so data/attestor.db is a
    // complete, self-contained copy of the evidence. TRUNCATE also resets
    // the WAL file. NOTE: on Windows a stop is an abrupt process
    // termination, so this hook may never run - which is why every mutation
    // also checkpoints as it happens.
    checkpoint('TRUNCATE');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  } catch {
    process.exit(0);
  }
}

/**
 * Keep the main database file self-contained while the service runs.
 *
 * SQLite in WAL mode leaves recent writes in attestor.db-wal. A copy of
 * attestor.db on its own would then contain no tables at all, so a backup
 * taken mid-run would silently lose the audit chain. A checkpoint every
 * minute bounds that window without paying an fsync on every write.
 */
const CHECKPOINT_INTERVAL_MS = 60_000;
const checkpointTimer = setInterval(() => { checkpoint(); }, CHECKPOINT_INTERVAL_MS);
checkpointTimer.unref();

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export { app, server };
