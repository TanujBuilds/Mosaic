import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, rm, readdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {hash, label, locations, serviceLabel} from '../src/beta/files.mjs';
import {launchAgent, usesLaunchd, verifyLaunchAgent, startLaunchAgent} from '../src/beta/service.mjs';

// Captured from the code before per-install labels existed. The real install's
// bytes must never change, or every saved launchAgentHash stops matching.
const frozenPlist =
  '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>com.mosaic.beta</string>\n<key>ProgramArguments</key><array><string>/Users/example/.local/bin/mosaic</string><string>serve</string></array>\n<key>WorkingDirectory</key><string>/Users/example/Library/Application Support/Mosaic Beta/state</string>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n<key>ThrottleInterval</key><integer>5</integer>\n<key>ExitTimeOut</key><integer>30</integer>\n<key>StandardOutPath</key><string>/Users/example/Library/Application Support/Mosaic Beta/state/coordinator.log</string>\n<key>StandardErrorPath</key><string>/Users/example/Library/Application Support/Mosaic Beta/state/coordinator-error.log</string>\n</dict></plist>\n';
const frozenHash = 'c1f6441f56d7df1760dc2d2bc36a6d8b921b9ebb3774204a09afdcedd0f89ec4';

test('the real install keeps its service name, plist path and plist bytes', () => {
  const paths = locations('/Users/example', false);
  assert.equal(label, 'com.mosaic.beta');
  assert.equal(paths.label, 'com.mosaic.beta');
  assert.equal(paths.plist, '/Users/example/Library/LaunchAgents/com.mosaic.beta.plist');
  assert.equal(launchAgent(paths), frozenPlist);
  assert.equal(hash(launchAgent(paths)), frozenHash);
});

test('an isolated install derives a stable service name that differs per home', () => {
  const a = locations('/private/tmp/mosaic-a', true),
    b = locations('/private/tmp/mosaic-b', true);
  assert.match(a.label, /^com\.mosaic\.beta\.[0-9a-f]{8}$/u);
  assert.equal(a.label, locations('/private/tmp/mosaic-a', true).label);
  assert.equal(a.label, serviceLabel('/private/tmp/mosaic-a', true));
  assert.notEqual(a.label, b.label);
  assert.notEqual(a.label, label);
  assert.equal(a.plist, path.join('/private/tmp/mosaic-a', 'Library', 'LaunchAgents', a.label + '.plist'));
  const plist = launchAgent(a);
  assert.match(plist, new RegExp(`<key>Label</key><string>${a.label}</string>`, 'u'));
  assert.doesNotMatch(plist, />com\.mosaic\.beta</u);
});

test('an isolated install uses no launchd until it opts in', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'mosaic-label-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const paths = locations(home, true);
  assert.equal(await usesLaunchd(paths), false);
  assert.equal(await verifyLaunchAgent(paths), false);
  assert.equal(await startLaunchAgent(paths), false);
  assert.deepEqual(await readdir(home), []);
  assert.equal(await usesLaunchd(locations('/Users/example', false)), true);
  await mkdir(paths.configDir, {recursive: true, mode: 0o700});
  await writeFile(paths.serviceOptIn, '{"schema":1,"service":true}\n', {mode: 0o600});
  assert.equal(await usesLaunchd(paths), true);
  // Nothing is registered under this fresh label, so verification finds no
  // owned agent (a read-only launchctl print); it never touches the real label.
  assert.equal(await verifyLaunchAgent(paths), false);
});
