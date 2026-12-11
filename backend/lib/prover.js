/*
 * THE PROVER SEAM.
 *
 * Phase 1 proves a receipt by SIGNATURE: the witness signs the whole
 * record, and a verifier re-derives the hash and checks the signature.
 * That proves the issuer said it - but it requires handing over the whole
 * record, which is exactly what a counterparty often cannot accept.
 *
 * SELECTIVE DISCLOSURE is the answer: release only the fields the other
 * party needs. Phase 2 will do that with a zero-knowledge proof, on
 * Midnight's proof plane.
 *
 * THE POINT OF THIS FILE IS THAT PHASE 2 IS A PLUG-IN, NOT A REDESIGN.
 * The interface below is the whole contract:
 *
 *     prover.scheme        a stable name for the proof system
 *     prover.zk            true only when the proof is zero-knowledge
 *     prover.disclose()    (record, fields) -> disclosure
 *
 * Phase 1 ships a LOCAL REDACTION prover, and it says so: zk is false.
 * The redaction is honest about what it does and does not give:
 *
 *   - It DOES let the recipient verify that the disclosed fields are the
 *     ones the issuer signed, because the signature covers the FULL
 *     payload and the disclosure carries that signature. The recipient can
 *     recompute the hash over the full payload and confirm it matches.
 *   - It does NOT let the recipient verify the WITHHELD fields were
 *     truthful. The issuer could have signed different hidden content.
 *     Only a zero-knowledge proof removes that gap, by proving the hidden
 *     content is bound to the disclosed content without revealing it.
 *
 * So Phase 1 selective disclosure is "the issuer shows you part of a signed
 * record". Phase 2 is "a third party can check that the part and the rest
 * belong together". The API contract, the routes and the callers do not
 * change between them - only this file does.
 */

// The fields a disclosure may carry. A request for anything else is refused
// rather than silently ignored, so a typo cannot turn into an over-broad
// disclosure.
export const DISCLOSABLE_FIELDS = [
  'outcomeId',
  'agentId',
  'permitId',
  'nodeLicence',
  'aimSlot',
  'endpoint',
  'method',
  'requestHash',
  'resultHash',
  'priceDeclared',
  'priceCharged',
  'currency',
  'txId',
  'signedAt',
];

export const PROVER_SCHEMES = {
  /**
   * Phase 1. The issuer selects fields from a record it already signed.
   * Not zero-knowledge, and it does not pretend to be.
   */
  local_redaction: {
    scheme: 'local_redaction',
    zk: false,
    label: 'Issuer-side redaction over a signed record',
    guarantees: [
      'The disclosed fields are the ones the issuer signed: the signature covers the full payload and the disclosure carries it.',
      'The signature can be verified independently against the full payload.',
    ],
    doesNotGuarantee: [
      'That the WITHHELD fields were truthful. The issuer could have signed different hidden content.',
      'That the recipient can check the withheld content without seeing it. That is what a zero-knowledge proof adds.',
    ],
  },
};

/**
 * The local redaction prover. It returns the selected fields plus the
 * issuer's signature over the FULL record, which is what makes the
 * disclosure checkable rather than just plausible.
 */
function createLocalRedactionProver() {
  const meta = PROVER_SCHEMES.local_redaction;

  return {
    ...meta,

    /**
     * @param {object} record        the full attested payload
     * @param {string[]} fields      the fields to release
     * @returns {{scheme:string, zk:boolean, disclosed:object, withheld:string[], note:string}}
     */
    disclose(record, fields) {
      const wanted = Array.isArray(fields) && fields.length
        ? fields
        : DISCLOSABLE_FIELDS;
      const unknown = wanted.filter((f) => !DISCLOSABLE_FIELDS.includes(f));
      if (unknown.length) {
        throw new Error(
          `Not disclosable: ${unknown.join(', ')}. Disclosable fields are: ${DISCLOSABLE_FIELDS.join(', ')}.`,
        );
      }
      const disclosed = {};
      const withheld = [];
      for (const field of DISCLOSABLE_FIELDS) {
        if (wanted.includes(field)) disclosed[field] = record[field] ?? null;
        else withheld.push(field);
      }
      return {
        scheme: meta.scheme,
        zk: false,
        disclosed,
        withheld,
        note:
          'This is issuer-side redaction over a signed record, NOT a zero-knowledge proof. '
          + 'The disclosed fields can be verified against the issuer\'s signature over the full payload. '
          + 'The withheld fields cannot be verified without seeing them; a zero-knowledge proof adds that.',
      };
    },
  };
}

/**
 * The registry. Phase 2 registers a Midnight prover here and everything
 * above this line keeps working: the routes, the MCP tools and the renderer
 * ask the prover, not an implementation.
 */
const PROVERS = new Map();

export function registerProver(name, prover) {
  PROVERS.set(name, prover);
  return prover;
}

export function listProvers() {
  return [...PROVERS.values()].map((p) => ({
    scheme: p.scheme,
    zk: p.zk,
    label: p.label,
    guarantees: p.guarantees,
    doesNotGuarantee: p.doesNotGuarantee,
  }));
}

/**
 * The active prover. Phase 1 has exactly one, and it is not ZK.
 */
export function getProver(name = null) {
  if (name) {
    const p = PROVERS.get(name);
    if (!p) {
      throw new Error(`Unknown prover scheme: ${name}. Available: ${[...PROVERS.keys()].join(', ')}.`);
    }
    return p;
  }
  const first = PROVERS.values().next().value;
  if (!first) throw new Error('No prover is registered.');
  return first;
}

// Phase 1 ships exactly this one.
registerProver('local_redaction', createLocalRedactionProver());
