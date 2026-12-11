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
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  db, ROOT, loadIdentity, nowIso, newId, sha256, canonicalJson,
  audit, verifyChain, counts,
  createAgent, getAgent, listAgents,
  createPermit, getPermit, listPermits, revokePermit, checkPermit, addSpend,
  createOutcome, getOutcome, listOutcomes, verifyAttestation,
  declarePrice, listPriceDeclarations, reconcilePrice,
  touchRetention, retentionSummary, retentionDetail,
  issueApiKey, verifyApiKey, revokeApiKey, listApiKeys, registerApiKey,
} from './lib/db.js';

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
const KEY_FILE = path.join(ROOT, 'data', 'api-key.json');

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
if (!verifyApiKey(BOOTSTRAP_KEY)) {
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
  return next();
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
    return res.status(403).json({ error: 'Origin not allowed', origin });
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
  const n = Number(value);
  if (!Number.isFinite(n)) throw bad(`${field} must be a number.`);
  if (integer && !Number.isInteger(n)) throw bad(`${field} must be an integer.`);
  if (min !== null && n < min) throw bad(`${field} must be >= ${min}.`);
  if (max !== null && n > max) throw bad(`${field} must be <= ${max}.`);
  return n;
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

app.get('/api/agents', wrap(async (req, res) => {
  res.json({ agents: listAgents() });
}));

app.get('/api/agents/:id', wrap(async (req, res) => {
  const agent = getAgent(req.params.id);
  if (!agent) throw bad('No such agent.', 'NOT_FOUND', 404);
  res.json(agent);
}));

// ---------------------------------------------------------------------------
// Permits
// ---------------------------------------------------------------------------

app.post('/api/permits', requireKey, wrap(async (req, res) => {
  const agentId = str(req.body?.agentId, 'agentId', { max: 80 });
  if (!getAgent(agentId)) throw bad(`No agent "${agentId}".`, 'NOT_FOUND', 404);
  const aimSlot = num(req.body?.aimSlot, 'aimSlot', { integer: true, min: 0 });
  const endpoint = str(req.body?.endpoint, 'endpoint', { max: 200 });
  const scope = Array.isArray(req.body?.scope) ? req.body.scope.filter((s) => typeof s === 'string') : ['read'];
  const expiryAt = str(req.body?.expiryAt, 'expiryAt', { max: 60 });
  if (Number.isNaN(Date.parse(expiryAt))) throw bad('expiryAt must be an ISO date.');
  const spendCap = num(req.body?.spendCap ?? 0, 'spendCap', { min: 0 });
  const currency = req.body?.currency ?? 'USDC';
  const note = req.body?.note ?? null;
  res.status(201).json(createPermit({ agentId, aimSlot, endpoint, scope, expiryAt, spendCap, currency, note }));
}));

app.get('/api/permits', wrap(async (req, res) => {
  res.json({
    permits: listPermits({
      agentId: req.query.agentId ?? null,
      status: req.query.status ?? null,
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
  const amount = req.query.amount !== undefined ? num(req.query.amount, 'amount', { min: 0 }) : 0;
  const method = String(req.query.method ?? 'GET').toUpperCase();
  const result = checkPermit(req.params.id, { method, amount });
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
  }
  res.status(201).json(createOutcome({
    agentId,
    permitId,
    nodeLicence: body.nodeLicence ?? null,
    aimSlot: body.aimSlot ?? undefined,
    endpoint: body.endpoint ?? null,
    method: body.method ?? null,
    requestHash: body.requestHash ?? null,
    resultHash: body.resultHash ?? null,
    priceDeclared: body.priceDeclared ?? null,
    priceCharged: body.priceCharged ?? null,
    currency: body.currency ?? null,
    txId: body.txId ?? null,
    paymentRequired: body.paymentRequired ?? false,
  }, identity));
}));

app.get('/api/outcomes', wrap(async (req, res) => {
  res.json({
    outcomes: listOutcomes({
      agentId: req.query.agentId ?? null,
      permitId: req.query.permitId ?? null,
      nodeLicence: req.query.nodeLicence ?? null,
      limit: req.query.limit ? Number(req.query.limit) : 200,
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
  res.json(verifyAttestation(outcome.attestation));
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
  const body = req.body ?? {};
  const permitId = str(body.permitId, 'permitId', { max: 80 });
  const nodeUrl = str(body.nodeUrl, 'nodeUrl', { max: 300 });
  const nodeLicence = body.nodeLicence ?? null;
  const aimSlot = num(body.aimSlot, 'aimSlot', { integer: true, min: 0 });
  const endpoint = str(body.endpoint, 'endpoint', { max: 200 });
  const method = String(body.method ?? 'POST').toUpperCase();
  const payload = body.payload ?? {};
  const timeoutMs = num(body.timeoutMs ?? 15000, 'timeoutMs', { min: 1000, max: 120000 });

  const check = checkPermit(permitId, { method, amount: 0 });
  if (!check.permitted) {
    const err = bad(
      `Permit does not authorise this call: ${check.reason}.`,
      check.reason === 'not_found' ? 'NOT_FOUND' : 'PERMIT_DENIED',
      check.reason === 'not_found' ? 404 : 403,
    );
    err.permitCheck = check;
    throw err;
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
    const text = await response.text();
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
        if (infoRes.ok) nodeInfo = await infoRes.json();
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
  }, identity);

  if (observed && check.permit.spendCap > 0) {
    addSpend(permitId, observed);
  }

  res.json({
    outcome,
    node: { url: nodeUrl, licence: nodeLicence, slot: aimSlot, endpoint },
    payment: paymentRequired
      ? { required: true, paid: false, costData, nodeInfo, note: 'Attestor never pays. This is a price observation only.' }
      : null,
    reconciliation,
    nodeStatus: status,
  });
}));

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
    endpoint: str(body.endpoint, 'endpoint', { max: 200 }),
    declaredPrice: num(body.declaredPrice, 'declaredPrice', { min: 0 }),
    currency: body.currency ?? 'USDC',
  }));
}));

app.get('/api/prices/declared', wrap(async (req, res) => {
  res.json({
    declarations: listPriceDeclarations({
      nodeLicence: req.query.nodeLicence ?? null,
      aimSlot: req.query.aimSlot !== undefined ? Number(req.query.aimSlot) : null,
      endpoint: req.query.endpoint ?? null,
    }),
  });
}));

app.get('/api/prices/check', wrap(async (req, res) => {
  const observed = req.query.observed !== undefined ? num(req.query.observed, 'observed', { min: 0 }) : null;
  const tolerancePct = req.query.tolerancePct !== undefined
    ? num(req.query.tolerancePct, 'tolerancePct', { min: 0, max: 100 })
    : 0;
  res.json(reconcilePrice({
    nodeLicence: req.query.nodeLicence ?? null,
    aimSlot: req.query.aimSlot !== undefined ? Number(req.query.aimSlot) : null,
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
  const limit = req.query.limit ? Number(req.query.limit) : 200;
  const rows = db
    .prepare('SELECT * FROM audit ORDER BY seq DESC LIMIT ?')
    .all(limit)
    .map((row) => ({
      seq: row.seq,
      ts: row.ts,
      action: row.action,
      actor: row.actor,
      detail: JSON.parse(row.detail || '{}'),
      prevHash: row.prev_hash,
      hash: row.hash,
    }));
  res.json({ entries: rows });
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
    res.status(err.status || 500).json({
      error: err.message || 'Internal error',
      code: err.code || 'INTERNAL',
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
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  } catch {
    process.exit(0);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export { app, server };
