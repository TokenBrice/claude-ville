import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import gitEvents from '../../claudeville/adapters/gitEvents.js';
import { gitEventWireFrom, rehydrateGitEvents } from '../../claudeville/src/application/GitWireCodec.js';
import { HarborTraffic } from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';
import { CAST_OFF_MS, departureTimeline } from '../../claudeville/src/presentation/character-mode/HarborState.js';
import { FULL_SAIL } from '../../claudeville/src/presentation/character-mode/HarborHulls.js';
import { hullSprites } from './support/harbor-sim.mjs';

// The real parser's commit and a push from a subdirectory of its checkout.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/harbor-wire-v1.json', import.meta.url)));
const byCase = key => fixture.events.find(event => event.id === fixture.cases[key]);
const commit = byCase('observedCommit');
const push = byCase('subdirectoryPushWithLandedShas');
const T = push.ts;
const agent = (...gitEvents) => ({ projectPath: commit.project, repoRoot: commit.repoRoot, gitEvents });
const other = { ...commit, id: 'other', sha: 'b'.repeat(40), label: 'another change' };

function harborFor(t) {
    const harbor = new HarborTraffic({ sprites: hullSprites() });
    t.after(() => harbor.dispose());
    return harbor;
}

test('one compact-wire publication unfurls its existing hull and grows a split wake on the voyage clock', t => {
    const harbor = harborFor(t);
    const compact = gitEvents.compactGitEventsForWire([{ ...agent(commit, push), sessionId: 'ship', provider: commit.provider }]);
    const events = rehydrateGitEvents(compact.sessions[0].gitEvents, gitEventWireFrom(compact));
    const sample = now => {
        harbor.advance(16);
        const items = harbor.enumerateHullDrawables(now);
        assert.equal(items.length, 1);
        assert.equal(items[0].id, commit.id);
        return items[0].pose;
    };
    harbor.reconcile([agent(commit)], T - 100);
    assert.equal(sample(T - 100).sailStep, 0);
    harbor.reconcile([agent(...events), agent(...events)], T);
    const ship = harbor.state.ships.get(commit.id);
    assert.equal(ship.status, 'departing');
    assert.equal(harbor.state.batches.size, 1);
    const timeline = departureTimeline(ship);
    const steps = new Set();
    const lantern = [];
    for (let ms = 0; ms < CAST_OFF_MS; ms += 100) {
        const pose = sample(timeline.castOffStartedAt + ms);
        steps.add(pose.sailStep);
        assert.equal(pose.wake, null);
        const payload = harbor.enumerateDrawables(T + ms).find(item => item.payload.id === commit.id).payload;
        harbor._marks._drawDepartureLantern({ fillRect: (...rect) => lantern.push(rect) }, payload);
    }
    assert.deepEqual([...steps], Array.from({ length: FULL_SAIL + 1 }, (_, i) => i));
    assert.ok(lantern.length && lantern.flat().every(Number.isInteger));
    const early = sample(timeline.castOffEndAt + 500);
    const cruise = sample(timeline.castOffEndAt + 5000);
    assert.ok(early.wake.length < cruise.wake.length);
    assert.ok(cruise.wake.sternPhase >= 0 && cruise.wake.sternPhase < 4);
    assert.equal(cruise.sailStep, FULL_SAIL);
    assert.equal(sample(timeline.visualEndAt - 100).wake.taperStep, 1);
});

test('no dry run, pending result, contradictory failure or unchanged ref can publish a ship or write a floor', t => {
    for (const change of [
        { dryRun: true }, { unresolved: true }, { inferredFailure: true },
        { success: undefined, status: undefined, exitCode: ' ' },
        { success: false }, { exitCode: 1 }, { status: 'failed' }, { status: 'cancelled' },
        { status: 'rejected' }, { refs: [], stderr: 'Everything up-to-date' },
        { refs: [{ src: 'main', dst: 'main', status: 'up-to-date' }] },
    ]) {
        const harbor = harborFor(t);
        const event = { ...push, ...change };
        harbor.reconcile([agent(commit, event)], T);
        assert.notEqual(harbor.state.ships.get(commit.id)?.status, 'departing', JSON.stringify(change));
        assert.equal(harbor.state.publishedCommitShas.size, 0);
        assert.equal(harbor.state.commitPushFloors.size, 0);
        assert.equal(harbor.castOffMoments(T).length, 0);
        const cold = harborFor(t);
        cold.reconcile([agent(commit, event)], T + 300_000);
        assert.equal(cold.state.ships.get(commit.id)?.status, 'docked', JSON.stringify(change));
    }
});

test('only changed branches sail on a mixed push, even with a tied scan timestamp', t => {
    const harbor = harborFor(t);
    const refs = [{ src: 'main', status: 'up-to-date' }, { src: 'topic', status: 'ok' }];
    const topic = { ...other, branch: 'topic', ts: T };
    const event = { ...push, id: 'a-push', refs, landedShas: undefined };
    harbor.reconcile([agent(event, commit, topic)], T);
    assert.equal(harbor.state.ships.get(commit.id).status, 'docked');
    assert.equal(harbor.state.ships.get(topic.id).status, 'departing');
    assert.equal(harbor.state.batches.size, 1);
});

test('frozen push copies cannot widen the verified cargo or replay the cast-off', t => {
    const weak = { ...push, project: commit.project, landedShas: undefined };
    const pending = { ...weak, status: 'unknown', branch: '', refs: [], success: undefined, exitCode: undefined };
    for (const reports of [[weak, pending, push], [push, pending, weak]]) {
        const harbor = harborFor(t);
        harbor.reconcile([agent(commit, other), ...reports.map(report => agent(report))], T);
        for (const copy of [weak, pending, push]) {
            harbor.reconcile([agent(commit, other, copy)], T + 1000);
            assert.equal(harbor.state.ships.get(commit.id).departStartedAt, T);
            assert.equal(harbor.state.ships.get(other.id).status, 'docked');
            assert.equal(harbor.state.batches.size, 1);
        }
    }
});

test('reduced motion settles the cargo without animating the hull or lantern', t => {
    const harbor = harborFor(t);
    harbor.setMotionScale(0);
    harbor.reconcile([agent(commit, push)], T);
    assert.equal(harbor.enumerateHullDrawables(T).length, 0);
    const sailing = { status: 'departing', pushStatus: 'success', elapsed: 400, castingOff: true };
    harbor._marks._drawDepartureLantern({ fillRect: () => assert.fail('lantern in reduced motion') }, sailing);
    assert.equal(harbor._motion._shipRoll(sailing), 0);
    assert.equal(harbor._shipHeave(sailing), 0);
});

test('a repository transition carries only verified SHAs, never an unrelated sha-less command', t => {
    const harbor = harborFor(t);
    const unverified = { ...other, sha: '', command: 'git commit -m unrelated' };
    const transition = { ...push, synthetic: 'transition', inferred: true, observed: false };
    harbor.reconcile([agent(commit, unverified, transition)], T);
    assert.equal(harbor.state.ships.get(commit.id).status, 'departing');
    assert.equal(harbor.state.ships.get(other.id).status, 'docked');
});

test('an in-place ref resolution reaches the reducer and a stale copy cannot reopen an unchanged push', t => {
    const harbor = harborFor(t);
    const event = { ...push, refs: [{ src: 'main', dst: 'main', status: 'up-to-date' }], landedShas: undefined };
    const source = agent(commit, event);
    harbor.reconcile([source], T);
    assert.equal(harbor.state.ships.get(commit.id).status, 'docked');
    event.refs[0].status = undefined;
    harbor.reconcile([source], T + 100);
    assert.equal(harbor.state.ships.get(commit.id).status, 'docked');
    event.refs[0].status = 'ok';
    event.landedShas = push.landedShas;
    harbor.reconcile([source], T + 200);
    assert.equal(harbor.state.ships.get(commit.id).status, 'departing');
});
