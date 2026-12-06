#!/usr/bin/env node
// @ts-check
// Turns docs/ROADMAP.md into a kanban board page (Done / In progress / Next / Later).
// Usage: npm run roadmap:board [-- <output.html>]   (default: .data/roadmap-board.html)
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const STATUSES = ['Done', 'In progress', 'Next', 'Later'];

export function parseRoadmap(markdown) {
  const releases = [];
  const items = [];
  let release = null;
  let inDoneWhen = false;
  for (const line of markdown.split('\n')) {
    const heading = /^## (.+)$/.exec(line);
    if (heading) {
      const parts = heading[1].split(' · ').map(part => part.trim());
      release = {
        key: parts[0],
        name: parts.length > 2 ? parts[1] : parts[0],
        label: parts.length > 2 ? `${parts[0]} · ${parts[1]}` : parts[0],
        goal: '',
        doneWhen: [],
      };
      releases.push(release);
      inDoneWhen = false;
      continue;
    }
    if (!release) continue;
    const goal = /^\*\*Goal:\*\* (.+)$/.exec(line);
    if (goal) release.goal = goal[1];
    const doneWhen = /^\*\*Done when:\*\*\s*(.*)$/.exec(line);
    if (doneWhen) {
      inDoneWhen = true;
      if (doneWhen[1]) release.doneWhen.push(doneWhen[1]);
      continue;
    }
    if (inDoneWhen) {
      const bullet = /^- (.+)$/.exec(line);
      if (bullet) release.doneWhen.push(bullet[1]);
      else if (line.trim() && !line.startsWith('---')) inDoneWhen = false;
    }
    const row = /^\| (R\d+) \| (.+) \| ([^|]+) \|$/.exec(line);
    if (row) {
      const [, id, text, status] = row;
      if (!STATUSES.includes(status.trim())) throw new Error(`${id}: unknown status "${status.trim()}"`);
      items.push({id, text: text.trim(), status: status.trim(), release: release.label});
    }
  }
  const seen = new Set();
  for (const item of items) {
    if (seen.has(item.id)) throw new Error(`Duplicate roadmap ID ${item.id}`);
    seen.add(item.id);
  }
  return {releases: releases.filter(r => items.some(i => i.release === r.label)), items};
}

function splitTitle(text) {
  const colon = text.indexOf(': ');
  if (colon > 0 && colon < 70) return {title: text.slice(0, colon), detail: text.slice(colon + 2)};
  return {title: text, detail: ''};
}

function inline(text) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

export function renderBoard({releases, items}, {updated}) {
  const columnClass = {Done: 'done', 'In progress': 'doing', Next: 'next', Later: 'later'};
  const releaseIndex = new Map(releases.map((r, i) => [r.label, i]));
  const cards = status =>
    items
      .filter(item => item.status === status)
      .map(item => {
        const {title, detail} = splitTitle(item.text);
        const r = releaseIndex.get(item.release);
        return `<details class="card" data-release="${r}"><summary><span class="id">${item.id}</span><span class="title">${inline(title)}</span><span class="chip">${inline(item.release.split(' · ')[0])}</span></summary>${detail ? `<p>${inline(detail)}</p>` : ''}</details>`;
      })
      .join('\n');
  const releaseRows = releases
    .map((r, i) => {
      const own = items.filter(item => item.release === r.label);
      const done = own.filter(item => item.status === 'Done').length;
      const doing = own.filter(item => item.status === 'In progress').length;
      const pct = Math.round((done / own.length) * 100);
      return `<details class="release"><summary><button type="button" class="filter" data-release="${i}" aria-pressed="false">${inline(r.label)}</button><span class="bar" role="img" aria-label="${done} of ${own.length} done"><span style="width:${pct}%"></span></span><span class="count">${done}/${own.length}${doing ? ` · ${doing} in progress` : ''}</span></summary>${r.goal ? `<p><strong>Goal:</strong> ${inline(r.goal)}</p>` : ''}${r.doneWhen.length ? `<p><strong>Done when:</strong></p><ul>${r.doneWhen.map(d => `<li>${inline(d)}</li>`).join('')}</ul>` : ''}</details>`;
    })
    .join('\n');
  const columns = STATUSES.map(
    status =>
      `<section class="col ${columnClass[status]}"><h2>${status} <span>${items.filter(i => i.status === status).length}</span></h2><div class="cards">${cards(status)}</div></section>`,
  ).join('\n');
  return `<title>Mosaic Roadmap Board</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@500&display=swap">
<style>
/* Layout: release progress strip on top, four status columns below; cards expand in place. */
:root {
  --bg: #f3f5f6; --surface: #ffffff; --fg: #18222b; --muted: #5b6873; --line: #d9e0e5; --accent: #2a6f97;
  --done: #2f7d4f; --doing: #b36b00; --next: #2a6f97; --later: #7a8691;
  --display: "Space Grotesk", system-ui, sans-serif; --body: "Inter", system-ui, -apple-system, sans-serif;
  --mono: "JetBrains Mono", ui-monospace, Menlo, monospace;
}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
  --bg: #11171c; --surface: #19222a; --fg: #e3e9ee; --muted: #93a1ad; --line: #2a3640; --accent: #6fb3dc;
  --done: #6cc28f; --doing: #f0a94a; --next: #6fb3dc; --later: #8d9aa6; color-scheme: dark } }
:root[data-theme="dark"] {
  --bg: #11171c; --surface: #19222a; --fg: #e3e9ee; --muted: #93a1ad; --line: #2a3640; --accent: #6fb3dc;
  --done: #6cc28f; --doing: #f0a94a; --next: #6fb3dc; --later: #8d9aa6; color-scheme: dark }
* { box-sizing: border-box }
body { background: var(--bg); color: var(--fg); font: 14px/1.5 var(--body); margin: 0;
  padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px)); }
main { max-width: 1280px; margin: 0 auto; padding-block: 28px 56px; display: flex; flex-direction: column; gap: 24px }
header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 8px 16px }
h1 { font: 600 1.7rem/1.1 var(--display); margin: 0 }
.meta { color: var(--muted); font-size: 0.85rem }
code { font-family: var(--mono); font-size: 0.85em }
.releases { display: flex; flex-direction: column; background: var(--surface); border: 1px solid var(--line); border-radius: 6px }
.release { border-bottom: 1px solid var(--line) } .release:last-child { border-bottom: 0 }
.release > summary { display: grid; grid-template-columns: minmax(0, 16rem) 1fr auto; gap: 12px; align-items: center; padding: 8px 12px; cursor: pointer; list-style: none }
.release > summary::-webkit-details-marker { display: none }
.release > p, .release > ul { margin: 0 12px 8px 12px; color: var(--muted); max-width: 70ch }
.release > ul { padding-left: 20px; margin-bottom: 12px }
.filter { font: 500 0.9rem var(--display); color: var(--fg); background: none; border: 1px solid transparent; border-radius: 4px; padding: 2px 6px; text-align: left; cursor: pointer }
.filter[aria-pressed="true"] { border-color: var(--accent); color: var(--accent) }
.filter:focus-visible, summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px }
.bar { height: 6px; background: var(--line); border-radius: 3px; overflow: hidden }
.bar span { display: block; height: 100%; background: var(--done) }
.count { font: 500 0.78rem var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap }
.hint { color: var(--muted); font-size: 0.8rem; margin: 0 }
.board { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; align-items: start }
@media (max-width: 900px) { .board { grid-template-columns: repeat(2, minmax(0, 1fr)) } }
@media (max-width: 560px) { .board { grid-template-columns: 1fr } .release > summary { grid-template-columns: 1fr auto } .bar { display: none } }
.col { display: flex; flex-direction: column; gap: 8px; min-width: 0 }
.col h2 { font: 600 0.82rem var(--display); text-transform: uppercase; letter-spacing: 0.06em; margin: 0; padding-bottom: 6px; border-bottom: 3px solid var(--status); display: flex; justify-content: space-between }
.col h2 span { color: var(--muted); font-family: var(--mono) }
.done { --status: var(--done) } .doing { --status: var(--doing) } .next { --status: var(--next) } .later { --status: var(--later) }
.cards { display: flex; flex-direction: column; gap: 6px }
.card { background: var(--surface); border: 1px solid var(--line); border-left: 3px solid var(--status); border-radius: 4px; min-width: 0 }
.card > summary { display: grid; grid-template-columns: auto 1fr; gap: 2px 8px; padding: 8px 10px; cursor: pointer; list-style: none }
.card > summary::-webkit-details-marker { display: none }
.card .id { font: 500 0.75rem var(--mono); color: var(--status); padding-top: 2px }
.card .title { font-weight: 500; overflow-wrap: anywhere }
.card .chip { grid-column: 2; font-size: 0.72rem; color: var(--muted) }
.card p { margin: 0; padding: 0 10px 10px 10px; color: var(--muted); font-size: 0.86rem; overflow-wrap: anywhere }
.card[hidden] { display: none }
@media (prefers-reduced-motion: no-preference) { .card { transition: border-color 120ms } }
</style>
<main>
  <header><h1>Mosaic roadmap</h1><span class="meta">From <code>docs/ROADMAP.md</code> · updated ${inline(updated)} · ${items.filter(i => i.status === 'Done').length} of ${items.length} items done</span></header>
  <div class="releases">${releaseRows}</div>
  <p class="hint">Click a release name to show only its items, click it again to show everything. Click a card for details. Say “work on R12” to start an item.</p>
  <div class="board">${columns}</div>
</main>
<script>
const filters = [...document.querySelectorAll('.filter')];
for (const button of filters) {
  button.addEventListener('click', (event) => {
    event.preventDefault();
    const on = button.getAttribute('aria-pressed') !== 'true';
    for (const other of filters) other.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-pressed', String(on));
    for (const card of document.querySelectorAll('.card')) card.hidden = on && card.dataset.release !== button.dataset.release;
  });
}
</script>
`;
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const output = path.resolve(process.argv[2] ?? path.join(root, '.data', 'roadmap-board.html'));
  const markdown = await readFile(path.join(root, 'docs', 'ROADMAP.md'), 'utf8');
  const updated = /^Last updated: ([^.]+)\./m.exec(markdown)?.[1] ?? 'unknown';
  await mkdir(path.dirname(output), {recursive: true});
  await writeFile(output, renderBoard(parseRoadmap(markdown), {updated}));
  console.log(output);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
