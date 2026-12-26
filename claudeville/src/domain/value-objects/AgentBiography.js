/**
 * AgentBiography — persistent, cross-session memory for a villager.
 *
 * Records are stored in the ChronicleStore `biographies` object store
 * (keyPath `identityKey`) and carry a `schemaVersion` so later work
 * (mood arcs, relationship affinity) can extend the shape. New fields
 * belonging to those systems should live under `extensions` keyed by
 * feature (e.g. `extensions.mood`, `extensions.affinity`).
 */

const BIOGRAPHY_SCHEMA_VERSION = 4;

const RECENT_PUSH_KEY_LIMIT = 96;
export const LIFE_EPISODE_LIMIT = 32;

const LIFE_EPISODE_ID_LIMIT = 180;
const LIFE_EPISODE_PROJECT_LIMIT = 80;
const LIFE_EPISODE_WAIT_LIMIT_MS = 14 * 24 * 60 * 60 * 1000;

export const LifeEpisodeKind = Object.freeze({
    ARRIVED: 'arrived',
    DEPARTED: 'departed',
    COMPLETED: 'completed',
    WAITING: 'waiting',
    RESOLVED: 'resolved',
    ERRORED: 'errored',
    RATE_LIMITED: 'rate_limited',
    COMMIT: 'commit',
    PUSH: 'push',
    RELEASE: 'release',
    MENDED: 'mended',
    COMPACTED: 'compacted',
});

export const LifeEpisodeLabel = Object.freeze({
    [LifeEpisodeKind.ARRIVED]: 'Arrived in the village',
    [LifeEpisodeKind.DEPARTED]: 'Left the village',
    [LifeEpisodeKind.COMPLETED]: 'Completed a task',
    [LifeEpisodeKind.WAITING]: 'Waited for guidance',
    [LifeEpisodeKind.RESOLVED]: 'Resumed the journey',
    [LifeEpisodeKind.ERRORED]: 'Met an error',
    [LifeEpisodeKind.RATE_LIMITED]: 'Paused at a rate limit',
    [LifeEpisodeKind.COMMIT]: 'Recorded a commit',
    [LifeEpisodeKind.PUSH]: 'Pushed changes',
    [LifeEpisodeKind.RELEASE]: 'Shipped a release',
    [LifeEpisodeKind.MENDED]: 'Mended a failing command',
    [LifeEpisodeKind.COMPACTED]: 'Compacted context',
});

const FIRST_SEEN_MILESTONE = { id: 'first-seen', kind: 'milestone', label: 'Settled in the village' };
const FOUNDER_MILESTONE = {
    id: 'village-founder',
    kind: 'nickname',
    label: 'Founded the village',
    nickname: 'the Founder',
};

const MILESTONE_TRACKS = [
    {
        stat: 'sessionsCompleted',
        thresholds: [1, 10, 50, 100, 500],
        label: (n) => (n === 1 ? 'First session completed' : `${n} sessions completed`),
    },
    {
        stat: 'commitsPushed',
        thresholds: [1, 10, 50, 100, 500],
        label: (n) => (n === 1 ? 'First push to the harbor' : `${n} pushes to the harbor`),
    },
    {
        stat: 'lifetimeTokens',
        thresholds: [1e6, 1e7, 1e8, 1e9],
        label: (n) => `${formatTokenCount(n)} lifetime tokens`,
    },
    {
        stat: 'errorsRecovered',
        thresholds: [1, 10, 50, 100],
        label: (n) => (n === 1 ? 'First error overcome' : `${n} errors overcome`),
    },
];

// Earned nicknames: when a stat crosses its threshold, a nickname-bearing
// milestone is recorded. The latest-earned nickname is the current one.
const NICKNAME_TRACKS = [
    { stat: 'errorsRecovered', threshold: 10, nickname: 'the Debugger' },
    { stat: 'commitsPushed', threshold: 25, nickname: 'the Shipwright' },
    { stat: 'sessionsCompleted', threshold: 25, nickname: 'the Veteran' },
    { stat: 'lifetimeTokens', threshold: 1e8, nickname: 'the Tokensmith' },
];

function formatTokenCount(n) {
    if (n >= 1e9) return `${n / 1e9}B`;
    return `${n / 1e6}M`;
}

function nonNegativeNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function slug(value) {
    const out = String(value || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return out || 'unknown';
}

function compactEventKey(value) {
    const key = String(value || '').trim();
    if (key.length <= 180) return key;
    let hash = 2166136261;
    for (let index = 0; index < key.length; index++) {
        hash ^= key.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return `${key.slice(0, 120)}:${(hash >>> 0).toString(36)}`;
}

function normalizeMilestones(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const entry of raw) {
        const id = String(entry?.id || '').trim();
        if (!id) continue;
        const milestone = {
            id,
            kind: entry?.kind === 'nickname' || entry?.nickname ? 'nickname' : 'milestone',
            at: nonNegativeNumber(entry?.at),
            label: String(entry?.label || id),
        };
        const nickname = String(entry?.nickname || '').trim();
        if (nickname) milestone.nickname = nickname;
        out.push(milestone);
    }
    return out;
}

function normalizePushMemory(raw) {
    const recentPushKeys = [];
    const seen = new Set();
    for (const value of Array.isArray(raw?.recentPushKeys) ? raw.recentPushKeys : []) {
        const key = compactEventKey(value);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        recentPushKeys.push(key);
    }
    return {
        pushWatermarkAt: nonNegativeNumber(raw?.pushWatermarkAt),
        recentPushKeys: recentPushKeys.slice(-RECENT_PUSH_KEY_LIMIT),
        recentCompletedSessionKeys: [...new Set(
            (Array.isArray(raw?.recentCompletedSessionKeys) ? raw.recentCompletedSessionKeys : [])
                .map(compactEventKey).filter(Boolean),
        )].slice(-RECENT_PUSH_KEY_LIMIT),
    };
}

function boundedString(value, limit) {
    return String(value || '').trim().slice(0, limit);
}

function normalizeLifeEpisode(raw) {
    const kind = boundedString(raw?.kind, 32);
    const label = LifeEpisodeLabel[kind];
    const id = boundedString(raw?.id, LIFE_EPISODE_ID_LIMIT);
    const at = nonNegativeNumber(raw?.at);
    if (!id || !label || !at) return null;
    return {
        id,
        kind,
        at,
        project: boundedString(raw?.project, LIFE_EPISODE_PROJECT_LIMIT),
        waitMs: Math.min(nonNegativeNumber(raw?.waitMs), LIFE_EPISODE_WAIT_LIMIT_MS),
        label,
    };
}

function normalizeLifeEpisodes(raw) {
    const byId = new Map();
    for (const value of Array.isArray(raw) ? raw : []) {
        const episode = normalizeLifeEpisode(value);
        if (episode && !byId.has(episode.id)) byId.set(episode.id, episode);
    }
    return [...byId.values()]
        .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
        .slice(-LIFE_EPISODE_LIMIT);
}

/**
 * Fold one attributed Chronicle row into a bounded, prose-free life ring.
 * Legacy rows without identityKey and rows for another identity are ignored.
 */
export function reduceLifeEpisodes(episodes, event, identityKey) {
    const expectedIdentity = String(identityKey || '');
    if (!expectedIdentity || String(event?.identityKey || '') !== expectedIdentity) {
        return normalizeLifeEpisodes(episodes);
    }
    const episode = normalizeLifeEpisode({
        id: event?.id,
        kind: event?.kind,
        at: event?.ts,
        project: event?.project,
        waitMs: event?.waitedMs,
    });
    if (!episode) return normalizeLifeEpisodes(episodes);
    return normalizeLifeEpisodes([...(Array.isArray(episodes) ? episodes : []), episode]);
}

export class AgentBiography {
    constructor({
        identityKey,
        schemaVersion,
        firstSeenAt,
        lastSeenAt,
        sessionsCompleted,
        commitsPushed,
        lifetimeTokens,
        errorsRecovered,
        milestones,
        extensions,
        displayName,
        model,
        effort,
    } = {}) {
        this.identityKey = String(identityKey || '');
        // XP-8 — the name the lineage last wore, for the Hall of Lives.
        // Legacy rows have none.
        this.displayName = boundedString(displayName, 80);
        this.model = boundedString(model, 120);
        this.effort = boundedString(effort, 32);
        this.schemaVersion = Number(schemaVersion) || BIOGRAPHY_SCHEMA_VERSION;
        this.firstSeenAt = nonNegativeNumber(firstSeenAt);
        this.lastSeenAt = nonNegativeNumber(lastSeenAt) || this.firstSeenAt;
        this.sessionsCompleted = nonNegativeNumber(sessionsCompleted);
        this.commitsPushed = nonNegativeNumber(commitsPushed);
        this.lifetimeTokens = nonNegativeNumber(lifetimeTokens);
        this.errorsRecovered = nonNegativeNumber(errorsRecovered);
        this.milestones = normalizeMilestones(milestones);
        const rawExtensions = (extensions && typeof extensions === 'object') ? extensions : {};
        this.extensions = {
            ...rawExtensions,
            biographyEvents: normalizePushMemory(rawExtensions.biographyEvents),
            lifeEpisodes: normalizeLifeEpisodes(rawExtensions.lifeEpisodes),
        };
    }

    /**
     * Resolve the stable identity that biography state accumulates under.
     *
     * Precedence:
     * 1. Explicitly user-named agents (`userNamed: true`) and team members
     *    (`teamName` / `agentType: 'team-member'`) keep their given name
     *    across sessions (`named:<provider>:<name>`). Ephemeral one-off
     *    subagent descriptions and auto-generated main session titles do NOT
     *    mint durable `named:*` lineages.
     * 2. Unnamed or auto-titled mains share a provider/repository identity
     *    across days (`project:<provider>:<repo>`), including concurrent mains.
     * 3. Other anonymous agents and ephemeral subagents remain scoped to their
     *    provider session id; generated display names are not durable identity.
     */
    static identityKeyFor(agent) {
        if (!agent) return null;
        const provider = slug(agent.provider || 'unknown');
        const rawGivenName = agent.agentName || (agent._customName ? agent.name : null);
        const givenName = typeof rawGivenName === 'string' ? rawGivenName.trim() : '';
        const isTeamMember = Boolean(agent.teamName) || agent.agentType === 'team-member';
        const isEphemeralSubagent = !isTeamMember && (
            agent.agentType === 'sub-agent'
            || agent.agentType === 'workflow-subagent'
            || agent.agentType === 'repository'
            || Boolean(agent.subagentKind)
            || (agent.parentSessionId && agent.userNamed === false)
        );
        const isAutoNamedMain = !isTeamMember
            && agent.agentType === 'main'
            && agent.userNamed === false;
        const isDurableName = Boolean(givenName) && (
            agent.userNamed === true
            || isTeamMember
            || (!isEphemeralSubagent && !isAutoNamedMain)
        );
        if (isDurableName) return compactEventKey(`named:${provider}:${slug(givenName)}`);
        const repo = String(agent.projectPath || '').trim().split(/[\\/]/).filter(Boolean).pop();
        if (agent.agentType === 'main' && !agent.parentSessionId && repo) {
            return compactEventKey(`project:${provider}:${slug(repo)}`);
        }
        return AgentBiography.sessionIdentityKeyFor(agent);
    }

    /** Extract the latest earned nickname directly from raw persisted milestones. */
    static latestNickname(milestones) {
        if (!Array.isArray(milestones)) return null;
        let latest = null;
        let latestAt = -1;
        for (const entry of milestones) {
            if (!String(entry?.id || '').trim()) continue;
            const nickname = String(entry?.nickname || '').trim();
            if (!nickname) continue;
            const at = nonNegativeNumber(entry?.at);
            if (latest === null || at >= latestAt) {
                latest = nickname;
                latestAt = at;
            }
        }
        return latest;
    }

    /** v1–v3 anonymous key, also the stable completion-deduplication key. */
    static sessionIdentityKeyFor(agent) {
        const sessionId = agent?.id || agent?.sessionId;
        if (!sessionId) return null;
        return compactEventKey(`anonymous:${slug(agent.provider || 'unknown')}:${slug(sessionId)}`);
    }

    static create(identityKey, now = Date.now()) {
        const biography = new AgentBiography({ identityKey, firstSeenAt: now, lastSeenAt: now });
        biography.milestones.push({ ...FIRST_SEEN_MILESTONE, at: now });
        return biography;
    }

    /** Rehydrate from a persisted record; returns null when unusable. */
    static fromRecord(record) {
        if (!record || typeof record !== 'object' || !record.identityKey) return null;
        // v1 → v2 added error/nickname fields; v3 added bounded event memory.
        // v4 adds project identities and completion dedupe. Existing keys still
        // read verbatim; the service lazily copies an observed main's v3 row
        // into its project row, atomically marking the source as imported.
        // Historical anonymous rows have no repo metadata: never guess their
        // project or delete them. They remain readable by their original key.
        return new AgentBiography(record);
    }

    toRecord() {
        return {
            identityKey: this.identityKey,
            schemaVersion: BIOGRAPHY_SCHEMA_VERSION,
            firstSeenAt: this.firstSeenAt,
            lastSeenAt: this.lastSeenAt,
            sessionsCompleted: this.sessionsCompleted,
            commitsPushed: this.commitsPushed,
            lifetimeTokens: this.lifetimeTokens,
            errorsRecovered: this.errorsRecovered,
            milestones: this.milestones.map(m => ({ ...m })),
            ...(this.displayName ? { displayName: this.displayName } : {}),
            ...(this.model ? { model: boundedString(this.model, 120) } : {}),
            ...(this.effort ? { effort: boundedString(this.effort, 32) } : {}),
            extensions: {
                ...this.extensions,
                biographyEvents: {
                    ...this.extensions.biographyEvents,
                    recentPushKeys: [...this.extensions.biographyEvents.recentPushKeys],
                    recentCompletedSessionKeys: [...this.extensions.biographyEvents.recentCompletedSessionKeys],
                },
                lifeEpisodes: this.extensions.lifeEpisodes.map(episode => ({ ...episode })),
            },
        };
    }

    /** Merge a v1–v3 main's memory once; its store row owns the import marker. */
    absorbLegacyRecord(record) {
        const legacy = AgentBiography.fromRecord(record);
        if (!legacy) return;
        this.firstSeenAt = Math.min(this.firstSeenAt || Infinity, legacy.firstSeenAt || Infinity);
        if (!Number.isFinite(this.firstSeenAt)) this.firstSeenAt = 0;
        this.lastSeenAt = Math.max(this.lastSeenAt, legacy.lastSeenAt);
        for (const stat of ['sessionsCompleted', 'commitsPushed', 'lifetimeTokens', 'errorsRecovered']) {
            this[stat] += legacy[stat];
        }
        const milestones = new Map();
        for (const milestone of [...legacy.milestones, ...this.milestones]) {
            const previous = milestones.get(milestone.id);
            if (!previous || milestone.at < previous.at) milestones.set(milestone.id, milestone);
        }
        this.milestones = [...milestones.values()];
        const memory = this.extensions.biographyEvents;
        const oldMemory = legacy.extensions.biographyEvents;
        this.extensions = {
            ...legacy.extensions,
            ...this.extensions,
            biographyEvents: normalizePushMemory({
                pushWatermarkAt: Math.max(memory.pushWatermarkAt, oldMemory.pushWatermarkAt),
                recentPushKeys: [...oldMemory.recentPushKeys, ...memory.recentPushKeys],
                recentCompletedSessionKeys: [
                    ...oldMemory.recentCompletedSessionKeys, ...memory.recentCompletedSessionKeys,
                ],
            }),
            lifeEpisodes: normalizeLifeEpisodes([...legacy.extensions.lifeEpisodes, ...this.extensions.lifeEpisodes]),
        };
    }

    rememberLifeEpisode(event) {
        const current = this.extensions.lifeEpisodes;
        const next = reduceLifeEpisodes(current, event, this.identityKey);
        const changed = next.length !== current.length
            || next.some((episode, index) => episode.id !== current[index]?.id);
        if (changed) this.extensions.lifeEpisodes = next;
        return changed;
    }

    /**
     * Remember a push identity without retaining the full event history.
     * Returns true only when the identity was not already present.
     */
    rememberPushEvent(key, at = 0) {
        const normalizedKey = compactEventKey(key);
        if (!normalizedKey) return false;
        const memory = this.extensions.biographyEvents;
        if (memory.recentPushKeys.includes(normalizedKey)) return false;
        const timestamp = nonNegativeNumber(at);
        // Once a newer timestamp is persisted, an older identity that fell
        // out of the bounded key ring is still history, not a new push.
        if (timestamp && timestamp < memory.pushWatermarkAt) return false;
        memory.recentPushKeys.push(normalizedKey);
        if (memory.recentPushKeys.length > RECENT_PUSH_KEY_LIMIT) {
            memory.recentPushKeys.splice(0, memory.recentPushKeys.length - RECENT_PUSH_KEY_LIMIT);
        }
        if (timestamp > memory.pushWatermarkAt) memory.pushWatermarkAt = timestamp;
        return true;
    }

    hasMilestone(id) {
        return this.milestones.some(m => m.id === id);
    }

    /** Latest-earned nickname, or null when none has been earned yet. */
    get nickname() {
        let latest = null;
        for (const milestone of this.milestones) {
            if (!milestone.nickname) continue;
            if (!latest || milestone.at >= latest.at) latest = milestone;
        }
        return latest ? latest.nickname : null;
    }

    noteSeen(now = Date.now()) {
        if (!this.firstSeenAt) this.firstSeenAt = now;
        if (now > this.lastSeenAt) this.lastSeenAt = now;
    }

    /** Returns newly earned milestones (possibly empty). */
    addLifetimeTokens(delta, now = Date.now()) {
        const amount = nonNegativeNumber(delta);
        if (!amount) return [];
        this.lifetimeTokens += amount;
        return this._collectNewMilestones(now);
    }

    /** Returns newly earned milestones (possibly empty). */
    recordPush(now = Date.now()) {
        this.commitsPushed += 1;
        return this._collectNewMilestones(now);
    }

    /** Returns newly earned milestones (possibly empty). */
    recordSessionCompleted(now = Date.now(), sessionKey = null) {
        if (sessionKey) {
            const key = compactEventKey(sessionKey);
            const keys = this.extensions.biographyEvents.recentCompletedSessionKeys;
            if (keys.includes(key)) return [];
            keys.push(key);
            if (keys.length > RECENT_PUSH_KEY_LIMIT) keys.splice(0, keys.length - RECENT_PUSH_KEY_LIMIT);
        }
        this.sessionsCompleted += 1;
        return this._collectNewMilestones(now);
    }

    /** Returns newly earned milestones (possibly empty). */
    recordErrorRecovery(now = Date.now()) {
        this.errorsRecovered += 1;
        return this._collectNewMilestones(now);
    }

    /**
     * Mark this villager as the village founder (first-ever agent).
     * Idempotent; returns the founder milestone when newly added.
     */
    markFounder(now = Date.now()) {
        if (this.hasMilestone(FOUNDER_MILESTONE.id)) return [];
        const milestone = { ...FOUNDER_MILESTONE, at: nonNegativeNumber(now) || Date.now() };
        this.milestones.push(milestone);
        return [milestone];
    }

    _collectNewMilestones(now) {
        const earned = [];
        for (const track of MILESTONE_TRACKS) {
            const value = this[track.stat];
            for (const threshold of track.thresholds) {
                if (value < threshold) break;
                const id = `${track.stat}-${threshold}`;
                if (this.hasMilestone(id)) continue;
                const milestone = { id, kind: 'milestone', at: now, label: track.label(threshold) };
                this.milestones.push(milestone);
                earned.push(milestone);
            }
        }
        for (const track of NICKNAME_TRACKS) {
            if (this[track.stat] < track.threshold) continue;
            const id = `nickname-${track.stat}-${track.threshold}`;
            if (this.hasMilestone(id)) continue;
            const milestone = {
                id,
                kind: 'nickname',
                at: now,
                label: `Earned the nickname "${track.nickname}"`,
                nickname: track.nickname,
            };
            this.milestones.push(milestone);
            earned.push(milestone);
        }
        return earned;
    }
}
