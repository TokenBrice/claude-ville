// 3.8 — Harbor hulls at art resolution, as resident records.
//
// Every hull class ships as a 5-frame roll strip baked offline at scale 1
// (`scripts/sprites/bake-harbor-hulls.mjs`: -3°, -1.5°, 0, +1.5°, +3° with
// cleanEdge, frame 2 = the authored sprite, a 1-px waterline lip on the
// contact row). The runtime picks a view, a frame and a whole-texel
// position; it never rotates or scales a hull.
//
// Phase 3.5 — directional hulls. A hull faces one of four diagonals (SW, SE,
// NW, NE: the strip is `[direction][roll]`). The manifest lists the views a
// strip authors (`directions`, five roll frames each, in strip order;
// default the one view its `bowFacing` names: west = SW, east = SE); every
// other view is the mirror of its partner (SW ↔ SE, NW ↔ NE) or, while the
// art has no view for that side, the authored view nearest it. Mirrored
// strips are baked once into cached canvases with their anchor, mastheads
// and livery/reflection caches keyed by direction. On the resident path a hull is a V9 record
// (painter depth, the scene grade, lamp light, footprint occlusion) with a
// `reflect` twin in the ground band and a V-wake stamp record under it; the
// Canvas fallback draws the same frames, graded through cached tinted
// canvases when it lands on the ungraded overlay (the WildlifeRenderer
// pattern), plus a cached mirrored reflection.

import { BAYER4 } from '../../domain/utils/ColorMath.js';
import { ART_RAMPS } from '../../config/artPalette.js';
import { applyGradeToRgb } from './GradeEvaluator.js';
import { materialClassId } from './MaterialRegistry.js';
import { ALPHA_QUANTA, WAKE_TAPER_FULL, wakeTaperParams, wakeV } from './EffectStamps.js';
// CoastBake imports EmitterCuts, which imports this module: every CoastBake
// binding below is read at call time only, never while the module evaluates.
import {
    COAST_FIELD_FLAGS,
    OCEAN_HORIZON_WORLD_Y,
    OPEN_SEA_STOPS,
    openSeaDepthAt,
    openSeaStopAt,
} from './CoastBake.js';
import { MAP_SIZE, TILE_HEIGHT, TILE_WIDTH } from '../../config/constants.js';

export const HULL_ROLL_FRAMES = 5;
const HULL_ROLL_STEP_DEG = 1.5;
const HULL_ROLL_CENTRE = 2;
const TIMBER = materialClassId('timber');
// W6.3 — the tide overlays' matter: the quay's wet course is stone, the
// sandbar is earth.
const TIDE_LAYER_MATERIALS = Object.freeze({ stone: materialClassId('stone'), earth: materialClassId('earth') });
// Wake foam is matter on the water, not a water stop: the water shader's
// stop cycle would swallow a foam-coloured texel, so it grades as unlit foam.
const FOAM_MATERIAL = materialClassId('unlit');
// Canvas reflection: the same three alpha courses 3.7's baked statics use,
// every fifth row dropped, 38 % toward the local (mid shallow) water stop.
const REFLECTION_ALPHAS = Object.freeze([0.42, 0.28, 0.16]);
const REFLECTION_STOP = hexRgb(ART_RAMPS.shallowWater[1]);
const REFLECTION_TOWARD_STOP = 0.38;
// One foam pair every harbor wake shares (hull wakes, collars, the release
// sloop's chevrons in HarborTraffic).
export const WAKE_FOAM = '#c8e4de';
// Crisp seafoam crest for sailing wakes and moored hull waterline collars.
// Every baked hull strip, SW and NW alike, carries the same 1-px `#91b2a8`
// keel lip (pre-relaxation `shallowWater[2]`; bake-harbor-hulls.mjs bakes that
// colour, never the live stop), which sits cleanly under dark hulls and
// directly above this moored collar without visible mismatch.
export const WAKE_CREST = '#eaf4f0';
const COLLAR_FOAM_RGB = hexRgb(WAKE_FOAM);
const COLLAR_CREST_RGB = hexRgb(WAKE_CREST);
const GRADE_PROBES = Object.freeze([[0.92, 0.94, 0.95], [0.5, 0.5, 0.5], [0.45, 0.62, 0.8]]);
// Hold the eight pennants across a convoy's headings and hull tiers.
const LIVERY_CACHE_LIMIT = 192;
const WAKE_CACHE_LIMIT = 96;
// The one 4×4 Bayer order every harbor dither shares (reflection courses,
// the 4-step hull dissolve, lamp haloes).
export { BAYER4 };
const DISSOLVE_MASK_CACHE_LIMIT = 36;
// Graded copies the ungraded overlay keeps per grade bucket (hull strips at
// each dissolve level, collars, reflections, wakes, tide layers), LRU.
const TINT_CACHE_LIMIT = 96;

function hexRgb(hex) {
    const n = parseInt(String(hex).slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// `roll` in degrees → strip frame index (2 = upright).
export function rollFrameIndex(rollDeg) {
    const step = Math.max(-2, Math.min(2, Math.round((Number(rollDeg) || 0) / HULL_ROLL_STEP_DEG)));
    return step + HULL_ROLL_CENTRE;
}

export const HULL_DIRECTIONS = Object.freeze(['sw', 'se', 'nw', 'ne']);
const MIRROR_DIRECTION = Object.freeze({ sw: 'se', se: 'sw', nw: 'ne', ne: 'nw' });
const SAME_SIDE_DIRECTION = Object.freeze({ sw: 'nw', nw: 'sw', se: 'ne', ne: 'se' });
const WEST_DIRECTIONS = new Set(['sw', 'nw']);
// Screen angle (world px, y down) of travel along each tile diagonal.
const DIRECTION_ANGLES = Object.freeze({
    se: Math.atan2(16, 32),
    sw: Math.atan2(16, -32),
    nw: Math.atan2(-16, -32),
    ne: Math.atan2(-16, 32),
});
const HEADING_HYSTERESIS = 20 * Math.PI / 180;

function angleBetween(a, b) {
    const d = Math.abs(a - b) % (Math.PI * 2);
    return d > Math.PI ? Math.PI * 2 - d : d;
}

// Screen travel (world px) → the hull view nearest it. The current view
// holds until another is HEADING_HYSTERESIS nearer, so a weaving course never
// flickers it.
export function hullHeadingDirection(vx, vy, current = null) {
    const angle = Math.atan2(vy, vx);
    let best = 'sw';
    let bestDistance = Infinity;
    for (const direction of HULL_DIRECTIONS) {
        const distance = angleBetween(angle, DIRECTION_ANGLES[direction]);
        if (distance < bestDistance) {
            best = direction;
            bestDistance = distance;
        }
    }
    if (current && current !== best && DIRECTION_ANGLES[current] !== undefined
        && angleBetween(angle, DIRECTION_ANGLES[current]) - bestDistance < HEADING_HYSTERESIS) return current;
    return best;
}

// The views a manifest entry authors, in strip order.
export function hullAuthoredDirections(entry = {}) {
    const listed = Array.isArray(entry?.directions)
        ? entry.directions.map(item => String(item).toLowerCase()).filter(item => MIRROR_DIRECTION[item])
        : [];
    if (listed.length) return listed;
    return [String(entry?.bowFacing || 'west').toLowerCase() === 'east' ? 'se' : 'sw'];
}

// How `direction` is drawn: from which authored view, mirrored or not.
export function hullDirectionSource(entry, direction = 'sw') {
    const authored = hullAuthoredDirections(entry);
    const wanted = MIRROR_DIRECTION[direction] ? direction : 'sw';
    const candidates = [
        [wanted, false],
        [MIRROR_DIRECTION[wanted], true],
        [SAME_SIDE_DIRECTION[wanted], false],
        [MIRROR_DIRECTION[SAME_SIDE_DIRECTION[wanted]], true],
    ];
    for (const [source, mirrored] of candidates) {
        const index = authored.indexOf(source);
        if (index >= 0) return { source, mirrored, index, count: authored.length };
    }
    return { source: authored[0], mirrored: false, index: 0, count: authored.length };
}

const _stripMeta = new WeakMap();

// The resident strip for a hull sprite id in one direction: { image,
// frameWidth, frameHeight, frameOffset, anchorX, anchorY, mastheads,
// direction, bowX, key } (anchor = the waterline pivot, frame-local;
// mastheads = per roll frame, the frame-local top of the tallest mast where
// the repo flag hoists, from the manifest `masthead` (or the view's
// `mastheads[view]`) of the upright frame turned about the pivot like the
// bake turned the art; bowX = the screen side the bow points, -1 west, +1
// east), or null while the asset is missing or is not a roll strip.
export function hullStrip(assets, spriteId, direction = 'sw') {
    const image = assets?.get?.(spriteId);
    if (!image?.width || !image?.height) return null;
    let byDirection = _stripMeta.get(image);
    if (!byDirection) {
        byDirection = new Map();
        _stripMeta.set(image, byDirection);
    }
    const dir = MIRROR_DIRECTION[direction] ? direction : 'sw';
    if (byDirection.has(dir)) return byDirection.get(dir);
    const meta = buildStripMeta(assets, spriteId, image, dir);
    byDirection.set(dir, meta);
    return meta;
}

function buildStripMeta(assets, spriteId, image, direction) {
    const entry = assets.getEntry?.(spriteId);
    const frames = Number(entry?.frames) || 0;
    const view = hullDirectionSource(entry, direction);
    if (frames !== HULL_ROLL_FRAMES * view.count) return null;
    const frameWidth = Math.floor(image.width / frames);
    const anchor = (Array.isArray(entry?.anchors?.[view.source]) && entry.anchors[view.source])
        || assets.getAnchor?.(spriteId) || [frameWidth / 2, image.height - 1];
    const anchorX = Math.round(anchor[0]);
    const anchorY = Math.round(anchor[1]);
    const authoredMasthead = Array.isArray(entry?.mastheads?.[view.source])
        ? entry.mastheads[view.source]
        : entry?.masthead;
    const masthead = Array.isArray(authoredMasthead) ? authoredMasthead.map(Number) : [anchorX, 0];
    const mastheads = Array.from({ length: HULL_ROLL_FRAMES }, (_, frame) => rollPoint(masthead, anchorX, anchorY, (frame - HULL_ROLL_CENTRE) * HULL_ROLL_STEP_DEG));
    const sourceBow = WEST_DIRECTIONS.has(view.source) ? -1 : 1;
    const meta = {
        spriteId,
        key: `${spriteId}@${direction}`,
        direction,
        // The view the strip actually paints (the authored source, or its
        // mirror twin): a single-view hull asked for `nw` paints its `sw` art.
        view: view.mirrored ? MIRROR_DIRECTION[view.source] : view.source,
        image,
        frameWidth,
        frameHeight: image.height,
        frameOffset: view.index * HULL_ROLL_FRAMES,
        sourceFrameOffset: view.index * HULL_ROLL_FRAMES,
        anchorX,
        anchorY,
        mastheads,
        bowX: view.mirrored ? -sourceBow : sourceBow,
        mirrored: view.mirrored,
        revision: 0,
    };
    if (!view.mirrored) return meta;
    // A mirrored view: each roll frame flipped in place (frame order kept),
    // anchor and mastheads mirrored with it. Without a canvas (node) the
    // geometry still mirrors so poses and bounds stay true.
    const flip = (x) => frameWidth - 1 - x;
    meta.anchorX = flip(anchorX);
    meta.mastheads = mastheads.map(([x, y]) => [flip(x), y]);
    const canvas = flippedFrames(image, frameWidth, meta.frameOffset);
    if (!canvas) return meta;
    meta.image = canvas;
    meta.frameOffset = 0;
    return meta;
}

// The five roll frames of one view (from `frameOffset`), each flipped in
// place by texel copy: no canvas transform ever touches a hull.
function flippedFrames(image, frameWidth, frameOffset) {
    const canvas = canvasOf(frameWidth * HULL_ROLL_FRAMES, image.height);
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(image, frameOffset * frameWidth, 0, canvas.width, image.height, 0, 0, canvas.width, image.height);
    const source = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const flipped = ctx.createImageData(canvas.width, canvas.height);
    for (let y = 0; y < canvas.height; y++) {
        for (let x = 0; x < canvas.width; x++) {
            const frame = Math.floor(x / frameWidth);
            const sx = frame * frameWidth + (frameWidth - 1 - (x - frame * frameWidth));
            const si = (y * canvas.width + sx) * 4;
            const di = (y * canvas.width + x) * 4;
            flipped.data[di] = source.data[si];
            flipped.data[di + 1] = source.data[si + 1];
            flipped.data[di + 2] = source.data[si + 2];
            flipped.data[di + 3] = source.data[si + 3];
        }
    }
    ctx.putImageData(flipped, 0, 0);
    return canvas;
}

// ─── Lamps: the emissive sidecar (5.3 night lamps) ───────────────────────────
//
// `prop.harborShip.<id>.emissive.png` (manifest `emissiveSidecar: true`) is
// the strip's twin, frame for frame: masthead and stern lanterns per authored
// view and roll. A strip's lamps are that sidecar laid out exactly like its
// albedo (a mirrored view mirrored the same way), so one source rect samples
// both. Cached per view and source image; null until the sidecar has loaded
// (the AssetManager companion request retries) or for a hull without one.
const _lampStrips = new Map();
const _lampSidecars = new Map();
const HULL_LAMP_STRENGTH = 0.8;

// The sidecar image: the AssetManager companion (loaded with the material
// channels), else, where those are off (the Canvas world), the `.emissive.png`
// beside the strip, fetched once (EmitterCuts.emissiveSidecarFor's rule).
function lampSidecar(assets, id) {
    const companion = assets.getCompanion?.(id, 'emissive');
    if (companion?.width) return companion;
    const key = `${assets.assetVersion || ''}|${id}`;
    const cached = _lampSidecars.get(key);
    if (cached !== undefined) return cached === 'loading' ? null : cached;
    const src = typeof assets.get?.(id)?.src === 'string' ? assets.get(id).src : '';
    if (!src || typeof Image === 'undefined') {
        _lampSidecars.set(key, null);
        return null;
    }
    const image = new Image();
    _lampSidecars.set(key, 'loading');
    image.onload = () => _lampSidecars.set(key, image);
    image.onerror = () => _lampSidecars.set(key, null);
    image.src = src.replace(/\.png(?=([?#]|$))/, '.emissive.png');
    return null;
}

export function hullLampStrip(assets, strip) {
    if (!strip?.spriteId) return null;
    const entry = assets?.getEntry?.(strip.spriteId);
    if (entry?.emissiveSidecar !== true) return null;
    const source = lampSidecar(assets, strip.spriteId);
    if (!source?.width) return null;
    const key = `${strip.spriteId}@${strip.direction || 'sw'}`;
    const hit = _lampStrips.get(key);
    if (hit && hit.source === source) return hit.lamps;
    const image = strip.mirrored
        ? flippedFrames(source, strip.frameWidth, strip.sourceFrameOffset || 0)
        : source;
    if (!image) return null;
    const lamps = {
        image,
        key: `harbor-hull-lamps:${key}`,
        strength: Math.max(0, Math.min(1, Number(entry.emissive?.strength) || HULL_LAMP_STRENGTH)),
    };
    _lampStrips.set(key, { source, lamps });
    return lamps;
}

// M05-5 — riding lights. A moored hull shows one anchor light: only the
// topmost lamp (the masthead; on the stack hulls the VQ-12 masthead lamp over
// their deck lamps) of each frame survives in this copy of its
// lamp strip; under way the full strip lights (HarborTraffic._hullPose picks
// by the ship's own status, never by agents). Lamps group as hullLampPoints
// groups them (texels within 2 of a group's centre).
const _anchorLamps = new WeakMap();

/** Zero every lamp texel of `data` (RGBA, `width` x `height`) but each `frameWidth` frame's topmost lamp. */
export function keepTopLampPerFrame(data, width, height, frameWidth) {
    const frames = Math.max(1, Math.floor(width / Math.max(1, frameWidth)));
    for (let f = 0; f < frames; f++) {
        const x0 = f * frameWidth;
        const groups = [];
        for (let y = 0; y < height; y++) {
            for (let x = x0; x < x0 + frameWidth; x++) {
                if (data[(y * width + x) * 4 + 3] < 64) continue;
                let group = groups.find(item => Math.abs(item.x / item.n - x) <= 2 && Math.abs(item.y / item.n - y) <= 2);
                if (!group) groups.push(group = { x: 0, y: 0, n: 0, texels: [] });
                group.x += x; group.y += y; group.n += 1;
                group.texels.push(y * width + x);
            }
        }
        if (groups.length < 2) continue;
        const top = groups.reduce((best, group) => (group.y / group.n < best.y / best.n ? group : best));
        for (const group of groups) {
            if (group === top) continue;
            for (const index of group.texels) data[index * 4 + 3] = 0;
        }
    }
    return data;
}

export function anchorLampStrip(lamps, strip) {
    if (!lamps?.image) return lamps || null;
    let byWidth = _anchorLamps.get(lamps.image);
    if (!byWidth) _anchorLamps.set(lamps.image, byWidth = new Map());
    const frameWidth = strip?.frameWidth || lamps.image.width;
    const hit = byWidth.get(frameWidth);
    if (hit && hit.strength === lamps.strength) return hit;
    let image = lamps.image;
    const canvas = canvasOf(lamps.image.width, lamps.image.height);
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (ctx) {
        ctx.drawImage(lamps.image, 0, 0);
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
        keepTopLampPerFrame(pixels.data, canvas.width, canvas.height, frameWidth);
        ctx.putImageData(pixels, 0, 0);
        image = canvas;
    }
    const anchor = { image, key: `${lamps.key}:anchor`, strength: lamps.strength, anchor: true };
    byWidth.set(frameWidth, anchor);
    return anchor;
}

// A frame-local point of the upright frame turned `deg` clockwise about the
// waterline pivot's texel centre (the bake's cleanEdge roll), whole texels.
function rollPoint([x, y], anchorX, anchorY, deg) {
    const a = deg * Math.PI / 180;
    const dx = x - anchorX; const dy = y - anchorY;
    return [
        Math.round(anchorX + dx * Math.cos(a) - dy * Math.sin(a)),
        Math.round(anchorY + dx * Math.sin(a) + dy * Math.cos(a)),
    ];
}

// World position of a pose's masthead (its frame and bob included).
export function hullMasthead(pose) {
    const g = hullGeometry(pose);
    const [mx, my] = pose.strip.mastheads[pose.frame] || pose.strip.mastheads[HULL_ROLL_CENTRE];
    return { x: g.x + mx, y: g.y + my };
}

// ─── Livery: repo-accent gunwale stripe (skiffs) ─────────────────────────────

const _livery = new Map();

function canvasOf(width, height) {
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
}

function touch(cache, key, value, limit) {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > limit) cache.delete(cache.keys().next().value);
    return value;
}

// A copy of the strip with a 1-texel accent stripe `stripeRow` texels above
// the waterline, painted only on dark timber texels of the hull, so the
// stripe follows each rolled frame's own planks and never floats in the air.
export function liveryStrip(strip, accent, stripeRow) {
    const key = `${strip.key || strip.spriteId}|${accent}|${stripeRow}`;
    const hit = _livery.get(key);
    if (hit && hit.source === strip.image) return touch(_livery, key, hit, LIVERY_CACHE_LIMIT).strip;
    const canvas = canvasOf(strip.image.width, strip.image.height);
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!ctx) return strip;
    ctx.drawImage(strip.image, 0, 0);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const px = data.data;
    const [ar, ag, ab] = hexRgb(accent || '#c9a04a');
    const y = strip.anchorY - stripeRow;
    if (y > 0) {
        for (let frame = 0; frame < HULL_ROLL_FRAMES; frame++) {
            for (let x = 0; x < strip.frameWidth; x++) {
                const i = ((y * canvas.width) + ((strip.frameOffset || 0) + frame) * strip.frameWidth + x) * 4;
                if (px[i + 3] < 128) continue;
                const lum = px[i] * 0.2126 + px[i + 1] * 0.7152 + px[i + 2] * 0.0722;
                // Timber, not sail cloth or outline.
                if (lum < 28 || lum > 120 || px[i] < px[i + 2]) continue;
                px[i] = ar; px[i + 1] = ag; px[i + 2] = ab;
            }
        }
    }
    ctx.putImageData(data, 0, 0);
    const liveried = { ...strip, image: canvas, liveryKey: key };
    touch(_livery, key, { source: strip.image, strip: liveried }, LIVERY_CACHE_LIMIT);
    return liveried;
}

// Reef the cloth inside its own rigging. The sail panels in the authored
// strips use the sand ramp, with plaza colours in the folds. Gather each
// panel up to its own yard, leaving the stays, lamps and waterline intact.
// Work on all five rolls together, once per held step, so the hit mask,
// reflection and both renderers see exactly the same moving hem.
export const FULL_SAIL = 5;
const _reefed = new WeakMap();
const _unfurling = new Map();
const UNFURL_CACHE_LIMIT = 64;
function opaquePixel(hex) {
    return new Uint32Array(Uint8Array.of(...hexRgb(hex), 255).buffer)[0];
}
const SAIL_CLOTH = new Set([...ART_RAMPS.sand, ...ART_RAMPS.plaza.slice(2)].map(opaquePixel));
const HEM_SHADOW = opaquePixel(ART_RAMPS.slate[1]);
const HEM_BINDING = opaquePixel(ART_RAMPS.trimGold[1]);
const HEM_LIGHT = opaquePixel('#f5e2b5');

export function reefHullSails(data, width, height, step, frameWidth, mirrored) {
    if (step >= FULL_SAIL) return;
    const pixels = new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4);
    const gathered = [0.45, 0.38, 0.27, 0.16, 0.07][step];
    for (let x = 0; x < width; x++) {
        // On the great ships and stacked hulls, leave the aft sails
        // standing behind their fixed deck lanterns.
        const fore = mirrored ? frameWidth - 1 - x % frameWidth : x % frameWidth;
        const gather = frameWidth < 75 ? gathered : gathered * Math.min(1, (0.68 - fore / frameWidth) * 6);
        if (gather <= 0) continue;
        let y = 0;
        while (y < height) {
            if (!SAIL_CLOTH.has(pixels[y * width + x])) { y++; continue; }
            const top = y;
            while (y < height && SAIL_CLOTH.has(pixels[y * width + x])) y++;
            if (y - top < 5) continue;
            const fold = Math.round((y - top) * gather);
            if (!fold) continue;
            const hem = Math.max(top + 3, y - 1 - fold);
            for (let row = hem + 1; row < y; row++) pixels[row * width + x] = 0;
            pixels[hem * width + x] = HEM_SHADOW;
            pixels[(hem - 1) * width + x] = HEM_BINDING;
            pixels[(hem - 2) * width + x] = HEM_LIGHT;
        }
    }
}

export function riggedHullStrip(strip, step) {
    if (step >= FULL_SAIL) return strip;
    if (step === 0 && _reefed.has(strip)) return _reefed.get(strip);
    const key = `${strip.liveryKey || strip.key || strip.spriteId}|sail${step}`;
    const hit = _unfurling.get(key);
    if (hit?.source === strip.image) return touch(_unfurling, key, hit, UNFURL_CACHE_LIMIT).strip;
    const canvas = canvasOf(strip.image.width, strip.image.height);
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!ctx) return strip;
    ctx.drawImage(strip.image, 0, 0);
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    reefHullSails(image.data, canvas.width, canvas.height, step, strip.frameWidth, strip.mirrored);
    ctx.putImageData(image, 0, 0);
    const rigged = { ...strip, image: canvas, liveryKey: key, pageable: step === 0 };
    if (step === 0) _reefed.set(strip, rigged);
    else touch(_unfurling, key, { source: strip.image, strip: rigged }, UNFURL_CACHE_LIMIT);
    return rigged;
}

// ─── Phase 0.3 — the 4-step whole-texel Bayer dissolve ──────────────────────
//
// A hull comes and goes level-keel: a copy of its strip keeping only the
// texels whose 4×4 Bayer order (BAYER4) is under `level × 16` (12, 8 or 4
// of 16), so the hull and its reflection leave in whole palette texels at
// full strength, never a translucent ghost and never cropped below the
// waterline. The order is frame-local and pivot-relative, so the dither
// never jumps between roll frames or hull positions.
//
// Two caches, so the SW and NW views of one strip image (same image, other
// `frameOffset`) never collide: the masked pixels per (image, level, frame
// geometry), bounded LRU, and the strip descriptor per (strip, level) inside
// that entry, its `liveryKey` keeping the view's own key so the Canvas
// reflection, collar and GPU texture caches stay per direction. Reveal
// strips are `pageable: false`: they churn, the daytime albedo pages do not.
const _dissolveMasks = new Map();
const _imageIds = new WeakMap();
let _nextImageId = 1;

function imageId(image) {
    let id = _imageIds.get(image);
    if (!id) _imageIds.set(image, id = _nextImageId++);
    return id;
}

function dissolveMaskCanvas(strip, keep) {
    const canvas = canvasOf(strip.image.width, strip.image.height);
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(strip.image, 0, 0);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const px = data.data;
    const fw = Math.max(1, strip.frameWidth || canvas.width);
    const ax = strip.anchorX | 0;
    const ay = strip.anchorY | 0;
    for (let y = 0; y < canvas.height; y++) {
        const row = ((y - ay) & 3) << 2;
        for (let x = 0; x < canvas.width; x++) {
            if (BAYER4[row | (((x % fw) - ax) & 3)] >= keep) px[(y * canvas.width + x) * 4 + 3] = 0;
        }
    }
    ctx.putImageData(data, 0, 0);
    return canvas;
}

function dissolveMaskKey(strip, keep) {
    return `${imageId(strip.image)}|${keep}|${strip.frameWidth | 0}|${strip.anchorX | 0}|${strip.anchorY | 0}`;
}

export function bayerDissolveStrip(strip, level) {
    if (!strip?.image) return strip || null;
    const keep = Math.max(0, Math.min(16, Math.round((Number(level) || 0) * 16)));
    if (keep >= 16) return strip;
    const maskKey = dissolveMaskKey(strip, keep);
    let entry = _dissolveMasks.get(maskKey);
    if (entry && entry.source !== strip.image) entry = null;
    if (entry) touch(_dissolveMasks, maskKey, entry, DISSOLVE_MASK_CACHE_LIMIT);
    else {
        entry = { source: strip.image, canvas: dissolveMaskCanvas(strip, keep), strips: new WeakMap() };
        touch(_dissolveMasks, maskKey, entry, DISSOLVE_MASK_CACHE_LIMIT);
    }
    let revealed = entry.strips.get(strip);
    if (!revealed) {
        revealed = {
            ...strip,
            image: entry.canvas || strip.image,
            liveryKey: `${strip.liveryKey || strip.key || strip.spriteId}|reveal${keep}`,
            reveal: keep / 16,
            revealStep: keep >> 2,
            pageable: false,
        };
        entry.strips.set(strip, revealed);
    }
    return revealed;
}

// Phase 1.3 — the dissolve levels a leaving hull will step through (12, 8
// and 4 of 16 Bayer texels kept), in the order it reaches them.
const BAYER_DISSOLVE_PREBUILD_LEVELS = Object.freeze([12, 8, 4]);

// Whether `strip`'s mask at `keep` (of 16) is already cached.
export function bayerDissolveLevelReady(strip, keep) {
    if (!strip?.image || keep >= 16) return true;
    const entry = _dissolveMasks.get(dissolveMaskKey(strip, keep));
    return Boolean(entry && entry.source === strip.image);
}

// Phase 1.3 — lazy pre-build: builds the first dissolve level of `strip` not
// cached yet (at most one per call, so a convoy of hulls entering their last
// tiles together never builds every mask on one frame). True when it built
// one, false when all three are ready.
export function prebuildBayerDissolveLevel(strip) {
    if (!strip?.image) return false;
    for (const keep of BAYER_DISSOLVE_PREBUILD_LEVELS) {
        if (bayerDissolveLevelReady(strip, keep)) continue;
        bayerDissolveStrip(strip, keep / 16);
        return true;
    }
    return false;
}

export function bayerDissolveCacheSize() {
    return _dissolveMasks.size;
}

// The ungraded overlay's graded-copy count (bounded by TINT_CACHE_LIMIT).
export function hullTintCacheSize() {
    return _tint.cache.size;
}

// ─── Pose → records ──────────────────────────────────────────────────────────

// `pose`: { id, strip, frame, x, y (waterline anchor, world px), bob (whole
// texels, up), tide (whole texels, up: a moored hull's lunar-tide lift, −L;
// W6.3), alpha (quantized), reveal (0..1, the share of Bayer texels up; the
// strip is already a bayerDissolveStrip below 1), wake: null |
// { dirX, dirY, length, hold, taperStep (3 full while whole and on the
// first dissolve step, then 2 and the brief trailing foam 1 on the last;
// Phase 1.3) } }. A hull never sinks below its waterline: it comes
// and goes level-keel on the 4-step Bayer order (Phase 0.3). Every value is
// already whole-texel; the records
// sit on the world texel grid. The tide lifts the hull, its reflection, its
// waterline collar and its lamps alike (they ride the same water).
function hullRise(pose) {
    return (pose.bob | 0) + (pose.tide | 0);
}

// The world row a moored hull meets the water on: its waterline anchor,
// lifted by the tide (−L in screen y) exactly as the hull is, so the Canvas
// reflection and the lamp shimmer stay locked to the hull at every level.
// The heave is a ripple on that water and leaves it where it is. L = 0: the
// anchor row. (The WebGPU planar mirror reads a hull's own waterline axis
// directly, `planarMirrorFoot`: record y + height - 1 + waterZ.)
export function hullWaterlineY(pose) {
    return Math.round(pose.y) - (pose.tide | 0);
}

export function hullGeometry(pose) {
    const { strip } = pose;
    const x0 = Math.round(pose.x) - strip.anchorX;
    const rise = hullRise(pose);
    const top = Math.round(pose.y) - strip.anchorY - rise;
    const visible = strip.anchorY + 1;
    return {
        sx: ((strip.frameOffset || 0) + pose.frame) * strip.frameWidth,
        x: x0,
        y: top,
        width: strip.frameWidth,
        height: visible,
        // The reflection keeps the full hull through the lip row and mirrors
        // about the row under it (the record base).
        reflectY: Math.round(pose.y) - strip.anchorY - rise,
        reflectHeight: strip.anchorY + 1,
    };
}

// Phase 2 (2.2) — the bow's offset (world px) from the waterline pivot along
// the hull's tile diagonal: x on the screen side the bow points (`bowX`), y
// half of it (2:1 iso), down for a south view and up for a north one, so
// sw = (-x, +y), se = (+x, +y), nw = (-x, -y), ne = (+x, -y). The stern is
// the opposite point. Both sides follow the painted view (`view`), not the
// logical heading: a single-view hull turning SW -> NW keeps its SW art, so
// its bow stays put instead of jumping across the waterline.
export function hullBowOffset(strip) {
    const x = (strip?.bowX || 1) * Math.round((strip?.frameWidth || 0) * 0.30);
    const north = String(strip?.view || strip?.direction || 'sw').startsWith('n');
    return { x, y: (north ? -1 : 1) * Math.round(Math.abs(x) / 2) };
}

export function hullRecords(pose, out = []) {
    out.length = 0;
    const { strip } = pose;
    const g = hullGeometry(pose);
    const textureKey = `harbor-hull:${strip.liveryKey || strip.key || strip.spriteId}`;
    const common = {
        stableKey: pose.id,
        textureKey,
        source: strip.image,
        sourceWidth: strip.image.width,
        sourceHeight: strip.image.height,
        sx: g.sx,
        sy: 0,
        sw: strip.frameWidth,
        material: TIMBER,
        elevation: 0.34,
        emissive: 0,
        textureRevision: 0,
        // A dissolve step's masked copy never pages onto the albedo atlas.
        ...(strip.pageable === false ? { pageable: false } : null),
    };
    const wake = pose.wake ? wakeRecord(pose) : null;
    if (wake) out.push(wake);
    if (pose.reflect !== false) {
        out.push({
            ...common,
            id: `ground:reflect:hull:${pose.id}`,
            sh: g.reflectHeight,
            x: g.x,
            y: g.reflectY,
            width: g.width,
            height: g.reflectHeight,
            alpha: pose.alpha,
            occluder: 0,
            reflect: true,
            footY: -1,
        });
    }
    const collar = hullShowsCollar(pose) ? collarRecord(pose, g) : null;
    if (collar) out.push(collar);
    const bow = hullBowOffset(strip);
    // The hull is a receiver with a vertical axis (V5): its waterline centre
    // (the roll pivot) and foot row, so a lamp beside it lights the lamp
    // side of the planking, with no owner slot (never an attention target).
    out.push({
        ...common,
        id: `harbor:hull:${pose.id}`,
        sh: g.height,
        x: g.x,
        y: g.y,
        width: g.width,
        height: g.height,
        alpha: pose.alpha,
        occluder: 0.4,
        writesDepth: pose.alpha >= 1,
        footY: Math.round(pose.y),
        // W6.3 — the tide lifts the water with the hull: `mirrorFootY` is its
        // lifted waterline row (absent at L = 0) for any reader of a record's
        // mirror foot. The WebGPU planar mirror does not read it for a hull:
        // `planarMirrorFoot` takes the hull's own waterline axis (record y +
        // height - 1, heave included, + waterZ) at every tide level.
        ...((pose.tide | 0) ? { mirrorFootY: hullWaterlineY(pose) } : null),
        frontCornerX: Math.round(pose.x),
        frontCornerY: -1,
        receiverAxis: true,
        // Phase 2 (2.2) — the bow's offset from the waterline pivot along the
        // hull's 2:1 iso axis (hullBowOffset); WebGPU's bow and stern ripple
        // impulses read both.
        bowOffsetX: bow.x,
        bowOffsetY: bow.y,
        // 5.3 — lit lamps: the sidecar is the record's emissive channel (same
        // source rect as the albedo), so they bloom and skip the grade like
        // a building's windows; its gate is the lamp strength (the record's
        // alpha already carries a hull's fade; a dissolving hull carries no
        // lamps). The reflection twin above takes none.
        ...(pose.lamps ? {
            emissiveSource: pose.lamps.image,
            sidecarKey: pose.lamps.key,
            sidecarRevision: pose.lamps.key,
            emissiveGate: pose.lamps.strength,
        } : null),
    });
    return out;
}

// The world points a lit pose's lamps shine from: its lamp texels in its
// frame grouped into lamps (texels within 2 of each other), each lamp's
// centre, lowest first (the stern lantern or deck lamp before the masthead).
// Read back once per lamp image and frame; [] where pixels cannot be read
// (node) or the frame carries no lamp.
const _lampPoints = new WeakMap();
const NO_LAMPS = Object.freeze([]);

export function hullLampPoints(pose) {
    const lamps = pose?.lamps;
    if (!lamps?.image) return NO_LAMPS;
    let byFrame = _lampPoints.get(lamps.image);
    if (!byFrame) {
        byFrame = new Map();
        _lampPoints.set(lamps.image, byFrame);
    }
    const g = hullGeometry(pose);
    if (!byFrame.has(g.sx)) {
        const groups = [];
        const canvas = canvasOf(g.width, pose.strip.frameHeight);
        const ctx = canvas?.getContext('2d', { willReadFrequently: true });
        if (ctx) {
            ctx.drawImage(lamps.image, g.sx, 0, g.width, canvas.height, 0, 0, g.width, canvas.height);
            const px = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
            for (let y = 0; y < canvas.height; y++) {
                for (let x = 0; x < canvas.width; x++) {
                    if (px[(y * canvas.width + x) * 4 + 3] < 64) continue;
                    const group = groups.find(item => Math.abs(item.x / item.n - x) <= 2 && Math.abs(item.y / item.n - y) <= 2);
                    if (group) {
                        group.x += x; group.y += y; group.n += 1;
                    } else groups.push({ x, y, n: 1 });
                }
            }
        }
        byFrame.set(g.sx, groups
            .map(group => ({ x: group.x / group.n, y: group.y / group.n }))
            .sort((a, b) => b.y - a.y));
    }
    const local = byFrame.get(g.sx);
    if (!local.length) return NO_LAMPS;
    const out = [];
    for (const point of local) {
        if (point.y >= g.height) continue;
        out.push({ x: g.x + point.x, y: g.y + point.y });
    }
    return out;
}

// Canvas: a lit pose's lamp texels on the ungraded overlay (world
// transform applied), the way EmitterCuts draws a building's lit panes.
export function drawHullLamps(ctx, pose, alpha = 1) {
    if (!pose?.lamps || !(alpha > 0.02)) return;
    const g = hullGeometry(pose);
    ctx.globalAlpha = Math.min(1, alpha);
    ctx.drawImage(pose.lamps.image, g.sx, 0, g.width, g.height, g.x, g.y, g.width, g.height);
}

const _collars = new Map();

// The foam collar hugs a hull lying still at its waterline: never one under
// way (its V wake carries the foam) nor one the pose marks collar-less (a
// hull dissolving over the horizon, a pack ghost, the release sloop).
function hullShowsCollar(pose) {
    return !pose?.wake && pose?.collar !== false;
}

// The collar's column spans for one frame: `data` is the frame's RGBA down to
// its waterline row (`width` x `height`). A column counts as hull when either
// of the bottom two rows is opaque there. Each occupied run pads one texel
// either side (clamped to the frame), and runs whose padded spans would touch
// (at most two empty columns apart) merge, so every collar texel lies within
// one column of hull. A single keel is one span; a stack's separate boats
// moored apart (or a rudder clear of its hull) each get their own, so no foam
// floats across the open water between them.
export function hullCollarSpans(data, width, height) {
    const y0 = Math.max(0, height - 2);
    const occupied = new Uint8Array(width);
    for (let y = y0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (data[(y * width + x) * 4 + 3] >= 128) occupied[x] = 1;
        }
    }
    const runs = [];
    for (let x = 0; x < width; x++) {
        if (!occupied[x]) continue;
        const last = runs[runs.length - 1];
        if (last && x - last[1] <= 3) last[1] = x;
        else runs.push([x, x]);
    }
    return runs.map(([left, right]) => [Math.max(0, left - 1), Math.min(width - 1, right + 1)]);
}

// 1-texel foam waterline collar hugging a moored hull's exact waterline row,
// cached per strip + roll frame so dark hulls separate cleanly from blue water.
function collarCanvas(strip, frame) {
    const key = `${strip.liveryKey || strip.key || strip.spriteId}|c${frame}`;
    const hit = _collars.get(key);
    if (hit && hit.source === strip.image) return touch(_collars, key, hit, LIVERY_CACHE_LIMIT).canvas;
    const w = strip.frameWidth;
    const h = strip.anchorY + 1;
    const probe = canvasOf(w, h);
    const pctx = probe?.getContext('2d', { willReadFrequently: true });
    if (!pctx) return null;
    pctx.drawImage(strip.image, ((strip.frameOffset || 0) + frame) * w, 0, w, h, 0, 0, w, h);
    const spans = hullCollarSpans(pctx.getImageData(0, 0, w, h).data, w, h);
    if (!spans.length) return null;
    const canvas = canvasOf(w, 1);
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    const out = ctx.createImageData(w, 1);
    for (const [xStart, xEnd] of spans) {
        for (let x = xStart; x <= xEnd; x++) {
            // Subtle 1-texel foam break near stern/ends, solid bright crest along mid/bow.
            const edge = x === xStart || x === xEnd;
            const crest = !edge && ((x + frame) % 3 !== 0);
            const rgb = crest ? COLLAR_CREST_RGB : COLLAR_FOAM_RGB;
            const di = x * 4;
            out.data[di] = rgb[0];
            out.data[di + 1] = rgb[1];
            out.data[di + 2] = rgb[2];
            out.data[di + 3] = 255;
        }
    }
    ctx.putImageData(out, 0, 0);
    touch(_collars, key, { source: strip.image, canvas }, LIVERY_CACHE_LIMIT);
    return canvas;
}

function collarRecord(pose, g) {
    const { strip } = pose;
    const canvas = collarCanvas(strip, pose.frame);
    if (!canvas) return null;
    return {
        id: `ground:collar:${pose.id}`,
        stableKey: pose.id,
        textureKey: `harbor-collar:${strip.liveryKey || strip.key || strip.spriteId}|c${pose.frame}`,
        source: canvas,
        sourceWidth: canvas.width,
        sourceHeight: 1,
        sx: 0,
        sy: 0,
        sw: canvas.width,
        sh: 1,
        x: g.x,
        y: g.y + g.height,
        width: canvas.width,
        height: 1,
        alpha: pose.alpha,
        material: FOAM_MATERIAL,
        elevation: 0,
        emissive: 0,
        occluder: 0,
        footY: -1,
        textureRevision: 0,
        // A collar read off a dissolve step's masked strip never pages
        // onto the albedo atlas either.
        ...(strip.pageable === false ? { pageable: false } : null),
    };
}

// ─── V wake stamps ───────────────────────────────────────────────────────────

const _wakes = new Map();
const WAKE_HEADINGS = 32;

// Broken rolls of foam inside the bow wave. The outer arms stay continuous
// past the waterline, then pairs of short combs peel off behind the stern.
// Step by distance sailed so foam recedes faster on the offshore leg.
function drawSternFoam(ctx, center, angle, length, hold, step, phase) {
    const tail = wakeTaperParams(length, hold, step).length - hold;
    const gx = -Math.cos(angle), gy = -Math.sin(angle);
    for (const side of [-1, 1]) {
        for (let d = 2 + (phase * 3 + (side > 0 ? 4 : 0)) % 12; d < tail; d += 12) {
            const age = d / tail;
            const spread = side * (hold * 0.14 + d * 0.24);
            const reach = hold * 0.9 + d;
            const width = age < 0.5 ? 4 : 2;
            ctx.globalAlpha = ALPHA_QUANTA[age < 0.5 ? 1 : 2];
            ctx.fillStyle = step > 1 && age < 0.5 ? WAKE_CREST : WAKE_FOAM;
            for (let j = 0; j < width; j++) {
                const across = spread + side * j;
                const along = reach + (j >> 1);
                const x = Math.round(center + gx * along - gy * across);
                const y = Math.round(center + (gy * along + gx * across) / 2);
                ctx.fillRect(x, y, 2, 1);
            }
        }
    }
    ctx.globalAlpha = 1;
}

// One cached stamp canvas per (heading bucket, length, fresh span, taper
// step): the bow sits at the canvas centre. Phase 1.3 — a leaving hull's
// wake tapers in 3 steps (`taperStep` 3 → 2 → 1, the open-water tail astern
// of the hull shortening and step 1 foam only; 0 draws none: `wakeV`), its
// step in the key so a tapered stamp never stands in for a full one (nor
// shares its GPU texture).
export function wakeStamp(dirX, dirY, length, hold = 0, taperStep = WAKE_TAPER_FULL, sternPhase = null) {
    const angle = Math.atan2(dirY * 2, dirX);
    const bucket = ((Math.round(angle / (Math.PI * 2) * WAKE_HEADINGS) % WAKE_HEADINGS) + WAKE_HEADINGS) % WAKE_HEADINGS;
    const len = Math.max(8, Math.round(length / 4) * 4);
    const fresh = Math.max(0, Math.round(hold / 4) * 4);
    const step = Number.isFinite(Number(taperStep)) ? Math.max(0, Math.min(WAKE_TAPER_FULL, Math.round(Number(taperStep)))) : WAKE_TAPER_FULL;
    if (step <= 0) return null;
    const key = `${bucket}|${len}|${fresh}|t${step}|s${sternPhase}`;
    const hit = _wakes.get(key);
    if (hit) return touch(_wakes, key, hit, WAKE_CACHE_LIMIT);
    const size = len * 2 + 4;
    const canvas = canvasOf(size, size);
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    const a = bucket / WAKE_HEADINGS * Math.PI * 2;
    wakeV(ctx, size / 2, size / 2, Math.cos(a), Math.sin(a) / 2, { length: len, hold: fresh, color: WAKE_FOAM, crest: WAKE_CREST, thick: 2, taperStep: step });
    if (sternPhase != null) drawSternFoam(ctx, size / 2, a, len, fresh, step, sternPhase);
    const stamp = { canvas, half: size / 2, key: `harbor-wake:${key}`, taperStep: step };
    return touch(_wakes, key, stamp, WAKE_CACHE_LIMIT);
}

function wakeRecord(pose) {
    const { wake, strip } = pose;
    const stamp = wakeStamp(wake.dirX, wake.dirY, wake.length, wake.hold, wake.taperStep, wake.sternPhase);
    if (!stamp) return null;
    const bow = wakeBow(pose);
    const size = stamp.canvas.width;
    return {
        id: `ground:wake:${pose.id}`,
        stableKey: pose.id,
        textureKey: stamp.key,
        // The 96-entry wake LRU turns over with headings and stern foam.
        // Keep those transient textures off the static albedo pages.
        pageable: false,
        source: stamp.canvas,
        sourceWidth: size,
        sourceHeight: size,
        sx: 0,
        sy: 0,
        sw: size,
        sh: size,
        x: bow.x - stamp.half,
        y: bow.y - stamp.half,
        width: size,
        height: size,
        alpha: pose.alpha,
        material: FOAM_MATERIAL,
        elevation: 0,
        emissive: 0,
        occluder: 0,
        footY: -1,
        textureRevision: 0,
        strip,
    };
}

// The bow: 0.4 of the frame width ahead of the waterline pivot along the
// heading, on the waterline.
function wakeBow(pose) {
    const { wake, strip } = pose;
    const len = Math.hypot(wake.dirX, wake.dirY * 2) || 1;
    const reach = strip.frameWidth * 0.4;
    return {
        x: Math.round(pose.x + wake.dirX / len * reach),
        y: Math.round(pose.y + wake.dirY / len * reach),
    };
}

// ─── Canvas fallback ─────────────────────────────────────────────────────────

const _tint = { key: '', grade: null, cache: new Map() };

// Grade bucket for the ungraded overlay (null = draw the authored art).
function prepareTint(lightGrade) {
    if (!lightGrade?.gain || !lightGrade?.purkinje) {
        _tint.grade = null;
        return;
    }
    let key = '';
    for (const probe of GRADE_PROBES) {
        const out = applyGradeToRgb(probe, lightGrade);
        key += `${Math.round(out[0] * 32)},${Math.round(out[1] * 32)},${Math.round(out[2] * 32)};`;
    }
    _tint.grade = lightGrade;
    if (key === _tint.key) return;
    _tint.key = key;
    _tint.cache.clear();
}

function tinted(key, image) {
    const grade = _tint.grade;
    if (!grade) return image;
    const hit = _tint.cache.get(key);
    if (hit && hit.source === image) return touch(_tint.cache, key, hit, TINT_CACHE_LIMIT).canvas;
    const canvas = canvasOf(image.width, image.height);
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!ctx) return image;
    ctx.drawImage(image, 0, 0);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const px = data.data;
    const memo = new Map();
    const rgb = [0, 0, 0];
    for (let i = 0; i < px.length; i += 4) {
        if (px[i + 3] === 0) continue;
        const packed = (px[i] << 16) | (px[i + 1] << 8) | px[i + 2];
        let out = memo.get(packed);
        if (out === undefined) {
            rgb[0] = px[i] / 255; rgb[1] = px[i + 1] / 255; rgb[2] = px[i + 2] / 255;
            const g = applyGradeToRgb(rgb, grade);
            out = (Math.round(g[0] * 255) << 16) | (Math.round(g[1] * 255) << 8) | Math.round(g[2] * 255);
            memo.set(packed, out);
        }
        px[i] = (out >> 16) & 255; px[i + 1] = (out >> 8) & 255; px[i + 2] = out & 255;
    }
    ctx.putImageData(data, 0, 0);
    touch(_tint.cache, key, { source: image, canvas }, TINT_CACHE_LIMIT);
    return canvas;
}

const _reflections = new Map();
const _gatedReflections = new Map();
// Mixed (shore or open-sea) copies per strip, frame, position and fields
// revision: room for every hull of a full night harbor (14+ moorings, each
// bobbing between a few rows and swinging through its roll frames).
const GATED_REFLECTION_CACHE_LIMIT = 128;
// hullReflectionCoverage verdicts per fields object, by rect and revision.
const _coverage = new WeakMap();
const _coverageBare = new Map();
const COVERAGE_CACHE_LIMIT = 512;
let _coverageScans = 0;

// Phase 2 (2.1) — the reflection gate every backend shares (GLSL and WGSL
// `reflectOverOpenSea` plus the shallow-water flag test). For world texel
// (x, y) (whole px; the shaders read its centre) and the coast bake's water
// fields: HULL_REFLECTION_NONE above the horizon, over a wet-sand cell, or
// over a dry cell inside the map diamond (land, beach); HULL_REFLECTION_WATER
// over painted water (the shallow stop tint); HULL_REFLECTION_OPEN_SEA off
// the lattice, or on a lattice cell with neither the water nor the wet-sand
// flag whose centre lies outside the map diamond on CoastBake's outer split
// (u or v < -0.5, or > MAP_SIZE - 0.44; the open sea's stop tint,
// `hullReflectionOpenSeaRgb`). The bake clears every outer-shelf cell as deep
// as the open sea to its NONE class (the open sea paints it), from the
// diamond's edge through the shelf's Euclidean corner arcs, so the gate
// reads the whole outer region, never a shelf ring; its dry texels there
// (far-edge spits, SW cliff faces) lie off every mooring and corridor.
// Without fields (no coast bake handed in) the Canvas keeps its old
// behaviour below the horizon: every texel reads as water.
export const HULL_REFLECTION_NONE = 0;
export const HULL_REFLECTION_WATER = 1;
export const HULL_REFLECTION_OPEN_SEA = 2;

const OUTER_SPLIT_LO = -0.5;
const OUTER_SPLIT_HI = MAP_SIZE - 0.44;

export function hullReflectionGate(x, y, fields = null) {
    if (y + 0.5 < OCEAN_HORIZON_WORLD_Y) return HULL_REFLECTION_NONE;
    if (!fields?.coastField) return HULL_REFLECTION_WATER;
    const col = Math.floor((x + 0.5 - fields.x) * 0.5);
    const row = Math.floor((y + 0.5 - fields.y) * 0.5);
    if (col < 0 || row < 0 || col >= fields.cols || row >= fields.rows) return HULL_REFLECTION_OPEN_SEA;
    const flags = fields.coastField[(row * fields.cols + col) * 2 + 1];
    if (flags & COAST_FIELD_FLAGS.water) return HULL_REFLECTION_WATER;
    if (flags & COAST_FIELD_FLAGS.wetSand) return HULL_REFLECTION_NONE;
    const cx = fields.x + col * 2 + 1;
    const cy = fields.y + row * 2 + 1;
    const u = cy / TILE_HEIGHT + cx / TILE_WIDTH;
    const v = cy / TILE_HEIGHT - cx / TILE_WIDTH;
    return Math.min(u, v) < OUTER_SPLIT_LO || Math.max(u, v) > OUTER_SPLIT_HI ? HULL_REFLECTION_OPEN_SEA : HULL_REFLECTION_NONE;
}

// SEA_SWELL_GLSL waterBayer4 on a whole world texel (exact in IEEE-754).
function waterBayer4At(x, y) {
    const b2 = (ax, ay) => {
        const fx = Math.floor(ax);
        const fy = Math.floor(ay);
        const t = fx * 0.5 + fy * fy * 0.75;
        return t - Math.floor(t);
    };
    return b2(x * 0.5, y * 0.5) * 0.25 + b2(x, y);
}

// The open sea's stop at world texel (x, y), 0..255 RGB: the shaders'
// seaStopRgb(openSeaStop(openSeaDepth(cell), waterBayer4(cell))).
export function hullReflectionOpenSeaRgb(x, y) {
    return OPEN_SEA_STOPS[openSeaStopAt(openSeaDepthAt(x, y), waterBayer4At(x, y))];
}

// The gate over a reflection's whole rect: 'water' when every texel reads
// painted water (the cached reflection draws as is), 'none' when none may
// draw, else 'mixed' (a per-position gated copy). Memoized per fields object
// by (x0, y0, width, height, fields revision), bounded LRU, so a moored or
// bobbing hull reuses its verdict with no scan.
export function hullReflectionCoverage(x0, y0, width, height, fields = null) {
    const cache = fields ? (_coverage.get(fields) || _coverage.set(fields, new Map()).get(fields)) : _coverageBare;
    const key = `${x0},${y0},${width},${height}|${fields?.revision ?? 0}`;
    const hit = cache.get(key);
    if (hit !== undefined) return touch(cache, key, hit, COVERAGE_CACHE_LIMIT);
    return touch(cache, key, scanReflectionCoverage(x0, y0, width, height, fields), COVERAGE_CACHE_LIMIT);
}

// How many coverage scans have run (the memo's misses), for tests.
export function hullReflectionCoverageScans() {
    return _coverageScans;
}

// The scan behind hullReflectionCoverage. The gate is constant over each 2x2
// lattice cell on one side of the horizon, so one probe per cell (plus the
// horizon's first row, where a cell may split) decides the rect; it stops as
// soon as both water and non-water have been seen.
function scanReflectionCoverage(x0, y0, width, height, fields) {
    _coverageScans++;
    if (width <= 0 || height <= 0) return 'none';
    const x1 = x0 + width;
    const y1 = y0 + height;
    // The first whole row at or below the horizon (y + 0.5 >= horizon).
    const horizonRow = Math.ceil(OCEAN_HORIZON_WORLD_Y - 0.5);
    if (y1 <= horizonRow) return 'none';
    const field = fields?.coastField ? fields : null;
    const offField = !field || x1 <= field.x || x0 >= field.x + field.cols * 2
        || y1 <= field.y || y0 >= field.y + field.rows * 2;
    if (offField) {
        // Every texel below the horizon reads one verdict: water without
        // fields, the open sea off the lattice.
        if (!field && y0 >= horizonRow) return 'water';
        return 'mixed';
    }
    let water = false;
    let other = false;
    let open = false;
    for (let y = y0; y < y1;) {
        for (let x = x0; x < x1;) {
            const gate = hullReflectionGate(x, y, field);
            if (gate === HULL_REFLECTION_WATER) water = true;
            else {
                other = true;
                if (gate === HULL_REFLECTION_OPEN_SEA) open = true;
            }
            if (water && other) return 'mixed';
            x = field.x + (Math.floor((x - field.x) / 2) + 1) * 2;
        }
        let next = field.y + (Math.floor((y - field.y) / 2) + 1) * 2;
        if (y < horizonRow && next > horizonRow) next = horizonRow;
        y = next;
    }
    if (!other) return 'water';
    return open || water ? 'mixed' : 'none';
}

// The Canvas twin of the resident `reflect` record: the frame's rows through
// the lip, mirrored by row copy (no transform), every fifth row dropped,
// three alpha courses (ordered at their seams) and 38 % toward the water stop.
function reflectionCanvas(strip, frame) {
    const key = `${strip.liveryKey || strip.key || strip.spriteId}|${frame}`;
    const hit = _reflections.get(key);
    if (hit && hit.source === strip.image) return touch(_reflections, key, hit, LIVERY_CACHE_LIMIT).canvas;
    const w = strip.frameWidth;
    const h = strip.anchorY + 1;
    const canvas = canvasOf(w, h);
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(strip.image, ((strip.frameOffset || 0) + frame) * w, 0, w, h, 0, 0, w, h);
    const src = ctx.getImageData(0, 0, w, h);
    const out = ctx.createImageData(w, h);
    // The mirrored, row-dropped, alpha-coursed texels before the stop tint:
    // the gated copy (Phase 2) tints each texel toward its own stop.
    const raw = new Uint8ClampedArray(w * h * 4);
    for (let r = 0; r < h; r++) {
        if (r % 5 === 4) continue;
        const sy = h - 1 - r;
        const course = r / h * 3;
        for (let x = 0; x < w; x++) {
            const si = (sy * w + x) * 4;
            if (src.data[si + 3] < 128) continue;
            const threshold = (BAYER4[(r & 3) * 4 + (x & 3)] + 0.5) / 16;
            const level = Math.min(2, Math.floor(course + threshold - 0.5));
            const di = (r * w + x) * 4;
            for (let c = 0; c < 3; c++) {
                raw[di + c] = src.data[si + c];
                out.data[di + c] = towardStop(src.data[si + c], REFLECTION_STOP[c]);
            }
            raw[di + 3] = out.data[di + 3] = Math.round(255 * REFLECTION_ALPHAS[Math.max(0, level)]);
        }
    }
    ctx.putImageData(out, 0, 0);
    touch(_reflections, key, { source: strip.image, canvas, raw, width: w, height: h }, LIVERY_CACHE_LIMIT);
    return canvas;
}

function towardStop(value, stop) {
    return Math.round(value + (stop - value) * REFLECTION_TOWARD_STOP);
}

// Phase 2 (2.1) — the Canvas twin of the shaders' gate for a reflection at
// world (x0, y0) that is not wholly over painted water: texels the gate
// drops stay clear, water texels take the shallow stop, open-sea texels the
// open sea's stop at their own world texel. Cached per strip, frame,
// position and fields revision (a moving hull rebuilds it as it moves).
function gatedReflectionCanvas(strip, frame, x0, y0, fields) {
    const stripKey = `${strip.liveryKey || strip.key || strip.spriteId}|${frame}`;
    if (!reflectionCanvas(strip, frame)) return null;
    const base = _reflections.get(stripKey);
    if (!base?.raw) return null;
    const key = `${stripKey}|${x0},${y0}|${fields?.revision ?? fields?.key ?? ''}`;
    const hit = _gatedReflections.get(key);
    if (hit && hit.source === strip.image) return touch(_gatedReflections, key, hit, GATED_REFLECTION_CACHE_LIMIT);
    const { raw, width: w, height: h } = base;
    const canvas = canvasOf(w, h);
    const ctx = canvas?.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    const out = ctx.createImageData(w, h);
    for (let r = 0; r < h; r++) {
        for (let x = 0; x < w; x++) {
            const i = (r * w + x) * 4;
            if (raw[i + 3] === 0) continue;
            const gate = hullReflectionGate(x0 + x, y0 + r, fields);
            if (gate === HULL_REFLECTION_NONE) continue;
            const stop = gate === HULL_REFLECTION_OPEN_SEA ? hullReflectionOpenSeaRgb(x0 + x, y0 + r) : REFLECTION_STOP;
            for (let c = 0; c < 3; c++) out.data[i + c] = towardStop(raw[i + c], stop[c]);
            out.data[i + 3] = raw[i + 3];
        }
    }
    ctx.putImageData(out, 0, 0);
    return touch(_gatedReflections, key, { source: strip.image, canvas, key }, GATED_REFLECTION_CACHE_LIMIT);
}

export function gatedReflectionCacheSize() {
    return _gatedReflections.size;
}

// Draws the wake, the reflection and the hull of one pose with plain
// whole-pixel `drawImage` (no rotate, no scale). Phase 2 (2.1): the
// reflection takes the resident gate (`hullReflectionGate`) against
// `waterFields` (the coast bake's `renderer._coastBake.waterFields`; without
// them only the horizon gates it), so no texel lands above the horizon or on
// a land or beach cell, and texels past the outer shelf tint toward the open
// sea's stop.
export function drawHullFallback(ctx, pose, { ungradedOverlay = false, lightGrade = null, waterFields = null } = {}) {
    const { strip } = pose;
    const g = hullGeometry(pose);
    prepareTint(ungradedOverlay ? lightGrade : null);
    ctx.save();
    ctx.globalAlpha = pose.alpha;
    if (pose.wake) {
        const stamp = wakeStamp(pose.wake.dirX, pose.wake.dirY, pose.wake.length, pose.wake.hold, pose.wake.taperStep, pose.wake.sternPhase);
        if (stamp) {
            const bow = wakeBow(pose);
            ctx.drawImage(tinted(stamp.key, stamp.canvas), bow.x - stamp.half, bow.y - stamp.half);
        }
    }
    if (pose.reflect !== false) {
        const ry = g.reflectY + g.reflectHeight;
        const coverage = hullReflectionCoverage(g.x, ry, g.width, g.reflectHeight, waterFields);
        if (coverage === 'water') {
            const reflection = reflectionCanvas(strip, pose.frame);
            if (reflection) {
                ctx.drawImage(tinted(`${strip.liveryKey || strip.key || strip.spriteId}|r${pose.frame}`, reflection), g.x, ry);
            }
        } else if (coverage === 'mixed') {
            const gated = gatedReflectionCanvas(strip, pose.frame, g.x, ry, waterFields);
            // One tint slot per hull: a moved hull's new copy replaces it
            // (the tint cache checks its source) instead of filling the LRU.
            if (gated) ctx.drawImage(tinted(`g|${pose.id}`, gated.canvas), g.x, ry);
        }
    }
    if (hullShowsCollar(pose)) {
        const collar = collarCanvas(strip, pose.frame);
        if (collar) {
            ctx.drawImage(tinted(`${strip.liveryKey || strip.key || strip.spriteId}|c${pose.frame}`, collar), g.x, g.y + g.height);
        }
    }
    const image = tinted(strip.liveryKey || strip.key || strip.spriteId, strip.image);
    ctx.drawImage(image, g.sx, 0, g.width, g.height, g.x, g.y, g.width, g.height);
    ctx.restore();
}

// ─── W6.3 tide overlays ─────────────────────────────────────────────────────

// One ground-band record per CoastBake tide layer (`tideOverlayLayers`): the
// quay's wet course or the World Ash sandbar, opaque texels on the world
// grid, under every hull, graded with the scene like the ground they lie on.
export function tideOverlayRecord(layer) {
    return {
        id: `ground:${layer.id}`,
        stableKey: layer.id,
        textureKey: layer.textureKey,
        source: layer.canvas,
        sourceWidth: layer.width,
        sourceHeight: layer.height,
        sx: 0,
        sy: 0,
        sw: layer.width,
        sh: layer.height,
        x: layer.x,
        y: layer.y,
        width: layer.width,
        height: layer.height,
        alpha: 1,
        material: TIDE_LAYER_MATERIALS[layer.material] ?? TIDE_LAYER_MATERIALS.stone,
        elevation: 0,
        emissive: 0,
        occluder: 0,
        footY: -1,
        textureRevision: 0,
    };
}

// The Canvas twin: one whole-pixel `drawImage` of the layer (world transform
// applied), graded through the tint cache when it lands on the ungraded
// overlay.
export function drawTideOverlayFallback(ctx, layer, { ungradedOverlay = false, lightGrade = null } = {}) {
    if (!layer?.canvas) return;
    prepareTint(ungradedOverlay ? lightGrade : null);
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.drawImage(tinted(layer.textureKey, layer.canvas), layer.x, layer.y);
    ctx.restore();
}
