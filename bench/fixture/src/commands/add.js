import {formatMinutes} from '../format/duration.js';
import {createEntry} from '../model/entry.js';
import {parseEntryLine} from '../parse/entry-line.js';

export const flags = {};
export const usage = 'add [date] <duration> <project>: <note> [#tag ...]';

export async function run(args, options, ctx) {
  if (!args.length) throw new Error(`usage: tock ${usage}`);
  const fields = parseEntryLine(args.join(' '), ctx.today);
  const data = await ctx.store.load();
  const entry = createEntry(fields, data.entries);
  data.entries.push(entry);
  await ctx.store.save(data);
  ctx.out(`Added ${entry.id}: ${entry.date} ${formatMinutes(entry.minutes)} ${entry.project}`);
}
