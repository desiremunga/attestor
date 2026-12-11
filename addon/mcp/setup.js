#!/usr/bin/env node
/**
 * Registers the Attestor MCP server with Mosaic Companion.
 *
 * Mosaic stores MCP server registrations in
 *   %APPDATA%\mosaic-companion\mcp-plugins.json
 * which is a JSON ARRAY. This script writes ONE entry into that array and
 * preserves every other plugin's entry.
 *
 * NO CREDENTIAL IN THE REGISTRATION
 *   The registration carries an absolute Node interpreter, an absolute script
 *   path and the loopback API base URL - nothing secret. The API key the MCP
 *   server needs for its three mutating tools lives in data/mcp-key.json,
 *   inside the project directory and NOT inside the app profile, so it is
 *   never copied along with the Mosaic configuration.
 *
 *   The key is issued by the Attestor API itself (POST /api/keys), so there
 *   is exactly one authority for keys and no second copy of the secret
 *   anywhere. If the API is not running, this script says so instead of
 *   inventing one.
 *
 * Usage:
 *   node addon/mcp/setup.js             register (and refresh renderer config)
 *   node addon/mcp/setup.js --uninstall remove this server's entry only
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');

const SERVER_NAME = 'attestor';
const SERVER_ID = 'attestor-mcp';
const SERVER_SCRIPT = join(ROOT, 'addon', 'mcp', 'server.js');
const KEY_FILE = join(ROOT, 'data', 'mcp-key.json');

const APP_DIR = join(process.env.APPDATA ?? '', 'mosaic-companion');
const PLUGINS_FILE = join(APP_DIR, 'mcp-plugins.json');

const API_BASE = process.env.ATTESTOR_API_BASE ?? 'http://127.0.0.1:8850';

/**
 * Load the plugin array. A missing file is an empty array; an unparseable
 * file is a hard error - silently replacing it would destroy the operator's
 * other registrations.
 */
function loadPlugins() {
  if (!existsSync(PLUGINS_FILE)) return [];
  const raw = readFileSync(PLUGINS_FILE, 'utf8').trim();
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Could not parse ${PLUGINS_FILE}: ${err.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${PLUGINS_FILE} is not a JSON array - refusing to overwrite it.`);
  }
  return parsed;
}

function savePlugins(plugins) {
  mkdirSync(APP_DIR, { recursive: true });
  writeFileSync(PLUGINS_FILE, JSON.stringify(plugins, null, 2), 'utf8');
}

/**
 * Ensure a dedicated MCP API key exists on disk.
 *
 * The key is issued by the running Attestor API. If the API is not
 * reachable, this throws with the reason - the operator needs to start the
 * service first, and a fabricated key would only fail later and further
 * away from the cause.
 */
/**
 * Is this key still accepted by the running service?
 *
 * A key is live if the service authenticates it. GET /api/keys is behind the
 * same bearer check as every other mutating route, so a 200 means the key is
 * good and a 401 means it is stale - which happens after a database reset or
 * a revocation.
 */
async function keyIsLive(key) {
  try {
    const res = await fetch(`${API_BASE}/api/keys`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}` },
    });
    return res.ok;
  } catch {
    // The service is unreachable. Say so by NOT claiming the key is fine -
    // the caller then falls through and reports the real problem.
    return false;
  }
}

async function ensureKeyFile() {
  if (existsSync(KEY_FILE)) {
    try {
      const parsed = JSON.parse(readFileSync(KEY_FILE, 'utf8'));
      if (parsed && typeof parsed.key === 'string' && parsed.key.startsWith('att_')) {
        // The key file can outlive the key STORE: if the database was reset
        // or the key was revoked, the file still holds a well-formed key
        // that no longer authenticates. Reusing it blindly would leave the
        // MCP integration silently broken - every mutating tool would fail
        // with a 401 and the operator would have no idea why. So VERIFY it
        // against the running service before trusting it.
        if (await keyIsLive(parsed.key)) {
          return { created: false, prefix: parsed.key.slice(0, 12) };
        }
      }
    } catch {
      // fall through and reissue
    }
  }

  // The service's own bootstrap key is the only credential that exists
  // before any key has been issued. It lives in data/api-key.json and is
  // used exactly once, to mint the MCP's own key.
  const bootstrap = join(ROOT, 'data', 'api-key.json');
  if (!existsSync(bootstrap)) {
    throw new Error(
      'No Attestor API key file at data/api-key.json. Start the service once (npm run api) ' +
        'to generate it, then re-run this script.',
    );
  }
  const bootKey = JSON.parse(readFileSync(bootstrap, 'utf8')).key;

  let res;
  try {
    res = await fetch(`${API_BASE}/api/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bootKey}` },
      body: JSON.stringify({ label: 'mcp-integration' }),
    });
  } catch (e) {
    throw new Error(
      `The Attestor API is not reachable at ${API_BASE} (${e.message}). ` +
        'Start it first (npm run api, or the "Attestor API" scheduled task), then re-run.',
    );
  }
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Could not issue an MCP key: HTTP ${res.status} ${text}`);
  }
  const issued = await res.json();

  mkdirSync(dirname(KEY_FILE), { recursive: true });
  writeFileSync(
    KEY_FILE,
    `${JSON.stringify(
      {
        key: issued.key,
        prefix: issued.prefix,
        label: issued.label,
        created_at: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  try {
    chmodSync(KEY_FILE, 0o600);
  } catch {
    // Windows ignores POSIX modes; the file inherits the profile's ACL.
  }
  return { created: true, prefix: issued.prefix };
}

export function register() {
  if (!existsSync(SERVER_SCRIPT)) {
    throw new Error(`MCP server script not found: ${SERVER_SCRIPT}`);
  }

  const plugins = loadPlugins();

  // Drop any previous entry for THIS server only; every other plugin entry
  // is carried over untouched.
  const preserved = plugins.filter((p) => p && p.name !== SERVER_NAME && p.id !== SERVER_ID);

  const entry = {
    id: SERVER_ID,
    name: SERVER_NAME,
    description:
      'Attestor - the authority and attestation plane for Mosaic agents. ' +
      'Scoped, expiring, revocable permits that decide what an agent may do; signed outcome attestations that ' +
      'prove what an agent did; price reconciliation against a node licence\'s declared price_per_outcome; a ' +
      'hash-linked audit chain that makes the whole history tamper-evident; a proof-of-n^2-work EVIDENCE PACK for a ' +
      'node operator; and the licence-custody retention metric (retained humans x 1024 licences). ' +
      'READ TOOLS: attestor_status, attestor_agents, attestor_permit_check, attestor_verify_attestation, ' +
      'attestor_receipts, attestor_price_check, attestor_proof_of_work, attestor_retained_users, ' +
      'attestor_deployment, attestor_disclose. ' +
      'WRITE TOOLS (require an API key): attestor_agent_register, attestor_permit_issue, attestor_permit_revoke, ' +
      'attestor_attest_outcome, attestor_call_aim, attestor_deployment_set. ' +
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
      'The proof-of-work pack corroborates an operator\'s own claim; it does NOT compute the HyperCycle tilling score.',
    transport: 'stdio',
    command: process.execPath,
    args: [SERVER_SCRIPT],
    env: {
      ATTESTOR_API_BASE: API_BASE,
    },
    autoConnect: true,
  };

  preserved.push(entry);

  if (existsSync(PLUGINS_FILE)) {
    const backup = `${PLUGINS_FILE}.attestor-backup`;
    copyFileSync(PLUGINS_FILE, backup);
    console.log(`[attestor] backed up ${PLUGINS_FILE} -> ${backup}`);
  }

  savePlugins(preserved);

  console.log(`[attestor] MCP server registered in ${PLUGINS_FILE}`);
  console.log(`[attestor]   name     : ${entry.name}`);
  console.log(`[attestor]   command  : ${entry.command}`);
  console.log(`[attestor]   args     : ${entry.args.join(' ')}`);
  console.log(`[attestor]   transport: ${entry.transport}   autoConnect: ${entry.autoConnect}`);
  console.log('[attestor] no credentials are stored in the Mosaic plugin file.');
  console.log('[attestor] Mosaic reads mcp-plugins.json ONCE at startup - restart Mosaic, or use');
  console.log('[attestor] MCP Servers -> Refresh, then Connect, to pick this up.');

  return { file: PLUGINS_FILE, entry, preservedCount: preserved.length - 1 };
}

export function unregister() {
  const plugins = loadPlugins();
  const kept = plugins.filter((p) => p && p.name !== SERVER_NAME && p.id !== SERVER_ID);
  savePlugins(kept);
  console.log(`[attestor] removed "${SERVER_NAME}" from ${PLUGINS_FILE}`);
  return PLUGINS_FILE;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes('--uninstall')) {
    unregister();
  } else {
    const key = await ensureKeyFile();
    console.log(
      `[attestor] MCP API key ${key.created ? 'issued' : 'reused'}: ${key.prefix}… (stored in data/mcp-key.json, not printed in full)`,
    );
    register();
  }
}
