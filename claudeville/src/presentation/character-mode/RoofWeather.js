// 5.2 roofs and 6.6 — roof snowcaps, wet slate and eave drips.
//
// Weather on the landmarks' roofs, from the village's own weather only (V3):
// the C-W2 ground state (`GroundState.groundStateAt`: snowCover, wetness) and
// the live precipitation of the timeline. The glass gate supplies reflected
// warmth at the edges of lit rooms only. It never drives the weather or clock.
//
// Where it lies. A landmark's roof is its 2.3 surface channel's face class 3
// (occluder B >> 6, docs/material-channel-contract.md) where the albedo
// agrees it is roof material — slate, metal, or the ink between them — so a
// mis-tagged stone wall never takes snow; minus lit glass (the emissive
// sidecar), fabric, rune glass and fire (the material sidecar), and trim:
// metal on a slate roof (ribs, rings, finials; a mostly-metal roof, the
// Lighthouse's bronze cap, keeps it and snows as one sheet from its ridge
// down each column, its finial above the ridge and any 1-2 texel run bare)
// and any face-3 texel of another colour (a painted cornice).
// Trim stays bare and uncapped but is still roof to the eave. A face-tag
// speck wholly inside a roof is roof; a deep course-shadow line inside it is
// buried like a joint. A landmark without a surface channel gets none. A
// prop's roof (PropWinter) is the slate colour rule the surface bake classes
// roofs by (HSV hue 186-242, S >= 0.2; the well) or its authored polygon.
// Silhouette tops — texels with open sky straight above whose neighbour tops
// lie within one row (crenels, ridges, sills, the arch and the rock) or two
// (a steep shoulder, one row thinner) — take a cap under their 1-px ink
// outline, never cloth, gold, flame, trim or glass. Doors, banners and
// pennants are manifest parts drawn after this layer, and status marks are
// overlays, so none takes snow.
//
// Snow (5.2). Per snow bucket (`snowBucketOf`, quarters of cover) the slate
// courses fill from their sky-facing lip downward: 1, 2 and 3 rows of each
// course for buckets 1-3, or the same share of a smooth pitch's run (a sheet
// roof takes a cap growing down from the ridge); the next row is an ordered
// 2x2 dither, so the edge is ragged, never a smooth fade. At 4 the whole roof
// lies under snow and the thin joints (at most two texels thick between
// slates) sit three stops down, so the courses still read; darker regions
// wider than that (porthole glass, cupola openings) stay bare. The eave rows
// keep their slate so the roof keeps its thickness. Colour is the `snow`
// ramp by pitch: a texel's pitch light is the mean slate rank around it, the
// roof's lit pitch takes the top stop and a shaded pitch one stop per 0.15
// darker (at most two), so the upper-left key survives a full cover; a
// texel's own highlight or shadow line steps one stop. Silhouette caps are
// 1, 2, 3, 3 rows by bucket. The pines' and the world ash's snow
// (FoliageRenderer.dustSnowCanopy) thickens by the same bucket, 1 → 3 rows,
// then the laden sheet.
//
// Wet slate (6.6). `roofEdge`: the roof's own upper-left-facing edges — a
// slate texel whose upper or left neighbour is off the roof or the roof's
// outline (the ridge, the verge, a hip against sky or wall); the joints
// between slates are not edges, so the course is one line. While the roof is
// wet those texels take a 1-art-px course on the `wetSlate` ramp (#5a6c8c →
// #8fa3c0), one stop per wetness quantum (4 quanta), and from quantum 2 the
// lit pitch's course lips under the ridge catch the sky in every other
// 2-texel cell, a band 4, 7, 10 rows deep that narrows as it dries. Winter
// precipitation is snow and never wets a roof. Clear, dry weather draws
// nothing but the low-sun glint below.
//
// Drips (6.6). While it rains, 3-4 eave points per landmark (the lowest roof
// or trim texel of evenly spaced columns) shed a 1-px drip on a 12-step
// cycle of 90 ms on the MotionClock: a bead swells under the eave to the lit
// stop, falls and is gone, each point on its own phase; every drawn head has
// a dark slate texel under it so it reads on any wall. Hidden under reduced
// motion; the wet course stays.
//
// Low-sun glint (EN-6). While the low sun is out (the atmosphere's
// `roofGlintAlpha` above its 0.025 floor with the dawn/dusk `warmGlint` in
// its gold band, the sun above the horizon, no live rain, no overcast, no
// snow) one short run of a roof's sunward edge catches it: the slate texels
// of the lit pitch whose neighbour toward the sun (`sunDirIso`, one step per
// axis) is off the roof, at most ROOF_GLINT_TEXELS texels inside a
// ROOF_GLINT_BOX box, grown from the edge's most sunward texel. Each takes
// one palette step up its own ramp (`roofSlate` or `domeSlate`; the top stop
// steps to the wet-slate sheen). A metal sheet roof, trim, glass and a
// shaded pitch never glint, and a roof whose sunward edge is shorter than
// ROOF_GLINT_MIN texels takes none. Static: no pulse, no motion band.
//
// Eave icicles (W2.4, spec 02 §4.13). From snow bucket 2 with no liquid
// precipitation, every 3rd eave column over a shady SE wall (the face-2
// texel under the eave) and every 5th elsewhere hangs a 1-px icicle 3-6 px
// long: `snow[2]` at the root, `snow[3]` down the body, `snow[4]` at the tip
// (M9), a 1-px `slate[0]` shadow at (x + 1, y + 1) beside every row but the
// tip. Each wetness quantum melts one pixel off; a thawing snow drips from
// the eave points on the 6.6 cycle. They are painted into the roof patch
// (its box grown over the eave rows, with the wall's own channel crops), so
// every backend draws the same pixels.
//
// Lightning sheen (§4.11). During the lightning flash's peak step a wet
// roof's course steps one `wetSlate` stop lighter (capped at the top), off
// under reduced motion (`roofLightningSheen`).
//
// Both backends draw the same canvases: the Canvas building pass blits them
// after the landmark, the resident scene pass draws them as records right
// after the landmark record (GpuSceneBuilder `roofPatchRecord` /
// `roofDripRecord`) with the roof texels' own material and surface-code crops,
// so snow and the wet course shade exactly like the slate under them.

import { loadImage, sidecarUrl } from './RoomGlass.js';
import { getBuildingRoomProfile, windowRectBounds } from './BuildingVisualRegistry.js';
import { baseWindX } from './Wind.js';
import { ART_RAMPS } from '../../config/artPalette.js';
import { canvasPixelCount, releaseCanvasBackingStore } from './CanvasBudget.js';
import { liquidPrecipitation, PRECIPITATING, snowBucketOf } from './GroundState.js';
import { SHADE_CELL_H, SHADE_CELL_W, SHADE_SURFACE, createShadeFieldBuild, createShadeViewBuild, shadeFieldRect, shadeSurfaceAt } from './ShadeField.js';

const ROOF_WET_QUANTA = 4;
const ROOF_DRIP_FRAMES = 12;
const ROOF_DRIP_STEP_MS = 90;
// Below this wetness a roof reads dry (the ground state's own dry floor).
const WET_FLOOR = 0.02;
const ROOF_SIDECAR_RETRY_MS = 250;
const ROOF_SIDECAR_RETRY_MAX_MS = 4000;
const ROOF_SLICE_MS = 4;

// Props, offline sprite tools and pure callers need an immediate answer.
// The renderer advances these same generators over multiple frames.
function finish(steps) {
    let result;
    do result = steps.next(); while (!result.done);
    return result.value;
}

const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const SNOW = ART_RAMPS.snow.map(hexRgb);
const WET = ART_RAMPS.wetSlate.map(hexRgb);
const WARM_SNOW = hexRgb(ART_RAMPS.beaconFire[2]);
const PANE_REFLECTION = hexRgb(ART_RAMPS.seaPath[1]);
// The deepest slate stop: the shadow side of a drip under its lit head.
const DRIP_SHADE = hexRgb(ART_RAMPS.slate[0]);

// Material ids (MaterialRegistry.MATERIAL_CLASS_NAMES) that never hold snow.
const NO_SNOW_MATERIALS = new Set([4 /* foliage */, 5 /* fabric */, 9 /* glass-rune */, 10 /* fire */]);

const NONE = 0;
const SLATE = 1;
const JOINT = 2;

// Snow rows per course by bucket (Infinity: the whole course).
const COURSE_DEPTH = Object.freeze([0, 1, 2, 3, Infinity]);
// Cap rows under a silhouette top by bucket (a steep shoulder one fewer).
const CAP_DEPTH = Object.freeze([0, 1, 2, 3, 3]);
const CAP_STEEP = 8;
// An outline texel: its brightest channel under this value.
const INK_VALUE = 72;
// Luminance step (0-255) that separates a slate from the joint or the course
// above it; below SHADOW_RANK (of the roof's own luminance span) a texel is
// the deepest course shadow, and below WET_MIN_RANK it never takes the wet
// course.
const JOINT_STEP = 12;
const SHADOW_RANK = 0.06;
const WET_MIN_RANK = 0.12;
// A pitch's own light: the mean rank of the slate within PLANE_RADIUS
// texels (the baked upper-left key), so a lit pitch and a shaded one take
// different snow stops. A texel DETAIL_RANK above or below its pitch is its
// own highlight or shadow line (a ridge highlight, a slate's shaded foot).
const PLANE_RADIUS = 3;
const DETAIL_RANK = 0.25;
// One snow stop per PLANE_STEP of pitch light under the roof's lit pitch.
const PLANE_STEP = 0.15;
// A buried joint finds slate within JOINT_REACH texels on both sides along
// one axis (a joint line up to two texels thick). A dark region wider than
// that both ways — a porthole's glass, a cupola opening — is no joint and
// stays bare.
const JOINT_REACH = 2;
// `thin` of a lone dark texel with slate on all eight sides: a speck in the
// slate, buried flush under a full cover rather than left as a dark dot.
const LONE = 2;
// A knot of wide joint texels (a crossing) buried like a thin joint.
const JOINT_KNOT = 4;
// A longer knot that is a line inside the roof (a deep course shadow) is
// buried too while at most this share of its sides lies off the roof.
const LINE_OFF_ROOF = 0.25;
// A face-tag speck inside a roof: at most this many texels.
const ROOF_SPECK = 8;
// 6.6 wet sheen: a lit pitch's course lips (every third row of a smooth
// pitch) within WET_SHEEN[q] rows under the roof's top catch the sky in
// every other 2-texel cell, a band along the ridge that narrows as it dries.
const WET_SHEEN = Object.freeze([0, 0, 4, 7, 10]);
// EN-6 low-sun glint: the run's texel count and bounding box (w x h) caps,
// and the shortest sunward edge that qualifies a roof.
export const ROOF_GLINT_TEXELS = 16;
export const ROOF_GLINT_BOX = Object.freeze([16, 4]);
const ROOF_GLINT_MIN = 6;
// The existing Canvas gates (BuildingSprite's retired stroke): the glint
// strength floor and the gold band of the dawn/dusk warm glint.
const GLINT_FLOOR = 0.025;
const GLINT_GOLD = 0.2 / 1.4;
// Cloud cover past this is overcast (AtmosphereState buildReactions): no sun.
const GLINT_OVERCAST = 0.62;
const GLINT_TOP = hexRgb(ART_RAMPS.wetSlate[3]);
const GLINT_RAMPS = [ART_RAMPS.roofSlate, ART_RAMPS.domeSlate].map((ramp) => ramp.map(hexRgb)).concat([WET]);

const DRIP_FALL = Object.freeze([
    // [dy, stop, tail] per frame; null = nothing drawn. dy is below the eave
    // texel; a falling drop trails `tail` texels of the lit wet stop. Every
    // drawn head has a dark texel under it, so a 1-px bead reads on any wall.
    [1, 1, 0], [1, 2, 0], [1, 3, 0], [2, 3, 1], [2, 3, 1], [3, 3, 2],
    [5, 3, 2], [8, 3, 2], [12, 3, 2], [17, 3, 1], null, null,
]);
const DRIP_REACH = 18;
const DRIP_MIN_PITCH = 8;
// W2.4 — eave icicles (see the header): the snow bucket they hang from, the
// eave column spacing over a shady wall and elsewhere, their length range.
export const ICICLE_BUCKET = 2;
export const ICICLE_EVERY = Object.freeze({ shady: 3, other: 5 });
export const ICICLE_LENGTH = Object.freeze([3, 6]);
// §4.11 — the lightning sheen: during the flash peak (the first 83 ms step,
// never under reduced motion) a wet roof's course steps one stop lighter,
// capped at the top `wetSlate` stop.
const WET_TOP = ROOF_WET_QUANTA - 1;
// A full bead and a falling drop catch the sky: the `snow` ramp's lit stop,
// the swelling bead climbs the `wetSlate` stops to it.
const DRIP_BEAD = hexRgb(ART_RAMPS.snow[3]);

function hsv(r, g, b) {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    if (d > 0) {
        if (max === r) h = ((g - b) / d) % 6;
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        h *= 60;
        if (h < 0) h += 360;
    }
    return { h, s: max ? d / max : 0, v: max / 255 };
}

const lumAt = (data, i) => 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];

function isSlateColour(data, i) {
    const { h, s, v } = hsv(data[i], data[i + 1], data[i + 2]);
    return h >= 186 && h <= 242 && s >= 0.2 && v >= 0.12;
}

// A prop's roof tiles inside its authored roof region: slate from teal (the
// sea tower's, its glints down to sea green) to indigo (the gate towers').
function isTileColour(data, i) {
    const { h, s, v } = hsv(data[i], data[i + 1], data[i + 2]);
    return h >= 130 && h <= 262 && s >= 0.2 && v >= 0.12;
}

// Cloth, gold, flame and copper: saturated and not slate blue.
function isVividColour(data, i) {
    const { h, s, v } = hsv(data[i], data[i + 1], data[i + 2]);
    return s > 0.42 && v > 0.3 && !(h >= 186 && h <= 242);
}

// Gold, brass and bronze (dome ribs, rings, finials, a bronze cap) and their
// pale glints — never the warm-grey masonry (S <= 0.16, V < 0.85).
function isMetalColour(data, i) {
    const { h, s, v } = hsv(data[i], data[i + 1], data[i + 2]);
    return v > 0.3 && h >= 20 && h <= 70 && (s >= 0.2 || (s >= 0.1 && v >= 0.85));
}

// Ink: the outline, the joints and the openings — dark and not slate.
function isInkColour(data, i) {
    return Math.max(data[i], data[i + 1], data[i + 2]) < 77 && !isSlateColour(data, i);
}

// A metal roof's shaded facet: dark bronze (warm, saturated), never its
// black ink.
function isMetalShade(data, i) {
    const { h, s, v } = hsv(data[i], data[i + 1], data[i + 2]);
    return v >= 0.15 && h >= 5 && h <= 70 && s >= 0.3;
}

// A metal roof's spire (its finial, pole and collar): per 4-connected piece
// of `cls` (non-zero: roof or trim), the rows above its ridge (the first row
// at least SPIRE_RIDGE_SHARE of the piece's widest row), and any horizontal
// run of at most SPIRE_THIN texels (a thin vertical run). Returns a 0/1 mask
// or null.
const SPIRE_RIDGE_SHARE = 1 / 3;
const SPIRE_THIN = 2;
const NEIGHBOURS = [[-1, 0], [1, 0], [0, -1], [0, 1]];
function* metalSpire(roof, trimmed, width) {
    const cls = new Uint8Array(roof.length);
    for (let p = 0; p < cls.length; p++) {
        if ((p & 1023) === 0) yield;
        cls[p] = roof[p] || trimmed[p];
    }
    const n = cls.length;
    const spire = new Uint8Array(n);
    const seen = new Uint8Array(n);
    const piece = [];
    let visits = 0;
    let any = false;
    for (let start = 0; start < n; start++) {
        if ((start & 1023) === 0) yield;
        if (!cls[start] || seen[start]) continue;
        piece.length = 0;
        piece.push(start);
        seen[start] = 1;
        for (let k = 0; k < piece.length; k++) {
            if ((++visits & 255) === 0) yield;
            const p = piece[k];
            const x = p % width;
            for (const [dx, dy] of NEIGHBOURS) {
                const q = p + dx + dy * width;
                if (x + dx >= 0 && x + dx < width && cls[q] && !seen[q]) {
                    seen[q] = 1;
                    piece.push(q);
                }
            }
        }
        const rows = new Map();
        for (let k = 0; k < piece.length; k++) {
            if ((++visits & 255) === 0) yield;
            const p = piece[k];
            const y = Math.floor(p / width);
            rows.set(y, (rows.get(y) || 0) + 1);
        }
        const widest = Math.max(...rows.values());
        let ridge = Infinity;
        for (const [y, count] of rows) if (count >= widest * SPIRE_RIDGE_SHARE && y < ridge) ridge = y;
        for (let k = 0; k < piece.length; k++) {
            if ((++visits & 255) === 0) yield;
            const p = piece[k];
            const x = p % width;
            const y = (p - x) / width;
            let left = x;
            while (left > 0 && x - left < SPIRE_THIN && cls[p - (x - left) - 1]) left--;
            let right = x;
            while (right + 1 < width && right - left < SPIRE_THIN && cls[p + (right - x) + 1]) right++;
            if (y < ridge || right - left + 1 <= SPIRE_THIN) {
                spire[p] = 1;
                any = true;
            }
        }
    }
    return any ? spire : null;
}

// Ordered 2x2 (Bayer [[0, 2], [3, 1]]) threshold in [-0.375, 0.375].
const BAYER2 = Object.freeze([0, 2, 3, 1]);
const bayer2 = (x, y) => (BAYER2[((y & 1) << 1) | (x & 1)] - 1.5) / 4;

function hash2(x, y) {
    let h = (x * 374761393 + y * 668265263) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return (h ^ (h >>> 16)) >>> 0;
}

// Select the same order statistic as a full numeric sort. Partition large
// inputs in small batches, dropping the entire equal band on a flat pitch.
function* percentile(values, count, fraction) {
    const target = Math.floor(count * fraction);
    let start = 0;
    let end = count;
    while (end - start > 4096) {
        const pivot = values[(start + end) >>> 1];
        let lower = start;
        let upper = end;
        let i = start;
        while (i < upper) {
            if (((upper - i) & 1023) === 0) yield;
            const v = values[i];
            if (v < pivot) {
                values[i++] = values[lower];
                values[lower++] = v;
            } else if (v > pivot) {
                values[i] = values[--upper];
                values[upper] = v;
            } else i++;
        }
        if (target < lower) end = lower;
        else if (target >= upper) start = upper;
        else return pivot;
    }
    yield;
    values.subarray(start, end).sort();
    return values[target];
}

/**
 * Pure (Node-safe): the roof weather map of one sprite from its RGBA byte
 * arrays (all `width × height`). `occluder` carries the 2.3 surface code;
 * `region` (a prop's authored roof mask, 1 = roof) stands in for it where a
 * sprite has none, and `sheet` marks that region as one smooth sheet (cloth:
 * no joints, no courses, one light). With neither, roofs go by the slate
 * colour rule, and no silhouette caps unless `caps`. Returns null when
 * nothing can take weather.
 */
export function roofWeatherMap(options) {
    return finish(classifyRoof(options));
}

// Checkpoints inside flood fills matter as much as scan lines: the whole
// facade below a roof can be one connected component.
function* classifyRoof({ width, height, albedo, type = null, occluder = null, region = null, sheet = false, material = null, emissive = null, caps = occluder != null }) {
    if (!albedo || !(width > 0) || !(height > 0)) return null;
    const n = width * height;
    const cls = new Uint8Array(n);
    const rank = new Float32Array(n);
    const plane = new Float32Array(n);
    const row = new Int16Array(n).fill(-1);
    const cap = new Int8Array(n).fill(-1);
    const edge = new Uint8Array(n);
    const thin = new Uint8Array(n);
    // Texels of the roof class that are no roof material (a mis-tagged
    // wall, a painted cornice, gold trim): bare and never
    // capped, but still roof to the eave, so the snow runs down to them.
    const trimmed = new Uint8Array(n);
    const opaque = (x, y) => x >= 0 && y >= 0 && x < width && y < height && albedo[(y * width + x) * 4 + 3] >= 128;
    const blocked = (p) => (emissive && emissive[p * 4 + 3] > 25)
        || (material && material[p * 4 + 3] > 0 && NO_SNOW_MATERIALS.has(material[p * 4]));
    let visits = 0;
    let metal = 0;
    let roofs = 0;
    for (let p = 0; p < n; p++) {
        if ((p & 1023) === 0) yield;
        const i = p * 4;
        if (albedo[i + 3] < 128 || blocked(p)) continue;
        let roof;
        if (occluder) {
            if (!(occluder[i + 3] > 0 && (occluder[i + 2] >> 6) === 3)) continue;
            // The face class says roof; the colour must agree (slate, metal
            // or the ink between them), so a mis-tag never snows a wall.
            roof = isSlateColour(albedo, i) || isMetalColour(albedo, i) || isInkColour(albedo, i);
        } else if (region) {
            if (!region[p]) continue;
            // Inside the authored roof its tiles, ink and pale glints are
            // roof; only vivid trim (a gold finial) stays bare, so no glint
            // is left as a speck in the snow.
            roof = sheet || isTileColour(albedo, i) || isInkColour(albedo, i) || !isVividColour(albedo, i);
        } else if (!isSlateColour(albedo, i)) {
            continue;
        } else {
            roof = true;
        }
        if (!roof) {
            trimmed[p] = 1;
            continue;
        }
        cls[p] = SLATE;
        roofs++;
        if (isMetalColour(albedo, i)) metal++;
    }
    // A face-tag speck: a small 4-connected knot of opaque texels the surface
    // channel tagged wall (or no face) lying wholly inside the roof, bordered
    // by roof on every side (never glass, fabric or fire). It is roof, so the
    // snow closes over it instead of leaving a hole and a false eave above.
    const speck = new Uint8Array(n);
    if (occluder) {
        const seen = new Uint8Array(n);
        const knot = [];
        for (let start = 0; start < n; start++) {
            if ((start & 1023) === 0) yield;
            if (cls[start] || trimmed[start] || seen[start] || albedo[start * 4 + 3] < 128) continue;
            knot.length = 0;
            knot.push(start);
            seen[start] = 1;
            let inside = true;
            for (let k = 0; k < knot.length; k++) {
                if ((++visits & 255) === 0) yield;
                const p = knot[k];
                const x = p % width;
                const y = (p - x) / width;
                if (blocked(p)) inside = false;
                for (const [dx, dy] of NEIGHBOURS) {
                    const q = p + dx + dy * width;
                    if (!opaque(x + dx, y + dy) || trimmed[q]) {
                        inside = false;
                    } else if (!cls[q] && !seen[q]) {
                        seen[q] = 1;
                        knot.push(q);
                    }
                }
            }
            if (!inside || knot.length > ROOF_SPECK) continue;
            for (const p of knot) {
                cls[p] = SLATE;
                speck[p] = 1;
                roofs++;
            }
        }
    }
    // Metal trim on a slate roof (ribs, rings, finials) is too steep and thin
    // to hold snow and stays bare; a roof that is mostly metal (the
    // Lighthouse's bronze cap) is the roof itself and takes it.
    const metalTrim = metal > 0 && metal < 0.3 * roofs;
    const metalRoof = metal > 0 && !metalTrim;
    for (let p = 0; p < n; p++) {
        if ((p & 1023) === 0) yield;
        if (!cls[p]) continue;
        if (metalTrim && isMetalColour(albedo, p * 4)) {
            cls[p] = NONE;
            trimmed[p] = 1;
        }
    }
    // A metal roof's finial is no roof: its spire (the rows above the cap's
    // ridge) and any thin vertical run, trim included, stay bare and
    // uncapped, and the cap's columns start under them.
    const lums = new Float64Array(roofs);
    let lumCount = 0;
    const spire = metalRoof ? yield* metalSpire(cls, trimmed, width) : null;
    for (let p = 0; p < n; p++) {
        if ((p & 1023) === 0) yield;
        if (spire?.[p]) {
            cls[p] = NONE;
            trimmed[p] = 0;
        } else if (cls[p]) {
            lums[lumCount++] = lumAt(albedo, p * 4);
        }
    }
    const lum = new Float32Array(n);
    if (lumCount) {
        const lo = yield* percentile(lums, lumCount, 0.03);
        const hi = yield* percentile(lums, lumCount, 0.97);
        const span = Math.max(1, hi - lo);
        // A sheet is one smooth lit plane: one luminance, so no joints or
        // courses inside it.
        for (let p = 0; p < n; p++) {
            if ((p & 1023) === 0) yield;
            if (cls[p]) lum[p] = sheet ? 255 : lumAt(albedo, p * 4);
        }
        // Darker than a roof neighbour on both sides by a joint step.
        const darker = (p, a, b) => cls[a] && cls[b] && lum[p] < lum[a] - JOINT_STEP && lum[p] < lum[b] - JOINT_STEP;
        for (let p = 0; p < n; p++) {
            if ((p & 1023) === 0) yield;
            if (!cls[p]) continue;
            const x = p % width;
            const y = (p - x) / width;
            rank[p] = sheet ? 0.75 : Math.max(0, Math.min(1, (lum[p] - lo) / span));
            // The roof's own outline (a texel touching open sky), ink, the
            // darkest shadow, and the 1-px joint lines between slates and
            // courses are joints; everything else is slate. A metal roof is
            // one smooth sheet in its own light: only its black ink lines
            // are joints, its dark bronze facets are the shaded pitch.
            if (!opaque(x - 1, y) || !opaque(x + 1, y) || !opaque(x, y - 1) || !opaque(x, y + 1)) cls[p] = JOINT;
            else if (sheet) continue;
            else if (metalRoof) {
                if (isInkColour(albedo, p * 4) && !isMetalShade(albedo, p * 4)) cls[p] = JOINT;
            } else if (isInkColour(albedo, p * 4) || rank[p] < SHADOW_RANK
                || (y > 0 && y + 1 < height && darker(p, p - width, p + width))
                || (x > 0 && x + 1 < width && darker(p, p - 1, p + 1))) cls[p] = JOINT;
        }
    }
    // Each texel's pitch light: the mean slate rank in its window (a
    // summed-area table of slate rank and count).
    const sw = width + 1;
    const sumRank = new Float64Array(sw * (height + 1));
    const sumCount = new Uint32Array(sw * (height + 1));
    for (let y = 0; y < height; y++) {
        if ((y & 3) === 0) yield;
        let rowRank = 0;
        let rowCount = 0;
        for (let x = 0; x < width; x++) {
            const p = y * width + x;
            if (cls[p] === SLATE) {
                rowRank += rank[p];
                rowCount++;
            }
            const s = (y + 1) * sw + x + 1;
            sumRank[s] = sumRank[s - sw] + rowRank;
            sumCount[s] = sumCount[s - sw] + rowCount;
        }
    }
    // Texels from a joint to the first slate along (dx, dy) over joint
    // texels only (Infinity: none within JOINT_REACH).
    const slateAt = (x, y, dx, dy) => {
        for (let d = 1; d <= JOINT_REACH; d++) {
            const nx = x + dx * d;
            const ny = y + dy * d;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) return Infinity;
            const c = cls[ny * width + nx];
            if (c === SLATE) return d;
            if (c !== JOINT) return Infinity;
        }
        return Infinity;
    };
    // A joint line at most JOINT_REACH texels thick between slates.
    const across = (x, y, dx, dy) => slateAt(x, y, -dx, -dy) + slateAt(x, y, dx, dy) - 1 <= JOINT_REACH;
    for (let y = 0; y < height; y++) {
        if ((y & 3) === 0) yield;
        for (let x = 0; x < width; x++) {
            const p = y * width + x;
            if (!cls[p]) continue;
            const ax = Math.max(0, x - PLANE_RADIUS);
            const ay = Math.max(0, y - PLANE_RADIUS);
            const bx = Math.min(width, x + PLANE_RADIUS + 1);
            const by = Math.min(height, y + PLANE_RADIUS + 1);
            const count = sumCount[by * sw + bx] - sumCount[ay * sw + bx] - sumCount[by * sw + ax] + sumCount[ay * sw + ax];
            const total = sumRank[by * sw + bx] - sumRank[ay * sw + bx] - sumRank[by * sw + ax] + sumRank[ay * sw + ax];
            plane[p] = count ? total / count : rank[p];
            if (cls[p] === JOINT) {
                thin[p] = across(x, y, 1, 0) || across(x, y, 0, 1) ? 1 : 0;
                let lone = x > 0 && y > 0 && x + 1 < width && y + 1 < height;
                for (let k = 0; k < 9 && lone; k++) lone = k === 4 || cls[p + (Math.floor(k / 3) - 1) * width + (k % 3) - 1] === SLATE;
                if (lone) thin[p] = LONE;
            }
        }
    }
    // Where joint lines cross or thicken for a texel or two, the knot is too
    // wide along both axes yet no opening: a 4-connected knot of at most
    // JOINT_KNOT such joints, held all round by slate or thin joint, is thin
    // too, so a full cover shows no dark dots at the corners. So is a longer
    // knot that is a line, not an opening (no 3x3 of it all joint), inside
    // the roof (never against the sky, at most LINE_OFF_ROOF of its sides
    // on a wall or a mis-tagged texel): a deep course shadow, buried like a
    // joint rather than left as a black hole in the snow. A porthole or an
    // opening (3x3 and up) is larger and stays bare, and a ring around glass
    // is half on the glass.
    const seen = new Uint8Array(n);
    const knot = [];
    const inKnot = new Uint8Array(n);
    for (let start = 0; start < n; start++) {
        if ((start & 1023) === 0) yield;
        if (cls[start] !== JOINT || thin[start] || seen[start]) continue;
        knot.length = 0;
        knot.push(start);
        seen[start] = 1;
        let held = true;
        let sky = 0;
        let off = 0;
        let sides = 0;
        for (let k = 0; k < knot.length; k++) {
            if ((++visits & 255) === 0) yield;
            const p = knot[k];
            const x = p % width;
            const y = (p - x) / width;
            for (const [dx, dy] of NEIGHBOURS) {
                const q = p + dx + dy * width;
                if (x + dx < 0 || x + dx >= width || q < 0 || q >= n || cls[q] === NONE) {
                    held = false;
                    sides++;
                    if (!opaque(x + dx, y + dy)) sky++;
                    else if (!speck[q]) off++;
                } else if (cls[q] === JOINT && !thin[q] && !seen[q]) {
                    seen[q] = 1;
                    knot.push(q);
                } else if (!(cls[q] === JOINT && !thin[q])) {
                    sides++;
                }
            }
        }
        let line = occluder != null && sky === 0 && off <= LINE_OFF_ROOF * sides;
        if (line) {
            for (let k = 0; k < knot.length; k++) {
                if ((++visits & 255) === 0) yield;
                inKnot[knot[k]] = 1;
            }
            for (let k = 0; k < knot.length; k++) {
                if ((++visits & 255) === 0) yield;
                const p = knot[k];
                const x = p % width;
                if (x < 1 || x + 1 >= width || p < width || p + width >= n) continue;
                let core = true;
                for (let k = 0; k < 9 && core; k++) core = inKnot[p + (Math.floor(k / 3) - 1) * width + (k % 3) - 1] === 1;
                if (core) {
                    line = false;
                    break;
                }
            }
        }
        const bury = (held && knot.length <= JOINT_KNOT) || line;
        for (let k = 0; k < knot.length; k++) {
            if ((++visits & 255) === 0) yield;
            inKnot[knot[k]] = 0;
            if (bury) thin[knot[k]] = 1;
        }
    }
    // The roof's lit pitch: the 90th percentile of the slate's pitch light.
    const lights = new Float32Array(lumCount);
    let lightCount = 0;
    for (let p = 0; p < n; p++) {
        if ((p & 1023) === 0) yield;
        if (cls[p] === SLATE) lights[lightCount++] = plane[p];
    }
    const planeTop = lightCount ? yield* percentile(lights, lightCount, 0.9) : 1;
    // A slate texel lit clearly brighter than the one above starts a course
    // (a slate): its upper edge faces the sky.
    const stepUp = (p) => cls[p - width] !== SLATE || lum[p] - lum[p - width] > JOINT_STEP;
    let x0 = width;
    let y0 = height;
    let x1 = -1;
    let y1 = -1;
    const grow = (x, y) => {
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
    };
    // Rows down each slate course, from its sky-facing lip, the course's run
    // length (lip to its last row) in that column, and the rows under the
    // roof's top. A metal roof (one sheet, no courses) counts its rows from
    // the column's top, over trim too, so its cap is one piece.
    const columns = metalRoof;
    const run = new Int16Array(n);
    const fromTop = new Int16Array(n);
    const inPitch = (q) => cls[q] !== NONE || trimmed[q] === 1;
    for (let x = 0; x < width; x++) {
        if ((x & 3) === 0) yield;
        for (let y = 0; y < height; y++) {
            const p = y * width + x;
            if (columns && inPitch(p)) row[p] = y > 0 && inPitch(p - width) ? row[p - width] + 1 : 0;
            if (cls[p] === NONE) continue;
            fromTop[p] = y > 0 && cls[p - width] !== NONE ? fromTop[p - width] + 1 : 0;
            if (!columns && cls[p] === SLATE) row[p] = y > 0 && !stepUp(p) ? row[p - width] + 1 : 0;
        }
        for (let y = height - 1; y >= 0; y--) {
            const p = y * width + x;
            if (columns ? !inPitch(p) : cls[p] !== SLATE) continue;
            const next = y + 1 < height && (columns ? inPitch(p + width) : cls[p + width] === SLATE) && row[p + width] === row[p] + 1;
            run[p] = next ? run[p + width] : row[p] + 1;
        }
    }
    // roofEdge: the upper-left-facing edges of the roof itself — a slate
    // texel whose upper or left neighbour is off the roof or the roof's own
    // outline (the ridge, the verge, a hip against the sky or a wall). The
    // joints between slates are not edges, so the course stays one line.
    const offRoof = (q, x, y) => x < 0 || y < 0 || cls[q] === NONE || (cls[q] === JOINT && (
        x === 0 || y === 0 || x + 1 >= width || y + 1 >= height
        || cls[q - 1] === NONE || cls[q + 1] === NONE || cls[q - width] === NONE || cls[q + width] === NONE));
    for (let y = 0; y < height; y++) {
        if ((y & 3) === 0) yield;
        for (let x = 0; x < width; x++) {
            const p = y * width + x;
            if (cls[p] === NONE) continue;
            grow(x, y);
            if (cls[p] !== SLATE) continue;
            if (offRoof(p - width, x, y - 1) || offRoof(p - 1, x - 1, y)) edge[p] = 1;
        }
    }
    // Silhouette caps: texels with open sky above whose neighbour tops lie
    // within one row (a ledge: crenels, ridges, sills) or two (a steep rock
    // shoulder, one row thinner). The 1-px ink outline stays on top of the
    // snow; the cap is the next rows down. `cap` = row under the outline
    // (+ CAP_STEEP on a steep shoulder).
    if (caps) {
        const top = new Uint8Array(n);
        const capOk = (p) => albedo[p * 4 + 3] >= 128 && !blocked(p) && !trimmed[p] && !spire?.[p] && !isVividColour(albedo, p * 4);
        for (let y = 0; y < height; y++) {
            if ((y & 3) === 0) yield;
            for (let x = 0; x < width; x++) {
                const p = y * width + x;
                if (albedo[p * 4 + 3] >= 128 && !opaque(x, y - 1)) top[p] = 1;
            }
        }
        // |dy| to the nearest neighbour top in column x (3 when none within 2).
        const topRise = (x, y) => {
            if (x < 0 || x >= width) return 3;
            for (let d = 0; d <= 2; d++) {
                if ((y - d >= 0 && top[(y - d) * width + x]) || (y + d < height && top[(y + d) * width + x])) return d;
            }
            return 3;
        };
        for (let y = 0; y < height; y++) {
            if ((y & 3) === 0) yield;
            for (let x = 0; x < width; x++) {
                const p = y * width + x;
                if (!top[p]) continue;
                const rise = Math.max(topRise(x - 1, y), topRise(x + 1, y));
                if (rise > 2) continue;
                const i = p * 4;
                const ink = Math.max(albedo[i], albedo[i + 1], albedo[i + 2]) < INK_VALUE;
                const start = ink ? y + 1 : y;
                for (let k = 0; k < 3 && start + k < height; k++) {
                    const q = p + (start - y + k) * width;
                    if (!capOk(q) || cls[q] !== NONE || cap[q] >= 0) break;
                    cap[q] = k + (rise === 2 ? CAP_STEEP : 0);
                    grow(x, start + k);
                }
            }
        }
    }
    // Drip points: the lowest roof texel (trim included: a cornice's lip) of
    // evenly spaced eave columns, on a pitch at least DRIP_MIN_PITCH rows
    // deep (a main roof's eave, never the tip of a spire or a finial).
    const onRoof = (q) => cls[q] !== NONE || trimmed[q] === 1;
    const eaves = [];
    // Keep all storeys for snow and the wet lip, including the Archive's
    // clerestory above the lower gallery. Only the lowest sheds free drops.
    const lips = [];
    for (let x = 0; x < width; x++) {
        if ((x & 3) === 0) yield;
        let lowest = true;
        for (let y = height - 1; y >= 0; y--) {
            const p = y * width + x;
            if (!onRoof(p)) continue;
            let pitch = 0;
            while (y - pitch >= 0 && onRoof(p - pitch * width)) pitch++;
            if (y + 1 < height && pitch >= DRIP_MIN_PITCH) {
                if (lowest) eaves.push({ x, y });
                if (occluder) {
                    // Preserve the last two rows of slate and any cornice.
                    let inset = 2;
                    while (inset < pitch && cls[p - inset * width] !== SLATE) inset++;
                    if (inset < pitch) lips.push({ x, y: y - inset, length: pitch - inset,
                        shady: faceAt(occluder, p + width) === 2 });
                }
            }
            lowest = false;
            y -= pitch - 1;
        }
    }
    // The Mine has no slate pitch. Its timber lintel over the opening
    // sheds the cap above it, clear of the lanterns and the corner posts.
    if (type === 'mine' && !eaves.length && width === 256 && height === 232) {
        for (let x = 54; x <= 93; x++) {
            const y = 134 + ((x - 54) >> 1);
            if (!blocked((y + 1) * width + x) && !blocked((y + 5) * width + x)) eaves.push({ x, y });
        }
    }
    const drips = [];
    const count = eaves.length >= 48 ? 4 : eaves.length >= 12 ? 3 : 0;
    for (let k = 1; k <= count; k++) {
        // Follow the local low point of the cornice. Avoid discharging
        // through luminous panes, cloth and fire on the wall below.
        const centre = Math.floor((eaves.length * k) / (count + 1));
        const radius = Math.min(7, Math.floor(eaves.length / (count + 1) / 3));
        let best = -Infinity;
        let pick;
        for (let j = centre - radius; j <= centre + radius; j++) {
            const { x, y } = eaves[j];
            let reach = 0;
            while (reach < DRIP_REACH && y + reach + 1 < height && !blocked((y + reach + 1) * width + x)) reach++;
            const score = reach + Math.min(4, y - eaves[centre].y) - Math.abs(j - centre) * 0.25;
            if (score > best) {
                best = score;
                // Offset each local cycle so a whole facade never drips in unison.
                const phase = (hash2(width, height) + Math.floor(k * ROOF_DRIP_FRAMES / count) + hash2(x, y) % 2) % ROOF_DRIP_FRAMES;
                pick = { x, y, reach, phase };
            }
        }
        if (pick.reach >= 4) drips.push(pick);
    }
    if (x1 < 0) return null;
    const map = { width, height, left: x0, top: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, pitch: columns, cls, rank, plane, planeTop, row, run, fromTop, cap, edge, thin, trimmed, drips, lips };
    // W2.4 — the eave icicle sites and the box that holds the roof and them.
    map.icicles = icicleSites(eaves, width, height, occluder);
    map.iceBox = icicleBox(map);
    return map;
}

// W2.4 — a texel's 2.3 face class (occluder B >> 6), -1 off the channel.
function faceAt(occluder, p) {
    return occluder && occluder[p * 4 + 3] > 0 ? occluder[p * 4 + 2] >> 6 : -1;
}

/**
 * W2.4 — the eave icicle sites (pure): `eaves` in column order, grouped into
 * runs of neighbouring columns (|dy| <= 2) with the same shade; over a shady
 * SE wall (the texel under the eave is face 2) every ICICLE_EVERY.shady-th
 * column of a run hangs one, elsewhere every ICICLE_EVERY.other-th, from a
 * hashed phase per run. Each `{ x, y, length, shady }` (y = the eave texel;
 * the icicle hangs from y + 1), 3–6 px by its hash, clipped to the sprite.
 */
export function icicleSites(eaves, width, height, occluder = null) {
    const sites = [];
    const shady = eaves.map((e) => faceAt(occluder, (e.y + 1) * width + e.x) === 2);
    const span = ICICLE_LENGTH[1] - ICICLE_LENGTH[0] + 1;
    let runStart = 0;
    for (let k = 1; k <= eaves.length; k++) {
        const e = eaves[k];
        const prev = eaves[k - 1];
        if (e && e.x === prev.x + 1 && Math.abs(e.y - prev.y) <= 2 && shady[k] === shady[k - 1]) continue;
        // The run [runStart, k) ends here.
        const head = eaves[runStart];
        const every = shady[runStart] ? ICICLE_EVERY.shady : ICICLE_EVERY.other;
        const phase = hash2(head.x + 409, head.y) % every;
        for (let j = runStart; j < k; j++) {
            if ((j - runStart + phase) % every !== 0) continue;
            const { x, y } = eaves[j];
            const length = Math.min(ICICLE_LENGTH[0] + (hash2(x + 811, y + 3) % span), height - 1 - y);
            if (length > 0 && x + 1 < width) sites.push({ x, y, length, shady: shady[j] });
        }
        runStart = k;
    }
    return sites;
}

// The bounding box (sprite texels) of the roof map and every icicle with
// its shadow column, or the map's own box when it has none.
function icicleBox(map) {
    let x0 = map.left;
    let y0 = map.top;
    let x1 = map.left + map.w - 1;
    let y1 = map.top + map.h - 1;
    for (const s of map.icicles) {
        x0 = Math.min(x0, s.x);
        x1 = Math.max(x1, s.x + 1);
        y1 = Math.max(y1, Math.min(map.height - 1, s.y + s.length));
    }
    return { left: x0, top: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/** W2.4 — an icicle's length after `wetQ` quanta of thaw (0: melted). */
export function icicleLength(site, wetQ = 0) {
    return Math.max(0, site.length - Math.max(0, wetQ | 0));
}

/**
 * Pure: paints the eave icicles of `map` into `out`, an RGBA byte array of
 * `box` (default `map.iceBox`), at snow bucket `bucket` and thaw `wetQ`;
 * none below ICICLE_BUCKET or while liquid precipitation falls (`liquid`).
 * Icicle texels overwrite; a shadow texel lands only where `out` is still
 * transparent (never over an icicle or the roof's snow). Returns the texels
 * written.
 */
export function paintRoofIcicles(map, out, { bucket = 0, wetQ = 0, liquid = false, warmRooms = 0, box = map?.iceBox } = {}) {
    if (!map?.icicles?.length || !box || liquid || !((bucket | 0) >= ICICLE_BUCKET)) return 0;
    let written = 0;
    const at = (x, y) => (x < box.left || y < box.top || x >= box.left + box.w || y >= box.top + box.h
        ? -1 : ((y - box.top) * box.w + (x - box.left)) * 4);
    const put = (o, c) => {
        if (!out[o + 3]) written++;
        out[o] = c[0];
        out[o + 1] = c[1];
        out[o + 2] = c[2];
        out[o + 3] = 255;
    };
    for (const site of map.icicles) {
        const length = icicleLength(site, wetQ + windowThaw(map.windows, warmRooms, site.x, site.y, wetQ));
        for (let r = 0; r < length; r++) {
            const o = at(site.x, site.y + 1 + r);
            if (o >= 0) put(o, r === 0 ? SNOW[2] : r === length - 1 ? SNOW[4] : SNOW[3]);
        }
    }
    // Shadows after every icicle, so a neighbour's body is never darkened.
    for (const site of map.icicles) {
        const length = icicleLength(site, wetQ + windowThaw(map.windows, warmRooms, site.x, site.y, wetQ));
        for (let r = 0; r < length - 1; r++) {
            const o = at(site.x + 1, site.y + 2 + r);
            if (o >= 0 && !out[o + 3]) put(o, DRIP_SHADE);
        }
    }
    return written;
}

/**
 * EN-6: the low-sun glint side from an atmosphere snapshot — `'sx,sy'` (the
 * unit step toward the sun per axis, 0 when that axis is under 0.2) or '' when
 * no low sun reaches the roofs. `snowBucket` > 0 suppresses it.
 */
export function roofGlintSide(atmosphere, snowBucket = 0) {
    const reactions = atmosphere?.reactions;
    if (!reactions || snowBucket > 0) return '';
    if (!((Number(reactions.roofGlintAlpha) || 0) > GLINT_FLOOR)) return '';
    if (!((Number(reactions.warmGlint) || 0) > GLINT_GOLD)) return '';
    if (liquidPrecipitation(atmosphere) > PRECIPITATING) return '';
    if ((Number(atmosphere.weather?.cloudCover) || 0) > GLINT_OVERCAST) return '';
    const elevation = atmosphere.solar?.elevationDeg;
    if (Number.isFinite(elevation) && elevation <= 0) return '';
    const sun = atmosphere.lighting?.sunDirIso;
    const step = (v) => (Math.abs(Number(v) || 0) < 0.2 ? 0 : Math.sign(v));
    const sx = step(sun?.x);
    const sy = step(sun?.y);
    return sx || sy ? `${sx},${sy}` : '';
}

/**
 * Pure (EN-6): the glint run of `map` for `side` ('sx,sy'), cached on the
 * map per `side` and `litKey` — texel indices (p = y * width + x), empty
 * for an unqualified roof. `lit(x, y)`, when given, is the shade field's
 * verdict at a sprite texel (false where the massing turns that plane from
 * the sun or another mass shades it), so the run only lies where the sun
 * reaches. The run stays on one side of `map.horizonY` (a split
 * landmark's halves), the side of its most sunward texel.
 */
export function roofGlintRun(map, side, lit = null, litKey = '') {
    return finish(glintSteps(map, side, lit, litKey));
}

function* glintSteps(map, side, lit, litKey) {
    if (!map || !side) return [];
    map.glintRuns ||= new Map();
    const cacheKey = `${side}|${litKey}`;
    const cached = map.glintRuns.get(cacheKey);
    if (cached) return cached;
    const [sx, sy] = side.split(',').map(Number);
    const { width, height, cls, rank, plane, planeTop, trimmed } = map;
    const run = [];
    if (!map.pitch) {
        const off = (x, y) => x < 0 || y < 0 || x >= width || y >= height
            || (cls[y * width + x] === NONE && !trimmed[y * width + x])
            || (cls[y * width + x] === JOINT && NEIGHBOURS.some(([dx, dy]) => {
                const nx = x + dx;
                const ny = y + dy;
                return nx < 0 || ny < 0 || nx >= width || ny >= height || cls[ny * width + nx] === NONE;
            }));
        const eligible = (p) => cls[p] === SLATE && rank[p] >= WET_MIN_RANK && plane[p] >= planeTop - PLANE_STEP;
        const sunward = new Uint8Array(width * height);
        let count = 0;
        let seed = -1;
        let best = -Infinity;
        for (let y = map.top; y < map.top + map.h; y++) {
            if ((y & 3) === 0) yield;
            for (let x = map.left; x < map.left + map.w; x++) {
                const p = y * width + x;
                if (!eligible(p) || !((sx && off(x + sx, y)) || (sy && off(x, y + sy)))) continue;
                if (lit && !lit(x, y)) continue;
                sunward[p] = 1;
                count++;
                const reach = x * sx + y * sy;
                if (reach > best) {
                    best = reach;
                    seed = p;
                }
            }
        }
        if (count >= ROOF_GLINT_MIN) {
            // Grow from the most sunward texel over 8-connected edge texels
            // while the run stays inside the box and on the seed's half.
            const [bw, bh] = ROOF_GLINT_BOX;
            let x0 = seed % width;
            let x1 = x0;
            let y0 = (seed - x0) / width;
            let y1 = y0;
            const split = Number.isFinite(map.horizonY) ? map.horizonY : null;
            const back = split != null && y0 < split;
            const queue = [seed];
            sunward[seed] = 2;
            while (queue.length && run.length < ROOF_GLINT_TEXELS) {
                const p = queue.shift();
                const x = p % width;
                const y = (p - x) / width;
                const nx0 = Math.min(x0, x);
                const nx1 = Math.max(x1, x);
                const ny0 = Math.min(y0, y);
                const ny1 = Math.max(y1, y);
                if (nx1 - nx0 >= bw || ny1 - ny0 >= bh) continue;
                if (split != null && (y < split) !== back) continue;
                [x0, x1, y0, y1] = [nx0, nx1, ny0, ny1];
                run.push(p);
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        const qx = x + dx;
                        const qy = y + dy;
                        if (qx < 0 || qy < 0 || qx >= width || qy >= height) continue;
                        const q = qy * width + qx;
                        if (sunward[q] !== 1) continue;
                        sunward[q] = 2;
                        queue.push(q);
                    }
                }
            }
        }
    }
    map.glintRuns.set(cacheKey, run);
    return run;
}

// Texel A codes where the low sun does not reach a roof texel.
const SUN_SHADED = new Set([
    SHADE_SURFACE.wallCast, SHADE_SURFACE.wallTurned, SHADE_SURFACE.topCast, SHADE_SURFACE.topTurned, SHADE_SURFACE.flatTurned,
]);

/**
 * Pure (EN-6): the sun's verdict over `map`'s roof box, from the massing
 * itself, so every renderer and quality tier reads the same answer: the
 * view planes and a shade field of `facets` (the landmarks' CPU massing,
 * ShadeField `massingFacets`) under `sweep` (RakingLight `sunSweepFor`),
 * built only over the box on the village field's cell grid. `ox`, `oy`
 * are the sprite's world top-left. Returns `lit(x, y)` in sprite texels:
 * false where the plane under that texel is turned from the sun or another
 * mass casts on it.
 */
export function roofSunVerdict(map, shade) {
    return finish(sunSteps(map, shade));
}

function* sunSteps(map, { ox, oy, sweep, facets }) {
    const grid = shadeFieldRect();
    const x0 = ox + map.left;
    const y0 = oy + map.top;
    const originX = grid.originX + Math.floor((x0 - grid.originX) / SHADE_CELL_W) * SHADE_CELL_W;
    const originY = grid.originY + Math.floor((y0 - grid.originY) / SHADE_CELL_H) * SHADE_CELL_H;
    const cols = Math.ceil((x0 + map.w - originX) / SHADE_CELL_W) + 1;
    const rows = Math.ceil((y0 + map.h - originY) / SHADE_CELL_H) + 1;
    const rect = { originX, originY, cellW: SHADE_CELL_W, cellH: SHADE_CELL_H, cols, rows };
    const view = createShadeViewBuild({ rect, facets });
    while (!view.step(1)) yield;
    yield;
    const build = createShadeFieldBuild({ rect, sweep, facets, texels: new Uint8Array(cols * rows * 4), view: view.view });
    while (!build.step(1)) yield;
    const field = build.field;
    return (x, y) => !SUN_SHADED.has(shadeSurfaceAt(field, ox + x + 0.5, oy + y + 0.5));
}

/** Pure (EN-6): the run's bounding box `{ left, top, w, h }` in sprite texels, or null. */
export function roofGlintBox(map, run) {
    if (!run?.length) return null;
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (const p of run) {
        const x = p % map.width;
        const y = (p - x) / map.width;
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
    }
    return { left: x0, top: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

const rampLum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

// One palette step up from the colour the texel shows (its slate, or the wet
// course over it): the nearest stop of roofSlate, domeSlate or wetSlate and
// the next stop up that ramp. roofSlate's and domeSlate's top step to the
// wet-slate sheen; wetSlate's top stays itself. Never darker than `rgb`.
function glintStep(rgb) {
    let best = Infinity;
    let pick = rgb;
    for (const ramp of GLINT_RAMPS) {
        for (let k = 0; k < ramp.length; k++) {
            const c = ramp[k];
            const d = (rgb[0] - c[0]) ** 2 + (rgb[1] - c[1]) ** 2 + (rgb[2] - c[2]) ** 2;
            if (d < best) {
                best = d;
                pick = k + 1 < ramp.length ? ramp[k + 1] : (ramp === WET ? c : GLINT_TOP);
            }
        }
    }
    return rampLum(pick) >= rampLum(rgb) ? pick : rgb;
}

/**
 * §4.11 — the lightning sheen scalar for `RoofWeather.sync` from this
 * frame's `stormStrikeAt` result: 1 during the flash's peak step (the first
 * 83 ms, FLASH_STEPS[0]), else 0; always 0 with motion off (reduced motion
 * never strikes).
 */
export function roofLightningSheen(strike, motionScale = 1) {
    return strike?.active === true && strike.step === 0 && Number(motionScale) > 0 ? 1 : 0;
}

/** Wetness → wet-course quantum 0 (dry) … ROOF_WET_QUANTA. */
export function roofWetQuantum(wetness) {
    const wet = Number(wetness) || 0;
    if (wet <= WET_FLOOR) return 0;
    return Math.max(1, Math.min(ROOF_WET_QUANTA, Math.ceil(wet * ROOF_WET_QUANTA - 1e-9)));
}

// The snow stop of a texel on a pitch whose light (mean slate rank) is
// `plane`: the roof's lit pitch (`top`) at the top stop, one stop down per
// PLANE_STEP darker to at most two stops down, 2x2-dithered only right at
// the step, so the planes of a full cover keep the baked upper-left key.
function planeStop(plane, top, x, y) {
    return Math.max(2, Math.min(4, 4 - Math.round((top - plane) / PLANE_STEP + bayer2(x, y) * 0.3)));
}

function windowThaw(windows, warmRooms, x, y, wetQ) {
    if (!warmRooms || !windows) return 0;
    let melt = 0;
    for (let k = 0; k < windows.length; k++) {
        if (!(warmRooms & (1 << k))) continue;
        const pane = windows[k];
        const gap = pane.top - y;
        if (gap < 1 || gap > 28) continue;
        const dx = Math.abs(x - pane.left - pane.w / 2);
        melt = Math.max(melt, 5 + Math.floor(wetQ / 2) - Math.floor(dx / 2) - Math.floor(gap / 12));
    }
    return melt;
}

// The shaded lower edge catches a roll of snow above the dark fascia.
// Step its crest in short runs, with one blue-grey row for its underside.
// At a warm pane, melt a shallow 2:1 scallop into that roll. Only slate
// gets a wet edge and reflected warmth. Glass and trim stay untouched.
function paintEaveCourses(map, bucket, wetQ, wet, warmRooms, put) {
    for (const lip of map.lips) {
        const { x, y, length, shady } = lip;
        const cell = hash2(x >> 3, y >> 4);
        const melt = windowThaw(map.windows, warmRooms, x, y, wetQ);
        const drift = Math.min(length, Math.max(melt + 1, bucket + (shady ? 2 : 0) + (cell % 3)));
        for (let i = 0; i < (bucket ? drift : 1); i++) {
            const p = (y - i) * map.width + x;
            if (map.cls[p] !== SLATE && !(map.cls[p] === JOINT && map.thin[p])) continue;
            if (melt && i <= melt) {
                if (map.cls[p] !== SLATE) continue;
                // A narrow apricot reflection in the wet bevel, below
                // the pale rim. The patch carries no emission or bloom.
                const bevel = melt >= 3 ? PANE_REFLECTION : WET[2];
                put(x, y - i, i === melt ? WARM_SNOW : i === melt - 1 ? bevel : WET[0]);
            } else if (bucket) {
                const stop = i === 0 ? 0 : i === 1 ? 2 : i === drift - 1 ? 4 : shady ? 2 : 3;
                put(x, y - i, SNOW[stop]);
            } else if (wetQ >= 2 && map.cls[p] === SLATE && cell % 5 < wetQ - 1) {
                put(x, y, wet);
            }
        }
    }
}

/**
 * Pure: paints the weather of `map` at (`bucket`, `wetQ`) into `out`, an
 * RGBA byte array of the map's bounding box (map.w × map.h), or of `box`
 * when given, transparent where nothing lies. `lightning` > 0 (the
 * lightning flash peak, §4.11) steps the wet course one `wetSlate` stop up,
 * capped at the top stop. Returns the texels written.
 */
export function paintRoofWeather(map, albedo, out, { bucket = 0, wetQ = 0, glint = '', lit = null, litKey = '', box = null, lightning = 0, windSide = 0, warmRooms = 0 } = {}) {
    const depth = COURSE_DEPTH[Math.max(0, Math.min(4, bucket | 0))];
    const capDepth = CAP_DEPTH[Math.max(0, Math.min(4, bucket | 0))];
    const q = Math.max(0, Math.min(ROOF_WET_QUANTA, wetQ | 0));
    // §4.11 — the lightning flash's sheen steps the wet course one stop up.
    const wet = q > 0 ? WET[Math.min(WET_TOP, q - 1 + (lightning > 0 ? 1 : 0))] : null;
    const sheen = WET_SHEEN[q];
    const { width, cls, rank, plane, planeTop, row, run, fromTop, cap, edge, thin, trimmed } = map;
    const share = Math.max(0, Math.min(4, bucket | 0)) / 4;
    // The eave is where the roof ends on a wall or open sky; trim (a
    // cornice, a gold ring) is still roof, so the snow runs down to it.
    const offRoof = (y, p) => y >= map.height || (cls[p] === NONE && !trimmed[p]);
    let written = 0;
    // `out` addresses `box` when given (a glint-only run box, or the roof
    // and icicle box of a winter patch), else the map's own box.
    const ox = box ? box.left : map.left;
    const oy = box ? box.top : map.top;
    const ow = box ? box.w : map.w;
    const put = (x, y, c) => {
        const o = ((y - oy) * ow + (x - ox)) * 4;
        if (!out[o + 3]) written++;
        out[o] = c[0];
        out[o + 1] = c[1];
        out[o + 2] = c[2];
        out[o + 3] = 255;
    };
    // A dry glint only needs the short run below, never a full roof scan.
    const rows = depth || wet ? map.h : 0;
    for (let y = map.top; y < map.top + rows; y++) {
        for (let x = map.left; x < map.left + map.w; x++) {
            const p = y * width + x;
            const c = cls[p];
            if (depth && c !== NONE) {
                // The eave keeps its slate: roof texels with no roof one or
                // two rows below.
                const below1 = y + 1 < map.height ? cls[p + width] : NONE;
                const eave = offRoof(y + 1, p + width) || offRoof(y + 2, p + 2 * width);
                if (!eave) {
                    // The pitch's stop, dithered 2x2 where two pitches meet,
                    // one stop up or down on the texel's own highlight or
                    // shadow line.
                    let stop = planeStop(plane[p], map.planeTop, x, y);
                    // A slate course fills `depth` rows from its lip; a long
                    // smooth pitch fills the same share of its run, so a
                    // sheet roof takes a cap that grows down from the ridge,
                    // and so does every column of a metal roof (`map.pitch`),
                    // joints and all. The next row is an ordered 2x2 dither.
                    let lies = false;
                    if (c === SLATE || (map.pitch && thin[p])) {
                        const reach = Math.max(depth, Math.floor(run[p] * share));
                        lies = row[p] < reach || (row[p] === reach && ((x + y) & 1) === 0);
                    }
                    // A ridge facing into the knot wind collects a denser
                    // crest. Test a few texels upwind on this very pitch,
                    // keeping the ridge fixed while gusts pass.
                    if (windSide && fromTop[p] < bucket + 3 && (c === SLATE || thin[p])) {
                        const upwind = x - windSide * 6;
                        if (upwind < 0 || upwind >= width || cls[y * width + upwind] === NONE) {
                            put(x, y, SNOW[fromTop[p] < 2 ? 4 : Math.min(4, stop + 1)]);
                            continue;
                        }
                    }
                    if (c === SLATE && lies) {
                        if (rank[p] > plane[p] + DETAIL_RANK) stop += 1;
                        else if (rank[p] < plane[p] - DETAIL_RANK) stop -= 1;
                        // A full cover: the texel over a joint steps down for thickness.
                        if (depth === Infinity && below1 === JOINT) stop -= 1;
                        put(x, y, SNOW[Math.max(0, Math.min(4, stop))]);
                        continue;
                    }
                    if (c === JOINT && thin[p] && (depth === Infinity || lies)) {
                        // A buried joint, three stops under its pitch, so the
                        // courses still read through the cover; a lone speck
                        // lies flush with it. Only thin joints: glass and
                        // openings stay bare.
                        put(x, y, SNOW[Math.max(0, thin[p] === LONE ? stop : stop - 3)]);
                        continue;
                    }
                }
            }
            if (capDepth && cap[p] >= 0) {
                const k = cap[p] & (CAP_STEEP - 1);
                const reach = cap[p] >= CAP_STEEP ? capDepth - 1 : capDepth;
                if (k < reach) {
                    // The sky-facing row is the lit stop, the rows under it
                    // step down for thickness.
                    put(x, y, SNOW[4 - Math.min(2, k)]);
                    continue;
                }
            }
            if (!wet || c !== SLATE || rank[p] < WET_MIN_RANK) continue;
            if (edge[p]) {
                put(x, y, wet);
            } else if (fromTop[p] < sheen && row[p] % 3 === 0 && plane[p] >= planeTop - PLANE_STEP && (((x >> 1) + y) & 1) === 0) {
                // Sky caught on a lit pitch's course lips under the ridge, in 2-texel cells.
                put(x, y, WET[3]);
            }
        }
    }
    if ((depth || q >= 2) && map.lips?.length) paintEaveCourses(map, bucket, q, wet, warmRooms, put);
    // EN-6: the low-sun run, over the wet course (never under snow: the
    // side is '' while snow lies).
    // `box` (a glint-only patch) addresses `out` as that box instead of
    // the map's, so a dry roof's patch is the run's few texels only.
    if (glint && !(bucket > 0)) {
        for (const p of roofGlintRun(map, glint, lit, litKey)) {
            const x = p % width;
            const y = (p - x) / width;
            const o = ((y - oy) * ow + (x - ox)) * 4;
            // Step from what the texel shows: the wet course where it lies.
            const shown = out[o + 3] ? [out[o], out[o + 1], out[o + 2]] : [albedo[p * 4], albedo[p * 4 + 1], albedo[p * 4 + 2]];
            const c = glintStep(shown);
            out[o] = c[0];
            out[o + 1] = c[1];
            out[o + 2] = c[2];
            if (!out[o + 3]) written++;
            out[o + 3] = 255;
        }
    }
    return written;
}

/**
 * Pure: the drip strip of `map` — ROOF_DRIP_FRAMES frames side by side, each
 * `box.w × box.h`, every point at its own phase. Returns `{ data, box }` or
 * null when the roof has no drip points.
 */
function paintRoofDrips(map) {
    if (!map?.drips?.length) return null;
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (const d of map.drips) {
        x0 = Math.min(x0, d.x);
        x1 = Math.max(x1, d.x);
        y0 = Math.min(y0, d.y + 1);
        y1 = Math.max(y1, d.y + d.reach);
    }
    const box = { left: x0, top: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
    const stripW = box.w * ROOF_DRIP_FRAMES;
    const data = new Uint8ClampedArray(stripW * box.h * 4);
    const set = (x, y, c) => {
        if (y < 0 || y >= box.h) return;
        const o = (y * stripW + x) * 4;
        data[o] = c[0];
        data[o + 1] = c[1];
        data[o + 2] = c[2];
        data[o + 3] = 255;
    };
    for (let f = 0; f < ROOF_DRIP_FRAMES; f++) {
        for (const d of map.drips) {
            const step = DRIP_FALL[(f + d.phase) % ROOF_DRIP_FRAMES];
            if (!step || step[0] >= d.reach) continue;
            const x = f * box.w + d.x - box.left;
            const head = d.y + step[0] - box.top;
            // The head, its tail texel(s) above it (never up into the eave),
            // and the dark texel under it.
            set(x, head, step[1] === 3 ? DRIP_BEAD : WET[step[1]]);
            for (let t = 1; t <= step[2] && step[0] - t > 0; t++) set(x, head - t, WET[3]);
            set(x, head + 1, DRIP_SHADE);
            // The strand necks and separates. A second bead stays on the lip.
            if (step[0] >= 5) set(x, d.y + 1 - box.top, WET[2]);
        }
    }
    return { data, box };
}

/**
 * Pure: snow on a prop's roof, in place. Returns the texels changed. Used by
 * PropWinter for props with a `roof`: `true` (the well: the slate colour
 * rule) or `{ poly | polys, sheet, caps }` — the roof's polygon (or several:
 * the gatehouse's two cones) in sprite px (tile colours and ink inside it
 * are roof; a `sheet` takes all of it as one smooth cloth; no polygon, no
 * roof texels), and `caps` for silhouette caps on crenels and copings.
 */
export function roofSnowPixels(data, width, height, bucket, roof = true) {
    if (!(bucket > 0) || !roof) return 0;
    const spec = roof === true ? null : roof;
    const region = spec ? polygonMask(spec.polys || (spec.poly ? [spec.poly] : []), width, height) : null;
    const map = roofWeatherMap({ width, height, albedo: data, region, sheet: spec?.sheet === true, caps: spec?.caps === true });
    if (!map) return 0;
    const out = new Uint8ClampedArray(map.w * map.h * 4);
    const written = paintRoofWeather(map, data, out, { bucket });
    for (let y = 0; y < map.h; y++) {
        for (let x = 0; x < map.w; x++) {
            const o = (y * map.w + x) * 4;
            if (!out[o + 3]) continue;
            const i = ((y + map.top) * width + x + map.left) * 4;
            data[i] = out[o];
            data[i + 1] = out[o + 1];
            data[i + 2] = out[o + 2];
        }
    }
    return written;
}

// 1 on the texels whose centres lie inside any of `polys` ([[[x, y], …]],
// sprite px).
function polygonMask(polys, width, height) {
    const mask = new Uint8Array(width * height);
    for (const poly of polys) {
        for (let y = 0; y < height; y++) {
            const py = y + 0.5;
            for (let x = 0; x < width; x++) {
                const px = x + 0.5;
                let inside = false;
                for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
                    const [xi, yi] = poly[i];
                    const [xj, yj] = poly[j];
                    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
                }
                if (inside) mask[y * width + x] = 1;
            }
        }
    }
    return mask;
}

function readPixels(image, w, h) {
    if (!image || typeof document === 'undefined') return null;
    const canvas = canvasOf(w, h);
    try {
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('Roof weather needs a 2D canvas');
        ctx.drawImage(image, 0, 0);
        return ctx.getImageData(0, 0, w, h).data;
    } finally {
        releaseCanvasBackingStore(canvas);
    }
}

// Keep readbacks out of the sidecar promise burst too. Only the finished
// map (including its channel crops) is visible to patch and drip callers.
function* mapSteps(type, entry, width, height, albedo, occluder, materialImage, emissiveImage) {
    const pixels = readPixels(albedo, width, height);
    yield;
    const surface = readPixels(occluder, width, height);
    yield;
    const material = readPixels(materialImage, width, height);
    yield;
    const emissive = readPixels(emissiveImage, width, height);
    yield;
    const map = yield* classifyRoof({ type, width, height, albedo: pixels, occluder: surface, material, emissive });
    if (map) {
        map.albedo = pixels;
        // A split landmark's horizon: the glint run keeps to one half.
        map.horizonY = entry?.splitForOcclusion && Number.isFinite(Number(entry.horizonY)) ? Number(entry.horizonY) : null;
        const crop = (image, area = map) => {
            if (!image) return null;
            const canvas = canvasOf(area.w, area.h);
            canvas.getContext('2d', { willReadFrequently: true }).drawImage(image, area.left, area.top, area.w, area.h, 0, 0, area.w, area.h);
            return canvas;
        };
        yield;
        map.channels = { material: crop(materialImage), occluder: crop(occluder) };
        // W2.4 — the winter patch's crops: the roof and the eave
        // rows its icicles hang in (the wall's own material and
        // surface code under them, so every backend shades them as
        // the texels they cover); null when it has none.
        map.iceChannels = map.icicles?.length
            ? { material: crop(materialImage, map.iceBox), occluder: crop(occluder, map.iceBox) }
            : null;
    }
    return map;
}

function* verdictSteps(map, shade, side, key) {
    const lit = yield* sunSteps(map, shade);
    // Populate the run cache here so the first lit frame only blits the box.
    yield* glintSteps(map, side, lit, key);
    return lit;
}

// The (dx, dy, w, h) crop of a roof map's channel canvases (material,
// occluder), for a glint-only patch.
function cropChannels(channels, dx, dy, w, h) {
    if (!channels) return null;
    const crop = (canvas) => {
        if (!canvas) return null;
        const out = canvasOf(w, h);
        out.getContext('2d').drawImage(canvas, dx, dy, w, h, 0, 0, w, h);
        return out;
    };
    return { material: crop(channels.material), occluder: crop(channels.occluder) };
}

function releaseChannels(channels) {
    releaseCanvasBackingStore(channels?.material);
    releaseCanvasBackingStore(channels?.occluder);
}

function canvasOf(w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    return canvas;
}

/**
 * The per-renderer roof weather: `sync` once a frame after the ground state;
 * `patch(type)` answers the landmark's snow/wet canvas for the current state
 * and `drip(type)` its drip strip frame, or null (clear weather draws
 * nothing, so a dry roof is the authored sprite).
 */
export class RoofWeather {
    constructor(assets, glassGate = null) {
        this.assets = assets;
        this.glassGate = glassGate;
        this.windSide = 0;
        this.bucket = 0;
        this.wetQ = 0;
        this.glint = '';
        this.raining = false;
        // W2.4 — eave icicles hang (snow bucket >= ICICLE_BUCKET, no liquid
        // precipitation); the eaves drip while it rains or a lying snow
        // thaws (`dripping`); §4.11 the lightning flash's wet sheen.
        this.icicles = false;
        this.dripping = false;
        this.sheen = 0;
        this.dripFrame = 0;
        this._maps = new Map();
        this._patches = new Map();
        this._drips = new Map();
        this._verdicts = new Map();
        this._jobs = [];
        this._frame = null;
    }

    // One budget for the whole renderer, even when all sidecars resolve
    // together. Finish a roof before starting the next to bound scratch
    // storage and let the first completed roofs appear immediately.
    _enqueue(steps, current, publish, failed) {
        if (typeof requestAnimationFrame !== 'function') {
            // Node canvas fixtures have no frame loop.
            publish(finish(steps));
            return;
        }
        this._jobs.push({ steps, current, publish, failed });
        if (this._frame === null) this._frame = requestAnimationFrame(() => this._advance());
    }

    _advance() {
        const deadline = performance.now() + ROOF_SLICE_MS;
        while (this._jobs.length && performance.now() < deadline) {
            const job = this._jobs[0];
            if (!job.current()) {
                this._jobs.shift();
                continue;
            }
            try {
                const result = job.steps.next();
                if (!result.done) continue;
                job.publish(result.value);
            } catch (error) {
                job.failed(error);
            }
            this._jobs.shift();
        }
        this._frame = this._jobs.length ? requestAnimationFrame(() => this._advance()) : null;
    }

    get hasPendingWork() {
        return this._jobs.length > 0;
    }

    get key() {
        return `${this.bucket}|${this.wetQ}|${this.glint}${this.icicles ? '|ice' : ''}${this.sheen ? '|sheen' : ''}${this.windSide ? '|wind' + this.windSide : ''}`;
    }

    /**
     * `atmosphere` (its `effectiveDate` and `weather.precipitation`), the
     * C-W2 `ground` state, the renderer's motion scale and MotionClock time.
     * `lightningSheen` (§4.11): > 0 during the lightning flash's peak step
     * (`roofLightningSheen`); it lifts the wet course one stop, never under
     * reduced motion.
     */
    sync(atmosphere, ground, motionScale = 1, motionTimeMs = 0, lightningSheen = 0) {
        const precipitation = atmosphere?.weather?.precipitation == null ? 0 : liquidPrecipitation(atmosphere);
        const raining = precipitation > PRECIPITATING;
        // Live rain wets the slate at once; the ground state keeps it wet
        // after (the same rule as the street's `_surfaceWetness`).
        const wetness = Math.max(raining ? precipitation : 0, Number(ground?.wetness) || 0);
        this.bucket = snowBucketOf(ground?.snowCover);
        this.windSide = this.bucket && atmosphere?.weather ? Math.sign(baseWindX(atmosphere.weather)) : 0;
        this.wetQ = roofWetQuantum(Math.max(wetness, this.bucket ? Number(ground?.thaw) || 0 : 0));
        const glint = roofGlintSide(atmosphere, this.bucket);
        if (glint !== this.glint) this._verdicts.clear();
        this.glint = glint;
        this.raining = raining && motionScale > 0;
        this.icicles = this.bucket >= ICICLE_BUCKET && !raining;
        // A lying snow that thaws (wet with no rain) drips from the eaves.
        this.dripping = this.raining || (this.icicles && this.wetQ > 0 && motionScale > 0);
        this.sheen = this.wetQ > 0 && motionScale > 0 && Number(lightningSheen) > 0 ? 1 : 0;
        this.dripFrame = Math.floor(Math.max(0, Number(motionTimeMs) || 0) / ROOF_DRIP_STEP_MS) % ROOF_DRIP_FRAMES;
    }

    // The weather map of `type`, loading its sidecars on first use (null
    // until ready and for landmarks with nothing that takes weather).
    map(type) {
        const assets = this.assets;
        const version = assets?.assetVersion || '';
        const cached = this._maps.get(type);
        let delay = ROOF_SIDECAR_RETRY_MS;
        if (cached !== undefined) {
            if (!cached?.status) return cached;
            if (cached.assets === assets && cached.version === version) {
                if (cached.status === 'loading' || Date.now() < cached.retryAt) return null;
                delay = cached.delay;
            }
            this._maps.delete(type);
        }
        const id = `building.${type}`;
        const albedo = assets?.get?.(id);
        const dims = assets?.getDims?.(id);
        const entry = assets?.getEntry?.(id);
        if (!albedo || !dims || typeof document === 'undefined') return null;
        // Without the surface channel there is no roof class to paint.
        if (entry?.surfaceCode !== true || entry.occluderSidecar !== true) {
            this._maps.set(type, null);
            return null;
        }
        const pending = { status: 'loading', assets, version };
        this._maps.set(type, pending);
        const retry = () => {
            if (this._maps.get(type) !== pending) return;
            this._maps.set(type, {
                ...pending,
                status: 'retry',
                retryAt: Date.now() + delay,
                delay: Math.min(delay * 2, ROOF_SIDECAR_RETRY_MAX_MS),
            });
        };
        const current = () => {
            if (this._maps.get(type) !== pending) return false;
            if (this.assets === assets && (assets.assetVersion || '') === version) return true;
            this._maps.delete(type);
            return false;
        };
        const companion = async (channel) => {
            if (entry[`${channel}Sidecar`] !== true) return null;
            return assets.getCompanion?.(id, channel) || loadImage(sidecarUrl(albedo, channel));
        };
        Promise.all([
            companion('occluder'),
            companion('material'),
            companion('emissive'),
        ]).then(([occluderImage, materialImage, emissiveImage]) => {
            if (!current()) return;
            if (!occluderImage || (entry.materialSidecar === true && !materialImage) || (entry.emissiveSidecar === true && !emissiveImage)) {
                return retry();
            }
            const width = dims.w;
            const height = dims.h;
            const sized = (image) => (image && image.width === width && image.height === height ? image : null);
            const occluder = sized(occluderImage);
            if (!occluder) {
                this._maps.set(type, null);
                return;
            }
            const steps = mapSteps(type, entry, width, height, albedo, occluder, sized(materialImage), sized(emissiveImage));
            this._enqueue(steps, current, map => this._maps.set(type, map), retry);
        }).catch(retry);
        return null;
    }

    /**
     * The snow / wet-course / low-sun glint patch of `type`: `{ canvas, left,
     * top, w, h, key, revision, channels }` in sprite texels, or null in
     * clear, dry weather with no low sun.
     */
    patch(type, shade = null) {
        if (!this.bucket && !this.wetQ && !this.glint) return null;
        const map = this.map(type);
        if (!map?.albedo) return null;
        // `shade`: `{ ox, oy, sweep, facets }` (BuildingSprite.roofPatchFor):
        // the sprite's world top-left, the sun's sweep and the massing, for
        // the sun verdict (roofSunVerdict), cached per sweep and position.
        let litKey = this.glint && shade?.sweep ? `${shade.sweep.key}|${shade.ox},${shade.oy}` : '';
        // Cache by panes, never by the per-frame shimmer or worker state.
        let warmRooms = 0;
        if (this.bucket && this.glassGate) {
            map.windows ??= (getBuildingRoomProfile(type)?.slots || []).map(rect => windowRectBounds(rect));
            for (let k = 0; k < map.windows.length; k++) {
                if (this.glassGate(type, k) >= 0.35) warmRooms |= 1 << k;
            }
        }
        let glint = this.glint;
        let lit = null;
        if (litKey) {
            let verdict = this._verdicts.get(type);
            if (verdict?.key !== litKey || verdict.side !== glint) {
                const previousLit = verdict && verdict.side === glint ? (verdict.lit || verdict.previousLit || null) : null;
                const previousLitKey = previousLit ? (verdict.lit ? verdict.key : verdict.previousLitKey) : '';
                verdict = { key: litKey, side: glint, lit: null, previousLit, previousLitKey };
                this._verdicts.set(type, verdict);
                this._enqueue(verdictSteps(map, shade, glint, litKey),
                    () => this._verdicts.get(type) === verdict,
                    ready => { verdict.lit = ready; verdict.previousLit = null; },
                    () => this._verdicts.delete(type));
            }
            lit = verdict.lit || verdict.previousLit || null;
            if (!verdict.lit) litKey = verdict.previousLitKey;
            // Never light an unverified pitch. Keep the previous verified verdict
            // (or wet course) visible until this sweep is ready.
            if (!lit) {
                if (!this.wetQ) return null;
                glint = '';
            }
        }
        const key = `${this.key}|${litKey}|${warmRooms}`;
        let entry = this._patches.get(type);
        if (entry?.key === key) return entry.empty ? null : entry;
        // EN-6: a dry, snowless roof patches only the glint run's box (at
        // most ROOF_GLINT_BOX), with its own channel crops; weather keeps the
        // whole roof box.
        const glintOnly = !this.bucket && !this.wetQ;
        const box = glintOnly ? roofGlintBox(map, roofGlintRun(map, glint, lit, litKey)) : null;
        if (glintOnly && !box) {
            if (entry) {
                entry.key = key;
                entry.empty = true;
            }
            return null;
        }
        // W2.4 — a winter patch with icicles covers the roof and the eave
        // rows they hang in (`map.iceBox`), with its own channel crops.
        const ice = !box && this.icicles && map.icicles?.length > 0 && map.iceChannels !== undefined;
        const area = box || (ice ? map.iceBox : { left: map.left, top: map.top, w: map.w, h: map.h });
        if (!entry || entry.left !== area.left || entry.top !== area.top || entry.w !== area.w || entry.h !== area.h) {
            if (entry) {
                releaseCanvasBackingStore(entry.canvas);
                if (entry.cropped) releaseChannels(entry.channels);
            }
            entry = {
                canvas: canvasOf(area.w, area.h),
                ...area,
                key: '',
                revision: entry ? entry.revision : 0,
                cropped: !!box,
                channels: box ? cropChannels(map.channels, area.left - map.left, area.top - map.top, area.w, area.h)
                    : ice ? map.iceChannels : map.channels,
                empty: false,
            };
            this._patches.set(type, entry);
        }
        const ctx = entry.canvas.getContext('2d', { willReadFrequently: true });
        const image = ctx.createImageData(area.w, area.h);
        let written = paintRoofWeather(map, map.albedo, image.data, {
            bucket: this.bucket, wetQ: this.wetQ, glint, lit, litKey, box: box || area, lightning: this.sheen,
            windSide: this.windSide, warmRooms,
        });
        if (ice) written += paintRoofIcicles(map, image.data, { bucket: this.bucket, wetQ: this.wetQ, warmRooms, box: area });
        ctx.putImageData(image, 0, 0);
        entry.key = key;
        entry.empty = written === 0;
        entry.revision++;
        return entry.empty ? null : entry;
    }

    // The sculpted winter overlay sits above the weather patch. Reserve
    // just the slate over room panes for the dynamic snow lip underneath.
    // Cut once per source (including the inspection cutaway), so a room
    // changing its light never creates a new seasonal texture.
    winterLayer(type, layer) {
        const map = this._maps.get(type);
        if (!map?.windows?.length || map.width !== layer.w || map.height !== layer.h) return layer;
        const cache = map.winterLayers ||= new WeakMap();
        const cached = cache.get(layer.canvas);
        if (cached) return cached;
        const canvas = canvasOf(layer.w, layer.h);
        const ctx = canvas.getContext('2d');
        if (!ctx) return layer;
        ctx.drawImage(layer.canvas, 0, 0);
        for (const { x, y, length } of map.lips) {
            const melt = windowThaw(map.windows, -1, x, y, ROOF_WET_QUANTA);
            if (!melt) continue;
            for (let i = 0; i <= melt && i < length; i++) {
                if (map.cls[(y - i) * map.width + x] === SLATE) ctx.clearRect(x, y - i, 1, 1);
            }
        }
        const exposed = { ...layer, canvas, revision: layer.revision + ':eaves' };
        cache.set(layer.canvas, exposed);
        return exposed;
    }

    /**
     * The drip strip of `type` while it rains (never under reduced motion):
     * `{ canvas, left, top, w, h, sx, frames }` (the frame at `sx`), or null.
     */
    drip(type) {
        if (!this.dripping || (type === 'mine' && !this.icicles)) return null;
        const map = this.map(type);
        if (!map?.drips?.length) return null;
        let entry = this._drips.get(type);
        if (!entry) {
            const strip = paintRoofDrips(map);
            if (!strip) return null;
            const canvas = canvasOf(strip.box.w * ROOF_DRIP_FRAMES, strip.box.h);
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            const image = ctx.createImageData(canvas.width, canvas.height);
            image.data.set(strip.data);
            ctx.putImageData(image, 0, 0);
            entry = { canvas, ...strip.box, sx: 0, frames: ROOF_DRIP_FRAMES };
            this._drips.set(type, entry);
        }
        entry.sx = this.dripFrame * entry.w;
        return entry;
    }

    getCanvasBudget() {
        let volatilePixels = 0;
        const pixels = channels => canvasPixelCount(channels?.material) + canvasPixelCount(channels?.occluder);
        for (const map of this._maps.values()) volatilePixels += pixels(map?.channels) + pixels(map?.iceChannels);
        for (const entry of this._patches.values()) volatilePixels += canvasPixelCount(entry.canvas) + (entry.cropped ? pixels(entry.channels) : 0);
        for (const entry of this._drips.values()) volatilePixels += canvasPixelCount(entry.canvas);
        return { volatilePixels };
    }

    release() {
        if (this._frame !== null) globalThis.cancelAnimationFrame?.(this._frame);
        this._frame = null;
        this._jobs.length = 0;
        for (const map of this._maps.values()) {
            releaseChannels(map?.channels);
            releaseChannels(map?.iceChannels);
        }
        for (const entry of this._patches.values()) {
            releaseCanvasBackingStore(entry.canvas);
            if (entry.cropped) releaseChannels(entry.channels);
        }
        for (const entry of this._drips.values()) releaseCanvasBackingStore(entry.canvas);
        this._patches.clear();
        this._drips.clear();
        this._maps.clear();
        this._verdicts.clear();
    }
}
