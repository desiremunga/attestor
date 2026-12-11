# Attestor MCP tools (authoritative)

The MCP server is `addon/mcp/server.js`, registered into Mosaic as the
`attestor` stdio plugin. It exposes exactly **13 tools** — no more, no fewer.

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
| `attestor_agent_register` | mutates | Register an agent so it can hold permits. Returns the generated `agt_…` id. |
| `attestor_agents` | read-only | List registered agents with kind, status and public key. |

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

## Mutating tools — these need an API key

| Tool | Purpose |
| --- | --- |
| `attestor_permit_issue` | Issue a scoped permit: agent, AIM slot, endpoint, scope, expiry, spend cap, currency. |
| `attestor_permit_revoke` | Revoke a permit. Immediate and irreversible. The record is retained with evidence, never deleted. |
| `attestor_attest_outcome` | Record an attested outcome against a permit, producing the signed receipt. |
| `attestor_call_aim` | Call a HyperCycle AIM node **through** the permit check. |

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

- **No `attestor_disclose`.** Selective disclosure needs the Midnight proof
  plane. Phase 1 is Ed25519 plus hashes plus receipts plus the hash chain, and
  it does not depend on a prover being available. Designed now, proven later.
- **No `attestor_leaderboard`.** The underlying metrics are already exposed
  through `attestor_receipts` and `attestor_retained_users`; a ranking view
  is a product surface, not a trust primitive.
