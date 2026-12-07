// @ts-check
import {createHostAdapter} from './shared.mjs';
// Instructions only. Mosaic never writes ~/.grok/config.toml and never runs grok.
// Vendor docs do not say whether `grok mcp add` replaces an existing name.
export const grokBuild = createHostAdapter({
  id: 'grok-build',
  displayName: 'Grok Build',
  relativeConfig: ['.grok', 'config.toml'],
  entryType: true,
  manualOnly: true,
  cliCommand: 'grok',
  cliArgs: launcher => ['mcp', 'add', 'mosaic-beta', '--', launcher, 'mcp'],
  documentation: 'https://docs.grok.com/build/features/mcp-servers',
  connectionHelp: {
    locate:
      'Run grok mcp list --json first and stop if mosaic-beta already exists. Whether grok mcp add replaces an existing name is unconfirmed, and the Terminal UI also imports Claude Code and Cursor MCP configs. Do not edit ~/.grok/config.toml. The Agents Window uses this stdio entry (type "stdio", command, and args ["mcp"]) in ~/.cursor/mcp.json.',
    refresh:
      'In the Terminal UI, refresh /mcps with r or open a new session. Restart Grok Build if the Agents Window does not list the server.',
  },
});
export const previewRegistration = grokBuild.previewRegistration;
export const applyRegistration = grokBuild.applyRegistration;
export const removeRegistration = grokBuild.removeRegistration;
export default grokBuild;
