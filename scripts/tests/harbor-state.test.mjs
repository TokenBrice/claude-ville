import test from 'node:test';
import assert from 'node:assert/strict';
import {
    BERTHS,
    buildDockLayoutFresh,
    roadsteadMooringClearOfHulls,
    roadsteadMooringUnoccupied,
} from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import {
    PR_QUAY_HOLD_MS,
    findMooredPullRequest,
    nextLifecycleTransitionAt,
    reduceHarborTrafficState,
} from '../../claudeville/src/presentation/character-mode/HarborState.js';

const T = Date.parse('2026-12-29T10:00:00Z');
const merge = number => ({
    type: 'pr', action: 'merge', id: `merge-${String(number).padStart(2, '0')}`,
    project: '/w/quay', number, timestamp: T, success: true,
});

function checkReservations(state) {
    const slots = new Set();
    const tiles = [];
    const fleet = [...buildDockLayoutFresh(state).byShipId.values()];
    for (const ship of state.ships.values()) {
        if (!ship.prShip) continue;
        const booked = ship.arrivingKind === 'pr-merge';
        if (booked) {
            assert.ok(BERTHS[ship.berthIndex]);
            assert.ok(!slots.has(ship.berthIndex), `double booking at ${ship.berthIndex}`);
            slots.add(ship.berthIndex);
        } else {
            assert.equal(ship.berthIndex, -1);
            assert.ok(ship.prMergeOrder);
            assert.equal(findMooredPullRequest(state, ship), null, 'a queued merge cannot match another merge');
        }
        const tile = booked ? ship.arrivingToTile : ship.inboundRoadsteadTile;
        assert.ok(roadsteadMooringUnoccupied(tile, tiles), `cutter overlap at ${ship.id}`);
        assert.ok(roadsteadMooringClearOfHulls(tile, fleet), `fleet overlap at ${ship.id}`);
        if (ship.status === 'exiting') assert.deepEqual(ship.exitFromTile, tile);
        tiles.push(tile);
    }
    return slots.size;
}

test('24 simultaneous merges drain FIFO on lifecycle ticks with no repeated slot or cutter overlap', () => {
    const events = Array.from({ length: 24 }, (_, i) => merge(i + 1));
    let now = T;
    let state = reduceHarborTrafficState(null, events.toReversed(), { now });
    assert.equal(state.ships.size, 24);
    const served = new Set();
    const anchored = new Set();
    const reservations = new Map();
    for (let step = 0; state.ships.size && step < 120; step++) {
        assert.equal(checkReservations(state), Math.min(12, state.ships.size));
        for (const ship of state.ships.values()) {
            if (ship.arrivingKind !== 'pr-merge') continue;
            served.add(ship.prNumber);
            if (ship.status === 'anchored') anchored.add(ship.prNumber);
            if (reservations.has(ship.id)) assert.deepEqual(ship.arrivingToTile, reservations.get(ship.id));
            reservations.set(ship.id, ship.arrivingToTile);
            if (ship.prNumber > 12) {
                assert.ok(ship.prFromTile, 'the waiting cutter sails from its roadstead');
                assert.ok(ship.arrivingStartedAt > T + PR_QUAY_HOLD_MS);
            }
        }
        const next = nextLifecycleTransitionAt(state, { replay: false });
        assert.ok(Number.isFinite(next) && next > now, 'the queue advances without a fresh event');
        now = next;
        state = reduceHarborTrafficState(state, [], { now });
    }
    assert.deepEqual([...served], events.map(event => event.number));
    assert.equal(anchored.size, 24);
    assert.equal(state.ships.size, 0);
    assert.equal(reduceHarborTrafficState(state, events, { now }).ships.size, 0);
});

test('18 merges alongside docked fleets retain enriched reports and refill only released slots', () => {
    const commits = Array.from({ length: 8 }, (_, i) => ({
        type: 'commit', id: `commit-${i}`, project: `/w/fleet-${i}`, timestamp: T - 100, success: true,
    }));
    const events = Array.from({ length: 18 }, (_, i) => ({ ...merge(i + 1), timestamp: T + (i ? 10 : 0) }));
    const reduce = (state, events, now) => reduceHarborTrafficState(state, events, { now, motionScale: 0 });
    let state = reduce(null, [...commits, ...events], T + 10);
    assert.equal(checkReservations(state), 12);
    const first = state.ships.get('pr:merge-01');
    const richer = { ...events[12], url: 'https://github.com/o/r/pull/13' };
    state = reduce(state, [...events, richer], T + PR_QUAY_HOLD_MS);
    assert.equal(state.ships.size, 26);
    assert.equal(checkReservations(state), 12);
    const released = T + PR_QUAY_HOLD_MS + 1;
    state = reduce(state, [], released);
    const next = state.ships.get('pr:merge-13');
    assert.equal(next.berthIndex, first.berthIndex);
    assert.equal(next.prUrl, richer.url);
    assert.equal(next.prQuayedAt, released);
    assert.equal(checkReservations(state), 12);
    state = reduce(state, [], released + 10);
    assert.equal(checkReservations(state), 6);
    state = reduce(state, [], released + 11 + PR_QUAY_HOLD_MS);
    assert.deepEqual([...state.ships.keys()], commits.map(event => event.id));
});
