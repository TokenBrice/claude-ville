import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeGitEvent } from '../../claudeville/src/presentation/shared/GitEventIdentity.js';
import { HarborTraffic, snapshotHarborTrafficState } from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import { AgentManager, countAgentSessions } from '../../claudeville/src/application/AgentManager.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import gitEvents from '../../claudeville/adapters/gitEvents.js';

// Harbor wire contract v1, client side:
// every server field survives the shared normalizer and reaches the harbor.
// Consumes the tracked fixture at scripts/tests/fixtures/harbor-wire-v1.json.

const T = Date.parse('2026-10-15T10:00:00Z');
const ROOT = '/w/repo';
const WT = '/w/repo/.claude/worktrees/feat';
const WORKTREE = { name: 'feat', path: WT, isMain: false };
const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/harbor-wire-v1.json');

const COMMIT = {
    id: 'wire-commit',
    type: 'commit',
    project: `${WT}/src`,
    repoRoot: ROOT,
    checkout: WT,
    worktree: WORKTREE,
    cwd: `${WT}/src`,
    sha: 'a'.repeat(40),
    branch: 'feat',
    detached: false,
    success: true,
    exitCode: 0,
    label: 'wire commit subject',
    author: { name: 'Ada', email: 'ada@example.test' },
    coAuthors: ['Claude'],
    attribution: 'scanned',
    timestamp: T,
};

const PUSH = {
    id: 'wire-push',
    type: 'push',
    project: WT,
    repoRoot: ROOT,
    checkout: WT,
    worktree: WORKTREE,
    cwd: WT,
    branch: 'feat',
    refs: [{ src: 'feat', dst: 'feat', status: 'ok', sha: 'a'.repeat(40) }],
    status: 'success',
    success: true,
    exitCode: 0,
    reason: '',
    tagsOnly: false,
    tag: '',
    deleted: false,
    landedShas: ['a'.repeat(40)],
    synthetic: 'transition',
    timestamp: T + 1000,
};

const REWRITTEN = {
    id: 'wire-rewritten',
    type: 'rewritten',
    project: ROOT,
    repoRoot: ROOT,
    branch: 'main',
    oldShas: ['b'.repeat(40)],
    replacements: [{ oldSha: 'b'.repeat(40), newSha: 'c'.repeat(40) }],
    timestamp: T + 2000,
};

test('commit identity and attribution fields survive normalizeGitEvent', () => {
    const event = normalizeGitEvent(COMMIT, {}, 0);
    for (const key of ['repoRoot', 'checkout', 'cwd', 'sha', 'branch', 'detached', 'success', 'exitCode', 'attribution']) {
        assert.deepEqual(event[key], COMMIT[key], key);
    }
    assert.deepEqual(event.worktree, WORKTREE);
    assert.deepEqual(event.author, COMMIT.author);
    assert.deepEqual(event.coAuthors, COMMIT.coAuthors);
    assert.equal(event.project, COMMIT.project, 'project stays the legacy key');
});

test('push outcome and target fields survive normalizeGitEvent', () => {
    const event = normalizeGitEvent({ ...PUSH, tagsOnly: true, tag: 'v1.0.0', deleted: true, reason: 'rejected: fetch first' }, {}, 0);
    assert.equal(event.repoRoot, ROOT);
    assert.deepEqual(event.refs, PUSH.refs);
    assert.deepEqual(event.landedShas, PUSH.landedShas);
    assert.equal(event.tagsOnly, true);
    assert.equal(event.tag, 'v1.0.0');
    assert.equal(event.deleted, true);
    assert.equal(event.reason, 'rejected: fetch first');
    assert.equal(event.synthetic, 'transition');
});

test('rewritten events normalize as their own kind', () => {
    const event = normalizeGitEvent(REWRITTEN, {}, 0);
    assert.equal(event.type, 'rewritten');
    assert.deepEqual(event.oldShas, REWRITTEN.oldShas);
    assert.deepEqual(event.replacements, REWRITTEN.replacements);
});

test('events without the new fields fall back to the session project', () => {
    const event = normalizeGitEvent({ id: 'old', type: 'commit', sha: 'd'.repeat(40), label: 'old server' }, { projectPath: '/w/old' }, 0);
    assert.equal(event.project, '/w/old');
    assert.equal(event.repoRoot, '');
    assert.equal(event.landedShas, undefined);
});

test('a session repoRoot backs events from the same project', () => {
    const agent = { projectPath: WT, repoRoot: ROOT, worktree: WORKTREE };
    const event = normalizeGitEvent({ id: 'inherit', type: 'commit', project: WT, sha: 'e'.repeat(40) }, agent, 0);
    assert.equal(event.repoRoot, ROOT);
    const elsewhere = normalizeGitEvent({ id: 'elsewhere', type: 'commit', project: '/w/other', sha: 'f'.repeat(40) }, agent, 0);
    assert.equal(elsewhere.repoRoot, '', 'another project never inherits the session repo');
});

test('the harbor keys ships on repoRoot through the reconcile path', () => {
    const harbor = new HarborTraffic();
    const agent = { id: 'wire-agent', projectPath: WT, repoRoot: ROOT, worktree: WORKTREE, provider: 'claude', sessionId: 'wire', gitEvents: [COMMIT] };
    harbor.reconcile([agent], T + 500, { force: true });
    const [ship] = snapshotHarborTrafficState(harbor.state).ships;
    assert.equal(ship.project, ROOT);
    assert.equal(ship.checkout, WT);
    assert.deepEqual(ship.worktree, WORKTREE);
    agent.gitEvents = [COMMIT, PUSH];
    harbor.reconcile([agent], T + 1500, { force: true });
    assert.equal(snapshotHarborTrafficState(harbor.state).ships[0].status, 'departing', 'landedShas departs it');
    harbor.dispose();
});

test('a standalone Git scan supplies Harbor without counting as an agent, even across a handoff', async (t) => {
    const { IsometricRenderer } = await import('../../claudeville/src/presentation/character-mode/IsometricRenderer.js');
    const world = new World();
    const manager = new AgentManager(world, null, { clock: () => T + 500 });
    const harbor = new HarborTraffic();
    t.after(() => { manager.stop(); harbor.dispose(); });
    const renderer = {
        world, harborTraffic: harbor, frameId: null,
        _harborPendingReposSignature: IsometricRenderer.prototype._harborPendingReposSignature,
    };
    const reconcile = () => IsometricRenderer.prototype._reconcileHarborWhileWorldStopped.call(renderer, T + 500);
    const scan = {
        sessionId: 'git-repo-1', provider: 'git', agentType: 'repository', name: 'Repo Watch',
        model: 'git', status: 'active', lastActivity: T, lastTool: 'git status',
        project: ROOT, repoRoot: ROOT, worktree: WORKTREE, gitEvents: [COMMIT],
    };
    const compact = gitEvents.compactGitEventsForWire([scan]);
    manager.handleWebSocketMessage({ ...compact, changes: { sessionIds: [], shared: true } });
    assert.equal(countAgentSessions(compact.sessions), 0);
    assert.equal(world.agents.size, 0);
    assert.equal(world.getStats().working, 0);
    const source = world.repositoryGitSources.get(scan.sessionId);
    assert.equal(source.gitEvents[0].sha, COMMIT.sha);
    reconcile();
    assert.equal(harbor.getPendingRepoSummaries()[0].pendingCommits, 1);
    assert.equal(harbor._ingest._activeRepoAnchorages.size, 0);

    manager.handleWebSocketMessage({ ...compact, changes: { sessionIds: [], shared: false } });
    assert.equal(world.repositoryGitSources.get(scan.sessionId), source);

    // A real session can share the display name. The next REST snapshot
    // carries the same commit on that session instead of a separate scan.
    const real = { ...scan, sessionId: 'real', provider: 'claude', agentType: 'main', model: 'opus', lastTool: 'Read' };
    assert.equal(countAgentSessions([real, scan]), 1);
    manager.handleWebSocketMessage({ sessions: [real] });
    assert.deepEqual([...world.agents.keys()], [real.sessionId]);
    assert.equal(world.repositoryGitSources.size, 0);
    reconcile();
    assert.equal(harbor.getPendingRepoSummaries().length, 1);
    assert.equal(harbor.getPendingRepoSummaries()[0].pendingCommits, 1);
});

test('URL-less PR selectors and same-ID metadata reach live cutters through the compact wire', (t) => {
    const harbor = new HarborTraffic();
    harbor.setMotionScale(0);
    const world = new World();
    const manager = new AgentManager(world, null);
    t.after(() => { manager.stop(); harbor.dispose(); });
    const parse = (command, at, project = ROOT) => gitEvents.parseGitEventsFromCommand(command, {
        provider: 'claude', sessionId: 'pr-agent', project, ts: at, completedAt: at, exitCode: 0,
    })[0];
    const create = parse('gh pr create --title "Do not retain title arguments"', T);
    const merge8 = parse('gh pr merge --subject "999" --squash 8', T + 2_000);
    const bareMerge = parse('gh pr merge --squash', T + 2_000, '/w/other');
    assert.equal(create.command, 'gh pr create');
    assert.equal(create.title, undefined);
    assert.equal(merge8.command, 'gh pr merge');
    assert.equal(merge8.number, 8);
    assert.equal(merge8.url, undefined);
    for (const invalid of ['0', '8e1', '9007199254740992']) {
        assert.equal(parse(`gh pr merge ${invalid}`, T).number, undefined);
    }
    const ingest = (at, ...events) => {
        const compact = gitEvents.compactGitEventsForWire([{
            sessionId: 'pr-agent', project: ROOT, provider: 'claude', model: 'claude', lastActivity: T, gitEvents: events,
        }]);
        manager.handleWebSocketMessage({ ...compact, changes: { sessionIds: [], shared: true } });
        harbor.reconcile([...world.agents.values()], at);
    };
    const ship = (event) => harbor.state.ships.get(`pr:${event.id}`);

    ingest(T, create);
    assert.equal(ship(create).prNumber, null);
    for (const flag of ['-A', '--author-email']) {
        const merge = parse(`gh pr merge ${flag} dev@example.com 8`, T + 2_000);
        assert.equal(merge.number, 8);
        const compact = gitEvents.compactGitEventsForWire([{
            sessionId: 'pr-agent', project: ROOT, provider: 'claude', model: 'claude', lastActivity: T, gitEvents: [merge],
        }]);
        const [decoded] = manager._rehydrateGitEvents(compact.sessions[0].gitEvents, manager._gitEventWireFrom(compact));
        assert.equal(decoded.number, 8);
        assert.doesNotMatch(JSON.stringify(compact), /dev@example\.com/);
    }
    ingest(T + 2_000, create, merge8);
    assert.equal(ship(create).arrivingKind, 'pr-merge');
    assert.equal(ship(create).prNumber, 8);
    const merge8Arrival = ship(create).arrivedAt;

    const numberedCreate = { ...create, number: 7, title: 'Cutter seven' };
    ingest(T + 2_500, numberedCreate, merge8);
    assert.equal(ship(create).prNumber, 7);
    assert.equal(ship(merge8).prNumber, 8);
    assert.equal(ship(create).prTitle, 'Cutter seven');
    assert.equal(ship(merge8).arrivedAt, merge8Arrival);

    ingest(T + 2_600, numberedCreate, merge8, bareMerge);
    assert.equal(ship(create).arrivingKind, 'pr');
    assert.equal(ship(merge8).arrivingKind, 'pr-merge');
    assert.equal(ship(merge8).prNumber, 8);
    assert.equal(ship(bareMerge).prNumber, null);
    const mergedAt = ship(bareMerge).prMergedAt;
    const mergeArrival = ship(bareMerge).arrivedAt;
    ingest(T + 3_000, numberedCreate, merge8, { ...bareMerge, number: 9, title: 'Cutter nine' });
    assert.equal(ship(bareMerge).prNumber, 9);
    assert.equal(ship(bareMerge).prTitle, 'Cutter nine');
    assert.equal(ship(bareMerge).prMergedAt, mergedAt);
    assert.equal(ship(bareMerge).arrivedAt, mergeArrival);
    assert.equal(harbor.state.ships.size, 3);

    const selectorlessCreate = { ...parse('gh pr create', T + 4_000, '/w/selectorless'), number: 10 };
    const selectorlessMerge = parse('gh pr merge --squash', T + 5_000, '/w/selectorless');
    ingest(T + 5_000, selectorlessCreate, selectorlessMerge);
    assert.equal(ship(selectorlessCreate).arrivingKind, 'pr-merge');
    ingest(T + 6_000, { ...selectorlessCreate, number: 11 }, selectorlessMerge);
    assert.equal(ship(selectorlessCreate).prNumber, 11);
    assert.equal(ship(selectorlessMerge), undefined);
});

test('Track A fixture events normalize without losing contract fields', () => {
    const raw = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
    const events = Array.isArray(raw) ? raw : raw.events || [];
    assert.ok(events.length > 0);
    const contract = ['repoRoot', 'checkout', 'worktree', 'cwd', 'sha', 'branch', 'detached', 'success', 'exitCode', 'reason',
        'deleted', 'tag', 'tagsOnly', 'landedShas', 'refs', 'synthetic', 'author', 'coAuthors', 'attribution', 'oldShas', 'replacements',
        'oldIds', 'branches', 'unresolved', 'scanSeq', 'scannedAt', 'branchesComplete'];
    events.forEach((source, index) => {
        const event = normalizeGitEvent(source, {}, index);
        assert.ok(event, `event ${index} normalizes`);
        for (const key of contract) {
            if (source[key] === undefined || source[key] === null) continue;
            if (key === 'branch' && !source[key]) continue;
            assert.deepEqual(event[key], source[key], `${source.id || index}.${key}`);
        }
    });
});

const fixtureEvents = () => {
    const raw = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
    return Array.isArray(raw) ? raw : raw.events || [];
};

test('Track A fixture: ghost ids and branch sets normalize, and unresolved events carry no repo and spawn no ships', () => {
    const events = fixtureEvents().map((event, index) => normalizeGitEvent(event, {}, index));
    const rewritten = events.find(event => event.type === 'rewritten' && event.oldIds?.length);
    assert.ok(rewritten, 'a rewritten event lists oldIds');
    const scanned = events.find(event => event.type === 'commit' && event.branches?.length);
    assert.ok(scanned, 'a scanned commit carries branches');
    assert.equal(scanned.branch || '', scanned.branches[0], 'branch is the first of branches');

    // Explicit unresolved event contract: survives normalization with empty
    // repoRoot and is ignored by HarborTraffic without creating phantom ships.
    const unresolvedRaw = {
        id: 'wire-unresolved-commit',
        type: 'commit',
        project: ROOT,
        repoRoot: '',
        branch: 'main',
        sha: 'deadbeef',
        label: 'Unresolved harness commit',
        ts: T + 10_000,
        success: true,
        exitCode: 0,
        unresolved: true,
    };
    const unresolved = normalizeGitEvent(unresolvedRaw, {}, 0);
    assert.equal(unresolved.unresolved, true);
    assert.equal(unresolved.repoRoot, '');
    const harbor = new HarborTraffic();
    harbor.reconcile([{
        id: 'agent-unresolved',
        name: 'Unresolved',
        provider: 'claude',
        projectPath: ROOT,
        gitEvents: [unresolvedRaw],
    }], T + 11_000);
    assert.equal(harbor.state.ships.size, 0, 'unresolved events do not spawn harbor ships');
});
