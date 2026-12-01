import {codex} from './codex.mjs';
import {claudeCode} from './claude-code.mjs';
import {cursor} from './cursor.mjs';
import {antigravity} from './antigravity.mjs';
import {shellQuote} from '../files.mjs';
const adapters = new Map([codex, claudeCode, cursor, antigravity].map(adapter => [adapter.id, adapter]));
export const HOST_IDS = Object.freeze([...adapters.keys()]);
export function getHost(id) {
  const adapter = adapters.get(id);
  if (!adapter) throw Error('Unsupported Mosaic host');
  return adapter;
}
export function normalizeHostSettings(raw) {
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    Object.keys(raw).some(key => !['id', 'options'].includes(key))
  )
    throw Error('Invalid host settings');
  getHost(raw.id);
  const options = raw.options ?? {};
  if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).length)
    throw Error('Unsupported host registration option');
  return {id: raw.id, options: {}};
}
export const hostRegistry = Object.freeze({
  get(id) {
    const {
      schema,
      id: hostId,
      displayName,
      transport,
      reviewDelivery,
      capabilities,
      documentation,
    } = getHost(id);
    return structuredClone({
      schema,
      id: hostId,
      displayName,
      transport,
      reviewDelivery,
      capabilities,
      documentation,
    });
  },
  list() {
    return HOST_IDS.map(id => this.get(id));
  },
});

export function formatHostRegistrationGuide(preview) {
  const {displayName, connectionHelp} = getHost(preview.hostId);
  const entry = preview.command
    ? 'If the name is available, run this command in your terminal:\n' +
      [preview.command, ...preview.argv].map(shellQuote).join(' ')
    : 'If the file is empty or missing, use the JSON below. In an existing file, add only the mosaic-beta member inside mcpServers. If that object is missing, add it while keeping the other settings.\n' +
      JSON.stringify({mcpServers: {'mosaic-beta': preview.entry}}, null, 2);
  return [
    `Connect ${displayName} · user MCP configuration`,
    `Host target: ${preview.target}`,
    connectionHelp.locate,
    `If mosaic-beta already exists, compare it with the command ${JSON.stringify(preview.launcher)} and the single argument "mcp". Keep an exact match. If it differs, preserve the existing entry and resolve the conflict in the app before continuing.`,
    entry,
    connectionHelp.refresh,
    'Open your project in ' +
      displayName +
      ' and say “Use Mosaic to fix the failing test.” Choose a workflow in the picker or reply in chat.',
    'To see which version answered, ask your chat to call connection_status. Compare it with mosaic --version in Terminal.',
    'After the app lists the Mosaic tools, ask it to call mosaic-beta registry_list with {} in the same session. The tool dispatches no Mosaic work. If you use an app conversation to request the call, that conversation may use the app’s model.',
    '',
  ].join('\n');
}

export function hostCallTimes(hostId, connection) {
  const timestamp = value => (Number.isSafeInteger(value) && value > 0 && value <= 8.64e15 ? value : null);
  if (!hostId || connection?.hostId !== hostId) return {};
  return {
    registryAt: connection.kind === 'registry_call' ? timestamp(connection.at) : null,
    projectAt: timestamp(
      connection.kind === 'tool_call'
        ? connection.at
        : connection.kind === 'registry_call'
          ? connection.projectCallAt
          : null,
    ),
  };
}

export function hostEvidenceLines(hostId, connection) {
  const {registryAt, projectAt} = hostCallTimes(hostId, connection);
  return [
    connection?.hostId === hostId && connection.kind === 'legacy_call'
      ? `Earlier bridge call recorded at ${new Date(connection.at).toISOString()}. Its operation is unknown.`
      : null,
    projectAt ? `Bridge tool call · project use observed at ${new Date(projectAt).toISOString()}.` : null,
    registryAt
      ? `Last bridge registry call · installer verification at ${new Date(registryAt).toISOString()}.`
      : 'Installer verification · no explicit registry call recorded for these settings.',
  ].filter(Boolean);
}

export function hostWorkflowDiagnosis(settings, credentials) {
  const hostId = settings?.host?.id ?? (settings?.schema === 1 ? 'codex' : null);
  const hasWorker =
    settings?.schema === 2
      ? settings.providers.some(profile => profile.roles.includes('worker'))
      : !!settings?.worker;
  const ref = settings?.defaults?.review?.reviewer;
  const reviewer = settings?.providers?.find(
    profile => profile.id === ref?.id && profile.revision === ref?.revision,
  );
  const missingReviewerCredential = !!(
    reviewer?.credentialRef &&
    credentials &&
    !Object.hasOwn(credentials.entries, reviewer.credentialRef)
  );
  return {
    workflow:
      hostId === 'codex' && !hasWorker
        ? 'No API worker is configured. The workflow can use your signed-in Codex host.'
        : null,
    reviewer: reviewer
      ? `Selected API reviewer · ${reviewer.id}${missingReviewerCredential ? ' · bearer key missing' : reviewer.credentialRef && !credentials ? ' · credential status unavailable' : ''}.`
      : null,
    missingReviewerCredential,
  };
}

// A bridge call is historical evidence for the saved settings.
export function formatHostReadiness(
  hostId,
  {
    configuration = 'selected',
    instructions = 'not recorded for this configuration',
    registration = 'unverified',
    connection = null,
    nextAction,
  } = {},
) {
  const host = getHost(hostId),
    fixture = registration === 'fixture',
    saved = registration === 'saved';
  const registrationDetail = fixture
    ? 'saved in a disposable fixture; actual host registration is unverified.'
    : saved
      ? 'saved registration verified; actual tool discovery and calls remain unverified.'
      : 'unverified; saving local settings or instructions does not register the coding app.';
  const {registryAt, projectAt} = hostCallTimes(hostId, connection);
  const next =
    nextAction ??
    (registryAt
      ? `Open your project in ${host.displayName} to use Mosaic.`
      : projectAt
        ? `In ${host.displayName}, call mosaic-beta registry_list with {} to verify the installer connection.`
        : fixture || saved
          ? `In an actual ${host.displayName} profile, discover the mosaic-beta tools, then call registry_list with {} to verify the installer connection.`
          : `Run mosaic connect for ${host.displayName} or use mosaic host-preview --host ${hostId} for the JSON preview.`);
  const observations = hostEvidenceLines(hostId, connection).map(
    line => `${line.startsWith('Installer') ? 'UNVERIFIED' : 'INFO'}  ${line}`,
  );
  if (!registryAt && !projectAt)
    observations.unshift('UNVERIFIED  Host tool call · no successful call observed for these settings.');
  const toolCall = observations.join('\n');
  return `INFO  Coding app · ${host.displayName} ${configuration}; selection does not prove a connection.\nINFO  Host registration instructions · ${instructions}.\n${fixture || saved ? 'INFO' : 'UNVERIFIED'}  Host registration · ${registrationDetail}\nUNVERIFIED  Host tools discovered · no discovery observed from the selected coding app.\n${toolCall}\nINFO  Host evidence · fixture adapters, provider checks and coordinator viewer tools_list do not prove coding-app discovery or a successful call; these stages make no sign-in, host-version, coding-quality or live-provider qualification claim.\nNext action: ${next}\n`;
}
