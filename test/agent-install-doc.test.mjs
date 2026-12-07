import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

const read = file => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

test('the README points a setup request at the agent install page', async () => {
  const readme = await read('README.md');
  assert.match(readme, /## Agents start here/);
  assert.match(readme, /\[agent install\]\(docs\/AGENT_INSTALL\.md\)/);
  for (const app of ['Claude Code', 'Codex', 'Cursor', 'Grok Build']) assert.match(readme, new RegExp(app));
  assert.match(readme, /plain yes/);
  assert.match(readme, /Never ask for an API key in chat/);
  assert.match(readme, /never edit the app's config files/);
  assert.match(readme, /never run the installer as root/);
  assert.match(readme, /## Install on an Apple Silicon Mac/);
  assert.match(
    readme,
    /curl -fsSL https:\/\/raw\.githubusercontent\.com\/TanujBuilds\/Mosaic\/main\/install\.sh \| \/bin\/sh/,
  );
});

test('agent install covers setup without treating a healthy doctor as a failure', async () => {
  const doc = await read('docs/AGENT_INSTALL.md');
  assert.match(doc, /Claude Code, Codex, Cursor or Grok Build/);
  assert.match(doc, /Node \*\*24\.22\.3\*\*/);
  assert.match(doc, /Do not install Node, and do not clone this repository to run `npm ci`/);
  assert.match(doc, /major macOS version/);
  assert.match(doc, /do not rerun the installer with `sudo`/);
  assert.match(doc, /Git for coding tasks/);
  assert.match(doc, /CHECK  Coding app/);
  assert.match(doc, /CHECK  Connection/);
  assert.match(doc, /Go on to Step 5 when the exit code is 0/);
  assert.doesNotMatch(doc, /no line starts with `CHECK`/);
  assert.match(doc, /mosaic host-preview --host codex\|claude-code\|cursor\|antigravity\|grok-build/);
  assert.match(doc, /\| Grok Build \| `grok-build`/);
  assert.doesNotMatch(doc, /Do not pass `--host grok-build`/);
  assert.match(doc, /does not read the app's config file/);
  assert.match(doc, /registry_list/);
  assert.match(doc, /--key-stdin/);
  assert.match(doc, /mosaic config` shows settings and its file never holds keys/);
  assert.match(doc, /Do not edit the coding app's config files directly/);
  assert.match(doc, /## Manual install/);
  assert.match(doc, /plain yes/);
});
