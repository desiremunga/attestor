# Attestor — Business Brief

*An evidence and control plane for AI agents that buy services.*
Local project reference: the `attestor/` checkout · This brief describes what the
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
standardising on** — it is the *delivery and reconciliation* evidence those
protocols do not provide. That distinction is precise and worth stating out
loud, because the payment protocols have moved faster than most commentary
suggests.

x402 now signs an **offer** on every `402` response and a **receipt** on every
`200` response, and Google's AP2 produces a Checkout Mandate + Receipt and a
Payment Mandate + Receipt that its own specification calls "a non-repudiable
picture of the transaction". Both are real. But both bind the **payment**, not
the **delivery**:

- an x402 receipt carries **no amount and no hash of what was returned**, so it
  proves *payer X paid for resource Y at time T* — not that the service
  delivered what it promised, and not that the amount matches consumption;
- x402's `upto` scheme caps **per request, not cumulatively**, and the cap is
  enforced by the server's own metering;
- the x402 specification explicitly warns verifiers to "distinguish between
  signature validity and signer authorisation" — *"a valid signature proves
  that a specific key signed the artifact. It does not prove that the key was
  authorized to sign on behalf of the service identified by the `resourceUrl`."*
  That gap is a **feature of the category**, not an oversight, and Attestor
  reports it the same way: the witness role is a signed self-declaration
  (§4), not proof of node identity.

So the pitch is: *"You are already paying per call through x402 / AP2 / your
existing card rail. That settles the money. Now you can prove **what came
back**, and **cap what your agent can spend** while it does it."* Adoption is
additive, not a rip-and-replace, and we do not re-implement their rails.
See §9 for the full layer-by-layer comparison.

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
- **The spend-control gap is measured, not asserted.** A Bain & Company survey
  of 150 CFOs and finance leaders at companies with over $1bn revenue found
  **77% report unexpected or unbudgeted agentic AI costs**, but only **17%
  can automatically slow or stop agents when they reach a spending limit**
  ([Bain](https://www.bain.com/insights/ai-agents-are-spending-are-cfos-in-control/)).
  Forrester's Kevin Ogunsua described a surprise OpenAI invoice that
  "roughly equaled what the organization normally spent over a year"
  ([TechTarget](https://www.techtarget.com/news/ai-spending-horror-show-put-agents-on-a-budget-and-demand-results/874000/)),
  and MCP's own x402 RFC cites a developer who ran up **$2,800 in 60 seconds**
  because MCP has no protocol-level budget mechanism
  ([RFC 3229](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3229)).
  Control is the unmet need with a number attached.
- Agent-payment protocols have made per-call AI commerce *normal*, which means
  the volume of unattested micro-transactions is about to become very large.
- Accountability obligations for AI systems are **in force now, not next year**
  — DORA has applied since January 2025, and the GDPR Article 22, ECOA,
  HIPAA Security Rule and US federal-procurement duties are all live (see
  §8.1) — and the burden falls on the **deployer**, who is exactly the party
  that does not hold the logs.
- The AI Act's own logging duties (**Art 12, 19, 26**) were **deferred by
  the AI Omnibus to 2 December 2027** (Annex III) and 2 August 2028 (Annex I).
  That deferral is the window: buyers have a dated obligation ahead of them
  and a standardised record-keeping specification still being written.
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
| Hash-linked audit chain | Implemented, chain integrity verified; every entry names the credential that made the change |
| Buyer-side and node-side modes | Implemented, role signed into every receipt |
| Node-mode plug-and-play | Declared once; calls then default to the declared node; foreign-node receipts refused. Verified end to end against the shipped service by `npm run node:plug-play` (19 checks); the verifier declares its own probe agent as testing evidence and retires it rather than deleting it |
| Selective disclosure | Real provider seam; Phase 1 provider is explicitly non-ZK |
| MCP tools for the assistant | 19 tools, registered and live |
| Operator UI in Mosaic | Seven panels, deployment/liveness/readiness, evidence console, evidence-class policy and filter |
| Agent knowledge base | Vault box, policy prose only — no PHI, no keys, no clinical text |
| Test suite | 412 automated checks passing (159 integration/security, 69 MCP end-to-end, 63 API hardening, 68 evidence class, 13 takeover guard, 14 route sweep, 12 node-URL, 14 spend-cap) |
| Evidence classification | Explicit operator policy separating production evidence from testing evidence, by credential and by agent. Never inferred from a credential's name; stored against a stable id; no history rewritten; every change audited |

---

## 8. Sources for the market and regulatory claims

The demand case for agent auditability is not a forecast. It is a set of
obligations that are **already in force** in several sectors, plus a dated
pipeline of obligations that land in 2027–2028. The table below is what the
research found; each row links to the primary text. **Confirm the dates and
the exact wording against the linked primary source before putting them in a
client commitment** — the short summary here is a sales aid, not legal
advice.

### 8.1 In force today — the binding floor

| Instrument | What it actually requires | Status | Source |
| --- | --- | --- | --- |
| **DORA** — Reg (EU) 2022/2554, Arts 5, 6, 8, 11, 17–19, 26, 28–30, 37 | ICT risk-management framework, a register of information, **traceability and auditability of ICT systems through logging**, major-incident reporting, post-incident root-cause review, and contractual access-to-evidence / audit rights over ICT third parties. Full-text search finds **zero** occurrences of "artificial intelligence" — AI inherits the whole model as an ICT system | Binding since **17 Jan 2025** | [EUR-Lex 32022R2554](https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:32022R2554) |
| **DORA RTS** — Delegated Regs (EU) 2024/1772 and 2024/1773 | Incident classification criteria, materiality thresholds and report content; testing methodology for the ICT risk framework including third-party arrangements. No express AI provision, but they govern the *evidence* | Binding delegated acts, operational within DORA from 17 Jan 2025 | [EUR-Lex 32024R1772](https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:32024R1772) |
| **GDPR Art 22 + CJEU C-203/22** (Dun & Bradstreet Austria, 27 Feb 2025) | For solely automated decisions with legal or similarly significant effect, the data subject must be told the **named criteria and procedures actually used**, and the extent of automated processing — hidden behind "commercial practice" is not enough | Binding; CJEU judgment is binding interpretation | [EUR-Lex 62022CJ0203](https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:62022CJ0203) |
| **ECOA Reg A — 12 CFR §1002.9** (+ CFPB Circular 2022-03) | Specific reasons for an adverse action, accurate and specific. Circular 2022-03 states this applies **regardless of whether the decision used complex algorithms or AI**, and that algorithms may not be used as a pretext | Binding (US federal) | [CFPB Circular 2022-03](https://www.consumerfinance.gov/compliance/circulars/circular-2022-03-adverse-action-notification-ai/) |
| **HIPAA Security Rule — 45 CFR §164.312(b)**, §164.312(a)(2)(iv) | Mechanisms to record and examine activity in systems holding ePHI, and to review those activity records. Not AI-specific, but it covers AI components handling ePHI | Binding (US) | [eCFR 45 CFR 164.312](https://www.ecfr.gov/current/title-45/subtitle-A/subchapter-C/part-164/section-164.312) |
| **OMB M-25-21** (Apr 2025) | Federal agencies must keep an inventory of AI use cases, run impact assessments, document risk-management practices and monitor — with records an authorised official can produce for oversight | Binding on federal agencies | [whitehouse.gov PDF](https://www.whitehouse.gov/wp-content/uploads/2025/02/M-25-21-Accelerating-Federal-Use-of-AI-through-Innovation-Governance-and-Public-Trust.pdf) |
| **OMB M-25-22** (Apr 2025) | Federal AI acquisition must be performance-based: contract terms on ownership/IP, **data and model documentation**, transparency and availability for ongoing performance monitoring, pre-award verification of vendor claims, and post-award monitoring | Binding on federal procurement | [whitehouse.gov PDF](https://www.whitehouse.gov/wp-content/uploads/2025/02/M-25-22-Driving-Efficient-Acquisition-of-Artificial-Intelligence-in-Government.pdf) |
| **OMB M-26-14** (22 May 2026) | Agencies must maintain appropriate event logging of significant system activity for detection, response and forensic analysis, superseding M-21-31, explicitly in light of adversary use of AI | Binding on federal agencies | [whitehouse.gov PDF](https://www.whitehouse.gov/wp-content/uploads/2026/05/M-26-14-Ensuring-Effective-and-Efficient-Agency-Logging-and-Network-Visibility-to-Defend-Against-Evolving-Cyber-Threats.pdf) |

**Why DORA is the sharpest hook:** it is the only driver above that already
imposes live, technology-neutral logging, incident-classification,
root-cause and contractual access-to-evidence duties — and it deliberately
carries **no AI carve-out**. A financial-services buyer cannot argue that
"our agent is different". Everything DORA asks for in an ICT risk framework,
an AI agent transaction is an ICT event.

### 8.2 The dated pipeline — what lands in 2027–2029

| Instrument | What it requires | Applies from | Source |
| --- | --- | --- | --- |
| **EU AI Act Art 12** (record-keeping) | High-risk systems must automatically record events over their lifetime — development and design, data used, operation, and incident prevention/detection/correction/mitigation — enabling traceability of performance | **2 Dec 2027** (Annex III) / **2 Aug 2028** (Annex I) | [EUR-Lex consolidated 02024R1689](https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:02024R1689-20260727) |
| **EU AI Act Arts 19 & 26** (provider log retention / deployer duties) | Providers keep system logs **at least six months**; deployers keep logs under their control for a period appropriate to the purpose, plus technical documentation, human oversight, monitoring, serious-incident reporting and retained input data | Same deferral as Art 12 | [EUR-Lex consolidated](https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:02024R1689-20260727) |
| **AI Omnibus — Reg (EU) 2026/1744** | Amends the AI Act: defers Chapter III Sections 1–3 (so Art 12/19/26) to the dates above, and adds event-separation rules for biometric systems. New prohibitions under Art 5(1)(ba)/(bb) apply from 2 Dec 2026 | In force **27 Jul 2026**; Commission proposal 19 Nov 2025 | [Commission news](https://digital-strategy.ec.europa.eu/en/news/ai-omnibus-enters-force) |
| **AI Act Arts 49–50, Chapters VII & XII** | Transparency duties, EU database registration, governance, penalties — already live but **not** the Art 12/26 logging duties | Governance & penalties 2 Aug 2025; general 2 Aug 2026 | [EUR-Lex consolidated](https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:02024R1689-20260727) |
| **EHDS — Reg (EU) 2025/327** | Health-data users and providers must keep automatically generated records that allow processing to be reconstructed; one-year retention for secondary-use access-body records | In force 26 Mar 2025; logging phases **26 Mar 2027** and **26 Mar 2029** | [EUR-Lex 32025R0327](https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:32025R0327) |
| **EU AI Act harmonised standards** | Commission standardisation request C(2025) 3871 covers **record keeping** among 10 areas; CEN/CENELEC JTC 21 is drafting the standards; Implementing Decision (EU) 2026/2274 already references prEN 18286 (AI quality management). Once cited in the Official Journal, conformity gives a presumption of compliance | 2025–2026, refs live | [Commission standardisation](https://digital-strategy.ec.europa.eu/en/policies/ai-act-standardisation) |
| **NAIC AI Systems Evaluation Tool** | Operationalises the Model Bulletin's AI Systems Evaluation Tool; 12 states piloting as of Mar 2026, adoption anticipated after the pilot | Model Bulletin adopted 4 Dec 2023 | [NAIC AI topic](https://content.naic.org/insurance-topics/artificial-intelligence) |
| **IAASB ED ISA 500 (Revised)** | Proposed audit-evidence standard on the sufficiency and appropriate quality of audit evidence — the assurance-side analogue of a verifiable receipt | Exposure draft; comments due Dec 2026 | [IAASB ED PDF](https://ifacweb.blob.core.windows.net/publicfiles/2026-08/IAASB-Audit-Evidence-Risk-Response-ISA-500-Exposure-Draft.pdf) |

### 8.3 The voluntary layer — adopted through contracts and certification

| Instrument | Status | Source |
| --- | --- | --- |
| **NIST AI RMF 1.0** (NIST AI 100-1, Jan 2023), **NIST AI 600-1** GenAI Profile (Jul 2024), NIST AI Agent Standards Initiative | Voluntary framework (GOVERN / MAP / MEASURE / MANAGE) that generates exactly the documentation layer above. NAIC Model Bulletin §1.5 **expressly permits insurers to rely on NIST AI RMF v1.0** | [NIST AI RMF](https://www.nist.gov/itl/ai-risk-management-framework) |
| **ISO/IEC 42001:2023** (AI management system), **42005:2025** (AI system impact assessment), **42006:2025** (bodies auditing/certifying AIMS) | Voluntary unless contractually required; 42006 creates a market for certified management systems | [ISO 42001](https://www.iso.org/standard/81230.html) · [42006](https://www.iso.org/standard/42006) · [42005](https://www.iso.org/standard/42005) |
| **NAIC Model Bulletin** on insurers' use of AI | Supervisory model, binding only where a state adopts it | [NAIC bulletin PDF](https://content.naic.org/sites/default/files/inline-files/2023-12-4%20Model%20Bulletin_Adopted_0.pdf) |

### 8.4 How this maps onto the pitch — carefully

The pitch is **not** "Attestor makes you compliant". It is: *"Attestor produces
the specific evidence these obligations ask you to be able to demonstrate."*

| Obligation the client faces | What it asks the client to be able to show | What Attestor produces | What Attestor does **not** do |
| --- | --- | --- | --- |
| DORA auditability, traceability, root-cause | A reconstructable record of what the system did, with a defensible retention and an incident trail | Hash-linked audit chain; signed receipts naming the witness role; explicit permit scope/expiry/spend state | Classify incidents, set materiality thresholds, file regulatory reports |
| AI Act Art 12/19/26 (from 2027–28) | Event-level logs retained ≥6 months, deployer-held, sufficient to trace performance and reconstruct a specific agent action | Event-level chain entries + signed outcome receipts + declared-vs-observed price, held by the deployer | Satisfy the standard on its own — the harmonised CEN/CENELEC record-keeping standard is still being written |
| GDPR Art 22 / CJEU C-203/22 | The named criteria actually used, the extent of automation, and an appeal trail | The signed record of what was authorised (scope, expiry, cap) and what was executed/observed | Explain or justify a credit decision — it supplies the evidence, not the reasoning |
| OMB M-25-21 / M-25-22 / M-26-14 | Inventories, impact-assessment records, data and model documentation, performance-based acceptance evidence, post-award monitoring, event logging | Permit scope as a machine-enforceable authorisation record; signed acceptance evidence per outcome; a buyer-held, independently verifiable chain | Write the client's AI inventory, impact assessment or acquisition paperwork |
| HIPAA Security Rule audit controls | Reviewable activity records with attributable actions | Activity chain with an explicit access-log review surface; no PHI in the Vault | Store PHI or clinical plaintext — the Vault holds policy, pointers and digests only |

### 8.5 What this research does **not** establish

Stated so that nobody repeats these claims in a pitch:

- **No quantified procurement frequency for NIST AI RMF or ISO/IEC 42001.**
  No reproducible corpus was built, so "X% of RFQs require ISO 42001" is not
  a claim this brief makes. What *is* verifiable is the mechanism: NAIC
  §1.5 permits reliance on NIST AI RMF, ISO/IEC 42006 creates a certification
  market, and OMB M-25-21/M-25-22 do **not** themselves mandate NIST or ISO
  (checked against the extracted PDF text) — so their demand effect runs
  through contracts, certification and supervisory expectation, not statute.
- **No EBA guidance was included.** The EBA's AI-related model/tools report
  and any EBA AI guidelines could not be verified from a primary EBA URL, so
  they are **excluded rather than estimated**. Do not assert them.
- **Two canonical pages blocked automated retrieval** (ISO, NAIC returned
  HTTP 403) and were read via ISO's rendered/archived pages and text
  mirrors. Their substance was corroborated against secondary sources, but
  the primary page was not machine-read.
- **ISA 500 (Revised) is an exposure draft**, not a standard in force.
- The **AI Omnibus deferral is the single most consequential date** for this
  brief: the Art 12/26 logging duties moved from 2 Aug 2026 to 2 Dec 2027 /
  2 Aug 2028. A pitch built on "the AI Act logging deadline is next year"
  would be wrong. Say *2027*, and say the deferral is why the window is open.


---

## 9. The competitive landscape, and where Attestor actually sits

Full research with the complete citation map: **`docs/MARKET-LANDSCAPE.md`**.
This section is the pitch-relevant summary; every claim there links to a
primary source, and its §7 lists the verification gaps.

### 9.1 What the agent-payment protocols actually guarantee

| Layer | x402 | AP2 | Visa VIC/TAP | Mastercard Agent Pay | MCP core |
|---|---|---|---|---|---|
| Settlement | Yes (onchain, facilitator) | Via underlying rails | Card network | Card network | **None** |
| Pre-purchase authorisation scope | Per-request max (`upto`), escrow (`auth-capture`) | Yes — mandates, amount range, budget, recurrence, payees | Consent instructions, spend-max UI | Verifiable intent, registered agents, spending limits | **None** |
| Cumulative spend cap | **No** (per request only) | Yes (Budget + Amount Range) | Consumer-set consent limit | Business-set spending limits | **None** |
| Signed receipt of the *interaction* | Yes — offer/receipt, **no amount** | Mandate + receipt pair, "non-repudiable picture" | Transaction records, not buyer-verifiable | Network tokens, trust framework | **None** |
| **Evidence of what was delivered** | **No** | **No** | **No** | **No** | **No** |
| **Price reconciliation** | **No** | **No** | **No** | **No** | **No** |

The last two rows are the whole opportunity. Authorisation and settlement are
well covered by several competing schemes — and are **not** where Attestor
competes. Delivery evidence and reconciliation are covered by none.

Two facts worth having in your pocket:

- **MCP has no payment core.** The `2026-07-28` MCP specification contains no
  payment, budget, settlement or reconciliation semantics, and there is no
  merged Payments extension. SEP-2007 ("Payment Support for MCP Servers")
  was **closed** 2026-02-02 and the x402 metering RFC was **closed**
  2026-10-31. x402 supplies the payment semantics over MCP in practice; the
  protocol itself does not.
- **The authorisation-signer gap is acknowledged industry-wide.** x402's own
  spec tells verifiers to distinguish signature validity from signer
  authorisation. The IETF receipt drafts all state their own non-guarantees
  ("A receipt shows who signed the recorded bytes. **It does not show that the
  recorded result is true.**"). Attestor stating its limits is not a weakness
  in this market — it is the credibility signal buyers' audit clauses ask for.

### 9.2 Observability is not an evidence layer

LangSmith, Braintrust, Arize Phoenix, Langfuse and W&B Weave all record
agent runs well. None of them produces a **buyer-verifiable signed receipt**,
a **spend-capped authorisation**, a **binding to a settlement record**, or a
**price reconciliation**. Two structural reasons:

- **Trust direction.** These are operator-side platforms. The buyer of an AI
  *service* typically has no access to the service operator's trace store at
  all. Self-hosting changes custody, not verifiability.
- **Spend control sits in a different product.** LiteLLM, Portkey, Helicone,
  OpenMeter and the cloud gateways cap token spend — but they are caps on the
  buyer's own traffic, issued by the buyer. Attestor's permit is issued *to*
  the agent and enforced *at the access point*, so the counterparty can check
  it.

OpenTelemetry's GenAI semantic conventions are the natural substrate — a
common wire format for LLM and agent spans — but its status is still
*Development*, and a wire format has no signature, no pinned issuer key, no
tamper-evident chain and no authorisation object.

> Observability answers *"what did my agent do?"* inside my own perimeter.
> An evidence layer answers *"can the counterparty independently verify what
> was authorised, what was served, and what was charged?"*

### 9.3 Is there a category name? Yes — and Attestor should adopt it

There is **no standardised name**, but the vocabulary has converged, and
mostly around one word.

The **IETF Datatracker** now carries a dense cluster of *Individual
Submissions* on signed receipts for AI agents:

- `draft-nelson-agent-delegation-receipts` — *"a signed record of what a human
  principal authorized an AI agent to do, for how long, and under what
  instructions"*, carrying **scope, hard boundaries, a validity window**, a
  hash of the operator's instructions, scope attenuation for multi-agent
  chains and a revocation registry with cascade semantics. This is
  **Attestor's permit, standardised.**
- `draft-tsyrulnikov-rats-attested-inference-receipt` — Attested Inference
  Receipt: a COSE_Sign1 envelope binding model identity, input/output hashes
  and attestation metadata. Explicitly *"Attester-signed Evidence, not an
  appraisal verdict."*
- `draft-xkumakichi-xaip-receipts` — Signed Execution Receipts for AI agent
  tool calls, with an optional caller co-signature.
- `draft-farley-acta-signed-receipts` — **Ed25519 over RFC 8785 canonical
  JSON**, aimed squarely at the MCP ecosystem, "independently verifiable
  without contacting the issuer."
- `draft-bailey-scitt-agent-session-receipt` — hash-chained causal provenance
  with a **head commitment that detects local truncation and whole-store
  rollback**.
- `draft-schrock-action-remedy-receipts` — the missing reconciliation
  primitive: *"Indeterminate outcomes remain fenced until authenticated
  reconciliation."*
- `draft-martinalli-open-purchase-receipts` — the clearest articulation of the
  category: *"attest defines an evidence layer… a signed receipt envelope the
  store issues once, at the point of purchase, that the buyer keeps like a
  paper receipt and that anyone… can verify offline, forever, against the
  issuer's own published key material."*

**Position Attestor as an implementation of the emerging category** — *"signed
receipts for AI agents"*, with *"evidence layer"* as the practitioner-facing
term — rather than inventing a competing label. And **interoperate with the
shared envelope vocabulary** rather than inventing one: COSE_Sign1 or JWS,
Ed25519 with an optional ML-DSA hybrid profile, RFC 8785 canonicalisation,
content hashes instead of content, hash chaining, explicit non-guarantees,
optional transparency anchoring.

Two adjacent drafts are worth naming because they are close to what Attestor
already does and would make the product easier to sell to a standards-aware
buyer: the **OpenID Foundation's AAuth Budgets 1.0** (a `budget` claim in
auth/resource tokens — a ceiling on what an agent may consume, enforced by the
resource, with a consumption record and idempotent reconciliation) and the
**EMILIA authorisation receipts** draft, which states its own limits plainly:
*"Offline verification does not establish current revocation status, global
non-replay, comprehension, legality, safety, or execution."*

### 9.4 What buyers ask for today — and the whitespace

Audit clauses are already a template market. Standard AI-vendor clause
libraries require the right to audit (or SOC 2 reports) and *"additional
attestations for AI-specific controls"*, advance notice of material model
changes with rollback, and 24–72 hour incident notification
([Aona](https://aona.ai/resources/templates/ai-vendor-contract-clauses/)).
Right-to-audit clauses are already a standard term, and they already
explicitly cover *"verifying payments and royalties, license usage,
regulatory compliance, and security"* ([gc.ai](https://gc.ai/clauses/right-to-audit)).

**What none of them asks for is a counterparty-verifiable signed receipt that
the buyer holds and can check offline.** Every current clause asks for
*vendor-controlled* evidence — SOC 2 reports, attestations, logs the vendor
chooses to expose. That is the whitespace, and it is the same whitespace
Attestor's two-sided model was built for.

The academic case is that this is not merely a procurement gap. Research on
adversarial billing notes that per-token billing is *"hard to audit by
design"* because providers hide model, tokenizer and execution — producing
*"a trust paradox: every audit must trust some artifact, but current
frameworks trust exactly the ones a provider has the strongest reason to
manipulate"* — and that software-only model-substitution detection is
*"fundamentally unreliable"*. Agent misbehaviour in commercial roles is
documented: Anthropic's Project Vend records Claude making pricing and
discount errors and hallucinating payment details, instructing customers to
remit to the wrong account.

### 9.5 Where this leaves the roadmap

The research names four concrete interop targets, in priority order:

1. **IETF envelope compatibility** — offer receipts in COSE_Sign1 or JWS over
   RFC 8785, with an optional ML-DSA hybrid profile, so an Attestor receipt
   is verifiable by the same tooling that verifies an IETF draft receipt.
2. **`draft-nelson-agent-delegation-receipts` permit shape** — scope, hard
   boundaries, validity window, revocation registry, delegation attenuation.
   Attestor's permit already has scope, expiry and revocation; the
   attenuation and registry semantics are the gap.
3. **The `Finest-AI/inference-receipts` `money.*` reconciliation fields** —
   `served_cost`, `counterfactual_cost`, `counterfactual_basis`, `savings`,
   `savings_state` (`measured_at_serve` | `estimated` | `reconciled`), `fee`,
   `fee_basis` — with their **"no naked numbers"** rule: every derived figure
   carries a companion field naming how it was derived, because a savings
   number whose basis is unstated is an advertisement, not a record.
4. **Content-minimal by construction** — bind request and response by hash,
   never carry prompts or completions, so a receipt is safe to mail to an
   auditor. That is a requirement, not a nicety: traces that capture content
   are a data-protection liability in an artefact that travels.

None of these is implemented today. Attestor's receipt is Ed25519-signed over
its own canonical payload with a hash-linked chain — which is the right
*shape*, and simply not yet wire-compatible with the emerging envelope
vocabulary. Saying so is better than implying conformance.

---

*Attestor never moves money, never signs a blockchain transaction, never
settles an outcome, and never claims to compute the canonical HyperCycle tilling
score. The proof-of-work pack it produces is corroborating evidence only.*
