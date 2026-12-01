import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {startApi} from '../src/harness/api.mjs';
import {ResearchAdapter} from '../src/harness/research.mjs';
import {git} from '../src/project/process.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'harness-browser-')),
  c = new Coordinator({root}),
  token = 'b'.repeat(64),
  dispatcher = new Dispatcher({c, config: {environment: 'fixture'}}),
  api = await startApi({dispatcher, token});
const g = c.prepareGoal(
  {
    submissionId: 'browser',
    objective: 'Compare durable queues for one AI worker',
    acceptance: ['Cited comparison and recovery evidence'],
    environment: 'fixture',
  },
  'prepare',
);
c.activateGoal({goalId: g.id, hash: g.hash}, 'activate');
const a = c.submitTask(
  {
    goalId: g.id,
    submissionId: 'question',
    kind: 'research',
    objective: 'Investigate crash recovery',
    acceptance: ['Primary sources'],
  },
  'a',
);
c.claimNext('fixture');
c.ask(
  a.id,
  'Should recovery prioritize a lost response or a repeated side effect?',
  {phase: 'sources'},
  'fixture',
);
const b = c.submitTask(
  {
    goalId: g.id,
    submissionId: 'queued',
    kind: 'research',
    objective: 'Compare SQLite WAL and filesystem queues',
    acceptance: ['Two primary sources'],
  },
  'b',
);
const native = c.submitTask(
  {
    goalId: g.id,
    submissionId: 'native',
    actor: 'codex',
    kind: 'consult',
    objective: 'Explain verified recovery',
    acceptance: ['Native result saved'],
  },
  'native',
);
const report = c.submitTask(
    {
      goalId: g.id,
      submissionId: 'report',
      kind: 'research',
      priority: 'blocking',
      objective: 'Collected fixture report',
      acceptance: ['Safe artifacts'],
    },
    'report',
  ),
  directory = path.join(root, 'research-results', report.id);
await mkdir(directory, {recursive: true});
await writeFile(
  path.join(directory, 'report.md'),
  '# Saved report\n<script>window.harnessPoison = 1</script>',
);
c.claimNext('fixture-report');
c.completeTask(report.id, {directory, checksumsVerified: true}, 'fixture-report');
const learningGoal = c.prepareGoal(
  {
    submissionId: 'learning-browser',
    objective: 'Inspect protected learning',
    acceptance: ['Preserve history'],
    environment: 'fixture',
    project: {
      repo: '/fixture/browser',
      baseCommit: 'a'.repeat(40),
      readPaths: ['src/'],
      writePaths: ['src/'],
      checks: [{id: 'verify', argv: ['node', 'checks/verify.mjs']}],
    },
  },
  'learning-goal',
);
c.activateGoal({goalId: learningGoal.id, hash: learningGoal.hash}, 'learning-goal-activate');
const source = c.submitTask(
    {
      goalId: learningGoal.id,
      submissionId: 'source',
      kind: 'coding',
      objective: 'Implement source',
      acceptance: ['Pass'],
    },
    'learning-source',
  ),
  observation = c.emit('attempt.protocol_failed', learningGoal.id, source.id, {reason: 'Response truncated'}),
  outcome = c.learning.capture(source.id, observation),
  maintenance = c.submitTask(
    {
      goalId: learningGoal.id,
      submissionId: 'learn',
      actor: 'codex',
      kind: 'learning',
      objective: 'Maintain safe edit batches',
      acceptance: ['Protected evaluation'],
    },
    'maintenance',
  );
c.startNativeText({taskId: maintenance.id}, 'maintenance-start');
const lesson = c.learning.propose(
  maintenance.id,
  {
    family: 'edit_batch',
    scope: 'project',
    parameters: {maxFiles: 1, maxBytes: 24576},
    evidence: [outcome.id],
    rationale: 'Reduce truncation',
  },
  'lesson',
);
c.learning.evaluate(lesson.id, 'evaluate');
c.learning.promote(lesson.id, 'promote');
const uncertain = c.submitTask(
  {
    goalId: g.id,
    submissionId: 'uncertain',
    kind: 'research',
    priority: 'blocking',
    objective: 'Reconcile interrupted research',
    acceptance: ['Exact remote identity'],
  },
  'uncertain',
);
c.claimNext('remote-owner');
c.boundary(uncertain.id, {phase: 'poll', remoteJobId: 'remote', remoteHash: 'hash'}, 'remote-owner');
c.control({taskId: uncertain.id, action: 'pause'}, 'uncertain-pause');
c.markUncertain(uncertain.id, 'Contact lost', 'remote-owner');
c.acquireWorker(dispatcher.worker.owner);
dispatcher.worker.adapters.research = new ResearchAdapter(dispatcher.worker, {
  rpc: async r =>
    r.command === 'status'
      ? {id: 'remote', manifest_hash: 'hash', status: 'suspended', quiescent: true, counters: {model: 1}}
      : {},
});
const repo = path.join(root, 'native-repo');
await mkdir(path.join(repo, 'src'), {recursive: true});
await mkdir(path.join(repo, 'checks'));
await writeFile(path.join(repo, 'src/answer.mjs'), 'export const answer=0;\n');
await writeFile(path.join(repo, 'checks/verify.mjs'), 'process.exit(0);\n');
for (const a of [
  ['init', '-q'],
  ['config', 'user.email', 'fixture@example.invalid'],
  ['config', 'user.name', 'Fixture'],
  ['add', '.'],
  ['commit', '-qm', 'base'],
])
  await git(repo, ...a);
const releaseGoal = c.prepareGoal(
  {
    submissionId: 'release-browser',
    objective: 'Preserve stopped native partial',
    acceptance: ['Retain files'],
    mode: 'codex_only',
    environment: 'fixture',
    project: {
      repo,
      baseCommit: await git(repo, 'rev-parse', 'HEAD'),
      readPaths: ['src/', 'checks/'],
      writePaths: ['src/'],
      checks: [{id: 'verify', argv: ['node', 'checks/verify.mjs']}],
    },
  },
  'release-goal',
);
c.activateGoal({goalId: releaseGoal.id, hash: releaseGoal.hash}, 'release-activate');
const releaseTask = c.submitTask(
  {
    goalId: releaseGoal.id,
    submissionId: 'native-partial',
    kind: 'coding',
    objective: 'Save incomplete native edits',
    acceptance: ['Preserve partial'],
  },
  'release-task',
);
await dispatcher.worker.integration.startNative({taskId: releaseTask.id}, 'release-start');
c.control({taskId: releaseTask.id, action: 'stop'}, 'release-stop');
const browser = await chromium.launch({
  headless: true,
  args: ['--disable-gpu'],
  executablePath:
    process.env.FRONTIER_BROWSER ??
    (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : undefined),
});
const output = process.env.HARNESS_SCREENSHOTS ?? path.join(root, 'screenshots');
await mkdir(output, {recursive: true});
try {
  const page = await browser.newPage({viewport: {width: 1280, height: 900}, reducedMotion: 'reduce'}),
    errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  await page.goto(api.url);
  await page.getByLabel('Connection key').fill(token);
  await Promise.all([
    page.waitForURL(api.url + '/observer'),
    page.getByRole('button', {name: 'Connect', exact: true}).click(),
  ]);
  await page.goto(api.url + '/legacy-console');
  await page.getByRole('heading', {name: g.manifest.objective, exact: true}).waitFor();
  // Opening and drafting an assignment must survive the three-second polling cycle.
  await page.getByText('Add an assignment', {exact: true}).click();
  await page.waitForTimeout(3400);
  assert.equal(
    await page.getByLabel('Assignment outcome', {exact: true}).isVisible(),
    true,
    'Auto-refresh closed the open assignment form',
  );
  await page.getByLabel('Assignment outcome', {exact: true}).fill('Keep an owner-entered assignment draft');
  await page.getByLabel('Assignment capability', {exact: true}).selectOption('consult');
  await page.getByLabel('Assignment actor', {exact: true}).selectOption('codex');
  await page
    .getByLabel('Assignment acceptance', {exact: true})
    .fill('Preserve the draft through automatic refresh and submit it once');
  await page.getByRole('heading', {name: g.manifest.objective, exact: true}).click();
  await page.waitForTimeout(3400);
  assert.equal(
    await page.getByLabel('Assignment outcome', {exact: true}).inputValue(),
    'Keep an owner-entered assignment draft',
    'Auto-refresh discarded a blurred draft',
  );
  await page.getByRole('button', {name: 'Queue assignment', exact: true}).click();
  await page.getByRole('heading', {name: 'Keep an owner-entered assignment draft', exact: true}).waitFor();
  const drafted = c.store
    .all('task')
    .filter(t => t.spec.objective === 'Keep an owner-entered assignment draft');
  assert.equal(drafted.length, 1);
  assert.equal(drafted[0].spec.kind, 'consult');
  assert.equal(drafted[0].spec.actor, 'codex');
  const uncertainRow = page.locator(`[data-task-id="${uncertain.id}"]`);
  await uncertainRow.getByRole('button', {name: 'Reconcile research', exact: true}).click();
  await page.waitForFunction(
    id => document.querySelector(`[data-task-id="${id}"]`)?.textContent.includes('paused'),
    uncertain.id,
  );
  assert.equal(c.getTask(uncertain.id).status, 'paused');
  await page.locator('#goal-select').selectOption(releaseGoal.id);
  const releaseRow = page.locator(`[data-task-id="${releaseTask.id}"]`);
  await releaseRow
    .getByLabel('Partial release reason')
    .fill('Editing has stopped; preserve this partial checkout');
  await releaseRow.getByRole('button', {name: 'Preserve partial and release', exact: true}).click();
  await page.waitForFunction(
    id => document.querySelector(`[data-task-id="${id}"] .meta .pill`)?.textContent === 'partial',
    releaseTask.id,
  );
  assert.equal(c.getTask(releaseTask.id).status, 'partial');
  assert.equal(c.getGoal(releaseGoal.id).integrationOwner, null);
  await page.locator('#goal-select').selectOption(g.id);
  await page.getByLabel('Answer supervisor question').fill('Prevent repeated side effects first.');
  await page.getByRole('button', {name: 'Send answer', exact: true}).click();
  await page.waitForFunction(() => !document.body.textContent.includes('Should recovery prioritize'));
  assert.equal(c.getTask(a.id).answers.length, 1);
  assert.equal(c.getTask(a.id).status, 'queued');
  const row = page.locator(`[data-task-id="${b.id}"]`);
  await row.getByRole('button', {name: 'Pause', exact: true}).click();
  await page.waitForFunction(
    id => document.querySelector(`[data-task-id="${id}"]`)?.textContent.includes('paused'),
    b.id,
  );
  assert.equal(c.getTask(b.id).status, 'paused');
  await row.getByRole('button', {name: 'Resume', exact: true}).click();
  await page.waitForFunction(
    id => document.querySelector(`[data-task-id="${id}"]`)?.textContent.includes('queued'),
    b.id,
  );
  assert.equal(c.getTask(b.id).status, 'queued');
  const nativeRow = page.locator(`[data-task-id="${native.id}"]`);
  await nativeRow.getByRole('button', {name: 'Start Codex', exact: true}).click();
  await nativeRow
    .getByLabel('Native result summary')
    .fill('Fixture native result reviewed within its approved scope');
  await nativeRow.getByRole('button', {name: 'Finish native work', exact: true}).click();
  await page.waitForFunction(
    id => document.querySelector(`[data-task-id="${id}"]`)?.textContent.includes('accepted'),
    native.id,
  );
  assert.equal(c.getTask(native.id).status, 'accepted');
  assert.equal(c.getTask(native.id).spent.model, 0);
  const reportRow = page.locator(`[data-task-id="${report.id}"]`);
  await reportRow.getByText('Evidence and checkpoint', {exact: true}).click();
  await reportRow.getByRole('button', {name: 'Read report.md', exact: true}).click();
  await reportRow.getByText('window.harnessPoison = 1', {exact: false}).waitFor();
  assert.equal(await page.evaluate(() => window.harnessPoison), undefined);
  await page.locator('#goal-select').selectOption(learningGoal.id);
  await page.locator('[data-view="learning"]').click();
  const lessonRow = page.locator(`[data-lesson-id="${lesson.id}"]`);
  await lessonRow.getByText('Propose a correction', {exact: true}).click();
  await lessonRow.getByLabel('Correction parameters').fill('{"maxFiles":1,"maxBytes":20000}');
  await lessonRow.getByLabel('Correction rationale').fill('Use a stricter bounded response size');
  await lessonRow.getByRole('button', {name: 'Create correction candidate', exact: true}).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-lesson-id]').length === 2);
  assert.equal(c.getTask(maintenance.id).attempts, 2);
  assert.equal(c.store.get('lesson', lesson.id).status, 'active');
  await lessonRow.getByRole('button', {name: 'Archive', exact: true}).click();
  await page.waitForFunction(
    id => document.querySelector(`[data-lesson-id="${id}"]`)?.textContent.includes('archived'),
    lesson.id,
  );
  assert.equal(c.store.get('lesson', lesson.id).status, 'archived');
  const unread = c.notifications().length;
  await page.locator('[data-view="notifications"]').click();
  await page.getByRole('button', {name: 'Mark read', exact: true}).first().click();
  await page.waitForFunction(
    count => document.querySelectorAll('[data-notice-id]').length === count,
    unread - 1,
  );
  assert.equal(c.notifications().length, unread - 1);
  for (const width of [1280, 390]) {
    await page.setViewportSize({width, height: 900});
    await page.evaluate(() => document.fonts.ready);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      `horizontal overflow at${width}`,
    );
    await page.waitForTimeout(500);
    await page.screenshot({path: path.join(output, `harness-${width}.png`), fullPage: true});
  }
  await page.keyboard.press('Tab');
  assert.ok(await page.evaluate(() => document.activeElement !== document.body));
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      passed: true,
      backendControls: [
        'question_answer',
        'pause',
        'resume',
        'native_start',
        'native_finish',
        'artifact_read',
        'learning_correct',
        'learning_archive',
        'research_reconcile',
        'native_release',
      ],
      viewports: [1280, 390],
      reducedMotion: true,
      screenshots: output,
    }),
  );
} finally {
  await browser.close();
  await api.close();
  c.close();
  await rm(root, {recursive: true, force: true});
}
