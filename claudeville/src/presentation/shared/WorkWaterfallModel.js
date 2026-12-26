// 5.4 — the causal-waterfall model behind the panel's DOM waterfall. Pure: no
// DOM, no persistence, no provider access, no presentation imports beyond the
// shared secret redaction the panel and the blocked banner already share.
//
// Exact/inferred semantics are the panel's and must stay that way: a row is
// `exact` only when the provider reported a duration or an end timestamp, and
// only silence following a known end can be called a stall.
import { redactSecrets } from './Formatters.js';

const CAUSAL_WATERFALL_WINDOW_MS = 20 * 60_000;
const CAUSAL_WATERFALL_STALL_MIN_MS = 1_000;
const CAUSAL_WATERFALL_RETRY_WINDOW_MS = 20_000;

export function causalTimestamp(value) {
    if (value instanceof Date) {
        const timestamp = value.getTime();
        return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
    }
    if (typeof value === 'string' && value.trim() && !/^-?\d+(?:\.\d+)?$/.test(value.trim())) {
        const parsed = Date.parse(value);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }
    const timestamp = Number(value);
    return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
}

function causalDuration(value) {
    if (value === null || value === undefined || value === '') return null;
    const duration = Number(value);
    return Number.isFinite(duration) && duration >= 0 ? duration : null;
}

function causalText(value, fallback = '') {
    const text = typeof value === 'string'
        ? value
        : value === null || value === undefined ? '' : String(value);
    const clean = redactSecrets(text)
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!clean) return fallback;
    return clean.length <= 96 ? clean : `${clean.slice(0, 95).trimEnd()}…`;
}

function causalCollection(value) {
    return Array.isArray(value) ? value : [];
}

function causalFirstTimestamp(...values) {
    for (const value of values) {
        const timestamp = causalTimestamp(value);
        if (timestamp !== null) return timestamp;
    }
    return null;
}

function causalToolName(entry) {
    return causalText(entry?.tool || entry?.name || entry?.type, 'tool');
}

function causalRetryFlag(entry) {
    return entry?.retry === true
        || entry?.isRetry === true
        || entry?.retried === true
        || causalDuration(entry?.retryCount) > 0
        || causalDuration(entry?.attempt) > 1
        || String(entry?.kind || entry?.type || entry?.event || '').toLowerCase() === 'retry';
}

function causalExitCode(value) {
    if (value === null || value === undefined || value === '') return undefined;
    const exitCode = Number(value);
    return Number.isFinite(exitCode) ? exitCode : undefined;
}

function causalToolHistory(session, options) {
    return causalCollection(
        options?.toolHistory
        || session?.toolHistory
        || session?.detail?.toolHistory
        || session?.sessionDetail?.toolHistory,
    );
}

function causalChildren(session, options) {
    return causalCollection(
        options?.children
        || session?.children
        || session?.childSessions
        || session?.subagents,
    );
}

function causalAddEvent(events, event) {
    const at = causalTimestamp(event.at);
    if (at === null) return;
    const durationMs = causalDuration(event.durationMs);
    const endAt = causalTimestamp(event.endAt);
    events.push({
        ...event,
        at,
        durationMs,
        endAt,
        durationReported: event.durationReported === true
            || durationMs !== null
            || endAt !== null,
        order: events.length,
    });
}

function causalBaseEvents(session, options) {
    const events = [];
    const boundaries = causalCollection(
        session?.turnBoundaries
        || session?.turns
        || session?.turnHistory,
    );
    if (boundaries.length) {
        for (const boundary of boundaries) {
            causalAddEvent(events, {
                kind: 'turn',
                at: causalFirstTimestamp(
                    boundary?.at,
                    boundary?.ts,
                    boundary?.startedAt,
                    boundary?.startAt,
                    boundary?.turnStartedAt,
                ),
                durationMs: boundary?.durationMs ?? boundary?.lastTurnDurationMs,
                endAt: causalFirstTimestamp(boundary?.endedAt, boundary?.endAt, boundary?.turnEndedAt),
                label: 'Turn',
                detail: causalText(boundary?.label || boundary?.status || session?.turnState),
            });
        }
    } else {
        causalAddEvent(events, {
            kind: 'turn',
            at: causalFirstTimestamp(session?.turnStartedAt),
            durationMs: session?.lastTurnDurationMs,
            endAt: causalFirstTimestamp(session?.turnEndedAt, session?.turnEndedAtMs),
            label: 'Turn',
            detail: causalText(session?.turnState),
        });
    }

    const permissionAt = session?.waitReason
        ? causalFirstTimestamp(session.awaitingSince, session.pendingSince)
        : null;
    if (permissionAt !== null) {
        causalAddEvent(events, {
            kind: 'permission',
            at: permissionAt,
            durationMs: session?.permissionDurationMs
                ?? session?.awaitingDurationMs
                ?? session?.waitDurationMs,
            endAt: causalFirstTimestamp(session?.permissionEndedAt, session?.awaitingEndedAt),
            label: 'Permission wait',
            detail: causalText(
                session?.pendingTool
                    ? `${session.waitReason} · ${session.pendingTool}`
                    : session.waitReason,
            ),
        });
    }

    // Use the full target for comparison, never the shortened display label.
    // Keep the raw value local: only redacted text leaves the model.
    const attempts = [
        ...causalToolHistory(session, options).map((entry, index) => ({ entry, index })),
        ...[...causalCollection(session?.retryHistory), ...causalCollection(session?.retryEvents),
            ...causalCollection(session?.retries)].map((entry, index) => ({ entry, index, retryOnly: true })),
    ];
    const previous = new Map();
    for (const attempt of attempts) {
        const { entry } = attempt;
        attempt.at = causalFirstTimestamp(entry?.ts, entry?.timestamp, entry?.startedAt,
            entry?.startAt, entry?.at, entry?.retryAt);
    }
    attempts.sort((a, b) => a.at - b.at);
    for (const { entry, index, at, retryOnly } of attempts) {
        if (at === null) continue;
        const completedAt = causalFirstTimestamp(entry.completedAt, entry.endedAt, entry.endAt);
        const durationMs = causalDuration(entry.durationMs ?? entry.duration_ms);
        const tool = causalToolName(entry);
        // Some adapters silently cap the display detail at 80 characters.
        const identity = entry.target ?? entry.path ?? entry.command ?? entry.input;
        const target = identity ?? entry.detail;
        const comparable = identity != null || (typeof entry.detail === 'string' && entry.detail.length < 80);
        const key = comparable && target && !entry.detailTruncated && !entry.truncated && (entry.tool || entry.name)
            ? JSON.stringify([entry.tool || entry.name, target]) : null;
        const prior = key && previous.get(key);
        const toolExitCode = causalExitCode(entry.toolExitCode ?? entry.exitCode);
        const failed = Boolean(toolExitCode || entry.error || entry.isError || entry.failed
            || entry.status === 'error' || entry.status === 'failed');
        if (!retryOnly) {
            causalAddEvent(events, {
                kind: 'tool', at, durationMs, endAt: completedAt, label: tool,
                detail: causalText(entry.detail ?? entry.input ?? entry.command ?? target, tool),
                toolExitCode, failed, id: `tool:${index}`,
            });
            if (key) previous.set(key, { at, end: completedAt ?? at + (durationMs ?? 0), failed });
        }
        if (prior?.failed && prior.at < at && prior.end <= at
            && (retryOnly || causalRetryFlag(entry) || at - prior.end <= CAUSAL_WATERFALL_RETRY_WINDOW_MS)) {
            causalAddEvent(events, {
                kind: 'retry', at, label: 'Retry', detail: tool,
                durationMs: retryOnly ? durationMs : entry.retryDurationMs,
                endAt: retryOnly ? completedAt : null,
                id: retryOnly ? `retry-history:${index}` : `retry:${index}`,
            });
        }
    }

    causalChildren(session, options).forEach((child, index) => {
        const at = causalFirstTimestamp(
            child?.turnStartedAt,
            child?.startedAt,
            child?.startAt,
            child?.sessionStartedAt,
            child?.statusSince,
            child?.lastSessionActivity,
            child?.timestamp,
        );
        const name = causalText(child?.name || child?.agentName || child?.id, 'child');
        const explicitDuration = child?.durationMs ?? child?.lastTurnDurationMs;
        causalAddEvent(events, {
            kind: 'child',
            at,
            durationMs: explicitDuration,
            endAt: causalFirstTimestamp(child?.endedAt, child?.endAt, child?.completedAt),
            label: 'Child activity',
            detail: `${name}${child?.status ? ` · ${causalText(child.status)}` : ''}`,
            childId: child?.id ?? child?.sessionId ?? null,
            id: `child:${index}`,
        });
    });

    return events;
}

function causalEventPriority(kind) {
    return {
        turn: 0,
        permission: 1,
        tool: 2,
        retry: 3,
        child: 4,
        stall: 5,
    }[kind] ?? 9;
}

/**
 * Build a dependency-free, chronological waterfall model from the selected
 * session and its already-projected detail fields. No DOM, persistence, or
 * provider access is involved; callers may supply fetched tool/child arrays
 * through the options object without attaching them to the session payload.
 *
 * `width` is a 0..1 ratio against the longest elapsed row. `provenance` keeps
 * the panel's existing exact/inferred vocabulary while `source` and `derived`
 * make the timing distinction explicit to consumers.
 */
export function buildCausalWaterfall(session, { now = Date.now(), toolHistory, children } = {}) {
    const current = causalTimestamp(now) || Date.now();
    const cutoff = current - CAUSAL_WATERFALL_WINDOW_MS;
    const candidates = causalBaseEvents(session, { toolHistory, children })
        .filter(event => event.at >= cutoff && event.at <= current)
        .sort((a, b) => (
            (a.at - b.at)
            || (causalEventPriority(a.kind) - causalEventPriority(b.kind))
            || (a.order - b.order)
        ));
    if (!candidates.length) return [];

    const live = !session?.isDeparted && !session?.departedAt && !session?.isRecorded
        && !session?.sessionEndedAt && !session?.signalStale && !session?.resident
        && !['stale', 'unavailable'].includes(session?.freshness?.state)
        && !session?.turnEndedAt && !session?.turnEndedAtMs
        && (!session?.status || ['active', 'working', 'waiting_on_user'].includes(session.status))
        && (['working', 'tool_pending'].includes(session?.turnState)
            || ((!session?.turnState || session.turnState === 'unknown')
                && (['working', 'active'].includes(session?.status) || (session?.waitReason && session?.pendingTool))));
    const pendingSince = causalTimestamp(session?.pendingSince);
    const resolved = [];
    for (let index = 0; index < candidates.length; index++) {
        const event = candidates[index];
        const inferredToNow = Boolean(live && index === candidates.length - 1 && !event.durationReported
            && event.at >= (causalTimestamp(session.turnStartedAt) || 0)
            && (event.kind === 'turn' || event.kind === 'permission'
                || (event.kind === 'tool' && !event.failed && event.toolExitCode === undefined
                    && event.label === session.pendingTool
                    && (pendingSince === null || pendingSince === event.at))));
        let endAt = event.endAt;
        if (endAt === null) {
            // Timestamp-only history is a point on the timeline. Only a
            // matching live tail can acquire an inferred elapsed duration.
            endAt = event.durationMs !== null
                ? event.at + event.durationMs
                : (inferredToNow ? current : event.at);
        }
        endAt = Math.min(current, Math.max(event.at, endAt));
        const durationMs = event.durationReported || inferredToNow ? endAt - event.at : null;
        resolved.push({
            ...event,
            endAt,
            durationMs,
            ongoing: inferredToNow,
            provenance: event.durationReported ? 'exact' : 'inferred',
        });
    }

    const withStalls = [];
    let latestEnd = 0;
    let canInferGap = false;
    for (const event of resolved) {
        if (canInferGap && event.at - latestEnd >= CAUSAL_WATERFALL_STALL_MIN_MS) {
            withStalls.push({
                kind: 'stall',
                at: latestEnd,
                endAt: event.at,
                durationMs: event.at - latestEnd,
                durationReported: false,
                provenance: 'inferred',
                label: 'Stall',
                detail: 'No recorded activity',
                order: event.order - 0.5,
            });
        }
        withStalls.push(event);
        // A timestamp marks a call, not its completion. Its unknown running
        // time cannot establish the start of a subsequent idle interval.
        canInferGap = event.durationMs !== null;
        if (canInferGap) latestEnd = Math.max(latestEnd, event.endAt);
    }

    const maxDuration = Math.max(...withStalls.map(event => event.durationMs), 0);
    return withStalls
        .sort((a, b) => (
            (a.at - b.at)
            || (causalEventPriority(a.kind) - causalEventPriority(b.kind))
            || (a.order - b.order)
        ))
        .map((event, index) => {
            const width = maxDuration > 0 && event.durationMs !== null ? event.durationMs / maxDuration : 0;
            const row = {
                id: event.id || `${event.kind}:${event.at}:${index}`,
                kind: event.kind,
                at: event.at,
                ts: event.at,
                endAt: event.endAt,
                durationMs: event.durationMs,
                elapsedMs: event.durationMs,
                width,
                widthPercent: width * 100,
                label: event.label,
                detail: event.detail || event.label,
                provenance: event.provenance || (event.durationReported ? 'exact' : 'inferred'),
                source: event.durationReported ? 'reported' : 'derived',
                timingSource: event.durationReported ? 'reported' : 'derived',
                derived: event.durationReported !== true,
                providerReported: event.durationReported === true,
                ongoing: event.ongoing === true,
            };
            if (Number.isFinite(event.toolExitCode)) row.toolExitCode = event.toolExitCode;
            if (event.childId !== null && event.childId !== undefined) row.childId = String(event.childId);
            return row;
        });
}
