import { rgbLuma } from '../../domain/utils/ColorMath.js';
import { releaseCanvasBackingStore } from './CanvasBudget.js';
import * as CanvasGrade from './CanvasGrade.js';
import {
    SEA_FRESNEL_Y, seaFresnelGate, SEA_FRESNEL_WEIGHT, SEA_FRESNEL_FAR, SEA_FRESNEL_BANDS, SEA_FRESNEL_REACH,
    SEA_FRESNEL_SEAM,
} from './GradeEvaluator.js';
import { liquidPrecipitation } from './GroundState.js';
import { lookStrength } from './LookStrengths.js';
import {
    hexRgb, bayer, COAST_FIELD_FLAGS, seaBandBend, COAST_WATER_STOPS, FOAM, FOAM_CREST, COAST_SLICE_MS, CLASS_WATER,
    CLASS_FOAM, CLASS_NONE, openSeaStopAt, openSeaDepthAt, STOP_LUMA, CLASS_WET,
} from './SeaContract.js';
import { seaSunLift } from './gpu/GpuFrameState.js';
import { SEA_SUN_LIFT_FLOOR } from './gpu/GpuWorldPolicy.js';

// Grade night weight below which water keeps its day mood (see waterMoodFor).
const WATER_NIGHT_FLOOR = 0.15;
// E2-01 — the sky on the sea. At the working zoom the sky is off-frame and
// the sea, half the frame, stands in for it: graded water takes
// WATER_SKY_WEIGHT of the grade's own sky-horizon colour (warm at golden
// hour, violet at the blue hour, the pewter of an overcast), plus
// WATER_SKY_COVER x the cloud cover and WATER_SKY_FOG x the fog, halved at
// night (`waterMoodFor` .sky / .skyWeight; CanvasGrade.applyWaterSky and its
// GLSL / WGSL twins mix it in after V6's cap). The sky lends its hue at the
// water's own value, lifting it by at most WATER_SKY_LIFT (an overcast's pale
// sky) and never darkening it, so the night lane's value grade stands.
// Weather and clock only, never agents. Relaxed 2026-11-23 (operator decision:
// brighter daytime sky reflection on clear blue water; still halved at night).
const WATER_SKY_WEIGHT = 0.24;
const WATER_SKY_COVER = 0.12;
const WATER_SKY_FOG = 0.08;
// LA-3 (look `la3`) — the golden sea. At golden hour the land's split tone is
// an amber key over violet shadows; the sea, half this frame, took the warm
// horizon into water the violet shadow tint had already crushed and landed
// grey, darker than the midnight sea. Instead it takes the cool of the
// golden-hour sky (`goldenSeaSky`: the zenith blue shaded by the land's own
// shadow violet) at up to GOLDEN_SEA_WEIGHT: the complementary violet-blue
// under the amber island, at the water's value lifted at most WATER_SKY_LIFT
// and capped by V6 after, so it stays cool and never turns amber
// (`goldenSeaShare`).
const GOLDEN_SEA_WEIGHT = 0.4;
const GOLDEN_SEA_SPLIT = Object.freeze([0.3, 0.7]);
// LA-5 (look `la5`) — pearl overcast: under a dry cloud deck the sea takes up
// to OVERCAST_SEA_WEIGHT more of the deck's pewter (the grade's overcast sky
// horizon), so the bright cover reaches the water (`overcastSeaShare`).
const OVERCAST_SEA_WEIGHT = 0.15;
const OVERCAST_SEA_COVER = Object.freeze([0.6, 0.85]);
export { SEA_FRESNEL_LIFT, WATER_SKY_LIFT } from './CanvasGrade.js';
// Canvas rebake buckets: the weight in 1/32, the sky in 1/32 a channel.
const WATER_SKY_STEPS = 32;

// W2 OA-W4 (spec 02 §4.9) — the sky in the sea, on world-anchored courses
// (never the river or a lagoon): course boundaries at world y, each bent
// +-14 rows by its seam band (`seaBandBend`) and crossed over +-12 rows
// (SEA_FRESNEL_SEAM) on a 4x4 Bayer order; per course (0 far .. 3 near) the
// sky weight floor and the share of the far sky (`grade.seaFar`, the painted
// sky's rose or blue above the horizon, else `skyHorizon`) in the sky colour,
// at the water's value lifted at most SEA_FRESNEL_LIFT.
// Course 3 is today's water exactly, and the gate (1 by day, 0 from night
// 0.85) keeps the night bit-exact.
export { SEA_FRESNEL_Y, SEA_FRESNEL_WEIGHT, SEA_FRESNEL_FAR, SEA_FRESNEL_BANDS, SEA_FRESNEL_REACH, SEA_FRESNEL_SEAM, seaFresnelGate };
export const SEA_FRESNEL_NEAR = SEA_FRESNEL_Y.length;

function* coastLayerCanvases({ _coastMoodLayer: mood, _mirrorAccentLayers: mirror, _tideOverlay: tide }) {
    if (mood) {
        yield mood.canvas;
        yield mood.back?.canvas;
    }
    for (const layers of mirror?.variants?.values() || []) {
        for (const layer of layers || []) {
            yield layer?.canvas;
            yield layer?.emissive;
            for (const cut of layer?.rainCuts?.values() || []) {
                yield cut?.canvas;
                yield cut?.emissive;
            }
        }
    }
    for (const layer of tide?.layers || []) yield layer?.canvas;
}

export function releaseReplacedCoastLayers(renderer, next) {
    // A replacement wrapper may still share a canvas with the live layer.
    const retained = next && new Set(coastLayerCanvases(next));
    for (const canvas of coastLayerCanvases(renderer)) {
        if (canvas && !retained?.has(canvas)) releaseCanvasBackingStore(canvas);
    }
}

export function clearCoastLayers(renderer, staged = false) {
    if (!staged) releaseReplacedCoastLayers(renderer);
    renderer._coastMoodLayer = null;
    renderer._mirrorAccentLayers = null;
    renderer._tideOverlay = null;
}

export const OCEAN_REBAKE_MIN_MS = 900;

export function hexTo01(hex) {
    return hexRgb(hex).map(channel => channel / 255);
}

export function colourTo01(value) {
    if (Array.isArray(value) && value.length >= 3) {
        return value.slice(0, 3).map(channel => (channel > 1 ? channel / 255 : channel));
    }
    if (typeof value !== 'string') return null;
    if (/^#[0-9a-f]{6}$/i.test(value)) return hexTo01(value);
    const match = value.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
    return match ? [Number(match[1]) / 255, Number(match[2]) / 255, Number(match[3]) / 255] : null;
}

/**
 * 3.7 — heavy rain breaks the still mirrors: from `from` precipitation (rain
 * or storm) a share of every mirror texel gives way to its water stop on the
 * Bayer order, all of them at from + span, in `steps` buckets. The resident
 * shader (`mirrorStormColour`, on `u_weather.x`) and the Canvas mood layer
 * read the same rule. EN-4 — only liquid rain breaks them: winter
 * precipitation falls as snow (`atmosphere`'s date). EN-7 — one value per
 * frame, unscaled by the quality ladder: the GPU shaders' `u_mirrorBreak`,
 * the Canvas mood layer and both accent paths read `mirrorStormDrop`.
 */
const MIRROR_STORM = Object.freeze({ from: 0.3, span: 0.4, steps: 8 });
export function mirrorRainDrop(precipitation) {
    const share = Math.max(0, Math.min(1, ((Number(precipitation) || 0) - MIRROR_STORM.from) / MIRROR_STORM.span));
    return Math.floor(share * MIRROR_STORM.steps + 0.5) / MIRROR_STORM.steps;
}
export function mirrorStormDrop(weather, atmosphere = null) {
    const type = weather?.type;
    if (type !== 'rain' && type !== 'storm') return 0;
    return mirrorRainDrop(liquidPrecipitation(atmosphere, weather));
}

// ---------------------------------------------------------------------------
// 3.7 lit mirror accents at runtime

const NO_ACCENT_LAYERS = Object.freeze([]);
// The accent group of a landmark's lamp (withLampLayers): the Pharos lamp.
const MIRROR_LAMP_GROUP = -2;
const MIRROR_BRIDGE_GROUP = -3;

/**
 * The bake's lit mirror accents cut per landmark and 6.3 glass group:
 * `[{ building, type, group, canvas, emissive, x, y, w, h, key }]` (world px;
 * `canvas` the accents' lit colours, `emissive` an all-emitter sidecar with
 * no emission of its own). Group k >= 1 is room k - 1 (hall panes, group 0,
 * never light); -1 is off-glass (a lantern, the hearth); MIRROR_LAMP_GROUP
 * the Lighthouse lamp. Built once the landmarks' glass maps have loaded;
 * empty without accents.
 */
// Group the reflected pane by connected source pixels. A room can have several
// widely separated windows, each with its own eight-row ribbon.
function ribbonTexels(list, pad, sway, fields) {
    const source = new Map(), result = [];
    for (const t of list) {
        const key = t.sy * 65536 + t.sx;
        if (!source.has(key)) source.set(key, []);
        source.get(key).push(t);
    }
    while (source.size) {
        const queue = [source.keys().next().value];
        let left = Infinity, right = -Infinity, top = Infinity;
        let brightest = list[0].rgb, peak = -1;
        while (queue.length) {
            const key = queue.pop(), hits = source.get(key);
            if (!hits) continue;
            source.delete(key);
            for (const t of hits) {
                left = Math.min(left, t.x); right = Math.max(right, t.x); top = Math.min(top, t.y);
                const luma = rgbLuma(t.rgb);
                if (luma > peak) { brightest = t.rgb; peak = luma; }
            }
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
                const neighbor = key + dy * 65536 + dx;
                if (source.has(neighbor)) queue.push(neighbor);
            }
        }
        for (let row = 0; row < 8; row++) {
            if (row % 3 === 2) continue;
            for (let x = left - pad + sway; x <= right + pad + sway; x++) {
                const y = top + row;
                if (row >= 6 && bayer(x, y) >= 0.5) continue;
                const c = (x - fields.x) >> 1, r = (y - fields.y) >> 1;
                if (c < 0 || r < 0 || c >= fields.cols || r >= fields.rows) continue;
                const flags = fields.coastField[(r * fields.cols + c) * 2 + 1];
                if ((flags & (COAST_FIELD_FLAGS.water | COAST_FIELD_FLAGS.covered)) === COAST_FIELD_FLAGS.water) result.push({ x, y, rgb: brightest });
            }
        }
    }
    return result;
}

export function mirrorAccentLayers(renderer) {
    const accents = renderer?._coastBake?.coast?.mirrorAccents;
    if (!accents?.length || typeof document === 'undefined') return NO_ACCENT_LAYERS;
    const cached = renderer._mirrorAccentLayers;
    const tick = Math.floor((renderer.motionTimeMs || 0) * 0.006);
    const sway = (renderer.motionScale ?? 1) > 0 ? [0, 1, 0, -1][tick & 3] : 0;
    let variants;
    if (cached?.accents === accents) {
        variants = cached.variants;
    } else {
        releaseReplacedCoastLayers({ _mirrorAccentLayers: cached });
        variants = new Map();
    }
    if (variants.has(sway)) return variants.get(sway);
    const glass = renderer.buildingRenderer?.roomGlass || null;
    const layers = [];
    let complete = true;
    for (const { building, type, texels } of accents) {
        const map = glass?.map?.(type) || null;
        if (!map && glass && !glass.resolved(type)) {
            complete = false;
            continue;
        }
        const groups = new Map();
        for (const texel of texels) {
            const gx = texel.sx - (map?.left ?? 0);
            const gy = texel.sy - (map?.top ?? 0);
            const group = texel.bridge ? MIRROR_BRIDGE_GROUP : texel.lamp ? MIRROR_LAMP_GROUP
                : map && gx >= 0 && gy >= 0 && gx < map.w && gy < map.h ? map.group[gy * map.w + gx] : -1;
            if (group === 0) continue;
            if (!groups.has(group)) groups.set(group, []);
            groups.get(group).push(texel);
        }
        for (const [group, panes] of groups) {
            const fields = renderer._coastBake.waterFields;
            const list = group <= MIRROR_LAMP_GROUP || !fields ? panes : ribbonTexels(panes, type === 'forge' && group === -1 ? 2 : 1, sway, fields);
            if (!list.length) continue;
            let x0 = Infinity;
            let y0 = Infinity;
            let x1 = -Infinity;
            let y1 = -Infinity;
            for (const t of list) {
                x0 = Math.min(x0, t.x);
                y0 = Math.min(y0, t.y);
                x1 = Math.max(x1, t.x);
                y1 = Math.max(y1, t.y);
            }
            const lw = x1 - x0 + 1;
            const lh = y1 - y0 + 1;
            const canvas = document.createElement('canvas');
            const emissive = document.createElement('canvas');
            canvas.width = emissive.width = lw;
            canvas.height = emissive.height = lh;
            const albedo = new ImageData(lw, lh);
            const glow = new ImageData(lw, lh);
            for (const t of list) {
                const o = ((t.y - y0) * lw + t.x - x0) * 4;
                albedo.data[o] = t.rgb[0];
                albedo.data[o + 1] = t.rgb[1];
                albedo.data[o + 2] = t.rgb[2];
                albedo.data[o + 3] = 255;
                glow.data[o + 3] = 128;
            }
            canvas.getContext('2d', { willReadFrequently: true }).putImageData(albedo, 0, 0);
            emissive.getContext('2d', { willReadFrequently: true }).putImageData(glow, 0, 0);
            layers.push({ building, type, group, canvas, emissive, x: x0, y: y0, w: lw, h: lh, key: `mirror-accent:${type}:${group}:${sway}` });
        }
    }
    if (complete) variants.set(sway, layers);
    renderer._mirrorAccentLayers = { accents, variants };
    return layers;
}

/**
 * A mirror accent layer's lit share now: its room's gate (BuildingSprite
 * `roomGate`, a dark room lights nothing), off-glass the landmark's night
 * shift at night (as 2.4's aperture lights), the Lighthouse lamp exactly
 * while its water column burns (`lighthouseColumnSource`, the clock's lamp
 * course: a safety light, never work). The rain's break is spatial, not a
 * gate: `mirrorAccentRainCut`.
 */
export function mirrorAccentGate(renderer, layer, atmosphere) {
    if (layer.group === MIRROR_BRIDGE_GROUP) {
        const span = renderer.bridgeSpans?.find(s => s.id === 'central-river-bridge');
        return span && renderer.bridgeLightsLit?.(span) ? 1 : 0;
    }
    const buildings = renderer?.buildingRenderer;
    if (!buildings) return 0;
    const gate = layer.group === MIRROR_LAMP_GROUP
        ? (buildings.lighthouseColumnSource?.() ? 1 : 0)
        : layer.group > 0
            ? buildings.roomGate?.(layer.type, layer.group - 1)
            : (buildings._nightShiftLit?.(layer.type) || 0) * (buildings._nightWindowGate?.() || 0);
    return Math.max(0, Math.min(1, Number(gate) || 0));
}

// The Bayer ranks (0..15) a mirror accent layer holds texels at, once per layer.
function mirrorAccentRanks(layer) {
    if (layer.ranks) return layer.ranks;
    const { width, height } = layer.canvas;
    const data = layer.canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, width, height).data;
    const ranks = new Array(16).fill(false);
    for (let j = 0; j < height; j++) {
        for (let i = 0; i < width; i++) {
            if (data[(j * width + i) * 4 + 3] > 0) ranks[bayer(layer.x + i, layer.y + j) * 16] = true;
        }
    }
    layer.ranks = ranks;
    return ranks;
}

/**
 * EN-7 — the texels of a mirror accent layer drawn now: an accent texel
 * lies on its mirror's texel and goes with it in the rain, on the same
 * world-locked Bayer rank (`bayer(x, y) < drop`: the shaders'
 * `waterBayer4`, the mood layer's orders), so a lamp keeps its reflection
 * where its mirror survives. `share` (Canvas: the room gate x core; the GPU
 * dims the whole cut instead, 1) keeps that share of the surviving ranks,
 * lowest first, so a fading room thins what the rain left and goes dark
 * only at its gate's 0 (any gate above 0 keeps at least the lowest occupied
 * surviving rank). `drop` is the frame's one mirror break
 * (`mirrorStormDrop`). `layer` itself while dry and whole, null when no
 * texel is kept; each (drop, share) step is cut once per layer (`key` names
 * the step).
 */
export function mirrorAccentRainCut(layer, drop, share = 1) {
    const lo = Math.max(0, Math.min(16, Math.round((Number(drop) || 0) * 16)));
    const gate = Math.max(0, Math.min(1, Number(share) || 0));
    let hi = lo + Math.round(gate * (16 - lo));
    if (gate > 0) {
        const occupied = mirrorAccentRanks(layer);
        let any = false;
        for (let rank = lo; rank < hi; rank++) any ||= occupied[rank];
        while (!any && hi < 16) any = occupied[hi++];
    }
    if (hi <= lo) return null;
    if (lo === 0 && hi === 16) return layer;
    const cuts = layer.rainCuts ||= new Map();
    const id = `${lo}:${hi}`;
    if (cuts.has(id)) return cuts.get(id);
    let kept = 0;
    const cutCanvas = source => {
        const canvas = document.createElement('canvas');
        canvas.width = source.width;
        canvas.height = source.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(source, 0, 0);
        const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
        kept = 0;
        for (let j = 0; j < canvas.height; j++) {
            for (let i = 0; i < canvas.width; i++) {
                const o = (j * canvas.width + i) * 4 + 3;
                if (image.data[o] === 0) continue;
                const rank = bayer(layer.x + i, layer.y + j) * 16;
                if (rank < lo || rank >= hi) image.data[o] = 0;
                else kept++;
            }
        }
        ctx.putImageData(image, 0, 0);
        return canvas;
    };
    const emissive = cutCanvas(layer.emissive);
    const canvas = cutCanvas(layer.canvas);
    let result = null;
    if (kept > 0) {
        result = { ...layer, canvas, emissive, rainCuts: null, ranks: null, key: `${layer.key}:cut${id}` };
    } else {
        releaseCanvasBackingStore(emissive);
        releaseCanvasBackingStore(canvas);
    }
    cuts.set(id, result);
    return result;
}

// ---------------------------------------------------------------------------
// Water mood (night / storm) shared by the GPU shader, Canvas and the ocean

/**
 * `{ night, storm }` in 0..1, quantized to 1/8 so consumers can bucket. Night
 * pulls water below lit ground in value and toward a cool grey; storm reads
 * grey-green. Both are observed atmosphere state, never agent state.
 */
export function waterMoodFor(atmosphere) {
    const grade = atmosphere?.lightGrade || null;
    const weather = atmosphere?.weather || null;
    // The grade's night weight lingers at ~0.1 through sunrise (06:00) and
    // the morning; water leaves its night mood below this floor, so the
    // dawn sea takes the sunrise key instead of staying night-dark.
    const rawNight = Math.max(0, Math.min(1, Number(grade?.night) || 0));
    const night = Math.max(0, (rawNight - WATER_NIGHT_FLOOR) / (1 - WATER_NIGHT_FLOOR));
    const type = weather?.type || 'clear';
    const intensity = Math.max(0, Math.min(1, Number(weather?.intensity) || 0));
    const storm = type === 'storm' ? 0.6 + 0.4 * intensity : type === 'rain' ? 0.45 * intensity : 0;
    const q = value => Math.round(Math.max(0, Math.min(1, value)) * WATER_SKY_STEPS) / WATER_SKY_STEPS;
    let horizon = grade?.skyHorizon ? colourTo01(grade.skyHorizon) : null;
    const cover = Math.max(0, Math.min(1, Number(weather?.cloudCover) || 0));
    const fog = Math.max(0, Math.min(1, Number(weather?.fog) || 0));
    const quantNight = Math.round(night * 8) / 8;
    let weight = WATER_SKY_WEIGHT + WATER_SKY_COVER * cover + WATER_SKY_FOG * fog;
    if (horizon) {
        // LA-5 — the pearl overcast's pewter sea.
        const deck = overcastSeaShare(weather);
        if (deck > 0) weight += OVERCAST_SEA_WEIGHT * deck;
        // LA-3 — the golden sea takes the cool of the golden-hour sky.
        const golden = goldenSeaShare(grade);
        if (golden > 0) {
            const cool = goldenSeaSky(grade);
            horizon = horizon.map((channel, index) => channel + (cool[index] - channel) * golden);
            weight += (Math.max(weight, GOLDEN_SEA_WEIGHT) - weight) * golden;
        }
    }
    const skyWeight = horizon
        ? q(weight * (1 - 0.5 * quantNight))
        : 0;
    return {
        night: quantNight,
        storm: Math.round(storm * 8) / 8,
        sky: skyWeight > 0 ? horizon.map(q) : [0, 0, 0],
        skyWeight,
    };
}

/**
 * LA-3 (look `la3`) — the golden sea's share, 0..1: how violet the grade's
 * shadow split is (blue over green, from GOLDEN_SEA_SPLIT[0] to [1]), times
 * the look. The golden-hour key's split (0.76) is whole; sunrise (0.20), the
 * blue hour (0.24) and noon never reach it, and a cloud deck flattens it with
 * the land's split tone, so clock and weather alone set it.
 */
export function goldenSeaShare(grade, look = lookStrength('la3')) {
    const tint = grade?.shadowTint;
    if (!Array.isArray(tint) || !(look > 0)) return 0;
    const t = Math.max(0, Math.min(1, (tint[2] - tint[1] - GOLDEN_SEA_SPLIT[0]) / (GOLDEN_SEA_SPLIT[1] - GOLDEN_SEA_SPLIT[0])));
    return Math.min(1, look) * t * t * (3 - 2 * t);
}

/**
 * LA-3 — the golden sea's sky, 0..1: half the grade's zenith blue (skyTop),
 * half the land's shadow violet (shadowTint), each at full value (its peak
 * channel 1), so blue leads and the mix is a violet-blue.
 */
function goldenSeaSky(grade) {
    const tint = grade.shadowTint;
    const top = colourTo01(grade.skyTop) || tint;
    const tintPeak = Math.max(1e-6, ...tint);
    const topPeak = Math.max(1e-6, ...top);
    return tint.map((channel, index) => 0.5 * (channel / tintPeak + top[index] / topPeak));
}

/**
 * LA-5 (look `la5`) — how pearl the overcast is, 0..1: the look on a dry sky,
 * fading out as the precipitation rises past the overcast's drizzle (~0.04)
 * over PEARL_RAIN_PRECIPITATION, so rain (0.56 and up) and storm keep their
 * dark wash and sea, and a rain front's arrival never steps either. Weather
 * only. WeatherRenderer's overcast wash reads it too.
 */
const PEARL_RAIN_PRECIPITATION = Object.freeze([0.05, 0.3]);
export function overcastPearlShare(weather, look = lookStrength('la5')) {
    if (!(look > 0)) return 0;
    const [start, full] = PEARL_RAIN_PRECIPITATION;
    const t = Math.max(0, Math.min(1, ((Number(weather?.precipitation) || 0) - start) / (full - start)));
    return Math.min(1, look) * (1 - t * t * (3 - 2 * t));
}

/** LA-5 — the pewter sea's share: the pearl times a cloud deck (OVERCAST_SEA_COVER). */
function overcastSeaShare(weather, look = lookStrength('la5')) {
    const pearl = overcastPearlShare(weather, look);
    if (!(pearl > 0)) return 0;
    const cover = Math.max(0, Math.min(1, Number(weather?.cloudCover) || 0));
    const t = Math.max(0, Math.min(1, (cover - OVERCAST_SEA_COVER[0]) / (OVERCAST_SEA_COVER[1] - OVERCAST_SEA_COVER[0])));
    return pearl * t * t * (3 - 2 * t);
}

// W2 OA-W4 — a mood-layer memo key's course unit (above the colour's 24 RGB
// and 3 flag bits).
const FRESNEL_KEY_UNIT = 1 << 27;

/**
 * W2 OA-W4 — the Fresnel course (0 far .. 2, SEA_FRESNEL_NEAR = none) of a
 * sea texel at world (x, y): course boundary b lies at SEA_FRESNEL_Y[b] bent
 * by `seaBandBend(x, SEA_FRESNEL_BANDS[b])` (+-14 rows), crossed within
 * +-SEA_FRESNEL_SEAM rows on the 4x4 Bayer order. Pure, world-anchored (pans
 * never swim).
 */
export function seaFresnelCourseAt(x, y) {
    return CanvasGrade.seaFresnelCourse(x, y, seaBandBend);
}

/**
 * W2 OA-W4 — the water mood of each Fresnel course 0..2 (null when the
 * courses are off: no sky colour, or the gate shut at night): the sky weight
 * `max(mood.skyWeight, SEA_FRESNEL_WEIGHT[c] x gate)` and the sky
 * `mix(mood.sky, seaFar, SEA_FRESNEL_FAR[c])`, both on the 1/32 buckets,
 * with `seaFar` = `grade.seaFar` (else `skyHorizon`) and the gate
 * `grade.seaFresnelGate` (else `seaFresnelGate(grade.night)`). `key` names
 * the inputs for the Canvas rebake key.
 */
export function seaFresnelMoods(mood, grade) {
    if (!grade) return null;
    const q = value => Math.round(Math.max(0, Math.min(1, value)) * WATER_SKY_STEPS) / WATER_SKY_STEPS;
    const rawGate = Number(grade.seaFresnelGate ?? seaFresnelGate(grade.night ?? 0));
    const gate = q(Number.isFinite(rawGate) ? rawGate : 0);
    const far = colourTo01(grade.seaFar || grade.skyHorizon);
    if (!(gate > 0) || !far) return null;
    const seaFar = far.map(q);
    const base = { sky: mood?.sky || [0, 0, 0], skyWeight: mood?.skyWeight || 0 };
    const moods = [];
    for (let c = 0; c < SEA_FRESNEL_NEAR; c++) {
        const { sky, skyWeight } = CanvasGrade.seaCourseSky(base, seaFar, gate, c);
        moods.push({ ...mood, sky: sky.map(q), skyWeight: q(skyWeight) });
    }
    return { moods, gate, seaFar, key: `f${gate}:${seaFar.join(',')}` };
}

// Both bakes must swap courses together when the horizon or the night gate changes.
export function fresnelKey(mood, grade) {
    if (!(grade?.seaFresnelGate > 0)) return '';
    const glow = grade.afterglow > 0 ? `:a${grade.afterglow}` : '';
    return `f${Math.round(grade.seaFresnelGate * 256)}:${grade.seaFar ?? grade.skyHorizon}:${waterMoodKey(mood)}${glow}`;
}

/** The Canvas rebake key of a `waterMoodFor` result. */
export function waterMoodKey(mood) {
    return `${mood?.night || 0}:${mood?.storm || 0}:${mood?.skyWeight || 0}:${(mood?.sky || []).join(',')}`;
}

// CPU mirror of the GLSL `applyWaterMood` in GpuWorldRenderer (0..1 channels).
export function applyWaterMood(rgb, mood) {
    let [r, g, b] = rgb;
    const night = mood?.night || 0;
    const storm = mood?.storm || 0;
    if (storm > 0) {
        const l = r * 0.2126 + g * 0.7152 + b * 0.0722;
        const k = storm * 0.72;
        r += (l * 0.90 - r) * k;
        g += (l * 1.04 - g) * k;
        b += (l * 0.97 - b) * k;
    }
    if (night > 0) {
        const l = r * 0.2126 + g * 0.7152 + b * 0.0722;
        const k = night * 0.55;
        // NE P2.4 (relaxes L1-4, D-4) — 18 % total drop at full night
        // (10 % + 8 % smoothstep over night 0.5..1) so the sea sits below the
        // land; blue hour (night <= 0.5) stays byte-identical.
        const t = Math.max(0, Math.min(1, (night - 0.5) / 0.5));
        const scale = 1 - night * 0.1 - 0.08 * t * t * (3 - 2 * t);
        r += (l * 0.78 - r) * k; r *= scale;
        g += (l * 0.94 - g) * k; g *= scale;
        b += (l * 1.10 - b) * k; b *= scale;
    }
    return [Math.max(0, Math.min(1, r)), Math.max(0, Math.min(1, g)), Math.max(0, Math.min(1, b))];
}

// The resident water surface after its mood (GLSL `WATER_CAST` and the sun
// band water takes in `applyAuthoredSunBand` / `shadeOpenSea`: x0.86 at full
// band), quantized to 1/16 of the band so the Canvas layers rebake rarely.
export const WATER_CAST = Object.freeze([0.94, 0.98, 1.03]);
export const WATER_SUN_BAND = 0.86;
// SEA-1 (look `sea1`) — the dim fades out with the look, as the resident
// `mix(1, 0.86, band × (1 − sea1))`: sunlit water lifts instead.
export function waterSunBandFor(atmosphere) {
    const fade = 1 - Math.max(0, Math.min(1, lookStrength('sea1')));
    return Math.round(Math.max(0, Math.min(1, Number(atmosphere?.lightGrade?.sunBand) || 0)) * fade * 16) / 16;
}

/** Canvas: the resident water colour before the grade (mood, cast, band). */
export function waterSurfaceRgb(rgb, mood, sunBand = 0) {
    const moody = applyWaterMood(rgb, mood);
    const band = 1 + (WATER_SUN_BAND - 1) * sunBand;
    return moody.map((channel, index) => Math.max(0, Math.min(1, channel * WATER_CAST[index] * band)));
}

// NE v0.67.1 F — night dimming for pale shoreline foam and unlit dry sand
// rings (day stays byte-identical because mood.night = 0 outside dusk/night).
export const WATER_FOAM_NIGHT_DIM = 0.22;
export const DRY_SAND_NIGHT_SCALE = 0.84;

export function foamNightScale(mood) {
    return 1 - WATER_FOAM_NIGHT_DIM * Math.max(0, Math.min(1, Number(mood?.night) || 0));
}

// A mood-layer colour flag (above the 24 RGB bits): a 3.7 mirror texel,
// a shoreline foam texel, or a dry-sand beach texel.
const MIRROR_UNCAPPED = 1 << 24;
const FOAM_MARK = 1 << 25;
const SAND_UNCAPPED = 1 << 26;
// The water stops and shoreline foam as 0xRRGGBB.
const STOP_INTS = COAST_WATER_STOPS.map(rgb => (rgb[0] << 16) | (rgb[1] << 8) | rgb[2]);
const STOP_COLOURS = new Set(STOP_INTS);
const FOAM_COLOURS = new Set([
    (FOAM[0] << 16) | (FOAM[1] << 8) | FOAM[2],
    (FOAM_CREST[0] << 16) | (FOAM_CREST[1] << 8) | FOAM_CREST[2],
]);

function wateryPixel(r, g, b) {
    // Water stops are all blue/teal-dominant; sand, foam, timber and stone
    // are not. Keeps docks, piers and shore props out of the mood recolour.
    return b >= r + 6 && g >= r;
}

// The renderer draws the mood and the water state back to back. Split a
// seven-millisecond frame allowance between them. Small standalone surfaces
// still finish in one draw unless a budget was explicitly supplied.
export function canvasWaterBakeBudget(options, texels) {
    if (options?.sync || options?.golden) return Infinity;
    const budget = typeof options === 'number' ? options : options?.budgetMs;
    if (typeof budget === 'number' && budget >= 0) return budget;
    return texels <= 32768 ? Infinity : COAST_SLICE_MS;
}

// Advance at least one band even on a zero budget. A reduced-motion frame
// can go idle as soon as it returns, so invalidate after it records its
// clean state. All actual work stays on the renderer's normal draw path.
export function stepCanvasWaterBake(renderer, job, budget) {
    const started = performance.now();
    let step;
    do {
        step = job.work.next();
    } while (!step.done && (budget === Infinity || performance.now() - started < budget));
    job.elapsed += performance.now() - started;
    if (!step.done && renderer.motionScale <= 0 && renderer._invalidateIdleFrame) {
        queueMicrotask(() => {
            if (!renderer._disposed) renderer._invalidateIdleFrame();
        });
    }
    return step;
}

function moodMask(size) {
    return {
        pixels: new Int32Array(size),
        colours: new Int32Array(size),
        mirrorStops: new Int8Array(size),
        orders: new Uint8Array(size),
        mirrorSea: new Uint8Array(size),
        courses: new Uint8Array(size),
    };
}

// Classify once per terrain, independent of lighting. Compact each strip
// before keeping it so empty land doesn't reserve six full-map arrays.
function* buildMoodMask(layer, renderer) {
    const { coast, w, h, stripRows } = layer;
    const bounds = renderer.terrainCacheBounds;
    const sx = coast.x - bounds.x;
    const sy = coast.y - bounds.y;
    const ctx = renderer.terrainCache.getContext('2d');
    const coastField = renderer._coastBake.waterFields?.coastField;
    const reflect = coast.reflect;
    const groundField = renderer.groundField;
    const scratch = moodMask(w * stripRows);
    const names = Object.keys(scratch);
    const bands = [];
    let size = 0;
    for (let y = 0; y < h; y += stripRows) {
        const end = Math.min(h, y + stripRows);
        const src = ctx.getImageData(sx, sy + y, w, end - y).data;
        let count = 0;
        for (let r = y / 2; r < end / 2; r++) {
            if (r !== y / 2) yield;
            for (let c = 0; c < coast.cols; c++) {
                const cell = r * coast.cols + c;
                // A handover cell the open sea claims can still paint some of
                // its texels with a stop (each texel decides on its own sd):
                // those take the mood and the cap too, or the map edge shows.
                const cls = coast.classes[cell];
                const water = cls >= CLASS_WATER;
                const foamCell = cls >= CLASS_FOAM;
                const mirror = water && reflect?.[cell] > 0;
                const stormable = mirror && !coast.covered?.[cell];
                const seaCell = coastField ? (coastField[cell * 2 + 1] & COAST_FIELD_FLAGS.sea) !== 0 : false;
                const isSeaShelf = seaCell && (coastField[cell * 2] - 128) / 64 > 0.8;
                for (let oy = 0; oy < 2; oy++) {
                    for (let ox = 0; ox < 2; ox++) {
                        const at = (r * 2 + oy) * w + c * 2 + ox;
                        const p = (at - y * w) * 4;
                        // Transparent gaps in offshore mirrors belong to the
                        // open sea. Applying a mood here would stamp black.
                        if (src[p + 3] === 0) continue;
                        const colour = (src[p] << 16) | (src[p + 1] << 8) | src[p + 2];
                        const isFoam = foamCell && FOAM_COLOURS.has(colour);
                        const watery = water ? wateryPixel(src[p], src[p + 1], src[p + 2]) : src[p + 3] > 0 && (STOP_COLOURS.has(colour) || isFoam);
                        // NE v0.67.1 F — warm dry sand only (r >= g rejects grass/foliage).
                        const isSand = !watery && !mirror && cls === CLASS_NONE && src[p + 3] > 0
                            && src[p] >= src[p + 1] && src[p] > src[p + 2] + 20
                            && (groundField?.classAt?.(coast.x + c * 2 + ox + 0.5, coast.y + r * 2 + oy + 0.5) === 5
                                || (coast.outer?.[cell] && src[p] > src[p + 2] + 30
                                    && (0.2126 * src[p] + 0.7152 * src[p + 1] + 0.0722 * src[p + 2]) > 115));
                        if (!watery && !mirror && !isSand) continue;
                        scratch.pixels[count] = at * 4;
                        const flag = isSand ? SAND_UNCAPPED : isFoam ? FOAM_MARK : (watery ? 0 : MIRROR_UNCAPPED);
                        scratch.colours[count] = colour | flag;
                        const base = stormable ? (coast.mirrorBase?.[at] || 0) : 0;
                        scratch.mirrorStops[count] = base - 1;
                        scratch.orders[count] = Math.round(bayer(coast.x + c * 2 + ox, coast.y + r * 2 + oy) * 16);
                        scratch.mirrorSea[count] = isSeaShelf ? 1 : 0;
                        scratch.courses[count] = seaCell && watery && !isFoam
                            ? seaFresnelCourseAt(coast.x + c * 2 + ox, coast.y + r * 2 + oy) : SEA_FRESNEL_NEAR;
                        count++;
                    }
                }
            }
        }
        if (count) {
            const band = {};
            for (const name of names) band[name] = scratch[name].slice(0, count);
            bands.push(band);
            size += count;
        }
        yield;
    }
    const mask = moodMask(size);
    let offset = 0;
    for (const band of bands) {
        for (const name of names) mask[name].set(band[name], offset);
        offset += band.pixels.length;
        yield;
    }
    Object.assign(layer, mask);
    layer.source = null;
}

// Keep the last two complete moods until one backing store is needed again.
// Switching straight back to the last lighting needs no upload at all.
function publishMood(layer, frame) {
    const { canvas, ctx, moodKey, gradeKey, identity } = layer;
    layer.back = canvas ? { canvas, ctx, moodKey, gradeKey, identity } : null;
    Object.assign(layer, frame);
    layer.bakedAt = performance.now();
}

// Recolour and upload one strip at a time into a private backing store.
// Pixels are cell-major within each pair of rows, so every even strip
// boundary is also a boundary in the sparse mask.
function* paintMood(layer, target) {
    const { mood, sunBand, grade, postFx, drop, seaLift, fresnel } = target;
    const memo = new Map();
    let changed = false;
    // A texel the rain gives back to the water shows its stop; a surviving
    // mirror texel on sunlit open water lifts proportionally with seaLift
    // (matching GLSL/WGSL liftMirrorColour).
    const colourAt = (k) => {
        const mStop = layer.mirrorStops[k];
        if (mStop >= 0) {
            if (drop > 0 && layer.orders[k] < drop * 16) return STOP_INTS[mStop];
            if (seaLift > 0 && mStop >= 2) {
                const at = layer.pixels[k] >> 2;
                const wx = layer.x + (at % layer.w);
                const wy = layer.y + Math.floor(at / layer.w);
                const order = layer.orders[k] / 16;
                const isOpen = mStop >= openSeaStopAt(openSeaDepthAt(wx, wy), order);
                const effLift = isOpen ? seaLift : (layer.mirrorSea[k] && seaLift > 1 ? seaLift - 1 : 0);
                if (effLift > 0) {
                    const liftSteps = Math.floor(effLift + order);
                    const lifted = Math.max(mStop - liftSteps, Math.min(mStop, SEA_SUN_LIFT_FLOOR));
                    if (lifted < mStop) {
                        const scale = STOP_LUMA[lifted] / Math.max(13, STOP_LUMA[mStop]);
                        const raw = layer.colours[k];
                        const r = Math.min(255, Math.round(((raw >> 16) & 255) * scale));
                        const g = Math.min(255, Math.round(((raw >> 8) & 255) * scale));
                        const b = Math.min(255, Math.round((raw & 255) * scale));
                        return (raw & MIRROR_UNCAPPED) | (r << 16) | (g << 8) | b;
                    }
                }
            }
        }
        return layer.colours[k];
    };
    const fScale = foamNightScale(mood);
    const sScale = 1 + (DRY_SAND_NIGHT_SCALE - 1) * (mood?.night || 0);
    const preimage = (rgb, course) => CanvasGrade.canvasWaterPreimage(rgb, grade, { postFx, sky: mood, course });
    // A texel's memo key: its colour (with the flag bits), plus its
    // Fresnel course above them while the courses are on.
    const keyAt = fresnel
        ? (k) => {
            const course = layer.courses[k];
            return colourAt(k) + (course < SEA_FRESNEL_NEAR ? (course + 1) * FRESNEL_KEY_UNIT : 0);
        }
        : colourAt;
    const { w, h, stripRows } = layer;
    if (!layer.back) {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        layer.back = { canvas, ctx: canvas.getContext('2d') };
    }
    const frame = layer.back;
    frame.moodKey = ''; // A partially overwritten buffer cannot be reused as a hit.
    let k = 0;
    for (let y = 0; y < h; y += stripRows) {
        const start = y * w * 4;
        const rows = Math.min(stripRows, h - y);
        const image = layer.image?.height === rows ? layer.image : new ImageData(w, rows);
        if (rows === stripRows) layer.image = image;
        const data = image.data;
        data.fill(0);
        for (; k < layer.pixels.length && layer.pixels[k] < start + data.length; k++) {
            if ((k & 4095) === 0) yield;
            const key = keyAt(k);
            let out = memo.get(key);
            if (out === undefined) {
                const colour = key % FRESNEL_KEY_UNIT;
                const rawRgb = [((colour >> 16) & 255) / 255, ((colour >> 8) & 255) / 255, (colour & 255) / 255];
                let rgb;
                if (colour & SAND_UNCAPPED) {
                    rgb = rawRgb.map(v => v * sScale);
                } else {
                    const baseRgb = (colour & FOAM_MARK) ? rawRgb.map(v => v * fScale) : rawRgb;
                    rgb = waterSurfaceRgb(baseRgb, mood, sunBand);
                    const course = Math.floor(key / FRESNEL_KEY_UNIT) - 1;
                    if (!(colour & MIRROR_UNCAPPED)) rgb = preimage(rgb, course >= 0 ? course : SEA_FRESNEL_NEAR);
                }
                out = (Math.round(rgb[0] * 255) << 16) | (Math.round(rgb[1] * 255) << 8) | Math.round(rgb[2] * 255);
                memo.set(key, out);
            }
            if (out !== (layer.colours[k] & 0xffffff) || key % FRESNEL_KEY_UNIT !== layer.colours[k]) changed = true;
            const p = layer.pixels[k] - start;
            data[p] = out >> 16;
            data[p + 1] = (out >> 8) & 255;
            data[p + 2] = out & 255;
            data[p + 3] = 255;
        }
        frame.ctx.putImageData(image, 0, y);
        if (y + rows < h) yield;
    }
    frame.identity = !changed;
    frame.moodKey = target.moodKey;
    frame.gradeKey = target.gradeKey;
    publishMood(layer, frame);
}

function* bakeMood(layer, renderer) {
    if (!layer.pixels) yield* buildMoodMask(layer, renderer);
    // Sample the latest request after classification. Finish one coherent
    // palette even if the live clock changes again during the upload.
    layer.painting = layer.target;
    yield* paintMood(layer, layer.painting);
    layer.painting = null;
}

/**
 * Canvas and hybrid PostFx: draw a recoloured copy of the baked water over
 * the terrain: the night/storm mood, the resident water cast and sun band
 * (`waterSurfaceRgb`), then V6's water saturation cap moved in front of the
 * grade that runs over the finished frame (CanvasGrade
 * `canvasWaterPreimage`). The 3.7 mirror texels (warm timber, roofs) take the
 * mood uncapped, as the resident pass does. Built lazily from the terrain
 * cache and rebuilt when the mood or band bucket changes, or the grade key
 * does (at most once per OCEAN_REBAKE_MIN_MS, like the outer ocean). The
 * water's motion, path and sheen follow (CanvasWaterState). A numeric
 * budget or { budgetMs } overrides the default. Infinity, { sync: true }
 * and { golden: true } complete the requested mood before returning.
 */
export function drawCanvasWaterMood(ctx, renderer, atmosphere, options) {
    drawCanvasMoodLayer(ctx, renderer, atmosphere, options);
}

function drawCanvasMoodLayer(ctx, renderer, atmosphere, options) {
    const mood = waterMoodFor(atmosphere);
    const sunBand = waterSunBandFor(atmosphere);
    const grade = atmosphere?.lightGrade || null;
    const postFx = renderer?.postFx?.isActive?.() === true;
    const gradeKey = CanvasGrade.canvasGradeKey(grade, { postFx });
    const coast = renderer._coastBake?.coast;
    const cache = renderer.terrainCache;
    const bounds = renderer.terrainCacheBounds;
    if (!coast || !cache || !bounds) return;
    let layer = renderer._coastMoodLayer;
    const revision = renderer._coastBake.waterFields?.revision;
    if (!layer || layer.cacheKey !== renderer.terrainCacheKey || layer.coast !== coast
        || layer.revision !== revision || (layer.source && layer.source !== cache)) {
        releaseReplacedCoastLayers({ _coastMoodLayer: layer });
        const w = coast.cols * 2;
        const h = coast.rows * 2;
        layer = renderer._coastMoodLayer = {
            cacheKey: renderer.terrainCacheKey, coast, revision, source: cache,
            x: coast.x, y: coast.y, w, h,
            stripRows: Math.min(h, Math.max(1, Math.floor(16384 / w)) * 2),
            moodKey: '', elapsed: 0,
        };
    }
    const drop = mirrorStormDrop(atmosphere?.weather, atmosphere);
    const seaLift = seaSunLift(lookStrength('sea1'), grade, atmosphere?.weather, atmosphere?.sky?.sun?.elevationDeg);
    // W2 OA-W4 — the sea's Fresnel courses (none at night: bit-exact).
    const fresnel = fresnelKey(mood, grade);
    const moodKey = `${waterMoodKey(mood)}:${sunBand}:${drop}:${seaLift}:${fresnel}`;
    const now = performance.now();
    const due = layer.moodKey !== moodKey || !(now - layer.bakedAt < OCEAN_REBAKE_MIN_MS);
    const budget = canvasWaterBakeBudget(options, layer.w * layer.h);
    const changed = layer.moodKey !== moodKey || layer.gradeKey !== gradeKey;
    if (!changed) {
        layer.work = layer.painting = null;
    } else if (layer.work || due || (options && budget === Infinity)) {
        if (layer.back?.moodKey === moodKey && layer.back.gradeKey === gradeKey) {
            publishMood(layer, layer.back);
        } else {
            layer.target = { mood, sunBand, grade, postFx, drop, seaLift, fresnel, moodKey, gradeKey };
            // Supersede an old weather bucket without discarding the mask.
            // Grade-only drift keeps the existing ocean rebake cadence.
            if (layer.painting && (layer.painting.moodKey !== moodKey
                || (budget === Infinity && layer.painting.gradeKey !== gradeKey))) {
                layer.work = null;
            }
            if (!layer.work) {
                layer.elapsed = 0;
                layer.work = bakeMood(layer, renderer);
            }
            if (stepCanvasWaterBake(renderer, layer, budget).done) layer.work = null;
        }
    }
    if (layer.canvas && !layer.identity) ctx.drawImage(layer.canvas, layer.x, layer.y);
}

// ---------------------------------------------------------------------------
// GPU water material sidecar

/**
 * Repaint the water class of the quarter-res terrain material map from the
 * baked coast cells, so GPU water state (shimmer, night mood, reflections)
 * follows the organic shore and the outer shelf instead of the tile
 * diamonds. A block counts as water if any of its lattice cells is foam or
 * water. In a mixed block G marks exposed wet-sand cells (one bit per
 * 2×2 quadrant in row order), and B holds their land class. Only water and
 * `replaceableIds` (bare ground classes) change, so bridge timber and
 * paving retain their materials.
 */
export function paintCoastWaterMaterial(ctx, renderer, cached, scale, waterId, landId, replaceableIds = []) {
    const coast = renderer._coastBake?.coast;
    if (!coast || !cached?.bounds) return;
    const step = 1 / scale;
    const x0 = Math.max(0, Math.floor((coast.x - cached.bounds.x) * scale));
    const y0 = Math.max(0, Math.floor((coast.y - cached.bounds.y) * scale));
    const x1 = Math.min(ctx.canvas.width, Math.ceil((coast.x + coast.cols * 2 - cached.bounds.x) * scale));
    const y1 = Math.min(ctx.canvas.height, Math.ceil((coast.y + coast.rows * 2 - cached.bounds.y) * scale));
    if (x1 <= x0 || y1 <= y0) return;
    const image = ctx.getImageData(x0, y0, x1 - x0, y1 - y0);
    const data = image.data;
    const w = x1 - x0;
    const span = Math.max(1, Math.round(step / 2));
    for (let py = y0; py < y1; py++) {
        const r0 = Math.floor((cached.bounds.y + py * step - coast.y) / 2);
        for (let px = x0; px < x1; px++) {
            const o = ((py - y0) * w + (px - x0)) * 4;
            const current = data[o];
            // Unpainted blocks lie outside the map diamond: the outer shelf's
            // water claims them (so night/storm mood reach it too); anything
            // else there keeps the record's own material.
            const unpainted = data[o + 3] === 0;
            if (!unpainted && current !== waterId && !replaceableIds.includes(current)) continue;
            const c0 = Math.floor((cached.bounds.x + px * step - coast.x) / 2);
            let water = false;
            let wetSand = 0;
            for (let dr = 0; dr < span; dr++) {
                const r = r0 + dr;
                if (r < 0 || r >= coast.rows) continue;
                for (let dc = 0; dc < span; dc++) {
                    const c = c0 + dc;
                    if (c < 0 || c >= coast.cols) continue;
                    const cell = r * coast.cols + c;
                    const cls = coast.classes[cell];
                    if (cls >= CLASS_FOAM) water = true;
                    if (span === 2 && cls === CLASS_WET && !coast.covered?.[cell] && !coast.reflect?.[cell]) {
                        wetSand |= 1 << (dr * 2 + dc);
                    }
                }
            }
            if (unpainted && !water) continue;
            const land = unpainted || current === waterId ? landId : current;
            data[o] = water ? waterId : land;
            data[o + 1] = water ? wetSand : 0;
            data[o + 2] = water && wetSand ? land : 0;
            data[o + 3] = 255;
        }
    }
    ctx.putImageData(image, x0, y0);
}
