// @ts-check
import {originIssue} from './project-origin.mjs';
import {bindHostCheckCommands, bindNativeCheckCommands} from './draft-checks.mjs';
import {isNativeExecution, nativeRuntime} from './execution.mjs';
import {lstat, realpath} from 'node:fs/promises';
import path from 'node:path';
import {digest, goalDispatchInputSchema} from './contracts.mjs';
import {isOvernightV2} from './overnight.mjs';
import {matches, protectedPath, relativePath, secretPath} from '../project/contracts.mjs';
import {MAX_PLANNING_CONTEXT_BYTES} from '../project/planning-limits.mjs';
import {assignmentSummary} from './assignment-summary.mjs';
import {planIssues} from './approved-split.mjs';
import {checkoutGit, repositoryGitMetadata} from '../project/git.mjs';

export const assignmentManifestSchema = {
  type: 'object',
  description:
    'Full or partial coding goal manifest. Provide submissionId, objective, acceptance, the selected mode, project repo/readPaths/writePaths/checks, and limits hours/maxTasks/reviewAgentRuns. Per-task attempts and reviews belong in limits.taskLimits.coding alongside seconds, modelCalls and questions. Each check takes a lowercase id and literal argv, e.g. {"id":"tests","argv":["node","--test"]}. Use the project’s actual command. Use src/ for an approved directory and src/file.mjs for one file. When the owner selects a commit, pass its exact 40-character SHA as project.baseCommit, including on a clean linked worktree. For a Codex-only task moved into a separate linked worktree at the owner’s choice, also pass the original checkout root as project.originRepo and show both roots in the draft. Omit the field only when the current checkout HEAD is the intended starting point and no specific commit was chosen. Check environment overrides are unsupported. Optional plan: {version:1,width?:1-4,pieces:[{key,objective,readPaths,writePaths,dependsOnKeys,worker}]}.',
};

const versionsByMode = new Map([
  ['collaborative', [1]],
  ['deepseek_only', [1]],
  ['codex_only', [1]],
  ['overnight_review', [2, 1]],
]);
const sha = /^[0-9a-f]{40}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 20000) =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const list = (value, valid) => Array.isArray(value) && value.length <= 100 && value.every(valid);
const unique = value => new Set(value).size === value.length;
const issue = (code, field, message) => ({code, field, message});

function sensitivePath(file) {
  return (
    secretPath(file) ||
    file
      .split('/')
      .some(part =>
        /^(?:\.envrc|\.docker|\.gnupg|\.kube|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|\.?(?:secrets?|credentials?|tokens?)(?:\.(?:json|toml|ya?ml|ini|txt))?)$/i.test(
          part,
        ),
      )
  );
}

function validScope(scope) {
  if (!text(scope, 2000) || /[\x00-\x1f\x7f]/.test(scope)) return false;
  try {
    relativePath(scope.endsWith('/') ? scope.slice(0, -1) : scope);
    return true;
  } catch {
    return false;
  }
}

function inspectInput(raw, registry, c) {
  const issues = [];
  const need = (value, field, valid, message) => {
    if (value == null || value === '' || (Array.isArray(value) && !value.length))
      issues.push(issue('missing_input', field, message));
    else if (!valid(value)) issues.push(issue('invalid_input', field, message));
  };
  const fields = (value, allowed, field) => {
    if (value !== undefined && (!object(value) || Object.keys(value).some(key => !allowed.includes(key)))) {
      issues.push(issue('invalid_input', field, 'Provide an object with only supported fields.'));
    }
  };
  fields(raw, Object.keys(goalDispatchInputSchema.properties), 'manifest');
  need(
    raw.submissionId,
    'submissionId',
    value => text(value, 120) && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value),
    'Provide a stable submission ID using letters, numbers, underscores or hyphens.',
  );
  need(raw.objective, 'objective', text, 'Describe the coding outcome.');
  need(
    raw.acceptance,
    'acceptance',
    value => list(value, item => text(item)) && unique(value),
    'List the distinct conditions that will demonstrate acceptance.',
  );
  need(
    raw.mode,
    'mode',
    value => versionsByMode.has(value),
    'Choose collaborative, deepseek_only, codex_only or overnight_review.',
  );
  let mode;
  const versions = versionsByMode.get(raw.mode);
  if (versions) {
    try {
      const version = raw.modeVersion === undefined ? versions[0] : raw.modeVersion;
      if (!versions.includes(version)) throw Error();
      mode = registry.mode(raw.mode, version);
    } catch {
      issues.push(issue('invalid_input', 'modeVersion', 'Choose a built-in version of the selected mode.'));
    }
  }
  if (raw.researchPolicy !== undefined)
    issues.push(issue('unsupported_policy', 'researchPolicy', 'Assignment preparation covers coding.'));
  if (raw.environment !== undefined && !['live', 'fixture'].includes(raw.environment)) {
    issues.push(
      issue('invalid_input', 'environment', 'Choose live or fixture if specifying an execution environment.'),
    );
  }

  const project = object(raw.project) ? raw.project : {};
  fields(
    raw.project,
    ['repo', 'originRepo', 'baseCommit', 'readPaths', 'writePaths', 'checks', 'behavioralChecks'],
    'project',
  );
  need(
    project.repo,
    'project.repo',
    value => text(value, 4096) && path.isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value),
    'Provide the absolute path of the intended Git checkout root.',
  );
  if (Object.hasOwn(project, 'originRepo')) {
    if (
      raw.mode !== 'codex_only' ||
      !text(project.originRepo, 4096) ||
      !path.isAbsolute(project.originRepo) ||
      /[\x00-\x1f\x7f]/u.test(project.originRepo)
    )
      issues.push(issue('invalid_project_origin', 'project.originRepo', originIssue));
    if (project.baseCommit === undefined)
      issues.push(
        issue('missing_input', 'project.baseCommit', 'Pass the exact commit chosen for the linked checkout.'),
      );
  }
  if (
    project.baseCommit !== undefined &&
    (typeof project.baseCommit !== 'string' || !sha.test(project.baseCommit))
  ) {
    issues.push(
      issue(
        'invalid_input',
        'project.baseCommit',
        'Provide the full 40-character SHA for the selected commit.',
      ),
    );
  }
  for (const name of ['readPaths', 'writePaths']) {
    const scopes = project[name];
    need(
      scopes,
      `project.${name}`,
      value => list(value, validScope) && unique(value),
      'List distinct repository-relative paths. End directory scopes with a slash.',
    );
    if (!list(scopes, validScope)) continue;
    if (scopes.some(sensitivePath))
      issues.push(
        issue('secret_path', `project.${name}`, 'Remove secret-like paths from the approved scope.'),
      );
    if (name === 'writePaths' && scopes.some(protectedPath))
      issues.push(
        issue('protected_path', 'project.writePaths', 'Remove protected paths from the editable scope.'),
      );
  }
  if (
    list(project.readPaths, validScope) &&
    project.readPaths.length &&
    list(project.writePaths, validScope) &&
    project.writePaths.some(scope => !matches(scope, project.readPaths))
  ) {
    issues.push(
      issue(
        'outside_read_scope',
        'project.writePaths',
        'Keep editable paths within the approved read scope.',
      ),
    );
  }
  need(
    project.checks,
    'project.checks',
    value => list(value, object),
    'List the explicitly approved checks by ID and literal argv.',
  );
  if (list(project.checks, object)) {
    const ids = new Set();
    for (const [index, check] of project.checks.entries()) {
      const field = `project.checks.${index}`;
      if (Object.hasOwn(check, 'env'))
        issues.push(
          issue('check_env_unsupported', `${field}.env`, 'Supply checks without environment overrides.'),
        );
      fields(check, ['id', 'argv', 'timeoutMs', 'screenshots', 'env'], field);
      need(
        check.id,
        `${field}.id`,
        value => text(value, 120) && /^[a-z0-9-]+$/.test(value) && !ids.has(value),
        'Use a unique lowercase check ID with letters, numbers or hyphens.',
      );
      ids.add(check.id);
      need(
        check.argv,
        `${field}.argv`,
        value =>
          list(value, arg => typeof arg === 'string' && arg.length <= 40000 && !arg.includes('\0')) &&
          text(value[0], 40000),
        'Provide a literal argument array beginning with an executable.',
      );
      if (
        check.timeoutMs !== undefined &&
        (!Number.isInteger(check.timeoutMs) || check.timeoutMs < 100 || check.timeoutMs > 600000)
      ) {
        issues.push(
          issue(
            'invalid_input',
            `${field}.timeoutMs`,
            'Set an integer check timeout between 100 and 600000 milliseconds.',
          ),
        );
      }
      if (
        check.screenshots !== undefined &&
        !list(
          check.screenshots,
          file => validScope(file) && file.startsWith('.overnight-output/') && file.endsWith('.png'),
        )
      ) {
        issues.push(
          issue(
            'invalid_input',
            `${field}.screenshots`,
            'List repository-relative PNG paths under .overnight-output/.',
          ),
        );
      }
    }
  }

  const limits = object(raw.limits) ? raw.limits : {};
  fields(raw.limits, ['hours', 'maxTasks', 'reviewAgentRuns', 'takeovers', 'taskLimits'], 'limits');
  const maxTasks = isOvernightV2({mode}) ? 10 : 100;
  const maxReviewers = mode && mode.review !== 'operator' && !raw.reviewPolicy && !c?.selectedHost ? 0 : 10;
  for (const [name, min, max] of [
    ['hours', 1, 24],
    ['maxTasks', 1, maxTasks],
    ['reviewAgentRuns', 0, maxReviewers],
  ]) {
    need(
      limits[name],
      `limits.${name}`,
      value => Number.isInteger(value) && value >= min && value <= max,
      `Explicitly set ${name} to ${min === max ? min : `${min}–${max}`}.`,
    );
  }
  if (
    Object.hasOwn(limits, 'takeovers') &&
    !(Number.isInteger(limits.takeovers) && limits.takeovers >= 0 && limits.takeovers <= 10)
  )
    issues.push(
      issue('invalid_input', 'limits.takeovers', 'Set takeovers to 0–10, or leave it out for no limit.'),
    );
  if (isOvernightV2({mode})) {
    const policy = object(raw.overnightPolicy) ? raw.overnightPolicy : {};
    need(
      policy.preflightCheckIds,
      'overnightPolicy.preflightCheckIds',
      value => list(value, id => text(id)),
      'Select at least one approved infrastructure preflight check.',
    );
    if (!list(policy.finalOnlyCheckIds, id => text(id)))
      issues.push(
        issue(
          'invalid_input',
          'overnightPolicy.finalOnlyCheckIds',
          'List approved final-only check IDs, or explicitly provide an empty list.',
        ),
      );
  } else if (mode && raw.overnightPolicy !== undefined) {
    issues.push(
      issue('unsupported_policy', 'overnightPolicy', 'Overnight policy requires overnight_review version 2.'),
    );
  }
  return {issues, mode};
}

// Presets only need verified Git identity, so allow dirty checkouts here.
export async function repositoryCommonDirectory(value) {
  if (!path.isAbsolute(value) || /[\x00-\x1f\x7f]/u.test(value))
    throw Error('Choose an absolute Git repository root.');
  try {
    const repo = await realpath(value);
    const common = repositoryGitMetadata(repo, {allowFilters: true});
    const root = (await checkoutGit(repo, ['rev-parse', '--show-toplevel'], {identityOnly: true})).replace(
      /\n$/,
      '',
    );
    if ((await realpath(root)) !== repo) throw Error();
    return common;
  } catch {
    throw Error('Choose an accessible Git worktree root with supported configuration.');
  }
}

async function inspectCheckout(project, codexIntake) {
  const failure = (code, message, field = 'project.repo') => ({issue: issue(code, field, message)});
  let repo, git;
  try {
    repo = await realpath(project.repo);
  } catch {
    return failure('unresolved_repository', 'Select the exact root of an accessible Git worktree.');
  }
  const filter = () =>
    failure(
      'unsupported_git_filter',
      'Choose a checkout without configured Git clean, smudge or process filters or tracked paths using filter attributes. Git LFS is the one supported filter; its files stay read-only.',
    );
  const checkoutFailure = (error, fallback) => {
    if (error.code === 'unsupported_config')
      return failure(
        'unsupported_config',
        'Select a checkout with regular Git config and info metadata, without config includes, symlinks or alternate worktree paths.',
      );
    if (error.code === 'unsupported_git_filter') return filter();
    return fallback;
  };
  try {
    git = (args, input) => checkoutGit(repo, args, {input, intake: true});
    const root = (await git(['rev-parse', '--show-toplevel'])).replace(/\n$/, '');
    if ((await realpath(root)) !== repo) throw Error();
  } catch (error) {
    return checkoutFailure(
      error,
      failure('unresolved_repository', 'Select the exact root of an accessible Git worktree.'),
    );
  }

  const head = async () => (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  let baseCommit;
  try {
    baseCommit = await head();
  } catch (error) {
    return checkoutFailure(
      error,
      failure(
        'missing_commit',
        'The selected checkout has no resolvable committed HEAD. Review and save the intended work through your chosen commit workflow, or select a clean checkout with a committed HEAD, then prepare again.',
      ),
    );
  }
  if (!sha.test(baseCommit))
    return failure('unsupported_commit', 'The selected checkout must use 40-character commit IDs.');
  if (project.baseCommit !== undefined && project.baseCommit !== baseCommit) {
    return failure(
      'base_mismatch',
      'The supplied base does not match the selected checkout HEAD. Keep the selected commit. Review the checkout and prepare again with the same project.baseCommit from a clean checkout at that commit. Ask the owner before choosing a different base. Any new draft requires its own approval.',
      'project.baseCommit',
    );
  }

  try {
    const dirty = () =>
      failure(
        'dirty_repository',
        `The selected checkout has staged, unstaged or untracked changes. If the owner has not chosen a starting point, ask whether to include local edits or start from commit ${baseCommit}. ` +
          'To include local edits, let the owner review and save the intended changes through their chosen workflow, then prepare again. ' +
          'If the owner chooses that commit, create or select a clean linked Git worktree at that exact commit. Pass the chosen SHA as project.baseCommit when preparing there with the same requested scope and checks. ' +
          (codexIntake ? 'Also pass this original checkout’s absolute root as project.originRepo. ' : '') +
          'Leave the original checkout and its local changes in place.',
      );
    // The worktree probe ignores submodules to avoid entering other checkouts.
    // Compare the cached index separately so this cannot hide staged gitlinks.
    const staged = await git([
      'diff-index',
      '--cached',
      '--name-only',
      '-z',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      baseCommit,
    ]);
    if (staged) return dirty();
    const index = (await git(['ls-files', '-v', '--stage', '-z'])).split('\0').filter(Boolean);
    if (
      index.some(
        entry => entry.includes('\ufffd') || !/^H (?:100644|100755|120000) [0-9a-f]{40} 0\t/.test(entry),
      )
    ) {
      return failure(
        'unsupported_index',
        'Use a checkout with a complete index and no submodules or hidden tracked changes.',
      );
    }
    const tracked = new Map(index.map(entry => [entry.slice(entry.indexOf('\t') + 1), entry.slice(2, 8)]));
    // A repository attribute can select a driver from suppressed system/user config.
    // Fail closed even if the driver is unavailable here. The one exception is
    // Git LFS, which Mosaic's Git settings never run: LFS files stay pointers
    // and integration refuses any change to them (read-only LFS, R44).
    if (tracked.size) {
      const attributes = (
        await git(['check-attr', '--all', '--stdin', '-z'], [...tracked.keys()].join('\0') + '\0')
      ).split('\0');
      for (let index = 1; index + 1 < attributes.length; index += 3)
        if (attributes[index] === 'filter' && attributes[index + 1] !== 'lfs') return filter();
    }
    const status = await git([
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=normal',
      '--ignore-submodules=all',
    ]);
    if (status) return dirty();
    if ((await head()) !== baseCommit)
      return failure('base_changed', 'The checkout HEAD changed while preparation was reading it.');
    return {repo, baseCommit, tracked};
  } catch (error) {
    return checkoutFailure(
      error,
      failure('checkout_unverified', 'Git could not verify the checkout using bounded read-only inspection.'),
    );
  }
}

function ambiguousFutureScope(file, checkout) {
  // Names in the Git index establish exact literal spelling, including on a case-insensitive checkout.
  const punctuation = /[*?\[\]{}]|[@+!]\(/u;
  if (!punctuation.test(file)) return false;
  if (!checkout.trackedDirectories) {
    const directories = new Set(['.']);
    for (const name of checkout.tracked.keys()) {
      for (
        let parent = path.posix.dirname(name);
        !directories.has(parent);
        parent = path.posix.dirname(parent)
      )
        directories.add(parent);
    }
    checkout.trackedDirectories = directories;
  }
  let directory = path.posix.dirname(file);
  while (!checkout.trackedDirectories.has(directory)) directory = path.posix.dirname(directory);
  const prefix = directory === '.' ? '' : directory + '/';
  const missing = file.slice(prefix.length);
  if (punctuation.test(missing)) return true;
  // A literal directory can contain the start of a parenthesized extglob that ends in a missing component.
  if (!missing.includes(')')) return false;
  let groupDepth = 0;
  for (const [token] of prefix.matchAll(/[@+!]\(|[()]/gu)) {
    if (token === ')') groupDepth = Math.max(0, groupDepth - 1);
    else if (token.length === 2 || groupDepth) groupDepth++;
  }
  return groupDepth > 0;
}

async function scopeProblem(checkout, scope, write, field, literalPaths) {
  const {repo, tracked} = checkout;
  const problem = (message, code = 'unsafe_scope') => issue(code, field, message);
  const directory = scope.endsWith('/');
  const file = directory ? scope.slice(0, -1) : scope;
  let entry,
    current = repo;
  const segments = file.split('/');
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      entry = await lstat(current);
    } catch (error) {
      if (error.code !== 'ENOENT')
        return problem('The approved path could not be resolved within the checkout.');
      if (literalPaths && !literalPaths.has(scope) && ambiguousFutureScope(file, checkout)) {
        return problem(
          'Mosaic treats path names literally. This missing path contains wildcard punctuation. List the approved files or use a trailing slash for an approved directory. If the owner explicitly means this future literal name, include the same scope in literalPaths.',
          'ambiguous_scope',
        );
      }
      entry = undefined;
      break;
    }
    if (entry.isSymbolicLink()) return problem('Approved paths must not pass through a symlink.');
  }
  if (entry && !entry.isDirectory() && !entry.isFile()) return problem('Choose a regular file or directory.');
  const actualDirectory = entry ? entry.isDirectory() : directory;
  const files = actualDirectory
    ? [...tracked.keys()].filter(candidate => candidate.startsWith(file + '/'))
    : tracked.has(file)
      ? [file]
      : [];
  if (entry && !files.length)
    return problem(
      'Existing approved paths must be part of the committed checkout. Omit this scope and keep other approved tracked entries, or ask the owner to choose another scope.',
    );
  let restriction;
  if (files.some(sensitivePath)) restriction = 'The selected directory includes a tracked secret-like path.';
  else if (files.some(candidate => tracked.get(candidate) === '120000'))
    restriction = 'The selected scope includes a tracked symlink.';
  else if (write && files.some(protectedPath))
    restriction = 'The selected editable directory includes a tracked protected path.';
  if (restriction) {
    const eligible = files.some(
      candidate =>
        validScope(candidate) &&
        !sensitivePath(candidate) &&
        tracked.get(candidate) !== '120000' &&
        (!write || !protectedPath(candidate)),
    );
    return problem(
      restriction +
        (eligible
          ? ' List only eligible files the owner approved.'
          : ' Omit this scope. Keep other eligible paths already approved, or ask the owner to choose another scope.'),
    );
  }
  if (entry?.isDirectory() && !directory)
    return problem(
      'This path is a directory. Use a trailing slash only if its contents were approved. Otherwise list the approved files or ask the owner which files to include.',
      'scope_syntax',
    );
  if (entry?.isFile() && directory)
    return problem(
      'This path is a file. If the owner meant the exact file, remove its trailing slash. Otherwise ask which paths to include.',
      'scope_syntax',
    );
}

async function inspectScopeEntries(checkout, project, literalPaths) {
  const issues = [];
  for (const name of ['readPaths', 'writePaths']) {
    const scopes = project[name];
    if (!Array.isArray(scopes) || scopes.length > 100) continue;
    for (const [index, scope] of scopes.entries()) {
      if (!validScope(scope) || sensitivePath(scope) || (name === 'writePaths' && protectedPath(scope)))
        continue;
      const problem = await scopeProblem(
        checkout,
        scope,
        name === 'writePaths',
        `project.${name}.${index}`,
        literalPaths,
      );
      if (problem) issues.push(problem);
    }
  }
  return issues;
}

async function planningScopeProblem({repo, tracked}, readPaths) {
  // The planning packet includes JSON envelopes and escaped contents. File sizes
  // give a lower bound without reading the project text before approval.
  let bytes = 2;
  let count = 0;
  for (const file of tracked.keys()) {
    if (!matches(file, readPaths)) continue;
    let stat;
    try {
      stat = await lstat(path.join(repo, file));
    } catch {
      return issue(
        'checkout_unverified',
        'project.readPaths',
        'The selected files changed or became unavailable. Check the scope and prepare again.',
      );
    }
    if (!stat.isFile())
      return issue(
        'checkout_unverified',
        'project.readPaths',
        'The selected files changed. Check the scope and prepare again.',
      );
    const envelope = {path: file, hash: '0'.repeat(64), content: ''};
    bytes += stat.size + Buffer.byteLength(JSON.stringify(envelope)) + (count++ > 0 ? 1 : 0);
    if (bytes > MAX_PLANNING_CONTEXT_BYTES) {
      return issue(
        'planning_scope_too_large',
        'project.readPaths',
        'The selected files exceed the 512 KiB planning limit. Choose the implementation files, necessary references and protected check scripts in readPaths, then prepare again.',
      );
    }
  }
}

// An optional approved split (R33), checked against the same worker pool that
// preparation will pin, so the draft lists every plan problem at once.
function inspectPlan(raw, mode, c, legacy) {
  if (raw.plan === undefined || !mode) return [];
  let policies = raw;
  if (!legacy)
    try {
      policies = c.configuredPreparation(raw);
    } catch {}
  return planIssues(raw.plan, {
    mode,
    project: object(raw.project) ? raw.project : null,
    limits: object(raw.limits) ? raw.limits : {},
    providerPolicy: policies.providerPolicy,
    routingPolicy: policies.routingPolicy,
    reviewPolicy: policies.reviewPolicy,
  }).map(({code, field, message}) => issue(code, field, message));
}

/**
 * @param {any} raw
 * @param {any} c
 * @param {{legacy?: boolean, literalPaths?: any}} opts
 */
async function resolveAssignment(raw, c, {legacy = false, literalPaths} = {}) {
  const {issues, mode} = inspectInput(raw, c.registry, c);
  issues.push(...inspectPlan(raw, mode, c, legacy));
  const codexIntake = !legacy && raw.mode === 'codex_only';
  if (legacy && raw.project?.originRepo !== undefined)
    issues.push(
      issue(
        'invalid_project_origin',
        'project.originRepo',
        'Original project associations require portable Codex-only preparation.',
      ),
    );
  if (
    literalPaths !== undefined &&
    (!codexIntake ||
      !Array.isArray(literalPaths) ||
      literalPaths.length > 200 ||
      !literalPaths.every(validScope) ||
      !unique(literalPaths) ||
      literalPaths.some(
        scope =>
          ![raw.project?.readPaths, raw.project?.writePaths].some(
            paths => Array.isArray(paths) && paths.includes(scope),
          ),
      ))
  ) {
    issues.push(
      issue(
        'invalid_input',
        'literalPaths',
        'Confirm only distinct literal paths already listed in this Codex task’s read or write scope.',
      ),
    );
  }
  const confirmedLiterals = codexIntake ? new Set(Array.isArray(literalPaths) ? literalPaths : []) : null;
  const checkout = issues.some(item => ['project.repo', 'project.baseCommit'].includes(item.field))
    ? null
    : await inspectCheckout(raw.project, codexIntake);
  if (checkout?.issue) issues.push(checkout.issue);
  else if (checkout) issues.push(...(await inspectScopeEntries(checkout, raw.project, confirmedLiterals)));
  let checks = raw.project?.checks;
  const executionPolicy = raw.executionPolicy ?? c.executionPolicy;
  const validArgv = !issues.some(
    item => item.field === 'project.checks' || /^project\.checks\.\d+\.argv$/u.test(item.field),
  );
  if (checkout && !checkout.issue && !legacy && isNativeExecution({executionPolicy}) && validArgv) {
    try {
      const executable = nativeRuntime(c.executionConfig, executionPolicy.runtimeFingerprint).runtime
        .executable;
      checks = bindNativeCheckCommands(checks, executable);
      if (!checks)
        issues.push(
          issue(
            'unsupported_launcher',
            'project.checks',
            'Use a Node check such as node checks/verify.mjs. Mosaic binds its bundled Node executable before approval.',
          ),
        );
    } catch {
      issues.push(
        issue(
          'runtime_unavailable',
          'project.checks',
          'Run mosaic doctor to verify the installed protected-check runtime.',
        ),
      );
    }
  } else if (checkout && !checkout.issue && !legacy && validArgv && Array.isArray(checks)) {
    // The check sandbox has a short fixed PATH. Bind commands like npm to
    // the path this Mac uses so the approved draft shows what will run.
    const bound = bindHostCheckCommands(checks);
    checks = bound.checks;
    if (bound.missing.length)
      issues.push(
        issue(
          'check_command_not_found',
          'project.checks',
          `Mosaic could not find ${bound.missing.join(', ')} on this Mac. Use node (for example node --test) or the command's absolute path.`,
        ),
      );
  }
  if (issues.length) return {issues};
  const {repo, baseCommit} = checkout;
  const manifest = {...raw, modeVersion: mode.version, project: {...raw.project, repo, baseCommit, checks}};
  if (raw.project.originRepo !== undefined) {
    try {
      manifest.project.originRepo = await realpath(raw.project.originRepo);
    } catch {
      return {issues: [issue('invalid_project_origin', 'project.originRepo', originIssue)]};
    }
  }
  let expectedHash, checkPlanningScope;
  try {
    const prepared = legacy
      ? c.goalManifest(manifest, undefined, {historic: true})
      : c.goalManifest(c.reviewPreparation(manifest, {portable: true}));
    if (c.beta && prepared.reviewPolicy) {
      const limits = prepared.limits;
      if (limits.reviewAgentRuns === 0)
        issues.push(
          issue(
            'review_budget_required',
            'limits.reviewAgentRuns',
            'This workflow needs an independent review before integration. Propose at least one review run in the draft, or stop if the owner requested zero.',
          ),
        );
      if (limits.taskLimits?.coding?.reviews === 0)
        issues.push(
          issue(
            'review_budget_required',
            'limits.taskLimits.coding.reviews',
            'Allow at least one coding review in the draft to deliver a reviewed commit. Keep an explicit zero limit until the owner changes it.',
          ),
        );
    }
    expectedHash = digest(prepared);
    // Codex-only goals without a worker policy initialize a private integration checkout.
    checkPlanningScope = !legacy && raw.mode === 'codex_only' && !prepared.providerPolicy;
  } catch (error) {
    if (error.code === 'invalid_project_origin')
      return {issues: [issue(error.code, 'project.originRepo', originIssue)]};
    if (typeof error.field === 'string' && error.field.startsWith('plan'))
      return {issues: [issue(error.code, error.field, error.hint ?? error.message)]};
    return {
      issues: [
        issue(
          'invalid_manifest',
          'manifest',
          'Check the remaining fields against the coding goal manifest contract.',
        ),
      ],
    };
  }
  if (!issues.length && checkPlanningScope) {
    const problem = await planningScopeProblem(checkout, raw.project.readPaths);
    if (problem) issues.push(problem);
  }
  return {issues, manifest, expectedHash};
}

/**
 * @param {any} c
 * @param {any} raw
 * @param {string} key
 * @param {{legacy?: boolean, literalPaths?: any}} opts
 */
export async function prepareAssignment(c, raw = {}, key, {legacy = false, literalPaths} = {}) {
  if (legacy && (c.beta || raw.providerPolicy || raw.reviewPolicy || raw.routingPolicy))
    throw Error('Legacy assignment cannot select portable policy');
  const command = {op: 'assignment.prepare', manifest: raw};
  if (literalPaths !== undefined) command.literalPaths = literalPaths;
  const unresolved = Symbol();
  try {
    // Replay or reject changed input before reading a checkout that may have moved on.
    return c.store.command(key, command, () => {
      throw unresolved;
    });
  } catch (error) {
    if (error !== unresolved) throw error;
  }
  const {issues, manifest, expectedHash} = await resolveAssignment(raw, c, {legacy, literalPaths});
  try {
    return c.store.command(key, command, () => {
      if (issues.length) throw unresolved;
      const goal = (legacy ? c.prepareLegacyGoal.bind(c) : c.preparePortableGoal.bind(c))(
        manifest,
        `assignment-goal-${digest(key)}`,
      );
      if (goal.status !== 'draft' || goal.hash !== expectedHash) {
        throw Error('Submission conflict: the existing goal is no longer the exact draft.');
      }
      return {
        status: 'prepared',
        goalId: goal.id,
        hash: goal.hash,
        summary: assignmentSummary(goal.manifest),
      };
    });
  } catch (error) {
    if (error !== unresolved) throw error;
    return {status: 'needs_input', issues};
  }
}
