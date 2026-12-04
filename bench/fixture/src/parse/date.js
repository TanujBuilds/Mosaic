// Days are plain YYYY-MM-DD strings. They sort correctly as text, so the rest
// of the code compares them with < and >.
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export function parseDate(text, today) {
  const input = String(text ?? '')
    .trim()
    .toLowerCase();
  if (input === 'today') return today;
  if (input === 'yesterday') {
    const [year, month, day] = today.split('-');
    return `${year}-${month}-${String(Number(day) - 1).padStart(2, '0')}`;
  }
  if (!isDay(input)) throw new Error(`invalid date: "${text}"`);
  return input;
}

export function isDay(text) {
  const match = ISO_DAY.exec(String(text));
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function addDays(day, count) {
  const time = Date.parse(`${day}T00:00:00Z`) + count * DAY_MS;
  return new Date(time).toISOString().slice(0, 10);
}

// The current day in local time. TOCK_TODAY pins it so scripts and tests get
// repeatable relative dates.
export function today(env = process.env) {
  if (env.TOCK_TODAY) return env.TOCK_TODAY;
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}
