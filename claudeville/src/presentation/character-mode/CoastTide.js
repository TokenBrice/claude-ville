import { releaseReplacedCoastLayers } from './CoastMood.js';
import { TIDE, hash2, SAND, bayer } from './SeaContract.js';

// ---------------------------------------------------------------------------
// W6.3 (spec 04 §5.6) — the real lunar tide's two coast effects, as runtime
// overlays over the one coast bake: no new bake pass, no overlay state in the
// coast artifact (it keeps only the bake's small `tideCourse` sample of the
// quay courses), and nothing at all while the tide is level. `atmosphere.lunarTide`
// (AtmosphereState) carries `level` (L, −2 … +2) and `sandbarExposed`
// (h ≤ −0.92).
//
// Quay wet course: `clamp(1 − L, 0, 3)` dark wet-stone rows on the quay faces
// (bank zones 2 dressed ashlar, 3 Harbor piles, 4 the Forge quay) above the
// waterline, where that water is the tide's (the sea and the Harbor: a
// depth cap above the lagoon's; never a river or a lagoon). The bake's own
// tideline row (foot.y − 1) is the level course (L = 0: one row), so the
// overlay paints only what the tide changes: at low water the rows it adds
// above that course (L = −1: one, L = −2: two), and at high water (L ≥ 1:
// none) the baked course itself, repainted with the dry face texel the bake
// laid directly above it (foot.y − 2). The waterline is the contact foot the
// bake encoded into the resident water field (`cycleOffset` 33 … 112, one
// base-three digit a texel: 1 = the first water row under a face), which the
// artifact already carries.
//
// Sandbar: one authored spit, the tombolo that joins the World Ash islet to
// the mainland across the shallow channel south of it, east of the mossy
// boulder baked on the mainland tongue, drawn only while the sandbar is
// exposed, on the sand and tideline ramps, every texel opaque, and only over
// open water: never a cell the terrain bake covered (`coast.covered`: a
// boulder, dock or foundation baked over the water) and never inside its
// `keepClear` boxes.

const TIDE_MAX_WET_ROWS = 3;

const TIDE_LAYER_CHUNK_PX = 192;
const NO_TIDE_LAYERS = Object.freeze([]);

/** The quay wet course in rows for a tide level: clamp(1 − L, 0, 3). */
export function tideWetCourseRows(level) {
    const L = Math.max(-2, Math.min(2, Math.round(Number(level) || 0)));
    return Math.max(0, Math.min(TIDE_MAX_WET_ROWS, 1 - L));
}

const TIDELINE_KEYS = new Set(TIDE.map(([r, g, b]) => (r << 16) | (g << 8) | b));

// The authored spit, world px: a centre line from the mainland shore (south,
// rooted on its beach) to the islet's sand (north) across the open channel
// east of the mossy boulder (scenery DISTRICT_PROPS `veg.boulder.mossy.large`
// at tile 22, 10: world (384, 512), a 64 px sprite anchored at [32, 40]),
// its half-width wide at both roots and pinched at the waist. `keepClear`
// lists world boxes no sandbar texel may enter: that boulder's whole sprite
// box, so the bar can never lie on the rock whatever the bake covered.
export const WORLD_ASH_SANDBAR = Object.freeze({
    points: Object.freeze([
        Object.freeze([427, 522]),
        Object.freeze([431, 509]),
        Object.freeze([431, 497]),
        Object.freeze([435, 485]),
        Object.freeze([441, 471]),
    ]),
    rootHalfWidth: 7,
    waistHalfWidth: 4,
    // A slow swell in the half-width along the spit (texels), so its flanks
    // bulge and pinch like a drift bar rather than run ruler-straight.
    swell: 1,
    minWaterSd: 0.02,
    keepClear: Object.freeze([
        Object.freeze({ x0: 352, y0: 472, x1: 416, y1: 536 }),
    ]),
});

function sandbarDistance(x, y, points) {
    let best = Infinity;
    let bestT = 0;
    let length = 0;
    const segments = [];
    for (let k = 1; k < points.length; k++) {
        const [ax, ay] = points[k - 1];
        const [bx, by] = points[k];
        const len = Math.hypot(bx - ax, by - ay);
        segments.push({ ax, ay, dx: bx - ax, dy: by - ay, len, from: length });
        length += len;
    }
    for (const seg of segments) {
        const t = Math.max(0, Math.min(1, ((x - seg.ax) * seg.dx + (y - seg.ay) * seg.dy) / (seg.len * seg.len || 1)));
        const d = Math.hypot(x - (seg.ax + seg.dx * t), y - (seg.ay + seg.dy * t));
        if (d < best) {
            best = d;
            bestT = (seg.from + seg.len * t) / (length || 1);
        }
    }
    return { d: best, t: bestT };
}

/**
 * The sandbar's texels, `{ x, y, rgb }`, every one opaque and on the sand or
 * tideline ramp: SAND[1] body, a SAND[2] crest down the centre (solid, then
 * an ordered-dither seam), a SAND[0] rim, and on the south-facing lip a wet
 * tideline fleck.
 * `isWaterAt(x, y)` keeps it on the channel's open water; the shape's
 * `keepClear` boxes are never painted. Pure.
 */
export function worldAshSandbarTexels(isWaterAt = () => true, shape = WORLD_ASH_SANDBAR) {
    const { points, rootHalfWidth, waistHalfWidth } = shape;
    const keepClear = shape.keepClear || NO_TIDE_LAYERS;
    const cleared = (x, y) => keepClear.some(box => x >= box.x0 && x < box.x1 && y >= box.y0 && y < box.y1);
    const swell = Number(shape.swell) || 0;
    const halfWidthAt = t => waistHalfWidth + (rootHalfWidth - waistHalfWidth) * Math.pow(Math.abs(2 * t - 1), 1.5)
        + swell * Math.sin(t * Math.PI * 3 + 0.7) * Math.sin(t * Math.PI);
    const xs = points.map(p => p[0]);
    const ys = points.map(p => p[1]);
    const x0 = Math.floor(Math.min(...xs) - rootHalfWidth - 1);
    const x1 = Math.ceil(Math.max(...xs) + rootHalfWidth + 1);
    const y0 = Math.floor(Math.min(...ys) - rootHalfWidth - 1);
    const y1 = Math.ceil(Math.max(...ys) + rootHalfWidth + 1);
    const inside = (x, y) => {
        const { d, t } = sandbarDistance(x + 0.5, y + 0.5, points);
        const edge = halfWidthAt(t) + (hash2(x >> 1, y >> 1, 983) - 0.5) * (swell ? 1.8 : 1.2);
        return d <= edge ? { d, edge } : null;
    };
    const out = [];
    for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
            const hit = inside(x, y);
            if (!hit || cleared(x, y) || !isWaterAt(x, y)) continue;
            let rgb = SAND[1];
            if (!inside(x, y + 1)) rgb = hash2(x, y, 989) < 0.4 ? TIDE[2] : SAND[0];
            else if (hit.d >= hit.edge - 1) rgb = SAND[0];
            else if (hit.d <= hit.edge * 0.3 || (hit.d <= hit.edge * 0.5 && bayer(x, y) < 0.5)) rgb = SAND[2];
            out.push({ x, y, rgb });
        }
    }
    return out;
}

// True where the terrain bake covered the coast lattice cell under world
// texel (x, y) with a structure or a baked prop (a boulder, dock, pier deck
// or foundation laid over the water: `coast.covered`).
function coastCellCovered(coast, x, y) {
    const covered = coast?.covered;
    if (!covered) return false;
    const c = (x - coast.x) >> 1;
    const r = (y - coast.y) >> 1;
    if (c < 0 || r < 0 || c >= coast.cols || r >= coast.rows) return false;
    return covered[r * coast.cols + c] === 1;
}

function tideLayerCanvas(texels) {
    if (!texels.length || typeof document === 'undefined') return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const t of texels) {
        x0 = Math.min(x0, t.x); y0 = Math.min(y0, t.y);
        x1 = Math.max(x1, t.x); y1 = Math.max(y1, t.y);
    }
    const width = x1 - x0 + 1;
    const height = y1 - y0 + 1;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    const image = ctx.createImageData(width, height);
    for (const t of texels) {
        const o = ((t.y - y0) * width + (t.x - x0)) * 4;
        image.data[o] = t.rgb[0];
        image.data[o + 1] = t.rgb[1];
        image.data[o + 2] = t.rgb[2];
        image.data[o + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
    return { canvas, x: x0, y: y0, width, height };
}

function chunkTexels(texels) {
    const chunks = new Map();
    for (const t of texels) {
        const key = `${Math.floor(t.x / TIDE_LAYER_CHUNK_PX)},${Math.floor(t.y / TIDE_LAYER_CHUNK_PX)}`;
        if (!chunks.has(key)) chunks.set(key, []);
        chunks.get(key).push(t);
    }
    return [...chunks.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

// Only the bake knows how to locate and sample a quay face. Bind those
// operations once so the live overlay never imports the terrain baker.
export function createCoastTide({ quayDryStoneRgb, quayWaterlineFeet, TIDE_COURSE_STRIDE, TIDE_BAKED_WET_ROWS }) {
    /**
     * The quay-course texels a tide level changes over the bake: `{ x, y, rgb }`.
     * Low water (L < 0) adds rows TIDE_BAKED_WET_ROWS + 1 … `tideWetCourseRows`
     * above each foot on the tideline ramp's two wet-stone stops; high water
     * (L ≥ 1) repaints the baked wet course (foot.y − 1) with the dry face texel
     * directly above it (foot.y − 2), so no wet row shows; level water (L = 0)
     * changes nothing. With the bake's `course` sample (`sampleTideCourse`) the
     * dry texel is the baked one, and a foot whose wet course a structure or
     * prop covers (its sampled course off the tideline ramp: a Forge stair, a
     * pier deck, a baked boulder) is left alone at every level; without it the
     * dry texel is recomputed (`quayDryStoneRgb`). Pure.
     */
    function quayWetCourseTexels(feet, level, { field = null, course = null } = {}) {
        const L = Math.max(-2, Math.min(2, Math.round(Number(level) || 0)));
        const out = [];
        if (L === 0 || !Array.isArray(feet)) return out;
        const sampled = course instanceof Uint8Array && course.length === feet.length * TIDE_COURSE_STRIDE ? course : null;
        const intact = i => {
            if (!sampled) return true;
            const o = i * TIDE_COURSE_STRIDE + 3;
            return TIDELINE_KEYS.has((sampled[o] << 16) | (sampled[o + 1] << 8) | sampled[o + 2]);
        };
        if (L > 0) {
            for (let i = 0; i < feet.length; i++) {
                if (!intact(i)) continue;
                const foot = feet[i];
                const o = i * TIDE_COURSE_STRIDE;
                const rgb = sampled ? [sampled[o], sampled[o + 1], sampled[o + 2]] : quayDryStoneRgb(foot, field);
                out.push({ x: foot.x, y: foot.y - TIDE_BAKED_WET_ROWS, rgb, dry: true });
            }
            return out;
        }
        const rows = tideWetCourseRows(L);
        for (let i = 0; i < feet.length; i++) {
            if (!intact(i)) continue;
            const foot = feet[i];
            for (let k = TIDE_BAKED_WET_ROWS + 1; k <= rows; k++) {
                const y = foot.y - k;
                out.push({ x: foot.x, y, rgb: TIDE[hash2(foot.x, y, 977) < 0.35 ? 0 : 1] });
            }
        }
        return out;
    }

    /**
     * The texels the tide adds this frame: `{ wet, sandbar }` (arrays of
     * `{ x, y, rgb }`). Both empty — and nothing read or allocated past the
     * test — while the tide is level (L = 0, sandbar shut) or the coast has not
     * baked.
     */
    function tideOverlayTexels(renderer, tide) {
        const level = Math.max(-2, Math.min(2, Math.round(Number(tide?.level) || 0)));
        const sandbar = tide?.sandbarExposed === true;
        if (level === 0 && !sandbar) return { wet: NO_TIDE_LAYERS, sandbar: NO_TIDE_LAYERS };
        const bake = renderer?._coastBake;
        const field = renderer?._coastField;
        if (!bake?.waterFields || !field?.bankZone) return { wet: NO_TIDE_LAYERS, sandbar: NO_TIDE_LAYERS };
        const feet = level === 0 ? NO_TIDE_LAYERS : quayWaterlineFeet(bake.waterFields, field.bankZone, { caps: field.caps || null });
        const minSd = WORLD_ASH_SANDBAR.minWaterSd;
        const coast = bake.coast;
        return {
            wet: quayWetCourseTexels(feet, level, { field, course: bake.tideCourse ?? null }),
            sandbar: sandbar && typeof field.signedDistanceAtWorld === 'function'
                ? worldAshSandbarTexels((x, y) => field.signedDistanceAtWorld(x + 0.5, y + 0.5) > minSd && !coastCellCovered(coast, x, y))
                : NO_TIDE_LAYERS,
        };
    }

    /**
     * The tide's overlay layers for this frame, world px, cached on the renderer
     * per (water-field bake, level, sandbar): `{ id, kind: 'wet' | 'sandbar',
     * material, canvas, x, y, width, height, textureKey }`, the wet course split
     * into TIDE_LAYER_CHUNK_PX chunks so each culls on its own. The shared empty
     * array while the tide is level.
     */
    function tideOverlayLayers(renderer, tide) {
        const level = Math.max(-2, Math.min(2, Math.round(Number(tide?.level) || 0)));
        const sandbar = tide?.sandbarExposed === true;
        if (level === 0 && !sandbar) return NO_TIDE_LAYERS;
        const revision = renderer?._coastBake?.waterFields?.revision;
        if (!revision) return NO_TIDE_LAYERS;
        const key = `${revision}|L${level}|S${sandbar ? 1 : 0}`;
        if (renderer._tideOverlay?.key === key) return renderer._tideOverlay.layers;
        const texels = tideOverlayTexels(renderer, { level, sandbarExposed: sandbar });
        const layers = [];
        for (const [chunk, group] of chunkTexels(texels.wet)) {
            const layer = tideLayerCanvas(group);
            if (layer) layers.push({ ...layer, id: `tide-wet:${chunk}`, kind: 'wet', material: 'stone', textureKey: `tide-wet:${key}:${chunk}` });
        }
        const bar = tideLayerCanvas(texels.sandbar);
        if (bar) layers.push({ ...bar, id: 'tide-sandbar', kind: 'sandbar', material: 'earth', textureKey: `tide-sandbar:${key}` });
        releaseReplacedCoastLayers({ _tideOverlay: renderer._tideOverlay });
        renderer._tideOverlay = { key, layers: Object.freeze(layers) };
        return renderer._tideOverlay.layers;
    }

    return { quayWetCourseTexels, tideOverlayTexels, tideOverlayLayers };
}
