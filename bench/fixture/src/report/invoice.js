import {rateFor} from '../model/projects.js';

// Bills every project that has an hourly rate. Projects without a rate are
// listed in `missing` so the caller can warn about them.
export function invoice(entries, rates) {
  const lines = new Map();
  const missing = new Set();
  for (const entry of entries) {
    const rate = rateFor(rates, entry.project);
    if (rate === null) {
      missing.add(entry.project);
      continue;
    }
    const line = lines.get(entry.project) ?? {project: entry.project, minutes: 0, rate, amount: 0};
    line.minutes += entry.minutes;
    line.amount += Math.round((entry.minutes / 60) * rate * 100) / 100;
    lines.set(entry.project, line);
  }
  const sorted = [...lines.values()].sort((a, b) => (a.project < b.project ? -1 : 1));
  for (const line of sorted) line.amount = Math.round(line.amount * 100) / 100;
  const total = Math.round(sorted.reduce((sum, line) => sum + line.amount, 0) * 100) / 100;
  return {lines: sorted, total, missing: [...missing].sort()};
}
