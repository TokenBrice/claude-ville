import test from 'node:test';
import assert from 'node:assert/strict';
import {
    BUILDING_HARBOR_VISIBLE_GROUPS,
    BUILDING_HARBOR_VISIBLE_LANES,
    BUILDING_PANEL_TYPES,
    BUILDING_ROSTER_VISIBLE_LIMIT,
    buildBuildingPanelModel,
    currentBuildingTarget,
    projectBuildingDirectorSignal,
    safePhrase,
} from '../../claudeville/src/presentation/shared/BuildingPanelModel.js';
import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { BUILDING_ACCENTS } from '../../claudeville/src/config/theme.js';
import { Agent } from '../../claudeville/src/domain/entities/Agent.js';
import { IsometricRenderer } from '../../claudeville/src/presentation/character-mode/IsometricRenderer.js';
import { SpendLedger } from '../../claudeville/src/application/SpendLedger.js';

const NOW = 1_800_000_000_000;
const def = type => BUILDING_DEFS.find(entry => entry.type === type);
const model = (type, input = {}) => buildBuildingPanelModel({ building: def(type), now: NOW, ...input });
const section = (m, key) => m.sections.find(entry => entry.key === key);
const kpi = (m, key) => m.kpis.find(entry => entry.key === key);
const rosterIds = m => m.roster.entries.map(entry => entry.agentId);
// `_` marks a no-break space in expected truth lines.
const nb = text => text.replaceAll('_', '\u00a0');
const everyString = (value, out = []) => {
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) value.forEach(item => everyString(item, out));
    else if (value && typeof value === 'object') Object.values(value).forEach(item => everyString(item, out));
    return out;
};

test('exports the documented limits and builds every configured building', () => {
    assert.equal(BUILDING_ROSTER_VISIBLE_LIMIT, 6);
    assert.equal(BUILDING_HARBOR_VISIBLE_GROUPS, 6);
    assert.equal(BUILDING_HARBOR_VISIBLE_LANES, 3);
    assert.deepEqual([...BUILDING_PANEL_TYPES].sort(), BUILDING_DEFS.map(entry => entry.type).sort());
    for (const type of BUILDING_PANEL_TYPES) {
        const m = model(type);
        assert.equal(m.type, type);
        assert.equal(m.accent, BUILDING_ACCENTS[type]);
        assert.equal(m.label, def(type).label);
        assert.equal(m.kpis.length, type === 'mine' ? 2 : 3, type);
        assert.equal(m.kpiColumns, type === 'mine' ? 2 : 3);
        assert.ok(m.sections.some(entry => entry.key === 'roster'), `${type} renders a roster`);
        assert.ok(m.sections.every(entry => typeof entry.signature === 'string'));
        assert.equal(typeof m.signature, 'string');
    }
});

test('collections accept a Map, an array, null or undefined', () => {
    const agents = [{ id: 'a', name: 'A', status: 'working', currentTool: 'Edit', currentToolInput: { file_path: '/p/a.js' } }];
    const asArray = model('forge', { agents, occupants: agents });
    const asMap = model('forge', { agents: new Map(agents.map(agent => [agent.id, agent])), occupants: new Map([['a', agents[0]]]) });
    assert.equal(asArray.signature, asMap.signature);
    assert.doesNotThrow(() => buildBuildingPanelModel({ building: def('harbor'), agents: null, occupants: undefined, reservations: null, squads: null, harborRepos: null }));
    assert.doesNotThrow(() => buildBuildingPanelModel(null));
    assert.doesNotThrow(() => buildBuildingPanelModel({ building: 'tavern', tavernPatrons: { seated: null } }));
});

test('departed villagers never enter a live roster, a working count or a village rollup', () => {
    const departed = { id: 'gone', name: 'Gone', status: 'waiting_on_user', departedAt: NOW - 1000, currentTool: 'Task', awaitingSince: NOW - 9e6 };
    const flagged = { id: 'flag', name: 'Flag', status: 'errored', isDeparted: true };
    const live = { id: 'live', name: 'Live', status: 'working', currentTool: 'Task' };
    const m = model('command', {
        agents: [departed, flagged, live],
        occupants: [departed, flagged, live],
        routeAgents: [departed],
        reservations: [{ agentId: 'gone', buildingType: 'command-queue', queueIndex: 0 }],
        squads: [{ parentId: 'gone', name: 'Gone', out: 2, returned: 0 }],
    });
    assert.deepEqual(rosterIds(m), ['live']);
    assert.equal(kpi(m, 'needs-you').value, '0');
    assert.equal(kpi(m, 'errors').value, '0');
    assert.equal(m.capacitySummary.present, 1);
    assert.equal(m.capacitySummary.working, 1);
    assert.equal(section(m, 'longest-waiting').entries.length, 0);
    assert.equal(section(m, 'crews').squads.length, 0);
});

test('assignment is the current tool, never a stale lastKnownBuildingType or the run-shell fallback', () => {
    const stale = new Agent({ id: 'stale', name: 'Pharos-audit', status: 'idle', lastTool: 'Task', lastToolInput: 'delegate' });
    assert.equal(stale.lastKnownBuildingType, 'command');
    assert.equal(currentBuildingTarget(stale), null);
    const unknownShell = { id: 'sh', name: 'Shell', status: 'working', currentTool: 'Bash', currentToolInput: 'frobnicate --now' };
    assert.equal(currentBuildingTarget(unknownShell), null, 'run-shell names no building');
    const tokenBeat = { id: 'tok', name: 'Tok', status: 'working', currentTool: '__token_delta', currentToolInput: 4096 };
    assert.equal(currentBuildingTarget(tokenBeat), null, 'the token beat is not Mine tool work');
    const current = new Agent({ id: 'cur', name: 'Current', status: 'working', currentTool: 'Task', currentToolInput: 'delegate' });
    const quietWithTool = { id: 'q', name: 'Quiet', status: 'idle', currentTool: 'Task', targetBuildingType: 'command' };

    const command = model('command', { agents: [stale, unknownShell, tokenBeat, current, quietWithTool] });
    assert.deepEqual(rosterIds(command), ['cur']);
    assert.equal(command.roster.entries[0].tag, 'away');
    assert.equal(command.capacitySummary.working, 1);
    assert.ok(!command.instrument.queue.some(entry => entry.state === 'Assigned' && entry.agentId === 'stale'));
    const mine = model('mine', { agents: [tokenBeat] });
    assert.deepEqual(rosterIds(mine), []);
});

test('petitioner rank 0 reads #1 and reservation-only agents resolve against the live roster', () => {
    const agents = [
        { id: 'p0', name: 'First', status: 'waiting_on_user', waitReason: 'question', awaitingSince: NOW - 600_000 },
        { id: 'p1', name: 'Second', status: 'waiting_on_user', waitReason: 'approval', pendingTool: 'Bash', awaitingSince: NOW - 60_000 },
        { id: 'slot', name: 'Slotted', status: 'working', currentTool: 'Edit', currentToolInput: { file_path: 'a.js' } },
    ];
    const m = model('command', {
        agents,
        reservations: [
            { agentId: 'p1', buildingType: 'command-queue', queueIndex: 1 },
            { agentId: 'p0', buildingType: 'command-queue', queueIndex: 0 },
            { agentId: 'ghost', buildingType: 'command-queue', queueIndex: 2 },
        ],
    });
    const byId = Object.fromEntries(m.roster.entries.map(entry => [entry.agentId, entry]));
    assert.equal(byId.p0.badge, '#1');
    assert.equal(byId.p0.rank, 0);
    assert.equal(byId.p0.tag, 'queued');
    assert.equal(byId.p1.badge, '#2');
    assert.equal(byId.ghost, undefined, 'an unresolved reservation is not a row');
    const waiting = section(m, 'longest-waiting');
    assert.deepEqual(waiting.entries.map(entry => [entry.agentId, entry.badge]), [['p0', '#1'], ['p1', '#2']]);
    assert.equal(waiting.entries[0].waitAnchor, NOW - 600_000);
    assert.equal(waiting.entries[1].reason, 'Waiting for approval — Bash');

    const forge = model('forge', { agents, reservations: [{ agentId: 'slot', buildingType: 'forge', queueOverflow: true }] });
    assert.deepEqual(forge.roster.entries.map(entry => [entry.agentId, entry.tag]), [['slot', 'queued']]);
});

test('roster orders needs-you, error, limit, your move, working here, working away, inbound, queued, quiet', () => {
    const agents = [
        { id: 'quiet', status: 'idle', lastSessionActivity: NOW - 10 },
        { id: 'queued', status: 'waiting' },
        { id: 'inbound', status: 'working', currentTool: 'Read', currentToolInput: { file_path: 'x.md' } },
        { id: 'away', status: 'working', currentTool: 'Edit', currentToolInput: { file_path: 'y.js' } },
        { id: 'here', status: 'working', currentTool: 'Edit', currentToolInput: { file_path: 'z.js' } },
        { id: 'move', status: 'completed', turnState: 'awaiting_input', awaitingSince: NOW - 180_000 },
        { id: 'limit', status: 'rate_limited' },
        { id: 'error', status: 'errored' },
        { id: 'needs-old', status: 'waiting_on_user', awaitingSince: NOW - 9000 },
        { id: 'needs-new', status: 'waiting_on_user', awaitingSince: NOW - 10 },
    ];
    const occupants = agents.filter(agent => ['quiet', 'here', 'move', 'limit', 'error', 'needs-old', 'needs-new'].includes(agent.id));
    const m = model('forge', {
        agents,
        occupants,
        routeAgents: [agents[2]],
        reservations: [{ agentId: 'queued', buildingType: 'forge', queueIndex: 2 }],
    });
    assert.deepEqual(rosterIds(m), ['needs-old', 'needs-new', 'error', 'limit', 'move', 'here', 'away', 'inbound', 'queued', 'quiet']);
    assert.deepEqual(m.roster.entries.map(entry => entry.tag), ['here', 'here', 'here', 'here', 'here', 'here', 'away', 'inbound', 'queued', 'here']);
    assert.match(m.roster.entries.find(entry => entry.agentId === 'move').detail, /your move/i);
    assert.equal(m.roster.visible.length, BUILDING_ROSTER_VISIBLE_LIMIT);
    assert.equal(m.roster.hiddenCount, 4);
    assert.deepEqual([...m.roster.visible, ...m.roster.overflow].map(entry => entry.agentId), rosterIds(m));
});

test('capacity truth line never invents a denominator and flags over-capacity work', () => {
    const workers = Array.from({ length: 6 }, (_, index) => ({ id: `w${index}`, status: 'working', currentTool: 'Edit', currentToolInput: { file_path: `f${index}.js` } }));
    const forge = model('forge', { agents: workers, occupants: workers.slice(0, 2), routeAgents: [workers[2]] });
    assert.equal(forge.capacitySummary.text, nb('2_of_8_here · 6_working (cap_4) · 1_inbound'));
    assert.equal(forge.capacitySummary.overWork, true);
    assert.equal(forge.capacitySummary.overWorkCap, true);
    assert.deepEqual(
        [forge.capacitySummary.presentText, forge.capacitySummary.workingText, forge.capacitySummary.capText, forge.capacitySummary.inboundText],
        [nb('2_of_8_here'), nb('6_working'), nb('(cap_4)'), nb('1_inbound')],
    );
    const unknown = buildBuildingPanelModel({ building: { type: 'forge' }, now: NOW, agents: workers.slice(0, 1) });
    assert.equal(unknown.capacitySummary.text, nb('0_of_unavailable_here · 1_of_unavailable_working · 0_inbound'));
    assert.equal(unknown.capacitySummary.overWork, false);
    assert.equal(unknown.capacitySummary.capText, '');
    const tavern = model('tavern', { tavernPatrons: { seatCapacity: 8, seated: [], standing: [], inbound: [] } });
    assert.equal(tavern.capacitySummary.text, nb('0_of_8_seated · 0_standing · 0_inbound'));
    assert.ok(!/working/.test(tavern.capacitySummary.text), 'the Tavern has no work capacity row');
    assert.equal(model('tavern').capacitySummary.text, nb('seating unavailable · 0_inbound'));
});

test('row phrases are safe: host-only portal calls, no raw command_execution, no secrets or prompts', () => {
    const agents = [
        { id: 'web', status: 'working', currentTool: 'WebFetch', currentToolInput: { url: 'https://docs.example.com/private/path?token=abcdef&q=secret', prompt: 'summarize my secret plan' } },
        { id: 'codex', status: 'working', currentTool: 'command_execution', currentToolInput: 'gh pr checks 12 --watch' },
        { id: 'bare', status: 'working', currentTool: 'command_execution' },
        { id: 'key', status: 'working', currentTool: 'Bash', currentToolInput: 'curl -H "Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789" https://api.example.com/v1/x?key=zzz' },
        { id: 'mcp', status: 'working', currentTool: 'mcp__playwright__browser_navigate', currentToolInput: { url: 'http://localhost:4000/m/?debug=1' } },
    ];
    const all = BUILDING_PANEL_TYPES.map(type => model(type, { agents, occupants: agents }));
    const strings = everyString(all.map(m => ({ kpis: m.kpis, sections: m.sections })));
    for (const text of strings) {
        assert.ok(!/command_execution/.test(text), text);
        assert.ok(!/private\/path|token=|q=secret|key=zzz|\/m\/\?debug/.test(text), text);
        assert.ok(!/sk-abcdefghijklmnop/.test(text), text);
        assert.ok(!/secret plan/.test(text), text);
    }
    const portal = model('portal', { agents, occupants: agents });
    const web = portal.roster.entries.find(entry => entry.agentId === 'web');
    assert.equal(web.detail, 'fetch docs.example.com');
    const hosts = section(portal, 'portal-hosts').entries.map(entry => entry.host);
    assert.ok(hosts.includes('docs.example.com'));
    assert.ok(hosts.includes('localhost:4000'));
    assert.equal(safePhrase('see https://a.example.org/x/y?z=1 now'), 'see a.example.org now');
    assert.equal(safePhrase('command_execution'), 'run');
});

test('Command KPIs are village-wide, clickable on the oldest, and crews skip implicit session teams', () => {
    const agents = [
        { id: 'n1', name: 'Needy', status: 'waiting_on_user', awaitingSince: NOW - 5000 },
        { id: 'n2', name: 'Needier', status: 'waiting_on_user', awaitingSince: NOW - 90_000 },
        { id: 'e1', name: 'Broke', status: 'errored', lastSessionActivity: NOW - 100 },
        { id: 'lead', name: 'Lead', status: 'working', teamName: 'red' },
        { id: 'mate', name: 'Mate', status: 'idle', teamName: 'red' },
        { id: 'c1', name: 'Child', status: 'working', teamName: 'session-lead', parentSessionId: 'lead' },
    ];
    const m = model('command', { agents, squads: [{ parentId: 'lead', name: 'Lead', out: 1, returned: 2 }] });
    assert.deepEqual(m.kpis.map(entry => [entry.label, entry.value, entry.tone, entry.targetAgentId]), [
        ['NEEDS YOU', '2', 'needs-you', 'n2'],
        ['ERRORS', '1', 'error', 'e1'],
        ['LIMITS', '0', 'quiet', null],
    ]);
    const crews = section(m, 'crews');
    assert.deepEqual(crews.squads.map(entry => [entry.text, entry.targetAgentId]), [['Lead ▸ 1 out · 2 back', 'lead']]);
    assert.deepEqual(crews.teams.map(entry => entry.text), ['red · 2 (1 working)']);
    assert.deepEqual(m.sections.map(entry => entry.key), ['longest-waiting', 'crews', 'roster']);
    assert.equal(m.roster.title, 'IN THE HALL');
});

test('Tavern seats 8, separates crew waits from operator waits, and reports the longest rest', () => {
    const agents = [
        { id: 'bar', name: 'Barfly', status: 'idle', lastSessionActivity: NOW - 14 * 60_000, lastTurnDurationMs: 180_000 },
        { id: 'lead', name: 'Lead', status: 'working', turnState: 'tool_pending', pendingTool: 'Task', lastSessionActivity: NOW - 1000 },
        { id: 'stand', name: 'Stander', status: 'idle', lastSessionActivity: NOW - 60_000 },
        { id: 'walk', name: 'Walker', status: 'idle', lastSessionActivity: NOW - 1000 },
        { id: 'rsv', name: 'Reserved', status: 'idle' },
        { id: 'busy', name: 'Busy', status: 'working', currentTool: 'Edit' },
        { id: 'gone', name: 'Gone', status: 'idle', departedAt: NOW - 1 },
    ];
    const m = model('tavern', {
        agents,
        tavernPatrons: {
            seatCapacity: 8,
            seated: [
                { agentId: 'bar', seatId: 'tavern-bar-w', seatKind: 'bar', waitingOnCrew: false, crewWaitSince: null, crewOutCount: 0 },
                { agentId: 'lead', seatId: 'tavern-yard-e', seatKind: 'garden', waitingOnCrew: true, crewWaitSince: NOW - 20 * 60_000, crewOutCount: 3 },
                { agentId: 'gone', seatId: 'tavern-wall-w', seatKind: 'garden' },
            ],
            standing: [{ agentId: 'stand', seatKind: 'standing' }],
            inbound: [{ agentId: 'walk', seatKind: 'inbound' }],
        },
        reservations: [{ agentId: 'rsv', buildingType: 'rest-seat', restBuilding: 'tavern', slotId: 'seat:tavern-bar-e' }],
    });
    assert.equal(m.capacitySummary.text, nb('2_of_8_seated · 1_standing · 2_inbound'));
    assert.deepEqual(m.kpis.map(entry => [entry.label, entry.value]), [['SEATED', '2'], ['IDLE', '4'], ['LONGEST', '20m']]);
    assert.equal(kpi(m, 'seated').cap, 8);
    assert.equal(kpi(m, 'longest').anchor, NOW - 20 * 60_000);
    const byId = Object.fromEntries(m.roster.entries.map(entry => [entry.agentId, entry]));
    assert.equal(byId.lead.detail, 'waiting on crew · 3 out');
    assert.equal(byId.lead.waitingOnCrew, true);
    assert.equal(byId.lead.anchor, NOW - 20 * 60_000);
    assert.equal(byId.bar.detail, 'idle · last turn 3m');
    assert.equal(byId.bar.tag, 'seated');
    assert.equal(byId.stand.tag, 'standing');
    assert.equal(byId.rsv.tag, 'inbound');
    assert.equal(byId.gone, undefined);
    assert.equal(byId.busy, undefined, 'a working body elsewhere is no Tavern patron');
    assert.deepEqual(m.sections.map(entry => entry.key), ['roster']);
    assert.equal(m.roster.primary, true);
    assert.equal(model('tavern').kpis[0].value, '—');
});

function harborRows() {
    const rows = [];
    for (let repo = 0; repo < 8; repo++) {
        for (let lane = 0; lane < (repo === 0 ? 5 : 1); lane++) {
            rows.push({ project: `/home/u/repo-${repo}`, branch: `feature/lane-${lane}`, pendingCommits: lane + 1, oldestCommitTime: NOW - (repo + 1) * 60_000 });
        }
    }
    rows.push({ project: '/home/u/repo-9', branch: 'main', pendingCommits: 0, failedPushes: 1, failureStatus: 'rejected', latestFailureAt: NOW - 120_000, failureReason: 'non-fast-forward' });
    return rows;
}

test('Harbor splits every group and lane into visible and overflow without losing a target', () => {
    const m = model('harbor', { harborAvailable: true, harborRepos: harborRows() });
    const quay = section(m, 'harbor-quay');
    assert.equal(quay.available, true);
    assert.equal(quay.groups.length, BUILDING_HARBOR_VISIBLE_GROUPS);
    assert.equal(quay.hiddenGroupCount, 9 - BUILDING_HARBOR_VISIBLE_GROUPS);
    const allGroups = [...quay.groups, ...quay.overflowGroups];
    assert.equal(allGroups.length, 9);
    const big = allGroups.find(group => group.project === '/home/u/repo-0');
    assert.equal(big.lanes.length, BUILDING_HARBOR_VISIBLE_LANES);
    assert.equal(big.overflowLanes.length, 2);
    assert.equal(big.hiddenLaneCount, 2);
    const lanes = allGroups.flatMap(group => [...group.lanes, ...group.overflowLanes]);
    assert.equal(lanes.length, 13);
    assert.equal(new Set(lanes.map(lane => lane.key)).size, 13, 'every lane keeps a unique target');
    const failed = lanes.find(lane => lane.failed);
    assert.deepEqual(
        { project: failed.project, branch: failed.branch, failed: failed.failed, count: failed.count, accent: typeof failed.accent },
        { project: '/home/u/repo-9', branch: 'main', failed: true, count: 0, accent: 'string' },
        'a zero-commit failed lane is preserved',
    );
    assert.equal(allGroups[0].project, '/home/u/repo-9', 'failures sort first');
    assert.deepEqual(m.kpis.map(entry => [entry.label, entry.value, entry.tone]), [['DOCKED', String(quay.total), 'neutral'], ['LANES', '13', 'neutral'], ['FAILED', '1', 'error']]);
    assert.deepEqual(m.sections.map(entry => entry.key), ['harbor-quay', 'roster', 'harbor-events']);
});

test('Harbor unavailable reads — and never a reassuring zero; an empty ledger reads 0', () => {
    const missing = model('harbor', { harborAvailable: false, harborRepos: harborRows() });
    assert.deepEqual(missing.kpis.map(entry => entry.value), ['—', '—', '—']);
    assert.equal(section(missing, 'harbor-quay').available, false);
    assert.equal(section(missing, 'harbor-quay').emptyText, 'Harbor telemetry unavailable.');
    const empty = model('harbor', { harborAvailable: true, harborRepos: [] });
    assert.deepEqual(empty.kpis.map(entry => entry.value), ['0', '0', '0']);
    assert.equal(section(empty, 'harbor-quay').emptyText, 'Harbor clear — no unpushed commits.');
});

test('standalone Git records fill Recent Shipments and checks without adding workers', () => {
    const project = '/w/demo';
    const source = { sessionId: 'git-repo-1', provider: 'git', projectPath: project, gitEvents: [
        { id: 'c', type: 'commit', sha: 'abcdef1234', project, ts: NOW - 4000, message: 'Tend the lantern' },
        { id: 'f', type: 'checks', outcome: 'fail', project, runId: '1', ts: NOW - 1000 },
    ] };
    const input = { repositorySources: new Map([[source.sessionId, source]]) };
    const harbor = model('harbor', input);
    const tower = model('watchtower', input);
    const shipments = section(harbor, 'harbor-events').entries;
    assert.deepEqual(shipments.map(item => item.id), ['f', 'c']);
    assert.ok(shipments.every(item => !item.agentId && !item.agentName));
    assert.deepEqual(section(tower, 'beacon').failedChecks.map(check => check.id), ['f']);
    assert.deepEqual(rosterIds(harbor), []);
    assert.deepEqual(rosterIds(tower), []);
});

test('Harbor recent shipments deduplicate the same commit seen by two sessions', () => {
    const commit = { id: 'c-1', type: 'commit', sha: 'abcdef1234', project: '/home/u/repo', branch: 'main', ts: NOW - 5000, message: 'Fix it' };
    const agents = [
        { id: 'a', name: 'A', status: 'idle', projectPath: '/home/u/repo', gitEvents: [commit, { id: 'p-1', type: 'push', project: '/home/u/repo', branch: 'main', ts: NOW - 1000, success: true }] },
        { id: 'b', name: 'B', status: 'idle', projectPath: '/home/u/repo', gitEvents: [{ ...commit, id: 'c-1-b' }] },
        { id: 'gone', name: 'Gone', status: 'idle', departedAt: NOW, gitEvents: [{ id: 'old', type: 'commit', sha: 'ffff', project: '/x', ts: NOW }] },
    ];
    const events = section(model('harbor', { agents, harborAvailable: true, harborRepos: [] }), 'harbor-events').entries;
    assert.deepEqual(events.map(entry => entry.type), ['push', 'commit']);
    assert.equal(events[1].sha, 'abcdef1');
});

test('Forge: overlap tiles first, deduplicated writers, honest workload and outcomes', () => {
    const agents = [
        {
            id: 'a', name: 'Anvil', status: 'working', provider: 'claude', projectPath: '/home/u/p', currentTool: 'Edit', currentToolInput: { file_path: '/home/u/p/src/shared.js' },
            workingSet: [{ path: 'src/solo.js', op: 'write', at: NOW - 100 }, { path: 'src/shared.js', op: 'write', at: NOW - 5000 }, { path: 'README.md', op: 'read', at: NOW }],
            collisions: [{ path: 'src/shared.js', kind: 'write-write', overlapKind: 'concurrent', agents: ['a', 'b'] }],
            lastResults: [
                { id: 'r1', tool: 'Bash', exitCode: 2, exitCodeSource: 'exit', completedAt: NOW - 1000 },
                { id: 'r2', tool: 'Edit', exitCode: 1, exitCodeSource: 'flag', completedAt: NOW - 2000 },
                { id: 'r3', tool: 'Bash', exitCode: 0, completedAt: NOW - 3000 },
            ],
        },
        {
            id: 'b', name: 'Bellows', status: 'working', projectPath: '/home/u/p', currentTool: 'Write', currentToolInput: { file_path: 'src/shared.js' },
            workingSet: [{ path: 'src/shared.js', op: 'write', at: NOW - 200 }],
            collisions: [{ path: 'src/shared.js', kind: 'read-write', overlapKind: 'recent', agents: ['a', 'b'] }],
        },
    ];
    const m = model('forge', { agents, occupants: agents, forgeWorkload: { editCalls: 7, banked: true } });
    assert.deepEqual(m.kpis.map(entry => [entry.label, entry.value]), [['EDITING', '2'], ['EDITS 60S', '7'], ['OVERLAPS', '1']]);
    const anvil = section(m, 'forge-anvil');
    assert.deepEqual(anvil.entries.map(entry => entry.path), ['src/shared.js', 'src/solo.js']);
    assert.deepEqual(anvil.entries[0].overlap, { path: 'src/shared.js', kind: 'write-write', overlapKind: 'concurrent' });
    assert.deepEqual(anvil.entries[0].writers.map(ref => ref.agentId), ['a', 'b']);
    assert.equal(m.roster.note, 'Hearth banked — no edits for a while.');
    assert.equal(m.roster.entries.find(entry => entry.agentId === 'a').detail, 'edit shared.js');
    const outcomes = section(m, 'forge-outcomes');
    assert.deepEqual(outcomes.entries.map(entry => entry.outcome), ['fail', 'refused']);
    assert.deepEqual(m.sections.map(entry => entry.key), ['roster', 'forge-anvil', 'forge-outcomes']);
    const cold = model('forge');
    assert.equal(kpi(cold, 'edits-60s').value, '—');
    assert.equal(section(cold, 'forge-outcomes'), undefined, 'outcomes appear only when observed');
});

test('Task Board counts live plans only and exposes phases, ratio and the active subject', () => {
    const agents = [
        {
            id: 'a', name: 'Planner', status: 'working', projectPath: '/home/u/claude-ville',
            todos: [
                { subject: 'Design', status: 'completed', phase: 'Phase I' },
                { subject: 'Build', status: 'in_progress', phase: 'Phase II' },
                { subject: 'Ship', status: 'pending', phase: 'Phase II' },
            ],
        },
        { id: 'gone', name: 'Gone', status: 'idle', departedAt: NOW, todos: [{ subject: 'x', status: 'pending', phase: null }] },
    ];
    const m = model('taskboard', { agents });
    assert.deepEqual(m.kpis.map(entry => [entry.label, entry.value]), [['PLANS', '1'], ['OPEN', '2'], ['NOW', '1']]);
    const plans = section(m, 'taskboard-plans');
    assert.equal(plans.meta, 'per session');
    assert.equal(plans.entries.length, 1);
    const plan = plans.entries[0];
    assert.equal(plan.agentId, 'a');
    assert.equal(plan.ratioText, '1/3');
    assert.equal(plan.segments, 4);
    assert.equal(plan.segmentCount, 12);
    assert.equal(plan.activeSubject, 'Build');
    assert.deepEqual(plan.phases, [{ phase: 'Phase I', done: 1, total: 1 }, { phase: 'Phase II', done: 0, total: 2 }]);
});

test('Token Mine is burn only: no quota row, dashes when unavailable, honest assay coverage', () => {
    const empty = model('mine');
    assert.deepEqual(empty.kpis.map(entry => [entry.label, entry.value]), [['TODAY', '—'], ['BURN / HR', '—']]);
    assert.equal(section(empty, 'mine-assay').available, false);
    assert.equal(section(empty, 'mine-breakdown').available, false);
    const strings = everyString({ kpis: empty.kpis, sections: empty.sections }).join(' | ');
    assert.ok(!/quota|5h/i.test(strings), strings);

    const since = new Date(2026, 11, 3, 9, 5).getTime();
    const spend = {
        today: { tokens: 1_200_000, cacheRead: 9_000_000, cost: 62.91 },
        burnRate: { tokensPerHour: 10, costPerHour: 4.1 },
        coverage: { since, dayStart: since - 1000 },
        rollups: {
            projects: [
                { key: '/home/u/claude-ville', tokens: 900_000, cacheRead: 1, cost: 40, activeSessions: 2, burnRate: { costPerHour: 3 } },
                { key: 'unattributed', tokens: 0, cacheRead: 0, cost: 0, activeSessions: 1, burnRate: null },
            ],
            providers: [{ key: 'claude', tokens: 1_200_000, cacheRead: 9, cost: 62.91, activeSessions: 3, burnRate: null }],
            sessions: [
                { key: 'live', name: 'stale-name', project: '/home/u/claude-ville', provider: 'claude', tokens: 100, cost: 30, live: true },
                { key: 'gone', name: 'Old Worn Name', project: '/home/u/x', provider: 'codex', tokens: 50, cost: 20, live: false },
            ],
        },
    };
    const m = model('mine', { spend, agents: [{ id: 'live', name: 'Live Name', status: 'working' }], mineAssay: { project: null, sessions: 3, tokens: { input: null, cacheRead: null, unknown: 3, covered: 0 }, cost: { usd: null, coverage: 'none', missing: 3, covered: 0, stamps: [], label: 'insufficient coverage' } } });
    assert.deepEqual(m.kpis.map(entry => [entry.label, entry.value]), [['TODAY', '~$62.91'], ['BURN / HR', '~$4.10/h']]);
    assert.equal(kpi(m, 'today').subtitle, '1.2M new · 9.0M cache');
    const assay = section(m, 'mine-assay');
    assert.equal(assay.input, null, 'uncovered input is never a fake 0');
    assert.equal(assay.inputText, 'input unknown');
    assert.equal(assay.costText, 'insufficient coverage');
    assert.equal(assay.note, '3 sessions uncovered');
    const breakdown = section(m, 'mine-breakdown');
    assert.equal(breakdown.coverageText, 'observed since 09:05');
    assert.deepEqual(breakdown.projects.map(row => [row.name, row.costText, row.rateText]), [['claude-ville', '~$40.00', '~$3.00/h']]);
    assert.equal(typeof breakdown.projects[0].accent, 'string');
    assert.deepEqual(breakdown.providers.map(row => row.key), ['claude']);
    const sessions = section(m, 'mine-sessions').entries;
    assert.deepEqual(sessions.map(row => [row.name, row.live, row.targetAgentId]), [['Live Name', true, 'live'], ['Old Worn Name', false, null]]);
    assert.deepEqual(m.sections.map(entry => entry.key), ['mine-assay', 'mine-breakdown', 'mine-sessions', 'roster']);
    assert.equal(m.roster.title, 'AT THE SEAM');

    const covered = model('mine', { mineAssay: { sessions: 2, tokens: { input: 4000, cacheRead: 90_000, unknown: 0, covered: 2 }, cost: { usd: 0.42, coverage: 'ok', missing: 0, covered: 2, stamps: ['mixed'], label: '$0.42 / last min · incl. est.' } } });
    const coveredAssay = section(covered, 'mine-assay');
    assert.equal(coveredAssay.inputText, '4.0K input');
    assert.equal(coveredAssay.costText, '~$0.420 / last min · incl. est.');
    assert.equal(coveredAssay.mixed, true);

    const ledger = { current: () => ({ tokens: 10, cacheRead: 0, cost: 0.5 }), burnRate: () => null, rollups: () => ({ projects: [], providers: [], sessions: [] }), coverage: () => ({ since: null }) };
    const live = model('mine', { spend: ledger });
    assert.deepEqual(live.kpis.map(entry => entry.value), ['~$0.500', '—']);
    assert.equal(kpi(live, 'burn').title, 'Rate appears after 2m of observation');
});

test('Portal groups callers strictly by host or MCP server', () => {
    const agents = [
        { id: 'a', name: 'A', status: 'working', currentTool: 'WebFetch', currentToolInput: { url: 'https://github.com/org/repo/pull/1' } },
        { id: 'b', name: 'B', status: 'working', currentTool: 'WebSearch', currentToolInput: 'pixel art https://github.com/search?q=x' },
        { id: 'c', name: 'C', status: 'working', currentTool: 'mcp__claude-in-chrome__navigate', currentToolInput: {} },
    ];
    const m = model('portal', { agents, occupants: [agents[0]] });
    assert.deepEqual(m.kpis.map(entry => [entry.label, entry.value]), [['ON SITE', '1'], ['CALLS', '3'], ['HOSTS', '2']]);
    const hosts = section(m, 'portal-hosts').entries;
    assert.deepEqual(hosts.map(entry => [entry.host, entry.count]), [['github.com', 2], ['claude-in-chrome', 1]]);
});

test('Archive counts reads, searches and consulted files; compactions only when observed', () => {
    const agents = [
        { id: 'r', name: 'Reader', status: 'working', projectPath: '/home/u/p', currentTool: 'Read', currentToolInput: { file_path: '/home/u/p/docs/guide.md' }, workingSet: [{ path: 'docs/guide.md', op: 'read', at: NOW }, { path: 'docs/a.md', op: 'read', at: NOW - 5 }] },
        { id: 's', name: 'Seeker', status: 'working', projectPath: '/home/u/p', currentTool: 'Grep', currentToolInput: { pattern: 'foo' }, workingSet: [{ path: 'docs/guide.md', op: 'read', at: NOW - 9 }], compactions: [{ at: NOW - 10, trigger: 'auto', preTokens: 412_000, postTokens: 38_000 }], compactionCount: 1 },
    ];
    const m = model('archive', { agents, occupants: agents });
    assert.deepEqual(m.kpis.map(entry => [entry.label, entry.value]), [['READING', '1'], ['SEARCHES', '1'], ['FILES', '2']]);
    const files = section(m, 'archive-files').entries;
    assert.deepEqual(files.map(entry => [entry.path, entry.readerCount]), [['docs/guide.md', 2], ['docs/a.md', 1]]);
    assert.deepEqual(section(m, 'archive-compactions').entries.map(entry => entry.label), ['412K → 38K']);
    assert.equal(section(model('archive'), 'archive-compactions'), undefined);
});

test('Lighthouse unions beacon and standing failed lanes, keeps — when Harbor is missing', () => {
    const agents = [
        { id: 'err', name: 'Err', status: 'errored', lastSessionActivity: NOW - 10 },
        { id: 'w', name: 'Watcher', status: 'working', currentTool: 'Bash', currentToolInput: 'gh run watch 123' },
        { id: 'ci', name: 'CI', status: 'idle', gitEvents: [
            { id: 'k1', type: 'checks', outcome: 'fail', project: '/home/u/repo', branch: 'main', ts: NOW - 60_000 },
            { id: 'k2', type: 'checks', outcome: 'pass', project: '/home/u/other', branch: 'dev', runId: '77', ts: NOW - 30_000 },
            { id: 'k0', type: 'checks', outcome: 'fail', project: '/home/u/other', branch: 'dev', runId: '77', ts: NOW - 90_000 },
        ] },
    ];
    const harborRepos = [{ project: '/home/u/repo', branch: 'main', pendingCommits: 2, failedPushes: 1, latestFailureAt: NOW - 3_600_000 }];
    const failedPushState = { hasFailedPush: true, repos: [{ project: '/home/u/repo', branch: 'main', failedPushes: 1 }, { project: '/home/u/fresh', branch: 'x', failedPushes: 1, latestEventTime: NOW - 2000 }] };
    const m = model('watchtower', { agents, harborAvailable: true, harborRepos, failedPushState, villageState: { phase: 'ready-live', link: { state: 'live', stale: false, lastMessageAt: NOW - 100 }, providers: [{ id: 'claude', name: 'Claude', health: 'healthy', sessions: 3 }, { id: 'codex', name: 'Codex', health: 'degraded', sessions: 0, skippedLines: 4 }, { id: 'kimi', name: 'Kimi', health: 'unavailable', sessions: 0 }] } });
    assert.deepEqual(m.kpis.map(entry => [entry.label, entry.value, entry.tone]), [['DISTRESS', '1', 'error'], ['PUSH FAIL', '2', 'error'], ['WATCHING', '1', 'neutral']]);
    const beacon = section(m, 'beacon');
    assert.equal(beacon.lit, true);
    assert.deepEqual(beacon.failedLanes.map(lane => [lane.project, lane.branch, lane.source]), [['/home/u/fresh', 'x', 'beacon'], ['/home/u/repo', 'main', 'both']]);
    assert.deepEqual(beacon.failedChecks.map(check => check.id), ['k1'], 'a later pass of the same run supersedes an older failure');
    const towers = section(m, 'watchtowers');
    assert.equal(towers.meta, 'this machine');
    assert.deepEqual(towers.healthCounts, { healthy: 1, empty: 0, degraded: 1, unavailable: 1 });
    assert.deepEqual(towers.providers.map(provider => provider.id), ['codex', 'claude']);
    assert.deepEqual(m.sections.map(entry => entry.key), ['beacon', 'roster', 'watchtowers']);

    const expiredBeacon = model('watchtower', { harborAvailable: true, harborRepos, failedPushState: null });
    assert.equal(kpi(expiredBeacon, 'failed-pushes').value, '1', 'a standing lane outlives the 25 s beacon');
    const missing = model('watchtower', { harborAvailable: false, failedPushState });
    assert.equal(kpi(missing, 'failed-pushes').value, '—');
    assert.equal(section(missing, 'beacon').lit, false);
    assert.equal(section(missing, 'watchtowers').available, false);
});

test('VillageDirector projection reads the real schema, bounded, with 25 s expiry', () => {
    const raw = {
        type: 'forge',
        label: 'Edit https://evil.example.com/path?token=abc',
        tier: 'busy',
        heat: 0.9,
        updatedAt: NOW - 100,
        counts: { occupied: 3, working: 2, waiting: 'x', errored: -1, ghost: 9 },
        recentTools: [
            { agentId: 'old', label: 'Edit', reason: 'modify-files', ts: NOW - 26_000 },
            { agentId: 'nots', label: 'Write', reason: 'modify-files' },
            ...Array.from({ length: 6 }, (_, index) => ({ agentId: `a${index}`, label: `Edit ${index}`, reason: 'modify-files', ts: NOW - 1000 + index })),
        ],
        center: { x: 1, y: 2 },
        recent: 'legacy',
    };
    const projected = projectBuildingDirectorSignal(raw, NOW);
    assert.deepEqual(Object.keys(projected).sort(), ['counts', 'label', 'recentTools', 'tier', 'type', 'updatedAt']);
    assert.deepEqual(projected.counts, { occupied: 3, working: 2, waiting: null, errored: null });
    assert.equal(projected.recentTools.length, 4);
    assert.deepEqual(projected.recentTools.map(entry => entry.agentId), ['a2', 'a3', 'a4', 'a5']);
    assert.equal(projected.label, 'Edit evil.example.com');
    assert.equal(projectBuildingDirectorSignal(null), null);
    assert.equal(projectBuildingDirectorSignal([1, 2]), null);
    assert.equal(model('forge', { external: raw }).director.counts.working, 2);
});

test('signatures carry targets, accents and anchors, not just text, and ignore ticking ages', () => {
    const agent = { id: 'a', name: 'A', status: 'waiting_on_user', awaitingSince: NOW - 5000 };
    const base = model('command', { agents: [agent] });
    assert.equal(model('command', { agents: [{ ...agent }] }).signature, base.signature, 'deterministic');
    const reanchored = model('command', { agents: [{ ...agent, awaitingSince: NOW - 4000 }] });
    assert.notEqual(reanchored.signature, base.signature, 'a wait anchor change re-renders');
    const renamedId = model('command', { agents: [{ ...agent, id: 'b' }] });
    assert.notEqual(renamedId.signature, base.signature, 'a new click target re-renders');

    const lanes = (branch) => model('harbor', { harborAvailable: true, harborRepos: [{ project: '/home/u/repo', branch, pendingCommits: 1 }] });
    const left = lanes('feature/very-long-branch-name-that-truncates-aaaa');
    const right = lanes('feature/very-long-branch-name-that-truncates-bbbb');
    const laneOf = m => section(m, 'harbor-quay').groups[0].lanes[0];
    assert.notEqual(laneOf(left).branch, laneOf(right).branch);
    assert.notEqual(section(left, 'harbor-quay').signature, section(right, 'harbor-quay').signature);

    const failing = now => buildBuildingPanelModel({ building: def('harbor'), now, harborAvailable: true, harborRepos: [{ project: '/home/u/repo', branch: 'main', failedPushes: 1, latestFailureAt: NOW - 1000 }] });
    assert.notEqual(section(failing(NOW), 'harbor-quay').groups[0].lanes[0].failureAgeText, section(failing(NOW + 60_000), 'harbor-quay').groups[0].lanes[0].failureAgeText);
    assert.equal(failing(NOW).signature, failing(NOW + 60_000).signature, 'a ticking age alone does not re-render');
});

test('IsometricRenderer.getBuildingPanelSnapshot projects plain data for one building', () => {
    const agentsById = new Map();
    const add = (agent) => agentsById.set(agent.id, agent);
    const bar = { id: 'bar', status: 'idle' };
    const lead = { id: 'lead', status: 'working', backgroundPending: { count: 1 } };
    const stand = { id: 'stand', status: 'idle' };
    const walk = { id: 'walk', status: 'idle' };
    const forgeWorker = { id: 'fw', status: 'working', targetBuildingType: 'forge' };
    const gone = { id: 'gone', status: 'idle', isDeparted: true };
    const child = { id: 'child', status: 'working', parentSessionId: 'lead' };
    const petitioner = { id: 'pet', status: 'waiting_on_user' };
    [bar, lead, stand, walk, forgeWorker, gone, child, petitioner].forEach(add);
    const seat = (id, occluder) => ({ id, occluder, building: 'tavern' });
    const sprites = new Map([
        ['bar', { visitRole: 'rest', moving: false, _seatedSeat: () => seat('tavern-bar-w', 'stool'), _holdsRestPlace: () => true }],
        ['lead', { visitRole: 'rest', moving: false, _seatedSeat: () => seat('tavern-yard-e', 'tavern'), _subagentWait: { pint: true, since: NOW - 7000 }, _holdsRestPlace: () => true }],
        ['stand', { visitRole: 'rest', moving: false, _restBuilding: 'tavern', _seatedSeat: () => null, _holdsRestPlace: () => true }],
        ['walk', { visitRole: 'rest', moving: true, _restBuilding: 'tavern', _seatedSeat: () => null, _holdsRestPlace: () => false }],
        ['fw', { moving: true, behavior: { currentIntent: { building: 'forge', reason: 'modify-files' }, state: 'traveling' } }],
        ['gone', { visitRole: 'rest', moving: false, _seatedSeat: () => seat('tavern-wall-w', 'tavern') }],
    ]);
    const reservations = new Map([
        ['r0', { id: 'r0', agentId: 'pet', buildingType: 'command-queue', queueIndex: 0, expiresAt: NOW + 5000 }],
        ['r1', { id: 'r1', agentId: 'walk', buildingType: 'rest-seat', restBuilding: 'tavern', slotId: 'seat:tavern-bar-e', expiresAt: NOW + 5000 }],
        ['r2', { id: 'r2', agentId: 'fw', buildingType: 'forge', queueIndex: 0, expiresAt: NOW + 5000 }],
        ['r3', { id: 'r3', agentId: 'fw', buildingType: 'forge', queueIndex: 3, expiresAt: NOW - 1 }],
    ]);
    const fake = {
        world: { agents: agentsById, buildings: new Map([['forge', { isAgentVisiting: () => false }], ['tavern', { isAgentVisiting: () => false }], ['command', { isAgentVisiting: agent => agent.id === 'pet' }]]) },
        agentSprites: sprites,
        visitTileAllocator: { reservations },
        relationshipState: { parentToChildren: new Map([['lead', new Set(['child'])]]), getSnapshot: () => ({ squads: [{ parentId: 'lead', name: 'Lead', out: 1, returned: 0 }] }) },
        landmarkActivity: { getForgeWorkload: now => ({ editCalls: 3, now }), getMineAssay: () => ({ sessions: 0 }) },
    };
    const snap = type => IsometricRenderer.prototype.getBuildingPanelSnapshot.call(fake, type, NOW);

    const tavern = snap('tavern');
    assert.equal(tavern.tavernPatrons.seatCapacity, 8);
    assert.deepEqual(tavern.tavernPatrons.seated.map(entry => [entry.agentId, entry.seatKind]), [['bar', 'bar'], ['lead', 'garden']]);
    assert.deepEqual(tavern.tavernPatrons.seated[1], { agentId: 'lead', seatId: 'tavern-yard-e', seatKind: 'garden', waitingOnCrew: true, crewWaitSince: NOW - 7000, crewOutCount: 1 });
    assert.deepEqual(tavern.tavernPatrons.standing.map(entry => entry.agentId), ['stand']);
    assert.deepEqual(tavern.tavernPatrons.inbound.map(entry => entry.agentId), ['walk']);
    assert.deepEqual(tavern.reservations.map(entry => [entry.agentId, entry.buildingType]), [['walk', 'rest-seat']]);
    assert.ok(tavern.behaviorByAgentId instanceof Map);
    assert.equal(tavern.squads.length, 0);

    const command = snap('command');
    assert.deepEqual(command.reservations.map(entry => [entry.agentId, entry.rank]), [['pet', 0]]);
    assert.deepEqual(command.occupants, ['pet'], 'occupants are plain agent ids');
    assert.equal(command.squads.length, 1);
    assert.equal(command.tavernPatrons, null);

    const forge = snap('forge');
    assert.deepEqual(forge.routeAgents, ['fw'], 'route agents are plain agent ids');
    assert.deepEqual(forge.reservations.map(entry => entry.id), ['r2'], 'expired reservations are dropped');
    assert.deepEqual(forge.forgeWorkload, { editCalls: 3, now: NOW });
    assert.deepEqual(forge.behaviorByAgentId.get('fw').currentIntent, { reason: 'modify-files', label: null, building: 'forge' });
    assert.equal(forge.mineAssay, null);
    assert.deepEqual(snap('mine').mineAssay, { sessions: 0 });

    const panel = buildBuildingPanelModel({ building: def('tavern'), now: NOW, agents: agentsById, ...tavern });
    assert.equal(panel.capacitySummary.text, nb('2_of_8_seated · 1_standing · 1_inbound'));
    const petition = buildBuildingPanelModel({ building: def('command'), now: NOW, agents: agentsById, ...command });
    assert.equal(petition.roster.entries.find(entry => entry.agentId === 'pet').badge, '#1');
});

// ─── Wave 4A: data truthfulness, contracts and performance ──────────────

function busyInput() {
    const agents = [
        { id: 'n', name: 'Needy', status: 'waiting_on_user', pendingTool: 'Bash', awaitingSince: NOW - 9000 },
        { id: 'e', name: 'Broke', status: 'errored' },
        { id: 'w', name: 'Writer', status: 'working', projectPath: '/r/a', currentTool: 'Edit', currentToolInput: { file_path: '/r/a/x.js' } },
    ];
    return { agents, occupants: agents, harborAvailable: true, harborRepos: harborRows(), tavernPatrons: { seated: [], standing: [], inbound: [] } };
}

test('every KPI label fits its strip: ≤ 9 chars in 3-up, ≤ 14 in 2-up', () => {
    for (const type of BUILDING_PANEL_TYPES) {
        for (const input of [{}, busyInput()]) {
            const m = model(type, input);
            const budget = m.kpiColumns === 2 ? 14 : 9;
            for (const item of m.kpis) assert.ok(item.label.length <= budget, `${type}: ${item.label}`);
        }
    }
    const watch = model('watchtower', { harborAvailable: true });
    assert.equal(kpi(watch, 'failed-pushes').label, 'PUSH FAIL');
    assert.equal(kpi(watch, 'failed-pushes').title, 'Recent and standing failed push lanes');
    assert.equal(kpi(model('watchtower'), 'failed-pushes').title, 'Harbor telemetry unavailable');
});

test('Token Mine separates an unavailable ledger, an active zero, unpriced and partial burn', () => {
    const unavailable = model('mine');
    assert.equal(kpi(unavailable, 'today').value, '—');
    assert.equal(kpi(unavailable, 'today').title, 'Spend ledger unavailable');

    const idleLedger = new SpendLedger({ agents: new Map() });
    const zero = model('mine', { spend: idleLedger });
    assert.deepEqual([kpi(zero, 'today').value, kpi(zero, 'today').tone, kpi(zero, 'today').unavailable], ['~$0.00', 'quiet', undefined]);
    assert.equal(kpi(zero, 'today').count, null);

    const priced = { id: 'p', name: 'Priced', provider: 'claude', projectPath: '/r/a', tokens: { input: 100, output: 0, cacheRead: 0, cacheCreate: 0 }, cost: 1 };
    const unpriced = { id: 'u', name: 'Unpriced', provider: 'kimi', projectPath: '/r/b', tokens: { input: 100, output: 0, cacheRead: 0, cacheCreate: 0 }, cost: null };
    const cacheOnly = { id: 'c', name: 'Cachey', provider: 'kimi', projectPath: '/r/b', tokens: { input: 0, output: 0, cacheRead: 100, cacheCreate: 0 }, cost: null };
    const world = { agents: new Map([[unpriced.id, unpriced], [cacheOnly.id, cacheOnly]]) };
    const ledger = new SpendLedger(world);
    ledger.sample(NOW - 200_000);
    unpriced.tokens.input += 4_000;
    cacheOnly.tokens.cacheRead += 9_000;
    ledger.sample(NOW - 150_000);
    unpriced.tokens.input += 1_000;
    ledger.sample(NOW - 1_000);
    const dark = model('mine', { spend: ledger });
    const today = kpi(dark, 'today');
    assert.equal(today.value, '—', 'unpriced burn is never ~$0.00');
    assert.equal(today.subtitle, '5.0K new tokens observed; cost unavailable');
    assert.equal(today.title, today.subtitle);
    const burn = kpi(dark, 'burn');
    assert.equal(burn.value, '—');
    assert.match(burn.title, /\/h \(cost unavailable\)$/);
    const breakdown = section(dark, 'mine-breakdown');
    assert.deepEqual(breakdown.todaySummary, { tokens: 5_000, cacheRead: 9_000, tokensText: '5.0K new', cacheText: '9.0K cache', costState: 'unavailable' });
    const sessions = section(dark, 'mine-sessions').entries;
    const cacheRow = sessions.find(row => row.key === 'c');
    assert.deepEqual([cacheRow.tokensText, cacheRow.cacheText, cacheRow.costText, cacheRow.unavailable, cacheRow.costState], ['', '9.0K cache', '—', true, 'unavailable']);
    assert.equal(breakdown.providers[0].costText, '—');

    world.agents.set(priced.id, priced);
    ledger.sample(NOW - 900);
    priced.tokens.input += 500;
    priced.cost += 0.25;
    ledger.sample(NOW - 800);
    const partial = model('mine', { spend: ledger });
    assert.equal(kpi(partial, 'today').value, '~$0.250+');
    assert.match(kpi(partial, 'today').title, /partial cost coverage/);
    assert.equal(section(partial, 'mine-breakdown').projects.find(row => row.key === '/r/a').costText, '~$0.250');

    const quiet = model('mine', { mineAssay: { project: '/r/a', sessions: 0, tokens: { covered: 0 }, cost: { usd: null, covered: 0 } } });
    const assay = section(quiet, 'mine-assay');
    assert.deepEqual([assay.empty, assay.emptyText, assay.project], [true, 'No active sessions.', '/r/a']);
    assert.ok(!everyString(assay).some(text => /input unknown|insufficient coverage|0\/0/.test(text)));
});

test('Mine BURN / HR keeps a null count, so float jitter never churns the KPI signature', () => {
    const spend = rate => ({ today: { tokens: 1, cacheRead: 0, cost: 0.01 }, burnRate: { tokensPerHour: 100, costPerHour: rate } });
    const a = model('mine', { spend: spend(4.1000001) });
    const b = model('mine', { spend: spend(4.1000002) });
    assert.equal(kpi(a, 'burn').count, null);
    assert.equal(a.kpiSignature, b.kpiSignature);
    assert.equal(kpi(model('mine', { spend: { ...spend(2), burnRate: { tokensPerHour: 1, costPerHour: 2, costState: 'partial' } } }), 'burn').value, '~$2.00/h+');
});

test('Archive and Forge benches read live tool inputs, strip parameter prefixes, and separate repositories', () => {
    const agents = [
        { id: 'r', name: 'Reader', status: 'working', projectPath: '/r/a', currentTool: 'Read', currentToolInput: 'file_path=README.md' },
        { id: 'w', name: 'Writer', status: 'working', projectPath: '/r/a', currentTool: 'Edit', currentToolInput: { file_path: '/r/a/src/index.js' }, workingSet: [{ path: 'src/index.js', op: 'write', at: NOW - 10 }] },
        { id: 'w2', name: 'Other', status: 'working', projectPath: '/r/b', currentTool: 'Write', currentToolInput: { file_path: '/r/b/src/index.js' } },
        { id: 'grep', name: 'Grepper', status: 'working', projectPath: '/r/a', currentTool: 'Grep', currentToolInput: { pattern: 'x', path: 'src/' } },
    ];
    const archive = model('archive', { agents, occupants: agents });
    assert.equal(archive.roster.entries.find(entry => entry.agentId === 'r').detail, 'read README.md');
    assert.deepEqual(section(archive, 'archive-files').entries.map(entry => [entry.path, entry.project]), [['README.md', '/r/a']], 'searches add no file');
    const forge = model('forge', { agents, occupants: agents });
    const anvil = section(forge, 'forge-anvil').entries;
    assert.equal(anvil.length, 2, 'the same relative path in two repositories is two files');
    assert.deepEqual(anvil.map(entry => entry.key).sort(), ['/r/a\u0000src/index.js', '/r/b\u0000src/index.js']);
    for (const entry of anvil) {
        assert.equal(entry.shortPath, 'src/index.js');
        assert.equal(entry.disambiguateProject, true);
        assert.ok(entry.projectName);
        assert.equal(entry.active, true);
    }
    assert.deepEqual(anvil.find(entry => entry.project === '/r/a').writers.map(ref => ref.agentId), ['w'], 'live input deduplicates with the working set');

    const quietReaders = [{ id: 'q', status: 'working', projectPath: '/r/a', currentTool: 'Grep', currentToolInput: { pattern: 'x' } }];
    assert.equal(section(model('archive', { agents: quietReaders, occupants: quietReaders }), 'archive-files').emptyText, 'No file paths reported by readers yet.');
    assert.equal(section(model('archive'), 'archive-files').emptyText, 'No reads observed.');
});

test('Forge OVERLAPS always equals the anvil overlap tiles and names a read-write peer', () => {
    const collision = { path: 'src/shared.js', project: '/r/a', kind: 'read-write', overlapKind: 'concurrent', agents: ['w', 'reader'] };
    const agents = [
        { id: 'w', name: 'Writer', status: 'working', projectPath: '/r/a', currentTool: 'Edit', currentToolInput: { file_path: '/r/a/src/shared.js' }, collisions: [collision] },
        { id: 'reader', name: 'Reader', status: 'working', projectPath: '/r/a', currentTool: 'Read', currentToolInput: { file_path: '/r/a/src/shared.js' }, collisions: [collision] },
        // A collision on a path never on the anvil cannot inflate the KPI.
        { id: 'x', name: 'Ghost', status: 'working', projectPath: '/r/a', currentTool: 'Edit', currentToolInput: { file_path: '/r/a/b.js' }, collisions: [{ path: 'elsewhere.js', project: '/r/a', kind: 'read-write', agents: ['x', 'y'] }] },
    ];
    const m = model('forge', { agents, occupants: agents.filter(agent => agent.id !== 'reader') });
    const anvil = section(m, 'forge-anvil').entries;
    assert.equal(kpi(m, 'overlaps').value, String(anvil.filter(entry => entry.overlap).length));
    assert.equal(kpi(m, 'overlaps').value, '1');
    const tile = anvil[0];
    assert.deepEqual(tile.overlap, { path: 'src/shared.js', kind: 'read-write', overlapKind: 'concurrent' });
    assert.deepEqual(tile.writers.map(ref => ref.agentId), ['w', 'reader']);
    assert.deepEqual(tile.peers.map(ref => ref.agentId), ['reader', 'w']);
});

test('Forge names a file written in two worktrees in each checkout, without counting it as an overlap', () => {
    const collisions = [{ path: 'src/shared.js', project: '/r/a', kind: 'write-write-worktree', overlapKind: 'recent', agents: ['main', 'linked'] }];
    const writer = (id, projectPath, path, extra = {}) => ({
        id, name: id, status: 'working', projectPath, worktree: { path: projectPath }, workingSet: [{ path, op: 'write', at: NOW - 100 }], collisions, ...extra,
    });
    // The second session works in a subdirectory of its checkout.
    const agents = [writer('main', '/r/a', 'src/shared.js'), writer('linked', '/r/a-wt/src', 'shared.js', { worktree: { path: '/r/a-wt' } })];
    const m = model('forge', { agents, occupants: agents });
    const anvil = section(m, 'forge-anvil').entries;
    assert.deepEqual(anvil.map(entry => [entry.project, entry.overlap?.kind]).sort(), [['/r/a', 'write-write-worktree'], ['/r/a-wt/src', 'write-write-worktree']]);
    for (const entry of anvil) assert.deepEqual(entry.peers.map(ref => ref.agentId), ['linked', 'main']);
    assert.equal(kpi(m, 'overlaps').value, '0');

    // A real overlap on the same file wins, whichever comes first.
    const clash = { ...collisions[0], kind: 'write-write', overlapKind: 'concurrent' };
    for (const both of [[collisions[0], clash], [clash, collisions[0]]]) {
        const mixed = model('forge', { agents: [{ ...agents[0], collisions: both }], occupants: agents });
        assert.equal(section(mixed, 'forge-anvil').entries[0].overlap.kind, 'write-write');
        assert.equal(kpi(mixed, 'overlaps').value, '1');
    }
});

test('Portal counts working calls only, groups full hosts, and never counts a missing host', () => {
    const left = `${'a'.repeat(30)}-left-${'b'.repeat(30)}.example.com`;
    const right = `${'a'.repeat(30)}-right-${'b'.repeat(30)}.example.com`;
    const agents = [
        { id: 'l', status: 'working', currentTool: 'WebFetch', currentToolInput: { url: `https://${left}/x` } },
        { id: 'r', status: 'working', currentTool: 'WebFetch', currentToolInput: { url: `https://${right}/x` } },
        { id: 'n1', status: 'working', currentTool: 'browser_navigate', currentToolInput: {} },
        { id: 'n2', status: 'working', currentTool: 'browser_navigate', currentToolInput: {} },
        { id: 'n3', status: 'working', currentTool: 'browser_navigate', currentToolInput: {} },
        { id: 'idle', status: 'idle', currentTool: 'WebFetch', currentToolInput: { url: 'https://stale.example.com' } },
    ];
    const m = model('portal', { agents });
    assert.equal(kpi(m, 'calls').value, '5', 'an idle session holding a tool is not a call');
    assert.equal(kpi(m, 'hosts').value, '2');
    assert.match(kpi(m, 'hosts').title, /3 calls reported no host/);
    const hosts = section(m, 'portal-hosts').entries;
    assert.equal(hosts.length, 3, 'two long hosts never merge under one truncation');
    assert.deepEqual(hosts.at(-1), { key: '__unknown__', host: 'no host reported', unknown: true, count: 3, agents: hosts.at(-1).agents });
    assert.ok(hosts.slice(0, 2).every(entry => !entry.unknown), 'known hosts sort first despite fewer calls');
});

test('idle sessions holding a tool are not reading, searching or watching', () => {
    const idle = [
        { id: 'a', status: 'idle', currentTool: 'Read', currentToolInput: { file_path: 'docs/a.md' } },
        { id: 'b', status: 'completed', currentTool: 'Grep', currentToolInput: { pattern: 'x' } },
        { id: 'c', status: 'idle', currentTool: 'Bash', currentToolInput: 'gh run watch 1' },
    ];
    const archive = model('archive', { agents: idle });
    assert.deepEqual([kpi(archive, 'reading').value, kpi(archive, 'searches').value], ['0', '0']);
    assert.equal(kpi(model('watchtower', { agents: idle }), 'watching').value, '0');
});

test('row icons: pending tool on an operator wait, none when idle, and the Mine visit wins over an unrelated edit', () => {
    const agents = [
        { id: 'ask', name: 'Asker', status: 'waiting_on_user', waitReason: 'approval', pendingTool: 'Bash', awaitingSince: NOW - 1000 },
        { id: 'rest', name: 'Rester', status: 'idle' },
        { id: 'miner', name: 'Miner', status: 'working', projectPath: '/r/a', currentTool: 'Edit', currentToolInput: { file_path: 'other.js' } },
    ];
    const command = model('command', { agents, occupants: agents.slice(0, 2) });
    const byId = Object.fromEntries(command.roster.entries.map(entry => [entry.agentId, entry]));
    assert.equal(byId.ask.category, 'exec');
    assert.equal(byId.rest.category, null);
    assert.equal(section(command, 'longest-waiting').entries[0].category, 'exec');

    const mine = model('mine', {
        agents,
        occupants: [agents[2]],
        behaviorByAgentId: new Map([['miner', { currentIntent: { reason: 'cash-out', label: 'Token assay', building: 'mine' } }]]),
    });
    const miner = mine.roster.entries.find(entry => entry.agentId === 'miner');
    assert.equal(miner.detail, 'cashing out tokens');
    assert.equal(miner.category, null);
    const forge = model('forge', { agents, occupants: [agents[2]], behaviorByAgentId: new Map([['miner', { currentIntent: { reason: 'cash-out', building: 'mine' } }]]) });
    assert.equal(forge.roster.entries[0].detail, 'edit other.js', 'at the Forge the edit is the reason');
});

test('failed checks: runs never erase each other, and pending never clears a failure', () => {
    const at = offset => NOW - offset;
    const agents = [{ id: 'ci', name: 'CI', status: 'idle', gitEvents: [
        { id: 'f1', type: 'checks', outcome: 'fail', project: '/r/a', runId: '1', ts: at(50_000) },
        { id: 'p2', type: 'checks', outcome: 'pass', project: '/r/a', runId: '2', ts: at(40_000) },
        { id: 'f3', type: 'checks', outcome: 'fail', project: '/r/a', pr: 7, ts: at(30_000) },
        { id: 'q3', type: 'checks', outcome: 'pending', project: '/r/a', pr: 7, ts: at(20_000) },
        { id: 'f4', type: 'checks', outcome: 'fail', project: '/r/a', commandHash: 'h', ts: at(15_000) },
        { id: 'p4', type: 'checks', outcome: 'pass', project: '/r/a', commandHash: 'h', ts: at(10_000) },
        { id: 'u5', type: 'checks', outcome: 'fail', project: '/r/a', ts: at(9_000) },
        { id: 'u6', type: 'checks', outcome: 'pass', project: '/r/a', ts: at(8_000) },
    ] }];
    const beacon = section(model('watchtower', { agents }), 'beacon');
    assert.deepEqual(beacon.failedChecks.map(check => check.id), ['u5', 'f3', 'f1']);
    assert.equal(beacon.emptyText, 'Beacon dark — recent failed checks below.');
});

test('Lighthouse folds HEAD branches, caps its lists, and waits honestly for providers', () => {
    const harborRepos = [{ project: '/r/a', branch: '', pendingCommits: 0, failedPushes: 1, latestFailureAt: NOW - 5000 }];
    const failedPushState = { repos: [{ project: '/r/a', branch: 'HEAD', failedPushes: 1 }, { project: '/r/b', branch: 'refs/heads/main', failedPushes: 1 }] };
    const errored = Array.from({ length: 100 }, (_, index) => ({ id: `e${index}`, status: 'errored' }));
    const m = model('watchtower', { agents: errored, harborAvailable: true, harborRepos, failedPushState, villageState: { providersKnown: false, providers: [] } });
    const beacon = section(m, 'beacon');
    assert.deepEqual(beacon.failedLanes.map(lane => [lane.project, lane.branch, lane.source]), [['/r/a', '', 'both'], ['/r/b', 'main', 'beacon']]);
    assert.equal(beacon.visibleDistressed.length, BUILDING_ROSTER_VISIBLE_LIMIT);
    assert.equal(beacon.overflowDistressed.length, 100 - BUILDING_ROSTER_VISIBLE_LIMIT);
    assert.equal(beacon.hiddenDistressed, 100 - BUILDING_ROSTER_VISIBLE_LIMIT);
    assert.equal(beacon.visibleFailedLanes.length, 2);
    assert.equal(kpi(m, 'distress').targetName, 'e0');
    const towers = section(m, 'watchtowers');
    assert.deepEqual([towers.providersKnown, towers.emptyText], [false, 'Waiting for provider telemetry.']);
    assert.equal(section(model('watchtower', { villageState: { providers: [] } }), 'watchtowers').providersKnown, true);
    assert.equal(section(model('watchtower'), 'watchtowers').providersKnown, false);

    const dark = model('watchtower', { harborPendingAvailable: true, harborFailedAvailable: false, harborRepos: [] });
    assert.equal(kpi(dark, 'failed-pushes').value, '—');
    assert.equal(section(dark, 'beacon').emptyText, 'Beacon dark — no errors or limits; Harbor telemetry unavailable.');
});

test('Harbor reads pending and failed telemetry independently, and the same sha in two repos is two shipments', () => {
    const rows = [{ project: '/r/a', branch: 'main', pendingCommits: 2 }];
    const failedOnly = model('harbor', { harborPendingAvailable: true, harborFailedAvailable: false, harborRepos: rows });
    assert.deepEqual(failedOnly.kpis.map(entry => entry.value), ['2', '1', '—']);
    assert.equal(section(failedOnly, 'harbor-quay').groups.length, 1, 'pending lanes stay visible');
    const pendingGone = model('harbor', { harborPendingAvailable: false, harborFailedAvailable: true, harborRepos: rows });
    assert.equal(section(pendingGone, 'harbor-quay').emptyText, 'Harbor telemetry unavailable.');
    assert.equal(model('harbor', { harborAvailable: true, harborRepos: rows }).kpis[2].value, '0', 'the legacy flag drives both');

    const commit = project => ({ id: `c-${project}`, type: 'commit', sha: 'abcdef1234', project, branch: 'main', ts: NOW - 5000, message: 'Same sha' });
    const agents = [{ id: 'a', status: 'idle', gitEvents: [commit('/r/a'), commit('/r/b')] }];
    const events = section(model('harbor', { agents, harborAvailable: true, harborRepos: [] }), 'harbor-events').entries;
    assert.deepEqual(events.map(entry => entry.project).sort(), ['/r/a', '/r/b']);
});

test('Task Board orders plans by the canvas plan clock and carries the repo accent', () => {
    const todos = [{ subject: 'x', status: 'pending' }];
    const agents = [
        { id: 'old', name: 'Old', status: 'working', projectPath: '/r/a', todos, lastSessionActivity: NOW },
        { id: 'new', name: 'New', status: 'working', projectPath: '/r/b', todos, lastSessionActivity: NOW - 9000 },
    ];
    const byActivity = section(model('taskboard', { agents }), 'taskboard-plans').entries.map(plan => plan.agentId);
    assert.deepEqual(byActivity, ['old', 'new']);
    const clock = new Map([['new', NOW], ['old', NOW - 60_000]]);
    const plans = section(model('taskboard', { agents, snapshot: { todosUpdatedAt: clock } }), 'taskboard-plans').entries;
    assert.deepEqual(plans.map(plan => plan.agentId), ['new', 'old']);
    assert.deepEqual(section(model('taskboard', { agents, todosUpdatedAt: { new: NOW, old: 1 } }), 'taskboard-plans').entries.map(plan => plan.agentId), ['new', 'old']);
    assert.equal(typeof plans[0].accent, 'string');
});

test('Tavern LONGEST reads 0 ms in normal ink and a ticking clock never churns its KPI', () => {
    const agents = [{ id: 'bar', status: 'idle', statusSince: NOW }];
    const patrons = { seated: [{ agentId: 'bar', seatKind: 'bar' }], standing: [], inbound: [] };
    const at = now => buildBuildingPanelModel({ building: def('tavern'), now, agents, tavernPatrons: patrons });
    const longest = kpi(at(NOW), 'longest');
    assert.deepEqual([longest.value, longest.tone, longest.count, longest.anchor], ['<1m', 'neutral', null, NOW]);
    assert.equal(at(NOW).kpiSignature, at(NOW + 30_000).kpiSignature);
    assert.equal(at(NOW).signature, at(NOW + 30_000).signature);
    assert.equal(kpi(model('tavern'), 'longest').tone, 'quiet');
});

test('Tavern and Command empty states and the roster inbound count tell the truth', () => {
    const busy = [{ id: 'w', status: 'working', currentTool: 'Edit' }, { id: 'q', status: 'waiting' }];
    assert.equal(model('tavern', { agents: busy }).roster.emptyText, 'Tables are empty — nobody is idle.');
    assert.equal(model('tavern', { agents: [busy[0]] }).roster.emptyText, 'Tables are empty — all 1 villagers are working.');
    assert.equal(model('command').roster.emptyText, 'Nobody in the hall — no orchestration calls in flight.');

    const agents = [{ id: 'r1', status: 'working' }, { id: 'r2', status: 'working' }];
    const forge = model('forge', { agents, reservations: [{ agentId: 'r1', buildingType: 'forge', queueIndex: 0 }, { agentId: 'r2', buildingType: 'forge', queueIndex: 0 }] });
    assert.equal(forge.roster.entries.filter(entry => entry.tag === 'inbound').length, 2);
    assert.equal(forge.capacitySummary.inbound, 2, 'reservation-only arrivals count as inbound');
});

test('Command crews are capped and clickable KPIs name their target', () => {
    const agents = Array.from({ length: 9 }, (_, index) => ({ id: `t${index}`, name: `T${index}`, status: 'working', teamName: `team-${index}` }));
    agents.push({ id: 'needy', name: 'Needy Name', status: 'waiting_on_user', awaitingSince: NOW - 1 });
    const m = model('command', { agents, squads: [{ parentId: 't0', out: 1, returned: 0 }] });
    const crews = section(m, 'crews');
    assert.equal(crews.visible.length, BUILDING_ROSTER_VISIBLE_LIMIT);
    assert.equal(crews.hiddenCount, 10 - BUILDING_ROSTER_VISIBLE_LIMIT);
    assert.deepEqual(crews.visible[0], { ...crews.squads[0], kind: 'squad', key: 'squad:t0' });
    assert.equal(kpi(m, 'needs-you').targetName, 'Needy Name');
    assert.equal(kpi(m, 'errors').targetName, null);
});

test('the renderer snapshot holds plain ids and never labels a departing agent inbound', () => {
    const agentsById = new Map([
        ['done', { id: 'done', status: 'idle', targetBuildingType: 'forge' }],
        ['walk', { id: 'walk', status: 'working', targetBuildingType: 'forge' }],
        ['away', { id: 'away', status: 'working', targetBuildingType: 'archive' }],
        ['snap', { id: 'snap', status: 'working' }],
    ]);
    const sprites = new Map([
        ['done', { moving: true, _lastBuildingType: 'forge' }],
        ['walk', { moving: true }],
        ['away', { moving: true, _lastBuildingType: 'forge' }],
        ['snap', { moving: true, _lastIntentSnapshot: { building: 'forge', reason: 'modify-files' } }],
    ]);
    const fake = {
        world: { agents: agentsById, buildings: new Map([['forge', { isAgentVisiting: () => false }], ['taskboard', { isAgentVisiting: () => false }]]) },
        agentSprites: sprites,
        visitTileAllocator: { reservations: new Map() },
        buildingRenderer: { _taskboardBoardModel: { todosUpdatedAt: new Map([['walk', NOW]]) } },
    };
    const forge = IsometricRenderer.prototype.getBuildingPanelSnapshot.call(fake, 'forge', NOW);
    assert.deepEqual(forge.routeAgents, ['walk', 'snap']);
    assert.ok(forge.routeAgents.every(id => typeof id === 'string'));
    assert.deepEqual(forge.behaviorByAgentId.get('snap').currentIntent, { reason: 'modify-files', label: null, building: 'forge' }, 'route and behavior share one intent');
    assert.equal(forge.todosUpdatedAt, null);
    const board = IsometricRenderer.prototype.getBuildingPanelSnapshot.call(fake, 'taskboard', NOW);
    assert.deepEqual([...board.todosUpdatedAt], [['walk', NOW]]);
    assert.notEqual(board.todosUpdatedAt, fake.buildingRenderer._taskboardBoardModel.todosUpdatedAt, 'a copy, not the live clock');

    const panel = buildBuildingPanelModel({ building: def('forge'), now: NOW, agents: agentsById, ...forge });
    assert.deepEqual(panel.roster.entries.filter(entry => entry.tag === 'inbound').map(entry => entry.agentId).sort(), ['snap', 'walk']);
    const legacy = buildBuildingPanelModel({ building: def('forge'), now: NOW, agents: agentsById, routeAgents: [{ id: 'walk' }, 'snap', 'ghost'] });
    assert.deepEqual(legacy.roster.entries.filter(entry => entry.tag === 'inbound').map(entry => entry.agentId).sort(), ['snap', 'walk']);
});

test('100 agents × 16 files build fast with bounded signatures', () => {
    const agents = Array.from({ length: 100 }, (_, index) => ({
        id: `a${index}`,
        name: `Agent ${index}`,
        status: 'working',
        projectPath: `/r/p${index % 5}`,
        currentTool: 'Edit',
        currentToolInput: { file_path: `/r/p${index % 5}/src/f${index}.js` },
        workingSet: Array.from({ length: 16 }, (_, file) => ({ path: `src/file-${index}-${file}.js`, op: 'write', at: NOW - file })),
        collisions: [{ path: `src/file-${index}-0.js`, project: `/r/p${index % 5}`, kind: 'write-write', overlapKind: 'concurrent', agents: [`a${index}`, `a${(index + 1) % 100}`] }],
    }));
    const input = { building: def('forge'), now: NOW, agents, occupants: agents.map(agent => agent.id) };
    buildBuildingPanelModel(input);
    const started = performance.now();
    const m = buildBuildingPanelModel(input);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 250, `built in ${elapsed.toFixed(1)} ms`);
    assert.equal(section(m, 'forge-anvil').entries.length, 1700);
    for (const entry of m.sections) assert.ok(entry.signature.length < 32, entry.key);
    assert.ok(m.signature.length < 4000, String(m.signature.length));
    assert.equal(buildBuildingPanelModel(input).signature, m.signature);
});
