import assert from 'node:assert/strict';
import test from 'node:test';
import {confirmLanding, forgetPendingLandings, landingSummary} from '../src/beta/landing-approval.mjs';

const binding = 'a'.repeat(64);
const input = {taskId: 't1', expectedIntegrationBinding: binding, feedback: 'ok', idempotencyKey: 'k1'};
const context = {
  objective: 'Fix the login bug',
  taskObjective: 'Fix the failing login test',
  candidate: {
    binding,
    changedFiles: ['src/login.mjs', 'test/login.test.mjs'],
    checks: [{id: 'c', passed: true}],
  },
};

function coordinator({status = 'ready_to_integrate', ctx = context} = {}) {
  const calls = [];
  const state = {status};
  const invoke = async (name, args) => {
    calls.push(name);
    if (name === 'task_get') return {id: 't1', goalId: 'g1', status: state.status};
    if (name === 'owner_action_context') return ctx;
    if (name === 'task_integrate') return {id: 'op1', status: 'running', input: args};
    throw Error('unexpected ' + name);
  };
  return {invoke, calls, state};
}
const never = () => new Promise(() => {});
const answerSoon = answer => () => new Promise(resolve => setTimeout(() => resolve(answer), 5));
const noApp = {capabilities: {}};
const opts = (invoke, extra) => ({invoke, notify: async () => {}, waitMs: 200, pollMs: 10, ...extra});

test.afterEach(forgetPendingLandings);

test('the summary names the change, its files and checks', () => {
  const text = landingSummary(context);
  assert.match(text, /Fix the failing login test/);
  assert.match(text, /2 files: src\/login.mjs, test\/login.test.mjs/);
  assert.match(text, /1 of 1 passed/);
});

test('a coding app call alone does not land: the Mac pop-up approves it', async () => {
  const c = coordinator();
  const result = await confirmLanding(input, noApp, opts(c.invoke, {dialog: answerSoon('approve')}));
  assert.equal(result.id, 'op1');
  assert.match(result.input.feedback, /approved landing in Mosaic’s own prompt/);
  assert.equal(c.calls.filter(n => n === 'task_integrate').length, 1);
});

test('"Not now" in the pop-up leaves the project unchanged', async () => {
  const c = coordinator();
  const result = await confirmLanding(input, noApp, opts(c.invoke, {dialog: answerSoon('reject')}));
  assert.equal(result.status, 'not_approved');
  assert.ok(!c.calls.includes('task_integrate'));
});

test('the coding app form can approve or decline, and the model cannot fake it', async () => {
  for (const [action, content, expected] of [
    ['accept', {land: true}, 'op1'],
    ['accept', {land: false}, 'not_approved'],
    ['decline', undefined, 'not_approved'],
  ]) {
    forgetPendingLandings();
    const c = coordinator();
    const request = {
      capabilities: {elicitation: {form: {}}},
      sendRequest: async message => {
        assert.equal(message.method, 'elicitation/create');
        return {action, content};
      },
    };
    const result = await confirmLanding(input, request, opts(c.invoke, {dialog: never}));
    assert.equal(result.id ?? result.status, expected);
  }
});

test('approving in Terminal with mosaic act is noticed', async () => {
  const c = coordinator();
  setTimeout(() => (c.state.status = 'integrated'), 20);
  const result = await confirmLanding(input, noApp, opts(c.invoke, {dialog: never}));
  assert.equal(result.status, 'landed_from_terminal');
  assert.ok(!c.calls.includes('task_integrate'));
});

test('with no answer yet the call returns, and a later pop-up answer still lands', async () => {
  const c = coordinator();
  let approve;
  const dialog = () => new Promise(resolve => (approve = resolve));
  const result = await confirmLanding(input, noApp, opts(c.invoke, {dialog, waitMs: 30}));
  assert.equal(result.status, 'awaiting_owner');
  assert.ok(!c.calls.includes('task_integrate'));
  // A repeated call waits on the same question instead of asking again.
  const again = confirmLanding(input, noApp, opts(c.invoke, {dialog: never, waitMs: 1000}));
  await new Promise(resolve => setTimeout(resolve, 20)); // let the repeat call join the open question
  approve('approve');
  assert.equal((await again).id, 'op1');
  assert.equal(c.calls.filter(n => n === 'task_integrate').length, 1);
});

test('a stale or missing candidate goes straight to the coordinator, which refuses it', async () => {
  const c = coordinator({ctx: {...context, candidate: {...context.candidate, binding: 'b'.repeat(64)}}});
  await confirmLanding(input, noApp, opts(c.invoke, {dialog: never}));
  assert.deepEqual(c.calls, ['task_get', 'owner_action_context', 'task_integrate']);
});

test('isolated installs without an app form land as before', async () => {
  const c = coordinator();
  const result = await confirmLanding(input, noApp, opts(c.invoke, {desktop: false, dialog: never}));
  assert.equal(result.id, 'op1');
});
