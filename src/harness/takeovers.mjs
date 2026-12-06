// @ts-check
// Takeover limit (roadmap R25). A takeover is recorded only as a
// task.taken_over event on the stuck task, so count those for the goal's tasks.
// The type!='model.output' term lets SQLite use the events_task_activity index.
const counts = new WeakMap();

export function takeoversUsed(store, goalId) {
  let read = counts.get(store.db);
  if (!read) {
    read = store.db.prepare(
      "SELECT count(*) AS n FROM events WHERE task_id=? AND type!='model.output' AND type='task.taken_over'",
    );
    counts.set(store.db, read);
  }
  return store.tasksForGoal(goalId).reduce((sum, task) => sum + read.get(task.id).n, 0);
}

/** The approved limit, or null for plans approved before the limit existed. */
export const takeoverLimit = goal =>
  Number.isInteger(goal?.manifest?.limits?.takeovers) ? goal.manifest.limits.takeovers : null;

/** Takeovers still allowed for a goal; Infinity when the plan sets no limit. */
export function takeoversLeft(store, goal) {
  const allowed = takeoverLimit(goal);
  return allowed === null ? Infinity : Math.max(0, allowed - takeoversUsed(store, goal.id));
}
