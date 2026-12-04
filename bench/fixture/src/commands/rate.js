import {formatMoney} from '../format/money.js';
import {renderTable} from '../format/table.js';
import {normalizeProject, parseRate} from '../model/projects.js';

export const flags = {};
export const usage = 'rate [<project> <dollars per hour>]';

export async function run(args, options, ctx) {
  const data = await ctx.store.load();
  if (!args.length) {
    const projects = Object.keys(data.rates).sort();
    if (!projects.length) return ctx.out('No rates.');
    const rows = projects.map(project => [project, `${formatMoney(data.rates[project])}/h`]);
    return ctx.out(renderTable(['Project', 'Rate'], rows, {align: [, 'right']}));
  }
  if (args.length !== 2) throw new Error(`usage: tock ${usage}`);
  const project = normalizeProject(args[0]);
  const rate = parseRate(args[1]);
  data.rates[project] = rate;
  await ctx.store.save(data);
  ctx.out(`Rate for ${project}: ${formatMoney(rate)}/h`);
}
