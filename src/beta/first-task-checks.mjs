import {bindNativeCheckCommands} from '../harness/draft-checks.mjs';

function commandsFromInput(input) {
  if (!input.startsWith('[') && /["'\\|;&<>]/u.test(input)) {
    throw Error('Use JSON argument lists for quoted arguments or multiple commands. Checks do not run through a shell.');
  }
  const parsed = input.startsWith('[') ? JSON.parse(input) : input.split(/\s+/u);
  if (!Array.isArray(parsed) || !parsed.length) throw Error('Enter a check command or a JSON argument list.');
  // A nested argument list still identifies multiple checks when its first neighbor is malformed.
  const isList = parsed.some(Array.isArray);
  const commands = isList ? parsed : [parsed];
  if (commands.length > 100) throw Error('Enter at most 100 protected checks.');
  return {commands, isList};
}

// Match the literal argv limits of assignment intake before sending the draft.
function validArguments(argv) {
  return Array.isArray(argv) && argv.length > 0 && argv.length <= 100 &&
    argv.every(arg => typeof arg === 'string' && arg.length <= 40000 && !arg.includes('\0')) &&
    argv[0].trim().length > 0;
}

export async function promptForChecks(question, report, resolveExecutable) {
  const example = resolveExecutable ? 'node checks/verify.mjs' : 'npm test';
  let prompt = `Protected check command, e.g. ${example}. Use JSON argument lists for spaces in an argument or multiple commands: `;
  let commands = [];
  let isList = false;
  let replaceAt = null;
  let retry = false;
  while (true) {
    const input = await question(prompt);
    if (!input) return retry ? null : [];
    try {
      const entered = commandsFromInput(input);
      if (replaceAt === null) {
        commands = entered.commands;
        isList = entered.isList;
      } else {
        if (entered.commands.length !== 1) throw Error('Enter one replacement command. The other checks are kept.');
        commands[replaceAt] = entered.commands[0];
      }
    } catch (error) {
      report(error instanceof SyntaxError ? 'Enter a JSON argument list such as ["node","checks/verify.mjs"].' : error.message);
      if (!retry) prompt = 'Correct the protected check, or press Enter to cancel: ';
      retry = true;
      continue;
    }

    // Recheck the installation after each user response, once for the whole list.
    let executable;
    const checks = [];
    for (const [index, argv] of commands.entries()) {
      const check = {id: `check-${index + 1}`, argv};
      if (!validArguments(argv)) {
        report('Enter a literal executable and up to 99 arguments. Each must be at most 40,000 characters and free of null characters.');
      } else {
        if (resolveExecutable && executable === undefined) executable = resolveExecutable();
        const bound = resolveExecutable ? bindNativeCheckCommands([check], executable) : [check];
        if (bound) {
          checks.push(bound[0]);
          continue;
        }
        report('Protected checks use the bundled Node runtime. Enter a Node check such as node checks/verify.mjs.');
      }
      replaceAt = isList ? index : null;
      prompt = replaceAt === null ? 'Correct the protected check, or press Enter to cancel: ' :
        `Replace check ${index + 1} of ${commands.length}. Other checks are kept. Press Enter to cancel: `;
      retry = true;
      break;
    }
    if (checks.length === commands.length) return checks;
  }
}
