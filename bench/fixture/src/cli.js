import {parseArgs} from './args.js';
import * as add from './commands/add.js';
import * as exportCommand from './commands/export.js';
import * as importCommand from './commands/import.js';
import * as invoice from './commands/invoice.js';
import * as list from './commands/list.js';
import * as rate from './commands/rate.js';
import * as report from './commands/report.js';
import {today} from './parse/date.js';
import {FileStore, locateStore} from './store/file-store.js';

const COMMANDS = {add, list, report, rate, invoice, export: exportCommand, import: importCommand};

export const HELP = `Usage: tock <command> [options]

Commands:
  add [date] <duration> <project>: <note> [#tag ...]   Log time
  list [filters]                                       Show entries
  report [filters] [--by project|tag|day|week]         Totals by group
  rate [<project> <dollars per hour>]                  Show or set hourly rates
  invoice [filters]                                    Bill time at project rates
  export [filters] [--out FILE]                        Write entries as CSV
  import <file.csv>                                    Add entries from a CSV export

Filters: --from DATE --to DATE --project NAME --tag TAG
Every command accepts --store FILE (default: $TOCK_STORE, then ~/.tock.json).
`;

// Runs one command and returns the process exit code.
export async function main(argv, {env = process.env, stdout = process.stdout, stderr = process.stderr} = {}) {
  try {
    const [name, ...rest] = argv;
    if (!name || name === 'help' || name === '--help' || name === '-h') {
      stdout.write(HELP);
      return 0;
    }
    const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
    if (!command) throw new Error(`usage: unknown command "${name}"`);
    const {positionals, options} = parseArgs(rest, command.flags);
    const ctx = {
      store: new FileStore(locateStore(options.store, env)),
      today: today(env),
      out: line => stdout.write(`${line}\n`),
      write: text => stdout.write(text),
    };
    await command.run(positionals, options, ctx);
    return 0;
  } catch (error) {
    if (String(error.message).startsWith('usage:')) {
      stderr.write(`tock: ${error.message}\nRun "tock help" for the list of commands.\n`);
    } else {
      stderr.write(`tock: ${error.message}\n`);
    }
    return 1;
  }
}
