import {readTargetedProof} from './research-targeted-repair.mjs';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {mkdir, writeFile, readFile, lstat} from 'node:fs/promises';
import {
  verifyProposal,
  verifyReviewedReceipt,
  verifyAcceptedArtifacts,
  verifyReviewVerdict,
  verifyReserveAck,
  verifySubmitAck,
  verifyLocalAcceptance,
} from './research-review.mjs';
export {verifyProposal, verifyReviewedReceipt} from './research-review.mjs';
import {digest, normalizeTask} from './contracts.mjs';

const bridge = fileURLToPath(
  new URL('../../.agents/skills/deep-research/scripts/harness_rpc.py', import.meta.url),
);
const sha = s => createHash('sha256').update(s).digest('hex');
export class ResearchClient {
  constructor(config) {
    this.config = config;
  }
  async call(request, collectOutput) {
    const cfg = this.config,
      args = [
        '-B',
        bridge,
        ...(collectOutput
          ? ['--collect-output', collectOutput]
          : cfg.remoteConfig
            ? ['--remote-config', cfg.remoteConfig]
            : [
                '--data-dir',
                cfg.dataDir,
                ...(cfg.providerConfig ? ['--provider-config', cfg.providerConfig] : []),
              ]),
      ];
    return new Promise((resolve, reject) => {
      const child = spawn(cfg.python ?? 'python3', args, {
        env: {...process.env, PYTHONDONTWRITEBYTECODE: '1'},
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '',
        err = '',
        oversize = false;
      const timer = setTimeout(() => child.kill('SIGKILL'), 130000);
      child.stdout.on('data', b => {
        out += b;
        if (Buffer.byteLength(out) > 34 * 1024 * 1024) {
          oversize = true;
          child.kill('SIGKILL');
        }
      });
      child.stderr.on('data', b => {
        err = (err + b).slice(-4000);
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(request));
      child.once('error', e => {
        clearTimeout(timer);
        reject(e);
      });
      child.once('close', code => {
        clearTimeout(timer);
        try {
          if (oversize) throw Error('Research packet exceeds bound');
          const result = JSON.parse(out);
          if (code !== 0 || result.error) throw Error(result.error ?? err ?? 'Research bridge failed');
          resolve(result);
        } catch (e) {
          reject(
            new Error(
              e.message.replace(
                /https:\/\/login\.tailscale\.com\/a\/[A-Za-z0-9]+/g,
                '[SSH identity check required]',
              ),
            ),
          );
        }
      });
    });
  }
}
export class ResearchAdapter {
  constructor(worker, {rpc, collect} = {}) {
    this.worker = worker;
    const client = new ResearchClient(worker.config.research ?? {});
    this.rpc = rpc ?? (r => client.call(r));
    this.collect = collect ?? ((packet, output) => client.call(packet, output));
  }
  async step(task, owner) {
    const {c} = this.worker,
      cp = {...task.checkpoint},
      cfg = this.worker.config.research ?? {},
      g = c.store.get('goal', task.goalId);
    if (!cp.phase) {
      // Validate new dispatch against the approved goal; reserved manifests below replay verbatim.
      const spec = normalizeTask(task.spec, g.manifest);
      const manifest = {
        schema: 2,
        submission_id: task.id,
        question: task.spec.objective,
        mode: g.manifest.environment,
        scope: {
          seed_urls: task.spec.scope.seedUrls,
          include_domains: task.spec.scope.includeDomains,
          exclude_domains: task.spec.scope.excludeDomains,
        },
        limits: {
          seconds: task.spec.limits.seconds,
          searches: task.spec.limits.searches,
          downloads: task.spec.limits.downloads,
          model_calls: task.spec.limits.modelCalls,
        },
        not_after: Math.floor(task.deadline / 1000),
        collaboration: {
          supervisor: g.manifest.mode.actors.includes('codex') ? 'codex' : 'user',
          max_questions: task.spec.limits.questions,
        },
        ...(Object.hasOwn(spec, 'researchPolicy') ? {research_policy: spec.researchPolicy} : {}),
      };
      const prepared = await this.rpc({command: 'prepare_manifest', manifest});
      return c.boundary(
        task.id,
        {phase: 'submit', manifest: prepared.manifest, remoteHash: prepared.hash},
        owner,
      );
    }
    if (cp.phase === 'submit') {
      try {
        const remote = await this.rpc({
          command: 'submit',
          manifest: cp.manifest,
          approved_hash: cp.remoteHash,
        });
        return c.boundary(task.id, {...cp, phase: 'poll', remoteJobId: remote.id}, owner, {quiescent: false});
      } catch (e) {
        c.markUncertain(task.id, 'Ambiguous research submission: ' + e.message, owner);
        return c.getTask(task.id);
      }
    }
    if (cp.nextPollAt && c.now() < cp.nextPollAt) return {waiting: true, taskId: task.id};
    try {
      if (task.answers.length > (cp.answeredCount ?? 0)) {
        const answer = task.answers.at(-1);
        await this.rpc({
          command: 'answer',
          job: cp.remoteJobId,
          answer: answer.text,
          responder: answer.responder,
          question_id: cp.remoteQuestionId,
        });
        cp.answeredCount = task.answers.length;
      }
      let controlSent = null;
      if (task.stopRequested || task.pauseRequested || task.yieldRequested) {
        controlSent = task.stopRequested ? 'stop' : 'yield';
        await this.rpc({command: controlSent, job: cp.remoteJobId});
      }
      const pausedCursor = cp.remotePaused;
      const observe = async () => {
        const remote = await this.rpc({command: 'status', job: cp.remoteJobId});
        if (
          (remote.manifest_hash && remote.manifest_hash !== cp.remoteHash) ||
          (pausedCursor && (remote.id !== cp.remoteJobId || remote.manifest_hash !== cp.remoteHash))
        )
          throw Error('Research manifest identity mismatch');
        c.store.tx(() => {
          const current = c.owned(task.id, owner);
          for (const [kind, n] of Object.entries(remote.counters ?? {})) {
            if (n < (current.remoteSpent?.[kind] ?? 0)) throw Error('Remote counters decreased');
          }
          current.remoteSpent = remote.counters ?? {};
          c.store.put('task', current);
        });
        if (remote.execution?.status === 'uncertain')
          throw Error('Remote model request outcome is uncertain');
        return remote;
      };
      let remote = await observe();
      // A saved pause cursor records past contact, not the backend's current state.
      // Terminal work may have finished while this coordinator was unavailable.
      if (
        cp.remotePaused &&
        remote.quiescent &&
        !task.stopRequested &&
        !task.pauseRequested &&
        !task.yieldRequested
      ) {
        if (['suspended', 'stopped', 'blocked', 'failed'].includes(remote.status)) {
          // Controls/deadlines may have changed during the status RPC. Apply the
          // current quiescent boundary before authorizing any backend transition.
          const boundary = c.boundary(task.id, cp, owner);
          if (boundary.status !== 'running') return boundary;
          c.liveTask(boundary);
          try {
            await this.rpc({command: 'resume', job: cp.remoteJobId});
          } catch (error) {
            remote = await observe();
            if (!remote.quiescent || !['completed', 'partial'].includes(remote.status)) throw error;
          }
          if (!['completed', 'partial'].includes(remote.status)) remote = await observe();
        }
        if (remote.quiescent) {
          cp.remotePaused = false;
          c.store.tx(() => {
            const current = c.owned(task.id, owner);
            current.checkpoint = {...current.checkpoint, remotePaused: false};
            c.store.put('task', current);
          });
        }
      }
      // A control can also arrive while resume/status is in flight. Queued work
      // is runnable despite quiescence: suspend it remotely before releasing us.
      const current = c.owned(task.id, owner),
        goal = c.store.get('goal', current.goalId);
      const control =
        current.stopRequested || goal.status === 'stopped'
          ? 'stop'
          : current.pauseRequested || current.yieldRequested || goal.status === 'paused'
            ? 'yield'
            : null;
      if (control && control !== controlSent && ['queued', 'running'].includes(remote.status)) {
        await this.rpc({command: control, job: cp.remoteJobId});
        remote = await observe();
      }
      if (!remote.quiescent) {
        if (remote.execution?.status === 'uncertain') {
          c.markUncertain(task.id, 'Remote model request outcome is uncertain', owner);
          return c.getTask(task.id);
        }
        return c.boundary(task.id, {...cp, nextPollAt: c.now() + (cfg.pollMs ?? 1000)}, owner, {
          quiescent: false,
        });
      }
      if (remote.status === 'awaiting_semantic_review') {
        if (task.spec.researchPolicy?.version !== 3) throw Error('Unexpected reviewed research state');
        const packet = verifyProposal(
            await this.rpc({command: 'proposal_export', job: cp.remoteJobId}),
            task,
          ),
          dir = path.join(c.store.root, 'research-proposals', task.id);
        await mkdir(dir, {recursive: true});
        const file = path.join(dir, packet.descriptor.candidateHash + '.json'),
          data = JSON.stringify(packet);
        let old;
        try {
          const st = await lstat(file);
          if (st.isSymbolicLink()) throw Error('Unsafe proposal file');
          old = await readFile(file, 'utf8');
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
        if (old !== undefined && old !== data) throw Error('Proposal file conflict');
        if (old === undefined) await writeFile(file, data, {flag: 'wx'});
        const boundary = c.boundary(
          task.id,
          {
            ...cp,
            nextPollAt: 0,
            reviewCandidate: packet.descriptor,
            ...(packet.descriptor.version === 2
              ? {targetedProof: {candidateHash: packet.descriptor.candidateHash, sha256: sha(data)}}
              : {}),
          },
          owner,
        );
        if (boundary.status !== 'running') return boundary;
        c.store.tx(() => {
          const current = c.owned(task.id, owner);
          current.status = 'awaiting_review';
          current.owner = null;
          current.result = {
            proposalFile: file,
            proposalHash: sha(data),
            independentReview: 'pending',
            reviewCandidate: packet.descriptor,
          };
          c.store.put('task', current);
          c.emit('research.awaiting_review', task.goalId, task.id, packet.descriptor);
        });
        return c.getTask(task.id);
      }
      if (['awaiting_supervisor', 'awaiting_user'].includes(remote.status)) {
        const current = c.boundary(task.id, cp, owner);
        if (current.status !== 'running') return current;
        const questions = await this.rpc({command: 'questions', job: cp.remoteJobId});
        const q = questions.at(-1);
        return c.ask(task.id, q.question, {...cp, nextPollAt: 0, remoteQuestionId: q.id}, owner);
      }
      if (['suspended', 'stopped'].includes(remote.status))
        return c.boundary(task.id, {...cp, remotePaused: true, nextPollAt: 0}, owner);
      if (['completed', 'partial'].includes(remote.status)) {
        const packet = await this.rpc({command: 'export', job: cp.remoteJobId});
        if (
          task.spec.researchPolicy?.version === 3 &&
          remote.status === 'completed' &&
          (remote.id !== cp.remoteJobId ||
            remote.manifest_hash !== cp.remoteHash ||
            packet.job?.id !== cp.remoteJobId ||
            packet.job?.manifest_hash !== cp.remoteHash ||
            packet.job?.status !== 'completed' ||
            packet.job?.manifest?.mode !== cp.manifest?.mode ||
            packet.job?.deadline !== Math.floor(task.deadline / 1000))
        )
          throw Error('Research export envelope identity/original deadline mismatch');
        const collected = await this.collect(packet, path.join(c.store.root, 'research-results'));
        if (
          task.spec.researchPolicy?.version === 3 &&
          remote.status === 'completed' &&
          (collected.job_id !== cp.remoteJobId || collected.status !== 'completed')
        )
          throw Error('Research collection identity mismatch');
        if (!collected.checksums_verified) throw Error('Research collection lacked verified checksums');
        let reviewed = null;
        if (task.spec.researchPolicy?.version === 3 && remote.status === 'completed') {
          const receipt = JSON.parse(await readFile(path.join(collected.directory, 'receipt.json'), 'utf8'));
          const proof =
            task.checkpoint.reviewCandidate?.version === 2
              ? await readTargetedProof(c.store.root, task)
              : undefined;
          reviewed = verifyReviewedReceipt(receipt, task, id => c.store.maybe('reviewer', id), proof);
          const [report, sources] = await Promise.all(
            ['claims.json', 'sources.json'].map(file => readFile(path.join(collected.directory, file))),
          );
          verifyAcceptedArtifacts(reviewed, report, sources);
        }
        const done = c.completeTask(
          task.id,
          {
            directory: collected.directory,
            checksumsVerified: true,
            remoteJobId: cp.remoteJobId,
            receiptStatus: remote.status,
            independentReview: reviewed ? 'accepted' : 'not_requested',
            ...(reviewed ? {reviewBinding: reviewed} : {}),
          },
          owner,
        );
        if (remote.status === 'partial')
          c.store.tx(() => {
            const t = c.store.get('task', task.id);
            t.status = 'partial';
            c.store.put('task', t);
          });
        return c.getTask(done.id);
      }
      if (['blocked', 'failed'].includes(remote.status))
        throw Error(remote.reason ?? 'Remote research failed');
      return c.boundary(task.id, {...cp, nextPollAt: c.now() + (cfg.pollMs ?? 1000)}, owner);
    } catch (e) {
      if (c.getTask(task.id).status === 'uncertain') return c.getTask(task.id);
      c.markUncertain(task.id, 'Research contact/evidence uncertain: ' + e.message, owner);
      return c.getTask(task.id);
    }
  }
  async review(input, key) {
    input = structuredClone(input);
    if (Buffer.byteLength(JSON.stringify(input)) > 32768) throw Error('Research review input exceeds bound');
    return this.worker.integration.effect(key, {op: 'research.review', ...input}, async () => {
      const {c} = this.worker,
        t = c.getTask(input.taskId),
        g = c.getGoal(t.goalId),
        cp = t.checkpoint;
      const replay = t.researchReviewTickets?.find(x =>
        input.action === 'reserve' ? x.reservationKey === key : x.submissionHash === digest({input, key}),
      );
      if (replay)
        return input.action === 'reserve'
          ? {
              id: replay.id,
              candidateHash: replay.candidateHash,
              rubricSha256: replay.rubricSha256,
              dispatchRequired: false,
            }
          : replay.submissionResult;
      c.liveGoal(g);
      c.liveTask(t);
      if (
        t.spec.kind !== 'research' ||
        t.spec.actor !== 'deepseek' ||
        t.spec.researchPolicy?.version !== 3 ||
        g.manifest.mode.id !== 'collaborative' ||
        t.status !== 'awaiting_review' ||
        t.owner ||
        t.stopRequested ||
        t.pauseRequested
      )
        throw Error('A quiescent reviewed research task is required');
      const d = cp.reviewCandidate;
      if (input.candidateHash !== d?.candidateHash || input.rubricHash !== d?.rubricSha256)
        throw Error('Stale research review binding');
      if (input.action === 'reserve') {
        const intent = c.store.command(
          'research-intent-' + key,
          {op: 'research.review.intent', ...input},
          () => {
            const current = c.store.get('task', t.id);
            if (current.reviews >= Math.min(2, current.spec.limits.reviews))
              throw Error('Research review capacity exhausted');
            const run = c.reserveReviewer({taskId: t.id}, 'research-native-' + key);
            current.reviews++;
            c.store.put('task', current);
            return {
              ...run,
              descriptor: structuredClone(d),
              jobId: cp.remoteJobId,
              manifestHash: cp.remoteHash,
            };
          },
        );
        let result;
        try {
          result = await this.rpc({
            command: 'review_reserve',
            job: cp.remoteJobId,
            candidateHash: input.candidateHash,
            rubricHash: input.rubricHash,
            idempotency_key: key,
          });
        } catch (e) {
          e.retryable = true;
          throw e;
        }
        verifyReserveAck(result, d);
        c.store.tx(() => {
          const current = c.liveTask(t),
            run = c.store.get('reviewer', intent.id);
          if (
            current.status !== 'awaiting_review' ||
            current.owner ||
            digest(current.checkpoint.reviewCandidate) !== digest(intent.descriptor) ||
            run.status !== 'reserved' ||
            run.goalId !== t.goalId ||
            run.taskId !== t.id ||
            current.researchReviewTickets?.some(x => x.id === result.id)
          )
            throw Error('Research reserve acknowledgment ownership/ticket mismatch');
          current.researchReviewTickets ??= [];
          current.researchReviewTickets.push({
            ...result,
            version: 1,
            goalId: t.goalId,
            taskId: t.id,
            jobId: cp.remoteJobId,
            manifestHash: cp.remoteHash,
            descriptor: structuredClone(d),
            nativeReservationId: intent.id,
            reservationKey: key,
            reservedAt: intent.at,
          });
          c.store.put('task', current);
          c.emit('research.review_reserved', t.goalId, t.id, {
            ticketId: result.id,
            candidateHash: input.candidateHash,
            nativeReservationId: intent.id,
          });
        });
        return result;
      }
      const ticket = t.researchReviewTickets?.find(x => x.id === input.ticketId);
      if (!ticket) throw Error('Unknown native research reservation');
      if (
        input.action !== 'submit' ||
        ticket.candidateHash !== d.candidateHash ||
        ticket.rubricSha256 !== d.rubricSha256 ||
        digest(ticket.descriptor) !== digest(d) ||
        ticket.goalId !== t.goalId ||
        ticket.taskId !== t.id ||
        ticket.jobId !== cp.remoteJobId ||
        ticket.manifestHash !== cp.remoteHash
      )
        throw Error('Research review ticket binding mismatch');
      verifyReviewVerdict(input, d);
      const intent = c.store.command(
        'research-submit-intent-' + key,
        {op: 'research.review.submit.intent', input, key},
        () => {
          const current = c.liveTask(t),
            saved = current.researchReviewTickets.find(x => x.id === ticket.id),
            run = c.store.get('reviewer', ticket.nativeReservationId);
          if (
            saved.submissionIntent ||
            run.status !== 'reserved' ||
            run.goalId !== t.goalId ||
            run.taskId !== t.id
          )
            throw Error('Research reviewer reservation is not available');
          saved.submissionIntent = {
            version: 1,
            state: 'pending',
            goalId: t.goalId,
            taskId: t.id,
            jobId: cp.remoteJobId,
            manifestHash: cp.remoteHash,
            descriptor: structuredClone(d),
            ticketId: ticket.id,
            nativeReservationId: run.id,
            submissionKey: key,
            input: structuredClone(input),
            inputHash: digest({input, key}),
            intentAt: c.now(),
          };
          c.store.put('task', current);
          return saved.submissionIntent;
        },
      );
      let result;
      try {
        result = await this.rpc({
          command: 'review_submit',
          job: cp.remoteJobId,
          ...intent.input,
          idempotency_key: key,
        });
      } catch (e) {
        e.retryable = true;
        throw e;
      }
      verifySubmitAck(result, intent);
      c.store.tx(() => {
        const current = c.liveTask(t);
        if (current.status !== 'awaiting_review' || current.owner)
          throw Error('Research review ownership changed');
        const savedTicket = current.researchReviewTickets.find(x => x.id === ticket.id),
          run = c.store.get('reviewer', ticket.nativeReservationId);
        if (
          run.status !== 'reserved' ||
          run.goalId !== t.goalId ||
          run.taskId !== t.id ||
          digest(savedTicket.submissionIntent) !== digest(intent) ||
          digest(current.checkpoint.reviewCandidate) !== digest(intent.descriptor)
        )
          throw Error('Research review intent/reservation changed');
        const acknowledged = {
          ...intent,
          state: 'acknowledged',
          acknowledgedAt: c.now(),
          acknowledgment: result,
        };
        savedTicket.submissionIntent = acknowledged;
        savedTicket.submissionHash = intent.inputHash;
        savedTicket.submissionResult = result;
        run.status = 'completed';
        run.result = {
          ticketId: ticket.id,
          decision: intent.input.decision,
          candidateHash: intent.input.candidateHash,
          submissionHash: intent.inputHash,
        };
        c.store.put('reviewer', run);
        if (intent.input.decision === 'accept') {
          if (current.researchReviewAcceptance) throw Error('Local research acceptance is already frozen');
          current.researchReviewAcceptance = {...acknowledged, state: 'accepted'};
          verifyLocalAcceptance(current, id => c.store.maybe('reviewer', id));
        }
        current.feedback.push({
          decision: input.decision,
          findings: input.findings,
          candidateHash: input.candidateHash,
          at: c.now(),
        });
        current.reviewed = true;
        current.status = 'queued';
        current.checkpoint = {...current.checkpoint, nextPollAt: 0};
        c.store.put('task', current);
        c.emit('research.review_submitted', t.goalId, t.id, {
          ticketId: ticket.id,
          decision: input.decision,
          candidateHash: input.candidateHash,
        });
      });
      return result;
    });
  }
  async reconcile(input, key) {
    return this.worker.integration.effect(key, {op: 'research.reconcile', ...input}, async () => {
      const {c, owner} = this.worker,
        lease = c.store.get('lease', 'coordinator');
      if (lease.token !== owner || lease.pid !== process.pid)
        throw Error('Current coordinator lease required for reconciliation');
      const t = c.getTask(input.taskId),
        cp = {...t.checkpoint};
      if (t.spec.kind !== 'research' || t.spec.actor !== 'deepseek' || t.status !== 'uncertain')
        throw Error('Uncertain DeepSeek research task required');
      if (!cp.remoteHash) throw Error('Missing approved remote identity');
      if (!cp.remoteJobId) {
        const jobs = await this.rpc({command: 'status'}),
          matches = jobs.filter(j => j.manifest_hash === cp.remoteHash && j.manifest?.submission_id === t.id);
        if (matches.length !== 1)
          throw Error('Exact remote submission could not be located; ownership remains uncertain');
        cp.remoteJobId = matches[0].id;
        cp.phase = 'poll';
      }
      // Quiescent queued work can be claimed remotely immediately. Request a durable
      // yield, then require both the exact identity and a safe remote lifecycle state.
      await this.rpc({command: 'yield', job: cp.remoteJobId});
      const remote = await this.rpc({command: 'status', job: cp.remoteJobId});
      if (remote.id !== cp.remoteJobId || remote.manifest_hash !== cp.remoteHash)
        throw Error('Research manifest identity mismatch');
      c.store.tx(() => {
        const current = c.store.get('task', t.id);
        if (current.status !== 'uncertain') throw Error('Research ownership changed');
        for (const [kind, n] of Object.entries(remote.counters ?? {}))
          if (!Number.isInteger(n) || n < 0 || n < (current.remoteSpent?.[kind] ?? 0))
            throw Error('Remote counters decreased or invalid');
        current.remoteSpent = remote.counters ?? {};
        current.checkpoint = {...cp, nextPollAt: 0};
        c.store.put('task', current);
      });
      if (
        !remote.quiescent ||
        ![
          'suspended',
          'stopped',
          'completed',
          'partial',
          'blocked',
          'failed',
          'awaiting_supervisor',
          'awaiting_user',
          'awaiting_semantic_review',
        ].includes(remote.status)
      )
        return c.getTask(t.id);
      c.store.tx(() => {
        const current = c.store.get('task', t.id);
        current.owner = owner;
        current.status = 'running';
        c.store.put('task', current);
        c.emit('research.reconciled', t.goalId, t.id, {
          remoteJobId: cp.remoteJobId,
          status: remote.status,
          counters: remote.counters,
        });
      });
      return this.step(c.getTask(t.id), owner);
    });
  }
}
