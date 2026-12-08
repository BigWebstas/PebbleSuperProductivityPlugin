// Writes the plugin block of package.json from the action and source definitions.
'use strict';
const fs = require('fs');
const path = require('path');
const { ACTIONS } = require('../src/lib/actions.js');
const { SOURCES } = require('../src/lib/sources.js');

const PERMISSIONS = [
  { name: 'ReadTasks', label: 'Read your tasks, projects and habits', kind: 'read' },
  { name: 'ChangeTasks', label: 'Add and change tasks and habits', kind: 'write' },
  { name: 'DeleteTasks', label: 'Delete tasks', kind: 'dangerous' }
];

function pluginBlock() {
  const groups = new Map();
  for (const s of SOURCES) {
    groups.set(s.category + '/' + s.item, {
      category: s.category,
      items: [s.item],
      properties: s.properties,
      supportsMultiple: s.multiple,
      suggestedRefreshIntervalSec: s.interval,
      callerPermissions: s.permission ? [s.permission] : []
    });
  }
  return {
    description: 'Tasks, projects and habits from your Super Productivity SuperSync server: list, add, schedule, complete, track time and check off habits.',
    script: 'dist/plugin.js',
    definesPermissions: PERMISSIONS,
    sources: [...groups.values()],
    actions: ACTIONS.map((a) => ({
      name: a.name,
      description: a.description,
      parameters: a.parameters,
      targets: [a.habits ? 'habits/habit' : a.notes ? 'notes/configured' : a.name === 'create_reminder' ? 'reminders/list' : 'tasks/today'],
      destructive: !!a.destructive,
      requiresConfirmation: !!a.destructive,
      callerPermissions: a.permission ? [a.permission] : []
    }))
  };
}

if (require.main === module) {
  const file = path.join(__dirname, '..', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  pkg.pebble.plugin = pluginBlock();
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
}
module.exports = { pluginBlock };
