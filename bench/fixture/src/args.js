// Splits argv into positionals and --options. Each command declares the
// options it takes, e.g. {from: 'string', all: 'boolean'}. --store is global.
export function parseArgs(argv, spec = {}) {
  const known = {store: 'string', ...spec};
  const positionals = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2);
    const type = known[name];
    if (!type) throw new Error(`usage: unknown option --${name}`);
    if (type === 'boolean') {
      if (inline !== undefined) throw new Error(`usage: --${name} takes no value`);
      options[name] = true;
      continue;
    }
    const value = inline ?? argv[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`usage: --${name} needs a value`);
    options[name] = value;
  }
  return {positionals, options};
}
