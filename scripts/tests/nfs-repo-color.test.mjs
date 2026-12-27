import test from 'node:test';
import assert from 'node:assert/strict';

import {
    installRepoColors,
    repoDisplayName,
    repoKeyFor,
    repoProfile,
    setHarborRepos,
    uninstallRepoColors,
} from '../../claudeville/src/presentation/shared/RepoColor.js';
import { projectNameFromPath } from '../../claudeville/src/presentation/shared/GitEventIdentity.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';

const REPOS = 500;
const FILES = 16;
const BUDGET_MS = 20;

// The original per-lookup scan, kept as the oracle for the indexed version.
function scannedDisplayName(project, visible) {
    const key = repoKeyFor(project) || 'unknown';
    const name = projectNameFromPath(key);
    for (const other of visible) {
        if (other === key || projectNameFromPath(other) !== name) continue;
        const parent = String(key).split(/[\\/]/).filter(Boolean).at(-2);
        return parent ? `${parent}/${name}` : name;
    }
    return name;
}

function assertMatchesScan(projects, visible) {
    for (const project of projects) {
        assert.equal(repoDisplayName(project), scannedDisplayName(project, visible), `label of ${project}`);
    }
}

function withFreshRegistry(run) {
    return () => {
        uninstallRepoColors();
        installRepoColors();
        try {
            run();
        } finally {
            uninstallRepoColors();
            installRepoColors();
        }
    };
}

const mainAgent = (path, id = path) => ({ id, projectPath: path, repoRoot: path });

// Best of several rounds: a busy test host must not fail the budget.
function bestMs(round, rounds = 7) {
    let best = Infinity;
    for (let index = 0; index < rounds; index++) {
        const start = performance.now();
        round(index);
        best = Math.min(best, performance.now() - start);
    }
    return best;
}

test('labels match the registry scan for colliding and unique repos', withFreshRegistry(() => {
    const visible = [
        '/work/beta', '/other/beta', '/work/alpha', '/deep/a/gamma', '/deep/b/gamma', '/deep/c/gamma',
        '/solo', '/x/solo', 'C:\\src\\delta', '/src/delta', '/trail/omega/', '/unknown', '/', 'bare',
    ];
    setHarborRepos('labels', visible);
    const offScreen = ['/gone/beta', '/gone/lonely', 'beta', '/trail/omega', 'unknown', '', null, undefined];
    assertMatchesScan([...visible, ...offScreen], visible);

    assert.equal(repoDisplayName('/work/beta'), 'work/beta');
    assert.equal(repoDisplayName('/other/beta'), 'other/beta');
    assert.equal(repoDisplayName('/work/alpha'), 'alpha');
    assert.equal(repoDisplayName('/solo'), 'solo', 'a root-level repo has no parent to show');
    assert.equal(repoDisplayName('/x/solo'), 'x/solo');
    assert.equal(repoDisplayName('/gone/beta'), 'gone/beta', 'off-screen repo beside a visible namesake');
    assert.equal(repoDisplayName('/gone/lonely'), 'lonely');
}));

test('labels follow repos arriving, leaving and changing checkout', withFreshRegistry(() => {
    eventBus.emit('agent:added', mainAgent('/work/beta', 'a'));
    assert.equal(repoDisplayName('/work/beta'), 'beta');

    eventBus.emit('agent:added', mainAgent('/other/beta', 'b'));
    assert.equal(repoDisplayName('/work/beta'), 'work/beta');

    // The second repo turns out to be a worktree of a third one.
    eventBus.emit('agent:updated', { id: 'b', projectPath: '/other/beta', repoRoot: '/main/zeta' });
    assert.equal(repoDisplayName('/other/beta'), 'zeta');
    assert.equal(repoDisplayName('/work/beta'), 'beta');

    // Then the same path becomes its own repo again.
    eventBus.emit('agent:updated', mainAgent('/other/beta', 'b'));
    assert.equal(repoKeyFor('/other/beta'), '/other/beta');
    assert.equal(repoDisplayName('/other/beta'), 'other/beta');
    assert.equal(repoDisplayName('/work/beta'), 'work/beta');

    eventBus.emit('agent:removed', { id: 'b' });
    assert.equal(repoDisplayName('/work/beta'), 'beta');

    eventBus.emit('agent:added', mainAgent('/other/beta', 'b'));
    assert.equal(repoDisplayName('/work/beta'), 'work/beta');
    uninstallRepoColors();
    assert.equal(repoDisplayName('/work/beta'), 'beta', 'teardown forgets the names');
}));

// Every third repo shares its basename with others.
const fleet = Array.from({ length: REPOS }, (_, index) => (
    index % 3 === 0 ? `/org-${index}/shared-${index % 7}` : `/org-${index}/repo-${index}`
));

test(`${REPOS} repos x ${FILES} files resolve within ${BUDGET_MS} ms`, withFreshRegistry(() => {
    const ms = bestMs((round) => {
        // A new repo set each round, so every round pays for its rebuild.
        setHarborRepos('fleet', [...fleet, `/round/${round}`]);
        for (const project of fleet) {
            for (let file = 0; file < FILES; file++) repoDisplayName(project);
        }
    });
    assertMatchesScan(fleet, fleet);
    assert.ok(ms < BUDGET_MS, `took ${ms.toFixed(2)} ms`);
}));

test('no-op refreshes of main checkouts do not rebuild the registry', withFreshRegistry(() => {
    const agents = fleet.map(path => mainAgent(path));
    for (const agent of agents) eventBus.emit('agent:added', agent);
    const pennants = fleet.map(path => repoProfile(path).pennantIndex);

    const ms = bestMs(() => {
        for (const agent of agents) {
            eventBus.emit('agent:updated', agent);
            repoDisplayName(agent.projectPath);
        }
    });
    assert.ok(ms < BUDGET_MS, `took ${ms.toFixed(2)} ms`);
    assertMatchesScan(fleet, fleet);
    assert.deepEqual(fleet.map(path => repoProfile(path).pennantIndex), pennants);
}));
