"""
Narration script for the Attestor explainer, second cut (3-4 minutes).

This is a DIFFERENT video from video/narration/narration_copy.py. That one
answers "what is Attestor?". This one answers the question the client
actually asks first: "what is broken about AI agent transactions today, and
what does Attestor do about it?"

The structure is deliberately problem-first. The first six scenes are the
problem, stated with the sources that are in force today; the last six are
the solution and the proof that it exists.

One entry per Manim scene. The generated audio durations drive the scene
timings in script.py, so the narration and the visuals are locked together
rather than guessed at.

Voice: en-GB-RyanNeural - a measured, technical register that suits an
explainer about evidence and control.

FACTS RULE: every number and claim below was checked against the repo and
the docs on 2026-12-12. Do not add a number here without checking it.

  - 19 MCP tools: ten read-only, nine requiring a key.
    (addon/mcp/server.js and tests/mcp-e2e.mjs both assert the exact set.)
  - 412 automated checks passing, across eight suites:
    159 integration/security, 69 MCP end-to-end, 63 API hardening,
    68 evidence class, 13 takeover guard, 14 route sweep, 12 node-URL,
    14 spend-cap.
  - x402 signs a receipt on every 200, but that receipt carries no amount
    and no hash of the delivered content. (docs/MARKET-LANDSCAPE.md 1.1)
  - AP2 evidences authorised intent and the transaction, not delivery.
    (docs/MARKET-LANDSCAPE.md 1.2)
  - The MCP 2026-07-28 specification has no payment, budget, settlement or
    reconciliation semantics. (docs/MARKET-LANDSCAPE.md 1.5)
  - DORA has been binding since 17 Jan 2025 and has no AI carve-out.
    (docs/BUSINESS-BRIEF.md 8.1)
  - The $2,800-in-60-seconds figure is the bill shock cited in MCP's own
    metering proposal (RFC 3229), from a looping agent. (skill)
  - The Bain figures (77% / 17%) are vendor-published survey figures.
    (skill)

CLAIMS THAT MUST NEVER BE MADE IN THIS COPY:
  - that the signed witness role proves node identity (it proves the
    declaration);
  - that Phase 1 disclosure is zero-knowledge (it reports zk: false);
  - that Attestor makes you compliant (it produces the evidence).
"""

VOICE = "en-GB-RyanNeural"
RATE = "+14%"

SCENES = [
    {
        "id": "01_title",
        "text": (
            "AI agents now buy services on their own. "
            "They call paid services, they spend money, and they make commitments on your behalf. "
            "The problem is that afterwards, almost nothing about those transactions can be proved. "
            "This is what Attestor changes."
        ),
    },
    {
        "id": "02_unbounded_authority",
        "text": (
            "Start with the credential. "
            "To let an agent reach a paid service you hand it a key, and between that key and the invoice there is no limit. "
            "A looping agent produced a bill of two thousand eight hundred dollars in sixty seconds, "
            "the case the Model Context Protocol's own metering proposal cites. "
            "In a Bain survey of chief financial officers, seventy seven per cent reported unbudgeted agentic costs, "
            "and only seventeen per cent could stop an agent at a limit."
        ),
    },
    {
        "id": "03_invoice_not_evidence",
        "text": (
            "Then the receipt. "
            "A provider tells you what it charged and what it returned, in its own words, unsigned. "
            "That is an invoice, not evidence. "
            "Evidence is something a third party can check, without asking anybody's permission."
        ),
    },
    {
        "id": "04_payment_not_delivery",
        "text": (
            "And the new payment rails do not close the gap. "
            "x402 signs a receipt, but that receipt carries no amount and no hash of the output, "
            "so it proves a payment happened, not what was delivered. "
            "Google's Agent Payments Protocol evidences authorised intent, not delivery. "
            "MCP itself has no payment, budget or settlement core. "
            "Those protocols bind the payment. None of them binds the delivery."
        ),
    },
    {
        "id": "05_logs_not_yours",
        "text": (
            "Observability does not close it either. "
            "Tracing platforms do record agent runs, but those logs live in the vendor's store. "
            "When the question is asked by an auditor or a regulator, you do not hold the record."
        ),
    },
    {
        "id": "06_obligations_live",
        "text": (
            "Meanwhile the obligations are already in force. "
            "DORA, binding since January twenty twenty five, requires traceability and auditability of information systems through logging, "
            "with no carve out for artificial intelligence. "
            "GDPR article twenty two, the HIPAA Security Rule and the United States federal AI memoranda all ask the same thing: "
            "be able to demonstrate what happened. "
            "Today most teams cannot."
        ),
    },
    {
        "id": "07_two_witnesses",
        "text": (
            "Attestor inverts the model. "
            "Both sides run their own instance. "
            "The buyer records what it received and signs it. "
            "The provider records what it executed and signs it. "
            "Two records, two keys, no central box. "
            "Either one alone can be handed to an auditor, who verifies the signature against a public key."
        ),
    },
    {
        "id": "08_control",
        "text": (
            "Control comes first, at the access point. "
            "Every purchase runs under a permit: scoped, expiring, revocable, with a spend cap. "
            "The cap is tested against the declared price before the node is called, "
            "and the permit is bound to the exact endpoint it was issued for. "
            "A looping agent is refused before the money moves."
        ),
    },
    {
        "id": "09_evidence",
        "text": (
            "The evidence is an Ed25519 receipt per outcome, "
            "appended to a hash linked audit chain whose head is anchored outside the chain itself, "
            "so a rewritten history is detected and not only a forged row. "
            "The witness role is signed into every receipt, "
            "so you always know whether you hold the buyer's evidence or the node's."
        ),
    },
    {
        "id": "10_reconciliation",
        "text": (
            "Reconciliation compares the declared price per outcome against the price actually observed, "
            "and records the difference. "
            "And Attestor never moves money: no settlement, no transfer, no blockchain signature. "
            "A payment required response is a price observation. "
            "It sits beside the rail you already run, and depends on none of it."
        ),
    },
    {
        "id": "11_what_exists",
        "text": (
            "What exists today is working, not a prototype. "
            "Nineteen agent tools, ten that read and nine that need a key. "
            "Four hundred and eleven automated checks across eight suites. "
            "Permits, signed receipts, independent verification, price reconciliation, "
            "both deployment modes, an operator console, and a policy only knowledge box."
        ),
    },
    {
        "id": "12_honest_limits",
        "text": (
            "And three claims we will not make. "
            "The witness role is a self declaration, not proof of identity. "
            "Phase one disclosure is redaction, not zero knowledge; "
            "a zero knowledge prover plugs into the same seam later. "
            "And evidence is retained, never deleted, "
            "because a transaction that can quietly vanish was never proved."
        ),
    },
    {
        "id": "13_close",
        "text": (
            "Attestor makes the agent transaction provable. "
            "Not compliant. Provable. "
            "By Desire Munga."
        ),
    },
]
