// Synthetic before/after measurements. Timings are observations, never pass/fail gates.
// node scripts/smoke/nfs-benchmark.mjs [--only=probe,...] [--json] [--out=report.json]
import { realpathSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createWsTransport } from '../../claudeville/server/wsTransport.js';
import gitEvents from '../../claudeville/adapters/gitEvents.js';
import { HookOverlay } from '../../claudeville/adapters/hooks.js';
import { AgentManager } from '../../claudeville/src/application/AgentManager.js';
import { GeneratedNameStore } from '../../claudeville/src/application/GeneratedNameStore.js';
import { OutcomeTracker } from '../../claudeville/src/application/OutcomeSignals.js';
import { RelationshipAffinityService } from '../../claudeville/src/application/RelationshipAffinityService.js';
import { BUILDING_DEFS } from '../../claudeville/src/config/buildings.js';
import { MAP_SIZE } from '../../claudeville/src/config/constants.js';
import { Agent } from '../../claudeville/src/domain/entities/Agent.js';
import { Building } from '../../claudeville/src/domain/entities/Building.js';
import { World } from '../../claudeville/src/domain/entities/World.js';
import { eventBus } from '../../claudeville/src/domain/events/DomainEvent.js';
import { EVENTS } from '../../claudeville/src/domain/events/eventNames.js';
import { resolveAgentStatus } from '../../claudeville/src/domain/services/StatusResolver.js';
import { repoDisplayName, setHarborRepos } from '../../claudeville/src/presentation/shared/RepoColor.js';
import { AgentPaletteLutTable, paletteIdentity } from '../../claudeville/src/presentation/character-mode/AgentLayerRecords.js';
import { AgentSprite } from '../../claudeville/src/presentation/character-mode/AgentSprite.js';
import { layoutAttentionPlates } from '../../claudeville/src/presentation/character-mode/AttentionPlates.js';
import { Camera } from '../../claudeville/src/presentation/character-mode/Camera.js';
import { poolReceiverMask, releasePoolReceiverMask } from '../../claudeville/src/presentation/character-mode/CanvasPoolMask.js';
import { drawFamilyTethers } from '../../claudeville/src/presentation/character-mode/CouncilRing.js';
import { buildDockSquadLayout } from '../../claudeville/src/presentation/character-mode/HarborLayout.js';
import { reduceHarborTrafficState } from '../../claudeville/src/presentation/character-mode/HarborState.js';
import { Pathfinder } from '../../claudeville/src/presentation/character-mode/Pathfinder.js';
import { VisitTileAllocator } from '../../claudeville/src/presentation/character-mode/VisitTileAllocator.js';
import { createPostFxLadder, POST_FX_LEVELS } from '../../claudeville/src/presentation/character-mode/postfx/PostFxLadder.js';

const NOW = 1_800_000_000_000;
const rows = (length, make) => Array.from({ length }, (_, i) => make(i));
const elapsed = start => Number((performance.now() - start).toFixed(2));

async function withGlobal(key, value, run) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    try {
        return await run();
    } finally {
        if (previous) Object.defineProperty(globalThis, key, previous);
        else delete globalThis[key];
    }
}

function storage() {
    const values = new Map();
    const keys = [];
    return {
        reads: 0,
        get length() { return values.size; },
        key(index) { return keys[index] ?? null; },
        getItem(key) { this.reads++; return values.get(key) ?? null; },
        setItem(key, value) {
            if (!values.has(key)) keys.push(key);
            values.set(key, String(value));
        },
        removeItem(key) {
            if (values.delete(key)) keys.splice(keys.indexOf(key), 1);
        },
    };
}

function context2d() {
    return {
        save() {}, restore() {}, fillRect() {}, clearRect() {}, drawImage() {}, setTransform() {},
        measureText(text) { return { width: text.length * 8 }; },
    };
}

const probes = {
    ws_backpressure_1mb() {
        const transport = createWsTransport({ onLastWebSocketClient() {}, recordSkippedWrite() {} });
        const socket = {
            writable: true, writableLength: 0,
            write(frame) { this.writableLength += frame.length; return false; },
            once() {}, // No drain between broadcasts.
            end() { this.writable = false; },
            destroy() { this.destroyed = true; },
        };
        transport.wsClients.add(socket);
        const message = { type: 'update', payload: 'x'.repeat(1024 * 1024 + 1) };
        for (let i = 1; i <= 3; i++) {
            transport.wsBroadcast(message);
            if (!transport.wsClients.has(socket) || !socket.writable || socket.destroyed) {
                return { closed: true, closedAt: i };
            }
        }
        return { closed: false, closedAt: null };
    },

    git_shell_parser_spaces() {
        // Keep the padded non-ref line inside the output so outer trimming cannot remove it.
        const output = 'To example\n' + ' '.repeat(16_000) + 'noise\n   abc1234..def5678 main -> main';
        const start = performance.now();
        const events = gitEvents.parseGitEventsFromCommand('git push origin main', { output, exitCode: 0, timestamp: NOW });
        return { ms: elapsed(start), pushes: events.filter(event => event.type === 'push').length };
    },

    hooks_approval_retention() {
        const hooks = new HookOverlay({ now: () => NOW });
        const approvals = rows(20, i => `session-${i}`);
        for (let i = 0; i < 300; i++) {
            hooks.ingest({
                provider: 'claude', sessionId: `session-${i}`, ts: NOW,
                kind: i < approvals.length ? 'PermissionRequest' : 'SessionStart',
            });
        }
        const survived = approvals.filter(id => {
            const entry = hooks.overlayFor(id, NOW, 'claude');
            return entry && resolveAgentStatus(entry, { now: NOW }) === 'waiting_on_user';
        }).length;
        return { survived, expected: approvals.length };
    },

    async relationship_affinity_500() {
        const agents = rows(500, i => ({
            id: `agent-${i}`, provider: 'claude', projectPath: '/shared', status: 'working',
        }));
        const updates = agents.map(agent => ({
            ...agent, gitEvents: [{ id: `commit-${agent.id}`, type: 'commit', success: true }],
        }));
        // Store-less signal mode exercises roster admission without IndexedDB or preload I/O.
        const service = new RelationshipAffinityService();
        service._accepting = true;
        try {
            let start = performance.now();
            eventBus.runBatch(() => agents.forEach(agent => service._handleAgentSeen(agent)));
            const bootMs = elapsed(start);
            start = performance.now();
            eventBus.runBatch(() => updates.forEach(agent => service._handleAgentSeen(agent)));
            return { bootMs, updateMs: elapsed(start), pairs: service.getSnapshot().size };
        } finally {
            await service.stop();
        }
    },

    generated_name_store_500() {
        const world = new World();
        const store = new GeneratedNameStore(world, () => NOW);
        // A returning browser already has a full store of names from other sessions.
        for (let i = 0; i < 512; i++) store.remember(`old-${i}`, `Old ${i}`);
        const agents = rows(500, i => new Agent({ id: `arrival-${i}`, provider: 'claude' }));
        const reads = localStorage.reads;
        const start = performance.now();
        for (const agent of agents) {
            store.assign(agent);
            world.agents.set(agent.id, agent);
        }
        return { ms: elapsed(start), getItem: localStorage.reads - reads };
    },

    repo_color_500() {
        const owner = {};
        const repos = rows(500, i => `/work/repo-${i}`);
        setHarborRepos(owner, repos);
        try {
            const start = performance.now();
            let labels = 0;
            for (const repo of repos) {
                for (let file = 0; file < 16; file++) if (repoDisplayName(repo)) labels++;
            }
            return { ms: elapsed(start), labels };
        } finally {
            setHarborRepos(owner, []);
        }
    },

    outcome_signals_300() {
        const tracker = new OutcomeTracker({ now: () => NOW });
        const agents = rows(300, i => ({ id: `turn-${i}`, status: 'working', turnStartedAt: NOW - 60_000 }));
        tracker.prime(agents);
        const detected = agents.filter(agent => tracker.updated({
            ...agent, status: 'idle', lastTurnDurationMs: 60_000,
        }).some(fact => fact.kind === 'turnDone')).length;
        return { detected, expected: agents.length };
    },

    verified_outcomes_600() {
        const manager = new AgentManager(new World(), null, { clock: () => NOW });
        let emitted = 0;
        const off = eventBus.on(EVENTS.OUTCOME_VERIFIED, () => emitted++);
        // Reconstruct fresh arrays as two successive full snapshots would.
        const replay = () => manager.handleWebSocketMessage({
            sessions: rows(600, i => ({
                provider: 'git', agentType: 'repository', sessionId: `git-${i}`, project: `/repo-${i}`,
                gitEvents: [{ id: `commit-${i}`, type: 'commit', success: true, timestamp: NOW }],
            })),
        });
        try {
            replay();
            const initial = emitted;
            replay();
            return { initial, duplicates: emitted - initial };
        } finally {
            off();
            manager.stop();
        }
    },

    harbor_100_branches() {
        const commits = rows(100, i => ({
            id: `commit-${i}`, type: 'commit', project: '/harbor', branch: `branch-${i}`,
            sha: (0x1000000 + i).toString(16), timestamp: NOW - i, success: true,
        }));
        let start = performance.now();
        const state = reduceHarborTrafficState({}, commits, { now: NOW });
        const layout = buildDockSquadLayout(state);
        const initialMs = elapsed(start);
        start = performance.now();
        const next = reduceHarborTrafficState(state, [], { now: NOW + 10_000 });
        buildDockSquadLayout(next);
        return { initialMs, maintenanceMs: elapsed(start), ships: layout.byShipId.size };
    },

    visit_allocator_500() {
        const buildings = new Map(BUILDING_DEFS.map(def => [def.type, new Building(def)]));
        // A finite walkable district around the Forge exhausts the overflow ring.
        const grid = new Uint8Array(MAP_SIZE * MAP_SIZE);
        for (let y = 16; y < 36; y++) grid.fill(1, y * MAP_SIZE + 16, y * MAP_SIZE + 36);
        const agentSprites = rows(500, i => ({
            agent: { id: `worker-${i}`, status: 'working', currentTool: 'Edit' }, x: 20, y: 300,
        }));
        const allocator = new VisitTileAllocator();
        allocator.updateContext({ buildings, agentSprites, pathfinder: new Pathfinder(grid) });
        const requests = agentSprites.map(sprite => ({
            sprite, agent: sprite.agent, intent: { source: 'tool', building: 'forge' },
        }));
        try {
            let start = performance.now();
            const slots = allocator.allocateBuildingBatch('forge', requests, { now: NOW });
            const initialMs = elapsed(start);
            const retry = requests.filter((_, i) => !slots[i]);
            start = performance.now();
            allocator.allocateBuildingBatch('forge', retry, { now: NOW + 16 });
            return { initialMs, retryMs: elapsed(start), retried: retry.length };
        } finally {
            allocator.dispose();
        }
    },

    council_tethers_200() {
        const children = rows(200, i => `child-${i}`);
        const agentSprites = new Map([['leader', { x: 640, y: 400 }]]);
        children.forEach((id, i) => agentSprites.set(id, { x: 40 + i % 20 * 60, y: 50 + Math.floor(i / 20) * 70 }));
        const relationship = { parentToChildren: new Map([['leader', children]]) };
        const ctx = context2d();
        const start = performance.now();
        drawFamilyTethers(ctx, { relationship, agentSprites, readMode: true, now: NOW });
        return { ms: elapsed(start) };
    },

    attention_plates_300() {
        const viewport = { width: 1600, height: 1000 };
        const camera = new Camera(viewport);
        camera.x = camera.y = 0;
        camera.zoom = 1;
        const sprites = rows(300, i => ({
            x: 80 + i % 20 * 74, y: 150 + Math.floor(i / 20) * 56,
            agent: { id: `alert-${i}`, name: `Agent ${i}`, status: 'waiting_on_user', awaitingSince: NOW - 1000 - i },
        }));
        const state = {};
        const start = performance.now();
        const layout = layoutAttentionPlates(context2d(), { sprites, camera, viewport, state, now: NOW });
        return { ms: elapsed(start), beacons: layout.beacons.length };
    },

    canvas_pool_mask_500() {
        const canvas = { width: 24, height: 32 };
        const agentSprites = rows(500, i => {
            const x = 10 + i % 25 * 48;
            const y = 10 + Math.floor(i / 25) * 48;
            return {
                x, y, _placeX: x, _placeY: y, _bodyBox: { left: 0, top: 0, right: 24, bottom: 32 },
                _poseCell: { canvas, dx: x, dy: y, sx: 0, sy: 0, sw: 24, sh: 32 },
                currentPoseCell: AgentSprite.prototype.currentPoseCell,
            };
        });
        const waterFields = { x: 0, y: 0, cols: 640, rows: 512, coastField: new Uint8Array(640 * 512 * 2) };
        const renderer = { agentSprites, _staticPropSprites: [], _coastBake: { waterFields } };
        const rect = { x0: 0, y0: 0, x1: 1280, y1: 1024 };
        return withGlobal('document', { createElement: () => ({ getContext: context2d }) }, () => {
            try {
                poolReceiverMask(renderer, rect);
                for (const sprite of agentSprites) {
                    sprite.x++;
                    sprite._placeX = sprite.x;
                    sprite._poseCell.dx = sprite.x;
                }
                const start = performance.now();
                const mask = poolReceiverMask(renderer, rect);
                return { ms: elapsed(start), dirtyRects: mask.dirtyRects.length };
            } finally {
                releasePoolReceiverMask(renderer);
            }
        });
    },

    postfx_ladder_overload() {
        const ladder = createPostFxLadder();
        // Latch the display at 60 Hz first, then simulate two minutes of overload.
        for (let i = 1; i <= 60; i++) ladder.update({ intervalMs: 1000 / 60 }, i * 1000 / 60);
        let deepestLevel = ladder.getLevel();
        let transitions = 0;
        let prevLevel = deepestLevel;
        for (let t = 83; t <= 120_000; t += 83) {
            ladder.update({ intervalMs: 83 }, 1000 + t);
            const lvl = ladder.getLevel();
            if (lvl > deepestLevel) deepestLevel = lvl;
            if (lvl !== prevLevel) { transitions++; prevLevel = lvl; }
        }
        const levelName = level => Object.keys(POST_FX_LEVELS).find(name => POST_FX_LEVELS[name] === level);
        return {
            tier: levelName(ladder.getLevel()),
            deepestTier: levelName(deepestLevel),
            transitions,
            windowMisses: ladder.getState().windowMisses,
        };
    },

    palette_lut_500() {
        const table = new AgentPaletteLutTable();
        const identities = rows(500, i => paletteIdentity('agent.claude.opus', 0, (0x800000 + i).toString(16)));
        const overflows = identities.filter(identity => table.rowFor(identity) === 0).length;
        return { rows: table.rows.size, overflows };
    },
};

function markdown(results) {
    return ['| Probe | Measurements |', '| --- | --- |', ...Object.entries(results).map(([name, metrics]) => {
        const summary = Object.entries(metrics).map(([key, value]) => `${key}=${value}`).join(', ');
        return `| ${name} | ${summary} |`;
    })].join('\n');
}

export async function runBenchmarks({ only, quiet = false } = {}) {
    const names = typeof only === 'string' ? only.split(',').map(name => name.trim()) : only ?? Object.keys(probes);
    const results = {};
    for (const name of new Set(names)) {
        if (!Object.hasOwn(probes, name)) throw new Error(`Unknown benchmark "${name}"`);
        results[name] = await withGlobal('localStorage', storage(), probes[name]);
    }
    if (!quiet) console.log(markdown(results));
    return results;
}

const isMain = (() => {
    if (!process.argv[1]) return false;
    try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
    catch { return import.meta.url === pathToFileURL(process.argv[1]).href; }
})();

if (isMain) {
    const { values } = parseArgs({ options: {
        only: { type: 'string' }, json: { type: 'boolean' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) {
        console.log('Usage: node scripts/smoke/nfs-benchmark.mjs [--only=probe,...] [--json] [--out=report.json]');
        console.log(`Probes: ${Object.keys(probes).join(', ')}`);
        process.exit(0);
    }
    const results = await runBenchmarks({ only: values.only, quiet: values.json });
    const json = JSON.stringify(results, null, 2);
    if (values.out) writeFileSync(values.out, json + '\n');
    if (values.json) console.log(json);
}
