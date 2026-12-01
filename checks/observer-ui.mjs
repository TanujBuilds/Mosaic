import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {startApi} from '../src/harness/api.mjs';
const root = await mkdtemp(path.join(os.tmpdir(), 'observer-ui-')),
  c = new Coordinator({root}),
  dispatcher = new Dispatcher({c}),
  token = 'o'.repeat(64),
  viewerToken = 'v'.repeat(64),
  api = await startApi({dispatcher, token, viewerToken});
const output = process.env.OBSERVER_SCREENSHOTS ?? path.join(process.cwd(), '.data', 'observer-browser');
await mkdir(output, {recursive: true});
const g = c.prepareGoal(
  {
    submissionId: 'observer-browser',
    objective: 'Verify the collaboration observer',
    acceptance: ['Actual events and evidence'],
    environment: 'fixture',
  },
  'prepare',
);
c.activateGoal({goalId: g.id, hash: g.hash}, 'activate');
const ds = c.submitTask(
    {
      goalId: g.id,
      submissionId: 'worker',
      kind: 'consult',
      objective: 'DeepSeek evidence checks',
      acceptance: ['Evidence saved'],
    },
    'worker',
  ),
  native = c.submitTask(
    {
      goalId: g.id,
      submissionId: 'native',
      actor: 'codex',
      kind: 'consult',
      objective: 'Native parser work',
      acceptance: ['Candidate saved'],
    },
    'native',
  );
c.claimNext('fixture-worker');
c.emit('model.request.started', g.id, ds.id, {
  actor: 'deepseek',
  provenance: 'captured',
  requestId: 'browser-request',
});
c.store.put('agent', {
  id: 'browser-agent',
  goalId: g.id,
  taskId: native.id,
  actor: 'codex',
  role: 'implementer',
  model: {requested: null, resolved: null},
  lastReport: {status: 'running', summary: 'Reviewing the parser contract', at: Date.now()},
});
c.emit('agent.reported', g.id, native.id, {
  actor: 'codex',
  provenance: 'reported',
  agentId: 'browser-agent',
  summary: 'Reviewing the parser contract',
});
const directory = path.join(root, 'research', ds.id);
await mkdir(directory, {recursive: true});
await writeFile(
  path.join(directory, 'report.md'),
  '# Fixture saved report\n<script>window.observerPoison=1</script>',
);
const imageFile = path.join(directory, 'check.png');
await writeFile(
  imageFile,
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==',
    'base64',
  ),
);
const t = c.store.get('task', ds.id);
t.result = {checksumsVerified: true, directory, checks: [{screenshots: [imageFile]}]};
c.store.put('task', t);
let browser;
try {
  browser = await chromium.launch({
    channel: process.env.FRONTIER_BROWSER_CHANNEL ?? 'chrome',
    headless: true,
  });
  const page = await browser.newPage({viewport: {width: 1280, height: 900}, reducedMotion: 'reduce'}),
    errors = [],
    queries = [];
  page.on('request', r => {
    if (r.url().endsWith('/api/invoke')) {
      try {
        queries.push(r.postDataJSON());
      } catch {}
    }
  });
  page.on('pageerror', e => {
    errors.push(e.message);
    console.error('PAGE ERROR', e.message);
  });
  page.on('console', m => {
    if (m.type() === 'error') console.error(m.text());
  });
  page.setDefaultTimeout(8000);
  await page.goto(api.url + '/login');
  await page.getByLabel('Connection key').fill(viewerToken);
  await Promise.all([
    page.waitForURL(api.url + '/observer'),
    page.getByRole('button', {name: 'Connect', exact: true}).click(),
  ]);
  await page.getByRole('heading', {name: 'Work, in view.'}).waitFor();
  await page
    .locator('#events li')
    .first()
    .waitFor()
    .catch(async e => {
      console.error(await page.locator('body').textContent());
      throw e;
    });
  assert.match(await page.locator('#environment').textContent(), /Fixture/);
  assert.equal(await page.locator('textarea').count(), 0);
  assert.equal(await page.getByRole('button', {name: 'Stop', exact: true}).count(), 0);
  assert.equal(await page.locator('#codex .entry').count(), 1);
  assert.equal(await page.locator('#deepseek .entry').count(), 1);
  const task = page.locator('#deepseek .entry > details');
  await task.locator(':scope > summary').click();
  await task.getByRole('button', {name: 'View saved evidence', exact: true}).click();
  await task.getByText('Raw saved evidence', {exact: true}).first().click();
  await task.locator('pre').first().waitFor({state: 'visible'});
  await task.getByRole('button', {name: 'Find saved reports and images'}).click();
  await task.getByText(/report.md ·/).waitFor();
  await task.getByRole('button', {name: 'View saved evidence', exact: true}).nth(1).click();
  await task.getByText('Raw saved evidence', {exact: true}).nth(1).click();
  await task.locator('pre').nth(1).waitFor({state: 'visible'});
  assert.match(await task.locator('pre').nth(1).textContent(), /window.observerPoison/);
  await task.getByRole('img', {name: 'Saved screenshot: check.png'}).waitFor();
  assert.equal(await task.locator('img').evaluate(x => x.complete && x.naturalWidth > 0), true);
  assert.equal(await page.evaluate(() => window.observerPoison), undefined);
  await page.getByRole('button', {name: 'Codex', exact: true}).click();
  await page.locator('#events li:not([hidden])').first().waitFor();
  assert.ok((await page.locator('#events li:not([hidden])').count()) > 0);
  assert.equal(await page.locator('#events li[data-actor="deepseek"]:not([hidden])').count(), 0);
  assert.ok(queries.some(q => q.name === 'observer_timeline' && q.input.actor === 'codex'));
  await page.getByRole('button', {name: 'Everyone', exact: true}).click();
  await page.locator('#events li').first().waitFor();
  const rawSummary = task.getByText('Raw saved evidence', {exact: true}).first();
  await rawSummary.focus();
  await page.getByRole('button', {name: 'Refresh', exact: true}).evaluate(b => b.click());
  await page.waitForTimeout(500);
  assert.equal(
    await page.evaluate(() => document.activeElement.textContent),
    'Raw saved evidence',
    'raw evidence focus was lost',
  );
  await page.route('**/api/invoke', async route => {
    if (route.request().postDataJSON()?.name === 'observer_evidence')
      return route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({error: 'Saved artifact checksum changed'}),
      });
    return route.continue();
  });
  await task.getByRole('button', {name: 'View saved evidence', exact: true}).first().click();
  await task.getByRole('alert').filter({hasText: 'Saved artifact checksum changed'}).waitFor();
  await page.unroute('**/api/invoke');
  const event = page.locator('#events li').last();
  await event.locator('summary').first().click();
  await event.locator('summary').first().focus();
  const focused = await event.locator('summary').first().getAttribute('data-focus-key');
  c.emit('coding.checks.passed', g.id, ds.id, {
    actor: 'deepseek',
    provenance: 'captured',
    summary: 'New protected check evidence',
  });
  await page.getByText('New protected check evidence', {exact: true}).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.dataset.focusKey), focused);
  assert.equal(await task.getAttribute('open'), '');
  assert.match(await task.locator('pre').nth(1).textContent(), /window.observerPoison/);
  for (let i = 0; i < 110; i++)
    c.emit('coding.files.read', g.id, ds.id, {
      actor: 'deepseek',
      provenance: 'captured',
      summary: 'History page ' + i,
    });
  await page.getByRole('button', {name: 'Refresh', exact: true}).click();
  for (let i = 0; i < 4; i++) {
    if (await page.locator('#more').isVisible()) await page.locator('#more').click();
    await page.waitForTimeout(150);
  }
  await page.getByText('History page 109', {exact: true}).waitFor();
  const seqs = await page.locator('#events li').evaluateAll(items => items.map(x => Number(x.dataset.seq)));
  assert.equal(new Set(seqs).size, seqs.length);
  assert.deepEqual(
    seqs,
    [...seqs].sort((a, b) => a - b),
  );
  await page.evaluate(() => scrollTo(0, 650));
  const scrollBefore = await page.evaluate(() => scrollY);
  await page.getByRole('button', {name: 'Refresh', exact: true}).evaluate(b => b.click());
  await page.waitForTimeout(500);
  assert.ok(
    Math.abs((await page.evaluate(() => scrollY)) - scrollBefore) < 3,
    'refresh moved timeline scroll',
  );
  const registered = c.store.get('agent', 'browser-agent');
  registered.lastReport.at = Date.now() - 600000;
  c.store.put('agent', registered);
  await page.getByRole('button', {name: 'Refresh', exact: true}).click();
  await page.locator('#codex>.entry>.stale').waitFor();
  assert.match(await page.locator('#codex .pane-head').textContent(), /0 agents reported working/);
  const completed = c.store.get('task', native.id);
  completed.status = 'accepted';
  completed.result = {summary: 'Added a parser', changes: [{path: 'src/parser.mjs'}]};
  completed.integration = {
    commit: 'a'.repeat(40),
    checks: [{id: 'parser', passed: true}],
    review: 'codex_operator',
  };
  c.store.put('task', completed);
  await page.getByRole('button', {name: 'Refresh', exact: true}).click();
  await page.locator('#codex').getByText('1 saved outcomes', {exact: true}).click();
  await page.locator('#codex summary').filter({hasText: 'Native parser work'}).click();
  await page.getByText('Accepted and integrated · aaaaaaaa', {exact: true}).waitFor();
  assert.equal(await page.locator('#codex .entry .stale').count(), 0);
  assert.match(await page.locator('#codex .outcome').textContent(), /1 of 1 protected checks passed/);
  assert.match(await page.locator('#codex .outcome').textContent(), /Codex review accepted/);
  const older = c.prepareGoal(
    {
      submissionId: 'older',
      objective: 'Older archived goal',
      acceptance: ['Saved outcome'],
      environment: 'fixture',
    },
    'older',
  );
  c.activateGoal({goalId: older.id, hash: older.hash}, 'older-active');
  const old = c.submitTask(
    {
      goalId: older.id,
      submissionId: 'old',
      actor: 'codex',
      kind: 'consult',
      objective: 'Older retained native result',
      acceptance: ['Saved'],
    },
    'old-task',
  );
  c.store.put('task', {...old, status: 'accepted'});
  for (let i = 0; i < 501; i++) c.store.put('task', {...ds, id: 'history-ui-' + i, status: 'accepted'});
  await page.getByRole('button', {name: 'Refresh', exact: true}).click();
  await page.locator('#goal option[value="' + older.id + '"]').waitFor({state: 'attached'});
  await page.locator('#goal').selectOption(older.id);
  await page.locator('#codex').getByText('1 saved outcomes', {exact: true}).click();
  await page.getByText('Older retained native result', {exact: true}).waitFor();
  assert.ok(queries.some(q => q.name === 'observer_timeline' && q.input.goalId === older.id));
  assert.equal(await page.locator('#deepseek .entry').count(), 0);
  await page.locator('#goal').selectOption(g.id);
  await page.getByText('DeepSeek evidence checks', {exact: true}).first().waitFor();
  const csrf = await page.evaluate(async () =>
    fetch('/api/session')
      .then(r => r.json())
      .then(x => x.csrf),
  );
  const mutation = await page.evaluate(
    async csrf =>
      fetch('/api/invoke', {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-csrf-token': csrf},
        body: JSON.stringify({name: 'service_stop', input: {idempotencyKey: 'browser-forbidden'}}),
      }).then(r => r.status),
    csrf,
  );
  assert.equal(mutation, 403);
  await page.locator('#goal').selectOption(g.id);
  await page.reload();
  await page.locator('#events li').first().waitFor();
  assert.equal(await page.locator('#goal').inputValue(), g.id);
  await page.route('**/api/invoke', route => route.abort());
  await page.getByRole('button', {name: 'Refresh', exact: true}).click();
  await page.getByText(/Disconnected ·/).waitFor();
  await page.unroute('**/api/invoke');
  await page.getByRole('button', {name: 'Refresh', exact: true}).click();
  await page.getByText(/Connected ·/).waitFor();
  for (const width of [1280, 390]) {
    await page.setViewportSize({width, height: 900});
    await page.evaluate(() => document.fonts.ready);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      'overflow at ' + width,
    );
    await page.screenshot({path: path.join(output, 'observer-' + width + '.png'), fullPage: true});
  }
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement !== document.body), true);
  assert.equal(await page.evaluate(() => matchMedia('(prefers-reduced-motion:reduce)').matches), true);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      passed: true,
      fixture: true,
      actualBackendEvents: true,
      viewerMutationDenied: true,
      evidenceInjectionInert: true,
      reconnect: true,
      focusAndExpandedEvidencePreserved: true,
      viewports: [1280, 390],
      output,
    }),
  );
} finally {
  await browser?.close();
  await api.close();
  c.close();
  await rm(root, {recursive: true, force: true});
}
