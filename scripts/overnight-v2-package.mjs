// @ts-check
// Trusted, local-only preparation. This script never activates a goal or calls a model.
import path from 'node:path';
import {mkdir, writeFile} from 'node:fs/promises';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {OvernightPreflight} from '../src/harness/overnight-preflight.mjs';
import {git} from '../src/project/process.mjs';
import {isEntry} from '../src/harness/entry.mjs';
/** @param {{repo: string, root: string, submissionId?: string}} options */
export async function preparePilot({repo, root, submissionId = 'overnight-v2-real-pilot'}) {
  if (
    !path.isAbsolute(repo) ||
    !path.isAbsolute(root) ||
    repo === root ||
    root.startsWith(repo + path.sep) ||
    repo.startsWith(root + path.sep)
  )
    throw Error('Separate absolute disposable repository/state paths required');
  await mkdir(path.dirname(repo), {recursive: true});
  await mkdir(repo, {mode: 0o700});
  for (const dir of ['src', 'checks', 'docs']) await mkdir(path.join(repo, dir));
  const files = {
    '.gitignore': 'node_modules/\n.overnight-output/\ndist/\n',
    'TASK.md':
      '# Independent Overnight v2 acceptance pilot\nImplement an offline expense-summary CLI. Input is newline-separated JSON objects {label:string,cents:integer}; reject malformed JSON, non-integer/unsafe cents, blank labels and extra fields. Core exports parseLine from src/parse.mjs, totalCents from src/total.mjs, formatCents from src/format.mjs. CLI src/cli.mjs reads stdin, writes exactly {count,totalCents,total} as one JSON line on success, prints a concise error to stderr and exits nonzero on invalid input. No network or non-stdin file access. Negative cents allowed, totals must stay safe integers, decimal display uses signed dollars with exactly two fraction digits. Preserve all protected checks and dependencies. Stage 1 implements the three core files plus docs/IMPLEMENTATION.md (multi-batch); stage 2 implements CLI and README.md with literal launch instructions; exactly one final third stage verifies all project checks and deliverables. DeepSeek owns routine plan. Reviewer requests a real focused revision only if warranted; if every real review accepts immediately, report revision criterion unproven rather than manufacturing a defect.\n',
    'src/parse.mjs': 'export function parseLine(){throw Error("Not implemented");}\n',
    'src/total.mjs': 'export function totalCents(){throw Error("Not implemented");}\n',
    'src/format.mjs': 'export function formatCents(){throw Error("Not implemented");}\n',
    'src/cli.mjs': '// Starter placeholder.\n',
    'checks/starter.mjs': `import {spawnSync} from 'node:child_process';import assert from 'node:assert/strict';for(const file of ['src/parse.mjs','src/total.mjs','src/format.mjs','src/cli.mjs','checks/starter.mjs','checks/core.mjs','checks/cli.mjs','checks/launch.mjs','checks/final.mjs']){const r=spawnSync(process.execPath,['--check',file]);assert.equal(r.status,0,r.stderr?.toString());}\n`,
    'checks/core.mjs': `import assert from 'node:assert/strict';import {parseLine} from '../src/parse.mjs';import {totalCents} from '../src/total.mjs';import {formatCents} from '../src/format.mjs';assert.deepEqual(parseLine('{"label":"Coffee","cents":125}'),{label:'Coffee',cents:125});for(const raw of ['x','{"label":" ","cents":1}','{"label":"x","cents":1.1}','{"label":"x","cents":1,"extra":true}','{"label":"x","cents":9007199254740992}'])assert.throws(()=>parseLine(raw));assert.equal(totalCents([{label:'x',cents:125},{label:'y',cents:-25}]),100);assert.equal(totalCents([]),0);assert.throws(()=>totalCents([{label:'x',cents:Number.MAX_SAFE_INTEGER},{label:'y',cents:1}]));assert.equal(formatCents(125),'1.25');assert.equal(formatCents(-1),'-0.01');assert.equal(formatCents(0),'0.00');assert.equal(formatCents(Number.MAX_SAFE_INTEGER),'90071992547409.91');\n`,
    'checks/cli.mjs': `import assert from 'node:assert/strict';import {spawnSync} from 'node:child_process';const run=input=>spawnSync(process.execPath,['src/cli.mjs'],{input,encoding:'utf8'});let r=run('{"label":"Coffee","cents":125}\\n{"label":"Refund","cents":-25}\\n');assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),{count:2,totalCents:100,total:'1.00'});assert.equal(r.stdout.split('\\n').length,2);r=run('bad input\\n');assert.notEqual(r.status,0);assert.ok(r.stderr.trim());for(const input of ['   ','{\"label\":\"x\",\"cents\":1}\\n\\n{\"label\":\"y\",\"cents\":2}\\n']){r=run(input);assert.notEqual(r.status,0);assert.ok(r.stderr.trim());}r=run('');assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),{count:0,totalCents:0,total:'0.00'});\n`,
    'checks/final.mjs': `import assert from 'node:assert/strict';import fs from 'node:fs';for(const file of ['docs/IMPLEMENTATION.md','README.md'])assert.ok(fs.readFileSync(file,'utf8').trim().length>30,file);assert.match(fs.readFileSync('README.md','utf8'),/node src\\/cli\\.mjs/);\n`,
    'checks/launch.mjs': `import assert from 'node:assert/strict';import {spawnSync} from 'node:child_process';const input=JSON.stringify({label:'Coffee',cents:125})+'\\n';const result=spawnSync(process.execPath,['src/cli.mjs'],{input,encoding:'utf8'});assert.equal(result.status,0,result.stderr);assert.deepEqual(JSON.parse(result.stdout),{count:1,totalCents:125,total:'1.25'});assert.equal(result.stdout.split('\\n').length,2);process.stdout.write(result.stdout);\n`,
  };
  for (const [file, content] of Object.entries(files))
    await writeFile(path.join(repo, file), content, {mode: 0o600});
  await git(repo, 'init');
  await git(repo, 'add', '.');
  await git(
    repo,
    '-c',
    'user.name=Mosaic Pilot',
    '-c',
    'user.email=pilot@example.invalid',
    'commit',
    '-m',
    'Protected disposable Overnight v2 acceptance fixture',
  );
  const baseCommit = await git(repo, 'rev-parse', 'HEAD'),
    c = new Coordinator(/** @type {any} */ ({root}));
  try {
    const manifest = {
      submissionId,
      objective:
        'Build the protected offline expense-summary CLI described in TASK.md. Exactly three sequential coding stages: core modules and implementation plan (more than two files, use multiple batches); CLI plus launch documentation; final full-suite verification. DeepSeek plans and codes; automatic Codex only reviews passing candidates and requests any real warranted revision. No native code rescue or outside writes. Fixture preparation grants no activation or spending authority.',
      acceptance: [
        'All protected starter/core/CLI/final checks pass with three reviewed/integrated stages',
        'First stage demonstrates multiple applied batches before its functional gate',
        'Actual DeepSeek and actual Codex review including a warranted revision; no fabricated revision if none found',
        'Independent service continues while originating chat inactive; saved completion receipt/report and local alert delivery evidence',
        'Launch: printf \'{"label":"Coffee","cents":125}\\n\' | node src/cli.mjs',
      ],
      mode: 'overnight_review',
      modeVersion: 2,
      environment: 'live',
      project: {
        repo,
        baseCommit,
        readPaths: ['src/', 'checks/', 'docs/', 'TASK.md', '.gitignore', 'README.md'],
        writePaths: ['src/', 'docs/', 'README.md'],
        checks: ['starter', 'core', 'cli', 'launch', 'final'].map(id => ({
          id,
          argv: [process.execPath, `checks/${id}.mjs`],
          timeoutMs: 60000,
        })),
      },
      overnightPolicy: {
        preflightCheckIds: ['starter'],
        finalOnlyCheckIds: ['launch', 'final'],
        launchCheckIds: ['launch'],
        maxBatches: 20,
        maxExchanges: 40,
        maxCorrections: 2,
        reconnectMs: 1800000,
      },
      limits: {
        hours: 2,
        maxTasks: 3,
        taskLimits: {coding: {seconds: 7200, attempts: 5, modelCalls: 20, reviews: 2, questions: 3}},
      },
    };
    const goal = c.prepareGoal(manifest, 'overnight-v2-real-pilot-prepare');
    const preflight = await new OvernightPreflight(/** @type {any} */ ({c})).run(
      {goalId: goal.id, hash: goal.hash},
      'overnight-v2-real-pilot-preflight',
    );
    const record = {
      goalId: goal.id,
      hash: goal.hash,
      status: c.getGoal(goal.id).status,
      mode: goal.manifest.mode,
      limits: goal.manifest.limits,
      plannerLimit: 3,
      repo,
      baseCommit,
      root,
      preflight,
      activated: false,
      releaseGate: 'PENDING_OWNER_AUTHORIZATION_AND_REAL_INDEPENDENT_PILOT',
    };
    await writeFile(path.join(root, 'pilot-preparation.json'), JSON.stringify(record, null, 2) + '\n', {
      mode: 0o600,
    });
    return record;
  } finally {
    c.close();
  }
}
if (isEntry(import.meta.url)) {
  const [action, repo, root, submissionId] = process.argv.slice(2);
  if (action !== 'prepare-pilot')
    throw Error('Usage: prepare-pilot ABS_DISPOSPOSABLE_REPO ABS_ISOLATED_STATE [SUBMISSION_ID]');
  preparePilot({repo, root, submissionId})
    .then(r =>
      console.log(
        JSON.stringify({
          goalId: r.goalId,
          hash: r.hash,
          status: r.status,
          preflightPassed: r.preflight.passed,
          root: r.root,
        }),
      ),
    )
    .catch(e => {
      console.error(e.message);
      process.exitCode = 1;
    });
}
