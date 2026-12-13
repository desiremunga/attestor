"""
Narration script for the Attestor explainer (3 minutes).

One entry per Manim scene. The generated audio durations drive the scene
timings in script.py, so the narration and the visuals are locked together
rather than guessed at.

Voice: en-GB-RyanNeural - a measured, technical register that suits an
explainer about evidence and control.

Copy is kept deliberately tight: at the measured delivery rate the whole
script lands inside the three-minute target, and every scene earns the time
it takes. Scene 05 is the longest because it carries the reveal.
"""

VOICE = "en-GB-RyanNeural"
RATE = "+14%"

SCENES = [
    {
        "id": "01_title",
        "text": (
            "Agents now buy services on their own. "
            "Attestor gives both sides signed proof of what was bought, "
            "what was delivered and what it cost, and caps what the agent can spend."
        ),
    },
    {
        "id": "02_unbounded_authority",
        "text": (
            "To let an agent call a paid service, you hand it a credential. "
            "If it loops, the blast radius is your budget. "
            "There is nothing between a god-token that spends anything and no access at all. "
            "You want to say: two pounds, thirty minutes, three scopes, revocable right now."
        ),
    },
    {
        "id": "03_invoice_not_evidence",
        "text": (
            "A service says: charged eight credits, here is your output. "
            "But that message is unsigned. "
            "A month later the buyer wants to know what they received and what they paid, "
            "and the only record is the provider's. "
            "The invoice is not evidence. Evidence is something a third party can check."
        ),
    },
    {
        "id": "04_logs_not_yours",
        "text": (
            "Here is the structural issue. "
            "Most answers in this market route everything through one central party "
            "and ask you to trust it. "
            "Payment protocols trust a facilitator. "
            "Tracing platforms trust a vendor whose logs you do not hold."
        ),
    },
    {
        "id": "05_two_witnesses",
        "text": (
            "So Attestor inverts it. Both sides run their own instance. "
            "The buyer records what it received and signs it. "
            "The provider records what it executed and signs it. "
            "Two records, two keys, no central box. "
            "Either party can hand its record to an auditor or a regulator, "
            "who verifies the signature with a public key alone. "
            "Evidence as a protocol between two parties."
        ),
    },
    {
        "id": "06_three_pillars",
        "text": (
            "That gives three things. "
            "Control: every agent purchase runs under a scoped, expiring, revocable permit "
            "with a spend cap, enforced at the access point. "
            "Evidence: an Ed25519 signed receipt per outcome, in a tamper-evident hash-linked chain. "
            "Reconciliation: the declared price per outcome against the observed price, "
            "with no money moving."
        ),
    },
    {
        "id": "07_two_roles",
        "text": (
            "It is one binary with two roles. "
            "Buyer-side, you record what you received. "
            "Node-side, the operator records what they executed. "
            "Because a third party's testimony about a node is not the node testifying about itself, "
            "the role is signed into every receipt. "
            "You always know which statement you hold."
        ),
    },
    {
        "id": "08_never_moves_money",
        "text": (
            "Here is why this deploys fast. "
            "Attestor never moves money. Never settles, never transfers, never signs a blockchain transaction. "
            "It sits beside the payment rail you already use, providing the receipt and the control "
            "those rails do not. "
            "It is complementary to the payment protocols and tracing platforms you already run."
        ),
    },
    {
        "id": "09_honest_limits",
        "text": (
            "Three things we will not overclaim. "
            "The witness role is a self-declaration: a signature proves the signer said it, "
            "not that it independently is that node. "
            "Phase one disclosure is local redaction, not zero-knowledge; "
            "a zero-knowledge provider plugs into the same seam in phase two. "
            "And evidence is retained, never deleted, because evidence that can quietly vanish is not evidence."
        ),
    },
    {
        "id": "10_close",
        "text": (
            "What exists today already works. "
            "Permits, signed receipts, independent verification, price reconciliation, "
            "the audit chain, both deployment modes, eighteen agent tools and an operator console, "
            "with three hundred and thirty six automated checks passing. "
            "It only makes the transaction provable. "
            "By Desire Munga."
        ),
    },
]
