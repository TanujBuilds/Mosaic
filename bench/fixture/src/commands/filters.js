import {parseDate} from '../parse/date.js';
import {normalizeProject} from '../model/projects.js';

// The --from/--to/--project/--tag options shared by list, report, invoice and export.
export const filterFlags = {from: 'string', to: 'string', project: 'string', tag: 'string'};

export function filtersFrom(options, today) {
  const filters = {};
  if (options.from) filters.from = parseDate(options.from, today);
  if (options.to) filters.to = parseDate(options.to, today);
  if (filters.from && filters.to && filters.from > filters.to) {
    throw new Error(`usage: --from ${filters.from} is after --to ${filters.to}`);
  }
  if (options.project) filters.project = normalizeProject(options.project);
  if (options.tag) filters.tag = options.tag.replace(/^#/, '').toLowerCase();
  return filters;
}
