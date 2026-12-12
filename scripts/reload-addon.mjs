#!/usr/bin/env node
/**
 * Reload the Attestor add-on in the running Mosaic app.
 *
 * The add-on is registered with a `dev` source, so Mosaic serves the
 * renderer LIVE from this repo:
 *
 *   C:\Users\User\attestor\addon\mosaic-addon\attestor
 *
 * That means an edit to index.html, app.js or style.css is picked up as
 * soon as the page is reloaded - there is nothing to reinstall and nothing
 * to restart. But the running webview keeps the document it loaded, so the
 * reload is the step that actually applies the change. This script does
 * that reload and then verifies the result, so a silent breakage is caught
 * here rather than by the operator.
 *
 * If the Attestor tab is not open - a Mosaic restart closes it - the script
 * opens it first, so the whole update loop is one command.
 *
 * REQUIRES Mosaic to be running with the remote debugging port. If it is
 * not, this script says so and tells the operator the manual equivalent
 * (Addons -> Reload) instead of failing obscurely.
 *
 *   node scripts/reload-addon.mjs
 *
 *   node scripts/reload-addon.mjs --expect-change
 *     Reload and FAIL if the bundle stamp did not move. Use this after an
 *     edit: it proves the edit actually reached the running add-on instead
 *     of a cached copy being served.
 *
 * Env:
 *   MOSAIC_CDP_PORT   default 9333
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CDP_PORT = Number(process.env.MOSAIC_CDP_PORT || 9333);
const ADDON_URL_PREFIX = 'mosaic-addon://attestor';
const EXPECT_CHANGE = process.argv.includes('--expect-change');

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('could not open the CDP websocket'));
  });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params) => new Promise((resolve) => {
    const myId = ++id;
    pending.set(myId, resolve);
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) return { __error: r.result.exceptionDetails.text };
    return r.result?.result?.value;
  };
  return { ws, ready, evaluate, close: () => ws.close() };
}

const listTargets = async () =>
  (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json());

/**
 * Open the Attestor tab if it is not already mounted. A Mosaic restart
 * closes the add-on tab, so after `npm run mosaic:cdp` the tab has to be
 * reopened before it can be reloaded. Doing it here keeps the whole update
 * loop to one command.
 */
async function openAttestorTab() {
  const page = (await listTargets()).find(
    (t) => t.type === 'page' && (t.url || '').includes('mosaic')
  );
  if (!page) return 'no Mosaic window target';
  const c = connect(page.webSocketDebuggerUrl);
  await c.ready;
  const clicked = await c.evaluate(`(() => {
    const all = [...document.querySelectorAll('button, a, [role="button"], [role="tab"], li, div')];
    const el = all.find(e => (e.textContent || '').trim().toLowerCase() === 'attestor');
    if (!el) return 'not-found';
    el.click();
    return 'clicked ' + el.tagName;
  })()`);
  c.close();
  await new Promise((r) => setTimeout(r, 5000));
  return clicked;
}

async function main() {
  // 1. Is Mosaic reachable?
  let targets;
  try {
    targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  } catch {
    console.error(`[attestor] Mosaic is not reachable on the debugging port ${CDP_PORT}.`);
    console.error('[attestor] Start it with:  powershell -NoProfile -File scripts/mosaic-cdp.ps1');
    console.error('[attestor] Or reload it by hand:  Addons -> Reload');
    process.exitCode = 1;
    return;
  }

  // 2. Is the Attestor tab open? Open it if not - a Mosaic restart closes it.
  let addon = targets.find((t) => (t.url || '').startsWith(ADDON_URL_PREFIX));
  if (!addon) {
    console.log('[attestor] the Attestor tab is not open, opening it');
    console.log(`[attestor] ${await openAttestorTab()}`);
    addon = (await listTargets()).find((t) => (t.url || '').startsWith(ADDON_URL_PREFIX));
    if (!addon) {
      console.error('[attestor] the Attestor tab still did not mount.');
      console.error('[attestor] open it in the Mosaic sidebar (Attestor) and run this again.');
      process.exitCode = 1;
      return;
    }
  }

  // 3. Read the current bundle stamp, then reload.
  const c = connect(addon.webSocketDebuggerUrl);
  await c.ready;

  const readStamp = async () => {
    for (let i = 0; i < 20; i++) {
      const v = await c.evaluate('(window.ATTESTOR_BUILD_STAMP || null)');
      if (v) return v;
      await new Promise((r) => setTimeout(r, 500));
    }
    return null;
  };

  const before = await readStamp();
  await c.evaluate('(location.reload(), true)');
  await new Promise((r) => setTimeout(r, 2000));
  const after = await readStamp();

  // 4. Verify the reloaded document actually works.
  const view = await c.evaluate(`(async () => {
    const key = localStorage.getItem('attestor.apiKey');
    const service = (document.getElementById('service-label')?.textContent || '').trim();
    const stamp = (document.getElementById('build-stamp')?.textContent || '').trim();
    const errors = [...document.querySelectorAll('[class*="error"], [role="alert"]')]
      .map(e => (e.textContent || '').trim()).filter(Boolean).slice(0, 5);
    let api = null;
    try {
      const r = await fetch('http://127.0.0.1:8850/api/health');
      api = r.ok ? (await r.json()).chain : null;
    } catch (e) { api = 'unreachable'; }
    return {
      service, stamp, keyPresent: !!key, keyPrefix: key ? key.slice(0, 12) : null,
      tabs: [...document.querySelectorAll('[data-tab]')].map(e => e.textContent.trim()),
      errors, chain: api,
    };
  })()`);
  c.close();

  console.log(`[attestor] reloaded ${ADDON_URL_PREFIX}/index.html`);
  console.log(`[attestor] bundle  : ${before || '(unknown)'} -> ${after || '(unknown)'}`);
  console.log(`[attestor] header  : ${view.stamp}`);
  console.log(`[attestor] service : ${view.service}`);
  console.log(`[attestor] key     : ${view.keyPresent ? `present (${view.keyPrefix}...)` : 'NOT SET - use "Connect API key"'}`);
  console.log(`[attestor] tabs    : ${(view.tabs || []).join(', ')}`);
  console.log(`[attestor] chain   : ${view.chain ? `ok=${view.chain.ok} entries=${view.chain.entries}` : view.chain}`);
  if (view.errors && view.errors.length) {
    console.error(`[attestor] ERRORS IN THE PANEL:`);
    for (const e of view.errors) console.error(`[attestor]   - ${e}`);
    process.exitCode = 1;
    return;
  }
  console.log('[attestor] no errors in the panel.');

  if (EXPECT_CHANGE) {
    if (!before || !after) {
      console.error('[attestor] the bundle stamp could not be read, so the update cannot be confirmed.');
      process.exitCode = 1;
      return;
    }
    if (before === after) {
      console.error('[attestor] the bundle stamp did NOT move.');
      console.error('[attestor] Either nothing changed on disk since the last reload, or the');
      console.error('[attestor] reload served a stale copy. Check the file mtime, then reload again.');
      process.exitCode = 1;
      return;
    }
    console.log('[attestor] the bundle stamp moved, so the edit reached the running add-on.');
  }
}

main().catch((e) => { console.error(`[attestor] ${e.message}`); process.exit(1); });
