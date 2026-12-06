// @ts-check
import {digest} from './contracts.mjs';
import {observedMembership, projectMembership} from './project-origin.mjs';
import {lstat, realpath, stat} from 'node:fs/promises';
import path from 'node:path';
import {currentSavedReview, savedReviewAssignment, withDeliveryRecords} from './delivery-records.mjs';
import {checkoutGit} from '../project/git.mjs';
import {savedCommit, savedDelivery, terminalText} from './owner-inbox.mjs';

export async function nearestRepository(directory) {
  let current = await realpath(directory);
  const possibleGitDirs = [];
  for (;;) {
    try {
      await lstat(path.join(current, '.git'));
      // Git stops discovery at an inner bare repository, even inside another worktree.
      for (const candidate of possibleGitDirs) {
        try {
          await checkoutGit(current, ['rev-parse', '--resolve-git-dir', candidate], {identityOnly: true});
        } catch (error) {
          if (error.code === 128) continue;
          throw error;
        }
        return null;
      }
      return current;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      await lstat(path.join(current, 'HEAD'));
      possibleGitDirs.push(current);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function listProjectDeliveries(db, repo, beforeTaskId, member = projectMembership(repo, digest)) {
  return withDeliveryRecords(db, records => projectPage(records, repo, beforeTaskId, member));
}

function projectPage(records, repo, beforeTaskId, member) {
  const projects = new Map();
  for (const goal of records.matching('goal', member)) {
    projects.set(goal.id, {integration: goal.integration});
  }
  if (!projects.size && beforeTaskId === undefined) return {repo, deliveries: []};
  const inProject = task =>
    projects.has(task.goalId) &&
    task.status === 'accepted' &&
    task.spec?.kind === 'coding' &&
    Boolean(savedCommit(task));
  const before = beforeTaskId === undefined ? undefined : records.cursor(beforeTaskId, inProject);
  const deliveries = [];
  for (const task of records.matching('task', inProject, {before, newest: true})) {
    if (deliveries.length === 50) return {repo, deliveries, nextBeforeTaskId: deliveries.at(-1).taskId};
    const objective = typeof task.spec.objective === 'string' ? task.spec.objective.slice(0, 160) : '';
    deliveries.push({
      goalId: task.goalId,
      taskId: task.id,
      objective: terminalText(objective),
      branch: savedDelivery(projects.get(task.goalId), task)?.branch ?? null,
      commit: task.integration.commit,
    });
  }
  return {repo, deliveries};
}

async function currentProject(repo, db) {
  if (typeof repo !== 'string' || !path.isAbsolute(repo) || /[\x00-\x1f\x7f]/u.test(repo)) {
    throw Error('Pass an absolute directory in the open Git project.');
  }
  try {
    const directory = await realpath(repo);
    if (!(await stat(directory)).isDirectory() || directory.split(path.sep).includes('.git')) throw Error();
    const root = await nearestRepository(directory);
    if (!root) throw Error();
    const paths = await checkoutGit(root, ['rev-parse', '--show-toplevel', '--absolute-git-dir'], {
      identityOnly: true,
    });
    const [top, admin, ...extra] = paths.replace(/\n$/u, '').split('\n');
    if (!admin || extra.length || (await realpath(top)) !== root) throw Error();
    const member = await observedMembership(root, admin, digest, read => withDeliveryRecords(db, read));
    return {root, member};
  } catch {
    throw Error('Open a Git worktree or pass a directory inside it to find its saved results.');
  }
}

const pendingStatuses = new Set(['draft', 'active', 'paused', 'stopped']);

export function listProjectPending(db, repo, beforeGoalId, member = projectMembership(repo, digest)) {
  return withDeliveryRecords(db, records => {
    const inProject = goal => pendingStatuses.has(goal.status) && member(goal);
    let before;
    if (beforeGoalId !== undefined) {
      const cursor = records.entry('goal', beforeGoalId, inProject);
      if (!cursor)
        throw Error('The cursor does not identify pending work in this project. Start the lookup again.');
      before = cursor.position;
    }
    const goals = [],
      active = new Map();
    let nextBeforeGoalId;
    for (const goal of records.matching('goal', inProject, {before, newest: true})) {
      if (goals.length === 50) {
        nextBeforeGoalId = goals.at(-1).goalId;
        break;
      }
      const objective =
        typeof goal.manifest.objective === 'string' ? goal.manifest.objective.slice(0, 240) : '';
      const summary = {goalId: goal.id, status: goal.status, objective: terminalText(objective)};
      goals.push(summary);
      if (goal.status === 'active' && Number.isSafeInteger(goal.version) && goal.version > 0) {
        active.set(goal.id, {goal, summary});
      }
    }
    if (active.size) {
      const currentReview = task => currentSavedReview(active.get(task.goalId)?.goal, task);
      for (const task of records.matching('task', currentReview, {newest: true})) {
        const {summary, goal} = active.get(task.goalId);
        const reviews = (summary.pendingReviews ??= []);
        // The current goal pins one assignment for each review status, portable or legacy.
        const group = reviews.find(item => item.status === task.status);
        if (group) {
          group.count++;
          delete group.taskId;
        } else {
          reviews.push({
            taskId: task.id,
            status: task.status,
            ...savedReviewAssignment(goal, task),
            count: 1,
          });
        }
      }
    }
    return {repo, goals, ...(nextBeforeGoalId ? {nextBeforeGoalId} : {})};
  });
}

export async function projectResults(c, {repo, beforeTaskId}) {
  const {root, member} = await currentProject(repo, c.store.db);
  return listProjectDeliveries(c.store.db, root, beforeTaskId, member);
}

export function listProjectReviews(
  db,
  repo,
  goalId,
  beforeReviewTaskId,
  member = projectMembership(repo, digest),
) {
  return withDeliveryRecords(db, records => {
    const entry = records.entry('goal', goalId, goal => goal.status === 'active' && member(goal));
    if (!entry) throw Error('Select an active goal returned by project_pending in this checkout.');
    const goal = entry.value;
    const matches = task => currentSavedReview(goal, task);
    const before =
      beforeReviewTaskId === undefined ? undefined : records.entry('task', beforeReviewTaskId, matches);
    if (before === null) throw Error('The review cursor does not identify a current review for this goal.');
    const reviews = [];
    for (const task of records.matching('task', matches, {before: before?.position, newest: true})) {
      if (reviews.length === 50)
        return {repo, goalId, reviews, nextBeforeReviewTaskId: reviews.at(-1).taskId};
      const objective = typeof task.spec.objective === 'string' ? task.spec.objective.slice(0, 240) : '';
      reviews.push({
        taskId: task.id,
        status: task.status,
        ...savedReviewAssignment(goal, task),
        objective: terminalText(objective),
      });
    }
    return {repo, goalId, reviews};
  });
}

export async function projectPending(c, {repo, beforeGoalId, reviewGoalId, beforeReviewTaskId}) {
  if (
    (reviewGoalId === undefined && beforeReviewTaskId !== undefined) ||
    (reviewGoalId !== undefined && beforeGoalId !== undefined)
  ) {
    throw Error(
      'Use beforeGoalId for project goals, or reviewGoalId with an optional beforeReviewTaskId for its reviews.',
    );
  }
  const {root, member} = await currentProject(repo, c.store.db);
  return reviewGoalId === undefined
    ? listProjectPending(c.store.db, root, beforeGoalId, member)
    : listProjectReviews(c.store.db, root, reviewGoalId, beforeReviewTaskId, member);
}
