/**
 * Attestor storage layer.
 *
 * One SQLite database holds every record: the agents that hold authority, the
 * permits that grant it, the outcomes that were attested, the declared prices
 * they are reconciled against, the retention ledger and the audit chain.
 *
 * TWO RULES THE REST OF THE CODE DEPENDS ON:
 *
 *   1. THE AUDIT LOG IS A HASH-LINKED CHAIN, not a flat table. Each row
 *      stores the previous row's hash and its own content hash, so an edit
 *      to an earlier row breaks every later hash. `verifyChain()` re-walks it
 *      and reports the first break. This is the tamper-evidence property the
 *      whole product rests on - if the chain can be silently rewritten, an
 *      attestation means nothing.
 *
 *   2. NO CASCADE ANYWHERE. Child rows must be deleted explicitly, table by
 *      table. A permit that has attested outcomes is REVOKED, never deleted,
 *      because deleting it would orphan the evidence.
 *
 * The signing identity is an Ed25519 keypair. The private key lives in
 * data/identity.json and NEVER in a Mosaic registration file, a renderer
 * config, or the database.
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..');
export const DATA_DIR = process.env.ATTESTOR_DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = process.env.ATTESTOR_DB || path.join(DATA_DIR, 'attestor.db');
const IDENTITY_FILE = path.join(DATA_DIR, 'identity.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(DB_FILE);

db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'local',   -- local | remote | service
  public_key  TEXT,                             -- base64 Ed25519, for remote agents
  status      TEXT NOT NULL DEFAULT 'active',  -- active | suspended
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS permits (
  id          TEXT PRIMARY KEY,
  agent_id    TEXT NOT NULL,
  aim_slot    INTEGER NOT NULL,
  endpoint    TEXT NOT NULL,
  scope       TEXT NOT NULL DEFAULT '[]',
  expiry_at   TEXT NOT NULL,
  spend_cap   REAL NOT NULL DEFAULT 0,          -- 0 means unlimited
  currency    TEXT NOT NULL DEFAULT 'USDC',
  spent       REAL NOT NULL DEFAULT 0,
  note        TEXT,
  status      TEXT NOT NULL DEFAULT 'active',    -- active | revoked
  permit_hash TEXT NOT NULL,
  issued_at   TEXT NOT NULL,
  revoked_at  TEXT
);

CREATE TABLE IF NOT EXISTS outcomes (
  id              TEXT PRIMARY KEY,
  agent_id        TEXT NOT NULL,
  permit_id       TEXT,
  node_licence    TEXT,
  aim_slot        INTEGER,
  endpoint        TEXT,
  method          TEXT,
  request_hash    TEXT,
  result_hash     TEXT,
  price_declared  REAL,
  price_charged   REAL,
  currency        TEXT,
  tx_id           TEXT,
  attestation     TEXT NOT NULL,                -- JSON {payload,signature,algorithm,signedAt}
  payment_required INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  chain_hash      TEXT
);

CREATE TABLE IF NOT EXISTS price_declarations (
  id            TEXT PRIMARY KEY,
  node_licence  TEXT NOT NULL,
  aim_slot      INTEGER NOT NULL,
  endpoint      TEXT NOT NULL,
  declared_price REAL NOT NULL,
  currency      TEXT NOT NULL DEFAULT 'USDC',
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS retention (
  install_id    TEXT PRIMARY KEY,
  user_ref      TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  active_days   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS api_keys (
  id          TEXT PRIMARY KEY,
  label       TEXT NOT NULL,
  key_hash    TEXT NOT NULL,          -- sha256 of the secret; the secret is never stored
  prefix      TEXT NOT NULL,
  revoked_at  TEXT,
  created_at  TEXT NOT NULL
);

-- THE DEPLOYMENT ROLE OF THIS INSTANCE.
--
-- 'buyer' : this instance observes a node it calls. Its receipts are the
--            BUYER'S evidence of what the node returned.
-- 'node'  : this instance IS the node operator's own witness. Its receipts
--            are the NODE'S evidence of what it executed.
--
-- The same code produces both; what differs is whose key signs and whose
-- observations are recorded. The role is declared, stored and signed into
-- every attestation, so a verifier can tell WHICH kind of evidence it is
-- holding instead of having to guess from context.
--
-- The role is the witness's own declaration, not a third-party fact. A
-- verifier checks the signature and reads the declared role; it cannot
-- independently prove the witness really is the node.
CREATE TABLE IF NOT EXISTS deployment (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  mode          TEXT NOT NULL DEFAULT 'buyer',
  node_licence  TEXT,
  node_url      TEXT,
  declared_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts        TEXT NOT NULL,
  action    TEXT NOT NULL,
  actor     TEXT NOT NULL,
  detail    TEXT NOT NULL DEFAULT '{}',
  prev_hash TEXT NOT NULL,
  hash      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_permits_agent ON permits(agent_id);
CREATE INDEX IF NOT EXISTS idx_outcomes_agent ON outcomes(agent_id);
CREATE INDEX IF NOT EXISTS idx_outcomes_permit ON outcomes(permit_id);
CREATE INDEX IF NOT EXISTS idx_prices_key ON price_declarations(node_licence, aim_slot, endpoint);
`;

db.exec(SCHEMA);

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

/**
 * The signing identity.
 *
 * An Ed25519 keypair that signs outcome attestations. The private key is
 * generated once, stored in data/identity.json (machine-local, gitignored),
 * and is never exported to a renderer, a Mosaic registration or the database.
 */
export function loadIdentity() {
  if (process.env.ATTESTOR_PRIVATE_KEY) {
    const seed = Buffer.from(process.env.ATTESTOR_PRIVATE_KEY, 'base64');
    if (seed.length !== 32) {
      throw new Error('ATTESTOR_PRIVATE_KEY must be a base64-encoded 32-byte Ed25519 seed.');
    }
    const privateKey = keyObjectFromSeed(seed);
    return {
      privateKey: seed,
      privateKeyObject: privateKey,
      publicKeyB64: crypto
        .createPublicKey(privateKey)
        .export({ type: 'spki', format: 'der' })
        .toString('base64'),
      generated: false,
    };
  }

  if (fs.existsSync(IDENTITY_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(IDENTITY_FILE, 'utf8'));
      if (parsed && typeof parsed.privateKey === 'string' && typeof parsed.publicKey === 'string') {
        const seed = Buffer.from(parsed.privateKey, 'base64');
        if (seed.length === 32) {
          const privateKey = keyObjectFromSeed(seed);
          return {
            privateKey: seed,
            privateKeyObject: privateKey,
            publicKeyB64: parsed.publicKey,
            generated: false,
          };
        }
      }
    } catch {
      // fall through and regenerate
    }
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const der = privateKey.export({ type: 'pkcs8', format: 'der' });
  const pub = publicKey.export({ type: 'spki', format: 'der' });
  // The raw 32-byte seed is the last 32 bytes of the PKCS#8 encoding.
  const seed = der.subarray(der.length - 32);

  const record = {
    publicKey: pub.toString('base64'),
    privateKey: seed.toString('base64'),
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(IDENTITY_FILE, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  try {
    fs.chmodSync(IDENTITY_FILE, 0o600);
  } catch {
    // Windows ignores POSIX modes; the file inherits the profile's ACL.
  }
  return {
    privateKey: seed,
    privateKeyObject: keyObjectFromSeed(seed),
    publicKeyB64: record.publicKey,
    generated: true,
  };
}

/**
 * Build a KeyObject from the stored 32-byte Ed25519 seed.
 *
 * The DER prefix is the fixed PKCS#8 wrapper for an Ed25519 private key:
 *
 *   30 2e                          SEQUENCE, 46 bytes
 *     02 01 00                     INTEGER 0 (the version)
 *     30 05 06 03 2b 65 70        SEQUENCE { OID 1.3.101.112 = Ed25519 }
 *     04 22                       OCTET STRING, 34 bytes
 *       04 20 <32-byte seed>      OCTET STRING, 32 bytes: the seed
 *
 * The inner OCTET STRING wrapper is not optional. Omitting it produces a
 * structure that parses as DER but fails at sign time with
 * "asn1 encoding routines::not enough data" - an error that surfaces only
 * when the FIRST signature is produced, long after the key was written.
 */
export function keyObjectFromSeed(seed) {
  const der = Buffer.concat([
    Buffer.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]),
    seed,
  ]);
  return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function nowIso() {
  return new Date().toISOString();
}

export function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(9).toString('hex')}`;
}

export function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

/** Deterministic JSON: keys sorted, so the same object always hashes the same. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

// ---------------------------------------------------------------------------
// Audit chain
// ---------------------------------------------------------------------------

function lastChainRow() {
  return db.prepare('SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1').get();
}

/**
 * Append one entry to the hash-linked audit chain.
 *
 * The chain hash covers the previous hash, so the chain is a linked list of
 * content hashes: changing entry N invalidates N+1, N+2, ... every one.
 */
export function audit(action, actor, detail = {}) {
  const prev = lastChainRow();
  const prevHash = prev ? prev.hash : 'genesis';
  const ts = nowIso();
  const detailJson = canonicalJson(detail);
  const hash = sha256(`${prevHash}\n${ts}\n${action}\n${actor}\n${detailJson}`);
  db.prepare(
    'INSERT INTO audit (ts, action, actor, detail, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(ts, action, actor, detailJson, prevHash, hash);
  // Fold the write into the main database file immediately.
  //
  // Every mutation in Attestor passes through this function, so this is the
  // one place that can guarantee data/attestor.db is ALWAYS a complete,
  // self-contained copy of the evidence. It matters because this service
  // runs on Windows, where a stop is an abrupt process termination rather
  // than a signal the process can handle - so there is no reliable
  // shutdown hook to do this later. The cost is a few milliseconds per
  // mutation, which is nothing for a service whose writes are rare.
  checkpoint('PASSIVE');
  return { ts, action, actor, detail, prevHash, hash };
}

/**
 * Re-walk the chain and report the first break.
 *
 * `ok: false` with `brokenAt` is the signal that the record was tampered with.
 */
export function verifyChain() {
  const rows = db.prepare('SELECT * FROM audit ORDER BY seq ASC').all();
  let prevHash = 'genesis';
  for (const row of rows) {
    const expected = sha256(
      `${prevHash}\n${row.ts}\n${row.action}\n${row.actor}\n${row.detail}`,
    );
    if (row.prev_hash !== prevHash || row.hash !== expected) {
      return { ok: false, entries: rows.length, brokenAt: row.seq };
    }
    prevHash = row.hash;
  }
  return { ok: true, entries: rows.length, head: prevHash };
}

// ---------------------------------------------------------------------------
// Deployment role
// ---------------------------------------------------------------------------

export const DEPLOYMENT_MODES = ['buyer', 'node'];

/**
 * The role this instance plays. Defaults to 'buyer' when nothing has been
 * declared, so a fresh install is the buyer-side client until the operator
 * says otherwise.
 */
export function getDeployment() {
  const row = db.prepare('SELECT * FROM deployment WHERE id = 1').get();
  if (!row) {
    return {
      mode: 'buyer',
      nodeLicence: null,
      nodeUrl: null,
      declaredAt: null,
      declared: false,
    };
  }
  return {
    mode: row.mode,
    nodeLicence: row.node_licence,
    nodeUrl: row.node_url,
    declaredAt: row.declared_at,
    declared: true,
  };
}

/**
 * Declare the role. In 'node' mode the instance must name the node it
 * witnesses, because a node-side receipt that does not say WHICH node it
 * came from is not evidence about any node in particular.
 */
export function setDeployment({ mode, nodeLicence = null, nodeUrl = null }) {
  if (!DEPLOYMENT_MODES.includes(mode)) {
    throw new Error(`Unknown deployment mode: ${mode}`);
  }
  if (mode === 'node' && !nodeLicence) {
    throw new Error('A node-side witness must declare the node licence it witnesses.');
  }
  db.prepare(
    `INSERT INTO deployment (id, mode, node_licence, node_url, declared_at)
     VALUES (1, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       mode = excluded.mode,
       node_licence = excluded.node_licence,
       node_url = excluded.node_url,
       declared_at = excluded.declared_at`,
  ).run(mode, nodeLicence, nodeUrl, nowIso());
  const detail = { mode, nodeLicence, nodeUrl };
  audit('deployment.declare', 'attestor', detail);
  return getDeployment();
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

export function createAgent({ name, kind = 'local', publicKey = null }) {
  const id = newId('agt');
  db.prepare(
    'INSERT INTO agents (id, name, kind, public_key, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, name, kind, publicKey, 'active', nowIso());
  audit('agent.create', 'attestor', { agentId: id, name, kind });
  return getAgent(id);
}

/*
 * REMOVING AN AGENT IS EXPLICIT, AND ONLY WHEN NOTHING REFERENCES IT.
 *
 * Evidence is never deleted: a permit with evidence is revoked, not
 * removed, and an outcome is never touched. But an agent with no permit and
 * no outcome is a LEAF - it is not evidence about anything - and leaving
 * test agents behind in a live database is untidy.
 *
 * So the removal is explicit, it refuses to touch an agent that anything
 * references, and it writes its own audit entry. The precondition is
 * CHECKED, not assumed: there is no cascade here.
 */
export function deleteAgent(id) {
  const agent = getAgent(id);
  if (!agent) return { removed: false, reason: 'not_found', agent: null };
  const permitCount = db.prepare('SELECT COUNT(*) AS c FROM permits WHERE agent_id = ?').get(id)?.c ?? 0;
  const outcomeCount = db.prepare('SELECT COUNT(*) AS c FROM outcomes WHERE agent_id = ?').get(id)?.c ?? 0;
  if (permitCount > 0 || outcomeCount > 0) {
    return { removed: false, reason: 'has_evidence', agent, permitCount, outcomeCount };
  }
  db.prepare('DELETE FROM agents WHERE id = ?').run(id);
  audit('agent.delete', 'attestor', { agentId: id, name: agent.name, kind: agent.kind });
  return { removed: true, reason: 'deleted', agent };
}

export function getAgent(id) {
  const row = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    publicKey: row.public_key,
    status: row.status,
    createdAt: row.created_at,
  };
}

export function listAgents() {
  return db
    .prepare('SELECT * FROM agents ORDER BY created_at DESC')
    .all()
    .map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      publicKey: row.public_key,
      status: row.status,
      createdAt: row.created_at,
    }));
}

// ---------------------------------------------------------------------------
// Permits
// ---------------------------------------------------------------------------

function rowToPermit(row) {
  if (!row) return null;
  return {
    id: row.id,
    agentId: row.agent_id,
    aimSlot: row.aim_slot,
    endpoint: row.endpoint,
    scope: JSON.parse(row.scope || '[]'),
    expiryAt: row.expiry_at,
    spendCap: row.spend_cap,
    currency: row.currency,
    spent: row.spent,
    note: row.note,
    status: row.status,
    permitHash: row.permit_hash,
    issuedAt: row.issued_at,
    revokedAt: row.revoked_at,
  };
}

export function createPermit(input) {
  const id = newId('prm');
  const issuedAt = nowIso();
  const scope = JSON.stringify(input.scope ?? ['read']);
  // The permit hash covers everything the grant MEANS, so a permit cannot be
  // quietly widened after issue without changing its hash.
  const permitHash = sha256(
    canonicalJson({
      id,
      agentId: input.agentId,
      aimSlot: input.aimSlot,
      endpoint: input.endpoint,
      scope: input.scope ?? ['read'],
      expiryAt: input.expiryAt,
      spendCap: input.spendCap ?? 0,
      currency: input.currency ?? 'USDC',
    }),
  );
  db.prepare(
    `INSERT INTO permits (id, agent_id, aim_slot, endpoint, scope, expiry_at, spend_cap,
                          currency, spent, note, status, permit_hash, issued_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'active', ?, ?)`,
  ).run(
    id,
    input.agentId,
    input.aimSlot,
    input.endpoint,
    scope,
    input.expiryAt,
    input.spendCap ?? 0,
    input.currency ?? 'USDC',
    input.note ?? null,
    permitHash,
    issuedAt,
  );
  audit('permit.issue', 'attestor', {
    permitId: id,
    agentId: input.agentId,
    aimSlot: input.aimSlot,
    endpoint: input.endpoint,
    scope: input.scope ?? ['read'],
    expiryAt: input.expiryAt,
    spendCap: input.spendCap ?? 0,
  });
  return getPermit(id);
}

export function getPermit(id) {
  return rowToPermit(db.prepare('SELECT * FROM permits WHERE id = ?').get(id));
}

export function listPermits({ agentId = null, status = null } = {}) {
  const clauses = [];
  const params = [];
  if (agentId) { clauses.push('agent_id = ?'); params.push(agentId); }
  if (status) { clauses.push('status = ?'); params.push(status); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM permits ${where} ORDER BY issued_at DESC`)
    .all(...params)
    .map(rowToPermit);
}

export function revokePermit(id) {
  const permit = getPermit(id);
  if (!permit) return null;
  if (permit.status === 'revoked') return permit;
  db.prepare("UPDATE permits SET status = 'revoked', revoked_at = ? WHERE id = ?").run(nowIso(), id);
  audit('permit.revoke', 'attestor', { permitId: id, agentId: permit.agentId });
  return getPermit(id);
}

/**
 * Decide whether a permit authorises an action RIGHT NOW.
 *
 * The order matters: a revoked permit is reported as revoked even if it has
 * also expired, because "revoked" is the stronger statement.
 */
export function checkPermit(id, { method = 'GET', amount = 0, aimSlot = null, endpoint = null } = {}) {
  const permit = getPermit(id);
  if (!permit) {
    return { permitted: false, reason: 'not_found', permit: null, spent: 0, remaining: null };
  }
  if (permit.status === 'revoked') {
    return { permitted: false, reason: 'revoked', permit, spent: permit.spent, remaining: remainingOf(permit) };
  }
  const agent = getAgent(permit.agentId);
  if (agent && agent.status !== 'active') {
    return { permitted: false, reason: 'agent_inactive', permit, spent: permit.spent, remaining: remainingOf(permit) };
  }
  // A PERMIT IS GRANTED FOR ONE SLOT AND ONE ENDPOINT.
  //
  // The check used to look only at status, expiry, cap and scope, so a
  // permit issued for a cheap endpoint could be spent on an expensive one -
  // the cap would be tested against the new endpoint's declared price, but
  // the AUTHORISATION had been granted for something else entirely. The
  // grant is now bound to the slot and endpoint it was issued for.
  if (aimSlot !== null && aimSlot !== undefined
      && permit.aimSlot !== null && permit.aimSlot !== undefined
      && Number(permit.aimSlot) !== Number(aimSlot)) {
    return {
      permitted: false,
      reason: 'slot_mismatch',
      permit,
      spent: permit.spent,
      remaining: remainingOf(permit),
    };
  }
  if (endpoint !== null && endpoint !== undefined && permit.endpoint && permit.endpoint !== endpoint) {
    return {
      permitted: false,
      reason: 'endpoint_mismatch',
      permit,
      spent: permit.spent,
      remaining: remainingOf(permit),
    };
  }
  if (Date.parse(permit.expiryAt) <= Date.now()) {
    return { permitted: false, reason: 'expired', permit, spent: permit.spent, remaining: remainingOf(permit) };
  }
  if (permit.spendCap > 0 && permit.spent + amount > permit.spendCap) {
    return {
      permitted: false,
      reason: 'spend_cap_exceeded',
      permit,
      spent: permit.spent,
      remaining: Math.max(0, permit.spendCap - permit.spent),
    };
  }
  const scope = permit.scope ?? [];
  // A permit's scope is a list of CAPABILITIES it grants. A GET needs
  // 'read'; anything else needs 'write'. A scope of ['read'] does NOT grant
  // writes - the grant is the intersection of what is listed and what the
  // action needs, never the union.
  //
  // The scope may also name a capability directly ('predict', 'call'), in
  // which case it grants everything: those are ACTION scopes, not verb
  // scopes. So a scope is treated as read/write-verb-scoped only when it
  // contains nothing but verb names.
  const verbs = scope.filter((s) => s === 'read' || s === 'write');
  const isVerbScoped = verbs.length > 0 && verbs.length === scope.length;
  if (isVerbScoped) {
    const wanted = method === 'GET' || method === 'HEAD' ? 'read' : 'write';
    if (!verbs.includes(wanted)) {
      return { permitted: false, reason: 'scope_mismatch', permit, spent: permit.spent, remaining: remainingOf(permit) };
    }
  }
  return { permitted: true, reason: 'granted', permit, spent: permit.spent, remaining: remainingOf(permit) };
}

function remainingOf(permit) {
  if (!permit.spendCap || permit.spendCap <= 0) return null;
  return Math.max(0, permit.spendCap - permit.spent);
}

export function addSpend(permitId, amount) {
  if (!amount) return null;
  db.prepare('UPDATE permits SET spent = spent + ? WHERE id = ?').run(amount, permitId);
  // The running total moved, so the chain has to say so.
  //
  // The spend counter is a denormalised cache of what the chain already
  // implies, so without an entry here an auditor could not tell a legitimate
  // increment from an out-of-band edit that lowered the counter to make room
  // under the cap. The entry carries the cumulative spend AFTER this call,
  // which is what makes such an edit detectable.
  const row = db.prepare('SELECT spent, spend_cap, currency FROM permits WHERE id = ?').get(permitId);
  if (!row) return null;
  const spendAfter = Number(row.spent);
  const spendCap = Number(row.spend_cap);
  // If the OBSERVED cost pushed the total past the cap, then the cap was
  // breached. The spend is still recorded - it happened, and the receipt
  // already refers to it - but the breach is stated in the chain instead of
  // being left for a reader to infer from the numbers. This is the case
  // where the node charged more than the operator declared, which is
  // exactly what a spend cap exists to make visible.
  const capExceeded = spendCap > 0 && spendAfter > spendCap;
  audit('permit.spend', 'attestor', {
    permitId,
    amount: Number(amount),
    spendAfter,
    spendCap,
    currency: row.currency ?? null,
    capExceeded,
  });
  return spendAfter;
}

// ---------------------------------------------------------------------------
// Outcomes + attestations
// ---------------------------------------------------------------------------

function rowToOutcome(row) {
  if (!row) return null;
  return {
    id: row.id,
    agentId: row.agent_id,
    permitId: row.permit_id,
    nodeLicence: row.node_licence,
    aimSlot: row.aim_slot,
    endpoint: row.endpoint,
    method: row.method,
    requestHash: row.request_hash,
    resultHash: row.result_hash,
    priceDeclared: row.price_declared,
    priceCharged: row.price_charged,
    currency: row.currency,
    txId: row.tx_id,
    attestation: JSON.parse(row.attestation),
    witness: JSON.parse(row.attestation)?.payload?.witness ?? { mode: 'buyer', nodeLicence: null, declared: false },
    paymentRequired: !!row.payment_required,
    createdAt: row.created_at,
    chainHash: row.chain_hash,
  };
}

/**
 * Build the canonical payload that gets signed.
 *
 * The payload is exactly the claim being attested. Nothing else goes in it,
 * because everything else in it is something a verifier would have to trust
 * the issuer about.
 */
export function buildAttestationPayload(outcome, identity) {
  return {
    version: 1,
    outcomeId: outcome.id,
    agentId: outcome.agentId,
    permitId: outcome.permitId ?? null,
    nodeLicence: outcome.nodeLicence ?? null,
    aimSlot: outcome.aimSlot ?? null,
    endpoint: outcome.endpoint ?? null,
    method: outcome.method ?? null,
    requestHash: outcome.requestHash ?? null,
    resultHash: outcome.resultHash ?? null,
    priceDeclared: outcome.priceDeclared ?? null,
    priceCharged: outcome.priceCharged ?? null,
    currency: outcome.currency ?? null,
    txId: outcome.txId ?? null,
    witness: outcome.witness ?? { mode: 'buyer', nodeLicence: null, declared: false },
    issuedBy: identity.publicKeyB64,
    signedAt: new Date().toISOString(),
  };
}

export function signPayload(payload, identity) {
  const message = Buffer.from(canonicalJson(payload), 'utf8');
  // Reuse the parsed key when the identity carries one. Re-deriving it per
  // signature works, but a KeyObject built from a malformed DER only fails
  // at SIGN time - so building it once at load time turns a latent fault
  // into an immediate, obvious one.
  const key = identity.privateKeyObject ?? keyObjectFromSeed(identity.privateKey);
  const signature = crypto.sign(null, message, key);
  return {
    payload,
    signature: signature.toString('base64'),
    algorithm: 'Ed25519',
    signedAt: payload.signedAt,
  };
}

/**
 * Verify an attestation.
 *
 * The reason codes are distinct on purpose: "signature_mismatch" means the
 * payload was altered, "unknown_signer" means we do not hold that key, and
 * "chain_broken" means the audit record around it is not intact. Those are
 * three different failures and a verifier that collapses them hides the one
 * that matters.
 */
export function verifyAttestation(attestation) {
  if (!attestation || !attestation.payload || !attestation.signature) {
    return { valid: false, reason: 'malformed', signer: null };
  }
  const payload = attestation.payload;
  const signer = payload.issuedBy ?? null;
  const message = Buffer.from(canonicalJson(payload), 'utf8');
  let ok = false;
  try {
    const pub = crypto.createPublicKey({
      key: Buffer.from(signer, 'base64'),
      format: 'der',
      type: 'spki',
    });
    ok = crypto.verify(null, message, pub, Buffer.from(attestation.signature, 'base64'));
  } catch {
    return { valid: false, reason: 'unknown_signer', signer };
  }
  if (!ok) return { valid: false, reason: 'signature_mismatch', signer };
  const chain = verifyChain();
  if (!chain.ok) return { valid: false, reason: 'chain_broken', signer };
  // A VALID signature tells you the witness signed the claim. It does not
  // tell you what KIND of witness produced it. Report that too, because a
  // buyer-side observation and a node-side self-attestation are not the
  // same kind of evidence even when both signatures check out.
  const witness = payload.witness ?? { mode: 'buyer', nodeLicence: null, declared: false };
  return {
    valid: true,
    reason: 'valid',
    signer,
    witness,
    evidenceKind: witness.mode === 'node'
      ? 'node-side: the operator\'s own instance attesting to what it executed'
      : 'buyer-side: the buyer\'s instance attesting to what the node returned to it',
    caveat: 'The witness role is the signer\'s own declaration. A valid signature proves the signer said it; it does not independently prove the signer is the node it names.',
  };
}

export function createOutcome(input, identity) {
  const id = newId('out');
  const createdAt = nowIso();
  // WHO IS WITNESSING. The deployment role travels with the receipt, so a
  // verifier can tell a buyer's observation of a node from the node's own
  // execution attestation. It is the witness's own declaration, and it says
  // so - it is not a third-party attestation of the witness's identity.
  const witness = {
    mode: input.witnessMode ?? 'buyer',
    nodeLicence: input.witnessNodeLicence ?? null,
    declared: !!input.witnessDeclared,
  };
  const draft = {
    id,
    agentId: input.agentId,
    permitId: input.permitId ?? null,
    nodeLicence: input.nodeLicence ?? null,
    aimSlot: input.aimSlot ?? null,
    endpoint: input.endpoint ?? null,
    method: input.method ?? null,
    requestHash: input.requestHash ?? null,
    resultHash: input.resultHash ?? null,
    priceDeclared: input.priceDeclared ?? null,
    priceCharged: input.priceCharged ?? null,
    currency: input.currency ?? null,
    txId: input.txId ?? null,
    witness,
  };
  const attestation = signPayload(buildAttestationPayload(draft, identity), identity);
  const chain = verifyChain();
  db.prepare(
    `INSERT INTO outcomes (id, agent_id, permit_id, node_licence, aim_slot, endpoint, method,
                           request_hash, result_hash, price_declared, price_charged, currency,
                           tx_id, attestation, payment_required, created_at, chain_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    draft.agentId,
    draft.permitId,
    draft.nodeLicence,
    draft.aimSlot,
    draft.endpoint,
    draft.method,
    draft.requestHash,
    draft.resultHash,
    draft.priceDeclared,
    draft.priceCharged,
    draft.currency,
    draft.txId,
    JSON.stringify(attestation),
    input.paymentRequired ? 1 : 0,
    createdAt,
    chain.head ?? null,
  );
  audit('outcome.attest', 'attestor', {
    outcomeId: id,
    agentId: draft.agentId,
    permitId: draft.permitId,
    nodeLicence: draft.nodeLicence,
    endpoint: draft.endpoint,
    priceDeclared: draft.priceDeclared,
    priceCharged: draft.priceCharged,
  });
  return getOutcome(id);
}

export function getOutcome(id) {
  return rowToOutcome(db.prepare('SELECT * FROM outcomes WHERE id = ?').get(id));
}

export function listOutcomes({ agentId = null, permitId = null, nodeLicence = null, limit = 200 } = {}) {
  const clauses = [];
  const params = [];
  if (agentId) { clauses.push('agent_id = ?'); params.push(agentId); }
  if (permitId) { clauses.push('permit_id = ?'); params.push(permitId); }
  if (nodeLicence) { clauses.push('node_licence = ?'); params.push(nodeLicence); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(limit);
  return db
    .prepare(`SELECT * FROM outcomes ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params)
    .map(rowToOutcome);
}

// ---------------------------------------------------------------------------
// Price declarations + reconciliation
// ---------------------------------------------------------------------------

export function declarePrice({ nodeLicence, aimSlot, endpoint, declaredPrice, currency = 'USDC' }) {
  const id = newId('prc');
  db.prepare(
    `INSERT INTO price_declarations (id, node_licence, aim_slot, endpoint, declared_price, currency, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, nodeLicence, aimSlot, endpoint, declaredPrice, currency, nowIso());
  audit('price.declare', 'attestor', { id, nodeLicence, aimSlot, endpoint, declaredPrice, currency });
  return getPriceDeclaration(id);
}

function rowToPriceDeclaration(row) {
  if (!row) return null;
  return {
    id: row.id,
    nodeLicence: row.node_licence,
    aimSlot: row.aim_slot,
    endpoint: row.endpoint,
    declaredPrice: row.declared_price,
    currency: row.currency,
    createdAt: row.created_at,
  };
}

export function getPriceDeclaration(id) {
  return rowToPriceDeclaration(db.prepare('SELECT * FROM price_declarations WHERE id = ?').get(id));
}

export function listPriceDeclarations({ nodeLicence = null, aimSlot = null, endpoint = null } = {}) {
  const clauses = [];
  const params = [];
  if (nodeLicence) { clauses.push('node_licence = ?'); params.push(nodeLicence); }
  if (aimSlot !== null && aimSlot !== undefined) { clauses.push('aim_slot = ?'); params.push(aimSlot); }
  if (endpoint) { clauses.push('endpoint = ?'); params.push(endpoint); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM price_declarations ${where} ORDER BY created_at DESC`)
    .all(...params)
    .map(rowToPriceDeclaration);
}

/**
 * The DECLARED price for one exact node licence + slot + endpoint.
 *
 * The licence must match EXACTLY. A null licence matches NOTHING, because a
 * receipt reconciled against some other node's declared price is worse than
 * an unreconciled receipt: it would report that the price matched what was
 * declared, about a node it never spoke to.
 */
export function latestDeclaredPrice({ nodeLicence, aimSlot, endpoint }) {
  if (!nodeLicence) return null;
  const rows = db
    .prepare(
      `SELECT * FROM price_declarations
        WHERE node_licence = ? AND aim_slot = ? AND endpoint = ?
        ORDER BY created_at DESC LIMIT 1`,
    )
    .all(nodeLicence, aimSlot, endpoint);
  return rowToPriceDeclaration(rows[0] ?? null);
}

/**
 * Reconcile an observed price against the declared one.
 *
 * A tolerance of 0 by default: `price_per_outcome` is a declared price, and
 * charging more than the declaration is the thing this check exists to catch.
 */
export function reconcilePrice({ nodeLicence, aimSlot, endpoint, observed, tolerancePct = 0 }) {
  const declared = latestDeclaredPrice({ nodeLicence, aimSlot, endpoint });
  if (!declared) {
    return {
      match: false,
      declaredPrice: null,
      observedPrice: observed ?? null,
      currency: null,
      tolerancePct,
      status: 'unverified',
    };
  }
  if (observed === null || observed === undefined) {
    return {
      match: false,
      declaredPrice: declared.declaredPrice,
      observedPrice: null,
      currency: declared.currency,
      tolerancePct,
      status: 'unverified',
    };
  }
  const tolerance = declared.declaredPrice * (tolerancePct / 100);
  const delta = observed - declared.declaredPrice;
  let status;
  if (Math.abs(delta) <= tolerance) status = 'match';
  else if (delta > 0) status = 'overcharge';
  else status = 'undercharge';
  return {
    match: status === 'match',
    declaredPrice: declared.declaredPrice,
    observedPrice: observed,
    currency: declared.currency,
    tolerancePct,
    status,
  };
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

/**
 * Record a heartbeat from an install.
 *
 * `activeDays` counts DISTINCT calendar days seen, not elapsed hours, because
 * the Mosaic rule is about a human who KEEPS USING the product - a single
 * install open for a week is one retained human, not seven.
 */
export function touchRetention(installId, userRef = null) {
  const today = new Date().toISOString().slice(0, 10);
  const existing = db.prepare('SELECT * FROM retention WHERE install_id = ?').get(installId);
  if (!existing) {
    db.prepare(
      'INSERT INTO retention (install_id, user_ref, first_seen_at, last_seen_at, active_days) VALUES (?, ?, ?, ?, ?)',
    ).run(installId, userRef, nowIso(), nowIso(), 1);
  } else {
    const lastDay = existing.last_seen_at.slice(0, 10);
    const activeDays = lastDay === today ? existing.active_days : existing.active_days + 1;
    db.prepare('UPDATE retention SET last_seen_at = ?, active_days = ?, user_ref = COALESCE(?, user_ref) WHERE install_id = ?')
      .run(nowIso(), activeDays, userRef, installId);
  }
  return retentionDetail(installId);
}

export function retentionDetail(installId) {
  const row = db.prepare('SELECT * FROM retention WHERE install_id = ?').get(installId);
  if (!row) return null;
  const days = Math.max(1, Math.floor((Date.now() - Date.parse(row.first_seen_at)) / 86400000) + 1);
  return {
    installId: row.install_id,
    userRef: row.user_ref,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    daysActive: days,
    activeDays: row.active_days,
    retained: row.active_days >= 2,
  };
}

export function retentionSummary() {
  const rows = db.prepare('SELECT * FROM retention').all();
  const detail = rows.map((row) => {
    const days = Math.max(1, Math.floor((Date.now() - Date.parse(row.first_seen_at)) / 86400000) + 1);
    return {
      installId: row.install_id,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
      daysActive: days,
      activeDays: row.active_days,
      retained: row.active_days >= 2,
    };
  });
  const retainedInstalls = detail.filter((d) => d.retained).length;
  return {
    installs: detail.length,
    retainedInstalls,
    licencesPotential: retainedInstalls * 1024,
    detail,
  };
}

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

/**
 * Issue an API key.
 *
 * Only the SHA-256 of the secret is stored, so a copy of the database does
 * not yield a usable credential. The plaintext is returned exactly once, to
 * the caller that asked for it.
 */
export function issueApiKey(label) {
  const secret = `att_${crypto.randomBytes(24).toString('hex')}`;
  const id = newId('key');
  const prefix = secret.slice(0, 12);
  db.prepare(
    'INSERT INTO api_keys (id, label, key_hash, prefix, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(id, label, sha256(secret), prefix, nowIso());
  audit('key.issue', 'attestor', { keyId: id, label, prefix });
  return { id, key: secret, prefix, label, createdAt: nowIso() };
}

/**
 * Register an ALREADY-MINTED secret into the key store.
 *
 * Used for the bootstrap key: the secret is created by the file bootstrap
 * rather than by issueApiKey, but it must still be checked against the same
 * table as every other credential.
 */
export function registerApiKey(label, secret) {
  const id = newId('key');
  const prefix = secret.slice(0, 12);
  db.prepare(
    'INSERT INTO api_keys (id, label, key_hash, prefix, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(id, label, sha256(secret), prefix, nowIso());
  audit('key.register', 'attestor', { keyId: id, label, prefix });
  return { id, key: secret, prefix, label, createdAt: nowIso() };
}

/**
 * Check a presented secret against the key store.
 *
 * The comparison is by hash, so the stored value is never compared to a
 * live secret in plaintext.
 */
export function verifyApiKey(secret) {
  if (!secret || typeof secret !== 'string') return null;
  const row = db
    .prepare('SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL')
    .get(sha256(secret));
  if (!row) return null;
  return { id: row.id, label: row.label, prefix: row.prefix, createdAt: row.created_at };
}

/**
 * Find a key row by hash REGARDLESS of whether it was revoked.
 *
 * This exists so the bootstrap path can tell "this secret has never been in
 * the store" apart from "this secret is in the store but was revoked".
 * verifyApiKey cannot make that distinction, because it filters revoked
 * rows out - which is correct for authorisation but wrong for deciding
 * whether to seed the store.
 */
export function findApiKeyByHash(secret) {
  if (!secret || typeof secret !== 'string') return null;
  const row = db.prepare('SELECT id FROM api_keys WHERE key_hash = ?').get(sha256(secret));
  return row ? { id: row.id } : null;
}

/**
 * Fold the write-ahead log back into the main database file.
 *
 * Attestor runs SQLite in WAL mode, so recent writes live in
 * data/attestor.db-wal until a checkpoint happens. Without one, copying
 * data/attestor.db on its own captures a database with NO TABLES AT ALL and
 * the entire audit chain appears to have vanished. For an evidence product
 * that is the worst possible failure mode.
 *
 * PASSIVE is the default because it never blocks a reader or a writer, so
 * it is safe to call on the write path. TRUNCATE additionally resets the
 * WAL file and is used when the service stops.
 *
 * A failure is reported rather than swallowed: a checkpoint that did not
 * happen means the main file lags, and the operator should know.
 */
const CHECKPOINT_MODES = new Set(['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE']);
export function checkpoint(mode = 'PASSIVE') {
  const m = CHECKPOINT_MODES.has(mode) ? mode : 'PASSIVE';
  try {
    const result = db.prepare(`PRAGMA wal_checkpoint(${m})`).get();
    if (result && result.busy) {
      console.warn('[attestor] checkpoint was busy - the main database file may lag the write-ahead log.');
    }
    return result ?? { busy: 0, log: 0, checkpointed: 0 };
  } catch (err) {
    console.warn(
      `[attestor] checkpoint failed (${err?.message ?? err}) - the main database file may lag the write-ahead log.`,
    );
    return null;
  }
}

export function revokeApiKey(id) {
  const row = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id);
  if (!row) return null;
  db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(nowIso(), id);
  audit('key.revoke', 'attestor', { keyId: id, label: row.label });
  return { id, label: row.label, prefix: row.prefix, revokedAt: nowIso() };
}

export function listApiKeys() {
  return db
    .prepare('SELECT id, label, prefix, revoked_at, created_at FROM api_keys ORDER BY created_at DESC')
    .all()
    .map((row) => ({
      id: row.id,
      label: row.label,
      prefix: row.prefix,
      revoked: !!row.revoked_at,
      revokedAt: row.revoked_at,
      createdAt: row.created_at,
    }));
}

// ---------------------------------------------------------------------------
// Aggregates
// ---------------------------------------------------------------------------

export function counts() {
  const one = (sql) => db.prepare(sql).get().n;
  return {
    agents: one('SELECT COUNT(*) n FROM agents'),
    permits: one('SELECT COUNT(*) n FROM permits'),
    activePermits: one("SELECT COUNT(*) n FROM permits WHERE status = 'active'"),
    outcomes: one('SELECT COUNT(*) n FROM outcomes'),
    priceDeclarations: one('SELECT COUNT(*) n FROM price_declarations'),
    installs: one('SELECT COUNT(*) n FROM retention'),
  };
}
