import {readFile} from 'node:fs/promises';
import {createEntry} from '../model/entry.js';
import {normalizeProject} from '../model/projects.js';
import {parseCsv} from '../parse/csv.js';
import {isDay} from '../parse/date.js';
import {CSV_HEADER} from './export.js';

export const flags = {};
export const usage = 'import <file.csv>';

// Reads a file written by `tock export`. Imported entries get new IDs.
export async function run(args, options, ctx) {
  if (args.length !== 1) throw new Error(`usage: tock ${usage}`);
  const rows = parseCsv(await readFile(args[0], 'utf8'));
  if (!rows.length || rows[0].join(',') !== CSV_HEADER.join(',')) {
    throw new Error(`expected the header ${CSV_HEADER.join(',')}`);
  }
  const data = await ctx.store.load();
  let count = 0;
  for (const [index, row] of rows.slice(1).entries()) {
    const at = `row ${index + 2}`;
    if (row.length === 1 && row[0] === '') continue;
    if (row.length !== CSV_HEADER.length) throw new Error(`${at}: expected ${CSV_HEADER.length} fields`);
    const [, date, minutes, project, note, tags] = row;
    if (!isDay(date)) throw new Error(`${at}: invalid date "${date}"`);
    if (!/^\d+$/.test(minutes)) throw new Error(`${at}: invalid minutes "${minutes}"`);
    const entry = createEntry(
      {
        date,
        minutes: Number(minutes),
        project: normalizeProject(project),
        note,
        tags: tags.split(/\s+/).filter(Boolean),
      },
      data.entries,
    );
    data.entries.push(entry);
    count++;
  }
  await ctx.store.save(data);
  ctx.out(`Imported ${count} ${count === 1 ? 'entry' : 'entries'}`);
}
