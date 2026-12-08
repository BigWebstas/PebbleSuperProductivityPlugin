# Super Productivity plugin for Pebble

A [Pebble plugin](https://developer.repebble.com/guides/plugins/preview/) (runs
in the Pebble phone app, nothing is installed on the watch) that talks to your
[Super Productivity](https://super-productivity.com) **SuperSync** server,
including end-to-end encrypted accounts. Other apps, watchfaces and Pebble
features use it through its actions and data sources.

Needs the Pebble mobile app 2.0.0 or later.

## Install

```sh
npm run build      # writes build/super-productivity-plugin.pbw (needs node and python3; no Pebble SDK)
npm test           # about 3 minutes: it runs real Argon2id key derivations
```

Open the `.pbw` on your phone (or `pebble install --phone <ip>`), allow its
permissions, then open its settings: enter the server URL, access token and
sync password and tap **Save and sync**. Keep the page open until it says
Synced. The first sync of a large encrypted account can take several minutes.

## Actions

Names of tasks, projects, tags and habits can be partial; if several match, the
reply lists them. Days accept `today`, `tomorrow`, a weekday, `+3d`, `+2w` or
`YYYY-MM-DD`.

| Action | Arguments (**required**) |
|---|---|
| `list_tasks` | view (today, overdue, upcoming, backlog, open, done), project, tag, query, include_done, limit |
| `get_task` | **task** |
| `list_projects`, `list_tags`, `daily_summary` | |
| `list_habits` | pending_only |
| `add_task` | **title**, project, parent (makes a subtask), due, time, deadline, estimate_minutes, tags, priority, notes, backlog |
| `complete_task`, `reopen_task` | **task** |
| `update_task` | **task**, title, notes, append_notes, priority, estimate_minutes, deadline |
| `schedule_task` | **task**, due (`none` unschedules), time |
| `move_task` | **task**, project, backlog |
| `tag_task` | **task**, add, remove |
| `log_time` | **task**, **minutes**, date |
| `start_timer` / `stop_timer` | **task** / none |
| `delete_task` | **task** (exact title or id) |
| `check_habit`, `uncheck_habit` | **habit**, date |
| `log_habit` | **habit**, amount, value, minutes, date |
| `create_reminder` | **title**, due_iso, timezone, notify_before_ms, instanceId |
| `create_note` | **text**, project |
| `snooze_task` | **task**, minutes (default 10) |
| `notify` | kind (`tasks` or `habits`) |
| `sync` | |

The settings page sets a default project, due day, estimate, priority
(`high`, `medium`, `low`) and tags. Default priority and tags apply to new
top-level tasks and reminders, not subtasks; tags given in a request replace the
default tags. Priority needs Super Productivity 19.2.0 or later.

`create_reminder` and `create_note` let you pick Super Productivity as a
reminder or note destination in the Pebble app.

## Timeline pins and notifications

Turn on **Pins for timed tasks** in the settings and every unfinished task with
a due time in the next 36 hours gets a timeline pin. Open the pin (or tap More
on its reminder) for **Done**, **In 1 hour**, **Next day** and **Start timer**
buttons. Snoozing counts from when you press the button, not from the due time. You can set the reminder to fire up to 30 minutes early. Set a **habit
reminder time** to get a daily pin listing the habits still to do, with a
**Check** button for each (up to 6).

The `notify` action shows a notification with buttons straight away: **Done**
for each task due today or overdue (up to 5), or **Check** for each pending
habit. Call it from a watchapp, or any other place that can run plugin actions.

**Running timer.** While a timer started with `start_timer` is running, a pin
shows the task and the start time, with **Stop & save** and **Done** buttons
(Done also saves the time). It only knows timers started from this plugin,
because Super Productivity doesn't sync which task is being tracked. The pin
shows when the timer started, not a ticking clock.

**Voice quick-add.** Turn on the "Add a task" pin for a pin with **Speak a
task** and **Speak for tomorrow** buttons. Dictate a title, or pick one of the
quick replies you list in the settings, and it is added with your default
project, tags and priority. The pin sits at 23:59 each day, so it is near the
end of the day's timeline.

Turn on **Notify me when a timed task is due** to get a notification with the
same buttons, plus a **Snooze** button (5 to 30 minutes, set in the settings; 10 by default), for each timed task that came due in the last 15 minutes
(at most 3 at a time, once per task). Nothing runs at the due time itself, so
this fires on the plugin's next run, for example the next 60 second poll while
a watchface is watching. The pin's own reminder still fires exactly on time.

Pins are added, changed and removed when the plugin runs: after any action, when
a source is read, and after a sync. The plugin has no background timer, so a pin
for a task created on your computer shows up the next time something wakes the
plugin. This needs the `Timeline` and `ShowNotifications` permissions, which the
Pebble app asks for the first time they are used.

Calling an action from a watchapp or watchface's PebbleKit JS (the UUID is in
`package.json`):

```js
const reply = await Pebble.invokeAction({
  plugin: '<uuid>', action: 'add_task',
  args: { title: 'Buy bulbs', project: 'Home', due: 'tomorrow' }
});
console.log(reply.ok ? reply.text : reply.message);
```

## Data sources

`tasks/today`, `tasks/summary`, `habits/habit`, `projects/project`,
`reminders/list`, `reminders/configured`, `notes/configured`.

## Live sync

The Pebble app has no push channel or background timer for plugins. It polls a
source at its declared interval while something is watching it, such as a
watchface or complication that uses the plugin's data. The task, habit and
summary sources now poll every 60 seconds, and each poll asks the server for
new changes. When a poll finds changes made elsewhere, the plugin also wakes
the other sources straight away and updates the timeline pins. With nothing
watching, nothing polls: the plugin updates when an action runs or you open
its settings.

## Limits

- The Pebble app gives each request 20 seconds and starts the plugin from
  scratch. If the plugin is far behind, or a new device's encryption key would
  take too long to derive, replies say the data may be out of date: open the
  settings and tap **Sync now**.
- Changes made while the server is unreachable are queued and sent on the next
  request. The plugin does not run in the background to retry by itself.
- A change the server rejects as conflicting is reported, not retried.
- A running timer is local to this plugin; other devices see the time only
  after `stop_timer`.
- Projects, tags and habits cannot be created, renamed or deleted here.
- Avoid running actions while the settings page is syncing.
- Credentials and derived keys are in the plugin's secure storage. The synced
  task data is cached unencrypted in the plugin's local storage on the phone.

## Layout and licence

`src/lib/` holds the sync engine, queries, actions and sources;
`src/lib/vendor/` is copied from
[PebbleSuperProductivity](https://github.com/BigWebstas/PebbleSuperProductivity)
(commit c9d0d49; the only change is a secure random source in
`supersync-client.js`). GPL-3.0, like that project. After editing action or
source definitions, `npm run build` updates the manifest in `package.json`.
