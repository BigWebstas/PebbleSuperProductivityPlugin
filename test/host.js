// A stand-in for the Pebble plugin host and the SuperSync server. Like the
// phone, every request evaluates the bundled script in a fresh context; only
// localStorage and secureStorage survive.
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { bundle } = require('../scripts/bundle.js');
const supersync = require('../src/lib/vendor/supersync-client.js');

const PASSWORD = 'correct horse';

// The Android host makes these throw on any access, `typeof` included
// (JsEngine.android.kt, LOCKDOWN_JS in coredevices/mobileapp).
const BLOCKED = ['XMLHttpRequest', 'WebSocket', 'EventSource', 'Worker', 'SharedWorker', 'ServiceWorker',
  'importScripts', 'postMessage', 'BroadcastChannel', 'Notification', 'navigator', 'document', 'indexedDB',
  'sessionStorage', 'alert', 'confirm', 'prompt', 'open', 'print', 'requestAnimationFrame', 'FileReader',
  'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'geolocation', 'location', 'frames', 'parent',
  'top', 'opener', 'self', 'window', 'history', 'screen', 'matchMedia', 'getComputedStyle'];
const lockdown = new vm.Script(`for (const key of ${JSON.stringify(BLOCKED)}) {
  Object.defineProperty(globalThis, key, { configurable: true,
    get() { throw new Error(key + ' is not available to plugins'); } });
}`);
const script = new vm.Script(bundle(), { filename: 'plugin.js' });

// The host's value rules (ShapeValidation.kt). It drops what fails; tests throw.
const { SOURCES } = require('../src/lib/sources.js');
const VALID = {
  shortText: (p) => typeof p.text === 'string',
  longText: (p) => typeof p.text === 'string',
  numericValue: (p) => Number.isFinite(p.value) && (p.min === undefined) === (p.max === undefined),
  timestamp: (p) => Number.isInteger(p.value),
  boolean: (p) => typeof p.value === 'boolean'
};
function checkShapes(request, envelope) {
  const declared = SOURCES.find((s) => s.category === request.category && s.item === request.item).properties;
  for (const instance of envelope.instances) {
    for (const [property, shapes] of Object.entries(instance.properties)) {
      for (const [shape, payload] of Object.entries(shapes)) {
        if (!declared[property]?.includes(shape)) throw new Error(`undeclared ${property}.${shape}`);
        if (!payload || typeof payload !== 'object' || !VALID[shape](payload)) {
          throw new Error(`host would drop ${property}.${shape}: ${JSON.stringify(payload)}`);
        }
      }
    }
  }
}

function memoryStorage() {
  const m = new Map();
  return {
    map: m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k)
  };
}

function createServer() {
  const server = {
    ops: [],
    offline: false,
    reject: null,
    pageSize: 500,
    async fetch(url, options) {
      if (server.offline) throw new TypeError('fetch failed');
      const u = new URL(url);
      const reply = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });
      if (options.headers.Authorization !== 'Bearer good-token') return reply(401, { error: 'nope' });
      const latestSeq = server.ops.length;
      if (options.method === 'GET') {
        const since = Number(u.searchParams.get('sinceSeq'));
        const page = server.ops.slice(since, since + server.pageSize);
        return reply(200, { ops: page, latestSeq, hasMore: since + page.length < latestSeq, gapDetected: false });
      }
      const body = JSON.parse(options.body);
      return reply(200, {
        latestSeq,
        results: body.ops.map((op) => {
          if (server.reject) return { opId: op.id, accepted: false, errorCode: server.reject };
          server.add(op);
          return { opId: op.id, accepted: true };
        })
      });
    },
    add(op) {
      server.ops.push({ serverSeq: server.ops.length + 1, op, receivedAt: Date.now() });
    }
  };
  return server;
}

function createPhone(server, crypto) {
  const local = memoryStorage();
  const secureMap = memoryStorage();
  const secure = {
    getItem: async (k) => secureMap.getItem(k),
    setItem: async (k, v) => { secureMap.setItem(k, v); },
    removeItem: async (k) => { secureMap.removeItem(k); }
  };
  const logs = [];
  // What the plugin asked the Pebble app to show, checked like the app does.
  const timeline = { pins: {}, notifications: [], deleted: [], refreshed: [] };
  const KNOWN_ACTIONS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).pebble.plugin.actions.map((a) => a.name);

  function checkLayout(layout, types) {
    if (!types.includes(layout.type)) throw new Error('bad layout type ' + layout.type);
    for (const key of ['title', 'subtitle', 'body', 'tinyIcon']) {
      if (layout[key] !== undefined && typeof layout[key] !== 'string') throw new Error(key + ' must be a string');
    }
    if (layout.tinyIcon && !layout.tinyIcon.startsWith('system://images/')) throw new Error('bad icon');
  }
  function checkActions(actions) {
    for (const a of actions || []) {
      if (a.type !== 'pluginAction' || typeof a.title !== 'string' || !a.title) throw new Error('bad action ' + JSON.stringify(a));
      if (!KNOWN_ACTIONS.includes(a.action)) throw new Error('unknown plugin action ' + a.action);
      if (a.args === null || typeof a.args !== 'object' || Array.isArray(a.args)) throw new Error('args must be an object');
      if (a.inputArg !== undefined && (typeof a.inputArg !== 'string' || !a.inputArg || a.inputArg in a.args)) throw new Error('bad inputArg');
      if (a.replies !== undefined && !(Array.isArray(a.replies) && a.replies.every((r) => typeof r === 'string'))) throw new Error('bad replies');
    }
  }
  function parse(value) {
    return JSON.parse(typeof value === 'string' ? value : JSON.stringify(value));
  }

  function boot() {
    const handlers = {};
    const context = {
      localStorage: local,
      fetch: (url, options) => server.fetch(url, options),
      console: { log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) },
      Pebble: {
        secureStorage: secure,
        refreshSources: (keys) => { timeline.refreshed.push(keys); },
        insertTimelinePin: (value) => {
          const pin = parse(value);
          if (typeof pin.id !== 'string' || Number.isNaN(Date.parse(pin.time))) throw new Error('bad pin id/time');
          checkLayout(pin.layout, ['genericPin']);
          if (pin.duration !== undefined && !Number.isInteger(pin.duration)) throw new Error('duration must be whole minutes');
          checkActions(pin.actions);
          for (const r of pin.reminders || []) {
            if (Number.isNaN(Date.parse(r.time))) throw new Error('bad reminder time');
            checkLayout(r.layout, ['genericReminder']);
          }
          timeline.pins[pin.id] = pin;
        },
        deleteTimelinePin: (id) => { delete timeline.pins[String(id)]; timeline.deleted.push(String(id)); },
        showNotification: (value) => {
          const n = parse(value);
          checkLayout(n.layout, ['genericNotification', 'commNotification']);
          checkActions(n.actions);
          timeline.notifications.push(n);
        },
        registerActionHandler: (f) => { handlers.action = f; },
        registerSourceHandler: (f) => { handlers.source = f; },
        registerConfigHandler: (f) => { handlers.config = f; }
      }
    };
    vm.createContext(context);
    lockdown.runInContext(context);
    script.runInContext(context);
    return handlers;
  }

  function dispatch(kind, request) {
    return new Promise((resolve, reject) => {
      const respond = {
        ok: (r) => resolve({ ok: true, ...r }),
        error: (code, message) => resolve({ ok: false, code, message }),
        data: (d) => {
          try {
            checkShapes(request, d);
            resolve({ ok: true, ...d });
          } catch (e) { reject(e); }
        }
      };
      boot()[kind](request, respond);
    });
  }

  return {
    local,
    secureMap,
    logs,
    timeline,
    action: (action, args) => dispatch('action', { action, args: args || {} }),
    source: (category, item, extra) => dispatch('source', { category, item, ...extra }),
    config: (message) => new Promise((resolve) => boot().config(message, resolve)),
    state: () => JSON.parse(local.getItem('sp_state')),
    // Decrypted payload of every uploaded op after server position `since`.
    uploaded: (since) => server.ops.slice(since).map((e) => ({
      ...e.op,
      data: e.op.isPayloadEncrypted ? crypto.decrypt(e.op.payload).actionPayload : e.op.payload.actionPayload
    })),
    async setUp(overrides) {
      const saved = await this.config({ type: 'save', baseUrl: 'https://sync.example', token: 'good-token', password: PASSWORD, ...overrides });
      if (saved.error) return saved;
      let reply;
      do { reply = await this.config({ type: 'sync' }); } while (!reply.error && !reply.progress.done);
      return reply;
    }
  };
}

// A "desktop" that has written some data, encrypted under its own key.
function seed(server) {
  const crypto = supersync.createCrypto(PASSWORD);
  let n = 0;
  const put = (actionType, entityType, entityId, actionPayload, opType = 'CRT') => server.add({
    id: 'desk-' + ++n, clientId: 'desktop', opType, actionType, entityType, entityId,
    payload: crypto.encrypt({ actionPayload, entityChanges: [] }), isPayloadEncrypted: true,
    vectorClock: { desktop: n }, timestamp: Date.now(), schemaVersion: 4
  });
  const day = (offset) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
  };
  const task = (id, title, projectId, extra) => put('[Task Shared] addTask', 'TASK', id, {
    task: { id, title, projectId, subTaskIds: [], tagIds: [], timeSpentOnDay: {}, timeSpent: 0, timeEstimate: 0, isDone: false, created: 1, attachments: [], ...extra },
    workContextId: projectId, workContextType: 'PROJECT', isAddToBacklog: false, isAddToBottom: false
  });
  put('[Project] Add Project', 'PROJECT', 'p-work', { project: { id: 'p-work', title: 'Work', isEnableBacklog: true, taskIds: [], backlogTaskIds: [] } });
  put('[Project] Add Project', 'PROJECT', 'p-home', { project: { id: 'p-home', title: 'Home Chores', isEnableBacklog: false, taskIds: [], backlogTaskIds: [] } });
  put('[Tag] Add Tag', 'TAG', 'tag-urgent', { tag: { id: 'tag-urgent', title: 'urgent', taskIds: [] } });
  task('t-report', 'Write report', 'p-work', { dueDay: day(0), timeEstimate: 3600000 });
  task('t-review', 'Review report', 'p-work', { dueDay: day(-2) });
  task('t-dishes', 'Wash dishes', 'p-home', { dueDay: day(0) });
  put('[SimpleCounter] Add SimpleCounter', 'SIMPLE_COUNTER', 'h-water', { simpleCounter: { id: 'h-water', title: 'Drink water', isEnabled: true, type: 'ClickCounter', countOnDay: {}, streakMinValue: 3 } });
  put('[SimpleCounter] Add SimpleCounter', 'SIMPLE_COUNTER', 'h-read', { simpleCounter: { id: 'h-read', title: 'Reading', isEnabled: true, type: 'StopWatch', countOnDay: {}, streakMinValue: 1200000 } });
  return { crypto, day, put, task };
}

module.exports = { createServer, createPhone, seed, PASSWORD };
