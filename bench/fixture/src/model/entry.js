import {isDay} from '../parse/date.js';

export function createEntry(fields, existing = []) {
  const entry = {
    id: nextId(existing),
    date: fields.date,
    minutes: fields.minutes,
    project: fields.project,
    note: fields.note ?? '',
    tags: [...(fields.tags ?? [])],
  };
  validateEntry(entry);
  return entry;
}

export function nextId(entries) {
  let max = 0;
  for (const entry of entries) {
    const number = Number(/^e(\d+)$/.exec(entry.id)?.[1] ?? 0);
    if (number > max) max = number;
  }
  return `e${max + 1}`;
}

export function validateEntry(entry) {
  const problem = entryProblem(entry);
  if (problem) throw new Error(`invalid entry ${entry?.id ?? '?'}: ${problem}`);
  return entry;
}

function entryProblem(entry) {
  if (!entry || typeof entry !== 'object') return 'expected an object';
  if (typeof entry.id !== 'string' || !entry.id) return 'missing id';
  if (!isDay(entry.date)) return 'date must be YYYY-MM-DD';
  if (!Number.isInteger(entry.minutes) || entry.minutes <= 0) return 'minutes must be a positive integer';
  if (typeof entry.project !== 'string' || !entry.project) return 'missing project';
  if (typeof entry.note !== 'string') return 'note must be text';
  if (!Array.isArray(entry.tags) || entry.tags.some(tag => typeof tag !== 'string')) {
    return 'tags must be a list of words';
  }
  return null;
}

// Oldest first; entries on the same day keep the order they were added.
export function compareEntries(a, b) {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  return idNumber(a) - idNumber(b);
}

function idNumber(entry) {
  return Number(/^e(\d+)$/.exec(entry.id)?.[1] ?? 0);
}

export function filterEntries(entries, {from, to, project, tag} = {}) {
  return entries.filter(
    entry =>
      (!from || entry.date >= from) &&
      (!to || entry.date < to) &&
      (!project || entry.project === project) &&
      (!tag || entry.tags.includes(tag)),
  );
}
