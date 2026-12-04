import {formatMinutes} from '../format/duration.js';
import {renderTable} from '../format/table.js';
import {filterEntries} from '../model/entry.js';
import {summarize, totalMinutes} from '../report/summary.js';
import {weeklyReport} from '../report/weekly.js';
import {filterFlags, filtersFrom} from './filters.js';

export const flags = {...filterFlags, by: 'string'};
export const usage = 'report [--by project|tag|day|week] [filters]';
const LABELS = {project: 'Project', tag: 'Tag', day: 'Day', week: 'Week'};

export async function run(args, options, ctx) {
  const by = options.by ?? 'project';
  if (args.length || !Object.hasOwn(LABELS, by)) throw new Error(`usage: tock ${usage}`);
  const data = await ctx.store.load();
  const entries = filterEntries(data.entries, filtersFrom(options, ctx.today));
  if (!entries.length) return ctx.out('No entries.');
  const groups =
    by === 'week'
      ? weeklyReport(entries).map(({week, minutes, count}) => ({key: week, minutes, count}))
      : summarize(entries, {by});
  const rows = groups.map(group => [group.key, formatMinutes(group.minutes), group.count]);
  ctx.out(renderTable([LABELS[by], 'Duration', 'Entries'], rows, {align: [, 'right', 'right']}));
  ctx.out('');
  const count = entries.length;
  ctx.out(`Total: ${formatMinutes(totalMinutes(entries))} in ${count} ${count === 1 ? 'entry' : 'entries'}`);
}
