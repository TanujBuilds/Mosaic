// @ts-check
import path from 'node:path';
import {realpath} from 'node:fs/promises';
import {digest} from '../../harness/contracts.mjs';
import {entry, jsonFile, localDirectory, saveJson, withLock} from '../files.mjs';
import {readSettings} from '../settings.mjs';

const legacyReceiptFile = paths => path.join(paths.configDir, 'last-host-connection.json');
const receiptFile = (paths, identity, kind) =>
  path.join(paths.configDir, 'host-' + kind + '-' + identity.settingsHash + '.json');

export function hostConnectionIdentity(settings) {
  if (settings?.schema !== 2) return null;
  return {hostId: settings.host.id, settingsHash: digest(settings)};
}

export function bridgeConnectionIdentity(settings) {
  if (settings?.schema !== 1) return hostConnectionIdentity(settings);
  const {worker, ...rest} = settings;
  return {
    hostId: settings.host?.id ?? 'codex',
    settingsHash: digest({...rest, worker: worker?.profile ?? null}),
  };
}

export function sameHostConnection(left, right) {
  return !!left && !!right && left.hostId === right.hostId && left.settingsHash === right.settingsHash;
}

async function assertReceiptDirectory(paths) {
  await localDirectory(paths, paths.configDir, {create: false});
  const home = await realpath(paths.home);
  for (const directory of [paths.root, paths.configDir]) {
    const relative = path.relative(paths.home, directory);
    const info = await entry(directory);
    if (
      !relative ||
      relative === '..' ||
      relative.startsWith('..' + path.sep) ||
      !info?.isDirectory() ||
      info.uid !== process.getuid() ||
      info.mode & 0o077 ||
      (await realpath(directory)) !== path.join(home, relative)
    )
      throw Error('Unsafe host evidence directory');
  }
}

async function assertReceiptFile(file) {
  const info = await entry(file);
  if (info && (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077))
    throw Error('Unsafe host evidence file');
}

async function readReceipt(file, identity, kind, {legacy = false} = {}) {
  try {
    await assertReceiptFile(file);
    const receipt = await jsonFile(file, {privateFile: true, max: 4096});
    if (
      receipt?.schema !== 1 ||
      !sameHostConnection(receipt, identity) ||
      (receipt.kind !== kind && !(legacy && receipt.kind === undefined)) ||
      !Number.isSafeInteger(receipt.at) ||
      receipt.at <= 0 ||
      receipt.at > 8.64e15
    )
      return null;
    // Historical Codex bridges also wrote this shape after local connection_status.
    const observed =
      legacy && identity.hostId === 'codex' && receipt.kind === undefined ? 'legacy_call' : kind;
    return {kind: observed, hostId: identity.hostId, at: receipt.at};
  } catch {
    return null;
  }
}

// The default is the installer's registry-only API. Terminal callers can opt
// into project evidence, and bind the result to settings they already read.
export async function readHostConnection(
  paths,
  {includeProject = false, settings} = /** @type {{includeProject?: boolean, settings?: any}} */ ({}),
) {
  const identity = bridgeConnectionIdentity(await readSettings(paths));
  if (
    !identity ||
    (settings !== undefined && !sameHostConnection(identity, bridgeConnectionIdentity(settings)))
  )
    return null;
  await assertReceiptDirectory(paths);
  const [registry, legacy, project] = await Promise.all([
    readReceipt(receiptFile(paths, identity, 'registry_call'), identity, 'registry_call'),
    readReceipt(legacyReceiptFile(paths), identity, 'registry_call', {legacy: true}),
    includeProject ? readReceipt(receiptFile(paths, identity, 'tool_call'), identity, 'tool_call') : null,
  ]);
  if (!sameHostConnection(identity, bridgeConnectionIdentity(await readSettings(paths)))) return null;
  const explicitLegacy = legacy?.kind === 'registry_call' ? legacy : null;
  const confirmation = (explicitLegacy?.at ?? 0) > (registry?.at ?? 0) ? explicitLegacy : registry;
  return confirmation && project
    ? {...confirmation, projectCallAt: project.at}
    : (confirmation ?? project ?? legacy);
}

export async function recordHostConnection(paths, expectedIdentity, kind = 'registry_call') {
  if (!expectedIdentity || !['registry_call', 'tool_call'].includes(kind)) return false;
  await assertReceiptDirectory(paths);
  const settings = await readSettings(paths);
  const identity = bridgeConnectionIdentity(settings);
  if (!sameHostConnection(identity, expectedIdentity)) return false;
  const file = receiptFile(paths, identity, kind);
  if (kind === 'tool_call' && (await readReceipt(file, identity, kind))) return true;
  await assertReceiptFile(file);
  if (!sameHostConnection(identity, bridgeConnectionIdentity(await readSettings(paths)))) return false;
  const at = Date.now();
  await saveJson(file, {schema: 1, ...identity, kind, at});

  // Old installers also read the original fixed-name registry receipt.
  if (kind === 'registry_call' && settings.schema === 2) {
    try {
      // The fixed-name file is shared by every settings version. Serialize its
      // publication with reconfiguration, as older installers do.
      await withLock(paths, async () => {
        if (!sameHostConnection(identity, hostConnectionIdentity(await readSettings(paths)))) return;
        const legacy = legacyReceiptFile(paths);
        await assertReceiptDirectory(paths);
        await assertReceiptFile(legacy);
        const current = await readReceipt(file, identity, kind);
        if (current) await saveJson(legacy, {schema: 1, ...identity, kind, at: current.at});
      });
    } catch {
      // Legacy receipt problems cannot erase the settings-bound observation.
    }
  }
  return true;
}
