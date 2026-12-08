// Read side: name matching, date parsing and task / habit / project queries
// over the replayed state.
'use strict';

var store = require('./vendor/task-store.js');

var TODAY_TAG_ID = 'TODAY';
var WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

function InputError(message) {
  var err = new Error(message);
  err.code = 'INVALID_ARGS';
  return err;
}

function values(obj) {
  return Object.keys(obj || {}).map(function (k) { return obj[k]; }).filter(Boolean);
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() || String(s || '').toLowerCase().trim();
}

// Resolve what a person said (or an id) to one item. Better tiers win; a tie in
// the best tier is an error that lists the candidates. `strict` allows only an
// id or a whole-title match.
function resolve(items, ref, kind, strict) {
  var wanted = String(ref || '').trim();
  if (!wanted) throw InputError('Which ' + kind + '?');
  var byId = items.filter(function (i) { return i.id === wanted; });
  if (byId.length) return byId[0];
  var q = norm(wanted);
  var words = q.split(' ');
  var tiers = [function (t) { return t === q; }];
  if (!strict) {
    tiers.push(
      function (t) { return t.indexOf(q) === 0; },
      function (t) { return t.indexOf(q) !== -1; },
      function (t) { return words.every(function (w) { return t.indexOf(w) !== -1; }); }
    );
  }
  for (var i = 0; i < tiers.length; i++) {
    var hits = items.filter(function (item) { return tiers[i](norm(item.title)); });
    // Prefer open tasks over finished ones of the same name.
    var open = hits.filter(function (h) { return !h.isDone; });
    if (open.length) hits = open;
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      throw InputError('More than one ' + kind + ' matches "' + wanted + '": ' +
        hits.slice(0, 5).map(function (h) { return h.title + ' [' + h.id + ']'; }).join('; ') +
        (hits.length > 5 ? '; and ' + (hits.length - 5) + ' more' : ''));
    }
  }
  throw InputError('No ' + kind + ' matches "' + wanted + '"');
}

function tasks(state) { return values(state.task).filter(function (t) { return t.id && t.title; }); }
function projects(state) { return values(state.project).filter(function (p) { return p.id && p.title && !p.isArchived; }); }
function tags(state) { return values(state.tag).filter(function (t) { return t.id && t.title && t.id !== TODAY_TAG_ID; }); }
function habits(state) { return values(state.simpleCounter).filter(function (c) { return c.id && c.title && c.isEnabled; }); }

function findProject(state, ref) {
  var list = projects(state);
  if (!list.some(function (p) { return p.id === 'INBOX_PROJECT'; })) list.push({ id: 'INBOX_PROJECT', title: 'Inbox' });
  if (norm(ref) === 'inbox') return list.filter(function (p) { return p.id === 'INBOX_PROJECT'; })[0];
  return resolve(list, ref, 'project');
}
function findTag(state, ref) { return resolve(tags(state), ref, 'tag'); }
function findTask(state, ref, strict) { return resolve(tasks(state), ref, 'task', strict); }
function findHabit(state, ref) { return resolve(habits(state), ref, 'habit'); }

function pad(n) { return n < 10 ? '0' + n : String(n); }
function dayStr(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function timeStr(ms) {
  var d = new Date(ms);
  return pad(d.getHours()) + ':' + pad(d.getMinutes());
}
function dayDate(s) {
  var p = s.split('-');
  return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12);
}
function addDays(s, n) {
  var d = dayDate(s);
  d.setDate(d.getDate() + n);
  return dayStr(d);
}

// "today", "tomorrow", "yesterday", a weekday, "+3d", "+2w" or YYYY-MM-DD.
function parseDay(input) {
  var s = String(input || '').trim().toLowerCase();
  var today = store.todayStr();
  if (s === 'today') return today;
  if (s === 'tomorrow') return addDays(today, 1);
  if (s === 'yesterday') return addDays(today, -1);
  if (s === 'next week') return addDays(today, 7);
  var rel = /^\+(\d{1,3})\s*([dw]?)$/.exec(s);
  if (rel) return addDays(today, Number(rel[1]) * (rel[2] === 'w' ? 7 : 1));
  var name = s.replace(/^(next|this|on)\s+/, '');
  for (var i = 0; i < 7; i++) {
    if (name === WEEKDAYS[i] || name === WEEKDAYS[i].slice(0, 3)) {
      return addDays(today, ((i - dayDate(today).getDay() + 7) % 7) || 7);
    }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s) && dayStr(dayDate(s)) === s) return s;
  throw InputError('Unrecognised date "' + input + '": use today, tomorrow, a weekday, +3d or YYYY-MM-DD');
}

// Local epoch ms for a day plus "HH:MM" (24 h) or "3pm" / "3:30 pm".
function parseTime(day, input) {
  var m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/.exec(String(input).trim().toLowerCase().replace(/\./g, ''));
  var h = m ? Number(m[1]) : NaN;
  var min = m && m[2] ? Number(m[2]) : 0;
  if (m && m[3]) h = h >= 1 && h <= 12 ? (h % 12) + (m[3] === 'pm' ? 12 : 0) : NaN;
  if (!(h >= 0 && h <= 23 && min <= 59)) throw InputError('Unrecognised time "' + input + '": use HH:MM');
  var d = dayDate(day);
  d.setHours(h, min, 0, 0);
  return d.getTime();
}

function taskDay(t) {
  return t.dueWithTime ? dayStr(new Date(t.dueWithTime)) : t.dueDay || null;
}
function isToday(t) {
  return t.dueWithTime ? store.msIsToday(t.dueWithTime) : t.dueDay === store.todayStr();
}
function isOverdue(t) {
  var day = taskDay(t);
  return !t.isDone && !!day && !isToday(t) && day < store.todayStr();
}

function formatDuration(ms) {
  var min = Math.round((ms || 0) / 60000);
  var h = Math.floor(min / 60);
  return h ? h + 'h' + (min % 60 ? ' ' + (min % 60) + 'm' : '') : min + 'm';
}

// Stored as 1 low, 2 medium, 3 high (Super Productivity 19.2+); older data
// holds the strings.
var PRIORITY_NAMES = ['', 'low', 'medium', 'high'];
function priorityName(t) {
  var p = t.priority;
  return PRIORITY_NAMES[p] || (PRIORITY_NAMES.indexOf(p) > 0 ? p : '');
}
// "high" / "medium" / "low" -> 3 / 2 / 1; "none" -> null.
function parsePriority(input) {
  var s = String(input).trim().toLowerCase();
  if (s === 'none') return null;
  var n = PRIORITY_NAMES.indexOf(s);
  if (n < 1) throw InputError('Priority must be high, medium, low or none');
  return n;
}

function projectName(state, t) {
  if (t.projectId && state.project[t.projectId]) return state.project[t.projectId].title;
  return t.projectId === 'INBOX_PROJECT' ? 'Inbox' : '';
}

function dueLabel(t) {
  var day = taskDay(t);
  if (!day) return '';
  var today = store.todayStr();
  var label = isToday(t) ? 'today' : day === addDays(today, 1) ? 'tomorrow' : day;
  if (t.dueWithTime) {
    var d = new Date(t.dueWithTime);
    label += ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  return label;
}

function byDue(a, b) {
  var da = a.dueWithTime || (a.dueDay ? dayDate(a.dueDay).setHours(23, 59) : Infinity);
  var db = b.dueWithTime || (b.dueDay ? dayDate(b.dueDay).setHours(23, 59) : Infinity);
  if (da !== db) return da < db ? -1 : 1;
  return a.title.localeCompare(b.title);
}

// view: today | overdue | upcoming | backlog | open | done
function queryTasks(state, opts) {
  var view = opts.view || (opts.project || opts.tag || opts.query ? 'open' : 'today');
  var project = opts.project ? findProject(state, opts.project) : null;
  var tag = opts.tag ? findTag(state, opts.tag) : null;
  var q = opts.query ? norm(opts.query).split(' ') : null;
  var today = store.todayStr();
  var all = state.task || {};

  var matched = tasks(state).filter(function (t) {
    var parent = t.parentId ? all[t.parentId] : null;
    // Subtasks inherit the parent's backlog membership and tags.
    if (project && t.projectId !== project.id) return false;
    if (tag && (t.tagIds || []).indexOf(tag.id) === -1 && !(parent && (parent.tagIds || []).indexOf(tag.id) !== -1)) return false;
    if (q) {
      var hay = norm(t.title + ' ' + (t.notes || ''));
      if (!q.every(function (w) { return hay.indexOf(w) !== -1; })) return false;
    }
    if (view === 'done') return !!t.isDone;
    if (t.isDone && !(opts.includeDone && (view !== 'today' || isToday(t)))) return false;
    if (view === 'today') return isToday(t);
    if (view === 'overdue') return isOverdue(t);
    if (view === 'upcoming') return !!taskDay(t) && taskDay(t) > today && !isToday(t);
    if (view === 'backlog') return !!(t.__inBacklog || (parent && parent.__inBacklog));
    return true;
  });
  matched.sort(byDue);
  return { view: view, project: project, tag: tag, tasks: matched };
}

function taskLine(state, t, opts) {
  var bits = [];
  if (!(opts && opts.hideProject) && projectName(state, t)) bits.push(projectName(state, t));
  if (priorityName(t)) bits.push(priorityName(t) + ' priority');
  if (dueLabel(t)) bits.push('due ' + dueLabel(t));
  if (t.timeEstimate) bits.push('est ' + formatDuration(t.timeEstimate));
  return (t.isDone ? '[x] ' : '') + t.title + (bits.length ? ' (' + bits.join(', ') + ')' : '');
}

function habitInfo(c) {
  var today = store.todayStr();
  var value = (c.countOnDay && c.countOnDay[today]) || 0;
  var timed = c.type === 'StopWatch';
  var goal = c.streakMinValue || 1;
  return {
    id: c.id,
    title: c.title,
    timed: timed,
    value: value,
    goal: goal,
    done: value >= goal,
    streak: c.isTrackStreaks === false ? 0 : store.habitStreak(c),
    progress: timed ? formatDuration(value) + '/' + formatDuration(goal) : value + '/' + goal
  };
}

function listHabits(state) {
  return habits(state).map(habitInfo).sort(function (a, b) { return a.title.localeCompare(b.title); });
}

function listProjects(state) {
  var open = {};
  tasks(state).forEach(function (t) {
    if (!t.isDone && !t.parentId && !t.__inBacklog) open[t.projectId] = (open[t.projectId] || 0) + 1;
  });
  return projects(state).map(function (p) { return { id: p.id, title: p.title, open: open[p.id] || 0 }; })
    .sort(function (a, b) { return a.title.localeCompare(b.title); });
}

function summary(state) {
  var today = store.todayStr();
  var out = { open: 0, done: 0, overdue: 0, remainingMs: 0, workedMs: 0 };
  tasks(state).forEach(function (t) {
    var leaf = !(t.subTaskIds && t.subTaskIds.length);
    if (leaf) out.workedMs += (t.timeSpentOnDay && t.timeSpentOnDay[today]) || 0;
    if (isOverdue(t)) out.overdue++;
    if (!isToday(t)) return;
    if (t.isDone) out.done++;
    else {
      out.open++;
      out.remainingMs += Math.max(0, (t.timeEstimate || 0) - (t.timeSpent || 0));
    }
  });
  return out;
}

module.exports = {
  TODAY_TAG_ID: TODAY_TAG_ID,
  InputError: InputError,
  findProject: findProject,
  findTag: findTag,
  findTask: findTask,
  findHabit: findHabit,
  tags: tags,
  dayStr: dayStr,
  timeStr: timeStr,
  parseDay: parseDay,
  parseTime: parseTime,
  taskDay: taskDay,
  isToday: isToday,
  formatDuration: formatDuration,
  priorityName: priorityName,
  parsePriority: parsePriority,
  projectName: projectName,
  dueLabel: dueLabel,
  queryTasks: queryTasks,
  taskLine: taskLine,
  habitInfo: habitInfo,
  listHabits: listHabits,
  listProjects: listProjects,
  summary: summary
};
