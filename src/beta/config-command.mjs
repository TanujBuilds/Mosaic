// @ts-check
import path from 'node:path';
import {canonical, identifier} from '../harness/contracts.mjs';
import {isLoopbackProvider, workerEndpoint} from '../harness/worker-profile.mjs';
import {normalizeSettings} from './settings.mjs';
import {getHost} from './hosts/index.mjs';
import {hostedWorkerPresets} from './hosted-worker-presets.mjs';

// One readable place for Mosaic's settings. `mosaic config` shows them, `mosaic
// config set` changes one value and `mosaic worker add|remove` changes the
// worker list. Every change is previewed, needs a yes, and is saved through the
// same guarded setup journal as `mosaic setup` (maintenance checks, service
// restart, crash recovery). Keys never appear in the settings file or output.

const hosted = name => hostedWorkerPresets.find(p => p.displayName === name);
// `suggested` fills in what the user left out. Model names were checked
// against each provider's own docs on 2026-12-03; they change, so --model
// always wins. Local servers and custom endpoints have no suggested model
// because it depends on what the user has pulled or loaded.
export const workerPresets = {
  kimi: {
    displayName: 'Kimi',
    baseUrl: hosted('Kimi Platform').baseUrl,
    key: true,
    suggested: {model: 'kimi-k3.1-pro', concurrency: 2, maxContextTokens: 1000000, maxOutputTokens: 12000},
  },
  glm: {
    displayName: 'GLM',
    baseUrl: hosted('Z.ai GLM').baseUrl,
    key: true,
    // No suggested model: in December 2026 Z.ai served its newest GLM models on
    // the Coding Plan endpoint, and pay-as-you-go support was unconfirmed.
    suggested: {concurrency: 2, maxOutputTokens: 12000},
  },
  openrouter: {
    displayName: 'OpenRouter',
    baseUrl: hosted('OpenRouter').baseUrl,
    key: true,
    suggested: {model: hosted('OpenRouter').modelExample, concurrency: 2, maxOutputTokens: 12000},
  },
  openai: {
    displayName: 'OpenAI',
    baseUrl: hosted('OpenAI Platform').baseUrl,
    key: true,
    suggested: {model: 'gpt-6.2-sol', concurrency: 2, maxContextTokens: 1000000, maxOutputTokens: 12000},
  },
  deepseek: {
    displayName: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    key: true,
    suggested: {model: 'deepseek-flash', concurrency: 2, maxContextTokens: 1000000, maxOutputTokens: 12000},
  },
  ollama: {
    displayName: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    key: false,
    suggested: {concurrency: 1, maxOutputTokens: 12000},
  },
  lmstudio: {
    displayName: 'LM Studio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    key: false,
    suggested: {concurrency: 1, maxOutputTokens: 12000},
  },
  custom: {displayName: null, baseUrl: null, key: null},
};

const presetsWithModels = () =>
  Object.entries(workerPresets)
    .filter(([, p]) => p.suggested?.model)
    .map(([name, p]) => `${name} (${p.suggested.model})`)
    .join(', ');

export const configKeys = {
  'default-worker': 'The worker that takes tasks with no chosen route (a worker ID)',
  planner: 'The worker that drafts plans (a worker ID)',
  review: 'Who reviews: "app" for your coding app, or the ID of an API reviewer profile',
  'max-tasks': 'How many tasks may run at once across all workers (1-4)',
  'worker-limit': 'How many tasks one worker may run at once: WORKER_ID=N (1-4)',
};

const workersOf = settings => settings.providers.filter(p => p.roles.includes('worker'));
function worker(settings, id) {
  const found = workersOf(settings).find(p => p.id === id);
  if (!found)
    throw Error(
      `No worker called "${id}". Workers: ${
        workersOf(settings)
          .map(p => p.id)
          .join(', ') || 'none'
      }.`,
    );
  return found;
}
function limit(raw, label) {
  const n = Number(raw);
  if (!/^\d+$/.test(String(raw)) || n < 1 || n > 4)
    throw Error(label + ' must be a whole number from 1 to 4');
  return n;
}
function withDefault(settings, workerId) {
  settings.defaults.workerId = workerId;
  if (settings.defaults.routing) settings.defaults.routing.defaultWorkerId = workerId;
}

/** A new settings object with one value changed. The input is not modified. */
export function setConfigValue(current, key, value) {
  const settings = structuredClone(normalizeSettings(current));
  if (settings.schema !== 2) throw Error('Run mosaic migrate first; these settings use the old format.');
  switch (key) {
    case 'default-worker':
      withDefault(settings, worker(settings, value).id);
      break;
    case 'planner':
      settings.defaults.plannerWorkerId = worker(settings, value).id;
      break;
    case 'review':
      if (value === 'app' || value === 'host')
        settings.defaults.review = {source: 'host', hostId: settings.host.id};
      else {
        const reviewer = settings.providers.find(p => p.id === value && p.roles.includes('reviewer'));
        if (!reviewer)
          throw Error(
            `No API reviewer called "${value}". Use "app" or add a reviewer profile with mosaic setup.`,
          );
        settings.defaults.review = {source: 'api', reviewer: {id: reviewer.id, revision: reviewer.revision}};
      }
      break;
    case 'max-tasks':
      settings.serviceMaxConcurrentTasks = limit(value, 'max-tasks');
      break;
    case 'worker-limit': {
      const match = /^([^=]+)=(.+)$/.exec(String(value));
      if (!match) throw Error('Use mosaic config set worker-limit WORKER_ID=N');
      const target = worker(settings, match[1]),
        n = limit(match[2], 'worker-limit');
      target.concurrency = n;
      const group = settings.capacityGroups.find(g => g.id === target.capacityGroup);
      // A shared service's slots never drop below what one of its workers is allowed.
      if (group.limit < n) group.limit = n;
      break;
    }
    default:
      throw Error(
        `Unknown setting "${key}". Settings you can change: ${Object.keys(configKeys).join(', ')}.`,
      );
  }
  return normalizeSettings(settings);
}

function uniqueId(settings, base) {
  let id = base;
  for (let n = 2; settings.providers.some(p => p.id === id); n++) id = `${base}-${n}`;
  return id;
}

/**
 * Add one worker. Returns the new settings and, when the worker needs a key,
 * the private reference its key is saved under. The key itself is never here.
 * @param {any} current
 * @param {{preset?: string, id?: string, model?: string, url?: string, name?: string, key?: boolean, credentialRefs?: string[]}} [options]
 * @returns {any}
 */
export function addWorker(current, {preset = 'custom', id, model, url, name, key, credentialRefs = []} = {}) {
  const settings = structuredClone(normalizeSettings(current));
  if (settings.schema !== 2) throw Error('Run mosaic migrate first; these settings use the old format.');
  const template = workerPresets[preset];
  if (!template)
    throw Error(`Unknown worker type "${preset}". Choose one of: ${Object.keys(workerPresets).join(', ')}.`);
  if (!url && !template.baseUrl)
    throw Error('A custom worker needs --url with its OpenAI-compatible API address.');
  const baseUrl = workerEndpoint(url ?? template.baseUrl);
  const suggested = template.suggested ?? {};
  const usedSuggestedModel = !(typeof model === 'string' && model.trim()) && Boolean(suggested.model);
  if (usedSuggestedModel) model = suggested.model;
  if (typeof model !== 'string' || !model.trim())
    throw Error(
      `Name the model with --model; ${preset} has no suggested model. Presets with suggestions: ${presetsWithModels()}.`,
    );
  const concurrency = suggested.concurrency ?? 1;
  const workerId = identifier(id ?? uniqueId(settings, preset), 'worker ID');
  if (settings.providers.some(p => p.id === workerId))
    throw Error(`A profile called "${workerId}" already exists. Pick another with --id.`);
  if (settings.providers.length >= 16) throw Error('Mosaic holds at most 16 profiles.');
  const needsKey = key ?? template.key ?? !isLoopbackProvider(baseUrl);
  let credentialRef = null;
  if (needsKey) {
    const taken = new Set([
      ...credentialRefs,
      ...settings.providers.map(p => p.credentialRef).filter(Boolean),
    ]);
    credentialRef = workerId + '-key';
    for (let n = 2; taken.has(credentialRef); n++) credentialRef = `${workerId}-key-${n}`;
  }
  // Profiles that reach the same service share its slots.
  const sharing = settings.providers.find(p => p.baseUrl === baseUrl);
  const capacityGroup = sharing?.capacityGroup ?? uniqueId({providers: settings.capacityGroups}, workerId);
  if (!sharing) settings.capacityGroups.push({id: capacityGroup, limit: concurrency});
  settings.providers.push({
    schema: 1,
    id: workerId,
    revision: 'r1',
    displayName: name || template.displayName || workerId,
    transport: 'openai-chat',
    baseUrl,
    model: model.trim(),
    roles: ['worker'],
    capabilities: {
      workerProtocol: 'mosaic-structured-v1',
      transports: ['json'],
      modelDiscovery: 'manual',
      taskKinds: ['coding', 'consult'],
    },
    maxContextTokens: suggested.maxContextTokens ?? null,
    maxOutputTokens: suggested.maxOutputTokens ?? 12000,
    concurrency,
    capacityGroup,
    credentialRef,
    streaming: false,
  });
  if (settings.defaults.workerId === null) {
    settings.defaults.workerId = workerId;
    settings.defaults.plannerWorkerId = workerId;
  }
  return {settings: normalizeSettings(settings), workerId, credentialRef, usedSuggestedModel};
}

/** Remove one worker. Its default, planner and routes move to the next worker. */
export function removeWorker(current, id) {
  const settings = structuredClone(normalizeSettings(current));
  if (settings.schema !== 2) throw Error('Run mosaic migrate first; these settings use the old format.');
  const target = worker(settings, id);
  // A profile that also reviews keeps its reviewer role; only its worker role goes.
  target.roles = target.roles.filter(role => role !== 'worker');
  if (target.roles.length)
    target.capabilities = {...target.capabilities, workerProtocol: null, taskKinds: []};
  else settings.providers = settings.providers.filter(p => p !== target);
  const rest = workersOf(settings),
    next = rest[0]?.id ?? null;
  if (settings.defaults.workerId === id) withDefault(settings, next);
  if (settings.defaults.plannerWorkerId === id) settings.defaults.plannerWorkerId = next;
  if (settings.defaults.routing) {
    if (!next) delete settings.defaults.routing;
    else {
      settings.defaults.routing.rules = settings.defaults.routing.rules.filter(r => r.providerId !== id);
      if (!settings.defaults.routing.rules.length) delete settings.defaults.routing;
    }
  }
  const used = new Set(settings.providers.map(p => p.capacityGroup));
  settings.capacityGroups = settings.capacityGroups.filter(g => used.has(g.id));
  return normalizeSettings(settings);
}

const keyStatus = {
  sealed: 'encrypted, with the key to open them in your login Keychain',
  plain: 'in a private file (run mosaic doctor to encrypt them)',
  none: 'none saved',
  isolated: 'private test file (isolated home)',
};

/**
 * A plain-words view of the settings file.
 * @param {any} settings
 * @param {{file?: any, keys?: any}} [options]
 * @returns {string}
 */
export function formatConfig(settings, {file, keys} = {}) {
  if (!settings) return 'Mosaic is not set up yet. Run mosaic setup to choose your coding app.\n';
  if (settings.schema !== 2) return 'These settings use the old format. Run mosaic migrate to update them.\n';
  const host = getHost(settings.host.id),
    workers = workersOf(settings),
    review = settings.defaults.review;
  const lines = ['Mosaic settings', ''];
  lines.push(`  Coding app     ${host.displayName}`);
  if (review.source === 'host') lines.push(`  Review         in ${host.displayName}`);
  else {
    const p = settings.providers.find(p => p.id === review.reviewer.id);
    lines.push(`  Review         ${p.displayName} (${p.model}) through its API`);
  }
  lines.push(`  Tasks at once  ${settings.serviceMaxConcurrentTasks}`);
  lines.push(
    '',
    workers.length ? `Workers (${workers.length})` : 'Workers: none. Your coding app does the work.',
  );
  for (const p of workers) {
    const tags = [
      settings.defaults.workerId === p.id && 'default',
      settings.defaults.plannerWorkerId === p.id && 'planner',
      ...(settings.defaults.routing?.rules.filter(r => r.providerId === p.id).map(r => r.category) ?? []),
    ].filter(Boolean);
    lines.push(`  ${p.id}${tags.length ? ` [${tags.join(', ')}]` : ''}`);
    lines.push(`      ${p.displayName} · ${p.model}`);
    lines.push(
      `      ${p.baseUrl} · ${isLoopbackProvider(p.baseUrl) ? 'local address (this Mac or a tunnel)' : 'off this Mac'} · key ${p.credentialRef ? 'saved' : 'not needed'} · up to ${p.concurrency} at once`,
    );
  }
  if (file) lines.push('', `Settings file  ${file}`);
  if (keys) lines.push(`API keys       ${keyStatus[keys] ?? keys}`);
  lines.push(
    '',
    'Change a value:  mosaic config set KEY VALUE   (keys: ' + Object.keys(configKeys).join(', ') + ')',
    'Add a worker:    mosaic worker add kimi',
  );
  return lines.join('\n') + '\n';
}

/** Lines that say what a change does, in plain words. */
export function describeChange(before, after) {
  const lines = [],
    was = new Map(before.providers.map(p => [p.id, p])),
    now = new Map(after.providers.map(p => [p.id, p]));
  for (const p of after.providers)
    if (!was.has(p.id))
      lines.push(
        `+ Add worker ${p.id}: ${p.displayName}, model ${p.model}, at ${p.baseUrl}` +
          (isLoopbackProvider(p.baseUrl)
            ? ' (local address: this Mac or a tunnel)'
            : ' (task context leaves this Mac)'),
      );
  for (const p of before.providers) if (!now.has(p.id)) lines.push(`- Remove ${p.id} (${p.displayName})`);
  for (const p of after.providers) {
    const old = was.get(p.id);
    if (old && old.concurrency !== p.concurrency)
      lines.push(`~ ${p.id} runs up to ${p.concurrency} at once (was ${old.concurrency})`);
    if (old && canonical(old.roles) !== canonical(p.roles))
      lines.push(`~ ${p.id} roles: ${p.roles.join(', ')} (was ${old.roles.join(', ')})`);
  }
  const field = (label, a, b) => {
    if (canonical(a ?? null) !== canonical(b ?? null))
      lines.push(`~ ${label}: ${b ?? 'none'} (was ${a ?? 'none'})`);
  };
  field('Default worker', before.defaults.workerId, after.defaults.workerId);
  field('Planner', before.defaults.plannerWorkerId, after.defaults.plannerWorkerId);
  const reviewer = s => (s.defaults.review.source === 'host' ? 'coding app' : s.defaults.review.reviewer.id);
  field('Review', reviewer(before), reviewer(after));
  field('Tasks at once', before.serviceMaxConcurrentTasks, after.serviceMaxConcurrentTasks);
  const routes = s =>
    (s.defaults.routing?.rules ?? []).map(r => `${r.category}→${r.providerId}`).join(', ') || 'none';
  field('Routes', routes(before), routes(after));
  if (!lines.length && canonical(before) !== canonical(after)) lines.push('~ Capacity settings');
  return lines;
}

function parseFlags(args, allowed) {
  const flags = {},
    rest = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      rest.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (!allowed.includes(name)) throw Error(`Unknown option ${arg}`);
    if (['yes', 'no-key', 'key-stdin', 'json'].includes(name)) flags[name] = true;
    else {
      if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw Error(`${arg} needs a value`);
      flags[name] = args[++i];
    }
  }
  return {flags, rest};
}

const configHelp = `mosaic config                 Show your settings in plain words
mosaic config --json          Print the settings file (it never holds keys)
mosaic config path            Print where the settings file is
mosaic config set KEY VALUE   Change one setting, after a preview
mosaic config apply FILE      Save a whole settings file you edited (absolute path)

Settings you can change:
${Object.entries(configKeys)
  .map(([key, text]) => `  ${key.padEnd(15)} ${text}`)
  .join('\n')}
`;
const workerHelp = `mosaic worker list
mosaic worker add TYPE [--model MODEL] [--id ID] [--name NAME] [--url URL] [--no-key] [--key-stdin] [--yes]
mosaic worker remove ID [--yes]

Types: ${Object.keys(workerPresets).join(', ')}
  Without --model, these use a suggested model: ${presetsWithModels()}.
  --model always wins. glm, ollama, lmstudio and custom need --model.
  Hosted types ask for an API key, hidden as you type (or read it from stdin with --key-stdin).
  Without a terminal (for example from a coding chat), Mosaic asks for the key in its own Mac
  pop-up instead, and the chat only learns whether it was saved, cancelled or timed out.
  ollama and lmstudio point at the usual address on this Mac and need no key.
  custom needs --url with any OpenAI-compatible API base URL.
`;

/**
 * Save a changed settings object through the guarded setup journal.
 * Injectable pieces keep the tests on disposable homes.
 * @param {any} paths
 * @param {any} before
 * @param {any} after
 * @param {any} entries
 * @param {any} io
 * @returns {Promise<any>}
 */
async function saveChange(paths, before, after, entries, io) {
  const {readCredentials} = await import('./settings.mjs');
  const {setupPortable} = await import('./portable-setup.mjs');
  const previousCredentials = await readCredentials(paths);
  return setupPortable(
    /** @type {any} */ (paths),
    /** @type {any} */ ({
      output: io.output,
      settings: after,
      ...(io.verifyExecution ? {verifyExecution: io.verifyExecution} : {}),
      ...(io.lifecycle ? {lifecycle: io.lifecycle} : {}),
      ...(io.codexRegistrations ? {codexRegistrations: io.codexRegistrations} : {}),
      approvedChange: {previousSettings: before, previousCredentials, entries},
    }),
  );
}

async function confirmAndSave(paths, before, after, entries, flags, io) {
  const changes = describeChange(before, after);
  if (!changes.length) {
    io.output.write('Nothing to change.\n');
    return true;
  }
  io.output.write('This will change your Mosaic settings:\n' + changes.map(l => '  ' + l).join('\n') + '\n');
  if (!flags.yes && !/^y(es)?$/i.test((await io.ask('Save? [y/N] ')) ?? '')) {
    io.output.write('Nothing saved.\n');
    return false;
  }
  await saveChange(paths, before, after, entries, io);
  io.output.write('Saved. Mosaic restarted with the new settings.\n');
  return true;
}

async function readCurrent(paths) {
  const {readSettings} = await import('./settings.mjs');
  const settings = await readSettings(paths);
  if (!settings) throw Error('Mosaic is not set up yet. Run mosaic setup first.');
  if (settings.schema !== 2) throw Error('These settings use the old format. Run mosaic migrate first.');
  return settings;
}

/** `mosaic config ...`. io: {output, ask(prompt, {secret}), readStdin, ...setup overrides}.
 * @param {any} paths
 * @param {string[]} args
 * @param {any} io
 * @returns {Promise<boolean>}
 */
export async function runConfig(paths, args, io) {
  const {flags, rest} = parseFlags(args, ['json', 'yes']);
  const [sub, ...more] = rest;
  if (!sub) {
    const {readSettings, credentialStorage} = await import('./settings.mjs');
    const settings = await readSettings(paths);
    if (flags.json) {
      // Old-format (schema 1) settings could hold a worker key; never print them.
      if (settings && settings.schema !== 2)
        throw Error('These settings use the old format. Run mosaic migrate first.');
      io.output.write(JSON.stringify(settings, null, 2) + '\n');
      return true;
    }
    let keys;
    try {
      keys = credentialStorage(paths);
    } catch {
      keys = 'unreadable (run mosaic doctor)';
    }
    io.output.write(formatConfig(settings, {file: paths.config, keys}));
    return true;
  }
  if (sub === 'help') {
    io.output.write(configHelp);
    return true;
  }
  if (sub === 'path' && !more.length) {
    io.output.write(paths.config + '\n');
    return true;
  }
  if (sub === 'set' && more.length === 2) {
    const before = await readCurrent(paths);
    return confirmAndSave(paths, before, setConfigValue(before, more[0], more[1]), {}, flags, io);
  }
  if (sub === 'apply' && more.length === 1) {
    if (!path.isAbsolute(more[0])) throw Error('Give the settings file as an absolute path.');
    const {jsonFile} = await import('./files.mjs');
    const before = await readCurrent(paths);
    const after = normalizeSettings(await jsonFile(more[0], {privateFile: true}));
    if (after.schema !== 2) throw Error('That file uses the old settings format.');
    return confirmAndSave(paths, before, after, {}, flags, io);
  }
  throw Error('Use mosaic config [set KEY VALUE | apply FILE | path | help]');
}

/** `mosaic worker ...`.
 * @param {any} paths
 * @param {string[]} args
 * @param {any} io
 * @returns {Promise<boolean>}
 */
export async function runWorker(paths, args, io) {
  const {flags, rest} = parseFlags(args, ['model', 'id', 'name', 'url', 'no-key', 'key-stdin', 'yes']);
  const [sub, ...more] = rest;
  if (!sub || sub === 'help') {
    io.output.write(workerHelp);
    return true;
  }
  if (sub === 'list' && !more.length) {
    const {readSettings} = await import('./settings.mjs');
    const settings = await readSettings(paths);
    const workers = settings?.schema === 2 ? workersOf(settings) : [];
    io.output.write(
      workers.length
        ? workers
            .map(
              p =>
                `${p.id}${settings.defaults.workerId === p.id ? ' (default)' : ''} · ${p.displayName} · ${p.model} · ${p.baseUrl}`,
            )
            .join('\n') + '\n'
        : 'No workers yet. Add one with mosaic worker add TYPE --model MODEL.\n',
    );
    return true;
  }
  if (sub === 'remove' && more.length === 1) {
    const before = await readCurrent(paths);
    const ok = await confirmAndSave(paths, before, removeWorker(before, more[0]), {}, flags, io);
    if (ok)
      io.output.write('Its saved key, if any, stays in the private key store until setup replaces it.\n');
    return ok;
  }
  if (sub === 'add' && more.length === 1) {
    const before = await readCurrent(paths);
    const {readCredentials} = await import('./settings.mjs');
    const existingRefs = Object.keys((await readCredentials(paths)).entries);
    const {settings, workerId, credentialRef, usedSuggestedModel} = addWorker(before, {
      preset: more[0],
      id: flags.id,
      model: flags.model,
      url: flags.url,
      name: flags.name,
      key: flags['no-key'] ? false : undefined,
      credentialRefs: existingRefs,
    });
    if (usedSuggestedModel)
      io.output.write(
        `Using the suggested model ${settings.providers.find(p => p.id === workerId).model}; pass --model to choose another.\n`,
      );
    if (credentialRef && io.keyDialog && !flags['key-stdin'])
      return addWithKeyPrompt(paths, before, settings, workerId, credentialRef, io);
    const entries = {};
    if (credentialRef) {
      const key = flags['key-stdin']
        ? ((await io.readStdin()) ?? '').trim()
        : await io.ask(`API key for ${workerId} (hidden): `, {secret: true});
      if (!key) throw Error('An API key cannot be empty. Use --no-key if this API needs none.');
      entries[credentialRef] = key;
    }
    const ok = await confirmAndSave(paths, before, settings, entries, flags, io);
    if (ok) io.output.write(`Check it can answer with: mosaic doctor --providers\n`);
    return ok;
  }
  throw Error('Use mosaic worker [list | add TYPE --model MODEL | remove ID]');
}

// No terminal is attached (for example a coding chat ran the command), so the
// key is typed into Mosaic's own Mac dialog. Typing it there and choosing Save
// key is the owner's approval of the change the dialog shows; the chat only
// learns saved, cancelled or timed out.
async function addWithKeyPrompt(paths, before, settings, workerId, credentialRef, io) {
  const {promptAndSaveKey, KEY_PROMPT_SECONDS} = await import('./key-prompt.mjs');
  const changes = describeChange(before, settings);
  io.output.write('This will change your Mosaic settings:\n' + changes.map(l => '  ' + l).join('\n') + '\n');
  io.output.write(`Mosaic opened its own key prompt for ${workerId}. Type the key there, not in the chat.\n`);
  const {status} = await promptAndSaveKey({
    message: [
      `Add the worker ${workerId} to Mosaic?`,
      '',
      ...changes,
      '',
      'Paste its API key below. Mosaic keeps it in its private key store and never shows it to your coding chat.',
    ].join('\n'),
    dialog: io.keyDialog,
    seconds: io.keyPromptSeconds ?? KEY_PROMPT_SECONDS,
    save: key => saveChange(paths, before, settings, {[credentialRef]: key}, io),
  });
  if (status === 'saved') {
    io.output.write('Key prompt: saved. Mosaic restarted with the new settings.\n');
    io.output.write('Check it can answer with: mosaic doctor --providers\n');
    return true;
  }
  io.output.write(
    status === 'timed_out'
      ? 'Key prompt: timed out. No key was entered, so nothing was saved.\n'
      : 'Key prompt: cancelled. Nothing was saved.\n',
  );
  return false;
}

async function readAll(stream) {
  let text = '';
  for await (const chunk of stream) {
    text += chunk;
    if (text.length > 4096) throw Error('The key read from stdin is too long.');
  }
  return text;
}

/** CLI entry for `config` and `worker`. Prompts go through the setup prompt session.
 * `keyDialog` replaces Mosaic's Mac key prompt (tests pass a mock).
 * @param {any} paths
 * @param {string} command
 * @param {string[]} args
 * @param {{input?: any, output?: any, keyDialog?: any, [key: string]: any}} [options]
 */
export async function runConfigCommand(paths, command, args, options = {}) {
  const {input = process.stdin, output = process.stdout, keyDialog, ...overrides} = options;
  const run = command === 'worker' ? runWorker : runConfig;
  // A terminal keeps the hidden terminal prompt exactly as before. Without one,
  // a real Mac install asks for keys in Mosaic's own dialog instead.
  if (command === 'worker' && !args.includes('--key-stdin')) {
    const {hasTerminal, keyDialogAvailable, macKeyDialog} = await import('./key-prompt.mjs');
    const dialog = keyDialog ?? (keyDialogAvailable(paths) ? macKeyDialog : null);
    if (dialog && !hasTerminal(input, output)) overrides.keyDialog = dialog;
  }
  if (args.includes('--key-stdin')) {
    // stdin carries the key, so it cannot also answer prompts.
    const ask = async () => {
      throw Error('Add --yes when the key comes from stdin.');
    };
    return run(paths, args, {...overrides, output, ask, readStdin: () => readAll(input)});
  }
  const {askSession} = await import('./setup.mjs');
  return askSession(
    input,
    output,
    ask => run(paths, args, {...overrides, output, ask, readStdin: () => readAll(input)}),
    {interruptMessage: 'Stopped. Nothing was saved.'},
  );
}
