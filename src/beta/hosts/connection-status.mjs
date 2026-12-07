// @ts-check
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const connectionTool = {
  name: 'connection_status',
  description:
    'Check which Mosaic package answered this chat and whether its coordinator is reachable. Starts no task and probes no worker.',
  inputSchema: {type: 'object', properties: {}, additionalProperties: false},
  annotations: {readOnlyHint: true},
};

export function runningPackageVersion(cliUrl, versions) {
  const parts = path.relative(versions, fileURLToPath(cliUrl)).split(path.sep);
  if (parts.length !== 5 || parts.slice(1).join('/') !== 'runtime/src/beta/cli.mjs') return null;
  return /^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(parts[0]) ? parts[0] : null;
}

// MCP client names that identify a coding app. Codex reports codex-mcp-client
// (see canAttributeCall in cli.mjs); Claude Code reports claude-code.
const CLIENT_HOSTS = Object.freeze({'codex-mcp-client': 'codex', 'claude-code': 'claude-code'});
const HOST_NAMES = Object.freeze({
  codex: 'Codex',
  'claude-code': 'Claude Code',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
  'grok-build': 'Grok Build',
});

/**
 * The coding app this chat appears to be, when it differs from the app saved
 * in setup. Unknown client names return null rather than a guess.
 * @param {string | null | undefined} savedHostId
 * @param {unknown} clientName
 */
export function hostMismatch(savedHostId, clientName) {
  const chatHostId = typeof clientName === 'string' ? CLIENT_HOSTS[clientName.toLowerCase()] : undefined;
  if (!chatHostId || !savedHostId || chatHostId === savedHostId) return null;
  return {savedHostId, chatHostId};
}

export function connectionStatus({
  runningVersion,
  installedVersion,
  reachable,
  toolsLoaded = true,
  mismatch = null,
}) {
  const versions = {runningVersion, installedVersion, coordinatorReachable: reachable};
  if (!installedVersion || !runningVersion) {
    return {
      ...versions,
      status: 'installation_unverified',
      next: 'Run mosaic connect in Terminal and compare the launcher it shows with the mosaic-beta entry in your coding app.',
    };
  }
  if (installedVersion !== runningVersion) {
    return {
      ...versions,
      status: 'refresh_required',
      next: 'Refresh Mosaic in your coding app or open a new project chat, then check the connection again.',
    };
  }
  if (!reachable) {
    return {
      ...versions,
      status: 'coordinator_unavailable',
      next: 'Run mosaic doctor in Terminal to check the local coordinator.',
    };
  }
  if (!toolsLoaded) {
    return {
      ...versions,
      status: 'refresh_required',
      next: 'The coordinator is available again. Refresh Mosaic in your coding app to reload the project tools.',
    };
  }
  if (mismatch) {
    const chat = HOST_NAMES[mismatch.chatHostId] ?? mismatch.chatHostId;
    const saved = HOST_NAMES[mismatch.savedHostId] ?? mismatch.savedHostId;
    return {
      ...versions,
      status: 'connected',
      savedHostId: mismatch.savedHostId,
      chatHostId: mismatch.chatHostId,
      next: `This chat looks like ${chat}, but Mosaic's saved coding app is ${saved}. New drafts name ${saved} as the reviewer, and mosaic doctor will not confirm this chat's connection. To switch, run mosaic setup in Terminal and pick ${chat}.`,
    };
  }
  return {
    ...versions,
    status: 'connected',
    next: 'Open your Git project and ask this chat to use Mosaic for a change.',
  };
}
