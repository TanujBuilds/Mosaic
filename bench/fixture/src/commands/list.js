import {formatMinutes} from '../format/duration.js';
import {renderTable} from '../format/table.js';
import {compareEntries, filterEntries} from '../model/entry.js';
import {filterFlags, filtersFrom} from './filters.js';

export const flags = filterFlags;
export const usage = 'list [--from DATE] [--to DATE] [--project NAME] [--tag TAG]';

export async function run(args, options, ctx) {
  if (args.length) throw new Error(`usage: tock ${usage}`);
  const data = await ctx.store.load();
  const entries = filterEntries(data.entries, filtersFrom(options, ctx.today)).sort(compareEntries);
  if (!entries.length) return ctx.out('No entries.');
  const rows = entries.map(entry => [
    entry.id,
    entry.date,
    formatMinutes(entry.minutes),
    entry.project,
    entry.note,
    entry.tags.map(tag => `#${tag}`).join(' '),
  ]);
  ctx.out(renderTable(['ID', 'Date', 'Duration', 'Project', 'Note', 'Tags'], rows, {align: [, , 'right']}));
}
