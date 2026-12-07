// @ts-check
import {summarizeOutcomes} from './aggregate.mjs';

// Job scorecard (roadmap R21). One row per coding job, built only from saved
// task records, events and the request ledger. Numbers that Mosaic cannot see,
// such as the coding app's own token use, are reported as not recorded rather
// than estimated.

const reviewTypes = new Set(['task.reviewed', 'task.legacy_reviewed']);
const isCount = n => Number.isSafeInteger(n) && n >= 0;

function tokens(value, names) {
  if (!value || typeof value !== 'object') return null;
  for (const name of names) if (isCount(value[name])) return value[name];
  return null;
}

/** Token use for one kind of request, with how many requests reported it. */
function usage(rows, kind) {
  const done = rows.filter(row => row?.kind === kind && row.status === 'completed');
  let input = 0,
    output = 0,
    known = 0;
  for (const row of done) {
    const raw = row.data?.result?.usage;
    const i = tokens(raw, ['prompt_tokens', 'input_tokens', 'inputTokens']),
      o = tokens(raw, ['completion_tokens', 'output_tokens', 'outputTokens']);
    if (i === null || o === null) continue;
    input += i;
    output += o;
    known++;
  }
  return {
    requests: done.length,
    requestsWithUsage: known,
    inputTokens: known ? input : null,
    outputTokens: known ? output : null,
  };
}

/**
 * Reviewer/host-side tokens from saved evidence only.
 * API review can report usage on the request ledger; host/coding-app review never does.
 */
function reviewerHostUsage(apiReview, appReviews) {
  if (apiReview.requests > 0) {
    const known = apiReview.inputTokens !== null && apiReview.outputTokens !== null;
    return {
      source: 'api',
      requests: apiReview.requests,
      requestsWithUsage: apiReview.requestsWithUsage,
      inputTokens: apiReview.inputTokens,
      outputTokens: apiReview.outputTokens,
      tokens: known ? apiReview.inputTokens + apiReview.outputTokens : null,
      reason: known ? null : 'usage_not_recorded',
      hostReviews: appReviews,
    };
  }
  if (appReviews > 0) {
    return {
      source: 'host',
      requests: 0,
      requestsWithUsage: 0,
      inputTokens: null,
      outputTokens: null,
      tokens: null,
      reason: 'not_reported_by_the_coding_app',
      hostReviews: appReviews,
    };
  }
  return {
    source: null,
    requests: 0,
    requestsWithUsage: 0,
    inputTokens: null,
    outputTokens: null,
    tokens: null,
    reason: 'no_review_yet',
    hostReviews: 0,
  };
}

function jobRow(task, events, requests, timing, outcome) {
  const history = events.filter(e => e.task_id === task.id).sort((a, b) => a.seq - b.seq);
  const reviews = history
    .filter(e => reviewTypes.has(e.type) && typeof e.data?.decision === 'string')
    .map(e => ({
      decision: e.data.decision,
      source: e.data.source ?? (e.type === 'task.legacy_reviewed' ? 'api' : 'host'),
    }));
  const checkFailures = history.filter(e => e.type === 'checks.failed').length;
  const protocolFailures = history.filter(e => e.type === 'attempt.protocol_failed').length;
  const firstResult = history.find(e => e.type === 'task.result' || e.type === 'task.native_finished');
  const firstCheckFailure = history.find(e => e.type === 'checks.failed');
  const finished = Boolean(firstResult);
  // Checks passed on the first try when the first submitted result came before any check failure.
  const checksFirstTry = finished ? !firstCheckFailure || firstCheckFailure.seq > firstResult.seq : null;
  const reviewFirstTry = reviews.length ? reviews[0].decision === 'accept' : null;
  const revisions = reviews.filter(r => r.decision === 'revise').length;
  const worker = usage(requests, 'model'),
    apiReview = usage(requests, 'apiReview');
  const nativeImplementation =
    task.spec?.actor === 'codex' || history.some(e => e.type === 'task.native_started');
  const appReviews = reviews.filter(r => r.source === 'host').length;
  // The worker got stuck and the coding app (the frontier model) took over its saved work.
  const takeover = history.find(e => e.type === 'task.taken_over');
  const commit = task.integration?.commit ?? null;
  const elapsedMs = isCount(timing?.wallElapsedMs) ? timing.wallElapsedMs : null;
  return {
    id: task.id,
    goalId: task.goalId,
    objective: typeof task.spec?.objective === 'string' ? task.spec.objective.slice(0, 200) : null,
    status: task.status ?? null,
    landed: typeof commit === 'string',
    commit,
    elapsedMs,
    elapsedReason: elapsedMs === null ? (timing?.reason ?? 'timing_not_recorded') : null,
    implementedBy: nativeImplementation ? 'coding_app' : task.spec?.actor ? 'worker' : null,
    workerId: outcome?.worker?.providerId ?? null,
    takenOver: takeover
      ? {reason: typeof takeover.data?.reason === 'string' ? takeover.data.reason.slice(0, 200) : null}
      : null,
    attempts: isCount(task.attempts) ? task.attempts : null,
    firstTry: {
      checksPassed: checksFirstTry,
      reviewAccepted: reviewFirstTry,
      // Both on the first try, with no fix round in between.
      clean: checksFirstTry === null || reviewFirstTry === null ? null : checksFirstTry && reviewFirstTry,
    },
    fixRounds: checkFailures + revisions,
    checkFailures,
    protocolFailures,
    reviews: {
      total: reviews.length,
      revisions,
      inCodingApp: appReviews,
      throughApi: reviews.length - appReviews,
    },
    usage: {
      worker,
      apiReview,
      reviewerHost: reviewerHostUsage(apiReview, appReviews),
      // The coding app does not report its token use to Mosaic.
      codingApp: {
        implemented: nativeImplementation,
        reviews: appReviews,
        tokens: null,
        reason: 'not_reported_by_the_coding_app',
      },
      plainAppEstimate: {tokens: null, reason: 'not_measured'},
    },
  };
}

function rate(rows, pick) {
  const known = rows.map(pick).filter(v => typeof v === 'boolean');
  return {yes: known.filter(Boolean).length, of: known.length};
}

/** Build scorecards for the coding jobs in an outcome snapshot. */
export function buildScorecard(snapshot) {
  const report = summarizeOutcomes(snapshot);
  const timing = new Map(report.timing.tasks.map(row => [row.id, row]));
  const outcomes = new Map(report.tasks.map(row => [row.id, row]));
  const events = Array.isArray(snapshot.events) ? snapshot.events : [];
  const requests = Array.isArray(snapshot.requests) ? snapshot.requests : [];
  const jobs = (Array.isArray(snapshot.tasks) ? snapshot.tasks : [])
    .filter(task => task?.spec?.kind === 'coding')
    .map(task =>
      jobRow(
        task,
        events,
        requests.filter(row => row?.task_id === task.id),
        timing.get(task.id),
        outcomes.get(task.id),
      ),
    );
  // Takeovers against the approved limit (R25), for goals whose plan sets one.
  const goalOf = new Map(jobs.map(job => [job.id, job.goalId]));
  const takeoverLimits = (Array.isArray(snapshot.goals) ? snapshot.goals : [])
    .filter(goal => Number.isInteger(goal?.manifest?.limits?.takeovers))
    .map(goal => ({
      goalId: goal.id,
      used: events.filter(e => e.type === 'task.taken_over' && goalOf.get(e.task_id) === goal.id).length,
      allowed: goal.manifest.limits.takeovers,
    }));
  const sum = (pick, key) => {
    const values = jobs.map(pick).filter(v => v[key] !== null);
    return values.length ? values.reduce((total, v) => total + v[key], 0) : null;
  };
  return {
    generatedAt: report.generatedAt,
    jobs,
    totals: {
      jobs: jobs.length,
      landed: jobs.filter(j => j.landed).length,
      takenOver: jobs.filter(j => j.takenOver).length,
      takeoverLimits,
      checksPassedFirstTry: rate(jobs, j => j.firstTry.checksPassed),
      reviewAcceptedFirstTry: rate(jobs, j => j.firstTry.reviewAccepted),
      cleanFirstTry: rate(jobs, j => j.firstTry.clean),
      fixRounds: jobs.reduce((total, j) => total + j.fixRounds, 0),
      workerInputTokens: sum(j => j.usage.worker, 'inputTokens'),
      workerOutputTokens: sum(j => j.usage.worker, 'outputTokens'),
      apiReviewInputTokens: sum(j => j.usage.apiReview, 'inputTokens'),
      apiReviewOutputTokens: sum(j => j.usage.apiReview, 'outputTokens'),
      reviewerHostInputTokens: sum(j => j.usage.reviewerHost, 'inputTokens'),
      reviewerHostOutputTokens: sum(j => j.usage.reviewerHost, 'outputTokens'),
      codingAppTokens: null,
      codingAppTokensReason: 'not_reported_by_the_coding_app',
    },
    limitations: [
      'Coding-app (frontier) token use is not reported to Mosaic, so the scorecard counts how often the app implemented or reviewed instead.',
      'Reviewer/host tokens come from API-review request usage when the provider reported it; host reviews have no token ledger.',
      'No estimate is made for doing the job in the plain coding app; that needs a measured comparison.',
      'Worker token totals include only requests whose provider reported usage.',
    ],
    coverageComplete: report.coverage?.complete !== false,
  };
}

const minutes = ms =>
  ms === null ? 'unknown' : ms < 60000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60000)} min`;
const yesNo = value => (value === null ? 'not yet' : value ? 'yes' : 'no');
const tokenText = u =>
  u.requests === 0
    ? 'none'
    : u.inputTokens === null
      ? `${u.requests} request${u.requests === 1 ? '' : 's'}, tokens not reported`
      : `${u.inputTokens + u.outputTokens} tokens (${u.inputTokens} in, ${u.outputTokens} out) over ${u.requests} request${u.requests === 1 ? '' : 's'}` +
        (u.requestsWithUsage < u.requests ? `, ${u.requests - u.requestsWithUsage} not reported` : '');

function reviewerHostText(u) {
  if (u.reason === 'no_review_yet') return 'no review yet';
  if (u.reason === 'not_reported_by_the_coding_app') return 'not reported by the coding app';
  if (u.source === 'api')
    return (
      tokenText(u) +
      (u.hostReviews
        ? `; ${u.hostReviews} coding-app review${u.hostReviews === 1 ? '' : 's'} not metered`
        : '')
    );
  return 'unknown';
}

function wallClockText(job) {
  if (job.elapsedMs !== null) return `wall-clock ${minutes(job.elapsedMs)}`;
  return `wall-clock unknown${job.elapsedReason ? ` (${job.elapsedReason})` : ''}`;
}

/** Plain-words scorecard for the terminal and chat. */
export function renderScorecard(card) {
  if (!card.jobs.length) return 'No coding jobs yet.\n';
  const t = card.totals;
  const lines = [
    'Mosaic job scorecard',
    `${t.jobs} job${t.jobs === 1 ? '' : 's'} · ${t.landed} landed${t.takenOver ? ` · ${t.takenOver} taken over by your coding app` : ''} · checks passed first try ${t.checksPassedFirstTry.yes}/${t.checksPassedFirstTry.of} · review accepted first try ${t.reviewAcceptedFirstTry.yes}/${t.reviewAcceptedFirstTry.of} · ${t.fixRounds} fix round${t.fixRounds === 1 ? '' : 's'}`,
  ];
  for (const limit of t.takeoverLimits ?? [])
    lines.push(
      `Takeovers ${limit.used} of ${limit.allowed} allowed` +
        (t.takeoverLimits.length > 1 ? ` in goal ${limit.goalId}` : ''),
    );
  lines.push('');
  for (const job of card.jobs) {
    lines.push(`${job.objective ?? job.id} [${job.id}]`);
    lines.push(
      `  ${job.landed ? `Landed ${job.commit.slice(0, 12)}` : job.status} · ${wallClockText(job)} · done by ${job.takenOver ? `${job.workerId ? `worker ${job.workerId}` : 'a worker'}, then your coding app took over` : job.implementedBy === 'coding_app' ? 'your coding app' : job.workerId ? `worker ${job.workerId}` : 'a worker'}`,
    );
    if (job.takenOver?.reason) lines.push(`  Why it took over: ${job.takenOver.reason}`);
    lines.push(
      `  First try: checks ${yesNo(job.firstTry.checksPassed)}, review ${yesNo(job.firstTry.reviewAccepted)}, both ${yesNo(job.firstTry.clean)} · fix rounds ${job.fixRounds} (${job.checkFailures} check, ${job.reviews.revisions} review)`,
    );
    lines.push(`  Worker usage: ${tokenText(job.usage.worker)}`);
    lines.push(`  Reviewer/host: ${reviewerHostText(job.usage.reviewerHost)}`);
    const app = job.usage.codingApp;
    lines.push(
      `  Coding app: ${app.implemented ? 'implemented' : 'did not implement'}, ${app.reviews} review${app.reviews === 1 ? '' : 's'} (its token use is not reported to Mosaic)`,
    );
  }
  lines.push('', ...card.limitations.map(text => '· ' + text));
  if (!card.coverageComplete)
    lines.push('· Some saved evidence was outside this page, so counts may be partial.');
  return lines.join('\n') + '\n';
}
