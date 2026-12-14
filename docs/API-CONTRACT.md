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
   witness: { mode, nodeLicence, declared },
   createdAt, chainHash }`

`GET /api/outcomes?agentId=&permitId=&nodeLicence=` → `{ outcomes: [ ... ] }`
`GET /api/outcomes/:id` → outcome or 404
`GET /api/outcomes/:id/verify` →
`{ valid: bool, reason: string, signer: string, witness: {...}, evidenceKind: string, caveat: string }`
  (`reason`: `valid`, `signature_mismatch`, `payload_tampered`, `unknown_signer`, `chain_broken`)
  `evidenceKind` says WHICH kind of evidence the receipt is — `buyer-side` or `node-side`.
  `caveat` states that the witness role is the signer's own declaration.

## Deployment role (which side is this instance on?)
`GET /api/deployment` →
`{ mode: 'buyer'|'node', nodeLicence, nodeUrl, declaredAt, declared, modes, meaning, caveat, node, ready, readiness }`
- Defaults to `buyer` with `declared: false` until an operator declares otherwise.
- `meaning` states what the mode implies for the evidence this instance produces.
- `caveat` states that the role is the instance's own declaration.
- `node` is a reachability report on the declared node, produced by a `GET /info`
  on it: `{ configured, reachable, status, latencyMs, info, note }`. In `buyer` mode
  it reports `configured: false` — a buyer-side instance has no node of its own.
  The probe never calls an AIM slot, never prices anything and never moves money.
- `ready` is `true` only in `node` mode when the licence is declared **and** the node
  answered. It is `null` in `buyer` mode.
- `readiness` is an array naming exactly what is missing, if anything. A node that is
  down is reported as a correct configuration that will produce evidence once the
  node starts — not as a misconfiguration.

`POST /api/deployment` body `{ mode, nodeLicence?, nodeUrl? }` (requires a key)
→ the stored role, plus the same `node` / `ready` / `readiness` report. The node is
probed immediately, so the operator learns right away whether the node they just
pointed at is up.
- `mode` must be `buyer` or `node`; anything else is 400.
- `mode: 'node'` **requires** `nodeLicence` — a node-side receipt that does not say
  which node it came from is not evidence about any node in particular.
- In `node` mode, both `POST /api/outcomes` and `POST /api/call/aim` refuse a receipt
  for any other node licence with `409 DEPLOYMENT_MISMATCH`. A node-side witness signs
  about its own node only.

### Node mode is plug and play
In `node` mode, `POST /api/call/aim` **defaults** `nodeUrl` and `nodeLicence` to the
declared values, so the operator configures the node once and every later call needs
neither. The defaults are enforced server-side, not by convention: a node-side
witness aimed at a different node URL is refused with `409 DEPLOYMENT_MISMATCH`.
When the node comes up, the same installation produces evidence — nothing is rebuilt,
redeployed or re-declared.

## The prover seam (selective disclosure)
`GET /api/prover` →
`{ active: 'local_redaction', zk: false, disclosableFields: [...], provers: [...], note }`
- Phase 1 ships exactly ONE prover, `local_redaction`, with `zk: false`.
- `provers[].guarantees` and `provers[].doesNotGuarantee` state its limits in the response.
- A zero-knowledge prover registers behind the same interface in Phase 2; the routes,
  the MCP tools and the renderer do not change.

`POST /api/disclose` body `{ outcomeId, fields?: string[], scheme?: string }` (requires a key)
→ `{ outcomeId, disclosure: { scheme, zk, disclosed, withheld, note }, signature, algorithm, verifiable }`
- `fields` defaults to every disclosable field. A field outside the disclosable set is
  refused with 400 rather than silently ignored.
- The disclosure carries the issuer's signature over the FULL payload, so the recipient
  can re-derive the hash and confirm the disclosed fields are the ones the issuer signed.
- It does NOT prove the WITHHELD fields were truthful. It is issuer-side redaction over
  a signed record, not a zero-knowledge proof, and must never be described as one.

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
`GET /api/audit?limit=&action=&class=` → `{ entries: [ { seq, ts, action, actor, detail, hash, prevHash, evidenceClass, credentialLabel } ] }`

The `actor` is the **verified credential** that made the change, rendered as
`key:<label>` (for example `key:bootstrap`, `key:mosaic-renderer`). It is
derived from the API key the service checked, never from a client-supplied
field. A caller may additionally send `X-Agent-Id`; that value is recorded
inside `detail` as `callerAgentId` and is a **claim**, clearly distinct from
the authenticated actor. Entries written before actor attribution existed
carry the older generic actor and are not rewritten.
`GET /api/audit/verify` → `{ ok: bool, entries, brokenAt? }`

`action` restricts the chain to one action. `class` restricts it to one
evidence class — `production`, `testing` or `unclassified` — and the filter is
applied **before** the row limit, so a filtered list is the whole matching
population and not a page of it. A blank `class` is **no filter**, not an
error; an unknown class is a **400**, not a 500.

`evidenceClass` is **derived at read time** from the class the operator
declared for the credential that made the entry (see below). `credentialLabel`
is the label that actor was resolved from, or null for an entry with no
credential behind it.

## Evidence classes (production vs testing)
`GET /api/evidence/classes` → `{ classes: [ { subjectType, subjectId, subjectLabel, class, note, setBy, setAt } ], counts: { production, testing, unclassified, total } }`

`counts` is an aggregate over the **whole chain**, not over the rows a caller
happened to have loaded. The list endpoints carry the same `?class=` filter:
`GET /api/agents?class=`, `GET /api/permits?class=`, `GET /api/outcomes?class=`.
A permit and an outcome inherit the class of their **agent**.

`POST /api/evidence/classes` body `{ subjectType, subjectId, class, note? }` → `201 { subjectType, subjectId, subjectLabel, class, note, previous }`

- `subjectType` is `credential` or `agent`.
- `subjectId` accepts a credential **label** or a stable id, and an agent id.
  The server resolves it to the stable id before writing. A label held by
  more than one live credential is **ambiguous** and is refused with
  `409 AMBIGUOUS_SUBJECT` rather than resolved to whichever was found first.
- `class` is `production`, `testing` or `unclassified`. `unclassified`
  withdraws the declaration. An unknown value is a **400**, not a 500.
- The route **requires an API key** and the change is **audited** as
  `evidence.class`, with the verified credential that made it as the actor.

`DELETE /api/evidence/classes/:subjectType/:subjectId` → `200 { …, class: 'unclassified', previous }`
Withdraws a declaration. The withdrawal is audited too.

The class is the operator's **explicit decision**. It is never inferred from a
credential's or an agent's name: `mcp-integration` is not automatically test and
`bootstrap` is not automatically production. Declarations are stored against
the subject's **stable id**, so a later credential taking an old label cannot
reclassify the old evidence. **No audit row is rewritten** — an entry's class
is derived at read time, and entries written before attribution existed stay
`unclassified` for ever.

## Retention metric (the licence-custody engine)
`POST /api/retention/heartbeat` body `{ installId, userRef? }` → `{ installId, firstSeenAt, lastSeenAt, daysActive, retained: bool }`
`GET /api/retention` → `{ installs: n, retainedInstalls: n, licencesPotential: n, detail: [...] }`
- `licencesPotential` = retained installs × 1024 (the Mosaic per-retained-human figure).

## Exports
`GET /api/export/audit` → `text/plain` full audit chain dump
`GET /api/export/outcomes.csv` → `text/csv`
