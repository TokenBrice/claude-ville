import { normalizeRepoBranch, repoBranchProfile, repoDisplayName, repoProfile, setHarborRepos } from '../shared/RepoColor.js';
import { gitEventKind, gitEventSources, normalizeGitEvent, normalizePushStatus, parseEventTime, shortGitLabel } from '../shared/GitEventIdentity.js';
import { BERTHS, QUAY_GROUPS, buildDockLayoutFresh, isCommitLagoonZone, stableHash, toWorld } from './HarborLayout.js';
import { assignedQuayIndex, gitEventStatusLabel, harborCanonicalRepoRoot, pullRequestIdentity } from './HarborState.js';

const HARBOR_CRATE_TTL_MS = 30000;
const MAX_LABEL_CHARS = 30;
// Spec 04 §3.3 — `gh pr checks` / `gh run watch --exit-status`: verified pass
// hoists a second pennant on the matching PR cutter for up to 60 min (or until
// next checks event / merge); fail stands the failure bracket on that cutter.
export const CHECKS_PENNANT_HOLD_MS = 60 * 60 * 1000;
// Orphan checks slots kept on the jetties at once (each expires on
// CHECKS_PENNANT_HOLD_MS anyway).
const MAX_JETTY_CHECKS = 256;
const MAX_SEEN_CHECKS_IDS = 512;

// S9 — the Harbor jetty's tie-up posts (the timber deck south of the master's
// office), one per quay group, where a failed push with no docked ship is
// bracketed.
const HARBOR_JETTY_SLIPS = Object.freeze([
    Object.freeze({ tileX: 32.4, tileY: 20.0 }),
    Object.freeze({ tileX: 31.7, tileY: 20.3 }),
    Object.freeze({ tileX: 32.9, tileY: 19.6 }),
    Object.freeze({ tileX: 31.1, tileY: 20.6 }),
]);

// An agent's repo stays "home" (a lit anchorage) this long after its last update.
export const REPO_ANCHORAGE_ACTIVE_MS = 5 * 60 * 1000;

function isHarborCrateTool(agent) {
    const text = `${agent?.currentTool || ''} ${agent?.currentToolInput || ''} ${agent?.lastToolInput || ''}`.toLowerCase();
    return /\bgit\s+(status|diff|show)\b/.test(text);
}

// Repo profiles resolve live: RepoColor's visible-repo registry can move a
// repo's pennant when the on-screen set changes, so a private cache would
// keep a stale slot after a repo leaves and returns.
export function trafficProfile(project, branch = '') {
    return repoBranchProfile(project, normalizeRepoBranch(branch));
}

export function trafficShortName(project, branch = '') {
    return trafficProfile(project, branch).shortName;
}

export function trafficLabel(project, branch = '', maxChars = 26) {
    const normalizedBranch = normalizeRepoBranch(branch);
    const repo = shortGitLabel(repoDisplayName(project), maxChars, '…');
    if (!normalizedBranch) return repo;
    return `${repo}/${shortGitLabel(normalizedBranch, 14, '…')}`;
}

// One row per repo with docked commits or a failed push. A failed push with
// nothing docked (no batch) still makes a row, so `harbor:updated` reports it;
// `agentId` is the agent whose failure the Harbor's bracket marks (its docked
// failed ship first, else its latest failed push), the key its cue is scored by.
// The row's standing failure is its newest one: when, which word
// (failed / rejected) and the first stderr line the server kept.
function noteFailure(row, at, status, reason) {
    if (!(at > 0) || at < row.latestFailureAt) return;
    row.latestFailureAt = at;
    row.failureStatus = status === 'rejected' ? 'rejected' : 'failed';
    row.failureReason = reason ? String(reason) : row.failureReason || '';
}

export function pendingRepoSummariesFromDockSummaries(summaries, pushEvents = []) {
    const byRepo = new Map();
    const rowFor = (project, branch, profile) => byRepo.get(profile.key) || {
        project,
        branch: branch || '',
        repoName: trafficLabel(project, branch),
        shortName: profile.shortName || trafficLabel(project, branch, 18),
        profile,
        pendingCommits: 0,
        failedPushes: 0,
        agentId: null,
        latestFailureAt: 0,
        failureStatus: '',
        failureReason: '',
        worktree: null,
        latestEventTime: 0,
        oldestCommitTime: 0,
        waitingZone: 'harbor',
        storageCommits: 0,
    };
    for (const summary of summaries?.values?.() || []) {
        const count = Number(summary.count) || 0;
        if (count <= 0) continue;
        const profile = summary.profile || trafficProfile(summary.project, summary.branch);
        const existing = rowFor(summary.project, summary.branch, profile);
        existing.pendingCommits += count;
        existing.failedPushes += Number(summary.failedCount) || 0;
        existing.agentId ??= summary.failedAgentId ?? null;
        noteFailure(existing, Number(summary.failedAt) || 0, summary.failureStatus, summary.failureReason);
        existing.worktree ||= summary.worktree || null;
        existing.latestEventTime = Math.max(existing.latestEventTime, Number(summary.latestEventTime) || 0);
        const earliestEventTime = Number(summary.earliestEventTime) || 0;
        if (earliestEventTime > 0) {
            existing.oldestCommitTime = existing.oldestCommitTime > 0
                ? Math.min(existing.oldestCommitTime, earliestEventTime)
                : earliestEventTime;
        }
        if (isCommitLagoonZone(summary.waitingZone)) {
            existing.waitingZone = 'commit-lagoon';
            existing.storageCommits += count;
        }
        byRepo.set(profile.key, existing);
    }
    // U-P5 — a failure stands until the lane's next successful push.
    const landedAt = new Map();
    const pushList = [...(pushEvents || [])];
    for (const push of pushList) {
        if ((push?.status || 'unknown') !== 'success' || !push.project) continue;
        const lane = `${push.project}\x1f${normalizeRepoBranch(push.branch)}`;
        landedAt.set(lane, Math.max(landedAt.get(lane) || 0, Number(push.eventTime) || 0));
    }
    const pushAgent = new Map();
    for (const push of pushList) {
        const status = push?.status || 'unknown';
        if ((status !== 'failed' && status !== 'rejected') || push.batchId || !push.project) continue;
        const branch = push.branch || '';
        const eventTime = Number(push.eventTime) || 0;
        if ((landedAt.get(`${push.project}\x1f${normalizeRepoBranch(branch)}`) || 0) > eventTime) continue;
        const profile = trafficProfile(push.project, branch);
        const existing = rowFor(push.project, branch, profile);
        existing.failedPushes += 1;
        noteFailure(existing, eventTime, status, push.reason);
        existing.latestEventTime = Math.max(existing.latestEventTime, eventTime);
        const latest = pushAgent.get(profile.key);
        if (push.agentId && (!latest || eventTime >= latest.eventTime)) {
            pushAgent.set(profile.key, { agentId: push.agentId, eventTime });
        }
        byRepo.set(profile.key, existing);
    }
    for (const [key, { agentId }] of pushAgent) {
        const row = byRepo.get(key);
        row.agentId ??= agentId;
    }
    return [...byRepo.values()]
        .sort((a, b) => (b.failedPushes - a.failedPushes)
            || (b.pendingCommits - a.pendingCommits)
            || (b.latestEventTime - a.latestEventTime)
            || a.repoName.localeCompare(b.repoName));
}

function rawGitEventProject(event, agent) {
    return String(event?.project
        || event?.projectPath
        || event?.repository
        || event?.repo
        || event?.workspace
        || agent?.projectPath
        || agent?.teamName
        || agent?.project
        || 'unknown');
}

function canonicalRawGitEventKey(event, agent) {
    const type = gitEventKind(event);
    if (!type) return '';
    const project = rawGitEventProject(event, agent);
    // A push keeps its operation id as a pending call gains its result,
    // branch and verified SHAs. A tool call can contain several pushes,
    // so sourceId alone is never an operation id.
    const operation = event.id || event.eventId || event.uuid || event.key;
    if (type === 'push') {
        return operation ? `${type}\x1f${harborCanonicalRepoRoot(event, agent) || project}\x1f${operation}` : '';
    }
    const sha = String(event.sha || event.commit || event.hash || event.commitSha || event.revision || '').trim().toLowerCase();
    const explicitId = operation || event.sourceId || '';
    if (explicitId) {
        const discriminator = sha
            || event.commandHash
            || `${event.timestamp || event.time || event.ts || event.completedAt || ''}\x1f${event.branch || event.targetRef || event.ref || ''}`;
        return `${type}\x1f${project}\x1f${String(explicitId)}\x1f${String(discriminator || '')}`;
    }
    if (type === 'commit' && sha) return `${type}\x1f${project}\x1f${sha}`;
    return '';
}

function rawGitEventTime(event) {
    const value = event?.completedAt || event?.completed_at || event?.timestamp || event?.time || event?.ts || 0;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : 0;
}

function rawGitEventCompletionScore(event) {
    if (typeof event?.success === 'boolean') return 2;
    if (Number.isFinite(Number(event?.exitCode ?? event?.exit_code))) return 2;
    if (event?.status != null || event?.outcome != null || event?.conclusion != null) return 1;
    return 0;
}

// VB-11 — >0 when `a` is the newer scan of one event: a higher `scanSeq`,
// else (an older server) a later `scannedAt`. 0 when neither orders them.
function rawGitEventScanOrder(a, b) {
    const scanSeq = (event) => (event?.scanSeq == null || event.scanSeq === '' ? NaN : Number(event.scanSeq));
    const scannedAt = (event) => Number(event?.scannedAt) || 0;
    const left = scanSeq(a);
    const right = scanSeq(b);
    if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left - right;
    return scannedAt(a) && scannedAt(b) ? scannedAt(a) - scannedAt(b) : 0;
}

function preferCanonicalRawGitEvent(previous, candidate) {
    // A departed agent keeps its frozen copy for 90 s: the newer scan of the
    // same event wins, whichever agent the harbor meets first.
    const scanOrder = rawGitEventScanOrder(candidate.event, previous.event);
    if (scanOrder !== 0) return scanOrder > 0;
    const type = gitEventKind(candidate.event);
    const previousTime = rawGitEventTime(previous.event);
    const candidateTime = rawGitEventTime(candidate.event);
    if (type === 'push') {
        const before = normalizePushStatus(previous.event);
        const after = normalizePushStatus(candidate.event);
        if ((before === 'unknown') !== (after === 'unknown')) return before === 'unknown';
        // Frozen copies can predate the repository worker's containment
        // pass. Never let a branch-only copy trump those verified SHAs.
        if (before === after) {
            const verified = Number(Array.isArray(candidate.event.landedShas)) - Number(Array.isArray(previous.event.landedShas));
            if (verified) return verified > 0;
            // A verified rewind can shrink the landed set to zero. An
            // unstamped, frozen copy must not restore the old publication.
            const stamped = Number(candidate.event.scannedAt > 0) - Number(previous.event.scannedAt > 0);
            if (stamped) return stamped > 0;
            const coverage = (candidate.event.landedShas?.length || 0) - (previous.event.landedShas?.length || 0);
            if (coverage) return coverage > 0;
            const refs = (candidate.event.refs?.length || 0) - (previous.event.refs?.length || 0);
            if (refs) return refs > 0;
        } else if (previousTime === candidateTime) return before === 'success';
    }
    if (type === 'commit') {
        const completion = rawGitEventCompletionScore(candidate.event) - rawGitEventCompletionScore(previous.event);
        if (completion !== 0) return completion > 0;
        const candidateSha = Boolean(String(candidate.event.sha || candidate.event.commit || candidate.event.hash || candidate.event.commitSha || candidate.event.revision || '').trim());
        const previousSha = Boolean(String(previous.event.sha || previous.event.commit || previous.event.hash || previous.event.commitSha || previous.event.revision || '').trim());
        if (candidateSha !== previousSha) return candidateSha;
        if (!previousTime) return candidateTime > 0;
        return candidateTime > 0 && candidateTime < previousTime;
    }
    const completion = rawGitEventCompletionScore(candidate.event) - rawGitEventCompletionScore(previous.event);
    if (completion !== 0) return completion > 0;
    if (candidateTime !== previousTime) return candidateTime > previousTime;
    return false;
}

// Whether two checks entries carry the same verdict (no card refresh).
// Phase 3.3 — a checks verdict's slot: (repo, source, PR).
function checksSlotKey(item = {}) {
    return `${item.project || ''}\x1f${item.source || 'pr'}\x1f${item.pr ?? ''}`;
}

function sameChecksEntry(a, b) {
    return Boolean(a && b) && a.id === b.id && a.outcome === b.outcome && a.at === b.at && a.source === b.source;
}

// W7.9 — `gh pr create|merge` events (the adapter's forge `pr` type) in the
// harbor's normalized shape. The shared git normalizer has no PR kind.
// Phase 3.3 — it keeps the canonical `repoRoot` (a PR opened from a linked
// worktree moors under its repo, where `gh pr checks` finds it).
export function normalizeHarborPullRequestEvent(event, agent = {}, index = 0) {
    if (String(event?.type || '').toLowerCase() !== 'pr' || event.dryRun === true) return null;
    const action = String(event.action || '').toLowerCase();
    if (action !== 'create' && action !== 'merge') return null;
    const project = String(event.project || event.repository || event.repo || agent.projectPath || agent.project || 'unknown');
    const timestamp = parseEventTime(
        event.timestamp || event.time || event.ts || event.completedAt,
        parseEventTime(agent.lastSessionActivity, 0),
    );
    // Astra 7 — the PR's number survives normalization, so a numeric merge
    // (`{ type: 'pr', action: 'merge', number: 7 }`) matches its cutter.
    const rawNumber = event.number ?? event.prNumber ?? event.pr;
    const number = rawNumber != null && rawNumber !== '' && Number.isFinite(Number(rawNumber)) ? Number(rawNumber) : null;
    return {
        id: String(event.id || `pr:${project}:${action}:${timestamp}:${index}`),
        type: 'pr',
        action,
        number,
        project,
        repoRoot: harborCanonicalRepoRoot(event, agent),
        timestamp,
        ts: timestamp,
        url: String(event.url || ''),
        title: String(event.title || ''),
        status: gitEventStatusLabel(event),
        // VB-3 — the command's own result: no outcome yet is no PR yet.
        success: typeof event.success === 'boolean' ? event.success : null,
        exitCode: Number.isFinite(Number(event.exitCode ?? event.exit_code)) ? Number(event.exitCode ?? event.exit_code) : null,
        completedAt: parseEventTime(event.completedAt || event.completed_at, 0),
        label: action === 'merge' ? 'PR merged' : 'PR opened',
        command: event.command ? String(event.command) : '',
        sha: '',
        branch: String(event.branch || ''),
        targetRef: '',
        inferred: true,
        observed: false,
        provider: event.provider || agent.provider || '',
        sessionId: event.sessionId || agent.sessionId || null,
    };
}

// One commit reported by two sessions (a detached-worktree scan and the
// named-branch scan) collapses to its newest scan, else the earliest report,
// which still adopts the other's branch unless that copy is an older scan: a
// shared commit never stays branch-less, and a reset branch stays gone.
function withAdoptedBranch(kept, dropped) {
    if (gitEventKind(kept) !== 'commit' || kept.branch || !dropped?.branch) return kept;
    return { ...kept, branch: dropped.branch, targetRef: kept.targetRef || dropped.targetRef || dropped.branch, detached: false };
}

function collectHarborGitEvents(agents, options = {}, stats = null) {
    const candidates = [];
    const canonicalCandidates = new Map();
    const normalizedByKey = new Map();
    const seenSourceArrays = new Set();
    let rawCount = 0;
    for (const agent of agents || []) {
        const source = agent?.gitEvents;
        if (!Array.isArray(source)) continue;
        if (seenSourceArrays.has(source)) continue;
        seenSourceArrays.add(source);
        source.forEach((event, index) => {
            rawCount++;
            if (event?.dryRun === true || event?.unresolved === true) return;
            const canonicalKey = canonicalRawGitEventKey(event, agent);
            const candidate = { event, agent, index, order: candidates.length };
            if (!canonicalKey) {
                candidates.push(candidate);
                return;
            }
            const previous = canonicalCandidates.get(canonicalKey);
            if (!previous) {
                canonicalCandidates.set(canonicalKey, candidate);
                candidates.push(candidate);
                return;
            }
            const [kept, dropped] = preferCanonicalRawGitEvent(previous, candidate)
                ? [candidate, previous]
                : [previous, candidate];
            kept.order = previous.order;
            // An older scan's branch never overrides a newer scan's membership.
            if (rawGitEventScanOrder(dropped.event, kept.event) >= 0) kept.event = withAdoptedBranch(kept.event, dropped.event);
            canonicalCandidates.set(canonicalKey, kept);
            candidates[previous.order] = kept;
        });
    }
    const events = [];
    for (const candidate of candidates) {
        const normalized = normalizeGitEvent(candidate.event, candidate.agent, candidate.index, options)
            || normalizeHarborPullRequestEvent(candidate.event, candidate.agent, candidate.index);
        if (!normalized || (options.type && normalized.type !== options.type)) continue;
        const normalizedKey = `${normalized.type}\x1f${normalized.project}\x1f${normalized.id}`;
        const existing = normalizedByKey.get(normalizedKey);
        if (existing) {
            if (preferCanonicalRawGitEvent(existing.candidate, candidate)) {
                const keptEvent = rawGitEventScanOrder(existing.candidate.event, candidate.event) >= 0
                    ? withAdoptedBranch(candidate.event, existing.candidate.event)
                    : candidate.event;
                const keptNormalized = keptEvent === candidate.event
                    ? normalized
                    : (normalizeGitEvent(keptEvent, candidate.agent, candidate.index, options)
                        || normalizeHarborPullRequestEvent(keptEvent, candidate.agent, candidate.index)
                        || normalized);
                events[existing.index] = keptNormalized;
                existing.candidate = { ...candidate, event: keptEvent };
            } else if (rawGitEventScanOrder(candidate.event, existing.candidate.event) >= 0) {
                const adopted = withAdoptedBranch(existing.candidate.event, candidate.event);
                if (adopted !== existing.candidate.event) {
                    const updated = normalizeGitEvent(adopted, existing.candidate.agent, existing.candidate.index, options)
                        || normalizeHarborPullRequestEvent(adopted, existing.candidate.agent, existing.candidate.index);
                    if (updated) {
                        events[existing.index] = updated;
                        existing.candidate = { ...existing.candidate, event: adopted };
                    }
                }
            }
            continue;
        }
        normalizedByKey.set(normalizedKey, { index: events.length, candidate });
        events.push(normalized);
    }
    events.sort((a, b) => (a.timestamp - b.timestamp) || a.id.localeCompare(b.id));
    if (stats) {
        stats.rawCount = rawCount;
        stats.normalizedCount = events.length;
    }
    return events;
}

function refVersion(ref) {
    return `${ref?.src}\x1e${ref?.dst}\x1e${ref?.status}\x1e${ref?.tag}\x1e${ref?.deleted}\x1e${ref?.sha}`;
}

function rawGitEventEdgeVersion(event) {
    if (!event) return '';
    return [
        event.id || event.eventId || event.uuid || event.key || '',
        event.type || event.kind || event.action || '',
        event.status || event.outcome || event.conclusion || '',
        event.success,
        event.exitCode ?? event.exit_code ?? '',
        event.timestamp || event.time || event.ts || '',
        event.completedAt || event.completed_at || '',
        event.url || '',
        event.number ?? event.prNumber ?? event.pr ?? '',
        event.title || '',
        event.sha || event.commit || event.hash || '',
        event.branch || event.targetRef || event.ref || '',
        event.repoRoot || '',
        Array.isArray(event.landedShas) ? event.landedShas.join(',') : '-',
        event.reason || '',
        event.dryRun, event.inferredFailure, event.upToDate, event.tagsOnly, event.deleted,
        event.hasUpstream, event.attribution,
        event.type === 'push' || event.type === 'pull' || event.type === 'fetch' ? event.stderr : '',
        Array.isArray(event.refs) ? event.refs.map(refVersion).join('\x1d') : '',
        event.author?.name || '',
        Array.isArray(event.coAuthors) ? event.coAuthors.join(',') : '',
        event.worktree?.path || '',
        Array.isArray(event.branches) ? event.branches.join(',') : '',
        Array.isArray(event.oldIds) ? event.oldIds.join(',') : '',
        event.unresolved === true ? 'unresolved' : '',
        event.scanSeq ?? '',
        event.branchesComplete ?? '',
    ].join('\x1f');
}

function harborEventSourceSnapshot(agents) {
    const snapshot = [];
    for (const agent of agents || []) {
        const source = agent?.gitEvents;
        if (!Array.isArray(source)) continue;
        snapshot.push({
            agent,
            source,
            length: source.length,
            first: source[0] || null,
            last: source[source.length - 1] || null,
            firstVersion: rawGitEventEdgeVersion(source[0]),
            lastVersion: rawGitEventEdgeVersion(source[source.length - 1]),
            project: agent?.projectPath || agent?.project || '',
            sessionId: agent?.sessionId || agent?.agentId || agent?.id || '',
            provider: agent?.provider || '',
        });
    }
    return snapshot;
}

function harborEventSourcesEqual(previous, next) {
    if (!Array.isArray(previous) || previous.length !== next.length) return false;
    for (let index = 0; index < next.length; index++) {
        const left = previous[index];
        const right = next[index];
        if (left.agent !== right.agent
            || left.source !== right.source
            || left.length !== right.length
            || left.first !== right.first
            || left.last !== right.last
            || left.firstVersion !== right.firstVersion
            || left.lastVersion !== right.lastVersion
            || left.project !== right.project
            || left.sessionId !== right.sessionId
            || left.provider !== right.provider) return false;
    }
    return true;
}

function harborEventsVersion(events) {
    let first = 2166136261;
    let second = 0x9e3779b9;
    const mix = (value) => {
        const text = String(value ?? '');
        for (let i = 0; i < text.length; i++) {
            const code = text.charCodeAt(i);
            first = Math.imul(first ^ code, 16777619) >>> 0;
            second = (Math.imul(second ^ code, 2246822519) + 3266489917) >>> 0;
        }
        first = Math.imul(first ^ 31, 16777619) >>> 0;
        second = Math.imul(second ^ 131, 2246822519) >>> 0;
    };
    for (const event of events || []) {
        mix(event.id);
        mix(event.type);
        mix(event.project);
        mix(event.branch);
        mix(event.targetRef);
        mix(event.timestamp);
        mix(event.completedAt);
        mix(event.status);
        mix(event.sha);
        mix(event.label);
        mix(event.force);
        mix(event.success);
        mix(event.exitCode);
        mix(event.remote);
        mix(event.ref);
        mix(event.repoRoot);
        mix(event.checkout);
        mix(event.deleted);
        mix(event.tagsOnly);
        mix(event.upToDate);
        // #6 — every field the reducer consumes, array contents included, so
        // a re-report that only enriches an event still reaches it.
        mix(event.tag);
        mix(event.url);
        mix(event.number);
        mix(event.title);
        mix(event.reason);
        mix(event.stderr);
        mix(event.detached);
        mix(event.synthetic);
        mix(event.attribution);
        mix(event.hasUpstream);
        mix(event.author?.name);
        mix(event.author?.email);
        mix(event.worktree ? `${event.worktree.name}\x1e${event.worktree.path}\x1e${event.worktree.isMain}` : '');
        mix(event.coAuthors?.join('\x1e'));
        mix(Array.isArray(event.landedShas) ? event.landedShas.join('\x1e') : '-');
        mix(event.oldShas?.join('\x1e'));
        mix(event.oldIds?.join('\x1e'));
        mix(event.branches?.join('\x1e'));
        mix(event.unresolved);
        mix(event.scanSeq);
        mix(event.scannedAt);
        mix(event.branchesComplete);
        if (Array.isArray(event.refs)) for (const ref of event.refs) mix(refVersion(ref));
        if (Array.isArray(event.replacements)) for (const entry of event.replacements) mix(`${entry?.oldSha}\x1e${entry?.newSha}`);
    }
    return `${events?.length || 0}:${first.toString(36)}:${second.toString(36)}`;
}

// The source snapshot survives idle ticks. The checks ledger observes the
// newly reduced fleet, including when a result moves from a jetty to a cutter.
export class HarborEventIngest {
    constructor(getState) {
        this.getState = getState;
        this.harborCrates = new Map();
        // Spec 04 §3.3 — latest verified `checks` outcome per PR cutter +
        // one-shot Lighthouse keeper lamp flash hook for `pass`.
        this._checksByShipId = new Map();
        this._seenChecksIds = new Set();
        this._checksSnapshotAt = null;
        this._pendingChecksPassFlash = false;
        // Phase 3.3 — orphan checks per repo on its jetty slip, and the
        // checks version a pinned fleet card refreshes on.
        this._jettyChecks = new Map();
        this._checksVersion = 0;
        this._colorOwner = Symbol('harbor');
        this._activeRepoAnchorages = new Map();
        this._lastEventsVersion = '';
        this._eventSourceSnapshot = null;
        this._sourceNormalizations = 0;
        this._sourceCacheHits = 0;
        this._lastRawEventCount = 0;
        this._lastNormalizedEventCount = 0;
    }

    reset() {
        setHarborRepos(this._colorOwner, []);
        this._lastEventsVersion = '';
        this.harborCrates.clear();
        this._activeRepoAnchorages.clear();
        this._eventSourceSnapshot = null;
        this._lastRawEventCount = 0;
        this._lastNormalizedEventCount = 0;
        this._checksByShipId.clear();
        this._jettyChecks.clear();
        this._bumpChecksVersion();
        this._seenChecksIds.clear();
        this._checksSnapshotAt = null;
        this._pendingChecksPassFlash = false;
    }

    collect(agents, repositorySources, force) {
        // Standalone scans supply cargo and checks. Only live agents claim
        // a home anchorage or handle a crate on the quay.
        const sources = gitEventSources(agents, repositorySources);
        const sourceSnapshot = harborEventSourceSnapshot(sources);
        const sourceChanged = !harborEventSourcesEqual(this._eventSourceSnapshot, sourceSnapshot);
        let events = [];
        let eventsVersion = this._lastEventsVersion;
        if (sourceChanged || force) {
            const stats = {};
            events = collectHarborGitEvents(sources, {
                maxLabelChars: MAX_LABEL_CHARS,
                ellipsis: '…',
            }, stats);
            eventsVersion = harborEventsVersion(events);
            if (sourceChanged) this._eventSourceSnapshot = sourceSnapshot;
            this._sourceNormalizations++;
            this._lastRawEventCount = stats.rawCount || 0;
            this._lastNormalizedEventCount = stats.normalizedCount || 0;
        } else {
            this._sourceCacheHits++;
        }
        const eventsChanged = sourceChanged && eventsVersion !== this._lastEventsVersion;
        return { sources, events, eventsVersion, sourceChanged, eventsChanged };
    }

    acceptVersion(version) {
        this._lastEventsVersion = version;
    }

    observe(agents, { sources, events, sourceChanged }, now, force) {
        this._observeHarborCrates(agents, sourceChanged || force ? events : [], now);
        if (sourceChanged || force) {
            this._observeChecksEvents(sources, now);
        } else if (this._checksByShipId.size > 0 || this._jettyChecks.size > 0) {
            this._pruneChecksState(now);
        }
    }

    /**
     * Track which repos are currently "home" — those with a live agent. The
     * set is merged with docked-ship repos at draw time so a repo that just
     * shipped a commit keeps its anchorage even after its agent departs.
     */
    _observeRepoAnchorages(agents, now = Date.now()) {
        const active = this._activeRepoAnchorages;
        const seen = new Set();
        for (const agent of agents || []) {
            const project = agent?.repoRoot || agent?.projectPath || agent?.project;
            if (!project || seen.has(project)) continue;
            seen.add(project);
            const profile = repoProfile(project);
            if (!profile?.key) continue;
            active.set(profile.key, { project, lastActive: now });
        }
        for (const [key, entry] of active) {
            if (now - (entry.lastActive || 0) > REPO_ANCHORAGE_ACTIVE_MS) active.delete(key);
        }
    }

    _observeHarborCrates(agents, events, now) {
        for (const event of events || []) {
            if (event?.type !== 'push') continue;
            const key = repoProfile(event.repoRoot || event.project).key;
            this.harborCrates.delete(key);
        }

        for (const agent of agents || []) {
            if (!agent?.projectPath && !agent?.project) continue;
            if (!isHarborCrateTool(agent)) continue;
            if (agent.targetBuildingType !== 'harbor' && agent.lastKnownBuildingType !== 'harbor') continue;
            const project = agent.repoRoot || agent.projectPath || agent.project || agent.teamName || 'unknown';
            const profile = repoProfile(project);
            this.harborCrates.set(profile.key, {
                project,
                profile,
                agentId: agent.id,
                label: /git\s+diff\b/i.test(`${agent.currentToolInput || ''} ${agent.lastToolInput || ''}`) ? 'DIFF' : 'STAT',
                createdAt: now,
                expiresAt: now + HARBOR_CRATE_TTL_MS,
            });
        }

        for (const [key, crate] of this.harborCrates) {
            if ((crate.expiresAt || 0) <= now) this.harborCrates.delete(key);
        }
    }

    _repoDockSummaries(dockLayout = null) {
        const layout = dockLayout || buildDockLayoutFresh(this.getState());
        const projects = new Set();
        for (const ship of this.getState().ships.values()) projects.add(ship.project);
        for (const overflow of this.getState().overflowDockCounts.values()) projects.add(overflow.project);
        setHarborRepos(this._colorOwner, projects);
        const summaries = new Map();
        for (const ship of this.getState().ships.values()) {
            if (ship.status !== 'docked' || ship.isInbound || (ship.gitKind && ship.gitKind !== 'commit')) continue;
            const profile = trafficProfile(ship.project, ship.branch);
            const dockMeta = layout.byShipId.get(ship.id);
            const berth = BERTHS[ship.berthIndex % BERTHS.length] || BERTHS[0];
            const pos = dockMeta
                ? { x: dockMeta.x, y: dockMeta.y }
                : toWorld(berth.tileX, berth.tileY);
            const waitingZone = dockMeta?.waitingZone
                || ship.waitingZone
                || 'harbor';
            const summaryKey = `${profile.key}\x1f${waitingZone}`;
            const summary = summaries.get(summaryKey) || {
                project: ship.project,
                branch: ship.branch || '',
                profile,
                summaryKey,
                quayIndex: Number.isFinite(Number(ship.quayIndex)) ? Number(ship.quayIndex) : assignedQuayIndex(this.getState(), ship.project),
                waitingZone,
                count: 0,
                failedCount: 0,
                x: 0,
                y: 0,
                latestEventTime: 0,
                earliestEventTime: 0,
            };
            summary.count += 1;
            if (!summary.worktree && ship.worktree?.isMain === false) summary.worktree = ship.worktree;
            if (ship.pushStatus === 'failed' || ship.pushStatus === 'rejected') {
                summary.failedCount += 1;
                summary.failedAgentId ??= ship.agentId || null;
                const push = this.getState().pushEvents.get(ship.pushEventId);
                const failedAt = Number(push?.eventTime || ship.failedAt || ship.rejectedAt || ship.eventTime) || 0;
                if (failedAt >= (Number(summary.failedAt) || 0)) {
                    summary.failedAt = failedAt;
                    summary.failureStatus = ship.pushStatus;
                    summary.failureReason = push?.reason || summary.failureReason || '';
                }
            }
            summary.x += pos.x;
            summary.y += pos.y;
            summary.latestEventTime = Math.max(summary.latestEventTime, ship.eventTime || 0);
            const eventTime = Number(ship.eventTime) || 0;
            if (eventTime > 0) {
                summary.earliestEventTime = summary.earliestEventTime > 0
                    ? Math.min(summary.earliestEventTime, eventTime)
                    : eventTime;
            }
            summary.waitingZone = waitingZone;
            summaries.set(summaryKey, summary);
        }
        for (const overflow of this.getState().overflowDockCounts.values()) {
            const count = Math.max(0, Number(overflow.count || 0));
            if (count <= 0) continue;
            const profile = trafficProfile(overflow.project, overflow.branch);
            const waitingZone = overflow.waitingZone || 'harbor';
            const summaryKey = `${profile.key}\x1f${waitingZone}`;
            const summary = summaries.get(summaryKey) || {
                project: overflow.project,
                branch: overflow.branch || '',
                profile,
                summaryKey,
                quayIndex: Number.isFinite(Number(overflow.quayIndex)) ? Number(overflow.quayIndex) : 0,
                waitingZone,
                count: 0,
                failedCount: 0,
                x: 0,
                y: 0,
                latestEventTime: 0,
                earliestEventTime: 0,
            };
            summary.count += count;
            summary.failedCount += Math.max(0, Number(overflow.failedCount || 0));
            summary.latestEventTime = Math.max(summary.latestEventTime, Number(overflow.latestEventTime || 0));
            const overflowEarliestEventTime = Number(overflow.earliestEventTime) || 0;
            if (overflowEarliestEventTime > 0) {
                summary.earliestEventTime = summary.earliestEventTime > 0
                    ? Math.min(summary.earliestEventTime, overflowEarliestEventTime)
                    : overflowEarliestEventTime;
            }
            summary.overflowCount = Math.max(0, Number(summary.overflowCount || 0)) + count;
            summaries.set(summaryKey, summary);
        }
        return summaries;
    }

    // A failure with nothing docked is marked on the Harbor's own jetty, where
    // a repo's ships tie up — never out on open water. Each quay group has its
    // own post along the jetty so up to four failing repos do not stack.
    _repoSlipTile(project) {
        const key = String(project || 'unknown');
        const assigned = this.getState().repoQuays?.get?.(key);
        const index = Number.isFinite(assigned) ? assigned : stableHash(key) % QUAY_GROUPS.length;
        return HARBOR_JETTY_SLIPS[index % HARBOR_JETTY_SLIPS.length];
    }

    // Spec 04 §3.3 — Read-only / single-consume hook for the Lighthouse
    // keeper's lamp 1-frame cream flash on verified checks pass.
    consumeChecksPassFlash() {
        if (!this._pendingChecksPassFlash) return false;
        this._pendingChecksPassFlash = false;
        return true;
    }

    _shipPrNumber(ship) {
        if (!ship) return null;
        const identityNumber = pullRequestIdentity(ship).number;
        if (identityNumber != null) return identityNumber;
        if (Number.isInteger(ship.pr) && ship.pr > 0) return ship.pr;
        // Only accept canonical `PR #N` labels; never scrape free-text `#N` tokens.
        const labelMatch = String(ship.label || '').match(/^PR #(\d+)$/);
        return labelMatch ? Number(labelMatch[1]) : null;
    }

    _isPrShipMergedOrGone(ship) {
        if (!ship?.prShip) return true;
        if (ship.arrivingKind === 'pr-merge' || Number(ship.prMergedAt) > 0) return true;
        return ship.status === 'departing' || ship.status === 'exiting';
    }

    // Phase 3.3 — whether checks `entry` may stand on PR cutter `ship`:
    // both name a PR and it is the same one, or a `gh pr checks` result
    // (source `pr`) with no PR number, read at or after the cutter opened.
    // A `gh run watch` result (source `run`) with no PR never lands on a
    // cutter: it stays on the repo's jetty.
    _checksEntryMatchesCutter(entry, ship) {
        if (!entry || !ship) return false;
        const shipPr = this._shipPrNumber(ship);
        if (entry.pr != null) return shipPr != null && entry.pr === shipPr;
        if (entry.source !== 'pr') return false;
        return Number(entry.at || 0) >= Number(ship.prCreatedAt || ship.createdAt || 0);
    }

    _matchPrCutterForChecks(project, entry) {
        if (!project || !entry) return null;
        let best = null;
        let bestTime = -Infinity;
        for (const ship of this.getState().ships.values()) {
            if (!ship?.prShip || this._isPrShipMergedOrGone(ship)) continue;
            if (String(ship.project || '') !== String(project)) continue;
            if (!this._checksEntryMatchesCutter(entry, ship)) continue;
            const t = Number(ship.prCreatedAt || ship.eventTime || ship.createdAt || 0);
            if (!best || t >= bestTime) {
                best = ship;
                bestTime = t;
            }
        }
        return best;
    }

    /**
     * Current active checks state for a PR cutter (`pass` or `fail`), or null
     * when merged, expired (> 60 min), pending, unknown, or absent.
     */
    checksStateForShip(ship, now = Date.now()) {
        const entry = this._liveCutterChecks(ship, now);
        if (!entry || (entry.outcome !== 'pass' && entry.outcome !== 'fail')) return null;
        return { ...entry };
    }

    // A cutter's newest checks entry of any outcome (pending and unknown
    // included), or null when merged, gone or expired.
    _liveCutterChecks(ship, now = Date.now()) {
        if (!ship || this._isPrShipMergedOrGone(ship)) return null;
        const entry = this._checksByShipId.get(ship.id);
        if (!entry) return null;
        if (entry.at > 0 && now - entry.at > CHECKS_PENNANT_HOLD_MS) {
            this._checksByShipId.delete(ship.id);
            this._bumpChecksVersion();
            return null;
        }
        return entry;
    }

    // Phase 3.3 — the checks a fleet card shows for `ship` (a PR cutter):
    // its own newest entry, else the repo's orphan jetty result for the
    // same PR. Pending and unknown verdicts read too (the card labels them).
    checksForFleetCard(ship, now = Date.now()) {
        const own = this._liveCutterChecks(ship, now);
        if (own) return { ...own };
        if (!ship?.prShip) return null;
        const project = String(ship.project || '');
        let best = null;
        for (const entry of this._jettyChecks.values()) {
            if (entry.project !== project) continue;
            if (entry.at > 0 && now - entry.at > CHECKS_PENNANT_HOLD_MS) continue;
            if (!this._checksEntryMatchesCutter(entry, ship)) continue;
            if (!best || entry.at > best.at) best = entry;
        }
        return best ? { ...best } : null;
    }

    // Phase 3.3 — a monotonic counter bumped whenever a checks verdict is
    // ingested, transferred, cleared or pruned (TTL), so a pinned
    // `pr-cutter` card refreshes on a checks-only change.
    getChecksVersion() {
        return this._checksVersion;
    }

    _bumpChecksVersion() {
        this._checksVersion = (this._checksVersion || 0) + 1;
    }

    // Phase 3.3 — the orphan checks results standing on a repo's jetty slip
    // (no PR cutter moored to carry them): one visible indicator per repo,
    // `{ project, pr, outcome, at, source, tile }`, pass or fail only. The
    // verdicts are kept per (repo, source, PR) (`_jettyChecks`); the slip
    // shows a failure ahead of a pass, the newest within each.
    jettyChecksMarks(now = Date.now()) {
        const shown = new Map();
        for (const entry of this._jettyChecks.values()) {
            if (entry.at > 0 && now - entry.at > CHECKS_PENNANT_HOLD_MS) continue;
            if (entry.outcome !== 'pass' && entry.outcome !== 'fail') continue;
            const kept = shown.get(entry.project);
            if (kept) {
                const rank = Number(entry.outcome === 'fail') - Number(kept.outcome === 'fail');
                if (rank < 0 || (rank === 0 && entry.at <= kept.at)) continue;
            }
            shown.set(entry.project, entry);
        }
        const list = [];
        for (const [project, entry] of shown) list.push({ ...entry, project, tile: this._repoSlipTile(project) });
        return list;
    }

    /**
     * Ingest verified `checks` git events directly (called from `reconcile` and
     * available for focused unit testing). Phase 3.3 — each event keeps its
     * `source` (`pr`: `gh pr checks`; `run`: `gh run watch`), and only the
     * newest result per repo, source and PR is kept. A result whose PR
     * cutter is moored stands on that cutter; one with no cutter moored
     * stands on the repo's jetty slip (pass: the gold checks pennant; fail:
     * the standing failure bracket) until a newer pending or unknown verdict
     * clears it, its hold expires, or a matching cutter moors (transfer).
     */
    observeChecksEvents(events = [], now = Date.now(), liveAfter = 0) {
        const newest = new Map();
        for (const raw of Array.isArray(events) ? events : []) {
            if (!raw || String(raw.type || '').toLowerCase() !== 'checks') continue;
            const outcome = ['pass', 'fail', 'pending', 'unknown'].includes(raw.outcome)
                ? raw.outcome
                : 'unknown';
            const project = String(raw.repoRoot || raw.project || '').trim();
            const rawPr = raw.pr ?? raw.number ?? raw.prNumber;
            const prNumber = rawPr != null && rawPr !== '' ? Number(rawPr) : NaN;
            const pr = Number.isInteger(prNumber) && prNumber > 0 ? prNumber : null;
            const source = String(raw.source || '').toLowerCase() === 'run' ? 'run' : 'pr';
            const at = parseEventTime(raw.completedAt || raw.ts || raw.timestamp, 0);
            const id = String(raw.id || `${project}:${pr ?? ''}:${outcome}:${at}`);
            const item = {
                id,
                project,
                pr,
                outcome,
                at,
                source,
                agentId: raw.agentId || raw.sessionId || null,
                counts: raw.counts && typeof raw.counts === 'object' ? { ...raw.counts } : null,
                summary: raw.summary ? String(raw.summary) : '',
                url: raw.url ? String(raw.url) : '',
            };
            // The one-shot Lighthouse flash: every distinct live pass, once.
            const expired = item.at > 0 && now - item.at > CHECKS_PENNANT_HOLD_MS;
            if (item.outcome === 'pass' && !this._seenChecksIds.has(item.id)) {
                this._seenChecksIds.add(item.id);
                while (this._seenChecksIds.size > MAX_SEEN_CHECKS_IDS) {
                    this._seenChecksIds.delete(this._seenChecksIds.values().next().value);
                }
                if (!expired && item.at > liveAfter && item.at <= now) this._pendingChecksPassFlash = true;
            }
            const key = `${project}\x1f${source}\x1f${pr ?? ''}`;
            const kept = newest.get(key);
            if (!kept || item.at > kept.at || (item.at === kept.at && item.id.localeCompare(kept.id) > 0)) newest.set(key, item);
        }
        const list = [...newest.values()].sort((a, b) => (a.at - b.at) || a.id.localeCompare(b.id));

        for (const item of list) {
            if (!item.project) continue;
            const expired = item.at > 0 && now - item.at > CHECKS_PENNANT_HOLD_MS;
            const cutter = this._matchPrCutterForChecks(item.project, item);
            if (cutter) {
                if (expired) {
                    if (this._checksByShipId.delete(cutter.id)) this._bumpChecksVersion();
                } else {
                    const existing = this._checksByShipId.get(cutter.id);
                    if (!existing || existing.at <= item.at) {
                        if (!sameChecksEntry(existing, item)) this._bumpChecksVersion();
                        this._checksByShipId.set(cutter.id, item);
                    }
                }
                // The cutter carries it now: its jetty mark transfers.
                this._clearJettyChecks(item);
                continue;
            }
            this._setJettyChecks(item, now);
        }

        this._pruneChecksState(now);
    }

    // Phase 3.3 — an orphan verdict on the repo's jetty, one slot per
    // (repo, source, PR): the newest wins its slot; a newer pending /
    // unknown (or expired) result clears only its own slot — PR #12 going
    // pending never wipes PR #11's standing failure.
    _setJettyChecks(item, now = Date.now()) {
        const key = checksSlotKey(item);
        const existing = this._jettyChecks.get(key);
        if (existing && existing.at > item.at) return;
        const expired = item.at > 0 && now - item.at > CHECKS_PENNANT_HOLD_MS;
        if (expired || (item.outcome !== 'pass' && item.outcome !== 'fail')) {
            if (existing) {
                this._jettyChecks.delete(key);
                this._bumpChecksVersion();
            }
            return;
        }
        if (sameChecksEntry(existing, item)) return;
        this._jettyChecks.delete(key);
        this._jettyChecks.set(key, item);
        while (this._jettyChecks.size > MAX_JETTY_CHECKS) {
            this._jettyChecks.delete(this._jettyChecks.keys().next().value);
        }
        this._bumpChecksVersion();
    }

    // The slot `item` stood in transfers with it to the cutter now carrying it.
    _clearJettyChecks(item) {
        const key = checksSlotKey(item);
        const existing = this._jettyChecks.get(key);
        if (!existing || existing.at > item.at) return;
        this._jettyChecks.delete(key);
        this._bumpChecksVersion();
    }

    _pruneChecksState(now = Date.now()) {
        // Clear any checks state whose cutter merged, retired, or aged past 60 min.
        for (const [shipId, entry] of [...this._checksByShipId.entries()]) {
            const ship = this.getState().ships.get(shipId);
            if (!ship || this._isPrShipMergedOrGone(ship) || (entry.at > 0 && now - entry.at > CHECKS_PENNANT_HOLD_MS)) {
                this._checksByShipId.delete(shipId);
                this._bumpChecksVersion();
            }
        }
        // Phase 3.3 — an orphan jetty verdict expires on the same hold, and
        // transfers to a matching PR cutter that has moored since.
        for (const [key, entry] of [...this._jettyChecks.entries()]) {
            if (entry.at > 0 && now - entry.at > CHECKS_PENNANT_HOLD_MS) {
                this._jettyChecks.delete(key);
                this._bumpChecksVersion();
                continue;
            }
            // Only onto a cutter it truly matches (_checksEntryMatchesCutter):
            // a PR-less `run` result never transfers.
            const cutter = this._matchPrCutterForChecks(entry.project, entry);
            if (!cutter) continue;
            const existing = this._checksByShipId.get(cutter.id);
            if (!existing || existing.at <= entry.at) this._checksByShipId.set(cutter.id, entry);
            this._jettyChecks.delete(key);
            this._bumpChecksVersion();
        }
    }

    _observeChecksEvents(agents, now = Date.now()) {
        const checks = [];
        const seenSources = new Set();
        for (const agent of agents || []) {
            const source = agent?.gitEvents;
            if (!Array.isArray(source)) continue;
            if (seenSources.has(source)) continue;
            seenSources.add(source);
            for (const event of source) {
                if (event?.type !== 'checks' && String(event?.type || '').toLowerCase() !== 'checks') continue;
                // Phase 3.3 — the canonical repo (wire contract v1), as
                // commits and PRs normalize it: a linked worktree's
                // checks match the PR cutter moored under its repo.
                const checkout = event.project || event.projectPath || agent.projectPath || agent.project || '';
                checks.push({
                    ...event,
                    repoRoot: harborCanonicalRepoRoot(event, agent),
                    project: checkout || agent.repoRoot || '',
                    agentId: event.agentId || agent.id || event.sessionId || null,
                });
            }
        }
        if (this._checksSnapshotAt === null && agents?.length) this._checksSnapshotAt = now;
        if (checks.length || this._checksByShipId.size > 0 || this._jettyChecks.size > 0) {
            this.observeChecksEvents(checks, now, this._checksSnapshotAt);
        }
    }

}
