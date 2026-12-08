// Timeline pins and notifications whose buttons run plugin actions.
//
// Pin format and limits: RemoteTimelineEmulator.kt in coredevices/mobileapp.
// A pin's reminder popup only offers Dismiss and More; the buttons below are
// the pin's own actions, reached through More. A notification shows its
// buttons directly.
'use strict';

var m = require('./model.js');
var store = require('./vendor/task-store.js');

var BACK_MS = 2 * 3600000;
var AHEAD_MS = 36 * 3600000;
var MAX_TASK_PINS = 30;
var MAX_BUTTONS = 5;
var HABIT_BUTTONS = 6;
var ICON_REMINDER = 'system://images/NOTIFICATION_REMINDER';
var ICON_GENERIC = 'system://images/NOTIFICATION_GENERIC';
var PINS_KEY = 'sp_pins';
var NOTIFIED_KEY = 'sp_notified';
var DUE_WINDOW_MS = 15 * 60000;
var MAX_DUE_NOTIFICATIONS = 3;

function clip(s, n) {
  s = String(s);
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function button(title, action, args) {
  return { title: clip(title, 24), type: 'pluginAction', action: action, args: args };
}

function taskButtons(t, snoozeMin) {
  var due = t.dueWithTime;
  var next = new Date(due);
  next.setDate(next.getDate() + 1);
  var buttons = [
    button('Done', 'complete_task', { task: t.id }),
    // Counted from when the button is pressed, not from the due time.
    button('In 1 hour', 'snooze_task', { task: t.id, minutes: 60 }),
    button('Next day', 'schedule_task', { task: t.id, due: m.dayStr(next), time: m.timeStr(next.getTime()) }),
    button('Start timer', 'start_timer', { task: t.id })
  ];
  if (snoozeMin) buttons.splice(1, 0, button('Snooze ' + snoozeMin + ' min', 'snooze_task', { task: t.id, minutes: snoozeMin }));
  return buttons;
}

function taskPin(state, t, leadMs, now) {
  var pin = {
    id: 'sp-task-' + t.id,
    time: new Date(t.dueWithTime).toISOString(),
    layout: {
      type: 'genericPin',
      title: clip(t.title, 60),
      subtitle: m.projectName(state, t) || undefined,
      body: t.notes ? clip(t.notes, 300) : undefined,
      tinyIcon: ICON_REMINDER
    },
    actions: taskButtons(t)
  };
  var remindAt = t.dueWithTime - leadMs;
  if (remindAt > now) {
    pin.reminders = [{
      time: new Date(remindAt).toISOString(),
      layout: { type: 'genericReminder', title: clip(t.title, 60), tinyIcon: ICON_REMINDER }
    }];
  }
  return pin;
}

// Timed, unfinished leaf tasks due soon.
function dueTasks(state, now) {
  return m.queryTasks(state, { view: 'open' }).tasks.filter(function (t) {
    return t.dueWithTime && !(t.subTaskIds && t.subTaskIds.length) &&
      t.dueWithTime >= now - BACK_MS && t.dueWithTime <= now + AHEAD_MS;
  });
}

function pendingHabits(state) {
  return m.listHabits(state).filter(function (h) { return !h.done; });
}

function habitButtons(habits) {
  return habits.slice(0, HABIT_BUTTONS).map(function (h) { return button('Check ' + h.title, 'check_habit', { habit: h.id }); });
}

function habitPin(state, prefs, now) {
  var pending = pendingHabits(state);
  var match = /^(\d{1,2}):(\d{2})$/.exec(prefs.habitTime || '');
  if (!match || !pending.length) return null;
  var at = new Date(now);
  at.setHours(Number(match[1]), Number(match[2]), 0, 0);
  var pin = {
    id: 'sp-habits-' + store.todayStr(),
    time: at.toISOString(),
    layout: {
      type: 'genericPin',
      title: pending.length + (pending.length === 1 ? ' habit to do' : ' habits to do'),
      body: pending.map(function (h) { return h.title + ' ' + h.progress; }).join('\n'),
      tinyIcon: ICON_GENERIC
    },
    actions: habitButtons(pending)
  };
  if (at.getTime() > now) {
    pin.reminders = [{ time: at.toISOString(), layout: { type: 'genericReminder', title: pin.layout.title, tinyIcon: ICON_GENERIC } }];
  }
  return pin;
}

function desiredPins(state, prefs, now) {
  var pins = {};
  if (prefs.pinsTasks) {
    dueTasks(state, now).slice(0, MAX_TASK_PINS).forEach(function (t) {
      var pin = taskPin(state, t, (prefs.pinLeadMin || 0) * 60000, now);
      pins[pin.id] = pin;
    });
  }
  var habits = habitPin(state, prefs, now);
  if (habits) pins[habits.id] = habits;
  return pins;
}

function hash(text) {
  var h = 5381;
  for (var i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function readKnown(storage) {
  try { return JSON.parse(storage.getItem(PINS_KEY)) || {}; } catch (e) { return {}; }
}

// Inserts new or changed pins and deletes ones that no longer apply.
// host: { insert(pin), remove(id) }.
function syncPins(host, storage, state, prefs, now) {
  if (prefs.notifyDue) notifyDue(host, storage, state, now, prefs.snoozeMin === undefined ? 10 : prefs.snoozeMin);
  var known = readKnown(storage);
  if (!Object.keys(known).length && !prefs.pinsTasks && !prefs.habitTime) return { inserted: 0, removed: 0 };
  var desired = desiredPins(state, prefs, now);
  var next = {};
  var inserted = 0;
  var removed = 0;
  Object.keys(desired).forEach(function (id) {
    next[id] = hash(JSON.stringify(desired[id]));
    if (known[id] !== next[id]) {
      host.insert(desired[id]);
      inserted++;
    }
  });
  Object.keys(known).forEach(function (id) {
    if (!desired[id]) {
      host.remove(id);
      removed++;
    }
  });
  storage.setItem(PINS_KEY, JSON.stringify(next));
  return { inserted: inserted, removed: removed };
}

// Notifies once for each timed task that came due in the last 15 minutes, with
// the same buttons as its pin. Nothing runs at the due time itself, so this
// fires the next time the plugin runs; older ones are left to the pin.
function notifyDue(host, storage, state, now, snoozeMin) {
  var seen;
  try { seen = JSON.parse(storage.getItem(NOTIFIED_KEY)) || {}; } catch (e) { seen = {}; }
  var open = {};
  var fresh = [];
  m.queryTasks(state, { view: 'open' }).tasks.forEach(function (t) {
    if (!t.dueWithTime || (t.subTaskIds && t.subTaskIds.length)) return;
    open[t.id] = t.dueWithTime;
    if (seen[t.id] !== t.dueWithTime && t.dueWithTime <= now && t.dueWithTime >= now - DUE_WINDOW_MS) fresh.push(t);
  });
  fresh.sort(function (a, b) { return a.dueWithTime - b.dueWithTime; });
  var next = {};
  // Remember tasks that are still open, so finishing one and reopening it can notify again.
  Object.keys(seen).forEach(function (id) { if (open[id] === seen[id]) next[id] = seen[id]; });
  fresh.forEach(function (t, i) {
    next[t.id] = t.dueWithTime;
    if (i >= MAX_DUE_NOTIFICATIONS) return;
    host.notify({
      layout: { type: 'genericNotification', title: clip(t.title, 60), subtitle: 'Due now', body: m.projectName(state, t) || undefined, tinyIcon: ICON_REMINDER },
      actions: taskButtons(t, snoozeMin)
    });
  });
  storage.setItem(NOTIFIED_KEY, JSON.stringify(next));
}

// A notification with its buttons on it. kind: tasks | habits.
function notification(state, kind, now) {
  var buttons, lines, title;
  if (kind === 'habits') {
    var habits = pendingHabits(state);
    if (!habits.length) return null;
    title = habits.length + (habits.length === 1 ? ' habit to do' : ' habits to do');
    lines = habits.map(function (h) { return h.title + ' ' + h.progress; });
    buttons = habitButtons(habits).slice(0, MAX_BUTTONS);
  } else {
    var tasks = m.queryTasks(state, { view: 'today' }).tasks.filter(function (t) { return !t.subTaskIds || !t.subTaskIds.length; });
    var overdue = m.queryTasks(state, { view: 'overdue' }).tasks;
    var list = overdue.concat(tasks).filter(function (t, i, all) { return all.indexOf(t) === i; });
    if (!list.length) return null;
    title = list.length + (list.length === 1 ? ' task due' : ' tasks due');
    lines = list.map(function (t) { return m.taskLine(state, t); });
    buttons = list.slice(0, MAX_BUTTONS).map(function (t) { return button('Done: ' + t.title, 'complete_task', { task: t.id }); });
  }
  return {
    notification: {
      layout: { type: 'genericNotification', title: title, body: clip(lines.slice(0, 8).join('\n'), 400), tinyIcon: ICON_GENERIC },
      actions: buttons
    },
    buttons: buttons.length
  };
}

module.exports = { notifyDue: notifyDue, NOTIFIED_KEY: NOTIFIED_KEY, desiredPins: desiredPins, syncPins: syncPins, notification: notification, PINS_KEY: PINS_KEY };
