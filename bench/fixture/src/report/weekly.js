const DAY_MS = 24 * 60 * 60 * 1000;

// "2026-11-02" -> "2026-W45". Weeks start on Monday.
export function isoWeek(day) {
  const date = new Date(`${day}T00:00:00Z`);
  const year = date.getUTCFullYear();
  const start = Date.UTC(year, 0, 1);
  const dayOfYear = Math.floor((date.getTime() - start) / DAY_MS);
  const firstWeekday = (new Date(start).getUTCDay() + 6) % 7;
  const week = Math.floor((dayOfYear + firstWeekday) / 7) + 1;
  return `${year}-W${String(week).padStart(2, '0')}`;
}

export function weeklyReport(entries) {
  const weeks = new Map();
  for (const entry of entries) {
    const key = isoWeek(entry.date);
    const week = weeks.get(key) ?? {week: key, minutes: 0, count: 0};
    week.minutes += entry.minutes;
    week.count += 1;
    weeks.set(key, week);
  }
  return [...weeks.values()].sort((a, b) => (a.week < b.week ? -1 : 1));
}
