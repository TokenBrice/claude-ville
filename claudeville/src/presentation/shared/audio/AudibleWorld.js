// Honest silence (plan S6, 3.7; SIG-9, SIG-15). One gate decides which agents
// a sound may follow — never a stale observation — and one small
// state machine decides whether the feed itself is live.
// Pure and DOM-free: time is always passed in.

import { bucketForStatus, compareByWaitAge, isActionableStatus } from '../../../domain/services/SignalLedger.js';
import { resolveObservation } from '../../../domain/services/ObservationCertainty.js';

// A feed that stays non-live this long is lost (SIG-9: reconnect flutter
// shorter than this is not news).
export const LINK_LOST_AFTER_MS = 10_000;

export function isAudibleAgent(agent, now = Date.now()) {
    return Boolean(agent) && resolveObservation(agent, now).state !== 'stale';
}

function agentValues(source) {
    if (!source) return [];
    if (Array.isArray(source)) return source;
    if (source.agents) return agentValues(source.agents);
    if (typeof source.values === 'function') return [...source.values()];
    return [];
}

/**
 * The agents every sound mapping may follow: the World's (or a Map's,
 * or an array's) agents whose observation is not stale.
 */
export function audibleAgents(world, now = Date.now()) {
    return agentValues(world).filter(agent => isAudibleAgent(agent, now));
}

/**
 * The wait the signal route follows: audible actionable agents, the family
 * of the longest-waiting one, and how many actionable agents are stale (a
 * wait that only went stale was not answered).
 */
export function waitState(world, now = Date.now()) {
    // The audio view supplies the current attention snapshot. Standalone
    // worlds, maps and arrays take one unsorted pass instead.
    const ids = world?.actionableIds;
    const agents = world?.agents ?? world;
    let waiting = 0;
    let unheard = 0;
    let oldest = null;
    for (const item of ids ?? agents?.values?.() ?? []) {
        const agent = ids ? agents.get(item) : item;
        if (!isActionableStatus(agent?.status)) continue;
        if (!isAudibleAgent(agent, now)) {
            unheard++;
            continue;
        }
        waiting++;
        if (!oldest || compareByWaitAge(agent, oldest) < 0) oldest = agent;
    }
    return {
        waiting,
        unheard,
        family: oldest ? bucketForStatus(oldest.status) : null,
    };
}

/**
 * Link health from the feed's own vocabulary (never reinterpreted): the
 * socket is live when `ws:state` says so; the polling fallback is live while
 * its last poll succeeded. `linkLost` is due once the feed has been non-live
 * for `lostAfterMs` without a break, and only after it was ever live (a cold
 * start is not a loss); `linkRestored` answers it when the feed returns.
 */
export class LinkHealth {
    constructor({ lostAfterMs = LINK_LOST_AFTER_MS } = {}) {
        this.lostAfterMs = lostAfterMs;
        this._socketLive = false;
        this._pollLive = false;
        this._everLive = false;
        this._nonLiveSince = null;
        this.lost = false;
    }

    get live() {
        return this._socketLive || this._pollLive;
    }

    /**
     * Folds one feed event in. Returns `'restored'` when it ends a loss,
     * else null; a loss is only ever declared by `check`.
     */
    observe(event, payload = {}, now = Date.now()) {
        if (event === 'ws:state') this._socketLive = payload?.state === 'live';
        else if (event === 'ws:disconnected') this._socketLive = false;
        else if (event === 'watcher:state') {
            if (payload?.ok === true) this._pollLive = true;
            else if (payload?.ok === false || payload?.state != null) this._pollLive = false;
        } else return null;

        if (this.live) {
            this._everLive = true;
            this._nonLiveSince = null;
            if (!this.lost) return null;
            this.lost = false;
            return 'restored';
        }
        if (this._everLive && this._nonLiveSince == null) this._nonLiveSince = now;
        return null;
    }

    /** When `check` would next declare the loss, or null. */
    dueAt() {
        if (this.lost || this._nonLiveSince == null) return null;
        return this._nonLiveSince + this.lostAfterMs;
    }

    /** Returns `'lost'` once, when the feed has been non-live long enough. */
    check(now = Date.now()) {
        const due = this.dueAt();
        if (due == null || now < due) return null;
        this.lost = true;
        return 'lost';
    }

    snapshot(now = Date.now()) {
        return {
            live: this.live,
            lost: this.lost,
            nonLiveMs: this._nonLiveSince == null ? 0 : Math.max(0, now - this._nonLiveSince),
        };
    }
}
