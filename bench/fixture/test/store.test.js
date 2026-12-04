import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {FileStore, createEntry, locateStore} from '../src/index.js';

const scratch = () => mkdtempSync(path.join(tmpdir(), 'tock-store-'));

test('a missing file reads as an empty store', async () => {
  const data = await new FileStore(path.join(scratch(), 'none.json')).load();
  assert.deepEqual(data.entries, []);
});

test('entries survive a save and load', async () => {
  const store = new FileStore(path.join(scratch(), 'nested', 'store.json'));
  const data = await store.load();
  data.entries.push(
    createEntry(
      {date: '2026-11-02', minutes: 90, project: 'acme', note: 'spec', tags: ['billable']},
      data.entries,
    ),
  );
  data.entries.push(createEntry({date: '2026-11-03', minutes: 30, project: 'internal'}, data.entries));
  await store.save(data);
  const again = await new FileStore(store.file).load();
  assert.deepEqual(again.entries, data.entries);
  assert.deepEqual(
    again.entries.map(entry => entry.id),
    ['e1', 'e2'],
  );
});

test('saving leaves no temporary files behind', async () => {
  const dir = scratch();
  const store = new FileStore(path.join(dir, 'store.json'));
  await store.save(await store.load());
  assert.deepEqual(readdirSync(dir), ['store.json']);
});

test('rejects files that are not a valid store', async () => {
  const dir = scratch();
  writeFileSync(path.join(dir, 'broken.json'), '{"version": 1, "entries": [');
  await assert.rejects(new FileStore(path.join(dir, 'broken.json')).load());
  writeFileSync(path.join(dir, 'odd.json'), JSON.stringify({version: 1, entries: 'nope', rates: {}}));
  await assert.rejects(new FileStore(path.join(dir, 'odd.json')).load());
});

test('locates the store from the option, then TOCK_STORE, then home', () => {
  assert.equal(locateStore('/tmp/a.json', {TOCK_STORE: '/tmp/b.json'}), '/tmp/a.json');
  assert.equal(locateStore(undefined, {TOCK_STORE: '/tmp/b.json'}), '/tmp/b.json');
  assert.match(locateStore(undefined, {}), /\.tock\.json$/);
});
