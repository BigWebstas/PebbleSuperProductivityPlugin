// Sync engine for a runtime that is cold-started for every request and killed
// after ~20 s. Progress is saved op by op, so an unfinished pull resumes where
// it stopped; Argon2id derivations are cached in secure storage and only run
// when they fit the time that is left.
'use strict';

var supersync = require('./vendor/supersync-client.js');
var store = require('./vendor/task-store.js');
var opQueue = require('./vendor/op-queue.js');
var base64 = require('./vendor/base64.js');
var apiLib = require('./api.js');

var SCHEMA_VERSION = 4;
var PAGE_SIZE = 500;
var MAX_CLOCK_SIZE = 20;
var KEY_CACHE_MAX = 100;
var OWN_OPS_MAX = 300;
var HTTP_TIMEOUT_MS = 12000;

function readJson(storage, key, fallback) {
  try {
    var v = JSON.parse(storage.getItem(key));
    return v === null || v === undefined ? fallback : v;
  } catch (e) {
    return fallback;
  }
}

function randomSuffix() {
  return Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e9).toString(36);
}

// env: { storage (localStorage-like), secure (async secureStorage-like), fetch, now }
async function createEngine(env) {
  var storage = env.storage;
  var now = env.now || Date.now;
  var config = JSON.parse((await env.secure.getItem('sp_config')) || 'null');
  if (!config || !config.token) {
    throw apiLib.SyncError('Not set up yet: open the plugin settings and connect SuperSync', 'AUTH_REQUIRED');
  }
  var api = apiLib.createApi(config, env.fetch);

  var keys = JSON.parse((await env.secure.getItem('sp_keys')) || '{}');
  var keyWrites = Promise.resolve();
  var crypto = !config.password ? null : supersync.createCrypto(config.password, {
    loadKeys: function () { return keys; },
    saveKey: function (salt, key) {
      keys[salt] = key;
      var salts = Object.keys(keys);
      for (var i = 0; i < salts.length - KEY_CACHE_MAX; i++) delete keys[salts[i]];
      var snapshot = JSON.stringify(keys);
      keyWrites = keyWrites.then(function () { return env.secure.setItem('sp_keys', snapshot); });
    },
    loadEncryptSalt: function () { return storage.getItem('sp_encrypt_salt'); },
    saveEncryptSalt: function (salt) { storage.setItem('sp_encrypt_salt', salt); }
  });

  var state = readJson(storage, 'sp_state', null) || store.emptyState();
  store.setStartOfNextDayFromState(state);

  var clientId = storage.getItem('sp_client_id');
  if (!clientId) {
    clientId = 'pebbleplugin-' + randomSuffix();
    storage.setItem('sp_client_id', clientId);
  }

  function lastSeq() { return parseInt(storage.getItem('sp_last_seq') || '0', 10); }
  function isReady() { return storage.getItem('sp_ready') === '1'; }

  function save(seq) {
    storage.setItem('sp_state', JSON.stringify(state));
    if (seq !== undefined) storage.setItem('sp_last_seq', String(seq));
  }

  function mergeClock(other) {
    var clock = readJson(storage, 'sp_clock', {});
    Object.keys(other || {}).forEach(function (id) { clock[id] = Math.max(clock[id] || 0, other[id] || 0); });
    storage.setItem('sp_clock', JSON.stringify(clock));
    return clock;
  }

  function nextClock() {
    var clock = readJson(storage, 'sp_clock', {});
    clock[clientId] = (clock[clientId] || 0) + 1;
    storage.setItem('sp_clock', JSON.stringify(clock));
    var others = Object.keys(clock).filter(function (id) { return id !== clientId; })
      .sort(function (a, b) { return clock[b] - clock[a]; })
      .slice(0, MAX_CLOCK_SIZE - 1);
    var pruned = {};
    others.concat([clientId]).forEach(function (id) { pruned[id] = clock[id]; });
    return pruned;
  }

  // Returns the plaintext payload, or null when deriving the key would not fit
  // before `deadline` (the caller stops there and resumes next time).
  function decrypt(payload, deadline) {
    if (!crypto) {
      throw apiLib.SyncError('This account is encrypted: enter the sync password in the plugin settings', 'AUTH_REQUIRED');
    }
    var derives = !crypto.canDecryptWithoutDerive(payload);
    if (derives && deadline !== Infinity) {
      var cost = parseInt(storage.getItem('sp_argon_ms') || '0', 10);
      if (!cost || now() + cost > deadline) return null;
    }
    var started = now();
    var plain;
    try {
      plain = crypto.decrypt(payload);
    } catch (e) {
      throw apiLib.SyncError('Could not decrypt: check the sync encryption password', 'AUTH_REQUIRED');
    }
    if (derives && base64.base64ToBytes(payload).length >= 44) {
      storage.setItem('sp_argon_ms', String(Math.max(1, now() - started)));
    }
    return plain;
  }

  // Ids of our own ops that the cached state already contains. They come back
  // on the next pull and must be skipped: time-spent ops are additive.
  function ownApplied() { return readJson(storage, 'sp_own_ops', []); }

  // false = out of time before this op.
  function applyEntry(entry, deadline) {
    var op = entry.op;
    if (op.clientId === clientId && ownApplied().indexOf(op.id) !== -1) {
      mergeClock(op.vectorClock);
      return true;
    }
    var payload = op.payload;
    if (op.isPayloadEncrypted) {
      payload = decrypt(payload, deadline);
      if (payload === null) return false;
    }
    if (payload && payload.appDataComplete) payload = payload.appDataComplete;
    store.applyOperation({ serverSeq: entry.serverSeq, op: Object.assign({}, op, { payload: payload, isPayloadEncrypted: false }) }, state);
    if (op.entityType === 'GLOBAL_CONFIG' || /_IMPORT|REPAIR/.test(op.opType)) store.setStartOfNextDayFromState(state);
    mergeClock(op.vectorClock);
    return true;
  }

  // Pulls until caught up or `deadline` (ms epoch). allowDerive runs key
  // derivations even when they may overrun it (settings page: 5 min limit).
  async function pull(deadline, options) {
    var deriveBy = options && options.allowDerive ? Infinity : deadline;
    async function finish(done, seq, latest, applied) {
      await keyWrites;
      return { done: done, seq: seq, latest: latest, applied: applied };
    }
    var seq = lastSeq();
    var latest = seq;
    var didReset = false;
    var applied = 0;
    while (true) {
      if (applied > 0 && now() >= deadline) return finish(false, seq, latest, applied);
      var timeout = deriveBy === Infinity ? 60000 : Math.max(1000, Math.min(HTTP_TIMEOUT_MS, deadline - now()));
      var res = await api.download(seq, PAGE_SIZE, timeout);
      latest = res.latestSeq || latest;
      if (res.gapDetected && seq > 0 && !didReset) {
        didReset = true;
        state = store.emptyState();
        seq = 0;
        storage.removeItem('sp_own_ops');
        storage.removeItem('sp_ready');
        save(0);
        continue;
      }
      var ops = res.ops || [];
      for (var i = 0; i < ops.length; i++) {
        // Always apply at least one op per call, so a slow phone still advances.
        var outOfTime = applied > 0 && now() >= deadline;
        if (outOfTime || !applyEntry(ops[i], deriveBy)) {
          save(seq);
          return finish(false, seq, latest, applied);
        }
        seq = ops[i].serverSeq;
        applied++;
      }
      save(seq);
      if (!res.hasMore || !ops.length) {
        storage.setItem('sp_ready', '1');
        storage.setItem('sp_synced_at', String(now()));
        return finish(true, seq, latest, applied);
      }
    }
  }

  // Sends ops; returns the rejected results. Throws only on transport/auth errors.
  async function send(ops, timeoutMs) {
    var res = await api.upload(ops, clientId, lastSeq(), timeoutMs);
    // res.latestSeq is the account high-water mark, never our cursor.
    return (res.results || []).filter(function (r) {
      if (r.accepted || r.errorCode === 'DUPLICATE_OPERATION') return false;
      if (r.existingClock) mergeClock(r.existingClock);
      return true;
    });
  }

  async function flushQueue(deadline) {
    var queued = opQueue.list(storage);
    if (!queued.length || now() >= deadline) return;
    var batch = queued.slice(0, 25);
    var rejected = await send(batch, Math.max(1000, Math.min(HTTP_TIMEOUT_MS, deadline - now())));
    batch.forEach(function (op) { opQueue.remove(storage, op.id); });
    if (rejected.length) console.warn('SuperSync rejected ' + rejected.length + ' queued change(s)');
  }

  // Best-effort refresh before a read or a write. Never throws for transport
  // trouble: the cached copy is still usable and the caller reports staleness.
  async function refresh(budgetMs, maxAgeMs) {
    var deadline = now() + budgetMs;
    var age = now() - parseInt(storage.getItem('sp_synced_at') || '0', 10);
    var stale = null;
    var applied = 0;
    try {
      await flushQueue(deadline);
      if (!isReady() || age >= (maxAgeMs || 0)) {
        var result = await pull(deadline);
        applied = result.applied;
        if (!result.done) stale = 'still catching up';
      }
    } catch (e) {
      if (e.code === 'AUTH_REQUIRED') throw e;
      stale = e.message;
    }
    await keyWrites;
    if (!isReady()) {
      throw apiLib.SyncError('First sync is not finished: open the plugin settings and tap Sync now' + (stale ? ' (' + stale + ')' : ''), 'PLUGIN_UNAVAILABLE');
    }
    return { stale: stale, applied: applied };
  }

  // changes: [{ actionType, opType, entityType, entityId, entityIds?, actionPayload }]
  // Applies them locally, then uploads (queuing on transport failure).
  async function commit(changes) {
    if (!changes.length) return { queued: false };
    var ops = changes.map(function (c) {
      var payload = { actionPayload: c.actionPayload, entityChanges: [] };
      var op = {
        id: 'op-' + randomSuffix(),
        opType: c.opType,
        actionType: c.actionType,
        entityType: c.entityType,
        entityId: c.entityId,
        payload: crypto ? crypto.encrypt(payload) : payload,
        isPayloadEncrypted: !!crypto,
        vectorClock: nextClock(),
        clientId: clientId,
        timestamp: now(),
        schemaVersion: SCHEMA_VERSION
      };
      if (c.entityIds) op.entityIds = c.entityIds;
      // Round-trip so local replay sees exactly what other clients will.
      var wire = JSON.parse(JSON.stringify(payload));
      store.applyOperation({ op: Object.assign({}, op, { payload: wire, isPayloadEncrypted: false }) }, state);
      return op;
    });
    await keyWrites;

    function keep() {
      save();
      var ids = ownApplied().concat(ops.map(function (o) { return o.id; }));
      storage.setItem('sp_own_ops', JSON.stringify(ids.slice(-OWN_OPS_MAX)));
    }

    // Queue behind anything already waiting so order is preserved.
    if (opQueue.count(storage)) {
      opQueue.enqueue(storage, ops);
      keep();
      return { queued: true };
    }
    var rejected;
    try {
      rejected = await send(ops, 5000);
    } catch (e) {
      if (e.status && e.status < 500 && e.status !== 429) {
        storage.setItem('sp_synced_at', '0');
        throw e;
      }
      opQueue.enqueue(storage, ops);
      keep();
      return { queued: true };
    }
    if (rejected.length) {
      // Drop the optimistic edit; the saved copy was never touched. Any op in
      // the batch that was accepted arrives with the next pull.
      state = readJson(storage, 'sp_state', null) || store.emptyState();
      storage.setItem('sp_synced_at', '0');
      throw apiLib.SyncError('SuperSync rejected the change (' + (rejected[0].errorCode || rejected[0].error || 'conflict') + '). Try again.', 'CONFLICT');
    }
    keep();
    return { queued: false };
  }

  // Derives the upload key ahead of time so the first write is quick.
  async function warmUp() {
    if (crypto) crypto.encrypt({});
    await keyWrites;
  }

  return {
    get state() { return state; },
    clientId: clientId,
    pull: pull,
    refresh: refresh,
    commit: commit,
    warmUp: warmUp,
    isReady: isReady,
    prefs: Object.assign({ defaultProjectId: 'INBOX_PROJECT', defaultDue: 'today', defaultEstimateMin: 0 }, config.prefs),
    status: function () {
      return {
        ready: isReady(),
        lastSeq: lastSeq(),
        syncedAt: parseInt(storage.getItem('sp_synced_at') || '0', 10),
        pendingUploads: opQueue.count(storage)
      };
    },
    newId: function (kind) { return kind + '-' + randomSuffix(); }
  };
}

// Forgets everything synced from the account (credentials are the caller's).
async function resetCache(env) {
  ['sp_state', 'sp_last_seq', 'sp_ready', 'sp_synced_at', 'sp_clock', 'sp_encrypt_salt', 'sp_argon_ms', 'sp_timer', 'sp_own_ops', 'sp_pins', 'sp_notified', opQueue.STORAGE_KEY]
    .forEach(function (k) { env.storage.removeItem(k); });
  await env.secure.removeItem('sp_keys');
}

module.exports = { createEngine: createEngine, resetCache: resetCache };
