import test from 'node:test';
import assert from 'node:assert/strict';

import {
    initialVillageState,
    LinkState,
    linkDown,
    reduceVillageState,
    VillagePhase,
} from '../../claudeville/src/application/VillageState.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { shortcutBlocked } from '../../claudeville/src/presentation/shared/ShortcutGuard.js';
import { connectionChip, TopBar } from '../../claudeville/src/presentation/shared/TopBar.js';

function villageAfter(actions) {
    return actions.reduce((state, action) => reduceVillageState(state, action), initialVillageState());
}

const HEALTHY = { type: 'providers', providers: [{ id: 'claude', health: 'healthy', sessions: 3 }] };

function agent(id, status, { departed = false } = {}) {
    return { id, status, isDeparted: departed, tokens: {}, cost: 0 };
}

function worldOf(agents) {
    const world = new World();
    for (const entry of agents) world.agents.set(entry.id, entry);
    return world;
}

test('the top-bar KPIs sum to the agent count, a finished lead on its own count (UI-1, Q4)', () => {
    const world = worldOf([
        agent('w1', AgentStatus.WORKING),
        agent('w2', AgentStatus.WORKING),
        agent('i1', AgentStatus.IDLE),
        agent('c1', AgentStatus.COMPLETED),
        agent('c2', AgentStatus.COMPLETED),
        { ...agent('m1', AgentStatus.COMPLETED), turnState: 'awaiting_input' },
        agent('q1', AgentStatus.WAITING),
        agent('n1', AgentStatus.WAITING_ON_USER),
        agent('e1', AgentStatus.ERRORED),
        agent('l1', AgentStatus.RATE_LIMITED),
    ]);
    const stats = world.getStats();
    assert.deepEqual(
        { working: stats.working, idle: stats.idle, waiting: stats.waiting, yourMove: stats.yourMove, attention: stats.attention, total: stats.total },
        { working: 2, idle: 3, waiting: 1, yourMove: 1, attention: 3, total: 10 },
    );
    assert.equal(stats.working + stats.idle + stats.waiting + stats.yourMove + stats.attention, stats.total);
});

test('the attention tip says who and why, the your-move tip who, how long and where, oldest first', () => {
    const ago = minutes => Date.now() - minutes * 60_000;
    const done = (id, name, minutes, projectPath) => ({ id, name, projectPath, status: AgentStatus.COMPLETED, turnState: 'awaiting_input', awaitingSince: ago(minutes) });
    const world = worldOf([
        done('new', 'Cinder', 6, '/work/quarry'),
        done('old', 'Bramble', 47, '/work/orchard'),
        { id: 'ask', name: 'Juniper', status: AgentStatus.WAITING_ON_USER, waitReason: 'question', awaitingSince: ago(4) },
        { id: 'err', name: 'Quill', status: AgentStatus.ERRORED, awaitingSince: ago(2) },
    ]);
    const segment = { dataset: {}, setAttribute() {}, removeAttribute() {} };
    const badge = { dataset: {}, setAttribute() {}, removeAttribute() {} };
    const bar = Object.assign(Object.create(TopBar.prototype), {
        world,
        els: { attention: badge, yourMove: { parentElement: segment, closest: () => segment } },
    });
    bar._renderCountTips();
    const move = segment.dataset.tip.split('\n');
    assert.deepEqual(move.slice(1), ['Bramble · 47m · orchard', 'Cinder · 6m · quarry']);
    assert.match(badge.dataset.tip, /Juniper · 4m · Asked you a question\nQuill · 2m · Error/);
});

test('a departed villager is in neither the idle count nor the total', () => {
    const world = worldOf([
        agent('w1', AgentStatus.WORKING),
        agent('c1', AgentStatus.COMPLETED),
        agent('gone', AgentStatus.COMPLETED, { departed: true }),
    ]);
    const stats = world.getStats();
    assert.equal(stats.idle, 1);
    assert.equal(stats.total, 2);
    assert.equal(stats.working + stats.idle + stats.waiting + stats.attention, stats.total);
});

test('getStats no longer carries the dead lifetime totals (UI-14)', () => {
    const stats = worldOf([agent('w1', AgentStatus.WORKING)]).getStats();
    assert.equal('totalCost' in stats, false);
    assert.equal('totalTokens' in stats, false);
});

test('a server outage reads RECONNECTING n, not DEGRADED (EN-1)', () => {
    const state = villageAfter([
        HEALTHY,
        { type: 'snapshot', source: 'websocket', agentCount: 3, at: 1_000 },
        // The REST fallback fails first, then the socket starts retrying.
        { type: 'source-failed', code: 'session-poll-failed' },
        { type: 'link', state: LinkState.RECONNECTING, attempts: 4, nextRetryAt: 9_000, lastErrorCode: 'socket-closed' },
    ]);
    assert.equal(state.phase, VillagePhase.DEGRADED);
    assert.equal(linkDown(state, 2_000), true);
    assert.deepEqual(connectionChip(state, 2_000), { label: 'RECONNECTING 4', state: LinkState.RECONNECTING, stale: false });
});

test('a silent link reads STALE with its age before DEGRADED (EN-1)', () => {
    const state = villageAfter([
        HEALTHY,
        { type: 'snapshot', source: 'polling', agentCount: 3, at: 1_000 },
        { type: 'source-failed', code: 'session-poll-failed' },
    ]);
    assert.equal(state.phase, VillagePhase.DEGRADED);
    assert.equal(connectionChip(state, 19_000).label, 'DEGRADED');
    const chip = connectionChip(state, 36_000);
    assert.equal(chip.label, 'STALE / last seen 35s ago');
    assert.equal(chip.state, LinkState.STALE);
    assert.equal(chip.stale, true);
});

test('a provider that cannot be read behind a live link still reads DEGRADED', () => {
    const state = villageAfter([
        { type: 'providers', providers: [{ id: 'codex', health: 'degraded' }] },
        { type: 'snapshot', source: 'websocket', agentCount: 2, at: 1_000 },
        { type: 'link', state: LinkState.LIVE },
    ]);
    assert.equal(state.phase, VillagePhase.DEGRADED);
    assert.equal(linkDown(state, 2_000), false);
    assert.equal(connectionChip(state, 2_000).label, 'DEGRADED');
});

test('one shortcut guard: no key acts while typing, under the modal or a popover, or on a repeat (UI-11)', () => {
    const doc = ({ modalOpen = false, popoverOpen = false } = {}) => ({
        getElementById: id => (id === 'modalOverlay' ? { getAttribute: () => (modalOpen ? 'false' : 'true') } : null),
        querySelector: () => (popoverOpen ? {} : null),
    });
    const key = (tagName = 'BODY', extra = {}) => ({ key: 'a', target: { tagName }, repeat: false, ...extra });
    assert.equal(shortcutBlocked(key(), { doc: doc() }), false);
    for (const tag of ['INPUT', 'TEXTAREA', 'SELECT']) assert.equal(shortcutBlocked(key(tag), { doc: doc() }), true, tag);
    assert.equal(shortcutBlocked(key('DIV', { target: { tagName: 'DIV', isContentEditable: true } }), { doc: doc() }), true);
    assert.equal(shortcutBlocked(key(), { doc: doc({ modalOpen: true }) }), true, 'under the modal');
    assert.equal(shortcutBlocked(key(), { doc: doc({ popoverOpen: true }) }), true, 'under an auto popover');
    assert.equal(shortcutBlocked(key('BODY', { repeat: true }), { doc: doc() }), true, 'a held key');
});

test('the simulator never reads as a lost link', () => {
    const state = villageAfter([
        HEALTHY,
        { type: 'snapshot', source: 'simulator', agentCount: 3, at: 1_000 },
        { type: 'link', state: LinkState.RECONNECTING, attempts: 2 },
    ]);
    assert.equal(linkDown(state, 60_000), false);
});

test('custom TopBar drop panels own global shortcuts without native popover support', () => {
    const doc = { querySelector: selector => selector === '[data-popover-open="true"]' ? {} : null };
    for (const key of ['a', 'm', '/', 'k']) assert.equal(shortcutBlocked({ key }, { doc }), true);
});
