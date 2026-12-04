import {parseDate} from './date.js';
import {parseDuration} from './duration.js';
import {normalizeProject} from '../model/projects.js';

// "[date] <duration> <project>: <note> [#tag ...]"
export function parseEntryLine(line, today) {
  const words = String(line ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length < 2) {
    throw new Error(`expected "[date] <duration> <project>: <note>" in: "${line}"`);
  }
  let date = today;
  if (/^(\d{4}-|today$|yesterday$)/i.test(words[0])) date = parseDate(words.shift(), today);
  const minutes = parseDuration(words.shift());
  const rest = words.join(' ');
  const colon = rest.indexOf(':');
  if (colon < 1) throw new Error(`expected "<project>: <note>" in: "${line}"`);
  const project = normalizeProject(rest.slice(0, colon));
  const tags = [];
  const note = rest
    .slice(colon + 1)
    .replace(/#(\w+)/g, (_, tag) => {
      tags.push(tag);
      return '';
    })
    .replace(/\s+/g, ' ')
    .trim();
  return {date, minutes, project, note, tags};
}
