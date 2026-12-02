import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {compareVersions, isPrerelease, VERSION, versionLabel} from '../scripts/lib/release-version.mjs';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('release versions are X.Y.Z or X.Y.Z-beta.N only', () => {
  for (const v of ['0.2.0', '0.2.0-beta.1', '0.2.1', '1.0.0', '0.1.0-beta.297'])
    assert.ok(VERSION.test(v), v);
  for (const v of ['298', '0.2.0-rc.1', '0.2', 'v0.2.0', '0.2.0-beta', '01.2.0', '0.2.0-beta.01', '0.2.0 '])
    assert.ok(!VERSION.test(v), v);
});

test('every installed-side version check accepts the release shapes', () => {
  // These files are what an installed Mac runs; a version they reject cannot ship.
  const guide = read('distribution/onboarding/guide.sh');
  const part = '(?:0|[1-9][0-9]{0,8})';
  assert.ok(
    guide.includes('/\\A$part\\.$part\\.$part(?:-beta\\.$part)?\\z/'),
    'guide.sh version rule changed',
  );
  const guideRule = new RegExp(`^${part}\\.${part}\\.${part}(?:-beta\\.${part})?$`);
  const installer = read('install.sh');
  assert.ok(installer.includes('(?:-beta\\.(0|[1-9][0-9]{0,8}))?\\z/'), 'install.sh version rule changed');
  const receipt = /^\d+\.\d+\.\d+(?:-beta\.\d+)?$/;
  assert.ok(read('src/beta/install.mjs').includes(`const versionPattern = ${receipt};`));
  for (const v of ['0.2.0', '0.2.0-beta.1', '0.2.1-beta.3', '1.0.0']) {
    assert.ok(guideRule.test(v), `guide.sh rejects ${v}`);
    assert.ok(receipt.test(v), `install receipts reject ${v}`);
  }
});

test('versions order like install.sh: a pre-release comes before its release', () => {
  const ordered = [
    '0.1.0-beta.297',
    '0.1.0-beta.298',
    '0.1.0',
    '0.2.0-beta.1',
    '0.2.0-beta.2',
    '0.2.0-beta.10',
    '0.2.0',
    '0.2.1-beta.1',
    '0.2.1',
    '0.10.0',
    '1.0.0',
  ];
  for (let i = 0; i < ordered.length; i++)
    for (let j = 0; j < ordered.length; j++)
      assert.equal(
        compareVersions(ordered[i], ordered[j]),
        Math.sign(i - j),
        `${ordered[i]} vs ${ordered[j]}`,
      );
  assert.throws(() => compareVersions('0.2.0-rc.1', '0.2.0'), /Unfamiliar version/);
});

test('labels and pre-release flags', () => {
  assert.equal(versionLabel('0.1.0-beta.297'), 'Beta .297');
  assert.equal(versionLabel('0.2.0-beta.1'), '0.2.0 beta 1');
  assert.equal(versionLabel('0.2.0'), '0.2.0');
  assert.ok(isPrerelease('0.2.0-beta.1'));
  assert.ok(!isPrerelease('0.2.0'));
  // The README sentence the pin step rewrites must name the pinned release this way.
  const pinned = read('install.sh').match(/^my \$version = '([^']+)';$/m)[1];
  assert.ok(read('README.md').includes(`Mosaic ${versionLabel(pinned)} release`));
});
