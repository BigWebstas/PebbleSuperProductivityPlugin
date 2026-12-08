// Maintains a local cache of SuperSync entities (rebuilt by replaying
// operations) and derives the watch's task list from it.
//
// See the top-of-file comment in supersync-client.js for the operation
// field-name assumptions this replay logic depends on.
//
// TASK entity semantics, confirmed by decrypting a real account's full op
// history: this is a Redux action-replay log, not a flat CRUD op log.
// `op.opType` (CRT/UPD/...) doesn't tell you how to interpret the payload
// for TASK entities - `op.actionType` does, and each action type has its
// own bespoke `payload.actionPayload` shape, mirroring the app's actual
// NgRx actions (root-store/meta/task-shared.actions.ts,
// features/project/store/project.actions.ts) and their meta-reducers
// (root-store/meta/task-shared-meta-reducers/*) in the super-productivity
// GitHub repo.
//
// A task's dueDay/dueWithTime doesn't only change via TASK-entity ops.
// Scheduling a task through the desktop's Schedule dialog with no specific
// time (including its "Today" quick-access button - dialog-schedule-task.
// component.ts) dispatches PlannerActions.planTaskForDay/transferTask,
// synced under entityType 'PLANNER' (planner.actions.ts), even though the
// real task.reducer.ts's own `on(PlannerActions.planTaskForDay, ...)`
// handler sets task.dueDay directly - see applyPlannerAction below.
//
// getActiveTasks() returns every main task that is NOT sitting in a
// project's backlog - no date filtering. Confirmed against
// project.model.ts: backlog membership lives on the PROJECT entity
// (project.taskIds vs project.backlogTaskIds), not on the task itself, so
// it's tracked here as a synthetic task.__inBacklog flag, seeded from the
// SYNC_IMPORT project snapshot and kept up to date by the handful of
// "[Project] ... Backlog ..." move actions and the isAddToBacklog/
// isMoveToBacklog flags addTask/scheduleTaskWithTime/applyShortSyntax
// carry. (project.actions.ts also has several backlog *reorder* actions -
// moveProjectTask{Up,Down,ToTop,ToBottom,In}BacklogList - which only
// change position within the backlog, never membership, so they're
// deliberately not handled here.)
//
// Subtasks (task.parentId set) are never selected independently - a
// subtask is shown by riding along with its (visible) parent via the
// parent's subTaskIds, indented, regardless of the subtask's own
// isDone/backlog status.
//
// SYNC_IMPORT/BACKUP_IMPORT/REPAIR carry a full NgRx EntityState snapshot
// per feature slice (payload.task = { ids: [...], entities: {...} },
// payload.project likewise), also confirmed against the same real
// account, whose op history starts with exactly this op - without it, a
// task/project created before the visible history begins would only ever
// show whatever fields a later action happened to touch.
'use strict';

function dateToDateStr(d) {
  var mm = ('0' + (d.getMonth() + 1)).slice(-2);
  var dd = ('0' + d.getDate()).slice(-2);
  return d.getFullYear() + '-' + mm + '-' + dd;
}

// The "logical day" rollover: SP's globalConfig.misc.startOfNextDay(Time) - the
// clock time your day flips over (e.g. 4am). Minutes since midnight, 0 =
// midnight. Set from the replayed globalConfig (setStartOfNextDayFromState);
// every date-sensitive computation below derives its "now" from logicalNow().
var startOfNextDayMin = 0;
function setStartOfNextDayMin(min) {
  startOfNextDayMin = (typeof min === 'number' && isFinite(min) && min >= 0 && min < 1440)
    ? Math.floor(min) : 0;
}
function setStartOfNextDayFromState(state) {
  var misc = state && state.globalConfig && state.globalConfig.misc;
  if (misc) {
    var t = misc.startOfNextDayTime;
    var m = typeof t === 'string' && /^(\d{1,2}):(\d{2})$/.exec(t);
    if (m) {
      setStartOfNextDayMin((+m[1]) * 60 + (+m[2]));
      return;
    }
    var h = misc.startOfNextDay;
    if (typeof h === 'number' && h >= 0 && h <= 23) {
      setStartOfNextDayMin(h * 60);
      return;
    }
  }
  setStartOfNextDayMin(0);
}

// "now", shifted back by the rollover offset - its local calendar date is the
// logical day.
function logicalNow() {
  return new Date(Date.now() - startOfNextDayMin * 60000);
}

function todayStr() {
  return dateToDateStr(logicalNow());
}

function yesterdayStr() {
  var d = logicalNow();
  d.setDate(d.getDate() - 1);
  return dateToDateStr(d);
}

// dueWithTime is a ms timestamp (a task scheduled for a specific time of
// day). The real app enforces dueDay/dueWithTime as MUTUALLY EXCLUSIVE -
// setting one clears the other (task-shared-scheduling.reducer.ts) - so a
// todayOnly filter keyed on dueDay alone would miss a dueWithTime-only
// task entirely. The scheduled time is shifted by the same rollover offset
// (SP's isTodayWithOffset) so a 1am task with a 4am rollover still counts as
// "today".
function msIsToday(ms) {
  return dateToDateStr(new Date(ms - startOfNextDayMin * 60000)) === todayStr();
}

// Whole days from today to a task's deadline (negative = overdue, 0 = today),
// or undefined when it has none. deadlineDay ('YYYY-MM-DD') and deadlineWithTime
// (epoch ms) are mutually exclusive in the real model - handle either.
function taskDeadlineDays(t) {
  var day = t.deadlineDay ||
    (t.deadlineWithTime ? dateToDateStr(new Date(t.deadlineWithTime)) : null);
  return day ? diffInDays(todayStr(), day) : undefined;
}

// Same shape as taskDeadlineDays, for the task's own scheduled day instead
// of its deadline - dueDay/dueWithTime are the "planned date" desktop's
// group-by-planned-date mode buckets on. Mutually exclusive in the real
// model, same as deadlineDay/deadlineWithTime above.
function taskPlannedDays(t) {
  var day = t.dueDay ||
    (t.dueWithTime ? dateToDateStr(new Date(t.dueWithTime)) : null);
  return day ? diffInDays(todayStr(), day) : undefined;
}

// Short issue-tracker key for a task linked to an issue (Jira/GitHub/...). Jira
// etc. store the key itself in issueId ("PROJ-123"); GitHub/GitLab/Gitea store
// a plain number, shown as "#123". Story points, when set, follow as " 3p". A
// trailing "!" means the linked issue changed upstream (issueWasUpdated) - it's
// attached to the badge so it reads apart from the standalone "! 2d" deadline
// marker. Long/opaque ids (CalDAV uids) are dropped - no useful badge.
// undefined when the task has no issue.
function taskIssueKey(t) {
  if (!t || !t.issueId) {
    return undefined;
  }
  var id = String(t.issueId);
  var label = /^\d+$/.test(id) ? '#' + id : id;
  if (label.length > 13) {
    return undefined;
  }
  var pts = t.issuePoints;
  if (typeof pts === 'number' && isFinite(pts) && pts > 0) {
    label += ' ' + (Math.round(pts * 10) / 10) + 'p';
  }
  if (t.issueWasUpdated) {
    label += '!';
  }
  return label;
}

// Maps a task's issueType (SP's IssueProviderKey) to the small drawn-glyph
// category main.c knows how to render ahead of the issue-key text (1=git-host
// branch mark, 2=ticket mark, 3=calendar) - see ISSUE_SRC_* in main.c. Drawn
// even when taskIssueKey() above dropped the text badge (an ICAL/CalDAV uid is
// almost always > 13 chars), so a calendar-linked task still gets a marker.
// Confirmed against a live watch (2026-09-11): a Google-Calendar-via-iCal task
// carries issueType 'ICAL', not 'CALDAV' - both are mapped, uncertain which
// (if either) SP's native CalDAV provider actually sends.
// Unrecognized/absent issueType -> undefined (no icon) rather than a guess.
var ISSUE_SRC_BY_TYPE = {
  GITHUB: 1, GITLAB: 1, GITEA: 1,
  JIRA: 2, REDMINE: 2, OPEN_PROJECT: 2,
  CALDAV: 3, ICAL: 3,
};
function taskIssueSrc(t) {
  return (t && t.issueType && ISSUE_SRC_BY_TYPE[t.issueType]) || undefined;
}

// Desktop task.priority as the watch's code: 1 low / 2 medium / 3 high, 0 or
// absent = none. The desktop writes numbers but still reads the legacy
// 'low'/'medium'/'high' strings, and old data can hold either, so both decode.
// Mirrors the desktop's getTaskPriority.
var PRIORITY_BY_VALUE = { low: 1, medium: 2, high: 3, 1: 1, 2: 2, 3: 3 };
function taskPriorityCode(t) {
  return (t && PRIORITY_BY_VALUE[t.priority]) || undefined;
}

// state: { task: { [id]: {id, title, isDone, parentId?, projectId?,
//                          tagIds?, __inBacklog?, ...} },
//          project: { [id]: {id, title, ...} },
//          simpleCounter: { [id]: {id, title, isEnabled, type, countOnDay,
//                                   streakMinValue?, isTrackStreaks?, ...} },
//          note: { [id]: {id, projectId, isPinnedToToday, content, created,
//                          modified, ...} },
//          tag: { [id]: {id, title, ...} } }
function emptyState() {
  return {
    task: {}, project: {}, simpleCounter: {}, note: {}, tag: {}, taskRepeatCfg: {},
    metric: {}, timeTracking: { project: {}, tag: {} },
  };
}

function ensureCollection(state, entityType) {
  if (!state[entityType]) {
    state[entityType] = {};
  }
  return state[entityType];
}

function setInBacklog(tasks, id, val) {
  if (id && tasks[id]) {
    tasks[id].__inBacklog = val;
  }
}

// Like a plain replace, but carries the synthetic __inBacklog flag
// forward - real Task payloads never include it (we invented it), so a
// naive `tasks[id] = task` would silently drop whatever backlog state
// we'd tracked so far every time one of these full-snapshot actions fires.
function replaceTaskPreservingBacklog(tasks, task) {
  if (!task || !task.id) {
    return;
  }
  var prevInBacklog = tasks[task.id] ? tasks[task.id].__inBacklog : false;
  tasks[task.id] = task;
  tasks[task.id].__inBacklog = !!prevInBacklog;
}

function mergeTaskChanges(tasks, id, changes) {
  if (id) {
    tasks[id] = Object.assign({}, tasks[id], changes);
  }
}

function deleteTasks(tasks, ids) {
  (ids || []).forEach(function (id) { delete tasks[id]; });
}

// Mirrors removeTaskFromParentSideEffects in
// task-shared-crud.reducer.ts (just the subTaskIds splice - the real
// helper's time recalc doesn't affect anything the watch shows): drops
// `childId` from whichever task currently lists it in subTaskIds. Used by
// both convert actions so a re-parented task can't stay referenced by its
// old parent (which would otherwise keep rendering it as a nested row -
// twice, once a convertToMainTask also lists it at top level).
function detachFromParent(tasks, childId) {
  Object.keys(tasks).forEach(function (pid) {
    var sub = tasks[pid].subTaskIds;
    if (sub && sub.indexOf(childId) !== -1) {
      mergeTaskChanges(tasks, pid, { subTaskIds: sub.filter(function (s) { return s !== childId; }) });
    }
  });
}

// Inserts `childId` into `parentId`'s subTaskIds if absent, honoring the
// afterTaskId anchor the convert actions carry (moveItemAfterAnchor in the
// real reducer): null => prepend, a known id => right after it, anything
// else => append.
function attachToParent(tasks, parentId, childId, afterTaskId) {
  var parent = tasks[parentId];
  if (!parent) {
    return;
  }
  var sub = parent.subTaskIds || [];
  if (sub.indexOf(childId) !== -1) {
    return;
  }
  var next;
  if (!afterTaskId) {
    next = [childId].concat(sub);
  } else {
    var at = sub.indexOf(afterTaskId);
    next = at === -1 ? sub.concat([childId]) : sub.slice(0, at + 1).concat([childId], sub.slice(at + 1));
  }
  mergeTaskChanges(tasks, parentId, { subTaskIds: next });
}

function applyTaskAction(op, actionPayload, state) {
  var tasks = state.task;
  if (!actionPayload) {
    return;
  }
  switch (op.actionType) {
    case '[Task Shared] addTask':
      replaceTaskPreservingBacklog(tasks, actionPayload.task);
      if (actionPayload.task) {
        setInBacklog(tasks, actionPayload.task.id, !!actionPayload.isAddToBacklog);
      }
      break;

    // Mirrors on(addSubTask, ...) in tasks/store/task.reducer.ts. A subtask
    // is NOT created via addTask - it's its own '[Task] Add SubTask' action
    // ({ task, parentId }), dispatched both when a subtask is added by hand
    // and, crucially, once per subTaskTemplate when
    // task-repeat-cfg.service.ts materializes a recurring task's daily
    // instance. Without this case that action fell through to `default` and
    // was dropped entirely: the subtask entity never entered state.task and
    // its id never reached the parent's subTaskIds, so a recurring task with
    // subtasks (or any subtask added since the last full snapshot) showed on
    // the watch as just its bare parent row. The real reducer also forces
    // projectId to the parent's and tagIds to [], and (only for the very
    // first subtask, and only if the parent has none of its own) copies the
    // parent's timeEstimate/timeSpent down - that last part is skipped here
    // since it only nudges the "spent / estimate" subtitle, never whether a
    // row appears.
    case '[Task] Add SubTask': {
      var subTask = actionPayload.task;
      var subParentId = actionPayload.parentId;
      var subParent = subParentId && tasks[subParentId];
      if (subTask && subTask.id && subParent) {
        tasks[subTask.id] = Object.assign({}, subTask, {
          parentId: subParentId,
          projectId: subParent.projectId,
          tagIds: [],
        });
        setInBacklog(tasks, subTask.id, false);
        // Append (real reducer uses [...subTaskIds, task.id]), with the same
        // already-present guard it keeps for replayed/imported ids.
        var subParentIds = subParent.subTaskIds || [];
        if (subParentIds.indexOf(subTask.id) === -1) {
          mergeTaskChanges(tasks, subParentId, { subTaskIds: subParentIds.concat([subTask.id]) });
        }
      }
      break;
    }

    // NOT a full task snapshot - confirmed wrong by reading the actual
    // reducer (handleScheduleTaskWithTime in
    // task-shared-scheduling.reducer.ts): dueWithTime/remindAt are their
    // OWN top-level actionPayload fields, siblings of `task`, and the real
    // reducer only ever reads `task.id` from the task field itself
    // (taskAdapter.updateOne({ id: task.id, changes: { dueWithTime,
    // dueDay: undefined, remindAt } })) - a narrow merge onto the task
    // already in the store, not a replace. Whether actionPayload.task
    // happens to also carry a matching dueWithTime depends entirely on the
    // calling code and isn't guaranteed: task-repeat-cfg.service.ts's
    // recurring-task creation passes `task: taskWithTargetDates`, a
    // snapshot built BEFORE the schedule was computed, so it never has
    // dueWithTime - a previous version of this code did a full replace
    // with that task object and silently dropped the schedule entirely,
    // which is why a recurring task with a time never showed "@ ..." like
    // a normal scheduled task did. isMoveToBacklog mirrors
    // handleScheduleTaskWithTime's own backlog-move side effect.
    case '[Task Shared] scheduleTaskWithTime':
    case '[Task Shared] reScheduleTaskWithTime': {
      var schedId = actionPayload.task && actionPayload.task.id;
      if (schedId) {
        mergeTaskChanges(tasks, schedId, {
          dueWithTime: actionPayload.dueWithTime,
          dueDay: undefined,
          remindAt: actionPayload.remindAt,
        });
        if (actionPayload.isMoveToBacklog) {
          setInBacklog(tasks, schedId, true);
        }
      }
      break;
    }

    case '[Task Shared] restoreTask':
    case '[Task Shared] restoreDeletedTask':
      replaceTaskPreservingBacklog(tasks, actionPayload.task);
      break;

    case '[Task Shared] updateTask':
      if (actionPayload.task) {
        mergeTaskChanges(tasks, actionPayload.task.id, actionPayload.task.changes);
      }
      break;

    case '[Task Shared] updateTasks':
      (actionPayload.tasks || []).forEach(function (u) {
        mergeTaskChanges(tasks, u.id, u.changes);
      });
      break;

    // Mirrors handleMoveToOtherProject in project-shared.reducer.ts:
    // reassigns projectId on the task and every one of its subtasks (only
    // the parent moves between the two projects' own taskIds lists, but
    // ALL of them get the new projectId - subtasks are never independently
    // listed in a project's taskIds). Previously unhandled entirely, which
    // left a moved task's projectId stale here - showing under its old
    // project, or "No Project" if it never had one - even though the real
    // account has it correctly reassigned. Also clears __inBacklog: the
    // real reducer removes the moved tasks from the old project's
    // backlogTaskIds and never adds them to the new project's, so a move
    // always drops backlog membership regardless of where it started.
    case '[Task Shared] moveToOtherProject': {
      var movedTask = actionPayload.task;
      if (movedTask && movedTask.id && actionPayload.targetProjectId) {
        var movedIds = [movedTask.id].concat(movedTask.subTaskIds || []);
        movedIds.forEach(function (id) {
          mergeTaskChanges(tasks, id, { projectId: actionPayload.targetProjectId });
          setInBacklog(tasks, id, false);
        });
      }
      break;
    }

    // Mirrors handlePlanTasksForToday in task-shared-scheduling.reducer.ts:
    // sets dueDay to the target day and clears remindAt. Kept for its own
    // sake (dueDay is still real task state worth having correct) even
    // though it no longer drives the active-task filter.
    case '[Task Shared] planTasksForToday': {
      // Confirmed against the real handlePlanTasksForToday
      // (task-shared-scheduling.reducer.ts): besides setting dueDay, it
      // ALSO conditionally clears dueWithTime via shouldClearDueTimeForToday
      // (is-today.util.ts) - cleared unless the existing dueWithTime
      // already happens to land on today. Previously this case only ever
      // set dueDay, never touching a leftover dueWithTime - harmless if the
      // task had none, but taskIsPlannedForToday() checks dueWithTime
      // FIRST, so a task "Add to Today"'d while still carrying a stale
      // dueWithTime (any value not already today) stayed hidden from the
      // watch's Today Only filter forever, even though the desktop
      // correctly cleared it and showed the task normally.
      var today = actionPayload.today || todayStr();
      (actionPayload.taskIds || []).forEach(function (id) {
        if (tasks[id]) {
          var changes = { dueDay: today, remindAt: undefined };
          var existingDueWithTime = tasks[id].dueWithTime;
          if (existingDueWithTime && !msIsToday(existingDueWithTime)) {
            changes.dueWithTime = undefined;
          }
          mergeTaskChanges(tasks, id, changes);
        }
      });
      break;
    }

    // Mirrors handleUnScheduleTask: clears scheduling, or pins to today if
    // isLeaveInToday.
    case '[Task Shared] unscheduleTask': {
      var day = actionPayload.isLeaveInToday ? (actionPayload.today || todayStr()) : undefined;
      mergeTaskChanges(tasks, actionPayload.id, {
        dueDay: day,
        dueWithTime: undefined,
        remindAt: undefined,
      });
      break;
    }

    case '[Task Shared] deleteTask':
      if (actionPayload.task) {
        deleteTasks(tasks, [actionPayload.task.id]);
      }
      break;

    case '[Task Shared] deleteTasks':
      deleteTasks(tasks, actionPayload.taskIds);
      break;

    // Archived tasks leave the active view entirely, regardless of
    // backlog/due-date status.
    case '[Task Shared] moveToArchive':
      deleteTasks(tasks, (actionPayload.tasks || []).map(function (t) { return t.id; }));
      break;

    // Mirrors handleApplyShortSyntax in short-syntax-shared.reducer.ts: a
    // task's title can itself carry scheduling ("do the thing today" or
    // "at 3pm") and/or a backlog move, applied atomically alongside plain
    // field changes.
    case '[Task Shared] applyShortSyntax': {
      var scId = actionPayload.task && actionPayload.task.id;
      if (scId) {
        var scChanges = Object.assign({}, actionPayload.taskChanges);
        var info = actionPayload.schedulingInfo;
        if (info && info.dueWithTime) {
          scChanges.dueWithTime = info.dueWithTime;
          scChanges.dueDay = undefined;
        } else if (info && info.day) {
          scChanges.dueDay = info.day;
          scChanges.dueWithTime = undefined;
        }
        mergeTaskChanges(tasks, scId, scChanges);
        if (info && info.isMoveToBacklog) {
          setInBacklog(tasks, scId, true);
        }
      }
      break;
    }

    // Mirrors handleConvertToMainTask in task-shared-crud.reducer.ts:
    // promotes a subtask to a main task (clearing parentId, without which
    // it stays invisible to isMainTask() forever), optionally planning it
    // for today. The detachFromParent() call mirrors the reducer's own
    // removeTaskFromParentSideEffects: without it the former parent's
    // subTaskIds still lists this id, so pushTaskAndSubtasks() renders the
    // promoted task a SECOND time as a nested row under its old parent.
    case '[Task Shared] convertToMainTask': {
      var mainTask = actionPayload.task;
      if (mainTask && mainTask.id) {
        detachFromParent(tasks, mainTask.id);
        var mainChanges = { parentId: undefined };
        if (actionPayload.isPlanForToday && !mainTask.dueWithTime) {
          mainChanges.dueDay = actionPayload.today || todayStr();
        }
        mergeTaskChanges(tasks, mainTask.id, mainChanges);
      }
      break;
    }

    // Mirrors handleConvertToSubTask in task-shared-crud.reducer.ts
    // ({ taskId, targetParentId, afterTaskId }): demotes a task to a subtask
    // of targetParentId. Setting only parentId (as this used to) made the
    // task vanish from the watch entirely - isMainTask() now rejects it, but
    // nothing had added it to the target parent's subTaskIds, which is the
    // only place pushTaskAndSubtasks() looks for children. Now also inherits
    // the parent's projectId, clears dueDay, drops backlog membership, and
    // detaches from any previous parent - all per the real reducer.
    case '[Task Shared] convertToSubTask': {
      var cstId = actionPayload.taskId;
      var cstParentId = actionPayload.targetParentId;
      if (cstId && tasks[cstId] && cstParentId && tasks[cstParentId]) {
        detachFromParent(tasks, cstId);
        mergeTaskChanges(tasks, cstId, {
          parentId: cstParentId,
          projectId: tasks[cstParentId].projectId,
          dueDay: undefined,
        });
        setInBacklog(tasks, cstId, false);
        attachToParent(tasks, cstParentId, cstId, actionPayload.afterTaskId);
      }
      break;
    }

    // The following four, from project.actions.ts's "MOVE TASK ACTIONS"
    // section, change backlog *membership* (as opposed to the several
    // *reorder-within-backlog* actions there, which don't and are
    // deliberately not handled).
    case '[Project] Auto Move Task from regular to backlog':
    case '[Project] Move Task from regular to backlog':
      setInBacklog(tasks, actionPayload.taskId, true);
      break;

    case '[Project] Auto Move Task from backlog to regular':
    case '[Project] Move Task from backlog to regular':
      setInBacklog(tasks, actionPayload.taskId, false);
      break;

    // Confirmed against time-tracking.actions.ts/task.reducer.ts: the
    // payload is only { taskId, date, duration } - a DELTA in ms for that
    // calendar day, never the full timeSpentOnDay map - and the real
    // reducer applies it ADDITIVELY (tasks[id].timeSpentOnDay[date] =
    // (existing || 0) + duration) so concurrent contributions from other
    // clients aren't clobbered. timeSpent is just the sum across every day
    // in that map - recomputed here rather than tracked separately so it
    // can never drift from timeSpentOnDay. No-ops on a task we don't know
    // about yet, matching the real reducer's own no-op when the entity
    // isn't loaded (task.reducer.ts).
    case '[TimeTracking] Sync time spent': {
      var ttId = actionPayload.taskId;
      var ttDate = actionPayload.date;
      var ttDuration = actionPayload.duration;
      if (ttId && ttDate && typeof ttDuration === 'number' && tasks[ttId]) {
        var timeSpentOnDay = Object.assign({}, tasks[ttId].timeSpentOnDay);
        timeSpentOnDay[ttDate] = (timeSpentOnDay[ttDate] || 0) + ttDuration;
        var timeSpent = 0;
        Object.keys(timeSpentOnDay).forEach(function (d) { timeSpent += timeSpentOnDay[d]; });
        mergeTaskChanges(tasks, ttId, { timeSpentOnDay: timeSpentOnDay, timeSpent: timeSpent });
      }
      break;
    }

    default:
      // Reminders, Today-tag ordering, tags, deadlines, and other
      // TASK-entity actions don't affect
      // title/isDone/backlog-membership/timeSpent - nothing to do.
      break;
  }
}

// PLANNER-entity ops (planner.actions.ts) - separate from TASK-entity ops
// even though the desktop's own task.reducer.ts reacts to these by setting
// dueDay directly on the task. Confirmed live: a task scheduled via the
// Schedule dialog's plain date picker (or its "Today" quick-access button -
// dialog-schedule-task.component.ts's onQuickAccessClick/_planForDay, taken
// whenever no specific time is set) never appeared on the watch under
// Today Only despite showing "Planned for: Today" on desktop - the op is
// captured with entityType 'PLANNER'/actionType '[Planner] Plan Task for
// Day', which used to fall into applyOperation's generic flat-merge
// fallback (writing into state.planner, never touched by
// taskIsPlannedForToday) instead of updating task.dueDay the way the real
// task.reducer.ts's own `on(PlannerActions.planTaskForDay, ...)` does.
function applyPlannerAction(op, actionPayload, state) {
  var tasks = state.task;
  if (!actionPayload) {
    return;
  }
  switch (op.actionType) {
    // Mirrors task.reducer.ts's on(PlannerActions.planTaskForDay, ...).
    case '[Planner] Plan Task for Day': {
      var pId = actionPayload.task && actionPayload.task.id;
      if (pId) {
        mergeTaskChanges(tasks, pId, {
          dueDay: actionPayload.day,
          dueWithTime: undefined,
          remindAt: undefined,
        });
      }
      break;
    }

    // Mirrors handleTransferTask in planner-shared.reducer.ts (the drag-
    // and-drop reschedule in the Schedule/Planner week view) - same
    // dueDay-setting effect as Plan Task for Day, different trigger.
    case '[Planner] Transfer Task': {
      var trId = actionPayload.task && actionPayload.task.id;
      if (trId) {
        mergeTaskChanges(tasks, trId, {
          dueDay: actionPayload.newDay,
          dueWithTime: undefined,
        });
      }
      break;
    }

    default:
      // Upsert Planner Day/Move In List/Move Before Task only reorder -
      // no dueDay/membership effect to mirror.
      break;
  }
}

function applyProjectAction(op, actionPayload, state) {
  var projects = ensureCollection(state, 'project');
  if (!actionPayload) {
    return;
  }
  switch (op.actionType) {
    case '[Project] Add Project':
      if (actionPayload.project && actionPayload.project.id) {
        projects[actionPayload.project.id] = actionPayload.project;
      }
      break;

    case '[Project] Update Project':
      if (actionPayload.project && actionPayload.project.id) {
        projects[actionPayload.project.id] =
          Object.assign({}, projects[actionPayload.project.id], actionPayload.project.changes);
      }
      break;

    // No per-task payload here (just a projectId) - clear the flag for
    // every task currently attributed to that project instead.
    case '[Project] Move all backlog tasks to regular': {
      var tasks = state.task;
      Object.keys(tasks).forEach(function (id) {
        if (tasks[id] && tasks[id].projectId === actionPayload.projectId) {
          tasks[id].__inBacklog = false;
        }
      });
      break;
    }

    default:
      break;
  }
}

// The real app has no "project notes" field - a project has a *list* of
// separate Note entities (project.noteIds), entityType 'NOTE'
// (note.actions.ts/note.reducer.ts), riding the same generic op-log capture
// path TASK/PROJECT/SIMPLE_COUNTER do. The watch has no UI for a list of
// notes per project though - it treats a project's oldest Note (by
// `created`, see firstNoteForProject in index.js) as the one synthetic
// "project note" it shows/appends to, same "one note, view + append" shape
// task.notes already has. This just needs to replay the real Note entity
// faithfully; which note the watch picks is index.js's concern, not this
// replay's.
function applyNoteAction(op, actionPayload, state) {
  var notes = ensureCollection(state, 'note');
  if (!actionPayload) {
    return;
  }
  switch (op.actionType) {
    case '[Note] Add Note':
      if (actionPayload.note && actionPayload.note.id) {
        notes[actionPayload.note.id] = actionPayload.note;
      }
      break;

    case '[Note] Update Note':
      if (actionPayload.note && actionPayload.note.id) {
        notes[actionPayload.note.id] =
          Object.assign({}, notes[actionPayload.note.id], actionPayload.note.changes);
      }
      break;

    case '[Note] Delete Note':
      if (actionPayload.id) {
        delete notes[actionPayload.id];
      }
      break;

    case '[Note] Move to other project':
      if (actionPayload.note && actionPayload.note.id && actionPayload.targetProjectId) {
        notes[actionPayload.note.id] =
          Object.assign({}, notes[actionPayload.note.id], { projectId: actionPayload.targetProjectId });
      }
      break;

    default:
      // Update Note Order only reorders (todayOrder, or a project's own
      // note order) - nothing about title/content to mirror.
      break;
  }
}

// Resolves task.tagIds against the TAG entity collection replayed here
// (tag.actions.ts, entityType 'TAG' - same generic op-log capture path
// PROJECT/NOTE already use, no entity-specific meta-reducer). Only `title`
// is needed for the watch's read-only tags overlay - see main.c's
// show_tags_overlay/MSG_TASK_TAGS.
// Saved views = the desktop's BOARD entities (task-view-customizer's "Save as
// view"). state.board = { id: BoardCfg }. Panel edits address the panel's id,
// so they search the boards for the one holding it.
function applyBoardAction(op, actionPayload, state) {
  var boards = ensureCollection(state, 'board');
  if (!actionPayload) {
    return;
  }
  function withPanel(panelId, fn) {
    Object.keys(boards).forEach(function (bid) {
      var b = boards[bid];
      (b.panels || []).forEach(function (pn, i) {
        if (pn && pn.id === panelId) {
          b.panels[i] = fn(pn);
        }
      });
    });
  }
  switch (op.actionType) {
    case '[Boards] Add Board':
      if (actionPayload.board && actionPayload.board.id) {
        boards[actionPayload.board.id] = actionPayload.board;
      }
      break;
    case '[Boards] Update Board':
      if (actionPayload.id) {
        boards[actionPayload.id] = Object.assign({}, boards[actionPayload.id], actionPayload.updates);
      }
      break;
    case '[Boards] Remove Board':
      delete boards[actionPayload.id];
      break;
    case '[Boards] Update Panel Cfg':
      if (actionPayload.panelCfg) {
        withPanel(actionPayload.panelCfg.id, function () { return actionPayload.panelCfg; });
      }
      break;
    case '[Boards] Update Panel Cfg TaskIds':
      withPanel(actionPayload.panelId, function (pn) {
        return Object.assign({}, pn, { taskIds: actionPayload.taskIds });
      });
      break;
    default:
      break;
  }
}

function applyTagAction(op, actionPayload, state) {
  var tags = ensureCollection(state, 'tag');
  if (!actionPayload) {
    return;
  }
  switch (op.actionType) {
    case '[Tag] Add Tag':
      if (actionPayload.tag && actionPayload.tag.id) {
        tags[actionPayload.tag.id] = actionPayload.tag;
      }
      break;

    case '[Tag] Update Tag':
      if (actionPayload.tag && actionPayload.tag.id) {
        tags[actionPayload.tag.id] = Object.assign({}, tags[actionPayload.tag.id], actionPayload.tag.changes);
      }
      break;

    case '[Tag] Delete Tag':
      if (actionPayload.id) {
        delete tags[actionPayload.id];
      }
      break;

    // NOT "...Delete Tags" - mirrors deleteSimpleCounters' own real action
    // string literal, confirmed against the actual createAction() call
    // rather than assumed from the plural naming pattern.
    case '[Tag] Delete multiple Tags':
      (actionPayload.ids || []).forEach(function (id) { delete tags[id]; });
      break;

    // The Today page's manual order (TODAY tag's taskIds). Other work
    // contexts' reorders carry nothing the watch shows.
    case '[WorkContextMeta] Move Task in Today':
    case '[WorkContextMeta] Move Task Up in Today':
    case '[WorkContextMeta] Move Task Down in Today':
    case '[WorkContextMeta] Move Task To Top in Today':
    case '[WorkContextMeta] Move Task To Bottom in Today':
      applyTodayReorder(op.actionType, actionPayload, tags);
      break;

    default:
      // Advanced-config actions don't touch title - nothing to mirror.
      break;
  }
}

// Replays a Today reorder onto tags.TODAY.taskIds, the order the Today
// page shows. Move in Today mirrors moveItemAfterAnchor (work-context-meta
// .helper.ts). Up/Down/Top/Bottom carry a snapshot of the not-done ids
// (the wire-frozen "doneTaskIds" field); they're replayed as "just before
// the snapshot's upper neighbour" etc. - the same result as the desktop's
// helpers absent a concurrent edit.
function applyTodayReorder(actionType, p, tags) {
  if (!p.taskId || p.workContextId !== 'TODAY') {
    return;
  }
  var today = tags.TODAY || (tags.TODAY = { id: 'TODAY' });
  var list = (today.taskIds || []).filter(function (id) { return id !== p.taskId; });
  var had = list.length !== (today.taskIds || []).length;
  var undone = p.doneTaskIds || [];
  var at = undone.indexOf(p.taskId);
  var anchor;
  var before = false;
  switch (actionType) {
    case '[WorkContextMeta] Move Task in Today':
      anchor = p.afterTaskId;
      if (anchor === null || anchor === undefined) {
        today.taskIds = [p.taskId].concat(list);
        return;
      }
      break;
    case '[WorkContextMeta] Move Task Up in Today':
      anchor = at > 0 ? undone[at - 1] : undefined;
      before = true;
      break;
    case '[WorkContextMeta] Move Task Down in Today':
      anchor = at >= 0 ? undone[at + 1] : undefined;
      break;
    case '[WorkContextMeta] Move Task To Top in Today':
      anchor = undone[0] === p.taskId ? undone[1] : undone[0];
      before = true;
      break;
    default:
      anchor = undone[undone.length - 1] === p.taskId ?
        undone[undone.length - 2] : undone[undone.length - 1];
      break;
  }
  var idx = anchor === undefined ? -1 : list.indexOf(anchor);
  if (idx === -1) {
    // Anchor gone: an item already in the list keeps its place, a new one
    // goes last (as the desktop does).
    if (!had) {
      list.push(p.taskId);
      today.taskIds = list;
    }
    return;
  }
  list.splice(before ? idx : idx + 1, 0, p.taskId);
  today.taskIds = list;
}

// "Habits" in the real app's UI are actually the SimpleCounter feature
// (src/app/features/simple-counter/), entityType 'SIMPLE_COUNTER' - there is
// no separate "HABIT" entity type. Confirmed against
// simple-counter.actions.ts/reducer.ts: unlike TASK's bespoke
// actionPayload shapes, every persistent SimpleCounter action rides the
// same generic op-log capture path (no entity-specific meta-reducer), but
// the actionPayload shapes themselves still vary per action type just like
// TASK's do.
function applySimpleCounterAction(op, actionPayload, state) {
  var counters = ensureCollection(state, 'simpleCounter');
  if (!actionPayload) {
    return;
  }
  switch (op.actionType) {
    case '[SimpleCounter] Add SimpleCounter':
      if (actionPayload.simpleCounter && actionPayload.simpleCounter.id) {
        counters[actionPayload.simpleCounter.id] = actionPayload.simpleCounter;
      }
      break;

    case '[SimpleCounter] Update SimpleCounter':
      if (actionPayload.simpleCounter && actionPayload.simpleCounter.id) {
        var scId = actionPayload.simpleCounter.id;
        counters[scId] = Object.assign({}, counters[scId], actionPayload.simpleCounter.changes);
      }
      break;

    // Confirmed against the real reducer (setSimpleCounterCounterToday/
    // ForDate cases): a plain REPLACE of that single day's count
    // (Math.max(0, newVal)), not additive - unlike task time-tracking's
    // delta semantics. This is the "mark a habit done for today" action.
    //
    // NOTE the "For Date" string really is "[Simple Counter]" with a space -
    // it's the one SimpleCounter action whose type literal breaks the
    // "[SimpleCounter]" prefix every other action in that file uses (see
    // simple-counter.actions.ts's setSimpleCounterCounterForDate /
    // action-types.enum.ts COUNTER_SET_FOR_DATE). The habit-tracker calendar
    // grid - the main way habits are ticked on the desktop - dispatches THIS
    // action for every day incl. today, so the no-space spelling alone (a
    // long-standing typo here) silently dropped every desktop habit check.
    // The no-space variant is kept too in case a future SP release fixes the
    // literal.
    case '[SimpleCounter] Set SimpleCounter Counter Today':
    case '[Simple Counter] Set SimpleCounter Counter For Date':
    case '[SimpleCounter] Set SimpleCounter Counter For Date': {
      var cId = actionPayload.id;
      var day = actionPayload.today || actionPayload.date;
      if (cId && day && typeof actionPayload.newVal === 'number' && counters[cId]) {
        var countOnDay = Object.assign({}, counters[cId].countOnDay);
        countOnDay[day] = Math.max(0, actionPayload.newVal);
        counters[cId] = Object.assign({}, counters[cId], { countOnDay: countOnDay });
      }
      break;
    }

    // StopWatch-type counters' batched time sync - confirmed additive
    // (currentVal + duration), mirroring task time-tracking exactly.
    case '[SimpleCounter] Sync counter time': {
      var stId = actionPayload.id;
      var stDate = actionPayload.date;
      var stDuration = actionPayload.duration;
      if (stId && stDate && typeof stDuration === 'number' && counters[stId]) {
        var stCountOnDay = Object.assign({}, counters[stId].countOnDay);
        stCountOnDay[stDate] = (stCountOnDay[stDate] || 0) + stDuration;
        counters[stId] = Object.assign({}, counters[stId], { countOnDay: stCountOnDay });
      }
      break;
    }

    case '[SimpleCounter] Delete SimpleCounter':
      if (actionPayload.id) {
        delete counters[actionPayload.id];
      }
      break;

    // NOT "...Delete SimpleCounters" - the real action's string literal is
    // "Delete multiple SimpleCounters" (deleteSimpleCounters action
    // creator), confirmed by reading the actual createAction() call rather
    // than assuming the plural naming pattern TASK's deleteTasks uses.
    case '[SimpleCounter] Delete multiple SimpleCounters':
      (actionPayload.ids || []).forEach(function (id) { delete counters[id]; });
      break;

    default:
      // Reorder, upsert (sync/import only), and other SimpleCounter-entity
      // actions don't affect title/isEnabled/type/countOnDay - nothing to do.
      break;
  }
}

// TASK_REPEAT_CFG (recurring-task templates). Only used by the Upcoming page
// (computeUpcoming projects their future occurrences); the payload shapes below
// are read straight from super-productivity's task-repeat-cfg.actions.ts.
function applyTaskRepeatCfgAction(op, actionPayload, state) {
  var cfgs = ensureCollection(state, 'taskRepeatCfg');
  if (!actionPayload) {
    return;
  }
  switch (op.actionType) {
    case '[TaskRepeatCfg][Task] Add TaskRepeatCfg to Task':
    case '[TaskRepeatCfg] Upsert TaskRepeatCfg':
      if (actionPayload.taskRepeatCfg && actionPayload.taskRepeatCfg.id) {
        var full = actionPayload.taskRepeatCfg;
        cfgs[full.id] = actionPayload.startTime
          ? Object.assign({}, full, { startTime: actionPayload.startTime })
          : full;
      }
      break;

    case '[TaskRepeatCfg] Update TaskRepeatCfg':
      if (actionPayload.taskRepeatCfg && actionPayload.taskRepeatCfg.id) {
        cfgs[actionPayload.taskRepeatCfg.id] = Object.assign(
          {}, cfgs[actionPayload.taskRepeatCfg.id], actionPayload.taskRepeatCfg.changes);
      }
      break;

    case '[TaskRepeatCfg] Update TaskRepeatCfgs':
      (actionPayload.taskRepeatCfgs || []).forEach(function (u) {
        if (u && u.id) {
          cfgs[u.id] = Object.assign({}, cfgs[u.id], u.changes);
        }
      });
      break;

    case '[TaskRepeatCfg] Delete TaskRepeatCfg':
      if (actionPayload.id) {
        delete cfgs[actionPayload.id];
      }
      break;

    case '[TaskRepeatCfg] Delete TaskRepeatCfgs':
      (actionPayload.ids || []).forEach(function (id) { delete cfgs[id]; });
      break;

    // A single materialised instance was deleted - remember the date so its
    // occurrence stops showing in the Upcoming projection.
    case '[TaskRepeatCfg] Delete Single Instance':
      if (actionPayload.repeatCfgId && actionPayload.dateStr && cfgs[actionPayload.repeatCfgId]) {
        var c = cfgs[actionPayload.repeatCfgId];
        var deleted = (c.deletedInstanceDates || []).slice();
        if (deleted.indexOf(actionPayload.dateStr) === -1) {
          deleted.push(actionPayload.dateStr);
        }
        cfgs[actionPayload.repeatCfgId] = Object.assign({}, c, { deletedInstanceDates: deleted });
      }
      break;

    default:
      break;
  }
}

// Daily metric / reflection entity (metric.actions.ts), keyed by day string.
// The watch never displays these; this keeps state.metric consistent so the
// watch's own energy-check-in upsert (index.js's handleMetricEnergy) merges
// onto the latest value rather than clobbering a desktop reflection.
function applyMetricAction(op, actionPayload, state) {
  var metrics = ensureCollection(state, 'metric');
  if (!actionPayload) {
    return;
  }
  switch (op.actionType) {
    case '[Metric] Add Metric':
    case '[Metric] Upsert Metric':
      if (actionPayload.metric && actionPayload.metric.id) {
        metrics[actionPayload.metric.id] = actionPayload.metric;
      }
      break;
    case '[Metric] Update Metric':
      // ngrx Update<Metric>: { id, changes }
      if (actionPayload.metric && actionPayload.metric.id) {
        metrics[actionPayload.metric.id] = Object.assign(
          {}, metrics[actionPayload.metric.id], actionPayload.metric.changes);
      }
      break;
    case '[Metric] Delete Metric':
      if (actionPayload.id) {
        delete metrics[actionPayload.id];
      }
      break;
    default:
      break;
  }
}

// Per-day work-session data (time-tracking.model.ts's TTWorkContextData:
// s/e = minute-rounded epoch ms of work start/end, b = break count, bt = break
// ms), keyed state.timeTracking[project|tag][ctxId][dateStr]. The watch never
// tracks this itself; this replay just keeps it consistent so computeStats can
// show each day's session span + break count on the Stats page.
function applyTimeTrackingAction(op, actionPayload, state) {
  var tt = state.timeTracking || (state.timeTracking = { project: {}, tag: {} });
  if (!actionPayload) {
    return;
  }
  var type, ctxId, date, data;
  if (op.actionType === '[TimeTracking] Sync sessions') {
    type = actionPayload.contextType;
    ctxId = actionPayload.contextId;
    date = actionPayload.date;
    data = actionPayload.data;
  } else if (op.actionType === '[TimeTracking] Update Work Context Data') {
    type = actionPayload.ctx && actionPayload.ctx.type;
    ctxId = actionPayload.ctx && actionPayload.ctx.id;
    date = actionPayload.date;
    data = actionPayload.updates;
  } else {
    return;
  }
  var bucket = type === 'TAG' ? 'tag' : type === 'PROJECT' ? 'project' : null;
  if (!bucket || !ctxId || !date || !data) {
    return;
  }
  var byCtx = tt[bucket][ctxId] || (tt[bucket][ctxId] = {});
  byCtx[date] = Object.assign({}, byCtx[date], data);
}

// globalConfig sync (global-config.actions.ts): "[Global Config] Update Global
// Config Section", entityId = the section key, actionPayload = { sectionKey,
// sectionCfg (a Partial<section>) }. Merged into state.globalConfig[section].
// The watch only reads the `pomodoro` section (focus-mode timing).
function applyGlobalConfigAction(op, actionPayload, state) {
  if (!actionPayload || !actionPayload.sectionKey) {
    return;
  }
  var gc = state.globalConfig || (state.globalConfig = {});
  gc[actionPayload.sectionKey] = Object.assign(
    {}, gc[actionPayload.sectionKey], actionPayload.sectionCfg || {});
  if (actionPayload.sectionKey === 'misc') {
    setStartOfNextDayFromState(state);
  }
}

// Applies one SuperSync operation to `state` in place. `crypto` is the
// object returned by supersync-client.js's createCrypto(password) if E2EE is
// on, or null/undefined otherwise. Never throws - a single malformed/
// unrecognized op should not take down the whole sync (it just means that
// entity may be stale until next snapshot restore).
//
// `entry` is one element of GET /api/sync/ops's `ops` array, confirmed
// against a live account to be shaped { serverSeq, op: {...}, receivedAt } -
// NOT a flat Operation object. entityType is uppercase ("TASK",
// "GLOBAL_CONFIG", ...), the op-type field is `opType` not `type`, and the
// encrypted flag is `isPayloadEncrypted` not `encrypted`.
function applyOperation(entry, state, crypto) {
  var op = entry && entry.op;
  if (!op) {
    return;
  }
  try {
    var payload = op.payload;
    if (op.isPayloadEncrypted && payload && crypto) {
      payload = crypto.decrypt(payload);
    }
    var entityType = op.entityType && String(op.entityType).toLowerCase();

    // SP resolves a field-level sync conflict (projectId is the common one -
    // see the real repo's lww-projectid-convergence spec + repairTaskProjectForLww)
    // by emitting a "[<ENTITY>] LWW Update" op whose actionPayload is the
    // WINNING entity spread at the top level (id + every field + a `meta`
    // blob). It REPLACES the stored entity, it does not merge. None of the
    // per-action handlers below know this actionType, so before this a task
    // moved between projects on the desktop kept its stale projectId on the
    // watch - it stayed listed under the old project in the Projects browser
    // and drew the wrong project name everywhere (grouped today view, Schedule
    // page). Handled here generically for the entity types the watch renders;
    // the payload is a full entity so a plain replace is right (a task keeps
    // only __inBacklog, which is the watch's own synthetic flag).
    if (op.actionType && /\]\s*LWW Update\s*$/.test(op.actionType)) {
      var lwwData = (payload && payload.actionPayload) || payload;
      if (lwwData && lwwData.id) {
        if (lwwData.meta) {
          lwwData = Object.assign({}, lwwData);
          delete lwwData.meta;
        }
        if (entityType === 'task') {
          replaceTaskPreservingBacklog(ensureCollection(state, 'task'), lwwData);
        } else if (entityType === 'project') {
          ensureCollection(state, 'project')[lwwData.id] = lwwData;
        } else if (entityType === 'note') {
          ensureCollection(state, 'note')[lwwData.id] = lwwData;
        } else if (entityType === 'tag') {
          ensureCollection(state, 'tag')[lwwData.id] = lwwData;
        } else if (entityType === 'board') {
          ensureCollection(state, 'board')[lwwData.id] = lwwData;
        } else if (entityType === 'simple_counter') {
          ensureCollection(state, 'simpleCounter')[lwwData.id] = lwwData;
        } else if (entityType === 'task_repeat_cfg') {
          ensureCollection(state, 'taskRepeatCfg')[lwwData.id] = lwwData;
        }
      }
      return;
    }

    if (entityType === 'task') {
      applyTaskAction(op, payload && payload.actionPayload, state);
      return;
    }
    if (entityType === 'project') {
      applyProjectAction(op, payload && payload.actionPayload, state);
      return;
    }
    if (entityType === 'simple_counter') {
      applySimpleCounterAction(op, payload && payload.actionPayload, state);
      return;
    }
    if (entityType === 'planner') {
      applyPlannerAction(op, payload && payload.actionPayload, state);
      return;
    }
    if (entityType === 'note') {
      applyNoteAction(op, payload && payload.actionPayload, state);
      return;
    }
    if (entityType === 'tag') {
      applyTagAction(op, payload && payload.actionPayload, state);
      return;
    }
    if (entityType === 'board') {
      applyBoardAction(op, payload && payload.actionPayload, state);
      return;
    }
    if (entityType === 'task_repeat_cfg') {
      applyTaskRepeatCfgAction(op, payload && payload.actionPayload, state);
      return;
    }
    if (entityType === 'metric') {
      applyMetricAction(op, payload && payload.actionPayload, state);
      return;
    }
    if (entityType === 'time_tracking') {
      applyTimeTrackingAction(op, payload && payload.actionPayload, state);
      return;
    }
    if (entityType === 'global_config') {
      applyGlobalConfigAction(op, payload && payload.actionPayload, state);
      return;
    }

    // Everything else (GLOBAL_CONFIG, PLUGIN_USER_DATA, ...) is unused by
    // the watch's task list - kept as a best-effort flat CRUD merge (this
    // project's original, unverified assumption) purely so unrelated
    // entity types don't spam the "unhandled" log.
    switch (op.opType) {
      case 'CRT': {
        var created = ensureCollection(state, entityType);
        created[op.entityId] = payload;
        break;
      }
      case 'UPD': {
        var coll = ensureCollection(state, entityType);
        coll[op.entityId] = Object.assign({}, coll[op.entityId], payload);
        break;
      }
      case 'DEL': {
        var delColl = ensureCollection(state, entityType);
        if (payload && Array.isArray(payload.ids)) {
          payload.ids.forEach(function (id) { delete delColl[id]; });
        } else {
          delete delColl[op.entityId];
        }
        break;
      }
      case 'MOV':
        break;
      case 'SYNC_IMPORT':
      case 'BACKUP_IMPORT':
      case 'REPAIR':
        // Confirmed against a live account: this carries a full NgRx
        // EntityState snapshot per feature slice, e.g.
        // payload.task = { ids: [...], entities: { [id]: Task } },
        // payload.project likewise. This is a full replacement, not a
        // merge - it fires once, at whatever point the local history
        // begins.
        if (payload && payload.task && payload.task.entities) {
          state.task = payload.task.entities;
        }
        if (payload && payload.project && payload.project.entities) {
          state.project = payload.project.entities;
          // Seed __inBacklog from each project's backlogTaskIds - this is
          // the only place backlog membership is available as a
          // ready-made list rather than an incremental move action.
          Object.keys(state.project).forEach(function (projectId) {
            var backlogIds = state.project[projectId].backlogTaskIds || [];
            backlogIds.forEach(function (taskId) {
              if (state.task[taskId]) {
                state.task[taskId].__inBacklog = true;
              }
            });
          });
        }
        if (payload && payload.simpleCounter && payload.simpleCounter.entities) {
          state.simpleCounter = payload.simpleCounter.entities;
        }
        if (payload && payload.note && payload.note.entities) {
          state.note = payload.note.entities;
        }
        if (payload && payload.tag && payload.tag.entities) {
          state.tag = payload.tag.entities;
        }
        // Boards are an array-pattern slice ({ boardCfgs: [...] }); accept the
        // other shapes a snapshot might use too. Unverified against a live
        // snapshot - falls back to ops-only if none match.
        var bsrc = payload && (payload.boards || payload.board);
        var blist = bsrc && (Array.isArray(bsrc) ? bsrc : bsrc.boardCfgs ||
          (bsrc.entities && Object.keys(bsrc.entities).map(function (k) { return bsrc.entities[k]; })));
        if (blist) {
          state.board = {};
          blist.forEach(function (b) { if (b && b.id) { state.board[b.id] = b; } });
        }
        if (payload && payload.taskRepeatCfg && payload.taskRepeatCfg.entities) {
          state.taskRepeatCfg = payload.taskRepeatCfg.entities;
        }
        if (payload && payload.metric && payload.metric.entities) {
          state.metric = payload.metric.entities;
        }
        // globalConfig / timeTracking are plain objects, not NgRx EntityState.
        if (payload && payload.globalConfig) {
          state.globalConfig = payload.globalConfig;
          setStartOfNextDayFromState(state);
        }
        if (payload && payload.timeTracking) {
          state.timeTracking = payload.timeTracking;
        }
        break;
      default:
        console.log('[task-store] unhandled op type: ' + op.opType);
    }
  } catch (err) {
    console.log('[task-store] failed to apply op ' + (op && op.id) + ': ' + err.message);
  }
}

// onProgress, if given, is called after every entry as (doneCount, total) -
// used by doSync()'s pullPage() to surface decrypt progress on a slow page
// instead of leaving the watch's status frozen (see its own call site).
function applyOperations(entries, state, crypto, onProgress) {
  entries.forEach(function (entry, index) {
    applyOperation(entry, state, crypto);
    if (onProgress) {
      onProgress(index + 1, entries.length);
    }
  });
}

function isMainTask(t) {
  return !t.parentId;
}

function projectTitleFor(state, task) {
  var project = task.projectId && state.project && state.project[task.projectId];
  return (project && project.title) || 'No Project';
}

// Resolves task.tagIds against state.tag, joined for the watch's read-only
// tags overlay (long-select Back on a task row - see main.c's
// show_tags_overlay/MSG_TASK_TAGS). A tag id with no matching entity (not
// yet synced, or deleted) is silently skipped rather than surfacing a
// blank/placeholder name.
function tagTitlesFor(state, task) {
  var ids = task.tagIds || [];
  var tags = state.tag || {};
  var names = [];
  ids.forEach(function (id) {
    if (tags[id] && tags[id].title) {
      names.push(tags[id].title);
    }
  });
  return names.join(', ');
}

// The single tag a "group by tag" row sorts under - desktop shows a
// multi-tagged task under every one of its tags, but the watch's flat,
// ID-mapped row list can't duplicate a task across groups without breaking
// Select/done-toggle targeting, so this is the first tag only (deliberate
// simplification, not an oversight).
function firstTagTitleFor(state, task) {
  var ids = task.tagIds || [];
  var tags = state.tag || {};
  for (var i = 0; i < ids.length; i++) {
    if (tags[ids[i]] && tags[ids[i]].title) {
      return tags[ids[i]].title;
    }
  }
  return 'No Tag';
}

// A "p1"/"*p1"/"p2"/... tag (case-insensitive, an optional leading star for
// a starred/pinned variant) marks a task's priority for sortBy='tag' -
// p1 outranks p2 outranks p3, above every other tag alphabetically, matching
// a convention some desktop users tag their own tasks with by hand (this
// app has no separate priority field of its own to read instead). A task
// can carry more than one such tag; the lowest number (highest priority)
// wins. undefined when the task has none.
var PRIORITY_TAG_RE = /^\*?p(\d+)$/i;
function priorityRank(state, task) {
  var ids = task.tagIds || [];
  var tags = state.tag || {};
  var best;
  for (var i = 0; i < ids.length; i++) {
    var title = tags[ids[i]] && tags[ids[i]].title;
    var m = title && PRIORITY_TAG_RE.exec(title);
    if (m) {
      var n = parseInt(m[1], 10);
      if (best === undefined || n < best) {
        best = n;
      }
    }
  }
  return best;
}

function titleCompare(a, b) {
  // Plain ordinal comparison, not localeCompare(): confirmed against the
  // basalt emulator that its embedded JS engine throws "Internal error.
  // Icu error." on locale-aware string ops with no ICU data loaded, and
  // locale-aware sorting isn't needed for this anyway.
  var at = String(a);
  var bt = String(b);
  return at < bt ? -1 : at > bt ? 1 : 0;
}

// Sort order within one visual group: not-done before done, then by title.
// Module-level (not nested in getActiveTasks) so getProjectTasks can reuse
// the exact same ordering for a project browser's regular / backlog lists.
function withinGroupSort(a, b) {
  if (!!a.isDone !== !!b.isDone) {
    return a.isDone ? 1 : -1;
  }
  return titleCompare(a.title, b.title);
}

// getActiveTasks's own sortBy option (matching desktop's task-list sort
// dropdown): not-done before done always comes first, same as
// withinGroupSort above - that ordering is an app-wide "what needs doing"
// convention, independent of which key the user picked to order by. 'name'
// (the default, sortBy undefined) is byte-for-byte withinGroupSort's own
// behaviour, so every other caller (getProjectTasks/getTagTasks, both still
// using withinGroupSort directly) is unaffected by this existing.
// Numeric/date keys sort ascending (soonest/smallest first) with the
// title as the tie-break, including ties among tasks missing the field
// entirely (dayBucketRank/`|| 0` push those to the end without needing a
// separate branch).
function taskCompareBy(sortBy, state) {
  return function (a, b) {
    if (!!a.isDone !== !!b.isDone) {
      return a.isDone ? 1 : -1;
    }
    switch (sortBy) {
      case 'plannedDate':
        return dayBucketRank(taskPlannedDays(a)) - dayBucketRank(taskPlannedDays(b)) ||
          titleCompare(a.title, b.title);
      case 'deadline':
        return dayBucketRank(taskDeadlineDays(a)) - dayBucketRank(taskDeadlineDays(b)) ||
          titleCompare(a.title, b.title);
      case 'created':
        return (a.created || 0) - (b.created || 0) || titleCompare(a.title, b.title);
      case 'estimate':
        return (a.timeEstimate || 0) - (b.timeEstimate || 0) || titleCompare(a.title, b.title);
      case 'timeSpent':
        return (a.timeSpent || 0) - (b.timeSpent || 0) || titleCompare(a.title, b.title);
      case 'priority':
        // high before medium before low, tasks with none last.
        return (taskPriorityCode(b) || 0) - (taskPriorityCode(a) || 0) ||
          titleCompare(a.title, b.title);
      case 'todayOrder': {
        // Position in the Today page's manual order; tasks not in it go
        // last, by title.
        var order = (state && state.tag && state.tag.TODAY && state.tag.TODAY.taskIds) || [];
        var ai = order.indexOf(a.id), bi = order.indexOf(b.id);
        return (ai === -1 ? Infinity : ai) - (bi === -1 ? Infinity : bi) ||
          titleCompare(a.title, b.title);
      }
      case 'tag': {
        // A p1/p2/... priority tag outranks everything else, in priority
        // order, above the plain alphabetical-by-tag fallback.
        var arank = priorityRank(state, a), brank = priorityRank(state, b);
        return (arank === undefined ? Infinity : arank) - (brank === undefined ? Infinity : brank) ||
          titleCompare(firstTagTitleFor(state, a), firstTagTitleFor(state, b)) ||
          titleCompare(a.title, b.title);
      }
      default:
        return titleCompare(a.title, b.title);
    }
  };
}

// Sentinel project id for the synthetic "No Project" entry getProjectList
// emits when project-less active tasks exist - getProjectTasks maps it back
// to "tasks with no projectId". A real project id is a plain nanoid(), so
// this can't collide.
var NO_PROJECT_ID = '__NO_PROJECT__';

// Every non-archived project, plus a synthetic "No Project" entry when
// there are project-less active main tasks to reach through it. Sorted by
// title. Shape: [{ id, title, color }] where color is 0xRRGGBB parsed from the
// project's theme colour (0 if none). Feeds the watch's Projects browser (a
// pinned row -> project list -> that project's tasks), which - unlike the
// today list - is not date-filtered.
function projectColorRgb(p) {
  // super-productivity Project.theme.primary is a "#rrggbb" string
  // (WorkContextThemeCfg); older data used a flat themeColor. We quantise it
  // to Pebble's packed GColor8 byte here (2 bits per channel + opaque alpha)
  // so the watch just assigns it - no colour maths in the draw path, which
  // matters for emery's tight code budget. 0 = no colour -> no swatch.
  var hex = (p.theme && p.theme.primary) || p.themeColor || '';
  var m = /^#?([0-9a-fA-F]{6})$/.exec(String(hex).trim());
  if (!m) {
    return 0;
  }
  var n = parseInt(m[1], 16);
  var r = (n >> 16) & 0xff, g = (n >> 8) & 0xff, b = n & 0xff;
  return 0xc0 | ((r >> 6) << 4) | ((g >> 6) << 2) | (b >> 6); // GColor8.argb, always non-zero (alpha bits set)
}

// Count of a project's active main tasks in its REGULAR list - the backlog,
// done tasks and subtasks are all excluded. projectId falsy / NO_PROJECT_ID
// counts the no-project tasks. Shown right-aligned on each browser project row.
function projectRegularTaskCount(state, projectId) {
  var allTasks = state.task || {};
  var wantNoProject = !projectId || projectId === NO_PROJECT_ID;
  var n = 0;
  Object.keys(allTasks).forEach(function (id) {
    var t = allTasks[id];
    if (!t || !t.title || !isMainTask(t) || t.isDone || t.__inBacklog) {
      return;
    }
    if (wantNoProject ? !t.projectId : t.projectId === projectId) {
      n++;
    }
  });
  return n;
}

function getProjectList(state) {
  var projects = state.project || {};
  var allTasks = state.task || {};
  var out = Object.keys(projects)
    .map(function (id) { return projects[id]; })
    .filter(function (p) { return p && p.id && p.title && !p.isArchived; })
    .map(function (p) {
      return {
        id: p.id,
        title: p.title,
        color: projectColorRgb(p),
        taskCount: projectRegularTaskCount(state, p.id),
      };
    });
  out.sort(function (a, b) { return titleCompare(a.title, b.title); });
  var hasNoProject = Object.keys(allTasks).some(function (id) {
    var t = allTasks[id];
    return t && t.title && isMainTask(t) && !t.projectId && !t.isDone;
  });
  if (hasNoProject) {
    out.push({
      id: NO_PROJECT_ID,
      title: 'No Project',
      color: 0,
      taskCount: projectRegularTaskCount(state, NO_PROJECT_ID),
    });
  }
  return out;
}

// One project's whole active task list, split into its regular list and its
// backlog - { regular: [rows], backlog: [rows] }, each row the same shape
// getActiveTasks produces (id, title, isDone, project, projectId, tags,
// dueWithTime, timeSpent, timeEstimate) with subtasks nested under their
// parent the same way. projectId === NO_PROJECT_ID (or falsy) selects tasks
// with no project. No date filter - a project browser shows everything, not
// just today. Done tasks still obey hideDone's grace period. Each list is
// capped at `limit` rows.
function getProjectTasks(state, projectId, limit, hideDone, graceMs) {
  var allTasks = state.task || {};
  var wantNoProject = !projectId || projectId === NO_PROJECT_ID;
  var projName = wantNoProject
    ? 'No Project'
    : ((state.project && state.project[projectId] && state.project[projectId].title) || 'No Project');
  var pid = wantNoProject ? '' : projectId;
  var mains = Object.keys(allTasks)
    .map(function (id) { return allTasks[id]; })
    .filter(function (t) { return t && t.title && isMainTask(t); })
    .filter(function (t) { return !isHiddenDone(t, hideDone, graceMs); })
    .filter(function (t) {
      return wantNoProject ? !t.projectId : t.projectId === projectId;
    });
  var regularMains = mains
    .filter(function (t) { return !t.__inBacklog; })
    .sort(withinGroupSort);
  var backlogMains = mains
    .filter(function (t) { return t.__inBacklog; })
    .sort(withinGroupSort);
  var regular = [];
  var backlog = [];
  regularMains.forEach(function (t) {
    pushTaskAndSubtasks(regular, state, allTasks, t, projName, pid, 0, hideDone, graceMs);
  });
  backlogMains.forEach(function (t) {
    pushTaskAndSubtasks(backlog, state, allTasks, t, projName, pid, 0, hideDone, graceMs);
  });
  return { regular: regular.slice(0, limit), backlog: backlog.slice(0, limit) };
}

// Count of a tag's OPEN (undone) main tasks - across every project, backlog
// included, since a tag isn't project-scoped. Shown right-aligned on each row
// of the optional Tags page.
function tagOpenTaskCount(state, tagId) {
  var allTasks = state.task || {};
  var n = 0;
  Object.keys(allTasks).forEach(function (id) {
    var t = allTasks[id];
    if (t && t.title && isMainTask(t) && !t.isDone &&
        (t.tagIds || []).indexOf(tagId) !== -1) {
      n++;
    }
  });
  return n;
}

// The Tags page's level-0 list: every real tag with its open-task count,
// title-sorted. The virtual TODAY tag (id 'TODAY', membership derived from
// dueDay not a stored list - see taskIsPlannedForToday) is skipped.
function getTagList(state) {
  var tags = state.tag || {};
  return Object.keys(tags)
    .map(function (id) { return tags[id]; })
    .filter(function (tg) { return tg && tg.id && tg.title && tg.id !== 'TODAY'; })
    .map(function (tg) {
      return {
        id: tg.id,
        title: tg.title,
        color: projectColorRgb(tg),
        taskCount: tagOpenTaskCount(state, tg.id),
      };
    })
    .sort(function (a, b) { return titleCompare(a.title, b.title); });
}

// One tag's open main tasks (subtasks nested under their parent, as elsewhere),
// from any project. Each row's `project` is its own task's project title so the
// watch can show it. No backlog split - a tag spans projects. Done tasks still
// obey hideDone's grace period. Capped at `limit` rows.
function getTagTasks(state, tagId, limit, hideDone, graceMs) {
  var allTasks = state.task || {};
  var mains = Object.keys(allTasks)
    .map(function (id) { return allTasks[id]; })
    .filter(function (t) { return t && t.title && isMainTask(t); })
    .filter(function (t) { return !isHiddenDone(t, hideDone, graceMs); })
    .filter(function (t) { return (t.tagIds || []).indexOf(tagId) !== -1; })
    .sort(withinGroupSort);
  var rows = [];
  mains.forEach(function (t) {
    var proj = t.projectId && state.project && state.project[t.projectId];
    pushTaskAndSubtasks(rows, state, allTasks, t, projectTitleFor(state, t),
                        t.projectId || undefined, proj ? projectColorRgb(proj) : undefined, hideDone, graceMs);
  });
  return rows.slice(0, limit);
}


// ---- Saved views (desktop boards) ------------------------------------------
// Each board panel becomes one entry in the Tags page list, id 'v:'+panelId
// (<=31 chars, the watch's id buffer); a one-panel list view uses just the
// board's title. The watch needs no changes - it browses them like a tag.
var VIEW_ID_PREFIX = 'v:';

// Default boards store translation keys ('F.BOARDS.DEFAULT.KANBAN'); the last
// segment, title-cased, reads fine without the app's i18n tables.
function viewTitleText(t) {
  var str = String(t || '');
  if (/^[A-Z0-9_]+(\.[A-Z0-9_]+)+$/.test(str)) {
    str = str.split('.').pop().toLowerCase().replace(/_/g, ' ');
    str = str.charAt(0).toUpperCase() + str.slice(1);
  }
  return str;
}

function viewEntries(state) {
  var out = [];
  var boards = state.board || {};
  Object.keys(boards).forEach(function (bid) {
    var b = boards[bid];
    var panels = (b && b.panels) || [];
    panels.forEach(function (pn) {
      if (!pn || !pn.id) { return; }
      out.push({
        id: (VIEW_ID_PREFIX + pn.id).slice(0, 31),
        title: panels.length > 1 ? viewTitleText(b.title) + ' / ' + viewTitleText(pn.title) : viewTitleText(b.title),
        panel: pn,
      });
    });
  });
  return out;
}

// Day-offset range [lo, hi] (from today) for a date rule; null = not a range.
function dateRuleRange(rule, firstDow) {
  var now = logicalNow();
  var dom = now.getDate();
  var dim = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  var dimNext = new Date(now.getFullYear(), now.getMonth() + 2, 0).getDate();
  var ws = -((now.getDay() - firstDow + 7) % 7);
  switch (rule) {
    case 'today': return [0, 0];
    case 'tomorrow': return [1, 1];
    case 'next7Days': return [0, 6];
    case 'thisWeek': return [ws, ws + 6];
    case 'nextWeek': return [ws + 7, ws + 13];
    case 'thisMonth': return [1 - dom, dim - dom];
    case 'nextMonth': return [dim - dom + 1, dim - dom + dimNext];
    default: return null;
  }
}

// `d` = day offset from today (undefined = no date), same encoding as
// taskPlannedDays/taskDeadlineDays.
function matchesDateRule(d, rule, firstDow) {
  if (rule === 'none') { return d === undefined; }
  if (d === undefined) { return false; }
  if (rule === 'overdue') { return d < 0; }
  if (rule === 'todayOrOverdue') { return d <= 0; }
  var r = dateRuleRange(rule, firstDow);
  return !r || (d >= r[0] && d <= r[1]); // unknown rule = any
}

function totalTimeSpent(t) {
  var by = t.timeSpentOnDay;
  if (!by) { return t.timeSpent || 0; }
  return Object.keys(by).reduce(function (n, k) { return n + (by[k] || 0); }, 0);
}

// A panel's rules against one task - mirrors the desktop's
// matchesTaskCriteria (panelToCriteria). Unknown rule values mean "any".
function taskMatchesPanel(t, pn, firstDow) {
  var tagIds = t.tagIds || [];
  var inc = pn.includedTagIds || [];
  var exc = pn.excludedTagIds || [];
  if (pn.isUntagged === true && !inc.length) {
    if (tagIds.length) { return false; }
  } else {
    if (inc.length) {
      var has = function (id) { return tagIds.indexOf(id) !== -1; };
      if (!(pn.includedTagsMatch === 'any' ? inc.some(has) : inc.every(has))) { return false; }
    }
    if (exc.length) {
      var hit = function (id) { return tagIds.indexOf(id) !== -1; };
      if (pn.excludedTagsMatch === 'all' ? exc.every(hit) : exc.some(hit)) { return false; }
    }
  }
  var pids = (pn.projectIds || []).filter(function (id) { return id !== ''; });
  if ((pn.projectIds || []).indexOf('') === -1 && pids.length && pids.indexOf(t.projectId) === -1) {
    return false;
  }
  if (pn.taskDoneState === 2 && !t.isDone) { return false; }
  if (pn.taskDoneState === 3 && t.isDone) { return false; }
  if (pn.isParentTasksOnly && t.parentId) { return false; }
  var planned = taskPlannedDays(t);
  var rule = pn.dueState;
  if (rule && rule !== '') {
    if (!matchesDateRule(planned, rule, firstDow)) { return false; }
  } else if (pn.scheduledState === 2 && planned === undefined) {
    return false;
  } else if (pn.scheduledState === 3 && planned !== undefined) {
    return false;
  }
  if (pn.backlogState === 3 && !t.__inBacklog) { return false; }
  if (pn.backlogState === 2 && t.__inBacklog) { return false; }
  if (pn.deadlineState && !matchesDateRule(taskDeadlineDays(t), pn.deadlineState, firstDow)) { return false; }
  var est = pn.estimateRule;
  if (est === 'none' && t.timeEstimate) { return false; }
  if (est && est !== 'none' && Number(est) > 0 && !((t.timeEstimate || 0) >= Number(est))) { return false; }
  var sp = pn.timeSpentRule;
  if (sp === 'none' && t.timeSpent) { return false; }
  if (sp && sp !== 'none' && Number(sp) > 0 && !(totalTimeSpent(t) >= Number(sp))) { return false; }
  var pr = pn.priorityRule;
  if (pr) {
    var code = taskPriorityCode(t) || 0;
    if (pr === 'none' ? code !== 0 : (pr === '1' || pr === '2' || pr === '3') && code !== Number(pr)) { return false; }
  }
  return true;
}

// Panel order: its own sort (sortBy / sortKey) else its manual taskIds order.
function panelSorter(pn) {
  var key = pn.sortBy || pn.sortKey;
  var dir = pn.sortDir === 'desc' ? -1 : 1;
  var val = function (t) {
    switch (key) {
      case 'dueDate': case 'plannedDate': return taskPlannedDays(t);
      case 'deadline': return taskDeadlineDays(t);
      case 'created': return t.created;
      case 'timeEstimate': case 'estimate': return t.timeEstimate || 0;
      case 'timeSpent': return totalTimeSpent(t);
      case 'priority': return taskPriorityCode(t) || 0;
      default: return undefined;
    }
  };
  var manual = pn.taskIds || [];
  return function (a, b) {
    if (!!a.isDone !== !!b.isDone) { return a.isDone ? 1 : -1; }
    if (key === 'title') { return dir * titleCompare(a.title, b.title); }
    var va = val(a), vb = val(b);
    if (va !== undefined || vb !== undefined) {
      if (va === undefined) { return 1; }
      if (vb === undefined) { return -1; }
      if (va !== vb) { return dir * (va < vb ? -1 : 1); }
      return titleCompare(a.title, b.title);
    }
    var ia = manual.indexOf(a.id), ib = manual.indexOf(b.id);
    if (ia !== -1 || ib !== -1) {
      return ia === -1 ? 1 : ib === -1 ? -1 : ia - ib;
    }
    return titleCompare(a.title, b.title);
  };
}

function viewMatchedTasks(state, pn) {
  var gc = state.globalConfig && state.globalConfig.localization;
  var firstDow = gc && typeof gc.firstDayOfWeek === 'number' ? gc.firstDayOfWeek : 1;
  var all = state.task || {};
  var matched = Object.keys(all)
    .map(function (id) { return all[id]; })
    .filter(function (t) { return t && t.title && taskMatchesPanel(t, pn, firstDow); });
  var ids = {};
  matched.forEach(function (t) { ids[t.id] = true; });
  // A matching subtask whose parent also matches nests under it instead.
  return matched.filter(function (t) { return !(t.parentId && ids[t.parentId]); })
    .sort(panelSorter(pn));
}

function getViewList(state) {
  return viewEntries(state).map(function (v) {
    var open = viewMatchedTasks(state, v.panel).filter(function (t) { return !t.isDone; }).length;
    return { id: v.id, title: v.title, color: 0, taskCount: open };
  }).sort(function (a, b) { return titleCompare(a.title, b.title); });
}

function isViewId(id) {
  return String(id).indexOf(VIEW_ID_PREFIX) === 0;
}

function getViewTasks(state, viewId, limit, hideDone, graceMs) {
  var entry = viewEntries(state).filter(function (v) { return v.id === viewId; })[0];
  if (!entry) { return []; }
  var all = state.task || {};
  var rows = [];
  viewMatchedTasks(state, entry.panel)
    .filter(function (t) { return !isHiddenDone(t, hideDone, graceMs); })
    .forEach(function (t) {
      var proj = t.projectId && state.project && state.project[t.projectId];
      pushTaskAndSubtasks(rows, state, all, t, projectTitleFor(state, t),
                          t.projectId || undefined, proj ? projectColorRgb(proj) : undefined, hideDone, graceMs);
    });
  return rows.slice(0, limit);
}

// Returns up to `limit` rows: main tasks that are not sitting in a
// project's backlog (see the top-of-file comment - no date filtering),
// each immediately followed by its own subtasks (indented), regardless of
// the subtask's own isDone/backlog status.
//
// When groupByProject is true, rows are grouped by project title (not-
// done-first, then title, within each group; groups themselves ordered by
// title, "No Project" included as its own group); every row carries a
// `project` field equal to its group's title, so a caller can detect
// group boundaries as runs of equal `project` values. When false, every
// row's `project` is '' - a single implicit group, matching the flat list
// this had before grouping existed.
//
// Mirrors computeOrderedTaskIdsForToday in the real app's
// work-context.selectors.ts: dueWithTime takes priority when set (checked
// against today's calendar day) - dueDay is only consulted as a fallback
// when dueWithTime is NOT set. This isn't just an arbitrary tie-break: it's
// how the real selector resolves legacy data that (pre dueDay/dueWithTime
// mutual exclusivity - see task-shared-scheduling.reducer.ts) can carry
// both fields, where a stale leftover dueDay must not override a dueWithTime
// that says otherwise.
function taskIsPlannedForToday(t, today) {
  if (t.dueWithTime) {
    return msIsToday(t.dueWithTime);
  }
  return t.dueDay === today;
}

// An open task whose own planned day is behind today - the desktop's
// "Overdue" list. Same dueWithTime-over-dueDay precedence as
// taskIsPlannedForToday above.
function taskIsOverdue(t, today) {
  if (!t || !t.title || t.isDone) {
    return false;
  }
  if (t.dueWithTime) {
    return dateToDateStr(new Date(t.dueWithTime - startOfNextDayMin * 60000)) < today;
  }
  return !!t.dueDay && t.dueDay < today;
}

// Ids of every overdue task and subtask - what the "Add to Today" button plans.
function getOverdueTaskIds(state) {
  var tasks = (state && state.task) || {};
  var today = todayStr();
  return Object.keys(tasks).filter(function (id) { return taskIsOverdue(tasks[id], today); });
}

// The extra row heading the overdue block. The watch has no free code space
// for a button of its own, so this is an ordinary task row whose "Mark done" /
// "Add to Today" actions index.js reads as "plan every overdue task today".
var ADD_OVERDUE_ID = '__add_overdue';
// Not "Overdue": group-by-deadline already has a bucket of that name.
var OVERDUE_GROUP = 'Previous days';

// Appends the overdue block to `rows`: main tasks not already listed that are
// overdue themselves or through a subtask.
function pushOverdueRows(rows, state, mainTasks, taskSort, hideDone, graceMs) {
  var allTasks = state.task || {};
  var today = todayStr();
  var listed = {};
  mainTasks.forEach(function (t) { listed[t.id] = true; });
  var overdue = Object.keys(allTasks)
    .map(function (id) { return allTasks[id]; })
    .filter(function (t) {
      if (!t || !t.title || !isMainTask(t) || listed[t.id] || isHiddenDone(t, hideDone, graceMs)) {
        return false;
      }
      return taskIsOverdue(t, today) || (t.subTaskIds || []).some(function (subId) {
        return taskIsOverdue(allTasks[subId], today);
      });
    });
  if (!overdue.length) {
    return;
  }
  rows.push({ id: ADD_OVERDUE_ID, title: 'Add to Today', isDone: false, project: OVERDUE_GROUP });
  var start = rows.length;
  overdue.sort(taskSort).forEach(function (t) {
    pushTaskAndSubtasks(rows, state, allTasks, t, OVERDUE_GROUP, '', 0, hideDone, graceMs);
  });
  // A past day's clock time must not reach the watch: it only gets minutes
  // since midnight, so it would read as today's (Later Today, Schedule,
  // reminders).
  rows.slice(start).forEach(function (r) {
    r.dueWithTime = undefined;
    r.remindAt = undefined;
  });
}

// A task marked done stays visible for this long after completion even
// with hideDone on, so completing it on the watch doesn't make it vanish
// before the user can see it happen - the immediate optimistic re-push
// right after the toggle would otherwise exclude it straight away. Only
// meaningful for a task
// completed VIA THE WATCH: doneOn is stamped by handleTaskToggle's own
// optimistic update in index.js, which is the only place this replay path
// sets it reliably - a real op from another client (task.service.ts's own
// `update(id, { isDone: true })` call, confirmed via the real source,
// never includes doneOn in the dispatched changes; the real reducer
// computes ITS OWN Date.now() fallback at replay time, which this app's
// generic mergeTaskChanges() doesn't replicate) generally won't carry a
// fresh-enough doneOn through this app's own replay to matter here - which
// is also the right scope: nobody's watching the watch in real time for a
// completion that happened on a different device.
var HIDE_DONE_GRACE_MS = 5000;

// Shared by getActiveTasks' own main-task filter and pushTaskAndSubtasks'
// per-subtask filter below - a done task/subtask with no doneOn at all
// (never set - e.g. done before this grace period existed, or done by
// another client per the comment above) hides immediately, same as this
// app's original behavior, rather than being treated as "just completed".
// graceMs overrides HIDE_DONE_GRACE_MS when given (index.js passes 0 for a
// watch platform that already has its own pre-commit "Marking done..." undo
// window - the post-commit grace here would just be redundant lingering).
function isHiddenDone(t, hideDone, graceMs) {
  if (!hideDone || !t.isDone) {
    return false;
  }
  if (graceMs == null) {
    graceMs = HIDE_DONE_GRACE_MS;
  }
  return !t.doneOn || Date.now() - t.doneOn >= graceMs;
}

// When todayOnly is true, tasks are further restricted to ones actually
// planned for today (see taskIsPlannedForToday) - not undated, overdue, or
// future-dated ones (includeOverdue appends the overdue ones as their own
// trailing group). This mirrors the real app's virtual TODAY_TAG, whose
// membership is likewise derived from dueDay/dueWithTime rather than a
// synced list (boards.util.ts: "TODAY_TAG is virtual: membership derives
// from dueDay/dueWithTime"). A main task with no due date of its own but a
// SUBTASK due today still qualifies - the real selector evaluates every
// task/subtask independently and would otherwise list that subtask as its
// own top-level Today entry; this app always nests subtasks under their
// parent (see pushTaskAndSubtasks), so the parent has to be included for
// the subtask to have somewhere to nest. Doesn't consider
// deadlineDay/deadlineWithTime or explicit tag assignment - not a full
// port, just enough to match what the desktop's Today page actually shows
// for the common case.
// alwaysIncludeId, when given, names one task that must appear in the result
// even if todayOnly / the backlog filter would drop it - the watch's
// currently-tracked task, which may have been started from the Projects
// browser and so be neither planned for today nor in the regular list. The
// watch needs it here to render its pinned "TRACKING" row (main.c's
// pinned_task_index scans exactly this list). A tracked SUBTASK pulls in its
// parent instead, so it still nests (same reason todayOnly pulls in a parent
// for a today-due subtask).
// groupByProject accepts either the new string mode ('none'/'project'/
// 'tag'/'deadline'/'plannedDate') or the old boolean (true='project',
// false/falsy='none') - kept for every existing caller (index.js's older
// callers and this file's own test suite) that still passes a boolean.
function normalizeGroupBy(groupByProject) {
  if (groupByProject === true) {
    return 'project';
  }
  if (!groupByProject) {
    return 'none';
  }
  return String(groupByProject);
}

function getActiveTasks(state, limit, groupByProject, todayOnly, hideDone, alwaysIncludeId, graceMs, sortBy, includeOverdue) {
  var groupBy = normalizeGroupBy(groupByProject);
  var taskSort = taskCompareBy(sortBy, state);
  var allTasks = state.task || {};
  var today = todayStr();
  var mainTasks = Object.keys(allTasks)
    .map(function (id) { return allTasks[id]; })
    // t.title is the tell for a "ghost" record: mergeTaskChanges()
    // deliberately creates a bare { ...changes } entry (no throw) when an
    // update-style op references a task id this replay has never seen a
    // create/snapshot for - e.g. a stray/out-of-order op, or a real task
    // that was deleted/archived before this account's visible history
    // began. A real task always has a title; nothing about that intentional
    // no-throw behavior was ever meant to make ghosts user-visible, so they
    // never got a title fallback - filtered here instead of leaving them to
    // surface as a literal "(untitled)" row in "No Project" (see
    // pushTaskAndSubtasks, which no longer substitutes placeholder text).
    .filter(function (t) { return t && t.title && isMainTask(t); })
    // Hiding a done MAIN task hides its whole subtask block along with it
    // (pushTaskAndSubtasks is never called for a task that's filtered out
    // here) - same "the subtask has nowhere to nest" reasoning already
    // used for todayOnly above. A done SUBTASK under a still-open parent is
    // handled separately, per-subtask, in pushTaskAndSubtasks - the parent
    // staying visible is exactly the case that reasoning doesn't apply to.
    .filter(function (t) { return !isHiddenDone(t, hideDone, graceMs); })
    .filter(function (t) {
      if (!todayOnly) {
        // Mirrors project.taskIds vs project.backlogTaskIds
        // (project.model.ts): with no date filter, this is "this project's
        // regular list", which excludes backlog by definition.
        return !t.__inBacklog;
      }
      // The real Today selector (computeOrderedTaskIdsForToday in
      // work-context.selectors.ts) has NO concept of backlog membership at
      // all - it's driven purely by dueDay/dueWithTime. A task can be BOTH
      // still-listed in its project's backlogTaskIds AND explicitly pulled
      // into today: planTasksForToday never touches backlogTaskIds
      // (confirmed against handlePlanTasksForToday in
      // task-shared-scheduling.reducer.ts - it only updates dueDay/
      // remindAt/dueWithTime and the TODAY tag's own taskIds). Excluding it
      // here just because __inBacklog is still (correctly, per the real
      // data model) true would hide a task the real Today page shows -
      // confirmed live: a GitHub-issue task created straight into the
      // backlog, later planned for today, stayed excluded from this list
      // forever even though the desktop's own Today view showed it
      // normally. todayOnly intentionally ignores __inBacklog entirely,
      // matching the real selector's own total independence from it.
      if (taskIsPlannedForToday(t, today)) {
        return true;
      }
      return (t.subTaskIds || []).some(function (subId) {
        var sub = allTasks[subId];
        return sub && taskIsPlannedForToday(sub, today);
      });
    });

  if (alwaysIncludeId && !mainTasks.some(function (t) { return t.id === alwaysIncludeId; })) {
    var forced = allTasks[alwaysIncludeId];
    if (forced && forced.parentId) {
      forced = allTasks[forced.parentId];
    }
    if (forced && forced.title && isMainTask(forced) && !isHiddenDone(forced, hideDone, graceMs) &&
        !mainTasks.some(function (t) { return t.id === forced.id; })) {
      mainTasks.push(forced);
    }
  }

  var rows = [];
  if (groupBy === 'project') {
    var byProject = {};
    // Grouped by project TITLE (not id) - see projectTitleFor's own "No
    // Project" fallback - so groupProjectIds takes the first task's own
    // projectId seen for that title as the whole visual group's id (used by
    // the watch's project-notes row - see TASK_PROJECT_ID in index.js's
    // sendTaskAt). Two distinct projects sharing a display name would
    // already visually merge into one group before this existed; this just
    // means the merged group's notes button points at whichever of them was
    // seen first, same negligible edge case.
    var groupProjectIds = {};
    var groupColors = {};
    mainTasks.forEach(function (t) {
      var name = projectTitleFor(state, t);
      if (!byProject[name]) {
        byProject[name] = [];
        groupProjectIds[name] = t.projectId || '';
        groupColors[name] = t.projectId ? projectColorRgb((state.project && state.project[t.projectId]) || {}) : 0;
      }
      byProject[name].push(t);
    });
    Object.keys(byProject).sort(titleCompare).forEach(function (name) {
      byProject[name].sort(taskSort);
      byProject[name].forEach(function (t) {
        pushTaskAndSubtasks(rows, state, allTasks, t, name, groupProjectIds[name], groupColors[name], hideDone, graceMs);
      });
    });
  } else if (groupBy === 'tag') {
    // Unlike project groups, a tag group never has a real project id/colour
    // - pushTaskAndSubtasks gets '' / 0 for both, same as the "No Project"
    // case above already uses, so the watch's existing "not a real project"
    // handling (see main.c's group_is_real_project) covers this for free.
    var byTag = {};
    mainTasks.forEach(function (t) {
      var name = firstTagTitleFor(state, t);
      (byTag[name] || (byTag[name] = [])).push(t);
    });
    Object.keys(byTag).sort(titleCompare).forEach(function (name) {
      byTag[name].sort(taskSort);
      byTag[name].forEach(function (t) {
        pushTaskAndSubtasks(rows, state, allTasks, t, name, '', 0, hideDone, graceMs);
      });
    });
  } else if (groupBy === 'deadline' || groupBy === 'plannedDate') {
    var dayFn = groupBy === 'deadline' ? taskDeadlineDays : taskPlannedDays;
    var noneLabel = groupBy === 'deadline' ? 'No deadline' : 'No date';
    var byBucket = {};
    var bucketRank = {};
    mainTasks.forEach(function (t) {
      var diffDays = dayFn(t);
      var name = dayBucketLabel(diffDays, noneLabel);
      if (!byBucket[name]) {
        byBucket[name] = [];
        bucketRank[name] = dayBucketRank(diffDays);
      }
      byBucket[name].push(t);
    });
    Object.keys(byBucket).sort(function (a, b) { return bucketRank[a] - bucketRank[b]; }).forEach(function (name) {
      byBucket[name].sort(taskSort);
      byBucket[name].forEach(function (t) {
        pushTaskAndSubtasks(rows, state, allTasks, t, name, '', 0, hideDone, graceMs);
      });
    });
  } else {
    mainTasks.sort(taskSort);
    mainTasks.forEach(function (t) {
      pushTaskAndSubtasks(rows, state, allTasks, t, '', '', 0, hideDone, graceMs);
    });
  }

  // Last, so a long backlog of old tasks never pushes today's off the watch.
  if (todayOnly && includeOverdue) {
    pushOverdueRows(rows, state, mainTasks, taskSort, hideDone, graceMs);
  }

  return rows.slice(0, limit);
}

function pushTaskAndSubtasks(rows, state, allTasks, t, groupName, groupProjectId, groupColor, hideDone, graceMs) {
  // t is already guaranteed a real title here - getActiveTasks filters
  // ghost (title-less) records out of mainTasks before this is ever
  // called (hideDone's own done-main-task filtering happens there too, for
  // the same reason - see its comment). Subtasks aren't filtered upstream
  // (pulled straight from allTasks by id), so a ghost subtask - same
  // "update referenced an id this replay never saw a create for" cause as
  // a ghost main task - is skipped here instead of surfacing as a
  // placeholder-titled row; a done one is skipped here too when hideDone
  // is on, independently of whatever state its (necessarily not-done, or
  // this whole block would never run) parent is in.
  // No `notes` field here - the watch fetches a task's full notes on demand
  // (MSG_NOTE_REQUEST, see index.js's sendFullNotesForTask) only for
  // whichever one task's overlay is currently open, rather than every row
  // carrying a preview whether or not it's ever viewed. projectId likewise
  // rides along on every row (not just once per group) so main.c's
  // recompute_groups() - which derives its per-group TaskGroup from
  // whichever task happens to be group.start - can read it off any task
  // rather than needing a separate carrier. tags, unlike notes, IS sent
  // directly (not fetched on demand) - resolved tag names are short and
  // already fully available locally once TAG entities have replayed, so
  // there's no fetch round-trip worth avoiding the way there is for a
  // task's full notes text.
  rows.push({ id: t.id, title: t.title, isDone: !!t.isDone, project: groupName, projectId: groupProjectId || undefined, projectColor: groupColor || undefined, tags: tagTitlesFor(state, t) || undefined, dueWithTime: t.dueWithTime || undefined, remindAt: t.remindAt || undefined, timeSpent: t.timeSpent || undefined, timeEstimate: t.timeEstimate || undefined, deadlineDays: taskDeadlineDays(t), recurs: t.repeatCfgId ? 1 : undefined, issueKey: taskIssueKey(t), issueSrc: taskIssueSrc(t), priority: taskPriorityCode(t) });
  (t.subTaskIds || []).forEach(function (subId) {
    var sub = allTasks[subId];
    if (sub && sub.title && !isHiddenDone(sub, hideDone, graceMs)) {
      rows.push({ id: sub.id, title: sub.title, isSubtask: 1, isDone: !!sub.isDone, project: groupName, projectId: groupProjectId || undefined, projectColor: groupColor || undefined, tags: tagTitlesFor(state, sub) || undefined, dueWithTime: sub.dueWithTime || undefined, remindAt: sub.remindAt || undefined, timeSpent: sub.timeSpent || undefined, timeEstimate: sub.timeEstimate || undefined, deadlineDays: taskDeadlineDays(sub), recurs: sub.repeatCfgId ? 1 : undefined, issueKey: taskIssueKey(sub), issueSrc: taskIssueSrc(sub), priority: taskPriorityCode(sub) });
    }
  });
}

// Returns up to `limit` enabled, manipulable SimpleCounters ("habits" in the
// real app's own UI labeling), each with today's progress. "Done today"
// mirrors the majority of the real UI's own comparisons
// (habit-tracker.component.ts's getProgress/isSimpleCompletion,
// EMPTY_SIMPLE_COUNTER's own default): goal defaults to 1 when
// streakMinValue is unset, done means countOnDay[today] >= goal - this
// holds for StopWatch-type counters too (value/goal are both milliseconds
// there, not a plain count), which the watch shows with a live-ticking
// timer (long-select to start/stop) instead of the Select/long-select
// increment/decrement a plain ClickCounter row uses - see isStopwatch below
// and main.c's habits_menu_select_long_click. A RepeatedCountdownReminder
// counter (isCountdown) gets its own long-select-to-start/stop countdown
// timer too, but its value/goal stay a plain completed-rounds count, same
// units as ClickCounter - confirmed against the real
// simple-counter-button.component.ts: toggleStopwatch() (its click handler,
// shared with StopWatch) only starts/stops the countdown; the count itself
// only advances via countUpAndNextRepeatCountdownSession(), fired when the
// countdown reaches zero, not by any per-tick accumulation the way a
// StopWatch's ms-valued countOnDay works. countdownMs carries
// countdownDuration (the configured length of one round) for exactly that
// timer - 0/absent for every other type. Only isEnabled counters are
// included, matching selectEnabledSimpleCounters. Sorted plain
// alphabetically by title - done/not-done doesn't split the list into two
// blocks, since a habit's position jumping around as soon as it crosses its
// goal for the day makes a specific habit harder to find at a glance than a
// fixed alphabetical spot does.
// Streak handling mirrors the real app's get-simple-counter-streak-duration.ts.
// A counter with no streakMinValue has no streak (returns 0). "specific-days"
// mode counts only the weekdays flagged in streakWeekDays (SP's default counter
// has Mon-Fri) and an unset streakWeekDays is treated as "not configured" -> 0,
// exactly as SP does. "weekly-frequency" mode counts weeks (Mon-start) that hit
// streakWeeklyFrequency goal-met days, returning the summed day count. Callers
// gate all of this on isTrackStreaks (default true) - see getActiveHabits.

function streakDayConsidered(streakWeekDays, d) {
  return !!(streakWeekDays && streakWeekDays[d.getDay()]);
}

// Walk `d` backwards to the nearest weekday streakWeekDays counts (SP's
// setDayToLastConsideredWeekday - 7-step failsafe against an all-false mask).
function streakStepToConsidered(d, streakWeekDays) {
  for (var i = 0; i <= 7 && !streakDayConsidered(streakWeekDays, d); i++) {
    d.setDate(d.getDate() - 1);
  }
}

// Monday-anchored start of the week containing `date`, at local midnight.
function streakWeekStart(date) {
  var r = new Date(date);
  var day = r.getDay();
  r.setDate(r.getDate() - (day === 0 ? 6 : day - 1));
  r.setHours(0, 0, 0, 0);
  return r;
}

// Goal-met days in the 7 days from weekStart.
function streakWeekMetCount(weekStart, on, min) {
  var count = 0;
  for (var i = 0; i < 7; i++) {
    var d = new Date(weekStart);
    d.setDate(d.getDate() + i);
    if ((on[dateToDateStr(d)] || 0) >= min) {
      count++;
    }
  }
  return count;
}

function habitWeeklyFrequencyStreak(c) {
  var min = c.streakMinValue;
  var freq = c.streakWeeklyFrequency;
  if (!freq || freq < 1) {
    return 0;
  }
  var on = c.countOnDay || {};
  var currentWeekStart = streakWeekStart(logicalNow());
  var currentWeekCount = streakWeekMetCount(currentWeekStart, on, min);
  var isCurrentWeekMet = currentWeekCount >= freq;
  var weekStart = new Date(currentWeekStart);
  if (!isCurrentWeekMet) {
    weekStart.setDate(weekStart.getDate() - 7);
  }
  var total = 0;
  for (var guard = 0; guard < 520; guard++) {
    var wc = streakWeekMetCount(weekStart, on, min);
    if (wc < freq) {
      break;
    }
    total += wc;
    weekStart.setDate(weekStart.getDate() - 7);
  }
  if (total > 0 && !isCurrentWeekMet) {
    return total + currentWeekCount;
  }
  // SP intentionally shows the current week's progress when no full week has
  // met the goal yet, as encouragement.
  return total || currentWeekCount;
}

// Current streak. specific-days: consecutive considered weekdays meeting the
// goal, counting behind today when today isn't met yet. weekly-frequency: see
// habitWeeklyFrequencyStreak.
function habitStreak(c) {
  var min = c && c.streakMinValue;
  if (!min) {
    return 0;
  }
  if (c.streakMode === 'weekly-frequency') {
    return habitWeeklyFrequencyStreak(c);
  }
  if (!c.streakWeekDays) {
    return 0;
  }
  var on = c.countOnDay || {};
  var today = todayStr();
  var d = logicalNow();
  streakStepToConsidered(d, c.streakWeekDays);
  if (dateToDateStr(d) === today && (on[today] || 0) < min) {
    d.setDate(d.getDate() - 1);
    streakStepToConsidered(d, c.streakWeekDays);
  }
  var n = 0;
  for (var guard = 0; guard < 2000 && (on[dateToDateStr(d)] || 0) >= min; guard++) {
    n++;
    d.setDate(d.getDate() - 1);
    streakStepToConsidered(d, c.streakWeekDays);
  }
  return n;
}

// Earliest local Date among "YYYY-MM-DD" countOnDay keys, or null.
function streakEarliestDate(on) {
  var best = null;
  for (var k in on) {
    if (!on.hasOwnProperty(k)) {
      continue;
    }
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(k);
    if (m) {
      var t = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
      if (best === null || t < best) {
        best = t;
      }
    }
  }
  return best === null ? null : new Date(best);
}

// The record the current streak is measured against - the longest such run
// anywhere in this counter's history. Same mode split as habitStreak; the
// weekly-frequency variant sums met days over the longest run of consecutive
// completed weeks (partial current week excluded).
function habitBestStreak(c) {
  var min = c && c.streakMinValue;
  if (!min) {
    return 0;
  }
  var on = c.countOnDay || {};
  var earliest = streakEarliestDate(on);
  if (!earliest) {
    return 0;
  }
  if (c.streakMode === 'weekly-frequency') {
    var freq = c.streakWeeklyFrequency;
    if (!freq || freq < 1) {
      return 0;
    }
    var w = streakWeekStart(earliest);
    var currentWeekStart = streakWeekStart(logicalNow()).getTime();
    var runSum = 0;
    var wbest = 0;
    for (var wg = 0; wg < 1200 && w.getTime() < currentWeekStart; wg++) {
      var wc = streakWeekMetCount(w, on, min);
      runSum = wc >= freq ? runSum + wc : 0;
      if (runSum > wbest) {
        wbest = runSum;
      }
      w.setDate(w.getDate() + 7);
    }
    return wbest;
  }
  if (!c.streakWeekDays) {
    return 0;
  }
  var today = todayStr();
  var d = new Date(earliest);
  var run = 0;
  var best = 0;
  for (var g = 0; g < 4000; g++) {
    var ds = dateToDateStr(d);
    if (streakDayConsidered(c.streakWeekDays, d)) {
      if ((on[ds] || 0) >= min) {
        run++;
        if (run > best) {
          best = run;
        }
      } else if (ds !== today) {
        run = 0; // an unmet considered day in the past breaks the run
      }
    }
    if (ds === today) {
      break;
    }
    d.setDate(d.getDate() + 1);
  }
  return best;
}

function getActiveHabits(state, limit) {
  var counters = state.simpleCounter || {};
  var today = todayStr();
  var rows = Object.keys(counters)
    .map(function (id) { return counters[id]; })
    .filter(function (c) { return c && c.id && c.title && c.isEnabled; })
    .map(function (c) {
      var goal = c.streakMinValue || 1;
      var value = (c.countOnDay && c.countOnDay[today]) || 0;
      var isCountdown = c.type === 'RepeatedCountdownReminder';
      // isTrackStreaks defaults true (EMPTY_SIMPLE_COUNTER); when off, SP shows
      // no streak, so neither do we.
      var tracksStreak = c.isTrackStreaks !== false;
      return {
        id: c.id,
        title: c.title,
        value: value,
        goal: goal,
        done: value >= goal,
        isStopwatch: c.type === 'StopWatch',
        isCountdown: isCountdown,
        countdownMs: isCountdown ? (c.countdownDuration || 0) : 0,
        streak: tracksStreak ? habitStreak(c) : 0,
        bestStreak: tracksStreak ? habitBestStreak(c) : 0,
      };
    });
  rows.sort(function (a, b) { return titleCompare(a.title, b.title); });
  return rows.slice(0, limit);
}

// The watch's Stats page (a pinned row, non-aplite) - the headline numbers
// the desktop's Today panel shows, plus every project's task count.
//
//   estimateRemainingMs - over today's undone tasks, the sum of
//     max(0, timeEstimate - timeSpent). A parent that has subtasks is
//     summed from its own undone subtasks (SP treats the parent estimate
//     as a roll-up of them); a task with no subtasks uses its own figures.
//   workedTodayMs - the sum of timeSpentOnDay[today] across every leaf
//     task and subtask. Roll-up parents (those with subtasks) are skipped
//     so their children's time isn't counted twice.
//   projects - getProjectList order, each with taskCount = its undone,
//     non-backlog main tasks (matching the desktop sidebar's badge).
//
// The desktop's third headline, "time without a break", is local runtime
// state from its TakeABreakService (it resets on idle detection) and never
// enters the SuperSync op log - the watch fills that slot with its own
// current tracking-session length instead, computed on the watch.
function computeStats(state) {
  var tasks = state.task || {};
  var today = todayStr();
  var yesterday = yesterdayStr();
  var estimateRemainingMs = 0;
  var workedTodayMs = 0;
  var workedYesterdayMs = 0;
  var completedTodayCount = 0;
  var completedYesterdayCount = 0;

  // Last 7 days incl. today (oldest first) - a small worklog on the Stats page.
  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var weekBuckets = [0, 0, 0, 0, 0, 0, 0];
  var weekLabels = [];
  var weekIndex = {};
  for (var wi = 0; wi < 7; wi++) {
    var wd = logicalNow();
    wd.setDate(wd.getDate() - (6 - wi));
    weekIndex[dateToDateStr(wd)] = wi;
    weekLabels.push(wi === 6 ? 'Today' : DOW[wd.getDay()]);
  }
  var workedWeekMs = 0;

  Object.keys(tasks).forEach(function (id) {
    var t = tasks[id];
    if (!t || !t.title) {
      return;
    }
    var subIds = (t.subTaskIds || []).filter(function (s) { return tasks[s]; });
    var hasSubs = subIds.length > 0;

    if (!hasSubs) {
      workedTodayMs += (t.timeSpentOnDay && t.timeSpentOnDay[today]) || 0;
      workedYesterdayMs += (t.timeSpentOnDay && t.timeSpentOnDay[yesterday]) || 0;
      if (t.timeSpentOnDay) {
        Object.keys(t.timeSpentOnDay).forEach(function (ds) {
          if (ds in weekIndex) {
            var v = t.timeSpentOnDay[ds] || 0;
            weekBuckets[weekIndex[ds]] += v;
            workedWeekMs += v;
          }
        });
      }
    }
    // "Completed yesterday" leans on doneOn, which only survives replay for
    // watch-completed / recently-completed tasks - so it can undercount.
    if (t.isDone && t.doneOn && dateToDateStr(new Date(t.doneOn)) === yesterday) {
      completedYesterdayCount++;
    }

    if (!isMainTask(t)) {
      return;
    }
    var plannedToday = taskIsPlannedForToday(t, today) || subIds.some(function (sid) {
      return taskIsPlannedForToday(tasks[sid], today);
    });
    if (!plannedToday) {
      return;
    }
    // For a task with subtasks, count/estimate each subtask (SP treats the
    // parent as a roll-up); otherwise the task itself. "completed today" is
    // the done items among today's list - the desktop's "N of M done" - not
    // doneOn-dated, since doneOn only survives this replay for tasks
    // completed via the watch (see isHiddenDone's own comment).
    if (hasSubs) {
      subIds.forEach(function (sid) {
        var s = tasks[sid];
        if (!s) {
          return;
        }
        if (s.isDone) {
          completedTodayCount++;
        } else {
          estimateRemainingMs += Math.max(0, (s.timeEstimate || 0) - (s.timeSpent || 0));
        }
      });
    } else if (t.isDone) {
      completedTodayCount++;
    } else {
      estimateRemainingMs += Math.max(0, (t.timeEstimate || 0) - (t.timeSpent || 0));
    }
  });

  var projects = getProjectList(state).map(function (p) {
    var wantNoProject = p.id === NO_PROJECT_ID;
    var count = 0;
    Object.keys(tasks).forEach(function (id) {
      var t = tasks[id];
      if (!t || !t.title || !isMainTask(t) || t.isDone || t.__inBacklog) {
        return;
      }
      if (wantNoProject ? !t.projectId : t.projectId === p.id) {
        count++;
      }
    });
    return { id: p.id, title: p.title, taskCount: count };
  });

  // Per-day work-session span + break count from the timeTracking entity,
  // across every project/tag context for that date. s/e are minute-rounded
  // epoch ms; convert to minutes-since-local-midnight for the watch.
  var weekStart = [-1, -1, -1, -1, -1, -1, -1];
  var weekEnd = [-1, -1, -1, -1, -1, -1, -1];
  var weekBreaks = [0, 0, 0, 0, 0, 0, 0];
  var tt = state.timeTracking || {};
  ['project', 'tag'].forEach(function (bucket) {
    var b = tt[bucket] || {};
    Object.keys(b).forEach(function (ctxId) {
      var byDate = b[ctxId] || {};
      Object.keys(byDate).forEach(function (ds) {
        if (!(ds in weekIndex)) {
          return;
        }
        var wi = weekIndex[ds];
        var d = byDate[ds] || {};
        if (typeof d.s === 'number' && d.s > 0) {
          var sd = new Date(d.s);
          var sm = sd.getHours() * 60 + sd.getMinutes();
          if (weekStart[wi] < 0 || sm < weekStart[wi]) {
            weekStart[wi] = sm;
          }
        }
        if (typeof d.e === 'number' && d.e > 0) {
          var ed = new Date(d.e);
          var em = ed.getHours() * 60 + ed.getMinutes();
          if (em > weekEnd[wi]) {
            weekEnd[wi] = em;
          }
        }
        if (typeof d.b === 'number' && d.b > 0) {
          weekBreaks[wi] += d.b;
        }
      });
    });
  });

  var week = weekLabels.map(function (label, i) {
    return {
      label: label, ms: weekBuckets[i],
      startMin: weekStart[i], endMin: weekEnd[i], breaks: weekBreaks[i],
    };
  });

  return {
    estimateRemainingMs: estimateRemainingMs,
    workedTodayMs: workedTodayMs,
    workedYesterdayMs: workedYesterdayMs,
    completedTodayCount: completedTodayCount,
    completedYesterdayCount: completedYesterdayCount,
    projects: projects,
    week: week,
    workedWeekMs: workedWeekMs,
  };
}

// A shareable Markdown report of computeStats() + getActiveHabits(): a
// today/yesterday table, a 7-day worked-minutes bar (mermaid xychart-beta),
// an open-tasks-by-project pie, and a habit-streak bar + table. Rendered
// read-only on the settings page for the user to copy out - the watch/phone
// has nowhere to write a file. Pure formatting, no state access.
function statsToMarkdown(stats, habits) {
  stats = stats || {};
  habits = habits || [];
  var week = stats.week || [];

  function fmtDur(ms) {
    if (!ms || ms <= 0) { return '\u2014'; }
    var m = Math.round(ms / 60000);
    if (m < 1) { return '<1m'; }
    var h = Math.floor(m / 60);
    return h > 0 ? (h + 'h ' + (m % 60) + 'm') : (m + 'm');
  }
  function fmtClock(min) {
    if (min == null || min < 0) { return null; }
    return Math.floor(min / 60) + ':' + (min % 60 < 10 ? '0' : '') + (min % 60);
  }
  function fmtSpan(cell) {
    var a = fmtClock(cell && cell.startMin);
    var b = fmtClock(cell && cell.endMin);
    return (a && b) ? (a + '\u2013' + b) : '\u2014';
  }
  // mermaid category label - quote it, drop the chars that break the parser.
  function lbl(s) {
    return '"' + String(s).replace(/["\r\n[\]]/g, ' ').trim() + '"';
  }
  function cell(s) { return String(s).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' '); }

  var d = new Date();
  var p2 = function (n) { return (n < 10 ? '0' : '') + n; };
  var stamp = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) +
              ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());

  var today = week.length ? week[week.length - 1] : {};
  var yest = week.length >= 2 ? week[week.length - 2] : {};

  var L = [];
  L.push('# Super Productivity \u2014 stats');
  L.push('');
  L.push('_Exported ' + stamp + '_');
  L.push('');
  L.push('## Today & yesterday');
  L.push('');
  L.push('| | Today | Yesterday |');
  L.push('| --- | --- | --- |');
  L.push('| Worked | ' + fmtDur(stats.workedTodayMs) + ' | ' + fmtDur(stats.workedYesterdayMs) + ' |');
  L.push('| Tasks done | ' + (stats.completedTodayCount || 0) + ' | ' + (stats.completedYesterdayCount || 0) + ' |');
  L.push('| Est. remaining | ' + fmtDur(stats.estimateRemainingMs) + ' | \u2014 |');
  L.push('| Session | ' + fmtSpan(today) + ' | ' + fmtSpan(yest) + ' |');
  L.push('| Breaks | ' + ((today && today.breaks) || 0) + ' | ' + ((yest && yest.breaks) || 0) + ' |');
  L.push('');

  if (week.length) {
    L.push('## Minutes worked, last 7 days');
    L.push('');
    L.push('```mermaid');
    L.push('xychart-beta');
    L.push('    title "Minutes worked per day"');
    L.push('    x-axis [' + week.map(function (w) { return lbl(w.label); }).join(', ') + ']');
    L.push('    y-axis "Minutes"');
    L.push('    bar [' + week.map(function (w) { return Math.round((w.ms || 0) / 60000); }).join(', ') + ']');
    L.push('```');
    L.push('');
    L.push('Week total: **' + fmtDur(stats.workedWeekMs) + '**');
    L.push('');
  }

  var projs = (stats.projects || []).filter(function (x) { return x.taskCount > 0; });
  L.push('## Open tasks by project');
  L.push('');
  if (projs.length) {
    L.push('```mermaid');
    L.push('pie showData');
    L.push('    title Open tasks by project');
    projs.forEach(function (x) { L.push('    ' + lbl(x.title) + ' : ' + x.taskCount); });
    L.push('```');
  } else {
    L.push('_No open tasks._');
  }
  L.push('');

  var streaked = habits.filter(function (h) { return (h.streak || 0) > 0 || (h.bestStreak || 0) > 0; });
  if (streaked.length) {
    L.push('## Habit streaks');
    L.push('');
    L.push('```mermaid');
    L.push('xychart-beta');
    L.push('    title "Current streak (days)"');
    L.push('    x-axis [' + streaked.map(function (h) { return lbl(h.title); }).join(', ') + ']');
    L.push('    y-axis "Days"');
    L.push('    bar [' + streaked.map(function (h) { return h.streak || 0; }).join(', ') + ']');
    L.push('```');
    L.push('');
    L.push('| Habit | Current | Best |');
    L.push('| --- | --- | --- |');
    streaked.forEach(function (h) {
      L.push('| ' + cell(h.title) + ' | ' + (h.streak || 0) + ' | ' + (h.bestStreak || 0) + ' |');
    });
    L.push('');
  }

  return L.join('\n');
}

// Voice-search the whole task set (every project, backlog, future, done - the
// replayed state.task has them all) for tasks whose title contains every
// whitespace-separated token of `query`, case-insensitive. Undone first, then
// title order. Read-only result rows: title + the project it lives in (or
// "Backlog" / "No project" / a parent-task title for a subtask), plus done /
// due markers for the watch's line formatter.
function computeSearch(state, query, limit) {
  var tasks = state.task || {};
  // Split on anything that isn't a letter or digit (Latin + Latin-1/Extended)
  // so a dictated trailing "." or a hyphen doesn't wreck the match.
  var tokens = String(query || '').toLowerCase()
    .split(/[^a-z0-9À-ɏ]+/)
    .filter(Boolean);
  if (!tokens.length) {
    return [];
  }
  var projTitle = {};
  Object.keys(state.project || {}).forEach(function (id) {
    if (state.project[id]) { projTitle[id] = state.project[id].title; }
  });
  var hits = [];
  Object.keys(tasks).forEach(function (id) {
    var t = tasks[id];
    if (!t || !t.title) {
      return;
    }
    var hay = t.title.toLowerCase();
    if (!tokens.every(function (tok) { return hay.indexOf(tok) !== -1; })) {
      return;
    }
    var parent = t.parentId && tasks[t.parentId];
    var project = (t.projectId && projTitle[t.projectId]) ? projTitle[t.projectId]
      : (parent && parent.title) ? parent.title
      : 'No project';
    hits.push({
      title: (parent ? '» ' : '') + t.title,
      project: project,
      backlog: !!t.__inBacklog,
      done: !!t.isDone,
      dueDay: t.dueDay || null,
    });
  });
  hits.sort(function (a, b) {
    if (a.done !== b.done) { return a.done ? 1 : -1; }
    return titleCompare(a.title, b.title);
  });
  return hits.slice(0, limit || 40);
}

// ---- recurring-task occurrence projection (Upcoming page, phase B) ----
// A day-by-day scan mirroring super-productivity's getNextRepeatOccurrence
// predicates (DAILY/WEEKLY/MONTHLY/YEARLY, monthly Nth-weekday + last-day
// anchors, deletedInstanceDates). Not a perfect port - repeatFromCompletionDate
// is approximated from lastTaskCreationDay, and the whole thing is a preview,
// not the desktop's authoritative materialisation.

var REPEAT_WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

// "YYYY-MM-DD" -> local Date at midnight.
function parseDayStr(s) {
  var p = String(s).split('-');
  return new Date(parseInt(p[0], 10), parseInt(p[1], 10) - 1, parseInt(p[2], 10));
}

function diffInDays(fromDay, toDay) {
  return Math.round((parseDayStr(toDay).getTime() - parseDayStr(fromDay).getTime()) / 86400000);
}

// Shared by "group by deadline" and "group by planned date": a day-diff
// (from taskDeadlineDays/taskPlannedDays, undefined = none) -> a bucket
// label, matching the vocabulary main.c's own build_task_subtitle already
// uses for the same ranges ("! overdue"/"! today"/"! tomorrow"/weekday/
// "! Nd") so the two don't disagree. noneLabel is the caller's own "No
// deadline" / "No date" text for the undefined case.
var DAY_BUCKET_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function dayBucketLabel(diffDays, noneLabel) {
  if (diffDays === undefined || diffDays === null) {
    return noneLabel;
  }
  if (diffDays < 0) {
    return 'Overdue';
  }
  if (diffDays === 0) {
    return 'Today';
  }
  if (diffDays === 1) {
    return 'Tomorrow';
  }
  if (diffDays <= 6) {
    return DAY_BUCKET_WEEKDAYS[(new Date().getDay() + diffDays) % 7];
  }
  return 'Later';
}
// Sort key for a day-bucket group: ascending by the earliest diffDays that
// falls in it, undefined (the noneLabel bucket) sorts last.
function dayBucketRank(diffDays) {
  return diffDays === undefined || diffDays === null ? Infinity : diffDays;
}
function diffInMonths(fromDay, toDay) {
  var a = parseDayStr(fromDay), b = parseDayStr(toDay);
  return (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
}
function addDaysStr(dayStr, n) {
  var d = parseDayStr(dayStr);
  d.setDate(d.getDate() + n);
  return dateToDateStr(d);
}
function lastDayOfMonth(year, month0) {
  return new Date(year, month0 + 1, 0).getDate();
}
// nth (1-4) weekday of a month, or 5 = last. weekday: 0=Sun..6=Sat.
function nthWeekdayDate(year, month0, weekday, nth) {
  if (nth >= 5) {
    var last = lastDayOfMonth(year, month0);
    for (var d = last; d >= 1; d--) {
      if (new Date(year, month0, d).getDay() === weekday) {
        return d;
      }
    }
    return null;
  }
  var first = new Date(year, month0, 1).getDay();
  var offset = (weekday - first + 7) % 7;
  var day = 1 + offset + (nth - 1) * 7;
  return day <= lastDayOfMonth(year, month0) ? day : null;
}

function repeatMatchesDay(cfg, dayStr, startDay) {
  var every = cfg.repeatEvery > 0 ? cfg.repeatEvery : 1;
  var d = parseDayStr(dayStr);
  switch (cfg.repeatCycle) {
    case 'DAILY': {
      var dd = diffInDays(startDay, dayStr);
      return dd >= 0 && dd % every === 0;
    }
    case 'WEEKLY': {
      var dw = Math.floor(diffInDays(startDay, dayStr) / 7);
      return dw >= 0 && dw % every === 0 && cfg[REPEAT_WEEKDAYS[d.getDay()]] === true;
    }
    case 'MONTHLY': {
      var dm = diffInMonths(startDay, dayStr);
      if (dm < 0 || dm % every !== 0) {
        return false;
      }
      var hasNth = cfg.monthlyWeekOfMonth != null && cfg.monthlyWeekday != null;
      if (hasNth) {
        return d.getDate() === nthWeekdayDate(d.getFullYear(), d.getMonth(), cfg.monthlyWeekday, cfg.monthlyWeekOfMonth);
      }
      if (cfg.monthlyLastDay) {
        return d.getDate() === lastDayOfMonth(d.getFullYear(), d.getMonth());
      }
      var anchorDom = parseDayStr(startDay).getDate();
      return d.getDate() === Math.min(anchorDom, lastDayOfMonth(d.getFullYear(), d.getMonth()));
    }
    case 'YEARLY': {
      var s = parseDayStr(startDay);
      var yd = d.getFullYear() - s.getFullYear();
      if (yd < 0 || yd % every !== 0 || d.getMonth() !== s.getMonth()) {
        return false;
      }
      var anchorDay = Math.min(s.getDate(), lastDayOfMonth(d.getFullYear(), d.getMonth()));
      return d.getDate() === anchorDay;
    }
    default:
      return false;
  }
}

// Occurrence dates (YYYY-MM-DD) of `cfg` strictly within (fromDay, toDay],
// skipping days already materialised (<= lastTaskCreationDay) and deleted ones.
function repeatOccurrences(cfg, fromDay, toDay) {
  if (!cfg || cfg.isPaused || !cfg.title || !cfg.repeatCycle) {
    return [];
  }
  var startDay = (cfg.repeatFromCompletionDate && cfg.lastTaskCreationDay)
    ? cfg.lastTaskCreationDay
    : (cfg.startDate || '1970-01-01');
  var lastCreated = cfg.lastTaskCreationDay || null;
  var deleted = cfg.deletedInstanceDates || [];
  var out = [];
  var day = addDaysStr(fromDay, 1);
  var guard = 0;
  while (day <= toDay && guard++ < 400) {
    if ((!lastCreated || day > lastCreated) &&
        deleted.indexOf(day) === -1 &&
        repeatMatchesDay(cfg, day, startDay)) {
      out.push(day);
    }
    day = addDaysStr(day, 1);
  }
  return out;
}

var UPCOMING_HORIZON_DAYS = 21;

// The watch's optional "Upcoming" page: every not-done main task scheduled for
// a local day AFTER today - by dueDay, or by the local day of a dueWithTime.
// Today and the past are already covered by the today list / Schedule page.
// Sorted by day then time-of-day (dateless entries last within a day), capped.
// Two sources: tasks that already carry a future date (any date, capped by
// `limit`), and projected occurrences of recurring configs (repeatOccurrences,
// within UPCOMING_HORIZON_DAYS) that the desktop hasn't materialised yet -
// those are marked `recurring: true`. A projected occurrence whose day+title
// already appears as a real task is dropped. Phone-side: the watch has no
// future-date data of its own.
function computeUpcoming(state, limit) {
  var tasks = (state && state.task) || {};
  var projects = (state && state.project) || {};
  var repeatCfgs = (state && state.taskRepeatCfg) || {};
  var today = todayStr();
  var out = [];
  var seen = {}; // "day\x01title" of real tasks, to dedupe projected occurrences

  Object.keys(tasks).forEach(function (id) {
    var t = tasks[id];
    if (!t || !t.title || t.isDone || !isMainTask(t)) {
      return;
    }
    var day = null;
    var timeMin = -1;
    if (typeof t.dueWithTime === 'number' && isFinite(t.dueWithTime)) {
      var d = new Date(t.dueWithTime);
      day = dateToDateStr(d);
      timeMin = d.getHours() * 60 + d.getMinutes();
    } else if (t.dueDay) {
      day = String(t.dueDay);
    } else {
      return;
    }
    if (day <= today) {
      return;
    }
    var projTitle = t.projectId && projects[t.projectId] && projects[t.projectId].title;
    out.push({
      day: day,
      timeMin: timeMin,
      title: String(t.title),
      project: projTitle ? String(projTitle) : '',
    });
    seen[day + '\x01' + String(t.title)] = true;
  });

  var horizonDay = addDaysStr(today, UPCOMING_HORIZON_DAYS);
  Object.keys(repeatCfgs).forEach(function (id) {
    var cfg = repeatCfgs[id];
    var occ = repeatOccurrences(cfg, today, horizonDay);
    if (!occ.length) {
      return;
    }
    var startMin = -1;
    if (cfg.startTime && /^\d{1,2}:\d{2}/.test(cfg.startTime)) {
      var hm = cfg.startTime.split(':');
      startMin = parseInt(hm[0], 10) * 60 + parseInt(hm[1], 10);
    }
    var cfgProj = cfg.projectId && projects[cfg.projectId] && projects[cfg.projectId].title;
    occ.forEach(function (day) {
      if (seen[day + '\x01' + String(cfg.title)]) {
        return;
      }
      out.push({
        day: day,
        timeMin: startMin,
        title: String(cfg.title),
        project: cfgProj ? String(cfgProj) : '',
        recurring: true,
      });
    });
  });

  out.sort(function (a, b) {
    if (a.day !== b.day) {
      return a.day < b.day ? -1 : 1;
    }
    var am = a.timeMin < 0 ? 24 * 60 : a.timeMin;
    var bm = b.timeMin < 0 ? 24 * 60 : b.timeMin;
    return am - bm;
  });

  return out.slice(0, limit || 40);
}

// Calendar month view (watch, opt-in, emery-only): which day-of-month numbers
// (1-31) have at least one non-done task due, for year/month0 (0-11). Real
// dueDay/dueWithTime tasks only - no repeat-cfg projection like
// computeUpcoming's, so a browsed past or future month's dots mean "an actual
// task landed here", not a projected occurrence. Returns a bitmask, bit
// (day-1) set.
function computeCalendarMonthMask(state, year, month0) {
  var tasks = (state && state.task) || {};
  var prefix = year + '-' + (month0 + 1 < 10 ? '0' : '') + (month0 + 1);
  var mask = 0;
  Object.keys(tasks).forEach(function (id) {
    var t = tasks[id];
    if (!t || t.isDone || !isMainTask(t)) {
      return;
    }
    var day = null;
    if (typeof t.dueWithTime === 'number' && isFinite(t.dueWithTime)) {
      day = dateToDateStr(new Date(t.dueWithTime));
    } else if (t.dueDay) {
      day = String(t.dueDay);
    }
    if (!day || day.slice(0, 7) !== prefix) {
      return;
    }
    var dom = parseInt(day.slice(8, 10), 10);
    if (dom >= 1 && dom <= 31) {
      mask |= (1 << (dom - 1));
    }
  });
  return mask;
}

// Tasks due on exactly `dateStr` ("YYYY-MM-DD") - the calendar month view's
// day drill-down. Same task-row shape (and hideDone/graceMs handling) as
// getTagTasks, just filtered by due date instead of tag - the watch browses
// it via BROWSE_CALENDAR_DAY (see main.c's browse_descend), which reuses the
// Projects/Tags browser's own row rendering and action menu, so "Mark done"
// works there like anywhere else. Sorted by time of day; a due-that-day
// task with no time sorts last, same as computeUpcoming's own day-group
// ordering. Capped at `limit` rows.
function computeCalendarDay(state, dateStr, limit, hideDone, graceMs) {
  var allTasks = state.task || {};
  var mains = Object.keys(allTasks)
    .map(function (id) { return allTasks[id]; })
    .filter(function (t) { return t && t.title && isMainTask(t); })
    .filter(function (t) { return !isHiddenDone(t, hideDone, graceMs); })
    .filter(function (t) {
      var day = null;
      if (typeof t.dueWithTime === 'number' && isFinite(t.dueWithTime)) {
        day = dateToDateStr(new Date(t.dueWithTime));
      } else if (t.dueDay) {
        day = String(t.dueDay);
      }
      return day === dateStr;
    })
    .sort(function (a, b) {
      return dueTimeMinOrEnd(a) - dueTimeMinOrEnd(b);
    });
  var rows = [];
  mains.forEach(function (t) {
    var proj = t.projectId && state.project && state.project[t.projectId];
    pushTaskAndSubtasks(rows, state, allTasks, t, projectTitleFor(state, t),
                        t.projectId || undefined, proj ? projectColorRgb(proj) : undefined, hideDone, graceMs);
  });
  return rows.slice(0, limit);
}

// A task's minutes-since-midnight due time, or past end-of-day when it has
// no due TIME (still due that day via dueDay alone) - sorts timed tasks
// first, undated-but-due ones last, same convention computeUpcoming uses.
function dueTimeMinOrEnd(t) {
  if (typeof t.dueWithTime !== 'number' || !isFinite(t.dueWithTime)) {
    return 24 * 60;
  }
  var d = new Date(t.dueWithTime);
  return d.getHours() * 60 + d.getMinutes();
}

// Today-pinned standalone notes (the `note` entity, isPinnedToToday), oldest
// first by `created`. { title, body } - title is the first line, body the
// rest. The watch shows these on its optional Notes page.
function computeNotes(state, limit) {
  var notes = (state && state.note) || {};
  var out = Object.keys(notes)
    .map(function (id) { return notes[id]; })
    .filter(function (n) { return n && n.isPinnedToToday && typeof n.content === 'string' && n.content.trim(); })
    .sort(function (a, b) { return (a.created || 0) - (b.created || 0); })
    .slice(0, limit || 20)
    .map(function (n) {
      var lines = n.content.replace(/\r/g, '').split('\n');
      var title = (lines.shift() || '').trim();
      var body = lines.join('\n').trim();
      return { title: title, body: body };
    });
  return out;
}

var REPEAT_DOW = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
var REPEAT_DOW_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
var REPEAT_ORDINAL = ['', '1st', '2nd', '3rd', '4th', '5th'];

// Short human string for a taskRepeatCfg's cadence: "Daily", "Every 3 days",
// "Mon Wed Fri", "Weekly", "Monthly", "Monthly (2nd Tue)", "Yearly". Does not
// mention pause state - callers show that separately (cfg.isPaused).
function formatRepeatCfg(cfg) {
  if (!cfg) {
    return '';
  }
  var every = cfg.repeatEvery > 1 ? cfg.repeatEvery : 0;
  var s;
  switch (cfg.repeatCycle) {
    case 'DAILY':
      s = every ? 'Every ' + every + ' days' : 'Daily';
      break;
    case 'WEEKLY': {
      var days = [];
      for (var i = 0; i < 7; i++) {
        if (cfg[REPEAT_DOW[i]]) {
          days.push(REPEAT_DOW_SHORT[i]);
        }
      }
      s = days.length ? days.join(' ') : (every ? 'Every ' + every + ' weeks' : 'Weekly');
      break;
    }
    case 'MONTHLY':
      if (cfg.monthlyWeekOfMonth && cfg.monthlyWeekday != null) {
        var wk = cfg.monthlyWeekOfMonth === -1 ? 'last' : (REPEAT_ORDINAL[cfg.monthlyWeekOfMonth] || cfg.monthlyWeekOfMonth);
        s = 'Monthly (' + wk + ' ' + REPEAT_DOW_SHORT[cfg.monthlyWeekday] + ')';
      } else {
        s = every ? 'Every ' + every + ' months' : 'Monthly';
      }
      break;
    case 'YEARLY':
      s = every ? 'Every ' + every + ' years' : 'Yearly';
      break;
    default:
      s = 'Repeats';
  }
  return s;
}

module.exports = {
  emptyState: emptyState,
  applyOperation: applyOperation,
  applyOperations: applyOperations,
  getActiveTasks: getActiveTasks,
  getOverdueTaskIds: getOverdueTaskIds,
  ADD_OVERDUE_ID: ADD_OVERDUE_ID,
  getActiveHabits: getActiveHabits,
  habitStreak: habitStreak,
  habitBestStreak: habitBestStreak,
  getProjectList: getProjectList,
  getProjectTasks: getProjectTasks,
  getTagList: getTagList,
  getTagTasks: getTagTasks,
  getViewList: getViewList,
  getViewTasks: getViewTasks,
  isViewId: isViewId,
  computeStats: computeStats,
  statsToMarkdown: statsToMarkdown,
  computeSearch: computeSearch,
  computeUpcoming: computeUpcoming,
  computeCalendarMonthMask: computeCalendarMonthMask,
  computeCalendarDay: computeCalendarDay,
  computeNotes: computeNotes,
  formatRepeatCfg: formatRepeatCfg,
  setStartOfNextDayFromState: setStartOfNextDayFromState,
  repeatOccurrences: repeatOccurrences,
  NO_PROJECT_ID: NO_PROJECT_ID,
  todayStr: todayStr,
  msIsToday: msIsToday,
  yesterdayStr: yesterdayStr,
  dateToDateStr: dateToDateStr,
  HIDE_DONE_GRACE_MS: HIDE_DONE_GRACE_MS,
};
