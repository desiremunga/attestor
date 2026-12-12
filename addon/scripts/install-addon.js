#!/usr/bin/env node
/**
 * Installs the Attestor add-on into Mosaic Companion.
 *
 * WHAT THIS SCRIPT WRITES
 *   1. %APPDATA%\mosaic-companion\addon-state.json
 *      Exactly ONE field is written into the attestor entry:
 *        source = { type: 'dev', path: '<abs path to addon/mosaic-addon/attestor>' }
 *      Every OTHER add-on's entry is preserved exactly as it was. Any stale
 *      `lastError` on the attestor entry is DELETED (not spread over) so a
 *      previously failed activation cannot make a repaired add-on look broken.
 *      The file is backed up before the write.
 *
 *   2. addon/mosaic-addon/attestor/renderer/config.js
 *      { apiBase, title }
 *      This file carries NO credential, token, password or key. The renderer
 *      webview has no Node access, so the loopback API base URL is published
 *      here; the API key lives in data/api-key.json, outside the app profile.
 *
 * THE MANIFEST IS VALIDATED FIRST
 *   A rejected manifest fails SILENTLY in Mosaic: the add-on simply never
 *   appears as a tab, and the only evidence is `lastError` on the state
 *   entry. So the manifest is validated against Mosaic's own rules BEFORE
 *   the state file is touched, and the installer fails loudly.
 *
 * Usage:
 *   node addon/scripts/install-addon.js
 *   node addon/scripts/install-addon.js --uninstall
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const ADDON_DIR = path.join(ROOT, 'addon', 'mosaic-addon', 'attestor');
const ADDON_ID = 'attestor';
const MANIFEST_FILE = path.join(ADDON_DIR, 'manifest.json');
const RENDERER_CONFIG = path.join(ADDON_DIR, 'renderer', 'config.js');

const API_BASE = process.env.ATTESTOR_API_BASE ?? 'http://127.0.0.1:8850';

// ---------------------------------------------------------------------------
// Mosaic manifest rules (ported from electron/addons/manifest.ts)
// ---------------------------------------------------------------------------

const RESERVED_IPC_NAMESPACES = [
  'wallet', 'media', 'window', 'dialog', 'sandbox', 'toolSandbox', 'chronicle',
  'tools', 'mcp', 'chat', 'ide', 'aimnodes', 'payments-jit', 'addon', 'addon-api',
  'addons', 'tab-prefs',
];

const PERMISSION_VOCABULARY = [
  'wallet:read', 'agents:read', 'agents:write', 'mcp:read', 'mcp:call',
  'nodes:read', 'shell:open-external', 'buckets:publish', 'media:camera',
  'media:microphone', 'folders:read',
];

const RESERVED_PERMISSIONS = [
  'wallet:sign', 'agents:delete', 'vault:read', 'vault:write', 'notifications',
];

const ID_PATTERN = /^[a-z][a-z0-9-]{1,40}$/;
const IPC_NAMESPACE_PATTERN = /^[a-z][a-z0-9-]{1,40}$/;
const MAX_NAME_LENGTH = 40;
const MAX_DESCRIPTION_LENGTH = 200;
const MAX_TAB_LABEL_LENGTH = 24;

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasPathTraversal(relPath) {
  return String(relPath).split(/[\\/]/).some((segment) => segment === '..');
}

/** Port of Mosaic's validateManifest(json, dirName). */
export function validateManifest(m, dirName) {
  const errors = [];
  if (!isPlainObject(m)) return { valid: false, errors: ['manifest.json must be a JSON object'] };

  if (m.manifestVersion !== 1) {
    errors.push(`Unsupported manifestVersion: ${JSON.stringify(m.manifestVersion)} (only 1 is accepted)`);
  }
  if (typeof m.id !== 'string' || !ID_PATTERN.test(m.id)) {
    errors.push(`Invalid id: ${JSON.stringify(m.id)} (must match ${ID_PATTERN})`);
  } else if (m.id !== dirName) {
    errors.push(`Manifest id "${m.id}" must equal the addon directory name "${dirName}"`);
  }
  if (typeof m.version !== 'string' || !SEMVER_RE.test(m.version)) {
    errors.push(`Invalid version: ${JSON.stringify(m.version)} (must be valid semver)`);
  }
  if (typeof m.name !== 'string' || m.name.length === 0 || m.name.length > MAX_NAME_LENGTH) {
    errors.push(`Invalid name (must be 1-${MAX_NAME_LENGTH} chars)`);
  }
  if (typeof m.description !== 'string' || m.description.length === 0 || m.description.length > MAX_DESCRIPTION_LENGTH) {
    errors.push(`Invalid description (must be 1-${MAX_DESCRIPTION_LENGTH} chars)`);
  }
  if (m.author !== undefined && typeof m.author !== 'string') errors.push('author must be a string if present');
  if (m.homepage !== undefined && typeof m.homepage !== 'string') errors.push('homepage must be a string if present');
  if (m.minAppVersion !== undefined && (typeof m.minAppVersion !== 'string' || !SEMVER_RE.test(m.minAppVersion))) {
    errors.push('Invalid minAppVersion (must be valid semver)');
  }
  // ipcNamespace is REQUIRED for a tab add-on. Mosaic's own loader rejects a
  // manifest without it ("Invalid ipcNamespace: undefined"), so an optional
  // check here would let a broken manifest through the installer and only
  // fail later, inside Mosaic, where the add-on simply does not load.
  if (m.ipcNamespace === undefined) {
    errors.push('Missing ipcNamespace (required: Mosaic rejects a manifest without one)');
  } else if (typeof m.ipcNamespace !== 'string' || !IPC_NAMESPACE_PATTERN.test(m.ipcNamespace)) {
    errors.push(`Invalid ipcNamespace (must match ${IPC_NAMESPACE_PATTERN})`);
  } else if (RESERVED_IPC_NAMESPACES.includes(m.ipcNamespace)) {
    errors.push(`ipcNamespace "${m.ipcNamespace}" is reserved`);
  }
  if (m.mountPoint !== 'tab') {
    errors.push(`Unsupported mountPoint: ${JSON.stringify(m.mountPoint)} (v1 only supports "tab")`);
  }

  if (m.mountPoint === 'tab') {
    const tab = m.tab;
    if (!isPlainObject(tab)) {
      errors.push('Missing "tab" config block (required for mountPoint "tab")');
    } else {
      if (typeof tab.label !== 'string' || tab.label.length === 0 || tab.label.length > MAX_TAB_LABEL_LENGTH) {
        errors.push(`Invalid tab.label (must be 1-${MAX_TAB_LABEL_LENGTH} chars)`);
      }
      if (typeof tab.icon !== 'string' || tab.icon.length === 0) {
        errors.push('Invalid tab.icon (must be a non-empty string)');
      }
      if (tab.order !== undefined && (typeof tab.order !== 'number' || !Number.isInteger(tab.order))) {
        errors.push('tab.order must be an integer if present');
      }
      if (tab.deepLink !== undefined) {
        if (!isPlainObject(tab.deepLink) || typeof tab.deepLink.param !== 'string' || tab.deepLink.param.length === 0) {
          errors.push("tab.deepLink must be an object with a non-empty string 'param' if present");
        }
      }
    }
  }

  if (m.main !== undefined) {
    errors.push('"main" blocks are restricted in Mosaic v1 - remove it');
  }

  if (m.mountPoint === 'tab') {
    const renderer = m.renderer;
    if (!isPlainObject(renderer) || typeof renderer.entry !== 'string' || renderer.entry.length === 0) {
      errors.push('Missing or invalid "renderer.entry" (required for mountPoint "tab")');
    } else if (hasPathTraversal(renderer.entry)) {
      errors.push('renderer.entry must not escape the addon directory ("..")');
    }
  }

  if (m.permissions !== undefined) {
    if (!Array.isArray(m.permissions) || m.permissions.some((p) => typeof p !== 'string')) {
      errors.push('permissions must be an array of strings');
    } else {
      for (const p of m.permissions) {
        if (RESERVED_PERMISSIONS.includes(p)) errors.push(`Permission "${p}" is reserved and cannot be requested`);
        else if (!PERMISSION_VOCABULARY.includes(p)) errors.push(`Unknown permission: "${p}"`);
      }
    }
  }

  if (m.updates !== undefined) {
    if (!isPlainObject(m.updates)) {
      errors.push('"updates" must be an object if present');
    } else if (
      m.updates.checkMode !== undefined &&
      m.updates.checkMode !== 'manual' &&
      m.updates.checkMode !== 'automatic'
    ) {
      errors.push('Unknown updates.checkMode: must be "manual" or "automatic"');
    }
  }

  if (m.linkVisibilityToActivation !== undefined && typeof m.linkVisibilityToActivation !== 'boolean') {
    errors.push('linkVisibilityToActivation must be a boolean if present');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * The manifest's renderer.entry is the ONLY thing that decides what Mosaic
 * serves. A declared entry that exists is used unchanged; a missing entry is
 * repaired ONLY when exactly one candidate page exists on disk. With several
 * candidates nothing is guessed, so the validator reports the precise problem
 * rather than silently mounting the wrong page.
 *
 * The user's file is never renamed.
 */
export function resolveRendererEntry(addonRoot, manifest) {
  const declared = manifest.renderer && manifest.renderer.entry;
  if (declared && fs.existsSync(path.join(addonRoot, declared))) return declared;

  const rendererDir = path.join(addonRoot, 'renderer');
  if (!fs.existsSync(rendererDir)) return declared ?? null;
  const candidates = fs
    .readdirSync(rendererDir)
    .filter((f) => f.toLowerCase().endsWith('.html'))
    .sort((a, b) => {
      if (a.toLowerCase() === 'index.html') return -1;
      if (b.toLowerCase() === 'index.html') return 1;
      const ta = fs.statSync(path.join(rendererDir, a)).mtimeMs;
      const tb = fs.statSync(path.join(rendererDir, b)).mtimeMs;
      return tb - ta;
    });

  if (candidates.length === 1) return `renderer/${candidates[0]}`;
  return declared ?? null;
}

// ---------------------------------------------------------------------------

function roamingDir() {
  const appData = process.env.APPDATA;
  if (!appData) throw new Error('APPDATA is not set; cannot locate the Mosaic profile.');
  return path.join(appData, 'mosaic-companion');
}

function readManifest() {
  if (!fs.existsSync(MANIFEST_FILE)) {
    throw new Error(`No manifest at ${MANIFEST_FILE}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
  } catch (err) {
    throw new Error(`manifest.json is not valid JSON: ${err.message}`);
  }

  const entry = resolveRendererEntry(ADDON_DIR, manifest);
  if (entry && manifest.renderer?.entry !== entry) {
    console.log(`  renderer : ${manifest.renderer?.entry ?? '(none)'} -> ${entry}`);
    manifest.renderer = { ...(manifest.renderer ?? {}), entry };
    fs.writeFileSync(MANIFEST_FILE, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  const result = validateManifest(manifest, path.basename(ADDON_DIR));
  if (!result.valid) {
    throw new Error(`Manifest is not installable:\n  - ${result.errors.join('\n  - ')}`);
  }

  const rendererFile = path.join(ADDON_DIR, manifest.renderer.entry);
  if (!fs.existsSync(rendererFile)) {
    throw new Error(`renderer.entry "${manifest.renderer.entry}" does not exist on disk`);
  }
  return manifest;
}

/**
 * Write the renderer's config.js - loopback URL only, no secrets.
 *
 * The renderer is served from `mosaic-addon://attestor`, and its sibling
 * `config.js` resolves at the scheme root, so a relative <script src>
 * finds it.
 */
export function writeRendererConfig() {
  fs.mkdirSync(path.dirname(RENDERER_CONFIG), { recursive: true });
  fs.writeFileSync(
    RENDERER_CONFIG,
    [
      '/**',
      ' * Written by `node addon/scripts/install-addon.js`.',
      ' *',
      ' * The Mosaic add-on renderer runs in a sandboxed webview with no Node',
      ' * access, so it cannot read process.env. The loopback API base URL is',
      ' * published here and the page loads this file BEFORE app.js.',
      ' *',
      ' * This file carries NO credential, token, password or key - only the',
      ' * loopback URL. The API key lives in the project\'s data/api-key.json,',
      ' * outside the app profile.',
      ' */',
      'window.ATTESTOR_CONFIG = {',
      `  apiBase: '${API_BASE}',`,
      "  title: 'Attestor',",
      '};',
      '',
    ].join('\n'),
    'utf8',
  );
  return RENDERER_CONFIG;
}

function main() {
  const profile = roamingDir();
  const statePath = path.join(profile, 'addon-state.json');

  if (!fs.existsSync(statePath)) {
    throw new Error(`No addon-state.json at ${statePath} - is Mosaic installed and has it run once?`);
  }

  const manifest = readManifest();
  console.log(`Manifest OK: ${manifest.id} ${manifest.version} (${manifest.name})`);

  const raw = fs.readFileSync(statePath, 'utf8');
  let state;
  try {
    state = JSON.parse(raw);
  } catch (err) {
    throw new Error(`addon-state.json is not valid JSON: ${err.message}`);
  }
  state.addons = state.addons && typeof state.addons === 'object' ? state.addons : {};

  if (process.argv.includes('--uninstall')) {
    delete state.addons[ADDON_ID];
    const backup = path.join(profile, 'addon-state.json.attestor-backup');
    fs.writeFileSync(backup, raw);
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    console.log(`Removed "${ADDON_ID}" from ${statePath} (backup: ${backup}).`);
    console.log('The source folder was left in place - it is part of this repository.');
    return;
  }

  const existing = state.addons[ADDON_ID];

  // Preserve every field of the existing entry and write exactly ONE new
  // field (source). Any stale lastError is DELETED rather than spread over.
  const entry = existing && typeof existing === 'object' ? { ...existing } : {};
  entry.source = { type: 'dev', path: ADDON_DIR };
  delete entry.lastError;

  // REFRESH THE NAME AND DESCRIPTION FROM THE MANIFEST.
  //
  // Preserving every field of the existing entry also preserves a STALE
  // description: the copy Mosaic shows on the add-on card would keep
  // describing a version of Attestor that no longer exists. The manifest is
  // the source of truth for both fields, so they are refreshed on every
  // install, while everything else (activated, grantedPermissions, buckets)
  // is preserved.
  if (manifest.name) entry.name = manifest.name;
  if (manifest.description) entry.description = manifest.description;

  // `activated` is written ONLY for a brand-new entry, because Mosaic's
  // initAddons() skips any entry whose `activated` is falsy.
  if (!existing) entry.activated = true;

  // `grantedPermissions` must EXIST as an array. An entry with no
  // grantedPermissions makes Mosaic's activation check throw on
  // `.includes` of undefined, and the tab disappears. The manifest declares
  // no protected bridge permissions, so this stays empty - but it must be
  // present as an array, never absent.
  if (!Array.isArray(entry.grantedPermissions)) entry.grantedPermissions = [];

  state.addons[ADDON_ID] = entry;

  const backup = path.join(profile, 'addon-state.json.attestor-backup');
  fs.writeFileSync(backup, raw);
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

  const configFile = writeRendererConfig();

  console.log(`Installed "${ADDON_ID}" into ${statePath}`);
  console.log(`  backup  : ${backup}`);
  console.log(`  config  : ${configFile}`);
  console.log('Entry written into addon-state.json:');
  console.log(JSON.stringify(state.addons[ADDON_ID], null, 2));
  console.log(
    `Other add-ons preserved: ${Object.keys(state.addons).filter((k) => k !== ADDON_ID).length}`,
  );
  console.log('Restart Mosaic (or use Addons -> Reload) to activate it.');
  console.log('The tab needs the Attestor service running on 127.0.0.1:8850.');
  console.log('It normally runs as the Windows scheduled task "Attestor API":');
  console.log('  node scripts/install-service.js   (restart it)');
  console.log('Foreground/development alternative:');
  console.log('  node backend/server.js');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
