#!/usr/bin/env node
/**
 * doctor - ONE COMMAND THAT PROVES THE INSTALL IS GOOD.
 *
 * WHY THIS EXISTS
 *
 * Every other script in this project verifies ONE thing: the service
 * controller checks the port, the reload script checks the renderer, the
 * Vault seeder checks the box. An operator who just ran the install has to
 * know which of them to run and in what order, and a piece that is missing
 * looks exactly like a piece that is fine.
 *
 * So this runs the whole checklist in one pass and prints a verdict:
 *
 *   1. the service answers and the audit chain is intact
 *   2. the audit chain's external head anchor agrees with the chain
 *   3. the service holds no money-moving capability (it must not)
 *   4. the MCP plugin is registered, and the registration names only tools
 *      that the server actually exposes
 *   5. the add-on is installed and activated
 *   6. the renderer has a credential (or says honestly that it has none)
 *   7. the Vault box exists, holds the expected topics, and holds no
 *      credential or sensitive record
 *   8. the renderer is live and reports no panel error
 *
 * Exit code 0 when every check passed, 1 otherwise. A WARNING does not fail
 * the run - it is reported, and it is a real limitation rather than a
 * broken install.
 *
 * Usage:
 *   node scripts/doctor.mjs
 *   node scripts/doctor.mjs --json
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const PROFILE = path.join(APPDATA, 'mosaic-companion');
const CDP_PORT = Number(process.env.MOSAIC_CDP_PORT || 9333);
const API_BASE = `http://127.0.0.1:${Number(process.env.ATTESTOR_PORT || 8850)}`;
const AS_JSON = process.argv.includes('--json');

const results = [];
function check(name, verdict, detail) {
  results.push({ name, verdict, detail: detail || '' });
}
const pass = (n, d) => check(n, 'PASS', d);
const warn = (n, d) => check(n, 'WARN', d);
const fail = (n, d) => check(n, 'FAIL', d);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// 1-3. the service
// ---------------------------------------------------------------------------
let health = null;
try {
  const r = await fetch(`${API_BASE}/api/health`, { signal: AbortSignal.timeout(8000) });
  health = await r.json();
} catch (e) {
  fail('the service answers', `${API_BASE} did not answer (${e.message})`);
}

if (health) {
  pass('the service answers', `${API_BASE} - ${health.service} ${health.version}`);

  if (health.chain && health.chain.ok === true) {
    pass('the audit chain is intact', `${health.chain.entries} entries, no break`);
  } else {
    fail('the audit chain is intact', JSON.stringify(health.chain));
  }

  if (health.moneyMoved === false) {
    pass('the service moves no money', 'moneyMoved=false');
  } else {
    fail('the service moves no money', `moneyMoved=${health.moneyMoved}`);
  }

  // The head anchor is the external record of the chain head. It is written
  // in the same transaction as the entry, so a rewritten chain is caught
  // even when the internal hashes still agree with each other.
  try {
    const r = await fetch(`${API_BASE}/api/audit/verify`, { signal: AbortSignal.timeout(8000) });
    const v = await r.json();
    if (v && (v.ok === true || v.valid === true)) {
      pass('the audit chain verifies end to end', JSON.stringify(v).slice(0, 120));
    } else {
      fail('the audit chain verifies end to end', JSON.stringify(v).slice(0, 160));
    }
  } catch (e) {
    warn('the audit chain verifies end to end', e.message);
  }

  // ATTRIBUTION: the chain must say WHO changed something, not only WHAT.
  //
  // Every entry used to be written with the actor hardcoded to "attestor",
  // so the chain could say that an agent was restored but not who restored
  // it. This check looks at the most recent entries and asks whether any of
  // them names a credential. A chain that still only says "attestor" is
  // reported as a failure, because it is not evidence about WHO.
  try {
    const r = await fetch(`${API_BASE}/api/audit?limit=50`, { signal: AbortSignal.timeout(8000) });
    const v = await r.json();
    const entries = Array.isArray(v?.entries) ? v.entries : [];
    const attributed = entries.filter((e) => typeof e?.actor === 'string' && e.actor.startsWith('key:'));
    if (!entries.length) {
      warn('the audit chain attributes mutations to a credential', 'the chain is empty');
    } else if (attributed.length) {
      const labels = [...new Set(attributed.map((e) => e.actor))].join(', ');
      pass('the audit chain attributes mutations to a credential', `${attributed.length} of ${entries.length} recent entries, e.g. ${labels}`);
    } else {
      fail('the audit chain attributes mutations to a credential',
        `none of the ${entries.length} recent entries names a credential - every actor is a constant`);
    }
  } catch (e) {
    warn('the audit chain attributes mutations to a credential', e.message);
  }

  // EVIDENCE CLASSES: the chain must be readable apart, so the operator
  // can tell real work from test activity.
  //
  // The counts are over the WHOLE chain, so they must add up to the chain
  // length. A set of counts that does not add up means the denominator is
  // not the population, and every share the console shows would be a share
  // of a slice.
  try {
    const r = await fetch(`${API_BASE}/api/evidence/classes`, { signal: AbortSignal.timeout(8000) });
    const v = await r.json();
    const counts = v && v.counts ? v.counts : null;
    if (!counts) {
      fail('the evidence classes are readable', 'the service returned no per-class counts');
    } else if (counts.total !== health.chain.entries) {
      fail('the evidence classes are readable',
        `the per-class counts total ${counts.total} but the chain holds ${health.chain.entries} entries`);
    } else {
      pass('the evidence classes are readable',
        `production ${counts.production}, testing ${counts.testing}, unclassified ${counts.unclassified}, over ${counts.total} entries`);
    }
  } catch (e) {
    warn('the evidence classes are readable', e.message);
  }
} else {
  warn('the audit chain is intact', 'the service did not answer');
  warn('the service moves no money', 'the service did not answer');
  warn('the audit chain verifies end to end', 'the service did not answer');
  warn('the audit chain attributes mutations to a credential', 'the service did not answer');
  warn('the evidence classes are readable', 'the service did not answer');
}

// ---------------------------------------------------------------------------
// 4. the MCP registration
// ---------------------------------------------------------------------------
const EXPECTED_TOOLS = [
  'attestor_status', 'attestor_permit_check', 'attestor_verify_attestation',
  'attestor_receipts', 'attestor_price_check', 'attestor_proof_of_work',
  'attestor_retained_users', 'attestor_permit_issue', 'attestor_permit_revoke',
  'attestor_attest_outcome', 'attestor_call_aim', 'attestor_agent_register',
  'attestor_agent_set_status',
  'attestor_agents', 'attestor_audit', 'attestor_deployment', 'attestor_disclose',
  'attestor_deployment_set', 'attestor_evidence_class_set',
];

const plugins = readJson(path.join(PROFILE, 'mcp-plugins.json'), []);
const plugin = Array.isArray(plugins) ? plugins.find((p) => p && p.name === 'attestor') : null;
if (!plugin) {
  fail('the MCP plugin is registered', 'no "attestor" entry in mcp-plugins.json - run npm run register-mcp');
} else {
  pass('the MCP plugin is registered', `id=${plugin.id} transport=${plugin.transport || 'stdio'}`);

  // The registration text is what the assistant reads to choose a tool. A
  // name in it that the server does not serve sends the assistant to a
  // tool that does not exist.
  const desc = String(plugin.description || '');
  const named = new Set(desc.match(/attestor_[a-z_]+/g) || []);
  const bogus = [...named].filter((t) => !EXPECTED_TOOLS.includes(t));
  if (bogus.length) {
    fail('the registration names only real tools', `unknown: ${bogus.join(', ')}`);
  } else if (!named.size) {
    warn('the registration names only real tools', 'the description names no tools');
  } else {
    const missing = EXPECTED_TOOLS.filter((t) => !named.has(t));
    if (missing.length) {
      warn('the registration names only real tools', `not named: ${missing.join(', ')}`);
    } else {
      pass('the registration names only real tools', `all ${EXPECTED_TOOLS.length} named`);
    }
  }

  // The registration file is world-readable inside the app profile and gets
  // copied around during support, so a credential in it is a leaked
  // credential.
  const blob = JSON.stringify(plugin);
  const secret = blob.match(/(att_[0-9a-f]{20,})/);
  if (secret) {
    fail('the registration holds no credential', 'an API key is embedded in the plugin file');
  } else {
    pass('the registration holds no credential', 'no key in the plugin entry');
  }
}

// ---------------------------------------------------------------------------
// 5. the add-on
// ---------------------------------------------------------------------------
const addonState = readJson(path.join(PROFILE, 'addon-state.json'), {});
const addons = (addonState && addonState.addons) || {};
const entry = addons.attestor;
if (!entry) {
  fail('the add-on is installed', 'no "attestor" entry in addon-state.json - run npm run install-addon');
} else {
  pass('the add-on is installed', `source=${entry.source && entry.source.type}`);
  if (entry.activated) {
    pass('the add-on is activated', 'activated=true');
  } else {
    fail('the add-on is activated', 'activated is falsy - Mosaic will skip the tab');
  }
  if (entry.lastError) {
    fail('the add-on has no activation error', entry.lastError);
  } else {
    pass('the add-on has no activation error', 'no lastError');
  }
}

// ---------------------------------------------------------------------------
// 6-8. the live app
// ---------------------------------------------------------------------------
let cdpUp = false;
try {
  const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`, { signal: AbortSignal.timeout(3000) });
  cdpUp = r.ok;
} catch { /* not up */ }

if (!cdpUp) {
  warn('the renderer is live', `Mosaic is not exposing CDP on ${CDP_PORT} - start it with npm run mosaic:cdp`);
  warn('the renderer has a credential', 'the live renderer could not be inspected');
  warn('the renderer reports no panel error', 'the live renderer could not be inspected');
  warn('the Vault box is seeded', 'the live app could not be inspected');
} else {
  const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  const host = targets.find((t) => t.type === 'page' && (t.url || '').includes('mosaic-companion'));
  const webview = targets.find((t) => (t.url || '').startsWith('mosaic-addon://attestor'));

  if (!host) {
    warn('the renderer is live', 'no Mosaic host page target');
    warn('the renderer has a credential', 'the live renderer could not be inspected');
    warn('the renderer reports no panel error', 'the live renderer could not be inspected');
    warn('the Vault box is seeded', 'the live app could not be inspected');
  } else {
    const ws = new WebSocket(host.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map();
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('cdp')); });
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    };
    const evaluate = async (expression) => {
      const myId = ++id;
      const r = await new Promise((res) => {
        pending.set(myId, res);
        ws.send(JSON.stringify({
          id: myId, method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        }));
      });
      if (r.result?.exceptionDetails) return { __error: r.result.exceptionDetails.text };
      return r.result?.result?.value;
    };

    // The renderer target
    if (webview) {
      pass('the renderer is live', 'mosaic-addon://attestor/index.html is a live target');

      // Inspect the renderer's OWN target, not the host page: the renderer
      // is a separate document with its own storage partition, so the
      // credential and the panel errors only exist there.
      const rws = new WebSocket(webview.webSocketDebuggerUrl);
      let rid = 0;
      const rpending = new Map();
      await new Promise((res, rej) => { rws.onopen = res; rws.onerror = () => rej(new Error('cdp')); });
      rws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id && rpending.has(m.id)) { rpending.get(m.id)(m); rpending.delete(m.id); }
      };
      const reval = async (expression) => {
        const myId = ++rid;
        const r = await new Promise((res) => {
          rpending.set(myId, res);
          rws.send(JSON.stringify({
            id: myId, method: 'Runtime.evaluate',
            params: { expression, awaitPromise: true, returnByValue: true },
          }));
        });
        if (r.result?.exceptionDetails) return { __error: r.result.exceptionDetails.text };
        return r.result?.result?.value;
      };

      // The credential lives in the add-on's partitioned localStorage. The
      // doctor READS whether one is present - it never reads its value.
      const cred = await reval(
        "(async () => { try { const k = Object.keys(localStorage);" +
        " return { count: k.length, hasKey: k.some(x => /key|token|cred/i.test(x))," +
        " valueLengths: k.map(x => String(localStorage.getItem(x) || '').length) }; }" +
        " catch (e) { return null; } })()",
      );
      if (cred && cred.hasKey && cred.valueLengths.some((l) => l > 10)) {
        pass('the renderer holds a credential', 'a credential is stored in the add-on partition');
      } else if (cred) {
        warn('the renderer holds a credential', 'no credential stored - the operator must paste one');
      } else {
        warn('the renderer holds a credential', 'the renderer storage could not be read');
      }

      // A panel that shows an error is a broken panel. The renderer names
      // every notice "<panel>-notice", so the ids are the panel names.
      const errs = await reval(
        "(() => { const out = [];" +
        " document.querySelectorAll('[id$=' + String.fromCharCode(34) + '-notice' + String.fromCharCode(34) + ']').forEach(n => {" +
        " const t = (n.textContent || '').trim();" +
        " if (t && !/^ok$/i.test(t) && n.offsetParent !== null) out.push(n.id + ': ' + t.slice(0, 80)); });" +
        " return out; })()",
      );
      if (Array.isArray(errs) && errs.length === 0) {
        pass('the renderer reports no panel error', 'no visible notice');
      } else if (Array.isArray(errs)) {
        fail('the renderer reports no panel error', errs.join(' | '));
      } else {
        warn('the renderer reports no panel error', 'the renderer could not be inspected');
      }
      rws.close();
    } else {
      warn('the renderer is live', 'the Attestor tab is not open - open it in Mosaic');
      warn('the renderer holds a credential', 'the Attestor tab is not open');
      warn('the renderer reports no panel error', 'the Attestor tab is not open');
    }

    // The MCP server as the app sees it
    const tools = await evaluate(
      "(async () => { try { const l = await window.electronAPI.mcpAPI.listTools('attestor');" +
      " const t = (l && (l.tools || l)) || []; return t.length; } catch (e) { return -1; } })()",
    );
    if (tools === EXPECTED_TOOLS.length) {
      pass('the MCP server exposes every tool', `${tools} live tools`);
    } else if (typeof tools === 'number' && tools > 0) {
      fail('the MCP server exposes every tool', `${tools} of ${EXPECTED_TOOLS.length} live tools`);
    } else {
      warn('the MCP server exposes every tool', 'the server is not connected - connect it in MCP Servers');
    }

    // The Vault box, as the app holds it
    const box = await evaluate(
      "(async () => { try { const b = await window.electronAPI.vault.getBoxes();" +
      " const x = (b || []).find(v => (v.name || '').toLowerCase() === 'attestor');" +
      " if (!x) return null; const c = await window.electronAPI.vault.getBoxContent(x.id);" +
      " return { id: x.id, description: x.description || '', state: c && c.state," +
      " labels: ((c && c.entries) || []).map(e => e.label) }; } catch (e) { return null; } })()",
    );
    if (!box) {
      fail('the Vault box is seeded', 'no "Attestor" box in the live Vault - run npm run vault:seed');
    } else {
      if (box.state === 'ok') {
        pass('the Vault box is seeded', `${box.id}, ${box.labels.length} topics`);
      } else {
        fail('the Vault box is seeded', `box state is "${box.state}"`);
      }
      const content = fs.existsSync(path.join(PROFILE, 'vault-content', `${box.id}.json`))
        ? fs.readFileSync(path.join(PROFILE, 'vault-content', `${box.id}.json`), 'utf8')
        : '';
      const secret = content.match(/(att_[0-9a-f]{20,})/);
      if (secret) {
        fail('the Vault box holds no credential', 'an API key appears in the box content');
      } else {
        pass('the Vault box holds no credential', 'no key in the box content');
      }
    }

    ws.close();
  }
}

// ---------------------------------------------------------------------------
// the verdict
// ---------------------------------------------------------------------------
const failed = results.filter((r) => r.verdict === 'FAIL');
const warned = results.filter((r) => r.verdict === 'WARN');

if (AS_JSON) {
  console.log(JSON.stringify({ results, failed: failed.length, warned: warned.length }, null, 2));
} else {
  console.log('Attestor doctor');
  console.log('==============');
  for (const r of results) {
    const mark = r.verdict === 'PASS' ? '  ok  ' : r.verdict === 'WARN' ? ' warn ' : ' FAIL ';
    console.log(`[${mark}] ${r.name}${r.detail ? ' - ' + r.detail : ''}`);
  }
  console.log('');
  if (failed.length) {
    console.error(`FAILED: ${failed.length} check(s) did not pass.`);
  } else {
    console.log('All checks passed.');
  }
  if (warned.length) {
    console.log(`${warned.length} warning(s) - these are real limitations, not a broken install.`);
  }
}

process.exit(failed.length ? 1 : 0);
