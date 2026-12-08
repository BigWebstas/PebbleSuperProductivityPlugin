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
| `sync` | |

The settings page sets a default project, due day, estimate, priority
(`high`, `medium`, `low`) and tags. Default priority and tags apply to new
top-level tasks and reminders, not subtasks; tags given in a request replace the
default tags. Priority needs Super Productivity 19.2.0 or later.

`create_reminder` and `create_note` let you pick Super Productivity as a
reminder or note destination in the Pebble app.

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
