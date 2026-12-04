import {formatHours} from '../format/duration.js';
import {formatMoney} from '../format/money.js';
import {renderTable} from '../format/table.js';
import {filterEntries} from '../model/entry.js';
import {invoice} from '../report/invoice.js';
import {filterFlags, filtersFrom} from './filters.js';

export const flags = filterFlags;
export const usage = 'invoice [--from DATE] [--to DATE] [--project NAME] [--tag TAG]';

export async function run(args, options, ctx) {
  if (args.length) throw new Error(`usage: tock ${usage}`);
  const data = await ctx.store.load();
  const entries = filterEntries(data.entries, filtersFrom(options, ctx.today));
  const bill = invoice(entries, data.rates);
  if (!bill.lines.length) ctx.out('Nothing to invoice.');
  else {
    const rows = bill.lines.map(line => [
      line.project,
      formatHours(line.minutes),
      `${formatMoney(line.rate)}/h`,
      formatMoney(line.amount),
    ]);
    ctx.out(
      renderTable(['Project', 'Hours', 'Rate', 'Amount'], rows, {align: [, 'right', 'right', 'right']}),
    );
    ctx.out('');
    ctx.out(`Total: ${formatMoney(bill.total)}`);
  }
  if (bill.missing.length) ctx.out(`No rate for: ${bill.missing.join(', ')}`);
}
