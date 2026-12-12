# Attestor — Business Brief

*An evidence and control plane for AI agents that buy services.*
Local project reference: `C:/Users/User/attestor` · This brief describes what the
software does today, honestly, so it can be pitched without over-claiming.

---

## 1. The problem, in one paragraph

AI agents have become **buyers**. An agent now calls a paid AI service, receives
an output, and incurs a charge — without a human in the loop at any point. Three
things that have always been true of commercial transactions have quietly become
false in this new one:

1. **Authority is unbounded.** To let an agent spend money, you hand it a
   credential. If the agent loops, misbehaves, or is driven by a prompt
   injection, the blast radius is your wallet and your reputation. There is no
   primitive for *"here is £2 of inference, for 30 minutes, against these
   scopes, revocable right now."* You get a god-token or nothing.

2. **The invoice is not evidence.** When a service says *"you were charged 8
   credits and here is your output,"* the buyer holds no signed receipt they can
   verify later. A dispute — *"I did not get that output," "I was not charged
   that"* — has no tiebreaker. At $0.03 nobody cares. At ten million agent calls
   a month, the dispute surface is a balance-sheet item.

3. **Nobody can audit the agent.** Regulators, boards, insurers and auditors are
   all now asking for a record of what autonomous systems did. Central tracing
   platforms do log calls — but they are *the vendor's* logs. The buyer does not
   hold them, cannot independently verify them, and cannot show them to a
   regulator without the vendor's cooperation.

Every existing answer has the same shape: **route everything through one central
party and trust it.** Payment protocols trust a facilitator. Observability
platforms trust a SaaS vendor whose logs the buyer cannot verify. Hardware
attestation trusts a specific vendor's silicon estate. Trust is the business
model, and trust is what the buyer was trying to get away from.

---

## 2. The argument

### 2.1 The structural insight: two independent witnesses

Attestor takes the opposite position to the rest of the market.

> **Both sides run their own instance. Each produces its own independently
> signed evidence. Neither side's record is trusted by default — because
> neither side needs to be trusted for it to be *verifiable*.**

- A **buyer-side client** records what the buyer *received*. It signs that.
- A **node-side witness** records what the node *executed*. It signs that.
- Either party can hand its record to a third party — an auditor, a
  counterparty, a regulator — who verifies the signature against a public key
  **without needing the other party's cooperation and without needing to trust
  a central operator.**

This is the whole product thesis. The buyer does not need the service provider
to grant them an audit right, and the provider does not need to expose its
internal logs to win enterprise business. Evidence becomes a **protocol between
two parties** rather than a report from a vendor.

The two roles are genuinely different kinds of evidence — a third party's
testimony *about* a node is not the node testifying *about itself* — so the
witness role is **declared, stored, and signed into every receipt**. A verifier
reads the witness field and knows exactly what kind of statement they are
holding.

### 2.2 The wedge: we are not a payment rail

Attestor **never moves money**. It never settles, never transfers funds, never
signs a blockchain transaction. A `402 Payment Required` is treated as a **price
observation**, nothing more.

This is a deliberate commercial choice, and it is the single most important
thing to understand about the opportunity:

- A payment rail is a regulated business. It needs licensing, custody, KYC/AML,
  merchant acquiring, chargeback operations, network effects, and years.
- An **evidence and control layer** needs none of those. It sits *beside* the
  rail the client already has, and it only has to be trustworthy and useful.

So Attestor is **complementary to the agent-payment protocols the market is
standardising on** — it is the receipt and the control that those protocols do
not provide. "You are already paying per call through x402 / AP2 / your
existing card rail. Now you can prove what you got, and cap what your agent can
spend while it does it." Adoption is additive, not a rip-and-replace.

It is equally complementary to the observability platforms enterprises already
run: *"You already trace. That is fine — keep it. This is the part the buyer
holds, verifies without you, and can hand to a regulator."*

### 2.3 The three value pillars

| Pillar | What it does | Who feels it | Who buys it |
| --- | --- | --- | --- |
| **Control** | Scoped, expiring, revocable, **spend-capped** permits for every agent purchase, enforced at the access point | Buyer | Enterprise agent platform / AI FinOps teams |
| **Evidence** | Signed, independently verifiable receipts for what was delivered, in a tamper-evident hash-linked chain | Both sides | Buyers (audit, disputes) **and** providers (chargeback defence, SLA proof, enterprise credibility) |
| **Reconciliation** | Declared price per outcome compared against observed price — **no money moves** | Both sides | Buyers (catch billing errors) **and** providers (prove they charged what they quoted) |

**The two-sided nature is the commercial engine.** The buyer has budget, pain and
a compliance duty — that is the land-and-expand motion. The provider has a
*revenue* reason to install: an operator who can produce a signed delivery
record wins the enterprise deals that buyers will not otherwise risk. The same
binary, installed on both sides, plays both roles; only the declaration
changes.

### 2.4 Why now

- Agents are in production and hold real budgets. This was a theoretical
  problem in 2024; it is a line item in 2026.
- Agent-payment protocols have made per-call AI commerce *normal*, which means
  the volume of unattested micro-transactions is about to become very large.
- Accountability obligations for AI systems are **in force now, not next year**
  (see the drivers section below) — and the burden falls on the **deployer**,
  who is exactly the party that does not hold the logs.
- The two-sided evidence model is only possible once both a buyer and a provider
  can run the same small local tool — which is now true.

---

## 3. Who uses it, and what for

### 3.1 Individuals and small operators

| Who | What for | Which capability |
| --- | --- | --- |
| **Independent agent developers** | Stop a runaway agent draining the account. Cap, scope and revoke one agent's authority without touching the rest of the system | Spend-capped, revocable permits |
| **AI consultants and freelancers** | Hand the client a signed evidence pack of what the agent actually did, on what authorisation, at what price — instead of a screenshot | Receipts, reconciliation, chain |
| **Researchers and evaluators** | Reproducible, signed experiment records; prove which run produced which result | Receipts, audit chain |
| **Privacy-conscious builders** | Share proof of a transaction without sharing the underlying content (Phase 2: zero-knowledge selective disclosure) | Prover seam |
| **Independent node / capacity operators** | Become the provider enterprises can actually audit; charge a premium for evidence-grade service | Node-side witness |
| **Anyone self-hosting agents on a personal machine** | Same blast-radius control, without enterprise procurement | Permits, revocation |

### 3.2 Institutions

| Institution | What for | Which capability |
| --- | --- | --- |
| **AI service providers / node operators** | Win enterprise deals that require auditability; defend against billing disputes; prove SLA and price promises; deliver evidence without exposing internal logs | Node-side witness, reconciliation, receipts |
| **Enterprises running agents in production** (banking, insurance, telecoms, logistics, retail) | Govern AI spend at the agent level; hold a tamper-evident record of every autonomous action; answer the board and the regulator | Permits, receipts, chain |
| **Financial institutions** | Evidence-grade records for AI-driven decisions and agent activity; per-agent spend governance. Critically: **no fund movement and no custody**, so deploying it does not create new regulated activity | Permits, receipts, reconciliation |
| **Healthcare providers and health systems** | HIPAA-aligned controls for AI-assisted workflows — decision audit trail, consent state, retained evidence — and Phase 2 selective disclosure so evidence can be shown without exposing clinical content | Chain, prover seam, retention |
| **AI agent marketplaces, aggregators and brokers** | A standard permit + receipt standard so downstream buyers can verify work performed by sub-agents they did not run | Permits, receipts, verification |
| **Insurers and warranty providers** | Proof of service delivery for claims; evidence that a covered service was actually rendered | Receipts, chain |
| **Legal, audit and e-discovery firms** | Chain of custody for AI-produced work product; tamper-evidence over the record | Chain, verification |
| **Public sector and government** | Demonstrable AI accountability in tenders and in deployed services | Chain, receipts, permits |
| **BPO and managed service providers** | Bill-back evidence to enterprise clients; defensible unit economics per agent task | Reconciliation, receipts |
| **AI governance / model-risk functions** | The *control framework*, not just the logs — a bounded-authority model to write into policy | Permits, deployment role |
| **Central AI marketplaces (e.g. HyperCycle-style capacity markets)** | Make per-outcome priced capacity commercially legible to enterprise buyers, by attaching a verifiable receipt and a declared price to every unit of work | Node-side witness, reconciliation |

### 3.3 What it is explicitly **not** for

Say this out loud in a pitch — precision buys credibility, and each of these is
something a sophisticated buyer will assume.

- **Not a payment rail.** No settlement, no custody, no transfer.
- **Not a replacement for observability.** It does not replace LangSmith,
  Arize or your logs. It records what a *commercial transaction* was, in a form
  the buyer holds and can verify.
- **Not a model-quality or evaluation platform.** It says what happened, not
  whether the output was good.
- **Not a certification.** It produces evidence; it does not grant compliance.
- **Not a blockchain product.** Local signatures, a local hash chain, no tokens,
  no gas, no consensus.

---

## 4. Honest limits — state these before the client does

These are properties of the design, not gaps. A client who discovers them
later loses trust; a client who hears them up front trusts everything else.

| Limit | What it actually means | Why it is a feature, not a bug |
| --- | --- | --- |
| **The witness role is a self-declaration.** A valid signature proves the signer *said* it was the node. It does not independently prove the signer really is that node. | Stated in the API, the MCP output and the UI, and reported as `evidenceKind` on verification | Honest identity binding is Phase 2 (hardware attestation / ZK). Overclaiming here is how credibility gets destroyed |
| **Phase 1 disclosure is local redaction, not zero-knowledge.** It releases selected fields plus the issuer's signature over the full record. It proves *what was disclosed* was signed — it does **not** prove what was withheld. | The API reports `zk: false` on every disclosure. It is never described as a ZK proof | The prover is a real provider interface; a zero-knowledge provider registers behind it in Phase 2 without changing the API, the MCP tools or the UI |
| **Evidence is retained, never deleted.** Revocation sets a state; it does not erase the record. | Permits with evidence are revoked, never deleted; no cascade may silently orphan evidence | Evidence that can be quietly removed is not evidence |
| **The node-side mode has not yet been exercised against a live HyperCycle node.** It is implemented and enforced, and tested against a live fake node. | The server refuses a node-side receipt about any other node, and reports a down node as *not up yet* rather than *misconfigured* | Saying this is what makes the rest of the claim credible |

---

## 5. Objection handling

| Objection | Answer |
| --- | --- |
| *"Isn't this what our tracing platform does?"* | They hold the logs; you do not. We produce a signed record **you** hold, verifiable against a public key with no vendor relationship and no vendor's permission. Different buyer, different holder, different obligation. |
| *"Isn't this what x402 / AP2 does?"* | Those move money. We prove what was bought and delivered, and cap what an agent may spend before it spends it. We sit beside them and depend on none of them. |
| *"Do we need to put this on a blockchain?"* | No. Local Ed25519 signatures and a local hash-linked chain. No tokens, no gas, no consensus, no custody question, no new regulated activity. |
| *"What does it cost in latency?"* | A local HTTP call and a signature. The node reachability probe is cached so a polling panel cannot slow the path. |
| *"Who holds the signing key?"* | The operator of each deployment holds their own. Nothing is shared centrally, and each credential is independently revocable without touching the others. |
| *"What if the provider disputes it?"* | That is the point. The buyer holds its own signed record and does not need the provider's cooperation to verify it — and the provider holds its own for the same reason. |
| *"Is this legal advice / does this make us compliant?"* | No. It produces evidence. Your counsel determines whether it satisfies your obligation. We never claim "HIPAA-compliant"; we enumerate the controls. |

---

## 6. Commercial shape (proposal, not validated pricing)

- **Buyer-side licence** — per agent, per agent fleet, or per seat, with the
  receipt and chain export included. Priced against the AI spend it governs:
  the product defends a budget line, so it should be priced as a fraction of
  what it protects.
- **Node-side witness licence** — per node or per node operator, positioned as
  *revenue enablement* (enterprise-credible provider) rather than as a cost.
- **Compliance / evidence export** — a records product for regulated buyers:
  signed receipt bundles, chain verification, retention reporting.
- **Phase 2 zero-knowledge disclosure** — the premium tier: prove a
  transaction without revealing its content, for buyers whose content cannot
  be shared.
- **Services** — evidence-layer design and integration for buyers who need the
  control mapped to their own procurement language.

---

## 7. The ask, and the proof already in hand

**The ask:** a pilot with one enterprise buyer running agents against at least
one third-party AI service, and one node operator on the supply side.

**What exists today** (all of it working, not a prototype):

| Capability | State |
| --- | --- |
| Scoped, expiring, revocable, spend-capped permits | Implemented, enforced at the access point |
| Ed25519-signed receipts + independent verification | Implemented, verifiable with a public key alone |
| Declared-vs-observed price reconciliation | Implemented, moves no money |
| Hash-linked audit chain | Implemented, chain integrity verified |
| Buyer-side and node-side modes | Implemented, role signed into every receipt |
| Node-mode plug-and-play | Declared once; calls then default to the declared node; foreign-node receipts refused |
| Selective disclosure | Real provider seam; Phase 1 provider is explicitly non-ZK |
| MCP tools for the assistant | 16 tools, registered and live |
| Operator UI in Mosaic | Six panels, deployment/liveness/readiness, evidence console |
| Agent knowledge base | Vault box, policy prose only — no PHI, no keys, no clinical text |
| Test suite | 205 automated checks passing (139 integration/security, 52 MCP end-to-end, 14 route sweep) |

---

## 8. Sources for the market and regulatory claims

<!-- RESEARCH_PLACEHOLDER -->

---

*Attestor never moves money, never signs a blockchain transaction, never
settles an outcome, and never claims to compute the canonical HyperCycle tilling
score. The proof-of-work pack it produces is corroborating evidence only.*
