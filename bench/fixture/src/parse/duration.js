// Durations are whole minutes. Accepted forms: "45" (minutes), "90m", "2h",
// "1h30m" and fractional hours such as "1.5h".
const MAX_MINUTES = 24 * 60;

export function parseDuration(text) {
  const input = String(text ?? '')
    .trim()
    .toLowerCase();
  if (/^\d+$/.test(input)) return checked(Number(input), text);
  const parts = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+)m)?$/.exec(input);
  if (!input || !parts || (parts[1] === undefined && parts[2] === undefined)) {
    throw new Error(`invalid duration: "${text}"`);
  }
  const hours = parts[1] === undefined ? 0 : Number(parts[1]);
  const minutes = parts[2] === undefined ? 0 : Number(parts[2]);
  return checked(Math.floor(hours * 60) + minutes, text);
}

function checked(total, text) {
  if (!Number.isFinite(total) || total <= 0) throw new Error(`invalid duration: "${text}"`);
  if (total > MAX_MINUTES) throw new Error(`duration over 24h: "${text}"`);
  return total;
}
