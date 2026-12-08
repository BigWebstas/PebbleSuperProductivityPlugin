// End to end through the built script. One account is shared by the tests in
// order, because each first sync costs real Argon2id time.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createServer, createPhone, seed, PASSWORD } = require('./host.js');
const { pluginBlock } = require('../scripts/manifest.js');

const server = createServer();
const desk = seed(server);
const phone = createPhone(server, desk.crypto);

// Runs an action that must succeed and returns its reply plus what it uploaded.
async function act(name, args) {
  const before = server.ops.length;
  const reply = await phone.action(name, args);
  assert.equal(reply.ok, true, name + ': ' + reply.message);
  return { ...reply, ops: phone.uploaded(before) };
}

test('package.json matches the action and source definitions', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.deepEqual(pkg.pebble.plugin, JSON.parse(JSON.stringify(pluginBlock())));
});

test('before setup, actions ask for sign-in', async () => {
  const reply = await phone.action('list_tasks');
  assert.equal(reply.code, 'AUTH_REQUIRED');
});

test('a wrong password is reported and applies nothing', async () => {
  const other = createPhone(server, desk.crypto);
  const reply = await other.setUp({ password: 'wrong' });
  assert.match(reply.error, /decrypt/);
  assert.equal(other.local.getItem('sp_ready'), null);
});

test('settings-page sync, paged, without echoing secrets', async () => {
  server.pageSize = 3;
  const reply = await phone.setUp();
  server.pageSize = 500;
  assert.equal(reply.error, undefined);
  assert.equal(reply.status.ready, true);
  assert.equal(Object.keys(phone.state().task).length, 3);
  assert.doesNotMatch(JSON.stringify(reply), /good-token|correct horse/);
});

test('listing: today, project, overdue, search', async () => {
  assert.match((await act('list_tasks')).text, /^2 today tasks:\n(.*\n)?.*Write report/s);
  assert.match((await act('list_tasks', { project: 'work' })).text, /Review report/);
  assert.match((await act('list_tasks', { view: 'overdue' })).text, /1 overdue task:\n- Review report/);
  assert.doesNotMatch((await act('list_tasks', { query: 'dishes' })).text, /report/);
  assert.match((await act('list_projects')).text, /Work \(2 open\)/);
  assert.match((await act('daily_summary')).text, /2 open today, 0 done, 1 overdue/);
});

test('add_task goes to the named project with tags, due time and estimate', async () => {
  const { ops, text, refreshed } = await act('add_task', { title: 'Buy bulbs', project: 'home', tags: ['urgent'], due: 'tomorrow', time: '3pm', estimate_minutes: 15 });
  assert.match(text, /to Home Chores, due tomorrow 15:00/);
  assert.ok(refreshed.includes('tasks/today'));
  assert.equal(ops.length, 1);
  assert.equal(ops[0].actionType, '[Task Shared] addTask');
  assert.equal(ops[0].isPayloadEncrypted, true);
  const t = ops[0].data.task;
  assert.deepEqual([t.projectId, t.tagIds, t.timeEstimate, t.dueDay], ['p-home', ['tag-urgent'], 900000, undefined]);
  assert.equal(new Date(t.dueWithTime).getHours(), 15);
});

test('subtask, ambiguity, unknown names and missing arguments', async () => {
  const sub = await act('add_task', { title: 'Outline', parent: 'write report' });
  assert.equal(sub.ops[0].actionType, '[Task] Add SubTask');
  assert.equal(sub.ops[0].data.parentId, 't-report');
  const ambiguous = await phone.action('complete_task', { task: 'report' });
  assert.equal(ambiguous.code, 'INVALID_ARGS');
  assert.match(ambiguous.message, /Write report.*Review report|Review report.*Write report/);
  assert.equal((await phone.action('add_task', { title: 'x', project: 'nope' })).code, 'INVALID_ARGS');
  assert.equal((await phone.action('complete_task', {})).code, 'INVALID_ARGS');
});

test('complete, reopen, update', async () => {
  const done = await act('complete_task', { task: 'wash' });
  assert.equal(done.ops[0].data.task.changes.isDone, true);
  assert.equal(phone.state().task['t-dishes'].isDone, true);
  assert.equal((await act('complete_task', { task: 't-dishes' })).ops.length, 0);
  await act('reopen_task', { task: 't-dishes' });
  assert.equal(phone.state().task['t-dishes'].isDone, false);
  await act('update_task', { task: 't-dishes', append_notes: 'use the blue sponge', deadline: '+2d' });
  assert.equal(phone.state().task['t-dishes'].deadlineDay, desk.day(2));
});

test('schedule, move and tag use the upstream action shapes', async () => {
  let r = await act('schedule_task', { task: 't-review', due: 'today' });
  assert.deepEqual([r.ops[0].actionType, r.ops[0].entityIds], ['[Task Shared] planTasksForToday', ['t-review']]);
  r = await act('schedule_task', { task: 't-review', due: '+3d' });
  assert.deepEqual([r.ops[0].actionType, r.ops[0].entityType, r.ops[0].data.day], ['[Planner] Plan Task for Day', 'PLANNER', desk.day(3)]);
  r = await act('schedule_task', { task: 't-review', due: 'none' });
  assert.equal(r.ops[0].data.id, 't-review');
  r = await act('move_task', { task: 'write report', project: 'home' });
  assert.equal(r.ops[0].data.task.projectId, 'p-work', 'payload carries the task as it was');
  assert.equal(r.ops[0].data.task.subTasks.length, 1);
  assert.equal(r.ops[0].data.targetProjectId, 'p-home');
  assert.equal((await phone.action('move_task', { task: 'write report', backlog: true })).code, 'INVALID_ARGS');
  await act('move_task', { task: 'write report', project: 'work', backlog: true });
  assert.equal(phone.state().task['t-report'].__inBacklog, true);
  await act('tag_task', { task: 't-review', add: ['urgent'] });
  assert.deepEqual(phone.state().task['t-review'].tagIds, ['tag-urgent']);
});

test('delete needs an exact name and sends the whole task', async () => {
  assert.equal((await phone.action('delete_task', { task: 'wash' })).code, 'INVALID_ARGS');
  const r = await act('delete_task', { task: 'Wash dishes' });
  assert.deepEqual([r.ops[0].opType, r.ops[0].data.task.id, r.ops[0].data.task.projectId], ['DEL', 't-dishes', 'p-home']);
  assert.equal(phone.state().task['t-dishes'], undefined);
});

test('habits: log, check, timed, uncheck, past days', async () => {
  assert.match((await act('log_habit', { habit: 'water' })).text, /1 of 3/);
  const checked = await act('check_habit', { habit: 'water' });
  assert.equal(checked.ops[0].data.newVal, 3);
  assert.deepEqual([...checked.refreshed], ['habits/habit']);
  assert.match((await act('log_habit', { habit: 'reading', minutes: 25 })).text, /25m of 20m \(done\)/);
  assert.match((await act('list_habits', { pending_only: true })).text, /All habits are done/);
  const past = await act('check_habit', { habit: 'water', date: 'yesterday' });
  assert.equal(past.ops[0].actionType, '[Simple Counter] Set SimpleCounter Counter For Date');
  await act('uncheck_habit', { habit: 'water' });
  assert.equal(phone.state().simpleCounter['h-water'].countOnDay[desk.day(0)], 0);
});

test('time spent is not counted twice when our own op syncs back', async () => {
  await act('log_time', { task: 't-review', minutes: 10 });
  await act('sync');
  await act('sync');
  assert.equal(phone.state().task['t-review'].timeSpent, 600000);
});

test('timer records elapsed time', async () => {
  await act('start_timer', { task: 't-review' });
  phone.local.setItem('sp_timer', JSON.stringify({ taskId: 't-review', since: Date.now() - 300000 }));
  const r = await act('stop_timer');
  assert.equal(r.ops[0].actionType, '[TimeTracking] Sync time spent');
  assert.ok(r.ops[0].data.duration >= 300000);
  assert.match((await act('stop_timer')).text, /No timer/);
});

test('reminder and note destinations', async () => {
  const at = new Date(Date.now() + 86400000).toISOString();
  const r = await act('create_reminder', { title: 'Call mum', due_iso: at, notify_before_ms: 600000, instanceId: 'p-home' });
  assert.equal(r.ops[0].data.task.remindAt, Date.parse(at) - 600000);
  const n = await act('create_note', { text: 'Idea', project: 'work' });
  assert.deepEqual([n.ops[0].entityType, n.ops[0].data.note.projectId], ['NOTE', 'p-work']);
});

test('changes made elsewhere are picked up before acting', async () => {
  desk.task('t-new', 'From desktop', 'p-work', { dueDay: desk.day(0) });
  // Reads may reuse a copy under 30 s old.
  assert.match((await act('list_tasks', { query: 'desktop' })).text, /No open tasks/);
  phone.local.setItem('sp_synced_at', '0');
  assert.match((await act('list_tasks', { query: 'desktop' })).text, /1 open task/);
});

test('offline changes are queued and sent in order', async () => {
  server.offline = true;
  const before = server.ops.length;
  const first = await act('add_task', { title: 'Offline one' });
  assert.match(first.text, /will upload when SuperSync is reachable/);
  await act('complete_task', { task: 'Offline one' });
  assert.equal(server.ops.length, before);
  server.offline = false;
  await act('sync');
  assert.deepEqual(phone.uploaded(before).map((o) => o.opType), ['CRT', 'UPD']);
});

test('a rejected change is reported and not kept', async () => {
  server.reject = 'CONFLICT_CONCURRENT';
  const reply = await phone.action('complete_task', { task: 'From desktop' });
  server.reject = null;
  assert.equal(reply.ok, false);
  assert.match(reply.message, /CONFLICT_CONCURRENT/);
  assert.equal(phone.state().task['t-new'].isDone, false);
});

test('default tags and priority apply to new tasks and reminders', async () => {
  const reply = await phone.config({
    type: 'save', baseUrl: 'https://sync.example', password: 'correct horse',
    prefs: { defaultPriority: 3, defaultTagIds: ['tag-urgent', 'tag-gone'] }
  });
  assert.equal(reply.error, undefined);
  assert.equal(reply.status.ready, true, 'saving preferences keeps the synced cache');
  assert.deepEqual(JSON.parse(JSON.stringify(reply.tags)), [{ id: 'tag-urgent', title: 'urgent' }]);
  const added = async (name, args) => (await act(name, args)).ops[0].data.task;
  let t = await added('add_task', { title: 'Defaulted' });
  assert.deepEqual([t.priority, t.tagIds], [3, ['tag-urgent']]);
  t = await added('create_reminder', { title: 'Reminded' });
  assert.deepEqual([t.priority, t.tagIds], [3, ['tag-urgent']]);
  t = await added('add_task', { title: 'Overridden', priority: 'low', tags: [] });
  assert.deepEqual([t.priority, t.tagIds], [1, []]);
  t = await added('add_task', { title: 'Plain', priority: 'none' });
  assert.equal('priority' in t, false);
  t = await added('add_task', { title: 'Child', parent: 'Defaulted' });
  assert.deepEqual([t.priority, t.tagIds], [undefined, []]);
  assert.match((await act('get_task', { task: 'Defaulted' })).text, /Priority: high/);
  await act('update_task', { task: 'Defaulted', priority: 'medium' });
  assert.match((await act('list_tasks', { query: 'Defaulted' })).text, /medium priority/);
  assert.equal((await phone.action('add_task', { title: 'x', priority: 'urgent' })).code, 'INVALID_ARGS');
});

test('timeline pins and notifications carry working buttons', async () => {
  const saved = await phone.config({ type: 'save', baseUrl: 'https://sync.example', password: PASSWORD, prefs: { pinsTasks: true, pinLeadMin: 10, habitTime: '09:00' } });
  assert.ok(!saved.error, saved.error);
  const { pins } = phone.timeline;
  const due = new Date(Date.now() + 3 * 3600000);
  const pad = (n) => String(n).padStart(2, '0');
  const day = `${due.getFullYear()}-${pad(due.getMonth() + 1)}-${pad(due.getDate())}`;
  const added = await act('add_task', { title: 'Pin me', due: day, time: `${pad(due.getHours())}:${pad(due.getMinutes())}` });
  const pin = pins['sp-task-' + added.ops[0].entityId];
  assert.ok(pin, 'a pin is added with the task');
  assert.equal(pin.layout.title, 'Pin me');
  assert.equal(new Date(pin.time).getTime(), Math.floor(due.getTime() / 60000) * 60000);
  assert.equal(pin.reminders.length, 1);
  assert.equal(Date.parse(pin.time) - Date.parse(pin.reminders[0].time), 600000);
  assert.deepEqual(pin.actions.map((a) => a.action), ['complete_task', 'snooze_task', 'schedule_task', 'start_timer']);

  // A button runs the same action the pin was built for.
  const later = pin.actions[1];
  const moved = await act(later.action, later.args);
  assert.ok(moved.ops.length);
  const newTime = new Date(phone.state().task[added.ops[0].entityId].dueWithTime);
  // "In 1 hour" counts from the press, not from the old due time.
  assert.ok(Math.abs(newTime.getTime() - (Date.now() + 3600000)) < 120000);
  assert.ok(Date.parse(pins['sp-task-' + added.ops[0].entityId].time) === newTime.getTime(), 'pin moves with the task');

  const habitPin = Object.values(pins).find((p) => p.id.startsWith('sp-habits-'));
  assert.ok(habitPin, 'a habit pin is added while habits are pending');
  assert.ok(habitPin.actions.every((a) => a.action === 'check_habit'));
  await act(habitPin.actions[0].action, habitPin.actions[0].args);

  const done = pin.actions[0];
  await act(done.action, done.args);
  assert.equal(pins['sp-task-' + added.ops[0].entityId], undefined, 'a finished task loses its pin');

  // Unchanged pins are not sent again.
  const before = phone.timeline.deleted.length;
  await act('list_tasks');
  assert.equal(phone.timeline.deleted.length, before);

  const n = await act('notify', { kind: 'tasks' });
  assert.match(n.text, /Notification sent with \d+ button/);
  const sent = phone.timeline.notifications.at(-1);
  assert.equal(sent.layout.type, 'genericNotification');
  assert.ok(sent.actions.length >= 1 && sent.actions.length <= 5);
  assert.ok(sent.actions.every((a) => a.action === 'complete_task'));
  const h = await act('notify', { kind: 'habits' });
  assert.ok(/Notification sent|No habits/.test(h.text));
  await phone.config({ type: 'save', baseUrl: 'https://sync.example', password: PASSWORD, prefs: {} });
});

test('a source poll picks up changes made elsewhere and wakes the other sources', async () => {
  phone.local.setItem('sp_synced_at', String(Date.now() - 120000));
  desk.task('t-live', 'Added live', 'p-work', { dueDay: desk.day(0) });
  phone.timeline.refreshed.length = 0;
  const reply = await phone.source('tasks', 'today');
  assert.ok(reply.ok);
  assert.ok(phone.state().task['t-live'], 'the new task was pulled by the poll');
  assert.equal(phone.timeline.refreshed.length, 1);
  assert.ok(!phone.timeline.refreshed[0].includes('tasks/today'));
  assert.ok(phone.timeline.refreshed[0].includes('habits/habit'));
  // A poll right after finds nothing new and wakes nobody.
  phone.timeline.refreshed.length = 0;
  await phone.source('tasks', 'today');
  assert.equal(phone.timeline.refreshed.length, 0);
});

test('a task that comes due while the plugin runs notifies once, with buttons', async () => {
  const save = (prefs) => phone.config({ type: 'save', baseUrl: 'https://sync.example', password: PASSWORD, prefs });
  await save({ notifyDue: true });
  const at = (offsetMs) => new Date(Date.now() + offsetMs);
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = (d) => ({ due: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, time: `${pad(d.getHours())}:${pad(d.getMinutes())}` });
  // Due two minutes ago (the minute is rounded down), one far in the future, one long past.
  const recent = (await act('add_task', { title: 'Just due', ...stamp(at(-120000)) })).ops[0].entityId;
  await act('add_task', { title: 'Later today', ...stamp(at(5 * 3600000)) });
  await act('add_task', { title: 'Long overdue', ...stamp(at(-3 * 3600000)) });
  const sent = phone.timeline.notifications.filter((n) => n.layout.title === 'Just due');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].layout.subtitle, 'Due now');
  assert.deepEqual(sent[0].actions.map((a) => a.title), ['Done', 'Snooze 10 min', 'In 1 hour', 'Next day', 'Start timer']);
  assert.equal(sent[0].actions[0].args.task, recent);
  // The snooze button reschedules from the moment it is pressed.
  const snooze = sent[0].actions[1];
  const snoozed = await act(snooze.action, snooze.args);
  assert.match(snoozed.text, /^Snoozed ".*" for 10 minutes \(until \d\d:\d\d\)/);
  assert.ok(Math.abs(phone.state().task[recent].dueWithTime - (Date.now() + 600000)) < 120000);
  assert.equal((await phone.action('snooze_task', { task: recent, minutes: 0 })).code, 'INVALID_ARGS');
  // The snoozed task is not due now, so it does not notify again.
  assert.equal(phone.timeline.notifications.filter((n) => n.layout.title === 'Just due').length, 1);
  await save({ notifyDue: true, snoozeMin: 0 });
  await act('add_task', { title: 'No snooze', ...stamp(at(-120000)) });
  assert.deepEqual(phone.timeline.notifications.filter((n) => n.layout.title === 'No snooze')[0].actions.map((a) => a.title), ['Done', 'In 1 hour', 'Next day', 'Start timer']);
  assert.ok(!phone.timeline.notifications.some((n) => ['Later today', 'Long overdue'].includes(n.layout.title)));
  // Running again does not repeat it.
  await act('list_tasks');
  await phone.source('tasks', 'today');
  assert.equal(phone.timeline.notifications.filter((n) => n.layout.title === 'Just due').length, 1);
  // Off means off.
  await save({});
  await act('add_task', { title: 'Quiet', ...stamp(at(-120000)) });
  assert.ok(!phone.timeline.notifications.some((n) => n.layout.title === 'Quiet'));
});

test('voice quick-add pin and running-timer pin', async () => {
  const save = (prefs) => phone.config({ type: 'save', baseUrl: 'https://sync.example', password: PASSWORD, prefs });
  const { pins } = phone.timeline;
  await save({ quickAdd: true, quickReplies: 'Call back, Buy milk' });
  await act('list_tasks');
  const quick = Object.values(pins).find((p) => p.id.startsWith('sp-quickadd-'));
  assert.ok(quick, 'quick-add pin');
  assert.deepEqual(quick.actions.map((x) => x.title), ['Speak a task', 'Speak for tomorrow']);
  assert.deepEqual(quick.actions[0].replies, ['Call back', 'Buy milk']);
  // The app puts what was said in the arg the button names.
  const speak = (button, said) => act(button.action, { ...button.args, [button.inputArg]: said });
  await speak(quick.actions[0], 'Voice test task');
  assert.equal(Object.values(phone.state().task).filter((t) => t.title === 'Voice test task').length, 1);
  await speak(quick.actions[1], 'Voice tomorrow task');
  assert.equal(Object.values(phone.state().task).find((t) => t.title === 'Voice tomorrow task').dueDay, desk.day(1));

  // A timer shows as a pin until it is stopped.
  await act('add_task', { title: 'Timed work' });
  await act('start_timer', { task: 'Timed work' });
  const timer = JSON.parse(phone.local.getItem('sp_timer'));
  assert.equal(pins['sp-timer'].layout.title, 'Timing: Timed work');
  assert.equal(pins['sp-timer'].duration, 720);
  assert.deepEqual(pins['sp-timer'].actions.map((x) => x.action), ['stop_timer', 'complete_task', 'add_task', 'add_task']);
  phone.local.setItem('sp_timer', JSON.stringify({ ...timer, since: Date.now() - 90000 }));
  // Done on the pin finishes the task and saves the time.
  const done = pins['sp-timer'].actions[1];
  const finished = await act(done.action, done.args);
  assert.match(finished.text, /timer stopped/);
  const logged = finished.ops.find((o) => o.actionType === '[TimeTracking] Sync time spent');
  assert.ok(logged && Math.abs(logged.data.duration - 90000) < 5000);
  assert.equal(phone.local.getItem('sp_timer'), null);
  assert.equal(pins['sp-timer'], undefined, 'the pin goes with the timer');

  // Turning a pin type off removes the pins it made.
  await save({});
  await phone.config({ type: 'sync' }); // the settings page syncs right after saving
  assert.equal(Object.values(pins).filter((p) => p.id.startsWith('sp-quickadd-')).length, 0);
  assert.equal((await phone.action('stop_timer')).text, 'No timer is running');
});

test('sources return instances', async () => {
  const today = await phone.source('tasks', 'today');
  assert.ok(today.instances.some((i) => i.properties.name.shortText.text === 'From desktop'));
  assert.equal((await phone.source('habits', 'habit', { limit: 1 })).instances.length, 1);
  assert.ok((await phone.source('tasks', 'summary')).instances[0].properties.open.numericValue.value >= 1);
  assert.ok((await phone.source('reminders', 'list')).instances.some((i) => i.instanceId === 'INBOX_PROJECT'));
  // The app shows "Connect" until it reads configured.boolean.value === true.
  for (const category of ['reminders', 'notes']) {
    assert.equal((await phone.source(category, 'configured')).instances[0].properties.configured.boolean.value, true);
  }
  assert.ok((await phone.source('projects', 'project')).instances.length);
  assert.equal((await phone.source('nope', 'nope')).code, 'PLUGIN_UNAVAILABLE');
});

test('an action does not start a key derivation it cannot finish', async () => {
  const other = require('../src/lib/vendor/supersync-client.js').createCrypto('correct horse');
  server.add({
    id: 'desk-newsalt', clientId: 'desktop2', opType: 'UPD', actionType: '[Task Shared] updateTask', entityType: 'TASK', entityId: 't-new',
    payload: other.encrypt({ actionPayload: { task: { id: 't-new', changes: { title: 'Renamed' } } }, entityChanges: [] }),
    isPayloadEncrypted: true, vectorClock: { desktop2: 1 }, timestamp: Date.now(), schemaVersion: 4
  });
  phone.local.setItem('sp_argon_ms', '60000');
  phone.local.setItem('sp_synced_at', '0');
  const slow = await act('list_tasks');
  assert.match(slow.text, /may be out of date/);
  assert.equal(phone.state().task['t-new'].title, 'From desktop');
  await phone.config({ type: 'sync' });
  assert.equal(phone.state().task['t-new'].title, 'Renamed');
});
