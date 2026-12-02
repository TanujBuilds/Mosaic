// Mosaic asks the person itself before a reviewed change lands. A coding app
// calling task_integrate is not enough: the bridge asks in every place it can
// reach (the coding app's own approval form, a Mac pop-up, and `mosaic act` in
// Terminal) and the first answer wins. The model never answers these: the form
// and the pop-up are drawn by the app and macOS, not by chat text.
import {spawn} from 'node:child_process';
import {ElicitResultSchema, ErrorCode} from '@modelcontextprotocol/sdk/types.js';

const DIALOG_SECONDS = 1800;
const pending = new Map(); // integration binding -> shared decision

// Another review uses the last review the approved plan allows. If it finds a
// problem, this change cannot land as it is.
const anotherReviewNote =
  'Another review sends it for one more look before anything lands. If that review finds a problem, this change will not land as it is.';
const short = (text, max) => (text.length > max ? text.slice(0, max - 1) + '…' : text);
export function landingSummary(context) {
  const files = context.candidate.changedFiles ?? [],
    checks = context.candidate.checks ?? [],
    passed = checks.filter(check => check.passed).length;
  return [
    'Land this reviewed change in your project?',
    '',
    short(context.taskObjective ?? context.objective ?? 'Reviewed change', 300),
    '',
    `${files.length} file${files.length === 1 ? '' : 's'}: ` +
      short(files.slice(0, 5).join(', ') + (files.length > 5 ? ', …' : ''), 300),
    checks.length ? `Checks: ${passed} of ${checks.length} passed.` : 'Checks: none recorded.',
  ].join('\n');
}

function run(argv, signal) {
  return new Promise(resolve => {
    let out = '';
    const child = spawn(argv[0], argv.slice(1), {stdio: ['ignore', 'pipe', 'ignore']});
    const stop = () => child.kill();
    signal?.addEventListener('abort', stop, {once: true});
    child.stdout.on('data', chunk => (out += chunk));
    child.on('error', () => resolve({code: -1, out}));
    child.on('close', code => {
      signal?.removeEventListener('abort', stop);
      resolve({code, out: out.trim(), aborted: signal?.aborted});
    });
  });
}

// A Mac dialog with Land / Not now, plus Another review when the approved plan
// has one left. Resolves 'approve', 'reject', 'another_review' or null.
export async function macDialog(text, signal, {anotherReview = false} = {}) {
  const buttons = anotherReview ? '{"Not now", "Another review", "Land"}' : '{"Not now", "Land"}';
  const script = [
    'on run argv',
    `display dialog (item 1 of argv) with title "Mosaic" buttons ${buttons} default button "Land" cancel button "Not now" giving up after ((item 2 of argv) as integer) with icon note`,
    'if gave up of result then return "timeout"',
    'return button returned of result',
    'end run',
  ].join('\n');
  const result = await run(['/usr/bin/osascript', '-e', script, text, String(DIALOG_SECONDS)], signal);
  if (result.aborted) return null;
  if (result.code === 0 && result.out === 'Land') return 'approve';
  if (anotherReview && result.code === 0 && result.out === 'Another review') return 'another_review';
  if (result.code === 1) return 'reject'; // "Not now" is the cancel button
  return null;
}

export async function macNotification(text) {
  const script = 'on run argv\ndisplay notification (item 1 of argv) with title "Mosaic"\nend run';
  await run(['/usr/bin/osascript', '-e', script, text]);
}

// The coding app's own approval form. Resolves 'approve', 'reject',
// 'another_review' or null.
async function appForm(request, text, signal, {anotherReview = false} = {}) {
  const capability = request.capabilities?.elicitation;
  if (!capability || (!capability.form && capability.url) || !request.sendRequest) return null;
  try {
    const answer = await request.sendRequest(
      {
        method: 'elicitation/create',
        params: {
          message: text,
          requestedSchema: {
            type: 'object',
            properties: {
              land: {
                type: 'boolean',
                title: 'Land this change',
                description: 'Yes lands the reviewed change as one commit. No leaves your project as it is.',
              },
              ...(anotherReview
                ? {
                    anotherReview: {
                      type: 'boolean',
                      title: 'Get another review first',
                      description: anotherReviewNote,
                    },
                  }
                : {}),
            },
            required: ['land'],
          },
        },
      },
      ElicitResultSchema,
      {signal},
    );
    if (answer.action === 'accept') {
      if (anotherReview && answer.content?.anotherReview === true) return 'another_review';
      return answer.content?.land === true ? 'approve' : 'reject';
    }
    if (answer.action === 'decline') return 'reject';
    return null; // dismissed: keep waiting for another answer
  } catch (error) {
    if (signal.aborted || error.code === ErrorCode.MethodNotFound) return null;
    return null;
  }
}

// `mosaic act` in Terminal lands through the coordinator directly; notice it.
async function landedElsewhere(invoke, taskId, signal, pollMs) {
  while (!signal.aborted) {
    await new Promise(resolve => setTimeout(resolve, pollMs).unref());
    if (signal.aborted) return null;
    const task = await invoke('task_get', {taskId}).catch(() => null);
    if (task && task.status !== 'ready_to_integrate' && task.controlReturnStatus !== 'ready_to_integrate')
      return 'landed_elsewhere';
  }
  return null;
}

function firstAnswer(attempts) {
  return new Promise(resolve => {
    let open = attempts.length;
    if (!open) resolve(null);
    for (const attempt of attempts)
      attempt.then(answer => {
        if (answer) resolve(answer);
        else if (!--open) resolve(null);
      });
  });
}

const outcomes = {
  another_review_refused: {
    status: 'not_approved',
    next: 'The user asked for another review, but Mosaic could not start one, so nothing was changed. Tell the user the reason in the error field. They can land the change later with mosaic act.',
  },
  reject: {
    status: 'not_approved',
    next: 'The user chose not to land this change. Nothing was changed in their project. Ask what they want instead.',
  },
  landed_elsewhere: {
    status: 'landed_from_terminal',
    next: 'The user approved this change in Terminal with mosaic act. Call owner_action_context with goalId and taskId and report delivery.branch and delivery.commit.',
  },
  expired: {
    status: 'not_approved',
    next: 'Nobody answered Mosaic’s request to land this change, so nothing was changed. The user can land it later with mosaic act.',
  },
  waiting: {
    status: 'awaiting_owner',
    next: 'Mosaic asked the user to approve landing in a Mac pop-up and in Terminal (mosaic act). Tell the user it is waiting for them. Do not call task_integrate again; check later with owner_action_context.',
  },
};

// Wrap one task_integrate call from a coding app.
export async function confirmLanding(
  input,
  request,
  {invoke, desktop = true, dialog = macDialog, notify = macNotification, waitMs = 45000, pollMs = 2000},
) {
  const task = await invoke('task_get', {taskId: input.taskId}).catch(() => null);
  const context =
    task?.goalId &&
    (await invoke('owner_action_context', {goalId: task.goalId, taskId: input.taskId}).catch(() => null));
  // No live candidate, or a different one: the coordinator reports the reason.
  if (!context?.candidate || context.candidate.binding !== input.expectedIntegrationBinding)
    return invoke('task_integrate', input);

  // Isolated (--home) installs show no pop-ups. With no app form there either,
  // nothing can ask, so they land as before.
  if (!desktop && !request.capabilities?.elicitation) return invoke('task_integrate', input);
  let shared = pending.get(input.expectedIntegrationBinding);
  if (!shared) {
    const anotherReview = context.candidate.anotherReviewAvailable === true,
      text = landingSummary(context) + (anotherReview ? '\n\n' + anotherReviewNote : ''),
      stopDesktop = new AbortController(),
      stopForm = new AbortController();
    const channels = [];
    // Stop asking once the pop-up gives up; the change stays ready for mosaic act.
    const expiry = setTimeout(() => stopDesktop.abort(), DIALOG_SECONDS * 1000);
    expiry.unref();
    if (desktop) {
      notify(
        'A reviewed change is ready to land. Answer the Mosaic pop-up, your coding app, or run mosaic act.',
      ).catch(() => {});
      channels.push(
        dialog(text, stopDesktop.signal, {anotherReview}),
        landedElsewhere(invoke, input.taskId, stopDesktop.signal, pollMs),
      );
    }
    channels.push(
      appForm(request, text, AbortSignal.any([stopForm.signal, request.signal ?? stopForm.signal]), {
        anotherReview,
      }),
    );
    const decision = firstAnswer(channels).then(async answer => {
      stopDesktop.abort();
      stopForm.abort();
      pending.delete(input.expectedIntegrationBinding);
      clearTimeout(expiry);
      if (answer === 'another_review')
        return invoke('task_review_again', {
          taskId: input.taskId,
          expectedIntegrationBinding: input.expectedIntegrationBinding,
          idempotencyKey: 'review-again-' + input.expectedIntegrationBinding.slice(0, 32),
        }).then(
          task => ({
            status: 'another_review',
            taskStatus: task?.status ?? null,
            next: 'The user asked for another review before landing. Nothing landed. Continue with the review this task now awaits (review_inbox), then ask to land again when it passes.',
          }),
          error => ({
            ...outcomes.another_review_refused,
            error: String(error?.message ?? error).slice(0, 300),
          }),
        );
      if (answer !== 'approve') return outcomes[answer ?? 'expired'];
      return invoke('task_integrate', {
        ...input,
        feedback: 'The user approved landing in Mosaic’s own prompt. ' + (input.feedback ?? ''),
      });
    });
    shared = {decision, stopForm, stopDesktop};
    pending.set(input.expectedIntegrationBinding, shared);
  }
  let timer;
  const waited = await Promise.race([
    shared.decision,
    new Promise(resolve => (timer = setTimeout(() => resolve(outcomes.waiting), waitMs))),
  ]);
  clearTimeout(timer);
  // The in-chat form belongs to this tool call; the pop-up and Terminal stay open.
  if (waited === outcomes.waiting) shared.stopForm.abort();
  return waited;
}

export function forgetPendingLandings() {
  for (const shared of pending.values()) {
    shared.stopForm.abort();
    shared.stopDesktop.abort();
  }
  pending.clear();
}
