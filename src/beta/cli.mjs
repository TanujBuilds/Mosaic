// @ts-check
import {rm} from 'node:fs/promises';
import {createInterface} from 'node:readline/promises';
import {isEntry} from '../harness/entry.mjs';
import path from 'node:path';

// A catalog lookup needs no project. Require a concrete project or saved work reference.
// Keys saved by an earlier version move into sealed form the next time Mosaic
// opens. If the Keychain is unavailable they stay as they were; doctor says so.
async function sealSavedKeys(paths) {
  try {
    const {credentialStorage, sealCredentialsAtRest} = await import('./settings.mjs');
    if (credentialStorage(paths) === 'plain' && (await sealCredentialsAtRest(paths)))
      process.stdout.write('Provider keys are now encrypted with a key in your login Keychain.\n');
  } catch {}
}

function hasProjectReference(name, input) {
  if (name === 'owner_inbox' && typeof input?.itemId === 'string' && input.itemId.length > 0) return true;
  const refs = [
    input?.goalId,
    input?.taskId,
    input?.operationId,
    input?.ticketId,
    input?.repo,
    input?.manifest?.project?.repo,
  ];
  return refs.some(ref => typeof ref === 'string' && ref.length > 0);
}

function canAttributeCall(hostId, clientName, kind) {
  // The SDK reports this name during the Codex handshake. It is diagnostic metadata only.
  if (hostId === 'codex' || clientName === 'codex-mcp-client')
    return hostId === 'codex' && clientName === 'codex-mcp-client';
  // Other hosts retain their existing explicit connection flow. Only name-matched project activity is new.
  return kind === 'registry_call' || (typeof clientName === 'string' && clientName.toLowerCase() === hostId);
}
const hasId = value => typeof value === 'string' && value.length > 0;
const matchesId = (actual, expected) => hasId(expected) && actual === expected;
const matchingGoalRow = (rows, goalId) =>
  Array.isArray(rows) && rows.some(row => matchesId(row?.goalId, goalId));

// A filter can be echoed even when nothing was found. Count only a saved
// object returned by one of the coordinator's known project operations.
export function observedProjectWork(name, input, result) {
  if (!input || !result || result.isError === true) return false;
  switch (name) {
    case 'assignment_prepare':
    case 'legacy_assignment_prepare':
      return result.status === 'prepared' && hasId(result.goalId);
    case 'goal_get':
      return input.view !== 'request' && matchesId(result.id, input.goalId);
    case 'owner_goal_view':
    case 'goal_activate':
    case 'goal_finalize':
      return matchesId(result.id, input.goalId);
    case 'task_get':
    case 'review_submit':
      return matchesId(result.id, input.taskId);
    case 'task_submit':
      return hasId(result.id) && matchesId(result.goalId, input.goalId);
    case 'operation_get':
      return (
        matchesId(result.id, input.operationId) &&
        result.status === 'completed' &&
        ['native_start', 'native_finish', 'task_integrate'].includes(result.name)
      );
    case 'native_start':
    case 'native_finish':
    case 'task_integrate':
      // A queued operation may still fail before it finds the requested task.
      return result.status === 'completed' && hasId(result.id) && matchesId(result.taskId, input.taskId);
    case 'review_reserve':
      return (
        hasId(result.ticketId) &&
        matchesId(result.binding?.taskId, input.taskId) &&
        matchesId(result.binding?.goalId, input.goalId)
      );
    case 'owner_inbox':
      return (
        (hasId(input.itemId) || hasId(input.goalId)) &&
        Array.isArray(result.items) &&
        result.items.some(
          item =>
            hasId(item?.id) &&
            hasId(item.goalId) &&
            (input.itemId == null || item.id === input.itemId) &&
            (input.goalId == null || item.goalId === input.goalId),
        )
      );
    case 'queue_get':
      return matchingGoalRow(result.execution, input.goalId) || matchingGoalRow(result.review, input.goalId);
    case 'questions_list':
    case 'notifications_list':
      return matchingGoalRow(result, input.goalId);
    case 'project_results':
      // The coordinator resolves a subdirectory to its worktree before finding deliveries.
      return (
        hasId(input.repo) &&
        hasId(result.repo) &&
        Array.isArray(result.deliveries) &&
        result.deliveries.some(row => hasId(row?.goalId) && hasId(row.taskId) && hasId(row.commit))
      );
    default:
      return false;
  }
}

const help = `Mosaic

mosaic                   Open setup, or watch your tasks once set up
mosaic first-task [REPO] Try a guided first task in a project
mosaic act               See what needs your decision
mosaic config            See or change your settings in one place
mosaic worker add TYPE   Add a worker, for example: mosaic worker add kimi (suggested model; --model overrides)
mosaic connect           Connect your coding app
mosaic doctor            Check that everything is working
mosaic --version         Show the installed version

More: mosaic help advanced
`;
const advancedHelp = `Mosaic: advanced commands

mosaic setup             Change the coding app, workers or review settings
mosaic repair            Diagnose a connection, or repair with --worker ID
mosaic queue [GOAL_ID]   Inspect an approved workload and its dependencies
mosaic morning-report [GOAL_ID]  Inspect saved results and recorded usage
mosaic scorecard [GOAL_ID]  Per job: time, first-try results, fix rounds and usage
mosaic config set KEY VALUE  Change one setting (mosaic config help lists them)
mosaic worker list|remove ID  See or remove workers
mosaic preset            Show, save or clear project suggestions
mosaic doctor --providers  Also ask each worker for its model list (no inference)
mosaic status --once     Print saved status and recent handoffs once
mosaic off               Stop starting new work; running work and saved results stay
mosaic on                Allow new work again with the same settings
mosaic rollback VERSION  Switch to a compatible installed version
mosaic prune             Remove unused versions and old finished-work data, after a preview
mosaic recover           Resume an interrupted installation
mosaic migrate           Preview a settings migration; ask before applying
mosaic support-bundle --home ABS [--output ABS]  Preview or save redacted diagnostics
mosaic uninstall         Remove the launcher and app bindings; keep your work
mosaic host-preview --host ID  Preview a manual app registration; writes nothing
mosaic --source core|beta  Watch only the personal core or this installation
mosaic serve             Run the coordinator in the foreground (troubleshooting)
mosaic mcp               Start the app connection bridge (your coding app runs this)
`;

export async function main(args = process.argv.slice(2)) {
  let home;
  if (args[0] === '--home') {
    args.shift();
    home = args.shift();
    if (!home) throw Error('Provide an absolute fixture home');
  }
  if (args.includes('--help') || args[0] === 'help') {
    process.stdout.write(args[0] === 'help' && args[1] === 'advanced' ? advancedHelp : help);
    return;
  }
  if (args[0] === 'support-bundle') {
    args.shift();
    if (home !== undefined) {
      const index = args.indexOf('--home');
      // An isolated managed launcher already supplies its explicit home.
      if (index !== -1 && args[index + 1] === home && args.indexOf('--home', index + 1) === -1)
        args.splice(index, 2);
      args.unshift('--home', home);
    }
    process.exitCode = await (await import('./support-bundle.mjs')).runSupportBundle(args);
    return;
  }
  let source = 'auto';
  const sourceIndex = args.indexOf('--source');
  if (sourceIndex !== -1) {
    source = args[sourceIndex + 1];
    if (!['auto', 'beta', 'core'].includes(source)) throw Error('Observer source must be auto, beta or core');
    args.splice(sourceIndex, 2);
  }
  const {currentHome, locations, jsonFile, saveJson, withLock} = await import('./files.mjs');
  const paths = locations(home ?? currentHome(), !!home),
    command = args.shift();
  if (command === '--version' && !args.length) {
    const {runningPackageVersion} = await import('./hosts/connection-status.mjs');
    process.stdout.write(
      'Mosaic Beta ' + (runningPackageVersion(import.meta.url, paths.versions) ?? '(source checkout)') + '\n',
    );
    return;
  }

  const runOwnerCommand = async (name, args, options = {}) => {
    const commandArgs = /** @type {[any, any, any]} */ ([paths, args, options]);
    if (name === 'act') return (await import('./owner-actions.mjs')).runOwnerAction(...commandArgs);
    if (name === 'repair') {
      if (!(await (await import('./connection-repair.mjs')).runConnectionRepair(...commandArgs)))
        process.exitCode = 1;
      return;
    }
    const result =
      name === 'first-task'
        ? await (
            await import('./first-task.mjs')
          ).runFirstTask(paths, args, {
            readPreset: async repo => (await import('./project-presets.mjs')).readProjectPreset(paths, repo),
          })
        : name === 'preset'
          ? await (await import('./project-presets.mjs')).runProjectPreset(...commandArgs)
          : await (
              await import('./queue.mjs')
            )[{queue: 'runQueue', scorecard: 'runScorecard'}[name] ?? 'runMorningReport'](...commandArgs);
    if (typeof result === 'number' && result !== 0) process.exitCode = result;
  };

  if (sourceIndex !== -1 && command && command !== 'status')
    throw Error('--source is only supported by the terminal observer and status');
  if (['act', 'repair', 'first-task', 'preset', 'queue', 'morning-report', 'scorecard'].includes(command))
    return runOwnerCommand(command, args);
  if (command === 'prune') {
    const [{runPrune}, {askSession}] = await Promise.all([import('./prune.mjs'), import('./setup.mjs')]);
    const ok = await askSession(process.stdin, process.stdout, ask => runPrune(paths, args, {ask}), {
      interruptMessage: 'Stopped. Nothing was removed.',
    });
    if (!ok) process.exitCode = 1;
    return;
  }
  if (command === 'config' || command === 'worker') {
    const {runConfigCommand} = await import('./config-command.mjs');
    if (!(await runConfigCommand(paths, command, args))) process.exitCode = 1;
    return;
  }
  if (command === 'host-preview') {
    if (args.length !== 2 || args[0] !== '--host')
      throw Error('Use mosaic host-preview --host codex|claude-code|cursor|antigravity|grok-build');
    const {previewHostRegistration} = await import('./setup.mjs');
    process.stdout.write(JSON.stringify(previewHostRegistration(paths, args[1]), null, 2) + '\n');
    return;
  }
  if (command === 'connect') {
    if (args.length && (args.length !== 2 || args[0] !== '--host'))
      throw Error('Use mosaic connect [--host codex|claude-code|cursor|antigravity|grok-build]');
    const [
      {readSettings, previewHostRegistration, starter},
      {formatHostRegistrationGuide, formatHostReadiness},
      {readHostConnection},
    ] = await Promise.all([
      import('./setup.mjs'),
      import('./hosts/index.mjs'),
      import('./hosts/connection-evidence.mjs'),
    ]);
    const settings = args.length ? null : await readSettings(paths);
    if (!args.length && !settings)
      throw Error(
        'Run mosaic setup to select a coding app, or use mosaic connect --host ID to see its instructions.',
      );
    const hostId = args[1] ?? settings?.host?.id ?? 'codex';
    const preview = previewHostRegistration(paths, hostId);
    const connection = settings
      ? await readHostConnection(paths, {includeProject: true, settings}).catch(() => null)
      : null;
    process.stdout.write(
      formatHostRegistrationGuide(preview) +
        '\n' +
        formatHostReadiness(hostId, {
          configuration: settings ? 'saved' : 'selected for this guide',
          instructions: 'shown above',
          connection,
          nextAction:
            'In your project chat, ask Mosaic to check its connection with connection_status. Compare the running version with mosaic --version in Terminal.',
        }) +
        '\nStart a task in your coding app with:\n' +
        starter +
        '\n',
    );
    return;
  }
  if (command === 'setup' || (!command && sourceIndex === -1)) {
    let explicitCodex, settings;
    if (args.length === 2 && args[0] === '--config') {
      args.shift();
      const file = args.shift();
      if (!path.isAbsolute(file)) throw Error('Setup config must be an absolute private JSON path');
      const {normalizeSettings} = await import('./settings.mjs');
      settings = await jsonFile(file, {privateFile: true});
      if (normalizeSettings(settings).schema !== 2) throw Error('Use migrate for schema1 settings');
    }
    if (args.length === 2 && args[0] === '--codex') {
      args.shift();
      explicitCodex = args.shift();
    }
    if (args.length) throw Error('Use mosaic setup [--codex /absolute/path/to/codex]');
    const {readSettings, setup, setupComplete} = await import('./setup.mjs');
    if (command === 'setup' || !(await readSettings(paths)) || !(await setupComplete(paths))) {
      if (!(await setup(paths, {explicitCodex, settings}))) process.exitCode = 1;
      else
        process.stdout.write(
          '\nOpen your Git project in your connected coding app and say “Use Mosaic to fix the failing test.” For the Terminal guide, run mosaic first-task.\n',
        );
      return;
    }
  }
  if (!command || command === 'doctor') await sealSavedKeys(paths);
  if (command === 'status' || !command) {
    if (args.length && !(args.length === 1 && args[0] === '--once'))
      throw Error('Use mosaic status [--once]');
    const [{runObserver}, {observerClient}] = await Promise.all([
      import('./observer.mjs'),
      import('./sources.mjs'),
    ]);
    const state = await runObserver({invoke: observerClient(paths, {source}), once: args.includes('--once')});
    if (state.handoff) {
      const {command, args, expectedBinding} = state.handoff;
      return runOwnerCommand(command, args, {
        expectedBinding,
        ...(command === 'repair' ? {openMenu: true} : {}),
      });
    }
    return state;
  }
  if (command === 'rollback') {
    if (args.length !== 1) throw Error('Use mosaic rollback VERSION');
    if (/^0\.1\./.test(args[0])) await (await import('./settings.mjs')).unsealCredentialsAtRest(paths);
    return (await import('./install.mjs')).rollbackVersion(paths, args[0]);
  }
  let providerDiagnostics = false;
  if (command === 'doctor') {
    if (args.length > 1 || (args.length === 1 && args[0] !== '--providers'))
      throw Error('Use mosaic doctor [--providers]');
    providerDiagnostics = args.shift() === '--providers';
  }
  if (args.length) throw Error('Use mosaic --help for command syntax');
  if (command === 'recover') return (await import('./install.mjs')).recoverInstallation(paths);
  if (command === 'off' || command === 'on') {
    return withLock(paths, async () => {
      if (command === 'off') {
        await saveJson(paths.disabled, {schema: 1, disabled: true});
        process.stdout.write(
          'Mosaic is off. New dispatch is blocked; running owners and saved work are retained.\n',
        );
      } else {
        await rm(paths.disabled, {force: true});
        process.stdout.write('Mosaic is on. Existing approval and execution guards still apply.\n');
      }
    });
  }
  if (command === 'migrate') {
    const {previewSettingsMigration, applySettingsMigration, resumeSettingsMigration} = await import(
      './settings.mjs'
    );
    if (await resumeSettingsMigration(paths)) {
      process.stdout.write('Resumed approved settings migration.\n');
      return;
    }
    const preview = await previewSettingsMigration(paths);
    process.stdout.write(JSON.stringify(preview, null, 2) + '\n');
    const rl = createInterface({input: process.stdin, output: process.stdout});
    let approved;
    try {
      approved = await rl.question('Apply this exact lossless migration? [y/N] ');
    } finally {
      rl.close();
    }
    if (/^y(es)?$/i.test(approved.trim())) {
      await applySettingsMigration(paths, preview);
      process.stdout.write('Migration saved; refresh setup to configure portable bindings.\n');
    }
    return;
  }
  if (command === 'doctor') {
    const [{installedLauncher, verifyVersion}, {doctor}] = await Promise.all([
      import('./install.mjs'),
      import('./setup.mjs'),
    ]);
    let valid = false;
    try {
      const {receipt, bytes} = await installedLauncher(paths);
      if (bytes) {
        const manifest = await verifyVersion(path.join(paths.versions, receipt.version), receipt.version);
        valid = manifest.contentHash === receipt.contentHash;
      }
    } catch {}
    process.stdout.write(
      valid
        ? 'OK  Package integrity · installed version verified.\n'
        : 'CHECK  Package integrity · reinstall Mosaic Beta from a verified archive.\n',
    );
    const keys = (await import('./settings.mjs')).credentialStorage(paths);
    if (keys === 'sealed')
      process.stdout.write(
        'OK  Provider keys · encrypted; the key to open them is in your login Keychain.\n',
      );
    if (keys === 'plain') {
      process.stdout.write(
        'CHECK  Provider keys · still in a plain private file. Unlock your login Keychain and run mosaic doctor again.\n',
      );
      valid = false;
    }
    if (!(await doctor(paths, process.stdout, {providers: providerDiagnostics})) || !valid)
      process.exitCode = 1;
    return;
  }
  if (command === 'serve') {
    const [{serveBeta}, {readSettings}] = await Promise.all([
      import('./service.mjs'),
      import('./settings.mjs'),
    ]);
    return serveBeta(paths, await readSettings(paths));
  }
  if (command === 'mcp') {
    const [
      {startMcp},
      {client},
      {readSettings},
      {bridgeConnectionIdentity, recordHostConnection, sameHostConnection},
    ] = await Promise.all([
      import('../harness/mcp.mjs'),
      import('./client.mjs'),
      import('./settings.mjs'),
      import('./hosts/connection-evidence.mjs'),
    ]);
    const {connectionTool, connectionStatus, hostMismatch, runningPackageVersion} = await import(
      './hosts/connection-status.mjs'
    );
    const {installedLauncher} = await import('./install.mjs');
    const invoke = client(paths);
    const currentIdentity = async () => bridgeConnectionIdentity(await readSettings(paths).catch(() => null));
    const identity = await currentIdentity();
    const {hostTools} = await import('./host-tools.mjs');
    const tools = await invoke('tools_list')
      .then(hostTools)
      .catch(() => null);
    const runningVersion = runningPackageVersion(import.meta.url, paths.versions);
    const {chooseWorkflow, pickerInstructions, pickerTool} = await import('./workflow-picker.mjs');
    return startMcp({
      name: 'mosaic-beta',
      instructions: pickerInstructions,
      tools: tools ? [pickerTool, ...tools, connectionTool] : [connectionTool],
      invoke: async (name, input, request) => {
        if (name === connectionTool.name) {
          const launcher = await installedLauncher(paths).catch(() => null);
          const reachable = await invoke('registry_list', {}).then(
            () => true,
            () => false,
          );
          return connectionStatus({
            runningVersion,
            installedVersion: launcher?.bytes ? launcher.receipt.version : null,
            reachable,
            toolsLoaded: tools !== null,
            mismatch: hostMismatch(identity?.hostId, request?.clientName),
          });
        }
        if (name === pickerTool.name)
          return chooseWorkflow(input, request, {
            readSettings: () => readSettings(paths),
            readPreset: async repo => (await import('./project-presets.mjs')).readProjectPreset(paths, repo),
          });
        // The bridge stays bound to the settings it opened with. Retry recording
        // after a mismatch if those settings are restored while the bridge is open.
        const kind =
          name === 'registry_list' ? 'registry_call' : hasProjectReference(name, input) ? 'tool_call' : null;
        const matching =
          kind &&
          identity &&
          canAttributeCall(identity.hostId, request.clientName, kind) &&
          sameHostConnection(identity, await currentIdentity());
        const result =
          name === 'task_integrate'
            ? await (
                await import('./landing-approval.mjs')
              ).confirmLanding(input, request, {
                invoke,
                desktop: !paths.isolated && process.platform === 'darwin',
              })
            : await invoke(name, input);
        if (
          matching &&
          (kind === 'registry_call'
            ? result != null && result.isError !== true
            : observedProjectWork(name, input, result))
        )
          await recordHostConnection(paths, identity, kind).catch(() => false);
        return result;
      },
    });
  }
  if (command === 'uninstall') return (await import('./install.mjs')).uninstall(paths);
  throw Error('Unknown Mosaic Beta command. Run mosaic --help.');
}

if (isEntry(import.meta.url))
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
