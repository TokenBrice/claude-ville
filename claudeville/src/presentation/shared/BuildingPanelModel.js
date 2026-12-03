// The Building Sheet view model: pure, DOM-free and Node-testable.
//
// One call turns the plain data the panel already holds (world agents, the
// renderer's narrow per-building snapshot, the Harbor ledger rows, the spend
// ledger, the village state) into everything a building panel renders: the
// header identity, a KPI strip, an honest capacity line, a live roster and the
// per-building domain sections. The truthfulness rules live here and nowhere
// else:
//
//   - Departed villagers never enter a live roster, a working count or a
//     village-wide rollup.
//   - Assignment is the CURRENT tool's placed building (`targetBuildingType`),
//     never the retained `lastKnownBuildingType`; Command's `run-shell`
//     no-evidence fallback and the synthetic `__token_delta` beat name none.
//   - Reservation-only agents resolve against the live roster; a Command
//     petitioner keeps rank 0 as `#1`.
//   - Unavailable stays unavailable: `—` or explicit copy, never a fake 0.
//   - Phrases are safe: a human verb, a file basename or a host, never a raw
//     `command_execution`, a URL path or query, or prompt text.
//
// Core presence / work / queue arithmetic stays in BuildingInstrumentModel.js.

import { AgentStatus } from '../../domain/value-objects/AgentStatus.js';
import {
    actionableAgents,
    bucketAgents,
    bucketForStatus,
    compareByWaitAge,
    waitAnchor,
} from '../../domain/services/SignalLedger.js';
import {
    classifyTool,
    currentToolInputHost,
    placedBuilding,
    SHELL_TOOL_NAMES,
    toolCategory,
    toolVerbLabel,
} from '../../domain/services/ToolIdentity.js';
import { isWaitingOnCrew } from '../../domain/services/StatusResolver.js';
import { toolResultOutcome } from '../../application/OutcomeSignals.js';
import { spendCostState } from '../../application/SpendLedger.js';
import { BUILDING_ACCENTS } from '../../config/theme.js';
import { buildBuildingInstrumentModel } from './BuildingInstrumentModel.js';
import { harborLedger, ledgerFailureText, ledgerLaneLabel, middleTruncate } from './HarborLedger.js';
import { harborCommitCargo, normalizeHarborPanelEvent } from './HarborPanelEvents.js';
import { normalizeRepoBranch } from './GitEventIdentity.js';
import { harborRepoKey, normalizeSha } from '../character-mode/HarborState.js';
import { groupTodosByPhase, taskboardFleetRollup } from '../character-mode/TaskboardBoardModel.js';
import {
    formatCost,
    formatElapsed,
    formatTokens,
    formatToolDetail,
    formatWaitAge,
    redactSecrets,
    shortProjectName,
    truncateText,
} from './Formatters.js';
import { repoDisplayName, repoProfile } from './RepoColor.js';
import { isImplicitSessionTeam } from './TeamColor.js';
import { waitReasonLabel } from './AgentPresentation.js';

export const BUILDING_ROSTER_VISIBLE_LIMIT = 6;
export const BUILDING_HARBOR_VISIBLE_GROUPS = 6;
export const BUILDING_HARBOR_VISIBLE_LANES = 3;
export const BUILDING_SECTION_VISIBLE_LIMIT = 4;
export const BUILDING_TAVERN_SEAT_CAPACITY = 8;
// VillageDirector keeps a tool event in a building signal for 25 s.
export const BUILDING_DIRECTOR_TOOL_TTL_MS = 25_000;
// A failed CI check is beacon news for an hour unless a later run passes.
export const BUILDING_FAILED_CHECKS_WINDOW_MS = 60 * 60_000;
export const BUILDING_PANEL_TYPES = Object.freeze([
    'command', 'tavern', 'harbor', 'forge', 'taskboard', 'mine', 'portal', 'archive', 'watchtower',
]);

const DIRECTOR_TOOL_LIMIT = 4;
const DIRECTOR_TEXT_LIMIT = 80;
const PHRASE_LIMIT = 48;
const HARBOR_EVENT_LIMIT = 6;
const TASKBOARD_SEGMENTS = 12;
const MINE_ROLLUP_LIMIT = 4;
const UNAVAILABLE = '—';

// Roster ordering groups (spec §2.4): needsYou → errored → rate_limited →
// working (here) → working (away) → inbound → queued → quiet/seated.
const ORDER = Object.freeze({
    needsYou: 0,
    errors: 1,
    quota: 2,
    workingHere: 3,
    workingAway: 4,
    inbound: 5,
    queued: 6,
    quiet: 7,
});

const ROSTER_TITLES = Object.freeze({
    command: 'IN THE HALL',
    tavern: 'AT THE TABLES',
    harbor: 'ON THE QUAY',
    forge: 'AT THE ANVILS',
    taskboard: 'AT THE BOARD',
    mine: 'AT THE SEAM',
    portal: 'AT THE GATE',
    archive: 'IN THE STACKS',
    watchtower: 'ON WATCH',
});

const ROSTER_EMPTY = Object.freeze({
    command: 'Nobody in the hall — no orchestration calls in flight.',
    tavern: 'Tables are empty — no idle villagers.',
    harbor: 'Nobody on the quay — no git work in flight.',
    forge: 'Cold forge — no file edits in flight.',
    taskboard: 'Nobody at the board — no planning or checks in flight.',
    mine: 'Nobody at the seam.',
    portal: 'Gate dormant — no web, browser, or remote calls in flight.',
    archive: 'Quiet stacks — no reads or searches in flight.',
    watchtower: 'Nothing on watch.',
});

// Behaviour intents that are not tool calls: a safe phrase per reason.
const INTENT_PHRASES = Object.freeze({
    'cash-out': 'cashing out tokens',
    'token-delta': 'token burn',
    'context-pressure': 'context pressure',
    'quota-throttle': 'quota throttle',
    rest: 'resting',
    idle: 'resting',
    'wind-down': 'winding down',
    winddown: 'winding down',
    petition: 'waiting at the door',
});

const WATCH_REASONS = new Set(['watch-ci', 'watch-condition']);
const ARCHIVE_SEARCH_REASONS = new Set(['search-local', 'find-local', 'web-search']);
const FILE_INPUT_KEYS = Object.freeze(['file_path', 'path', 'Path', 'filePath', 'notebook_path', 'ScriptPath']);
// A string tool input sometimes arrives as `file_path=README.md`.
const FILE_PARAM_PREFIX = /^(?:file_path|path|filePath|notebook_path|ScriptPath)=/i;
const NBSP = '\u00a0';
const SYNTHETIC_TOOLS = new Set(['__token_delta']);

// ─── small pure helpers ──────────────────────────────────────────────────

function finiteNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function nonNegativeCount(value) {
    const number = finiteNumber(value);
    return number !== null && number >= 0 ? Math.floor(number) : null;
}

function positiveTime(value) {
    const number = finiteNumber(value);
    return number !== null && number > 0 ? number : null;
}

// Map | Array | Set | iterable | plain object → array of values.
function listOf(value) {
    if (!value) return [];
    if (Array.isArray(value)) return value.filter(item => item !== null && item !== undefined);
    if (value instanceof Map || value instanceof Set) return [...value.values()].filter(item => item !== null && item !== undefined);
    if (typeof value === 'object' && typeof value[Symbol.iterator] === 'function') {
        return [...value].filter(item => item !== null && item !== undefined);
    }
    return [];
}

// Map | plain object | array of [key, value] → lookup function.
function lookupOf(value) {
    if (!value) return () => null;
    if (value instanceof Map) return key => value.get(key) ?? null;
    if (Array.isArray(value)) {
        const map = new Map(value.filter(entry => Array.isArray(entry)).map(([key, item]) => [key, item]));
        return key => map.get(key) ?? null;
    }
    if (typeof value === 'object') {
        return key => (Object.prototype.hasOwnProperty.call(value, key) ? value[key] : null);
    }
    return () => null;
}

function agentIdOf(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    return String(value.id ?? value.agentId ?? '');
}

export function isDepartedAgent(agent) {
    if (!agent || typeof agent !== 'object') return false;
    if (agent.isDeparted === true) return true;
    const departedAt = agent.departedAt;
    return departedAt !== null && departedAt !== undefined && departedAt !== '' && Number.isFinite(Number(departedAt));
}

function agentName(agent) {
    return String(agent?.displayName || agent?.name || agent?.id || 'unknown');
}

function statusOf(agent) {
    return String(agent?.status || AgentStatus.IDLE).toLowerCase();
}

function isWorkingStatus(agent) {
    return statusOf(agent) === AgentStatus.WORKING;
}

function isQuietStatus(agent) {
    return bucketForStatus(agent?.status) === 'quiet';
}

function liveTool(agent) {
    const tool = agent?.currentTool ? String(agent.currentTool) : '';
    return tool && !SYNTHETIC_TOOLS.has(tool) ? tool : '';
}

function liveToolInput(agent) {
    return agent?.currentToolInput ?? agent?.lastToolInput ?? '';
}

// The current tool's classification, or null (no tool, synthetic beat).
function currentClassification(agent) {
    const tool = liveTool(agent);
    if (!tool) return null;
    try {
        return classifyTool(tool, liveToolInput(agent), agent) || null;
    } catch {
        return null;
    }
}

/**
 * The building the agent's CURRENT tool call names. The Agent entity exposes
 * it as `targetBuildingType` (already `placedBuilding`-filtered); a plain
 * object gets the same derivation. Never `lastKnownBuildingType`, never the
 * `run-shell` fallback, never the synthetic `__token_delta` beat.
 */
export function currentBuildingTarget(agent) {
    if (!agent || isDepartedAgent(agent)) return null;
    if (!liveTool(agent)) return null;
    if ('targetBuildingType' in Object(agent) && agent.targetBuildingType !== undefined) {
        const target = agent.targetBuildingType ? String(agent.targetBuildingType) : null;
        return target;
    }
    return placedBuilding(currentClassification(agent));
}

function statusSinceOf(agent) {
    const since = positiveTime(agent?.statusSince);
    if (since) return since;
    for (const value of [agent?.awaitingSince, agent?.pendingSince, agent?.turnStartedAt, agent?.lastSessionActivity]) {
        const time = positiveTime(value);
        if (time) return time;
    }
    return null;
}

function anchorOf(agent) {
    const bucket = bucketForStatus(agent?.status);
    if (bucket === 'needsYou' || bucket === 'errors' || bucket === 'quota') {
        return positiveTime(waitAnchor(agent)) || statusSinceOf(agent);
    }
    return statusSinceOf(agent);
}

function hostFromText(text) {
    try {
        return new URL(text).host || '';
    } catch {
        return '';
    }
}

/**
 * A phrase safe for the panel: URLs collapse to their host (no path, no
 * query), secrets are redacted, whitespace folds, the raw
 * `command_execution` id never survives, and the length is bounded.
 */
export function safePhrase(value, max = PHRASE_LIMIT) {
    if (value === null || value === undefined) return '';
    let text = String(value)
        .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi, match => hostFromText(match) || 'link')
        .replace(/\bcommand[_ ]execution\b/gi, 'run');
    text = redactSecrets(text).replace(/\s+/g, ' ').trim();
    return truncateText(text, max);
}

function mcpServerOf(tool) {
    const name = String(tool || '');
    if (!name.startsWith('mcp__')) return '';
    const segments = name.split('__');
    return segments.length >= 3 && segments[1] ? segments[1] : '';
}

function basenameOf(path) {
    const text = String(path || '').replace(/[\\/]+$/, '');
    if (!text) return '';
    const parts = text.split(/[\\/]/).filter(Boolean);
    return parts.at(-1) || '';
}

// The file path a tool input plainly names (an object path field, or a
// whitespace-free path string, minus a `file_path=` style prefix), else ''.
// A shell command never yields a target: it may carry arguments or secrets.
function filePathOf(tool, input) {
    if (SHELL_TOOL_NAMES.has(String(tool || ''))) return '';
    if (input && typeof input === 'object') {
        for (const key of FILE_INPUT_KEYS) {
            if (typeof input[key] === 'string' && input[key].trim()) {
                const value = input[key].trim().replace(FILE_PARAM_PREFIX, '');
                if (value && !/:\/\//.test(value)) return value;
            }
        }
        return '';
    }
    if (typeof input !== 'string') return '';
    const text = input.trim().replace(FILE_PARAM_PREFIX, '');
    if (!text || /\s/.test(text) || /:\/\//.test(text) || text.length > 512) return '';
    if (!/[\\/]/.test(text) && !/\.[A-Za-z0-9]{1,8}$/.test(text)) return '';
    return text;
}

function fileTargetOf(tool, input) {
    const path = filePathOf(tool, input);
    return path ? safePhrase(basenameOf(path), 32) : '';
}

// The project identity the server's collision detector groups by
// (services/workingSet.js `sessionProject`): never `_unknown`.
function canonicalProjectKey(agent) {
    const project = String(agent?.projectPath ?? agent?.project ?? '').trim();
    return project && project !== '_unknown' ? project : '';
}

// Working-set paths are project-relative; an active tool input may be
// absolute. Relativize against the agent's project so both deduplicate.
function canonicalFilePath(path, projectPath) {
    let text = String(path || '').trim().replace(/\\/g, '/');
    if (!text || text.includes('\0')) return '';
    const root = String(projectPath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (root && root !== '_unknown' && text.startsWith(`${root}/`)) text = text.slice(root.length + 1);
    return text.replace(/^(?:\.\/)+/, '');
}

// The full host identity (URL host, else MCP server name), untruncated.
function portalHostIdentity(tool, input, classification = null) {
    return String(currentToolInputHost(tool, input) || classification?.currentToolInputHost || mcpServerOf(tool) || '').trim();
}

/** Host for a portal call: the URL host, else the MCP server name. Never a path. */
export function portalHostOf(tool, input, classification = null) {
    return safePhrase(portalHostIdentity(tool, input, classification), 40);
}

function safeVerb(tool, input, agent) {
    let verb = '';
    try {
        verb = toolVerbLabel(tool, input, agent) || '';
    } catch {
        verb = '';
    }
    if (!verb || /command[_ ]execution/i.test(verb) || (SHELL_TOOL_NAMES.has(tool) && verb === tool.toLowerCase())) {
        verb = SHELL_TOOL_NAMES.has(tool) ? 'run' : verb;
    }
    return safePhrase(verb || 'work', 24);
}

function behaviorIntent(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return null;
    return snapshot.currentIntent || snapshot.behavior?.currentIntent || snapshot.routeIntent || null;
}

function intentBuildingOf(intent) {
    return String(intent?.building || intent?.buildingType || '').trim().toLowerCase();
}

function intentPhrase(intent) {
    const reason = intent?.reason ? String(intent.reason) : '';
    if (reason && INTENT_PHRASES[reason]) return INTENT_PHRASES[reason];
    return intent?.label ? safePhrase(intent.label, 32) : '';
}

/**
 * The row's second line: a safe human phrase and the tool category glyph
 * (`category` is null when no tool — current, or pending on an operator
 * wait — names one; never a fake `other`). Operator waits read their wait
 * reason; a crew wait is a crew wait; when the row's `buildingType` is the
 * building the visit intent names but the current tool routes elsewhere,
 * the visit reason explains the presence; live tool work reads a verb with
 * a basename or host; otherwise the behaviour intent's known reason;
 * otherwise the honest quiet state.
 */
export function agentDetailPhrase(agent, { behavior = null, tavernEntry = null, buildingType = '' } = {}) {
    const status = statusOf(agent);
    const tool = liveTool(agent);
    const input = liveToolInput(agent);
    const iconTool = tool || (status === AgentStatus.WAITING_ON_USER ? String(agent?.pendingTool || '') : '');
    const category = iconTool ? toolCategory(iconTool) : null;
    if (status === AgentStatus.WAITING_ON_USER) {
        return { text: safePhrase(waitReasonLabel(agent) || 'Needs you'), category, kind: 'needs-you' };
    }
    if (tavernEntry?.waitingOnCrew || (status === AgentStatus.WORKING && isWaitingOnCrew(agent))) {
        const out = nonNegativeCount(tavernEntry?.crewOutCount) ?? nonNegativeCount(agent?.backgroundPending?.count);
        return { text: out ? `waiting on crew · ${out} out` : 'waiting on crew', category: 'task', kind: 'crew' };
    }
    if (status === AgentStatus.ERRORED) return { text: 'error', category, kind: 'error' };
    if (status === AgentStatus.RATE_LIMITED) return { text: 'rate limited', category, kind: 'limit' };
    const intent = behaviorIntent(behavior);
    const here = String(buildingType || '').trim().toLowerCase();
    if (tool && here && intentBuildingOf(intent) === here && currentBuildingTarget(agent) !== here) {
        // At this building for its visit (e.g. a Mine cash-out), not for the
        // unrelated tool it holds.
        const text = intentPhrase(intent);
        if (text) return { text, category: null, kind: 'intent' };
    }
    if (tool) {
        const classification = currentClassification(agent);
        const verb = safeVerb(tool, input, agent);
        const fileTarget = fileTargetOf(tool, input);
        const hostTarget = classification?.building === 'portal' || (mcpServerOf(tool) && !fileTarget);
        const target = hostTarget ? portalHostOf(tool, input, classification) : fileTarget;
        return { text: safePhrase(target ? `${verb} ${target}` : verb), category, kind: 'tool' };
    }
    const reason = intent?.reason ? String(intent.reason) : '';
    if (reason && INTENT_PHRASES[reason]) return { text: INTENT_PHRASES[reason], category: null, kind: 'intent' };
    if (isQuietStatus(agent)) {
        const lastTurn = nonNegativeCount(agent?.lastTurnDurationMs);
        return {
            text: lastTurn ? `idle · last turn ${formatElapsed(lastTurn)}` : 'idle',
            category: null,
            kind: 'quiet',
        };
    }
    if (status === AgentStatus.WAITING) return { text: 'waiting', category, kind: 'waiting' };
    return { text: 'working', category, kind: 'working' };
}

// ─── VillageDirector projection ─────────────────────────────────────────

/**
 * Bounded direct extraction of VillageDirector's building-signal schema
 * (`_buildingSignals`): `counts.{occupied,working,waiting,errored}`,
 * `recentTools[{agentId,label,reason,ts}]`, `label`, `tier`, `updatedAt`.
 * Tool entries older than 25 s or without a timestamp expire. Unknown keys
 * never cross; labels are made safe and bounded. Null for a non-object.
 */
export function projectBuildingDirectorSignal(raw, now = Date.now()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const counts = {};
    const sourceCounts = raw.counts && typeof raw.counts === 'object' ? raw.counts : {};
    for (const key of ['occupied', 'working', 'waiting', 'errored']) {
        counts[key] = nonNegativeCount(sourceCounts[key]);
    }
    const recentTools = [];
    const tools = Array.isArray(raw.recentTools) ? raw.recentTools : [];
    // The director keeps newest last; read the tail, bounded.
    for (const entry of tools.slice(-DIRECTOR_TOOL_LIMIT * 4)) {
        if (!entry || typeof entry !== 'object') continue;
        const ts = positiveTime(entry.ts);
        if (ts === null || now - ts > BUILDING_DIRECTOR_TOOL_TTL_MS || ts - now > BUILDING_DIRECTOR_TOOL_TTL_MS) continue;
        recentTools.push({
            agentId: entry.agentId === null || entry.agentId === undefined ? null : truncateText(String(entry.agentId), 128),
            label: safePhrase(entry.label, DIRECTOR_TEXT_LIMIT),
            reason: entry.reason ? truncateText(String(entry.reason), 40) : null,
            ts,
        });
    }
    const type = typeof raw.type === 'string' ? truncateText(raw.type.trim(), 32) : null;
    return {
        type,
        label: typeof raw.label === 'string' ? safePhrase(raw.label, DIRECTOR_TEXT_LIMIT) : null,
        tier: typeof raw.tier === 'string' ? truncateText(raw.tier.trim(), 16) : null,
        updatedAt: positiveTime(raw.updatedAt),
        counts,
        recentTools: recentTools.slice(-DIRECTOR_TOOL_LIMIT),
    };
}

// ─── roster ──────────────────────────────────────────────────────────────

function reservationRank(reservation) {
    const index = finiteNumber(reservation?.rank ?? reservation?.queueIndex);
    return index !== null && index >= 0 ? Math.floor(index) : 0;
}

function reservationType(reservation) {
    return String(reservation?.buildingType || reservation?.building || reservation?.type || '').trim().toLowerCase();
}

function isQueuedReservation(reservation) {
    return Boolean(reservation?.queueOverflow)
        || Number(reservation?.queueIndex) > 0
        || Number(reservation?.queued) > 0;
}

function orderGroup(agent, tag) {
    const bucket = bucketForStatus(agent?.status);
    if (bucket === 'needsYou') return ORDER.needsYou;
    if (bucket === 'errors') return ORDER.errors;
    if (bucket === 'quota') return ORDER.quota;
    if (tag === 'inbound') return ORDER.inbound;
    if (tag === 'queued') return ORDER.queued;
    if (bucket === 'working') return tag === 'away' ? ORDER.workingAway : ORDER.workingHere;
    return ORDER.quiet;
}

function makeContext(input) {
    const now = finiteNumber(input.now) ?? Date.now();
    const allAgents = listOf(input.agents).filter(agent => agent && typeof agent === 'object' && agentIdOf(agent));
    const live = allAgents.filter(agent => !isDepartedAgent(agent));
    const liveById = new Map(live.map(agent => [agentIdOf(agent), agent]));
    const departedIds = new Set(allAgents.filter(isDepartedAgent).map(agentIdOf));
    const resolve = (value) => {
        const id = agentIdOf(value);
        if (!id || departedIds.has(id)) return null;
        const known = liveById.get(id);
        if (known) return known;
        if (value && typeof value === 'object' && !isDepartedAgent(value) && (value.id !== undefined)) return value;
        return null;
    };
    return {
        now,
        live,
        liveById,
        resolve,
        behaviorFor: lookupOf(input.behaviorByAgentId),
    };
}

function addCandidate(map, agent, patch) {
    const id = agentIdOf(agent);
    if (!id) return;
    const current = map.get(id);
    if (current) {
        Object.assign(current, Object.fromEntries(Object.entries(patch).filter(([key, value]) => (
            value !== undefined && (current[key] === undefined || current[key] === null || current[key] === false)
        ))));
        return;
    }
    map.set(id, { agent, ...patch });
}

function buildRoster(type, input, ctx, instrument) {
    const candidates = new Map();
    const occupants = listOf(input.occupants).map(ctx.resolve).filter(Boolean);
    const occupantIds = new Set(occupants.map(agentIdOf));
    const routeAgents = listOf(input.routeAgents).map(ctx.resolve).filter(Boolean)
        .filter(agent => !occupantIds.has(agentIdOf(agent)));
    const reservations = listOf(input.reservations);
    const tavern = type === 'tavern' ? normalizeTavernPatrons(input.tavernPatrons, ctx) : null;

    if (tavern) {
        for (const entry of tavern.seated) addCandidate(candidates, entry.agent, { tag: 'seated', tavernEntry: entry });
        for (const entry of tavern.standing) addCandidate(candidates, entry.agent, { tag: 'standing', tavernEntry: entry });
        for (const entry of tavern.inbound) addCandidate(candidates, entry.agent, { tag: 'inbound', tavernEntry: entry });
    } else {
        for (const agent of occupants) addCandidate(candidates, agent, { tag: 'here' });
    }
    for (const agent of routeAgents) addCandidate(candidates, agent, { tag: 'inbound' });

    for (const reservation of reservations) {
        const agent = ctx.resolve(reservation?.agentId);
        if (!agent) continue;
        const kind = reservationType(reservation);
        if (type === 'command' && kind === 'command-queue') {
            // Rank 0 is the longest-waiting petitioner: `#1`, never dropped.
            const rank = reservationRank(reservation);
            addCandidate(candidates, agent, { tag: 'queued', rank, badge: `#${rank + 1}` });
            continue;
        }
        if (type === 'tavern' && kind === 'rest-seat') {
            const restAt = String(reservation?.restBuilding || reservation?.seat?.building || 'tavern');
            if (restAt !== 'tavern') continue;
            addCandidate(candidates, agent, { tag: 'inbound' });
            continue;
        }
        if (kind !== type) continue;
        if (isQueuedReservation(reservation)) {
            const existing = candidates.get(agentIdOf(agent));
            if (existing && existing.tag === 'here') continue;
            if (existing) existing.tag = 'queued';
            else addCandidate(candidates, agent, { tag: 'queued' });
        } else if (!occupantIds.has(agentIdOf(agent))) {
            addCandidate(candidates, agent, { tag: 'inbound' });
        }
    }

    // Away: the CURRENT tool names this building, but the body is elsewhere.
    // A quiet session keeps no assignment, whatever tool it last held.
    if (type !== 'tavern') {
        for (const agent of ctx.live) {
            if (candidates.has(agentIdOf(agent))) continue;
            if (isQuietStatus(agent)) continue;
            if (currentBuildingTarget(agent) !== type) continue;
            addCandidate(candidates, agent, { tag: 'away' });
        }
    }

    const entries = [...candidates.values()].map(candidate => rosterEntry(candidate, ctx, type));
    entries.sort((a, b) => (a.group - b.group)
        || (type === 'tavern' ? (restSince(a) - restSince(b)) : 0)
        || compareByWaitAge(a._agent, b._agent));
    const clean = entries.map(({ _agent, ...entry }) => entry);
    const visible = clean.slice(0, BUILDING_ROSTER_VISIBLE_LIMIT);
    const overflow = clean.slice(BUILDING_ROSTER_VISIBLE_LIMIT);
    return {
        key: 'roster',
        title: ROSTER_TITLES[type] || 'VISITORS',
        primary: ['tavern', 'forge', 'portal', 'archive'].includes(type),
        entries: clean,
        visible,
        overflow,
        hiddenCount: overflow.length,
        emptyText: ROSTER_EMPTY[type] || 'Nobody here.',
        counts: rosterCounts(clean, occupants, tavern, instrument),
        tavern,
    };
}

function restSince(entry) {
    return entry.anchor || Number.MAX_SAFE_INTEGER;
}

function rosterEntry(candidate, ctx, type) {
    const agent = candidate.agent;
    const tag = candidate.tag || 'here';
    const behavior = ctx.behaviorFor(agentIdOf(agent));
    const detail = agentDetailPhrase(agent, { behavior, tavernEntry: candidate.tavernEntry || null, buildingType: type });
    const crewSince = candidate.tavernEntry?.waitingOnCrew ? positiveTime(candidate.tavernEntry.crewWaitSince) : null;
    const anchor = crewSince || anchorOf(agent);
    return {
        agentId: agentIdOf(agent),
        name: agentName(agent),
        status: statusOf(agent),
        bucket: bucketForStatus(agent?.status),
        tag,
        rank: Number.isInteger(candidate.rank) ? candidate.rank : null,
        badge: candidate.badge || null,
        detail: detail.text,
        detailKind: detail.kind,
        category: detail.category,
        anchor,
        waitingOnCrew: detail.kind === 'crew',
        seatId: candidate.tavernEntry?.seatId || null,
        group: orderGroup(agent, tag),
        _agent: agent,
    };
}

function rosterCounts(entries, occupants, tavern, instrument) {
    if (tavern) {
        return {
            seated: tavern.available ? tavern.seated.length : null,
            standing: tavern.available ? tavern.standing.length : null,
            inbound: entries.filter(entry => entry.tag === 'inbound').length,
            seatCapacity: tavern.seatCapacity,
        };
    }
    return {
        present: occupants.length,
        presentCap: instrument.presence.capacity,
        working: instrument.signal.count,
        workCap: instrument.signal.capacity,
        // Route walkers and reservation-only arrivals alike: the summary
        // always agrees with the roster's `inbound` rows.
        inbound: entries.filter(entry => entry.tag === 'inbound').length,
        queued: entries.filter(entry => entry.tag === 'queued').length,
    };
}

function normalizeTavernPatrons(raw, ctx) {
    const source = raw && typeof raw === 'object' ? raw : null;
    const seatCapacity = nonNegativeCount(source?.seatCapacity) ?? BUILDING_TAVERN_SEAT_CAPACITY;
    const seen = new Set();
    const read = (list, fallbackKind) => listOf(list).flatMap((entry) => {
        const agent = ctx.resolve(entry?.agentId ?? entry);
        const id = agentIdOf(agent);
        if (!agent || seen.has(id)) return [];
        seen.add(id);
        return [{
            agent,
            agentId: id,
            seatId: entry?.seatId ? String(entry.seatId) : null,
            seatKind: ['bar', 'garden', 'standing', 'inbound'].includes(entry?.seatKind) ? entry.seatKind : fallbackKind,
            waitingOnCrew: entry?.waitingOnCrew === true,
            crewWaitSince: positiveTime(entry?.crewWaitSince),
            crewOutCount: nonNegativeCount(entry?.crewOutCount) ?? 0,
        }];
    });
    return {
        available: Boolean(source),
        seatCapacity,
        seated: read(source?.seated, 'bar'),
        standing: read(source?.standing, 'standing'),
        inbound: read(source?.inbound, 'inbound'),
    };
}

// Counts bind to their units with no-break spaces so a number never
// orphans across a wrap.
function countText(...parts) {
    return parts.join(NBSP);
}

/**
 * The capacity truth line. Standard buildings return `text` plus its parts
 * (`presentText`, `workingText`, `capText`, `inboundText`) so a renderer can
 * style only `capText` (`(cap N)`, non-empty only when `overWorkCap`).
 */
function capacitySummary(type, roster) {
    const counts = roster.counts;
    if (type === 'tavern') {
        const seatedText = counts.seated === null
            ? 'seating unavailable'
            : `${countText(counts.seated, 'of', counts.seatCapacity, 'seated')} · ${countText(counts.standing, 'standing')}`;
        return {
            kind: 'tavern',
            text: `${seatedText} · ${countText(counts.inbound, 'inbound')}`,
            seated: counts.seated,
            standing: counts.standing,
            seatCapacity: counts.seatCapacity,
            inbound: counts.inbound,
            overWork: false,
        };
    }
    const cap = value => (value === null || value === undefined ? 'unavailable' : String(value));
    const overWork = counts.workCap !== null && counts.workCap !== undefined && counts.working > counts.workCap;
    const presentText = countText(counts.present, 'of', cap(counts.presentCap), 'here');
    const workingText = overWork
        ? countText(counts.working, 'working')
        : countText(counts.working, 'of', cap(counts.workCap), 'working');
    const capText = overWork ? `(cap${NBSP}${counts.workCap})` : '';
    const inboundText = countText(counts.inbound, 'inbound');
    return {
        kind: 'standard',
        text: `${presentText} · ${capText ? `${workingText} ${capText}` : workingText} · ${inboundText}`,
        presentText,
        workingText,
        capText,
        inboundText,
        overWorkCap: overWork,
        present: counts.present,
        presentCap: counts.presentCap,
        working: counts.working,
        workCap: counts.workCap,
        inbound: counts.inbound,
        overWork,
    };
}

// ─── KPI helpers ─────────────────────────────────────────────────────────

// Labels fit the strip: at most 9 characters in a 3-up row, 14 in a 2-up
// row; the long form belongs in `title`.
function kpi(key, label, count, { tone = null, targetAgentId = null, targetName = null, title = '', unavailable = false, value = null, ...rest } = {}) {
    const known = !unavailable && count !== null && count !== undefined;
    const resolvedTone = !known ? 'quiet'
        : tone && Number(count) > 0 ? tone
            : Number(count) > 0 || (typeof count === 'string' && count) ? 'neutral' : 'quiet';
    const clickable = known && Number(count) > 0 && Boolean(targetAgentId);
    return {
        key,
        label,
        value: known ? (value ?? String(count)) : UNAVAILABLE,
        count: known && typeof count === 'number' ? count : null,
        tone: resolvedTone,
        targetAgentId: clickable ? targetAgentId : null,
        targetName: clickable ? targetName : null,
        title,
        ...rest,
    };
}

// A KPI whose value is already formatted text (cost, rate, age): `count`
// stays null so a raw float or a ticking clock never churns the signature.
function textKpi(key, label, { value = null, unavailable = false, tone = 'neutral', title = '', ...rest } = {}) {
    const known = !unavailable && value !== null && value !== undefined && value !== '';
    return {
        key,
        label,
        value: known ? String(value) : UNAVAILABLE,
        count: null,
        tone: known ? tone : 'quiet',
        targetAgentId: null,
        targetName: null,
        title,
        ...rest,
    };
}

function targetKpi(key, label, list, tone, title) {
    const target = list[0] || null;
    return kpi(key, label, list.length, {
        tone,
        targetAgentId: agentIdOf(target) || null,
        targetName: target ? agentName(target) : null,
        title,
    });
}

function agentRef(agent) {
    return { agentId: agentIdOf(agent), name: agentName(agent), status: statusOf(agent) };
}

function splitVisible(list, limit = BUILDING_SECTION_VISIBLE_LIMIT) {
    return { visible: list.slice(0, limit), overflow: list.slice(limit), hiddenCount: Math.max(0, list.length - limit) };
}

function rosterAgents(roster, ctx) {
    return roster.entries.map(entry => ctx.liveById.get(entry.agentId) || null).filter(Boolean);
}

// ─── per-building builders ───────────────────────────────────────────────

function buildCommand(input, ctx, roster) {
    const buckets = bucketAgents(ctx.live);
    const ranks = new Map();
    for (const reservation of listOf(input.reservations)) {
        if (reservationType(reservation) !== 'command-queue') continue;
        const id = agentIdOf(reservation?.agentId);
        if (id && ctx.liveById.has(id)) ranks.set(id, reservationRank(reservation));
    }
    const kpis = [
        targetKpi('needs-you', 'NEEDS YOU', buckets.needsYou, 'needs-you', 'Village-wide sessions waiting on you'),
        targetKpi('errors', 'ERRORS', buckets.errors, 'error', 'Village-wide sessions in error'),
        targetKpi('limits', 'LIMITS', buckets.quota, 'limit', 'Village-wide sessions rate limited'),
    ];
    const waiting = actionableAgents(ctx.live).map((agent) => {
        const id = agentIdOf(agent);
        const rank = ranks.has(id) ? ranks.get(id) : null;
        const bucket = bucketForStatus(agent.status);
        return {
            ...agentRef(agent),
            bucket,
            reason: safePhrase(bucket === 'needsYou' ? (waitReasonLabel(agent) || 'Needs you') : bucket === 'errors' ? 'Error' : 'Rate limited'),
            rank,
            badge: rank === null ? null : `#${rank + 1}`,
            waitAnchor: positiveTime(waitAnchor(agent)) || statusSinceOf(agent),
            // The pending (or current) tool's glyph; null when none names one.
            category: agentDetailPhrase(agent, { behavior: ctx.behaviorFor(id), buildingType: 'command' }).category,
        };
    });
    const squads = listOf(input.squads).flatMap((squad) => {
        const parentId = agentIdOf(squad?.parentId);
        if (!parentId) return [];
        const parent = ctx.liveById.get(parentId);
        if (!parent && ctx.live.length) return [];
        const out = nonNegativeCount(squad.out) ?? 0;
        const returned = nonNegativeCount(squad.returned) ?? 0;
        const name = parent ? agentName(parent) : String(squad.name || parentId);
        return [{ kind: 'squad', key: `squad:${parentId}`, parentId, name, out, returned, text: `${name} ▸ ${out} out · ${returned} back`, targetAgentId: parent ? parentId : null }];
    });
    const teamMembers = new Map();
    for (const agent of ctx.live) {
        const teamName = typeof agent.teamName === 'string' ? agent.teamName.trim() : '';
        if (!teamName) continue;
        if (!teamMembers.has(teamName)) teamMembers.set(teamName, []);
        teamMembers.get(teamName).push(agent);
    }
    const teams = [...teamMembers.entries()]
        .filter(([teamName, members]) => !isImplicitSessionTeam(teamName, members))
        .map(([teamName, members]) => {
            const working = members.filter(isWorkingStatus).length;
            return {
                kind: 'team',
                key: `team:${teamName}`,
                teamName,
                count: members.length,
                working,
                text: `${teamName} · ${members.length} (${working} working)`,
                memberIds: members.map(agentIdOf).sort(),
            };
        })
        .sort((a, b) => (b.count - a.count) || a.teamName.localeCompare(b.teamName));
    const sections = [
        {
            key: 'longest-waiting',
            title: 'LONGEST WAITING',
            meta: 'village-wide',
            entries: waiting,
            ...splitVisible(waiting),
            emptyText: 'Nobody needs you — no errors or limits.',
        },
        {
            key: 'crews',
            title: 'CREWS & TEAMS',
            meta: 'village-wide',
            squads,
            teams,
            // Squads then teams, capped: `visible` / `overflow` / `hiddenCount`.
            ...splitVisible([...squads, ...teams], BUILDING_ROSTER_VISIBLE_LIMIT),
            emptyText: 'No crews out and no named teams.',
        },
        roster,
    ];
    return { kpis, sections };
}

function tavernPatronSince(entry, agent) {
    if (entry.waitingOnCrew) return positiveTime(entry.crewWaitSince) || statusSinceOf(agent);
    return statusSinceOf(agent);
}

function buildTavern(input, ctx, roster) {
    const tavern = roster.tavern;
    const seatedCount = tavern.available ? tavern.seated.length : null;
    const quiet = ctx.live.filter(isQuietStatus).length;
    let oldest = null;
    for (const entry of [...tavern.seated, ...tavern.standing]) {
        const since = tavernPatronSince(entry, entry.agent);
        if (since && (!oldest || since < oldest)) oldest = since;
    }
    const longestMs = oldest ? Math.max(0, ctx.now - oldest) : null;
    const kpis = [
        kpi('seated', 'SEATED', seatedCount, { cap: tavern.seatCapacity, unavailable: !tavern.available, title: `Patrons seated at the ${tavern.seatCapacity} bar and garden seats` }),
        kpi('idle', 'IDLE', quiet, { title: 'Village-wide live idle sessions' }),
        // Text only: `count` stays null so the advancing clock never churns
        // the KPI signature; `0 ms` still reads in normal ink.
        textKpi('longest', 'LONGEST', {
            unavailable: longestMs === null,
            value: longestMs === null ? null : formatWaitAge(longestMs),
            tone: oldest !== null ? 'neutral' : 'quiet',
            anchor: oldest,
            title: 'Longest patron rest or crew wait',
        }),
    ];
    if (!roster.entries.length && quiet === 0 && ctx.live.length) {
        roster.emptyText = ctx.live.every(isWorkingStatus)
            ? `Tables are empty — all ${ctx.live.length} villagers are working.`
            : 'Tables are empty — nobody is idle.';
    }
    return { kpis, sections: [roster] };
}

function harborLane(lane, accent, now) {
    const failure = lane.failure || null;
    return {
        key: `${lane.project}\u0000${lane.branch || ''}`,
        project: lane.project,
        branch: lane.branch || '',
        label: ledgerLaneLabel(lane, { branchChars: 26, worktreeChars: 12 }),
        branchText: lane.branch ? middleTruncate(lane.branch, 26) : 'detached',
        worktreeName: lane.worktreeName || '',
        kind: lane.kind || null,
        count: lane.count,
        countText: `${lane.count} pending`,
        failed: Boolean(failure),
        failureStatus: failure?.status || null,
        failureAt: failure?.at || null,
        failureReason: failure?.reason ? safePhrase(failure.reason, 60) : '',
        failureAgeText: failure ? ledgerFailureText(failure, now, { reasonChars: 28 }) : '',
        accent,
        agentId: lane.agentId || null,
        oldestCommitTime: lane.oldestCommitTime || null,
    };
}

// Pending-commit and failed-push telemetry may fail independently; each
// flag defaults to the legacy `harborAvailable`.
function harborAvailability(input) {
    const legacy = Boolean(input.harborAvailable);
    return {
        pending: input.harborPendingAvailable === undefined ? legacy : Boolean(input.harborPendingAvailable),
        failed: input.harborFailedAvailable === undefined ? legacy : Boolean(input.harborFailedAvailable),
    };
}

function buildHarborLedger(input, ctx) {
    if (!harborAvailability(input).pending) return null;
    return harborLedger(listOf(input.harborRepos), { now: ctx.now, maxGroups: Infinity, maxLanes: Infinity });
}

function harborQuaySection(ledger, ctx) {
    if (!ledger) {
        return { key: 'harbor-quay', title: 'AT THE QUAY', available: false, groups: [], overflowGroups: [], hiddenGroupCount: 0, hiddenCommits: 0, total: null, laneCount: null, failedCount: null, emptyText: 'Harbor telemetry unavailable.' };
    }
    const groups = ledger.groups.map((group) => {
        const accent = group.profile?.accent || null;
        const lanes = group.lanes.map(lane => harborLane(lane, accent, ctx.now));
        return {
            key: group.key,
            project: group.project,
            name: group.name,
            accent,
            count: group.count,
            countText: `${group.count} docked`,
            failed: Boolean(group.failure),
            lanes: lanes.slice(0, BUILDING_HARBOR_VISIBLE_LANES),
            overflowLanes: lanes.slice(BUILDING_HARBOR_VISIBLE_LANES),
            hiddenLaneCount: Math.max(0, lanes.length - BUILDING_HARBOR_VISIBLE_LANES),
            laneCount: lanes.length,
        };
    });
    const visible = groups.slice(0, BUILDING_HARBOR_VISIBLE_GROUPS);
    const overflowGroups = groups.slice(BUILDING_HARBOR_VISIBLE_GROUPS);
    return {
        key: 'harbor-quay',
        title: 'AT THE QUAY',
        available: true,
        groups: visible,
        overflowGroups,
        hiddenGroupCount: overflowGroups.length,
        hiddenCommits: overflowGroups.reduce((sum, group) => sum + group.count, 0),
        total: ledger.total,
        laneCount: groups.reduce((sum, group) => sum + group.laneCount, 0),
        failedCount: groups.reduce((sum, group) => sum + [...group.lanes, ...group.overflowLanes].filter(lane => lane.failed).length, 0),
        emptyText: 'Harbor clear — no unpushed commits.',
    };
}

function harborEvents(input, ctx) {
    const byId = new Map();
    const cargo = input.harborCargo instanceof Map ? input.harborCargo : new Map();
    const state = input.harborState || null;
    for (const agent of ctx.live) {
        const events = Array.isArray(agent.gitEvents) ? agent.gitEvents : [];
        events.forEach((raw, index) => {
            let event = null;
            try {
                event = normalizeHarborPanelEvent(raw, agent, index, { maxLabelChars: 42, ellipsis: '...', subjectBeforeMessage: true });
            } catch {
                event = null;
            }
            if (!event?.id) return;
            // The same commit seen by two sessions is one shipment; the same
            // sha in another repository or lane is not.
            const dedupeKey = event.sha
                ? `${event.type}\u0000${harborRepoKey(event)}\u0000${normalizeRepoBranch(event.branch)}\u0000${normalizeSha(event.sha)}`
                : event.id;
            const known = byId.get(dedupeKey);
            if (known && (known.timestamp || 0) >= (event.timestamp || 0)) return;
            let cargoStatus = '';
            try {
                cargoStatus = cargo.get(event.id) || harborCommitCargo(event, cargo, state) || '';
            } catch {
                cargoStatus = '';
            }
            byId.set(dedupeKey, {
                id: event.id,
                type: event.type,
                project: event.project,
                name: repoDisplayName(event.project) || shortProjectName(event.project),
                branch: event.branch ? String(event.branch) : '',
                label: safePhrase(event.label || '', 60),
                status: event.status || null,
                outcome: event.outcome || null,
                pr: event.pr ?? null,
                url: event.url || '',
                sha: event.sha ? String(event.sha).slice(0, 7) : '',
                timestamp: event.timestamp || 0,
                agentId: agentIdOf(agent),
                agentName: agentName(agent),
                cargo: cargoStatus,
                accent: repoProfile(event.project)?.accent || null,
            });
        });
    }
    return [...byId.values()]
        .sort((a, b) => (b.timestamp - a.timestamp) || String(b.id).localeCompare(String(a.id)))
        .slice(0, HARBOR_EVENT_LIMIT);
}

function buildHarbor(input, ctx, roster) {
    const availability = harborAvailability(input);
    const ledger = buildHarborLedger(input, ctx);
    const quay = harborQuaySection(ledger, ctx);
    const unavailable = !availability.pending;
    const failedUnavailable = unavailable || !availability.failed;
    quay.failedAvailable = !failedUnavailable;
    const kpis = [
        kpi('docked', 'DOCKED', quay.total, { unavailable, title: unavailable ? 'Harbor telemetry unavailable' : 'Unpushed commits docked' }),
        kpi('lanes', 'LANES', quay.laneCount, { unavailable, title: unavailable ? 'Harbor telemetry unavailable' : 'Repo branches with docked or failed cargo' }),
        kpi('failed', 'FAILED', quay.failedCount, {
            unavailable: failedUnavailable,
            tone: 'error',
            title: failedUnavailable ? 'Failed-push telemetry unavailable' : 'Lanes with a failed or rejected push',
        }),
    ];
    const events = harborEvents(input, ctx);
    return {
        kpis,
        sections: [
            quay,
            roster,
            { key: 'harbor-events', title: 'RECENT SHIPMENTS', entries: events, emptyText: 'No recent commits, pushes, or PRs.' },
        ],
    };
}

function fileKey(project, path) {
    return `${project}\u0000${path}`;
}

/**
 * Collisions keyed like the server's detector (services/workingSet.js):
 * `${project}\u0000${path}`, never a bare relative path, so `src/index.js`
 * in two repositories never reads as one overlap. Values are
 * `{ overlap: { path, kind, overlapKind }, agentIds: Set }`.
 */
function collisionPathsFor(agents) {
    const byKey = new Map();
    for (const agent of agents) {
        for (const collision of Array.isArray(agent?.collisions) ? agent.collisions : []) {
            const path = typeof collision?.path === 'string' ? canonicalFilePath(collision.path, agent?.projectPath) : '';
            if (!path) continue;
            const project = String(collision.project || '').trim() || canonicalProjectKey(agent);
            const key = fileKey(project, path);
            const kind = collision.kind === 'write-write' ? 'write-write' : 'read-write';
            const overlapKind = collision.overlapKind === 'concurrent' ? 'concurrent' : 'recent';
            let known = byKey.get(key);
            if (!known) {
                known = { overlap: { path, kind, overlapKind }, agentIds: new Set() };
                byKey.set(key, known);
            } else {
                if (kind === 'write-write') known.overlap.kind = 'write-write';
                if (overlapKind === 'concurrent') known.overlap.overlapKind = 'concurrent';
            }
            known.agentIds.add(agentIdOf(agent));
            const ids = Array.isArray(collision.agents) ? collision.agents
                : Array.isArray(collision.observations) ? collision.observations.map(entry => entry?.agentId) : [];
            for (const id of ids) if (agentIdOf(id)) known.agentIds.add(agentIdOf(id));
        }
    }
    return byKey;
}

// The file the agent's CURRENT tool names for this bench: Archive reads
// (read/inspect tools, never search, glob, grep or shell) or Forge writes.
function activeBenchPath(agent, op) {
    if (!isWorkingStatus(agent)) return '';
    const tool = liveTool(agent);
    if (!tool || SHELL_TOOL_NAMES.has(tool)) return '';
    const classification = currentClassification(agent);
    const building = placedBuilding(classification);
    const category = toolCategory(tool);
    if (op === 'read') {
        if (building !== 'archive' || category !== 'read' || ARCHIVE_SEARCH_REASONS.has(classification?.reason)) return '';
    } else if (op === 'write') {
        if (building !== 'forge' || category !== 'write') return '';
    } else {
        return '';
    }
    return filePathOf(tool, liveToolInput(agent));
}

/**
 * The file bench: `agent.workingSet` entries of `op` plus the file a live
 * working agent's current tool names, keyed per project. Each entry:
 * `{ key, project, projectName, path, shortPath, displayPath,
 * disambiguateProject, agents, lastAt, active, overlap }` — `shortPath` is
 * the project-relative path; `disambiguateProject` is true when the same
 * `shortPath` appears under more than one project (show `projectName`).
 */
function fileBench(agents, op, overlapByKey = null) {
    const byKey = new Map();
    const add = (agent, rawPath, at, active) => {
        const projectPath = agent?.projectPath || '';
        const path = canonicalFilePath(rawPath, projectPath);
        if (!path) return;
        const project = canonicalProjectKey(agent);
        const key = fileKey(project, path);
        let entry = byKey.get(key);
        if (!entry) {
            entry = {
                key,
                project,
                projectName: project ? (repoDisplayName(project) || shortProjectName(project, '')) : '',
                path,
                shortPath: path,
                displayPath: formatToolDetail(path, { max: 44, projectPath }) || path,
                disambiguateProject: false,
                agents: [],
                lastAt: 0,
                active: false,
                overlap: overlapByKey?.get(key)?.overlap || null,
            };
            byKey.set(key, entry);
        }
        const id = agentIdOf(agent);
        if (!entry.agents.some(ref => ref.agentId === id)) entry.agents.push(agentRef(agent));
        entry.lastAt = Math.max(entry.lastAt, at || 0);
        if (active) entry.active = true;
    };
    for (const agent of agents) {
        for (const item of Array.isArray(agent?.workingSet) ? agent.workingSet.slice(0, 16) : []) {
            const path = typeof item?.path === 'string' ? item.path : '';
            if (!path || (op && item.op !== op)) continue;
            add(agent, path, positiveTime(item.at), false);
        }
        const activePath = activeBenchPath(agent, op);
        if (activePath) add(agent, activePath, statusSinceOf(agent), true);
    }
    const projectsByShortPath = new Map();
    for (const entry of byKey.values()) {
        if (!projectsByShortPath.has(entry.shortPath)) projectsByShortPath.set(entry.shortPath, new Set());
        projectsByShortPath.get(entry.shortPath).add(entry.project);
    }
    for (const entry of byKey.values()) entry.disambiguateProject = projectsByShortPath.get(entry.shortPath).size > 1;
    return [...byKey.values()];
}

function buildForge(input, ctx, roster) {
    const tied = rosterAgents(roster, ctx);
    const editing = roster.entries.filter((entry) => {
        const agent = ctx.liveById.get(entry.agentId);
        return agent && isWorkingStatus(agent) && currentBuildingTarget(agent) === 'forge';
    }).length;
    const overlapByKey = collisionPathsFor(tied);
    const editCalls = nonNegativeCount(input.forgeWorkload?.editCalls);
    if (input.forgeWorkload?.banked) roster.note = 'Hearth banked — no edits for a while.';
    const anvil = fileBench(tied, 'write', overlapByKey)
        .sort((a, b) => (Number(Boolean(b.overlap)) - Number(Boolean(a.overlap)))
            || ((b.overlap?.kind === 'write-write') - (a.overlap?.kind === 'write-write'))
            || ((b.overlap?.overlapKind === 'concurrent') - (a.overlap?.overlapKind === 'concurrent'))
            || (b.lastAt - a.lastAt)
            || a.key.localeCompare(b.key))
        .map((entry) => {
            // Every overlapping peer (an Archive reader in a read-write
            // overlap included) is named on the tile, resolved live.
            const peerIds = entry.overlap ? [...(overlapByKey.get(entry.key)?.agentIds || [])].sort() : [];
            const peers = peerIds.map(id => ctx.liveById.get(id)).filter(Boolean).map(agentRef);
            const writers = [...entry.agents];
            for (const peer of peers) if (!writers.some(ref => ref.agentId === peer.agentId)) writers.push(peer);
            return { ...entry, writers, peers };
        });
    const overlaps = anvil.filter(entry => entry.overlap).length;
    const kpis = [
        kpi('editing', 'EDITING', editing, { title: 'Live sessions editing files now' }),
        kpi('edits-60s', 'EDITS 60S', editCalls, { unavailable: editCalls === null, title: editCalls === null ? 'Forge workload unavailable' : 'Edit calls observed in the last 60 s' }),
        kpi('overlaps', 'OVERLAPS', overlaps, { title: 'Files on the anvil shared with another session' }),
    ];
    const outcomes = [];
    for (const agent of tied) {
        for (const result of Array.isArray(agent.lastResults) ? agent.lastResults.slice(0, 5) : []) {
            const outcome = toolResultOutcome({ ...result, provider: result?.provider || agent.provider });
            if (!outcome || outcome === 'pass') continue;
            const tool = String(result?.tool || '');
            outcomes.push({
                id: `${agentIdOf(agent)}:${result?.id || tool}:${result?.completedAt || ''}`,
                ...agentRef(agent),
                outcome,
                text: `${tool ? safeVerb(tool, '', null) : 'call'} · ${outcome === 'nomatch' ? 'no match' : outcome === 'refused' ? 'refused' : 'failed'}`,
                at: positiveTime(result?.completedAt),
            });
        }
    }
    outcomes.sort((a, b) => ((b.at || 0) - (a.at || 0)) || a.id.localeCompare(b.id));
    const sections = [
        roster,
        { key: 'forge-anvil', title: 'ON THE ANVIL', entries: anvil, ...splitVisible(anvil), emptyText: 'No file writes observed.' },
    ];
    if (outcomes.length) sections.push({ key: 'forge-outcomes', title: 'RECENT OUTCOMES', entries: outcomes.slice(0, BUILDING_SECTION_VISIBLE_LIMIT) });
    return { kpis, sections };
}

function buildTaskboard(input, ctx, roster) {
    const withTodos = ctx.live.filter(agent => Array.isArray(agent.todos) && agent.todos.length > 0);
    let open = 0;
    let now = 0;
    for (const agent of withTodos) {
        for (const todo of agent.todos) {
            if (todo?.status === 'in_progress') { open += 1; now += 1; } else if (todo?.status !== 'completed') open += 1;
        }
    }
    const kpis = [
        kpi('plans', 'PLANS', withTodos.length, { title: 'Live sessions reporting a todo plan' }),
        kpi('open', 'OPEN', open, { title: 'Pending and in-progress todos' }),
        kpi('now', 'NOW', now, { title: 'Todos in progress' }),
    ];
    const byId = new Map(withTodos.map(agent => [agentIdOf(agent), agent]));
    // The slate's own plan clock, so the panel orders plans as the canvas.
    const rollup = taskboardFleetRollup({
        agentSprites: withTodos.map(agent => ({ agent: { ...plainTodoAgent(agent) } })),
        todosUpdatedAt: todoClock(input.snapshot?.todosUpdatedAt || input.todosUpdatedAt),
    });
    const plans = rollup.map((row) => {
        const agent = byId.get(String(row.agentId));
        const total = row.total || 0;
        const done = row.done || 0;
        const active = agent?.todos?.find(todo => todo?.status === 'in_progress') || null;
        return {
            agentId: String(row.agentId),
            name: agentName(agent),
            project: shortProjectName(agent?.projectPath || agent?.project || '', ''),
            accent: repoProfile(agent?.projectPath || agent?.project || '')?.accent || null,
            text: safePhrase(row.text, 60),
            done,
            total,
            ratioText: `${done}/${total}`,
            segments: total > 0 ? Math.round((done / total) * TASKBOARD_SEGMENTS) : 0,
            segmentCount: TASKBOARD_SEGMENTS,
            phases: groupTodosByPhase(agent?.todos || []).filter(group => group.phase !== null)
                .map(group => ({ phase: safePhrase(group.phase, 40), done: group.done, total: group.total })),
            activeSubject: active ? safePhrase(active.subject, 80) : '',
        };
    });
    return {
        kpis,
        sections: [
            { key: 'taskboard-plans', title: 'REPORTED PLANS', meta: 'per session', entries: plans, ...splitVisible(plans), emptyText: 'No reported plans — no live session has a todo list.' },
            roster,
        ],
    };
}

// `todosUpdatedAt` as the Map the rollup reads (`.get(id)`), from a Map or a
// plain `{ agentId: ts }` object; null when absent.
function todoClock(value) {
    if (!value) return null;
    if (typeof value.get === 'function') return value;
    if (typeof value === 'object') return new Map(Object.entries(value));
    return null;
}

// taskboardFleetRollup reads the live Agent getter `isDeparted`; a plain
// test object carries `departedAt` instead. Departed agents are already out.
function plainTodoAgent(agent) {
    return {
        id: agentIdOf(agent),
        displayName: agent.displayName,
        name: agent.name,
        projectPath: agent.projectPath,
        project: agent.project,
        teamName: agent.teamName,
        provider: agent.provider,
        todos: agent.todos,
        lastSessionActivity: agent.lastSessionActivity,
        isDeparted: false,
    };
}

function readSpend(spend, now) {
    if (!spend || typeof spend !== 'object') return null;
    const call = (name) => {
        const value = spend[name];
        if (typeof value === 'function') {
            try {
                return value.call(spend, now);
            } catch {
                return null;
            }
        }
        return value ?? null;
    };
    const today = typeof spend.current === 'function' ? call('current') : (spend.today ?? null);
    return {
        today: today && typeof today === 'object' ? today : null,
        burnRate: call('burnRate'),
        rollups: call('rollups'),
        coverage: call('coverage'),
    };
}

function clockText(ts) {
    const date = new Date(ts);
    if (Number.isNaN(date.getTime())) return '';
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function costText(cost) {
    const value = finiteNumber(cost);
    return value === null ? UNAVAILABLE : `~${formatCost(value)}`;
}

function rateText(rate) {
    const value = finiteNumber(rate?.costPerHour);
    if (value === null) return '';
    const state = costStateOf(rate);
    if (state === 'unavailable') return '';
    return `~${formatCost(value)}/h${state === 'partial' ? '+' : ''}`;
}

// `known | partial | unavailable`: the ledger's own `costState` when it
// reports one, else derived from `{ tokens, cacheRead, cost, unpricedTokens }`.
function costStateOf(total) {
    if (!total || typeof total !== 'object') return 'known';
    const state = total.costState;
    if (state === 'known' || state === 'partial' || state === 'unavailable') return state;
    if (state === 'none') return 'known';
    return spendCostState(total);
}

/**
 * A spend row's money and volume, honest about pricing: `costText` is `—`
 * (and `unavailable`) when none of the row's tokens were priced, and ends in
 * `+` when only some were. `tokensText` is empty for a cache-only row (no
 * misleading `0 new`); `cacheText` is empty without cache reads.
 */
function spendAmounts(row) {
    const tokens = nonNegativeCount(row?.tokens) ?? 0;
    const cacheRead = nonNegativeCount(row?.cacheRead) ?? 0;
    const costState = costStateOf(row);
    const cost = finiteNumber(row?.cost);
    const unavailable = costState === 'unavailable' || cost === null;
    return {
        cost: unavailable ? null : cost,
        tokens,
        cacheRead,
        costState,
        unavailable,
        costText: unavailable ? UNAVAILABLE : `${costText(cost)}${costState === 'partial' ? '+' : ''}`,
        tokensText: tokens === 0 && cacheRead > 0 ? '' : `${formatTokens(tokens)} new`,
        cacheText: cacheRead > 0 ? `${formatTokens(cacheRead)} cache` : '',
    };
}

function spendRow(row, { kind }) {
    const key = String(row?.key || '');
    const project = kind === 'project';
    const attributed = project ? key && key !== 'unattributed' : key && key !== 'unknown';
    return {
        key,
        name: project ? (attributed ? (repoDisplayName(key) || shortProjectName(key)) : 'unattributed') : (key || 'unknown'),
        accent: project && attributed ? (repoProfile(key)?.accent || null) : null,
        ...spendAmounts(row),
        rateText: rateText(row?.burnRate),
        activeSessions: nonNegativeCount(row?.activeSessions) ?? 0,
    };
}

function todayKpi(spend, today) {
    const title = 'Observed cost today, from this page';
    if (!spend || !today) {
        return textKpi('today', 'TODAY', { unavailable: true, subtitle: 'Spend ledger unavailable', title: 'Spend ledger unavailable' });
    }
    const tokens = nonNegativeCount(today.tokens) ?? 0;
    const cacheRead = nonNegativeCount(today.cacheRead) ?? 0;
    const cost = finiteNumber(today.cost) ?? 0;
    const state = costStateOf(today);
    const volume = `${formatTokens(tokens)} new · ${formatTokens(cacheRead)} cache`;
    if (state === 'unavailable' && (tokens > 0 || cacheRead > 0)) {
        const note = `${formatTokens(tokens)} new tokens observed; cost unavailable`;
        return textKpi('today', 'TODAY', { unavailable: true, costState: state, subtitle: note, title: note });
    }
    if (state === 'partial') {
        return textKpi('today', 'TODAY', {
            value: `~${formatCost(cost)}+`,
            costState: state,
            subtitle: volume,
            title: `${title}; partial cost coverage — some of ${formatTokens(tokens)} new tokens observed are unpriced`,
        });
    }
    if (tokens === 0 && cacheRead === 0 && cost === 0) {
        // An active ledger that has seen nothing yet: a real zero.
        return textKpi('today', 'TODAY', { value: `~${formatCost(0)}`, tone: 'quiet', costState: state, subtitle: 'No spend observed yet today', title });
    }
    return textKpi('today', 'TODAY', { value: costText(cost), costState: state, subtitle: volume, title });
}

function burnKpi(rate) {
    const burn = finiteNumber(rate?.costPerHour);
    if (!rate || burn === null) {
        return textKpi('burn', 'BURN / HR', { unavailable: true, title: 'Rate appears after 2m of observation' });
    }
    const state = costStateOf(rate);
    if (state === 'unavailable') {
        const tokensPerHour = Math.round(finiteNumber(rate.tokensPerHour) ?? 0);
        return textKpi('burn', 'BURN / HR', { unavailable: true, costState: state, title: `${formatTokens(tokensPerHour)}/h (cost unavailable)` });
    }
    return textKpi('burn', 'BURN / HR', {
        value: `~${formatCost(burn)}/h${state === 'partial' ? '+' : ''}`,
        costState: state,
        title: state === 'partial' ? 'Spend rate over the trailing window; partial cost coverage' : 'Spend rate over the trailing window',
    });
}

function buildMine(input, ctx, roster) {
    const spend = readSpend(input.spend, ctx.now);
    const today = spend?.today || null;
    // Burn only: provider quotas never appear on the Token Mine.
    const kpis = [todayKpi(spend, today), burnKpi(spend?.burnRate || null)];

    const assayRaw = input.mineAssay && typeof input.mineAssay === 'object' ? input.mineAssay : null;
    let assay;
    if (!assayRaw) {
        assay = { key: 'mine-assay', title: 'LIVE 60S ASSAY', meta: 'last 60s', available: false, emptyText: 'Assay unavailable.' };
    } else if ((nonNegativeCount(assayRaw.sessions) ?? 0) === 0) {
        // Nobody is burning: say so, not `input unknown` or `0/0 covered`.
        assay = {
            key: 'mine-assay',
            title: 'LIVE 60S ASSAY',
            meta: 'last 60s',
            available: true,
            empty: true,
            emptyText: 'No active sessions.',
            project: assayRaw.project || null,
            sessions: 0,
        };
    } else {
        const tokens = assayRaw.tokens || {};
        const cost = assayRaw.cost || {};
        const covered = nonNegativeCount(tokens.covered) ?? 0;
        const sessions = nonNegativeCount(assayRaw.sessions) ?? 0;
        const input60 = covered > 0 ? nonNegativeCount(tokens.input) : null;
        const cache60 = covered > 0 ? nonNegativeCount(tokens.cacheRead) : null;
        const usd = finiteNumber(cost.usd);
        const stamps = Array.isArray(cost.stamps) ? cost.stamps : [];
        const mixed = /incl\. est\./.test(String(cost.label || '')) || stamps.includes('mixed');
        const missing = nonNegativeCount(cost.missing) ?? 0;
        assay = {
            key: 'mine-assay',
            title: 'LIVE 60S ASSAY',
            meta: 'last 60s',
            available: true,
            empty: false,
            project: assayRaw.project || null,
            sessions,
            covered,
            unknown: nonNegativeCount(tokens.unknown) ?? 0,
            input: input60,
            cacheRead: cache60,
            inputText: input60 === null ? 'input unknown' : `${formatTokens(input60)} input`,
            cacheText: cache60 === null ? 'cache read unknown' : `${formatTokens(cache60)} cache read`,
            usd,
            costText: usd === null ? 'insufficient coverage' : `~${formatCost(usd)} / last min${mixed ? ' · incl. est.' : ''}`,
            coverage: ['ok', 'insufficient', 'none'].includes(cost.coverage) ? cost.coverage : (usd === null ? 'none' : 'ok'),
            coverageText: `${nonNegativeCount(cost.covered) ?? 0}/${sessions} sessions covered`,
            missing,
            mixed,
            note: missing > 0 ? `${missing} session${missing === 1 ? '' : 's'} uncovered` : '',
        };
    }

    const rollups = spend?.rollups && typeof spend.rollups === 'object' ? spend.rollups : null;
    const since = positiveTime(spend?.coverage?.since);
    const hasSpend = row => (finiteNumber(row?.cost) || 0) > 0 || (nonNegativeCount(row?.tokens) || 0) > 0 || (nonNegativeCount(row?.cacheRead) || 0) > 0;
    const projects = listOf(rollups?.projects).filter(hasSpend).map(row => spendRow(row, { kind: 'project' }));
    const providers = listOf(rollups?.providers).filter(hasSpend).map(row => spendRow(row, { kind: 'provider' }));
    const breakdown = {
        key: 'mine-breakdown',
        title: 'BURN TODAY',
        meta: 'observed locally',
        available: Boolean(spend),
        // Today's new + cache totals beside `observed since …`; null when
        // the ledger is unavailable.
        todaySummary: spend && today ? (({ tokens, cacheRead, tokensText, cacheText, costState }) => (
            { tokens, cacheRead, tokensText, cacheText, costState }
        ))(spendAmounts(today)) : null,
        coverageText: !spend ? 'Spend ledger unavailable' : since ? `observed since ${clockText(since)}` : 'coverage start unknown',
        coverageSince: since,
        projects: projects.slice(0, MINE_ROLLUP_LIMIT),
        hiddenProjects: Math.max(0, projects.length - MINE_ROLLUP_LIMIT),
        providers: providers.slice(0, MINE_ROLLUP_LIMIT),
        hiddenProviders: Math.max(0, providers.length - MINE_ROLLUP_LIMIT),
        emptyText: spend ? 'No spend observed yet today.' : 'Spend ledger unavailable.',
    };

    const sessionRows = listOf(rollups?.sessions).filter(hasSpend).map((row) => {
        const key = String(row?.key || '');
        const liveAgent = row?.live ? ctx.liveById.get(key) : null;
        return {
            key,
            agentId: key,
            name: liveAgent ? agentName(liveAgent) : String(row?.name || key || 'unknown'),
            live: Boolean(liveAgent),
            targetAgentId: liveAgent ? key : null,
            project: row?.project ? shortProjectName(row.project, 'unattributed') : '',
            provider: row?.provider ? String(row.provider) : '',
            ...spendAmounts(row),
        };
    });
    const sessions = {
        key: 'mine-sessions',
        title: 'TOP SESSIONS TODAY',
        entries: sessionRows,
        ...splitVisible(sessionRows),
        emptyText: spend ? 'No session spend observed yet today.' : 'Spend ledger unavailable.',
    };
    return { kpis, kpiColumns: 2, sections: [assay, breakdown, sessions, roster] };
}

const UNKNOWN_HOST_KEY = '__unknown__';

// Live (working) portal calls. `key` hashes the full lowercased host or MCP
// server identity, taken before any redaction or truncation, so two long
// hosts never merge under one display string (and the raw host never rides
// in the key).
function portalCalls(ctx) {
    const calls = [];
    for (const agent of ctx.live) {
        if (!isWorkingStatus(agent)) continue;
        const tool = liveTool(agent);
        if (!tool) continue;
        const classification = currentClassification(agent);
        if (placedBuilding(classification) !== 'portal') continue;
        const identity = portalHostIdentity(tool, liveToolInput(agent), classification);
        calls.push(identity
            ? { agent, key: `host:${hash53(identity.toLowerCase())}`, host: middleTruncate(safePhrase(identity, 512), 40), unknown: false }
            : { agent, key: UNKNOWN_HOST_KEY, host: 'no host reported', unknown: true });
    }
    return calls;
}

function buildPortal(input, ctx, roster) {
    const calls = portalCalls(ctx);
    const byHost = new Map();
    for (const { agent, key, host, unknown } of calls) {
        if (!byHost.has(key)) byHost.set(key, { key, host, unknown, count: 0, agents: [] });
        const group = byHost.get(key);
        group.count += 1;
        group.agents.push(agentRef(agent));
    }
    const hosts = [...byHost.values()].sort((a, b) => (Number(a.unknown) - Number(b.unknown))
        || (b.count - a.count)
        || a.host.localeCompare(b.host)
        || a.key.localeCompare(b.key));
    const knownHosts = hosts.filter(entry => !entry.unknown).length;
    const unaddressed = byHost.get(UNKNOWN_HOST_KEY)?.count || 0;
    const kpis = [
        kpi('on-site', 'ON SITE', roster.counts.present, { title: 'Sessions at the gate' }),
        kpi('calls', 'CALLS', calls.length, { title: 'Live web, browser and remote calls' }),
        kpi('hosts', 'HOSTS', knownHosts, {
            title: unaddressed
                ? `Distinct hosts and MCP servers; ${unaddressed} call${unaddressed === 1 ? '' : 's'} reported no host`
                : 'Distinct hosts and MCP servers',
        }),
    ];
    return {
        kpis,
        sections: [
            roster,
            { key: 'portal-hosts', title: 'THROUGH THE GATE', entries: hosts, ...splitVisible(hosts), emptyText: 'Gate dormant — no web, browser, or remote calls in flight.' },
        ],
    };
}

function formatCompactionTokens(tokens) {
    const value = Number(tokens);
    if (!Number.isFinite(value) || value < 0) return '';
    if (value >= 1_000_000) {
        const millions = value / 1_000_000;
        return `${millions >= 10 ? String(Math.round(millions)) : String(Number(millions.toFixed(1)))}M`;
    }
    if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
    return String(Math.round(value));
}

// Same reading as ActivityPanel's `formatCompactionLabel` (`412K → 38K`),
// kept here so this model never imports the DOM panel.
export function compactionLabel(compaction) {
    if (!compaction || typeof compaction !== 'object') return '';
    const pre = Number(compaction.preTokens);
    if (!Number.isFinite(pre) || pre <= 0) return '';
    const post = compaction.postTokens;
    const hasPost = post !== null && post !== undefined && Number.isFinite(Number(post)) && Number(post) >= 0;
    return hasPost ? `${formatCompactionTokens(pre)} → ${formatCompactionTokens(Number(post))}` : formatCompactionTokens(pre);
}

function buildArchive(input, ctx, roster) {
    let reading = 0;
    let searches = 0;
    for (const agent of ctx.live) {
        if (!isWorkingStatus(agent)) continue;
        const classification = currentClassification(agent);
        if (placedBuilding(classification) !== 'archive') continue;
        const category = toolCategory(liveTool(agent));
        if (ARCHIVE_SEARCH_REASONS.has(classification.reason) || category === 'search') searches += 1;
        else reading += 1;
    }
    const tied = rosterAgents(roster, ctx);
    const files = fileBench(tied, 'read')
        .map(entry => ({ ...entry, readers: entry.agents, readerCount: entry.agents.length }))
        .sort((a, b) => (b.readerCount - a.readerCount) || (b.lastAt - a.lastAt) || a.key.localeCompare(b.key));
    const kpis = [
        kpi('reading', 'READING', reading, { title: 'Live reads and documentation work' }),
        kpi('searches', 'SEARCHES', searches, { title: 'Live grep, glob and find calls' }),
        kpi('files', 'FILES', files.length, { title: 'Distinct paths read by Archive sessions' }),
    ];
    const compactions = ctx.live.flatMap((agent) => {
        const list = Array.isArray(agent.compactions) ? agent.compactions : [];
        const latest = [...list].reverse().find(entry => compactionLabel(entry));
        if (!latest) return [];
        return [{
            ...agentRef(agent),
            label: compactionLabel(latest),
            count: nonNegativeCount(agent.compactionCount) ?? list.length,
            at: positiveTime(latest.at),
            trigger: latest.trigger || 'unknown',
        }];
    }).sort((a, b) => ((b.at || 0) - (a.at || 0)) || a.agentId.localeCompare(b.agentId));
    const sections = [
        roster,
        {
            key: 'archive-files',
            title: 'MOST CONSULTED',
            entries: files,
            ...splitVisible(files),
            emptyText: reading + searches > 0 ? 'No file paths reported by readers yet.' : 'No reads observed.',
        },
    ];
    if (compactions.length) {
        sections.push({ key: 'archive-compactions', title: 'COMPACTIONS', meta: 'observed', entries: compactions, ...splitVisible(compactions) });
    }
    return { kpis, sections };
}

// What one checks event is about: its PR, else its CI run, else the command
// that watched it, else only itself — uncorrelated runs never clear each other.
function checksCorrelationKey(event) {
    const project = String(event.project || '');
    if (event.pr !== null && event.pr !== undefined && event.pr !== '') return `${project}\u0000pr:${event.pr}`;
    if (event.runId) return `${project}\u0000run:${event.runId}`;
    if (event.commandHash) return `${project}\u0000cmd:${event.commandHash}`;
    return `${project}\u0000evt:${event.id}`;
}

/**
 * Standing CI failures within the window. Per correlation key, events apply
 * in time order: a `fail` stands until a LATER terminal `pass` of the same
 * key clears it; `pending` and `unknown` never clear a failure.
 */
function failedChecks(ctx) {
    const byKey = new Map();
    for (const agent of ctx.live) {
        const events = Array.isArray(agent.gitEvents) ? agent.gitEvents : [];
        events.forEach((raw, index) => {
            if (String(raw?.type || '').toLowerCase() !== 'checks') return;
            let event = null;
            try {
                event = normalizeHarborPanelEvent(raw, agent, index);
            } catch {
                event = null;
            }
            if (!event) return;
            const key = checksCorrelationKey(event);
            if (!byKey.has(key)) byKey.set(key, []);
            byKey.get(key).push({ ...event, agent });
        });
    }
    const standing = [];
    for (const events of byKey.values()) {
        events.sort((a, b) => (a.timestamp - b.timestamp) || String(a.id).localeCompare(String(b.id)));
        let failure = null;
        for (const event of events) {
            if (event.outcome === 'fail') failure = event;
            else if (event.outcome === 'pass') failure = null;
        }
        if (failure) standing.push(failure);
    }
    return standing
        .filter(event => event.timestamp > 0 && ctx.now - event.timestamp <= BUILDING_FAILED_CHECKS_WINDOW_MS)
        .sort((a, b) => (b.timestamp - a.timestamp) || String(a.id).localeCompare(String(b.id)))
        .map(event => ({
            id: event.id,
            project: event.project,
            name: repoDisplayName(event.project) || shortProjectName(event.project),
            branch: event.branch || '',
            pr: event.pr ?? null,
            url: event.url || '',
            label: event.label,
            timestamp: event.timestamp,
            agentId: agentIdOf(event.agent),
            agentName: agentName(event.agent),
        }));
}

function buildWatchtower(input, ctx, roster) {
    const buckets = bucketAgents(ctx.live);
    const distressed = [...buckets.errors, ...buckets.quota].sort(compareByWaitAge);
    const availability = harborAvailability(input);
    const failedLanes = new Map();
    if (availability.pending) {
        const ledger = buildHarborLedger(input, ctx);
        for (const group of ledger?.groups || []) {
            for (const lane of group.lanes) {
                if (!lane.failure) continue;
                const entry = harborLane(lane, group.profile?.accent || null, ctx.now);
                failedLanes.set(entry.key, { ...entry, name: group.name, source: 'standing' });
            }
        }
    }
    if (availability.failed) {
        for (const repo of listOf(input.failedPushState?.repos)) {
            const project = String(repo?.project || '');
            if (!project) continue;
            // `HEAD` / `refs/heads/main` fold into the ledger's lane names.
            const branch = normalizeRepoBranch(repo?.branch);
            const key = `${project}\u0000${branch}`;
            const known = failedLanes.get(key);
            if (known) {
                known.source = 'both';
                continue;
            }
            failedLanes.set(key, {
                key,
                project,
                branch,
                name: repoDisplayName(project) || shortProjectName(project),
                branchText: branch ? middleTruncate(branch, 26) : 'detached',
                accent: repoProfile(project)?.accent || null,
                failed: true,
                failureAt: positiveTime(repo?.latestEventTime),
                source: 'beacon',
            });
        }
    }
    const lanes = [...failedLanes.values()].sort((a, b) => ((b.failureAt || 0) - (a.failureAt || 0)) || a.key.localeCompare(b.key));
    const watching = ctx.live.filter(agent => isWorkingStatus(agent) && WATCH_REASONS.has(currentClassification(agent)?.reason)).length;
    const checks = failedChecks(ctx);
    const failedAvailable = availability.failed;
    const kpis = [
        targetKpi('distress', 'DISTRESS', distressed, 'error', 'Live sessions in error or rate limited'),
        kpi('failed-pushes', 'PUSH FAIL', failedAvailable ? lanes.length : null, {
            tone: 'error',
            unavailable: !failedAvailable,
            title: failedAvailable ? 'Recent and standing failed push lanes' : 'Harbor telemetry unavailable',
        }),
        kpi('watching', 'WATCHING', watching, { title: 'Live CI and condition watches' }),
    ];
    const lit = distressed.length > 0 || lanes.length > 0;
    const distressRows = distressed.map(agent => ({
        ...agentRef(agent),
        bucket: bucketForStatus(agent.status),
        reason: bucketForStatus(agent.status) === 'errors' ? 'error' : 'rate limited',
        anchor: anchorOf(agent),
    }));
    const distressSplit = splitVisible(distressRows, BUILDING_ROSTER_VISIBLE_LIMIT);
    const laneSplit = splitVisible(lanes, BUILDING_ROSTER_VISIBLE_LIMIT);
    let emptyText = 'Beacon dark — no errors, limits, or failed pushes.';
    if (!failedAvailable) emptyText = 'Beacon dark — no errors or limits; Harbor telemetry unavailable.';
    if (!lit && checks.length > 0) emptyText = 'Beacon dark — recent failed checks below.';
    const beacon = {
        key: 'beacon',
        title: 'BEACON',
        lit,
        // Full lists stay for compatibility; render the capped halves.
        distressed: distressRows,
        visibleDistressed: distressSplit.visible,
        overflowDistressed: distressSplit.overflow,
        hiddenDistressed: distressSplit.hiddenCount,
        failedLanes: lanes,
        visibleFailedLanes: laneSplit.visible,
        overflowFailedLanes: laneSplit.overflow,
        hiddenFailedLanes: laneSplit.hiddenCount,
        failedPushesAvailable: failedAvailable,
        failedChecks: checks.slice(0, BUILDING_SECTION_VISIBLE_LIMIT),
        hiddenChecks: Math.max(0, checks.length - BUILDING_SECTION_VISIBLE_LIMIT),
        emptyText,
    };
    const state = input.villageState && typeof input.villageState === 'object' ? input.villageState : null;
    const providers = listOf(state?.providers).map(provider => ({
        id: String(provider?.id ?? provider?.name ?? 'unknown'),
        name: String(provider?.name ?? provider?.id ?? 'unknown'),
        health: String(provider?.health || 'unavailable'),
        sessions: nonNegativeCount(provider?.sessions) ?? 0,
        skippedLines: nonNegativeCount(provider?.skippedLines) ?? 0,
    }));
    const healthCounts = { healthy: 0, empty: 0, degraded: 0, unavailable: 0 };
    for (const provider of providers) {
        const key = Object.prototype.hasOwnProperty.call(healthCounts, provider.health) ? provider.health : 'unavailable';
        healthCounts[key] += 1;
    }
    const watchtowers = {
        key: 'watchtowers',
        title: 'LOCAL WATCHTOWERS',
        meta: 'this machine',
        available: Boolean(state),
        providersKnown: state ? state.providersKnown !== false : false,
        phase: state?.phase ? String(state.phase) : null,
        link: state?.link ? {
            state: String(state.link.state || 'unknown'),
            stale: state.link.stale === true,
            lastMessageAt: positiveTime(state.link.lastMessageAt),
        } : null,
        healthCounts,
        providers: providers
            .filter(provider => provider.health === 'degraded' || provider.sessions > 0 || provider.skippedLines > 0)
            .sort((a, b) => (Number(b.health === 'degraded') - Number(a.health === 'degraded')) || (b.sessions - a.sessions) || a.id.localeCompare(b.id)),
        emptyText: !state ? 'Village state unavailable.'
            : state.providersKnown === false ? 'Waiting for provider telemetry.'
                : 'No provider is reporting sessions.',
    };
    return { kpis, sections: [beacon, roster, watchtowers] };
}

const BUILDERS = Object.freeze({
    command: buildCommand,
    tavern: buildTavern,
    harbor: buildHarbor,
    forge: buildForge,
    taskboard: buildTaskboard,
    mine: buildMine,
    portal: buildPortal,
    archive: buildArchive,
    watchtower: buildWatchtower,
});

// ─── signature ───────────────────────────────────────────────────────────

// Volatile clock text (ages that tick every second) and `now` stay out of
// the signature; the IDs, anchors, targets, links, titles and tones that
// drive the paint and its handlers stay in. Mirrors are serialized once:
// `entries` when `visible` + `overflow` already hold every item, the full
// beacon lists beside their capped halves, crews' `squads` / `teams` beside
// `visible`, and a bench tile's `agents` beside its `writers` / `readers`.
function signatureReplacer(key, value) {
    if (typeof key === 'string' && key.endsWith('AgeText')) return undefined;
    if (key === 'tavern' || key === 'signature' || key === 'now') return undefined;
    if (key === 'entries' && Array.isArray(this?.visible) && Array.isArray(this?.overflow)) return undefined;
    if (key === 'distressed' && Array.isArray(this?.visibleDistressed)) return undefined;
    if (key === 'failedLanes' && Array.isArray(this?.visibleFailedLanes)) return undefined;
    if ((key === 'squads' || key === 'teams') && Array.isArray(this?.visible)) return undefined;
    if (key === 'agents' && (Array.isArray(this?.writers) || Array.isArray(this?.readers))) return undefined;
    if (value instanceof Map) return [...value.entries()];
    if (value === Infinity) return 'Infinity';
    return value;
}

// cyrb53: a fast 53-bit string hash, so a 100-agent section signature stays
// a short fixed-size string however large the section grows.
function hash53(text) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        h1 = Math.imul(h1 ^ code, 2654435761);
        h2 = Math.imul(h2 ^ code, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** A bounded, deterministic signature of a model fragment (see the replacer). */
export function buildingPanelSignature(value) {
    const json = JSON.stringify(value, signatureReplacer) ?? 'undefined';
    return `${json.length.toString(36)}.${hash53(json)}`;
}

// ─── entry point ─────────────────────────────────────────────────────────

function buildingType(building) {
    const raw = building && typeof building === 'object'
        ? (building.type || building.buildingType || building.id || '')
        : building;
    return String(raw || '').trim().toLowerCase();
}

/**
 * Build the Building Sheet model. Every collection may arrive as a Map, an
 * array, null or undefined. See the file header for the truthfulness rules.
 */
export function buildBuildingPanelModel(input = {}) {
    const source = input && typeof input === 'object' ? input : {};
    const building = source.building && typeof source.building === 'object' ? source.building : { type: source.building };
    const type = buildingType(building);
    const ctx = makeContext(source);
    const occupants = listOf(source.occupants).map(ctx.resolve).filter(Boolean);
    const routeAgents = listOf(source.routeAgents).map(ctx.resolve).filter(Boolean);
    const assignedAgents = ctx.live.filter(agent => currentBuildingTarget(agent) === type);
    // Departed and unresolved rows never reach the arithmetic; the director's
    // own counts are not borrowed (they may include departing bodies).
    const instrument = buildBuildingInstrumentModel({
        building,
        occupants,
        assignedAgents,
        routeAgents,
        reservations: listOf(source.reservations).filter(reservation => ctx.resolve(reservation?.agentId)),
        external: null,
    });
    const roster = buildRoster(type, source, ctx, instrument);
    const builder = BUILDERS[type];
    const built = builder ? builder(source, ctx, roster) : { kpis: [], sections: [roster] };
    const { tavern: _tavern, ...publicRoster } = roster;
    // Each section's signature is computed once, from its own canonical data.
    const sections = built.sections.map(section => (section === roster ? publicRoster : section))
        .map(section => ({ ...section, signature: buildingPanelSignature(section) }));
    const rosterSection = sections.find(section => section.key === 'roster') || null;
    const kpiColumns = built.kpiColumns || 3;
    const model = {
        type,
        label: String(building.label || building.shortLabel || type || 'BUILDING'),
        tagline: typeof building.description === 'string' ? building.description : '',
        district: building.district ? String(building.district) : '',
        accent: BUILDING_ACCENTS[type] || null,
        kpiColumns,
        kpis: built.kpis,
        // The renderer's KPI gate; stable across a ticking `now` (an anchored
        // KPI keys on its anchor, not on its minute-granular clock text).
        kpiSignature: JSON.stringify([kpiColumns, built.kpis.map(entry => (entry.anchor ? { ...entry, value: undefined } : entry))]),
        capacitySummary: capacitySummary(type, roster),
        instrument: { presence: instrument.presence, signal: instrument.signal, queue: instrument.queue },
        director: projectBuildingDirectorSignal(source.external, ctx.now),
        roster: rosterSection,
        sections,
        now: ctx.now,
    };
    // Composed from the parts, never a re-serialization of the whole model
    // (the director projection does not paint and is left out).
    model.signature = [
        JSON.stringify([model.type, model.label, model.tagline, model.district, model.accent]),
        model.kpiSignature,
        JSON.stringify(model.capacitySummary),
        ...sections.map(section => section.signature),
    ].join('|');
    return model;
}
