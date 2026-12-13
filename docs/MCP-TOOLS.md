# Attestor MCP tools (authoritative)

The MCP server is `addon/mcp/server.js`, registered into Mosaic as the
`attestor` stdio plugin. It exposes exactly **18 tools** — no more, no fewer.

`tests/mcp-e2e.mjs` asserts this list FIRST, before any behaviour is tested.
A rename therefore fails loudly in the test suite rather than silently in the
assistant's hands.

The Vault box "How to use the Attestor MCP tools" carries the same names, so
the agent and the server cannot drift apart.

## The rule that shapes every tool

**The server calls the HTTP API. It never opens the database.** The API is
where the permission gate, the request validation and the hash-linked audit
trail live. A tool that queried storage directly would bypass all three and
return rows the API would have refused.

**Attestor never moves money.** No tool executes a payment, settles an
outcome, transfers funds or signs a transaction. The only payment-related
behaviour in the whole product is surfacing a `402 Payment Required` as a
**price observation**.

## Registration — do this first

A permit can only be issued to a **registered** agent, so registration comes
before any permit.

| Tool | Kind | Purpose |
| --- | --- | --- |
| `attestor_agent_register` | needs a key | Register an agent so it can hold permits. Returns the generated `agt_…` id. |
| `attestor_agents` | read-only | List registered agents with kind, status and public key. |
| `attestor_agent_set_status` | needs a key | Retire (`suspended`) or restore (`active`) an agent. An agent that holds evidence is never deleted — the evidence is never deleted — so suspension is how it is put down: its permits and outcomes are kept, but it authorises nothing and is issued no new permits. Reversible. |

## Read-only tools

These work without a credential.

| Tool | Purpose |
| --- | --- |
| `attestor_status` | Service health, audit-chain integrity, record counts. Start here. |
| `attestor_permit_check` | Whether a permit currently authorises an action, with the reason and remaining spend. |
| `attestor_receipts` | List attested outcomes, filterable by agent, permit or node licence. |
| `attestor_verify_attestation` | Verify a signed outcome attestation and report the signer. |
| `attestor_price_check` | Reconcile an observed price against a declared one: match, overcharge, undercharge, unverified. |
| `attestor_proof_of_work` | The proof-of-n²-work **evidence pack**. Corroborates an operator's own claim; does **not** compute the HyperCycle tilling score. |
| `attestor_retained_users` | Licence-custody retention metric: installs, retained installs, `licencesPotential` (retained × 1024). |
| `attestor_deployment` | Which side this instance is on: `buyer` or `node`, plus the active proof scheme. |
| `attestor_audit` | The recent audit-chain entries with the **acting credential**, the detail and the chain hash, plus the chain-integrity verdict. Use it to answer "who changed this" and "has the record been altered". |

## Key-requiring tools — these need an API key

| Tool | Purpose |
| --- | --- |
| `attestor_agent_register` | Register an agent so it can hold permits. Returns the generated `agt_…` id. |
| `attestor_agent_set_status` | Retire (`suspended`) or restore (`active`) an agent. Evidence is never deleted, so suspension is how an agent that holds evidence is put down. |
| `attestor_permit_issue` | Issue a scoped permit: agent, AIM slot, endpoint, scope, expiry, spend cap, currency. |
| `attestor_permit_revoke` | Revoke a permit. Immediate and irreversible. The record is retained with evidence, never deleted. |
| `attestor_attest_outcome` | Record an attested outcome against a permit, producing the signed receipt. |
| `attestor_call_aim` | Call a HyperCycle AIM node **through** the permit check. |
| `attestor_deployment_set` | Declare which side this instance is on: `buyer` or `node`. In `node` mode the node licence is required. |
| `attestor_disclose` | Selective disclosure of one attested outcome — the requested fields plus the issuer's signature over the full record. Phase 1 is local redaction, **not** zero-knowledge. It needs a key because the API authenticates every call that hands out a signature. |

That is **8 key-requiring tools** and **10 read-only tools**: 18 in total.

## `attestor_call_aim` — the enforcement path

This is the tool that makes the design real rather than decorative.

```
permit check  →  node call  →  outcome recorded  →  attestation signed
```

The permit is verified **before** the call, and the outcome is recorded
**after** it. The receipt is therefore evidence of authority, not a claim
about it.

The end-to-end test proves this against a stand-in AIM node with **no permit
logic of its own**:

- with a live permit, the node receives the call and the outcome is attested;
- after revocation, the call is refused with `PERMIT_DENIED` and the node
  request count **does not increase** — the request never left the service.

## The rhythm for a gated call

1. `attestor_permit_check` — is this permit live, and does it cover this action?
2. `attestor_call_aim` — make the call *through* the permit. Do not call the node directly.
3. If `attestor_call_aim` was unavailable, `attestor_attest_outcome` to record what happened separately, including the declared price.
4. If it failed, record the failure too, so the record is complete.

Skipping step 1 makes the permit decorative. Skipping step 2 means nothing
stops the call being made out of band. Skipping step 3 means no receipt can be
produced.

## Which side is this instance on?

The same service is the **buyer-side client** and the **node-side witness**.
Nothing about the code differs between them — what differs is *whose key
signs* and *whose observations are recorded*.

| Mode | The instance is… | Its receipts are… |
| --- | --- | --- |
| `buyer` (default) | a Mosaic user running it locally, calling a node | the **buyer's** evidence of what the node returned to it |
| `node` | the factory operator's own instance on their node manager | the **node's** evidence of what it executed |

These are **different kinds of evidence**, and a recipient has to know which
one they are holding — a third party's testimony about a node is not the
same as the node testifying about itself.

So the role is **declared, stored, and signed into every receipt**. A
verifier reads `payload.witness.mode` and knows what kind of evidence it
has. `attestor_verify_attestation` reports it as `evidenceKind`.

Two honest limits:

- The role is the witness's **own declaration**. A valid signature proves
  the signer said it; it does **not** independently prove the signer really
  is the node it names.
- A node-side witness may only sign about **its own declared node**. Both
  the attestation route and the AIM call path refuse a receipt for any
  other node licence, with `DEPLOYMENT_MISMATCH`.

`attestor_deployment` reports the current role and the active proof scheme.

### Node mode is plug and play

`attestor_deployment_set` with `mode: 'node'`, a `nodeLicence` and a
`nodeUrl` is the whole configuration step. After that:

- `attestor_call_aim` needs **no** `nodeUrl` and **no** `nodeLicence` — they
  default to the declared values, enforced server-side. A node-side witness
  aimed at a different node is refused with `DEPLOYMENT_MISMATCH`.
- `attestor_deployment` and `attestor_deployment_set` report the node's live
  status: `LIVE` when it answered `/info`, `NOT RESPONDING` when it did not.
- A node that is **down is a correct configuration, not an error**. Both
  tools say so in as many words: the same installation produces evidence as
  soon as the node starts, with nothing rebuilt, redeployed or re-declared.
  Never report a down node as a failed configuration.
- `attestor_call_aim` prints the `witness` line — the role and the node
  licence — on every receipt, so an agent can always tell whose evidence it
  is holding.

## The prover seam

`attestor_disclose` releases **selected fields** of one attested outcome,
together with the issuer's signature over the **full** record.

What Phase 1 guarantees, precisely:

- **It does** let the recipient check the disclosed fields. The signature
  covers the whole payload and the disclosure carries it, so the recipient
  re-derives the hash and confirms the disclosed fields are the ones the
  issuer signed.
- **It does not** let the recipient check the **withheld** fields. The
  issuer could have signed different hidden content.

That second gap is what a zero-knowledge proof closes, and Phase 2 closes
it by plugging a prover into the same interface — `backend/lib/prover.js`.
The routes, the MCP tools and the renderer do not change; only the prover
does.

Phase 1 therefore ships **one** scheme, `local_redaction`, with `zk: false`.
Never describe it as a zero-knowledge proof, a Midnight proof or a ZK
disclosure. It is issuer-side redaction over a signed record.

## Credentials

The key is **not** in the Mosaic plugin registration — that file is
world-readable inside the app profile and gets copied around during support.

It is read at startup from `data/mcp-key.json`, written by
`addon/mcp/setup.js`. `ATTESTOR_API_KEY` in the environment overrides it.

`setup.js` **verifies** the key against the running service before reusing it.
A key file can outlive the key store — after a database reset or a
revocation the file still holds a well-formed key that no longer
authenticates. Blindly reusing it would leave every mutating tool failing
with a 401 and no obvious cause, so the stale key is detected and reissued
automatically.

## What is deliberately absent

- **No `attestor_leaderboard`.** The underlying metrics are already exposed
  through `attestor_receipts` and `attestor_retained_users`; a ranking view
  is a product surface, not a trust primitive.
