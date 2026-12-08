// Plugin entry: wires the Pebble handlers to the engine. Every request is a
// cold start, so nothing is kept between calls except what is in storage.
'use strict';

var engineLib = require('../lib/engine.js');
var actions = require('../lib/actions.js');
var sources = require('../lib/sources.js');
var model = require('../lib/model.js');
var pins = require('../lib/pins.js');

function env() {
  return {
    storage: localStorage,
    secure: Pebble.secureStorage,
    fetch: function (url, options) { return fetch(url, options); }
  };
}

// Timeline pins and notifications; each call is a request to the Pebble app,
// which checks the plugin's Timeline / ShowNotifications permissions.
var pinHost = {
  insert: function (pin) { Pebble.insertTimelinePin(pin); },
  remove: function (id) { Pebble.deleteTimelinePin(id); },
  notify: function (notification) { Pebble.showNotification(notification); }
};

var LIVE_MAX_AGE_MS = 50000;

var ERROR_CODES = ['INVALID_ARGS', 'AUTH_REQUIRED', 'RATE_LIMITED', 'TIMEOUT', 'PERMISSION_DENIED', 'PLUGIN_UNAVAILABLE', 'INVALID_REQUEST'];
function errorCode(e) { return ERROR_CODES.indexOf(e.code) !== -1 ? e.code : 'UNKNOWN'; }

Pebble.registerActionHandler(async function (request, respond) {
  try {
    var engine = await engineLib.createEngine(env());
    respond.ok(await actions.runAction(engine, request.action, request.args, localStorage, pinHost));
  } catch (e) {
    console.warn(request.action + ' failed: ' + e.message);
    respond.error(errorCode(e), e.message);
  }
});

Pebble.registerSourceHandler(async function (request, respond) {
  var source = sources.findSource(request.category, request.item);
  if (!source) {
    respond.error('PLUGIN_UNAVAILABLE');
    return;
  }
  try {
    if (source.configured) {
      respond.data({ instances: [sources.configuredInstance(localStorage.getItem('sp_ready') === '1')] });
      return;
    }
    var engine = await engineLib.createEngine(env());
    // The app polls a source at its interval while something watches it, so
    // every poll checks the server (a request for new ops is small).
    var fresh = await engine.refresh(8000, LIVE_MAX_AGE_MS);
    if (fresh.applied > 0) {
      // Changes arrived: wake the other sources now instead of at their next poll.
      var self = request.category + '/' + request.item;
      Pebble.refreshSources(sources.SOURCES.map(function (s) { return s.category + '/' + s.item; }).filter(function (k) { return k !== self; }));
    }
    var instances = source.instances(engine);
    try { pins.syncPins(pinHost, localStorage, engine.state, engine.prefs, Date.now()); } catch (e) { console.warn('pin sync failed: ' + e.message); }
    var limit = Math.min(200, request.limit || 50);
    respond.data({
      validUntilMs: Date.now() + source.interval * 1000,
      instances: source.multiple ? instances.slice(0, limit) : instances
    });
  } catch (e) {
    console.warn(request.category + '/' + request.item + ' failed: ' + e.message);
    respond.error(errorCode(e), e.message);
  }
});

// ---------------- settings page ----------------

async function savedConfig() {
  return JSON.parse((await Pebble.secureStorage.getItem('sp_config')) || 'null');
}

async function describe() {
  var config = (await savedConfig()) || {};
  var state = JSON.parse(localStorage.getItem('sp_state') || 'null') || {};
  return {
    // Secrets are never sent back to the page.
    baseUrl: config.baseUrl || '',
    hasToken: !!config.token,
    hasPassword: !!config.password,
    prefs: config.prefs || {},
    projects: model.listProjects(Object.assign({ task: {}, project: {} }, state)).filter(function (p) { return p.id !== 'INBOX_PROJECT'; }),
    tags: model.tags(Object.assign({ tag: {} }, state)).map(function (t) { return { id: t.id, title: t.title }; })
      .sort(function (a, b) { return a.title.localeCompare(b.title); }),
    status: {
      ready: localStorage.getItem('sp_ready') === '1',
      lastSeq: Number(localStorage.getItem('sp_last_seq') || 0),
      syncedAt: Number(localStorage.getItem('sp_synced_at') || 0)
    }
  };
}

async function saveSettings(message) {
  var old = (await savedConfig()) || {};
  var baseUrl = String(message.baseUrl || '').trim().replace(/\/+$/, '');
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) throw new Error('The server URL must start with https:// or http://');
  var next = {
    baseUrl: baseUrl,
    token: String(message.token || '').trim() || old.token || '',
    password: message.clearPassword ? '' : message.password || old.password || '',
    prefs: message.prefs || old.prefs || {}
  };
  if (!next.token) throw new Error('An access token is required');
  // A different account or key invalidates everything cached.
  if (next.baseUrl !== old.baseUrl || next.password !== old.password || (message.token && next.token !== old.token)) {
    await engineLib.resetCache(env());
  }
  await Pebble.secureStorage.setItem('sp_config', JSON.stringify(next));
}

// One slice of the sync, short enough that the page can show progress. The
// page calls again until done.
async function syncSlice() {
  var engine = await engineLib.createEngine(env());
  // Settings requests get 5 minutes, so key derivations may run however long
  // they take; 10 s slices keep the progress line moving.
  var result = await engine.pull(Date.now() + 10000, { allowDerive: true });
  if (result.done) {
    await engine.warmUp();
    pins.syncPins(pinHost, localStorage, engine.state, engine.prefs, Date.now());
    Pebble.refreshSources(sources.SOURCES.map(function (s) { return s.category + '/' + s.item; }));
  }
  return result;
}

Pebble.registerConfigHandler(async function (message, respond) {
  try {
    if (message.type === 'save') {
      await saveSettings(message);
      // New settings: send every pin again.
      localStorage.removeItem(pins.PINS_KEY);
    }
    else if (message.type === 'forget') {
      await engineLib.resetCache(env());
      await Pebble.secureStorage.removeItem('sp_config');
    } else if (message.type === 'resync') await engineLib.resetCache(env());
    var extra = message.type === 'sync' ? { progress: await syncSlice() } : {};
    respond(Object.assign(await describe(), extra));
  } catch (e) {
    respond({ error: e.message });
  }
});
