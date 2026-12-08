// Every action the plugin offers: its manifest entry and its implementation.
// `npm run manifest` copies the manifest half into package.json.
//
// Each run(engine, args, storage) returns { text, changes? }. Changes are
// shaped like Super Productivity's own NgRx actions (task-shared.actions.ts,
// planner.actions.ts, simple-counter.actions.ts), because other clients replay
// them through those reducers.
'use strict';

var m = require('./model.js');
var store = require('./vendor/task-store.js');
var pins = require('./pins.js');

var TASK_SOURCES = ['tasks/today', 'tasks/summary', 'projects/project'];
var HABIT_SOURCES = ['habits/habit'];
var TIMER_KEY = 'sp_timer';
var MAX_TIMER_MS = 18 * 3600000;

// ---------------- parameter helpers ----------------

function str(description, extra) { return Object.assign({ type: 'string', description: description }, extra); }
function num(description, extra) { return Object.assign({ type: 'number', description: description }, extra); }
function bool(description) { return { type: 'boolean', description: description }; }
function list(description) { return { type: 'array', items: { type: 'string' }, description: description }; }
function params(properties, required) {
  return { type: 'object', properties: properties, required: required || [], additionalProperties: false };
}

var TASK = str('Task name (or part of it) or task id.');
var HABIT = str('Habit name (or part of it) or habit id.');
var PROJECT = str('Project name or id. "Inbox" is the default project.');
var DAY = 'today, tomorrow, a weekday name, +3d, +2w or YYYY-MM-DD';
var PRIORITY = str('high, medium, low or none.', { enum: ['high', 'medium', 'low', 'none'] });
var LIMIT = num('Maximum number of lines to return (default 15, max 50).', { minimum: 1, maximum: 50 });

// ---------------- change builders ----------------

function change(actionType, entityType, entityId, actionPayload, opType) {
  return { actionType: actionType, entityType: entityType, entityId: entityId, actionPayload: actionPayload, opType: opType || 'UPD' };
}
function updateTask(id, changes) {
  return change('[Task Shared] updateTask', 'TASK', id, { task: { id: id, changes: changes } });
}
// The task as other clients expect it (TaskWithSubTasks), minus local flags.
function wireTask(state, t) {
  var copy = Object.assign({}, t);
  delete copy.__inBacklog;
  copy.subTaskIds = copy.subTaskIds || [];
  copy.tagIds = copy.tagIds || [];
  copy.subTasks = copy.subTaskIds.map(function (id) { return state.task[id]; }).filter(Boolean).map(function (sub) {
    var s = Object.assign({}, sub);
    delete s.__inBacklog;
    return s;
  });
  return copy;
}
function plainTask(state, t) {
  var copy = wireTask(state, t);
  delete copy.subTasks;
  return copy;
}

function newTask(engine, title, projectId, extra) {
  return Object.assign({
    id: engine.newId('task'),
    title: title,
    projectId: projectId,
    subTaskIds: [],
    tagIds: [],
    timeSpentOnDay: {},
    timeSpent: 0,
    timeEstimate: 0,
    isDone: false,
    created: Date.now(),
    attachments: []
  }, extra);
}

function addTaskChange(task, isBacklog) {
  return change('[Task Shared] addTask', 'TASK', task.id, {
    task: task,
    workContextId: task.projectId,
    workContextType: 'PROJECT',
    isAddToBacklog: !!isBacklog,
    isAddToBottom: false,
    isIgnoreShortSyntax: true
  }, 'CRT');
}

function required(value, what) {
  var s = String(value === undefined || value === null ? '' : value).trim();
  if (!s) throw m.InputError('Missing ' + what);
  return s;
}

function minutesToMs(minutes, what) {
  if (!(minutes >= 0 && minutes <= 10080)) throw m.InputError(what + ' must be between 0 and 10080 minutes');
  return Math.round(minutes * 60000);
}

function tagIdsFor(state, names) {
  return (names || []).map(function (n) { return m.findTag(state, n).id; });
}

// The settings page's default tags and priority, applied to new top-level
// tasks. Tags deleted since they were chosen are skipped.
function defaultTags(engine) {
  var known = engine.state.tag || {};
  return (engine.prefs.defaultTagIds || []).filter(function (id) { return known[id] && id !== m.TODAY_TAG_ID; });
}
function withPriority(task, priority) {
  if (priority) task.priority = priority;
  return task;
}

function addTask(engine, a) {
  var state = engine.state;
  var title = required(a.title, 'title');
  var parent = a.parent ? m.findTask(state, a.parent) : null;
  if (parent && parent.parentId) throw m.InputError('"' + parent.title + '" is already a subtask; subtasks cannot be nested');
  if (parent && (a.project || a.tags || a.backlog)) throw m.InputError('A subtask takes its project and tags from its parent');

  var extra = {};
  var notes = String(a.notes || '').trim();
  if (notes) extra.notes = notes;
  var estimate = a.estimate_minutes !== undefined ? a.estimate_minutes : engine.prefs.defaultEstimateMin;
  extra.timeEstimate = minutesToMs(Number(estimate || 0), 'estimate_minutes');
  if (a.deadline) extra.deadlineDay = m.parseDay(a.deadline);

  // Default due day: only for a plain add, never for subtasks or backlog.
  var due = a.due || (a.time ? 'today' : (!parent && !a.backlog && engine.prefs.defaultDue === 'today' ? 'today' : ''));
  if (due && due !== 'none') {
    var day = m.parseDay(due);
    if (a.time) extra.dueWithTime = m.parseTime(day, a.time);
    else extra.dueDay = day;
  }

  var task, projectName, changes;
  if (parent) {
    task = newTask(engine, title, parent.projectId, Object.assign(extra, { parentId: parent.id }));
    if (a.priority) withPriority(task, m.parsePriority(a.priority));
    projectName = 'under ' + parent.title;
    changes = [change('[Task] Add SubTask', 'TASK', task.id, { task: task, parentId: parent.id, isIgnoreShortSyntax: true }, 'CRT')];
  } else {
    var project = m.findProject(state, a.project || engine.prefs.defaultProjectId);
    if (a.backlog && !(state.project[project.id] || {}).isEnableBacklog) {
      throw m.InputError('Project "' + project.title + '" has no backlog enabled');
    }
    // Explicit tags replace the defaults; an empty list means no tags.
    extra.tagIds = a.tags ? tagIdsFor(state, a.tags) : defaultTags(engine);
    task = withPriority(newTask(engine, title, project.id, extra),
      a.priority ? m.parsePriority(a.priority) : engine.prefs.defaultPriority);
    projectName = 'to ' + project.title + (a.backlog ? ' backlog' : '');
    changes = [addTaskChange(task, a.backlog)];
  }
  var label = m.dueLabel(task);
  return { text: 'Added "' + title + '" ' + projectName + (label ? ', due ' + label : ''), changes: changes };
}

function setDone(engine, a, done) {
  var t = m.findTask(engine.state, a.task);
  if (!!t.isDone === done) return { text: '"' + t.title + '" is already ' + (done ? 'done' : 'open') };
  return {
    text: (done ? 'Completed' : 'Reopened') + ' "' + t.title + '"',
    changes: [updateTask(t.id, { isDone: done, doneOn: done ? Date.now() : undefined })]
  };
}

function logTimeChange(taskId, date, duration) {
  return change('[TimeTracking] Sync time spent', 'TASK', taskId, { taskId: taskId, date: date, duration: duration });
}

function requireLeaf(t) {
  if (t.subTaskIds && t.subTaskIds.length) throw m.InputError('"' + t.title + '" has subtasks; track time on one of them');
}

// Ends the running timer, if any: { change, text } or null.
function stopTimer(engine, storage) {
  var timer = JSON.parse(storage.getItem(TIMER_KEY) || 'null');
  if (!timer) return null;
  var t = engine.state.task[timer.taskId];
  var elapsed = Math.min(MAX_TIMER_MS, Date.now() - timer.since);
  if (!t || elapsed < 1000) return { text: 'Timer discarded', change: null };
  return {
    text: 'Stopped "' + t.title + '" after ' + m.formatDuration(elapsed),
    change: logTimeChange(t.id, store.todayStr(), elapsed)
  };
}

function setHabit(habit, day, value) {
  var today = store.todayStr();
  if (day === today) {
    return change('[SimpleCounter] Set SimpleCounter Counter Today', 'SIMPLE_COUNTER', habit.id, { id: habit.id, newVal: value, today: day });
  }
  return change('[Simple Counter] Set SimpleCounter Counter For Date', 'SIMPLE_COUNTER', habit.id, { id: habit.id, date: day, newVal: value });
}

function habitResult(habit, day, value) {
  var goal = habit.streakMinValue || 1;
  var timed = habit.type === 'StopWatch';
  var progress = timed ? m.formatDuration(value) + ' of ' + m.formatDuration(goal) : value + ' of ' + goal;
  return habit.title + ': ' + progress + (value >= goal ? ' (done)' : '') + (day === store.todayStr() ? '' : ' on ' + day);
}

function habitOn(engine, a) {
  var habit = m.findHabit(engine.state, a.habit);
  var day = a.date ? m.parseDay(a.date) : store.todayStr();
  if (day > store.todayStr()) throw m.InputError('Habits cannot be logged in the future');
  return { habit: habit, day: day, value: (habit.countOnDay && habit.countOnDay[day]) || 0 };
}

function bulletList(header, lines, limit, empty) {
  if (!lines.length) return empty;
  var max = Math.min(50, Math.max(1, limit || 15));
  var out = header + '\n' + lines.slice(0, max).map(function (l) { return '- ' + l; }).join('\n');
  return lines.length > max ? out + '\n...and ' + (lines.length - max) + ' more' : out;
}

// ---------------- definitions ----------------

var READ = 'ReadTasks';
var WRITE = 'ChangeTasks';
var DELETE = 'DeleteTasks';

var ACTIONS = [
  // ---- reading ----
  {
    name: 'list_tasks', permission: READ, readOnly: true,
    description: 'List tasks. With no arguments: today\'s open tasks. Filter by view, project, tag or search text.',
    parameters: params({
      view: str('today, overdue, upcoming, backlog, open (all unfinished) or done. Defaults to today, or open when filtering by project, tag or query.', { enum: ['today', 'overdue', 'upcoming', 'backlog', 'open', 'done'] }),
      project: PROJECT,
      tag: str('Tag name or id.'),
      query: str('Words to find in the title or notes.'),
      include_done: bool('Also show finished tasks.'),
      limit: LIMIT
    }),
    run: function (engine, a) {
      var r = m.queryTasks(engine.state, { view: a.view, project: a.project, tag: a.tag, query: a.query, includeDone: a.include_done });
      var scope = (r.project ? ' in ' + r.project.title : '') + (r.tag ? ' tagged ' + r.tag.title : '') + (a.query ? ' matching "' + a.query + '"' : '');
      return {
        text: bulletList(
          r.tasks.length + ' ' + r.view + ' task' + (r.tasks.length === 1 ? '' : 's') + scope + ':',
          r.tasks.map(function (t) { return m.taskLine(engine.state, t, { hideProject: !!r.project }); }),
          a.limit,
          'No ' + r.view + ' tasks' + scope + '.')
      };
    }
  },
  {
    name: 'get_task', permission: READ, readOnly: true,
    description: 'Show one task\'s details: project, dates, time, tags, notes and subtasks.',
    parameters: params({ task: TASK }, ['task']),
    run: function (engine, a) {
      var s = engine.state;
      var t = m.findTask(s, a.task);
      var lines = [(t.isDone ? '[done] ' : '') + t.title, 'Project: ' + (m.projectName(s, t) || 'none')];
      if (m.priorityName(t)) lines.push('Priority: ' + m.priorityName(t));
      if (m.dueLabel(t)) lines.push('Due: ' + m.dueLabel(t));
      if (t.deadlineDay) lines.push('Deadline: ' + t.deadlineDay);
      lines.push('Time: ' + m.formatDuration(t.timeSpent) + ' spent' + (t.timeEstimate ? ' of ' + m.formatDuration(t.timeEstimate) : ''));
      var tagNames = (t.tagIds || []).map(function (id) { return s.tag && s.tag[id] && s.tag[id].title; }).filter(Boolean);
      if (tagNames.length) lines.push('Tags: ' + tagNames.join(', '));
      (t.subTaskIds || []).forEach(function (id) {
        if (s.task[id]) lines.push((s.task[id].isDone ? '[x] ' : '[ ] ') + s.task[id].title);
      });
      if (t.notes) lines.push('Notes: ' + t.notes.slice(0, 1000));
      return { text: lines.join('\n') };
    }
  },
  {
    name: 'list_projects', permission: READ, readOnly: true,
    description: 'List projects with their open task counts.',
    parameters: params({ limit: LIMIT }),
    run: function (engine, a) {
      var rows = m.listProjects(engine.state).map(function (p) { return p.title + ' (' + p.open + ' open)'; });
      return { text: bulletList('Projects:', rows, a.limit || 50, 'No projects.') };
    }
  },
  {
    name: 'list_tags', permission: READ, readOnly: true,
    description: 'List tags.',
    parameters: params({}),
    run: function (engine) {
      var rows = m.tags(engine.state).map(function (t) { return t.title; }).sort();
      return { text: bulletList('Tags:', rows, 50, 'No tags.') };
    }
  },
  {
    name: 'list_habits', permission: READ, readOnly: true,
    description: 'List habits with today\'s progress and streaks.',
    parameters: params({ pending_only: bool('Only habits not yet done today.') }),
    run: function (engine, a) {
      var rows = m.listHabits(engine.state)
        .filter(function (h) { return !a.pending_only || !h.done; })
        .map(function (h) {
          return (h.done ? '[x] ' : '[ ] ') + h.title + ' ' + h.progress + (h.streak ? ', streak ' + h.streak : '');
        });
      return { text: bulletList('Habits today:', rows, 50, a.pending_only ? 'All habits are done today.' : 'No habits.') };
    }
  },
  {
    name: 'daily_summary', permission: READ, readOnly: true,
    description: 'Summarise today: open, done and overdue tasks, time worked, time left and habits.',
    parameters: params({}),
    run: function (engine, a, storage) {
      var s = m.summary(engine.state);
      var habits = m.listHabits(engine.state);
      var lines = [
        s.open + ' open today, ' + s.done + ' done, ' + s.overdue + ' overdue',
        'Worked ' + m.formatDuration(s.workedMs) + ', about ' + m.formatDuration(s.remainingMs) + ' left',
        'Habits: ' + habits.filter(function (h) { return h.done; }).length + ' of ' + habits.length + ' done'
      ];
      var timer = JSON.parse(storage.getItem(TIMER_KEY) || 'null');
      var t = timer && engine.state.task[timer.taskId];
      if (t) lines.push('Timer running on "' + t.title + '" for ' + m.formatDuration(Date.now() - timer.since));
      return { text: lines.join('\n') };
    }
  },

  // ---- tasks ----
  {
    name: 'add_task', permission: WRITE,
    description: 'Add a task or subtask, optionally to a specific project with tags, a due date and time, an estimate, a deadline and notes.',
    parameters: params({
      title: str('Task title.', { minLength: 1 }),
      project: PROJECT,
      parent: str('Make this a subtask of the named task.'),
      due: str('Day to work on it: ' + DAY + ', or "none".'),
      time: str('Time of day for the due date, HH:MM or 3pm.'),
      deadline: str('Deadline: ' + DAY + '.'),
      estimate_minutes: num('Time estimate in minutes.', { minimum: 0 }),
      tags: list('Existing tag names. Replaces the default tags.'),
      priority: PRIORITY,
      notes: str('Notes.'),
      backlog: bool('Put it in the project backlog.')
    }, ['title']),
    run: addTask
  },
  {
    name: 'complete_task', permission: WRITE,
    description: 'Mark a task done.',
    parameters: params({ task: TASK }, ['task']),
    run: function (engine, a, storage) {
      var r = setDone(engine, a, true);
      // Finishing the task being timed saves its time.
      var timer = JSON.parse(storage.getItem(TIMER_KEY) || 'null');
      var t = m.findTask(engine.state, a.task);
      if (r.changes && timer && timer.taskId === t.id) {
        var stopped = stopTimer(engine, storage);
        if (stopped && stopped.change) r.changes.unshift(stopped.change);
        r.text += ' (timer stopped)';
        r.after = function () { storage.removeItem(TIMER_KEY); };
      }
      return r;
    }
  },
  {
    name: 'reopen_task', permission: WRITE,
    description: 'Mark a finished task as not done.',
    parameters: params({ task: TASK }, ['task']),
    run: function (engine, a) { return setDone(engine, a, false); }
  },
  {
    name: 'update_task', permission: WRITE,
    description: 'Change a task\'s title, notes, priority, estimate or deadline.',
    parameters: params({
      task: TASK,
      title: str('New title.'),
      notes: str('Replace the notes.'),
      append_notes: str('Add a line to the end of the notes.'),
      priority: PRIORITY,
      estimate_minutes: num('New time estimate in minutes.', { minimum: 0 }),
      deadline: str('Deadline: ' + DAY + ', or "none" to clear.')
    }, ['task']),
    run: function (engine, a) {
      var t = m.findTask(engine.state, a.task);
      var changes = {};
      if (a.title !== undefined) changes.title = required(a.title, 'title');
      if (a.notes !== undefined) changes.notes = String(a.notes);
      if (a.append_notes) {
        var base = changes.notes !== undefined ? changes.notes : t.notes || '';
        changes.notes = (base ? base + '\n' : '') + a.append_notes;
      }
      if (a.priority !== undefined) changes.priority = m.parsePriority(a.priority);
      if (a.estimate_minutes !== undefined) changes.timeEstimate = minutesToMs(a.estimate_minutes, 'estimate_minutes');
      if (a.deadline !== undefined) {
        changes.deadlineDay = a.deadline === 'none' ? null : m.parseDay(a.deadline);
        changes.deadlineWithTime = null;
      }
      if (!Object.keys(changes).length) throw m.InputError('Nothing to change');
      return { text: 'Updated "' + (changes.title || t.title) + '"', changes: [updateTask(t.id, changes)] };
    }
  },
  {
    name: 'schedule_task', permission: WRITE,
    description: 'Plan a task for a day (and optionally a time), or unschedule it.',
    parameters: params({
      task: TASK,
      due: str(DAY + ', or "none" to unschedule.'),
      time: str('Time of day, HH:MM or 3pm.')
    }, ['task']),
    run: function (engine, a) {
      var s = engine.state;
      var t = m.findTask(s, a.task);
      if (!a.due && !a.time) throw m.InputError('Give a due day, a time, or due "none"');
      if (a.due === 'none') {
        return { text: 'Unscheduled "' + t.title + '"', changes: [change('[Task Shared] unscheduleTask', 'TASK', t.id, { id: t.id, isSkipToast: true })] };
      }
      var day = m.parseDay(a.due || 'today');
      var changes = [];
      if (a.time) {
        var at = m.parseTime(day, a.time);
        changes.push(change(t.dueWithTime ? '[Task Shared] reScheduleTaskWithTime' : '[Task Shared] scheduleTaskWithTime', 'TASK', t.id,
          { task: plainTask(s, t), dueWithTime: at, isMoveToBacklog: false }));
      } else if (day === store.todayStr()) {
        var plan = change('[Task Shared] planTasksForToday', 'TASK', t.id, { taskIds: [t.id], today: day, parentTaskMap: {}, isShowSnack: false });
        plan.entityIds = [t.id];
        changes.push(plan);
      } else {
        changes.push(change('[Planner] Plan Task for Day', 'PLANNER', t.id, { task: plainTask(s, t), day: day, isShowSnack: false }));
      }
      // Scheduled work leaves the backlog, as in the app.
      if (t.__inBacklog) {
        changes.push(change('[Project] Move Task from backlog to regular', 'TASK', t.id,
          { taskId: t.id, afterTaskId: null, workContextId: t.projectId, src: 'BACKLOG', target: 'UNDONE' }, 'MOV'));
      }
      return { text: 'Scheduled "' + t.title + '" for ' + day + (a.time ? ' at ' + a.time : ''), changes: changes };
    }
  },
  {
    name: 'move_task', permission: WRITE,
    description: 'Move a task to another project, or into or out of its project\'s backlog.',
    parameters: params({ task: TASK, project: PROJECT, backlog: bool('true: move to the backlog. false: move out of it.') }, ['task']),
    run: function (engine, a) {
      var s = engine.state;
      var t = m.findTask(s, a.task);
      if (t.parentId) throw m.InputError('Subtasks move with their parent task');
      var changes = [];
      var said = [];
      var projectId = t.projectId;
      var inBacklog = !!t.__inBacklog;
      if (a.project) {
        var project = m.findProject(s, a.project);
        if (project.id !== projectId) {
          changes.push(change('[Task Shared] moveToOtherProject', 'TASK', t.id, { task: wireTask(s, t), targetProjectId: project.id }));
          projectId = project.id;
          inBacklog = false;
          said.push('to ' + project.title);
        }
      }
      if (a.backlog !== undefined && a.backlog !== inBacklog) {
        if (a.backlog && !(s.project[projectId] || {}).isEnableBacklog) throw m.InputError('That project has no backlog enabled');
        var payload = { taskId: t.id, afterTaskId: null, workContextId: projectId };
        if (!a.backlog) Object.assign(payload, { src: 'BACKLOG', target: 'UNDONE' });
        changes.push(change(a.backlog ? '[Project] Move Task from regular to backlog' : '[Project] Move Task from backlog to regular',
          'TASK', t.id, payload, 'MOV'));
        said.push(a.backlog ? 'into the backlog' : 'out of the backlog');
      }
      if (!a.project && a.backlog === undefined) throw m.InputError('Give a project or a backlog value');
      return { text: changes.length ? 'Moved "' + t.title + '" ' + said.join(', ') : '"' + t.title + '" is already there', changes: changes };
    }
  },
  {
    name: 'tag_task', permission: WRITE,
    description: 'Add or remove existing tags on a task.',
    parameters: params({ task: TASK, add: list('Tag names to add.'), remove: list('Tag names to remove.') }, ['task']),
    run: function (engine, a) {
      var t = m.findTask(engine.state, a.task);
      var before = t.tagIds || [];
      var drop = tagIdsFor(engine.state, a.remove);
      var next = before.filter(function (id) { return drop.indexOf(id) === -1; });
      tagIdsFor(engine.state, a.add).forEach(function (id) { if (next.indexOf(id) === -1) next.push(id); });
      if (next.join() === before.join()) return { text: 'Tags on "' + t.title + '" are unchanged' };
      return { text: 'Updated tags on "' + t.title + '"', changes: [updateTask(t.id, { tagIds: next })] };
    }
  },
  {
    name: 'log_time', permission: WRITE,
    description: 'Add time worked to a task.',
    parameters: params({ task: TASK, minutes: num('Minutes worked.', { exclusiveMinimum: 0 }), date: str('Day worked: today (default), yesterday or YYYY-MM-DD.') }, ['task', 'minutes']),
    run: function (engine, a) {
      var t = m.findTask(engine.state, a.task);
      requireLeaf(t);
      var ms = minutesToMs(a.minutes, 'minutes');
      if (!ms) throw m.InputError('minutes must be more than 0');
      var day = a.date ? m.parseDay(a.date) : store.todayStr();
      return { text: 'Logged ' + m.formatDuration(ms) + ' on "' + t.title + '"', changes: [logTimeChange(t.id, day, ms)] };
    }
  },
  {
    name: 'snooze_task', permission: WRITE,
    description: 'Move a task\'s due time to a number of minutes from now (default 10).',
    parameters: params({ task: TASK, minutes: num('Minutes from now, 1 to 1440. Default 10.', { minimum: 1, maximum: 1440 }) }, ['task']),
    run: function (engine, a) {
      var minutes = a.minutes === undefined ? 10 : Number(a.minutes);
      if (!(minutes >= 1 && minutes <= 1440)) throw m.InputError('minutes must be between 1 and 1440');
      // Whole minutes, as the app's time picker gives.
      var at = Math.ceil((Date.now() + minutes * 60000) / 60000) * 60000;
      var scheduled = ACTIONS.filter(function (x) { return x.name === 'schedule_task'; })[0]
        .run(engine, { task: a.task, due: m.dayStr(new Date(at)), time: m.timeStr(at) });
      scheduled.text = scheduled.text.replace(/^Scheduled/, 'Snoozed').replace(/ for .*/, ' for ' + minutes + ' minutes (until ' + m.timeStr(at) + ')');
      return scheduled;
    }
  },
  {
    name: 'start_timer', permission: WRITE,
    description: 'Start timing a task. A timer already running is stopped and its time saved.',
    parameters: params({ task: TASK }, ['task']),
    run: function (engine, a, storage) {
      var t = m.findTask(engine.state, a.task);
      requireLeaf(t);
      var previous = stopTimer(engine, storage);
      return {
        text: (previous ? previous.text + '. ' : '') + 'Started timing "' + t.title + '"',
        changes: previous && previous.change ? [previous.change] : [],
        after: function () { storage.setItem(TIMER_KEY, JSON.stringify({ taskId: t.id, since: Date.now() })); }
      };
    }
  },
  {
    name: 'stop_timer', permission: WRITE,
    description: 'Stop the running timer and add its time to the task.',
    parameters: params({}),
    run: function (engine, a, storage) {
      var r = stopTimer(engine, storage);
      if (!r) return { text: 'No timer is running' };
      return { text: r.text, changes: r.change ? [r.change] : [], after: function () { storage.removeItem(TIMER_KEY); } };
    }
  },
  {
    name: 'delete_task', permission: DELETE, destructive: true,
    description: 'Permanently delete a task and its subtasks. Needs the exact title or id.',
    parameters: params({ task: str('Exact task title or id.') }, ['task']),
    run: function (engine, a) {
      var t = m.findTask(engine.state, a.task, true);
      return { text: 'Deleted "' + t.title + '"', changes: [change('[Task Shared] deleteTask', 'TASK', t.id, { task: wireTask(engine.state, t) }, 'DEL')] };
    }
  },

  // ---- habits ----
  {
    name: 'check_habit', permission: WRITE, habits: true,
    description: 'Mark a habit done for the day (raises it to its goal).',
    parameters: params({ habit: HABIT, date: str('today (default), yesterday or YYYY-MM-DD.') }, ['habit']),
    run: function (engine, a) {
      var h = habitOn(engine, a);
      var goal = h.habit.streakMinValue || 1;
      if (h.value >= goal) return { text: 'Already done. ' + habitResult(h.habit, h.day, h.value) };
      return { text: habitResult(h.habit, h.day, goal), changes: [setHabit(h.habit, h.day, goal)] };
    }
  },
  {
    name: 'uncheck_habit', permission: WRITE, habits: true,
    description: 'Clear a habit\'s progress for the day.',
    parameters: params({ habit: HABIT, date: str('today (default), yesterday or YYYY-MM-DD.') }, ['habit']),
    run: function (engine, a) {
      var h = habitOn(engine, a);
      if (!h.value) return { text: 'Nothing to clear. ' + habitResult(h.habit, h.day, 0) };
      return { text: habitResult(h.habit, h.day, 0), changes: [setHabit(h.habit, h.day, 0)] };
    }
  },
  {
    name: 'log_habit', permission: WRITE, habits: true,
    description: 'Count a habit: add (or subtract) an amount, or set an exact value. Timed habits use minutes.',
    parameters: params({
      habit: HABIT,
      amount: num('Count to add; negative subtracts. Default 1.'),
      value: num('Set the day\'s total to exactly this (a count, or minutes for timed habits).', { minimum: 0 }),
      minutes: num('Minutes to add to a timed habit.'),
      date: str('today (default), yesterday or YYYY-MM-DD.')
    }, ['habit']),
    run: function (engine, a) {
      var h = habitOn(engine, a);
      var timed = h.habit.type === 'StopWatch';
      var unit = timed ? 60000 : 1;
      if (a.minutes !== undefined && !timed) throw m.InputError('"' + h.habit.title + '" counts times, not minutes');
      var next;
      if (a.value !== undefined) next = a.value * unit;
      else {
        var delta = timed ? (a.minutes !== undefined ? a.minutes : a.amount) : a.amount;
        if (delta === undefined) {
          if (timed) throw m.InputError('How many minutes?');
          delta = 1;
        }
        next = h.value + delta * unit;
      }
      next = Math.max(0, Math.round(next));
      if (next === h.value) return { text: habitResult(h.habit, h.day, h.value) };
      return { text: habitResult(h.habit, h.day, next), changes: [setHabit(h.habit, h.day, next)] };
    }
  },

  // ---- destinations (reminders and notes) ----
  {
    name: 'create_reminder', permission: null,
    description: 'Create a Super Productivity task with an optional due time and reminder. instanceId from reminders/list picks the project.',
    parameters: params({
      title: str('Reminder title.', { minLength: 1 }),
      due_iso: str('Due instant, ISO-8601.', { format: 'date-time' }),
      timezone: str('IANA time zone of due_iso.'),
      notify_before_ms: { type: 'integer', minimum: 0, description: 'Remind this long before the due time.' },
      instanceId: str('Project id from reminders/list; omit for the default project.')
    }, ['title']),
    run: function (engine, a) {
      var title = required(a.title, 'title');
      var project = m.findProject(engine.state, a.instanceId || engine.prefs.defaultProjectId);
      var extra = {};
      if (a.due_iso) {
        var at = Date.parse(a.due_iso);
        if (isNaN(at)) throw m.InputError('due_iso is not a valid date');
        extra.dueWithTime = at;
        extra.remindAt = at - (a.notify_before_ms || 0);
      } else {
        extra.dueDay = store.todayStr();
      }
      extra.tagIds = defaultTags(engine);
      var task = withPriority(newTask(engine, title, project.id, extra), engine.prefs.defaultPriority);
      return { text: 'Reminder "' + title + '" added to ' + project.title + ', due ' + m.dueLabel(task), changes: [addTaskChange(task)] };
    }
  },
  {
    name: 'create_note', permission: null, notes: true,
    description: 'Save a note in Super Productivity, pinned to today, or in a project.',
    parameters: params({ text: str('Note text.', { minLength: 1 }), project: PROJECT }, ['text']),
    run: function (engine, a) {
      var content = required(a.text, 'text');
      var project = a.project ? m.findProject(engine.state, a.project) : null;
      var now = Date.now();
      var note = { id: engine.newId('note'), content: content, projectId: project ? project.id : null, isPinnedToToday: !project, created: now, modified: now };
      return {
        text: 'Note saved' + (project ? ' in ' + project.title : ''),
        changes: [change('[Note] Add Note', 'NOTE', note.id, { note: note, isPreventFocus: true }, 'CRT')]
      };
    }
  },

  // ---- notifications ----
  {
    name: 'notify', permission: READ, readOnly: true, needsHost: true,
    description: 'Show a notification on the watch with buttons: tasks due today or overdue (Done) or habits still to do (Check).',
    parameters: params({ kind: str('tasks (default) or habits.', { enum: ['tasks', 'habits'] }) }),
    run: function (engine, a, storage, host) {
      var n = pins.notification(engine.state, a.kind || 'tasks', Date.now());
      if (!n) return { text: a.kind === 'habits' ? 'No habits left to do' : 'No tasks due' };
      host.notify(n.notification);
      return { text: 'Notification sent with ' + n.buttons + ' button' + (n.buttons === 1 ? '' : 's') };
    }
  },

  // ---- maintenance ----
  {
    name: 'sync', permission: READ, readOnly: true, forceSync: true,
    description: 'Fetch the latest changes from SuperSync now and report sync status.',
    parameters: params({}),
    run: function (engine) {
      var s = engine.status();
      return {
        text: 'Synced to operation ' + s.lastSeq + (s.pendingUploads ? ', ' + s.pendingUploads + ' change(s) waiting to upload' : ''),
        changes: []
      };
    }
  }
];

function refreshedFor(action) {
  if (action.habits) return HABIT_SOURCES;
  if (action.notes) return [];
  if (action.forceSync) return TASK_SOURCES.concat(HABIT_SOURCES);
  return TASK_SOURCES;
}

// Runs one action against a live engine. Returns { text, refreshed }.
async function runAction(engine, name, args, storage, host) {
  var action = ACTIONS.filter(function (x) { return x.name === name; })[0];
  if (!action) throw m.InputError('Unknown action ' + name);
  var a = args || {};
  var missing = action.parameters.required.filter(function (k) { return a[k] === undefined || a[k] === ''; });
  if (missing.length) throw m.InputError('Missing ' + missing.join(', '));

  // Writes always pull first so they act on current data; reads accept a copy
  // under 30 s old. 8 s leaves room to upload inside the host's 20 s limit.
  var sync = await engine.refresh(action.forceSync ? 15000 : 8000, action.readOnly && !action.forceSync ? 30000 : 0);
  if (action.needsHost && !(host && host.notify)) throw m.InputError('Notifications are not available here');
  var result = action.run(engine, a, storage, host);
  var queued = false;
  if (result.changes && result.changes.length) queued = (await engine.commit(result.changes)).queued;
  if (result.after) result.after();

  var text = result.text;
  if (queued) text += ' (saved on the phone; will upload when SuperSync is reachable)';
  if (sync.stale) text += ' (data may be out of date: ' + sync.stale + ')';
  var changed = (result.changes && result.changes.length) || action.forceSync;
  // Keep timeline pins in step with what just changed.
  if (host && host.insert) {
    try { pins.syncPins(host, storage, engine.state, engine.prefs, Date.now()); } catch (e) { console.warn('pin sync failed: ' + e.message); }
  }
  return { text: text, refreshed: changed ? refreshedFor(action) : [] };
}

module.exports = { ACTIONS: ACTIONS, runAction: runAction };
