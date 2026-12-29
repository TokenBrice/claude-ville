// The workshop model (plan 5.1, 5.4; FOL-1, FOL-4, FOL-7, SIG-4, SIG-11).
// Pure and Web-Audio-free: it reads the audio-owned World model — non-stale
// `working` agents and `classifyTool(currentTool, input)` — so it behaves
// the same in World and Dashboard (where `tool:invoked` never fires), and
// turns them into per-building densities the Town band's percussion
// follows (BgmDirector.percussionDensities).
//
// Work is density, never one sound per call (D8): tool starts over the last
// minute raise a building's accent *rate* through a saturating law whose slope
// never reaches one. Stale agents, a lost link and `working === 0`
// contribute nothing (S6, C-FOL-5).
//
// Optional `memory` (createWorkshopMemory) carries what one observation cannot:
// tool-start history and token beats for the Mine. Time is
// always passed in (the wall clock).

import { classifyTool as classifyToolIdentity } from '../../../domain/services/ToolIdentity.js';
import { TokenUsage } from '../../../domain/value-objects/TokenUsage.js';
import { isAudibleAgent } from './AudibleWorld.js';

// Tool starts count toward a building's density for this long.
const DENSITY_WINDOW_MS = 60_000;
// Accent rate (per minute) = CAP · (1 − e^(−starts/KNEE)): monotonic in
// density, saturating, and with slope CAP/KNEE < 1 it is always below the
// start rate — never one accent per call.
export const ACCENT_CAP_PER_MIN = 18;
const ACCENT_KNEE_PER_MIN = 24;
// A token delta this large between observations is one Mine beat (the Mine's
// worker is token burn; LandmarkActivity's ritual threshold).
const TOKEN_BEAT_MIN = 256;
// An agent works the Mine while its last token beat is this recent.
const MINE_ACTIVE_MS = 12_000;
export const BUILDING_IDS = Object.freeze(['forge', 'archive', 'mine', 'taskboard', 'portal', 'command', 'harbor']);

export function createWorkshopMemory() {
    return {
        // agentId → { key, working, tokens }
        agents: new Map(),
        // agentId → [{ at, building }] tool starts inside the density window
        starts: new Map(),
        // agentId → [at] Mine token beats inside the density window
        beats: new Map(),
    };
}

function agentList(source) {
    if (!source) return [];
    if (Array.isArray(source)) return source;
    if (source instanceof Map) return [...source.values()];
    if (source.agents) return agentList(source.agents);
    if (typeof source[Symbol.iterator] === 'function') return [...source];
    return [];
}

function toolKey(agent) {
    const input = agent.currentToolInput;
    const text = input == null ? '' : typeof input === 'string' ? input : JSON.stringify(input);
    return `${agent.currentTool || ''}\u001f${text}`;
}

function isWorking(agent) {
    return agent.status === 'working' && agent.isDeparted !== true;
}

function isFresh(agent, now, staleMs) {
    if (!isAudibleAgent(agent, now)) return false;
    if (staleMs == null) return true;
    const observedAt = agent.signalObservedAt ?? agent.freshness?.observedAt;
    return !(Number.isFinite(observedAt) && now - observedAt > staleMs);
}

function classify(agent, classifyTool) {
    if (!agent.currentTool) return null;
    const result = classifyTool(agent.currentTool, agent.currentToolInput);
    if (!result) return null;
    if (typeof result === 'string') return { building: result, reason: null };
    return result.building ? result : null;
}

function prune(list, since) {
    let drop = 0;
    while (drop < list.length && (list[drop].at ?? list[drop]) < since) drop++;
    if (drop) list.splice(0, drop);
    return list;
}

// Accents per minute for a building's tool-start density (starts per minute).
export function accentRateFor(startsPerMin) {
    const starts = Number(startsPerMin);
    if (!(starts > 0)) return 0;
    return ACCENT_CAP_PER_MIN * (1 - Math.exp(-starts / ACCENT_KNEE_PER_MIN));
}

function emptyBuilding(id) {
    return {
        id,
        working: 0,
        startsPerMin: 0,
        accentRate: 0,
    };
}

/**
 * The work stratum's state for one observation of the village.
 * `agents`: an array, iterable, Map or `{ agents }`. `linkOk === false` or no
 * audible working agent → every building empty, `total` 0.
 * Returns { buildings: { [id]: { id, working, startsPerMin, accentRate } },
 * total, linkOk }.
 */
export function buildWorkshopState({
    agents,
    now = Date.now(),
    linkOk = true,
    classifyTool = classifyToolIdentity,
    staleMs = null,
    memory = null,
} = {}) {
    const buildings = Object.fromEntries(BUILDING_IDS.map(id => [id, emptyBuilding(id)]));
    if (linkOk === false) return { buildings, total: 0, linkOk: false };

    const since = now - DENSITY_WINDOW_MS;
    // building → Map(agentId → starts per minute)
    const present = new Map(BUILDING_IDS.map(id => [id, new Map()]));
    const seen = new Set();

    for (const agent of agentList(agents)) {
        if (!agent || agent.id == null) continue;
        const id = agent.id;
        if (!isFresh(agent, now, staleMs)) continue;
        seen.add(id);
        const working = isWorking(agent);
        const classified = working ? classify(agent, classifyTool) : null;
        const building = classified && present.has(classified.building) ? classified.building : null;
        const key = toolKey(agent);
        const tokens = TokenUsage.totalTokens(agent.tokens);

        let starts = [];
        let beats = [];
        if (memory) {
            const previous = memory.agents.get(id);
            starts = prune(memory.starts.get(id) || [], since);
            beats = prune(memory.beats.get(id) || [], since);
            // A tool start: a working agent's tool (or its input) changed
            // since the last observation, or it just started working.
            if (building && (!previous || !previous.working || previous.key !== key)) {
                starts.push({ at: now, building });
            }
            if (working && previous && tokens - previous.tokens >= TOKEN_BEAT_MIN) beats.push(now);
            memory.agents.set(id, { key, working, tokens });
            if (starts.length) memory.starts.set(id, starts); else memory.starts.delete(id);
            if (beats.length) memory.beats.set(id, beats); else memory.beats.delete(id);
        }
        if (!working) continue;

        if (building) {
            const own = starts.filter(start => start.building === building).length;
            present.get(building).set(id, own * (60_000 / DENSITY_WINDOW_MS));
        }
        const lastBeat = beats.at(-1);
        if (building !== 'mine' && lastBeat != null && now - lastBeat <= MINE_ACTIVE_MS) {
            present.get('mine').set(id, beats.length * (60_000 / DENSITY_WINDOW_MS));
        }
    }

    if (memory) {
        for (const id of memory.agents.keys()) {
            if (seen.has(id)) continue;
            memory.agents.delete(id);
            memory.starts.delete(id);
            memory.beats.delete(id);
        }
    }

    const sounding = new Set();
    for (const id of BUILDING_IDS) {
        const members = present.get(id);
        const state = buildings[id];
        state.working = members.size;
        for (const [agentId, weight] of members) {
            sounding.add(agentId);
            state.startsPerMin += weight;
        }
        state.accentRate = accentRateFor(state.startsPerMin);
    }

    return { buildings, total: sounding.size, linkOk: true };
}
