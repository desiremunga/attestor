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
import { AsyncLocalStorage } from 'node:async_hooks';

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

-- THE OPERATOR'S EVIDENCE-CLASS DECLARATION.
--
-- This database holds two kinds of activity that look identical on the
-- wire: the real operator running the product, and TEST activity - probes,
-- harnesses, verifiers - that leaves the same shape of records behind. A
-- console that shows both without saying which is which cannot be read.
--
-- The class is therefore an EXPLICIT DECLARATION by the operator, stored
-- here with the reason, the credential that made the declaration and the
-- time it was made. It is never inferred from a credential's NAME: a label
-- such as "mcp-integration" says nothing about whether the activity behind
-- it was a test or real work, and guessing from the spelling puts a wrong
-- label on evidence.
--
-- Two subjects can be declared:
--   'credential' - api_keys.id, the STABLE key id;
--   'agent'      - agents.id.
--
-- THE SUBJECT ID IS AN ID, NEVER A LABEL.
--
-- A label is a name, and a name can be taken again: a credential is
-- revoked and a new one is issued with the same label. A declaration
-- keyed on the label would then silently reclassify the OLD credential's
-- evidence, because the new credential would answer to the same name. The
-- key id is stable, so a declaration stays with the credential it was
-- made for.
--
-- A record with no declaration is 'unclassified'. That is a real answer,
-- not a zero: it means nobody has said yet what this evidence is.
--
-- Nothing here rewrites history. The chain's own rows are untouched; the
-- class of an entry is DERIVED at read time from the credential that made
-- it, and every change to a declaration is itself an audited entry.

CREATE TABLE IF NOT EXISTS evidence_classes (
  subject_type TEXT NOT NULL,         -- 'credential' | 'agent'
  subject_id   TEXT NOT NULL,         -- api_keys.id or agents.id - NEVER a label
  class        TEXT NOT NULL,         -- 'production' | 'testing'
  note         TEXT,                  -- why the operator declared it
  set_by       TEXT,                  -- the credential that made the declaration
  set_at       TEXT NOT NULL,
  PRIMARY KEY (subject_type, subject_id)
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

-- THE HEAD OF THE CHAIN IS ANCHORED OUTSIDE THE CHAIN.
--
-- A hash chain proves that no EARLIER row was edited. It cannot, on its own,
-- prove that no LATER row was DELETED: deleting the tail leaves a shorter
-- chain whose links all still verify, and rewriting every row from the
-- beginning leaves a chain that verifies perfectly.
--
-- So the head of the chain - the number of entries and the hash of the last
-- one - is recorded here, in a table the chain does not contain. The re-walk
-- compares what it finds against this anchor, so a truncated or fully
-- rewritten chain is reported as broken instead of as healthy.
--
-- The anchor is written in the SAME transaction as the row it describes, so
-- the two can never disagree about a legitimate write.
CREATE TABLE IF NOT EXISTS audit_anchor (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  entries     INTEGER NOT NULL,
  head_hash   TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
`;

db.exec(SCHEMA);

// ONE ROW PER SECRET.
//
// The key store is the authorisation list, so two rows carrying the same
// key hash are two live copies of one credential. The unique index makes
// that impossible. It is created separately, and defensively, because a
// database created before this constraint may already hold duplicates - in
// that case the index is skipped and the duplicate registration path above
// keeps new writes clean.
try {
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);');
} catch {
  // Pre-existing duplicates: the register path refuses to add another.
}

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
          // THE PUBLISHED PUBLIC KEY IS DERIVED FROM THE PRIVATE KEY.
          //
          // The identity file also carries a public key, and it used to be
          // published verbatim. If that field did not match the seed beside
          // it, the service would sign with one key and advertise another -
          // every receipt it produced would look forged. The key is derived
          // from the seed, and the stored copy is only a record of it.
          const derived = crypto
            .createPublicKey(privateKey)
            .export({ type: 'spki', format: 'der' })
            .toString('base64');
          if (parsed.publicKey !== derived) {
            // Keep the file honest: rewrite the mismatched public key so
            // the record on disk matches the key actually in use.
            try {
              fs.writeFileSync(
                IDENTITY_FILE,
                `${JSON.stringify({ ...parsed, publicKey: derived }, null, 2)}\n`,
                'utf8',
              );
            } catch {
              // The derived key is still the one that is used.
            }
          }
          return {
            privateKey: seed,
            privateKeyObject: privateKey,
            publicKeyB64: derived,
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
  // UNDEFINED IS NOT A JSON VALUE.
  //
  // JSON.stringify(undefined) returns undefined, NOT the string 'undefined'.
  // Interpolating that into a template literal produced the text
  // "undefined" inside the audit detail - which is not valid JSON, so the
  // detail column held unparseable text and the row could not be read back.
  // An absent value is canonically null.
  if (value === undefined) return 'null';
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
 * WHO PERFORMED THE MUTATION.
 *
 * An audit chain that records only WHAT happened cannot answer the first
 * question anyone asks of it: who did it? Every entry used to be written
 * with the actor hardcoded to "attestor", so a chain entry could not
 * distinguish the bootstrap operator from the MCP integration from the
 * renderer - and an unexplained change was, in practice, unanswerable.
 *
 * The acting identity is carried in an AsyncLocalStorage context, because
 * the mutation functions in this file are called from deep inside the
 * request handler and threading an actor through every one of them would
 * put the attribution burden on every call site, where it would eventually
 * be forgotten.
 *
 * The context holds TWO things, and they are not equally trustworthy:
 *
 *   actor         The API key LABEL, verified by hash against the key
 *                 store. This is the attested identity.
 *   callerAgentId The X-Agent-Id header, which is a CLIENT CLAIM. It is
 *                 recorded because it is useful, and named "callerAgentId"
 *                 so nobody mistakes a self-asserted string for a verified
 *                 identity.
 *
 * A mutation performed outside a request - the service starting, for
 * instance - has no context and is recorded as "attestor", which is the
 * service itself rather than any client.
 */
const actorContext = new AsyncLocalStorage();

/**
 * Run `fn` with a verified acting identity attached.
 */
export function withActor(actor, callerAgentId, fn) {
  return actorContext.run({ actor, callerAgentId: callerAgentId || null }, fn);
}

/**
 * Append one entry to the hash-linked audit chain.
 *
 * The chain hash covers the previous hash, so the chain is a linked list of
 * content hashes: changing entry N invalidates N+1, N+2, ... every one.
 */
export function audit(action, actor, detail = {}) {
  // A request-scoped identity OVERRIDES the caller's generic actor. The
  // context is set by the authentication middleware, so it is set exactly
  // when - and only when - a credential was actually verified.
  const ctx = actorContext.getStore();
  const effectiveActor = ctx?.actor || actor;
  const effectiveDetail = ctx?.callerAgentId
    ? { ...detail, callerAgentId: ctx.callerAgentId }
    : detail;
  // THE APPEND IS ONE TRANSACTION.
  //
  // Reading the last row and inserting the next one are two statements, and
  // between them another writer can read the same previous hash and append
  // its own row - which forks the chain: two rows share a prev_hash and the
  // walk breaks at a point where nothing was actually tampered with. An
  // IMMEDIATE transaction takes the write lock before the read, so the
  // previous hash and the insert that depends on it are one atomic step.
  //
  // The anchor is written in the same transaction, so the anchor can never
  // describe a row that was not committed.
  const ts = nowIso();
  const detailJson = canonicalJson(effectiveDetail);
  let hash = null;
  let prevHash = 'genesis';
  db.exec('BEGIN IMMEDIATE');
  try {
    const prev = lastChainRow();
    prevHash = prev ? prev.hash : 'genesis';
    hash = sha256(`${prevHash}\n${ts}\n${action}\n${effectiveActor}\n${detailJson}`);
    db.prepare(
      'INSERT INTO audit (ts, action, actor, detail, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(ts, action, effectiveActor, detailJson, prevHash, hash);
    const entries = db.prepare('SELECT COUNT(*) n FROM audit').get().n;
    db.prepare(
      `INSERT INTO audit_anchor (id, entries, head_hash, updated_at) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET entries = excluded.entries,
                                    head_hash = excluded.head_hash,
                                    updated_at = excluded.updated_at`,
    ).run(entries, hash, ts);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* the transaction was already closed */ }
    throw err;
  }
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
  return { ts, action, actor: effectiveActor, detail: effectiveDetail, prevHash, hash };
}

/**
 * Re-walk the chain and report the first break.
 *
 * `ok: false` with `brokenAt` is the signal that the record was tampered with.
 */
/**
 * The audit chain, newest first, with the evidence class of each entry.
 *
 * The class is DERIVED, not stored on the row: an entry is classified by
 * the credential that made it, and that credential's class is an operator
 * declaration held elsewhere. The chain's own rows are never touched, so
 * the historical entries written before attribution existed keep their
 * original generic actor and are simply 'unclassified' - they are not
 * retro-fitted with a credential nobody can prove made them.
 *
 * An entry made by the SERVICE itself (actor 'attestor', with no
 * credential behind it) is also 'unclassified'. Saying "this was the
 * service" is not the same as saying "this was a test", and the class
 * vocabulary must not blur that.
 */
/**
 * How many chain entries fall in each evidence class.
 *
 * The counts are over the WHOLE chain, not over the page the caller
 * loaded. A panel that divides the entries it happens to have loaded by
 * the total reports a share of a slice as if it were a share of the
 * population, so the denominator is computed here, by the service, over
 * every entry.
 */
export function evidenceClassCounts() {
  const rows = db
    .prepare(
      `WITH classified AS (
         SELECT ${AUDIT_CLASS_SQL} AS evidence_class FROM audit a
       )
       SELECT evidence_class, COUNT(*) AS n FROM classified GROUP BY evidence_class`,
    )
    .all();
  const counts = { production: 0, testing: 0, unclassified: 0 };
  for (const row of rows) {
    if (Object.prototype.hasOwnProperty.call(counts, row.evidence_class)) {
      counts[row.evidence_class] = row.n;
    }
  }
  counts.total = counts.production + counts.testing + counts.unclassified;
  return counts;
}

export function listAudit({ limit = 200, action = null, evidenceClass = null } = {}) {
  const params = [];
  // THE CLASS FILTER IS APPLIED IN SQL, BEFORE THE LIMIT.
  //
  // Filtering after the limit is a quiet lie: "show me the testing
  // entries" would return the testing entries that happen to be inside
  // the newest 200 rows, and report a short list as though it were the
  // whole population. The class is derived from the credential that made
  // the entry, so it is derived in the query and the limit applies to the
  // rows that actually match.
  const classExpr = AUDIT_CLASS_SQL;
  // The class filter is applied INSIDE the CTE, not in the outer query.
  //
  // The outer query only sees the CTE's OUTPUT columns, so a filter
  // written there would reference `ec.class` and `a.actor`, which are not
  // in scope - the statement fails outright. Filtering inside the CTE is
  // also what makes the filter apply BEFORE the limit: the limit then
  // bounds the rows that actually match, instead of the matching rows
  // that happen to sit inside the newest page.
  const inner = [];
  if (action !== null && action !== undefined && action !== '') {
    inner.push('a.action = ?');
    params.push(action);
  }
  if (evidenceClass !== null && evidenceClass !== undefined && evidenceClass !== '') {
    inner.push(`(${classExpr}) = ?`);
    params.push(evidenceClass);
  }
  const where = inner.length ? `WHERE ${inner.join(' AND ')}` : '';
  params.push(limit);
  const rows = db
    .prepare(
      `WITH classified AS (
         SELECT a.*, ${classExpr} AS evidence_class
           FROM audit a
         ${where}
       )
       SELECT * FROM classified ORDER BY seq DESC LIMIT ?`,
    )
    .all(...params);
  return rows.map((row) => {
    const actor = row.actor;
    const label = typeof actor === 'string' && actor.startsWith('key:') ? actor.slice(4) : null;
    return {
      seq: row.seq,
      ts: row.ts,
      action: row.action,
      actor,
      detail: JSON.parse(row.detail || '{}'),
      prevHash: row.prev_hash,
      hash: row.hash,
      evidenceClass: row.evidence_class,
      // The credential label the class was derived from, or null when the
      // entry carries no credential (a service-level mutation, or a
      // legacy entry written before attribution existed).
      credentialLabel: label,
    };
  });
}

export function verifyChain() {
  const rows = db.prepare('SELECT * FROM audit ORDER BY seq ASC').all();
  let prevHash = 'genesis';
  for (const row of rows) {
    const expected = sha256(
      `${prevHash}\n${row.ts}\n${row.action}\n${row.actor}\n${row.detail}`,
    );
    if (row.prev_hash !== prevHash || row.hash !== expected) {
      return { ok: false, entries: rows.length, brokenAt: row.seq, reason: 'row_altered' };
    }
    prevHash = row.hash;
  }
  // THE ANCHOR CATCHES WHAT THE WALK CANNOT.
  //
  // Every link above verified, and the chain can still be wrong: rows
  // deleted from the END leave a shorter chain that verifies perfectly, and
  // a chain rewritten from the beginning verifies perfectly too. The anchor
  // records how many entries there were and what the last hash was; if the
  // walk disagrees with it, something was removed or replaced.
  const anchor = db.prepare('SELECT entries, head_hash FROM audit_anchor WHERE id = 1').get();
  if (anchor) {
    if (Number(anchor.entries) !== rows.length) {
      return {
        ok: false,
        entries: rows.length,
        brokenAt: null,
        reason: 'chain_truncated',
        expectedEntries: Number(anchor.entries),
        actualEntries: rows.length,
      };
    }
    if (anchor.head_hash !== prevHash) {
      return {
        ok: false,
        entries: rows.length,
        brokenAt: null,
        reason: 'chain_rewritten',
        expectedHead: anchor.head_hash,
        actualHead: prevHash,
      };
    }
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
    evidenceClass: evidenceClassForSubject('agent', row.id) ?? 'unclassified',
  };
}

/*
 * RETIRING AN AGENT.
 *
 * Evidence is never deleted. A permit with evidence is revoked, not
 * removed, and an outcome is never touched. But that leaves a hole in the
 * lifecycle: an agent that holds evidence can never be deleted, so it sits
 * in the agent list forever, still ACTIVE, still able to be issued new
 * permits - even after its operator has finished with it.
 *
 * The schema already carried a `suspended` status and the permit check
 * already honoured it (`agent.status !== 'active'` refuses a permit), but
 * NOTHING could ever set it. The column was a promise the code did not
 * keep.
 *
 * So suspension is the explicit, audited way to retire an agent that has
 * evidence: it keeps every record, it stops the agent authorising
 * anything, and it is reversible.
 */
export function setAgentStatus(id, status) {
  if (!['active', 'suspended'].includes(status)) {
    throw new Error(`status must be active or suspended, not "${status}".`);
  }
  const agent = getAgent(id);
  if (!agent) return null;
  if (agent.status === status) return agent;
  db.prepare('UPDATE agents SET status = ? WHERE id = ?').run(status, id);
  audit('agent.status', 'attestor', {
    agentId: id,
    name: agent.name,
    from: agent.status,
    to: status,
  });
  return getAgent(id);
}

export function listAgents({ evidenceClass = null } = {}) {
  const params = [];
  const clauses = [];
  // The class filter applies BEFORE the limit, so it bounds the rows that
  // actually match instead of the matching rows that happen to sit inside
  // the newest page.
  if (evidenceClass !== null && evidenceClass !== undefined && evidenceClass !== '') {
    clauses.push(`COALESCE((
      SELECT ec.class FROM evidence_classes ec
       WHERE ec.subject_type = 'agent' AND ec.subject_id = a.id
    ), 'unclassified') = ?`);
    params.push(evidenceClass);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(200);
  return db
    .prepare(`SELECT a.* FROM agents a ${where} ORDER BY a.created_at DESC LIMIT ?`)
    .all(...params)
    .map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      publicKey: row.public_key,
      status: row.status,
      createdAt: row.created_at,
      // The class of the agent is what classifies the evidence it holds:
      // its permits and outcomes carry the same class, so a console can
      // separate a test agent's records from a real operator's records
      // without the operator having to classify each record.
      evidenceClass: evidenceClassForSubject('agent', row.id) ?? 'unclassified',
    }));
}

// ---------------------------------------------------------------------------
// Permits
// ---------------------------------------------------------------------------

/**
 * The class of the agent a record belongs to.
 *
 * A permit and an outcome are evidence ABOUT an agent's authority, so they
 * carry that agent's class. This is what lets a console separate a test
 * agent's records from a real operator's records by filtering on one field
 * instead of by guessing who created them.
 */
function agentEvidenceClass(agentId) {
  if (!agentId) return 'unclassified';
  return evidenceClassForSubject('agent', agentId) ?? 'unclassified';
}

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
    evidenceClass: agentEvidenceClass(row.agent_id),
  };
}

export function createPermit(input) {
  // THE PARENT MUST EXIST.
  //
  // The API checks that the agent exists before issuing a permit, but the
  // storage layer accepted an agent id that was never registered - so a
  // permit could name an authority that does not exist.
  if (!getAgent(input.agentId)) {
    throw new Error(`No agent "${input.agentId}".`);
  }
  // THE LIFECYCLE FIELDS ARE CHECKED BEFORE THEY ARE STORED.
  //
  // A permit with a broken expiry timestamp or a negative cap is stored as
  // written and then read back as "no cap" and "never expires". The API
  // validates these too; this is the storage-level backstop.
  const cap = Number(input.spendCap ?? 0);
  if (!Number.isFinite(cap) || cap < 0) {
    throw new Error('A spend cap must be zero or more.');
  }
  if (!Number.isFinite(Date.parse(input.expiryAt))) {
    throw new Error('A permit expiry must be a readable date.');
  }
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

export function listPermits({ agentId = null, status = null, evidenceClass = null, limit = 200 } = {}) {
  const clauses = [];
  const params = [];
  // AN EMPTY FILTER IS A FILTER.
  //
  // `if (agentId)` treated an empty string as "no filter at all", so a
  // caller who asked for agent '' got EVERY permit. The presence check is
  // now explicit, so an empty value filters for the empty value.
  if (agentId !== null && agentId !== undefined) { clauses.push('p.agent_id = ?'); params.push(agentId); }
  if (status !== null && status !== undefined) { clauses.push('p.status = ?'); params.push(status); }
  // A permit inherits its AGENT's class, so the filter reads the agent's
  // declaration - applied in SQL, BEFORE the limit.
  if (evidenceClass !== null && evidenceClass !== undefined && evidenceClass !== '') {
    clauses.push(`COALESCE((
      SELECT ec.class FROM evidence_classes ec
       WHERE ec.subject_type = 'agent' AND ec.subject_id = p.agent_id
    ), 'unclassified') = ?`);
    params.push(evidenceClass);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(limit);
  return db
    .prepare(`SELECT p.* FROM permits p ${where} ORDER BY p.issued_at DESC LIMIT ?`)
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
  // AN UNREADABLE EXPIRY IS AN EXPIRED PERMIT.
  //
  // Date.parse returns NaN for a date it cannot read, and every comparison
  // with NaN is false - so a permit with a broken expiry timestamp looked
  // like it had NOT expired, and stayed live forever.
  const expiry = Date.parse(permit.expiryAt);
  if (!Number.isFinite(expiry)) {
    return { permitted: false, reason: 'invalid_expiry', permit, spent: permit.spent, remaining: remainingOf(permit) };
  }
  if (expiry <= Date.now()) {
    return { permitted: false, reason: 'expired', permit, spent: permit.spent, remaining: remainingOf(permit) };
  }
  // A CAP THAT IS NOT A NUMBER IS NOT AN UNLIMITED PERMIT.
  //
  // The cap is tested with `spendCap > 0`, so a negative or broken cap
  // reads as "no cap at all" - the opposite of what a broken value should
  // mean. It denies instead.
  const cap = Number(permit.spendCap);
  if (!Number.isFinite(cap) || cap < 0) {
    return { permitted: false, reason: 'invalid_permit', permit, spent: permit.spent, remaining: null };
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
  // A SCOPE GRANTS WHAT IT NAMES, AND NOTHING ELSE.
  //
  // A GET needs 'read'; anything else needs 'write'. A scope of ['read']
  // does NOT grant writes.
  //
  // The old rule was "a scope containing a non-verb entry grants
  // EVERYTHING". That made one unrecognised entry - a typo, or any unknown
  // word - silently widen a read-only permit into a full-access one, and an
  // EMPTY scope granted everything as well. The grant is now explicit: the
  // verb the action needs, or a known action capability. An entry nobody
  // recognises grants nothing at all.
  const ACTION_CAPABILITIES = new Set(['predict', 'call']);
  const wanted = method === 'GET' || method === 'HEAD' ? 'read' : 'write';
  const verbs = scope.filter((s) => s === 'read' || s === 'write');
  const hasAction = scope.some((s) => ACTION_CAPABILITIES.has(s));
  if (!verbs.includes(wanted) && !(wanted === 'write' && hasAction)) {
    return { permitted: false, reason: 'scope_mismatch', permit, spent: permit.spent, remaining: remainingOf(permit) };
  }
  return { permitted: true, reason: 'granted', permit, spent: permit.spent, remaining: remainingOf(permit) };
}

function remainingOf(permit) {
  if (!permit.spendCap || permit.spendCap <= 0) return null;
  return Math.max(0, permit.spendCap - permit.spent);
}

export function addSpend(permitId, amount, { recordBreach = false } = {}) {
  // THE AMOUNT MUST BE A REAL, NON-NEGATIVE NUMBER.
  //
  // A negative amount would LOWER the cumulative spend, handing the permit
  // headroom back, and a non-finite amount would poison the running total.
  // The counter is a cache of what the chain already implies, so it may
  // only move FORWARD, by a real number.
  const value = Number(amount);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error('A spend amount must be a finite number of zero or more.');
  }
  if (value === 0) return null;
  // THE CAP IS ENFORCED HERE, AT THE STORAGE LAYER.
  //
  // The cap was only tested in the HTTP path, before the node was called.
  // Any other caller of this function - or a change to the route that
  // forgot the pre-check - could push the running total past the cap, and
  // the counter would simply record the overspend as if it were fine.
  //
  // A caller that is recording a cost that ALREADY happened - the node
  // charged more than the operator declared - says so explicitly with
  // recordBreach. That call is recorded and flagged in the chain; it is
  // not a authorisation, it is a record of a breach.
  const before = db.prepare('SELECT spent, spend_cap FROM permits WHERE id = ?').get(permitId);
  if (!before) throw new Error(`No permit "${permitId}".`);
  const cap = Number(before.spend_cap);
  if (!Number.isFinite(cap) || cap < 0) {
    throw new Error('The permit carries an unusable spend cap.');
  }
  if (cap > 0 && Number(before.spent) + value > cap && !recordBreach) {
    throw new Error(
      `Adding ${value} would take the spend past the cap of ${cap}.`,
    );
  }
  db.prepare('UPDATE permits SET spent = spent + ? WHERE id = ?').run(value, permitId);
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
    amount: value,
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
  const outcome = {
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
    evidenceClass: agentEvidenceClass(row.agent_id),
  };
  // THE API OWNS THE PRICE VERDICT.
  //
  // The price status of a receipt is not a display detail - it depends on
  // the tolerance the operator declared and on the LATEST declaration for
  // that node, slot and endpoint. The add-on used to recompute it locally
  // and could disagree with the service. The verdict is computed here,
  // with the service's own reconciliation, and published on the row.
  // The verdict is derived from the prices RECORDED ON THIS RECEIPT, not
  // from the current declaration: an operator who changes a declared price
  // later must not silently relabel an old receipt. The tolerance is the
  // one the service reconciled with (zero), so this is the same verdict
  // the call produced at the time.
  const declaredOnRecord = outcome.priceDeclared;
  const observedOnRecord = outcome.priceCharged;
  if (declaredOnRecord === null || declaredOnRecord === undefined
      || observedOnRecord === null || observedOnRecord === undefined) {
    outcome.priceStatus = 'unverified';
  } else {
    const deltaOnRecord = Number(observedOnRecord) - Number(declaredOnRecord);
    if (Math.abs(deltaOnRecord) <= 0) outcome.priceStatus = 'match';
    else if (deltaOnRecord > 0) outcome.priceStatus = 'overcharge';
    else outcome.priceStatus = 'undercharge';
  }
  return outcome;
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
export function verifyAttestation(attestation, { expectedSigner = null } = {}) {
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
  // THE SIGNER MUST BE THE ONE THE CALLER EXPECTED.
  //
  // A signature verifies against the key carried inside the payload, so a
  // payload signed by anybody verifies against anybody's key. When the
  // caller knows which signer should have produced this receipt - the
  // service identity that signed it - a different signer is a failure, not
  // a valid signature by an unknown party.
  if (expectedSigner && signer !== expectedSigner) {
    return { valid: false, reason: 'signer_mismatch', signer };
  }
  const chain = verifyChain();
  if (!chain.ok) return { valid: false, reason: 'chain_broken', signer };
  // A VALID signature tells you the witness signed the claim. It does not
  // tell you what KIND of witness produced it. Report that too, because a
  // buyer-side observation and a node-side self-attestation are not the
  // same kind of evidence even when both signatures check out.
  const witness = payload.witness ?? { mode: 'buyer', nodeLicence: null, declared: false };
  // THE WITNESS DECLARATION MUST MAKE SENSE ON ITS OWN.
  //
  // The witness block travels inside the signed payload, so it is
  // authentic - but it could still be nonsense: a 'node' witness that
  // names no node, or a mode that is neither side. A receipt that claims
  // to be a node's own attestation without saying which node is not
  // evidence about any node, so it is reported as invalid rather than
  // valid.
  const witnessMode = witness?.mode ?? null;
  if (witnessMode !== 'buyer' && witnessMode !== 'node') {
    return { valid: false, reason: 'invalid_witness', signer };
  }
  if (witnessMode === 'node' && !witness.nodeLicence) {
    return { valid: false, reason: 'invalid_witness', signer };
  }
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
  // THE PARENT MUST EXIST.
  //
  // A receipt that names an agent, or a permit, that was never created is
  // evidence about nothing. The API checks this too; the storage layer is
  // the backstop.
  if (!getAgent(input.agentId)) {
    throw new Error(`No agent "${input.agentId}".`);
  }
  if (input.permitId) {
    const permit = getPermit(input.permitId);
    if (!permit) throw new Error(`No permit "${input.permitId}".`);
    if (permit.agentId !== input.agentId) {
      throw new Error(`Permit ${input.permitId} was issued to agent ${permit.agentId}, not ${input.agentId}.`);
    }
  }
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

export function listOutcomes({ agentId = null, permitId = null, nodeLicence = null, evidenceClass = null, limit = 200 } = {}) {
  const clauses = [];
  const params = [];
  if (agentId !== null && agentId !== undefined) { clauses.push('o.agent_id = ?'); params.push(agentId); }
  if (permitId !== null && permitId !== undefined) { clauses.push('o.permit_id = ?'); params.push(permitId); }
  if (nodeLicence !== null && nodeLicence !== undefined) { clauses.push('o.node_licence = ?'); params.push(nodeLicence); }
  // An outcome inherits its AGENT's class - filtered in SQL, BEFORE the
  // limit.
  if (evidenceClass !== null && evidenceClass !== undefined && evidenceClass !== '') {
    clauses.push(`COALESCE((
      SELECT ec.class FROM evidence_classes ec
       WHERE ec.subject_type = 'agent' AND ec.subject_id = o.agent_id
    ), 'unclassified') = ?`);
    params.push(evidenceClass);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(limit);
  return db
    .prepare(`SELECT o.* FROM outcomes o ${where} ORDER BY o.created_at DESC LIMIT ?`)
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
      delta: null,
      deltaPct: null,
      note: 'No declared price exists for this node licence, slot and endpoint, so nothing was compared.',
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
      delta: null,
      deltaPct: null,
      note: 'No price was observed, so nothing was compared.',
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
    // THE DIFFERENCE IS REPORTED, NOT LEFT FOR THE READER TO RECOMPUTE.
    delta,
    deltaPct: declared.declaredPrice > 0 ? (delta / declared.declaredPrice) * 100 : null,
    note: 'The delta is observed minus declared, in the declared currency.',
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
  const detail = retentionDetail(installId);
  // THE HEARTBEAT IS A MUTATION, SO IT IS IN THE CHAIN.
  //
  // Retention state is evidence of continued use of the product, and every
  // other mutation in this service creates an audit entry. A heartbeat that
  // changed rows without a chain entry would leave a gap an auditor could
  // read as "nothing happened here".
  audit('retention.heartbeat', 'attestor', {
    installId,
    activeDays: detail?.activeDays ?? null,
  });
  return detail;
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
  // THE SAME SECRET GETS ONE ROW.
  //
  // Two rows with the same key hash are two live copies of one credential:
  // revoking one of them leaves the other working. The row that already
  // holds this secret is returned instead of a second one being inserted.
  const existing = findApiKeyByHash(secret);
  if (existing) {
    return { id: existing.id, key: secret, prefix: secret.slice(0, 12), label, createdAt: nowIso(), existing: true };
  }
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
      // The class is attached to THIS key - to its id, not to its label.
      evidenceClass: evidenceClassForSubject('credential', row.id) ?? 'unclassified',
    }));
}

/**
 * The key that was ACTIVE under a label at a point in time.
 *
 * The audit chain records the actor as "key:<label>", so the label is all
 * the chain carries. But a label can be TAKEN AGAIN: a credential is
 * revoked and a new one is issued with the same name. Resolving the label
 * to whichever key happens to hold it NOW would hand the old credential's
 * evidence to the new credential's class - the exact silent
 * reclassification the id-keyed storage exists to prevent.
 *
 * So the label is resolved through a TIME WINDOW: the key that was alive
 * when the entry was written. `created_at` is when it was issued and
 * `revoked_at` is when it died, so an entry falls inside the window of
 * exactly the key that was serving that label at the time.
 *
 * If the window matches nothing - a label that no key ever held - the
 * answer is null, and the entry stays unclassified rather than being
 * attached to some other credential.
 */
function keyIdForActorAt(actor, ts) {
  if (typeof actor !== 'string' || !actor.startsWith('key:')) return null;
  const label = actor.slice(4);
  if (!label) return null;
  const row = db
    .prepare(
      `SELECT id FROM api_keys
        WHERE label = ?
          AND created_at <= ?
          AND (revoked_at IS NULL OR revoked_at >= ?)
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(label, ts, ts);
  return row ? row.id : null;
}

// ---------------------------------------------------------------------------
// Evidence classes
//
// TWO KINDS OF ACTIVITY LOOK IDENTICAL ON THE WIRE.
//
// The real operator running the product, and TEST activity - probes,
// harnesses, verifiers - leave the same shape of records behind. A console
// that shows both without saying which is which cannot be read, so the
// class is an explicit DECLARATION rather than something inferred.
//
// IT IS NEVER INFERRED FROM A LABEL.
//
// "mcp-integration" does not mean "test" and "bootstrap" does not mean
// "production". A label says which CONSUMER the credential is for, not
// what the operator was doing with it. An operator may well drive a
// production workflow through the MCP integration, and a test harness may
// well hold the bootstrap key. So the class is set, by a person, and it is
// stored with the reason.
//
// HISTORY IS NOT REWRITTEN.
//
// The chain's own rows are untouched. The class of an entry is DERIVED at
// read time from the credential that made it, and every change to a
// declaration is itself an audited entry - so the classification is
// auditable evidence, not an annotation that quietly edits the past.
// ---------------------------------------------------------------------------

/**
 * The class vocabulary. Closed on purpose: an unrecognised class is a
 * client error, not a new category.
 */
export const EVIDENCE_CLASSES = ['production', 'testing'];
export const EVIDENCE_SUBJECT_TYPES = ['credential', 'agent'];

/**
 * The class of the credential named by an audit actor.
 *
 * The actor string is "key:<label>" for an authenticated request and the
 * bare word "attestor" for a service-level mutation with no credential
 * behind it. A legacy entry written before attribution existed carries the
 * bare word and therefore has no credential to classify - it stays
 * 'unclassified' rather than being guessed at.
 *
 * The label is resolved through the TIME WINDOW (see keyIdForActorAt), so
 * an entry is classified by the credential that was actually serving that
 * label when the entry was written.
 */
export function evidenceClassForActor(actor, ts = null) {
  const id = keyIdForActorAt(actor, ts ?? new Date().toISOString());
  if (!id) return null;
  return evidenceClassForSubject('credential', id);
}

/**
 * The class of an audit entry, derived in SQL.
 *
 * The filter has to be applied BEFORE the limit, so the class cannot be
 * computed in JavaScript after the rows have been fetched. This is the same
 * rule keyIdForActorAt applies, expressed as a query: the credential that
 * held the label when the entry was written is the one whose declaration
 * classifies it.
 */
const AUDIT_CLASS_SQL = `CASE WHEN substr(a.actor, 1, 4) = 'key:'
  THEN COALESCE((
    SELECT ec.class
      FROM evidence_classes ec
      JOIN api_keys k ON k.id = ec.subject_id
     WHERE ec.subject_type = 'credential'
       AND k.label = substr(a.actor, 5)
       AND k.created_at <= a.ts
       AND (k.revoked_at IS NULL OR k.revoked_at >= a.ts)
     ORDER BY k.created_at DESC
     LIMIT 1
  ), 'unclassified')
  ELSE 'unclassified' END`;

/**
 * The class of a subject.
 *
 * A credential subject id is an api_keys.id and an agent subject id is an
 * agents.id. Neither is a label: a label can be taken again, and a
 * declaration keyed on one would silently reclassify the old credential's
 * evidence when a new credential takes the name.
 */
export function evidenceClassForSubject(subjectType, subjectId) {
  if (!EVIDENCE_SUBJECT_TYPES.includes(subjectType) || !subjectId) return null;
  const row = db
    .prepare('SELECT class FROM evidence_classes WHERE subject_type = ? AND subject_id = ?')
    .get(subjectType, subjectId);
  return row ? row.class : null;
}

/**
 * Resolve what an operator MEANT by a credential reference.
 *
 * The operator and the MCP consumer both know a credential by its LABEL -
 * "mcp-integration" is something you can read on a screen - but the
 * declaration is stored against the key's stable id. So a reference is
 * resolved here:
 *
 *   1. if it IS a key id, that is the answer;
 *   2. otherwise it is a label, and it must match exactly ONE live
 *      credential. Two live credentials sharing a label is AMBIGUOUS and
 *      is refused rather than guessed at - picking one would attach the
 *      declaration to a credential the operator may not have meant.
 *
 * The error carries the word AMBIGUOUS so the caller can say so.
 */
export function resolveCredentialSubjectId(reference) {
  if (typeof reference !== 'string' || reference.trim().length === 0) return null;
  const value = reference.trim();
  const byId = db.prepare('SELECT id FROM api_keys WHERE id = ?').get(value);
  if (byId) return byId.id;
  const byLabel = db
    .prepare('SELECT id FROM api_keys WHERE label = ? AND revoked_at IS NULL ORDER BY created_at DESC')
    .all(value);
  if (byLabel.length === 1) return byLabel[0].id;
  if (byLabel.length > 1) {
    const err = new Error(
      `The label "${value}" is used by ${byLabel.length} live credentials. Use the credential id.`,
    );
    err.code = 'AMBIGUOUS_SUBJECT';
    throw err;
  }
  return null;
}

/**
 * The display name of a subject, resolved from its id.
 */
export function subjectLabelFor(subjectType, subjectId) {
  if (subjectType === 'credential') {
    const row = db.prepare('SELECT label FROM api_keys WHERE id = ?').get(subjectId);
    return row ? row.label : null;
  }
  const row = db.prepare('SELECT name FROM agents WHERE id = ?').get(subjectId);
  return row ? row.name : null;
}

/**
 * Every declaration currently on record.
 */
export function listEvidenceClasses() {
  return db
    .prepare(
      `SELECT ec.subject_type, ec.subject_id, ec.class, ec.note, ec.set_by, ec.set_at,
              k.label AS credential_label, a.name AS agent_name
         FROM evidence_classes ec
         LEFT JOIN api_keys k
                ON ec.subject_type = 'credential' AND k.id = ec.subject_id
         LEFT JOIN agents a
                ON ec.subject_type = 'agent' AND a.id = ec.subject_id
        ORDER BY ec.subject_type, ec.subject_id`,
    )
    .all()
    .map((row) => ({
      subjectType: row.subject_type,
      subjectId: row.subject_id,
      // The NAME the operator recognises, resolved from the id the
      // declaration is keyed on. A credential is identified by its label
      // for display and by its id for storage - the label alone is not
      // unique and can be taken again.
      subjectLabel:
        row.subject_type === 'credential' ? (row.credential_label ?? null) : (row.agent_name ?? null),
      class: row.class,
      note: row.note ?? null,
      setBy: row.set_by ?? null,
      setAt: row.set_at,
    }));
}

/**
 * Declare the class of a subject.
 *
 * Setting 'unclassified' REMOVES the declaration: it returns the subject
 * to the default, which is what an operator means by "class this as
 * unclassified" - I do not know, or I have changed my mind. The removal is
 * audited too, so the fact that a declaration was withdrawn is on record
 * rather than the row simply vanishing.
 */
export function setEvidenceClass({ subjectType, subjectId, class: cls, note = null }) {
  if (!EVIDENCE_SUBJECT_TYPES.includes(subjectType)) {
    throw new Error(`subjectType must be one of: ${EVIDENCE_SUBJECT_TYPES.join(', ')}.`);
  }
  if (!EVIDENCE_CLASSES.includes(cls) && cls !== 'unclassified') {
    throw new Error(`class must be one of: ${EVIDENCE_CLASSES.join(', ')}, or unclassified.`);
  }
  if (typeof subjectId !== 'string' || subjectId.trim().length === 0) {
    throw new Error('subjectId is required.');
  }
  const id = subjectId.trim();
  // THE SUBJECT MUST EXIST.
  //
  // The API checks this too, but the storage function owns the record, so
  // it checks for itself: a declaration about a subject that does not
  // exist is a statement about nothing, and it would sit in the listing
  // looking like a real classification.
  if (subjectType === 'agent' && !getAgent(id)) {
    throw new Error(`No agent "${id}".`);
  }
  if (subjectType === 'credential' && !db.prepare('SELECT id FROM api_keys WHERE id = ?').get(id)) {
    throw new Error(`No credential "${id}".`);
  }
  const previous = evidenceClassForSubject(subjectType, id);
  if (cls === 'unclassified') {
    db.prepare('DELETE FROM evidence_classes WHERE subject_type = ? AND subject_id = ?').run(subjectType, id);
  } else {
    db.prepare(
      `INSERT INTO evidence_classes (subject_type, subject_id, class, note, set_by, set_at)
         VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(subject_type, subject_id)
         DO UPDATE SET class = excluded.class,
                       note   = excluded.note,
                       set_by = excluded.set_by,
                       set_at = excluded.set_at`,
    ).run(subjectType, id, cls, note, currentActor() ?? 'attestor', nowIso());
  }
  // The audit entry names the subject by its id AND by the name the
  // operator used, so a reader can tell which credential was classified
  // without having to look the id up.
  // The actor is the VERIFIED CREDENTIAL that made the declaration, taken
  // from the request context. The storage function enforces this itself
  // rather than relying on the route having set the context: a class
  // change made outside a request (the service starting, say) has no
  // credential behind it and is recorded as the service itself.
  audit('evidence.class', currentActor() ?? 'attestor', {
    subjectType,
    subjectId: id,
    subjectLabel: subjectLabelFor(subjectType, id),
    class: cls,
    previous: previous ?? null,
    note: note ?? null,
  });
  return {
    subjectType,
    subjectId: id,
    // The NAME the operator recognises, alongside the id the declaration is
    // keyed on. A caller reading the response should not have to look the
    // id up to know which credential or agent was classified.
    subjectLabel: subjectLabelFor(subjectType, id),
    class: cls,
    note: note ?? null,
    previous: previous ?? null,
  };
}

/**
 * The actor making the current request, or null outside one.
 *
 * Used to record WHO declared a class, so the declaration carries the same
 * attribution as the rest of the chain.
 */
export function currentActor() {
  const ctx = actorContext.getStore();
  return ctx?.actor ?? null;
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
