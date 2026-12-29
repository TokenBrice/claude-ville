import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { Agent } from '../../claudeville/src/domain/entities/Agent.js';
import { homeDistrictFor } from '../../claudeville/src/presentation/character-mode/HomeDistrict.js';
import { resolveUpdateRouteBuilding } from '../../claudeville/src/presentation/character-mode/MovementRouting.js';
import { VisitIntentManager } from '../../claudeville/src/presentation/character-mode/VisitIntentManager.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { BuildingSprite } from '../../claudeville/src/presentation/character-mode/BuildingSprite.js';
import { tileToWorld } from '../../claudeville/src/presentation/character-mode/Projection.js';
import { LandmarkActivity } from '../../claudeville/src/presentation/character-mode/LandmarkActivity.js';

const NOW = 1_800_000_000_000;
const worker = (extra = {}) => ({
    id: 'routing-worker', status: AgentStatus.WORKING,
    provider: 'claude', model: 'claude-sonnet-4-6', tokens: { input: 1000 },
    ...extra,
});

test('the Mine keeps mixed cost stamps and marks the tally as partly estimated', t => {
    const activity = new LandmarkActivity();
    t.after(() => activity.dispose());
    const agent = worker({ signalObservedAt: NOW, cost: { usd: 1, source: 'mixed' } });
    activity.reconcile([agent], [], NOW);
    agent.cost = { ...agent.cost, usd: 1.25 };
    activity.reconcile([agent], [], NOW + 1000);
    const { cost } = activity.getMineAssay(NOW + 1000);
    assert.equal(cost.usd, 0.25);
    assert.deepEqual(cost.stamps, ['mixed']);
    assert.match(cost.label, /incl\. est\./);

    const paint = source => {
        const fills = [];
        BuildingSprite.prototype._drawAssayRack.call({}, { fillRect: (...args) => fills.push(args) },
            { x: 0, y: 0 }, { w: 30, h: 12 }, { stamps: [source] });
        return fills;
    };
    assert.notDeepEqual(paint('mixed'), paint('provider'));
    assert.notDeepEqual(paint('mixed'), paint('estimate'));
});

function tokenIntents(manager, now) {
    return manager.snapshot(now).intents.filter(intent => intent.source === 'token');
}

test('home district is session-stable and covers only capacity-bearing work landmarks', () => {
    const districts = new Set();
    for (let i = 0; i < 256; i++) {
        const sessionId = `session-${i}`;
        const district = homeDistrictFor({ id: `body-${i}`, sessionId });
        assert.equal(homeDistrictFor({ id: 'replacement-body', sessionId }), district);
        const building = BUILDING_DEFS.find(def => def.type === district);
        assert.ok(building.capacity.work > 0);
        assert.ok(building.visitTiles.some(slot => slot.role === 'work'));
        assert.notEqual(district, 'watchtower');
        districts.add(district);
    }
    assert.ok(districts.size > 1, 'no-signal workers spread over districts');
});

test('intent, live tool, target and last-known evidence all beat the home district', () => {
    const agent = worker();
    const options = { agent, status: agent.status };
    assert.equal(resolveUpdateRouteBuilding(options), homeDistrictFor(agent));
    assert.equal(resolveUpdateRouteBuilding({ ...options, activeIntentBuilding: 'harbor' }), 'harbor');
    assert.equal(resolveUpdateRouteBuilding({ ...options, targetBuilding: 'archive' }), 'archive');
    assert.equal(resolveUpdateRouteBuilding({ ...options, lastKnownBuilding: 'forge' }), 'forge');
    agent.currentTool = 'Edit';
    agent.currentToolInput = { file_path: 'src/main.js' };
    assert.equal(resolveUpdateRouteBuilding({ ...options, targetBuilding: 'command' }), 'forge');
    const sprite = new AgentSprite(agent);
    assert.equal(sprite._targetBuildingTypeForState(), 'forge');
    assert.equal(sprite._fallbackBuildingForState().type, 'forge');
    agent.currentTool = null;
    assert.equal(sprite._targetBuildingTypeForState(), homeDistrictFor(agent));
    assert.equal(sprite._fallbackBuildingForState().type, homeDistrictFor(agent));
    for (const [status, building] of [
        [AgentStatus.WAITING_ON_USER, 'command'],
        [AgentStatus.ERRORED, 'watchtower'],
        [AgentStatus.RATE_LIMITED, 'watchtower'],
    ]) {
        agent.status = status;
        assert.equal(resolveUpdateRouteBuilding({ agent, status }), building);
        assert.equal(sprite._fallbackBuildingForState().type, building);
    }
});

test('cash-out accumulates session deltas, has priority 55 and a 90-second cooldown', t => {
    const manager = new VisitIntentManager({ now: () => NOW });
    t.after(() => manager.dispose());
    const agent = worker();
    manager.reconcile([agent], NOW);
    for (let i = 1; i <= 7; i++) {
        agent.tokens.input = 1000 + i * 1000;
        manager.reconcile([agent], NOW + i * 1000);
        assert.equal(tokenIntents(manager, NOW + i * 1000).length, 0);
    }
    agent.tokens.input = 9000;
    manager.reconcile([agent], NOW + 8000);
    const cashOut = tokenIntents(manager, NOW + 8000)[0];
    assert.equal(cashOut.reason, 'cash-out');
    assert.equal(cashOut.priority, 55);
    agent.tokens.input = 17000;
    manager.reconcile([agent], NOW + 97000);
    assert.equal(tokenIntents(manager, NOW + 97000).length, 0);
    manager.reconcile([agent], NOW + 98000);
    assert.equal(tokenIntents(manager, NOW + 98000).length, 1);
    manager.reconcile([], NOW + 99000);
    assert.equal(manager.cashOutSnapshots.size, 0, 'departed sessions release cooldown state');
});

test('four percent of a known context window can trigger before eight thousand tokens', t => {
    const manager = new VisitIntentManager({ now: () => NOW });
    t.after(() => manager.dispose());
    const agent = worker({ tokens: { input: 1000, contextWindowMax: 100000 } });
    manager.reconcile([agent], NOW);
    agent.tokens.input = 4999;
    manager.reconcile([agent], NOW + 1000);
    assert.equal(tokenIntents(manager, NOW + 1000).length, 0);
    agent.tokens.input = 5000;
    manager.reconcile([agent], NOW + 2000);
    assert.equal(tokenIntents(manager, NOW + 2000)[0].payload.delta, 4000);
});

test('token receipts never interrupt or queue a commute behind live tools', t => {
    const manager = new VisitIntentManager({ now: () => NOW });
    t.after(() => manager.dispose());
    const agent = worker({ currentTool: 'Edit', currentToolInput: { file_path: 'src/main.js' } });
    manager.reconcile([agent], NOW);
    agent.tokens.input += 1024;
    manager.reconcile([agent], NOW + 1000);
    assert.equal(tokenIntents(manager, NOW + 1000).length, 0, 'token-delta is cue-only');
    agent.tokens.input += 8000;
    manager.reconcile([agent], NOW + 2000);
    assert.equal(tokenIntents(manager, NOW + 2000).length, 0, 'cash-out is cue-only mid-tool');
    assert.equal(manager.getIntentForAgent(agent.id, NOW + 2000).source, 'tool');
    agent.currentTool = null;
    manager.reconcile([agent], NOW + 33000);
    assert.equal(tokenIntents(manager, NOW + 33000).length, 0, 'tool expiry does not revive a token commute');
    agent.tokens.input += 8000;
    manager.reconcile([agent], NOW + 91000);
    assert.equal(tokenIntents(manager, NOW + 91000).length, 0, 'cooldown applies to cue-only receipts too');
    manager.reconcile([agent], NOW + 92000);
    assert.equal(tokenIntents(manager, NOW + 92000)[0].priority, 55);
    agent.currentTool = 'Edit';
    manager.reconcile([agent], NOW + 93000);
    assert.equal(tokenIntents(manager, NOW + 93000).length, 0, 'a new tool clears pending cash-out');
    assert.equal(manager.getIntentForAgent(agent.id, NOW + 93000).priority, 80);
});

test('context pressure still carries a real Mine intent even mid-tool', t => {
    const manager = new VisitIntentManager({ now: () => NOW });
    t.after(() => manager.dispose());
    const agent = worker({ currentTool: 'Edit', tokens: { input: 1000, contextWindow: 85000, contextWindowMax: 100000 } });
    manager.reconcile([agent], NOW);
    assert.ok(manager.snapshot(NOW).intents.some(intent => intent.reason === 'context-pressure' && intent.building === 'mine'));
});

test('large mid-tool token receipts reach existing Mine carts without a Mine visitor', t => {
    const activity = new LandmarkActivity();
    t.after(() => activity.dispose());
    const agent = worker({ currentTool: 'Edit', tokens: { input: 1000, cacheRead: 1000, availability: 'observed' } });
    activity.reconcile([agent], [], NOW);
    agent.tokens = { input: 9000, cacheRead: 5000, availability: 'observed' };
    activity.reconcile([agent], [], NOW + 1000);
    const cart = [...activity.items.values()].find(item => item.type === 'token');
    assert.ok(cart);
    assert.equal(cart.building, 'mine');
    assert.equal(cart.delta, 12000);
    assert.equal(cart.cargo.input, 8000);
    assert.equal(cart.cargo.cacheRead, 4000);
    const assay = activity.getMineAssay(NOW + 1000);
    assert.equal(assay.tokens.input, 8000);
    assert.equal(assay.tokens.cacheRead, 4000);
});

function plantedSprite(t) {
    t.mock.method(Date, 'now', () => NOW);
    const intent = { id: 'tool-edit', source: 'tool', building: 'forge', reason: 'edit-file', priority: 80, expiresAt: NOW + 30000, interruptible: true };
    let slot = { tileX: 25, tileY: 30, slotId: 'forge-0' };
    const sprite = new AgentSprite(worker({ currentTool: 'Edit' }), {
        getIntentForAgent: () => intent,
        allocateVisitTile: () => slot,
    });
    Object.assign(sprite, tileToWorld(slot));
    sprite.moving = false;
    sprite.behavior.arrive();
    return { sprite, intent, setSlot: next => { slot = next; } };
}

test('same-slot re-pick within 0.6 tile holds arrival and makes no path assignment', t => {
    const { sprite } = plantedSprite(t);
    Object.assign(sprite, tileToWorld(25.4, 30.2));
    const arrivedAt = sprite.behavior.arrivedAt;
    const routes = sprite.behavior.reroutes;
    const path = t.mock.method(sprite, '_assignTarget');
    sprite.behavior.finishVisit();
    sprite._pickTarget();
    assert.equal(path.mock.callCount(), 0);
    assert.equal(sprite.moving, false);
    assert.equal(sprite.behavior.arrivedAt, arrivedAt);
    assert.equal(sprite.behavior.reroutes, routes);
    assert.ok(sprite.waitTimer >= 240);
});

test('a different allocated slot or a distant body still receives a route', t => {
    const { sprite, setSlot } = plantedSprite(t);
    setSlot({ tileX: 25.2, tileY: 30, slotId: 'forge-1' });
    const path = t.mock.method(sprite, '_assignTarget');
    sprite._pickTarget();
    assert.equal(path.mock.callCount(), 1, 'allocator overwriting last slot must not falsely trigger a hold');
    sprite.moving = false;
    Object.assign(sprite, tileToWorld(23, 30));
    sprite._pickTarget();
    assert.equal(path.mock.callCount(), 2, 'same slot beyond 0.6 tile must route');
});

test('arrival hysteresis blocks equal/lower intent priority for five seconds, never alerts/chat', t => {
    const { sprite } = plantedSprite(t);
    sprite._intentStableUntil = NOW - 1;
    sprite.behavior.arrivedAt = NOW - 4999;
    const next = { id: 'next-tool', priority: 80 };
    assert.equal(sprite._shouldRetargetForIntent(next, 'archive', next.id), false);
    assert.equal(sprite._shouldRetargetForIntent({ ...next, priority: 55 }, 'mine', next.id), false);
    assert.equal(sprite._shouldRetargetForIntent({ ...next, priority: 90 }, 'watchtower', next.id), true);
    assert.equal(sprite._shouldRetargetForIntent({ ...next, priority: 100 }, 'command', next.id), true);
    sprite._pickTarget();
    sprite.behavior.arrivedAt = NOW - 5000;
    sprite._intentStableUntil = NOW - 1;
    assert.equal(sprite._shouldRetargetForIntent(next, 'archive', next.id), true);
});

test('working dwell is five-second base in virtual ticks and scales with observed pending-tool age', t => {
    const { sprite } = plantedSprite(t);
    sprite._noise = () => 0.5;
    const base = sprite._waitDurationForState();
    assert.ok(base >= 240 && base <= 360, `base dwell: ${base}`);
    sprite.agent.turnState = 'tool_pending';
    sprite.agent.pendingSince = NOW - 12000;
    const longer = sprite._waitDurationForState();
    assert.ok(longer > base && longer <= 480);
});

// AG-8: git enrichment hands every session in a repository the repository's
// scanned commits and the sibling events it merged; only the event's own
// session may walk to the Harbor for it.
test('a commit moves only the session that made it', t => {
    const manager = new VisitIntentManager({ now: () => NOW });
    t.after(() => manager.dispose());
    const commit = (id, sessionId, extra = {}) => ({
        id, type: 'commit', sessionId, ts: NOW - 2000, sha: `${id}0000000`, label: id, success: true, ...extra,
    });
    const ownCommit = commit('a-own', 'session-a');
    const scanned = commit('repo-scan', 'git-repo-abc', { attribution: 'scanned', source: 'git-upstream-status' });
    const a = worker({ id: 'session-a', currentTool: 'Edit', currentToolInput: { file_path: 'src/a.js' }, gitEvents: [ownCommit, scanned] });
    const b = worker({ id: 'session-b', currentTool: 'Read', currentToolInput: { file_path: 'src/b.js' }, gitEvents: [scanned, { ...ownCommit }] });
    const c = worker({ id: 'session-c', currentTool: 'Read', currentToolInput: { file_path: 'src/c.js' }, gitEvents: [commit('c-legacy', null)] });
    manager.reconcile([a, b, c], NOW);
    const gitIntents = agentId => manager.snapshot(NOW).intents
        .filter(intent => intent.agentId === agentId && intent.source === 'git');
    assert.deepEqual(gitIntents('session-a').map(intent => intent.building), ['harbor']);
    assert.deepEqual(gitIntents('session-b'), [], 'a sibling keeps working where its tools are');
    // An event with no session id still belongs to the session carrying it.
    assert.deepEqual(gitIntents('session-c').map(intent => intent.building), ['harbor']);
    assert.notEqual(manager.getIntentForAgent('session-b', NOW).building, 'harbor');
});

// AG-9 / SM-9: no flavour sentries. A body at the Lighthouse or the Mine has
// a reason of its own.
test('busy or pressured fleets send no unrelated sentries to the Lighthouse or the Mine', t => {
    const manager = new VisitIntentManager({ now: () => NOW });
    t.after(() => manager.dispose());
    const busy = Array.from({ length: 5 }, (_, index) => worker({
        id: `busy-${index}`,
        currentTool: 'Edit',
        currentToolInput: { file_path: `src/${index}.js` },
        tokens: index === 0 ? { input: 1000, contextWindow: 90000, contextWindowMax: 100000 } : { input: 1000 },
    }));
    const idle = ['idle-a', 'idle-b', 'waiting-c'].map((id, index) => ({
        id, status: index < 2 ? AgentStatus.IDLE : AgentStatus.WAITING, provider: 'claude', tokens: { input: 100 },
    }));
    manager.reconcile([...busy, ...idle], NOW);
    const intents = manager.snapshot(NOW).intents;
    for (const agent of idle) {
        assert.ok(!intents.some(intent => intent.agentId === agent.id && ['watchtower', 'mine'].includes(intent.building)),
            `${agent.id} has no evidence of its own`);
    }
    assert.ok(!intents.some(intent => ['high-activity-watch', 'resource-check'].includes(intent.reason)));
    // The pressured session's own Mine intent is real evidence and stays.
    assert.ok(intents.some(intent => intent.agentId === 'busy-0' && intent.reason === 'context-pressure'));
});

// v0.61.2 — a session's own wait or CI watch is its evidence for the
// Lighthouse, and its visit reads as watching, whatever the command polls.
test('a session that waits or watches CI keeps watch at the Lighthouse', t => {
    const manager = new VisitIntentManager({ now: () => NOW });
    t.after(() => manager.dispose());
    const watchers = [
        worker({ id: 'ci-watch', currentTool: 'Bash', currentToolInput: 'gh run watch 41727392797 --exit-status' }),
        worker({ id: 'log-wait', currentTool: 'Bash', currentToolInput: 'until grep -q "^exit" /tmp/run.log; do sleep 5; done' }),
        worker({ id: 'codex-sleep', provider: 'codex', currentTool: 'sleep', currentToolInput: '{"duration_ms":20000}' }),
    ];
    manager.reconcile(watchers, NOW);
    for (const agent of watchers) {
        const intent = manager.getIntentForAgent(agent.id, NOW);
        assert.equal(intent?.building, 'watchtower', `${agent.id} keeps watch`);
        assert.equal(intent?.phase, 'watching', `${agent.id} reads as watching`);
    }
});

// AG-3: an unrecognized shell command is no evidence of a place.
test('unrecognized shell commands work in the home district, not at Command', t => {
    const agent = worker({ id: 'shell-worker', sessionId: 'shell-worker', currentTool: 'Bash', currentToolInput: 'echo ready' });
    const home = homeDistrictFor(agent, { now: NOW });
    assert.equal(resolveUpdateRouteBuilding({ agent, status: agent.status }), home);
    // What the body already knows still beats the home district.
    assert.equal(resolveUpdateRouteBuilding({ agent, status: agent.status, targetBuilding: 'archive' }), 'archive');

    const manager = new VisitIntentManager({ now: () => NOW });
    t.after(() => manager.dispose());
    manager.reconcile([agent], NOW);
    const intent = manager.getIntentForAgent(agent.id, NOW);
    assert.equal(intent.source, 'tool');
    assert.equal(intent.building, home);
    assert.equal(intent.reason, 'run-shell', 'the call keeps its own label and verb');

    // Recognized commands and real orchestration keep their buildings.
    agent.currentToolInput = 'npm test';
    manager.reconcile([agent], NOW + 1000);
    assert.equal(manager.getIntentForAgent(agent.id, NOW + 1000).building, 'taskboard');
    assert.equal(resolveUpdateRouteBuilding({ agent, status: agent.status }), 'taskboard');
    agent.currentTool = 'SendMessage';
    agent.currentToolInput = 'lane-04';
    assert.equal(resolveUpdateRouteBuilding({ agent, status: agent.status }), 'command');
});

// AG-3: the domain getters agree with the routing branch. With no active tool
// intent, a real Agent's target and last-known building name no place for an
// unrecognized shell command, so the body works in its home district.
test('Agent target buildings name no place for an unrecognized shell command', () => {
    const agent = new Agent({
        id: 'shell-entity', status: AgentStatus.WORKING, provider: 'claude',
        currentTool: 'Bash', currentToolInput: 'echo ready',
        lastTool: 'Bash', lastToolInput: 'echo ready',
    });
    assert.equal(agent.targetBuildingType, null);
    assert.equal(agent.lastKnownBuildingType, null);
    const routed = resolveUpdateRouteBuilding({
        agent, status: agent.status,
        targetBuilding: agent.targetBuildingType,
        lastKnownBuilding: agent.lastKnownBuildingType,
    });
    assert.equal(routed, homeDistrictFor(agent, { now: NOW }));
    assert.notEqual(routed, 'command');

    // Earlier recognized evidence still beats the home district.
    agent.lastTool = 'Read';
    agent.lastToolInput = 'docs/README.md';
    assert.equal(agent.lastKnownBuildingType, 'archive');
    // Recognized shell and real orchestration keep their buildings.
    agent.currentToolInput = 'npm test';
    assert.equal(agent.targetBuildingType, 'taskboard');
    agent.currentTool = 'SendMessage';
    agent.currentToolInput = 'lane-04';
    assert.equal(agent.targetBuildingType, 'command');
});

test('the Mine counts a crew-inclusive lead once, retaining helper tokens and separate delegates', t => {
    const activity = new LandmarkActivity();
    t.after(() => activity.dispose());
    const agents = [
        { id: 'lead' }, { id: 'child', parentSessionId: 'lead' },
        { id: 'nested', parentSessionId: 'child' },
        { id: 'delegate', parentSessionId: 'lead', subagentKind: 'delegate' },
    ].map(row => worker({
        ...row, signalObservedAt: NOW, cost: { usd: 1, source: 'provider', includesSubagents: row.id === 'lead' },
        tokens: { input: 1, cacheRead: 1, availability: 'observed' },
    }));
    activity.reconcile(agents, [], NOW);
    for (const agent of agents) {
        agent.cost.usd += agent.id === 'lead' ? 3 : 1;
        agent.tokens.input++;
    }
    activity.reconcile(agents, [], NOW + 1000);
    const assay = activity.getMineAssay(NOW + 1000);
    assert.equal(assay.cost.usd, 4);
    assert.equal(assay.tokens.input, 4);
    assert.equal(assay.cost.covered, 2);
    agents[0].cost.usd = null;
    activity.reconcile(agents, [], NOW + 2000);
    assert.equal(activity.getMineAssay(NOW + 2000).cost.usd, 3);
});

test('the Mine keeps helper spend up to the first inclusive lead baseline, even within one second', t => {
    const activity = new LandmarkActivity();
    t.after(() => activity.dispose());
    const helper = worker({ id: 'kid', parentSessionId: 'lead', signalObservedAt: NOW, cost: { usd: 1, source: 'estimate' } });
    const lead = worker({ id: 'lead', signalObservedAt: NOW, cost: { usd: 40, source: 'provider', includesSubagents: true } });
    activity.reconcile([helper], [], NOW);
    helper.cost.usd += 2;
    activity.reconcile([helper], [], NOW + 100);
    helper.cost.usd += 1;
    activity.reconcile([helper, lead], [], NOW + 200);
    assert.equal(activity.getMineAssay(NOW + 200).cost.usd, 3);
    helper.cost.usd += 4;
    lead.cost.usd += 5;
    activity.reconcile([lead, helper], [], NOW + 300);
    assert.equal(activity.getMineAssay(NOW + 300).cost.usd, 8);
    assert.equal(activity.getMineAssay(NOW + 60_200).cost.usd, 5);
});

test('the Mine keeps helper deltas in gaps between usable inclusive observations', t => {
    const activity = new LandmarkActivity();
    t.after(() => activity.dispose());
    const helper = worker({ id: 'kid', parentSessionId: 'lead', signalObservedAt: NOW, cost: { usd: 1, source: 'estimate' } });
    const lead = worker({ id: 'lead', signalObservedAt: NOW, cost: { usd: 10, source: 'provider', includesSubagents: true } });
    const observe = (seconds, usd) => {
        lead.cost.usd = usd;
        helper.cost.usd++;
        activity.reconcile([lead, helper], [], NOW + seconds * 1000);
        return activity.getMineAssay(NOW + seconds * 1000).cost.usd;
    };
    assert.equal(observe(0, 10), 0);
    assert.equal(observe(1, 13), 3);
    assert.equal(observe(2, null), 2);
    assert.equal(observe(3, 20), 5);
    assert.equal(observe(4, 22), 7);
});

test('child-first snapshots use the current parent tool and drop departed evidence', t => {
    const manager = new VisitIntentManager({ now: () => NOW });
    t.after(() => manager.dispose());
    const parent = worker({ currentTool: 'Edit', currentToolInput: { file_path: 'main.js' } });
    const child = worker({ id: 'assistant', parentSessionId: parent.id, isAdvisor: true });
    manager.reconcile([child, parent], NOW);
    assert.equal(manager.getIntentForAgent(child.id, NOW).building, 'forge');
    parent.currentTool = 'Read';
    manager.reconcile([child, parent], NOW + 1);
    assert.equal(manager.getIntentForAgent(parent.id, NOW + 1).building, 'archive');
    assert.equal(manager.getIntentForAgent(child.id, NOW + 1).building, 'archive');
    assert.equal([...manager.intentsByAgent.get(parent.id).values()].filter(i => i.source === 'tool').length, 1);
    parent.isDeparted = true;
    manager.reconcile([parent], NOW + 2);
    assert.equal(manager.getIntentForAgent(parent.id, NOW + 2), null);
    assert.equal(manager.tokenSnapshots.has(parent.id), false);
    assert.equal(manager.lastToolBuildingByAgent.has(parent.id), false);
});
