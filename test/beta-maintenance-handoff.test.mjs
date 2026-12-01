import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {assertIdle} from '../src/beta/maintenance-idle.mjs';

const goalId = 'bf830b03-71bf-4617-850e-d163caf78573';
const otherId = '52cba6da-217d-41f7-851c-310e0798f31c';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE records(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id))');
  const put = (kind, id, fields) =>
    db.prepare('INSERT INTO records VALUES(?,?,?)').run(kind, id, JSON.stringify({id, ...fields}));
  return {db, put};
}

for (const status of ['draft', 'active', 'paused']) {
  test(`maintenance links to the exact ${status} goal on the existing install`, t => {
    const {db, put} = fixture(t);
    put('goal', otherId, {status: 'partial', manifest: {objective: 'foreign private objective'}});
    put('goal', goalId, {
      status,
      manifest: {objective: 'private objective', project: {repo: '/private/project'}},
    });
    const snapshot = () => db.prepare('SELECT * FROM records ORDER BY kind,id').all();
    const before = snapshot();
    for (const offline of [true, false]) {
      assert.throws(
        () => assertIdle(db, {offline}),
        error => {
          assert.ok(error.message.includes('"$HOME/.local/bin/mosaic" first-task result --goal ' + goalId));
          assert.doesNotMatch(error.message, /private/);
          assert.ok(!error.message.includes(otherId));
          assert.match(error.message, /resolve.*host/i);
          assert.match(error.message, /retry/i);
          assert.equal(error.message.includes('"$HOME/.local/bin/mosaic" serve'), offline);
          return true;
        },
      );
    }
    assert.deepEqual(snapshot(), before);
  });
}

test('offline lease remains the first refusal and cannot authorize a second service', t => {
  const {db, put} = fixture(t);
  put('goal', goalId, {status: 'draft'});
  put('lease', 'coordinator', {});
  assert.throws(
    () => assertIdle(db, {offline: true}),
    error => {
      assert.match(error.message, /lease remains/);
      assert.doesNotMatch(error.message, /\.local\/bin\/mosaic|first-task result/);
      return true;
    },
  );
});

test('non-goal ownership stays blocked without guessing another goal', t => {
  const {db, put} = fixture(t);
  put('goal', goalId, {status: 'completed'});
  put('reviewer', otherId, {status: 'reserved'});
  assert.throws(() => assertIdle(db), /prepared, active or unresolved work/);
});

test('an inconsistent or unsafe key cannot enter a recovery command', t => {
  const {db, put} = fixture(t);
  for (const [key, recordId] of [
    [goalId, otherId],
    ['bad name', 'bad name'],
  ]) {
    put('goal', key, {id: recordId, status: 'draft'});
    assert.throws(
      () => assertIdle(db),
      error => {
        assert.match(error.message, /unresolved work/);
        assert.doesNotMatch(error.message, /--goal|bad name/);
        return true;
      },
    );
    db.prepare('DELETE FROM records WHERE id=?').run(key);
  }
  assert.doesNotThrow(() => assertIdle(db, {offline: true}));
});
