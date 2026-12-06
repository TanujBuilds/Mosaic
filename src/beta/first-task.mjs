// @ts-check
import {promptForChecks} from './first-task-checks.mjs';
import {savedCommit, savedDelivery} from '../harness/owner-inbox.mjs';
import {macGitReady, gitRecovery} from './git-readiness.mjs';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {lstat, mkdtemp, realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {promisify, stripVTControlCharacters} from 'node:util';
import {isNativeExecution, nativeRuntime} from '../harness/execution.mjs';
import {readOutcomeSnapshot} from '../harness/outcomes/snapshot.mjs';
import {client} from './client.mjs';
import {shellQuote} from './files.mjs';
import {nearestRepository} from '../harness/project-results.mjs';
import {getHost, hostEvidenceLines} from './hosts/index.mjs';
import {readHostConnection} from './hosts/connection-evidence.mjs';
import {configuredPolicies, readSettings} from './settings.mjs';

const usage = `Usage
  mosaic first-task [--repo PATH]
  mosaic first-task --demo
  mosaic first-task result [--repo PATH] [--before TASK_ID]
  mosaic first-task result --goal ID [--demo-run ID]
`;
const workflows = {
  collaborative: 'Collaborative',
  deepseek_only: 'API-worker-only (DeepSeek-only)',
  codex_only: 'Codex-only',
  overnight_review: 'Overnight review',
};
const modeHelp = {
  collaborative: 'Your coding app supervises and may implement alongside the API worker.',
  deepseek_only: 'The API worker plans and implements. Protected checks govern acceptance.',
  codex_only: 'Your coding app plans and implements without your API worker.',
  overnight_review: 'The API worker plans and implements. Review follows passing protected checks.',
};
const statuses = {
  draft: 'Prepared draft',
  active: 'Active',
  completed: 'Complete',
  ready_to_integrate: 'Ready to integrate',
  awaiting_review: 'Waiting for review',
  awaiting_legacy_review: 'Waiting for review',
  codex_ready: 'Ready in the coding app',
};
const reviewLabels = {
  host_review: 'coding app review',
  api_review: 'API review',
  codex_operator: 'operator review',
  codex_legacy: 'check-gated Codex review',
};
const demoPrefix = 'mosaic-first-task-';
const runProcess = promisify(execFile);
const id = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/;
const cancelled = Symbol('first task cancelled');
const display = value =>
  stripVTControlCharacters(typeof value === 'object' ? '' : String(value ?? '')).replace(
    /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/gu,
    ' ',
  );
const exact = value =>
  JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/gu,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
const line = (output, text = '') => output.write(text + '\n');
const status = value =>
  typeof value === 'string' && Object.hasOwn(statuses, value)
    ? statuses[value]
    : display(value).replaceAll('_', ' ');

/**
 * @param {string[]} args
 * @returns {any}
 */
function parseArgs(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) return {action: 'help'};
  if (args.length === 1 && args[0] === '--demo') return {action: 'demo'};
  if (args[0] === 'result' && args[1] === '--goal' && id.test(args[2] ?? '')) {
    if (args.length === 3) return {action: 'result', goalId: args[2]};
    if (args.length === 5 && args[3] === '--demo-run' && /^[a-zA-Z0-9]{6}$/.test(args[4])) {
      return {action: 'result', goalId: args[2], demoRun: args[4]};
    }
  }
  if (args[0] === 'result') {
    const result = {action: 'project-results'};
    for (let i = 1; i < args.length; i += 2) {
      const flag = args[i],
        value = args[i + 1];
      if (flag === '--repo' && !result.repo && value && !value.startsWith('--')) result.repo = value;
      else if (flag === '--before' && !result.beforeTaskId && id.test(value ?? ''))
        result.beforeTaskId = value;
      else throw Error(usage.trim());
    }
    return result;
  }
  if (!args.length) return {action: 'guide'};
  if (args.length === 2 && args[0] === '--repo' && args[1] && !args[1].startsWith('--')) {
    return {action: 'guide', repo: args[1]};
  }
  if (args.length === 1 && args[0] !== 'result' && !args[0].startsWith('-'))
    return {action: 'guide', repo: args[0]};
  throw Error(usage.trim());
}

/**
 * @param {any} input
 * @param {any} output
 * @param {(ask: (prompt: string) => Promise<string>) => Promise<any>} work
 * @returns {Promise<any>}
 */
async function withPrompts(input, output, work) {
  const rl = createInterface({input, output, terminal: !!input.isTTY && !!output.isTTY, historySize: 0});
  rl.once('SIGINT', () => rl.close());
  const iterator = rl[Symbol.asyncIterator]();
  try {
    return await work(async prompt => {
      output.write(prompt);
      const {done, value} = await iterator.next();
      if (done) throw cancelled;
      return value;
    });
  } finally {
    rl.close();
  }
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function textList(text) {
  const list = text.startsWith('[')
    ? JSON.parse(text)
    : text
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
  if (!Array.isArray(list) || list.some(item => typeof item !== 'string'))
    throw Error('Use a comma-separated list or a JSON list of strings.');
  return list;
}

/**
 * @param {any} output
 * @param {any[]} checks
 * @returns {void}
 */
function showChecks(output, checks) {
  for (const {id, argv, ...options} of checks) {
    const details = Object.keys(options).length ? `  ${exact(options)}` : '';
    line(output, `  ${display(id)}  ${exact(argv)}${details}`);
  }
}

/**
 * @param {any} output
 * @param {any} host
 * @param {any} connection
 * @returns {void}
 */
function showConnection(output, host, connection) {
  line(output, `Coding app: ${host.displayName} (saved selection)`);
  for (const observation of hostEvidenceLines(host.id, connection)) line(output, observation);
  if (!connection)
    line(
      output,
      `Coding-app connection unverified. Run mosaic connect for registration and a registry call in ${host.displayName}.`,
    );
}

/**
 * @param {any} output
 * @param {any} goal
 * @param {any} summary
 * @returns {void}
 */
function showDraft(output, goal, summary) {
  const {manifest} = goal;
  const {project} = manifest;
  const {limits} = summary;
  line(output);
  line(output, 'Review your saved draft');
  line(output, `Outcome: ${display(manifest.objective)}`);
  for (const criterion of manifest.acceptance) line(output, `  Acceptance: ${display(criterion)}`);
  line(output, `Workflow: ${workflows[manifest.mode.id]} (v${manifest.mode.version})`);
  if (manifest.reviewPolicy?.source === 'api') {
    line(
      output,
      `Review: API reviewer ${display(manifest.reviewPolicy.reviewer.id)} at ${display(manifest.reviewPolicy.reviewer.baseUrl)} after protected checks pass.`,
    );
  } else if (manifest.reviewPolicy?.source === 'host') {
    line(
      output,
      `Review: ${getHost(manifest.reviewPolicy.hostId).displayName} after protected checks pass. The app may use its cloud service.`,
    );
  } else {
    line(output, `Review: ${display(summary.roles.description)}`);
  }
  if (manifest.reviewPolicy)
    line(
      output,
      'Review can include changed and unchanged source files in the approved read scope and up to 4,096 characters each of stdout and stderr per check.',
    );
  if (manifest.providerPolicy) {
    const policy = manifest.providerPolicy;
    line(
      output,
      `Default worker: ${display(policy.defaultWorkerId)} · planner worker: ${display(policy.plannerWorkerId)}.`,
    );
    if (manifest.mode.planner === 'deepseek') {
      const planner = policy.workers.find(worker => worker.id === policy.plannerWorkerId);
      line(
        output,
        `Planning sends the objective, acceptance criteria, relative scope, check IDs and planning limits to ${display(planner.baseUrl)}.`,
      );
    }
    if (manifest.routingPolicy) {
      line(
        output,
        `Routing fallback: ${display(manifest.routingPolicy.defaultWorkerId)}. The saved routing rules may choose another approved worker.`,
      );
    }
    line(output, 'Worker connectivity and inference remain unverified.');
  }
  line(output, `Repository: ${display(project.repo)}`);
  line(output, `Committed base: ${project.baseCommit}`);
  line(output, `Read scope: ${exact(project.readPaths)}`);
  line(output, `Write scope: ${exact(project.writePaths)}`);
  line(output, 'Protected checks (literal executable and arguments)');
  showChecks(output, project.checks);
  line(
    output,
    `Goal limits: ${limits.hours} hour(s), ${limits.maxTasks} assignment(s), ${limits.reviewAgentRuns} separate reviewer run(s)` +
      (Number.isInteger(limits.takeovers) ? `, ${limits.takeovers} takeover(s) of a stuck worker.` : '.'),
  );
  const {seconds, attempts, modelCalls, reviews, questions} = limits.coding;
  line(
    output,
    `Per coding assignment: ${seconds}s, ${attempts} attempt(s), ${modelCalls} model request(s), ${reviews} review(s), ${questions} question(s).`,
  );
  if (limits.overnight) {
    const {maxBatches, maxExchanges, maxCorrections, reconnectMs} = limits.overnight;
    line(
      output,
      `Overnight limits: ${maxBatches} batch(es), ${maxExchanges} exchange(s), ${maxCorrections} correction(s), ${reconnectMs}ms to reconnect.`,
    );
    line(output, `Infrastructure preflight: ${exact(manifest.overnightPolicy.preflightCheckIds)}`);
    line(output, `Final-only checks: ${exact(manifest.overnightPolicy.finalOnlyCheckIds)}`);
  }
  line(output, `Goal ID: ${goal.id}`);
  line(output, `Approval hash: ${goal.hash}`);
}

/**
 * @param {any} output
 * @param {any} goal
 * @param {any} host
 * @returns {void}
 */
function handoff(output, goal, host) {
  const overnight = !!goal.manifest.overnightPolicy;
  const approval = overnight
    ? 'Ask for explicit authorization before running overnight_preflight on this hash and before activation.'
    : 'Ask for my explicit approval before activating this hash or starting work.';
  const runAssignment =
    {
      deepseek_only:
        "let the coordinator's API-worker planner create the one allowed coding assignment after activation",
      overnight_review:
        "let the coordinator's overnight planner create the one allowed coding stage after preflight and activation",
    }[goal.manifest.mode.id] ?? 'run one coding assignment after activation using the saved workflow';
  line(output);
  if (goal.manifest.reviewPolicy?.source === 'host') {
    const reviewer = getHost(goal.manifest.reviewPolicy.hostId).displayName;
    line(
      output,
      `Use an interactive ${reviewer} chat that can ask for tool approval. Keep it available through review so it can save its verdict before the task expires.`,
    );
  }
  line(output, `Paste into ${host.displayName} with mosaic-beta available`);
  line(
    output,
    `Open my Mosaic draft with mosaic-beta goal_get ${exact({goalId: goal.id})}. Confirm its status is draft and its approval hash is ${goal.hash}. Show me the scope, checks and limits. ${approval} After I approve activation and work, ${runAssignment} within the approved bounds. Follow the saved review policy and show the saved check, review, and integration state.`,
  );
  line(output, `Inspect this goal: mosaic first-task result --goal ${goal.id}`);
  line(
    output,
    'Find delivered changes from this project: mosaic first-task result --repo ' +
      shellQuote(goal.manifest.project.repo),
  );
}

/**
 * @param {any} output
 * @param {(prompt: string) => Promise<string>} ask
 * @param {{repo: string, settings: any, host: any, invoke: any, readPreset?: any}} context
 * @returns {Promise<number>}
 */
async function guidedTask(output, ask, {repo, settings, host, invoke, readPreset}) {
  const question = async prompt => (await ask(prompt)).trim();
  const policy = settings.schema === 2 ? configuredPolicies(settings).providerPolicy : null;
  const workerConfigured = !!(policy ?? settings.worker);
  const modeIds = workerConfigured ? Object.keys(workflows) : ['codex_only'];
  line(output, `Git project: ${display(repo)}`);
  let preset;
  try {
    preset = await readPreset?.(repo);
  } catch {
    line(output, 'Saved project suggestions are unavailable. Choose fresh settings for this draft.');
  }
  if (preset?.mode && modeIds.includes(preset.mode))
    line(output, `Saved workflow suggestion: ${workflows[preset.mode]}`);
  const suggestedWorker = policy?.workers.find(worker => worker.id === preset?.workerId);
  if (suggestedWorker) line(output, `Saved worker suggestion: ${display(suggestedWorker.id)}`);
  if (!workerConfigured)
    line(output, 'An API worker is needed for Collaborative, API-worker-only and Overnight review.');
  for (const [index, mode] of modeIds.entries()) {
    line(output, `  ${index + 1}. ${workflows[mode]} · ${modeHelp[mode]}`);
  }
  const modeChoice = await question('Choose a workflow, or type setup to return to worker setup: ');
  if (modeChoice.toLowerCase() === 'setup') {
    line(output, 'Run mosaic setup to configure an API worker, then return to mosaic first-task.');
    return 0;
  }
  const mode = modeIds[Number(modeChoice) - 1] ?? modeChoice.toLowerCase().replaceAll('-', '_');
  if (!modeIds.includes(mode)) {
    line(output, 'Choose a listed workflow explicitly and run mosaic first-task again.');
    return 1;
  }
  const objective = await question('What small coding task should Mosaic prepare? ');
  const criterion = await question('How will you know it is done? ');
  const readPaths = textList(
    await question('What may Mosaic read? Use comma-separated paths such as src/, checks/: '),
  );
  const writePaths = textList(
    await question('What may Mosaic edit? Use comma-separated paths within the read scope: '),
  );
  const savedChecks = preset?.checks ?? [];
  if (savedChecks.length) {
    line(
      output,
      `Saved protected check suggestions: ${savedChecks.map(check => display(check.id)).join(', ')}.`,
    );
    line(output, 'Enter the commands to include in this draft.');
  }
  const executionPolicy = settings.schema === 2 ? settings.execution : settings.executionPolicy;
  const resolveExecutable = isNativeExecution({executionPolicy})
    ? () => nativeRuntime(settings, executionPolicy.runtimeFingerprint).runtime.executable
    : null;
  const checks = await promptForChecks(question, message => line(output, message), resolveExecutable);
  if (checks === null) throw cancelled;
  let overnightPolicy;
  if (mode === 'overnight_review') {
    line(output, 'Choose checks that already pass on the committed base for infrastructure preflight.');
    showChecks(output, checks);
    overnightPolicy = {
      preflightCheckIds: textList(await question('Infrastructure preflight check IDs: ')),
      finalOnlyCheckIds: textList(await question('Final-only check IDs, or press Enter for none: ')),
    };
  }
  // The portable review service spends both the goal and assignment caps.
  const reviews = mode === 'deepseek_only' ? 0 : 1;
  const limits = {
    hours: 1,
    maxTasks: 1,
    reviewAgentRuns: reviews,
    taskLimits: {
      coding: {seconds: 1800, attempts: 2, modelCalls: mode === 'codex_only' ? 1 : 4, reviews, questions: 1},
    },
  };
  let providerPolicy, routingPolicy;
  if (
    mode !== 'codex_only' &&
    suggestedWorker &&
    suggestedWorker.id !== policy.defaultWorkerId &&
    /^y(es)?$/i.test(await question(`Use ${suggestedWorker.id} as the default worker for this draft? [y/N] `))
  ) {
    providerPolicy = {...policy, defaultWorkerId: suggestedWorker.id};
    if (settings.defaults.routing)
      routingPolicy = {...settings.defaults.routing, defaultWorkerId: suggestedWorker.id};
  }
  const details = {
    objective,
    acceptance: criterion ? [criterion] : [],
    mode,
    project: {repo, readPaths, writePaths, checks},
    limits,
    ...(overnightPolicy ? {overnightPolicy} : {}),
    ...(providerPolicy ? {providerPolicy} : {}),
    ...(routingPolicy ? {routingPolicy} : {}),
  };
  const submissionId = `first-task-${randomUUID()}`;
  const prepared = await invoke('assignment_prepare', {
    manifest: {submissionId, ...details},
    idempotencyKey: submissionId,
  });
  if (prepared.status === 'needs_input') {
    line(output, '\nDraft needs input');
    for (const issue of prepared.issues) line(output, `  ${display(issue.message)}`);
    return 1;
  }
  if (prepared.status !== 'prepared') throw Error('The coordinator did not return a prepared draft.');
  let goal;
  try {
    goal = await invoke('goal_get', {goalId: prepared.goalId});
  } catch (error) {
    line(
      output,
      `The coordinator saved draft ${prepared.goalId}. To inspect it, run mosaic first-task result --goal ${prepared.goalId}.`,
    );
    throw error;
  }
  if (goal.hash !== prepared.hash || goal.status !== 'draft') {
    line(
      output,
      `The saved goal changed after preparation. Inspect it with mosaic first-task result --goal ${goal.id}.`,
    );
    return 1;
  }
  showDraft(output, goal, prepared.summary);
  line(output, 'Saved as a draft. No work was started.');
  handoff(output, goal, host);
  return 0;
}

/**
 * @param {any} output
 * @param {string} label
 * @param {any} results
 * @returns {void}
 */
function checkEvidence(output, label, results) {
  const checks = Array.isArray(results) ? results.filter(check => typeof check?.id === 'string') : [];
  if (!checks.length) return line(output, `  ${label}: no saved check results.`);
  line(
    output,
    `  ${label}: ${checks.map(check => `${display(check.id)} ${check.passed === true ? 'passed' : check.passed === false ? 'failed' : 'unknown'}`).join(', ')}`,
  );
}

/**
 * @param {any} output
 * @param {any} goal
 * @param {any[]} tasks
 * @param {Map<any, any>} [integrationOperations]
 * @returns {void}
 */
function showResult(output, goal, tasks, integrationOperations = new Map()) {
  line(output, `Goal: ${display(goal.manifest.objective)}`);
  line(output, `Goal ID: ${goal.id} · ${status(goal.status)}`);
  if (goal.status === 'draft') line(output, `Approval hash: ${goal.hash}`);
  const codingTasks = tasks.filter(task => task.spec.kind === 'coding');
  if (!codingTasks.length) line(output, 'No saved coding results yet.');
  for (const task of codingTasks) {
    line(output, `\n${display(task.spec.objective)} · ${status(task.status)}`);
    line(output, `  Task ID: ${task.id}`);
    const failures = task.checkpoint?.repairFailure?.checks;
    const checked = Array.isArray(failures)
      ? failures.map(check => ({id: check?.id, passed: false}))
      : task.result?.checks;
    checkEvidence(output, 'Candidate checks', checked);
    const review = task.integration?.review;
    const decision =
      task.legacyDecision?.decision ??
      (Array.isArray(task.feedback)
        ? task.feedback.findLast(event => ['accept', 'revise'].includes(event?.decision))?.decision
        : null);
    if (review === 'none') line(output, '  Review: protected checks govern acceptance for this workflow.');
    else if (review === 'codex_native')
      line(output, '  Review: native completion recorded with protected checks.');
    else if (typeof review === 'string' && Object.hasOwn(reviewLabels, review))
      line(output, `  Review: accepted (${reviewLabels[review]}).`);
    else if (task.reviewAcceptance || (!goal.manifest.reviewPolicy && decision === 'accept'))
      line(output, '  Review: acceptance saved.');
    else if (task.status === 'awaiting_review') line(output, '  Review: awaiting a current review.');
    else if (decision === 'revise') line(output, '  Review: revision requested.');
    else line(output, '  Review: no saved decision.');
    const candidate = task.native?.worktree ?? task.result?.worktree;
    const commit = task.integration?.candidateCommit ?? task.native?.commit;
    if (typeof candidate === 'string' && candidate)
      line(output, `  Candidate checkout: ${display(candidate)}`);
    if (typeof commit === 'string' && commit) line(output, `  Candidate commit: ${display(commit)}`);
    const integratedCommit = task.status === 'accepted' && savedCommit(task);
    if (integratedCommit) {
      checkEvidence(output, 'Integration checks', task.integration.checks);
      const delivery = savedDelivery(goal, task);
      if (delivery?.branch) line(output, `  Integrated branch: ${display(delivery.branch)}`);
      line(output, `  Integrated commit: ${display(integratedCommit)}`);
      if (typeof task.integration.worktree === 'string' && task.integration.worktree)
        line(output, `  Integration checkout: ${display(task.integration.worktree)}`);
    } else if (integrationOperations.has(task.id)) {
      const operation = integrationOperations.get(task.id);
      line(output, `  Integration: last operation ${display(operation.status)} · ${display(operation.id)}`);
    } else {
      line(output, '  Integration: no saved commit.');
    }
  }
}

/**
 * @param {any} output
 * @param {string} parent
 * @param {string} run
 * @param {string} goalId
 * @returns {Promise<void>}
 */
async function demoResult(output, parent, run, goalId) {
  const root = path.join(parent, demoPrefix + run);
  for (const dir of [root, path.join(root, 'state')]) {
    const info = await lstat(dir);
    if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
      throw Error('Unsafe first-task demo directory.');
  }
  const snapshot = readOutcomeSnapshot({stateRoot: path.join(root, 'state'), goalId});
  const goal = snapshot.goals.find(record => record.id === goalId);
  if (!goal || goal.manifest.environment !== 'fixture') throw Error('The demo goal is unavailable.');
  line(output, 'Scripted demo · saved fixture evidence · no live providers');
  showResult(output, goal, snapshot.tasks);
  if (!snapshot.coverage.complete) line(output, 'Some saved demo evidence was unavailable.');
}

/**
 * @param {any} output
 * @param {string} parent
 * @param {() => Promise<boolean>} [gitReady]
 * @returns {Promise<void>}
 */
async function runDemo(output, parent, gitReady = macGitReady) {
  if ((await gitReady()) === false) throw Error(gitRecovery);
  const root = await mkdtemp(path.join(parent, demoPrefix));
  const run = path.basename(root).slice(demoPrefix.length);
  // Keep the literal import visible to the installed package's source closure.
  const script = `import {createOutcomeDemo} from '../harness/outcomes/demo.mjs';
    const {goalId} = await createOutcomeDemo(process.argv[1], {firstTask: true});
    process.stdout.write(goalId);`;
  const {stdout: goalId} = await runProcess(
    process.execPath,
    ['--input-type=module', '--eval', script, root],
    {
      cwd: import.meta.dirname,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
      timeout: 30_000,
      maxBuffer: 65_536,
    },
  );
  if (!id.test(goalId)) throw Error('The first-task demo did not save a valid goal ID.');
  await demoResult(output, parent, run, goalId);
  line(output, `\nReopen saved demo: mosaic first-task result --goal ${goalId} --demo-run ${run}`);
}

/**
 * @param {any} paths
 * @param {string[]} [args]
 * @param {any} [options]
 * @returns {Promise<number>}
 */
export async function runFirstTask(paths, args = [], options = {}) {
  const {action, repo: explicitRepo, goalId, demoRun, beforeTaskId} = parseArgs(args);
  const {
    input = process.stdin,
    output = process.stdout,
    cwd = process.cwd(),
    demoParent = os.tmpdir(),
    invoke = client(paths),
    ask,
    readPreset,
    loadSettings = readSettings,
  } = options;
  if (action === 'help') {
    output.write(usage);
    return 0;
  }
  if (action === 'demo' || demoRun) {
    const parent = await realpath(demoParent);
    if (demoRun) await demoResult(output, parent, demoRun, goalId);
    else await runDemo(output, parent, options.gitReady);
    return 0;
  }
  if (action === 'project-results') {
    const repo =
      explicitRepo && !path.isAbsolute(explicitRepo) ? cwd + path.sep + explicitRepo : (explicitRepo ?? cwd);
    const result = await invoke('project_results', {repo, ...(beforeTaskId ? {beforeTaskId} : {})});
    if (!result.deliveries.length) line(output, 'No saved coding deliveries for this Git project.');
    for (const delivery of result.deliveries) {
      line(output, display(delivery.objective));
      if (delivery.branch) line(output, '  Integrated branch: ' + display(delivery.branch));
      line(output, '  Integrated commit: ' + display(delivery.commit));
      line(output, '  Goal ID: ' + display(delivery.goalId) + ' · Task ID: ' + display(delivery.taskId));
    }
    if (result.nextBeforeTaskId)
      line(
        output,
        'For older deliveries in this project, rerun this command with --before ' +
          display(result.nextBeforeTaskId) +
          '.',
      );
    return 0;
  }
  if (action === 'result') {
    const goal = await invoke('owner_goal_view', {goalId, view: 'coding_result'});
    if (goal?.id !== goalId) throw Error('Saved goal identity does not match the requested goal.');
    const ownerView = goal.tasks.some(task => task.spec.kind === 'coding' && !savedCommit(task))
      ? await invoke('owner_goal_view', {goalId}).catch(() => null)
      : null;
    const operations = new Map(
      (ownerView?.tasks ?? [])
        .filter(task => task.lastIntegrationOperation)
        .map(task => [task.id, task.lastIntegrationOperation]),
    );
    showResult(output, goal, goal.tasks, operations);
    return 0;
  }

  const repo = explicitRepo
    ? path.isAbsolute(explicitRepo)
      ? explicitRepo
      : `${cwd}${path.sep}${explicitRepo}`
    : await nearestRepository(cwd);
  if (!repo) {
    line(
      output,
      'Open your Git project or use mosaic first-task --repo PATH. To try a sample, use mosaic first-task --demo.',
    );
    return 1;
  }
  const settings = await loadSettings(paths);
  if (!settings) {
    line(output, 'Run mosaic setup to choose your coding app, or try mosaic first-task --demo.');
    return 1;
  }
  line(output, 'Prepare your first coding task');
  const host = getHost(settings.host?.id ?? 'codex');
  const connection = await readHostConnection(paths, {includeProject: true, settings}).catch(() => null);
  showConnection(output, host, connection);
  const guide = prompt => guidedTask(output, prompt, {repo, settings, host, invoke, readPreset});
  try {
    return await (ask ? guide(ask) : withPrompts(input, output, guide));
  } catch (error) {
    if (error !== cancelled) throw error;
    line(output, '\nFirst task setup ended.');
    return 1;
  }
}
