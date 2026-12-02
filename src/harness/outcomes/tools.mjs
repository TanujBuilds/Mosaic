import {readOutcomeSnapshotFromDatabase} from './snapshot.mjs';
import {summarizeOutcomes} from './aggregate.mjs';
import {renderOutcomeMarkdown} from './render.mjs';
import {buildScorecard, renderScorecard} from './scorecard.mjs';

export function registerOutcomeTools({add, c}) {
  const identifier = {type: 'string', maxLength: 200};
  const date = {type: 'string', maxLength: 30};
  add(
    'outcomes_report',
    "Summarize saved task outcomes and recorded usage for a bounded page. Omitted evidence is reported explicitly. format scorecard gives each coding job's time, first-try results, fix rounds and usage, with text to show the owner.",
    {
      goalId: identifier,
      projectKey: {type: 'string', maxLength: 4096},
      from: date,
      to: date,
      limit: {type: 'integer', minimum: 1, maximum: 500},
      cursor: {type: 'string', maxLength: 2048},
      format: {type: 'string', enum: ['json', 'markdown', 'scorecard']},
    },
    [],
    false,
    ({format = 'json', ...scope}) => {
      const snapshot = readOutcomeSnapshotFromDatabase(c.store.db, scope);
      if (format === 'scorecard') {
        const scorecard = buildScorecard(snapshot);
        return {scorecard, text: renderScorecard(scorecard)};
      }
      const report = summarizeOutcomes(snapshot);
      return format === 'markdown' ? {markdown: renderOutcomeMarkdown(report)} : report;
    },
  );
}
