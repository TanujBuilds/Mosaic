// @ts-check
import {readOutcomeSnapshotFromDatabase} from './snapshot.mjs';
import {summarizeOutcomes} from './aggregate.mjs';
import {buildScorecard, renderScorecard} from './scorecard.mjs';

// The Markdown outcome report was removed. JSON and the scorecard remain.
export const OUTCOMES_MARKDOWN_REMOVED =
  'The Markdown outcome report was removed from Mosaic. Use format json, or format scorecard for a summary to show the owner.';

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
      // Not an enum, so an old `markdown` request gets the clear message below.
      format: {type: 'string', maxLength: 20, description: 'json (default) or scorecard'},
    },
    [],
    false,
    ({format = 'json', ...scope}) => {
      if (format === 'markdown') throw Error(OUTCOMES_MARKDOWN_REMOVED);
      if (format !== 'json' && format !== 'scorecard') throw Error('format must be json or scorecard');
      const snapshot = readOutcomeSnapshotFromDatabase(c.store.db, scope);
      if (format === 'scorecard') {
        const scorecard = buildScorecard(snapshot);
        return {scorecard, text: renderScorecard(scorecard)};
      }
      return summarizeOutcomes(snapshot);
    },
  );
}
