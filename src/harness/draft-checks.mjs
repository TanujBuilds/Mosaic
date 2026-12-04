// @ts-check
// Resolve the portable Node shorthand before the draft is hashed and approved.
export function bindNativeCheckCommands(checks, executable) {
  if (checks.some(({argv}) => argv[0] !== 'node' && argv[0] !== executable)) return null;
  return checks.map(check => ({...check, argv: [executable, ...check.argv.slice(1)]}));
}
