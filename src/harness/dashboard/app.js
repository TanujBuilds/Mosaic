const $ = s => document.querySelector(s),
  state = {goals: [], selected: null, view: 'work', csrf: null, snapshot: null};
const labels = {
  collaborative: 'Collaborative',
  deepseek_only: 'DeepSeek only',
  codex_only: 'Codex only',
  overnight_review: 'Overnight review',
};
function element(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props))
    if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'className') node.className = value;
    else node.setAttribute(key, String(value));
  for (const child of children.flat())
    if (child !== null && child !== undefined)
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
}
const button = (text, action, primary = false) =>
  element(
    'button',
    {
      type: 'button',
      className: primary ? 'primary' : '',
      onClick: async event => {
        const b = event.currentTarget;
        b.disabled = true;
        try {
          await action();
        } catch (error) {
          notice(error.message, true);
        } finally {
          b.disabled = false;
        }
      },
    },
    text,
  );
function notice(text = '', error = false) {
  $('#notice').textContent = text;
  $('#notice').className = error ? 'error' : '';
}
async function api(name, input = {}, mutate = false) {
  const response = await fetch('/api/invoke', {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-csrf-token': state.csrf},
    body: JSON.stringify({
      name,
      input: mutate ? {...input, idempotencyKey: input.idempotencyKey ?? crypto.randomUUID()} : input,
    }),
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401) location.assign('/login');
    throw Error(result.error ?? 'The request did not complete. Refresh to inspect saved state.');
  }
  return result;
}
async function mutate(name, input) {
  const result = await api(name, input, true);
  if (result.status === 'pending') notice('Request saved. Its progress will appear with the task.');
  else notice('Saved.');
  await refresh(true);
  return result;
}
const pill = (text, type = '') => element('span', {className: 'pill ' + type}, text);
function scopeDetails(g) {
  return element(
    'details',
    {},
    element('summary', {}, 'Approved scope and receipt'),
    element(
      'pre',
      {},
      JSON.stringify(
        {
          approvalHash: g.hash,
          version: g.version,
          scope: g.manifest.scope,
          project: g.manifest.project,
          limits: g.manifest.limits,
          receiptHash: g.receiptHash ?? null,
        },
        null,
        2,
      ),
    ),
  );
}
function actionsFor(t) {
  const actions = element('div', {className: 'actions'}),
    g = state.goals.find(g => g.id === t.goalId),
    nativeAllowed = g?.manifest.mode.actors.includes('codex');
  if (
    [
      'queued',
      'suspended',
      'codex_ready',
      'codex_active',
      'awaiting_review',
      'awaiting_supervisor',
      'awaiting_user',
    ].includes(t.status)
  )
    actions.append(button('Pause', () => mutate('work_control', {taskId: t.id, action: 'pause'})));
  if (['paused', 'stopped'].includes(t.status) || t.pauseRequested || t.stopRequested)
    actions.append(button('Resume', () => mutate('work_control', {taskId: t.id, action: 'resume'})));
  if (!['accepted', 'partial', 'cancelled', 'failed', 'stopped'].includes(t.status))
    actions.append(
      button(t.stopRequested ? 'Stop requested' : 'Stop', () =>
        mutate('work_control', {taskId: t.id, action: 'stop'}),
      ),
    );
  if (t.status === 'uncertain' && t.spec.kind === 'research' && t.spec.actor === 'deepseek')
    actions.append(button('Reconcile research', () => mutate('research_reconcile', {taskId: t.id})));
  if (t.status === 'stopped' && t.executionActor === 'codex' && t.spec.kind === 'coding') {
    const reason = element('input', {
      'aria-label': 'Partial release reason',
      placeholder: 'Confirm editing stopped and explain the partial result',
    });
    actions.append(
      element(
        'p',
        {className: 'muted'},
        'Releasing preserves the files and retires this goal coding checkout. Continue in a separately approved goal.',
      ),
      reason,
      button('Preserve partial and release', () => {
        if (!reason.value.trim()) throw Error('Confirm stopped editing and describe the partial result.');
        return mutate('native_release', {taskId: t.id, reason: reason.value});
      }),
    );
  }
  if (nativeAllowed && t.status === 'codex_ready')
    actions.append(
      button(
        'Start Codex',
        () =>
          mutate(
            t.spec.kind === 'coding'
              ? 'native_start'
              : t.spec.kind === 'research'
                ? 'research_start'
                : 'native_text_start',
            {taskId: t.id},
          ),
        true,
      ),
    );
  if (nativeAllowed && t.status === 'codex_active' && t.spec.kind !== 'research') {
    const summary = element('textarea', {
      rows: 2,
      'aria-label': 'Native result summary',
      placeholder: 'Describe the completed native work and verification.',
    });
    actions.append(
      summary,
      button(
        'Finish native work',
        () => {
          if (!summary.value.trim()) throw Error('Describe the verified result first.');
          return mutate(t.spec.kind === 'coding' ? 'native_finish' : 'native_text_finish', {
            taskId: t.id,
            ...(t.spec.kind === 'coding' ? {summary: summary.value} : {content: summary.value}),
          });
        },
        true,
      ),
    );
  }
  if (
    nativeAllowed &&
    t.spec.actor === 'deepseek' &&
    t.spec.kind === 'coding' &&
    !t.owner &&
    ['blocked', 'stopped', 'awaiting_review', 'ready_to_integrate'].includes(t.status)
  ) {
    const reason = element('input', {
      'aria-label': 'Takeover reason',
      placeholder: 'Why should Codex take over?',
    });
    actions.append(
      element(
        'details',
        {},
        element('summary', {}, 'Transfer to Codex'),
        reason,
        button('Take over saved work', () => {
          if (!reason.value.trim()) throw Error('Give the reason for this takeover.');
          return mutate('task_takeover', {taskId: t.id, reason: reason.value});
        }),
      ),
    );
  }
  return actions;
}
function taskRow(t) {
  const row = element(
    'article',
    {className: 'task-row', 'data-task-id': t.id},
    element('h3', {}, t.spec.objective),
    element(
      'div',
      {className: 'meta'},
      pill(
        t.status,
        t.status === 'accepted' ? 'good' : t.status === 'blocked' || t.status === 'uncertain' ? 'warn' : '',
      ),
      `${t.executionActor ?? t.spec.actor} · ${t.priority ?? t.spec.priority} priority`,
    ),
    element(
      'small',
      {},
      `${t.attempts}/${t.spec.limits.attempts} attempts · ${t.spent.model}/${t.spec.limits.modelCalls} DeepSeek calls · ${t.reviews}/${t.spec.limits.reviews} reviews`,
    ),
  );
  if (t.deadline) row.append(element('small', {}, 'Deadline ' + new Date(t.deadline).toLocaleString()));
  if (t.spec.dependsOn.length)
    row.append(element('small', {}, `${t.spec.dependsOn.length} prerequisite assignment(s)`));
  if (t.reason) row.append(element('p', {className: 'muted'}, t.reason));
  row.append(actionsFor(t));
  for (const operation of (state.snapshot.operations ?? []).filter(
    o => o.taskId === t.id && o.status !== 'completed',
  )) {
    const detail = element(
      'div',
      {className: 'muted'},
      `${operation.name.replaceAll('_', ' ')} · ${operation.status}`,
      operation.error ? element('p', {}, operation.error) : null,
    );
    if (operation.status === 'retryable')
      detail.append(
        button('Retry saved operation', () =>
          mutate(operation.name, {...operation.input, idempotencyKey: operation.key}),
        ),
      );
    row.append(detail);
  }
  const detail = element('details', {}, element('summary', {}, 'Evidence and checkpoint'));
  detail.addEventListener('toggle', async () => {
    if (detail.open && !detail.dataset.loaded) {
      try {
        const evidence = await api('task_evidence', {taskId: t.id}),
          artifacts = await api('artifacts_list', {taskId: t.id});
        detail.append(element('pre', {}, evidence.text));
        for (const artifact of artifacts) {
          detail.append(
            element('small', {}, `${artifact.name} · ${artifact.bytes} bytes · SHA-256 ${artifact.sha256}`),
          );
          if (artifact.type === 'image/png')
            detail.append(
              element('img', {
                src: artifact.url,
                alt: 'Saved check artifact ' + artifact.name,
                loading: 'lazy',
              }),
            );
          else
            detail.append(
              button('Read ' + artifact.name, async () => {
                const response = await fetch(artifact.url);
                if (!response.ok) throw Error('Saved artifact could not be verified');
                detail.append(element('pre', {}, await response.text()));
              }),
            );
        }
        detail.dataset.loaded = 'true';
      } catch (error) {
        notice(error.message, true);
      }
    }
  });
  row.append(detail);
  if (!['accepted', 'partial', 'cancelled'].includes(t.status) && t.spec.kind !== 'learning') {
    const select = element(
      'select',
      {'aria-label': 'Priority for ' + t.spec.objective},
      ...['blocking', 'normal', 'background'].map(p => element('option', {value: p}, p)),
    );
    select.value = t.priority ?? t.spec.priority;
    const reason = element('input', {
        name: 'reason',
        required: true,
        placeholder: 'Why this priority?',
        'aria-label': 'Priority reason',
      }),
      form = element(
        'form',
        {
          onSubmit: async e => {
            e.preventDefault();
            await mutate('task_priority', {taskId: t.id, priority: select.value, reason: reason.value});
          },
        },
        element('label', {}, 'Priority', select),
        reason,
        element('button', {type: 'submit'}, 'Save priority'),
      );
    row.append(element('details', {}, element('summary', {}, 'Change priority'), form));
  }
  return row;
}
function assignmentForm(g) {
  const objective = element('textarea', {required: true, rows: 2, 'aria-label': 'Assignment outcome'}),
    kind = element(
      'select',
      {'aria-label': 'Assignment capability'},
      ...g.manifest.mode.capabilities
        .filter(x => x !== 'learning')
        .map(x => element('option', {value: x}, x)),
    ),
    actor = element(
      'select',
      {'aria-label': 'Assignment actor'},
      ...g.manifest.mode.actors.map(x => element('option', {value: x}, x)),
    );
  actor.value = g.manifest.mode.actors.includes('deepseek') ? 'deepseek' : 'codex';
  const acceptance = element('textarea', {required: true, rows: 2, 'aria-label': 'Assignment acceptance'}),
    submissionId = crypto.randomUUID();
  const form = element(
    'form',
    {
      onSubmit: async e => {
        e.preventDefault();
        try {
          await mutate('task_submit', {
            goalId: g.id,
            task: {
              submissionId,
              kind: kind.value,
              actor: actor.value,
              objective: objective.value,
              acceptance: acceptance.value.split('\n').filter(x => x.trim()),
            },
          });
        } catch (error) {
          notice(error.message, true);
        }
      },
    },
    element('label', {}, 'Assignment outcome', objective),
    element(
      'div',
      {className: 'form-row'},
      element('label', {}, 'Capability', kind),
      element('label', {}, 'Actor', actor),
    ),
    element('label', {}, 'Acceptance criteria', acceptance),
    element('button', {className: 'primary', type: 'submit'}, 'Queue assignment'),
  );
  return element('details', {}, element('summary', {}, 'Add an assignment'), form);
}
function questions(tasks) {
  const waiting = tasks.filter(t => ['awaiting_supervisor', 'awaiting_user'].includes(t.status));
  if (!waiting.length) return null;
  const box = element(
    'section',
    {className: 'attention'},
    element('h2', {}, 'A decision will move work forward.'),
  );
  for (const t of waiting) {
    const answer = element('textarea', {required: true, rows: 2, 'aria-label': 'Answer supervisor question'}),
      responder = t.status === 'awaiting_user' ? 'user' : 'codex';
    box.append(
      element(
        'article',
        {className: 'question'},
        element(
          'small',
          {},
          `${t.spec.objective} · ${responder === 'user' ? 'Needs your answer' : 'Supervisor question'}`,
        ),
        element('p', {}, t.questions.at(-1).text),
        element(
          'form',
          {
            onSubmit: async e => {
              e.preventDefault();
              try {
                await mutate('question_answer', {taskId: t.id, answer: answer.value, responder});
              } catch (error) {
                notice(error.message, true);
              }
            },
          },
          answer,
          element('button', {className: 'primary', type: 'submit'}, 'Send answer'),
        ),
      ),
    );
  }
  return box;
}
function reviewPanel(tasks) {
  const box = element('section', {className: 'panel'}, element('h2', {}, 'Review inbox')),
    pending = tasks.filter(t =>
      ['awaiting_review', 'awaiting_legacy_review', 'legacy_reviewing', 'ready_to_integrate'].includes(
        t.status,
      ),
    );
  if (!pending.length) box.append(element('p', {className: 'empty'}, 'No candidates waiting for review.'));
  for (const t of pending) {
    const row = taskRow(t);
    if (t.status === 'awaiting_review') {
      const feedback = element('textarea', {
        rows: 2,
        'aria-label': 'Review feedback',
        placeholder: 'What did you verify, or what should change?',
      });
      row.append(
        feedback,
        element(
          'div',
          {className: 'actions'},
          button(
            t.spec.kind === 'coding' ? 'Accept and integrate' : 'Accept',
            () => {
              if (!feedback.value.trim()) throw Error('Add the review evidence first.');
              return mutate(t.spec.kind === 'coding' ? 'task_integrate' : 'task_review', {
                taskId: t.id,
                feedback: feedback.value,
                ...(t.spec.kind === 'coding' ? {} : {decision: 'accept'}),
              });
            },
            true,
          ),
          button('Request revision', () => {
            if (!feedback.value.trim()) throw Error('Describe the focused correction first.');
            return mutate('task_review', {taskId: t.id, decision: 'revise', feedback: feedback.value});
          }),
        ),
      );
    }
    box.append(row);
  }
  return box;
}
function learningActions(lesson, g) {
  const actions = element('div', {className: 'actions'});
  if (lesson.status !== 'archived')
    actions.append(
      button('Archive', () =>
        mutate('learning_archive', {lessonId: lesson.id, reason: 'Archived by owner from dashboard'}),
      ),
    );
  const native = g.tasks.filter(
    t => t.spec.kind === 'learning' && t.executionActor === 'codex' && t.status === 'codex_active',
  );
  if (lesson.status === 'candidate' && native.some(t => t.id === lesson.maintenanceId))
    actions.append(
      button('Run protected evaluation', () => mutate('learning_evaluate', {lessonId: lesson.id})),
      button('Activate evaluated procedure', () => mutate('learning_promote', {lessonId: lesson.id})),
    );
  const detail = element('details', {}, element('summary', {}, 'Propose a correction'));
  if (!native.length)
    detail.append(
      element(
        'p',
        {className: 'muted'},
        'Start a budgeted native learning assignment in this project to create a new correction candidate. The existing version and its evidence stay preserved.',
      ),
    );
  else {
    const task = element(
        'select',
        {'aria-label': 'Learning assignment'},
        ...native.map(t => element('option', {value: t.id}, t.spec.objective)),
      ),
      {family, ...values} = lesson.recipe,
      parameters = element('textarea', {rows: 3, 'aria-label': 'Correction parameters'}),
      rationale = element('input', {required: true, 'aria-label': 'Correction rationale'});
    parameters.value = JSON.stringify(values, null, 2);
    detail.append(
      element(
        'form',
        {
          onSubmit: async e => {
            e.preventDefault();
            try {
              await mutate('learning_correct', {
                lessonId: lesson.id,
                taskId: task.value,
                parameters: JSON.parse(parameters.value),
                rationale: rationale.value,
              });
            } catch (error) {
              notice(error.message, true);
            }
          },
        },
        element('label', {}, 'Budgeted assignment', task),
        element('label', {}, 'Recipe parameters', parameters),
        element('label', {}, 'Reason', rationale),
        element('button', {type: 'submit'}, 'Create correction candidate'),
      ),
    );
  }
  actions.append(detail);
  return actions;
}
async function renderLearning(g) {
  const root = $('#workspace'),
    data = await api('learning_get', {goalId: g.id});
  root.replaceChildren(
    element(
      'div',
      {className: 'goal-header'},
      element('h1', {}, 'Learning from verified work.'),
      element(
        'p',
        {className: 'muted'},
        'Observed outcomes, protected evaluations and versioned procedures. Running assignments keep their pinned versions.',
      ),
    ),
  );
  const panel = element('section', {className: 'panel'}, element('h2', {}, 'Managed procedures'));
  if (!data.lesson.length)
    panel.append(
      element('p', {className: 'empty'}, 'No procedure candidates yet. Outcomes are still being captured.'),
    );
  for (const lesson of data.lesson) {
    const evaluation = data.evaluation.find(e => e.id === lesson.evaluationId),
      row = element(
        'article',
        {className: 'task-row', 'data-lesson-id': lesson.id},
        element('h3', {}, lesson.family.replaceAll('_', ' ') + ' · v' + lesson.version),
        pill(lesson.status),
        element('p', {}, lesson.content),
        element(
          'small',
          {},
          evaluation
            ? `${evaluation.cases.length} protected replay cases · ${evaluation.baseline.failures} baseline failures, ${evaluation.candidate.failures} candidate failures`
            : 'Not evaluated',
        ),
        element('small', {}, 'Replay results do not establish broad model performance gains.'),
      );
    const actions = element('div', {className: 'actions'});
    if (lesson.status === 'active')
      actions.append(
        button('Disable', () =>
          mutate('learning_quarantine', {lessonId: lesson.id, reason: 'Disabled by owner from dashboard'}),
        ),
        button('Roll back', () => mutate('learning_rollback', {lessonId: lesson.id})),
      );
    row.append(
      actions,
      learningActions(lesson, g),
      element(
        'details',
        {},
        element('summary', {}, 'Evidence and applicability'),
        element(
          'pre',
          {},
          JSON.stringify(
            {evidence: lesson.evidence, applicability: lesson.applicability, evaluation},
            null,
            2,
          ),
        ),
      ),
    );
    panel.append(row);
  }
  root.append(
    panel,
    element(
      'section',
      {className: 'panel'},
      element('h2', {}, 'Observed outcomes'),
      element('p', {className: 'muted'}, `${data.outcome.length} recent observations for this project.`),
      element('pre', {}, JSON.stringify(data.outcome.slice(-10), null, 2)),
    ),
  );
}
function render() {
  const g = state.goals.find(g => g.id === state.selected),
    root = $('#workspace');
  document.querySelectorAll('[data-view]').forEach(b => {
    if (b.dataset.view === state.view) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  if (!g) {
    root.replaceChildren(
      element(
        'section',
        {className: 'panel'},
        element('h1', {}, 'Your work, moving forward.'),
        element(
          'p',
          {className: 'muted'},
          'Approve a clear outcome and let Codex and DeepSeek coordinate within its scope. Saved results, questions and reviews will appear here.',
        ),
        button(
          'Prepare a goal',
          () => {
            $('#prepare').hidden = false;
            $('#goal-form textarea').focus();
          },
          true,
        ),
      ),
    );
    return;
  }
  if (state.view === 'learning') {
    renderLearning(g).catch(e => notice(e.message, true));
    return;
  }
  if (state.view === 'notifications') {
    const panel = element(
      'section',
      {className: 'panel'},
      element('h1', {}, 'What needs your attention.'),
      element(
        'p',
        {className: 'muted'},
        'Useful results, blockers, decisions and completion. Unchanged state stays quiet. This inbox is local to the harness.',
      ),
    );
    const notifications = state.snapshot.notifications ?? [];
    if (!notifications.length)
      panel.append(
        element('p', {className: 'empty'}, 'You are caught up. Saved work and its history remain available.'),
      );
    for (const n of notifications)
      panel.append(
        element(
          'article',
          {className: 'task-row', 'data-notice-id': n.id},
          element('div', {className: 'meta'}, pill(n.kind), new Date(n.at).toLocaleString()),
          element('h2', {}, n.title),
          element('p', {}, n.objective),
          element(
            'div',
            {className: 'actions'},
            button('Open work', () => {
              state.selected = n.goalId;
              state.view = 'work';
              render();
            }),
            button('Mark read', () => mutate('notification_ack', {notificationId: n.id})),
          ),
        ),
      );
    root.replaceChildren(panel);
    return;
  }
  if (state.view === 'activity') {
    const panel = element('section', {className: 'panel'}, element('h1', {}, 'Execution history'));
    for (const event of (state.snapshot.events ?? [])
      .filter(e => e.goal_id === g.id)
      .slice(-100)
      .reverse())
      panel.append(
        element(
          'article',
          {className: 'activity'},
          element('small', {}, new Date(event.at).toLocaleTimeString()),
          element(
            'div',
            {},
            element('p', {}, event.type.replaceAll('.', ' / ')),
            element('small', {}, JSON.stringify(event.data).slice(0, 500)),
          ),
        ),
      );
    root.replaceChildren(panel);
    return;
  }
  const tasks = g.tasks,
    spent = tasks.reduce((n, t) => n + t.spent.model, 0),
    header = element(
      'section',
      {className: 'goal-header'},
      element(
        'div',
        {className: 'meta'},
        pill((labels[g.manifest.mode.id] ?? g.manifest.mode.id) + ' · v' + g.manifest.mode.version, 'mode'),
        pill(g.status),
        g.manifest.environment === 'fixture'
          ? pill('Fixture environment · simulated providers', 'warn')
          : null,
      ),
      element('h1', {}, g.manifest.objective),
      element('p', {className: 'muted'}, g.manifest.acceptance.join(' · ')),
      element(
        'div',
        {className: 'meta'},
        element(
          'span',
          {},
          `${tasks.length}/${g.manifest.limits.maxTasks} assignments · ${spent} DeepSeek calls · ${g.reviewerRuns.length}/${g.manifest.limits.reviewAgentRuns} optional reviewers`,
        ),
        g.deadline ? element('span', {}, 'Deadline ' + new Date(g.deadline).toLocaleString()) : null,
      ),
    );
  if (g.status === 'active')
    header.append(
      element(
        'div',
        {className: 'actions goal-controls'},
        button('Pause goal', () => mutate('work_control', {goalId: g.id, action: 'pause'})),
        button('Stop goal', () => mutate('work_control', {goalId: g.id, action: 'stop'})),
      ),
    );
  else if (['paused', 'stopped'].includes(g.status))
    header.append(button('Resume goal', () => mutate('work_control', {goalId: g.id, action: 'resume'})));
  header.append(scopeDetails(g));
  const execution = element(
      'section',
      {className: 'panel'},
      element(
        'div',
        {className: 'section-head'},
        element('h2', {}, 'Execution queue'),
        element('small', {}, 'One DeepSeek assignment at a time'),
      ),
    ),
    queued = tasks.filter(
      t =>
        ![
          'awaiting_review',
          'awaiting_legacy_review',
          'legacy_reviewing',
          'ready_to_integrate',
          'awaiting_supervisor',
          'awaiting_user',
        ].includes(t.status),
    );
  if (!queued.length) execution.append(element('p', {className: 'empty'}, 'No execution work queued.'));
  for (const t of queued) execution.append(taskRow(t));
  if (g.status === 'active') execution.append(assignmentForm(g));
  const q = questions(tasks),
    right = element('aside', {}, q, reviewPanel(tasks));
  root.replaceChildren(header, element('div', {className: 'layout'}, execution, right));
}
function editingDraft() {
  return (
    document.activeElement?.matches('textarea,input,select') ||
    document.querySelector('#workspace details[open] form')
  );
}
async function refresh(force = false) {
  if (!force && editingDraft()) return;
  try {
    const snapshot = await api('goal_get', {view: 'snapshot'});
    if (!force && editingDraft()) return;
    state.snapshot = snapshot;
    state.goals = snapshot.goals;
    state.selected ??= state.goals[0]?.id;
    const notifications = document.querySelector('[data-view=notifications]');
    notifications.textContent =
      'Notifications' + (snapshot.notifications?.length ? ' · ' + snapshot.notifications.length : '');
    const modeSelect = $('#mode-select'),
      selectedMode = modeSelect.value,
      modes = new Map();
    for (const mode of snapshot.registry.modes)
      if (!modes.has(mode.id) || modes.get(mode.id).version < mode.version) modes.set(mode.id, mode);
    modeSelect.replaceChildren(
      ...[...modes.values()].map(m =>
        element('option', {value: m.id}, (labels[m.id] ?? m.id) + ' · v' + m.version),
      ),
    );
    if (modes.has(selectedMode)) modeSelect.value = selectedMode;
    const select = $('#goal-select');
    select.replaceChildren(...state.goals.map(g => element('option', {value: g.id}, g.manifest.objective)));
    if (!state.goals.length) select.append(element('option', {}, 'No goals yet'));
    select.value = state.selected ?? '';
    render();
    $('#connection').textContent = 'Coordinator connected';
  } catch (error) {
    $('#connection').textContent = 'Connection interrupted';
    notice(error.message + ' Saved work remains on disk.', true);
  }
}
$('#goal-select').addEventListener('change', e => {
  state.selected = e.target.value;
  render();
});
$('#refresh').addEventListener('click', () => refresh(true));
document.querySelectorAll('[data-view]').forEach(b =>
  b.addEventListener('click', () => {
    state.view = b.dataset.view;
    render();
  }),
);
$('#new-goal').addEventListener('click', () => {
  $('#prepare').hidden = false;
  $('#goal-form textarea').focus();
});
$('#cancel-goal').addEventListener('click', () => {
  $('#prepare').hidden = true;
});
$('#goal-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget,
    data = new FormData(form);
  form.dataset.submissionId ??= crypto.randomUUID();
  try {
    const manifest = {
        submissionId: form.dataset.submissionId,
        objective: data.get('objective'),
        acceptance: data
          .get('acceptance')
          .split('\n')
          .filter(x => x.trim()),
        mode: data.get('mode'),
        project: data.get('project').trim() ? JSON.parse(data.get('project')) : null,
        scope: {
          includeDomains: data
            .get('domains')
            .split(',')
            .map(x => x.trim())
            .filter(Boolean),
          seedUrls: data
            .get('urls')
            .split('\n')
            .map(x => x.trim())
            .filter(Boolean),
        },
        limits: {hours: Number(data.get('hours')), maxTasks: Number(data.get('maxTasks'))},
      },
      g = await api('goal_prepare', {manifest}, true);
    $('#approval').replaceChildren(
      element('h3', {}, 'Review the exact goal'),
      element('pre', {}, JSON.stringify({manifest: g.manifest, approvalHash: g.hash}, null, 2)),
      button(
        'Approve and activate',
        async () => {
          await mutate('goal_activate', {goalId: g.id, hash: g.hash});
          state.selected = g.id;
          $('#prepare').hidden = true;
          form.reset();
          delete form.dataset.submissionId;
          await refresh(true);
        },
        true,
      ),
    );
    await refresh(true);
  } catch (error) {
    notice(error.message, true);
  }
});
(async () => {
  try {
    const session = await fetch('/api/session').then(r => r.json());
    if (!session.authenticated) {
      location.assign('/login');
      return;
    }
    state.csrf = session.csrf;
    await refresh(true);
    setInterval(() => refresh(), 3000);
  } catch (error) {
    notice(error.message, true);
  }
})();
