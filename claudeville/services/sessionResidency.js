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
const { HOOK_WAIT_RETENTION_MS, latestSessionHook, mergeOverlay, withoutLauncherWait } = require('../adapters/hooks');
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

function retentionPriority(session) {
  if (session.waitReason || session.openQuestion) return 3;
  if (session.turnState === TurnState.TOOL_PENDING) return 2;
  if (session.turnState === TurnState.WORKING) return 1;
  return 0;
}

class SessionResidency {
  constructor({
    ttlMs = DEFAULT_TTL_MS, maxResidents = DEFAULT_MAX_RESIDENTS,
    registrySettled = () => false, threadState = () => null,
  } = {}) {
    this.registrySettled = registrySettled;
    // (session, batch) → state or null. `batch.sessions` holds every session the
    // current merge asks about, so the lookup can answer them all in one query.
    this.threadState = threadState;
    this._threads = new Map(); // sessionId → thread state of the last merge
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
    const observed = Array.isArray(liveSessions) ? liveSessions : [];
    const liveIds = new Set(observed.map(session => session?.sessionId).filter(Boolean));
    for (const [id, record] of this._residents) {
      if (liveIds.has(id)) continue;
      // Commit hook resolutions to the backup. Otherwise the old wait would
      // return when the shorter PostToolUse or Stop merge window closes.
      const hook = record.session.provider && latestSessionHook(record.session, now);
      if (hook) record.session = mergeOverlay(record.session, hook, now);
    }
    const threads = this._resolveThreads(observed, liveIds);
    const live = observed.map(session => this._withThreadState(session, threads));

    for (const session of live) {
      const id = session?.sessionId;
      if (!id) continue;
      const previous = this._residents.get(id);
      if (previous && session.sessionEndedAt) {
        previous.session = session;
        continue;
      }
      // Only a session we were actually serving from residency counts as
      // resumed; refreshing a still-live retained session is not a resumption.
      if (previous?.absent) this._stats.resumed++;
      this._residents.delete(id);
      const isPushOnly = session?.hobotnica?.pushOnly === true
        || isSyntheticPushSessionId(session?.sessionId);
      // Registry presence is checked live on each scan; push-only synthetic
      // villagers own their own 30s stale / 60s drop lifecycle. Overlaid
      // disk-backed sessions retain normal residency while awaiting approval.
      if (this._retentionMs(session, threads) > 0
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

    // Apply handoffs after admission so input ordering cannot revive the old id.
    for (const session of live) {
      if (session?.supersedes && session.supersedes !== session.sessionId) this._residents.delete(session.supersedes);
    }

    // Expire and cap before emitting, so an over-cap resident is never served
    // one last time on its way out.
    const retained = [];
    for (const [id, record] of this._residents) {
      if (liveIds.has(id)) continue;
      if (record.session.sessionEndedAt) {
        if (now - record.session.sessionEndedAt >= this.ttlMs) {
          this._residents.delete(id);
          this._stats.expired++;
        } else {
          record.absent = true;
          live.push(record.session);
        }
        continue;
      }
      const hookExpired = record.session.signalSource === 'hook' && record.session.waitReason
        && record.session.signalObservedAt != null && now - record.session.signalObservedAt >= HOOK_WAIT_RETENTION_MS;
      record.session = this._withThreadState(record.session, threads);
      const retention = this._retentionMs(record.session, threads);
      if (hookExpired || !retention || this.registrySettled(record.session)
        || now - record.lastLiveAt > retention) {
        this._residents.delete(id);
        this._stats.expired++;
        continue;
      }
      record.absent = true;
      retained.push(this._presentResident(record, now));
    }
    this._enforceCap(retained);
    return live.concat(retained.filter(session => this._residents.has(session.sessionId)));
  }

  commitResidentResolutions(rows) {
    // A second merge would count a resumption and renew lastLiveAt. Only
    // replace the lifecycle of an absent record, never its disk observation.
    for (const row of rows) {
      if (row.signalSource !== 'hook' && row.signalSource !== 'push') continue;
      const record = this._residents.get(row.sessionId);
      if (!record?.absent) continue;
      const prior = record.session;
      const priorAt = prior.signalObservedAt ?? prior.pendingSince ?? prior.awaitingSince ?? prior.lastActivity ?? 0;
      if (!(row.signalObservedAt > priorAt)) continue;
      if (row.sessionEndedAt) {
        record.session = row;
      } else if (!row.waitReason && (prior.turnState !== row.turnState || prior.openQuestion || prior.waitReason)) {
        record.session = {
          ...prior,
          turnState: row.turnState,
          pendingTool: row.pendingTool,
          pendingSince: row.pendingSince,
          awaitingSince: row.awaitingSince,
          waitReason: null,
          waitAudience: row.waitAudience,
          openQuestion: null,
          promptDetail: row.promptDetail,
          signalSource: row.signalSource,
          signalObservedAt: row.signalObservedAt,
          signalStale: true,
        };
      }
    }
    return rows;
  }

  // REST and portrait reads can precede the broadcast by several generations.
  // Only release the exact terminal observation published to WebSocket clients.
  acknowledgePublished(rows) {
    for (const row of rows) {
      if (row.sessionEndedAt && this._residents.get(row.sessionId)?.session.sessionEndedAt === row.sessionEndedAt) {
        this._residents.delete(row.sessionId);
      }
    }
  }

  // Ask once per merge for every finished lead, live or retained. A state
  // database that could not be read says nothing: keep the state known before,
  // or the `unavailable` one, which holds the lead like an open thread.
  _resolveThreads(live, liveIds) {
    const residents = [...this._residents].filter(([id]) => !liveIds.has(id)).map(([, record]) => record.session);
    const sessions = live.concat(residents).filter(session => session?.sessionId && isFinishedLead(session));
    const batch = { sessions };
    const threads = new Map();
    for (const session of sessions) {
      const thread = this.threadState(session, batch);
      const known = thread?.unavailable ? this._threads.get(session.sessionId) || thread : thread;
      if (known) threads.set(session.sessionId, known);
    }
    this._threads = threads;
    return threads;
  }

  // Hobotnica and T3 Code know what a transcript cannot: whether the operator
  // settled a finished thread, and whether it is a delegate nobody types into.
  _withThreadState(session, threads) {
    if (!session || !isFinishedLead(session)) return session;
    const thread = threads.get(session.sessionId);
    if (thread?.isSubagent) return { ...session, headless: true };
    if (thread?.settledAt && thread.settledAt >= (session.turnStartedAt || 0)) {
      return { ...session, settledAt: thread.settledAt };
    }
    return session;
  }

  _retentionMs(session, threads) {
    if (session.turnState === TurnState.TOOL_PENDING || session.openQuestion) return this.ttlMs;
    if (isFinishedLead(session)) return threads.has(session.sessionId) ? OPEN_THREAD_TTL_MS : this.ttlMs;
    if (session.turnState === TurnState.WORKING && isLead(session)
      && (session.turnStartedAt || (session.signalSource === 'hook' && session.signalObservedAt))) return OPEN_TURN_TTL_MS;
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
        provider: session.provider,
      });
      if (blocked) {
        session.waitReason = reason;
        session.awaitingSince = session.pendingSince;
      }
    }
    return withoutLauncherWait(session);
  }

  _enforceCap(retained) {
    let overflow = retained.length - this.maxResidents;
    if (overflow <= 0) return;
    const evictable = retained.slice().sort((a, b) => retentionPriority(a) - retentionPriority(b)
      || this._residents.get(a.sessionId).lastLiveAt - this._residents.get(b.sessionId).lastLiveAt);
    for (const session of evictable) {
      if (overflow-- <= 0) break;
      this._residents.delete(session.sessionId);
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
