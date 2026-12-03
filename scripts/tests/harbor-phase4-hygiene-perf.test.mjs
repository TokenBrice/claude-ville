import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as HarborLayout from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import * as HarborState from '../../claudeville/src/presentation/character-mode/HarborState.js';
import {
    BOOMERANG_IN_MS,
    BOOMERANG_OUT_MS,
    CANCEL_RETURN_MS,
    CAST_OFF_MS,
    HARBOR_FLEET_HOLD_MS,
    HARBOR_REPLAY_RETENTION_MS,
    INBOUND_MOORED_DWELL_MS,
    PR_QUAY_HOLD_MS,
    PR_SHIP_MOOR_MS,
    PUSH_SUMMARY_WINDOW_MS,
    SCUTTLE_MS,
    cloneState,
    departureTimeline,
    inboundExitTimeline,
    inboundMooredAt,
    nextLifecycleTransitionAt,
    reduceHarborTrafficState,
    snapshotHarborTrafficState,
} from '../../claudeville/src/presentation/character-mode/HarborState.js';
import {
    HARBOR_CORRIDOR_FAMILIES,
    HARBOR_LANE_BAND_COUNT,
    HARBOR_LANE_NODES,
    HARBOR_PIER_DECK_LIFT_PX,
    HARBOR_ROUTE_GRAPH,
    HARBOR_ROUTE_WAYPOINTS,
    HARBOR_SHIP_TIERS,
    HARBOR_SQUAD_ANCHORAGES,
    HARBOR_STACK_TIERS,
    HARBOR_LAGOON_CHANNEL_BUOY_TILE,
    LOCAL_WATER_ROUTE_BANDS,
    COMMIT_LAGOON_ROUTE_BANDS,
    routeGraphMetadata,
    stableHash,
} from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import { BAYER4, WAKE_CREST, WAKE_FOAM } from '../../claudeville/src/presentation/character-mode/HarborHulls.js';
import { CHECKS_PENNANT_HOLD_MS, HarborTraffic, harborShipClass } from '../../claudeville/src/presentation/character-mode/HarborTraffic.js';

// Phase 4 Track 4B — dead-abstraction cleanup, constant unification and the
// reducer-only 4 Hz `reconcile` gate (nextLifecycleTransitionAt), the
// empty-dock render-window fix and per-ship motion phase caching.

const T = Date.parse('2026-12-02T10:00:00Z');
const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const MODE_DIR = `${ROOT}claudeville/src/presentation/character-mode/`;
const sha = (n, fill = 'c') => String(n).padStart(40, fill);
const commit = (project, id, n, at, branch = 'main') => ({
    id, type: 'commit', project, repoRoot: project, branch, targetRef: branch, sha: sha(n), label: `commit ${id} subject`,
    ts: at, timestamp: at, success: true, status: 'success', exitCode: 0,
});
const push = (project, id, at, extra = {}) => ({
    id, type: 'push', project, repoRoot: project, branch: 'main', targetRef: 'main', ts: at, timestamp: at, completedAt: at,
    success: true, status: 'success', exitCode: 0, ...extra,
});
const pr = (project, action, n, at) => ({
    id: `${action}-${n}`, type: 'pr', action, project, repoRoot: project, ts: at, completedAt: at + S,
    success: true, exitCode: 0, url: `https://github.com/o/r/pull/${n}`, inferred: true, observed: false,
});
const fetchEvent = (project, n, at) => ({
    id: `fetch-${n}`, type: 'fetch', project, repoRoot: project, branch: 'main', targetRef: 'main',
    ts: at, completedAt: at + S, status: 'success', success: true, exitCode: 0,
});
const agentFor = (project, events, id = 'a') => ({ id, sessionId: id, projectPath: project, repoRoot: project, gitEvents: events });
const reject = { success: false, status: 'rejected', exitCode: 1, stderr: '! [rejected] main -> main (non-fast-forward)' };
// Through the wire normalizer a boolean `success` or an exit code wins; a
// bare cancel keyword is what reads as a soft return.
const cancel = { success: undefined, exitCode: undefined, status: 'cancelled' };

// A harbor reconciled once on `events` at `at`.
function harborWith(project, events, at) {
    const harbor = new HarborTraffic({});
    const agents = [agentFor(project, events)];
    harbor.reconcile(agents, at);
    return { harbor, agents };
}
const shipsOf = (state, predicate) => [...state.ships.values()].filter(predicate);

// ─── 4.3 nextLifecycleTransitionAt ──────────────────────────────────────────

test('4.3: an idle harbor (docked commits only, or nothing) has no lifecycle deadline', () => {
    assert.equal(nextLifecycleTransitionAt(cloneState()), Infinity);
    assert.equal(nextLifecycleTransitionAt(null), Infinity);
    const R = '/w/p4-idle';
    const { harbor } = harborWith(R, [commit(R, 'i1', 1, T - 10 * S), commit(R, 'i2', 2, T - 5 * S)], T);
    assert.equal(harbor.state.ships.size, 2);
    assert.ok(shipsOf(harbor.state, ship => ship.status === 'docked').length === 2);
    assert.equal(nextLifecycleTransitionAt(harbor.state), Infinity, 'docked commits never run on a clock');
    assert.equal(harbor._nextTransitionAt, Infinity);
    harbor.dispose();
});

test('4.3: a departure is due at its earliest retireAt, then its batch at its summary window', () => {
    const R = '/w/p4-depart';
    const events = [commit(R, 'd1', 1, T - 30 * S), commit(R, 'd2', 2, T - 20 * S), push(R, 'pd', T, { landedShas: [sha(1), sha(2)] })];
    const { harbor } = harborWith(R, events, T + S);
    const departing = shipsOf(harbor.state, ship => ship.status === 'departing');
    assert.ok(departing.length >= 1);
    const firstRetire = Math.min(...departing.map(ship => departureTimeline(ship).retireAt));
    assert.equal(nextLifecycleTransitionAt(harbor.state), firstRetire);
    // A tick before it changes nothing; the tick on it retires that hull.
    const before = reduceHarborTrafficState(harbor.state, [], { now: firstRetire - 1 });
    assert.equal(shipsOf(before, ship => ship.status === 'departing').length, departing.length);
    const on = reduceHarborTrafficState(harbor.state, [], { now: firstRetire });
    assert.ok(shipsOf(on, ship => ship.status === 'departing').length < departing.length, 'the deadline is the transition');
    // Once every hull retired, the batch window is what stands.
    const lastRetire = Math.max(...departing.map(ship => departureTimeline(ship).retireAt));
    const sailed = reduceHarborTrafficState(harbor.state, [], { now: lastRetire });
    assert.equal(shipsOf(sailed, ship => ship.status === 'departing').length, 0);
    const batch = sailed.batches.get('push-batch:pd');
    assert.ok(batch, 'the batch outlives its hulls');
    assert.equal(nextLifecycleTransitionAt(sailed), batch.lastArrivalAt + PUSH_SUMMARY_WINDOW_MS);
    // A strict boundary (`now > expiresAt`): on it nothing changes, a tick later it expires.
    const exact = reduceHarborTrafficState(sailed, [], { now: batch.lastArrivalAt + PUSH_SUMMARY_WINDOW_MS });
    assert.ok(exact.batches.has('push-batch:pd'));
    const after = reduceHarborTrafficState(sailed, [], { now: batch.lastArrivalAt + PUSH_SUMMARY_WINDOW_MS + 1 });
    assert.equal(after.batches.has('push-batch:pd'), false);
    // Reduced motion settles every voyage at once.
    assert.equal(nextLifecycleTransitionAt(harbor.state, { motionScale: 0 }), -Infinity);
    harbor.dispose();
});

test('4.3: rejected and cancelled returns are due when sailed home', () => {
    for (const [label, extra, startKey, total] of [
        ['rejected', reject, 'boomerangStartedAt', BOOMERANG_OUT_MS + BOOMERANG_IN_MS],
        ['cancelled', cancel, 'cancelReturnStartedAt', CANCEL_RETURN_MS],
    ]) {
        const R = `/w/p4-${label}`;
        const { harbor } = harborWith(R, [commit(R, `${label}-c`, 3, T - 20 * S), push(R, `p-${label}`, T, extra)], T + S);
        const ship = shipsOf(harbor.state, item => item.status === 'rejecting' || item.status === 'cancelling')[0];
        assert.ok(ship, `${label}: a hull sails out and home`);
        const dueAt = Number(ship[startKey]) + total;
        assert.equal(nextLifecycleTransitionAt(harbor.state), dueAt, label);
        const home = reduceHarborTrafficState(harbor.state, [], { now: dueAt });
        assert.equal(home.ships.get(ship.id).status, 'docked', `${label}: redocked on its deadline`);
        harbor.dispose();
    }
});

test('4.3: a scuttle is due SCUTTLE_MS after its fade began', () => {
    const R = '/w/p4-scuttle';
    const { harbor } = harborWith(R, [commit(R, 's1', 4, T - 20 * S)], T);
    const state = cloneState(harbor.state);
    const ship = state.ships.get('s1');
    ship.status = 'scuttling';
    ship.scuttleStartedAt = T + 2 * S;
    assert.equal(nextLifecycleTransitionAt(state), T + 2 * S + SCUTTLE_MS);
    assert.equal(reduceHarborTrafficState(state, [], { now: T + 2 * S + SCUTTLE_MS - 1 }).ships.has('s1'), true);
    assert.equal(reduceHarborTrafficState(state, [], { now: T + 2 * S + SCUTTLE_MS }).ships.has('s1'), false);
    harbor.dispose();
});

test('4.3: a PR cutter is due at its mooring, its two-hour hold, then its exit', () => {
    const R = '/w/p4-pr';
    const { harbor } = harborWith(R, [pr(R, 'create', 41, T)], T + S);
    const cutter = shipsOf(harbor.state, ship => ship.prShip)[0];
    assert.equal(cutter.status, 'arriving');
    assert.equal(nextLifecycleTransitionAt(harbor.state), inboundMooredAt(cutter));
    const moored = reduceHarborTrafficState(harbor.state, [], { now: inboundMooredAt(cutter) });
    const anchored = moored.ships.get(cutter.id);
    assert.equal(anchored.status, 'anchored');
    const holdEnds = anchored.prMooredAt + PR_SHIP_MOOR_MS;
    // Retention of the PR event's id stays live while the cutter carries it.
    assert.equal(nextLifecycleTransitionAt(moored), holdEnds);
    assert.equal(reduceHarborTrafficState(moored, [], { now: holdEnds }).ships.get(cutter.id).status, 'anchored', 'strict: still moored on the boundary');
    const exiting = reduceHarborTrafficState(moored, [], { now: holdEnds + 1 });
    const leaving = exiting.ships.get(cutter.id);
    assert.equal(leaving.status, 'exiting');
    const exitEnds = inboundExitTimeline(leaving).retireAt;
    assert.equal(leaving.exitStartedAt + leaving.exitDuration, exitEnds);
    assert.equal(nextLifecycleTransitionAt(exiting) <= exitEnds, true);
    const gone = reduceHarborTrafficState(exiting, [], { now: leaving.exitStartedAt + leaving.exitDuration });
    assert.equal(gone.ships.has(cutter.id), false, 'retired once its exit is sailed');
    harbor.dispose();
});

test('4.3: a merged PR holds its quay ten minutes; a fetch its dwell', () => {
    const R = '/w/p4-merge';
    const events = [pr(R, 'create', 7, T)];
    const harbor = new HarborTraffic({});
    harbor.reconcile([agentFor(R, [...events])], T + S);
    const createdCutter = shipsOf(harbor.state, ship => ship.prShip)[0];
    harbor.reconcile([agentFor(R, [...events])], inboundMooredAt(createdCutter) + S);
    events.push(pr(R, 'merge', 7, inboundMooredAt(createdCutter) + 10 * S));
    harbor.reconcile([agentFor(R, [...events])], inboundMooredAt(createdCutter) + 11 * S);
    const merging = shipsOf(harbor.state, ship => ship.arrivingKind === 'pr-merge')[0];
    assert.ok(merging, 'the merge sails the cutter to its quay');
    const quayed = reduceHarborTrafficState(harbor.state, [], { now: inboundMooredAt(merging) });
    const atQuay = quayed.ships.get(merging.id);
    assert.equal(atQuay.status, 'anchored');
    assert.equal(nextLifecycleTransitionAt(quayed), (atQuay.prQuayedAt || inboundMooredAt(atQuay)) + PR_QUAY_HOLD_MS);
    harbor.dispose();

    const F = '/w/p4-fetch';
    const fetched = harborWith(F, [fetchEvent(F, 1, T)], T + S).harbor;
    const hull = shipsOf(fetched.state, ship => ship.arrivingKind === 'fetch')[0];
    const anchoredFetch = reduceHarborTrafficState(fetched.state, [], { now: inboundMooredAt(hull) });
    assert.equal(anchoredFetch.ships.get(hull.id).status, 'anchored');
    assert.equal(nextLifecycleTransitionAt(anchoredFetch), inboundMooredAt(anchoredFetch.ships.get(hull.id)) + INBOUND_MOORED_DWELL_MS);
    fetched.dispose();
});

test('4.3: push records and seen events no hull names are due at their replay retention', () => {
    const state = cloneState();
    state.pushEvents.set('old-push', { id: 'old-push', status: 'success', completedAt: T, project: '/w/x' });
    state.seenEventIds.add('old-commit');
    state.seenEventTimes.set('old-commit', T + 5 * S);
    assert.equal(nextLifecycleTransitionAt(state), T + HARBOR_REPLAY_RETENTION_MS);
    const pruned = reduceHarborTrafficState(state, [], { now: T + HARBOR_REPLAY_RETENTION_MS + 1 });
    assert.equal(pruned.pushEvents.has('old-push'), false);
    assert.equal(nextLifecycleTransitionAt(pruned), T + 5 * S + HARBOR_REPLAY_RETENTION_MS);
});

test('4.3: reconcile skips the reducer (no clone) between deadlines and reduces on the deadline', () => {
    const R = '/w/p4-gate';
    const agents = [agentFor(R, [pr(R, 'create', 9, T)])];
    const harbor = new HarborTraffic({});
    harbor.reconcile(agents, T + S);
    const cutter = shipsOf(harbor.state, ship => ship.prShip)[0];
    const deadline = inboundMooredAt(cutter);
    assert.equal(harbor._nextTransitionAt, deadline);
    const prev = harbor.state;
    const reductions = harbor.getDiagnostics().stateReductions;
    // 4 Hz ticks before the maintenance pass and before the mooring.
    const ticks = [];
    for (let at = T + S + 250; at < Math.min(deadline, harbor._nextMaintenanceAt); at += 250) ticks.push(at);
    assert.ok(ticks.length >= 8, 'several idle ticks fit before the deadline');
    for (const at of ticks) harbor.reconcile(agents, at);
    assert.equal(harbor.state, prev, 'no tick between deadlines clones the state');
    assert.equal(harbor.getDiagnostics().stateReductions, reductions);
    assert.ok(harbor.getDiagnostics().unchangedReconciliations >= ticks.length);
    // Hold the maintenance pass off: the deadline alone triggers the reduction.
    harbor._nextMaintenanceAt = Infinity;
    harbor.reconcile(agents, deadline - 1);
    assert.equal(harbor.state, prev);
    harbor.reconcile(agents, deadline);
    assert.notEqual(harbor.state, prev, 'reduced right on the deadline');
    assert.equal(harbor.state.ships.get(cutter.id).status, 'anchored');
    assert.equal(harbor._nextTransitionAt, harbor.state.ships.get(cutter.id).prMooredAt + PR_SHIP_MOOR_MS);
    harbor.dispose();
});

test('4.3: a forced pass, a live motion toggle or an edited state always reduces', () => {
    const R = '/w/p4-force';
    const { harbor, agents } = harborWith(R, [commit(R, 'f1', 5, T - 10 * S)], T);
    harbor._nextMaintenanceAt = Infinity;
    let prev = harbor.state;
    harbor.reconcile(agents, T + 250);
    assert.equal(harbor.state, prev);
    harbor.reconcile(agents, T + 500, { force: true });
    assert.notEqual(harbor.state, prev, 'force reduces');
    harbor._nextMaintenanceAt = Infinity;
    prev = harbor.state;
    harbor.setMotionScale(0);
    assert.equal(harbor._nextTransitionAt, -Infinity, 'a live toggle invalidates the deadline');
    harbor.reconcile(agents, T + 750);
    assert.notEqual(harbor.state, prev, 'the toggle reduces on the next pass');
    harbor.setMotionScale(1);
    harbor._nextMaintenanceAt = Infinity;
    prev = harbor.state;
    harbor.reconcile(agents, T + S);
    assert.notEqual(harbor.state, prev);
    harbor._nextMaintenanceAt = Infinity;
    prev = harbor.state;
    harbor.state.batches.set('external', { id: 'external', project: R, startedAt: T, status: 'success' });
    harbor.reconcile(agents, T + 1250);
    assert.notEqual(harbor.state, prev, 'an externally edited state reduces');
    harbor._nextMaintenanceAt = Infinity;
    prev = harbor.state;
    harbor.state = cloneState(prev);
    const replaced = harbor.state;
    harbor.reconcile(agents, T + 1500);
    assert.notEqual(harbor.state, replaced, 'a replaced state reduces');
    harbor.dispose();
    assert.equal(harbor._nextTransitionAt, -Infinity);
});

// ─── 4.3 multi-stage tab resume ─────────────────────────────────────────────

test('4.3: a tab resuming four hours after a PR was created retires its cutter in one pass', () => {
    const R = '/w/p4-resume';
    const agents = [agentFor(R, [pr(R, 'create', 12, T)])];
    const harbor = new HarborTraffic({});
    harbor.reconcile(agents, T + S);
    const cutter = shipsOf(harbor.state, ship => ship.prShip)[0];
    assert.equal(cutter.status, 'arriving');
    const reductions = harbor.getDiagnostics().stateReductions;
    harbor.reconcile(agents, T + 4 * HOUR);
    assert.equal(harbor.getDiagnostics().stateReductions, reductions + 1, 'one reduction settles every elapsed stage');
    assert.equal(harbor.state.ships.has(cutter.id), false, 'never freshly moored for another 2 h, never replaying its exit');
    assert.equal(shipsOf(harbor.state, ship => ship.prShip).length, 0);
    // The pure reducer does the same from the arriving state.
    const arriving = cloneState(harbor.state);
    arriving.ships.set(cutter.id, { ...cutter });
    const resumed = reduceHarborTrafficState(arriving, [], { now: T + 4 * HOUR });
    assert.equal(resumed.ships.has(cutter.id), false);
    // Mid-hold (an hour in) it is moored from its due time, not now.
    const midHold = reduceHarborTrafficState(arriving, [], { now: T + HOUR });
    assert.equal(midHold.ships.get(cutter.id).status, 'anchored');
    assert.equal(midHold.ships.get(cutter.id).prMooredAt, inboundMooredAt(cutter), 'moored at its planned arrival');
    assert.equal(nextLifecycleTransitionAt(midHold), inboundMooredAt(cutter) + PR_SHIP_MOOR_MS);
    harbor.dispose();
});

test('4.3: a return that ended long ago redocks at its due time and settles the scuttle it held', () => {
    const R = '/w/p4-held';
    const { harbor } = harborWith(R, [commit(R, 'h1', 6, T - 20 * S), push(R, 'p-held', T, reject)], T + S);
    const ship = shipsOf(harbor.state, item => item.status === 'rejecting')[0];
    const dueAt = Number(ship.boomerangStartedAt) + BOOMERANG_OUT_MS + BOOMERANG_IN_MS;
    // Live (the gate reduces on the deadline): it redocks and begins its fade there.
    const held = cloneState(harbor.state);
    held.ships.get(ship.id).scuttleOnDock = 'retire';
    const live = reduceHarborTrafficState(held, [], { now: dueAt });
    assert.equal(live.ships.get(ship.id).status, 'scuttling');
    assert.equal(live.ships.get(ship.id).scuttleStartedAt, dueAt);
    assert.equal(nextLifecycleTransitionAt(live), dueAt + SCUTTLE_MS);
    // Resumed an hour later: the return, its redock and its fade are all over.
    const resumed = reduceHarborTrafficState(held, [], { now: dueAt + HOUR });
    assert.equal(resumed.ships.has(ship.id), false, 'the held scuttle settled in the same pass');
    // Without a held scuttle the rejected hull redocks stamped with its due time.
    const plain = reduceHarborTrafficState(harbor.state, [], { now: dueAt + HOUR });
    assert.equal(plain.ships.get(ship.id).status, 'docked');
    assert.equal(plain.ships.get(ship.id).rejectedAt, dueAt);
    harbor.dispose();
});

// ─── 4.3 non-reducer observers keep running ─────────────────────────────────

test('4.3: a skipped reduction still runs the anchorage and checks observers', () => {
    const R = '/w/p4-observers';
    const { harbor, agents } = harborWith(R, [commit(R, 'o1', 7, T - 10 * S), commit(R, 'o2', 8, T - 5 * S)], T);
    harbor._nextMaintenanceAt = Infinity;
    const reductions = harbor.getDiagnostics().stateReductions;
    const key = [...harbor._activeRepoAnchorages.keys()][0];
    assert.ok(key, 'the live repo claims an anchorage');
    harbor.reconcile(agents, T + 2 * MIN);
    assert.equal(harbor.getDiagnostics().stateReductions, reductions);
    assert.equal(harbor._activeRepoAnchorages.get(key).lastActive, T + 2 * MIN, 'the live repo stays home');
    // A second live repo is a reduction trigger (its anchorage moves in).
    const B = '/w/p4-observers-b';
    harbor.reconcile([...agents, agentFor(B, [], 'b')], T + 2 * MIN + 250);
    assert.equal(harbor.getDiagnostics().stateReductions, reductions + 1);
    assert.ok(harbor.state.repoAnchorages.size >= 2 || harbor._activeRepoAnchorages.size === 2);

    // Checks TTL pruning runs on an unchanged source and bumps the version.
    const both = [...agents, agentFor(B, [], 'b')];
    harbor._nextMaintenanceAt = Infinity;
    harbor._jettyChecks.set('jetty-k', { project: R, repoRoot: R, pr: 77, outcome: 'fail', at: T + 2 * MIN, source: 'gh' });
    const version = harbor.getChecksVersion();
    const before = harbor.getDiagnostics().stateReductions;
    harbor.reconcile(both, T + 2 * MIN + CHECKS_PENNANT_HOLD_MS + S);
    assert.equal(harbor.getDiagnostics().stateReductions, before, 'no reduction was due');
    assert.equal(harbor._jettyChecks.has('jetty-k'), false, 'the expired verdict is pruned');
    assert.ok(harbor.getChecksVersion() > version, 'a pinned card refreshes on the checks-only change');
    harbor.dispose();
});

test('4.3: a skipped reduction releases a clearing departure’s held berth on time', () => {
    const R = '/w/p4-hold';
    const events = [commit(R, 'k1', 9, T - 30 * S), commit(R, 'k2', 10, T - 20 * S), push(R, 'p-hold', T, { landedShas: [sha(9)] })];
    const { harbor, agents } = harborWith(R, events, T + S);
    const leaving = shipsOf(harbor.state, ship => ship.status === 'departing')[0];
    assert.ok(leaving);
    const releaseAt = Number(leaving.departStartedAt) + CAST_OFF_MS + HARBOR_FLEET_HOLD_MS;
    assert.ok(harbor._dockTargets.has(leaving.id), 'a clearing departure holds its slot');
    assert.equal(harbor._nextDockTargetsAt, releaseAt);
    assert.ok(harbor._nextTransitionAt > releaseAt, 'no reducer deadline falls on the release');
    harbor._nextMaintenanceAt = Infinity;
    const reductions = harbor.getDiagnostics().stateReductions;
    harbor.reconcile(agents, releaseAt - 1);
    assert.ok(harbor._dockTargets.has(leaving.id));
    harbor.reconcile(agents, releaseAt);
    assert.equal(harbor.getDiagnostics().stateReductions, reductions, 'the reducer stayed gated');
    assert.equal(harbor._dockTargets.has(leaving.id), false, 'the berth is released at castOff + fleet hold');
    harbor.dispose();
});

test('4.3: a skipped reduction raises the untethered flag at its five-minute threshold', () => {
    const R = '/w/p4-untethered';
    const { harbor, agents } = harborWith(R, [commit(R, 'u1', 11, T - 30 * S), commit(R, 'u2', 12, T - 20 * S)], T);
    const oldest = Math.min(...[...harbor.state.ships.values()].map(ship => ship.createdAt));
    assert.equal(harbor._untetheredDueAt, oldest + 5 * MIN);
    harbor._nextMaintenanceAt = Infinity;
    const flagged = () => harbor._packedDockedEntries.some(entry => entry.drawable.payload.untetheredFlag);
    harbor.reconcile(agents, oldest + 5 * MIN - 1);
    assert.equal(flagged(), false);
    const reductions = harbor.getDiagnostics().stateReductions;
    harbor.reconcile(agents, oldest + 5 * MIN);
    assert.equal(harbor.getDiagnostics().stateReductions, reductions, 'the reducer stayed gated');
    assert.equal(flagged(), true, 'the untethered flag rises on its threshold');
    assert.equal(harbor._untetheredDueAt, Infinity);
    harbor.dispose();
});

// ─── 4.3 empty-dock render window ───────────────────────────────────────────

test('4.3: an all-underway fleet builds its render window once per state, not per frame', () => {
    const R = '/w/p4-underway';
    const events = [
        commit(R, 'w1', 21, T - 30 * S), commit(R, 'w2', 22, T - 25 * S), commit(R, 'w3', 23, T - 20 * S),
        push(R, 'p-all', T, { landedShas: [sha(21), sha(22), sha(23)] }),
    ];
    const { harbor } = harborWith(R, events, T + S);
    assert.equal(shipsOf(harbor.state, ship => ship.status === 'docked').length, 0);
    assert.equal(shipsOf(harbor.state, ship => ship.status === 'departing').length, 3);
    assert.equal(harbor._packedDockedEntries.length, 0, 'no docked entry at all');
    let refreshes = 0;
    const refresh = harbor._refreshRenderWindow.bind(harbor);
    harbor._refreshRenderWindow = (now) => { refreshes++; return refresh(now); };
    for (let frame = 0; frame < 30; frame++) {
        harbor.advance(16);
        harbor.enumerateDrawables(T + S + frame * 16);
    }
    assert.equal(refreshes, 0, 'the render window of this state version was already built');
    assert.ok(harbor._activeRenderShips.length >= 1);
    // A new state version rebuilds it exactly once.
    harbor._stateVersion++;
    for (let frame = 30; frame < 40; frame++) {
        harbor.advance(16);
        harbor.enumerateDrawables(T + S + frame * 16);
    }
    assert.equal(refreshes, 1);
    harbor.dispose();
});

test('4.3: hash phases and the hull class live on the motion record', () => {
    const R = '/w/p4-phases';
    const { harbor } = harborWith(R, [commit(R, 'm1', 31, T - 10 * S)], T);
    harbor.enumerateDrawables(T + 16);
    const m = harbor._motion.get('m1');
    assert.ok(m?.phases, 'phases cached on the motion record');
    assert.equal(m.phases.swayPhase, (stableHash('m1:sway') % 1000) / 1000 * Math.PI * 2);
    assert.equal(m.phases.swingHash, stableHash('m1:swing'));
    assert.equal(m.phases.bobPhase, (stableHash('m1') % 1000) / 1000 * Math.PI * 2);
    const payload = harbor._packedDockedEntries[0].drawable.payload;
    const first = harbor._shipClass(payload);
    assert.equal(harbor._shipClass(payload), first, 'resolved once per payload');
    assert.deepEqual(first, harborShipClass(payload));
    payload.status = 'departing';
    assert.notEqual(harbor._shipClass(payload), first, 'a status change resolves it again');
    payload.status = 'docked';
    payload.branch = 'feature/x';
    const branchClass = harbor._shipClass(payload);
    assert.notEqual(branchClass, first, 'a branch change resolves it again');
    payload.visualPackSize = 7;
    assert.equal(harbor._shipClass(payload).key, 'stack5', 'a pack change re-tiers the hull');
    harbor.dispose();
});

// ─── 4.2 dead abstractions & shared constants ───────────────────────────────

test('4.2: the route graph keeps its semantic routes and reads lane-node coordinates', () => {
    const nodes = new Map(HARBOR_LANE_NODES.map(node => [node.id, node]));
    let derived = 0;
    for (const waypoint of Object.values(HARBOR_ROUTE_WAYPOINTS)) {
        const source = waypoint.source;
        if (!source) continue;
        derived++;
        const from = source.laneNode
            ? nodes.get(source.laneNode)
            : source.anchorage
                ? HARBOR_SQUAD_ANCHORAGES.find(anchorage => anchorage.name === source.anchorage)
                : HARBOR_LAGOON_CHANNEL_BUOY_TILE;
        assert.ok(from, `${waypoint.id} has a source`);
        assert.equal(waypoint.tileX, from.tileX, waypoint.id);
        assert.equal(waypoint.tileY, from.tileY, waypoint.id);
    }
    assert.ok(derived >= 10);
    for (const id of ['harbor.mouth', 'roadstead.north', 'roadstead.east', 'lagoon.east', 'lagoon.center']) {
        assert.equal(HARBOR_ROUTE_WAYPOINTS[id].source.laneNode, id, `${id} is the lane node itself`);
        assert.equal(HARBOR_ROUTE_WAYPOINTS[id].tileX, nodes.get(id).tileX);
    }
    // Semantic endpoints stay endpoints.
    assert.equal(HARBOR_ROUTE_WAYPOINTS['berth.quay'].tileX, undefined);
    assert.equal(HARBOR_ROUTE_WAYPOINTS['berth.pull'].tileX, undefined);
    assert.equal(HARBOR_ROUTE_WAYPOINTS['sea.exit'].tileY, HarborLayout.DEPARTURE_EDGE_Y);
    for (const route of Object.values(HARBOR_ROUTE_GRAPH.routes)) {
        for (const id of route.waypoints) assert.ok(HARBOR_ROUTE_WAYPOINTS[id], `${route.id}: ${id}`);
    }
    const transfer = routeGraphMetadata('storage.lagoon-transfer');
    assert.deepEqual(transfer.waypointIds, ['harbor.inner-basin', 'lagoon.channel-buoy', 'lagoon.south-channel', 'lagoon.center']);
    assert.deepEqual(transfer.waypoints[1], { id: 'lagoon.channel-buoy', name: 'Lagoon Channel Buoy', zone: 'commit-lagoon', ...HARBOR_LAGOON_CHANNEL_BUOY_TILE });
    const pull = routeGraphMetadata('inbound.pull');
    assert.equal(pull.fromWaypoint, 'sea.exit');
    assert.equal(pull.toWaypoint, 'berth.pull');
    assert.equal(routeGraphMetadata('berth.assignment').toWaypoint, 'berth.quay');
});

test('4.2: SEA_LANES is retired; constructors seed laneIndex from HARBOR_LANE_BAND_COUNT without bias', () => {
    assert.equal('SEA_LANES' in HarborLayout, false);
    const sizes = [
        LOCAL_WATER_ROUTE_BANDS.length,
        COMMIT_LAGOON_ROUTE_BANDS.length,
        ...Object.values(HARBOR_CORRIDOR_FAMILIES).map(list => list.length),
    ];
    for (const size of sizes) assert.equal(HARBOR_LANE_BAND_COUNT % size, 0, `${size} divides the band count`);
    assert.equal(HARBOR_LANE_BAND_COUNT, 6);
    // Every list entry is picked equally often over the band count's range.
    for (const size of new Set(sizes)) {
        const counts = new Array(size).fill(0);
        for (let laneIndex = 0; laneIndex < HARBOR_LANE_BAND_COUNT; laneIndex++) counts[laneIndex % size]++;
        assert.equal(new Set(counts).size, 1, `no first-band bias over ${size}`);
    }
    // A commit and a PR cutter carry a laneIndex in range, kept by snapshots.
    const R = '/w/p4-lanes';
    const { harbor } = harborWith(R, [commit(R, 'l1', 41, T - 10 * S), pr(R, 'create', 5, T)], T + S);
    for (const ship of harbor.state.ships.values()) {
        assert.ok(Number.isInteger(ship.laneIndex) && ship.laneIndex >= 0 && ship.laneIndex < HARBOR_LANE_BAND_COUNT, ship.id);
    }
    const snapshot = snapshotHarborTrafficState(harbor.state);
    for (const ship of snapshot.ships) assert.ok(Number.isInteger(ship.laneIndex), `${ship.id} snapshot keeps laneIndex`);
    harbor.dispose();
});

test('4.2: write-only departure fields are gone; departEventId stays', () => {
    const R = '/w/p4-fields';
    const events = [commit(R, 'x1', 51, T - 20 * S), commit(R, 'x2', 52, T - 10 * S), push(R, 'p-fields', T, { landedShas: [sha(51), sha(52)] })];
    const { harbor } = harborWith(R, events, T + S);
    const departing = shipsOf(harbor.state, ship => ship.status === 'departing');
    assert.ok(departing.length);
    for (const ship of departing) {
        for (const key of ['departRouteOffset', 'departStaggerMs', 'departEventTime', 'pushSeenAt', 'castOffStartedAt']) {
            assert.equal(key in ship, false, `${ship.id}.${key}`);
        }
        assert.equal(ship.departEventId, 'p-fields', 'replay retention and snapshots read departEventId');
        assert.ok(HarborState.harborLiveEventIds(harbor.state).has('p-fields'));
    }
    assert.ok(snapshotHarborTrafficState(harbor.state).ships.some(ship => ship.departEventId === 'p-fields'));
    assert.equal(typeof HarborTraffic.prototype.setWaterRouteData, 'undefined');
    assert.equal('waterRouteData' in harbor, false);
    harbor.dispose();
});

test('4.2: one tier lookup, one Bayer table, one foam pair, one pier deck lift', () => {
    // Every tier HarborLayout can pick resolves to its own class art.
    for (const tier of [...HARBOR_SHIP_TIERS, ...HARBOR_STACK_TIERS]) {
        const stack = HARBOR_STACK_TIERS.includes(tier);
        const ship = stack
            ? { id: `t-${tier.key}`, status: 'departing', departTierKey: tier.key, departCargoCount: 3 }
            : { id: `t-${tier.key}`, status: 'departing', departTierKey: tier.key, departCargoCount: 1 };
        const shipClass = harborShipClass(ship);
        assert.equal(shipClass.key, tier.key);
        assert.equal(shipClass.spriteId, `prop.harborShip.${tier.key}`);
        assert.equal(shipClass.wakeScale, tier.footprint);
        assert.equal(shipClass.minCommits, tier.minCommits);
        assert.ok(Number.isFinite(shipClass.cargoRows) && Number.isFinite(shipClass.mastCount) && Number.isFinite(shipClass.labelLift));
        if (stack) assert.equal(shipClass.badge, '3x', 'a stack badge carries the exact count');
    }
    assert.equal(harborShipClass({ isInbound: true, prShip: true }).badge, '', 'a PR cutter carries no count');
    assert.equal(harborShipClass({ isInbound: true }).key, 'cutter');
    assert.equal(harborShipClass({ releaseSail: true }).key, 'sloop');
    assert.equal(harborShipClass({ releaseSail: true }).packSize, 1);

    const traffic = readFileSync(`${MODE_DIR}HarborTraffic.js`, 'utf8');
    const hulls = readFileSync(`${MODE_DIR}HarborHulls.js`, 'utf8');
    const bayerLiteral = /\[\s*0,\s*8,\s*2,\s*10,\s*12,\s*4,\s*14,\s*6,\s*3,\s*11,\s*1,\s*9,\s*15,\s*7,\s*13,\s*5\s*\]/g;
    assert.equal((hulls.match(bayerLiteral) || []).length, 1, 'HarborHulls owns the one Bayer table');
    assert.equal((traffic.match(bayerLiteral) || []).length, 0, 'HarborTraffic imports it');
    assert.deepEqual([...BAYER4], [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]);
    assert.equal(WAKE_FOAM, '#c8e4de');
    assert.equal(WAKE_CREST, '#eaf4f0');
    assert.equal(traffic.includes("'#c8e4de'"), false, 'no second foam literal');
    assert.equal(traffic.includes("'#eaf4f0'"), false, 'no second crest literal');
    assert.equal(/const PIER_DECK_LIFT_PX\b/.test(traffic), false);
    assert.equal(HARBOR_PIER_DECK_LIFT_PX, 12);
    assert.equal(/\bfunction reversedTiles\b|_reversedTiles/.test(traffic), false);
    assert.equal(/from '\.\.\/\.\.\/config\/artPalette\.js'/.test(traffic), false, 'no unused ART_RAMPS import');
    assert.equal(/const HARBOR_SHIP_CLASSES\b|HARBOR_SHIP_STACK_CLASSES/.test(traffic), false, 'no second tier table');
});

test('4.2/4.3: the harbor traffic bounds smoke still passes', () => {
    const run = spawnSync(process.execPath, ['scripts/smoke/harbor-traffic-bounds.mjs'], {
        cwd: ROOT,
        env: { ...process.env, NODE_NO_WARNINGS: '1' },
        encoding: 'utf8',
        timeout: 120_000,
    });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /harbor traffic bounds smoke passed/);
});
