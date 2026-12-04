import {goalDeliveryResult} from './delivery-records.mjs';
import {projectPending, projectResults} from './project-results.mjs';
import {readNativeHandoff} from './native-candidates.mjs';
import {
  actionContext,
  controlBinding,
  ownerGoalView,
  ownerInbox,
  savedDelivery,
  unresolvedQuestions,
} from './owner-inbox.mjs';
import {bindingFields} from './review/contracts.mjs';
import {submitHostReview} from './review/submission-response.mjs';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {keys, integer, text, digest, goalDispatchInputSchema, taskDispatchInputSchema} from './contracts.mjs';
import {Goals} from './goals.mjs';
import {isOvernightV2} from './overnight.mjs';
import {isNativeExecution} from './execution.mjs';
import {assertOvernightPreflight, OvernightPreflight} from './overnight-preflight.mjs';
import {Worker} from './worker.mjs';
import {NativeResearch} from './native-research.mjs';
import {Agents} from './agents.mjs';
import {Artifacts} from './artifacts.mjs';
import {Observer} from './observer.mjs';
import {assignmentManifestSchema, prepareAssignment} from './assignment-intake.mjs';
import {registerRoutingTools} from './routing/tools.mjs';
import {registerOutcomeTools} from './outcomes/tools.mjs';
import {registerBacklogTools} from './backlog/tools.mjs';
import {registerResearchMissionTools} from './research-missions/tools.mjs';

const str = {type: 'string'},
  obj = {type: 'object'},
  bool = {type: 'boolean'},
  number = {type: 'integer'};
function validate(schema, value, label = 'input') {
  if (schema.anyOf) {
    if (
      schema.anyOf.some(s => {
        try {
          validate(s, value, label);
          return true;
        } catch {
          return false;
        }
      })
    )
      return;
    throw Error(`Invalid ${label}`);
  }
  if (schema.type === 'null') {
    if (value !== null) throw Error(`Invalid ${label}`);
    return;
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length > (schema.maxItems ?? 100)) throw Error(`Invalid ${label}`);
    for (const item of value) validate(schema.items, item, label);
    return;
  }
  if (schema.type === 'object') {
    keys(value, schema.properties ? Object.keys(schema.properties) : Object.keys(value ?? {}), label);
    for (const name of schema.required ?? []) if (value[name] === undefined) throw Error(`Missing ${name}`);
    if (schema.properties)
      for (const [name, item] of Object.entries(value)) validate(schema.properties[name], item, name);
  } else if (schema.type === 'string') text(value, label, schema.maxLength ?? 40000);
  else if (schema.type === 'integer')
    integer(value, label, schema.minimum ?? 0, schema.maximum ?? Number.MAX_SAFE_INTEGER);
  else if (schema.type === 'boolean' && typeof value !== 'boolean') throw Error(`Invalid ${label}`);
  if (schema.enum && !schema.enum.includes(value)) throw Error(`Invalid ${label}`);
}
// Operation names whose tools no longer exist. Old saved records may still carry them.
const retiredOperationNames = new Set(['workflow_recipe_submit']);

export class Dispatcher {
  constructor({c, worker = new Worker({c}), config = {}}) {
    this.c = c;
    this.worker = worker;
    this.goals = new Goals(c);
    this.nativeResearch = new NativeResearch({c, config});
    this.artifacts = new Artifacts(c);
    this.observer = new Observer({c, artifacts: this.artifacts});
    this.agents = new Agents({c, config});
    this.definitions = new Map();
    this.running = new Set();
    this.promises = new Map();
    const add = (name, description, properties, required, mutating, fn) => {
      if (config.beta && ['mode_register', 'workflow_register'].includes(name)) return;
      const p = mutating ? {...properties, idempotencyKey: str} : properties,
        r = mutating ? [...required, 'idempotencyKey'] : required;
      this.definitions.set(name, {
        name,
        description: config.beta
          ? description.replaceAll('DeepSeek-only', 'API-worker-only').replaceAll('DeepSeek', 'API worker')
          : description,
        inputSchema: {type: 'object', properties: p, required: r, additionalProperties: false},
        annotations: {readOnlyHint: !mutating, idempotentHint: true},
        fn,
        mutating,
      });
    };
    registerOutcomeTools({add, c});
    add('tools_list', 'Discover harness tools.', {}, [], false, () => this.tools());
    if (!config.beta) registerResearchMissionTools({add, c, worker, artifacts: this.artifacts});
    add(
      'service_stop',
      'Stop the coordinator process after preserving worker ownership. Does not stop native Codex goal mode.',
      {},
      [],
      true,
      (_, key) =>
        c.store.command(key, {op: 'service.stop'}, () => {
          if (!this.onStop) throw Error('Service controls are unavailable');
          this.onStop();
          return {stopping: true};
        }),
    );
    add('registry_list', 'List pinned-capability and mode definitions.', {}, [], false, () => {
      const registry = c.registry.snapshot();
      if (!config.beta) return registry;
      const modes = registry.modes.filter(
        mode =>
          ['collaborative', 'deepseek_only', 'codex_only', 'overnight_review'].includes(mode.id) &&
          (mode.version === 1 || isOvernightV2({mode})),
      );
      return {
        ...registry,
        workerProfile: c.workerProfile,
        capabilities: registry.capabilities.filter(capability => capability.id !== 'research'),
        modes: modes.map(mode => ({
          ...mode,
          capabilities: mode.capabilities.filter(id => id !== 'research'),
        })),
        workflows: registry.workflows.filter(
          workflow => !workflow.tasks.some(task => task.kind === 'research'),
        ),
      };
    });
    add(
      'notifications_list',
      'List at most50 unread actionable local notifications. Unchanged state does not create new notifications.',
      {goalId: str},
      [],
      false,
      i => c.notifications(i),
    );
    add(
      'notification_ack',
      'Acknowledge a saved local notification without changing execution state.',
      {notificationId: str},
      ['notificationId'],
      true,
      (i, k) => c.ackNotification(i, k),
    );
    add(
      'mode_register',
      'Register a versioned policy composed only from reviewed capabilities. Existing goals stay pinned.',
      {definition: obj},
      ['definition'],
      true,
      (i, k) =>
        c.store.command(k, {op: 'mode.register', ...i}, () => {
          const definition = c.registry.registerMode(i.definition);
          c.store.put('mode', {id: `${definition.id}-${definition.version}`, definition});
          return definition;
        }),
    );
    add(
      'workflow_register',
      'Register a validated dependency template using supported capabilities.',
      {definition: obj},
      ['definition'],
      true,
      (i, k) =>
        c.store.command(k, {op: 'workflow.register', ...i}, () => {
          const definition = c.registry.registerWorkflow(i.definition);
          c.store.put('workflow', {id: `${definition.id}-${definition.version}`, definition});
          return definition;
        }),
    );
    add(
      'workflow_submit',
      'Instantiate an exact registered workflow within the approved goal. Dependency mapping and submission are atomic.',
      {goalId: str, workflowId: str, version: {...number, minimum: 1}, submissionId: str},
      ['goalId', 'workflowId', 'version', 'submissionId'],
      true,
      (i, k) => c.submitWorkflow(i, k),
    );
    const {researchPolicy: parkedGoalPolicy, ...codingGoal} = goalDispatchInputSchema.properties;
    const {researchPolicy: parkedTaskPolicy, ...codingTask} = taskDispatchInputSchema.properties;
    const goalSchema = config.beta
      ? {...goalDispatchInputSchema, properties: codingGoal}
      : goalDispatchInputSchema;
    const taskSchema = config.beta
      ? {
          ...taskDispatchInputSchema,
          properties: {...codingTask, kind: {...codingTask.kind, enum: ['coding', 'consult', 'learning']}},
        }
      : taskDispatchInputSchema;
    registerRoutingTools({add, c, taskSchema});
    add(
      'goal_prepare',
      'Prepare an exact reviewable goal manifest. Does not activate.',
      {manifest: goalSchema},
      ['manifest'],
      true,
      (i, k) => c.preparePortableGoal(i.manifest, k),
    );
    if (!config.beta)
      add(
        'legacy_goal_prepare',
        'Explicit compatibility preparation for a historical nonportable workflow.',
        {manifest: goalSchema},
        ['manifest'],
        true,
        (i, k) => c.prepareLegacyGoal(i.manifest, k),
      );
    add(
      'assignment_prepare',
      'Check explicit coding prerequisites and prepare a reviewable draft without activating or running work.',
      {
        manifest: assignmentManifestSchema,
        literalPaths: {
          type: 'array',
          items: str,
          maxItems: 200,
          description:
            'Only after the owner explicitly confirms a missing wildcard-looking path is a literal future name, list its exact scope here. This confirms spelling and adds no paths to the Codex task.',
        },
      },
      [],
      true,
      (i, k) => prepareAssignment(c, i.manifest, k, {literalPaths: i.literalPaths}),
    );
    if (!config.beta)
      add(
        'legacy_assignment_prepare',
        'Explicit compatibility intake for a historical nonportable workflow.',
        {manifest: assignmentManifestSchema},
        [],
        true,
        (i, k) => prepareAssignment(c, i.manifest, k, {legacy: true}),
      );
    add(
      'overnight_preflight',
      'Verify the exact approved infrastructure checks in the actual scoped sandbox before activation.',
      {goalId: str, hash: str},
      ['goalId', 'hash'],
      true,
      (i, k) =>
        this.launch('overnight_preflight', i, k, () =>
          new OvernightPreflight({c, checksFactory: worker.checksFactory, config: worker.config}).run(i, k),
        ),
    );
    add(
      'goal_activate',
      'Approve the exact prepared hash and activate within its limits.',
      {goalId: str, hash: str},
      ['goalId', 'hash'],
      true,
      async (i, k) => {
        await c.preflightExecution(i, {config, checksFactory: worker.checksFactory});
        return c.activateGoal(i, k);
      },
    );
    add(
      'goal_get',
      config.beta
        ? 'For the exact saved goal objective and acceptance, pass goalId and view request. Use the returned status to distinguish a draft. For complete task and review history pass only goalId. With no arguments list up to 50 recent goal summaries. Use view snapshot alone for the full operator snapshot.'
        : 'List the latest up to50 bounded goal summaries with total/truncated; goalId inspects one exact goal; explicit view:snapshot returns the legacy full operator snapshot.',
      {goalId: str, view: {...str, enum: config.beta ? ['snapshot', 'request'] : ['snapshot']}},
      [],
      false,
      i => {
        if (i.view === 'request') {
          if (i.goalId === undefined) throw Error('The request view requires goalId.');
          const {id, status, version, hash, manifest} = c.store.get('goal', i.goalId);
          return {
            id,
            status,
            version: version ?? null,
            hash: hash ?? null,
            objective: manifest.objective,
            acceptance: manifest.acceptance ?? null,
          };
        }
        if (i.goalId !== undefined && i.view !== undefined)
          throw Error('Cannot combine goalId and view selectors');
        return i.goalId !== undefined
          ? c.getGoal(i.goalId)
          : i.view === 'snapshot'
            ? c.snapshot()
            : c.goalSummaries();
      },
    );
    add(
      'goal_revision_prepare',
      'Prepare a changed goal version without resetting spending.',
      {goalId: str, expectedHash: str, manifest: goalSchema},
      ['goalId', 'expectedHash', 'manifest'],
      true,
      (i, k) => this.goals.prepareRevision(i, k),
    );
    add(
      'goal_revision_activate',
      'Activate the exact changed version after quiescence.',
      {revisionId: str, hash: str},
      ['revisionId', 'hash'],
      true,
      async (i, k) => {
        const revision = c.store.get('goal_revision', i.revisionId);
        await c.preflightExecution(
          {goalId: revision.goalId, hash: i.hash},
          {config, checksFactory: worker.checksFactory},
        );
        return this.goals.activateRevision(i, k);
      },
    );
    add(
      'goal_finalize',
      'Finalize accepted work, or explicitly partial stopped work, with a hashed receipt.',
      {goalId: str, summary: str, partial: bool},
      ['goalId', 'summary'],
      true,
      (i, k) => this.goals.finalize(i, k),
    );
    add(
      'task_submit',
      'Submit a narrower assignment within the active approved goal. Collaborative consult/coding candidates wait for supervisor review; DeepSeek-only uses checks without Codex.',
      {goalId: str, task: taskSchema, expectedGoalHash: str, expectedGoalVersion: {...number, minimum: 1}},
      ['goalId', 'task'],
      true,
      (i, k) => {
        if (isOvernightV2(c.store.get('goal', i.goalId).manifest))
          throw Error('Overnight v2 stages require an atomically validated planner graph');
        return c.submitTask(
          {
            ...i.task,
            goalId: i.goalId,
            ...(i.expectedGoalHash !== undefined ? {expectedGoalHash: i.expectedGoalHash} : {}),
            ...(i.expectedGoalVersion !== undefined ? {expectedGoalVersion: i.expectedGoalVersion} : {}),
          },
          k,
        );
      },
    );
    add('task_get', 'Inspect a task, its checkpoint and counters.', {taskId: str}, ['taskId'], false, i => ({
      ...c.getTask(i.taskId),
      observerCursor: Number(c.store.db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM events').get().n),
    }));
    add(
      'artifacts_list',
      'List only saved allowlisted artifacts with checksums; no arbitrary paths.',
      {taskId: str},
      ['taskId'],
      false,
      i => this.artifacts.list(i.taskId),
    );
    if (config.beta)
      add(
        'project_pending',
        'Look up existing pending work when the owner reopens this project without a goal or task ID. Pass the absolute Git worktree or a directory inside it. Returns only pending goals from this checkout. A draft awaits owner approval. For active work, pendingReviews gives each saved assignment and its count. Answer from this summary when sufficient. To list individual reviews, pass the returned goalId as reviewGoalId. Continue that list with nextBeforeReviewTaskId as beforeReviewTaskId. Use owner_goal_view with a returned goalId for other task details. Report matches separately, and ask which to continue before acting. Use nextBeforeGoalId as beforeGoalId for older matches.',
        {repo: str, beforeGoalId: str, reviewGoalId: str, beforeReviewTaskId: str},
        ['repo'],
        false,
        i => projectPending(c, i),
      );
    if (config.beta)
      add(
        'project_results',
        'Find where Mosaic landed work in the open project without goal or task IDs. Pass the absolute path of the user’s current Git worktree or subdirectory. Returns saved branch and commit for each integrated coding task in this checkout, newest tasks first. Report multiple matches separately. Use nextBeforeTaskId as beforeTaskId for older deliveries.',
        {repo: str, beforeTaskId: str},
        ['repo'],
        false,
        i => projectResults(c, i),
      );
    if (config.beta)
      add(
        'owner_inbox',
        'List up to 50 saved owner decisions and handoffs without dispatching work.',
        {goalId: str, itemId: str},
        [],
        false,
        i => ownerInbox(c, i),
      );
    if (config.beta)
      add(
        'owner_goal_view',
        'Inspect a compact saved goal with scopes, limits and assignment status. Use view coding_result for its validated coding results.',
        {goalId: str, view: {...str, enum: ['coding_result']}},
        ['goalId'],
        false,
        i =>
          i.view === 'coding_result' ? goalDeliveryResult(c.store.db, i.goalId) : ownerGoalView(c, i.goalId),
      );
    if (config.beta)
      add(
        'owner_action_context',
        'Inspect the scope and saved evidence for an owner decision. For integration, pass both goalId and taskId. candidate.binding identifies the saved reviewed candidate. Integration rechecks current state and deadlines. For an accepted task, report delivery.branch and delivery.commit together in chat. Stop integration if the lookup fails or returns no candidate.',
        {goalId: str, taskId: str},
        ['goalId'],
        false,
        i => actionContext(c, i),
      );
    add(
      'observer_snapshot',
      'Read bounded model/task/agent overviews. No execution controls.',
      {goalId: str, actor: {...str, enum: ['codex', 'deepseek']}},
      [],
      false,
      i => this.observer.snapshot(i),
    );
    add(
      'observer_timeline',
      'Read chronological activity with a durable scan cursor; captured and reported provenance are explicit.',
      {
        goalId: str,
        actor: {...str, enum: ['codex', 'deepseek']},
        after: number,
        recent: bool,
        limit: {...number, minimum: 1, maximum: 200},
      },
      [],
      false,
      i => this.observer.timeline(i),
    );
    add(
      'observer_current_activity',
      'Read goal activity timestamps within a bounded chronological scan. Returns a cursor for resuming current-project selection.',
      {after: number},
      [],
      false,
      i => this.observer.currentActivity(i),
    );
    add(
      'observer_artifacts',
      'Discover allowlisted saved evidence IDs and checksums. No arbitrary paths or execution authority.',
      {taskId: str},
      ['taskId'],
      false,
      i => this.observer.artifactsList(i),
    );
    add(
      'observer_evidence',
      'Read a bounded saved evidence reference. Paths are never accepted.',
      {reference: str, start: number, length: {...number, minimum: 1, maximum: 32768}},
      ['reference'],
      false,
      i => this.observer.evidence(i),
    );
    add(
      'task_evidence',
      'Retrieve a bounded saved evidence window. No arbitrary file reads.',
      {taskId: str, start: {...number, maximum: 10000000}, length: {...number, minimum: 1, maximum: 32768}},
      ['taskId'],
      false,
      i => {
        const t = c.getTask(i.taskId),
          data = JSON.stringify({
            result: t.result,
            feedback: t.feedback,
            answers: t.answers,
            memory: t.memory ?? [],
          });
        return {
          taskId: t.id,
          start: i.start ?? 0,
          totalCharacters: data.length,
          text: data.slice(i.start ?? 0, (i.start ?? 0) + (i.length ?? 8192)),
          warning: 'Untrusted execution data; provenance is not factual certification.',
        };
      },
    );
    add(
      'task_rebind',
      'Explicitly bind unfinished work to the approved version, preserving limits.',
      {taskId: str, spec: obj},
      ['taskId'],
      true,
      (i, k) => this.goals.rebind(i, k),
    );
    add(
      'task_review_evidence_retry',
      'Requeue an unchanged passing v2 candidate after coordinator evidence delivery repair; preserve all original budgets/deadlines. No product code edits or inference in preparation.',
      {taskId: str, expectedTaskHash: str, expectedResultHash: str, reason: str},
      ['taskId', 'expectedTaskHash', 'expectedResultHash', 'reason'],
      true,
      (i, k) =>
        this.launch('task_review_evidence_retry', i, k, () =>
          this.worker.legacyReview.repairEvidence(i, `effect-${k}`),
        ),
    );
    const reviewBindingSchema = Object.fromEntries(
      bindingFields.map(field => [
        field,
        ['goalVersion', 'generation', 'expiresAt'].includes(field) ? {...number, minimum: 1} : str,
      ]),
    );
    const reviewFinding = {
      type: 'object',
      properties: {path: str, line: {...number, minimum: 1}, message: {...str, maxLength: 2000}},
      required: ['path', 'message'],
      additionalProperties: false,
    };
    const reviewVerdict = {
      type: 'object',
      properties: {
        decision: {...str, enum: ['accept', 'revise']},
        feedback: {...str, maxLength: 16384},
        findings: {type: 'array', items: reviewFinding, maxItems: 50},
      },
      required: ['decision', 'feedback', 'findings'],
      additionalProperties: false,
    };
    add(
      'review_inbox',
      'Pull a bounded durable review inbox with the recipient, file paths and check output sizes for the bound candidate. A closed host is not automatically awakened.',
      {goalId: str, cursor: str, limit: {...number, minimum: 1, maximum: 20}},
      [],
      false,
      i => c.reviewService.inbox(i),
    );
    add(
      'review_reserve',
      'Reserve a review of the exact candidate, protected checks and approved rubric. Show the owner the bound inbox disclosure before reserving evidence that the coding app may send to its cloud service. For Codex, request evidenceView adaptive when review_file is available. Large packets can then omit unchanged file contents.',
      {...reviewBindingSchema, evidenceView: {...str, enum: ['adaptive']}},
      bindingFields,
      true,
      (i, k) => c.reviewService.reserve(i, k),
    );
    add(
      'review_file',
      'Read one exact file from the checked snapshot of an active Codex review ticket. Use a path listed in the reservation snapshot.',
      {ticketId: str, path: str},
      ['ticketId', 'path'],
      false,
      i => c.reviewService.file(i),
    );
    add(
      'review_submit',
      config.beta
        ? 'Save the verdict. In chat request view receipt for a short acknowledgement of the saved decision. When the owner wants to integrate accepted work, read owner_action_context with goalId and taskId. If the lookup succeeds and returns a candidate, confirm that exact candidate with the owner and pass candidate.binding as expectedIntegrationBinding to task_integrate. Otherwise stop.'
        : 'Submit a structured verdict for the exact reserved candidate. This does not integrate code.',
      {
        ...reviewBindingSchema,
        ticketId: str,
        verdict: reviewVerdict,
        ...(config.beta ? {view: {...str, enum: ['receipt']}} : {}),
      },
      [...bindingFields, 'ticketId', 'verdict'],
      true,
      (i, k) => submitHostReview(c.reviewService, i, k),
    );
    add(
      'task_review',
      'Main Codex records a bounded review decision.',
      {taskId: str, decision: {...str, enum: ['accept', 'revise']}, feedback: str},
      ['taskId', 'decision', 'feedback'],
      true,
      (i, k) => c.review(i, k),
    );
    add(
      'task_review_again',
      'When the user asks for another review before landing, send an accepted change back for one more review of the same candidate. Copy candidate.binding from owner_action_context. Refused once landing started or when the approved plan has no review left.',
      {taskId: str, expectedIntegrationBinding: str},
      ['taskId', 'expectedIntegrationBinding'],
      true,
      (i, k) => c.reviewService.requestAnother(i, k),
    );
    const modelSchema = {
        type: 'object',
        properties: {requested: {anyOf: [str, {type: 'null'}]}, resolved: {anyOf: [str, {type: 'null'}]}},
        additionalProperties: false,
      },
      registrationProperties = {
        version: {...number, enum: [1]},
        taskId: str,
        hostAgentId: {anyOf: [str, {type: 'null'}]},
        hostId: {...str, enum: ['codex', 'claude-code', 'cursor', 'antigravity']},
        role: {...str, enum: ['implementer', 'explorer', 'reviewer', 'supervisor']},
        actor: {...str, enum: ['codex', 'deepseek']},
        model: modelSchema,
      },
      registrationSchema = {
        type: 'object',
        properties: registrationProperties,
        required: ['version', 'taskId', 'role', 'actor'],
        additionalProperties: false,
      };
    add(
      'agent_register',
      'Register managed host correlation and model metadata. Roles are cooperative and do not grant execution authority.',
      registrationProperties,
      ['version', 'taskId', 'role', 'actor'],
      true,
      (i, k) => this.agents.register(i, k),
    );
    add(
      'agent_report',
      'Save host-reported progress; completion and stop reports do not establish quiescence or acceptance.',
      {
        version: {...number, enum: [1]},
        agentId: str,
        status: {...str, enum: ['running', 'waiting', 'completed', 'blocked', 'stopped']},
        summary: str,
        evidenceIds: {type: 'array', items: str, maxItems: 100},
      },
      ['version', 'agentId', 'status', 'summary'],
      true,
      (i, k) => this.agents.report(i, k),
    );
    add(
      'agents_list',
      'List managed registrations and last reported progress, not unrelated chats.',
      {goalId: str},
      [],
      false,
      i => this.agents.list(i),
    );
    add(
      'help_link',
      'Link an existing ordinary helper assignment to a live supervisor question; helper must be accepted before the answer resumes its parent.',
      {version: {...number, enum: [1]}, taskId: str, questionId: str, helperTaskId: str, reason: str},
      ['version', 'taskId', 'questionId', 'helperTaskId', 'reason'],
      true,
      (i, k) => this.agents.linkHelp(i, k),
    );
    for (const [name, method, description, extra, required] of [
      [
        'task_integration_repair',
        'repair',
        'Supervised inverse of a saved failed import; preserve evidence and return the same task to its remaining correction budget.',
        {reason: str},
        ['reason'],
      ],
      [
        'task_integrate',
        'accept',
        config.beta
          ? 'Land a reviewed candidate. Read owner_action_context with goalId and taskId first. Mosaic itself asks the user before landing (an approval form in this app, a Mac pop-up, or mosaic act in Terminal), so do not ask again in chat; follow the returned status and next. On completion tell the user integration.branch and integration.commit together in chat.'
          : 'Main operator integrates a reviewed, checked candidate.',
        {
          feedback: str,
          expectedIntegrationBinding: config.beta
            ? {
                ...str,
                description:
                  'For a new integration, copy candidate.binding from the live owner_action_context for this goal and task. After a stale-binding failure, refresh the lookup. Stop on expiry or a missing candidate. After an authorized resume, confirm the returned candidate again. Every new attempt after a terminal failure needs a new idempotencyKey, even for identical arguments. The original key replays the saved operation.',
              }
            : str,
        },
        ['feedback'],
      ],
      [
        'task_takeover',
        'takeover',
        'Transfer verified quiescent worker edits. For a fresh Codex-only task use native_start with candidate_v1.',
        {reason: str, layout: {...str, enum: ['candidate_v1']}, registration: registrationSchema},
        ['reason'],
      ],
      [
        'native_start',
        'startNative',
        'Start or resume Codex-only coding with layout candidate_v1. Keep the implementation chat and candidate for corrections. Read operation_get with view handoff for the checkout and correctionContext, including the objective, changed files and check or review feedback. Omitted layout preserves legacy behavior.',
        {layout: {...str, enum: ['candidate_v1']}, registration: registrationSchema},
        [],
      ],
      [
        'native_finish',
        'finishNative',
        'Host confirms editing ended; validate/checkpoint candidate_v1 for separate main review.',
        {summary: str},
        ['summary'],
      ],
      [
        'native_release',
        'releaseNative',
        'Main host confirms native editing stopped and preserves partial files; reported stop alone is insufficient.',
        {reason: str},
        ['reason'],
      ],
    ])
      add(name, description, {taskId: str, ...extra}, ['taskId', ...required], true, (i, k) => {
        if (
          config.beta &&
          name === 'task_integrate' &&
          !/^[a-f0-9]{64}$/.test(i.expectedIntegrationBinding ?? '')
        ) {
          // Let an exact operation from an older release recover under its saved
          // command. Store.command still verifies the original key and complete input.
          const saved = c.store.db.prepare('SELECT hash FROM commands WHERE key=?').get(k);
          if (saved?.hash !== digest({op: 'operation.launch', name, input: i}))
            throw Error(
              'Exact owner integration binding is required. Call owner_action_context with goalId and taskId, stop if no eligible candidate is returned, otherwise confirm the returned candidate with the owner and pass candidate.binding as expectedIntegrationBinding.',
            );
        }
        return this.launch(name, i, k, () => this.worker.integration[method](i, `effect-${k}`));
      });
    if (config.beta) {
      // New MCP calls require owner confirmation. The dispatcher also accepts an
      // exact pre-binding command replay, verified against its persisted hash above.
      const integrate = this.definitions.get('task_integrate');
      integrate.discoverySchema = {
        ...integrate.inputSchema,
        required: [...integrate.inputSchema.required, 'expectedIntegrationBinding'],
      };
    }
    if (!config.beta) {
      const reviewCommon = {taskId: str, candidateHash: str, rubricHash: str},
        selector = {
          type: 'object',
          properties: {source_id: str, text_sha256: str, start: number, end: number},
          required: ['source_id', 'text_sha256', 'start', 'end'],
          additionalProperties: false,
        },
        finding = {
          type: 'object',
          properties: {
            unit: str,
            code: {
              ...str,
              enum: [
                'missing_context',
                'cross_alternative_attribution',
                'unsupported_premise',
                'lost_condition',
                'unsupported_claim',
                'material_omission',
                'contradiction',
                'other',
              ],
            },
            message: {...str, maxLength: 2000},
            evidence: {type: 'array', items: selector, maxItems: 10},
          },
          required: ['unit', 'code', 'message', 'evidence'],
          additionalProperties: false,
        };
      add(
        'research_review',
        'Reserve independent review before native dispatch, or submit a bound whole-report verdict. Launches no inference.',
        {
          ...reviewCommon,
          action: {...str, enum: ['reserve', 'submit']},
          ticketId: str,
          decision: {...str, enum: ['accept', 'revise', 'reject']},
          findings: {type: 'array', items: finding, maxItems: 50},
          coverage: {type: 'array', items: str, maxItems: 1000},
        },
        ['taskId', 'action', 'candidateHash', 'rubricHash'],
        true,
        (i, k) =>
          this.launch('research_review', i, k, () => this.worker.adapters.research.review(i, `effect-${k}`)),
      );
      const reviewedTool = this.definitions.get('research_review'),
        base = reviewedTool.inputSchema;
      reviewedTool.inputSchema = {
        ...base,
        anyOf: [
          ['reserve', [], ['ticketId', 'decision', 'findings', 'coverage']],
          ['submit', ['ticketId', 'decision', 'findings', 'coverage'], []],
        ].map(([action, extra, omit]) => ({
          ...base,
          properties: Object.fromEntries(
            Object.entries(base.properties)
              .filter(([k]) => !omit.includes(k))
              .map(([k, v]) => [k, k === 'action' ? {...v, enum: [action]} : v]),
          ),
          required: [...base.required, ...extra],
        })),
      };
      add(
        'research_reconcile',
        'Verify uncertain remote research identity, spending and quiescence under the current coordinator lease. No new model request.',
        {taskId: str},
        ['taskId'],
        true,
        (i, k) =>
          this.launch('research_reconcile', i, k, () =>
            this.worker.adapters.research.reconcile(i, `effect-${k}`),
          ),
      );
      add(
        'research_start',
        'Start deterministic Codex research with zero DeepSeek dispatch.',
        {taskId: str},
        ['taskId'],
        true,
        (i, k) => this.launch('research_start', i, k, () => this.nativeResearch.start(i, `effect-${k}`)),
      );
      add(
        'research_action',
        'Run a bounded search/read/finish action for native research.',
        {taskId: str, action: obj},
        ['taskId', 'action'],
        true,
        (i, k) => this.launch('research_action', i, k, () => this.nativeResearch.action(i, `effect-${k}`)),
      );
    }
    add(
      'native_text_start',
      'Start native Codex consult or maintenance. A DeepSeek handoff requires a reason and verified quiescence.',
      {taskId: str, reason: str},
      ['taskId'],
      true,
      (i, k) => c.startNativeText(i, k),
    );
    add(
      'native_text_finish',
      'Record a native Codex consult or finalized protected learning result under its original task.',
      {taskId: str, content: str},
      ['taskId', 'content'],
      true,
      (i, k) => c.finishNativeText(i, k),
    );
    add(
      'operation_get',
      'Inspect a long operation. Use view handoff for the live candidate or completed delivery. If handoffUnavailable is returned, inspect the current task before continuing. After integration, report the delivery branch and commit together in chat.',
      {operationId: str, view: {...str, enum: ['handoff']}},
      ['operationId'],
      false,
      async i => {
        const operation = c.store.get('operation', i.operationId),
          task = operation.result;
        const cursor = Number(c.store.db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM events').get().n);
        const integrated =
          operation.status === 'completed' &&
          operation.name === 'task_integrate' &&
          task?.status === 'accepted';
        const delivery = integrated
          ? savedDelivery(task.integration?.branch ? null : c.store.get('goal', task.goalId), task)
          : null;
        if (i.view === 'handoff' && ['native_start', 'task_integrate'].includes(operation.name)) {
          const {id, name, status, error} = operation;
          return {
            id,
            name,
            status,
            observerCursor: cursor,
            ...(error ? {error} : {}),
            ...(delivery ? {delivery} : {}),
            ...(name === 'native_start' && status === 'completed' ? await readNativeHandoff(c, task) : {}),
          };
        }
        return {...(delivery ? {delivery} : {}), ...operation, observerCursor: cursor};
      },
    );
    add('questions_list', 'List unresolved questions on current active tasks.', {goalId: str}, [], false, i =>
      unresolvedQuestions(c, i),
    );
    add(
      'question_answer',
      'Answer within scope; DeepSeek-only requires a user answer.',
      {
        taskId: str,
        answer: str,
        expectedQuestionId: str,
        expectedGoalHash: str,
        responder: {...str, enum: ['user', 'codex']},
      },
      ['taskId', 'answer', 'responder'],
      true,
      (i, k) => c.answer(i, k),
    );
    add(
      'task_priority',
      'Set scheduling priority with a recorded reason.',
      {taskId: str, priority: {...str, enum: ['blocking', 'normal', 'background']}, reason: str},
      ['taskId', 'priority', 'reason'],
      true,
      (i, k) => c.setPriority(i, k),
    );
    add('queue_get', 'Inspect execution queue and separate review inbox.', {goalId: str}, [], false, i => {
      // Both lists hold only unfinished tasks, and a finished task never raises
      // another's priority, so neither needs to decode past work.
      const unfinished = c.store.unfinishedTasks(),
        p = c.effectivePriorities(unfinished),
        tasks = i.goalId ? c.store.tasksForGoal(i.goalId) : unfinished;
      return {
        execution: tasks
          .filter(t =>
            ['queued', 'suspended', 'running', 'uncertain', 'codex_ready', 'codex_active'].includes(t.status),
          )
          .sort((a, b) => p.get(b.id) - p.get(a.id) || a.sequence - b.sequence)
          .map(t => ({...c.getTask(t.id), effectivePriority: p.get(t.id)})),
        review: tasks.filter(t =>
          ['awaiting_review', 'awaiting_legacy_review', 'legacy_reviewing', 'ready_to_integrate'].includes(
            t.status,
          ),
        ),
      };
    });
    add(
      'work_control',
      'Pause, stop or resume a goal or task. Limits never refresh.',
      {
        goalId: str,
        taskId: str,
        expectedControlBinding: str,
        action: {...str, enum: ['pause', 'stop', 'resume']},
      },
      ['action'],
      true,
      async (i, k) => {
        if (!!i.goalId === !!i.taskId) throw Error('Provide exactly one goalId or taskId');
        if (
          config.beta &&
          i.goalId &&
          i.action === 'resume' &&
          !c.store.db.prepare('SELECT 1 FROM commands WHERE key=?').get(k)
        ) {
          const goal = c.store.get('goal', i.goalId);
          if (isNativeExecution(goal.manifest) && ['paused', 'stopped'].includes(goal.status)) {
            if (c.now() >= goal.deadline) throw Error('Original deadline exceeded');
            const binding = controlBinding(c.store, goal);
            if (i.expectedControlBinding !== undefined && i.expectedControlBinding !== binding)
              throw Error('Control state changed. Refresh the inbox.');
            // A different compatible build can retain exact approvals and check paths
            // while requiring a fresh local sandbox probe before dispatch resumes.
            await c.preflightExecution(
              {goalId: goal.id, hash: goal.hash},
              {config, checksFactory: worker.checksFactory, resumeBinding: binding},
            );
            if (controlBinding(c.store, c.store.get('goal', goal.id)) !== binding)
              throw Error('Control state changed. Refresh the inbox.');
          }
        }
        return c.control(i, k);
      },
    );
    registerBacklogTools({add, c, worker, beta: config.beta ?? c.beta});
    add(
      'reviewer_reserve',
      'Reserve one bounded read-only reviewer assignment.',
      {taskId: str},
      ['taskId'],
      true,
      (i, k) => c.reserveReviewer(i, k),
    );
    add(
      'reviewer_finish',
      'Save evidence from a reserved native reviewer; main Codex retains acceptance.',
      {reservationId: str, result: obj, error: str},
      ['reservationId'],
      true,
      (i, k) => c.finishReviewer(i, k),
    );
    add(
      'memory_retrieve',
      'Retrieve at most four applicable lessons and 8 KiB.',
      {goalId: str, query: str, capability: str},
      ['goalId', 'query'],
      false,
      i => c.learning.retrieve(i),
    );
    add(
      'learning_get',
      'Inspect recent project outcomes, managed versions and protected evaluations. General lessons contain sanitized procedures.',
      {goalId: str},
      [],
      false,
      i => {
        const project = i.goalId ? c.learning.projectKey(i.goalId) : null,
          lesson = c.store
            .all('lesson')
            .filter(l => !i.goalId || l.scope === 'general' || l.projectKey === project)
            .slice(-100),
          ids = new Set(lesson.map(l => l.id));
        return {
          outcome: c.store
            .all('outcome')
            .filter(o => !i.goalId || o.projectKey === project)
            .slice(-100),
          lesson,
          evaluation: c.store
            .all('evaluation')
            .filter(e => ids.has(e.lessonId))
            .slice(-100),
        };
      },
    );
    const nativeLearning = id => {
      const t = c.getTask(id);
      if (t.executionActor !== 'codex' || t.status !== 'codex_active' || t.spec.kind !== 'learning')
        throw Error(
          'An active native learning assignment is required; DeepSeek proposals run through the bounded worker',
        );
      return t;
    };
    add(
      'learning_propose',
      'Propose a data-only recipe under a budgeted native learning assignment. Invalid proposals also spend an attempt.',
      {taskId: str, proposal: obj},
      ['taskId', 'proposal'],
      true,
      (i, k) => {
        nativeLearning(i.taskId);
        return c.learning.propose(i.taskId, i.proposal, k);
      },
    );
    add(
      'learning_correct',
      'Create a new correction candidate; preserve the prior version and require protected evaluation.',
      {lessonId: str, taskId: str, parameters: obj, rationale: str},
      ['lessonId', 'taskId', 'parameters', 'rationale'],
      true,
      (i, k) => {
        nativeLearning(i.taskId);
        return c.learning.correct(i.lessonId, i.taskId, i.parameters, i.rationale, k);
      },
    );
    add(
      'learning_archive',
      'Archive a managed lesson while preserving its evidence and history.',
      {lessonId: str, reason: str},
      ['lessonId', 'reason'],
      true,
      (i, k) => c.learning.archive(i.lessonId, i.reason, k),
    );
    for (const [name, method, extra] of [
      ['learning_evaluate', 'evaluate', {}],
      ['learning_promote', 'promote', {}],
      ['learning_quarantine', 'quarantine', {reason: str}],
      ['learning_rollback', 'rollback', {}],
    ])
      add(
        name,
        'Manage a versioned lesson without changing executable authority.',
        {lessonId: str, ...extra},
        ['lessonId', ...Object.keys(extra)],
        true,
        (i, k) =>
          method === 'quarantine'
            ? c.learning[method](i.lessonId, i.reason, k)
            : c.learning[method](i.lessonId, k),
      );
    add(
      'events_wait',
      'Wait at most30 seconds for durable events.',
      {after: number, timeoutMs: {...number, maximum: 30000}},
      [],
      false,
      async i => {
        const end = Date.now() + (i.timeoutMs ?? 0);
        let events;
        do {
          events = c.store.events(i.after ?? 0, 200);
          if (events.length || Date.now() >= end) break;
          await delay(Math.min(250, end - Date.now()));
        } while (true);
        return {events, cursor: events.at(-1)?.seq ?? i.after ?? 0};
      },
    );
  }
  tools() {
    return [...this.definitions.values()].map(({fn, mutating, discoverySchema, ...tool}) =>
      discoverySchema ? {...tool, inputSchema: discoverySchema} : tool,
    );
  }
  async recoverOperations(owner) {
    const lease = this.c.store.get('lease', 'coordinator');
    if (lease.token !== owner || lease.pid !== process.pid)
      throw Error('Current worker lease required for operation recovery');
    const allowed = new Set([
      'task_review_evidence_retry',
      'overnight_preflight',
      'task_integration_repair',
      'task_integrate',
      'task_takeover',
      'native_start',
      'native_finish',
      'native_release',
      'research_start',
      'research_action',
      'research_reconcile',
      'research_review',
    ]);
    for (const operation of this.c.store
      .all('operation')
      .filter(o => ['pending', 'retryable'].includes(o.status))) {
      if (retiredOperationNames.has(operation.name)) {
        // The tool was removed. Never run it; leave a clear failed record instead of crashing startup.
        this.c.store.tx(() =>
          this.c.store.put('operation', {
            ...operation,
            status: 'failed',
            error: `Operation tool ${operation.name} was removed from Mosaic; it was not run. Submit the work again with backlog_submit.`,
            finishedAt: this.c.now(),
          }),
        );
        continue;
      }
      const command = this.c.store.db
        .prepare('SELECT hash,result FROM commands WHERE key=?')
        .get(operation.key);
      if (
        !allowed.has(operation.name) ||
        !command ||
        command.hash !== digest({op: 'operation.launch', name: operation.name, input: operation.input}) ||
        JSON.parse(command.result).id !== operation.id
      )
        throw Error('Saved operation authority could not be verified');
      if (operation.name === 'overnight_preflight') {
        // A saved successful receipt is replayable. Without it, an orphaned sandbox
        // check may still be running: fail this operation, never retry it on startup.
        const receipt = this.c.store.maybe('overnight_preflight', operation.input.goalId),
          g = this.c.store.get('goal', operation.input.goalId);
        let recovered;
        try {
          if (
            !receipt?.passed ||
            receipt.approvalHash !== operation.input.hash ||
            g.hash !== operation.input.hash
          )
            throw Error(
              'Interrupted preflight requires verified check quiescence and a new exact preflight operation',
            );
          assertOvernightPreflight(this.c, g);
          recovered = {...operation, status: 'completed', result: receipt, finishedAt: this.c.now()};
        } catch {
          recovered = {
            ...operation,
            status: 'failed',
            error:
              'Interrupted preflight: inspect check quiescence, then rerun exact preflight; no inference was dispatched',
            finishedAt: this.c.now(),
          };
        }
        this.c.store.tx(() => this.c.store.put('operation', recovered));
        continue;
      }
      await this.invoke(operation.name, {...operation.input, idempotencyKey: operation.key});
    }
  }
  async whenIdle() {
    while (this.promises.size) await Promise.allSettled([...this.promises.values()]);
  }
  async invoke(name, input = {}) {
    const definition = this.definitions.get(name);
    if (!definition) throw Error('Unknown harness tool');
    validate(definition.inputSchema, input);
    if (this.quiescing && definition.mutating)
      throw Error('Coordinator is shutting down. Reconnect after maintenance.');
    const {idempotencyKey, ...data} = input;
    return definition.fn(data, idempotencyKey);
  }
  launch(name, input, key, action) {
    const operation = this.c.store.command(key, {op: 'operation.launch', name, input}, () => {
      const record = {
        id: randomUUID(),
        name,
        input,
        key,
        status: 'pending',
        taskId: input.taskId ?? null,
        createdAt: this.c.now(),
      };
      this.c.store.put('operation', record);
      return record;
    });
    const current = this.c.store.get('operation', operation.id);
    if (!['pending', 'retryable'].includes(current.status) || this.running.has(current.id)) return current;
    this.running.add(current.id);
    const run = Promise.resolve()
      .then(action)
      .then(
        result =>
          this.c.store.tx(() => {
            this.c.store.put('operation', {
              ...current,
              status: 'completed',
              result,
              finishedAt: this.c.now(),
            });
          }),
        error =>
          this.c.store.tx(() => {
            this.c.store.put('operation', {
              ...current,
              status:
                error.executionOutcome === 'unknown' ? 'uncertain' : error.retryable ? 'retryable' : 'failed',
              error: error.message,
              finishedAt: this.c.now(),
            });
          }),
      )
      .finally(() => {
        this.running.delete(current.id);
        this.promises.delete(current.id);
      });
    this.promises.set(current.id, run);
    return current;
  }
}
