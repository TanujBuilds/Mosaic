const $ = id => document.getElementById(id),
  node = (tag, text, cls) => {
    const x = document.createElement(tag);
    if (text !== undefined) x.textContent = text;
    if (cls) x.className = cls;
    return x;
  };
let csrf = null,
  busy = false,
  refreshAgain = false,
  timelineGeneration = 0,
  loadingHistory = true,
  cursor = 0,
  hasMore = false,
  actor = localStorage.getItem('observer.actor') ?? '',
  goal = localStorage.getItem('observer.goal') ?? '',
  snapshot = null,
  goalOptions = new Map(),
  events = new Map();
const terminal = new Set(['accepted', 'failed', 'partial', 'cancelled']),
  active = new Set(['running', 'codex_active']),
  time = value =>
    value ? new Date(value).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'}) : 'Unknown',
  words = value => String(value ?? 'unknown').replaceAll('_', ' ');
async function call(name, input = {}) {
  const response = await fetch('/api/invoke', {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-csrf-token': csrf},
    body: JSON.stringify({name, input}),
  });
  if (response.status === 401) throw Error('Session expired. Reconnect at /login.');
  const result = await response.json();
  if (!response.ok) throw Error(result.error ?? 'Observer request failed');
  return result;
}
function preserve(element, render) {
  const saved = new Map(
    [...element.querySelectorAll('details[data-key]')].map(d => [
      d.dataset.key,
      [...d.children].filter(c => c.classList.contains('evidence')),
    ]),
  );
  const open = new Set([...element.querySelectorAll('details[open]')].map(d => d.dataset.key)),
    focused = document.activeElement?.dataset.focusKey,
    scroll = window.scrollY;
  render();
  for (const d of element.querySelectorAll('details')) {
    if (open.has(d.dataset.key)) d.open = true;
    const prior = saved.get(d.dataset.key);
    if (prior?.length) {
      for (const child of [...d.children].filter(c => c.classList.contains('evidence'))) child.remove();
      d.append(...prior);
    }
  }
  if (focused)
    element.querySelector('[data-focus-key="' + CSS.escape(focused) + '"]')?.focus({preventScroll: true});
  window.scrollTo({top: scroll, behavior: 'instant'});
}
function evidence(parent, reference) {
  const wrapper = node('div', undefined, 'evidence');
  parent.append(wrapper);
  parent = wrapper;
  const button = node('button', 'View saved evidence');
  button.dataset.focusKey = reference;
  const advanced = node('details'),
    rawLabel = node('summary', 'Raw saved evidence'),
    output = node('pre'),
    next = node('button', 'Next evidence window');
  rawLabel.dataset.focusKey = 'raw-' + reference;
  advanced.append(rawLabel, next, output);
  advanced.hidden = true;
  const errorNotice = node('p');
  errorNotice.setAttribute('role', 'alert');
  errorNotice.hidden = true;
  output.hidden = true;
  next.hidden = true;
  let offset = 0;
  async function load() {
    button.disabled = true;
    next.disabled = true;
    try {
      const value = await call('observer_evidence', {reference, start: offset, length: 8192});
      errorNotice.hidden = true;
      advanced.hidden = false;
      output.hidden = false;
      output.textContent =
        (value.partial ? 'Partial evidence · ' : 'Saved evidence · ') +
        value.provenance +
        '\n' +
        value.text +
        '\nSHA-256: ' +
        value.sha256;
      offset = value.nextStart;
      next.hidden = offset >= value.totalBytes;
    } catch (error) {
      errorNotice.hidden = false;
      errorNotice.textContent = error.message;
    } finally {
      button.disabled = false;
      next.disabled = false;
    }
  }
  button.addEventListener('click', () => {
    offset = 0;
    load();
  });
  next.addEventListener('click', load);
  parent.append(button, errorNotice, advanced);
}
function taskEntry(t) {
  const entry = node('div', undefined, 'entry'),
    details = node('details');
  details.dataset.key = 'task-' + t.id;
  const summary = node('summary');
  summary.dataset.focusKey = 'task-' + t.id;
  summary.append(node('strong', t.objective), node('span', words(t.status), 'state'));
  details.append(summary);
  const outcome = t.outcome;
  if (outcome) {
    const result = node('div', undefined, 'outcome');
    if (outcome.summary) result.append(node('p', outcome.summary));
    if (outcome.files.length) result.append(node('p', 'Changed files: ' + outcome.files.join(', ')));
    result.append(
      node(
        'p',
        outcome.checks
          ? outcome.checks.passed + ' of ' + outcome.checks.total + ' protected checks passed'
          : 'No check results recorded.',
      ),
    );
    result.append(node('p', outcome.review));
    if (outcome.integrated)
      result.append(
        node('p', 'Accepted and integrated' + (outcome.commit ? ' · ' + outcome.commit.slice(0, 8) : '')),
      );
    details.append(result);
  }
  details.append(
    node('p', t.lastActivity ?? 'No progress report available.', 'muted'),
    node(
      'small',
      (t.provenance === 'reported' ? 'Reported native progress' : 'Captured worker activity') +
        ' · ' +
        time(t.lastActivityAt),
    ),
  );
  const agent = snapshot.agents.find(a => a.taskId === t.id && a.actor === t.actor);
  if (agent?.stale)
    details.append(
      node(
        'p',
        terminal.has(t.status)
          ? 'Historical progress report; the saved outcome above is authoritative.'
          : 'Report is stale; current editing status is not verified.',
        terminal.has(t.status) ? 'muted' : 'stale',
      ),
    );
  details.append(
    node(
      'p',
      'Model: ' +
        (t.model.resolved ??
          (t.model.requested
            ? 'Requested ' + t.model.requested + '; unresolved'
            : 'Inherited / not observed')),
      'subtle',
    ),
    node(
      'p',
      'Deadline: ' +
        (t.deadline ? new Date(t.deadline).toLocaleString() : 'not activated') +
        ' · Requests spent: ' +
        (t.spent?.model ?? 0),
      'subtle',
    ),
  );
  if (t.actor === 'codex') details.append(node('small', 'Native token accounting unavailable.'));
  else
    details.append(
      node(
        'small',
        t.usage.reportedTokens === null
          ? 'Token usage unavailable.'
          : t.usage.reportedTokens +
              ' reported tokens; ' +
              t.usage.usageUnavailable +
              ' responses without usage.',
      ),
    );
  if (t.question) details.append(node('p', 'Question: ' + t.question.text));
  evidence(details, t.evidenceRef);
  const catalog = node('button', 'Find saved reports and images');
  catalog.dataset.focusKey = 'catalog-' + t.id;
  const saved = node('div', undefined, 'evidence');
  saved.append(catalog);
  catalog.addEventListener('click', async () => {
    catalog.disabled = true;
    try {
      const records = await call('observer_artifacts', {taskId: t.id});
      for (const record of records) {
        saved.append(
          node('p', record.name + ' · ' + record.bytes + ' bytes · SHA-256 ' + record.sha256, 'subtle'),
        );
        if (record.type === 'image/png' && /^\/api\/artifacts\/[a-f0-9]+$/.test(record.url)) {
          const image = node('img');
          image.alt = 'Saved screenshot: ' + record.name;
          image.src = record.url;
          image.loading = 'lazy';
          saved.append(image);
        } else evidence(saved, record.reference);
      }
      if (!records.length)
        saved.append(node('p', 'No allowlisted artifacts are saved for this task.', 'muted'));
    } catch (error) {
      saved.append(node('p', error.message, 'stale'));
    } finally {
      catalog.remove();
    }
  });
  details.append(saved);
  if (agent?.stale && !terminal.has(t.status))
    entry.append(node('p', 'Last native report is stale; editing status is unverified.', 'stale'));
  entry.append(
    details,
    node('p', t.lastActivity ?? 'No progress report available.', 'muted'),
    node(
      'small',
      (t.provenance === 'reported' ? 'Reported native progress' : 'Captured worker activity') +
        ' · ' +
        time(t.lastActivityAt),
    ),
  );
  return entry;
}
function renderPane(actorName) {
  const pane = $(actorName),
    tasks = snapshot.tasks.filter(t => t.actor === actorName && (!goal || t.goalId === goal)),
    head = node('div', undefined, 'pane-head');
  head.append(node('h2', actorName === 'codex' ? 'Codex' : 'DeepSeek'));
  const working =
    actorName === 'codex'
      ? snapshot.agents.filter(
          a =>
            a.actor === 'codex' &&
            (!goal || a.goalId === goal) &&
            a.lastReport?.status === 'running' &&
            !a.stale &&
            tasks.find(t => t.id === a.taskId)?.status === 'codex_active',
        ).length
      : tasks.filter(t => active.has(t.status)).length;
  head.append(
    node(
      'span',
      working +
        (actorName === 'codex'
          ? working === 1
            ? ' agent reported working'
            : ' agents reported working'
          : working === 1
            ? ' task executing'
            : ' tasks executing'),
      'tag',
    ),
  );
  preserve(pane, () => {
    pane.replaceChildren(head);
    if (actorName === 'codex')
      pane.append(node('p', 'Registered native agents · reported progress', 'subtle'));
    else pane.append(node('p', 'One global worker slot · captured activity', 'subtle'));
    const current = tasks.filter(t => !terminal.has(t.status));
    for (const t of current.slice(0, 20)) pane.append(taskEntry(t));
    if (!current.length) pane.append(node('p', 'No active assignments.', 'empty'));
    const completed = tasks.filter(t => terminal.has(t.status));
    if (completed.length) {
      const d = node('details');
      d.dataset.key = 'completed-' + actorName;
      d.append(node('summary', completed.length + ' saved outcomes'));
      for (const t of completed.slice(0, 20)) d.append(taskEntry(t));
      pane.append(d);
    }
    if (current.length > 20 || completed.length > 20)
      pane.append(
        node('p', 'Showing 20 current and 20 recent outcomes. Select a goal to narrow the view.', 'muted'),
      );
  });
}
function renderSnapshot(value) {
  snapshot = value;
  for (const g of value.goals) goalOptions.set(g.id, g);
  const listed = [...goalOptions.values()],
    select = $('goal'),
    ids = [...select.options].map(o => o.value).join('|'),
    next = ['', ...listed.map(g => g.id)].join('|');
  if (ids !== next) {
    select.replaceChildren(new Option('All goals', ''), ...listed.map(g => new Option(g.objective, g.id)));
  }
  select.value = goal;
  const selected = value.goals.find(g => g.id === goal);
  $('goal-meta').textContent = selected
    ? words(selected.mode) +
      ' · ' +
      selected.taskCount +
      ' of ' +
      selected.maxTasks +
      ' assignments · ' +
      words(selected.status)
    : value.goals.length + ' saved goals';
  $('environment').textContent = [
    value.goals.some(g => g.environment === 'fixture')
      ? 'Fixture environment included · illustrative test work is not a live pilot.'
      : '',
    value.overflow?.tasks ? 'Task overview is limited to 500 entries. Select a goal to narrow the view.' : '',
  ]
    .filter(Boolean)
    .join(' ');
  renderPane('codex');
  renderPane('deepseek');
  $('attention').replaceChildren();
  for (const item of value.attention.filter(t => !goal || t.goalId === goal)) {
    const p = node('p');
    p.append(
      node('strong', words(item.status) + ': '),
      document.createTextNode(item.objective + ' — ' + item.instruction),
    );
    $('attention').append(p);
  }
  if (!value.attention.some(t => !goal || t.goalId === goal))
    $('attention').append(
      node('p', 'No decisions waiting. Instructions and approvals stay in Codex.', 'muted'),
    );
}
function renderEvent(event) {
  const li = node('li');
  li.dataset.seq = event.seq;
  li.dataset.actor = event.actor ?? '';
  li.dataset.goal = event.goalId ?? '';
  const stamp = node('time', time(event.at));
  stamp.dateTime = new Date(event.at).toISOString();
  const line = node('span', undefined, 'line');
  line.append(node('i', undefined, 'dot ' + (event.actor === 'deepseek' ? 'ds' : '')));
  const content = node('div', undefined, 'event'),
    details = node('details');
  details.dataset.key = 'event-' + event.seq;
  const summary = node('summary', event.summary);
  summary.dataset.focusKey = 'event-' + event.seq;
  details.append(summary);
  const meta = node('div', undefined, 'meta');
  meta.append(
    node(
      'span',
      event.actor === 'codex' ? 'Codex' : event.actor === 'deepseek' ? 'DeepSeek' : 'Coordinator',
      'who ' + (event.actor === 'deepseek' ? 'ds' : ''),
    ),
    node('span', event.provenance + ' · ' + words(event.type)),
  );
  details.append(node('p', 'Event ' + event.seq + ' · ' + event.type, 'subtle'));
  for (const ref of event.artifactIds) evidence(details, ref);
  content.append(details, meta);
  li.append(stamp, line, content);
  return li;
}
function filter() {
  for (const li of $('events').children)
    li.hidden = !!((actor && li.dataset.actor !== actor) || (goal && li.dataset.goal !== goal));
  for (const b of document.querySelectorAll('button[data-actor]'))
    b.setAttribute('aria-pressed', String(b.dataset.actor === actor));
  $('timeline-state').textContent = events.size
    ? 'Saved history, oldest first. Expand a step for available evidence.'
    : loadingHistory
      ? 'Loading matching saved activity…'
      : hasMore
        ? 'Scanning saved activity…'
        : 'No saved matching activity.';
}
function resetTimeline() {
  loadingHistory = true;
  timelineGeneration++;
  cursor = 0;
  hasMore = false;
  events.clear();
  $('events').replaceChildren();
}
async function history() {
  const generation = timelineGeneration,
    page = await call('observer_timeline', {
      after: cursor,
      limit: 50,
      ...(goal ? {goalId: goal} : {}),
      ...(actor ? {actor} : {}),
    });
  if (generation !== timelineGeneration) return;
  for (const event of page.events)
    if (!events.has(event.seq)) {
      events.set(event.seq, event);
      $('events').append(renderEvent(event));
    }
  cursor = page.cursor;
  hasMore = page.hasMore;
  loadingHistory = false;
  $('more').hidden = !hasMore;
  filter();
}
async function refresh() {
  if (busy) {
    refreshAgain = true;
    return;
  }
  busy = true;
  $('refresh').disabled = true;
  try {
    const requestedGoal = goal;
    if (!snapshot && goal) renderSnapshot(await call('observer_snapshot'));
    const value = await call('observer_snapshot', requestedGoal ? {goalId: requestedGoal} : {});
    if (requestedGoal === goal) renderSnapshot(value);
    await history();
    $('connection').textContent = 'Connected · ' + time(Date.now());
    $('connection').className = 'tag';
  } catch (error) {
    $('connection').textContent = 'Disconnected · ' + error.message;
    $('connection').className = 'stale';
  } finally {
    busy = false;
    $('refresh').disabled = false;
    if (refreshAgain) {
      refreshAgain = false;
      queueMicrotask(refresh);
    }
  }
}
$('goal').addEventListener('change', () => {
  goal = $('goal').value;
  localStorage.setItem('observer.goal', goal);
  resetTimeline();
  refresh();
  filter();
});
for (const b of document.querySelectorAll('button[data-actor]'))
  b.addEventListener('click', () => {
    actor = b.dataset.actor;
    localStorage.setItem('observer.actor', actor);
    resetTimeline();
    refresh();
    filter();
  });
$('refresh').addEventListener('click', refresh);
$('more').addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  try {
    await history();
  } catch (error) {
    $('timeline-state').textContent = error.message;
  } finally {
    busy = false;
  }
});
(async () => {
  try {
    const response = await fetch('/api/session');
    if (!response.ok) {
      location.assign('/login');
      return;
    }
    csrf = (await response.json()).csrf;
    await refresh();
    setInterval(refresh, 3000);
  } catch (error) {
    $('connection').textContent = error.message;
  }
})();
