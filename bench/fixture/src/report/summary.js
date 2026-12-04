const UNTAGGED = '(untagged)';

// Totals grouped by project, tag or day, sorted by key. An entry with several
// tags counts toward each of them.
export function summarize(entries, {by = 'project'} = {}) {
  const groups = new Map();
  const add = (key, entry) => {
    const group = groups.get(key) ?? {key, minutes: 0, count: 0};
    group.minutes += entry.minutes;
    group.count += 1;
    groups.set(key, group);
  };
  for (const entry of entries) {
    if (by === 'project') add(entry.project, entry);
    else if (by === 'day') add(entry.date, entry);
    else if (by === 'tag') {
      if (!entry.tags.length) add(UNTAGGED, entry);
      for (const tag of entry.tags) add(tag, entry);
    } else throw new Error(`cannot group by "${by}"`);
  }
  return [...groups.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export function totalMinutes(entries) {
  return entries.reduce((sum, entry) => sum + entry.minutes, 0);
}
