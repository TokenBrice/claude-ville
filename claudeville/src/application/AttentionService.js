import { eventBus } from '../domain/events/DomainEvent.js';
import { EVENTS } from '../domain/events/eventNames.js';
import { actionableAgents, attentionQueue, isYourMove, waitAnchor } from '../domain/services/SignalLedger.js';
import { fnv1aHash } from '../domain/utils/ColorMath.js';
import { AgentStatus } from '../domain/value-objects/AgentStatus.js';
import { getActiveChronicleLog } from './ChronicleLog.js';

// The village is meant to be watched from the corner of the eye, which means
// the one thing it must be able to do is reach someone who is not looking at
// it. Everything here is that: the tab title, the favicon, a cue, and a way to
// get from "something needs you" to "I am looking at it" in one keystroke.

const BASE_TITLE = 'ClaudeVille - Agent Visualization';
const FAVICON_IDLE = 'favicon.svg';
const FAVICON_ALERT = 'favicon-alert.svg';
const DESKTOP_ALERTS_KEY = 'claudeville.alerts.desktop';

// A short tab switch is not an unattended session. One minute is long enough
// to represent a real absence while avoiding a digest for a quick glance at
// another window.
export const UNATTENDED_DIGEST_THRESHOLD_MS = 60_000;
const UNATTENDED_DIGEST_EVENT = EVENTS.ATTENTION_DIGEST;

// Acknowledgement (plan 3.3, SIG-2): selecting an agent that needs a person
// — by click, the `A` key or its desktop notification — tells the audio
// ladder the operator has seen it. Ack never clears the state itself.
const ATTENTION_ACKNOWLEDGED_EVENT = EVENTS.ATTENTION_ACKNOWLEDGED;
// The audio controller reports whether the village will ring its own bell
// for a hidden page; a desktop alert then stays silent (UX-13).
const AUDIO_BELL_STATE_EVENT = EVENTS.AUDIO_BELL_STATE;

const DIGEST_NAME_LIMIT = 3;
const DESKTOP_NOTIFICATION_MATCH_GRACE_MS = 5_000;

// UI-7 — desktop alerts coalesce the way Toast does: more than
// DESKTOP_BURST_MAX new waits inside DESKTOP_BURST_MS, or two in one pass (a
// boot, a reconnect), become one summary under its own tag. Keep the agent,
// kind, timestamp and a prompt fingerprint in sessionStorage so a reload
// never re-alerts a wait it already announced.
const DESKTOP_BURST_MS = 1000;
const DESKTOP_BURST_MAX = 2;
export const DESKTOP_SUMMARY_TAG = 'claudeville-attention-summary';
export const DESKTOP_ANNOUNCED_KEY = 'claudeville.alerts.announced';
const DESKTOP_ANNOUNCED_LIMIT = 256;

const REASON_TEXT = {
    question: 'asked you a question',
    approval: 'is waiting for approval',
    plan_review: 'wants you to review a plan',
};

function attentionLabel(agent) {
    if (agent?.status === AgentStatus.ERRORED) return 'hit an error';
    if (agent?.status === AgentStatus.RATE_LIMITED) return 'is rate limited';
    const reason = REASON_TEXT[agent?.waitReason];
    if (reason) return reason;
    return 'is waiting for you';
}

function attentionSummary(agents, now = Date.now()) {
    let oldestAwaitingSince = Infinity;
    for (const agent of agents) {
        const awaitingSince = Number(agent?.awaitingSince);
        if (!Number.isFinite(awaitingSince) || awaitingSince <= 0) continue;
        oldestAwaitingSince = Math.min(oldestAwaitingSince, awaitingSince);
    }

    return {
        waitingCount: agents.length,
        oldestWaitMs: oldestAwaitingSince === Infinity
            ? 0
            : Math.max(0, now - oldestAwaitingSince),
    };
}

function attentionEventKind(value) {
    const raw = value?.kind || value?.status;
    if (raw === AgentStatus.WAITING_ON_USER || raw === 'waiting') return 'waiting';
    if (raw === AgentStatus.ERRORED || raw === 'errored') return 'errored';
    if (raw === AgentStatus.RATE_LIMITED || raw === 'rate_limited') return 'rate_limited';
    return raw ? String(raw) : '';
}

function attentionNotificationKey(value) {
    const agentId = value?.agentId || value?.id;
    const kind = attentionEventKind(value);
    if (!agentId || !kind) return null;
    return `${agentId}\u0000${kind}`;
}

// A non-blocking question survives unrelated tools. AgentManager projects
// its presence into statusInputs and its timestamp into awaitingSince.
function hasOpenQuestion(agent) {
    return (!agent.waitReason || agent.waitReason === 'question')
        && (agent.openQuestion || agent.statusInputs?.openQuestion);
}

function announcementAnchor(agent) {
    if (hasOpenQuestion(agent)) return agent.openQuestion?.since || agent.awaitingSince || null;
    return agent.awaitingSince || agent.pendingSince || waitAnchor(agent);
}

function waitIdentity(agent) {
    if (hasOpenQuestion(agent)) return JSON.stringify(['openQuestion', announcementAnchor(agent)]);
    return JSON.stringify([agent.waitReason, agent.pendingTool || agent.lastTool,
        agent.promptDetail || agent.lastToolInput || '', announcementAnchor(agent)]);
}

// One wait, as a reload sees it again. An unknown anchor is never deduped:
// it cannot tell a standing wait from a new one.
function desktopAnnouncementKey(agent) {
    const kind = attentionEventKind(agent);
    const anchor = announcementAnchor(agent);
    if (!agent?.id || !kind || !(anchor > 0)) return null;
    const key = `${agent.id}|${kind}|${anchor}`;
    // Keep command and question text out of sessionStorage.
    return kind === 'waiting' ? `${key}|${fnv1aHash(waitIdentity(agent))}` : key;
}

function nowFrom(clock) {
    const value = Number(clock?.());
    return Number.isFinite(value) ? value : Date.now();
}

function digestItems(digest, field, urgentField) {
    const urgent = digest?.urgent?.[urgentField];
    if (Array.isArray(urgent)) return urgent;
    return Array.isArray(digest?.[field]) ? digest[field] : [];
}

function digestCount(digest, preferred, fallback) {
    const unresolvedValue = Number(digest?.unresolved?.[preferred]);
    if (Number.isFinite(unresolvedValue)) return Math.max(0, unresolvedValue);
    const value = Number(digest?.[preferred]);
    if (Number.isFinite(value)) return Math.max(0, value);
    const nestedValue = Number(digest?.routine?.[preferred]);
    if (Number.isFinite(nestedValue)) return Math.max(0, nestedValue);
    const fallbackValue = Number(digest?.[fallback]);
    return Number.isFinite(fallbackValue) ? Math.max(0, fallbackValue) : 0;
}

function displayNames(items) {
    const names = [];
    const seen = new Set();
    for (const item of items || []) {
        if (item?.desktopNotified) continue;
        const name = String(item?.agentName || '').trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
    }
    if (!names.length) return '';
    const visible = names.slice(0, DIGEST_NAME_LIMIT);
    return names.length > DIGEST_NAME_LIMIT
        ? `${visible.join(', ')} +${names.length - DIGEST_NAME_LIMIT}`
        : visible.join(', ');
}

function appendNames(text, items) {
    const names = displayNames(items);
    return names ? `${text} (${names})` : text;
}

/** Turn a Chronicle interval rollup into one short, priority-ordered line. */
export function formatUnattendedDigest(digest) {
    const waiting = digestItems(digest, 'waiting', 'waiting');
    const errors = digestItems(digest, 'errorAgents', 'errors');
    const rateLimits = digestItems(digest, 'rateLimitAgents', 'rateLimits');
    const waitingCount = digestCount(digest, 'waitingAgents', 'waits');
    const errorCount = digestCount(digest, 'errorAgentCount', 'errors');
    const rateLimitCount = digestCount(digest, 'rateLimitAgentCount', 'rateLimits');

    const sections = [];
    if (waitingCount > 0) {
        const label = waitingCount === 1 ? '1 agent needs attention' : `${waitingCount} agents need attention`;
        sections.push(appendNames(label, waiting));
    }
    if (errorCount > 0) {
        const label = errorCount === 1 ? '1 error' : `${errorCount} errors`;
        sections.push(appendNames(label, errors));
    }
    if (rateLimitCount > 0) {
        const label = rateLimitCount === 1 ? '1 rate limit' : `${rateLimitCount} rate limits`;
        sections.push(appendNames(label, rateLimits));
    }

    // The finished leads still waiting for a prompt are named; the Chronicle
    // also counts subagents and turns that were answered since.
    const completedAgents = digest?.completedAgents || [];
    const completed = Math.max(digestCount(digest, 'completed', 'routine'), completedAgents.length);
    const commits = digestCount(digest, 'commits', 'routine');
    const pushes = digestCount(digest, 'pushes', 'routine');
    const arrivals = digestCount(digest, 'arrivals', 'routine');
    const departures = digestCount(digest, 'departures', 'routine');
    const resolved = digestCount(digest, 'resolved', 'routine');
    if (completed > 0) {
        sections.push(appendNames(`${completed} ${completed === 1 ? 'completion' : 'completions'}`, completedAgents));
    }
    if (commits > 0) {
        let text = `${commits} ${commits === 1 ? 'commit' : 'commits'}`;
        const labels = (digest?.commitDetails || [])
            .map(item => String(item?.label || '').trim().slice(0, 72))
            .filter(Boolean)
            .slice(0, 2);
        if (labels.length) text += ` (${labels.join('; ')})`;
        sections.push(text);
    }
    if (pushes > 0) sections.push(`${pushes} ${pushes === 1 ? 'push' : 'pushes'}`);
    if (arrivals > 0) sections.push(`${arrivals} ${arrivals === 1 ? 'arrival' : 'arrivals'}`);
    if (departures > 0) sections.push(`${departures} ${departures === 1 ? 'departure' : 'departures'}`);
    if (resolved > 0) sections.push(`${resolved} ${resolved === 1 ? 'wait resolved' : 'waits resolved'}`);

    if (!sections.length) return '';
    return `While you were away: ${sections.join('; ')}.`;
}

export class AttentionService {
    constructor(world, {
        toast = null,
        document: doc = null,
        NotificationClass = null,
        chronicleLog = null,
        window: windowRef = null,
        sessionStorage: sessionStore = undefined,
        localStorage: localStore = undefined,
        now = () => Date.now(),
        unattendedDigestThresholdMs = UNATTENDED_DIGEST_THRESHOLD_MS,
    } = {}) {
        this.world = world;
        this.toast = toast;
        this.doc = doc || (typeof document !== 'undefined' ? document : null);
        this.window = windowRef || globalThis.window || null;
        this._clock = typeof now === 'function' ? now : () => Date.now();
        this.unattendedDigestThresholdMs = Number.isFinite(Number(unattendedDigestThresholdMs))
            ? Math.max(1, Number(unattendedDigestThresholdMs))
            : UNATTENDED_DIGEST_THRESHOLD_MS;
        this._chronicleLogExplicit = Boolean(chronicleLog);
        this.chronicleLog = chronicleLog || getActiveChronicleLog?.() || null;
        this.NotificationClass = NotificationClass
            || (typeof Notification !== 'undefined' ? Notification : null);
        try { this._local = localStore === undefined ? this.window?.localStorage ?? globalThis.localStorage : localStore; }
        catch { this._local = null; }
        this.desktopAlerts = this._readDesktopAlertsPref();

        this._known = new Set();       // agent ids currently needing a person
        this._waiting = new Map();     // agent id -> unanswered prompt identity
        this._notifications = new Map(); // agent id -> owned desktop notification
        this._pendingNotifications = new Map(); // agent id -> in-flight wake token
        this._pendingSummaryFlush = null; // in-flight summary wake token
        this._visited = new Set();     // ids visited in the current focusNext rotation
        this._faviconEl = null;
        this._destroyed = false;
        this._desktopAlertRequest = 0;
        this._desktopNotificationTimes = new Map();
        this._session = sessionStore !== undefined ? sessionStore : this._defaultSessionStorage();
        this._announced = this._readAnnounced();
        this._desktopBurst = null;      // { at, last, ids, collapsed }
        this._desktopSummary = null;    // { note, agentIds }
        this._raiseBatch = 0;
        this._awaySince = null;
        this._digestGeneration = 0;
        this._villageRings = false;

        this._onChronicleReady = (log) => {
            if (!this._chronicleLogExplicit && log?.readDigest) this.chronicleLog = log;
        };
        this._onChronicleStopped = (log) => {
            if (!this._chronicleLogExplicit && this.chronicleLog === log) this.chronicleLog = null;
        };
        eventBus.on(EVENTS.CHRONICLE_LOG_READY, this._onChronicleReady);
        eventBus.on(EVENTS.CHRONICLE_LOG_STOPPED, this._onChronicleStopped);

        this._onVisibilityChange = () => {
            if (this.doc?.visibilityState === 'hidden') this._markAway();
            else this._returnFromAway();
        };
        this._onWindowBlur = () => {
            if (this.doc?.visibilityState !== 'hidden') this._markAway();
        };
        this._onWindowFocus = () => {
            if (this.doc?.visibilityState !== 'hidden') this._returnFromAway();
        };
        this.doc?.addEventListener?.('visibilitychange', this._onVisibilityChange);
        this.window?.addEventListener?.('blur', this._onWindowBlur);
        this.window?.addEventListener?.('focus', this._onWindowFocus);
        if (this.doc?.visibilityState === 'hidden') this._markAway();

        this._onAgentSelected = (agent) => this._acknowledge(agent);
        eventBus.on(EVENTS.AGENT_SELECTED, this._onAgentSelected);
        this._onBellState = (state) => { this._villageRings = state?.rings === true; };
        eventBus.on(AUDIO_BELL_STATE_EVENT, this._onBellState);

        this._pendingBatchRefresh = false;
        this._onWorldChanged = () => {
            if (eventBus.isBatching) this._pendingBatchRefresh = true;
            else this.refresh();
        };
        this._unsubscribeBatchEnd = eventBus.onBatchEnd(() => {
            if (!this._pendingBatchRefresh) return;
            this._pendingBatchRefresh = false;
            this.refresh();
        });
        eventBus.on(EVENTS.AGENT_ADDED, this._onWorldChanged);
        eventBus.on(EVENTS.AGENT_UPDATED, this._onWorldChanged);
        eventBus.on(EVENTS.AGENT_REMOVED, this._onWorldChanged);
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        this._desktopAlertRequest++;
        this._digestGeneration++;
        eventBus.off(EVENTS.AGENT_ADDED, this._onWorldChanged);
        eventBus.off(EVENTS.AGENT_UPDATED, this._onWorldChanged);
        eventBus.off(EVENTS.AGENT_REMOVED, this._onWorldChanged);
        this._unsubscribeBatchEnd();
        eventBus.off(EVENTS.CHRONICLE_LOG_READY, this._onChronicleReady);
        eventBus.off(EVENTS.CHRONICLE_LOG_STOPPED, this._onChronicleStopped);
        eventBus.off(EVENTS.AGENT_SELECTED, this._onAgentSelected);
        eventBus.off(AUDIO_BELL_STATE_EVENT, this._onBellState);
        this.doc?.removeEventListener?.('visibilitychange', this._onVisibilityChange);
        this.window?.removeEventListener?.('blur', this._onWindowBlur);
        this.window?.removeEventListener?.('focus', this._onWindowFocus);
        this._closeAllNotifications();
        this._desktopNotificationTimes.clear();
        this._awaySince = null;
        this.chronicleLog = null;
        this._known.clear();
        this._waiting.clear();
        this._visited.clear();
        this._setTitle(0);
        this._setFavicon(false);
    }

    /** Agents needing a person, longest-waiting first. */
    list() {
        return actionableAgents(this.world);
    }

    refresh() {
        if (this._destroyed) return;
        const agents = this.list();
        const ids = new Set(agents.map(agent => agent.id));
        const summary = attentionSummary(agents, nowFrom(this._clock));
        for (const id of this._known) {
            if (!ids.has(id)) {
                this._desktopBurst?.ids.delete(id);
                this._closeNotification(id);
                this._dropFromDesktopSummary(id);
            }
        }

        const waiting = new Map(agents
            .filter(agent => attentionEventKind(agent) === 'waiting')
            .map(agent => [agent.id, waitIdentity(agent)]));
        const fresh = agents.filter(agent => !this._known.has(agent.id)
            || (waiting.has(agent.id) && this._waiting.has(agent.id)
                && waiting.get(agent.id) !== this._waiting.get(agent.id)));
        // An agent already flagged (error, rate limit) that now asks for an
        // answer raises again. No extra desktop alert: its wait is recorded as
        // announced, so a reload stays quiet too.
        const escalated = agents.filter(agent => (
            waiting.has(agent.id) && this._known.has(agent.id) && !this._waiting.has(agent.id)
        ));
        // The waits this pass could announce: two or more go straight to the
        // summary instead of showing a single alert and closing it.
        this._raiseBatch = fresh.filter(agent => !this._announcedBefore(agent)).length;
        for (const agent of fresh) {
            this._visited.delete(agent.id);
            this._raise(agent, summary);
        }
        this._raiseBatch = 0;
        for (const agent of escalated) {
            this._raise(agent, summary, { desktop: false });
            this._rememberAnnounced(agent);
        }
        this._flushDesktopSummary();
        this._known = ids;
        this._waiting = waiting;

        this._setTitle(agents.length);
        this._setFavicon(agents.length > 0);
    }

    _raise(agent, { waitingCount, oldestWaitMs } = attentionSummary([agent], nowFrom(this._clock)), { desktop = true } = {}) {
        const label = attentionLabel(agent);
        const payload = {
            agentId: agent.id,
            status: agent.status,
            label,
            agent,
            reason: agent.waitReason || agent.status || null,
            waitingCount,
            oldestWaitMs,
        };
        eventBus.emit(EVENTS.ATTENTION_RAISED, payload);
        this.toast?.show(`${agent.name} ${label}`, 'warning');
        if (desktop) this._notify(agent, label, { audioWake: payload.audioWake });
    }

    _acknowledge(agentOrId) {
        const agentId = agentOrId && typeof agentOrId === 'object' ? agentOrId.id : agentOrId;
        if (this._destroyed || agentId == null || !this._known.has(agentId)) return;
        eventBus.emit(ATTENTION_ACKNOWLEDGED_EVENT, { agentId });
    }

    _selectAgent(agentOrId) {
        const agent = agentOrId && typeof agentOrId === 'object'
            ? agentOrId
            : this.world?.agents?.get?.(agentOrId);
        if (agent) eventBus.emit(EVENTS.AGENT_SELECTED, agent);
        return agent;
    }

    /**
     * Select and follow the next agent needing attention, then the finished
     * leads whose next move is yours. Returns the agent it moved to, or null
     * when neither exists.
     */
    focusNext() {
        const agents = attentionQueue(this.world);
        // Indexes shift as villagers are answered. Visit the oldest remaining
        // member of this rotation even if the previous one just disappeared.
        const ids = new Set(agents.map(candidate => candidate.id));
        for (const id of this._visited) {
            if (!ids.has(id)) this._visited.delete(id);
        }
        let agent = agents.find(candidate => !this._visited.has(candidate.id));
        if (!agent) {
            this._visited.clear();
            if (!agents.length) return null;
            agent = agents[0];
        }
        this._visited.add(agent.id);
        this._selectAgent(agent);
        return agent;
    }

    _markAway() {
        if (this._awaySince !== null) return;
        this._awaySince = nowFrom(this._clock);
    }

    _returnFromAway() {
        if (this._awaySince === null) return;
        const since = this._awaySince;
        this._awaySince = null;
        const until = nowFrom(this._clock);
        const awayMs = Math.max(0, until - since);
        if (awayMs < this.unattendedDigestThresholdMs) return;
        void this._emitUnattendedDigest({ since, until, awayMs });
    }

    async _emitUnattendedDigest({ since, until, awayMs }) {
        const log = this.chronicleLog || getActiveChronicleLog?.();
        if (!log || typeof log.readDigest !== 'function') return;
        const generation = ++this._digestGeneration;
        try {
            const digest = await log.readDigest(since, until);
            if (this._destroyed || generation !== this._digestGeneration) return;
            // A return/focus event can race with a second hide. Do not place a
            // stale digest into a tab that is no longer visible.
            if (this.doc?.visibilityState === 'hidden') return;
            const summary = this._decorateDigest(digest, since, until);
            const message = formatUnattendedDigest(summary);
            if (!message) return;

            const payload = {
                kind: 'unattended-digest',
                message,
                type: summary.hasUrgent ? 'warning' : 'info',
                since,
                until,
                awayMs,
                summary,
            };
            // Toast renders the event; showing it here too doubled the notice.
            eventBus.emit(UNATTENDED_DIGEST_EVENT, payload);
        } catch {
            // A missing/closed Chronicle must never interfere with attention.
        }
    }

    _decorateDigest(digest, since, until) {
        const waitingCount = digestCount(digest, 'waitingAgents', 'waits');
        const errorCount = digestCount(digest, 'errorAgentCount', 'errors');
        const rateLimitCount = digestCount(digest, 'rateLimitAgentCount', 'rateLimits');
        // Chronicle supplies these as net state counts. Do not decorate stale
        // entry arrays when a condition was resolved later in the interval.
        const waiting = waitingCount > 0
            ? digestItems(digest, 'waiting', 'waiting')
                .map(item => this._decorateDigestItem(item, since, until))
            : [];
        const errors = errorCount > 0
            ? digestItems(digest, 'errorAgents', 'errors')
                .map(item => this._decorateDigestItem(item, since, until))
            : [];
        const rateLimits = rateLimitCount > 0
            ? digestItems(digest, 'rateLimitAgents', 'rateLimits')
                .map(item => this._decorateDigestItem(item, since, until))
            : [];
        const completedAgents = Array.from(this.world?.agents?.values?.() || [])
            .filter(agent => isYourMove(agent) && waitAnchor(agent) >= since && waitAnchor(agent) <= until)
            .sort((a, b) => waitAnchor(a) - waitAnchor(b))
            .map(agent => ({ agentId: agent.id, agentName: agent.name }));
        const desktopNotifiedCount = [...waiting, ...errors, ...rateLimits]
            .filter(item => item.desktopNotified).length;
        const hasUrgent = waitingCount > 0 || errorCount > 0 || rateLimitCount > 0;
        return {
            ...(digest || {}),
            waiting,
            errorAgents: errors,
            rateLimitAgents: rateLimits,
            completedAgents,
            waitingAgents: waitingCount,
            errorAgentCount: errorCount,
            rateLimitAgentCount: rateLimitCount,
            unresolved: {
                ...(digest?.unresolved || {}),
                waitingAgents: waitingCount,
                errorAgentCount: errorCount,
                rateLimitAgentCount: rateLimitCount,
            },
            urgent: { waiting, errors, rateLimits },
            hasUrgent,
            desktopNotifiedCount,
        };
    }

    _decorateDigestItem(item, since, until) {
        return {
            ...(item || {}),
            desktopNotified: this._wasDesktopNotified(item, since, until),
        };
    }

    _wasDesktopNotified(event, since, until) {
        const key = attentionNotificationKey(event);
        if (!key) return false;
        const sentAt = this._desktopNotificationTimes.get(key);
        if (!Number.isFinite(sentAt)) return false;
        return sentAt >= since - DESKTOP_NOTIFICATION_MATCH_GRACE_MS
            && sentAt <= until + DESKTOP_NOTIFICATION_MATCH_GRACE_MS;
    }

    // ─── Desktop notifications (opt-in, user gesture only) ───────────────

    get desktopAlertsAvailable() {
        return !!this.NotificationClass;
    }

    /**
     * Toggle desktop notifications. Must be called from a user gesture —
     * browsers reject permission prompts otherwise, and asking unbidden is
     * exactly the kind of nagging this app is supposed to avoid.
     */
    async setDesktopAlerts(enabled) {
        const request = ++this._desktopAlertRequest;
        if (!enabled) {
            this.desktopAlerts = false;
            this._writeDesktopAlertsPref(false);
            this._closeAllNotifications();
            return false;
        }
        if (!this.desktopAlertsAvailable) {
            this.desktopAlerts = false;
            this._writeDesktopAlertsPref(false);
            this._closeAllNotifications();
            return false;
        }
        let permission = this.NotificationClass.permission;
        if (permission === 'default') {
            try {
                permission = await this.NotificationClass.requestPermission();
            } catch {
                permission = 'denied';
            }
        }
        if (this._destroyed || request !== this._desktopAlertRequest) return false;
        this.desktopAlerts = permission === 'granted';
        this._writeDesktopAlertsPref(this.desktopAlerts);
        if (!this.desktopAlerts) this._closeAllNotifications();
        return this.desktopAlerts;
    }

    _notify(agent, label, { audioWake = null } = {}) {
        if (this._destroyed || !this.desktopAlerts || !this.desktopAlertsAvailable) return;
        if (this.NotificationClass.permission !== 'granted') return;
        // Only speak up when nobody is looking at the village.
        if (this.doc && this.doc.visibilityState === 'visible') return;
        // A wait this tab session already announced stays announced (UI-7).
        if (this._announcedBefore(agent)) return false;
        const burst = this._desktopBurstFor(nowFrom(this._clock));
        const collapse = burst.collapsed
            || this._raiseBatch > 1
            || burst.ids.size + 1 > DESKTOP_BURST_MAX;
        if (collapse) return this._foldIntoDesktopSummary(burst, agent, audioWake);
        if (audioWake && typeof audioWake.then === 'function') {
            burst.ids.add(agent.id);
            this._showDesktopNotificationAfterWake(agent, label, audioWake, burst);
            return true;
        }
        if (!this._showDesktopNotification(agent, label)) return false;
        burst.ids.add(agent.id);
        this._rememberDesktopNotification(agent);
        this._rememberAnnounced(agent);
        return true;
    }

    _showDesktopNotificationAfterWake(agent, label, audioWake, burst) {
        const agentId = agent.id;
        const token = {};
        this._pendingNotifications.set(agentId, token);
        void Promise.resolve(audioWake)
            .catch(() => false)
            .then((woke) => {
                if (this._pendingNotifications.get(agentId) !== token) return;
                this._pendingNotifications.delete(agentId);
                if (
                    this._destroyed
                    || !this.desktopAlerts
                    || !this.desktopAlertsAvailable
                    || this.NotificationClass.permission !== 'granted'
                    || this.doc?.visibilityState === 'visible'
                    || this._announcedBefore(agent)
                    || this._desktopSummary?.agentIds.has(agentId)
                ) {
                    burst?.ids.delete(agentId);
                    return;
                }
                // Wait for the bounded hidden-tab wake before constructing the OS
                // alert: if Web Audio failed to wake, let the OS sound ring.
                if (!this._showDesktopNotification(agent, label, { silent: Boolean(woke) })) {
                    burst?.ids.delete(agentId);
                    return;
                }
                this._rememberDesktopNotification(agent);
                this._rememberAnnounced(agent);
            });
    }

    // The burst opens at its first alert and lasts DESKTOP_BURST_MS; once
    // summarised, alerts within DESKTOP_BURST_MS of the last keep folding in.
    _desktopBurstFor(now) {
        const burst = this._desktopBurst;
        if (burst && (now - burst.at <= DESKTOP_BURST_MS || (burst.collapsed && now - burst.last <= DESKTOP_BURST_MS))) {
            burst.last = now;
            return burst;
        }
        this._desktopBurst = { at: now, last: now, ids: new Set(), collapsed: false };
        return this._desktopBurst;
    }

    // One summary under its own tag. The burst's single alerts fold into it,
    // and agents of an earlier summary that still wait stay counted, so the
    // replacement (same tag, so the OS swaps it in place) never undercounts.
    // Inside a refresh pass the summary is shown once, at the pass's end.
    _foldIntoDesktopSummary(burst, agent, audioWake = null) {
        const summary = this._desktopSummary || {
            note: null, agentIds: new Set(), pending: new Set(), pendingWakes: [], dirty: false,
        };
        if (!burst.collapsed) {
            for (const id of burst.ids) {
                summary.agentIds.add(id);
                this._pendingNotifications.delete(id);
            }
            burst.collapsed = true;
        }
        summary.agentIds.add(agent.id);
        summary.pending.add(agent.id);
        if (audioWake && typeof audioWake.then === 'function') {
            summary.pendingWakes.push(audioWake);
        }
        summary.dirty = true;
        this._desktopSummary = summary;
        return this._raiseBatch > 1 ? true : this._flushDesktopSummary();
    }

    _flushDesktopSummary() {
        const summary = this._desktopSummary;
        if (!summary?.dirty) return true;
        if (this.doc?.visibilityState === 'visible') return false;
        if (summary.pendingWakes?.length) {
            const wakes = summary.pendingWakes.splice(0);
            const token = {};
            this._pendingSummaryFlush = token;
            void Promise.all(wakes.map(wake => Promise.resolve(wake).catch(() => false)))
                .then((results) => {
                    if (this._pendingSummaryFlush !== token) return;
                    this._pendingSummaryFlush = null;
                    if (this._destroyed || !this.desktopAlerts || !this.desktopAlertsAvailable) return;
                    if (this.NotificationClass.permission !== 'granted') return;
                    if (this._desktopSummary !== summary || !summary.dirty || !summary.agentIds.size) return;
                    this._dispatchDesktopSummary(summary, { silent: results.some(Boolean) });
                });
            return true;
        }
        return this._dispatchDesktopSummary(summary, { silent: this._villageRings });
    }

    _dispatchDesktopSummary(summary, { silent = this._villageRings } = {}) {
        if (this.doc?.visibilityState === 'visible') return false;
        const members = [...summary.agentIds]
            .map(id => this.world?.agents?.get?.(id))
            .filter(Boolean);
        const { oldestWaitMs } = attentionSummary(members, nowFrom(this._clock));
        const minutes = oldestWaitMs > 0 ? Math.max(1, Math.round(oldestWaitMs / 60_000)) : 0;
        const previous = summary.note;
        try {
            const note = new this.NotificationClass(`${summary.agentIds.size} agents need you`, {
                body: minutes ? `oldest ${minutes} min` : 'ClaudeVille',
                tag: DESKTOP_SUMMARY_TAG,
                icon: FAVICON_ALERT,
                silent,
            });
            if (previous) {
                previous.onclick = null;
                previous.onclose = null;
            }
            summary.note = note;
            summary.dirty = false;
            for (const member of members) {
                this._closeNotification(member.id);
                if (summary.pending.has(member.id)) {
                    this._rememberDesktopNotification(member);
                    this._rememberAnnounced(member);
                }
            }
            summary.pending.clear();
            note.onclose = () => {
                if (this._desktopSummary?.note === note) this._desktopSummary = null;
            };
            note.onclick = () => {
                try { this.window?.focus?.(); } catch { /* no-op */ }
                this._selectAgent(this.list()[0]);
                this._closeDesktopSummary();
            };
            return true;
        } catch { /* notifications are best effort */ }
        return false;
    }

    // A cleared agent leaves the summary; the last one out closes it. A
    // partial clear never re-issues the summary (that would alert again).
    _dropFromDesktopSummary(agentId) {
        const summary = this._desktopSummary;
        summary?.pending.delete(agentId);
        if (!summary?.agentIds.delete(agentId) || summary.agentIds.size > 0) return;
        this._closeDesktopSummary();
    }

    _closeDesktopSummary() {
        this._pendingSummaryFlush = null;
        const summary = this._desktopSummary;
        this._desktopSummary = null;
        if (!summary?.note) return;
        summary.note.onclick = null;
        summary.note.onclose = null;
        try { summary.note.close(); } catch { /* notifications are best effort */ }
    }

    _showDesktopNotification(agent, label, { silent = this._villageRings } = {}) {
        const agentId = agent.id;
        this._closeNotification(agentId);
        try {
            const note = new this.NotificationClass(`${agent.name} ${label}`, {
                body: agent.projectPath || 'ClaudeVille',
                tag: `claudeville-${agentId}`,
                icon: FAVICON_ALERT,
                // The village's own bell carries the sound; the alert stays quiet.
                silent,
            });
            this._notifications.set(agentId, note);
            note.onclose = () => {
                if (this._notifications.get(agentId) === note) {
                    this._notifications.delete(agentId);
                }
            };
            note.onclick = () => {
                try { this.window?.focus?.(); } catch { /* no-op */ }
                this._selectAgent(agentId);
                this._closeNotification(agentId);
            };
            return true;
        } catch { /* notifications are best effort */ }
        return false;
    }

    _defaultSessionStorage() {
        try { return this.window?.sessionStorage ?? null; } catch { return null; }
    }

    _readAnnounced() {
        try {
            const keys = JSON.parse(this._session?.getItem?.(DESKTOP_ANNOUNCED_KEY) || '[]');
            return new Set(Array.isArray(keys) ? keys.map(String).slice(-DESKTOP_ANNOUNCED_LIMIT) : []);
        } catch {
            return new Set();
        }
    }

    _announcedBefore(agent) {
        const key = desktopAnnouncementKey(agent);
        return key !== null && this._announced.has(key);
    }

    _rememberAnnounced(agent) {
        const key = desktopAnnouncementKey(agent);
        if (key === null) return;
        this._announced.delete(key);
        this._announced.add(key);
        while (this._announced.size > DESKTOP_ANNOUNCED_LIMIT) {
            this._announced.delete(this._announced.values().next().value);
        }
        try {
            this._session?.setItem?.(DESKTOP_ANNOUNCED_KEY, JSON.stringify([...this._announced]));
        } catch { /* best effort: without storage a reload may alert again */ }
    }

    _rememberDesktopNotification(agent) {
        const key = attentionNotificationKey(agent);
        if (!key) return;
        this._desktopNotificationTimes.set(key, nowFrom(this._clock));
        while (this._desktopNotificationTimes.size > 256) {
            this._desktopNotificationTimes.delete(this._desktopNotificationTimes.keys().next().value);
        }
    }

    _closeNotification(agentId) {
        this._pendingNotifications.delete(agentId);
        const note = this._notifications.get(agentId);
        if (!note) return;
        this._notifications.delete(agentId);
        note.onclick = null;
        note.onclose = null;
        try { note.close(); } catch { /* notifications are best effort */ }
    }

    _closeAllNotifications() {
        this._pendingNotifications.clear();
        for (const agentId of [...this._notifications.keys()]) {
            this._closeNotification(agentId);
        }
        this._closeDesktopSummary();
    }

    _readDesktopAlertsPref() {
        try { return this._local?.getItem(DESKTOP_ALERTS_KEY) === '1'; } catch { return false; }
    }

    _writeDesktopAlertsPref(value) {
        try { this._local?.setItem(DESKTOP_ALERTS_KEY, value ? '1' : '0'); } catch { /* no-op */ }
    }

    // ─── Tab marks ───────────────────────────────────────────────────────

    _setTitle(count) {
        const next = count > 0 ? `(${count}) ${BASE_TITLE}` : BASE_TITLE;
        if (this.doc && this.doc.title !== next) this.doc.title = next;
    }

    _setFavicon(alert) {
        if (!this.doc) return;
        if (!this._faviconEl) this._faviconEl = this.doc.querySelector('link[rel="icon"]');
        if (!this._faviconEl) return;
        const href = alert ? FAVICON_ALERT : FAVICON_IDLE;
        if (this._faviconEl.getAttribute('href') === href) return;
        this._faviconEl.setAttribute('href', href);
    }
}
