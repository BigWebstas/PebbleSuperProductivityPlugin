// Data sources watchfaces and apps can subscribe to, with their manifest
// entries (copied into package.json by `npm run manifest`).
'use strict';

var m = require('./model.js');

// Payload formats the host accepts (ShapeValidation.kt in coredevices/mobileapp):
// anything else is silently dropped.
function words(s) { return { text: String(s) }; }
function text(s) { return { shortText: words(s), longText: words(s) }; }
function short(s) { return { shortText: words(s) }; }
function count(n) { return { numericValue: { value: n }, shortText: words(n) }; }
function flag(b, label) { return { boolean: { value: !!b }, shortText: words(label) }; }

function projectInstances(state, props) {
  var list = m.listProjects(state);
  if (!list.some(function (p) { return p.id === 'INBOX_PROJECT'; })) list.unshift({ id: 'INBOX_PROJECT', title: 'Inbox', open: 0 });
  return list.map(function (p) { return { instanceId: p.id, properties: props(p) }; });
}

var SOURCES = [
  {
    category: 'tasks', item: 'today', multiple: true, interval: 300, permission: 'ReadTasks',
    properties: { name: ['shortText', 'longText'], project: ['shortText'], due: ['shortText', 'timestamp'], done: ['boolean', 'shortText'], estimate: ['shortText'] },
    instances: function (engine) {
      var s = engine.state;
      var open = m.queryTasks(s, { view: 'today' }).tasks;
      return open.map(function (t) {
        var properties = { name: text(t.title), done: flag(t.isDone, t.isDone ? 'done' : 'open') };
        if (m.projectName(s, t)) properties.project = short(m.projectName(s, t));
        if (t.dueWithTime) properties.due = { shortText: words(m.dueLabel(t)), timestamp: { value: Math.floor(t.dueWithTime / 1000) } };
        else properties.due = short(m.dueLabel(t));
        if (t.timeEstimate) properties.estimate = short(m.formatDuration(t.timeEstimate));
        return { instanceId: t.id, properties: properties };
      });
    }
  },
  {
    category: 'tasks', item: 'summary', multiple: false, interval: 300, permission: 'ReadTasks',
    properties: { name: ['shortText', 'longText'], open: ['numericValue', 'shortText'], done: ['numericValue', 'shortText'], overdue: ['numericValue', 'shortText'] },
    instances: function (engine) {
      var s = m.summary(engine.state);
      return [{
        instanceId: 'summary',
        properties: {
          name: { shortText: words(s.open + ' left'), longText: words(s.open + ' tasks left, ' + s.done + ' done, ' + s.overdue + ' overdue') },
          open: count(s.open),
          done: count(s.done),
          overdue: count(s.overdue)
        }
      }];
    }
  },
  {
    category: 'habits', item: 'habit', multiple: true, interval: 300, permission: 'ReadTasks',
    properties: { name: ['shortText', 'longText'], progress: ['shortText', 'numericValue'], done: ['boolean', 'shortText'], streak: ['numericValue', 'shortText'] },
    instances: function (engine) {
      return m.listHabits(engine.state).map(function (h) {
        var unit = h.timed ? 60000 : 1;
        return {
          instanceId: h.id,
          properties: {
            name: text(h.title),
            progress: { shortText: words(h.progress), numericValue: { value: Math.round(h.value / unit), min: 0, max: Math.max(1, Math.round(h.goal / unit)) } },
            done: flag(h.done, h.done ? 'done' : 'to do'),
            streak: count(h.streak)
          }
        };
      });
    }
  },
  {
    category: 'projects', item: 'project', multiple: true, interval: 900, permission: 'ReadTasks',
    properties: { name: ['shortText', 'longText'], open: ['numericValue', 'shortText'] },
    instances: function (engine) {
      return projectInstances(engine.state, function (p) { return { name: text(p.title), open: count(p.open) }; });
    }
  },
  // The two below make the plugin selectable as a Pebble reminder / note destination.
  {
    category: 'reminders', item: 'list', multiple: true, interval: 900,
    properties: { name: ['shortText'], destination: ['shortText'] },
    instances: function (engine) {
      return projectInstances(engine.state, function (p) { return { name: short(p.title), destination: short('Super Productivity') }; });
    }
  },
  { category: 'reminders', item: 'configured', configured: true },
  { category: 'notes', item: 'configured', configured: true }
];

function configuredInstance(ready) {
  return {
    instanceId: 'super-productivity',
    properties: { name: short('Super Productivity'), configured: flag(ready, ready ? 'ready' : 'not set up') }
  };
}

SOURCES.forEach(function (source) {
  if (!source.configured) return;
  source.multiple = false;
  source.interval = 60;
  source.properties = { name: ['shortText'], configured: ['boolean', 'shortText'] };
});

function findSource(category, item) {
  return SOURCES.filter(function (s) { return s.category === category && s.item === item; })[0];
}

module.exports = { SOURCES: SOURCES, findSource: findSource, configuredInstance: configuredInstance };
