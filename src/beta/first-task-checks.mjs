// @ts-check
import {bindNativeCheckCommands} from '../harness/draft-checks.mjs';

function commandsFromInput(input) {
  if (!input.startsWith('[') && /["'\\|;&<>]/u.test(input)) {
    throw Error(
      'Use JSON argument lists for quoted arguments or multiple commands. Checks do not run through a shell.',
    );
  }
  const parsed = input.startsWith('[') ? JSON.parse(input) : input.split(/\s+/u);
  if (!Array.isArray(parsed) || !parsed.length) throw Error('Enter a check command or a JSON argument list.');
  // A leading argument list identifies a batch even if a later item is malformed.
  const isList = parsed.some(Array.isArray);
  const commands = isList ? parsed : [parsed];
  if (commands.length > 100) throw Error('Enter at most 100 protected checks.');
  const leadingScalar = parsed[0] === null || typeof parsed[0] !== 'object';
  return {commands, isList, ambiguous: isList && leadingScalar};
}

// Match the literal argv limits of assignment intake before sending the draft.
function validArguments(argv) {
  return (
    Array.isArray(argv) &&
    argv.length > 0 &&
    argv.length <= 100 &&
    argv.every(arg => typeof arg === 'string' && arg.length <= 40000 && !arg.includes('\0')) &&
    argv[0].trim().length > 0
  );
}

// A scalar before nested arrays could be an invalid executable or a
// malformed first list member. Ask before retaining other checks.
async function chooseShape(question, report) {
  while (true) {
    const choice = await question(
      'Did you mean one command or a list of checks? Enter 1 for one command, 2 for a list, or press Enter to cancel: ',
    );
    if (choice === '') return null;
    if (choice === '1') return 'command';
    if (choice === '2') return 'list';
    report('Choose 1 or 2, or press Enter to cancel.');
  }
}

export async function promptForChecks(question, report, resolveExecutable) {
  const example = resolveExecutable ? 'node checks/verify.mjs' : 'npm test';
  let prompt = `Protected check command, e.g. ${example}. Use JSON argument lists for spaces in an argument or multiple commands: `;
  let commands = [];
  let isList = false;
  let singleOnly = false;
  let replaceAt = null;
  let retry = false;
  while (true) {
    const input = await question(prompt);
    if (!input) return retry ? null : [];
    let entered;
    try {
      entered = commandsFromInput(input);
      if (singleOnly && entered.commands.length !== 1) {
        throw Error('You chose one command. Enter a single corrected command.');
      }
      if (replaceAt !== null && entered.commands.length !== 1) {
        throw Error('Enter one replacement command. The other checks are kept.');
      }
    } catch (error) {
      report(
        error instanceof SyntaxError
          ? 'Enter a JSON argument list such as ["node","checks/verify.mjs"].'
          : error.message,
      );
      if (!retry) prompt = 'Correct the protected check, or press Enter to cancel: ';
      retry = true;
      continue;
    }
    if (replaceAt !== null) {
      commands[replaceAt] = entered.commands[0];
    } else {
      commands = entered.commands;
      isList = entered.isList;
      if (entered.ambiguous) {
        const shape = await chooseShape(question, report);
        if (shape === null) return null;
        if (shape === 'command') {
          singleOnly = true;
          commands = [commands];
          isList = false;
        }
      }
    }

    // Recheck the installation after each user response, once for the whole list.
    let executable;
    const checks = [];
    for (const [index, argv] of commands.entries()) {
      const check = {id: `check-${index + 1}`, argv};
      if (!validArguments(argv)) {
        report(
          'Enter a literal executable and up to 99 arguments. Each must be at most 40,000 characters and free of null characters.',
        );
      } else {
        if (resolveExecutable && executable === undefined) executable = resolveExecutable();
        const bound = resolveExecutable ? bindNativeCheckCommands([check], executable) : [check];
        if (bound) {
          checks.push(bound[0]);
          continue;
        }
        report(
          'Protected checks use the bundled Node runtime. Enter a Node check such as node checks/verify.mjs.',
        );
      }
      replaceAt = isList ? index : null;
      prompt =
        replaceAt === null
          ? 'Correct the protected check, or press Enter to cancel: '
          : `Replace check ${index + 1} of ${commands.length}. Other checks are kept. Press Enter to cancel: `;
      retry = true;
      break;
    }
    if (checks.length === commands.length) return checks;
  }
}
