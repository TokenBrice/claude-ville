import { MODEL_REGISTRY } from '../../../config/models.generated.js';
import { AgentStatus } from '../../../domain/value-objects/AgentStatus.js';
import { getModelVisualIdentity } from '../../shared/ModelVisualIdentity.js';

const DEFAULT_WORLD_SCENARIO_ID = 'mixed-tools';
const SCENARIO_TIME_BASE = Date.UTC(2026, 4, 18, 12, 0, 0);

const CLAUDE_MODEL = 'claude-sonnet-4-5';
const CODEX_MODEL = 'gpt-5-codex';

function clonePlain(value) {
    return JSON.parse(JSON.stringify(value));
}

function agentSpec({
    id,
    name,
    provider = 'claude',
    model = CLAUDE_MODEL,
    role = 'general',
    teamName = null,
    status = AgentStatus.IDLE,
    agentId = id,
    agentType = 'main',
    parentId = null,
    projectPath = '/sim/project',
    position = null,
    targetPosition = null,
    currentTool = null,
    currentToolInput = null,
    lastTool = null,
    lastToolInput = null,
    lastMessage = null,
    tokens = { input: 0, output: 0 },
    gitEvents = [],
    ...presentation
}) {
    return {
        id,
        name,
        provider,
        model,
        role,
        teamName,
        status,
        agentId,
        agentName: name,
        agentType,
        parentId,
        projectPath,
        position,
        targetPosition,
        currentTool,
        currentToolInput,
        lastTool: lastTool || currentTool,
        lastToolInput: lastToolInput || currentToolInput,
        lastMessage,
        tokens,
        gitEvents,
        ...presentation,
    };
}

function gitEvent({
    id,
    type,
    project = '/sim/repos/claude-ville',
    branch = 'main',
    targetRef = branch,
    timestampOffset = 0,
    provider = 'claude',
    label = '',
    command = '',
    sha = '',
    success = null,
    exitCode = null,
    stderr = '',
    inferred = false,
    upstream = 'origin/main',
}) {
    return {
        id,
        type,
        project,
        branch,
        targetRef,
        timestamp: SCENARIO_TIME_BASE + timestampOffset,
        provider,
        label,
        command,
        sha,
        success,
        exitCode,
        stderr,
        inferred,
        upstream,
    };
}

const DEFAULT_AGENTS = [
    agentSpec({
        id: 'sim1',
        name: 'Atlas',
        teamName: 'Sim Alpha',
        position: { tileX: 16, tileY: 21 },
    }),
    agentSpec({
        id: 'sim2',
        name: 'Nova',
        teamName: 'Sim Alpha',
        position: { tileX: 23, tileY: 18 },
    }),
    agentSpec({
        id: 'codex-sim3',
        name: 'Cipher',
        provider: 'codex',
        model: 'gpt-5',
        agentId: 'sim3',
        position: { tileX: 27, tileY: 31 },
    }),
    agentSpec({
        id: 'sim4',
        name: 'Pixel',
        teamName: 'Sim Beta',
        position: { tileX: 25, tileY: 30 },
    }),
    agentSpec({
        id: 'sim5',
        name: 'Spark',
        teamName: 'Sim Beta',
        position: { tileX: 29, tileY: 19 },
    }),
    agentSpec({
        id: 'codex-sim6',
        name: 'Echo',
        provider: 'codex',
        model: CODEX_MODEL,
        agentId: 'sim6',
        position: { tileX: 8, tileY: 17 },
    }),
];

const DEFAULT_TIMELINE = [
    {
        ts: 1000,
        agentId: 'sim1',
        tool: 'Edit',
        input: 'file_path=/src/world/forge.js',
        status: AgentStatus.WORKING,
    },
    {
        ts: 1500,
        agentId: 'sim1',
        event: 'subagent:spawn',
        subagentId: 'subagent-sim1-child',
        subagentType: 'code-reviewer',
        parentId: 'sim1',
        agentName: 'Forge Helper',
        position: { tileX: 25, tileY: 28 },
    },
    {
        ts: 2000,
        agentId: 'sim2',
        tool: 'WebFetch',
        input: 'url=https://docs.example.com/spec',
        status: AgentStatus.WORKING,
    },
    {
        ts: 3000,
        agentId: 'codex-sim3',
        tool: 'EnterPlanMode',
        input: '',
        status: AgentStatus.WORKING,
    },
    {
        ts: 4000,
        agentId: 'sim1',
        tool: 'SendMessage',
        input: 'recipient_name=Nova, message=Can you review the spec section?',
        status: AgentStatus.WORKING,
    },
    {
        ts: 4500,
        agentId: 'sim2',
        tool: 'SendMessage',
        input: 'recipient_name=Atlas, message=Sure, looking now',
        status: AgentStatus.WORKING,
    },
    {
        ts: 5500,
        agentId: 'subagent-sim1-child',
        tool: 'Read',
        input: 'file_path=/src/world/forge.js',
        status: AgentStatus.WORKING,
    },
    {
        ts: 6000,
        agentId: 'sim4',
        tool: 'Bash',
        input: 'command=npm run dev',
        status: AgentStatus.WORKING,
    },
    {
        ts: 7000,
        agentId: 'sim5',
        tool: 'Bash',
        input: 'command=git push origin main',
        status: AgentStatus.WORKING,
    },
    {
        ts: 7800,
        agentId: 'sim5',
        tool: 'Bash',
        input: 'command=git push origin main',
        status: AgentStatus.WORKING,
        retry: true,
    },
    {
        ts: 8500,
        agentId: 'codex-sim3',
        tool: 'ExitPlanMode',
        input: '',
        status: AgentStatus.WORKING,
    },
    {
        ts: 9000,
        agentId: 'codex-sim3',
        tool: 'apply_patch',
        input: 'path=/src/codex/router.ts',
        status: AgentStatus.WORKING,
    },
    {
        ts: 10000,
        agentId: 'codex-sim6',
        tool: 'Read',
        input: 'file_path=/docs/design-decisions.md',
        status: AgentStatus.WORKING,
    },
    {
        ts: 11000,
        agentId: 'subagent-sim1-child',
        event: 'subagent:complete',
    },
    {
        ts: 12000,
        agentId: 'sim1',
        tool: null,
        input: null,
        status: AgentStatus.COMPLETED,
    },
];

const NO_AGENTS_SCENARIO = {
    id: 'no-agents',
    label: 'No agents',
    description: 'Empty World mode state for baseline map, labels, lighting, and idle harbor checks.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [],
    timeline: [],
    metadata: {
        qaTags: ['empty', 'baseline-map', 'labels'],
        expectedAgentCount: 0,
        camera: { centerTile: { tileX: 20, tileY: 22 }, zoom: 2.35 },
    },
};

const ONE_WORKING_AGENT_SCENARIO = {
    id: 'one-working-agent',
    label: 'One working agent',
    description: 'Single deterministic worker moving through read, edit, shell, and completion states.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'sim-one-worker',
            name: 'Solo',
            status: AgentStatus.WORKING,
            currentTool: 'Read',
            currentToolInput: 'file_path=/claudeville/src/presentation/character-mode/AgentSprite.js',
            position: { tileX: 8, tileY: 17 },
            projectPath: '/sim/repos/solo',
            tokens: { input: 4200, output: 900 },
        }),
    ],
    timeline: [
        {
            ts: 1200,
            agentId: 'sim-one-worker',
            tool: 'Edit',
            input: 'file_path=/claudeville/src/presentation/character-mode/AgentSprite.js',
            status: AgentStatus.WORKING,
        },
        {
            ts: 2800,
            agentId: 'sim-one-worker',
            tool: 'Bash',
            input: 'command=node --check claudeville/src/presentation/character-mode/AgentSprite.js',
            status: AgentStatus.WORKING,
        },
        {
            ts: 4400,
            agentId: 'sim-one-worker',
            tool: null,
            input: null,
            status: AgentStatus.COMPLETED,
            lastMessage: 'Syntax check passed',
        },
    ],
    metadata: {
        qaTags: ['single-agent', 'tool-bubble', 'completion'],
        selectedAgentId: 'sim-one-worker',
        camera: { centerTile: { tileX: 14, tileY: 20 }, zoom: 2.8 },
    },
};

const DENSE_NAMES = [
    'Atlas', 'Nova', 'Cipher', 'Pixel', 'Spark', 'Echo',
    'Flux', 'Helix', 'Onyx', 'Prism', 'Qubit', 'Rune',
    'Sage', 'Vex', 'Lyra', 'Orion', 'Mira', 'Vale',
    'Kite', 'Sol', 'Pax', 'Iris', 'Quill', 'Wren',
];

const DENSE_TOOLS = [
    { tool: 'Read', input: 'file_path=/docs/design-decisions.md' },
    { tool: 'Edit', input: 'file_path=/claudeville/src/presentation/character-mode/AgentSprite.js' },
    { tool: 'Bash', input: 'command=npm run dev' },
    { tool: 'WebFetch', input: 'url=https://docs.example.com/api' },
    { tool: 'SendMessage', input: 'recipient_name=Atlas, message=Sync on the fixture pass' },
    { tool: 'Task', input: 'description=Audit label density' },
    { tool: 'apply_patch', input: 'path=/claudeville/src/presentation/character-mode/VisitIntentManager.js' },
    { tool: 'Grep', input: 'pattern=HarborTraffic path=claudeville/src' },
];

function denseAgentName(index) {
    const baseName = DENSE_NAMES[index % DENSE_NAMES.length];
    const generation = Math.floor(index / DENSE_NAMES.length);
    return generation > 0 ? `${baseName} ${generation + 1}` : baseName;
}

function denseAgentPosition(index) {
    const column = index % 12;
    const row = Math.floor(index / 12) % 7;
    const band = Math.floor(index / 84);
    return {
        tileX: 6 + column * 2.55 + band * 0.45,
        tileY: 12 + row * 3.2 + band * 0.35,
    };
}

function denseTeamName(index) {
    return `Dense ${String.fromCharCode(65 + (Math.floor(index / 12) % 5))}`;
}

function buildDenseAgents(count = DENSE_NAMES.length) {
    return Array.from({ length: count }, (_, index) => {
        const name = denseAgentName(index);
        const tool = DENSE_TOOLS[index % DENSE_TOOLS.length];
        const provider = index % 3 === 0 ? 'codex' : 'claude';
        const isWorking = index % 5 !== 0;
        return agentSpec({
            id: `${provider}-dense-${String(index + 1).padStart(2, '0')}`,
            name,
            provider,
            model: provider === 'codex' ? CODEX_MODEL : CLAUDE_MODEL,
            teamName: denseTeamName(index),
            status: isWorking ? AgentStatus.WORKING : AgentStatus.IDLE,
            currentTool: isWorking ? tool.tool : null,
            currentToolInput: isWorking ? tool.input : null,
            lastTool: tool.tool,
            lastToolInput: tool.input,
            position: denseAgentPosition(index),
            projectPath: `/sim/repos/dense-${(index % 4) + 1}`,
            tokens: { input: 1000 + index * 83, output: 300 + index * 29 },
        });
    });
}

function buildDenseTimeline(count = DENSE_NAMES.length) {
    return Array.from({ length: count }, (_, index) => {
        const provider = index % 3 === 0 ? 'codex' : 'claude';
        const id = `${provider}-dense-${String(index + 1).padStart(2, '0')}`;
        const tool = DENSE_TOOLS[(index + 2) % DENSE_TOOLS.length];
        return {
            ts: 900 + index * 220,
            agentId: id,
            tool: tool.tool,
            input: tool.input,
            status: AgentStatus.WORKING,
        };
    });
}

const DENSE_AGENTS_SCENARIO = {
    id: 'dense-24-agents',
    label: 'Dense 24 agents',
    description: 'Twenty-four deterministic agents for label density, visit allocation, and crowd readability.',
    timeBase: SCENARIO_TIME_BASE,
    agents: buildDenseAgents(),
    timeline: buildDenseTimeline(),
    metadata: {
        qaTags: ['dense-agents', 'label-density', 'visit-capacity'],
        expectedAgentCount: 24,
        camera: { centerTile: { tileX: 20, tileY: 25 }, zoom: 2.15 },
    },
};

const DENSE_100_AGENTS_SCENARIO = {
    id: 'dense-100-agents',
    label: 'Dense 100 agents',
    description: 'One hundred deterministic agents for Phase 7 crowd clustering, local avoidance, and minimap stress checks.',
    timeBase: SCENARIO_TIME_BASE,
    agents: buildDenseAgents(100),
    timeline: buildDenseTimeline(100),
    metadata: {
        qaTags: ['dense-agents', 'label-density', 'visit-capacity', 'crowd-100'],
        expectedAgentCount: 100,
        camera: { centerTile: { tileX: 20, tileY: 24 }, zoom: 1.72 },
    },
};

const LIVE_MODELS = [
    ['claude', CLAUDE_MODEL], ['deepseek', 'deepseek-v4-pro'],
    ['codex', 'gpt-6.2-astra'], ['antigravity', 'gemini-3.1-pro'],
];

// Start on the work aprons and keep the corresponding visit intents active.
// A polling worker with context pressure keeps the Mine intent during the run.
const LIVE_WORK = [
    { x: 5, y: 34, tool: 'WebFetch', input: 'url=https://docs.example.com/api/' },
    { x: 13, y: 35, tool: 'Poll', input: 'description=Check context usage for ' },
    { x: 27, y: 30, tool: 'Edit', input: 'file_path=' },
    { x: 9, y: 17, tool: 'Read', input: 'file_path=' },
    { x: 25, y: 37, tool: 'TodoWrite', input: 'description=Verify ' },
    { x: 16, y: 19, tool: 'Task', input: 'description=Review ' },
    { x: 29, y: 20, tool: 'Bash', input: 'command=git log -- ' },
];

function buildLiveParityScenario(count) {
    const clustered = count * 0.7;
    const progress = [[4, 5], [3, 6], [7, 10]];
    const harbor = [];
    const agents = Array.from({ length: count }, (_, index) => {
        const local = index < clustered ? index : index - clustered;
        const zone = index < clustered ? local % 2 : 2 + local % 5;
        const slot = Math.floor(local / (index < clustered ? 2 : 5));
        const { x, y, tool, input } = LIVE_WORK[zone];
        const [provider, model] = LIVE_MODELS[index % LIVE_MODELS.length];
        const number = String(index + 1).padStart(3, '0');
        const file = `worker/src/module-${number}/integration.test.js`;
        const plan = tool === 'TodoWrite' && progress[slot];
        const agent = agentSpec({
            id: `${provider}-w2-live-${number}`,
            name: `V3-${number} Tests: ${file}`,
            provider, model,
            status: AgentStatus.WORKING,
            currentTool: tool,
            currentToolInput: input + file,
            position: {
                tileX: x + ((slot % 7) - 3) * 0.45,
                tileY: y + (Math.floor(slot / 7) - 2) * 0.35,
            },
            projectPath: '/sim/repos/claude-ville',
            tokens: {
                input: 18000 + index * 83, output: 900 + index * 29,
                ...(tool === 'Poll' ? { contextWindow: 172000, contextWindowMax: 200000 } : {}),
            },
            ...(plan ? { todos: Array.from({ length: plan[1] }, (_, task) => ({
                subject: `Verify module ${number} integration case ${task + 1}`,
                status: task < plan[0] ? 'completed' : task === plan[0] ? 'in_progress' : 'pending',
            })) } : {}),
        });
        if (tool === 'Bash') harbor.push(agent);
        return agent;
    });

    // Timeline git events are rebased to the simulator clock. Keep activity
    // flowing through boot, Frontier compilation, warmup and timed frames.
    const timeline = Array.from({ length: 240 }, (_, index) => {
        const ts = (index + 1) * 500;
        if (index % 4 === 0) {
            const agent = harbor[Math.floor(index / 8) % harbor.length];
            const push = index % 8 === 4;
            const label = `Verify worker integration batch ${Math.floor(index / 8) + 1}`;
            const command = push ? 'git push origin main' : `git commit -m "${label}"`;
            return {
                ts, agentId: agent.id, event: 'git:event', tool: 'Bash', input: `command=${command}`,
                gitEvent: gitEvent({
                    id: `w2-git-${index}`, type: push ? 'push' : 'commit', timestampOffset: ts,
                    provider: agent.provider, command, success: true, exitCode: 0,
                    ...(push ? {} : { label, sha: (0xa1000000 + index).toString(16) }),
                }),
            };
        }
        const agent = agents[index % agents.length];
        return {
            ts, agentId: agent.id, tool: agent.currentTool, input: agent.currentToolInput,
            status: AgentStatus.WORKING, retry: true,
        };
    });
    return {
        id: `w2-live-${count}-agents`,
        label: `Live parity ${count} agents`,
        description: `${count} active workers clustered at the Portal and Mine with live plans and Harbor traffic.`,
        timeBase: SCENARIO_TIME_BASE,
        agents, timeline,
        metadata: {
            qaTags: ['performance', 'live-parity', 'dense-agents'],
            atmosphere: { clock: { hours: 0, minutes: 49 }, weather: 'clear' },
            expectedAgentCount: count,
            camera: { centerTile: { tileX: 9, tileY: 34 }, zoom: 2 },
        },
    };
}

function buildPerformanceScenario(count) {
    const agents = buildDenseAgents(count).map((agent) => ({
        ...agent,
        status: AgentStatus.WORKING,
        currentTool: agent.lastTool,
        currentToolInput: agent.lastToolInput,
    }));
    return {
        id: `perf-${count}-agents`,
        label: `Performance ${count} agents`,
        description: `${count} deterministic active agent${count === 1 ? '' : 's'} with no timeline for steady-state performance measurement.`,
        timeBase: SCENARIO_TIME_BASE,
        agents,
        timeline: [],
        metadata: {
            qaTags: ['performance', 'active-agents', `agent-count-${count}`],
            expectedAgentCount: count,
            expectedWorkingCount: count,
            camera: { centerTile: { tileX: 20, tileY: 24 }, zoom: 1.72 },
        },
    };
}

const PERF_1_AGENTS_SCENARIO = buildPerformanceScenario(1);
const PERF_10_AGENTS_SCENARIO = buildPerformanceScenario(10);
const PERF_25_AGENTS_SCENARIO = buildPerformanceScenario(25);
const PERF_50_AGENTS_SCENARIO = buildPerformanceScenario(50);

// Overload harness (N up to 600). Everything below is built on request, so a
// boot on any other scenario never pays for it.
const PERF_MAX_AGENTS = 600;
const BODY_PROBE_EFFORTS = [null, 'high', 'xhigh'];
const NEON_CHIEF_PROBES = [
    { chiefOfStaffScope: 'global' },
    ...['pharos-watch', 'claude-ville', 'hobotnica'].map(repo => ({
        chiefOfStaffScope: 'project', repoRoot: `/sim/${repo}`,
    })),
];
const BODY_PROBE_IDS = 64;
let characterBodyCatalog = null;

/**
 * One `{ spriteId, provider, model, effort, chiefOfStaffScope?, repoRoot? }` per character
 * body the model registry can put in the World, in registry order (newest model
 * first). The bodies are read from the production identity resolver, so a new
 * model or body variant joins without an edit here.
 */
export function characterBodies() {
    if (characterBodyCatalog) return characterBodyCatalog;
    const bodies = new Map();
    const probedBases = new Set();
    for (const row of MODEL_REGISTRY) {
        // Rows that share a base body also share its variants.
        if (probedBases.has(row.spriteId)) continue;
        probedBases.add(row.spriteId);
        const probes = row.modelClass === 'neon' ? [null, ...NEON_CHIEF_PROBES] : [null];
        for (const options of probes) {
            for (const effort of BODY_PROBE_EFFORTS) {
                for (let probe = 0; probe < BODY_PROBE_IDS; probe++) {
                    const { spriteId } = getModelVisualIdentity(row.sample, effort, row.provider, `body-probe-${probe}`, options);
                    if (!bodies.has(spriteId)) {
                        bodies.set(spriteId, Object.freeze({
                            spriteId, provider: row.provider, model: row.sample, effort,
                            ...options,
                        }));
                    }
                }
            }
        }
    }
    characterBodyCatalog = Object.freeze([...bodies.values()]);
    return characterBodyCatalog;
}

/** `baseId` with the first suffix whose hash gives the agent exactly `body`. */
export function agentIdForBody(baseId, body) {
    for (let salt = 0; salt < 256; salt++) {
        const id = `${baseId}-b${salt}`;
        if (getModelVisualIdentity(body.model, body.effort, body.provider, id, body).spriteId === body.spriteId) return id;
    }
    throw new Error(`no agent id resolves to ${body.spriteId} for ${body.model}`);
}

// The steady perf swarm with its bodies dealt round-robin over the catalog.
function buildAllModelsPerformanceScenario(count) {
    const base = buildPerformanceScenario(count);
    const bodies = characterBodies();
    return {
        ...base,
        id: `perf-${count}-agents-46models`,
        label: `Performance ${count} agents, all models`,
        description: `${count} deterministic active agent${count === 1 ? '' : 's'} dealt over every character body, for sheet, LOD and palette cache pressure.`,
        agents: base.agents.map((agent, index) => {
            const body = bodies[index % bodies.length];
            const id = agentIdForBody(`perf-all-${String(index + 1).padStart(3, '0')}`, body);
            return {
                ...agent, id, agentId: id, provider: body.provider, model: body.model, effort: body.effort,
                ...(body.chiefOfStaffScope ? { chiefOfStaffScope: body.chiefOfStaffScope } : {}),
                ...(body.repoRoot ? { repoRoot: body.repoRoot, projectPath: body.repoRoot } : {}),
            };
        }),
        metadata: {
            ...base.metadata,
            qaTags: [...base.metadata.qaTags, 'all-models'],
            expectedBodyCount: Math.min(count, bodies.length),
        },
    };
}

// OverlaySlotPlanner's body gates: compact at 80 agents, minimal at 96. Arrivals
// start late enough for a benchmark to boot, compile and warm up at 76 first.
const CROWD_CROSSING = Object.freeze({
    startCount: 76, peakCount: 124, threshold: 96, arrivalsStartMs: 30_000, arrivalEveryMs: 250,
});

function buildCrowdCrossingScenario() {
    const { startCount, peakCount, threshold, arrivalsStartMs, arrivalEveryMs } = CROWD_CROSSING;
    const { agents } = buildAllModelsPerformanceScenario(peakCount);
    return {
        id: 'perf-crowd-crossing',
        label: 'Performance crowd crossing',
        description: `${startCount} active agents grow to ${peakCount}, crossing the ${threshold}-agent crowd LOD gate once with every body present.`,
        timeBase: SCENARIO_TIME_BASE,
        agents: agents.slice(0, startCount),
        timeline: agents.slice(startCount).map((agent, index) => ({
            ts: arrivalsStartMs + index * arrivalEveryMs,
            event: 'agent:add',
            agentId: agent.id,
            agent,
        })),
        metadata: {
            qaTags: ['performance', 'active-agents', 'all-models', 'crowd-lod'],
            expectedAgentCount: startCount,
            expectedWorkingCount: startCount,
            crowdCrossing: {
                startCount, peakCount, threshold,
                crossAtMs: arrivalsStartMs + (threshold - startCount - 1) * arrivalEveryMs,
            },
            camera: { centerTile: { tileX: 20, tileY: 24 }, zoom: 1.72 },
        },
    };
}

// A repeating deal: W waiting on the user (6), E errored (5), L rate limited (5),
// A still active (4).
const OUTAGE_DEAL = 'WELAWELWAELWALEWAELW';
const OUTAGE_WAIT_REASONS = ['approval', 'question', 'plan_review'];

function buildOutageStormScenario(count) {
    let waits = 0;
    const agents = buildPerformanceScenario(count).agents.map((agent, index) => {
        const slot = OUTAGE_DEAL[index % OUTAGE_DEAL.length];
        if (slot === 'A') return agent;
        const stalled = { ...agent, currentTool: null, currentToolInput: null };
        if (slot === 'E') return { ...stalled, status: AgentStatus.ERRORED, lastMessage: 'API error 529: overloaded' };
        if (slot === 'L') return { ...stalled, status: AgentStatus.RATE_LIMITED, lastMessage: 'Rate limit window active' };
        const waitReason = OUTAGE_WAIT_REASONS[waits++ % OUTAGE_WAIT_REASONS.length];
        return {
            ...stalled,
            status: AgentStatus.WAITING_ON_USER,
            waitReason,
            ...(waitReason === 'approval' ? { pendingTool: 'Bash', promptDetail: 'Allow `npm test`?' } : {}),
            awaitingSince: SCENARIO_TIME_BASE - (1 + index % 45) * 60_000,
        };
    });
    const total = status => agents.filter(agent => agent.status === status).length;
    return {
        id: `perf-${count}-outage-storm`,
        label: `Performance ${count} outage storm`,
        description: `A provider outage across ${count} agents: errors, rate limits and open questions press on attention plates and lights at once.`,
        timeBase: SCENARIO_TIME_BASE,
        agents,
        timeline: [],
        metadata: {
            qaTags: ['performance', 'attention', 'errored', 'rate-limited', 'waiting-on-user'],
            expectedAgentCount: count,
            expectedWorkingCount: total(AgentStatus.WORKING),
            expectedWaitingOnUserCount: total(AgentStatus.WAITING_ON_USER),
            expectedErroredCount: total(AgentStatus.ERRORED),
            expectedRateLimitedCount: total(AgentStatus.RATE_LIMITED),
            camera: { centerTile: { tileX: 20, tileY: 24 }, zoom: 1.72 },
        },
    };
}

const OVERLOAD_SCENARIO_BUILDERS = new Map([
    ['perf-300-agents', () => buildPerformanceScenario(300)],
    ['perf-500-agents', () => buildPerformanceScenario(500)],
    ['perf-300-agents-46models', () => buildAllModelsPerformanceScenario(300)],
    ['perf-500-agents-46models', () => buildAllModelsPerformanceScenario(500)],
    ['perf-crowd-crossing', buildCrowdCrossingScenario],
    ['perf-300-outage-storm', () => buildOutageStormScenario(300)],
]);

const PARENT_SUBAGENTS_SCENARIO = {
    id: 'parent-subagents',
    label: 'Parent and subagents',
    description: 'Parent session dispatches deterministic child agents and then retires one child.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'sim-parent',
            name: 'Prime',
            status: AgentStatus.WORKING,
            currentTool: 'Task',
            currentToolInput: 'description=Review World mode changes',
            position: { tileX: 16, tileY: 21 },
            projectPath: '/sim/repos/parent',
        }),
    ],
    timeline: [
        {
            ts: 800,
            agentId: 'sim-parent',
            event: 'subagent:spawn',
            subagentId: 'sim-parent-reviewer',
            subagentType: 'code-reviewer',
            parentId: 'sim-parent',
            agentName: 'Review',
            position: { tileX: 14, tileY: 21 },
        },
        {
            ts: 1200,
            agentId: 'sim-parent',
            event: 'subagent:spawn',
            subagentId: 'sim-parent-researcher',
            subagentType: 'researcher',
            parentId: 'sim-parent',
            agentName: 'Scout',
            position: { tileX: 23, tileY: 18 },
        },
        {
            ts: 2600,
            agentId: 'sim-parent-reviewer',
            tool: 'Read',
            input: 'file_path=/claudeville/src/presentation/character-mode/VisitTileAllocator.js',
            status: AgentStatus.WORKING,
        },
        {
            ts: 3400,
            agentId: 'sim-parent-researcher',
            tool: 'WebFetch',
            input: 'url=https://docs.example.com/world-qa',
            status: AgentStatus.WORKING,
        },
        {
            ts: 5200,
            agentId: 'sim-parent-reviewer',
            event: 'subagent:complete',
        },
    ],
    metadata: {
        qaTags: ['subagents', 'parent-child', 'summon'],
        selectedAgentId: 'sim-parent',
        camera: { centerTile: { tileX: 18, tileY: 20 }, zoom: 2.65 },
    },
};

const TEAM_GATHER_SCENARIO = {
    id: 'team-gather',
    label: 'Team gather',
    description: 'A named team coordinates around Command and Task Board visit tiles.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({ id: 'sim-team-a', name: 'Anchor', teamName: 'Gather Blue', position: { tileX: 16, tileY: 21 } }),
        agentSpec({ id: 'sim-team-b', name: 'Beacon', teamName: 'Gather Blue', position: { tileX: 14, tileY: 21 } }),
        agentSpec({ id: 'sim-team-c', name: 'Cobalt', teamName: 'Gather Blue', position: { tileX: 18, tileY: 21 } }),
        agentSpec({ id: 'sim-team-d', name: 'Delta', teamName: 'Gather Blue', position: { tileX: 23, tileY: 35 } }),
        agentSpec({ id: 'sim-team-e', name: 'Ember', teamName: 'Gather Blue', position: { tileX: 21, tileY: 35 } }),
    ],
    timeline: [
        {
            ts: 700,
            agentId: 'sim-team-a',
            tool: 'TeamCreate',
            input: 'team_name=Gather Blue',
            status: AgentStatus.WORKING,
        },
        {
            ts: 1400,
            agentId: 'sim-team-b',
            tool: 'SendMessage',
            input: 'recipient_name=Anchor, message=Ready at Command',
            status: AgentStatus.WORKING,
        },
        {
            ts: 2100,
            agentId: 'sim-team-d',
            tool: 'SendMessage',
            input: 'recipient_name=Gather Blue, message=Task Board is clear',
            status: AgentStatus.WORKING,
        },
    ],
    metadata: {
        qaTags: ['team', 'gather', 'chat'],
        gatherBuilding: 'command',
        selectedAgentId: 'sim-team-a',
        camera: { centerTile: { tileX: 19, tileY: 24 }, zoom: 2.55 },
    },
};

const MIXED_TOOLS_SCENARIO = {
    id: 'mixed-tools',
    label: 'Mixed tools',
    description: 'Default simulator scenario covering common World mode tool/status transitions.',
    timeBase: SCENARIO_TIME_BASE,
    agents: DEFAULT_AGENTS,
    timeline: DEFAULT_TIMELINE,
    metadata: {
        qaTags: ['mixed-tools', 'chat', 'retry', 'plan-mode', 'subagent'],
        selectedAgentId: 'sim1',
        camera: { centerTile: { tileX: 20, tileY: 23 }, zoom: 2.45 },
    },
};

const GIT_EVENTS = [
    gitEvent({
        id: 'git-commit-1',
        type: 'commit',
        timestampOffset: 1000,
        label: 'Add world guardrail fixtures',
        command: 'git commit -m "Add world guardrail fixtures"',
        sha: '61f10ef0c447e43a1199439fd7d78cdda7fa5b31',
    }),
    gitEvent({
        id: 'git-push-1',
        type: 'push',
        timestampOffset: 2600,
        command: 'git push origin main',
        success: true,
        exitCode: 0,
    }),
    gitEvent({
        id: 'git-fetch-1',
        type: 'fetch',
        timestampOffset: 4100,
        command: 'git fetch upstream main',
        success: true,
        exitCode: 0,
        inferred: true,
        upstream: 'upstream/main',
    }),
    gitEvent({
        id: 'git-pull-1',
        type: 'pull',
        timestampOffset: 5600,
        command: 'git pull --ff-only upstream main',
        success: true,
        exitCode: 0,
        upstream: 'upstream/main',
    }),
];

const GIT_HARBOR_SCENARIO = {
    id: 'git-harbor',
    label: 'Git harbor',
    description: 'Commit, push, fetch, and pull sequence for future harbor reducer and ship checks.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'sim-git-captain',
            name: 'Mariner',
            status: AgentStatus.WORKING,
            currentTool: 'Bash',
            currentToolInput: 'command=git status --short',
            position: { tileX: 29, tileY: 19 },
            projectPath: '/sim/repos/claude-ville',
        }),
    ],
    timeline: [
        {
            ts: 1000,
            agentId: 'sim-git-captain',
            tool: 'Bash',
            input: 'command=git commit -m "Add world guardrail fixtures"',
            status: AgentStatus.WORKING,
            gitEvent: GIT_EVENTS[0],
        },
        {
            ts: 2600,
            agentId: 'sim-git-captain',
            tool: 'Bash',
            input: 'command=git push origin main',
            status: AgentStatus.WORKING,
            gitEvent: GIT_EVENTS[1],
        },
        {
            ts: 4100,
            agentId: 'sim-git-captain',
            tool: 'Bash',
            input: 'command=git fetch upstream main',
            status: AgentStatus.WORKING,
            gitEvent: GIT_EVENTS[2],
        },
        {
            ts: 5600,
            agentId: 'sim-git-captain',
            tool: 'Bash',
            input: 'command=git pull --ff-only upstream main',
            status: AgentStatus.WORKING,
            gitEvent: GIT_EVENTS[3],
        },
    ],
    metadata: {
        qaTags: ['git', 'harbor', 'commit', 'push', 'fetch', 'pull'],
        selectedAgentId: 'sim-git-captain',
        expectedGitEventTypes: ['commit', 'push', 'fetch', 'pull'],
        camera: { centerTile: { tileX: 34, tileY: 20 }, zoom: 2.55 },
    },
};

const FAILED_PUSH_EVENT = gitEvent({
    id: 'git-push-failed-1',
    type: 'push',
    timestampOffset: 1800,
    command: 'git push origin main',
    success: false,
    exitCode: 1,
    stderr: 'rejected: failed to push some refs to origin',
});

const FAILED_PUSH_SCENARIO = {
    id: 'failed-push',
    label: 'Failed push',
    description: 'Rejected push event for watchtower alert, harbor return, and failure label checks.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'sim-failed-push',
            name: 'Harbor',
            status: AgentStatus.WORKING,
            currentTool: 'Bash',
            currentToolInput: 'command=git push origin main',
            position: { tileX: 28, tileY: 20 },
            projectPath: '/sim/repos/failure',
        }),
    ],
    timeline: [
        {
            ts: 1800,
            agentId: 'sim-failed-push',
            tool: 'Bash',
            input: 'command=git push origin main',
            status: AgentStatus.WORKING,
            gitEvent: FAILED_PUSH_EVENT,
        },
        {
            ts: 3600,
            agentId: 'sim-failed-push',
            tool: null,
            input: null,
            status: AgentStatus.WAITING,
            lastMessage: 'Push rejected',
        },
    ],
    metadata: {
        qaTags: ['git', 'failed-push', 'watchtower-alert'],
        selectedAgentId: 'sim-failed-push',
        expectedPushStatus: 'rejected',
        camera: { centerTile: { tileX: 32, tileY: 18 }, zoom: 2.6 },
    },
};

const WAITING_ON_USER_SCENARIO = {
    id: 'waiting-on-user',
    label: 'Waiting on user',
    description: 'Command-side input wait for amber bell, Director incident, and ActivityPanel attention checks.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'sim-user-bell',
            name: 'Bellkeep',
            status: AgentStatus.WAITING_ON_USER,
            currentTool: 'request_user_input',
            currentToolInput: 'question=Approve the deployment window?',
            position: { tileX: 16, tileY: 21 },
            projectPath: '/sim/repos/input-wait',
        }),
        agentSpec({
            id: 'sim-user-support',
            name: 'Scribe',
            status: AgentStatus.WORKING,
            currentTool: 'Read',
            currentToolInput: 'file_path=docs/release-notes.md',
            position: { tileX: 9, tileY: 18 },
            projectPath: '/sim/repos/input-wait',
        }),
    ],
    timeline: [
        {
            ts: 1200,
            agentId: 'sim-user-bell',
            tool: 'request_user_input',
            input: 'question=Approve the deployment window?',
            status: AgentStatus.WAITING_ON_USER,
            lastMessage: 'Waiting for approval',
        },
    ],
    metadata: {
        qaTags: ['waiting-on-user', 'director-incident', 'command-bell'],
        selectedAgentId: 'sim-user-bell',
        camera: { centerTile: { tileX: 18, tileY: 22 }, zoom: 2.7 },
    },
};

const MANY_WAITING_SCENARIO = {
    id: 'many-waiting',
    label: 'Many waiting',
    description: 'Nine simultaneous decisions spread across the island, beyond the six-incident visual cap.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [[8, 17], [16, 21], [23, 18], [30, 19], [34, 28], [27, 35], [18, 34], [9, 29], [20, 27]].map(([tileX, tileY], index) => agentSpec({
        id: `sim-wait-${index + 1}`,
        name: `Wait ${index + 1}`,
        status: AgentStatus.WAITING_ON_USER,
        position: { tileX, tileY },
        targetPosition: { tileX, tileY },
        awaitingSince: index === 8 ? null : SCENARIO_TIME_BASE - (9 - index) * 60_000,
        projectPath: '/sim/repos/many-waiting',
    })),
    timeline: [],
    metadata: {
        qaTags: ['waiting-on-user', 'attention-frame', 'nine-agents'],
        camera: { centerTile: { tileX: 20, tileY: 24 }, zoom: 2 },
    },
};

const QUOTA_RATE_LIMIT_SCENARIO = {
    id: 'quota-rate-limit',
    label: 'Quota rate limit',
    description: 'Mine-side quota pressure and rate-limit state for weather, incident, and building-signal checks.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'sim-quota-watch',
            name: 'Gauge',
            status: AgentStatus.RATE_LIMITED,
            currentTool: 'Bash',
            currentToolInput: 'command=claude usage --quota --tokens --rate-limit',
            position: { tileX: 12, tileY: 34 },
            projectPath: '/sim/repos/quota',
            tokens: { input: 180000, output: 24000, contextWindow: 176000, contextWindowMax: 200000 },
        }),
        agentSpec({
            id: 'sim-quota-runner',
            name: 'Runner',
            status: AgentStatus.WORKING,
            currentTool: 'Bash',
            currentToolInput: 'command=check token burn and usage budget',
            position: { tileX: 14, tileY: 35 },
            projectPath: '/sim/repos/quota',
            tokens: { input: 120000, output: 12000, contextWindow: 150000, contextWindowMax: 200000 },
        }),
    ],
    timeline: [
        {
            ts: 1000,
            agentId: 'sim-quota-watch',
            tool: 'Bash',
            input: 'command=claude usage --quota --tokens --rate-limit',
            status: AgentStatus.RATE_LIMITED,
            lastMessage: 'Rate limit window active',
        },
        {
            ts: 2200,
            agentId: 'sim-quota-runner',
            tool: 'Bash',
            input: 'command=check token burn and usage budget',
            status: AgentStatus.WORKING,
        },
    ],
    metadata: {
        qaTags: ['quota', 'rate-limited', 'mine', 'director-incident', 'timeline-weather'],
        selectedAgentId: 'sim-quota-watch',
        selectedBuildingType: 'mine',
        camera: { centerTile: { tileX: 13, tileY: 34 }, zoom: 2.75 },
    },
};

const RELEASE_PARADE_SCENARIO = {
    id: 'release-parade',
    label: 'Release parade',
    description: 'Harbor release celebration triggered from scenario metadata for parade and banner checks.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'sim-release-captain',
            name: 'Banneret',
            status: AgentStatus.WORKING,
            currentTool: 'Bash',
            currentToolInput: 'command=git tag v0.12.0 && git push origin v0.12.0',
            position: { tileX: 30, tileY: 19 },
            projectPath: '/sim/repos/release',
        }),
    ],
    timeline: [
        {
            ts: 1600,
            agentId: 'sim-release-captain',
            tool: 'Bash',
            input: 'command=git tag v0.12.0 && git push origin v0.12.0',
            status: AgentStatus.WORKING,
            gitEvent: gitEvent({
                id: 'git-release-tag-1',
                type: 'push',
                timestampOffset: 1600,
                command: 'git push origin v0.12.0',
                targetRef: 'refs/tags/v0.12.0',
                success: true,
                exitCode: 0,
            }),
        },
    ],
    metadata: {
        qaTags: ['release', 'parade', 'harbor', 'director-scene'],
        selectedAgentId: 'sim-release-captain',
        releaseParade: { label: 'v0.12.0', version: 'v0.12.0', weight: 'major' },
        camera: { centerTile: { tileX: 31, tileY: 20 }, zoom: 2.55 },
    },
};

const BUILDING_INSPECTION_REPLAY_SCENARIO = {
    id: 'building-inspection-replay',
    label: 'Building inspection replay',
    description: 'Selected Command building plus active replay trails for route preview and Signal panel QA.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'sim-inspect-lead',
            name: 'Marshal',
            teamName: 'Inspection',
            status: AgentStatus.WORKING,
            currentTool: 'spawn_agent',
            currentToolInput: 'agent_type=worker, task=review command queue',
            position: { tileX: 16, tileY: 21 },
            projectPath: '/sim/repos/inspection',
        }),
        agentSpec({
            id: 'sim-inspect-runner',
            name: 'Courier',
            teamName: 'Inspection',
            status: AgentStatus.WORKING,
            currentTool: 'SendMessage',
            currentToolInput: 'recipient_name=Marshal, message=Command queue is ready',
            position: { tileX: 15, tileY: 22 },
            targetPosition: { tileX: 16, tileY: 21 },
            projectPath: '/sim/repos/inspection',
        }),
        agentSpec({
            id: 'sim-inspect-scribe',
            name: 'Ledger',
            teamName: 'Inspection',
            status: AgentStatus.WAITING,
            currentTool: 'wait_agent',
            currentToolInput: 'targets=[sim-inspect-runner]',
            position: { tileX: 18, tileY: 21 },
            targetPosition: { tileX: 16, tileY: 21 },
            projectPath: '/sim/repos/inspection',
        }),
    ],
    timeline: [
        {
            ts: 900,
            agentId: 'sim-inspect-lead',
            tool: 'spawn_agent',
            input: 'agent_type=worker, task=review command queue',
            status: AgentStatus.WORKING,
            position: { tileX: 16, tileY: 21 },
        },
        {
            ts: 1700,
            agentId: 'sim-inspect-runner',
            tool: 'SendMessage',
            input: 'recipient_name=Marshal, message=Command queue is ready',
            status: AgentStatus.WORKING,
            position: { tileX: 16.5, tileY: 21.4 },
        },
        {
            ts: 2500,
            agentId: 'sim-inspect-scribe',
            tool: 'wait_agent',
            input: 'targets=[sim-inspect-runner]',
            status: AgentStatus.WAITING,
            position: { tileX: 17.2, tileY: 21.6 },
        },
    ],
    metadata: {
        qaTags: ['building-signal', 'inspection', 'replay', 'routes', 'handoff'],
        selectedAgentId: 'sim-inspect-lead',
        selectedBuildingType: 'command',
        replayActive: true,
        camera: { centerTile: { tileX: 16, tileY: 21 }, zoom: 2.8 },
    },
};

const SELECTED_BEHIND_BUILDING_SCENARIO = {
    id: 'selected-behind-building',
    label: 'Selected behind building',
    description: 'Selected agent starts behind the Command Center sprite for occlusion and label checks.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'sim-selected-hidden',
            name: 'Hidden',
            status: AgentStatus.WORKING,
            currentTool: 'Read',
            currentToolInput: 'file_path=/claudeville/src/config/buildings.js',
            position: { tileX: 15.4, tileY: 17.2 },
            projectPath: '/sim/repos/occlusion',
        }),
        agentSpec({
            id: 'sim-selected-anchor',
            name: 'Marker',
            status: AgentStatus.IDLE,
            position: { tileX: 18, tileY: 21 },
            projectPath: '/sim/repos/occlusion',
        }),
    ],
    timeline: [
        {
            ts: 1800,
            agentId: 'sim-selected-hidden',
            tool: 'Read',
            input: 'file_path=/claudeville/src/config/buildings.js',
            status: AgentStatus.WORKING,
            position: { tileX: 15.4, tileY: 17.2 },
        },
    ],
    metadata: {
        qaTags: ['selected-agent', 'occlusion', 'building-split'],
        selectedAgentId: 'sim-selected-hidden',
        occludingBuilding: 'command',
        camera: { centerTile: { tileX: 15.5, tileY: 18.5 }, zoom: 3.0 },
    },
};

const STORM_NIGHT_REDUCED_MOTION_SCENARIO = {
    id: 'storm-night-reduced-motion',
    label: 'Storm night reduced motion',
    description: 'Metadata-heavy atmosphere fixture for night, storm, and reduced-motion QA.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'sim-storm-watch',
            name: 'Lantern',
            status: AgentStatus.WORKING,
            currentTool: 'Bash',
            currentToolInput: 'command=git fetch upstream main',
            position: { tileX: 28, tileY: 14 },
            projectPath: '/sim/repos/weather',
        }),
        agentSpec({
            id: 'sim-storm-dock',
            name: 'Dock',
            status: AgentStatus.WAITING,
            position: { tileX: 29, tileY: 19 },
            projectPath: '/sim/repos/weather',
        }),
    ],
    timeline: [
        {
            ts: 2000,
            agentId: 'sim-storm-watch',
            tool: 'Bash',
            input: 'command=git fetch upstream main',
            status: AgentStatus.WORKING,
            gitEvent: gitEvent({
                id: 'git-fetch-storm-1',
                type: 'fetch',
                timestampOffset: 2000,
                command: 'git fetch upstream main',
                success: true,
                exitCode: 0,
                inferred: true,
                upstream: 'upstream/main',
            }),
        },
    ],
    metadata: {
        qaTags: ['night', 'storm', 'reduced-motion', 'weather'],
        selectedAgentId: 'sim-storm-watch',
        reducedMotion: true,
        atmosphere: {
            phase: 'night',
            clock: { hours: 23, minutes: 40, seconds: 0, label: '23:40', phase: 'night' },
            weather: {
                type: 'storm',
                intensity: 0.86,
                precipitation: 0.92,
                fog: 0.34,
                cloudCover: 0.95,
                windX: -0.44,
                seed: 20260518,
            },
            motion: { motionScale: 0, particleEnabled: false, reducedMotion: true },
        },
        camera: { centerTile: { tileX: 31, tileY: 17 }, zoom: 2.55 },
    },
};

const MULTI_PROVIDER_SHOWCASE_SCENARIO = {
    id: 'multi-provider-showcase',
    label: 'Seven CLI houses',
    description: 'CLI identity, hosted models, observed zero, partial and unavailable billing, and stale approvals.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({ id: 'showcase-claude', name: 'Rowan', provider: 'claude', model: 'claude-sonnet-4-5', status: AgentStatus.WORKING, currentTool: 'Read', currentToolInput: '/sim/refinement/architecture.md', tokens: { input: 2400, output: 800, availability: 'observed' }, signalCertainty: 'observed', position: { tileX: 16, tileY: 21 } }),
        agentSpec({ id: 'showcase-codex', name: 'Astra', provider: 'codex', model: 'gpt-6-astra', effort: 'high', status: AgentStatus.WAITING_ON_USER, waitReason: 'approval', pendingTool: 'exec_command', promptDetail: 'Review the complete test output before approving the deployment preview.', signalSource: 'hook', signalCertainty: 'observed', signalStale: true, signalAgeMs: 12000, tokens: { input: 0, output: 0, availability: 'observed' }, position: { tileX: 19, tileY: 22 } }),
        agentSpec({ id: 'showcase-gemini', name: 'Lyra', provider: 'gemini', model: 'gemini-2.5-pro', status: AgentStatus.WORKING, currentTool: 'web_search', currentToolInput: 'pixel art surface materials', tokens: { input: 400, availability: 'partial' }, signalCertainty: 'inferred', position: { tileX: 23, tileY: 18 } }),
        agentSpec({ id: 'showcase-kimi', name: 'Moon', provider: 'kimi', model: 'kimi-k2.5', status: AgentStatus.WORKING, currentTool: 'ReadFile', currentToolInput: '/sim/refinement/lighting.js', tokens: { input: 1300, output: 440, availability: 'observed' }, signalCertainty: 'observed', position: { tileX: 25, tileY: 22 } }),
        agentSpec({ id: 'showcase-grok', name: 'Ember', provider: 'grok', model: 'grok-4', status: AgentStatus.IDLE, tokens: { contextWindow: 12000, availability: 'unavailable' }, cost: { usd: null, availability: 'unavailable', source: 'estimate' }, signalCertainty: 'unavailable', freshness: { state: 'stale', ageMs: 25000 }, position: { tileX: 27, tileY: 27 } }),
        agentSpec({ id: 'showcase-opencode', name: 'Sable', provider: 'opencode', underlyingProvider: 'openai', model: 'gpt-6-astra', status: AgentStatus.WORKING, currentTool: 'apply_patch', currentToolInput: '/sim/refinement/dashboard.css', tokens: { input: 900, output: 270, availability: 'observed' }, signalCertainty: 'observed', position: { tileX: 23, tileY: 29 } }),
        agentSpec({ id: 'showcase-omp', name: 'Jade', provider: 'omp', underlyingProvider: 'zai', model: 'glm-5', status: AgentStatus.WORKING, currentTool: 'Bash', currentToolInput: 'npm run verify:render', tokens: { input: 600, output: 160, availability: 'observed' }, signalCertainty: 'observed', position: { tileX: 18, tileY: 28 } }),
    ],
    timeline: [],
    metadata: { selectedAgentId: 'showcase-codex', qaTags: ['multi-provider', 'hosted-model', 'availability', 'stale-approval'], camera: { centerTile: { tileX: 21, tileY: 24 }, zoom: 2 } },
};

const README_PROJECTS = {
    village: '/sim/repos/claude-ville',
    harbor: '/sim/repos/harbor-ledger',
    lantern: '/sim/repos/lantern-docs',
    tidepool: '/sim/repos/tidepool-app',
};

const README_ASTRA_TODOS = [
    { subject: 'Map the bridge lantern states', status: 'completed', phase: 'Survey' },
    { subject: 'Split ledger rows by branch', status: 'completed', phase: 'Build' },
    { subject: 'Patch the harbor manifest renderer', status: 'in_progress', phase: 'Build' },
    { subject: 'Run the render baseline', status: 'pending', phase: 'Verify' },
];

const README_ASTRA_WORKING_SET = [
    { path: '/sim/repos/harbor-ledger/src/harbor/ManifestRenderer.js', op: 'write' },
    { path: '/sim/repos/harbor-ledger/src/harbor/LedgerRows.js', op: 'write' },
    { path: '/sim/repos/harbor-ledger/src/harbor/LedgerStore.ts', op: 'read' },
];

const README_HARBOR_COMMITS = [
    gitEvent({
        id: 'readme-harbor-1',
        type: 'commit',
        project: README_PROJECTS.harbor,
        branch: 'feat/ledger-rows',
        targetRef: 'feat/ledger-rows',
        timestampOffset: -90 * 60_000,
        provider: 'codex',
        label: 'Split ledger rows by branch',
        command: 'git commit -m "Split ledger rows by branch"',
        sha: 'c4a18f20',
        inferred: true,
        upstream: 'origin/feat/ledger-rows',
    }),
    gitEvent({
        id: 'readme-harbor-2',
        type: 'commit',
        project: README_PROJECTS.harbor,
        branch: 'feat/ledger-rows',
        targetRef: 'feat/ledger-rows',
        timestampOffset: -35 * 60_000,
        provider: 'codex',
        label: 'Wire branch totals into manifest',
        command: 'git commit -m "Wire branch totals into manifest"',
        sha: 'd9b24e11',
        inferred: true,
        upstream: 'origin/feat/ledger-rows',
    }),
    gitEvent({
        id: 'readme-harbor-3',
        type: 'commit',
        project: README_PROJECTS.harbor,
        branch: 'feat/ledger-rows',
        targetRef: 'feat/ledger-rows',
        timestampOffset: -12 * 60_000,
        provider: 'codex',
        label: 'Add manifest renderer unit tests',
        command: 'git commit -m "Add manifest renderer unit tests"',
        sha: 'f3e07a94',
        inferred: true,
        upstream: 'origin/feat/ledger-rows',
    }),
];

const README_VILLAGE_COMMITS = [
    gitEvent({
        id: 'readme-village-1',
        type: 'commit',
        project: README_PROJECTS.village,
        branch: 'feat/sunlit-isle',
        targetRef: 'feat/sunlit-isle',
        timestampOffset: -55 * 60_000,
        provider: 'claude',
        label: 'Balance dusk bridge lantern pools',
        command: 'git commit -m "Balance dusk bridge lantern pools"',
        sha: '7a91bc04',
        inferred: true,
        upstream: 'origin/feat/sunlit-isle',
    }),
    gitEvent({
        id: 'readme-village-2',
        type: 'commit',
        project: README_PROJECTS.village,
        branch: 'feat/sunlit-isle',
        targetRef: 'feat/sunlit-isle',
        timestampOffset: -18 * 60_000,
        provider: 'claude',
        label: 'Verify WebGPU shadow parity',
        command: 'git commit -m "Verify WebGPU shadow parity"',
        sha: '9e45df12',
        inferred: true,
        upstream: 'origin/feat/sunlit-isle',
    }),
];

const readmeAgent = (spec) => agentSpec({
    status: AgentStatus.WORKING,
    signalCertainty: 'observed',
    ...spec,
});

const README_SHOWCASE_SCENARIO = {
    id: 'readme-showcase',
    label: 'README showcase',
    description: 'Thirty-seven agents across all ten providers and four projects for the README and social-card captures.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        readmeAgent({ id: 'readme-rowan', name: 'Rowan', model: 'claude-fable-5-2', teamName: 'Ledger Crew', currentTool: 'Task', currentToolInput: 'description=Plan the harbor ledger rewrite', tokens: { input: 412000, output: 38600, cacheRead: 1820000, availability: 'observed' }, projectPath: README_PROJECTS.harbor, position: { tileX: 15, tileY: 21 } }),
        readmeAgent({ id: 'readme-sage', name: 'Sage', model: 'claude-sonnet-5-5', agentType: 'code-reviewer', role: 'code-reviewer', parentId: 'readme-rowan', teamName: 'Ledger Crew', currentTool: 'Read', currentToolInput: 'file_path=src/ledger/BranchRows.js', tokens: { input: 64000, output: 5200, availability: 'observed' }, projectPath: README_PROJECTS.harbor, position: { tileX: 8, tileY: 17 } }),
        readmeAgent({ id: 'readme-finch', name: 'Finch', model: 'claude-haiku-5-5', agentType: 'researcher', role: 'researcher', parentId: 'readme-rowan', teamName: 'Ledger Crew', currentTool: 'WebSearch', currentToolInput: 'query=git ls-remote ahead behind counts', tokens: { input: 22000, output: 2100, availability: 'observed' }, projectPath: README_PROJECTS.harbor, position: { tileX: 22, tileY: 19 } }),
        readmeAgent({ id: 'readme-sybil', name: 'Sybil', model: 'claude-mythos-5-2', effort: 'high', currentTool: 'Read', currentToolInput: 'file_path=src/world/SundialPass.js', tokens: { input: 318000, output: 29400, cacheRead: 1240000, availability: 'observed' }, projectPath: README_PROJECTS.village, position: { tileX: 16, tileY: 22 } }),
        readmeAgent({ id: 'readme-wren', name: 'Wren', model: 'claude-opus-5-5', currentTool: 'Edit', currentToolInput: 'file_path=src/world/BridgeLanterns.js', gitBranch: 'feat/sunlit-isle', tokens: { input: 286000, output: 41200, cacheRead: 960000, availability: 'observed' }, projectPath: README_PROJECTS.village, position: { tileX: 25, tileY: 30 } }),
        readmeAgent({ id: 'readme-hazel', name: 'Hazel', model: 'claude-sonnet-5-5', currentTool: 'Read', currentToolInput: 'file_path=docs/architecture.md', tokens: { input: 138000, output: 9400, availability: 'observed' }, projectPath: README_PROJECTS.lantern, position: { tileX: 7, tileY: 18 } }),
        readmeAgent({ id: 'readme-pip', name: 'Pip', model: 'claude-haiku-5-5', currentTool: 'Grep', currentToolInput: 'pattern=lanternState', tokens: { input: 31000, output: 2600, availability: 'observed' }, projectPath: README_PROJECTS.village, position: { tileX: 9, tileY: 18 } }),
        readmeAgent({ id: 'readme-moss', name: 'Moss', model: 'claude-opus-5-5', status: AgentStatus.WAITING_ON_USER, waitReason: 'approval', pendingTool: 'Bash', promptDetail: 'Allow `git push origin release/0.9`?', signalSource: 'hook', awaitingSince: SCENARIO_TIME_BASE - 95_000, tokens: { input: 198000, output: 17800, availability: 'observed' }, projectPath: README_PROJECTS.tidepool, position: { tileX: 18, tileY: 22 } }),
        readmeAgent({ id: 'readme-astra', name: 'Astra', provider: 'codex', model: 'gpt-6.2-astra', effort: 'high', currentTool: 'apply_patch', currentToolInput: 'src/harbor/ManifestRenderer.js', lastPrompt: 'Rewrite the harbor manifest so each branch gets its own ledger row, then run the render baseline.', todos: README_ASTRA_TODOS, workingSet: README_ASTRA_WORKING_SET, gitBranch: 'feat/ledger-rows', tokens: { input: 356000, output: 28400, cacheRead: 1410000, contextWindow: 396000, contextWindowMax: 1050000, turnCount: 37, availability: 'observed' }, projectPath: README_PROJECTS.harbor, position: { tileX: 28, tileY: 30 } }),
        readmeAgent({ id: 'readme-vega', name: 'Vega', provider: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh', currentTool: 'exec_command', currentToolInput: 'npm run test', tokens: { input: 244000, output: 19600, availability: 'observed' }, projectPath: README_PROJECTS.village, position: { tileX: 25, tileY: 37 } }),
        readmeAgent({ id: 'readme-sol', name: 'Sol', provider: 'codex', model: 'gpt-6.2-sol', currentTool: 'exec_command', currentToolInput: 'rg -n "ledger" docs', tokens: { input: 88000, output: 6100, availability: 'observed' }, projectPath: README_PROJECTS.lantern, position: { tileX: 8, tileY: 16 } }),
        readmeAgent({ id: 'readme-terra', name: 'Terra', provider: 'codex', model: 'gpt-6.1-terra', currentTool: 'apply_patch', currentToolInput: 'src/app/TidepoolList.tsx', tokens: { input: 121000, output: 14800, availability: 'observed' }, projectPath: README_PROJECTS.tidepool, position: { tileX: 27, tileY: 31 } }),
        readmeAgent({ id: 'readme-luna', name: 'Luna', provider: 'codex', model: 'gpt-6-luna', currentTool: 'web.run', currentToolInput: 'search the WebGPU texture budget notes', tokens: { input: 54000, output: 3900, availability: 'observed' }, projectPath: README_PROJECTS.village, position: { tileX: 23, tileY: 18 } }),
        readmeAgent({ id: 'readme-juniper', name: 'Juniper', provider: 'codex', model: 'gpt-5.5', status: AgentStatus.WAITING_ON_USER, waitReason: 'approval', pendingTool: 'exec_command', promptDetail: 'Run `npm publish --dry-run` outside the sandbox?', signalSource: 'hook', awaitingSince: SCENARIO_TIME_BASE - 40_000, tokens: { input: 97000, output: 8300, availability: 'observed' }, projectPath: README_PROJECTS.lantern, position: { tileX: 14, tileY: 22 } }),
        readmeAgent({ id: 'readme-quill', name: 'Quill', provider: 'codex', model: 'gpt-5.4', status: AgentStatus.IDLE, tokens: { input: 46000, output: 4100, availability: 'observed' }, projectPath: README_PROJECTS.lantern, position: { tileX: 20, tileY: 25 } }),
        readmeAgent({ id: 'readme-spark', name: 'Spark', provider: 'codex', model: 'gpt-5.3-codex-spark', currentTool: 'exec_command', currentToolInput: 'git push origin feat/ledger-rows', tokens: { input: 38000, output: 2900, availability: 'observed' }, projectPath: README_PROJECTS.harbor, position: { tileX: 28, tileY: 19 } }),
        readmeAgent({ id: 'readme-prism', name: 'Prism', provider: 'antigravity', model: 'gemini-4-carbon', effort: 'high', currentTool: 'edit_file', currentToolInput: 'file_path=src/world/SkyPass.js', tokens: { input: 264000, output: 24800, cacheRead: 880000, availability: 'observed' }, projectPath: README_PROJECTS.village, position: { tileX: 26, tileY: 31 } }),
        readmeAgent({ id: 'readme-lumen', name: 'Lumen', provider: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh', currentTool: 'run_command', currentToolInput: 'command=npm run smoke:webgpu-parity', tokens: { input: 215000, output: 19200, cacheRead: 690000, availability: 'observed' }, projectPath: README_PROJECTS.village, position: { tileX: 17, tileY: 20 } }),
        readmeAgent({ id: 'readme-argos', name: 'Argos', provider: 'antigravity', model: 'gemini-4-argon', currentTool: 'read_file', currentToolInput: 'file_path=src/harbor/LedgerStore.ts', tokens: { input: 112000, output: 8900, cacheRead: 320000, availability: 'observed' }, projectPath: README_PROJECTS.harbor, position: { tileX: 8, tileY: 16 } }),
        readmeAgent({ id: 'readme-lyra', name: 'Lyra', provider: 'gemini', model: 'gemini-3.1-pro', currentTool: 'google_web_search', currentToolInput: 'isometric pixel art water shading', tokens: { input: 172000, output: 12500, availability: 'observed' }, projectPath: README_PROJECTS.village, position: { tileX: 22, tileY: 18 } }),
        readmeAgent({ id: 'readme-iris', name: 'Iris', provider: 'gemini', model: 'gemini-3.8-flash', currentTool: 'read_file', currentToolInput: 'docs/providers.md', tokens: { input: 69000, output: 4700, availability: 'observed' }, projectPath: README_PROJECTS.lantern, position: { tileX: 6, tileY: 18 } }),
        readmeAgent({ id: 'readme-orin', name: 'Orin', provider: 'gemini', model: 'gemini-2.5-pro', currentTool: 'run_shell_command', currentToolInput: 'npm run lint', tokens: { input: 83000, output: 5600, availability: 'observed' }, projectPath: README_PROJECTS.tidepool, position: { tileX: 23, tileY: 37 } }),
        readmeAgent({ id: 'readme-moon', name: 'Moon', provider: 'kimi', model: 'kimi-k3.1-pro', currentTool: 'Edit', currentToolInput: 'file_path=src/components/TideChart.tsx', tokens: { input: 104000, output: 11200, availability: 'observed' }, projectPath: README_PROJECTS.tidepool, position: { tileX: 25, tileY: 31 } }),
        readmeAgent({ id: 'readme-tomo', name: 'Tomo', provider: 'kimi', model: 'kimi-for-coding', currentTool: 'Read', currentToolInput: 'file_path=README.md', tokens: { input: 41000, output: 3300, availability: 'observed' }, projectPath: README_PROJECTS.lantern, position: { tileX: 9, tileY: 17 } }),
        readmeAgent({ id: 'readme-ember', name: 'Ember', provider: 'grok', model: 'grok-4.7', currentTool: 'edit_file', currentToolInput: 'src/ledger/Push.js', tokens: { input: 133000, output: 15900, availability: 'observed' }, projectPath: README_PROJECTS.harbor, position: { tileX: 30, tileY: 29 } }),
        readmeAgent({ id: 'readme-flint', name: 'Flint', provider: 'grok', model: 'grok-composer', currentTool: 'SendMessage', currentToolInput: 'recipient_name=Rowan, message=Push lane is clear', tokens: { input: 27000, output: 2400, availability: 'observed' }, projectPath: README_PROJECTS.harbor, position: { tileX: 14, tileY: 21 } }),
        readmeAgent({ id: 'readme-cinder', name: 'Cinder', provider: 'grok', model: 'grok-4.20', status: AgentStatus.IDLE, tokens: { input: 18000, output: 1600, availability: 'observed' }, projectPath: README_PROJECTS.tidepool, position: { tileX: 21, tileY: 27 } }),
        readmeAgent({ id: 'readme-jade', name: 'Jade', provider: 'omp', underlyingProvider: 'deepseek', model: 'deepseek-flash', effort: 'low', currentTool: 'Bash', currentToolInput: 'npm run verify:render', tokens: { input: 76000, output: 5100, availability: 'observed' }, projectPath: README_PROJECTS.village, position: { tileX: 27, tileY: 37 } }),
        readmeAgent({ id: 'readme-onyx', name: 'Onyx', provider: 'omp', underlyingProvider: 'deepseek', model: 'deepseek-flash', effort: 'high', currentTool: 'Read', currentToolInput: 'file_path=src/gpu/GroundPass.js', tokens: { input: 118000, output: 8800, availability: 'observed' }, projectPath: README_PROJECTS.village, position: { tileX: 8, tileY: 15 } }),
        readmeAgent({ id: 'readme-basalt', name: 'Basalt', provider: 'omp', underlyingProvider: 'deepseek', model: 'deepseek-flash', effort: 'max', currentTool: 'Edit', currentToolInput: 'file_path=src/gpu/SeaPass.js', tokens: { input: 162000, output: 21400, availability: 'observed' }, projectPath: README_PROJECTS.village, position: { tileX: 25, tileY: 29 } }),
        readmeAgent({ id: 'readme-delphi', name: 'Delphi', provider: 'omp', underlyingProvider: 'deepseek', model: 'deepseek-reasoner', currentTool: 'WebFetch', currentToolInput: 'url=https://developer.mozilla.org/docs/Web/API/WebGPU_API', tokens: { input: 92000, output: 13700, availability: 'observed' }, projectPath: README_PROJECTS.village, position: { tileX: 24, tileY: 18 } }),
        readmeAgent({ id: 'readme-kestrel', name: 'Kestrel', provider: 'omp', underlyingProvider: 'zai', model: 'glm-5.4', currentTool: 'Task', currentToolInput: 'description=Audit the tidepool release notes', tokens: { input: 149000, output: 10900, availability: 'observed' }, projectPath: README_PROJECTS.tidepool, position: { tileX: 18, tileY: 21 } }),
        readmeAgent({ id: 'readme-lark', name: 'Lark', provider: 'omp', underlyingProvider: 'zai', model: 'glm-5.3-flash', status: AgentStatus.WAITING_ON_USER, waitReason: 'approval', pendingTool: 'Bash', promptDetail: 'Allow `rm -rf dist` before the rebuild?', signalSource: 'hook', awaitingSince: SCENARIO_TIME_BASE - 20_000, tokens: { input: 36000, output: 2700, availability: 'observed' }, projectPath: README_PROJECTS.tidepool, position: { tileX: 15, tileY: 22 } }),
        readmeAgent({ id: 'readme-sable', name: 'Sable', provider: 'opencode', underlyingProvider: 'anthropic', model: 'claude-sonnet-5-5', currentTool: 'TodoWrite', currentToolInput: 'Plan the lantern docs pass', todos: [{ subject: 'Rewrite the quick start', status: 'in_progress' }, { subject: 'Check every flag', status: 'pending' }], tokens: { input: 58000, output: 4400, availability: 'observed' }, projectPath: README_PROJECTS.lantern, position: { tileX: 24, tileY: 38 } }),
        readmeAgent({ id: 'readme-tansy', name: 'Tansy', provider: 'opencode', underlyingProvider: 'openai', model: 'gpt-5.5', currentTool: 'Write', currentToolInput: 'file_path=src/app/TidepoolStore.ts', tokens: { input: 71000, output: 9600, availability: 'observed' }, projectPath: README_PROJECTS.tidepool, position: { tileX: 28, tileY: 31 } }),
        readmeAgent({ id: 'deepseek-dsth_mpb5wjns_4d7a92c3', agentId: 'dsth_mpb5wjns_4d7a92c3', name: 'Cove', provider: 'deepseek', model: 'deepseek-v4-pro', effort: 'high', currentTool: 'Edit', currentToolInput: 'file_path=src/ledger/LedgerStore.ts', lastPrompt: 'Harden the ledger store against a torn write, then run the adapter fixture tests.', tokens: { input: 128000, output: 9600, cacheRead: 310000, availability: 'observed' }, projectPath: README_PROJECTS.harbor, position: { tileX: 13, tileY: 21 } }),
        readmeAgent({ id: 'zai-glmth_mpb63pdk_1e8b50af', agentId: 'glmth_mpb63pdk_1e8b50af', name: 'Alder', provider: 'zai', model: 'glm-5.4', effort: 'max', currentTool: 'Read', currentToolInput: 'file_path=docs/providers.md', lastPrompt: 'Check every provider flag against the adapters, then report the gaps.', tokens: { input: 96000, output: 7400, cacheRead: 540000, availability: 'observed' }, projectPath: README_PROJECTS.lantern, position: { tileX: 19, tileY: 21 } }),
    ],
    timeline: [
        { ts: 300, event: 'git:event', agentId: 'readme-astra', gitEvents: README_HARBOR_COMMITS },
        { ts: 500, event: 'git:event', agentId: 'readme-wren', gitEvents: README_VILLAGE_COMMITS },
    ],
    metadata: {
        qaTags: ['readme', 'marketing', 'multi-provider', 'dense'],
        atmosphere: {
            clock: { hours: 10, minutes: 30, seconds: 0, label: '10:30', phase: 'day' },
            weather: { type: 'clear', intensity: 0, windX: 0.2, seed: 4242 },
        },
        camera: { centerTile: { tileX: 15, tileY: 19 }, zoom: 1 },
    },
};

const MATERIAL_PILOT_SCENARIO = {
    id: 'material-pilot',
    label: 'Command material study',
    description: 'Sonnet fabric, Terra armor, and Command stone/banners under controlled light.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({ id: 'material-sonnet', name: 'Rowan', provider: 'claude', model: 'claude-sonnet-4-5', status: AgentStatus.WORKING, currentTool: 'Read', currentToolInput: '/sim/materials.md', position: { tileX: 17, tileY: 22 } }),
        agentSpec({ id: 'material-terra', name: 'Terra', provider: 'codex', model: 'gpt-5.6-terra', status: AgentStatus.WORKING, currentTool: 'Read', currentToolInput: '/sim/materials.md', position: { tileX: 19, tileY: 22 } }),
    ],
    timeline: [],
    metadata: { selectedAgentId: 'material-terra', qaTags: ['material', 'sonnet', 'terra', 'command'], camera: { centerTile: { tileX: 18, tileY: 22 }, zoom: 2 } },
};

export const MIDNIGHT_OIL_SCENARIO = {
    id: 'midnight-oil',
    label: 'Midnight oil',
    description: '23:10 clear night: working buildings lit, idle, waiting, and empty buildings dark.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'oil-forge',
            name: 'Ember',
            status: AgentStatus.WORKING,
            currentTool: 'Edit',
            currentToolInput: 'file_path=/src/anvil.js',
            position: { tileX: 25, tileY: 30 },
        }),
        agentSpec({
            id: 'oil-archive',
            name: 'Quill',
            status: AgentStatus.WORKING,
            currentTool: 'Read',
            currentToolInput: 'file_path=/docs/spec.md',
            position: { tileX: 8, tileY: 17 },
        }),
        agentSpec({
            id: 'oil-idle',
            name: 'Dozer',
            status: AgentStatus.IDLE,
            position: { tileX: 25, tileY: 37 },
        }),
        agentSpec({
            id: 'oil-waiting',
            name: 'Herald',
            status: AgentStatus.WAITING_ON_USER,
            currentTool: 'AskUserQuestion',
            pendingTool: 'AskUserQuestion',
            waitReason: 'question',
            position: { tileX: 15, tileY: 21 },
        }),
    ],
    // Visit intents are sticky for 8s and the inferred work cycle walks a
    // worker on to its next stop afterwards. Re-issuing the same building's
    // tool keeps Ember at the anvil and Quill at the desk for the capture
    // window; Ember finishes at 18s so the forge windows are seen falling dark.
    timeline: [
        ...[2500, 5000, 7500, 10000, 12500, 15000].flatMap((ts) => [
            { ts, agentId: 'oil-forge', tool: 'Edit', input: 'file_path=/src/anvil.js', status: AgentStatus.WORKING },
            { ts: ts + 400, agentId: 'oil-archive', tool: 'Read', input: 'file_path=/docs/spec.md', status: AgentStatus.WORKING },
        ]),
        { ts: 18000, agentId: 'oil-forge', tool: null, input: null, status: AgentStatus.COMPLETED, lastMessage: 'Anvil cooled' },
    ],
    metadata: {
        qaTags: ['night', 'midnight-oil', 'windows', 'lighting'],
        atmosphere: {
            phase: 'night',
            clock: { hours: 23, minutes: 10, seconds: 0, label: '23:10', phase: 'night' },
            weather: { type: 'clear', intensity: 0.18 },
        },
        camera: { centerTile: { tileX: 18, tileY: 25 }, zoom: 2.2 },
    },
};

// The Tavern's beer garden: idle villagers (the Opus, Sol and Luna sheets
// that author the drink strip, and a Sonnet that holds the drawn tankard)
// start in the yard and take its tables at once; a Sol researches at the
// Portal. Evening, so the patrons light the Tavern's windows and hearth.
const TAVERN_EVENING_SCENARIO = {
    id: 'tavern-evening',
    label: 'Tavern evening',
    description: '21:30 clear night: idle villagers drink at the Tavern tables while one researches at the Portal.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({ id: 'tavern-opus', name: 'Aurelia', model: 'claude-opus-5', position: { tileX: 22, tileY: 20 } }),
        agentSpec({ id: 'tavern-opus-2', name: 'Bramble', model: 'claude-opus-5', position: { tileX: 23, tileY: 20 } }),
        agentSpec({ id: 'tavern-sol', name: 'Solenne', provider: 'codex', model: 'gpt-6.1-sol', position: { tileX: 24, tileY: 20 } }),
        agentSpec({ id: 'tavern-luna', name: 'Lunette', provider: 'codex', model: 'gpt-6-luna', position: { tileX: 21, tileY: 20 } }),
        agentSpec({ id: 'tavern-sonnet', name: 'Pip', position: { tileX: 25, tileY: 20 } }),
        agentSpec({ id: 'tavern-luna-2', name: 'Selene', provider: 'codex', model: 'gpt-6-luna', position: { tileX: 20, tileY: 20 } }),
        agentSpec({
            id: 'tavern-researcher',
            name: 'Scout',
            provider: 'codex',
            model: 'gpt-6.1-sol',
            status: AgentStatus.WORKING,
            currentTool: 'WebSearch',
            currentToolInput: 'query=best ale in the isles',
            position: { tileX: 6, tileY: 34 },
        }),
    ],
    timeline: [5000, 13000, 21000, 29000, 37000, 45000].map((ts) => (
        { ts, agentId: 'tavern-researcher', tool: 'WebSearch', input: 'query=best ale in the isles', status: AgentStatus.WORKING }
    )),
    metadata: {
        qaTags: ['tavern', 'rest-seats', 'night', 'lighting'],
        atmosphere: {
            phase: 'night',
            clock: { hours: 21, minutes: 30, seconds: 0, label: '21:30', phase: 'night' },
            weather: { type: 'clear', intensity: 0.1 },
        },
        camera: { centerTile: { tileX: 23, tileY: 19 }, zoom: 2.6 },
    },
};

// The Tavern full of leads waiting on their own subagents (Q1): fourteen
// sessions blocked on an `Agent` / `wait_agent` call, aged across the shared
// 1/5/15-min wait ladder, so the seats fill, the overflow stands at the
// Tavern, and the plaque carries the tally and the oldest wait.
const TAVERN_CROWD_WAITS_MIN = [47, 38, 31, 24, 19, 16, 13, 11, 9, 7, 6, 4, 3, 2];
const TAVERN_CROWD_SCENARIO = {
    id: 'tavern-crowd',
    label: 'Tavern crowd',
    description: '17:30 clear: fourteen leads wait on their subagents, 2 to 47 minutes; eight seated, six standing at the Tavern.',
    timeBase: SCENARIO_TIME_BASE,
    agents: TAVERN_CROWD_WAITS_MIN.map((minutes, index) => {
        const codex = index % 3 === 1;
        return agentSpec({
            id: `tavern-lead-${index + 1}`,
            name: `Lead ${index + 1}`,
            provider: codex ? 'codex' : 'claude',
            model: codex ? 'gpt-6-luna' : 'claude-opus-5',
            status: AgentStatus.WORKING,
            turnState: 'tool_pending',
            pendingTool: codex ? 'wait_agent' : 'Agent',
            pendingSince: SCENARIO_TIME_BASE - minutes * 60_000,
            currentTool: codex ? 'wait_agent' : 'Agent',
            currentToolInput: 'description=review lane',
            projectPath: `/sim/repos/tavern-${index % 4}`,
            position: { tileX: 19 + (index % 5), tileY: 21 + Math.floor(index / 5) },
        });
    }),
    timeline: [],
    metadata: {
        qaTags: ['tavern', 'rest-seats', 'subagent-wait', 'plaque'],
        atmosphere: {
            phase: 'day',
            clock: { hours: 17, minutes: 30, seconds: 0, label: '17:30', phase: 'day' },
            weather: { type: 'clear', intensity: 0.1 },
        },
        camera: { centerTile: { tileX: 21, tileY: 19 }, zoom: 2.4 },
    },
};

// AG-5 / AG-6 — the stuck squad. Four leads wait on their subagents at the
// Tavern. Lead 1's child waits on the operator (Command queue) and lead 2's
// child errored (Pharos): both leads stand up and face their child. Lead 3's
// child is rate-limited and lead 4's still works, so those two stay seated.
// A rate-limited and an errored villager with no lead hold their distress
// poses at the Pharos beside the children.
const squadLead = (index, minutes, codex = false) => agentSpec({
    id: `squad-lead-${index}`,
    name: `Lead ${index}`,
    provider: codex ? 'codex' : 'claude',
    model: codex ? 'gpt-6-luna' : 'claude-opus-5',
    status: AgentStatus.WORKING,
    turnState: 'tool_pending',
    pendingTool: codex ? 'wait_agent' : 'Agent',
    pendingSince: SCENARIO_TIME_BASE - minutes * 60_000,
    currentTool: codex ? 'wait_agent' : 'Agent',
    currentToolInput: 'description=review lane',
    projectPath: `/sim/repos/squad-${index}`,
    position: { tileX: 20 + index, tileY: 20 },
});
const squadChild = (index, extra) => agentSpec({
    id: `squad-child-${index}`,
    name: `Child ${index}`,
    model: 'claude-sonnet-5',
    agentType: 'subagent',
    parentId: `squad-lead-${index}`,
    projectPath: `/sim/repos/squad-${index}`,
    ...extra,
});
const SQUAD_DISTRESS_SCENARIO = {
    id: 'squad-distress',
    label: 'Squad distress',
    description: 'Tavern leads whose children wait on you or errored stand up; errored and rate-limited villagers hold their distress poses at the Pharos.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        squadLead(1, 12),
        squadLead(2, 7, true),
        squadLead(3, 20),
        squadLead(4, 3),
        squadChild(1, {
            status: AgentStatus.WAITING_ON_USER,
            waitReason: 'approval',
            pendingTool: 'Bash',
            promptDetail: 'Allow `npm publish --dry-run`?',
            signalSource: 'hook',
            awaitingSince: SCENARIO_TIME_BASE - 3 * 60_000,
            position: { tileX: 15, tileY: 22 },
        }),
        squadChild(2, {
            status: AgentStatus.ERRORED,
            lastMessage: 'Push rejected',
            position: { tileX: 27, tileY: 15 },
        }),
        squadChild(3, {
            status: AgentStatus.RATE_LIMITED,
            lastMessage: 'Rate limit window active',
            position: { tileX: 28, tileY: 16 },
        }),
        squadChild(4, {
            status: AgentStatus.WORKING,
            currentTool: 'Read',
            currentToolInput: 'file_path=src/ledger/BranchRows.js',
            position: { tileX: 8, tileY: 17 },
        }),
        agentSpec({
            id: 'squad-solo-errored',
            name: 'Flint',
            provider: 'codex',
            model: 'gpt-6-astra',
            status: AgentStatus.ERRORED,
            lastMessage: 'Push rejected',
            position: { tileX: 28, tileY: 14 },
        }),
        agentSpec({
            id: 'squad-solo-limited',
            name: 'Gauge',
            provider: 'gemini',
            model: 'gemini-3.1-pro',
            status: AgentStatus.RATE_LIMITED,
            lastMessage: 'Rate limit window active',
            position: { tileX: 27, tileY: 14 },
        }),
    ],
    timeline: [],
    metadata: {
        qaTags: ['tavern', 'subagent-wait', 'distress', 'watchtower-alert'],
        atmosphere: {
            phase: 'day',
            clock: { hours: 14, minutes: 0, seconds: 0, label: '14:00', phase: 'day' },
            weather: { type: 'clear', intensity: 0.1 },
        },
        camera: { centerTile: { tileX: 23, tileY: 17 }, zoom: 2 },
    },
};

// Sprite review lineup (model sprites pass 2): the supporting cast beside two
// hero references, idle on the Tavern's yard so each body is judged on grass
// and path at one zoom, then drifts to the tables to show its seat and drink.
const lineup = (id, name, provider, model, tileX, extra = {}) => agentSpec({
    id: `lineup-${id}`, name, provider, model, position: { tileX, tileY: 22 }, ...extra,
});

const MODEL_LINEUP_SCENARIO = {
    id: 'model-lineup',
    label: 'Model lineup',
    description: 'Sprite review: both GLM, Fable and Astra bodies, GLM Flash, Sonnet, Haiku, Mythos and the three DeepSeek Flash rungs beside Opus and Luna.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        lineup('opus-hero', 'Opus', 'claude', 'claude-opus-5', 14),
        lineup('fable', 'Fable', 'claude', 'claude-fable-5-1', 15),
        lineup('sonnet', 'Sonnet', 'claude', 'claude-sonnet-5', 16),
        lineup('haiku', 'Haiku', 'claude', 'claude-haiku-4-5', 17),
        // The two ids hash to the grandmaster and the abbot body.
        lineup('glm', 'GLM', 'omp', 'glm-5.3', 18, { underlyingProvider: 'zai' }),
        lineup('glm-b', 'GLM Abbot', 'omp', 'glm-5.3', 19, { underlyingProvider: 'zai' }),
        lineup('glm-flash', 'GLM Flash', 'omp', 'glm-5.3-flash', 20, { underlyingProvider: 'zai' }),
        lineup('ds-flash-3', 'DS Flash', 'omp', 'deepseek-flash', 21, { underlyingProvider: 'deepseek' }),
        lineup('ds-flash-high-2', 'DS high', 'omp', 'deepseek-flash', 22, { underlyingProvider: 'deepseek', effort: 'high' }),
        lineup('ds-flash-xhigh-2', 'DS xhigh', 'omp', 'deepseek-flash', 23, { underlyingProvider: 'deepseek', effort: 'xhigh' }),
        lineup('luna', 'Luna', 'codex', 'gpt-6-luna', 24),
        lineup('mythos', 'Mythos', 'claude', 'claude-mythos-5-2', 25),
        // These ids hash to the second Fable body and to each Astra body.
        lineup('fable-b-4', 'Fable Scribe', 'claude', 'claude-fable-5-1', 26),
        lineup('astra-2', 'Astra', 'codex', 'gpt-6.2-astra', 27),
        lineup('astra-plume-2', 'Astra Plume', 'codex', 'gpt-6.2-astra', 28),
        // Google Gemini Periodic-Element Alchemists & Flash (Antigravity + Gemini)
        lineup('carbon-master', 'Carbon', 'antigravity', 'gemini-4-carbon', 29, { effort: 'high' }),
        lineup('carbon-crucible', 'Carbon Crucible', 'antigravity', 'gemini-4-carbon', 30, { effort: 'high' }),
        lineup('argon-2', 'Argon', 'antigravity', 'gemini-4-argon', 31),
        lineup('argon', 'Argon Artificer', 'antigravity', 'gemini-4-argon', 32),
        lineup('neon-2', 'Neon', 'antigravity', 'gemini-4-neon', 33, { effort: 'xhigh' }),
        lineup('neon-b', 'Neon Inquisitor', 'antigravity', 'gemini-4-neon', 34, { effort: 'high' }),
        lineup('hydrogen', 'Hydrogen', 'antigravity', 'gemini-4-hydrogen', 35),
        lineup('hydrogen-b', 'Hydrogen Scout', 'antigravity', 'gemini-4-hydrogen', 36),
        lineup('helium', 'Helium', 'antigravity', 'gemini-helium', 37, { effort: 'high' }),
        lineup('gemini-flash', 'Gemini Flash', 'antigravity', 'gemini-3.8-flash', 38),
    ],
    timeline: [],
    metadata: {
        qaTags: ['sprites', 'lineup', 'scale'],
        camera: { centerTile: { tileX: 21, tileY: 22 }, zoom: 2.6 },
    },
};

// Follow the open paving into Command Plaza, with a wider gap for the
// fountain. A horizontal screen row crosses the Command and Tavern roofs.
const neonReviewBody = { provider: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh', spriteId: 'agent.gemini.neon' };
function neonReviewAgent(key, name, tileX, chiefOfStaffScope, { tileY = 20.25, repo = null, ...extra } = {}) {
    const { provider, model, effort } = neonReviewBody;
    return agentSpec({
        id: agentIdForBody(`cos-${key}`, neonReviewBody), name, provider, model, effort, chiefOfStaffScope,
        ...(repo ? { repoRoot: `/sim/${repo}`, projectPath: `/sim/${repo}` } : {}),
        position: { tileX, tileY }, ...extra,
    });
}

const chiefs = [
    // Keep the approval plate uphill of the entire cast.
    neonReviewAgent('global-alert', 'Celestial Sovereign', 6.375, 'global', {
        status: AgentStatus.WAITING_ON_USER, waitReason: 'approval', pendingTool: 'Bash',
        promptDetail: 'Approve the command?', awaitingSince: SCENARIO_TIME_BASE - 60_000,
    }),
    neonReviewAgent('regular', 'Regular Neon', 8.875, null),
    neonReviewAgent('pharos', 'Harbor Vigilant', 11.125, 'project', { repo: 'pharos-watch' }),
    neonReviewAgent('claudeville', 'Bardcore Chronicler', 13.375, 'project', { repo: 'claude-ville' }),
    neonReviewAgent('hobotnica', 'Kraken-Cloak Weaver', 16.125, 'project', { repo: 'hobotnica' }),
    neonReviewAgent('project', 'Project CoS', 18.25, 'project', {
        repo: 'other-repo', status: AgentStatus.WORKING, currentTool: 'Read', tileY: 19.625,
    }),
];

const CHIEF_OF_STAFF_SCENARIO = {
    id: 'chief-of-staff',
    label: 'Chief of Staff Pantheon',
    description: 'The Sovereign of the Celestial Scales, four Project Chiefs and an ordinary Neon on Command Plaza.',
    timeBase: SCENARIO_TIME_BASE,
    agents: chiefs,
    timeline: chiefs.map(({ id, position, chiefOfStaffScope, projectPath, repoRoot }) => ({
        ts: 0, event: 'agent:observed', agentId: id,
        update: { chiefOfStaffScope, projectPath, repoRoot, simLineupPose: { ...position, direction: 1, selected: id === chiefs[0].id } },
    })),
    metadata: {
        qaTags: ['chief-of-staff', 'neon', 'lineup', 'selection', 'attention'],
        selectedAgentId: chiefs[0].id,
        motionScale: 0,
        camera: { centerTile: { tileX: 11.375, tileY: 19.25 }, zoom: 2, opening: false },
    },
};

export const CACHE_ORE_SCENARIO = {
    id: 'cache-ore',
    label: 'Cache ore',
    description: 'Three mine carts compare fresh-input ore with half-warm and crystal-heavy cache reads.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'ore-fresh',
            name: 'Flint',
            provider: 'codex',
            model: CODEX_MODEL,
            status: AgentStatus.WORKING,
            currentTool: 'Read',
            currentToolInput: 'file_path=/sim/cache/fresh.js',
            position: { tileX: 11, tileY: 35 },
            tokens: { input: 30000, output: 4000, cacheRead: 2000, availability: 'observed' },
        }),
        agentSpec({
            id: 'ore-balanced',
            name: 'Quartz',
            provider: 'claude',
            model: CLAUDE_MODEL,
            status: AgentStatus.WORKING,
            currentTool: 'Read',
            currentToolInput: 'file_path=/sim/cache/balanced.js',
            position: { tileX: 13, tileY: 35 },
            tokens: { input: 20000, output: 5000, cacheRead: 20000, availability: 'observed' },
        }),
        agentSpec({
            id: 'ore-crystal',
            name: 'Frost',
            provider: 'claude',
            model: CLAUDE_MODEL,
            status: AgentStatus.WORKING,
            currentTool: 'Read',
            currentToolInput: 'file_path=/sim/cache/warm.js',
            position: { tileX: 15, tileY: 35 },
            tokens: { input: 20000, output: 6000, cacheRead: 80000, availability: 'observed' },
        }),
    ],
    timeline: [
        { ts: 1000, agentId: 'ore-fresh', tool: 'Read', input: 'file_path=/sim/cache/fresh.js', status: AgentStatus.WORKING, tokens: { input: 30000, output: 4000, cacheRead: 2000 } },
        { ts: 1000, agentId: 'ore-balanced', tool: 'Read', input: 'file_path=/sim/cache/balanced.js', status: AgentStatus.WORKING, tokens: { input: 20000, output: 5000, cacheRead: 20000 } },
        { ts: 1000, agentId: 'ore-crystal', tool: 'Read', input: 'file_path=/sim/cache/warm.js', status: AgentStatus.WORKING, tokens: { input: 20000, output: 6000, cacheRead: 80000 } },
        { ts: 8000, agentId: 'ore-fresh', tool: 'Read', input: 'file_path=/sim/cache/fresh-next.js', status: AgentStatus.WORKING, tokens: { input: 30150, output: 4000, cacheRead: 2000 } },
        { ts: 8000, agentId: 'ore-balanced', tool: 'Read', input: 'file_path=/sim/cache/balanced-next.js', status: AgentStatus.WORKING, tokens: { input: 20075, output: 5000, cacheRead: 20075 } },
        { ts: 8000, agentId: 'ore-crystal', tool: 'Read', input: 'file_path=/sim/cache/warm-next.js', status: AgentStatus.WORKING, tokens: { input: 20015, output: 6000, cacheRead: 80135 } },
    ],
    metadata: {
        qaTags: ['cache-ore', 'mine-ritual', 'honest-absence'],
        expectedAgentCount: 3,
        expectedWorkingCount: 3,
        camera: { centerTile: { tileX: 13, tileY: 34 }, zoom: 2.2 },
    },
};

const TASKBOARD_PHASED_TODOS = [
    { subject: 'Set a neutral resting silhouette', status: 'completed', phase: 'Resting frame' },
    { subject: 'Balance the planted foot spacing', status: 'completed', phase: 'Resting frame' },
    { subject: 'Relax the shoulders and hands', status: 'completed', phase: 'Resting frame' },
    { subject: 'Align the head over the torso', status: 'pending', phase: 'Resting frame' },
    { subject: 'Clarify the coat hem at rest', status: 'pending', phase: 'Resting frame' },
    { subject: 'Separate the satchel from the hip', status: 'pending', phase: 'Resting frame' },
    { subject: 'Clean the boots against the ground', status: 'pending', phase: 'Resting frame' },
    { subject: 'Lock the final resting palette', status: 'pending', phase: 'Resting frame' },
    { subject: 'Make the face readable at one times zoom', status: 'in_progress', phase: 'Recognizability' },
    { subject: 'Strengthen the hair silhouette', status: 'pending', phase: 'Recognizability' },
    { subject: 'Separate skin and collar values', status: 'pending', phase: 'Recognizability' },
    { subject: 'Preserve the eye line in every direction', status: 'pending', phase: 'Recognizability' },
    { subject: 'Match the side-view nose profile', status: 'pending', phase: 'Recognizability' },
    { subject: 'Keep the satchel as the identity cue', status: 'pending', phase: 'Recognizability' },
    { subject: 'Check the rear-view hair mass', status: 'pending', phase: 'Recognizability' },
    { subject: 'Review the shared eight-way palette', status: 'pending', phase: 'Recognizability' },
    { subject: 'Add weight to the first walk contact', status: 'pending', phase: 'Life' },
    { subject: 'Lift the passing pose cleanly', status: 'pending', phase: 'Life' },
    { subject: 'Settle the stride without foot slide', status: 'pending', phase: 'Life' },
    { subject: 'Keep the satchel motion restrained', status: 'pending', phase: 'Life' },
    { subject: 'Hold a static reduced-motion frame', status: 'pending', phase: 'Life' },
    { subject: 'Review the loop at village scale', status: 'pending', phase: 'Life' },
    { subject: 'Run the final character sheet audit', status: 'pending', phase: 'Closure' },
    { subject: 'Capture the recognizability proof', status: 'pending', phase: 'Closure' },
];

const TASKBOARD_LIVE_SCENARIO = {
    id: 'taskboard-live',
    label: 'Taskboard live',
    description: 'Selected and pinned TodoWrite plans exercise truthful chalk progress and fallback.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'sim-todo-lead',
            name: 'Wren',
            provider: 'claude',
            status: AgentStatus.WORKING,
            currentTool: 'Edit',
            lastPrompt: 'Refactor the plank renderer and verify the board fixtures',
            todos: TASKBOARD_PHASED_TODOS,
            position: { tileX: 23, tileY: 37 },
            projectPath: '/sim/repos/board',
        }),
        agentSpec({
            id: 'sim-todo-pin',
            name: 'Rune',
            provider: 'claude',
            status: AgentStatus.WORKING,
            currentTool: 'Read',
            todos: [{ subject: 'Audit chalk contrast', status: 'pending' }],
            position: { tileX: 27, tileY: 37 },
            projectPath: '/sim/repos/board',
        }),
    ],
    timeline: [
        {
            ts: 3500,
            agentId: 'sim-todo-lead',
            tool: 'TodoWrite',
            status: AgentStatus.WORKING,
            todos: TASKBOARD_PHASED_TODOS,
        },
        {
            ts: 14000,
            agentId: 'sim-todo-lead',
            tool: null,
            status: AgentStatus.WORKING,
            todos: [],
        },
    ],
    metadata: {
        qaTags: ['taskboard', 'todos', 'pin-fallback', 'chalk'],
        selectedAgentId: 'sim-todo-lead',
        pinnedAgentIds: ['sim-todo-lead', 'sim-todo-pin'],
        camera: { centerTile: { tileX: 25, tileY: 35 }, zoom: 2.2 },
    },
};
const STALE_CARGO_TIME_BASE = Date.now();
const staleCargoCommit = ({ id, project, branch, ageMs, label, sha }) => ({
    ...gitEvent({
        id,
        type: 'commit',
        project,
        branch,
        targetRef: branch,
        label,
        command: `git commit -m "${label}"`,
        sha,
        inferred: true,
        upstream: `origin/${branch}`,
    }),
    timestamp: STALE_CARGO_TIME_BASE - ageMs,
});
const STALE_ALPHA_COMMITS = [
    staleCargoCommit({ id: 'stale-alpha-1', project: '/sim/repos/alpha', branch: 'main', ageMs: 2 * 86400000, label: 'Start cargo ledger', sha: 'a1000001' }),
    staleCargoCommit({ id: 'stale-alpha-2', project: '/sim/repos/alpha', branch: 'main', ageMs: 36 * 3600000, label: 'Refine cargo labels', sha: 'a1000002' }),
    staleCargoCommit({ id: 'stale-alpha-3', project: '/sim/repos/alpha', branch: 'main', ageMs: 25 * 3600000, label: 'Sort the manifest', sha: 'a1000003' }),
    staleCargoCommit({ id: 'stale-alpha-4', project: '/sim/repos/alpha', branch: 'main', ageMs: 5 * 3600000, label: 'Polish the gangway', sha: 'a1000004' }),
];
const STALE_BETA_COMMITS = [
    staleCargoCommit({ id: 'stale-beta-1', project: '/sim/repos/beta', branch: 'feature/leaks', ageMs: 6 * 86400000, label: 'Patch the oldest leak', sha: 'b2000001' }),
    staleCargoCommit({ id: 'stale-beta-2', project: '/sim/repos/beta', branch: 'feature/leaks', ageMs: 5 * 86400000, label: 'Seal the cargo hold', sha: 'b2000002' }),
];

const STALE_CARGO_SCENARIO = {
    id: 'stale-cargo',
    label: 'Stale cargo',
    description: 'Age-sorted pending branches light the Command pond lantern braid.',
    timeBase: STALE_CARGO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'sim-stale-alpha',
            name: 'Alpha',
            status: AgentStatus.WORKING,
            currentTool: 'Bash',
            currentToolInput: 'command=git status --short',
            projectPath: '/sim/repos/alpha',
            position: { tileX: 15, tileY: 22 },
            gitEvents: STALE_ALPHA_COMMITS,
        }),
        agentSpec({
            id: 'sim-stale-beta',
            name: 'Beta',
            status: AgentStatus.WORKING,
            currentTool: 'Bash',
            currentToolInput: 'command=git log origin/feature/leaks..feature/leaks',
            projectPath: '/sim/repos/beta',
            position: { tileX: 18, tileY: 22 },
            gitEvents: STALE_BETA_COMMITS,
        }),
    ],
    timeline: [],
    metadata: {
        qaTags: ['git', 'stale-cargo', 'harbor-age'],
        expectedOldestBranches: ['feature/leaks', 'main'],
        expectedBridgeLanterns: 2,
        camera: { centerTile: { tileX: 17, tileY: 22 }, zoom: 2.6 },
    },
};

// FK-8 — the 2026-11-19 council in miniature: one lead whose open turn is
// pending on `Poll` while its crew works, four coloured teammates on the
// implicit `session-<lead>` team, four headless MCP jobs in their own
// directory, and a twelve-member workflow fan-out. Every child names the lead
// as its parent, so the crew is 20 bodies. Synthetic and structural only.
const COUNCIL_LEAD_ID = 'sim-council-lead';
const COUNCIL_PROJECT = '/sim/repos/council';
const COUNCIL_TEAMMATES = [
    { slug: 'eye', color: 'blue', tool: 'Read', input: 'file_path=src/presentation/character-mode/CouncilRing.js', tile: { tileX: 23, tileY: 18 } },
    { slug: 'folk', color: 'green', tool: 'Grep', input: 'pattern=parentSessionId', tile: { tileX: 25, tileY: 19 } },
    { slug: 'truth', color: 'yellow', tool: 'Bash', input: 'command=npm run test:integration', tile: { tileX: 27, tileY: 15 } },
    { slug: 'experiences', color: 'purple', tool: 'Edit', input: 'file_path=docs/world-visual-qa-checklist.md', tile: { tileX: 9, tileY: 18 } },
];
const COUNCIL_MCP_JOBS = ['lane-sidebar', 'lane-crew', 'lane-lineage', 'lane-engine'];
const COUNCIL_WORKFLOW_COUNT = 12;

const COUNCIL_FLEET_SCENARIO = {
    id: 'council-fleet',
    label: 'Council fleet',
    description: 'A lead waits in Poll on four coloured teammates, four MCP jobs and a twelve-member workflow fan-out: one crew of 20.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: COUNCIL_LEAD_ID,
            name: 'Council',
            model: 'claude-fable-5-2',
            effort: 'xhigh',
            status: AgentStatus.WORKING,
            turnState: 'tool_pending',
            pendingTool: 'Poll',
            pendingSince: SCENARIO_TIME_BASE - 6 * 60_000,
            backgroundPending: { count: 4, kinds: ['teammate'], since: SCENARIO_TIME_BASE - 9 * 60_000 },
            script: { tool: 'Poll', description: 'Wait for the four council lanes', since: SCENARIO_TIME_BASE - 6 * 60_000 },
            lastTool: 'Read',
            lastToolInput: 'file_path=docs/design-decisions.md',
            projectPath: COUNCIL_PROJECT,
            position: { tileX: 18, tileY: 20 },
        }),
        ...COUNCIL_TEAMMATES.map(({ slug, color, tool, input, tile }, index) => agentSpec({
            id: `sim-council-0${index + 1}`,
            name: `council-0${index + 1}-${slug}`,
            model: 'claude-opus-5',
            effort: 'xhigh',
            agentType: 'sub-agent',
            subagentKind: 'general-purpose',
            agentColor: color,
            teamName: `session-${COUNCIL_LEAD_ID}`,
            parentId: COUNCIL_LEAD_ID,
            status: AgentStatus.WORKING,
            currentTool: tool,
            currentToolInput: input,
            projectPath: COUNCIL_PROJECT,
            position: tile,
        })),
        ...COUNCIL_MCP_JOBS.map((label, index) => agentSpec({
            id: `sim-council-mcp-${index + 1}`,
            name: label,
            provider: 'codex',
            model: 'gpt-6.2-astra',
            effort: 'high',
            agentType: 'sub-agent',
            subagentKind: 'mcp',
            parentId: COUNCIL_LEAD_ID,
            status: AgentStatus.WORKING,
            currentTool: 'exec_command',
            currentToolInput: 'cmd=npm run validate:quick',
            projectPath: `/sim/jobs/codex-cc-mcp/${label}`,
            position: { tileX: 12 + index * 2, tileY: 26 },
        })),
        ...Array.from({ length: COUNCIL_WORKFLOW_COUNT }, (_, index) => agentSpec({
            id: `sim-council-wf-${String(index + 1).padStart(2, '0')}`,
            name: `sweep-${String(index + 1).padStart(2, '0')}`,
            model: 'claude-haiku-4-5',
            agentType: 'workflow-subagent',
            workflowId: 'wf-council-sweep',
            workflowName: 'council-sweep',
            parentId: COUNCIL_LEAD_ID,
            status: index % 3 === 2 ? AgentStatus.IDLE : AgentStatus.WORKING,
            currentTool: index % 3 === 2 ? null : (index % 2 ? 'Grep' : 'Read'),
            currentToolInput: index % 3 === 2 ? null : `file_path=src/sweep/part-${index + 1}.js`,
            projectPath: COUNCIL_PROJECT,
            position: { tileX: 14 + (index % 6) * 2, tileY: 30 + Math.floor(index / 6) * 2 },
        })),
    ],
    timeline: [],
    metadata: {
        qaTags: ['fleet', 'parent-child', 'squad', 'sidebar-nesting', 'subagent-wait'],
        selectedAgentId: COUNCIL_LEAD_ID,
        expectedCrewSize: 20,
        camera: { centerTile: { tileX: 19, tileY: 22 }, zoom: 2 },
    },
};

// Minutes since each lead's turn closed.
const YOUR_MOVE_LEADS = [
    { name: 'Ledger', minutes: 190, tile: [16, 21] },
    { name: 'Compass', minutes: 74, tile: [23, 18] },
    { name: 'Quarry', minutes: 41, tile: [12, 34] },
    { name: 'Lantern', minutes: 26, tile: [30, 19] },
    { name: 'Harrow', minutes: 12, tile: [27, 35] },
    { name: 'Sparrow', minutes: 4, tile: [9, 18] },
    { name: 'Thimble', minutes: 0.5, tile: [20, 27] },
];

const YOUR_MOVE_SCENARIO = {
    id: 'your-move',
    label: 'Your move',
    description: 'Seven finished leads wait for the next prompt while one asks a question, one errors and three work (two of them coloured teammates).',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        ...YOUR_MOVE_LEADS.map(({ name, minutes, tile: [tileX, tileY] }, index) => agentSpec({
            id: `sim-move-${index + 1}`,
            name,
            status: AgentStatus.COMPLETED,
            turnState: 'awaiting_input',
            awaitingSince: SCENARIO_TIME_BASE - minutes * 60_000,
            position: { tileX, tileY },
            projectPath: '/sim/repos/your-move',
        })),
        agentSpec({
            id: 'sim-move-question',
            name: 'Bellkeep',
            status: AgentStatus.WAITING_ON_USER,
            waitReason: 'question',
            awaitingSince: SCENARIO_TIME_BASE - 2 * 60_000,
            position: { tileX: 18, tileY: 24 },
            projectPath: '/sim/repos/your-move',
        }),
        agentSpec({
            id: 'sim-move-error',
            name: 'Anvil',
            status: AgentStatus.ERRORED,
            position: { tileX: 10, tileY: 27 },
            projectPath: '/sim/repos/your-move',
        }),
        ...['blue', 'orange', null].map((agentColor, index) => agentSpec({
            id: `sim-move-worker-${index + 1}`,
            name: ['Scribe', 'Mason', 'Weaver'][index],
            model: index === 0 ? 'claude-sonnet-4-6' : CLAUDE_MODEL,
            agentColor,
            status: AgentStatus.WORKING,
            currentTool: ['Read', 'Edit', 'Bash'][index],
            currentToolInput: ['file_path=docs/plan.md', 'file_path=src/kiln.js', 'command=npm test'][index],
            position: [{ tileX: 9, tileY: 20 }, { tileX: 10, tileY: 25 }, { tileX: 21, tileY: 21 }][index],
            projectPath: '/sim/repos/your-move',
        })),
    ],
    timeline: [],
    metadata: {
        qaTags: ['your-move', 'attention', 'crew-colour'],
        camera: { centerTile: { tileX: 19, tileY: 24 }, zoom: 1 },
    },
};

const LIGHTHOUSE_WATCH_SCENARIO = {
    id: 'lighthouse-watch',
    label: 'Lighthouse watch',
    description: 'One agent keeps the watch at the Lighthouse (Monitor, then a CI watch) for the Pharos light characteristic.',
    timeBase: SCENARIO_TIME_BASE,
    agents: [
        agentSpec({
            id: 'sim-keeper',
            name: 'Keeper',
            status: AgentStatus.WORKING,
            currentTool: 'Monitor',
            currentToolInput: 'command=until curl -sf localhost:8080/health; do sleep 5; done',
            position: { tileX: 27, tileY: 14 },
            projectPath: '/sim/repos/keeper',
            tokens: { input: 9000, output: 1200 },
        }),
    ],
    timeline: [],
    metadata: {
        qaTags: ['lighthouse', 'watch', 'night'],
        camera: { centerTile: { tileX: 28, tileY: 10 }, zoom: 2 },
    },
};

const WORLD_SCENARIOS = [
    NO_AGENTS_SCENARIO,
    ONE_WORKING_AGENT_SCENARIO,
    DENSE_AGENTS_SCENARIO,
    DENSE_100_AGENTS_SCENARIO,
    PERF_1_AGENTS_SCENARIO,
    PERF_10_AGENTS_SCENARIO,
    PERF_25_AGENTS_SCENARIO,
    PERF_50_AGENTS_SCENARIO,
    PARENT_SUBAGENTS_SCENARIO,
    TEAM_GATHER_SCENARIO,
    MIXED_TOOLS_SCENARIO,
    MULTI_PROVIDER_SHOWCASE_SCENARIO,
    README_SHOWCASE_SCENARIO,
    LIGHTHOUSE_WATCH_SCENARIO,
    MATERIAL_PILOT_SCENARIO,
    GIT_HARBOR_SCENARIO,
    FAILED_PUSH_SCENARIO,
    WAITING_ON_USER_SCENARIO,
    MANY_WAITING_SCENARIO,
    QUOTA_RATE_LIMIT_SCENARIO,
    RELEASE_PARADE_SCENARIO,
    BUILDING_INSPECTION_REPLAY_SCENARIO,
    SELECTED_BEHIND_BUILDING_SCENARIO,
    STORM_NIGHT_REDUCED_MOTION_SCENARIO,
    MIDNIGHT_OIL_SCENARIO,
    TAVERN_EVENING_SCENARIO,
    TAVERN_CROWD_SCENARIO,
    SQUAD_DISTRESS_SCENARIO,
    MODEL_LINEUP_SCENARIO,
    CHIEF_OF_STAFF_SCENARIO,
    CACHE_ORE_SCENARIO,
    TASKBOARD_LIVE_SCENARIO,
    STALE_CARGO_SCENARIO,
    COUNCIL_FLEET_SCENARIO,
    YOUR_MOVE_SCENARIO,
    ...[50, 100, 150].map(buildLiveParityScenario),
];

const WORLD_SCENARIO_BY_ID = new Map(WORLD_SCENARIOS.map((scenario) => [scenario.id, scenario]));

export function getWorldScenario(id = DEFAULT_WORLD_SCENARIO_ID) {
    const performanceMatch = /^perf-(\d+)-agents(-46models)?$/.exec(String(id));
    if (performanceMatch) {
        const count = Number(performanceMatch[1]);
        if (Number.isInteger(count) && count >= 1 && count <= PERF_MAX_AGENTS) {
            return performanceMatch[2] ? buildAllModelsPerformanceScenario(count) : buildPerformanceScenario(count);
        }
    }
    const overload = OVERLOAD_SCENARIO_BUILDERS.get(id);
    if (overload) return overload();
    const found = WORLD_SCENARIO_BY_ID.get(id);
    if (found) return found;
    if (id !== undefined && id !== null && id !== '') {
        console.warn(`[WorldScenarios] Unknown scenario "${id}"; falling back to "${DEFAULT_WORLD_SCENARIO_ID}".`);
    }
    return WORLD_SCENARIO_BY_ID.get(DEFAULT_WORLD_SCENARIO_ID);
}

export function listWorldScenarios() {
    const overload = [...OVERLOAD_SCENARIO_BUILDERS.values()].map(build => build());
    return [...WORLD_SCENARIOS, ...overload].map((scenario) => ({
        id: scenario.id,
        label: scenario.label,
        description: scenario.description,
        metadata: clonePlain(scenario.metadata || {}),
    }));
}
