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

export function connectionStatus({runningVersion, installedVersion, reachable, toolsLoaded = true}) {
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
  return {
    ...versions,
    status: 'connected',
    next: 'Open your Git project and ask this chat to use Mosaic for a change.',
  };
}
