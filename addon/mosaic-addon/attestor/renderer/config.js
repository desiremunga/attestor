/**
 * Written by `node addon/scripts/install-addon.js`.
 *
 * The Mosaic add-on renderer runs in a sandboxed webview with no Node
 * access, so it cannot read process.env. The loopback API base URL is
 * published here and the page loads this file BEFORE app.js.
 *
 * This file carries NO credential, token, password or key - only the
 * loopback URL. The API key lives in the project's data/api-key.json,
 * outside the app profile.
 */
window.ATTESTOR_CONFIG = {
  apiBase: 'http://127.0.0.1:8850',
  title: 'Attestor',
};
