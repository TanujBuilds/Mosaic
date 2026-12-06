// @ts-check
import {isOvernightV2} from './overnight.mjs';

const roleDescriptions = {
  collaborative:
    'Main Codex plans and supervises. Codex and DeepSeek may implement, and Main Codex reviews the evidence before integration.',
  deepseek_only: 'DeepSeek plans and implements. Protected checks govern acceptance.',
  codex_only:
    'Codex plans and implements. Main Codex reviews the protected check evidence before integration.',
  overnight_review:
    'DeepSeek plans and implements. The coordinator calls Codex for bounded independent review after the protected checks pass.',
};

function display(value, limit) {
  const safe = value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*/gi, '[redacted]')
    .replace(/\b(https?:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(
      /\b(?:bearer\s+|(?:password|passphrase|secret|token|api[_-]?key)["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '[redacted]',
    )
    .replace(
      /\b(?:gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|sk-[a-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b/gi,
      '[redacted]',
    )
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .trim();
  return safe.length > limit ? `${safe.slice(0, limit - 1)}…` : safe;
}

const list = values => values.slice(0, 8).map(value => display(value, 140));

/** The approved split (R33) in owner terms: which pieces, and who takes each one. */
export function planSummary(manifest) {
  if (!manifest.plan) return null;
  const pool = manifest.providerPolicy?.workers ?? [];
  const checks = manifest.project.checks.map(check => check.id),
    reads = manifest.project.readPaths;
  // The plan width when it sets one, otherwise the goal's own limit, never above the piece count.
  const width = Math.min(
    manifest.plan.width ?? manifest.providerPolicy?.maxConcurrentTasks ?? 1,
    manifest.plan.pieces.length,
  );
  return {
    width,
    pieces: manifest.plan.pieces.map(piece => {
      const profile = pool.find(worker => worker.id === piece.worker);
      const skips = piece.checkIds ? checks.filter(id => !piece.checkIds.includes(id)) : [];
      const sameReads =
        piece.readPaths.length === reads.length && piece.readPaths.every(scope => reads.includes(scope));
      return {
        key: piece.key,
        objective: display(piece.objective, 200),
        worker:
          piece.worker === 'coding_app'
            ? 'your coding app'
            : display(profile?.displayName ?? piece.worker, 120),
        ...(piece.worker === 'coding_app' ? {} : {workerId: piece.worker}),
        writePaths: list(piece.writePaths),
        writePathCount: piece.writePaths.length,
        // Say when a piece reads less than the project or skips approved checks.
        ...(sameReads ? {} : {readPaths: list(piece.readPaths), readPathCount: piece.readPaths.length}),
        ...(skips.length ? {checks: list(piece.checkIds), skippedChecks: list(skips)} : {}),
        ...(piece.dependsOnKeys.length ? {after: piece.dependsOnKeys} : {}),
      };
    }),
  };
}

export const widthLine = width => `Runs up to ${width} piece${width === 1 ? '' : 's'} at once`;

const paths = (shown, total) =>
  shown.join(', ') + (total > shown.length ? ` and ${total - shown.length} more` : '');

/** One line per piece (the piece, then its worker, then its files), then how many run at once. Empty without a plan. */
export function splitLines(plan) {
  if (!plan?.pieces?.length) return [];
  return [
    `Split you approve with this goal (${plan.pieces.length} piece${plan.pieces.length === 1 ? '' : 's'}):`,
    ...plan.pieces.map(
      (piece, index) =>
        `  ${index + 1}. ${piece.key}: ${piece.objective} · worker: ${piece.worker} · files: ` +
        paths(piece.writePaths, piece.writePathCount) +
        (piece.readPaths ? ` · reads: ${paths(piece.readPaths, piece.readPathCount)}` : '') +
        (piece.checks
          ? ` · checks: ${piece.checks.join(', ')} (skips ${piece.skippedChecks.join(', ')})`
          : '') +
        (piece.after ? ` · after ${piece.after.join(', ')}` : ''),
    ),
    widthLine(plan.width),
  ];
}

function reviewRoles({mode, reviewPolicy}) {
  if (!reviewPolicy || mode.review === 'checks') {
    return {
      reviewer: mode.review === 'checks' ? null : 'codex',
      description: roleDescriptions[mode.id],
    };
  }
  const api = reviewPolicy.source === 'api';
  const reviewerReference = api
    ? {
        id: display(reviewPolicy.reviewer.id, 120),
        revision: display(reviewPolicy.reviewer.revision, 80),
      }
    : undefined;
  const reviewer = api ? 'api' : reviewPolicy.hostId;
  const label = api
    ? `API reviewer ${reviewerReference.id} (revision ${reviewerReference.revision})`
    : `Approved host ${reviewer}`;
  const planning = {
    collaborative: 'Codex plans and supervises. Codex and DeepSeek may implement.',
    codex_only: 'Codex plans and implements.',
    overnight_review: 'DeepSeek plans and implements.',
  };
  return {
    reviewer,
    reviewSource: reviewPolicy.source,
    ...(api ? {reviewerReference} : {}),
    description: `${planning[mode.id]} After the protected checks pass, ${label} provides bounded independent review before integration. The approved fallback is to wait. Preparation does not verify the reviewer's model, inference or usage.`,
  };
}

export function assignmentSummary(manifest) {
  const {mode, project, limits, overnightPolicy} = manifest;
  const overnight = isOvernightV2(manifest);
  const codingDefaults = manifest.capabilities.find(capability => capability.id === 'coding').limits;
  const next = overnight
    ? 'Review the exact draft. With explicit authorization, run overnight_preflight before activating the same approval hash.'
    : manifest.plan
      ? 'Review the exact draft, including its split. Activate the saved approval hash only with explicit authorization. Activation creates one task per piece.'
      : 'Review the exact draft. Activate the saved approval hash only with explicit authorization.';
  return {
    objective: display(manifest.objective, 400),
    project: {
      repo: display(project.repo, 500),
      baseCommit: project.baseCommit,
      ...(project.originRepo ? {originRepo: display(project.originRepo, 500)} : {}),
    },
    mode: {id: mode.id, version: mode.version},
    roles: {
      planner: mode.planner,
      workers: mode.actors,
      review: mode.review,
      ...reviewRoles(manifest),
    },
    editablePaths: list(project.writePaths),
    editablePathCount: project.writePaths.length,
    checks: list(project.checks.map(check => check.id)),
    checkCount: project.checks.length,
    limits: {
      hours: limits.hours,
      maxTasks: limits.maxTasks,
      reviewAgentRuns: limits.reviewAgentRuns,
      ...(Number.isInteger(limits.takeovers) ? {takeovers: limits.takeovers} : {}),
      coding: {...codingDefaults, ...limits.taskLimits?.coding},
      ...(overnight
        ? {
            overnight: {
              maxBatches: overnightPolicy.maxBatches,
              maxExchanges: overnightPolicy.maxExchanges,
              maxCorrections: overnightPolicy.maxCorrections,
              reconnectMs: overnightPolicy.reconnectMs,
            },
          }
        : {}),
    },
    ...(manifest.plan ? {plan: planSummary(manifest)} : {}),
    providerVerification: 'unverified',
    next,
  };
}
