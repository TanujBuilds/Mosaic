import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {compareEntries, filterEntries} from '../model/entry.js';
import {toCsv} from '../parse/csv.js';
import {filterFlags, filtersFrom} from './filters.js';

export const CSV_HEADER = ['id', 'date', 'minutes', 'project', 'note', 'tags'];
export const flags = {...filterFlags, out: 'string'};
export const usage = 'export [filters] [--out FILE]';

export async function run(args, options, ctx) {
  if (args.length) throw new Error(`usage: tock ${usage}`);
  const data = await ctx.store.load();
  const entries = filterEntries(data.entries, filtersFrom(options, ctx.today)).sort(compareEntries);
  const rows = entries.map(entry => [
    entry.id,
    entry.date,
    entry.minutes,
    entry.project,
    entry.note,
    entry.tags.join(' '),
  ]);
  const csv = toCsv([CSV_HEADER, ...rows]);
  if (!options.out) return ctx.write(csv);
  await writeFile(path.resolve(options.out), csv);
  ctx.out(`Exported ${entries.length} entries to ${options.out}`);
}
