import { eventBus } from '../../domain/events/DomainEvent.js';
import { publishReservedRect } from './ReservedRects.js';
import { CAPTION_SETTINGS, readCaptionSetting, readStoredSoundEnabled } from './SoundSettings.js';
import { INVITE_MAX_SHOW_MS, SOUND_INVITE_COPY, SOUND_START_COPY, SoundInvite } from './SoundInvite.js';

const MAX_TOASTS = 5;
const AUTO_DISMISS_MS = 3000;
const MAX_CUE_CAPTIONS = 3;
const ROUTINE_CUE_DISMISS_MS = 4800;
const PRIMARY_CUE_DISMISS_MS = 8000;
const CUE_CONTEXT_MAX_AGE_MS = 1500;
// A sound status (the M key) is a glance, not news.
const SOUND_STATUS_DISMISS_MS = 1500;
const ATTENTION_NOTICE_GRACE_MS = 1500;
// More than ATTENTION_BURST_MAX notices inside one window (a boot or a
// reconnect that finds the village already waiting) fold into one summary.
const ATTENTION_BURST_MS = 1000;
const ATTENTION_BURST_MAX = 2;
// A burst summary says who and why up to three lines of a 360 px notice.
const BURST_DETAIL_MAX_CHARS = 150;
const BURST_NAME_LIMIT = 3;
const PRIMARY_CUES = new Set(['distress', 'limit', 'summons', 'reminder']);
// The cues a direct attention notice for the same agent folds into.
const ATTENTION_CUES = new Set(['distress', 'limit', 'summons']);
// A newer caption of these kinds replaces the older one instead of counting
// it: the village-wide reminder restates the current wait.
const SUPERSEDING_CUES = new Set(['reminder']);

// Every cue kind by stratum (S1). The caption setting (3.8, S6) chooses the
// strata: signals always caption; events (outcomes and routine) follow the
// setting; scenery captions only what can be heard. The return digest is
// sound-only: the `attention:digest` notice is its one caption.
const CUE_STRATUM = Object.freeze({
    summons: 'signal',
    distress: 'signal',
    limit: 'signal',
    reminder: 'signal',
    answered: 'signal',
    turnDone: 'event',
    subagentReturn: 'event',
    toolFailed: 'event',
    commit: 'event',
    mended: 'event',
    push: 'event',
    release: 'event',
    pushFailed: 'event',
    dispatch: 'event',
    arrival: 'event',
    departure: 'event',
    recovery: 'event',
    council: 'event',
    aggregate: 'event',
    hourBell: 'scenery',
    aurora: 'scenery',
    linkLost: 'scenery',
    linkRestored: 'scenery',
    digest: 'soundOnly',
});

export function cueStratum(kind) {
    return CUE_STRATUM[kind] || 'event';
}

// Pure caption policy: caption setting × sound on/off × cue → shown?
// `auto` is signals only whether sound is off or on; events opt in through
// `events` or `all`; scenery needs `all` and sound on.
export function cueCaptionShown(payload, { setting = 'auto', soundOn = false } = {}) {
    if (!payload || typeof payload !== 'object' || payload.soundOnly === true) return false;
    const choice = CAPTION_SETTINGS.includes(setting) ? setting : 'auto';
    switch (cueStratum(cleanLabel(payload.kind))) {
        case 'signal': return true;
        case 'event': return choice === 'events' || choice === 'all';
        case 'scenery': return choice === 'all' && Boolean(soundOn);
        default: return false;
    }
}

// Agent-scoped cues: `<name> <action>`.
const AGENT_CUE_ACTIONS = Object.freeze({
    arrival: 'arrived',
    departure: 'departed',
    distress: 'hit an error',
    limit: 'is rate limited',
    recovery: 'recovered',
    summons: 'needs you',
    answered: 'was answered',
});

const CUE_TYPES = Object.freeze({
    arrival: 'info',
    departure: 'info',
    distress: 'error',
    limit: 'warning',
    recovery: 'success',
    summons: 'warning',
    reminder: 'warning',
    answered: 'success',
    turnDone: 'info',
    subagentReturn: 'info',
    dispatch: 'info',
    toolFailed: 'warning',
    pushFailed: 'warning',
    commit: 'success',
    mended: 'success',
    push: 'success',
    release: 'success',
    council: 'warning',
    hourBell: 'warning',
    linkLost: 'warning',
    linkRestored: 'success',
});

// 9.5 / one ask, one frame: a notice about an ask wears the frame kit's attn
// slice in its family hue (frame-kit.css), like the call card and the lit
// slot, instead of a coloured left rail. Keyed by status, cue kind or family.
const ATTENTION_FRAME = Object.freeze({
    waiting_on_user: 'cv-frame--attn',
    errored: 'cv-frame--attn-error',
    rate_limited: 'cv-frame--attn-limit',
    summons: 'cv-frame--attn',
    distress: 'cv-frame--attn-error',
    limit: 'cv-frame--attn-limit',
    needsYou: 'cv-frame--attn',
    errors: 'cv-frame--attn-error',
    quota: 'cv-frame--attn-limit',
});

// Reminders restate the village's oldest wait by its family (SIG-2).
const REMINDER_GROUP_COPY = Object.freeze({
    needsYou: 'waiting',
    errors: 'with errors',
    quota: 'rate limited',
});
const REMINDER_ONE_COPY = Object.freeze({
    needsYou: 'still needs you',
    errors: 'still has an error',
    quota: 'is still rate limited',
});

const ATTENTION_REASON_COPY = Object.freeze({
    question: 'asked you a question',
    approval: 'is waiting for approval',
    plan_review: 'wants you to review a plan',
    errored: 'hit an error',
    rate_limited: 'is rate limited',
});

function cleanLabel(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/\s+/g, ' ').trim().slice(0, 96);
}

// Cue captions are a few words; a digest summarises a whole absence and needs
// more room than cleanLabel's 96-character cue budget allows.
function cleanDigestMessage(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/\s+/g, ' ').trim().slice(0, 280);
}

function labelAlreadyDescribesCue(label) {
    return /\b(arrived|departed|left|needs|waiting|distress|recovered|answered|gathering|rang|ringing|reached|error|rate[- ]limited)\b/i.test(label);
}

function labelIsPredicate(label) {
    return /^(?:is|has|was|hit|reached)\b/i.test(label);
}

// An exact count (aggregates, dispatch fans); a missing count is one.
function cueCount(payload) {
    const count = Math.floor(Number(payload?.count));
    return Number.isFinite(count) && count > 0 ? count : 1;
}

function reminderCaption(payload, name) {
    const count = cueCount(payload);
    const family = cleanLabel(payload.family);
    const oldestMs = Number(payload.oldestMs);
    const minutes = Number.isFinite(oldestMs) && oldestMs > 0 ? Math.max(1, Math.round(oldestMs / 60_000)) : 0;
    if (count > 1) {
        const age = minutes ? ` · oldest ${minutes} min` : '';
        return `${count} ${REMINDER_GROUP_COPY[family] || REMINDER_GROUP_COPY.needsYou}${age}`;
    }
    const age = minutes ? ` · ${minutes} min` : '';
    return `${name || 'An agent'} ${REMINDER_ONE_COPY[family] || REMINDER_ONE_COPY.needsYou}${age}`;
}

// 0–23 → the tower's 12-hour count ("3 o'clock"); anything else → no hour.
function hourBellCaption(payload) {
    const hour = Number(payload.hour);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return 'Hour bell';
    return `Hour bell · ${hour % 12 || 12} o'clock`;
}

function councilCaption(payload) {
    const team = cleanLabel(payload.teamName);
    const size = Math.floor(Number(payload.teamSize));
    const members = Number.isFinite(size) && size > 0 ? ` (${size})` : '';
    return `${team || 'A team'} gathered${members}`;
}

// Cues whose caption states a fact beyond the agent's name: counts, repos,
// versions, the hour. `name` is the agent's display name, or '' when the cue
// names none.
const FACT_CUE_COPY = Object.freeze({
    reminder: reminderCaption,
    turnDone: (payload, name) => (cueCount(payload) > 1
        ? `${cueCount(payload)} turns finished`
        : `${name || 'An agent'} finished a turn`),
    subagentReturn: (payload, name) => (cueCount(payload) > 1
        ? `${cueCount(payload)} sub-agents returned`
        : (name ? `A sub-agent returned to ${name}` : 'A sub-agent returned')),
    toolFailed: (payload, name) => (cueCount(payload) > 1
        ? `${cueCount(payload)} commands failed`
        : (name ? `${name}: a command failed` : 'A command failed')),
    commit: (payload, name) => {
        const repo = cleanLabel(payload.repo);
        const into = repo ? ` to ${repo}` : '';
        return cueCount(payload) > 1
            ? `${cueCount(payload)} commits${into}`
            : `${name || 'An agent'} committed${into}`;
    },
    // EF-5 — the Chronicle's words for a mend.
    mended: (payload, name) => (cueCount(payload) > 1
        ? `${cueCount(payload)} failing commands mended`
        : `${name || 'An agent'} mended a failing command`),
    push: (payload, name) => {
        const repo = cleanLabel(payload.repo);
        return cueCount(payload) > 1
            ? `${cueCount(payload)} pushes${repo ? ` to ${repo}` : ''}`
            : `${name || 'An agent'} pushed${repo ? ` ${repo}` : ''}`;
    },
    release: (payload) => {
        const version = cleanLabel(payload.version);
        const repo = cleanLabel(payload.repo);
        return `${version || repo || 'A release'} released`;
    },
    pushFailed: (payload, name) => (name ? `${name}: git push failed` : 'Git push failed'),
    dispatch: (payload, name) => {
        const count = cueCount(payload);
        return `${name || 'An agent'} dispatched ${count === 1 ? 'a sub-agent' : `${count} sub-agents`}`;
    },
    council: councilCaption,
    hourBell: hourBellCaption,
    aurora: () => 'Village milestone reached',
    linkLost: () => 'Live feed lost',
    linkRestored: () => 'Live feed restored',
});

function attentionAgentId(payload) {
    const value = payload?.agentId ?? payload?.agent?.id;
    return value == null ? '' : cleanLabel(String(value));
}

function attentionNotice(payload, observedAgentLabel = '') {
    if (!payload || typeof payload !== 'object') return '';
    const name = cleanLabel(
        payload.agent?.name
        || payload.agent?.displayName
        || observedAgentLabel,
    );
    const label = cleanLabel(
        payload.label
        || ATTENTION_REASON_COPY[cleanLabel(payload.reason)]
        || ATTENTION_REASON_COPY[cleanLabel(payload.status)]
        || 'needs your attention',
    );
    if (!name) return labelIsPredicate(label) ? `An agent ${label}` : label;
    if (label.toLowerCase().startsWith(`${name.toLowerCase()} `)) return label;
    return `${name} ${label}`;
}

function isAttentionNotice(message) {
    return /\b(?:needs you|needs attention|asked you|waiting for you|waiting for approval|wants you|hit an error|rate[- ]limited)\b/i.test(message);
}

function attentionMessageSpecificity(message) {
    const text = cleanLabel(message);
    if (/\b(?:asked you|waiting for approval|review a plan|hit an error|rate[- ]limited)\b/i.test(text)) return 2;
    if (/\b(?:needs you|needs attention|waiting for you|wants you)\b/i.test(text)) return 1;
    return 0;
}

// Agent-scoped producers may send either a display name or a short reason.
// Prefer the locally observed name when available, while accepting complete
// producer copy without doubling its verb ("Aurora needs you needs you").
// A ceremony that absorbed routine parts keeps their count ("· 5 arrivals").
export function formatCueCaption(payload, observedAgentLabel = '') {
    const message = cueMessage(payload, observedAgentLabel);
    const parts = cleanLabel(payload?.replaces?.parts);
    return message && parts ? `${message} · ${parts}` : message;
}

function cueMessage(payload, observedAgentLabel) {
    if (!payload || typeof payload !== 'object') return '';
    const kind = cleanLabel(payload.kind);
    const label = cleanLabel(payload.label);
    const observedName = cleanLabel(observedAgentLabel);

    if (observedName && kind === 'summons' && labelIsPredicate(label)) {
        return `${observedName} ${label}`;
    }

    const action = AGENT_CUE_ACTIONS[kind];
    if (action) {
        const producerSuppliedCopy = label && labelAlreadyDescribesCue(label);
        if (observedName) return `${observedName} ${action}`;
        if (producerSuppliedCopy) {
            return labelIsPredicate(label) ? `An agent ${label}` : label;
        }
        return `${label || 'An agent'} ${action}`;
    }
    const fact = FACT_CUE_COPY[kind];
    if (fact) {
        // The label names the agent only on an agent-scoped cue; a bare kind
        // is the cue kit's fallback, not a name.
        const labelName = payload.agentId != null && label !== kind ? label : '';
        return fact(payload, observedName || labelName);
    }
    return label || '';
}

// One caption key for both showing a cue and finding the caption a ceremony
// replaces: the agent when the cue names one, else the caption text.
function cueCaptionKey(kind, agentId, message) {
    return `${kind}:${agentId || message}`;
}

export class Toast {
    constructor({
        eventTarget = eventBus,
        documentRef = globalThis.document,
        storage = globalThis.window?.localStorage,
        invite = new SoundInvite({ storage }),
        uptimeMs = () => globalThis.performance?.now?.() ?? 0,
    } = {}) {
        this.documentRef = documentRef;
        // The caption setting and the sound switch are read per cue, so a SET
        // change applies to the next caption with no event of its own.
        this._storage = storage;
        // 7.5: the one-time offer of Signals rides the first eligible notice.
        this._invite = invite;
        this._uptimeMs = uptimeMs;
        this.container = documentRef?.getElementById?.('toastContainer') || null;
        this.toasts = [];
        this._destroyed = false;
        this._eventTarget = eventTarget;
        this._agentLabels = new Map();
        this._recentCueContext = new Map();
        this._attentionBurst = null;
        this._eventUnsubscribes = [];
        const on = (event, handler) => {
            const unsubscribe = eventTarget?.on?.(event, handler);
            if (typeof unsubscribe === 'function') this._eventUnsubscribes.push(unsubscribe);
        };
        on('agent:added', agent => {
            this._rememberAgentLabel(agent);
            this._retireDigestOnPrompt(agent);
        });
        on('agent:updated', agent => {
            this._rememberAgentLabel(agent);
            this._retireDigestOnPrompt(agent);
        });
        // Keep the last label after removal so the ensuing departure cue can
        // still name its agent; the bounded cache prevents unbounded history.
        on('agent:removed', agent => this._rememberAgentLabel(agent));
        // AttentionService emits this before calling toast.show(). Claim the
        // specific event once here so the subsequent direct notice and the
        // summons caption share one live-region entry.
        on('attention:raised', payload => {
            this.showAttention(payload);
        });
        // Lifecycle audio is emitted synchronously from village scenes. Keep a
        // very short-lived context bridge for producers that use the contract's
        // nullable agentId and generic fallback label.
        on('village:scene', scene => this._rememberCueContext(scene));
        on('audio:cue-played', (payload) => {
            this.showCue(payload);
        });
        // The unattended digest reports what happened while the operator was away.
        // It is pre-composed by AttentionService; render it as a persistent primary
        // notice so it survives the cue traffic that arrives on return.
        on('attention:digest', (payload) => {
            this.showDigest(payload);
        });
        // The one-time D5 reset of stored sound levels (plan 1.2) says so once;
        // SoundSettings owns the copy; the controller emits it only when
        // stored levels were actually replaced.
        on('audio:recalibrated', (payload) => {
            this.showNotice(payload?.message);
        });
        // UX-9: the M key says what it did ("Sound off", "Sound on · Village").
        on('sound:status', (payload) => {
            this.showStatus(payload?.message);
        });
        // XP-5: the P key's one static confirmation ("Postcard saved · …").
        on('postcard:status', (payload) => {
            this.showStatus(payload?.message, { still: true });
        });
        // SND-2: the sound state the armed offer reads; a sound that starts
        // by any route retires an offer still showing.
        this._soundState = null;
        this._soundNeedsGesture = true;
        on('audio:sound-state', (view) => {
            this._soundState = view?.soundState ?? null;
            this._soundNeedsGesture = view?.needsGesture !== false;
            if (this._soundState !== 'armed') {
                for (const entry of this.toasts.filter(entry => entry.invite?.start)) this._closeInvite(entry);
            }
        });
        on('chronicle:read-failed', payload => {
            this.show(payload?.message || 'Could not load the Chronicle day.', 'warning', { scope: 'modal' });
        });
        on('chronicle:export-failed', payload => {
            this.show(payload?.message || 'Could not export the Chronicle.', 'warning', { scope: 'modal' });
        });
    }

    show(message, type = 'info', { dismissMs = AUTO_DISMISS_MS, scope = '' } = {}) {
        if (this._destroyed || !this.container) return;

        const cleanMessage = cleanLabel(message);
        const collapsed = this._collapseDirectAttention(cleanMessage, type);
        if (collapsed) return collapsed;

        const attention = isAttentionNotice(cleanMessage) && (type === 'warning' || type === 'error');
        const agentId = isAttentionNotice(cleanMessage) ? this._agentIdForMessage(cleanMessage) : '';
        return this._show(message, type, {
            dismissMs,
            scope,
            primary: dismissMs === null,
            attentionAgentId: agentId,
            attentionExpectedMessages: agentId ? [cleanMessage] : [],
            frame: attention ? (type === 'error' ? ATTENTION_FRAME.errored : ATTENTION_FRAME.waiting_on_user) : '',
        });
    }

    showAttention(payload) {
        if (this._destroyed || !this.container) return;
        const agentId = attentionAgentId(payload);
        const observedName = this._agentLabels.get(agentId) || '';
        if (payload?.agent) this._rememberAgentLabel(payload.agent);
        const message = attentionNotice(payload, observedName);
        if (!message) return;
        const eventKey = `${agentId}:${cleanLabel(payload?.reason || payload?.status || payload?.label)}`;
        const existing = [...this.toasts]
            .reverse()
            .find(entry => entry.attentionAgentId === agentId && entry.attentionEventKey === eventKey);
        if (existing) {
            this._preferMessage(existing, message);
            this._offerInvite(existing, payload);
            return existing;
        }
        const burst = this._attentionBurstFor(Date.now());
        if (burst.summary && this.toasts.includes(burst.summary)) {
            this._absorbIntoSummary(burst, agentId, message, payload);
            return burst.summary;
        }
        const entry = this._show(message, 'warning', {
            dismissMs: PRIMARY_CUE_DISMISS_MS,
            cueKey: `attention:${eventKey}`,
            cueKind: 'attention',
            primary: true,
            attentionAgentId: agentId,
            attentionEventKey: eventKey,
            attentionExpectedMessages: [message],
            frame: ATTENTION_FRAME[cleanLabel(payload?.status)] || ATTENTION_FRAME.waiting_on_user,
        });
        if (entry) burst.entries.push(entry);
        if (burst.entries.length > ATTENTION_BURST_MAX) return this._collapseBurst(burst, payload);
        this._offerInvite(entry, payload);
        return entry;
    }

    // The burst window opens at its first notice and lasts ATTENTION_BURST_MS;
    // once summarised, notices arriving within ATTENTION_BURST_MS of the last
    // keep folding into the live summary.
    _attentionBurstFor(now) {
        const burst = this._attentionBurst;
        const summaryLive = Boolean(burst?.summary && this.toasts.includes(burst.summary));
        if (burst && (now - burst.at <= ATTENTION_BURST_MS || (summaryLive && now - burst.last <= ATTENTION_BURST_MS))) {
            burst.last = now;
            return burst;
        }
        this._attentionBurst = {
            at: now, last: now, entries: [], summary: null, oldestMs: 0,
            notices: new Map(), detailLength: 0, agentIds: new Set(), sampleNames: new Map(),
        };
        return this._attentionBurst;
    }

    _recordBurstNotice(burst, agentId, message) {
        if (!agentId) return;
        const previous = burst.notices.get(agentId);
        if (previous !== undefined) burst.detailLength -= previous.length;
        else if (burst.notices.size) burst.detailLength += 2; // "; " between notices
        burst.detailLength += message.length;
        burst.notices.set(agentId, message);
        burst.agentIds.add(agentId);
        // Keep the first named agents even after the bounded label cache rolls over.
        if (burst.sampleNames.size < BURST_NAME_LIMIT || burst.sampleNames.has(agentId)) {
            const name = this._agentLabels.get(agentId);
            if (name) burst.sampleNames.set(agentId, name);
        }
    }

    // #15 — the third notice in one burst replaces the burst's notices with a
    // single summary that keeps every folded agent and expected message, so
    // the direct notices and summons captions that follow still land on it.
    _collapseBurst(burst, payload) {
        const expected = new Set();
        for (const entry of burst.entries) {
            this._recordBurstNotice(burst, entry.attentionAgentId, entry.message);
            for (const message of entry.attentionExpectedMessages || []) expected.add(message);
            this._remove(entry);
        }
        burst.entries = [];
        burst.oldestMs = Math.max(0, Number(payload?.oldestWaitMs) || 0);
        const summary = this._show(this._burstSummaryText(burst), 'warning', {
            dismissMs: PRIMARY_CUE_DISMISS_MS,
            cueKey: `attention:burst:${burst.at}`,
            // The Dashboard's bell lane hides `attention` notices it repeats (layout.css).
            cueKind: 'attention',
            primary: true,
            attentionEventKey: `burst:${burst.at}`,
            attentionExpectedMessages: [...expected],
            frame: ATTENTION_FRAME.waiting_on_user,
        });
        if (!summary) return null;
        summary.summary = true;
        summary.attentionAgentIds = burst.agentIds;
        burst.summary = summary;
        this._offerInvite(summary, payload);
        return summary;
    }

    _absorbIntoSummary(burst, agentId, message, payload) {
        const summary = burst.summary;
        this._recordBurstNotice(burst, agentId, message);
        summary.attentionExpectedMessages.add(message);
        summary.attentionAt = Date.now();
        burst.oldestMs = Math.max(burst.oldestMs, Number(payload?.oldestWaitMs) || 0);
        this._setText(summary, this._burstSummaryText(burst));
        this._restartDismissTimer(summary, PRIMARY_CUE_DISMISS_MS);
    }

    _burstSummaryText(burst) {
        const minutes = burst.oldestMs > 0 ? Math.max(1, Math.round(burst.oldestMs / 60_000)) : 0;
        const age = minutes ? ` · oldest ${minutes} min` : '';
        const head = `${burst.agentIds.size} agents need you`;
        if (burst.notices.size && head.length + 2 + burst.detailLength + age.length <= BURST_DETAIL_MAX_CHARS) {
            return `${head}: ${[...burst.notices.values()].join('; ')}${age}`;
        }
        if (!burst.sampleNames.size) return `${head}${age}`;
        const more = burst.agentIds.size - burst.sampleNames.size;
        return `${head}: ${[...burst.sampleNames.values()].join(', ')}${more ? ` +${more}` : ''}${age}`;
    }

    // 7.5: sound off, the page open ≥ 2 min and visible, never invited → the
    // notice gains a second line and two buttons. It waits for an answer (at
    // most INVITE_MAX_SHOW_MS). Accepting is announced synchronously inside
    // the click, so the listener that turns on Signals has the user's gesture.
    _offerInvite(entry, payload) {
        if (!entry || entry.invite || !this._invite) return;
        const doc = this.documentRef;
        const pageVisible = doc?.visibilityState ? doc.visibilityState === 'visible' : doc?.hidden !== true;
        const containerInert = Boolean(this.container?.inert || this.container?.closest?.('[inert]'));
        const visible = pageVisible && !containerInert;
        const trigger = this._invite.offer(payload, {
            soundOn: readStoredSoundEnabled(this._storage),
            visible,
            uptimeMs: this._uptimeMs(),
        });
        if (!trigger) {
            this._offerStart(entry, payload, visible);
            return;
        }

        const prompt = this._addLine(entry, SOUND_INVITE_COPY.prompt);
        const actions = doc.createElement('span');
        actions.className = 'toast__actions';
        const button = (label, event, detail) => {
            const el = doc.createElement('button');
            el.type = 'button';
            el.className = 'toast__action';
            el.textContent = label;
            el.addEventListener('click', () => {
                if (!entry.invite) return;
                this._closeInvite(entry);
                this._eventTarget?.emit?.(event, detail);
            });
            return el;
        };
        actions.append(
            button(SOUND_INVITE_COPY.accept, 'sound:invite-accepted', trigger),
            button(SOUND_INVITE_COPY.decline, 'sound:invite-declined', { agentId: trigger.agentId }),
        );
        entry.el.classList.add('toast--invite');
        entry.el.append(actions);
        entry.invite = { prompt, actions };
        this._restartDismissTimer(entry, INVITE_MAX_SHOW_MS);
    }

    // SND-2: sound is on but armed (the browser waits for a click): the
    // first needs-you notice of the page session says so and carries one
    // button, announced inside the click so the listener has the gesture.
    // Static: it waits for the click (at most INVITE_MAX_SHOW_MS) and leaves
    // as soon as sound starts by any route.
    _offerStart(entry, payload, visible) {
        const trigger = this._invite.offerStart?.(payload, {
            soundState: this._soundState,
            visible,
            needsGesture: this._soundNeedsGesture,
        });
        if (!trigger) return;
        const doc = this.documentRef;
        const prompt = this._addLine(entry, SOUND_START_COPY.prompt);
        const actions = doc.createElement('span');
        actions.className = 'toast__actions';
        const button = doc.createElement('button');
        button.type = 'button';
        button.className = 'toast__action';
        button.textContent = SOUND_START_COPY.accept;
        button.addEventListener('click', () => {
            if (!entry.invite) return;
            this._closeInvite(entry);
            this._eventTarget?.emit?.('sound:start-requested', trigger);
        });
        actions.append(button);
        entry.el.classList.add('toast--invite');
        entry.el.append(actions);
        entry.invite = { prompt, actions, start: true };
        this._restartDismissTimer(entry, INVITE_MAX_SHOW_MS);
    }

    // Answered: the notice stays a plain notice for its usual time.
    _closeInvite(entry) {
        if (!entry?.invite) return;
        entry.invite.prompt.remove();
        entry.invite.actions.remove();
        entry.invite = null;
        entry.el.classList.remove('toast--invite');
        this._restartDismissTimer(entry, PRIMARY_CUE_DISMISS_MS);
    }

    // A notice's text becomes its own span once the notice gains more lines
    // (the invite, a family line), so later text updates keep them.
    _wrapText(entry) {
        if (entry.textEl !== entry.el) return;
        const text = this.documentRef.createElement('span');
        text.className = 'toast__text';
        text.textContent = entry.el.textContent;
        entry.el.textContent = '';
        entry.el.removeAttribute('aria-label');
        entry.el.appendChild(text);
        entry.textEl = text;
    }

    _addLine(entry, text) {
        this._wrapText(entry);
        const line = this.documentRef.createElement('span');
        line.className = 'toast__line';
        line.textContent = text;
        entry.el.appendChild(line);
        return line;
    }

    // The visible text of an entry. A multi-line notice is read whole, so it
    // carries no aria-label.
    _setText(entry, text, ariaLabel = text) {
        entry.textEl.textContent = text;
        if (entry.textEl === entry.el) entry.el.setAttribute('aria-label', ariaLabel);
    }

    // 7.4: the first real urgent cue after an enable says once what its
    // family means, as a second line of whichever notice carries the cue.
    _addFamilyLine(entry, payload) {
        const line = cleanLabel(payload?.familyLine);
        if (!entry || !line || entry.familyLine) return entry;
        entry.familyLine = this._addLine(entry, line);
        return entry;
    }

    // UX-9: a brief sound status (the M key). Polite, not an alert, not a cue
    // caption; a newer status replaces the one still up.
    // `still` (XP-5 postcards): no entry or exit animation.
    showStatus(message, { still = false } = {}) {
        if (this._destroyed || !this.container) return;
        const text = cleanLabel(message);
        if (!text) return;
        for (const entry of this.toasts.filter(entry => entry.status)) this._remove(entry);
        const entry = this._show(text, 'info', { dismissMs: SOUND_STATUS_DISMISS_MS, status: true });
        if (still) entry?.el.classList.add('toast--still');
        return entry;
    }

    showDigest(payload) {
        if (this._destroyed || !this.container) return;

        const message = cleanDigestMessage(payload?.message);
        if (!message) return;

        const type = cleanLabel(payload?.type) || 'info';
        // One digest at a time: a newer summary supersedes an older one rather
        // than stacking two overlapping accounts of the same absence.
        const existing = this.toasts.find(entry => entry.cueKind === 'unattended-digest');
        if (existing) this._remove(existing);

        // It stays until dismissed or the next prompt: an owner who comes back
        // late still finds it.
        const entry = this._show(message, type, {
            dismissMs: null,
            cueKind: 'unattended-digest',
            primary: true,
        });
        if (!entry) return;
        entry.digestAt = Number(payload.until) || Date.now();
        this._wrapText(entry);
        const actions = this.documentRef.createElement('span');
        actions.className = 'toast__actions';
        const button = this.documentRef.createElement('button');
        button.type = 'button';
        button.className = 'toast__action';
        button.textContent = 'Dismiss';
        button.addEventListener('click', () => this._remove(entry));
        actions.append(button);
        entry.el.append(actions);
        return entry;
    }

    // A prompt sent after the digest means the owner is back at work.
    _retireDigestOnPrompt(agent) {
        if (!agent || agent.isSubagent || agent.headless) return;
        const digest = this.toasts.find(entry => entry.cueKind === 'unattended-digest');
        if (digest && Number(agent.turnStartedAt) > digest.digestAt) this._remove(digest);
    }

    // A settings notice: plain, longer-lived than a transient toast, never an
    // alert and never counted against the cue captions.
    showNotice(message) {
        if (this._destroyed || !this.container) return;
        const text = cleanLabel(message);
        if (!text) return;
        return this._show(text, 'info', { dismissMs: PRIMARY_CUE_DISMISS_MS });
    }

    showCue(payload) {
        if (this._destroyed || !this.container) return;
        if (!cueCaptionShown(payload, {
            setting: readCaptionSetting(this._storage),
            soundOn: readStoredSoundEnabled(this._storage),
        })) return;

        const kind = cleanLabel(payload?.kind) || 'unknown';
        const context = this._cueContextFor(kind);
        const contractedAgentId = payload?.agentId == null ? '' : cleanLabel(String(payload.agentId));
        const agentId = contractedAgentId || context?.agentId || '';
        const observedLabel = this._agentLabels.get(agentId) || context?.label;
        const message = formatCueCaption(payload, observedLabel);
        if (!message) return;
        if (payload.replaces) this._removeReplacedCue(payload.replaces);

        // AttentionService's direct notice is more specific than the generic
        // summons caption. Reuse either an event-owned notice or a direct
        // notice that was already shown for the same agent.
        if (ATTENTION_CUES.has(kind)) {
            const attention = [...this.toasts]
                .reverse()
                .find(entry => (entry.attentionAgentId === agentId || entry.attentionAgentIds?.has(agentId)) && entry.attentionAt
                    && Date.now() - entry.attentionAt <= ATTENTION_NOTICE_GRACE_MS);
            if (attention) return this._addFamilyLine(attention, payload);
        }
        // A reminder restates the waits a live burst summary already states.
        const liveSummary = this._attentionBurst?.summary;
        if (kind === 'reminder' && liveSummary && this.toasts.includes(liveSummary)) {
            return this._addFamilyLine(liveSummary, payload);
        }
        if (SUPERSEDING_CUES.has(kind)) {
            for (const entry of this.toasts.filter(entry => entry.cueKind === kind)) this._remove(entry);
        }

        const key = cueCaptionKey(kind, agentId, message);
        const duplicate = this.toasts.find(entry => entry.cueKey === key);
        const isPrimary = PRIMARY_CUES.has(kind);
        const dismissMs = isPrimary ? PRIMARY_CUE_DISMISS_MS : ROUTINE_CUE_DISMISS_MS;

        if (duplicate) {
            duplicate.count += 1;
            this._setText(duplicate, `${duplicate.message} ×${duplicate.count}`, `${duplicate.message}, repeated ${duplicate.count} times`);
            this._restartDismissTimer(duplicate, dismissMs);
            return this._addFamilyLine(duplicate, payload);
        }

        const visibleCues = this.toasts.filter(entry => entry.cueKey);
        if (visibleCues.length >= MAX_CUE_CAPTIONS) {
            const routine = visibleCues.find(entry => !entry.primary);
            // Routine ambience yields first. An all-primary stack may briefly
            // exceed the soft cap so a needs-you or distress cue never vanishes.
            if (routine) this._remove(routine);
            else if (!isPrimary) return;
        }

        const type = CUE_TYPES[kind] || 'info';
        return this._addFamilyLine(this._show(message, type, {
            dismissMs,
            cueKey: key,
            cueKind: kind,
            primary: isPrimary,
            agentId,
            frame: kind === 'reminder'
                ? ATTENTION_FRAME[cleanLabel(payload.family)] || ATTENTION_FRAME.needsYou
                : ATTENTION_FRAME[kind] || '',
        }), payload);
    }

    // A ceremony supersedes the routine caption of its own parts: the parts'
    // caption leaves and the ceremony's caption carries their count.
    _removeReplacedCue(replaces) {
        const kind = cleanLabel(replaces?.kind);
        if (!kind) return;
        const agentId = replaces.agentId == null ? '' : cleanLabel(String(replaces.agentId));
        const message = cueMessage(replaces, this._agentLabels.get(agentId));
        const key = cueCaptionKey(kind, agentId, message);
        const replaced = this.toasts.find(entry => entry.cueKey === key);
        if (replaced) this._remove(replaced);
    }

    _collapseDirectAttention(message, type) {
        if (!message || !isAttentionNotice(message) || (type !== 'warning' && type !== 'error')) return null;

        const exact = [...this.toasts]
            .reverse()
            .find(entry => entry.attentionExpectedMessages?.has?.(message));
        if (exact) {
            this._preferMessage(exact, message);
            return exact;
        }

        const agentId = this._agentIdForMessage(message);
        if (!agentId) return null;
        const existing = [...this.toasts]
            .reverse()
            .find(entry => entry.attentionAgentIds?.has(agentId)
                || ((ATTENTION_CUES.has(entry.cueKind) || entry.attentionAgentId === agentId)
                    && (entry.agentId === agentId || entry.attentionAgentId === agentId)));
        if (!existing) return null;
        if (!existing.summary) existing.attentionAgentId = agentId;
        existing.attentionAt = Date.now();
        existing.attentionExpectedMessages ||= new Set();
        existing.attentionExpectedMessages.add(message);
        this._preferMessage(existing, message);
        return existing;
    }

    _agentIdForMessage(message) {
        for (const [agentId, label] of this._agentLabels) {
            if (message.toLowerCase().startsWith(`${label.toLowerCase()} `)) return agentId;
        }
        return '';
    }

    _preferMessage(entry, message) {
        const next = cleanLabel(message);
        // A burst summary keeps its count; a folded agent's own wording never replaces it.
        if (!entry || entry.summary || !next || entry.message === next) return;
        if (attentionMessageSpecificity(next) < attentionMessageSpecificity(entry.message)) return;
        entry.message = next;
        this._setText(entry, next);
    }

    _show(message, type, {
        dismissMs,
        cueKey = '',
        cueKind = '',
        scope = '',
        primary = false,
        agentId = '',
        attentionAgentId = '',
        attentionEventKey = '',
        attentionExpectedMessages = [],
        status = false,
        frame = '',
    }) {
        if (!this._makeRoom(primary, { modal: scope === 'modal' })) return;

        const el = this.documentRef?.createElement?.('div');
        if (!el) return;
        el.className = `toast toast--${type}${frame ? ` cv-frame ${frame}` : ''}`;
        el.textContent = message;
        if (type === 'error' || primary) el.setAttribute('role', 'alert');
        else if (status) el.setAttribute('role', 'status');
        if (cueKind) {
            el.classList.add('toast--cue');
            el.dataset.cueKind = cueKind;
        }
        if (scope) {
            el.dataset.toastScope = scope;
            if (scope === 'modal' && typeof CustomEvent === 'function') {
                this.documentRef?.dispatchEvent?.(new CustomEvent('cv:modal-toast', { detail: { message, type } }));
            }
        }
        this.container.appendChild(el);

        const entry = {
            el,
            message,
            count: 1,
            cueKey,
            cueKind,
            scope,
            primary,
            agentId,
            attentionAgentId,
            attentionEventKey,
            attentionAt: attentionAgentId || attentionEventKey ? Date.now() : 0,
            attentionExpectedMessages: new Set(attentionExpectedMessages),
            textEl: el,
            invite: null,
            familyLine: null,
            status,
            dismissTimer: null,
            removalTimer: null,
        };
        this.toasts.push(entry);
        this._syncReservedRect();
        this._restartDismissTimer(entry, dismissMs);
        return entry;
    }

    _syncReservedRect() {
        if (!this.container || !this.toasts.length) {
            this._unpublishReservedRect?.();
            this._unpublishReservedRect = null;
            this._reservedRectContainer = null;
            this._reservedRectFrame = null;
            return;
        }
        const frame = this.documentRef?.getElementById?.('characterMode') || null;
        if (this._unpublishReservedRect
            && this._reservedRectContainer === this.container
            && this._reservedRectFrame === frame) {
            return;
        }
        this._reservedRectContainer = this.container;
        this._reservedRectFrame = frame;
        this._unpublishReservedRect = publishReservedRect('toast-container', this.container, { frame });
    }

    _makeRoom(incomingIsPrimary, { modal = false } = {}) {
        while (this.toasts.length >= MAX_TOASTS) {
            const routine = this.toasts.find(entry => !entry.primary && entry.scope !== 'modal');
            if (routine) this._remove(routine);
            else if (modal) break;
            else if (!incomingIsPrimary) return false;
            else break;
        }
        return true;
    }

    _restartDismissTimer(entry, dismissMs) {
        if (entry.dismissTimer) clearTimeout(entry.dismissTimer);
        entry.dismissTimer = null;
        // Persistent episode notices are removed by their owner on recovery.
        if (dismissMs === null) return;
        entry.dismissTimer = setTimeout(() => {
            entry.dismissTimer = null;
            this._fadeOut(entry);
        }, dismissMs);
    }

    _rememberAgentLabel(agent) {
        const id = agent?.id == null ? '' : cleanLabel(String(agent.id));
        const label = cleanLabel(agent?.name || agent?.displayName || agent?.label);
        if (!id || !label) return;
        this._agentLabels.delete(id);
        this._agentLabels.set(id, label);
        while (this._agentLabels.size > 256) {
            this._agentLabels.delete(this._agentLabels.keys().next().value);
        }
        const burst = this._attentionBurst;
        if (burst?.agentIds?.has(id) && (burst.sampleNames.has(id) || burst.sampleNames.size < BURST_NAME_LIMIT)) {
            burst.sampleNames.set(id, label);
        }
    }

    _rememberCueContext(scene) {
        const kind = cleanLabel(scene?.kind);
        if (kind !== 'arrival' && kind !== 'departure') return;
        const agentId = scene?.agentId == null ? '' : cleanLabel(String(scene.agentId));
        const label = cleanLabel(scene?.label);
        if (!agentId && !label) return;
        this._recentCueContext.set(kind, { agentId, label, at: Date.now() });
    }

    _cueContextFor(kind) {
        const context = this._recentCueContext.get(kind);
        if (!context) return null;
        this._recentCueContext.delete(kind);
        return Date.now() - context.at <= CUE_CONTEXT_MAX_AGE_MS ? context : null;
    }

    _fadeOut(entry) {
        if (this._destroyed || entry.removalTimer || !this.toasts.includes(entry)) return;
        entry.el.classList.add('toast--fadeout');
        entry.removalTimer = setTimeout(() => {
            entry.removalTimer = null;
            this._remove(entry);
        }, 300);
    }

    _remove(entry) {
        if (!entry) return;
        if (this._attentionBurst?.summary === entry) this._attentionBurst = null;
        if (entry.dismissTimer) clearTimeout(entry.dismissTimer);
        if (entry.removalTimer) clearTimeout(entry.removalTimer);
        entry.dismissTimer = null;
        entry.removalTimer = null;
        if (entry.el.parentNode) {
            entry.el.parentNode.removeChild(entry.el);
        }
        const idx = this.toasts.indexOf(entry);
        if (idx !== -1) this.toasts.splice(idx, 1);
        this._syncReservedRect();
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        for (const unsubscribe of this._eventUnsubscribes) unsubscribe();
        this._eventUnsubscribes = [];
        this._eventTarget = null;
        this._agentLabels.clear();
        this._recentCueContext.clear();
        this._attentionBurst = null;
        for (const entry of [...this.toasts]) this._remove(entry);
        this._unpublishReservedRect?.();
        this._unpublishReservedRect = null;
        this._reservedRectContainer = null;
        this._reservedRectFrame = null;
        this.container = null;
        this.documentRef = null;
    }
}
