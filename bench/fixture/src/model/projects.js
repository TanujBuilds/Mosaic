// Project names are lowercase words joined by hyphens: "Acme Corp" -> "acme-corp".
export function normalizeProject(name) {
  const value = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-');
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(value)) throw new Error(`invalid project name: "${name}"`);
  return value;
}

// Hourly rates are dollars, kept to two decimals.
export function parseRate(text) {
  const value = Number(String(text ?? '').replace(/^\$/, ''));
  if (String(text ?? '').trim() === '' || !Number.isFinite(value) || value < 0) {
    throw new Error(`invalid rate: "${text}"`);
  }
  return Math.round(value * 100) / 100;
}

export function rateFor(rates, project) {
  return Object.hasOwn(rates, project) ? rates[project] : null;
}
