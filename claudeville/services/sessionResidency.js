/**
 * Session residency.
 *
 * Adapters only report sessions touched inside ACTIVE_THRESHOLD_MS, which is
 * right for discovery but hides sessions that are quiet for a reason. Residency
 * keeps three of them listed after they leave the active window:
 *
 *   - an unresolved tool call or an open question, up to `ttlMs`;
 *   - a finished lead whose next prompt is the operator's, up to `ttlMs`, or
 *     up to OPEN_THREAD_TTL_MS while Hobotnica or T3 Code still lists its
 *     thread as unsettled. Settling the thread releases it;
 *   - a lead that opened a turn and went silent, up to OPEN_TURN_TTL_MS, long
 *     enough for a long think.
 *
 * Everything else is dropped: a finished subagent answered its lead, a stopped
 * one is released by the registry or its workflow (`registrySettled`), a headless
 * run has nobody attached, and silence from a provider with no turn state says
 * nothing. Those leave through the browser's shorter departed-villager grace.
 */

const { classifyPendingTool } = require('../adapters/turnState');
const { HOOK_WAIT_RETENTION_MS } = require('../adapters/hooks');
const { isSyntheticPushSessionId } = require('../adapters/hobotnicaPush');
const { TurnState } = require('../src/domain/services/StatusResolver.js');

const DEFAULT_TTL_MS = 45 * 60 * 1000;
const DEFAULT_MAX_RESIDENTS = 24;
const OPEN_THREAD_TTL_MS = 12 * 60 * 60 * 1000;
const OPEN_TURN_TTL_MS = 5 * 60 * 1000;

function isLead(session) {
  return !session.parentSessionId && (!session.agentType || session.agentType === 'main') && !session.headless;
}

function isFinishedLead(session) {
  return session.turnState === TurnState.AWAITING_INPUT && isLead(session) && !session.settledAt;
}

class SessionResidency {
  constructor({
    ttlMs = DEFAULT_TTL_MS, maxResidents = DEFAULT_MAX_RESIDENTS,
    registrySettled = () => false, threadState = () => null,
  } = {}) {
    this.registrySettled = registrySettled;
    this.threadState = threadState;
    this.ttlMs = ttlMs;
    this.maxResidents = maxResidents;
    this._residents = new Map(); // sessionId → { session, lastLiveAt, absent }
    this._stats = { admitted: 0, resumed: 0, expired: 0, capEvictions: 0 };
  }

  /**
   * Merge live adapter output with retained sessions.
   * @param {Array<object>} liveSessions
   * @returns {Array<object>} live sessions followed by still-valid residents
   */
  merge(liveSessions, now = Date.now()) {
    const live = (Array.isArray(liveSessions) ? liveSessions : []).map(session => this._withThreadState(session));
    const liveIds = new Set();

    for (const session of live) {
      const id = session?.sessionId;
      if (!id) continue;
      liveIds.add(id);
      const previous = this._residents.get(id);
      // Only a session we were actually serving from residency counts as
      // resumed; refreshing a still-live retained session is not a resumption.
      if (previous?.absent) this._stats.resumed++;
      this._residents.delete(id);
      const isPushOnly = session?.hobotnica?.pushOnly === true
        || isSyntheticPushSessionId(session?.sessionId);
      // Registry presence is checked live on each scan; push-only synthetic
      // villagers own their own 30s stale / 60s drop lifecycle. Overlaid
      // disk-backed sessions retain normal residency while awaiting approval.
      if (this._retentionMs(session) > 0
        && session.signalSource !== 'registry'
        && !isPushOnly
        && !session.sessionEndedAt && session.freshness?.state !== 'stale') {
        if (!previous) this._stats.admitted++;
        this._residents.set(id, {
          session: { ...session },
          lastLiveAt: now,
          absent: false,
        });
      }
    }

    // Expire and cap before emitting, so an over-cap resident is never served
    // one last time on its way out.
    for (const [id, record] of [...this._residents]) {
      if (liveIds.has(id)) continue;
      const hookExpired = record.session.signalSource === 'hook' && record.session.waitReason
        && record.session.signalObservedAt != null && now - record.session.signalObservedAt >= HOOK_WAIT_RETENTION_MS;
      record.session = this._withThreadState(record.session);
      if (hookExpired || this.registrySettled(record.session)
        || now - record.lastLiveAt > this._retentionMs(record.session)) {
        this._residents.delete(id);
        this._stats.expired++;
      }
    }
    this._enforceCap(liveIds);

    const out = live;
    for (const [id, record] of this._residents) {
      if (liveIds.has(id)) continue; // still live; the resident copy is only a backup
      record.absent = true;
      out.push(this._presentResident(record, now));
    }
    return out;
  }

  // Hobotnica and T3 Code know what a transcript cannot: whether the operator
  // settled a finished thread, and whether it is a delegate nobody types into.
  _withThreadState(session) {
    if (!session || !isFinishedLead(session)) return session;
    const thread = this.threadState(session);
    if (thread?.isSubagent) return { ...session, headless: true };
    if (thread?.settledAt && thread.settledAt >= (session.turnStartedAt || 0)) {
      return { ...session, settledAt: thread.settledAt };
    }
    return session;
  }

  _retentionMs(session) {
    if (session.turnState === TurnState.TOOL_PENDING || session.openQuestion) return this.ttlMs;
    if (isFinishedLead(session)) return this.threadState(session) ? OPEN_THREAD_TTL_MS : this.ttlMs;
    if (session.turnState === TurnState.WORKING && session.turnStartedAt && isLead(session)) return OPEN_TURN_TTL_MS;
    return 0;
  }

  // A retained transcript is a last observation, never a new approval signal.
  // A closed turn is a fact that silence cannot age, so it is not marked stale.
  _presentResident(record, now) {
    if (record.session.turnState === TurnState.AWAITING_INPUT) return record.session;
    const session = {
      waitReason: null,
      awaitingSince: null,
      ...record.session,
      resident: true,
      signalStale: true,
      freshness: { state: 'stale', observedAt: record.session.freshness?.observedAt ?? record.lastLiveAt,
        ageMs: now - (record.session.freshness?.observedAt ?? record.lastLiveAt) },
    };
    if (session.turnState === TurnState.TOOL_PENDING && !session.waitReason) {
      const { blocked, reason } = classifyPendingTool({
        tool: session.pendingTool,
        permissionMode: session.permissionMode,
        pendingForMs: session.pendingSince ? Math.max(0, now - session.pendingSince) : 0,
      });
      if (blocked) {
        session.waitReason = reason;
        session.awaitingSince = session.pendingSince;
      }
    }
    return session;
  }

  _enforceCap(liveIds) {
    const evictable = [...this._residents.entries()].filter(([id]) => !liveIds.has(id));
    let overflow = evictable.length - this.maxResidents;
    if (overflow <= 0) return;
    evictable.sort((a, b) => a[1].lastLiveAt - b[1].lastLiveAt);
    for (const [id] of evictable) {
      if (overflow-- <= 0) break;
      this._residents.delete(id);
      this._stats.capEvictions++;
    }
  }

  get size() {
    return this._residents.size;
  }

  getDiagnostics() {
    return {
      residents: this._residents.size,
      ttlMs: this.ttlMs,
      maxResidents: this.maxResidents,
      ...this._stats,
    };
  }
}

module.exports = {
  SessionResidency,
};
