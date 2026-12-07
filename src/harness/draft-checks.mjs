// @ts-check
import {accessSync, constants, statSync} from 'node:fs';
import path from 'node:path';

// Resolve the portable Node shorthand before the draft is hashed and approved.
export function bindNativeCheckCommands(checks, executable) {
  if (checks.some(({argv}) => argv[0] !== 'node' && argv[0] !== executable)) return null;
  return checks.map(check => ({...check, argv: [executable, ...check.argv.slice(1)]}));
}

// Protected checks run with this fixed PATH after Mosaic's bundled runtime
// directory (src/project/sandbox.mjs). Keep the two lists in step.
export const SANDBOX_SEARCH_DIRS = Object.freeze([
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
  '/opt/homebrew/bin',
]);
// The background service can start with a short PATH, so common install
// locations are searched after the service's own PATH.
const HOST_FALLBACK_DIRS = Object.freeze(['/opt/homebrew/bin', '/usr/local/bin']);

/** @param {string} file */
function executableFile(file) {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Bind a bare check command, such as npm, that the protected-check sandbox
 * cannot find on its own PATH to the absolute path this Mac uses, before the
 * draft is hashed and approved. `node`, paths and commands already on the
 * sandbox PATH stay as written.
 * @param {Array<{argv: string[]}>} checks
 * @param {{searchPath?: string, isExecutable?: (file: string) => boolean}} [options]
 * @returns {{checks: any[], missing: string[]}}
 */
export function bindHostCheckCommands(
  checks,
  {searchPath = process.env.PATH ?? '', isExecutable = executableFile} = {},
) {
  const hostDirs = [...new Set([...searchPath.split(path.delimiter), ...HOST_FALLBACK_DIRS])].filter(dir =>
    path.isAbsolute(dir),
  );
  const missing = [];
  const bound = checks.map(check => {
    const command = check.argv[0];
    if (command === 'node' || command.includes('/')) return check;
    if (SANDBOX_SEARCH_DIRS.some(dir => isExecutable(path.join(dir, command)))) return check;
    const found = hostDirs.map(dir => path.join(dir, command)).find(file => isExecutable(file));
    if (!found) {
      missing.push(command);
      return check;
    }
    return {...check, argv: [found, ...check.argv.slice(1)]};
  });
  return {checks: bound, missing: [...new Set(missing)]};
}
