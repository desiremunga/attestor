#!/usr/bin/env node
/**
 * Attestor MCP server.
 *
 * The assistant's askable surface onto the authority-and-attestation plane:
 * scoped revocable permits, signed outcome attestations, price reconciliation
 * and the licence-custody retention metric.
 *
 * TWO RULES SHAPE EVERY TOOL HERE.
 *
 * 1. THE SERVER CALLS THE HTTP API. It never opens the database. The API is
 *    where the permission gate, the request validation and the hash-linked
 *    audit trail live, so a tool that queried storage directly would bypass
 *    all of them and return rows the API would have refused.
 *
 * 2. ATTESTOR NEVER MOVES MONEY. There is no tool here that executes a
 *    payment, settles an outcome, transfers funds, signs a transaction or
 *    pays a node. The only payment-related behaviour in the whole product is
 *    SURFACING a `402 Payment Required` as a PRICE OBSERVATION. Every tool
 *    that touches pricing reads and reconciles prices; it never pays.
 *
 * The agent-facing surface is read-and-record. TEN read-only tools work
 * without a credential. NINE tools require an API key, because the API
 * authenticates the call before it will act on it: register an agent, issue
 * a permit, revoke a permit, record an attested outcome, call an AIM node
 * under a permit, set the deployment role, retire or restore an agent,
 * declare an evidence class, and produce a disclosure. They say so when the key is missing, and a stale
 * key is re-read from the key file and retried once before the call is
 * reported as failed.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

const API_BASE = process.env.ATTESTOR_API_BASE || 'http://127.0.0.1:8850';

/**
 * THE KEY.
 *
 * The MCP server needs an API key for the nine tools that require one
 * (the registration, permit issue/revoke, attestation, AIM call, deployment
 * declaration, disclosure, agent retirement and evidence classification).
 * The key is NOT embedded in
 * the Mosaic plugin
 * registration - that file is world-readable inside the app's profile and
 * gets copied around during support. Instead the key is read at startup
 * from a local, machine-only file:
 *
 *   data/mcp-key.json   { "key": "att_…" }
 *
 * `addon/mcp/setup.js` creates that file by issuing a dedicated key for the
 * MCP integration, and `ATTESTOR_API_KEY` in the environment overrides it.
 */
function readLocalKey() {
  if (process.env.ATTESTOR_API_KEY) return process.env.ATTESTOR_API_KEY;
  return readKeyFile();
}

/**
 * Read the key from the on-disk key file ONLY (no environment override).
 *
 * This is what the self-heal path uses. The environment override is a
 * deliberate operator choice that stays in force; but when the API rejects
 * the credential in use, the key file is the one place that may hold a
 * freshly issued key for this integration.
 */
function readKeyFile() {
  // mcp-key.json is the key issued for THIS integration; api-key.json is the
  // project's own machine key and is the next-best local fallback.
  for (const name of ['mcp-key.json', 'api-key.json']) {
    try {
      const file = path.join(ROOT, 'data', name);
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof parsed.key === 'string' && parsed.key) return parsed.key;
    } catch {
      // try the next candidate
    }
  }
  return '';
}

let API_KEY = readLocalKey();

/**
 * PROVENANCE.
 *
 * One session id per process, one request id per call. These travel as
 * headers so the service can attribute every call in its audit trail. They
 * are TRANSPORT: they never appear in a tool's advertised inputSchema.
 */
const SESSION_ID = randomUUID();
let requestCounter = 0;

/**
 * The shared HTTP helper - the one place every tool call passes through.
 *
 * On a failure the API answers `{ error, code }`; that error is re-thrown
 * with the code AND the HTTP status attached, so the tool can render the
 * API's own message, code and status rather than an opaque exception.
 *
 * `withStatus: true` returns `{ status, payload }` instead of the payload
 * alone, for the tools that must report the HTTP status of the check.
 */
async function api(pathname, { method = 'GET', body = null, requireKey, withStatus = false } = {}) {
  const needsKey = requireKey ?? method !== 'GET';
  if (needsKey && !API_KEY) {
    const err = new Error(
      'No Attestor API key is configured, so this operation cannot be performed. ' +
        'Set ATTESTOR_API_KEY in the MCP registration, or run `node addon/mcp/setup.js` ' +
        'in the Attestor project to issue one into data/mcp-key.json.',
    );
    err.code = 'NO_IDENTITY';
    throw err;
  }

  requestCounter += 1;
  const headers = {
    'Content-Type': 'application/json',
    'X-Request-Id': `mcp-${Date.now()}-${requestCounter}-${randomUUID().slice(0, 8)}`,
    'X-Agent-Id': 'attestor-mcp',
    'X-Session-Id': SESSION_ID,
  };
  if (API_KEY) headers.Authorization = `Bearer ${API_KEY}`;

  let response;
  try {
    response = await fetch(`${API_BASE}${pathname}`, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
    });
  } catch (cause) {
    const err = new Error(
      `Could not reach the Attestor API at ${API_BASE} (${cause?.message ?? 'network error'}). ` +
        'Start it with `npm run api` in the Attestor project.',
    );
    err.code = 'UNREACHABLE';
    throw err;
  }

  // READING THE BODY IS ALSO A ROUND TRIP, and it can fail on its own: a
  // connection reset mid-body leaves a response with status headers and no
  // payload. That is not a refusal by the API - the API never finished
  // answering - so it is reported as UNREACHABLE, not as an HTTP error.
  let raw;
  try {
    raw = await response.text();
  } catch (cause) {
    const err = new Error(
      `The Attestor API at ${API_BASE} answered with HTTP ${response.status} but the response body ` +
        `could not be read (${cause?.message ?? 'connection reset'}). The API did not complete the ` +
        'answer, so this is treated as unreachable rather than as a refusal.',
    );
    err.code = 'UNREACHABLE';
    err.status = response.status;
    throw err;
  }

  let payload;
  try {
    payload = raw ? JSON.parse(raw) : null;
  } catch {
    payload = { error: raw };
  }

  if (!response.ok) {
    // SELF-HEAL A DEAD KEY, ONCE.
    //
    // A revoked key, or a key from a database that was reset, makes every
    // key-requiring call fail with 401/403 BAD_CREDENTIAL. The key file is
    // re-read and the call is retried exactly once with whatever it holds
    // now. If the key cannot be recovered, that is said plainly instead of
    // the caller being left to guess why a permission failed.
    if (
      (response.status === 401 || response.status === 403) &&
      (payload?.code === 'BAD_CREDENTIAL' || payload?.code === 'NO_CREDENTIAL')
    ) {
      const healed = healKey();
      if (healed) {
        headers.Authorization = `Bearer ${API_KEY}`;
        let retry;
        try {
          retry = await fetch(`${API_BASE}${pathname}`, {
            method,
            headers,
            body: body === null ? undefined : JSON.stringify(body),
          });
        } catch (cause) {
          const err = new Error(
            `Could not reach the Attestor API at ${API_BASE} on the retry (${cause?.message ?? 'network error'}). ` +
              'Start it with `npm run api` in the Attestor project.',
          );
          err.code = 'UNREACHABLE';
          throw err;
        }
        let retryRaw;
        try {
          retryRaw = await retry.text();
        } catch (cause) {
          const err = new Error(
            `The Attestor API at ${API_BASE} answered with HTTP ${retry.status} but the response body ` +
              `could not be read on the retry (${cause?.message ?? 'connection reset'}).`,
          );
          err.code = 'UNREACHABLE';
          err.status = retry.status;
          throw err;
        }
        let retryPayload;
        try {
          retryPayload = retryRaw ? JSON.parse(retryRaw) : null;
        } catch {
          retryPayload = { error: retryRaw };
        }
        if (retry.ok) {
          return withStatus ? { status: retry.status, payload: retryPayload } : retryPayload;
        }
        const retryErr = new Error(
          retryPayload?.error || `Attestor API returned HTTP ${retry.status}`,
        );
        retryErr.code = retryPayload?.code || 'HTTP_ERROR';
        retryErr.status = retry.status;
        // The retry used the key from the key file and the API refused it
        // too, so the credential is dead in BOTH places. Say so, rather than
        // leaving the caller to guess which of the two rejected it.
        if (retryErr.code === 'BAD_CREDENTIAL' || retryErr.code === 'NO_CREDENTIAL') {
          retryErr.message +=
            ' The key in data/mcp-key.json was refused as well, so the credential could not be ' +
            'recovered. Run `node addon/mcp/setup.js` in the Attestor project to issue a fresh one.';
        }
        throw retryErr;
      }
      const err = new Error(
        (payload?.error || 'The Attestor API rejected this integration\'s API key.') +
          ' The key could not be recovered: no live key was found in data/mcp-key.json. ' +
          'Run `node addon/mcp/setup.js` in the Attestor project to issue a fresh one.',
      );
      err.code = payload?.code || 'BAD_CREDENTIAL';
      err.status = response.status;
      throw err;
    }
    const err = new Error(payload?.error || `Attestor API returned HTTP ${response.status}`);
    err.code = payload?.code || 'HTTP_ERROR';
    err.status = response.status;
    throw err;
  }
  return withStatus ? { status: response.status, payload } : payload;
}

/**
 * Re-read the key file and adopt a live key if it holds one.
 *
 * Returns true when the credential in use changed, false when it could not
 * be recovered. The key value itself is never returned or logged.
 */
function healKey() {
  const fresh = readKeyFile();
  if (!fresh || fresh === API_KEY) return false;
  API_KEY = fresh;
  return true;
}

/**
 * Wrap a tool body. A body that throws is rendered as an explicit failure
 * with the API's error code and message - never as a success-shaped body.
 */
async function run(body) {
  try {
    return { content: [{ type: 'text', text: await body() }] };
  } catch (err) {
    return {
      content: [
        {
          type: 'text',
          text: [
            'ATTESTOR CALL FAILED - no data was returned.',
            `  code   : ${err.code ?? 'HTTP_ERROR'}`,
            `  status : ${err.status ?? 'n/a'}`,
            `  message: ${err.message}`,
            '',
            'Attestor never moves money; nothing was paid, settled or transferred.',
          ].join('\n'),
        },
      ],
      isError: true,
    };
  }
}

const num = (v) => (typeof v === 'number' ? v : 'n/a');

const server = new McpServer({ name: 'attestor', version: '0.1.0' });

// ---------------------------------------------------------------------------
// Read-only tools
// ---------------------------------------------------------------------------

server.tool(
  'attestor_status',
  'Read-only: service health, audit-chain integrity and record counts for Attestor. Use this first to confirm the Attestor service is up and the hash-linked audit chain is intact. It changes nothing.',
  {},
  async () =>
    run(async () => {
      const h = await api('/api/health');
      const chain = h.chain ?? {};
      const counts = h.counts ?? {};
      const countLine = Object.entries(counts)
        .map(([k, v]) => `${k} ${v}`)
        .join(', ');
      return [
        `Attestor ${h.version ?? 'unknown version'} (${h.service ?? 'service'}) on port ${h.port ?? 'n/a'}.`,
        '',
        `Audit chain: ${chain.ok ? `INTACT across ${chain.entries} entries` : `BROKEN at entry ${chain.brokenAt ?? 'n/a'} (${chain.entries} entries examined)`}.`,
        `Records: ${countLine || 'none reported'}.`,
        '',
        'Read-only: this call inspected state and changed nothing. Attestor never moves money.',
      ].join('\n');
    }),
);

server.tool(
  'attestor_permit_check',
  "Read-only: whether a permit currently authorises an action. Returns the permitted verdict, the reason behind it and the remaining spend against the permit's cap. It changes nothing.",
  {
    permitId: z.string().min(1).max(80).describe('Permit id, e.g. pmt_… .'),
    method: z.string().max(20).optional().describe('HTTP method the action would use; scope is checked against it (default GET, which needs "read").'),
    amount: z.number().min(0).optional().describe('Amount the action would spend; checked against the permit spend cap (default 0).'),
  },
  async ({ permitId, method, amount }) =>
    run(async () => {
      const params = new URLSearchParams();
      if (method) params.set('method', method);
      if (amount !== undefined) params.set('amount', String(amount));
      const query = params.toString();
      const c = await api(`/api/permits/${encodeURIComponent(permitId)}/check${query ? `?${query}` : ''}`);
      const p = c.permit ?? {};
      return [
        `Permit ${permitId}: ${c.permitted ? 'PERMITTED' : 'NOT PERMITTED'} - reason ${c.reason}.`,
        '',
        `  agent      : ${p.agentId ?? 'n/a'}`,
        `  aim slot   : ${p.aimSlot ?? 'n/a'}`,
        `  endpoint   : ${p.endpoint ?? 'n/a'}`,
        `  scope      : ${Array.isArray(p.scope) ? p.scope.join(', ') : 'n/a'}`,
        `  expiry     : ${p.expiryAt ?? 'n/a'}`,
        `  status     : ${p.status ?? 'n/a'}`,
        `  spend cap  : ${num(p.spendCap)} ${p.currency ?? ''}`.trimEnd(),
        `  spent      : ${num(c.spent)} ${p.currency ?? ''}`.trimEnd(),
        `  remaining  : ${c.remaining === null || c.remaining === undefined ? 'unlimited' : `${num(c.remaining)} ${p.currency ?? ''}`}`.trimEnd(),
        '',
        'Read-only: no authority was granted or withdrawn. Attestor never moves money.',
      ].join('\n');
    }),
);

server.tool(
  'attestor_verify_attestation',
  'Read-only: verifies a signed outcome attestation and reports whether it is valid, the reason, the signer, the HTTP status of the check, and the kind of witness evidence that was signed. It changes nothing.',
  {
    outcomeId: z.string().min(1).describe('Outcome id, e.g. out_… .'),
  },
  async ({ outcomeId }) =>
    run(async () => {
      const { status, payload: v } = await api(`/api/outcomes/${encodeURIComponent(outcomeId)}/verify`, {
        withStatus: true,
      });
      const wit = v.witness ?? null;
      const lines = [
        `Attestation for outcome ${outcomeId}: ${v.valid ? 'VALID' : 'NOT VALID'} - reason ${v.reason}.`,
        `Signer: ${v.signer ?? 'n/a'}.`,
        `HTTP status: ${status}.`,
        `Witness mode: ${wit?.mode ?? 'n/a'}${wit?.nodeLicence ? ` (node licence ${wit.nodeLicence})` : ''}` +
          `${wit?.declared === false ? ' (role not explicitly declared)' : ''}.`,
        `Evidence kind: ${v.evidenceKind ?? 'n/a'}.`,
      ];
      if (v.caveat) lines.push(`Caveat: ${v.caveat}`);
      lines.push(
        '',
        'Verification reads the signature and the audit chain; it does not alter either. ' +
          'Attestor never moves money.',
      );
      return lines.join('\n');
    }),
);

server.tool(
  'attestor_receipts',
  'Read-only: lists attested outcomes (receipts), optionally filtered by agent, permit or node licence. Each row carries the endpoint, the prices declared and charged, and the chain hash. It changes nothing.',
  {
    agentId: z.string().min(1).max(80).optional().describe('Restrict to one agent id.'),
    permitId: z.string().min(1).max(80).optional().describe('Restrict to one permit id.'),
    nodeLicence: z.string().min(1).max(200).optional().describe('Restrict to one node licence.'),
    limit: z.number().int().min(1).max(1000).optional().describe('Maximum rows to return (default 200).'),
  },
  async ({ agentId, permitId, nodeLicence, limit }) =>
    run(async () => {
      const params = new URLSearchParams();
      if (agentId) params.set('agentId', agentId);
      if (permitId) params.set('permitId', permitId);
      if (nodeLicence) params.set('nodeLicence', nodeLicence);
      if (limit) params.set('limit', String(limit));
      const query = params.toString();
      const body = await api(`/api/outcomes${query ? `?${query}` : ''}`);
      const rows = body.outcomes ?? [];
      if (!rows.length) return 'No attested outcomes matched that filter.';
      return [
        `${rows.length} attested outcome(s)`,
        '',
        ...rows.map((o) =>
          [
            `  ${o.id ?? 'n/a'}  ${o.createdAt ?? 'n/a'}`,
            `    agent ${o.agentId ?? 'n/a'}  permit ${o.permitId ?? 'n/a'}  licence ${o.nodeLicence ?? 'n/a'}`,
            `    slot ${o.aimSlot ?? 'n/a'}  ${o.method ?? 'n/a'} ${o.endpoint ?? 'n/a'}`,
            `    price declared ${num(o.priceDeclared)} ${o.currency ?? ''}   charged ${num(o.priceCharged)} ${o.currency ?? ''}`.trimEnd(),
            `    chain hash ${o.chainHash ?? 'n/a'}`,
          ].join('\n'),
        ),
        '',
        'Prices above are OBSERVATIONS recorded against an outcome. Attestor reads and reconciles ' +
          'prices; it never pays, settles or transfers anything.',
      ].join('\n');
    }),
);

server.tool(
  'attestor_price_check',
  'Read-only: reconciles an observed price against the price a node licence declared for a slot and endpoint, and reports match, overcharge, undercharge or unverified. It reads and reconciles prices only - it never pays, settles or transfers anything.',
  {
    nodeLicence: z.string().min(1).describe('Node licence the price was observed against.'),
    aimSlot: z.number().int().min(0).describe('HyperCycle AIM slot index.'),
    endpoint: z.string().min(1).describe('Endpoint path the price was observed for, e.g. /predict.'),
    observed: z.number().min(0).describe('The price actually observed.'),
    tolerancePct: z.number().min(0).max(100).optional().describe('Percentage tolerance around the declared price (default 0, an exact match).'),
  },
  async ({ nodeLicence, aimSlot, endpoint, observed, tolerancePct }) =>
    run(async () => {
      const params = new URLSearchParams({
        nodeLicence,
        aimSlot: String(aimSlot),
        endpoint,
        observed: String(observed),
      });
      if (tolerancePct !== undefined) params.set('tolerancePct', String(tolerancePct));
      const r = await api(`/api/prices/check?${params.toString()}`);
      return [
        `Price reconciliation for licence ${nodeLicence}, slot ${aimSlot}, endpoint ${endpoint}:`,
        `  status        : ${r.status ?? 'n/a'}${r.match ? ' (match)' : ''}`,
        `  declared price: ${num(r.declaredPrice)} ${r.currency ?? ''}`.trimEnd(),
        `  observed price: ${num(r.observedPrice)} ${r.currency ?? ''}`.trimEnd(),
        `  tolerance     : ${r.tolerancePct ?? 'n/a'}%`,
        '',
        'This is a price OBSERVATION and a reconciliation. Attestor never pays: no payment was ' +
          'executed, no outcome settled and no funds transferred.',
      ].join('\n');
    }),
);

server.tool(
  'attestor_proof_of_work',
  'Read-only: the proof-of-n²-work EVIDENCE PACK for a node licence over a time window - uptime, computation, reputation and chain corroboration. This pack corroborates the operator\'s own performance claim; it does NOT compute the HyperCycle tilling score, and no tilling score may be derived from it. It changes nothing.',
  {
    nodeLicence: z.string().min(1).max(200).describe('Node licence to examine.'),
    from: z
      .string()
      .max(60)
      .refine((v) => !Number.isNaN(Date.parse(v)), 'from must be a parseable date')
      .optional()
      .describe('Window start (ISO date/time).'),
    to: z
      .string()
      .max(60)
      .refine((v) => !Number.isNaN(Date.parse(v)), 'to must be a parseable date')
      .optional()
      .describe('Window end (ISO date/time).'),
  },
  async ({ nodeLicence, from, to }) =>
    run(async () => {
      const params = new URLSearchParams({ nodeLicence });
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      const p = await api(`/api/proof-of-work?${params.toString()}`);
      const w = p.window ?? {};
      const u = p.uptime ?? {};
      const c = p.computation ?? {};
      const rep = p.reputation ?? {};
      const e = p.evidence ?? {};
      return [
        `Proof-of-n²-work evidence pack for licence ${p.nodeLicence ?? nodeLicence}.`,
        `  window       : ${w.from ?? 'n/a'} -> ${w.to ?? 'n/a'}`,
        `  uptime       : ${num(u.samples)} samples, ${num(u.reachablePct)}% reachable`,
        `  computation  : ${num(c.calls)} calls, ${num(c.outcomes)} outcomes, ${num(c.attestedPct)}% attested`,
        `  reputation  : ${num(rep.attestedOutcomes)} attested, ${num(rep.failedOutcomes)} failed, ${num(rep.successRatePct)}% success rate`,
        `  chain        : ${e.chainOk ? 'intact' : 'BROKEN'} across ${num(e.entries)} entries`,
        `  spend        : ${num(p.spend?.totalCharged)} charged in the window (an observation, not a payment)`,
        '',
        p.declaration ||
          'This pack corroborates an operator\'s own performance claim. It does not compute the HyperCycle tilling score.',
        'Do not present this pack as a tilling score: it is corroborating evidence of the operator\'s ' +
          'claimed performance, and the HyperCycle tilling score is computed elsewhere.',
        '',
        'Read-only. Attestor never moves money.',
      ].join('\n');
    }),
);

server.tool(
  'attestor_retained_users',
  'Read-only: the licence-custody retention metric - installs, retained installs and licencesPotential (retained installs x 1024). This is the licence-custody engine under Mosaic\'s per-retained-human rule: each retained human is worth 1024 licences. It changes nothing.',
  {},
  async () =>
    run(async () => {
      const r = await api('/api/retention');
      const detail = Array.isArray(r.detail) ? r.detail : [];
      return [
        'Licence-custody retention:',
        `  installs          : ${num(r.installs)}`,
        `  retained installs : ${num(r.retainedInstalls)}`,
        `  licencesPotential : ${num(r.licencesPotential)}  (retained installs x 1024)`,
        '',
        'This is the licence-custody engine under Mosaic\'s per-retained-human rule: each retained',
        'human carries 1024 licences, so licencesPotential = retainedInstalls x 1024.',
        ...(detail.length
          ? [
              '',
              'Per install:',
              ...detail.map((d) =>
                `  ${d.installId ?? 'n/a'}  first seen ${d.firstSeenAt ?? 'n/a'}  last seen ${d.lastSeenAt ?? 'n/a'}  ` +
                `days active ${num(d.daysActive)}  retained ${d.retained ? 'yes' : 'no'}`,
              ),
            ]
          : []),
        '',
        'Read-only. Attestor never moves money.',
      ].join('\n');
    }),
);

// ---------------------------------------------------------------------------
// Tools that require an API key
//
// These are the tools whose routes the API puts behind the bearer check.
// Attestor discloses what it needs one for: it authenticates a call before
// it will act on it, and it hands out a signature. Nine of the nineteen
// tools need a credential; the other ten are read-only and need none.
// (attestor_agents, attestor_audit and attestor_deployment are read-only
// and sit further down this file, next to the tools whose results they
// explain.)
// ---------------------------------------------------------------------------

server.tool(
  'attestor_permit_issue',
  'MUTATES STATE: issues a scoped permit for an agent, creating a NEW grant of authority (aim slot, endpoint, scope, expiry, spend cap). The agent may then act only within that scope. Requires an API key. Attestor never moves money - the spend cap is a limit on authority, not a payment.',
  {
    agentId: z.string().min(1).describe('Agent the permit is issued to.'),
    aimSlot: z.number().int().min(0).describe('HyperCycle AIM slot index the permit covers.'),
    endpoint: z
      .string()
      .min(1)
      .max(200)
      .describe('Endpoint path the permit covers, e.g. /predict.'),
    scope: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(32)
      .describe('Scope entries the permit grants, e.g. ["read","write"]. At least one entry, at most 32.'),
    expiryAt: z
      .string()
      .min(1)
      .max(60)
      .refine((v) => !Number.isNaN(Date.parse(v)), 'expiryAt must be a parseable ISO 8601 date')
      .describe('Expiry timestamp (ISO 8601), e.g. 2028-01-01T00:00:00Z.'),
    spendCap: z.number().min(0).describe('Spend cap in the currency; 0 means unlimited.'),
    currency: z.string().min(1).max(16).optional().describe('Currency of the spend cap (default USDC).'),
    note: z.string().max(500).optional().describe('Why this permit was issued.'),
  },
  async ({ agentId, aimSlot, endpoint, scope, expiryAt, spendCap, currency, note }) =>
    run(async () => {
      const p = await api('/api/permits', {
        method: 'POST',
        body: {
          agentId,
          aimSlot,
          endpoint,
          scope,
          expiryAt,
          spendCap,
          ...(currency ? { currency } : {}),
          ...(note ? { note } : {}),
        },
      });
      return [
        `Permit ${p.id} ISSUED to agent ${p.agentId ?? agentId}.`,
        `  aim slot   : ${p.aimSlot ?? aimSlot}`,
        `  endpoint   : ${p.endpoint ?? endpoint}`,
        `  scope      : ${Array.isArray(p.scope) ? p.scope.join(', ') : scope.join(', ')}`,
        `  expiry     : ${p.expiryAt ?? expiryAt}`,
        `  spend cap  : ${num(p.spendCap)} ${p.currency ?? currency ?? 'USDC'}`,
        `  status     : ${p.status ?? 'n/a'}`,
        `  permit hash: ${p.permitHash ?? 'n/a'}`,
        '',
        'This created a new grant of authority. The spend cap is a limit on what the agent may ' +
          'commit; Attestor never moves money and paid nothing.',
      ].join('\n');
    }),
);

server.tool(
  'attestor_permit_revoke',
  'MUTATES STATE: revokes a permit. Revocation is IMMEDIATE and IRREVERSIBLE - once revoked the permit no longer authorises anything and cannot be reinstated. Requires an API key. Attestor never moves money.',
  {
    permitId: z.string().min(1).max(80).describe('Permit id to revoke.'),
  },
  async ({ permitId }) =>
    run(async () => {
      const p = await api(`/api/permits/${encodeURIComponent(permitId)}/revoke`, { method: 'POST' });
      return [
        `Permit ${p.id ?? permitId} REVOKED.`,
        `  agent     : ${p.agentId ?? 'n/a'}`,
        `  endpoint  : ${p.endpoint ?? 'n/a'}`,
        `  status    : ${p.status ?? 'revoked'}`,
        `  revoked at: ${p.revokedAt ?? 'n/a'}`,
        '',
        'Revocation is immediate and irreversible: this permit can no longer be reinstated and ' +
          'authorises nothing from now on.',
        'Attestor never moves money - revoking a permit moved no funds.',
      ].join('\n');
    }),
);

server.tool(
  'attestor_attest_outcome',
  'MUTATES STATE: records an attested outcome against a permit - the result of one action an agent took under a scoped permit - and returns the signed attestation. Requires an API key. Attestor never moves money: any prices recorded here are price OBSERVATIONS, and a 402 Payment Required is surfaced as a price observation, never paid.',
  {
    agentId: z.string().min(1).max(80).describe('Agent that performed the action.'),
    permitId: z.string().min(1).max(80).describe('Permit the action was performed under.'),
    nodeLicence: z.string().min(1).max(200).describe('Node licence that served the action.'),
    aimSlot: z.number().int().min(0).describe('HyperCycle AIM slot index used.'),
    endpoint: z.string().min(1).describe('Endpoint that was called, e.g. /predict.'),
    method: z.string().min(1).describe('HTTP method of the action, e.g. POST.'),
    requestHash: z.string().max(200).optional().describe('Hash of the request, if known.'),
    resultHash: z.string().max(200).optional().describe('Hash of the result, if known.'),
    priceDeclared: z.number().min(0).optional().describe('Price the node declared for the action.'),
    priceCharged: z.number().min(0).optional().describe('Price actually observed as charged.'),
    currency: z.string().min(1).max(16).optional().describe('Currency of the recorded prices (default USDC).'),
    txId: z.string().max(200).optional().describe('External transaction id, if one exists.'),
    paymentRequired: z
      .boolean()
      .optional()
      .describe(
        'Set true when the node answered 402 Payment Required. This RECORDS the price observation; it never pays and never transfers funds.',
      ),
    attestation: z
      .object({
        payload: z.string(),
        signature: z.string(),
        algorithm: z.string(),
        signedAt: z.string(),
      })
      .optional()
      .describe(
        'Optional pre-existing attestation. Note that Attestor signs its own canonical attestation for every outcome it records, so a supplied attestation is not what the stored signature is verified against.',
      ),
  },
  async (args) =>
    run(async () => {
      const o = await api('/api/outcomes', {
        method: 'POST',
        body: {
          agentId: args.agentId,
          permitId: args.permitId,
          nodeLicence: args.nodeLicence,
          aimSlot: args.aimSlot,
          endpoint: args.endpoint,
          method: args.method,
          ...(args.requestHash ? { requestHash: args.requestHash } : {}),
          ...(args.resultHash ? { resultHash: args.resultHash } : {}),
          ...(args.priceDeclared !== undefined ? { priceDeclared: args.priceDeclared } : {}),
          ...(args.priceCharged !== undefined ? { priceCharged: args.priceCharged } : {}),
          ...(args.currency ? { currency: args.currency } : {}),
          ...(args.txId ? { txId: args.txId } : {}),
          ...(args.paymentRequired !== undefined ? { paymentRequired: args.paymentRequired } : {}),
          ...(args.attestation ? { attestation: args.attestation } : {}),
        },
      });
      const att = o.attestation ?? {};
      const wit = o.witness ?? att.payload?.witness ?? {};
      const evidenceKind = wit.mode === 'node'
        ? 'node-side: the operator\'s own instance attesting to what it executed'
        : wit.mode === 'buyer'
          ? 'buyer-side: the buyer\'s instance attesting to what the node returned to it'
          : 'n/a';
      const body = [
        `Outcome ${o.id} recorded and attested.`,
        `  agent      : ${o.agentId ?? args.agentId}`,
        `  permit     : ${o.permitId ?? args.permitId}`,
        `  licence    : ${o.nodeLicence ?? args.nodeLicence}`,
        `  slot       : ${o.aimSlot ?? args.aimSlot}  ${o.method ?? args.method} ${o.endpoint ?? args.endpoint}`,
        `  chain hash : ${o.chainHash ?? 'n/a'}`,
        `  attestation: algorithm ${att.algorithm ?? 'n/a'}, signed at ${att.signedAt ?? 'n/a'}`,
        `  signature  : ${att.signature ?? 'n/a'}`,
        `  witness    : ${wit.mode ?? 'n/a'}${wit.nodeLicence ? ` (node licence ${wit.nodeLicence})` : ''}` +
          `${wit.declared === false ? ' (role not explicitly declared)' : ''}`,
        `  evidence   : ${evidenceKind}`,
        `  payload    : ${att.payload ? JSON.stringify(att.payload) : 'n/a'}`,
      ];
      if (o.priceDeclared !== undefined || o.priceCharged !== undefined) {
        body.push(
          `  prices     : declared ${num(o.priceDeclared)} ${o.currency ?? ''}  charged ${num(o.priceCharged)} ${o.currency ?? ''}`.trimEnd(),
        );
      }
      if (o.paymentRequired) {
        body.push(
          '  payment    : 402 Payment Required observed for this action. Attestor surfaced it as a ' +
            'price observation and did NOT pay - no funds were transferred and no node was paid.',
        );
      }
      body.push(
        '',
        'The prices recorded here are OBSERVATIONS. Attestor never moves money: no payment was ' +
          'executed, no outcome settled and no funds transferred.',
      );
      return body.join('\n');
    }),
);

server.tool(
  'attestor_call_aim',
  'MUTATES STATE: calls a HyperCycle AIM node THROUGH the permit check, so enforcement is not optional. Attestor verifies the permit first, then calls the node, then records the outcome and signs the attestation - the receipt is produced by construction rather than asserted afterwards. Requires an API key. Attestor never moves money: a 402 Payment Required is surfaced as a price OBSERVATION, never paid, and the node is not settled with.',
  {
    permitId: z.string().min(1).max(80).describe('Permit that must authorise this call. If it does not, the call is refused and nothing reaches the node.'),
    nodeUrl: z.string().min(1).max(300).optional().describe('Base URL of the AIM node, e.g. http://127.0.0.1:8080. OPTIONAL when this instance is a node-side witness: it then defaults to the node it declared, so the operator configures the node once.'),
    nodeLicence: z.string().min(1).max(200).optional().describe('Node licence that serves the action. OPTIONAL when this instance is a node-side witness: it then defaults to the declared licence. In node mode a licence other than the declared one is refused with DEPLOYMENT_MISMATCH.'),
    aimSlot: z.number().int().min(0).describe('HyperCycle AIM slot index to call.'),
    endpoint: z
      .string()
      .min(1)
      .refine((v) => v.startsWith('/'), 'endpoint must start with "/"')
      .refine((v) => !v.includes('//'), 'endpoint must not contain "//"')
      .refine((v) => !v.includes('..'), 'endpoint must not contain ".."')
      .refine((v) => !v.includes('%'), 'endpoint must not be percent-encoded')
      .refine((v) => !v.includes('?'), 'endpoint must not contain a query string')
      .refine((v) => !v.includes('#'), 'endpoint must not contain a fragment')
      .refine((v) => !v.includes('\\'), 'endpoint must not contain a backslash')
      .refine((v) => v.length <= 200, 'endpoint must be at most 200 characters')
      .describe('Endpoint path, e.g. /predict.'),
    method: z.string().optional().describe('HTTP method (default POST).'),
    payload: z.record(z.string(), z.unknown()).optional().describe('Request body as an object.'),
    timeoutMs: z.number().int().min(1000).max(120000).optional().describe('Call timeout in ms (default 15000).'),
  },
  async ({ permitId, nodeUrl, nodeLicence, aimSlot, endpoint, method, payload, timeoutMs }) =>
    run(async () => {
      const r = await api('/api/call/aim', {
        method: 'POST',
        body: {
          permitId,
          nodeUrl,
          ...(nodeLicence ? { nodeLicence } : {}),
          aimSlot,
          endpoint,
          ...(method ? { method } : {}),
          ...(payload ? { payload } : {}),
          ...(timeoutMs ? { timeoutMs } : {}),
        },
      });
      const o = r.outcome ?? {};
      const node = r.node ?? {};
      const pay = r.payment ?? null;
      const rec = r.reconciliation ?? {};
      const body = [
        `AIM call made UNDER PERMIT ${permitId}, and attested.`,
        `  node       : ${node.url ?? nodeUrl}  slot ${node.slot ?? aimSlot}  ${node.endpoint ?? endpoint}`,
        `  node status: ${r.nodeStatus ?? 'n/a'}`,
        `  outcome    : ${o.id ?? 'n/a'}`,
        `  chain hash : ${o.chainHash ?? 'n/a'}`,
        `  attestation: signed ${o.attestation?.signedAt ?? 'n/a'}`,
      ];
      // THE WITNESS ROLE IS PART OF THE RECEIPT, so it is shown here. An agent
      // reading this must be able to tell whose evidence it is holding.
      const wit = o.witness ?? {};
      if (wit.mode) {
        body.push(
          `  witness    : ${wit.mode}${wit.nodeLicence ? ` (node licence ${wit.nodeLicence})` : ''}` +
          `${wit.declared ? '' : ' (role not explicitly declared)'}`,
        );
        body.push(
          wit.mode === 'node'
            ? '  evidence   : the NODE\'s evidence of what it executed. The role is this instance\'s own declaration.'
            : '  evidence   : the BUYER\'s evidence of what the node returned to it.',
        );
      }
      if (rec && rec.status) {
        body.push(
          `  price      : declared ${num(rec.declaredPrice)} ${rec.currency ?? ''}  observed ${num(rec.observedPrice)} ${rec.currency ?? ''}  status ${rec.status}`.trimEnd(),
        );
      }
      if (pay && pay.required) {
        body.push(
          '',
          '  PAYMENT REQUIRED (402). Attestor recorded this as a price OBSERVATION and did NOT pay.',
          `  observed cost: ${num(o.priceCharged)} ${o.currency ?? ''}`.trimEnd(),
          '  no funds were transferred, the node was not settled with, and no transaction was signed.',
        );
      }
      body.push(
        '',
        'The permit was checked BEFORE the call and the outcome was recorded AFTER it, so this receipt ' +
          'is evidence of authority rather than a claim about it. Attestor never moves money.',
      );
      return body.join('\n');
    }),
);

server.tool(
  'attestor_agent_register',
  'MUTATES STATE: registers an agent that can hold permits. A permit can only be issued to a REGISTERED agent, so this is the step that comes first. The generated agent id is returned for use with attestor_permit_issue. Requires an API key. Attestor never moves money.',
  {
    name: z.string().min(1).max(120).describe('Display name of the agent, e.g. "byron". The agent id is generated and returned.'),
    kind: z.enum(['local', 'remote', 'service']).optional().describe('Agent kind (default "local").'),
    publicKey: z.string().min(1).optional().describe('Base64 Ed25519 public key, if the agent signs its own work.'),
  },
  async ({ name, kind, publicKey }) =>
    run(async () => {
      const a = await api('/api/agents', {
        method: 'POST',
        body: { name, ...(kind ? { kind } : {}), ...(publicKey ? { publicKey } : {}) },
      });
      return [
        `Agent ${a.id} REGISTERED.`,
        `  name  : ${a.name ?? name}`,
        `  kind  : ${a.kind ?? kind ?? 'local'}`,
        `  status: ${a.status ?? 'active'}`,
        a.publicKey ? `  public key: ${a.publicKey}` : '  public key: none supplied (the agent signs nothing of its own)',
        '',
        'This created a new actor that permits can be issued to. No authority was granted yet - a ' +
          'permit is still required before this agent can act.',
        'Attestor never moves money.',
      ].join('\n');
    }),
);

server.tool(
  'attestor_agent_set_status',
  'MUTATES STATE: retires or restores an agent. An agent that holds evidence can never be DELETED - the evidence is never deleted - so suspension is how it is put down: every permit and outcome it produced is kept, but it authorises nothing and is issued no new permits. Use status "suspended" to retire and "active" to restore. Requires an API key. Attestor never moves money.',
  {
    agentId: z.string().min(1).max(80).describe('The id of the agent to retire or restore, e.g. "agt_...".'),
    status: z.enum(['active', 'suspended']).describe('"suspended" retires the agent; "active" restores it.'),
  },
  async ({ agentId, status }) =>
    run(async () => {
      const res = await api(`/api/agents/${encodeURIComponent(agentId)}/status`, {
        method: 'POST',
        body: { status },
      });
      const a = res.agent ?? {};
      return [
        `Agent ${a.id ?? agentId} is now ${(res.status ?? status).toUpperCase()}.`,
        `  name  : ${a.name ?? 'n/a'}`,
        `  kind  : ${a.kind ?? 'n/a'}`,
        '',
        res.effect ?? '',
        res.note ?? 'Nothing was deleted.',
        'Attestor never moves money.',
      ].join('\n');
    }),
);

server.tool(
  'attestor_agents',
  'Read-only: lists the registered agents that permits can be issued to, with their kind, status and public key. It changes nothing.',
  {},
  async () =>
    run(async () => {
      const body = await api('/api/agents');
      const rows = body.agents ?? [];
      if (!rows.length) return 'No agents are registered yet.';
      return [
        `${rows.length} registered agent(s)`,
        '',
        ...rows.map((a) =>
          [
            `  ${a.id ?? 'n/a'}  ${a.name ?? 'n/a'}`,
            `    kind ${a.kind ?? 'n/a'}  status ${a.status ?? 'n/a'}`,
            `    public key ${a.publicKey ?? 'none'}`,
          ].join('\n'),
        ),
        '',
        'Read-only. Attestor never moves money.',
      ].join('\n');
    }),
);

server.tool(
  'attestor_audit',
  'Read-only: the recent audit-chain entries, with the action, the ACTING CREDENTIAL, the EVIDENCE CLASS, the detail and the chain hash, plus the chain integrity verdict. Use this to answer "who changed this" and "has the record been altered". It changes nothing.',
  {
    limit: z.number().int().min(1).max(100).optional().describe('How many of the most recent entries to return (default 20, newest first).'),
    action: z.string().max(60).optional().describe('Only entries with this action, e.g. "agent.status" or "permit.issue".'),
    class: z
      .enum(['production', 'testing', 'unclassified'])
      .optional()
      .describe(
        'Only entries whose derived evidence class is this. The class is the OPERATOR\'s explicit declaration about the credential that made the entry - it is never inferred from the credential\'s name. Omit for no filter.',
      ),
  },
  async ({ limit, action, class: evidenceClass }) =>
    run(async () => {
      const q = new URLSearchParams({ limit: String(Math.min(100, Math.max(1, limit ?? 20))) });
      if (action) q.set('action', action);
      if (evidenceClass) q.set('class', evidenceClass);
      const body = await api(`/api/audit?${q.toString()}`);
      const entries = (body.entries ?? []).filter((e) => !action || e.action === action);
      const verify = await api('/api/audit/verify');
      const chain = verify.ok === true || verify.valid === true
        ? `INTACT across ${verify.entries ?? entries.length} entries`
        : `BROKEN at entry ${verify.brokenAt ?? 'n/a'} (${verify.entries ?? entries.length} entries examined)`;
      // The filter in force is stated, so a short list is never mistaken
      // for the whole population.
      const filterLine = evidenceClass
        ? `Evidence class filter: ${evidenceClass} only.`
        : 'No evidence class filter: every class is shown.';
      if (!entries.length) {
        return [
          `Audit chain: ${chain}.`,
          filterLine,
          action ? `No entries with action "${action}".` : 'No entries yet.',
          '',
          'Read-only. Attestor never moves money.',
        ].join('\n');
      }
      return [
        `Audit chain: ${chain}.`,
        `Showing ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}, newest first.`,
        filterLine,
        '',
        ...entries.map((e) => {
          const detail = e.detail && typeof e.detail === 'object' ? JSON.stringify(e.detail) : String(e.detail ?? '-');
          // The actor is the VERIFIED credential. The callerAgentId in the
          // detail is a client CLAIM and is labelled as one.
          const claim = e.detail && typeof e.detail === 'object' && e.detail.callerAgentId
            ? `  (claimed caller ${e.detail.callerAgentId})`
            : '';
          return [
            `  seq ${e.seq ?? '?'}  ${e.ts ?? '?'}  ${e.action ?? '?'}`,
            `    actor: ${e.actor ?? 'unknown'}${claim}`,
            `    class: ${e.evidenceClass ?? 'unclassified'}`,
            `    detail: ${detail}`,
            `    hash: ${e.hash ?? 'n/a'}`,
          ].join('\n');
        }),
        '',
        'Read-only. The actor is the verified API key that made the change; the class is the ' +
          'operator\'s explicit declaration about that credential, not a guess from its name. ' +
          'Attestor never moves money.',
      ].join('\n');
    }),
);

server.tool(
  'attestor_deployment',
  'Read-only: which side this Attestor instance is on. Returns the declared deployment mode - "buyer" (this instance observes a node it calls, so its receipts are the BUYER\'s evidence) or "node" (this instance IS the operator\'s own witness, so its receipts are the NODE\'s evidence of what it executed). Also reports the active proof scheme. It changes nothing.',
  {},
  async () =>
    run(async () => {
      const [d, p] = await Promise.all([api('/api/deployment'), api('/api/prover')]);
      const witness = d.mode === 'node'
        ? 'node-side - this instance is the operator\'s own witness, so its receipts are the node\'s evidence of what it executed.'
        : 'buyer-side - this instance observes a node it calls, so its receipts are the buyer\'s evidence of what the node returned.';
      const n = d.node || {};
      const lines = [
        `Deployment mode: ${(d.mode ?? 'buyer').toUpperCase()}${d.declared ? '' : ' (default; never explicitly declared)'}.`,
        `  ${witness}`,
        d.nodeLicence ? `  node licence: ${d.nodeLicence}` : '',
        d.nodeUrl ? `  node url    : ${d.nodeUrl}` : '',
        '',
      ];
      if (d.mode === 'node') {
        lines.push(
          `Node status: ${n.reachable ? 'LIVE' : (n.configured ? 'NOT RESPONDING' : 'NOT DECLARED')}` +
          (n.latencyMs !== undefined && n.reachable ? ` (${n.latencyMs} ms)` : ''),
        );
        if (n.note) lines.push(`  ${n.note}`);
        lines.push('', 'Readiness:');
        for (const r of (d.readiness || [])) lines.push(`  - ${r}`);
        lines.push('');
      }
      lines.push(
        `Proof scheme: ${p.active ?? 'unknown'}${p.zk ? ' (zero-knowledge)' : ' (NOT zero-knowledge)'}.`,
        `  disclosable fields: ${(p.disclosableFields ?? []).join(', ') || 'none reported'}`,
        '',
        d.caveat ?? '',
        'Read-only: this call inspected state and changed nothing. Attestor never moves money.',
      );
      return lines.filter(Boolean).join('\n');
    }),
);

server.tool(
  'attestor_disclose',
  'REQUIRES AN API KEY: produce a SELECTIVE DISCLOSURE of one attested outcome - release only the fields a counterparty needs, together with the issuer\'s signature over the full record so the recipient can check the disclosed fields. Phase 1 uses a local redaction scheme that is NOT zero-knowledge: it proves what was disclosed, not what was withheld. It changes nothing, but the API authenticates it because it hands out a signature, so it belongs with the key-requiring tools.',
  {
    outcomeId: z.string().min(1).max(80).describe('Outcome id to disclose, e.g. out_… .'),
    fields: z
      .array(z.string().min(1))
      .optional()
      .describe('Field names to release. Omit to release every disclosable field. Disclosable fields: outcomeId, agentId, permitId, nodeLicence, aimSlot, endpoint, method, requestHash, resultHash, priceDeclared, priceCharged, currency, txId, signedAt.'),
  },
  async ({ outcomeId, fields }) =>
    run(async () => {
      const body = await api('/api/disclose', {
        method: 'POST',
        body: { outcomeId, ...(fields ? { fields } : {}) },
      });
      const d = body.disclosure ?? {};
      const shown = d.disclosed ?? {};
      const lines = Object.entries(shown)
        .filter(([, v]) => v !== null && v !== undefined)
        .map(([k, v]) => `  ${k.padEnd(14)}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
      return [
        `Disclosure for outcome ${outcomeId}.`,
        `  scheme : ${d.scheme ?? 'unknown'}${d.zk ? ' (zero-knowledge)' : ' (NOT zero-knowledge)'}`,
        // The signature and the algorithm come FIRST, above the field list,
        // because the signature covers the FULL record: it is what lets the
        // recipient check the disclosed fields below against what was signed.
        `  signature : ${body.signature ?? 'n/a'}`,
        `  algorithm : ${body.algorithm ?? 'n/a'}`,
        '',
        'Disclosed fields:',
        ...(lines.length ? lines : ['  (none)']),
        '',
        `Withheld: ${(d.withheld ?? []).join(', ') || '(nothing withheld)'}`,
        '',
        d.note ?? '',
        '',
        body.verifiable ?? '',
        'Read-only: this call disclosed an existing record and changed nothing. Attestor never moves money.',
      ].join('\n');
    }),
);

server.tool(
  'attestor_deployment_set',
  'MUTATES STATE: declares which side this instance is on - "buyer" (the buyer\'s client, calling a node) or "node" (the operator\'s own witness on their node manager). In "node" mode the nodeLicence is REQUIRED, because a node-side receipt that does not say which node it came from is not evidence about any node in particular. After declaring, every new receipt is signed with that role inside it. Requires an API key. Attestor never moves money.',
  {
    mode: z.enum(['buyer', 'node']).describe('"buyer" for the buyer-side client, "node" for the operator\'s own node-side witness.'),
    nodeLicence: z.string().min(1).max(120).optional().describe('REQUIRED in "node" mode: the licence of the node this instance witnesses. A node-side witness may only sign receipts about this node.'),
    nodeUrl: z.string().min(1).optional().describe('Optional in "node" mode: the URL of the node this instance witnesses. When set, calls to any other URL are refused with DEPLOYMENT_MISMATCH.'),
  },
  async ({ mode, nodeLicence, nodeUrl }) =>
    run(async () => {
      // The route requires a licence in node mode. The tool rejects it here
      // rather than letting the API answer 400 for something the tool could
      // have caught itself.
      if (mode === 'node' && !nodeLicence) {
        const err = new Error(
          'A node-side witness must declare the nodeLicence it witnesses. A node-side receipt that ' +
            'does not say which node it came from is not evidence about any node in particular.',
        );
        err.code = 'BAD_REQUEST';
        err.status = 400;
        throw err;
      }
      const d = await api('/api/deployment', {
        method: 'POST',
        body: { mode, ...(nodeLicence ? { nodeLicence } : {}), ...(nodeUrl ? { nodeUrl } : {}) },
      });
      const n = d.node || {};
      const lines = [
        `Deployment role DECLARED: ${(d.mode ?? mode).toUpperCase()}.`,
        d.nodeLicence ? `  node licence: ${d.nodeLicence}` : '',
        d.nodeUrl ? `  node url    : ${d.nodeUrl}` : '',
        '',
      ];
      if (d.mode === 'node') {
        lines.push(
          `Node status: ${n.reachable ? 'LIVE' : (n.configured ? 'NOT RESPONDING' : 'NOT DECLARED')}` +
          (n.latencyMs !== undefined && n.reachable ? ` (${n.latencyMs} ms)` : ''),
        );
        if (n.note) lines.push(`  ${n.note}`);
        if (n.reachable) {
          lines.push('', 'The witness is configured and its node is up. It will produce evidence now.');
        } else {
          lines.push(
            '',
            'The configuration is still correct. A node that is not up yet is not a configuration',
            'error - when the node starts, this same installation produces evidence. Nothing is',
            'rebuilt, redeployed or re-declared.',
          );
        }
        lines.push('');
      }
      lines.push(
        d.mode === 'node'
          ? 'This instance is now the node operator\'s own witness. Its new receipts are the NODE\'s evidence of what it executed, and it will refuse to sign a receipt about any other node.'
          : 'This instance is now the buyer-side client. Its receipts are the BUYER\'s evidence of what the node returned to it.',
        '',
        'This is the instance\'s OWN declaration. It is signed into every new receipt, so it cannot be changed unnoticed, but a verifier cannot independently prove the witness really is the node.',
        'Existing receipts keep the role they were signed with.',
        'Attestor never moves money.',
      );
      return lines.filter(Boolean).join('\n');
    }),
);

server.tool(
  'attestor_evidence_class_set',
  'MUTATES STATE: declares whether a credential or an agent belongs to PRODUCTION evidence or TESTING evidence, so the audit chain and the console can be read separately. ' +
    'THE CLASS IS THE OPERATOR\'S EXPLICIT DECISION - it is never inferred from a credential\'s or an agent\'s name: ' +
    'a credential called "mcp-integration" is NOT automatically test, and one called "bootstrap" is NOT automatically production. ' +
    'The declaration is stored against the subject\'s STABLE id (a label can be taken again by a later credential), so reclassifying ' +
    'one credential never silently reclassifies the old evidence of another that shared its name. ' +
    'Class "unclassified" withdraws the declaration and returns the subject to the undecided default; the withdrawal is audited too. ' +
    'NO HISTORY IS REWRITTEN: the class of an existing audit entry is derived at read time from the credential that made it, and entries ' +
    'written before credential attribution existed stay unclassified for ever. ' +
    'The change is itself audited, naming the credential that made it. Requires an API key. Attestor never moves money.',
  {
    subjectType: z
      .enum(['credential', 'agent'])
      .describe('What the declaration is about: an API credential or an agent.'),
    subjectId: z
      .string()
      .min(1)
      .max(120)
      .describe('The subject\'s stable id, or - for a credential - its label as the operator reads it off the screen.'),
    class: z
      .enum(['production', 'testing', 'unclassified'])
      .describe('The class to declare. "unclassified" withdraws an existing declaration.'),
    note: z
      .string()
      .max(500)
      .optional()
      .describe('Why the operator declared it, in their words. Optional, but recorded on the declaration.'),
  },
  async ({ subjectType, subjectId, class: cls, note }) =>
    run(async () => {
      const res = await api('/api/evidence/classes', {
        method: 'POST',
        body: { subjectType, subjectId, class: cls, ...(note ? { note } : {}) },
      });
      const withdrawn = cls === 'unclassified';
      const lines = [
        withdrawn
          ? `Declaration WITHDRAWN for ${subjectType} ${res.subjectLabel ?? subjectId}. It is unclassified again.`
          : `${subjectType} ${res.subjectLabel ?? subjectId} is now classified ${String(res.class ?? cls).toUpperCase()}.`,
        `  subject id : ${res.subjectId ?? subjectId}`,
        `  class      : ${res.class ?? cls}`,
        `  previous   : ${res.previous ?? 'none (was unclassified)'}`,
      ];
      if (res.note) lines.push(`  reason     : ${res.note}`);
      lines.push(
        '',
        withdrawn
          ? 'The withdrawal is on the audit chain: the fact that the operator changed their mind is itself evidence.'
          : 'The declaration is on the audit chain, naming the credential that made it.',
        'No historical audit entry was rewritten: an entry\'s class is derived from the credential that made it, at read time.',
        'A permit or an outcome inherits the class of its agent.',
        'Attestor never moves money.',
      );
      return lines.join('\n');
    }),
);

await server.connect(new StdioServerTransport());
