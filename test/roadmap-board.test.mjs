import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {STATUSES, parseRoadmap, renderBoard} from '../scripts/roadmap-board.mjs';

test('the roadmap has unique IDs, known statuses and a goal for every release', async () => {
  const markdown = await readFile(new URL('../docs/ROADMAP.md', import.meta.url), 'utf8');
  const {releases, items} = parseRoadmap(markdown);
  assert.ok(items.length > 0);
  for (const item of items) assert.ok(STATUSES.includes(item.status), item.id);
  const numbers = items.map(item => Number(item.id.slice(1)));
  assert.deepEqual(
    numbers,
    [...numbers].sort((a, b) => a - b),
    'IDs stay in order',
  );
  for (const release of releases.filter(r => /^\d/.test(r.label))) assert.ok(release.goal, release.label);
  const html = renderBoard({releases, items}, {updated: 'today'});
  for (const item of items) assert.ok(html.includes(`>${item.id}<`), item.id);
});

test('duplicate IDs and unknown statuses are refused', () => {
  const head = '## 0.9.0 · Test · Next\n\n| ID | Item | Status |\n| --- | --- | --- |\n';
  assert.throws(
    () => parseRoadmap(`${head}| R1 | A | Done |\n| R1 | B | Next |\n`),
    /Duplicate roadmap ID R1/,
  );
  assert.throws(() => parseRoadmap(`${head}| R1 | A | Maybe |\n`), /unknown status/);
});

test('markup in item text is escaped', () => {
  const {releases, items} = parseRoadmap('## 0.9.0 · Test · Next\n\n| R1 | <b>x</b> uses `code` | Next |\n');
  const html = renderBoard({releases, items}, {updated: 'today'});
  assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'));
  assert.ok(html.includes('<code>code</code>'));
});
