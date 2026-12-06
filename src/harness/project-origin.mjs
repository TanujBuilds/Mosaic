// @ts-check
import {createHash} from 'node:crypto';
import {realpathSync, statSync} from 'node:fs';
import path from 'node:path';
import {checkoutGit, gitSync, repositoryGitMetadata} from '../project/git.mjs';

export const originIssue =
  'Use the original project’s Git root and a distinct clean linked worktree registered with it at the chosen commit.';

function canonicalRoot(value) {
  if (
    typeof value !== 'string' ||
    !path.isAbsolute(value) ||
    value.length > 4096 ||
    /[\x00-\x1f\x7f]/u.test(value) ||
    realpathSync.native(value) !== value
  )
    throw Error(originIssue);
  return value;
}

function directoryIdentity(directory) {
  const info = statSync(directory, {bigint: true});
  if (!info.isDirectory()) throw Error(originIssue);
  return [directory, String(info.dev), String(info.ino), String(info.birthtimeNs)];
}

function checkoutIdentity(root, adminPath) {
  const common = repositoryGitMetadata(root, {allowFilters: true});
  const admin = realpathSync.native(adminPath ?? gitSync(root, 'rev-parse', '--absolute-git-dir'));
  const identity = createHash('sha256')
    .update(JSON.stringify([root, common, admin].map(directoryIdentity)))
    .digest('hex');
  return {common, admin, identity};
}

const digestPattern = /^[a-f0-9]{64}$/u;

export function requireCleanOriginExecution(project) {
  const repo = project.repo;
  const staged = gitSync(
    repo,
    'diff-index',
    '--cached',
    '--name-only',
    '-z',
    '--ignore-submodules=none',
    project.baseCommit,
  );
  const index = gitSync(repo, 'ls-files', '-v', '--stage', '-z').split('\0').filter(Boolean);
  if (
    staged ||
    index.some(line => !/^H (?:100644|100755|120000) [a-f0-9]{40} 0\t/u.test(line)) ||
    gitSync(repo, 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=all') ||
    gitSync(repo, 'rev-parse', '--verify', 'HEAD^{commit}') !== project.baseCommit
  ) {
    throw Error('The linked execution checkout must be clean and still at the selected commit.');
  }
}

export function bindProjectOrigin(project, originRepo, cachedApproval) {
  const previous = cachedApproval?.project;
  // Exact command replay compares the saved approval even if either checkout has since moved.
  if (
    previous?.originRepo === originRepo &&
    previous.repo === project.repo &&
    previous.baseCommit === project.baseCommit &&
    digestPattern.test(cachedApproval.projectOriginIdentity ?? '') &&
    digestPattern.test(cachedApproval.projectCheckoutIdentity ?? '')
  ) {
    return {original: cachedApproval.projectOriginIdentity, approved: cachedApproval.projectCheckoutIdentity};
  }
  try {
    const approved = canonicalRoot(project.repo),
      original = canonicalRoot(originRepo);
    if (approved === original) throw Error(originIssue);
    const execution = checkoutIdentity(approved),
      origin = checkoutIdentity(original);
    if (
      execution.common !== origin.common ||
      execution.admin === execution.common ||
      gitSync(approved, 'rev-parse', '--verify', 'HEAD^{commit}') !== project.baseCommit
    )
      throw Error(originIssue);
    // Require both paths to be registered; sharing a common Git directory alone is insufficient.
    const entries = gitSync(approved, 'worktree', 'list', '--porcelain', '-z').split('\0\0');
    const roots = new Set(
      entries
        .map(entry => entry.split('\0', 1)[0])
        .filter(line => line.startsWith('worktree '))
        .map(line => line.slice(9)),
    );
    if (!roots.has(approved) || !roots.has(original)) throw Error(originIssue);
    return {original: origin.identity, approved: execution.identity};
  } catch {
    throw Object.assign(Error(originIssue), {code: 'invalid_project_origin'});
  }
}

function savedIdentity(goal, repo, manifestHash) {
  const manifest = goal.manifest;
  const project = manifest?.project;
  if (
    !project?.originRepo ||
    project.repo === project.originRepo ||
    (project.originRepo !== repo && project.repo !== repo) ||
    !digestPattern.test(manifest.projectOriginIdentity ?? '') ||
    !digestPattern.test(manifest.projectCheckoutIdentity ?? '')
  )
    return null;
  try {
    if (goal.hash !== manifestHash(manifest)) return null;
  } catch {
    return null;
  }
  return project.originRepo === repo ? manifest.projectOriginIdentity : manifest.projectCheckoutIdentity;
}

function isPathOnly(manifest) {
  return (
    !Object.hasOwn(manifest.project, 'originRepo') &&
    !Object.hasOwn(manifest, 'projectOriginIdentity') &&
    !Object.hasOwn(manifest, 'projectCheckoutIdentity')
  );
}

/**
 * @param {string} repo
 * @param {any} manifestHash
 * @param {{identity?: any, missingBases?: Set<any>}} [options]
 */
export function projectMembership(repo, manifestHash, {identity, missingBases = new Set()} = {}) {
  return goal => {
    const manifest = goal.manifest;
    const project = manifest?.project;
    if (!project) return false;
    if (isPathOnly(manifest)) {
      return project.repo === repo && !missingBases.has(project.baseCommit);
    }
    const expected = savedIdentity(goal, repo, manifestHash);
    if (!expected) return false;
    if (identity === undefined) {
      try {
        identity = checkoutIdentity(canonicalRoot(repo)).identity;
      } catch {
        identity = null;
      }
    }
    return expected === identity;
  };
}

// Old approvals have a path and commit but no checkout fingerprint. Exclude one only when
// a saved binding at that path conflicts with the current checkout and its base is absent.
export async function observedMembership(repo, admin, manifestHash, readRecords) {
  const {identity} = checkoutIdentity(repo, admin);
  const legacyBasesToCheck = readRecords(records => {
    const legacyBases = new Set();
    let foundConflictingCheckout = false;
    const namesCheckout = goal =>
      goal.manifest?.project?.repo === repo || goal.manifest?.project?.originRepo === repo;
    for (const goal of records.matching('goal', namesCheckout)) {
      if (isPathOnly(goal.manifest)) {
        const base = goal.manifest.project.baseCommit;
        if (/^[a-f0-9]{40}$/u.test(base)) legacyBases.add(base);
      } else if (!foundConflictingCheckout) {
        const previous = savedIdentity(goal, repo, manifestHash);
        if (previous && previous !== identity) foundConflictingCheckout = true;
      }
    }
    return foundConflictingCheckout ? legacyBases : [];
  });
  const missingBases = new Set();
  for (const base of legacyBasesToCheck) {
    try {
      await checkoutGit(repo, ['rev-parse', '--verify', '--quiet', base + '^{commit}'], {identityOnly: true});
    } catch (error) {
      if (error.code === 1 && !error.stderr) missingBases.add(base);
    }
  }
  return projectMembership(repo, manifestHash, {identity, missingBases});
}
