import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { makeTempDir } from './support/tmp.mjs';

import { AgentManager } from '../../claudeville/src/application/AgentManager.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { ambientFileKnots } from '../../claudeville/src/presentation/character-mode/RelationshipState.js';
import { formatElapsed } from '../../claudeville/src/presentation/shared/Formatters.js';

const require = createRequire(import.meta.url);
const { detectCollisions, normalizedWorkingSet, DEPARTED_GRACE_MS } = require('../../claudeville/services/workingSet.js');
const { normalizeSession } = require('../../claudeville/adapters/index.js');
const ompAdapter = require('../../claudeville/adapters/omp.js');

function session(id, project, workingSet, extra = {}) {
    return {
        sessionId: id,
        project,
        turnState: 'working',
        lastActivity: Date.now(),
        workingSet,
        ...extra,
    };
}

function file(pathname, op, at = 1) {
    return { path: pathname, op, at, source: 'transcript' };
}

test('working-set normalization always returns a Map', () => {
    for (const input of [undefined, {}, { workingSet: null }, { workingSet: {} }, { workingSet: [] }]) {
        assert.deepEqual(normalizedWorkingSet(input), new Map());
    }
    assert.deepEqual(normalizedWorkingSet({ workingSet: [file(' src/router.ts ', 'write')] }),
        new Map([['src/router.ts', { op: 'write', at: 1 }]]));
});

test('two sessions writing the same canonical project path yield one loud collision', () => {
    const sessions = [
        session('alpha', '/work/project', [file('src/router.ts', 'write')]),
        session('beta', '/work/project', [file('src/router.ts', 'write')]),
    ];

    assert.deepEqual(detectCollisions(sessions), [{
        path: 'src/router.ts',
        project: '/work/project',
        agents: ['alpha', 'beta'],
        kind: 'write-write',
        overlapKind: 'concurrent',
        observations: [
            { agentId: 'alpha', op: 'write', at: 1 },
            { agentId: 'beta', op: 'write', at: 1 },
        ],
    }]);
});

test('read/write overlap is advisory and read/read overlap is silent', () => {
    const project = '/work/project';
    assert.equal(detectCollisions([
        session('reader', project, [file('src/router.ts', 'read')]),
        session('writer', project, [file('src/router.ts', 'write')]),
    ])[0].kind, 'read-write');
    assert.deepEqual(detectCollisions([
        session('reader-a', project, [file('src/router.ts', 'read')]),
        session('reader-b', project, [file('src/router.ts', 'read')]),
    ]), []);
});

test('a helper reading what its lead wrote is a handoff, not an overlap', () => {
    const project = '/work/project';
    const lead = session('lead', project, [file('brief.md', 'write')]);
    const helper = session('subagent-a', project, [file('brief.md', 'read')], { parentSessionId: 'lead', rootSessionId: 'lead' });
    const nested = session('subagent-b', project, [file('brief.md', 'read')], { parentSessionId: 'subagent-a' });
    const crew = Array.from({ length: 20 }, (_, index) => session(`crew-${index}`, project, [file('brief.md', 'read')], { parentSessionId: 'lead' }));
    assert.deepEqual(detectCollisions([lead, helper, nested, ...crew]), []);

    const outsider = session('outsider', project, [file('brief.md', 'read')]);
    const [overlap] = detectCollisions([lead, helper, outsider]);
    assert.equal(overlap.kind, 'read-write');
    assert.deepEqual(overlap.agents, ['lead', 'outsider']);
    // A lead reading its helper's file, and two writers, still overlap.
    assert.equal(detectCollisions([{ ...lead, workingSet: [file('brief.md', 'read')] },
        { ...helper, workingSet: [file('brief.md', 'write')] }])[0].kind, 'read-write');
    assert.equal(detectCollisions([lead, { ...helper, workingSet: [file('brief.md', 'write')] }])[0].kind, 'write-write');
});

test('one repository file written in two worktrees meets at merge', () => {
    const at = (id, checkout, workingSet, cwd = checkout) => session(id, cwd, workingSet, {
        repoRoot: '/work/repo', worktree: { name: path.basename(checkout), path: checkout, isMain: checkout === '/work/repo' },
    });
    const main = at('main', '/work/repo', [file('src/a.js', 'write', 5)]);
    const linked = at('linked', '/work/trees/fix', [file('src/a.js', 'write', 9)]);
    const expected = [{
        path: 'src/a.js',
        project: '/work/repo',
        agents: ['linked', 'main'],
        kind: 'write-write-worktree',
        overlapKind: 'recent',
        observations: [{ agentId: 'linked', op: 'write', at: 9 }, { agentId: 'main', op: 'write', at: 5 }],
    }];
    assert.deepEqual(detectCollisions([main, linked]), expected);
    assert.deepEqual(ambientFileKnots(['main', 'linked'].map(id => ({ agent: { id, collisions: expected } }))), [], 'no knot in the World');
    for (const spelling of ['a.js', '/work/trees/fix/src/a.js']) {
        const projected = structuredClone(expected);
        Object.assign(projected[0].observations[0], { path: spelling, project: '/work/trees/fix/src' });
        assert.deepEqual(detectCollisions([main, at('linked', '/work/trees/fix', [file(spelling, 'write', 9)], '/work/trees/fix/src')]), projected);
    }

    assert.deepEqual(detectCollisions([main, at('linked', '/work/trees/fix', [file('src/a.js', 'read')])]), [], 'reads stay silent');
    assert.deepEqual(detectCollisions([main, at('linked', '/work/trees/fix', [file('/elsewhere/src/a.js', 'write')])]), []);
    assert.deepEqual(detectCollisions([main, { ...linked, repoRoot: '/work/other' }]), []);
    assert.deepEqual(detectCollisions([main, at('second', '/work/repo', [file('src/a.js', 'write')])]).map(item => item.kind), ['write-write']);
});

test('an overlap is concurrent only when every observation lands inside one minute', () => {
    const project = '/work/project';
    const overlapKind = (aAt, bAt) => detectCollisions([
        session('alpha', project, [file('src/router.ts', 'write', aAt)]),
        session('beta', project, [file('src/router.ts', 'write', bAt)]),
    ])[0].overlapKind;

    assert.equal(overlapKind(500_000, 500_000 + 59_999), 'concurrent');
    assert.equal(overlapKind(500_000, 500_000 + 60_000), 'concurrent');
    assert.equal(overlapKind(500_000, 500_000 + 60_001), 'recent');
    // An undated observation cannot establish simultaneity.
    assert.equal(overlapKind(500_000, null), 'recent');
});

test('each collision edge carries its own latest observation time and op', () => {
    const project = '/work/project';
    const [collision] = detectCollisions([
        session('reader', project, [file('src/router.ts', 'read', 900_000)]),
        session('writer', project, [
            file('src/router.ts', 'write', 400_000),
            file('src/router.ts', 'read', 950_000),
        ]),
    ]);

    assert.equal(collision.kind, 'read-write');
    assert.deepEqual(collision.observations, [
        { agentId: 'reader', op: 'read', at: 900_000 },
        // The writer's own read of a path it writes never downgrades the edge,
        // and the write's real observation time is the one reported.
        { agentId: 'writer', op: 'write', at: 400_000 },
    ]);
    assert.equal(collision.overlapKind, 'recent');
});

test('repeated observations of the same path keep the newest time', () => {
    const project = '/work/project';
    const [collision] = detectCollisions([
        session('alpha', project, [
            file('src/router.ts', 'write', 700_000),
            file('src/router.ts', 'write', 100_000),
        ]),
        session('beta', project, [file('src/router.ts', 'write', 690_000)]),
    ]);

    assert.deepEqual(collision.observations.map(entry => entry.at), [700_000, 690_000]);
    assert.equal(collision.overlapKind, 'concurrent');
});

test('a symlink canonicalised outside the project does not join a project-relative path', (t) => {
    const root = makeTempDir('claudeville-working-set-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const project = path.join(root, 'project');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(project);
    fs.mkdirSync(outside);
    const target = path.join(outside, 'router.ts');
    const link = path.join(project, 'router.ts');
    fs.writeFileSync(target, 'export {};\n');
    fs.symlinkSync(target, link);

    const externalCanonicalPath = fs.realpathSync(link);
    assert.deepEqual(detectCollisions([
        session('external', project, [file(externalCanonicalPath, 'write')]),
        session('local', project, [file('router.ts', 'write')]),
    ]), []);
});

test('ended sessions age out after the departed grace', () => {
    const now = 20 * 60 * 1000;
    const recent = session('recent', '/work/project', [file('src/router.ts', 'write')], {
        turnState: 'awaiting_input',
        lastActivity: now - DEPARTED_GRACE_MS + 1,
    });
    const expired = session('expired', '/work/project', [file('src/router.ts', 'write')], {
        turnState: 'awaiting_input',
        lastActivity: now - DEPARTED_GRACE_MS - 1,
    });
    const live = session('live', '/work/project', [file('src/router.ts', 'write')]);

    assert.equal(detectCollisions([recent, live], now).length, 1);
    assert.deepEqual(detectCollisions([expired, live], now), []);
});

test('formatElapsed uses compact state-age units', () => {
    assert.equal(formatElapsed(0), '0s');
    assert.equal(formatElapsed(38_999), '38s');
    assert.equal(formatElapsed(4 * 60_000 + 12_000), '4m12s');
    assert.equal(formatElapsed(6 * 60_000), '6m');
    assert.equal(formatElapsed(2 * 60 * 60_000 + 5 * 60_000), '2h5m');
    assert.equal(formatElapsed(24 * 60 * 60_000), '1d');
});

test('session normalisation preserves F2 and F3 fields', () => {
    const normalized = normalizeSession({
        sessionId: 'alpha',
        provider: 'codex',
        turnStartedAt: 10,
        lastTurnDurationMs: 25,
        signalSource: 'transcript',
        workingSet: [file('src/router.ts', 'write')],
    });

    assert.equal(normalized.turnStartedAt, 10);
    assert.equal(normalized.lastTurnDurationMs, 25);
    assert.equal(normalized.signalSource, 'transcript');
    assert.deepEqual(normalized.workingSet, [file('src/router.ts', 'write')]);
});

test('HTTP fallback and WebSocket delta hydration preserve F1, F2, and F3', async (t) => {
    const originalWindow = globalThis.window;
    const originalFetch = globalThis.fetch;
    t.after(() => {
        if (originalWindow === undefined) delete globalThis.window;
        else globalThis.window = originalWindow;
        if (originalFetch === undefined) delete globalThis.fetch;
        else globalThis.fetch = originalFetch;
    });

    const cost = {
        usd: 0.42,
        source: 'provider',
        rateMatch: 'provider:codex',
        rateRevision: '2026-09-02',
        unknownModel: false,
    };
    const sessionsPayload = [{
        sessionId: 'alpha',
        provider: 'codex',
        project: '/work/project',
        status: 'active',
        turnState: 'working',
        lastActivity: Date.now(),
        estimatedCost: 0.4,
        cost,
        turnStartedAt: 10,
        lastTurnDurationMs: 25,
        signalSource: 'transcript',
        workingSet: [file('src/router.ts', 'write')],
    }];
    const collisions = [{
        path: 'src/router.ts',
        project: '/work/project',
        agents: ['alpha', 'beta'],
        kind: 'write-write',
    }];

    globalThis.window = { location: { origin: 'http://localhost:4000' } };
    globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({ sessions: sessionsPayload, collisions }),
    });
    const { ClaudeDataSource } = await import(
        `../../claudeville/src/infrastructure/ClaudeDataSource.js?working-set-http=${Date.now()}`
    );
    const httpSessions = await new ClaudeDataSource().getSessions();
    assert.deepEqual(httpSessions.collisions, collisions);

    const world = new World();
    const manager = new AgentManager(world, null);
    // SessionWatcher uses this exact shape for fallback polling: top-level
    // wire metadata remains attached to the sessions array.
    manager.handleWebSocketMessage({ sessions: httpSessions });
    const agent = world.agents.get('alpha');
    assert.equal(agent.estimatedCost, 0.4);
    assert.equal(Number(agent.cost), 0.42);
    assert.equal(agent.cost.source, 'provider');
    assert.equal(agent.turnStartedAt, 10);
    assert.equal(agent.lastTurnDurationMs, 25);
    assert.equal(agent.signalSource, 'transcript');
    assert.deepEqual(agent.workingSet, [file('src/router.ts', 'write')]);
    assert.deepEqual(agent.collisions, collisions);

    const { WebSocketClient } = await import(
        `../../claudeville/src/infrastructure/WebSocketClient.js?working-set-ws=${Date.now()}`
    );
    const client = new WebSocketClient();
    client._rememberSnapshot({ sessions: sessionsPayload, collisions, seq: 1 });
    assert.deepEqual(client._state.collisions, collisions);
    let wsUpdate = null;
    const unsubscribe = eventBus.on('ws:update', payload => { wsUpdate = payload; });
    t.after(unsubscribe);
    client._handleDelta({
        deltaVersion: 2,
        baseSeq: 1,
        seq: 2,
        patch: [{ op: 'replace', path: '/collisions', value: collisions }],
        timestamp: 20,
    });
    assert.deepEqual(wsUpdate.sessions[0].cost, cost);
    assert.equal(wsUpdate.sessions[0].turnStartedAt, 10);
    assert.deepEqual(wsUpdate.sessions[0].workingSet, [file('src/router.ts', 'write')]);
    assert.deepEqual(wsUpdate.collisions, collisions);

    const mixed = { usd: 1.42, source: 'mixed' };
    const registryWait = {
        ...sessionsPayload[0], sessionId: 'lead', provider: 'claude', cost: mixed, estimatedCost: mixed.usd,
        signalSource: 'registry', signalCertainty: 'observed', turnState: 'tool_pending', waitReason: 'approval',
        pendingTool: 'Bash', lastTool: 'Bash', lastToolInput: 'npm test', promptDetail: 'npm test',
    };
    manager.handleWebSocketMessage({ sessions: [registryWait] });
    const lead = world.agents.get('lead');
    assert.equal(lead.signalSource, 'registry');
    assert.equal(lead.promptDetail, 'npm test');
    assert.equal(lead.cost.source, 'mixed');
    assert.equal(lead.cost.usd, lead.estimatedCost);
    manager.handleWebSocketMessage({ sessions: [{ ...registryWait, promptDetail: 'npm run build' }] });
    assert.equal(lead.promptDetail, 'npm run build');
    manager.handleWebSocketMessage({ sessions: [{ ...registryWait, signalSource: '__proto__', promptDetail: undefined }] });
    assert.equal(lead.signalSource, null);
    assert.equal(lead.promptDetail, null);
});

const ompWorkingSetFixture = fs.readFileSync(
    new URL('../adapters/fixtures/omp/working-set.jsonl', import.meta.url), 'utf8',
).trim().split('\n').map(line => JSON.parse(line));

function ompWorkingSet(records = ompWorkingSetFixture) {
    return ompAdapter.parseOmpTranscript(records, { fileMtimeMs: 0 }).session.workingSet;
}

test('OMP projects verified read, write, and structured edit paths newest first', () => {
    assert.deepEqual(ompWorkingSet(), [
        { path: 'src/edit.js', op: 'write', at: 1788264004000, source: 'transcript' },
        { path: 'src/write.js', op: 'write', at: 1788264002000, source: 'transcript' },
        { path: 'src/read.js', op: 'read', at: 1788264001000, source: 'transcript' },
    ]);
});

test('OMP ignores pathless records, patch prose, failed edits, and non-file resources', () => {
    const records = structuredClone(ompWorkingSetFixture);
    records[1].message.content[0].arguments.path = 'https://example.com/file.js';
    records[2].message.content[0].arguments.path = 'xd://lsp';
    records[4].message.isError = true;
    assert.deepEqual(ompWorkingSet(records), []);
    assert.deepEqual(ompWorkingSet([records[0], records.at(-1)]), []);
});

test('OMP caps output at 16 paths and remembers only the latest 64 path observations', () => {
    const records = [ompWorkingSetFixture[0]];
    for (let i = 0; i < 20; i++) {
        const record = structuredClone(ompWorkingSetFixture[1]);
        record.message.timestamp = 1788264010000 + i;
        record.message.content[0].arguments.path = `src/file-${i}.js`;
        records.push(record);
    }
    assert.deepEqual(ompWorkingSet(records).map(item => item.path),
        Array.from({ length: 16 }, (_, i) => `src/file-${19 - i}.js`));
    for (let i = 0; i < 64; i++) {
        const record = structuredClone(ompWorkingSetFixture[2]);
        record.message.timestamp = 1788264020000 + i;
        record.message.content[0].arguments.path = 'src/file-19.js';
        records.push(record);
    }
    assert.deepEqual(ompWorkingSet(records), [
        { path: 'src/file-19.js', op: 'write', at: 1788264020063, source: 'transcript' },
    ]);
});

test('root and subdirectory writers share a worktree path and outrank stale readers beyond the display cap', () => {
    const project = '/work/repo';
    const tree = { worktree: { path: project }, repoRoot: project };
    const readers = Array.from({ length: 20 }, (_, n) => session('r' + n, project, [file('sub/a', 'read', 1)], tree));
    const writers = [
        session('x', project, [file('sub/a', 'write', 100_000)], tree),
        session('y', project + '/sub', [file('a', 'write', 100_001)], tree),
    ];
    const [edge] = detectCollisions([...readers, ...writers]);
    assert.equal(edge.path, 'sub/a');
    assert.equal(edge.project, project);
    assert.equal(edge.kind, 'write-write');
    assert.equal(edge.overlapKind, 'concurrent');
    assert.equal(edge.agents.length, 16);
    assert.deepEqual(edge.agents.slice(-2), ['x', 'y']);
    assert.equal(detectCollisions([...readers, writers[0]])[0].kind, 'read-write');
    writers[0].sessionEndedAt = 1;
    assert.deepEqual(detectCollisions(writers, DEPARTED_GRACE_MS + 2), []);
});

test('subdirectory collisions retain project-relative paths and mixed projects keep both spellings', () => {
    const root = '/work/repo';
    const project = root + '/sub';
    const tree = { repoRoot: root, worktree: { path: root } };
    const pair = ['a', 'b'].map(id => session(id, project, [file('file.js', 'write')], tree));
    const [local] = detectCollisions(pair);
    assert.equal(local.project, project);
    assert.equal(local.path, 'file.js');
    const [mixed] = detectCollisions([...pair, session('c', root, [file('sub/file.js', 'write')], tree)]);
    assert.deepEqual(mixed.observations.map(o => [o.project ?? mixed.project, o.path ?? mixed.path]),
        [[project, 'file.js'], [project, 'file.js'], [root, 'sub/file.js']]);
});

test('the worktree writer cap keeps representatives of distinct checkouts', () => {
    const writer = (id, project) => session(id, project, [file('file.js', 'write')], {
        repoRoot: '/work/repo', worktree: { path: project },
    });
    const sessions = Array.from({ length: 16 }, (_, i) => writer('a' + i, '/work/repo'));
    sessions.push(writer('z', '/work/linked'));
    const edge = detectCollisions(sessions).find(c => c.kind === 'write-write-worktree');
    assert.equal(edge.agents.length, 16);
    assert.ok(edge.agents.includes('z'));
    assert.deepEqual(edge.observations.map(o => o.agentId), edge.agents);
});
