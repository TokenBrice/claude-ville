// Phase 3 (3.3) — the Harbor Log's own reading of git events, pure and
// node-tested. Two things live here and nowhere else:
//
// 1. Panel-only PR and checks rows. `gitEventKind` deliberately returns null
//    for `pr` and `checks` (HarborTraffic's PR fallback and the visit
//    intents depend on that), so the panel normalizes those two kinds itself
//    and hands every other event to `normalizeGitEvent` unchanged.
// 2. Sticky publication: a commit stays `pushed` after its hull retires
//    (reduced-motion instant retirement included, and when the panel first
//    opens long after the hull left) from the harbor's persisted evidence:
//    published shas/ids, else its own (repo, branch) lane's replay floor.

import { normalizeGitEvent, parseEventTime } from './GitEventIdentity.js';
import {
    eventBranch,
    harborRepoKey,
    normalizeSha,
    shasMatch,
    trafficIdentity,
} from '../character-mode/HarborState.js';

export const HARBOR_PANEL_PR_ACTIONS = Object.freeze(['create', 'merge']);
export const HARBOR_CHECKS_OUTCOMES = Object.freeze(['pass', 'fail', 'pending', 'unknown']);

const CHECKS_OUTCOME_ALIASES = Object.freeze({
    pass: 'pass', passed: 'pass', passing: 'pass', success: 'pass', succeeded: 'pass', ok: 'pass', green: 'pass',
    fail: 'fail', failed: 'fail', failing: 'fail', failure: 'fail', error: 'fail', errored: 'fail', red: 'fail',
    pending: 'pending', running: 'pending', queued: 'pending', in_progress: 'pending', waiting: 'pending',
});

export const CHECKS_OUTCOME_LABEL = Object.freeze({
    pass: 'Checks passed',
    fail: 'Checks failed',
    pending: 'Checks pending',
    unknown: 'Checks reported',
});

// `pass | fail | pending | unknown` from whatever a producer said.
export function normalizeChecksOutcome(value) {
    const key = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    return CHECKS_OUTCOME_ALIASES[key] || 'unknown';
}

// An external link is followed only when it is plain http(s); anything else
// (javascript:, data:, relative paths) renders as text.
export function safeExternalUrl(value) {
    const text = String(value ?? '').trim();
    if (!/^https?:\/\/[^\s/?#]+/i.test(text)) return '';
    if (typeof URL === 'function') {
        try {
            const url = new URL(text);
            return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
        } catch {
            return '';
        }
    }
    return text;
}

// A pull request's number: explicit `number` / `prNumber` / `pr`, else the
// one in its pull URL; null when neither names it.
export function panelPullRequestNumber(event = {}) {
    for (const value of [event.number, event.prNumber, event.pr]) {
        if (value === null || value === undefined || value === '') continue;
        const n = Number(String(value).replace(/^#/, ''));
        if (Number.isInteger(n) && n > 0) return n;
    }
    const match = String(event.prUrl || event.url || '').match(/\/pull\/(\d+)(?:[/?#]|$)/);
    return match ? Number(match[1]) : null;
}

function panelProject(event, agent) {
    return String(event.project || event.projectPath || event.repository || event.repo
        || agent.projectPath || agent.project || 'unknown');
}

function panelTimestamp(event, agent) {
    return parseEventTime(
        event.timestamp || event.time || event.ts || event.completedAt || event.completed_at,
        parseEventTime(agent.lastSessionActivity, 0),
    );
}

function panelRepoRoot(event, agent, project) {
    const sameProject = !!agent.projectPath && String(project) === String(agent.projectPath);
    return String(event.repoRoot || (sameProject ? agent.repoRoot : '') || '');
}

// The PR command's own result: success, failed, or (no outcome yet) unknown.
function pullRequestStatus(event) {
    if (event.success === true) return 'success';
    if (event.success === false) return 'failed';
    const exitCode = event.exitCode ?? event.exit_code;
    if (exitCode !== null && exitCode !== undefined && exitCode !== '' && Number.isFinite(Number(exitCode))) {
        return Number(exitCode) === 0 ? 'success' : 'failed';
    }
    const text = String(event.status || '').toLowerCase();
    if (['success', 'succeeded', 'ok', 'merged', 'opened', 'created', 'completed'].includes(text)) return 'success';
    if (['failed', 'failure', 'error', 'errored', 'rejected'].includes(text)) return 'failed';
    if (['cancelled', 'canceled'].includes(text)) return 'cancelled';
    return 'unknown';
}

const PR_ACTION_WORDS = Object.freeze({
    create: { success: 'opened', failed: 'open failed', cancelled: 'open cancelled', unknown: 'opening' },
    merge: { success: 'merged', failed: 'merge failed', cancelled: 'merge cancelled', unknown: 'merging' },
});

export function pullRequestPanelLabel({ action, pr, status }) {
    const words = PR_ACTION_WORDS[action] || PR_ACTION_WORDS.create;
    return `PR${pr ? ` #${pr}` : ''} ${words[status] || words.unknown}`;
}

function panelCommonFields(event, agent, type, index) {
    const project = panelProject(event, agent);
    const timestamp = panelTimestamp(event, agent);
    return {
        id: String(event.id || event.eventId || `${type}:${project}:${timestamp}:${index}`),
        type,
        project,
        repoRoot: panelRepoRoot(event, agent, project),
        timestamp,
        ts: timestamp,
        sha: '',
        force: null,
        inferred: event.inferred === true,
        provider: String(event.provider || agent.provider || ''),
        sessionId: String(event.sessionId || event.session_id || agent.sessionId || ''),
        agentId: String(agent.id || agent.agentId || ''),
        agentName: String(event.agentName || agent.agentName || agent.name || ''),
    };
}

function normalizePanelPullRequest(event, agent, index) {
    if (event.dryRun === true) return null;
    const action = String(event.action || '').toLowerCase();
    if (!HARBOR_PANEL_PR_ACTIONS.includes(action)) return null;
    const pr = panelPullRequestNumber(event);
    const status = pullRequestStatus(event);
    const common = panelCommonFields(event, agent, 'pr', index);
    return {
        ...common,
        action,
        pr,
        number: pr,
        url: safeExternalUrl(event.url || event.prUrl),
        title: String(event.title || event.prTitle || ''),
        branch: String(event.branch || event.headRef || ''),
        success: typeof event.success === 'boolean' ? event.success : null,
        status,
        label: pullRequestPanelLabel({ action, pr, status }),
    };
}

function normalizePanelChecks(event, agent, index) {
    if (event.dryRun === true) return null;
    const outcome = normalizeChecksOutcome(event.outcome ?? event.conclusion ?? event.status);
    const pr = panelPullRequestNumber(event);
    const source = String(event.source || '').toLowerCase() === 'run' ? 'run' : 'pr';
    const common = panelCommonFields(event, agent, 'checks', index);
    return {
        ...common,
        outcome,
        status: outcome,
        pr,
        number: pr,
        source,
        watch: event.watch === true,
        url: safeExternalUrl(event.url),
        branch: String(event.branch || ''),
        label: CHECKS_OUTCOME_LABEL[outcome],
    };
}

/**
 * The Harbor Log's normalizer: `pr` and `checks` take the panel's own shape
 * (the shared normalizer has no kind for them, by contract); every other
 * event goes through `normalizeGitEvent` with `options`.
 */
export function normalizeHarborPanelEvent(event, agent = {}, index = 0, options = {}) {
    if (!event || typeof event !== 'object') return null;
    const type = String(event.type || '').toLowerCase();
    if (type === 'pr') return normalizePanelPullRequest(event, agent || {}, index);
    if (type === 'checks') return normalizePanelChecks(event, agent || {}, index);
    return normalizeGitEvent(event, agent, index, options);
}

// ─── sticky publication ──────────────────────────────────────────────────

function collectionHas(collection, key) {
    if (!collection || !key) return false;
    if (typeof collection.has === 'function') return collection.has(key);
    if (Array.isArray(collection)) return collection.includes(key);
    return false;
}

function collectionValues(collection) {
    if (!collection) return [];
    if (collection instanceof Map) return collection.keys();
    if (typeof collection.values === 'function') return collection.values();
    return Array.isArray(collection) ? collection : [];
}

// The replay floor of the commit's own (repo, branch) lane, 0 when none.
// Floors are `{ eventTime }` records (a bare number is accepted too); a
// state without `commitReplayFloors` (a test stub) simply has none.
export function harborCommitReplayFloor(state, event = {}) {
    const floors = state?.commitReplayFloors;
    if (!floors || typeof floors.get !== 'function') return 0;
    const floor = floors.get(trafficIdentity(harborRepoKey(event), eventBranch(event)));
    const value = Number(floor && typeof floor === 'object' ? floor.eventTime : floor);
    return Number.isFinite(value) && value > 0 ? value : 0;
}

function shaIsPublished(shas, sha) {
    if (!sha || !shas) return false;
    if (collectionHas(shas, sha)) return true;
    if (sha.length >= 40) return false;
    // A short sha against full published ones (bounded set).
    for (const value of collectionValues(shas)) {
        if (shasMatch(normalizeSha(value), sha)) return true;
    }
    return false;
}

/**
 * True when the harbor holds evidence that `event` (a normalized commit) was
 * published: its id or sha is in `publishedCommitIds` / `publishedCommitShas`,
 * or its timestamp is at or below its own lane's replay floor. A repo whose
 * pushes carry verified landed shas (`containmentRepos`) judges a
 * sha-bearing commit by sha publication only, as the harbor does.
 */
export function harborCommitIsPublished(state, event) {
    if (!state || !event || event.type !== 'commit') return false;
    const id = String(event.id || '');
    if (id && collectionHas(state.publishedCommitIds, id)) return true;
    const sha = normalizeSha(event.sha);
    const shas = state.publishedCommitShas;
    if (shaIsPublished(shas, sha)) return true;
    if (sha && shas && collectionHas(state.containmentRepos, harborRepoKey(event))) return false;
    const timestamp = Number(event.timestamp);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return false;
    const floor = harborCommitReplayFloor(state, event);
    return floor > 0 && timestamp <= floor;
}

/**
 * A commit row's cargo: `unpushed` while its live hull is docked, `pushed`
 * while it sails (departing) or once the harbor holds publication evidence,
 * '' otherwise (not in the harbor). `cargo` maps event ids to the live
 * hull's state.
 */
export function harborCommitCargo(event, cargo, state) {
    if (!event || event.type !== 'commit') return '';
    const live = cargo?.get?.(event.id) || '';
    if (live) return live;
    return harborCommitIsPublished(state, event) ? 'pushed' : '';
}
