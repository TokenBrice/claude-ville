import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { AgentStatus } from '../../claudeville/src/domain/value-objects/AgentStatus.js';
import { bucketForStatus } from '../../claudeville/src/domain/services/SignalLedger.js';
import {
    DEPARTED_WORD,
    STATUS_WORDS,
    bucketWord,
    detailFreshnessLabel,
    isAgedQuietRow,
    messageHistorySignature,
    silentSignal,
    statusPresentation,
    statusWord,
    toolHistorySignature,
} from '../../claudeville/src/presentation/shared/AgentPresentation.js';
import { formatStatusElapsed, formatTokens } from '../../claudeville/src/presentation/shared/Formatters.js';
import { TokenUsage } from '../../claudeville/src/domain/value-objects/TokenUsage.js';
import { childRowVisible, codexQuotaFacts, leadIdFor, quotaCardsSignature, rowTokenCells } from '../../claudeville/src/presentation/dashboard-mode/DashboardRenderer.js';
import { sessionDetailsService } from '../../claudeville/src/presentation/shared/SessionDetailsService.js';
import { offFrameTallyText } from '../../claudeville/src/presentation/character-mode/AttentionPlates.js';

const SESSION_STATUSES = [
    AgentStatus.WORKING,
    AgentStatus.WAITING,
    AgentStatus.IDLE,
    AgentStatus.COMPLETED,
    AgentStatus.WAITING_ON_USER,
    AgentStatus.ERRORED,
    AgentStatus.RATE_LIMITED,
];

test('UI-1: each status has one word, and every surface helper reads it', () => {
    const now = 1_000_000;
    for (const status of SESSION_STATUSES) {
        const word = STATUS_WORDS[status];
        assert.ok(word, `${status} has a word`);
        assert.equal(statusWord(status), word);
        assert.equal(statusWord(status, 'upper'), word.toUpperCase());
        assert.equal(statusWord(status, 'lower'), word.toLowerCase());
        assert.equal(statusPresentation(status).label, word, 'panel and row label');
        assert.equal(bucketWord(bucketForStatus(status)), word, 'chips and section counts');
        assert.equal(formatStatusElapsed({ status, statusSince: now - 5_000 }, now).split(' for ')[0], word, 'sidebar age prefix');
    }
});

test('UI-1 (Q4): completed folds into idle, and rate-limited reads LIMIT everywhere', () => {
    assert.equal(statusWord(AgentStatus.COMPLETED), statusWord(AgentStatus.IDLE));
    assert.equal(bucketWord('quiet', 'upper'), 'IDLE');
    assert.equal(statusWord(AgentStatus.RATE_LIMITED, 'upper'), 'LIMIT');
    assert.equal(bucketWord('quota'), 'Limit');
    assert.equal(offFrameTallyText([{ status: AgentStatus.COMPLETED }, { status: AgentStatus.IDLE }]), '2 idle');
    // Attention words keep the actionable states apart.
    const actionable = [AgentStatus.WAITING_ON_USER, AgentStatus.ERRORED, AgentStatus.RATE_LIMITED, AgentStatus.WAITING]
        .map(status => statusWord(status));
    assert.equal(new Set(actionable).size, actionable.length);
});

test('UI-1: no surface keeps a private QUOTA, done or Completed status word', async () => {
    const files = {
        'dashboard-mode/DashboardRenderer.js': /'(QUOTA|Quota|Completed)'/,
        'shared/Sidebar.js': /'(QUOTA|Quota|Completed|done)'/,
        'character-mode/AttentionPlates.js': /'(QUOTA|Quota|Completed|done)'/,
        'shared/Formatters.js': /'(QUOTA|Quota|Completed|done)'/,
    };
    for (const [file, pattern] of Object.entries(files)) {
        const source = await readFile(new URL(`../../claudeville/src/presentation/${file}`, import.meta.url), 'utf8');
        assert.ok(!pattern.test(source), `${file} keeps a private status word: ${source.match(pattern)?.[0]}`);
    }
});

test('UI-4: row TOKENS leads with new tokens and puts cache reads second', () => {
    // A live Claude row: 965K new tokens under 64M of cache reads.
    const usage = { input: 15_000, output: 150_000, cacheCreate: 800_000, cacheRead: 64_000_000 };
    const cells = rowTokenCells(usage);
    assert.equal(TokenUsage.newTokens(usage), 965_000, 'input + output + cache writes, the top bar measure');
    assert.equal(cells.newShort, formatTokens(965_000));
    assert.equal(cells.cacheShort, `+${formatTokens(64_000_000)}`);
    assert.match(cells.title, /new tokens \(input, output, cache writes\) · .* cache reads/);
    assert.equal(rowTokenCells({ input: 10, output: 5 }).cacheShort, '', 'no cache line without cache reads');
    assert.deepEqual(rowTokenCells(null), { newShort: '—', cacheShort: '', title: 'Usage unavailable' });
});

test('UI-5: a silent working agent climbs the hourglass rungs and never age-dims', () => {
    const now = 10_000_000;
    const at = (ms, extra = {}) => ({ status: AgentStatus.WORKING, lastSessionActivity: now - ms, activityAgeMs: ms, ...extra });
    assert.equal(silentSignal(at(119_000), now), null, 'under 2 min is not silent');
    assert.deepEqual([2, 5, 15].map(min => silentSignal(at(min * 60_000), now).tier), [1, 2, 3]);
    assert.equal(silentSignal(at(18 * 60_000), now).text, 'silent 18m');
    // A tool-pending agent resolves WORKING, so it reads the same way.
    assert.equal(silentSignal(at(6 * 60_000, { turnState: 'tool_pending' }), now).tier, 2);
    for (const status of [AgentStatus.IDLE, AgentStatus.COMPLETED, AgentStatus.WAITING_ON_USER, AgentStatus.ERRORED]) {
        assert.equal(silentSignal(at(30 * 60_000, { status }), now), null, `${status} is never "silent"`);
    }
    assert.equal(silentSignal(at(30 * 60_000, { departedAt: now, isDeparted: true }), now), null);
    // Only quiet rows dim with age.
    assert.equal(isAgedQuietRow(at(30 * 60_000)), false, 'working never age-dims');
    assert.equal(isAgedQuietRow(at(30 * 60_000, { status: AgentStatus.RATE_LIMITED })), false);
    assert.equal(isAgedQuietRow(at(30 * 60_000, { status: AgentStatus.COMPLETED })), true);
    assert.equal(isAgedQuietRow(at(14 * 60_000, { status: AgentStatus.IDLE })), false);
});

test('UI-8: the detail refetches as soon as the snapshot moves past its entry', async () => {
    const calls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        calls.push(String(url));
        const n = calls.length;
        return { ok: true, json: async () => ({ toolHistory: [{ n }] }) };
    };
    const agent = { id: 'ui8-agent', provider: 'claude', projectPath: '/ui8', lastSessionActivity: 1_000, status: 'working', tokens: { input: 1, output: 1 } };
    try {
        await sessionDetailsService.fetchSessionDetail(agent);
        await sessionDetailsService.fetchSessionDetail(agent);
        assert.equal(calls.length, 1, 'an unchanged snapshot inside the TTL is a cache hit');
        agent.lastSessionActivity = 2_000;
        const moved = await sessionDetailsService.fetchSessionDetail(agent);
        assert.equal(calls.length, 2, 'a moved snapshot fetches at once, not after the 5 s TTL');
        assert.deepEqual(moved.toolHistory, [{ n: 2 }], 'and the caller gets the fresh detail on this poll');
        agent.tokens = { input: 5, output: 1 };
        const batch = await sessionDetailsService.fetchSessionDetailsBatch([agent]);
        assert.equal(calls.length, 3, 'the Dashboard batch follows the same stamp');
        assert.ok(batch.has(agent.id));
    } finally {
        globalThis.fetch = realFetch;
        sessionDetailsService.deleteForAgent(agent);
    }
});

test('recently read and refreshed session details survive cache eviction', async (t) => {
    const service = sessionDetailsService;
    service.clear();
    const previousLimit = service._maxCacheEntries;
    service._maxCacheEntries = 2;
    t.after(() => {
        service._maxCacheEntries = previousLimit;
        service.clear();
    });
    const fetch = t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({}) }));
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(id => ({ id, lastSessionActivity: 1_000 }));
    await service.fetchSessionDetail(a);
    await service.fetchSessionDetail(b);
    await service.fetchSessionDetail(a);
    await service.fetchSessionDetail(c);
    assert.equal(fetch.mock.callCount(), 3);
    assert.equal(service.detailCacheState(a).isFresh, true);
    assert.equal(service.detailCacheState(b).hasEntry, false);

    a.lastSessionActivity++;
    await service.fetchSessionDetail(a);
    await service.fetchSessionDetail(d);
    assert.equal(fetch.mock.callCount(), 5);
    assert.equal(service.detailCacheState(a).isFresh, true);
    assert.equal(service.detailCacheState(c).hasEntry, false);
});

test('UI-16 (Q5): a subagent row folds under its lead unless selected, filtered, needing you or unfolded', () => {
    const liveIds = new Set(['lead', 'mid']);
    const child = { id: 'kid', parentSessionId: 'lead', status: AgentStatus.WORKING };
    assert.equal(leadIdFor(child), 'lead');
    assert.equal(childRowVisible(child, { liveIds }), false, 'folded by default');
    assert.equal(childRowVisible(child, { liveIds, selectedId: 'kid' }), true, 'selected');
    assert.equal(childRowVisible(child, { liveIds, filtered: true }), true, 'matched by a search or filter');
    assert.equal(childRowVisible({ ...child, status: AgentStatus.WAITING_ON_USER }, { liveIds }), true, 'needs you');
    assert.equal(childRowVisible(child, { liveIds, expandedLeads: new Set(['lead']) }), true, 'the lead toggle unfolds it');
    assert.equal(childRowVisible({ id: 'lead', status: AgentStatus.WORKING }, { liveIds }), true, 'a lead always has its row');
    assert.equal(childRowVisible({ ...child, parentSessionId: 'gone' }, { liveIds }), true, 'an orphan keeps its row');
    // A nested subagent folds under its root when the adapter names one.
    const nested = { id: 'grandkid', parentSessionId: 'mid', rootSessionId: 'lead', status: AgentStatus.WORKING };
    assert.equal(leadIdFor(nested), 'lead');
    assert.equal(childRowVisible(nested, { liveIds, expandedLeads: new Set(['lead']) }), true);
    assert.equal(leadIdFor({ id: 'lead', rootSessionId: 'lead' }), '', 'a root naming itself is a lead');
});

test('Codex quota card: weekly %, reset, credits and LIMIT, hidden when the field is absent', () => {
    const now = 5_000_000;
    assert.equal(codexQuotaFacts(undefined, now), null, 'an older server: no card');
    assert.equal(codexQuotaFacts(null, now), null, 'no rollout with rate limits: no card');
    const facts = codexQuotaFacts({
        usedPercent: 100, windowMinutes: 10080, resetsAt: now + 86_400_000,
        credits: { balance: 2510.33, hasCredits: true, unlimited: false }, limitReached: true, observedAt: now - 60_000,
    }, now);
    assert.equal(facts.usedText, '100%');
    assert.equal(facts.leftText, '0% left');
    assert.equal(facts.lit, 0, 'LIMIT lights 0 remaining segments');
    assert.equal(facts.limit, true, 'Q3: LIMIT at 100 % on the account card');
    assert.equal(facts.windowLabel, 'weekly');
    assert.equal(facts.resetsAt, now + 86_400_000);
    assert.equal(facts.credits, '2,510.33 credits');
    // Partial remaining quota lights by % left, with non-zero floor of 1 at 3% left.
    const partial = codexQuotaFacts({ usedPercent: 40, windowMinutes: 10080, credits: { unlimited: true } }, now);
    assert.equal(partial.leftText, '60% left');
    assert.equal(partial.lit, 7);
    assert.equal(partial.credits, 'unlimited credits');
    const sliver = codexQuotaFacts({ usedPercent: 97, windowMinutes: 10080 }, now);
    assert.equal(sliver.leftText, '3% left');
    assert.equal(sliver.lit, 1, '3% left keeps at least 1 lit segment');
    // Explicit Lane-1 weekly + fiveHour overrides a 5h top-level binding window.
    const split = codexQuotaFacts({
        weekly: { usedPercent: 32, windowMinutes: 10080, resetsAt: now + 86_400_000 },
        fiveHour: { usedPercent: 15, windowMinutes: 300, resetsAt: now + 3_600_000 },
        usedPercent: 15,
        windowMinutes: 300,
        resetsAt: now + 3_600_000,
        limitReached: false,
    }, now);
    assert.equal(split.leftText, '68% left');
    assert.equal(split.fiveHourText, '5h 85% left');
    // After the window reset passes, B1 nulls the numbers: unknown, never 0 %.
    const reset = codexQuotaFacts({ usedPercent: null, resetsAt: null, credits: { balance: null }, limitReached: false, observedAt: now }, now);
    assert.equal(reset.usedText, '—');
    assert.equal(reset.leftText, '—');
    assert.equal(reset.lit, 0);
    assert.equal(reset.limit, false);
    assert.equal(reset.resetsAt, null);
    assert.equal(reset.credits, '');
});

test('UI-13: a departed villager is aged from its departure', () => {
    const now = 2_000_000;
    const departed = { status: AgentStatus.COMPLETED, statusSince: now - 600_000, departedAt: now - 30_000, isDeparted: true };
    assert.equal(formatStatusElapsed(departed, now), `${DEPARTED_WORD} 30s ago`);
});

test('the tally bar repaints on a Claude-only limit change and on its removal', () => {
    const codex = { usedPercent: 40 };
    const limit = { kind: 'weekly_all', scope: null, severity: 'normal', usedPercent: 40, resetsAt: null };
    const key = usage => JSON.stringify(quotaCardsSignature(usage));
    const before = key({ codex, quota: { highestActiveLimit: limit } });
    assert.notEqual(key({ codex, quota: { highestActiveLimit: { ...limit, severity: 'warning' } } }), before, 'Claude-only update');
    assert.notEqual(key({ codex, quota: {} }), before, 'the reading expired');
    assert.equal(key({ codex, quota: { highestActiveLimit: { ...limit } } }), before);
});

test('detailCacheState reports stamp mismatch and detailFreshnessLabel marks moved snapshots stale', async (t) => {
    const service = sessionDetailsService;
    service.clear();
    t.after(() => service.clear());

    let failNext = false;
    t.mock.method(globalThis, 'fetch', async () => {
        if (failNext) return { ok: false, status: 503 };
        return {
            ok: true,
            json: async () => ({
                toolHistory: [{ ts: 100, tool: 'Bash', detail: 'npm test' }],
                tokenUsage: { input: 10, output: 5 },
                lastPrompt: 'old prompt',
            }),
        };
    });

    const agent = {
        id: 'freshness-agent',
        provider: 'claude',
        projectPath: '/work/demo',
        lastSessionActivity: 1_000,
        status: 'working',
        tokens: { input: 10, output: 5 },
    };
    await service.fetchSessionDetail(agent);
    const aligned = service.detailCacheState(agent);
    assert.equal(aligned.isFresh, true);
    assert.equal(aligned.stampMoved, false);
    assert.equal(aligned.matchesSnapshot, true);
    assert.equal(detailFreshnessLabel(agent, aligned), '');

    // Snapshot moves forward and refresh fails: fallback detail is returned,
    // but cacheState flags stampMoved so the STALE badge appears immediately.
    agent.lastSessionActivity = 2_000;
    agent.tokens = { input: 200, output: 80 };
    failNext = true;
    const fallback = await service.fetchSessionDetail(agent);
    assert.equal(fallback.lastPrompt, 'old prompt');
    const mismatched = service.detailCacheState(agent);
    assert.equal(mismatched.isFresh, true, 'still inside TTL');
    assert.equal(mismatched.stampMoved, true);
    assert.equal(mismatched.matchesSnapshot, false);
    assert.match(detailFreshnessLabel(agent, mismatched), /^Cached · updated /);
});

test('toolHistorySignature and messageHistorySignature include exit metadata, location and truncation flags', () => {
    const baseTool = { ts: 1, tool: 'Bash', detail: 'npm test', toolExitCode: 0, exitCodeSource: 'exit', location: '/a', truncated: false };
    const sigBase = toolHistorySignature([baseTool], { limit: 10, detailLength: 45 });
    assert.notEqual(toolHistorySignature([{ ...baseTool, toolExitCode: 1 }], { limit: 10, detailLength: 45 }), sigBase);
    assert.notEqual(toolHistorySignature([{ ...baseTool, exitCodeSource: 'stderr' }], { limit: 10, detailLength: 45 }), sigBase);
    assert.notEqual(toolHistorySignature([{ ...baseTool, location: '/b' }], { limit: 10, detailLength: 45 }), sigBase);
    assert.notEqual(toolHistorySignature([{ ...baseTool, truncated: true }], { limit: 10, detailLength: 45 }), sigBase);

    const baseMsg = { ts: 1, role: 'assistant', text: 'hello', truncated: false };
    const sigMsg = messageHistorySignature([baseMsg], { limit: 10 });
    assert.notEqual(messageHistorySignature([{ ...baseMsg, truncated: true }], { limit: 10 }), sigMsg);
    assert.notEqual(messageHistorySignature([{ ...baseMsg, textTruncated: true }], { limit: 10 }), sigMsg);
});

test('server-declared stale session details preserve live WS telemetry in World (ActivityPanel) and Dashboard modes', async (t) => {
    const { ActivityPanel } = await import('../../claudeville/src/presentation/shared/ActivityPanel.js');
    const { DashboardRenderer } = await import('../../claudeville/src/presentation/dashboard-mode/DashboardRenderer.js');
    const { MiniElement, installFolioGlobals } = await import('./support/dashboard-folio-dom.mjs');

    const service = sessionDetailsService;
    service.clear();
    t.after(() => service.clear());

    const staleObservedAt = Date.now() - 12_000;
    const staleDetail = {
        toolHistory: [{ ts: staleObservedAt, tool: 'Read', detail: 'stale.js' }],
        messages: [],
        tokenUsage: { input: 10, output: 5, cacheRead: 0, cacheCreate: 0 },
        lastPrompt: 'stale cached prompt',
        todos: [{ subject: 'stale todo', status: 'pending' }],
        freshness: { state: 'stale', observedAt: staleObservedAt, ageMs: 12_000 },
    };

    t.mock.method(globalThis, 'fetch', async (url) => {
        if (String(url).startsWith('/api/session-details')) {
            return {
                ok: true,
                json: async () => ({
                    details: { 'claude::/work/live::live-1': staleDetail },
                }),
            };
        }
        return { ok: true, json: async () => staleDetail };
    });

    const liveAgent = {
        id: 'live-1',
        name: 'Ada',
        provider: 'claude',
        model: 'claude-sonnet-4-6',
        projectPath: '/work/live',
        status: AgentStatus.WORKING,
        lastSessionActivity: Date.now(),
        tokens: { input: 200, output: 40, cacheRead: 0, cacheCreate: 0 },
        lastPrompt: 'live ws prompt',
        todos: [{ subject: 'live ws todo', status: 'in_progress' }],
    };

    // 1) SessionDetailsService propagates stale: true and never treats stale fallback as matching live snapshot.
    const fetched = await service.fetchSessionDetail(liveAgent);
    assert.equal(fetched.stale, true);
    const cache = service.detailCacheState(liveAgent);
    assert.equal(cache.isFresh, false);
    assert.equal(cache.serverStale, true);
    assert.equal(cache.matchesSnapshot, false);
    assert.match(detailFreshnessLabel(liveAgent, cache), /^Cached · updated /);

    // 2) World mode (ActivityPanel): preserves live 200 WS input tokens, livePrompt, and live todos.
    service.clear();
    const renderedUsage = [];
    const renderedPrompts = [];
    const freshnessEl = { textContent: '', hidden: true };
    const panel = Object.assign(Object.create(ActivityPanel.prototype), {
        currentAgent: liveAgent,
        _destroyed: false,
        _heldDepartedId: null,
        _detailFetchSeq: 0,
        _detailTurns: new WeakMap(),
        _detailFreshnessEl: freshnessEl,
        _causalWaterfallToolHistory: [],
        _renderNarration() {},
        _updateJourney() {},
        _updateHarborLog() {},
        _updateMessageEdges() {},
        _updateCausalWaterfall() {},
        _renderToolHistory() {},
        _renderMessages() {},
        _setClosedTurnDetail() {},
        _syncTabEmptyStates() {},
        _renderUsage(usage, opts) { renderedUsage.push({ usage, opts }); },
        _renderTokenUsage(usage) { renderedUsage.push({ usage, opts: { fromDetail: true } }); },
        _updatePromptPlan(agent) { renderedPrompts.push({ lastPrompt: agent.lastPrompt, todos: agent.todos }); },
    });
    await panel._fetchDetail();
    assert.equal(renderedUsage.length, 1);
    assert.equal(renderedUsage[0].opts.fromSnapshot, true);
    assert.equal(renderedUsage[0].usage.input, 200, 'World mode must keep 200 live WS tokens, not 10 stale tokens');
    assert.deepEqual(renderedPrompts, [{ lastPrompt: 'live ws prompt', todos: liveAgent.todos }]);
    assert.equal(freshnessEl.hidden, false);
    assert.match(freshnessEl.textContent, /^Cached · updated /);
    assert.equal(panel._tokenUsageForPin(liveAgent, fetched).input, 200, 'pin strip also preserves live tokens on stale detail');

    // 3) Dashboard mode (DashboardRenderer): preserves live 200 WS tokens in usage footer and shows stale badge.
    service.clear();
    installFolioGlobals(t, {
        Node: MiniElement,
        document: { hidden: false, createElement: tag => new MiniElement(tag) },
    });
    const badgeEl = new MiniElement('span');
    const renderedFooters = [];
    const cardEl = { _elements: { staleBadge: badgeEl } };
    const renderer = Object.assign(Object.create(DashboardRenderer.prototype), {
        active: true,
        _detailFetchGeneration: 1,
        _fetchingGeneration: null,
        world: { agents: new Map([[liveAgent.id, liveAgent]]) },
        cards: new Map([[liveAgent.id, cardEl]]),
        selection: { isSelected: id => id === liveAgent.id },
        toolHistories: new Map(),
        detailUsage: new Map(),
        _detailObservations: new Map(),
        _detailCandidates: agents => agents,
        _renderUsageFooter(_card, footer) { renderedFooters.push(footer); },
        _renderToolHistory() {},
        _paintCardTape() {},
        _paintStrip() {},
        _setText(el, text) { el.textContent = text; },
        _setStyle(el, prop, value) { el.style[prop] = value; },
    });
    await renderer._fetchAllDetails();
    assert.equal(renderer.detailUsage.has(liveAgent.id), false, 'stale detail usage is not stored over live WS snapshot');
    assert.equal(renderedFooters.length, 1);
    assert.equal(renderedFooters[0].sortValues.tokens, 240, 'Dashboard footer keeps 240 live WS tokens (200+40), not 15 stale');
    assert.match(badgeEl.textContent, /^Cached · updated /);
    assert.equal(badgeEl.style.display, '');
});
