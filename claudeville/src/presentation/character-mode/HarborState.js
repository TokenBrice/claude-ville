// Harbor semantic state: the reducer from normalized git events to ships,
// push batches, replay floors, tombstones and anchorage claims, plus its
// pruning and snapshot. Pure: no canvas, no sprites, no colour registry
// (display names are injected through `options.repoDisplayName`), so it runs
// in node without the art graph. HarborLayout.js places what this module
// decides; HarborTraffic.js adapts agents into events and draws the result.
import {
    cleanCommitSubject,
    commitMessageFromCommand,
    normalizeRepoBranch,
    normalizePushStatus,
    projectNameFromPath,
    shortGitLabel,
} from '../shared/GitEventIdentity.js';
import {
    BERTHS,
    COAST_ANCHORAGE_SLOTS,
    COMMIT_LAGOON_ROUTE_BANDS,
    HARBOR_ANCHORAGE_VERSION,
    HARBOR_SLOT_FILL_ORDER,
    LOCAL_WATER_ROUTE_BANDS,
    QUAY_GROUPS,
    HARBOR_LANE_BAND_COUNT,
    HARBOR_ROADSTEAD_FALLBACK_TILE,
    buildDockLayoutFresh,
    compactRouteMetadata,
    composeInboundRouteTiles,
    composeWaterRouteTiles,
    departureExitId,
    harborCruiseSpeed,
    harborSailCruiseSpeed,
    harborSailDistance,
    harborSailRunMs,
    harborSailTimeAtDistance,
    harborWaterField,
    HARBOR_SAIL_ACCEL_MS,
    HARBOR_SAIL_MAX_MS,
    HARBOR_CORRIDOR_FAMILIES,
    composeWaterPath,
    harborCorridorFamily,
    harborHullClearance,
    roadsteadMooringTile,
    harborReturnPlan,
    harborReturnReachTiles,
    harborShipTier,
    planPackThresholds,
    harborHullLengthTiles,
    harborSailDurationMs,
    isCommitLagoonZone,
    repoAnchorageKey,
    routeGraphMetadata,
    routeLengthTiles,
    routeSeaLength,
    routeSeaTile,
    sampleRouteTile,
    stableHash,
    toWorld,
    waterRouteMetadataForBand,
} from './HarborLayout.js';

// The display name a ship or batch records when the caller injects none:
// the repo's basename, with the branch after a slash.
function defaultRepoDisplayName(project, branch = '') {
    const repo = shortGitLabel(projectNameFromPath(project), 16, '…');
    const normalizedBranch = normalizeRepoBranch(branch);
    return normalizedBranch ? `${repo}/${shortGitLabel(normalizedBranch, 10, '…')}` : repo;
}

const DEPARTURE_MS = 48000;
const DEPARTURE_STAGGER_MS = 720;
const FINALE_EFFECT_MS = 9000;
export const SCREEN_SUMMARY_MS = 16000;
const RECENT_PUSH_REPLAY_MS = 2 * 60 * 1000;
// A push's summary window past its last visible arrival, and a failed
// push's standing window (VillageDirector PUSH_FAILURE_WINDOW_MS = 25 s).
export const PUSH_SUMMARY_WINDOW_MS = SCREEN_SUMMARY_MS + FINALE_EFFECT_MS;
const HARBOR_REPLAY_GRACE_MS = 60 * 1000;
export const HARBOR_REPLAY_RETENTION_MS = RECENT_PUSH_REPLAY_MS + HARBOR_REPLAY_GRACE_MS;
export const MAX_HARBOR_SHIPS = 2048;
export const MAX_HARBOR_SEEN_EVENT_IDS = 2048;
export const MAX_HARBOR_PUSH_EVENTS = 1024;
export const MAX_HARBOR_BATCHES = 512;
export const MAX_HARBOR_REPO_QUAYS = 512;
export const MAX_HARBOR_EVENT_TOMBSTONES = 4096;
export const MAX_HARBOR_COMMIT_REPLAY_FLOORS = 1024;
export const MAX_HARBOR_OVERFLOW_DOCK_COUNTS = 512;
const MAX_HARBOR_EVENT_IDS_PER_SHIP = 64;
const MAX_HARBOR_LANDED_PUSH_REPOS = 512;
// Phase 3.1 — the landed-SHA publication history (`publishedCommitShas`,
// `publishedCommitIds`): bounded, oldest first out. Phase 3 fix — keyed by
// canonical repository (repo → key → record), each repo holding up to
// MAX_HARBOR_PUBLISHED_COMMITS_PER_REPO and the whole history
// MAX_HARBOR_PUBLISHED_COMMITS, so a 513-commit reduced-motion push keeps
// every sha and a 7-char sha in one repo never reads another's commit.
export const MAX_HARBOR_PUBLISHED_COMMITS_PER_REPO = 4096;
export const MAX_HARBOR_PUBLISHED_COMMITS = 8192;
// Phase 3 fix — the lane floors written only when a push lands
// (`commitPushFloors`), kept apart from the replay floors capacity eviction
// and scuttling also write (`commitReplayFloors`).
const MAX_HARBOR_COMMIT_PUSH_FLOORS = 1024;
const HARBOR_OVERFLOW_OTHER_KEY = '\x00other-repositories';
const COMMIT_EQUIVALENCE_WINDOW_MS = 10 * 60 * 1000;
// Phase 1.4 — a force push (`--force`, `--force-with-lease`,
// `--force-if-includes`) sails at this multiple of its base cruise, on the
// whole voyage: it replaces the offshore boost, never compounds with it.
export const FORCE_SPEED_SCALE = 1.35;

// Phase 1.4 — the one force-push predicate: `true` (`--force`), `'lease'`
// (`--force-with-lease`) and `'includes'` (`--force-if-includes`). Ships and
// batches keep the original wire value; every rule asks this.
export function isForcePush(flag) {
    return flag === true || flag === 'lease' || flag === 'includes';
}
// Phase 0.1 — the cast-off beat: lines in, the hull holding at its mooring,
// before a departure from rest gets under way (HarborTraffic re-exports it).
export const CAST_OFF_MS = 1500;
// The last stretch of a departure (ground tiles, locked to 6–8 t) over which
// the hull dissolves on the 4-step Bayer order; on a route too short to hold
// it, at most half the route (departureDissolveTiles), so a hull always
// sails clear of its slip whole first.
const DEPARTURE_DISSOLVE_TILES = 7;
// The first stretch of an arrival (ground tiles, locked to 3–4 t) over
// which an inbound hull reveals from the horizon.
export const ARRIVAL_REVEAL_TILES = 3.6;
// Trailing time a departed hull stays alive past its last visible texel
// (none: the hull retires at `visualEndAt`, never an invisible zombie).
export const DEPARTURE_WAKE_TAIL_MS = 0;
// Phase 1.2 — the offshore leg's cruise relative to the inner cruise: past
// the map's edge a hull stands out to open sea a quarter faster.
export const OFFSHORE_SPEED_SCALE = 1.25;
export const BOOMERANG_OUT_MS = 16000;
export const BOOMERANG_IN_MS = 12000;

// 5.11 — cancelled pushes return to berth half-speed with no collision flare.
export const CANCEL_RETURN_MS = 12000;
export const INBOUND_DURATION_MS = 20000;
// Phase 1.6 — an inbound cutter (pull, fetch, PR) sails in at a steady
// cruise between these (ground tiles/s): its arrival lasts its route to the
// mooring at INBOUND_CRUISE_TILES_PER_S, held to INBOUND_ARRIVAL_MIN_MS ..
// INBOUND_ARRIVAL_MAX_MS while the cruise stays in the band, and past it a
// long run (a far lagoon pull) simply sails at the band's top speed.
const INBOUND_CRUISE_TILES_PER_S = 0.96;
const INBOUND_CRUISE_MIN_TILES_PER_S = 0.82;
const INBOUND_CRUISE_MAX_TILES_PER_S = 1.1;
export const INBOUND_ARRIVAL_MIN_MS = 14000;
export const INBOUND_ARRIVAL_MAX_MS = 32000;
// How long a moored pull or fetch cutter lies at its mooring, counted from
// the moment it moored (`arrivedAt`), before it weighs anchor and exits.
export const INBOUND_MOORED_DWELL_MS = INBOUND_DURATION_MS;
// An inbound cutter's exit (Phase 1.6 `exiting`): it weighs anchor over
// this beat, then sails out along an open-sea corridor at its tier cruise.
export const INBOUND_EXIT_WEIGH_MS = 1500;
export const SCUTTLE_MS = 1500;

// W7.9 (SW-P9) — the pull-request cutter: `gh pr create` moors one at the
// outer roadstead for as long as an open PR plausibly waits (PR_SHIP_MOOR_MS
// from its creation), `gh pr merge` sails it in to a quay berth over
// PR_MERGE_SAIL_MS, where it lies PR_QUAY_HOLD_MS before retiring. Its one
// mark is a parchment pennant above the repo flag (no new hull art).
export const PR_SHIP_MOOR_MS = 2 * 60 * 60 * 1000;
export const PR_QUAY_HOLD_MS = 10 * 60 * 1000;
export const RELEASE_CONVOY_MIN_SHIPS = 2;
// Event kinds whose re-report under a seen id re-applies when its signature
// (outcome, URL, scan) changes: commits (X-4) and inbound commands (VB-3).
const SETTLING_EVENT_TYPES = new Set(['commit', 'pull', 'fetch', 'pr']);

// The repo identity of a normalized event (wire contract v1): the server's
// `repoRoot` when it resolved one, else the session project. The reducer
// works on events whose `project` is that key; `checkout` keeps the path the
// command ran in.
export function harborRepoKey(event = {}) {
    return String(event.repoRoot || event.project || 'unknown');
}

function harborRepoEvent(event) {
    if (!event.repoRoot || event.repoRoot === event.project) return event;
    return { ...event, project: event.repoRoot, checkout: event.checkout || event.project };
}

const REF_STATUS_OUTCOME = Object.freeze({ ok: 'success', 'up-to-date': 'success', rejected: 'rejected', failed: 'failed' });

// Per-ref partial acceptance: a push whose refs report different outcomes
// (main rejected, feature accepted) acts as one push per outcome, so the
// accepted branch sails and the rejected one boomerangs. Landed shas belong
// to the accepted part.
function splitPartialPush(event) {
    if (event.type !== 'push' || !Array.isArray(event.refs) || event.refs.length < 2) return [event];
    const groups = new Map();
    for (const ref of event.refs) {
        const outcome = REF_STATUS_OUTCOME[String(ref?.status || '').toLowerCase()] || '';
        const list = groups.get(outcome) || [];
        list.push(ref);
        groups.set(outcome, list);
    }
    if (groups.size < 2 || groups.has('')) return [event];
    return [...groups.entries()].map(([outcome, refs]) => {
        const success = outcome === 'success';
        const part = {
            ...event,
            id: `${event.id}#${outcome}`,
            branch: normalizeRepoBranch(refs.find(ref => ref?.tag !== true && ref?.deleted !== true)?.src || ''),
            refs,
            status: outcome,
            success,
            exitCode: success ? 0 : (event.exitCode || 1),
        };
        if (!success) delete part.landedShas;
        return part;
    });
}

// Every branch an event names: a scanned commit's `branches` set (first
// entry = `branch`), else its single branch.
function eventBranches(event = {}) {
    const names = new Set(Array.isArray(event.branches) ? event.branches.map(normalizeRepoBranch).filter(Boolean) : []);
    const branch = eventBranch(event);
    if (branch) names.add(branch);
    return [...names];
}

export function eventBranch(event = {}) {
    return normalizeRepoBranch(event.branch || event.targetRef || '');
}

export function trafficIdentity(project, branch = '') {
    return `${String(project || 'unknown')}\x1f${normalizeRepoBranch(branch)}`;
}

export const HARBOR_CLEAN_LABEL_CACHE_LIMIT = 512;
const _cleanCommitLabelCache = new Map();

function boundedCacheValue(cache, key, create, limit) {
    if (cache.has(key)) return cache.get(key);
    const value = create();
    cache.set(key, value);
    if (cache.size > limit) cache.delete(cache.keys().next().value);
    return value;
}

export function cachedCleanCommitSubject(value) {
    const key = String(value || '');
    return boundedCacheValue(
        _cleanCommitLabelCache,
        key,
        () => cleanCommitSubject(key),
        HARBOR_CLEAN_LABEL_CACHE_LIMIT,
    );
}

function boundedEventConfidence(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    return Math.max(0, Math.min(1, numeric));
}

function gitEventSourceLabel(event = {}) {
    const explicit = event.source || event.eventSource || event.sourceType || event.origin || '';
    if (explicit) return String(explicit);
    if (event.command) return 'command-parser';
    return event.inferred === true ? 'inferred' : 'observed';
}

export function gitEventStatusLabel(event = {}) {
    if (event.type === 'push') return normalizePushStatus(event);
    if (event.status) return String(event.status);
    if (event.success === true) return 'success';
    if (event.success === false) return 'failed';
    return 'unknown';
}

function gitEventRefLabel(event = {}, branch = '') {
    return String(event.ref || event.refspec || event.targetRef || branch || event.upstream || '');
}

function gitEventDebugMetadata(event = {}, branch = '') {
    const inferred = event.inferred === true;
    return {
        gitKind: event.type ? String(event.type) : '',
        eventStatus: gitEventStatusLabel(event),
        remote: event.remote ? String(event.remote) : '',
        ref: gitEventRefLabel(event, branch),
        refspec: event.refspec ? String(event.refspec) : '',
        source: gitEventSourceLabel(event),
        sourceId: event.sourceId ? String(event.sourceId) : '',
        confidence: boundedEventConfidence(event.confidence),
        inferred,
        observed: event.observed === true || (!inferred && event.observed !== false),
        sessionId: event.sessionId ? String(event.sessionId) : '',
        agentId: event.agentId ? String(event.agentId) : '',
        agentName: event.agentName ? String(event.agentName) : '',
        completedAt: Number(event.completedAt || event.completed_at || 0) || 0,
    };
}

function inboundGitLabel(event = {}, branch = '') {
    const type = event.type === 'fetch' ? 'fetch' : 'pull';
    const parts = [type, event.remote || '', event.targetRef || event.ref || event.refspec || branch || ''].filter(Boolean);
    return shortGitLabel(parts.join(' '), 22, '…') || type;
}

function rotateIndexes(indexes, offset) {
    const list = Array.isArray(indexes) ? indexes : [];
    if (list.length <= 1) return [...list];
    const start = Math.abs(offset || 0) % list.length;
    return [...list.slice(start), ...list.slice(0, start)];
}

// A docked commit hull a pass with no events never touches (no lifecycle
// clock runs on it), already in the form a clone gives it.
function dockedHullStands(ship) {
    return ship.status === 'docked' && !ship.isInbound
        && Array.isArray(ship.eventIds) && ship.eventIds.length <= MAX_HARBOR_EVENT_IDS_PER_SHIP
        && Array.isArray(ship.branches) && Array.isArray(ship.shas)
        && ship.convoy !== undefined && !ship.route?.waypoints;
}

// `shareDocked`: the caller only runs clocks, so docked commit hulls carry
// over as they are instead of being copied.
export function cloneState(previous = {}, { shareDocked = false } = {}) {
    previous = previous || {};
    const seenEventIds = previous.seenEventIds instanceof Set
        ? new Set(previous.seenEventIds)
        : new Set(previous.seenEventIds || []);
    const sourceShips = previous.ships instanceof Map
        ? previous.ships.entries()
        : Object.entries(previous.ships || {});
    const ships = new Map();
    for (const [id, ship] of sourceShips) {
        if (shareDocked && dockedHullStands(ship)) {
            ships.set(id, ship);
            continue;
        }
        ships.set(id, {
            ...ship,
            eventIds: Array.isArray(ship.eventIds) ? [...ship.eventIds] : [ship.id].filter(Boolean),
            branches: Array.isArray(ship.branches) ? [...ship.branches] : [normalizeRepoBranch(ship.branch)].filter(Boolean),
            shas: Array.isArray(ship.shas) ? [...ship.shas] : [normalizeSha(ship.sha)].filter(Boolean),
            route: compactRouteMetadata(ship.route),
            convoy: ship.convoy ? { ...ship.convoy } : null,
        });
    }
    const sourceBatches = previous.batches instanceof Map
        ? previous.batches.entries()
        : Object.entries(previous.batches || {});
    const batches = new Map();
    for (const [id, batch] of sourceBatches) {
        const next = {
            ...batch,
            shipIds: Array.isArray(batch.shipIds) ? [...batch.shipIds] : [],
            ...(Array.isArray(batch.acceptedShipIds) ? { acceptedShipIds: [...batch.acceptedShipIds] } : null),
            route: compactRouteMetadata(batch.route),
            convoy: batch.convoy ? { ...batch.convoy } : null,
        };
        if (Array.isArray(batch.sealedOriginPoints)) {
            next.sealedOriginPoints = batch.sealedOriginPoints.map(p => (p.shipId ? { x: p.x, y: p.y, shipId: p.shipId } : { x: p.x, y: p.y }));
        }
        batches.set(id, next);
    }
    const sourcePushEvents = previous.pushEvents instanceof Map
        ? previous.pushEvents.entries()
        : Object.entries(previous.pushEvents || {});
    const pushEvents = new Map();
    for (const [id, pushEvent] of sourcePushEvents) {
        pushEvents.set(id, { ...pushEvent });
    }
    const sourceRepoQuays = previous.repoQuays instanceof Map
        ? previous.repoQuays.entries()
        : Object.entries(previous.repoQuays || {});
    const repoQuays = new Map();
    for (const [project, quayIndex] of sourceRepoQuays) {
        repoQuays.set(project, Number.isFinite(Number(quayIndex)) ? Number(quayIndex) : 0);
    }
    const sourceSeenEventTimes = previous.seenEventTimes instanceof Map
        ? previous.seenEventTimes.entries()
        : Object.entries(previous.seenEventTimes || {});
    const seenEventTimes = new Map();
    for (const [id, timestamp] of sourceSeenEventTimes) {
        const value = Number(timestamp);
        if (id && Number.isFinite(value)) seenEventTimes.set(id, value);
    }
    const sourceSeenEventSignatures = previous.seenEventSignatures instanceof Map
        ? previous.seenEventSignatures.entries()
        : Object.entries(previous.seenEventSignatures || {});
    const seenEventSignatures = new Map();
    for (const [id, signature] of sourceSeenEventSignatures) {
        if (id && seenEventIds.has(id)) seenEventSignatures.set(id, String(signature));
    }
    const containmentRepos = new Set(previous.containmentRepos instanceof Set
        ? previous.containmentRepos
        : (previous.containmentRepos || []));
    const sourceLastLandedPushAt = previous.lastLandedPushAt instanceof Map
        ? previous.lastLandedPushAt.entries()
        : Object.entries(previous.lastLandedPushAt || {});
    const lastLandedPushAt = new Map();
    for (const [project, timestamp] of sourceLastLandedPushAt) {
        const value = Number(timestamp);
        if (project && Number.isFinite(value) && value > 0) lastLandedPushAt.set(project, value);
    }
    const sourceEventTombstones = previous.eventTombstones instanceof Map
        ? previous.eventTombstones.entries()
        : Object.entries(previous.eventTombstones || {});
    const eventTombstones = new Map();
    for (const [id, tombstone] of sourceEventTombstones) {
        if (!id) continue;
        // Tombstones and floors are replaced, never edited: shared.
        eventTombstones.set(id, typeof tombstone === 'object' && tombstone
            ? tombstone
            : { removedAt: Number(tombstone) || 0 });
    }
    const sourceCommitReplayFloors = previous.commitReplayFloors instanceof Map
        ? previous.commitReplayFloors.entries()
        : Object.entries(previous.commitReplayFloors || {});
    const commitReplayFloors = new Map();
    for (const [identity, floor] of sourceCommitReplayFloors) {
        const eventTime = Number(typeof floor === 'object' ? floor?.eventTime : floor);
        if (!identity || !Number.isFinite(eventTime) || eventTime <= 0) continue;
        commitReplayFloors.set(identity, typeof floor === 'object' && floor
            ? (floor.eventTime === eventTime ? floor : { ...floor, eventTime })
            : { eventTime, recordedAt: 0 });
    }
    const sourceOverflowDockCounts = previous.overflowDockCounts instanceof Map
        ? previous.overflowDockCounts.entries()
        : Object.entries(previous.overflowDockCounts || {});
    const overflowDockCounts = new Map();
    for (const [identity, overflow] of sourceOverflowDockCounts) {
        const count = Math.max(0, Number(overflow?.count || 0));
        if (!identity || count <= 0) continue;
        const items = Array.isArray(overflow.items) ? overflow.items.map(item => ({ ...item, eventIds: [...(item.eventIds || [])], shas: [...(item.shas || [])] })) : undefined;
        overflowDockCounts.set(identity, { ...overflow, count, ...(items ? { items } : null) });
    }
    const sourceCommitPushFloors = previous.commitPushFloors instanceof Map
        ? previous.commitPushFloors.entries()
        : Object.entries(previous.commitPushFloors || {});
    const commitPushFloors = new Map();
    for (const [identity, floor] of sourceCommitPushFloors) {
        const eventTime = Number(typeof floor === 'object' ? floor?.eventTime : floor);
        if (!identity || !Number.isFinite(eventTime) || eventTime <= 0) continue;
        commitPushFloors.set(identity, typeof floor === 'object' && floor
            ? (floor.eventTime === eventTime ? floor : { ...floor, eventTime })
            : { eventTime, recordedAt: 0 });
    }
    const publishedCommitShas = clonePublishedHistory(previous.publishedCommitShas, normalizeSha);
    const publishedCommitIds = clonePublishedHistory(previous.publishedCommitIds, id => String(id || ''));
    const sourceRepoAnchorages = previous.repoAnchorages instanceof Map
        ? previous.repoAnchorages.entries()
        : Object.entries(previous.repoAnchorages || {});
    const repoAnchorages = new Map();
    for (const [project, slot] of sourceRepoAnchorages) {
        const index = Number(slot);
        if (!project || !Number.isInteger(index) || index < 0 || index >= COAST_ANCHORAGE_SLOTS.length) continue;
        repoAnchorages.set(project, index);
    }
    const state = {
        seenEventIds,
        seenEventTimes,
        seenEventSignatures,
        lastLandedPushAt,
        containmentRepos,
        eventTombstones,
        commitReplayFloors,
        commitPushFloors,
        publishedCommitShas,
        publishedCommitIds,
        overflowDockCounts,
        ships,
        batches,
        pushEvents,
        repoQuays,
        repoAnchorages,
        nextSequence: Number.isFinite(previous.nextSequence) ? previous.nextSequence : ships.size,
        nextBatchSequence: Number.isFinite(previous.nextBatchSequence) ? previous.nextBatchSequence : batches.size,
        anchorageVersion: HARBOR_ANCHORAGE_VERSION,
        packThresholds: new Map(previous.packThresholds instanceof Map ? previous.packThresholds : []),
    };
    if ((Number(previous.anchorageVersion) || 1) < HARBOR_ANCHORAGE_VERSION) migrateRepoAnchorages(state);
    return state;
}

// Phase 3.1 — a published-history map, Phase 3 fix: repo-scoped
// (canonical repo → Map(key → { project, branch, pushEventId, publishedAt })).
// Reads a nested Map, a nested entries object (repo → keys or entries) or a
// legacy flat history, whose records each carry their `project` (a flat key
// with no project cannot be scoped and is dropped); keys normalized, bounded
// per repo and in total, oldest first out.
function isPublishedRecord(value) {
    return Boolean(value) && typeof value === 'object' && !(value instanceof Map) && !(value instanceof Set) && !Array.isArray(value)
        && ('publishedAt' in value || 'pushEventId' in value);
}

function publishedEntries(container) {
    if (container instanceof Map) return [...container.entries()];
    if (container instanceof Set) return [...container].map(key => [key, null]);
    if (Array.isArray(container)) return container.map(item => (Array.isArray(item) ? item : [item, null]));
    if (container && typeof container === 'object') return Object.entries(container);
    return [];
}

// Copy-on-write: a history this module built shares its per-repo maps (and
// their records, which are never edited) with its clones, and whichever state
// first writes to a repo copies that repo's map alone. Each history's entry
// here is the set of repos whose map it alone holds.
const _ownedPublishedRepos = new WeakMap();

function ownPublishedRepo(history, repo) {
    const keys = history.get(repo);
    const owned = _ownedPublishedRepos.get(history);
    if (!keys || !owned || owned.has(repo)) return keys;
    const copy = new Map(keys);
    history.set(repo, copy);
    owned.add(repo);
    return copy;
}

function clonePublishedHistory(source, normalizeKey) {
    const out = new Map(_ownedPublishedRepos.has(source) ? source : null);
    _ownedPublishedRepos.set(out, new Set());
    if (_ownedPublishedRepos.has(source)) {
        _ownedPublishedRepos.set(source, new Set());
        return out;
    }
    // A foreign (serialized or legacy) history: normalized entry by entry.
    for (const [rawRepo, value] of publishedEntries(source)) {
        if (isPublishedRecord(value)) {
            // A legacy flat entry: its record names its repo.
            const repo = String(value.project || '');
            if (repo) rememberPublished(out, repo, normalizeKey(rawRepo), { ...value }, true);
            continue;
        }
        if (value == null || typeof value !== 'object') continue;
        const repo = String(rawRepo || '');
        if (!repo) continue;
        for (const [rawKey, record] of publishedEntries(value)) {
            const copy = record && typeof record === 'object' ? { ...record } : { project: repo, publishedAt: Number(record) || 0 };
            rememberPublished(out, repo, normalizeKey(rawKey), copy, true);
        }
    }
    return out;
}

function publishedHistorySize(history) {
    let total = 0;
    for (const keys of history.values()) total += keys.size || 0;
    return total;
}

// Records `key` under `repo` (first publication wins unless `refresh`), the
// repo moving to the newest end; bounded per repo, then in total (the
// oldest repo's oldest key first).
function rememberPublished(history, repo, key, record, refresh = false) {
    if (!repo || !key) return;
    if (history.get(repo)?.has(key) && !refresh) return;
    let keys = ownPublishedRepo(history, repo);
    if (!keys) {
        keys = new Map();
        _ownedPublishedRepos.get(history)?.add(repo);
    }
    history.delete(repo);
    history.set(repo, keys);
    keys.delete(key);
    keys.set(key, record);
    while (keys.size > MAX_HARBOR_PUBLISHED_COMMITS_PER_REPO) keys.delete(keys.keys().next().value);
    let total = publishedHistorySize(history);
    while (total > MAX_HARBOR_PUBLISHED_COMMITS) {
        const oldestRepo = history.keys().next().value;
        const oldestKeys = ownPublishedRepo(history, oldestRepo);
        if (oldestKeys.size) oldestKeys.delete(oldestKeys.keys().next().value);
        if (!oldestKeys.size) history.delete(oldestRepo);
        total -= 1;
    }
}

// Phase 3.1 — the landed-SHA publication history: every commit SHA and
// commit event id a successful push carried (its verified `landedShas`
// and the hulls it sailed), kept apart from the scuttle/eviction
// tombstones and the lane floors, so a commit reads as pushed after its
// hull retired, under reduced motion, or after capacity eviction. Scoped to
// the push's canonical repository.
export function recordPublishedCommits(state, event, ships = [], target = pushTarget(event), now = Date.now()) {
    if (!(state.publishedCommitShas instanceof Map)) state.publishedCommitShas = new Map();
    if (!(state.publishedCommitIds instanceof Map)) state.publishedCommitIds = new Map();
    const repo = harborRepoKey(event);
    const record = {
        project: repo,
        pushEventId: String(event?.id || ''),
        publishedAt: pushCompletedAt(event) || now,
    };
    for (const sha of target?.landed || []) rememberPublished(state.publishedCommitShas, repo, normalizeSha(sha), { ...record });
    for (const ship of ships) {
        if (!ship || ship.isInbound) continue;
        const shipRepo = String(ship.project || repo);
        const shipRecord = { ...record, project: shipRepo, branch: ship.branch || '', sha: normalizeSha(ship.sha) };
        for (const sha of shipShas(ship)) rememberPublished(state.publishedCommitShas, shipRepo, normalizeSha(sha), { ...shipRecord });
        for (const id of new Set([ship.id, ...(ship.eventIds || [])].filter(Boolean))) {
            rememberPublished(state.publishedCommitIds, shipRepo, String(id), { ...shipRecord });
        }
    }
}

// The published keys of one repo, whatever the container (a state's Map
// of Maps, or a test stub's Map of Sets / arrays).
function publishedKeysFor(history, repo) {
    if (!history || typeof history.get !== 'function') return null;
    const keys = history.get(repo);
    return keys && (typeof keys.has === 'function' || Array.isArray(keys)) ? keys : null;
}

function keysHave(keys, key) {
    if (!keys || !key) return false;
    return typeof keys.has === 'function' ? keys.has(key) : keys.includes(key);
}

function keysOf(keys) {
    if (!keys) return [];
    if (keys instanceof Map) return keys.keys();
    if (keys instanceof Set) return keys.values();
    return Array.isArray(keys) ? keys : [];
}

// The one symmetric SHA matcher: a 7+-char sha and its full form are one
// commit whichever side is short (the published key or the event's).
function publishedShaMatches(keys, sha) {
    const wanted = normalizeSha(sha);
    if (!keys || !wanted) return false;
    if (keysHave(keys, wanted)) return true;
    if (wanted.length < 7) return false;
    if (wanted.length >= FULL_SHA_LENGTH) {
        // A full sha against a short published one: its prefixes.
        for (let length = 7; length < wanted.length; length++) {
            if (keysHave(keys, wanted.slice(0, length))) return true;
        }
        return false;
    }
    for (const value of keysOf(keys)) {
        if (shasMatch(normalizeSha(value), wanted)) return true;
    }
    return false;
}

// Whether a commit event (its id, or its sha short or full) is in its own
// canonical repository's landed publication history. Guarded for states
// without one.
export function harborCommitPublished(state, event = {}) {
    if (!state || !event) return false;
    const repo = harborRepoKey(event);
    const id = String(event?.id || '');
    if (id && keysHave(publishedKeysFor(state.publishedCommitIds, repo), id)) return true;
    return publishedShaMatches(publishedKeysFor(state.publishedCommitShas, repo), event?.sha);
}

// D2 — a state laid out under an older claim order (before the pier berths)
// re-claims once: its most active repos (most docked ships, then the latest
// commit) move into free slots that the current order would hand out
// before the slot they hold, best first. Docked ships then sail to the new
// moorings by the renderer's water relocation.
function migrateRepoAnchorages(state) {
    if (!state.repoAnchorages.size) return;
    const activity = new Map();
    for (const ship of state.ships.values()) {
        if (ship.status !== 'docked') continue;
        const key = repoAnchorageKey(ship.project);
        const entry = activity.get(key) || { docked: 0, latest: 0 };
        entry.docked += 1;
        entry.latest = Math.max(entry.latest, Number(ship.eventTime) || 0);
        activity.set(key, entry);
    }
    const rank = (slot) => HARBOR_SLOT_FILL_ORDER.indexOf(slot);
    const repos = [...state.repoAnchorages.keys()].sort((a, b) => {
        const x = activity.get(a) || { docked: 0, latest: 0 };
        const y = activity.get(b) || { docked: 0, latest: 0 };
        return (y.docked - x.docked) || (y.latest - x.latest) || a.localeCompare(b);
    });
    for (const key of repos) {
        const held = state.repoAnchorages.get(key);
        const used = new Set(state.repoAnchorages.values());
        const better = HARBOR_SLOT_FILL_ORDER.find(slot => !used.has(slot) && rank(slot) < rank(held));
        if (better != null) state.repoAnchorages.set(key, better);
    }
}

// Home Waters allocation lives in the semantic state so the dock layout, the
// push reducer (departure start tiles) and the buoy drawables all agree on
// which coastal slot a repo owns. First come keeps its slot until it has no
// docked ships and no live agent; slots are claimed in COAST_ANCHORAGE_SLOTS
// order so the fleet spreads along the coast. Returns the slot index or null
// when the pool is exhausted (the repo then docks in the Commit Lagoon).
function ensureRepoAnchorage(state, project) {
    const key = repoAnchorageKey(project);
    const existing = state.repoAnchorages.get(key);
    if (Number.isInteger(existing)) return existing;
    const used = new Set(state.repoAnchorages.values());
    // D2 — the Harbor's pier berths first, the lagoon and coast after.
    for (const slot of HARBOR_SLOT_FILL_ORDER) {
        if (used.has(slot)) continue;
        state.repoAnchorages.set(key, slot);
        return slot;
    }
    return null;
}

function syncRepoAnchorages(state, activeProjects = null) {
    const keep = new Set();
    for (const ship of state.ships.values()) {
        // VB-2 — a docked pull hull, like an anchored fetch, never holds a slot.
        if (ship.status === 'docked' && !ship.isInbound) keep.add(repoAnchorageKey(ship.project));
    }
    for (const project of activeProjects || []) keep.add(repoAnchorageKey(project));
    for (const key of [...state.repoAnchorages.keys()]) {
        if (!keep.has(key)) state.repoAnchorages.delete(key);
    }
    for (const key of keep) ensureRepoAnchorage(state, key);
}

function markHarborEventSeen(state, event, now) {
    if (!event?.id) return;
    state.seenEventIds.add(event.id);
    const eventTime = Number(event.timestamp);
    state.seenEventTimes.set(event.id, Number.isFinite(eventTime) && eventTime > 0 ? eventTime : now);
}

function harborEventStatus(event = {}) {
    return gitEventStatusLabel(event).toLowerCase();
}

function tombstoneHarborEvent(state, event, now, overrides = {}) {
    const id = typeof event === 'string' ? event : event?.id;
    if (!id) return;
    const source = typeof event === 'object' && event ? event : {};
    const eventTime = Number(overrides.eventTime ?? source.timestamp ?? source.eventTime ?? 0) || 0;
    const tombstone = {
        type: String(overrides.type || source.type || ''),
        status: String(overrides.status || source.status || ''),
        eventTime,
        removedAt: now,
    };
    state.eventTombstones.delete(id);
    state.eventTombstones.set(id, tombstone);
    while (state.eventTombstones.size > MAX_HARBOR_EVENT_TOMBSTONES) {
        state.eventTombstones.delete(state.eventTombstones.keys().next().value);
    }
}

function harborEventIsTombstoned(state, event) {
    const tombstone = state.eventTombstones.get(event?.id);
    if (!tombstone) return false;
    if (event.type !== 'push') return true;
    if (tombstone.type && tombstone.type !== 'push') return false;
    return String(tombstone.status || 'unknown').toLowerCase() === harborEventStatus(event);
}

function recordCommitReplayFloor(state, project, branch, eventTime, now) {
    const timestamp = Number(eventTime);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return;
    const identity = trafficIdentity(project, branch);
    const previous = state.commitReplayFloors.get(identity);
    const next = {
        eventTime: Math.max(timestamp, Number(previous?.eventTime || 0)),
        recordedAt: now,
    };
    state.commitReplayFloors.delete(identity);
    state.commitReplayFloors.set(identity, next);
    while (state.commitReplayFloors.size > MAX_HARBOR_COMMIT_REPLAY_FLOORS) {
        state.commitReplayFloors.delete(state.commitReplayFloors.keys().next().value);
    }
}

// Phase 3 fix (Astra #10) — the lane floor a landed push writes, and only a
// landed push: capacity eviction and scuttling never reach it, so an
// evicted unpushed commit never reads as pushed.
function recordCommitPushFloor(state, project, branch, eventTime, now) {
    const timestamp = Number(eventTime);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return;
    if (!(state.commitPushFloors instanceof Map)) state.commitPushFloors = new Map();
    const identity = trafficIdentity(project, branch);
    const previous = state.commitPushFloors.get(identity);
    state.commitPushFloors.delete(identity);
    state.commitPushFloors.set(identity, {
        eventTime: Math.max(timestamp, Number(previous?.eventTime || 0)),
        recordedAt: now,
    });
    while (state.commitPushFloors.size > MAX_HARBOR_COMMIT_PUSH_FLOORS) {
        state.commitPushFloors.delete(state.commitPushFloors.keys().next().value);
    }
}

// S-H2 — a floor applies to its own (repo, branch) lane only. A branch-less
// floor (a retired branch-less ship) never reaches a named branch, so no
// push or retirement can silently drop another branch's late commits.
// P1-1 — once a repo's pushes carry verified `landedShas`, a sha-bearing
// commit is judged by sha publication only: a lane floor would also bury a
// commit the server explicitly left out of the landed set.
function commitIsAtOrBelowReplayFloor(state, event, containment = false) {
    const eventTime = Number(event?.timestamp);
    if (!Number.isFinite(eventTime) || eventTime <= 0) return false;
    if (containment && normalizeSha(event.sha)) return false;
    const floor = Number(state.commitReplayFloors.get(trafficIdentity(event.project, eventBranch(event)))?.eventTime || 0);
    return floor > 0 && eventTime <= floor;
}

const MAX_OVERFLOW_ITEMS = 256;

// Items are a bounded sample for targeted pushes. Counts and time spans
// cover the entire lane, even after older items have fallen out of the sample.
function mergeHarborOverflowRecord(target, source, now) {
    if (Array.isArray(target.items) || Array.isArray(source.items)) {
        const merged = [...(target.items || []), ...(source.items || [])];
        target.items = merged.slice(-MAX_OVERFLOW_ITEMS);
    }
    target.count = Math.max(0, Number(target.count || 0)) + Math.max(0, Number(source.count || 0));
    target.failedCount = Math.max(0, Number(target.failedCount || 0)) + Math.max(0, Number(source.failedCount || 0));
    const earliest = [target.earliestEventTime, source.earliestEventTime]
        .map(Number)
        .filter(value => Number.isFinite(value) && value > 0);
    target.earliestEventTime = earliest.length ? Math.min(...earliest) : 0;
    target.latestEventTime = Math.max(Number(target.latestEventTime || 0), Number(source.latestEventTime || 0));
    target.updatedAt = now;
    return target;
}

function foldHarborOverflowRecord(state, record, now) {
    const other = state.overflowDockCounts.get(HARBOR_OVERFLOW_OTHER_KEY) || {
        project: 'Additional repositories',
        branch: '',
        waitingZone: 'harbor',
        quayIndex: 0,
        count: 0,
        failedCount: 0,
        earliestEventTime: 0,
        latestEventTime: 0,
        aggregate: true,
        items: [],
    };
    state.overflowDockCounts.delete(HARBOR_OVERFLOW_OTHER_KEY);
    state.overflowDockCounts.set(HARBOR_OVERFLOW_OTHER_KEY, mergeHarborOverflowRecord(other, record, now));
}

function pruneHarborOverflowDockCounts(state, now) {
    while (state.overflowDockCounts.size > MAX_HARBOR_OVERFLOW_DOCK_COUNTS) {
        const entry = [...state.overflowDockCounts.entries()]
            .find(([identity]) => identity !== HARBOR_OVERFLOW_OTHER_KEY);
        if (!entry) break;
        state.overflowDockCounts.delete(entry[0]);
        foldHarborOverflowRecord(state, entry[1], now);
    }
}

function recordHarborDockOverflow(state, ship, now) {
    const project = String(ship?.project || 'unknown');
    const branch = normalizeRepoBranch(ship?.branch || ship?.targetRef || '');
    const waitingZone = ship?.waitingZone || 'harbor';
    const identity = `${trafficIdentity(project, branch)}\x1f${waitingZone}`;
    const eventTime = Number(ship?.eventTime || 0);
    const failed = ship?.pushStatus === 'failed';
    const item = {
        project,
        branch,
        checkout: ship?.checkout || '',
        eventIds: [...(ship?.eventIds || (ship?.id ? [ship.id] : []))],
        shas: shipShas(ship),
        eventTime,
        failed,
    };
    const record = state.overflowDockCounts.get(identity) || {
        project,
        branch,
        waitingZone,
        quayIndex: Number.isFinite(Number(ship?.quayIndex)) ? Number(ship.quayIndex) : 0,
        count: 0,
        failedCount: 0,
        earliestEventTime: eventTime,
        latestEventTime: eventTime,
        aggregate: false,
        items: [],
    };
    mergeHarborOverflowRecord(record, {
        count: 1,
        failedCount: failed ? 1 : 0,
        earliestEventTime: eventTime,
        latestEventTime: eventTime,
        items: [item],
    }, now);
    state.overflowDockCounts.delete(identity);
    if (state.overflowDockCounts.size >= MAX_HARBOR_OVERFLOW_DOCK_COUNTS) {
        foldHarborOverflowRecord(state, record, now);
    } else {
        state.overflowDockCounts.set(identity, record);
    }
    pruneHarborOverflowDockCounts(state, now);
}

function overflowItemMatchesPush(item, event, pushTime, target) {
    if (!item || item.project !== event.project || !target.cargo) return false;
    if (target.landed.length) {
        if (item.shas?.length) return item.shas.some(sha => target.landed.some(landed => shasMatch(sha, landed)));
        // Containment-only push for a sha-less overflow item on the same repo/branch.
        if (target.branches.size && item.branch && !target.branches.has(item.branch)) return false;
        const itemTime = Number(item.eventTime || 0);
        return !pushTime || !itemTime || itemTime <= pushTime;
    }
    if (target.branches.size) {
        if (!item.branch || !target.branches.has(item.branch)) return false;
    } else if (item.branch) {
        return false;
    }
    const itemTime = Number(item.eventTime || 0);
    return !pushTime || !itemTime || itemTime <= pushTime;
}

function clearHarborDockOverflowForPush(state, event, pushTime, target = pushTarget(event), now = pushTime || 0) {
    for (const [identity, record] of state.overflowDockCounts) {
        if (Array.isArray(record.items)) {
            const before = record.count;
            record.items = record.items.filter(item => {
                if (!overflowItemMatchesPush(item, event, pushTime, target)) return true;
                record.count--;
                if (item.failed) record.failedCount = Math.max(0, (record.failedCount || 0) - 1);
                record.updatedAt = now;
                return false;
            });
            if (record.count === before) continue;
            if (record.count <= 0) state.overflowDockCounts.delete(identity);
            else if (record.count === record.items.length) {
                const times = record.items.map(item => item.eventTime).filter(time => time > 0);
                record.earliestEventTime = times.length ? Math.min(...times) : 0;
                record.latestEventTime = times.length ? Math.max(...times) : 0;
            }
            continue;
        }
        if (record.aggregate) continue;
        const matched = Boolean(pushMatchesShip(event, record, target))
            || (target.landed.length > 0 && record.project === event.project
                && (!target.branches.size || !record.branch || target.branches.has(record.branch)));
        if (!matched) continue;
        const latest = Number(record.latestEventTime || 0);
        if (!pushTime || !latest || latest <= pushTime) state.overflowDockCounts.delete(identity);
    }
}

function reconcileHarborOverflowOnComplete(state, sorted, index, pushHistory, now) {
    if (!state.overflowDockCounts.size) return;
    const byLane = new Map();
    const sampled = new Map();
    const aggregate = state.overflowDockCounts.get(HARBOR_OVERFLOW_OTHER_KEY);
    for (const record of state.overflowDockCounts.values()) {
        if (!record.aggregate) byLane.set(trafficIdentity(record.project, record.branch), record);
        for (const item of record.items || []) {
            for (const id of item.eventIds) sampled.set(id, { record, item });
        }
    }

    // Reconstruct evicted cargo from the complete snapshot. Reuse the
    // reducer's identity index to exclude live hulls and fold duplicate
    // observations (including short/full SHA pairs) just as docking does.
    const represented = new Set();
    for (const ship of state.ships.values()) {
        for (const id of ship.eventIds || [ship.id]) represented.add(id);
    }
    const reports = new Map();
    for (const event of sorted) {
        if (event.type === 'commit' && !represented.has(event.id)) reports.set(event.id, event);
    }
    const evicted = new Map();
    for (const event of reports.values()) {
        if (commitEventFailed(event) || !commitEventLanded(event)) continue;
        const lane = trafficIdentity(event.project, eventBranch(event));
        const sample = sampled.get(event.id);
        const record = sample?.record || byLane.get(lane) || aggregate;
        if (!record || harborCommitPublished(state, event)) continue;
        const containment = pushHistory.landed.has(event.project) || state.containmentRepos.has(event.project)
            || (hasScanSeq(event) && event.scannedAt > 0);
        if (firstPublicationForCommit(event, pushHistory, containment)) continue;
        if (!(containment && normalizeSha(event.sha)) && event.timestamp > 0
            && event.timestamp <= state.commitPushFloors.get(lane)?.eventTime) continue;
        const existing = findIndexedCommitShip(index, event);
        if (existing) {
            if (evicted.has(existing)) {
                mergeCommitIntoShip(existing, event);
                indexCommitShip(index, existing);
            }
            continue;
        }
        const ship = { ...event, eventTime: event.timestamp, eventIds: [event.id],
            shalessEvents: event.sha ? 0 : 1, pushStatus: sample?.item.failed ? 'failed' : null };
        evicted.set(ship, record);
        indexCommitShip(index, ship);
    }
    state.overflowDockCounts.clear();
    for (const [ship, record] of evicted) {
        ship.waitingZone = record.waitingZone;
        ship.quayIndex = record.quayIndex;
        recordHarborDockOverflow(state, ship, now);
    }
}

function reconcileUnderwayVisualPacks(state) {
    const groups = new Map();
    for (const ship of state.ships.values()) {
        const leadId = ship.visualPackLeadId;
        if (ship.status === 'docked' || !leadId) continue;
        const key = `${leadId}\x1f${ship.status}`;
        let group = groups.get(key);
        if (!group) groups.set(key, group = []);
        group.push(ship);
    }
    for (const group of groups.values()) {
        const leader = group.find(ship => ship.id === ship.visualPackLeadId) || group[0];
        const size = group.length;
        for (const member of group) {
            member.visualPackLeadId = leader.id;
            member.visualPackSize = member === leader ? size : 1;
            member.departCargoCount = member === leader ? size : 1;
        }
    }
}

export function harborCanonicalRepoRoot(event = {}, agent = {}) {
    const project = String(event?.project || event?.projectPath || event?.repository || event?.repo
        || agent?.projectPath || agent?.project || '');
    const sameProjectAsSession = !!agent?.projectPath && project === String(agent.projectPath);
    return String(event?.repoRoot || (sameProjectAsSession ? agent?.repoRoot : '') || '');
}

export function harborOverflowDockCount(state) {
    let total = 0;
    for (const record of state?.overflowDockCounts?.values?.() || []) {
        total += Math.max(0, Number(record?.count || 0));
    }
    return total;
}

function latestShipEventTime(state, ship) {
    let latest = Number(ship?.eventTime || 0);
    for (const id of ship?.eventIds || []) {
        latest = Math.max(latest, Number(state.seenEventTimes.get(id) || 0));
    }
    return latest;
}

export function retireHarborShip(state, id, ship, now, { recordFloor = true } = {}) {
    if (!ship) return;
    const ids = new Set([ship.id, ...(ship.eventIds || [])].filter(Boolean));
    const eventTime = latestShipEventTime(state, ship);
    const type = ship.gitKind || (ship.isInbound ? ship.arrivingKind : 'commit') || '';
    for (const eventId of ids) {
        tombstoneHarborEvent(state, eventId, now, {
            type,
            eventTime: Number(state.seenEventTimes.get(eventId) || eventTime || 0),
        });
    }
    if (recordFloor && type === 'commit') {
        recordCommitReplayFloor(state, ship.project, ship.branch || ship.targetRef || '', eventTime, now);
    }
    state.ships.delete(id);
}

// A ship whose reports left the wire goes without a tombstone or a floor,
// and its events count as unseen, so a report that returns docks it again.
function forgetHarborShip(state, id, ship) {
    for (const eventId of new Set([ship.id, ...(ship.eventIds || [])])) {
        state.seenEventIds.delete(eventId);
        state.seenEventTimes.delete(eventId);
        state.seenEventSignatures.delete(eventId);
    }
    state.ships.delete(id);
}

export function harborLiveEventIds(state) {
    const ids = new Set();
    for (const ship of state.ships.values()) {
        if (ship.id) ids.add(ship.id);
        for (const id of ship.eventIds || []) if (id) ids.add(id);
        if (ship.pushEventId) ids.add(ship.pushEventId);
        if (ship.departEventId) ids.add(ship.departEventId);
    }
    for (const batch of state.batches.values()) {
        const id = String(batch.id || '').replace(/^push-batch:/, '');
        if (id) ids.add(id);
    }
    return ids;
}

// The instant a push record's replay retention runs from: its completion,
// else its operation time, else when it was first seen.
function harborPushRetentionTime(push = {}) {
    return Number(push?.completedAt || push?.eventTime || push?.seenAt || 0);
}

function pruneHarborReplayState(state, now) {
    const liveIds = harborLiveEventIds(state);
    const cutoff = now - HARBOR_REPLAY_RETENTION_MS;

    // A push is retained from its completion, not its request: a slow push
    // (requested 5 min ago, completed now) whose commit report lands a
    // second later must still find its record, not a tombstone. Its request
    // time keeps deciding which commits it can carry.
    for (const [id, push] of state.pushEvents) {
        const timestamp = harborPushRetentionTime(push);
        if (!liveIds.has(id) && (!Number.isFinite(timestamp) || timestamp < cutoff)) {
            tombstoneHarborEvent(state, id, now, { type: 'push', status: push.status, eventTime: timestamp });
            state.pushEvents.delete(id);
        }
    }
    if (state.pushEvents.size > MAX_HARBOR_PUSH_EVENTS) {
        const removable = [...state.pushEvents.entries()].sort((a, b) => (
            Number(liveIds.has(a[0])) - Number(liveIds.has(b[0]))
            || harborPushRetentionTime(a[1]) - harborPushRetentionTime(b[1])
            || a[0].localeCompare(b[0])
        ));
        let excess = state.pushEvents.size - MAX_HARBOR_PUSH_EVENTS;
        for (const [id, push] of removable) {
            if (excess <= 0) break;
            excess--;
            tombstoneHarborEvent(state, id, now, {
                type: 'push',
                status: push.status,
                eventTime: harborPushRetentionTime(push),
            });
            state.pushEvents.delete(id);
        }
    }

    for (const id of state.seenEventIds) {
        const timestamp = Number(state.seenEventTimes.get(id) || 0);
        if (!liveIds.has(id) && (!Number.isFinite(timestamp) || timestamp < cutoff)) {
            tombstoneHarborEvent(state, id, now, { eventTime: timestamp });
            state.seenEventIds.delete(id);
            state.seenEventTimes.delete(id);
            state.seenEventSignatures.delete(id);
        }
    }
    if (state.seenEventIds.size > MAX_HARBOR_SEEN_EVENT_IDS) {
        const removable = [...state.seenEventIds].sort((a, b) => (
            Number(liveIds.has(a)) - Number(liveIds.has(b))
            || Number(state.seenEventTimes.get(a) || 0) - Number(state.seenEventTimes.get(b) || 0)
            || a.localeCompare(b)
        ));
        let excess = state.seenEventIds.size - MAX_HARBOR_SEEN_EVENT_IDS;
        for (const id of removable) {
            if (excess <= 0) break;
            excess--;
            tombstoneHarborEvent(state, id, now, { eventTime: Number(state.seenEventTimes.get(id) || 0) });
            state.seenEventIds.delete(id);
            state.seenEventTimes.delete(id);
            state.seenEventSignatures.delete(id);
        }
    }
    for (const id of state.seenEventTimes.keys()) {
        if (!state.seenEventIds.has(id)) state.seenEventTimes.delete(id);
    }
    for (const id of state.seenEventSignatures.keys()) {
        if (!state.seenEventIds.has(id)) state.seenEventSignatures.delete(id);
    }
    while (state.lastLandedPushAt.size > MAX_HARBOR_LANDED_PUSH_REPOS) {
        state.lastLandedPushAt.delete(state.lastLandedPushAt.keys().next().value);
    }
    while (state.containmentRepos.size > MAX_HARBOR_LANDED_PUSH_REPOS) {
        state.containmentRepos.delete(state.containmentRepos.values().next().value);
    }
    while (state.eventTombstones.size > MAX_HARBOR_EVENT_TOMBSTONES) {
        state.eventTombstones.delete(state.eventTombstones.keys().next().value);
    }
    while (state.commitReplayFloors.size > MAX_HARBOR_COMMIT_REPLAY_FLOORS) {
        state.commitReplayFloors.delete(state.commitReplayFloors.keys().next().value);
    }
    while (state.commitPushFloors?.size > MAX_HARBOR_COMMIT_PUSH_FLOORS) {
        state.commitPushFloors.delete(state.commitPushFloors.keys().next().value);
    }
    pruneHarborOverflowDockCounts(state, now);
}

// Eviction order under the ship cap (lowest goes first). Published cargo
// under way ranks highest; Phase 1.6 — an inbound cutter sailing out
// (`exiting`) ranks explicitly below it, with the arrivals.
export const HARBOR_EXITING_RETENTION_RANK = 1;
export function harborShipRetentionRank(ship) {
    if (ship?.status === 'departing' || ship?.status === 'rejecting' || ship?.status === 'cancelling') return 3;
    if (ship?.status === 'docked') return 2;
    if (ship?.status === 'exiting') return HARBOR_EXITING_RETENTION_RANK;
    if (ship?.status === 'arriving') return 1;
    return 0;
}

function pruneHarborShips(state, now) {
    for (const ship of state.ships.values()) {
        if (!Array.isArray(ship.eventIds) || ship.eventIds.length <= MAX_HARBOR_EVENT_IDS_PER_SHIP) continue;
        const excess = ship.eventIds.splice(0, ship.eventIds.length - MAX_HARBOR_EVENT_IDS_PER_SHIP);
        for (const id of excess) {
            tombstoneHarborEvent(state, id, now, { type: ship.gitKind || 'commit', eventTime: state.seenEventTimes.get(id) });
        }
    }
    if (state.ships.size <= MAX_HARBOR_SHIPS) return;
    const removable = [...state.ships.entries()].sort((a, b) => (
        harborShipRetentionRank(a[1]) - harborShipRetentionRank(b[1])
        || Number(a[1]?.eventTime || a[1]?.createdAt || 0) - Number(b[1]?.eventTime || b[1]?.createdAt || 0)
        || a[0].localeCompare(b[0])
    ));
    let excess = state.ships.size - MAX_HARBOR_SHIPS;
    for (const [id, ship] of removable) {
        if (excess <= 0) break;
        excess--;
        if (ship.status === 'docked' && ship.gitKind === 'commit') {
            recordHarborDockOverflow(state, ship, now);
        }
        retireHarborShip(state, id, ship, now);
    }
}

function pruneHarborBatches(state) {
    for (const batch of state.batches.values()) {
        batch.shipIds = (batch.shipIds || []).filter(id => state.ships.has(id)).slice(0, MAX_HARBOR_SHIPS);
        // Phase 0.2 — the summary card counts the push's cargo as it cast
        // off (`cargoCount`, frozen by the reducer), never the hulls that
        // happen to be left once they retire.
        batch.shipCount = Number.isFinite(batch.cargoCount)
            ? Math.max(batch.cargoCount, batch.shipIds.length)
            : batch.shipIds.length;
    }
    if (state.batches.size <= MAX_HARBOR_BATCHES) return;
    const removable = [...state.batches.entries()].sort((a, b) => (
        Number((a[1]?.shipIds || []).some(id => state.ships.has(id)))
        - Number((b[1]?.shipIds || []).some(id => state.ships.has(id)))
        || Number(a[1]?.startedAt || a[1]?.eventTime || 0) - Number(b[1]?.startedAt || b[1]?.eventTime || 0)
        || a[0].localeCompare(b[0])
    ));
    let excess = state.batches.size - MAX_HARBOR_BATCHES;
    for (const [id] of removable) {
        if (excess <= 0) break;
        excess--;
        state.batches.delete(id);
    }
}

function pruneHarborRepoQuays(state) {
    if (state.repoQuays.size <= MAX_HARBOR_REPO_QUAYS) return;
    const liveProjects = new Set([...state.ships.values()].map(ship => String(ship.project || 'unknown')));
    const removable = [...state.repoQuays.keys()].sort((a, b) => (
        Number(liveProjects.has(String(a))) - Number(liveProjects.has(String(b)))
        || String(a).localeCompare(String(b))
    ));
    let excess = state.repoQuays.size - MAX_HARBOR_REPO_QUAYS;
    for (const project of removable) {
        if (excess <= 0) break;
        excess--;
        state.repoQuays.delete(project);
    }
}

export function assignedQuayIndex(state, project) {
    const key = String(project || 'unknown');
    const existing = state.repoQuays.get(key);
    if (Number.isFinite(existing)) return existing;

    const preferred = stableHash(key) % QUAY_GROUPS.length;
    const loads = QUAY_GROUPS.map((_, index) => {
        let load = 0;
        for (const ship of state.ships.values()) {
            if (ship.quayIndex === index && ship.status === 'docked') load += 1;
        }
        for (const [project, quayIndex] of state.repoQuays.entries()) {
            if (String(project || 'unknown') === key) continue;
            if (quayIndex === index) load += 0.35;
        }
        return load;
    });

    let chosen = preferred;
    for (let i = 1; i < QUAY_GROUPS.length; i++) {
        const candidate = (preferred + i) % QUAY_GROUPS.length;
        if (loads[candidate] < loads[chosen]) chosen = candidate;
    }
    state.repoQuays.set(key, chosen);
    while (state.repoQuays.size > MAX_HARBOR_REPO_QUAYS) {
        const oldest = state.repoQuays.keys().next().value;
        if (oldest === key && state.repoQuays.size > 1) {
            const nextOldest = [...state.repoQuays.keys()][1];
            state.repoQuays.delete(nextOldest);
        } else {
            state.repoQuays.delete(oldest);
        }
    }
    return chosen;
}

function chooseBerthIndex(state, project, occupiedBerths = null) {
    const quayIndex = assignedQuayIndex(state, project);
    const key = String(project || 'unknown');
    const occupied = occupiedBerths || new Set();
    if (!occupiedBerths) {
        for (const ship of state.ships.values()) {
            if (Number.isFinite(Number(ship.berthIndex))) occupied.add(Number(ship.berthIndex));
        }
    }
    const otherRepoQuays = new Set();
    for (const [assignedProject, assignedQuay] of state.repoQuays.entries()) {
        if (String(assignedProject || 'unknown') !== key) otherRepoQuays.add(assignedQuay);
    }

    const preferredGroup = QUAY_GROUPS[quayIndex] || QUAY_GROUPS[0];
    for (const berthIndex of rotateIndexes(preferredGroup.berthIndexes, state.nextSequence)) {
        if (!occupied.has(berthIndex)) return { berthIndex, quayIndex };
    }

    for (let offset = 1; offset < QUAY_GROUPS.length; offset++) {
        const nextQuayIndex = (quayIndex + offset) % QUAY_GROUPS.length;
        if (otherRepoQuays.has(nextQuayIndex)) continue;
        const group = QUAY_GROUPS[nextQuayIndex];
        for (const berthIndex of rotateIndexes(group.berthIndexes, state.nextSequence)) {
            if (!occupied.has(berthIndex)) return { berthIndex, quayIndex };
        }
    }

    for (let offset = 1; offset < QUAY_GROUPS.length; offset++) {
        const group = QUAY_GROUPS[(quayIndex + offset) % QUAY_GROUPS.length];
        for (const berthIndex of rotateIndexes(group.berthIndexes, state.nextSequence)) {
            if (!occupied.has(berthIndex)) return { berthIndex, quayIndex };
        }
    }

    return {
        berthIndex: state.nextSequence % BERTHS.length,
        quayIndex,
    };
}

// An unchanged ref (including "Everything up-to-date") carries no new
// cargo. Keep the successful command in the log, without a publication.
function cargoRef(ref) {
    return ref?.tag !== true && ref?.deleted !== true
        && !String(ref?.src || '').startsWith('refs/tags/')
        && !String(ref?.dst || '').startsWith('refs/tags/')
        && String(ref?.status || '').toLowerCase() !== 'up-to-date';
}

export function normalizeSha(value) {
    return String(value || '').trim().toLowerCase();
}

// A short sha (7+) and its full form are one commit.
function shasMatch(left, right) {
    if (!left || !right) return false;
    if (left === right) return true;
    return Math.min(left.length, right.length) >= 7 && (left.startsWith(right) || right.startsWith(left));
}

function shipShas(ship = {}) {
    if (Array.isArray(ship.shas) && ship.shas.length) return ship.shas;
    const sha = normalizeSha(ship.sha);
    return sha ? [sha] : [];
}

// X-14 — every branch a commit was seen on; a push on any of them carries it.
function shipBranches(ship = {}) {
    if (Array.isArray(ship.branches) && ship.branches.length) return ship.branches;
    const branch = normalizeRepoBranch(ship.branch || ship.targetRef || '');
    return branch ? [branch] : [];
}

// What a push publishes, per the wire contract: the shas the server verified
// landed (the primary signal), else the source branches of its refspecs
// (`feature:main` publishes feature; a rejected ref of a partly accepted push
// publishes nothing), else its frozen branch. A literal `HEAD` normalizes to
// no branch and never wildcards.
function pushTarget(event = {}) {
    const success = harborEventStatus(event) === 'success';
    const branches = new Set();
    const refs = Array.isArray(event.refs) ? event.refs : [];
    let cargo = !refs.length;
    for (const ref of refs) {
        const refStatus = String(ref?.status || '').toLowerCase();
        if (success && (refStatus === 'rejected' || refStatus === 'failed')) continue;
        const source = String(ref?.src || '');
        if (!cargoRef(ref)) continue;
        cargo = true;
        const branch = normalizeRepoBranch(source);
        if (branch) branches.add(branch);
    }
    if (!refs.length) {
        const branch = eventBranch(event);
        if (branch) branches.add(branch);
    }
    const landed = (Array.isArray(event.landedShas) ? event.landedShas : []).map(normalizeSha).filter(Boolean);
    // A repository transition verifies containment of individual commits.
    // It never attests to a sha-less command on the same branch.
    // A worker-verified [] after a rewind means nothing landed. Older
    // branch-only reports also used [] as their default, without a scan.
    const verifiedEmpty = Array.isArray(event.landedShas) && !landed.length
        && (hasScanSeq(event) || event.scannedAt > 0 || event.source === 'command-parser' || event.rewound);
    const containmentOnly = event.synthetic === 'transition' || event.synthetic === 'inferred' || verifiedEmpty;
    cargo = cargo && !event.tagsOnly && !event.deleted && !event.upToDate && (!containmentOnly || landed.length > 0);
    if (containmentOnly) branches.clear();
    return { cargo, branches, landed: cargo ? landed : [] };
}

// Phase 3 fix (Astra #14) — the refspec a hull sails for on a multi-ref
// push (`alpha:alpha` + `beta:beta-prod`): the one whose source is the
// hull's own branch (and, on a landed push, that did not fail), written
// `src:dst` so the fleet card names its destination. '' when no refspec
// names the hull's branch (the push's own ref label then stands).
function shipPushRef(event = {}, ship = {}, status = harborEventStatus(event)) {
    const refs = Array.isArray(event.refs) ? event.refs : [];
    if (!refs.length) return '';
    const branches = new Set(shipBranches(ship));
    if (!branches.size) return '';
    const candidates = refs.filter((ref) => {
        if (!cargoRef(ref)) return false;
        return branches.has(normalizeRepoBranch(String(ref?.src || '')));
    });
    const refStatus = ref => String(ref?.status || '').toLowerCase();
    const landed = candidates.filter(ref => refStatus(ref) !== 'rejected' && refStatus(ref) !== 'failed');
    const pick = (status === 'success' ? landed[0] : null) || candidates[0];
    if (!pick) return '';
    const source = normalizeRepoBranch(String(pick.src || ''));
    const destination = normalizeRepoBranch(String(pick.dst || '')) || source;
    return source && destination ? `${source}:${destination}` : '';
}

// Every landed publication per repo, in the reducer's own order (operation
// time, then id), so a reload does not re-dock work an old push already
// carried. Phase 0.2 — a push is two instants: its operation time
// (`timestamp`, when it was asked for: which commits it can carry) and its
// completion (`completedAt`, when it landed: how old its replay is).
// `pushes` keeps each publication with its target, so the cold check below
// applies the reducer's own SHA, branch and checkout rules; `landed` the
// repos whose pushes carry verified shas (containment).
function landedPushHistory(events) {
    const pushes = new Map();
    const landed = new Map();
    for (const event of events) {
        if (event?.type !== 'push' || !event.project || !Number.isFinite(event.timestamp) || event.timestamp <= 0) continue;
        if (harborEventStatus(event) !== 'success') continue;
        const target = pushTarget(event);
        if (!target.cargo) continue;
        const completedAt = pushCompletedAt(event);
        const list = pushes.get(event.project) || [];
        list.push({ id: event.id, at: event.timestamp, completedAt, event, target });
        pushes.set(event.project, list);
        if (!target.landed.length) continue;
        const shas = landed.get(event.project) || new Map();
        for (const sha of target.landed) {
            if (completedAt > (shas.get(sha) || 0)) shas.set(sha, completedAt);
        }
        landed.set(event.project, shas);
    }
    for (const list of pushes.values()) {
        list.sort((a, b) => (a.at - b.at) || String(a.id).localeCompare(String(b.id)));
    }
    return { pushes, landed };
}

// When a push landed: its reported completion, else its operation time.
function pushCompletedAt(event = {}) {
    const completed = Number(event.completedAt);
    const at = Number(event.timestamp) || 0;
    return Number.isFinite(completed) && completed > 0 ? Math.max(at, completed) : at;
}

function compareDepartingShips(a, b) {
    return ((a?.eventTime || 0) - (b?.eventTime || 0))
        || String(a?.id || '').localeCompare(String(b?.id || ''));
}

function releaseConvoyMetadata(event, branch, selectedShips = [], status = 'unknown', forceFlag = null, displayName = defaultRepoDisplayName) {
    // Phase 1.4 — a force push keeps its convoy formation.
    if (status !== 'success') return null;
    if (!Array.isArray(selectedShips) || selectedShips.length < RELEASE_CONVOY_MIN_SHIPS) return null;
    return {
        id: `release-convoy:${event.id}`,
        mode: 'release-convoy',
        project: event.project,
        branch: branch || '',
        repoName: displayName(event.project, branch),
        label: 'Release convoy',
        count: selectedShips.length,
        leaderShipId: selectedShips[0]?.id || '',
        pushEventId: event.id,
        routeId: '',
    };
}

// The first publication that would sail a commit in the reducer's order
// (operation time, then id), by the reducer's own SHA, branch and checkout
// rules (pushMatchesShip, shipEligibleForPush), or null.
function firstPublicationForCommit(event, history, containment = false) {
    const eventTime = Number(event.timestamp);
    if (!Number.isFinite(eventTime)) return null;
    const pushes = history.pushes?.get(event.project);
    if (!pushes?.length) return null;
    const sha = normalizeSha(event.sha);
    const cargo = {
        project: event.project,
        checkout: event.checkout || event.project,
        sha: event.sha,
        shas: sha ? [sha] : [],
        branch: eventBranch(event),
        branches: eventBranches(event),
        scannedAt: event.scannedAt,
    };
    for (const push of pushes) {
        const match = pushMatchesShip(push.event, cargo, push.target);
        if (!match) continue;
        if (match === 'branch') {
            // Containment: a sha-bearing commit is carried only by a
            // verified landed sha, never by its branch.
            if (containment && sha) continue;
            // Eligible by operation time (shipEligibleForPush).
            if (eventTime > push.at) continue;
        }
        return push;
    }
    return null;
}

function publicationIsOld(publication, now) {
    return Boolean(publication) && publication.completedAt > 0 && now - publication.completedAt > RECENT_PUSH_REPLAY_MS;
}

// How a push reaches a ship: 'sha' when the server verified the ship's commit
// landed, 'branch' when the ship sits on a pushed branch, null otherwise.
// A push with no target departs only branch-less work from its own checkout
// (S-H2, S-M4): it never acts as a wildcard. VB-2 — an inbound hull (a pull,
// a fetch, a PR cutter) carries no local cargo, so no push ever sails it.
function pushMatchesShip(event, ship, target = pushTarget(event)) {
    if (!ship || ship.isInbound || ship.project !== event.project || !target.cargo) return null;
    const shas = shipShas(ship);
    const scannedAt = ship.branchEvidence?.scan?.scannedAt ?? ship.scannedAt;
    if (shas.length && scannedAt > pushCompletedAt(event) && harborEventStatus(event) === 'success') return null;
    if (target.landed.length && shas.length) {
        // P1-1 — the landed set is authoritative for sha-bearing cargo.
        return shas.some(sha => target.landed.some(landed => shasMatch(sha, landed))) ? 'sha' : null;
    }
    const branches = shipBranches(ship);
    if (target.branches.size) return branches.some(branch => target.branches.has(branch)) ? 'branch' : null;
    if (target.landed.length || branches.length) return null;
    const checkout = event.checkout || '';
    return !checkout || !ship.checkout || ship.checkout === checkout ? 'branch' : null;
}

// X-12 — operation order beats observation order: a commit made after the
// push stays docked. First-seen order decides only when a time is missing.
// #3 — a successful publication also reaches a ship still sailing home from
// a rejected or cancelled push: the publication supersedes the return.
function shipEligibleForPush(ship, event, previousPush, now, target = pushTarget(event), status = 'unknown') {
    if (!ship) return false;
    const returning = ship.status === 'rejecting' || ship.status === 'cancelling';
    if (ship.status !== 'docked' && !(returning && status === 'success')) return false;
    const match = pushMatchesShip(event, ship, target);
    if (!match) return false;
    if (match === 'sha') return true;
    const pushTime = Number.isFinite(event.timestamp) && event.timestamp > 0 ? event.timestamp : 0;
    if (!pushTime) return true;
    const shipTime = Number(ship.eventTime);
    if (Number.isFinite(shipTime) && shipTime > 0) return shipTime <= pushTime;
    return Number.isFinite(ship.createdAt) && ship.createdAt < (previousPush?.seenAt || now);
}

function commitCompareText(value = '') {
    return cachedCleanCommitSubject(value)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function commitIdentityParts(event = {}) {
    const project = String(event.project || 'unknown');
    const branch = normalizeRepoBranch(event.branch || event.targetRef || '');
    const sha = normalizeSha(event.sha);
    const label = cachedCleanCommitSubject(event.label || commitMessageFromCommand(event.command) || '');
    return {
        project,
        branch,
        sha,
        label,
        compareLabel: commitCompareText(label),
        timestamp: Number(event.timestamp ?? event.eventTime ?? 0) || 0,
    };
}

function commitTimesClose(a, b) {
    if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return true;
    return Math.abs(a - b) <= COMMIT_EQUIVALENCE_WINDOW_MS;
}

function commitLabelsEquivalent(left, right, leftTime, rightTime) {
    if (!left || !right || !commitTimesClose(leftTime, rightTime)) return false;
    if (left === right) {
        if (left.length >= 10) return true;
        if (!Number.isFinite(leftTime) || !Number.isFinite(rightTime) || leftTime <= 0 || rightTime <= 0) return false;
        return Math.abs(leftTime - rightTime) <= 30000;
    }
    if (Math.min(left.length, right.length) < 18) return false;
    return left.startsWith(right) || right.startsWith(left);
}

// Commit identity. Two shas decide on their own. Subject and time may only
// pair one sha-less observation with one sha-bearing report of the same
// commit (the enrichment case); two sha-less observations are always two
// commits (X-15), however alike their subjects.
function sameCommitIdentity(ship, event) {
    if (!ship || ship.isInbound) return false;
    const left = commitIdentityParts(ship);
    const right = commitIdentityParts(event);
    if (left.project !== right.project) return false;
    const shas = shipShas(ship);
    if (shas.length && right.sha) return shas.some(sha => shasMatch(sha, right.sha));
    if (!shas.length && !right.sha) return false;
    if (shas.length ? Number(ship.shalessEvents || 0) > 0 : false) return false;
    const branches = shipBranches(ship);
    if (branches.length && right.branch && !branches.includes(right.branch)) return false;
    return commitLabelsEquivalent(left.compareLabel, right.compareLabel, left.timestamp, right.timestamp);
}

function commitIdentityIndexLabelKey(parts) {
    const label = parts.compareLabel || '';
    if (!label) return '';
    return `${parts.project}\x1f${label.length >= 18 ? label.slice(0, 18) : label}`;
}

function addCommitIdentityIndexEntry(map, key, ship) {
    if (!key) return;
    const entries = map.get(key) || new Set();
    entries.add(ship);
    map.set(key, entries);
}

const FULL_SHA_LENGTH = 40;

// Shas index exactly; an abbreviated sha on either side is found through its
// 7-character prefix.
function commitShaIndexKey(project, sha, length = sha.length) {
    return `${project}\x1f${sha.slice(0, length)}`;
}

function indexCommitShip(index, ship) {
    if (!ship || ship.isInbound) return;
    if (!index.order.has(ship)) index.order.set(ship, index.nextOrder++);
    const parts = commitIdentityParts(ship);
    const shas = shipShas(ship);
    for (const sha of shas) {
        addCommitIdentityIndexEntry(index.bySha, commitShaIndexKey(parts.project, sha), ship);
        addCommitIdentityIndexEntry(index.byShaPrefix, commitShaIndexKey(parts.project, sha, 7), ship);
        if (sha.length < FULL_SHA_LENGTH) addCommitIdentityIndexEntry(index.byShortSha, commitShaIndexKey(parts.project, sha, 7), ship);
    }
    addCommitIdentityIndexEntry(shas.length ? index.byLabelWithSha : index.byLabelWithoutSha, commitIdentityIndexLabelKey(parts), ship);
}

function unindexCommitShip(index, ship) {
    for (const map of [index.bySha, index.byShaPrefix, index.byShortSha, index.byLabelWithSha, index.byLabelWithoutSha]) {
        for (const entries of map.values()) entries.delete(ship);
    }
}

function buildCommitIdentityIndex(state) {
    const index = {
        bySha: new Map(),
        byShaPrefix: new Map(),
        byShortSha: new Map(),
        byLabelWithSha: new Map(),
        byLabelWithoutSha: new Map(),
        order: new Map(),
        nextOrder: 0,
    };
    for (const ship of state.ships.values()) {
        if (!ship.isInbound) indexCommitShip(index, ship);
    }
    return index;
}

function findIndexedCommitShip(index, event) {
    const parts = commitIdentityParts(event);
    const candidates = new Set();
    if (parts.sha) {
        const prefix = commitShaIndexKey(parts.project, parts.sha, 7);
        const sources = [index.bySha.get(commitShaIndexKey(parts.project, parts.sha)), index.byShortSha.get(prefix)];
        if (parts.sha.length < FULL_SHA_LENGTH) sources.push(index.byShaPrefix.get(prefix));
        for (const source of sources) for (const ship of source || []) candidates.add(ship);
    }
    const labelKey = commitIdentityIndexLabelKey(parts);
    if (labelKey) {
        const labelIndex = parts.sha ? index.byLabelWithoutSha : index.byLabelWithSha;
        for (const ship of labelIndex.get(labelKey) || []) candidates.add(ship);
    }
    return [...candidates]
        .filter(ship => !ship.isInbound && ship.status !== 'scuttling')
        .sort((a, b) => Number(index.order.get(a) || 0) - Number(index.order.get(b) || 0))
        .find(ship => sameCommitIdentity(ship, event)) || null;
}

// Fold another report of one commit into its ship: a duplicate observation
// or a richer version (sha, branch, label). It is never an amend (S-H3);
// amends come only from `rewritten` replacements. Idempotent, so an
// enrichment update can re-apply it.
// D5 — who made a commit: the git author and Co-Authored-By names when the
// server read them, and whether the session ran the commit (`observed`) or
// only found it in a repo scan (`scanned`, shown as "seen by <agent>").
function commitAttribution(event = {}) {
    const scanned = event.attribution === 'scanned' || (!event.attribution && String(event.source || '').includes('upstream-status'));
    const out = { attribution: scanned ? 'scanned' : 'observed' };
    if (event.author?.name) out.author = { name: String(event.author.name), ...(event.author.email ? { email: String(event.author.email) } : {}) };
    if (Array.isArray(event.coAuthors) && event.coAuthors.length) out.coAuthors = event.coAuthors.map(String).slice(0, 8);
    return out;
}

// R4 — a ship's branch set from its evidence. A scan (`attribution:
// 'scanned'`) is authoritative for membership as of its time: each newer
// scan replaces the scanned set, so a reset branch drops out. An observed
// report adds its branch only while it is newer than the latest scan.
function branchEvidenceTime(event = {}) {
    return Number(event.completedAt || event.timestamp || 0) || 0;
}

function applyBranchEvidence(ship, event) {
    const names = event.detached && event.branchesComplete !== false ? [] : eventBranches(event);
    const at = branchEvidenceTime(event);
    const previous = ship.branchEvidence || { scan: null, observed: shipBranches(ship).map(branch => ({ branch, at: 0 })) };
    let scan = previous.scan;
    let observed = previous.observed || [];
    // Scan membership is authoritative whatever the attribution: a server
    // that re-emits an observed event with `scanSeq` reports scan evidence.
    // Attribution only decides the author / "seen by" display.
    const scanEvidence = hasScanSeq(event) || commitAttribution(event).attribution === 'scanned';
    if (scanEvidence) {
        if (scanIsNewer(scan, event, at)) {
            // An incomplete branch listing may add membership, never remove it.
            const branches = event.branchesComplete === false && scan
                ? [...new Set([...scan.branches, ...names])]
                : names;
            const seq = Number(event.scanSeq);
            const scannedAt = Number(event.scannedAt);
            scan = {
                branches,
                at,
                seq: Number.isFinite(seq) ? seq : null,
                scannedAt: Number.isFinite(scannedAt) && scannedAt > 0 ? scannedAt : null,
            };
        }
    } else if (names.length) {
        const latest = new Map(observed.map(entry => [entry.branch, entry.at]));
        for (const branch of names) latest.set(branch, Math.max(latest.get(branch) || 0, at));
        observed = [...latest].map(([branch, time]) => ({ branch, at: time }));
    }
    setBranchEvidence(ship, { scan, observed });
}

// Wire v1.1: `scanSeq` orders scans (strictly increasing per repo; an equal
// or older snapshot is stale). A scanned event's `completedAt` is the commit
// time, so it orders scans only for an older server that sends no `scanSeq`.
// `scanSeq` is time-based on newer servers (`max(prev + 1, now)`), so it is
// only ever compared, never assumed small.
function hasScanSeq(event) {
    return event.scanSeq !== null && event.scanSeq !== undefined && event.scanSeq !== '' && Number.isFinite(Number(event.scanSeq));
}

function scanIsNewer(scan, event, at) {
    if (!scan) return true;
    const knownSeq = Number.isFinite(scan.seq) && scan.seq !== null;
    if (hasScanSeq(event)) return !knownSeq || Number(event.scanSeq) > scan.seq;
    return !knownSeq && at >= scan.at;
}

function setBranchEvidence(ship, evidence) {
    ship.branchEvidence = evidence;
    const branches = evidence.scan ? [...evidence.scan.branches] : [];
    // An observed branch counts only while newer than the latest scan's wall time.
    const scanTime = evidence.scan ? (evidence.scan.scannedAt ?? evidence.scan.at) : 0;
    for (const entry of evidence.observed) {
        if ((!evidence.scan || entry.at > scanTime) && !branches.includes(entry.branch)) branches.push(entry.branch);
    }
    ship.branches = branches;
    if (!branches.includes(ship.branch)) ship.branch = branches[0] || '';
    // 3.6 — detached HEAD: no branch once every report is folded in.
    ship.detachedHead = !ship.branch;
    if (ship.detachedHead && evidence.scan) ship.targetRef = '';
}

// A rewrite moved the commit off `branch` (it stays on the others).
function dropShipBranch(ship, branch) {
    const evidence = ship.branchEvidence || { scan: null, observed: shipBranches(ship).map(name => ({ branch: name, at: 0 })) };
    setBranchEvidence(ship, {
        scan: evidence.scan ? { ...evidence.scan, branches: evidence.scan.branches.filter(name => name !== branch) } : null,
        observed: evidence.observed.filter(entry => entry.branch !== branch),
    });
}

function mergeCommitIntoShip(ship, event) {
    const nextLabel = cachedCleanCommitSubject(event.label || commitMessageFromCommand(event.command) || '');
    const currentLabel = cachedCleanCommitSubject(ship.label || '');
    ship.eventIds = Array.isArray(ship.eventIds) ? ship.eventIds : [ship.id].filter(Boolean);
    const isNewEvent = !!(event.id && !ship.eventIds.includes(event.id));
    if (isNewEvent) ship.eventIds.push(event.id);
    const sha = normalizeSha(event.sha);
    ship.shas = [...shipShas(ship)];
    if (sha) {
        // P1-4 — a full sha replaces the abbreviation it extends, so the old
        // short form can never bridge two different full shas later.
        const short = ship.shas.findIndex(known => known.length < sha.length && sha.startsWith(known));
        if (short >= 0) {
            if (normalizeSha(ship.sha) === ship.shas[short]) ship.sha = event.sha;
            ship.shas[short] = sha;
        } else if (!ship.shas.some(known => shasMatch(known, sha))) {
            ship.shas.push(sha);
        }
    }
    if (!ship.sha && event.sha) ship.sha = event.sha;
    if (isNewEvent && !sha) ship.shalessEvents = Number(ship.shalessEvents || 0) + 1;
    const newerScan = hasScanSeq(event) && scanIsNewer(ship.branchEvidence?.scan, event, branchEvidenceTime(event));
    applyBranchEvidence(ship, event);
    if (!ship.detachedHead && !ship.targetRef && event.targetRef) ship.targetRef = event.targetRef;
    if (event.worktree && JSON.stringify(event.worktree) !== JSON.stringify(ship.worktree)) ship.worktree = { ...event.worktree };
    if (nextLabel && (!currentLabel || currentLabel.startsWith('$(cat') || nextLabel.length < currentLabel.length)) {
        ship.label = nextLabel;
    }
    if (Number.isFinite(event.timestamp) && event.timestamp > 0) {
        ship.eventTime = Math.min(Number(ship.eventTime || event.timestamp), event.timestamp);
    }
    // D5 — an observed report (the session ran the commit) outranks a
    // scanned one (the session only saw it); a richer author is kept.
    const attribution = commitAttribution(event);
    if (attribution.attribution === 'observed' && ship.attribution === 'scanned') {
        Object.assign(ship, gitEventDebugMetadata(event, ship.branch));
    }
    if (attribution.attribution === 'observed' || !ship.attribution) ship.attribution = attribution.attribution;
    if (attribution.author && !ship.author) ship.author = attribution.author;
    if (attribution.coAuthors?.length && !ship.coAuthors?.length) ship.coAuthors = attribution.coAuthors;
    // Track upstream hint when an adapter forwards it on commits
    if (typeof event.hasUpstream === 'boolean' && (ship.hasUpstreamHint == null || newerScan)) {
        ship.hasUpstreamHint = event.hasUpstream;
    }
}

// X-8 / X-4 — a commit the provider says failed (hook rejection, "nothing to
// commit") created nothing.
function commitEventFailed(event = {}) {
    if (event.success === false) return true;
    const exitCode = event.exitCode ?? event.exit_code;
    return exitCode != null && Number.isFinite(Number(exitCode)) && Number(exitCode) !== 0;
}

// VB-3 — a git command landed only when its own result says so: `success`,
// a zero exit, or a success status. A command still waiting on its result (a
// permission prompt, a long hook) has none, and absence is never success.
function gitEventLanded(event = {}) {
    if (typeof event.success === 'boolean') return event.success;
    const exitCode = event.exitCode ?? event.exit_code;
    if (exitCode != null && exitCode !== '' && Number.isFinite(Number(exitCode))) return Number(exitCode) === 0;
    return harborEventStatus(event) === 'success';
}

// A commit's sha (read from its own output or a follow-up `git log`) and a
// repository scan listing it are the repo's own evidence that it exists.
function commitEventLanded(event = {}) {
    return gitEventLanded(event)
        || Boolean(normalizeSha(event.sha))
        || hasScanSeq(event)
        || commitAttribution(event).attribution === 'scanned';
}

// The fields whose change makes a re-reported event worth re-applying.
function harborEventSignature(event = {}) {
    return [
        event.sha || '',
        // VB-3 — a PR URL known only once the command finished.
        event.url || '',
        event.number ?? '',
        event.title || '',
        event.branch || event.targetRef || '',
        event.success ?? '',
        event.exitCode ?? '',
        event.status || '',
        event.label || '',
        Array.isArray(event.branches) ? event.branches.join(',') : '',
        // R4 — a newer scan of the same commit is new membership evidence.
        event.completedAt || '',
        event.scanSeq ?? '',
        event.scannedAt ?? '',
        event.branchesComplete ?? '',
        // P2-11 — attribution and worktree enrichment count as changes too.
        event.author?.name || '',
        event.author?.email || '',
        Array.isArray(event.coAuthors) ? event.coAuthors.join(',') : '',
        event.attribution || '',
        event.hasUpstream ?? '',
        event.type === 'pull' || event.type === 'fetch' ? event.stderr || '' : '',
        event.worktree ? `${event.worktree.name || ''}:${event.worktree.path || ''}:${event.worktree.isMain === true}` : '',
    ].join('\x1f');
}

export function snapshotHarborTrafficState(state) {
    const cloned = cloneState(state);
    const dockLayout = buildDockLayoutFresh(cloned);
    return {
        nextSequence: cloned.nextSequence,
        seenEventIds: [...cloned.seenEventIds].sort(),
        ships: [...cloned.ships.values()]
            .map((ship) => {
                const meta = dockLayout.byShipId.get(ship.id) || {};
                return {
                    id: ship.id,
                    project: ship.project,
                    checkout: ship.checkout || ship.project,
                    worktree: ship.worktree ? { ...ship.worktree } : null,
                    branch: ship.branch || '',
                    branches: [...shipBranches(ship)],
                    shas: [...shipShas(ship)],
                    amendCount: Number(ship.amendCount || 0),
                    detachedHead: ship.detachedHead === true,
                    quayIndex: ship.quayIndex ?? null,
                    repoName: ship.repoName || '',
                    sha: ship.sha || '',
                    label: ship.prShip ? pullRequestShipLabel(ship) : ship.label || '',
                    status: ship.status,
                    gitKind: ship.gitKind || '',
                    eventStatus: ship.eventStatus || '',
                    remote: ship.remote || '',
                    ref: ship.ref || '',
                    refspec: ship.refspec || '',
                    targetRef: ship.targetRef || '',
                    source: ship.source || '',
                    sourceId: ship.sourceId || '',
                    confidence: ship.confidence ?? null,
                    inferred: ship.inferred === true,
                    observed: ship.observed === true,
                    sessionId: ship.sessionId || '',
                    agentId: ship.agentId || '',
                    completedAt: ship.completedAt || 0,
                    arrivingKind: ship.arrivingKind || null,
                    inboundCargoCount: ship.inboundCargoCount ?? null,
                    pushStatus: ship.pushStatus || null,
                    pushSource: ship.pushSource || '',
                    pushConfidence: ship.pushConfidence ?? null,
                    pushInferred: ship.pushInferred === true,
                    pushObserved: ship.pushObserved === true,
                    pushRemote: ship.pushRemote || '',
                    pushRef: ship.pushRef || '',
                    pushForce: ship.pushForce || null,
                    batchId: ship.batchId || null,
                    berthIndex: ship.berthIndex,
                    laneIndex: ship.laneIndex,
                    repoDockIndex: meta.repoDockIndex ?? ship.repoDockIndex ?? null,
                    repoDockCount: meta.repoDockCount ?? ship.repoDockCount ?? null,
                    repoTotalDockCount: meta.repoTotalDockCount ?? ship.repoTotalDockCount ?? null,
                    repoDockVisibleCount: meta.repoDockVisibleCount ?? ship.repoDockVisibleCount ?? null,
                    repoSegmentIndex: meta.repoSegmentIndex ?? ship.repoSegmentIndex ?? null,
                    repoSegmentCount: meta.repoSegmentCount ?? ship.repoSegmentCount ?? null,
                    squadIndex: meta.squadIndex ?? ship.squadIndex ?? null,
                    squadCount: meta.squadCount ?? ship.squadCount ?? null,
                    squadShipIndex: meta.squadShipIndex ?? ship.squadShipIndex ?? null,
                    squadShipCount: meta.squadShipCount ?? ship.squadShipCount ?? null,
                    squadDensity: meta.squadDensity ?? ship.squadDensity ?? null,
                    compactCommitLabel: meta.compactCommitLabel ?? ship.compactCommitLabel ?? null,
                    showCommitLabel: meta.showCommitLabel ?? ship.showCommitLabel ?? null,
                    formationColumn: meta.column ?? ship.formationColumn ?? null,
                    formationRow: meta.row ?? ship.formationRow ?? null,
                    waitingZone: meta.waitingZone ?? ship.waitingZone ?? null,
                    departWaterZone: ship.departWaterZone || null,
                    anchorageName: meta.anchorageName ?? ship.anchorageName ?? null,
                    anchorageIndex: meta.anchorageIndex ?? ship.anchorageIndex ?? null,
                    zoneSquadIndex: meta.zoneSquadIndex ?? ship.zoneSquadIndex ?? null,
                    departSquadIndex: ship.departSquadIndex ?? null,
                    departSquadCount: ship.departSquadCount ?? null,
                    departLaneIndex: ship.departLaneIndex ?? null,
                    departLaneCount: ship.departLaneCount ?? null,
                    departTierKey: ship.departTierKey || null,
                    departCargoCount: ship.departCargoCount ?? null,
                    lateJoin: ship.lateJoin === true,
                    boomerangReachTiles: ship.boomerangReachTiles ?? null,
                    cancelReachTiles: ship.cancelReachTiles ?? null,
                    boomerangExitId: ship.boomerangExitId || null,
                    boomerangFromTile: ship.boomerangFromTile || null,
                    boomerangHomeTile: ship.boomerangHomeTile || null,
                    departRouteIndex: ship.departRouteIndex ?? null,
                    route: compactRouteMetadata(ship.route),
                    convoy: ship.convoy ? { ...ship.convoy } : null,
                    departFromTile: ship.departFromTile || null,
                    eventTime: ship.eventTime,
                    departEventId: ship.departEventId || null,
                    departStartedAt: ship.departStartedAt || null,
                };
            })
            .sort((a, b) => (a.eventTime - b.eventTime) || a.id.localeCompare(b.id)),
        repoQuays: [...cloned.repoQuays.entries()]
            .map(([project, quayIndex]) => ({ project, quayIndex }))
            .sort((a, b) => a.project.localeCompare(b.project)),
        repoAnchorages: [...cloned.repoAnchorages.entries()]
            .map(([project, slot]) => ({ project, slot, anchorage: COAST_ANCHORAGE_SLOTS[slot]?.name || '' }))
            .sort((a, b) => a.project.localeCompare(b.project)),
        anchorageVersion: cloned.anchorageVersion,
        batches: [...cloned.batches.values()]
            .map(batch => ({
                id: batch.id,
                project: batch.project,
                branch: batch.branch || '',
                quayIndex: batch.quayIndex ?? null,
                repoName: batch.repoName || '',
                label: batch.label || '',
                status: batch.status || 'unknown',
                eventStatus: batch.eventStatus || '',
                remote: batch.remote || '',
                ref: batch.ref || '',
                refspec: batch.refspec || '',
                source: batch.source || '',
                sourceId: batch.sourceId || '',
                confidence: batch.confidence ?? null,
                inferred: batch.inferred === true,
                observed: batch.observed === true,
                targetRef: batch.targetRef || '',
                force: batch.force || null,
                route: compactRouteMetadata(batch.route),
                convoy: batch.convoy ? { ...batch.convoy } : null,
                shipCount: batch.shipCount || 0,
                eventTime: batch.eventTime || 0,
                startedAt: batch.startedAt || 0,
                lateJoinCount: batch.lateJoinCount || 0,
                shipIds: [...(batch.shipIds || [])].sort(),
            }))
            .sort((a, b) => (a.eventTime - b.eventTime) || a.id.localeCompare(b.id)),
        pushEvents: [...cloned.pushEvents.values()]
            .map(push => ({
                id: push.id,
                project: push.project || '',
                branch: push.branch || '',
                status: push.status || 'unknown',
                eventStatus: push.eventStatus || '',
                remote: push.remote || '',
                ref: push.ref || '',
                refspec: push.refspec || '',
                source: push.source || '',
                sourceId: push.sourceId || '',
                confidence: push.confidence ?? null,
                inferred: push.inferred === true,
                observed: push.observed === true,
                force: push.force || null,
                deleted: push.deleted === true,
                tagsOnly: push.tagsOnly === true,
                tag: push.tag || '',
                reason: push.reason || '',
                landedCount: push.landedCount || 0,
                eventTime: push.eventTime || 0,
                batchId: push.batchId || null,
                settledAt: push.settledAt || null,
            }))
            .sort((a, b) => (a.eventTime - b.eventTime) || a.id.localeCompare(b.id)),
        // Every published sha and id across repos (the history itself is
        // repo-scoped: `publishedCommitShasByRepo`).
        publishedCommitShas: [...cloned.publishedCommitShas.values()].flatMap(keys => [...keys.keys()]),
        publishedCommitIds: [...cloned.publishedCommitIds.values()].flatMap(keys => [...keys.keys()]),
        publishedCommitShasByRepo: Object.fromEntries([...cloned.publishedCommitShas].map(([repo, keys]) => [repo, [...keys.keys()]])),
        publishedCommitIdsByRepo: Object.fromEntries([...cloned.publishedCommitIds].map(([repo, keys]) => [repo, [...keys.keys()]])),
        commitPushFloors: Object.fromEntries([...cloned.commitPushFloors].map(([identity, floor]) => [identity, floor.eventTime])),
    };
}

// Push lifecycle: P-D7 — a departure lasts its route length at its convoy's
// cruise speed (HarborLayout.harborSailDurationMs); Phase 1.4 — a force push
// at FORCE_SPEED_SCALE times it.
function dynamicDepartureMs(ship = {}, force = null, lengthTiles = null, speed = null) {
    const scale = isForcePush(force) ? FORCE_SPEED_SCALE : 1;
    if (!Number.isFinite(Number(lengthTiles))) return Math.round(DEPARTURE_MS / scale);
    return harborSailDurationMs(Number(lengthTiles), (Number(speed) || harborCruiseSpeed(ship)) * scale);
}

// ─── Phase 0.1 — one departure clock for reducer and renderer ───────────────
//
// A departure is a piecewise distance function of time: an inner cruise
// (accelerating from rest, its duration clamped to the sailing window as
// harborSailDurationMs clamps it) up to `offshoreTransitionDistance`, then an
// offshore leg at the inner cruise times `offshoreSpeedScale`, never clamped,
// so a long open-sea voyage never accelerates to fit a window. Phase 0
// routes had no offshore leg; Phase 1.2 routes sail out past the map's edge
// along an open-sea corridor, the transition where they leave the map.
// Phase 1.4 — a force push runs the whole voyage at FORCE_SPEED_SCALE times
// its cruise, which replaces the offshore boost (never 1.35 × 1.25).
// The reducer plans it once per visible pack and persists it on the ship;
// the renderer samples the same plan, so the hull's last visible texel and
// its retirement land on the same frame.
//
// Phase 1 fix — one kinematic profile, planned and sampled alike: the hull
// gathers way at one acceleration (its cruise over HARBOR_SAIL_ACCEL_MS).
// An inner run shorter than that ramp ends while it is still gathering way
// and the offshore leg keeps ramping, at the same rate, up to the offshore
// cruise; a hull that reached cruise inside steps to the offshore cruise at
// the map edge. A start already offshore (`innerLength === 0`) ramps from
// rest straight to the offshore cruise. The tier/convoy cruise (×1.35 for a
// force push, its offshore leg unboosted; ×1.25 offshore otherwise) is held
// whatever the inner length.
export function planDepartureVoyage({
    routeLength = 0,
    offshoreTransitionDistance = null,
    speed = 0.7,
    force = false,
    offshoreSpeedScale = OFFSHORE_SPEED_SCALE,
} = {}) {
    const fullLength = Math.max(0, Number(routeLength) || 0);
    const forced = Boolean(force);
    const transition = offshoreTransitionDistance != null && Number.isFinite(Number(offshoreTransitionDistance))
        ? Math.max(0, Math.min(fullLength, Number(offshoreTransitionDistance)))
        : fullLength;
    const cruise = Math.max(0.05, Number(speed) || 0.7) * (forced ? FORCE_SPEED_SCALE : 1);
    const offshore = fullLength - transition;
    // The clamp applies to the inner cruise only. Phase 1.2 — the 20 s floor
    // exists so a short trip never flashes past; when an open-sea leg
    // follows, the voyage is long anyway and the pier berths sit only a few
    // tiles inside the map edge, so the floor would slow the whole voyage
    // (and every convoy hull differently). Only the ceiling holds then.
    const innerDurationMs = transition <= 0 ? 0
        : offshore > 0
            ? Math.round(Math.min(HARBOR_SAIL_MAX_MS, harborSailRunMs(transition, cruise)))
            : harborSailDurationMs(transition, cruise);
    const innerCruise = transition > 0 ? harborSailCruiseSpeed(transition, innerDurationMs) : cruise;
    const scale = forced ? 1 : Math.max(0.05, Number(offshoreSpeedScale) || 1);
    const offshoreSpeed = innerCruise * scale;
    const profile = voyageProfile({ routeLength: fullLength, offshoreTransitionDistance: transition, innerDurationMs, offshoreSpeed });
    const offshoreDurationMs = offshore > 0 ? Math.round(offshoreRunSeconds(profile, offshore) * 1000) : 0;
    return voyageWithDissolve({
        routeLength: fullLength,
        offshoreTransitionDistance: transition,
        innerDurationMs,
        offshoreDurationMs,
        offshoreSpeedScale: scale,
        cruiseSpeed: innerCruise,
        offshoreSpeed,
        force: forced,
    });
}

// The kinematics of a voyage: its inner run (length, ms, cruise), the
// acceleration it gathers way at, its speed at the map edge, the offshore
// cruise it holds and whether it steps to it (cruising) or keeps ramping.
// `offshoreSpeed` null: a voyage planned before the fix, whose offshore leg
// is its constant average.
function voyageProfile(voyage = {}) {
    const inner = Math.max(0, Number(voyage.offshoreTransitionDistance) || 0);
    const innerMs = Math.max(0, Number(voyage.innerDurationMs) || 0);
    const accelS = HARBOR_SAIL_ACCEL_MS / 1000;
    const innerCruise = inner > 0 && innerMs > 0 ? harborSailCruiseSpeed(inner, innerMs) : 0;
    const offshoreSpeed = Number(voyage.offshoreSpeed);
    const known = Number.isFinite(offshoreSpeed) && offshoreSpeed > 0;
    const rate = (inner > 0 && innerCruise > 0 ? innerCruise : (known ? offshoreSpeed : 0)) / accelS;
    const innerS = innerMs / 1000;
    const edgeSpeed = inner > 0 ? Math.min(innerCruise, rate * innerS) : 0;
    const ramping = known && edgeSpeed < offshoreSpeed && (inner <= 0 || edgeSpeed < innerCruise - 1e-9);
    return { inner, innerMs, innerCruise, rate, edgeSpeed, offshoreSpeed: known ? offshoreSpeed : null, ramping };
}

// Seconds to sail `distance` of the offshore leg (the raw kinematics, before
// the persisted duration's rounding).
function offshoreRunSeconds(profile, distance) {
    const d = Math.max(0, distance);
    if (!(d > 0)) return 0;
    const { edgeSpeed: v0, offshoreSpeed: v1, rate, ramping } = profile;
    if (!ramping) return d / Math.max(1e-9, v1);
    const rampS = (v1 - v0) / rate;
    const rampDistance = v0 * rampS + rate * rampS * rampS / 2;
    if (d >= rampDistance) return rampS + (d - rampDistance) / v1;
    return (-v0 + Math.sqrt(v0 * v0 + 2 * rate * d)) / rate;
}

// Distance into the offshore leg `seconds` after the map edge (raw).
function offshoreRunDistance(profile, seconds) {
    const t = Math.max(0, seconds);
    const { edgeSpeed: v0, offshoreSpeed: v1, rate, ramping } = profile;
    if (!ramping) return v1 * t;
    const rampS = (v1 - v0) / rate;
    if (t <= rampS) return v0 * t + rate * t * t / 2;
    return v0 * rampS + rate * rampS * rampS / 2 + v1 * (t - rampS);
}

// The dissolve stretch of a route `routeLength` tiles long: the locked
// DEPARTURE_DISSOLVE_TILES, clamped to half a short route.
function departureDissolveTiles(routeLength) {
    const length = Math.max(0, Number(routeLength) || 0);
    return Math.min(DEPARTURE_DISSOLVE_TILES, length / 2);
}

function voyageWithDissolve(voyage) {
    const sailMs = voyage.innerDurationMs + voyage.offshoreDurationMs;
    const dissolveStartDistance = Math.max(0, voyage.routeLength - departureDissolveTiles(voyage.routeLength));
    return {
        ...voyage,
        sailMs,
        dissolveStartDistance,
        dissolveStartMs: departureTimeAtDistance(voyage, dissolveStartDistance),
    };
}

// Ground tiles sailed `sailElapsedMs` after the cast-off ends.
export function sampleDepartureDistance(voyage, sailElapsedMs) {
    if (!voyage) return 0;
    const inner = Number(voyage.offshoreTransitionDistance) || 0;
    const innerMs = Number(voyage.innerDurationMs) || 0;
    const ms = Math.max(0, Number(sailElapsedMs) || 0);
    if (ms <= innerMs) return inner > 0 ? harborSailDistance(ms, inner, innerMs) : 0;
    const offshore = Math.max(0, (Number(voyage.routeLength) || 0) - inner);
    const offshoreMs = Number(voyage.offshoreDurationMs) || 0;
    if (!(offshore > 0) || !(offshoreMs > 0)) return inner;
    const elapsed = ms - innerMs;
    if (elapsed >= offshoreMs) return inner + offshore;
    const profile = voyageProfile(voyage);
    if (profile.offshoreSpeed === null) return inner + offshore * (elapsed / offshoreMs);
    // The raw kinematics, scaled onto the persisted (rounded) duration so
    // the leg ends exactly at its end.
    const rawS = offshoreRunSeconds(profile, offshore);
    return inner + Math.min(offshore, offshoreRunDistance(profile, (elapsed / 1000) * (rawS * 1000 / offshoreMs)));
}

// The share of the route (0..1) sailed `sailElapsedMs` after the cast-off:
// the renderer scales it onto the path it draws, so its hull reaches the
// route's end exactly at `visualEndAt` whatever start tile it drew from.
export function sampleDepartureFraction(voyage, sailElapsedMs) {
    const length = Number(voyage?.routeLength) || 0;
    if (!(length > 0)) {
        const sailMs = Number(voyage?.sailMs) || 0;
        return sailMs > 0 ? Math.min(1, harborSailDistance(sailElapsedMs, 1, sailMs)) : 1;
    }
    return Math.max(0, Math.min(1, sampleDepartureDistance(voyage, sailElapsedMs) / length));
}

// The inverse: ms after the cast-off at which `distance` tiles are sailed.
export function departureTimeAtDistance(voyage, distance) {
    const inner = Number(voyage?.offshoreTransitionDistance) || 0;
    const innerMs = Number(voyage?.innerDurationMs) || 0;
    const d = Math.max(0, Number(distance) || 0);
    if (d <= inner) return inner > 0 ? harborSailTimeAtDistance(d, inner, innerMs) : 0;
    const offshore = Math.max(0, (Number(voyage.routeLength) || 0) - inner);
    const offshoreMs = Number(voyage.offshoreDurationMs) || 0;
    if (!(offshore > 0)) return innerMs;
    const into = Math.min(offshore, d - inner);
    const profile = voyageProfile(voyage);
    if (profile.offshoreSpeed === null) return innerMs + offshoreMs * (into / offshore);
    const rawS = offshoreRunSeconds(profile, offshore);
    if (!(rawS > 0)) return innerMs + offshoreMs;
    return innerMs + offshoreMs * Math.min(1, offshoreRunSeconds(profile, into) / rawS);
}

// The voyage a departing ship carries (persisted by the reducer), or one
// rebuilt from its duration alone for a hull planned before Phase 0.1.
function departureVoyageOf(ship = {}) {
    const innerDurationMs = Number(ship.innerDurationMs);
    const routeLength = Number(ship.departRouteLength);
    if (Number.isFinite(innerDurationMs) && Number.isFinite(routeLength)) {
        const voyage = {
            routeLength,
            offshoreTransitionDistance: Number.isFinite(Number(ship.offshoreTransitionDistance))
                ? Number(ship.offshoreTransitionDistance)
                : routeLength,
            innerDurationMs,
            offshoreDurationMs: Math.max(0, Number(ship.offshoreDurationMs) || 0),
            force: isForcePush(ship.pushForce),
        };
        const offshoreSpeed = Number(ship.offshoreCruiseSpeed);
        if (Number.isFinite(offshoreSpeed) && offshoreSpeed > 0) voyage.offshoreSpeed = offshoreSpeed;
        return voyageWithDissolve(voyage);
    }
    const sailMs = Math.max(1, Number(ship.departMsOverride) || dynamicDepartureMs(ship, ship.pushForce));
    // A unit-length route: the dissolve covers the share a hull at the
    // tier-average cruise would spend on its last departureDissolveTiles.
    const approxTiles = Math.max(0.01, sailMs / 1000 * 0.7);
    const voyage = { routeLength: 0, offshoreTransitionDistance: 0, innerDurationMs: sailMs, offshoreDurationMs: 0, force: isForcePush(ship.pushForce) };
    const dissolveStartDistance = Math.max(0, 1 - departureDissolveTiles(approxTiles) / approxTiles);
    return {
        ...voyage,
        sailMs,
        dissolveStartDistance,
        dissolveStartMs: harborSailTimeAtDistance(dissolveStartDistance, 1, sailMs),
    };
}

// Every absolute instant of one departure: the slip beat (`slipOriginAt`),
// the end of the cast-off (CAST_OFF_MS only from rest, never for a hull
// turned out of a return), the first dissolve step, the last visible texel
// (`visualEndAt`), retirement (no invisible tail) and the end of its
// summary window (PUSH_SUMMARY_WINDOW_MS, the 25 s failure window's twin).
export function departureTimeline(ship = {}) {
    const startedAt = Number(ship.departStartedAt);
    if (!Number.isFinite(startedAt)) return null;
    const voyage = departureVoyageOf(ship);
    const castOffMs = ship.turnedFromReturn ? 0 : CAST_OFF_MS;
    const castOffEndAt = startedAt + castOffMs;
    const visualEndAt = castOffEndAt + voyage.sailMs;
    const dissolveStartAt = Math.min(visualEndAt, castOffEndAt + voyage.dissolveStartMs);
    return {
        voyage,
        slipOriginAt: startedAt,
        castOffStartedAt: startedAt,
        castOffMs,
        castOffEndAt,
        sailMs: voyage.sailMs,
        routeLength: voyage.routeLength,
        offshoreTransitionDistance: voyage.offshoreTransitionDistance,
        innerDurationMs: voyage.innerDurationMs,
        offshoreDurationMs: voyage.offshoreDurationMs,
        dissolveStartDistance: voyage.dissolveStartDistance,
        dissolveStartAt,
        visualEndAt,
        retireAt: visualEndAt + DEPARTURE_WAKE_TAIL_MS,
        summaryEndAt: visualEndAt + PUSH_SUMMARY_WINDOW_MS,
    };
}

// The 4-step whole-texel dissolve: kept Bayer texels (of 16) at a share `t`
// (0..1) of a dissolve window: all of them before it, then 12, 8 and 4 over
// its thirds, none once it is over. An arrival reads it backwards.
export function dissolveKeepLevel(t) {
    const share = Number(t);
    if (!(share > 0)) return 16;
    if (share >= 1) return 0;
    return 12 - 4 * Math.min(2, Math.floor(share * 3));
}

// A push replayed from history (older than the replay window when first
// seen): its clock lies wholly in the past, its arrival at its start, so it
// expires at once and never fires a finale, cast-off or summary card.
export function historicalReplayClock(now) {
    const startedAt = now - PUSH_SUMMARY_WINDOW_MS - 1;
    return { startedAt, lastArrivalAt: startedAt, lastSailMs: 0, replayed: true };
}

// The ease every return leg (and berth move) sails on: from rest, to rest.
export function easedSailProgress(progress) {
    const t = Math.max(0, Math.min(1, Number(progress) || 0));
    return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

function finiteTile(tile) {
    return tile && Number.isFinite(Number(tile.tileX)) && Number.isFinite(Number(tile.tileY))
        ? { tileX: Number(tile.tileX), tileY: Number(tile.tileY) }
        : null;
}

function shipSlipTile(ship = {}) {
    const slip = finiteTile(ship.departFromTile);
    if (slip) return slip;
    const berth = BERTHS[(Number(ship.berthIndex) || 0) % BERTHS.length] || BERTHS[0];
    return { tileX: berth.tileX, tileY: berth.tileY };
}

// The tile `distance` ground tiles along a tile route (clamped to it): the
// tile-space twin of the renderer's sail-path sample.
export { sampleRouteTile as sampleTileRoute };

// Phase 3.1 — how far a hull behind a rejected (`rejecting`) or cancelled
// push stands out along its departure route before it turns home: the
// reach the reducer persisted on it (`boomerangReachTiles` /
// `cancelReachTiles`), else the clearance-verified reach of its route
// (HarborLayout.harborReturnReach). The renderer samples the same apex.
export function shipReturnReachTiles(ship = {}, { rejecting = ship.status !== 'cancelling', startTile = null, route = null, homeTile = null } = {}) {
    const raw = rejecting ? ship.boomerangReachTiles : ship.cancelReachTiles;
    const persisted = raw == null || raw === '' ? NaN : Number(raw);
    if (Number.isFinite(persisted) && persisted >= 0) return persisted;
    const start = finiteTile(startTile) || returnFromTile(ship);
    const tiles = Array.isArray(route) && route.length ? route : composeWaterRouteTiles(start, ship);
    return harborReturnReachTiles(tiles, { rejecting, ship, homeTile: finiteTile(homeTile) || finiteTile(ship.boomerangHomeTile) || start });
}

// Where a return leaves from: the start its verified plan was bound to
// (`boomerangFromTile`), else the hull's slip.
function returnFromTile(ship = {}) {
    return finiteTile(ship.boomerangFromTile) || shipSlipTile(ship);
}

// Phase 3 fix (Astra #1) — the verified return of a hull behind a rejected
// (`rejecting`) or cancelled push (HarborLayout.harborReturnPlan), from its
// slip: the corridor that gives the full minimum reach at the hull's true
// clearance (its own first), the apex and both endpoints.
export function shipReturnPlan(ship = {}, { rejecting = ship.status !== 'cancelling' } = {}) {
    const start = shipSlipTile(ship);
    return harborReturnPlan(start, ship, { rejecting, homeTile: start });
}

// Binds a return plan on the hull once, so the reducer and the renderer
// sample one corridor (`boomerangExitId`, honoured by
// HarborLayout.departureCorridorId while the hull is out and home), one
// start and home (`boomerangFromTile` / `boomerangHomeTile`) and one apex
// (`boomerangReachTiles` / `cancelReachTiles`).
function bindReturnPlan(ship, rejecting) {
    const plan = shipReturnPlan({ ...ship, boomerangExitId: null, boomerangFromTile: null }, { rejecting });
    if (!plan) return;
    ship.boomerangExitId = plan.exitId;
    ship.boomerangFromTile = { tileX: plan.fromTile.tileX, tileY: plan.fromTile.tileY };
    ship.boomerangHomeTile = { tileX: plan.homeTile.tileX, tileY: plan.homeTile.tileY };
    if (rejecting) ship.boomerangReachTiles = plan.reachTiles;
    else ship.cancelReachTiles = plan.reachTiles;
}

function clearReturnPlan(ship) {
    ship.boomerangExitId = null;
    ship.boomerangFromTile = null;
    ship.boomerangHomeTile = null;
}

// Where a hull sailing out and home from a rejected or cancelled push lies
// at `now`, sampled the way the renderer draws it (out to its apex on its
// departure route, then home along the lane graph). Deterministic: the
// reducer binds a live turn's start here when no drawn position is known.
export function returnVoyageTile(ship = {}, now = Date.now(), { startTile = null, homeTile = null, routeData = null } = {}) {
    const rejecting = ship.status === 'rejecting';
    if (!rejecting && ship.status !== 'cancelling') return null;
    const start = finiteTile(startTile) || returnFromTile(ship);
    homeTile = finiteTile(homeTile) || finiteTile(ship.boomerangHomeTile);
    const route = composeWaterRouteTiles(start, ship, routeData);
    const startedAt = Number(rejecting ? ship.boomerangStartedAt : ship.cancelReturnStartedAt) || now;
    const elapsed = Math.max(0, now - startedAt);
    const outMs = rejecting ? BOOMERANG_OUT_MS : CANCEL_RETURN_MS / 2;
    const inMs = rejecting ? BOOMERANG_IN_MS : CANCEL_RETURN_MS / 2;
    const apex = shipReturnReachTiles(ship, { rejecting, startTile: start, route, homeTile });
    if (elapsed < outMs) return sampleRouteTile(route, apex * easedSailProgress(elapsed / outMs));
    const back = composeWaterPath(sampleRouteTile(route, apex), finiteTile(homeTile) || start);
    return sampleRouteTile(back, routeLengthTiles(back) * easedSailProgress((elapsed - outMs) / inMs));
}

// A departure's tile route from `startTile`: out along the open-sea
// corridor the reducer bound once (`departExitId`), else its mooring's.
export function departureRouteTiles(ship = {}, startTile, routeData = null) {
    return composeWaterRouteTiles(startTile, ship, routeData);
}

// The start a departure is planned, drawn and sealed from: the live start
// bound when a publication turned the hull out of its return (`sortieFrom`),
// else its slip.
export function departureStartTile(ship = {}) {
    if (ship.turnedFromReturn) {
        const live = finiteTile(ship.sortieFrom);
        if (live) return live;
    }
    return shipSlipTile(ship);
}

// 3.2 — parse incoming commit count from pull flags/remote args. Best-effort.
function parseIncomingCommits(event = {}) {
    const flags = Array.isArray(event.flags) ? event.flags : [];
    const stderr = String(event.stderr || '');
    // Look for tokens like "+12" or "Fast-forwarded ... 12 files changed".
    const stderrMatch = stderr.match(/(\d+)\s+(?:files?\s+changed|commits?|insertions?|new\s+commits?)/i);
    if (stderrMatch) {
        const n = parseInt(stderrMatch[1], 10);
        if (Number.isFinite(n) && n > 0) return Math.min(10, n);
    }
    for (const flag of flags) {
        const m = String(flag).match(/^--depth=(\d+)$/);
        if (m) {
            const n = parseInt(m[1], 10);
            if (Number.isFinite(n) && n > 0) return Math.min(10, n);
        }
    }
    return 0;
}

// A pull request's number: an explicit `prNumber` / `number`, else the one
// in its pull URL; null when neither names it.
function pullRequestNumber(item = {}) {
    for (const value of [item.prNumber, item.number]) {
        const n = Number(value);
        if (value !== null && value !== undefined && value !== '' && Number.isInteger(n) && n > 0) return n;
    }
    const match = String(item.prUrl || item.url || '').match(/\/pull\/(\d+)(?:[/?#]|$)/);
    return match ? Number(match[1]) : null;
}

// Phase 1 fix — a pull request's repo-qualified identity: `repo` (the
// lower-cased `host/owner/repo` its pull URL names, '' when none), its
// number (pullRequestNumber) and `ref` (`owner/repo#N` when both are known).
export function pullRequestIdentity(item = {}) {
    const url = String(item.prUrl || item.url || '');
    const match = url.match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#]+)\/([^/?#]+)\/([^/?#]+)\/pull\/(\d+)(?:[/?#]|$)/i);
    const repo = match ? `${match[1]}/${match[2]}/${match[3]}`.toLowerCase() : String(item.prRepo || '').toLowerCase();
    const number = pullRequestNumber(item);
    const shortRepo = match ? `${match[2]}/${match[3]}` : repo.split('/').slice(-2).join('/');
    return { repo, number, ref: shortRepo && number !== null ? `${shortRepo}#${number}` : '' };
}

// W7.9 — the moored PR cutter a `gh pr merge` sends in: the one whose scraped
// pull URL (or PR number) matches, else the project's newest moored PR with
// no URL to contradict it. Null when no cutter is waiting (a PR opened
// elsewhere). Phase 1.6 — a cutter already sailing out (`exiting`, its open
// PR's hold lapsed) turns back only for its exact PR, never for an
// ambiguous URL-less merge.
export function findMooredPullRequest(state, event) {
    const url = String(event?.url || '');
    const { repo, number } = pullRequestIdentity(event || {});
    let best = null;
    for (const ship of state.ships.values()) {
        if (!ship.prShip || ship.arrivingKind !== 'pr' || ship.project !== event.project) continue;
        const shipIdentity = pullRequestIdentity(ship);
        // Phase 1 fix — two different repositories' pull URLs never match,
        // whatever their numbers (one local project may open PRs on a fork
        // and its upstream).
        if (repo && shipIdentity.repo && repo !== shipIdentity.repo) continue;
        if (number !== null && shipIdentity.number !== null && number !== shipIdentity.number) continue;
        const exact = (url && ship.prUrl && ship.prUrl === url)
            || (number !== null && shipIdentity.number !== null && number === shipIdentity.number);
        if (exact) return ship;
        if (ship.status === 'exiting') continue;
        if (url && ship.prUrl) continue;
        if (!best || (ship.prCreatedAt || 0) > (best.prCreatedAt || 0)) best = ship;
    }
    return best;
}

// ─── Phase 1.6 — inbound arrivals and exits ────────────────────────────────
//
// An inbound cutter's arrival lasts its route to the mooring it will take at
// a steady cutter cruise (INBOUND_CRUISE_*), its accel window included, so a
// roadstead or harbor arrival runs 14–32 s and a far lagoon pull its own
// natural cruise. Its moored dwell counts from `arrivedAt`, never from the
// start of its arrival.
export function inboundArrivalDurationMs(lengthTiles) {
    const length = Math.max(0, Number(lengthTiles) || 0);
    const accel = HARBOR_SAIL_ACCEL_MS / 2;
    if (!(length > 0)) return INBOUND_ARRIVAL_MIN_MS;
    const nominal = length / INBOUND_CRUISE_TILES_PER_S * 1000 + accel;
    const windowed = Math.max(INBOUND_ARRIVAL_MIN_MS, Math.min(INBOUND_ARRIVAL_MAX_MS, nominal));
    const fastest = length / INBOUND_CRUISE_MAX_TILES_PER_S * 1000 + accel;
    const slowest = length / INBOUND_CRUISE_MIN_TILES_PER_S * 1000 + accel;
    return Math.round(Math.max(fastest, Math.min(slowest, windowed)));
}

// The mooring an inbound cutter sails to (the renderer's own target): a
// fetch or an open PR its roadstead tile, a merged PR its quay berth, a pull
// its tentative slot in the dock layout.
function inboundMooringTile(state, ship) {
    const field = harborWaterField();
    const clearance = harborHullClearance(ship);
    // A pull's mooring resolved once by the reducer (buildProjectedDockTargets).
    const resolved = ship.arrivingKind === 'pull' ? finiteTile(ship.arrivingToTile) : null;
    if (resolved) return resolved;
    if (ship.arrivingKind === 'fetch' || ship.arrivingKind === 'pr') {
        return field.nearestClear(ship.inboundRoadsteadTile || HARBOR_ROADSTEAD_FALLBACK_TILE, clearance);
    }
    const berth = BERTHS[(Number(ship.berthIndex) || 0) % BERTHS.length] || BERTHS[0];
    if (ship.arrivingKind === 'pull' && state?.ships) {
        const ships = new Map(state.ships);
        ships.set(ship.id, { ...ship, status: 'docked' });
        const meta = buildDockLayoutFresh({ ...state, ships }).byShipId.get(ship.id);
        if (meta) return { tileX: meta.tileX, tileY: meta.tileY };
    }
    return field.nearestClear(berth, clearance);
}

// A docked fleet holds its formation this long after a ship casts off
// (HarborTraffic's FLEET_HOLD_MS): a clearing departure keeps its slot in the
// projected dock layout until then.
export const HARBOR_FLEET_HOLD_MS = 5000;

// Phase 4 fix — when a clearing departure gives its held berth up: the end
// of its own cast-off (none for a hull turned out of a return, which is
// already under way: departureTimeline) plus HARBOR_FLEET_HOLD_MS. The
// reducer's projected dock targets and HarborTraffic's release scheduler
// both read it.
export function harborBerthReleaseAt(ship = {}) {
    const startedAt = Number(ship.departStartedAt) || 0;
    return startedAt + (ship.turnedFromReturn ? 0 : CAST_OFF_MS) + HARBOR_FLEET_HOLD_MS;
}

// Phase 1 fix — the moorings as they will be (HarborTraffic's dock
// targets): the dock layout with every arriving pull and every returning
// rejected or cancelled ship already docked (with the push status it redocks
// with), and a ship that has just cast off (`now < harborBerthReleaseAt`:
// its own cast-off end plus HARBOR_FLEET_HOLD_MS) still holding its place. A Map of
// ship id → { tileX, tileY, x, y }; empty when nothing is out. The reducer
// stamps each new pull's `arrivingToTile` from it once per pass, and the
// renderer resolves the very same targets.
export function buildProjectedDockTargets(state, now = Date.now()) {
    const targets = new Map();
    if (!state?.ships) return targets;
    let ships = null;
    for (const [id, ship] of state.ships) {
        const pull = ship.status === 'arriving' && !['fetch', 'pr', 'pr-merge'].includes(ship.arrivingKind);
        const clearing = ship.status === 'departing' && now < harborBerthReleaseAt(ship);
        if (!pull && !clearing && ship.status !== 'rejecting' && ship.status !== 'cancelling') continue;
        ships ||= new Map(state.ships);
        ships.set(id, {
            ...ship,
            status: 'docked',
            pushStatus: ship.status === 'rejecting' ? 'rejected' : ship.status === 'cancelling' ? 'cancelled' : ship.pushStatus,
        });
    }
    if (!ships) return targets;
    const layout = buildDockLayoutFresh({ ...state, ships });
    for (const [id, meta] of layout.byShipId) targets.set(id, { tileX: meta.tileX, tileY: meta.tileY, x: meta.x, y: meta.y });
    return targets;
}

// The water route an inbound cutter sails in on: a merged PR from its
// roadstead mooring (or wherever it turned back from), every other arrival
// from the open-sea entry.
export function inboundArrivalRouteTiles(ship, dockTile) {
    const from = finiteTile(ship.prFromTile);
    if (ship.arrivingKind === 'pr-merge' && from) return composeWaterPath(from, dockTile);
    return composeInboundRouteTiles(dockTile, { ...ship, departFromTile: dockTile });
}

// Plans an arrival on `ship` from `startedAt`: its duration from the route
// to its resolved mooring, `arrivedAt`, and whether it rises out of open sea
// (`seaEntry`: a pull, a fetch, a PR create or an unmatched merge) or
// crosses the harbor from its roadstead (a moored PR's merge).
function planInboundArrival(state, ship, startedAt, dock = inboundMooringTile(state, ship)) {
    const route = inboundArrivalRouteTiles(ship, dock);
    ship.arrivingDuration = inboundArrivalDurationMs(routeLengthTiles(route));
    ship.arrivingStartedAt = startedAt;
    ship.arrivedAt = startedAt + ship.arrivingDuration;
    ship.seaEntry = !(ship.arrivingKind === 'pr-merge' && finiteTile(ship.prFromTile));
    ship.fromSea = ship.seaEntry;
}

// The distance (ground tiles) an arriving cutter has sailed along its
// arrival route at `now`, as the renderer draws it (the departure profile
// run backwards: it slows into its mooring), and that route.
function inboundArrivalProgress(state, ship, now) {
    const dock = inboundMooringTile(state, ship);
    const route = inboundArrivalRouteTiles(ship, dock);
    const length = routeLengthTiles(route);
    const duration = Math.max(1, Number(ship.arrivingDuration) || INBOUND_DURATION_MS);
    const elapsed = Math.max(0, now - (Number(ship.arrivingStartedAt) || now));
    const distance = elapsed >= duration ? length : length - harborSailDistance(duration - elapsed, length, duration);
    return { route, length, distance: Math.max(0, Math.min(length, distance)) };
}

// Where an arriving cutter lies at `now` along its arrival route.
export function inboundArrivalTile(state, ship = {}, now = Date.now()) {
    const { route, distance } = inboundArrivalProgress(state, ship, now);
    return sampleRouteTile(route, distance);
}

// The texels (of 16) an arriving sea-entry cutter shows at `now`: its reveal
// over the first ARRIVAL_REVEAL_TILES of its route, the dissolve read
// backwards.
function inboundArrivalKeepLevel(state, ship, now) {
    if (ship.seaEntry === false) return 16;
    const { distance } = inboundArrivalProgress(state, ship, now);
    return dissolveKeepLevel(1 - distance / ARRIVAL_REVEAL_TILES);
}

// The texels (of 16) an exiting cutter shows at `now`: whole until its
// dissolve, then 12, 8 and 4 over its thirds.
function inboundExitKeepLevel(ship, now) {
    const timeline = inboundExitTimeline(ship);
    if (!timeline) return 16;
    const span = timeline.visualEndAt - timeline.dissolveStartAt;
    if (!(span > 0) || now < timeline.dissolveStartAt) return 16;
    return Math.max(4, dissolveKeepLevel((now - timeline.dissolveStartAt) / span));
}

// When an inbound cutter moored: its planned `arrivedAt`, else (a hull
// planned before Phase 1.6) its arrival start plus its duration.
export function inboundMooredAt(ship = {}) {
    const arrivedAt = Number(ship.arrivedAt);
    if (Number.isFinite(arrivedAt)) return arrivedAt;
    const startedAt = Number(ship.arrivingStartedAt) || 0;
    return startedAt + Math.max(0, Number(ship.arrivingDuration) || INBOUND_DURATION_MS);
}

// The route an exiting cutter sails: from its mooring out along its bound
// open-sea corridor (`exitToId`).
export function inboundExitRouteTiles(ship = {}) {
    const from = finiteTile(ship.exitFromTile);
    if (!from) return [];
    return composeWaterRouteTiles(from, { departExitId: ship.exitToId });
}

// The exit's clock: the weigh-anchor beat, then the voyage (the departure
// planner's piecewise clock, offshore boost included) with its dissolve.
export function inboundExitTimeline(ship = {}) {
    const startedAt = Number(ship.exitStartedAt);
    const plan = ship.exitPlan;
    if (!Number.isFinite(startedAt) || !plan) return null;
    const voyage = voyageWithDissolve({
        routeLength: Number(plan.routeLength) || 0,
        offshoreTransitionDistance: Number(plan.offshoreTransitionDistance) || 0,
        innerDurationMs: Number(plan.innerDurationMs) || 0,
        offshoreDurationMs: Number(plan.offshoreDurationMs) || 0,
        offshoreSpeedScale: Number(plan.offshoreSpeedScale) || 1,
        ...(Number(plan.offshoreSpeed) > 0 ? { offshoreSpeed: Number(plan.offshoreSpeed) } : null),
        force: false,
    });
    const weighMs = Math.max(0, Number(plan.weighMs) || 0);
    const weighEndAt = startedAt + weighMs;
    const visualEndAt = weighEndAt + voyage.sailMs;
    return {
        voyage,
        exitStartedAt: startedAt,
        weighMs,
        weighEndAt,
        dissolveStartAt: Math.min(visualEndAt, weighEndAt + voyage.dissolveStartMs),
        visualEndAt,
        retireAt: visualEndAt,
    };
}

// Where an exiting cutter lies at `now` along its exit route.
export function inboundExitTile(ship = {}, now = Date.now()) {
    const from = finiteTile(ship.exitFromTile);
    const timeline = inboundExitTimeline(ship);
    if (!from || !timeline) return from;
    if (now <= timeline.weighEndAt) return from;
    const route = inboundExitRouteTiles(ship);
    return sampleRouteTile(route, sampleDepartureDistance(timeline.voyage, now - timeline.weighEndAt)) || from;
}

// The mooring an inbound cutter lies at now (`layout`, the state's dock
// layout, places a docked pull).
function inboundCurrentMooring(state, ship, layout) {
    if (ship.status === 'docked') {
        const meta = layout?.byShipId?.get(ship.id);
        if (meta) return { tileX: meta.tileX, tileY: meta.tileY };
    }
    return inboundMooringTile(state, ship);
}

// Phase 1.6 — an inbound cutter whose dwell has run out (expired at
// `expiredAt`) weighs anchor and sails out along an open-sea corridor as
// `exiting`, still inbound, from the mooring it lay at. Under reduced motion,
// or once a whole exit would already be over, it retires at once.
function beginInboundExit(state, id, ship, now, expiredAt, motionScale, layout) {
    if (motionScale === 0) {
        retireHarborShip(state, id, ship, now, { recordFloor: false });
        return;
    }
    const from = inboundCurrentMooring(state, ship, layout);
    const family = harborCorridorFamily({ anchorageName: ship.anchorageName || '', zone: ship.waitingZone || '', tile: from });
    const corridors = HARBOR_CORRIDOR_FAMILIES[family] || HARBOR_CORRIDOR_FAMILIES.pier;
    const exitToId = corridors[stableHash(`${ship.id}:exit`) % corridors.length];
    const route = composeWaterRouteTiles(from, { departExitId: exitToId });
    const voyage = planDepartureVoyage({
        routeLength: routeLengthTiles(route),
        offshoreTransitionDistance: routeSeaLength(route),
        speed: harborCruiseSpeed(ship),
    });
    const exitDuration = INBOUND_EXIT_WEIGH_MS + voyage.sailMs;
    // Phase 4 fix — the exit runs on the dwell's own clock: it weighs anchor
    // when its dwell ran out (`expiredAt`), so a tab waking halfway through
    // the exit finds the cutter exactly where (and retiring exactly when) a
    // harbor that never slept would; one whose whole exit already lies in
    // the past is simply gone.
    const exitStartedAt = Number.isFinite(expiredAt) ? Math.min(now, expiredAt) : now;
    if (now >= exitStartedAt + exitDuration) {
        retireHarborShip(state, id, ship, now, { recordFloor: false });
        return;
    }
    Object.assign(ship, {
        status: 'exiting',
        exitFromTile: { tileX: from.tileX, tileY: from.tileY },
        exitToId,
        exitStartedAt,
        exitDuration,
        exitPlan: {
            routeLength: voyage.routeLength,
            offshoreTransitionDistance: voyage.offshoreTransitionDistance,
            innerDurationMs: voyage.innerDurationMs,
            offshoreDurationMs: voyage.offshoreDurationMs,
            offshoreSpeedScale: voyage.offshoreSpeedScale,
            offshoreSpeed: voyage.offshoreSpeed,
            weighMs: INBOUND_EXIT_WEIGH_MS,
            dissolveStartDistance: voyage.dissolveStartDistance,
        },
    });
}

// Moored PR cutters and inbound fetch hulls share the outer-roadstead
// lattice: the anchorages in fill order, a row further out each lap, so two
// hulls never moor on one tile. VB-13 — a new hull takes the first free
// mooring: one a merged or expired hull left is reused, never the tile of
// one still moored. HN-1 — at saturation the lattice never wraps onto an
// occupied mooring: past its designed rows the roadstead hands out its
// designated overflow water (open sea, clear of the solid offshore props
// and the buoys), so every hull keeps its own buoy however many arrive.
// Phase 3.2 — every candidate, designed or overflow, is checked against the
// real 42 x 49 px cutter frame of each mooring already held.
// Phase 1 fix — an exiting cutter keeps its roadstead berth claimed until it
// has sailed this far (ground tiles) from where it weighed anchor: through
// its weigh-anchor hold and its first strokes it still lies on the buoy.
export const INBOUND_EXIT_BERTH_CLEAR_TILES = 1.2;

// Whether an exiting cutter still lies within its berth's clearance radius
// at `now` (sampled the way the renderer draws its exit).
function inboundExitHoldsBerth(ship = {}, now = Date.now()) {
    if (ship.status !== 'exiting') return false;
    const from = finiteTile(ship.exitFromTile);
    const timeline = inboundExitTimeline(ship);
    if (!from || !timeline) return false;
    if (now >= timeline.retireAt) return false;
    if (now <= timeline.weighEndAt) return true;
    const at = inboundExitTile(ship, now);
    return !at || Math.hypot(at.tileX - from.tileX, at.tileY - from.tileY) < INBOUND_EXIT_BERTH_CLEAR_TILES;
}

function firstFreeRoadsteadTile(state, now = Date.now(), layout = buildDockLayoutFresh(state)) {
    const occupied = [];
    for (const ship of state.ships.values()) {
        // Phase 1.6 — a cutter that has weighed anchor (`exiting`) frees its
        // mooring once it has sailed clear of the berth (Phase 1 fix: never
        // during its weigh-anchor hold, while it still lies on the buoy).
        if (ship.status === 'exiting' && !inboundExitHoldsBerth(ship, now)) continue;
        const atRoadstead = ship.arrivingKind === 'fetch' || (ship.prShip && ship.arrivingKind === 'pr');
        const tile = atRoadstead ? finiteTile(ship.inboundRoadsteadTile) : null;
        if (tile) occupied.push(tile);
    }
    // Phase 3.2 — occupancy-aware: the designed lattice, then the
    // designated overflow water, each candidate checked against the real
    // cutter frame of every mooring held (HarborLayout.roadsteadMooringTile).
    // Phase 3 fix (Astra #6) — and clear of every visible docked hull (a
    // pier overflow fleet included), the test the dock layout applies back.
    const hulls = [...layout.byShipId.values()].filter(meta => meta.visualLeadId === meta.id);
    return roadsteadMooringTile(occupied, hulls);
}

export function pullRequestRoadsteadTile(state, now = Date.now(), layout = undefined) {
    return firstFreeRoadsteadTile(state, now, layout);
}

// HN-1 — inbound fetch hulls take the first free mooring on the same
// outer-roadstead lattice, counting the tiles of fetches still sailing in or
// at anchor — and of moored PR cutters, the lattice the two kinds share — so
// concurrent fetches never stack on one buoy.
function fetchRoadsteadTile(state, now = Date.now(), layout = undefined) {
    return firstFreeRoadsteadTile(state, now, layout);
}

export function pullRequestShipLabel(event = {}) {
    const match = String(event.prUrl || event.url || '').match(/\/pull\/(\d+)(?:[/?#]|$)/);
    if (match) return `PR #${match[1]}`;
    const detail = String(event.branch || event.prTitle || event.title || '').trim();
    return detail ? `PR ${detail}` : 'PR';
}

// The identity fields a PR cutter carries (pullRequestIdentity).
function pullRequestIdentityFields(item = {}) {
    const identity = pullRequestIdentity(item);
    return { prNumber: identity.number, prRepo: identity.repo, prRef: identity.ref };
}

function updatePullRequestMetadata(ship, event) {
    ship.prUrl = String(event.url || ship.prUrl || '');
    Object.assign(ship, pullRequestIdentityFields({
        url: ship.prUrl,
        prNumber: pullRequestNumber(event) ?? ship.prNumber,
    }));
    ship.prTitle = String(event.title || ship.prTitle || '');
    ship.label = pullRequestShipLabel(ship);
}

function recordMergeMetadata(ship, event) {
    const prior = ship.prMergeMetadata;
    ship.prMergeMetadata = {
        url: event.url || prior?.url || '',
        number: pullRequestNumber(event) ?? prior?.number ?? null,
        title: event.title || prior?.title || '',
    };
    updatePullRequestMetadata(ship, event);
}

function pullRequestShip(state, event, now, displayName = defaultRepoDisplayName) {
    state.nextSequence++;
    return {
        id: `pr:${event.id}`,
        project: event.project,
        branch: event.branch || '',
        targetRef: '',
        ...gitEventDebugMetadata(event, ''),
        repoName: displayName(event.project, event.branch || ''),
        quayIndex: assignedQuayIndex(state, event.project),
        sha: '',
        label: pullRequestShipLabel(event),
        inboundCargoCount: 0,
        berthIndex: state.nextSequence % BERTHS.length,
        laneIndex: stableHash(`${event.project}:${event.id}:pr`) % HARBOR_LANE_BAND_COUNT,
        eventTime: event.timestamp || now,
        createdAt: now,
        eventIds: [event.id],
        isInbound: true,
        prShip: true,
        prUrl: String(event.url || ''),
        ...pullRequestIdentityFields(event),
        prTitle: String(event.title || ''),
        prCreatedAt: event.timestamp || now,
        detachedHead: false,
        amendCount: 0,
    };
}

// A later unpushed scan supersedes an earlier publication, even when the
// observed push is still in the transcript or its ship has already retired.
// Match abbreviated hashes within a repo, without conflating two full SHAs.
function reconcileUnpushedScans(state, events) {
    const scans = new Map();
    for (const event of events) {
        if (event.type !== 'commit' || !hasScanSeq(event) || !(event.scannedAt > 0) || !event.sha || commitEventFailed(event)) continue;
        const key = commitShaIndexKey(event.project, normalizeSha(event.sha), 7);
        const entries = scans.get(key) || [];
        entries.push(event);
        scans.set(key, entries);
    }
    if (!scans.size) return events;
    const superseded = (project, sha, at) => {
        const normalized = normalizeSha(sha);
        return scans.get(commitShaIndexKey(project, normalized, 7))?.some(scan =>
            scan.scannedAt > at && shasMatch(normalized, normalizeSha(scan.sha)));
    };
    for (const [repo, records] of state.publishedCommitShas) {
        for (const [sha, record] of records) {
            if (superseded(repo, sha, record.publishedAt)) ownPublishedRepo(state.publishedCommitShas, repo).delete(sha);
        }
    }
    for (const [repo, records] of state.publishedCommitIds) {
        for (const [id, record] of records) {
            if (!superseded(repo, record.sha, record.publishedAt)) continue;
            ownPublishedRepo(state.publishedCommitIds, repo).delete(id);
            state.eventTombstones.delete(id);
            state.seenEventIds.delete(id);
            const ship = state.ships.get(id);
            if (ship?.status !== 'departing' || ship.departEventId !== record.pushEventId) continue;
            const batch = state.batches.get(`push-batch:${record.pushEventId}`);
            if (batch) batch.shipIds = batch.shipIds.filter(shipId => shipId !== id);
            forgetHarborShip(state, id, ship);
        }
    }
    return events.map(event => {
        if (event.type !== 'push' || !event.landedShas?.length) return event;
        const landedShas = event.landedShas.filter(sha => !superseded(event.project, sha, pushCompletedAt(event)));
        return landedShas.length === event.landedShas.length ? event : { ...event, landedShas, rewound: true };
    });
}

export function reduceHarborTrafficState(previous, events, options = {}) {
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const motionScale = options.motionScale === 0 ? 0 : 1;
    // Phase 4 fix — a pass bringing fresh events to a state with a stage
    // already overdue (a tab waking with both) first settles every elapsed
    // stage up to `now`, exactly as the reductions a harbor that never slept
    // ran on each deadline would have: an expired batch expires, an expired
    // PR cutter finishes its hold and exit, a return redocks at its due
    // time (settling a scuttle it already held from there). Only then are
    // the fresh events matched, against that settled state — a rewrite first
    // observed now scuttles from now, never backdated to an earlier redock.
    // Replay retention is not a lifecycle stage: its pruning stays with the
    // main pass (a pending event whose result arrives on this very pass is
    // still matched first). The settling pass carries no events, so it never
    // recurses.
    if (events?.length && nextLifecycleTransitionAt(previous, { motionScale, replay: false }) <= now) {
        previous = reduceHarborTrafficState(previous, [], {
            now,
            motionScale,
            activeProjects: options.activeProjects,
            repoDisplayName: options.repoDisplayName,
            liveShipTile: options.liveShipTile,
            lifecycleOnly: true,
        });
    }
    const state = cloneState(previous, { shareDocked: !events?.length && options.complete !== true });
    const displayName = typeof options.repoDisplayName === 'function' ? options.repoDisplayName : defaultRepoDisplayName;

    // 2.1 — the harbor keys every repo fact on `repoRoot || project`: a linked
    // worktree or subdirectory session joins its repo, and its checkout
    // stays on the event as presentation detail.
    const sortedEvents = [...(events || [])]
        // The server could not resolve where an `unresolved` event ran: it
        // never makes or moves a ship.
        .filter(event => event?.id && event?.type && event?.project && event.unresolved !== true && event.dryRun !== true)
        .map(harborRepoEvent)
        .flatMap(splitPartialPush)
        // Repository scans can timestamp both halves of a publication
        // to the same second. Dock its cargo before applying the push.
        .sort((a, b) => (a.timestamp - b.timestamp)
            || Number(a.type === 'push') - Number(b.type === 'push') || a.id.localeCompare(b.id));
    // Pushes may sit before a long commit tail while still applying to a live
    // docked ship, so transition correctness requires the complete ordered tail.
    const sorted = reconcileUnpushedScans(state, sortedEvents);
    const pushHistory = landedPushHistory(sorted);
    const relevantProjects = new Set(sorted.map(event => String(event.project || 'unknown')));
    for (const ship of state.ships.values()) {
        if (ship.project) relevantProjects.add(String(ship.project));
    }
    for (const [project] of state.repoQuays.entries()) {
        if (!relevantProjects.has(String(project || 'unknown'))) state.repoQuays.delete(project);
    }
    if (relevantProjects.size <= MAX_HARBOR_REPO_QUAYS) {
        for (const project of relevantProjects) assignedQuayIndex(state, project);
    }
    // Only events read it: a clock pass skips the work.
    const commitIdentityIndex = sorted.length ? buildCommitIdentityIndex(state) : null;
    let shipsByEventId = null;
    const shipForEventId = (id) => {
        if (!shipsByEventId) {
            shipsByEventId = new Map();
            for (const ship of state.ships.values()) {
                for (const eventId of ship.eventIds || [ship.id]) shipsByEventId.set(eventId, ship);
            }
        }
        return shipsByEventId.get(id) || null;
    };
    // The harbor as it stands: one dock layout for a whole run of pushes,
    // fetches and pull requests. Every hull such a run sails leaves the berth
    // it lay at when the run began, never one it would only have drifted to
    // between two pushes of the same batch. Only a change to what is docked
    // (a commit, a rewrite, a hull staying behind a failed push) lays the
    // harbor out again, on the next event that asks.
    let standing = null;
    const standingLayout = () => (standing ||= buildDockLayoutFresh(state));
    const berthsChanged = () => {
        standing = null;
    };
    let scuttleLayout = null;
    // Pulls and fetches set sailing on this pass: each arriving pull's
    // mooring is resolved once, at the end (buildProjectedDockTargets).
    const freshPulls = [];
    const returningHull = ship => ship.status === 'rejecting' || ship.status === 'cancelling';
    const scuttle = (ship) => {
        // VB-10 — a hull still sailing home from a rejected or cancelled push
        // fades once it has re-docked (`scuttleHeld` below).
        if (returningHull(ship)) {
            ship.scuttleOnDock = 'retire';
            return;
        }
        if (ship.status !== 'docked') return;
        scuttleLayout ||= standingLayout();
        const meta = scuttleLayout.byShipId.get(ship.id);
        if (meta) ship.departFromTile = { tileX: meta.tileX, tileY: meta.tileY };
        ship.status = 'scuttling';
        ship.scuttleStartedAt = now;
        berthsChanged();
    };
    // A rewrite or a vanish held while the hull sailed home applies at its berth.
    const scuttleHeld = (ship) => {
        const held = ship.scuttleOnDock;
        if (!held) return;
        ship.scuttleOnDock = null;
        scuttle(ship);
        if (held === 'vanish') ship.vanished = true;
    };
    // Live-only repos claim coastal slots only after this tail's commits have,
    // so a fresh replay parks fleets first and idle agents fill what's left.
    const activeProjects = Array.isArray(options.activeProjects) ? options.activeProjects : [];
    const occupiedBerths = new Set();
    for (const ship of state.ships.values()) {
        if (Number.isFinite(Number(ship.berthIndex))) occupiedBerths.add(Number(ship.berthIndex));
    }

    // `complete`: `events` is every git event on the wire, what a page load
    // would replay. A docked commit none of whose reports is still there
    // (its session left, or the server stopped listing it with no departure
    // the client saw) fades out as it would be absent after a reload; if a
    // report returns before or after the fade, the commit docks again. A
    // fading ship revives before this tail's pushes and rewrites apply, so a
    // push arriving with its returning report still sails it.
    const liveEventIds = options.complete === true ? new Set(sorted.map(event => event.id)) : null;
    const reportedLive = ship => (ship.eventIds || [ship.id]).some(id => liveEventIds.has(id));
    if (liveEventIds) {
        for (const ship of state.ships.values()) {
            if (!ship.vanished || ship.status !== 'scuttling' || !reportedLive(ship)) continue;
            ship.status = 'docked';
            ship.scuttleStartedAt = null;
            ship.vanished = false;
        }
    }

    for (const event of sorted) {
        if (event.type !== 'push') {
            if (harborEventIsTombstoned(state, event)) continue;
            if (state.seenEventIds.has(event.id)) {
                // X-4 — a later, richer report of an event already seen
                // updates its ship (sha, branch, a failed completion) instead
                // of being dropped as a duplicate. VB-3 — the seen set keys
                // on id, status and URL: a pull, fetch or PR whose settled
                // result (or URL) arrives later re-applies below.
                const signature = harborEventSignature(event);
                if (!SETTLING_EVENT_TYPES.has(event.type) || state.seenEventSignatures.get(event.id) === signature) continue;
                state.seenEventSignatures.set(event.id, signature);
                const ship = event.type === 'commit' ? shipForEventId(event.id) : null;
                if (ship) {
                    if (ship.status !== 'docked') continue;
                    if (commitEventFailed(event)) {
                        if (ship.eventIds.length <= 1) scuttle(ship);
                        else ship.eventIds = ship.eventIds.filter(id => id !== event.id);
                        continue;
                    }
                    mergeCommitIntoShip(ship, event);
                    berthsChanged();
                    indexCommitShip(commitIdentityIndex, ship);
                    continue;
                }
                // No ship yet (an earlier report failed or was unconfirmed):
                // treat the update as a first sighting below.
            } else {
                markHarborEventSeen(state, event, now);
                state.seenEventSignatures.set(event.id, harborEventSignature(event));
            }
        }

        if (event.type === 'commit') {
            // VB-3 — a commit still waiting on its result has not run.
            if (commitEventFailed(event) || !commitEventLanded(event)) continue;
            const containment = pushHistory.landed.has(event.project) || state.containmentRepos.has(event.project)
                || (hasScanSeq(event) && event.scannedAt > 0);
            const publication = firstPublicationForCommit(event, pushHistory, containment);
            if (publicationIsOld(publication, now)) continue;
            // A fresh publication still waiting on its cargo (a slow push
            // that completed with this report a second behind it) sails it,
            // as a reload would: the lane floor it wrote never buries it.
            const record = publication ? state.pushEvents.get(publication.id) : null;
            const awaited = Boolean(record) && !record.settledAt && !harborEventIsTombstoned(state, publication.event);
            if (!awaited && commitIsAtOrBelowReplayFloor(state, event, containment)) continue;
            const existingShip = findIndexedCommitShip(commitIdentityIndex, event);
            if (existingShip) {
                mergeCommitIntoShip(existingShip, event);
                berthsChanged();
                indexCommitShip(commitIdentityIndex, existingShip);
                shipsByEventId?.set(event.id, existingShip);
                continue;
            }
            const branch = eventBranch(event);
            const sha = normalizeSha(event.sha);
            const { berthIndex, quayIndex } = chooseBerthIndex(state, event.project, occupiedBerths);
            const laneIndex = stableHash(`${event.project}:${branch}:${event.id}`) % HARBOR_LANE_BAND_COUNT;
            state.nextSequence++;
            const ship = {
                id: event.id,
                project: event.project,
                checkout: event.checkout || event.project,
                worktree: event.worktree || null,
                branch,
                branches: eventBranches(event),
                targetRef: event.targetRef || '',
                ...gitEventDebugMetadata(event, branch),
                repoName: displayName(event.project, branch),
                quayIndex,
                sha: event.sha,
                shas: sha ? [sha] : [],
                shalessEvents: sha ? 0 : 1,
                label: cachedCleanCommitSubject(event.label || commitMessageFromCommand(event.command)) || event.label,
                status: 'docked',
                route: routeGraphMetadata('berth.assignment'),
                berthIndex,
                laneIndex,
                eventTime: event.timestamp || now,
                createdAt: now,
                eventIds: [event.id],
                // 3.6 — edge case flags inferred at commit time
                detachedHead: branch === '',
                hasUpstreamHint: typeof event.hasUpstream === 'boolean' ? event.hasUpstream : null,
                amendCount: 0,
                ...commitAttribution(event),
            };
            applyBranchEvidence(ship, event);
            state.ships.set(event.id, ship);
            ensureRepoAnchorage(state, event.project);
            berthsChanged();
            occupiedBerths.add(berthIndex);
            indexCommitShip(commitIdentityIndex, ship);
            shipsByEventId?.set(event.id, ship);
            continue;
        }

        // 2.9 / S-M7 — commits that left a branch without reaching a remote
        // (rebase, amend, reset). A replacement folds the new sha into the old
        // ship as its one amend; a commit with no replacement is scuttled
        // quietly, never sailed.
        if (event.type === 'rewritten') {
            berthsChanged();
            const branch = eventBranch(event);
            const replacements = new Map();
            for (const entry of Array.isArray(event.replacements) ? event.replacements : []) {
                const oldSha = normalizeSha(entry?.oldSha);
                const newSha = normalizeSha(entry?.newSha);
                if (oldSha && newSha) replacements.set(oldSha, newSha);
            }
            const oldShas = new Set([...(Array.isArray(event.oldShas) ? event.oldShas : []).map(normalizeSha), ...replacements.keys()].filter(Boolean));
            // R5 — explicit replacements and sha retirements first; a ship
            // they handled is no ghost.
            const handled = new Set();
            for (const ship of oldShas.size ? [...state.ships.values()] : []) {
                // VB-10 — a hull sailing home from a rejected push is rewritten too.
                if (ship.project !== event.project || (ship.status !== 'docked' && !returningHull(ship))) continue;
                const shas = shipShas(ship);
                const oldSha = [...oldShas].find(candidate => shas.some(sha => shasMatch(sha, candidate)));
                if (!oldSha) continue;
                handled.add(ship);
                const branches = shipBranches(ship);
                if (branch && branches.length > 1 && branches.includes(branch)) {
                    // Still reachable from another branch: it only leaves this one.
                    dropShipBranch(ship, branch);
                    continue;
                }
                const newSha = [...replacements.entries()].find(([candidate]) => shasMatch(candidate, oldSha))?.[1];
                if (!newSha) {
                    scuttle(ship);
                    continue;
                }
                for (const twin of [...state.ships.values()]) {
                    if (twin === ship || twin.project !== ship.project || twin.status !== 'docked') continue;
                    if (!shipShas(twin).some(sha => shasMatch(sha, newSha))) continue;
                    handled.add(twin);
                    unindexCommitShip(commitIdentityIndex, twin);
                    // The twin is the new sha's own report: the folded hull
                    // carries its event ids on, so the report keeps it on the
                    // wire (VB-10; retiring them left no hull at all).
                    for (const id of twin.eventIds || [twin.id]) {
                        if (!ship.eventIds.includes(id)) ship.eventIds.push(id);
                        shipsByEventId?.set(id, ship);
                    }
                    state.ships.delete(twin.id);
                }
                ship.shas = [...shas.filter(sha => !shasMatch(sha, oldSha)), newSha];
                ship.sha = newSha;
                ship.amendCount = Math.max(0, Number(ship.amendCount || 0)) + 1;
                ship.amendFlashAt = now;
                indexCommitShip(commitIdentityIndex, ship);
            }
            // Ghost commits (an observed sha the repo lacks, or a sha-less
            // observation no scan matches) retire by event id, quietly.
            const oldIds = new Set(Array.isArray(event.oldIds) ? event.oldIds.map(String) : []);
            if (oldIds.size) {
                for (const ship of [...state.ships.values()]) {
                    if (handled.has(ship) || ship.project !== event.project || (ship.status !== 'docked' && !returningHull(ship))) continue;
                    if ((ship.eventIds || [ship.id]).some(id => oldIds.has(id))) scuttle(ship);
                }
            }
            continue;
        }

        // 3.2 — pull/fetch as inbound ships sailing toward harbor.
        if (event.type === 'pull' || event.type === 'fetch') {
            // VB-3 — it sails in only on its reported success; a pending or
            // failed command brings nothing in.
            if (!gitEventLanded(event)) continue;
            // Aged from its result, as a push is (VB-1): one held by an
            // approval still landed just now.
            const resultAt = event.completedAt || event.timestamp;
            const eventAge = Number.isFinite(resultAt) && resultAt > 0
                ? Math.max(0, now - resultAt)
                : 0;
            if (eventAge > RECENT_PUSH_REPLAY_MS) continue;
            const inboundId = `inbound:${event.id}`;
            const existing = state.ships.get(inboundId);
            if (existing) {
                existing.inboundCargoCount = parseIncomingCommits(event) || existing.inboundCargoCount;
                continue;
            }
            const branch = eventBranch(event);
            const laneIndex = stableHash(`${event.project}:${branch}:${event.id}:inbound`) % HARBOR_LANE_BAND_COUNT;
            const cargoCount = parseIncomingCommits(event);
            // A fetch anchors at the outer roadstead (first free mooring,
            // HN-1); a pull sails to a berth.
            const isFetch = event.type === 'fetch';
            const { berthIndex, quayIndex } = isFetch
                ? { berthIndex: -1, quayIndex: assignedQuayIndex(state, event.project) }
                : chooseBerthIndex(state, event.project, occupiedBerths);
            state.nextSequence++;
            const ship = {
                id: inboundId,
                project: event.project,
                branch,
                targetRef: event.targetRef || '',
                ...gitEventDebugMetadata(event, branch),
                repoName: displayName(event.project, branch),
                quayIndex,
                sha: '',
                label: inboundGitLabel(event, branch),
                status: 'arriving',
                arrivingKind: isFetch ? 'fetch' : 'pull',
                route: routeGraphMetadata(isFetch ? 'inbound.fetch-roadstead' : 'inbound.pull'),
                inboundCargoCount: cargoCount,
                inboundRoadsteadTile: isFetch ? fetchRoadsteadTile(state, now, standingLayout()) : null,
                berthIndex: berthIndex >= 0 ? berthIndex : (state.nextSequence % BERTHS.length),
                laneIndex,
                eventTime: event.timestamp || now,
                createdAt: now,
                eventIds: [event.id],
                isInbound: true,
                detachedHead: false,
                amendCount: 0,
            };
            // Phase 1.6 — the arrival lasts its route to the mooring it will
            // take; it rises out of open sea. A sailing pull is planned to
            // its berth here and to its resolved mooring once, at the end of
            // the pass (freshPulls).
            if (isFetch || motionScale === 0) planInboundArrival(state, ship, now);
            else planInboundArrival(state, ship, now, harborWaterField().nearestClear(BERTHS[ship.berthIndex % BERTHS.length], harborHullClearance(ship)));
            if (motionScale === 0) {
                // Phase 1 fix — under reduced motion the cutter lies at its
                // mooring at once (no sail in), its dwell running from now;
                // it retires in place when that dwell ends.
                ship.status = isFetch ? 'anchored' : 'docked';
                ship.arrivingStartedAt = now - ship.arrivingDuration;
                ship.arrivedAt = now;
            } else {
                freshPulls.push(ship);
            }
            state.ships.set(inboundId, ship);
            if (ship.status === 'docked') berthsChanged();
            occupiedBerths.add(ship.berthIndex);
            continue;
        }

        // W7.9 (SW-P9) — pull requests as the PR cutter class. A failed
        // command sails nothing; a PR older than the replay window appears
        // already moored (or already at the quay) instead of re-sailing.
        if (event.type === 'pr') {
            // VB-3 — a cutter moors or sails only on the command's reported
            // success, aged from that result.
            if (!gitEventLanded(event)) continue;
            const resultAt = event.completedAt || event.timestamp;
            const eventAge = Number.isFinite(resultAt) && resultAt > 0
                ? Math.max(0, now - resultAt)
                : 0;
            const sail = motionScale !== 0 && eventAge <= RECENT_PUSH_REPLAY_MS;
            if (event.action === 'create') {
                const moored = state.ships.get(`pr:${event.id}`);
                if (moored) {
                    const createIdentity = pullRequestIdentity(event);
                    const mergeIdentity = pullRequestIdentity(moored.prMergeMetadata || {});
                    const contradictsMerge = moored.arrivingKind === 'pr-merge' && (
                        (createIdentity.number !== null && mergeIdentity.number !== null
                            && createIdentity.number !== mergeIdentity.number)
                        || (createIdentity.repo && mergeIdentity.repo && createIdentity.repo !== mergeIdentity.repo)
                    );
                    const mergeId = contradictsMerge && moored.eventIds.find(id => id !== event.id);
                    if (!mergeId) {
                        updatePullRequestMetadata(moored, { ...event, url: moored.prUrl || event.url });
                        continue;
                    }
                    // Keep the quay arrival and give the newly identified create its own cutter.
                    state.ships.delete(moored.id);
                    moored.id = `pr:${mergeId}`;
                    moored.eventIds = [mergeId];
                    moored.prTitle = '';
                    moored.prUrl = '';
                    moored.prNumber = null;
                    updatePullRequestMetadata(moored, moored.prMergeMetadata);
                    state.ships.set(moored.id, moored);
                    shipsByEventId = null;
                }
                if (eventAge > PR_SHIP_MOOR_MS) continue;
                const ship = pullRequestShip(state, event, now, displayName);
                Object.assign(ship, {
                    status: sail ? 'arriving' : 'anchored',
                    arrivingKind: 'pr',
                    route: routeGraphMetadata('inbound.fetch-roadstead'),
                    inboundRoadsteadTile: pullRequestRoadsteadTile(state, now, standingLayout()),
                    prMooredAt: sail ? 0 : (event.timestamp || now),
                });
                // Phase 1.6 — an explicit arrival from open sea; one already
                // moored (no sail) moored when it was opened.
                const mooredAt = event.timestamp || now;
                planInboundArrival(state, ship, now);
                if (!sail) {
                    ship.arrivingStartedAt = mooredAt - ship.arrivingDuration;
                    ship.arrivedAt = mooredAt;
                }
                state.ships.set(ship.id, ship);
                continue;
            }
            if (event.action !== 'merge') continue;
            // A merge already applied, re-reported richer, sails nothing more.
            const merged = shipForEventId(event.id);
            if (merged) {
                recordMergeMetadata(merged, event);
                continue;
            }
            // Phase 1 fix — an exit already sailed (a suspended tab's first
            // reduce in a while) retires before any match: the merge then
            // arrives fresh from open sea, never resurrecting the hull at its
            // long-left mooring.
            for (const [id, ship] of [...state.ships]) {
                if (ship.status !== 'exiting' || !ship.prShip || ship.project !== event.project) continue;
                const timeline = inboundExitTimeline(ship);
                const endsAt = timeline?.retireAt ?? ((Number(ship.exitStartedAt) || 0) + (Number(ship.exitDuration) || 0));
                if (now >= endsAt) retireHarborShip(state, id, ship, now, { recordFloor: false });
            }
            const moored = findMooredPullRequest(state, event);
            if (eventAge > PR_QUAY_HOLD_MS) {
                if (moored) retireHarborShip(state, moored.id, moored, now, { recordFloor: false });
                continue;
            }
            if (!moored && state.ships.has(`pr:${event.id}`)) continue;
            const ship = moored || pullRequestShip(state, event, now, displayName);
            if (moored && !ship.eventIds.includes(event.id)) ship.eventIds.push(event.id);
            // Phase 1.6 — a cutter already sailing out turns back for its
            // merge from where it is now, its exit forgotten. Phase 1 fix —
            // one still sailing in to its roadstead turns for the quay from
            // where it is on its arrival, never from the mooring it has not
            // reached; a turn mid-dissolve (or mid-reveal) records the
            // texels it still shows so the renderer reveals it back from
            // there.
            const turnedBack = moored?.status === 'exiting';
            const diverted = moored?.status === 'arriving';
            const liveTile = turnedBack
                ? (inboundExitTile(moored, now) || moored.exitFromTile)
                : (diverted ? inboundArrivalTile(state, moored, now) : null);
            const fromTile = liveTile
                ? harborWaterField().nearestClear({
                    tileX: Math.round(liveTile.tileX * 100) / 100,
                    tileY: Math.round(liveTile.tileY * 100) / 100,
                }, 0.3)
                : (moored ? moored.inboundRoadsteadTile : null);
            const revealFromKeep = turnedBack ? inboundExitKeepLevel(moored, now)
                : (diverted ? inboundArrivalKeepLevel(state, moored, now) : 16);
            if (moored) {
                Object.assign(ship, { exitFromTile: null, exitToId: null, exitStartedAt: null, exitDuration: null, exitPlan: null });
                if (revealFromKeep < 16) Object.assign(ship, { revealFromKeep, revealFromAt: now });
                else Object.assign(ship, { revealFromKeep: null, revealFromAt: null });
            }
            ship.branch = event.branch || ship.branch || '';
            recordMergeMetadata(ship, event);
            const { berthIndex, quayIndex } = chooseBerthIndex(state, event.project, occupiedBerths);
            Object.assign(ship, {
                status: sail || turnedBack || diverted ? 'arriving' : 'anchored',
                arrivingKind: 'pr-merge',
                route: routeGraphMetadata('inbound.pull'),
                prFromTile: fromTile ? { tileX: fromTile.tileX, tileY: fromTile.tileY } : null,
                inboundRoadsteadTile: null,
                berthIndex,
                quayIndex,
                prMergedAt: event.timestamp || now,
                prQuayedAt: 0,
                eventTime: event.timestamp || now,
            });
            // Its own route: across the harbor from its mooring (a local
            // transfer, fully visible), or in from open sea when no cutter
            // was waiting.
            planInboundArrival(state, ship, now);
            if (!sail && !turnedBack && !diverted) {
                const quayedAt = event.timestamp || now;
                ship.arrivingStartedAt = quayedAt - ship.arrivingDuration;
                ship.arrivedAt = quayedAt;
                ship.prQuayedAt = quayedAt;
            }
            state.ships.set(ship.id, ship);
            occupiedBerths.add(berthIndex);
            continue;
        }

        if (event.type === 'push') {
            // VB-1 — a push ages from its result: one held by an approval or a
            // slow pre-push hook past the replay window still landed just now.
            const resultAt = event.completedAt || event.timestamp;
            const eventAge = Number.isFinite(resultAt) && resultAt > 0
                ? Math.max(0, now - resultAt)
                : 0;
            // Phase 0.2 — two different reasons to skip the sail, kept apart:
            // a historical replay (older than the replay window) plays
            // nothing at all, while a fresh push under reduced motion
            // settles at once but still shows its static summary card.
            const skipOldReplay = eventAge > RECENT_PUSH_REPLAY_MS;
            const reducedMotionPush = motionScale === 0 && !skipOldReplay;
            const skipDepartureAnimation = reducedMotionPush || skipOldReplay;
            const pushTime = Number.isFinite(event.timestamp) && event.timestamp > 0 ? event.timestamp : 0;
            const batchId = `push-batch:${event.id}`;
            const previousPush = state.pushEvents.get(event.id);
            if (!previousPush && harborEventIsTombstoned(state, event)) continue;
            const status = harborEventStatus(event);
            const previousStatus = previousPush?.status || null;
            // A stale pending copy must never inherit a result and publish
            // a different branch. Nor may a less precise copy widen a
            // verified set of landed SHAs to the entire lane.
            if (previousStatus && status === 'unknown') continue;
            if (previousStatus === 'success' && status === 'success'
                && !event.landedShas?.length && (previousPush.noCargo || previousPush.landedCount)) continue;
            const existingBatch = state.batches.get(batchId);
            const statusChanged = previousStatus && previousStatus !== status;
            // S-H4 / P-D3 — a push whose lifecycle has played is settled: it
            // never re-fires on a later reduce unless its status changes.
            // #6 — a later report's reason reaches even a settled push.
            if (previousPush && event.reason) previousPush.reason = String(event.reason);
            if (previousPush?.settledAt && !statusChanged) continue;
            const branch = eventBranch(event);
            const target = pushTarget(event);
            if (target.landed.length) state.containmentRepos.add(event.project);
            if (status === 'success' && target.cargo) {
                // A floor per pushed lane only: a push with no known branch
                // writes none (S-H2).
                for (const pushedBranch of target.branches) {
                    recordCommitReplayFloor(state, event.project, pushedBranch, pushTime, now);
                    recordCommitPushFloor(state, event.project, pushedBranch, pushTime, now);
                }
                clearHarborDockOverflowForPush(state, event, pushTime, target, now);
                const landedAt = pushTime || now;
                if (landedAt > (state.lastLandedPushAt.get(event.project) || 0)) {
                    state.lastLandedPushAt.delete(event.project);
                    state.lastLandedPushAt.set(event.project, landedAt);
                }
            }
            const pushMetadata = gitEventDebugMetadata(event, branch);
            // When this push failed (its result, never later than now), kept
            // across re-reports; none for a historical replay (Phase 0.2).
            const failedAt = status === 'failed' && !skipOldReplay
                ? ((previousStatus === 'failed' && Number(previousPush?.failedAt)) || Math.min(now, Number(resultAt) > 0 ? Number(resultAt) : now))
                : null;
            // 3.1 — capture force flag (true / 'lease' / 'includes')
            const forceFlag = isForcePush(event.force) ? event.force : null;
            const pushRecord = (overrides) => ({
                id: event.id,
                project: event.project,
                checkout: event.checkout || event.project,
                branch,
                status,
                ...pushMetadata,
                force: forceFlag,
                deleted: event.deleted === true,
                tagsOnly: event.tagsOnly === true,
                tag: event.tag ? String(event.tag) : '',
                reason: event.reason ? String(event.reason) : '',
                landedCount: target.landed.length,
                noCargo: !target.cargo,
                eventTime: event.timestamp || now,
                // Replay retention runs from the completion (pruneHarborReplayState).
                completedAt: pushCompletedAt(event) || now,
                // The failure's standing clock (getFailedPushState): when it
                // failed, never for a historical replay.
                failedAt,
                batchId: null,
                seenAt: previousPush?.seenAt || now,
                observedAt: previousPush?.observedAt || previousPush?.seenAt || now,
                celebrated: previousPush?.celebrated === true,
                settledAt: null,
                ...overrides,
            });

            let selectedShips = [];
            const existingShipIds = new Set(existingBatch?.shipIds || []);
            const selectedIds = new Set();
            const addShip = (ship) => {
                if (!ship || selectedIds.has(ship.id)) return;
                selectedIds.add(ship.id);
                selectedShips.push(ship);
            };
            if (existingBatch?.shipIds?.length) {
                existingBatch.shipIds
                    .map(id => state.ships.get(id))
                    .filter(Boolean)
                    .forEach(addShip);
            }
            for (const ship of state.ships.values()) {
                if (!shipEligibleForPush(ship, event, previousPush, now, target, status)) continue;
                addShip(ship);
            }
            selectedShips.sort(compareDepartingShips);

            if (status !== 'success' && status !== 'failed' && status !== 'rejected' && status !== 'cancelled') {
                if (existingBatch?.status === 'unknown') state.batches.delete(batchId);
                state.pushEvents.set(event.id, pushRecord());
                continue;
            }

            // Phase 3.1 — the landed-SHA publication history, written whenever
            // a push lands (reduced motion and historical replays included).
            if (status === 'success' && target.cargo) recordPublishedCommits(state, event, selectedShips, target, now);

            if (!existingBatch && selectedShips.length === 0) {
                // A non-success push with nothing to sail settles at once.
                state.pushEvents.set(event.id, pushRecord({ settledAt: status === 'success' ? null : now }));
                continue;
            }

            const newShipCount = selectedShips.filter(ship => !existingShipIds.has(ship.id)).length;
            if (previousPush && !statusChanged && existingBatch && newShipCount === 0) continue;

            const dockLayout = standingLayout();
            const shipIds = selectedShips.map(ship => ship.id);
            const acceptedShipIds = [...new Set([...(existingBatch?.acceptedShipIds || existingBatch?.shipIds || []), ...shipIds])]
                .slice(-MAX_HARBOR_SHIPS);
            const replayClock = !existingBatch && skipOldReplay ? historicalReplayClock(now) : null;
            // Phase 3 fix (Astra #3) — a push first observed with no known
            // cargo (a record, no batch) whose first landed commit reaches
            // the wire later starts that first visible pack at discovery,
            // never back at the push's observation: no hull teleports along
            // its route. The record keeps when it was observed and whether
            // it has celebrated (`observedAt`, `celebrated`).
            const firstCargoAfterEmpty = Boolean(previousPush) && !existingBatch && !previousPush.batchId && !statusChanged;
            const startedAt = existingBatch?.startedAt
                || (replayClock
                    ? replayClock.startedAt
                    : (statusChanged || firstCargoAfterEmpty ? now : previousPush?.seenAt || now));
            const convoy = status === 'success'
                ? (existingBatch?.convoy || releaseConvoyMetadata(event, branch, selectedShips, status, forceFlag, displayName))
                : null;
            const batch = {
                ...(existingBatch || {}),
                id: batchId,
                project: event.project,
                branch,
                quayIndex: assignedQuayIndex(state, event.project),
                repoName: displayName(event.project, branch),
                label: event.label || existingBatch?.label || '',
                targetRef: event.targetRef || existingBatch?.targetRef || '',
                status,
                ...pushMetadata,
                // 3.1 — keep force flag on the batch so renderers can branch on it
                force: forceFlag,
                convoy,
                shipIds,
                shipCount: shipIds.length,
                // Phase 0.2 — every distinct hull this push ever accepted (a
                // verified sha arriving late counts once; a replayed report
                // of one already carried adds nothing), and the cargo count
                // it freezes before any hull retires (pruneHarborBatches).
                acceptedShipIds,
                cargoCount: acceptedShipIds.length,
                sequence: existingBatch?.sequence || ++state.nextBatchSequence,
                eventTime: event.timestamp || existingBatch?.eventTime || now,
                startedAt,
                statusUpdatedAt: statusChanged ? now : existingBatch?.statusUpdatedAt || now,
                failedAt: status === 'failed' ? (failedAt || null) : null,
            };
            if (replayClock) {
                // A historical replay never fires a finale, cast-off moment
                // or summary card: its arrival is its (past) start.
                Object.assign(batch, replayClock);
            } else if (reducedMotionPush && !existingBatch) {
                // Reduced motion: the hulls settle at once and the static
                // summary card shows from now for the push's window.
                batch.reducedMotion = true;
                batch.lastArrivalAt = startedAt;
                batch.lastSailMs = 0;
                // The static card's clock, whatever the motion preference
                // does afterwards.
                batch.summaryStartAt = startedAt;
            }
            state.batches.set(batchId, batch);
            state.pushEvents.set(event.id, pushRecord({ batchId }));
            // The failed push's slip stays the batch's origin even after its
            // hulls move on (Phase 0.1: success batches seal theirs as they
            // retire).
            const sealOrigin = (ship, tile) => {
                if (!tile) return;
                const points = batch.sealedOriginPoints = (batch.sealedOriginPoints || []).filter(point => point.shipId !== ship.id);
                const world = toWorld(tile.tileX, tile.tileY);
                points.push({ x: world.x, y: world.y, shipId: ship.id });
            };

            const departSquadCount = Math.max(1, selectedShips.length);
            // Phase 3.1 — a pack this push already launched is frozen: its
            // membership, tier, start, plan and bound corridor never change
            // when late cargo joins the same batch, and it never regroups.
            // A genuine status correction (statusChanged) re-plans as before.
            const launchedOnThisPush = (ship) => status === 'success' && !statusChanged
                && ship.status === 'departing' && ship.departEventId === event.id
                && Number.isFinite(Number(ship.departStartedAt)) && Number(ship.departMsOverride) > 0;
            const frozenShips = selectedShips.filter(launchedOnThisPush);
            const frozenIds = new Set(frozenShips.map(ship => ship.id));
            // Late joiners: hulls this already-launched success push picks up
            // on a later reduce. They sail in the next free cast-off slots
            // and never fire a second cast-off moment (`lateJoin`).
            const extendingLaunched = Boolean(existingBatch) && status === 'success' && previousStatus === 'success' && !statusChanged
                && (frozenShips.length > 0 || Number.isFinite(Number(existingBatch.lastArrivalAt)));
            // Lane-local squad order (per branch), for any reader that sizes
            // a departing hull by its place in its own lane.
            const laneOrder = new Map();
            const laneCounts = new Map();
            for (const ship of selectedShips) {
                const lane = normalizeRepoBranch(ship.branch || '');
                laneOrder.set(ship.id, laneCounts.get(lane) || 0);
                laneCounts.set(lane, (laneCounts.get(lane) || 0) + 1);
            }
            // Titan packs sail as one hull: members of a docked pack that leave
            // together stay hidden behind the first selected member of that pack.
            const departPacks = new Map();
            for (const ship of selectedShips) {
                if (frozenIds.has(ship.id)) continue;
                const key = dockLayout.byShipId.get(ship.id)?.visualLeadId || ship.id;
                const pack = departPacks.get(key) || { key, leadId: ship.id, size: 0, visibleIndex: departPacks.size, memberIds: new Set() };
                pack.size += 1;
                pack.memberIds.add(ship.id);
                departPacks.set(key, pack);
            }
            // Phase 3.1 — pre-cast-off hull-class continuity: each departing
            // pack sails as the tier its visible representative wore at the
            // dock (never re-sized by its place in the whole push), carrying
            // its exact departing count. A partial pack (only some of a
            // docked stack's SHAs landed) sails as the tier of the count it
            // carries; the members left behind re-form at the dock.
            for (const pack of departPacks.values()) {
                const lead = state.ships.get(pack.leadId);
                const dockMeta = dockLayout.byShipId.get(pack.key);
                const dockPack = dockLayout.visualPackByShipId.get(pack.key);
                const dockPackSize = Math.max(1, Number(dockPack?.visualPackSize) || 1);
                const representative = state.ships.get(pack.key);
                // Phase 3 fix (Astra #5) — the visible docked lead leaving on
                // a partial push (a 12-commit stack10 whose lead commit
                // alone landed) keeps the tier it wore at the dock for its
                // art, speed and clearance; its badge carries the exact
                // departing count. Only members leaving from behind a lead
                // that stays moored sail as the tier of their own count.
                // A branch convoy is no fleet: a branch pushed out of it, its
                // lead's included, sails as its own commit's hull.
                const representativeLeaves = pack.memberIds.has(pack.key) && !dockMeta?.branchConvoy;
                if (!dockMeta || !representative) {
                    pack.tierKey = lead?.departTierKey || harborShipTier(lead || {}).key;
                } else if (pack.size === dockPackSize || representativeLeaves) {
                    if (pack.size !== dockPackSize) pack.partial = true;
                    pack.tierKey = harborShipTier({
                        ...representative,
                        status: 'docked',
                        departTierKey: null,
                        repoDockIndex: dockMeta.repoDockIndex,
                        repoDockCount: dockMeta.repoDockCount,
                        repoTotalDockCount: dockMeta.repoTotalDockCount,
                        repoDockVisibleCount: dockPack?.visibleCount ?? dockMeta.repoDockVisibleCount,
                        squadShipCount: dockPack?.visibleCount ?? dockMeta.squadShipCount,
                        visualPackSize: dockPackSize,
                    }).key;
                } else {
                    pack.partial = true;
                    pack.tierKey = harborShipTier({
                        status: 'docked',
                        repoDockIndex: 0,
                        repoDockCount: pack.size,
                        visualPackSize: pack.size > 1 ? pack.size : 1,
                    }).key;
                }
            }
            const departing = [];
            selectedShips.forEach((ship, departSquadIndex) => {
                // Phase 3.1 — a launched pack of this push sails on untouched.
                if (frozenIds.has(ship.id)) return;
                // A ship a later publication already sent to sea never turns
                // back for this failed push (#3).
                if (status !== 'success' && ship.status === 'departing' && ship.pushEventId && ship.pushEventId !== event.id) return;
                const turning = status === 'success' && (ship.status === 'rejecting' || ship.status === 'cancelling');
                if (turning) {
                    // Bind the live start once, before the return clock is
                    // cleared: where the hull is drawn (the renderer's
                    // `liveShipTile`), else where its return voyage puts it
                    // now. Planning, drawing and sealing all sail from it.
                    const drawn = finiteTile(typeof options.liveShipTile === 'function' ? options.liveShipTile(ship, now) : null);
                    const live = drawn || returnVoyageTile(ship, now);
                    if (live) {
                        ship.sortieFrom = harborWaterField().nearestClear({
                            tileX: Math.round(live.tileX * 100) / 100,
                            tileY: Math.round(live.tileY * 100) / 100,
                        }, 0.3);
                    }
                    ship.turnedFromReturn = true;
                    ship.boomerangStartedAt = null;
                    ship.cancelReturnStartedAt = null;
                    clearReturnPlan(ship);
                } else if (ship.status === 'docked') {
                    // A hull leaving its mooring is under no earlier turn.
                    ship.turnedFromReturn = false;
                }
                const dockMeta = dockLayout.byShipId.get(ship.id);
                const departPack = departPacks.get(dockMeta?.visualLeadId || ship.id) || { leadId: ship.id, size: 1, visibleIndex: departSquadIndex };
                // Always reassign visual pack membership so partial-pack return
                // splits never keep pointing at a still-returning former leader.
                ship.visualPackLeadId = departPack.leadId;
                ship.visualPackSize = departPack.leadId === ship.id ? departPack.size : 1;
                // P-D3 — only a docked ship takes a new start tile and route;
                // one already under way keeps the course it is sailing.
                const placeFromDock = ship.status === 'docked' || !ship.departFromTile;
                if (placeFromDock || turning) {
                    // Phase 3.1 — the frozen pre-cast-off tier and the exact
                    // departing count its badge carries (speed, spacing,
                    // clearance and art all read the tier).
                    ship.departTierKey = departPack.tierKey || null;
                    ship.departCargoCount = departPack.leadId === ship.id ? departPack.size : 1;
                    ship.departPartialPack = departPack.partial === true;
                }
                if (placeFromDock) {
                    ship.departLaneIndex = laneOrder.get(ship.id) ?? 0;
                    ship.departLaneCount = laneCounts.get(normalizeRepoBranch(ship.branch || '')) || 1;
                }
                if (extendingLaunched) {
                    ship.lateJoin = true;
                    ship.departBatchStartedAt = batch.startedAt;
                } else if (placeFromDock) {
                    ship.lateJoin = false;
                }
                const berth = BERTHS[ship.berthIndex % BERTHS.length] || BERTHS[0];
                const departWaterZone = dockMeta?.waitingZone || ship.waitingZone || 'harbor';
                const routeBands = isCommitLagoonZone(departWaterZone)
                    ? COMMIT_LAGOON_ROUTE_BANDS
                    : LOCAL_WATER_ROUTE_BANDS;
                const routeIndex = stableHash(`${event.project}:${branch}:${event.id}:${departWaterZone}:water-route`) % routeBands.length;
                const routeBand = routeBands[routeIndex] || routeBands[0];
                const route = placeFromDock ? waterRouteMetadataForBand(routeBand, { ...ship, departWaterZone }) : ship.route;
                if (convoy && !convoy.routeId && route?.id) convoy.routeId = route.id;
                if (!batch.route && route) batch.route = route;
                ship.pushStatus = status;
                ship.pushSource = pushMetadata.source || '';
                ship.pushConfidence = pushMetadata.confidence;
                ship.pushInferred = pushMetadata.inferred === true;
                ship.pushObserved = pushMetadata.observed === true;
                ship.pushRemote = pushMetadata.remote || '';
                ship.pushRef = shipPushRef(event, ship, status) || pushMetadata.ref || '';
                ship.batchId = batchId;
                ship.pushEventId = event.id;
                if (placeFromDock) {
                    ship.waitingZone = departWaterZone;
                    ship.departWaterZone = departWaterZone;
                    ship.departSquadIndex = departSquadIndex;
                    ship.departSquadCount = departSquadCount;
                    ship.departRouteIndex = routeIndex;
                    ship.route = route;
                    ship.departFromTile = dockMeta
                        ? { tileX: dockMeta.tileX, tileY: dockMeta.tileY }
                        : { tileX: berth.tileX, tileY: berth.tileY };
                }
                if (dockMeta && placeFromDock) {
                    ship.repoDockIndex = dockMeta.repoDockIndex;
                    ship.repoDockCount = dockMeta.repoDockCount;
                    ship.repoTotalDockCount = dockMeta.repoTotalDockCount;
                    ship.repoDockVisibleCount = dockMeta.repoDockVisibleCount;
                    ship.repoSegmentIndex = dockMeta.repoSegmentIndex;
                    ship.repoSegmentCount = dockMeta.repoSegmentCount;
                    ship.squadIndex = dockMeta.squadIndex;
                    ship.squadCount = dockMeta.squadCount;
                    ship.squadShipIndex = dockMeta.squadShipIndex;
                    ship.squadShipCount = dockMeta.squadShipCount;
                    ship.squadDensity = dockMeta.squadDensity;
                    ship.compactCommitLabel = dockMeta.compactCommitLabel;
                    ship.showCommitLabel = dockMeta.showCommitLabel;
                    ship.formationColumn = dockMeta.column;
                    ship.formationRow = dockMeta.row;
                    ship.waitingZone = dockMeta.waitingZone;
                    ship.departWaterZone = dockMeta.waitingZone;
                    ship.anchorageName = dockMeta.anchorageName;
                    ship.anchorageIndex = dockMeta.anchorageIndex;
                }
                // 3.1 — propagate force flag to each ship so draw/lifecycle helpers can react.
                ship.pushForce = forceFlag;
                ship.convoy = convoy ? {
                    ...convoy,
                    routeId: convoy.routeId || route?.id || '',
                    index: departSquadIndex,
                    leaderShipId: convoy.leaderShipId || selectedShips[0]?.id || ship.id,
                } : null;
                if (status === 'failed') {
                    sealOrigin(ship, ship.departFromTile);
                    ship.status = 'docked';
                    ship.failedAt = failedAt;
                    ship.departEventId = null;
                    ship.departStartedAt = null;
                    return;
                }
                // Rejected push boomerangs: out then back, redocks with caution flag.
                if (status === 'rejected') {
                    const restart = statusChanged || !ship.boomerangStartedAt;
                    if (restart) {
                        ship.boomerangStartedAt = skipDepartureAnimation
                            ? now - BOOMERANG_OUT_MS - BOOMERANG_IN_MS - 1
                            : now + departPack.visibleIndex * DEPARTURE_STAGGER_MS;
                    }
                    ship.status = skipDepartureAnimation ? 'docked' : 'rejecting';
                    // Phase 3.1 — the clearance-verified reach, bound once.
                    if (skipDepartureAnimation) {
                        ship.boomerangReachTiles = null;
                        clearReturnPlan(ship);
                    } else if (restart || ship.boomerangReachTiles == null) {
                        bindReturnPlan(ship, true);
                    }
                    ship.departEventId = event.id;
                    return;
                }
                // 5.11 — cancelled push: half-speed return to berth, no collision flare.
                if (status === 'cancelled') {
                    const restart = statusChanged || !ship.cancelReturnStartedAt;
                    if (restart) {
                        ship.cancelReturnStartedAt = skipDepartureAnimation
                            ? now - CANCEL_RETURN_MS - 1
                            : now + departPack.visibleIndex * DEPARTURE_STAGGER_MS;
                    }
                    ship.status = skipDepartureAnimation ? 'docked' : 'cancelling';
                    if (skipDepartureAnimation) {
                        ship.cancelReachTiles = null;
                        clearReturnPlan(ship);
                    } else if (restart || ship.cancelReachTiles == null) {
                        bindReturnPlan(ship, false);
                    }
                    ship.departEventId = event.id;
                    return;
                }
                ship.status = 'departing';
                ship.departEventId = event.id;
                if (status === 'success' && previousStatus !== 'success') {
                    ship.departStartedAt = null;
                }
                departing.push({ ship, departPack });
            });
            // A hull still docked now carries this push's outcome.
            if (selectedShips.some(ship => ship.status === 'docked')) berthsChanged();
            // P-D6/P-D7 — the convoy sails at its slowest hull's cruise speed,
            // each departure lasting its own route's length, and casts off in
            // line astern: the hull nearest open water first, then each next
            // one about 1.5 hull lengths of sailing later, so no ship sails
            // through a mooring still occupied. Phase 1.4 — a force push
            // keeps that formation at its boosted speed, spaced for it. Pack
            // members share their lead's plan so a titan retires together.
            // Phase 0.1 — each visible pack's voyage is planned once here
            // (route identity, length, segment durations) and persisted on
            // its hulls, so the renderer samples the very same clock.
            const packPlans = new Map();
            for (const { ship, departPack } of departing) {
                if (packPlans.has(departPack)) continue;
                const lead = state.ships.get(departPack.leadId) || ship;
                const sailing = { ...lead, visualPackSize: departPack.size };
                // A hull turned out of its return plans from where it was
                // when the publication landed (#3), never its far slip.
                const startTile = departureStartTile(lead);
                // Phase 1.2 — bound once, from the anchorage the hull
                // actually leaves (HARBOR_CORRIDOR_FAMILIES).
                const exitId = departureExitId({ ...lead, departExitId: null, sortieFrom: startTile }, null);
                const routeTiles = departureRouteTiles({ ...lead, departExitId: exitId }, startTile);
                packPlans.set(departPack, {
                    // Phase 3 fix (Astra #2) — a hull turned out of its
                    // return is already under way at sea: it sails on now,
                    // with no cast-off and no berth stagger.
                    turned: lead.turnedFromReturn === true,
                    startTile,
                    exitId,
                    length: routeLengthTiles(routeTiles),
                    // Where the route leaves the map: the inner cruise ends
                    // there and the open-sea leg begins.
                    transition: routeSeaLength(routeTiles),
                    speed: harborCruiseSpeed(sailing),
                    hull: harborHullLengthTiles(sailing),
                });
            }
            const plans = [...packPlans.values()];
            // Phase 3.1 — late joiners never sail faster than the packs
            // already launched (no overtaking), and keep their cast-off
            // spacing from them.
            const frozenLeads = frozenShips.filter(ship => !ship.visualPackLeadId || ship.visualPackLeadId === ship.id);
            const frozenSpeed = Number(existingBatch?.convoySpeed) > 0
                ? Number(existingBatch.convoySpeed)
                : (frozenLeads.length ? Math.min(...frozenLeads.map(ship => harborCruiseSpeed(ship))) : null);
            const convoySpeed = Math.min(1, ...plans.map(plan => plan.speed), ...(extendingLaunched && frozenSpeed ? [frozenSpeed] : []));
            const forced = isForcePush(forceFlag);
            // Spaced at the speed the convoy actually sails its inner run.
            const sailSpeed = convoySpeed * (forced ? FORCE_SPEED_SCALE : 1);
            const spacingMs = (1.5 * Math.max(0, ...plans.map(plan => plan.hull), ...frozenLeads.map(ship => harborHullLengthTiles(ship))) / sailSpeed) * 1000;
            // The first cast-off slot a late joiner may take: never in the
            // past (no hull teleports along its route) and one spacing past
            // the last pack already launched or scheduled.
            let slotBase = startedAt;
            if (extendingLaunched) {
                const lastLaunched = Math.max(
                    Number(existingBatch?.lastCastOffAt) || 0,
                    ...frozenShips.map(ship => Number(ship.departStartedAt) || 0),
                );
                const nextFreeSlot = lastLaunched > 0 ? lastLaunched + spacingMs : startedAt;
                slotBase = Math.max(now, nextFreeSlot);
            }
            let berthRank = 0;
            plans
                .sort((a, b) => a.length - b.length)
                .forEach((plan) => {
                    plan.voyage = planDepartureVoyage({
                        routeLength: plan.length,
                        offshoreTransitionDistance: plan.transition,
                        speed: convoySpeed,
                        force: forced,
                    });
                    plan.durationMs = plan.voyage.sailMs;
                    // Only packs casting off from a berth take stagger slots.
                    plan.offset = plan.turned ? 0 : (berthRank++) * spacingMs;
                });
            for (const { ship, departPack } of departing) {
                const plan = packPlans.get(departPack);
                const { voyage } = plan;
                ship.sortieFrom = { ...plan.startTile };
                ship.departExitId = plan.exitId;
                ship.departRouteLength = voyage.routeLength;
                ship.offshoreTransitionDistance = voyage.offshoreTransitionDistance;
                ship.innerDurationMs = voyage.innerDurationMs;
                ship.offshoreDurationMs = voyage.offshoreDurationMs;
                ship.offshoreCruiseSpeed = voyage.offshoreSpeed;
                ship.departMsOverride = plan.durationMs;
                ship.departStartedAt = skipDepartureAnimation
                    // Settled at once: its whole clock lies in the past.
                    ? now - CAST_OFF_MS - ship.departMsOverride - DEPARTURE_WAKE_TAIL_MS - 1
                    // A hull turned out of its return sails on from now.
                    : (plan.turned ? now : ship.departStartedAt || Math.round(slotBase + plan.offset));
                const timeline = departureTimeline(ship);
                ship.castOffEndAt = timeline.castOffEndAt;
                ship.dissolveStartDistance = timeline.dissolveStartDistance;
                ship.dissolveStartAt = timeline.dissolveStartAt;
                ship.visualEndAt = timeline.visualEndAt;
                ship.retireAt = timeline.retireAt;
            }
            // VB-12 — the finale and the batch's expiry run from its last
            // hull's last visible texel (the latest absolute end across every
            // staggered pack), not a fixed 48 s departure.
            // Phase 3.1 — a late joiner only ever extends the batch's end.
            if (!skipDepartureAnimation && departing.length) {
                const last = departing.reduce((latest, { ship }) => (
                    !latest || ship.visualEndAt > latest.visualEndAt ? ship : latest
                ), null);
                const previousEnd = extendingLaunched ? Number(existingBatch?.lastArrivalAt) : NaN;
                if (!Number.isFinite(previousEnd) || last.visualEndAt >= previousEnd) {
                    batch.lastArrivalAt = last.visualEndAt;
                    batch.lastSailMs = last.departMsOverride;
                }
            }
            if (departing.length) {
                // Phase 3 fix (Astra #4) — a slower late pack lowers the
                // batch's convoy speed, so no later extension overtakes it;
                // packs already launched keep their frozen clocks.
                batch.convoySpeed = extendingLaunched && Number(existingBatch?.convoySpeed) > 0
                    ? Math.min(Number(existingBatch.convoySpeed), convoySpeed)
                    : convoySpeed;
                if (!skipDepartureAnimation) {
                    const record = state.pushEvents.get(event.id);
                    if (record) record.celebrated = true;
                }
                const lastCastOff = Math.max(0, ...departing.map(({ ship }) => Number(ship.departStartedAt) || 0));
                batch.lastCastOffAt = Math.max(Number(existingBatch?.lastCastOffAt) || 0, lastCastOff);
            }
            if (extendingLaunched && departing.length) {
                // The batch keeps its first cast-off (`startedAt`); late
                // joiners are counted, never celebrated again.
                batch.lateJoinCount = (Number(existingBatch?.lateJoinCount) || 0) + departing.length;
                batch.lateJoinedAt = now;
            }
        }
    }

    if (liveEventIds) {
        for (const ship of state.ships.values()) {
            if (ship.vanished || ship.isInbound) continue;
            // VB-10 — a hull sailing home holds its vanish until it re-docks:
            // no complete reduce may follow its return.
            if (returningHull(ship)) {
                if (ship.scuttleOnDock !== 'retire') ship.scuttleOnDock = reportedLive(ship) ? null : 'vanish';
                continue;
            }
            if (ship.status !== 'docked' || reportedLive(ship)) continue;
            scuttle(ship);
            ship.vanished = true;
        }
        reconcileHarborOverflowOnComplete(state, sorted, commitIdentityIndex, pushHistory, now);
    }

    let inboundLayout = null;
    // Phase 4.3 — a stage that ended before this pass (a suspended tab
    // resuming hours later) settles from when it was due, never from now: a
    // return redocks at its due time, and the scuttle it held starts there
    // too, retiring on this very pass once its fade is over.
    const dueAt = (due) => (Number.isFinite(due) ? Math.min(now, due) : now);
    const settleHeldScuttle = (id, ship, at) => {
        if (ship.status !== 'scuttling') return;
        ship.scuttleStartedAt = at;
        // Reduced motion settles the fade on this very pass, as the ordinary
        // scuttle branch below does (a vanished hull is forgotten, a
        // rewritten one retired).
        if (motionScale !== 0 && now - at < SCUTTLE_MS) return;
        if (ship.vanished) forgetHarborShip(state, id, ship);
        else retireHarborShip(state, id, ship, now, { recordFloor: false });
    };
    for (const [id, ship] of state.ships) {
        // Boomerang lifecycle: out then back, then redock with caution flag.
        if (ship.status === 'rejecting') {
            const startedAt = ship.boomerangStartedAt || now;
            const totalMs = BOOMERANG_OUT_MS + BOOMERANG_IN_MS;
            if (motionScale === 0 || now - startedAt >= totalMs) {
                const at = dueAt(startedAt + totalMs);
                ship.status = 'docked';
                ship.pushStatus = 'rejected';
                ship.rejectedAt = at;
                ship.boomerangStartedAt = null;
                ship.boomerangReachTiles = null;
                clearReturnPlan(ship);
                ship.departStartedAt = null;
                ship.visualPackLeadId = null;
                ship.visualPackSize = null;
                ship.departTierKey = null;
                ship.departCargoCount = null;
                ship.departEventId = null;
                scuttleHeld(ship);
                settleHeldScuttle(id, ship, at);
            }
            continue;
        }
        // 5.11 — cancelled lifecycle: half-speed return then redock, no caution flag.
        if (ship.status === 'cancelling') {
            const startedAt = ship.cancelReturnStartedAt || now;
            if (motionScale === 0 || now - startedAt >= CANCEL_RETURN_MS) {
                const at = dueAt(startedAt + CANCEL_RETURN_MS);
                ship.status = 'docked';
                ship.pushStatus = 'cancelled';
                ship.cancelledAt = at;
                ship.cancelReturnStartedAt = null;
                ship.cancelReachTiles = null;
                clearReturnPlan(ship);
                ship.departStartedAt = null;
                ship.visualPackLeadId = null;
                ship.visualPackSize = null;
                ship.departTierKey = null;
                ship.departCargoCount = null;
                ship.departEventId = null;
                scuttleHeld(ship);
                settleHeldScuttle(id, ship, at);
            }
            continue;
        }
        // 3.2 — inbound lifecycle: arrive then dock (pull) or anchor (fetch,
        // a moored PR, a merged PR at its quay berth). Phase 1.6 — it moors
        // at its planned `arrivedAt`, and its dwell runs from there.
        if (ship.status === 'arriving') {
            const mooredAt = inboundMooredAt(ship);
            if (motionScale === 0 || now >= mooredAt) {
                const at = Math.min(now, mooredAt);
                if (ship.arrivingKind === 'fetch' || ship.arrivingKind === 'pr') {
                    ship.status = 'anchored';
                    if (ship.arrivingKind === 'pr') ship.prMooredAt = ship.prMooredAt || at;
                } else if (ship.arrivingKind === 'pr-merge') {
                    ship.status = 'anchored';
                    ship.prQuayedAt = ship.prQuayedAt || at;
                } else {
                    ship.status = 'docked';
                    ship.eventTime = ship.eventTime || now;
                }
                ship.arrivedAt = at;
            } else {
                continue;
            }
        }
        // VB-2 — a docked pull hull expires on the fetch clock below: no
        // later event ever sails an inbound hull out as cargo. Phase 1.6 —
        // when its dwell ends it weighs anchor and exits (`exiting`).
        if (ship.status === 'docked' && ship.isInbound) {
            const expiredAt = inboundMooredAt(ship) + INBOUND_MOORED_DWELL_MS;
            if (now > expiredAt) {
                inboundLayout ||= buildDockLayoutFresh(state);
                beginInboundExit(state, id, ship, now, expiredAt, motionScale, inboundLayout);
            }
            continue;
        }
        // 3.2 — anchored fetch ships expire after their dwell; W7.9 moored
        // and quayed PR cutters on their own holds, each counted from the
        // moment it moored.
        if (ship.status === 'anchored') {
            const mooredAt = inboundMooredAt(ship);
            const expiredAt = ship.arrivingKind === 'pr'
                ? (ship.prMooredAt || mooredAt) + PR_SHIP_MOOR_MS
                : ship.arrivingKind === 'pr-merge'
                    ? (ship.prQuayedAt || mooredAt) + PR_QUAY_HOLD_MS
                    : mooredAt + INBOUND_MOORED_DWELL_MS;
            if (now > expiredAt) beginInboundExit(state, id, ship, now, expiredAt, motionScale, null);
            continue;
        }
        // Phase 1.6 — an exiting cutter retires once its exit is sailed
        // (at once under reduced motion), leaving no replay floor.
        if (ship.status === 'exiting') {
            const endsAt = (Number(ship.exitStartedAt) || now) + (Number(ship.exitDuration) || 0);
            if (motionScale === 0 || now >= endsAt) retireHarborShip(state, id, ship, now, { recordFloor: false });
            continue;
        }
        // 2.9 — a rewritten commit fades where it lay, then retires without
        // a floor (its replacement may still be docking).
        if (ship.status === 'scuttling') {
            if (motionScale === 0 || now - (ship.scuttleStartedAt || now) >= SCUTTLE_MS) {
                if (ship.vanished) forgetHarborShip(state, id, ship);
                else retireHarborShip(state, id, ship, now, { recordFloor: false });
            }
            continue;
        }
        if (ship.status !== 'departing') continue;
        // Phase 0.1 — a departing hull retires at its last visible texel
        // (`retireAt`, the renderer's `visualEndAt`): no invisible tail.
        // Phase 0.2 — under reduced motion (a live toggle included) every
        // departure settles on this pass, a future-staggered one too.
        const timeline = Number.isFinite(Number(ship.departStartedAt))
            ? departureTimeline(ship)
            : departureTimeline({ ...ship, departStartedAt: now });
        if (motionScale === 0 || now >= timeline.retireAt) {
            const batch = ship.batchId ? state.batches.get(ship.batchId) : null;
            if (batch) {
                // The start it sailed from: a live turn's bound start, else its slip.
                const startTile = departureStartTile(ship);
                // A hull that never sailed (reduced motion, a failure, or a
                // staggered hull a live toggle settled before it cast off)
                // seals its slip; one that sailed, where its bound route
                // leaves the map.
                const castOff = Number.isFinite(Number(ship.departStartedAt)) && now >= timeline.castOffEndAt;
                const sailed = castOff && !batch.reducedMotion && (batch.status || 'unknown') !== 'failed';
                const endpointTile = sailed
                    ? routeSeaTile(departureRouteTiles(ship, startTile)) || startTile
                    : (ship.turnedFromReturn ? startTile : shipSlipTile(ship));
                if (endpointTile) {
                    const world = toWorld(endpointTile.tileX, endpointTile.tileY);
                    batch.sealedOriginPoints = (batch.sealedOriginPoints || []).filter(point => point.shipId !== ship.id);
                    batch.sealedOriginPoints.push({ x: world.x, y: world.y, shipId: ship.id });
                }
                // Settled early by a live reduced-motion toggle: the batch's
                // summary window runs from now, not a voyage never sailed.
                // Its static card runs from this settlement whatever the
                // motion preference does next (summaryStartAt).
                if (motionScale === 0 && Number(batch.lastArrivalAt) > now) {
                    batch.lastArrivalAt = now;
                    batch.reducedMotionSettledAt = now;
                    if (!Number.isFinite(Number(batch.summaryStartAt))) batch.summaryStartAt = now;
                }
            }
            retireHarborShip(state, id, ship, now);
        }
    }

    for (const [id, batch] of state.batches) {
        // VB-12 — a sailing batch lasts its finale and summary past its last
        // arrival; one with no departure keeps the fixed clock.
        const expiresAt = Number.isFinite(batch.lastArrivalAt)
            ? batch.lastArrivalAt + PUSH_SUMMARY_WINDOW_MS
            : (batch.startedAt || now) + PUSH_SUMMARY_WINDOW_MS + DEPARTURE_MS;
        if (now > expiresAt) {
            state.batches.delete(id);
            const push = state.pushEvents.get(String(id).replace(/^push-batch:/, ''));
            if (push && push.status !== 'success') push.settledAt = now;
        }
    }

    pruneHarborShips(state, now);
    reconcileUnderwayVisualPacks(state);
    pruneHarborBatches(state);
    pruneHarborRepoQuays(state);
    syncRepoAnchorages(state, activeProjects);
    if (options.lifecycleOnly !== true) pruneHarborReplayState(state, now);
    state.packThresholds = planPackThresholds(state, state.packThresholds);

    // Phase 1 fix — every pull set sailing on this pass sails to the one
    // mooring the renderer will draw it into: the projected dock layout with
    // every arriving pull, returning hull and clearing departure in place,
    // resolved once after the pass's final anchorage allocation.
    const arrivingPulls = freshPulls.filter(ship => (
        ship.status === 'arriving' && ship.arrivingKind === 'pull' && state.ships.get(ship.id) === ship
    ));
    if (arrivingPulls.length) {
        const targets = buildProjectedDockTargets(state, now);
        for (const ship of arrivingPulls) {
            const target = targets.get(ship.id);
            if (!target) continue;
            ship.arrivingToTile = { tileX: target.tileX, tileY: target.tileY };
            planInboundArrival(state, ship, Number(ship.arrivingStartedAt) || now);
        }
    }

    return state;
}

export function harborStateHasTimedLifecycle(state) {
    if (state?.batches?.size) return true;
    for (const ship of state?.ships?.values?.() || []) {
        if (ship.status === 'docked' && !ship.isInbound) continue;
        // Moored and quayed PR cutters only expire, on the maintenance tick.
        if (ship.status === 'anchored' && ship.prShip) continue;
        return true;
    }
    return false;
}

// Phase 4.3 — the earliest instant (ms) at or after which a reduction with
// no new events (`reduceHarborTrafficState(state, [], { now })`) could
// change `state`; `Infinity` when nothing in it runs on a clock, `-Infinity`
// when a reduction is due at once (reduced motion settles every voyage on
// the next pass). HarborTraffic skips its 4 Hz reduction while `now` lies
// before it. Deadlines the reducer tests strictly (`now > expiresAt`: a
// batch's expiry, an inbound or PR dwell, replay retention) are returned as
// `deadline + 1`, the first millisecond the test holds, so a clock standing
// on the deadline never re-reduces for nothing; inclusive ones (`now >=`)
// exactly at the deadline. Every deadline is the stage's own due time, so a
// tab resuming after several of them reduces once and settles them all
// (the reducer chains arrival → mooring → dwell expiry → exit in one pass,
// from their due times).
//   - arriving: moors at `inboundMooredAt` (its planned `arrivedAt`);
//   - rejecting / cancelling: redocks when its return is sailed;
//   - scuttling: retires SCUTTLE_MS after its fade began;
//   - departing: retires at its timeline's `retireAt`;
//   - a docked pull or anchored fetch: its dwell; a moored PR cutter its
//     two-hour hold, a quayed merged PR its ten-minute hold;
//   - exiting: retires once its exit voyage is sailed;
//   - a batch: expires its summary window after its last arrival (its
//     static summary card, `summaryStartAt + SCREEN_SUMMARY_MS`, always
//     ends inside that window) or, with no departure, its fixed clock;
//   - push records and seen events no live hull or batch names: their
//     replay retention (HARBOR_REPLAY_RETENTION_MS) runs out.
// Size caps and anchorage bookkeeping run on HarborTraffic's maintenance
// pass, which this gate never suppresses. `replay: false` leaves the replay
// retention deadlines out (the reducer's settle-first check: only ship and
// batch stages).
export function nextLifecycleTransitionAt(state, { motionScale = 1, replay = true } = {}) {
    if (!state?.ships) return Infinity;
    const reduced = motionScale === 0;
    let next = Infinity;
    // NaN (an unparseable clock) never transitions: the reducer's own
    // comparisons against it are all false.
    const due = (at) => {
        if (at < next) next = at;
    };
    for (const ship of state.ships.values()) {
        switch (ship.status) {
        case 'rejecting':
        case 'cancelling': {
            if (reduced) return -Infinity;
            const startedAt = ship.status === 'rejecting' ? ship.boomerangStartedAt : ship.cancelReturnStartedAt;
            // A return with no start clock never completes on time.
            if (startedAt) due(Number(startedAt) + (ship.status === 'rejecting' ? BOOMERANG_OUT_MS + BOOMERANG_IN_MS : CANCEL_RETURN_MS));
            break;
        }
        case 'arriving':
            if (reduced) return -Infinity;
            due(inboundMooredAt(ship));
            break;
        case 'docked':
            if (ship.isInbound) due(inboundMooredAt(ship) + INBOUND_MOORED_DWELL_MS + 1);
            break;
        case 'anchored': {
            const mooredAt = inboundMooredAt(ship);
            due((ship.arrivingKind === 'pr'
                ? (ship.prMooredAt || mooredAt) + PR_SHIP_MOOR_MS
                : ship.arrivingKind === 'pr-merge'
                    ? (ship.prQuayedAt || mooredAt) + PR_QUAY_HOLD_MS
                    : mooredAt + INBOUND_MOORED_DWELL_MS) + 1);
            break;
        }
        case 'exiting': {
            if (reduced) return -Infinity;
            const duration = Number(ship.exitDuration) || 0;
            const startedAt = Number(ship.exitStartedAt);
            if (startedAt) due(startedAt + duration);
            else if (duration <= 0) return -Infinity;
            break;
        }
        case 'scuttling':
            if (reduced) return -Infinity;
            if (ship.scuttleStartedAt) due(Number(ship.scuttleStartedAt) + SCUTTLE_MS);
            break;
        case 'departing': {
            if (reduced) return -Infinity;
            const timeline = departureTimeline(ship);
            if (timeline) due(timeline.retireAt);
            break;
        }
        default:
            break;
        }
    }
    for (const batch of state.batches?.values?.() || []) {
        if (Number.isFinite(batch.lastArrivalAt)) due(batch.lastArrivalAt + PUSH_SUMMARY_WINDOW_MS + 1);
        else if (batch.startedAt) due(batch.startedAt + PUSH_SUMMARY_WINDOW_MS + DEPARTURE_MS + 1);
    }
    if (replay && (state.pushEvents?.size || state.seenEventIds?.size)) {
        const liveIds = harborLiveEventIds(state);
        for (const [id, push] of state.pushEvents || []) {
            if (liveIds.has(id)) continue;
            const retainedFrom = harborPushRetentionTime(push);
            if (!Number.isFinite(retainedFrom)) return -Infinity;
            due(retainedFrom + HARBOR_REPLAY_RETENTION_MS + 1);
        }
        for (const id of state.seenEventIds || []) {
            if (liveIds.has(id)) continue;
            const seenAt = Number(state.seenEventTimes?.get(id) || 0);
            if (!Number.isFinite(seenAt)) return -Infinity;
            due(seenAt + HARBOR_REPLAY_RETENTION_MS + 1);
        }
    }
    return next;
}

export function cleanCommitLabelCacheSize() {
    return _cleanCommitLabelCache.size;
}
