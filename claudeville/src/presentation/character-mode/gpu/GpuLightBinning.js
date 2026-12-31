import { finite } from '../../../domain/utils/ColorMath.js';

// Ambient sources currently use the registry default (0). Keeping attention
// in an explicit high band makes the operator signal stable if ambient source
// priorities grow later.
export const GPU_ATTENTION_LIGHT_PRIORITY = 1_000_000;

// PostFxFeed and the direct GPU renderer share this slot shape. Colors stay in
// 0-255 byte space until the renderer stages normalized uniforms; keeping the
// conversion here prevents a string-vs-channel contract drift from silently
// replacing authored light colors with a fallback.
export const GPU_LIGHT_COLOR_ENCODING = 'rgb-255';

export function setGpuLightColor(slot, rgb = []) {
    if (!slot || !Array.isArray(rgb) || rgb.length < 3) return slot;
    slot.r = Math.max(0, Math.min(255, finite(rgb[0], 255)));
    slot.g = Math.max(0, Math.min(255, finite(rgb[1], 255)));
    slot.b = Math.max(0, Math.min(255, finite(rgb[2], 255)));
    return slot;
}

export function gpuLightColorForShader(light = {}, fallback = [1, 0.78, 0.42], target = null) {
    const output = target || new Array(3);
    const r = Number(light?.r);
    const g = Number(light?.g);
    const b = Number(light?.b);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
        output[0] = fallback[0];
        output[1] = fallback[1];
        output[2] = fallback[2];
        return output;
    }
    output[0] = Math.max(0, Math.min(1, r / 255));
    output[1] = Math.max(0, Math.min(1, g / 255));
    output[2] = Math.max(0, Math.min(1, b / 255));
    return output;
}

// 3.1 — action-needed overlays are outside the exposure budget: the renderer
// asks this before applying the envelope's spill share to a light.
export function isAttentionLight(light) {
    return Boolean(light?.attention) || String(light?.id || '').startsWith('attention:')
        || light?.role === LIGHT_ROLE_CODES.attention;
}

// V5 / 2.1 — the role codes the resident loop reads (light record row 1 w),
// set on each feed slot by PostFxFeed.
export const LIGHT_ROLE_CODES = Object.freeze({ point: 0, aperture: 1, fixture: 2, attention: 3 });
// 2.4 — admission order by role: attention > aperture > fixture > point.
const LIGHT_ROLE_RANK = Object.freeze([3, 1, 2, 0]);

// NL-4 — a carried lantern ranks after every other light and holds no
// fixture reserve, so it never takes a slot or a tile from a street lamp, a
// window or an attention light.
function isCarriedLantern(light) {
    return String(light?.id || '').startsWith('carried-lantern:');
}

function lightRoleRank(light) {
    if (isAttentionLight(light)) return 0;
    if (isCarriedLantern(light)) return 4;
    const code = Math.round(finite(light?.role, LIGHT_ROLE_CODES.point));
    return LIGHT_ROLE_RANK[code] ?? 3;
}

// Admission order inside the attention role: the selected agent, then agents
// waiting on the operator, then errors, then quota. The feed carries the
// SignalLedger bucket in the id (`attention:<bucket>:<agentId>`).
const ATTENTION_BUCKET_RANK = Object.freeze({
    needsYou: 0, waiting: 0, waiting_on_user: 0,
    errors: 1, errored: 1,
    quota: 2, rate_limited: 2,
});
let _attentionFocusId = null;

/** Names the selected agent, whose attention light ranks before every other. */
export function setAttentionLightFocus(agentId = null) {
    _attentionFocusId = agentId == null ? null : String(agentId);
}

/** Current focused agent id for light-bin cache invalidation. */
export function getAttentionLightFocus() {
    return _attentionFocusId;
}

function attentionBucketRank(light) {
    const bucket = typeof light?.attention === 'string'
        ? light.attention
        : String(light?.id || '').split(':', 2)[1];
    return ATTENTION_BUCKET_RANK[bucket] ?? 3;
}

function attentionLightRank(light) {
    if (_attentionFocusId !== null) {
        const id = String(light?.id || '');
        const owner = id.indexOf(':', id.indexOf(':') + 1);
        if (owner > 0 && id.slice(owner + 1) === _attentionFocusId) return -1;
    }
    return attentionBucketRank(light);
}

function compareRankedLights(a, b) {
    return a.role - b.role
        || a.attention - b.attention
        || b.priority - a.priority
        || b.intensity - a.intensity
        || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

const hasLightPosition = (light) => Number.isFinite(Number(light?.x)) && Number.isFinite(Number(light?.y));

export function clampGpuLights(lights = [], limit = 16, hardLimit = limit, cache = null) {
    const cap = Math.max(0, Math.floor(finite(limit, 16)));
    const hardCap = Math.max(cap, Math.floor(finite(hardLimit, cap)));
    const source = lights || [];
    const ranked = cache?.ranked || [];
    let unchanged = Boolean(cache && cache.source === source && cache.sourceLength === source.length
        && cache.focus === _attentionFocusId);
    if (unchanged) {
        for (let index = 0; index < source.length; index++) {
            const light = source[index];
            const snapshot = cache.snapshots[index];
            // The order never reads a position, only whether there is one, so
            // a walking light keeps the ranking.
            if (!snapshot || snapshot.light !== light
                || snapshot.placed !== hasLightPosition(light)
                || snapshot.priority !== light?.priority || snapshot.intensity !== light?.intensity
                || snapshot.id !== light?.id || snapshot.attention !== light?.attention
                || snapshot.role !== light?.role) {
                unchanged = false;
                break;
            }
        }
    }
    if (!unchanged) {
        const entries = [];
        if (cache) cache.snapshots.length = source.length;
        for (let index = 0; index < source.length; index++) {
            const light = source[index];
            const placed = hasLightPosition(light);
            if (placed) {
                const role = lightRoleRank(light);
                entries.push({
                    light,
                    role,
                    attention: role === 0 ? attentionLightRank(light) : 0,
                    priority: finite(light.priority, 0),
                    intensity: finite(light.intensity, 1),
                    id: String(light.id || ''),
                });
            }
            if (cache) {
                const snapshot = cache.snapshots[index] || (cache.snapshots[index] = {});
                snapshot.light = light;
                snapshot.placed = placed;
                snapshot.priority = light?.priority;
                snapshot.intensity = light?.intensity;
                snapshot.id = light?.id;
                snapshot.attention = light?.attention;
                snapshot.role = light?.role;
            }
        }
        entries.sort(compareRankedLights);
        ranked.length = entries.length;
        for (let index = 0; index < entries.length; index++) ranked[index] = entries[index].light;
        if (cache) {
            cache.source = source;
            cache.sourceLength = source.length;
            cache.focus = _attentionFocusId;
        }
    }
    let protectedCount = 0;
    while (protectedCount < ranked.length && isAttentionLight(ranked[protectedCount])) protectedCount++;
    const nonAttentionCount = ranked.length - protectedCount;
    const targetCount = Math.min(ranked.length, hardCap, Math.max(cap, protectedCount));
    // When an attention storm alone fills hardCap, keep room for non-attention
    // lights (apertures, fixtures, points) up to cap minus the attention cap so
    // street lamps and windows still reach binGpuLights alongside priority alerts.
    if (protectedCount > 0 && nonAttentionCount > 0 && cap > 0 && protectedCount >= targetCount && ranked.length > targetCount) {
        const reservedAttention = Math.min(protectedCount, attentionLightCap(cap), targetCount);
        const nonAttentionSlots = Math.min(nonAttentionCount, Math.max(0, Math.min(cap, targetCount) - reservedAttention));
        const attentionSlots = Math.min(protectedCount, targetCount - nonAttentionSlots);
        const total = attentionSlots + nonAttentionSlots;
        if (!cache) {
            return [
                ...ranked.slice(0, attentionSlots),
                ...ranked.slice(protectedCount, protectedCount + nonAttentionSlots),
            ];
        }
        const admitted = cache.admitted;
        admitted.length = total;
        for (let index = 0; index < attentionSlots; index++) admitted[index] = ranked[index];
        for (let index = 0; index < nonAttentionSlots; index++) admitted[attentionSlots + index] = ranked[protectedCount + index];
        return admitted;
    }
    if (!cache) return ranked.slice(0, targetCount);
    const admitted = cache.admitted;
    admitted.length = targetCount;
    for (let index = 0; index < targetCount; index++) admitted[index] = ranked[index];
    return admitted;
}

// 2.4 — the resident light list: up to MAX_LIGHT_RECORDS admitted lights in
// an RGBA32F texture (unit 9) of LIGHT_RECORD_ROWS rows x 256 texels; light i
// is column i: row 0 (foot x, foot y, ground radius, intensity), row 1
// (emitter height, face normal nx, ng, role code), row 2 (shader rgb,
// envelope share), row 3 (owner slot, landmark id, LIGHT_RECORD_FLAGS,
// column reach). The R16UI tile index (unit 10) holds, per 64x64 backing-px
// tile (tx, ty), the union count, packed indices and receiver masks.
// CPU admission retains one word per index. GpuFrameState packs the upload.
export const MAX_LIGHT_RECORDS = 256;
export const LIGHT_RECORD_ROWS = 4;
export const LIGHT_TILE_PX = 64;
// NE P2.6 — raised 16 -> 24 for the wider deep-night pools (reach 1.5x).
export const LIGHT_TILE_SLOTS = 24;
export const LIGHT_TILE_STRIDE = LIGHT_TILE_SLOTS + 1;
export const LIGHT_RECORD_FLAGS = Object.freeze({
    // 3.2 — lays its hue on wet ground (the first `wetReflectionCount`
    // admitted non-attention lights).
    wetReflection: 1,
    // 2.9 — lays a broken column on the water in front of its foot
    // (apertures and fixtures; never attention or omni effect lights).
    waterColumn: 2,
    // 2.9 — lights nothing but its column (the Lighthouse lamp).
    waterOnly: 4,
    // GW-2 — lays its mirror column on wet paving and puddles (every
    // admitted fixed light at FULL with look `gw2` on, never a carried
    // lantern or an attention light; GpuFrameState.resolveLights).
    groundMirror: 8,
});
// 2.6 / 3.5 — fire-breath factor packed into bits 8..19 of row-3 flags
// (0 = steady / 1.0, 1..4094 = breath / 4095) so palette-ramp course
// selection reads the steady unbreathed intensity instead of strobing across
// step(0.14) / step(0.45) on 140 ms fire-breath beats.
export const LIGHT_BREATH_SHIFT = 8;
export const LIGHT_BREATH_MASK = 0xfff;
export const LIGHT_BREATH_SCALE = 4095;
// 2.9 — a column runs this many ground radii toward the camera from the foot.
export const WATER_COLUMN_REACH = 1.8;
// The tallest body (hat included) above its foot, in world px.
const LIGHT_BODY_REACH_UP = 96;
// A body takes one falloff from its foot, so its art below that foot (the
// feet and hem under the placement point) lights with it: the rect's ground
// reach below the foot carries this much more for them, in world px. Every
// other upright record's art below its foot is its own ground there.
const LIGHT_BODY_REACH_DOWN = 8;

/** 2.9 — does this admitted light lay a water column? */
export function lightLaysColumn(light) {
    if (isAttentionLight(light)) return false;
    const role = Math.round(finite(light?.role, LIGHT_ROLE_CODES.point));
    return role === LIGHT_ROLE_CODES.aperture || role === LIGHT_ROLE_CODES.fixture;
}

/**
 * The world rect `{ x0, y0, x1, y1 }` holding every art pixel SCENE_FRAGMENT
 * can light from `light` (a feed slot: footX/footY, radiusWorld, height,
 * waterOnly, columnReach). A conservative superset of the loop's tests, so
 * binning by it never changes a lit pixel: the reach in iso ground space
 * (`sqrt(r^2 + max(0, h - 24)^2)`, 1.25x for a body's axis, plus its 10 px
 * half-width), a receiver's ground point up to half a reach behind the foot
 * and its pixel up to `h + 24 + reach` above that point (a wall), or a body's
 * height; below the foot, half a reach on the ground, 1.3 radii of wet
 * reflection (`wet`) and the water column (WATER_COLUMN_REACH x radius x
 * columnReach; a water-only lamp's column starts at its mirror point, its
 * height below the foot; dashes at most 2 + floor(r/32) texels either side
 * plus a hashed end, the row wobble and a flight frame's covered cell).
 */
function lightReachRect(light, { wet = false } = {}, out = {}) {
    const x = finite(light?.footX);
    const y = finite(light?.footY);
    const radius = Math.max(1, finite(light?.radiusWorld, 64));
    const height = Math.max(0, finite(light?.height, 0));
    const column = lightLaysColumn(light) || light?.waterOnly === true;
    const columnDown = column ? WATER_COLUMN_REACH * radius * Math.max(1, finite(light?.columnReach, 1)) : 0;
    if (light?.waterOnly === true) {
        const columnHalf = 7 + Math.floor(radius / 32);
        out.x0 = x - columnHalf;
        out.x1 = x + columnHalf;
        out.y0 = y + height - 2;
        out.y1 = y + height + columnDown + 2;
        return out;
    }
    const reach = Math.hypot(radius, Math.max(0, height - 24));
    const body = reach * 1.25;
    out.x0 = x - body - 12;
    out.x1 = x + body + 12;
    out.y0 = y - body * 0.5 - Math.max(height + 24 + reach, LIGHT_BODY_REACH_UP);
    out.y1 = y + Math.max(body * 0.5 + LIGHT_BODY_REACH_DOWN, wet && !isAttentionLight(light) ? radius * 1.3 : 0, columnDown) + 1;
    return out;
}

export function createLightBinScratch() {
    return {
        admitted: [],
        counts: new Uint8Array(0),
        index: new Uint16Array(0),
        tilesX: 0,
        tilesY: 0,
        rect: {},
        visible: 0,
        culled: 0,
        tileFull: 0,
        overCap: 0,
        maxPerTile: 0,
        // Each ranked light's tile span (LIGHT_SPAN_STRIDE), this call's and
        // the one the index was built from.
        spans: new Int32Array(0),
        builtSpans: new Int32Array(0),
        builtCount: -1,
        builtLimit: -1,
        builds: 0,
        slots: [],
        attentionCounts: new Uint8Array(0),
        attentionQueue: [],
    };
}

// An outage can put a light under hundreds of agents. At most this many burn
// (48 at FULL's 128, 32 at REDUCED's 64, 16 at MINIMAL's 24), and at most
// ATTENTION_TILE_SLOTS reach one tile, so a crowd cannot take the lamps' and
// windows' slots. Only the light is dropped: marks, plates, sounds and counts
// never pass through here.
export const ATTENTION_LIGHT_CAP = 48;
const ATTENTION_LIGHT_FLOOR = 16;
export const ATTENTION_TILE_SLOTS = LIGHT_TILE_SLOTS / 2;

export function attentionLightCap(limit) {
    return Math.min(ATTENTION_LIGHT_CAP, Math.max(ATTENTION_LIGHT_FLOOR, Math.floor(finite(limit) / 2)));
}

// Ranked-light span: kind, tx0, ty0, tx1, ty1. In whole tiles, so a light that
// walks inside its tiles leaves the built index as it is.
const LIGHT_SPAN_STRIDE = 5;
const LIGHT_SPAN = Object.freeze({ culled: 0, light: 1, fixture: 2, attention: 3, attentionOverCap: 4, attentionTileFull: 5 });

// T4 / NE P2.6 — the night's fixtures (street lamps, braziers, watchfires)
// keep up to this many slots, at most half the count, ahead of apertures and
// attention lights: at MINIMAL (24) half-cap still holds 12, while REDUCED
// (64) and FULL (128) hold up to 24 for the wider lamp network.
export const FIXTURE_LIGHT_RESERVE = 24;

function isFixtureLight(light) {
    return !isAttentionLight(light) && !isCarriedLantern(light)
        && Math.round(finite(light?.role, LIGHT_ROLE_CODES.point)) === LIGHT_ROLE_CODES.fixture;
}

/**
 * 2.4 — admission by binning. Walks `ranked` (clampGpuLights order) and
 * admits a light while the count allows (`cap`; attention lights by their
 * own `attentionLightCap`, selected and waiting agents first, then nearest;
 * T4: min(FIXTURE_LIGHT_RESERVE, cap / 2, visible fixtures) of the count is
 * held for fixtures, which apertures and points cannot take and attention
 * lights cannot crowd out) and
 * every LIGHT_TILE_PX tile its reach rect covers on the `width x height`
 * backing store has a free slot (LIGHT_TILE_SLOTS). A light whose rect misses
 * the backing store is culled (it lights no visible pixel). The camera is the
 * scene pass's `u_camera` triple: backing px = (world + camera) x scale.
 * Fills `scratch` (createLightBinScratch): `admitted`, the tile `index`
 * (Uint16Array, tilesX * LIGHT_TILE_STRIDE x tilesY) and the counters
 * `visible` (offered and on screen), `culled`, `tileFull`, `overCap`,
 * `maxPerTile`. The clustered and the flat walk both read this one list, so
 * the admitted set never depends on the walk. A call whose lights cover the
 * tiles of the last build keeps that index (`builds` counts the rebuilds).
 */
export function binGpuLights(ranked = [], {
    cap = 0, cameraX = 0, cameraY = 0, scale = 1, width = 0, height = 0, wet = false,
} = {}, scratch = createLightBinScratch()) {
    const tilesX = Math.max(1, Math.ceil(Math.max(1, finite(width)) / LIGHT_TILE_PX));
    const tilesY = Math.max(1, Math.ceil(Math.max(1, finite(height)) / LIGHT_TILE_PX));
    const tiles = tilesX * tilesY;
    const limit = Math.max(0, Math.floor(finite(cap)));
    const s = Math.max(1e-6, finite(scale, 1));
    const w = finite(width);
    const h = finite(height);
    const rect = scratch.rect;
    const spanLength = ranked.length * LIGHT_SPAN_STRIDE;
    if (scratch.spans.length < spanLength) {
        scratch.spans = new Int32Array(spanLength);
        scratch.builtSpans = new Int32Array(spanLength);
        scratch.builtCount = -1;
    }
    const spans = scratch.spans;
    const queue = scratch.attentionQueue;
    let queued = 0;
    let fixtureReserve = 0;
    const reserveCap = Math.min(FIXTURE_LIGHT_RESERVE, Math.floor(limit / 2));
    for (let n = 0; n < ranked.length; n++) {
        const light = ranked[n];
        const span = n * LIGHT_SPAN_STRIDE;
        spans.fill(0, span, span + LIGHT_SPAN_STRIDE);
        if (!Number.isFinite(light?.footX) || !Number.isFinite(light?.footY)) continue;
        lightReachRect(light, { wet }, rect);
        // One world px (an art cell's centre) plus two backing px of margin.
        const sx0 = (rect.x0 - 1 + cameraX) * s - 2;
        const sx1 = (rect.x1 + 1 + cameraX) * s + 2;
        const sy0 = (rect.y0 - 1 + cameraY) * s - 2;
        const sy1 = (rect.y1 + 1 + cameraY) * s + 2;
        if (sx1 < 0 || sy1 < 0 || sx0 >= w || sy0 >= h) continue;
        const attention = isAttentionLight(light);
        spans[span + 1] = Math.max(0, Math.floor(sx0 / LIGHT_TILE_PX));
        spans[span + 2] = Math.max(0, Math.floor(sy0 / LIGHT_TILE_PX));
        spans[span + 3] = Math.min(tilesX - 1, Math.floor(sx1 / LIGHT_TILE_PX));
        spans[span + 4] = Math.min(tilesY - 1, Math.floor(sy1 / LIGHT_TILE_PX));
        if (attention) {
            spans[span] = LIGHT_SPAN.attentionOverCap;
            const entry = queue[queued] || (queue[queued] = {});
            queued++;
            entry.rank = n;
            // The focused agent always ranks ahead of every bucket (-1), while
            // non-focused agents rank strictly by bucket and screen distance.
            entry.bucket = attentionLightRank(light);
            // Whole tiles, so two walkers at the edge of the cap do not trade
            // places on every step.
            entry.distance = Math.round(Math.hypot(
                (light.footX + cameraX) * s - w / 2,
                (light.footY + cameraY) * s - h / 2,
            ) / LIGHT_TILE_PX);
        } else if (isFixtureLight(light)) {
            spans[span] = LIGHT_SPAN.fixture;
            if (fixtureReserve < reserveCap) fixtureReserve++;
        } else {
            spans[span] = LIGHT_SPAN.light;
        }
    }
    queue.length = queued;
    if (queued) chooseAttentionLights(scratch, attentionLightCap(limit), tilesX, tiles);

    const admitted = scratch.admitted;
    let same = scratch.builtCount === ranked.length && scratch.builtLimit === limit
        && scratch.tilesX === tilesX && scratch.tilesY === tilesY;
    for (let i = 0; same && i < spanLength; i++) same = spans[i] === scratch.builtSpans[i];
    if (same) {
        for (let slot = 0; slot < admitted.length; slot++) admitted[slot] = ranked[scratch.slots[slot]];
        return scratch;
    }
    scratch.spans = scratch.builtSpans;
    scratch.builtSpans = spans;
    scratch.builtCount = ranked.length;
    scratch.builtLimit = limit;
    scratch.builds++;

    if (scratch.counts.length !== tiles) {
        scratch.counts = new Uint8Array(tiles);
        scratch.index = new Uint16Array(tiles * LIGHT_TILE_STRIDE);
    } else {
        scratch.counts.fill(0);
    }
    scratch.tilesX = tilesX;
    scratch.tilesY = tilesY;
    const counts = scratch.counts;
    const index = scratch.index;
    admitted.length = 0;
    scratch.slots.length = 0;
    scratch.visible = 0;
    scratch.culled = 0;
    scratch.tileFull = 0;
    scratch.overCap = 0;
    scratch.maxPerTile = 0;
    let fixturesAdmitted = 0;
    for (let n = 0; n < ranked.length; n++) {
        const span = n * LIGHT_SPAN_STRIDE;
        const kind = spans[span];
        if (kind === LIGHT_SPAN.culled) {
            scratch.culled++;
            continue;
        }
        scratch.visible++;
        if (kind === LIGHT_SPAN.attentionTileFull) {
            scratch.tileFull++;
            continue;
        }
        const fixture = kind === LIGHT_SPAN.fixture;
        const heldForFixtures = Math.max(0, fixtureReserve - fixturesAdmitted);
        const overCap = kind === LIGHT_SPAN.attention ? false
            : kind === LIGHT_SPAN.attentionOverCap ? true
                : fixture ? admitted.length >= limit && fixturesAdmitted >= fixtureReserve
                    : admitted.length >= limit - heldForFixtures;
        if (admitted.length >= MAX_LIGHT_RECORDS || overCap) {
            scratch.overCap++;
            continue;
        }
        if (!spanHasRoom(counts, spans, span, tilesX, LIGHT_TILE_SLOTS)) {
            scratch.tileFull++;
            continue;
        }
        const slot = admitted.length;
        for (let ty = spans[span + 2]; ty <= spans[span + 4]; ty++) {
            for (let tx = spans[span + 1]; tx <= spans[span + 3]; tx++) {
                const tile = ty * tilesX + tx;
                const count = counts[tile];
                index[tile * LIGHT_TILE_STRIDE + 1 + count] = slot;
                counts[tile] = count + 1;
                if (count + 1 > scratch.maxPerTile) scratch.maxPerTile = count + 1;
            }
        }
        admitted.push(ranked[n]);
        scratch.slots.push(n);
        if (fixture) fixturesAdmitted++;
    }
    for (let tile = 0; tile < tiles; tile++) index[tile * LIGHT_TILE_STRIDE] = counts[tile];
    return scratch;
}

function spanHasRoom(counts, spans, span, tilesX, slots) {
    for (let ty = spans[span + 2]; ty <= spans[span + 4]; ty++) {
        for (let tx = spans[span + 1]; tx <= spans[span + 3]; tx++) {
            if (counts[ty * tilesX + tx] >= slots) return false;
        }
    }
    return true;
}

// Marks which queued attention lights burn: by bucket, then nearest the view
// centre, while the count and their share of every tile they reach allow.
function chooseAttentionLights(scratch, cap, tilesX, tiles) {
    const { spans, attentionQueue: queue } = scratch;
    if (scratch.attentionCounts.length !== tiles) scratch.attentionCounts = new Uint8Array(tiles);
    else scratch.attentionCounts.fill(0);
    const counts = scratch.attentionCounts;
    queue.sort((a, b) => a.bucket - b.bucket || a.distance - b.distance || a.rank - b.rank);
    let burning = 0;
    for (const { rank } of queue) {
        if (burning >= cap) break;
        const span = rank * LIGHT_SPAN_STRIDE;
        if (!spanHasRoom(counts, spans, span, tilesX, ATTENTION_TILE_SLOTS)) {
            spans[span] = LIGHT_SPAN.attentionTileFull;
            continue;
        }
        for (let ty = spans[span + 2]; ty <= spans[span + 4]; ty++) {
            for (let tx = spans[span + 1]; tx <= spans[span + 3]; tx++) counts[ty * tilesX + tx]++;
        }
        spans[span] = LIGHT_SPAN.attention;
        burning++;
    }
}

/**
 * Local point lights are a darkness response, not a second daytime sun. This
 * stays the *admission gate* only: 3.1's source-energy envelope owns how much
 * energy an admitted light, its core, and its bloom may spend, so nothing
 * multiplies this scalar into brightness any more.
 */
export function localLightPhaseForLighting(lighting = {}) {
    const ambient = Math.max(0, Math.min(1, finite(lighting?.ambientLight, 1)));
    const beacon = Math.max(0, Math.min(1, finite(lighting?.beaconIntensity, 0)));
    return Math.max(1 - ambient, beacon);
}
