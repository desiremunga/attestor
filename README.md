# Attestor

**The authority and attestation plane for Mosaic agents.**

Attestor answers one question that every other add-on has to guess at:

> *Was this agent actually allowed to do that — and can I prove it later?*

It issues **scoped permits** — agent, AIM slot, endpoint, scope, expiry, spend
cap, currency — and enforces them **at the access point**, not merely on
paper. It then records what happened, signs a receipt, and chains every
mutation into a tamper-evident audit log.

Attestor is **infrastructure, not a vertical application**. Other Mosaic
add-ons are expected to consume its permits, receipts and verification
service rather than reimplement authorization and audit.

---

## The design rule

```
permit check  →  action  →  outcome recorded  →  attestation signed
```

A permit that is only *displayed* is a suggestion. A permit that is *checked*
is authority.

The end-to-end test proves this against a stand-in AIM node that has **no
permit logic of its own**: with a live permit the node receives the call and
the outcome is attested; after revocation the call is refused with
`PERMIT_DENIED` and the node's request count does not increase — the request
never left the service.

---

## What it does

| Capability | Where |
| --- | --- |
| Scoped, expiring, revocable, spend-capped permits | `POST /api/permits` |
| Enforcement at the access point | `POST /api/call/aim` |
| Signed outcome receipts (Ed25519) | `POST /api/outcomes` |
| Independent signature + chain verification | `GET /api/outcomes/:id/verify` |
| Price reconciliation against declared `price_per_outcome` | `GET /api/prices/check` |
| Proof-of-n²-work **evidence pack** (corroboration, not the score) | `GET /api/proof-of-work` |
| Hash-linked audit chain | `GET /api/audit`, `GET /api/audit/verify` |
| Every audit entry names the **credential** that made the change | `actor: key:<label>` on each entry |
| Licence-custody retention metric | `GET /api/retention` |
| Deployment role: buyer-side client or node-side witness | `GET /api/deployment`, `POST /api/deployment` |
| Selective disclosure behind a prover seam (Phase 1: local redaction, **not** ZK) | `GET /api/prover`, `POST /api/disclose` |
| Explicit, audited removal of an agent that has no evidence | `DELETE /api/agents/:id` |
| Evidence classes: explicit production/testing policy over credentials and agents | `GET/POST/DELETE /api/evidence/classes` |
| 19 MCP tools for the assistant | `addon/mcp/server.js` |
| Node plug-and-play readiness check (against a stand-in or a real node) | `npm run node:plug-play` |
| Operator UI | `addon/mosaic-addon/attestor/renderer/` |
| Agent knowledge | Mosaic Vault box "Attestor" |

### Who the audit chain says did it

Every audited mutation records an **actor**, and the actor is derived from the
API key that the service *verified* — not from anything the caller sent. It
looks like `key:bootstrap`, `key:mosaic-renderer`, `key:mcp-integration`, and
so on, so "who changed this" is answerable from the record itself.

A caller may also send `X-Agent-Id`. That is a **claim**, not an
authentication: it is stored separately, labelled as a claim, and it never
becomes the actor. A caller cannot promote itself to another agent's
authority by setting a header.

Entries written before this attribution existed keep the older generic actor.
The chain is append-only, so history is never rewritten to look better than it
was.

### Which of it is real work and which is test activity

The chain answers **who**. It does not answer **whether** the change was real
operator work or test activity — a probe, a harness and a verifier leave
records shaped exactly like an operator's records. So the evidence class is an
**explicit operator declaration**, never a guess:

- The class is `production`, `testing` or `unclassified`. `unclassified` is a
  real answer: nobody has decided, and the console says so.
- It is **never inferred from a label**. `mcp-integration` is not automatically
  test and `bootstrap` is not automatically production — a label says which
  *consumer* a credential is for, not what the operator was doing with it.
- It is stored against the subject's **stable id**, not its label, because a
  label can be taken again by a later credential. An old label's evidence is
  bridged through that credential's validity window, so reuse cannot silently
  reclassify old evidence.
- **No history is rewritten.** An entry's class is *derived at read time* from
  the credential that made it; entries written before attribution existed stay
  `unclassified` for ever. Absence of a proven credential is not proof of test
  activity.
- A permit and an outcome inherit the class of their **agent**.
- The declaration is itself **audited**, naming the verified credential that
  made it.

Declare and read it over HTTP (`GET/POST/DELETE /api/evidence/classes`), over
MCP (`attestor_evidence_class_set`, and `attestor_audit`'s optional `class`
filter), or in the console, which carries a class filter, a badge on every
row and per-class counts taken from the service's whole-chain totals.

### What a call is allowed to reach

`POST /api/call/aim` is the only route that turns client input into an
outbound request, so it carries the strictest rules in the service:

- the **node URL** may be a public host, or a private/local address the
  operator has **declared** (`POST /api/deployment { mode:'buyer', nodeUrl }`).
  Otherwise a caller could point a call at the cloud metadata service or a
  LAN admin page and use Attestor as a request proxy for the operator's
  own network. (The check is on the literal host, so a public name that
  resolves to a private address is a known limit.)
- the **endpoint** is confined to the AIM slot path — no traversal, no
  query, no fragment, no percent-encoding.
- the node's response body is **bounded**, and its `/info` body is filtered
  to the node's identity fields before it is returned.
- a **permit is bound to the slot and endpoint it was issued for**: a permit
  granted for one endpoint cannot be spent on another.
- a **node-side witness** refuses a node that reports a licence other than
  the one it witnesses.

---

## Deployment target: buyer-side client **and** node-side witness

The same service is both. Nothing about the code differs between them —
what differs is *whose key signs* and *whose observations are recorded*.

| Mode | The instance is… | Its receipts are… |
| --- | --- | --- |
| `buyer` (default) | a Mosaic user running it locally, calling a node | the **buyer's** evidence of what the node returned to it |
| `node` | the factory operator's own instance on their node manager | the **node's** evidence of what it executed |

These are different kinds of evidence, and a recipient has to know which
one they hold — a third party's testimony about a node is not the same as
the node testifying about itself. So the role is **declared, stored, and
signed into every receipt**; a verifier reads `payload.witness.mode` and
knows what kind of evidence it has. `attestor_verify_attestation` reports it
as `evidenceKind`.

The role is the witness's **own declaration**. A valid signature proves the
signer said it; it does not independently prove the signer really is the
node it names. A node-side witness is also **restricted to its own declared
node** — both the attestation route and the AIM call path refuse a receipt
for any other node licence with `409 DEPLOYMENT_MISMATCH`.

**Buyer-side first was the right call**, and it is what this machine runs.
The node-side mode is the same binary on the operator's machine with the
role declared; it needs a live HyperCycle node to exercise against, so it
is implemented and enforced here but not verified end-to-end against a real
node.

### Node mode is plug and play

When the node is live, the operator does **not** rebuild, redeploy or
reconfigure anything. They declare the node once, and the same installation
produces evidence from then on.

```bash
# Once, on the node manager:
curl -X POST http://127.0.0.1:8850/api/deployment \
  -H "Authorization: Bearer $KEY" \
  -d '{"mode":"node","nodeLicence":"<the node licence>","nodeUrl":"http://<node-host>:<port>"}'
```

That one call:

- **probes the node immediately** — a `GET /info` reachability check, and it
  reports whether the node answered. Nothing else is touched: no AIM slot is
  called, nothing is priced, no money moves.
- **makes the node the default** — from then on `attestor_call_aim` needs no
  `nodeUrl` and no `nodeLicence`. They are filled in from the declaration.
  This is enforced in the server, not by convention: a node-side witness
  pointed at a different node is refused with `409 DEPLOYMENT_MISMATCH`.
- **makes the instance refuse other nodes** — a node-side receipt can only be
  about the node its own instance runs.

**A node that is down is a correct configuration, not an error.** The panel
and the MCP both report `LIVE` / `NOT RESPONDING` and say plainly that the
configuration is still correct and will produce evidence once the node
starts. The distinction is deliberate: "not up yet" must never be mistaken
for "misconfigured", because the response to those two is different — one
waits, the other needs a rebuild.

`GET /api/deployment` returns a `readiness` array naming exactly what is
missing, if anything, and `ready: true` only when the licence is declared
**and** the node answered.

---

## When the HyperCycle node arrives

The node does not exist yet, so node-side mode is verified against a
stand-in that speaks the same shape (`GET /info` with a licence, plus the
AIM slot endpoints). The claim under test is that **the shipped
installation is ready without a rebuild, a redeploy or a config-file
edit**.

```
npm run node:plug-play
```

That declares node mode **once** with the licence and the node URL, issues
a permit, and then makes a call naming **neither** the licence nor the URL
— the declaration must supply both. It then proves the receipt is
node-witnessed, licence-bound, slot-bound, signed and independently
verifiable; that a node reporting a **different** licence is refused with
`409 DEPLOYMENT_MISMATCH`; and that a node that is **down** is reported as
"not up yet" rather than as misconfigured. It restores the previous
deployment role on the way out.

To run it against a **real** node:

```
ATTESTOR_NODE_URL=https://<node> ATTESTOR_NODE_LICENCE=<licence> npm run node:plug-play
```

The check is a mutation check, so it uses the authenticated path with the
renderer's own key — it proves the real permission gate, not a bypass.

---

## What it will never do

These are **hard limits, not gaps**. They are not planned features and must
not be promised.

- **Never moves money.** No payment execution, no settlement, no fund
  transfer, no blockchain signing. A `402 Payment Required` is surfaced as a
  **price observation** — never paid.
- **Never signs for a settlement layer.** A chain-level HyperCycle
  attestation is a different artefact and must not be presented as this one.
- **Never holds patient records or sensitive content.** The Vault box holds
  policy material and pointers only.
- **Never deletes evidence.** Revocation sets a state and keeps the record.
  Child rows are removed explicitly, never by a silent cascade that would
  orphan the evidence.
- **Never grants unbounded authority.** No wildcard permit, no unlimited
  spend cap.

---

## The three ecosystems, and which is authoritative for what

**Mosaic is the runtime.** It provides the add-on surface, the AIM node
tools, the Vault, the MCP plugin, the agent workflows and the payment
convention where an outcome carries a declared `price_per_outcome`. Attestor
follows those conventions rather than inventing new ones.

**HyperCycle is the economic authority, and Attestor does not impersonate
it.** A node factory is an on-chain capital and licence entity: the factory
is an ERC-1155 on Ethereum, the ANFE is an ERC-721 on Base, licences are held
at Level 10+, and the canonical Tilling score comes from proof of n²-work —
uptime × computation × reputation. **That score is HyperCycle's to compute.**
Attestor records uptime, calls served, success rates and price
reconciliation as *corroborating evidence*, and must never present its own
count as the canonical score.

**Midnight is the future identity and proof plane.** Selective disclosure and
zero-knowledge proofs belong there. Phase 1 ships the **seam** for them —
`backend/lib/prover.js` — with one honest, non-ZK implementation behind it,
so Phase 2 is a plug-in rather than a redesign. Phase 1 does not depend on
a prover being available. Midnight Passport was assessed and is not a
buildable product dependency.

> **What Phase 1's disclosure actually proves.** `POST /api/disclose`
> releases selected fields of a signed record together with the issuer's
> signature over the **full** record. The recipient can therefore check that
> the disclosed fields are the ones the issuer signed. The recipient
> **cannot** check the withheld fields — the issuer could have signed
> different hidden content. Closing that gap is exactly what a
> zero-knowledge proof does, and it is Phase 2's job. The Phase 1 scheme is
> named `local_redaction` and reports `zk: false`. Never describe it as a
> zero-knowledge proof, a Midnight proof or a ZK disclosure.

The three planes are deliberately separate:

1. Local authority and signed permits — **present now**
2. Midnight identity and selective disclosure — designed now, proven later
3. HyperCycle settlement and economics — later

**No live external dependency.** Attestor does not require the HyperInsight
API, TODA/IP or any hosted service, so there is no credential path and no
upstream outage risk.

---

## Install

```bash
npm install
npm run install-service    # Windows scheduled task "Attestor API", runs at logon
npm run install-addon      # into Mosaic's addon-state.json
npm run register-mcp       # into Mosaic's mcp-plugins.json
npm run vault:seed         # the "Attestor" Vault box, for the agent

npm run doctor             # prove the whole install is good
```

**One service per machine.** The scheduled task name (`Attestor API`) and
the port (`8850`) are machine-wide resources, and there is one of each by
design. So a second checkout of this repository is not a second
installation — it is an attempt to take over the first one, and the
failure mode is quiet: the live instance is replaced by a build with an
empty database that reports success. The installer therefore **refuses** to
take over an install that is not its own, and says who owns it:

```
[attestor-service] REFUSING to take over another installation.
[attestor-service]   the scheduled task 'Attestor API' belongs to: C:\...\attestor
```

If the takeover is what you meant, say so explicitly with `--takeover`. To
run a second copy beside the first, give it another port **and** another
task name — both are machine-wide resources:

```bash
ATTESTOR_PORT=8860 ATTESTOR_TASK_NAME="Attestor API (side)" node scripts/install-service.js
```

`npm run doctor` is the single command that tells you whether the install
actually works. It checks the service, the audit chain and its external
anchor, that nothing holds a money-moving capability, the MCP registration
and the tools it names, the add-on, the live renderer (credential present,
no panel error), and the Vault box. It exits non-zero if any check fails.

```
[  ok  ] the service answers - http://127.0.0.1:8850 - attestor 0.1.0
[  ok  ] the audit chain is intact - 192 entries, no break
[  ok  ] the service moves no money - moneyMoved=false
[  ok  ] the audit chain attributes mutations to a credential - key:mosaic-renderer
[  ok  ] the MCP server exposes every tool - 19 live tools
[  ok  ] the renderer holds a credential - a credential is stored in the add-on partition
[  ok  ] the Vault box is seeded - box-1797026850691, 7 topics
...
All checks passed.
```

Run it after any install, after any service restart, and before believing
that a change landed.

The service listens on `http://127.0.0.1:8850` and **refuses to serve
anything but loopback**. It runs detached through a hidden `wscript.exe`
host, so it survives the shell closing.

### What the install needs

| Requirement | Why | If it is missing |
|---|---|---|
| Node.js 23.4+ | the service, the MCP server and the tests. The audit chain is stored in `node:sqlite`, which is only available without a flag from 23.4 | `npm install` fails, or the API dies on `Cannot find module 'node:sqlite'` |
| Windows | the service is a logon scheduled task launched through `wscript.exe` | the service install fails; the API and tests still run on any platform |
| Mosaic Companion, run at least once | the add-on and MCP are registered into its profile | `install-addon` stops with "is Mosaic installed and has it run once?" |

The Windows service is the only Windows-only part. The API, the MCP server
and the whole test suite run anywhere Node does.

`npm run vault:seed` writes through Mosaic's preload bridge over CDP when
Mosaic is running, and writes the vault files directly when it is not. It
never writes files behind a running app's back.

---

## Updating the add-on

The add-on is registered with a **`dev` source**, so Mosaic serves the
renderer *live from this repo*:

```
addon/mosaic-addon/attestor
```

There is no copy step and nothing to reinstall. Edit `renderer/index.html`,
`renderer/app.js` or `renderer/style.css`, then reload the running tab:

```bash
npm run mosaic:cdp        # start (or restart) Mosaic with the debugging port
npm run reload-addon      # reload the add-on tab and verify it came up clean
```

`reload-addon` prints the service state, the key state, the tabs, the audit
chain state and any error text the panel is showing, so a broken build is
caught here rather than by the operator.

### The bundle stamp

The add-on header carries a **bundle stamp** — the mtime of the newest
renderer asset, as reported by the add-on protocol handler. It exists because
the alternative failure is invisible: a reload that silently serves a cached
copy looks exactly like an edit that "didn't work".

```bash
npm run reload-addon -- --expect-change
```

That reloads and **fails if the stamp did not move**. Use it after an edit:
it proves the edit actually reached the running add-on. The same value is on
`window.ATTESTOR_BUILD_STAMP` for the test suites to assert against.

`npm run mosaic:cdp` is needed because Mosaic must be running with
`--remote-debugging-port=9333` for the reload to be scriptable. Without it,
reload by hand: **Addons → Reload**.

---

## Credentials

Keys live in the database as **SHA-256 hashes only**. The plaintext is shown
once at issue and is not recoverable.

| Where | What |
| --- | --- |
| `data/api-key.json` | The bootstrap key. Accepted directly, so a fresh install works before anything is issued. |
| `data/mcp-key.json` | The MCP integration's own key. Written by `npm run register-mcp`. |
| `data/identity.json` | The Ed25519 signing identity. **Never** goes in the Vault. |

The key is **not** in the Mosaic plugin registration — that file is
world-readable inside the app profile and gets copied around during support.

`register-mcp` **verifies** the key against the running service before
reusing it. A key file can outlive the key store: after a database reset or a
revocation the file still holds a well-formed key that no longer
authenticates. Blindly reusing it would leave every mutating tool failing
with a 401 and no obvious cause, so a stale key is detected and reissued
automatically.

### The renderer key

The renderer has no filesystem access, so it cannot read `data/api-key.json`.
The operator pastes the key into the add-on, which keeps it in **that
add-on's own partitioned `localStorage`** — the proven Fluxlane pattern. The
key is never written into `config.js`, the manifest or the plugin
registration.

Without a key the tab still shows live counts and panels and is **read-only**,
rather than failing blank. Mutations fail loudly with a 401/403 rather than
pretending to work.

---

## Tests

```bash
npm test                 # 159 integration + security checks against a scratch database
npm run test:mcp         # 69 MCP end-to-end checks against its own scratch service
npm run test:routes      # 14 route-sweep checks, including every POST route's refusal path
npm run test:api-hardening # 63 HTTP edge checks
npm run test:evidence-class # 68 evidence-class checks
npm run test:takeover    # 13 install-ownership checks
npm run test:all         # all of the above: 412 checks
```

The integration suite runs against a **scratch** database — the scratch paths
are set *before* `db.js` is imported, because the module resolves its
database path at import time.

The MCP suite drives the server over stdio exactly as Mosaic does, and asserts
the **tool name list first**, so a rename fails loudly rather than silently
in the assistant's hands.

It also spawns **its own API** on its own port against its own scratch
database. That is not tidiness — Attestor never deletes evidence, so a test
running against the operator's real database would leave permanent revoked
permits and test receipts in a production audit chain that can never be
cleaned up. Correct for the product, wrong for a test.

Finally it reads Mosaic's own `mcp-plugins.json` and asserts that every
`attestor_*` name in the registration description is a tool that exists. The
registration description and the Vault box both name the tools in prose, and
an agent reads that prose before choosing a tool — so a rename that misses
those copies fails silently, in a live conversation, as a confusing error.

---

## Verified in the running application

Not "the installer exited 0" — the actual app, inspected live.

| Check | Result |
| --- | --- |
| Add-on mounts in Mosaic | `mosaic-addon://attestor/index.html` is a live webview target |
| Sidebar entry | "Attestor" appears between the neighbouring add-ons |
| `lastError` | **absent** — the app reports `activated: true` |
| Renderer reaches the API | "service online", real counts, HTTP 200 from the `mosaic-addon://attestor` origin |
| Origin guard | `mosaic-addon://attestor` is allowed; a foreign origin is refused |
| Detached service | scheduled task `Attestor API`, `LastTaskResult = 0`, survives with no console |
| MCP registration | 16 other plugins preserved, no credential in the plugin file |
| Vault | box `box-1797026850691`, 7 entries, the refreshed description is what the app shows, an ungranted agent is **denied** |

The first version of the manifest had no `ipcNamespace`. Mosaic refused it
with `Invalid ipcNamespace: undefined` and the add-on silently never appeared
as a tab — the only evidence was a `lastError` string on the state entry.
The installer had a validator, but it treated `ipcNamespace` as *optional*,
so it reported "Manifest OK" on a manifest Mosaic would reject. The
validator now requires the field, and a negative test proves it rejects a
manifest without it.

---

## The explainer video

Both films are published as a GitHub release, so you can watch them
without building anything:

**[releases/tag/v0.1.0](https://github.com/desiremunga/attestor/releases/tag/v0.1.0)**

| | file | size | md5 |
|---|---|---|---|
| what is Attestor | `attestor-what-is-attestor-1080p30.mp4` | 8,568,664 bytes | `393109fc1385da2aaf1654589ae48592` |
| the problem, and the answer | `attestor-the-problem-and-the-answer-1080p30.mp4` | 11,414,919 bytes | `79229319d49e917354aecaea43eb74cb` |

Both rebuild byte-for-byte from the scripts below, so those hashes are
reproducible rather than incidental. The badge on screen reads 412
automated checks, the item row reads 19 agent tools, and both films end
on the written credit **By Desire Munga**. Each of those claims is
measured by a fail-closed pixel proof with its own control — see
`video/README.md`.

`video/` builds a three-minute animated explainer of what Attestor is and
does it. The narration is generated first, and each Manim scene reads its
own measured duration, so the words and the animations are locked together
rather than aligned by hand.

```bash
python video/narration/generate.py
python video/narration/word_times.py 10_close
python -m manim -r 1920,1080 --fps 30 --media_dir ./video/media video/script.py \
    S01 S02 S03 S04 S05 S06 S07 S08 S09 S10
python video/build.py 1080p30
python video/verify.py
```

`word_times.py` captures the word-level timings that the closing credit
is anchored to. `script.py` refuses to render when those timings were
captured from an older narration, so re-run it after editing
`video/narration/narration_copy.py` — otherwise the render stops with
"the word timings were captured from an older version of this scene's
narration".

The toolchain (Manim, edge-tts, Pillow, NumPy) lives in a virtual
environment OUTSIDE the repository; `video/README.md` has the commands
and the reason.

`build.py` stitches the scenes, mixes the narration onto the video
timeline and burns in the subtitles. `verify.py` checks the result without
anyone having to watch it: duration against the three-minute target, ink
bleeding off the frame edge, blank frames, subtitle cue integrity and
audio levels.

The copy describes only behaviour the implementation actually has, and
scene 09 states the limits outright - that the witness role is a
self-declaration, that phase 1 disclosure is local redaction rather than
zero-knowledge, and that evidence is retained rather than deleted.

---

## Documentation

| File | What |
| --- | --- |
| `docs/API-CONTRACT.md` | The authoritative HTTP API |
| `docs/MCP-TOOLS.md` | The authoritative list of 19 MCP tools |
| `docs/BUSINESS-BRIEF.md` | Client-facing pitch: the argument, the segments, the sourced regulatory drivers, the competitive landscape, and the honest limits |
| `docs/MARKET-LANDSCAPE.md` | The full sourced market research behind §9 of the brief — payment protocols, observability, the IETF receipts cluster, procurement demand |

---

## Layout

```
backend/lib/db.js       storage, permits, outcomes, signing, prices, retention, audit chain
backend/server.js       the loopback API
addon/mcp/server.js     the MCP server (19 tools)
addon/mcp/setup.js      MCP registration + key issuance
addon/vault/seed-vault.mjs   the Vault box, written through the app
addon/mosaic-addon/attestor/ the add-on: manifest + renderer
video/                the three-minute explainer: Manim scenes, Edge TTS narration
video-problem/        the second cut: what is broken about agent transactions
addon/scripts/install-addon.js
scripts/install-service.js    the Windows scheduled task
scripts/attestor-service.vbs  the hidden launcher
tests/run.mjs           integration + security suite
tests/mcp-e2e.mjs       MCP end-to-end suite
```
