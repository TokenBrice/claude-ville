import test from 'node:test';
import assert from 'node:assert/strict';
import {
    MAX_HARBOR_SHIPS, harborOverflowDockCount, reduceHarborTrafficState,
} from '../../claudeville/src/presentation/character-mode/HarborState.js';

const project = '/w/overflow';
const start = Date.parse('2026-12-01T10:00:00Z');
const complete = { now: start + 10_000, complete: true };
function commits(count) {
    return Array.from({ length: count }, (_, i) => ({
        id: `c${i}`, type: 'commit', project, branch: 'main', success: true, timestamp: start + i,
        sha: i.toString(16).padStart(8, '0').padEnd(40, 'a'),
    }));
}

test('a complete replay counts all 300 evicted commits independently of the 256-item sample', () => {
    const events = commits(MAX_HARBOR_SHIPS + 300);
    const first = reduceHarborTrafficState(null, events, complete);
    assert.equal(first.ships.size, MAX_HARBOR_SHIPS);
    assert.equal(harborOverflowDockCount(first), 300);
    const replay = reduceHarborTrafficState(first, events, complete);
    assert.equal(harborOverflowDockCount(replay), 300);
    const [record] = replay.overflowDockCounts.values();
    assert.equal(record.items.length, 256);
    assert.equal(record.earliestEventTime, start);
    assert.equal(record.latestEventTime, start + 299);

    // The first commit is already outside the sample. A containment push
    // publishes it, and a second report of another commit adds no cargo.
    const push = { id: 'push', type: 'push', project, branch: 'main', success: true,
        timestamp: start + 5_000, landedShas: [events[0].sha] };
    const duplicate = { ...events[1], id: 'also-c1', sha: events[1].sha.slice(0, 8) };
    const after = reduceHarborTrafficState(replay, [...events, duplicate, push], complete);
    assert.equal(harborOverflowDockCount(after), 299);
    assert.equal(harborOverflowDockCount(reduceHarborTrafficState(after, events, complete)), 299);
});

test('a failed correction removes the only overflow commit even when its event ID remains live', () => {
    const events = commits(MAX_HARBOR_SHIPS + 1);
    const first = reduceHarborTrafficState(null, events, complete);
    assert.equal(harborOverflowDockCount(first), 1);
    const corrected = [{ ...events[0], success: false, exitCode: 1 }, ...events.slice(1)];
    const replay = reduceHarborTrafficState(first, corrected, complete);
    assert.equal(harborOverflowDockCount(replay), 0);
    assert.equal(replay.overflowDockCounts.size, 0);
});

test('a retiring follower updates its surviving leader in the same reduction', () => {
    const state = reduceHarborTrafficState(null, commits(3).slice(1), complete);
    for (const ship of state.ships.values()) {
        const leader = ship.id === 'c1';
        Object.assign(ship, { status: 'departing', visualPackLeadId: 'c1', visualPackSize: leader ? 2 : 1,
            departCargoCount: leader ? 2 : 1, departStartedAt: start, departMsOverride: leader ? 20_000 : 5_000 });
    }
    const after = reduceHarborTrafficState(state, [], { now: complete.now });
    assert.equal(after.ships.has('c2'), false);
    const lead = after.ships.get('c1');
    assert.equal(lead.visualPackSize, 1);
    assert.equal(lead.departCargoCount, 1);
});
