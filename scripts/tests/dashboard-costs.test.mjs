import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';

import { AgentManager, DEPARTED_AGENT_GRACE_MS } from '../../claudeville/src/application/AgentManager.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { TokenUsage } from '../../claudeville/src/domain/value-objects/TokenUsage.js';
import { DashboardRenderer } from '../../claudeville/src/presentation/dashboard-mode/DashboardRenderer.js';
import { ActivityPanel } from '../../claudeville/src/presentation/shared/ActivityPanel.js';
import { buildQuotaLedgerModel } from '../../claudeville/src/presentation/shared/QuotaLedgerCard.js';
import { sidebarListRowKey } from '../../claudeville/src/presentation/shared/Sidebar.js';
import { deriveChildProgress } from '../../claudeville/src/presentation/shared/ToolHistoryView.js';

const server = createRequire(import.meta.url)('../../claudeville/adapters/sessionPresentation.js');
const HOUR = 3_600_000;
const START = 1_800_000_000_000;

const footerOf = (agent, agents = [], detail = null) => DashboardRenderer.prototype._usageFooterFor.call(
    { world: { agents: new Map(agents.map(one => [one.id, one])) } }, agent, detail,
);
const priced = (id, usd, extra = {}) => ({ id, provider: 'claude', cost: { usd, source: 'estimate', availability: 'observed' }, ...extra });

test('one-hour cache writes cost the same in the browser as on the server', () => {
    const usage = { availability: 'observed', input: 1_000, output: 2_000, cacheRead: 50_000, cacheCreate: 110_000, cacheCreate1h: 109_000 };
    for (const provider of ['claude', 'codex']) {
        const model = provider === 'claude' ? 'claude-opus-5-5' : 'gpt-5';
        const { usd } = server.estimateCost(usage, model, provider);
        assert.equal(TokenUsage.estimateCost(usage, model, provider).usd, usd);
        assert.equal(TokenUsage.estimateCost(TokenUsage.normalize({ ...usage, totalInput: 1_000 }), model, provider).usd, usd);
    }
});

test('the row and the Activity Panel show the server cost, and estimate only without one', () => {
    const usage = { availability: 'observed', input: 1_000, output: 2_000 };
    const agent = { ...priced('lead', 1.55), model: 'claude-opus-5-5', tokens: usage };
    const panel = Object.assign(Object.create(ActivityPanel.prototype), { currentAgent: agent });
    assert.equal(footerOf(agent).sortValues.cost, 1.55);
    assert.equal(footerOf(agent, [], { ...usage, output: 9_000 }).costShort, '≈$1.55', 'newer detail tokens do not re-price it');
    assert.equal(panel._costForUsage(usage).usd, 1.55);

    agent.cost = null;
    const { usd } = TokenUsage.estimateCost(usage, agent.model, 'claude');
    assert.equal(footerOf(agent).sortValues.cost, usd);
    assert.equal(panel._costForUsage(usage).usd, usd);
});

test('a lead shows and sorts by its own cost plus its listed crew, once', () => {
    const lead = priced('lead', 1);
    const crew = [
        priced('kid', 2, { parentSessionId: 'lead' }),
        priced('grandkid', 4, { parentSessionId: 'kid', rootSessionId: 'lead' }),
        priced('deep', 8, { parentSessionId: 'grandkid' }),
        priced('other', 100),
        priced('unknown', null, { parentSessionId: 'lead' }),
    ];
    const footer = footerOf(lead, [lead, ...crew]);
    assert.equal(footer.costShort, '≈$15.00');
    assert.equal(footer.crewShort, 'with crew');
    assert.equal(footer.ownCostShort, '≈$1.00');
    assert.equal(footer.sortValues.cost, 15);
    assert.match(footer.costTitle, /≈\$1\.00 for this session \+ ≈\$14\.00 for 3 listed helpers \(1 more without a cost\)/);

    const alone = footerOf(lead, [lead, crew[3]]);
    assert.equal(alone.costShort, '≈$1.00');
    assert.equal(alone.crewShort, '');

    // A provider total that already covers its subagents is never added to.
    lead.cost = { usd: 20, source: 'provider', availability: 'observed', includesSubagents: true };
    assert.equal(footerOf(lead, [lead, ...crew]).costShort, '$20.00');
    // Nor is what lies under a helper whose own total covers it.
    lead.cost = priced('lead', 1).cost;
    crew[0].cost.includesSubagents = true;
    assert.equal(footerOf(lead, [lead, crew[0], priced('under-kid', 50, { parentSessionId: 'kid' })]).sortValues.cost, 3);
});

test('the server figure for a crew stays when its helpers leave, and nothing is added twice', () => {
    const lead = priced('lead', 1, { crewCost: { usd: 120, agents: 125, availability: 'observed' } });
    const kid = priced('kid', 2, { parentSessionId: 'lead' });
    const nested = priced('nested', 4, { parentSessionId: 'kid', rootSessionId: 'lead' });
    for (const listed of [[kid, nested], [kid], []]) {
        const footer = footerOf(lead, [lead, ...listed]);
        assert.deepEqual([footer.costShort, footer.crewShort, footer.sortValues.cost], ['≈$121.00', 'with crew', 121]);
        assert.match(footer.costTitle, /≈\$1\.00 for this session \+ ≈\$120\.00 for 125 helpers; subagents that have left are counted · /);
    }

    // Jobs and delegates run outside the lead's session, each with a crew of its own.
    const job = { ...priced('job', 8, { parentSessionId: 'lead', subagentKind: 'mcp' }), provider: 'codex' };
    const delegate = priced('delegate', 16, { parentSessionId: 'lead', subagentKind: 'delegate', crewCost: { usd: 32, agents: 5, availability: 'observed' } });
    const delegateKid = priced('delegate-kid', 64, { parentSessionId: 'delegate' });
    assert.equal(footerOf(lead, [lead, kid, job, delegate, delegateKid]).sortValues.cost, 121 + 8 + 16 + 32);
    delegate.cost.includesSubagents = true;
    assert.equal(footerOf(lead, [lead, kid, job, delegate, delegateKid]).sortValues.cost, 121 + 8 + 16);

    // The lead's own total already covers its crew.
    const covered = { ...lead, cost: { usd: 130, source: 'mixed', availability: 'observed', includesSubagents: true } };
    assert.deepEqual([footerOf(covered, [covered, kid]).sortValues.cost, footerOf(covered, [covered, kid]).crewShort], [130, '']);

    // It holds no job, no delegate and nothing they started.
    assert.equal(footerOf(covered, [covered, kid, nested, job]).costShort, '≈$138.00');
    assert.equal(footerOf(covered, [covered, kid, job, delegate, delegateKid]).sortValues.cost, 130 + 8 + 16);
    const delegateJob = { ...job, id: 'delegate-job', parentSessionId: 'delegate' };
    assert.equal(footerOf(covered, [covered, kid, delegate, delegateKid, delegateJob]).sortValues.cost, 130 + 16 + 8);
    assert.match(footerOf(covered, [covered, kid, job]).costTitle, /^≈\$130\.00 for this session \+ ≈\$8\.00 for 1 helper; subagents that have left are counted · .* includes subagents/);

    lead.crewCost.availability = 'partial';
    const unread = footerOf(lead, [lead]);
    assert.equal(unread.crewShort, 'some crew');
    assert.match(unread.costTitle, /some are not read yet/);
});

test('a partial lead total that holds part of its crew is not added to that part', () => {
    const tokens = { availability: 'observed', output: 1_000_000 };
    const own = TokenUsage.estimateCost(tokens, 'claude-opus-5-6', 'claude').usd;
    const lead = {
        ...priced('lead', own + 10), model: 'claude-opus-5-6', tokens, crewCost: { usd: 40, agents: 4, availability: 'observed' },
    };
    lead.cost = { usd: own + 10, source: 'mixed', availability: 'partial' };
    const footer = footerOf(lead, [lead]);
    assert.equal(footer.sortValues.cost, own + 40);
    assert.ok(footer.costTitle.startsWith(`≈$${own.toFixed(2)} for this session + ≈$40.00`), footer.costTitle);
    // Never below what Claude Code itself reported.
    lead.cost.usd = own + 41;
    assert.equal(footerOf(lead, [lead]).sortValues.cost, own + 41);
});

function village(t) {
    let now = START;
    t.mock.method(Date, 'now', () => now);
    const world = new World();
    const manager = new AgentManager(world, null, { clock: () => now });
    t.after(() => manager.stop());
    const session = (sessionId, turnState = 'working', extra = {}) => ({
        sessionId, agentId: sessionId, name: sessionId, provider: 'codex', project: '/fixture/project',
        model: 'gpt-5', turnState, lastActivity: now, tokenUsage: { input: 1 }, ...extra,
    });
    return {
        world,
        session,
        show(sessions, after = 1_000) {
            now += after;
            manager.handleWebSocketMessage({ sessions: sessions.map(one => ({ ...one, lastActivity: now })) });
        },
    };
}

const progressOf = (world, id) => deriveChildProgress(
    world.agents.get(id), [...world.agents.values()].filter(one => one.parentSessionId === id),
);

test('helpers that have left stay in the count, done only if they finished in view', t => {
    const { world, session, show } = village(t);
    const kid = (id, turnState) => session(id, turnState, { parentSessionId: 'lead' });
    show([session('lead'), kid('a'), kid('b')]);
    show([session('lead'), kid('a', 'awaiting_input'), kid('b')]);
    show([session('lead'), kid('c')]);
    show([session('lead'), kid('c')], DEPARTED_AGENT_GRACE_MS + 1_000);
    show([session('lead'), kid('c'), kid('d')]);
    assert.equal(world.agents.has('a'), false);
    const { done, total, unknown, source } = progressOf(world, 'lead');
    assert.deepEqual({ done, total, unknown, source }, { done: 1, total: 4, unknown: 1, source: 'inferred' });
});

test('crewProgress and workflowPhase reach the lead, win over the inferred count, and a bad one is dropped', t => {
    const { world, session, show } = village(t);
    const counted = { started: 71, done: 57, failed: 2, phase: ' Review ', source: 'workflow' };
    const kid = session('kid', 'working', { parentSessionId: 'lead', workflowPhase: 'Review' });
    show([session('lead'), kid]);
    const before = sidebarListRowKey(world.agents.get('lead'));
    show([session('lead', 'working', { crewProgress: counted }), kid]);
    const lead = world.agents.get('lead');
    assert.deepEqual(lead.crewProgress, { ...counted, phase: 'Review' });
    assert.equal(world.agents.get('kid').workflowPhase, 'Review');
    assert.notEqual(sidebarListRowKey(lead), before, 'the sidebar repaints its crew line');
    const { done, total, failed, phase } = progressOf(world, 'lead');
    assert.deepEqual({ done, total, failed, phase }, { done: 57, total: 71, failed: 2, phase: 'Review' });
    show([session('lead', 'working', { crewProgress: { ...counted, done: 58 } }), kid]);
    assert.equal(lead.crewProgress.done, 58);

    for (const bad of [{ done: 80 }, { started: -1 }, { failed: 1.5 }, { source: 'guess' }]) {
        show([session('lead', 'working', { crewProgress: { ...counted, ...bad } }), kid]);
        assert.equal(lead.crewProgress, null);
        assert.equal(progressOf(world, 'lead').total, 1);
    }
});

test('crewCost reaches the lead, follows its growth, and a bad one is dropped', t => {
    const { world, session, show } = village(t);
    const crewCost = { usd: 12.5, agents: 3, availability: 'partial' };
    show([session('lead')]);
    const lead = world.agents.get('lead');
    assert.equal(lead.crewCost, null, 'an older server sends none');
    show([session('lead', 'working', { crewCost })]);
    assert.deepEqual(lead.crewCost, crewCost);
    show([session('lead', 'working', { crewCost: { ...crewCost, usd: 13, availability: 'observed' } })]);
    assert.deepEqual(lead.crewCost, { usd: 13, agents: 3, availability: 'observed' });
    for (const bad of [{ usd: -1 }, { usd: null }, { agents: 0 }, { agents: 1.5 }]) {
        show([session('lead', 'working', { crewCost: { ...crewCost, ...bad } })]);
        assert.equal(lead.crewCost, null);
    }
});

test('the quota card says when average pace runs dry before the reset, and is silent otherwise', () => {
    const pace = (usage, provider) => buildQuotaLedgerModel(usage, { now: START }).rows
        .find(row => row.provider === provider).subRows
        .filter(row => row.label === 'Pace').map(row => row.text).join('|');
    const claude = (sevenDay, elapsedHours) => pace({ quota: { sevenDay, sevenDayResetsAt: START + (168 - elapsedHours) * HOUR } }, 'claude');
    assert.equal(claude(0.82, 39.5), 'dry in ~9 h, 5 d before reset');
    assert.equal(claude(0.2, 39.5), '', 'a safe pace');
    assert.equal(claude(0.5, 6), '', 'the first day of a week');
    assert.equal(claude(1, 39.5), '', 'already dry');
    const codex = { usedPercent: 73, windowMinutes: 10_080, resetsAt: START + 62 * HOUR, limitReached: false };
    assert.equal(pace({ codex }, 'codex'), 'dry in ~39 h, 23 h before reset');
    assert.equal(pace({ codex: { ...codex, resetsAt: null } }, 'codex'), '');
});

test('a hidden Village Strip element beats the display rules that follow it', async () => {
    const css = await readFile(new URL('../../claudeville/css/strip.css', import.meta.url), 'utf8');
    assert.match(css, /#stripRail \[hidden\] \{\s*display: none !important;/);
});
