/**
 * THE REGISTRATION DESCRIPTION, IN ONE PLACE.
 *
 * This is the prose an agent reads BEFORE it chooses a tool, so it names
 * every tool the server serves and says which of them need a key. If a
 * tool is renamed in the server and not here, an agent is told to call a
 * tool that no longer exists - and that fails silently, in a live
 * conversation, as a confusing error.
 *
 * It lives in its own module so the drift check can run ANYWHERE. It used
 * to be inlined in setup.js, which meant the only way to test it was to
 * read the operator's INSTALLED registration - a file that exists only on
 * a machine with Mosaic Companion on it. On a machine without one, the
 * check had nothing to read and could only fail.
 *
 * The test now checks THIS string against the server's live tool list on
 * every machine, and checks the installed registration as well wherever
 * one exists.
 */

export const SERVER_DESCRIPTION =
      'Attestor - the authority and attestation plane for Mosaic agents. ' +
  'Scoped, expiring, revocable permits that decide what an agent may do; signed outcome attestations that ' +
  'prove what an agent did; price reconciliation against a node licence\'s declared price_per_outcome; a ' +
  'hash-linked audit chain that makes the whole history tamper-evident; a proof-of-n^2-work EVIDENCE PACK for a ' +
  'node operator; and the licence-custody retention metric (retained humans x 1024 licences). ' +
  'NINETEEN tools in total: ten that read and nine that require a key. ' +
  'READ TOOLS (no API key needed): attestor_status, attestor_agents, attestor_permit_check, ' +
  'attestor_verify_attestation, attestor_receipts, attestor_price_check, attestor_proof_of_work, ' +
  'attestor_retained_users, attestor_audit, attestor_deployment. ' +
  'WRITE TOOLS (require an API key): attestor_agent_register, attestor_agent_set_status, ' +
  'attestor_permit_issue, attestor_permit_revoke, attestor_attest_outcome, attestor_call_aim, ' +
  'attestor_deployment_set, attestor_evidence_class_set, attestor_disclose. ' +
  'That is NINE tools that require a key: the disclosure tool needs one as well, because the API ' +
  'authenticates every call that hands out a signature. ' +
  'RETIRING AN AGENT: attestor_agent_set_status suspends or restores an agent. An agent that holds ' +
  'evidence can never be deleted - the evidence is never deleted - so suspension is how it is put down: ' +
  'its permits and outcomes are kept, but it authorises nothing and is issued no new permits. ' +
  'AUDIT: attestor_audit reads the hash-linked audit chain and shows the ACTING CREDENTIAL behind each ' +
  'entry, so "who changed this" is answerable from the record itself rather than inferred. ' +
  'EVIDENCE CLASSES: attestor_audit takes an optional class filter (production, testing, unclassified) so ' +
  'real operator work can be read apart from test activity, and attestor_evidence_class_set DECLARES that ' +
  'class for a credential or an agent. The class is the operator\'s explicit decision and is NEVER inferred ' +
  'from a credential\'s name - "mcp-integration" is not automatically test and "bootstrap" is not ' +
  'automatically production. It is stored against a stable id, so a later credential taking an old label does ' +
  'not reclassify the old evidence. NO HISTORY IS REWRITTEN: an entry\'s class is derived at read time from ' +
  'the credential that made it, and entries written before attribution existed stay unclassified for ever. ' +
  'DEPLOYMENT: attestor_deployment reports which side this instance is on - "buyer" (it observes a node, so ' +
  'its receipts are the buyer\'s evidence) or "node" (it IS the operator\'s own witness, so its receipts are the ' +
  'node\'s evidence). attestor_deployment_set DECLARES that role. The role is signed into every receipt, so a ' +
  'verifier can tell which kind of evidence it holds; it is the witness\'s own declaration, not a third-party ' +
  'fact. A node-side witness may only sign receipts about the node it declared. ' +
  'NODE MODE IS PLUG AND PLAY: declare the node licence and URL once, and attestor_call_aim then needs no ' +
  'nodeUrl at all - it defaults to the declared node. attestor_deployment_set and attestor_deployment report ' +
  'whether that node is LIVE (it answered /info) or merely DOWN. A node that is down is a correct ' +
  'configuration, not an error: the same installation produces evidence as soon as the node starts, with ' +
  'nothing rebuilt, redeployed or re-declared. ' +
  'DISCLOSURE: attestor_disclose releases selected fields of an attested outcome plus the issuer\'s signature ' +
  'over the full record. The Phase 1 scheme is local redaction and is NOT zero-knowledge - it proves what was ' +
  'disclosed, not what was withheld. A ZK prover plugs into the same seam later. ' +
  'THE CORRECT RHYTHM: a permit can only be issued to a REGISTERED agent, so register the agent ' +
  'first; then check the permit, then make the call THROUGH the permit with attestor_call_aim so ' +
  'enforcement is not optional - the outcome is recorded and signed by construction. ' +
  'MONEY NEVER MOVES THROUGH THIS SERVER: there is no tool that executes a payment, settles an outcome, signs a ' +
  'transaction or pays a node. A 402 Payment Required is surfaced as a price observation and nothing is paid. ' +
  'The proof-of-work pack corroborates an operator\'s own claim; it does NOT compute the HyperCycle tilling score.';
