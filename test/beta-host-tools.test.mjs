import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {hostHiddenTools, hostTools} from '../src/beta/host-tools.mjs';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';

async function dispatcher(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mosaic-host-tools-'));
  const c = new Coordinator({root, beta: true});
  t.after(async () => {
    c.close();
    await rm(root, {recursive: true, force: true});
  });
  return new Dispatcher({c, config: {beta: true}});
}

// Tools coding apps called in saved signed-in chats, plus every tool a recovery
// hint, review message or the assignment skill tells the host to call.
const required = [
  'registry_list',
  'tools_list',
  'assignment_prepare',
  'goal_prepare',
  'goal_revision_prepare',
  'goal_revision_activate',
  'goal_activate',
  'goal_get',
  'goal_finalize',
  'overnight_preflight',
  'task_submit',
  'task_get',
  'task_evidence',
  'task_review',
  'task_integrate',
  'task_integration_repair',
  'task_takeover',
  'task_rebind',
  'native_start',
  'native_finish',
  'native_release',
  'operation_get',
  'review_inbox',
  'review_reserve',
  'review_file',
  'review_submit',
  'owner_inbox',
  'owner_goal_view',
  'owner_action_context',
  'project_results',
  'project_pending',
  'work_control',
  'queue_get',
  'questions_list',
  'question_answer',
  'observer_snapshot',
  'observer_current_activity',
  'observer_timeline',
  'notifications_list',
  'events_wait',
  'outcomes_report',
  'artifacts_list',
  'workers',
  'history',
  'status',
  'result',
  'delegate',
];

test('host tool list hides only existing non-host tools and keeps every host workflow tool', async t => {
  const all = (await dispatcher(t)).tools();
  const names = new Set(all.map(tool => tool.name));
  for (const name of hostHiddenTools)
    assert.ok(names.has(name), `${name} must still exist in the coordinator`);
  const visible = new Set(hostTools(all).map(tool => tool.name));
  for (const name of required) assert.ok(visible.has(name), `${name} must stay visible to coding apps`);
  for (const name of hostHiddenTools)
    assert.ok(!visible.has(name), `${name} must be hidden from coding apps`);
  assert.equal(visible.size, all.length - hostHiddenTools.size);
});

test('host tool list stays compact', async t => {
  const visible = hostTools((await dispatcher(t)).tools());
  const bytes = JSON.stringify(visible).length;
  // Every host turn pays for this list. Raise the ceiling only deliberately.
  assert.ok(bytes < 34000, `host tool list grew to ${bytes} bytes`); // N9: five plain tools added; owner approved ceiling
  for (const tool of visible)
    assert.ok(JSON.stringify(tool).length < 2600, `${tool.name} definition is too large`);
});

test('compact goal schemas leave full validation in the coordinator', async t => {
  const d = await dispatcher(t);
  const listed = hostTools(d.tools()).find(tool => tool.name === 'goal_prepare');
  assert.equal(listed.inputSchema.properties.manifest.type, 'object');
  assert.equal(listed.inputSchema.properties.manifest.properties, undefined);
  const full = d.tools().find(tool => tool.name === 'goal_prepare');
  assert.ok(full.inputSchema.properties.manifest.properties.limits, 'coordinator keeps the complete schema');
  await assert.rejects(
    d.invoke('goal_prepare', {manifest: {unexpected: true}, idempotencyKey: 'k'}),
    /unknown field unexpected/,
  );
});
