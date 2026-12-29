import { eventBus } from '../domain/events/DomainEvent.js';
import { EVENTS } from '../domain/events/eventNames.js';
import { fnv1aHash } from '../domain/utils/ColorMath.js';
import { AgentBiography } from '../domain/value-objects/AgentBiography.js';
import { AgentStatus } from '../domain/value-objects/AgentStatus.js';
import { VERIFIED_OUTCOME_EVENT } from '../domain/services/VerifiedOutcome.js';
import {
    COVERAGE_WRITE_INTERVAL_MS,
    EMPTY_COVERAGE_MASK,
    coverageMetaKey,
    hasCoverageQuarter,
    isDurableBiographyKey,
    normalizeCoverageMask,
    normalizeDaySky,
    normalizeSkyCode,
    quarterIndexForTime,
    setCoverageQuarter,
    skyMetaKey,
} from '../infrastructure/ChronicleStore.js';
import { TabWriteLease } from './TabWriteLease.js';

export {
    hasCoverageQuarter,
    quarterIndexForTime,
};

// The village has always been a live view: look away for forty minutes and
// nothing tells you what happened. Monuments remember commits and biographies
// remember agents, but neither answers "what did I miss?".
//
// ChronicleLog is the town's day book. It records the handful of moments worth
// remembering — who arrived and left, what shipped, what broke, who waited and
// how long — into the ChronicleStore `events` table, where the Chronicle modal
// reads them back as a recap.

export const ChronicleEventKind = Object.freeze({
    ARRIVED: 'arrived',
    DEPARTED: 'departed',
    COMPLETED: 'completed',
    WAITING: 'waiting',
    RESOLVED: 'resolved',
    ERRORED: 'errored',
    RATE_LIMITED: 'rate_limited',
    COMMIT: 'commit',
    PUSH: 'push',
    // D2 — the same shell command failed with a real exit code, then passed.
    MENDED: 'mended',
    // Spec 04 §3.2 & §5.4 — Claude compact_boundary (live-watched only) and verified releases.
    COMPACTED: 'compacted',
    RELEASE: 'release',
});

// One tab writes the day book, whatever the profile. The renewal keeps a quiet
// writer in place, and the lease outlasts a hidden tab's once-a-minute timers.
const WRITE_LEASE_KEY = 'claudeville.chronicle.eventLease';
const WRITE_LEASE_TTL_MS = 90_000;
const WRITE_LEASE_RENEW_MS = 30_000;

// D2 — one Chronicle line per mend; mends repeat for the same result id only
// if the stream replays it, which this set absorbs.
const MEND_SEEN_LIMIT = 256;

// Statuses whose entry is worth a line in the day book, and the kind to log.
const STATUS_EVENTS = {
    [AgentStatus.WAITING_ON_USER]: ChronicleEventKind.WAITING,
    [AgentStatus.ERRORED]: ChronicleEventKind.ERRORED,
    [AgentStatus.RATE_LIMITED]: ChronicleEventKind.RATE_LIMITED,
    [AgentStatus.COMPLETED]: ChronicleEventKind.COMPLETED,
};
// Rows about an agent that needs the operator reach the disk at once and take
// whatever is buffered with them.
const URGENT_EVENTS = new Set([ChronicleEventKind.WAITING, ChronicleEventKind.ERRORED, ChronicleEventKind.RATE_LIMITED]);
const PRESENCE_EVENTS = new Set([ChronicleEventKind.ARRIVED, ChronicleEventKind.RESOLVED, ...Object.values(STATUS_EVENTS)]);

const DIGEST_DETAIL_LIMIT = 8;
const DIGEST_STATE_LIMIT = 2048;
const PENDING_ARRIVAL_LIMIT = 512;
let activeChronicleLog = null;

/** The running day book, used by services that are constructed before it. */
export function getActiveChronicleLog() {
    return activeChronicleLog;
}

export function chronicleDateKey(ts = Date.now()) {
    const date = new Date(ts);
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}-${month}-${day}`;
}

export function chronicleDateFromKey(value) {
    const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return new Date(value);
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

export function chronicleDateWindow(now = Date.now(), retentionDays = 14) {
    const maxDate = new Date(now);
    maxDate.setHours(0, 0, 0, 0);
    const minDate = new Date(maxDate);
    minDate.setDate(minDate.getDate() - Math.max(0, retentionDays - 1));
    return {
        min: chronicleDateKey(minDate),
        max: chronicleDateKey(maxDate),
    };
}

function boundedText(value, maxLength = 200) {
    if (value == null) return null;
    return String(value).slice(0, maxLength);
}

function isDepartedAgent(agent) {
    return agent?.isDeparted === true
        || (agent?.departedAt !== null
            && agent?.departedAt !== undefined
            && Number.isFinite(Number(agent.departedAt)));
}

function projectName(path) {
    if (!path) return null;
    const parts = String(path).split('/').filter(Boolean);
    return parts[parts.length - 1] || null;
}

// Git events arrive in two shapes: a parsed subject line, and the raw shell
// text the agent actually ran. The Chronicle is prose, so it wants the former,
// and will dig a subject out of the latter rather than print a heredoc.
const SHELL_LOOKING = /^\s*git\b|<<\s*'?EOF|\$\(/;

// Match the repository scanner's two-minute correlation window. A subject
// can connect a tool occurrence to a scan only once, in either order.
const COMMIT_MATCH_MS = 120_000;
const COMMIT_HISTORY_LIMIT = 2000;

function subjectKey(subject) {
    if (!subject) return null;
    const normalized = String(subject).toLowerCase().replace(/\s+/g, ' ').trim();
    // Keep the stored key bounded even for a squashed body. Hash the entire
    // normalized text before shortening the label for display.
    return normalized.length > SUBJECT_MAX
        ? `long:${normalized.length}:${fnv1aHash(normalized)}`
        : normalized;
}

function commitSha(value) {
    return String(value || '').trim().toLowerCase().slice(0, 200);
}

function shasMatch(left, right) {
    return left === right || (/^[0-9a-f]{7,}$/.test(left) && /^[0-9a-f]{7,}$/.test(right)
        && (left.startsWith(right) || right.startsWith(left)));
}

// A commit subject is one line. Some commits arrive as a whole squashed body
// on a single line, which would dump paragraphs into the timeline.
const SUBJECT_MAX = 100;

function trimSubject(text) {
    const clean = String(text).trim();
    if (clean.length <= SUBJECT_MAX) return clean;
    const cut = clean.slice(0, SUBJECT_MAX);
    const lastSpace = cut.lastIndexOf(' ');
    return `${(lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

function fullCommitSubject(event) {
    const label = String(event?.label || '').trim();
    if (label && !SHELL_LOOKING.test(label)) return label;

    const source = label || String(event?.command || '');
    // `git commit -m "subject"` / `-m 'subject'`
    const flag = source.match(/-m\s+["']([^"'\n]{3,})["']/);
    if (flag && !SHELL_LOOKING.test(flag[1])) return flag[1];
    // Heredoc bodies put the subject on the line after the opener.
    const heredoc = source.match(/<<\s*'?EOF'?\s*\n?\s*([^\n]{3,})/);
    if (heredoc && !SHELL_LOOKING.test(heredoc[1])) return heredoc[1];
    return null;
}

export function commitSubject(event) {
    const subject = fullCommitSubject(event);
    return subject ? trimSubject(subject) : null;
}

export class ChronicleLog {
    constructor({ store = null, skyProvider = null } = {}) {
        this.store = store;
        this.retentionDays = Number(store?.eventRetentionDays) || 14;
        this.running = false;
        this._statusById = new Map();
        this._liveAgents = new Map();
        this._waitingSince = new Map();
        this._seenGitEvents = new Set();
        this._commits = new Map();
        this._seenCompactions = new Set();
        this._seenReleases = new Map();
        this._presentIds = new Set();   // arrived without a subsequent departure
        this._writeTail = Promise.resolve();
        this._pendingRecords = new Map();    // row id → event not yet stored
        this._pendingIdentities = new Map(); // stored row id → commit identity
        this._writeTimer = null;
        this._drainQueued = false;
        this._onPageExit = () => { void this._drainWrites(); };
        this._seq = 0;
        this._replayed = false;
        this._replayPromise = null;
        this._pendingArrivals = new Map();
        this._pendingRemovals = new Map();
        this._pendingHistory = new Map();
        this._stopPromise = null;
        this._mendSeen = new Set();
        this._skyProvider = typeof skyProvider === 'function' ? skyProvider : null;
        this._metaTimer = null;
        this._metaSample = null;
        this._lastSkyHourKey = null;
        this._writeLease = new TabWriteLease({
            key: WRITE_LEASE_KEY + (store?.storageNamespace || ''),
            ttlMs: WRITE_LEASE_TTL_MS,
            getStorage: () => globalThis.localStorage,
            failOpen: true,
        });
        this._leaseTimer = null;
    }

    start() {
        if (this.running) return this;
        this._stopPromise = null;
        this.running = true;
        activeChronicleLog = this;
        eventBus.emit(EVENTS.CHRONICLE_LOG_READY, this);
        // Reloading the tab is not an arrival, including across midnight.
        this._replayToday();

        this._onAdded = (agent) => {
            if (!isDepartedAgent(agent)) {
                this._liveAgents.set(agent.id, agent);
                this._statusById.set(agent.id, agent.status);
                if (agent.status === AgentStatus.WAITING_ON_USER && agent.awaitingSince) {
                    this._waitingSince.set(agent.id, agent.awaitingSince);
                }
            }
            const arrived = this._noteArrival(agent);
            // A genuinely new resident may already be waiting, errored,
            // rate-limited, or complete when it enters the town. Preserve that
            // observed transition for the day book, while replayed residents
            // keep the reload de-duplication behavior above.
            if (arrived && STATUS_EVENTS[agent.status]) {
                this._statusById.delete(agent.id);
                this._noteStatus(agent);
            }
            this._noteHistory(agent);
        };
        this._onUpdated = (agent) => {
            if (!isDepartedAgent(agent)) this._liveAgents.set(agent.id, agent);
            // A completed resident skipped at startup may resume in place.
            if (!this._presentIds.has(agent.id) && (agent.status !== AgentStatus.COMPLETED
                || agent.sessionEndedAt > 0 || agent.lastSessionActivity > 0)) {
                this._noteArrival(agent);
            }
            this._noteStatus(agent);
            this._noteHistory(agent);
        };
        this._onRepositoryGit = source => this._noteHistory(source);
        this._onRemoved = (agent) => {
            if (!this._replayed && this._pendingArrivals.has(agent.id)) {
                this._pendingRemovals.set(agent.id, agent);
                return;
            }
            this._liveAgents.delete(agent.id);
            this._statusById.delete(agent.id);
            this._waitingSince.delete(agent.id);
            this._pendingArrivals.delete(agent.id);
            if (this._presentIds.delete(agent.id)) {
                if (agent.sessionEndedAt) {
                    this.record(ChronicleEventKind.COMPLETED, agent, {
                        ts: agent.sessionEndedAt,
                        sessionEndedAt: agent.sessionEndedAt,
                    });
                } else {
                    this.record(ChronicleEventKind.DEPARTED, agent);
                }
            }
        };

        this._onMended = (mend) => this._noteMend(mend);
        this._onVerifiedOutcome = outcome => {
            if (outcome?.kind !== 'release') return;
            if (this._replayed) this._noteVerifiedOutcome(outcome);
            else this._replayPromise.then(() => this._noteVerifiedOutcome(outcome));
        };

        eventBus.on(EVENTS.AGENT_ADDED, this._onAdded);
        eventBus.on(EVENTS.AGENT_UPDATED, this._onUpdated);
        eventBus.on(EVENTS.AGENT_REMOVED, this._onRemoved);
        eventBus.on(EVENTS.REPOSITORY_GIT_UPDATED, this._onRepositoryGit);
        eventBus.on(EVENTS.OUTCOME_MENDED, this._onMended);
        eventBus.on(VERIFIED_OUTCOME_EVENT, this._onVerifiedOutcome);
        this._writeLease.acquire();
        this._leaseTimer = setInterval(() => this._writeLease.acquire(), WRITE_LEASE_RENEW_MS);
        this._leaseTimer.unref?.();
        globalThis.addEventListener?.('pagehide', this._onPageExit);
        globalThis.addEventListener?.('beforeunload', this._onPageExit);
        return this;
    }

    stop() {
        if (this._stopPromise) return this._stopPromise;
        const stoppedSampling = this.stopMetaSampling();
        if (this.running) {
            this.running = false;
            eventBus.off(EVENTS.AGENT_ADDED, this._onAdded);
            eventBus.off(EVENTS.AGENT_UPDATED, this._onUpdated);
            eventBus.off(EVENTS.AGENT_REMOVED, this._onRemoved);
            eventBus.off(EVENTS.REPOSITORY_GIT_UPDATED, this._onRepositoryGit);
            eventBus.off(EVENTS.OUTCOME_MENDED, this._onMended);
            eventBus.off(VERIFIED_OUTCOME_EVENT, this._onVerifiedOutcome);
            // At once, not after the flush: a closing page may never get that far.
            clearInterval(this._leaseTimer);
            globalThis.removeEventListener?.('pagehide', this._onPageExit);
            globalThis.removeEventListener?.('beforeunload', this._onPageExit);
            this._liveAgents.clear();
            this._writeLease.release();
            if (activeChronicleLog === this) {
                activeChronicleLog = null;
                eventBus.emit(EVENTS.CHRONICLE_LOG_STOPPED, this);
            }
        }
        this._stopPromise = Promise.all([this.flush(), stoppedSampling]).then(() => undefined);
        return this._stopPromise;
    }

    // Arrivals cannot be judged until the replay says who was already here, and
    // the first sessions can land before that read returns — so they queue.
    _noteArrival(agent) {
        if (!this._isTownsfolk(agent) || isDepartedAgent(agent)) return false;
        if (!this._replayed) {
            this._pendingArrivals.set(agent.id, agent);
            while (this._pendingArrivals.size > PENDING_ARRIVAL_LIMIT) {
                const oldestId = this._pendingArrivals.keys().next().value;
                this._pendingArrivals.delete(oldestId);
                this._pendingRemovals.delete(oldestId);
            }
            return null;
        }
        if (this._presentIds.has(agent.id)) return false;
        // A completed session may outlive even the retained arrival row.
        const lastActivity = Math.max(Number(agent.sessionEndedAt) || 0, Number(agent.lastSessionActivity) || 0);
        if (agent.status === AgentStatus.COMPLETED && lastActivity > 0
            && lastActivity < dayBounds(Date.now()).lower) return false;
        this._presentIds.add(agent.id);
        this.record(ChronicleEventKind.ARRIVED, agent);
        return true;
    }

    _flushPendingArrivals() {
        const queued = [...this._pendingArrivals.values()];
        this._pendingArrivals.clear();
        for (const agent of queued) {
            const arrived = this._noteArrival(agent);
            if (arrived && STATUS_EVENTS[agent.status]) {
                this._statusById.delete(agent.id);
                this._noteStatus(agent);
            }
        }
        for (const source of this._pendingHistory.values()) this._noteHistory(source);
        this._pendingHistory.clear();
        const removals = [...this._pendingRemovals.values()];
        this._pendingRemovals.clear();
        for (const agent of removals) this._onRemoved(agent);
    }

    // Repository watchers are a scan artifact, not somebody visiting the town.
    // They come and go with the git scan and would drown the day book.
    _isTownsfolk(agent) {
        return agent?.provider !== 'git' && agent?.agentType !== 'repository';
    }

    // Rebuild "who is already here" and "which commits are already recorded"
    // across the local midnight boundary, including the commit watching window.
    _replayToday() {
        if (this._replayPromise) return this._replayPromise;
        this._replayPromise = this._runReplay().finally(() => {
            this._replayed = true;
            this._flushPendingArrivals();
        });
        return this._replayPromise;
    }

    async _runReplay() {
        if (!this.store) return;
        try {
            const today = new Date();
            const yesterday = new Date(today);
            yesterday.setDate(today.getDate() - 1);
            const replay = (_unused, event) => {
                if ((event.kind === ChronicleEventKind.DEPARTED
                    || (event.kind === ChronicleEventKind.COMPLETED && event.sessionEndedAt)) && event.agentId) {
                    this._presentIds.delete(event.agentId);
                } else if (event.agentId && PRESENCE_EVENTS.has(event.kind)) {
                    // A multi-day resident's original arrival may predate yesterday.
                    this._presentIds.add(event.agentId);
                } else if (event.kind === ChronicleEventKind.COMMIT) {
                    const parts = /^commit:([^:]+):(.+)$/.exec(event.gitKey);
                    const repo = event.gitRepo ?? parts?.[1];
                    // Explicit null distinguishes older command hashes from SHAs.
                    const keySha = event.sha === undefined && /^[a-f0-9]{7,}$/i.test(parts?.[2]) ? parts[2] : '';
                    const sha = commitSha(event.sha || keySha);
                    const key = event.gitKey || `legacy:${event.project}:${sha || event.id}`;
                    const commit = {
                        id: event.id, repo, project: event.project, sha, ts: event.ts,
                        subject: event.gitSubject ?? subjectKey(event.label),
                        toolKey: event.gitToolKey || (!sha ? key : null),
                    };
                    this._rememberCommit(key, commit);
                    if (event.gitToolKey) this._rememberCommit(event.gitToolKey, commit);
                } else if (event.kind === ChronicleEventKind.PUSH) {
                    if (event.gitKey) this._seenGitEvents.add(event.gitKey);
                } else if (event.kind === ChronicleEventKind.COMPACTED) {
                    if (event.compactionKey) this._seenCompactions.add(event.compactionKey);
                    else if (event.agentId && event.ts) this._seenCompactions.add(`${event.agentId}:${event.ts}`);
                } else if (event.kind === ChronicleEventKind.RELEASE) {
                    this._rememberRelease(event.releaseProject ?? event.project, event.agentId, event.ts);
                }
                return null;
            };
            await this._foldDay(null, replay, yesterday);
            await this._foldDay(null, replay, today);
        } catch { /* an unreadable book just starts empty */ }
    }

    // Only transitions are logged; a status that merely persists across polls
    // would otherwise write a line every two seconds.
    _noteStatus(agent) {
        const status = agent.status;

        // AgentManager projects a missing session onto COMPLETED while it is
        // held in the short departed grace period. That is a presence marker,
        // not an execution transition: do not record a completion or resolve
        // a wait until the real session reports a status change.
        if (isDepartedAgent(agent)) return;

        const previous = this._statusById.get(agent.id);
        if (previous === status) return;
        this._statusById.set(agent.id, status);

        if (previous === AgentStatus.WAITING_ON_USER) {
            const since = this._waitingSince.get(agent.id);
            this._waitingSince.delete(agent.id);
            if (since) {
                this.record(ChronicleEventKind.RESOLVED, agent, {
                    resolvedFrom: ChronicleEventKind.WAITING,
                    waitedMs: Math.max(0, Date.now() - since),
                });
            }
        }

        if (
            (previous === AgentStatus.ERRORED || previous === AgentStatus.RATE_LIMITED)
            && status
            && status !== AgentStatus.ERRORED
            && status !== AgentStatus.RATE_LIMITED
        ) {
            this.record(ChronicleEventKind.RESOLVED, agent, { resolvedFrom: STATUS_EVENTS[previous] });
        }

        const kind = STATUS_EVENTS[status];
        if (!kind) return;
        if (status === AgentStatus.WAITING_ON_USER) {
            this._waitingSince.set(agent.id, agent.awaitingSince || Date.now());
        }
        this.record(kind, agent, { reason: agent.waitReason || null, tool: agent.pendingTool || null });
    }

    _noteHistory(agent) {
        if (!agent.gitEvents?.length && !agent.compactions?.length) return;
        // Polls repeat retained history while the book opens. Keep only the
        // latest snapshot per source until its durable keys are known.
        if (!this._replayed) {
            this._pendingHistory.set(agent.id || agent.sessionId || agent.projectPath, agent);
            if (this._pendingHistory.size > PENDING_ARRIVAL_LIMIT) {
                this._pendingHistory.delete(this._pendingHistory.keys().next().value);
            }
            return;
        }
        this._noteGitEvents(agent);
        this._noteCompactions(agent);
    }

    _noteGitEvents(agent) {
        // One commit reaches us twice: once parsed from the tool command and
        // once from the repository scan. Collapse on the commit identity and
        // keep the copy that carries a real subject line rather than the raw
        // `git commit -m "$(cat <<'EOF' ...` shell text.
        if (!agent.gitEvents?.length) return;
        const best = new Map();
        for (const event of agent.gitEvents || []) {
            if (!event?.id) continue;
            const type = String(event.type || '').toLowerCase();
            if (type !== 'commit' && type !== 'push') continue;
            // #10 / R7 — a push is one occurrence: its own event id (which
            // carries the chain segment), never a shared commandHash or
            // sourceId (two pushes in one tool call, successive synthetic
            // transition pushes).
            const key = type === 'push'
                ? pushOccurrenceKey(event)
                : `commit:${commitRepo(agent, event)}:${commitSha(event.sha) || 'event:' + boundedText(event.id)}`;
            const existing = best.get(key);
            if (!existing || this._gitEventScore(event) > this._gitEventScore(existing)) {
                best.set(key, event);
            }
        }

        for (const [key, event] of best) {
            const kind = String(event.type).toLowerCase() === 'push'
                ? ChronicleEventKind.PUSH
                : ChronicleEventKind.COMMIT;
            if (kind === ChronicleEventKind.PUSH) {
                this._notePush(agent, key, event);
                continue;
            }
            if (this._commits.has(key)) continue;
            const subject = fullCommitSubject(event);
            const sha = commitSha(event.sha);
            if (!subject && !sha) continue;
            const ts = Number(event.completedAt || event.ts || event.timestamp || 0);
            if (!ts || Date.now() - ts > 60 * 60 * 1000) continue;
            const repo = commitRepo(agent, event);
            const project = projectName(event.repoRoot || agent.repoRoot || event.project || agent.projectPath);
            const gitSubject = subjectKey(subject);
            const commit = { repo, project, sha, ts, subject: gitSubject, toolKey: sha ? null : key };
            const match = this._matchCommit(commit);
            this._rememberCommit(key, match || commit);
            if (match) continue;
            commit.id = this.record(kind, agent, {
                label: subject ? trimSubject(subject) : null, ts, sha: sha || null, gitKey: key, gitRepo: repo, gitSubject,
            });
        }
        // Keep the dedupe set from growing without bound across a long day.
        if (this._seenGitEvents.size > 2000) {
            this._seenGitEvents = new Set([...this._seenGitEvents].slice(-1000));
        }
    }

    _rememberCommit(key, commit) {
        this._commits.set(key, commit);
        if (this._commits.size > COMMIT_HISTORY_LIMIT) this._commits.delete(this._commits.keys().next().value);
    }

    _matchCommit(commit) {
        let closest = null;
        let distance = Infinity;
        for (const other of this._commits.values()) {
            // Legacy rows predate the repository hash and only have a project name.
            if (other.repo != null ? other.repo !== commit.repo : other.project && other.project !== commit.project) continue;
            if (other.sha && commit.sha) {
                if (!shasMatch(other.sha, commit.sha)) continue;
                // Retain the longest form so a second full SHA sharing the
                // abbreviation cannot be folded into this commit.
                other.repo = commit.repo;
                if (commit.sha.length > other.sha.length) {
                    other.sha = commit.sha;
                    this._persistCommitMatch(other);
                }
                return other;
            }
            if ((other.toolKey && commit.toolKey) || !commit.subject || other.subject !== commit.subject) continue;
            const delta = Math.abs(other.ts - commit.ts);
            if (delta <= COMMIT_MATCH_MS && delta < distance) {
                closest = other;
                distance = delta;
            }
        }
        if (closest) {
            closest.repo = commit.repo;
            closest.sha ||= commit.sha;
            closest.toolKey ||= commit.toolKey;
            this._persistCommitMatch(closest);
        }
        return closest;
    }

    _persistCommitMatch({ id, repo, sha, toolKey }) {
        // Keep a claimed scan paired on reload even when the next poll contains
        // only one side of the pair. Enrichment never emits another commit.
        if (!id || !this.store?.updateCommitIdentity || !this._writeLease.acquire().acquired) return;
        const identity = { gitRepo: repo, sha, gitToolKey: toolKey };
        const buffered = this._pendingRecords.get(id);
        if (buffered) this._pendingRecords.set(id, { ...buffered, ...identity });
        else this._pendingIdentities.set(id, identity);
        this._scheduleWrite();
    }

    // Everything recorded within the store's batch window shares one
    // transaction. A store without a window is written after the current
    // synchronous burst.
    _scheduleWrite(urgent = false) {
        const delay = urgent ? 0 : Number(this.store.writeBatchMs) || 0;
        if (!delay) {
            void this._drainWrites();
        } else if (this._writeTimer === null) {
            this._writeTimer = setTimeout(() => this._drainWrites(), delay);
            this._writeTimer.unref?.();
        }
    }

    // The buffer is taken when the previous write ends, so whatever arrives
    // during a slow write joins the next batch instead of queueing its own.
    _drainWrites() {
        clearTimeout(this._writeTimer);
        this._writeTimer = null;
        if (this._drainQueued || !(this._pendingRecords.size || this._pendingIdentities.size)) return this._writeTail;
        this._drainQueued = true;
        this._writeTail = this._writeTail.then(() => {
            this._drainQueued = false;
            const records = [...this._pendingRecords.values()];
            const identities = [...this._pendingIdentities];
            this._pendingRecords.clear();
            this._pendingIdentities.clear();
            return this._writeEvents(records, identities);
        }).catch(error => console.warn('[ChronicleLog] Write retries exhausted', error));
        return this._writeTail;
    }

    async _writeEvents(records, identities) {
        if (typeof this.store.writeEvents === 'function') {
            for (let attempt = 0; attempt < 2; attempt++) {
                try {
                    await this.store.writeEvents(records, identities);
                    return;
                } catch (error) {
                    // Do not turn an unavailable database into thousands of failed writes.
                    if (attempt && this.store.isDegraded && error?.name !== 'DataCloneError'
                        && error?.name !== 'DataError') throw error;
                }
            }
        }
        // Isolate malformed rows, but stop if the entire store is failing.
        let failures = 0;
        let lastError;
        const write = async operation => {
            for (let attempt = 0; attempt < 2; attempt++) {
                try {
                    await operation();
                    return;
                } catch (error) {
                    if (!attempt) continue;
                    lastError = error;
                    if (++failures >= 8) throw error;
                }
            }
        };
        for (const record of records) await write(() => this.store.put('events', record));
        for (const [id, identity] of identities) await write(() => this.store.updateCommitIdentity(id, identity));
        if (failures) throw lastError;
    }

    // D2 — `outcome:mended` (World mode's event stream): `label` is the
    // command that passed, `failedExit` the exit code it had failed with.
    _noteMend(mend) {
        const key = String(mend?.resultId || '');
        if (!key || !mend?.agent || this._mendSeen.has(key)) return;
        this._mendSeen.add(key);
        // Only a tab in World mode sees a mend, and another tab may hold the
        // lease: the id of the result makes every tab write the same row.
        while (this._mendSeen.size > MEND_SEEN_LIMIT) this._mendSeen.delete(this._mendSeen.values().next().value);
        this.record(ChronicleEventKind.MENDED, mend.agent, {
            label: mend.signature || null,
            tool: mend.tool || null,
            failedExit: Number.isFinite(Number(mend.failedExit)) ? Number(mend.failedExit) : null,
            ts: Number(mend.at) || Date.now(),
        }, `${ChronicleEventKind.MENDED}-${key}`);
    }

    // Spec 04 §3.2 — live-watched Claude compaction records (`{ pre, post }`).
    // Follows the same watching-window rule as commits: never backfills old history.
    _noteCompactions(agent) {
        if (!agent?.id || !Array.isArray(agent.compactions) || !agent.compactions.length) return;
        for (const entry of agent.compactions) {
            const ts = Number(entry?.at);
            if (!Number.isFinite(ts) || ts <= 0) continue;
            const key = `${agent.id}:${ts}`;
            if (this._seenCompactions.has(key)) continue;
            this._seenCompactions.add(key);
            if (Date.now() - ts > 60 * 60 * 1000) continue;
            this.record(ChronicleEventKind.COMPACTED, agent, {
                ts,
                pre: Number.isInteger(entry.preTokens) ? entry.preTokens : null,
                post: Number.isInteger(entry.postTokens) ? entry.postTokens : null,
                trigger: entry.trigger || 'unknown',
                compactionKey: key,
            });
        }
        if (this._seenCompactions.size > 2000) {
            this._seenCompactions = new Set([...this._seenCompactions].slice(-1000));
        }
    }

    _rememberRelease(project, agentId, ts) {
        const key = JSON.stringify([project || '', agentId || '']);
        const times = this._seenReleases.get(key) || [];
        const displayKey = JSON.stringify([projectName(project) || '', agentId || '']);
        const nearby = at => Math.abs(at - ts) < 60_000;
        if (times.some(nearby) || (key !== displayKey && this._seenReleases.get(displayKey)?.some(nearby))) return false;
        this._seenReleases.delete(key);
        this._seenReleases.set(key, [...times.filter(at => Date.now() - at <= 3_600_000), ts]);
        if (this._seenReleases.size > 2000) this._seenReleases.delete(this._seenReleases.keys().next().value);
        return true;
    }

    // Spec 04 §5.4 — log `RELEASE` when a verified outcome is a release.
    _noteVerifiedOutcome(outcome) {
        if (!outcome || outcome.kind !== 'release') return;
        const ts = Number(outcome.at) || Date.now();
        if (Date.now() - ts > 60 * 60 * 1000) return;
        const proj = projectName(outcome.project) || (outcome.project ? String(outcome.project) : null);
        if (!this._rememberRelease(outcome.project, outcome.agentId, ts)) return;
        this.record(ChronicleEventKind.RELEASE, this._liveAgents.get(outcome.agentId) || {
            id: outcome.agentId || null,
            name: null,
            provider: null,
            projectPath: outcome.project || null,
        }, {
            ts,
            project: proj,
            label: outcome.label || null,
            releaseProject: boundedText(outcome.project, 2048),
            releaseKey: `${proj || ''}:${outcome.agentId || ''}:${ts}`,
        });
    }

    /** Spec 04 §5.4 — record one 96-bit presence quarter in `meta` (`coverage:<dateKey>`). */
    async recordCoverageQuarter(ts = Date.now()) {
        if (!this.store) return null;
        const dateKey = chronicleDateKey(ts);
        const quarter = quarterIndexForTime(ts);
        if (typeof this.store.markCoverageQuarter === 'function') {
            return this.store.markCoverageQuarter(dateKey, quarter);
        }
        if (typeof this.store.getMeta === 'function' && typeof this.store.setMeta === 'function') {
            const key = coverageMetaKey(dateKey);
            const existing = await this.store.getMeta(key, EMPTY_COVERAGE_MASK);
            const next = setCoverageQuarter(existing, quarter);
            await this.store.setMeta(key, next);
            return next;
        }
        return null;
    }

    /** Spec 04 §5.4 — record one hour's `{ cloud, rain, snow, moon }` code in `meta` (`sky:<dateKey>`). */
    async recordSkyHour(code, ts = Date.now()) {
        if (!this.store) return null;
        const dateKey = chronicleDateKey(ts);
        const hour = new Date(ts).getHours();
        if (typeof this.store.recordSkyHour === 'function') {
            return this.store.recordSkyHour(dateKey, hour, code);
        }
        if (typeof this.store.getMeta === 'function' && typeof this.store.setMeta === 'function') {
            const key = skyMetaKey(dateKey);
            const existing = await this.store.getMeta(key, null);
            const slots = normalizeDaySky(existing);
            slots[hour] = normalizeSkyCode(code);
            await this.store.setMeta(key, slots);
            return slots;
        }
        return null;
    }

    async readDayCoverage(date = new Date()) {
        if (!this.store) return null;
        const dateKey = typeof date === 'string' ? date : chronicleDateKey(date);
        if (typeof this.store.getDayCoverage === 'function') {
            return this.store.getDayCoverage(dateKey);
        }
        if (typeof this.store.getMeta === 'function') {
            const raw = await this.store.getMeta(coverageMetaKey(dateKey), null);
            return typeof raw === 'string' ? normalizeCoverageMask(raw) : null;
        }
        return null;
    }

    async readDaySky(date = new Date()) {
        if (!this.store) return null;
        const dateKey = typeof date === 'string' ? date : chronicleDateKey(date);
        if (typeof this.store.getDaySky === 'function') {
            return this.store.getDaySky(dateKey);
        }
        if (typeof this.store.getMeta === 'function') {
            const raw = await this.store.getMeta(skyMetaKey(dateKey), null);
            return Array.isArray(raw) ? normalizeDaySky(raw) : null;
        }
        return null;
    }

    /** Start periodic 5-minute lease-guarded coverage & hourly sky writes. */
    startMetaSampling({ intervalMs = COVERAGE_WRITE_INTERVAL_MS, skyProvider = this._skyProvider } = {}) {
        if (typeof skyProvider === 'function') this._skyProvider = skyProvider;
        if (this._metaTimer || typeof setInterval !== 'function') return;
        const sampleSky = async now => {
            const hourKey = `${chronicleDateKey(now)}:${new Date(now).getHours()}`;
            if (hourKey === this._lastSkyHourKey) return;
            const code = this._skyProvider?.(now);
            if (code && await this.recordSkyHour(code, now)) this._lastSkyHourKey = hourKey;
        };
        const tick = () => {
            if (this._metaSample) return this._metaSample;
            const now = Date.now();
            this._metaSample = Promise.allSettled([this.recordCoverageQuarter(now), sampleSky(now)])
                .finally(() => { this._metaSample = null; });
            return this._metaSample;
        };
        this._metaTimer = setInterval(tick, intervalMs);
        void tick();
        this._metaTimer.unref?.();
    }

    stopMetaSampling() {
        if (this._metaTimer) {
            clearInterval(this._metaTimer);
            this._metaTimer = null;
            return Promise.resolve(this._metaSample).then(() => this.store?.releaseMetaLease?.()).catch(() => {});
        }
    }

    // #10 — a push logs once per occurrence and outcome, labelled by its own
    // target (`origin main`), whether or not it carries a subject or sha. A
    // push still in flight (no outcome yet) waits; a later outcome for the
    // same occurrence (rejected after unknown) logs under its own key.
    _notePush(agent, occurrence, event) {
        const outcome = pushOutcome(event);
        if (!outcome && !pushLanded(event)) return;
        const gitKey = `${occurrence}:${outcome || 'landed'}`;
        if (this._seenGitEvents.has(gitKey)) return;
        this._seenGitEvents.add(gitKey);
        const ts = Number(event.completedAt || event.ts || event.timestamp || 0);
        if (!ts || Date.now() - ts > 60 * 60 * 1000) return;
        this.record(ChronicleEventKind.PUSH, agent, {
            label: pushLabel(event),
            ts,
            sha: null,
            gitKey,
            ...(outcome ? { outcome } : {}),
        });
    }

    // A commit record is better the more it can say. A readable subject line
    // outweighs everything else: a sha the reader cannot see is worth less than
    // knowing what the commit was.
    _gitEventScore(event) {
        let score = 0;
        if (commitSubject(event)) score += 8;
        if (event.sha) score += 2;
        if (event.observed) score += 1;
        return score;
    }

    record(kind, agent, extra = {}, sharedId = null) {
        if (!this.store || !this.running) return;
        const ts = Number(extra.ts) || Date.now();
        const record = {
            id: sharedId || `${ts}-${this._seq++}-${kind}`,
            ts,
            localDate: chronicleDateKey(ts),
            kind,
            agentId: agent?.id || null,
            agentName: agent?.name || null,
            provider: agent?.provider || null,
            project: projectName(agent?.projectPath),
            ...extra,
            model: boundedText(agent?.model, 120),
            effort: boundedText(agent?.effort, 32),
            identityKey: AgentBiography.identityKeyFor(agent),
        };
        delete record.ts_;
        // A row ceiling bounds count; bounding free-form fields also bounds
        // each row so an unusual provider payload cannot defeat that ceiling.
        for (const key of [
            'agentId', 'agentName', 'provider', 'project', 'reason', 'tool', 'label', 'sha', 'identityKey',
        ]) {
            record[key] = boundedText(record[key]);
        }
        eventBus.emit(EVENTS.CHRONICLE_RECORDED, record);
        // Every tab sees the same event; only the one holding the lease stores it.
        if (!sharedId && !this._writeLease.acquire().acquired) return;
        this._pendingRecords.set(record.id, record);
        this._scheduleWrite(URGENT_EVENTS.has(kind));
        return record.id;
    }

    async hasTrailSamples(date) {
        if (!this.store) return false;
        const rows = await this.store.queryRange('trailSamples', { ...dayBounds(date), limit: 1 });
        return rows.length > 0;
    }

    /** XP-8 — remembered biographies (180-day retention), most recently seen first. */
    async readBiographies() {
        if (!this.store) return [];
        return this.store.queryRange('biographies', { index: 'lastSeenAt', direction: 'prev' });
    }

    /** Cursor-paginated durable biography read for Hall of Lives. */
    async readBiographiesPage({ limit = 40, cursor = null, durableOnly = true } = {}) {
        if (!this.store) return { records: [], nextCursor: null, hasMore: false };
        if (typeof this.store.readBiographiesPage === 'function') {
            return this.store.readBiographiesPage({ limit, cursor, durableOnly });
        }
        const pageLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 40)));
        const all = await this.readBiographies();
        const filtered = (Array.isArray(all) ? all : [])
            .filter(record => record && typeof record === 'object'
                && (!durableOnly || isDurableBiographyKey(record.identityKey)))
            .sort((a, b) => {
                const aSeen = Number(a?.lastSeenAt ?? 0);
                const bSeen = Number(b?.lastSeenAt ?? 0);
                if (bSeen !== aSeen) return bSeen - aSeen;
                const aKey = String(a?.identityKey || '');
                const bKey = String(b?.identityKey || '');
                return aKey === bKey ? 0 : (aKey < bKey ? 1 : -1);
            });
        const hasCursor = cursor !== null
            && cursor !== undefined
            && typeof cursor === 'object'
            && Number.isFinite(Number(cursor.lastSeenAt))
            && typeof cursor.identityKey === 'string'
            && cursor.identityKey.length > 0;
        const cursorLastSeenAt = hasCursor ? Number(cursor.lastSeenAt) : null;
        const cursorIdentityKey = hasCursor ? cursor.identityKey : null;
        const remaining = hasCursor
            ? filtered.filter(record => {
                const seen = Number(record?.lastSeenAt ?? 0);
                const key = String(record?.identityKey || '');
                return seen < cursorLastSeenAt
                    || (seen === cursorLastSeenAt && key < cursorIdentityKey);
            })
            : filtered;
        const records = remaining.slice(0, pageLimit);
        const hasMore = remaining.length > pageLimit;
        const last = records.at(-1);
        return {
            records,
            nextCursor: hasMore && last
                ? { lastSeenAt: Number(last.lastSeenAt ?? 0), identityKey: String(last.identityKey || '') }
                : null,
            hasMore,
        };
    }

    /** Events for a local day, oldest first. */
    async readDay(date = new Date()) {
        if (!this.store) return [];
        const { lower, upper } = dayBounds(date);
        await this._drainWrites();
        return this.store.queryRange('events', { index: 'ts', lower, upper });
    }

    /**
     * Exact summary plus a bounded newest-first timeline. IndexedDB records are
     * folded directly so opening the modal never retains a second full-day
     * array.
     */
    async readDayPage(date = new Date(), { limit = 100 } = {}) {
        if (!this.store) {
            return { events: [], summary: summarizeDay([]), totalCount: 0 };
        }
        const pageLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
        const state = {
            summary: createDaySummary(),
            events: [],
        };
        if (typeof this.store.reduceRange === 'function') {
            await this._drainWrites();
            const folded = await this._foldDay(state, (result, event) => {
                accumulateDaySummary(result.summary, event);
                if (result.events.length < pageLimit) result.events.push(event);
                return result;
            }, date, 'prev');
            const summary = finalizeDaySummary(folded.summary);
            return {
                events: folded.events,
                summary,
                totalCount: summary.totalEvents,
            };
        }
        const all = await this.readDay(date);
        return {
            events: all.slice(-pageLimit).reverse(),
            summary: summarizeDay(all),
            totalCount: all.length,
        };
    }

    /**
     * Fold Chronicle records observed in an arbitrary timestamp interval into
     * a compact unattended-work summary. This deliberately uses the events
     * index rather than keeping a second in-memory history for the digest.
     */
    async readDigest(since, until = Date.now()) {
        const lower = Number(since);
        const upper = Number(until);
        if (!Number.isFinite(lower) || !Number.isFinite(upper) || upper < lower) {
            return summarizeDigest([], { since: lower, until: upper });
        }
        if (!this.store) return summarizeDigest([], { since: lower, until: upper });

        try {
            await this.flush();
            const initial = createDigestSummary();
            let folded = initial;
            const collect = (result, event) => {
                const ts = Number(event?.ts);
                // Real ChronicleStore cursors respect the range. The explicit
                // check also keeps simple test stores and future adapters safe.
                if (!Number.isFinite(ts) || ts < lower || ts > upper) return result;
                return accumulateDigestSummary(result, event);
            };

            if (typeof this.store.reduceRange === 'function') {
                folded = await this.store.reduceRange('events', {
                    index: 'ts',
                    lower,
                    upper,
                    direction: 'next',
                }, collect, initial);
            } else if (typeof this.store.queryRange === 'function') {
                const events = await this.store.queryRange('events', {
                    index: 'ts',
                    lower,
                    upper,
                    direction: 'next',
                });
                for (const event of events || []) folded = collect(folded, event);
            }
            return finalizeDigestSummary(folded, { since: lower, until: upper });
        } catch {
            return summarizeDigest([], { since: lower, until: upper });
        }
    }

    async _foldDay(initialValue, reducer, date = new Date(), direction = 'next') {
        if (!this.store) return initialValue;
        if (typeof this.store.reduceRange !== 'function') {
            let result = initialValue;
            const events = await this.readDay(date);
            const ordered = direction === 'prev' ? events.reverse() : events;
            for (const event of ordered) result = reducer(result, event);
            return result;
        }
        const { lower, upper } = dayBounds(date);
        return this.store.reduceRange('events', {
            index: 'ts',
            lower,
            upper,
            direction,
        }, reducer, initialValue);
    }

    /** Wait for the replay, then store whatever is buffered. */
    async flush() {
        await this._replayPromise;
        return this._drainWrites();
    }
}

/**
 * Roll a day's events into the numbers a recap needs. Pure, so it can be
 * tested without IndexedDB.
 */
export function dayBounds(date) {
    const start = typeof date === 'string' ? chronicleDateFromKey(date) : new Date(date);
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    return { lower: start.getTime(), upper: end.getTime() - 1 };
}

function createDaySummary() {
    return {
        agents: new Set(),
        projects: new Set(),
        totalEvents: 0,
        commits: 0,
        pushes: 0,
        mends: 0,
        compactions: 0,
        releases: 0,
        completed: 0,
        errors: 0,
        rateLimits: 0,
        waits: 0,
        totalWaitMs: 0,
        longestWaitMs: 0,
        firstTs: null,
        lastTs: null,
    };
}

function createDigestSummary() {
    return {
        ...createDaySummary(),
        arrivals: 0,
        departures: 0,
        resolved: 0,
        waiting: [],
        errorAgents: [],
        rateLimitAgents: [],
        commitDetails: [],
        _detailMaps: {
            waiting: new Map(),
            errorAgents: new Map(),
            rateLimitAgents: new Map(),
            commitDetails: new Map(),
        },
    };
}

function digestAgentKey(event) {
    const agentId = String(event?.agentId || '').trim();
    if (agentId) return boundedText(agentId);
    const fallback = `${String(event?.agentName || '').trim()}\u0000${String(event?.project || '').trim()}`;
    return boundedText(fallback === '\u0000' ? 'unknown' : fallback, 400);
}

function addDigestAgentDetail(summary, field, event, kind) {
    const key = digestAgentKey(event);
    const map = summary._detailMaps[field];
    const existing = map.get(key);
    if (existing) {
        existing.count++;
        existing.lastTs = Number(event?.ts) || existing.lastTs;
        return;
    }
    if (map.size >= DIGEST_STATE_LIMIT) return;

    const detail = {
        kind,
        agentId: boundedText(event?.agentId),
        agentName: boundedText(event?.agentName),
        project: boundedText(event?.project),
        reason: boundedText(event?.reason),
        count: 1,
        firstTs: Number(event?.ts) || null,
        lastTs: Number(event?.ts) || null,
    };
    map.set(key, detail);
    if (summary[field].length < DIGEST_DETAIL_LIMIT) summary[field].push(detail);
}

function addDigestCommitDetail(summary, event) {
    const label = boundedText(event?.label);
    if (!label) return;
    const key = `${label}\u0000${String(event?.agentId || '').trim()}`;
    const existing = summary._detailMaps.commitDetails.get(key);
    if (existing) {
        existing.count++;
        existing.lastTs = Number(event?.ts) || existing.lastTs;
        return;
    }
    if (summary._detailMaps.commitDetails.size >= DIGEST_STATE_LIMIT) return;
    const detail = {
        label,
        agentId: boundedText(event?.agentId),
        agentName: boundedText(event?.agentName),
        project: boundedText(event?.project),
        count: 1,
        firstTs: Number(event?.ts) || null,
        lastTs: Number(event?.ts) || null,
    };
    summary._detailMaps.commitDetails.set(key, detail);
    if (summary.commitDetails.length < DIGEST_DETAIL_LIMIT) summary.commitDetails.push(detail);
}

function accumulateDigestSummary(summary, event) {
    accumulateDaySummary(summary, event);
    switch (event?.kind) {
        case ChronicleEventKind.ARRIVED:
            summary.arrivals++;
            break;
        case ChronicleEventKind.DEPARTED:
            summary.departures++;
            clearDigestAgentState(summary, digestAgentKey(event), [
                'waiting',
                'errorAgents',
                'rateLimitAgents',
            ]);
            break;
        case ChronicleEventKind.WAITING:
            clearDigestAgentState(summary, digestAgentKey(event), [
                'errorAgents',
                'rateLimitAgents',
            ]);
            addDigestAgentDetail(summary, 'waiting', event, ChronicleEventKind.WAITING);
            break;
        case ChronicleEventKind.ERRORED:
            clearDigestAgentState(summary, digestAgentKey(event), [
                'waiting',
                'rateLimitAgents',
            ]);
            addDigestAgentDetail(summary, 'errorAgents', event, ChronicleEventKind.ERRORED);
            break;
        case ChronicleEventKind.RATE_LIMITED:
            clearDigestAgentState(summary, digestAgentKey(event), [
                'waiting',
                'errorAgents',
            ]);
            addDigestAgentDetail(summary, 'rateLimitAgents', event, ChronicleEventKind.RATE_LIMITED);
            break;
        case ChronicleEventKind.COMMIT:
            addDigestCommitDetail(summary, event);
            break;
        case ChronicleEventKind.RESOLVED: {
            const key = digestAgentKey(event);
            // Older rows only carry waitedMs. An open failure identifies a
            // legacy recovery when the matching transition is in the interval.
            const recovery = event.resolvedFrom === ChronicleEventKind.ERRORED
                || event.resolvedFrom === ChronicleEventKind.RATE_LIMITED
                || (!event.resolvedFrom && !event.waitedMs
                    && (summary._detailMaps.errorAgents.has(key) || summary._detailMaps.rateLimitAgents.has(key)));
            if (!recovery) summary.resolved++;
            clearDigestAgentState(summary, key, ['waiting', 'errorAgents', 'rateLimitAgents']);
            break;
        }
        case ChronicleEventKind.COMPLETED:
            clearDigestAgentState(summary, digestAgentKey(event), [
                'waiting',
                'errorAgents',
                'rateLimitAgents',
            ]);
            break;
        default:
            break;
    }
    return summary;
}

function clearDigestAgentState(summary, key, fields) {
    for (const field of fields) summary._detailMaps[field]?.delete(key);
}

function finalizeDigestSummary(summary, { since = null, until = null } = {}) {
    const { _detailMaps: detailMaps, ...plain } = summary;
    const waitingAgentCount = detailMaps.waiting.size;
    const errorAgentCount = detailMaps.errorAgents.size;
    const rateLimitAgentCount = detailMaps.rateLimitAgents.size;
    const waiting = [...detailMaps.waiting.values()].slice(0, DIGEST_DETAIL_LIMIT);
    const errorAgents = [...detailMaps.errorAgents.values()].slice(0, DIGEST_DETAIL_LIMIT);
    const rateLimitAgents = [...detailMaps.rateLimitAgents.values()].slice(0, DIGEST_DETAIL_LIMIT);
    const daySummary = finalizeDaySummary(plain);
    return {
        ...daySummary,
        // The digest is a toast payload, not a second Chronicle page. Keep
        // names bounded even when a busy interval contains many agents.
        agents: daySummary.agents.slice(0, DIGEST_DETAIL_LIMIT),
        projects: daySummary.projects.slice(0, DIGEST_DETAIL_LIMIT),
        agentCount: daySummary.agents.length,
        projectCount: daySummary.projects.length,
        since,
        until,
        hasActivity: daySummary.totalEvents > 0,
        waiting,
        errorAgents,
        rateLimitAgents,
        commitDetails: daySummary.commitDetails,
        waitingAgents: waitingAgentCount,
        errorAgentCount,
        rateLimitAgentCount,
        unresolved: {
            waitingAgents: waitingAgentCount,
            errorAgentCount,
            rateLimitAgentCount,
        },
        urgent: {
            waiting,
            errors: errorAgents,
            rateLimits: rateLimitAgents,
        },
        routine: {
            completed: daySummary.completed,
            commits: daySummary.commits,
            pushes: daySummary.pushes,
            arrivals: countKind(daySummary, ChronicleEventKind.ARRIVED),
            departures: countKind(daySummary, ChronicleEventKind.DEPARTED),
            resolved: countKind(daySummary, ChronicleEventKind.RESOLVED),
        },
    };
}

function countKind(summary, kind) {
    // The day summary has dedicated counters only for the event kinds used by
    // its recap. Digest callers need the three quieter lifecycle counts too.
    if (kind === ChronicleEventKind.ARRIVED) return summary.arrivals || 0;
    if (kind === ChronicleEventKind.DEPARTED) return summary.departures || 0;
    if (kind === ChronicleEventKind.RESOLVED) return summary.resolved || 0;
    return 0;
}

/** Pure interval rollup used by the store-backed digest and unit tests. */
export function summarizeDigest(events = [], { since = null, until = null } = {}) {
    const summary = createDigestSummary();
    for (const event of events || []) accumulateDigestSummary(summary, event);
    return finalizeDigestSummary(summary, { since, until });
}

// A push's non-success outcome (`failed`, `rejected`, `cancelled`), or
// null for a push that landed or whose outcome is unknown.
export function pushOutcome(event = {}) {
    const status = String(event.status || '').toLowerCase();
    if (status === 'rejected' || status === 'failed') return status;
    if (status === 'cancelled' || status === 'canceled') return 'cancelled';
    if (event.success === false) return 'failed';
    const exitCode = Number(event.exitCode ?? event.exit_code);
    if (Number.isFinite(exitCode) && exitCode !== 0) return 'failed';
    return null;
}

function pushLanded(event = {}) {
    const status = String(event.status || '').toLowerCase();
    const exit = event.exitCode ?? event.exit_code;
    if (pushOutcome(event) || (typeof exit === 'string' && !exit.trim())) return false;
    return status === 'success' || event.success === true || (exit != null && Number(exit) === 0);
}

function pushOccurrenceKey(event = {}) {
    return `push:${event.id}`;
}

// `origin main`, `origin feature:main`, or the push's own label.
function pushLabel(event = {}) {
    const target = event.branch || event.targetRef || event.refspec || '';
    const label = [event.remote || (target ? 'origin' : ''), target].filter(Boolean).join(' ');
    return boundedText(label || String(event.label || '').replace(/^push\s+/i, '') || 'a branch');
}

function commitRepo(agent, event) {
    return fnv1aHash(String(event.repoRoot || agent.repoRoot || event.project || agent.projectPath || '')).toString(36);
}

function accumulateDaySummary(summary, event) {
    summary.totalEvents++;
    if (event.agentName) summary.agents.add(event.agentName);
    if (event.project) summary.projects.add(event.project);
    if (summary.firstTs === null || event.ts < summary.firstTs) summary.firstTs = event.ts;
    if (summary.lastTs === null || event.ts > summary.lastTs) summary.lastTs = event.ts;
    switch (event.kind) {
        case ChronicleEventKind.COMMIT: summary.commits++; break;
        case ChronicleEventKind.PUSH: if (!event.outcome) summary.pushes++; break;
        case ChronicleEventKind.MENDED: summary.mends++; break;
        case ChronicleEventKind.COMPACTED: summary.compactions++; break;
        case ChronicleEventKind.RELEASE: summary.releases++; break;
        case ChronicleEventKind.COMPLETED: summary.completed++; break;
        case ChronicleEventKind.ERRORED: summary.errors++; break;
        case ChronicleEventKind.RATE_LIMITED: summary.rateLimits++; break;
        case ChronicleEventKind.WAITING: summary.waits++; break;
        case ChronicleEventKind.RESOLVED:
            summary.totalWaitMs += event.waitedMs || 0;
            summary.longestWaitMs = Math.max(summary.longestWaitMs, event.waitedMs || 0);
            break;
        default: break;
    }
    return summary;
}

function finalizeDaySummary(summary) {
    return {
        ...summary,
        agents: [...summary.agents],
        projects: [...summary.projects],
    };
}

export function summarizeDay(events = []) {
    const summary = createDaySummary();
    for (const event of events) accumulateDaySummary(summary, event);
    return finalizeDaySummary(summary);
}
