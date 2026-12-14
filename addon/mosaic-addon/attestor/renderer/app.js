/**
 * Attestor add-on renderer.
 *
 * The renderer runs on the `mosaic-addon://attestor` origin with no Node
 * access, so everything it needs comes from `config.js` and the loopback
 * HTTP API.
 *
 * NO CREDENTIAL. `config.js` carries only a loopback URL. The renderer
 * never holds an Attestor key, so it is a READ surface plus a write
 * surface that the service decides whether to accept. Attestor records
 * authority and evidence; it never moves money.
 *
 * THREE STATES, NOT TWO. A rejected fetch (transport failure) is the only
 * thing that may show the "service not running" banner. A resolved response
 * with a 4xx status means the service ANSWERED and refused: the message
 * and the status code are shown and the connection indicator stays green.
 * The two cases are separated by two different catch paths, never by one
 * shared catch block.
 *
 * THE PAGE RECOVERS. A transport failure keeps the data already on screen
 * and schedules a retry; the banner is cleared on the next success. The
 * health check also re-runs on visibilitychange and on focus, because
 * Electron throttles timers in unfocused add-on webviews.
 *
 * COLOUR IS A VOCABULARY. One colour means one thing and means it in every
 * view: green = good, blue = informational, amber = attention, red = failed,
 * slate = no data. The mapping is a fixed table of MEANINGS, never the
 * position of a category in the current response, so the chart and the
 * table can never disagree.
 *
 * EVERY PERCENTAGE PRINTS ITS DENOMINATOR, and a nonzero share is never
 * rounded away to "0%" - it is printed as "<0.1%".
 */
(function () {
  'use strict';

  var CFG = window.ATTESTOR_CONFIG || { apiBase: 'http://127.0.0.1:8850', title: 'Attestor' };

  /*
   * THE SERVICE KEY.
   *
   * The renderer has no Node access, so it cannot read data/api-key.json
   * from disk. It therefore keeps the key in THIS ADD-ON'S OWN partitioned
   * localStorage, entered by the operator and never written into
   * config.js, the manifest or the Mosaic plugin registration.
   *
   * The key is used ONLY for mutations. Reads are open on loopback, so the
   * panels work without a key and the tab degrades to a read-only view
   * rather than a blank one.
   */
  var KEY_STORE = 'attestor.apiKey';

  var state = {
    health: null,
    key: '',
    agents: [],
    // The UNFILTERED agent list. The agents TABLE shows the filtered list
    // (state.agents), but the permit-issue dropdown and the agent-name
    // lookup need EVERY agent - a permit can only be issued to an agent
    // that the filter happens to hide, and a filtered-out agent still has
    // to be named in a permit or outcome row.
    agentsAll: [],
    permits: [],
    outcomes: [],
    declarations: [],
    auditEntries: [],
    // The evidence class filter in force. Blank means NO filter: the
    // parameter is omitted entirely rather than sent empty.
    evidenceClass: '',
    // The class declarations on record, and the service's WHOLE-CHAIN
    // counts for them. The counts are the service's, never derived from
    // the loaded page.
    evidenceClasses: [],
    evidenceCounts: null,
    chain: null,
    verifications: {},
    selectedPermit: null,
    selectedTarget: null,
    deployment: null,
    deploymentFailed: false,
    prover: null,
    proverFailed: false,
    service: { reachable: false, refused: null, offline: false, label: 'checking…' },
    loaded: { permits: false, outcomes: false, agents: false, prices: false, audit: false, deployment: false, evidence: false }
  };

  /*
   * REQUEST SEQUENCING.
   *
   * loadDeployment() can be in flight from the 15 s interval, from
   * visibilitychange, from window.focus and from a tab switch at the same
   * time. Without sequencing, a slower EARLIER response can land after a
   * newer one and overwrite it - in the panel that exists precisely to stop
   * an operator believing the wrong side is producing receipts. Every
   * deployment read carries a token; a response is applied only if its token
   * is not older than the last applied one.
   */
  var deploymentToken = 0;
  var deploymentApplied = 0;

  /** The API's own list limit for outcomes, used to word the denominators. */
  var OUTCOME_LIST_LIMIT = 200;

  // --- colour vocabulary ---------------------------------------------------

  var PALETTE = {
    ok: '#3ddc97',
    info: '#4aa8ff',
    warn: '#f5b942',
    bad: '#ff6b6b',
    slate: '#7d8a9a',
    series: ['#4aa8ff', '#3ddc97', '#f5b942', '#e879f9', '#22d3ee', '#fb7185', '#a3e635', '#818cf8']
  };

  /*
   * The meaning of a state, fixed for the whole add-on. Keys are the
   * lowercase state names used by the API. This table is deliberately NOT
   * indexed by the order states appear in a response.
   */
  var STATE_COLORS = {
    // green - good
    active: PALETTE.ok,
    granted: PALETTE.ok,
    valid: PALETTE.ok,
    match: PALETTE.ok,
    intact: PALETTE.ok,
    // blue - informational
    declared: PALETTE.info,
    submitted: PALETTE.info,
    recorded: PALETTE.info,
    // amber - attention
    pending: PALETTE.warn,
    expiring: PALETTE.warn,
    undercharge: PALETTE.warn,
    partial: PALETTE.warn,
    // red - failed
    revoked: PALETTE.bad,
    expired: PALETTE.bad,
    overcharge: PALETTE.bad,
    invalid: PALETTE.bad,
    broken: PALETTE.bad,
    signature_mismatch: PALETTE.bad,
    payload_tampered: PALETTE.bad,
    unknown_signer: PALETTE.bad,
    chain_broken: PALETTE.bad,
    scope_mismatch: PALETTE.bad,
    spend_cap_exceeded: PALETTE.bad,
    agent_inactive: PALETTE.bad
    // slate - no data (the fallback)
  };

  function stateColor(value) {
    if (value === null || value === undefined || value === '') return PALETTE.slate;
    var key = String(value).toLowerCase();
    return STATE_COLORS[key] || PALETTE.slate;
  }

  /*
   * THE CLASS VOCABULARY IS SEPARATE FROM THE STATE VOCABULARY.
   *
   * The five state colours are RESERVED: green is good, blue is
   * informational, amber is attention, red is failed, slate is no data.
   * An evidence class says WHO an artefact belongs to, not whether it is
   * any good - so it gets its OWN three colours and never borrows the
   * state hues. Reusing green for "production" would say "good" about a
   * class that is only a policy label.
   *
   * unclassified is slate on purpose: slate already means "no data", and
   * a subject with no class declared really does have no class. The
   * absence of a declaration is not production.
   */
  var CLASS_COLORS = {
    production: '#818cf8',
    testing: '#22d3ee',
    unclassified: '#7d8a9a'
  };

  var CLASS_NAMES = ['production', 'testing', 'unclassified'];

  /**
   * A class, as a small text chip.
   *
   * The value is operator-controlled (a class can be set by an operator
   * through the API), so it is escaped at CONSTRUCTION. The colour comes
   * from the fixed CLASS_COLORS table, never from the value itself, so a
   * value that is not a known class can never inject a colour either.
   *
   * An absent or unknown class renders as 'unclassified' in slate:
   * absence is not production.
   */
  function classBadge(value) {
    var name = value === null || value === undefined ? '' : String(value).toLowerCase();
    // hasOwnProperty, not a plain lookup: a class named "constructor" or
    // "toString" would otherwise resolve to an inherited property and
    // put a function's source into the style attribute.
    if (!name || !Object.prototype.hasOwnProperty.call(CLASS_COLORS, name)) name = 'unclassified';
    return '<span class="class-badge" style="--tone:' + esc(CLASS_COLORS[name]) + '">' +
      esc(name) + '</span>';
  }

  /**
   * The price status of an outcome.
   *
   * The API owns this verdict: it publishes a per-outcome `priceStatus`
   * (match / overcharge / undercharge / unverified) and that field carries the
   * API's own tolerance semantics. The local derivation below is only a
   * FALLBACK for an API that does not publish the field, and it is labelled
   * as such everywhere it is shown.
   */
  function priceStatus(outcome) {
    if (outcome && outcome.priceStatus) {
      var published = String(outcome.priceStatus).toLowerCase();
      if (published) return published;
    }
    var declared = outcome.priceDeclared;
    var charged = outcome.priceCharged;
    if (declared === null || declared === undefined || charged === null || charged === undefined) {
      return 'unverified';
    }
    if (Number(charged) > Number(declared)) return 'overcharge';
    if (Number(charged) < Number(declared)) return 'undercharge';
    return 'match';
  }

  /**
   * Is this permit expired RIGHT NOW?
   *
   * The stored status column is not the truth about expiry - the service
   * leaves a permit's status at 'active' after its expiry passes, so the
   * renderer has to evaluate expiryAt itself or it shows a dead permit as a
   * green 'active' pill and counts it as live.
   */
  function isExpired(permit) {
    if (!permit) return false;
    if (String(permit.status || '').toLowerCase() !== 'active') return false;
    if (!permit.expiryAt) return false;
    var t = Date.parse(permit.expiryAt);
    if (isNaN(t)) return false;
    return t <= Date.now();
  }

  /** The status a permit is really in, expiry evaluated. */
  function permitStatus(permit) {
    if (isExpired(permit)) return 'expired';
    return String(permit.status || '').toLowerCase() || 'unknown';
  }

  // --- small helpers --------------------------------------------------------

  function $(id) { return document.getElementById(id); }

  // An audit detail is either a plain string or a structured object. A raw
  // JSON blob is exact but unreadable in a table, and an object that gets
  // stringified carelessly shows "[object Object]" - which reads as a bug
  // even though it is not one. So an object is flattened to "key: value"
  // pairs and escaped like every other value in the console.
  function detailText(v) {
    if (v === null || v === undefined) return '-';
    if (typeof v !== 'object') return String(v);
    var keys = Object.keys(v);
    if (!keys.length) return '{}';
    return keys.map(function (k) {
      var val = v[k];
      if (val === null || val === undefined) return k + ': -';
      if (typeof val === 'object') return k + ': ' + JSON.stringify(val);
      return k + ': ' + String(val);
    }).join(' \u00b7 ');
  }

  function esc(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function slug(value) {
    return String(value === null || value === undefined ? '' : value)
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  }

  function num(value, digits) {
    if (value === null || value === undefined || value === '') return '-';
    var n = Number(value);
    if (!isFinite(n)) return '-';
    return n.toLocaleString(undefined, {
      minimumFractionDigits: digits === undefined ? 0 : digits,
      maximumFractionDigits: digits === undefined ? 0 : digits
    });
  }

  function money(value, currency) {
    if (value === null || value === undefined || value === '') return '-';
    return num(value, 4) + (currency ? ' ' + currency : '');
  }

  function pct(part, whole) {
    if (!whole) return 0;
    return (Number(part) / Number(whole)) * 100;
  }

  /** A percentage that never lies about a small nonzero value. */
  function pctText(value) {
    var n = Number(value);
    if (!isFinite(n)) return 'n/a';
    if (n > 0 && n < 0.1) return '<0.1%';
    var rounded = Math.round(n * 10) / 10;
    return (Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)) + '%';
  }

  function barWidth(share) {
    var w = Math.max(0, Math.min(100, Number(share) || 0));
    return w > 0 ? Math.max(1.2, w) : 0;
  }

  function pill(value) {
    var text = value === null || value === undefined || value === '' ? 'n/a' : String(value);
    return '<span class="pill ' + esc(slug(text)) + '">' + esc(text) + '</span>';
  }

  function dot(color) {
    return '<span class="dot" style="background:' + esc(color) + '"></span>';
  }

  function shortTime(iso) {
    if (!iso) return '-';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function shortHash(value) {
    if (!value) return '-';
    var s = String(value);
    return s.length > 14 ? s.slice(0, 8) + '…' + s.slice(-4) : s;
  }

  /**
   * The name of an agent.
   *
   * The lookup runs over the UNFILTERED agent list first. A permit or an
   * outcome row can name an agent that the class filter has hidden from
   * the agents table, and a row that showed a bare id because the agent
   * was filtered out would be wrong - the agent still exists.
   */
  function agentName(id) {
    var i;
    for (i = 0; i < state.agentsAll.length; i++) {
      if (state.agentsAll[i].id === id) return state.agentsAll[i].name || id;
    }
    for (i = 0; i < state.agents.length; i++) {
      if (state.agents[i].id === id) return state.agents[i].name || id;
    }
    return id || '-';
  }

  /**
   * The class query string for the list routes.
   *
   * A blank filter means NO filter, and NO filter means the parameter is
   * omitted entirely rather than sent as ?class= - an empty parameter is
   * not the same thing as an absent one at the API.
   */
  function classQuery() {
    if (!state.evidenceClass) return '';
    return '?class=' + encodeURIComponent(state.evidenceClass);
  }

  /**
   * The sentence that states which population is on screen.
   *
   * A filtered list must never be presented as if it were the whole
   * population, so every affected panel says which filter is in force.
   */
  function classFilterNote() {
    if (!state.evidenceClass) return 'No class filter - every class is shown.';
    return 'Showing ' + state.evidenceClass + ' evidence only.';
  }

  // --- API ------------------------------------------------------------------

  /**
   * A request that distinguishes the two failure kinds.
   *
   * `err.transport` is true ONLY when the fetch itself rejected, i.e. the
   * service is not answering at all. `err.status` is set when the service
   * answered with a non-2xx status - that is a refusal, not an outage.
   *
   * A 401/403 (or the NO_IDENTITY error code) is a third refusal kind:
   * the service is up and answering, but this tab is not authorised for
   * the request. It is still a REFUSAL, so the connection indicator stays
   * green; the message says the tab needs the service key.
   */
  function api(path, options) {
    options = options || {};
    var headers = { 'Content-Type': 'application/json', 'X-Agent-Id': 'mosaic-addon-attestor' };
    // The key is attached ONLY when one has been saved. A read without a
    // key is allowed by the service, so the panels work without one.
    if (state.key) headers.Authorization = 'Bearer ' + state.key;
    return fetch(CFG.apiBase + path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    }).then(function (response) {
      return response.text().then(function (text) {
        var payload = null;
        try { payload = text ? JSON.parse(text) : null; } catch (e) { payload = { error: text }; }
        if (!response.ok) {
          var err = new Error((payload && payload.error) || ('HTTP ' + response.status));
          err.status = response.status;
          err.code = payload && payload.code;
          err.transport = false;
          err.needsKey = response.status === 401 || response.status === 403 ||
            err.code === 'NO_IDENTITY';
          throw err;
        }
        return payload;
      });
    }).catch(function (err) {
      if (err && err.status) throw err;
      var failure = new Error(
        'Could not reach ' + CFG.apiBase + ' (' + (err && err.message ? err.message : 'network error') + ')'
      );
      failure.transport = true;
      failure.status = 0;
      throw failure;
    });
  }

  /**
   * A GET for panel data. A transport failure leaves whatever is already on
   * screen alone - a dead service must never look like empty data - and a
   * refusal is reported next to the panel that asked for it, so a panel is
   * never left blank without saying why.
   */
  function load(path, label, onData, noticeId) {
    return api(path).then(function (payload) {
      clearBanners();
      if (noticeId) clearNotice(noticeId);
      onData(payload);
      return payload;
    }).catch(function (err) {
      if (err.transport) {
        markOffline(err);
        if (noticeId) {
          showTransportNotice(noticeId, 'Service not running - ' +
            (err.message || 'the service did not answer') +
            '. The data below is the last known state.');
        }
      } else {
        markRefused(err, label);
        if (noticeId) {
          showNotice(noticeId, 'warn', refusalText(err, label));
        }
      }
      return null;
    });
  }

  /** The words a refusal gets, wherever it is shown. */
  function refusalText(err, label) {
    var head = (label ? label + ' refused' : 'refused') + ': ' + err.message +
      ' - HTTP ' + err.status + (err.code ? ' - ' + err.code : '');
    if (err.needsKey) {
      head += '. The service is online but this add-on tab is not authorised: ' +
        'Attestor requires the service key for this request. The connection is up.';
    }
    return head;
  }

  function showNotice(id, kind, text) {
    var el = $(id);
    if (!el) return;
    el.className = 'notice ' + kind;
    el.textContent = text;
    el.hidden = false;
    el.removeAttribute('data-transport');
  }

  function clearNotice(id) {
    var el = $(id);
    if (!el) return;
    el.textContent = '';
    el.hidden = true;
    el.removeAttribute('data-transport');
  }

  /*
   * A notice caused by the service being UNREACHABLE is marked as such.
   *
   * It has to be marked, because it cannot simply be cleared on the next
   * success of the panel that owns it: an unfocused webview has its timers
   * throttled to about once a minute, so the panel's own refresh does not
   * run for a while - and in the meantime the header says "service online"
   * while the panel still says "Service not running". Two parts of the
   * same screen disagreeing is worse than either message alone.
   */
  function showTransportNotice(id, text) {
    var el = $(id);
    if (!el) return;
    showNotice(id, 'bad', text);
    el.setAttribute('data-transport', '1');
  }

  /**
   * Clear every notice that was raised because the service was unreachable.
   * Called when the service answers again, so a panel cannot keep claiming
   * the service is down after it is up.
   */
  function clearTransportNotices() {
    var nodes = document.querySelectorAll('[data-transport="1"]');
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].textContent = '';
      nodes[i].hidden = true;
      nodes[i].removeAttribute('data-transport');
    }
  }

  // --- service state --------------------------------------------------------

  /**
   * The three states, kept apart.
   *
   * `offline` is the only one that may show the "service not running"
   * banner. `refused` keeps the connection indicator green because the
   * service answered; it shows the message and the status code instead.
   */
  function markOffline(err) {
    state.service.offline = true;
    state.service.reachable = false;
    state.service.refused = null;
    state.service.label = 'service not running';
    renderServiceState();
    $('banner-offline-text').textContent = err && err.message ? err.message : 'The service did not answer.';
    $('banner-offline').hidden = false;
    $('banner-refused').hidden = true;
    // The panel on screen is showing last-known data, so it has to say so
    // in its OWN notice - not only in the banner at the top of the page.
    //
    // A panel whose own refresh has not failed yet would otherwise keep
    // showing its last-known rows with no hint that they are stale, which
    // is the same disagreement the header-versus-panel bug was: one part
    // of the screen says the service is down, another says nothing.
    markActivePanelStale(err);
  }

  /**
   * Tell the panel the user is looking at that its data is stale.
   *
   * Only the ACTIVE panel is marked. The other panels are hidden, so a
   * notice in them would be read out of context when the user opens them,
   * and each of them will mark itself when its own fetch fails.
   */
  function markActivePanelStale(err) {
    var panel = document.querySelector('section.panel.active');
    if (!panel) return;
    var name = panel.getAttribute('data-panel');
    var noticeId = name ? name + '-notice' : null;
    if (!noticeId || !$(noticeId)) return;
    showTransportNotice(noticeId, 'Service not running - ' +
      (err && err.message ? err.message : 'the service did not answer') +
      '. The data below is the last known state.');
  }

  function markRefused(err, label) {
    state.service.offline = false;
    state.service.reachable = true;
    state.service.refused = { status: err.status, message: err.message, code: err.code, label: label, needsKey: !!err.needsKey };
    state.service.label = 'service refused' + (label ? ' (' + label + ')' : '');
    renderServiceState();
    $('banner-refused-text').textContent = refusalText(err, label);
    $('banner-refused').hidden = false;
    $('banner-offline').hidden = true;
  }

  function markReachable() {
    state.service.offline = false;
    state.service.reachable = true;
    state.service.refused = null;
    state.service.label = 'service online';
    renderServiceState();
    clearBanners();
    // The service answered, so no panel may keep claiming it is down.
    clearTransportNotices();
  }

  /** Clear both banners. Called on the next success. */
  function clearBanners() {
    $('banner-offline').hidden = true;
    $('banner-refused').hidden = true;
  }

  function renderServiceState() {
    var el = $('service-state');
    var label = $('service-label');
    var online = state.service.reachable && !state.service.offline;
    // The indicator is about the CONNECTION. A refusal still means the
    // service answered, so the indicator stays green.
    el.className = 'service ' + (online ? 'ok' : 'bad');
    if (state.service.offline) {
      label.textContent = 'service not running';
    } else if (state.service.refused) {
      label.textContent = 'service refused (' + state.service.refused.status + ')' +
        (state.service.refused.needsKey ? ' - needs service key' : '');
    } else if (online) {
      label.textContent = 'service online';
    } else {
      label.textContent = 'checking…';
    }
    $('foot-service').textContent = 'service: ' + label.textContent;
  }

  // --- header strip ---------------------------------------------------------

  /**
   * THE HEADER CHIPS.
   *
   * The totals come from /api/health, which is the authoritative count
   * (agents, permits, activePermits, outcomes, priceDeclarations, installs).
   * The loaded lists are capped - /api/outcomes returns at most 200 rows -
   * so a figure derived from a list is labelled 'loaded' and never presented
   * as the total.
   */
  function renderCounts() {
    var counts = state.health && state.health.counts ? state.health.counts : null;
    var permits = state.permits.length;
    var active = state.permits.filter(function (p) {
      return permitStatus(p) === 'active';
    }).length;
    var verified = 0;
    state.outcomes.forEach(function (o) {
      var v = state.verifications[o.id];
      if (v && v.valid) verified += 1;
    });
    var chainEntries = state.chain && state.chain.entries !== undefined ? state.chain.entries : null;

    var chips = [];
    // The health counts are the WHOLE population, so they are never
    // labelled as the loaded list. The chips that ARE derived from the
    // loaded lists carry the filter note when one is in force - a chip
    // labelled "permits (loaded)" would otherwise read as the whole
    // population when it is a filtered slice.
    var loadedNote = state.evidenceClass ? ' (' + state.evidenceClass + ' only)' : '';
    if (counts) {
      chips.push({ label: 'permits', value: counts.permits, color: PALETTE.info });
      chips.push({ label: 'active permits', value: counts.activePermits, color: PALETTE.info });
      chips.push({ label: 'outcomes', value: counts.outcomes, color: PALETTE.info });
      chips.push({ label: 'price declarations', value: counts.priceDeclarations, color: PALETTE.warn });
    } else {
      // No health payload yet - the loaded lists are all there is, and they
      // are labelled as such.
      chips.push({ label: 'permits (loaded)' + loadedNote, value: permits, color: PALETTE.info });
      chips.push({ label: 'outcomes (loaded)' + loadedNote, value: state.outcomes.length, color: PALETTE.info });
      chips.push({ label: 'price declarations (loaded)', value: state.declarations.length, color: PALETTE.warn });
    }
    // The service's own activePermits count is the stored status column, which
    // does not fall as a permit expires. The expiry-evaluated count is shown
    // beside it, labelled 'loaded', so the two are never confused.
    chips.push({ label: 'active now (loaded)' + loadedNote, value: active, color: PALETTE.ok });
    chips.push({ label: 'verified (loaded)' + loadedNote, value: verified, color: PALETTE.ok });
    if (chainEntries !== null) {
      chips.push({ label: 'chain entries', value: chainEntries, color: state.chain.ok ? PALETTE.ok : PALETTE.bad });
    }

    $('counts').innerHTML = chips.map(function (c) {
      return '<span class="count-chip" style="--tone:' + esc(c.color) + '">' +
        '<b>' + esc(num(c.value)) + '</b><span>' + esc(c.label) + '</span></span>';
    }).join('');
  }

  /** The colour key. One colour, one meaning, stated in one place. */
  function renderColourKey() {
    var rows = [
      [PALETTE.ok, 'green', 'good: permit active, authority granted, attestation valid, price matched, chain intact'],
      [PALETTE.info, 'blue', 'informational: recorded, declared, submitted'],
      [PALETTE.warn, 'amber', 'needs attention: pending, expiring, undercharged'],
      [PALETTE.bad, 'red', 'failed: revoked, expired, overcharged, invalid signature, chain broken'],
      [PALETTE.slate, 'slate', 'no data: unverified or unknown']
    ];
    $('colour-key').innerHTML = '<span class="key-title">Colour key</span>' + rows.map(function (r) {
      return '<span class="key-row"><span class="swatch" style="background:' + esc(r[0]) + '"></span>' +
        '<span class="key-name">' + esc(r[1]) + '</span><span class="key-what">' + esc(r[2]) + '</span></span>';
    }).join('') + '<span class="key-title key-title-second">Class key</span>' + classKeyRows().join('');
  }

  /**
   * The CLASS key.
   *
   * The class vocabulary is a SECOND, separate set of colours, and it is
   * stated in the same place as the state colours so nobody has to guess
   * what an indigo chip means. These hues deliberately do not overlap the
   * five state meanings.
   */
  function classKeyRows() {
    var meanings = {
      production: 'production evidence: declared by an operator as live',
      testing: 'testing evidence: declared by an operator as a test artefact',
      unclassified: 'unclassified: no class declared - absence, not production'
    };
    return CLASS_NAMES.map(function (name) {
      return '<span class="key-row"><span class="swatch" style="background:' + esc(CLASS_COLORS[name]) + '"></span>' +
        '<span class="key-name">' + esc(name) + '</span><span class="key-what">' + esc(meanings[name]) + '</span></span>';
    });
  }

  // --- chart primitives -----------------------------------------------------

  function donut(segments, centreValue, centreLabel) {
    var total = 0;
    segments.forEach(function (s) { total += Number(s.value) || 0; });
    if (total <= 0) return '<div class="empty">Nothing to chart yet.</div>';

    var cx = 70, cy = 70, r = 52, stroke = 19;
    var circumference = 2 * Math.PI * r;
    var offset = 0;
    var arcs = '';
    segments.forEach(function (s) {
      var value = Number(s.value) || 0;
      if (value <= 0) return;
      var length = (value / total) * circumference;
      var drawn = Math.min(length, Math.max(2, length - 2));
      if (drawn <= 0) return;
      arcs += '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="none" stroke="' + esc(s.color) +
        '" stroke-width="' + stroke + '" stroke-dasharray="' + drawn + ' ' + (circumference - drawn) +
        '" stroke-dashoffset="' + (-offset) + '" transform="rotate(-90 ' + cx + ' ' + cy + ')"></circle>';
      offset += length;
    });

    var svg = '<svg class="donut" viewBox="0 0 140 140" role="img" aria-label="' + esc(centreLabel) + '">' + arcs +
      '<text class="donut-main" x="70" y="67" text-anchor="middle">' + esc(centreValue) + '</text>' +
      '<text class="donut-sub" x="70" y="81" text-anchor="middle">' + esc(centreLabel) + '</text></svg>';

    return '<div class="donut-wrap">' + svg + legend(segments, total) + '</div>';
  }

  function legend(segments, total) {
    var sum = Number(total);
    if (!sum) {
      segments.forEach(function (s) { sum += Number(s.value) || 0; });
    }
    return '<div class="legend">' + segments.map(function (s) {
      var share = pct(s.value, sum);
      return '<div class="legend-item">' +
        '<span class="swatch" style="background:' + esc(s.color) + '"></span>' +
        '<span class="legend-label">' + esc(s.label) + '</span>' +
        '<span class="legend-val">' + esc(num(s.value)) + '</span>' +
        '<span class="legend-pct" style="color:' + esc(s.color) + '">' + esc(pctText(share)) + '</span>' +
        '</div>';
    }).join('') + '</div>';
  }

  /** Count rows into segments, with a FIXED colour per meaning. */
  function countSegments(rows, keyFn, colorFn) {
    var counts = {};
    var order = [];
    rows.forEach(function (row) {
      var value = keyFn(row);
      if (!(value in counts)) { counts[value] = 0; order.push(value); }
      counts[value] += 1;
    });
    return order.map(function (value) {
      return {
        label: value,
        value: counts[value],
        color: colorFn ? colorFn(value) : stateColor(value)
      };
    });
  }

  function kpi(label, value, sub, color) {
    return '<div class="kpi" style="--tone:' + esc(color) + '">' +
      '<div class="label">' + esc(label) + '</div>' +
      '<div class="value">' + esc(value) + '</div>' +
      '<div class="sub">' + esc(sub) + '</div></div>';
  }

  // --- permits --------------------------------------------------------------

  function renderPermits() {
    var permits = state.permits;
    var active = permits.filter(function (p) { return permitStatus(p) === 'active'; });
    var revoked = permits.filter(function (p) { return permitStatus(p) === 'revoked'; });
    var expired = permits.filter(function (p) { return permitStatus(p) === 'expired'; });
    var capped = permits.filter(function (p) { return Number(p.spendCap) > 0; });

    /*
     * NO CROSS-CURRENCY TOTAL.
     *
     * Spend caps can be in different currencies. Adding them together
     * publishes a unitless number that means nothing, and an unlimited permit
     * (cap 0) contributed nothing to it while still being a permit with no
     * ceiling. The caps are reported PER CURRENCY instead.
     */
    var capsByCurrency = {};
    capped.forEach(function (p) {
      var key = p.currency && String(p.currency).trim() ? String(p.currency) : 'currency not declared';
      if (!capsByCurrency[key]) capsByCurrency[key] = { count: 0, total: 0 };
      capsByCurrency[key].count += 1;
      capsByCurrency[key].total += Number(p.spendCap) || 0;
    });
    var capSummary = Object.keys(capsByCurrency).map(function (c) {
      return num(capsByCurrency[c].total, 2) + ' ' + c + ' (' + capsByCurrency[c].count + ')';
    }).join(', ');

    $('permits-kpis').innerHTML = [
      kpi('Permits', num(permits.length), 'loaded' + (state.evidenceClass
        ? ' (' + state.evidenceClass + ' only)' : '') + ' - the service holds ' +
        num(state.health && state.health.counts ? state.health.counts.permits : permits.length), PALETTE.info),
      kpi('Active', num(active.length), 'of ' + permits.length + ' loaded permits, expired excluded', PALETTE.ok),
      kpi('Revoked', num(revoked.length), 'of ' + permits.length + ' loaded permits', revoked.length ? PALETTE.bad : PALETTE.slate),
      kpi('Expired', num(expired.length), 'of ' + permits.length + ' loaded permits, expiry passed', expired.length ? PALETTE.bad : PALETTE.slate),
      kpi('Spend capped', num(capped.length), capped.length
        ? 'caps per currency: ' + capSummary
        : 'no permit carries a spend cap', PALETTE.warn)
    ].join('');

    $('permits-empty').hidden = permits.length > 0;
    // An empty table under a filter is not an empty population - the
    // empty state says which filter produced it.
    $('permits-empty').textContent = state.evidenceClass
      ? 'No ' + state.evidenceClass + ' permits. Other classes exist - the filter is showing one class only.'
      : 'No permits issued yet.';
    $('permit-rows').innerHTML = permits.map(function (p) {
      var scope = Array.isArray(p.scope) ? p.scope.join(', ') : (p.scope || '-');
      var cap = Number(p.spendCap) > 0 ? money(p.spendCap, p.currency) : 'unlimited';
      var status = permitStatus(p);
      return '<tr data-permit="' + esc(p.id) + '"' +
        (state.selectedPermit === p.id ? ' class="selected"' : '') + '>' +
        '<td>' + esc(agentName(p.agentId)) + '<span class="sub-id">' + esc(p.agentId || '') + '</span></td>' +
        '<td>' + esc(p.aimSlot) + '</td>' +
        '<td>' + esc(p.endpoint) + '</td>' +
        '<td>' + esc(scope) + '</td>' +
        '<td>' + esc(shortTime(p.expiryAt)) + '</td>' +
        '<td>' + esc(cap) + '</td>' +
        '<td>' + pill(status) + '</td>' +
        '<td>' + classBadge(p.evidenceClass) + '</td>' +
        '</tr>';
    }).join('');

    $('permits-denominator').textContent = classFilterNote() + ' ' + (permits.length
      ? 'Live permits loaded: ' + permits.length + ' issued, ' + active.length + ' active, ' +
        revoked.length + ' revoked, ' + expired.length + ' expired.'
      : 'Live permits held by agents.');

    // The select drives revoke and the authority check.
    var select = $('permit-select');
    var previous = state.selectedPermit;
    select.innerHTML = '<option value="">select a permit…</option>' + permits.map(function (p) {
      return '<option value="' + esc(p.id) + '">' + esc(p.id) + ' - ' + esc(agentName(p.agentId)) +
        ' ' + esc(p.endpoint) + ' (' + esc(permitStatus(p)) + ')</option>';
    }).join('');
    if (previous) select.value = previous;
    // If the selected permit is gone, the browser silently resets the select
    // to '' while state.selectedPermit keeps the stale id - and the revoke
    // and check handlers then act on a permit that is not there. So the
    // selection is read back from the SELECT, which is the thing the
    // operator can actually see.
    state.selectedPermit = select.value || null;

    renderPermitDetail();
    renderCounts();
  }

  function selectedPermitObject() {
    if (!state.selectedPermit) return null;
    for (var i = 0; i < state.permits.length; i++) {
      if (state.permits[i].id === state.selectedPermit) return state.permits[i];
    }
    return null;
  }

  function renderPermitDetail() {
    var p = selectedPermitObject();
    if (!p) {
      $('permit-detail').innerHTML = '<div class="empty">Select a permit to see its authority detail.</div>';
      $('permit-check-result').innerHTML = '';
      return;
    }
    var scope = Array.isArray(p.scope) ? p.scope.join(', ') : (p.scope || '-');
    var cap = Number(p.spendCap) > 0 ? money(p.spendCap, p.currency) : 'unlimited';
    var rows = [
      ['Permit id', esc(p.id)],
      ['Agent', esc(agentName(p.agentId) + ' (' + (p.agentId || '-') + ')')],
      ['AIM slot', esc(String(p.aimSlot))],
      ['Endpoint', esc(p.endpoint)],
      ['Scope', esc(scope)],
      ['Expires', esc(shortTime(p.expiryAt))],
      ['Spend cap', esc(cap)],
      ['Status', pill(permitStatus(p))],
      ['Permit hash', esc(shortHash(p.permitHash))],
      ['Issued', esc(shortTime(p.issuedAt))]
    ];
    if (p.revokedAt) rows.push(['Revoked', esc(shortTime(p.revokedAt))]);
    // The value column is HTML, so every plain-text value above is escaped
    // where it is built. Only pill() puts markup in a value, and pill()
    // escapes what it is given.
    $('permit-detail').innerHTML = rows.map(function (r) {
      return '<div class="row"><span class="k">' + esc(r[0]) + '</span><span class="v">' + r[1] + '</span></div>';
    }).join('');
  }

  // --- deployment role and the prover seam ---------------------------------

  /**
   * WHICH SIDE IS THIS INSTANCE ON?
   *
   * The role is the witness's own declaration, and it is signed into every
   * receipt. This panel shows it plainly, caveat included - an operator who
   * reads "node" here must not assume a third party confirmed it.
   */
  function loadDeployment() {
    var token = ++deploymentToken;
    var received = false;
    return load('/api/deployment', 'deployment', function (payload) {
      received = true;
      // A response older than the last COMMITTED outcome is DISCARDED.
      // Without this, a slow earlier request can overwrite a newer answer -
      // and this panel exists precisely to stop an operator believing the
      // wrong side is producing receipts. A failure commits too, so a stale
      // success cannot resurrect a panel the operator was told was unreadable.
      if (token < deploymentApplied) return;
      deploymentApplied = token;
      state.deployment = payload || null;
      state.deploymentFailed = false;
      state.loaded.deployment = true;
      renderDeployment();
    }, 'deployment-notice').then(function () {
      // The callback above runs only on success, so this is the honest test
      // for "the service could not be read" - as opposed to "the service
      // reported no role", which is a different thing entirely.
      if (token < deploymentApplied) return null;
      if (!received) {
        deploymentApplied = token;
        state.deploymentFailed = true;
        state.loaded.deployment = true;
      }
      // The prover status is a second, independent call. It is allowed to
      // fail on its own without blanking the role, which is the more
      // important half of this panel.
      return api('/api/prover').then(function (p) {
        if (token < deploymentApplied) return null;
        state.prover = p || null;
        state.proverFailed = false;
        renderDeployment();
        return null;
      }).catch(function () {
        if (token < deploymentApplied) return null;
        state.prover = null;
        state.proverFailed = true;
        renderDeployment();
        return null;
      });
    });
  }

  function renderDeployment() {
    var d = state.deployment;
    var p = state.prover;

    if (!d) {
      $('deployment-kpis').innerHTML = '';
      if (state.deploymentFailed) {
        $('deployment-detail').innerHTML =
          '<div class="empty">The service could not be read - the deployment role is unknown because the request was refused or the service did not answer. The panel below shows the last known state, if any.</div>';
      } else {
        $('deployment-detail').innerHTML =
          '<div class="empty">The service has not reported a deployment role.</div>';
      }
      $('deployment-prover').innerHTML = state.proverFailed
        ? '<div class="empty">The proof scheme could not be read - the request was refused or the service did not answer.</div>'
        : '<div class="empty">No proof scheme reported.</div>';
      return;
    }

    var isNode = d.mode === 'node';
    var node = d.node || {};
    /*
     * THE LICENCE ANSWER IS THREE-WAY.
     *
     * licenceMatches is true (the answering node IS the declared node),
     * false (it is a different node), or null (there was NOTHING to
     * compare - the node publishes no licence, or none is declared). null
     * used to be rendered as a green "the declared node answered /info",
     * which asserted an identity that was never established.
     */
    var licence = d.licenceMatches;
    var licenceUnknown = licence === null || licence === undefined;
    var nodeTone;
    var nodeValue;
    var nodeSub;
    if (licence === false) {
      nodeValue = 'MISMATCH';
      nodeSub = 'the node that answered reports a different licence';
      nodeTone = PALETTE.bad;
    } else if (licenceUnknown) {
      nodeValue = node.reachable ? 'ANSWERED' : (node.configured ? 'DOWN' : 'UNDECLARED');
      nodeSub = node.reachable
        ? 'a node answered /info; it does not publish a licence, so its identity is unverified'
        : (node.configured ? 'the declared node did not answer' : 'no node URL is declared');
      nodeTone = node.reachable ? PALETTE.slate : (node.configured ? PALETTE.bad : PALETTE.slate);
    } else {
      nodeValue = node.reachable ? 'LIVE' : (node.configured ? 'DOWN' : 'UNDECLARED');
      nodeSub = node.reachable
        ? 'the declared node answered /info and reports the declared licence'
        : (node.configured ? 'the declared node did not answer' : 'no node URL is declared');
      nodeTone = node.reachable ? PALETTE.ok : (node.configured ? PALETTE.bad : PALETTE.slate);
    }
    $('deployment-kpis').innerHTML = [
      kpi('Role', String(d.mode || 'buyer').toUpperCase(),
        isNode ? 'this instance is the operator\'s own witness' : 'this instance observes a node it calls',
        isNode ? PALETTE.warn : PALETTE.info),
      kpi('Declared', d.declared ? 'yes' : 'default',
        d.declared ? 'an operator declared this role' : 'no operator has declared it yet',
        d.declared ? PALETTE.ok : PALETTE.slate),
      isNode
        ? kpi('Node', nodeValue, nodeSub, nodeTone)
        : kpi('Proof scheme', p ? (p.zk ? 'ZK' : 'redaction') : 'unknown',
          p ? (p.zk ? 'zero-knowledge' : 'NOT zero-knowledge') : 'no scheme reported',
          p && p.zk ? PALETTE.ok : PALETTE.warn)
    ].join('');

    var rows = [
      ['Role', pill(d.mode || 'buyer')],
      // The API ships the authoritative wording for what the role MEANS, so
      // it is rendered verbatim instead of being re-derived here.
      ['Meaning', esc(d.meaning || 'not reported')],
      ['Declared', d.declared ? esc('yes, at ' + shortTime(d.declaredAt)) : 'no - defaulting to buyer'],
      ['Node licence', esc(d.nodeLicence || '-')],
      ['Node URL', esc(d.nodeUrl || '-')]
    ];
    if (isNode) {
      var latency = (node.latencyMs === null || node.latencyMs === undefined)
        ? 'unknown time' : (node.latencyMs + ' ms');
      rows.push(['Node status', esc(licence === false
        ? 'MISMATCH - the node that answered is not the declared node'
        : (licenceUnknown
          ? 'answered /info, but it publishes no licence, so its identity is unverified (latency ' + latency + ')'
          : (node.reachable
            ? 'live - answered /info in ' + latency
            : (node.configured ? 'not responding' : 'no node URL declared'))))]);
      if (node.info && node.info.licence) {
        rows.push(['Node reports', esc('licence ' + node.info.licence
          + (licence === false ? ' - NOT the licence this instance declares' : ''))]);
      }
      // The API's own readiness verdict, not one derived here.
      rows.push(['Ready', d.ready === true
        ? 'yes - the service reports this instance is ready'
        : (d.ready === false
          ? 'no - the service reports this instance is not ready'
          : 'not reported for this role')]);
    }
    var detail = rows.map(function (r) {
      return '<div class="row"><span class="k">' + esc(r[0]) + '</span><span class="v">' + r[1] + '</span></div>';
    }).join('');
    if (state.deploymentFailed) {
      // The role on screen is the LAST KNOWN one, not a fresh reading. The
      // panel says so rather than letting stale data look current.
      detail += '<p class="hint">The service could not be read on the last attempt (unreachable or refused). ' +
        'What is shown above is the last known state, not a fresh reading.</p>';
    }
    if (d.caveat) detail += '<p class="hint">' + esc(d.caveat) + '</p>';
    if (isNode && (d.readiness || []).length) {
      detail += '<p class="hint"><strong>Readiness</strong><br />' +
        d.readiness.map(function (r) { return esc(r); }).join('<br />') + '</p>';
    }
    $('deployment-detail').innerHTML = detail;

    if (p) {
      var proverRows = [
        ['Active scheme', p.active || '-'],
        ['Zero-knowledge', p.zk ? 'yes' : 'no - issuer-side redaction'],
        ['Disclosable fields', (p.disclosableFields || []).length + ' fields']
      ];
      var html = proverRows.map(function (r) {
        return '<div class="row"><span class="k">' + esc(r[0]) + '</span><span class="v">' +
          esc(String(r[1])) + '</span></div>';
      }).join('');
      var schemes = (p.provers || []).map(function (s) {
        return '<div class="hint"><strong>' + esc(s.scheme) + '</strong> - ' + esc(s.label || '') +
          (s.doesNotGuarantee && s.doesNotGuarantee.length
            ? '<br />Does not guarantee: ' + esc(s.doesNotGuarantee.join(' '))
            : '') + '</div>';
      }).join('');
      $('deployment-prover').innerHTML = html + schemes;
    } else {
      $('deployment-prover').innerHTML = state.proverFailed
        ? '<div class="empty">The proof scheme could not be read - the request was refused or the service did not answer.</div>'
        : '<div class="empty">No proof scheme reported.</div>';
    }
  }

  /**
   * Declare the role. This mutates state, so it needs the service key and
   * it records an audit entry - it is not a local display toggle.
   */
  function declareDeployment() {
    var mode = $('deployment-mode').value;
    var licence = ($('deployment-licence').value || '').trim();
    var url = ($('deployment-url').value || '').trim();
    var status = $('deployment-set-status');
    var body = { mode: mode };
    if (licence) body.nodeLicence = licence;
    if (url) body.nodeUrl = url;
    status.textContent = 'declaring…';
    status.className = 'action-status';
    return api('/api/deployment', { method: 'POST', body: body }).then(function (d) {
      // The node's live status is reported straight away, because "is my node
      // up?" is the first question an operator has after declaring it - and
      // because a node that is down is still a CORRECT configuration, which
      // the wording has to make clear.
      var n = d.node || {};
      var extra = '';
      if (d.mode === 'node') {
        extra = n.reachable
          ? ' - node LIVE'
          : (n.configured ? ' - node NOT RESPONDING (configuration is still correct; it will work once the node is up)' : ' - no node URL declared');
      }
      status.textContent = 'declared: ' + (d.mode || mode) + extra;
      status.className = 'action-status ok';
      loadDeployment();
    }).catch(function (err) {
      status.textContent = 'refused: ' + (err.message || 'the service refused') +
        (err.code ? ' (' + err.code + ')' : '');
      status.className = 'action-status bad';
      if (err.needsKey) {
        showNotice('deployment-notice', 'warn',
          'The service is online but this tab is not authorised for this request. ' +
          'Use "Connect API key" to attach the service key.');
      }
    });
  }

  /**
   * A selective disclosure. The output is shown raw because the point is to
   * see exactly which fields were released and which were withheld.
   */
  function runDisclosure() {
    var outcomeId = ($('disclose-outcome').value || '').trim();
    var raw = ($('disclose-fields').value || '').trim();
    var status = $('disclose-status');
    var output = $('disclose-output');
    if (!outcomeId) {
      status.textContent = 'an outcome id is required';
      status.className = 'action-status bad';
      output.textContent = '';
      return Promise.resolve();
    }
    var body = { outcomeId: outcomeId };
    if (raw) {
      body.fields = raw.split(',').map(function (f) { return f.trim(); }).filter(Boolean);
    }
    status.textContent = 'disclosing…';
    status.className = 'action-status';
    return api('/api/disclose', { method: 'POST', body: body }).then(function (payload) {
      status.textContent = 'disclosed';
      status.className = 'action-status ok';
      output.textContent = JSON.stringify(payload, null, 2);
    }).catch(function (err) {
      status.textContent = 'refused: ' + (err.message || 'the service refused') +
        (err.code ? ' (' + err.code + ')' : '');
      status.className = 'action-status bad';
      output.textContent = '';
      if (err.needsKey) {
        showNotice('deployment-notice', 'warn',
          'The service is online but this tab is not authorised for this request. ' +
          'Use "Connect API key" to attach the service key.');
      }
    });
  }

  function loadPermits() {
    return load('/api/permits' + classQuery(), 'permits', function (payload) {
      state.permits = (payload && payload.permits) || [];
      state.loaded.permits = true;
      renderPermits();
    }, 'permits-notice');
  }

  /**
   * The agents list is fetched TWICE.
   *
   * Once UNFILTERED, into state.agentsAll: that copy populates the
   * permit-issue dropdown and resolves the agent names in the permit and
   * outcome rows. Filtering the dropdown would make it impossible to
   * issue a permit to an agent that the current filter hides - and
   * hiding an agent's name in a row that names it would be wrong.
   *
   * Once WITH the class filter, into state.agents: that copy is what the
   * agents TABLE shows.
   */
  function loadAgents() {
    // The agents list is read TWICE, always: once unfiltered into
    // state.agentsAll, and once with the class filter into
    // state.agents. With no filter in force the two requests are the
    // same URL, but they are still made separately so the two copies are
    // always filled from their own read.
    var all = load('/api/agents', 'agents', function (payload) {
      state.agentsAll = (payload && payload.agents) || [];
      state.loaded.agents = true;
      renderAgentOptions();
      renderAgents();
    }, 'agents-notice');
    var filtered = load('/api/agents' + classQuery(), 'agents', function (payload) {
      state.agents = (payload && payload.agents) || [];
      state.loaded.agents = true;
      renderAgents();
    }, 'agents-notice');
    return Promise.all([all, filtered]);
  }

  /**
   * The permit-issue dropdown offers EVERY registered agent.
   *
   * It is populated from the UNFILTERED list on purpose: a permit can
   * only be issued to an agent that exists, and the class filter is a
   * VIEW filter, not a restriction on what may be authorised.
   */
  function renderAgentOptions() {
    var select = $('permit-agent');
    if (!select) return;
    var previous = select.value;
    // The unfiltered list is the source. If that read failed, the
    // filtered list is the best copy on hand - an empty dropdown would
    // say "no agents registered" when agents do exist.
    var options = state.agentsAll.length ? state.agentsAll : state.agents;
    select.innerHTML = options.length
      ? options.map(function (a) {
        return '<option value="' + esc(a.id) + '">' + esc(a.name || a.id) + ' (' + esc(a.kind || 'agent') + ')</option>';
      }).join('')
      : '<option value="">no agents registered</option>';
    if (previous) select.value = previous;
  }

  function renderAgents() {
    var rows = $('agents-rows');
    if (!rows) return;
    var active = state.agents.filter(function (a) { return a.status === 'active'; });
    var signing = state.agents.filter(function (a) { return !!a.publicKey; });

    $('agents-kpis').innerHTML = [
      kpi('Registered (shown)', num(state.agents.length), state.evidenceClass
        ? 'agents matching the ' + state.evidenceClass + ' class filter, of ' + state.agentsAll.length + ' registered'
        : 'agents that can hold permits', PALETTE.info),
      kpi('Active', num(active.length), 'of ' + state.agents.length + ' registered agents', PALETTE.ok),
      // Attestor signs every receipt with its OWN service identity key. An
      // agent's public key is recorded metadata; it is never used to sign
      // or to verify anything, so the old label ("Signing their own work")
      // asserted a capability that does not exist.
      kpi('Registered with a public key', num(signing.length), signing.length
        ? 'recorded only - Attestor signs with the service identity'
        : 'none supply a public key', signing.length ? PALETTE.warn : PALETTE.slate)
    ].join('');

    rows.innerHTML = state.agents.map(function (a) {
      var suspended = a.status === 'suspended';
      // The button carries the agent id as a data attribute, so the click
      // handler never has to parse the row back out of the DOM - and the id
      // is escaped, so an agent name can never become markup.
      return '<tr>' +
        '<td class="mono">' + esc(a.id) + '</td>' +
        '<td>' + esc(a.name || '') + '</td>' +
        '<td>' + esc(a.kind || '') + '</td>' +
        '<td>' + esc(a.status || '') + '</td>' +
        '<td class="mono">' + (a.publicKey ? esc(String(a.publicKey).slice(0, 16)) + '…' : '—') + '</td>' +
        '<td>' + classBadge(a.evidenceClass) + '</td>' +
        '<td><button class="ghost" data-agent-status="' + esc(a.id) + '" data-status="' +
          (suspended ? 'active' : 'suspended') + '">' +
          (suspended ? 'Restore' : 'Retire') + '</button></td>' +
        '</tr>';
    }).join('');
    var empty = $('agents-empty');
    if (empty) {
      empty.hidden = state.agents.length > 0;
      empty.textContent = state.evidenceClass
        ? 'No ' + state.evidenceClass + ' agents. Other classes exist - the filter is showing one class only.'
        : 'No agents registered yet.';
    }

    // The denominator states WHICH population is on screen. A filtered
    // table that does not say so reads as the whole population.
    var denom = $('agents-denominator');
    if (denom) {
      denom.textContent = classFilterNote() + ' ' + state.agents.length +
        (state.evidenceClass
          ? ' agents shown, of ' + state.agentsAll.length + ' registered.'
          : ' agents registered.');
    }
  }

  /**
   * Retire or restore an agent.
   *
   * An agent that holds evidence can never be DELETED - the evidence is
   * never deleted - so suspension is how it is put down. The action is
   * explicit and it is audited.
   */
  function setAgentStatus(agentId, status) {
    if (!agentId) return;
    var statusEl = $('agent-register-status');
    if (statusEl) {
      statusEl.textContent = status === 'suspended' ? 'retiring…' : 'restoring…';
      statusEl.className = 'action-status';
    }
    api('/api/agents/' + encodeURIComponent(agentId) + '/status', {
      method: 'POST',
      body: { status: status }
    }).then(function (res) {
      if (statusEl) {
        statusEl.textContent = res && res.effect ? res.effect : 'updated';
        statusEl.className = 'action-status good';
      }
      loadAgents();
    }).catch(function (err) {
      if (statusEl) {
        statusEl.textContent = err && err.message ? err.message : 'Could not change the agent status.';
        statusEl.className = 'action-status bad';
      }
      showNotice('agents-notice', 'warn',
        'Could not change the agent status: ' + (err && err.message ? err.message : 'the service refused') + '.');
    });
  }

  function registerAgent() {
    var name = $('agent-name').value.trim();
    var kind = $('agent-kind').value;
    var pubkey = $('agent-pubkey').value.trim();

    var status = $('agent-register-status');
    status.className = 'action-status';
    if (!name) { status.textContent = 'A name is required.'; status.className = 'action-status bad'; return; }

    status.textContent = 'registering…';
    api('/api/agents', {
      method: 'POST',
      body: {
        name: name,
        kind: kind,
        ...(pubkey ? { publicKey: pubkey } : {})
      }
    }).then(function (agent) {
      status.textContent = 'registered ' + (agent.id || '');
      status.className = 'action-status good';
      $('agent-name').value = '';
      $('agent-pubkey').value = '';
      // The permit form's agent dropdown is populated from the same list,
      // so refresh it too - otherwise the new agent is not selectable.
      loadAgents();
      loadPermits();
    }).catch(function (err) {
      status.textContent = err && err.message ? err.message : 'Could not register the agent.';
      status.className = 'action-status bad';
    });
  }

  function issuePermit() {
    var agentId = $('permit-agent').value;
    var slot = parseInt($('permit-slot').value, 10);
    var endpoint = $('permit-endpoint').value.trim();
    var expiryRaw = $('permit-expiry').value;
    var unlimitedEl = $('permit-cap-unlimited');
    var unlimited = !!(unlimitedEl && unlimitedEl.checked);
    var capRaw = ($('permit-cap').value || '').trim();
    var currency = $('permit-currency').value.trim() || 'USDC';
    var note = $('permit-note').value.trim();

    var scope = [];
    if ($('scope-read').checked) scope.push('read');
    if ($('scope-write').checked) scope.push('write');
    $('permit-scope-extra').value.split(',').forEach(function (part) {
      var s = part.trim();
      if (s && scope.indexOf(s) === -1) scope.push(s);
    });

    var status = $('permit-issue-status');
    status.className = 'action-status';
    if (!agentId) { status.textContent = 'Choose an agent first.'; status.className = 'action-status bad'; return; }
    if (!endpoint) { status.textContent = 'An endpoint is required.'; status.className = 'action-status bad'; return; }
    if (!expiryRaw) { status.textContent = 'An expiry is required.'; status.className = 'action-status bad'; return; }
    if (!scope.length) { status.textContent = 'Pick at least one scope.'; status.className = 'action-status bad'; return; }
    if (isNaN(slot)) { status.textContent = 'The AIM slot must be a number.'; status.className = 'action-status bad'; return; }

    /*
     * A BLANK CAP IS NOT ZERO.
     *
     * A spend cap of 0 means UNLIMITED, so a field left blank must never be
     * sent as 0 - that would hand the agent an unbounded permit without the
     * operator ever asking for one. An empty cap is a validation error
     * unless the operator has explicitly ticked "unlimited".
     */
    var cap = 0;
    if (unlimited) {
      cap = 0;
    } else {
      if (capRaw === '') {
        status.textContent = 'Choose a cap, or tick unlimited.';
        status.className = 'action-status bad';
        return;
      }
      var capNumber = Number(capRaw);
      if (!isFinite(capNumber) || capNumber < 0) {
        status.textContent = 'The spend cap must be zero or more.';
        status.className = 'action-status bad';
        return;
      }
      if (capNumber === 0) {
        status.textContent = 'A spend cap of 0 means unlimited - tick unlimited to confirm.';
        status.className = 'action-status bad';
        return;
      }
      cap = capNumber;
    }

    var expiryAt;
    try {
      expiryAt = new Date(expiryRaw).toISOString();
    } catch (e) {
      status.textContent = 'That expiry could not be read.'; status.className = 'action-status bad'; return;
    }

    status.textContent = 'issuing…';
    api('/api/permits', {
      method: 'POST',
      body: {
        agentId: agentId,
        aimSlot: slot,
        endpoint: endpoint,
        scope: scope,
        expiryAt: expiryAt,
        spendCap: isFinite(cap) ? cap : 0,
        currency: currency,
        note: note
      }
    }).then(function (permit) {
      status.textContent = 'issued ' + permit.id;
      status.className = 'action-status ok';
      clearBanners();
      clearNotice('permits-notice');
      loadPermits();
    }).catch(function (err) {
      if (err.transport) {
        status.textContent = err.message;
        status.className = 'action-status bad';
        markOffline(err);
      } else {
        status.textContent = refusalText(err, 'issue permit');
        status.className = 'action-status bad';
        markRefused(err, 'issue permit');
      }
    });
  }

  function revokePermit() {
    // The action reads ONLY the recorded selection. The select's value is
    // re-read on every render and the browser silently blanks it when the
    // selected permit disappears, so it is not a safe source of truth here.
    var id = state.selectedPermit;
    var status = $('permit-revoke-status');
    status.className = 'action-status';
    if (!id) { status.textContent = 'Select a permit first.'; status.className = 'action-status bad'; return; }

    status.textContent = 'revoking…';
    api('/api/permits/' + encodeURIComponent(id) + '/revoke', { method: 'POST' }).then(function (permit) {
      status.textContent = 'revoked ' + permit.id;
      status.className = 'action-status ok';
      clearBanners();
      clearNotice('permits-notice');
      loadPermits();
    }).catch(function (err) {
      if (err.transport) {
        status.textContent = err.message;
        status.className = 'action-status bad';
        markOffline(err);
      } else {
        status.textContent = refusalText(err, 'revoke permit');
        status.className = 'action-status bad';
        markRefused(err, 'revoke permit');
      }
    });
  }

  /**
   * The authority check: permitted, reason, spent and remaining.
   *
   * The probe's BASIS is stated on screen, because the answer is only as
   * meaningful as the question that was asked: a GET, amount 0, against the
   * permit's own slot and endpoint. Without the slot and endpoint the
   * server cannot test the permit's binding to them, so they are sent.
   */
  function checkPermit() {
    var id = state.selectedPermit;
    var box = $('permit-check-result');
    if (!id) { box.innerHTML = '<div class="empty">Select a permit first.</div>'; return; }
    var permit = selectedPermitObject();
    var slot = permit && permit.aimSlot !== undefined && permit.aimSlot !== null ? permit.aimSlot : '';
    var endpoint = permit && permit.endpoint ? permit.endpoint : '';
    var currency = permit && permit.currency ? permit.currency : null;
    var basis = 'as a GET, amount 0' +
      (slot === '' ? '' : ', against slot ' + slot) +
      (endpoint ? ' / endpoint ' + endpoint : '');
    box.innerHTML = '<div class="empty">checking…</div>';
    var query = '?amount=0&method=GET' +
      (slot === '' ? '' : '&aimSlot=' + encodeURIComponent(slot)) +
      (endpoint ? '&endpoint=' + encodeURIComponent(endpoint) : '');
    api('/api/permits/' + encodeURIComponent(id) + '/check' + query).then(function (result) {
      clearBanners();
      var color = result.permitted ? PALETTE.ok : PALETTE.bad;
      // An unlimited permit has no remaining headroom to report, and null
      // does not mean "nothing left" - it means there is no ceiling.
      var remaining = result.remaining === null || result.remaining === undefined
        ? 'unlimited (no cap)'
        : money(result.remaining, currency);
      box.innerHTML = '<div class="check-result" style="--tone:' + esc(color) + '">' +
        '<div class="check-head">' + dot(color) + '<b>' + (result.permitted ? 'Authority granted' : 'Authority refused') + '</b>' +
        '<span class="pill ' + esc(slug(result.reason)) + '">' + esc(result.reason) + '</span></div>' +
        '<div class="row"><span class="k">Probe basis</span><span class="v">' + esc(basis) + '</span></div>' +
        '<div class="row"><span class="k">Spent</span><span class="v">' + esc(money(result.spent, currency)) + '</span></div>' +
        '<div class="row"><span class="k">Remaining</span><span class="v">' + esc(remaining) + '</span></div>' +
        '</div>';
    }).catch(function (err) {
      if (err.transport) {
        markOffline(err);
        box.innerHTML = '<div class="empty">Service not running - the authority check could not be made.</div>';
      } else {
        markRefused(err, 'permit check');
        box.innerHTML = '<div class="empty">Refused: ' + esc(err.message) + ' - HTTP ' + err.status + '</div>';
      }
    });
  }

  // --- outcomes -------------------------------------------------------------

  function renderOutcomes() {
    var outcomes = state.outcomes;
    var verified = 0;
    var invalid = 0;
    var unchecked = 0;
    outcomes.forEach(function (o) {
      var v = state.verifications[o.id];
      if (!v) { unchecked += 1; return; }
      if (v.valid) verified += 1; else invalid += 1;
    });

    /*
     * THE PRICE AGGREGATE FOLLOWS THE API'S OWN VERDICT.
     *
     * The status comes from the API's per-outcome `priceStatus` when the
     * service publishes it (it owns the tolerance semantics); the local
     * derivation is only the fallback. Overcharge and undercharge are counted
     * SEPARATELY, because the add-on's own colour vocabulary says amber is
     * undercharged and red is overcharged - one red "mismatch" KPI painted a
     * set of UNDERCHARGED outcomes red and contradicted the chart slices.
     */
    var overcharged = 0;
    var undercharged = 0;
    outcomes.forEach(function (o) {
      var s = priceStatus(o);
      if (s === 'overcharge') overcharged += 1;
      else if (s === 'undercharge') undercharged += 1;
    });

    $('outcomes-kpis').innerHTML = [
      kpi('Outcomes', num(outcomes.length), 'loaded' + (state.evidenceClass
        ? ' (' + state.evidenceClass + ' only)' : '') + ' - the service holds ' +
        num(state.health && state.health.counts ? state.health.counts.outcomes : outcomes.length), PALETTE.info),
      kpi('Verified', num(verified), 'of ' + outcomes.length + ' loaded outcomes checked against their signature', PALETTE.ok),
      kpi('Overcharged', num(overcharged), 'of ' + outcomes.length + ' loaded outcomes priced above the declaration', overcharged ? PALETTE.bad : PALETTE.slate),
      kpi('Undercharged', num(undercharged), 'of ' + outcomes.length + ' loaded outcomes priced below the declaration', undercharged ? PALETTE.warn : PALETTE.slate),
      kpi('Unchecked', num(unchecked), 'of ' + outcomes.length + ' loaded outcomes not yet verified', unchecked ? PALETTE.warn : PALETTE.slate)
    ].join('');

    $('outcomes-empty').hidden = outcomes.length > 0;
    $('outcomes-empty').textContent = state.evidenceClass
      ? 'No ' + state.evidenceClass + ' outcomes. Other classes exist - the filter is showing one class only.'
      : 'No outcomes attested yet.';
    $('outcome-rows').innerHTML = outcomes.map(function (o) {
      var status = priceStatus(o);
      var v = state.verifications[o.id];
      var attestation = v
        ? pill(v.valid ? 'valid' : v.reason)
        : '<span class="pill pending">unchecked</span>';
      var signer = v && v.signer ? '<span class="sub-id">' + esc(shortHash(v.signer)) + '</span>' : '';
      // The witness is the SIDE that produced the receipt: a buyer observed
      // what the node returned, a node attested what it executed. Without
      // this column the two look identical.
      var witnessMode = o.witness && o.witness.mode ? String(o.witness.mode) : 'unknown';
      var witness = pill(witnessMode);
      if (o.paymentRequired) {
        witness += '<span class="sub-id">price quoted - nothing paid</span>';
      }
      return '<tr>' +
        '<td>' + esc(agentName(o.agentId)) + '<span class="sub-id">' + esc(o.agentId || '') + '</span></td>' +
        '<td>' + esc(o.endpoint) + '<span class="sub-id">slot ' + esc(o.aimSlot) + '</span></td>' +
        '<td>' + esc(money(o.priceDeclared, o.currency)) + '</td>' +
        '<td>' + esc(money(o.priceCharged, o.currency)) + '</td>' +
        '<td>' + pill(status) + '</td>' +
        '<td>' + witness + '</td>' +
        '<td>' + attestation + signer + '</td>' +
        '<td>' + esc(shortTime(o.createdAt)) + '</td>' +
        '<td>' + classBadge(o.evidenceClass) + '</td>' +
        '</tr>';
    }).join('');

    // The denominator states WHICH population is on screen.
    var odenom = $('outcomes-denominator');
    if (odenom) {
      odenom.textContent = classFilterNote() + ' ' + outcomes.length +
        ' outcomes loaded, each with the class it was read under.';
    }

    // Price status mix - each slice is its share of ALL LOADED outcomes.
    var priceSegments = countSegments(outcomes, function (o) { return priceStatus(o); });
    $('outcomes-mix').innerHTML = donut(priceSegments, num(outcomes.length), 'outcomes');
    $('outcomes-mix-denominator').textContent = 'Each slice is that price status’s share of the ' +
      outcomes.length + ' loaded outcomes. ' + classFilterNote() +
      ' The list is capped at ' + OUTCOME_LIST_LIMIT +
      ' rows by the service, so it is a slice of the total, not the total.';

    // Attestation mix - verified / invalid / unchecked.
    var attestationSegments = [
      { label: 'valid', value: verified, color: PALETTE.ok },
      { label: 'invalid', value: invalid, color: PALETTE.bad },
      { label: 'unchecked', value: unchecked, color: PALETTE.slate }
    ];
    $('attestation-mix').innerHTML = donut(attestationSegments, num(outcomes.length), 'outcomes');
    $('attestation-denominator').textContent = 'Each slice is that attestation result’s share of the ' +
      outcomes.length + ' loaded outcomes (of which ' + unchecked + ' are not yet checked). ' +
      classFilterNote() + ' The list is capped at ' + OUTCOME_LIST_LIMIT + ' rows by the service.';

    renderCounts();
  }

  function loadOutcomes() {
    return load('/api/outcomes' + classQuery(), 'outcomes', function (payload) {
      state.outcomes = (payload && payload.outcomes) || [];
      state.loaded.outcomes = true;
      // The verification results belong to the PREVIOUS set of outcomes.
      // Keeping them would leave stale ids behind and report outcomes that
      // are no longer on screen as verified.
      state.verifications = {};
      renderOutcomes();
      verifyOutcomes();
    }, 'outcomes-notice');
  }

  /**
   * Verify each outcome against its own attestation.
   *
   * The verification is a real signature check per outcome, so the counts
   * on screen are measurements. A transport failure here leaves the table
   * and the counts exactly as they were.
   *
   * EVERY loaded outcome is verified, not just the first hundred: the list
   * is capped at 200 rows by the service, so verifying only the first 100
   * left outcomes 101-200 permanently unverifyable while the KPI called them
   * "not yet verified".
   */
  function verifyOutcomes() {
    var outcomes = state.outcomes.slice(0, OUTCOME_LIST_LIMIT);
    if (!outcomes.length) return;
    var pending = outcomes.length;
    // The table is re-rendered ONCE, when the last verification lands. It
    // used to be re-rendered per outcome, which with 200 outcomes meant 200
    // full table rebuilds.
    function settle() {
      pending -= 1;
      if (pending <= 0) renderOutcomes();
    }
    outcomes.forEach(function (o) {
      api('/api/outcomes/' + encodeURIComponent(o.id) + '/verify').then(function (result) {
        state.verifications[o.id] = result;
        settle();
      }).catch(function (err) {
        if (err.transport) {
          markOffline(err);
        } else {
          // A refusal is not a verification result. The outcome stays
          // UNCHECKED rather than being recorded as invalid, because
          // "we were not allowed to check" and "the signature is bad" are
          // different facts and only one of them is a failure.
          markRefused(err, 'outcome verification');
        }
        settle();
      });
    });
  }

  // --- prices ---------------------------------------------------------------

  function renderPrices() {
    var declarations = state.declarations;
    var currencies = {};
    var undeclaredCurrency = 0;
    declarations.forEach(function (d) {
      var key = d.currency && String(d.currency).trim() ? String(d.currency) : null;
      if (key === null) {
        // A declaration with NO currency is not a currency literally called
        // 'n/a'. It is counted separately, so the Currencies KPI never
        // reports a currency that nobody declared.
        undeclaredCurrency += 1;
        return;
      }
      currencies[key] = (currencies[key] || 0) + 1;
    });
    var currencyNames = Object.keys(currencies);
    var currencySummary = currencyNames.length
      ? currencyNames.map(function (c) { return c + ' (' + currencies[c] + ')'; }).join(', ')
      : 'no currency declared yet';
    if (undeclaredCurrency) {
      currencySummary += (currencyNames.length ? ', ' : '') +
        undeclaredCurrency + ' not declared';
    }

    $('prices-kpis').innerHTML = [
      kpi('Declarations', num(declarations.length), 'price declarations on file', PALETTE.info),
      kpi('Endpoints', num(uniqueEndpoints(declarations).length), 'distinct licence, slot and endpoint triples', PALETTE.warn),
      kpi('Currencies', num(currencyNames.length), currencySummary, currencyNames.length ? PALETTE.info : PALETTE.slate)
    ].join('');

    $('prices-empty').hidden = declarations.length > 0;
    $('price-rows').innerHTML = declarations.map(function (d) {
      return '<tr>' +
        '<td>' + esc(shortHash(d.nodeLicence)) + '</td>' +
        '<td>' + esc(d.aimSlot) + '</td>' +
        '<td>' + esc(d.endpoint) + '</td>' +
        '<td>' + esc(money(d.declaredPrice, d.currency)) + '</td>' +
        '<td>' + esc(d.currency || 'not declared') + '</td>' +
        '<td>' + esc(shortTime(d.createdAt)) + '</td>' +
        '</tr>';
    }).join('');

    $('prices-denominator').textContent = declarations.length
      ? 'Live declarations: ' + declarations.length + ' across ' + uniqueEndpoints(declarations).length + ' endpoints.'
      : 'Live price declarations.';

    /*
     * THE TARGET IS KEYED BY THE DECLARATION'S OWN ID.
     *
     * The option value used to be a packed 'licence|slot|endpoint' string
     * that was split apart again on use - but neither the licence nor the
     * endpoint is guaranteed to be free of '|', and slot 0 collapsed to an
     * empty string. The declaration id is an opaque key that carries none of
     * that risk, and the target is resolved through a lookup.
     */
    var select = $('price-target');
    var previous = state.selectedTarget;
    var latest = latestDeclarations(declarations);
    // One option per licence/slot/endpoint triple, keyed by the LATEST
    // declaration's own id. The API reconciles against that latest
    // declaration, so the label names its price - and the label and the
    // verdict can never describe different declarations.
    var targets = [];
    declarations.forEach(function (d) {
      var key = declarationKey(d);
      var newest = latest[key];
      if (newest && newest.id === d.id) targets.push(d);
    });
    if (!targets.length) targets = declarations.slice();
    select.innerHTML = targets.length
      ? targets.map(function (d) {
          var newest = latest[declarationKey(d)] || d;
          return '<option value="' + esc(d.id) + '">' +
            esc(shortHash(d.nodeLicence)) + ' slot ' + esc(d.aimSlot) + ' ' + esc(d.endpoint) +
            ' = ' + esc(money(newest.declaredPrice, newest.currency)) +
            ' (latest ' + esc(shortTime(newest.createdAt)) + ')</option>';
        }).join('')
      : '<option value="">no declarations to reconcile</option>';
    if (previous) select.value = previous;
    state.selectedTarget = select.value || null;

    renderCounts();
  }

  /** The identity of a declaration's target, without any packed string. */
  function declarationKey(d) {
    return JSON.stringify([d.nodeLicence || '', d.aimSlot === null || d.aimSlot === undefined ? '' : d.aimSlot, d.endpoint || '']);
  }

  /** The most recent declaration for each licence/slot/endpoint triple. */
  function latestDeclarations(declarations) {
    var latest = {};
    declarations.forEach(function (d) {
      var key = declarationKey(d);
      var current = latest[key];
      if (!current) { latest[key] = d; return; }
      var a = Date.parse(d.createdAt || '');
      var b = Date.parse(current.createdAt || '');
      if (isNaN(a)) a = 0;
      if (isNaN(b)) b = 0;
      if (a >= b) latest[key] = d;
    });
    return latest;
  }

  /** Resolve the selected declaration id back to its target fields. */
  function selectedDeclaration() {
    if (!state.selectedTarget) return null;
    for (var i = 0; i < state.declarations.length; i++) {
      if (state.declarations[i].id === state.selectedTarget) return state.declarations[i];
    }
    return null;
  }

  function uniqueEndpoints(declarations) {
    var seen = {};
    var out = [];
    declarations.forEach(function (d) {
      var key = declarationKey(d);
      if (!seen[key]) { seen[key] = true; out.push(key); }
    });
    return out;
  }

  function loadPrices() {
    return load('/api/prices/declared', 'prices', function (payload) {
      state.declarations = (payload && payload.declarations) || [];
      state.loaded.prices = true;
      renderPrices();
    }, 'prices-notice');
  }

  function declarePrice() {
    var licence = $('price-licence').value.trim();
    var slot = parseInt($('price-slot').value, 10);
    var endpoint = $('price-endpoint').value.trim();
    var amountRaw = ($('price-amount').value || '').trim();
    var currency = $('price-currency').value.trim() || 'USDC';
    var status = $('price-declare-status');
    status.className = 'action-status';

    if (!licence) { status.textContent = 'A node licence is required.'; status.className = 'action-status bad'; return; }
    if (!endpoint) { status.textContent = 'An endpoint is required.'; status.className = 'action-status bad'; return; }
    if (isNaN(slot)) { status.textContent = 'The AIM slot must be a number.'; status.className = 'action-status bad'; return; }
    /*
     * A BLANK DECLARED PRICE IS NOT ZERO.
     *
     * A declaration of 0 persisted against an endpoint makes every later
     * reconciliation nonsense - any observation is an overcharge against a
     * price nobody set. The amount has to be typed explicitly.
     */
    if (amountRaw === '') {
      status.textContent = 'A declared price is required - type the amount.';
      status.className = 'action-status bad';
      return;
    }
    var amount = Number(amountRaw);
    if (!isFinite(amount) || amount < 0) { status.textContent = 'The declared price must be zero or more.'; status.className = 'action-status bad'; return; }

    status.textContent = 'declaring…';
    api('/api/prices/declare', {
      method: 'POST',
      body: { nodeLicence: licence, aimSlot: slot, endpoint: endpoint, declaredPrice: amount, currency: currency }
    }).then(function (declaration) {
      status.textContent = 'declared ' + declaration.id;
      status.className = 'action-status ok';
      clearBanners();
      clearNotice('prices-notice');
      loadPrices();
    }).catch(function (err) {
      if (err.transport) {
        status.textContent = err.message;
        status.className = 'action-status bad';
        markOffline(err);
      } else {
        status.textContent = refusalText(err, 'declare price');
        status.className = 'action-status bad';
        markRefused(err, 'declare price');
      }
    });
  }

  function checkPrice() {
    var status = $('price-check-status');
    var box = $('price-check-result');
    status.className = 'action-status';

    // The target is resolved through the declaration's own id, never by
    // splitting a packed 'licence|slot|endpoint' string back apart.
    var declaration = selectedDeclaration();
    if (!declaration) {
      status.textContent = 'No declaration to check yet.';
      status.className = 'action-status bad';
      return;
    }
    var nodeLicence = declaration.nodeLicence || '';
    var aimSlot = declaration.aimSlot === null || declaration.aimSlot === undefined ? '' : declaration.aimSlot;
    var endpoint = declaration.endpoint || '';

    /*
     * AN EMPTY OBSERVATION IS NOT AN OBSERVATION OF ZERO.
     *
     * The observed field used to ship 0, so an untouched form was sent as a
     * MEASURED price of 0 and the service returned a definite undercharge
     * verdict. With no observation the service says 'unverified', which is
     * the truth: nothing was observed. The parameter is simply omitted.
     */
    var observedRaw = ($('price-observed').value || '').trim();
    var observed = null;
    if (observedRaw !== '') {
      observed = Number(observedRaw);
      if (!isFinite(observed) || observed < 0) {
        status.textContent = 'The observed price must be zero or more.';
        status.className = 'action-status bad';
        return;
      }
    }

    status.textContent = 'checking…';
    var query = '?nodeLicence=' + encodeURIComponent(nodeLicence) +
      '&aimSlot=' + encodeURIComponent(aimSlot) +
      '&endpoint=' + encodeURIComponent(endpoint);
    if (observed !== null) {
      query += '&observed=' + encodeURIComponent(observed);
    }

    api('/api/prices/check' + query).then(function (result) {
      clearBanners();
      var verdict = String(result.status || '').toLowerCase();
      var color = stateColor(verdict);
      var variance = null;
      if (result.declaredPrice !== null && result.declaredPrice !== undefined &&
          Number(result.declaredPrice) > 0 && result.observedPrice !== null &&
          result.observedPrice !== undefined) {
        variance = pct(Number(result.observedPrice) - Number(result.declaredPrice), Number(result.declaredPrice));
      }
      /*
       * THE VERDICT FOLLOWS THE STATUS, NOT THE match FLAG.
       *
       * The service returns match:false with status 'unverified' when there
       * is no declaration or no observation - that is "not checked", not
       * "they disagree". Branching on `match` alone painted that case red
       * and called it a disagreement.
       */
      var headline;
      var statusClass;
      if (verdict === 'match') {
        headline = 'Prices agree';
        statusClass = 'ok';
      } else if (verdict === 'overcharge' || verdict === 'undercharge') {
        headline = 'Prices disagree';
        statusClass = 'bad';
      } else {
        headline = 'Not checked - no declaration or no observation';
        statusClass = 'warn';
      }
      status.textContent = verdict;
      status.className = 'action-status ' + statusClass;
      /*
       * THE TOLERANCE IS STATED ONLY WHEN IT WAS ACTUALLY APPLIED.
       *
       * The service owns the tolerance semantics and reports the tolerance
       * it used. When nothing was compared - no declaration, or no
       * observation - no tolerance was applied, so quoting the service
       * default of 0% would read as a measured tolerance the operator never
       * chose. And when the service reports no tolerance at all, the panel
       * says so rather than inventing "0%".
       */
      var tolerance;
      if (result.tolerancePct === null || result.tolerancePct === undefined) {
        tolerance = 'not reported';
      } else if (verdict === 'unverified') {
        tolerance = 'not applied - nothing was compared';
      } else {
        tolerance = pctText(Number(result.tolerancePct)) + ' of the declared price';
      }
      /*
       * An absent price is named as absent. A dash could be read as a
       * rendered zero, and a declared price of nothing is not the same
       * thing as a declared price of 0.
       */
      var declaredText = (result.declaredPrice === null || result.declaredPrice === undefined)
        ? 'no declaration found'
        : money(result.declaredPrice, result.currency);
      var observedText = (result.observedPrice === null || result.observedPrice === undefined)
        ? 'not observed'
        : money(result.observedPrice, result.currency);
      box.innerHTML = '<div class="check-result" style="--tone:' + esc(color) + '">' +
        '<div class="check-head">' + dot(color) + '<b>' + esc(headline) + '</b>' +
        pill(result.status) + '</div>' +
        '<div class="row"><span class="k">Declared price</span><span class="v">' +
        esc(declaredText) + '</span></div>' +
        '<div class="row"><span class="k">Observed price</span><span class="v">' +
        esc(observedText) + '</span></div>' +
        '<div class="row"><span class="k">Tolerance</span><span class="v">' +
        esc(tolerance) + '</span></div>' +
        '<div class="row"><span class="k">Variance</span><span class="v">' +
        (variance === null ? 'no observed price to compare' :
          esc(pctText(variance)) + ' of the declared price') + '</span></div>' +
        '</div>';
    }).catch(function (err) {
      if (err.transport) {
        markOffline(err);
        status.textContent = err.message;
        status.className = 'action-status bad';
        box.innerHTML = '<div class="empty">Service not running - the price could not be checked.</div>';
      } else {
        markRefused(err, 'price check');
        status.textContent = 'refused: ' + err.message + ' - HTTP ' + err.status;
        status.className = 'action-status bad';
        box.innerHTML = '<div class="empty">Refused: ' + esc(err.message) + ' - HTTP ' + err.status + '</div>';
      }
    });
  }

  // --- audit ----------------------------------------------------------------

  function renderAudit() {
    var entries = state.auditEntries;
    var chain = state.chain;

    var chainBox = $('chain-state');
    var chainValue = $('chain-value');
    if (!chain) {
      chainBox.className = 'chain-state checking';
      chainValue.textContent = 'checking…';
    } else if (chain.ok) {
      chainBox.className = 'chain-state ok';
      chainValue.textContent = 'chain intact across ' + chain.entries + ' entries';
    } else {
      chainBox.className = 'chain-state bad';
      chainValue.textContent = 'chain BROKEN at seq ' + (chain.brokenAt === undefined ? '?' : chain.brokenAt);
    }

    var actions = {};
    entries.forEach(function (e) { actions[e.action] = (actions[e.action] || 0) + 1; });
    var actionCount = Object.keys(actions).length;

    $('audit-kpis').innerHTML = [
      kpi('Entries', num(entries.length), 'chain entries loaded' + (state.evidenceClass
        ? ' (' + state.evidenceClass + ' only)' : ''), PALETTE.info),
      kpi('Chain', chain ? (chain.ok ? 'intact' : 'broken') : 'unknown',
        chain ? (chain.ok ? chain.entries + ' links verified' : 'broken at seq ' + (chain.brokenAt === undefined ? '?' : chain.brokenAt))
              : 'integrity not yet checked',
        chain ? (chain.ok ? PALETTE.ok : PALETTE.bad) : PALETTE.slate),
      kpi('Distinct actions', num(actionCount), actionCount
        ? 'across ' + entries.length + ' entries'
        : 'no entries recorded yet', PALETTE.warn)
    ].join('');

    $('audit-empty').hidden = entries.length > 0;
    $('audit-empty').textContent = state.evidenceClass
      ? 'No ' + state.evidenceClass + ' chain entries. Other classes exist - the filter is showing one class only.'
      : 'No audit entries yet.';
    $('audit-rows').innerHTML = entries.map(function (e) {
      return '<tr>' +
        '<td>' + esc(e.seq) + '</td>' +
        '<td>' + esc(shortTime(e.ts)) + '</td>' +
        '<td>' + esc(e.action) + '</td>' +
        '<td>' + esc(e.actor) + '</td>' +
        '<td>' + esc(detailText(e.detail)) + '</td>' +
        '<td>' + esc(shortHash(e.hash)) + '</td>' +
        '<td>' + classBadge(e.evidenceClass) + '</td>' +
        '</tr>';
    }).join('');

    $('audit-denominator').textContent = classFilterNote() + ' ' + (entries.length
      ? 'The ' + entries.length + ' most recent chain entries, newest first. Each hash covers the entry before it.'
      : 'Most recent entries first.');

    renderCounts();
  }

  function loadAudit() {
    // The audit route already carries ?limit=100, so the class parameter is
    // appended with & - and omitted entirely when the filter is blank.
    var classParam = state.evidenceClass ? '&class=' + encodeURIComponent(state.evidenceClass) : '';
    load('/api/audit?limit=100' + classParam, 'audit', function (payload) {
      state.auditEntries = (payload && payload.entries) || [];
      state.loaded.audit = true;
      renderAudit();
    }, 'audit-notice');
    load('/api/audit/verify', 'audit verify', function (payload) {
      state.chain = payload;
      renderAudit();
    }, 'audit-notice');
  }

  // --- evidence class --------------------------------------------------------

  /**
   * THE CLASS COUNTS ARE THE SERVICE'S, NOT OURS.
   *
   * The counts in the filter strip and in the Evidence panel's KPI tiles
   * are the service's whole-chain counts, taken verbatim from
   * /api/evidence/classes. They are never recomputed from the page that
   * happens to be loaded - a filtered page would produce a filtered
   * count, and a capped list would produce a smaller one, and either
   * would be a number the backend never produced.
   */
  function renderClassCounts() {
    var el = $('evidence-class-counts');
    if (!el) return;
    var counts = state.evidenceCounts;
    if (!counts) {
      el.textContent = 'counts not loaded';
      return;
    }
    el.textContent = 'production ' + num(counts.production) +
      ' · testing ' + num(counts.testing) +
      ' · unclassified ' + num(counts.unclassified) +
      ' · chain ' + num(counts.total);
  }

  function renderEvidenceKpis() {
    var counts = state.evidenceCounts;
    if (!counts) {
      $('evidence-kpis').innerHTML = '';
      return;
    }
    $('evidence-kpis').innerHTML = [
      kpi('Production', num(counts.production), 'chain entries declared production by an operator', CLASS_COLORS.production),
      kpi('Testing', num(counts.testing), 'chain entries declared testing by an operator', CLASS_COLORS.testing),
      kpi('Unclassified', num(counts.unclassified), 'chain entries with no class declared', CLASS_COLORS.unclassified),
      kpi('Chain total', num(counts.total), 'the whole chain, counted by the service', PALETTE.info)
    ].join('');
  }

  function loadEvidenceClasses() {
    return load('/api/evidence/classes', 'evidence classes', function (payload) {
      state.evidenceClasses = (payload && payload.classes) || [];
      state.evidenceCounts = (payload && payload.counts) || null;
      state.loaded.evidence = true;
      renderEvidence();
      renderClassCounts();
    }, 'evidence-notice');
  }

  function renderEvidence() {
    var rows = $('evidence-rows');
    if (!rows) return;
    var classes = state.evidenceClasses;

    renderEvidenceKpis();

    rows.innerHTML = classes.map(function (c) {
      var subjectType = c.subjectType === null || c.subjectType === undefined ? '' : String(c.subjectType);
      var subjectId = c.subjectId === null || c.subjectId === undefined ? '' : String(c.subjectId);
      var label = c.subjectLabel ? String(c.subjectLabel) : subjectId;
      // The withdraw button carries the subject type and id as data
      // attributes, so the handler never parses the row back out of the
      // DOM - and both are escaped, so a subject can never become markup.
      return '<tr>' +
        '<td>' + esc(label) + (label !== subjectId ? '<span class="sub-id">' + esc(subjectId) + '</span>' : '') + '</td>' +
        '<td>' + esc(subjectType) + '</td>' +
        '<td>' + classBadge(c.class) + '</td>' +
        '<td>' + esc(c.note === null || c.note === undefined || c.note === '' ? '—' : c.note) + '</td>' +
        '<td>' + esc(c.setBy === null || c.setBy === undefined || c.setBy === '' ? '—' : c.setBy) + '</td>' +
        '<td>' + esc(shortTime(c.setAt)) + '</td>' +
        '<td><button class="ghost" data-evidence-withdraw="1" data-subject-type="' + esc(subjectType) +
          '" data-subject-id="' + esc(subjectId) + '">Withdraw</button></td>' +
        '</tr>';
    }).join('');

    var empty = $('evidence-empty');
    if (empty) empty.hidden = classes.length > 0;

    var denom = $('evidence-denominator');
    if (denom) {
      denom.textContent = classes.length
        ? 'Class declarations on record: ' + classes.length + '. The counts above are the service’s whole-chain counts.'
        : 'No class declared yet. Everything is unclassified until an operator says otherwise.';
    }

    var key = $('evidence-key');
    if (key) key.innerHTML = classKeyRows().join('');
  }

  /**
   * Declare a class.
   *
   * This is a MUTATION: it needs the service key, and it is audited by
   * the service. The console never decides a class on its own, and it
   * never guesses one from a credential's name.
   */
  function declareEvidenceClass() {
    var status = $('evidence-declare-status');
    status.className = 'action-status';
    var subjectType = $('evidence-subject-type').value;
    var subjectId = ($('evidence-subject').value || '').trim();
    var cls = $('evidence-class').value;
    var note = ($('evidence-note').value || '').trim();

    if (!subjectId) {
      status.textContent = 'A subject is required - type the label or id you can read.';
      status.className = 'action-status bad';
      return Promise.resolve();
    }
    if (!state.key) {
      status.textContent = 'No service key saved - changing a class is a mutation and the service requires the key.';
      status.className = 'action-status bad';
      showNotice('evidence-notice', 'warn',
        'This add-on tab is not authorised: changing an evidence class is a mutation and the service requires the service key. Use "Connect API key" in the header.');
      return Promise.resolve();
    }

    var body = { subjectType: subjectType, subjectId: subjectId, class: cls };
    if (note) body.note = note;

    // Only the three known classes are sent. The vocabulary is closed -
    // an unknown class would be a 400, and the console does not offer one.
    if (!Object.prototype.hasOwnProperty.call(CLASS_COLORS, cls)) {
      status.textContent = 'Unknown class - choose production, testing or unclassified.';
      status.className = 'action-status bad';
      return Promise.resolve();
    }

    status.textContent = 'declaring…';
    return api('/api/evidence/classes', { method: 'POST', body: body }).then(function (res) {
      var previous = res && res.previous ? res.previous : 'unclassified';
      status.textContent = 'declared ' + (res && res.subjectId ? res.subjectId : subjectId) +
        ' as ' + (res && res.class ? res.class : cls) + ' (was ' + previous + ')';
      status.className = 'action-status ok';
      clearBanners();
      clearNotice('evidence-notice');
      // The list on record is re-read after every successful mutation,
      // and so are the filtered lists - a class change moves rows between
      // the filtered populations.
      loadEvidenceClasses();
      refreshClassFilteredLists();
    }).catch(function (err) {
      if (err.transport) {
        status.textContent = err.message;
        status.className = 'action-status bad';
        markOffline(err);
        showTransportNotice('evidence-notice',
          'Service not running - the class was not declared. The declarations below are the last known state.');
      } else {
        // The service's OWN message and status, never a generic "failed".
        status.textContent = refusalText(err, 'declare class');
        status.className = 'action-status bad';
        markRefused(err, 'declare class');
        showNotice('evidence-notice', 'warn', refusalText(err, 'declare class'));
      }
    });
  }

  /**
   * Withdraw a class declaration.
   *
   * The DELETE route puts the subject back to 'unclassified'. It does not
   * delete history: the declaration change is itself an audited entry.
   */
  function withdrawEvidenceClass(subjectType, subjectId) {
    if (!subjectType || !subjectId) return Promise.resolve();
    var status = $('evidence-declare-status');
    status.className = 'action-status';
    if (!state.key) {
      status.textContent = 'No service key saved - withdrawing a class is a mutation and the service requires the key.';
      status.className = 'action-status bad';
      showNotice('evidence-notice', 'warn',
        'This add-on tab is not authorised: withdrawing an evidence class is a mutation and the service requires the service key. Use "Connect API key" in the header.');
      return Promise.resolve();
    }

    status.textContent = 'withdrawing…';
    var path = '/api/evidence/classes/' + encodeURIComponent(subjectType) + '/' + encodeURIComponent(subjectId);
    return api(path, { method: 'DELETE' }).then(function (res) {
      var previous = res && res.previous ? res.previous : 'unclassified';
      status.textContent = 'withdrew the class from ' + subjectId + ' (was ' + previous + ', now unclassified)';
      status.className = 'action-status ok';
      clearBanners();
      clearNotice('evidence-notice');
      loadEvidenceClasses();
      refreshClassFilteredLists();
    }).catch(function (err) {
      if (err.transport) {
        status.textContent = err.message;
        status.className = 'action-status bad';
        markOffline(err);
        showTransportNotice('evidence-notice',
          'Service not running - the class was not withdrawn. The declarations below are the last known state.');
      } else {
        status.textContent = refusalText(err, 'withdraw class');
        status.className = 'action-status bad';
        markRefused(err, 'withdraw class');
        showNotice('evidence-notice', 'warn', refusalText(err, 'withdraw class'));
      }
    });
  }

  /**
   * Re-read every list the class filter applies to.
   *
   * A class change moves rows between the filtered populations, so the
   * filtered lists have to be re-read rather than left showing the
   * population the subject used to be in.
   */
  function refreshClassFilteredLists() {
    loadPermits();
    loadOutcomes();
    loadAudit();
    loadAgents();
  }

  /**
   * Change the class filter.
   *
   * The filter is a VIEW filter over what the service returns. It is
   * applied by the service (the lists are re-read with ?class=), so the
   * console never filters a list locally and never decides a class.
   */
  function setEvidenceClass(value) {
    var next = value === null || value === undefined ? '' : String(value);
    // Only the three known classes are accepted, and the blank means no
    // filter. Anything else is refused rather than sent to the API - an
    // unknown class is a 400 there, and a console that offers one would
    // be offering a class the vocabulary does not have.
    if (next && !Object.prototype.hasOwnProperty.call(CLASS_COLORS, next)) next = '';
    if (next === state.evidenceClass) return;
    state.evidenceClass = next;
    var select = $('evidence-class-filter');
    if (select) select.value = next;
    // Every affected list is re-read under the new filter, so what is on
    // screen is the service's filtered population and not a locally
    // trimmed version of the unfiltered one.
    refreshClassFilteredLists();
  }

  // --- health ---------------------------------------------------------------

  function refreshHealth() {
    return api('/api/health').then(function (h) {
      state.health = h;
      markReachable();
      renderCounts();
      $('subtitle').textContent = h && h.service ? (h.service + ' ' + (h.version || '')) : 'Authority & attestation plane';
      return h;
    }).catch(function (err) {
      if (err.transport) {
        markOffline(err);
      } else {
        markRefused(err, 'health');
      }
      return null;
    });
  }

  // --- tabs -----------------------------------------------------------------

  function showTab(name) {
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      t.classList.toggle('active', t.getAttribute('data-tab') === name);
    });
    Array.prototype.forEach.call(document.querySelectorAll('section.panel'), function (p) {
      p.classList.toggle('active', p.getAttribute('data-panel') === name);
    });
    if (name === 'deployment') loadDeployment();
    if (name === 'permits') loadPermits();
    if (name === 'outcomes') loadOutcomes();
    if (name === 'agents') loadAgents();
    if (name === 'prices') loadPrices();
    if (name === 'audit') loadAudit();
    if (name === 'evidence') loadEvidenceClasses();
  }

  // --- service key ----------------------------------------------------------

  /**
   * Save the service key into this add-on's own partitioned localStorage.
   *
   * The key is never written into config.js, the manifest or the Mosaic
   * plugin registration, and it is never sent on a read.
   */
  function saveKey() {
    var input = $('key-input');
    var value = input && input.value ? input.value.trim() : '';
    if (!value) {
      showKeyStatus('Enter a key first.', 'warn');
      return;
    }
    try {
      localStorage.setItem(KEY_STORE, value);
      state.key = value;
      showKeyStatus('Key saved. Mutations will be authorised.', 'ok');
    } catch (e) {
      showKeyStatus('This add-on cannot store the key (storage is unavailable).', 'warn');
      return;
    }
    if (input) input.value = '';
    refreshHealth();
    loadPermits();
    loadPrices();
  }

  function clearKey() {
    try { localStorage.removeItem(KEY_STORE); } catch (e) { /* ignore */ }
    state.key = '';
    showKeyStatus('Key forgotten. The tab is read-only until one is saved.', 'info');
    $('key-btn').textContent = 'Connect API key';
    refreshHealth();
  }

  function showKeyStatus(text, kind) {
    var el = $('key-status');
    if (!el) return;
    el.textContent = text;
    el.className = 'key-status ' + (kind || 'info');
  }

  function restoreKey() {
    try {
      state.key = localStorage.getItem(KEY_STORE) || '';
    } catch (e) {
      state.key = '';
    }
    if (state.key) {
      $('key-btn').textContent = 'Key saved';
      showKeyStatus('A service key is saved in this add-on.', 'ok');
    } else {
      showKeyStatus('No service key saved - the tab is read-only.', 'info');
    }
  }

  // --- build stamp ----------------------------------------------------------
  //
  // Mosaic serves this add-on from the repo (the add-on is registered with a
  // `dev` source), so an edit to this directory is live on the next reload.
  // The danger is believing an edit landed when the webview kept the old
  // document. The protocol handler sends Last-Modified that matches the file
  // mtime on disk, so the newest asset mtime IS a build stamp: if it does not
  // move after an edit plus reload, the reload served a stale copy.
  //
  // The stamp is exposed on window.ATTESTOR_BUILD_STAMP so the reload script
  // and the test suites can assert on it rather than eyeballing the UI.

  var BUILD_ASSETS = ['index.html', 'app.js', 'style.css'];

  function renderBuildStamp() {
    var el = $('build-stamp');
    if (!el) return Promise.resolve(null);
    var stamps = [];
    return Promise.all(BUILD_ASSETS.map(function (asset) {
      return fetch(asset, { method: 'HEAD', cache: 'no-store' })
        .then(function (r) { return r.headers.get('last-modified'); })
        .catch(function () { return null; });
    })).then(function (values) {
      var newest = null;
      values.forEach(function (v) {
        if (!v) return;
        var t = Date.parse(v);
        if (!isNaN(t) && (newest === null || t > newest.t)) newest = { t: t, raw: v };
      });
      if (!newest) {
        el.textContent = 'bundle unknown';
        el.classList.add('stale');
        window.ATTESTOR_BUILD_STAMP = null;
        return null;
      }
      window.ATTESTOR_BUILD_STAMP = newest.raw;
      var d = new Date(newest.t);
      var pad = function (n) { return (n < 10 ? '0' : '') + n; };
      el.textContent = 'bundle ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
      el.setAttribute('title', 'Renderer bundle built ' + d.toISOString() +
        ' (newest of ' + BUILD_ASSETS.join(', ') + '). If this does not change after an ' +
        'edit and reload, the reload served a stale copy.');
      return newest.raw;
    });
  }

  // --- wiring ---------------------------------------------------------------

  function init() {
    renderColourKey();
    renderBuildStamp();
    renderServiceState();
    renderCounts();
    restoreKey();

    $('permit-issue').addEventListener('click', issuePermit);
    $('permit-revoke').addEventListener('click', revokePermit);
    $('permit-check').addEventListener('click', checkPermit);
    $('permits-refresh').addEventListener('click', function () { loadPermits(); refreshHealth(); });
    $('outcomes-refresh').addEventListener('click', loadOutcomes);
    $('agents-refresh').addEventListener('click', loadAgents);
    $('deployment-refresh').addEventListener('click', function () { loadDeployment(); refreshHealth(); });
    $('deployment-set').addEventListener('click', declareDeployment);
    $('disclose-run').addEventListener('click', runDisclosure);
    $('prices-refresh').addEventListener('click', loadPrices);
    $('audit-refresh').addEventListener('click', loadAudit);
    $('agent-register').addEventListener('click', registerAgent);
    $('price-declare').addEventListener('click', declarePrice);
    $('price-check').addEventListener('click', checkPrice);
    $('evidence-refresh').addEventListener('click', loadEvidenceClasses);
    $('evidence-declare').addEventListener('click', declareEvidenceClass);

    // The withdraw button on each declaration row. The subject type and
    // id come from data attributes on the button, so nothing is parsed
    // back out of the row.
    $('evidence-rows').addEventListener('click', function (event) {
      var btn = event.target.closest ? event.target.closest('button[data-evidence-withdraw]') : null;
      if (!btn) return;
      withdrawEvidenceClass(btn.getAttribute('data-subject-type'), btn.getAttribute('data-subject-id'));
    });

    // The global class filter. It applies to the audit list, the permits
    // list, the outcomes list and the agents table - the lists the
    // service can filter itself.
    $('evidence-class-filter').addEventListener('change', function () {
      setEvidenceClass($('evidence-class-filter').value);
    });

    // The key UI. The dialog is a plain <div> rather than <dialog> because
    // the Electron webview's dialog support varies by version, and a
    // <dialog> that never opens would strand the operator with no way to
    // authorise a mutation.
    $('key-btn').addEventListener('click', function () {
      var panel = $('key-panel');
      panel.hidden = !panel.hidden;
      if (!panel.hidden) {
        var input = $('key-input');
        if (input) input.focus();
      }
    });
    $('key-save').addEventListener('click', saveKey);
    $('key-clear').addEventListener('click', clearKey);
    $('key-cancel').addEventListener('click', function () {
      $('key-panel').hidden = true;
    });

    $('permit-select').addEventListener('change', function () {
      state.selectedPermit = $('permit-select').value || null;
      renderPermits();
    });

    $('permit-rows').addEventListener('click', function (event) {
      var tr = event.target.closest ? event.target.closest('tr[data-permit]') : null;
      if (!tr) return;
      state.selectedPermit = tr.getAttribute('data-permit');
      $('permit-select').value = state.selectedPermit;
      renderPermits();
    });

    // The retire/restore button on each agent row. The agent id and the
    // target status come from data attributes on the button, so nothing is
    // parsed back out of the row.
    $('agents-rows').addEventListener('click', function (event) {
      var btn = event.target.closest ? event.target.closest('button[data-agent-status]') : null;
      if (!btn) return;
      setAgentStatus(btn.getAttribute('data-agent-status'), btn.getAttribute('data-status'));
    });

    $('price-target').addEventListener('change', function () {
      state.selectedTarget = $('price-target').value || null;
    });

    // The unlimited checkbox and the cap field are two ways of saying the
    // same thing, so they are kept in step: ticking "unlimited" clears the
    // cap (a cap of 0 means unlimited on the wire), and unticking it leaves
    // the field empty so the operator has to type a cap or re-tick the box.
    var capField = $('permit-cap');
    var unlimitedBox = $('permit-cap-unlimited');
    if (capField && unlimitedBox) {
      unlimitedBox.addEventListener('change', function () {
        if (unlimitedBox.checked) {
          capField.value = '';
          capField.disabled = true;
        } else {
          capField.disabled = false;
        }
      });
    }

    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (t) {
      t.addEventListener('click', function () { showTab(t.getAttribute('data-tab')); });
    });

    // First load: health decides whether the page is showing real data or
    // a service that is not running.
    refreshHealth().then(function () {
      loadDeployment();
      loadAgents();
      loadPermits();
      loadOutcomes();
      loadPrices();
      loadAudit();
      // The class counts in the global filter strip are the service's
      // whole-chain counts, so they are read on every load rather than
      // only when the Evidence tab is opened.
      loadEvidenceClasses();
    });

    // The page must recover. A retry every 8 seconds re-checks the service
    // and clears the banner on the next success.
    //
    // THE HEALTH POLL RUNS UNCONDITIONALLY.
    //
    // It used to run only while the service was already known to be
    // offline. That is backwards: a service that goes DOWN while the tab
    // is open was never noticed, so the header kept saying "service
    // online" while every request failed. The poll has to be what
    // DISCOVERS the outage, not something that runs only once it has
    // already been found.
    //
    // /api/health is cheap - it verifies the chain and reads counters - and
    // an unfocused webview throttles the timer anyway, so this cannot
    // become a request flood.
    setInterval(function () {
      refreshHealth().then(function () {
        // THE STRIP AND THE HEADER MUST NOT DISAGREE.
        //
        // The class counts in the always-visible filter strip are the
        // service's whole-chain counts, and the header's chain length
        // comes from /api/health, which is re-read on this very poll. So
        // if the strip were left on its load-time snapshot, the console
        // would show two different chain lengths side by side - a live
        // one and a stale one - and the operator would have no way to
        // tell which is which.
        //
        // The refresh is skipped while the service is offline: there is
        // nothing to read, and a down service must not be polled for a
        // second thing.
        if (!state.service.offline) loadEvidenceClasses();
      });
    }, 8000);

    // THE ROLE CAN CHANGE WHILE THE PANEL IS OPEN.
    //
    // An agent can declare the deployment role through the MCP server, and
    // the operator is then looking at a panel that says the old thing. That
    // is how an operator ends up believing the wrong side is producing the
    // receipts, so the panel re-reads the role on a timer.
    //
    // 15 seconds, not 2: the server caches the node probe for 10 seconds, so
    // this cannot turn into a stream of requests against a node that is down.
    setInterval(function () {
      if (!state.service.offline && state.loaded.deployment) loadDeployment();
    }, 15000);

    // Electron throttles timers in an unfocused add-on webview, so the
    // health check is re-run whenever the tab becomes visible again.
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) {
        refreshHealth();
        if (state.loaded.deployment) loadDeployment();
        // The tab coming back is the moment a stale count is most likely
        // to be read, so the strip is re-read with it.
        loadEvidenceClasses();
      }
    });
    window.addEventListener('focus', function () {
      refreshHealth();
      if (state.loaded.deployment) loadDeployment();
      loadEvidenceClasses();
    });
  }

  // The script is injected by the bootstrap, so the document may already
  // have finished parsing and DOMContentLoaded may never fire.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
