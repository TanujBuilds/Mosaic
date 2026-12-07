// @ts-check
import path from 'node:path';
import {elicitResult, ErrorCode} from '../harness/mcp-protocol.mjs';
import {keys} from '../harness/contracts.mjs';
import {getHost} from './hosts/index.mjs';

const modes = ['collaborative', 'codex_only', 'deepseek_only', 'overnight_review'];
const chosenBaseGuidance =
  'If the owner chooses a specific commit, including the last commit to leave local edits alone, resolve that choice to its full SHA and keep it. Use a clean linked Git worktree at that commit when needed. Pass the chosen SHA as manifest.project.baseCommit to assignment_prepare even when that worktree already points to it.';
const originGuidance =
  'For Codex-only work on a separate linked worktree, also pass the original project root as manifest.project.originRepo so the owner can find this work from their original chat. Show both checkouts in the draft.';
export const pickerTool = {
  name: 'choose_workflow',
  description:
    'Start here when someone asks to begin a new Mosaic task in their project chat. For existing pending work without an ID, use project_pending. Ask the user to choose a workflow, or pass their explicit choice. Choosing a workflow starts no work.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      repo: {
        type: 'string',
        description: 'Current project’s absolute Git root, when known, to look up an owner-saved workflow.',
      },
      mode: {
        type: 'string',
        enum: modes,
        description:
          'Supply only a workflow explicitly chosen by the user or saved by the owner for this project. Omit to ask.',
      },
    },
  },
  annotations: {title: 'Choose a Mosaic workflow', readOnlyHint: true, openWorldHint: false},
};

export const pickerInstructions = [
  'When the owner asks what is pending or wants to reopen saved work without an ID, use project_pending for the open project first. Follow nextBeforeGoalId for older matches when listing all work. For a saved draft, report that it awaits approval. For an active goal with pendingReviews, report the count and assigned reviewer from this response. When individual reviews are requested, use project_pending with reviewGoalId and follow nextBeforeReviewTaskId for older reviews. Use owner_goal_view with a matching goalId for other task details, and owner_action_context if the owner requests the exact draft. Report an empty result or lookup error directly. Ask which to continue if several match. End a status-only lookup after reporting, without showing a workflow picker or starting work.',
  'When a user says “use Mosaic” for a new task, start with choose_workflow in the current project chat. Pass the current repository root if known.',
  'Use their explicit mode, then a related active goal’s pinned mode, then an explicitly owner-saved project preference. Continue an active goal directly. An explicit change of mode on active work requires the supported transition or a separate approved goal.',
  'If no mode is known, omit mode. Never infer a mode from the task, the host, or the absence of a worker.',
  'If choose_workflow returns choice_required, present its question and choices once using the host’s native choice control when available, otherwise in chat. Wait for the answer and pass the selected mode. On cancellation stop.',
  'If setup_required is returned, explain how to connect a worker or let the user choose app-only. After selection, keep the original project and request. Use assignment_prepare for a new draft. For a reviewed first commit, propose two independent reviews in limits.reviewAgentRuns and two coding reviews per task, so a correction or an extra review the user asks for fits. Every change is reviewed once; the second review is used only when needed. Keep explicit user limits. When the user gives task limits, put seconds, attempts, modelCalls, reviews and questions in limits.taskLimits.coding. Use one stable submission ID and key for a retry of the same request. When preparation returns prepared, show that saved draft and wait for approval. Read the exact checks with goal_get if needed.',
  chosenBaseGuidance,
  originGuidance,
  'When a request naturally splits into independent parts with non-overlapping files and the mode includes a worker, propose a plan in the draft: 2–3 pieces, each with its own writePaths and one worker ("coding_app" or an approved worker id), so the owner approves the split once. Each piece is reviewed separately. Set limits.maxTasks to at least the number of pieces. When that mode has an independent reviewer, set limits.reviewAgentRuns to at least the number of pieces plus one for the combined review; otherwise set it to at least the number of pieces. A piece takes key, objective, readPaths, writePaths, dependsOnKeys and worker, plus optional acceptance and checkIds. Activation creates the planned tasks; do not submit them again. Read them with goal_get and start the coding_app pieces. Finishing combines the accepted pieces; review that combined commit with review_reserve and review_submit, subject goal-combined, before the branch moves. A revise verdict leaves the branch unmoved.',
  'In the draft, include relevant existing regression checks alongside checks for the requested change. For corrections continue in the same implementation chat and candidate. On a fresh host, use the native start handoff to recover the saved request, feedback and checksToRerun. Preserve earlier passing behavior and run the complete approved check set on the corrected candidate. If the list is truncated, read the task and goal for the full set. If the handoff is unavailable, inspect the current task.',
  'When a completed integration returns delivery, include its exact branch and commit in your visible reply even when the user only asks if the task is ready. The integration receipt includes a ready-to-send sentence.',
  'Every change is reviewed before it lands. If the user asks for another review before landing, call task_review_again with candidate.binding from owner_action_context, then continue with that review. If it is refused because the approved plan has no review left, say so and offer a goal revision. Never skip the review.',
  'When a worker coding task is blocked because the worker got stuck and the goal’s mode includes the coding app, do not wait for the owner: first tell them in one line that the worker got stuck and you, the frontier model, are taking over with the same approved plan. Then call task_takeover with layout candidate_v1 and a short reason, finish the work in that candidate and send it through the normal review. Never land it without review. If the approved review budget or the plan’s limits.takeovers is already used up, say so and offer to prepare a goal revision for the owner to approve.',
  "When the owner asks how a job went, how much usage it took or whether workers passed on the first try, call outcomes_report with format scorecard (with goalId when known) and show its text. Say plainly that the coding app's own token use is not recorded and no saving is estimated.",
  'For an earlier delivery with no goal or task ID, first call project_results. Set repo to the absolute path of the named checkout, or the current project if none was named. Ask for the checkout path if it is unclear. Show the choices if several deliveries match and say when this checkout has no saved delivery. When both goal and task IDs are known, read owner_action_context for that exact task. For either lookup, report the saved commit and branch. If no branch was saved, give the commit and say the branch is unknown.',
].join(' ');

function workflowChoices(host, worker) {
  return [
    {
      mode: 'collaborative',
      label: 'Collaborative',
      description: host + ' and your API worker share the coding work.',
    },
    {
      mode: 'codex_only',
      label: host + ' only',
      description: host + ' does the coding. No API worker is needed.',
    },
    {
      mode: 'deepseek_only',
      label: 'API worker only',
      description: 'Your worker plans and implements. Protected checks evaluate the result.',
    },
    {
      mode: 'overnight_review',
      label: 'Overnight review',
      description: 'Your worker implements in stages. Review follows passing checks.',
    },
  ].map(choice => ({...choice, requiresSetup: !worker && choice.mode !== 'codex_only'}));
}

export async function chooseWorkflow(input, request, {readSettings, readPreset}) {
  keys(input, ['mode', 'repo'], 'workflow choice');
  if (input.mode !== undefined && !modes.includes(input.mode))
    throw Error('Choose one of the four Mosaic workflows.');
  if (
    input.repo !== undefined &&
    (typeof input.repo !== 'string' || !path.isAbsolute(input.repo) || /[\x00-\x1f\x7f]/u.test(input.repo))
  ) {
    throw Error('Use the absolute path of the current Git project or omit repo.');
  }
  const settings = await readSettings();
  const host = settings?.host?.id ? getHost(settings.host.id).displayName : 'Coding app';
  const worker =
    settings?.schema === 2
      ? settings.providers.some(p => p.roles.includes('worker'))
      : Boolean(settings?.worker);
  const choices = workflowChoices(host, worker);
  const selected = (mode, source) => {
    const choice = choices.find(item => item.mode === mode);
    if (!choice) throw Error('The selected Mosaic workflow is unavailable.');
    return choice.requiresSetup
      ? {
          status: 'setup_required',
          mode,
          label: choice.label,
          source,
          next:
            'Connect an API worker in Mosaic setup, then continue this task with the chosen workflow. You can also choose ' +
            host +
            ' only.',
        }
      : {
          status: 'selected',
          mode,
          label: choice.label,
          source,
          next:
            'Inspect the current project and call assignment_prepare with an idempotencyKey and a manifest. Include submissionId, objective, acceptance (a list), the selected mode, project (repo, readPaths, writePaths, checks), and limits (hours, maxTasks, reviewAgentRuns). When the mode includes both a worker and the coding app, also set limits.takeovers to 1 so the owner approves how many times the coding app may take over a stuck worker. In path lists, use src/ for an approved directory and src/file.mjs for one file. For a reviewed first task, budget at least one independent review before asking the owner to approve the draft. For each check use an object such as {"id":"tests","argv":["node","--test"]} with the actual command from this project. Show the resulting draft for approval. ' +
            chosenBaseGuidance +
            (mode === 'codex_only' ? ' ' + originGuidance : '') +
            (mode === 'collaborative'
              ? ' If the request splits into independent parts with separate files, also propose a plan of 2–3 pieces with one worker each, and set reviewAgentRuns to at least the number of pieces plus one for the combined review.'
              : mode === 'deepseek_only'
                ? ' If the request splits into independent parts with separate files, also propose a plan of 2–3 pieces with one worker each, and set reviewAgentRuns to at least the number of pieces.'
                : ''),
        };
  };
  if (input.mode !== undefined) return selected(input.mode, 'host_context');
  let presetNotice = '';
  if (input.repo !== undefined) {
    try {
      const preset = await readPreset(input.repo);
      if (preset) return selected(preset.mode, 'project_preset');
    } catch {
      presetNotice = 'Mosaic could not read a saved workflow for this project. ';
    }
  }
  const question = 'Which workflow would you like to use for this task?';
  const recommendedMode = worker ? 'collaborative' : 'codex_only';
  const labels = choices.map(
    choice =>
      choice.label +
      (choice.mode === recommendedMode ? ' (recommended)' : choice.requiresSetup ? ' (set up a worker)' : ''),
  );
  const fallback = {
    status: 'choice_required',
    question,
    choices,
    recommendedMode,
    ...(presetNotice ? {notice: presetNotice.trim()} : {}),
    next: 'Ask the question once in this chat, wait for the user, then call choose_workflow with their selected mode.',
  };

  // Older MCP clients advertise form support with an empty elicitation object.
  const capability = request.capabilities?.elicitation;
  if (!capability || (!capability.form && capability.url)) return fallback;
  let answer;
  try {
    answer = await request.sendRequest(
      {
        method: 'elicitation/create',
        params: {
          message: presetNotice + question,
          requestedSchema: {
            type: 'object',
            properties: {
              workflow: {
                type: 'string',
                title: 'Workflow',
                description: choices.map(choice => choice.label + ' — ' + choice.description).join('\n'),
                enum: labels,
              },
            },
            required: ['workflow'],
          },
        },
      },
      elicitResult,
      {signal: request.signal},
    );
  } catch (error) {
    if (error.code === ErrorCode.MethodNotFound) return fallback;
    throw error;
  }
  if (answer.action !== 'accept')
    return {status: 'cancelled', next: 'Stop here until the user asks to continue.'};
  const choice = choices[labels.indexOf(answer.content?.workflow)];
  if (!choice) throw Error('The app did not return a valid workflow choice.');
  return selected(choice.mode, 'picker');
}
