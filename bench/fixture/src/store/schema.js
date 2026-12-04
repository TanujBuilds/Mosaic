import {validateEntry} from '../model/entry.js';

export const STORE_VERSION = 1;

export function emptyData() {
  return {version: STORE_VERSION, entries: [], rates: {}};
}

export function validateData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('invalid store: expected a JSON object');
  }
  if (data.version !== STORE_VERSION) throw new Error(`unsupported store version ${data.version}`);
  if (!Array.isArray(data.entries)) throw new Error('invalid store: entries must be a list');
  for (const entry of data.entries) validateEntry(entry);
  if (!data.rates || typeof data.rates !== 'object' || Array.isArray(data.rates)) {
    throw new Error('invalid store: rates must be an object');
  }
  for (const [project, rate] of Object.entries(data.rates)) {
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) {
      throw new Error(`invalid store: bad rate for ${project}`);
    }
  }
  return data;
}
