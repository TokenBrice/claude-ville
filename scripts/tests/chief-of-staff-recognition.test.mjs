// Hobotnica names one thread per project, and one overall, as its Chief of
// Staff. These tests follow `chiefOfStaffScope` from both sources (the live push
// and the read-only state database) through the server wire, a remote peer and
// the browser to `Agent`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { makeTempDir } from './support/tmp.mjs';
import { AgentManager } from '../../claudeville/src/application/AgentManager.js';
import { Agent } from '../../claudeville/src/domain/entities/Agent.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { WebSocketClient } from '../../claudeville/src/infrastructure/WebSocketClient.js';

const home = makeTempDir('claudeville-chief-of-staff-');
const hobotnicaHome = path.join(home, 'hobotnica');
Object.assign(process.env, {
  HOME: home,
  HOBOTNICA_HOME: hobotnicaHome,
  CLAUDEVILLE_DISABLE_GIT_ENRICHMENT: '1',
});
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const require = createRequire(import.meta.url);
const { HobotnicaPushStore, hobotnicaPush, normalizeChiefOfStaffScope } = require('../../claudeville/adapters/hobotnicaPush.js');
const registry = require('../../claudeville/adapters/index.js');
const { clearT3Cache } = require('../../claudeville/adapters/lib/t3StateDb.js');
const { readT3RootThreadStates } = require('../../claudeville/adapters/lib/t3Lineage.js');
const { buildFullFrame, createJsonPatch, keyedBroadcastState, serializeDelta } = require('../../claudeville/server/broadcastState.js');
const { createPeerSync } = require('../../claudeville/services/peerSync.js');
const { SessionResidency } = require('../../claudeville/services/sessionResidency.js');
const { createPortraitRoutes } = require('../../claudeville/server/portraitRoutes.js');
const { normalizeSession, foldSessionOverlays, getAllSessions, orchestratedThreadState } = registry;

let sqlite = null;
try {
  sqlite = require('node:sqlite');
} catch {
  // The state database tests skip without node:sqlite.
}
const needsSqlite = { skip: !sqlite?.DatabaseSync && 'node:sqlite unavailable' };

const T0 = 1_750_000_000_000;
const dbPath = path.join(hobotnicaHome, 'userdata', 'statev2.sqlite');

function pushAgent(overrides = {}) {
  return {
    key: 'agent-1',
    owningThreadId: 'thread-1',
    origin: 'root',
    title: 'Lead',
    providerDriver: 'claudeAgent',
    nativeSessionId: 'lead',
    cwd: '/work/repo',
    phase: 'thinking',
    updatedAtMs: T0,
    ...overrides,
  };
}

function frame(type, body, overrides = {}) {
  return { protocol: 'hobotnica-telemetry.v1', type, instanceId: 'dev', bootId: 'boot', ...body, ...overrides };
}

function diskRow(overrides = {}) {
  return normalizeSession({
    sessionId: 'lead',
    provider: 'claude',
    agentId: 'lead',
    model: 'claude-sonnet-4-6',
    project: '/work/repo',
    lastActivity: T0,
    turnState: 'working',
    ...overrides,
  });
}

function writeStateDb(threads, { column = false, extraSchema = '' } = {}) {
  clearT3Cache();
  fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new sqlite.DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, title TEXT, payload_json TEXT NOT NULL${column ? ', chief_of_staff_scope TEXT' : ''}
    );
    CREATE TABLE orchestration_v2_projection_run_attempts (
      attempt_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider TEXT NOT NULL, payload_json TEXT NOT NULL
    );
  `);
  for (const { id, threadId = `thread-${id}`, provider = 'claudeAgent', payload = {}, scope = null } of threads) {
    db.prepare(`INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?${column ? ', ?' : ''})`)
      .run(threadId, id, JSON.stringify(payload), ...(column ? [scope] : []));
    db.prepare('INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?, ?)')
      .run(`attempt-${id}`, threadId, provider, JSON.stringify({ nativeThreadId: id }));
  }
  if (extraSchema) db.exec(extraSchema);
  db.close();
}

function dropStateDb() {
  clearT3Cache();
  fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
}

/** Serve `rows()` from the Claude adapter alone. */
function stubAdapters(t, rows) {
  for (const adapter of registry.adapters) {
    t.mock.method(adapter, 'isAvailable', () => adapter.provider === 'claude');
  }
  t.mock.method(registry.adapters.find(({ provider }) => provider === 'claude'), 'getActiveSessions', rows);
  t.after(() => {
    hobotnicaPush.clear();
    registry.invalidateSessionCaches();
    dropStateDb();
  });
}

const scope = session => [session.chiefOfStaffScope, session.hobotnica?.chiefOfStaffScope];

test('a scope is project or global in any case, and everything else is null', () => {
  for (const [value, expected] of [
    ['project', 'project'], ['global', 'global'], [' Project ', 'project'], ['GLOBAL\n', 'global'],
    ['', null], ['team', null], ['projects', null], [null, null], [undefined, null], [true, null], [1, null],
    [['project'], null], [{ scope: 'global' }, null],
  ]) {
    assert.equal(normalizeChiefOfStaffScope(value), expected, `server ${JSON.stringify(value)}`);
    assert.equal(new Agent({ id: 'a', chiefOfStaffScope: value }).chiefOfStaffScope, expected, `browser ${JSON.stringify(value)}`);
  }
});

test('a snapshot supplies the scope under either name and drops an invalid one', () => {
  for (const [fields, expected] of [
    [{ chiefOfStaffScope: 'project' }, 'project'],
    [{ chiefOfStaffScope: ' GLOBAL ' }, 'global'],
    [{ cosScope: 'Project' }, 'project'],
    [{ chiefOfStaffScope: null, cosScope: 'global' }, 'global'],
    [{ chiefOfStaffScope: 'global', cosScope: 'project' }, 'global'],
    [{ chiefOfStaffScope: 'emperor', cosScope: 'project' }, null],
    [{ chiefOfStaffScope: { scope: 'global' } }, null],
    [{}, null],
  ]) {
    const store = new HobotnicaPushStore({ now: () => T0 });
    store.ingest(frame('snapshot', { agents: [pushAgent(fields)] }));
    for (const options of [{}, { normalizeSession }]) {
      const [row] = store.fold([diskRow()], T0, options);
      assert.equal(row.sessionId, 'lead');
      assert.deepEqual(scope(row), [expected, expected ?? undefined], JSON.stringify(fields));
    }
  }
});

test('a chunked snapshot and later deltas set, move and clear the scope', () => {
  const store = new HobotnicaPushStore({ now: () => T0 });
  const fold = () => {
    const rows = store.fold([diskRow(), diskRow({ sessionId: 'other', agentId: 'other' })], T0, { normalizeSession });
    return Object.fromEntries(rows.map(row => [row.sessionId, row.chiefOfStaffScope]));
  };
  const other = pushAgent({ key: 'agent-2', owningThreadId: 'thread-2', nativeSessionId: 'other' });
  const part = { snapshotId: 's', seq: 1, totalChunks: 2 };
  store.ingest(frame('snapshot', { agents: [pushAgent({ chiefOfStaffScope: 'project' })], chunkIndex: 0 }, part));
  store.ingest(frame('snapshot', { agents: [other], chunkIndex: 1 }, part));
  assert.deepEqual(fold(), { lead: 'project', other: null });

  store.ingest(frame('delta', { seq: 2, upserts: [pushAgent({ chiefOfStaffScope: 'GLOBAL' })] }));
  assert.deepEqual(fold(), { lead: 'global', other: null });

  store.ingest(frame('delta', { seq: 3, upserts: [pushAgent(), { ...other, cosScope: 'global' }] }));
  assert.deepEqual(fold(), { lead: null, other: 'global' });

  store.ingest(frame('delta', { seq: 4, upserts: [{ ...other, chiefOfStaffScope: 'nobody' }] }));
  assert.deepEqual(fold(), { lead: null, other: null });

  store.ingest(frame('snapshot', { seq: 5, agents: [pushAgent({ chiefOfStaffScope: 'project' })] }));
  store.ingest(frame('delta', { seq: 6, removes: ['agent-1'] }));
  assert.deepEqual(fold(), { lead: null, other: null });
});

test('a pushed scope wins over the one on disk, and a frame without one keeps it', () => {
  for (const [disk, pushed, expected] of [
    ['project', 'global', 'global'], ['global', 'project', 'project'],
    ['project', undefined, 'project'], ['project', null, 'project'], ['global', 'invalid', 'global'],
    [null, 'project', 'project'],
  ]) {
    const store = new HobotnicaPushStore({ now: () => T0 });
    store.ingest(frame('snapshot', { agents: [pushAgent({ chiefOfStaffScope: pushed })] }));
    const [row] = store.fold([diskRow({ chiefOfStaffScope: disk })], T0, { normalizeSession });
    assert.equal(row.hobotnica.threadId, 'thread-1');
    assert.deepEqual(scope(row), [expected, expected], `${disk} on disk, ${pushed} pushed`);
  }
});

test('a live cwd replaces an inferred read directory, its Git checkout and working-set base', () => {
  const store = new HobotnicaPushStore({ now: () => T0 });
  const cwd = path.join(home, 'hq');
  const filename = path.join(cwd, 'notes.md');
  const inferred = path.join(home, 'claude-ville');
  const disk = diskRow({
    project: inferred, repoRoot: inferred, projectName: 'claude-ville', workdir: inferred,
    worktree: { name: 'claude-ville', path: inferred, isMain: true },
    workingSet: [{ path: filename, op: 'read', at: T0 - 1, source: 'transcript' }],
  });
  store.ingest(frame('snapshot', { agents: [pushAgent({ cwd, workingSet: [{ path: 'notes.md', op: 'write', at: T0 }] })] }));
  const [withoutGit] = store.fold([disk], T0);
  assert.equal(withoutGit.project, cwd);
  assert.equal(withoutGit.workdir, cwd);
  assert.equal(withoutGit.projectName, 'hq');
  assert.equal(withoutGit.repoRoot, null);
  assert.equal(withoutGit.worktree, null);
  assert.deepEqual(withoutGit.workingSet, [{ path: 'notes.md', op: 'write', at: T0, source: 'push' }]);
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  try {
    delete process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT;
    const [withGit] = store.fold([disk], T0, { normalizeSession });
    assert.equal(withGit.repoRoot, fs.realpathSync(cwd));
    assert.deepEqual(withGit.worktree, { name: 'hq', path: fs.realpathSync(cwd), isMain: true });
    assert.equal(disk.repoRoot, inferred, 'the provider cache is unchanged');
  } finally {
    process.env.CLAUDEVILLE_DISABLE_GIT_ENRICHMENT = '1';
  }
});

test('push-only GLM and DeepSeek villagers carry the scope of their frame', () => {
  for (const [provider, driver] of [['zai', 'glm'], ['deepseek', 'deepseek']]) {
    const store = new HobotnicaPushStore({ now: () => T0 });
    const agent = fields => pushAgent({ providerDriver: driver, nativeSessionId: null, ...fields });
    const read = (options = { normalizeSession }) => store.fold([], T0, options)[0];
    store.ingest(frame('snapshot', { agents: [agent({ cosScope: 'Global' })] }));
    assert.equal(read().sessionId, `${provider}-hbt-thread-1`);
    assert.equal(read().hobotnica.pushOnly, true);
    assert.deepEqual(scope(read()), ['global', 'global']);
    assert.deepEqual(scope(read({})), ['global', 'global'], 'before normalization too');
    store.ingest(frame('delta', { upserts: [agent()] }));
    assert.deepEqual(scope(read()), [null, undefined]);
    assert.deepEqual(scope(read({})), [null, undefined]);
  }
});

test('normalizeSession keeps the row and its thread identity in step', () => {
  const hobotnica = { threadId: 'thread-1' };
  for (const [fields, expected] of [
    [{ chiefOfStaffScope: ' Project ', hobotnica }, 'project'],
    [{ hobotnica: { ...hobotnica, chiefOfStaffScope: 'GLOBAL' } }, 'global'],
    [{ chiefOfStaffScope: 'global', hobotnica: { ...hobotnica, chiefOfStaffScope: 'project' } }, 'global'],
    [{ chiefOfStaffScope: 'invalid', hobotnica: { ...hobotnica, chiefOfStaffScope: 'project' } }, null],
    [{ hobotnica }, null],
  ]) {
    const row = diskRow(fields);
    assert.deepEqual(scope(row), [expected, expected ?? undefined], JSON.stringify(fields));
    assert.equal(row.hobotnica.threadId, 'thread-1');
    assert.deepEqual(scope(normalizeSession(row)), scope(row), 'a second pass changes nothing');
  }
  const plain = diskRow({ chiefOfStaffScope: 'project' });
  assert.deepEqual([plain.chiefOfStaffScope, plain.hobotnica], ['project', null]);
});

test('the state database supplies the scope with and without its own column', needsSqlite, () => {
  const ids = ['by-payload', 'by-column', 'both', 'invalid', 'plain'];
  const threads = [
    { id: 'by-payload', payload: { chiefOfStaffScope: 'Project' } },
    { id: 'by-column', scope: ' GLOBAL ' },
    { id: 'both', payload: { chiefOfStaffScope: 'project' }, scope: 'global' },
    { id: 'invalid', payload: { chiefOfStaffScope: 'emperor' }, scope: 'emperor' },
    { id: 'plain' },
  ];
  try {
    for (const [column, expected] of [
      [false, ['project', null, 'project', null, null]],
      [true, ['project', 'global', 'global', null, null]],
    ]) {
      writeStateDb(threads, { column });
      const { states, unavailable } = readT3RootThreadStates('claudeAgent', ids);
      assert.equal(unavailable, false);
      assert.deepEqual([...states.keys()].sort(), [...ids].sort());
      assert.deepEqual(ids.map(id => states.get(id).chiefOfStaffScope ?? null), expected, `column: ${column}`);
    }
    assert.equal(orchestratedThreadState({ provider: 'claude', sessionId: 'both' }).chiefOfStaffScope, 'global');
    assert.equal(orchestratedThreadState({ provider: 'claude', sessionId: 'plain' }).chiefOfStaffScope ?? null, null);
    assert.equal(orchestratedThreadState({ provider: 'claude', sessionId: 'unknown' }), null);
  } finally {
    dropStateDb();
  }
});

test('thread paths prefer the worktree column, JSON, then a compatible project table', needsSqlite, t => {
  t.after(dropStateDb);
  const threads = [
    { id: 'column', threadId: '  Thread-Case  ', payload: { worktreePath: '/json/ignored' } },
    { id: 'payload', payload: { worktreePath: ' /json/branch ' } },
    { id: 'workspace', payload: { worktreePath: '' } },
    { id: 'plain' },
  ];
  const read = () => {
    const { states, unavailable } = readT3RootThreadStates('claudeAgent', threads.map(t => t.id));
    assert.equal(unavailable, false);
    assert.equal(states.get('column').threadId, 'Thread-Case');
    return threads.map(t => states.get(t.id).projectPath ?? null);
  };
  const project = "CREATE TABLE projects (project_id TEXT, workspace_root TEXT); INSERT INTO projects VALUES ('p','/fallback');";
  const projected = "CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT); INSERT INTO projection_projects VALUES ('p','/live');";
  writeStateDb(threads, { extraSchema: projected });
  assert.deepEqual(read(), ['/json/ignored', '/json/branch', null, null], 'no project_id on threads');
  for (const [schema, expected] of [
    [projected + project, '/live'], [project, '/fallback'],
    ['CREATE TABLE projection_projects (project_id TEXT);' + project, '/fallback'],
    ['CREATE TABLE projects (workspace_root TEXT);', null], ['', null],
  ]) {
    writeStateDb(threads, { extraSchema: `
      ALTER TABLE orchestration_v2_projection_threads ADD COLUMN worktree_path TEXT;
      ALTER TABLE orchestration_v2_projection_threads ADD COLUMN project_id TEXT;
      UPDATE orchestration_v2_projection_threads SET project_id = 'p',
        worktree_path = CASE WHEN title = 'column' THEN '/worktree' ELSE ' ' END WHERE title != 'plain';
      ${schema}
    ` });
    assert.deepEqual(read(), ['/worktree', '/json/branch', expected, null]);
  }
});

test('idle chiefs and ordinary leads retain their thread portrait and checkout across push folds', needsSqlite, t => {
  const now = Date.now();
  const inferred = '/work/claude-ville';
  stubAdapters(t, () => ['lead', 'plain'].map(id => diskRow({
    sessionId: id, agentId: id, turnState: 'awaiting_input', awaitingSince: now, lastActivity: now,
    project: inferred, workdir: inferred, repoRoot: inferred, worktree: { path: inferred },
  })));
  writeStateDb([{ id: 'lead', payload: { chiefOfStaffScope: 'project' } }, { id: 'plain' }], {
    extraSchema: `
      ALTER TABLE orchestration_v2_projection_threads ADD COLUMN project_id TEXT DEFAULT 'p';
      CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT);
      INSERT INTO projection_projects VALUES ('p','/work/hq');
    `,
  });
  const cold = getAllSessions(120_000, { force: true });
  assert.equal(cold.length, 2);
  const routes = createPortraitRoutes({ getLiveSessionsForPortrait: () => cold, getCachedTeams: () => [] });
  for (const row of cold) {
    assert.equal(row.project, '/work/hq');
    assert.equal(row.workdir, row.project);
    assert.equal(row.repoRoot, null);
    assert.equal(row.worktree, null);
    assert.equal(row.hobotnica.threadId, `thread-${row.sessionId}`);
    assert.equal(row.hobotnica.pushOnly, false);
    assert.deepEqual(normalizeSession(row).hobotnica, row.hobotnica);
    let matched;
    routes.handleGetPortrait({ method: 'HEAD', headers: {} }, {
      writeHead(status, headers) { matched = [status, headers['X-ClaudeVille-Identity']]; }, end() {},
    }, new URL(`http://fixture/api/portrait?threadId=${row.hobotnica.threadId}`));
    assert.deepEqual(matched, [200, 'matched']);
  }
  hobotnicaPush.ingest(frame('snapshot', { agents: [pushAgent({
    owningThreadId: 'live-thread', cwd: '/work/pharos-watch', waveId: 'wave', updatedAtMs: now,
  })] }));
  const live = getAllSessions(120_000, { overlayOnly: true }).find(row => row.sessionId === 'lead');
  assert.equal(live.project, '/work/pharos-watch');
  assert.equal(live.hobotnica.instanceId, 'dev');
  assert.equal(live.hobotnica.threadId, 'live-thread');
  assert.equal(live.hobotnica.waveId, 'wave');
  hobotnicaPush.clear();
  const [resident] = foldSessionOverlays([live], now);
  assert.deepEqual(resident.hobotnica, live.hobotnica, 'do not replace richer push metadata');
  assert.equal(resident.project, '/work/hq');
});

test('a cold start recognizes every provider\'s lead from the state database, and a push then wins', needsSqlite, (t) => {
  const now = Date.now();
  const row = (sessionId, fields) => ({
    sessionId, provider: 'claude', agentId: sessionId, model: 'claude-sonnet-4-6', project: '/work/repo',
    lastActivity: now, turnState: 'working', turnStartedAt: now, ...fields,
  });
  stubAdapters(t, () => [
    row('lead'), row('plain'), row('unknown'),
    row('child', { parentSessionId: 'lead', agentType: 'sub-agent' }),
    row('antigravity-neon', { provider: 'antigravity', agentId: 'neon' }),
  ]);
  writeStateDb([
    { id: 'lead', payload: { chiefOfStaffScope: 'project' } },
    { id: 'plain' },
    { id: 'child', payload: { chiefOfStaffScope: 'project' } },
    { id: 'neon', provider: 'antigravity', payload: { chiefOfStaffScope: 'global' } },
  ]);
  const read = options => Object.fromEntries(getAllSessions(120_000, options).map(session => [session.sessionId, scope(session)]));
  assert.deepEqual(read({ force: true }), {
    lead: ['project', 'project'], plain: [null, undefined], unknown: [null, undefined], child: [null, undefined],
    'antigravity-neon': ['global', 'global'],
  });

  hobotnicaPush.ingest(frame('snapshot', {
    agents: [
      pushAgent({ chiefOfStaffScope: 'global', updatedAtMs: now }),
      pushAgent({ key: 'neon', owningThreadId: 'thread-neon', providerDriver: 'antigravity', nativeSessionId: 'neon', updatedAtMs: now }),
    ],
  }));
  const live = read({ overlayOnly: true });
  assert.deepEqual(live.lead, ['global', 'global'], 'the push wins');
  assert.deepEqual(live['antigravity-neon'], ['global', 'global'], 'a frame without a scope keeps the recorded one');

  hobotnicaPush.clear();
  assert.deepEqual(read({ overlayOnly: true }).lead, ['project', 'project'], 'the recorded scope returns when the push ends');
});

test('a locked state database keeps the last scope and a changed one replaces it', needsSqlite, (t) => {
  const now = Date.now();
  stubAdapters(t, () => [{ sessionId: 'lead', provider: 'claude', agentId: 'lead', lastActivity: now, turnState: 'working' }]);
  writeStateDb([{ id: 'lead', payload: { chiefOfStaffScope: 'project' } }]);
  const read = () => getAllSessions(120_000, { force: true })[0].chiefOfStaffScope;
  assert.equal(read(), 'project');

  clearT3Cache();
  const writer = new sqlite.DatabaseSync(dbPath);
  try {
    writer.exec('BEGIN EXCLUSIVE');
    assert.equal(orchestratedThreadState({ provider: 'claude', sessionId: 'lead' }).unavailable, true);
    assert.equal(read(), 'project');
    writer.exec('ROLLBACK');
  } finally {
    writer.close();
  }

  writeStateDb([{ id: 'lead' }]);
  assert.equal(read(), null);
});

test('a finished lead held by residency gives up a scope that moved to another thread', needsSqlite, () => {
  const now = Date.now();
  try {
    const residency = new SessionResidency({ threadState: orchestratedThreadState });
    writeStateDb([{ id: 'lead', payload: { chiefOfStaffScope: 'global' } }]);
    hobotnicaPush.ingest(frame('snapshot', { agents: [pushAgent({ chiefOfStaffScope: 'global', phase: 'idle', updatedAtMs: now })] }));
    const live = foldSessionOverlays([diskRow({ lastActivity: now, turnState: 'awaiting_input', awaitingSince: now })], now);
    assert.deepEqual(scope(live[0]), ['global', 'global']);
    residency.merge(live, now);
    const resident = () => foldSessionOverlays(residency.merge([], now), now)[0];
    assert.deepEqual(scope(resident()), ['global', 'global']);

    writeStateDb([{ id: 'lead' }]);
    hobotnicaPush.ingest(frame('delta', { upserts: [pushAgent({ phase: 'idle', updatedAtMs: now })] }));
    assert.equal(resident().sessionId, 'lead');
    assert.deepEqual(scope(resident()), [null, undefined]);
  } finally {
    hobotnicaPush.clear();
    dropStateDb();
  }
});

test('full frames and v2 deltas carry the scope to the browser\'s agents', (t) => {
  const previousWindow = globalThis.window;
  globalThis.window = { location: { protocol: 'http:', host: 'fixture.invalid' } };
  const client = new WebSocketClient();
  const resyncs = [];
  client.send = message => resyncs.push(message);
  const world = new World();
  const manager = new AgentManager(world, null);
  const unsubscribe = eventBus.on('ws:update', message => manager.handleWebSocketMessage(message));
  t.after(() => {
    unsubscribe();
    manager.stop();
    client.disconnect();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });

  const store = new HobotnicaPushStore({ now: () => T0 });
  const stateWith = (chiefOfStaffScope) => {
    store.ingest(frame('snapshot', { agents: [pushAgent({ chiefOfStaffScope })] }));
    const sessions = store.fold([diskRow(), diskRow({ sessionId: 'other', agentId: 'other' })], T0, { normalizeSession });
    return JSON.parse(JSON.stringify({
      sessions, gitEventFields: [], gitEventStringTables: {}, gitEventsById: {}, collisions: [], teams: [], usage: null,
    }));
  };
  const seen = () => [world.agents.get('lead').chiefOfStaffScope, world.agents.get('lead').hobotnica.chiefOfStaffScope];

  let state = stateWith('project');
  client._handleMessage(JSON.parse(JSON.stringify(buildFullFrame(state, { server: {}, seq: 1, scanning: false, staleAt: null }))));
  assert.deepEqual(seen(), ['project', 'project']);
  assert.equal(world.agents.get('other').isChiefOfStaff, false);

  let seq = 1;
  for (const [next, ops, expected] of [
    ['global', ['replace', 'replace'], ['global', 'global']],
    [null, ['remove', 'replace'], [null, undefined]],
    ['project', ['add', 'replace'], ['project', 'project']],
  ]) {
    const nextState = stateWith(next);
    const patch = createJsonPatch(keyedBroadcastState(state), keyedBroadcastState(nextState));
    assert.deepEqual(patch.map(({ op, path: target }) => [op, target]).sort((a, b) => b[1].localeCompare(a[1])), [
      [ops[0], '/sessionsById/lead/hobotnica/chiefOfStaffScope'],
      [ops[1], '/sessionsById/lead/chiefOfStaffScope'],
    ], 'the scope is the only change');
    const delta = serializeDelta(patch, JSON.stringify(nextState), seq, T0);
    assert.ok(delta);
    client._handleMessage(JSON.parse(delta));
    assert.deepEqual(seen(), expected);
    state = nextState;
    seq++;
  }
  assert.deepEqual(resyncs, []);
});

test('a peer\'s scope survives sync, a changed snapshot and an id collision', async (t) => {
  const remote = chiefOfStaffScope => normalizeSession({
    sessionId: 'lead', provider: 'claude', lastActivity: T0, chiefOfStaffScope, hobotnica: { threadId: 'thread-1' },
  });
  let sessions = [remote('global')];
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/api/teams' ? { teams: [] } : { sessions, collisions: [] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const changes = [];
  const peerSync = createPeerSync({
    peers: [{ id: 'mac', url: `http://127.0.0.1:${server.address().port}` }],
    onChange: change => changes.push(change), log: () => {}, warn: () => {},
  });
  t.after(async () => {
    peerSync.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  await peerSync._test.pollNow('mac');
  const [alone] = peerSync.mergeWithLocal([], []).sessions;
  assert.equal(alone.host.remote, true);
  assert.deepEqual(scope(alone), ['global', 'global']);

  const [local, renamed] = peerSync.mergeWithLocal([diskRow({ chiefOfStaffScope: 'project' })], []).sessions;
  assert.equal(local.chiefOfStaffScope, 'project');
  assert.equal(renamed.sessionId, 'peer:mac:lead');
  assert.deepEqual(scope(renamed), ['global', 'global']);

  sessions = [remote(null)];
  await peerSync._test.pollNow('mac');
  assert.equal(changes.length, 2, 'a scope change alone is a new snapshot');
  assert.deepEqual(scope(peerSync.mergeWithLocal([], []).sessions[0]), [null, undefined]);
});

test('Agent exposes the tier and normalizes an update only when it names the scope', () => {
  const agent = new Agent({ id: 'a' });
  const tier = () => [agent.chiefOfStaffScope, agent.isChiefOfStaff, agent.isProjectChiefOfStaff, agent.isGlobalChiefOfStaff];
  assert.deepEqual(tier(), [null, false, false, false]);
  agent.update({ chiefOfStaffScope: ' PROJECT ' });
  assert.deepEqual(tier(), ['project', true, true, false]);
  agent.update({ model: 'claude-opus-4-6' });
  assert.deepEqual(tier(), ['project', true, true, false], 'a partial update leaves it alone, like host');
  agent.update({ chiefOfStaffScope: 'global' });
  assert.deepEqual(tier(), ['global', true, false, true]);
  for (const cleared of [null, undefined, 'emperor']) {
    agent.update({ chiefOfStaffScope: 'global' });
    agent.update({ chiefOfStaffScope: cleared });
    assert.deepEqual(tier(), [null, false, false, false]);
  }
});

test('AgentManager forwards the scope and clears it when a session no longer has one', (t) => {
  const world = new World();
  const manager = new AgentManager(world, null);
  t.after(() => manager.stop());
  const read = (fields) => {
    manager.handleWebSocketMessage({
      sessions: [{ sessionId: 'lead', provider: 'claude', turnState: 'working', lastActivity: Date.now(), ...fields }], teams: [],
    });
    return world.agents.get('lead').chiefOfStaffScope;
  };
  assert.equal(read({ chiefOfStaffScope: 'Project' }), 'project');
  const agent = world.agents.get('lead');
  assert.equal(read({ chiefOfStaffScope: 'global' }), 'global');
  assert.equal(read({ hobotnica: { threadId: 'thread-1', chiefOfStaffScope: 'project' } }), 'project', 'the thread identity is the fallback');
  assert.equal(read({ chiefOfStaffScope: null }), null);
  assert.equal(read({ chiefOfStaffScope: 'global' }), 'global');
  assert.equal(read({}), null, 'a session without the field clears it');
  assert.equal(world.agents.get('lead'), agent, 'the same villager throughout');
});
