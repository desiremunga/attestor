# Attestor API contract (authoritative)

Base URL: `http://127.0.0.1:8850` (machine surface, loopback only).
All responses are JSON. All mutations require `Authorization: Bearer <key>`.

Error shape: `{ "error": "<message>", "code": "<CODE>" }`
Error codes: `NO_IDENTITY`, `BAD_REQUEST`, `NOT_FOUND`, `PERMIT_DENIED`,
`PERMIT_EXPIRED`, `SPEND_CAP_EXCEEDED`, `CHAIN_BROKEN`, `UNSUPPORTED`, `INTERNAL`.

## Health
`GET /api/health` → `{ service, version, port, chain: {ok, entries}, counts: {...} }`

## Keys
`POST /api/keys` body `{ label }` → `{ id, key, prefix, label, createdAt }`
  - The plaintext `key` is returned ONCE. Only a SHA-256 hash is stored.
`GET /api/keys` → `{ keys: [ { id, prefix, label, createdAt, revokedAt? } ] }`
`POST /api/keys/:id/revoke` → the key with `revokedAt` set.
  - The bootstrap key in `data/api-key.json` is also accepted directly, so a
    fresh install works before any key has been issued.

## Agents (the actors holding authority)
`POST /api/agents` body `{ name, kind, publicKey? }`
→ `{ id, name, kind, publicKey, status, createdAt }`  (`kind`: `local` | `remote` | `service`)

`GET /api/agents` → `{ agents: [ ... ] }`

`GET /api/agents/:id` → agent or 404

## Permits (scoped authority)
`POST /api/permits` body
`{ agentId, aimSlot, endpoint, scope: ["read","write"], expiryAt, spendCap, currency?, note? }`
- `aimSlot` integer (HyperCycle AIM slot index), `endpoint` string (e.g. `/predict`),
  `scope` array of strings (free-form but should include `read`/`write`),
  `expiryAt` ISO string, `spendCap` number (0 = unlimited), `currency` default `USDC`.
→ `{ id, agentId, aimSlot, endpoint, scope, expiryAt, spendCap, currency, status,
   permitHash, issuedAt, revokedAt? }`

`GET /api/permits?agentId=&status=` → `{ permits: [ ... ] }`
`GET /api/permits/:id` → permit or 404
`POST /api/permits/:id/revoke` → permit with `status:"revoked"`, `revokedAt`

## Authority check
`GET /api/permits/:id/check` → `{ permitted: bool, reason: string, permit, spent, remaining }`
`reason` is one of: `granted`, `revoked`, `expired`, `scope_mismatch`, `spend_cap_exceeded`, `agent_inactive`.

## Outcomes (attested results)
`POST /api/outcomes` body
`{ agentId, permitId, nodeLicence, aimSlot, endpoint, method, requestHash?, resultHash?,
   priceDeclared?, priceCharged?, currency?, txId?, attestation? }`
→ `{ id, agentId, permitId, nodeLicence, aimSlot, endpoint, method, requestHash, resultHash,
   priceDeclared, priceCharged, currency, txId, attestation: { payload, signature, algorithm, signedAt },
   createdAt, chainHash }`

`GET /api/outcomes?agentId=&permitId=&nodeLicence=` → `{ outcomes: [ ... ] }`
`GET /api/outcomes/:id` → outcome or 404
`GET /api/outcomes/:id/verify` → `{ valid: bool, reason: string, signer: string }`
  (`reason`: `valid`, `signature_mismatch`, `payload_tampered`, `unknown_signer`, `chain_broken`)

## Relayed AIM call (attested by construction)
`POST /api/call/aim` body
`{ permitId, nodeUrl, nodeLicence, aimSlot, endpoint, method?, payload?, timeoutMs? }`
→ `{ outcome: {...}, node: { url, licence, slot, endpoint }, payment: {...}|null }`
- Performs the HyperCycle node call, records an outcome, and signs the attestation.
- `402 Payment Required` is surfaced as `payment: { required:true, costData, nodeInfo }` with
  `outcome.paymentRequired = true` — it does NOT pay. Attestor never moves money.

## Price declaration and reconciliation
`POST /api/prices/declare` body
`{ nodeLicence, aimSlot, endpoint, declaredPrice, currency }`
→ `{ id, nodeLicence, aimSlot, endpoint, declaredPrice, currency, createdAt }`

`GET /api/prices/declared?nodeLicence=&aimSlot=&endpoint=` → `{ declarations: [...] }`
`GET /api/prices/check?nodeLicence=&aimSlot=&endpoint=&observed=` →
`{ match: bool, declaredPrice, observedPrice, currency, tolerancePct, status }`
(`status`: `match`, `overcharge`, `undercharge`, `unverified`)

## Proof-of-n²-work evidence pack (corroboration, NOT the tilling score)
`GET /api/proof-of-work?nodeLicence=&from=&to=` →
`{ nodeLicence, window: {from,to}, uptime: {samples,reachablePct}, computation: {calls,outcomes,attestedPct},
   reputation: {attestedOutcomes,failedOutcomes,successRatePct}, evidence: {chainOk, entries},
   declaration: "This pack corroborates an operator's own performance claim. It does not compute the HyperCycle tilling score." }`

## Audit chain
`GET /api/audit?limit=` → `{ entries: [ { seq, ts, action, actor, detail, hash, prevHash } ] }`
`GET /api/audit/verify` → `{ ok: bool, entries, brokenAt? }`

## Retention metric (the licence-custody engine)
`POST /api/retention/heartbeat` body `{ installId, userRef? }` → `{ installId, firstSeenAt, lastSeenAt, daysActive, retained: bool }`
`GET /api/retention` → `{ installs: n, retainedInstalls: n, licencesPotential: n, detail: [...] }`
- `licencesPotential` = retained installs × 1024 (the Mosaic per-retained-human figure).

## Exports
`GET /api/export/audit` → `text/plain` full audit chain dump
`GET /api/export/outcomes.csv` → `text/csv`
