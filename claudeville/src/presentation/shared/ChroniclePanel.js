import {
    ChronicleEventKind,
    chronicleDateFromKey,
    chronicleDateKey,
    chronicleDateWindow,
    summarizeDay,
} from '../../application/ChronicleLog.js';
import {
    DIURNAL_BAND_LABELS,
    diurnalBandForMinute,
    diurnalBandForTimestamp,
    resolveDiurnalBands,
} from '../../application/ChronicleScenario.js';
import {
    ILLUMINATOR_DETAIL_MODES,
    ILLUMINATOR_STYLES,
    compileChronicleStory,
    extractSymbolicSceneFromDay,
} from '../../application/ChronicleStoryCompiler.js';
import { spendCostState } from '../../application/SpendLedger.js';
import { THEME } from '../../config/theme.js';
import { eventBus } from '../../domain/events/DomainEvent.js';
import { EVENTS } from '../../domain/events/eventNames.js';
import { AgentBiography } from '../../domain/value-objects/AgentBiography.js';
import { Appearance } from '../../domain/value-objects/Appearance.js';
import { solarDayFor } from '../character-mode/SolarClock.js';
import { withPostcardFrame } from '../character-mode/Postcard.js';
import { AvatarCanvas } from './AvatarCanvas.js';
import { buildBookOfLivesViewModel } from './BookOfLivesModel.js';
import { providerPresentation } from './AgentPresentation.js';
import {
    LOOM_HOURS_PER_DAY,
    LOOM_PANEL_HEIGHT,
    LOOM_PANEL_WIDTH,
    decodeCoverageBits,
    drawLoomToCanvas,
    encodeLoomPng,
    renderLoomFrieze,
    renderLoomToRgba,
    weaveDay,
} from './ChronicleLoom.js';
import { el, replaceChildren } from './DomSafe.js';
import { formatCost, formatNumber, shortProjectName } from './Formatters.js';
import { getModelVisualIdentity } from './ModelVisualIdentity.js';
import { createProviderCrestNode, milestoneSealPath } from './UiAssets.js';

const DAY_MILESTONE_DEFS = Object.freeze([
    Object.freeze({ key: 'keel-laid', title: 'KEEL LAID', detail: 'Commits laid in the yard' }),
    Object.freeze({ key: 'maiden-voyage', title: 'MAIDEN VOYAGE', detail: 'Cargo sailed to remote' }),
    Object.freeze({ key: 'release-crown', title: 'RELEASE CROWN', detail: 'Release crowned in harbor' }),
    Object.freeze({ key: 'mended', title: 'MENDED', detail: 'Failing command mended' }),
    Object.freeze({ key: 'long-night', title: 'LONG NIGHT', detail: 'Late watch kept by lantern' }),
]);

/** Pure day-highlight milestone seal selector for the Chronicle Day Book. */
export function buildChronicleDayMilestones(events = [], summary = null) {
    const list = Array.isArray(events) ? events : [];
    const activeHours = new Set();
    let commits = Number(summary?.commits) || 0;
    let pushes = Number(summary?.pushes) || 0;
    let mends = Number(summary?.mends) || 0;
    let releases = Number(summary?.releases) || 0;
    let hasNightWatch = false;

    for (const ev of list) {
        if (!ev || typeof ev !== 'object') continue;
        const kind = String(ev.kind || ev.type || '').trim().toLowerCase();
        if (kind === ChronicleEventKind.COMMIT) commits++;
        else if (kind === ChronicleEventKind.PUSH && !ev.outcome) pushes++;
        else if (kind === ChronicleEventKind.MENDED) mends++;
        else if (kind === CHRONICLE_RELEASE_KIND) releases++;
        const ts = Number(ev.ts);
        if (Number.isFinite(ts)) {
            const hour = new Date(ts).getHours();
            activeHours.add(hour);
            if (hour >= 22 || hour < 5) hasNightWatch = true;
        }
    }

    const earned = new Set();
    if (commits > 0) earned.add('keel-laid');
    if (pushes > 0) earned.add('maiden-voyage');
    if (releases > 0) earned.add('release-crown');
    if (mends > 0) earned.add('mended');
    if (hasNightWatch || activeHours.size >= 8) earned.add('long-night');

    return DAY_MILESTONE_DEFS
        .filter(def => earned.has(def.key))
        .map(def => ({ ...def, src: milestoneSealPath(def.key) }));
}

// The day's recap, told the way the village would tell it. Reads the
// ChronicleLog day book and renders a 24h Sun-Arc ribbon, a short ledger,
// and a diurnal-chaptered timeline, so looking away for an hour no longer
// costs you the whole hour.

export const CHRONICLE_COMPACTED_KIND = ChronicleEventKind.COMPACTED ?? 'compacted';
export const CHRONICLE_RELEASE_KIND = ChronicleEventKind.RELEASE ?? 'release';
export const SUN_ARC_HEIGHT = 36;
export const SUN_ARC_DEFAULT_WIDTH = 648;
export const LOOM_STRIP_WIDTH = LOOM_HOURS_PER_DAY * LOOM_PANEL_WIDTH; // 2304 px (24 x 96)
export const LOOM_STRIP_HEIGHT = LOOM_PANEL_HEIGHT;                    // 72 px
const COVERAGE_QUARTERS = 96;

const KIND_GLYPH = {
    [ChronicleEventKind.ARRIVED]: '→',
    [ChronicleEventKind.DEPARTED]: '←',
    [ChronicleEventKind.COMPLETED]: '✦',
    [ChronicleEventKind.WAITING]: '?',
    [ChronicleEventKind.RESOLVED]: '✓',
    [ChronicleEventKind.ERRORED]: '!',
    [ChronicleEventKind.RATE_LIMITED]: '~',
    [ChronicleEventKind.COMMIT]: '◆',
    [ChronicleEventKind.PUSH]: '▲',
    [ChronicleEventKind.MENDED]: '◇',
    [CHRONICLE_COMPACTED_KIND]: '≡',
    [CHRONICLE_RELEASE_KIND]: '★',
};

const REASON_TEXT = {
    question: 'asked a question',
    approval: 'awaited approval',
    plan_review: 'awaited plan review',
};

const TIMELINE_LABELS = Object.freeze({
    arrived: 'arrival',
    departed: 'departure',
    completed: 'completed turn',
    waiting: 'wait',
    resolved: 'resolution',
    errored: 'error',
    'rate limited': 'rate limit',
    commit: 'commit',
    push: 'push',
    mended: 'mend',
    compacted: 'compaction',
    release: 'release',
});

// Stepped Keep-at-Night palette for the 36 px Sun-Arc canvas (no gradients).
const SUN_ARC_SKY = Object.freeze({
    night: Object.freeze({ top: '#131724', bottom: '#1b2234' }),
    dawn: Object.freeze({ top: '#423d59', bottom: '#9b6d6c' }),
    day: Object.freeze({ top: '#3b5d78', bottom: '#5f849c' }),
    dusk: Object.freeze({ top: '#3b3754', bottom: '#8f5f55' }),
});
const SUN_ARC_INK = Object.freeze({
    linen: '#2c241c',
    linenWarp: '#3c3126',
    seam: '#0b0908',
    grid: '#3a2c20',
    horizon: '#5a4330',
    arcNight: '#a8987e',
    arcDay: '#f2c75c',
    brass: '#b8893f',
    gold: '#f2c75c',
    goldHi: '#ffe08a',
});

function humanizeTimelineKind(kind) {
    const normalized = String(kind ?? 'event')
        .trim()
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ');
    if (/^[a-z]{2}$/i.test(normalized)) return normalized.toUpperCase();
    return normalized || 'event';
}

function pluralizeTimelineLabel(value) {
    const words = value.split(' ');
    const last = words.pop() || 'event';
    let plural = last;
    if (/(s|x|z|ch|sh)$/i.test(last)) {
        plural = `${last}es`;
    } else if (/[^aeiou]y$/i.test(last)) {
        plural = `${last.slice(0, -1)}ies`;
    } else {
        plural = `${last}s`;
    }
    return [...words, plural].join(' ');
}

const CHRONICLE_TIMELINE_PAGE_SIZE = 100;
export const HALL_OF_LIVES_CHAPTER_LIMIT = 3;
export const HALL_OF_LIVES_PAGE_SIZE = 40;
export const HALL_OF_LIVES_MAX_AVATAR_CANVASES = 120;

/** XP-2 — the separate window that replays one recorded day. */
export function retoldVillageHref(pathname, dateKey) {
    return `${pathname || '/'}?retold=${encodeURIComponent(dateKey)}`;
}

// A lineage is a durable identity: a named villager or a project lead
// (provider x repo). Session-scoped rows are not lineages.
function hallLineage(identityKey) {
    const match = /^(named|project):([a-z0-9-]+):(.+)$/.exec(identityKey);
    if (!match) return null;
    const [, scope, provider, slugName] = match;
    return { scope, provider, slugName };
}

/**
 * XP-8 — the Hall of Lives: every remembered lineage, most recently seen
 * first. A memory, not a leaderboard: rows carry no stats, totals or ranks,
 * and the order is last seen only.
 */
export function buildHallOfLives(records = [], { now = Date.now() } = {}) {
    if (!Array.isArray(records)) return [];
    const lives = [];
    for (const record of records) {
        if (!record || typeof record !== 'object') continue;
        try {
            const identityKey = String(record.identityKey || '');
            const lineage = hallLineage(identityKey);
            if (!lineage) continue;
            const displayName = String(record.displayName || '').trim().slice(0, 80);
            const nickname = AgentBiography.latestNickname(record.milestones) || '';
            const book = buildBookOfLivesViewModel(record, { now, chapterLimit: HALL_OF_LIVES_CHAPTER_LIMIT });
            const providerLabel = providerPresentation(lineage.provider).badge.label;
            lives.push({
                identityKey,
                scope: lineage.scope,
                provider: lineage.provider,
                model: String(record.model || '').slice(0, 120) || null,
                effort: String(record.effort || '').slice(0, 32) || null,
                // The name the lineage last wore; a legacy row keeps its slug.
                name: displayName || lineage.slugName,
                role: lineage.scope === 'named' ? `${providerLabel} villager` : `${providerLabel} project lead`,
                nickname,
                lastSeenAt: book.lastSeenAt,
                firstSeenLabel: book.firstSeenLabel,
                lastSeenLabel: book.lastReturnedLabel,
                chapters: book.visibleChapters.slice(-HALL_OF_LIVES_CHAPTER_LIMIT).reverse(),
            });
        } catch {
            // One corrupt record must never break the Hall of Lives.
        }
    }
    return lives.sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.identityKey.localeCompare(b.identityKey));
}

const CHRONICLE_EXPORT_MIME = {
    markdown: 'text/markdown;charset=utf-8',
    csv: 'text/csv;charset=utf-8',
};

function clockTime(ts) {
    const date = new Date(ts);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function duration(ms) {
    const minutes = Math.round(ms / 60000);
    if (minutes < 1) return 'under a minute';
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${minutes % 60}m`;
}

function eventText(event) {
    const who = event.agentName || 'someone';
    const where = event.project ? ` · ${event.project}` : '';
    const detailLabel = event.count !== undefined ? event.eventLabel : event.label;
    switch (event.kind) {
        case ChronicleEventKind.ARRIVED: return `${who} arrived${where}`;
        case ChronicleEventKind.DEPARTED: return `${who} left${where}`;
        case ChronicleEventKind.COMPLETED: return `${who} finished a turn${where}`;
        case ChronicleEventKind.WAITING: {
            const reason = REASON_TEXT[event.reason];
            const tool = event.tool ? ` (${event.tool})` : '';
            return `${who} ${reason || 'waited for you'}${tool}${where}`;
        }
        case ChronicleEventKind.RESOLVED:
            if (event.resolvedFrom === ChronicleEventKind.ERRORED) return `${who} recovered from an error${where}`;
            if (event.resolvedFrom === ChronicleEventKind.RATE_LIMITED) return `${who} resumed after a rate limit${where}`;
            if (!event.resolvedFrom && !event.waitedMs) return `${who} resumed${where}`;
            return `${who} was answered after ${duration(event.waitedMs || 0)}${where}`;
        case ChronicleEventKind.ERRORED: return `${who} hit an error${where}`;
        case ChronicleEventKind.RATE_LIMITED: return `${who} hit the rate limit${where}`;
        case ChronicleEventKind.COMMIT: return `${who} committed ${detailLabel || 'a change'}${where}`;
        case ChronicleEventKind.PUSH: {
            if (!event.outcome) return `${who} pushed ${detailLabel || ''}${where}`.trim();
            const what = event.outcome === 'rejected' ? 'was rejected' : event.outcome === 'cancelled' ? 'was cancelled' : 'failed';
            return `${who}'s push ${what}${detailLabel ? ` (${detailLabel})` : ''}${where}`;
        }
        case ChronicleEventKind.MENDED: {
            const was = Number.isFinite(Number(event.failedExit)) && event.failedExit !== null ? ` (was exit ${event.failedExit})` : '';
            return `${who} mended ${detailLabel || 'a failing command'}${was}${where}`;
        }
        case CHRONICLE_COMPACTED_KIND: {
            const detail = detailLabel ? ` (${detailLabel})` : '';
            return `${who} compacted context${detail}${where}`;
        }
        case CHRONICLE_RELEASE_KIND:
            return `${who} released ${detailLabel || 'a version'}${where}`;
        default: return `${who} ${event.kind}${where}`;
    }
}

/**
 * Decode an optional 96-bit quarter-hour coverage mask into a 96-byte array
 * of 0/1 flags via `ChronicleLoom.decodeCoverageBits`. Returns null when
 * coverage is unknown/missing so callers can render missing hours honestly.
 */
export function decodeCoverageMask(coverage) {
    return decodeCoverageBits(coverage);
}

/** Encode a 96-quarter truthy array or BigInt into a 12-byte coverage mask. */
export function encodeCoverageMask(input) {
    const bytes = new Uint8Array(12);
    if (typeof input === 'bigint') {
        for (let q = 0; q < COVERAGE_QUARTERS; q++) {
            if ((input >> BigInt(q)) & 1n) bytes[q >> 3] |= 1 << (q & 7);
        }
        return bytes;
    }
    if (Array.isArray(input) || ArrayBuffer.isView(input)) {
        const limit = Math.min(COVERAGE_QUARTERS, input.length);
        for (let q = 0; q < limit; q++) {
            if (input[q]) bytes[q >> 3] |= 1 << (q & 7);
        }
    }
    return bytes;
}

/** Resolve diurnal band boundaries for a Chronicle day (supplied solar times or date's real sun). */
function resolveChronicleSolar({ dateKey = null, solar } = {}) {
    if (solar !== undefined) return resolveDiurnalBands({ solar });
    if (typeof dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
        try {
            const day = solarDayFor(chronicleDateFromKey(dateKey));
            return resolveDiurnalBands({ solar: day });
        } catch {
            return resolveDiurnalBands();
        }
    }
    return resolveDiurnalBands();
}

function sunAltitudeAtMinute(minuteOfDay, bands) {
    const sunrise = bands.sunriseMinute;
    const sunset = bands.sunsetMinute;
    const daySpan = Math.max(60, sunset - sunrise);
    if (minuteOfDay >= sunrise && minuteOfDay <= sunset) {
        return Math.sin(((minuteOfDay - sunrise) / daySpan) * Math.PI);
    }
    const nightSpan = Math.max(60, 1440 - daySpan);
    const sinceSunset = minuteOfDay > sunset
        ? minuteOfDay - sunset
        : (1440 - sunset) + minuteOfDay;
    return -Math.sin((sinceSunset / nightSpan) * Math.PI);
}

/**
 * Pure 24-hour Sun-Arc Ribbon data model for ChroniclePanel and tests.
 * Unknown/missing coverage is represented honestly as uncovered (`covered: false`).
 */
export function buildSunArcModel({
    dateKey = chronicleDateKey(),
    events = [],
    coverage = null,
    sky = null,
    solar,
} = {}) {
    const bands = resolveChronicleSolar({ dateKey, solar });
    const coverageBits = decodeCoverageMask(coverage);
    const hours = Array.from({ length: 24 }, (_, hour) => {
        const midpoint = hour * 60 + 30;
        const quarters = coverageBits
            ? [
                coverageBits[hour * 4],
                coverageBits[hour * 4 + 1],
                coverageBits[hour * 4 + 2],
                coverageBits[hour * 4 + 3],
            ]
            : [0, 0, 0, 0];
        const coveredQuarters = quarters[0] + quarters[1] + quarters[2] + quarters[3];
        const skyCode = Array.isArray(sky)
            ? (sky[hour] ?? null)
            : (sky && typeof sky === 'object' ? (sky[hour] ?? null) : null);
        return {
            hour,
            band: diurnalBandForMinute(midpoint, bands),
            covered: coveredQuarters > 0,
            coveredQuarters,
            quarters,
            sunAltitude: sunAltitudeAtMinute(midpoint, bands),
            commits: 0,
            pushes: 0,
            releases: 0,
            brassTicks: 0,
            waits: 0,
            errors: 0,
            rateLimits: 0,
            compactions: 0,
            totalEvents: 0,
            hasWait: false,
            hasError: false,
            hasRateLimit: false,
            statusPip: null,
            skyCode,
            firstTs: null,
        };
    });

    for (const event of orderedEvents(events)) {
        if (!event || typeof event !== 'object') continue;
        const ts = Number(event.ts);
        if (!Number.isFinite(ts)) continue;
        const hour = new Date(ts).getHours();
        const slot = hours[hour];
        if (!slot) continue;
        slot.totalEvents += 1;
        if (slot.firstTs === null || ts < slot.firstTs) slot.firstTs = ts;
        const kind = timelineKind(event);
        if (kind === ChronicleEventKind.COMMIT) {
            slot.commits += 1;
            slot.brassTicks += 1;
        } else if (kind === ChronicleEventKind.PUSH) {
            slot.pushes += 1;
            slot.brassTicks += 1;
        } else if (kind === CHRONICLE_RELEASE_KIND) {
            slot.releases += 1;
            slot.brassTicks += 1;
        } else if (kind === ChronicleEventKind.WAITING) {
            slot.waits += 1;
            slot.hasWait = true;
        } else if (kind === ChronicleEventKind.ERRORED) {
            slot.errors += 1;
            slot.hasError = true;
        } else if (kind === ChronicleEventKind.RATE_LIMITED) {
            slot.rateLimits += 1;
            slot.hasRateLimit = true;
        } else if (kind === CHRONICLE_COMPACTED_KIND) {
            slot.compactions += 1;
        }
    }

    for (const slot of hours) {
        if (slot.hasError) slot.statusPip = 'errored';
        else if (slot.hasRateLimit) slot.statusPip = 'rate_limited';
        else if (slot.hasWait) slot.statusPip = 'waiting';
    }

    return {
        dateKey,
        bands,
        hasCoverage: Boolean(coverageBits),
        hours,
    };
}

/**
 * Group Day Book entries into contiguous diurnal chapters (`Night`, `Dawn`,
 * `Day`, `Dusk`) while preserving chronological (or newest-first) order.
 */
export function groupEventsIntoDiurnalChapters(events = [], {
    dateKey = chronicleDateKey(),
    solar,
    newestFirst = false,
    fold = true,
} = {}) {
    const bands = resolveChronicleSolar({ dateKey, solar });
    const base = fold ? foldTimeline(events) : orderedEvents(events);
    const rows = newestFirst ? [...base].reverse() : base;
    const chapters = [];
    let current = null;

    for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const ts = Number(row.ts);
        const hour = Number.isFinite(ts) ? new Date(ts).getHours() : 0;
        const band = Number.isFinite(ts) ? diurnalBandForTimestamp(ts, bands) : 'night';
        const kind = timelineKind(row);
        const entry = {
            ...row,
            kind,
            band,
            hour,
            glyph: KIND_GLYPH[kind] || '·',
        };
        if (!current || current.band !== band) {
            current = {
                id: `${band}-${chapters.length}`,
                band,
                label: DIURNAL_BAND_LABELS[band] || band,
                hours: [],
                firstTs: Number.isFinite(ts) ? ts : null,
                lastTs: Number.isFinite(ts) ? ts : null,
                count: 0,
                entries: [],
            };
            chapters.push(current);
        }
        current.entries.push(entry);
        current.count += 1;
        if (!current.hours.includes(hour)) current.hours.push(hour);
        if (Number.isFinite(ts)) {
            if (current.firstTs === null || ts < current.firstTs) current.firstTs = ts;
            if (current.lastTs === null || ts > current.lastTs) current.lastTs = ts;
        }
    }

    return { dateKey, bands, chapters };
}

/** Snap a Sun-Arc ribbon width to a whole multiple of 24 px so 1:1 pixels never stretch. */
export function sunArcBackingWidth(availableWidth, fallback = SUN_ARC_DEFAULT_WIDTH) {
    const raw = Number(availableWidth);
    if (!Number.isFinite(raw) || raw < 24) return fallback;
    const clamped = Math.min(SUN_ARC_DEFAULT_WIDTH, Math.floor(raw));
    return Math.max(24, Math.floor(clamped / 24) * 24);
}

/** Map a click/pointer x offset across the Sun-Arc width into an integer hour 0..23. */
export function sunArcHourFromOffset(offsetX, width) {
    const safeWidth = Math.max(1, Number(width) || 1);
    const clamped = Math.max(0, Math.min(safeWidth - 1e-6, Number(offsetX) || 0));
    return Math.max(0, Math.min(23, Math.floor((clamped / safeWidth) * 24)));
}

/** Paint the 36 px Sun-Arc Ribbon onto a 2D canvas or rendering context (pixel-exact). */
export function drawSunArcRibbon(canvasOrCtx, model, {
    width = null,
    height = SUN_ARC_HEIGHT,
    selectedHour = null,
    hoverHour = null,
} = {}) {
    const isCanvas = typeof canvasOrCtx?.getContext === 'function';
    const ctx = isCanvas ? canvasOrCtx.getContext('2d') : canvasOrCtx;
    if (!ctx || typeof ctx.fillRect !== 'function' || !model?.hours?.length) return false;

    const w = Math.max(24, Math.floor(Number(width ?? canvasOrCtx?.width) || 648));
    const h = Math.max(24, Math.floor(Number(height ?? canvasOrCtx?.height) || SUN_ARC_HEIGHT));
    if (isCanvas) {
        if (canvasOrCtx.width !== w) canvasOrCtx.width = w;
        if (canvasOrCtx.height !== h) canvasOrCtx.height = h;
    }
    ctx.imageSmoothingEnabled = false;

    const horizonY = Math.floor(h * 0.56);
    const colStart = hour => Math.floor((hour * w) / 24);

    // 1. Hour columns: covered quarters paint diurnal sky; uncovered stay bare linen.
    for (let hour = 0; hour < 24; hour++) {
        const slot = model.hours[hour];
        const x0 = colStart(hour);
        const x1 = colStart(hour + 1);
        const colW = Math.max(1, x1 - x0);
        const sky = SUN_ARC_SKY[slot.band] || SUN_ARC_SKY.night;

        for (let q = 0; q < 4; q++) {
            const qx0 = x0 + Math.floor((q * colW) / 4);
            const qx1 = x0 + Math.floor(((q + 1) * colW) / 4);
            const qw = Math.max(1, qx1 - qx0);
            if (slot.quarters[q]) {
                ctx.fillStyle = sky.top;
                ctx.fillRect(qx0, 0, qw, horizonY);
                ctx.fillStyle = sky.bottom;
                ctx.fillRect(qx0, horizonY, qw, h - horizonY);
            } else {
                ctx.fillStyle = SUN_ARC_INK.linen;
                ctx.fillRect(qx0, 0, qw, h);
                ctx.fillStyle = SUN_ARC_INK.linenWarp;
                for (let wx = qx0 + ((4 - (qx0 % 4)) % 4); wx < qx1; wx += 4) {
                    ctx.fillRect(wx, 0, 1, h);
                }
            }
        }
    }

    // 2. Subtle horizon rule and 6-hour column dividers.
    ctx.fillStyle = SUN_ARC_INK.horizon;
    ctx.fillRect(0, horizonY, w, 1);
    ctx.fillStyle = SUN_ARC_INK.grid;
    for (let hour = 1; hour < 24; hour++) {
        const x = colStart(hour);
        const major = hour % 6 === 0;
        ctx.fillRect(x, major ? 0 : h - 4, 1, major ? h : 4);
    }

    // 3. Pixel-stepped sun-arc curve across the 24 hours.
    const amp = Math.max(4, Math.floor(h * 0.34));
    for (let hour = 0; hour < 24; hour++) {
        const slot = model.hours[hour];
        const x0 = colStart(hour);
        const x1 = colStart(hour + 1);
        const y = Math.max(2, Math.min(h - 3, Math.round(horizonY - slot.sunAltitude * amp)));
        ctx.fillStyle = slot.sunAltitude >= 0 ? SUN_ARC_INK.arcDay : SUN_ARC_INK.arcNight;
        ctx.fillRect(x0 + 1, y, Math.max(1, x1 - x0 - 2), 1);
    }

    // 4. Brass ticks for commits/pushes/releases and status pips for waits/errors.
    for (let hour = 0; hour < 24; hour++) {
        const slot = model.hours[hour];
        const x0 = colStart(hour);
        const x1 = colStart(hour + 1);
        const colW = Math.max(1, x1 - x0);

        if (slot.brassTicks > 0) {
            const ticks = [];
            for (let i = 0; i < Math.min(2, slot.releases); i++) ticks.push({ height: 11, color: SUN_ARC_INK.goldHi, crown: true });
            for (let i = 0; i < Math.min(3, slot.pushes); i++) ticks.push({ height: 9, color: SUN_ARC_INK.gold, crown: false });
            for (let i = 0; i < Math.min(4, slot.commits); i++) ticks.push({ height: 6, color: SUN_ARC_INK.brass, crown: false });
            const visible = ticks.slice(0, Math.max(1, Math.min(4, Math.floor((colW - 2) / 3))));
            const span = visible.length * 3 - 1;
            const startX = x0 + Math.max(1, Math.floor((colW - span) / 2));
            for (let i = 0; i < visible.length; i++) {
                const tick = visible[i];
                const tx = startX + i * 3;
                const ty = Math.max(1, h - 1 - tick.height);
                ctx.fillStyle = tick.color;
                ctx.fillRect(tx, ty, 2, tick.height);
                if (tick.crown && tx > x0 && tx + 2 < x1) {
                    ctx.fillRect(tx - 1, ty, 4, 1);
                }
            }
        }

        const pips = [];
        if (slot.hasError) pips.push(THEME.error);
        if (slot.hasRateLimit) pips.push(THEME.rateLimited);
        if (slot.hasWait) pips.push(THEME.waitingOnUser);
        if (pips.length) {
            const pipSize = 3;
            const span = pips.length * (pipSize + 1) - 1;
            const px = x0 + Math.max(1, Math.floor((colW - span) / 2));
            for (let i = 0; i < pips.length; i++) {
                const x = px + i * (pipSize + 1);
                ctx.fillStyle = SUN_ARC_INK.seam;
                ctx.fillRect(x - 1, 2, pipSize + 2, pipSize + 2);
                ctx.fillStyle = pips[i];
                ctx.fillRect(x, 3, pipSize, pipSize);
            }
        }
    }

    // 5. Active/hover column highlight.
    for (const [targetHour, color] of [[hoverHour, SUN_ARC_INK.brass], [selectedHour, SUN_ARC_INK.goldHi]]) {
        if (!Number.isInteger(targetHour) || targetHour < 0 || targetHour > 23) continue;
        const x0 = colStart(targetHour);
        const colW = Math.max(1, colStart(targetHour + 1) - x0);
        ctx.fillStyle = color;
        ctx.fillRect(x0, 0, colW, 1);
        ctx.fillRect(x0, h - 1, colW, 1);
        ctx.fillRect(x0, 0, 1, h);
        ctx.fillRect(x0 + colW - 1, 0, 1, h);
    }

    return true;
}

function timelineKind(event) {
    const value = event?.kind ?? event?.type;
    return String(value ?? 'event').trim() || 'event';
}

function timelineKindLabel(kind, count = 1) {
    const normalized = humanizeTimelineKind(kind);
    const singular = TIMELINE_LABELS[normalized.toLowerCase()] || normalized;
    return Number(count) > 1 ? pluralizeTimelineLabel(singular) : singular;
}

function timelineMinute(ts) {
    const value = Number(ts);
    return Number.isFinite(value) ? Math.floor(value / 60_000) : null;
}

/** Fold same-kind events within each minute into deterministic chronological rows. */
export function foldTimeline(events = []) {
    const rows = [];
    // Folding is per minute and kind across the whole minute, not just over
    // adjacent rows: a burst stays one row per kind even when another kind is
    // interleaved. Each folded row keeps the position of its first member, so
    // the timeline order stays chronological and deterministic.
    const folded = new Map();
    for (const event of orderedEvents(events)) {
        if (!event || typeof event !== 'object') continue;
        const kind = timelineKind(event);
        const minute = timelineMinute(event.ts);
        const resolution = kind === ChronicleEventKind.RESOLVED ? event.resolvedFrom || '' : '';
        const foldKey = minute === null ? null : `${minute}\u0000${kind}\u0000${resolution}`;
        const previous = foldKey === null ? undefined : folded.get(foldKey);
        if (previous) {
            previous.count++;
            previous.label = timelineKindLabel(kind, previous.count);
            if (previous.project !== event.project) previous.project = null;
            continue;
        }
        const row = {
            ...event,
            kind,
            count: 1,
            label: timelineKindLabel(kind),
        };
        if (event.label !== undefined) row.eventLabel = event.label;
        rows.push(row);
        if (foldKey !== null) folded.set(foldKey, row);
    }
    return rows;
}

// `raw` is the number behind a formatted value; zeros recede to --ink-4.
function ledgerRow(label, value, raw = value) {
    const zero = Number(raw) === 0;
    return el('div', { className: zero ? ['chronicle__stat', 'chronicle__stat--zero'] : 'chronicle__stat' }, [
        el('span', { className: 'chronicle__stat-label' }, label),
        el('span', { className: 'chronicle__stat-value' }, String(value)),
    ]);
}

// One line, fixed shape: `Fri 25 Sep 2026`.
function chronicleDayHeading(date) {
    const part = options => date.toLocaleDateString('en-US', options);
    return `${part({ weekday: 'short' })} ${date.getDate()} ${part({ month: 'short' })} ${date.getFullYear()}`;
}

function openingLine(summary, isToday = true) {
    if (!summary.agents.length) {
        return isToday
            ? 'A quiet day. Nothing has passed through the village yet.'
            : 'No Chronicle entries were recorded on this day.';
    }
    const since = summary.firstTs ? `From ${clockTime(summary.firstTs)}` : (isToday ? 'Today' : 'That day');
    const agents = `${summary.agents.length} ${summary.agents.length === 1 ? 'agent' : 'agents'}`;
    const projects = summary.projects.length
        ? ` across ${summary.projects.length} ${summary.projects.length === 1 ? 'project' : 'projects'}`
        : '';
    return `${since}: ${agents}${projects}.`;
}

function orderedEvents(events) {
    return (Array.isArray(events) ? events : [])
        .map((event, index) => ({ event, index }))
        .sort((a, b) => (Number(a.event?.ts) || 0) - (Number(b.event?.ts) || 0) || a.index - b.index)
        .map(({ event }) => event);
}

function markdownCell(value) {
    return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/[\r\n]+/g, ' ')
        .replace(/\t/g, ' ')
        // Encode HTML before escaping Markdown punctuation. Entities render as
        // readable prose but cannot become tags in a permissive previewer.
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\|/g, '\\|')
        // Escaping the whole link/image delimiter prevents both inline and
        // reference-style Markdown destinations from becoming active.
        .replace(/!/g, '\\!')
        .replace(/\[/g, '\\[')
        .replace(/\]/g, '\\]')
        .replace(/\(/g, '\\(')
        .replace(/\)/g, '\\)');
}

function durationOrZero(ms) {
    return Number(ms) > 0 ? duration(ms) : '0m';
}

function summaryRows(summary) {
    return [
        ['Events', summary.totalEvents],
        ['Agents', summary.agents.length],
        ['Projects', summary.projects.length],
        ['Commits', summary.commits],
        ['Pushes', summary.pushes],
        ['Mended', summary.mends || 0],
        ['Turns done', summary.completed],
        ['Waited on you', summary.waits],
        ['Errors', summary.errors],
        ['Rate limits', summary.rateLimits],
        ['Total wait', durationOrZero(summary.totalWaitMs)],
        ['Longest wait', durationOrZero(summary.longestWaitMs)],
    ];
}

function projectKey(value) {
    if (typeof value === 'string') return value.trim();
    if (!value || typeof value !== 'object') return '';
    return String(value.name ?? value.key ?? value.project ?? '').trim();
}

function projectSubtotals(summary, events) {
    const projects = Array.isArray(summary?.projects) ? summary.projects : [];
    const names = [];
    const counts = new Map();
    for (const project of projects) {
        const name = projectKey(project);
        if (!name || counts.has(name)) continue;
        names.push(name);
        counts.set(name, 0);
    }
    for (const event of Array.isArray(events) ? events : []) {
        const name = projectKey(event?.project);
        if (name && counts.has(name)) counts.set(name, counts.get(name) + 1);
    }
    return names.map(name => ({ name, count: counts.get(name) || 0 }));
}

function projectSubtotalNodes(summary, events) {
    const rows = projectSubtotals(summary, events);
    if (!rows.length) return [];
    return [
        el('div', { className: 'chronicle__project-subtotals' }, [
            el('div', { className: 'chronicle__project-heading' }, 'PROJECT SUBTOTALS'),
            ...rows.map(({ name, count }) => el('div', { className: 'chronicle__project-row' }, [
                el('span', { className: 'chronicle__project-name' }, name),
                el('span', { className: 'chronicle__project-count' }, `${formatNumber(count)} ${count === 1 ? 'event' : 'events'}`),
            ])),
        ]),
    ];
}

function spendRows(spend, dateKey) {
    if (spend?.readFailed) return [['Spend ledger', 'Could not read the spend ledger for this day.']];
    if (!spend) return dateKey === chronicleDateKey() ? [] : [
        ['Spend ledger', 'No spend record was saved for this day.'],
    ];
    const costState = spend.costState ?? spendCostState(spend);
    const cost = costState === 'unavailable' || !Number.isFinite(spend.cost) ? null : spend.cost;
    const costText = cost === null ? '—' : `${formatCost(cost)}${costState === 'partial' ? '+' : ''}`;
    const rows = [
        ['New tokens', spend.tokens, formatNumber(spend.tokens)],
        ['Cache reads', spend.cacheRead, formatNumber(spend.cacheRead)],
        [spend.costLabel || 'Est. cost', cost, costText],
    ];
    if (spend.largest) rows.push([`Largest ${spend.largest.kind} by new tokens`, spend.largest.key]);
    if (spend.coverageSince) rows.push(['Coverage began', spend.coverageSince, clockTime(spend.coverageSince)]);
    rows.push(['Coverage', spend.fromServer
        ? 'Counted by the ClaudeVille server, whether or not a page was open.'
        : 'Activity ClaudeVille observed while open in this browser.']);
    if (spend.historical) {
        rows.push(['Cost basis', 'Recorded cost can include provider-reported costs and API estimates.']);
        rows.push(['Model detail', 'Per-model totals are unavailable for past days.']);
    } else if (spend.subscription) {
        rows.push(['Cost basis', `Your ${spend.subscription} plan bills on quota. API equivalent shows what the observed tokens would cost at API rates.`]);
    }
    return rows;
}

// The day's jobs, a lead with its whole crew, costliest first (SpendLedger.readDay).
function jobRows(spend) {
    return (spend?.jobs || []).map(job => ({
        key: job.key,
        name: job.fullName || job.name || 'Unnamed session',
        path: job.project,
        project: job.project === 'unattributed' ? 'Unattributed' : shortProjectName(job.project, 'Unattributed'),
        provider: job.provider,
        helpers: job.crew,
        cost: job.costState === 'unavailable' ? null : job.cost,
        costText: job.costState === 'unavailable' ? 'cost unavailable' : `${formatCost(job.cost)}${job.costState === 'partial' ? '+' : ''}`,
    }));
}

/** Build paste-ready prose and tables for one retained Chronicle day. */
export function buildChronicleMarkdown({
    dateKey = chronicleDateKey(),
    events = [],
    summary = summarizeDay(events),
    spend = null,
} = {}) {
    const daySummary = summary || summarizeDay(events);
    const dayEvents = orderedEvents(events);
    const isToday = dateKey === chronicleDateKey();
    const lines = [
        `# Chronicle — ${markdownCell(dateKey)}`,
        '',
        markdownCell(openingLine(daySummary, isToday)),
        '',
        '## Summary',
        '',
        '| Metric | Value |',
        '| --- | ---: |',
        ...summaryRows(daySummary).map(([label, value]) => `| ${markdownCell(label)} | ${markdownCell(value)} |`),
    ];

    const spending = spendRows(spend, dateKey);
    if (spending.length) {
        lines.push(
            '',
            '## Spend summary',
            '',
            '| Metric | Value |',
            '| --- | ---: |',
            ...spending.map(([label, value, display = value]) => `| ${markdownCell(label)} | ${markdownCell(display)} |`),
        );
    }

    const jobs = jobRows(spend);
    if (jobs.length) {
        lines.push(
            '',
            '## Jobs',
            '',
            '| Job | Project | Helpers | Cost |',
            '| --- | --- | ---: | ---: |',
            ...jobs.map(job => `| ${[job.name, job.project, job.helpers, job.costText].map(markdownCell).join(' | ')} |`),
        );
    }

    lines.push('', '## Timeline', '', '| Time | Glyph | Event |', '| --- | :---: | --- |');
    if (dayEvents.length) {
        lines.push(...dayEvents.map(event => (
            `| ${markdownCell(clockTime(event.ts))} | ${markdownCell(KIND_GLYPH[event.kind] || '·')} | ${markdownCell(eventText(event))} |`
        )));
    } else {
        lines.push('| — | — | No Chronicle entries were recorded on this day. |');
    }

    return `${lines.join('\n')}\n`;
}

/** Escape one CSV cell, including Excel formula-injection protection. */
export function csvEscapeCell(value) {
    const text = value == null ? '' : String(value);
    // Spreadsheet applications may trim tabs, newlines, and other leading
    // controls before deciding whether a cell is a formula. Detect the first
    // visible character after that prefix, while preserving the original text
    // inside the CSV cell.
    const normalized = text.replace(/^[\s\p{C}]*/u, '');
    // A leading apostrophe makes Excel treat formula-like text as a literal.
    const safe = /^[=+\-@]/.test(normalized) ? `'${text}` : text;
    return /[",\r\n\t]/.test(safe)
        ? `"${safe.replace(/"/g, '""')}"`
        : safe;
}

/** Build a spreadsheet-friendly CSV with summary and event rows. */
export function buildChronicleCsv({
    dateKey = chronicleDateKey(),
    events = [],
    summary = summarizeDay(events),
    spend = null,
} = {}) {
    const daySummary = summary || summarizeDay(events);
    const dayEvents = orderedEvents(events);
    const rows = [[
        'row_type', 'date', 'time', 'glyph', 'event', 'kind', 'agent', 'provider',
        'project', 'reason', 'tool', 'waited_ms', 'metric', 'value',
    ]];

    for (const [metric, value] of summaryRows(daySummary)) {
        rows.push(['summary', dateKey, '', '', '', '', '', '', '', '', '', '', metric, value]);
    }
    for (const [metric, value] of spendRows(spend, dateKey)) {
        rows.push(['spend', dateKey, '', '', '', '', '', '', '', '', '', '', metric, value]);
    }
    for (const job of jobRows(spend)) {
        for (const [metric, value] of [['Helpers', job.helpers], ['Cost', job.cost]]) {
            rows.push(['job', dateKey, '', '', '', '', job.name, job.provider, job.project, '', '', '', metric, value]);
        }
    }
    for (const event of dayEvents) {
        rows.push([
            'event',
            dateKey,
            clockTime(event.ts),
            KIND_GLYPH[event.kind] || '·',
            eventText(event),
            event.kind,
            event.agentName,
            event.provider,
            event.project,
            event.reason,
            event.tool,
            event.waitedMs,
            '',
            '',
        ]);
    }

    return `${rows.map(row => row.map(csvEscapeCell).join(',')).join('\r\n')}\r\n`;
}

/** Map a click/pointer x offset across the 24-hour Loom frieze into an integer hour 0..23. */
export function loomHourFromOffset(offsetX, width = LOOM_STRIP_WIDTH) {
    const safeWidth = Math.max(1, Number(width) || LOOM_STRIP_WIDTH);
    const clamped = Math.max(0, Math.min(safeWidth - 1e-6, Number(offsetX) || 0));
    return Math.max(0, Math.min(LOOM_HOURS_PER_DAY - 1, Math.floor((clamped / safeWidth) * LOOM_HOURS_PER_DAY)));
}

/**
 * Compute horizontal scrollLeft that brings `focusHour` cleanly into view inside
 * the Loom tray once mounted, leaving up to one panel of trailing breathing room.
 */
export function loomInitialScrollLeft(focusHour, viewportWidth = SUN_ARC_DEFAULT_WIDTH, trackWidth = LOOM_STRIP_WIDTH) {
    if (!Number.isInteger(focusHour) || focusHour < 0 || focusHour >= LOOM_HOURS_PER_DAY) return 0;
    const viewW = Math.max(LOOM_PANEL_WIDTH, Number(viewportWidth) || SUN_ARC_DEFAULT_WIDTH);
    const totalW = Math.max(viewW, Number(trackWidth) || LOOM_STRIP_WIDTH);
    const maxScroll = Math.max(0, totalW - viewW);
    const trailingMargin = Math.min(LOOM_PANEL_WIDTH, Math.max(0, Math.floor((viewW - LOOM_PANEL_WIDTH) / 2)));
    const desired = (focusHour + 1) * LOOM_PANEL_WIDTH + trailingMargin - viewW;
    return Math.max(0, Math.min(maxScroll, Math.round(desired)));
}

/**
 * Format the Loom of Days header summary honestly, distinguishing work cells
 * woven into the field from total Chronicle events (arrivals/departures live on
 * the selvedge border, not as field cells).
 */
export function formatLoomReadout(stats) {
    const coveredHours = Math.max(0, Number(stats?.coveredHours) || 0);
    if (coveredHours === 0) return 'Bare warp marks unrecorded hours';
    const workCells = Math.max(0, Number(stats?.coalescedCells) || 0);
    const totalEvents = Math.max(0, Number(stats?.totalEvents) || 0);
    const parts = [
        `${coveredHours}h woven`,
        `${formatNumber(workCells)} ${workCells === 1 ? 'work cell' : 'work cells'}`,
    ];
    if (totalEvents > 0) {
        parts.push(`${formatNumber(totalEvents)} ${totalEvents === 1 ? 'event' : 'events'}`);
    }
    return parts.join(' · ');
}

/** Zero-PII download file name for a Loom of Days Scroll PNG: `claudeville-loom-YYYY-MM-DD.png`. */
export function loomScrollFileName(dateKey = chronicleDateKey()) {
    const raw = String(dateKey || '').trim();
    const valid = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : chronicleDateKey();
    return `claudeville-loom-${valid}.png`;
}

/**
 * Pure, deterministic zero-PII Loom of Days Scroll PNG builder.
 * Runs strictly inside `withPostcardFrame` (asserting 0 `fillText`/`strokeText`
 * calls) and encodes byte-identical lossless PNG bytes via `ChronicleLoom`.
 */
export function exportLoomScrollPng({
    dateKey = chronicleDateKey(),
    events = [],
    coverage = null,
    sky = null,
    layout = 'strip',
    resolveMiniature = null,
    weaveOptions = null,
} = {}) {
    const safeDateKey = String(dateKey || '').trim() || chronicleDateKey();
    const { result, textCalls, textSites } = withPostcardFrame(() => {
        const dayModel = weaveDay(Array.isArray(events) ? events : [], coverage ?? null, sky ?? null, {
            dateKey: safeDateKey,
            ...(weaveOptions || {}),
        });
        const rgba = renderLoomToRgba(dayModel, {
            layout,
            ...(typeof resolveMiniature === 'function' ? { resolveMiniature } : {}),
        });
        const pngBytes = encodeLoomPng(rgba);
        return { dayModel, rgba, pngBytes };
    }, { trace: true });

    if (textCalls !== 0) {
        throw new Error(`Chronicle Loom Scroll PNG violated zero-text guard (${textCalls} text call(s))`);
    }

    return {
        pngBytes: result.pngBytes,
        width: result.rgba.width,
        height: result.rgba.height,
        layout: result.rgba.layout,
        fileName: loomScrollFileName(safeDateKey),
        dayModel: result.dayModel,
        textCalls,
        textSites,
    };
}

function downloadBlob(blob, filename, documentRef = globalThis.document) {
    if (!blob || !documentRef?.createElement) return false;
    const url = URL.createObjectURL(blob);
    let link = null;
    try {
        link = documentRef.createElement('a');
        link.href = url;
        link.download = filename;
        if (link.style) link.style.display = 'none';
        documentRef.body?.appendChild?.(link);
        link.click?.();
        return true;
    } finally {
        link?.remove?.();
        URL.revokeObjectURL(url);
    }
}

function downloadText(text, filename, mimeType) {
    return downloadBlob(new Blob([text], { type: mimeType }), filename);
}

export class ChroniclePanel {
    constructor({
        modal,
        chronicleLog,
        spendLedger = null,
        usageGetter = null,
        toast = null,
        liveHistory = true,
        onExportTapestry = null,
        onExportLoomScroll = null,
        onOpenSettings = null,
        loomMiniatureResolver = null,
        solarProvider = null,
        fetchImpl = (...args) => globalThis.fetch?.(...args),
    }) {
        this.modal = modal;
        // XP-2 — a retold window reads the live book, so only the live
        // Chronicle may offer a day to watch (simulator samples never do).
        this.liveHistory = liveHistory;
        this._viewSeq = 0;
        this.log = chronicleLog;
        this.spendLedger = spendLedger;
        this.usageGetter = usageGetter;
        this.toast = toast;
        this.onExportTapestry = typeof onExportTapestry === 'function' ? onExportTapestry : null;
        this.onExportLoomScroll = typeof onExportLoomScroll === 'function' ? onExportLoomScroll : null;
        this.onOpenSettings = typeof onOpenSettings === 'function' ? onOpenSettings : null;
        this.loomMiniatureResolver = typeof loomMiniatureResolver === 'function' ? loomMiniatureResolver : null;
        this.solarProvider = typeof solarProvider === 'function' ? solarProvider : null;
        this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : null;
        this._request = null;
        this._dateReadSeq = 0;
        this._selectedDateKey = null;
        this._selectedSpend = null;
        this._selectedPage = null;
        this._selectedHour = null;
        this._hourSyncListeners = [];
        this._pendingLoomScroll = null;
        this._loomScrollRaf = null;
        this._avatars = [];
        this._hallCursor = null;
        this._hallHasMore = false;
        this._hallLoadingMore = false;
        this._hallFallbackRows = null;
        this._hallRenderedKeys = null;
        this._illuminatorOpen = false;
        this._illuminatorStyle = 'storybook';
        this._illuminatorDetailMode = 'personalized';
        this._illuminatorDayNote = '';
        this._illuminatorStatus = null;
        this._illuminatorPlates = [];
        this._illuminatorPainting = false;
        this._illuminatorMessage = null;
        this._illuminatorTone = 'idle';
        this._illuminatorController = null;
        this._illuminatorDrawerEl = null;
        this._destroyed = false;
    }

    async open() {
        if (!this.modal || this._destroyed) return;
        const request = this.modal.beginRequest();
        if (request === null) return;
        this._request = request;
        const dateKey = chronicleDateKey();
        let page;
        try {
            page = await this._readPage(dateKey);
        } catch (error) {
            if (
                !this._destroyed
                && this._request === request
                && this.modal.isRequestCurrent(request)
            ) {
                this._reportFailure(
                    EVENTS.CHRONICLE_READ_FAILED,
                    'Could not load today\'s Chronicle.',
                    { dateKey, error },
                );
            }
            return;
        }
        if (
            this._destroyed
            || this._request !== request
            || !this.modal.isRequestCurrent(request)
        ) return;
        if (!this.modal.open('Village Chronicle', '', {
            wide: true,
            request,
            onClose: () => {
                this._cancelPendingLoomScroll();
                this._abortIlluminatorRequest();
                this._illuminatorOpen = false;
                this._illuminatorDrawerEl = null;
                this._releaseAvatars();
                this._resetHallState();
            },
        })) return;
        this._selectedDateKey = dateKey;
        this._selectedSpend = page.spend;
        this._renderPage(page, dateKey, request);
    }

    async _readDayMeta(dateKey) {
        const readCoverage = async () => {
            if (typeof this.log?.readDayCoverage === 'function') {
                const value = await this.log.readDayCoverage(dateKey);
                if (value != null) return value;
            }
            if (typeof this.log?.readMeta === 'function') return this.log.readMeta(`coverage:${dateKey}`);
            if (typeof this.log?.store?.getMeta === 'function') return this.log.store.getMeta(`coverage:${dateKey}`, null);
            return null;
        };
        const readSky = async () => {
            if (typeof this.log?.readDaySky === 'function') {
                const value = await this.log.readDaySky(dateKey);
                if (value != null) return value;
            }
            if (typeof this.log?.readMeta === 'function') return this.log.readMeta(`sky:${dateKey}`);
            if (typeof this.log?.store?.getMeta === 'function') return this.log.store.getMeta(`sky:${dateKey}`, null);
            return null;
        };
        const [coverage, sky] = await Promise.all([
            readCoverage().catch(() => null),
            readSky().catch(() => null),
        ]);
        return { coverage: coverage ?? null, sky: sky ?? null };
    }

    async _readPage(dateKey) {
        const [page, spend, replayable, meta] = await Promise.all([
            this._readTimelinePage(dateKey),
            this._readSpend(dateKey),
            // XP-2 — only a day with trail samples can be retold.
            this.liveHistory
                ? Promise.resolve(this.log.hasTrailSamples?.(dateKey)).then(Boolean, () => false)
                : false,
            this._readDayMeta(dateKey),
        ]);
        // Only fetch the full day when the bounded timeline page truncated earlier hours.
        let loomEvents = page.events;
        if (page.totalCount > page.events.length && typeof this.log?.readDay === 'function') {
            try {
                const allEvents = await this.log.readDay(dateKey);
                if (Array.isArray(allEvents) && allEvents.length >= page.events.length) loomEvents = allEvents;
            } catch { /* fall back to loaded timeline page events */ }
        }
        return { ...page, loomEvents, spend, replayable, coverage: meta.coverage, sky: meta.sky };
    }

    async _readTimelinePage(dateKey) {
        if (typeof this.log.readDayPage === 'function') {
            return this.log.readDayPage(dateKey, { limit: CHRONICLE_TIMELINE_PAGE_SIZE });
        }
        const all = await this.log.readDay(dateKey);
        return {
            events: all.slice(-CHRONICLE_TIMELINE_PAGE_SIZE).reverse(),
            summary: summarizeDay(all),
            totalCount: all.length,
        };
    }

    async _showDate(dateKey, request) {
        if (!dateKey || request !== this._request) return;
        const readSeq = ++this._dateReadSeq;
        const viewSeq = ++this._viewSeq;
        if (dateKey === this._selectedDateKey) return;
        let page;
        try {
            page = await this._readPage(dateKey);
        } catch (error) {
            if (
                !this._destroyed
                && this._request === request
                && readSeq === this._dateReadSeq
                && viewSeq === this._viewSeq
                && this.modal.isRequestCurrent(request)
            ) {
                this._reportFailure(
                    EVENTS.CHRONICLE_READ_FAILED,
                    'Could not load that Chronicle day.',
                    { dateKey, error },
                );
            }
            return;
        }
        if (
            this._destroyed
            || this._request !== request
            || readSeq !== this._dateReadSeq
            || viewSeq !== this._viewSeq
            || !this.modal.isRequestCurrent(request)
        ) return;
        // Commit only after the read has succeeded and is still the current
        // request. The rendered controls then receive the same committed key.
        this._selectedDateKey = dateKey;
        this._selectedSpend = page.spend;
        this._renderPage(page, dateKey, request);
    }

    _reportFailure(eventName, message, details = {}) {
        if (this.toast?.show) {
            this.toast.show(message, 'warning', { scope: 'modal' });
            return;
        }
        eventBus.emit(eventName, { message, ...details });
    }

    async _readSpend(dateKey) {
        const historical = dateKey !== chronicleDateKey();
        let record;
        try {
            record = await this.spendLedger?.readDay(dateKey);
        } catch {
            return { readFailed: true };
        }
        if (!record) return null;
        const subscription = historical ? null : this.usageGetter?.()?.account?.subscriptionType;
        const onPlan = typeof subscription === 'string'
            && ['max', 'pro', 'team', 'enterprise'].includes(subscription.toLowerCase());
        return {
            ...record,
            costState: record.costState ?? spendCostState(record),
            historical,
            subscription: onPlan ? subscription : null,
            costLabel: historical ? 'Recorded cost' : onPlan ? 'API equivalent' : 'Est. cost',
        };
    }

    async _readExportData(dateKey) {
        const selectedDateKey = dateKey || chronicleDateKey();
        const [events, spend, meta] = await Promise.all([
            typeof this.log.readDay === 'function' ? this.log.readDay(selectedDateKey)
                : this._readTimelinePage(selectedDateKey).then(page => page.events),
            selectedDateKey === this._selectedDateKey ? this._selectedSpend : this._readSpend(selectedDateKey),
            selectedDateKey === this._selectedDateKey && this._selectedPage
                ? { coverage: this._selectedPage.coverage ?? null, sky: this._selectedPage.sky ?? null }
                : this._readDayMeta(selectedDateKey),
        ]);
        const dayEvents = Array.isArray(events) ? events : [];
        return {
            dateKey: selectedDateKey,
            events: dayEvents,
            summary: summarizeDay(dayEvents),
            spend,
            coverage: meta.coverage ?? null,
            sky: meta.sky ?? null,
        };
    }

    async _exportTapestry(extraOptions = null) {
        if (this._destroyed || typeof this.onExportTapestry !== 'function') return null;
        const dateKey = this._selectedDateKey || chronicleDateKey();
        const request = this._request;
        const readSeq = this._dateReadSeq;
        try {
            const data = await this._readExportData(dateKey);
            if (this._destroyed || request !== this._request || readSeq !== this._dateReadSeq
                || (this._selectedDateKey && dateKey !== this._selectedDateKey)
                || (this.modal?.isRequestCurrent && !this.modal.isRequestCurrent(request))) return null;
            return await this.onExportTapestry({
                dateKey: data.dateKey,
                events: data.events,
                summary: data.summary,
                coverage: data.coverage,
                sky: data.sky,
                ...(this.loomMiniatureResolver ? { resolveMiniature: this.loomMiniatureResolver } : {}),
                ...(extraOptions?.dioramaImage ? { dioramaImage: extraOptions.dioramaImage } : {}),
            });
        } catch (error) {
            this._reportFailure(
                EVENTS.CHRONICLE_EXPORT_FAILED,
                'Could not export the Chronicle as Tapestry PNG.',
                { format: 'tapestry', dateKey, error },
            );
            return null;
        }
    }

    async _exportLoomScroll() {
        if (this._destroyed) return null;
        const dateKey = this._selectedDateKey || chronicleDateKey();
        const request = this._request;
        const readSeq = this._dateReadSeq;
        try {
            const data = await this._readExportData(dateKey);
            if (this._destroyed || request !== this._request || readSeq !== this._dateReadSeq
                || (this._selectedDateKey && dateKey !== this._selectedDateKey)
                || (this.modal?.isRequestCurrent && !this.modal.isRequestCurrent(request))) return null;
            const exported = exportLoomScrollPng({
                dateKey: data.dateKey,
                events: data.events,
                coverage: data.coverage,
                sky: data.sky,
                layout: 'strip',
                resolveMiniature: this.loomMiniatureResolver,
            });
            if (this.onExportLoomScroll) {
                await this.onExportLoomScroll(exported, data);
            } else {
                downloadBlob(new Blob([exported.pngBytes], { type: 'image/png' }), exported.fileName);
            }
            return exported;
        } catch (error) {
            this._reportFailure(
                EVENTS.CHRONICLE_EXPORT_FAILED,
                'Could not export the Chronicle Loom Scroll PNG.',
                { format: 'loom-scroll', dateKey, error },
            );
            return null;
        }
    }

    async _export(format) {
        if (this._destroyed) return;
        const dateKey = this._selectedDateKey || chronicleDateKey();
        const request = this._request;
        const readSeq = this._dateReadSeq;
        try {
            const data = await this._readExportData(dateKey);
            // A date change during the read must never download the wrong day.
            if (this._destroyed || request !== this._request || readSeq !== this._dateReadSeq
                || dateKey !== this._selectedDateKey || !this.modal.isRequestCurrent(request)) return;
            const isCsv = format === 'csv';
            const text = isCsv ? buildChronicleCsv(data) : buildChronicleMarkdown(data);
            const extension = isCsv ? 'csv' : 'md';
            downloadText(text, `chronicle-${dateKey}.${extension}`, CHRONICLE_EXPORT_MIME[isCsv ? 'csv' : 'markdown']);
        } catch (error) {
            const formatLabel = format === 'csv' ? 'CSV' : 'Markdown';
            this._reportFailure(
                EVENTS.CHRONICLE_EXPORT_FAILED,
                `Could not export the Chronicle as ${formatLabel}.`,
                { format, dateKey, error },
            );
        }
    }

    _cancelPendingLoomScroll() {
        this._pendingLoomScroll = null;
        if (this._loomScrollRaf !== null) {
            if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this._loomScrollRaf);
            this._loomScrollRaf = null;
        }
    }

    _flushPendingLoomScroll() {
        const scrollFn = this._pendingLoomScroll;
        this._pendingLoomScroll = null;
        if (typeof scrollFn !== 'function' || this._destroyed) return;
        scrollFn();
        if (typeof requestAnimationFrame === 'function') {
            this._loomScrollRaf = requestAnimationFrame(() => {
                this._loomScrollRaf = null;
                if (this._destroyed) return;
                scrollFn();
            });
        }
    }

    _renderPage(page, dateKey, request) {
        const {
            events,
            loomEvents = events,
            summary,
            totalCount,
            spend,
            replayable,
            coverage = null,
            sky = null,
        } = page;
        this._selectedPage = page;
        this._selectedHour = null;
        this._abortIlluminatorRequest();
        this._illuminatorPlates = [];
        this._illuminatorMessage = null;
        this._illuminatorTone = 'idle';
        const content = this.modal.contentEl;
        if (content) {
            this._cancelPendingLoomScroll();
            this._releaseAvatars();
            replaceChildren(content, [this._tabs('day', request), ...this._render(events, summary, {
                newestFirst: true,
                totalCount,
                dateKey,
                spend,
                replayable,
                coverage,
                sky,
                loomEvents,
                onDateChange: nextDate => this._showDate(nextDate, request),
            })]);
            this._flushPendingLoomScroll();
            if (this._illuminatorOpen) {
                void this._loadIlluminatorDrawer(dateKey);
            }
        }
    }

    // XP-8 — two tabs: the selected day, and the lineages the village remembers.
    _tabs(active, request) {
        const tab = (key, text) => {
            const button = el('button', {
                className: ['chronicle__tab', ...(key === active ? ['chronicle__tab--active'] : [])],
                text,
            });
            button.type = 'button';
            button.setAttribute('aria-pressed', String(key === active));
            if (key !== active) {
                button.addEventListener('click', () => {
                    if (key === 'hall') {
                        void this._showHall(request).catch(error => {
                            if (!this._destroyed && request === this._request
                                && this.modal?.isRequestCurrent?.(request)) {
                                this._reportFailure(
                                    EVENTS.CHRONICLE_READ_FAILED,
                                    'Could not load the Hall of Lives.',
                                    { error },
                                );
                            }
                        });
                    } else {
                        this._showDayBook(request);
                    }
                });
            }
            return button;
        };
        return el('div', { className: 'chronicle__tabs', ariaLabel: 'Chronicle view' }, [
            tab('day', 'Day book'),
            tab('hall', 'Hall of Lives'),
        ]);
    }

    _resetHallState() {
        this._hallCursor = null;
        this._hallHasMore = false;
        this._hallLoadingMore = false;
        this._hallFallbackRows = null;
        this._hallRenderedKeys = null;
    }

    _showDayBook(request) {
        // A pending Hall read must not reopen the Hall after this switch.
        this._viewSeq++;
        this._resetHallState();
        if (this._selectedPage && this.modal?.isRequestCurrent(request)) {
            this._renderPage(this._selectedPage, this._selectedDateKey, request);
        }
    }

    async _readHallPage({ limit = HALL_OF_LIVES_PAGE_SIZE, cursor = null } = {}) {
        if (typeof this.log?.readBiographiesPage === 'function') {
            return this.log.readBiographiesPage({ limit, cursor, durableOnly: true });
        }
        if (typeof this.log?.readBiographies !== 'function') {
            return { records: [], nextCursor: null, hasMore: false };
        }
        if (cursor === null) {
            const all = await this.log.readBiographies();
            this._hallFallbackRows = (Array.isArray(all) ? all : [])
                .filter(record => record && typeof record === 'object'
                    && hallLineage(String(record.identityKey || '')))
                .sort((a, b) => {
                    const aSeen = Number(a?.lastSeenAt ?? 0);
                    const bSeen = Number(b?.lastSeenAt ?? 0);
                    if (bSeen !== aSeen) return bSeen - aSeen;
                    const aKey = String(a?.identityKey || '');
                    const bKey = String(b?.identityKey || '');
                    return aKey === bKey ? 0 : (aKey < bKey ? 1 : -1);
                });
        }
        const rows = Array.isArray(this._hallFallbackRows) ? this._hallFallbackRows : [];
        const offset = Number.isInteger(cursor?.offset) ? cursor.offset : 0;
        const records = rows.slice(offset, offset + limit);
        const nextOffset = offset + records.length;
        const hasMore = nextOffset < rows.length;
        return {
            records,
            nextCursor: hasMore ? { offset: nextOffset } : null,
            hasMore,
        };
    }

    async _showHall(request) {
        if (this._destroyed || request !== this._request) return;
        // The view sequence also drops a pending date render; the date read
        // sequence (which guards exports) moves only with the date.
        const viewSeq = ++this._viewSeq;
        this._resetHallState();
        this._hallRenderedKeys = new Set();
        try {
            const page = await this._readHallPage({ limit: HALL_OF_LIVES_PAGE_SIZE, cursor: null });
            if (this._destroyed || request !== this._request || viewSeq !== this._viewSeq
                || !this.modal.isRequestCurrent(request)) return;
            const content = this.modal.contentEl;
            if (!content) return;
            const lives = buildHallOfLives(page?.records);
            for (const life of lives) this._hallRenderedKeys.add(life.identityKey);
            this._hallCursor = page?.nextCursor ?? null;
            this._hallHasMore = Boolean(page?.hasMore);
            this._cancelPendingLoomScroll();
            this._releaseAvatars();
            const hallNodes = this._renderHall(lives, {
                hasMore: this._hallHasMore,
                onShowMore: (listEl, moreWrapEl, moreButton) => {
                    void this._loadMoreHall(request, viewSeq, listEl, moreWrapEl, moreButton).catch(error => {
                        if (!this._destroyed && request === this._request && viewSeq === this._viewSeq
                            && this.modal?.isRequestCurrent?.(request)) {
                            this._reportFailure(EVENTS.CHRONICLE_READ_FAILED, 'Could not load more lineages.', { error });
                        }
                    });
                },
            });
            replaceChildren(content, [this._tabs('hall', request), ...hallNodes]);
        } catch (error) {
            if (!this._destroyed && request === this._request && viewSeq === this._viewSeq
                && this.modal?.isRequestCurrent?.(request)) {
                this._releaseAvatars();
                this._reportFailure(EVENTS.CHRONICLE_READ_FAILED, 'Could not load the Hall of Lives.', { error });
            }
        }
    }

    async _loadMoreHall(request, viewSeq, listEl, moreWrapEl, moreButton) {
        if (
            this._destroyed
            || this._hallLoadingMore
            || !this._hallHasMore
            || request !== this._request
            || viewSeq !== this._viewSeq
            || !this.modal?.isRequestCurrent?.(request)
        ) return;
        this._hallLoadingMore = true;
        if (moreButton) {
            moreButton.disabled = true;
            moreButton.textContent = 'Loading…';
        }
        try {
            const page = await this._readHallPage({
                limit: HALL_OF_LIVES_PAGE_SIZE,
                cursor: this._hallCursor,
            });
            if (
                this._destroyed
                || request !== this._request
                || viewSeq !== this._viewSeq
                || !this.modal?.isRequestCurrent?.(request)
            ) return;
            this._hallCursor = page?.nextCursor ?? null;
            this._hallHasMore = Boolean(page?.hasMore);
            const lives = buildHallOfLives(page?.records);
            for (const life of lives) {
                if (this._hallRenderedKeys?.has(life.identityKey)) continue;
                const node = this._safeLifeNode(life);
                if (!node) continue;
                this._hallRenderedKeys?.add(life.identityKey);
                listEl?.append?.(node);
            }
            if (!this._hallHasMore) {
                moreWrapEl?.remove?.();
            } else if (moreButton) {
                moreButton.disabled = false;
                moreButton.textContent = 'Show more';
            }
        } catch (error) {
            if (
                !this._destroyed
                && request === this._request
                && viewSeq === this._viewSeq
                && this.modal?.isRequestCurrent?.(request)
            ) {
                if (moreButton) {
                    moreButton.disabled = false;
                    moreButton.textContent = 'Show more';
                }
                this._reportFailure(EVENTS.CHRONICLE_READ_FAILED, 'Could not load more lineages.', { error });
            }
        } finally {
            this._hallLoadingMore = false;
        }
    }

    _renderHall(lives, { hasMore = false, onShowMore = null } = {}) {
        const nodes = [el('p', { className: 'chronicle__opening' }, lives.length
            ? 'The lineages the village remembers, most recently seen first.'
            : 'The village remembers no lineages yet.')];
        let listEl = null;
        if (lives.length) {
            const items = [];
            for (const life of lives) {
                const node = this._safeLifeNode(life);
                if (node) items.push(node);
            }
            listEl = el('ul', { className: 'chronicle__lives' }, items);
            nodes.push(listEl);
        }
        if (hasMore && listEl && typeof onShowMore === 'function') {
            const moreButton = el('button', {
                className: ['chronicle__date-button', 'chronicle__hall-more'],
                text: 'Show more',
                ariaLabel: 'Show more remembered lineages',
            });
            moreButton.type = 'button';
            const moreWrap = el('div', { className: 'chronicle__note' }, [moreButton]);
            moreButton.addEventListener('click', () => onShowMore(listEl, moreWrap, moreButton));
            nodes.push(moreWrap);
        }
        nodes.push(el('p', { className: 'chronicle__note' },
            'A lineage is a named villager or a project lead, one per provider and repository. '
            + 'The village forgets a lineage 180 days after it was last seen.'));
        return nodes;
    }

    _safeLifeNode(life) {
        try {
            return this._lifeNode(life);
        } catch {
            return null;
        }
    }

    _lifeNode(life) {
        let bustContent;
        if (this._avatars.length < HALL_OF_LIVES_MAX_AVATAR_CANVASES) {
            const avatar = new AvatarCanvas({
                id: life.identityKey,
                provider: life.provider,
                model: life.model,
                effort: life.effort,
                appearance: Appearance.fromIdentityKey(life.identityKey),
            }, 'sheet');
            this._avatars.push(avatar);
            bustContent = avatar.canvas;
        } else {
            bustContent = el('span', {
                className: 'chronicle__life-bust-fallback',
                text: String(life.name || '?').slice(0, 1).toUpperCase(),
                style: {
                    display: 'grid',
                    placeItems: 'center',
                    width: '64px',
                    height: '64px',
                },
            });
        }
        const chapters = life.chapters.length
            ? el('ul', { className: 'chronicle__life-chapters' }, life.chapters.map(chapter => (
                el('li', { className: 'chronicle__life-chapter' }, [
                    el('span', { className: 'chronicle__life-chapter-copy' }, chapter.copy),
                    el('span', { className: 'chronicle__life-chapter-date' }, chapter.dateLabel),
                ])
            )))
            : el('p', { className: 'chronicle__life-empty' }, 'No chapters recorded yet.');
        const providerCrest = createProviderCrestNode(life.provider, {
            className: 'chronicle__life-crest',
            size: 16,
        });
        return el('li', { className: 'chronicle__life' }, [
            el('div', { className: 'chronicle__life-bust' }, [bustContent]),
            el('div', { className: 'chronicle__life-body' }, [
                el('div', { className: 'chronicle__life-heading' }, [
                    ...(providerCrest ? [providerCrest] : []),
                    el('span', { className: 'chronicle__life-name' }, life.name),
                    ...(life.nickname ? [el('span', { className: 'chronicle__life-nickname' }, life.nickname)] : []),
                ]),
                el('div', { className: 'chronicle__life-meta' },
                    `${life.role} · first seen ${life.firstSeenLabel} · last seen ${life.lastSeenLabel}`),
                chapters,
            ]),
        ]);
    }

    _releaseAvatars() {
        for (const avatar of this._avatars) avatar.destroy();
        this._avatars = [];
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        this._cancelPendingLoomScroll();
        this._abortIlluminatorRequest();
        this._illuminatorDrawerEl = null;
        this._dateReadSeq++;
        this._viewSeq++;
        this.modal?.invalidateRequest?.(this._request);
        this._request = null;
        this._selectedSpend = null;
        this._selectedPage = null;
        this._resetHallState();
        this._releaseAvatars();
        this.modal = null;
        this.log = null;
        this.spendLedger = null;
        this.usageGetter = null;
        this.toast = null;
        this.onExportTapestry = null;
        this.onExportLoomScroll = null;
        this.onOpenSettings = null;
        this.loomMiniatureResolver = null;
        this.solarProvider = null;
        this.fetchImpl = null;
        this._hourSyncListeners = [];
    }

    _abortIlluminatorRequest() {
        this._illuminatorController?.abort?.();
        this._illuminatorController = null;
    }

    _extractDayCast(events = []) {
        const countsBySprite = new Map();
        const villagerCountsBySprite = new Map();
        for (const ev of Array.isArray(events) ? events : []) {
            if (!ev || typeof ev !== 'object') continue;
            if (!ev.model && !ev.provider) continue;
            const identity = getModelVisualIdentity(ev.model || null, ev.effort || null, ev.provider || '', ev.agentId || null);
            const spriteId = identity?.spriteId;
            if (typeof spriteId !== 'string') continue;
            const kind = String(ev.kind || ev.type || '').trim().toLowerCase();
            const weight = kind === 'release' ? 6 : (kind === 'push' ? 4 : (kind === 'commit' ? 3 : 1));
            countsBySprite.set(spriteId, (countsBySprite.get(spriteId) || 0) + weight);
            const rawName = typeof ev.agentName === 'string' ? ev.agentName.trim() : '';
            if (rawName) {
                let nameMap = villagerCountsBySprite.get(spriteId);
                if (!nameMap) {
                    nameMap = new Map();
                    villagerCountsBySprite.set(spriteId, nameMap);
                }
                nameMap.set(rawName, (nameMap.get(rawName) || 0) + weight);
            }
        }
        const ranked = [...countsBySprite.entries()]
            .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
            .slice(0, 4);
        const spriteIds = [];
        const villagers = [];
        for (const [spriteId] of ranked) {
            spriteIds.push(spriteId);
            const nameMap = villagerCountsBySprite.get(spriteId);
            if (nameMap && nameMap.size > 0) {
                const topName = [...nameMap.entries()].sort((a, b) => b[1] - a[1])[0][0];
                villagers.push(topName);
            } else {
                villagers.push('');
            }
        }
        return { spriteIds, villagers };
    }

    _buildIlluminatorScene({ dateKey, summary, events, sky }) {
        const { spriteIds, villagers } = this._extractDayCast(events);
        return extractSymbolicSceneFromDay({
            dateKey,
            summary,
            events,
            sky,
            castSpriteIds: spriteIds,
            castVillagers: villagers,
            style: this._illuminatorStyle,
            detailMode: this._illuminatorDetailMode,
            dayNote: this._illuminatorDayNote,
        });
    }

    async _loadIlluminatorDrawer(dateKey) {
        if (this._destroyed || !this._illuminatorOpen || typeof this.fetchImpl !== 'function') return;
        this._abortIlluminatorRequest();
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        this._illuminatorController = controller;
        const signal = controller?.signal;
        try {
            const fetchFn = this.fetchImpl;
            const [statusRes, platesRes] = await Promise.all([
                fetchFn('/api/illuminator/status', { ...(signal ? { signal } : {}) }),
                fetchFn(`/api/illuminator/plates?dateKey=${encodeURIComponent(dateKey)}`, { ...(signal ? { signal } : {}) }),
            ]);
            if (this._destroyed || !this._illuminatorOpen || (this._selectedDateKey && dateKey !== this._selectedDateKey)) return;
            if (statusRes?.ok) {
                this._illuminatorStatus = await statusRes.json();
            }
            if (platesRes?.ok) {
                const payload = await platesRes.json();
                this._illuminatorPlates = Array.isArray(payload)
                    ? payload
                    : (Array.isArray(payload?.plates) ? payload.plates : []);
            }
            this._refreshIlluminatorDrawer();
        } catch (err) {
            if (err?.name === 'AbortError' || this._destroyed) return;
            this._illuminatorMessage = 'Illuminator service is currently unavailable.';
            this._illuminatorTone = 'warn';
            this._refreshIlluminatorDrawer();
        }
    }

    async _paintIlluminatedPlate(context) {
        if (this._destroyed || this._illuminatorPainting || typeof this.fetchImpl !== 'function') return;
        const scene = this._buildIlluminatorScene(context);
        this._illuminatorPainting = true;
        this._illuminatorMessage = 'Painting bespoke plate with Nano Banana 3…';
        this._illuminatorTone = 'idle';
        this._refreshIlluminatorDrawer();
        try {
            const fetchFn = this.fetchImpl;
            const response = await fetchFn('/api/illuminator/generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(scene),
            });
            const payload = await response.json().catch(() => ({}));
            if (this._destroyed) return;
            if (!response.ok) {
                this._illuminatorMessage = payload?.error || 'Could not paint illuminated plate.';
                this._illuminatorTone = 'warn';
                return;
            }
            this._illuminatorPlates = [
                payload,
                ...this._illuminatorPlates.filter(p => p.id !== payload.id),
            ];
            if (this._illuminatorStatus) {
                this._illuminatorStatus = {
                    ...this._illuminatorStatus,
                    plateCount: (Number(this._illuminatorStatus.plateCount) || 0) + 1,
                };
            }
            this._illuminatorMessage = `Painted ${payload.styleLabel || 'plate'} and cached locally.`;
            this._illuminatorTone = 'ok';
        } catch {
            if (!this._destroyed) {
                this._illuminatorMessage = 'Could not reach local illuminator endpoint.';
                this._illuminatorTone = 'warn';
            }
        } finally {
            this._illuminatorPainting = false;
            if (!this._destroyed) this._refreshIlluminatorDrawer();
        }
    }

    async _deleteIlluminatedPlate(plateId) {
        if (this._destroyed || typeof this.fetchImpl !== 'function') return;
        try {
            const fetchFn = this.fetchImpl;
            const response = await fetchFn('/api/illuminator/delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: plateId }),
            });
            if (!response.ok || this._destroyed) return;
            this._illuminatorPlates = this._illuminatorPlates.filter(p => p.id !== plateId);
            this._illuminatorMessage = 'Plate removed from local cache.';
            this._illuminatorTone = 'idle';
            this._refreshIlluminatorDrawer();
        } catch {
            if (!this._destroyed) {
                this._illuminatorMessage = 'Could not delete plate.';
                this._illuminatorTone = 'warn';
                this._refreshIlluminatorDrawer();
            }
        }
    }

    async _exportPlateInTapestry(plate) {
        if (this._destroyed || !plate?.url || typeof this.onExportTapestry !== 'function') return;
        try {
            const img = await new Promise((resolve, reject) => {
                if (typeof globalThis.Image !== 'function') {
                    reject(new Error('Image loader unavailable'));
                    return;
                }
                const image = new globalThis.Image();
                image.decoding = 'async';
                image.onload = () => resolve(image);
                image.onerror = () => reject(new Error('Could not load plate image'));
                image.src = plate.url;
            });
            await this._exportTapestry({ dioramaImage: img });
        } catch {
            this._reportFailure(
                EVENTS.CHRONICLE_EXPORT_FAILED,
                'Could not export the Illuminated Plate into Tapestry PNG.',
                { format: 'tapestry', plateId: plate.id },
            );
        }
    }

    _refreshIlluminatorDrawer() {
        const host = this._illuminatorDrawerEl;
        if (!host || this._destroyed) return;
        const context = host._illuminatorContext;
        if (!context) return;
        host.hidden = !this._illuminatorOpen;
        if (!this._illuminatorOpen) return;
        replaceChildren(host, this._buildIlluminatorDrawerContent(context));
    }

    _buildIlluminatorDrawerContent(context) {
        const scene = this._buildIlluminatorScene(context);
        const compiled = compileChronicleStory(scene);
        const status = this._illuminatorStatus;
        const configured = Boolean(status?.configured);
        const busy = Boolean(status?.busy) || this._illuminatorPainting;

        const styleButtons = Object.entries(ILLUMINATOR_STYLES).map(([key, label]) => {
            const active = key === this._illuminatorStyle;
            const btn = el('button', {
                className: [
                    'chronicle__illuminator-pill',
                    ...(active ? ['chronicle__illuminator-pill--active'] : []),
                ],
                text: label,
                dataset: { illuminatorStyle: key },
            });
            btn.type = 'button';
            btn.setAttribute('aria-pressed', String(active));
            btn.disabled = this._illuminatorPainting;
            btn.addEventListener('click', () => {
                this._illuminatorStyle = key;
                this._refreshIlluminatorDrawer();
            });
            return btn;
        });

        const paintButton = el('button', {
            className: ['chronicle__export-button', 'chronicle__illuminator-paint'],
            text: this._illuminatorPainting ? 'Painting plate…' : 'Paint Plate',
            ariaLabel: 'Paint an Illuminated Chronicle plate for this day',
        });
        paintButton.type = 'button';
        paintButton.disabled = !configured || busy;
        paintButton.addEventListener('click', () => { void this._paintIlluminatedPlate(context); });

        const actionChildren = [paintButton];
        if (status && !configured) {
            actionChildren.push(el('span', {
                className: 'chronicle__illuminator-hint',
                text: 'Configure a local Gemini API key in Settings to enable painting.',
            }));
            if (this.onOpenSettings) {
                const settingsBtn = el('button', {
                    className: 'chronicle__export-button',
                    text: 'Open Settings',
                });
                settingsBtn.type = 'button';
                settingsBtn.addEventListener('click', () => this.onOpenSettings?.());
                actionChildren.push(settingsBtn);
            }
        } else if (!status) {
            actionChildren.push(el('span', {
                className: 'chronicle__illuminator-hint',
                text: 'Checking local illuminator status…',
            }));
        }

        const modeButtons = Object.entries(ILLUMINATOR_DETAIL_MODES).map(([modeKey, modeLabel]) => {
            const active = modeKey === this._illuminatorDetailMode;
            const btn = el('button', {
                className: [
                    'chronicle__illuminator-mode-pill',
                    ...(active ? ['chronicle__illuminator-mode-pill--active'] : []),
                ],
                text: modeLabel,
                dataset: { illuminatorMode: modeKey },
            });
            btn.type = 'button';
            btn.setAttribute('aria-pressed', String(active));
            btn.disabled = this._illuminatorPainting;
            btn.addEventListener('click', () => {
                this._illuminatorDetailMode = modeKey;
                this._refreshIlluminatorDrawer();
            });
            return btn;
        });

        const fableEl = el('p', { className: 'chronicle__illuminator-fable', text: compiled.fable });
        const promptCodeEl = el('pre', { className: 'chronicle__illuminator-prompt-code', text: compiled.prompt });
        const promptDetails = el('details', { className: 'chronicle__illuminator-prompt-details' }, [
            el('summary', { className: 'chronicle__illuminator-prompt-summary', text: 'Inspect full Nano Banana 3 prompt' }),
            promptCodeEl,
        ]);

        let noteRow = null;
        if (this._illuminatorDetailMode === 'personalized') {
            const noteInput = el('input', {
                className: 'chronicle__illuminator-note-input',
                ariaLabel: 'Optional scene focus or celebration note',
            });
            noteInput.type = 'text';
            noteInput.maxLength = 120;
            noteInput.placeholder = 'Optional day focus (e.g. celebrating v0.74 launch, boss battle at the forge)…';
            noteInput.value = this._illuminatorDayNote;
            noteInput.disabled = this._illuminatorPainting;
            noteInput.addEventListener('input', () => {
                this._illuminatorDayNote = noteInput.value;
                const updated = compileChronicleStory(this._buildIlluminatorScene(context));
                fableEl.textContent = updated.fable;
                promptCodeEl.textContent = updated.prompt;
            });
            noteRow = el('div', { className: 'chronicle__illuminator-note-row' }, [noteInput]);
        }

        const isPersonalized = this._illuminatorDetailMode === 'personalized';
        const privacyCopy = isPersonalized
            ? 'Personalized Day mode: sends this day\'s date, top project names, sanitized commit themes, milestones, and character portraits — never source code, file paths, or secrets.'
            : 'Strict Zero-PII mode: sends only symbolic counts, sky, season, and character portraits (no project names, villager names, or commit themes).';

        const nodes = [
            el('div', { className: 'chronicle__illuminator-header' }, [
                el('span', { className: 'chronicle__illuminator-title', text: 'THE ILLUMINATED CHRONICLE' }),
                el('span', { className: 'chronicle__illuminator-mode-group', ariaLabel: 'Story detail mode' }, modeButtons),
            ]),
            el('div', { className: 'chronicle__illuminator-styles', ariaLabel: 'Illustration style' }, styleButtons),
            ...(noteRow ? [noteRow] : []),
            el('div', { className: 'chronicle__illuminator-fable-box' }, [
                el('div', {
                    className: 'chronicle__illuminator-fable-label',
                    text: isPersonalized ? 'LIVE DAY STORY PREVIEW' : 'LIVE ZERO-PII FABLE PREVIEW',
                }),
                fableEl,
                el('p', {
                    className: 'chronicle__illuminator-privacy',
                    text: privacyCopy,
                }),
                promptDetails,
            ]),
            el('div', { className: 'chronicle__illuminator-actions' }, actionChildren),
        ];

        if (this._illuminatorMessage) {
            const msg = el('p', {
                className: [
                    'chronicle__illuminator-status',
                    ...(this._illuminatorTone === 'warn' ? ['chronicle__illuminator-status--warn'] : []),
                    ...(this._illuminatorTone === 'ok' ? ['chronicle__illuminator-status--ok'] : []),
                ],
                text: this._illuminatorMessage,
            });
            msg.setAttribute('role', 'status');
            nodes.push(msg);
        }

        if (this._illuminatorPlates.length > 0) {
            const cards = this._illuminatorPlates.map(plate => {
                const thumb = el('img', { className: 'chronicle__illuminator-thumb' });
                thumb.setAttribute('src', plate.url);
                thumb.setAttribute('alt', plate.styleLabel || 'Illuminated Chronicle plate');
                thumb.setAttribute('decoding', 'async');

                const tapestryBtn = el('button', {
                    className: 'chronicle__export-button',
                    text: 'Export in Tapestry',
                });
                tapestryBtn.type = 'button';
                tapestryBtn.disabled = typeof this.onExportTapestry !== 'function';
                tapestryBtn.addEventListener('click', () => { void this._exportPlateInTapestry(plate); });

                const ext = plate.ext === 'jpg' || plate.mimeType === 'image/jpeg' ? 'jpg' : 'png';
                const downloadLink = el('a', {
                    className: 'chronicle__export-button chronicle__illuminator-download',
                    text: `Download ${ext.toUpperCase()}`,
                });
                downloadLink.href = plate.url;
                downloadLink.download = `claudeville-plate-${plate.id}.${ext}`;

                const deleteBtn = el('button', {
                    className: ['chronicle__export-button', 'chronicle__illuminator-delete'],
                    text: 'Delete',
                });
                deleteBtn.type = 'button';
                deleteBtn.addEventListener('click', () => { void this._deleteIlluminatedPlate(plate.id); });

                const metaTitle = Array.isArray(plate.projects) && plate.projects.length > 0
                    ? `${plate.styleLabel || plate.style} · ${plate.projects.join(', ')}`
                    : (plate.styleLabel || plate.style);
                return el('article', { className: 'chronicle__illuminator-card', dataset: { plateId: plate.id } }, [
                    thumb,
                    el('div', { className: 'chronicle__illuminator-card-body' }, [
                        el('div', { className: 'chronicle__illuminator-card-meta', text: metaTitle }),
                        el('p', { className: 'chronicle__illuminator-card-fable', text: plate.fable || '' }),
                        el('div', { className: 'chronicle__illuminator-card-actions' }, [
                            tapestryBtn,
                            downloadLink,
                            deleteBtn,
                        ]),
                    ]),
                ]);
            });
            nodes.push(el('div', { className: 'chronicle__illuminator-gallery' }, [
                el('div', { className: 'chronicle__illuminator-fable-label', text: 'SAVED PLATES FOR THIS DAY' }),
                el('div', { className: 'chronicle__illuminator-cards' }, cards),
            ]));
        }

        return nodes;
    }

    _spendNodes(spend, dateKey) {
        const rows = spendRows(spend, dateKey);
        const stats = spend && !spend.readFailed ? rows.splice(0, 3) : [];
        const nodes = stats.length ? [el('div', { className: 'chronicle__ledger' }, stats.map(
            ([label, value, display]) => ledgerRow(label.toUpperCase(), display, value),
        ))] : [];
        for (const [label, value, display = value] of rows) {
            nodes.push(el('p', { className: 'chronicle__note' }, `${label} · ${display}`));
        }
        const jobs = jobRows(spend);
        if (jobs.length) {
            nodes.push(el('div', { className: 'chronicle__project-subtotals' }, [
                el('div', { className: 'chronicle__project-heading' }, `JOBS OF THE DAY · ${(spend.costLabel || 'Est. cost').toUpperCase()}`),
                ...jobs.map(job => el('div', { className: 'chronicle__project-row', title: `${job.name} · ${job.path}` }, [
                    el('span', { className: 'chronicle__project-name' }, job.name),
                    el('span', { className: 'chronicle__project-count' }, [
                        job.project,
                        job.helpers > 0 && `${job.helpers} ${job.helpers === 1 ? 'helper' : 'helpers'}`,
                        job.costText,
                    ].filter(Boolean).join(' · ')),
                ])),
            ]));
        }
        return nodes;
    }

    _datePicker(dateKey, onDateChange, replayable = false, { hasRelease = false, onToggleIlluminator = null } = {}) {
        const retentionDays = Number(this.log?.retentionDays) || 14;
        const window = chronicleDateWindow(Date.now(), retentionDays);
        const shiftDate = offset => {
            const shifted = chronicleDateFromKey(dateKey);
            shifted.setDate(shifted.getDate() + offset);
            return chronicleDateKey(shifted);
        };
        const previousKey = shiftDate(-1);
        const nextKey = shiftDate(1);
        // 7.6 — one line of text controls: PREVIOUS · the day · NEXT · TODAY.
        // No native date field: the retention window is a couple of weeks,
        // and the stepped buttons walk all of it.
        const previousButton = el('button', {
            className: 'chronicle__date-button',
            text: 'Previous',
            title: 'Show the previous retained Chronicle day',
            ariaLabel: 'Show previous Chronicle day',
        });
        previousButton.type = 'button';
        previousButton.disabled = dateKey <= window.min;
        previousButton.addEventListener('click', () => onDateChange?.(previousKey));

        const nextButton = el('button', {
            className: 'chronicle__date-button',
            text: 'Next',
            title: 'Show the next Chronicle day',
            ariaLabel: 'Show next Chronicle day',
        });
        nextButton.type = 'button';
        nextButton.disabled = dateKey >= window.max;
        nextButton.addEventListener('click', () => onDateChange?.(nextKey));

        const todayButton = el('button', {
            className: ['chronicle__date-button', 'chronicle__today-button'],
            text: 'Today',
            title: 'Return to today\'s Chronicle',
            ariaLabel: 'Show today\'s Chronicle',
        });
        todayButton.type = 'button';
        todayButton.addEventListener('click', () => onDateChange?.(window.max));

        const markdownButton = el('button', {
            className: 'chronicle__export-button',
            text: 'Markdown',
            title: 'Download the selected day as Markdown',
            ariaLabel: 'Download selected Chronicle day as Markdown',
        });
        markdownButton.type = 'button';
        markdownButton.addEventListener('click', () => this._export('markdown'));
        const csvButton = el('button', {
            className: 'chronicle__export-button',
            text: 'CSV',
            title: 'Download the selected day as CSV',
            ariaLabel: 'Download selected Chronicle day as CSV',
        });
        csvButton.type = 'button';
        csvButton.addEventListener('click', () => this._export('csv'));
        const tapestryAvailable = typeof this.onExportTapestry === 'function';
        const tapestryButton = el('button', {
            className: ['chronicle__export-button', 'chronicle__tapestry-button'],
            text: 'Tapestry PNG',
            title: tapestryAvailable
                ? 'Export this Chronicle day as an illustrated Tapestry PNG'
                : 'Tapestry PNG export is not available in this view',
            ariaLabel: 'Export selected Chronicle day as Tapestry PNG',
        });
        tapestryButton.type = 'button';
        tapestryButton.disabled = !tapestryAvailable;
        if (tapestryAvailable) {
            tapestryButton.addEventListener('click', () => this._exportTapestry());
        }
        const illuminateLabel = hasRelease ? 'Illuminate Release' : 'Illuminate Day';
        const illuminateButton = el('button', {
            className: [
                'chronicle__export-button',
                'chronicle__illuminate-button',
                ...(this._illuminatorOpen ? ['chronicle__illuminate-button--active'] : []),
            ],
            text: illuminateLabel,
            title: 'Paint a local zero-PII 16-bit storybook plate for this Chronicle day',
            ariaLabel: illuminateLabel,
        });
        illuminateButton.type = 'button';
        illuminateButton.setAttribute('aria-expanded', String(this._illuminatorOpen));
        illuminateButton.addEventListener('click', () => {
            onToggleIlluminator?.(illuminateButton);
        });
        const actions = [illuminateButton, tapestryButton, markdownButton, csvButton];
        if (replayable) {
            // XP-2 — the recorded day plays in its own window, chipped RETOLD.
            const watchButton = el('button', {
                className: ['chronicle__export-button', 'chronicle__watch-button'],
                text: 'Watch this day',
                title: 'Replay this recorded day in a separate window',
                ariaLabel: 'Watch this Chronicle day in a separate window',
            });
            watchButton.type = 'button';
            watchButton.addEventListener('click', () => {
                window.open(retoldVillageHref(location.pathname, dateKey), '_blank', 'noopener');
            });
            actions.unshift(watchButton);
        }
        const heading = chronicleDayHeading(chronicleDateFromKey(dateKey));
        return el('div', { className: 'chronicle__date-controls' }, [
            el('div', { className: 'chronicle__date-navigation' }, [
                previousButton,
                el('span', { className: 'chronicle__date-heading' }, heading),
                nextButton,
                todayButton,
            ]),
            el('span', { className: 'chronicle__export-actions' }, actions),
        ]);
    }

    _scrollToHour(hour, band = null) {
        const container = this.modal?.contentEl;
        if (!container || typeof container.querySelector !== 'function') return false;
        const previousTargets = typeof container.querySelectorAll === 'function'
            ? container.querySelectorAll('.chronicle__entry--target')
            : [];
        for (const node of previousTargets) node.classList?.remove?.('chronicle__entry--target');
        const target = container.querySelector(`.chronicle__entry[data-chronicle-hour="${hour}"]`)
            || (band ? container.querySelector(`.chronicle__chapter[data-chronicle-band="${band}"]`) : null);
        if (!target) return false;
        target.classList?.add?.('chronicle__entry--target');
        target.scrollIntoView?.({ behavior: 'auto', block: 'start' });
        return true;
    }

    _notifyHourSelected(hour, source = null) {
        this._selectedHour = hour;
        for (const listener of this._hourSyncListeners) {
            try { listener(hour, source); } catch { /* sync listener must not break interaction */ }
        }
    }

    _loomNode(loomModel, sunArcModel) {
        const stats = loomModel.stats;
        const defaultReadout = formatLoomReadout(stats);
        const readout = el('span', { className: 'chronicle__loom-readout' }, defaultReadout);

        const exportButton = el('button', {
            className: ['chronicle__export-button', 'chronicle__loom-export-button'],
            text: 'Export Loom Scroll PNG',
            title: 'Download this day\'s Loom of Days as a zero-PII scroll PNG',
            ariaLabel: 'Export selected Chronicle day as Loom Scroll PNG',
        });
        exportButton.type = 'button';
        exportButton.addEventListener('click', () => this._exportLoomScroll());

        const canvas = el('canvas', {
            className: 'chronicle__loom-canvas',
            ariaLabel: 'Loom of Days 24-hour Bayeux frieze; click an hour panel to jump to its Day Book entries',
            dataset: { dateKey: loomModel.dateKey || sunArcModel.dateKey },
        });
        canvas.width = LOOM_STRIP_WIDTH;
        canvas.height = LOOM_STRIP_HEIGHT;
        canvas.setAttribute('role', 'img');
        canvas.setAttribute('tabindex', '0');

        // Paint the 24-hour Bayeux frieze strictly inside withPostcardFrame (0 text calls).
        const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
        if (ctx && typeof ctx.fillRect === 'function') {
            withPostcardFrame(() => {
                const rgba = renderLoomFrieze(loomModel, {
                    ...(this.loomMiniatureResolver ? { resolveMiniature: this.loomMiniatureResolver } : {}),
                });
                drawLoomToCanvas(ctx, rgba, { layout: 'strip' });
            });
        }

        const selectionFrame = el('div', { className: 'chronicle__loom-selection' });
        selectionFrame.hidden = true;
        selectionFrame.setAttribute('aria-hidden', 'true');

        const hourCells = [];
        for (let hour = 0; hour < LOOM_HOURS_PER_DAY; hour++) {
            const panel = loomModel.panels[hour];
            const cell = el('button', {
                className: [
                    'chronicle__loom-hour',
                    ...(panel.fullyUncovered ? ['chronicle__loom-hour--uncovered'] : []),
                    ...(panel.cells.length > 0 ? ['chronicle__loom-hour--active-work'] : []),
                ],
                text: `${String(hour).padStart(2, '0')}:00`,
                dataset: { loomHour: hour },
            });
            cell.type = 'button';
            cell.addEventListener('click', () => selectHour(hour));
            hourCells.push(cell);
        }

        const track = el('div', { className: 'chronicle__loom-track' }, [
            canvas,
            selectionFrame,
            el('div', { className: 'chronicle__loom-hours' }, hourCells),
        ]);
        const viewport = el('div', { className: 'chronicle__loom-viewport' }, [track]);

        const describePanel = (hour) => {
            const panel = loomModel.panels[hour];
            if (!panel) return defaultReadout;
            const hh = String(hour).padStart(2, '0');
            if (panel.fullyUncovered) return `${hh}:00 · uncovered warp`;
            const parts = [`${hh}:00`];
            if (panel.coveredCount < 4) parts.push(`${panel.coveredCount}/4 quarters`);
            if (panel.eventCells.length > 0) {
                parts.push(`${panel.eventCells.length} ${panel.eventCells.length === 1 ? 'cell' : 'cells'}`);
            } else {
                parts.push('quiet hour');
            }
            if (panel.overflowCount > 0) parts.push(`+${panel.overflowCount} overflow`);
            if (panel.repos.length > 0) parts.push(`${panel.repos.length} ${panel.repos.length === 1 ? 'repo' : 'repos'}`);
            return parts.join(' · ');
        };

        const highlightHour = (hour, { scrollIntoView = false } = {}) => {
            const valid = Number.isInteger(hour) && hour >= 0 && hour < LOOM_HOURS_PER_DAY;
            for (let i = 0; i < hourCells.length; i++) {
                hourCells[i].classList?.toggle?.('chronicle__loom-hour--selected', valid && i === hour);
            }
            if (!valid) {
                selectionFrame.hidden = true;
                delete canvas.dataset.selectedHour;
                return;
            }
            canvas.dataset.selectedHour = String(hour);
            selectionFrame.hidden = false;
            if (selectionFrame.style) {
                selectionFrame.style.left = `${hour * LOOM_PANEL_WIDTH}px`;
            }
            readout.textContent = describePanel(hour);
            if (scrollIntoView && typeof viewport.scrollLeft === 'number') {
                const viewW = Number(viewport.clientWidth) || SUN_ARC_DEFAULT_WIDTH;
                viewport.scrollLeft = Math.max(0, hour * LOOM_PANEL_WIDTH - Math.floor((viewW - LOOM_PANEL_WIDTH) / 2));
            }
        };

        const selectHour = (hour) => {
            highlightHour(hour, { scrollIntoView: true });
            this._notifyHourSelected(hour, 'loom');
            this._scrollToHour(hour, sunArcModel.hours[hour]?.band || null);
        };

        const hourFromEvent = (event) => {
            const rect = typeof canvas.getBoundingClientRect === 'function'
                ? canvas.getBoundingClientRect()
                : { left: 0, width: LOOM_STRIP_WIDTH };
            return loomHourFromOffset((Number(event?.clientX) || 0) - rect.left, rect.width || LOOM_STRIP_WIDTH);
        };

        canvas.addEventListener('pointermove', (event) => {
            readout.textContent = describePanel(hourFromEvent(event));
        });
        canvas.addEventListener('pointerleave', () => {
            readout.textContent = this._selectedHour !== null
                ? describePanel(this._selectedHour)
                : defaultReadout;
        });
        canvas.addEventListener('click', (event) => selectHour(hourFromEvent(event)));
        canvas.addEventListener('keydown', (event) => {
            const current = this._selectedHour ?? 12;
            if (event.key === 'ArrowRight') {
                event.preventDefault?.();
                selectHour((current + 1) % LOOM_HOURS_PER_DAY);
            } else if (event.key === 'ArrowLeft') {
                event.preventDefault?.();
                selectHour((current + LOOM_HOURS_PER_DAY - 1) % LOOM_HOURS_PER_DAY);
            } else if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault?.();
                selectHour(current);
            }
        });

        this._hourSyncListeners.push((hour, source) => {
            if (source === 'loom') return;
            highlightHour(hour, { scrollIntoView: true });
        });

        // Schedule post-mount scroll to the latest active or covered hour so
        // woven panels are positioned cleanly in view once attached to the DOM.
        let initialFocusHour = null;
        for (let h = LOOM_HOURS_PER_DAY - 1; h >= 0; h--) {
            const p = loomModel.panels[h];
            if (p.cells.length > 0 || p.arrivals.length > 0 || p.departures.length > 0) {
                initialFocusHour = h;
                break;
            }
        }
        if (initialFocusHour === null) {
            for (let h = LOOM_HOURS_PER_DAY - 1; h >= 0; h--) {
                if (!loomModel.panels[h].fullyUncovered) { initialFocusHour = h; break; }
            }
        }
        if (initialFocusHour !== null) {
            this._pendingLoomScroll = () => {
                if (viewport.isConnected === false || !viewport.parentNode) return;
                if (typeof viewport.scrollLeft !== 'number') return;
                const viewW = Number(viewport.clientWidth) || SUN_ARC_DEFAULT_WIDTH;
                const trackW = Number(viewport.scrollWidth) || LOOM_STRIP_WIDTH;
                viewport.scrollLeft = loomInitialScrollLeft(initialFocusHour, viewW, trackW);
            };
        }

        return el('section', { className: 'chronicle__loom', ariaLabel: 'Loom of Days 24-hour frieze' }, [
            el('div', { className: 'chronicle__loom-header' }, [
                el('span', { className: 'chronicle__loom-title' }, 'LOOM OF DAYS'),
                readout,
                exportButton,
            ]),
            viewport,
        ]);
    }

    _sunArcNode(model) {
        const readout = el('span', { className: 'chronicle__sun-arc-readout' },
            model.hasCoverage ? 'Click an hour to jump' : 'Unrecorded hours shown as bare linen');
        const canvas = el('canvas', {
            className: 'chronicle__sun-arc-canvas',
            ariaLabel: '24-hour diurnal sun-arc ribbon; click an hour to jump to its Day Book entries',
            dataset: { dateKey: model.dateKey },
        });
        canvas.width = SUN_ARC_DEFAULT_WIDTH;
        canvas.height = SUN_ARC_HEIGHT;
        canvas.setAttribute('role', 'img');
        canvas.setAttribute('tabindex', '0');

        let hoverHour = null;
        const describeHour = (hour) => {
            const slot = model.hours[hour];
            if (!slot) return '';
            const hh = String(hour).padStart(2, '0');
            const parts = [`${hh}:00 ${DIURNAL_BAND_LABELS[slot.band] || slot.band}`];
            if (!slot.covered) parts.push('uncovered');
            if (slot.commits) parts.push(`${slot.commits} ${slot.commits === 1 ? 'commit' : 'commits'}`);
            if (slot.pushes) parts.push(`${slot.pushes} ${slot.pushes === 1 ? 'push' : 'pushes'}`);
            if (slot.releases) parts.push(`${slot.releases} ${slot.releases === 1 ? 'release' : 'releases'}`);
            if (slot.waits) parts.push(`${slot.waits} ${slot.waits === 1 ? 'wait' : 'waits'}`);
            if (slot.errors) parts.push(`${slot.errors} ${slot.errors === 1 ? 'error' : 'errors'}`);
            return parts.join(' · ');
        };
        const repaint = () => {
            // Keep backing store and CSS width 1:1 at a multiple of 24 px (648 px desktop).
            const measured = canvas.clientWidth || canvas.width || SUN_ARC_DEFAULT_WIDTH;
            const width = sunArcBackingWidth(measured, SUN_ARC_DEFAULT_WIDTH);
            if (canvas.style) canvas.style.width = `${width}px`;
            drawSunArcRibbon(canvas, model, {
                width,
                height: SUN_ARC_HEIGHT,
                selectedHour: this._selectedHour,
                hoverHour,
            });
        };
        const selectHour = (hour) => {
            this._notifyHourSelected(hour, 'sun-arc');
            canvas.dataset.selectedHour = String(hour);
            readout.textContent = describeHour(hour);
            repaint();
            this._scrollToHour(hour, model.hours[hour]?.band || null);
        };
        this._hourSyncListeners.push((hour, source) => {
            if (source === 'sun-arc') return;
            canvas.dataset.selectedHour = String(hour);
            readout.textContent = describeHour(hour);
            repaint();
        });
        const hourFromEvent = (event) => {
            const rect = typeof canvas.getBoundingClientRect === 'function'
                ? canvas.getBoundingClientRect()
                : { left: 0, width: canvas.width || 648 };
            return sunArcHourFromOffset((Number(event?.clientX) || 0) - rect.left, rect.width || canvas.width || 648);
        };
        canvas.addEventListener('pointermove', (event) => {
            const next = hourFromEvent(event);
            if (next === hoverHour) return;
            hoverHour = next;
            readout.textContent = describeHour(next);
            repaint();
        });
        canvas.addEventListener('pointerleave', () => {
            hoverHour = null;
            readout.textContent = this._selectedHour !== null
                ? describeHour(this._selectedHour)
                : (model.hasCoverage ? 'Click an hour to jump' : 'Unrecorded hours shown as bare linen');
            repaint();
        });
        canvas.addEventListener('click', (event) => selectHour(hourFromEvent(event)));
        canvas.addEventListener('keydown', (event) => {
            const current = this._selectedHour ?? 12;
            if (event.key === 'ArrowRight') {
                event.preventDefault?.();
                selectHour((current + 1) % 24);
            } else if (event.key === 'ArrowLeft') {
                event.preventDefault?.();
                selectHour((current + 23) % 24);
            } else if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault?.();
                selectHour(current);
            }
        });
        repaint();

        return el('section', { className: 'chronicle__sun-arc', ariaLabel: '24-hour sun arc' }, [
            el('div', { className: 'chronicle__sun-arc-header' }, [
                el('span', { className: 'chronicle__sun-arc-title' }, '24H SUN ARC'),
                readout,
            ]),
            canvas,
            el('div', { className: 'chronicle__sun-arc-scale' }, [
                el('span', {}, '00'),
                el('span', {}, '06'),
                el('span', {}, '12'),
                el('span', {}, '18'),
                el('span', {}, '24'),
            ]),
        ]);
    }

    _render(events, summary, {
        newestFirst = false,
        totalCount = events.length,
        dateKey = chronicleDateKey(),
        onDateChange = null,
        spend = null,
        replayable = false,
        coverage = null,
        sky = null,
        loomEvents = events,
        solar = undefined,
    } = {}) {
        const isToday = dateKey === chronicleDateKey();
        const resolvedSolar = solar !== undefined ? solar : this.solarProvider?.(dateKey);
        this._hourSyncListeners = [];
        const dayEvents = Array.isArray(loomEvents) ? loomEvents : events;
        const sunArcModel = buildSunArcModel({
            dateKey,
            events: dayEvents,
            coverage,
            sky,
            solar: resolvedSolar,
        });
        const loomModel = weaveDay(dayEvents, coverage ?? null, sky ?? null, {
            dateKey,
            ...(isToday ? { endTs: Date.now() } : {}),
        });
        const hasRelease = Boolean(
            summary?.releases > 0
            || dayEvents.some(
                ev => String(ev?.kind || ev?.type || '').trim().toLowerCase() === CHRONICLE_RELEASE_KIND,
            ),
        );
        const illuminatorContext = {
            dateKey,
            summary,
            events: dayEvents,
            sky,
        };
        const illuminatorDrawer = el('section', {
            className: ['chronicle__illuminator', 'cv-frame', 'cv-frame--walnut'],
            ariaLabel: 'The Illuminated Chronicle studio',
        });
        illuminatorDrawer._illuminatorContext = illuminatorContext;
        illuminatorDrawer.hidden = !this._illuminatorOpen;
        this._illuminatorDrawerEl = illuminatorDrawer;
        if (this._illuminatorOpen) {
            replaceChildren(illuminatorDrawer, this._buildIlluminatorDrawerContent(illuminatorContext));
        }

        const onToggleIlluminator = (button) => {
            this._illuminatorOpen = !this._illuminatorOpen;
            button?.setAttribute?.('aria-expanded', String(this._illuminatorOpen));
            button?.classList?.toggle?.('chronicle__illuminate-button--active', this._illuminatorOpen);
            illuminatorDrawer.hidden = !this._illuminatorOpen;
            if (this._illuminatorOpen) {
                this._refreshIlluminatorDrawer();
                void this._loadIlluminatorDrawer(dateKey);
            } else {
                this._abortIlluminatorRequest();
            }
        };

        const nodes = [
            this._datePicker(dateKey, onDateChange, replayable, { hasRelease, onToggleIlluminator }),
            illuminatorDrawer,
            el('p', { className: 'chronicle__opening' }, openingLine(summary, isToday)),
            this._sunArcNode(sunArcModel),
            this._loomNode(loomModel, sunArcModel),
        ];

        nodes.push(el('div', { className: 'chronicle__ledger' }, [
            ledgerRow('COMMITS', summary.commits),
            ledgerRow('PUSHES', summary.pushes),
            ledgerRow('TURNS DONE', summary.completed),
            ledgerRow('WAITED ON YOU', summary.waits),
            ledgerRow('ERRORS', summary.errors),
            ledgerRow('RATE LIMITS', summary.rateLimits),
        ]));
        const milestones = buildChronicleDayMilestones(dayEvents, summary);
        if (milestones.length) {
            nodes.push(this._milestonesNode(milestones));
        }
        nodes.push(...projectSubtotalNodes(summary, dayEvents));

        nodes.push(...this._spendNodes(spend, dateKey));

        if (summary.longestWaitMs > 0) {
            nodes.push(el('p', { className: 'chronicle__note' },
                `Longest wait for you: ${duration(summary.longestWaitMs)}.`));
        }

        if (!events.length) {
            nodes.push(el('p', { className: 'chronicle__note' },
                isToday
                    ? 'The day book fills as agents work — it records only what happens while ClaudeVille is open.'
                    : 'Choose another date to continue browsing the retained Chronicle.'));
            return nodes;
        }

        // Newest first: the recap answers "what did I miss" before "how did the
        // day start", while same-minute bursts stay on one intelligible row,
        // grouped into diurnal chapters matching the Sun-Arc sky bands.
        const { chapters } = groupEventsIntoDiurnalChapters(events, {
            dateKey,
            solar: resolvedSolar,
            newestFirst,
            fold: true,
        });
        nodes.push(el('div', { className: 'chronicle__chapters' }, chapters.map(chapter => (
            el('section', {
                className: ['chronicle__chapter', `chronicle__chapter--${chapter.band}`],
                dataset: { chronicleBand: chapter.band },
            }, [
                el('div', { className: 'chronicle__chapter-header' }, [
                    el('span', { className: 'chronicle__chapter-title' }, chapter.label.toUpperCase()),
                    el('span', { className: 'chronicle__chapter-meta' },
                        `${chapter.count} ${chapter.count === 1 ? 'entry' : 'entries'}`),
                ]),
                el('ul', { className: 'chronicle__timeline' }, chapter.entries.map(row => {
                    const text = row.count > 1
                        ? `${row.label} ×${row.count}${row.project ? ` · ${row.project}` : ''}`
                        : eventText(row);
                    return el('li', {
                        className: `chronicle__entry chronicle__entry--${row.kind}`,
                        dataset: { chronicleHour: row.hour, chronicleBand: row.band },
                    }, [
                        el('span', { className: 'chronicle__time' }, clockTime(row.ts)),
                        el('span', { className: 'chronicle__glyph' }, row.glyph),
                        el('span', { className: 'chronicle__text' }, text),
                    ]);
                })),
            ])
        ))));
        const omitted = Math.max(0, totalCount - events.length);
        if (omitted > 0) {
            nodes.push(el('p', { className: 'chronicle__note' },
                `Showing the newest ${events.length} of ${totalCount} events.`));
        }

        return nodes;
    }

    _milestonesNode(milestones) {
        return el('section', { className: 'chronicle__milestones', ariaLabel: 'Day milestone seals' }, [
            el('div', { className: 'chronicle__milestones-heading' }, 'DAY SEALS'),
            el('ul', { className: 'chronicle__milestones-list' }, milestones.map(seal => {
                const img = el('img', { className: 'chronicle__milestone-seal' });
                img.setAttribute('src', seal.src);
                img.setAttribute('width', '48');
                img.setAttribute('height', '48');
                img.setAttribute('alt', '');
                img.setAttribute('aria-hidden', 'true');
                img.setAttribute('decoding', 'async');
                img.onerror = () => img.remove?.();
                return el('li', {
                    className: `chronicle__milestone chronicle__milestone--${seal.key}`,
                    title: seal.detail,
                }, [
                    img,
                    el('span', { className: 'chronicle__milestone-title' }, seal.title),
                ]);
            })),
        ]);
    }
}
