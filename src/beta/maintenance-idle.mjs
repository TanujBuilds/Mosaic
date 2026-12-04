// @ts-check
// The coordinator generates UUIDs for goals. Only print a verified record ID in a copyable command.
const goalId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const installedLauncher = '"$HOME/.local/bin/mosaic"';

export function assertIdle(db, {settingsMigration = false, settingsChange = false, offline = false} = {}) {
  if (offline && db.prepare("SELECT id FROM records WHERE kind='lease' AND id='coordinator' LIMIT 1").get())
    throw Error(
      'A coordinator lease remains present during offline maintenance. Wait for startup/shutdown or recover and stop its coordinator before retrying.',
    );
  const revision = db
    .prepare(
      `SELECT revision.id FROM records AS revision JOIN records AS goal
  ON goal.kind='goal' AND goal.id=json_extract(revision.data,'$.goalId')
  WHERE revision.kind='goal_revision' AND json_extract(revision.data,'$.status')='draft'

   AND json_extract(goal.data,'$.status') NOT IN ('completed','partial')
   AND json_extract(goal.data,'$.hash')=json_extract(revision.data,'$.previousHash')
   AND json_extract(goal.data,'$.deadline')>? LIMIT 1`,
    )
    .get(Date.now());
  if (revision)
    throw Error(
      'A prepared revision is still current. Stop and finalize its goal as partial in its host, or supersede the revision, before maintenance.',
    );
  if (
    (settingsMigration || settingsChange) &&
    db
      .prepare("SELECT id FROM records WHERE kind='goal' AND json_extract(data,'$.status')='stopped' LIMIT 1")
      .get()
  )
    throw Error(
      'A stopped approval remains resumable. Retain its exact runtime and settings; resume and finish or finalize it as partial before migration or reconfiguration.',
    );
  const guard = db
    .prepare(
      `SELECT kind,id,json_extract(data,'$.id') AS recordId FROM records WHERE
  (kind='goal' AND json_extract(data,'$.status') IN ('draft','active','paused')) OR
  (kind='task' AND (json_extract(data,'$.owner') IS NOT NULL OR json_extract(data,'$.native.writerActive')=1)) OR
  (kind='task' AND json_extract(data,'$.status')='legacy_reviewing') OR
  (kind='reviewer' AND json_extract(data,'$.status')='reserved') OR
  (kind='planning' AND json_extract(data,'$.status') IN ('running','uncertain')) OR
  (kind='execution_owner' AND json_extract(data,'$.status')!='quiescent') OR
  (kind='operation' AND json_extract(data,'$.status') IN ('pending','retryable','uncertain')) LIMIT 1`,
    )
    .get();
  if (!guard) return;
  if (guard.kind === 'goal' && guard.id === guard.recordId && goalId.test(guard.id)) {
    const lines = ['Mosaic Beta has prepared, active or unresolved work.'];
    if (offline)
      lines.push(
        'The coordinator is stopped. Start it in another Terminal and leave it running:',
        '  ' + installedLauncher + ' serve',
      );
    lines.push(
      'Inspect this blocking goal on your current installation:',
      '  ' + installedLauncher + ' first-task result --goal ' + guard.id,
    );
    lines.push(
      'Resolve the goal in the coding app that hosts it.' +
        (offline ? ' Afterward, press Ctrl-C in the Terminal running the coordinator.' : '') +
        ' Then retry the original command.',
    );
    throw Error(lines.join('\n'));
  }
  throw Error(
    'Mosaic Beta has prepared, active or unresolved work. Resolve it in its host before maintenance.',
  );
}
